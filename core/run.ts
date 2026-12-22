import type { Assessment } from './spare.ts'
import { ENDGAME_MS, FIVE_HOUR_CEILING, SPARE_FROM, STOP_AT_DEFAULT, stopAtOf } from './spare.ts'
import { FIVE_HOURS, HOUR, MINUTE } from './limits.ts'
import { DROP_TOLERANCE, isDrop, sameWindow } from './forecast.ts'

export type RunSettings = {
  /** pace the spare evenly over the time left in the week, or over the 5 hour windows left where a 5 hour limit is reported (on by default) */
  spread: boolean
  /** the 5 hour ceiling, % of the window */
  ceiling?: number
  /** the stop line in the endgame (STOP_AT_DEFAULT when unset) */
  stopAt?: number
  /** at the weekly reset the run renews for the new week (on by default); off, it ends there */
  renew?: boolean
}

/** The share of the weekly spare one 5 hour window may use, frozen at its first check. */
export type WindowShare = {
  resetsAt: number
  /** no 5 hour window was reported: a 5 hour slot of the run's own */
  isSynthetic: boolean
  /** per weekly-type kind: the % this window may take it to */
  reach: Record<string, number>
}

/**
 * One run's frozen budget, shared by every opted-in session. Frozen when the run starts and
 * never lowered: background use raises the measured pace and would shrink it. It may rise
 * (see `raiseCaps`), as background use can only lower what a fresh run would get.
 */
export type Run = {
  id: string
  startedAt: number
  /** per weekly-type kind: the most the run may take it to */
  caps: Record<string, number>
  /** per kind: the % it stood at when the run started */
  start: Record<string, number>
  /** per kind: its reset when the run started; a cap is a % of that week */
  resets: Record<string, number>
  /** the tightest kind, the one the messages name */
  lead: string
  /** the earliest reset among the capped kinds: the cap expires there */
  expiresAt: number
  spread: boolean
  ceiling: number
  /** the stop line: what the endgame lets the run take a weekly limit and the 5 hour window to
   * (absent in runs older code started: STOP_AT_DEFAULT) */
  stopAt?: number
  window?: WindowShare
  /** per kind: what runs used this week (between their start and pause), this run's included */
  spent: Record<string, number>
  /** per kind: what earlier runs this week had used when this one started */
  base?: Record<string, number>
  /** per kind: its % at the last accounting */
  last: Record<string, number>
  /** per kind: when its use last went down within the window and the run's marks moved down with it (see `account`) */
  dropAt?: Record<string, number>
  /** session id -> when it last checked while running */
  active: Record<string, number>
  /** paced by time: when the caps were last compared with a fresh run's */
  raisedAt?: number
  /**
   * the person set this limit on `start`: every cap stands at it, a % of total weekly use. It
   * is hard (never raised, never released in the endgame), and paced to the reset itself.
   */
  limit?: number
  /** set once the run is over: its cap reached, or its week reset */
  over?: 'weekly' | 'expired'
  /** the run this one renewed for a new week (see `advance`): a session with renewal off ends when its run is renewed */
  renewedFrom?: string
  /**
   * per kind: a weekly limit first reported mid-run with under SPARE_FROM % unused (see
   * `withNewKinds`). It holds at its cap as a start would refuse it: no margin release, no endgame.
   */
  held?: Record<string, true>
}

/**
 * `cap`: the lead limit's effective cap now (frozen cap, raised in the endgame or to keep
 * quota from expiring). A cap reached before the endgame pauses ('cap'); only the weekly
 * reset ends a run ('expired'). 'weekly' is kept only to read runs older code wrote.
 */
export type Verdict =
  | { state: 'running'; cap?: number }
  | { state: 'paused'; reason: 'five_hour' | 'share' | 'cap' | 'pace'; until: number; cap?: number }
  | { state: 'over'; reason: 'weekly' | 'expired' | 'replaced' }

export type Refusal = { refuse: string }

/** A session that checked within this long (a long tool call's length) still counts as running. */
export const ACTIVE_MS = 30 * MINUTE

/** Paced by time: the allowance rises in steps this big, and starts this far ahead of the line. */
const PACE_STEP = 1
const PACE_HEADROOM = 1
/** Paced by time: how often the caps are compared with what a fresh run would get. */
const RAISE_EVERY_MS = 5 * HOUR
/**
 * With no 5 hour figures to judge by, the margin is released by time over this last stretch
 * before the endgame, up to ENDGAME_REACH under the stop line: what the last 5 hours can
 * plausibly use (a busy week moved about 1.5 points an hour), so none of the week is stranded.
 */
