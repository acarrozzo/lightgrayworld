import type { BossRestView } from './types/room'
import { create } from 'zustand'
import { persist } from 'zustand/middleware'
import { RoomView, RoomItemView } from '@/lib/types/room'
import { EquipSlot, WeaponCategory } from '@prisma/client'
import { EnemyTrait, PartySnapshot } from '@/lib/socket'
import type { LedgerTurn } from '@/lib/fight-ledger'

export interface Player {
  id: string
  username: string
  level: number
  hp: number
  hpMax: number
  mp: number
  mpMax: number
  currentRoom: string
  isActive: boolean
  xp?: number
  cp?: number
  tp?: number
  sp?: number
  currency?: number
  physicalTraining?: number
  mentalTraining?: number
  str?: number
  dex?: number
  mag?: number
  def?: number
  strMod?: number
  dexMod?: number
  magMod?: number
  defMod?: number
  uIcon?: string
  uIconColor?: string
  presenceStatus?: 'active' | 'idle' | 'disconnected'
  /** Your own pet along with you: the slug of a pet item you hold (game-data/pets.js), or null. */
  activePet?: string | null
  /** The title worn (User.title): the Pillar's growing name or a guild's; null wears none. */
  title?: string | null
  /** Another player's pet, as the room and world rosters carry it. */
  pet?: string | null
  /** True while this player is in an active battle (mirrors the server `inFight` flag). */
  inBattle?: boolean
  /** What they are fighting, while `inBattle`. Null/absent otherwise. */
  battleEnemyName?: string | null
  /** Leader id of the party this player belongs to (self if they lead); null/undefined = solo. */
  partyLeaderId?: string | null
  lastSeen?: number
  clicks?: number
  /**
   * Click-counted buff countdowns, keyed by the User column that stores them
   * (`wings`, `gills`, `buffStrClicks`, `poisonClicks`, ...), plus the
   * amounts that ride beside them (`ironSkinAmount`, `magicArmorAmount`) and
   * standing bonuses as 1/0 (`silverAura`). Pushed on every counted action by
   * `player:clicks-update`; a value of 0 (or an absent key) means inactive.
   */
  buffs?: Record<string, number>
  /**
   * Spell levels keyed by the User column that stores them (`magicMissile`,
   * `fireball`, `heal`, ...). 0 or absent means unlearned. The registry in
   * game-data/spells.js turns these into costs, caps and previews.
   */
  spells?: Record<string, number>
  /** Spell teachers met, keyed by flag column (`pajamaShamanFlag`, ...). */
  spellTeachers?: Record<string, boolean>
  /**
   * Skill levels keyed by the User column that stores them (`oneHanded`,
   * `slice`, `toughness`, ...). 0 or absent means unlearned. The registry in
   * game-data/skills.js turns these into caps, costs, passives and previews.
   */
  skills?: Record<string, number>
  /** Skill teachers met, keyed by flag column (`youngSoldierFlag`, ...). */
  skillTeachers?: Record<string, boolean>
  deaths?: number
  /**
   * One-time gold chests opened, keyed by the User column that stores them.
   * game-data/gold-chests.js says which room each flag belongs to.
   */
  chest1?: boolean
  chest2?: boolean
  chest3?: boolean
  chest4?: boolean
  chest5?: boolean
  chest6?: boolean
  chest7?: boolean
  grassyFieldMap?: boolean
  grassyFieldUndergroundMap?: boolean
  forestUndergroundMap?: boolean
  redTownMap?: boolean
  redTownSewersMap?: boolean
  rockyFlatsMap?: boolean
  rockyFlatsUndergroundMap?: boolean
  neverEndingMineMap?: boolean
  oceanMap?: boolean
  oceanUnderwaterMap?: boolean
  darkForestMap?: boolean
  darkForestUpperMap?: boolean
  mountainsMap?: boolean
  starCityMap?: boolean
  despairMap?: boolean
  swampMap?: boolean
  roomZeroMap?: boolean
  lobbyMap?: boolean
  solarOfficeMap?: boolean
  forestMap?: boolean
  /** Fast-travel hubs stood in, by world region id (game-data/world-map.js). */
  discoveredTeleports?: string[]
}

export type Room = RoomView

