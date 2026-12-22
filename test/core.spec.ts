import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  STOP_AT_DEFAULT,
  ENDGAME_MS,
  FIVE_HOURS,
  HOUR,
  WEEK,
  DROP_TOLERANCE,
  account,
  assess,
  checkRun,
  doneLine,
  dropExpired,
  editQueue,
  followDrops,
  forecast,
  ACTIVE_MS,
  isJoinable,
  isLive,
  median,
  mergeLimits,
  mergeRuns,
  noteRunUse,
  raiseCaps,
  renewalId,
  runLine,
  shareUsed,
  skipOf,
  spareHint,
  startRun,
  stopAtOf,
  trackPace,
  budgetOf,
  isEndgame,
  limitLine,
  openRun,
  parseStart,
  startLimitRun,
} from '../core/index.ts'
import type { Assessment, Limit, PaceStore, Run, RunSettings, Storage, Verdict } from '../core/index.ts'

const NOW = Date.parse('2026-10-25T12:00:00Z')
// a verdict without the effective cap it carries, for comparing its state alone
const plain = (v: Verdict) => {
  const { cap, ...rest } = v as Verdict & { cap?: number }
  void cap
  return rest
}
const iso = (t: number) => new Date(t).toISOString()
// a weekly limit two thirds of the way through its week
const weekly = (percentUsed: number, kind = 'seven_day', left = WEEK / 3): Limit => ({ kind, percentUsed, resetsAt: iso(NOW + left) })
const fiveHour = (percentUsed: number, left = 2 * HOUR): Limit => ({ kind: 'five_hour', percentUsed, resetsAt: iso(NOW + left) })
// at a usual pace of 60%, 40% used two thirds in is on pace for 60%
const PACE = { seven_day: { typical: 60, skip: 0 } }
const WEEK_LATER = NOW + WEEK / 3 + HOUR

function memory(): Storage & { data: Record<string, unknown> } {
  const data: Record<string, unknown> = {}
  return {
    data,
    get: async k => structuredClone(data[k]),
    set: async (k, v) => {
      data[k] = structuredClone(v)
    },
  }
}

function started(limits: Limit[], spread = false, pace = PACE): Run {
  const r = startRun(assess(limits, NOW, pace), NOW, { spread }, 'run-1')
  assert.ok('run' in r, 'refused: ' + ('refuse' in r ? r.refuse : ''))
  return r.run
}

test('forecast: 40% used two thirds in, at a usual 60%, is on pace for 60%', () => {
  const f = forecast(weekly(40), NOW, { typical: 60, skip: 0 })
  assert.ok(f)
  assert.equal(Math.round(f.projected), 60)
  assert.equal(f.status, 'ok')
})

test('forecast: a limit with no reset is idle at 0%', () => {
  assert.equal(forecast({ kind: 'seven_day', percentUsed: 12 }, NOW)?.status, 'idle')
  assert.equal(forecast({ kind: 'spend_limit', percentUsed: 12, resetsAt: iso(NOW + HOUR) }, NOW), null)
})

test('forecast: skip leaves what spare runs used out of the pace', () => {
  const own = forecast(weekly(40), NOW, { typical: 60, skip: 0 })!
  const lessRuns = forecast(weekly(40), NOW, { typical: 60, skip: 20 })!
  assert.ok(lessRuns.projected < own.projected)
})

test('median', () => {
  assert.equal(median([3, 1, 2]), 2)
  assert.equal(median([4, 1, 2, 3]), 2.5)
  assert.equal(median([]), undefined)
})

test('cap: current % + unused % - 10 (40% used, on pace for 60%: cap 70%)', () => {
  const a = assess([weekly(40), fiveHour(20)], NOW, PACE)
  assert.equal(Math.round(a.lead!.unused * 1e6) / 1e6, 40)
  assert.equal(Math.round(a.lead!.cap * 1e6) / 1e6, 70)
  assert.equal(a.hasSpare, true)
  assert.equal(a.short?.percentUsed, 20)
})

test('spare exists from 10% unused, and the hint shows only then', () => {
  // 85% used, a day left: on pace past 90%
  const tight = assess([weekly(85, 'seven_day', 24 * HOUR)], NOW, PACE)
  assert.ok(tight.lead!.unused < 10)
  assert.equal(tight.hasSpare, false)
  assert.equal(spareHint(tight, '/spare-quota start'), undefined)
  const roomy = assess([weekly(40)], NOW, PACE)
  assert.equal(
    spareHint(roomy, '/spare-quota start'),
    '40% of your weekly limit will go unused. Start background work with /spare-quota start to use up to 70%.',
  )
})

test('under 10% unused refuses to start', () => {
  const r = startRun(assess([weekly(85, 'seven_day', 24 * HOUR)], NOW, PACE), NOW, { spread: true }, 'x')
  assert.ok('refuse' in r)
  assert.match(r.refuse, /needs 10% or more/)
})

test('no limit that resets (API-key billing): no spare, refused', () => {
  const a = assess([{ kind: 'seven_day', percentUsed: 0 }], NOW)
  assert.equal(a.lead, undefined)
  assert.equal(a.hasSpare, false)
  assert.equal(spareHint(a, '/spare-quota start'), undefined)
  const r = startRun(a, NOW, { spread: true }, 'x')
  assert.ok('refuse' in r && /no spare budget/.test(r.refuse))
  assert.equal(assess([], NOW).hasSpare, false)
})

test('several weekly limits: each gets its own cap and the tightest leads', () => {
  // the opus limit, 55% two thirds in at a usual 60%, is on pace for about 80.5%: 19.5% unused
  const limits = [weekly(40), weekly(55, 'seven_day_opus')]
  const pace = { seven_day: { typical: 60, skip: 0 }, seven_day_opus: { typical: 60, skip: 0 } }
  const a = assess(limits, NOW, pace)
  assert.equal(a.lead?.kind, 'seven_day_opus')
  assert.equal(Math.round(a.lead!.unused * 10) / 10, 19.5)
  const run = started(limits, false, pace)
  assert.equal(run.lead, 'seven_day_opus')
  assert.equal(Math.round(run.caps.seven_day!), 70)
  assert.equal(Math.round(run.caps.seven_day_opus! * 10) / 10, 64.5)
  // the opus limit reaching its cap ends the run, the other far below its own
  const at = checkRun(run, assess([weekly(45), weekly(64.6, 'seven_day_opus')], NOW + HOUR, pace), NOW + HOUR)
  assert.deepEqual(plain(at.verdict), { state: 'paused', reason: 'cap', until: run.expiresAt - ENDGAME_MS })
})

test('a spare limit beside a tight one: the tightest wins, so no spare', () => {
  const a = assess([weekly(40), weekly(85, 'seven_day_opus', 24 * HOUR)], NOW, PACE)
  assert.equal(a.lead?.kind, 'seven_day_opus')
  assert.equal(a.hasSpare, false)
})

test('the cap freezes at the start and is never recomputed', () => {
  const run = started([weekly(40), fiveHour(10)])
  // background use raised the pace: the forecast now leaves little unused
  const later = assess([weekly(60), fiveHour(30)], NOW + HOUR, { seven_day: { typical: 100, skip: 0 } })
  assert.ok(later.lead!.cap < 70)
  const { run: after, verdict } = checkRun(run, later, NOW + HOUR)
  assert.deepEqual(plain(verdict), { state: 'running' })
  assert.equal(after.caps.seven_day, 70)
})

