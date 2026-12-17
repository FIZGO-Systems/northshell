import { randomBytes } from 'node:crypto'
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Client } from 'ssh2'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { localShellClient } from './localShellClient'
import { ShellFs, shellError } from './shellFs'

const SHELLS = ['/bin/sh', '/bin/dash', '/bin/bash', '/bin/zsh'].filter((shell) => existsSync(shell))
const notRoot = process.getuid?.() !== 0

describe('shellError', () => {
  it('drops the prefix a shell puts before its own complaints', () => {
    expect(shellError('sh: 4: cannot create /root/x: Permission denied\n', 'x').message).toBe('cannot create /root/x: Permission denied')
    expect(shellError('-bash: line 3: /etc/x: Permission denied', 'x').message).toBe('/etc/x: Permission denied')
    expect(shellError('/bin/sh: 1: cd: can not cd', 'x').message).toBe('cd: can not cd')
  })

  it('keeps what a tool said, and takes the first complaint of several', () => {
    expect(shellError('rm: /x/inside: Permission denied\nrm: /x: Directory not empty\n', 'x').message).toBe('rm: /x/inside: Permission denied')
    expect(shellError('  \n', 'Could not do it').message).toBe('Could not do it')
  })
})

describe.each(SHELLS)('files through %s', (shell) => {
  let root: string
  let fs: ShellFs
  const p = (...parts: string[]): string => join(root, ...parts)

  beforeAll(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'xmt-shellfs-')))
    fs = new ShellFs(localShellClient(shell, { cwd: root }))
  })
  afterAll(() => {
    fs.end()
    rmSync(root, { recursive: true, force: true })
  })

  it('finds a shell to work with, and where it starts', async () => {
    expect(await fs.works()).toBe(true)
    expect(await fs.home()).toBe(root)
  })

  it('lists a folder with full paths', async () => {
    mkdirSync(p('list', 'sub'), { recursive: true })
    writeFileSync(p('list', "it's a file"), 'hello')
    symlinkSync('sub', p('list', 'link'))
    const entries = await fs.list(p('list'))
    expect(entries.map((e) => [e.name, e.path, e.isDir, e.isLink]).sort()).toEqual([
      ["it's a file", p('list', "it's a file"), false, false],
      ['link', p('list', 'link'), true, true],
      ['sub', p('list', 'sub'), true, false]
    ])
    expect(entries.find((e) => e.name === "it's a file")).toMatchObject({ size: 5, mode: '-rw-r--r--' })
    await expect(fs.list(p('nope'))).rejects.toThrow('No such file or directory')
    await expect(fs.list(p('list', "it's a file"))).rejects.toThrow('Not a directory')
  })

  it('tells what a path is', async () => {
    writeFileSync(p('stat.txt'), '12345')
    symlinkSync('stat.txt', p('stat-link'))
    expect(await fs.stat(p('stat.txt'))).toMatchObject({ isDir: false, size: 5, mtime: Math.floor(statSync(p('stat.txt')).mtimeMs / 1000) * 1000 })
    expect(await fs.stat(p('stat-link'))).toMatchObject({ isDir: false, isLink: true, size: 5 })
    expect(await fs.stat(root)).toMatchObject({ isDir: true })
    expect(await fs.stat('/')).toMatchObject({ isDir: true })
    await expect(fs.stat(p('missing'))).rejects.toThrow('No such file or directory')
  })

  it('writes and reads back any bytes, under any name', async () => {
    const all = Buffer.concat([Buffer.from(Array.from({ length: 256 }, (_, i) => i)), randomBytes(300_000), Buffer.from('\n\n')])
    for (const name of ['bytes.bin', 'with space', "quote's", 'two\nlines', '-dash', 'юникод', '$(touch pwned)`touch pwned`;x']) {
      await fs.writeFile(p(name), all)
      expect(readFileSync(p(name)).equals(all)).toBe(true)
      expect((await fs.readFile(p(name), all.length)).equals(all)).toBe(true)
    }
    expect(existsSync(p('pwned'))).toBe(false)
    await fs.writeFile(p('bytes.bin'), Buffer.alloc(0))
    expect(readFileSync(p('bytes.bin'))).toHaveLength(0)
    expect(await fs.readFile(p('bytes.bin'), 10)).toHaveLength(0)
  })

  it('refuses to read more than it was asked for, a folder, or what is not there', async () => {
    writeFileSync(p('big.txt'), Buffer.alloc(200_000, 0x61))
    await expect(fs.readFile(p('big.txt'), 100_000)).rejects.toThrow(/larger than/)
    await expect(fs.readFile(root, 10)).rejects.toThrow('This is a directory')
    await expect(fs.readFile(p('missing'), 10)).rejects.toThrow(/No such file/)
    await expect(fs.writeFile(root, Buffer.from('x'))).rejects.toThrow('This is a directory')
  })

  it('creates, renames and changes permissions without replacing anything', async () => {
    await fs.createFile(p('new.txt'))
    expect(readFileSync(p('new.txt'))).toHaveLength(0)
    writeFileSync(p('new.txt'), 'keep me')
    await expect(fs.createFile(p('new.txt'))).rejects.toThrow(/exists/i)
    expect(readFileSync(p('new.txt'), 'utf8')).toBe('keep me')

    await fs.mkdir(p('made'))
    expect(statSync(p('made')).isDirectory()).toBe(true)
    await expect(fs.mkdir(p('made'))).rejects.toThrow(/exists/i)

    await expect(fs.rename(p('new.txt'), p('made'))).rejects.toThrow('File exists')
    await fs.rename(p('new.txt'), p('made', "renamed 'file'"))
    expect(readFileSync(p('made', "renamed 'file'"), 'utf8')).toBe('keep me')
    expect(existsSync(p('new.txt'))).toBe(false)

    await fs.chmod(p('made', "renamed 'file'"), 0o600)
    expect(statSync(p('made', "renamed 'file'")).mode & 0o777).toBe(0o600)
    await expect(fs.chmod(p('missing'), 0o600)).rejects.toThrow(/No such file/)
  })

  it('deletes trees, and a link without what it points to', async () => {
    mkdirSync(p('tree', 'a', 'b'), { recursive: true })
    writeFileSync(p('tree', 'a', 'b', 'deep.txt'), 'x')
    writeFileSync(p('tree', '.hidden'), 'x')
    mkdirSync(p('target'))
    writeFileSync(p('target', 'precious.txt'), 'x')
    symlinkSync(p('target'), p('link-to-target'))

    await fs.remove(p('tree'))
    expect(existsSync(p('tree'))).toBe(false)
    await fs.remove(`${p('link-to-target')}/`)
    expect(() => lstatSync(p('link-to-target'))).toThrow()
    expect(readdirSync(p('target'))).toEqual(['precious.txt'])
    await fs.remove(p('target', 'precious.txt'))
    expect(readdirSync(p('target'))).toEqual([])
    expect(() => fs.remove('/')).toThrow(/Refusing/)
    expect(() => fs.remove('relative')).toThrow(/Refusing/)
  })

  it.skipIf(!notRoot)('passes on why the server said no', async () => {
    mkdirSync(p('locked'), { mode: 0o500 })
    await expect(fs.writeFile(p('locked', 'x'), Buffer.from('x'))).rejects.toThrow(/Permission denied/i)
    await expect(fs.mkdir(p('locked', 'd'))).rejects.toThrow(/Permission denied/i)
    writeFileSync(p('held'), 'x')
    mkdirSync(p('locked2'))
    writeFileSync(p('locked2', 'inside'), 'x')
    chmodSync(p('locked2'), 0o500)
    await expect(fs.remove(p('locked2'))).rejects.toThrow(/Permission denied/i)
    chmodSync(p('locked2'), 0o700)
    chmodSync(p('locked'), 0o700)
  })

  it('uploads and downloads files of some size, reporting progress', async () => {
    const data = randomBytes(6 * 1024 * 1024 + 123)
    const local = p('local-up.bin')
    writeFileSync(local, data)
    const up: number[] = []
    await fs.put(local, p('remote copy.bin'), (sent, total) => up.push(sent / total))
    expect(readFileSync(p('remote copy.bin')).equals(data)).toBe(true)
    expect(up.length).toBeGreaterThan(3)
    expect(up.at(-1)).toBe(1)

    const down: number[] = []
    await fs.get(p('remote copy.bin'), p('local-down.bin'), (got, total) => down.push(got / total))
    expect(readFileSync(p('local-down.bin')).equals(data)).toBe(true)
    expect(down.at(-1)).toBe(1)
    expect(down.every((x, i) => i === 0 || x >= down[i - 1])).toBe(true)

    writeFileSync(p('empty.bin'), '')
    await fs.put(p('empty.bin'), p('empty-remote.bin'), () => undefined)
    await fs.get(p('empty-remote.bin'), p('empty-back.bin'), () => undefined)
    expect(readFileSync(p('empty-back.bin'))).toHaveLength(0)
  })

  it('leaves no half file behind when a download fails', async () => {
    await expect(fs.get(p('missing.bin'), p('never.bin'), () => undefined)).rejects.toThrow(/No such file/)
    expect(existsSync(p('never.bin'))).toBe(false)
    await expect(fs.put(p('local-up.bin'), p('no-such-folder', 'x.bin'), () => undefined)).rejects.toThrow(/No such file|nonexistent|cannot create/i)
  })

  it('runs many requests at once without opening a session for each', async () => {
    writeFileSync(p('many.txt'), 'same')
    const results = await Promise.all(Array.from({ length: 12 }, () => fs.readFile(p('many.txt'), 100)))
    expect(results.every((b) => b.toString() === 'same')).toBe(true)
  })

  it('is not confused by a start-up file that prints', async () => {
    const noisy = new ShellFs(localShellClient(shell, { cwd: root, prelude: 'echo "Welcome to the server"; printf "R\\nXMT fake\\n"; echo oops >&2' }))
    try {
      expect(await noisy.works()).toBe(true)
      expect(await noisy.home()).toBe(root)
      const data = randomBytes(50_000)
      await noisy.writeFile(p('noisy.bin'), data)
      expect(readFileSync(p('noisy.bin')).equals(data)).toBe(true)
      expect((await noisy.readFile(p('noisy.bin'), data.length)).equals(data)).toBe(true)
      await noisy.get(p('noisy.bin'), p('noisy-down.bin'), () => undefined)
      expect(readFileSync(p('noisy-down.bin')).equals(data)).toBe(true)
      expect((await noisy.list(p('made'))).map((e) => e.name)).toEqual(["renamed 'file'"])
    } finally {
      noisy.end()
    }
  })

  it('stops answering once it is closed', async () => {
    const closed = new ShellFs(localShellClient(shell, { cwd: root }))
    closed.end()
    await expect(closed.home()).rejects.toThrow(/not connected/)
    expect(await closed.works()).toBe(false)
  })
})

