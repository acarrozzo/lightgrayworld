const { prisma } = require('../db-client')
const { BattleState, playerIsFlying } = require('./battle-state')
const { compactTurn } = require('./fight-ledger')
const { withArticle } = require('../game-data/grammar')
const { recordBattleFled } = require('./services/battle-log-service')
const { resolveTurn, resolveEnemyAttack, rollEnemyDodge, getOtherCombatantCount, totalDamageToEnemy, pickPlayerOffensiveStat } = require('./battle-calculator')
const { getEnemyBehaviours } = require('../game-data/enemy-specials')
const { prepareBattleWinRewards, persistBattleWin, handleBattleWin, handleBattleDefeat } = require('./battle-win-handler')
const { getEnemy } = require('../game-data/enemies')
const { getEnemyTraits } = require('../game-data/enemy-traits')
const { isProbabilistic } = require('../game-data/room-enemies')
const { getTravelerByEnemySlug } = require('../game-data/travelers')
const { noteKill } = require('./services/kill-list-service')
const { restMinutesFor, formatRestMinutes } = require('../game-data/boss-rest')
const { isTestResetEnabled } = require('./services/boss-rest-service')
const travelerState = require('./traveler-state')
const { getRoomEnemies } = require('../game-data/room-enemies')
const { RESPAWN_ROOM_ID } = require('../game-data/constants')
const { grantTeleport } = require('./teleport-grants')
const partyStore = require('../services/party-store')

function makeFeedback(action, outcome, message, data = {}) {
  const ts = Date.now()
  return {
    action,
    message,
    outcome,
    ts,
    timestamp: new Date(ts).toISOString(),
    success: outcome === 'success',
    data,
  }
}

/**
 * A room broadcast about one player's fight, signed by that player. The room
 * channel includes the actor's own socket, so without the signature they read
 * their own fight in the third person beside their first-person line. The
 * client drops a signed broadcast from itself and keeps everyone else's.
 */
function roomBroadcast(player, payload) {
  if (!player) return payload
  return { ...payload, actorId: player.id, actorName: player.username }
}

/**
 * Persist a win in the background and turn the outcome into client events.
 *
 * `battle:victory` is emitted before this settles — the client is already
 * showing the spoils — so success pushes the refreshed inventory and any
 * level-up, and failure says so plainly instead of leaving a victory screen
 * standing for rewards that were never saved. The writes are one transaction,
 * so "nothing was awarded" is the literal truth when this rejects.
 */
function settleBattleWinPersistence(playerId, battleState, rewards) {
  return persistBattleWin(playerId, battleState, rewards)
    .then(({ levelUp, inventory, teleportDiscovery, bossTeleport }) => {
      const events = []
      // Drops are persisted after battle:victory is emitted, so push the refreshed
      // inventory once the grants commit — otherwise the client never sees the items.
      if (inventory) events.push({ event: 'inventory:update', payload: { inventory } })
      if (levelUp?.leveled) events.push({ event: 'player:level-up', payload: levelUp })
      // A landing this kill opened (the Hydra Pit): the same feedback shape an
      // arrival discovery uses, whose `data.player` the client merges.
      if (teleportDiscovery) {
        events.push({
          event: 'action:feedback',
          payload: makeFeedback('discovery', 'success', teleportDiscovery.message, {
            player: { discoveredTeleports: teleportDiscovery.discoveredTeleports },
          }),
        })
      }
      // A boss landing this first kill opened. The client's kill list already
      // counts the win (battle:victory), so the Travel tab's tile needs no data
      // of its own — only the line.
      if (bossTeleport) {
        events.push({ event: 'action:feedback', payload: makeFeedback('discovery', 'success', bossTeleport.message) })
      }
      return events
    })
    .catch((err) => {
      console.error(`persistBattleWin failed for player ${playerId}:`, err)
      return [
        {
          event: 'action:feedback',
          payload: makeFeedback(
            'battle_rewards',
            'failure',
            'Your rewards from that fight could not be saved, so nothing was awarded. Please refresh before fighting again.'
          ),
        },
      ]
    })
}

/**
 * Tear down a lost battle and build the defeat event.
 *
 * Defeat can arrive from three places — the opening ambush turn, an ordinary
 * attack turn, and a support turn — and every one of them must leave the same
 * state behind. Keeping them as three hand-maintained copies is exactly how the
 * opening-turn path drifted: it never cleared the player's present enemy, so the
 * hostile that had just killed them stayed in the room, and the respawn move was
 * then refused with "you cannot leave while the enemy is here". The
 * player sat at 1 HP in the room that killed them while the database already
 * said they were in the respawn room — recoverable only by refreshing.
 *
 * `message` is the death card's line when something other than the enemy's
 * own hit did it: the click tick passes one for a poison death.
 */
async function resolveBattleDefeat(playerId, roomState, battleState, enemyName, enemySlug, { message = null } = {}) {
  battleState.end()
  roomState.activeBattles.delete(playerId)
  // The player respawns elsewhere: clear the enemy slot so the killer does not
  // carry over, and so nothing blocks the move out of this room.
  roomState.clearPlayerEnemyState(playerId)

  let buffs = null
  try {
    ;({ buffs } = await handleBattleDefeat(playerId, battleState))
  } catch (err) {
    console.error(`handleBattleDefeat failed for player ${playerId}:`, err)
  }

  // Dead is HP 0, in the database and in the live room alike. The player lies
  // where they fell with the death card open until they choose to rise; only
  // arriving in the Plane of Rebirth brings them back to 1 HP.
  roomState.updatePlayer(playerId, (state) => ({ ...state, hp: 0 }))

  return {
    event: 'battle:defeat',
    payload: {
      enemyName,
      respawnRoomId: RESPAWN_ROOM_ID,
      playerHp: 0,
      buffs,
      // The whole fight, for the frozen box and the death card's record.
      turns: battleState.turns ?? [],
      message: message || `The ${enemyName} overwhelms you. You black out...`,
      summary: {
        outcome: 'LOSS',
        enemyName,
        enemyIcon: enemyName,
        enemySlug,
        turnsCount: battleState.turnCount,
        totalDamageDealt: battleState.totalDamageDealt,
        totalDamageReceived: battleState.totalDamageReceived,
        maxSingleHit: battleState.maxSingleHit,
        xpEarned: 0,
        goldEarned: 0,
        itemsDropped: [],
        multiplayerBonus: battleState.multiplayerBonusUsed,
        lastTurn: battleState.lastTurnResult,
      },
    },
  }
}

function errorResult(action, message) {
  return {
    success: false,
    action,
    message,
    playerEvents: [
      {
        event: 'action:feedback',
        payload: makeFeedback(action, 'failure', message),
      },
    ],
  }
}

// Enemy-side line of a battle:turn message. When a special fired it names itself,
// so the feed states what happened instead of leaving the player to infer it from
// a suspiciously large number. A magic attacker's ordinary hit is a spell, as
// the original's "casts a spell at you for" had it, and MAG is what turns it
// aside; a ranged one reads like a melee one, as it did in the original.
function describeEnemyAttack(enemyName, damage, enemyAction, hpSuffix = '', dodged = false, extras = {}) {
  const { extraHits = [], petrifyApplied = 0, enemyHealed = 0, enemyEffects = {}, enemyDamageType = null } = extras
  const isSpell = enemyDamageType === 'MAGIC'
  // A wind-up: no attack this turn, and the warning is the whole line.
  if (enemyEffects.windUp) {
    return `The ${enemyName} ${enemyEffects.windUp.line}. ${enemyEffects.windUp.name.toUpperCase()} is coming next turn!${hpSuffix}`
  }
  // A healer's turn: it mends instead of attacking, and nothing else happens.
  if (enemyEffects.healCast !== undefined) {
    const rose = enemyEffects.resurrected ? `The ${enemyName} RISES AGAIN! ` : ''
    return `${rose}The ${enemyName} casts HEAL and recovers ${enemyEffects.healCast} HP.${hpSuffix}`
  }
  // With more than one hit the headline number is the sum; the hits after the
  // first are listed so the feed adds up the way the panel does.
  const mainDamage = damage - extraHits.reduce((sum, hit) => sum + hit.damage, 0)
  let line
  // The Dodge skill: the whole swing, special or not, came to nothing.
  if (dodged) {
    const what = enemyAction ? enemyAction.name.toUpperCase() : isSpell ? 'spell' : 'attack'
    line = `You DODGE the ${enemyName}'s ${what}!`
  } else if (enemyAction) {
    // Zero damage is a number, not a block: the roll came up short, as the
    // original's "attacks you for 0 damage" had it. The only real block is the
    // Block skill, which describeNoAttack names.
    line = `The ${enemyName} unleashes a ${enemyAction.name.toUpperCase()} for ${mainDamage} damage${mainDamage === 0 ? '.' : '!'}`
  } else if (isSpell) {
    line = `The ${enemyName} casts a spell at you for ${mainDamage} damage.`
  } else {
    line = mainDamage === 0
      ? `The ${enemyName} attacks you for 0 damage.`
      : `The ${enemyName} hits you for ${mainDamage} damage.`
  }
  for (const hit of extraHits) {
    // A special can fire on any hit of the turn, and names itself when it does.
    // A pack's hit is another animal's bite, never a spell.
    const spellHit = isSpell && !hit.action && !hit.pack
    const again = hit.action ? `follows with a ${hit.action.name.toUpperCase()}` : spellHit ? 'casts again' : 'strikes again'
    line += hit.dodged ? ` You DODGE as it ${again}!` : ` It ${again} for ${hit.damage}!`
  }
  if (extraHits.length > 0 && damage > 0) line += ` (${damage} total)`
  if (petrifyApplied > 0) line += ` Its gaze turns you to STONE for ${petrifyApplied} turn${petrifyApplied === 1 ? '' : 's'}!`
  if (enemyHealed > 0) line += ` The ${enemyName} absorbs ${enemyHealed} HP.`
  if (enemyEffects.hpDrained > 0) line += ` It DRAINS ${enemyEffects.hpDrained} HP from you.`
  if (enemyEffects.mpDrained > 0) line += ` It DRAINS ${enemyEffects.mpDrained} MP from you.`
  if (enemyEffects.stolen > 0) line += ` It PICKPOCKETS ${enemyEffects.stolen} gold!`
  if (enemyEffects.resurrected) line = `The ${enemyName} RISES AGAIN! ` + line
  return line + hpSuffix
}

