// Cases from the 2026-12-21 follow-up reviews (C1 to C10, then R6 to R9): freshness after an
// aborted turn, partial and ambiguous account readings, queued prompts, goals after off, a
// renewal behind a 5 hour stop, a pending limit through a second start, a move during renewal,
// a reply with no plan limits while several accounts are known, and (U2 to U6) a pending goal
// whose account is not known yet, a start with no plan limits, and off then start at once;
// (V1 to V5) expired and resetless weeks that tell no account, and a 5 hour hold kept until it resets;
// (W1, W2) such a session's figures never write another account's pace, and its own running week judges it;
// (X1, X2) a model's week still running tells the account beside a general week that has reset.
import { expect, mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { On, SessionRateLimit, SessionUsage } from 'claude-code'


const NOW = Date.parse('2026-10-25T12:00:00Z')
const MIN = 60_000
const HOUR = 60 * MIN
const WEEK = 7 * 24 * HOUR

const iso = (t: number) => new Date(t).toISOString()
// the weekly window two thirds through, the 5 hour one with two hours left
const WEEK_RESET = NOW + WEEK / 3
const FIVE_RESET = NOW + 2 * HOUR
const weekly = (percentUsed: number, resetsAt = WEEK_RESET): SessionRateLimit => ({
  kind: 'seven_day',
  percentUsed,
  resetsAt: iso(resetsAt),
})
const fiveHour = (percentUsed: number, resetsAt = FIVE_RESET): SessionRateLimit => ({
  kind: 'five_hour',
  percentUsed,
  resetsAt: iso(resetsAt),
})
// a usual week of 60%: 40% used two thirds in is on pace for 60%, so the cap is 70%
const PACE = { finals: { seven_day: [60] }, windows: {} }

function usage(rateLimits: SessionRateLimit[]): SessionUsage {
  return { startedAt: NOW - HOUR, context: { window: 1_000_000, tokens: 1000, percent: 0 }, rateLimits }
}

type World = {
  limits: SessionRateLimit[]
  aborts: string[]
  submits: string[]
  goals: string[]
  goalCalls: { sid: string; args: string }[]
  logs: string[]
  /** the transcript's goal_status rows, as grep prints them */
  goalRows: string[]
  clock: ReturnType<typeof mock.clock>
  readStored?: (key: string) => unknown
  /** writes the store as another session would */
  writeStored?: (key: string, value: unknown) => void
}

// What the engine answers beneath the plugin: each hook here stands for it.
function world(
  on: On,
  limits: SessionRateLimit[],
  options: {
    store?: Record<string, unknown>
    sid?: string
    isStoreSlow?: boolean
    beforeStoreSet?: (key: string) => void
    beforeStoreGet?: (key: string) => Promise<void>
  } = {},
): World {
  const w: World = {
    limits,
    aborts: [],
    submits: [],
    goals: [],
    goalCalls: [],
    logs: [],
    goalRows: [],
    clock: mock.clock(on, { now: NOW }),
  }
  if (options.isStoreSlow || options.beforeStoreGet) {
    const store = slowStore(on, { pace: PACE, ...options.store }, options.beforeStoreGet, options.beforeStoreSet)
    w.readStored = store.read
    w.writeStored = store.write
  } else mock.store(on, { pace: PACE, ...options.store })
  mock.env(on, { HOME: '/home/t' })
  on('session.start', (_$, e) => ({ cwd: e.cwd }))
  on('session.usage', () => ({ value: usage(w.limits) }))
  on('session.id', () => ({ value: options.sid ?? 'session-a' }) as never)
  on('session.root', () => ({ value: '/work' }) as never)
  on('fs.exists', () => ({ value: true }) as never)
  on('command.register', (_$, e) => ({ value: { command: e.name } }))
  on('command.run', (_$, e) => {
    if (e.command === 'goal') w.goals.push(e.args)
    if (e.command === "goal") w.goalCalls.push({ sid: options.sid ?? "session-a", args: e.args })
    return { text: '' }
  })
  on('process.run', () => ({ value: { exitCode: 0, stdout: w.goalRows.join('\n') + '\n', stderr: '' } }) as never)
  on('ui.log', (_$, e) => {
    w.logs.push(e.text)
    return { value: undefined }
  })
  // the engine draws the footer from its props, so an added mode shows
  on('ui.render', { component: 'SessionMode' }, ($, e) => {
    const { Text } = $.ui.resolve(e)
    return <Text>{e.props.modes.join(' · ')}</Text>
  })
  on('ui.render', () => ({ type: 'Box', props: {}, children: [] }) as never)
  on('prompt.submit', (_$, e) => {
    w.submits.push(e.text)
    return { text: e.text }
  })
  on('turn.start', (_$, e) => ({ turnId: e.turnId }))
  on('turn.abort', (_$, e) => {
    w.aborts.push(e.turnId)
    return { value: undefined } as never
  })
  on('turn.step', async function* (_$, e) {
    return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: 'end_turn', usage: null } as never
  })
  on('turn.complete', (_$, e) => ({ text: e.answer }))
  on('classic.Stop', () => ({}) as never)
  return w
}