test('crossing the weekly cap pauses the run until the endgame, then it runs on to 99%', () => {
  const run = started([weekly(40)])
  const { run: after, verdict } = checkRun(run, assess([weekly(70.2)], NOW + HOUR, PACE), NOW + HOUR)
  assert.deepEqual(plain(verdict), { state: 'paused', reason: 'cap', until: run.expiresAt - ENDGAME_MS })
  assert.equal(after.over, undefined)
  assert.equal(isJoinable(after, NOW + HOUR), true)
  // the endgame begins: the same usage runs, under the endgame cap
  const t = run.expiresAt - ENDGAME_MS
  const late = checkRun(after, assess([weekly(70.2)], t, PACE), t)
  assert.deepEqual(late.verdict, { state: 'running', cap: STOP_AT_DEFAULT })
})

test('the 5 hour ceiling pauses alone, until that window resets', () => {
  const run = started([weekly(40), fiveHour(10)])
  const { verdict } = checkRun(run, assess([weekly(45), fiveHour(70)], NOW, PACE), NOW)
  assert.deepEqual(plain(verdict), { state: 'paused', reason: 'five_hour', until: NOW + 2 * HOUR })
  // the weekly cap is untouched: the next window runs again
  const next = checkRun(run, assess([weekly(45), fiveHour(1, 5 * HOUR)], NOW + 3 * HOUR, PACE), NOW + 3 * HOUR)
  assert.deepEqual(plain(next.verdict), { state: 'running' })
})

test('the cap expires at the weekly reset', () => {
  const run = started([weekly(40)])
  assert.deepEqual(plain(checkRun(run, assess([], run.expiresAt), run.expiresAt).verdict), { state: 'over', reason: 'expired' })
  // a reading already in the new week
  const fresh = assess([{ kind: 'seven_day', percentUsed: 2, resetsAt: iso(NOW + WEEK) }], NOW + HOUR, PACE)
  assert.deepEqual(plain(checkRun(run, fresh, NOW + HOUR).verdict), { state: 'over', reason: 'expired' })
  assert.deepEqual(skipOf(run, run.expiresAt), {})
})

test('a second session joins the first run: same caps, no new freeze', () => {
  const run = started([weekly(40)])
  assert.equal(isJoinable(run, NOW + HOUR), true)
  assert.equal(isJoinable(run, run.expiresAt), false)
  assert.equal(isJoinable(undefined, NOW), false)
})

test('even share per 5 hours: each window may add its share of the spare', () => {
  // 40% used, cap 70%, 56 hours left: 12 windows from this one's start (3 hours ago)
  const run = started([weekly(40), fiveHour(10)], true)
  const first = checkRun(run, assess([weekly(40), fiveHour(10)], NOW, PACE), NOW)
  assert.deepEqual(plain(first.verdict), { state: 'running' })
  const share = (70 - 40) / Math.ceil((run.expiresAt - (NOW + 2 * HOUR - FIVE_HOURS)) / FIVE_HOURS)
  assert.equal(first.run.window?.reach.seven_day, Math.round((40 + share) * 10) / 10)
  // past the share: paused until this window resets, far under the 70% ceiling
  const reach = first.run.window!.reach.seven_day!
  const used = checkRun(first.run, assess([weekly(reach), fiveHour(22)], NOW + HOUR, PACE), NOW + HOUR)
  assert.deepEqual(plain(used.verdict), { state: 'paused', reason: 'share', until: NOW + 2 * HOUR })
  // the next window freezes its own share from what is left, any unused share rolled in
  const t = NOW + 2.5 * HOUR
  const next = checkRun(used.run, assess([weekly(reach), fiveHour(0, 4.5 * HOUR)], t, PACE), t)
  assert.deepEqual(plain(next.verdict), { state: 'running' })
  assert.ok(next.run.window!.reach.seven_day! > reach)
  // 2.5 hours passed with none of the person's own use: a fresh run would get more, so the
  // new window raised the cap (never lowered: see the raise tests)
  assert.ok(next.run.caps.seven_day! >= 70)
})

test('even share: off, the run uses the 70% ceiling alone', () => {
  const run = started([weekly(40), fiveHour(10)], false)
  assert.deepEqual(plain(checkRun(run, assess([weekly(60), fiveHour(60)], NOW + HOUR, PACE), NOW + HOUR).verdict), { state: 'running' })
})

test('even share: between the windows of a reported 5 hour limit, 5 hour slots of the run own', () => {
  const between = fiveHour(5, -HOUR)
  const run = started([weekly(40), between], true)
  const first = checkRun(run, assess([weekly(40), between], NOW, PACE), NOW)
  assert.equal(first.run.window?.isSynthetic, true)
  assert.equal(first.run.window?.resetsAt, NOW + FIVE_HOURS)
})

test('spare used: counted while a run runs, never across a pause', () => {
  let run = started([weekly(40)])
  const at = (p: number) => assess([weekly(p)], NOW, PACE)
  const min = 60_000
  run = account(run, at(40), 'a', true, NOW) // at work from here
  run = account(run, at(46), 'a', true, NOW + 10 * min) // +6
  run = account(run, at(48), 'a', false, NOW + 20 * min) // paused: the rise up to the pause is the run's, +2
  run = account(run, at(55), 'a', false, NOW + 3 * HOUR) // idle meanwhile: the person's own, left out
  run = account(run, at(55), 'a', true, NOW + 3 * HOUR + min) // resumed
  run = account(run, at(58), 'a', true, NOW + 3 * HOUR + 10 * min) // +3
  assert.equal(run.spent.seven_day, 11)
  assert.equal(shareUsed(run), 37)
  assert.equal(doneLine(run), 'Goal done using 37% of spare budget (11% of your weekly limit).')
})

test('spare used: a session silent for longer than a long tool call no longer counts', () => {
  let run = started([weekly(40)])
  const at = (p: number) => assess([weekly(p)], NOW, PACE)
  run = account(run, at(40), 'a', true, NOW)
  run = account(run, at(50), 'a', true, NOW + 2 * HOUR) // the person's own use meanwhile
  assert.equal(run.spent.seven_day, 0)
})

test('spare used: two sessions running at once count each rise once', () => {
  let run = started([weekly(40)])
  const at = (p: number) => assess([weekly(p)], NOW, PACE)
  run = account(run, at(40), 'a', true, NOW)
  run = account(run, at(42), 'b', true, NOW + 1000) // b joins while a runs: counted once
  run = account(run, at(44), 'a', true, NOW + 2000)
  run = account(run, at(45), 'b', false, NOW + 3000) // b pauses; a still runs: mark kept
  run = account(run, at(47), 'a', true, NOW + 4000)
  assert.equal(run.spent.seven_day, 7)
})

test('spare used carries over to a new run in the same week', () => {
  const first = { ...started([weekly(40)]), spent: { seven_day: 12 } }
  const r = startRun(assess([weekly(52)], NOW + HOUR, PACE), NOW + HOUR, { spread: true }, 'run-2', first)
  assert.ok('run' in r)
  assert.equal(r.run.spent.seven_day, 12)
  // the new run's own share of its budget starts at nothing
  assert.equal(shareUsed(r.run), 0)
})

