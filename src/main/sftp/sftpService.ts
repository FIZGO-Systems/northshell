import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readdir, stat } from 'node:fs/promises'
import { basename, extname, join, posix, resolve, sep } from 'node:path'
import type { Client, SFTPWrapper } from 'ssh2'
import type { FileAccessState, RemoteFile, SearchResult, SftpEntry, TransferDirection, TransferInfo } from '@shared/types'
import { readRemoteFile, searchRemote, writeRemoteFile } from './fileOps'
import { forceRemove } from './forceRemove'
import { compressRemote, type ArchiveRun } from './remoteArchive'
import { safeName, SftpFs, type RemoteFs, type RemoteStat } from './remoteFs'
import { ShellFs } from './shellFs'

const PROGRESS_THROTTLE_MS = 150
const MAX_DOWNLOAD_DEPTH = 32

function uniqueLocalPath(dir: string, name: string): string {
  let candidate = join(dir, name)
  const ext = extname(name)
  const stem = ext ? name.slice(0, -ext.length) : name
  for (let i = 1; existsSync(candidate); i++) candidate = join(dir, `${stem} (${i})${ext}`)
  return candidate
}

function call<T>(fn: (cb: (err: Error | null | undefined, value: T) => void) => void): Promise<T> {
  return new Promise((res, rej) => fn((err, value) => (err ? rej(err) : res(value))))
}

interface Job {
  info: TransferInfo
  run(progress: (transferred: number, total: number) => void): Promise<void>
}

/** SFTP did not open, but shell commands would do; the user decides whether to use them. */
class ShellOffered extends Error {}

export class SftpService {
  private sessions = new Map<string, Promise<RemoteFs>>()
  private queues = new Map<string, Promise<void>>()
  /** Tabs whose user agreed to shell commands in place of SFTP. */
  private bypass = new Set<string>()
  private archives = new Map<string, ArchiveRun>()

  constructor(
    private readonly clientFor: (tabId: string) => Client | undefined,
    private readonly emitTransfer: (info: TransferInfo) => void
  ) {}

  /**
   * SFTP where the server has it. Where it does not — the subsystem is switched off or missing,
   * as on many routers, or a start-up file prints into it — the same files can be reached with
   * shell commands over the connection, once the user has agreed to that for the tab.
   */
  private async open(tabId: string, client: Client): Promise<RemoteFs> {
    try {
      const sftp = new SftpFs(await call<SFTPWrapper>((cb) => client.sftp(cb)))
      sftp.onClose(() => this.sessions.delete(tabId))
      return sftp
    } catch (err) {
      const shell = new ShellFs(client)
      if (!(await shell.works())) {
        shell.end()
        throw err
      }
      if (this.bypass.has(tabId)) return shell
      shell.end()
      throw new ShellOffered(err instanceof Error ? err.message : String(err))
    }
  }

  private fs(tabId: string): Promise<RemoteFs> {
    const cached = this.sessions.get(tabId)
    if (cached) return cached
    const client = this.clientFor(tabId)
    if (!client) return Promise.reject(new Error('SSH session is not connected'))
    const pending = this.open(tabId, client)
    pending.catch(() => this.sessions.delete(tabId))
    this.sessions.set(tabId, pending)
    return pending
  }

  dispose(tabId: string): void {
    void this.sessions.get(tabId)?.then((fs) => fs.end()).catch(() => undefined)
    this.sessions.delete(tabId)
    this.queues.delete(tabId)
    this.bypass.delete(tabId)
  }

  /** Finds out how the files of this tab can be reached, opening the access when it is not open yet. */
  async access(tabId: string): Promise<FileAccessState> {
    try {
      return (await this.fs(tabId)).kind
    } catch (err) {
      if (err instanceof ShellOffered) return 'shell-offered'
      throw err
    }
  }

  /** The user's yes to shell commands in place of SFTP, for this tab. */
  async useShell(tabId: string): Promise<FileAccessState> {
    this.bypass.add(tabId)
    // Forget the attempt that ended in the offer, so the next one may take it up.
    const current = this.sessions.get(tabId)
    if (current && !(await current.then(() => true, () => false)) && this.sessions.get(tabId) === current) this.sessions.delete(tabId)
    return this.access(tabId)
  }

