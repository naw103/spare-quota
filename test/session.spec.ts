import { test } from 'node:test'
import assert from 'node:assert/strict'

import { STOP_AT_DEFAULT, ENDGAME_MS, FIVE_HOURS, HOUR, WEEK, advance, assess, isHeld, isJoinable, isLive, letsTypedThrough, mergeRuns, renewalId, startLimitRun, startRun } from '../core/index.ts'
import type { AdvanceInput, Assessment, Limit, Run, SessionState } from '../core/index.ts'

const NOW = Date.parse('2026-10-25T12:00:00Z')
const iso = (t: number) => new Date(t).toISOString()
const RESET = NOW + WEEK / 3
const weekly = (p: number, reset = RESET): Limit => ({ kind: 'seven_day', percentUsed: p, resetsAt: iso(reset) })
const fiveHour = (p: number, reset = NOW + 2 * HOUR): Limit => ({ kind: 'five_hour', percentUsed: p, resetsAt: iso(reset) })
const PACE = { seven_day: { typical: 60, skip: 0 } }
const SETTINGS = { spread: false }

function input(s: SessionState, limits: Limit[], run: Run | undefined, now = NOW, extra: Partial<AdvanceInput> = {}): AdvanceInput {
  return { s, run, a: assess(limits, now, PACE), now, sessionId: 'a', settings: SETTINGS, hasReading: limits.length > 0, hasReplied: false, isBusy: true, ...extra }
}

function runAt(limits: Limit[]): Run {
  const r = startRun(assess(limits, NOW, PACE), NOW, SETTINGS, 'run-1')
  assert.ok('run' in r)
  return r.run
}

test('pending: stays pending with no reading, then freezes a cap from the first one', () => {
  const s: SessionState = { runId: '', status: 'pending', goal: 'g' }
  const waiting = advance(input(s, [], undefined), 'run-1')
  assert.equal(waiting.s?.status, 'pending')
  const out = advance(input(s, [weekly(40)], undefined), 'run-1')
  assert.equal(out.s?.status, 'running')
  assert.equal(Math.round(out.run!.caps.seven_day!), 70)
  assert.equal(out.isRunChanged, true)
})

test('pending: no reading after a reply means no limit resets: the opt-in drops quietly', () => {
  const out = advance(input({ runId: '', status: 'pending' }, [], undefined, NOW, { hasReplied: true }), 'run-1')
  assert.equal(out.s, null)
  assert.equal(isHeld(null), false)
  assert.match(out.notes[0]!, /^No spare run: No weekly limit with a reset/)
})

test('pending: a reading under 10% unused ends the run and holds the session', () => {
  const tight = [weekly(85, NOW + 24 * HOUR)]
  const out = advance(input({ runId: '', status: 'pending' }, tight, undefined), 'run-1')
  assert.equal(out.s?.status, 'ended')
})

test('a pause that cut a turn resumes it once the window resets', () => {
  const run = runAt([weekly(40), fiveHour(10)])
  const paused = advance(input({ runId: run.id, status: 'running' }, [weekly(45), fiveHour(70)], run), 'x')
  assert.equal(paused.s?.status, 'paused')
  const t = NOW + 3 * HOUR
  const back = advance(input({ ...paused.s!, wasCut: true }, [weekly(45), fiveHour(0, NOW + 7 * HOUR)], paused.run, t, { isBusy: false }), 'x')
  assert.equal(back.s?.status, 'running')
  assert.equal(back.shouldResume, true)
  assert.equal(back.s?.wasCut, false)
  // without a cut turn or a goal there is nothing to pick up
  const idle = advance(input({ ...paused.s! }, [weekly(45), fiveHour(0, NOW + 7 * HOUR)], paused.run, t, { isBusy: false }), 'x')
  assert.equal(idle.shouldResume, false)
})

test('the weekly cap pauses the session until the endgame, then it runs on', () => {
  const run = runAt([weekly(40)])
  const out = advance(input({ runId: run.id, status: 'running' }, [weekly(71)], run), 'x')
  assert.equal(out.s?.status, 'paused')
  assert.equal(out.s?.reason, 'cap')
  assert.equal(out.s?.until, run.expiresAt - ENDGAME_MS)
  const t = run.expiresAt - ENDGAME_MS
  const late = advance(input({ ...out.s!, wasCut: true }, [weekly(71)], out.run, t, { isBusy: false }), 'x')
  assert.equal(late.s?.status, 'running')
  assert.equal(late.s?.cap, STOP_AT_DEFAULT)
  assert.equal(late.shouldResume, true)
})

