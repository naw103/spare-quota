// @ts-nocheck
import test from 'node:test'
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { appendFileSync, mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'

import { onHook, onCommand, MAX_CONTINUES } from '../codex/adapter.ts'
import { newestReading } from '../codex/logs.ts'
import { assess, checkRun, startRun, HOUR, WEEK, FIVE_HOURS } from '../core/index.ts'

// Cases from the 2026-12-21 review: holds that must not let work past a promised stop, the
// renewal's bounds, and what the Codex log reader keeps. Synthetic readings throughout.
const now = Date.parse('2026-10-25T12:00:00Z')
const reset = now + WEEK / 3
const iso = (time) => new Date(time).toISOString()
const weekly = (percentUsed, ends = reset, kind = 'weekly') => ({
  kind,
  percentUsed,
  windowMs: WEEK,
  resetsAt: iso(ends),
})
const short = (percentUsed, ends = now + 2 * HOUR) => ({
  kind: '5 hour',
  percentUsed,
  windowMs: FIVE_HOURS,
  resetsAt: iso(ends),
})
const world = () => {
  const data = { pace: { finals: { weekly: [60] }, windows: {} } }
  const storage = {
    get: async (key) => structuredClone(data[key]),
    set: async (key, val) => {
      data[key] = structuredClone(val)
    },
  }
  const at = (limits, time = now) => ({
    storage,
    now: time,
    newest: () => undefined,
    own: {
      ids: [],
      hasReplied: true,
      isUnreadable: false,
      hasNoLimits: limits === null,
      reading: limits === null ? undefined : { at: time, limits },
    },
  })
  const start = (w, goal, key = 'a', settings = {}) =>
    onCommand({ action: 'start', spread: false, goal, ...settings }, key, [key], w)
  const hook = (event, w, key = 'a', extra = {}) => onHook(event, { session_id: key, ...extra }, w)
  return { data, storage, at, start, hook }
}

test('A new weekly limit must be enforced on a run that is already working', async () => {
  const { start, hook, at, data } = world()
  await start(at([weekly(40)]), 'up to 60%: check docs')
  const result = await hook('PreToolUse', at([weekly(41), weekly(99, reset, 'model weekly')], now + 1000))
  assert.equal(result?.hookSpecificOutput?.permissionDecision, 'deny')
})

test('A weekly cap and a 70% short-window ceiling together must still hold a typed prompt', async () => {
  const { start, hook, at, data } = world()
  await start(at([weekly(40), short(10)]), 'up to 60%: check docs')
  const later = at([weekly(60), short(70)], now + 1000)
  const typed = await hook('UserPromptSubmit', later, 'a', { prompt: 'A question' })
  const tool = await hook('PreToolUse', later)
  assert.equal(typed?.decision, 'block')
})

test('The session with --no-renew must end even when another session renews first', async () => {
  const { start, hook, at, data } = world()
  const first = at([weekly(40)])
  await start(first, 'check docs', 'a', { renew: false })
  await hook('PreToolUse', first)
  await start(at([weekly(40)], now + 1), 'check links', 'b')
  assert.equal(data.sessions.a.state.runId, data.sessions.b.state.runId)
  const next = at([weekly(1, reset + WEEK)], reset + HOUR)
  await hook('PreToolUse', next, 'b')
  assert.equal(data.run.resets.weekly, reset + WEEK)
  const out = await hook('Stop', next, 'a', { last_assistant_message: 'Part way there' })
  assert.equal(data.sessions.a.state.status, 'ended')
  assert.notEqual(out?.decision, 'block')
})

test('Stop must not continue a pending renewal indefinitely when replies have no limits', async () => {
  const { start, hook, at, data } = world()
  await start(at([weekly(40)]), 'check docs')
  const first = await hook('Stop', at([weekly(40)], reset + 1000))
  assert.equal(first?.decision, 'block')
  const next = at(null, reset + 2000)
  let more = 0
  for (let i = 0; i < MAX_CONTINUES + 1; i++) {
    if ((await hook('Stop', next, 'a', { last_assistant_message: 'In progress' }))?.decision !== 'block') break
    more++
  }
  assert.equal(more, 0)
})

test('A typed turn with no other activity is personal usage even when it starts below the cap', async () => {
  const { start, hook, at, data } = world()
  await start(at([weekly(40)]), 'up to 60%')
  await hook('UserPromptSubmit', at([weekly(40)]), 'a', { prompt: 'explain this' })
  assert.equal(data.sessions.a.isPersonTurn, true)
  await hook('PreToolUse', at([weekly(43)], now + 30000))
  await hook('Stop', at([weekly(45)], now + 60000), 'a', { last_assistant_message: 'Done' })
  assert.equal(data.run.spent.weekly, 0)
  assert.equal(data.pace.windows.weekly.skip ?? 0, 0)
})

test("a goal's continuation after a typed turn is the run's from its own prompt on", async () => {
  const { start, hook, at, data } = world()
  await start(at([weekly(40)]), 'up to 60%: check docs')
  await hook('UserPromptSubmit', at([weekly(40)]), 'a', { prompt: 'explain this' })
  await hook('PreToolUse', at([weekly(43)], now + 30000))
  const stop = await hook('Stop', at([weekly(45)], now + 60000), 'a', { last_assistant_message: 'Done' })
  assert.equal(stop?.decision, 'block')
  assert.equal(data.run.spent.weekly, 0)
  await hook('UserPromptSubmit', at([weekly(45)], now + 61000), 'a', { prompt: stop.reason })
  assert.equal(data.sessions.a.isPersonTurn, false)
  await hook('PreToolUse', at([weekly(48)], now + 90000))
  await hook('Stop', at([weekly(50)], now + 120000), 'a', { last_assistant_message: 'More' })
  assert.equal(data.run.spent.weekly, 5)
})

test('A short-lived model limit must not release another week with days left', () => {
  const base = [weekly(40), weekly(10, now + 2 * HOUR, 'model weekly')]
  const { run } = startRun(assess(base, now), now, { spread: true }, 'x')
  assert.ok(run.caps.weekly < 80)
  const check = checkRun(run, assess([weekly(80), base[1]], now + 60000), now + 60000)
  assert.equal(check.verdict.state, 'paused')
})


function logWorld(t, rows) {
  const w = world()
  const root = mkdtempSync(resolve(tmpdir(), 'spare-review-case-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const d = new Date(now)
  const day = resolve(
    root,
    String(d.getFullYear()),
    String(d.getMonth() + 1).padStart(2, '0'),
    String(d.getDate()).padStart(2, '0'),
  )
  mkdirSync(day, { recursive: true })
  const ownPath = resolve(day, 'rollout-review-a.jsonl')
  const write = (records) => records.map((r) => JSON.stringify(r) + '\n').join('')
  const append = (records) => appendFileSync(ownPath, write(records))
  writeFileSync(ownPath, write([{ type: 'session_meta', payload: { id: 'a' } }, ...rows]))
  const state = (time = now) => ({ storage: w.storage, ownPath, now: time, newest: () => newestReading(root, time) })
  return { ...w, state, ownPath, append }
}
const event = (used, at = now, id = 'codex', minutes = 10080) => ({
  timestamp: iso(at),
  type: 'event_msg',
  payload: {
    type: 'token_count',
    rate_limits: {
      limit_id: id,
      primary: {
        used_percent: used,
        window_minutes: minutes,
        resets_at: (minutes === 300 ? now + 2 * HOUR : reset) / 1000,
      },
    },
  },
})
const output = (text) => ({
  timestamp: iso(now),
  type: 'response_item',
  payload: { type: 'function_call_output', output: text },
})

test('Only an actual usage event should change the validity of a reading', async (t) => {
  const { state, start, append, hook, data } = logWorld(t, [event(40)])
  await start(state(), 'up to 60%: check docs')
  append([
    event(62, now + 1000),
    { type: 'event_msg', timestamp: iso(now + 1500), payload: { type: 'user_message', message: 'token_count' } },
  ])
  const out = await hook('PreToolUse', state(now + 2000))
  assert.equal(out?.hookSpecificOutput?.permissionDecision, 'deny')
})

test('A first scan must include the current short window even if a later row only reports weekly', async (t) => {
  const { state, start, hook, data } = logWorld(t, [
    event(85, now - 2000, 'codex', 300),
    output('z'.repeat(600000)),
    event(40),
  ])
  await start(state(), 'up to 60%: check docs')
  const out = await hook('PreToolUse', state(now + 1000))
  assert.equal(out?.hookSpecificOutput?.permissionDecision, 'deny')
})

test('No raw transcript fragments should be copied into the store for a session that never opted in', async (t) => {
  const marker = 'review-example-ordinary-tool-result'
  const { state, hook, data } = logWorld(t, [event(40), output(marker)])
  await hook('PreToolUse', state())
  const stored = Object.values(data.cursors ?? {}).some((c) =>
    Buffer.from(c.mark, 'base64').toString().includes(marker),
  )
  assert.equal(stored, false)
})

test('An old weekly reading alone is insufficient to reject a fresh session that has no replies', async () => {
  const { start, at, storage, data } = world()
  await storage.set('limits', { at: now - 2 * HOUR, limits: [weekly(75, now - HOUR)] })
  const out = await start(
    { ...at([]), own: { hasReplied: false, ids: ['a'], hasNoLimits: false, isUnreadable: false } },
    'check docs',
  )
  assert.equal(data.sessions?.a?.state.status, 'pending')
})

test('A run should leave the current window enough room to reach the stop line after the later windows', () => {
  const pace = { weekly: { typical: 60, skip: 0, perWindow: 8 } }
  const reading = (use, s, t) => assess([weekly(use, now + 12 * HOUR), short(s)], t, pace)
  const a = reading(79, 0, now)
  const { run } = checkRun(startRun(a, now, { spread: true }, 'x').run, a, now)
  const when = now + 60000
  const out = checkRun(run, reading(81, 25, when), when)
  assert.equal(out.verdict.state, 'running')
})

test('two weekly limits both present at the start are enforced', async () => {
  const { start, hook, at } = world()
  await start(at([weekly(40), weekly(30, reset, 'model weekly')]), 'up to 60%: check docs')
  const out = await hook('PreToolUse', at([weekly(41), weekly(99, reset, 'model weekly')], now + 1000))
  assert.equal(out?.hookSpecificOutput?.permissionDecision, 'deny')
})
test('the short-window ceiling alone holds a typed prompt', async () => {
  const { start, hook, at } = world()
  await start(at([weekly(40), short(10)]), 'up to 60%: check docs')
  const out = await hook('UserPromptSubmit', at([weekly(45), short(70)], now + 1000), 'a', { prompt: 'A question' })
  assert.equal(out?.decision, 'block')
})
test('--no-renew ends a single session', async () => {
  const { start, hook, at, data } = world()
  await start(at([weekly(40)]), 'check docs', 'a', { renew: false })
  const out = await hook('Stop', at([weekly(1, reset + WEEK)], reset + HOUR), 'a', {
    last_assistant_message: 'In progress',
  })
  assert.equal(data.sessions.a.state.status, 'ended')
  assert.notEqual(out?.decision, 'block')
})
test('a valid reading limits an unfinished goal to 100 continuations', async () => {
  const { start, hook, at } = world()
  await start(at([weekly(40)]), 'check docs')
  const next = at([weekly(40)], now + 1000)
  let n = 0
  for (let i = 0; i < MAX_CONTINUES + 2; i++) {
    if ((await hook('Stop', next, 'a', { last_assistant_message: 'In progress' }))?.decision !== 'block') break
    n++
  }
  assert.equal(n, MAX_CONTINUES)
})
test('a later reading with the same timestamp still wins after the cursor is saved', async (t) => {
  const { state, start, hook, append } = logWorld(t, [event(40)])
  await start(state(), 'up to 60%: check docs')
  append([event(41, now + 1), event(62, now + 1)])
  const out = await hook('PreToolUse', state(now + 1000))
  assert.equal(out?.hookSpecificOutput?.permissionDecision, 'deny')
})

test('an opted-in session keeps only a digest of its log in the cursor', async (t) => {
  const marker = 'review-example-ordinary-tool-result'
  const { state, start, hook, data } = logWorld(t, [event(40), output(marker)])
  await start(state(), 'check docs')
  await hook('PreToolUse', state(now + 1000))
  const cursors = Object.values(data.cursors ?? {})
  assert.ok(cursors.length > 0)
  for (const c of cursors) assert.match(c.mark, /^sha256:/)
  assert.ok(!JSON.stringify(data).includes(Buffer.from(marker).toString('base64').slice(0, 12)))
})
