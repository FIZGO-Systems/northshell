import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Client } from 'ssh2'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { TransferInfo } from '@shared/types'
import { localShellClient } from './localShellClient'
import { SftpService } from './sftpService'

const NO_SFTP = 'Unable to start subsystem: sftp'

/** A server with a shell and no SFTP — or, with `/bin/cat` for a shell, with neither. */
function serverWithoutSftp(cwd: string, shell = '/bin/sh'): Client {
  return Object.assign(localShellClient(shell, { cwd }), {
    sftp: (cb: (err: Error) => void) => cb(new Error(NO_SFTP))
  }) as unknown as Client
}

describe('SftpService on a server without SFTP', () => {
  let root: string
  let transfers: TransferInfo[]
  let service: SftpService

  beforeAll(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'xmt-service-')))
    mkdirSync(join(root, 'remote', 'docs', 'deep'), { recursive: true })
    writeFileSync(join(root, 'remote', 'docs', 'a.txt'), 'alpha')
    writeFileSync(join(root, 'remote', 'docs', 'deep', 'b.txt'), 'beta')
    mkdirSync(join(root, 'local'))
    transfers = []
    const clients: Record<string, Client> = {
      tab: serverWithoutSftp(join(root, 'remote')),
      other: serverWithoutSftp(join(root, 'remote')),
      dumb: serverWithoutSftp(root, '/bin/cat')
    }
    service = new SftpService(
      (tabId) => clients[tabId],
      (info) => transfers.push(info)
    )
  })
  afterAll(() => rmSync(root, { recursive: true, force: true }))

  const settled = async (count: number): Promise<TransferInfo[]> => {
    for (let i = 0; i < 200; i++) {
      const done = new Map(transfers.filter((t) => t.state === 'done' || t.state === 'error').map((t) => [t.id, t]))
      if (done.size >= count) return [...done.values()]
      await new Promise((r) => setTimeout(r, 25))
    }
    throw new Error(`transfers did not finish: ${JSON.stringify(transfers.at(-1))}`)
  }

  it('offers shell commands and uses nothing until the user agrees', async () => {
    expect(await service.access('tab')).toBe('shell-offered')
    await expect(service.home('tab')).rejects.toThrow(NO_SFTP)
    await expect(service.list('tab', join(root, 'remote'))).rejects.toThrow(NO_SFTP)
    // Asking again does not turn the offer into a yes.
    expect(await service.access('tab')).toBe('shell-offered')
  })

  it('works through the shell once agreed, for that tab only', async () => {
    expect(await service.useShell('tab')).toBe('shell')
    expect(await service.access('tab')).toBe('shell')
    expect(await service.home('tab')).toBe(join(root, 'remote'))
    expect((await service.list('tab', join(root, 'remote', 'docs'))).map((e) => [e.name, e.isDir])).toEqual([
      ['deep', true],
      ['a.txt', false]
    ])
    expect(await service.access('other')).toBe('shell-offered')
  })

  it('opens and saves a file in the editor, noticing a change behind its back', async () => {
    const path = join(root, 'remote', 'docs', 'a.txt')
    const file = await service.readFile('tab', path)
    expect(file).toMatchObject({ content: 'alpha', encoding: 'utf8', size: 5 })
    const saved = await service.writeFile('tab', path, 'alpha, edited', 'utf8', file.mtime)
    expect(readFileSync(path, 'utf8')).toBe('alpha, edited')
    await expect(service.writeFile('tab', path, 'stale', 'utf8', saved - 5000)).rejects.toThrow('REMOTE_CHANGED')
    expect(readFileSync(path, 'utf8')).toBe('alpha, edited')
  })

  it('uploads a folder and downloads it back, tree and all', async () => {
    mkdirSync(join(root, 'local', 'up', 'inner'), { recursive: true })
    writeFileSync(join(root, 'local', 'up', 'one.txt'), 'one')
    writeFileSync(join(root, 'local', 'up', 'inner', "two's.txt"), 'two')
    await service.upload('tab', join(root, 'remote'), [join(root, 'local', 'up')])
    expect((await settled(2)).map((t) => t.state)).toEqual(['done', 'done'])
    expect(readFileSync(join(root, 'remote', 'up', 'inner', "two's.txt"), 'utf8')).toBe('two')

    mkdirSync(join(root, 'local', 'down'))
    await service.download('tab', [join(root, 'remote', 'up'), join(root, 'remote', 'docs')], join(root, 'local', 'down'))
    const all = await settled(6)
    expect(all.every((t) => t.state === 'done')).toBe(true)
    expect(readFileSync(join(root, 'local', 'down', 'up', 'inner', "two's.txt"), 'utf8')).toBe('two')
    expect(readFileSync(join(root, 'local', 'down', 'docs', 'deep', 'b.txt'), 'utf8')).toBe('beta')
    expect(all.find((t) => t.name === 'b.txt')).toMatchObject({ direction: 'download', total: 4, transferred: 4 })
  })

  it('asks again after the tab is closed', async () => {
    service.dispose('tab')
    expect(await service.access('tab')).toBe('shell-offered')
  })

  it('reports the SFTP error when there is no shell to fall back on either', async () => {
    await expect(service.access('dumb')).rejects.toThrow(NO_SFTP)
    await expect(service.useShell('dumb')).rejects.toThrow(NO_SFTP)
  })
})
