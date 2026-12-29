// Cases from the 2026-12-21 follow-up reviews (N1 to N14, R1 to R5 and R10, U1, U5 and U7, V6, then W3): stops a renewal, a replaced run
// or a late limit must keep, limits a plain start must keep, and what a cold log read must see.
// Synthetic readings and in-memory or temporary stores throughout.
import test from 'node:test'
import assert from 'node:assert/strict'
import { onCommand, onHook } from '../codex/adapter.ts'
import { HOUR, WEEK, FIVE_HOURS } from '../core/index.ts'
import type { Command, HookInput, World } from '../codex/adapter.ts'
import type { Limit, Run, PaceStore } from '../core/index.ts'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { execFileSync } from 'node:child_process'

const now = Date.parse('2026-10-25T12:00:00Z')
const reset = now + WEEK / 3
const iso = (t: number) => new Date(t).toISOString()
const weekly = (percentUsed: number, ends = reset): Limit =>
  ({ kind: 'weekly', percentUsed, windowMs: WEEK, resetsAt: iso(ends) })
const short = (percentUsed: number): Limit =>
  ({ kind: '5 hour', percentUsed, windowMs: FIVE_HOURS, resetsAt: iso(now + 2 * HOUR) })

function fixture() {
  const data = new Map<string, unknown>()
  data.set('pace', { finals: { weekly: [60] }, windows: {} })
  const at = (limits: Limit[], time = now): World => ({
    storage: {
      get: async key => structuredClone(data.get(key)),
      set: async (key, value) => { data.set(key, structuredClone(value)) },
    },
    now: time,
    newest: () => undefined,
    own: { ids: [], hasReplied: true, isUnreadable: false, hasNoLimits: false, reading: { at: time, limits } },
  })
  const command = (args: Command, w: World, key = 'a') => onCommand(args, key, [key], w)
  const hook = (event: string, w: World, extra: HookInput = {}) =>
    onHook(event, { session_id: 'a', ...extra }, w)
  const run = () => data.get('run') as Run
  const pace = () => data.get('pace') as PaceStore
  return { at, command, hook, run, pace }
}

test('N1 • weekly renewal must respect an unexpired five-hour ceiling', async () => {
  const { at, command, hook } = fixture()
  const boundary = now + HOUR
  const limits = [weekly(40, boundary), short(99)]
  await command({ action: 'start', goal: 'up to 60%: finish docs' }, at(limits))
  assert.equal((await hook('UserPromptSubmit', at(limits, boundary - 1), { prompt: 'hi' }))?.decision, 'block')
  const reply = await hook('UserPromptSubmit', at(limits, boundary + 1000), { prompt: 'hi' })
  assert.equal(reply?.decision, 'block', JSON.stringify(reply))
})

test('N2 • a plain start in B must not restart A above the explicit limit A just hit', async () => {
  const { at, command, hook, run } = fixture()
  await command({ action: 'start', goal: 'up to 45%: check docs' }, at([weekly(40)]))
  const first = await hook('Stop', at([weekly(40)], now + 1000), { last_assistant_message: 'In progress' })
  assert.equal(first?.decision, 'block')
  const held = await hook('PreToolUse', at([weekly(45)], now + 2000))
  assert.match(JSON.stringify(held), /deny/)
  const b = await command({ action: 'start', goal: 'review links' }, at([weekly(45)], now + 3000), 'b')
  const stop = await hook('Stop', at([weekly(45)], now + 4000), { last_assistant_message: 'In progress' })
  assert.notEqual(stop?.decision, 'block', JSON.stringify({ b, stop, cap: run().caps.weekly }))
})

test('N3 • a learned window value must not release the rest of a custom limit early', async () => {
  const { at, command, hook, run } = fixture()
  const frame = (p: number, s: number, t: number) => at([weekly(p, now + 12 * HOUR), short(s)], t)
  await command({ action: 'status' }, frame(38, 0, now - 100000))
  await command({ action: 'start', spread: true, goal: 'up to 46%: check docs' }, frame(40, 25, now))
  assert.equal(run().window?.reach.weekly, 42)
  const tool = await hook('PreToolUse', frame(42, 50, now + 1000))
  assert.match(JSON.stringify(tool ?? {}), /deny/)
})