export interface InventoryItem {
  id: string
  quantity: number
  isEquipped: boolean
  slot?: string | null
  template: {
    id: string
    slug: string
    name: string
    type: string
    description: string
    max: number
    value: number
    canSell?: boolean
    canDrop?: boolean
    equipSlot?: EquipSlot | null
    weaponCategory?: WeaponCategory | null
    metadata?: { icon?: string; grantsFlight?: boolean; statMods?: { str?: number; dex?: number; mag?: number; def?: number } } | null
  }
}

export interface BattleSupportSpell {
  id: string
  name: string
  hue: string
  icon: string
  level: number
  cost: number
  kind: 'buff' | 'heal'
  amount: number
  clicks: number
  rolls: number[]
  text: string
}

export interface BattleActionMeta {
  kind:
    | 'use_item'
    | 'equip_item'
    | 'unequip_item'
    | 'cast_spell'
    | 'auto_equip'
    | 'search'
    | 'pickup_item'
    | 'drop_item'
    | 'take_supply'
    | 'rest'
    | 'room_action'
  /** Null on a turn that was not about an item (a search, a swing of a pickaxe). */
  itemSlug: string | null
  itemName: string | null
  itemMetadata: { icon?: string } | null
  actionVerb: string | null
  effectText: string | null
  /** Eyebrow for a non-item turn ("Searched", "Mine here"); the kind names it otherwise. */
  label?: string | null
  /** The whole line for a non-item turn — the action's own feed message. */
  text?: string | null
  /**
   * On a cast_spell turn, the cast itself: the spell, its level and cost,
   * what it set up (`amount` is the pool, the DEF, the HP a click or the HP
   * healed; `clicks` how long) and the rolls behind it.
   */
  spell?: BattleSupportSpell | null
}

/**
 * Client mirror of the server's spell-cast record (see lib/socket.ts). Present
 * on a turn the player spent casting an attack spell; `text` is the roll
 * breakdown ("2 + (9 × 1.10) = 12"), null when the cast never landed (dodged,
 * blocked, or fizzled on a magic-immune enemy). The MP was spent all the same.
 */
export interface BattleSpellCast {
  id: string
  name: string
  level: number
  cost: number
  icon: string
  attackIcon: string
  hue: string
  amount: number
  rolls: number[]
  text: string | null
  /** What the landed hit leaves on the enemy (Poison Dart); null otherwise. */
  dot?: { amount: number; turns: number; pct: number } | null
}

/** Poison the player left on the enemy (see lib/socket.ts): a turn's burn, past DEF, and the turns left. */
export interface EnemyPoison {
  perTurn: number
  turnsLeft: number
  source: string
}

/** One turn of that poison. */
export interface EnemyPoisonTick {
  amount: number
  left: number
  killed: boolean
  source: string
}

/**
 * Client mirror of the server's skill-strike record (see lib/socket.ts).
 * Present on a turn the player struck with a skill; `weaponRaw` and `bonus`
 * are the split behind `playerRaw`, `text` is "weapon + bonus" (null when no
 * bonus was rolled: a Magic Strike fizzled on a magic-immune enemy, or the
 * enemy dodged or blocked the strike). The MP was spent all the same.
 */
export interface BattleSkillUse {
  id: string
  name: string
  level: number
  cost: number
  icon: string
  attackIcon: string
  hue: string
  magic: boolean
  weaponRaw: number
  bonus: number
  bonusMax: number
  rolls: number[]
  text: string | null
}

