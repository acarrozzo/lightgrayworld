const { TickClock, WORLD_TICK_MS } = require('./tick-clock')
const { RoomState } = require('./room-state')
const { PlayerActionQueue } = require('./player-action-queue')
const { prisma } = require('../db-client')
const { updatePresence, getPresence } = require('../services/presence-store')
const { glanceFromEvents, glanceFromBattle } = require('../party/battle-glance')
const { SOCKET_EVENTS } = require('../socket-utils')
const partyStore = require('../services/party-store')
const travelerState = require('./traveler-state')
const { debugLog, quietActionLogger } = require('../debug-log')

/**
 * How often the engine reports its own health. Deliberately wall-clock rather
 * than tick-driven: the world tick is hourly, so metrics gated on it surfaced
 * roughly twice a day and the queue's timeout and rejection counters — the
 * numbers worth watching — were effectively unobservable.
 */
const METRICS_INTERVAL_MS = 60_000

/**
 * The longest a player's next action waits for their last click tick to land
 * (see `settleClickTick`). A tick is two round trips; this only matters when
 * the database is stuck, and then the action goes ahead rather than freezing
 * the player behind a write that may never return.
 */
const CLICK_TICK_SETTLE_MS = 3000

/**
 * Whether an action's result was a spell cast — a standalone cast (heal, a
 * buff) or a strike thrown as a spell inside a fight. The original skipped
 * MP regen on that click (`noMPregen`) so a cast could not part-refund itself.
 * @param {Object|null} result
 * @returns {boolean}
 */
function resultCastSpell(result) {
  if (!result || result.success === false) return false
  if (result.action === 'cast_spell') return true
  return Array.isArray(result.playerEvents) && result.playerEvents.some((e) => Boolean(e?.payload?.spell))
}

/**
 * Whether an action moves the click clock: the click counter, buff
 * countdowns, regen and poison. Out of a fight every input does, chat aside,
 * as it always has. In one, only an input the enemy got to answer — a swing, a
 * cast, a potion, a refusal that cost the turn — or one that ended the fight
 * or left the room. A free click mid-fight (look, examine, talk) used to land
 * regen and count buffs down while the enemy waited, so a regen ring could
 * heal you to full by typing `look`.
 *
 * @param {Object|null} result
 * @param {boolean} wasFighting - the player was in a battle when the action began
 * @returns {boolean}
 */
function countsAsClick(result, wasFighting) {
  if (!wasFighting) return true
  if (!result) return false
  if (result.transfer) return true
  return Array.isArray(result.playerEvents) && result.playerEvents.some((e) => typeof e?.event === 'string' && e.event.startsWith('battle:'))
}

class GameEngine {
  constructor(io, tickMs = WORLD_TICK_MS) {
    this.io = io
    this.tickClock = new TickClock(tickMs)
    this.rooms = new Map()
    this.playerQueue = new PlayerActionQueue({
      maxQueueLength: 5,
      logger: quietActionLogger,
    })
    // playerId -> Set<socketId>. One account can hold several connections (a
    // second tab), and each of them should receive that player's events. This
    // was a single socketId, so a second login silently redirected every battle,
    // inventory and level-up event to whichever tab connected last.
    this.playerSockets = new Map()
    // Map<playerId, Map<roomId, enemySlug>> — enemies waiting for a player when they return to a room.
    // Populated on room exit, consumed on room entry, cleared on disconnect.
    this.persistedEnemies = new Map()
    // playerId -> the click tick still landing for them (see startClickTick).
    this.pendingClickTicks = new Map()
    this.lastMetricsLoggedAt = 0
    this.lastTickProfile = null
    // Cached mirror of tick state (not authoritative - use tickClock methods instead)
    this.currentWorldTickNumber = 0
    this.nextWorldTickAt = null
  }

