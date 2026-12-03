'use client'

import { Fragment, useEffect, useMemo, useRef, useState, type PointerEvent } from 'react'
import { Info, SlidersHorizontal } from 'lucide-react'
import { useGameStore } from '@/lib/game-state'
import type { StatKey } from '@/lib/effective-stats'
import EntryRow from '@/components/EntryRow'
import { followFeedLink } from '@/lib/feed-links'
import { LayerLink } from './LayerShell'
import {
  AUTO_EQUIP_MODES,
  previewAutoEquip,
  previewRows,
  useAutoEquipSkipNegatives,
  type AutoEquipMode,
  type AutoEquipModeDef,
  type AutoEquipPreview,
} from '@/lib/auto-equip'

/** The one action a chip sends; the server plans the loadout from its own rows. */
export type AutoEquipAction = { type: 'auto_equip'; data: { mode: AutoEquipMode; skipNegatives: boolean } }

/**
 * `inline`: the bag's Auto Gear line — label, info dot, chips, filter, flyouts
 * opening downward. `deck`: the gear row at the foot of the deck's Attack
 * list — icon, name, subline, the chips under them and the filter where a
 * row's verb sits, flyouts opening upward so they never fall under the
 * card's edge.
 */
export type AutoEquipLayout = 'inline' | 'deck'

interface AutoEquipRowProps {
  disabled: boolean
  onAction?: (action: AutoEquipAction) => void
  layout?: AutoEquipLayout
}

const CHIP =
  'py-1 text-[11px] rounded border transition-colors duration-200 whitespace-nowrap disabled:opacity-40 disabled:cursor-not-allowed focus:outline-none focus-visible:ring-2 focus-visible:ring-line-focus'

/** A press would change gear: the stat's tint, as the chips have always been. Joined by the mode's own colours. */
const CHIP_SWITCH = 'px-2.5 font-semibold disabled:hover:bg-transparent'

/**
 * The set being worn: the boldest chip in the row, filled with its stat and
 * tagged MAX. It has nothing left to do, so it does not send, but it is a
 * status, not a refusal, and must never read as switched off. Joined by the
 * mode's worn colours.
 */
const CHIP_WORN = 'inline-flex items-center gap-1.5 pl-2.5 pr-1 font-extrabold cursor-default'
const CHIP_TAG = 'rounded-[3px] bg-surface-canvas px-1 text-[9px] font-extrabold leading-[14px] tracking-wider'

/** Nothing owned is for this chip: dashed and dim, the one state that looks off. It still answers hover with why. */
const CHIP_EMPTY = 'px-2.5 font-semibold border-dashed border-line-subtle text-fg-disabled bg-transparent cursor-default hover:bg-transparent'

/** How long a press stays "in flight" if no inventory ever comes back (a refused action, a dropped socket). */
const PENDING_TIMEOUT_MS = 4000

const FLYOUT =
  'pointer-events-none absolute left-0 z-30 max-w-[calc(100vw-2rem)] rounded-md border border-line-subtle bg-surface-raised p-2.5 text-[11px] leading-snug text-fg-secondary shadow-lg'
/** Where a flyout or the options menu hangs from, by layout. */
const POP_SIDE: Record<AutoEquipLayout, string> = { inline: 'top-full mt-1', deck: 'bottom-full mb-1' }

const STAT_TONE: Record<StatKey, string> = { str: 'text-stat-str', dex: 'text-stat-dex', mag: 'text-stat-mag', def: 'text-stat-def' }

const changeTone = (delta: number) => (delta > 0 ? 'text-status-success' : delta < 0 ? 'text-status-error' : 'text-fg-muted')

/**
 * What a chip would do, while it is hovered or focused: each stat it moves,
 * from where it is to where it would land, the one it is named for first.
 * Gains green, losses red, as the gear compare reads.
 */
function PreviewFlyout({ mode, preview, side }: { mode: AutoEquipModeDef; preview: AutoEquipPreview; side: string }) {
  return (
    <div id="auto-equip-preview" role="tooltip" className={`${FLYOUT} ${side} w-56`}>
      <p className="text-fg-primary">{mode.title}</p>
      {preview.changed ? (
        <>
          <dl className="mt-2 grid grid-cols-[auto_1fr_auto] items-baseline gap-x-3 gap-y-1 tabular-nums">
            {previewRows(preview).map((row) => (
              <Fragment key={row.stat}>
                <dt className={`text-[10px] font-semibold uppercase tracking-wide ${STAT_TONE[row.stat]}`}>{row.stat}</dt>
                <dd className="text-xs text-fg-bright">
                  {row.from}
                  <span className="text-fg-muted"> → </span>
                  <span className={`font-bold ${changeTone(row.delta)}`}>{row.to}</span>
                </dd>
                <dd className={`text-right text-xs font-bold ${changeTone(row.delta)}`}>
                  {row.delta > 0 ? '+' : row.delta < 0 ? '−' : ''}
                  {Math.abs(row.delta)}
                </dd>
              </Fragment>
            ))}
          </dl>
          <p className="mt-2 text-fg-muted">
            {preview.swaps} slot{preview.swaps === 1 ? '' : 's'} change
          </p>
        </>
      ) : (
        <p className="mt-1 text-fg-muted">
          {preview.emptyReason ?? `Already wearing your best: ${preview.stat.toUpperCase()} ${preview.after}`}
        </p>
      )}
    </div>
  )
}