export interface BattleState {
  isInBattle: boolean
  isAdvantageTurn: boolean
  enemySlug: string | null
  enemyName: string | null
  enemyIcon: string | null
  enemyLevel: number | null
  /** 'boss' | 'miniboss' for a unique, named enemy; null for the rest. */
  enemyRank: 'boss' | 'miniboss' | null
  enemyAtt: number | null
  enemyDef: number | null
  /** The enemy's standing tag row: perks, Flying, attack type, immunities. */
  enemyTraits: EnemyTrait[]
  enemyCurrentHp: number
  enemyMaxHp: number
  turnCount: number
  canFlee: boolean
  playerHp: number
  playerHpMax: number
  playerStrMax: number | null
  playerDefMax: number | null
  lastPlayerDamage: number | null
  lastEnemyDamage: number | null
  playerRaw: number | null
  enemyRaw: number | null
  enemyStrMax: number | null
  playerBlocked: number | null
  enemyBlocked: number | null
  multiplayerBonus: boolean
  bonusPercent: number
  missedFlyingMelee: boolean
  weaponCategory: 'MELEE' | 'RANGED' | null
  enemyDamageType: 'MELEE' | 'RANGED' | 'MAGIC' | null
  /** The special the enemy used on the last attack, or null for a normal attack. */
  enemyAction: BattleEnemyAction | null
  /** Ammo left after the last shot, for weapons that spend it (bows, crossbow). */
  ammo: { slug: string; remaining: number | null } | null
  actionMeta: BattleActionMeta | null
  /** The spell the player struck with on the last turn, or null for a weapon swing. */
  spell: BattleSpellCast | null
  /** True when the last cast did nothing because the enemy is immune to magic. */
  immuneToMagic: boolean
  /** Set when the last swing did nothing because the enemy shrugs that weapon off. */
  immuneToWeapon: 'MELEE' | 'RANGED' | null
  /** Multi Arrow's second arrow on the last turn, or null when none flew. */
  extraShot: BattleExtraShot | null
  /** The skill the player struck with on the last turn, or null for a plain swing or a spell. */
  skill: BattleSkillUse | null
  /** True when the Dodge skill turned the enemy's last swing into nothing. */
  playerDodged: boolean
  /** What Magic Armor absorbed of the last hit, and what it has left. */
  absorbed: number
  magicArmorLeft: number
  /** Set when the last hit left poison on the player. */
  poisonApplied: { clicks: number } | null
  /** Turns of stone the last gaze put on the player; 0 otherwise. */
  petrifyApplied: number
  /** Turns of stone still to pass. The deck can only pass the turn while > 0. */
  petrifiedTurns: number
  /** The enemy's hits after the first on the last turn. */
  extraHits: BattleExtraHit[]
  /** True when the enemy stepped out of the last attack entirely. */
  enemyDodged: boolean
  /** True when the player was stone on the last turn. */
  petrified: boolean
  /** True when the last melee blow was halved by the magma. */
  melted: boolean
  /** HP the enemy took back on the last turn. */
  enemyHealed: number
  /** Heal, theft, drains, Resurrect and Block on the last turn. */
  enemyEffects: BattleEnemyEffects
  /** The poison you have on the enemy right now, or null. */
  enemyPoison: EnemyPoison | null
  /** The last turn's dart put its poison on: what it burns a turn, for how many turns. */
  enemyPoisoned: { perTurn: number; turns: number } | null
  /** The last turn's dart found the enemy already poisoned. */
  poisonRefused: boolean
  /** What the poison burned on the last turn, or null. */
  poisonTick: EnemyPoisonTick | null
  /** Every turn of this fight so far, as the server recorded it (the Turn chip's ledger). */
  turns: LedgerTurn[]
}

/** Client mirror of the server's extra hit (see lib/socket.ts). */
export interface BattleExtraHit {
  raw: number
  block: number
  damage: number
  dodged: boolean
  action?: BattleEnemyAction | null
  pack?: boolean
}

/**
 * What the enemy's standing behaviours did this turn beyond its hits. Every
 * field is absent on an ordinary turn.
 */
export interface BattleEnemyEffects {
  /** HP it recovered by casting Heal instead of attacking (0 = already full). */
  healCast?: number
  /** Gold it pickpocketed on top of its attack. */
  stolen?: number
  /** HP it drained, unblockable, and took for itself. */
  hpDrained?: number
  /** MP it drained. */
  mpDrained?: number
  /** It died this turn and stood back up at full HP. */
  resurrected?: boolean
  /** It blocked the player's whole attack; nothing was spent. */
  blocked?: boolean
  /** It spent the turn winding up; this special lands on its next turn. */
  windUp?: { id: string; name: string; line: string }
  /** The id of the wound-up special that landed this turn. */
  released?: string
}

/** Client mirror of the server's second-arrow record (see lib/socket.ts). */
export interface BattleExtraShot {
  roll: number
  block: number
  damage: number
}