const MARGIN_RELEASE_MS = 24 * HOUR
const ENDGAME_REACH = 10

export function noSpareReason(a: Assessment): string | undefined {
  if (!a.lead) return 'No weekly limit with a reset is reported, so there is no spare budget.'
  if (!a.hasSpare) {
    const shown = Math.floor(a.lead.unused + 1e-9)
    return `Only ${shown < SPARE_FROM ? shown : `under ${SPARE_FROM}`}% of your weekly limit is forecast to go unused. A spare run needs ${SPARE_FROM}% or more.`
  }
  return undefined
}

/** An existing run a session follows on (a successor, a renewal): not over and its week not reset. */
export const isJoinable = (run: Run | undefined, now: number): run is Run =>
  run !== undefined && run.over !== 'expired' && now < run.expiresAt

/**
 * A run a starting session joins: joinable, and a session is at work in it. A run nobody
 * works in is stale (its cap frozen from an old forecast), so a start freezes a fresh one,
 * which carries over what runs used this week.
 */
export const isLive = (run: Run | undefined, now: number): run is Run =>
  isJoinable(run, now) && Object.values(run.active).some(at => now - at < ACTIVE_MS)

/** A capped limit's own weekly reset: limits can reset at different times (a model-specific week). */
const endOf = (run: Run, kind: string) => run.resets[kind] ?? run.expiresAt

/**
 * The last stretch before one limit's own reset, when its whole remaining spare is usable. A
 * limit run has none: its limit holds to the reset. Each limit by its own reset, so a week
 * resetting in two hours never releases the margin of one with days left.
 */
const isKindEndgame = (run: Run, kind: string, now: number) => run.limit === undefined && now >= endOf(run, kind) - ENDGAME_MS

/**
 * The run's endgame: every limit it caps is in its own last 5 hours. Only then is the even pace
 * off and the 5 hour window open to the stop line, as no limit is left to save the spare for.
 */
export const isEndgame = (run: Run, now: number) => {
  if (run.limit !== undefined) return false
  const kinds = Object.keys(run.caps)
  return kinds.length > 0 ? kinds.every(kind => isKindEndgame(run, kind, now)) : now >= run.expiresAt - ENDGAME_MS
}

/** When the even pace reaches a limit's cap: its endgame, or a limit run's reset. */
const paceEndOf = (run: Run, kind: string) => (run.limit === undefined ? endOf(run, kind) - ENDGAME_MS : endOf(run, kind))

/** The run's stop line. */
export const stopOf = (run: Run) => run.stopAt ?? STOP_AT_DEFAULT

/** A limit held at its cap until its reset (see `withNewKinds`): its endgame cap is not the stop line. */
export const hasHeldKinds = (run: Run) => run.held !== undefined && Object.keys(run.held).length > 0

/** A capped limit's mark has reached the stop line (the run's own view of `isAtStopLine`). */
export const isStopMarked = (run: Run) => Object.keys(run.caps).some(kind => (run.last[kind] ?? 0) >= stopOf(run))

/**
 * A pause that holds background work alone: the even pace, the weekly cap or the person's limit.
 * What the person types goes on through it. The stop line holds them too (the endgame's cap, or a
 * limit the stop line held down), as past it use can spill into paid extra usage, and so does the
 * 5 hour ceiling.
 */
export function isBackgroundHold(run: Run, reason: string | undefined, now: number): boolean {
  if (reason === 'pace' || reason === 'share') return true
  // in the endgame a cap is the stop line, unless a limit is held below it (the stop line itself
  // is then told by the figures: see `isAtStopLine`)
  return reason === 'cap' && (!isEndgame(run, now) || (hasHeldKinds(run) && !isStopMarked(run))) && (run.limit === undefined || run.limit < stopOf(run))
}

/**
 * A weekly limit is at the run's stop line: nothing goes past it, typed or not. Every weekly
 * limit reported counts, one the run has not capped yet included (see `withNewKinds`).
 */
export const isAtStopLine = (run: Run, a: Assessment) =>
  a.weekly.some(w => (!(w.kind in run.caps) || sameWindow(w.resetsAt, run.resets[w.kind])) && w.percentUsed >= stopOf(run))

/**
 * The id of the run that renews for the week a reading shows, from that week's reset (to the
 * hour): sessions renewing at once each work out the same run, and merge into one.
 */
export function renewalId(a: Assessment): string | undefined {
  if (a.weekly.length === 0) return undefined
  const resetsAt = Math.min(...a.weekly.map(w => w.resetsAt))
  return `run-week-${new Date(Math.round(resetsAt / HOUR) * HOUR).toISOString()}`
}