test('N4 • background usage after a same-window reset must stay out of personal pace', async () => {
  const { at, command, hook, pace, run } = fixture()
  await command({ action: 'start', spread: false, goal: 'up to 80%: work' }, at([weekly(40)]))
  for (const [i, point] of [40, 60, 0, 10].entries()) {
    await hook('PreToolUse', at([weekly(point)], now + i * 1000))
  }
  const window = pace().windows.weekly
  assert.equal(window?.skip, 10, JSON.stringify({ window, spent: run().spent }))
})

test('N5 • no-renew must preserve the queue when the current goal finishes at the reset', async () => {
  const { at, command, hook } = fixture()
  await command({ action: 'start', goal: 'one', renew: false }, at([weekly(40)]))
  await command({ action: 'queue', goal: 'two' }, at([weekly(40)]))
  const fresh = at([weekly(1, reset + WEEK)], reset + 1000)
  const stop = await hook('Stop', fresh, { last_assistant_message: 'Done.\nSPARE GOAL MET' })
  assert.notEqual(stop?.decision, 'block')
  await command({ action: 'off' }, fresh)
  assert.match(await command({ action: 'queue' }, fresh), /1\. two/)
})

test('N6 • changing the goal inside a typed turn must preserve that turn through Stop', async () => {
  const { at, command, hook } = fixture()
  await command({ action: 'start', goal: 'up to 42%: first' }, at([weekly(40)]))
  await hook('UserPromptSubmit', at([weekly(40)], now + 1000), { prompt: 'Change goal, then check the report' })
  await hook('PreToolUse', at([weekly(40)], now + 2000))
  await command({ action: 'start', goal: 'up to 42%: second' }, at([weekly(40)], now + 3000))
  const tool = await hook('PreToolUse', at([weekly(43)], now + 4000))
  assert.equal(tool?.hookSpecificOutput, undefined)
})

test('N7 • disabled pacing must not be advertised on the next limit run', async () => {
  const { at, command, run } = fixture()
  await command({ action: 'start', spread: false }, at([weekly(40)]))
  await command({ action: 'off' }, at([weekly(40)]))
  const text = await command({ action: 'start', goal: 'up to 65%: check docs' }, at([weekly(40)], now + 1000))
  assert.equal(run().spread, false)
  assert.doesNotMatch(text, /paced (evenly )?to the reset/)
})

test('N8 • the suggested join command must use the actual fractional limit', async () => {
  const { at, command, hook } = fixture()
  await command({ action: 'start', goal: 'up to 72.5%: work' }, at([weekly(40)]))
  await hook('PreToolUse', at([weekly(40)], now + 1000))
  const text = await command({ action: 'start' }, at([weekly(40)], now + 2000), 'b')
  assert.match(text, /start up to 72\.5%/)
})

test('N9 • a plain start before the first reply should retain the pending custom limit', async () => {
  const { at, command, hook, run } = fixture()
  const blank = { ...at([]), own: { ids: ['a'], hasReplied: false, isUnreadable: false, hasNoLimits: false } }
  const first = await command({ action: 'start', goal: 'up to 45%: check docs' }, blank)
  assert.match(first, /45%/)
  const again = await command({ action: 'start' }, { ...blank, now: now + 1000 })
  const stop = await hook('Stop', at([weekly(46)], now + 2000), { last_assistant_message: 'Halfway there' })
  assert.notEqual(stop?.decision, 'block', JSON.stringify({ again, stop, run: run()?.caps }))
})