  async home(tabId: string): Promise<string> {
    return (await this.fs(tabId)).home()
  }

  async list(tabId: string, dir: string): Promise<SftpEntry[]> {
    const entries = await (await this.fs(tabId)).list(dir)
    return entries.sort((a, b) => (a.isDir === b.isDir ? a.name.localeCompare(b.name) : a.isDir ? -1 : 1))
  }

  async readFile(tabId: string, path: string): Promise<RemoteFile> {
    return readRemoteFile(await this.fs(tabId), path)
  }

  async writeFile(tabId: string, path: string, content: string, encoding: RemoteFile['encoding'], expectedMtime: number | null): Promise<number> {
    return writeRemoteFile(await this.fs(tabId), path, content, encoding, expectedMtime)
  }

  async createFile(tabId: string, path: string): Promise<void> {
    return (await this.fs(tabId)).createFile(path)
  }

  async chmod(tabId: string, path: string, mode: number): Promise<void> {
    return (await this.fs(tabId)).chmod(path, mode)
  }

  search(tabId: string, dir: string, query: string): Promise<SearchResult> {
    const client = this.clientFor(tabId)
    if (!client) return Promise.reject(new Error('SSH session is not connected'))
    return searchRemote(client, dir, query)
  }

  /**
   * Packs files and folders of `dir` into `dir/archive` (tar.gz) on the server. It does not wait
   * in the transfer queue: the server does the work. Progress and the result are reported like a
   * transfer's; `cancelArchive` with the transfer's id stops it.
   */
  compress(tabId: string, dir: string, names: readonly string[], archive: string): void {
    const client = this.clientFor(tabId)
    if (!client) throw new Error('SSH session is not connected')
    let info: TransferInfo = { ...this.newInfo(tabId, 'archive', archive, '', posix.join(dir, archive), 0), state: 'running' }
    const emit = (patch: Partial<TransferInfo>): void => {
      info = { ...info, ...patch }
      this.emitTransfer(info)
    }
    const run = compressRemote(client, dir, names, archive, (bytes) => emit({ transferred: bytes }))
    this.archives.set(info.id, run)
    emit({})
    run.done
      .then((outcome) =>
        outcome.state === 'done'
          ? emit({ state: 'done', total: outcome.size, transferred: outcome.size, warned: outcome.warned, finishedAt: Date.now() })
          : emit({ state: 'cancelled', finishedAt: Date.now() })
      )
      .catch((err: unknown) => emit({ state: 'error', error: err instanceof Error ? err.message : String(err), finishedAt: Date.now() }))
      .finally(() => this.archives.delete(info.id))
  }

  cancelArchive(id: string): void {
    this.archives.get(id)?.cancel()
  }

  async mkdir(tabId: string, path: string): Promise<void> {
    return (await this.fs(tabId)).mkdir(path)
  }

  async rename(tabId: string, from: string, to: string): Promise<void> {
    return (await this.fs(tabId)).rename(from, to)
  }

  /** Deletes a file or a directory tree. A symlink is removed itself and is never followed. */
  async remove(tabId: string, path: string): Promise<void> {
    return (await this.fs(tabId)).remove(path)
  }

  /** A shell on the connection of this tab, to use beside SFTP; the caller ends it. */
  private async shellBeside(tabId: string): Promise<ShellFs | null> {
    const client = this.clientFor(tabId)
    if (!client) throw new Error('SSH session is not connected')
    const shell = new ShellFs(client)
    if (await shell.works()) return shell
    shell.end()
    return null
  }

  /** Whether `forceRemove` has something to offer here: files over SFTP, and a shell to run `rm` in. */
  async canForceRemove(tabId: string): Promise<boolean> {
    if ((await this.fs(tabId)).kind !== 'sftp') return false
    const shell = await this.shellBeside(tabId)
    shell?.end()
    return shell !== null
  }

