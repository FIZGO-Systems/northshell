/**
 * How the terminals of one tab share its area. A tab starts as one pane; splitting a pane puts a
 * new one next to it (`row`) or below it (`column`), and every pane can be split again.
 */

/** `row`: side by side, the divider is vertical. `column`: one above the other. */
export type SplitDir = 'row' | 'column'

export type PaneLayout =
  | { kind: 'pane'; id: string }
  | { kind: 'split'; dir: SplitDir; /** Share of the first part, 0–1. */ ratio: number; first: PaneLayout; second: PaneLayout }

export const MIN_RATIO = 0.15
export const MAX_RATIO = 1 - MIN_RATIO

/** Position inside the tab's area, in fractions of its width and height. */
export interface Rect {
  left: number
  top: number
  width: number
  height: number
}

export interface Divider {
  /** Which split it belongs to: the way down from the top, `f` for first and `s` for second. */
  path: string
  dir: SplitDir
  /** The line between the two parts: `at` is its position along the split's axis. */
  at: number
  /** The area the split covers; dragging the divider moves it within this. */
  area: Rect
}

const FULL: Rect = { left: 0, top: 0, width: 1, height: 1 }

export function singlePane(id: string): PaneLayout {
  return { kind: 'pane', id }
}

/** Pane ids in reading order: left to right, top to bottom. */
export function paneIds(layout: PaneLayout): string[] {
  return layout.kind === 'pane' ? [layout.id] : [...paneIds(layout.first), ...paneIds(layout.second)]
}

/** Halves the pane `targetId`: it keeps the first half, the new pane gets the second. */
export function splitPane(layout: PaneLayout, targetId: string, newId: string, dir: SplitDir): PaneLayout {
  if (layout.kind === 'pane') {
    return layout.id === targetId ? { kind: 'split', dir, ratio: 0.5, first: layout, second: singlePane(newId) } : layout
  }
  return { ...layout, first: splitPane(layout.first, targetId, newId, dir), second: splitPane(layout.second, targetId, newId, dir) }
}

/** Takes a pane out; the one it shared a split with gets the whole of that split. Null when nothing is left. */
export function removePane(layout: PaneLayout, id: string): PaneLayout | null {
  if (layout.kind === 'pane') return layout.id === id ? null : layout
  const first = removePane(layout.first, id)
  const second = removePane(layout.second, id)
  if (!first) return second
  if (!second) return first
  return first === layout.first && second === layout.second ? layout : { ...layout, first, second }
}

function clampRatio(ratio: number): number {
  return Number.isFinite(ratio) ? Math.min(MAX_RATIO, Math.max(MIN_RATIO, ratio)) : 0.5
}

/** Moves the divider of the split at `path`. Neither part gets smaller than `MIN_RATIO` of the split. */
export function setRatio(layout: PaneLayout, path: string, ratio: number): PaneLayout {
  if (layout.kind === 'pane') return layout
  if (path === '') return { ...layout, ratio: clampRatio(ratio) }
  const rest = path.slice(1)
  return path[0] === 'f' ? { ...layout, first: setRatio(layout.first, rest, ratio) } : { ...layout, second: setRatio(layout.second, rest, ratio) }
}

function walk(layout: PaneLayout, area: Rect, path: string, panes: Map<string, Rect>, dividers: Divider[]): void {
  if (layout.kind === 'pane') {
    panes.set(layout.id, area)
    return
  }
  const ratio = clampRatio(layout.ratio)
  const row = layout.dir === 'row'
  const first: Rect = row ? { ...area, width: area.width * ratio } : { ...area, height: area.height * ratio }
  const second: Rect = row
    ? { ...area, left: area.left + first.width, width: area.width - first.width }
    : { ...area, top: area.top + first.height, height: area.height - first.height }
  dividers.push({ path, dir: layout.dir, at: row ? second.left : second.top, area })
  walk(layout.first, first, `${path}f`, panes, dividers)
  walk(layout.second, second, `${path}s`, panes, dividers)
}

/** Where every pane and every divider goes. */
export function layoutRects(layout: PaneLayout): { panes: Map<string, Rect>; dividers: Divider[] } {
  const panes = new Map<string, Rect>()
  const dividers: Divider[] = []
  walk(layout, FULL, '', panes, dividers)
  return { panes, dividers }
}

/** The ratio a divider gets when it is dragged to `position` (a fraction of the tab's area along the split's axis). */
export function ratioAt(divider: Divider, position: number): number {
  const start = divider.dir === 'row' ? divider.area.left : divider.area.top
  const size = divider.dir === 'row' ? divider.area.width : divider.area.height
  return size > 0 ? clampRatio((position - start) / size) : 0.5
}

/** The pane `delta` steps on in reading order, wrapping around; `id` itself when it is alone or unknown. */
export function neighbourPane(layout: PaneLayout, id: string, delta: number): string {
  const ids = paneIds(layout)
  const at = ids.indexOf(id)
  if (at < 0) return id
  return ids[(((at + delta) % ids.length) + ids.length) % ids.length]
}
