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

const BAND = {
  plugin: 'spare-quota',
  component: 'AbovePrompt',
  props: {
    hasSurvey: false,
    isCollapsed: false,
    isWorking: false,
    maxRows: 10,
    bodyColumns: 120,
    scroll: { offset: 0, bodyRows: 10 },
    view: {},
  },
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
// a prompt nobody typed here
const delivered = (
  $: Engine,
  text: string,
  kind: 'scheduled-trigger' | 'task-notification' | 'sdk' | 'peer' = 'scheduled-trigger',
) => $.prompt.submit({ text, wait: false, origin: { kind } as never })

async function step($: Engine, turnId: string, index: number) {
  const stream = $.turn.step({ turnId, index, model: 'claude-opus-5-5', messageCount: 2 * index + 1 })
  for await (const _ of stream) void _
}

async function footerText($: Engine, surface: (typeof SURFACES)[number] = 'terminal'): Promise<string> {
  const ui = await $.ui.mount({ ...FOOTER, surface })
  const text = (await ui.findAll({ type: 'Text' })).map((t) => String(t.text)).join('')
  await ui.unmount()
  return text
}

async function bandText($: Engine, surface: (typeof SURFACES)[number] = 'terminal'): Promise<string[]> {
  const ui = await $.ui.mount({ ...BAND, surface })
  const texts = (await ui.findAll({ type: 'Text' })).map((t) => String(t.text))
  await ui.unmount()
  return texts
}

// Cases from the 2026-12-21 review, with the same event mocks and timing conventions as
// tests/spare.test.tsx: holds that must not let work past a promised stop, the renewal's one
// step, and what a restart, an account move or a new conversation may carry over.
test(
  'The short-window ceiling still applies when a typed prompt hits two limits',
  { timeoutMs: 60000, options: { spread: false } },
  async ($, on) => {
    const w = world(on, [weekly(40), fiveHour(10)], { isStoreSlow: true })
    await start($)
    await spare($, 'start up to 60%')
    w.limits = [weekly(60), fiveHour(70)]
    await w.clock.advance(MIN)
    expect((await typed($, 'my question')).drop).toMatch(/5 hour/)
  },
)
test(
  'A model-specific limit first seen after start still holds the run',
  { timeoutMs: 60000, options: { spread: false } },
  async ($, on) => {
    const w = world(on, [weekly(40)], { isStoreSlow: true })
    await start($)
    await spare($, 'start up to 60%')
    await $.turn.start({ text: 'work', turnId: 'bg' })
    w.limits = [weekly(41), { ...weekly(99), kind: 'seven_day_opus' }]
    await step($, 'bg', 1)
    expect(w.aborts).toContain('bg')
  },
)
test(
  'A new scheduled routine waits for its own first reply if only old expired figures are cached',
  { timeoutMs: 60000 },
  async ($, on) => {
    const w = world(on, [], {
      isStoreSlow: true,
      store: { limits: { at: NOW - 2 * HOUR, limits: [weekly(80, NOW - HOUR)] } },
    })
    await start($)
    const result = await spare($, 'start categorize inbox')
    expect(result.text).toMatch(/^Spare run on/)
    await w.clock.advance(0)
    expect(w.goals).toContain('categorize inbox')
  },
)
test(
  'A weekly renewal without new readings is limited to one step',
  { timeoutMs: 60000, options: { spread: false } },
  async ($, on) => {
    const w = world(on, [weekly(40, NOW + MIN)], { isStoreSlow: true })
    await start($)
    await spare($, 'start check docs')
    await w.clock.advance(2 * MIN)
    expect((w.readStored!('optIn:session-a') as any).session.status).toBe('pending')
    w.limits = []
    await $.turn.start({ text: 'work', turnId: 'bg' })
    await step($, 'bg', 0)
    await step($, 'bg', 1)
    await step($, 'bg', 2)
    await step($, 'bg', 3)
    expect(w.aborts).toContain('bg')
  },
)
test('Switching accounts clears activity on the account the turn left', { timeoutMs: 60000 }, async ($, on) => {
  const w = world(on, [weekly(40)], { isStoreSlow: true })
  await start($)
  await spare($, 'start')
  await $.turn.start({ text: 'work', turnId: 'bg' })
  w.limits = [weekly(5, NOW + 5 * 24 * HOUR)]
  await step($, 'bg', 1)
  await $.turn.complete({ turnId: 'bg', answer: 'ok', reason: 'answer' } as never)
  expect((w.readStored!('run') as any).active).toEqual({})
})
test('Turning off a session preserves its queue in restart storage', { timeoutMs: 60000 }, async ($, on) => {
  const w = world(on, [weekly(40)], { isStoreSlow: true })
  await start($)
  await spare($, 'start goal one')
  await spare($, 'queue goal two')
  expect((w.readStored!('optIn:session-a') as any).goals).toEqual(['goal two'])
  await spare($, 'off')
  expect((await spare($, 'queue')).text).toContain('goal two')
  expect((w.readStored!('optIn:session-a') as any)?.goals).toEqual(['goal two'])
})
test(
  'A completed goal already in the transcript cannot finish a later start before its first status row',
  { timeoutMs: 60000 },
  async ($, on) => {
    const w = world(on, [weekly(40)], { isStoreSlow: true })
    w.goalRows = [JSON.stringify({ type: 'attachment', attachment: { type: 'goal_status', met: true } })]
    await start($)
    await spare($, 'start do a new task')
    await w.clock.advance(0)
    await $.turn.start({ text: 'do a new task', turnId: 'bg' })
    await $.turn.complete({ turnId: 'bg', answer: 'still working', reason: 'answer' } as never)
    expect((w.readStored!('optIn:session-a') as any)?.session?.goal).toBe('do a new task')
  },
)
test(
  'An expired opt-in is not restored when its own session is the first one to restart',
  { timeoutMs: 60000 },
  async ($, on) => {
    const old = {
      at: NOW - 35 * 24 * HOUR,
      session: { runId: 'old', status: 'running', goal: 'task from last month' },
      hadLimits: true,
    }
    const w = world(on, [weekly(40)], { isStoreSlow: true, store: { 'optIn:session-a': old } })
    await start($)
    expect(w.readStored!('optIn:session-a')).toBeUndefined()
  },
)

test(
  'A change in session ID cannot carry an old opt-in or queue to a new conversation',
  { timeoutMs: 60000, options: { spread: false } },
  async ($, on) => {
    const opts = { isStoreSlow: true, sid: 'session-a' }
    const w = world(on, [weekly(40)], opts)
    await start($)
    await spare($, 'start up to 60%: first')
    await spare($, 'queue second')
    await w.clock.advance(0)
    opts.sid = 'session-b'
    w.limits = [weekly(65)]
    await $.turn.start({ text: 'new conversation', turnId: 'b' })
    expect({ aborts: w.aborts, other: w.readStored!('optIn:session-b'), q: (await spare($, 'queue')).text }).toEqual({
      aborts: [],
      other: undefined,
      q: 'No goals queued. /spare-quota queue <goal> adds one.',
    })
  },
)
test(
  'Typed work underneath the limit is personal usage in Claude',
  { timeoutMs: 60000, options: { spread: false } },
  async ($, on) => {
    const w = world(on, [weekly(40)], { isStoreSlow: true })
    await start($)
    await spare($, 'start up to 60%')
    await typed($, 'my question')
    await $.turn.start({ text: 'my question', turnId: 'own' })
    w.limits = [weekly(45)]
    await step($, 'own', 1)
    await $.classic.Stop({ stop_hook_active: false, transcript_path: '/t.jsonl' } as never)
    await $.turn.complete({ turnId: 'own', answer: 'done', reason: 'answer' } as never)
    expect((w.readStored!('run') as any).spent.seven_day).toBe(0)
  },
)
test(
  "a goal's steps after a typed turn's Stop are the run's, the reply before them the person's",
  { timeoutMs: 60000, options: { spread: false } },
  async ($, on) => {
    const w = world(on, [weekly(40)], { isStoreSlow: true })
    await start($)
    await spare($, 'start up to 60%: check docs')
    await typed($, 'my question')
    await $.turn.start({ text: 'my question', turnId: 'own' })
    w.limits = [weekly(45)]
    await step($, 'own', 1)
    await $.classic.Stop({ stop_hook_active: false, transcript_path: '/t.jsonl' } as never)
    // the goal's Stop hook goes on with the same turn: its first step finds the person's last reply
    w.limits = [weekly(47)]
    await step($, 'own', 2)
    expect((w.readStored!('run') as any).spent.seven_day).toBe(0)
    w.limits = [weekly(50)]
    await step($, 'own', 3)
    await $.turn.complete({ turnId: 'own', answer: 'done', reason: 'answer' } as never)
    expect((w.readStored!('run') as any).spent.seven_day).toBe(3)
  },
)
test(
  'a typed turn that starts and ends during a cap hold stays personal',
  { timeoutMs: 60000, options: { spread: false } },
  async ($, on) => {
    const w = world(on, [weekly(40)], { isStoreSlow: true })
    await start($)
    await spare($, 'start up to 60%')
    w.limits = [weekly(60)]
    await w.clock.advance(MIN)
    expect((await typed($, 'my question')).drop).toBeUndefined()
    await $.turn.start({ text: 'my question', turnId: 'own' })
    w.limits = [weekly(65)]
    await step($, 'own', 1)
    await $.turn.complete({ turnId: 'own', answer: 'done', reason: 'answer' } as never)
    expect((w.readStored!('run') as any).spent.seven_day).toBe(0)
  },
)
test('no previous readings lets a fresh routine start pending', { timeoutMs: 60000 }, async ($, on) => {
  const w = world(on, [], { isStoreSlow: true })
  await start($)
  expect((await spare($, 'start categorize inbox')).text).toMatch(/^Spare run on/)
  await w.clock.advance(0)
  expect(w.goals).toContain('categorize inbox')
})
