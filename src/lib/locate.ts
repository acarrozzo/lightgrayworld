/**
 * "Here it is": bring an element into view and light it for a moment.
 *
 * A link that leads to one row in a long list (a drop on the victory card to
 * its line in the bag) scrolls there, but a scroll alone leaves the eye to
 * find the row. This marks it with `data-located`, which globals.css draws as
 * an accent ring and glow that settle onto the row, breathe twice and fade.
 *
 * The mark is an attribute set by hand rather than React state: it is
 * presentation that lasts a moment, React never rewrites an attribute it was
 * not given, and every jump in the game can share the one call. It comes off
 * by timer rather than on `animationend`, so a row hidden mid-pulse (the tab
 * changed) cannot replay the pulse when it is shown again.
 */

const ATTRIBUTE = 'data-located'
// A little longer than the animation, which ends invisible.
const HOLD_MS = 3000

const timers = new WeakMap<Element, ReturnType<typeof setTimeout>>()

/** Light an element without scrolling to it. Calling again restarts the pulse. */
export function pulse(el: Element | null | undefined) {
  if (!el) return
  const pending = timers.get(el)
  if (pending) clearTimeout(pending)
  el.removeAttribute(ATTRIBUTE)
  // Reading layout between the two is what lets the animation start over.
  void el.getBoundingClientRect()
  el.setAttribute(ATTRIBUTE, '')
  timers.set(el, setTimeout(() => {
    el.removeAttribute(ATTRIBUTE)
    timers.delete(el)
  }, HOLD_MS))
}

/** Scroll an element into view and light it. A missing element is nothing to do. */
export function locate(el: Element | null | undefined, block: ScrollLogicalPosition = 'center') {
  if (!el) return
  el.scrollIntoView({ block, behavior: 'smooth' })
  pulse(el)
}