  start() {
    this.tickClock.start(async (tickId) => {
      const start = performance.now()
      await this.processWorldTick(tickId)
      this.lastTickElapsed = performance.now() - start
    })

    // The travelers' own clock: the world tick is hourly, a bunny is not.
    travelerState.start({ io: this.io })

    this.metricsTimer = setInterval(() => {
      this.logMetrics()
    }, METRICS_INTERVAL_MS)
    // Never hold the process open just to report metrics.
    this.metricsTimer.unref?.()
  }

  stop() {
    this.tickClock.stop()
    travelerState.stop()
    if (this.metricsTimer) {
      clearInterval(this.metricsTimer)
      this.metricsTimer = null
    }
  }

  getMetrics() {
    return {
      tick: this.tickClock.getMetrics(),
      roomCount: this.rooms.size,
      actionQueue: this.playerQueue.getMetrics(),
    }
  }

  registerPlayer(playerState) {
    const room = this.getOrCreateRoom(playerState.roomId)
    room.addPlayer(playerState)
    if (playerState.id && playerState.socketId) {
      if (!this.playerSockets.has(playerState.id)) {
        this.playerSockets.set(playerState.id, new Set())
      }
      this.playerSockets.get(playerState.id).add(playerState.socketId)
    }
  }

  /**
   * Drop one connection without tearing down the player's session — the second
   * tab closing while the first is still open.
   */
  unregisterSocket(playerId, socketId) {
    const sockets = this.playerSockets.get(playerId)
    if (!sockets) {
      return
    }
    sockets.delete(socketId)
    if (sockets.size === 0) {
      this.playerSockets.delete(playerId)
    }
  }

  movePlayer({ playerId, fromRoomId, toRoomId, playerState }) {
    // Intentionally keep player in the source room until movement intent resolves
    // const fromRoom = this.rooms.get(fromRoomId)
    // if (fromRoom) {
    //   fromRoom.removePlayer(playerId)
    // }

    const toRoom = this.getOrCreateRoom(toRoomId)
    if (playerState) {
      toRoom.addPlayer({ ...playerState, roomId: toRoomId })
    }
  }

  unregisterPlayer(playerId, roomId) {
    const room = this.rooms.get(roomId)
    if (room) {
      room.removePlayer(playerId)
    }
    this.playerQueue.clearPlayer(playerId, { rejectPending: true })
    this.persistedEnemies.delete(playerId)
    debugLog(`[GameEngine] Player ${playerId} unregistered and action queue cleared`)
    this.playerSockets.delete(playerId)
  }

  getOrCreateRoom(roomId) {
    let room = this.rooms.get(roomId)
    if (!room) {
      room = new RoomState(roomId)
      this.rooms.set(roomId, room)
    }
    return room
  }

  async processWorldTick(tickId) {
    const tickStart = performance.now()
    const tickTimestamp = Date.now()
    // Use tickClock method to get nextTickAt (derived from tickId, not tickTimestamp + tickMs)
    const nextTickAt = this.tickClock.getNextTickTimestamp()
    // Update cached mirror (not authoritative source)
    this.currentWorldTickNumber = tickId
    this.nextWorldTickAt = nextTickAt
    const roomStats = []
    let activeRooms = 0
    let roomsWithUpdates = 0

    for (const [roomId, room] of this.rooms.entries()) {
      const playerCount = room?.players?.size || 0
      if (playerCount === 0) {
        continue
      }

      activeRooms += 1
      const roomStart = performance.now()
      let update = null

      if (typeof room.getTickUpdate === 'function') {
        update = room.getTickUpdate()
      } else {
        console.warn(`[GameEngine] Room ${roomId} missing getTickUpdate, skipping ambient tick`)
      }

      const roomElapsed = performance.now() - roomStart
      roomStats.push({
        roomId,
        elapsed: roomElapsed,
        emitted: Boolean(update),
      })

      if (!update) {
        continue
      }

      roomsWithUpdates += 1
      this.io.to(`room-${roomId}`).emit('world:tick', {
        tickId,
        tickNumber: tickId,
        timestamp: tickTimestamp,
        nextTickAt,
        tickIntervalMs: this.tickClock.tickMs,
        roomId,
        update,
      })
    }

    const totalElapsed = performance.now() - tickStart
    this.lastTickProfile = {
      tickId,
      totalElapsed,
      activeRooms,
      roomsWithUpdates,
      roomStats,
    }
  }