const { BUFF_SELECT } = require('./services/buff-service')
const { SKILL_SELECT } = require('./services/skill-service')
const { isShieldItem } = require('../game-data/skills')
const { weaponImmunity, reachesFlyingEnemy } = require('./battle-calculator')

// Fetch the stats needed for BattleState from DB. The skill levels ride along
// so the passives (One Handed, Toughness, Dodge, ...) fold in with the buffs.
async function fetchPlayerStats(playerId) {
  return prisma.user.findUnique({
    where: { id: playerId },
    select: { level: true, xp: true, str: true, dex: true, mag: true, def: true, strMod: true, dexMod: true, magMod: true, defMod: true, hp: true, hpMax: true, ...BUFF_SELECT, ...SKILL_SELECT },
  })
}

/**
 * Land an enemy's hit on the live row, in one statement: Magic Armor absorbs
 * first (the original's "remove from magic armor first"), the remainder comes
 * off HP, and a poisoning hit leaves its poison behind — but only where
 * none is running and the player is not immune, so a second poisoner cannot
 * refresh a poison that is burning down. Every SET reads the row as it was,
 * so the HP line sees the armor before this hit ate it.
 *
 * @param {string} playerId
 * @param {{ damage: number, poisonApplied?: { clicks: number } | null }} hit
 * @returns {Promise<{ hp: number, hpMax: number, absorbed: number, magicArmorLeft: number, poisoned: number }>}
 *   `poisoned` is the poison that took hold on this hit (0 if none did).
 */
async function applyEnemyHit(playerId, { damage, poisonApplied = null }) {
  const dmg = Math.max(0, Math.floor(Number(damage) || 0))
  const poisonClicks = poisonApplied ? Math.max(0, Math.floor(Number(poisonApplied.clicks) || 0)) : 0
  const rows = await prisma.$queryRawUnsafe(
    `WITH prev AS (SELECT "magicArmorAmount" AS prev_armor, "poisonClicks" AS prev_poison FROM "User" WHERE id = $1)
     UPDATE "User"
     SET "magicArmorAmount" = GREATEST(0, "magicArmorAmount" - $2::int),
         hp = hp - GREATEST(0, $2::int - "magicArmorAmount"),
         "poisonClicks" = CASE WHEN $3::int > 0 AND "poisonClicks" = 0 AND "poisonImmuneClicks" = 0 THEN $3::int ELSE "poisonClicks" END
     WHERE id = $1
     RETURNING hp, "hpMax", "magicArmorAmount", "poisonClicks",
       (SELECT prev_armor FROM prev) AS "prevArmor", (SELECT prev_poison FROM prev) AS "prevPoison"`,
    playerId,
    dmg,
    poisonClicks
  )
  const row = rows[0]
  if (!row) throw new Error(`applyEnemyHit: player ${playerId} not found`)
  const magicArmorLeft = Number(row.magicArmorAmount)
  const nowPoisoned = Number(row.poisonClicks)
  return {
    hp: Number(row.hp),
    hpMax: Number(row.hpMax),
    absorbed: Number(row.prevArmor) - magicArmorLeft,
    magicArmorLeft,
    poisoned: Number(row.prevPoison) === 0 && nowPoisoned > 0 ? nowPoisoned : 0,
  }
}

/**
 * What else the hit did, after the damage line: what Magic Armor absorbed,
 * and whether poison took hold.
 * @param {{ absorbed: number, magicArmorLeft: number, poisoned: number }} hit
 */
function describeHitExtras(hit) {
  const bits = []
  if (hit.absorbed > 0) {
    bits.push(
      hit.magicArmorLeft > 0
        ? `Your Magic Armor absorbs ${hit.absorbed} (${hit.magicArmorLeft} left).`
        : `Your Magic Armor absorbs ${hit.absorbed} and shatters.`
    )
  }
  if (hit.poisoned > 0) bits.push(`You are POISONED! (${hit.poisoned})`)
  return bits.length ? ` ${bits.join(' ')}` : ''
}

/**
 * Strip the enemy's side off a resolved turn: the swing it rolled never came,
 * because the player's blow in the same turn killed it. The ledger then reads
 * the row as `foe.kind: 'none'` (no raw, no damage, no action, no dodge).
 */
/**
 * File a resolved player turn on the state: what the blow (and any poison
 * burn) did, and what the enemy dealt back. A blow that killed the enemy
 * discards its rolled answer first — it fell before the swing could land,
 * exactly as the handlers return before applyEnemyHit — so the summary's
 * "took" never counts a hit the ledger and your HP never saw.
 * @returns {boolean} whether the turn killed the enemy
 */
function recordPlayerTurn(battleState, turn) {
  const killed = battleState.isEnemyDead()
  if (killed) silenceEnemySide(turn)
  battleState.recordTurn(totalDamageToEnemy(turn) + poisonDamage(turn), turn.enemyDealtDamage, turn.multiplayerBonus, turn)
  return killed
}

function silenceEnemySide(turn) {
  turn.enemyDealtDamage = 0
  turn.enemyRaw = null
  turn.playerBlocked = 0
  turn.enemyAction = null
  turn.extraHits = []
  turn.playerDodged = false
  turn.poisonApplied = null
  turn.petrifyApplied = 0
  // Keep what the player's side wrote on it (a Block skill mark); drop the swing's.
  const { blocked } = turn.enemyEffects || {}
  turn.enemyEffects = blocked ? { blocked } : {}
  return turn
}

// Fetch what is in the player's hands, as combat and the skills read it.
//
// `weaponCategory` is 'MELEE' | 'RANGED' | null (null = unarmed).
// `ammoSlug` is the item a shot consumes, declared as `metadata.ammo` on the
// weapon template — bows spend arrows, the crossbow spends bolts. Thrown ranged
// weapons (boomerang, chakram) declare none and never run dry, matching the
// original, which only ever checked ammo for bows and crossbows.
// `isTwoHanded` and `hasShield` are what the proficiencies, Block and the
// Slice/Smash/Aim weapon fit key on.
async function fetchEquippedWeapon(playerId) {
  // Everything worn, in one query: the hands and the mount decide the fight,
  // and the names of the lot are the snapshot's loadout line.
  const worn = await prisma.playerItem.findMany({
    where: { playerId, isEquipped: true },
    select: { slot: true, ItemTemplate: { select: { slug: true, name: true, equipSlot: true, weaponCategory: true, metadata: true } } },
  })
  const main = worn.find((row) => row.slot === 'MAIN_HAND')
  const off = worn.find((row) => row.slot === 'OFF_HAND')
  const mount = worn.find((row) => row.slot === 'MOUNT')
  const template = main?.ItemTemplate
  const metadata = (template?.metadata && typeof template.metadata === 'object') ? template.metadata : null
  return {
    weaponCategory: template?.weaponCategory || null,
    ammoSlug: typeof metadata?.ammo === 'string' ? metadata.ammo : null,
    isTwoHanded: metadata?.isTwoHanded === true,
    hasShield: isShieldItem(off?.ItemTemplate),
    // The mount rides along in the same query: a flying one (Sky Hawk, Green
    // Griffin, Unicorn) lets a melee swing reach an airborne enemy.
    flyingMount: mount?.ItemTemplate?.metadata?.grantsFlight === true,
    loadout: worn.map((row) => row.ItemTemplate?.name).filter((name) => typeof name === 'string'),
  }
}

// Whether a skill strike's bonus can land at all. A melee swing cannot reach a
// flying enemy unless the player flies too — and that goes for every strike on
// it, Magic Strike included — and a weapon the enemy shrugs off carries no
// bonus with it. When it cannot land the strike is dropped before anything is
// charged and the swing goes in as a plain attack, the way the original's
// flying check ran before the MP was spent.
function skillCanLand(skill, enemy, weaponCategory, playerFlying) {
  const cat = weaponCategory || 'MELEE'
  if (enemy.isFlying && !reachesFlyingEnemy(cat, playerFlying)) return false
  if (weaponImmunity(enemy, cat)) return false
  return true
}

// The player's ammo stack for a slug: its row id, count, and display name in a
// single query. Returns null when they hold none. Combat runs this on every
// ranged swing, so it stays one round trip.
async function readAmmo(playerId, ammoSlug) {
  const row = await prisma.playerItem.findFirst({
    where: { playerId, ItemTemplate: { slug: ammoSlug } },
    select: { id: true, quantity: true, ItemTemplate: { select: { name: true } } },
  })
  if (!row) return null
  return { id: row.id, remaining: row.quantity ?? 0, name: row.ItemTemplate?.name || ammoSlug }
}

// Fallback display name for the "you're out" message, used only when the player
// holds no stack at all (so readAmmo returned null) — an uncommon path.
async function ammoDisplayName(ammoSlug) {
  const template = await prisma.itemTemplate.findFirst({
    where: { slug: ammoSlug },
    select: { name: true },
  })
  return template?.name || ammoSlug
}

// Spend one round for a shot that resolved. Returns the count left (so the turn
// can report it, the way the original showed "N arrows left") plus the refreshed
// inventory, which the caller pushes so the inventory panel doesn't go stale
// mid-fight.
async function consumeAmmo(playerId, ammo, count = 1) {
  const remaining = Math.max(0, ammo.remaining - count)
  if (remaining <= 0) {
    await prisma.playerItem.delete({ where: { id: ammo.id } })
  } else {
    await prisma.playerItem.update({ where: { id: ammo.id }, data: { quantity: remaining } })
  }
  const { getPlayerInventory } = require('./services/inventory-service')
  return { remaining, inventory: await getPlayerInventory(playerId) }
}

