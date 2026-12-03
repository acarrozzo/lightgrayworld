/**
 * A link to one quest (a followed quest tapped beside the compass) has to put
 * its row on show: unfold what hides it and widen the filter if it must, and
 * touch nothing else of what the player set up.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  DEFAULT_PREFS,
  findQuestRow,
  isGroupCollapsed,
  isSectionCollapsed,
  revealQuestPrefs,
  type JournalGroup,
  type JournalPrefs,
  type QuestRowState,
} from '../src/lib/quest-journal'

/** One faction, one giver, one quest: the smallest journal a row can hide in. */
function journal(state: QuestRowState = 'in_progress', factionComplete = false): JournalGroup[] {
  const giver = { name: 'Old Man', roomId: '001', icon: 'man', faction: 'field', quests: ['rats', 'bats'] }
  const row = {
    key: 'quest:rats',
    questId: 'rats',
    def: { giverId: 'old-man', questType: 'kill', level: 1, title: 'Rats', summary: '', objective: 'Kill 5 rats' },
    giver,
    state,
    progressLabel: null,
    aboveLevel: false,
  }
  const section = { key: 'giver:old-man', giverId: 'old-man', giver, met: true, rows: [row], ready: 0, active: 1, done: 0, total: 2 }
  return [{
    id: 'field',
    name: 'Grassy Field',
    kind: 'region',
    colorToken: null,
    standing: { done: 0, total: 2, complete: factionComplete, title: null },
    ready: 0,
    active: 1,
    notMet: 0,
    done: 0,
    givers: [section],
  }]
}

const prefs = (over: Partial<JournalPrefs> = {}): JournalPrefs => ({ ...DEFAULT_PREFS, ...over })

test('a quest that is not in the journal has no place', () => {
  assert.equal(findQuestRow(journal(), 'dragons'), null)
})

test('with nothing in the way the prefs come back untouched', () => {
  const place = findQuestRow(journal(), 'rats')!
  const before = prefs({ sort: 'level' })
  assert.equal(revealQuestPrefs(place, before), before)
})

test('a folded faction and a folded giver are both unfolded, and other folds are left alone', () => {
  const groups = journal()
  const place = findQuestRow(groups, 'rats')!
  const after = revealQuestPrefs(place, prefs({ collapsed: ['field', 'giver:old-man', 'forest'] }))
  assert.equal(isGroupCollapsed(place.group, after), false)
  assert.equal(isSectionCollapsed(place.section, after), false)
  assert.deepEqual(after.collapsed, ['forest'])
})

test('a faction folded because it is finished is unfolded too', () => {
  const groups = journal('in_progress', true)
  const place = findQuestRow(groups, 'rats')!
  assert.equal(isGroupCollapsed(place.group, prefs()), true)
  assert.equal(isGroupCollapsed(place.group, revealQuestPrefs(place, prefs())), false)
})

test('a fold is left as it is while its heading is not drawn', () => {
  const place = findQuestRow(journal(), 'rats')!
  const flat = prefs({ collapsed: ['field', 'giver:old-man'], groupFaction: false, groupNpc: false })
  assert.equal(revealQuestPrefs(place, flat), flat)
})

test('the status filter goes back to All only when it hides the row', () => {
  const active = findQuestRow(journal('in_progress'), 'rats')!
  assert.equal(revealQuestPrefs(active, prefs({ status: 'done' })).status, 'all')
  assert.equal(revealQuestPrefs(active, prefs({ status: 'ready' })).status, 'all')
  assert.equal(revealQuestPrefs(active, prefs({ status: 'not_met' })).status, 'all')
  assert.equal(revealQuestPrefs(active, prefs({ status: 'active' })).status, 'active')
  const ready = findQuestRow(journal('ready'), 'rats')!
  assert.equal(revealQuestPrefs(ready, prefs({ status: 'ready' })).status, 'ready')
})