/** The 5 hour windows left before a limit's reset, this one included (as a share counts them). */
function windowsLeft(run: Run, a: Assessment, now: number, kind: string): number {
  const s = a.short
  const startsAt = s && Number.isFinite(s.resetsAt) && s.resetsAt > now ? s.resetsAt - FIVE_HOURS : now
  return Math.max(1, Math.ceil((endOf(run, kind) - startsAt) / FIVE_HOURS))
}

/**
 * A capped limit's cap as it applies now, never below the frozen one. In the endgame: the
 * stop line. Before it, once what one 5 hour window is worth is learned: high enough that
 * the windows left can still reach the stop line, so holding back now wouldn't strand quota.
 * Where no 5 hour limit is reported: rising by time over the last stretch before the endgame.
 */
function effectiveCap(run: Run, a: Assessment, kind: string, now: number): number {
  const frozen = run.caps[kind] ?? 0
  if (run.limit !== undefined || run.held?.[kind]) return frozen
  const stop = stopOf(run)
  if (isKindEndgame(run, kind, now)) return Math.max(frozen, stop)
  const left = windowsLeft(run, a, now, kind)
  if (!a.short) {
    const releasedFrom = endOf(run, kind) - ENDGAME_MS - MARGIN_RELEASE_MS
    if (now <= releasedFrom) return frozen
    return frozen + Math.max(0, stop - ENDGAME_REACH - frozen) * ((now - releasedFrom) / MARGIN_RELEASE_MS)
  }
  const perWindow = a.weekly.find(w => w.kind === kind)?.perWindow
  if (perWindow === undefined) return frozen
  return Math.max(frozen, Math.min(stop, stop - perWindow * (left - 1)))
}

/**
 * Freezes a new run's caps from the assessment, or refuses under SPARE_FROM % unused.
 * `previous`: the last run, whose spare used carries over while it is the same week.
 */
export function startRun(
  a: Assessment,
  now: number,
  settings: RunSettings,
  id: string,
  previous?: Run,
): { run: Run } | Refusal {
  const why = noSpareReason(a)
  if (why) return { refuse: why }
  return { run: freezeRun(a, now, settings, id, a.lead!.kind, w => w.cap, previous) }
}

/** A new run frozen from the assessment, each weekly limit capped at `capOf`. */
export function freezeRun(
  a: Assessment,
  now: number,
  settings: RunSettings,
  id: string,
  lead: string,
  capOf: (w: Assessment['weekly'][number]) => number,
  previous?: Run,
): Run {
  const caps: Record<string, number> = {}
  const start: Record<string, number> = {}
  const resets: Record<string, number> = {}
  const spent: Record<string, number> = {}
  for (const w of a.weekly) {
    caps[w.kind] = capOf(w)
    start[w.kind] = w.percentUsed
    resets[w.kind] = w.resetsAt
    spent[w.kind] = previous && sameWindow(previous.resets[w.kind], w.resetsAt) ? (previous.spent[w.kind] ?? 0) : 0
  }
  return {
    id,
    startedAt: now,
    caps,
    start,
    resets,
    lead,
    expiresAt: Math.min(...Object.values(resets)),
    spread: settings.spread,
    ceiling: settings.ceiling ?? FIVE_HOUR_CEILING,
    stopAt: stopAtOf(settings.stopAt),
    spent,
    base: { ...spent },
    last: { ...start },
    active: {},
  }
}

/**
 * Weekly limits a reading names that the run does not cap yet (a model-specific week first
 * reported mid-run): each is capped from now, as a run starting now would cap it (a limit
 * run: at its limit), its marks set from its figure, with no use counted yet. A spare run
 * whose new limit has no spare left is held at that limit's cap at once, and stays held there
 * (no margin release, no endgame), as a start would have refused it. The other limits'
 * caps, marks and pacing are left as they are. The tightest limit leads.
 */
export function withNewKinds(run: Run, a: Assessment, now: number): Run {
  const added = a.weekly.filter(w => !(w.kind in run.caps) && w.resetsAt > now)
  if (added.length === 0) return run
  const caps = { ...run.caps }
  const start = { ...run.start }
  const resets = { ...run.resets }
  const last = { ...run.last }
  const spent = { ...run.spent }
  const base = { ...run.base }
  const held = { ...run.held }
  for (const w of added) {
    caps[w.kind] = run.limit ?? w.cap
    if (run.limit === undefined && w.unused < SPARE_FROM) held[w.kind] = true
    start[w.kind] = w.percentUsed
    resets[w.kind] = w.resetsAt
    last[w.kind] = w.percentUsed
    spent[w.kind] = 0
    base[w.kind] = 0
  }
  const lead = leadOf(run, a, caps)
  const next: Run = {
    ...run,
    caps,
    start,
    resets,
    last,
    spent,
    base,
    lead,
    expiresAt: Math.min(run.expiresAt, ...added.map(w => w.resetsAt)),
    ...(Object.keys(held).length > 0 ? { held } : {}),
  }
  if (!next.window) return next
  const reach = { ...next.window.reach }
  for (const w of added) reach[w.kind] = reachOf(next, a, w.kind, next.window.resetsAt)
  return { ...next, window: { ...next.window, reach } }
}

