import { execFileSync, spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Client } from 'ssh2'
import { describe, expect, it } from 'vitest'
import { buildTarScript, compressRemote } from './remoteArchive'

describe('buildTarScript', () => {
  it('quotes the folder, the items and the archive', () => {
    const script = buildTarScript('/srv/my app', ['logs', "it's.txt"], 'backup.tar.gz')
    expect(script).toContain(`cd -- '/srv/my app'`)
    expect(script).toContain(`OUT='./backup.tar.gz'`)
    expect(script).toContain(`tar -czf "$TMP" -- 'logs' 'it'\\''s.txt' &`)
  })

  it('neutralises names that look like commands or options', () => {
    const script = buildTarScript("/tmp/x'; reboot; '", ['$(id)', '-rf', '`whoami`'], 'a b.tar.gz')
    expect(script).toContain(`cd -- '/tmp/x'\\''; reboot; '\\'''`)
    expect(script).toContain(`-- '$(id)' '-rf' '\`whoami\`' &`)
    expect(script).toContain(`OUT='./a b.tar.gz'`)
  })

  it('refuses a relative folder and control characters', () => {
    expect(() => buildTarScript('srv', ['a'], 'a.tar.gz')).toThrow(/absolute/)
    expect(() => buildTarScript('/srv\nrm -rf /', ['a'], 'a.tar.gz')).toThrow(/control/)
    expect(() => buildTarScript('/srv', ['a\nb'], 'a.tar.gz')).toThrow(/file name/)
    expect(() => buildTarScript('/srv', ['a'], 'x\n.tar.gz')).toThrow(/file name/)
  })

  it('refuses names that are paths, and an empty or oversized list', () => {
    for (const name of ['', '.', '..', 'a/b', '/etc', '../up']) {
      expect(() => buildTarScript('/srv', [name], 'a.tar.gz')).toThrow(/file name/)
    }
    expect(() => buildTarScript('/srv', ['a'], '../a.tar.gz')).toThrow(/file name/)
    expect(() => buildTarScript('/srv', [], 'a.tar.gz')).toThrow(/Nothing/)
    expect(() => buildTarScript('/srv', Array.from({ length: 1001 }, (_, i) => `f${i}`), 'a.tar.gz')).toThrow(/Too many/)
  })

  it('refuses to pack the archive into itself', () => {
    expect(() => buildTarScript('/srv', ['a.tar.gz', 'b'], 'a.tar.gz')).toThrow(/name of an item/)
  })
})

interface FakeRun {
  /** Drops the connection: the script can no longer write to it. */
  drop(): void
}

/** An SSH client whose `exec` runs the command with a local shell, as sshd would on the server. */
function localClient(shell: string, env: NodeJS.ProcessEnv = process.env): { client: Client; runs: FakeRun[] } {
  const runs: FakeRun[] = []
  const client = {
    exec(command: string, cb: (err: Error | undefined, channel: unknown) => void) {
      if (command !== 'sh -s') throw new Error(`unexpected command: ${command}`)
      const child = spawn(shell, ['-s'], { env })
      const channel = Object.assign(new EventEmitter(), {
        stderr: child.stderr,
        end: (data: string) => child.stdin.end(data),
        close: () => undefined
      })
      child.stdout.on('data', (chunk: Buffer) => channel.emit('data', chunk))
      child.on('close', () => channel.emit('close'))
      runs.push({
        drop: () => {
          child.stdout.destroy()
          child.stderr.destroy()
        }
      })
      cb(undefined, channel)
    }
  }
  return { client: client as unknown as Client, runs }
}

function workDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'archive-'))
  mkdirSync(join(dir, 'site', 'assets'), { recursive: true })
  writeFileSync(join(dir, 'site', 'index.html'), '<h1>hi</h1>')
  writeFileSync(join(dir, 'site', 'assets', 'app.js'), 'x'.repeat(5000))
  writeFileSync(join(dir, 'notes.txt'), 'notes')
  return dir
}

const listed = (archive: string): string[] =>
  execFileSync('tar', ['-tzf', archive], { encoding: 'utf8' })
    .split('\n')
    // macOS hands file names back decomposed.
    .map((l) => l.replace(/\/$/, '').normalize('NFC'))
    .filter(Boolean)
    .sort()

const leftovers = (dir: string): string[] => readdirSync(dir).filter((f) => f.endsWith('.part'))

/** A `tar` that stands in for the server's: the script finds it first on PATH. */
function fakeTar(body: string): NodeJS.ProcessEnv {
  const bin = mkdtempSync(join(tmpdir(), 'faketar-'))
  writeFileSync(join(bin, 'tar'), `#!/bin/sh\n${body}\n`)
  chmodSync(join(bin, 'tar'), 0o755)
  return { ...process.env, PATH: `${bin}:${process.env.PATH ?? ''}` }
}

async function until(check: () => boolean, ms = 5000): Promise<void> {
  const end = Date.now() + ms
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out waiting')
    await new Promise((r) => setTimeout(r, 25))
  }
}

const shells = ['/bin/sh', '/bin/dash', '/bin/bash'].filter((path) => existsSync(path))

