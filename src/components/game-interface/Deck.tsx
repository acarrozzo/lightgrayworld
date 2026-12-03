'use client'

import type { BattleState, InventoryItem, Player } from '@/lib/game-state'
import type { targetFromRoomEnemy } from '@/lib/action-deck'
import type { FilterTab, ItemFilterView } from '@/lib/inventory-categories'
import ActionLayer from './ActionLayer'
import InvLayer from './InvLayer'
import WorldLayer, { type WorldEntry, type WorldTab } from './WorldLayer'
import type { DeckTab } from './deck-tabs'
import type { UnlockId } from '@/lib/unlocks'
import type { ActionFocus } from '@/lib/use-action-tab'

type RoomEnemyLike = Parameters<typeof targetFromRoomEnemy>[0]

/**
 * Everything the World, Inv and Actions layers draw from. GameInterface builds
 * it once and hands the same object to wherever one is drawn (the left column,
 * a phone page), so they never drift.
 */
export interface DeckContentProps {
  player: Player | null
  inventory: InventoryItem[]
  currentRoomId?: string
  /* What of the interface this character has earned, and what of it has just arrived. */
  openUnlocks: ReadonlySet<UnlockId>
  freshUnlocks: ReadonlySet<UnlockId>
  onSeenUnlocks: (ids: UnlockId[]) => void
  /* World */
  worldTab: WorldTab
  onWorldTabChange: (tab: WorldTab) => void
  /** How the World tab was last opened: on the whole world, or on your room. */
  worldEntry: WorldEntry
  worldFullScreen: boolean
  onWorldFullScreenChange: (on: boolean) => void
  /** Rooms this character has stood in, with their names. */
  visitedNames: Record<string, string>
  onTeleport: (roomId: string) => void
  teleportBlockedReason?: string | null
  /* Inv */
  invView: ItemFilterView
  onInvViewChange: (view: ItemFilterView) => void
  invOpenId?: string | null
  invOpenSeq?: number
  newItemIds: Set<string>
  onClearNewItem: (itemId: string) => void
  onOpenCrafting?: () => void
  onAction: (action: string | { type: string; data?: any }) => void
  isLoggedIn: boolean
  /* Actions. Each control is the same action the battle deck or the room card sends. */
  battle: BattleState
  roomEnemy: RoomEnemyLike
  /** The room rolls encounters, so Attack with nothing present hunts for one. */
  canHunt?: boolean
  isActing?: boolean
  onAttack: () => void
  onUseSkill: (skillId: string) => void
  onCastSpell: (spellId: string) => void
  onUseItem: (playerItemId: string, action: string) => void
  onOpenBook?: (tab: 'skills' | 'spells', highlightId?: string) => void
  /** Switch to the Inv tab, optionally filtered and with one item open. */
  onOpenInventory: (filter?: FilterTab, openItemId?: string) => void
  /** A link's request for the Actions tab: a sub-tab, and what on it to light. */
  actionFocus?: ActionFocus | null
}

/** The World, Inv or Actions layer. Must be drawn inside a `DeckProvider`. */
export function DeckContent({ tab, ...props }: DeckContentProps & { tab: DeckTab }) {
  if (tab === 'world') {
    return (
      <WorldLayer
        tab={props.worldTab}
        onTabChange={props.onWorldTabChange}
        player={props.player}
        currentRoomId={props.currentRoomId}
        entry={props.worldEntry}
        fullScreen={props.worldFullScreen}
        onFullScreenChange={props.onWorldFullScreenChange}
        visitedNames={props.visitedNames}
        onTeleport={props.onTeleport}
        teleportBlockedReason={props.teleportBlockedReason}
      />
    )
  }
  if (!props.player) return null
  if (tab === 'inv') {
    return (
      <InvLayer
        inventory={props.inventory}
        player={props.player}
        disabled={props.isActing || !props.isLoggedIn}
        onAction={props.onAction}
        view={props.invView}
        onViewChange={props.onInvViewChange}
        initialOpenId={props.invOpenId}
        openSeq={props.invOpenSeq}
        newItemIds={props.newItemIds}
        onClearNewItem={props.onClearNewItem}
        onOpenCrafting={props.onOpenCrafting}
        openUnlocks={props.openUnlocks}
        freshUnlocks={props.freshUnlocks}
        onSeenUnlocks={props.onSeenUnlocks}
      />
    )
  }
  return (
    <ActionLayer
      player={props.player}
      inventory={props.inventory}
      battle={props.battle}
      roomEnemy={props.roomEnemy}
      canHunt={props.canHunt}
      isActing={props.isActing}
      onAttack={props.onAttack}
      onUseSkill={props.onUseSkill}
      onCastSpell={props.onCastSpell}
      onUseItem={props.onUseItem}
      onAutoEquip={props.onAction}
      onOpenBook={props.onOpenBook}
      onOpenInventory={props.onOpenInventory}
      focus={props.actionFocus}
    />
  )
}

/** The bar the tabs sit in, pinned across the top of the left column. No fill of its own: it takes the panel's. */
export const DOCK_BAR = 'flex-shrink-0 border-b border-line-subtle/40 py-2'
