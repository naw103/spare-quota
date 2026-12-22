import type { Assessment } from './spare.ts'
import { ENDGAME_MS, SPARE_FROM } from './spare.ts'
import type { Run, Verdict } from './run.ts'
import { hasHeldKinds, isBackgroundHold, isEndgame, isStopMarked, runSpent, shareUsed, stopOf } from './run.ts'

const pct = (n: number) => `${Math.round(n)}%`
/** A limit the person named, as they can type it again: never rounded, so `start up to` it joins the same run. */
export const limitPct = (n: number) => `${n}%`
/** unused % as shown: rounded down, so a figure shown at 10% is never under the line */
export const unusedPct = (n: number) => Math.floor(n + 1e-9)

export const clock = (t: number) => new Date(t).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })
const weekday = (t: number) => new Date(t).toLocaleDateString('en-US', { weekday: 'long' })
/** "at 3:40 PM" within a day, "on Wednesday at 3:40 PM" further off */
export const when = (t: number, now: number) => (t - now < 24 * 3_600_000 ? `at ${clock(t)}` : `on ${weekday(t)} at ${clock(t)}`)

/** "until 3:40 PM" within a day, "until Wednesday at 3:40 PM" further off */
const untilTime = (t: number, now: number) => `until ${when(t, now).replace(/^(at|on) /, '')}`

/** The hint shown while spare exists and no run is on: `command` is how to start one. */
export function spareHint(a: Assessment, command: string): string | undefined {
  if (!a.hasSpare || !a.lead) return undefined
  return `${unusedPct(a.lead.unused)}% of your weekly limit will go unused. Start background work with ${command} to use up to ${pct(a.lead.cap)}.`
}

export type RunStatus =
  | Verdict
  | { state: 'waiting'; reason: 'weekly' | 'expired'; until?: number }

/** What the endgame allows: now, or from when. */
export function endgameLine(run: Run, now: number): string {
  if (run.limit !== undefined) return `Your limit of ${pct(run.limit)} holds until the weekly reset ${when(run.expiresAt, now)}.`
  if (hasHeldKinds(run) && isEndgame(run, now)) {
    // each held limit by its own reset
    return Object.keys(run.held!)
      .map(kind => `${kind} first showed up with too little spare, so it holds at its cap until its reset ${when(run.resets[kind] ?? run.expiresAt, now)}.`)
      .join(' ')
  }
  return isEndgame(run, now)
    ? `Last 5 hours before the weekly reset: background work may use up to ${stopOf(run)}%.`
    : `From ${when(run.expiresAt - ENDGAME_MS, now).replace(/^(at|on) /, '')}, the last 5 hours before the weekly reset, background work may use up to ${stopOf(run)}%.`
}

/**
 * A session renewing its run for a new week: waiting for the new week's first figures
 * (pending), or for spare in it (waiting, checked again at `until`).
 */
/** The run's cap rose: the person's own pace this week leaves more spare than when it froze. */
export const raisedLine = (from: number, to: number) =>
  `Spare run cap raised to ${Math.round(to)}% from ${Math.round(from)}%: your pace this week leaves more spare.`

export function renewalLine(
  s: { status: string; until?: number; noFigures?: boolean; heldBy?: { reason: 'five_hour' | 'stop'; kind: string; percent: number } },
  now: number,
): string {
  if (s.status === 'pending') return "Spare run renewing: the week reset, so the new week's cap is set from the next reply's usage figures."
  if (s.heldBy) {
    const what = s.heldBy.reason === 'five_hour' ? `the 5 hour window is at ${pct(s.heldBy.percent)}` : `${s.heldBy.kind} is at the stop line, ${pct(s.heldBy.percent)} used`
    return `Spare run waiting: the week reset, but ${what}, so nothing runs until it resets${s.until !== undefined ? ` ${when(s.until, now)}` : ''}.`
  }
  if (s.noFigures) return "Spare run waiting: the week reset, and the new week's replies carry no usage figures yet. Background work waits until one does; what you type goes through."
  const again = s.until !== undefined ? ` It checks again ${when(s.until, now)}.` : ''
  return `Spare run waiting: the week reset, and under ${SPARE_FROM}% of the new week is forecast unused.${again}`
}

