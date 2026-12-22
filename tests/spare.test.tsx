import { expect, mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { On, SessionRateLimit, SessionUsage } from 'claude-code'

import { CODE_VERSION } from '../core/index.ts'

const NOW = Date.parse('2026-10-25T12:00:00Z')
const MIN = 60_000
const HOUR = 60 * MIN
const WEEK = 7 * 24 * HOUR
const SURFACES = ['terminal', 'desktop'] as const

const iso = (t: number) => new Date(t).toISOString()
// the weekly window two thirds through, the 5 hour one with two hours left
const WEEK_RESET = NOW + WEEK / 3
const FIVE_RESET = NOW + 2 * HOUR
const weekly = (percentUsed: number, resetsAt = WEEK_RESET): SessionRateLimit => ({ kind: 'seven_day', percentUsed, resetsAt: iso(resetsAt) })
const fiveHour = (percentUsed: number, resetsAt = FIVE_RESET): SessionRateLimit => ({ kind: 'five_hour', percentUsed, resetsAt: iso(resetsAt) })
// a usual week of 60%: 40% used two thirds in is on pace for 60%, so the cap is 70%
const PACE = { finals: { seven_day: [60] }, windows: {} }

const BAND = {
  plugin: 'spare-quota',
  component: 'AbovePrompt',
  props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 10, bodyColumns: 120, scroll: { offset: 0, bodyRows: 10 }, view: {} },
} as const
const FOOTER = { plugin: 'spare-quota', component: 'SessionMode', props: { modes: ['auto mode on'] } } as const

function usage(rateLimits: SessionRateLimit[]): SessionUsage {
  return { startedAt: NOW - HOUR, context: { window: 1_000_000, tokens: 1000, percent: 0 }, rateLimits }
}

