import { createHash } from 'node:crypto'
import { closeSync, openSync, readdirSync, readSync, statSync } from 'node:fs'
import { join } from 'node:path'

import type { Limit } from '../core/index.ts'

// Codex's rate-limit figures, read from its local session logs
// (~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl). The format is undocumented, so every
// field is checked and anything unexpected is skipped: no reading means no spare shown
// and nothing blocked. Read-only, and never ~/.codex/auth.json.
//
// A `token_count` event, as Codex writes it:
// {"timestamp":"...","type":"event_msg","payload":{"type":"token_count","info":{...},
//  "rate_limits":{"limit_id":"codex","primary":{"used_percent":19.0,"window_minutes":10080,
//  "resets_at":1793384732},"secondary":null,...}}}

/** `atOf`: when each limit was last read, where a reading merges several events */
export type Reading = { at: number; limits: Limit[]; atOf?: Record<string, number> }

/**
 * Each limit as its newest reading has it: a reading naming only some limits never drops
 * the others. A timestamp tie goes to the reading later in the list, so a log read in
 * order lets its later event win, and a caller lists its most trusted source last.
 */
export function mergeReadings(readings: (Reading | undefined)[]): Reading | undefined {
  const byKind = new Map<string, { at: number; limit: Limit }>()
  for (const r of readings) {
    if (!r || !Array.isArray(r.limits)) continue
    for (const limit of r.limits) {
      const at = r.atOf?.[limit.kind] ?? r.at
      const had = byKind.get(limit.kind)
      if (!had || at >= had.at) byKind.set(limit.kind, { at, limit })
    }
  }
  if (byKind.size === 0) return undefined
  const atOf = Object.fromEntries([...byKind].map(([kind, v]) => [kind, v.at]))
  return { at: Math.max(...Object.values(atOf)), limits: [...byKind.values()].map(v => v.limit), atOf }
}

const isNum = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n)

function windowName(minutes: number): string {
  if (minutes === 300) return '5 hour'
  if (minutes === 10080) return 'weekly'
  return `${minutes} minute`
}

/**
 * What one log line is: a usage event with figures this reads (`reading`), a usage event with
 * none (`none`: API-key use, or the field gone), a usage event in a shape this does not know
 * (`unreadable`), or any other line (`other`), whatever its text says. The text filter is only
 * a fast skip: a line is a usage event by its envelope, so a message that merely mentions
 * token_count changes nothing.
 */
type Event = { kind: 'reading'; reading: Reading } | { kind: 'none' } | { kind: 'unreadable' } | { kind: 'other' }

function eventOf(line: string): Event {
  if (!line.includes('"token_count"')) return { kind: 'other' }
  let row: unknown
  try {
    row = JSON.parse(line)
  } catch {
    // a torn or garbled line: not an event this can vouch for
    return { kind: 'other' }
  }
  const r = row as { type?: unknown; payload?: { type?: unknown; rate_limits?: unknown } } | null
  if (!r || typeof r !== 'object' || r.type !== 'event_msg' || !r.payload || typeof r.payload !== 'object' || r.payload.type !== 'token_count') return { kind: 'other' }
  const reading = readingOf(line)
  if (reading) return { kind: 'reading', reading }
  return r.payload.rate_limits === null || r.payload.rate_limits === undefined ? { kind: 'none' } : { kind: 'unreadable' }
}

