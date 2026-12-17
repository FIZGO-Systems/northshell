import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { buildListScript, modeString, parseListOutput, parseLsLine, type ShellEntry, type ShellListing } from './shellList'

const TOKEN = 'XMTtest'
const NOW = Date.UTC(2026, 11, 17, 12, 0, 0)

function listing(output: string, now = NOW): ShellListing {
  const parsed = parseListOutput(output, TOKEN, now)
  if (typeof parsed === 'string') throw new Error(`listing failed: ${parsed}`)
  return parsed
}
const byName = (entries: ShellEntry[]): Record<string, ShellEntry> => Object.fromEntries(entries.map((e) => [e.name, e]))

describe('parseLsLine', () => {
  it('reads GNU, BusyBox and BSD lines alike', () => {
    expect(parseLsLine('-rw-r--r--    1 0        0             1234 Dec 16 23:27 notes.txt', 0, NOW)).toEqual({
      mode: '-rw-r--r--',
      size: 1234,
      isLink: false,
      mtime: Date.UTC(2026, 11, 16, 23, 27),
      mtimeStep: 60_000,
      rest: 'notes.txt'
    })
    expect(parseLsLine('drwxr-xr-x  5 501  20  160 Mar  4  2020 Old Folder', 0, NOW)).toMatchObject({
      mode: 'drwxr-xr-x',
      mtime: Date.UTC(2020, 2, 4),
      // An old file is printed with its year in place of the time of day.
      mtimeStep: 86_400_000,
      rest: 'Old Folder'
    })
    expect(parseLsLine('lrwxrwxrwx 1 0 0 7 Jan  2 03:04 sh -> busybox', 0, NOW)).toMatchObject({ isLink: true, rest: 'sh -> busybox' })
  })

  it('reads full timestamps with their time zone', () => {
    const gnu = parseLsLine('-rw-r--r-- 1 1000 1000 5 2025-12-16 23:27:01.123456789 +0100 a b', 0, NOW)
    expect(gnu).toMatchObject({ mtime: Date.UTC(2025, 11, 16, 22, 27, 1), mtimeStep: 1000, rest: 'a b' })
    const busybox = parseLsLine('-rw-r--r--    1 0        0                5 2025-12-16 23:27:01 -0330 x', 0, NOW)
    expect(busybox?.mtime).toBe(Date.UTC(2025, 11, 17, 2, 57, 1))
  })

  it('puts a date without a year in the latest year that is not in the future', () => {
    const june = Date.UTC(2026, 5, 10)
    expect(parseLsLine('-rw-r--r-- 1 0 0 1 Jun  9 10:00 f', 0, june)?.mtime).toBe(Date.UTC(2026, 5, 9, 10))
    expect(parseLsLine('-rw-r--r-- 1 0 0 1 Dec 31 10:00 f', 0, june)?.mtime).toBe(Date.UTC(2025, 11, 31, 10))
    // A file a few hours ahead of the server clock is still this year's.
    expect(parseLsLine('-rw-r--r-- 1 0 0 1 Jun 10 09:00 f', 0, june)?.mtime).toBe(Date.UTC(2026, 5, 10, 9))
  })

  it('takes the server time zone into account', () => {
    expect(parseLsLine('-rw-r--r-- 1 0 0 1 Dec 16 23:27 f', 120, NOW)?.mtime).toBe(Date.UTC(2026, 11, 16, 21, 27))
  })

  it('copes with devices, ACL marks and special permission bits', () => {
    expect(parseLsLine('crw-rw-rw-    1 0        0           1,   3 Dec 16 23:27 null', 0, NOW)).toMatchObject({ size: 0, rest: 'null' })
    expect(parseLsLine('-rw-r--r--@ 1 501 20 9 Dec 16 23:27 mac', 0, NOW)?.rest).toBe('mac')
    expect(parseLsLine('-rw-r--r--. 1 0 0 9 Dec 16 23:27 selinux', 0, NOW)?.rest).toBe('selinux')
    expect(parseLsLine('drwxrwxrwt 9 0 0 9 Dec 16 23:27 tmp', 0, NOW)?.mode).toBe('drwxrwxrwx')
    expect(parseLsLine('-rwsr-Sr-T 1 0 0 9 Dec 16 23:27 su', 0, NOW)?.mode).toBe('-rwxr--r--')
  })

  it('keeps spaces at the start of a name', () => {
    expect(parseLsLine('-rw-r--r-- 1 0 0 1 Dec 16 23:27   padded', 0, NOW)?.rest).toBe('  padded')
  })

  it('rejects what is not a file line', () => {
    for (const line of ['total 42', '', 'ls: cannot access x: No such file', 'second half of a name']) {
      expect(parseLsLine(line, 0, NOW)).toBeNull()
    }
  })
})