  async processUserAction({ playerId, roomId, action }) {
    if (!playerId || !roomId || !action) {
      throw new Error('processUserAction requires playerId, roomId, and action')
    }

    const actionType = action?.type
    const isChatAction =
      actionType === 'chat' ||
      (typeof actionType === 'string' && actionType.startsWith('talk'))

    return this.playerQueue.enqueueAction(
      playerId,
      async () => {
        await this.settleClickTick(playerId)
        const room = this.getOrCreateRoom(roomId)
        // Always use TickClock methods - single source of truth
        if (!this.tickClock) {
          throw new Error('TickClock not available - cannot process action')
        }
        const currentTickNumber = this.tickClock.getCurrentTickId()
        const nextTickAt = this.tickClock.getNextTickTimestamp()
        const wasFighting = Boolean(room.activeBattles.get(playerId)?.isActive)

        const result = await room.executeAction(
          action,
          playerId,
          currentTickNumber,
          nextTickAt
        )

        if (!isChatAction && countsAsClick(result, wasFighting)) {
          // A move's click tick belongs to the room the player is arriving in:
          // its regen broadcast and roster patch went to the room just left,
          // where nobody could see them any more.
          const tickRoomId = result?.transfer?.toRoomId || roomId
          this.startClickTick(playerId, tickRoomId, { result })
        }

        this.handleActionResult({ roomId, playerId, result })
        return result
      },
      {
        actionType: action?.type,
        roomId,
      }
    )
  }

  /**
   * The room this player is fighting in, or null.
   * @param {string} playerId
   */
  findBattleRoom(playerId) {
    for (const room of this.rooms.values()) {
      if (room.activeBattles.get(playerId)?.isActive) return room
    }
    return null
  }

  /**
   * Spend a fighting player's turn on something done outside the action
   * queue: a CP, TP or SP spend, which arrives over HTTP. It goes through the
   * player's queue like any action, and the enemy answers it the way it
   * answers a potion. Out of a fight it does nothing; those spends are free.
   * Checked again inside the queue, so a fight that ended while the spend
   * was being written does not roll the room instead.
   *
   * @param {string} playerId
   * @param {Object} meta - what the battle panel says the turn was spent on
   */
  async spendFightTurn(playerId, meta) {
    return this.playerQueue.enqueueAction(
      playerId,
      async () => {
        await this.settleClickTick(playerId)
        const room = this.findBattleRoom(playerId)
        if (!room) return null
        const result = await room.resolveTurn({ success: true, action: meta.kind, playerEvents: [] }, playerId, meta)
        this.startClickTick(playerId, room.roomId, { result })
        this.handleActionResult({ roomId: room.roomId, playerId, result })
        return result
      },
      { actionType: meta.kind }
    )
  }

  /**
   * Start a counted action's click tick, and remember it until it lands.
   *
   * The tick stays off the action's critical path: the result is emitted
   * without waiting on it. But it used to be off the player's queue as well,
   * so a second click could resolve while the first click's poison was still
   * being written. Two fast attacks at lethal HP could kill the enemy on the
   * second while the first's poison took the player to 0: dead, with a
   * victory and no death card. The player's next action now waits for this
   * (`settleClickTick`), so a tick always lands between two actions, as it did
   * in the original's one page load per click.
   *
   * @param {string} playerId
   * @param {string} roomId
   * @param {{ result?: Object }} [context]
   * @returns {Promise<void>} never rejects
   */
  startClickTick(playerId, roomId, context) {
    const tick = this.applyClickTick(playerId, roomId, context)
      .catch((err) => {
        console.error('[GameEngine] Failed to apply click tick for player', playerId, err)
      })
      .finally(() => {
        if (this.pendingClickTicks.get(playerId) === tick) this.pendingClickTicks.delete(playerId)
      })
    this.pendingClickTicks.set(playerId, tick)
    return tick
  }