/**
 * Auto Gear, 1H · 2H · DEX · MAG · DEF — one tap dresses the player in their best gear for
 * that stat, the way the original's MAX row did. The slider button
 * opens the one option: skip items that carry a negative stat.
 *
 * A press is one server action; the chips lock until the server's answer
 * lands (the inventory it sends back replaces the store's array, changed or
 * not), so a second tap during the round trip cannot queue a second turn.
 *
 * Hovering or focusing a chip opens a flyout with what it would do — each
 * stat it moves, from and to — and that flyout is the only place it shows:
 * the chips, the stat line and the header stay as they are. Touch, with no
 * hover, just presses.
 *
 * A chip is one of three things, in the bag and the deck alike (see
 * `AutoEquipChipState`): a set to switch to, the set being worn (filled,
 * tagged MAX, the bold one), or a set the player owns nothing for (dashed
 * and dim). A worn chip never sends. An empty one does not send from the
 * deck, where a no-op must not be pressable in a fight; from the bag it
 * still asks, free of a turn, so the feed can say what is missing to a
 * finger that gets no flyout.
 */
export default function AutoEquipRow({ disabled, onAction, layout = 'inline' }: AutoEquipRowProps) {
  const inventory = useGameStore((state) => state.inventory)
  const player = useGameStore((state) => state.player)
  const [skipNegatives, setSkipNegatives] = useAutoEquipSkipNegatives()
  const [open, setOpen] = useState(false)
  // The "what does Auto Gear do" note: shown on hover or focus, and on a tap where there is no hover.
  const [infoOpen, setInfoOpen] = useState(false)
  const [pending, setPending] = useState<AutoEquipMode | null>(null)
  const [hovered, setHovered] = useState<AutoEquipModeDef | null>(null)
  const inventoryAtPressRef = useRef(inventory)
  const rootRef = useRef<HTMLDivElement>(null)
  const inDeck = layout === 'deck'
  const side = POP_SIDE[layout]

  useEffect(() => {
    if (!open) return
    const handlePointerDown = (event: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) setOpen(false)
    }
    document.addEventListener('mousedown', handlePointerDown)
    return () => document.removeEventListener('mousedown', handlePointerDown)
  }, [open])

  // Every mode planned against what is owned now, for the flyout and each chip's state.
  const previews = useMemo(() => {
    const byMode = {} as Record<AutoEquipMode, AutoEquipPreview>
    for (const mode of AUTO_EQUIP_MODES) byMode[mode.id] = previewAutoEquip(player, inventory, mode.id, skipNegatives)
    return byMode
  }, [player, inventory, skipNegatives])

  const showPreview = (mode: AutoEquipModeDef | null) => setHovered(mode)
  // A mouse only: a finger's tap is a press, not a look.
  const onPointerEnter = (mode: AutoEquipModeDef) => (event: PointerEvent) => {
    if (event.pointerType === 'mouse') showPreview(mode)
  }

  // The answer arrived: the store holds a different inventory array than the one at press time.
  useEffect(() => {
    if (pending && inventory !== inventoryAtPressRef.current) setPending(null)
  }, [inventory, pending])

  useEffect(() => {
    if (!pending) return
    const timer = setTimeout(() => setPending(null), PENDING_TIMEOUT_MS)
    return () => clearTimeout(timer)
  }, [pending])

  const run = (mode: AutoEquipMode) => {
    if (pending) return
    const { state } = previews[mode]
    if (state === 'worn' || (state === 'empty' && inDeck)) return
    showPreview(null)
    inventoryAtPressRef.current = inventory
    setPending(mode)
    onAction?.({ type: 'auto_equip', data: { mode, skipNegatives } })
  }

  const locked = disabled || pending !== null

  const chips = AUTO_EQUIP_MODES.map((mode) => {
    const inFlight = pending === mode.id
    const { state } = previews[mode.id]
    const inert = state === 'worn' || (state === 'empty' && inDeck)
    const tone = state === 'worn' ? `${CHIP_WORN} ${mode.wornClassName}` : state === 'empty' ? CHIP_EMPTY : `${CHIP_SWITCH} ${mode.className}`
    return (
      <button
        key={mode.id}
        type="button"
        disabled={locked}
        aria-busy={inFlight}
        // Not `disabled`: a chip with nothing to do still answers hover with the flyout, which says why.
        aria-disabled={inert || undefined}
        aria-describedby={hovered?.id === mode.id ? 'auto-equip-preview' : undefined}
        onClick={() => run(mode.id)}
        onPointerEnter={onPointerEnter(mode)}
        onPointerLeave={() => showPreview(null)}
        onFocus={() => showPreview(mode)}
        onBlur={() => showPreview(null)}
        className={`${CHIP} ${tone} ${inFlight ? 'animate-pulse !opacity-90' : ''}`}
      >
        {mode.label}
        {state === 'worn' && <span className={`${CHIP_TAG} ${mode.tagClassName}`}>MAX</span>}
      </button>
    )
  })

  const filter = (
    <button
      type="button"
      onClick={() => setOpen((prev) => !prev)}
      aria-haspopup="true"
      aria-expanded={open}
      aria-label="Auto Gear options"
      title="Auto Gear options"
      className={`rounded border transition-colors duration-200 focus:outline-none focus-visible:ring-2 focus-visible:ring-line-focus ${inDeck ? 'p-2' : 'p-1'} ${
        skipNegatives
          ? 'text-status-error border-status-error/50 bg-status-error/10'
          : 'text-fg-secondary border-line-subtle/50 hover:border-line-strong/50 hover:bg-surface-raised/50'
      }`}
    >
      <SlidersHorizontal size={inDeck ? 14 : 12} />
    </button>
  )

  const popovers = (
    <>
      {hovered && !pending && !infoOpen && !open && <PreviewFlyout mode={hovered} preview={previews[hovered.id]} side={side} />}
      {open && (
        <div className={`absolute z-20 p-1 rounded-md bg-surface-raised border border-line-subtle shadow-lg ${side} ${inDeck ? 'right-0' : 'left-0'}`}>
          <label className="flex items-center gap-2 px-2 py-1 text-[11px] text-fg-secondary cursor-pointer select-none whitespace-nowrap">
            <input
              type="checkbox"
              checked={skipNegatives}
              onChange={(event) => setSkipNegatives(event.target.checked)}
              className="accent-status-error"
            />
            Skip items with a negative stat
          </label>
        </div>
      )}
    </>
  )

  if (inDeck) {
    return (
      <div ref={rootRef} className="relative">
        {popovers}
        <EntryRow
          density="deck"
          icon="magicarmor"
          iconClass="text-stat-def opacity-90"
          name="Auto Gear"
          subline={<span className="text-[10px] text-fg-muted">Puts on your best for one stat · takes 1 turn</span>}
          extra={
            <>
              <span className="mt-1.5 flex flex-wrap items-center gap-1.5">{chips}</span>
              {/* The bag, for dressing by hand: the same link the Actions tab's footer carries. */}
              <span className="mt-1.5 text-[11px]">
                <LayerLink onClick={() => followFeedLink({ tab: 'inv' })}>Open inventory</LayerLink>
              </span>
            </>
          }
          action={filter}
          className="rounded-lg border-l-[3px] border-line-strong/70 bg-surface-raised/45 hover:bg-surface-raised/60 items-start"
        />
      </div>
    )
  }

  return (
    <div ref={rootRef} className="relative flex flex-wrap items-center gap-1.5">
      <span className="text-[10px] font-semibold uppercase tracking-wider text-fg-muted">Auto gear</span>
      <button
        type="button"
        onClick={() => setInfoOpen((prev) => !prev)}
        onMouseEnter={() => setInfoOpen(true)}
        onMouseLeave={() => setInfoOpen(false)}
        onFocus={() => setInfoOpen(true)}
        onBlur={() => setInfoOpen(false)}
        aria-label="What Auto Gear does"
        aria-expanded={infoOpen}
        aria-describedby={infoOpen ? 'auto-equip-info' : undefined}
        className="-ml-1 rounded-full p-0.5 text-fg-muted/70 transition-colors hover:text-fg-primary focus:outline-none focus-visible:ring-2 focus-visible:ring-line-focus"
      >
        <Info size={12} aria-hidden="true" />
      </button>
      {infoOpen && (
        <div
          id="auto-equip-info"
          role="tooltip"
          className={`${FLYOUT} ${side} w-64`}
        >
          <p className="text-fg-primary">One tap puts on the best gear you own for that stat. MAX marks what you already have on.</p>
          <ul className="mt-1.5 space-y-0.5">
            {AUTO_EQUIP_MODES.map((mode) => (
              <li key={mode.id}>
                <span className="font-semibold text-fg-primary">{mode.label}</span> · {mode.title}
              </li>
            ))}
          </ul>
        </div>
      )}
      {popovers}
      {/* One item, so a narrow bag drops the chips and their filter to a line of their own together instead of orphaning the last button. */}
      <span className="flex flex-wrap items-center gap-1.5">
        {chips}
        {filter}
      </span>
    </div>
  )
}