/** The tightest capped limit: the least forecast unused (a limit run: the fullest), as a start picks it. */
function leadOf(run: Run, a: Assessment, caps: Record<string, number>): string {
  const reported = a.weekly.filter(w => w.kind in caps)
  if (reported.length === 0) return run.lead
  const order = run.limit !== undefined ? (x: Assessment['weekly'][number], y: Assessment['weekly'][number]) => y.percentUsed - x.percentUsed : (x: Assessment['weekly'][number], y: Assessment['weekly'][number]) => x.unused - y.unused || x.resetsAt - y.resetsAt
  const top = [...reported].sort(order)[0]!
  const current = reported.find(w => w.kind === run.lead)
  return current && order(current, top) <= 0 ? run.lead : top.kind
}

/**
 * A capped limit's use as the run judges it: the current figure, or the run's own mark
 * if that is higher (usage only rises within a window, so a lower figure is stale).
 * Undefined when the limit isn't reported in the run's window.
 */
function usedOf(run: Run, a: Assessment, kind: string): number | undefined {
  const w = a.weekly.find(x => x.kind === kind)
  if (!w || !sameWindow(w.resetsAt, run.resets[kind])) return undefined
  return Math.max(w.percentUsed, run.last[kind] ?? w.percentUsed)
}

/**
 * Raises each cap to what a fresh run would get now, if that is higher; never lowers one, and
 * never past the stop line. Background use raises the measured pace, so it can only lower
 * the fresh figure: a raise comes from the person's own pace leaving more spare. The current
 * window's share is frozen again from the raised caps. Not in the endgame, whose cap is the
 * stop line already.
 */
export function raiseCaps(run: Run, a: Assessment, now: number): Run {
  if (run.limit !== undefined || isEndgame(run, now)) return run
  const caps = { ...run.caps }
  let isRaised = false
  for (const kind of Object.keys(caps)) {
    // a limit held at its cap stays held until its reset, whatever spare a fresh run would see
    if (run.held?.[kind]) continue
    const w = a.weekly.find(x => x.kind === kind)
    if (!w || !sameWindow(w.resetsAt, run.resets[kind])) continue
    const fresh = Math.min(stopOf(run), w.cap)
    if (fresh > caps[kind]!) {
      caps[kind] = fresh
      isRaised = true
    }
  }
  if (!isRaised) return run
  const raised = { ...run, caps }
  const window = run.window && run.window.resetsAt > now ? freezeWindow(raised, a, run.window.resetsAt, run.window.isSynthetic) : run.window
  return { ...raised, window }
}

/**
 * The run with this 5 hour window's share: at the window's first check, the caps raised
 * where a fresh run would get more, and the share frozen from them.
 */
function withWindow(run: Run, a: Assessment, now: number): Run {
  const s = a.short
  const window = run.window
  if (s !== undefined && Number.isFinite(s.resetsAt) && s.resetsAt > now) {
    // the 5 hour window a synthetic slot stood for is reported now: the same window, the same share
    if (window?.isSynthetic && window.resetsAt > now) return { ...run, window: { ...window, resetsAt: s.resetsAt, isSynthetic: false } }
    if (window && sameWindow(window.resetsAt, s.resetsAt)) return run
    const raised = raiseCaps(run, a, now)
    return { ...raised, window: freezeWindow(raised, a, s.resetsAt, false) }
  }
  if (window && window.resetsAt > now) return run
  const raised = raiseCaps(run, a, now)
  return { ...raised, window: freezeWindow(raised, a, now + FIVE_HOURS, true) }
}

/** Paced by time, with no windows to mark it: the caps are raised every so often instead. */
function withRaise(run: Run, a: Assessment, now: number): Run {
  if (now - (run.raisedAt ?? run.startedAt) < RAISE_EVERY_MS) return run
  return { ...raiseCaps(run, a, now), raisedAt: now }
}