const INITIAL_BATTLE_STATE: BattleState = {
  isInBattle: false,
  isAdvantageTurn: false,
  enemySlug: null,
  enemyName: null,
  enemyIcon: null,
  enemyLevel: null,
  enemyRank: null,
  enemyAtt: null,
  enemyDef: null,
  enemyTraits: [],
  enemyCurrentHp: 0,
  enemyMaxHp: 0,
  turnCount: 0,
  canFlee: false,
  playerHp: 0,
  playerHpMax: 0,
  playerStrMax: null,
  playerDefMax: null,
  lastPlayerDamage: null,
  lastEnemyDamage: null,
  playerRaw: null,
  enemyRaw: null,
  enemyStrMax: null,
  playerBlocked: null,
  enemyBlocked: null,
  multiplayerBonus: false,
  bonusPercent: 0,
  missedFlyingMelee: false,
  ammo: null,
  weaponCategory: null,
  enemyDamageType: null,
  enemyAction: null,
  actionMeta: null,
  spell: null,
  immuneToMagic: false,
  immuneToWeapon: null,
  extraShot: null,
  skill: null,
  playerDodged: false,
  absorbed: 0,
  magicArmorLeft: 0,
  poisonApplied: null,
  petrifyApplied: 0,
  petrifiedTurns: 0,
  extraHits: [],
  enemyDodged: false,
  petrified: false,
  melted: false,
  enemyHealed: 0,
  enemyEffects: {},
  enemyPoison: null,
  enemyPoisoned: null,
  poisonRefused: false,
  poisonTick: null,
  turns: [],
}

/**
 * Client mirror of the server's enemy-special descriptor (see lib/socket.ts).
 * The server states which special fired; the UI never infers one from damage.
 */
export interface BattleEnemyAction {
  id: string
  name: string
  rolls: number[]
}

export interface BattleLastTurn {
  playerDealtDamage: number
  enemyDealtDamage: number
  playerRaw: number | null
  enemyRaw: number
  playerBlocked: number
  enemyBlocked: number
  playerStrMax: number
  playerDefMax: number
  enemyStrMax: number
  multiplayerBonus: boolean
  bonusPercent: number
  missedFlyingMelee?: boolean
  weaponCategory?: 'MELEE' | 'RANGED' | null
  enemyDamageType?: 'MELEE' | 'RANGED' | 'MAGIC' | null
  enemyAction?: BattleEnemyAction | null
  spell?: BattleSpellCast | null
  immuneToMagic?: boolean
  immuneToWeapon?: 'MELEE' | 'RANGED' | null
  extraShot?: BattleExtraShot | null
  skill?: BattleSkillUse | null
  playerDodged?: boolean
  petrifyApplied?: number
  extraHits?: BattleExtraHit[]
  enemyDodged?: boolean
  petrified?: boolean
  melted?: boolean
  enemyHealed?: number
  enemyEffects?: BattleEnemyEffects
}

export interface BattleResult {
  outcome: 'WIN' | 'LOSS'
  enemyName: string
  enemyIcon: string
  enemySlug: string
  turnsCount: number
  totalDamageDealt: number
  totalDamageReceived: number
  maxSingleHit: number
  xpEarned: number
  goldEarned: number
  itemsDropped: string[]
  dropDetails?: BattleDropDetail[]
  multiplayerBonus: boolean
  lastTurn: BattleLastTurn | null
  /** Set when the enemy was a lair boss: how long it rests from this kill. */
  bossRest?: BossRestView | null
}

export interface BattleDropDetail {
  slug: string
  qty: number
  firstKill: boolean
  /** Never held by this character before this drop, by any route. */
  isNew?: boolean
}

export interface KillEntry {
  monster: string
  kills: number
  /** When you last killed it (ISO), the boss rest clock's start. Null on rows older than the clock. */
  lastKilledAt?: string | null
}

/**
 * What the Battle Log adds beside the Kill List for one enemy: fights it
 * won (`losses`, "killed you ×N") and fights broken off (`fled`). An enemy
 * with a mark but no kill is "met" on the list.
 */
export interface KillMark {
  enemySlug: string
  losses: number
  fled: number
}

/** One QuestProgress row: a quest the player can see, `completed` once turned in. */
export interface QuestProgressRow {
  id: string
  questId: string
  progress: number
  completed: boolean
  data?: { accepted?: boolean } | null
}

/**
 * What the consumable under the pointer would do: signed HP and MP (the bars
 * preview the positive parts) and any flat core-stat bonus a buff would add.
 */
export interface ItemPreview {
  hp: number
  mp: number
  stats?: Partial<Record<'str' | 'dex' | 'mag' | 'def', number>>
}

export interface GameState {
  // Player state
  player: Player | null
  isLoggedIn: boolean
  token: string | null
  inventory: InventoryItem[]
  killList: KillEntry[]
  killMarks: KillMark[]
  /** Quest rows and the quest givers met — the journal's two inputs. */
  quests: QuestProgressRow[]
  giversMet: string[]

