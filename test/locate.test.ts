/**
 * The "here it is" mark a link leaves on the row it leads to: set on arrival,
 * started over by a second link to the same row, and taken off once the pulse
 * has played, so a row hidden mid-pulse cannot replay it when shown again.
 */
import { test, mock } from 'node:test'
import assert from 'node:assert/strict'
import { locate, pulse } from '../src/lib/locate'

/** The few things the helper asks of an element, with a log of what it did. */
function fakeElement() {
  const log: string[] = []
  const attributes = new Set<string>()
  const el = {
    log,
    has: (name: string) => attributes.has(name),
    setAttribute(name: string) { attributes.add(name); log.push(`set ${name}`) },
    removeAttribute(name: string) { attributes.delete(name); log.push(`remove ${name}`) },
    getBoundingClientRect() { log.push('layout'); return {} },
    scrollIntoView(options: { block?: string; behavior?: string }) { log.push(`scroll ${options.block} ${options.behavior}`) },
  }
  return el
}
const asElement = (el: ReturnType<typeof fakeElement>) => el as unknown as Element

test('locate scrolls to the row, marks it, and takes the mark off after the pulse', () => {
  mock.timers.enable({ apis: ['setTimeout'] })
  try {
    const el = fakeElement()
    locate(asElement(el))
    assert.equal(el.log[0], 'scroll center smooth')
    assert.ok(el.has('data-located'))
    mock.timers.tick(2999)
    assert.ok(el.has('data-located'), 'still marked while the pulse plays')
    mock.timers.tick(1)
    assert.ok(!el.has('data-located'))
  } finally {
    mock.timers.reset()
  }
})

test('a second link to the same row starts the pulse over', () => {
  mock.timers.enable({ apis: ['setTimeout'] })
  try {
    const el = fakeElement()
    pulse(asElement(el))
    mock.timers.tick(2000)
    pulse(asElement(el))
    // Off, a layout read, then on again: that order is what restarts a CSS animation.
    assert.deepEqual(el.log.slice(-3), ['remove data-located', 'layout', 'set data-located'])
    // The first pulse's timer must not cut the second one short.
    mock.timers.tick(1500)
    assert.ok(el.has('data-located'))
    mock.timers.tick(1500)
    assert.ok(!el.has('data-located'))
  } finally {
    mock.timers.reset()
  }
})

test('a link to a row that is not there does nothing', () => {
  assert.doesNotThrow(() => locate(null))
  assert.doesNotThrow(() => pulse(undefined))
})