// a store whose every call takes many turns of the event loop to answer
function slowStore(
  on: On,
  entries: Record<string, unknown>,
  beforeGet?: (key: string) => Promise<void>,
  beforeSet?: (key: string) => void,
) {
  const data = new Map<string, unknown>(Object.entries(entries))
  const slow = async () => {
    for (let i = 0; i < 200; i++) await Promise.resolve()
  }
  on('store.get', async (_$, e) => {
    await beforeGet?.(e.key)
    await slow()
    return { value: structuredClone(data.get(e.key)) } as never
  })
  on('store.set', async (_$, e) => {
    await slow()
    beforeSet?.(e.key)
    data.set(e.key, structuredClone(e.value))
    return { value: undefined } as never
  })
  on('store.delete', async (_$, e) => {
    await slow()
    data.delete(e.key)
    return { value: undefined } as never
  })
  on('store.keys', async () => {
    await slow()
    return { value: [...data.keys()] } as never
  })
  return {
    read: (key: string) => structuredClone(data.get(key)),
    write: (key: string, value: unknown) => void data.set(key, structuredClone(value)),
  }
}

async function start($: Engine) {
  await $.session.start({ cwd: '/work', surface: 'terminal', isInteractive: true } as never)
}

// as the person types them
const spare = ($: Engine, args = '') =>
  $.command.run({ command: 'spare-quota', args, origin: { kind: 'composer' } } as never)
const typed = ($: Engine, text: string) => $.prompt.submit({ text, wait: false, origin: { kind: 'composer' } })

async function step($: Engine, turnId: string, index: number) {
  const stream = $.turn.step({ turnId, index, model: 'claude-opus-5-5', messageCount: 2 * index + 1 })
  for await (const _ of stream) void _
}

const opts = { timeoutMs: 60_000, options: { spread: false } } as const
const met = JSON.stringify({ type: 'attachment', attachment: { type: 'goal_status', met: true } })

test('C1 • an abort before the first request must preserve a newer shared weekly stop', opts, async ($, on) => {
  const w = world(on, [weekly(40)], { isStoreSlow: true })
  await start($)
  await spare($, 'start up to 60%: check docs')
  await w.clock.advance(MIN)
  await $.turn.start({ text: '', turnId: 'bg' })
  w.writeStored!('limits', { at: NOW + MIN, limits: [weekly(99)] })
  await step($, 'bg', 0)
  expect(w.aborts).toContain('bg')
  await $.turn.complete({ turnId: 'bg', reason: 'aborted', answer: '' } as never)
  await w.clock.advance(0)
  const saved = w.readStored!('limits') as { limits: SessionRateLimit[] }
  expect({ week: saved.limits[0]?.percentUsed, submits: w.submits }).toEqual({ week: 99, submits: [] })
})

