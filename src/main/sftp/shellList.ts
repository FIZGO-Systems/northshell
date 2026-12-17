import { shellQuote } from './remoteSearch'

/**
 * Listing a directory with nothing but a POSIX shell — for servers that have no SFTP.
 *
 * The parts that must be right are done by the shell itself: it expands the names and tests
 * each one (`[ -d ]`, `[ -L ]`), and prints them NUL-terminated, so a name can hold spaces,
 * quotes, newlines or ` -> ` and still arrive as it is. Navigation needs no more than that.
 *
 * Sizes, dates and permissions are an extra, read from whatever the server has and joined to
 * the names afterwards: `stat` of GNU or BusyBox, `stat` of BSD and macOS, and where there is
 * no `stat` at all (many routers) plain `ls -l`. A name `ls` could not print as it is, or a line
 * that cannot be read, only costs that entry its size and date — never its place in the list.
 */

const S_IFMT = 0o170000
const S_IFDIR = 0o040000
const S_IFLNK = 0o120000

/** First line of every script: a zsh that was not started as `sh` is told to behave like one. */
export const POSIX_MODE = '[ -n "${ZSH_VERSION:-}" ] && emulate sh 2>/dev/null'

/**
 * Quotes a path for the shell. Not every tool on every server knows `--`, so a path that
 * starts with a dash is given a `./` instead: no argument can then be taken for an option.
 */
export function quotePath(path: string): string {
  if (path.includes('\0') || path.length === 0) throw new Error('Invalid path')
  return shellQuote(path.startsWith('-') ? `./${path}` : path)
}

/** Names handed to one `stat` call: far below any limit on the length of a command line. */
const CHUNK = 100

export type ListTool = 'gnu' | 'bsd' | 'ls'

export interface ShellEntry {
  name: string
  isDir: boolean
  isLink: boolean
  /** Of the file a link points to, when the server could tell. */
  size: number
  /** Milliseconds; 0 when unknown. */
  mtime: number
  /** How coarse `mtime` is: the real time lies less than this many milliseconds after it. */
  mtimeStep: number
  /** `drwxr-xr-x`; the nine permissions are `?` when unknown. */
  mode: string
  /** Size, date and permissions were found. */
  known: boolean
}

export type ListError = 'noent' | 'notdir' | 'perm'

export interface ShellListing {
  tool: ListTool
  entries: ShellEntry[]
}

export function modeString(mode: number): string {
  const type = (mode & S_IFMT) === S_IFDIR ? 'd' : (mode & S_IFMT) === S_IFLNK ? 'l' : '-'
  const bits = 'rwxrwxrwx'
  let out = type
  for (let i = 0; i < 9; i++) out += mode & (1 << (8 - i)) ? bits[i] : '-'
  return out
}

/**
 * The script. With `only`, it reports on that one name in `dir` instead of everything in it.
 * `token` starts every line `stat` prints, so a line that does not start with it can only be
 * the rest of a name with a line break in it.
 */
export function buildListScript(dir: string, token: string, only?: string): string {
  if (/\0/.test(dir + (only ?? ''))) throw new Error('Invalid characters in the path')
  if (!/^[A-Za-z0-9]+$/.test(token)) throw new Error('Invalid token')
  // Every name of the directory, hidden ones too; a pattern that matches nothing stays as it is and is skipped below.
  const names = only === undefined ? '* .[!.]* ..?*' : shellQuote(only)
  const ls = only === undefined ? 'ls -lan' : `ls -ldn`
  const lsWhat = only === undefined ? '' : ` ${shellQuote(`./${only}`)}`
  return `${POSIX_MODE}
LC_ALL=C; export LC_ALL
D=${quotePath(dir)}
cd "$D" 2>/dev/null || {
  if [ ! -e "$D" ] && [ ! -L "$D" ]; then printf 'E noent\\0'; elif [ ! -d "$D" ]; then printf 'E notdir\\0'; else printf 'E perm\\0'; fi
  exit 0
}
${only === undefined ? "[ -r . ] || { printf 'E perm\\0'; exit 0; }" : ''}
if stat -c %f . >/dev/null 2>&1; then M=gnu
elif stat -f %Xp . >/dev/null 2>&1; then M=bsd
else M=ls; fi
printf 'M %s %s\\0' "$M" "$(date +%z 2>/dev/null)"
for f in ${names}; do
  if [ -L "$f" ]; then if [ -d "$f" ]; then t=L; else t=l; fi
  elif [ -d "$f" ]; then t=d
  elif [ -e "$f" ]; then t=f
  else continue; fi
  printf '%s%s\\0' "$t" "$f"
done
printf '\\0'
own() {
  case $M in
    gnu) stat -c '${token} T %f %s %Y %n' "$@" ;;
    bsd) stat -f '${token} T %Xp %z %m %N' "$@" ;;
  esac 2>/dev/null
}
target() {
  case $M in
    gnu) stat -L -c '${token} F %f %s %Y %n' "$@" ;;
    bsd) stat -L -f '${token} F %Xp %z %m %N' "$@" ;;
  esac 2>/dev/null
}
if [ "$M" = ls ]; then
  ${ls} --full-time${lsWhat} 2>/dev/null || ${ls}${lsWhat} 2>/dev/null
  exit 0
fi
n=0; set --
for f in ${names}; do
  [ -e "$f" ] || [ -L "$f" ] || continue
  set -- "$@" "./$f"; n=$((n + 1))
  if [ "$n" -ge ${CHUNK} ]; then own "$@"; set --; n=0; fi
done
[ "$n" -gt 0 ] && own "$@"
n=0; set --
for f in ${names}; do
  [ -L "$f" ] || continue
  set -- "$@" "./$f"; n=$((n + 1))
  if [ "$n" -ge ${CHUNK} ]; then target "$@"; set --; n=0; fi
done
[ "$n" -gt 0 ] && target "$@"
exit 0
`
}