/** The rate limits one log line carries, or undefined for any other line. */
export function readingOf(line: string): Reading | undefined {
  let row: unknown
  try {
    row = JSON.parse(line)
  } catch {
    return undefined
  }
  if (!row || typeof row !== 'object') return undefined
  const r = row as { type?: unknown; timestamp?: unknown; payload?: { type?: unknown; rate_limits?: unknown } }
  if (r.type !== 'event_msg' || r.payload?.type !== 'token_count') return undefined
  const at = typeof r.timestamp === 'string' ? Date.parse(r.timestamp) : NaN
  const rl = r.payload.rate_limits as Record<string, unknown> | null | undefined
  if (!Number.isFinite(at) || !rl || typeof rl !== 'object') return undefined
  const id = typeof rl.limit_id === 'string' && rl.limit_id && rl.limit_id !== 'codex' ? `${rl.limit_id} ` : ''
  const limits: Limit[] = []
  for (const slot of ['primary', 'secondary']) {
    const w = rl[slot] as Record<string, unknown> | null | undefined
    if (!w || typeof w !== 'object') continue
    const used = w.used_percent
    const minutes = w.window_minutes
    if (!isNum(used) || !isNum(minutes) || minutes <= 0) continue
    // seconds since the epoch; a figure past 1e12 is already milliseconds
    let resets: number | undefined
    if (isNum(w.resets_at)) resets = w.resets_at > 1e12 ? w.resets_at : w.resets_at * 1000
    else if (isNum(w.resets_in_seconds)) resets = at + w.resets_in_seconds * 1000
    if (resets !== undefined && !Number.isFinite(new Date(resets).getTime())) return undefined
    limits.push({
      kind: `${id}${windowName(minutes)}`,
      percentUsed: Math.max(0, Math.min(100, used)),
      resetsAt: resets === undefined ? undefined : new Date(resets).toISOString(),
      windowMs: minutes * 60_000,
    })
  }
  return limits.length > 0 ? { at, limits } : undefined
}

const TAIL = 512 * 1024

/**
 * `reading`: each limit as the newest token_count event naming it has it (an event may
 * name only some); `hasReplied`: any token_count event at all. The newest event alone says
 * whether the figures stand: `isUnreadable` when its rate limits are in a shape this does
 * not know (the format changed), `hasNoLimits` when it carries none (API-key use, or the
 * field gone). Either way nothing should be judged from older figures.
 */
export type LogFacts = { reading?: Reading; hasReplied: boolean; isUnreadable: boolean; hasNoLimits: boolean; ids: string[] }

/** The newest reading in one session log, whether a reply came in, and the session's ids. */
export function readLog(path: string, firstRead?: number): LogFacts {
  return readLogFrom(path, undefined, firstRead).facts
}

/**
 * Where a session's log was read up to, so the next read takes only what was appended
 * since: every usage event between two hooks is seen, however much output came between
 * them, at the cost of only the new bytes. The file's identity (`ino`), its modification
 * time and the bytes just before `offset` (`mark`) tell an appended log from one replaced
 * or rewritten; then it is read afresh.
 */
export type LogCursor = { offset: number; mark: string; ino?: number; mtimeMs?: number; facts: LogFacts }

// a log met with no cursor and nothing it must cover is read from this far back
const FIRST_READ = 16 * TAIL
const CHUNK = 4 * 1024 * 1024
const MARK = 64
const NEWLINE = 0x0a
// a cold read looks this far back from the newest usage event, so a 5 hour window still
// running is seen even when the newest events name only the weekly limit
const SHORT_LOOKBACK_MS = 5 * 60 * 60 * 1000
// and this far for weekly-type limits: a week named only long ago (a model-specific one not
// used since) can still be running, and must be seen before a run is frozen without it
const WEEKLY_LOOKBACK_MS = 7 * 24 * 60 * 60 * 1000

function bytesAt(fd: number, from: number, length: number): Buffer {
  const buf = Buffer.alloc(length)
  const n = readSync(fd, buf, 0, length, from)
  return buf.subarray(0, n)
}

const noFacts = (ids: string[] = []): LogFacts => ({ hasReplied: false, isUnreadable: false, hasNoLimits: false, ids })

// Lines are split as bytes and decoded whole, so a character split across two chunks is
// never mangled (and never miscounted in an offset).

/** Each whole line from `from` to `size`, in order; `end` is where the last whole line ends. */
function readForward(fd: number, from: number, size: number, onLine: (line: string) => void): number {
  let carry: Buffer = Buffer.alloc(0)
  let at = from
  while (at < size) {
    const chunk = bytesAt(fd, at, Math.min(CHUNK, size - at))
    if (chunk.length === 0) break
    at += chunk.length
    const buf = carry.length > 0 ? Buffer.concat([carry, chunk]) : chunk
    let start = 0
    for (let nl = buf.indexOf(NEWLINE, start); nl >= 0; nl = buf.indexOf(NEWLINE, start)) {
      onLine(buf.subarray(start, nl).toString('utf8'))
      start = nl + 1
    }
    carry = buf.subarray(start)
  }
  // only whole lines are taken: the next read starts at the unfinished one
  return at - carry.length
}