  /**
   * Wait for the player's last click tick, if one is still landing. Called at
   * the head of every queued action, so there is never more than one pending.
   * Capped, so a stuck write delays the next action instead of freezing it.
   * @param {string} playerId
   */
  async settleClickTick(playerId) {
    const tick = this.pendingClickTicks.get(playerId)
    if (!tick) return
    let timer
    const cap = new Promise((resolve) => {
      timer = setTimeout(resolve, CLICK_TICK_SETTLE_MS)
    })
    await Promise.race([tick, cap])
    clearTimeout(timer)
  }

  /**
   * Everything that advances once per counted action, in one place.
   *
   * The original game measured temporary effects in clicks rather than seconds
   * ("fly for 100 clicks", "+5 hp / click"), so the click counter is also the
   * clock for buff countdowns, regen and poison. Chat is excluded upstream, the
   * same exclusion the click counter has always used.
   *
   * Order is the original's status-effects pass: countdowns drop, regen from
   * gear, tea and Regenerate lands, then poison takes what is left. MP regen
   * skips the click a spell was cast on (`noMPregen`). In a fight poison can
   * finish the player, and that death goes through the same defeat flow an
   * enemy's hit does; out of one it stops at 1 HP.
   *
   * Runs off the action's critical path (started by `startClickTick`, not
   * awaited by the action) — a slow regen write must never delay the action
   * result the player is waiting on. The player's next action does wait for it.
   *
   * A burn that lands in a fight is filed on the turn it followed
   * (`BattleState.recordStatusBurn`), so the fight record adds up and a
   * poison death reads as one.
   *
   * @param {string} playerId
   * @param {string} roomId
   * @param {{ result?: Object }} [context]  The action's result, for the spell-cast check.
   */
  async applyClickTick(playerId, roomId, { result = null } = {}) {
    const { tickBuffs, expiryMessage } = require('./services/buff-service')
    const { getEquippedRegen, applyStatusTick } = require('./services/regen-service')
    const { regenSummary, rollRegen } = require('../game-data/regen')

    const room = this.rooms.get(roomId)
    const battle = room?.activeBattles?.get(playerId)
    const inBattle = Boolean(battle?.isActive)

    const [{ clicks }, { buffs, expired, before }, gear] = await Promise.all([
      prisma.user.update({
        where: { id: playerId },
        data: { clicks: { increment: 1 } },
        select: { clicks: true },
      }),
      tickBuffs(prisma, playerId),
      getEquippedRegen(playerId),
    ])

    // Tea and Regenerate still count on the click that takes them to zero (the
    // original checked before it decremented), so both read the row as it
    // stood; poison deals what is left after the drop, so a poison of 3 burns
    // for 2, then 1, then is gone.
    const summary = regenSummary({ gear, buffs: before })
    const regen = rollRegen(summary)
    const poisonDamage = buffs.poisonClicks > 0 ? buffs.poisonClicks : 0

    const vitals = await applyStatusTick(playerId, {
      regen,
      poisonDamage,
      allowMpRegen: !resultCastSpell(result),
      canDie: inBattle,
    })
    // What actually landed: regen first (clamped to the max, never lowering an
    // overcharge), then poison off that. Both are reported as taken, not rolled.
    const afterRegen = vitals ? Math.max(vitals.prevHp, Math.min(vitals.hpMax, vitals.prevHp + vitals.regenHp)) : 0
    const regenTaken = vitals ? { hp: afterRegen - vitals.prevHp, mp: vitals.mp - vitals.prevMp } : { hp: 0, mp: 0 }
    const poisonTaken = vitals ? Math.max(0, afterRegen - vitals.hp) : 0
    const moved = Boolean(vitals && (vitals.hp !== vitals.prevHp || vitals.mp !== vitals.prevMp))

    // In a fight the burn belongs to the turn it followed: it goes on that
    // turn's ledger row and into the damage taken, and the amended row rides
    // on the tick so the Turn sheet shows it. Checked live, not from
    // `inBattle`: a fight that ended while the tick was landing has already
    // written its record.
    const ledgerTurn = poisonTaken > 0 && battle?.isActive && typeof battle.recordStatusBurn === 'function'
      ? battle.recordStatusBurn(poisonTaken)
      : null

    // One event carries the whole tick to the acting player: the click count,
    // the buff countdowns, the vitals when something moved them, and what did.
    this.emitToPlayer(playerId, 'player:clicks-update', {
      clicks,
      buffs,
      ...(moved ? { hp: vitals.hp, mp: vitals.mp } : {}),
      ...(regenTaken.hp > 0 || regenTaken.mp > 0 ? { regen: regenTaken } : {}),
      ...(poisonTaken > 0 ? { poison: { damage: poisonTaken, remaining: buffs.poisonClicks } } : {}),
      ...(ledgerTurn ? { ledgerTurn } : {}),
    })

    if (moved) {
      // Keep the room panel and the global roster's HP/MP bars live for everyone
      // else too — same path a battle turn's vitals take.
      room?.updatePlayer?.(playerId, (state) => ({ ...state, hp: vitals.hp, mp: vitals.mp }))
      if (this.io) {
        this.io.to(`room-${roomId}`).emit('player-vitals', { id: playerId, roomId, hp: vitals.hp, mp: vitals.mp })
        updatePresence(this.io, playerId, { hp: vitals.hp, mp: vitals.mp })
      }
    }

    if (poisonTaken > 0) {
      this.emitToPlayer(playerId, 'action:feedback', {
        action: 'poison',
        message: inBattle && vitals.hp <= 0
          ? `The poison burns you for ${poisonTaken} HP and finishes you off...`
          : `The poison burns you for ${poisonTaken} HP.`,
        outcome: 'danger',
        ts: Date.now(),
        timestamp: new Date().toISOString(),
        success: true,
        data: { hp: vitals.hp, hpMax: vitals.hpMax, poisonRemaining: buffs.poisonClicks },
      })
    }

    // Tell the player the moment an effect runs out — a wings potion lapsing
    // mid-sewer is the difference between crossing the river and not. The
    // column rides along so the feed line can link to what renews it.
    for (const field of expired) {
      this.emitToPlayer(playerId, 'action:feedback', {
        action: 'buff expired',
        message: expiryMessage(field),
        outcome: 'info',
        ts: Date.now(),
        timestamp: new Date().toISOString(),
        success: true,
        data: { buffs, field },
      })
    }

    // Poison that finished the player mid-fight is a defeat like any other:
    // the same card, the same respawn, the same buff wipe. `hp > 0` in the
    // tick's WHERE means only the statement that took HP to 0 gets here.
    if (inBattle && vitals && vitals.hp <= 0 && vitals.prevHp > 0 && battle?.isActive) {
      const { resolveBattleDefeat } = require('./battle-action-handlers')
      const defeat = await resolveBattleDefeat(playerId, room, battle, battle.enemyName, battle.enemySlug, {
        message: `The ${battle.enemyName}'s poison finishes you. You black out...`,
      })
      const username = room?.players?.get(playerId)?.username || 'A player'
      const ts = Date.now()
      this.handleActionResult({
        roomId,
        playerId,
        result: {
          success: true,
          action: 'poison',
          playerEvents: [defeat],
          broadcastEvents: [
            {
              event: 'action:feedback',
              targetRoomId: roomId,
              payload: {
                action: 'poison',
                message: `${username} succumbed to the ${battle.enemyName}'s poison...`,
                outcome: 'info',
                ts,
                timestamp: new Date(ts).toISOString(),
                success: false,
                data: {},
              },
            },
          ],
        },
      })
    }
  }