test('pace learning: a window final leaves out what spare runs used', async () => {
  const store = memory()
  const old = { kind: 'seven_day', percentUsed: 70, resetsAt: iso(NOW + HOUR) }
  await trackPace(store, [old], NOW, { seven_day: 30 })
  const next = { kind: 'seven_day', percentUsed: 1, resetsAt: iso(NOW + WEEK) }
  const pace = await trackPace(store, [next], NOW + 2 * HOUR)
  assert.equal(pace.seven_day?.typical, 40)
})

test('the lines a session shows', () => {
  const run = started([weekly(40), fiveHour(10)])
  assert.equal(runLine(run, { state: 'running' }, NOW), 'Spare run: up to 70% weekly')
  assert.match(runLine(run, { state: 'paused', reason: 'five_hour', until: NOW + HOUR }, NOW), /5 hour window is at 70%/)
  assert.match(runLine(run, { state: 'waiting', reason: 'weekly' }, NOW), /goal resumes once 10%/)
  for (const line of [runLine(run, { state: 'over', reason: 'expired' }, NOW), doneLine(run)]) assert.ok(!line.includes('\u2014'))
})

// regressions from review

test('the 10% line is judged at full precision: 9.6% unused is refused, and the cap takes no rounding gain', () => {
  // two thirds in at a usual 60%: projected = (15 * used + 60) / 11, so the edge is near 62.3% used
  const at = (used: number) => assess([weekly(used)], NOW, PACE).lead!
  let used = 60
  while (at(used).unused > 9.6) used += 0.01
  const edge = at(used)
  assert.ok(edge.unused < 10 && edge.unused > 9.5)
  assert.equal(edge.cap < edge.percentUsed, true)
  assert.ok('refuse' in startRun(assess([weekly(used)], NOW, PACE), NOW, { spread: true }, 'x'))
  assert.equal(spareHint(assess([weekly(used)], NOW, PACE), '/spare-quota start'), undefined)
  const roomy = at(used - 1.5)
  assert.equal(roomy.cap, roomy.percentUsed + roomy.unused - 10)
})

test('a reported 5 hour window adopts the share its slot froze: no second share', () => {
  const between = fiveHour(5, -HOUR)
  const run = started([weekly(40), between], true)
  const first = checkRun(run, assess([weekly(40), between], NOW, PACE), NOW)
  assert.equal(first.run.window?.isSynthetic, true)
  const reach = first.run.window!.reach.seven_day!
  // usage rises toward the share, then the tool reports the 5 hour window it is in
  const t = NOW + HOUR
  const next = checkRun(first.run, assess([weekly(reach - 0.1), fiveHour(20, 3 * HOUR)], t, PACE), t)
  assert.equal(next.run.window?.isSynthetic, false)
  assert.equal(next.run.window?.reach.seven_day, reach)
  assert.equal(next.run.window?.resetsAt, NOW + 3 * HOUR)
})

test('many small rises add up at full precision', () => {
  let run = started([weekly(40)])
  let p = 40
  run = account(run, assess([weekly(p)], NOW, PACE), 'a', true, NOW)
  for (let i = 1; i <= 25; i++) {
    p += 0.04
    run = account(run, assess([weekly(p)], NOW, PACE), 'a', true, NOW + i * 1000)
  }
  assert.ok(Math.abs(run.spent.seven_day! - 1) < 1e-9)
})

test('idle checks between turns never count the person own use as the run', () => {
  let run = started([weekly(40)])
  const at = (p: number) => assess([weekly(p)], NOW, PACE)
  run = account(run, at(40), 'a', true, NOW) // mid-turn
  run = account(run, at(41), 'a', false, NOW + 60_000) // the turn ends: +1 is the run's
  run = account(run, at(50), 'a', false, NOW + 120_000) // idle timer check: the person's own
  run = account(run, at(60), 'a', false, NOW + 180_000)
  assert.equal(run.spent.seven_day, 1)
})

test('leaving counts the rise since the last check', () => {
  let run = started([weekly(40)])
  run = account(run, assess([weekly(40)], NOW, PACE), 'a', true, NOW)
  run = account(run, assess([weekly(48)], NOW, PACE), 'a', false, NOW + 60_000) // off, or the goal done
  assert.equal(run.spent.seven_day, 8)
  assert.deepEqual(run.active, {})
})

test('what runs used lasts per limit until that limit resets', () => {
  const short = NOW + HOUR
  const run = { ...started([weekly(40, 'seven_day', HOUR), weekly(40, 'seven_day_opus')]), spent: { seven_day: 5, seven_day_opus: 20 } }
  assert.equal(run.expiresAt, short)
  assert.deepEqual(skipOf(run, short + 1), { seven_day_opus: 20 })
})

test('pace learning: a rise counted as the run only after it was read still leaves the final', async () => {
  const store = memory()
  // the person reached 40%; background work takes it to 60% before the run accounts it
  await trackPace(store, [weekly(40)], NOW)
  await trackPace(store, [weekly(60)], NOW + HOUR, { seven_day: 0 })
  await trackPace(store, [weekly(60)], NOW + 2 * HOUR, { seven_day: 20 })
  // the week resets: its final is the person's 40, not 60
  const pace = await trackPace(store, [weekly(1, 'seven_day', WEEK)], WEEK_LATER)
  assert.equal(pace.seven_day?.typical, 40)
})

test('pace learning: the run use counted just before a reset still leaves the final', async () => {
  const store = memory()
  // the person at 40%; background work takes it to 60% and is read before it is counted
  await trackPace(store, [weekly(40)], NOW)
  await trackPace(store, [weekly(60)], NOW + HOUR)
  // the run counts its 20% and records it; no reading comes before the reset
  await noteRunUse(store, { seven_day: 20 }, { seven_day: NOW + WEEK / 3 })
  const pace = await trackPace(store, [weekly(1, 'seven_day', WEEK)], WEEK_LATER)
  assert.equal(pace.seven_day?.typical, 40)
})

test('a lower or stale reading never moves the mark back, so no rise counts twice', () => {
  let run = started([weekly(40)])
  const at = (p: number) => assess([weekly(p)], NOW, PACE)
  run = account(run, at(40), 'a', true, NOW)
  run = account(run, at(45), 'a', true, NOW + 1000) // +5
  run = account(run, at(42), 'a', true, NOW + 2000) // a stale reading, within DROP_TOLERANCE: no drop
  run = account(run, at(46), 'a', true, NOW + 3000) // +1, not +4
  assert.equal(run.spent.seven_day, 6)
  assert.equal(run.last.seven_day, 46)
})

test('limits merge per kind: the higher figure within a window, a newer window over an older', () => {
  const merged = mergeLimits(
    [weekly(56), fiveHour(30)],
    // a session holding older figures: lower weekly, no 5 hour entry
    [weekly(54)],
    // a newer weekly window replaces the old whatever its figure
    [{ kind: 'seven_day_opus', percentUsed: 80, resetsAt: iso(NOW + HOUR) }, { kind: 'seven_day_opus', percentUsed: 3, resetsAt: iso(NOW + WEEK) }],
  )
  const of = (kind: string) => merged.find(l => l.kind === kind)?.percentUsed
  assert.equal(of('seven_day'), 56)
  assert.equal(of('five_hour'), 30)
  assert.equal(of('seven_day_opus'), 3)
  // an older window never replaces a newer one
  assert.equal(mergeLimits([weekly(5, 'seven_day', WEEK)], [weekly(60)])[0]?.percentUsed, 5)
})