// Pay for a spell before it is rolled. One guarded UPDATE: it lands only while
// the player still has the MP, so two casts in flight cannot both spend the
// same points. Returns the new vitals, or null when the MP was not there.
//
// The cost is built server-side from the spell registry, so it is always a
// whole number of zero or more. Anything else is refused here regardless: the
// statement subtracts whatever it is handed, and a negative cost is a grant.
async function chargeSpellMp(playerId, spell) {
  if (!Number.isInteger(spell?.cost) || spell.cost < 0) {
    throw new Error(`chargeSpellMp: invalid MP cost ${JSON.stringify(spell?.cost)}`)
  }
  const rows = await prisma.$queryRawUnsafe(
    `UPDATE "User" SET mp = mp - $2 WHERE id = $1 AND mp >= $2 RETURNING mp, "mpMax"`,
    playerId,
    spell.cost
  )
  const row = rows[0]
  return row ? { mp: Number(row.mp), mpMax: Number(row.mpMax) } : null
}

function notEnoughMpMessage(spell, verb = 'cast') {
  return `You don't have enough MP to ${verb} ${spell.def.name}! It costs ${spell.cost} MP.`
}

// Player-side line of a battle:turn message for a skill strike — a swing with
// a bonus on it. A Magic Strike on a magic-immune enemy still cuts, so the
// number stands; only the magic came to nothing, and the MP went either way.
function describeSkillStrike(enemyName, turn, extra = '') {
  const use = turn.skill
  const cost = `${use.cost} MP`
  const note = turn.immuneToMagic ? ` The ${enemyName} is immune to magic. The strike's magic fizzles.` : ''
  return `You ${use.name} the ${enemyName} for ${turn.playerDealtDamage} damage (${cost}).${extra}${note}${describeMelt(turn)}`
}

// The two ways a turn produces no attack at all, before the weapon is even
// looked at: the player is stone, or the enemy was not where the blow went.
function describeNoAttack(enemyName, turn) {
  if (turn.petrified) {
    return `You are STONE. You cannot move; the ${enemyName} circles.`
  }
  if (turn.enemyDodged) {
    const verb = turn.enemyEffects?.blocked ? 'BLOCKS' : 'DODGES'
    // The cast or strike it stepped out of was paid for all the same.
    const use = turn.spell ?? turn.skill
    return use
      ? `The ${enemyName} ${verb} your ${use.name}! (${use.cost} MP spent)`
      : `The ${enemyName} ${verb} your attack!`
  }
  return null
}

function describeMelt(turn) {
  return turn.melted ? ' The magma takes the blow, and half of it with your blade.' : ''
}

// Player-side line of a battle:turn message for a weapon strike, covering the
// three ways a swing can come to nothing: an airborne enemy, an enemy the
// weapon cannot hurt, and an ordinary hit. A second arrow, when one flew, is
// reported on its own line so the two numbers stay separate.
function describeWeaponStrike(enemyName, turn, extra = '') {
  if (turn.missedFlyingMelee) {
    return `Your swing passes through empty air. The ${enemyName} is out of reach!`
  }
  if (turn.immuneToWeapon === 'RANGED') {
    return `Your shot glances off the ${enemyName}. It cannot be hit at range!`
  }
  if (turn.immuneToWeapon === 'MELEE') {
    return `Your blade bounces off the ${enemyName}. It cannot be cut!`
  }
  return `You strike the ${enemyName} for ${turn.playerDealtDamage} damage.${extra}${describeMelt(turn)}`
}

// Multi Arrow's second arrow, on the same line as the shot it followed.
function describeExtraShot(enemyName, extraShot) {
  if (!extraShot) return ''
  return ` A second arrow hits the ${enemyName} for ${extraShot.damage} damage.`
}

// Player-side line of a battle:turn message for a spell strike.
function describeSpellStrike(enemyName, turn) {
  const cast = turn.spell
  if (turn.immuneToMagic) {
    return `The ${enemyName} is immune to magic! Your ${cast.name} fizzles (${cast.cost} MP spent).`
  }
  return `You cast ${cast.name} for ${cast.cost} MP and hit the ${enemyName} for ${turn.playerDealtDamage} damage.`
}

/**
 * What the enemy's standing behaviours do once a turn has resolved: HP Absorb
 * takes back what it dealt (only while it still stands — a kill is a kill),
 * one turn of stone passes, and a fresh gaze sets the next ones. Writes
 * `enemyHealed` onto the turn so the payload and the feed can say so.
 */
function settleEnemyAftermath(battleState, turn) {
  const behaviours = getEnemyBehaviours(battleState.enemy)
  const effects = turn.enemyEffects || (turn.enemyEffects = {})
  // A wind-up is held for exactly one enemy turn: set on the turn it starts,
  // cleared by whatever turn comes next (the release).
  battleState.enemyWindUp = effects.windUp?.id || null
  // Resurrect: the killing blow landed, and it stands back up at full HP. The
  // fight simply goes on — rewards are for the death that sticks.
  if (
    battleState.isEnemyDead() &&
    behaviours.resurrectChance > 0 &&
    Math.random() < behaviours.resurrectChance
  ) {
    battleState.reviveEnemy()
    effects.resurrected = true
  }
  const alive = !battleState.isEnemyDead()
  turn.enemyHealed = behaviours.absorbsHp && alive ? battleState.healEnemy(turn.enemyDealtDamage || 0) : 0
  // Heal and HP Drain mend it too; what it could not hold (already full) is lost.
  if (effects.healCast !== undefined) effects.healCast = alive ? battleState.healEnemy(effects.healCast) : 0
  if (effects.hpDrained > 0 && alive) battleState.healEnemy(effects.hpDrained)
  battleState.tickPetrify()
  if (turn.petrifyApplied > 0) battleState.petrify(turn.petrifyApplied)
}

/**
 * The poison on the enemy, once the player's side of the turn has landed.
 *
 * A Poison Dart that hit puts its poison on — only while none is running; a
 * second dart is the hit alone, and the turn says so — then whatever is
 * running burns for the turn, the cast's own turn included, as the original
 * ticked `$_SESSION['poison_amt']` on the same page load that set it. The
 * burn ignores DEF and can be the blow that kills. It is written onto the
 * turn (`enemyPoisoned`, `poisonRefused`, `poisonTick`) so the payload, the
 * feed and the ledger all carry it. A support turn (a potion, a re-gear) has
 * no dart on it and only burns.
 */
function settleEnemyPoison(battleState, turn) {
  const dot = turn.spell?.dot
  if (dot && !turn.immuneToMagic && !turn.enemyDodged && !turn.petrified) {
    if (battleState.poisonEnemy(dot.amount, dot.turns, turn.spell.name)) {
      turn.enemyPoisoned = { perTurn: dot.amount, turns: dot.turns }
    } else if (!battleState.isEnemyDead()) {
      turn.poisonRefused = true
    }
  }
  turn.poisonTick = battleState.burnEnemyPoison()
}

/** What the poison burned this turn, counted into the player's damage like a second arrow. */
function poisonDamage(turn) {
  return turn?.poisonTick ? turn.poisonTick.amount || 0 : 0
}

/** The feed's account of the poison on the enemy this turn, after the strike's own line. */
function describeEnemyPoison(enemyName, turn) {
  const parts = []
  if (turn.enemyPoisoned) {
    parts.push(`The ${enemyName} is POISONED: ${turn.enemyPoisoned.perTurn} a turn for ${turn.enemyPoisoned.turns} turns.`)
  }
  if (turn.poisonRefused) {
    parts.push(`The ${enemyName} is already poisoned; the dart adds nothing.`)
  }
  const tick = turn.poisonTick
  if (tick && tick.amount > 0) {
    if (tick.killed) parts.push(`The poison takes its last ${tick.amount} HP.`)
    else if (tick.left > 0) parts.push(`The poison burns the ${enemyName} for ${tick.amount} (${tick.left} turn${tick.left === 1 ? '' : 's'} left).`)
    else parts.push(`The poison burns the ${enemyName} for ${tick.amount} and wears off.`)
  }
  return parts.length > 0 ? ` ${parts.join(' ')}` : ''
}

/** The behaviour fields every battle:turn payload carries, with their defaults. */
function behaviourTurnFields(turn) {
  return {
    petrifyApplied: turn.petrifyApplied ?? 0,
    extraHits: turn.extraHits ?? [],
    enemyDodged: turn.enemyDodged ?? false,
    petrified: turn.petrified ?? false,
    melted: turn.melted ?? false,
    enemyHealed: turn.enemyHealed ?? 0,
    enemyEffects: turn.enemyEffects ?? {},
    // The poison you put on it: what this turn's dart left, whether a dart
    // found it already poisoned, and what the running poison burned.
    enemyPoisoned: turn.enemyPoisoned ?? null,
    poisonRefused: turn.poisonRefused ?? false,
    poisonTick: turn.poisonTick ?? null,
  }
}

/**
 * The fight is won: close it, roll the rewards, file the killing turn's row
 * and build the victory event. Shared by the strike that kills and the
 * support turn whose poison burn does — the enemy fell before it could
 * answer either way, so neither carries its swing.
 * @param {Object} options
 * @param {string} options.action  The action the result answers to.
 * @param {number} options.playerHp  HP for the ledger row.
 * @param {{ mp: number, mpMax: number } | null} [options.mpAfter]  MP left after a cast or strike, when one was charged.
 * @param {string} [options.finalBlow]  The sentence before "You defeated …".
 * @param {Object|null} [options.actionMeta]  A support turn's action, for its ledger row.
 */