  handleActionResult({ roomId, playerId, result }) {
    if (!result) {
      return
    }

    debugLog(`[GameEngine] handleActionResult for player ${playerId}, action: ${result.action}`)

    if (Array.isArray(result.playerEvents)) {
      result.playerEvents.forEach(({ event, payload }) => {
        debugLog(`[GameEngine] Emitting player event: ${event} to player ${playerId}`)
        this.emitToPlayer(playerId, event, payload)
      })

      // Mirror battle lifecycle to the rest of the room so other players can show an
      // "in battle" tag. A terminal event (victory/defeat/fled) wins over 'battle:started'
      // for the 1-turn-kill case where both fire in the same result.
      const events = result.playerEvents.map((e) => e.event)
      const enteredBattle = events.includes('battle:started')
      const leftBattle =
        events.includes('battle:victory') ||
        events.includes('battle:defeat') ||
        events.includes('battle:fled')
      if (enteredBattle || leftBattle) {
        const inBattle = enteredBattle && !leftBattle
        // What they are fighting, not just that they are. Both battle:started and
        // the terminal events carry the name, so the badge can say "Scorpion"
        // rather than "In Battle" and a travel refusal can name the fight.
        const battleEnemyName = inBattle
          ? result.playerEvents.find((e) => e.event === 'battle:started')?.payload?.enemyName ?? null
          : null
        this.io
          .to(`room-${roomId}`)
          .emit('player-battle-status', { id: playerId, roomId, inBattle, enemyName: battleEnemyName })
        // Same fact, global audience: the Players tab shows an "In Battle" tag for
        // anyone in the world, not just people standing in the same room.
        updatePresence(this.io, playerId, { inBattle, battleEnemyName })
      }

      // The party sees each other's fights in more detail than the world does:
      // enemy HP, the last exchange, the turn. Read off the same events, so a
      // teammate never learns something the owner has not been told first.
      const glance = glanceFromEvents(
        playerId,
        result.playerEvents,
        Date.now(),
        this.rooms.get(roomId)?.activeBattles?.get(playerId) ?? null
      )
      if (glance) {
        partyStore.emitToOthers(playerId, SOCKET_EVENTS.PARTY_MEMBER_BATTLE, glance)
      }

      // The party watches each other's fights. These are the two moments worth a
      // line — a kill and a level — and they are read off the same events the
      // player's own client gets, so the party never learns something the owner
      // has not been told first.
      const victory = result.playerEvents.find((e) => e.event === 'battle:victory')?.payload
      if (victory?.enemyName) {
        const name = partyStore.otherMemberIds(playerId).length ? getPresence(playerId)?.username : null
        if (name) {
          partyStore.notifyOthers(playerId, 'kill', `${name} defeated a ${victory.enemyName}.`, { actor: name })
        }
      }
      const levelUp = result.playerEvents.find((e) => e.event === 'player:level-up')?.payload
      if (levelUp?.newLevel) {
        const name = partyStore.otherMemberIds(playerId).length ? getPresence(playerId)?.username : null
        if (name) {
          partyStore.notifyOthers(playerId, 'level', `${name} reached level ${levelUp.newLevel}.`, { actor: name })
        }
      }

      // Mirror the player's vitals to the room so other players' HP/MP bars stay live
      // whenever they change — battle damage, rest, healing springs, consumables, etc.
      // HP/MP land in different shapes by handler: battle puts them at the payload top
      // level (playerHp/playerHpMax/...), while rest and item handlers nest them in
      // payload.data (hp/hpMax/mp/mpMax). Merge the latest value of each field seen
      // across this action's events so the broadcast reflects the final state.
      let latestVitals = null
      const pick = (top, nested) => (typeof top === 'number' ? top : typeof nested === 'number' ? nested : undefined)
      for (const { payload } of result.playerEvents) {
        if (!payload) continue
        const d = payload.data || {}
        const hp = pick(payload.playerHp, d.hp)
        const hpMax = pick(payload.playerHpMax, d.hpMax)
        const mp = pick(payload.playerMp, d.mp)
        const mpMax = pick(payload.playerMpMax, d.mpMax)
        if (hp === undefined && hpMax === undefined && mp === undefined && mpMax === undefined) continue
        if (!latestVitals) latestVitals = { id: playerId, roomId }
        if (hp !== undefined) latestVitals.hp = hp
        if (hpMax !== undefined) latestVitals.hpMax = hpMax
        if (mp !== undefined) latestVitals.mp = mp
        if (mpMax !== undefined) latestVitals.mpMax = mpMax
      }
      if (latestVitals) {
        this.io.to(`room-${roomId}`).emit('player-vitals', latestVitals)
        // Keep the global roster's HP/MP bars live as well. updatePresence no-ops
        // when nothing actually changed, so this does not add a broadcast per action.
        updatePresence(this.io, playerId, {
          hp: latestVitals.hp,
          hpMax: latestVitals.hpMax,
          mp: latestVitals.mp,
          mpMax: latestVitals.mpMax,
        })
      }
    }

    if (result.backgroundWork) {
      result.backgroundWork
        .then((extraEvents) => {
          ;(extraEvents ?? []).forEach(({ event, payload }) => {
            debugLog(`[GameEngine] Emitting deferred event: ${event} to player ${playerId}`)
            this.emitToPlayer(playerId, event, payload)
          })
        })
        // Producers are expected to handle their own failures and return events
        // describing them, but the engine must not depend on every future one
        // remembering: an unhandled rejection here is fatal to the process.
        .catch((error) => {
          console.error(`[GameEngine] backgroundWork failed for player ${playerId}:`, error)
        })
    }

    if (result.roomEvent) {
      debugLog(`[GameEngine] Emitting room event: ${result.roomEvent.event} to room ${roomId}`)
      this.io.to(`room-${roomId}`).emit(result.roomEvent.event, result.roomEvent.payload)
    }

    if (Array.isArray(result.broadcastEvents)) {
      debugLog(`[GameEngine] Broadcasting ${result.broadcastEvents.length} events`)
      result.broadcastEvents.forEach(({ event, payload, targetRoomId }) => {
        if (targetRoomId) {
          debugLog(`[GameEngine] Broadcasting ${event} to room ${targetRoomId}`)
          this.io.to(`room-${targetRoomId}`).emit(event, payload)
        } else {
          debugLog(`[GameEngine] Broadcasting ${event} globally`)
          this.io.emit(event, payload)
        }
      })
    }

    if (result.transfer?.toRoomId && result.transfer.playerState) {
      debugLog(`[GameEngine] Transferring player ${playerId} to room ${result.transfer.toRoomId}`)
      this.transferPlayer({
        playerState: result.transfer.playerState,
        fromRoomId: result.transfer.fromRoomId || roomId,
        toRoomId: result.transfer.toRoomId,
        fromRoomEnemy: result.transfer.fromRoomEnemy,
      })
    }
  }