test('a session older code ended at the weekly cap goes back to its run', () => {
  const run = { ...runAt([weekly(40)]), over: 'weekly' as const }
  const out = advance(input({ runId: run.id, status: 'ended', reason: 'weekly' }, [weekly(71)], run), 'x')
  assert.equal(out.s?.status, 'paused')
  assert.equal(out.s?.reason, 'cap')
  assert.equal(out.run?.over, undefined)
})

test('a goal at its cap pauses, picks up again in the endgame, and renews at the reset', () => {
  const run = runAt([weekly(40)])
  const s: SessionState = { runId: run.id, status: 'running', goal: 'g' }
  const hit = advance(input(s, [weekly(70)], run), 'x')
  assert.equal(hit.s?.status, 'paused')
  assert.equal(hit.s?.reason, 'cap')
  // the endgame: the goal picks up again, though no turn was cut
  const t = run.expiresAt - ENDGAME_MS
  const late = advance(input({ ...hit.s! }, [weekly(70)], hit.run, t, { isBusy: false }), 'run-2')
  assert.equal(late.s?.status, 'running')
  assert.equal(late.shouldResume, true)
  // the reset: the run renews for the new week, with the goal
  const reset = advance(input({ ...late.s! }, [weekly(2, RESET + WEEK)], late.run, RESET + HOUR, { isBusy: false }), 'run-3')
  assert.equal(reset.s?.status, 'running')
  assert.equal(reset.s?.goal, 'g')
  assert.match(reset.s!.runId, /^run-week-/)
})

test('a session joins a newer run another session started', () => {
  const run = runAt([weekly(40)])
  const out = advance(input({ runId: 'old', status: 'running' }, [weekly(41)], run), 'x')
  assert.equal(out.s?.runId, run.id)
  assert.equal(out.s?.status, 'running')
})

// weekly renewal: at the reset the run renews for the new week, until the session is turned off

const NEXT = RESET + WEEK
const AFTER = RESET + 10 * 60_000

test('renewal: at the weekly reset a run with no goal renews, its caps, marks and spent re-frozen', () => {
  const r = startRun(assess([weekly(40)], NOW, PACE), NOW, { spread: true }, 'run-1')
  assert.ok('run' in r)
  const run = { ...r.run, spent: { seven_day: 12 }, last: { seven_day: 52 } }
  const out = advance(input({ runId: run.id, status: 'running' }, [weekly(1, NEXT)], run, AFTER, { settings: { spread: true } }), 'x')
  assert.equal(out.s?.status, 'running')
  const renewed = out.run!
  assert.equal(renewed.id, renewalId(assess([weekly(1, NEXT)], AFTER, PACE)))
  assert.equal(out.s?.runId, renewed.id)
  // the new week's figures: 1% used ten minutes in (a fast start, which the usual 60% week
  // mostly outweighs) is on pace for about 65%, so a cap of about 26%
  assert.equal(Math.round(renewed.caps.seven_day!), 26)
  assert.equal(renewed.start.seven_day, 1)
  assert.equal(renewed.spent.seven_day, 0)
  assert.equal(renewed.resets.seven_day, NEXT)
  // the even pace starts over in the new week
  assert.equal(renewed.startedAt, AFTER)
  assert.equal(renewed.window, undefined)
  assert.deepEqual(out.notes, ['Spare run renewed for the new week: up to 26% weekly.'])
})

test('renewal: before the new week\'s first figures the session stays at work, renewing', () => {
  const run = runAt([weekly(40)])
  const out = advance(input({ runId: run.id, status: 'running' }, [weekly(45)], run, RESET + 60_000), 'x')
  assert.equal(out.s?.status, 'pending')
  assert.equal(out.s?.renewFrom, run.expiresAt)
  assert.equal(isHeld(out.s?.status), false)
  assert.match(out.notes[0]!, /^Spare run renewing: the week reset/)
  const next = advance(input(out.s!, [weekly(1, NEXT)], out.run, AFTER), 'x')
  assert.equal(next.s?.status, 'running')
  assert.equal(next.s?.renewFrom, undefined)
})

