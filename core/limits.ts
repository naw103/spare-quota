// The limits a tool reports, as plain data. Plan-agnostic: percentages and reset times
// only, never a plan, token counts or dollar amounts.

export type Limit = {
  /** the tool's name for the window: `five_hour`, `seven_day`, `seven_day_opus`, `primary`, ... */
  kind: string
  /** how much of the window is used, 0 to 100 */
  percentUsed: number
  /** when the window resets, as an ISO 8601 timestamp; absent when no window runs */
  resetsAt?: string
  /** the window's length, where the tool says it (Codex does); else read from `kind` */
  windowMs?: number
}

/** Where an adapter keeps what outlives a session: pace history, the shared run. */
export interface Storage {
  get(key: string): Promise<unknown>
  set(key: string, value: unknown): Promise<void>
}

export const MINUTE = 60_000
export const HOUR = 60 * MINUTE
export const FIVE_HOURS = 5 * HOUR
export const WEEK = 7 * 24 * HOUR

/** A limit's window length, or undefined for one this cannot forecast (a spend limit). */
export function windowOf(limit: Limit): number | undefined {
  if (limit.windowMs !== undefined) return limit.windowMs > 0 ? limit.windowMs : undefined
  if (limit.kind === 'five_hour') return FIVE_HOURS
  if (limit.kind.startsWith('seven_day')) return WEEK
  return undefined
}

/** Weekly-type: a window longer than 5 hours, whose unused part expires at its reset. */
export const isWeeklyType = (windowMs: number) => windowMs > FIVE_HOURS

/**
 * How long a short window's figure stays past its reset: an account that reports one may just
 * be between windows. Past this, the limit is taken to be gone (Claude removed its 5 hour limit).
 */
export const SHORT_KEPT_MS = 24 * HOUR

/** The limits without any short window that reset over SHORT_KEPT_MS ago. */
export function dropExpired(limits: readonly Limit[], now: number): Limit[] {
  return limits.filter(l => {
    const windowMs = windowOf(l)
    if (windowMs === undefined || isWeeklyType(windowMs) || !l.resetsAt) return true
    const resetsAt = Date.parse(l.resetsAt)
    return !Number.isFinite(resetsAt) || resetsAt + SHORT_KEPT_MS > now
  })
}

/**
 * Whether these figures can stand for now: a limit whose window still runs, or one with no
 * reset at all. Figures only of weeks that have since reset are history, not a reading: a
 * fresh session waits for its own first reply rather than be judged by them.
 */
export function isCurrent(limits: readonly Limit[], now: number): boolean {
  return limits.some(l => {
    if (!l.resetsAt) return true
    const resetsAt = Date.parse(l.resetsAt)
    return !Number.isFinite(resetsAt) || resetsAt > now
  })
}