test('C2 • a partial response naming a known model week should keep the account limit', opts, async ($, on) => {
  const model = (p: number) => ({ ...weekly(p, NOW + 24 * HOUR), kind: 'seven_day_opus' })
  const w = world(on, [weekly(40), model(55)], { isStoreSlow: true })
  await start($)
  await spare($, 'start up to 60%: check docs')
  await w.clock.advance(0)
  await $.turn.start({ text: '', turnId: 'bg' })
  w.limits = [model(62)]
  await step($, 'bg', 1)
  const { session } = w.readStored!('optIn:session-a') as { session: { account: string; limit?: number; cap?: number } }
  expect({ account: session.account, limit: session.limit, aborts: w.aborts })
    .toEqual({ account: '', limit: 60, aborts: ['bg'] })
})

test('C3 • a fresh session should not bind a limit to an account that never answered it', opts, async ($, on) => {
  const other = NOW + 24 * HOUR
  const w = world(on, [], { isStoreSlow: true, store: {
    accounts: [
      { id: '', resetsAt: WEEK_RESET, seenAt: NOW - MIN },
      { id: 'acct2', resetsAt: other, seenAt: NOW - 2 * MIN },
    ],
    limits: { at: NOW - MIN, limits: [weekly(40)] },
    'limits@acct2': { at: NOW - 2 * MIN, limits: [weekly(62, other)] },
  } })
  await start($)
  await spare($, 'start up to 60%: check docs')
  await w.clock.advance(0)
  await $.turn.start({ text: '', turnId: 'bg' })
  w.limits = [weekly(62, other)]
  await step($, 'bg', 1)
  const otherRun = w.readStored!('run') as { limit?: number } | undefined
  expect({ aborts: w.aborts, wrongLimit: otherRun?.limit }).toEqual({ aborts: ['bg'], wrongLimit: undefined })
})

test('C4 • a queued question should not exempt work already running in another turn', opts, async ($, on) => {
  const w = world(on, [weekly(40)], { isStoreSlow: true })
  await start($)
  await spare($, 'start up to 60%: check docs')
  await w.clock.advance(0)
  await $.turn.start({ text: '', turnId: 'bg' })
  await $.prompt.submit({ text: 'next question', turnId: 'bg', wait: true, origin: { kind: 'composer' } })
  w.limits = [weekly(60)]
  await step($, 'bg', 1)
  expect(w.aborts).toContain('bg')
})

test('C5 • off clears an already set Claude goal', opts, async ($, on) => {
  const w = world(on, [weekly(40)], { isStoreSlow: true })
  await start($)
  await spare($, 'start first')
  await w.clock.advance(0)
  expect(w.goals).toEqual(['first'])
  await spare($, 'off')
  await w.clock.advance(3000)
  expect(w.goals).toEqual(['first', 'clear'])
})

test('C6 • off before the goal handoff callback must keep the next goal from running', opts, async ($, on) => {
  const w = world(on, [weekly(40)], { isStoreSlow: true })
  await start($)
  await spare($, 'start first')
  await spare($, 'queue second')
  await w.clock.advance(0)
  await $.turn.start({ text: '', turnId: 'bg' })
  w.goalRows = [met]
  await $.turn.complete({ turnId: 'bg', answer: 'done', reason: 'answer' } as never)
  await spare($, 'off')
  await w.clock.advance(3000)
  expect(w.goals).not.toContain('second')
})

test('C7 • a goal met by the first reply of a pending routine should advance the queue', opts, async ($, on) => {
  const w = world(on, [], { isStoreSlow: true })
  await start($)
  await spare($, 'queue one')
  await spare($, 'queue two')
  await spare($, 'start')
  await w.clock.advance(0)
  await $.turn.start({ text: '', turnId: 'bg' })
  await step($, 'bg', 0)
  w.limits = [weekly(40)]
  w.goalRows = [met]
  await $.classic.Stop({ stop_hook_active: false, transcript_path: '/t.jsonl' } as never)
  await $.turn.complete({ turnId: 'bg', answer: 'done', reason: 'answer' } as never)
  await w.clock.advance(5000)
  expect(w.goals).toEqual(['one', 'two'])
})

