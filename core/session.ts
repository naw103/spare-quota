import type { Assessment } from './spare.ts'
import type { Run, RunSettings, Verdict } from './run.ts'
import { account, checkRun, followDrops, isAtStopLine, isBackgroundHold, isJoinable, isLive, noSpareReason, raiseCaps, renewalId, startRun, stopOf } from './run.ts'
import { openRun } from './limit.ts'
import { SAME_WINDOW_MS } from './forecast.ts'
import { FIVE_HOURS } from './limits.ts'
import { FIVE_HOUR_CEILING, stopAtOf } from './spare.ts'
import { limitLine, limitPct, movedPendingLine, movedWaitingLine, raisedLine, renewalLine, runLine } from './text.ts'
import type { RunStatus } from './text.ts'

/** Where one opted-in session stands in the shared run. */
export type SessionState = {
  /** the shared run this session follows ('' while pending) */
  runId: string
  /** the goal condition, if any */
  goal?: string
  /**
   * pending: opted in before any usage reading, the cap set from the first one (renewing: the
   * first one of the new week); waiting: for spare, a renewal (or an older goal) in a week
   * with under SPARE_FROM % unused; ended: no spare at opt-in, or the week reset with renewal
   * off, and the session holds until it is turned off
   */
  status: 'pending' | 'running' | 'paused' | 'waiting' | 'ended'
  /** `replaced`: ended because the run went on under terms this session did not start with */
  reason?: 'five_hour' | 'share' | 'cap' | 'pace' | 'weekly' | 'expired' | 'replaced'
  /** the lead limit's effective cap at the last check (raised in the endgame) */
  cap?: number
  /** when a pause ends (the 5 hour window's reset, or the even pace's next step), or when a waiting renewal checks again */
  until?: number
  /** a pause cut a turn short, so resuming should pick the work up again */
  wasCut?: boolean
  /** renewing for a new week: the reset the last run expired at */
  renewFrom?: number
  /** the limit the person set on `start`: the run's, or the one a pending opt-in will start with */
  limit?: number
  /** the account whose run this session follows ('' the first one seen; see `identify`) */
  account?: string
  /** the weekly reset of the run this session last followed: with renewal off, the session ends there, whoever renews */
  weekEnds?: number
  /**
   * waiting for a renewal's figures: a reply of the new week came in without them, so
   * background work waits for a reply that has them, and what the person types goes through
   */
  noFigures?: boolean
  /**
   * a renewal held by a stop still in force from before the reset: the 5 hour window at its
   * ceiling, or another weekly limit (one resetting later) at the stop line. Nothing runs,
   * typed or not, until it clears at `until` (see `renewalStop`).
   */
  heldBy?: RenewalStop
  /** the adapter's own mark of where the goal's status rows start (Claude Code's transcript), kept through renewals and moves */
  goalSince?: number
}

/** What holds a renewal: a limit of the old week that is still running, at its stop. */
export type RenewalStop = { reason: 'five_hour' | 'stop'; kind: string; percent: number }

/**
 * A stop a renewal must wait behind: the 5 hour window at its ceiling, or a weekly limit whose
 * own window still runs (one resetting after the week that renewed) at the stop line. Each
 * limit is judged by its own reset, never another's. `until`: when the earliest of them clears.
 */
export function renewalStop(a: Assessment, settings: RunSettings, now: number): (RenewalStop & { until: number }) | undefined {
  const short = a.short
  if (short && Number.isFinite(short.resetsAt) && short.resetsAt > now && short.percentUsed >= (settings.ceiling ?? FIVE_HOUR_CEILING)) {
    return { reason: 'five_hour', kind: short.kind, percent: short.percentUsed, until: short.resetsAt }
  }
  const stop = stopAtOf(settings.stopAt)
  const full = a.weekly.filter(w => w.resetsAt > now && w.percentUsed >= stop).sort((x, y) => x.resetsAt - y.resetsAt)[0]
  return full ? { reason: 'stop', kind: full.kind, percent: full.percentUsed, until: full.resetsAt } : undefined
}

/** A paused, waiting or ended session takes no new turn; pending and running ones do. */
export const isHeld = (status: SessionState['status'] | null | undefined) =>
  status === 'paused' || status === 'waiting' || status === 'ended'