type World = {
  limits: SessionRateLimit[]
  aborts: string[]
  submits: string[]
  goals: string[]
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
  options: { store?: Record<string, unknown>; sid?: string; isStoreSlow?: boolean; beforeStoreGet?: (key: string) => Promise<void> } = {},
): World {
  const w: World = { limits, aborts: [], submits: [], goals: [], logs: [], goalRows: [], clock: mock.clock(on, { now: NOW }) }
  if (options.isStoreSlow || options.beforeStoreGet) {
    const store = slowStore(on, { pace: PACE, ...options.store }, options.beforeStoreGet)
    w.readStored = store.read
    w.writeStored = store.write
  }
  else mock.store(on, { pace: PACE, ...options.store })
  mock.env(on, { HOME: '/home/t' })
  on('session.start', (_$, e) => ({ cwd: e.cwd }))
  on('session.usage', () => ({ value: usage(w.limits) }))
  on('session.id', () => ({ value: options.sid ?? 'session-a' }) as never)
  on('session.root', () => ({ value: '/work' }) as never)
  on('fs.exists', () => ({ value: true }) as never)
  on('command.register', (_$, e) => ({ value: { command: e.name } }))
  on('command.run', (_$, e) => {
    if (e.command === 'goal') w.goals.push(e.args)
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
function slowStore(on: On, entries: Record<string, unknown>, beforeGet?: (key: string) => Promise<void>) {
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
const spare = ($: Engine, args = '') => $.command.run({ command: 'spare-quota', args, origin: { kind: 'composer' } } as never)
const typed = ($: Engine, text: string) => $.prompt.submit({ text, wait: false, origin: { kind: 'composer' } })
// a prompt nobody typed here
const delivered = ($: Engine, text: string, kind: 'scheduled-trigger' | 'task-notification' | 'sdk' | 'peer' = 'scheduled-trigger') =>
  $.prompt.submit({ text, wait: false, origin: { kind } as never })

async function step($: Engine, turnId: string, index: number) {
  const stream = $.turn.step({ turnId, index, model: 'claude-opus-5-5', messageCount: 2 * index + 1 })
  for await (const _ of stream) void _
}

async function footerText($: Engine, surface: (typeof SURFACES)[number] = 'terminal'): Promise<string> {
  const ui = await $.ui.mount({ ...FOOTER, surface })
  const text = (await ui.findAll({ type: 'Text' })).map(t => String(t.text)).join('')
  await ui.unmount()
  return text
}

async function bandText($: Engine, surface: (typeof SURFACES)[number] = 'terminal'): Promise<string[]> {
  const ui = await $.ui.mount({ ...BAND, surface })
  const texts = (await ui.findAll({ type: 'Text' })).map(t => String(t.text))
  await ui.unmount()
  return texts
}

test('the hint shows from 10% of the week forecast unused, beside another band and in the footer', { timeoutMs: 60_000 }, async ($, on) => {
  // another plugin's band beneath this one: drawn as well, never replaced
  on('ui.render', { component: 'AbovePrompt' }, ($, e) => {
    const { Text } = $.ui.resolve(e)
    return <Text>usage band</Text>
  })
  world(on, [weekly(40), fiveHour(10)])
  await start($)
  for (const surface of SURFACES) {
    const texts = await bandText($, surface)
    expect(texts).toContain('40% of your weekly limit will go unused. Start background work with /spare-quota start to use up to 70%.')
    expect(texts).toContain('usage band')
    expect(await footerText($, surface)).toBe('auto mode on · 40% spare: /spare-quota start')
  }
})

test('the hint is also a transcript line, once a day across sessions', { timeoutMs: 60_000 }, async ($, on) => {
  const w = world(on, [weekly(40), fiveHour(10)])
  await start($)
  await w.clock.advance(5 * MIN)
  expect(w.logs.filter(l => l.includes('will go unused'))).toEqual([
    '40% of your weekly limit will go unused. Start background work with /spare-quota start to use up to 70%.',
  ])
})

test('the hint\'s transcript line stays quiet when another session showed it today', { timeoutMs: 60_000 }, async ($, on) => {
  const w = world(on, [weekly(40), fiveHour(10)], { store: { hintLoggedAt: NOW - 23 * HOUR } })
  await start($)
  await w.clock.advance(5 * MIN)
  expect(w.logs.filter(l => l.includes('will go unused'))).toEqual([])
  expect(await bandText($)).toContain('40% of your weekly limit will go unused. Start background work with /spare-quota start to use up to 70%.')
})

test('the hint\'s transcript line shows again a day after the last one', { timeoutMs: 60_000 }, async ($, on) => {
  const w = world(on, [weekly(40), fiveHour(10)], { store: { hintLoggedAt: NOW - 25 * HOUR }, isStoreSlow: true })
  await start($)
  await w.clock.advance(5 * MIN)
  expect(w.logs.filter(l => l.includes('will go unused'))).toHaveLength(1)
  expect(w.readStored!('hintLoggedAt')).toBeGreaterThan(NOW - HOUR)
})

test('no hint under 10% unused: only the band beneath, and the footer as it was', { timeoutMs: 60_000 }, async ($, on) => {
  on('ui.render', { component: 'AbovePrompt' }, ($, e) => {
    const { Text } = $.ui.resolve(e)
    return <Text>usage band</Text>
  })
  world(on, [weekly(85, NOW + 24 * HOUR)])
  await start($)
  expect(await bandText($)).toEqual(['usage band'])
  expect(await footerText($)).toBe('auto mode on')
})

test('the setting turns the hint off', { timeoutMs: 60_000, options: { showHint: false } }, async ($, on) => {
  world(on, [weekly(40)])
  await start($)
  expect(await bandText($)).toEqual([])
  expect(await footerText($)).toBe('auto mode on')
})

test('no limit that resets (API-key billing): quiet, and a run is refused', { timeoutMs: 60_000 }, async ($, on) => {
  world(on, [{ kind: 'seven_day', percentUsed: 0 }])
  await start($)
  expect(await bandText($)).toEqual([])
  const { text } = await spare($, 'start')
  expect(text).toMatch(/^No spare run: No weekly limit with a reset/)
})

test('a routine: opted in before any reading, the cap is set from the first reply', { timeoutMs: 60_000 }, async ($, on) => {
  const w = world(on, [])
  await start($)
  expect((await spare($, 'start the inbox is triaged\nRead inbox.md and triage it.')).text).toBe(
    "Spare run on. Its cap is set from the first reply's usage figures. Goal: the inbox is triaged",
  )
  await w.clock.advance(0)
  expect(w.goals).toEqual(['the inbox is triaged'])
  await $.turn.start({ text: '', turnId: 't1' })
  await step($, 't1', 0)
  expect(w.aborts).toEqual([])
  w.limits = [weekly(40), fiveHour(10)]
  await step($, 't1', 1)
  expect(w.aborts).toEqual([])
  expect(await bandText($)).toEqual(['Spare run: up to 70% weekly'])
})

test('a routine on API-key billing: no reading after the first reply, so it stays quiet', { timeoutMs: 60_000 }, async ($, on) => {
  const w = world(on, [])
  await start($)
  await spare($, 'start the inbox is triaged')
  await $.turn.start({ text: '', turnId: 't1' })
  await step($, 't1', 0)
  await step($, 't1', 1)
  expect(w.aborts).toEqual([])
  expect(w.logs).toContainEqual(expect.stringMatching(/^No spare run: No weekly limit with a reset/))
  expect((await typed($, 'more')).text).toBe('more')
  expect((await spare($, 'status')).text).toMatch(/not in a spare run/)
})

// it moves the clock hours ahead, through many one-minute checks
test('a manual resume after a cut sends "continue" once', { timeoutMs: 180_000 }, async ($, on) => {
  const w = world(on, [weekly(40), fiveHour(10)])
  await start($)
  await spare($, 'start g')
  await $.turn.start({ text: 'work', turnId: 't1' })
  w.limits = [weekly(45), fiveHour(70)]
  await step($, 't1', 1)
  expect(w.aborts).toEqual(['t1'])
  // a reading of the new window is in; the person resumes before the timer does
  w.limits = [weekly(45), fiveHour(0, NOW + 7 * HOUR)]
  expect((await spare($, 'resume')).text).toBe('Spare run resumed.')
  await w.clock.advance(0)
  expect(w.submits.filter(t => t === 'continue')).toEqual(['continue'])
  await w.clock.set(FIVE_RESET + 5 * MIN)
  expect(w.submits.filter(t => t === 'continue')).toEqual(['continue'])
})

test('idle checks between turns do not count the person own use', { timeoutMs: 60_000, options: { spread: false } }, async ($, on) => {
  const w = world(on, [weekly(40), fiveHour(10)])
  await start($)
  await spare($, 'start')
  await $.turn.start({ text: 'work', turnId: 't1' })
  await step($, 't1', 0)
  w.limits = [weekly(42), fiveHour(15)]
  await step($, 't1', 1)
  await $.turn.complete({ answer: 'ok', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' })
  // the person works elsewhere while this session sits idle: the timer ticks are not the run's
  w.limits = [weekly(55), fiveHour(40)]
  await w.clock.advance(5 * MIN)
  expect((await spare($, 'status')).text).toMatch(/Spare used this week: 2% of the weekly limit/)
})

test('status shows the cap it would set without starting a run', { timeoutMs: 60_000 }, async ($, on) => {
  world(on, [weekly(40), fiveHour(10)])
  await start($)
  const { text } = await spare($, 'status')
  expect(text).toMatch(/This session is not in a spare run/)
  expect(text).toMatch(/A spare run would cap background work at 70% of the weekly limit/)
  // still only the hint: nothing started
  expect(await bandText($)).toEqual(['40% of your weekly limit will go unused. Start background work with /spare-quota start to use up to 70%.'])
})

test('under 10% unused, /spare-quota start refuses', { timeoutMs: 60_000 }, async ($, on) => {
  world(on, [weekly(85, NOW + 24 * HOUR)])
  await start($)
  const { text } = await spare($, 'start')
  expect(text).toMatch(/needs 10% or more/)
  expect((await spare($, 'status')).text).toMatch(/not in a spare run/)
})

test('the cap freezes at opt-in and crossing it mid-turn aborts at the next step', { timeoutMs: 60_000, options: { spread: false } }, async ($, on) => {
  const w = world(on, [weekly(40), fiveHour(10)])
  await start($)
  expect((await spare($, 'start')).text).toBe('Spare run on. Spare run: up to 70% weekly')
  expect(await bandText($)).toEqual(['Spare run: up to 70% weekly'])
  expect(await footerText($)).toBe('auto mode on · Spare run: up to 70%')

  await $.turn.start({ text: 'work', turnId: 't1' })
  await step($, 't1', 0)
  // background use raised the pace: a fresh forecast would cap lower, the frozen cap holds
  w.limits = [weekly(65), fiveHour(30)]
  await step($, 't1', 1)
  expect(w.aborts).toEqual([])
  expect((await spare($, 'status')).text).toMatch(/^Spare run: up to 70% weekly/)

  w.limits = [weekly(70.3), fiveHour(40)]
  await step($, 't1', 2)
  expect(w.aborts).toEqual(['t1'])
  // at the cap the run pauses until the last 5 hours before the reset; only what nobody typed waits
  const refused = await delivered($, 'more')
  expect(refused.drop).toMatch(/^Spare run paused: the cap of 70% is reached\. Your own prompts still go through\. .*99%\. Prompts you didn't type wait until then\./)
  expect((await spare($, 'off')).text).toMatch(/^Spare run off for this session\. Spare used this week: 30%/)
  expect((await typed($, 'more')).text).toBe('more')
})

// it moves the clock hours ahead, through many one-minute checks
test('the 5 hour ceiling pauses alone and the run resumes after that window resets', { timeoutMs: 180_000 }, async ($, on) => {
  const w = world(on, [weekly(40), fiveHour(10)])
  await start($)
  await spare($, 'start')
  await $.turn.start({ text: 'work', turnId: 't1' })
  w.limits = [weekly(45), fiveHour(70)]
  await step($, 't1', 1)
  expect(w.aborts).toEqual(['t1'])
  const paused = await typed($, 'more')
  expect(paused.drop).toMatch(/^Spare run paused: the 5 hour window is at 70%\. It resumes at .*\. New prompts wait until then\./)

  // the window resets: the next reading shows it, and the cut turn picks up again
  w.limits = [weekly(45), fiveHour(0, NOW + 7 * HOUR)]
  await w.clock.set(FIVE_RESET + 2 * MIN)
  expect(w.submits).toContain('continue')
  expect(await bandText($)).toEqual(['Spare run: up to 70% weekly'])
})

test('sessions not opted in are never paused', { timeoutMs: 60_000 }, async ($, on) => {
  const w = world(on, [weekly(40), fiveHour(10)], { sid: 'session-b' })
  await start($)
  await $.turn.start({ text: 'work', turnId: 't1' })
  w.limits = [weekly(99), fiveHour(99)]
  await step($, 't1', 1)
  expect(w.aborts).toEqual([])
  expect((await typed($, 'more')).text).toBe('more')
})

// a week ending in 3 hours: the clock moves past its reset through a few hundred one-minute checks
const SOON = NOW + 3 * HOUR

test('at the weekly reset a run renews for the new week, its cap re-frozen', { timeoutMs: 180_000 }, async ($, on) => {
  const w = world(on, [weekly(40, SOON), fiveHour(10)])
  await start($)
  await spare($, 'start')
  // past the reset, before any reply of the new week: renewing, and nothing is held
  await w.clock.set(SOON + MIN)
  expect(w.logs).toContainEqual(expect.stringMatching(/^Spare run renewing: the week reset/))
  expect(await bandText($)).toEqual([expect.stringMatching(/^Spare run renewing: the week reset/)])
  await $.turn.start({ text: 'work', turnId: 't2' })
  // the first reply of the new week sets its cap
  w.limits = [weekly(1, SOON + WEEK), fiveHour(1, SOON + 4 * HOUR)]
  await step($, 't2', 1)
  expect(w.aborts).toEqual([])
  expect(w.logs).toContainEqual(expect.stringMatching(/^Spare run renewed for the new week: up to \d+% weekly\.$/))
  expect((await bandText($))[0]).toMatch(/^Spare run: up to \d+% weekly$/)
})

test('with renewal off, the run ends at the weekly reset', { timeoutMs: 180_000, options: { renewWeekly: false } }, async ($, on) => {
  const w = world(on, [weekly(40, SOON), fiveHour(10)])
  await start($)
  await spare($, 'start')
  w.limits = [weekly(1, SOON + WEEK), fiveHour(1, SOON + 4 * HOUR)]
  await w.clock.set(SOON + MIN)
  await $.turn.start({ text: 'work', turnId: 't2' })
  expect(w.aborts).toEqual(['t2'])
  expect(w.logs).toContain('Spare run ended: the week reset, so its cap expired.')
})

test('the stop line setting is what the endgame lets a run take', { timeoutMs: 60_000, options: { stopAt: 95 } }, async ($, on) => {
  world(on, [weekly(40, SOON), fiveHour(10)])
  await start($)
  expect((await spare($, 'start')).text).toBe('Spare run on. Spare run: last 5 hours before the weekly reset, up to 95% weekly')
})

test('a bare /spare-quota shows the status; start starts; anything else shows how to use it', { timeoutMs: 60_000 }, async ($, on) => {
  world(on, [weekly(40), fiveHour(10)])
  await start($)
  expect((await spare($)).text).toMatch(/^This session is not in a spare run\. \/spare-quota start \[goal\] starts one\.\n/)
  expect(await bandText($)).toEqual(['40% of your weekly limit will go unused. Start background work with /spare-quota start to use up to 70%.'])
  expect((await spare($, 'fix the bug')).text).toMatch(/^Unknown: \/spare-quota fix\. \/spare-quota start \[up to <n>%:\] \[goal\] starts a spare run/)
  expect((await spare($, 'start')).text).toBe('Spare run on. Spare run: up to 70% weekly')
  expect((await spare($)).text).toMatch(/^Spare run: up to 70% weekly\n/)
})

test('the queue: a bare start takes the first goal, and a met goal hands over to the next under the same run', { timeoutMs: 60_000, options: { spread: false } }, async ($, on) => {
  const w = world(on, [weekly(40), fiveHour(10)])
  await start($)
  expect((await spare($, 'queue first goal')).text).toBe('Queued as goal 1: first goal /spare-quota start starts it.')
  await spare($, 'queue second goal')
  await spare($, 'queue third goal')
  expect((await spare($, 'queue remove 3')).text).toBe('Removed goal 3: third goal')
  expect((await spare($, 'queue')).text).toBe('Queued goals:\n1. first goal\n2. second goal')
  expect((await spare($, 'start')).text).toBe('Spare run on. Spare run: up to 70% weekly Goal: first goal')
  await w.clock.advance(0)
  expect(w.goals).toEqual(['first goal'])
  expect((await spare($, 'queue')).text).toBe('Queued goals:\n1. second goal')

  // the first goal is met: the second takes over under the same run, and /goal starts it
  const active = JSON.stringify({ type: 'attachment', attachment: { type: 'goal_status', met: false } })
  const met = JSON.stringify({ type: 'attachment', attachment: { type: 'goal_status', met: true } })
  await $.turn.start({ text: '', turnId: 't1' })
  w.limits = [weekly(45), fiveHour(20)]
  await step($, 't1', 1)
  w.goalRows = [active, met]
  await $.turn.complete({ answer: 'done', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' })
  expect(w.logs).toContain('Goal met. Next queued goal: second goal.')
  await w.clock.advance(0)
  expect(w.goals).toEqual(['first goal', 'second goal'])
  expect((await spare($)).text).toMatch(/^Spare run: up to 70% weekly Goal: second goal\n/)

  // a turn ending before the new goal has a row of its own: the met row before it is not its own
  await $.turn.start({ text: '', turnId: 't2' })
  await $.turn.complete({ answer: 'more', durationMs: 1, isAborted: false, turnId: 't2', reason: 'answer' })
  await w.clock.advance(5000)
  expect((await spare($)).text).toMatch(/Goal: second goal/)

  // the second goal met with the queue empty: the run ends with what it used
  w.goalRows = [active, met, active, met]
  await $.turn.start({ text: '', turnId: 't3' })
  await $.turn.complete({ answer: 'done', durationMs: 1, isAborted: false, turnId: 't3', reason: 'answer' })
  expect(w.logs).toContainEqual(expect.stringMatching(/^Goal done using \d+% of spare budget/))
  expect((await spare($)).text).toMatch(/not in a spare run/)
})

// a run session-a is working in, frozen an hour ago at `cap`
const firstRun = (cap: number) => ({
    id: 'run-a',
    startedAt: NOW - HOUR,
    caps: { seven_day: cap },
    start: { seven_day: 35 },
    resets: { seven_day: WEEK_RESET },
    lead: 'seven_day',
    expiresAt: WEEK_RESET,
    spread: true,
    ceiling: 70,
    spent: { seven_day: 5 },
    last: { seven_day: 40 },
    active: { 'session-a': NOW - MIN },
})

test('a second session joins the first run and its cap, when a fresh run would get no more', { timeoutMs: 60_000 }, async ($, on) => {
  const w = world(on, [weekly(40), fiveHour(10)], { store: { run: firstRun(75) }, sid: 'session-b' })
  await start($)
  expect((await spare($, 'start')).text).toBe('Joined the spare run. Spare run: up to 75% weekly')
  expect((w.readStored?.('run') as { caps: { seven_day: number } } | undefined)?.caps.seven_day ?? 75).toBe(75)
  expect(w.logs.filter(l => l.includes('cap raised'))).toEqual([])
})

test('joining raises the run cap to what a fresh run would get, and says so', { timeoutMs: 60_000 }, async ($, on) => {
  const w = world(on, [weekly(40), fiveHour(10)], { store: { run: firstRun(65) }, sid: 'session-b' })
  await start($)
  expect((await spare($, 'start')).text).toBe('Joined the spare run. Spare run: up to 72% weekly')
  expect(w.logs).toContainEqual('Spare run cap raised to 72% from 65%: your pace this week leaves more spare.')
})

test('a stale run nobody works in is not joined: start freezes a fresh cap', { timeoutMs: 60_000 }, async ($, on) => {
  // frozen days ago at 0% used with a 13.6% cap, and nobody in it since
  const stale = { ...firstRun(13.598), id: 'run-stale', startedAt: NOW - 72 * HOUR, start: { seven_day: 0 }, spent: { seven_day: 0 }, last: { seven_day: 0 }, active: {} }
  world(on, [weekly(21), fiveHour(10)], { store: { run: stale } })
  await start($)
  const text = (await spare($, 'start')).text ?? ''
  expect(text).toMatch(/^Spare run on\. Spare run: up to \d+% weekly/)
  expect(Number(/up to (\d+)%/.exec(text)?.[1] ?? 0)).toBeGreaterThan(40)
})

// it moves the clock into the next week, through thousands of one-minute checks
test('a goal: set with /goal, waits past the cap, resumes with a new cap, then done', { options: { spread: false }, timeoutMs: 180_000 }, async ($, on) => {
  const w = world(on, [weekly(40), fiveHour(10)])
  await start($)
  const { text } = await spare($, 'start every item in inbox.md is triaged')
  expect(text).toBe('Spare run on. Spare run: up to 70% weekly Goal: every item in inbox.md is triaged')
  await w.clock.advance(0)
  expect(w.goals).toEqual(['every item in inbox.md is triaged'])

  // the cap is reached: the goal's turn is cut and the goal pauses until the endgame
  await $.turn.start({ text: '', turnId: 't1' })
  w.limits = [weekly(70), fiveHour(30)]
  await step($, 't1', 1)
  expect(w.aborts).toEqual(['t1'])
  expect(await bandText($)).toEqual([expect.stringMatching(/^Spare run paused: the cap of 70% is reached/)])
  expect((await delivered($, 'more')).drop).toMatch(/Prompts you didn't type wait until then/)
  // still well before the endgame: nothing picks the goal up yet
  await w.clock.advance(10 * MIN)
  expect(w.submits).not.toContain('continue')

  // a new week with spare: a new cap, and the goal picks up again by itself
  await w.clock.set(WEEK_RESET + MIN)
  w.limits = [weekly(2, WEEK_RESET + WEEK), fiveHour(2, WEEK_RESET + 4 * HOUR)]
  await w.clock.advance(2 * MIN)
  expect(w.submits).toContain('continue')
  expect((await bandText($))[0]).toMatch(/^Spare run: up to \d+% weekly$/)

  // the goal's check reports it met: the run ends with what it used
  await $.turn.start({ text: 'continue', turnId: 't2' })
  w.limits = [weekly(10, WEEK_RESET + WEEK), fiveHour(20, WEEK_RESET + 4 * HOUR)]
  await step($, 't2', 1)
  w.goalRows = [
    JSON.stringify({ type: 'attachment', attachment: { type: 'goal_status', met: false, sentinel: true } }),
    JSON.stringify({ type: 'attachment', attachment: { type: 'goal_status', met: true, iterations: 3 } }),
  ]
  await $.turn.complete({ answer: 'done', durationMs: 1000, isAborted: false, turnId: 't2', reason: 'answer' })
  expect(w.logs).toContainEqual(expect.stringMatching(/^Goal done using \d+% of spare budget \(8% of your weekly limit\)\.$/))
  expect((await spare($, 'status')).text).toMatch(/not in a spare run/)
})

test('even share per 5 hours: a window that used its share pauses until it resets', { timeoutMs: 60_000 }, async ($, on) => {
  const w = world(on, [weekly(40), fiveHour(10)])
  await start($)
  await spare($, 'start')
  await $.turn.start({ text: 'work', turnId: 't1' })
  await step($, 't1', 0)
  // 30% of spare over the 12 windows left: this window may add about 2.5% of the week
  w.limits = [weekly(43), fiveHour(25)]
  await step($, 't1', 1)
  expect(w.aborts).toEqual(['t1'])
  // only background work waits for this pause: not a prompt the person types
  expect((await typed($, 'more')).drop).toBeUndefined()
  expect((await delivered($, 'a schedule')).drop).toMatch(/^Spare run paused: this 5 hour window's share of the spare is used/)
})

test('even share off: the same window runs on to the 70% ceiling', { timeoutMs: 60_000, options: { spread: false } }, async ($, on) => {
  const w = world(on, [weekly(40), fiveHour(10)])
  await start($)
  await spare($, 'start')
  await $.turn.start({ text: 'work', turnId: 't1' })
  w.limits = [weekly(43), fiveHour(25)]
  await step($, 't1', 1)
  expect(w.aborts).toEqual([])
})

test('timer checks during a running turn keep it at work: its end counts the whole rise', { timeoutMs: 60_000, options: { spread: false } }, async ($, on) => {
  const w = world(on, [weekly(40), fiveHour(10)])
  await start($)
  await spare($, 'start')
  await $.turn.start({ text: 'work', turnId: 't1' })
  await step($, 't1', 0)
  // a long tool call: the timer checks twice, the figures not moving yet
  await w.clock.advance(2 * MIN)
  w.limits = [weekly(48), fiveHour(25)]
  await $.turn.complete({ answer: 'ok', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' })
  expect((await spare($, 'status')).text).toMatch(/Spare used this week: 8% of the weekly limit/)
})

test('a timer check and the turn end at once: the end still counts the rise', { timeoutMs: 60_000, options: { spread: false } }, async ($, on) => {
  // a slow store, so a check is still mid-way when the next one starts
  const w = world(on, [weekly(40), fiveHour(10)], { isStoreSlow: true })
  await start($)
  await spare($, 'start')
  await $.turn.start({ text: 'work', turnId: 't1' })
  await step($, 't1', 0)
  // the timer's check reads the figures, and is still writing them when the final reply
  // raises usage and the turn ends
  const ticking = w.clock.advance(MIN)
  for (let i = 0; i < 20; i++) await Promise.resolve()
  w.limits = [weekly(46), fiveHour(20)]
  await $.turn.complete({ answer: 'ok', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' })
  await ticking
  expect((await spare($, 'status')).text).toMatch(/Spare used this week: 6% of the weekly limit/)
})

// it moves the clock hours ahead, through many one-minute checks
test('a prompt that resumes a held goal is its own continuation', { timeoutMs: 180_000 }, async ($, on) => {
  const w = world(on, [weekly(40), fiveHour(10)])
  await start($)
  await spare($, 'start g')
  await $.turn.start({ text: 'work', turnId: 't1' })
  w.limits = [weekly(45), fiveHour(70)]
  await step($, 't1', 1)
  await $.turn.complete({ answer: '', durationMs: 1, isAborted: true, turnId: 't1', reason: 'aborted' })
  // a reading of the new window is in, and the person types before the timer runs
  w.limits = [weekly(45), fiveHour(0, NOW + 7 * HOUR)]
  expect((await typed($, 'continue with item B')).text).toBe('continue with item B')
  // that prompt's turn runs and ends: nothing else is queued behind it
  await $.turn.start({ text: 'continue with item B', turnId: 't2' })
  await step($, 't2', 0)
  await $.turn.complete({ answer: 'ok', durationMs: 1, isAborted: false, turnId: 't2', reason: 'answer' })
  await w.clock.set(FIVE_RESET + 5 * MIN)
  expect(w.submits.filter(t => t === 'continue')).toEqual([])
})

// Suspend a timer after its usage snapshot, while a command or completion arrives.
function heldRunRead() {
  let hold = false
  let release!: () => void
  let entered!: () => void
  const blocked = new Promise<void>(resolve => { release = resolve })
  const ready = new Promise<void>(resolve => { entered = resolve })
  return {
    ready,
    release,
    arm: () => { hold = true },
    beforeStoreGet: async (key: string) => {
      if (hold && key === 'run') {
        hold = false
        entered()
        await blocked
      }
    },
  }
}

test('off waits for an in-flight timer and leaves no active session behind', { timeoutMs: 60_000, options: { spread: false } }, async ($, on) => {
  const gate = heldRunRead()
  const w = world(on, [weekly(40), fiveHour(10)], { beforeStoreGet: gate.beforeStoreGet })
  await start($)
  await spare($, 'start')
  await $.turn.start({ text: 'work', turnId: 't1' })
  gate.arm()
  const ticking = w.clock.advance(MIN)
  await gate.ready
  w.limits = [weekly(48), fiveHour(25)]
  let finished = false
  const leaving = spare($, 'off').then(result => { finished = true; return result })
  for (let i = 0; i < 5000; i++) await Promise.resolve()
  const finishedBeforeRelease = finished
  gate.release()
  await ticking
  await leaving
  expect(finishedBeforeRelease).toBe(false)
  expect((await spare($, 'status')).text).toMatch(/not in a spare run/)
  const run = w.readStored!('run') as { active: Record<string, number>; spent: { seven_day: number } }
  expect(run.active).toEqual({})
  expect(run.spent.seven_day).toBe(8)
})

test('goal completion waits for an in-flight timer before leaving the run', { timeoutMs: 60_000, options: { spread: false } }, async ($, on) => {
  const gate = heldRunRead()
  const w = world(on, [weekly(40), fiveHour(10)], { beforeStoreGet: gate.beforeStoreGet })
  await start($)
  await spare($, 'start g')
  await $.turn.start({ text: 'work', turnId: 't1' })
  gate.arm()
  const ticking = w.clock.advance(MIN)
  await gate.ready
  w.limits = [weekly(48), fiveHour(25)]
  w.goalRows = [JSON.stringify({ type: 'attachment', attachment: { type: 'goal_status', met: true } })]
  let finished = false
  const completing = $.turn.complete({ answer: 'done', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' }).then(result => { finished = true; return result })
  for (let i = 0; i < 5000; i++) await Promise.resolve()
  const finishedBeforeRelease = finished
  gate.release()
  await ticking
  await completing
  expect(finishedBeforeRelease).toBe(false)
  expect(w.logs).toContain('Goal done using 27% of spare budget (8% of your weekly limit).')
  const run = w.readStored!('run') as { active: Record<string, number> }
  expect(run.active).toEqual({})
})

test('a session whose replies carry no plan limits is never judged by cached ones', { timeoutMs: 60_000 }, async ($, on) => {
  // another session saved plan figures; this one's replies report none (API-key use)
  const w = world(on, [], { isStoreSlow: true, store: { limits: { at: NOW - MIN, limits: [weekly(40), fiveHour(10)] } } })
  await start($)
  await spare($, 'start')
  await $.turn.start({ text: 'work', turnId: 't1' })
  await step($, 't1', 0)
  // the cached figures move to the 5 hour ceiling; this session's reply still carries none
  w.writeStored!('limits', { at: NOW, limits: [weekly(45), fiveHour(70)] })
  await step($, 't1', 1)
  expect(w.aborts).toEqual([])
  expect((await typed($, 'more')).text).toBe('more')
})

// a session holding older reply figures, freshly read, must not pull the shared figures down
const sharedRun = (caps: number, spread = false) => ({
  id: 'run-a',
  startedAt: NOW - HOUR,
  caps: { seven_day: caps },
  start: { seven_day: 50 },
  resets: { seven_day: WEEK_RESET },
  lead: 'seven_day',
  expiresAt: WEEK_RESET,
  spread,
  ceiling: 70,
  spent: { seven_day: 6 },
  base: { seven_day: 0 },
  last: { seven_day: 56 },
  // another session works in it, so a start joins it
  active: { 'session-x': NOW - MIN },
})

test('a stale lower figure, freshly read, never lowers the shared one', { timeoutMs: 60_000 }, async ($, on) => {
  // another session saw weekly 56% and the 5 hour window; this one still holds 54% and no 5 hour entry
  const w = world(on, [weekly(54)], { isStoreSlow: true, store: { limits: { at: NOW - MIN, limits: [weekly(56), fiveHour(30)] } } })
  await start($)
  const saved = w.readStored!('limits') as { limits: SessionRateLimit[] }
  expect(saved.limits.find(l => l.kind === 'seven_day')?.percentUsed).toBe(56)
  expect(saved.limits.find(l => l.kind === 'five_hour')?.percentUsed).toBe(30)
})

test('use that went down mid-week: a figure fresh from a reply replaces the stuck one, and the pace window starts over', { timeoutMs: 60_000 }, async ($, on) => {
  // the shared figure and the week's peak stuck at 98 and 99 while the account's real use is 31%
  const pace = { finals: { seven_day: [77, 91] }, windows: { seven_day: { resetsAt: WEEK_RESET, peak: 99, skip: 0 } } }
  const w = world(on, [weekly(31)], { isStoreSlow: true, store: { pace, limits: { at: NOW - MIN, limits: [weekly(98)] } } })
  await start($)
  // figures of unknown age (no reply seen yet in this load) never lower the shared ones
  expect((w.readStored!('limits') as { limits: SessionRateLimit[] }).limits[0]?.percentUsed).toBe(98)
  expect(String((await spare($, 'start')).text)).toMatch(/Only 0%/)
  // a reply comes in: its figures are fresh, so the lower one is the true one
  await w.clock.advance(MIN)
  await $.turn.start({ text: 'hello', turnId: 't1' })
  await $.turn.complete({ answer: 'ok', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' })
  const status = String((await spare($, 'status')).text)
  expect((w.readStored!('limits') as { limits: SessionRateLimit[] }).limits[0]?.percentUsed).toBe(31)
  const window = (w.readStored!('pace') as { windows: { seven_day: { peak: number; skip: number } } }).windows.seven_day
  expect(window.peak).toBe(31)
  expect(window.skip).toBe(0)
  expect(status).not.toMatch(/Only 0%/)
  expect(String((await spare($, 'start')).text)).toMatch(/^Spare run on/)
})

// (past what a fresh run would get, about 65% here, so joining raises no cap)
test('a stale lower figure never lets a run past its weekly cap', { timeoutMs: 60_000 }, async ($, on) => {
  const w = world(on, [weekly(67), fiveHour(20)], {
    isStoreSlow: true,
    store: { run: sharedRun(68), limits: { at: NOW - MIN, limits: [weekly(69), fiveHour(30)] } },
  })
  await start($)
  await spare($, 'start')
  await $.turn.start({ text: 'work', turnId: 't1' })
  expect(w.aborts).toEqual(['t1'])
})

test('caps are judged on the run own mark too, never below it', { timeoutMs: 60_000 }, async ($, on) => {
  // the shared figures say 67%, but the run already counted usage up to 69%
  const w = world(on, [weekly(67), fiveHour(20)], { store: { run: { ...sharedRun(68), last: { seven_day: 69 } } } })
  await start($)
  await spare($, 'start')
  await $.turn.start({ text: 'work', turnId: 't1' })
  expect(w.aborts).toEqual(['t1'])
})

test('a run left inflated by an older version is held to what the limit rose', { timeoutMs: 60_000, options: { spread: false } }, async ($, on) => {
  // 11 counted up to 63, then the mark moved back to 61 by a pre-fix session
  const inflated = { ...sharedRun(80), start: { seven_day: 52 }, spent: { seven_day: 11 }, last: { seven_day: 61 } }
  const w = world(on, [weekly(61), fiveHour(20)], { isStoreSlow: true, store: { run: inflated } })
  await start($)
  await spare($, 'start')
  await $.turn.start({ text: 'work', turnId: 't1' })
  await step($, 't1', 0)
  // mid-turn, the limit rises over the stretch already counted
  w.limits = [weekly(63), fiveHour(25)]
  await step($, 't1', 1)
  const run = w.readStored!('run') as { spent: { seven_day: number } }
  expect(run.spent.seven_day).toBeLessThanOrEqual(11)
})

test('another session counting meanwhile is never overwritten by this one', { timeoutMs: 60_000, options: { spread: false } }, async ($, on) => {
  let other: unknown
  let armed = false
  const w = world(on, [weekly(61), fiveHour(20)], {
    store: { run: { ...sharedRun(80), spent: { seven_day: 9 }, last: { seven_day: 61 } } },
    // between this session's read of the run and its write, another session counts 61 -> 63
    beforeStoreGet: async key => {
      if (armed && key === 'pace') {
        armed = false
        w.writeStored!('run', other)
      }
    },
  })
  await start($)
  await spare($, 'start')
  other = { ...(w.readStored!('run') as object), spent: { seven_day: 11 }, last: { seven_day: 63 }, active: { 'session-b': NOW } }
  w.limits = [weekly(63), fiveHour(25)]
  armed = true
  await w.clock.advance(MIN)
  const run = w.readStored!('run') as { spent: { seven_day: number }; active: Record<string, number> }
  expect(run.spent.seven_day).toBe(11)
  expect(Object.keys(run.active)).toContain('session-b')
})

// the code version guard

const OUTDATED = /^This session runs an older spare-quota than another session has used/

test('a session older than the stored version writes nothing shared, holds its run and says so', { timeoutMs: 60_000 }, async ($, on) => {
  const shared = { codeVersion: CODE_VERSION + 1, run: sharedRun(80), limits: { at: NOW - MIN, limits: [weekly(56), fiveHour(30)] } }
  const w = world(on, [weekly(58), fiveHour(40)], { isStoreSlow: true, store: shared })
  await start($)
  expect((await spare($, 'start')).text).toMatch(OUTDATED)
  expect((await bandText($))[0]).toMatch(OUTDATED)
  await $.turn.start({ text: 'work', turnId: 't1' })
  await step($, 't1', 1)
  await w.clock.advance(2 * MIN)
  for (const key of ['codeVersion', 'run', 'limits', 'pace'] as const) {
    expect(w.readStored!(key)).toEqual(key === 'pace' ? PACE : (shared as Record<string, unknown>)[key])
  }
})

test('a newer version appearing mid-run holds an opted-in session until it is restarted', { timeoutMs: 60_000, options: { spread: false } }, async ($, on) => {
  const w = world(on, [weekly(40), fiveHour(10)], { isStoreSlow: true })
  await start($)
  await spare($, 'start')
  await $.turn.start({ text: 'work', turnId: 't1' })
  await step($, 't1', 0)
  expect(w.aborts).toEqual([])
  // a session running a newer build records its version
  w.writeStored!('codeVersion', CODE_VERSION + 1)
  const before = w.readStored!('run')
  w.limits = [weekly(45), fiveHour(20)]
  await step($, 't1', 1)
  expect(w.aborts).toEqual(['t1'])
  expect((await typed($, 'more')).drop).toMatch(OUTDATED)
  expect(w.readStored!('run')).toEqual(before)
})

test('a newer session raises the stored version, and never lowers it', { timeoutMs: 60_000 }, async ($, on) => {
  const w = world(on, [weekly(40), fiveHour(10)], { isStoreSlow: true, store: { codeVersion: CODE_VERSION - 1 } })
  await start($)
  expect(w.readStored!('codeVersion')).toBe(CODE_VERSION)
  expect((await bandText($))[0]).not.toMatch(OUTDATED)
})

// an opt-in as an earlier process of this session kept it in the store
const kept = (session: Record<string, unknown>, more: Record<string, unknown> = {}) => ({ at: NOW - HOUR, session, hadLimits: true, ...more })

test('a restart restores the opt-in, and a session past its cap is held', { timeoutMs: 60_000, options: { spread: false } }, async ($, on) => {
  const w = world(on, [weekly(71), fiveHour(20)], {
    store: { run: sharedRun(68), 'optIn:session-a': kept({ runId: 'run-a', status: 'running', goal: 'the goal' }) },
  })
  await start($)
  expect(w.logs).toContainEqual('Spare run restored after a restart of this session.')
  await w.clock.advance(0)
  // it starts no work of its own, and sets no goal again: the goal survived in the transcript
  expect(w.submits).toEqual([])
  expect(w.goals).toEqual([])
  await $.turn.start({ text: 'the goal goes on', turnId: 't1' })
  expect(w.aborts).toEqual(['t1'])
  expect((await delivered($, 'more')).drop).toMatch(/^Spare run paused: the cap of/)
})

test('a restart under the cap starts no work: the next turn runs as usual', { timeoutMs: 60_000, options: { spread: false } }, async ($, on) => {
  const w = world(on, [weekly(60), fiveHour(20)], {
    store: { run: sharedRun(80), 'optIn:session-a': kept({ runId: 'run-a', status: 'running' }, { goals: ['next one'] }) },
  })
  await start($)
  await w.clock.advance(120_000)
  expect(w.submits).toEqual([])
  expect((await spare($, 'status')).text).toMatch(/^Spare run: up to 80% weekly/)
  expect((await spare($, 'queue')).text).toBe('Queued goals:\n1. next one')
})

test('a restored pause keeps its time, and picks a cut turn up only when it ends', { timeoutMs: 60_000, options: { spread: false } }, async ($, on) => {
  const until = FIVE_RESET
  const w = world(on, [weekly(50), fiveHour(70)], {
    store: { run: sharedRun(80), 'optIn:session-a': kept({ runId: 'run-a', status: 'paused', reason: 'five_hour', until, wasCut: true }) },
  })
  await start($)
  await w.clock.advance(HOUR)
  expect(w.submits).toEqual([])
  w.limits = [weekly(50), fiveHour(0, NOW + 7 * HOUR)]
  await w.clock.advance(HOUR + 2 * MIN)
  expect(w.submits).toEqual(['continue'])
})

test('a run that expired while the process was down renews on the first figures of the new week', { timeoutMs: 60_000 }, async ($, on) => {
  const old = { ...sharedRun(80), expiresAt: NOW - HOUR, resets: { seven_day: NOW - HOUR } }
  const w = world(on, [weekly(8)], {
    isStoreSlow: true,
    store: { run: old, 'optIn:session-a': kept({ runId: 'run-a', status: 'running', goal: 'g' }) },
  })
  await start($)
  await w.clock.advance(0)
  expect(w.logs).toContainEqual(expect.stringMatching(/^Spare run renewed for the new week/))
  expect(w.submits).toEqual([])
  expect((w.readStored!('run') as { id: string }).id).toMatch(/^run-week-/)
})

test('start keeps the opt-in, off removes it, and a later restart restores nothing', { timeoutMs: 60_000 }, async ($, on) => {
  const w = world(on, [weekly(40), fiveHour(10)], { isStoreSlow: true })
  await start($)
  await spare($, 'start')
  expect((w.readStored!('optIn:session-a') as { session: { status: string } }).session.status).toBe('running')
  await spare($, 'off')
  expect(w.readStored!('optIn:session-a')).toBeUndefined()
  w.logs.length = 0
  await start($)
  expect(w.logs.filter(l => l.includes('restored'))).toEqual([])
})

test('a goal met ends the kept opt-in too', { timeoutMs: 60_000, options: { spread: false } }, async ($, on) => {
  const w = world(on, [weekly(40), fiveHour(10)], { isStoreSlow: true })
  await start($)
  await spare($, 'start the goal')
  w.goalRows = [JSON.stringify({ type: 'attachment', attachment: { type: 'goal_status', met: true } })]
  await $.turn.start({ text: '', turnId: 't1' })
  await $.turn.complete({ turnId: 't1', answer: '', reason: 'answer' } as never)
  expect(w.readStored!('optIn:session-a')).toBeUndefined()
})

test('kept opt-ins are pruned: a month untouched, or past the limit, oldest first', { timeoutMs: 60_000 }, async ($, on) => {
  const many = Object.fromEntries(Array.from({ length: 205 }, (_, i) => [`optIn:s${i}`, { at: NOW - i * MIN, session: { runId: '', status: 'pending' } }]))
  const w = world(on, [weekly(40)], { isStoreSlow: true, store: { ...many, 'optIn:old': { at: NOW - 31 * 24 * HOUR, session: { runId: '', status: 'pending' } }, 'optIn:bad': 'x' } })
  await start($)
  expect(w.readStored!('optIn:s0')).toBeDefined()
  expect(w.readStored!('optIn:s199')).toBeDefined()
  expect(w.readStored!('optIn:s200')).toBeUndefined()
  expect(w.readStored!('optIn:old')).toBeUndefined()
  expect(w.readStored!('optIn:bad')).toBeUndefined()
})

test('a reply without limits, after replies with them, leaves the session judged by the shared figures', { timeoutMs: 60_000, options: { spread: false } }, async ($, on) => {
  const w = world(on, [weekly(60), fiveHour(10)], { isStoreSlow: true, store: { run: sharedRun(70) } })
  await start($)
  await spare($, 'start')
  await $.turn.start({ text: 'work', turnId: 't1' })
  await step($, 't1', 1)
  expect(w.aborts).toEqual([])
  // this session's replies stop carrying limits; another session has seen the week past the cap
  w.limits = []
  w.writeStored!('limits', { at: NOW, limits: [weekly(71), fiveHour(10)] })
  await step($, 't1', 2)
  expect(w.aborts).toEqual(['t1'])
})

test('a session never given limits still is not judged by others figures', { timeoutMs: 60_000 }, async ($, on) => {
  const w = world(on, [], { store: { limits: { at: NOW - MIN, limits: [weekly(95)] }, run: sharedRun(70) } })
  await start($)
  await spare($, 'start')
  await $.turn.start({ text: 'work', turnId: 't1' })
  await step($, 't1', 1)
  await w.clock.advance(0)
  expect(w.logs.filter(l => l.includes('restored'))).toEqual([])
  expect((await typed($, 'more')).drop).toBeUndefined()
})

test('a five_hour figure long gone is dropped from the saved limits, and the run paces by time', { timeoutMs: 60_000 }, async ($, on) => {
  const w = world(on, [weekly(41)], { isStoreSlow: true, store: { limits: { at: NOW - MIN, limits: [fiveHour(1, NOW - 3 * 24 * HOUR), weekly(40)] } } })
  await start($)
  await spare($, 'start')
  const saved = w.readStored!('limits') as { limits: SessionRateLimit[] }
  expect(saved.limits.map(l => l.kind)).toEqual(['seven_day'])
  await $.turn.start({ text: 'work', turnId: 't1' })
  w.limits = [weekly(45)]
  await step($, 't1', 1)
  expect(w.aborts).toEqual(['t1'])
  expect(await bandText($)).toEqual([expect.stringMatching(/^Spare run paused until .* to keep your week even\./)])
  expect((await typed($, 'more')).drop).toBeUndefined()
  expect((await delivered($, 'a schedule')).drop).toMatch(/Prompts you didn't type wait until then/)
})


// A usual week of 98%: 65% used two thirds in leaves nothing spare, whatever a plain start asks.
const FAST = { finals: { seven_day: [98] }, windows: {} }

test('a limit run starts and paces where no spare is forecast, and a plain start is still refused', { timeoutMs: 60_000 }, async ($, on) => {
  const w = world(on, [weekly(65)], { isStoreSlow: true, store: { pace: FAST } })
  await start($)
  expect((await spare($, 'start')).text).toMatch(/^No spare run: .*\/spare-quota start up to <n>%: <goal> runs toward a limit you set instead\.$/)
  expect(w.readStored!('run')).toBeUndefined()
  const text = (await spare($, 'start up to 80%: the big task')).text!
  expect(text).toMatch(/^Spare run on\. Spare run: up to your limit of 80% weekly, paced to the reset Goal: the big task This run can take your weekly use to 80%, paced evenly to the reset .*forecast to reach 98% by then, so this run can use quota you will need yourself\.$/)
  expect(w.goals).toEqual([])
  await w.clock.advance(0)
  expect(w.goals).toEqual(['the big task'])
  const run = w.readStored!('run') as { caps: Record<string, number>; limit: number }
  expect(run.caps).toEqual({ seven_day: 80 })
  expect(run.limit).toBe(80)
  // ahead of the even pace: the turn is cut until the time it names
  await $.turn.start({ text: '', turnId: 't1' })
  w.limits = [weekly(67)]
  await step($, 't1', 1)
  expect(w.aborts).toEqual(['t1'])
  const status = (await spare($, 'status')).text!
  expect(status).toMatch(/^Spare run paused until .* to keep your week even\. Your own prompts still go through\. Your limit of 80% holds until the weekly reset/)
  expect(status).toContain('Your limit: up to 80% of the weekly limit')
})

test('a limit at or below current use, or no percentage at all, is refused and starts nothing', { timeoutMs: 60_000 }, async ($, on) => {
  const w = world(on, [weekly(65)], { isStoreSlow: true, store: { pace: FAST } })
  await start($)
  expect((await spare($, 'start up to 60%: x')).text).toBe('No spare run: A limit of 60% is at or below what is already used: seven_day is at 65%.')
  expect((await spare($, 'start up to lots%: x')).text).toMatch(/^No spare run: "up to lots%" is not a limit/)
  expect(w.readStored!('run')).toBeUndefined()
  expect(w.readStored!('optIn:session-a')).toBeUndefined()
  await w.clock.advance(0)
  expect(w.goals).toEqual([])
})

test('the limit is hard in the last 5 hours, and the person\'s own use past it holds the run', { timeoutMs: 60_000 }, async ($, on) => {
  const reset = NOW + 7 * HOUR
  const w = world(on, [weekly(65, reset)], { store: { pace: FAST } })
  await start($)
  await spare($, 'start up to 70%')
  await w.clock.advance(3 * HOUR)
  w.limits = [weekly(70, reset)]
  await $.turn.start({ text: '', turnId: 't1' })
  expect(w.aborts).toEqual(['t1'])
  expect((await spare($, 'status')).text).toMatch(/^Spare run paused: your limit of 70% is reached\. Your own prompts still go through\. It renews on spare alone at the weekly reset/)
  // the limit holds background work: what the person types still goes, said once
  expect((await typed($, 'more')).drop).toBeUndefined()
  expect((await typed($, 'and more')).drop).toBeUndefined()
  expect(w.logs.filter(l => l.startsWith('Your prompt runs'))).toEqual(['Your prompt runs; background work stays held at your 70% limit.'])
  expect((await delivered($, 'a schedule')).drop).toMatch(/Prompts you didn't type wait until then/)
})

test('a limit is restored after a restart, the pause stands, and status shows it', { timeoutMs: 60_000 }, async ($, on) => {
  const run = { ...sharedRun(80, true), limit: 80, caps: { seven_day: 80 }, start: { seven_day: 65 }, startedAt: NOW - HOUR, last: { seven_day: 67 } }
  const w = world(on, [weekly(67)], {
    isStoreSlow: true,
    store: {
      pace: FAST,
      run,
      'optIn:session-a': kept({ runId: 'run-a', status: 'paused', reason: 'pace', until: NOW + HOUR, goal: 'the goal', limit: 80, wasCut: true }),
    },
  })
  await start($)
  expect(w.logs).toContainEqual('Spare run restored after a restart of this session.')
  expect(w.submits).toEqual([])
  expect((await spare($, 'status')).text).toContain('Your limit: up to 80% of the weekly limit')
  // a turn from before the restart, were one to run: background work, so it is cut
  await $.turn.start({ text: '', turnId: 't1' })
  expect(w.aborts).toEqual(['t1'])
  expect((w.readStored!('optIn:session-a') as { session: { limit: number } }).session.limit).toBe(80)
})

test('a pending limit starts from the first reading, or ends the session if it is already passed', { timeoutMs: 60_000 }, async ($, on) => {
  const w = world(on, [], { isStoreSlow: true, store: { pace: FAST } })
  await start($)
  expect((await spare($, 'start up to 80%: g')).text).toBe('Spare run on. It runs toward your limit of 80%, checked against the first reply\'s usage figures. Goal: g')
  expect((w.readStored!('optIn:session-a') as { session: { limit: number } }).session.limit).toBe(80)
  w.limits = [weekly(65)]
  await $.turn.start({ text: '', turnId: 't1' })
  await step($, 't1', 1)
  expect((w.readStored!('run') as { limit: number }).limit).toBe(80)
  expect(w.logs).toContainEqual(expect.stringMatching(/^This run can take your weekly use to 80%/))
})

test('queued goals run under the limit, and it ends with the week', { timeoutMs: 60_000 }, async ($, on) => {
  const reset = NOW + 2 * HOUR
  const w = world(on, [weekly(65, reset)], { isStoreSlow: true, store: { pace: FAST } })
  await start($)
  await spare($, 'queue second')
  await spare($, 'start up to 80%: first')
  w.goalRows = [JSON.stringify({ type: 'attachment', attachment: { type: 'goal_status', met: true } })]
  await $.turn.start({ text: '', turnId: 't1' })
  await $.turn.complete({ turnId: 't1', answer: '', reason: 'answer' } as never)
  expect(w.logs).toContainEqual(expect.stringMatching(/^Goal met\. Next queued goal: second/))
  expect((w.readStored!('run') as { limit: number }).limit).toBe(80)
  // the week resets: no limit carries over, and with no spare the renewal waits
  w.limits = [weekly(1, reset + WEEK)]
  await w.clock.advance(reset - NOW + MIN)
  expect(w.logs).toContainEqual('Your limit of 80% ended with the week. The run renews on spare alone.')
  expect((w.readStored!('run') as { limit?: number }).limit).toBeUndefined()
})

// A goal keeps working in one turn: each step past the Stop is its continuation, no prompt raised.
async function pacePaused($: Engine, on: On, goal = 'the goal', reset = WEEK_RESET) {
  const w = world(on, [weekly(65, reset)], { isStoreSlow: true, store: { pace: FAST } })
  await start($)
  await spare($, `start up to 80%${goal ? `: ${goal}` : ''}`)
  await w.clock.advance(0)
  await $.turn.start({ text: '', turnId: 'bg' })
  w.limits = [weekly(67, reset)]
  await step($, 'bg', 1)
  expect(w.aborts).toEqual(['bg'])
  await $.turn.complete({ turnId: 'bg', answer: '', reason: 'aborted' } as never)
  w.aborts.length = 0
  return w
}

test('a typed prompt passes a pace pause, its turn runs, and the goal\'s continuation is held', { timeoutMs: 60_000 }, async ($, on) => {
  const w = await pacePaused($, on)
  expect((await typed($, 'a question')).drop).toBeUndefined()
  await $.turn.start({ text: 'a question', turnId: 'mine' })
  await step($, 'mine', 0)
  await step($, 'mine', 1)
  await step($, 'mine', 2)
  expect(w.aborts).toEqual([])
  // the reply ends: the goal's Stop check then continues in the same turn, which is background work
  await $.classic.Stop({ stop_hook_active: false, transcript_path: '/t.jsonl' } as never)
  await step($, 'mine', 3)
  expect(w.aborts).toEqual(['mine'])
  await $.turn.complete({ turnId: 'mine', answer: '', reason: 'aborted' } as never)
  // what the person spent stays theirs, and the run is still paused
  expect((await spare($, 'status')).text).toMatch(/^Spare run paused until/)
})

test('only a person\'s prompt passes: a schedule, a peer, a notification, an SDK host and a plugin wait', { timeoutMs: 60_000 }, async ($, on) => {
  const w = await pacePaused($, on)
  for (const kind of ['scheduled-trigger', 'task-notification', 'peer', 'sdk'] as const) {
    expect((await delivered($, 'not typed', kind)).drop).toMatch(/to keep your week even/)
  }
  expect((await $.prompt.submit({ text: 'continue', wait: false, origin: { kind: 'plugin', name: 'other' } })).drop).toMatch(/to keep your week even/)
  // a turn that isn't a typed prompt's is still cut
  await $.turn.start({ text: 'continue', turnId: 't2' })
  expect(w.aborts).toEqual(['t2'])
  // the remote control bridge is the person too
  expect((await $.prompt.submit({ text: 'from my phone', wait: false, origin: { kind: 'bridge' } })).drop).toBeUndefined()
})

test('a prompt typed over a running turn runs on through a pace pause, and starts its own turn by its text', { timeoutMs: 60_000 }, async ($, on) => {
  const w = world(on, [weekly(65)], { isStoreSlow: true, store: { pace: FAST } })
  await start($)
  await spare($, 'start up to 80%: the goal')
  await $.turn.start({ text: '', turnId: 'bg' })
  await $.prompt.submit({ text: 'typed over it', wait: false, turnId: 'bg', origin: { kind: 'composer' } })
  w.limits = [weekly(67)]
  await step($, 'bg', 1)
  expect(w.aborts).toEqual([])
  await $.classic.Stop({ stop_hook_active: false, transcript_path: '/t.jsonl' } as never)
  await step($, 'bg', 2)
  expect(w.aborts).toEqual(['bg'])
  await $.turn.complete({ turnId: 'bg', answer: '', reason: 'aborted' } as never)
  w.aborts.length = 0
  await $.turn.start({ text: 'typed over it', turnId: 'mine' })
  await step($, 'mine', 1)
  expect(w.aborts).toEqual([])
})

test('a typed turn crossing the limit runs to its end; the goal\'s continuation after it is held', { timeoutMs: 60_000 }, async ($, on) => {
  const w = await pacePaused($, on)
  await typed($, 'a question')
  await $.turn.start({ text: 'a question', turnId: 'mine' })
  w.limits = [weekly(81)]
  await step($, 'mine', 1)
  await step($, 'mine', 2)
  expect(w.aborts).toEqual([])
  expect((await spare($, 'status')).text).toMatch(/^Spare run paused: your limit of 80% is reached/)
  await $.classic.Stop({ stop_hook_active: false, transcript_path: '/t.jsonl' } as never)
  await step($, 'mine', 3)
  expect(w.aborts).toEqual(['mine'])
})

test('a typed turn reaching the stop line is cut, and the next typed prompt waits', { timeoutMs: 60_000 }, async ($, on) => {
  const w = await pacePaused($, on)
  await typed($, 'a question')
  await $.turn.start({ text: 'a question', turnId: 'mine' })
  w.limits = [weekly(99)]
  await step($, 'mine', 1)
  expect(w.aborts).toEqual(['mine'])
  await $.turn.complete({ turnId: 'mine', answer: '', reason: 'aborted' } as never)
  expect((await typed($, 'more')).drop).toBe('Weekly use is at the stop line of 99%, so your own prompts wait too: past it, use can spill into paid extra usage. /spare-quota off turns the spare run off.')
})

test('at the weekly cap a typed prompt passes and its turn runs on, while a continuation is held', { timeoutMs: 60_000, options: { spread: false } }, async ($, on) => {
  const w = world(on, [weekly(50), fiveHour(10)])
  await start($)
  await spare($, 'start the goal')
  w.limits = [weekly(71), fiveHour(10)]
  await w.clock.advance(MIN)
  expect((await spare($, 'status')).text).toMatch(/^Spare run paused: the cap of \d+% is reached\. Your own prompts still go through\./)
  expect((await delivered($, 'a schedule')).drop).toMatch(/Prompts you didn't type wait until then/)
  expect((await typed($, 'more')).drop).toBeUndefined()
  expect(w.logs).toContainEqual(expect.stringMatching(/^Your prompt runs; background work stays held at the \d+% weekly cap\.$/))
  await $.turn.start({ text: 'more', turnId: 'mine' })
  w.limits = [weekly(75), fiveHour(20)]
  await step($, 'mine', 1)
  expect(w.aborts).toEqual([])
  await $.classic.Stop({ stop_hook_active: false, transcript_path: '/t.jsonl' } as never)
  await step($, 'mine', 2)
  expect(w.aborts).toEqual(['mine'])
})

test('the stop line still refuses a typed prompt, and so does the 5 hour ceiling', { timeoutMs: 60_000, options: { spread: false } }, async ($, on) => {
  const reset = NOW + 3 * HOUR
  const w = world(on, [weekly(50, reset), fiveHour(10)])
  await start($)
  await spare($, 'start')
  // the last 5 hours: the run may go to the stop line, and holds everyone there
  w.limits = [weekly(99, reset), fiveHour(10)]
  await w.clock.advance(MIN)
  expect((await typed($, 'more')).drop).toMatch(/^Weekly use is at the stop line of 99%, so your own prompts wait too/)
})

test('the 5 hour ceiling stays as it was: a typed prompt waits at it', { timeoutMs: 60_000, options: { spread: false } }, async ($, on) => {
  const w = world(on, [weekly(50), fiveHour(10)])
  await start($)
  await spare($, 'start')
  w.limits = [weekly(55), fiveHour(70)]
  await w.clock.advance(MIN)
  expect((await typed($, 'more')).drop).toMatch(/^Spare run paused: the 5 hour window is at 70%\..* New prompts wait until then\./)
})

test('a pause that ends during a typed turn picks the work up only after it', { timeoutMs: 60_000 }, async ($, on) => {
  // 15 points over 10 hours: at 67, the pace has passed it 80 minutes in
  const w = await pacePaused($, on, '', NOW + 10 * HOUR)
  await typed($, 'a question')
  await $.turn.start({ text: 'a question', turnId: 'mine' })
  await w.clock.advance(HOUR)
  await step($, 'mine', 1)
  expect((await spare($, 'status')).text).toMatch(/^Spare run paused until/)
  await w.clock.advance(HOUR)
  expect((await spare($, 'status')).text).toMatch(/^Spare run: up to your limit/)
  expect(w.submits).not.toContain('continue')
  await $.classic.Stop({ stop_hook_active: false, transcript_path: '/t.jsonl' } as never)
  await $.turn.complete({ turnId: 'mine', answer: '', reason: 'answer' } as never)
  await w.clock.advance(0)
  expect(w.submits).toContain('continue')
})

test('a goal met in a typed turn during a pause ends the run there', { timeoutMs: 60_000 }, async ($, on) => {
  const w = await pacePaused($, on)
  await typed($, 'finish it')
  await $.turn.start({ text: 'finish it', turnId: 'mine' })
  w.goalRows = [JSON.stringify({ type: 'attachment', attachment: { type: 'goal_status', met: true } })]
  await $.turn.complete({ turnId: 'mine', answer: '', reason: 'answer' } as never)
  expect(w.logs).toContainEqual(expect.stringMatching(/^Goal done using \d+% of budget/))
  expect(w.readStored!('optIn:session-a')).toBeUndefined()
})

test('a plain session beside a live limit run is refused, not joined', { timeoutMs: 60_000 }, async ($, on) => {
  const live = { ...sharedRun(80, true), limit: 80, active: { other: NOW } }
  const w = world(on, [weekly(65)], { isStoreSlow: true, store: { pace: { finals: { seven_day: [60] }, windows: {} }, run: live }, sid: 'session-b' })
  await start($)
  expect((await spare($, 'start')).text).toMatch(/^No spare run: A run up to your limit of 80% is live in another session\./)
  expect(w.readStored!('optIn:session-b')).toBeUndefined()
  expect((await spare($, 'start up to 80%')).text).toMatch(/^Joined the spare run\./)
})

// Account B, as a tool that lends Claude Code other accounts' allowance (Claude Graft) answers
// with it: its own week, resetting in five days, while A's (WEEK_RESET) still runs.
const B_RESET = NOW + 5 * 24 * HOUR
const otherAccountId = (w: World) => (w.readStored!('accounts') as { id: string }[]).find(a => a.id !== '')!.id

test('a conversation moved to another account follows that account, and each keeps its own run and pace', { timeoutMs: 60_000 }, async ($, on) => {
  const w = world(on, [weekly(40), fiveHour(10)], { isStoreSlow: true })
  await start($)
  expect((await spare($, 'start')).text).toMatch(/^Spare run on\. Spare run: up to 70% weekly/)
  const runA = w.readStored!('run') as { id: string; caps: Record<string, number>; spent: Record<string, number> }
  // the next reply comes from account B
  await $.turn.start({ text: 'work', turnId: 't1' })
  w.limits = [weekly(5, B_RESET)]
  await step($, 't1', 1)
  expect(w.aborts).toEqual([])
  expect(w.logs).toContainEqual(expect.stringMatching(/^Spare run moved with this conversation to the account now answering it: up to \d+% of that account's week\.$/))
  const id = otherAccountId(w)
  const runB = w.readStored!(`run@${id}`) as { id: string; resets: Record<string, number> }
  expect(runB.resets.seven_day).toBe(B_RESET)
  // A's run and pace are untouched: no early end, no mid-week figure saved as a past week
  const runAfter = w.readStored!('run') as typeof runA & { over?: string }
  expect([runAfter.id, runAfter.caps, runAfter.spent, runAfter.over]).toEqual([runA.id, runA.caps, runA.spent, undefined])
  expect((w.readStored!('pace') as { finals: Record<string, number[]> }).finals.seven_day).toEqual([60])
  expect((w.readStored!(`limits@${id}`) as { limits: { percentUsed: number }[] }).limits[0]!.percentUsed).toBe(5)
  expect((w.readStored!('limits') as { limits: { kind: string; percentUsed: number }[] }).limits.find(l => l.kind === 'seven_day')!.percentUsed).toBe(40)
  // and back on A, it joins A's run again
  w.limits = [weekly(41), fiveHour(11)]
  await step($, 't1', 2)
  expect(w.aborts).toEqual([])
  expect(w.logs).toContain("Spare run moved with this conversation to the account now answering it, and joined that account's spare run.")
  expect((w.readStored!('optIn:session-a') as { session: { runId: string; account: string } }).session).toMatchObject({ runId: runA.id, account: '' })
})

test('a move to an account with too little spare waits, and never spends past it', { timeoutMs: 60_000 }, async ($, on) => {
  const w = world(on, [weekly(40), fiveHour(10)], { isStoreSlow: true })
  await start($)
  await spare($, 'start')
  await $.turn.start({ text: 'work', turnId: 't1' })
  // B is on pace to use its whole week
  w.limits = [weekly(85, B_RESET)]
  await step($, 't1', 1)
  expect(w.aborts).toEqual(['t1'])
  expect(w.logs).toContainEqual(expect.stringMatching(/^Spare run waiting: this conversation is now answered by another account, and under 10% of that account's week is forecast unused\./))
})

test('a session not opted in, answered by another account, writes nothing to the first one', { timeoutMs: 60_000 }, async ($, on) => {
  const w = world(on, [weekly(40), fiveHour(10)], { isStoreSlow: true })
  await start($)
  await spare($, 'status')
  const limitsA = w.readStored!('limits')
  // its next look (a minute on) reads account B
  w.limits = [weekly(30, B_RESET)]
  await w.clock.advance(2 * MIN)
  expect(w.readStored!('limits')).toEqual(limitsA)
  expect(w.readStored!(`limits@${otherAccountId(w)}`)).toBeDefined()
  const pace = w.readStored!('pace') as { finals: Record<string, number[]>; windows: Record<string, { resetsAt: number; peak: number }> }
  expect(pace.finals.seven_day).toEqual([60])
  expect(pace.windows.seven_day).toEqual({ resetsAt: WEEK_RESET, peak: 40 })
})

test('a session whose own figures are from a week that has since reset makes no account of them', { timeoutMs: 60_000 }, async ($, on) => {
  // another session already read the new week
  const store = { accounts: [{ id: '', resetsAt: SOON + WEEK, seenAt: SOON + MIN }], limits: { at: SOON + MIN, limits: [weekly(2, SOON + WEEK)] } }
  const w = world(on, [weekly(40, SOON)], { isStoreSlow: true, store })
  await w.clock.set(SOON + 2 * MIN)
  await start($)
  await spare($, 'status')
  expect((w.readStored!('accounts') as { id: string }[]).map(a => a.id)).toEqual([''])
})
