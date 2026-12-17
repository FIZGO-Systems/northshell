import { describe, expect, it } from 'vitest'
import {
  buildSessionTree,
  dropResult,
  folderMoveFits,
  LOOSE,
  parseCollapsed,
  pruneCollapsed,
  rebaseCollapsed,
  serializeCollapsed,
  toggleCollapsed,
  type SessionFolder
} from './sessionTree'

const s = (name: string, folder = ''): { name: string; folder: string } => ({ name, folder })

function outline(folders: SessionFolder<{ name: string }>[], depth = 0): string[] {
  return folders.flatMap((f) => [
    `${'  '.repeat(depth)}${f.name}/ (${f.total})`,
    ...outline(f.folders, depth + 1),
    ...f.sessions.map((x) => `${'  '.repeat(depth + 1)}${x.name}`)
  ])
}

describe('buildSessionTree', () => {
  it('keeps sessions of one-level folders together, the ones without a folder apart', () => {
    const tree = buildSessionTree([s('web', 'prod'), s('router'), s('db', 'prod'), s('box', 'lab')])
    expect(outline(tree.folders)).toEqual(['lab/ (1)', '  box', 'prod/ (2)', '  db', '  web'])
    expect(tree.loose.map((x) => x.name)).toEqual(['router'])
  })

  it('nests folders by path, with subfolders before sessions and totals that include them', () => {
    const tree = buildSessionTree([
      s('db-01', 'Connections / Production'),
      s('web-02', 'Connections / Production / Web'),
      s('web-01', 'Connections/Production/Web'),
      s('lab-box', 'Connections / Lab')
    ])
    expect(outline(tree.folders)).toEqual([
      'Connections/ (4)',
      '  Lab/ (1)',
      '    lab-box',
      '  Production/ (3)',
      '    Web/ (2)',
      '      web-01',
      '      web-02',
      '    db-01'
    ])
    expect(tree.folders[0].folders[1].folders[0].path).toBe('Connections / Production / Web')
    expect(tree.loose).toEqual([])
  })

  it('makes the folders above a session even when they hold no session themselves', () => {
    const tree = buildSessionTree([s('a', 'x / y / z')])
    expect(outline(tree.folders)).toEqual(['x/ (1)', '  y/ (1)', '    z/ (1)', '      a'])
    expect(tree.folders[0].sessions).toEqual([])
  })

  it('is empty for no sessions', () => {
    expect(buildSessionTree([])).toEqual({ folders: [], loose: [] })
  })

  it('does not change the list it was given', () => {
    const list = [s('b', 'f'), s('a', 'f')]
    buildSessionTree(list)
    expect(list.map((x) => x.name)).toEqual(['b', 'a'])
  })
})

describe('remembered collapsed folders', () => {
  it('survives a round trip through storage', () => {
    const collapsed = new Set(['prod / web', LOOSE, 'lab'])
    expect(parseCollapsed(serializeCollapsed(collapsed))).toEqual(collapsed)
  })

  it('starts with every folder open when storage holds nothing usable', () => {
    for (const raw of [null, undefined, '', 'nope', '{"a":1}', '42', 'null', '[']) {
      expect(parseCollapsed(raw).size).toBe(0)
    }
  })

  it('keeps only folder names from a damaged list', () => {
    expect(parseCollapsed(JSON.stringify(['lab', 7, null, { a: 1 }, 'x'.repeat(500), 'prod']))).toEqual(new Set(['lab', 'prod']))
  })

  it('toggles one folder and leaves the others', () => {
    const once = toggleCollapsed(new Set(['lab']), 'prod')
    expect(once).toEqual(new Set(['lab', 'prod']))
    expect(toggleCollapsed(once, 'lab')).toEqual(new Set(['prod']))
  })

  it('forgets folders that no longer exist but not the group without a folder', () => {
    expect(pruneCollapsed(new Set(['lab', 'gone', LOOSE, 'prod / web']), ['lab', 'prod', 'prod / web'])).toEqual(
      new Set(['lab', LOOSE, 'prod / web'])
    )
  })

  it('follows a renamed or moved folder, subfolders included', () => {
    const collapsed = new Set(['prod', 'prod / web', 'production', LOOSE])
    expect(rebaseCollapsed(collapsed, 'prod', 'live')).toEqual(new Set(['live', 'live / web', 'production', LOOSE]))
    expect(rebaseCollapsed(new Set(['web']), 'web', 'prod / web')).toEqual(new Set(['prod / web']))
  })

  it('drops the state of a folder that was removed as a level', () => {
    expect(rebaseCollapsed(new Set(['prod', 'prod / web', LOOSE]), 'prod', '')).toEqual(new Set(['web', LOOSE]))
  })
})

describe('dropResult', () => {
  it('moves a session to another folder or out of every folder', () => {
    expect(dropResult({ kind: 'session', id: '1', folder: 'lab' }, 'prod / web')).toBe('prod / web')
    expect(dropResult({ kind: 'session', id: '1', folder: 'lab' }, '')).toBe('')
    expect(dropResult({ kind: 'session', id: '1', folder: '' }, 'lab')).toBe('lab')
  })

  it('refuses to drop a session where it already is', () => {
    expect(dropResult({ kind: 'session', id: '1', folder: 'lab' }, 'lab')).toBeNull()
    expect(dropResult({ kind: 'session', id: '1', folder: '' }, '')).toBeNull()
  })

  it('puts a folder inside the folder it is dropped on', () => {
    expect(dropResult({ kind: 'folder', path: 'web' }, 'prod')).toBe('prod / web')
    expect(dropResult({ kind: 'folder', path: 'lab / web' }, 'prod')).toBe('prod / web')
    expect(dropResult({ kind: 'folder', path: 'lab / web' }, '')).toBe('web')
  })

  it('refuses to drop a folder on itself, into its own subfolder or where it already is', () => {
    expect(dropResult({ kind: 'folder', path: 'prod' }, 'prod')).toBeNull()
    expect(dropResult({ kind: 'folder', path: 'prod' }, 'prod / web')).toBeNull()
    expect(dropResult({ kind: 'folder', path: 'prod / web' }, 'prod')).toBeNull()
    expect(dropResult({ kind: 'folder', path: 'prod' }, '')).toBeNull()
  })

  it('lets a folder go into a folder that only has a similar name', () => {
    expect(dropResult({ kind: 'folder', path: 'prod' }, 'production')).toBe('production / prod')
  })
})

describe('folderMoveFits', () => {
  it('checks the deepest folder that moves along', () => {
    const folders = ['inner', `inner / ${'y'.repeat(60)}`, 'other']
    expect(folderMoveFits(folders, 'inner', 'outer / inner')).toBe(true)
    expect(folderMoveFits(folders, 'inner', `${'x'.repeat(40)} / inner`)).toBe(false)
    expect(folderMoveFits(folders, 'other', `${'x'.repeat(40)} / other`)).toBe(true)
  })
})