test('C8 • a weekly reset must not auto-continue into a full five-hour window', opts, async ($, on) => {
  const w = world(on, [weekly(40, NOW + MIN), fiveHour(99)], { isStoreSlow: true })
  await start($)
  await spare($, 'start up to 60%: check docs')
  await w.clock.advance(0)
  expect((await typed($, 'hi')).drop).toMatch(/5 hour/)
  await w.clock.advance(2 * MIN)
  expect(w.submits).toEqual([])
})
test('C9 • a second plain start before the first reply should retain the pending custom limit', opts, async ($, on) => {
  const w = world(on, [], { isStoreSlow: true })
  await start($)
  expect((await spare($, 'start up to 45%: check docs')).text).toContain('45%')
  await spare($, 'start')
  await w.clock.advance(0)
  await $.turn.start({ text: 'check docs', turnId: 'bg' })
  w.limits = [weekly(46)]
  await step($, 'bg', 1)
  expect(w.aborts).toContain('bg')
})

async function moveAtBoundary($: Engine, on: On, renewing: boolean) {
  const firstReset = NOW + (renewing ? MIN : HOUR)
  const otherReset = NOW + 5 * 24 * HOUR
  const w = world(on, [weekly(40, firstReset)], { isStoreSlow: true, store: {
    accounts: [
      { id: '', resetsAt: firstReset, seenAt: NOW - MIN },
      { id: 'other', resetsAt: otherReset, seenAt: NOW - 2 * MIN },
    ],
    'run@other': {
      id: 'other-run', startedAt: NOW - MIN, expiresAt: otherReset, spread: false,
      caps: { seven_day: 95 }, resets: { seven_day: otherReset }, lead: 'seven_day',
      spent: { seven_day: 0 }, start: { seven_day: 85 }, last: { seven_day: 85 },
      limit: 95, ceiling: 70, stopAt: 99, active: { another: NOW },
    },
  } })
  await start($)
  await spare($, 'start check docs')
  await w.clock.advance(2 * MIN)
  const pending = w.readStored!('optIn:session-a') as {session:{status:string}}
  expect(pending.session.status).toBe(renewing ? 'pending' : 'running')
  await $.turn.start({ text: 'work', turnId: 'bg' })
  await step($, 'bg', 0)
  w.limits = [weekly(85, otherReset)]
  await step($, 'bg', 1)
  const current = w.readStored!('optIn:session-a') as {session:{status:string; limit?:number}}
  expect({ aborts: w.aborts, limit: current.session.limit }).toEqual({ aborts: ['bg'], limit: undefined })
}

test('C10 • a move during renewal should not enroll spare-only work in another account’s custom limit', opts, async ($, on) => {
  await moveAtBoundary($, on, true)
})

test('Control • a move before renewal respects the other account’s limit', opts, async ($, on) => {
  await moveAtBoundary($, on, false)
})

const other = NOW + 24 * HOUR
const multi = () => ({
  accounts: [
    { id: '', resetsAt: WEEK_RESET, seenAt: NOW - MIN },
    { id: 'acct2', resetsAt: other, seenAt: NOW - 2 * MIN },
  ],
  limits: { at: NOW - MIN, limits: [weekly(40)] },
  'limits@acct2': { at: NOW - 2 * MIN, limits: [weekly(62, other)] },
})