interface Meta {
  mode: string
  size: number
  mtime: number
  mtimeStep: number
}

const MONTHS: Record<string, number> = { Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5, Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11 }

/** `+0130` → 90 minutes; 0 for anything else. */
function zoneMinutes(zone: string): number {
  const m = /^([+-])(\d{2})(\d{2})$/.exec(zone.trim())
  return m ? (m[1] === '-' ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3])) : 0
}

/** The ten characters `ls` starts a line with, without the special bits this app does not show. */
function lsMode(text: string): string {
  const type = text[0] === 'd' ? 'd' : text[0] === 'l' ? 'l' : '-'
  const bits = text
    .slice(1, 10)
    .replace(/[st]/g, 'x')
    .replace(/[STlL]/g, '-')
  return type + bits
}

const LS_HEAD = /^([-bcdlpsDCMnP?][-rwxsStTlL]{9})[.+@]?\s+\d+\s+\S+\s+\S+\s+(?:(\d+)|\d+,\s*\d+)\s+/
const LS_FULL_TIME = /^(\d{4})-(\d{2})-(\d{2})\s+(\d{2}):(\d{2}):(\d{2})(?:[.,]\d+)?\s+([+-]\d{4})\s/
const LS_RECENT = /^([A-Z][a-z]{2})\s+(\d{1,2})\s+(\d{1,2}):(\d{2})\s/
const LS_OLD = /^([A-Z][a-z]{2})\s+(\d{1,2})\s+(\d{4})\s/

export interface LsLine extends Meta {
  isLink: boolean
  /** What follows the date: the name, and for a link ` -> ` and where it points. */
  rest: string
}

/**
 * One line of `LC_ALL=C ls -ln`, with or without `--full-time`. `zone` is the server's offset
 * from UTC in minutes and `now` its idea of the present: a recent file is printed without its
 * year, which is then the latest one that does not put the file in the future.
 */
export function parseLsLine(line: string, zone: number, now: number): LsLine | null {
  const head = LS_HEAD.exec(line)
  if (!head) return null
  const after = line.slice(head[0].length)
  const base = { mode: lsMode(head[1]), size: head[2] ? Number(head[2]) : 0, isLink: head[1][0] === 'l' }
  const full = LS_FULL_TIME.exec(after)
  if (full) {
    const [, y, mo, d, h, mi, s, z] = full
    const mtime = Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s)) - zoneMinutes(z) * 60_000
    return { ...base, mtime, mtimeStep: 1000, rest: after.slice(full[0].length) }
  }
  const old = LS_OLD.exec(after)
  if (old && old[1] in MONTHS) {
    const mtime = Date.UTC(Number(old[3]), MONTHS[old[1]], Number(old[2])) - zone * 60_000
    return { ...base, mtime, mtimeStep: 86_400_000, rest: after.slice(old[0].length) }
  }
  const recent = LS_RECENT.exec(after)
  if (recent && recent[1] in MONTHS) {
    const at = (year: number): number => Date.UTC(year, MONTHS[recent[1]], Number(recent[2]), Number(recent[3]), Number(recent[4])) - zone * 60_000
    const year = new Date(now + zone * 60_000).getUTCFullYear()
    // A day of slack: clocks differ, and a file may be a little ahead of the server's "now".
    const mtime = at(year) > now + 86_400_000 ? at(year - 1) : at(year)
    return { ...base, mtime, mtimeStep: 60_000, rest: after.slice(recent[0].length) }
  }
  return null
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** `ls` prints a character it finds unprintable as `?` (one per byte or per character); the real name fits that. */
function fitsPrinted(printed: string, name: string): boolean {
  if (!printed.includes('?')) return false
  const pattern = printed
    .split(/\?+/)
    .map(escapeRegExp)
    .join('[\\s\\S]+')
  return new RegExp(`^${pattern}$`).test(name)
}

