import type { Client } from 'ssh2'
import { isPlainFileName, MAX_ARCHIVE_ITEMS } from '@shared/archiveName'
import { shellQuote } from './remoteSearch'

const MAX_STDERR = 4096

/**
 * Builds a POSIX sh script (fed via stdin to `sh -s`, so the login shell never parses it) that
 * packs `names` — files and folders of `dir` — into `dir/archive` with the server's own tar.
 *
 * The archive is written under a temporary name and renamed once tar has finished, so a
 * half-written file never has the final name; an existing file is never replaced. The script
 * reports on stdout, one line each:
 *   `P <pid>`    its process id — sending it TERM cancels the run and removes the temporary file
 *   `S <bytes>`  size of the archive so far, about once a second
 *   `D <0|1> <bytes>`  done; 1 means tar finished with warnings (a file changed while it was read)
 *   `E cd|exists|notar`, `F <code>`, `C`  could not start, tar failed, cancelled
 * The size lines also notice a lost connection: when they can no longer be written, the run stops.
 */
export function buildTarScript(dir: string, names: readonly string[], archive: string): string {
  if (!dir.startsWith('/')) throw new Error('The folder must be an absolute path')
  if (/[\0-\x1f\x7f]/.test(dir)) throw new Error('The folder path has control characters')
  if (names.length === 0) throw new Error('Nothing to compress')
  if (names.length > MAX_ARCHIVE_ITEMS) throw new Error(`Too many items: ${MAX_ARCHIVE_ITEMS} at most`)
  for (const name of [...names, archive]) {
    if (!isPlainFileName(name)) throw new Error(`Not a usable file name: ${JSON.stringify(name).slice(0, 80)}`)
  }
  if (names.includes(archive)) throw new Error('The archive cannot have the name of an item it packs')
  return [
    'export LC_ALL=C',
    `cd -- ${shellQuote(dir)} 2>/dev/null || { echo 'E cd'; exit 0; }`,
    `OUT=${shellQuote(`./${archive}`)}`,
    'TMP=./.tar.gz.$$.part',
    `if [ -e "$OUT" ] || [ -L "$OUT" ]; then echo 'E exists'; exit 0; fi`,
    `command -v tar >/dev/null 2>&1 || { echo 'E notar'; exit 0; }`,
    'TAR=',
    'REP=',
    `trap 'kill "$TAR" "$REP" 2>/dev/null; wait "$TAR" 2>/dev/null; rm -f "$TMP"; echo C 2>/dev/null; exit 0' HUP INT TERM`,
    'echo "P $$"',
    `tar -czf "$TMP" -- ${names.map(shellQuote).join(' ')} &`,
    'TAR=$!',
    // $$ is still the script's own id inside the subshell.
    `( trap '' PIPE; while sleep 1 >/dev/null 2>&1; do echo "S $(wc -c 2>/dev/null < "$TMP")" 2>/dev/null || { kill -TERM $$; exit 0; }; done ) &`,
    'REP=$!',
    'wait "$TAR"',
    'CODE=$?',
    'kill "$REP" 2>/dev/null',
    // GNU tar ends with 1 when a file changed while it was read: the archive is complete all the same.
    `if [ "$CODE" -eq 0 ] || { [ "$CODE" -eq 1 ] && tar --version 2>/dev/null | grep -q 'GNU tar'; }; then`,
    '  if mv -f "$TMP" "$OUT" 2>/dev/null; then echo "D $CODE $(wc -c < "$OUT")"; else rm -f "$TMP"; echo "F mv"; fi',
    'else',
    '  rm -f "$TMP"',
    '  echo "F $CODE"',
    'fi',
    ''
  ].join('\n')
}

export type ArchiveOutcome = { state: 'done'; size: number; warned: boolean } | { state: 'cancelled' }

export interface ArchiveRun {
  /** Rejects with a message for the user when the archive could not be made. */
  done: Promise<ArchiveOutcome>
  /** Stops tar on the server and removes what it has written so far. */
  cancel(): void
}

function failure(line: string, archive: string, stderr: string): Error {
  if (line === 'E cd') return new Error('The folder cannot be opened')
  if (line === 'E exists') return new Error(`“${archive}” already exists in this folder`)
  if (line === 'E notar') return new Error('tar is not installed on the server')
  if (line === 'F mv') return new Error('The archive could not be saved in this folder')
  const said = stderr
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
  // tar ends with a line that only says it failed; the reason is the one before it.
  const reason = said.filter((l) => !/exiting with failure status|error exit delayed/i.test(l)).at(-1) ?? said.at(-1)
  return new Error(reason ? reason.slice(0, 300) : `tar failed (${line})`)
}

/** Packs files and folders of `dir` into `dir/archive` on the server. `onProgress` gets the archive's size so far. */
export function compressRemote(
  client: Client,
  dir: string,
  names: readonly string[],
  archive: string,
  onProgress: (bytes: number) => void
): ArchiveRun {
  const script = buildTarScript(dir, names, archive)
  let pid: string | null = null
  let cancelRequested = false
  let settled = false

  const sendCancel = (): void => {
    if (!pid || settled) return
    client.exec('sh -s', (err, channel) => {
      if (err) return
      channel.on('data', () => undefined)
      channel.stderr.on('data', () => undefined)
      channel.end(`kill -TERM ${pid} 2>/dev/null\n`)
    })
  }

  const done = new Promise<ArchiveOutcome>((resolve, reject) => {
    client.exec('sh -s', (err, channel) => {
      if (err) return reject(err)
      let pending = ''
      let stderr = ''
      const finish = (outcome: ArchiveOutcome | Error): void => {
        if (settled) return
        settled = true
        if (outcome instanceof Error) reject(outcome)
        else resolve(outcome)
        channel.close()
      }
      const onLine = (line: string): void => {
        const size = /^S\s+(\d+)$/.exec(line)
        const finished = /^D ([01])\s+(\d+)$/.exec(line)
        const started = /^P (\d+)$/.exec(line)
        if (size) onProgress(Number(size[1]))
        else if (started) {
          pid = started[1]
          if (cancelRequested) sendCancel()
        } else if (finished) finish({ state: 'done', size: Number(finished[2]), warned: finished[1] === '1' })
        else if (line === 'C') finish({ state: 'cancelled' })
        else if (/^[EF] /.test(line)) finish(failure(line, archive, stderr))
      }
      channel.on('data', (chunk: Buffer) => {
        pending += chunk.toString('utf8')
        const lines = pending.split('\n')
        pending = lines.pop() ?? ''
        lines.forEach(onLine)
        if (pending.length > 256) pending = ''
      })
      channel.stderr.on('data', (chunk: Buffer) => {
        if (stderr.length < MAX_STDERR) stderr += chunk.toString('utf8').slice(0, MAX_STDERR - stderr.length)
      })
      channel.on('close', () => {
        if (cancelRequested) finish({ state: 'cancelled' })
        else finish(new Error(stderr.trim().split('\n').at(-1)?.slice(0, 300) || 'The connection was closed before the archive was ready'))
      })
      channel.end(script)
    })
  })

  return {
    done,
    cancel: () => {
      cancelRequested = true
      sendCancel()
    }
  }
}
