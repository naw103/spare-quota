import { test } from 'node:test'
import assert from 'node:assert/strict'

import { HOUR, MINUTE, WEEK, accountKey, identify, latestAccount, mergeAccounts, weeklyResetOf } from '../core/index.ts'

const NOW = Date.parse('2026-10-25T12:00:00Z')
const iso = (t: number) => new Date(t).toISOString()
// account A's week resets in two days, B's in five: both weeks are running now
const A_RESET = NOW + 2 * 24 * HOUR
const B_RESET = NOW + 5 * 24 * HOUR

test('weeklyResetOf: the seven_day reset, else the earliest weekly one; none without a weekly reset', () => {
  assert.equal(weeklyResetOf([{ kind: 'five_hour', percentUsed: 1, resetsAt: iso(NOW + HOUR) }]), undefined)
  assert.equal(weeklyResetOf([{ kind: 'seven_day', percentUsed: 0 }]), undefined)
  assert.equal(
    weeklyResetOf([
      { kind: 'seven_day_opus', percentUsed: 1, resetsAt: iso(A_RESET - HOUR) },
      { kind: 'seven_day', percentUsed: 1, resetsAt: iso(A_RESET) },
    ]),
    A_RESET,
  )
  assert.equal(weeklyResetOf([{ kind: 'seven_day_opus', percentUsed: 1, resetsAt: iso(B_RESET) }, { kind: 'seven_day_sonnet', percentUsed: 1, resetsAt: iso(A_RESET) }]), A_RESET)
})

test('identify: the first account is the store’s own (""), and its week reads alike within 10 minutes', () => {
  const first = identify(undefined, A_RESET, NOW)
  assert.deepEqual(first, { id: '', isNew: true, accounts: [{ id: '', resetsAt: A_RESET, seenAt: NOW }] })
  const again = identify(first.accounts, A_RESET + 4 * MINUTE, NOW + HOUR)
  assert.equal(again.id, '')
  assert.equal(again.isNew, false)
  assert.equal(again.accounts[0]!.resetsAt, A_RESET)
})

test('identify: another reset while every known week is running is another account', () => {
  const a = identify(undefined, A_RESET, NOW)
  const b = identify(a.accounts, B_RESET, NOW + MINUTE)
  assert.equal(b.isNew, true)
  assert.notEqual(b.id, '')
  // and each keeps its own from then on
  assert.equal(identify(b.accounts, A_RESET, NOW + 2 * MINUTE).id, '')
  assert.equal(identify(b.accounts, B_RESET, NOW + 2 * MINUTE).id, b.id)
})

test('identify: an account’s next week is the same account, also read a moment before the reset', () => {
  const a = identify(undefined, A_RESET, NOW)
  const b = identify(a.accounts, B_RESET, NOW)
  // past A's reset, its next week (on the same time of week) is A's, not a third account
  const next = identify(b.accounts, A_RESET + WEEK, A_RESET + MINUTE)
  assert.deepEqual([next.id, next.isNew], ['', false])
  // read a few minutes early by a clock behind, still A's
  assert.equal(identify(b.accounts, A_RESET + WEEK, A_RESET - 30 * MINUTE).id, '')
  // a week that moved its time of week after a reset (it began later) is the account that reset
  const moved = identify(a.accounts, A_RESET + WEEK + 3 * HOUR, A_RESET + 3 * HOUR)
  assert.deepEqual([moved.id, moved.isNew], ['', false])
})

test('identify: a week that began before a known account reset is never that account’s next week', () => {
  const a = identify(undefined, A_RESET, NOW)
  // past A's reset, a week that started a day before it is another account's
  const other = identify(a.accounts, A_RESET + WEEK - 24 * HOUR, A_RESET + HOUR)
  assert.equal(other.isNew, true)
  assert.notEqual(other.id, '')
})

test('latestAccount and mergeAccounts: the newest reading of each, old ones forgotten except ""', () => {
  assert.equal(latestAccount(undefined), '')
  const mine = [
    { id: '', resetsAt: A_RESET, seenAt: NOW - 6 * WEEK },
    { id: 'w1', resetsAt: B_RESET, seenAt: NOW },
  ]
  const stored = [
    { id: 'w1', resetsAt: B_RESET, seenAt: NOW - HOUR },
    { id: 'w2', resetsAt: B_RESET + HOUR, seenAt: NOW - 6 * WEEK },
  ]
  const merged = mergeAccounts(stored, mine, NOW)
  assert.deepEqual(merged.accounts, [
    { id: 'w1', resetsAt: B_RESET, seenAt: NOW },
    { id: '', resetsAt: A_RESET, seenAt: NOW - 6 * WEEK },
  ])
  assert.deepEqual(merged.dropped, ['w2'])
  assert.equal(latestAccount(merged.accounts), 'w1')
  assert.equal(accountKey('run', ''), 'run')
  assert.equal(accountKey('run', 'w1'), 'run@w1')
})