describe('parseListOutput', () => {
  const names = (...records: string[]): string => `${records.join('\0')}\0\0`

  it('reports why a directory cannot be listed', () => {
    expect(parseListOutput('E noent\0', TOKEN)).toBe('noent')
    expect(parseListOutput('E notdir\0', TOKEN)).toBe('notdir')
    expect(parseListOutput('E perm\0', TOKEN)).toBe('perm')
  })

  it('refuses an answer that is not from the script', () => {
    expect(() => parseListOutput('Last login: yesterday\n', TOKEN)).toThrow(/POSIX shell/)
  })

  it('joins stat lines to the names, also across a line break in a name', () => {
    const out =
      names('M gnu +0000', 'fa.txt', 'dsub', 'Llink', 'ftwo\nlines') +
      [
        `${TOKEN} T 81a4 12 1700000000 ./a.txt`,
        `${TOKEN} T 41ed 4096 1700000001 ./sub`,
        `${TOKEN} T a1ff 3 1700000002 ./link`,
        `${TOKEN} T 8180 7 1700000003 ./two`,
        'lines',
        `${TOKEN} F 41ed 4096 1700000001 ./link`,
        ''
      ].join('\n')
    const { tool, entries } = listing(out)
    expect(tool).toBe('gnu')
    expect(byName(entries)).toEqual({
      'a.txt': { name: 'a.txt', isDir: false, isLink: false, size: 12, mtime: 1700000000000, mtimeStep: 1000, mode: '-rw-r--r--', known: true },
      sub: { name: 'sub', isDir: true, isLink: false, size: 4096, mtime: 1700000001000, mtimeStep: 1000, mode: 'drwxr-xr-x', known: true },
      // A link shows its own date and permissions, and the size of what it points to.
      link: { name: 'link', isDir: true, isLink: true, size: 4096, mtime: 1700000002000, mtimeStep: 1000, mode: 'lrwxrwxrwx', known: true },
      'two\nlines': { name: 'two\nlines', isDir: false, isLink: false, size: 7, mtime: 1700000003000, mtimeStep: 1000, mode: '-rw-------', known: true }
    })
  })

  it('lists every name even when no details came back', () => {
    const { entries } = listing(names('M gnu +0000', 'fa', 'dd', 'lgone'))
    expect(entries.map((e) => [e.name, e.isDir, e.isLink, e.mode, e.known])).toEqual([
      ['a', false, false, '-?????????', false],
      ['d', true, false, 'd?????????', false],
      ['gone', false, true, 'l?????????', false]
    ])
  })

  it('finds the name of an ls line among the known names instead of guessing where it ends', () => {
    const out =
      names('M ls +0000', 'fa -> b', 'la', 'lto', 'fplain', 'Ldir link') +
      [
        'total 8',
        'drwxr-xr-x 2 0 0 4096 Dec 16 23:27 .',
        'drwxr-xr-x 9 0 0 4096 Dec 16 23:27 ..',
        '-rw-r--r-- 1 0 0 5 Dec 16 23:27 a -> b',
        'lrwxrwxrwx 1 0 0 6 Dec 16 23:27 a -> a -> b',
        'lrwxrwxrwx 1 0 0 1 Dec 16 23:27 to -> a',
        '-rw-r--r-- 1 0 0 9 Dec 16 23:27 plain',
        'lrwxrwxrwx 1 0 0 1 Dec 16 23:27 dir link -> /tmp',
        '-rw-r--r-- 1 0 0 9 Dec 16 23:27 not in the folder'
      ].join('\n')
    const got = byName(listing(out).entries)
    expect(Object.keys(got).sort()).toEqual(['a', 'a -> b', 'dir link', 'plain', 'to'])
    expect(got['a -> b']).toMatchObject({ isLink: false, size: 5, known: true })
    expect(got.a).toMatchObject({ isLink: true, size: 6, mode: 'lrwxrwxrwx' })
    expect(got['dir link']).toMatchObject({ isDir: true, isLink: true, known: true })
  })

  it('matches a name ls printed with question marks, when only one name fits', () => {
    const out =
      names('M ls +0000', 'fприказ.txt', 'fa\tb', 'fx1', 'fx2') +
      ['-rw-r--r-- 1 0 0 11 Dec 16 23:27 ????????????.txt', '-rw-r--r-- 1 0 0 22 Dec 16 23:27 a?b', '-rw-r--r-- 1 0 0 33 Dec 16 23:27 x?'].join('\n')
    const got = byName(listing(out).entries)
    expect(got['приказ.txt'].size).toBe(11)
    expect(got['a\tb'].size).toBe(22)
    // `x?` fits both x1 and x2: neither gets a size that may be the other's.
    expect([got.x1.known, got.x2.known]).toEqual([false, false])
  })

  it('reads the single-name form, where ls prints the path it was given', () => {
    const out = `${names('M ls +0200', 'fnotes.txt')}-rw-r--r-- 1 0 0 5 2025-12-16 23:27:01 +0200 ./notes.txt\n`
    expect(listing(out).entries).toEqual([
      { name: 'notes.txt', isDir: false, isLink: false, size: 5, mtime: Date.UTC(2025, 11, 16, 21, 27, 1), mtimeStep: 1000, mode: '-rw-r--r--', known: true }
    ])
  })
})