test('N10 • a first scan should find a still-current second weekly limit older than five hours', () => {
  const time = Date.now()
  const today = new Date(time)
  const resetSeconds = Math.floor((time + 2 * 24 * HOUR) / 1000)
  const attempt = (hours: number) => {
    const root = mkdtempSync(join(tmpdir(), 'cold-scan-' + hours + '-'))
    const env = { ...process.env, CODEX_HOME: root, CODEX_THREAD_ID: 'sample', SPARE_QUOTA_STORE: join(root, 'review.json') }
    const runCli = (args: string[], input = '') => execFileSync('./codex/spare-quota', ['codex', ...args], {encoding:'utf8', input, env}).trim()
    const day = join(root, 'sessions', String(today.getFullYear()), String(today.getMonth()+1).padStart(2,'0'), String(today.getDate()).padStart(2,'0'))
    mkdirSync(day, {recursive:true})
    const path = join(day, 'rollout-review-sample.jsonl')
    const event = (id: string, used: number, t: number) => ({
      type: 'event_msg', timestamp: iso(t), payload: {type: 'token_count', rate_limits: {limit_id: id,
        primary: {used_percent: used, window_minutes: 10080, resets_at: resetSeconds}}}
    })
    const rows = [
      { type: 'session_meta', payload: {id:'sample'} },
      event('model', 99, time - hours * HOUR),
      { type: 'response_item', payload: {type: 'function_call_output', output: 'z'.repeat(600000)} },
      event('codex', 40, time)
    ]
    writeFileSync(path, rows.map(r => JSON.stringify(r)).join('\n')+'\n')
    const startMessage = runCli(['start', 'up to 60%: check docs'])
    const stop = runCli(['hook', 'Stop'], JSON.stringify({session_id:'sample', transcript_path:path, last_assistant_message:'In progress'}))
    return { startMessage, stop }
  }
  const four = attempt(4)
  const six = attempt(6)
  assert.match(four.startMessage, /model weekly is at 99%/)
  assert.equal(four.stop, '{}')
  assert.deepEqual(six, four)
})

test('N11 • no-renew still applies when another session discovers an earlier reset and renews first', async () => {
  const { at, command, hook, run } = fixture()
  const boundary = now + HOUR
  const limits = [weekly(40), {...weekly(10, boundary), kind: 'model weekly'}]
  await command({ action: 'start', renew: false, spread: false, goal: 'docs' }, at([weekly(40)]))
  await hook('PreToolUse', at([weekly(40)], now + 100))
  await command({ action: 'start', goal: 'links' }, at([weekly(40)], now + 200), 'b')
  const original = run().id
  await hook('PreToolUse', at(limits, now + 300), {session_id: 'b'})
  assert.equal(run().expiresAt, boundary)
  const fresh = [weekly(41), {...weekly(1, boundary + WEEK), kind: 'model weekly'}]
  await hook('PreToolUse', at(fresh, boundary + 1000), {session_id:'b'})
  assert.notEqual(run().id, original)
  const stop = await hook('Stop', at(fresh, boundary + 2000), { last_assistant_message: 'half done' })
  assert.notEqual(stop?.decision, 'block', JSON.stringify({ stop, run: run().id }))
})

test('N12 • a new weekly kind with no spare should hold even near its own reset', async () => {
  const { at, command, hook, run } = fixture()
  const limits = [weekly(40), {...weekly(96, now + 2 * HOUR), kind: 'model weekly'}]
  await command({ action: 'start', goal: 'check docs' }, at([weekly(40)]))
  const tool = await hook('PreToolUse', at(limits, now + 1000))
  const stop = await hook('Stop', at(limits, now + 2000), { last_assistant_message:'not done' })
  assert.match(JSON.stringify(tool ?? {}), /deny/, JSON.stringify({ tool, stop, caps: run().caps }))
})

test('N13 • a second kind resetting five minutes later is still a successor for --no-renew', async () => {
  const { at, command, hook, run } = fixture()
  const boundary = now + HOUR
  const other = {...weekly(10, boundary + 5 * 60000), kind: 'model weekly'}
  const limits = [weekly(40, boundary), other]
  await command({ action: 'start', renew: false, spread: false, goal: 'docs' }, at(limits))
  await hook('PreToolUse', at(limits, now + 100))
  await command({ action: 'start', goal: 'links' }, at(limits, now + 200), 'b')
  const original = run().id
  assert.equal(run().expiresAt, boundary)
  const fresh = [weekly(1, boundary + WEEK), other]
  await hook('PreToolUse', at(fresh, boundary + 1000), {session_id:'b'})
  assert.notEqual(run().id, original)
  const stop = await hook('Stop', at(fresh, boundary + 2000), { last_assistant_message: 'half done' })
  assert.notEqual(stop?.decision, 'block', JSON.stringify({ stop, run: run().id, expiresAt: iso(run().expiresAt) }))
})

