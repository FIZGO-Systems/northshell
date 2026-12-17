import { posix } from 'node:path'
import type { FileEntryWithStats, SFTPWrapper, Stats } from 'ssh2'
import type { FileAccess, SftpEntry } from '@shared/types'
import { modeString } from './shellList'

const S_IFMT = 0o170000
const S_IFDIR = 0o040000
const S_IFLNK = 0o120000

export interface RemoteStat {
  isDir: boolean
  isLink: boolean
  size: number
  /** Milliseconds. */
  mtime: number
}

export type Progress = (transferred: number, total: number) => void

/**
 * The files of a server, however they are reached: over SFTP, or — where the server has none —
 * with shell commands over the same SSH connection.
 */
export interface RemoteFs {
  readonly kind: FileAccess
  /** The directory a new session starts in. */
  home(): Promise<string>
  /** A link counts as a directory, and has the size, of what it points to. */
  list(dir: string): Promise<SftpEntry[]>
  /** Follows links. */
  stat(path: string): Promise<RemoteStat>
  /** Refuses to read more than `limit` bytes. */
  readFile(path: string, limit: number): Promise<Buffer>
  writeFile(path: string, data: Buffer): Promise<void>
  /** Fails when the file is there already. */
  createFile(path: string): Promise<void>
  chmod(path: string, mode: number): Promise<void>
  mkdir(path: string): Promise<void>
  rename(from: string, to: string): Promise<void>
  /** A file, or a directory with all in it. A link is removed itself and never followed. */
  remove(path: string): Promise<void>
  put(local: string, remote: string, progress: Progress): Promise<void>
  get(remote: string, local: string, progress: Progress): Promise<void>
  end(): void
}

/** Rejects server-supplied names that could escape the target directory. */
export function safeName(name: string): boolean {
  return name !== '.' && name !== '..' && name.length > 0 && !/[/\\\0]/.test(name)
}

export function tooLarge(limit: number): Error {
  return new Error(`File is larger than ${limit / 1024 / 1024} MB — download it instead`)
}

function call<T>(fn: (cb: (err: Error | null | undefined, value: T) => void) => void): Promise<T> {
  return new Promise((res, rej) => fn((err, value) => (err ? rej(err) : res(value))))
}

export class SftpFs implements RemoteFs {
  readonly kind = 'sftp'

  constructor(private readonly sftp: SFTPWrapper) {}

  home(): Promise<string> {
    return call<string>((cb) => this.sftp.realpath('.', cb))
  }

  async list(dir: string): Promise<SftpEntry[]> {
    const items = await call<FileEntryWithStats[]>((cb) => this.sftp.readdir(dir, cb))
    return Promise.all(
      items
        .filter((it) => safeName(it.filename))
        .map(async (it): Promise<SftpEntry> => {
          const path = posix.join(dir, it.filename)
          const mode = it.attrs.mode ?? 0
          const isLink = (mode & S_IFMT) === S_IFLNK
          let isDir = (mode & S_IFMT) === S_IFDIR
          let size = it.attrs.size ?? 0
          if (isLink) {
            const target = await call<Stats>((cb) => this.sftp.stat(path, cb)).catch(() => null)
            if (target) {
              isDir = target.isDirectory()
              size = target.size
            }
          }
          return { name: it.filename, path, isDir, isLink, size, mtime: (it.attrs.mtime ?? 0) * 1000, mode: modeString(mode) }
        })
    )
  }

  async stat(path: string): Promise<RemoteStat> {
    const st = await call<Stats>((cb) => this.sftp.stat(path, cb))
    return { isDir: st.isDirectory(), isLink: false, size: st.size, mtime: st.mtime * 1000 }
  }

  /** The file itself, where `stat` would describe what a link points to. */
  async lstat(path: string): Promise<RemoteStat> {
    const st = await call<Stats>((cb) => this.sftp.lstat(path, cb))
    return { isDir: st.isDirectory(), isLink: st.isSymbolicLink(), size: st.size, mtime: st.mtime * 1000 }
  }

  readFile(path: string): Promise<Buffer> {
    return call<Buffer>((cb) => this.sftp.readFile(path, cb))
  }

  writeFile(path: string, data: Buffer): Promise<void> {
    return call<void>((cb) => this.sftp.writeFile(path, data, cb))
  }

  async createFile(path: string): Promise<void> {
    const handle = await call<Buffer>((cb) => this.sftp.open(path, 'wx', cb))
    await call<void>((cb) => this.sftp.close(handle, cb))
  }

  chmod(path: string, mode: number): Promise<void> {
    return call<void>((cb) => this.sftp.chmod(path, mode, cb))
  }

  mkdir(path: string): Promise<void> {
    return call<void>((cb) => this.sftp.mkdir(path, cb))
  }

  rename(from: string, to: string): Promise<void> {
    return call<void>((cb) => this.sftp.rename(from, to, cb))
  }

  /** Uses lstat, so deleting a link to a directory never wipes the target's contents. */
  async remove(path: string): Promise<void> {
    const st = await call<Stats>((cb) => this.sftp.lstat(path, cb))
    if (!st.isDirectory()) return call<void>((cb) => this.sftp.unlink(path, cb))
    const items = await call<FileEntryWithStats[]>((cb) => this.sftp.readdir(path, cb))
    for (const it of items.filter((x) => safeName(x.filename))) {
      const child = posix.join(path, it.filename)
      if (((it.attrs.mode ?? 0) & S_IFMT) === S_IFDIR) await this.remove(child)
      else await call<void>((cb) => this.sftp.unlink(child, cb))
    }
    await call<void>((cb) => this.sftp.rmdir(path, cb))
  }

  put(local: string, remote: string, progress: Progress): Promise<void> {
    return call<void>((cb) => this.sftp.fastPut(local, remote, { step: (t, _n, total) => progress(t, total) }, cb))
  }

  get(remote: string, local: string, progress: Progress): Promise<void> {
    return call<void>((cb) => this.sftp.fastGet(remote, local, { step: (t, _n, total) => progress(t, total) }, cb))
  }

  onClose(fn: () => void): void {
    this.sftp.on('close', fn)
  }

  end(): void {
    this.sftp.end()
  }
}
