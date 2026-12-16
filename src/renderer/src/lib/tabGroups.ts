import { neighbourPane, paneIds, removePane, singlePane, splitPane, type PaneLayout, type SplitDir } from './paneLayout'

/**
 * Tabs and their panes. Every terminal is an entry of the flat list — that is what connections,
 * file panels and monitors are keyed by — and `group` says which tab of the tab bar it is shown
 * in. A tab that was never split is a group of one. The panes of a group stay next to each other
 * in the list, so the order of the groups is the order of the tab bar.
 */

interface Grouped {
  id: string
  group: string
}

export interface TabGroup<T> {
  id: string
  tabs: T[]
}

export interface GroupState<T> {
  tabs: T[]
  activeId: string | null
  /** Layouts of the groups that are split; a group of one has none. */
  layouts: Record<string, PaneLayout>
  /** The pane that had the focus last, per group. */
  groupFocus: Record<string, string>
}

export function groupTabs<T extends Grouped>(tabs: readonly T[]): TabGroup<T>[] {
  const groups = new Map<string, T[]>()
  for (const tab of tabs) {
    const list = groups.get(tab.group)
    if (list) list.push(tab)
    else groups.set(tab.group, [tab])
  }
  return [...groups].map(([id, list]) => ({ id, tabs: list }))
}

/** The pane a group shows as itself in the tab bar and gives the focus to when it is picked. */
export function focusedPane<T extends Grouped>(group: TabGroup<T>, groupFocus: Readonly<Record<string, string>>): T {
  return group.tabs.find((tab) => tab.id === groupFocus[group.id]) ?? group.tabs[0]
}

/** A new tab of its own, at the end. */
export function addGroup<T extends Grouped>(state: GroupState<T>, tab: T): GroupState<T> {
  return { ...state, tabs: [...state.tabs, tab], activeId: tab.id, groupFocus: { ...state.groupFocus, [tab.group]: tab.id } }
}

/** A new pane next to (`row`) or below (`column`) the pane `besideId`, in its tab. It gets the focus. */
export function addPane<T extends Grouped>(state: GroupState<T>, tab: T, besideId: string, dir: SplitDir): GroupState<T> {
  const at = state.tabs.findIndex((x) => x.id === besideId)
  if (at < 0) return state
  const group = state.tabs[at].group
  const pane = { ...tab, group }
  const layout = splitPane(state.layouts[group] ?? singlePane(besideId), besideId, pane.id, dir)
  return {
    tabs: [...state.tabs.slice(0, at + 1), pane, ...state.tabs.slice(at + 1)],
    activeId: pane.id,
    layouts: { ...state.layouts, [group]: layout },
    groupFocus: { ...state.groupFocus, [group]: pane.id }
  }
}

/**
 * Closes one terminal. A split closes around it; when it had the focus, the focus goes to a pane
 * of the same tab, and only when the tab is gone to the tab that takes its place in the tab bar.
 */
export function removeTab<T extends Grouped>(state: GroupState<T>, id: string): GroupState<T> {
  const tab = state.tabs.find((x) => x.id === id)
  if (!tab) return state
  const group = tab.group
  const before = groupTabs(state.tabs)
  const tabs = state.tabs.filter((x) => x.id !== id)
  const layouts = { ...state.layouts }
  const groupFocus = { ...state.groupFocus }
  const oldLayout = layouts[group]
  const sibling = oldLayout ? neighbourPane(oldLayout, id, paneIds(oldLayout).at(-1) === id ? -1 : 1) : id
  const layout = oldLayout ? removePane(oldLayout, id) : null
  if (layout && layout.kind === 'split') layouts[group] = layout
  else delete layouts[group]

  const remaining = tabs.filter((x) => x.group === group)
  if (remaining.length === 0) delete groupFocus[group]
  else if (groupFocus[group] === id || !remaining.some((x) => x.id === groupFocus[group])) {
    groupFocus[group] = remaining.some((x) => x.id === sibling) ? sibling : remaining[0].id
  }

  let activeId = state.activeId
  if (activeId === id) {
    if (remaining.length > 0) activeId = groupFocus[group]
    else {
      const after = groupTabs(tabs)
      const at = before.findIndex((g) => g.id === group)
      const next = after[Math.min(at, after.length - 1)]
      activeId = next ? focusedPane(next, groupFocus).id : null
    }
  }
  return { tabs, activeId, layouts, groupFocus }
}

/** Moves a whole tab — all its panes — to another place in the tab bar. */
export function moveGroup<T extends Grouped>(tabs: readonly T[], from: number, to: number): T[] {
  const groups = groupTabs(tabs)
  if (from < 0 || from >= groups.length || to < 0 || to >= groups.length || from === to) return [...tabs]
  const [moved] = groups.splice(from, 1)
  groups.splice(to, 0, moved)
  return groups.flatMap((g) => g.tabs)
}

/** The pane to focus when going `delta` tabs along the tab bar, wrapping around. */
export function relativeGroupPane<T extends Grouped>(state: Pick<GroupState<T>, 'tabs' | 'activeId' | 'groupFocus'>, delta: number): string | null {
  const groups = groupTabs(state.tabs)
  if (groups.length === 0) return null
  const at = groups.findIndex((g) => g.tabs.some((tab) => tab.id === state.activeId))
  // From the start page: forward is the first tab, back is the last.
  const from = at >= 0 ? at : delta > 0 ? -1 : 0
  const next = groups[(((from + delta) % groups.length) + groups.length) % groups.length]
  return focusedPane(next, state.groupFocus).id
}