/**
 * Where no 5 hour limit is reported, the even pace is by time: each limit may have risen only
 * its share of the way from where the run started to its cap, as the time from the run's
 * start to the endgame (a limit run: the reset) passes. Over it, the run waits for the allowance to climb past the
 * limit's figure: `until` is the time it does, for the limit that takes longest.
 */
function pacedUntil(run: Run, a: Assessment, now: number): number | undefined {
  let until: number | undefined
  for (const kind of Object.keys(run.caps)) {
    // each limit paced to its own reset
    const endAt = paceEndOf(run, kind)
    const span = endAt - run.startedAt
    if (span <= 0) continue
    const used = usedOf(run, a, kind)
    if (used === undefined) continue
    const from = run.start[kind] ?? 0
    const spare = effectiveCap(run, a, kind, now) - from
    if (spare <= 0) continue
    const rise = (spare * Math.max(0, now - run.startedAt)) / span
    const allowed = from + Math.floor(rise / PACE_STEP) * PACE_STEP + PACE_HEADROOM
    if (used < allowed) continue
    const steps = Math.floor((used - from - PACE_HEADROOM) / PACE_STEP) + 1
    const at = Math.min(endAt, run.startedAt + span * ((steps * PACE_STEP) / spare))
    until = Math.max(until ?? 0, at)
  }
  return until
}

function freezeWindow(run: Run, a: Assessment, resetsAt: number, isSynthetic: boolean): WindowShare {
  const reach: Record<string, number> = {}
  for (const kind of Object.keys(run.caps)) reach[kind] = reachOf(run, a, kind, resetsAt)
  return { resetsAt, isSynthetic, reach }
}

/** What one window ending at `resetsAt` may take a limit to: its even share of the spare left, over the windows left before that limit's own reset. */
function reachOf(run: Run, a: Assessment, kind: string, resetsAt: number): number {
  const cap = run.caps[kind] ?? 0
  const left = Math.max(1, Math.ceil((endOf(run, kind) - (resetsAt - FIVE_HOURS)) / FIVE_HOURS))
  const now = usedOf(run, a, kind) ?? run.start[kind] ?? 0
  return Math.min(cap, now + Math.max(0, cap - now) / left)
}

/**
 * Where a run stands now: running, paused (the 5 hour ceiling, this window's share used, ahead
 * of its even pace, or the cap reached) or over (the week reset). Returns the run with this
 * window's share frozen, if this was the window's first check, and its caps raised then where
 * a fresh run would get more (with the pace on; see `raiseCaps`). Only an account that still
 * reports a 5 hour limit has windows: any other is paced by time (`pacedUntil`).
 */
export function checkRun(input: Run, a: Assessment, now: number): { run: Run; verdict: Verdict } {
  if (input.over === 'expired') return { run: input, verdict: { state: 'over', reason: 'expired' } }
  // older code ended a run at its cap: reaching the cap is a pause now, so it lives again
  const older: Run = input.over === 'weekly' ? { ...input, over: undefined } : input
  if (now >= older.expiresAt) return { run: { ...older, over: 'expired' }, verdict: { state: 'over', reason: 'expired' } }
  // a weekly limit first reported now is capped from now on, like the others
  const known = withNewKinds(older, a, now)
  const isEnd = isEndgame(known, now)
  // In the endgame the whole remaining spare is usable: no later window is left to save it
  // for, and a window ending just before the reset would otherwise be held to part of it.
  const paced = a.short ? withWindow : withRaise
  const run = known.spread && !isEnd ? paced(known, a, now) : known
  let atCap: Verdict | undefined
  for (const kind of Object.keys(run.caps)) {
    const w = a.weekly.find(x => x.kind === kind)
    if (!w) continue
    if (!sameWindow(w.resetsAt, run.resets[kind])) return { run: { ...run, over: 'expired' }, verdict: { state: 'over', reason: 'expired' } }
    if (atCap || (usedOf(run, a, kind) ?? 0) < effectiveCap(run, a, kind, now)) continue
    // at the cap: wait for that limit's endgame (or, in it, the reset), the cap rising before
    // then; the run renews at its earliest reset in any case
    const until = Math.min(run.expiresAt, isKindEndgame(run, kind, now) ? endOf(run, kind) : paceEndOf(run, kind))
    atCap = { state: 'paused', reason: 'cap', until, cap: effectiveCap(run, a, run.lead, now) }
  }
  const cap = effectiveCap(run, a, run.lead, now)
  // the 5 hour ceiling comes first: it holds typed prompts too, where the weekly cap holds background work alone
  const s = a.short
  const isShortRunning = s !== undefined && Number.isFinite(s.resetsAt) && s.resetsAt > now
  if (isShortRunning && s.percentUsed >= (isEnd ? stopOf(run) : run.ceiling)) {
    return { run, verdict: { state: 'paused', reason: 'five_hour', until: s.resetsAt, cap } }
  }
  if (atCap) return { run, verdict: atCap }
  if (!run.spread || isEnd) return { run, verdict: { state: 'running', cap } }
  if (!a.short) {
    const until = pacedUntil(run, a, now)
    return { run, verdict: until === undefined ? { state: 'running', cap } : { state: 'paused', reason: 'pace', until, cap } }
  }
  const window = run.window
  if (!window) return { run, verdict: { state: 'running', cap } }
  for (const [kind, frozenReach] of Object.entries(window.reach)) {
    // a limit in its own last 5 hours has no later window to save its spare for
    if (isKindEndgame(run, kind, now)) continue
    // once a window's worth is learned, this window may take at least what the later
    // windows couldn't reach, so nothing is stranded by holding back now: the stop line less
    // what the windows after this one can still use, never past the cap. Not for a limit you
    // set: it is paced to the reset itself, its share held as frozen (see `effectiveCap`)
    const perWindow = run.limit === undefined ? a.weekly.find(w => w.kind === kind)?.perWindow : undefined
    const kindCap = effectiveCap(run, a, kind, now)
    const left = windowsLeft(run, a, now, kind)
    const reach = perWindow === undefined ? frozenReach : Math.min(kindCap, Math.max(frozenReach, stopOf(run) - perWindow * (left - 1)))
    const used = usedOf(run, a, kind)
    if (used !== undefined && used >= reach) {
      return { run, verdict: { state: 'paused', reason: 'share', until: window.resetsAt, cap } }
    }
  }
  return { run, verdict: { state: 'running', cap } }
}