test('renewal: under 10% of the new week unused, it waits and looks again each window', () => {
  const run = runAt([weekly(40)])
  const busy = { seven_day: { typical: 95, skip: 0 } }
  const five = fiveHour(5, AFTER + 3 * HOUR)
  const out = advance({ ...input({ runId: run.id, status: 'running' }, [weekly(1, NEXT), five], run, AFTER), a: assess([weekly(1, NEXT), five], AFTER, busy) }, 'x')
  assert.equal(out.s?.status, 'waiting')
  assert.equal(out.s?.until, AFTER + 3 * HOUR)
  assert.equal(isHeld(out.s?.status), true)
  assert.match(out.notes[0]!, /^Spare run waiting: the week reset, and under 10% of the new week is forecast unused\. It checks again at /)
  // within that window nothing is started, even once figures would allow it
  const early = advance(input(out.s!, [weekly(1, NEXT), five], out.run, AFTER + HOUR), 'x')
  assert.equal(early.s?.status, 'waiting')
  assert.deepEqual(early.notes, [])
  // the next window looks again, and the forecast now allows a run
  const t = AFTER + 3 * HOUR + 60_000
  const later = advance(input(early.s!, [weekly(1, NEXT), fiveHour(0, t + 5 * HOUR)], early.run, t), 'x')
  assert.equal(later.s?.status, 'running')
})

test('renewal: two sessions renewing at once converge on one run', () => {
  const run = runAt([weekly(40)])
  const s: SessionState = { runId: run.id, status: 'running' }
  const a = advance(input(s, [weekly(1, NEXT)], run, AFTER), 'run-a')
  // the other session read the old run before the first wrote the new one
  const b = advance(input(s, [weekly(2, NEXT + 60_000)], run, AFTER + 60_000, { sessionId: 'b' }), 'run-b')
  assert.equal(b.run!.id, a.run!.id)
  assert.equal(b.s?.runId, a.s?.runId)
  // the second write merges into the first: one run, the first one's caps, both sessions active
  const merged = mergeRuns(a.run, b.run!, 'b')!
  assert.deepEqual(merged.caps, a.run!.caps)
  assert.deepEqual(Object.keys(merged.active).sort(), ['a', 'b'])
  // a session reading the renewed run joins it
  const c = advance(input(s, [weekly(2, NEXT)], merged, AFTER + 2 * 60_000, { sessionId: 'c' }), 'run-c')
  assert.equal(c.s?.runId, merged.id)
  assert.deepEqual(c.run!.caps, merged.caps)
})

test('renewal off: at the reset the run ends and the session holds, goal or not', () => {
  const run = runAt([weekly(40)])
  for (const goal of [undefined, 'g']) {
    const out = advance(input({ runId: run.id, status: 'running', goal }, [weekly(1, NEXT)], run, AFTER, { settings: { spread: false, renew: false } }), 'x')
    assert.equal(out.s?.status, 'ended')
    assert.equal(out.s?.reason, 'expired')
    assert.deepEqual(out.notes, ['Spare run ended: the week reset, so its cap expired.'])
  }
})

test('renewal from a hold picks the cut work up, so the next reply brings the new week', () => {
  const run = runAt([weekly(40)])
  const held: SessionState = { runId: run.id, status: 'paused', reason: 'cap', until: run.expiresAt, wasCut: true }
  const out = advance(input(held, [weekly(99)], run, RESET + 60_000, { isBusy: false }), 'x')
  assert.equal(out.s?.status, 'pending')
  assert.equal(out.shouldResume, true)
})

// a stale run seen in real use: frozen on Tuesday at 0% used with a 13.6% cap, nobody in it since, while
// the week stands at 21% used with 36% forecast unused (a fresh cap of 47%)

function staleRun(): Run {
  const startedAt = RESET - WEEK
  return {
    id: 'run-stale',
    startedAt,
    caps: { seven_day: 13.598 },
    start: { seven_day: 0 },
    resets: { seven_day: RESET },
    lead: 'seven_day',
    expiresAt: RESET,
    spread: true,
    ceiling: 70,
    stopAt: STOP_AT_DEFAULT,
    window: { resetsAt: startedAt + FIVE_HOURS, isSynthetic: true, reach: { seven_day: 0.3 } },
    spent: { seven_day: 0 },
    base: { seven_day: 0 },
    last: { seven_day: 0 },
    active: {},
  }
}

const nowFigures = (): Assessment => {
  const w = { kind: 'seven_day', percentUsed: 21, projected: 64, unused: 36, resetsAt: RESET, cap: 47 }
  return { weekly: [w], lead: w, hasSpare: true }
}

test('a stale run nobody works in is not joined: a fresh cap is frozen, and the session runs', () => {
  const stale = staleRun()
  assert.equal(isLive(stale, NOW), false)
  const out = advance({ ...input({ runId: '', status: 'pending', goal: 'complete this project' }, [weekly(21)], stale), a: nowFigures() }, 'run-new')
  assert.equal(out.run?.id, 'run-new')
  assert.equal(out.run?.caps.seven_day, 47)
  assert.equal(out.s?.status, 'running')
})