test('N14 • a weekly reset cannot reopen another kind that is still at the stop line', async () => {
  const { at, command, hook } = fixture()
  const first = now + HOUR
  const other = (p: number) => ({ ...weekly(p, first + 5 * 60000), kind: 'model weekly' })
  await command({ action: 'start', goal: 'docs', spread: false }, at([weekly(40, first),other(40)]))
  const blocked = await hook('PreToolUse', at([weekly(40, first),other(99)], first-1000))
  assert.match(JSON.stringify(blocked), /deny/)
  const fresh = [weekly(1, first + WEEK),other(99)]
  const stop = await hook('Stop', at(fresh, first + 1000), { last_assistant_message: 'not done' })
  const typed = await hook('UserPromptSubmit', at(fresh, first + 2000), { prompt: 'hi' })
  assert.deepEqual({continued:stop?.decision === 'block', blocked:typed?.decision === 'block'}, {continued:false, blocked:true}, JSON.stringify({stop, typed}))
})

test('Control • the first reading over a pending limit normally stops the goal', async () => {
  const { at, command, hook } = fixture()
  const blank = { ...at([]), own: { ids: ['a'], hasReplied: false, isUnreadable: false, hasNoLimits: false } }
  await command({ action: 'start', goal: 'up to 45%: check docs' }, blank)
  const stop = await hook('Stop', at([weekly(46)], now + 2000), { last_assistant_message: 'Halfway there' })
  assert.notEqual(stop?.decision, 'block')
  assert.match(String(stop?.systemMessage), /45%/)
})

test('Control • a plain start with no spare on the model week is refused near reset', async () => {
  const { at, command } = fixture()
  const limits = [weekly(40), {...weekly(96, now + 2 * HOUR), kind: 'model weekly'}]
  const message = await command({ action: 'start', goal: 'check docs' }, at(limits))
  assert.match(message, /No spare run/)
})


test('Control • a renewal held behind the 5 hour ceiling goes on once that window resets', async () => {
  const { at, command, hook } = fixture()
  const boundary = now + HOUR
  await command({ action: 'start', goal: 'docs' }, at([weekly(40, boundary), short(99)]))
  const held = await hook('Stop', at([weekly(40, boundary), short(99)], boundary + 1000), { last_assistant_message: 'not done' })
  assert.notEqual(held?.decision, 'block')
  assert.match(String(held?.systemMessage), /5 hour window is at 99%/)
  // the 5 hour window has reset: the old week's figures are all that is left, so the renewal
  // goes on for the step whose reply brings the new week's
  const later = now + 2 * HOUR + 1000
  const fresh: Limit = { kind: '5 hour', percentUsed: 0, windowMs: FIVE_HOURS, resetsAt: iso(later + FIVE_HOURS) }
  const stop = await hook('Stop', at([weekly(40, boundary), fresh], later), { last_assistant_message: 'not done' })
  assert.equal(stop?.decision, 'block', JSON.stringify(stop))
})

test('R1 • a replacement with an effective cap above the explicit limit must not continue the original goal', async () => {
  const { at, command, hook, run } = fixture()
  const end = now + HOUR
  const view = (p: number, seconds: number) => at([weekly(p, end)], now + seconds * 1000)
  await command({ action: 'start', goal: 'up to 90%: check docs' }, view(88, 0))
  const paused = await hook('PreToolUse', view(89, 10))
  assert.match(JSON.stringify(paused), /deny/)
  const b = await command({ action: 'start', goal: 'review links' }, view(89, 11), 'b')
  const stop = await hook('Stop', view(90, 120), { last_assistant_message: 'In progress' })
  assert.notEqual(stop?.decision, 'block', JSON.stringify({ b, frozen: run()?.caps, stop }))
})

