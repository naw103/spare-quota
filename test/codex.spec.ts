import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, readFileSync, renameSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { GOAL_MARK, GO_ON, findSession, onCommand, onHook, saveStopAt } from '../codex/adapter.ts'
import type { World } from '../codex/adapter.ts'
import { findLog, newestReading, readLog, readLogFrom, readingOf } from '../codex/logs.ts'
import type { Reading } from '../codex/logs.ts'
import { FileStorage, clearIfStale, withLock } from '../codex/store.ts'
import type { Run } from '../core/index.ts'

const NOW = Date.parse('2026-10-25T12:00:00Z')
const HOUR = 3_600_000
const WEEK_RESET = NOW + (7 * 24 * HOUR) / 3
const secs = (t: number) => Math.round(t / 1000)

// token_count lines as Codex writes them (the two shapes seen: weekly alone, and 5 hour + weekly)
const weeklyOnly = (used: number, at = NOW) =>
  JSON.stringify({
    timestamp: new Date(at).toISOString(),
    type: 'event_msg',
    payload: {
      type: 'token_count',
      info: { total_token_usage: {}, last_token_usage: {}, model_context_window: 258400 },
      rate_limits: {
        limit_id: 'codex',
        limit_name: null,
        primary: { used_percent: used, window_minutes: 10080, resets_at: secs(WEEK_RESET) },
        secondary: null,
        credits: { has_credits: false, unlimited: false, balance: '0' },
        plan_type: 'prolite',
        rate_limit_reached_type: null,
      },
    },
  })
const withFiveHour = (five: number, week: number, at = NOW) =>
  JSON.stringify({
    timestamp: new Date(at).toISOString(),
    type: 'event_msg',
    payload: {
      type: 'token_count',
      rate_limits: {
        limit_id: 'codex',
        primary: { used_percent: five, window_minutes: 300, resets_at: secs(NOW + 2 * HOUR) },
        secondary: { used_percent: week, window_minutes: 10080, resets_at: secs(WEEK_RESET) },
      },
    },
  })
const apiKeyLine = JSON.stringify({ timestamp: new Date(NOW).toISOString(), type: 'event_msg', payload: { type: 'token_count', info: {}, rate_limits: null } })
const meta = (id: string) => JSON.stringify({ timestamp: new Date(NOW).toISOString(), type: 'session_meta', payload: { id, session_id: `s-${id}`, cwd: '/w' } })

// a usual week of 60%: 40% used two thirds in is on pace for 60%, so the cap is 70%
const PACE = { finals: { weekly: [60], '5 hour': [50] }, windows: {} }

function setup(lines: string[] = [], other?: Reading) {
  const dir = mkdtempSync(join(tmpdir(), 'spare-codex-'))
  const log = join(dir, 'rollout-2026-10-25T08-00-00-abc.jsonl')
  writeFileSync(log, [meta('abc'), ...lines].join('\n') + '\n')
  const storage = new FileStorage(join(dir, 'store.json'))
  const w = (now = NOW): World => ({ storage, now, newest: () => other, own: readLog(log) })
  const write = (more: string[]) => writeFileSync(log, [meta('abc'), ...more].join('\n') + '\n')
  return { dir, log, storage, w, write }
}

async function seeded(lines: string[]) {
  const s = setup(lines)
  await s.storage.set('pace', PACE)
  return s
}

test('readingOf: the weekly-only shape', () => {
  const r = readingOf(weeklyOnly(19))!
  assert.equal(r.at, NOW)
  assert.deepEqual(r.limits, [{ kind: 'weekly', percentUsed: 19, resetsAt: new Date(secs(WEEK_RESET) * 1000).toISOString(), windowMs: 10080 * 60_000 }])
})

test('readingOf: the 5 hour + weekly shape', () => {
  const r = readingOf(withFiveHour(30, 40))!
  assert.deepEqual(r.limits.map(l => [l.kind, l.percentUsed, l.windowMs]), [['5 hour', 30, 300 * 60_000], ['weekly', 40, 10080 * 60_000]])
})

test('readingOf: skips what it does not know, and reads the older relative reset', () => {
  assert.equal(readingOf('not json'), undefined)
  assert.equal(readingOf(JSON.stringify({ type: 'event_msg', payload: { type: 'agent_message' } })), undefined)
  assert.equal(readingOf(apiKeyLine), undefined)
  const odd = JSON.stringify({ timestamp: new Date(NOW).toISOString(), type: 'event_msg', payload: { type: 'token_count', rate_limits: { primary: { used_percent: 'x' }, secondary: { window_minutes: 300 } } } })
  assert.equal(readingOf(odd), undefined)
  const relative = JSON.stringify({
    timestamp: new Date(NOW).toISOString(),
    type: 'event_msg',
    payload: { type: 'token_count', rate_limits: { limit_id: 'codex_other', primary: { used_percent: 12.5, window_minutes: 10080, resets_in_seconds: 3600 } } },
  })
  const r = readingOf(relative)!
  assert.equal(r.limits[0]!.kind, 'codex_other weekly')
  assert.equal(r.limits[0]!.resetsAt, new Date(NOW + HOUR).toISOString())
})

test('readLog: the newest reading and the ids; only the newest usage event counts', () => {
  const s = setup([weeklyOnly(10, NOW - HOUR), weeklyOnly(19), 'garbage'])
  const facts = readLog(s.log)
  assert.equal(facts.reading?.limits[0]?.percentUsed, 19)
  assert.equal(facts.hasReplied, true)
  assert.equal(facts.isUnreadable, false)
  assert.deepEqual(facts.ids, ['abc', 's-abc'])
  // a newer event with no limits (API key): flagged, so the older figures are not judged by
  const api = readLog(setup([weeklyOnly(19), apiKeyLine]).log)
  assert.equal(api.hasNoLimits, true)
  assert.equal(api.hasReplied, true)
  assert.equal(api.isUnreadable, false)
  assert.equal(readLog(setup([apiKeyLine]).log).reading, undefined)
  assert.equal(readLog(join(s.dir, 'missing.jsonl')).reading, undefined)
})

const newFormat = JSON.stringify({
  timestamp: new Date(NOW).toISOString(),
  type: 'event_msg',
  payload: { type: 'token_count', rate_limits: { windows: [{ pct: 80, minutes: 10080 }] } },
})

test('readLog: a usage event in a shape it does not know marks the log unreadable', () => {
  const facts = readLog(setup([weeklyOnly(19), newFormat]).log)
  assert.equal(facts.isUnreadable, true)
  assert.equal(facts.hasNoLimits, false)
})

test('readLog: each limit as the newest event naming it has it', () => {
  const other = JSON.stringify({
    timestamp: new Date(NOW + 2000).toISOString(),
    type: 'event_msg',
    payload: { type: 'token_count', rate_limits: { limit_id: 'codex_other', primary: { used_percent: 5, window_minutes: 10080, resets_at: secs(WEEK_RESET) } } },
  })
  const facts = readLog(setup([weeklyOnly(40, NOW), weeklyOnly(75, NOW + 1000), other]).log)
  assert.deepEqual(facts.reading?.limits.map(l => [l.kind, l.percentUsed]).sort(), [['codex_other weekly', 5], ['weekly', 75]])
})