describe.each(shells)('compressRemote with %s', (shell) => {
  it('packs a folder and a file into one archive next to them', async () => {
    const dir = workDir()
    const outcome = await compressRemote(localClient(shell).client, dir, ['site', 'notes.txt'], 'backup.tar.gz', () => undefined).done
    const archive = join(dir, 'backup.tar.gz')
    expect(outcome).toEqual({ state: 'done', size: statSync(archive).size, warned: false })
    expect(listed(archive)).toEqual(['notes.txt', 'site', 'site/assets', 'site/assets/app.js', 'site/index.html'])
    expect(leftovers(dir)).toEqual([])
  })

  it('takes names with spaces, quotes, a leading dash and shell syntax as they are', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'archive-'))
    const names = ['my file.txt', "it's", '-rf', '$(touch pwned)', 'naïve — файл', '`id`']
    for (const name of names) writeFileSync(join(dir, name), name)
    const outcome = await compressRemote(localClient(shell).client, dir, names, "all 'of' it.tar.gz", () => undefined).done
    expect(outcome.state).toBe('done')
    expect(listed(join(dir, "all 'of' it.tar.gz"))).toEqual(names.map((n) => n.normalize('NFC')).sort())
    expect(existsSync(join(dir, 'pwned'))).toBe(false)
  })

  it('never replaces a file that is already there', async () => {
    const dir = workDir()
    writeFileSync(join(dir, 'backup.tar.gz'), 'precious')
    await expect(compressRemote(localClient(shell).client, dir, ['site'], 'backup.tar.gz', () => undefined).done).rejects.toThrow(/already exists/)
    expect(readFileSync(join(dir, 'backup.tar.gz'), 'utf8')).toBe('precious')
    expect(leftovers(dir)).toEqual([])
  })

  it('says why when the folder is gone or tar cannot read an item', async () => {
    const dir = workDir()
    await expect(compressRemote(localClient(shell).client, join(dir, 'nope'), ['a'], 'a.tar.gz', () => undefined).done).rejects.toThrow(/cannot be opened/)
    await expect(compressRemote(localClient(shell).client, dir, ['missing'], 'a.tar.gz', () => undefined).done).rejects.toThrow(/missing/)
    expect(existsSync(join(dir, 'a.tar.gz'))).toBe(false)
    expect(leftovers(dir)).toEqual([])
  })

  it('reports the size while tar works and stops it on cancel, leaving nothing behind', async () => {
    const dir = workDir()
    const env = fakeTar('printf "0123456789" > "$2"; exec sleep 30')
    const sizes: number[] = []
    const run = compressRemote(localClient(shell, env).client, dir, ['site'], 'big.tar.gz', (bytes) => sizes.push(bytes))
    await until(() => sizes.length > 0)
    expect(sizes[0]).toBe(10)
    expect(leftovers(dir)).toHaveLength(1)
    run.cancel()
    await expect(run.done).resolves.toEqual({ state: 'cancelled' })
    await until(() => leftovers(dir).length === 0)
    expect(existsSync(join(dir, 'big.tar.gz'))).toBe(false)
  })

  it('cancels a run that was stopped before it reported its process', async () => {
    const dir = workDir()
    const run = compressRemote(localClient(shell, fakeTar('exec sleep 30')).client, dir, ['site'], 'big.tar.gz', () => undefined)
    run.cancel()
    await expect(run.done).resolves.toEqual({ state: 'cancelled' })
    await until(() => leftovers(dir).length === 0)
    expect(existsSync(join(dir, 'big.tar.gz'))).toBe(false)
  })

  it('stops tar and cleans up when the connection is lost', async () => {
    const dir = workDir()
    const pidFile = join(dir, 'tar.pid')
    const { client, runs } = localClient(shell, fakeTar(`echo $$ > ${JSON.stringify(pidFile)}; printf x > "$2"; exec sleep 30`))
    const sizes: number[] = []
    const run = compressRemote(client, dir, ['site'], 'big.tar.gz', (bytes) => sizes.push(bytes))
    run.done.catch(() => undefined)
    await until(() => sizes.length > 0)
    const tarPid = Number(readFileSync(pidFile, 'utf8'))
    runs[0].drop()
    await until(() => leftovers(dir).length === 0)
    await until(() => {
      try {
        process.kill(tarPid, 0)
        return false
      } catch {
        return true
      }
    })
    await expect(run.done).rejects.toThrow(/connection was closed/)
    expect(existsSync(join(dir, 'big.tar.gz'))).toBe(false)
  })

  it('keeps the archive when GNU tar only warns that a file changed', async () => {
    const dir = workDir()
    const gnu = fakeTar('if [ "$1" = --version ]; then echo "tar (GNU tar) 1.35"; exit 0; fi\nprintf data > "$2"; echo "tar: site: file changed as we read it" >&2; exit 1')
    const outcome = await compressRemote(localClient(shell, gnu).client, dir, ['site'], 'live.tar.gz', () => undefined).done
    expect(outcome).toEqual({ state: 'done', size: 4, warned: true })
    expect(readFileSync(join(dir, 'live.tar.gz'), 'utf8')).toBe('data')
  })

  it('treats the same exit code of another tar as a failure and gives its reason', async () => {
    const dir = workDir()
    const bsd = fakeTar('if [ "$1" = --version ]; then echo "bsdtar 3.5.3"; exit 0; fi\nprintf data > "$2"; echo "tar: site/secret: Cannot open: Permission denied" >&2; echo "tar: Error exit delayed from previous errors." >&2; exit 1')
    await expect(compressRemote(localClient(shell, bsd).client, dir, ['site'], 'x.tar.gz', () => undefined).done).rejects.toThrow(/Permission denied/)
    expect(existsSync(join(dir, 'x.tar.gz'))).toBe(false)
    expect(leftovers(dir)).toEqual([])
  })

  it('says so when the server has no tar', async () => {
    const dir = workDir()
    const emptyPath = mkdtempSync(join(tmpdir(), 'notar-'))
    const run = compressRemote(localClient(shell, { PATH: emptyPath }).client, dir, ['site'], 'x.tar.gz', () => undefined)
    await expect(run.done).rejects.toThrow(/tar is not installed/)
    expect(readdirSync(dir).sort()).toEqual(['notes.txt', 'site'])
  })
})