test('R2 • a late weekly limit with insufficient spare stays held until its reset', async () => {
  const { at, command, hook, run } = fixture()
  await command({ action: 'start', goal: 'check docs' }, at([weekly(40)]))
  const limits = [weekly(40), { ...weekly(65), kind: 'model weekly' }]
  const denied = await hook('PreToolUse', at(limits, now + 1000))
  assert.match(JSON.stringify(denied), /deny/)
  const before = run()
  await hook('Stop', at(limits, now + 2000), { last_assistant_message: 'In progress' })
  await hook('UserPromptSubmit', at(limits, now + 12 * HOUR - 5000), { prompt: 'continue' })
  const stop = await hook('Stop', at(limits, now + 12 * HOUR), { last_assistant_message: 'In progress' })
  assert.notEqual(stop?.decision, 'block', JSON.stringify({ before: before.caps, after: run().caps, held: run().held, stop }))
})

test('R3 • starting via a tool in the first typed turn keeps the remaining tools personal', () => {
  const time = Date.now()
  const today = new Date(time)
  const root = mkdtempSync(join(tmpdir(), 'in-turn-'))
  const env = { ...process.env, CODEX_HOME: root, CODEX_THREAD_ID: 'sample', SPARE_QUOTA_STORE: join(root, 'review.json') }
  const exec = (args: string[], input = '') => execFileSync('./codex/spare-quota', ['codex', ...args], { encoding: 'utf8', input, env }).trim()
  const day = join(root, 'sessions', String(today.getFullYear()), String(today.getMonth() + 1).padStart(2, '0'), String(today.getDate()).padStart(2, '0'))
  mkdirSync(day, { recursive: true })
  const path = join(day, 'rollout-review-sample.jsonl')
  const event = (used: number, t: number) => ({
    type: 'event_msg', timestamp: iso(t), payload: { type: 'token_count', rate_limits: { limit_id: 'codex',
      primary: { used_percent: used, window_minutes: 10080, resets_at: Math.floor((time + 2 * 24 * HOUR) / 1000) } } }
  })
  const hook = (name: string, extra = {}) => exec(['hook', name], JSON.stringify({ session_id: 'sample', transcript_path: path, ...extra }))
  writeFileSync(path, JSON.stringify({ type: 'session_meta', payload: { id: 'sample' }}) + '\n' + JSON.stringify(event(40, time - 2000)) + '\n')
  hook('UserPromptSubmit', { prompt: 'Start the docs goal under 42%, then check the report for me' })
  hook('PreToolUse', { tool_name: 'Bash' })
  const start = exec(['start', 'up to 42%: check docs'])
  assert.match(start, /Spare run on/)
  writeFileSync(path, JSON.stringify(event(43, time - 1000)) + '\n', { flag: 'a' })
  const tool = hook('PreToolUse', { tool_name: 'Bash' })
  const stop = JSON.parse(hook('Stop', { last_assistant_message: 'I checked the report' }))
  assert.notEqual(stop.decision, 'block')
  assert.doesNotMatch(tool, /"permissionDecision":"deny"/)
})

test('R4 • a full same-date reset must remove the previous run’s contribution from personal pace', async () => {
  const { at, command, hook, run, pace } = fixture()
  const view = (p: number, seconds: number) => at([weekly(p)], now + seconds * 1000)
  await command({ action: 'start', goal: 'up to 85%', spread: false }, view(40, 0))
  await hook('PreToolUse', view(40, 1))
  await hook('Stop', view(60, 2))
  assert.equal(run().spent.weekly, 20)
  await command({ action: 'off' }, view(60, 3))
  await command({ action: 'start', goal: 'up to 85%', spread: false }, view(60, 4))
  assert.equal(run().base?.weekly, 20)
  await hook('UserPromptSubmit', view(0, 5), { prompt: 'Explain this to me' })
  await hook('Stop', view(10, 6))
  const after = pace().windows.weekly
  const beforeReset = { after, spent: run().spent, base: run().base }
  await hook('UserPromptSubmit', at([weekly(1, reset + WEEK)], reset + 1000), { prompt: 'New week' })
  assert.equal(pace().finals.weekly?.at(-1), 10, JSON.stringify({ beforeReset, finals: pace().finals }))
})

