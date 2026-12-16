/** Names of the archives the file panel makes on the server. */

export const ARCHIVE_EXTENSION = '.tar.gz'
export const MAX_ARCHIVE_ITEMS = 1000
const MAX_NAME_BYTES = 255

/** A name of one file or folder inside a directory: no path, nothing a shell script could not carry on one line. */
export function isPlainFileName(name: string): boolean {
  return (
    name.length > 0 &&
    name !== '.' &&
    name !== '..' &&
    !/[/\0-\x1f\x7f]/.test(name) &&
    new TextEncoder().encode(name).length <= MAX_NAME_BYTES
  )
}

/** The name as typed, ending in `.tar.gz`; a name that already says `.tar.gz` or `.tgz` is kept. */
export function withArchiveExtension(name: string): string {
  const trimmed = name.trim()
  if (/\.(tar\.gz|tgz)$/i.test(trimmed)) return trimmed
  return trimmed.replace(/\.+$/, '') + ARCHIVE_EXTENSION
}

function baseName(dir: string): string {
  return dir.replace(/\/+$/, '').split('/').pop() ?? ''
}

/**
 * The name offered for a new archive: the item's own name for one item, the folder's name for
 * several. A number is added while the name is taken in that folder.
 */
export function suggestArchiveName(items: readonly string[], dir: string, taken: readonly string[]): string {
  const stem = (items.length === 1 ? items[0] : baseName(dir)) || 'archive'
  const used = new Set(taken)
  let name = stem + ARCHIVE_EXTENSION
  for (let n = 2; used.has(name); n++) name = `${stem}-${n}${ARCHIVE_EXTENSION}`
  return name
}