  // Room state
  currentRoom: Room | null
  roomPlayers: Player[]
  roomCache: Record<string, Room>

  // Battle state
  battle: BattleState

  // Party state (ephemeral; null when not in a party)
  party: PartySnapshot | null

  // Post-battle result (shown after battle ends, null when dismissed)
  battleResult: BattleResult | null
  /**
   * The fight's last frame, kept when a result lands: a win leaves the card's
   * strip, vitals and readout on screen with the victory card where the deck
   * was, and the battle state itself is reset. Null when dismissed.
   */
  battleLastFrame: BattleState | null

  /**
   * What the consumable under the pointer would do, so the HP/MP bars and
   * stat readouts can show it before the tap. Presentation only: set on
   * hover/focus of a battle deck item, cleared on leave, use, and battle end.
   */
  itemPreview: ItemPreview | null

  // UI state
  isLoading: boolean
  error: string | null

  // Actions
  setPlayer: (player: Player | null) => void
  setInventory: (inventory: InventoryItem[]) => void
  setKillList: (kills: KillEntry[]) => void
  setKillMarks: (marks: KillMark[]) => void
  /** A death to, or a retreat from, this enemy just happened: count it on the list. */
  bumpKillMark: (enemySlug: string, kind: 'losses' | 'fled') => void
  setQuests: (quests: QuestProgressRow[]) => void
  setGiversMet: (giversMet: string[]) => void
  incrementKill: (monster: string, killedAt?: number) => void
  /** The test reset: forget when you last killed it, so its rest ends. */
  clearKillTime: (monster: string) => void
  setCurrentRoom: (room: Room | null) => void
  setRoomPlayers: (players: Player[]) => void
  setLoading: (loading: boolean) => void
  setError: (error: string | null) => void
  login: (player: Player, token: string) => void
  logout: () => void
  getAuthHeaders: () => Record<string, string>
  cacheRoom: (room: Room) => void
  getCachedRoom: (roomId: string) => Room | null
  updateRoomItems: (roomId: string, items: RoomItemView[]) => void
  setBattleStarted: (payload: { isAdvantageTurn: boolean; enemySlug: string; enemyName: string; enemyIcon: string; enemyLevel: number; enemyRank?: 'boss' | 'miniboss' | null; enemyAtt: number; enemyDef: number; enemyTraits?: EnemyTrait[]; enemyCurrentHp: number; enemyMaxHp: number; turnCount: number; canFlee: boolean; playerHp: number; playerHpMax: number; playerStr: number; playerDef: number; turns?: LedgerTurn[]; enemyPoison?: EnemyPoison | null }) => void
  updateBattleTurn: (payload: { enemyCurrentHp: number; enemyMaxHp: number; turnCount: number; canFlee: boolean; playerHp: number; playerHpMax: number; playerDealtDamage: number; enemyDealtDamage: number; playerRaw: number | null; enemyRaw: number; playerStrMax: number | null; playerDefMax: number; enemyStrMax: number; playerBlocked: number; enemyBlocked: number; multiplayerBonus: boolean; bonusPercent: number; missedFlyingMelee?: boolean; weaponCategory?: 'MELEE' | 'RANGED' | null; enemyDamageType?: 'MELEE' | 'RANGED' | 'MAGIC' | null; enemyAction?: BattleEnemyAction | null; ammo?: { slug: string; remaining: number | null } | null; actionMeta?: BattleActionMeta | null; spell?: BattleSpellCast | null; immuneToMagic?: boolean; immuneToWeapon?: 'MELEE' | 'RANGED' | null; extraShot?: BattleExtraShot | null; skill?: BattleSkillUse | null; playerDodged?: boolean; playerMp?: number; playerMpMax?: number; absorbed?: number; magicArmorLeft?: number; poisonApplied?: { clicks: number } | null; petrifyApplied?: number; petrifiedTurns?: number; extraHits?: BattleExtraHit[]; enemyDodged?: boolean; petrified?: boolean; melted?: boolean; enemyHealed?: number; enemyEffects?: BattleEnemyEffects; enemyPoison?: EnemyPoison | null; enemyPoisoned?: { perTurn: number; turns: number } | null; poisonRefused?: boolean; poisonTick?: EnemyPoisonTick | null; playerCurrency?: number; ledgerTurn?: LedgerTurn | null; turns?: LedgerTurn[] }) => void
  /**
   * A click tick moved the vitals mid-fight (regen, poison): keep the battle
   * card's bars honest. A poison burn also amends the turn's ledger row, and
   * the server sends the row as it now stands.
   */
  syncBattleVitals: (vitals: { hp?: number; ledgerTurn?: LedgerTurn }) => void
  clearBattle: () => void
  setBattleResult: (result: BattleResult) => void
  clearBattleResult: () => void
  setItemPreview: (preview: ItemPreview | null) => void
  setParty: (party: PartySnapshot | null) => void
  clearParty: () => void
  hydrateSession: (payload: {
    player?: Partial<Player> | null
    inventory?: InventoryItem[]
    party?: PartySnapshot | null
    battle?: Parameters<GameState['setBattleStarted']>[0] | null
  }) => void
}