test('R5 • a plain start in a new week should not mark a prior limit as replaced after it expired', async () => {
  const { at, command, hook, run } = fixture()
  const end = now + 60_000
  await command({ action: 'start', goal: 'up to 20%: check docs' }, at([weekly(10, end)]))
  const fresh = [weekly(1, end + WEEK)]
  const b = await command({ action: 'start', goal: 'review links' }, at(fresh, end + 1000), 'b')
  const stop = await hook('Stop', at(fresh, end + 2000), { last_assistant_message: 'In progress' })
  assert.equal(stop?.decision, 'block', JSON.stringify({ b, stop, cap: run().caps }))
})

test('R10 • a held model cap below the stop line should still allow typed work in the final hours', async () => {
  const { at, command, hook } = fixture()
  const end = now + 2 * HOUR
  const week = weekly(40, end)
  await command({ action: 'start', goal: 'check docs' }, at([week]))
  const limits = [week, { ...weekly(96, end), kind: 'model weekly' }]
  const tool = await hook('PreToolUse', at(limits, now + 1000))
  assert.match(JSON.stringify(tool), /deny/)
  await hook('Stop', at(limits, now + 2000), { last_assistant_message: 'In progress' })
  const typed = await hook('UserPromptSubmit', at(limits, now + 3000), { prompt: 'My question' })
  assert.notEqual(typed?.decision, 'block', JSON.stringify(typed))
})

test('U1 • in the last hours at 99%, status agrees with the refusal of a typed prompt', async () => {
  const { at, command, hook } = fixture()
  const end = now + 2 * HOUR
  const week = weekly(40, end)
  await command({ action: 'start', goal: 'check docs' }, at([week]))
  const limits = [week, { ...weekly(99, end), kind: 'model weekly' }]
  const tool = await hook('PreToolUse', at(limits, now + 1000))
  assert.match(JSON.stringify(tool), /deny/)
  const typed = await hook('UserPromptSubmit', at(limits, now + 2000), { prompt: 'My question' })
  assert.equal(typed?.decision, 'block')
  const status = await command({ action: 'status' }, at(limits, now + 3000))
  assert.doesNotMatch(status, /Your own prompts still go through/, JSON.stringify({ typed, status }))
})

test('U5 • a credit cannot turn inherited usage into work by the second run', async () => {
  const { at, command, hook, run } = fixture()
  const view = (p: number, sec: number) => at([weekly(p)], now + sec * 1000)
  await command({ action: 'start', goal: 'up to 85%', spread: false }, view(40, 0))
  await hook('PreToolUse', view(40, 1))
  await hook('Stop', view(60, 2))
  assert.equal(run().spent.weekly, 20)
  await command({ action: 'off' }, view(60, 3))
  await command({ action: 'start', goal: 'up to 85%: docs', spread: false }, view(60, 4))
  assert.equal(run().base?.weekly, 20)
  await hook('UserPromptSubmit', view(60, 5), { prompt: 'My own work' })
  await hook('PreToolUse', view(70, 6))
  assert.deepEqual(run().active, {})
  const before = run()
  const stop = await hook('Stop', view(10, 7), { last_assistant_message: 'SPARE GOAL MET' })
  assert.match(String(stop?.systemMessage), /using 0%/, JSON.stringify({ before, stop, spent: run().spent, base: run().base }))
})

test('U7 • the held model week must not be labelled with the earlier general reset', async () => {
  const { at, command, hook } = fixture()
  const generalEnd = now + HOUR
  const modelEnd = now + 4 * HOUR
  const week = weekly(40, generalEnd)
  const limits = [week, { ...weekly(96, modelEnd), kind: 'model weekly' }]
  await command({ action: 'start', goal: 'check docs' }, at([week]))
  const tool = await hook('PreToolUse', at(limits, now + 1000))
  assert.match(JSON.stringify(tool), /deny/)
  const status = await command({ action: 'status' }, at(limits, now + 2000))
  const wrongTime = new Date(generalEnd).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })
  assert.ok(!status.includes('until its reset at ' + wrongTime), status)
})