test('R6 • a five-hour-only reading is insufficient to bind a pending weekly limit', opts, async ($, on) => {
  const w = world(on, [], { isStoreSlow: true, store: multi() })
  await start($)
  await spare($, 'start up to 60%: check docs')
  await w.clock.advance(0)
  await $.turn.start({ text: '', turnId: 'bg' })
  w.limits = [fiveHour(10)]
  await step($, 'bg', 1)
  const wrong = w.readStored!('run') as { limit?: number } | undefined
  w.limits = [weekly(62, other)]
  await step($, 'bg', 2)
  expect({ aborts: w.aborts, wrongLimit: wrong?.limit }).toEqual({ aborts: ['bg'], wrongLimit: undefined })
})

async function startAfterEmpty($: Engine, on: On, many: boolean) {
  const store = multi()
  if (!many) store.accounts.pop()
  const w = world(on, [], { isStoreSlow: true, store })
  await start($)
  await $.turn.start({ text: 'my question', turnId: 'own' })
  await $.turn.complete({ turnId: 'own', answer: 'ok', reason: 'answer' } as never)
  await w.clock.advance(0)
  const res = await spare($, 'start up to 60%: check docs')
  await w.clock.advance(0)
  if (w.goals.length > 0) {
    await $.turn.start({ text: 'work', turnId: 'bg' })
    await step($, 'bg', 0)
    await step($, 'bg', 1)
    await step($, 'bg', 2)
  }
  expect({ goals: w.goals, record: w.readStored!('optIn:session-a'), refused: res.text?.startsWith('No spare run') })
    .toEqual({ goals: [], record: undefined, refused: true })
}

test('R7 • replies with no plan limits should still refuse a goal with two remembered accounts', opts, async ($, on) => {
  await startAfterEmpty($, on, true)
})
test('Control • a single remembered account and a reply with no limits', opts, async ($, on) => {
  await startAfterEmpty($, on, false)
})

test('R8 • the same model week followed by its general week retains the explicit limit', opts, async ($, on) => {
  const model = (p: number) => ({ ...weekly(p, other), kind: 'seven_day_opus' })
  const w = world(on, [model(40)], { isStoreSlow: true })
  await start($)
  await spare($, 'start up to 60%: check docs')
  await w.clock.advance(0)
  await $.turn.start({ text: '', turnId: 'bg' })
  w.limits = [weekly(40), model(62)]
  await step($, 'bg', 1)
  const { session } = w.readStored!('optIn:session-a') as { session: { account: string; limit?: number } }
  expect({ account: session.account, limit: session.limit, aborts: w.aborts })
    .toEqual({ account: '', limit: 60, aborts: ['bg'] })
})

test('R9 • a delayed goal clear belongs to the session that opted out', opts, async ($, on) => {
  const options = { isStoreSlow: true, sid: 'session-a' }
  const w = world(on, [weekly(40)], options)
  await start($)
  await spare($, 'start first')
  await w.clock.advance(0)
  expect(w.goals).toEqual(['first'])
  await spare($, 'off')
  options.sid = 'session-b'
  await start($)
  await w.clock.advance(0)
  expect(w.goalCalls.filter(c => c.sid === 'session-b')).toEqual([])
})

test('Control • a pending goal that learns there are no plan limits is cleared with its opt-in', opts, async ($, on) => {
  const w = world(on, [], { isStoreSlow: true })
  await start($)
  await spare($, 'start check docs')
  await w.clock.advance(0)
  expect(w.goals).toEqual(['check docs'])
  await $.turn.start({ text: '', turnId: 'bg' })
  await $.turn.complete({ turnId: 'bg', answer: 'ok', reason: 'answer' } as never)
  await w.clock.advance(0)
  expect({ goals: w.goals, record: w.readStored!('optIn:session-a') }).toEqual({ goals: ['check docs', 'clear'], record: undefined })
})

test('U2 • a partial reply at the five-hour ceiling still holds a pending goal', opts, async ($, on) => {
  const w = world(on, [], { isStoreSlow: true, store: multi() })
  await start($)
  await spare($, 'start up to 60%: check docs')
  await w.clock.advance(0)
  await $.turn.start({ text: '', turnId: 'bg' })
  w.limits = [fiveHour(99)]
  await step($, 'bg', 1)
  expect(w.aborts).toContain('bg')
})