export const useGameStore = create<GameState>()(
  persist(
    (set, get) => ({
      // Initial state
      player: null,
      isLoggedIn: false,
      token: null,
      inventory: [],
      killList: [],
      killMarks: [],
      quests: [],
      giversMet: [],
      currentRoom: null,
      roomPlayers: [],
      roomCache: {},
      battle: { ...INITIAL_BATTLE_STATE },
      party: null,
      battleResult: null,
      battleLastFrame: null,
      itemPreview: null,
      isLoading: false,
      error: null,
      
      // Actions
      setPlayer: (player) => set({ player }),
      setInventory: (inventory) => set({ inventory }),
      setKillList: (killList) => set({ killList }),
      setKillMarks: (killMarks) => set({ killMarks }),
      bumpKillMark: (enemySlug, kind) =>
        set((state) => {
          const existing = state.killMarks.find((m) => m.enemySlug === enemySlug)
          if (existing) {
            return { killMarks: state.killMarks.map((m) => (m.enemySlug === enemySlug ? { ...m, [kind]: m[kind] + 1 } : m)) }
          }
          return { killMarks: [...state.killMarks, { enemySlug, losses: kind === 'losses' ? 1 : 0, fled: kind === 'fled' ? 1 : 0 }] }
        }),
      setQuests: (quests) => set({ quests }),
      setGiversMet: (giversMet) => set({ giversMet }),
      incrementKill: (monster, killedAt) =>
        set((state) => {
          const lastKilledAt = new Date(killedAt ?? Date.now()).toISOString()
          const existing = state.killList.find((k) => k.monster === monster)
          if (existing) {
            return { killList: state.killList.map((k) => k.monster === monster ? { ...k, kills: k.kills + 1, lastKilledAt } : k) }
          }
          return { killList: [...state.killList, { monster, kills: 1, lastKilledAt }] }
        }),
      clearKillTime: (monster) =>
        set((state) => ({ killList: state.killList.map((k) => (k.monster === monster ? { ...k, lastKilledAt: null } : k)) })),
      setCurrentRoom: (currentRoom) => set({ currentRoom }),
      setRoomPlayers: (roomPlayers) => set({ roomPlayers }),
      setLoading: (isLoading) => set({ isLoading }),
      setError: (error) => set({ error }),
      updateRoomItems: (roomId, items) =>
        set((state) => {
          const cachedRoom = state.roomCache[roomId]
          const nextCache = cachedRoom
            ? {
                ...state.roomCache,
                [roomId]: { ...cachedRoom, items },
              }
            : state.roomCache

          const isCurrent = state.currentRoom?.roomId === roomId

          return {
            ...state,
            roomCache: nextCache,
            currentRoom: isCurrent && state.currentRoom
              ? { ...state.currentRoom, items }
              : state.currentRoom,
          }
        }),
      
      login: (player, token) => set({ 
        player, 
        token,
        isLoggedIn: true,
        error: null 
      }),
      
      logout: () => set({
        player: null,
        token: null,
        isLoggedIn: false,
        inventory: [],
        currentRoom: null,
        roomPlayers: [],
        roomCache: {},
        battle: { ...INITIAL_BATTLE_STATE },
        party: null,
        battleResult: null,
        battleLastFrame: null,
        error: null
      }),

      getAuthHeaders: () => {
        const { token } = get()
        return token ? { Authorization: `Bearer ${token}` } : ({} as Record<string, string>)
      },
      
      cacheRoom: (room) => {
        const { roomCache } = get()
        console.log('Caching room:', room.name, 'ID:', room.roomId)
        set({ 
          roomCache: { 
            ...roomCache, 
            [room.roomId]: room 
          } 
        })
      },
      
      getCachedRoom: (roomId) => {
        const { roomCache } = get()
        const cached = roomCache[roomId]
        console.log('Getting cached room for ID:', roomId, 'Found:', cached ? cached.name : 'None')
        return cached || null
      },

      setBattleStarted: (payload) =>
        set((state) => ({
          battle: {
            ...INITIAL_BATTLE_STATE,
            isInBattle: true,
            isAdvantageTurn: payload.isAdvantageTurn,
            enemySlug: payload.enemySlug,
            enemyName: payload.enemyName,
            enemyIcon: payload.enemyIcon,
            enemyLevel: payload.enemyLevel,
            enemyRank: payload.enemyRank ?? null,
            enemyAtt: payload.enemyAtt,
            enemyDef: payload.enemyDef,
            enemyTraits: payload.enemyTraits ?? [],
            enemyCurrentHp: payload.enemyCurrentHp,
            enemyMaxHp: payload.enemyMaxHp,
            turnCount: payload.turnCount,
            canFlee: payload.canFlee,
            playerHp: payload.playerHp,
            playerHpMax: payload.playerHpMax,
            playerStrMax: payload.playerStr,
            playerDefMax: payload.playerDef,
            // A resume carries the fight so far, and the poison still on the
            // enemy; a fresh start has neither yet.
            turns: payload.turns ?? [],
            enemyPoison: payload.enemyPoison ?? null,
          },
          player: state.player ? { ...state.player, hp: payload.playerHp, hpMax: payload.playerHpMax } : state.player,
        })),

      updateBattleTurn: (payload) =>
        set((state) => ({
          battle: {
            ...state.battle,
            enemyCurrentHp: payload.enemyCurrentHp,
            enemyMaxHp: payload.enemyMaxHp,
            turnCount: payload.turnCount,
            canFlee: payload.canFlee,
            playerHp: payload.playerHp,
            playerHpMax: payload.playerHpMax,
            playerStrMax: payload.playerStrMax,
            playerDefMax: payload.playerDefMax,
            lastPlayerDamage: payload.playerDealtDamage,
            lastEnemyDamage: payload.enemyDealtDamage,
            playerRaw: payload.playerRaw,
            enemyRaw: payload.enemyRaw,
            enemyStrMax: payload.enemyStrMax,
            playerBlocked: payload.playerBlocked,
            enemyBlocked: payload.enemyBlocked,
            multiplayerBonus: payload.multiplayerBonus,
            bonusPercent: payload.bonusPercent,
            missedFlyingMelee: payload.missedFlyingMelee ?? false,
            weaponCategory: payload.weaponCategory ?? null,
            enemyDamageType: payload.enemyDamageType ?? null,
            enemyAction: payload.enemyAction ?? null,
            ammo: payload.ammo ?? null,
            actionMeta: payload.actionMeta ?? null,
            spell: payload.spell ?? null,
            immuneToMagic: payload.immuneToMagic ?? false,
            immuneToWeapon: payload.immuneToWeapon ?? null,
            extraShot: payload.extraShot ?? null,
            skill: payload.skill ?? null,
            playerDodged: payload.playerDodged ?? false,
            absorbed: payload.absorbed ?? 0,
            magicArmorLeft: payload.magicArmorLeft ?? 0,
            poisonApplied: payload.poisonApplied ?? null,
            petrifyApplied: payload.petrifyApplied ?? 0,
            petrifiedTurns: payload.petrifiedTurns ?? 0,
            extraHits: payload.extraHits ?? [],
            enemyDodged: payload.enemyDodged ?? false,
            petrified: payload.petrified ?? false,
            melted: payload.melted ?? false,
            enemyHealed: payload.enemyHealed ?? 0,
            enemyEffects: payload.enemyEffects ?? {},
            enemyPoison: payload.enemyPoison ?? null,
            enemyPoisoned: payload.enemyPoisoned ?? null,
            poisonRefused: payload.poisonRefused ?? false,
            poisonTick: payload.poisonTick ?? null,
            // The ledger: a terminal event hands over the whole list; a turn
            // appends its row, replacing a row of the same turn number so a
            // repeated delivery cannot double it.
            turns: payload.turns
              ? payload.turns
              : payload.ledgerTurn
                ? [...state.battle.turns.filter((row) => row.t !== payload.ledgerTurn!.t), payload.ledgerTurn]
                : state.battle.turns,
          },
          // A spell turn also reports the MP it spent; a weapon turn leaves MP alone.
          player: state.player
            ? {
                ...state.player,
                hp: payload.playerHp,
                ...(typeof payload.playerMp === 'number' ? { mp: payload.playerMp } : {}),
                ...(typeof payload.playerMpMax === 'number' ? { mpMax: payload.playerMpMax } : {}),
                // A pickpocket's take: the server sends the balance, not the delta.
                ...(typeof payload.playerCurrency === 'number' ? { currency: payload.playerCurrency } : {}),
              }
            : state.player,
        })),

      syncBattleVitals: ({ hp, ledgerTurn }) =>
        set((state) => {
          if (!state.battle.isInBattle) return {}
          const hasHp = typeof hp === 'number'
          // Only a row this fight already holds is replaced: a tick that
          // lands after the next fight began must not plant an old row in it.
          const holdsRow = Boolean(ledgerTurn && state.battle.turns.some((row) => row.t === ledgerTurn.t))
          if (!hasHp && !holdsRow) return {}
          return {
            battle: {
              ...state.battle,
              ...(hasHp ? { playerHp: hp } : {}),
              ...(holdsRow ? { turns: state.battle.turns.map((row) => (row.t === ledgerTurn!.t ? ledgerTurn! : row)) } : {}),
            },
          }
        }),

      clearBattle: () =>
        set({ battle: { ...INITIAL_BATTLE_STATE }, itemPreview: null }),

      setBattleResult: (result) =>
        set((state) => ({ battleResult: result, battleLastFrame: state.battle.isInBattle ? state.battle : null })),

      setItemPreview: (preview) => set({ itemPreview: preview }),

      clearBattleResult: () => set({ battleResult: null, battleLastFrame: null }),

      setParty: (party) => set({ party }),

      clearParty: () => set({ party: null }),

      /**
       * Adopt the server's account-level state in one atomic update.
       *
       * Called on every login, including the automatic re-login after a
       * reconnect. Party and battle are applied *including their absence*: the
       * events that would normally clear them (`party:disbanded`, `battle:*`)
       * fire while the client is disconnected and are simply missed, so without
       * this a reconnect left a party strip for a group that no longer exists
       * and a battle panel that blocks movement with no way out but a refresh.
       */
      hydrateSession: (payload) =>
        set((state) => {
          const next: Partial<GameState> = {}

          if (payload.player) {
            // Merge rather than replace: the server's fields win, while any
            // client-only field already on the object survives.
            next.player = { ...(state.player ?? {}), ...payload.player } as Player
          }

          if (Array.isArray(payload.inventory)) {
            next.inventory = payload.inventory
          }

          if (payload.party !== undefined) {
            next.party = payload.party
          }

          if (payload.battle !== undefined) {
            next.battle = payload.battle
              ? {
                  ...INITIAL_BATTLE_STATE,
                  isInBattle: true,
                  isAdvantageTurn: payload.battle.isAdvantageTurn,
                  enemySlug: payload.battle.enemySlug,
                  enemyName: payload.battle.enemyName,
                  enemyIcon: payload.battle.enemyIcon,
                  enemyLevel: payload.battle.enemyLevel,
                  enemyAtt: payload.battle.enemyAtt,
                  enemyDef: payload.battle.enemyDef,
                  enemyTraits: payload.battle.enemyTraits ?? [],
                  enemyCurrentHp: payload.battle.enemyCurrentHp,
                  enemyMaxHp: payload.battle.enemyMaxHp,
                  turnCount: payload.battle.turnCount,
                  canFlee: payload.battle.canFlee,
                  playerHp: payload.battle.playerHp,
                  playerHpMax: payload.battle.playerHpMax,
                  playerStrMax: payload.battle.playerStr,
                  playerDefMax: payload.battle.playerDef,
                  turns: payload.battle.turns ?? [],
                  enemyPoison: payload.battle.enemyPoison ?? null,
                }
              : { ...INITIAL_BATTLE_STATE }
          }

          return next
        }),
    }),
    {
      name: 'game-storage', // unique name for localStorage key
      // Only persist essential data, not UI state
      partialize: (state) => ({
        player: state.player,
        isLoggedIn: state.isLoggedIn,
        token: state.token,
        // Don't persist currentRoom - always load fresh from API
      }),
    }
  )
)
