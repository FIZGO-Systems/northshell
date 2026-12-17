import { describe, expect, it } from 'vitest'
import { layoutRects, MIN_RATIO, neighbourPane, paneIds, ratioAt, removePane, setRatio, singlePane, splitPane, type PaneLayout } from './paneLayout'

const round = (n: number): number => Math.round(n * 1000) / 1000
const rects = (layout: PaneLayout): Record<string, number[]> =>
  Object.fromEntries([...layoutRects(layout).panes].map(([id, r]) => [id, [r.left, r.top, r.width, r.height].map(round)]))

describe('splitPane', () => {
  it('puts the new pane beside the one that was split, each with half', () => {
    const layout = splitPane(singlePane('a'), 'a', 'b', 'row')
    expect(paneIds(layout)).toEqual(['a', 'b'])
    expect(rects(layout)).toEqual({ a: [0, 0, 0.5, 1], b: [0.5, 0, 0.5, 1] })
  })

  it('puts the new pane below for a column split', () => {
    expect(rects(splitPane(singlePane('a'), 'a', 'b', 'column'))).toEqual({ a: [0, 0, 1, 0.5], b: [0, 0.5, 1, 0.5] })
  })

  it('splits only the pane it was asked to, however deep it is', () => {
    let layout = splitPane(singlePane('a'), 'a', 'b', 'row')
    layout = splitPane(layout, 'b', 'c', 'column')
    layout = splitPane(layout, 'a', 'd', 'column')
    expect(paneIds(layout)).toEqual(['a', 'd', 'b', 'c'])
    expect(rects(layout)).toEqual({ a: [0, 0, 0.5, 0.5], d: [0, 0.5, 0.5, 0.5], b: [0.5, 0, 0.5, 0.5], c: [0.5, 0.5, 0.5, 0.5] })
  })

  it('leaves the layout alone when the pane is not in it', () => {
    const layout = splitPane(singlePane('a'), 'a', 'b', 'row')
    expect(splitPane(layout, 'nope', 'c', 'row')).toEqual(layout)
  })
})

describe('removePane', () => {
  const three = splitPane(splitPane(singlePane('a'), 'a', 'b', 'row'), 'b', 'c', 'column')

  it('gives the space of a closed pane to the one it was split from', () => {
    expect(rects(removePane(three, 'c') as PaneLayout)).toEqual({ a: [0, 0, 0.5, 1], b: [0.5, 0, 0.5, 1] })
    expect(rects(removePane(three, 'a') as PaneLayout)).toEqual({ b: [0, 0, 1, 0.5], c: [0, 0.5, 1, 0.5] })
  })

  it('ends as one pane, then as nothing', () => {
    const one = removePane(removePane(three, 'a') as PaneLayout, 'c')
    expect(one).toEqual(singlePane('b'))
    expect(removePane(one as PaneLayout, 'b')).toBeNull()
  })

  it('returns the same layout when the pane is not in it', () => {
    expect(removePane(three, 'nope')).toBe(three)
  })
})

describe('dividers', () => {
  const layout = splitPane(splitPane(singlePane('a'), 'a', 'b', 'row'), 'b', 'c', 'column')

  it('has one divider per split, placed between its two parts', () => {
    const { dividers } = layoutRects(layout)
    expect(dividers.map((d) => [d.path, d.dir, round(d.at)])).toEqual([
      ['', 'row', 0.5],
      ['s', 'column', 0.5]
    ])
    expect(dividers[1].area).toEqual({ left: 0.5, top: 0, width: 0.5, height: 1 })
  })

  it('moves only the split it belongs to', () => {
    const moved = setRatio(layout, 's', 0.25)
    expect(rects(moved)).toEqual({ a: [0, 0, 0.5, 1], b: [0.5, 0, 0.5, 0.25], c: [0.5, 0.25, 0.5, 0.75] })
    expect(rects(setRatio(layout, '', 0.3))).toEqual({ a: [0, 0, 0.3, 1], b: [0.3, 0, 0.7, 0.5], c: [0.3, 0.5, 0.7, 0.5] })
  })

  it('never lets a pane shrink to nothing', () => {
    expect(rects(setRatio(layout, '', 0)).a[2]).toBe(MIN_RATIO)
    expect(rects(setRatio(layout, '', 5)).a[2]).toBe(round(1 - MIN_RATIO))
    expect(rects(setRatio(layout, '', Number.NaN)).a[2]).toBe(0.5)
  })

  it('turns a pointer position into the ratio of the split under it', () => {
    const [outer, inner] = layoutRects(setRatio(layout, '', 0.4)).dividers
    expect(round(ratioAt(outer, 0.25))).toBe(0.25)
    // The inner split covers the full height of the right part.
    expect(round(ratioAt(inner, 0.7))).toBe(0.7)
    const nested = layoutRects(splitPane(splitPane(singlePane('a'), 'a', 'b', 'row'), 'b', 'c', 'row')).dividers[1]
    expect(round(ratioAt(nested, 0.75))).toBe(0.5)
    expect(ratioAt(nested, 0)).toBe(MIN_RATIO)
  })

  it('ignores a path that leads to a pane', () => {
    expect(setRatio(layout, 'f', 0.2)).toEqual(layout)
  })
})

describe('neighbourPane', () => {
  const layout = splitPane(splitPane(singlePane('a'), 'a', 'b', 'row'), 'b', 'c', 'column')

  it('steps through the panes in reading order and wraps around', () => {
    expect(neighbourPane(layout, 'a', 1)).toBe('b')
    expect(neighbourPane(layout, 'c', 1)).toBe('a')
    expect(neighbourPane(layout, 'a', -1)).toBe('c')
  })

  it('stays where it is for a pane alone or unknown', () => {
    expect(neighbourPane(singlePane('a'), 'a', 1)).toBe('a')
    expect(neighbourPane(layout, 'nope', 1)).toBe('nope')
  })
})