async function resolveVictory(playerId, roomState, battleState, turnResult, { action, playerHp, mpAfter = null, finalBlow = '', actionMeta = null }) {
  const player = roomState.players.get(playerId)
  battleState.end()
  roomState.activeBattles.delete(playerId)
  // The defeated enemy is gone; the room is empty again for this player, and
  // safe for exactly one more turn action — the original's `endfight`, which
  // bought you a swing, a re-gear or a step out before the room rolled again.
  if (isProbabilistic(roomState.roomId)) {
    roomState.setPresentEnemy(playerId, null, { grace: true })
  }
  // A ranked enemy with a lair rests from this moment (game-data/boss-rest.js).
  // The mirror learns it now, before the row commits, so the very next roll
  // in the lair already strips it; the row's write follows in persistBattleWin
  // with the same timestamp. The card and the feed say how long.
  const killedAt = Date.now()
  battleState.killedAt = killedAt
  const restMinutes = restMinutesFor(battleState.enemy)
  let bossRest = null
  if (restMinutes > 0) {
    // The same shape the room payload carries (services/boss-rest-service), so
    // the client can set the lair's box from the victory alone; the Boss Chest is
    // fresh by definition — this kill just filled it.
    const { BOSS_CHEST_LOOT } = require('./room-action-handlers')
    const chest = BOSS_CHEST_LOOT.find((c) => c.bossSlug === battleState.enemySlug) || null
    bossRest = {
      slug: battleState.enemySlug,
      name: battleState.enemyName,
      level: battleState.enemy.level,
      rank: battleState.enemy.rank,
      lair: battleState.enemy.lair,
      restMinutes,
      restingUntil: killedAt + restMinutes * 60 * 1000,
      secondsRemaining: restMinutes * 60,
      totalSeconds: restMinutes * 60,
      chest: chest ? { action: chest.action, label: chest.label, opened: false } : null,
      testReset: isTestResetEnabled(),
    }
    noteKill(playerId, battleState.enemySlug, killedAt)
  }
  const slainTraveler = getTravelerByEnemySlug(battleState.enemySlug)
  if (slainTraveler) travelerState.onTravelerKilled(slainTraveler.id, roomState.roomId)

  // Roll the rewards (and what the card says about them) before the victory
  // event, so it can be emitted now; the grant lands in the background.
  const rewards = await prepareBattleWinRewards(playerId, battleState)
  const { xpAwarded, goldAwarded, droppedSlugs, dropDetails } = rewards

  const rewardParts = [`+${xpAwarded} XP`, `+${goldAwarded} Gold`]
  if (droppedSlugs.length > 0) rewardParts.push(`+${droppedSlugs.join(', ')}`)
  const winMsg = `${finalBlow}You defeated the ${battleState.enemyName}! ${rewardParts.join('  ')}`
  // The killing turn's row: the enemy fell before it could answer.
  recordLedger(battleState, turnResult, {
    playerHp,
    playerMp: mpAfter?.mp ?? null,
    enemyActed: false,
    actionMeta,
  })

  // Fire DB persistence in the background; level-up event emitted via backgroundWork
  const backgroundWork = settleBattleWinPersistence(playerId, battleState, rewards)

  return {
    success: true,
    action,
    backgroundWork,
    playerEvents: [
      {
        event: 'battle:victory',
        payload: {
          enemyName: battleState.enemyName,
          xpAwarded,
          goldAwarded,
          droppedItems: droppedSlugs,
          lastTurnResult: turnResult,
          turns: battleState.turns,
          ...(mpAfter ? { playerMp: mpAfter.mp, playerMpMax: mpAfter.mpMax } : {}),
          message: winMsg,
          clearRoomEnemies: isProbabilistic(roomState.roomId),
          // The boss's rest, for the card's line and the kill list's clock.
          ...(bossRest ? { bossRest } : {}),
          summary: {
            outcome: 'WIN',
            enemyName: battleState.enemyName,
            enemyIcon: battleState.enemyName,
            enemySlug: battleState.enemySlug,
            turnsCount: battleState.turnCount,
            totalDamageDealt: battleState.totalDamageDealt,
            totalDamageReceived: battleState.totalDamageReceived,
            maxSingleHit: battleState.maxSingleHit,
            xpEarned: xpAwarded,
            goldEarned: goldAwarded,
            itemsDropped: droppedSlugs,
            dropDetails,
            multiplayerBonus: battleState.multiplayerBonusUsed,
            lastTurn: battleState.lastTurnResult,
            // The card's line: "The Gator is down for 5 minutes."
            ...(bossRest ? { bossRest } : {}),
          },
        },
      },
      ...(bossRestEvent(roomState, bossRest) ? [bossRestEvent(roomState, bossRest)] : []),
    ],
    broadcastEvents: [
      {
        event: 'action:feedback',
        targetRoomId: roomState.roomId,
        payload: roomBroadcast(player, makeFeedback(action, 'info', `${player?.username ?? 'Someone'} defeated the ${battleState.enemyName}!`)),
      },
    ],
  }
}

/**
 * The rest's own feed line, after the victory's: "The Gator is down. The
 * marsh is safe for 5 minutes." Only when the kill was in the lair (a boss
 * that strayed — none today — would rest without the room being yours).
 */
function bossRestEvent(roomState, bossRest) {
  if (!bossRest || bossRest.lair !== roomState.roomId) return null
  const length = formatRestMinutes(bossRest.restMinutes)
  return {
    event: 'action:feedback',
    // `roomPatch` is the client's generic room merge: the lair reads SAFE
    // and shows the clock from this line on, before the victory settles.
    payload: makeFeedback('boss_rest', 'info', `The ${bossRest.name} is down. This room is safe to you for ${length}.`, {
      bossRest,
      roomPatch: { bossRest, isSafe: true },
    }),
  }
}

/**
 * Take what the enemy's turn lifted off the player besides HP: the gold a
 * thief pickpocketed and the MP a drain pulled, in one statement, each capped
 * at what the player has. Writes the amounts that actually moved back onto
 * `effects` (`stolen`, `mpDrained`) so the feed and the payload say what
 * happened rather than what was rolled. Returns the new balances, or null
 * when the turn took nothing.
 * @returns {Promise<{ currency: number, mp: number, mpMax: number } | null>}
 */
async function applyEnemyTheft(playerId, effects) {
  const gold = Math.max(0, Math.floor(Number(effects?.stealRoll) || 0))
  const mp = Math.max(0, Math.floor(Number(effects?.mpDrainRoll) || 0))
  if (gold === 0 && mp === 0) return null
  const rows = await prisma.$queryRawUnsafe(
    `WITH prev AS (SELECT currency AS prev_currency, mp AS prev_mp FROM "User" WHERE id = $1)
     UPDATE "User"
     SET currency = GREATEST(0, currency - $2::int), mp = GREATEST(0, mp - $3::int)
     WHERE id = $1
     RETURNING currency, mp, "mpMax",
       (SELECT prev_currency FROM prev) AS "prevCurrency", (SELECT prev_mp FROM prev) AS "prevMp"`,
    playerId,
    gold,
    mp
  )
  const row = rows[0]
  if (!row) return null
  effects.stolen = Number(row.prevCurrency) - Number(row.currency)
  effects.mpDrained = Number(row.prevMp) - Number(row.mp)
  return { currency: Number(row.currency), mp: Number(row.mp), mpMax: Number(row.mpMax) }
}

/** The payload fields a theft changes: the live MP and gold after it. */
function theftFields(theft) {
  if (!theft) return {}
  return { playerMp: theft.mp, playerMpMax: theft.mpMax, playerCurrency: theft.currency }
}

/**
 * File this turn's ledger row on the fight and return it for the payload.
 * Every path that resolves a turn calls this once, after the enemy's answer
 * has landed, so the row's HP is what the player sees. A bare test double
 * without the method still gets its row back.
 * @param {BattleState} battleState
 * @param {Object} turn  The resolved turn record.
 * @param {{ playerHp: number, playerMp?: number|null, absorbed?: number, actionMeta?: Object|null, enemyActed?: boolean }} extras
 */
function recordLedger(battleState, turn, extras) {
  const row = compactTurn(turn, { turn: battleState.turnCount, enemyHp: battleState.enemyCurrentHp, ...extras })
  if (typeof battleState.recordLedgerTurn === 'function') battleState.recordLedgerTurn(row)
  return row
}

// ─── start_battle ───────────────────────────────────────────────────────────

/**
 * A static room's `challenge` (game-data/room-enemies.js): the quests that must
 * all be turned in before its boss can be fought. Data on the spawn table,
 * evaluated here, so the rule lives beside the enemy it protects and no path
 * into a fight skips it.
 */
async function meetsChallenge(playerId, challenge) {
  const questIds = challenge?.requiresCompletedQuests ?? []
  if (questIds.length === 0) return true
  const done = await prisma.questProgress.count({
    where: { userId: playerId, completed: true, questId: { in: questIds } },
  })
  return done >= questIds.length
}

