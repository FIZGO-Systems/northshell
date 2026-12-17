import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Client } from 'ssh2'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { DIFFERENT, removablePath, sameFile } from './forceRemove'
import { localShellClient } from './localShellClient'
import type { RemoteStat } from './remoteFs'
import type { ShellEntry } from './shellList'
import { SftpService } from './sftpService'

const T = Date.UTC(2026, 4, 3, 10, 20, 30)

function seen(over: Partial<ShellEntry> = {}): ShellEntry {
  return { name: 'x', isDir: true, isLink: false, size: 4096, mtime: T, mtimeStep: 1000, mode: 'drwxr-xr-x', known: true, ...over }
}

function there(over: Partial<RemoteStat> = {}): RemoteStat {
  return { isDir: true, isLink: false, size: 4096, mtime: T, ...over }
}

describe('sameFile', () => {
  it('accepts a folder of the same date, whatever size each side gives it', () => {
    expect(sameFile(there(), seen())).toBe(true)
    expect(sameFile(there({ size: 64 }), seen())).toBe(true)
  })

  it('rejects another date, another kind and, for a file, another size', () => {
    expect(sameFile(there({ mtime: T + 1000 }), seen())).toBe(false)
    expect(sameFile(there({ mtime: T - 1000 }), seen())).toBe(false)
    expect(sameFile(there({ isDir: false }), seen())).toBe(false)
    expect(sameFile(there({ isDir: false, size: 10 }), seen({ isDir: false, size: 10 }))).toBe(true)
    expect(sameFile(there({ isDir: false, size: 10 }), seen({ isDir: false, size: 11 }))).toBe(false)
  })

  it('holds a date against the server only as finely as the server gave it', () => {
    const minute = seen({ mtime: T - 30_000, mtimeStep: 60_000 })
    expect(sameFile(there(), minute)).toBe(true)
    expect(sameFile(there({ mtime: T + 30_000 }), minute)).toBe(false)
    const day = seen({ mtime: Date.UTC(2026, 4, 3), mtimeStep: 86_400_000 })
    expect(sameFile(there(), day)).toBe(true)
    expect(sameFile(there({ mtime: Date.UTC(2026, 4, 4) }), day)).toBe(false)
  })

  it('cannot tell without details from the shell', () => {
    expect(sameFile(there({ mtime: 0 }), seen({ known: false, mtime: 0, mtimeStep: 0 }))).toBe(false)
  })

  it('compares a link as a link: its target is described differently on the two sides', () => {
    expect(sameFile(there({ isLink: true, isDir: false, size: 7 }), seen({ isLink: true, isDir: true, size: 4096 }))).toBe(true)
    expect(sameFile(there({ isLink: true, isDir: false }), seen())).toBe(false)
    expect(sameFile(there(), seen({ isLink: true }))).toBe(false)
  })
})

describe('removablePath', () => {
  it('takes absolute paths and drops the slash at the end', () => {
    expect(removablePath('/srv/app/node_modules/')).toBe('/srv/app/node_modules')
    expect(removablePath('/srv/app/../old')).toBe('/srv/old')
  })

  it('refuses the root and anything relative', () => {
    for (const path of ['/', '//', '/a/..', 'relative', './x', '']) expect(() => removablePath(path)).toThrow('Refusing')
  })
})

/**
 * As much of an SFTP session as the service uses for looking and deleting, over local files.
 * With a `root` it is confined to that folder, as an SFTP server may be while the shell is not.
 */
function localSftp(root = ''): unknown {
  const attrs = (path: string, follow: boolean): object => {
    const st = follow ? statSync(root + path) : lstatSync(root + path)
    return { mode: st.mode, size: st.size, mtime: Math.floor(st.mtimeMs / 1000), isDirectory: () => st.isDirectory(), isSymbolicLink: () => st.isSymbolicLink() }
  }
  const answer = <V>(cb: (err: Error | null, value?: V) => void, fn: () => V): void => {
    try {
      cb(null, fn())
    } catch (err) {
      cb(err as Error)
    }
  }
  return {
    on: () => undefined,
    end: () => undefined,
    lstat: (path: string, cb: (err: Error | null, v?: object) => void) => answer(cb, () => attrs(path, false)),
    stat: (path: string, cb: (err: Error | null, v?: object) => void) => answer(cb, () => attrs(path, true)),
    readdir: (path: string, cb: (err: Error | null, v?: object[]) => void) =>
      answer(cb, () => readdirSync(root + path).map((filename) => ({ filename, attrs: attrs(`${path}/${filename}`, false) })))
  }
}

function server(sftp: unknown, shell = '/bin/sh'): Client {
  return Object.assign(localShellClient(shell), {
    sftp: (cb: (err: Error | null, value?: unknown) => void) => (sftp ? cb(null, sftp) : cb(new Error('Unable to start subsystem: sftp')))
  }) as unknown as Client
}