test('caps and the window share are judged on the run mark when a figure reads lower', () => {
  const run = { ...started([weekly(40)], true), last: { seven_day: 70.5 } }
  // a stale 60% beside the run's own mark of 70.5%: past the 70% cap
  assert.equal(plain(checkRun(run, assess([weekly(60)], NOW, PACE), NOW).verdict).state, 'paused')
})

// several sessions write one run

test('a run never counts more than its limit rose, even after an older version moved its mark back', () => {
  // as a pre-fix session left it: 11 counted up to 63, then the mark moved back to 61
  let run: Run = { ...started([weekly(52)]), spent: { seven_day: 11 }, last: { seven_day: 61 } }
  run = account(run, assess([weekly(61)], NOW, PACE), 'a', true, NOW)
  run = account(run, assess([weekly(63)], NOW, PACE), 'a', true, NOW + 1000)
  assert.equal(run.spent.seven_day, 11)
})

test('a stale writer keeps the other sessions counted rises, marks and activity', () => {
  const snapshot = started([weekly(61)])
  // another session counted 61 -> 63 and is at work
  const other = account(account(snapshot, assess([weekly(61)], NOW, PACE), 'b', true, NOW), assess([weekly(63)], NOW, PACE), 'b', true, NOW + 1000)
  // this session, idle, worked from the older snapshot
  const mine = account(snapshot, assess([weekly(63)], NOW, PACE), 'a', false, NOW + 1500)
  const merged = mergeRuns(other, mine, 'a')!
  assert.equal(merged.spent.seven_day, other.spent.seven_day)
  assert.equal(merged.last.seven_day, 63)
  assert.ok('b' in merged.active)
  // two sessions counting the same rise from one snapshot count it once
  const a = account(account(snapshot, assess([weekly(61)], NOW, PACE), 'a', true, NOW), assess([weekly(63)], NOW, PACE), 'a', true, NOW + 1000)
  assert.equal(mergeRuns(other, a, 'a')!.spent.seven_day, 2)
})

test('a stale writer never overwrites a newer run another session started', () => {
  const old = started([weekly(40)])
  const newer = { ...old, id: 'run-2', startedAt: old.startedAt + 1000 }
  assert.equal(mergeRuns(newer, old, 'a'), undefined)
  assert.equal(mergeRuns(old, newer, 'a')?.id, 'run-2')
})

// the last 5 hours before the run expires: the whole remaining spare is usable

const shortAt = (p: number, resetsAt: number): Limit => ({ kind: 'five_hour', percentUsed: p, resetsAt: iso(resetsAt) })

test('the window share pauses a run before its last 5 hours', () => {
  const run = started([weekly(40)], true)
  const t = run.expiresAt - 10 * HOUR
  const first = checkRun(run, assess([weekly(40), shortAt(10, t + 2 * HOUR)], t, PACE), t)
  const reach = first.run.window!.reach.seven_day!
  const used = checkRun(first.run, assess([weekly(reach + 0.1), shortAt(20, t + 2 * HOUR)], t + HOUR, PACE), t + HOUR)
  assert.equal(used.verdict.state, 'paused')
})

test('the pause lifts at 5 hours before the reset, even with a share frozen earlier and used', () => {
  const run = started([weekly(40)], true)
  // a window frozen 6 hours before the reset, its share used
  const t = run.expiresAt - 6 * HOUR
  const window = t + 4 * HOUR
  const first = checkRun(run, assess([weekly(40), shortAt(10, window)], t, PACE), t)
  const past = first.run.window!.reach.seven_day! + 1
  assert.equal(checkRun(first.run, assess([weekly(past), shortAt(20, window)], t + 30 * 60_000, PACE), t + 30 * 60_000).verdict.state, 'paused')
  // the same window, now inside the last 5 hours: running
  const late = run.expiresAt - 5 * HOUR
  assert.deepEqual(plain(checkRun(first.run, assess([weekly(past), shortAt(20, window)], late, PACE), late).verdict), { state: 'running' })
})

test('a window ending a minute before the reset no longer halves the spare', () => {
  const run = started([weekly(40)], true)
  // 22:59 to 03:59 with the reset at 04:00: without the rule, 2 windows left, so half the spare
  const windowEnd = run.expiresAt - 60_000
  const opens = windowEnd - 5 * HOUR
  const atOpen = checkRun(run, assess([weekly(40), shortAt(0, windowEnd)], opens, PACE), opens)
  const reach = atOpen.run.window!.reach.seven_day!
  assert.ok(reach < atOpen.run.caps.seven_day!)
  // from 23:00, inside the last 5 hours, usage past the window's share still runs
  const t = run.expiresAt - 5 * HOUR
  assert.deepEqual(plain(checkRun(atOpen.run, assess([weekly(reach + 1), shortAt(30, windowEnd)], t, PACE), t).verdict), { state: 'running' })
})

test('in the endgame the cap and the 5 hour ceiling lift to 99, and the 99 stop holds', () => {
  const run = started([weekly(40)], true)
  const t = run.expiresAt - HOUR
  const five = t + 2 * HOUR
  // past the frozen 70% cap, and the 5 hour window past 70%: both still run
  assert.deepEqual(checkRun(run, assess([weekly(75), shortAt(80, five)], t, PACE), t).verdict, { state: 'running', cap: STOP_AT_DEFAULT })
  // at 99 weekly: paused until the reset, then the run expires
  assert.deepEqual(plain(checkRun(run, assess([weekly(99), shortAt(30, five)], t, PACE), t).verdict), { state: 'paused', reason: 'cap', until: run.expiresAt })
  assert.deepEqual(plain(checkRun(run, assess([], run.expiresAt), run.expiresAt).verdict), { state: 'over', reason: 'expired' })
  // at 99 of the 5 hour window: paused until it resets
  assert.deepEqual(plain(checkRun(run, assess([weekly(80), shortAt(99, five)], t, PACE), t).verdict), { state: 'paused', reason: 'five_hour', until: five })
})

// releasing the margin before the endgame, once a window's worth is learned

// a run with its cap frozen at 80.85%, as in a real run seen, 12 hours before the reset, its
// share for this 5 hour window frozen at an earlier check, at `frozenAt` used (so nothing
// raises the cap here): a third of what was left, 3 windows being left
function margin(perWindow?: number, frozenAt = 70) {
  const base = started([weekly(40)], true)
  const t = base.expiresAt - 12 * HOUR
  const reach = frozenAt + (80.85 - frozenAt) / 3
  const run: Run = { ...base, caps: { seven_day: 80.85 }, window: { resetsAt: t + 2 * HOUR, isSynthetic: false, reach: { seven_day: reach } } }
  // the 5 hour window began 3 hours ago: 15 hours to the reset from its start, 3 windows left
  const short = shortAt(20, t + 2 * HOUR)
  const pace = { seven_day: { typical: 60, skip: 0, ...(perWindow !== undefined ? { perWindow } : {}) } }
  return { run, t, at: (used: number) => assess([weekly(used), short], t, pace) }
}

