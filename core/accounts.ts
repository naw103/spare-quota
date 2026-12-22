import type { Limit } from './limits.ts'
import { isWeeklyType, windowOf, WEEK } from './limits.ts'
import { SAME_WINDOW_MS, sameWindow } from './forecast.ts'

// Which account a reading's figures belong to. A tool can answer one session from several
// accounts (Claude Graft lends other accounts' allowance to Claude Code, and moves a
// conversation to the next account as one nears its limit), and each account has its own
// week: its own figures, pace and run. Nothing in a reading names its account, so accounts
// are told apart by their weekly reset: one account's week can't reset while it is still
// running, so a reading that shows another reset while every known week is still running
// is another account's.

/** One account seen: its weekly reset as last read, and when it was last read. */
export type AccountSeen = { id: string; resetsAt: number; seenAt: number }

/** An account not read for this long is forgotten, and its stored figures with it. */
export const ACCOUNT_KEPT_MS = 5 * WEEK
const ACCOUNTS_KEPT = 8

/**
 * The reset that tells a reading's account: its `seven_day` figure's, else the earliest weekly
 * one's. Undefined when no weekly limit with a reset is reported (a week not yet started).
 */
export function weeklyResetOf(limits: readonly Limit[]): number | undefined {
  const weekly = limits
    .filter(l => {
      const w = windowOf(l)
      return w !== undefined && isWeeklyType(w) && l.resetsAt !== undefined && Number.isFinite(Date.parse(l.resetsAt))
    })
    .map(l => ({ kind: l.kind, resetsAt: Date.parse(l.resetsAt!) }))
  if (weekly.length === 0) return undefined
  return (weekly.find(w => w.kind === 'seven_day') ?? weekly.reduce((a, b) => (b.resetsAt < a.resetsAt ? b : a))).resetsAt
}

/** The distance between two resets' times of the week, ignoring whole weeks. */
const phaseGap = (a: number, b: number) => {
  const d = (((a - b) % WEEK) + WEEK) % WEEK
  return Math.min(d, WEEK - d)
}

/** A new account's id, from its reset to 10 minutes: two sessions meeting it at once name it alike. */
const idOf = (resetsAt: number) => `w${Math.round(resetsAt / SAME_WINDOW_MS)}`

/**
 * The account a reading with this weekly reset belongs to, and the accounts as they now stand.
 * In order: the account whose week this is; else one whose week has reset since, as this is
 * its next week (only if this week began after that reset; the one whose time of week matches
 * first, then the latest read); else a new
 * account. The first account ever seen is '' (the store's keys from before accounts were
 * told apart are its own).
 */
export function identify(
  seen: readonly AccountSeen[] | undefined,
  resetsAt: number,
  now: number,
): { id: string; accounts: AccountSeen[]; isNew: boolean } {
  const list = Array.isArray(seen) ? seen.filter(a => typeof a?.id === 'string' && Number.isFinite(a.resetsAt)) : []
  const touch = (id: string, isNew: boolean) => ({
    id,
    isNew,
    accounts: [...list.filter(a => a.id !== id), { id, resetsAt, seenAt: now }],
  })
  const same = list.find(a => sameWindow(a.resetsAt, resetsAt))
  if (same) {
    // a week's reset reads alike within SAME_WINDOW_MS: keep the first one read
    return { id: same.id, isNew: false, accounts: list.map(a => (a.id === same.id ? { ...a, seenAt: now } : a)) }
  }
  // its next week can start only once its last one has reset; one that starts as the last one
  // resets, to the time of week, is its next week even read a moment early (a clock behind)
  const renewed = list.filter(
    a =>
      resetsAt - WEEK >= a.resetsAt - SAME_WINDOW_MS &&
      (a.resetsAt <= now + SAME_WINDOW_MS || phaseGap(a.resetsAt, resetsAt) <= SAME_WINDOW_MS),
  )
  if (renewed.length > 0) {
    const latest = (xs: AccountSeen[]) => xs.reduce((a, b) => (b.seenAt > a.seenAt ? b : a))
    const inPhase = renewed.filter(a => phaseGap(a.resetsAt, resetsAt) <= SAME_WINDOW_MS)
    return touch(latest(inPhase.length > 0 ? inPhase : renewed).id, false)
  }
  if (list.length === 0) return touch('', true)
  let id = idOf(resetsAt)
  while (list.some(a => a.id === id)) id = `${id}x`
  return touch(id, true)
}

/** The account read most recently, '' when none is known. */
export function latestAccount(seen: readonly AccountSeen[] | undefined): string {
  const list = Array.isArray(seen) ? seen : []
  return list.length === 0 ? '' : list.reduce((a, b) => (b.seenAt > a.seenAt ? b : a)).id
}

/**
 * Two sessions' lists as one: every account either knows, with the newer reading of each.
 * Accounts not read for ACCOUNT_KEPT_MS go, then the oldest past ACCOUNTS_KEPT; '' stays, as
 * the store's unsuffixed keys are its own. `dropped`: the ids that went.
 */
export function mergeAccounts(
  stored: readonly AccountSeen[] | undefined,
  mine: readonly AccountSeen[],
  now: number,
): { accounts: AccountSeen[]; dropped: string[] } {
  const byId = new Map<string, AccountSeen>()
  for (const a of [...(Array.isArray(stored) ? stored : []), ...mine]) {
    const had = byId.get(a.id)
    if (!had || a.seenAt > had.seenAt) byId.set(a.id, a)
  }
  const all = [...byId.values()].sort((a, b) => b.seenAt - a.seenAt)
  const kept = all.filter((a, i) => a.id === '' || (now - a.seenAt < ACCOUNT_KEPT_MS && i < ACCOUNTS_KEPT))
  return { accounts: kept, dropped: all.filter(a => !kept.includes(a)).map(a => a.id) }
}

/** The store key of an account's figures, pace or run: '' keeps the key as it was. */
export const accountKey = (key: string, account: string) => (account === '' ? key : `${key}@${account}`)