/**
 * A capped limit whose use went down within the run's window (a credit, or a reset that kept
 * its time; see `isDrop`): the run's marks move down with it, so the run keeps the room it
 * had and counts rises from the new figure. A limit you set is a % of total use, so it stays
 * where it is. Without this the old, higher mark would hold the run at its cap until the reset.
 */
export function followDrops(run: Run, a: Assessment, now: number): Run {
  let moved: Run | undefined
  for (const kind of Object.keys(run.caps)) {
    const w = a.weekly.find(x => x.kind === kind)
    const before = run.last[kind]
    if (!w || !sameWindow(w.resetsAt, run.resets[kind]) || before === undefined || !isDrop(before, w.percentUsed)) continue
    moved = dropKind(moved ?? run, kind, w.percentUsed, now)
  }
  return moved ? withinRise(moved) : run
}

/** One limit's marks moved down to `after`, a figure below its mark (see `followDrops`), seen at `at`. */
function dropKind(run: Run, kind: string, after: number, at: number): Run {
  const r = { ...run, start: { ...run.start }, base: { ...run.base }, spent: { ...run.spent }, caps: { ...run.caps }, last: { ...run.last }, dropAt: { ...run.dropAt } }
  const before = r.last[kind] ?? after
  const shift = before - after
  r.start[kind] = Math.max(0, (r.start[kind] ?? before) - shift)
  // what earlier runs this week used is part of where this one started: it is no more than
  // that now, and this run's own use stays its own (none of it becomes another's, or the person's)
  if (r.base[kind] !== undefined) {
    const own = Math.max(0, (r.spent[kind] ?? 0) - r.base[kind]!)
    r.base[kind] = Math.min(r.base[kind]!, r.start[kind]!)
    r.spent[kind] = r.base[kind]! + own
  }
  if (r.limit === undefined && r.caps[kind] !== undefined) r.caps[kind] = Math.max(after, r.caps[kind]! - shift)
  if (r.window?.reach[kind] !== undefined) r.window = { ...r.window, reach: { ...r.window.reach, [kind]: Math.max(after, r.window.reach[kind]! - shift) } }
  r.last[kind] = after
  r.dropAt[kind] = at
  return r
}

/**
 * Counts what the run used and moves the shared mark on. A rise since the last mark is
 * the run's when this session was at work since its own last check (`wasActive`) or
 * another session is: a session at work is one checked during a turn within ACTIVE_MS.
 * Otherwise nobody's background work made it (the person's own, between runs) and it is
 * left out. `staysActive`: this session is doing background work now; false at a turn's
 * end, a pause, an idle check, leaving or a turn the person typed, which still counts the
 * interval that just ended. So a typed turn's use is the person's, and the interval it
 * ends with is settled as theirs before a goal's continuation takes over.
 *
 * Usage is only known in total, so while a run works, the person's own use in another
 * session at the same moment is counted as the run's too.
 */
