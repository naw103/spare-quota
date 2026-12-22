import type { Limit, Storage } from './limits.ts'
import { FIVE_HOURS, windowOf } from './limits.ts'

// Projects each limit's % at its reset and learns the person's usual pace per kind of
// window, whatever its length. History lives behind the Storage interface. Use by spare
// runs is tracked apart, so it is never mistaken for the person's own.

/**
 * What `forecast` needs about a kind of window. `typical`: the median final of past windows.
 * `skip`: the % of the current window spare runs took; it stays in the % used but not in the
 * person's rate. `perWindow` (weekly-type limits, once enough is seen): how many points of
 * the limit a full 5 hour window adds.
 */
export type PaceOf = { typical: number; skip: number; perWindow?: number }

export type Forecast = {
  kind: string
  windowMs: number
  percent: number
  resetsAt: number
  /** 'idle': no window is open (never started, or past its reset), so 0% until a message opens one */
  status: 'hit' | 'ok' | 'out' | 'idle'
  /** the % expected at the reset if use goes on like this; over 100 means the limit runs out sooner */
  projected: number
}

// With no history yet, a window is taken to end half used.
export const TYPICAL_DEFAULT = 50
// How slowly a window's own pace takes over from the usual one: the two count the same
// once this share of the window has gone, and the window's own counts for more after.
const TRUST = 0.25
// Finals kept per kind of window: enough for a steady median, few enough to follow a change of habit.
const FINALS_KEPT = 8
// Readings of one window can give its reset a little apart; this close, they are the same window.
export const SAME_WINDOW_MS = 10 * 60_000

export function forecast(limit: Limit, now: number, pace?: PaceOf): Forecast | null {
  const windowMs = windowOf(limit)
  if (windowMs === undefined) return null
  const resetsAt = limit.resetsAt ? Date.parse(limit.resetsAt) : NaN
  if (!(resetsAt > now)) return { kind: limit.kind, windowMs, percent: 0, resetsAt: NaN, status: 'idle', projected: 0 }
  const left = Math.min(windowMs, resetsAt - now)
  const elapsed = windowMs - left
  // the person's own rate so far, without what spare runs used; the usual rate, from past windows
  const ownRate = elapsed > 0 ? Math.max(0, limit.percentUsed - (pace?.skip ?? 0)) / elapsed : 0
  const usualRate = (pace?.typical ?? TYPICAL_DEFAULT) / windowMs
  // early on the window's own rate says little, so the usual one carries it; later, the reverse
  const weight = elapsed / (elapsed + windowMs * TRUST)
  const projected = limit.percentUsed + (weight * ownRate + (1 - weight) * usualRate) * left
  const status = limit.percentUsed >= 100 ? 'hit' : projected >= 100 ? 'out' : 'ok'
  return { kind: limit.kind, windowMs, percent: limit.percentUsed, resetsAt, status, projected }
}

export function median(list: number[] | undefined): number | undefined {
  if (!Array.isArray(list) || list.length === 0) return undefined
  const sorted = [...list].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1]! + sorted[mid]!) / 2
}

const timeOf = (t: number | string | undefined) => (typeof t === 'string' ? Date.parse(t) : (t ?? NaN))

/** Two resets (epoch ms or ISO 8601) of the same window: a window's reported reset drifts a little between readings. */
export const sameWindow = (a: number | string | undefined, b: number | string | undefined): boolean =>
  Math.abs(timeOf(a) - timeOf(b)) <= SAME_WINDOW_MS

/**
 * How far a figure may read below an earlier one of the same window and still count as the
 * same use: figures come rounded, readings taken a moment apart can differ by a point or two,
 * and moving a run's marks back on a reading that wasn't a real drop would count the next
 * rise twice. Lower by more than this, the account's use really went down (a credit, or a
 * reset that kept the reset time), and the lower figure is the true one from then on. A real
 * drop this small or smaller is missed, and only holds background work a few points early.
 */
export const DROP_TOLERANCE = 5

/** `after`, read later than `before` in the same window, shows use going down. */
export const isDrop = (before: number, after: number) => after < before - DROP_TOLERANCE

/**
 * Combines several readings of the limits into one per kind, the lists oldest first. Inside
 * one window (same reset) a later figure takes over, unless it is lower by DROP_TOLERANCE or
 * less, where the larger is kept (rounding, not a change). So a figure only falls on a
 * reading the caller knows is newer. A reading with a later reset belongs to a new window and
 * takes over, whatever its figure; one with an earlier reset never does.
 */