/** A session whose conversation moved to another account, before that account's figures are in. */
export const movedPendingLine = "Spare run moving: this conversation is now answered by another account, so its cap is set from that account's next usage figures."

/** A session whose conversation moved to an account with too little spare. */
export function movedWaitingLine(s: { until?: number }, now: number): string {
  const again = s.until !== undefined ? ` It checks again ${when(s.until, now)}.` : ''
  return `Spare run waiting: this conversation is now answered by another account, and under ${SPARE_FROM}% of that account's week is forecast unused.${again}`
}

const OWN_PROMPTS = 'Your own prompts still go through.'

/** The one line an opted-in session shows. `renews`: the run renews at the weekly reset. */
export function runLine(run: Run, status: RunStatus, now: number, renews = true): string {
  const frozen = run.caps[run.lead] ?? 0
  const cap = 'cap' in status && status.cap !== undefined ? status.cap : frozen
  const stop = stopOf(run)
  switch (status.state) {
    case 'running':
      if (run.limit !== undefined) return `Spare run: up to your limit of ${pct(run.limit)} weekly, ${run.spread ? 'paced to the reset' : 'with the even pace off'}`
      return isEndgame(run, now) ? `Spare run: last 5 hours before the weekly reset, up to ${stop}% weekly` : `Spare run: up to ${pct(cap)} weekly`
    case 'paused':
      if (status.reason === 'cap') {
        const own = isBackgroundHold(run, 'cap', now) ? ` ${OWN_PROMPTS}` : ''
        if (run.limit !== undefined) return `Spare run paused: your limit of ${pct(run.limit)} is reached.${own} It ${renews ? 'renews on spare alone' : 'ends'} at the weekly reset ${when(run.expiresAt, now)}.`
        // a limit held below the stop line pauses at its own cap, in the endgame too
        return isEndgame(run, now) && (!hasHeldKinds(run) || isStopMarked(run))
          ? `Spare run paused: ${stop}% of the weekly limit is used, the most a spare run takes. It ${renews ? 'renews for the new week' : 'ends'} at the weekly reset ${when(run.expiresAt, now)}.`
          : `Spare run paused: the cap of ${pct(cap)} is reached.${own} ${endgameLine(run, now)}`
      }
      if (status.reason === 'pace') {
        return `Spare run paused ${untilTime(status.until, now)} to keep your week even. ${OWN_PROMPTS} ${endgameLine(run, now)}`
      }
      return status.reason === 'five_hour'
        ? `Spare run paused: the 5 hour window is at ${isEndgame(run, now) ? stop : run.ceiling}%. It resumes ${when(status.until, now)}. ${endgameLine(run, now)}`
        : `Spare run paused: this 5 hour window's share of the spare is used. It resumes ${when(status.until, now)}. ${OWN_PROMPTS} ${endgameLine(run, now)}`
    case 'waiting':
      if (status.reason === 'weekly') {
        return `Spare run waiting: the weekly cap of ${pct(frozen)} is reached. The goal resumes once 10% or more of a week is forecast unused.`
      }
      return status.until !== undefined
        ? renewalLine({ status: 'waiting', until: status.until }, now)
        : `Spare run waiting: the week reset. The goal resumes once 10% or more of the new week is forecast unused.`
    case 'over':
      if (status.reason === 'replaced') return 'Spare run stopped: the run this session followed now goes on under terms it was not started with.'
      return status.reason === 'weekly'
        ? `Spare run ended: the weekly cap of ${pct(frozen)} is reached.`
        : `Spare run ended: the week reset, so its cap expired.`
  }
}

/** Why a new prompt is refused in a paused, waiting or ended run's session. */
export function refuseLine(run: Run, status: RunStatus, now: number, offCommand: string, renews = true): string {
  const line = runLine(run, status, now, renews)
  // a hold of background work alone refuses only what nobody typed here (see `isBackgroundHold`)
  if (status.state === 'paused' && isBackgroundHold(run, status.reason, now)) return `${line} Prompts you didn't type wait until then. ${offCommand} turns the spare run off.`
  if (status.state === 'paused') return `${line} New prompts wait until then. ${offCommand} turns the spare run off.`
  if (status.state === 'waiting') return `${line} New prompts wait too. ${offCommand} turns the spare run off.`
  return `${line} ${offCommand} lets you keep working in this session.`
}