test('U3 • off followed by plain start without a goal must retire the previous goal', opts, async ($, on) => {
  const w = world(on, [weekly(40)], { isStoreSlow: true })
  await start($)
  await spare($, 'start first')
  await w.clock.advance(0)
  expect(w.goals).toEqual(['first'])
  await spare($, 'off')
  const fresh = await spare($, 'start')
  expect(fresh.text).toContain('Spare run on')
  await w.clock.advance(1000)
  expect(w.goals).toEqual(['first', 'clear'])
})

test('U4 • a confirmed no-limit session should not join the latest cached account’s live run', opts, async ($, on) => {
  const run = {
    id: 'other-run', startedAt: NOW - MIN, expiresAt: WEEK_RESET, spread: false,
    caps: { seven_day: 70 }, resets: { seven_day: WEEK_RESET }, lead: 'seven_day',
    spent: { seven_day: 0 }, start: { seven_day: 40 }, last: { seven_day: 40 },
    ceiling: 70, stopAt: 99, active: { another: NOW },
  }
  const w = world(on, [], { isStoreSlow: true, store: { ...multi(), run } })
  await start($)
  await $.turn.start({ text: 'my question', turnId: 'mine' })
  await $.turn.complete({ turnId: 'mine', answer: 'ok', reason: 'answer' } as never)
  await w.clock.advance(0)
  await spare($, 'queue check docs')
  const res = await spare($, 'start')
  await w.clock.advance(0)
  const queue = await spare($, 'queue')
  expect({ msg: res.text, goals: w.goals, queue: queue.text, optIn: w.readStored!('optIn:session-a') })
    .toMatchObject({ msg: expect.stringMatching(/^No spare run/), goals: [], queue: expect.stringMatching(/check docs/) })
})

test('U6 • no resettable plan after a reply should not launch a goal, even with stale accounts', opts, async ($, on) => {
  const expired = NOW - HOUR
  const store = {
    accounts: [
      { id: '', resetsAt: expired, seenAt: NOW - 2 * HOUR },
      { id: 'acct2', resetsAt: expired - HOUR, seenAt: NOW - 3 * HOUR },
    ],
    limits: { at: NOW - 2 * HOUR, limits: [weekly(40, expired)] },
    'limits@acct2': { at: NOW - 3 * HOUR, limits: [weekly(62, expired - HOUR)] },
  }
  const w = world(on, [{ kind: 'seven_day', percentUsed: 0 }], { isStoreSlow: true, store })
  await start($)
  await $.turn.start({ text: 'my question', turnId: 'mine' })
  await $.turn.complete({ turnId: 'mine', answer: 'ok', reason: 'answer' } as never)
  await w.clock.advance(0)
  const res = await spare($, 'start check docs')
  await w.clock.advance(0)
  if (w.goals.length > 0) {
    await $.turn.start({ text: '', turnId: 'bg' })
    await step($, 'bg', 0)
    await step($, 'bg', 1)
    await step($, 'bg', 2)
  }
  expect({ goals: w.goals, optIn: w.readStored!('optIn:session-a'), refused: res.text?.startsWith('No spare run') })
    .toEqual({ goals: [], optIn: undefined, refused: true })
})

test('Control • a pending goal held by its own 5 hour window picks up again once it resets', opts, async ($, on) => {
  const w = world(on, [], { isStoreSlow: true, store: multi() })
  await start($)
  await spare($, 'start check docs')
  await w.clock.advance(0)
  await $.turn.start({ text: '', turnId: 'bg' })
  w.limits = [fiveHour(99)]
  await step($, 'bg', 1)
  expect(w.aborts).toContain('bg')
  await $.turn.complete({ turnId: 'bg', answer: '', reason: 'aborted' } as never)
  expect(w.submits).toEqual([])
  w.limits = [fiveHour(0, FIVE_RESET + 5 * HOUR)]
  await w.clock.advance(2 * HOUR + 2 * MIN)
  expect(w.submits).toEqual(['continue'])
})