describe('SftpService.forceRemove', () => {
  let root: string
  let service: SftpService
  let tree: string

  beforeAll(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'xmt-force-')))
    mkdirSync(join(root, 'jail'))
    const clients: Record<string, Client> = {
      both: server(localSftp()),
      jailed: server(localSftp(join(root, 'jail'))),
      'no-shell': server(localSftp(), '/bin/cat'),
      'no-sftp': server(null)
    }
    service = new SftpService(
      (tabId) => clients[tabId],
      () => undefined
    )
  })
  afterAll(() => rmSync(root, { recursive: true, force: true }))

  beforeEach(() => {
    tree = join(root, `tree-${Math.random().toString(36).slice(2)}`)
    mkdirSync(join(tree, 'node_modules', '.bin'), { recursive: true })
    mkdirSync(join(tree, 'node_modules', 'left pad', 'lib'), { recursive: true })
    writeFileSync(join(tree, 'node_modules', 'left pad', 'lib', 'index.js'), 'module.exports = 1')
    writeFileSync(join(tree, 'node_modules', "it's.txt"), 'x')
    writeFileSync(join(tree, 'keep.txt'), 'keep')
  })

  it('is on offer only where there is SFTP and a shell beside it', async () => {
    expect(await service.canForceRemove('both')).toBe(true)
    expect(await service.canForceRemove('no-shell')).toBe(false)
    expect(await service.useShell('no-sftp')).toBe('shell')
    expect(await service.canForceRemove('no-sftp')).toBe(false)
  })

  it('removes a whole tree and nothing beside it', async () => {
    await service.forceRemove('both', join(tree, 'node_modules'))
    expect(existsSync(join(tree, 'node_modules'))).toBe(false)
    expect(readdirSync(tree)).toEqual(['keep.txt'])
  })

  it('takes a slash at the end and a single file too', async () => {
    await service.forceRemove('both', `${join(tree, 'node_modules', 'left pad')}/`)
    await service.forceRemove('both', join(tree, 'node_modules', "it's.txt"))
    expect(readdirSync(join(tree, 'node_modules'))).toEqual(['.bin'])
  })

  it('removes a link and leaves what it points to', async () => {
    symlinkSync(join(tree, 'node_modules'), join(tree, 'link'))
    await service.forceRemove('both', `${join(tree, 'link')}/`)
    expect(readdirSync(tree).sort()).toEqual(['keep.txt', 'node_modules'])
    expect(existsSync(join(tree, 'node_modules', 'left pad', 'lib', 'index.js'))).toBe(true)
  })

  it('refuses the root, relative paths and what is not there', async () => {
    await expect(service.forceRemove('both', '/')).rejects.toThrow('Refusing')
    await expect(service.forceRemove('both', 'node_modules')).rejects.toThrow('Refusing')
    await expect(service.forceRemove('both', join(tree, 'missing'))).rejects.toThrow(/no such file/i)
    expect(existsSync(join(tree, 'node_modules', 'left pad'))).toBe(true)
  })

  it('says so on a server that runs no commands', async () => {
    await expect(service.forceRemove('no-shell', join(tree, 'node_modules'))).rejects.toThrow('does not run shell commands')
    expect(existsSync(join(tree, 'node_modules'))).toBe(true)
  })

  it('deletes nothing when SFTP shows a folder the shell has no path to', async () => {
    // SFTP confined to `jail` sees /only-xxx; for the shell there is no such folder at the root.
    const path = `/only-${Math.random().toString(36).slice(2)}`
    mkdirSync(join(root, 'jail', path))
    writeFileSync(join(root, 'jail', path, 'a'), '1')
    await expect(service.forceRemove('jailed', path)).rejects.toThrow(DIFFERENT)
    expect(existsSync(join(root, 'jail', path, 'a'))).toBe(true)
  })

  describe('when the same path is another folder for the shell', () => {
    // SFTP is confined to `jail` and the shell is not, so one path names two folders:
    // <jail>/<jail>/x over SFTP, <jail>/x for `rm`.
    const pair = (): { path: string; forSftp: string; forShell: string } => {
      const jail = join(root, 'jail')
      const name = `pair-${Math.random().toString(36).slice(2)}`
      const forShell = join(jail, name)
      const forSftp = join(jail, forShell)
      mkdirSync(forShell, { recursive: true })
      mkdirSync(forSftp, { recursive: true })
      return { path: forShell, forSftp, forShell }
    }
    const sameDate = (a: string, b: string): void => {
      const when = new Date(T)
      utimesSync(a, when, when)
      utimesSync(b, when, when)
    }

    it('deletes nothing when the dates differ', async () => {
      const { path, forSftp, forShell } = pair()
      writeFileSync(join(forSftp, 'a'), '1')
      writeFileSync(join(forShell, 'a'), '1')
      utimesSync(forSftp, new Date(T), new Date(T))
      utimesSync(forShell, new Date(T + 5000), new Date(T + 5000))
      await expect(service.forceRemove('jailed', path)).rejects.toThrow(DIFFERENT)
      expect(existsSync(join(forShell, 'a'))).toBe(true)
      expect(existsSync(join(forSftp, 'a'))).toBe(true)
    })

    it('deletes nothing when the dates agree and the names in the folders do not', async () => {
      const { path, forSftp, forShell } = pair()
      writeFileSync(join(forSftp, 'a'), '1')
      writeFileSync(join(forShell, 'b'), '1')
      sameDate(forSftp, forShell)
      await expect(service.forceRemove('jailed', path)).rejects.toThrow(DIFFERENT)
      expect(existsSync(join(forShell, 'b'))).toBe(true)
    })

    it('deletes nothing when a name is a folder on one side and a file on the other', async () => {
      const { path, forSftp, forShell } = pair()
      writeFileSync(join(forSftp, 'a'), '1')
      mkdirSync(join(forShell, 'a'))
      sameDate(forSftp, forShell)
      await expect(service.forceRemove('jailed', path)).rejects.toThrow(DIFFERENT)
      expect(existsSync(join(forShell, 'a'))).toBe(true)
    })

    it('deletes nothing when one side has a file where the other has a folder', async () => {
      const { path, forSftp, forShell } = pair()
      rmSync(forShell, { recursive: true })
      writeFileSync(forShell, '')
      sameDate(forSftp, forShell)
      await expect(service.forceRemove('jailed', path)).rejects.toThrow(DIFFERENT)
      expect(existsSync(forShell)).toBe(true)
    })
  })
})
