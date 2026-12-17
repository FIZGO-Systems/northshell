import { posix } from 'node:path'
import type { SftpEntry } from '@shared/types'
import type { RemoteStat } from './remoteFs'
import type { ShellEntry } from './shellList'

/** What `forceRemove` needs of the SFTP side. */
export interface SftpView {
  lstat(path: string): Promise<RemoteStat>
  list(dir: string): Promise<SftpEntry[]>
}

/** What `forceRemove` needs of the shell side. */
export interface ShellView {
  entry(path: string): Promise<ShellEntry>
  list(dir: string): Promise<SftpEntry[]>
  remove(path: string): Promise<void>
}

export const DIFFERENT = 'The shell does not see the same file at this path as SFTP does — nothing was deleted'

/** The path as `rm` must get it: absolute, without a slash at the end, and never the root. */
export function removablePath(path: string): string {
  const clean = posix.normalize(path).replace(/\/+$/, '')
  if (!clean.startsWith('/') || clean === '' || clean.includes('\0')) throw new Error('Refusing to delete this path')
  return clean
}

/** Whether a file as SFTP describes it and one as the shell describes it can be the same file. */
export function sameFile(sftp: RemoteStat, shell: ShellEntry): boolean {
  // Without a date from the shell there is nothing to hold against the SFTP side.
  if (!shell.known || shell.mtimeStep <= 0) return false
  if (sftp.isLink !== shell.isLink) return false
  if (sftp.mtime < shell.mtime || sftp.mtime >= shell.mtime + shell.mtimeStep) return false
  // A link has the size and the kind of its target on one side and its own on the other.
  if (sftp.isLink) return true
  return sftp.isDir === shell.isDir && (sftp.isDir || sftp.size === shell.size)
}

function sameChildren(a: SftpEntry[], b: SftpEntry[]): boolean {
  if (a.length !== b.length) return false
  const kinds = new Map(a.map((e) => [e.name, e.isDir]))
  return b.every((e) => kinds.get(e.name) === e.isDir)
}

/**
 * Deletes with `rm -rf` on the server what SFTP could only delete file by file.
 *
 * SFTP and the shell need not show the same files: an SFTP server may be confined to a folder
 * the shell is not confined to, and then the same path names two different things. So before
 * anything is deleted the shell has to describe the very file the user picked over SFTP: same
 * kind, same date, and for a folder the same names in it. If it does not, nothing is deleted.
 */
export async function forceRemove(sftp: SftpView, shell: ShellView, path: string): Promise<void> {
  const clean = removablePath(path)
  const [there, seen] = await Promise.all([sftp.lstat(clean), shell.entry(clean).catch(() => null)])
  if (!seen || !sameFile(there, seen)) throw new Error(DIFFERENT)
  if (there.isDir) {
    const [a, b] = await Promise.all([sftp.list(clean), shell.list(clean).catch(() => null)])
    if (!b || !sameChildren(a, b)) throw new Error(DIFFERENT)
  }
  await shell.remove(clean)
}