export function account(run: Run, a: Assessment, sessionId: string, staysActive: boolean, now: number): Run {
  const others = Object.entries(run.active).some(([id, at]) => id !== sessionId && now - at < ACTIVE_MS)
  const wasActive = sessionId in run.active && now - run.active[sessionId]! < ACTIVE_MS
  const counts = wasActive || others
  run = followDrops(run, a, now)
  const spent = { ...run.spent }
  const last = { ...run.last }
  for (const kind of Object.keys(run.caps)) {
    const w = a.weekly.find(x => x.kind === kind)
    if (!w || !sameWindow(w.resetsAt, run.resets[kind])) continue
    const before = last[kind]
    if (counts && before !== undefined && w.percentUsed > before) spent[kind] = (spent[kind] ?? 0) + w.percentUsed - before
    // a figure a little lower than the mark is rounding: the mark never moves back for it (or
    // the next rise would be counted twice)
    last[kind] = before === undefined ? w.percentUsed : Math.max(before, w.percentUsed)
  }
  const active = { ...run.active }
  if (staysActive) active[sessionId] = now
  else delete active[sessionId]
  return withinRise({ ...run, spent, last, active })
}

/**
 * Holds what a run counts to what its limits actually rose while it ran (plus what earlier
 * runs this week carried in): a rise is never counted twice, whatever another writer did to
 * the mark, an older version of this code included.
 */
export function withinRise(run: Run): Run {
  const spent = { ...run.spent }
  for (const kind of Object.keys(spent)) {
    const rose = Math.max(0, (run.last[kind] ?? run.start[kind] ?? 0) - (run.start[kind] ?? 0))
    spent[kind] = Math.min(spent[kind]!, (run.base?.[kind] ?? 0) + rose)
  }
  return { ...run, spent }
}

/**
 * The run several sessions write, merged right before one of them writes its own: `stored`
 * is what is there now, `mine` what this session worked out from an earlier read. Each
 * limit's mark only rises, and what was counted only rises, so a rise counted from one read
 * counts once and none is dropped. Caps only rise, so concurrent raises keep the higher; a
 * window's share keeps the higher reach for each limit. This session changes only its own
 * activity entry. Undefined: another session has since started a newer run, so this
 * session's write is dropped.
 */