test('with a learned window worth, the cap rises so the windows left can still reach 99', () => {
  // used 70, 8 points a window, 3 windows left: max(80.85, 99 - 8 * 2) = 83
  const { run, t, at } = margin(8)
  const v = checkRun(run, at(70), t).verdict
  assert.equal(v.state, 'running')
  assert.equal(Math.round((v as { cap: number }).cap * 100) / 100, 83)
  assert.equal(plain(checkRun(run, at(83.1), t).verdict).state, 'paused')
  // the frozen cap stays frozen in the run
  assert.equal(run.caps.seven_day, 80.85)
})

test('this window may then take at least what the later windows could not reach', () => {
  // 3 windows left at 8 a window: this one may take the run to at least 83 - 16 = 67, and the
  // frozen share here would have stopped it earlier
  const { run, t, at } = margin(8, 60)
  const frozen = checkRun(run, at(60), t)
  assert.ok(frozen.run.window!.reach.seven_day! < 67)
  assert.equal(checkRun(frozen.run, at(66.9), t).verdict.state, 'running')
})

test('without a learned window worth, the frozen cap stands until the endgame', () => {
  const { run, t, at } = margin()
  const v = checkRun(run, at(81), t).verdict
  assert.deepEqual(plain(v), { state: 'paused', reason: 'cap', until: run.expiresAt - ENDGAME_MS })
})

test('a window worth is learned from paired rises, trusted from 20 points of 5 hour use', async () => {
  const store = memory()
  const five = (p: number) => shortAt(p, NOW + 2 * HOUR)
  await trackPace(store, [weekly(40), five(0)], NOW)
  let pace = await trackPace(store, [weekly(41), five(10)], NOW + 60_000)
  assert.equal(pace.seven_day?.perWindow, undefined)
  pace = await trackPace(store, [weekly(42.5), five(25)], NOW + 120_000)
  // 25 points of 5 hour use moved the week 2.5 points: a full window is worth 10
  assert.equal(Math.round(pace.seven_day!.perWindow! * 1000) / 1000, 10)
})

test('a run older code ended at its weekly cap lives again until the reset', () => {
  const run = { ...started([weekly(40)]), over: 'weekly' as const }
  assert.equal(isJoinable(run, NOW + HOUR), true)
  const { run: after, verdict } = checkRun(run, assess([weekly(71)], NOW + HOUR, PACE), NOW + HOUR)
  assert.equal(after.over, undefined)
  assert.equal(plain(verdict).state, 'paused')
})

// the stop line: a setting in place of the endgame's 99

test('the stop line takes 90 to 100, and anything else falls back or is held to that', () => {
  assert.equal(stopAtOf(undefined), STOP_AT_DEFAULT)
  assert.equal(stopAtOf('x'), STOP_AT_DEFAULT)
  assert.equal(stopAtOf(95), 95)
  assert.equal(stopAtOf('96'), 96)
  assert.equal(stopAtOf(85), 90)
  assert.equal(stopAtOf(120), 100)
  // a run keeps the line it started with; one older code started has the default
  assert.equal(started([weekly(40)]).stopAt, STOP_AT_DEFAULT)
  const { stopAt, ...older } = started([weekly(40)])
  void stopAt
  assert.equal(checkRun(older, assess([weekly(75)], older.expiresAt - HOUR, PACE), older.expiresAt - HOUR).verdict.state, 'running')
})

test('in the endgame the cap and the 5 hour ceiling lift to the stop line set', () => {
  const r = startRun(assess([weekly(40)], NOW, PACE), NOW, { spread: true, stopAt: 95 }, 'run-1')
  assert.ok('run' in r)
  const run = r.run
  const t = run.expiresAt - HOUR
  const five = t + 2 * HOUR
  assert.deepEqual(checkRun(run, assess([weekly(94), shortAt(80, five)], t, PACE), t).verdict, { state: 'running', cap: 95 })
  assert.deepEqual(plain(checkRun(run, assess([weekly(95), shortAt(30, five)], t, PACE), t).verdict), { state: 'paused', reason: 'cap', until: run.expiresAt })
  assert.deepEqual(plain(checkRun(run, assess([weekly(80), shortAt(95, five)], t, PACE), t).verdict), { state: 'paused', reason: 'five_hour', until: five })
  assert.equal(runLine(run, { state: 'running', cap: 95 }, t), 'Spare run: last 5 hours before the weekly reset, up to 95% weekly')
  assert.match(runLine(run, { state: 'paused', reason: 'cap', until: run.expiresAt, cap: 95 }, t), /^Spare run paused: 95% of the weekly limit is used.* It renews for the new week at the weekly reset/)
  assert.match(runLine(run, { state: 'paused', reason: 'cap', until: run.expiresAt, cap: 95 }, t, false), / It ends at the weekly reset/)
})

test('the margin is released toward the stop line set', () => {
  // used 70, 8 points a window, 3 windows left: max(80.85, 95 - 8 * 2) = 80.85, the frozen cap
  const { run, t, at } = margin(8)
  const low = { ...run, stopAt: 95 }
  assert.equal((checkRun(low, at(70), t).verdict as { cap: number }).cap, 80.85)
  // and with 5 points a window: 95 - 5 * 2 = 85
  const { run: r5, t: t5, at: at5 } = margin(5)
  assert.equal((checkRun({ ...r5, stopAt: 95 }, at5(70), t5).verdict as { cap: number }).cap, 85)
})

test('a renewal id comes from the new week reset, to the hour, so sessions agree on it', () => {
  const at = (minutes: number) => assess([{ kind: 'seven_day', percentUsed: 1, resetsAt: iso(NOW + WEEK + minutes * 60_000) }], NOW, PACE)
  assert.equal(renewalId(at(0)), renewalId(at(2)))
  assert.notEqual(renewalId(at(0)), renewalId(at(7 * 24 * 60)))
  assert.equal(renewalId(assess([], NOW)), undefined)
})

test('the goal queue: listed in order, appended, removed by number and cleared', () => {
  let q = editQueue([], 'first goal', '/spare-quota')
  assert.deepEqual([q.text, q.isAdded], ['Queued as goal 1: first goal', true])
  q = editQueue(q.queue, 'second goal', '/spare-quota')
  q = editQueue(q.queue, 'third goal', '/spare-quota')
  assert.equal(editQueue(q.queue, '', '/spare-quota').text, 'Queued goals:\n1. first goal\n2. second goal\n3. third goal')
  q = editQueue(q.queue, 'remove 2', '/spare-quota')
  assert.deepEqual([q.queue, q.text], [['first goal', 'third goal'], 'Removed goal 2: second goal'])
  assert.equal(editQueue(q.queue, 'remove 5', '/spare-quota').text, 'No goal 5 to remove: the queue has 2.')
  q = editQueue(q.queue, 'clear', '/spare-quota')
  assert.deepEqual([q.queue, q.text], [[], 'Queue cleared (2 goals).'])
  assert.equal(editQueue([], '', '/spare-quota').text, 'No goals queued. /spare-quota queue <goal> adds one.')
})

// a stale run is not joined, and a cap may rise but never fall

// an assessment with the seven_day limit at `used`, forecast to leave `unused` at the reset
function figures(used: number, unused: number, run: Run, short?: { percentUsed: number; resetsAt: number }): Assessment {
  const w = { kind: 'seven_day', percentUsed: used, projected: 100 - unused, unused, resetsAt: run.resets.seven_day!, cap: Math.min(100, used + unused - 10) }
  return { weekly: [w], lead: w, hasSpare: unused >= 10, ...(short ? { short: { kind: 'five_hour', windowMs: FIVE_HOURS, ...short } } : {}) }
}