describe('modeString', () => {
  it('prints a mode the way ls does', () => {
    expect(modeString(0o100644)).toBe('-rw-r--r--')
    expect(modeString(0o040755)).toBe('drwxr-xr-x')
    expect(modeString(0o120777)).toBe('lrwxrwxrwx')
  })
})

const SHELLS = ['/bin/sh', '/bin/dash', '/bin/bash', '/bin/zsh'].filter((shell) => existsSync(shell))

describe.each(SHELLS)('the listing script in %s', (shell) => {
  let root: string
  let dir: string
  let noStat: string
  const old = new Date(Date.UTC(2020, 2, 4, 5, 6, 7))
  const NAMES = ['plain.txt', 'with space', "it's", 'a -> b', '-dash', '.hidden', '..double', 'two\nlines', 'приказ.txt', '*', '?', 'tab\there', 'sub']

  const run = (target: string, only?: string, path?: string): ShellListing => {
    const out = execFileSync(shell, ['-s'], {
      input: buildListScript(target, TOKEN, only),
      env: { ...process.env, PATH: path ?? process.env.PATH },
      maxBuffer: 64 * 1024 * 1024
    })
    return listing(out.toString('utf8'), Date.now())
  }

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'xmt-list-'))
    dir = join(root, 'dir')
    mkdirSync(join(dir, 'sub'), { recursive: true })
    for (const name of NAMES.filter((n) => n !== 'sub')) writeFileSync(join(dir, name), name)
    utimesSync(join(dir, 'plain.txt'), old, old)
    chmodSync(join(dir, 'plain.txt'), 0o640)
    symlinkSync('with space', join(dir, 'to file'))
    symlinkSync('sub', join(dir, 'to dir'))
    symlinkSync('nowhere', join(dir, 'broken'))
    mkdirSync(join(root, 'empty'))
    // A `stat` that always fails: what a server without one looks like to the script.
    noStat = join(root, 'bin')
    mkdirSync(noStat)
    writeFileSync(join(noStat, 'stat'), '#!/bin/sh\nexit 127\n', { mode: 0o755 })
  })
  afterAll(() => rmSync(root, { recursive: true, force: true }))

  const expectNames = (entries: ShellEntry[]): void => {
    expect(entries.map((e) => e.name.normalize('NFC')).sort()).toEqual([...NAMES, 'to file', 'to dir', 'broken'].sort())
    const got = byName(entries)
    expect(got.sub).toMatchObject({ isDir: true, isLink: false })
    expect(got['to dir']).toMatchObject({ isDir: true, isLink: true })
    expect(got['to file']).toMatchObject({ isDir: false, isLink: true })
    expect(got.broken).toMatchObject({ isDir: false, isLink: true })
    expect(got['a -> b']).toMatchObject({ isDir: false, isLink: false })
  }

  it('lists every name exactly, with sizes, dates and permissions from stat', () => {
    const { tool, entries } = run(dir)
    expect(['gnu', 'bsd']).toContain(tool)
    expectNames(entries)
    const got = byName(entries)
    expect(entries.every((e) => e.known)).toBe(true)
    expect(got['plain.txt']).toMatchObject({ size: 9, mtime: old.getTime(), mode: '-rw-r-----' })
    expect(got['two\nlines'].size).toBe(9)
    expect(got['приказ.txt'.normalize('NFC')] ?? got['приказ.txt'.normalize('NFD')]).toMatchObject({ size: 16 })
    // The link's size is that of the file it points to ("with space" is 10 bytes), not of the link.
    expect(got['to file'].size).toBe(10)
    expect(got.broken.mode).toBe(`l${got.broken.mode.slice(1)}`)
  })

  it('lists every name exactly with only ls to ask', () => {
    const { tool, entries } = run(dir, undefined, `${noStat}:${process.env.PATH}`)
    expect(tool).toBe('ls')
    expectNames(entries)
    const got = byName(entries)
    expect(got['plain.txt']).toMatchObject({ size: 9, mode: '-rw-r-----', known: true })
    // Without a full timestamp ls gives an old file its day only.
    expect(Math.abs(got['plain.txt'].mtime - old.getTime())).toBeLessThan(36 * 3600 * 1000)
    expect(got['a -> b']).toMatchObject({ size: 6, known: true })
    expect(got['with space']).toMatchObject({ size: 10, known: true })
    expect(Math.abs(got['with space'].mtime - Date.now())).toBeLessThan(26 * 3600 * 1000)
    expect(got['to dir'].known).toBe(true)
  })

  it('lists an empty folder as empty', () => {
    expect(run(join(root, 'empty')).entries).toEqual([])
  })

  it('reports on one name', () => {
    expect(run(dir, 'plain.txt').entries).toMatchObject([{ name: 'plain.txt', size: 9, mtime: old.getTime(), isDir: false }])
    expect(run(dir, '-dash').entries).toMatchObject([{ name: '-dash', size: 5 }])
    expect(run(dir, 'two\nlines').entries).toMatchObject([{ name: 'two\nlines', size: 9 }])
    expect(run(dir, 'to dir').entries).toMatchObject([{ name: 'to dir', isDir: true, isLink: true }])
    expect(run(dir, '*').entries).toMatchObject([{ name: '*', size: 1 }])
    expect(run(dir, 'missing').entries).toEqual([])
    expect(run('/', '.').entries).toMatchObject([{ name: '.', isDir: true }])
    expect(run(dir, 'plain.txt', `${noStat}:${process.env.PATH}`).entries).toMatchObject([{ name: 'plain.txt', size: 9, known: true }])
  })

  it('says why a folder cannot be listed', () => {
    const script = (target: string): string | ShellListing =>
      parseListOutput(execFileSync(shell, ['-s'], { input: buildListScript(target, TOKEN) }).toString('utf8'), TOKEN)
    expect(script(join(root, 'nope'))).toBe('noent')
    expect(script(join(dir, 'plain.txt'))).toBe('notdir')
    if (process.getuid?.() !== 0) {
      const locked = join(root, 'locked')
      mkdirSync(locked, { mode: 0o000 })
      expect(script(locked)).toBe('perm')
      chmodSync(locked, 0o700)
    }
  })

  it('lists a folder with thousands of entries', () => {
    const big = join(root, 'big')
    mkdirSync(big)
    for (let i = 0; i < 2500; i++) writeFileSync(join(big, `file-${String(i).padStart(4, '0')}.txt`), 'x'.repeat(i % 7))
    const { entries } = run(big)
    expect(entries).toHaveLength(2500)
    expect(entries.every((e) => e.known)).toBe(true)
    expect(byName(entries)['file-0006.txt'].size).toBe(6)
  })
})