/** Takes one line, read in order, into `facts`. */
function follow(facts: LogFacts, line: string): void {
  const e = eventOf(line)
  if (e.kind === 'other') return
  facts.hasReplied = true
  if (e.kind === 'reading') {
    // read in order: on a timestamp tie the later event wins
    facts.reading = mergeReadings([facts.reading, e.reading])
    facts.isUnreadable = false
    facts.hasNoLimits = false
  } else {
    // an event without figures this can read separates what came before from now
    facts.reading = undefined
    facts.isUnreadable = e.kind === 'unreadable'
    facts.hasNoLimits = e.kind === 'none'
  }
}

/** Where the last whole line ends (just past its newline); 0 when there is none. */
function lastLineEnd(fd: number, size: number): number {
  for (let pos = size; pos > 0; ) {
    const start = Math.max(0, pos - CHUNK)
    const nl = bytesAt(fd, start, pos - start).lastIndexOf(NEWLINE)
    if (nl >= 0) return start + nl + 1
    pos = start
  }
  return 0
}

/** Each whole line before `end`, newest first. */
function* linesBackward(fd: number, end: number): Generator<string> {
  let pos = end
  let head: Buffer = Buffer.alloc(0)
  while (pos > 0) {
    const start = Math.max(0, pos - CHUNK)
    const buf = Buffer.concat([bytesAt(fd, start, pos - start), head])
    let i = buf.length
    for (let nl = i > 0 ? buf.lastIndexOf(NEWLINE, i - 1) : -1; nl >= 0; nl = i > 0 ? buf.lastIndexOf(NEWLINE, i - 1) : -1) {
      yield buf.subarray(nl + 1, i).toString('utf8')
      i = nl
    }
    head = buf.subarray(0, i)
    pos = start
  }
  if (head.length > 0) yield head.toString('utf8')
}

/**
 * Reads a session log. With a cursor that still fits the file, forward from it. Without
 * one (a log met for the first time, an evicted cursor, a replaced or rewritten file):
 * backward from the end until every limit in `mustCover` has been seen (each limit a run
 * caps, so none is missed however much output buried it), the 5 hours before the newest
 * usage event are covered (a 5 hour window still running) and the week before it for
 * weekly-type limits whose window still runs (one not named since, a model's week), an event
 * without figures, or the start; with nothing to cover, its last `firstRead` bytes. The cursor keeps a digest of the
 * bytes before its offset, never the bytes themselves.
 */
