import { describe, expect, it } from 'vitest'
import { paneIds } from './paneLayout'
import { addGroup, addPane, focusedPane, groupTabs, moveGroup, relativeGroupPane, removeTab, type GroupState } from './tabGroups'

interface T {
  id: string
  group: string
}
const tab = (id: string): T => ({ id, group: id })
const empty: GroupState<T> = { tabs: [], activeId: null, layouts: {}, groupFocus: {} }
const open = (...ids: string[]): GroupState<T> => ids.reduce((state, id) => addGroup(state, tab(id)), empty)
const bar = (state: GroupState<T>): string[] => groupTabs(state.tabs).map((g) => g.tabs.map((t) => t.id).join('+'))

describe('tabs and their panes', () => {
  it('opens each tab as a group of one, focused', () => {
    const state = open('a', 'b')
    expect(bar(state)).toEqual(['a', 'b'])
    expect(state.activeId).toBe('b')
    expect(state.layouts).toEqual({})
  })

  it('adds a pane to the tab of the pane that was split, and focuses it', () => {
    const state = addPane(open('a', 'b'), tab('a2'), 'a', 'row')
    expect(bar(state)).toEqual(['a+a2', 'b'])
    expect(state.tabs.find((t) => t.id === 'a2')?.group).toBe('a')
    expect(state.activeId).toBe('a2')
    expect(paneIds(state.layouts.a)).toEqual(['a', 'a2'])
    expect(state.groupFocus.a).toBe('a2')
  })

  it('keeps the panes of a tab together when a pane in the middle is split', () => {
    let state = addPane(open('a', 'b', 'c'), tab('b2'), 'b', 'row')
    state = addPane(state, tab('b3'), 'b', 'column')
    expect(bar(state)).toEqual(['a', 'b+b3+b2', 'c'])
    expect(paneIds(state.layouts.b)).toEqual(['b', 'b3', 'b2'])
  })

  it('does nothing when the pane to split is gone', () => {
    const state = open('a')
    expect(addPane(state, tab('x'), 'nope', 'row')).toBe(state)
  })
})

describe('closing', () => {
  const split = addPane(addPane(open('a', 'b'), tab('a2'), 'a', 'row'), tab('a3'), 'a2', 'column')

  it('moves the focus to a pane of the same tab', () => {
    expect(split.activeId).toBe('a3')
    const state = removeTab(split, 'a3')
    expect(state.activeId).toBe('a2')
    expect(bar(state)).toEqual(['a+a2', 'b'])
    expect(paneIds(state.layouts.a)).toEqual(['a', 'a2'])
  })

  it('drops the layout once a tab is one pane again, and keeps its place in the tab bar', () => {
    const state = removeTab(removeTab(split, 'a3'), 'a')
    expect(state.layouts).toEqual({})
    expect(bar(state)).toEqual(['a2', 'b'])
    expect(state.activeId).toBe('a2')
    expect(state.tabs[0].group).toBe('a')
  })

  it('leaves the focus alone when another pane is closed', () => {
    const state = removeTab(split, 'a')
    expect(state.activeId).toBe('a3')
    expect(removeTab(split, 'b').activeId).toBe('a3')
  })

  it('goes to the tab that takes the place of a closed tab, and to the pane that tab had focused', () => {
    let state: GroupState<T> = { ...split, activeId: 'a2', groupFocus: { ...split.groupFocus, a: 'a2' } }
    state = addGroup(state, tab('c'))
    state = removeTab({ ...state, activeId: 'b' }, 'b')
    expect(state.activeId).toBe('c')
    state = removeTab(state, 'c')
    expect(state.activeId).toBe('a2')
  })

  it('ends on the start page', () => {
    const state = removeTab(open('a'), 'a')
    expect(state).toEqual({ tabs: [], activeId: null, layouts: {}, groupFocus: {} })
  })

  it('forgets the focus of a pane that is gone', () => {
    const state = removeTab({ ...split, activeId: 'b' }, 'a3')
    expect(state.groupFocus.a).toBe('a2')
    expect(focusedPane(groupTabs(state.tabs)[0], state.groupFocus).id).toBe('a2')
  })

  it('ignores an unknown id', () => {
    expect(removeTab(split, 'nope')).toBe(split)
  })
})

describe('the tab bar', () => {
  const state = addPane(open('a', 'b', 'c'), tab('b2'), 'b', 'row')

  it('moves a tab with all its panes', () => {
    expect(groupTabs(moveGroup(state.tabs, 1, 0)).map((g) => g.tabs.map((t) => t.id).join('+'))).toEqual(['b+b2', 'a', 'c'])
    expect(moveGroup(state.tabs, 0, 2).map((t) => t.id)).toEqual(['b', 'b2', 'c', 'a'])
  })

  it('ignores a move to nowhere', () => {
    expect(moveGroup(state.tabs, 1, 1)).toEqual(state.tabs)
    expect(moveGroup(state.tabs, 0, 9)).toEqual(state.tabs)
  })

  it('steps tab by tab, landing on the pane each tab had focused', () => {
    const at = { ...state, activeId: 'a' }
    expect(relativeGroupPane(at, 1)).toBe('b2')
    expect(relativeGroupPane(at, -1)).toBe('c')
    expect(relativeGroupPane({ ...state, activeId: 'b' }, 1)).toBe('c')
  })

  it('goes to the first or the last tab from the start page', () => {
    const home = { ...state, activeId: null }
    expect(relativeGroupPane(home, 1)).toBe('a')
    expect(relativeGroupPane(home, -1)).toBe('c')
    expect(relativeGroupPane({ tabs: [], activeId: null, groupFocus: {} }, 1)).toBeNull()
  })

  it('shows the first pane for a tab whose focused pane is not known', () => {
    expect(focusedPane(groupTabs(state.tabs)[1], {}).id).toBe('b')
  })
})