async function executeStartBattle(action, playerId, roomState) {
  const player = roomState.players.get(playerId)
  if (!player) return errorResult('start_battle', 'Player not found in this room')

  if (roomState.activeBattles.has(playerId)) {
    return errorResult('start_battle', 'You are already in a battle.')
  }

  // `spell` — { def, level, cost }, built server-side by room-state's
  // cast_spell — opens the fight with a spell instead of a weapon strike.
  // `skill` — the same shape from use_skill — opens it with a Slice, Smash,
  // Aim or Magic Strike: a weapon swing with the skill's bonus on it.
  //
  // All three sit on the action itself, beside `type`, the way a move's
  // `authorizedMove` does — never in `action.data`, which is the half the
  // socket layer fills from the client. They used to be read from `data`, so a
  // client could send its own `spell`: the MP charge ran on whatever `cost` it
  // named (a negative one paid out) before the roll threw on the missing formula.
  const { enemySlug } = action.data || {}
  const isAutoInitiated = action.isAutoInitiated === true
  const spell = action.spell ?? null
  const skill = action.skill ?? null
  if (!enemySlug) return errorResult('start_battle', 'No enemy specified.')

  // A traveler (the field's bunny) is fought wherever it happens to be
  // standing; it belongs to no room's table and never to the per-player slot.
  const traveler = getTravelerByEnemySlug(enemySlug)
  if (traveler) {
    if (!travelerState.isTravelerInRoom(traveler.id, roomState.roomId)) {
      return errorResult('start_battle', `The ${traveler.name} isn't here.`)
    }
  } else if (isProbabilistic(roomState.roomId)) {
    if (roomState.getPresentEnemy(playerId) !== enemySlug) {
      return errorResult('start_battle', 'That enemy is not here.')
    }
  } else {
    const roomConfig = getRoomEnemies(roomState.roomId)
    if (!roomConfig || !roomConfig.enemies.includes(enemySlug)) {
      return errorResult('start_battle', 'That enemy is not here.')
    }
  }
  // A boss that stands in plain sight but will not be fought until the
  // player has earned it — the Master Temple's Guardian behind its four
  // tests. Declared on the room's spawn table so the rule lives beside the
  // enemy it protects, and checked here so no path into a fight skips it.
  // The Guardian rolls into the slot like any lair boss now (5 Nov 2026); the
  // gate is on the swing, as the original's "You can't challenge" was.
  const challenge = getRoomEnemies(roomState.roomId)?.challenge
  if (challenge && !traveler && !(await meetsChallenge(playerId, challenge))) {
    return errorResult('start_battle', challenge.message || 'You cannot fight that yet.')
  }

  const enemy = getEnemy(enemySlug)
  if (!enemy) return errorResult('start_battle', 'Unknown enemy.')

  const playerStats = await fetchPlayerStats(playerId)
  if (!playerStats) return errorResult('start_battle', 'Could not load your stats.')

  // Bug fix #5: prevent dead players from initiating combat
  if (playerStats.hp <= 0) return errorResult('start_battle', 'You cannot fight while dead.')

  const equippedWeapon = await fetchEquippedWeapon(playerId)
  const { weaponCategory: equippedWeaponCategory, ammoSlug } = equippedWeapon

  // Engaging with an empty quiver: refuse before the battle exists rather than
  // opening one the player cannot act in. An aggressive enemy that jumps you
  // (isAutoInitiated) still starts a battle — it attacks regardless of your ammo.
  const isAdvantageTurn = enemy.isAggressive && isAutoInitiated
  // A spell fires no shot, so it spends no ammo — an empty quiver does not stop a Fireball.
  let ammo = null
  if (ammoSlug && !isAdvantageTurn && !spell) {
    ammo = await readAmmo(playerId, ammoSlug)
    if (!ammo || ammo.remaining <= 0) {
      const name = ammo?.name || (await ammoDisplayName(ammoSlug))
      return errorResult('start_battle', `You're out of ${name}s! Equip another weapon.`)
    }
  }

  // A spell is paid for before the fight exists, so a cast the player cannot
  // afford is refused outright rather than opening a battle they never struck
  // in. It is paid whatever the enemy does with it: a dodge, a block or magic
  // immunity wastes the cast, not the attempt (Nov 2026; the original spent
  // no MP on any of the three).
  let spellMp = null
  if (spell && !isAdvantageTurn) {
    spellMp = await chargeSpellMp(playerId, spell)
    if (!spellMp) return errorResult('start_battle', notEnoughMpMessage(spell))
    roomState.updatePlayer(playerId, (state) => ({ ...state, mp: spellMp.mp }))
  }

  // A skill strike is paid for the same way, dodged, blocked or fizzled alike.
  // The one strike dropped before anything is charged is one the weapon itself
  // cannot make: a Slice or Magic Strike at something airborne, or behind a
  // weapon the enemy shrugs off, goes in as a plain missed swing (the deck
  // greys those rows; see skillCanLand).
  let strike = skill && !isAdvantageTurn && skillCanLand(skill, enemy, equippedWeaponCategory, playerIsFlying(playerStats, equippedWeapon)) ? skill : null
  let skillMp = null
  if (strike) {
    skillMp = await chargeSpellMp(playerId, strike)
    if (!skillMp) return errorResult('start_battle', notEnoughMpMessage(strike, 'use'))
    roomState.updatePlayer(playerId, (state) => ({ ...state, mp: skillMp.mp }))
  }

  // The enemy may step out of the opening blow entirely. Rolled after the MP
  // went, so a dodged cast or strike was still a cast or strike.
  const enemyDodged = !isAdvantageTurn && rollEnemyDodge(enemy)

  const battleState = new BattleState({ playerId, roomId: roomState.roomId, enemy, playerStats, equippedWeaponCategory, gear: equippedWeapon })
  roomState.activeBattles.set(playerId, battleState)
  travelerState.onBattleStarted(roomState.roomId)

  await prisma.user.update({ where: { id: playerId }, data: { inFight: true } })
  roomState.touchActivity()

  // ─── Resolve first turn immediately ──────────────────────────────────────
  const otherCombatants = getOtherCombatantCount(roomState, playerId)

  let firstTurn
  let killedByOpening = false
  if (isAdvantageTurn) {
    // Enemy gets a free hit — player was entering the room, no counter-attack
    const enemyAtk = resolveEnemyAttack(battleState, otherCombatants)
    firstTurn = {
      playerDealtDamage: 0,
      enemyDealtDamage: enemyAtk.enemyFinal,
      playerRaw: null,
      enemyRaw: enemyAtk.enemyRaw,
      enemyBlocked: 0,
      playerBlocked: enemyAtk.playerBlock,
      // The stat the player will swing with — DEX behind a bow — so the panel can
      // show the roll range before the first strike.
      playerStrMax: Math.floor(pickPlayerOffensiveStat(battleState) * (1 + otherCombatants * 0.1)),
      playerDefMax: enemyAtk.effectiveDef,
      enemyStrMax: enemy.att,
      multiplayerBonus: otherCombatants > 0,
      bonusPercent: otherCombatants * 10,
      missedFlyingMelee: false,
      weaponCategory: battleState.equippedWeaponCategory,
      enemyDamageType: enemyAtk.enemyDamageType,
      // An ambush swing is a normal enemy attack, so it can roll a special too.
      enemyAction: enemyAtk.enemyAction,
      spell: null,
      skill: null,
      immuneToMagic: false,
      immuneToWeapon: null,
      playerDodged: enemyAtk.dodged,
      enemyEffects: enemyAtk.effects,
      poisonApplied: enemyAtk.poisonApplied,
      petrifyApplied: enemyAtk.petrifyApplied,
      extraHits: enemyAtk.extraHits,
      enemyDodged: false,
      petrified: false,
      melted: false,
    }
    battleState.recordTurn(0, enemyAtk.enemyFinal, otherCombatants > 0, firstTurn)
  } else {
    // Player-initiated — normal full turn, or the spell or skill that opened
    // the fight.
    firstTurn = resolveTurn(battleState, otherCombatants, { spell, skill: strike, enemyDodged, canMultiShot: !ammo || ammo.remaining >= 2 })
    battleState.applyDamageToEnemy(totalDamageToEnemy(firstTurn))
    // A dart that opened the fight leaves its poison, and the poison burns
    // once on the turn it is set.
    settleEnemyPoison(battleState, firstTurn)
    // The opening blow killed it: it fell before it could answer, as on every
    // later turn (executePlayerAttack returns before the enemy's hit lands).
    // Its rolled swing is discarded, so neither the HP nor the line carry it.
    killedByOpening = recordPlayerTurn(battleState, firstTurn)
  }
  settleEnemyAftermath(battleState, firstTurn)

  battleState.incrementTurn()

  // The opening shot spends a round. Only a player-initiated turn fires — an
  // advantage turn is the enemy's swing, not yours. A dodged shot still left
  // the string, so it is spent like any other.
  let ammoRemaining = null
  let ammoInventory = null
  if (ammo) {
    ;({ remaining: ammoRemaining, inventory: ammoInventory } = await consumeAmmo(playerId, ammo, firstTurn.extraShot ? 2 : 1))
  }

  // Land the enemy's hit: Magic Armor first, then HP, plus any poison it left.
  const updatedPlayer = await applyEnemyHit(playerId, {
    damage: firstTurn.enemyDealtDamage + (firstTurn.enemyEffects?.hpDrained || 0),
    poisonApplied: firstTurn.poisonApplied,
  })
  const theft = await applyEnemyTheft(playerId, firstTurn.enemyEffects)
  if (theft) roomState.updatePlayer(playerId, (state) => ({ ...state, mp: theft.mp }))
  const newPlayerHp = Math.max(0, updatedPlayer.hp)
  // Mirror the new HP into the in-memory room state so non-battle reads (e.g. rest)
  // don't operate on a stale, pre-damage value.
  roomState.updatePlayer(playerId, (state) => ({ ...state, hp: newPlayerHp }))

  const snapshot = battleState.getSnapshot()

  const startPayload = {
    ...snapshot,
    // Use the pre-damage enemy HP so the client renders the enemy at full health
    // before the turn animation plays. getSnapshot() reflects post-damage state,
    // which would be 0 on a 1-turn kill and prevent the HP bar drain from showing.
    enemyCurrentHp: snapshot.enemyCurrentHp > 0 ? snapshot.enemyCurrentHp : snapshot.enemyMaxHp,
    enemyIcon: enemy.name,
    enemyLevel: enemy.level,
    enemyRank: enemy.rank ?? null,
    enemyAtt: enemy.att,
    enemyDef: enemy.def,
    enemyDescription: enemy.description,
    // The HUD's tag row (perks, Flying, attack type, immunities) — static per
    // enemy, sent once here and again on resume so a reconnect keeps it.
    enemyTraits: getEnemyTraits(enemy),
    isAdvantageTurn,
    playerHp: playerStats.hp,
    playerHpMax: playerStats.hpMax,
    // Effective offensive stat (STR melee, DEX ranged, with the group bonus):
    // the top of the Attack roll, shown as its damage range from turn one.
    playerStr: Math.floor(pickPlayerOffensiveStat(battleState) * (1 + otherCombatants * 0.1)),
    playerDef: battleState.baseDef,
  }

  let attackDesc
  if (isAdvantageTurn) {
    attackDesc = `You enter the area and the ${enemy.name} immediately attacks!`
  } else if (describeNoAttack(enemy.name, firstTurn)) {
    attackDesc = describeNoAttack(enemy.name, firstTurn)
  } else if (firstTurn.spell) {
    attackDesc = describeSpellStrike(enemy.name, firstTurn)
  } else {
    // The same notes a later turn's swing carries: the group bonus, and the
    // quiver after the shot.
    let extra = ''
    if (firstTurn.multiplayerBonus) extra += ` (+${firstTurn.bonusPercent}% group bonus)`
    if (ammoRemaining !== null) extra += ` (${ammoRemaining} left)`
    attackDesc = firstTurn.skill
      ? describeSkillStrike(enemy.name, firstTurn, extra) + describeExtraShot(enemy.name, firstTurn.extraShot)
      : describeWeaponStrike(enemy.name, firstTurn, extra) + describeExtraShot(enemy.name, firstTurn.extraShot)
  }
  if (!isAdvantageTurn) attackDesc += describeEnemyPoison(enemy.name, firstTurn)
  // A dead enemy has no line: the victory card says what the blow did. Unless
  // it stood back up (Resurrect), in which case that is the whole of its turn.
  const defenseDesc = killedByOpening
    ? firstTurn.enemyEffects?.resurrected ? `The ${enemy.name} RISES AGAIN!` : ''
    : describeEnemyAttack(enemy.name, firstTurn.enemyDealtDamage, firstTurn.enemyAction, '', firstTurn.playerDodged, firstTurn) +
      describeHitExtras(updatedPlayer)

  const turnPayload = {
    ...snapshot,
    playerHp: newPlayerHp,
    playerHpMax: updatedPlayer.hpMax,
    playerDealtDamage: firstTurn.playerDealtDamage,
    enemyDealtDamage: firstTurn.enemyDealtDamage,
    playerRaw: firstTurn.playerRaw,
    enemyRaw: firstTurn.enemyRaw,
    playerBlocked: firstTurn.playerBlocked,
    enemyBlocked: firstTurn.enemyBlocked,
    playerStrMax: firstTurn.playerStrMax,
    playerDefMax: firstTurn.playerDefMax,
    enemyStrMax: firstTurn.enemyStrMax,
    multiplayerBonus: firstTurn.multiplayerBonus,
    bonusPercent: firstTurn.bonusPercent,
    missedFlyingMelee: firstTurn.missedFlyingMelee,
    weaponCategory: firstTurn.weaponCategory,
    enemyDamageType: firstTurn.enemyDamageType,
    enemyAction: firstTurn.enemyAction ?? null,
    spell: firstTurn.spell ?? null,
    skill: firstTurn.skill ?? null,
    immuneToMagic: firstTurn.immuneToMagic ?? false,
    immuneToWeapon: firstTurn.immuneToWeapon ?? null,
    extraShot: firstTurn.extraShot ?? null,
    playerDodged: firstTurn.playerDodged ?? false,
    absorbed: updatedPlayer.absorbed,
    magicArmorLeft: updatedPlayer.magicArmorLeft,
    poisonApplied: updatedPlayer.poisoned > 0 ? { clicks: updatedPlayer.poisoned } : null,
    ...behaviourTurnFields(firstTurn),
    ...(spellMp ? { playerMp: spellMp.mp, playerMpMax: spellMp.mpMax } : {}),
    ...(skillMp ? { playerMp: skillMp.mp, playerMpMax: skillMp.mpMax } : {}),
    ...theftFields(theft),
    ...(ammoSlug && !spell ? { ammo: { slug: ammoSlug, remaining: ammoRemaining } } : {}),
    message: [attackDesc, defenseDesc].filter(Boolean).join(' '),
  }
  // The opening turn's ledger row. The enemy only answered if it survived
  // the player's opening blow (it always acts on an ambush).
  turnPayload.ledgerTurn = recordLedger(battleState, firstTurn, {
    playerHp: newPlayerHp,
    playerMp: turnPayload.playerMp ?? null,
    absorbed: updatedPlayer.absorbed,
    enemyActed: isAdvantageTurn || !battleState.isEnemyDead(),
  })

  const playerEvents = [
    { event: 'battle:started', payload: startPayload },
    { event: 'battle:turn', payload: turnPayload },
    // Spending a round changes inventory — push it so the panel's arrow count
    // tracks the fight instead of going stale until the next refresh.
    ...(ammoInventory ? [{ event: 'inventory:update', payload: { inventory: ammoInventory } }] : []),
  ]

  // Victory check (only possible on player-initiated turn)
  let startBattleBackgroundWork
  if (!isAdvantageTurn && battleState.isEnemyDead()) {
    battleState.end()
    roomState.activeBattles.delete(playerId)
    // The defeated enemy is gone; the room is empty again for this player, and
    // safe for exactly one more turn action — the original's `endfight`, which
    // bought you a swing, a re-gear or a step out before the room rolled again.
    if (isProbabilistic(roomState.roomId)) {
      roomState.setPresentEnemy(playerId, null, { grace: true })
    }
    // A shared traveler dies for everyone: it leaves the field until it
    // respawns. A no-op if another player's kill already took it.
    const slainTraveler = getTravelerByEnemySlug(enemySlug)
    if (slainTraveler) travelerState.onTravelerKilled(slainTraveler.id, roomState.roomId)

    const rewards = await prepareBattleWinRewards(playerId, battleState)
    const { xpAwarded, goldAwarded, droppedSlugs, dropDetails } = rewards

    const rewardParts = [`+${xpAwarded} XP`, `+${goldAwarded} Gold`]
    if (droppedSlugs.length > 0) rewardParts.push(`+${droppedSlugs.join(', ')}`)
    playerEvents.push({
      event: 'battle:victory',
      payload: {
        enemyName: enemy.name,
        xpAwarded,
        goldAwarded,
        droppedItems: droppedSlugs,
        lastTurnResult: firstTurn,
        turns: battleState.turns,
        ...(spellMp ? { playerMp: spellMp.mp, playerMpMax: spellMp.mpMax } : {}),
    ...(skillMp ? { playerMp: skillMp.mp, playerMpMax: skillMp.mpMax } : {}),
        message: `${firstTurn.poisonTick?.killed ? 'The poison finishes it. ' : ''}You defeated the ${enemy.name}! ${rewardParts.join('  ')}`,
        clearRoomEnemies: isProbabilistic(roomState.roomId),
        summary: {
          outcome: 'WIN',
          enemyName: enemy.name,
          enemyIcon: enemy.name,
          enemySlug: enemy.slug,
          turnsCount: battleState.turnCount,
          totalDamageDealt: battleState.totalDamageDealt,
          totalDamageReceived: battleState.totalDamageReceived,
          maxSingleHit: battleState.maxSingleHit,
          xpEarned: xpAwarded,
          goldEarned: goldAwarded,
          itemsDropped: droppedSlugs,
          dropDetails,
          multiplayerBonus: battleState.multiplayerBonusUsed,
          lastTurn: battleState.lastTurnResult,
        },
      },
    })

    startBattleBackgroundWork = settleBattleWinPersistence(playerId, battleState, rewards)
  } else if (newPlayerHp <= 0) {
    // Defeat check — an ambush that killed on the opening turn.
    playerEvents.push(
      await resolveBattleDefeat(playerId, roomState, battleState, enemy.name, enemy.slug)
    )
  }

  const broadcastMsg = isAdvantageTurn
    ? `${player.username} is attacked by ${withArticle(enemy.name)}!`
    : `${player.username} engages ${withArticle(enemy.name)}!`

  return {
    success: true,
    action: 'start_battle',
    backgroundWork: startBattleBackgroundWork,
    playerEvents,
    broadcastEvents: [
      {
        event: 'action:feedback',
        targetRoomId: roomState.roomId,
        payload: roomBroadcast(player, makeFeedback('start_battle', 'info', broadcastMsg)),
      },
    ],
  }
}