test('a run nobody works in is not joined on a start; one a session works in is', () => {
  const run = started([weekly(40)])
  assert.equal(isLive(run, NOW + HOUR), false)
  assert.equal(isLive({ ...run, active: { b: NOW } }, NOW + HOUR - ACTIVE_MS - 1), true)
  assert.equal(isLive({ ...run, active: { b: NOW } }, NOW + ACTIVE_MS), false)
  // a successor or a renewal still follows it
  assert.equal(isJoinable(run, NOW + HOUR), true)
})

test('a cap rises at a 5 hour window first check when a fresh run would get more, and never falls', () => {
  const run = started([weekly(40)], true)
  assert.equal(Math.round(run.caps.seven_day!), 70)
  const first = checkRun(run, figures(40, 40, run, { percentUsed: 0, resetsAt: NOW + 5 * HOUR }), NOW)
  assert.equal(first.run.caps.seven_day, 70)
  // later in the same window, a better forecast changes nothing
  assert.equal(checkRun(first.run, figures(41, 50, run, { percentUsed: 5, resetsAt: NOW + 5 * HOUR }), NOW + HOUR).run.caps.seven_day, 70)
  // the next window: a fresh run would get 45 + 45 - 10 = 80, so the cap and the share rise
  const t = NOW + 6 * HOUR
  const next = checkRun(first.run, figures(45, 45, run, { percentUsed: 0, resetsAt: t + 4 * HOUR }), t)
  assert.equal(next.run.caps.seven_day, 80)
  assert.ok(next.run.window!.reach.seven_day! > first.run.window!.reach.seven_day!)
  // a window after that with a worse forecast: the cap holds
  const t2 = t + 5 * HOUR
  assert.equal(checkRun(next.run, figures(50, 20, run, { percentUsed: 0, resetsAt: t2 + 4 * HOUR }), t2).run.caps.seven_day, 80)
  // the stop line stays the ceiling
  assert.equal(raiseCaps({ ...run, stopAt: 95 }, figures(60, 60, run), NOW).caps.seven_day, 95)
})

test('a raise on a start freezes this window share again from the higher cap', () => {
  const run = started([weekly(40)], true)
  const short = { percentUsed: 0, resetsAt: NOW + 5 * HOUR }
  const first = checkRun(run, figures(40, 40, run, short), NOW)
  const raised = raiseCaps(first.run, figures(40, 50, run, short), NOW + HOUR)
  assert.equal(raised.caps.seven_day, 80)
  assert.equal(raised.window!.resetsAt, first.run.window!.resetsAt)
  assert.ok(raised.window!.reach.seven_day! > first.run.window!.reach.seven_day!)
})

test('concurrent raises merge to the higher cap and the higher share', () => {
  const run = started([weekly(40)], true)
  const window = { resetsAt: NOW + 5 * HOUR, isSynthetic: false, reach: { seven_day: 45 } }
  const low = { ...run, caps: { seven_day: 75 }, window }
  const high = { ...run, caps: { seven_day: 80 }, window: { ...window, reach: { seven_day: 48 } } }
  for (const [stored, mine] of [[low, high], [high, low]] as const) {
    const merged = mergeRuns(stored, mine, 'a')!
    assert.equal(merged.caps.seven_day, 80)
    assert.equal(merged.window!.reach.seven_day, 48)
  }
})

// no 5 hour limit reported: the even pace is by time

// a five_hour entry as the live store holds one: its limit gone, its reset days ago
const staleFive = fiveHour(1, -3 * 24 * HOUR)
const DAILY = { seven_day: { typical: 60, skip: 0, perWindow: 28 } }

test('a short window that reset long ago is dropped; one between windows, or a weekly, is kept', () => {
  const between = fiveHour(5, -HOUR)
  assert.deepEqual(dropExpired([staleFive, weekly(8)], NOW), [weekly(8)])
  assert.deepEqual(dropExpired([between, weekly(8)], NOW), [between, weekly(8)])
  assert.deepEqual(dropExpired([{ kind: 'five_hour', percentUsed: 0 }], NOW), [{ kind: 'five_hour', percentUsed: 0 }])
  assert.deepEqual(dropExpired([weekly(8, 'seven_day', -2 * WEEK)], NOW), [weekly(8, 'seven_day', -2 * WEEK)])
})

test('a stale five_hour entry counts for nothing: no window, no stuck window worth', () => {
  const a = assess([staleFive, weekly(40)], NOW, DAILY)
  assert.equal(a.short, undefined)
  assert.equal(a.lead?.perWindow, undefined)
  assert.equal(assess([fiveHour(10), weekly(40)], NOW, DAILY).lead?.perWindow, 28)
})

test('with a stale five_hour entry and no live 5 hour limit, the run paces by time and names a real time', () => {
  // (raisedAt: nothing raises the cap here)
  const run: Run = { ...started([weekly(40)], true), raisedAt: NOW + WEEK }
  const at = (used: number, t: number) => checkRun(run, assess([staleFive, weekly(used)], t, PACE), t)
  const toEndgame = run.expiresAt - ENDGAME_MS - NOW
  // 30 points of spare to give out by the endgame: one point ahead of the line at the start
  assert.equal(at(40.5, NOW).verdict.state, 'running')
  assert.equal(at(40.5, NOW).run.window, undefined)
  const held = at(41, NOW)
  const stepAt = NOW + toEndgame / 30
  assert.deepEqual(plain(held.verdict), { state: 'paused', reason: 'pace', until: stepAt })
  assert.equal(at(41, stepAt - 1).verdict.state, 'paused')
  assert.equal(at(41, stepAt).verdict.state, 'running')
  assert.equal(
    runLine(run, { state: 'paused', reason: 'pace', until: Date.parse('2026-10-25T18:00:00Z'), cap: 70 }, NOW).split('. ')[0],
    `Spare run paused until ${new Date(Date.parse('2026-10-25T18:00:00Z')).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })} to keep your week even`,
  )
  // halfway to the endgame, halfway to the cap, and no 5 hour ceiling: its figure is gone
  const half = NOW + toEndgame / 2
  assert.equal(at(55.5, half).verdict.state, 'running')
  assert.equal(at(56, half).verdict.state, 'paused')
  // the pace off: only the cap holds it
  assert.equal(checkRun({ ...run, spread: false }, assess([weekly(69)], NOW, PACE), NOW).verdict.state, 'running')
})

test('paced by time, the margin is released toward the endgame and the last 5 hours reach the stop line', () => {
  const run: Run = { ...started([weekly(40)], true), raisedAt: NOW + WEEK }
  const capAt = (t: number) => (checkRun(run, assess([weekly(50)], t, PACE), t).verdict as { cap: number }).cap
  const endgameAt = run.expiresAt - ENDGAME_MS
  assert.equal(capAt(endgameAt - 24 * HOUR), run.caps.seven_day)
  assert.equal(Math.round(capAt(endgameAt - 12 * HOUR)), Math.round((run.caps.seven_day! + 89) / 2))
  assert.ok(capAt(endgameAt - 1) > 88.9)
  // the frozen cap itself is untouched: it applies by time
  assert.equal(Math.round(run.caps.seven_day!), 70)
  // the stop line in the endgame, past any pace, and a pause at it
  assert.deepEqual(checkRun(run, assess([weekly(98.5)], endgameAt, PACE), endgameAt).verdict, { state: 'running', cap: STOP_AT_DEFAULT })
  assert.deepEqual(plain(checkRun(run, assess([weekly(99)], endgameAt, PACE), endgameAt).verdict), { state: 'paused', reason: 'cap', until: run.expiresAt })
})

