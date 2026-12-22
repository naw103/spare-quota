import type { Limit } from './limits.ts'
import { dropExpired, isWeeklyType, windowOf } from './limits.ts'
import type { PaceOf } from './forecast.ts'
import { forecast } from './forecast.ts'

/** Spare exists from this much of a weekly-type limit forecast unused at its reset. */
export const SPARE_FROM = 10
/** Background work stops at this much of the 5 hour window, so the person is never locked out. */
export const FIVE_HOUR_CEILING = 70
/** The endgame: the last stretch before the weekly reset, when none of the week should be lost. */
export const ENDGAME_MS = 5 * 60 * 60 * 1000
/**
 * The stop line: in the endgame a run may take a weekly limit, and the 5 hour window, to this
 * much (a setting, 90 to 100). 99 by default, not 100: a step can run slightly past the line,
 * and the point left over keeps it from spilling into paid extra usage.
 */
export const STOP_AT_DEFAULT = 99
export const STOP_AT_MIN = 90
export const STOP_AT_MAX = 100

/** A stop line from a setting: a number held to 90 to 100, anything else the default. */
export function stopAtOf(value: unknown): number {
  const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value
  if (typeof n !== 'number' || !Number.isFinite(n)) return STOP_AT_DEFAULT
  return Math.min(STOP_AT_MAX, Math.max(STOP_AT_MIN, n))
}

export type Weekly = {
  kind: string
  percentUsed: number
  /** the % the limit reaches at its reset at the person's pace */
  projected: number
  /** 100 - projected, 0 to 100, at full precision (shown rounded down) */
  unused: number
  resetsAt: number
  /** the most a run may take this limit to: current % + unused % - SPARE_FROM */
  cap: number
  /** the % of this limit one full 5 hour window moves, once learned, while a 5 hour limit is reported */
  perWindow?: number
}

export type Short = {
  kind: string
  percentUsed: number
  /** NaN when no window runs: the next message starts one */
  resetsAt: number
  windowMs: number
}

export type Assessment = {
  /** each weekly-type limit that has a running window */
  weekly: Weekly[]
  /** the tightest weekly-type limit: the least forecast unused */
  lead?: Weekly
  /** the 5 hour (or shortest) window, when the tool still reports one (see `dropExpired`) */
  short?: Short
  /** every weekly-type limit has SPARE_FROM % or more forecast unused */
  hasSpare: boolean
}

export function assess(limits: Limit[], now: number, pace: Record<string, PaceOf> = {}): Assessment {
  const weekly: Weekly[] = []
  let short: Short | undefined
  const current = dropExpired(limits, now)
  // a window's worth means nothing once no short window is reported: the stored ratio is stuck
  const hasShort = current.some(l => {
    const windowMs = windowOf(l)
    return windowMs !== undefined && !isWeeklyType(windowMs)
  })
  for (const l of current) {
    if (!Number.isFinite(l.percentUsed)) continue
    const f = forecast(l, now, pace[l.kind])
    if (!f) continue
    if (isWeeklyType(f.windowMs)) {
      // a limit with no reset (API-key billing) has nothing that expires, so nothing spare
      if (f.status === 'idle') continue
      // full precision: 9.6% unused is under the 10% line, and the cap takes no rounding gain
      const unused = Math.max(0, Math.min(100, 100 - f.projected))
      const cap = Math.min(100, l.percentUsed + unused - SPARE_FROM)
      const perWindow = hasShort ? pace[l.kind]?.perWindow : undefined
      weekly.push({ kind: l.kind, percentUsed: l.percentUsed, projected: f.projected, unused, resetsAt: f.resetsAt, cap, ...(perWindow !== undefined ? { perWindow } : {}) })
    } else if (!short || f.percent > short.percentUsed) {
      short = { kind: l.kind, percentUsed: f.percent, resetsAt: f.resetsAt, windowMs: f.windowMs }
    }
  }
  const lead = [...weekly].sort((a, b) => a.unused - b.unused || a.resetsAt - b.resetsAt)[0]
  return { weekly, lead, short, hasSpare: lead !== undefined && lead.unused >= SPARE_FROM }
}

/** Limits a reading carries that can be forecast at all (a known window length). */
export const forecastable = (limits: Limit[]) => limits.filter(l => windowOf(l) !== undefined)