  /**
   * A player's current fight at a glance, for a teammate who was not there for
   * the events: someone who just joined the party, or a client reconnecting.
   * Null when they are not fighting.
   */
  getBattleGlance(playerId) {
    for (const room of this.rooms.values()) {
      const battle = room.activeBattles?.get(playerId)
      if (battle && battle.isActive) return glanceFromBattle(playerId, battle)
    }
    return null
  }

  emitToPlayer(playerId, event, payload) {
    const sockets = this.playerSockets.get(playerId)
    if (!sockets) {
      return
    }

    for (const socketId of [...sockets]) {
      const socket = this.io.sockets.sockets.get(socketId)
      if (socket) {
        socket.emit(event, payload)
      } else {
        // The connection is gone but disconnect bookkeeping never ran for it.
        sockets.delete(socketId)
      }
    }

    if (sockets.size === 0) {
      this.playerSockets.delete(playerId)
    }
  }

  transferPlayer({ playerState, fromRoomId, toRoomId, fromRoomEnemy }) {
    if (!playerState?.id || !toRoomId) {
      return
    }

    // Remember the enemy the player leaves behind (a neutral one — hostiles block
    // the move), so returning to the room finds it waiting instead of rolling anew.
    // The DB row written when it appeared is the durable copy; this is the
    // process-local one for the common walk-away-and-back.
    if (typeof fromRoomEnemy === 'string' && fromRoomEnemy) {
      if (!this.persistedEnemies.has(playerState.id)) {
        this.persistedEnemies.set(playerState.id, new Map())
      }
      this.persistedEnemies.get(playerState.id).set(fromRoomId, fromRoomEnemy)
    }

    const fromRoom = this.rooms.get(fromRoomId)
    if (fromRoom) {
      fromRoom.removePlayer(playerState.id)
    }

    const destinationRoom = this.getOrCreateRoom(toRoomId)
    destinationRoom.addPlayer({ ...playerState, roomId: toRoomId })

    const persistedEnemy = this.persistedEnemies.get(playerState.id)?.get(toRoomId)
    if (persistedEnemy) {
      destinationRoom.setPresentEnemy(playerState.id, persistedEnemy)
      this.persistedEnemies.get(playerState.id).delete(toRoomId)
    }
  }

