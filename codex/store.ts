import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { dirname, join } from 'node:path'

import type { Storage } from '../core/index.ts'

/**
 * The Codex adapter's store: one JSON file every hook and the CLI share, written whole
 * through a temporary file so a reader never sees half of it. Lives outside ~/.codex.
 */
export class FileStorage implements Storage {
  readonly path: string

  constructor(path: string) {
    this.path = path
  }

  private load(): Record<string, unknown> {
    try {
      const data = JSON.parse(readFileSync(this.path, 'utf8')) as unknown
      return data && typeof data === 'object' ? (data as Record<string, unknown>) : {}
    } catch {
      return {}
    }
  }

  async get(key: string): Promise<unknown> {
    return this.load()[key]
  }

  async set(key: string, value: unknown): Promise<void> {
    const data = this.load()
    if (value === undefined) delete data[key]
    else data[key] = value
    mkdirSync(dirname(this.path), { recursive: true })
    const tmp = `${this.path}.${process.pid}.tmp`
    writeFileSync(tmp, JSON.stringify(data, null, 1) + '\n', { mode: 0o600 })
    renameSync(tmp, this.path)
  }
}

// how long to wait for the lock; a hook's own timeout is longer
const WAIT_MS = 5_000
// a lock whose owner can't be read (it died taking it, or the file is damaged) is cleared after this long
const UNREADABLE_STALE_MS = 30_000
// reclaiming takes milliseconds: a reclaim lock older than this was left by a process that died
const REAP_STALE_MS = 10_000

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    // EPERM: it runs, as another user
    return (error as { code?: string }).code === 'EPERM'
  }
}

/** The lock's owner as written (`<pid> <token>`), or undefined when missing, empty or damaged. */
function ownerOf(lock: string): { pid: number; text: string } | undefined {
  try {
    const text = readFileSync(join(lock, 'owner'), 'utf8')
    const m = /^(\d+) [0-9a-f]{16}$/.exec(text)
    const pid = m ? Number(m[1]) : NaN
    return Number.isInteger(pid) && pid > 0 ? { pid, text } : undefined
  } catch {
    return undefined
  }
}

function ageOf(path: string): number {
  try {
    return Date.now() - statSync(path).mtimeMs
  } catch {
    return 0
  }
}

/**
 * Clears a stale lock: one whose owner process is gone, or whose owner can't be read and
 * is old. Only one process reclaims at a time (a second lock, `.reap`), and it reads the
 * owner again while holding that: a lock taken afresh after another process cleared the
 * stale one is never removed by a decision made about the old one.
 */
export function clearIfStale(lock: string): void {
  const reap = `${lock}.reap`
  try {
    mkdirSync(reap)
  } catch {
    // another process is reclaiming; or one died doing it, long ago
    if (ageOf(reap) > REAP_STALE_MS) rmSync(reap, { recursive: true, force: true })
    return
  }
  try {
    const owner = ownerOf(lock)
    const isStale = owner ? !isAlive(owner.pid) : ageOf(lock) > UNREADABLE_STALE_MS
    if (isStale) rmSync(lock, { recursive: true, force: true })
  } finally {
    rmSync(reap, { recursive: true, force: true })
  }
}

/**
 * Runs `fn` holding a lock beside the store (a directory, which mkdir makes atomically),
 * so one hook or command at a time reads, decides and writes: two sessions starting or
 * checking at once never lose each other's state. Work never runs without the lock: when
 * it cannot be had within a few seconds, `fn` is not run and the answer is `{ isHeld: false }`.
 */
export async function withLock<T>(
  storePath: string,
  fn: () => Promise<T>,
  waitMs = WAIT_MS,
): Promise<{ isHeld: true; value: T } | { isHeld: false }> {
  const lock = `${storePath}.lock`
  mkdirSync(dirname(storePath), { recursive: true })
  const until = Date.now() + waitMs
  for (;;) {
    try {
      mkdirSync(lock)
      break
    } catch (error) {
      // only a lock that exists is worth waiting for: a store that can't be written at all
      // (Codex's sandbox, a read-only home) fails at once, rather than reading as busy
      if ((error as { code?: string }).code !== 'EEXIST') throw error
      clearIfStale(lock)
      if (Date.now() > until) return { isHeld: false }
      await sleep(25 + Math.random() * 50)
    }
  }
  const mine = `${process.pid} ${randomBytes(8).toString('hex')}`
  try {
    writeFileSync(join(lock, 'owner'), mine)
    return { isHeld: true, value: await fn() }
  } finally {
    // release only our own lock: never one another process holds
    if (ownerOf(lock)?.text === mine) rmSync(lock, { recursive: true, force: true })
  }
}
