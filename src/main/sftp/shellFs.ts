import { randomBytes } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { rm, stat as localStat } from 'node:fs/promises'
import { posix } from 'node:path'
import type { Readable, Writable } from 'node:stream'
import type { Client, ClientChannel } from 'ssh2'
import type { SftpEntry } from '@shared/types'
import { safeName, tooLarge, type Progress, type RemoteFs, type RemoteStat } from './remoteFs'
import { buildListScript, parseListOutput, POSIX_MODE, quotePath, type ShellEntry } from './shellList'

/**
 * Files through shell commands, for servers without SFTP: a listing made by the shell with
 * `stat` or `ls` for the details (see shellList), `cat` in both directions for the contents,
 * and `mkdir`, `mv`, `rm`, `chmod` for the rest — what MobaXterm calls its SCP browser.
 *
 * Every command is a script fed to `sh -s`, so the login shell — fish, csh, anything — never
 * has to parse it. A script first prints a mark made for this one run; all before it is thrown
 * away. Start-up files that print something (the usual reason SFTP itself breaks) so cannot
 * end up in a listing or at the top of a downloaded file.
 */

/** A server allows only so many sessions per connection (OpenSSH: 10), and the terminal, monitor and search need theirs. */
const MAX_PARALLEL = 3

const MESSAGES = { noent: 'No such file or directory', notdir: 'Not a directory', perm: 'Permission denied' } as const

interface RunOptions {
  /** Sent to the script once it says it is ready for it (see `READY`). */
  input?: Buffer | Readable
  /** Called as a stream given as `input` is read. */
  onSent?(count: number): void
  /** Takes what the script prints after its mark, instead of it being collected; a slow sink slows the server down. */
  sink?: Writable
  onBytes?(count: number): void
  /** Collected output beyond this ends the command. */
  limit?: number
}

interface RunResult {
  code: number | null
  out: Buffer
  err: string
  /** The output went over `limit`. */
  overflow: boolean
}

/** Printed by a script that wants input, after everything that could fail before reading it. */
const READY = 'R\n'

/**
 * What a failed command said: its first complaint — later ones tend to follow from it — without
 * the shell's own prefix (`sh: 3: `, `-sh: line 2: `).
 */
export function shellError(err: string, fallback: string): Error {
  const first = err
    .split('\n')
    .map((line) => line.trim())
    .find(Boolean)
  const last = first?.replace(/^-?(?:[\w./-]*sh|bash|dash|ash|zsh|ksh)(?:\[\d+\])?: (?:line )?(?:\d+: )?/, '')
  return new Error(last || fallback)
}

function token(): string {
  return `XMT${randomBytes(8).toString('hex')}`
}

export class ShellFs implements RemoteFs {
  readonly kind = 'shell'
  private running = 0
  private waiting: (() => void)[] = []
  private channels = new Set<ClientChannel>()
  private ended = false

  constructor(private readonly client: Client) {}

  /** True when the server runs a script the way a POSIX shell does. */
  async works(): Promise<boolean> {
    try {
      const res = await this.run('printf OK')
      return res.code === 0 && res.out.toString() === 'OK'
    } catch {
      return false
    }
  }

  private async slot(): Promise<void> {
    if (this.running < MAX_PARALLEL) {
      this.running++
      return
    }
    await new Promise<void>((resolve) => this.waiting.push(resolve))
  }

  private release(): void {
    const next = this.waiting.shift()
    if (next) next()
    else this.running--
  }

  /** Runs a script; resolves when its channel has closed. */
  private async run(body: string, options: RunOptions = {}): Promise<RunResult> {
    if (this.ended) throw new Error('SSH session is not connected')
    await this.slot()
    try {
      return await this.exec(body, options)
    } finally {
      this.release()
    }
  }