  /**
   * Deletes with one `rm -rf` on the server, where SFTP sends a request per file — the
   * difference between seconds and minutes for a folder like node_modules. Unlike `remove` it
   * does not stop at the first file it cannot delete.
   */
  async forceRemove(tabId: string, path: string): Promise<void> {
    const fs = await this.fs(tabId)
    // Over shell commands every delete is `rm -rf` already.
    if (!(fs instanceof SftpFs)) return fs.remove(path)
    const shell = await this.shellBeside(tabId)
    if (!shell) throw new Error('This server does not run shell commands')
    try {
      await forceRemove(fs, shell, path)
    } finally {
      shell.end()
    }
  }

  private enqueue(tabId: string, job: Job): void {
    this.emitTransfer(job.info)
    let last = 0
    const progress = (transferred: number, total: number): void => {
      const now = Date.now()
      if (now - last < PROGRESS_THROTTLE_MS) return
      last = now
      job.info = { ...job.info, transferred, total, state: 'running' }
      this.emitTransfer(job.info)
    }
    const prev = this.queues.get(tabId) ?? Promise.resolve()
    const next = prev.then(async () => {
      job.info = { ...job.info, state: 'running', startedAt: Date.now() }
      this.emitTransfer(job.info)
      try {
        await job.run(progress)
        job.info = { ...job.info, state: 'done', transferred: job.info.total, finishedAt: Date.now() }
      } catch (err) {
        job.info = { ...job.info, state: 'error', error: err instanceof Error ? err.message : String(err), finishedAt: Date.now() }
      }
      this.emitTransfer(job.info)
    })
    this.queues.set(tabId, next)
  }

  private newInfo(tabId: string, direction: TransferDirection, name: string, localPath: string, remotePath: string, total: number): TransferInfo {
    return { id: randomUUID(), tabId, direction, name, localPath, remotePath, total, transferred: 0, state: 'queued', startedAt: Date.now() }
  }

  async upload(tabId: string, remoteDir: string, localPaths: string[]): Promise<void> {
    for (const local of localPaths) {
      const st = await stat(local)
      const remote = posix.join(remoteDir, basename(local))
      if (st.isDirectory()) {
        await this.mkdir(tabId, remote).catch(() => undefined)
        const children = await readdir(local)
        await this.upload(tabId, remote, children.map((c) => join(local, c)))
      } else if (st.isFile()) {
        const info = this.newInfo(tabId, 'upload', basename(local), local, remote, st.size)
        this.enqueue(tabId, {
          info,
          run: async (progress) => {
            await (await this.fs(tabId)).put(local, remote, progress)
          }
        })
      }
    }
  }

  /**
   * Downloads files and directory trees. Explicitly selected symlinks are followed once;
   * links found while recursing are skipped to avoid cycles such as `loop -> ..`.
   */
  async download(tabId: string, remotePaths: string[], localDir: string): Promise<void> {
    const fs = await this.fs(tabId)
    for (const remote of remotePaths) await this.fetch(tabId, fs, remote, await fs.stat(remote), localDir, 0)
  }

  private async fetch(tabId: string, fs: RemoteFs, remote: string, st: Pick<RemoteStat, 'isDir' | 'size'>, localDir: string, depth: number): Promise<void> {
    const name = posix.basename(remote)
    if (depth > MAX_DOWNLOAD_DEPTH || !safeName(name)) return
    const root = resolve(localDir)
    const prefix = root.endsWith(sep) ? root : root + sep
    const local = uniqueLocalPath(root, name)
    if (!resolve(local).startsWith(prefix)) return
    if (st.isDir) {
      await mkdir(local, { recursive: true })
      // The listing already says what each entry is, so the tree costs one request per folder.
      for (const child of await fs.list(remote)) {
        if (!child.isLink) await this.fetch(tabId, fs, child.path, child, local, depth + 1)
      }
      return
    }
    const info = this.newInfo(tabId, 'download', name, local, remote, st.size)
    this.enqueue(tabId, {
      info,
      run: async (progress) => (await this.fs(tabId)).get(remote, local, progress)
    })
  }
}