/** What a run's budget is called: the spare, or what the person's limit allows. */
export const budgetName = (run: Run) => (run.limit === undefined ? 'spare budget' : 'budget')

export const doneLine = (run: Run) =>
  `Goal done using ${shareUsed(run)}% of ${budgetName(run)} (${pct(runSpent(run))} of your weekly limit).`

/**
 * Said when a run starts toward a limit: how far it can go, and what the forecast says that
 * costs, in plain figures. `clipped`: the limit asked for, when the stop line held it lower.
 */
export function limitLine(run: Run, a: Assessment, now: number, asked?: number): string {
  const limit = run.limit ?? 0
  const lead = a.lead
  const clip = asked !== undefined && asked > limit ? ` (your stop line, not the ${pct(asked)} you named)` : ''
  // with the even pace off, the whole of the limit is usable now (see `spread`)
  const reach = run.spread
    ? `This run can take your weekly use to ${pct(limit)}${clip}, paced evenly to the reset ${when(run.expiresAt, now)}.`
    : `This run can take your weekly use to ${pct(limit)}${clip} before the reset ${when(run.expiresAt, now)}, with the even pace off: all of it is usable now.`
  if (!lead) return reach
  const own = `On your own you are forecast to reach ${pct(Math.min(100, lead.projected))} by then`
  return limit > lead.cap ? `${reach} ${own}, so this run can use quota you will need yourself.` : `${reach} ${own}, which leaves room for it.`
}

/** Said once when a typed prompt goes past the weekly cap or the person's limit. */
export const typedThroughLine = (run: Run, cap: number) =>
  `Your prompt runs; background work stays held at ${run.limit !== undefined ? `your ${pct(run.limit)} limit` : `the ${pct(cap)} weekly cap`}.`

/** Why a typed prompt waits at the stop line, where every other limit lets it through. */
export const stopLineLine = (run: Run, offCommand: string) =>
  `Weekly use is at the stop line of ${stopOf(run)}%, so your own prompts wait too: past it, use can spill into paid extra usage. ${offCommand} turns the spare run off.`

/** How to go past a spare refusal: a limit the person sets. */
export const limitHint = (command: string) => `${command} start up to <n>%: <goal> runs toward a limit you set instead.`

/** The figures `status` shows: the cap a run would set, or the running one. */
export function statusLines(a: Assessment, run: Run | undefined, now: number): string[] {
  const lines: string[] = []
  if (!a.lead) {
    lines.push('No weekly limit with a reset is reported (API-key billing, or no reply yet this session), so there is no spare budget.')
  } else {
    for (const w of a.weekly) {
      lines.push(
        `${w.kind}: ${pct(w.percentUsed)} used, on pace for ${pct(Math.min(100, w.projected))} at the reset ${when(w.resetsAt, now)}, so ${unusedPct(w.unused)}% unused.`,
      )
    }
    if (a.short && Number.isFinite(a.short.resetsAt)) {
      lines.push(`${a.short.kind}: ${pct(a.short.percentUsed)} used, resets ${when(a.short.resetsAt, now)}.`)
    }
    lines.push(
      a.hasSpare
        ? `A spare run would cap background work at ${pct(a.lead.cap)} of the weekly limit.`
        : `Under 10% of the week is forecast unused, so a spare run would be refused.`,
    )
  }
  const perWindow = a.lead?.perWindow
  if (perWindow !== undefined) lines.push(`One full 5 hour window moves the weekly limit about ${pct(perWindow)}.`)
  if (run && now < run.expiresAt) {
    lines.push(endgameLine(run, now))
    if (run.limit !== undefined) lines.push(`Your limit: up to ${pct(run.limit)} of the weekly limit, counted on total use. It can use quota the forecast says you will need yourself.`)
    lines.push(`Spare used this week: ${pct(run.spent[run.lead] ?? 0)} of the weekly limit.`)
  }
  return lines
}