test('newestReading and findLog walk the dated folders', () => {
  const root = mkdtempSync(join(tmpdir(), 'spare-sessions-'))
  const d = new Date(NOW)
  const day = join(root, String(d.getFullYear()), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0'))
  mkdirSync(day, { recursive: true })
  writeFileSync(join(day, 'rollout-a-111.jsonl'), weeklyOnly(20, NOW - HOUR) + '\n')
  writeFileSync(join(day, 'rollout-b-222.jsonl'), weeklyOnly(25, NOW) + '\n')
  assert.equal(newestReading(root, NOW)?.limits[0]?.percentUsed, 25)
  assert.equal(findLog(root, '111', NOW), join(day, 'rollout-a-111.jsonl'))
})

test('not opted in: every hook stays silent', async () => {
  const s = await seeded([weeklyOnly(99)])
  for (const event of ['UserPromptSubmit', 'PreToolUse', 'Stop']) assert.equal(await onHook(event, { session_id: 'abc' }, s.w()), undefined)
})

test('start freezes the cap; prompts pass under it, and past it only what the person types', async () => {
  const s = await seeded([weeklyOnly(40)])
  assert.equal(await onCommand({ action: 'start', spread: false }, 'abc', ['abc'], s.w()), 'Spare run on. Spare run: up to 70% weekly')
  assert.equal(await onHook('UserPromptSubmit', { session_id: 'abc', prompt: 'go' }, s.w()), undefined)
  s.write([weeklyOnly(70.4)])
  assert.equal((await onHook('UserPromptSubmit', { session_id: 'abc', prompt: 'more' }, s.w()))?.decision, undefined)
  assert.equal((await onHook('Stop', { session_id: 'abc', last_assistant_message: 'ok' }, s.w()))?.decision, undefined)
  const out = await onHook('PreToolUse', { session_id: 'abc', tool_name: 'Bash' }, s.w())
  assert.match(JSON.stringify(out), /Spare run paused: the cap of 70% is reached\. Your own prompts still go through\. .*99%\. Prompts you didn't type wait until then\. spare-quota codex off turns the spare run off\. Stop here and say why\./)
})

test('under 10% unused, start refuses', async () => {
  const s = setup([JSON.stringify({ timestamp: new Date(NOW).toISOString(), type: 'event_msg', payload: { type: 'token_count', rate_limits: { primary: { used_percent: 85, window_minutes: 10080, resets_at: secs(NOW + 24 * HOUR) } } } })])
  await s.storage.set('pace', PACE)
  assert.match(await onCommand({ action: 'start' }, 'abc', ['abc'], s.w()), /needs 10% or more/)
})

test('PreToolUse denies past the 5 hour ceiling, alone', async () => {
  const s = await seeded([withFiveHour(10, 40)])
  await onCommand({ action: 'start', spread: false }, 'abc', ['abc'], s.w())
  assert.equal(await onHook('PreToolUse', { session_id: 'abc', tool_name: 'Bash' }, s.w()), undefined)
  s.write([withFiveHour(70, 45)])
  const out = (await onHook('PreToolUse', { session_id: 'abc', tool_name: 'Bash' }, s.w())) as { hookSpecificOutput: Record<string, string> }
  assert.equal(out.hookSpecificOutput.hookEventName, 'PreToolUse')
  assert.equal(out.hookSpecificOutput.permissionDecision, 'deny')
  assert.match(out.hookSpecificOutput.permissionDecisionReason!, /5 hour window is at 70%/)
})

test('even share per 5 hours applies to Codex too', async () => {
  const s = await seeded([withFiveHour(10, 40)])
  await onCommand({ action: 'start' }, 'abc', ['abc'], s.w())
  s.write([withFiveHour(25, 43)])
  // a tool call of background work is refused; a prompt the person typed goes through, and its tools run
  const denied = await onHook('PreToolUse', { session_id: 'abc', tool_name: 'Bash' }, s.w())
  assert.match(JSON.stringify(denied), /this 5 hour window's share of the spare is used/)
  assert.equal(await onHook('UserPromptSubmit', { session_id: 'abc', prompt: 'a question' }, s.w()), undefined)
  assert.equal(await onHook('PreToolUse', { session_id: 'abc', tool_name: 'Bash' }, s.w()), undefined)
})

test('a goal: Stop continues it while spare remains, then ends at the marker', async () => {
  const s = await seeded([weeklyOnly(40)])
  assert.match(await onCommand({ action: 'start', goal: 'the inbox is triaged', spread: false }, 'abc', ['abc'], s.w()), /Goal: the inbox is triaged$/)
  const more = await onHook('Stop', { session_id: 'abc', last_assistant_message: 'Triaged half.' }, s.w())
  assert.equal(more?.decision, 'block')
  assert.match(String(more?.reason), new RegExp(`the inbox is triaged.*"${GOAL_MARK}"`))
  s.write([weeklyOnly(48)])
  const done = await onHook('Stop', { session_id: 'abc', last_assistant_message: `All triaged.\n${GOAL_MARK}` }, s.w())
  assert.equal(done?.systemMessage, 'Goal done using 27% of spare budget (8% of your weekly limit).')
  assert.match(await onCommand({ action: 'status' }, 'abc', ['abc'], s.w()), /not in a spare run/)
})

test('a goal at its cap lets Codex stop, paused until the endgame', async () => {
  const s = await seeded([weeklyOnly(40)])
  await onCommand({ action: 'start', goal: 'g', spread: false }, 'abc', ['abc'], s.w())
  s.write([weeklyOnly(71)])
  const out = await onHook('Stop', { session_id: 'abc', last_assistant_message: 'working' }, s.w())
  assert.notEqual(out?.decision, 'block')
  assert.match(String((await onHook('UserPromptSubmit', { session_id: 'abc', prompt: goalLine('g') }, s.w()))?.reason), /^Spare run paused: the cap of 70% is reached/)
})

test('a second session joins the first run', async () => {
  const s = await seeded([weeklyOnly(40)])
  await onCommand({ action: 'start', spread: false }, 'abc', ['abc'], s.w())
  // at work in it: a tool call of a turn (a later moment, so a new run would get another id)
  await onHook('PreToolUse', { session_id: 'abc' }, s.w(NOW + 1000))
  const id = ((await s.storage.get('run')) as Run).id
  assert.equal(await onCommand({ action: 'start' }, 'def', ['def'], s.w(NOW + 2000)), 'Joined the spare run. Spare run: up to 70% weekly')
  assert.equal(((await s.storage.get('run')) as Run).id, id)
})

test('a fresh session: pending until the first reading, then capped', async () => {
  const s = setup([])
  await s.storage.set('pace', PACE)
  assert.match(await onCommand({ action: 'start', goal: 'g' }, 'abc', ['abc'], s.w()), /cap is set from the first reply/)
  s.write([weeklyOnly(40)])
  await onHook('UserPromptSubmit', { session_id: 'abc' }, s.w())
  assert.match(await onCommand({ action: 'status' }, 'abc', ['abc'], s.w()), /^Spare run: up to 70% weekly Goal: g/)
})

test('API-key use: a reply with no limits drops a pending opt-in quietly, blocking nothing', async () => {
  const s = setup([])
  await onCommand({ action: 'start', goal: 'g' }, 'abc', ['abc'], s.w())
  s.write([apiKeyLine])
  const out = await onHook('UserPromptSubmit', { session_id: 'abc' }, s.w())
  assert.notEqual(out?.decision, 'block')
  assert.match(String(out?.systemMessage), /^No spare run: No weekly limit with a reset/)
  assert.equal(await onHook('PreToolUse', { session_id: 'abc' }, s.w()), undefined)
  assert.equal(await onHook('Stop', { session_id: 'abc', last_assistant_message: 'x' }, s.w()), undefined)
})

test('a format change after opting in blocks nothing, even past the weekly reset', async () => {
  const s = await seeded([weeklyOnly(40)])
  await onCommand({ action: 'start', spread: false }, 'abc', ['abc'], s.w())
  s.write([weeklyOnly(40), newFormat])
  const later = WEEK_RESET + HOUR
  assert.equal(await onHook('UserPromptSubmit', { session_id: 'abc' }, s.w(later)), undefined)
  assert.equal(await onHook('PreToolUse', { session_id: 'abc' }, s.w(later)), undefined)
  assert.deepEqual(await onHook('Stop', { session_id: 'abc', last_assistant_message: 'x' }, s.w(later)), {})
})

test('a newer reading of another limit bucket keeps the capped one enforced', async () => {
  const s = await seeded([weeklyOnly(40)])
  await onCommand({ action: 'start', spread: false }, 'abc', ['abc'], s.w())
  const other = (used: number, at: number) =>
    JSON.stringify({
      timestamp: new Date(at).toISOString(),
      type: 'event_msg',
      payload: { type: 'token_count', rate_limits: { limit_id: 'codex_other', primary: { used_percent: used, window_minutes: 10080, resets_at: secs(WEEK_RESET) } } },
    })
  // between two hooks the weekly limit passes its cap, then an event names only the other
  // bucket: the next hook still sees the weekly limit past its cap
  s.write([weeklyOnly(40), weeklyOnly(75, NOW + 1000), other(5, NOW + 2000)])
  const out = (await onHook('PreToolUse', { session_id: 'abc' }, s.w(NOW + 3000))) as { hookSpecificOutput?: Record<string, string> }
  assert.equal(out?.hookSpecificOutput?.permissionDecision, 'deny')
})

test('a store from before per-limit times still merges by its one time', async () => {
  const s = setup([weeklyOnly(40, NOW - HOUR)])
  await s.storage.set('pace', PACE)
  await s.storage.set('limits', { at: NOW, limits: [{ kind: 'weekly', percentUsed: 45, resetsAt: new Date(secs(WEEK_RESET) * 1000).toISOString(), windowMs: 10080 * 60_000 }] })
  // the stored reading is newer than the log's: it wins
  assert.match(await onCommand({ action: 'status' }, 'abc', ['abc'], s.w()), /weekly: 45% used/)
})

test('cached limits never judge a session whose newest event carries none', async () => {
  const s = await seeded([weeklyOnly(40)])
  await onCommand({ action: 'start', spread: false }, 'abc', ['abc'], s.w())
  s.write([weeklyOnly(40), apiKeyLine])
  const later = WEEK_RESET + HOUR
  assert.equal(await onHook('UserPromptSubmit', { session_id: 'abc' }, s.w(later)), undefined)
  assert.equal(await onHook('PreToolUse', { session_id: 'abc' }, s.w(later)), undefined)
  assert.deepEqual(await onHook('Stop', { session_id: 'abc', last_assistant_message: 'x' }, s.w(later)), {})
})

test('commands never use cached figures when the current format is unreadable', async () => {
  const s = await seeded([weeklyOnly(40)])
  await onCommand({ action: 'start', spread: false }, 'abc', ['abc'], s.w())
  s.write([weeklyOnly(40), newFormat])
  const before = await s.storage.get('run')
  const status = await onCommand({ action: 'status' }, 'abc', ['abc'], s.w())
  assert.doesNotMatch(status, /up to 70%|weekly: 40%|would cap|will go unused/)
  for (const action of ['start', 'resume'] as const) {
    assert.match(await onCommand({ action }, 'abc', ['abc'], s.w()), /^No spare run:/)
  }
  assert.deepEqual(await s.storage.get('run'), before)
  assert.match(await onCommand({ action: 'off' }, 'abc', ['abc'], s.w()), /^Spare run off/)
})

test('a no-limit pending session does not join another session shared run', async () => {
  const s = await seeded([weeklyOnly(40)])
  await onCommand({ action: 'start', spread: false }, 'other', ['other'], s.w())
  await s.storage.set('sessions', {
    ...((await s.storage.get('sessions')) as Record<string, unknown>),
    abc: { keys: ['abc'], state: { runId: '', status: 'pending' }, continues: 0 },
  })
  s.write([apiKeyLine])
  await onHook('UserPromptSubmit', { session_id: 'abc' }, s.w())
  assert.equal((await s.storage.get('sessions') as Record<string, unknown>).abc, undefined)
})

test('unavailable usage events invalidate older readings across recent logs', () => {
  const root = mkdtempSync(join(tmpdir(), 'spare-sessions-'))
  const d = new Date(NOW)
  const day = join(root, String(d.getFullYear()), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0'))
  mkdirSync(day, { recursive: true })
  const path = join(day, 'rollout-a-111.jsonl')
  for (const unavailable of [apiKeyLine, newFormat]) {
    writeFileSync(path, [weeklyOnly(75), unavailable].join('\n') + '\n')
    assert.equal(readLog(path).reading, undefined)
    assert.equal(newestReading(root, NOW), undefined)
  }
})

test('a valid reading after unavailable usage does not revive earlier buckets', () => {
  const row = JSON.parse(weeklyOnly(5, NOW + 2000))
  row.payload.rate_limits.limit_id = 'codex_other'
  const facts = readLog(setup([weeklyOnly(75), apiKeyLine, JSON.stringify(row)]).log)
  assert.equal(facts.hasNoLimits, false)
  assert.deepEqual(facts.reading?.limits.map(l => l.kind), ['codex_other weekly'])
})

test('one recently cached kind does not make another kind artificially fresh', async () => {
  const s = await seeded([weeklyOnly(40)])
  await onCommand({ action: 'start', spread: false }, 'abc', ['abc'], s.w())
  const reading = readingOf(withFiveHour(20, 40))!
  await s.storage.set('limits', { ...reading, at: NOW + 2000, atOf: { weekly: NOW, '5 hour': NOW + 2000 } })
  s.write([weeklyOnly(75, NOW + 1000)])
  const out = await onHook('PreToolUse', { session_id: 'abc' }, s.w(NOW + 3000)) as { hookSpecificOutput?: Record<string, string> }
  assert.equal(out?.hookSpecificOutput?.permissionDecision, 'deny')
  const saved = await s.storage.get('limits') as Reading
  assert.equal(saved.atOf?.weekly, NOW + 1000)
  assert.equal(saved.atOf?.['5 hour'], NOW + 2000)
})

test('invalid reset dates are rejected without throwing or reviving cached figures', () => {
  const row = JSON.parse(weeklyOnly(40))
  row.payload.rate_limits.primary.resets_at = 1e30
  const line = JSON.stringify(row)
  assert.equal(readingOf(line), undefined)
  const facts = readLog(setup([weeklyOnly(40), line]).log)
  assert.equal(facts.isUnreadable, true)
  assert.equal(facts.reading, undefined)
})
test('the session is found by its log ids too', async () => {
  const s = await seeded([weeklyOnly(40)])
  await onCommand({ action: 'start', spread: false }, 'abc', ['abc'], s.w())
  s.write([weeklyOnly(71)])
  assert.match(JSON.stringify(await onHook('PreToolUse', { session_id: 's-abc', tool_name: 'Bash' }, s.w())), /"permissionDecision":"deny"/)
})

test('off ends the session with what it used', async () => {
  const s = await seeded([weeklyOnly(40)])
  await onCommand({ action: 'start', spread: false }, 'abc', ['abc'], s.w())
  assert.match(await onCommand({ action: 'off' }, 'abc', ['abc'], s.w()), /^Spare run off for this session/)
  assert.match(await onCommand({ action: 'off' }, undefined, [], s.w()), /inside a Codex session/)
})

const CLI = fileURLToPath(new URL('../codex/spare-quota', import.meta.url))

test('the launcher finds node under the bare PATH a Dock-started Codex gives its hooks', () => {
  const home = mkdtempSync(join(tmpdir(), 'spare-home-'))
  mkdirSync(join(home, '.local', 'bin'), { recursive: true })
  symlinkSync(process.execPath, join(home, '.local', 'bin', 'node'))
  const env = { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', HOME: home, SPARE_QUOTA_STORE: join(home, 's.json'), CODEX_HOME: join(home, 'codex') }
  const stop = spawnSync(CLI, ['codex', 'hook', 'Stop'], { input: '{"session_id":"x"}', env })
  assert.equal(stop.status, 0)
  assert.equal(stop.stdout.toString(), '{}\n')
  const pre = spawnSync(CLI, ['codex', 'hook', 'PreToolUse'], { input: '{"session_id":"x"}', env })
  assert.equal(pre.status, 0)
})

test('the hook command fails quiet on input it cannot read', () => {
  const env = { ...process.env, SPARE_QUOTA_STORE: join(mkdtempSync(join(tmpdir(), 'spare-cli-')), 's.json'), CODEX_HOME: mkdtempSync(join(tmpdir(), 'codex-home-')) }
  const stop = spawnSync(CLI, ['codex', 'hook', 'Stop'], { input: 'not json', env })
  assert.equal(stop.status, 0)
  assert.equal(stop.stdout.toString(), '{}\n')
  const pre = spawnSync(CLI, ['codex', 'hook', 'PreToolUse'], { input: '{"session_id":"x"}', env })
  assert.equal(pre.status, 0)
  assert.equal(pre.stdout.toString(), '')
  assert.match(execFileSync(CLI, ['codex', 'install'], { env }).toString(), /trust the three spare-quota entries/)
})

test('start --session names another session: the session it runs in is left out', () => {
  const home = mkdtempSync(join(tmpdir(), 'codex-home-'))
  const store = join(mkdtempSync(join(tmpdir(), 'spare-cli-')), 's.json')
  const env = { ...process.env, SPARE_QUOTA_STORE: store, CODEX_HOME: home, CODEX_THREAD_ID: 'here' }
  execFileSync(CLI, ['codex', 'start', '--session', 'there'], { env })
  const sessions = JSON.parse(readFileSync(store, 'utf8')).sessions as Record<string, { keys: string[] }>
  assert.deepEqual(Object.keys(sessions), ['there'])
  assert.deepEqual(sessions.there!.keys, ['there'])
  // the session it ran in is not opted in
  assert.match(execFileSync(CLI, ['codex', 'status'], { env }).toString(), /not in a spare run/)
})

test('two sessions starting at once both stay opted in (separate processes)', async () => {
  const home = mkdtempSync(join(tmpdir(), 'codex-home-'))
  const store = join(mkdtempSync(join(tmpdir(), 'spare-cli-')), 's.json')
  const run = (id: string) =>
    new Promise<void>((resolve, reject) => {
      const child = spawn(CLI, ['codex', 'start'], { env: { ...process.env, SPARE_QUOTA_STORE: store, CODEX_HOME: home, CODEX_THREAD_ID: id } })
      child.on('exit', code => (code === 0 ? resolve() : reject(new Error(`exit ${code}`))))
    })
  const ids = Array.from({ length: 8 }, (_, i) => `s${i}`)
  await Promise.all(ids.map(run))
  const sessions = JSON.parse(readFileSync(store, 'utf8')).sessions as Record<string, unknown>
  assert.deepEqual(Object.keys(sessions).sort(), ids)
})

test('the lock: work never runs without it, and a dead owner\'s lock is cleared', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'spare-lock-'))
  const store = join(dir, 's.json')
  // a live owner (this process) holds the lock past the wait: the work is not run
  mkdirSync(`${store}.lock`)
  writeFileSync(join(`${store}.lock`, 'owner'), `${process.pid} 0123456789abcdef`)
  let ran = false
  const busy = await withLock(store, async () => (ran = true), 300)
  assert.deepEqual(busy, { isHeld: false })
  assert.equal(ran, false)
  // its owner gone, the lock is cleared and the work runs
  writeFileSync(join(`${store}.lock`, 'owner'), '999999 0123456789abcdef')
  const free = await withLock(store, async () => 'done', 300)
  assert.deepEqual(free, { isHeld: true, value: 'done' })
})

test('a hook that cannot get the lock answers quietly, a command says try again', () => {
  const dir = mkdtempSync(join(tmpdir(), 'spare-cli-'))
  const store = join(dir, 's.json')
  mkdirSync(`${store}.lock`)
  writeFileSync(join(`${store}.lock`, 'owner'), `${process.pid} 0123456789abcdef`)
  const env = { ...process.env, SPARE_QUOTA_STORE: store, CODEX_HOME: mkdtempSync(join(tmpdir(), 'codex-home-')), CODEX_THREAD_ID: 'x' }
  const stop = spawnSync(CLI, ['codex', 'hook', 'Stop'], { input: '{"session_id":"x"}', env })
  assert.equal(stop.status, 0)
  assert.equal(stop.stdout.toString(), '{}\n')
  const start = spawnSync(CLI, ['codex', 'start'], { env })
  assert.equal(start.status, 1)
  assert.match(start.stdout.toString(), /busy/)
})

test('a store that cannot be written fails at once: a hook answers quietly, a command says why', { skip: process.getuid?.() === 0 }, async () => {
  // as when Codex runs the command in its sandbox, which writes only in the workspace
  const dir = mkdtempSync(join(tmpdir(), 'spare-ro-'))
  const store = join(dir, 's.json')
  chmodSync(dir, 0o555)
  try {
    const began = Date.now()
    await assert.rejects(withLock(store, async () => 'ran'), (e: NodeJS.ErrnoException) => e.code === 'EACCES')
    // at once, not after the 5 second wait for a lock another process holds
    assert.ok(Date.now() - began < 2500)
    const env = { ...process.env, SPARE_QUOTA_STORE: store, CODEX_HOME: mkdtempSync(join(tmpdir(), 'codex-home-')), CODEX_THREAD_ID: 'x' }
    const stop = spawnSync(CLI, ['codex', 'hook', 'Stop'], { input: '{"session_id":"x"}', env })
    assert.equal(stop.status, 0)
    assert.equal(stop.stdout.toString(), '{}\n')
    const status = spawnSync(CLI, ['codex', 'status'], { env })
    assert.equal(status.status, 1)
    assert.match(status.stderr.toString(), /can't write its store \(EACCES.*outside the sandbox/)
    assert.doesNotMatch(status.stdout.toString(), /busy/)
  } finally {
    chmodSync(dir, 0o755)
  }
})

// third review

const otherBucket = (used: number, at: number) =>
  JSON.stringify({
    timestamp: new Date(at).toISOString(),
    type: 'event_msg',
    payload: { type: 'token_count', rate_limits: { limit_id: 'codex_other', primary: { used_percent: used, window_minutes: 10080, resets_at: secs(WEEK_RESET) } } },
  })
const filler = (bytes: number, at: number) =>
  JSON.stringify({ timestamp: new Date(at).toISOString(), type: 'response_item', payload: { type: 'function_call_output', output: 'x'.repeat(bytes) } })

test('a capped limit read before a long stretch of output still counts', async () => {
  const s = await seeded([weeklyOnly(40)])
  await onCommand({ action: 'start', spread: false }, 'abc', ['abc'], { ...s.w(), own: undefined, ownPath: s.log })
  s.write([weeklyOnly(40), weeklyOnly(75, NOW + 1000), filler(600_000, NOW + 1500), otherBucket(5, NOW + 2000)])
  const out = (await onHook('PreToolUse', { session_id: 'abc' }, { ...s.w(NOW + 3000), own: undefined, ownPath: s.log })) as { hookSpecificOutput?: Record<string, string> }
  assert.equal(out?.hookSpecificOutput?.permissionDecision, 'deny')
})

test('between two hooks, every usage event is read, however much output came between', async () => {
  const s = await seeded([weeklyOnly(40)])
  const at = (t: number) => ({ ...s.w(t), own: undefined, ownPath: s.log })
  await onCommand({ action: 'start', spread: false }, 'abc', ['abc'], at(NOW))
  assert.equal(await onHook('PreToolUse', { session_id: 'abc' }, at(NOW + 500)), undefined)
  // appended: the cap passed, then more output than a first read takes, then another bucket
  appendFileSync(s.log, [weeklyOnly(75, NOW + 1000), filler(9 * 1024 * 1024, NOW + 1500), otherBucket(5, NOW + 2000)].join('\n') + '\n')
  const out = (await onHook('PreToolUse', { session_id: 'abc' }, at(NOW + 3000))) as { hookSpecificOutput?: Record<string, string> }
  assert.equal(out?.hookSpecificOutput?.permissionDecision, 'deny')
})

test('the goal marker counts only as the reply own last line', async () => {
  for (const said of [
    `I have more items left; I cannot yet report ${GOAL_MARK}.`,
    `Next I will write "${GOAL_MARK}" once done.`,
    `Done soon.\n${GOAL_MARK} is what I will say at the end, not yet.`,
    `\`\`\`\n${GOAL_MARK}\n\`\`\``,
  ]) {
    const s = await seeded([weeklyOnly(40)])
    await onCommand({ action: 'start', goal: 'g', spread: false }, 'abc', ['abc'], s.w())
    const out = await onHook('Stop', { session_id: 'abc', last_assistant_message: said }, s.w())
    assert.equal(out?.decision, 'block', said)
  }
  const s = await seeded([weeklyOnly(40)])
  await onCommand({ action: 'start', goal: 'g', spread: false }, 'abc', ['abc'], s.w())
  const done = await onHook('Stop', { session_id: 'abc', last_assistant_message: `All triaged.\n\n  ${GOAL_MARK}  \n` }, s.w())
  assert.match(String(done?.systemMessage), /^Goal done/)
})

test('a goal completed by the reply that reaches a limit still reports done', async () => {
  const cases: [string, string[], boolean][] = [
    ['the weekly cap', [weeklyOnly(70)], false],
    ['the 5 hour ceiling', [withFiveHour(70, 45)], false],
    ['the window share', [withFiveHour(25, 43)], true],
  ]
  for (const [name, after, spread] of cases) {
    const s = await seeded(name === 'the weekly cap' ? [weeklyOnly(40)] : [withFiveHour(10, 40)])
    await onCommand({ action: 'start', goal: 'g', spread }, 'abc', ['abc'], s.w())
    s.write(after)
    const out = await onHook('Stop', { session_id: 'abc', last_assistant_message: `Finished.\n${GOAL_MARK}` }, s.w())
    assert.match(String(out?.systemMessage), /^Goal done/, name)
    assert.match(await onCommand({ action: 'status' }, 'abc', ['abc'], s.w()), /not in a spare run/, name)
  }
})

test('a lock whose owner is empty, garbled or half-written is cleared once old, never while young', async () => {
  for (const owner of ['', 'abc', '12345', '12345 ', '12345 0123']) {
    const dir = mkdtempSync(join(tmpdir(), 'spare-lock-'))
    const store = join(dir, 's.json')
    const lock = `${store}.lock`
    mkdirSync(lock)
    writeFileSync(join(lock, 'owner'), owner)
    // young: it may be a process that just took the lock and is naming itself
    assert.deepEqual(await withLock(store, async () => 'ran', 200), { isHeld: false }, JSON.stringify(owner))
    // old: its owner died taking it
    const old = (Date.now() - 60_000) / 1000
    utimesSync(lock, old, old)
    assert.deepEqual(await withLock(store, async () => 'ran', 200), { isHeld: true, value: 'ran' }, JSON.stringify(owner))
  }
})

test('a live owner keeps its lock however old it is', async () => {
  const store = join(mkdtempSync(join(tmpdir(), 'spare-lock-')), 's.json')
  mkdirSync(`${store}.lock`)
  writeFileSync(join(`${store}.lock`, 'owner'), `${process.pid} 0123456789abcdef`)
  const old = (Date.now() - 3_600_000) / 1000
  utimesSync(`${store}.lock`, old, old)
  assert.deepEqual(await withLock(store, async () => 'ran', 200), { isHeld: false })
})

test('while another process reclaims, a stale lock is left to it', async () => {
  const store = join(mkdtempSync(join(tmpdir(), 'spare-lock-')), 's.json')
  mkdirSync(`${store}.lock`)
  writeFileSync(join(`${store}.lock`, 'owner'), '999999 0123456789abcdef')
  mkdirSync(`${store}.lock.reap`)
  clearIfStale(`${store}.lock`)
  assert.equal(readFileSync(join(`${store}.lock`, 'owner'), 'utf8'), '999999 0123456789abcdef')
})

test('a release never removes a lock another process holds', async () => {
  const store = join(mkdtempSync(join(tmpdir(), 'spare-lock-')), 's.json')
  await withLock(store, async () => {
    // as if this lock had been taken over meanwhile
    writeFileSync(join(`${store}.lock`, 'owner'), '424242 fedcba9876543210')
  })
  assert.equal(readFileSync(join(`${store}.lock`, 'owner'), 'utf8'), '424242 fedcba9876543210')
})

test('processes recovering one stale lock at once never overlap (separate processes)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'spare-lock-'))
  const store = join(dir, 's.json')
  const counter = join(dir, 'counter')
  writeFileSync(counter, '0')
  mkdirSync(`${store}.lock`)
  writeFileSync(join(`${store}.lock`, 'owner'), '999999 0123456789abcdef')
  const script = join(dir, 'bump.ts')
  writeFileSync(
    script,
    `import { readFileSync, writeFileSync } from 'node:fs'
import { withLock } from ${JSON.stringify(fileURLToPath(new URL('../codex/store.ts', import.meta.url)))}
const r = await withLock(${JSON.stringify(store)}, async () => {
  const n = Number(readFileSync(${JSON.stringify(counter)}, 'utf8'))
  await new Promise(resolve => setTimeout(resolve, 20))
  writeFileSync(${JSON.stringify(counter)}, String(n + 1))
}, 20_000)
process.exit(r.isHeld ? 0 : 3)
`,
  )
  const run = () =>
    new Promise<number>(resolve => spawn(process.execPath, ['--no-warnings', script]).on('exit', code => resolve(code ?? -1)))
  const codes = await Promise.all(Array.from({ length: 8 }, run))
  assert.deepEqual(codes, Array(8).fill(0))
  assert.equal(readFileSync(counter, 'utf8'), '8')
})

// fourth review: the log reader

test('within one log, a later event wins a timestamp tie', () => {
  const s = setup([weeklyOnly(40, NOW + 1000), weeklyOnly(75, NOW + 1000)])
  assert.equal(readLog(s.log).reading?.limits.find(l => l.kind === 'weekly')?.percentUsed, 75)
})

test('a cap crossed by an event with the same timestamp still denies', async () => {
  const s = await seeded([weeklyOnly(40, NOW)])
  const at = (t: number) => ({ ...s.w(t), own: undefined, ownPath: s.log })
  await onCommand({ action: 'start', spread: false }, 'abc', ['abc'], at(NOW))
  appendFileSync(s.log, [weeklyOnly(40, NOW + 1000), weeklyOnly(75, NOW + 1000)].join('\n') + '\n')
  const out = (await onHook('PreToolUse', { session_id: 'abc' }, at(NOW + 2000))) as { hookSpecificOutput?: Record<string, string> }
  assert.equal(out?.hookSpecificOutput?.permissionDecision, 'deny')
})

test('a tie between this session and the cached figures goes to this session', async () => {
  const s = await seeded([weeklyOnly(40, NOW)])
  await onCommand({ action: 'start', spread: false }, 'abc', ['abc'], s.w())
  // cached at the very same moment as this session's own newer figure
  await s.storage.set('limits', readingOf(weeklyOnly(40, NOW + 1000)))
  s.write([weeklyOnly(75, NOW + 1000)])
  const out = (await onHook('PreToolUse', { session_id: 'abc' }, s.w(NOW + 2000))) as { hookSpecificOutput?: Record<string, string> }
  assert.equal(out?.hookSpecificOutput?.permissionDecision, 'deny')
})

test('a large log met with no cursor still finds the capped limit far back', async () => {
  const s = await seeded([weeklyOnly(40)])
  // started from the plain reader: no cursor is kept for this log
  await onCommand({ action: 'start', spread: false }, 'abc', ['abc'], s.w())
  s.write([weeklyOnly(40), weeklyOnly(75, NOW + 1000), filler(9 * 1024 * 1024, NOW + 1500), otherBucket(5, NOW + 2000)])
  const out = (await onHook('PreToolUse', { session_id: 'abc' }, { ...s.w(NOW + 3000), own: undefined, ownPath: s.log })) as { hookSpecificOutput?: Record<string, string> }
  assert.equal(out?.hookSpecificOutput?.permissionDecision, 'deny')
})

test('a cursor evicted by other sessions is rebuilt, and finds the capped limit far back', async () => {
  const s = await seeded([weeklyOnly(40)])
  const at = (t: number) => ({ ...s.w(t), own: undefined, ownPath: s.log })
  await onCommand({ action: 'start', spread: false }, 'abc', ['abc'], at(NOW))
  // many other sessions' cursors push this one out
  const cursors = (await s.storage.get('cursors')) as Record<string, unknown>
  for (let i = 0; i < 100; i++) cursors[`/elsewhere/rollout-${i}.jsonl`] = { offset: 0, mark: '', facts: { hasReplied: false, isUnreadable: false, hasNoLimits: false, ids: [] } }
  delete cursors[s.log]
  await s.storage.set('cursors', cursors)
  appendFileSync(s.log, [weeklyOnly(75, NOW + 1000), filler(9 * 1024 * 1024, NOW + 1500), otherBucket(5, NOW + 2000)].join('\n') + '\n')
  const out = (await onHook('PreToolUse', { session_id: 'abc' }, at(NOW + 3000))) as { hookSpecificOutput?: Record<string, string> }
  assert.equal(out?.hookSpecificOutput?.permissionDecision, 'deny')
})

// two logs of the same length whose last 64 bytes are the same: only the figure differs
function sameShape(used: number): string {
  return [meta('abc'), weeklyOnly(used, NOW + 1000), filler(200, NOW + 1500)].join('\n') + '\n'
}

test('a log replaced by another file is read afresh', async () => {
  const s = await seeded([])
  const at = (t: number) => ({ ...s.w(t), own: undefined, ownPath: s.log })
  writeFileSync(s.log, sameShape(40))
  await onCommand({ action: 'start', spread: false }, 'abc', ['abc'], at(NOW + 2000))
  const swap = `${s.log}.new`
  writeFileSync(swap, sameShape(75))
  renameSync(swap, s.log)
  const out = (await onHook('PreToolUse', { session_id: 'abc' }, at(NOW + 3000))) as { hookSpecificOutput?: Record<string, string> }
  assert.equal(out?.hookSpecificOutput?.permissionDecision, 'deny')
})

test('a log rewritten in place at the same size is read afresh', async () => {
  const s = await seeded([])
  const at = (t: number) => ({ ...s.w(t), own: undefined, ownPath: s.log })
  writeFileSync(s.log, sameShape(40))
  await onCommand({ action: 'start', spread: false }, 'abc', ['abc'], at(NOW + 2000))
  writeFileSync(s.log, sameShape(75))
  const later = (Date.now() + 5000) / 1000
  utimesSync(s.log, later, later)
  const out = (await onHook('PreToolUse', { session_id: 'abc' }, at(NOW + 3000))) as { hookSpecificOutput?: Record<string, string> }
  assert.equal(out?.hookSpecificOutput?.permissionDecision, 'deny')
})

test('a character split across a read chunk keeps the cursor exact', () => {
  const s = setup([])
  const head = meta('abc') + '\n' + weeklyOnly(75, NOW + 1000) + '\n'
  // an unfinished line (still being written) whose 2-byte character straddles the 4 MiB boundary
  const chunk = 4 * 1024 * 1024
  const pad = 'x'.repeat(chunk - Buffer.byteLength(head) - 1)
  writeFileSync(s.log, head + pad + 'é'.repeat(5))
  const { facts, cursor } = readLogFrom(s.log)
  assert.equal(facts.reading?.limits[0]?.percentUsed, 75)
  assert.equal(cursor?.offset, Buffer.byteLength(head))
})

// the goal queue, the stop line and weekly renewal

const ID = ['abc']
const queue = (s: { w: (now?: number) => World }, goal?: string) => onCommand({ action: 'queue', goal }, 'abc', ID, s.w())

test('the queue: goals listed in order, removed and cleared; a bare start takes the first', async () => {
  const s = await seeded([weeklyOnly(40)])
  assert.equal(await queue(s, 'first'), 'Queued as goal 1: first spare-quota codex start starts it.')
  await queue(s, 'second')
  await queue(s, 'third')
  assert.equal(await queue(s), 'Queued goals:\n1. first\n2. second\n3. third')
  assert.equal(await queue(s, 'remove 3'), 'Removed goal 3: third')
  assert.match(await onCommand({ action: 'start', spread: false }, 'abc', ID, s.w()), /Goal: first$/)
  assert.equal(await queue(s), 'Queued goals:\n1. second')
  assert.match(await onCommand({ action: 'status' }, 'abc', ID, s.w()), /\nQueued goals: 1 \(spare-quota codex queue lists them\)\.$/)
  assert.equal(await queue(s, 'clear'), 'Queue cleared (1 goal).')
  assert.match(await onCommand({ action: 'queue' }, undefined, [], s.w()), /inside a Codex session/)
})

test('a met goal hands over to the next queued one under the same run; an empty queue ends it', async () => {
  const s = await seeded([weeklyOnly(40)])
  await onCommand({ action: 'start', goal: 'one', spread: false }, 'abc', ID, s.w())
  assert.equal(await queue(s, 'two'), 'Queued as goal 1: two It starts once the current goal is met.')
  const runId = ((await s.storage.get('run')) as { id: string }).id
  // a typed prompt starts the goal's work: its turn is the person's, the continuations from its Stop the run's
  await onHook('UserPromptSubmit', { session_id: 'abc', prompt: 'go' }, s.w())
  s.write([weeklyOnly(45)])
  const handed = await onHook('Stop', { session_id: 'abc', last_assistant_message: `One is done.\n${GOAL_MARK}` }, s.w())
  assert.equal(handed?.decision, 'block')
  assert.match(String(handed?.reason), new RegExp(`goal: two\\. .*"${GOAL_MARK}"`))
  assert.equal(handed?.systemMessage, 'Goal met. Next queued goal: two.')
  assert.match(await onCommand({ action: 'status' }, 'abc', ID, s.w()), /^Spare run: up to 70% weekly Goal: two/)
  assert.equal(((await s.storage.get('run')) as { id: string }).id, runId)
  // the last goal met with the queue empty: the run ends for this session
  s.write([weeklyOnly(48)])
  const done = await onHook('Stop', { session_id: 'abc', last_assistant_message: `Two too.\n${GOAL_MARK}` }, s.w())
  assert.equal(done?.systemMessage, 'Goal done using 10% of spare budget (3% of your weekly limit).')
  assert.match(await onCommand({ action: 'status' }, 'abc', ID, s.w()), /not in a spare run/)
})

test('a goal met while the run is held waits with the next goal set, and says how to go on', async () => {
  const s = await seeded([weeklyOnly(40)])
  await onCommand({ action: 'start', goal: 'one', spread: false }, 'abc', ID, s.w())
  await queue(s, 'two')
  s.write([weeklyOnly(71)])
  const out = await onHook('Stop', { session_id: 'abc', last_assistant_message: `Done.\n${GOAL_MARK}` }, s.w())
  assert.notEqual(out?.decision, 'block')
  assert.match(String(out?.systemMessage), /^Goal met\. Next queued goal: two\. It starts when the spare run goes on: Spare run paused: the cap of 70% is reached\./)
  assert.ok(String(out?.systemMessage).endsWith(GO_ON))
  assert.equal((await findSession(s.storage, ID))?.[1].state.goal, 'two')
})

test('a session newly held at Stop is told why, and to send "continue" later', async () => {
  const s = await seeded([weeklyOnly(40)])
  await onCommand({ action: 'start', goal: 'g', spread: false }, 'abc', ID, s.w())
  s.write([weeklyOnly(71)])
  const out = await onHook('Stop', { session_id: 'abc', last_assistant_message: 'working' }, s.w())
  assert.match(String(out?.systemMessage), /^Spare run paused: the cap of 70% is reached\..* Codex starts no turn by itself: send "continue"/)
  // already held: quiet
  assert.deepEqual(await onHook('Stop', { session_id: 'abc', last_assistant_message: 'x' }, s.w()), {})
})

test('the stop line install saves is the one a run started after uses', async () => {
  const s = await seeded([weeklyOnly(40)])
  await saveStopAt(s.storage, 95)
  await onCommand({ action: 'start', spread: false }, 'abc', ID, s.w())
  assert.equal(((await s.storage.get('run')) as { stopAt: number }).stopAt, 95)
  // start keeps it when it saves its own settings
  assert.equal(((await s.storage.get('settings')) as { stopAt: number }).stopAt, 95)
})

test('install: --stop-at saves 90 to 100, refuses anything else, and without it keeps what is saved', () => {
  const store = join(mkdtempSync(join(tmpdir(), 'spare-cli-')), 's.json')
  const env = { ...process.env, SPARE_QUOTA_STORE: store, CODEX_HOME: mkdtempSync(join(tmpdir(), 'codex-home-')) }
  const stored = () => (JSON.parse(readFileSync(store, 'utf8')).settings as { stopAt: number }).stopAt
  assert.match(execFileSync(CLI, ['codex', 'install', '--stop-at', '95'], { env }).toString(), /^Stop line: 95%, saved in /)
  assert.equal(stored(), 95)
  const bad = spawnSync(CLI, ['codex', 'install', '--stop-at', '120'], { env })
  assert.equal(bad.status, 1)
  assert.match(bad.stdout.toString(), /--stop-at takes a number from 90 to 100/)
  assert.equal(stored(), 95)
  // no terminal and no flag: what is saved stays
  assert.match(execFileSync(CLI, ['codex', 'install'], { env, stdio: ['ignore', 'pipe', 'pipe'] }).toString(), /^Stop line: 95%/)
  assert.match(execFileSync(CLI, ['codex', 'install', '--stop-at', '100'], { env }).toString(), /overshoot is paid for/)
})

// a reading of the next week, which resets a week after the first
const NEXT_RESET = WEEK_RESET + 7 * 24 * HOUR
const nextWeek = (used: number, at: number) =>
  JSON.stringify({
    timestamp: new Date(at).toISOString(),
    type: 'event_msg',
    payload: { type: 'token_count', rate_limits: { limit_id: 'codex', primary: { used_percent: used, window_minutes: 10080, resets_at: secs(NEXT_RESET) } } },
  })

test('renewal: at the reset the run renews from the new week\'s first reading; off stops it for that session', async () => {
  const s = await seeded([weeklyOnly(40)])
  await onCommand({ action: 'start', spread: false }, 'abc', ID, s.w())
  await onCommand({ action: 'start' }, 'def', ['def'], s.w())
  await onCommand({ action: 'off' }, 'def', ['def'], s.w())
  const old = (await s.storage.get('run')) as { id: string }
  const after = WEEK_RESET + 10 * 60_000
  s.write([weeklyOnly(40), nextWeek(1, after)])
  const out = await onHook('UserPromptSubmit', { session_id: 'abc', prompt: 'go' }, s.w(after))
  assert.equal(out?.decision, undefined)
  assert.match(String(out?.systemMessage), /^Spare run renewed for the new week: up to \d+% weekly\.$/)
  const run = (await s.storage.get('run')) as { id: string; resets: Record<string, number>; active: Record<string, number> }
  assert.notEqual(run.id, old.id)
  assert.match(run.id, /^run-week-/)
  assert.equal(run.resets.weekly, secs(NEXT_RESET) * 1000)
  // the session that was turned off renews nothing and is not in the new run (nor is a typed turn at work for it)
  assert.equal(await onHook('UserPromptSubmit', { session_id: 'def' }, s.w(after)), undefined)
  assert.deepEqual(Object.keys(run.active), [])
})

test('renewal: a goal renewing at Stop goes on, the next reply bringing the new week', async () => {
  const s = await seeded([weeklyOnly(40)])
  await onCommand({ action: 'start', goal: 'g', spread: false }, 'abc', ID, s.w())
  // the reset passed, and no reply of the new week is in yet
  const out = await onHook('Stop', { session_id: 'abc', last_assistant_message: 'working' }, s.w(WEEK_RESET + 60_000))
  assert.equal(out?.decision, 'block')
  assert.match(String(out?.systemMessage), /^Spare run renewing: the week reset/)
  assert.equal((await findSession(s.storage, ID))?.[1].state.status, 'pending')
})

test('--no-renew: the run ends for that session at the reset, and it holds', async () => {
  const s = await seeded([weeklyOnly(40)])
  await onCommand({ action: 'start', spread: false, renew: false }, 'abc', ID, s.w())
  const after = WEEK_RESET + 10 * 60_000
  s.write([weeklyOnly(40), nextWeek(1, after)])
  const out = await onHook('UserPromptSubmit', { session_id: 'abc' }, s.w(after))
  assert.equal(out?.decision, 'block')
  assert.equal(out?.reason, 'Spare run ended: the week reset, so its cap expired. spare-quota codex off lets you keep working in this session.')
})

test('the CLI: queue and --no-renew reach the store', () => {
  const store = join(mkdtempSync(join(tmpdir(), 'spare-cli-')), 's.json')
  const env = { ...process.env, SPARE_QUOTA_STORE: store, CODEX_HOME: mkdtempSync(join(tmpdir(), 'codex-home-')), CODEX_THREAD_ID: 'here' }
  assert.match(execFileSync(CLI, ['codex', 'queue', 'the', 'inbox', 'is', 'triaged'], { env }).toString(), /^Queued as goal 1: the inbox is triaged/)
  execFileSync(CLI, ['codex', 'start', '--no-renew'], { env })
  const data = JSON.parse(readFileSync(store, 'utf8')) as { sessions: Record<string, { renew?: boolean; state: { goal?: string } }>; queues: Record<string, string[]> }
  assert.equal(data.sessions.here?.renew, false)
  assert.equal(data.sessions.here?.state.goal, 'the inbox is triaged')
  assert.equal(data.queues.here, undefined)
})

// A usual week of 98%: 65% used two thirds in leaves nothing spare
const FAST_PACE = { finals: { weekly: [98] }, windows: {} }
async function fastSeeded(lines: string[]) {
  const s = setup(lines)
  await s.storage.set('pace', FAST_PACE)
  return s
}
const goalLine = (goal: string) => `Keep working toward the spare run goal: ${goal}. When the goal is fully met, end your reply with the line "${GOAL_MARK}".`

test('a limit on start runs with no spare forecast, says what it can cost, and shows in status', async () => {
  const s = await fastSeeded([weeklyOnly(65)])
  assert.match(await onCommand({ action: 'start' }, 'abc', ['abc'], s.w()), /^No spare run: .*spare-quota codex start up to <n>%: <goal> runs toward a limit you set instead\.$/)
  const text = await onCommand({ action: 'start', goal: 'up to 80%: the big task' }, 'abc', ['abc'], s.w())
  assert.match(text, /^Spare run on\. Spare run: up to your limit of 80% weekly, paced to the reset Goal: the big task This run can take your weekly use to 80%.*forecast to reach 98% by then, so this run can use quota you will need yourself\.$/)
  const run = (await s.storage.get('run')) as { limit: number; caps: Record<string, number> }
  assert.equal(run.limit, 80)
  assert.deepEqual(run.caps, { weekly: 80 })
  assert.match(await onCommand({ action: 'status' }, 'abc', ['abc'], s.w()), /Your limit: up to 80% of the weekly limit/)
})

test('a limit at or below current use, or not a percentage, is refused', async () => {
  const s = await fastSeeded([weeklyOnly(65)])
  assert.equal(await onCommand({ action: 'start', goal: 'up to 60%: x' }, 'abc', ['abc'], s.w()), 'No spare run: A limit of 60% is at or below what is already used: weekly is at 65%.')
  assert.match(await onCommand({ action: 'start', goal: 'up to lots%: x' }, 'abc', ['abc'], s.w()), /^No spare run: "up to lots%" is not a limit/)
  assert.equal(await s.storage.get('run'), undefined)
})

test('a limit survives between hooks, as every hook is a process of its own, and before the first reading', async () => {
  const s = await fastSeeded([])
  assert.match(await onCommand({ action: 'start', goal: 'up to 80%' }, 'abc', ['abc'], s.w()), /^Spare run on\. It runs toward your limit of 80%/)
  assert.equal((await findSession(s.storage, ['abc']))?.[1].state.limit, 80)
  s.write([weeklyOnly(65)])
  await onHook('PreToolUse', { session_id: 'abc', tool_name: 'Bash' }, s.w())
  assert.equal(((await s.storage.get('run')) as { limit: number }).limit, 80)
})

test('a typed prompt passes a pace pause and its tools run; the goal continuation and its tools are held', async () => {
  const s = await fastSeeded([weeklyOnly(65)])
  await onCommand({ action: 'start', goal: 'up to 80%: the goal' }, 'abc', ['abc'], s.w())
  s.write([weeklyOnly(67)])
  // background work ahead of the pace: its tool call is refused
  assert.match(JSON.stringify(await onHook('PreToolUse', { session_id: 'abc', tool_name: 'Bash' }, s.w())), /to keep your week even/)
  // the goal's continuation, were Codex to raise it as a prompt, is refused
  assert.match(String((await onHook('UserPromptSubmit', { session_id: 'abc', prompt: goalLine('the goal') }, s.w()))?.reason), /to keep your week even/)
  // what the person types goes through, its tools too
  assert.equal(await onHook('UserPromptSubmit', { session_id: 'abc', prompt: 'a question' }, s.w()), undefined)
  assert.equal(await onHook('PreToolUse', { session_id: 'abc', tool_name: 'Bash' }, s.w()), undefined)
  // the reply ends: no continuation while paused, and tools are held again
  const stop = await onHook('Stop', { session_id: 'abc', last_assistant_message: 'done' }, s.w())
  assert.equal(stop?.decision, undefined)
  assert.match(JSON.stringify(await onHook('PreToolUse', { session_id: 'abc', tool_name: 'Bash' }, s.w())), /to keep your week even/)
})

test('at the weekly cap or a limit a typed prompt passes, said once, and its tools run; the continuation is held', async () => {
  const s = await seeded([weeklyOnly(40)])
  await onCommand({ action: 'start', goal: 'the goal', spread: false }, 'abc', ['abc'], s.w())
  s.write([weeklyOnly(71)])
  assert.match(String((await onHook('UserPromptSubmit', { session_id: 'abc', prompt: goalLine('the goal') }, s.w()))?.reason), /the cap of 70% is reached\. Your own prompts still go through/)
  const first = await onHook('UserPromptSubmit', { session_id: 'abc', prompt: 'a question' }, s.w())
  assert.equal(first?.systemMessage, 'Your prompt runs; background work stays held at the 70% weekly cap.')
  assert.equal(first?.decision, undefined)
  assert.equal(await onHook('UserPromptSubmit', { session_id: 'abc', prompt: 'another' }, s.w()), undefined)
  assert.equal(await onHook('PreToolUse', { session_id: 'abc', tool_name: 'Bash' }, s.w()), undefined)
  // the reply ends: no continuation, and tools wait again
  assert.equal((await onHook('Stop', { session_id: 'abc', last_assistant_message: 'done' }, s.w()))?.decision, undefined)
  assert.match(JSON.stringify(await onHook('PreToolUse', { session_id: 'abc', tool_name: 'Bash' }, s.w())), /the cap of 70% is reached/)
  // a limit the same way
  const l = await fastSeeded([weeklyOnly(65)])
  await onCommand({ action: 'start', goal: 'up to 70%', spread: false }, 'abc', ['abc'], l.w())
  l.write([weeklyOnly(72)])
  assert.equal((await onHook('UserPromptSubmit', { session_id: 'abc', prompt: 'a question' }, l.w()))?.systemMessage, 'Your prompt runs; background work stays held at your 70% limit.')
})

test('the stop line still refuses a typed prompt in Codex', async () => {
  const s = await seeded([weeklyOnly(40)])
  await onCommand({ action: 'start', spread: false }, 'abc', ['abc'], s.w())
  s.write([weeklyOnly(99)])
  assert.match(String((await onHook('UserPromptSubmit', { session_id: 'abc', prompt: 'a question' }, s.w()))?.reason), /^Weekly use is at the stop line of 99%, so your own prompts wait too/)
  assert.match(JSON.stringify(await onHook('PreToolUse', { session_id: 'abc', tool_name: 'Bash' }, s.w())), /Spare run/)
})

test('use that went down mid-week: the newest reading stands, and the pace window starts over', async () => {
  const s = setup([weeklyOnly(31, NOW)])
  await s.storage.set('pace', { finals: { weekly: [77, 91] }, windows: { weekly: { resetsAt: secs(WEEK_RESET) * 1000, peak: 99, skip: 0 } } })
  // the figure saved earlier in the same week read 98
  await s.storage.set('limits', { at: NOW - HOUR, limits: [{ kind: 'weekly', percentUsed: 98, resetsAt: new Date(secs(WEEK_RESET) * 1000).toISOString(), windowMs: 10080 * 60_000 }] })
  const status = await onCommand({ action: 'status' }, 'abc', ['abc'], s.w())
  assert.match(status, /weekly: 31% used/)
  assert.doesNotMatch(status, /refused/)
  const pace = (await s.storage.get('pace')) as { windows: { weekly: { peak: number; skip?: number } } }
  assert.equal(pace.windows.weekly.peak, 31)
  assert.equal(pace.windows.weekly.skip, 0)
})