  private exec(body: string, { input, onSent, sink, onBytes, limit }: RunOptions): Promise<RunResult> {
    const mark = token()
    // Inside braces the shell reads the whole script before it runs any of it, so by the time
    // a command reads standard input, nothing of the script is left there.
    const script = `{\n${POSIX_MODE}\nprintf '%s\\n' ${mark}\nprintf '%s\\n' ${mark} >&2\n${body}\n}\n`
    const marker = Buffer.from(`${mark}\n`)
    return new Promise((resolve, reject) => {
      this.client.exec('sh -s', (error, channel) => {
        if (error) return reject(error)
        this.channels.add(channel)
        let head: Buffer | null = Buffer.alloc(0)
        const chunks: Buffer[] = []
        let size = 0
        let err = ''
        let overflow = false
        let ready: Buffer | null = input ? Buffer.alloc(0) : null
        let failure: Error | null = null

        const send = (): void => {
          if (!input) return
          if (Buffer.isBuffer(input)) channel.end(input)
          else {
            input.on('error', (e) => {
              failure = e
              channel.close()
            })
            // Listening starts the stream, so it must not happen before there is somewhere for the data to go.
            if (onSent) input.on('data', (chunk: Buffer) => onSent(chunk.length))
            input.pipe(channel)
          }
        }
        const deliver = (chunk: Buffer): void => {
          if (chunk.length === 0) return
          // A script that takes input says `R` first; that line is not part of its output.
          if (ready) {
            ready = Buffer.concat([ready, chunk])
            if (ready.length < READY.length) return
            const rest = ready.subarray(READY.length)
            const ok = ready.subarray(0, READY.length).toString() === READY
            ready = null
            if (!ok) {
              failure = new Error('The server did not answer the way a POSIX shell does')
              channel.close()
              return
            }
            send()
            return deliver(rest)
          }
          if (sink) {
            onBytes?.(chunk.length)
            if (!sink.write(chunk)) {
              channel.pause()
              sink.once('drain', () => channel.resume())
            }
            return
          }
          size += chunk.length
          if (limit !== undefined && size > limit) {
            overflow = true
            channel.close()
            return
          }
          chunks.push(chunk)
        }
        channel.on('data', (chunk: Buffer) => {
          if (!head) return deliver(chunk)
          head = Buffer.concat([head, chunk])
          const at = head.indexOf(marker)
          if (at < 0) {
            // Keep only what could still be the start of the mark.
            if (head.length > marker.length) head = head.subarray(head.length - marker.length)
            return
          }
          const rest = head.subarray(at + marker.length)
          head = null
          deliver(rest)
        })
        channel.stderr.on('data', (chunk: Buffer) => {
          if (err.length < 8192) err += chunk.toString('utf8')
        })
        channel.on('error', (e: Error) => {
          failure ??= e
        })
        // The channel can close while output still waits behind a slow sink, so the command is
        // over only when the channel has closed and all it printed has been handed on.
        let closed = false
        let code: number | null = null
        let drained = false
        const finish = (): void => {
          if (!closed || !drained) return
          this.channels.delete(channel)
          if (!Buffer.isBuffer(input)) input?.unpipe(channel)
          if (failure) return reject(failure)
          // What came before the mark is not from the script: a start-up file, a banner.
          const at = err.indexOf(`${mark}\n`)
          resolve({ code: overflow ? null : code, out: Buffer.concat(chunks), err: at < 0 ? err : err.slice(at + mark.length + 1), overflow })
        }
        channel.on('end', () => {
          drained = true
          finish()
        })
        channel.on('close', (exit: number | null) => {
          closed = true
          code = exit ?? null
          // No `end` follows a channel that was cut off; nothing is left to wait for then.
          const settle = (): void => {
            if (drained) return
            if (channel.destroyed || channel.readableLength === 0) {
              drained = true
              finish()
            } else setTimeout(settle, 20)
          }
          settle()
          finish()
        })
        // The script goes first; input follows only after the script has asked for it.
        if (input) channel.write(script)
        else channel.end(script)
      })
    })
  }

  /** Runs a script that prints nothing of interest and must succeed. */
  private async must(body: string, fallback: string): Promise<void> {
    const res = await this.run(`LC_ALL=C; export LC_ALL\n${body}`)
    if (res.code !== 0) throw shellError(res.err, fallback)
  }

  async home(): Promise<string> {
    const res = await this.run('pwd -P 2>/dev/null || pwd')
    const dir = res.out.toString('utf8').replace(/\n$/, '')
    if (res.code !== 0 || !dir.startsWith('/')) throw shellError(res.err, 'Could not find the home directory')
    return dir
  }

  private async entries(dir: string, only?: string): Promise<ShellEntry[]> {
    const mark = token()
    const res = await this.run(buildListScript(dir, mark, only))
    if (res.code !== 0) throw shellError(res.err, 'Could not list the directory')
    const listing = parseListOutput(res.out.toString('utf8'), mark)
    if (typeof listing === 'string') throw new Error(MESSAGES[listing])
    return listing.entries
  }

  async list(dir: string): Promise<SftpEntry[]> {
    const entries = await this.entries(dir)
    return entries
      .filter((e) => safeName(e.name))
      .map((e) => ({ name: e.name, path: posix.join(dir, e.name), isDir: e.isDir, isLink: e.isLink, size: e.size, mtime: e.mtime, mode: e.mode }))
  }

