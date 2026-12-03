/**
 * A click tick lands before the player's next action.
 *
 * The tick (buff countdowns, regen, poison) is started by an action and not
 * awaited by it, so the result reaches the player without waiting on a write.
 * It used to be off the player's queue too: two fast attacks at lethal HP
 * could kill the enemy on the second while the first click's poison took the
 * player to 0, leaving them dead with a victory and no death card. The next
 * action now waits for the tick. These checks pin that order with a stubbed
 * tick and room. No database. Run: npm test
 */

const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')

const { GameEngine } = require(path.join(__dirname, '..', 'src/lib/game-engine/engine.js'))

/** An engine whose room and tick are stand-ins that write to `log`. */
function stubEngine(log) {
  const engine = new GameEngine(null)
  const ticks = []
  const room = {
    roomId: '001',
    activeBattles: new Map(),
    executeAction: async (action) => {
      log.push(`action ${action.type}`)
      return { success: true, action: action.type, playerEvents: [] }
    },
  }
  engine.getOrCreateRoom = () => room
  engine.handleActionResult = () => {}
  // A tick that lands only when the test says so.
  engine.applyClickTick = () =>
    new Promise((resolve, reject) => {
      const n = ticks.length + 1
      log.push(`tick ${n} starts`)
      ticks.push({
        land: () => {
          log.push(`tick ${n} lands`)
          resolve()
        },
        fail: () => {
          log.push(`tick ${n} fails`)
          reject(new Error('write failed'))
        },
      })
    })
  return { engine, ticks, room }
}

const settle = () => new Promise((resolve) => setImmediate(resolve))
const act = (engine, type) => engine.processUserAction({ playerId: 'p1', roomId: '001', action: { type } })

test('an action answers without waiting for its own tick', async () => {
  const log = []
  const { engine, ticks } = stubEngine(log)
  const result = await act(engine, 'first')
  assert.equal(result.action, 'first')
  assert.deepEqual(log, ['action first', 'tick 1 starts'])
  ticks[0].land()
})

test('the next action waits for the last tick to land', async () => {
  const log = []
  const { engine, ticks } = stubEngine(log)
  const first = act(engine, 'first')
  const second = act(engine, 'second')
  await first
  await settle()
  // The second click is queued behind the first click's tick.
  assert.deepEqual(log, ['action first', 'tick 1 starts'])

  ticks[0].land()
  await second
  assert.deepEqual(log, ['action first', 'tick 1 starts', 'tick 1 lands', 'action second', 'tick 2 starts'])
  ticks[1].land()
  await settle()
  assert.equal(engine.pendingClickTicks.size, 0)
})

test('a tick that fails still lets the next action through', async () => {
  const log = []
  const { engine, ticks } = stubEngine(log)
  const originalError = console.error
  console.error = () => {}
  try {
    await act(engine, 'first')
    const second = act(engine, 'second')
    ticks[0].fail()
    await second
    assert.deepEqual(log.slice(0, 4), ['action first', 'tick 1 starts', 'tick 1 fails', 'action second'])
    ticks[1].land()
    await settle()
    assert.equal(engine.pendingClickTicks.size, 0)
  } finally {
    console.error = originalError
  }
})

test('a turn spent over HTTP waits for the last tick too', async () => {
  const log = []
  const { engine, ticks, room } = stubEngine(log)
  // In a fight a click counts only when the enemy answered it.
  room.activeBattles.set('p1', { isActive: true })
  room.executeAction = async (action) => {
    log.push(`action ${action.type}`)
    return { success: true, action: action.type, playerEvents: [{ event: 'battle:turn', payload: {} }] }
  }
  room.resolveTurn = async () => {
    log.push('turn spent')
    return { success: true, action: 'spend_cp', playerEvents: [{ event: 'battle:turn', payload: {} }] }
  }
  engine.rooms.set('001', room)

  await act(engine, 'attack')
  const spend = engine.spendFightTurn('p1', { kind: 'spend_cp' })
  await settle()
  assert.deepEqual(log, ['action attack', 'tick 1 starts'])

  ticks[0].land()
  await spend
  assert.deepEqual(log, ['action attack', 'tick 1 starts', 'tick 1 lands', 'turn spent', 'tick 2 starts'])
  ticks[1].land()
})

test('one player\'s tick never holds another player', async () => {
  const log = []
  const { engine, ticks } = stubEngine(log)
  await act(engine, 'first')
  const other = await engine.processUserAction({ playerId: 'p2', roomId: '001', action: { type: 'other' } })
  assert.equal(other.action, 'other')
  assert.deepEqual(log, ['action first', 'tick 1 starts', 'action other', 'tick 2 starts'])
  ticks.forEach((tick) => tick.land())
})