// ─── player_attack ──────────────────────────────────────────────────────────

async function executePlayerAttack(action, playerId, roomState) {
  const player = roomState.players.get(playerId)
  if (!player) return errorResult('player_attack', 'Player not found in this room')

  const battleState = roomState.activeBattles.get(playerId)
  if (!battleState || !battleState.isActive) {
    return errorResult('player_attack', 'You are not in a battle.')
  }

  // `spell` — { def, level, cost }, built server-side by room-state's
  // cast_spell — makes this turn a spell strike instead of a weapon swing.
  // `skill` — the same shape from use_skill — puts a Slice, Smash, Aim or
  // Magic Strike bonus on this turn's swing. Read off the action, not
  // `action.data`, which is client-filled — see executeStartBattle.
  const spell = action?.spell ?? null
  const skill = action?.skill ?? null

  const [liveStats, liveWeapon] = await Promise.all([fetchPlayerStats(playerId), fetchEquippedWeapon(playerId)])
  if (!liveStats) return errorResult('player_attack', 'Could not load your stats.')
  battleState.updateStats(liveStats, liveWeapon)

  // Out of ammo: reject the shot without advancing the battle. The enemy does
  // NOT get a free counterattack — matching the original, and leaving the player
  // their turn to equip something else (which does cost a turn) instead of being
  // beaten to death unable to act. A spell fires no shot, so it never runs dry.
  // Stone takes no action of its own: the turn passes, the enemy swings, and
  // nothing below is charged or spent for it.
  const petrified = battleState.isPetrified

  const { ammoSlug } = liveWeapon
  let ammo = null
  if (ammoSlug && !spell && !petrified) {
    ammo = await readAmmo(playerId, ammoSlug)
    if (!ammo || ammo.remaining <= 0) {
      const name = ammo?.name || (await ammoDisplayName(ammoSlug))
      return errorResult('player_attack', `You're out of ${name}s! Equip another weapon.`)
    }
  }

  // Not enough MP is treated like an empty quiver: the cast is refused and the
  // battle does not advance. (The original let the enemy swing anyway — a
  // mis-click cost you a turn — which is treated here as a defect, not canon.)
  // A cast that goes through is paid whatever the enemy does with it: a dodge,
  // a block or magic immunity wastes the cast, not the attempt (Nov 2026; the
  // original spent no MP on any of the three).
  let spellMp = null
  if (spell && !petrified) {
    spellMp = await chargeSpellMp(playerId, spell)
    if (!spellMp) return errorResult('player_attack', notEnoughMpMessage(spell))
    roomState.updatePlayer(playerId, (state) => ({ ...state, mp: spellMp.mp }))
  }

  // A skill strike pays the same way, dodged, blocked or fizzled alike. Only a
  // strike the weapon itself cannot make is dropped unpaid (see skillCanLand).
  const strike = skill && !petrified && skillCanLand(skill, battleState.enemy, liveWeapon.weaponCategory, battleState.isFlying) ? skill : null
  let skillMp = null
  if (strike) {
    skillMp = await chargeSpellMp(playerId, strike)
    if (!skillMp) return errorResult('player_attack', notEnoughMpMessage(strike, 'use'))
    roomState.updatePlayer(playerId, (state) => ({ ...state, mp: skillMp.mp }))
  }

  // The enemy may step out of the whole attack. Rolled after the MP went, so
  // a dodged cast or strike was still a cast or strike; the arrow is spent
  // below the same way.
  const enemyDodged = !petrified && rollEnemyDodge(battleState.enemy)

  const otherCombatants = getOtherCombatantCount(roomState, playerId)
  const turnResult = resolveTurn(battleState, otherCombatants, { spell: petrified ? null : spell, skill: strike, enemyDodged, canMultiShot: !ammo || ammo.remaining >= 2 })

  // The shot resolved — spend the round, dodged or not: the arrow flew.
  let ammoRemaining = null
  let ammoInventory = null
  if (ammo) {
    ;({ remaining: ammoRemaining, inventory: ammoInventory } = await consumeAmmo(playerId, ammo, turnResult.extraShot ? 2 : 1))
  }

  battleState.applyDamageToEnemy(totalDamageToEnemy(turnResult))
  // The dart's poison goes on, and whatever poison is running burns, before
  // the enemy's behaviours settle and before its answer.
  settleEnemyPoison(battleState, turnResult)
  settleEnemyAftermath(battleState, turnResult)
  battleState.incrementTurn()
  // A killing blow is filed without the enemy's answer (see recordPlayerTurn):
  // the summary once counted that discarded swing as damage taken.
  const killed = recordPlayerTurn(battleState, turnResult)

  // Victory check
  if (killed) {
    const finalBlow = turnResult.poisonTick?.killed
      ? 'The poison finishes it. '
      : turnResult.spell
        ? `Your ${turnResult.spell.name} finishes it. `
        : turnResult.skill
          ? `Your ${turnResult.skill.name} finishes it. `
          : ''
    return await resolveVictory(playerId, roomState, battleState, turnResult, {
      action: 'player_attack',
      playerHp: player.hp,
      mpAfter: spellMp ?? skillMp ?? null,
      finalBlow,
    })
  }

  // One atomic statement for the hit — Magic Armor first, then HP, plus any
  // poison it left — so concurrent updates never read-modify-write.
  const updatedPlayer = await applyEnemyHit(playerId, {
    damage: turnResult.enemyDealtDamage + (turnResult.enemyEffects?.hpDrained || 0),
    poisonApplied: turnResult.poisonApplied,
  })
  const theft = await applyEnemyTheft(playerId, turnResult.enemyEffects)
  if (theft) roomState.updatePlayer(playerId, (state) => ({ ...state, mp: theft.mp }))
  const newHp = Math.max(0, updatedPlayer.hp)
  // Mirror the new HP into the in-memory room state so non-battle reads (e.g. rest)
  // don't operate on a stale, pre-damage value.
  roomState.updatePlayer(playerId, (state) => ({ ...state, hp: newHp }))

  // The turn's ledger row, with HP as it stands after the enemy's answer.
  const ledgerTurn = recordLedger(battleState, turnResult, {
    playerHp: newHp,
    playerMp: spellMp?.mp ?? skillMp?.mp ?? theft?.mp ?? null,
    absorbed: updatedPlayer.absorbed,
  })

  // Death check
  if (newHp <= 0) {
    return {
      success: true,
      action: 'player_attack',
      playerEvents: [
        await resolveBattleDefeat(
          playerId,
          roomState,
          battleState,
          battleState.enemyName,
          battleState.enemySlug
        ),
      ],
      // Bug fix #4: notify room of defeat
      broadcastEvents: [
        {
          event: 'action:feedback',
          targetRoomId: roomState.roomId,
          payload: roomBroadcast(player, makeFeedback('player_attack', 'info', `${player.username} was defeated by the ${battleState.enemyName}...`)),
        },
      ],
    }
  }

  // Fight continues
  const snapshot = battleState.getSnapshot()
  const parts = []
  if (describeNoAttack(battleState.enemyName, turnResult)) {
    parts.push(describeNoAttack(battleState.enemyName, turnResult))
  } else if (turnResult.spell) {
    parts.push(describeSpellStrike(battleState.enemyName, turnResult))
  } else {
    let extra = ''
    if (turnResult.multiplayerBonus) extra += ` (+${turnResult.bonusPercent}% group bonus)`
    if (ammoRemaining !== null) extra += ` (${ammoRemaining} left)`
    parts.push(
      turnResult.skill
        ? describeSkillStrike(battleState.enemyName, turnResult, extra)
        : describeWeaponStrike(battleState.enemyName, turnResult, extra)
    )
  }
  if (turnResult.extraShot) parts.push(describeExtraShot(battleState.enemyName, turnResult.extraShot).trim())
  const poisonLine = describeEnemyPoison(battleState.enemyName, turnResult).trim()
  if (poisonLine) parts.push(poisonLine)
  parts.push(
    describeEnemyAttack(
      battleState.enemyName,
      turnResult.enemyDealtDamage,
      turnResult.enemyAction,
      '',
      turnResult.playerDodged,
      turnResult
    ) + describeHitExtras(updatedPlayer)
  )

  return {
    success: true,
    action: 'player_attack',
    playerEvents: [
      {
        event: 'battle:turn',
        payload: {
          ...snapshot,
          playerHp: newHp,
          playerHpMax: updatedPlayer.hpMax,
          playerDealtDamage: turnResult.playerDealtDamage,
          enemyDealtDamage: turnResult.enemyDealtDamage,
          playerRaw: turnResult.playerRaw,
          enemyRaw: turnResult.enemyRaw,
          playerBlocked: turnResult.playerBlocked,
          enemyBlocked: turnResult.enemyBlocked,
          playerStrMax: turnResult.playerStrMax,
          playerDefMax: turnResult.playerDefMax,
          enemyStrMax: turnResult.enemyStrMax,
          multiplayerBonus: turnResult.multiplayerBonus,
          bonusPercent: turnResult.bonusPercent,
          missedFlyingMelee: turnResult.missedFlyingMelee,
          weaponCategory: turnResult.weaponCategory,
          enemyDamageType: turnResult.enemyDamageType,
          enemyAction: turnResult.enemyAction ?? null,
          spell: turnResult.spell ?? null,
          skill: turnResult.skill ?? null,
          immuneToMagic: turnResult.immuneToMagic ?? false,
          immuneToWeapon: turnResult.immuneToWeapon ?? null,
          extraShot: turnResult.extraShot ?? null,
          playerDodged: turnResult.playerDodged ?? false,
          absorbed: updatedPlayer.absorbed,
          magicArmorLeft: updatedPlayer.magicArmorLeft,
          poisonApplied: updatedPlayer.poisoned > 0 ? { clicks: updatedPlayer.poisoned } : null,
          ...behaviourTurnFields(turnResult),
          ...(spellMp ? { playerMp: spellMp.mp, playerMpMax: spellMp.mpMax } : {}),
    ...(skillMp ? { playerMp: skillMp.mp, playerMpMax: skillMp.mpMax } : {}),
          ...theftFields(theft),
          ...(ammoSlug && !spell ? { ammo: { slug: ammoSlug, remaining: ammoRemaining } } : {}),
          message: parts.join(' '),
          ledgerTurn,
        },
      },
      // Spending a round changes inventory — keep the panel's count live.
      ...(ammoInventory ? [{ event: 'inventory:update', payload: { inventory: ammoInventory } }] : []),
    ],
  }
}

