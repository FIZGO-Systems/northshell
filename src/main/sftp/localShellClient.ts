import { spawn } from 'node:child_process'
import { Duplex } from 'node:stream'
import type { Client } from 'ssh2'

/**
 * For tests: stands in for an SSH connection by running each `exec` in a shell on this machine.
 * `prelude` runs before the shell takes over, like a start-up file that prints something.
 */
export function localShellClient(shell: string, options: { env?: NodeJS.ProcessEnv; prelude?: string; cwd?: string } = {}): Client {
  const exec = (command: string, cb: (err: Error | undefined, channel: unknown) => void): void => {
    if (command !== 'sh -s') return cb(new Error(`unexpected command: ${command}`), undefined)
    const child = options.prelude
      ? spawn(shell, ['-c', `${options.prelude}; exec "$0" -s`, shell], { env: options.env, cwd: options.cwd })
      : spawn(shell, ['-s'], { env: options.env, cwd: options.cwd })
    const channel = new Duplex({
      emitClose: false,
      autoDestroy: false,
      read() {},
      write: (chunk, encoding, done) => void child.stdin.write(chunk, encoding, () => done()),
      final: (done) => void child.stdin.end(() => done())
    })
    child.stdin.on('error', () => undefined)
    child.stdout.on('data', (data) => channel.push(data))
    child.stdout.on('end', () => channel.push(null))
    child.on('close', (code) => channel.emit('close', code))
    Object.assign(channel, { stderr: child.stderr, close: () => child.kill() })
    cb(undefined, channel)
  }
  return { exec } as unknown as Client
}