// A goal waiting past its weekly cap starts again within the same week only once a new
// cap is this much above the old one: at the cap the forecast leaves about 10% unused by
// design, so a smaller gain is forecast noise. After the weekly reset any room will do.
export const SAME_WEEK_GAIN = 5
const MIN_ROOM = 1

export type AdvanceInput = {
  s: SessionState
  run: Run | undefined
  a: Assessment
  now: number
  sessionId: string
  settings: RunSettings
  /** a usage reading exists (this session's or another's) */
  hasReading: boolean
  /** a reply has come in this session, so a missing reading means no limits at all */
  hasReplied: boolean
  /**
   * a reply came in since this session's last check: a renewal still waiting for the new
   * week's figures after one has had its one step, and background work waits for them
   */
  hasNewReply?: boolean
  /**
   * this session is doing background work now (a step, a tool call); false for an idle or
   * end-of-turn check, and for a turn the person typed: what that uses is theirs, not the run's
   */
  isBusy: boolean
  /** a start, join or resume: the caps rise to what a fresh run would get, where that is higher */
  isStart?: boolean
  /** this tool's command, for the lines that name it */
  command?: string
  /**
   * the session's figures now come from another account than its run's (a tool that moves a
   * conversation between accounts): `run` is that account's, and the session follows it there
   */
  isMoved?: boolean
}

export type AdvanceResult = {
  /** null: the opt-in is dropped (no limit resets, so no spare: stay quiet) */
  s: SessionState | null
  /** the run as it now stands; store it when `isRunChanged` */
  run: Run | undefined
  isRunChanged: boolean
  /** lines worth showing the person once */
  notes: string[]
  /** the session runs again after a hold that cut a turn or held a goal: pick the work up */
  shouldResume: boolean
}

export function statusOf(s: SessionState): RunStatus {
  if (s.status === 'running' || s.status === 'pending') return { state: 'running', cap: s.cap }
  if (s.status === 'ended') return { state: 'over', reason: s.reason === 'expired' || s.reason === 'replaced' ? s.reason : 'weekly' }
  if (s.status === 'paused') {
    const reason = s.reason === 'five_hour' || s.reason === 'cap' || s.reason === 'pace' ? s.reason : 'share'
    return { state: 'paused', reason, until: s.until ?? 0, cap: s.cap }
  }
  return { state: 'waiting', reason: s.reason === 'expired' ? 'expired' : 'weekly', until: s.until }
}

/**
 * Whether a prompt the person typed goes through this session's hold, and their turn runs on
 * through it: a pause that holds background work alone (see `isBackgroundHold`), short of the
 * stop line. A waiting renewal, an ended run and the 5 hour ceiling hold the person too.
 */
export function letsTypedThrough(s: SessionState | null | undefined, run: Run | undefined, a: Assessment, now: number): boolean {
  // a renewal waiting for figures holds background work only, as missing figures judge nothing
  if (s?.status === 'waiting' && s.noFigures) return true
  if (s?.status !== 'paused' || !run || run.id !== s.runId) return false
  return isBackgroundHold(run, s.reason, now) && !isAtStopLine(run, a)
}

/** A session renewing its run for a new week, waiting for the figures or for spare. */
export const isRenewing = (s: SessionState | null | undefined) =>
  s?.renewFrom !== undefined && (s.status === 'pending' || s.status === 'waiting')

/** When a renewal waiting for spare checks again: at the next 5 hour window, or in 5 hours. */
function nextWindow(a: Assessment, now: number): number {
  const s = a.short
  return s && Number.isFinite(s.resetsAt) && s.resetsAt > now ? s.resetsAt : now + FIVE_HOURS
}

/**
 * Moves an opted-in session on against the shared run: resolves a pending opt-in from the
 * first reading, joins a newer run, restarts a waiting goal once the forecast allows, and
 * checks a running or paused one (counting what it used). Pure: the adapter stores what
 * comes back and acts on `notes` and `shouldResume`.
 */
