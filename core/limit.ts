import type { Assessment, Weekly } from './spare.ts'
import { stopAtOf } from './spare.ts'
import type { Refusal, Run, RunSettings } from './run.ts'
import { freezeRun, isJoinable, isLive, noSpareReason, startRun } from './run.ts'
import { limitPct } from './text.ts'

// A limit the person sets on `start`: the run works toward it whatever the forecast says, measured
// against total weekly use, and never past it. The adapters parse it here and start runs through `openRun`.

export type StartArgs = { goal: string; limit?: number }

/**
 * What follows `start`: `up to 60%: <goal>`, the goal optional, or a goal alone. Text that only
 * reads like a limit (`up to date docs`, `up to 60 tests pass`) is a goal.
 */
export function parseStart(text: string, command: string): StartArgs | Refusal {
  const t = text.trim()
  const m = /^up\s+to\s+(\S*?)\s*%\s*:?\s*(.*)$/is.exec(t) ?? /^up\s+to\s+(\S*\d\S*?)\s*:\s*(.*)$/is.exec(t)
  if (!m) return { goal: t }
  const n = Number(m[1])
  if (!/^\d+(\.\d+)?$/.test(m[1]!) || n <= 0 || n > 100 || !t.slice(0, m[0].length - m[2]!.length).includes('%')) {
    return { refuse: `"${t.slice(0, m[0].length - m[2]!.length).replace(/[\s:]+$/, '')}" is not a limit: name a percentage from 1 to 100, as in ${command} start up to 60%: <goal>.` }
  }
  return { goal: m[2]!.trim(), limit: n }
}

/** The weekly limit with the least room: the one a limit is measured against first. */
const fullest = (weekly: Weekly[]) => [...weekly].sort((a, b) => b.percentUsed - a.percentUsed)[0]!

/**
 * A limit, as it applies under the stop line (which stays the most any run takes), or why it
 * can't: it must be above what every weekly limit has used.
 */
function limitWithin(a: Assessment, settings: RunSettings, limit: number): { target: number } | Refusal {
  if (!a.lead) return { refuse: noSpareReason(a)! }
  const target = Math.min(limit, stopAtOf(settings.stopAt))
  const top = fullest(a.weekly)
  if (top.percentUsed < target) return { target }
  const asked = target < limit ? `Your stop line of ${target}%` : `A limit of ${target}%`
  return { refuse: `${asked} is at or below what is already used: ${top.kind} is at ${Math.round(top.percentUsed)}%.` }
}

/**
 * Starts a run toward the person's limit: every weekly limit capped there, whether or not any
 * spare is forecast. What earlier runs used this week carries over, as in `startRun`.
 */
export function startLimitRun(a: Assessment, now: number, settings: RunSettings, id: string, limit: number, previous?: Run): { run: Run } | Refusal {
  const within = limitWithin(a, settings, limit)
  if ('refuse' in within) return within
  const run = freezeRun(a, now, settings, id, fullest(a.weekly).kind, () => within.target, previous)
  return { run: { ...run, limit: within.target } }
}

export type OpenRun = {
  /** the limit named on this start, if any */
  limit?: number
  /** the run this session already follows, whose limit it keeps through a plain start */
  ownRunId?: string
  /** this tool's command, for the lines that name it */
  command: string
}

/**
 * The run a starting session works in, joined or newly frozen. There is one run per account, so
 * a limit set here replaces a live run of other terms, and the sessions in it follow it. A plain
 * start stays spare-only: it never joins a live limit run on its own, as that would spend
 * past the spare without being asked.
 */
export function openRun(a: Assessment, run: Run | undefined, now: number, settings: RunSettings, id: string, o: OpenRun): { run: Run; isJoined: boolean } | Refusal {
  const isOwn = isJoinable(run, now) && run.id === o.ownRunId
  const limit = o.limit ?? (isOwn ? run.limit : undefined)
  if (limit !== undefined) {
    const within = limitWithin(a, settings, limit)
    if ('refuse' in within) return within
    if (isJoinable(run, now) && run.limit === within.target && (isOwn || isLive(run, now))) return { run, isJoined: true }
    const started = startLimitRun(a, now, settings, id, limit, run)
    return 'refuse' in started ? started : { run: started.run, isJoined: false }
  }
  if (isLive(run, now)) {
    if (run.limit === undefined) return { run, isJoined: true }
    return { refuse: `A run up to your limit of ${limitPct(run.limit)} is live in another session. ${o.command} start up to ${limitPct(run.limit)}: <goal> joins it.` }
  }
  const started = startRun(a, now, settings, id, run)
  return 'refuse' in started ? started : { run: started.run, isJoined: false }
}