export function readLogFrom(
  path: string,
  cursor?: LogCursor,
  firstRead = FIRST_READ,
  mustCover?: readonly string[],
): { facts: LogFacts; cursor?: LogCursor } {
  let stat: { size: number; ino: number; mtimeMs: number }
  try {
    stat = statSync(path)
  } catch {
    return { facts: noFacts() }
  }
  const { size, ino, mtimeMs } = stat
  const fd = openSync(path, 'r')
  try {
    const markOf = (offset: number) => `sha256:${createHash('sha256').update(bytesAt(fd, Math.max(0, offset - MARK), Math.min(MARK, offset))).digest('base64')}`
    const fits =
      cursor !== undefined &&
      cursor.ino === ino &&
      cursor.offset <= size &&
      // nothing appended, yet the file changed: rewritten in place
      !(cursor.offset === size && cursor.mtimeMs !== mtimeMs) &&
      markOf(cursor.offset) === cursor.mark
    let facts: LogFacts
    let offset: number
    if (fits) {
      facts = { ...cursor.facts, ids: [...cursor.facts.ids] }
      offset = readForward(fd, cursor.offset, size, line => follow(facts, line))
    } else if (mustCover !== undefined) {
      facts = noFacts(idsOf(path))
      offset = lastLineEnd(fd, size)
      const want = new Set(mustCover)
      const readings: Reading[] = []
      let coverFrom: number | undefined
      let newestAt = NaN
      for (const line of linesBackward(fd, offset)) {
        const e = eventOf(line)
        if (e.kind === 'other') continue
        if (!facts.hasReplied) {
          // the newest event: does it carry figures this can read?
          facts.hasReplied = true
          if (e.kind !== 'reading') {
            facts.isUnreadable = e.kind === 'unreadable'
            facts.hasNoLimits = e.kind === 'none'
            break
          }
        }
        if (e.kind !== 'reading') break
        let r = e.reading
        if (coverFrom === undefined) {
          coverFrom = r.at - SHORT_LOOKBACK_MS
          newestAt = r.at
        } else if (r.at < coverFrom) {
          // past the 5 hours: only weekly-type limits whose window still runs, until none can
          if (want.size === 0 && r.at < newestAt - WEEKLY_LOOKBACK_MS) break
          const open = r.limits.filter(l => (want.has(l.kind) || (l.windowMs ?? 0) > SHORT_LOOKBACK_MS) && (l.resetsAt === undefined || Date.parse(l.resetsAt) > newestAt))
          if (open.length === 0) continue
          r = { ...r, limits: open }
        }
        readings.push(r)
        for (const l of r.limits) want.delete(l.kind)
      }
      // newest first as read: merged oldest first, so on a tie the later event wins
      facts.reading = mergeReadings(readings.reverse())
    } else {
      facts = noFacts(idsOf(path))
      const from = Math.max(0, size - firstRead)
      // a read that starts mid-file begins mid-line: that piece is no event
      let isFirst = from > 0
      offset = readForward(fd, from, size, line => {
        if (isFirst) isFirst = false
        else follow(facts, line)
      })
    }
    return { facts, cursor: { offset, mark: markOf(offset), ino, mtimeMs, facts } }
  } catch {
    return { facts: noFacts() }
  } finally {
    closeSync(fd)
  }
}

/** The ids a session log's first line gives (session_meta). */
export function idsOf(path: string): string[] {
  const ids: string[] = []
  try {
    const first = readFirstLine(path)
    if (!first) return ids
    const meta = JSON.parse(first) as { type?: string; payload?: { id?: unknown; session_id?: unknown } }
    if (meta.type === 'session_meta') {
      for (const v of [meta.payload?.id, meta.payload?.session_id]) if (typeof v === 'string' && v) ids.push(v)
    }
  } catch {
    // no ids: matched by the hook's own session_id alone
  }
  return ids
}

function readFirstLine(path: string): string | undefined {
  const fd = openSync(path, 'r')
  try {
    const buf = Buffer.alloc(64 * 1024)
    const n = readSync(fd, buf, 0, buf.length, 0)
    const text = buf.subarray(0, n).toString('utf8')
    const end = text.indexOf('\n')
    return end >= 0 ? text.slice(0, end) : undefined
  } finally {
    closeSync(fd)
  }
}

/** The session logs of the last few days, newest first. */
export function recentLogs(sessionsDir: string, now: number, days = 8): { path: string; mtimeMs: number }[] {
  const found: { path: string; mtimeMs: number }[] = []
  for (let d = 0; d < days; d++) {
    const t = new Date(now - d * 86_400_000)
    const dir = join(sessionsDir, String(t.getFullYear()), String(t.getMonth() + 1).padStart(2, '0'), String(t.getDate()).padStart(2, '0'))
    let names: string[]
    try {
      names = readdirSync(dir)
    } catch {
      continue
    }
    for (const name of names) {
      if (!name.startsWith('rollout-') || !name.endsWith('.jsonl')) continue
      try {
        found.push({ path: join(dir, name), mtimeMs: statSync(join(dir, name)).mtimeMs })
      } catch {
        // gone meanwhile
      }
    }
  }
  return found.sort((a, b) => b.mtimeMs - a.mtimeMs)
}

/** Each limit's newest reading across the most recently written session logs. */
export function newestReading(sessionsDir: string, now: number, look = 6): Reading | undefined {
  // a supplement for freshness: each session's own hooks read its log completely
  return mergeReadings(recentLogs(sessionsDir, now).slice(0, look).map(({ path }) => readLog(path, TAIL).reading))
}

/** A session's log by its id (the file name ends in it). */
export function findLog(sessionsDir: string, id: string, now: number): string | undefined {
  return recentLogs(sessionsDir, now, 30).find(f => f.path.endsWith(`-${id}.jsonl`))?.path
}