export function mergeRuns(latest: Run | undefined, mine: Run, sessionId: string): Run | undefined {
  if (!latest) return mine
  if (latest.id !== mine.id) return mine.startedAt > latest.startedAt ? mine : undefined
  // a limit whose use went down: the side that saw the later drop has the marks that stand
  // for it (see `account`), and the other side's older, higher marks no longer count. A drop
  // this session saw is applied to the stored run as it now stands first, so a rise another
  // session counted meanwhile is moved down with it, not lost
  const dropOf = (r: Run, kind: string) => r.dropAt?.[kind] ?? 0
  let stored = latest
  for (const kind of Object.keys(mine.dropAt ?? {})) {
    const before = latest.last[kind]
    const after = mine.last[kind]
    if (dropOf(mine, kind) > dropOf(latest, kind) && before !== undefined && after !== undefined && isDrop(before, after)) {
      stored = dropKind(stored, kind, after, dropOf(mine, kind))
    }
  }
  const isMineNewer = (kind: string) => dropOf(mine, kind) > dropOf(stored, kind)
  const isStoredNewer = (kind: string) => dropOf(stored, kind) > dropOf(mine, kind)
  // rebased on the same figure (or already as low): the two sides combine as for any limit
  const isRebased = (kind: string) => isMineNewer(kind) && (stored.last[kind] ?? Infinity) <= (mine.last[kind] ?? -Infinity) + DROP_TOLERANCE
  const last: Record<string, number> = { ...stored.last }
  const spent: Record<string, number> = { ...stored.spent }
  const start: Record<string, number> = { ...stored.start }
  const dropAt: Record<string, number> = { ...stored.dropAt }
  const isCombined = (kind: string) => !isStoredNewer(kind) && (!isMineNewer(kind) || isRebased(kind))
  for (const [kind, v] of Object.entries(mine.last)) {
    if (isCombined(kind)) last[kind] = Math.max(last[kind] ?? v, v)
    else if (isMineNewer(kind)) last[kind] = v
  }
  const base: Record<string, number> = { ...stored.base }
  for (const [kind, v] of Object.entries(mine.spent)) {
    if (isCombined(kind)) {
      // what earlier runs used, and what this run used, combine apart: the lower inherited use
      // (a side moved it down for a drop), plus the more this run's own counted on either side
      const bs = stored.base?.[kind]
      const bm = mine.base?.[kind]
      const b = bs === undefined ? bm : bm === undefined ? bs : Math.min(bs, bm)
      if (b === undefined) spent[kind] = Math.max(spent[kind] ?? v, v)
      else {
        base[kind] = b
        spent[kind] = b + Math.max(0, (stored.spent[kind] ?? b) - (bs ?? b), v - (bm ?? b))
      }
    } else if (isMineNewer(kind)) spent[kind] = v
  }
  const caps: Record<string, number> = { ...stored.caps }
  for (const [kind, v] of Object.entries(mine.caps)) {
    if (isCombined(kind)) caps[kind] = Math.max(caps[kind] ?? v, v)
    else if (isMineNewer(kind)) caps[kind] = v
  }
  // a weekly limit this session began capping (see `withNewKinds`) joins the stored run
  const resets: Record<string, number> = { ...stored.resets }
  for (const kind of Object.keys(mine.dropAt ?? {})) {
    if (!isMineNewer(kind)) continue
    dropAt[kind] = dropOf(mine, kind)
    // both rebased on the drop: the lower start and inherited use stand (each side moved its own down)
    const pick = (a: number | undefined, b: number | undefined) => (a === undefined ? b : b === undefined ? a : isRebased(kind) ? Math.min(a, b) : b)
    const st = pick(start[kind], mine.start[kind])
    if (st !== undefined) start[kind] = st
    const bs = pick(base[kind], mine.base?.[kind])
    if (bs !== undefined) base[kind] = bs
  }
  const added = Object.keys(mine.resets).filter(kind => !(kind in stored.resets))
  for (const kind of added) {
    resets[kind] = mine.resets[kind]!
    if (mine.start[kind] !== undefined) start[kind] = mine.start[kind]!
    if (mine.base?.[kind] !== undefined) base[kind] = mine.base[kind]!
  }
  const held = { ...stored.held, ...mine.held }
  const kinds = added.length > 0 ? { resets, base, expiresAt: Math.min(stored.expiresAt, mine.expiresAt), lead: mine.lead, ...(Object.keys(held).length > 0 ? { held } : {}) } : {}
  const active = { ...stored.active }
  if (sessionId in mine.active) active[sessionId] = mine.active[sessionId]!
  else delete active[sessionId]
  let window = stored.window ?? mine.window
  if (stored.window && mine.window && !sameWindow(stored.window.resetsAt, mine.window.resetsAt)) {
    // a later window, or the reported window a synthetic slot stood for
    if (mine.window.resetsAt > stored.window.resetsAt || (stored.window.isSynthetic && !mine.window.isSynthetic)) window = mine.window
  } else if (stored.window && mine.window) {
    // the same window: a share frozen again from raised caps keeps its higher reach
    const reach = { ...stored.window.reach }
    for (const [kind, v] of Object.entries(mine.window.reach)) {
      if (isCombined(kind)) reach[kind] = Math.max(reach[kind] ?? v, v)
      else if (isMineNewer(kind)) reach[kind] = v
    }
    window = { ...stored.window, reach }
  }
  const raisedAt = Math.max(stored.raisedAt ?? 0, mine.raisedAt ?? 0)
  const drops = Object.keys(dropAt).length > 0 ? { dropAt } : {}
  const bases = Object.keys(base).length > 0 ? { base } : {}
  return withinRise({ ...stored, ...kinds, ...bases, caps, last, spent, start, active, window, over: stored.over ?? mine.over, ...drops, ...(raisedAt > 0 ? { raisedAt } : {}) })
}

/** The run's spare budget for its lead limit, in % of that limit. */
export const budgetOf = (run: Run) => Math.max(0, (run.caps[run.lead] ?? 0) - (run.start[run.lead] ?? 0))

/** What this run itself used of its lead limit, earlier runs this week left out. */
export const runSpent = (run: Run) => Math.max(0, (run.spent[run.lead] ?? 0) - (run.base?.[run.lead] ?? 0))

/** What the run used of its spare budget, in % of the budget (0 to 100). */
export function shareUsed(run: Run): number {
  const budget = budgetOf(run)
  return budget > 0 ? Math.min(100, Math.round((runSpent(run) / budget) * 100)) : 0
}

/** What runs used of each limit this week, to leave out of the person's own pace; each
 * limit's figure lasts until that limit's own reset. */
export function skipOf(run: Run | undefined, now: number): Record<string, number> {
  const skip: Record<string, number> = {}
  if (!run) return skip
  for (const [kind, spent] of Object.entries(run.spent)) if (now < (run.resets[kind] ?? 0)) skip[kind] = spent
  return skip
}