export function mergeLimits(...lists: (readonly Limit[] | undefined)[]): Limit[] {
  const byKind = new Map<string, Limit>()
  const resetOf = (l: Limit) => (l.resetsAt ? Date.parse(l.resetsAt) : NaN)
  for (const list of lists) {
    for (const l of list ?? []) {
      const had = byKind.get(l.kind)
      if (!had) {
        byKind.set(l.kind, l)
        continue
      }
      const [a, b] = [resetOf(had), resetOf(l)]
      if (sameWindow(a, b)) {
        if (l.percentUsed > had.percentUsed || isDrop(had.percentUsed, l.percentUsed)) byKind.set(l.kind, l)
      } else if (Number.isFinite(b) && (!Number.isFinite(a) || b > a)) {
        byKind.set(l.kind, l)
      }
    }
  }
  return [...byKind.values()]
}

/**
 * a kind's current window. `peak`: its highest %; `skip`: spare runs' share of it.
 * `skipFrom`: what runs had used when the window's use went down (see `isDrop`); that use is
 * no longer in its figure, so only what runs used after it counts in `skip`. `dropAt`: when
 * that drop was seen; once a run has followed it (its own `dropAt`, see `followDrops`), the
 * run's count is rebased on the new figure itself, and `skipFrom` goes back to 0.
 */
type PaceWindow = { resetsAt: number; peak: number; skip?: number; skipFrom?: number; dropAt?: number }
/** per weekly-type limit: the last 5 hour and weekly figures, their resets, and each one's summed gains */
type PaceRatio = { five: number; week: number; fiveAt: number; weekAt: number; sumFive: number; sumWeek: number }
export type PaceStore = { finals: Record<string, number[]>; windows: Record<string, PaceWindow>; ratios?: Record<string, PaceRatio> }

// A full 5 hour window's worth of a weekly limit. The same use moves both limits, so while
// neither window resets, the weekly gain divided by the 5 hour gain gives it. Gains are
// added up across readings so rounding to whole % washes out. It is used once the 5 hour
// total reaches RATIO_MIN, and both totals are halved once it passes RATIO_KEEP, so a change
// of plan shows through. Each weekly-type limit learns its own, against the reported window
// of 5 hours or less.
export const RATIO_MIN = 20
const RATIO_KEEP = 300

export const perWindowOf = (r: PaceRatio | undefined) => (r && r.sumFive >= RATIO_MIN && r.sumWeek > 0 ? (r.sumWeek / r.sumFive) * 100 : undefined)

function learnRatios(saved: PaceStore, limits: Limit[], now: number): boolean {
  const resetOf = (l: Limit) => (l.resetsAt ? Date.parse(l.resetsAt) : NaN)
  const five = limits.find(l => (windowOf(l) ?? Infinity) <= FIVE_HOURS && resetOf(l) > now)
  if (!five) return false
  const fiveAt = resetOf(five)
  let isChanged = false
  for (const week of limits) {
    const weekAt = resetOf(week)
    if ((windowOf(week) ?? 0) <= FIVE_HOURS || !(weekAt > now)) continue
    saved.ratios ??= {}
    const r = saved.ratios[week.kind]
    if (!r || Math.abs(r.fiveAt - fiveAt) > SAME_WINDOW_MS || Math.abs(r.weekAt - weekAt) > SAME_WINDOW_MS) {
      // a new window on either side: restart from here, keeping the totals so far
      saved.ratios[week.kind] = { five: five.percentUsed, week: week.percentUsed, fiveAt, weekAt, sumFive: r?.sumFive ?? 0, sumWeek: r?.sumWeek ?? 0 }
      isChanged = true
      continue
    }
    const gainFive = five.percentUsed - r.five
    const gainWeek = week.percentUsed - r.week
    // use went down on either side: measure from here on, keeping the totals so far
    if (isDrop(r.five, five.percentUsed) || isDrop(r.week, week.percentUsed)) {
      r.five = five.percentUsed
      r.week = week.percentUsed
      isChanged = true
      continue
    }
    // a figure a little lower than the last is rounding: nothing gained
    if (gainFive < 0 || gainWeek < 0 || (gainFive === 0 && gainWeek === 0)) continue
    r.sumFive += gainFive
    r.sumWeek += gainWeek
    if (r.sumFive > RATIO_KEEP) {
      r.sumFive /= 2
      r.sumWeek /= 2
    }
    r.five = five.percentUsed
    r.week = week.percentUsed
    isChanged = true
  }
  return isChanged
}