test('V1 • an expired weekly reading cannot assign a pending limit to the latest cached account', opts, async ($, on) => {
  const w = world(on, [weekly(10, NOW - HOUR)], { isStoreSlow: true, store: multi() })
  await start($)
  await spare($, 'start up to 60%: check docs')
  await w.clock.advance(0)
  const wrong = w.readStored!('run') as { limit?: number } | undefined
  await $.turn.start({ text: '', turnId: 'bg' })
  w.limits = [weekly(62, other)]
  await step($, 'bg', 1)
  expect({ aborts: w.aborts, wrongLimit: wrong?.limit }).toEqual({ aborts: ['bg'], wrongLimit: undefined })
})

test('V2 • a resetless weekly reading must not use another account’s still-active week', opts, async ($, on) => {
  const w = world(on, [{ kind: 'seven_day', percentUsed: 0 }], { isStoreSlow: true, store: multi() })
  await start($)
  await $.turn.start({ text: 'my question', turnId: 'mine' })
  await $.turn.complete({ turnId: 'mine', answer: 'ok', reason: 'answer' } as never)
  await w.clock.advance(0)
  const res = await spare($, 'start up to 60%: check docs')
  await w.clock.advance(0)
  const wrong = w.readStored!('run') as { limit?: number } | undefined
  expect({ result: res.text, goals: w.goals, wrongLimit: wrong?.limit })
    .toEqual({ result: expect.stringMatching(/^No spare run/), goals: [], wrongLimit: undefined })
})

async function shortHold($: Engine, on: On) {
  const w = world(on, [], { isStoreSlow: true, store: multi() })
  await start($)
  await spare($, 'start up to 60%: check docs')
  await w.clock.advance(0)
  await $.turn.start({ text: '', turnId: 'bg' })
  w.limits = [fiveHour(99)]
  await step($, 'bg', 1)
  await $.turn.complete({ turnId: 'bg', answer: '', reason: 'aborted' } as never)
  await w.clock.advance(0)
  return w
}

test('V3 • an absent reading must not restart work before the short window resets', opts, async ($, on) => {
  const w = await shortHold($, on)
  expect(w.aborts).toContain('bg')
  w.limits = []
  await w.clock.advance(2 * MIN)
  expect(w.submits).toEqual([])
})

test('V4 • learning the general week must not discard a full short window in this session', opts, async ($, on) => {
  const w = await shortHold($, on)
  w.limits = [weekly(40)]
  await w.clock.advance(2 * MIN)
  const prompt = await typed($, 'my question')
  expect({ submits: w.submits, drop: prompt.drop }).toEqual({ submits: [], drop: expect.stringMatching(/5 hour/) })
})

test('V5 • a pending goal should resume when the short window resets and the weekly figures arrive together', opts, async ($, on) => {
  const w = await shortHold($, on)
  expect(w.aborts).toContain('bg')
  await w.clock.advance(2 * HOUR - 1000)
  expect(w.submits).toEqual([])
  w.limits = [weekly(40), fiveHour(0, FIVE_RESET + 5 * HOUR)]
  await w.clock.advance(4 * MIN)
  const optIn = w.readStored!('optIn:session-a') as { session: { status: string; wasCut?: boolean } }
  expect({ submits: w.submits, status: optIn.session.status, wasCut: !!optIn.session.wasCut })
    .toEqual({ submits: ['continue'], status: 'running', wasCut: false })
})