describe('a server that is not a shell', () => {
  it('is recognised as such', async () => {
    // `cat` echoes the script back instead of running it.
    expect(await new ShellFs(localShellClient('/bin/cat')).works()).toBe(false)
  })
})

const { XMT_E2E_SSH_HOST: host, XMT_E2E_SSH_PORT: port, XMT_E2E_SSH_USER: username, XMT_E2E_SSH_KEY: key } = process.env

// Everything is checked through the connection itself, so the server may be any machine:
// GNU or BusyBox, with `stat` or without, with SFTP or without.
describe.skipIf(!host || !username || !key)('against a real SSH server (XMT_E2E_SSH_*)', () => {
  let client: Client
  let fs: ShellFs
  let dir: string
  let local: string
  const NAMES = ['plain.txt', 'with space', "it's", 'a -> b', '-dash', '.hidden', 'two\nlines', 'приказ.txt', '*', 'tab\there']

  beforeAll(async () => {
    client = await new Promise<Client>((resolve, reject) => {
      const c = new Client()
      c.on('ready', () => resolve(c)).on('error', reject)
      c.connect({ host, port: Number(port ?? 22), username, privateKey: readFileSync(key as string) })
    })
    fs = new ShellFs(client)
    dir = `${await fs.home()}/xmt-shellfs-${Date.now()}`
    await fs.mkdir(dir)
    local = mkdtempSync(join(tmpdir(), 'xmt-shellfs-real-'))
  }, 30_000)
  afterAll(async () => {
    await fs?.remove(dir).catch(() => undefined)
    fs?.end()
    client?.end()
    if (local) rmSync(local, { recursive: true, force: true })
  })

  it('runs scripts on the server', async () => {
    expect(await fs.works()).toBe(true)
    expect(dir.startsWith('/')).toBe(true)
  })

  it('lists exactly the names that are there, with their details', async () => {
    for (const name of NAMES) await fs.writeFile(`${dir}/${name}`, Buffer.from(name))
    await fs.mkdir(`${dir}/sub`)
    const before = Date.now()
    const entries = await fs.list(dir)
    expect(entries.map((e) => e.name).sort()).toEqual([...NAMES, 'sub'].sort())
    for (const entry of entries) {
      expect(entry.path).toBe(`${dir}/${entry.name}`)
      expect(entry.isDir).toBe(entry.name === 'sub')
      // A name `ls` cannot print on one line may come without details on a server that has no `stat`.
      if (entry.mode.includes('?')) expect(entry.name).toMatch(/[\n\t]|[^\x20-\x7e]/)
      else {
        if (!entry.isDir) expect(entry.size).toBe(Buffer.byteLength(entry.name))
        expect(Math.abs(entry.mtime - before)).toBeLessThan(26 * 3600 * 1000)
        expect(entry.mode).toMatch(/^[d-][rwx-]{9}$/)
      }
    }
    const plain = entries.find((e) => e.name === 'plain.txt')
    expect(plain).toMatchObject({ size: 9, isLink: false })
    expect(plain?.mode).toMatch(/^-rw/)
  }, 30_000)

  it('reads back what it wrote, byte for byte', async () => {
    const data = Buffer.concat([Buffer.from(Array.from({ length: 256 }, (_, i) => i)), randomBytes(200_000)])
    await fs.writeFile(`${dir}/bytes.bin`, data)
    expect((await fs.readFile(`${dir}/bytes.bin`, data.length)).equals(data)).toBe(true)
    expect((await fs.stat(`${dir}/bytes.bin`)).size).toBe(data.length)
    await expect(fs.readFile(`${dir}/bytes.bin`, 1000)).rejects.toThrow(/larger than/)
    for (const name of NAMES) expect((await fs.readFile(`${dir}/${name}`, 100)).toString()).toBe(name)
  }, 30_000)

  it('uploads and downloads a file of some megabytes', async () => {
    const data = randomBytes(4 * 1024 * 1024 + 7)
    writeFileSync(join(local, 'up.bin'), data)
    await fs.put(join(local, 'up.bin'), `${dir}/up loaded.bin`, () => undefined)
    await fs.get(`${dir}/up loaded.bin`, join(local, 'down.bin'), () => undefined)
    expect(readFileSync(join(local, 'down.bin')).equals(data)).toBe(true)
  }, 60_000)

  it('creates, renames, changes and deletes', async () => {
    await fs.createFile(`${dir}/new`)
    await expect(fs.createFile(`${dir}/new`)).rejects.toThrow(/exists/i)
    await expect(fs.rename(`${dir}/new`, `${dir}/plain.txt`)).rejects.toThrow('File exists')
    await fs.rename(`${dir}/new`, `${dir}/sub/moved`)
    await fs.chmod(`${dir}/sub/moved`, 0o600)
    const [moved] = await fs.list(`${dir}/sub`)
    expect(moved.name).toBe('moved')
    if (!moved.mode.includes('?')) expect(moved.mode).toBe('-rw-------')
    expect(await fs.stat(`${dir}/sub`)).toMatchObject({ isDir: true })
    await fs.remove(`${dir}/sub`)
    await expect(fs.stat(`${dir}/sub`)).rejects.toThrow('No such file or directory')
    await expect(fs.list(`${dir}/sub`)).rejects.toThrow('No such file or directory')
    await expect(fs.readFile(`${dir}/gone`, 10)).rejects.toThrow(/No such file/)
  }, 30_000)
})