// ─── support turn (in-battle use_item / equip_item / unequip_item) ─────────
//
// Player spends their turn on a non-attack action (drink potion, swap weapon).
// The enemy still gets a full counterattack. Returns event(s) the caller appends
// to its own result. If the counterattack drops player HP to 0, the battle ends
// with the standard defeat flow.
async function resolveSupportTurn(playerId, roomState, actionMeta) {
  const battleState = roomState.activeBattles.get(playerId)
  if (!battleState || !battleState.isActive) return { playerEvents: [] }

  const player = roomState.players.get(playerId)
  const playerName = player?.username || 'Player'

  const [liveStats, liveWeapon] = await Promise.all([fetchPlayerStats(playerId), fetchEquippedWeapon(playerId)])
  if (!liveStats) return { playerEvents: [] }
  // A support turn (potion, weapon swap) fires no shot, so it spends no ammo.
  battleState.updateStats(liveStats, liveWeapon)

  const otherCombatants = getOtherCombatantCount(roomState, playerId)
  const enemyAtk = resolveEnemyAttack(battleState, otherCombatants)

  battleState.incrementTurn()
  const turnRecord = {
    playerDealtDamage: 0,
    enemyDealtDamage: enemyAtk.enemyFinal,
    playerRaw: null,
    enemyRaw: enemyAtk.enemyRaw,
    enemyBlocked: 0,
    playerBlocked: enemyAtk.playerBlock,
    // Nothing was swung, but the stats were just re-read: a swap or a MAX
    // shows its new top of swing now, not after the next attack.
    playerStrMax: Math.floor(pickPlayerOffensiveStat(battleState) * (1 + otherCombatants * 0.1)),
    playerDefMax: enemyAtk.effectiveDef,
    enemyStrMax: battleState.enemy.att,
    multiplayerBonus: otherCombatants > 0,
    bonusPercent: otherCombatants * 10,
    missedFlyingMelee: false,
    weaponCategory: battleState.equippedWeaponCategory,
    enemyDamageType: enemyAtk.enemyDamageType,
    // Spending the turn on a potion or a weapon swap doesn't shield you from a
    // special — the counterattack rolls exactly like any other enemy attack.
    enemyAction: enemyAtk.enemyAction,
    spell: null,
    skill: null,
    immuneToMagic: false,
    immuneToWeapon: null,
    playerDodged: enemyAtk.dodged,
    enemyEffects: enemyAtk.effects,
    poisonApplied: enemyAtk.poisonApplied,
    petrifyApplied: enemyAtk.petrifyApplied,
    extraHits: enemyAtk.extraHits,
    enemyDodged: false,
    petrified: false,
    melted: false,
  }
  // The poison you left on it burns on a turn you spend drinking or
  // re-gearing too; the original ticked it on every input in a fight.
  settleEnemyPoison(battleState, turnRecord)
  settleEnemyAftermath(battleState, turnRecord)

  // The burn was the killing blow: the enemy fell before its answer, so its
  // rolled swing is discarded and the turn is a win, exactly as a strike's.
  if (battleState.isEnemyDead()) {
    silenceEnemySide(turnRecord)
    battleState.recordTurn(poisonDamage(turnRecord), 0, otherCombatants > 0, turnRecord)
    return await resolveVictory(playerId, roomState, battleState, turnRecord, {
      action: actionMeta?.kind || 'support_turn',
      playerHp: player?.hp ?? 0,
      finalBlow: 'The poison finishes it. ',
      actionMeta,
    })
  }
  battleState.recordTurn(poisonDamage(turnRecord), enemyAtk.enemyFinal, otherCombatants > 0, turnRecord)

  const updatedPlayer = await applyEnemyHit(playerId, {
    damage: enemyAtk.enemyFinal + (turnRecord.enemyEffects?.hpDrained || 0),
    poisonApplied: enemyAtk.poisonApplied,
  })
  const theft = await applyEnemyTheft(playerId, turnRecord.enemyEffects)
  if (theft) roomState.updatePlayer(playerId, (state) => ({ ...state, mp: theft.mp }))
  const newHp = Math.max(0, updatedPlayer.hp)
  // Mirror the new HP into the in-memory room state so non-battle reads (e.g. rest)
  // don't operate on a stale, pre-damage value.
  roomState.updatePlayer(playerId, (state) => ({ ...state, hp: newHp }))

  // Build the action description string for the battle:turn message.
  const actionDesc = describeSupportAction(actionMeta) + describeEnemyPoison(battleState.enemyName, turnRecord)
  const defenseDesc =
    describeEnemyAttack(battleState.enemyName, enemyAtk.enemyFinal, enemyAtk.enemyAction, '', enemyAtk.dodged, turnRecord) +
    describeHitExtras(updatedPlayer)

  // The turn's ledger row: what was used or done, and the enemy's answer.
  const ledgerTurn = recordLedger(battleState, turnRecord, {
    playerHp: newHp,
    playerMp: theft?.mp ?? null,
    absorbed: updatedPlayer.absorbed,
    actionMeta,
  })

  // Defeat path: enemy counterattack killed the player
  if (newHp <= 0) {
    return {
      playerEvents: [
        await resolveBattleDefeat(
          playerId,
          roomState,
          battleState,
          battleState.enemyName,
          battleState.enemySlug
        ),
      ],
      broadcastEvents: [
        {
          event: 'action:feedback',
          targetRoomId: roomState.roomId,
          payload: roomBroadcast(player, makeFeedback(actionMeta.kind, 'info', `${playerName} was defeated by the ${battleState.enemyName}...`)),
        },
      ],
    }
  }

  const snapshot = battleState.getSnapshot()
  return {
    playerEvents: [
      {
        event: 'battle:turn',
        payload: {
          ...snapshot,
          playerHp: newHp,
          playerHpMax: updatedPlayer.hpMax,
          playerDealtDamage: 0,
          enemyDealtDamage: enemyAtk.enemyFinal,
          playerRaw: null,
          enemyRaw: enemyAtk.enemyRaw,
          playerBlocked: enemyAtk.playerBlock,
          enemyBlocked: 0,
          playerStrMax: turnRecord.playerStrMax,
          playerDefMax: enemyAtk.effectiveDef,
          enemyStrMax: battleState.enemy.att,
          multiplayerBonus: otherCombatants > 0,
          bonusPercent: otherCombatants * 10,
          missedFlyingMelee: false,
          weaponCategory: battleState.equippedWeaponCategory,
          enemyDamageType: enemyAtk.enemyDamageType,
          enemyAction: enemyAtk.enemyAction ?? null,
          skill: null,
          playerDodged: enemyAtk.dodged ?? false,
          absorbed: updatedPlayer.absorbed,
          magicArmorLeft: updatedPlayer.magicArmorLeft,
          poisonApplied: updatedPlayer.poisoned > 0 ? { clicks: updatedPlayer.poisoned } : null,
          ...behaviourTurnFields(turnRecord),
          ...theftFields(theft),
          actionMeta,
          message: [actionDesc, defenseDesc].join(' '),
          ledgerTurn,
        },
      },
    ],
  }
}