test('Control • a model limit above its own cap should still admit typed work below the stop line', async () => {
  const { at, command, hook } = fixture()
  const end = now + HOUR
  const week = weekly(40, end)
  await command({ action: 'start', goal: 'review' }, at([week]))
  const limits = [week, { ...weekly(96, end), kind: 'model weekly' }]
  await hook('PreToolUse', at(limits, now + 1000))
  const typed = await hook('UserPromptSubmit', at(limits, now + 2000), { prompt: 'My question' })
  assert.notEqual(typed?.decision, 'block')
})

test('V6 • another session seeing a credit should preserve already recorded background work', async () => {
  const { account, assess, mergeRuns, runSpent } = await import('../core/index.ts')
  const { at, command, run } = fixture()
  const reading = (p: number) => assess([weekly(p)], now)
  await command({ action: 'start', goal: 'up to 85%: review', spread: false }, at([weekly(40)]))
  // Nobody was working for the run from 40 to 60. A starts working at 60.
  const shared = account(run(), reading(60), 'a', true, now + 1000)
  assert.equal(runSpent(shared), 0)
  // A records its ten points. B has read the earlier snapshot and sees the subsequent credit.
  const stored = account(shared, reading(70), 'a', false, now + 2000)
  const stale = account(shared, reading(50), 'b', false, now + 3000)
  const serial = account(stored, reading(50), 'b', false, now + 3000)
  assert.equal(runSpent(stored), 10)
  assert.equal(runSpent(serial), 10)
  // B reads the latest stored version before writing to it.
  const merged = mergeRuns(stored, stale, 'b')!
  assert.equal(merged.last.weekly, 50)
  assert.equal(runSpent(merged), runSpent(serial), JSON.stringify({ stored: stored.spent, serial: serial.spent, merged: merged.spent }))
})

test('W3 • concurrent personal usage followed by a credit must not become background spending', async () => {
  const { account, assess, mergeRuns, runSpent } = await import('../core/index.ts')
  const { at, command, hook, run } = fixture()
  const reading = (p: number) => assess([weekly(p)], now)
  const view = (p: number, sec: number) => at([weekly(p)], now + sec * 1000)
  await command({ action: 'start', goal: 'up to 85%', spread: false }, view(40, 0))
  await hook('PreToolUse', view(40, 1))
  await hook('Stop', view(60, 2))
  await command({ action: 'off' }, view(60, 3))
  await command({ action: 'start', goal: 'up to 85%: review', spread: false }, view(60, 4))
  const shared = run()
  assert.equal(shared.base?.weekly, 20)
  assert.deepEqual(shared.active, {})
  // A records personal use. B saw the same original run and now observes a credit.
  const latest = account(shared, reading(70), 'a', false, now + 5000)
  const mine = account(shared, reading(20), 'b', false, now + 6000)
  const serial = account(latest, reading(20), 'b', false, now + 6000)
  assert.deepEqual([latest, mine, serial].map(runSpent), [0, 0, 0])
  const merged = mergeRuns(latest, mine, 'b')!
  assert.equal(runSpent(merged), 0, JSON.stringify({
    serial: { base: serial.base, spent: serial.spent },
    merged: { base: merged.base, spent: merged.spent, currentRun: runSpent(merged) },
  }))
})

test('Control • only the other account’s history pushes the model below 10% spare', async () => {
  const { assess } = await import('../core/index.ts')
  const limits = [{ kind: 'seven_day_opus', percentUsed: 61, resetsAt: new Date(now + 55 * HOUR).toISOString() }]
  const own = assess(limits, now, { seven_day_opus: { typical: 50, skip: 0 } })
  const other = assess(limits, now, { seven_day_opus: { typical: 100, skip: 0 } })
  assert.equal(own.hasSpare, true)
  assert.equal(other.hasSpare, false)
  assert.equal(Math.floor(own.lead!.unused), 12)
  assert.equal(Math.floor(other.lead!.unused), 8)
})