  /** One file as a listing of its folder would show it; a link is described, not followed. */
  async entry(path: string): Promise<ShellEntry> {
    const clean = posix.normalize(path)
    const [dir, name] = clean === '/' ? ['/', '.'] : [posix.dirname(clean), posix.basename(clean)]
    const [entry] = await this.entries(dir, name)
    if (!entry) throw new Error(MESSAGES.noent)
    return entry
  }

  async stat(path: string): Promise<RemoteStat> {
    const entry = await this.entry(path)
    return { isDir: entry.isDir, isLink: entry.isLink, size: entry.size, mtime: entry.mtime }
  }

  async readFile(path: string, limit: number): Promise<Buffer> {
    const p = quotePath(path)
    const res = await this.run(`[ -d ${p} ] && { echo 'This is a directory' >&2; exit 1; }\nexec cat ${p}`, { limit })
    if (res.overflow) throw tooLarge(limit)
    if (res.code !== 0) throw shellError(res.err, 'Could not read the file')
    return res.out
  }

  /** `cat` into the file. It is opened before any data is sent, so a refusal comes back as an error, not as a broken pipe. */
  private async store(path: string, input: Buffer | Readable, onSent?: (count: number) => void): Promise<void> {
    const p = quotePath(path)
    const body = `LC_ALL=C; export LC_ALL
[ -d ${p} ] && { echo 'This is a directory' >&2; exit 1; }
exec 3> ${p} || exit 1
printf 'R\\n'
cat >&3
rc=$?
exec 3>&-
exit $rc`
    const res = await this.run(body, { input, onSent })
    if (res.code !== 0) throw shellError(res.err, 'Could not write the file')
  }

  writeFile(path: string, data: Buffer): Promise<void> {
    return this.store(path, data)
  }

  createFile(path: string): Promise<void> {
    const p = quotePath(path)
    // With `set -C` the shell refuses to write over a file that is there.
    return this.must(`{ [ -e ${p} ] || [ -L ${p} ]; } && { echo 'File exists' >&2; exit 1; }\nset -C\n: > ${p}`, 'Could not create the file')
  }

  chmod(path: string, mode: number): Promise<void> {
    return this.must(`chmod ${(mode & 0o7777).toString(8).padStart(4, '0')} ${quotePath(path)}`, 'Could not change the permissions')
  }

  mkdir(path: string): Promise<void> {
    return this.must(`mkdir ${quotePath(path)}`, 'Could not create the folder')
  }

  rename(from: string, to: string): Promise<void> {
    const target = quotePath(to)
    // `mv` would replace what is at the new name; SFTP refuses, and so does this.
    return this.must(`{ [ -e ${target} ] || [ -L ${target} ]; } && { echo 'File exists' >&2; exit 1; }\nmv ${quotePath(from)} ${target}`, 'Could not rename')
  }

  remove(path: string): Promise<void> {
    // Without a slash at the end `rm` removes a link itself and leaves what it points to.
    const clean = posix.normalize(path).replace(/\/+$/, '')
    if (!clean.startsWith('/') || clean === '') throw new Error('Refusing to delete this path')
    return this.must(`rm -rf ${quotePath(clean)}\n{ [ -e ${quotePath(clean)} ] || [ -L ${quotePath(clean)} ]; } && exit 1\nexit 0`, 'Could not delete')
  }

  async put(local: string, remote: string, progress: Progress): Promise<void> {
    const total = (await localStat(local)).size
    const stream = createReadStream(local)
    let sent = 0
    try {
      await this.store(remote, stream, (count) => {
        sent += count
        progress(sent, total)
      })
    } finally {
      stream.destroy()
    }
  }

  async get(remote: string, local: string, progress: Progress): Promise<void> {
    const total = (await this.stat(remote)).size
    const p = quotePath(remote)
    const file = createWriteStream(local)
    const opened = new Promise<void>((resolve, reject) => file.once('open', () => resolve()).once('error', reject))
    let received = 0
    let writeError: Error | null = null
    file.on('error', (e) => (writeError ??= e))
    try {
      await opened
      const res = await this.run(`[ -d ${p} ] && { echo 'This is a directory' >&2; exit 1; }\nexec cat ${p}`, {
        sink: file,
        onBytes: (count) => {
          received += count
          progress(received, Math.max(total, received))
        }
      })
      await new Promise<void>((resolve) => file.end(resolve))
      if (writeError) throw writeError
      if (res.code !== 0) throw shellError(res.err, 'Could not read the file')
    } catch (err) {
      file.destroy()
      await rm(local, { force: true }).catch(() => undefined)
      throw err
    }
  }

  end(): void {
    this.ended = true
    for (const channel of this.channels) channel.close()
    this.channels.clear()
  }
}