export function advance(input: AdvanceInput, newRunId: string): AdvanceResult {
  const { a, now, sessionId, settings } = input
  const before = input.run
  let run = input.run
  let s: SessionState = { ...input.s }
  const notes: string[] = []
  const renews = settings.renew !== false
  // older code ended or held a session at its weekly cap: the cap pauses now, and the run
  // lives on until the reset, so such a session goes back to it
  if ((s.status === 'ended' || s.status === 'waiting') && s.reason === 'weekly' && run?.id === s.runId && now < run.expiresAt) {
    s = { ...s, status: 'running', reason: undefined }
  }
  if (s.status === 'ended') return { s, run, isRunChanged: false, notes, shouldResume: false }

  if (s.status === 'pending' && s.renewFrom === undefined) {
    if (input.hasReplied && !a.lead) {
      notes.push(`No spare run: ${noSpareReason(a)}`)
      return { s: null, run, isRunChanged: false, notes, shouldResume: false }
    }
    // the first reading is in: join the run a session works in, or freeze one; no reading
    // after a reply means no limit resets (API-key billing), so there is no spare
    if (input.hasReading || input.hasReplied || (isLive(run, now) && s.limit === undefined)) {
      const opened = openRun(a, run, now, settings, newRunId, { limit: s.limit, command: input.command ?? '' })
      if ('run' in opened) {
        run = opened.run
        if (run.limit !== undefined && !opened.isJoined) notes.push(limitLine(run, a, now, s.limit))
        s = { ...s, runId: run.id, status: 'running', limit: run.limit }
      } else if (!a.lead) {
        // no limit resets (API-key billing): nothing spare, nothing to guard, so stay quiet
        notes.push(`No spare run: ${opened.refuse}`)
        return { s: null, run, isRunChanged: false, notes, shouldResume: false }
      } else {
        notes.push(`No spare run: ${opened.refuse}`)
        s = { ...s, status: 'ended', reason: 'weekly' }
      }
    }
    if (s.status !== 'running') return { s, run, isRunChanged: run !== before, notes, shouldResume: false }
  }

  // The week reset under the run: it renews for the new week (from that week's first
  // reading), or, with renewal off, the run ends here and the session holds.
  const expire = (expiredAt: number, endLine: string) => {
    if (s.limit !== undefined && renews) notes.push(`Your limit of ${Math.round(s.limit)}% ended with the week. The run renews on spare alone.`)
    if (renews) s = { runId: '', goal: s.goal, status: 'pending', renewFrom: expiredAt, wasCut: s.wasCut, ...kept(s) }
    else {
      notes.push(endLine)
      s = { ...s, status: 'ended', reason: 'expired', until: undefined, limit: undefined }
    }
  }
  // The conversation moved to another account: its week is another, so the session follows
  // that account's run, or starts one from its figures as a renewal does (at once: its week is running).
  let isMove = false
  const move = () => {
    if (s.limit !== undefined) notes.push(`Your limit of ${Math.round(s.limit)}% was for the account that answered before. The run goes on with this account's spare alone.`)
    s = { runId: '', goal: s.goal, status: 'pending', renewFrom: now - SAME_WINDOW_MS, wasCut: s.wasCut, ...kept(s) }
    isMove = true
  }
  // the run this session would go on in runs toward a limit the person set elsewhere (another
  // account's), or past this session's own limit: it never spends past what it was started with
  const stopFor = (line: string) => {
    notes.push(line)
    s = { ...s, status: 'ended', reason: 'replaced', until: undefined, limit: undefined, heldBy: undefined, noFigures: undefined, renewFrom: undefined }
  }
  const movedToLimit = (r: Run) =>
    stopFor(`Spare run stopped: this conversation is now answered by another account, whose spare run goes up to a limit of ${limitPct(r.limit!)} weekly. ${input.command ?? '/spare-quota'} start up to ${limitPct(r.limit!)} joins it.`)
  const apply = (v: Verdict) => {
    if (v.state === 'running') s = { ...s, status: 'running', reason: undefined, until: undefined, cap: v.cap }
    else if (v.state === 'paused') s = { ...s, status: 'paused', reason: v.reason, until: v.until, cap: v.cap }
  }
  // checks a run and counts what it used: what rose while a session worked is the run's, the
  // step that found it over included; the session stays at work only mid-turn and running.
  // A start, or a 5 hour window's first check, may raise the caps (never lower them).
  const check = (r: Run): Verdict => {
    const followed = followDrops(r, a, now)
    const checked = checkRun(input.isStart ? raiseCaps(followed, a, now) : followed, a, now)
    const from = followed.caps[r.lead] ?? 0
    const to = checked.run.caps[r.lead] ?? 0
    if (Math.round(to) > Math.round(from)) notes.push(raisedLine(from, to))
    run = account(checked.run, a, sessionId, input.isBusy && checked.verdict.state === 'running', now)
    return checked.verdict
  }

  if (s.renewFrom !== undefined) {
    // renewing: below, from the account it moved to if it moved (its own week is running)
    if (input.isMoved) {
      s = { ...s, renewFrom: now - SAME_WINDOW_MS, until: undefined }
      isMove = true
    }
  } else if (s.status === 'waiting') {
    // a goal older code left waiting for spare: join a newer run, or start one once the forecast allows
    if (isJoinable(run, now) && run.id !== s.runId) {
      s = { ...s, runId: run.id, status: 'running', reason: undefined, until: undefined, limit: run.limit }
    } else {
      const lead = a.lead
      const oldCap = run && s.reason === 'weekly' && now < run.expiresAt ? run.caps[lead?.kind ?? ''] : undefined
      const hasRoom =
        lead !== undefined && lead.cap - lead.percentUsed >= MIN_ROOM && (oldCap === undefined || lead.cap >= oldCap + SAME_WEEK_GAIN)
      const started = hasRoom ? startRun(a, now, settings, newRunId, run) : undefined
      if (started && 'run' in started) {
        run = started.run
        s = { ...s, runId: run.id, status: 'running', reason: undefined, until: undefined }
      }
    }
  } else if (!run || run.id !== s.runId) {
    // the run this session followed is gone: join its successor, or treat it as expired
    const isRenewal =
      isJoinable(run, now) &&
      (run.renewedFrom === s.runId || (s.weekEnds !== undefined && (now >= s.weekEnds || run.expiresAt > s.weekEnds + SAME_WINDOW_MS)))
    if (input.isMoved && isJoinable(run, now) && run.limit !== undefined) {
      // the account moved to runs toward a limit someone set: never spend past its spare unasked
      movedToLimit(run)
    } else if (!input.isMoved && !renews && isRenewal) {
      // another session renewed the run for a later week (told by the run itself, or by this
      // session's own week having ended): with renewal off, this session's week is over
      expire(s.weekEnds ?? now, 'Spare run ended: the week reset, so its cap expired.')
    } else if (!input.isMoved && !isRenewal && isJoinable(run, now) && s.limit !== undefined && run.limit === undefined && s.limit < stopOf(run)) {
      // another session's plain start replaced, in the same week, the run this session's limit
      // held: a spare run's cap rises, and in the last 5 hours reaches the stop line, so it
      // cannot keep that limit, and nobody asked here to go past it
      const cmd = input.command ?? '/spare-quota'
      stopFor(`Spare run stopped: another session started a spare run in place of your limit of ${limitPct(s.limit)}, and a spare run can go past it. ${cmd} start up to ${limitPct(s.limit)}: <goal> sets your limit again.`)
    } else if (isJoinable(run, now)) {
      // the newest start sets the run's terms, so say it when that changed this session's limit
      if (input.isMoved) notes.push("Spare run moved with this conversation to the account now answering it, and joined that account's spare run.")
      else if (isRenewal && s.limit !== undefined && run.limit === undefined) notes.push(`Your limit of ${limitPct(s.limit)} ended with the week. The run renews on spare alone.`)
      else if (run.limit !== s.limit) notes.push(run.limit !== undefined ? `Another session set a limit: this run now goes up to ${limitPct(run.limit)} weekly.` : 'Another session started a spare run, so this run no longer has your limit.')
      s = { ...s, runId: run.id, limit: run.limit }
    }
    else if (input.isMoved) move()
    else expire(input.run?.expiresAt ?? now, 'Spare run ended: the week reset, so its cap expired.')
  }

  // a pending session cut short (its own 5 hour window, see the Claude adapter) was held too
  const wasHeld = isHeld(input.s.status) || (input.s.status === 'pending' && input.s.wasCut === true)
  if (s.renewFrom === undefined && s.status !== 'waiting' && s.status !== 'ended' && run && run.id === s.runId) {
    const checked = run
    const v = check(checked)
    if (v.state === 'over') expire(checked.expiresAt, runLine(checked, v, now, false))
    else apply(v)
  }

  let isRenewed = false
  if (isRenewing(s)) {
    // another session's renewal is joined; else the new week's first reading starts it, its
    // id from that week's reset, so sessions renewing at once write one run
    const from = s.renewFrom!
    const lead = a.lead
    let next: Run | undefined
    if (isJoinable(run, now) && run.expiresAt > from + SAME_WINDOW_MS) {
      // the account moved to runs toward a limit someone set there: joined only when asked
      if (isMove && run.limit !== undefined) movedToLimit(run)
      else next = run
    } else if (lead && lead.resetsAt > from + SAME_WINDOW_MS && (s.until === undefined || now >= s.until || s.heldBy !== undefined)) {
      const started = startRun(a, now, settings, renewalId(a) ?? newRunId, run)
      // the run it renews: a session with renewal off that followed it ends here (see above)
      if ('run' in started) next = run && !isMove ? { ...started.run, renewedFrom: run.id } : started.run
      else {
        // under SPARE_FROM % of the new week unused: wait, and look again next window
        const wasWaiting = s.status === 'waiting' && !s.noFigures && s.heldBy === undefined
        s = { ...s, status: 'waiting', reason: 'expired', until: nextWindow(a, now), noFigures: undefined, heldBy: undefined }
        if (!wasWaiting) notes.push(isMove ? movedWaitingLine(s, now) : renewalLine(s, now))
      }
    }
    if (next) {
      run = next
      s = { runId: next.id, goal: s.goal, status: 'running', wasCut: s.wasCut, limit: next.limit, ...kept(s) }
      apply(check(next))
      isRenewed = true
      const cap = Math.round(s.cap ?? next.caps[next.lead] ?? 0)
      notes.push(isMove ? `Spare run moved with this conversation to the account now answering it: up to ${cap}% of that account's week.` : `Spare run renewed for the new week: up to ${cap}% weekly.`)
    } else if (s.status === 'pending' && isRenewing(input.s) && input.s.status === 'pending' && input.hasNewReply) {
      // the step a renewal goes on for has had its reply, and it brought no figures of the
      // new week: nothing more runs unjudged, so background work waits for figures
      s = { ...s, status: 'waiting', reason: 'expired', until: undefined, noFigures: true }
      notes.push(`Spare run waiting: ${isMove ? "the reply from the account now answering carried no figures for its week" : "the new week's first reply carried no usage figures"}, so background work waits until a reply has them. What you type goes through.`)
    }
  }
  if (!isRenewed && isRenewing(s)) {
    // A renewal goes on unjudged for a step only where nothing still in force from before the
    // reset stops it: the 5 hour ceiling, or a weekly limit of its own later reset at the stop line
    const stop = renewalStop(a, settings, now)
    if (stop) {
      const { until, ...heldBy } = stop
      const isNew = s.heldBy?.reason !== heldBy.reason || s.heldBy.kind !== heldBy.kind
      s = { ...s, status: 'waiting', reason: 'expired', until, noFigures: undefined, heldBy }
      if (isNew) notes.push(renewalLine(s, now))
    } else if (s.heldBy !== undefined) {
      // the stop cleared: the renewal goes on, its next reply bringing the new week's figures
      s = { ...s, status: 'pending', reason: undefined, until: undefined, heldBy: undefined }
    }
  }
  if (s.status === 'pending' && s.renewFrom !== undefined && input.s.renewFrom === undefined) notes.push(isMove ? movedPendingLine : renewalLine(s, now))

  let shouldResume = false
  const isGoingOn = s.status === 'running' || (s.status === 'pending' && s.renewFrom !== undefined)
  if (isGoingOn && wasHeld) {
    if (s.status === 'running' && !isRenewed) notes.push(`Spare run resumed: up to ${Math.round(s.cap ?? run?.caps[run.lead] ?? 0)}% weekly.`)
    // a cut turn, or a goal held between turns, has work left to pick up (a renewal's next
    // reply brings the new week's figures)
    if (s.wasCut || s.goal) {
      shouldResume = true
      s = { ...s, wasCut: false }
    }
  }
  // the week this session follows, so a renewal another session makes is told from this week (see renewal off)
  if (run && s.runId === run.id && s.renewFrom === undefined && (s.status === 'running' || s.status === 'paused')) s = { ...s, weekEnds: run.expiresAt }
  const isRunChanged = JSON.stringify(run) !== JSON.stringify(before)
  return { s, run, isRunChanged, notes, shouldResume }
}

/** What a session carries through a renewal or a move: the adapter's goal mark. */
const kept = (s: SessionState): Partial<SessionState> => (s.goalSince !== undefined ? { goalSince: s.goalSince } : {})