test('paced by time, the caps are compared with a fresh run every 5 hours, and the time merges', () => {
  const run = started([weekly(40)], true)
  assert.equal(checkRun(run, figures(40, 60, run), NOW + 4 * HOUR).run.caps.seven_day, run.caps.seven_day)
  const t = NOW + 5 * HOUR
  const raised = checkRun(run, figures(40, 60, run), t).run
  assert.equal(raised.caps.seven_day, 90)
  assert.equal(raised.raisedAt, t)
  assert.equal(mergeRuns(run, raised, 'a')?.raisedAt, t)
  assert.equal(mergeRuns(raised, run, 'a')?.raisedAt, t)
})


// A limit the person sets: a usual week of 98%, so 65% used two thirds in leaves nothing spare
const FAST = { seven_day: { typical: 98, skip: 0 } }
const noSpare = (used: number, t = NOW, ...more: Limit[]) => assess([weekly(used), ...more], t, FAST)
const limitRun = (used: number, limit: number, settings: RunSettings = { spread: true }, previous?: Run): Run => {
  const r = startLimitRun(noSpare(used), NOW, settings, 'run-limit', limit, previous)
  assert.ok('run' in r)
  return r.run
}

test('parseStart: a limit with or without a goal, a goal that only reads like one, and a bad percentage', () => {
  assert.deepEqual(parseStart('up to 60%: fix the docs', '/s'), { goal: 'fix the docs', limit: 60 })
  assert.deepEqual(parseStart('up to 60%', '/s'), { goal: '', limit: 60 })
  assert.deepEqual(parseStart('Up To 60 % : fix', '/s'), { goal: 'fix', limit: 60 })
  assert.deepEqual(parseStart('up to 60% fix', '/s'), { goal: 'fix', limit: 60 })
  assert.deepEqual(parseStart('up to 72.5%: x', '/s'), { goal: 'x', limit: 72.5 })
  for (const goal of ['fix the docs', '', 'up to date docs', 'up to date', 'up to 60 tests pass', 'bring coverage up to 60%']) {
    assert.deepEqual(parseStart(goal, '/s'), { goal })
  }
  for (const bad of ['up to 0%: x', 'up to 101%: x', 'up to -5%: x', 'up to sixty%: x', 'up to %: x', 'up to 1e2%: x', 'up to 60: x']) {
    const r = parseStart(bad, '/s')
    assert.ok('refuse' in r, bad)
    assert.match(r.refuse, /is not a limit: name a percentage from 1 to 100, as in \/s start up to 60%: <goal>\.$/)
  }
})

test('a limit run starts with no spare forecast, where a plain one is refused', () => {
  const a = noSpare(65)
  assert.equal(a.hasSpare, false)
  assert.ok('refuse' in startRun(a, NOW, { spread: true }, 'x'))
  const run = limitRun(65, 80)
  assert.deepEqual(run.caps, { seven_day: 80 })
  assert.equal(run.limit, 80)
  assert.equal(budgetOf(run), 15)
})

test('a limit run paces evenly to the reset itself, so it reaches the limit no sooner', () => {
  const run: Run = limitRun(65, 80)
  const at = (used: number, t: number) => checkRun(run, noSpare(used, t), t)
  const span = run.expiresAt - NOW
  assert.equal(at(65.5, NOW).verdict.state, 'running')
  const held = at(66, NOW).verdict
  assert.deepEqual(plain(held), { state: 'paused', reason: 'pace', until: NOW + span / 15 })
  // halfway through the time, halfway to the limit
  const half = NOW + span / 2
  assert.equal(at(72.5, half).verdict.state, 'running')
  assert.equal(at(73.5, half).verdict.state, 'paused')
  // the last 5 hours are paced too: nothing jumps to the limit, or past it
  const late = run.expiresAt - ENDGAME_MS + HOUR
  assert.equal(isEndgame(run, late), false)
  assert.equal(at(79.5, late).verdict.state, 'paused')
  const toLimit = at(78.5, late).verdict
  assert.deepEqual(toLimit, { state: 'running', cap: 80 })
})

test('a limit is hard: never raised, never released, and the person\'s own use past it holds the run', () => {
  const run = limitRun(65, 70)
  // a pace that later leaves plenty spare raises a plain run: not this one
  const roomy = assess([weekly(66)], NOW + 6 * HOUR, { seven_day: { typical: 66, skip: 0 } })
  const later = checkRun(run, roomy, NOW + 6 * HOUR)
  assert.equal(later.run.caps.seven_day, 70)
  assert.equal(raiseCaps(run, roomy, NOW + 6 * HOUR), run)
  // own use takes the week past the limit: held until the reset, also in the last 5 hours
  for (const t of [NOW + HOUR, run.expiresAt - HOUR]) {
    assert.deepEqual(plain(checkRun(run, noSpare(71, t), t).verdict), { state: 'paused', reason: 'cap', until: run.expiresAt })
  }
  assert.match(runLine(run, { state: 'paused', reason: 'cap', until: run.expiresAt, cap: 70 }, NOW), /^Spare run paused: your limit of 70% is reached\. Your own prompts still go through\. It renews on spare alone at the weekly reset/)
})

test('a limit is held under the stop line, and refused at or below what is used', () => {
  assert.equal(limitRun(65, 100).limit, STOP_AT_DEFAULT)
  assert.equal(limitRun(65, 95, { spread: true, stopAt: 90 }).limit, 90)
  for (const limit of [65, 64]) {
    const r = startLimitRun(noSpare(65), NOW, { spread: true }, 'x', limit)
    assert.ok('refuse' in r)
    assert.match(r.refuse, /^A limit of \d+% is at or below what is already used: seven_day is at 65%\.$/)
  }
  const stop = startLimitRun(noSpare(92), NOW, { spread: true, stopAt: 90 }, 'x', 95)
  assert.ok('refuse' in stop)
  assert.match(stop.refuse, /^Your stop line of 90% is at or below/)
})

test('a limit measures every weekly limit: the fullest one leads, and a limit below any is refused', () => {
  const other = weekly(75, 'seven_day_opus')
  const a = noSpare(65, NOW, other)
  assert.ok('refuse' in startLimitRun(a, NOW, { spread: true }, 'x', 70))
  const r = startLimitRun(a, NOW, { spread: true }, 'x', 80)
  assert.ok('run' in r)
  assert.deepEqual(r.run.caps, { seven_day: 80, seven_day_opus: 80 })
  assert.equal(r.run.lead, 'seven_day_opus')
})