test('a run a session works in is still joined', () => {
  const live = { ...staleRun(), caps: { seven_day: 47 }, active: { b: NOW - 60_000 } }
  const out = advance({ ...input({ runId: '', status: 'pending' }, [weekly(21)], live), a: nowFigures() }, 'run-new')
  assert.equal(out.run?.id, 'run-stale')
  assert.equal(out.s?.status, 'running')
})

test('a session in the stale run: the new window raises its cap to 47%, so it runs, not pauses', () => {
  const s: SessionState = { runId: 'run-stale', status: 'paused', reason: 'cap', until: RESET - ENDGAME_MS }
  const out = advance({ ...input(s, [weekly(21)], staleRun(), NOW, { isBusy: false }), a: nowFigures(), settings: { spread: true } }, 'x')
  assert.equal(out.run?.caps.seven_day, 47)
  assert.equal(out.s?.status, 'running')
  assert.ok(out.notes.includes('Spare run cap raised to 47% from 14%: your pace this week leaves more spare.'))
})

test('a start or join raises the cap within a window too, never lowers it', () => {
  const live = { ...staleRun(), raisedAt: NOW, window: { resetsAt: NOW + HOUR, isSynthetic: true, reach: { seven_day: 13 } }, active: { b: NOW } }
  const s: SessionState = { runId: 'run-stale', status: 'running' }
  const plain = advance({ ...input(s, [weekly(13)], live), a: nowFigures(), settings: { spread: true } }, 'x')
  assert.equal(plain.run?.caps.seven_day, 13.598)
  const started = advance({ ...input(s, [weekly(13)], live, NOW, { isStart: true }), a: nowFigures(), settings: { spread: true } }, 'x')
  assert.equal(started.run?.caps.seven_day, 47)
  assert.ok(started.run!.window!.reach.seven_day! > 13)
  const high = { ...live, caps: { seven_day: 60 } }
  assert.equal(advance({ ...input(s, [weekly(13)], high, NOW, { isStart: true }), a: nowFigures(), settings: { spread: true } }, 'x').run?.caps.seven_day, 60)
})

// a run as older code stored it, past its reset: the live store holds one like this

test('an old stored run past its reset migrates: not joined, and a fresh run freezes', () => {
  const old = { ...staleRun(), expiresAt: NOW - HOUR, resets: { seven_day: NOW - HOUR }, spent: { seven_day: 9 }, last: { seven_day: 75 }, active: { gone: NOW - 2 * WEEK } }
  assert.equal(isLive(old, NOW), false)
  const out = advance(input({ runId: '', status: 'pending' }, [weekly(8)], old, NOW, { settings: { spread: true } }), 'run-new')
  assert.equal(out.run?.id, 'run-new')
  assert.equal(out.run?.spent.seven_day, 0)
  assert.equal(out.s?.status, 'running')
})

test('a session restored into a run that expired while its process was down renews, starting no work', () => {
  const old = { ...staleRun(), expiresAt: NOW - HOUR, resets: { seven_day: NOW - HOUR } }
  const out = advance(input({ runId: old.id, status: 'running', goal: 'g' }, [weekly(1, NOW + WEEK - 10 * 60_000)], old, NOW, { isBusy: false, settings: { spread: true } }), 'x')
  assert.equal(out.s?.status, 'running')
  assert.notEqual(out.run?.id, old.id)
  assert.equal(out.shouldResume, false)
})

test('a share pause older code stored goes over to the even pace', () => {
  const run = { ...runAt([weekly(40)]), spread: true }
  const s: SessionState = { runId: run.id, status: 'paused', reason: 'share', until: NOW + HOUR }
  const out = advance({ ...input(s, [weekly(41)], run, NOW, { isBusy: false }) }, 'x')
  assert.equal(out.s?.reason, 'pace')
  assert.ok(out.s!.until! > NOW)
})


const FAST = { seven_day: { typical: 98, skip: 0 } }
const fast = (s: SessionState, limits: Limit[], run: Run | undefined, now = NOW, extra: Partial<AdvanceInput> = {}): AdvanceInput => ({
  ...input(s, limits, run, now, extra),
  a: assess(limits, now, FAST),
  settings: { spread: true },
  command: '/s',
})