  /**
   * One health line per interval: how busy the world is, how the last world tick
   * performed, and — the part worth watching — what the per-player action queue
   * is doing. Timeouts and rejections are how a slow database first shows up.
   *
   * Stays quiet while nobody is connected, so an idle server does not fill the
   * log with identical lines.
   */
  logMetrics() {
    const queueMetrics = this.playerQueue.getMetrics()
    const activePlayerCount = this.playerSockets.size

    const idle =
      activePlayerCount === 0 &&
      queueMetrics.activePlayers === 0 &&
      queueMetrics.enqueued === this.lastReportedEnqueued
    if (idle) {
      return
    }
    this.lastReportedEnqueued = queueMetrics.enqueued

    const tickMetrics = this.tickClock.getMetrics()
    const tickProfile = this.lastTickProfile || {
      totalElapsed: this.lastTickElapsed ?? 0,
      activeRooms: 0,
      roomsWithUpdates: 0,
      roomStats: [],
    }

    const perRoomTimes = tickProfile.roomStats.map((stat) => stat.elapsed)
    const perRoomSummary =
      perRoomTimes.length > 0
        ? `roomAvg=${this.average(perRoomTimes).toFixed(2)}ms roomMax=${Math.max(
            ...perRoomTimes
          ).toFixed(2)}ms`
        : 'roomAvg=0.00ms roomMax=0.00ms'

    console.log(
      `[GameEngine] players=${activePlayerCount} rooms=${this.rooms.size} ` +
        `tickAvg=${tickMetrics.avgTickTime.toFixed(2)}ms p95=${tickMetrics.p95TickTime.toFixed(2)}ms ` +
        `lastTick=${tickProfile.totalElapsed.toFixed(2)}ms activeRooms=${tickProfile.activeRooms} ` +
        `${perRoomSummary} ` +
        `actionQueue={ enqueued=${queueMetrics.enqueued} completed=${queueMetrics.completed} ` +
        `timedOut=${queueMetrics.timedOut} rejected=${queueMetrics.rejected} ` +
        `active=${queueMetrics.activePlayers} avgMs=${queueMetrics.avgDurationMs.toFixed(0)} ` +
        `maxMs=${queueMetrics.maxDurationMs.toFixed(0)} }`
    )
  }

  average(values) {
    if (!values.length) {
      return 0
    }
    return values.reduce((sum, value) => sum + value, 0) / values.length
  }
}

module.exports = {
  GameEngine,
  countsAsClick,
}