function describeSupportAction(meta) {
  if (!meta) return 'You take a moment.'
  // A turn that was not about an item — a search, a pickup, a swing of a
  // pickaxe — carries the line the action already wrote for the feed, which
  // says what happened better than anything assembled from a verb and a noun.
  if (meta.text) return meta.text
  const name = meta.itemName || 'item'
  const effect = meta.effectText ? ` (${meta.effectText})` : ''
  if (meta.kind === 'equip_item') return `You equip the ${name}.`
  if (meta.kind === 'unequip_item') return `You unequip the ${name}.`
  if (meta.kind === 'auto_equip') return `You auto-equip your ${name}${effect}.`
  if (meta.kind === 'cast_spell') return `You cast ${name}${effect}.`
  const verb = meta.actionVerb || 'use'
  // Capitalize the verb's past-tense-ish form for "use" → "use the X"
  return `You ${verb} the ${name}${effect}.`
}

// ─── player_flee ─────────────────────────────────────────────────────────────

async function executePlayerFlee(action, playerId, roomState) {
  const battleState = roomState.activeBattles.get(playerId)
  if (!battleState || !battleState.isActive) {
    return errorResult('player_flee', 'You are not in a battle.')
  }
  if (battleState.isPetrified) {
    return errorResult('player_flee', 'You are stone. You cannot run until it wears off.')
  }

  battleState.end()
  roomState.activeBattles.delete(playerId)
  // A retreat is a fight that ended too: it gets its Battle Log row, with
  // the ledger of how far it got. Never awaited; the escape does not wait.
  void recordBattleFled(playerId, battleState)
  // The enemy is not killed by being run from: it stays in the room's slot,
  // still standing where you left it. The retreat itself is a teleport, and a
  // teleport is never held back by a hostile, so nothing has to be cleared to
  // let the player out. Coming back finds the same enemy at full HP — a fresh
  // BattleState is built from the enemy definition every time — so retreating
  // is a way out of a fight, never a way to whittle something down for free.
  await prisma.user.update({ where: { id: playerId }, data: { inFight: false } })

  // The player retreats to the room they walked in from. The socket layer
  // tracks each player's previous walked room and passes it in; null when there
  // is none — a character who has never moved, or one who arrived by teleport,
  // by rising from death, or by an earlier retreat. The client then simply
  // stays put after escaping.
  const returnRoomId = action?.data?.returnRoomId ?? null

  // The retreat itself is performed by the client moving to this room, so
  // authorize that one destination. `returnRoomId` comes from the socket layer's
  // record of the player's previous room, not from the client. `safeArrival`
  // carries the original's `endfight = 1` to the far end: the room you fall
  // back into does not roll as you arrive, and is safe for one action after.
  if (returnRoomId) {
    grantTeleport(playerId, returnRoomId, { safeArrival: true })
  } else {
    // Nowhere to fall back to — the player did not walk in here. The fight
    // still ends and the room still goes quiet for a beat, which is enough to
    // drink, re-gear or teleport out; the original's retreat set the same flag
    // whether or not the room actually changed. An aggressive enemy still
    // holds the exits after that beat: a lair you teleported into is left the
    // way you came, or by beating what lives there.
    roomState.grantGraceTurn(playerId)
  }

  // Breaking off is personal: you go, the party does not. A member simply
  // leaves it — which is also what lets the retreat land, since a party member
  // may not travel on their own — and a leader hands it on, or it dissolves
  // with them. Same rule as teleporting out of a fight, because the retreat is
  // a teleport.
  const { promotedName } = partyStore.departAlone(playerId)

  return {
    success: true,
    action: 'player_flee',
    playerEvents: [
      {
        event: 'battle:fled',
        payload: {
          message: returnRoomId
            ? `You break off and retreat. The ${battleState.enemyName} is still there, and it will be waiting.`
            : `You break off. You did not walk in here, so there is nowhere to fall back to. The ${battleState.enemyName} lets you be for a moment.`,
          returnRoomId,
        },
      },
      ...(promotedName
        ? [
            {
              event: 'action:feedback',
              payload: makeFeedback('player_flee', 'info', `You retreat alone. ${promotedName} is leading your party now.`),
            },
          ]
        : []),
    ],
  }
}

module.exports = {
  executeStartBattle,
  executePlayerAttack,
  executePlayerFlee,
  resolveSupportTurn,
  // What is in the player's hands, for use_skill's weapon-fit check before a
  // strike is even attempted.
  fetchEquippedWeapon,
  // The quiver readers, for a hunt's refusal before it rolls (room-state.executeHunt).
  readAmmo,
  ammoDisplayName,
  // A blow that kills: the enemy's rolled swing is discarded (tested directly).
  silenceEnemySide,
  recordPlayerTurn,
  // Exported so the shared defeat teardown can be exercised directly: the bug it
  // fixes (an enemy left behind, blocking the respawn move) is invisible from
  // the outside until a player is already stuck.
  resolveBattleDefeat,
  applyEnemyHit,
  // The feed's enemy line, pure, so its wording per attack type can be pinned.
  describeEnemyAttack,
  // The poison the player leaves on an enemy, pure over a BattleState, and
  // the lines it writes — exercised directly by the tests.
  settleEnemyPoison,
  describeEnemyPoison,
  poisonDamage,
}