test('a pending limit: waits for a reading, then starts toward it with the forecast said once', () => {
  const s: SessionState = { runId: '', status: 'pending', goal: 'g', limit: 80 }
  assert.equal(advance(fast(s, [], undefined), 'run-1').s?.status, 'pending')
  const out = advance(fast(s, [weekly(65)], undefined), 'run-1')
  assert.equal(out.s?.status, 'running')
  assert.equal(out.s?.limit, 80)
  assert.equal(out.run?.limit, 80)
  assert.match(out.notes[0]!, /^This run can take your weekly use to 80%.*so this run can use quota you will need yourself\.$/)
})

test('a pending limit at or below the first reading ends the session, with why', () => {
  const out = advance(fast({ runId: '', status: 'pending', limit: 60 }, [weekly(65)], undefined), 'run-1')
  assert.equal(out.s?.status, 'ended')
  assert.match(out.notes[0]!, /^No spare run: A limit of 60% is at or below/)
})

test('a plain pending session never joins a live limit run', () => {
  const started = startLimitRun(assess([weekly(65)], NOW, FAST), NOW, { spread: true }, 'run-limit', 80)
  assert.ok('run' in started)
  const live = { ...started.run, active: { other: NOW } }
  const out = advance(fast({ runId: '', status: 'pending' }, [weekly(65)], live), 'run-1')
  assert.equal(out.s?.status, 'ended')
  assert.match(out.notes[0]!, /^No spare run: A run up to your limit of 80%/)
  assert.equal(out.run?.id, 'run-limit')
})

test('a session follows a limit set elsewhere, and is told; the limit ends with the week', () => {
  const plain = runAt([weekly(40)])
  const started = startLimitRun(assess([weekly(65)], NOW, FAST), NOW, { spread: false }, 'run-limit', 80)
  assert.ok('run' in started)
  const followed = advance(input({ runId: plain.id, status: 'running' }, [weekly(65)], started.run), 'x')
  assert.equal(followed.s?.limit, 80)
  assert.deepEqual(followed.notes, ['Another session set a limit: this run now goes up to 80% weekly.'])
  // the reset: the session renews with no limit, and with no spare in the new week it waits
  const t = started.run.expiresAt + HOUR
  const next = weekly(1, t + WEEK - 2 * HOUR)
  const out = advance({ ...fast(followed.s!, [next], followed.run, t), settings: { spread: false } }, 'x')
  assert.equal(out.s?.limit, undefined)
  assert.ok(out.notes.includes('Your limit of 80% ended with the week. The run renews on spare alone.'))
  assert.equal(out.s?.status, 'waiting')
  assert.equal(isJoinable(out.run, t), false)
})

test('letsTypedThrough: the pace, the weekly cap and a limit hold background work alone; the stop line holds everyone', () => {
  const run = runAt([weekly(40)])
  const a = assess([weekly(71)], NOW, PACE)
  const s = (reason: SessionState['reason'], status: SessionState['status'] = 'paused'): SessionState => ({ runId: run.id, status, reason })
  for (const reason of ['pace', 'share', 'cap'] as const) assert.equal(letsTypedThrough(s(reason), run, a, NOW), true, reason)
  // the 5 hour ceiling, a waiting renewal, an ended run, and a session that isn't held
  assert.equal(letsTypedThrough(s('five_hour'), run, a, NOW), false)
  assert.equal(letsTypedThrough(s('expired', 'waiting'), run, a, NOW), false)
  assert.equal(letsTypedThrough(s('weekly', 'ended'), run, a, NOW), false)
  assert.equal(letsTypedThrough(s(undefined, 'running'), run, a, NOW), false)
  assert.equal(letsTypedThrough(null, run, a, NOW), false)
  // the stop line: the endgame's cap, weekly use at the line before it, or a limit the line held down
  const endgame = run.expiresAt - ENDGAME_MS + HOUR
  assert.equal(letsTypedThrough(s('cap'), run, assess([weekly(99)], endgame, PACE), endgame), false)
  assert.equal(letsTypedThrough(s('cap'), run, assess([weekly(99)], NOW, PACE), NOW), false)
  const atLine = startLimitRun(assess([weekly(65)], NOW, FAST), NOW, { spread: true }, 'run-l', 100)
  assert.ok('run' in atLine)
  assert.equal(letsTypedThrough({ runId: 'run-l', status: 'paused', reason: 'cap' }, atLine.run, assess([weekly(98)], NOW, FAST), NOW), false)
  const below = startLimitRun(assess([weekly(65)], NOW, FAST), NOW, { spread: true }, 'run-l', 80)
  assert.ok('run' in below)
  assert.equal(letsTypedThrough({ runId: 'run-l', status: 'paused', reason: 'cap' }, below.run, assess([weekly(85)], NOW, FAST), NOW), true)
})