test('W1 • an expired reading in an unidentified session cannot make a previously refused week spendable', opts, async ($, on) => {
  const current = weekly(61)
  const pace = { finals: { seven_day: [100] }, windows: { seven_day: { resetsAt: WEEK_RESET, peak: 61 } } }
  const store = { ...multi(), pace, limits: { at: NOW - MIN, limits: [current] } }
  const w = world(on, [weekly(10, NOW - HOUR)], { isStoreSlow: true, store })
  await start($)
  const afterStale = w.readStored!('pace')
  w.limits = [current]
  const res = await spare($, 'start check docs')
  await w.clock.advance(0)
  expect({ afterStale, now: w.readStored!('pace'), goals: w.goals, result: res.text })
    .toEqual({ afterStale: pace, now: pace, goals: [], result: expect.stringMatching(/^No spare run/) })
})

test('W2 • an expired general week cannot hide an active model stop', opts, async ($, on) => {
  const expired = weekly(10, NOW - HOUR)
  const model = { ...weekly(99, NOW + 20 * HOUR), kind: 'seven_day_opus' }
  const w = world(on, [], { isStoreSlow: true, store: multi() })
  await start($)
  await spare($, 'start up to 60%: check docs')
  await w.clock.advance(0)
  await $.turn.start({ text: '', turnId: 'bg' })
  w.limits = [expired, model]
  await step($, 'bg', 1)
  if (!w.aborts.length) await step($, 'bg', 2)
  expect({ aborts: w.aborts, session: w.readStored!('optIn:session-a') })
    .toMatchObject({ aborts: ['bg'] })
})

const model = { ...weekly(61, NOW + 55 * HOUR), kind: 'seven_day_opus' }
const expired = weekly(10, NOW - HOUR)

async function checkPace($: Engine, on: On, otherTypical: number) {
  const store = {
    ...multi(),
    pace: {
      finals: { seven_day_opus: [otherTypical] },
      windows: { seven_day_opus: { resetsAt: NOW - 12 * HOUR, peak: otherTypical } },
    },
    'pace@acct2': {
      finals: { seven_day_opus: [50] },
      windows: { seven_day_opus: { resetsAt: NOW + 55 * HOUR, peak: 61 } },
    },
    'limits@acct2': { at: NOW - 2 * MIN, limits: [weekly(62, other), model] },
  }
  const w = world(on, [], { isStoreSlow: true, store })
  await start($)
  await spare($, 'start check docs')
  await w.clock.advance(0)
  await $.turn.start({ text: '', turnId: 'bg' })
  w.limits = [expired, model]
  await step($, 'bg', 1)
  if (!w.aborts.length) {
    w.limits = [weekly(62, other), model]
    await step($, 'bg', 2)
  }
  const session = (w.readStored!('optIn:session-a') as { session?: { status?: string; account?: string } })?.session
  expect({ aborts: w.aborts, status: session?.status, account: session?.account, refusal: w.logs.find(t => t.startsWith('No spare run:')) })
    .toEqual({ aborts: [], status: 'running', account: 'acct2', refusal: undefined })
}

test('X1 • another account’s past weeks cannot end a fresh goal before the general week arrives', opts, async ($, on) => {
  await checkPace($, on, 100)
})

test('Control • same model and general week with ordinary history on the unrelated account', opts, async ($, on) => {
  await checkPace($, on, 50)
})

async function typedCrossing($: Engine, on: On, staleGeneral: boolean) {
  const initial = { ...model, percentUsed: 59 }
  const w = world(on, staleGeneral ? [expired, initial] : [initial], { isStoreSlow: true, store: multi() })
  await start($)
  await spare($, 'start up to 60%')
  await w.clock.advance(0)
  const prompt = await typed($, 'my question')
  expect(prompt.drop).toBeUndefined()
  await $.turn.start({ text: 'my question', turnId: 'own' })
  await step($, 'own', 0)
  expect(w.aborts).toEqual([])
  w.limits = staleGeneral ? [expired, model] : [model]
  await step($, 'own', 1)
  expect(w.aborts).toEqual([])
}

test('X2 • typing past the requested limit is still allowed alongside an expired general week', opts, async ($, on) => {
  await typedCrossing($, on, true)
})

test('Control • the same personal turn with only the active model week', opts, async ($, on) => {
  await typedCrossing($, on, false)
})