/**
 * Finds which name an `ls` line is about. The names are known exactly, so the text after the
 * date is only compared with them: no guess at where a name with ` -> ` in it ends.
 */
function nameOfLsLine(line: LsLine, names: ReadonlySet<string>, taken: ReadonlySet<string>): string | null {
  const strip = (text: string): string => (text.startsWith('./') ? text.slice(2) : text)
  const candidates: string[] = []
  if (line.isLink) {
    for (let at = line.rest.indexOf(' -> '); at >= 0; at = line.rest.indexOf(' -> ', at + 1)) candidates.push(strip(line.rest.slice(0, at)))
  }
  candidates.push(strip(line.rest))
  for (const candidate of candidates) if (names.has(candidate) && !taken.has(candidate)) return candidate
  for (const candidate of candidates) {
    const fits = [...names].filter((name) => !taken.has(name) && fitsPrinted(candidate, name))
    if (fits.length === 1) return fits[0]
  }
  return null
}

/** Lines of `stat`: `<token> T|F <hex mode> <size> <mtime> ./<name>`, a name may run over several lines. */
function parseStatLines(text: string, token: string): { own: Map<string, Meta>; target: Map<string, Meta> } {
  const own = new Map<string, Meta>()
  const target = new Map<string, Meta>()
  const head = new RegExp(`^${token} ([TF]) ([0-9a-fA-F]+) (\\d+) (-?\\d+) (.*)$`)
  let current: { into: Map<string, Meta>; meta: Meta; name: string } | null = null
  const flush = (): void => {
    if (current) current.into.set(current.name.startsWith('./') ? current.name.slice(2) : current.name, current.meta)
    current = null
  }
  const lines = text.split('\n')
  // The text ends with a line break, so the last piece is empty and not part of a name.
  if (lines.at(-1) === '') lines.pop()
  for (const line of lines) {
    const m = head.exec(line)
    if (m) {
      flush()
      const mode = parseInt(m[2], 16)
      current = { into: m[1] === 'T' ? own : target, meta: { mode: modeString(mode), size: Number(m[3]), mtime: Number(m[4]) * 1000, mtimeStep: 1000 }, name: m[5] }
    } else if (current) current.name += `\n${line}`
  }
  flush()
  return { own, target }
}

/** Reads what the script printed. `now` only matters for `ls` dates without a year. */
export function parseListOutput(output: string, token: string, now = Date.now()): ShellListing | ListError {
  const records = output.split('\0')
  const first = records[0] ?? ''
  if (first.startsWith('E ')) return first.slice(2) === 'noent' ? 'noent' : first.slice(2) === 'notdir' ? 'notdir' : 'perm'
  const header = /^M (gnu|bsd|ls) ?(.*)$/.exec(first)
  if (!header) throw new Error('The server did not answer the way a POSIX shell does')
  const tool = header[1] as ListTool
  const zone = zoneMinutes(header[2])
  const end = records.indexOf('', 1)
  const named = (end < 0 ? records.slice(1) : records.slice(1, end)).filter((r) => /^[Lldf]/.test(r) && r.length > 1)
  const text = end < 0 ? '' : records.slice(end + 1).join('\0')

  const types = new Map<string, string>()
  for (const record of named) types.set(record.slice(1), record[0])
  const names = new Set(types.keys())

  let own = new Map<string, Meta>()
  let target = new Map<string, Meta>()
  if (tool === 'ls') {
    const taken = new Set<string>()
    for (const raw of text.split('\n')) {
      const line = parseLsLine(raw, zone, now)
      const name = line && nameOfLsLine(line, names, taken)
      if (line && name !== null) {
        taken.add(name)
        own.set(name, line)
      }
    }
  } else ({ own, target } = parseStatLines(text, token))

  const entries = [...types].map(([name, type]): ShellEntry => {
    const isLink = type === 'L' || type === 'l'
    const isDir = type === 'L' || type === 'd'
    const meta = own.get(name)
    const mode = meta?.mode ?? `${isLink ? 'l' : isDir ? 'd' : '-'}?????????`
    return { name, isDir, isLink, size: target.get(name)?.size ?? meta?.size ?? 0, mtime: meta?.mtime ?? 0, mtimeStep: meta?.mtimeStep ?? 0, mode, known: Boolean(meta) }
  })
  return { tool, entries }
}