// Keeps the current window of each kind (its highest % and the most spare runs used of it)
// and, when a reading shows a new window, files the old one's final: its peak less the runs'
// share. The median of the kept finals is the usual pace. The runs' share is taken off only
// when the window closes, so run use that is counted late still stays out of the final.
export async function trackPace(
  storage: Storage,
  limits: Limit[],
  now: number,
  skip: Record<string, number> = {},
): Promise<Record<string, PaceOf>> {
  let stored: Partial<PaceStore> | undefined
  try {
    stored = (await storage.get('pace')) as Partial<PaceStore> | undefined
  } catch {
    // no history this time: the default pace stands in
  }
  const base = stored && typeof stored === 'object' ? stored : {}
  const saved: PaceStore = { ...base, finals: { ...base.finals }, windows: { ...base.windows } }
  const resetOf = (l: Limit) => (l.resetsAt ? Date.parse(l.resetsAt) : NaN)
  let isChanged = false
  for (const l of limits) {
    const resetsAt = resetOf(l)
    // no window running, or nothing to forecast: nothing to learn
    if (windowOf(l) === undefined || !Number.isFinite(resetsAt) || !Number.isFinite(l.percentUsed)) continue
    const w = saved.windows[l.kind]
    if (w && sameWindow(w.resetsAt, resetsAt)) {
      if (isDrop(w.peak, l.percentUsed)) {
        // use went down within the window: the old peak is gone, so it never becomes this
        // window's final, and run use counted before now is no longer in the figure
        w.peak = l.percentUsed
        w.skip = 0
        w.skipFrom = skip[l.kind] ?? 0
        w.dropAt = now
        isChanged = true
        continue
      }
      const runs = Math.max(0, (skip[l.kind] ?? 0) - (w.skipFrom ?? 0))
      if (l.percentUsed > w.peak) {
        w.peak = l.percentUsed
        isChanged = true
      }
      if (runs > (w.skip ?? 0)) {
        w.skip = runs
        isChanged = true
      }
      continue
    }
    if (w) {
      const finals = Array.isArray(saved.finals[l.kind]) ? saved.finals[l.kind]! : []
      saved.finals[l.kind] = [...finals, Math.max(0, w.peak - (w.skip ?? 0))].slice(-FINALS_KEPT)
    }
    const runs = skip[l.kind] ?? 0
    saved.windows[l.kind] = { resetsAt, peak: l.percentUsed, ...(runs > 0 ? { skip: runs } : {}) }
    isChanged = true
  }
  if (learnRatios(saved, limits, now)) isChanged = true
  if (isChanged) {
    try {
      await storage.set('pace', saved)
    } catch {
      // the next reading saves it
    }
  }
  const pace: Record<string, PaceOf> = {}
  for (const l of limits) {
    const w = saved.windows[l.kind]
    const perWindow = perWindowOf(saved.ratios?.[l.kind])
    pace[l.kind] = {
      typical: median(saved.finals[l.kind]) ?? TYPICAL_DEFAULT,
      skip: w && sameWindow(w.resetsAt, resetOf(l)) ? (w.skip ?? 0) : 0,
      ...(perWindow !== undefined ? { perWindow } : {}),
    }
  }
  return pace
}

/**
 * Writes the runs' use onto the matching pace windows the moment it is counted. Without this,
 * a window that reset before the next reading would keep that use in its final. `dropAt`: the
 * run's (see `followDrops`): a run that followed a window's drop has rebased what it counts on
 * the new figure, so its count is taken whole from then, with nothing set aside for the drop.
 */
export async function noteRunUse(
  storage: Storage,
  spent: Record<string, number>,
  resets: Record<string, number>,
  dropAt: Record<string, number> = {},
): Promise<void> {
  try {
    const saved = (await storage.get('pace')) as PaceStore | undefined
    if (!saved?.windows) return
    let isChanged = false
    for (const [kind, used] of Object.entries(spent)) {
      const w = saved.windows[kind]
      // the run's figure is the true one, so a corrected lower figure overrides a higher one
      if (!w || !sameWindow(w.resetsAt, resets[kind])) continue
      if (w.dropAt !== undefined && (dropAt[kind] ?? -Infinity) >= w.dropAt) {
        // the run followed this drop: its count is rebased on the new figure (see `withinRise`)
        delete w.dropAt
        w.skipFrom = 0
        isChanged = true
      }
      const share = Math.max(0, used - (w.skipFrom ?? 0))
      if (share === (w.skip ?? 0)) continue
      w.skip = share
      isChanged = true
    }
    if (isChanged) await storage.set('pace', saved)
  } catch {
    // left for the next reading
  }
}