test('the limit line gives the forecast, and says when the run can use quota the person needs', () => {
  const run = limitRun(65, 80)
  const line = limitLine(run, noSpare(65), NOW, 80)
  assert.match(line, /^This run can take your weekly use to 80%, paced evenly to the reset .*\. On your own you are forecast to reach 98% by then, so this run can use quota you will need yourself\.$/)
  // within what the forecast leaves spare, it says so instead
  const roomy = assess([weekly(40)], NOW, { seven_day: { typical: 60, skip: 0 } })
  const inSpare = startLimitRun(roomy, NOW, { spread: true }, 'x', 55)
  assert.ok('run' in inSpare)
  assert.match(limitLine(inSpare.run, roomy, NOW, 55), /forecast to reach 60% by then, which leaves room for it\.$/)
  assert.match(limitLine(limitRun(65, 100), noSpare(65), NOW, 100), /^This run can take your weekly use to 99% \(your stop line, not the 100% you named\)/)
})

test('openRun: a plain start stays spare-only beside a limit run, and the newest limit sets the run', () => {
  const opts = { command: '/s' }
  const live = { ...limitRun(65, 80), active: { other: NOW } }
  // a plain start never joins a live limit run
  const plainStart = openRun(noSpare(65), live, NOW, { spread: true }, 'new', opts)
  assert.ok('refuse' in plainStart)
  assert.match(plainStart.refuse, /^A run up to your limit of 80% is live in another session\. \/s start up to 80%: <goal> joins it\.$/)
  // the session already in it keeps its limit through a plain start
  const own = openRun(noSpare(65), live, NOW, { spread: true }, 'new', { ...opts, ownRunId: live.id })
  assert.deepEqual('run' in own && [own.run.id, own.isJoined], [live.id, true])
  // the same limit joins; another one replaces the run, what it used carried over
  const same = openRun(noSpare(65), live, NOW, { spread: true }, 'new', { ...opts, limit: 80 })
  assert.deepEqual('run' in same && [same.run.id, same.isJoined], [live.id, true])
  const spentRun = { ...live, spent: { seven_day: 4 } }
  const other = openRun(noSpare(65), spentRun, NOW, { spread: true }, 'new', { ...opts, limit: 75 })
  assert.deepEqual('run' in other && [other.run.id, other.run.limit, other.run.spent.seven_day], ['new', 75, 4])
  // a limit run nobody works in leaves a plain start as it always was: refused with no spare
  const idle = { ...live, active: {} }
  assert.ok('refuse' in openRun(noSpare(65), idle, NOW, { spread: true }, 'new', opts))
  // a limit replaces a live plain run, which goes on being merged by the newest start
  const plainRun = started([weekly(40)], true)
  const replaced = openRun(noSpare(65), { ...plainRun, active: { other: NOW } }, NOW, { spread: true }, 'new', { ...opts, limit: 90 })
  assert.deepEqual('run' in replaced && [replaced.run.limit, replaced.isJoined], [90, false])
})

test('a limit run merges with its limit kept, and a v5 run without one is unchanged', () => {
  const run = limitRun(65, 80)
  assert.equal(mergeRuns(run, { ...run, spent: { seven_day: 2 }, last: { seven_day: 67 } }, 'a')?.limit, 80)
  assert.equal(started([weekly(40)], true).limit, undefined)
})

// use that goes down within a window (a credit, or a reset that kept its time)

test('use going down: a newer figure lower by more than DROP_TOLERANCE takes over; rounding and older figures do not', () => {
  assert.equal(mergeLimits([weekly(98)], [weekly(31)])[0]?.percentUsed, 31)
  assert.equal(mergeLimits([weekly(50)], [weekly(50 - DROP_TOLERANCE)])[0]?.percentUsed, 50)
  // the lower figure read earlier never lowers a newer one
  assert.equal(mergeLimits([weekly(31)], [weekly(98)])[0]?.percentUsed, 98)
})

test('use going down: the forecast follows the new figure, and the window final is the peak after the drop', async () => {
  const store = memory()
  const resetsAt = Date.parse(weekly(0).resetsAt!)
  store.data.pace = { finals: { seven_day: [77, 91] }, windows: { seven_day: { resetsAt, peak: 99, skip: 0 } } }
  // stuck at the old figure, nothing was spare
  assert.equal(assess([weekly(98)], NOW, { seven_day: { typical: 84, skip: 0 } }).hasSpare, false)
  // runs had counted 9 before the drop: that use is no longer in the figure
  const pace = await trackPace(store, [weekly(31)], NOW, { seven_day: 9 })
  const window = () => (store.data.pace as PaceStore).windows.seven_day!
  assert.equal(window().peak, 31)
  assert.equal(window().skip, 0)
  assert.equal(pace.seven_day?.skip, 0)
  const a = assess([weekly(31)], NOW, pace)
  assert.ok(a.hasSpare && a.lead!.unused > 40, `unused ${a.lead?.unused}`)
  // after the drop the week climbs to 45, 3 of it the runs'
  await trackPace(store, [weekly(45)], NOW + HOUR, { seven_day: 12 })
  await noteRunUse(store, { seven_day: 12 }, { seven_day: resetsAt })
  assert.equal(window().peak, 45)
  assert.equal(window().skip, 3)
  // the next week: the final is 45 less the runs' 3, never the bogus 99
  await trackPace(store, [weekly(1, 'seven_day', WEEK + WEEK / 3)], NOW + WEEK / 3 + HOUR)
  assert.deepEqual((store.data.pace as PaceStore).finals.seven_day, [77, 91, 42])
})

test('use going down: the run marks move down with it, and rises count from the new figure', () => {
  const at = (p: number) => assess([weekly(p)], NOW, PACE)
  let run = started([weekly(40)])
  run = account(run, at(40), 'a', true, NOW)
  const before = account(run, at(60), 'a', true, NOW + 1000) // +20
  assert.equal(before.spent.seven_day, 20)
  const dropped = followDrops(before, at(20), NOW + 2000)
  assert.equal(dropped.last.seven_day, 20)
  assert.equal(dropped.start.seven_day, 0)
  // the cap moves down by the drop: the run keeps the 10 points of room it had
  assert.equal(dropped.caps.seven_day, 30)
  assert.equal(plain(checkRun(dropped, at(20), NOW + 2000).verdict).state, 'running')
  // the next rise is counted from 20, not from the old mark of 60
  run = account(dropped, at(25), 'a', true, NOW + 3000)
  assert.equal(run.spent.seven_day, 25)
  assert.equal(run.last.seven_day, 25)
  // account follows the drop itself, too
  assert.equal(account(before, at(20), 'a', true, NOW + 2000).last.seven_day, 20)
  // a limit you set is a % of total use, so it stays where it is
  assert.equal(followDrops({ ...before, limit: 70 }, at(20), NOW + 2000).caps.seven_day, 70)
})

test('use going down: the side that saw the drop wins the merge, whichever wrote first', () => {
  const at = (p: number) => assess([weekly(p)], NOW, PACE)
  const before = account(account(started([weekly(40)]), at(40), 'a', true, NOW), at(60), 'a', true, NOW + 1000)
  const dropped = followDrops(before, at(20), NOW + 2000)
  for (const merged of [mergeRuns(before, dropped, 'a')!, mergeRuns(dropped, account(before, at(62), 'b', true, NOW + 1500), 'b')!]) {
    assert.equal(merged.last.seven_day, 20)
    assert.equal(merged.caps.seven_day, 30)
    assert.equal(merged.start.seven_day, 0)
    assert.ok(merged.spent.seven_day! <= 20)
  }
})
