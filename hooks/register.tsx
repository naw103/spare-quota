import { atom, read, update } from 'claude-code'
import type { EngineInterface, PromptOrigin, Register } from 'claude-code'

import type { SpareSession, SpareView } from '../types'
import {
  account,
  accountKey,
  advance,
  assess,
  budgetName,
  CODE_VERSION,
  doneLine,
  dropExpired,
  editQueue,
  handoffLine,
  identify,
  isHeld,
  isLive,
  FIVE_HOUR_CEILING,
  isAtStopLine,
  isCurrent,
  isWeeklyType,
  sameWindow,
  windowOf,
  isRenewing,
  letsTypedThrough,
  limitHint,
  latestAccount,
  limitLine,
  mergeAccounts,
  mergeLimits,
  mergeRuns,
  noteRunUse,
  openRun,
  parseStart,
  queuedWhen,
  refuseLine,
  renewalLine,
  runLine,
  shareUsed,
  skipOf,
  spareHint,
  statusLines,
  statusOf,
  stopAtOf,
  stopLineLine,
  trackPace,
  typedThroughLine,
  unusedPct,
  weeklyResetOf,
  when,
} from '../core/index.ts'
import type { AccountSeen, Assessment, Limit, Run, Storage } from '../core/index.ts'

// The Claude Code adapter. Usage comes from `$.session.usage()` alone (the figures each
// reply from Claude carries), shared between sessions through `$.store`: no network
// calls, never the login. Only an opted-in session is ever paused.

const session = atom({ plugin: 'spare-quota', key: 'session' } as const, null as SpareSession | null)
const view = atom({ plugin: 'spare-quota', key: 'view' } as const, null as SpareView)
const isHinted = atom({ plugin: 'spare-quota', key: 'isHinted' } as const, false)
// goals waiting their turn in this session: kept apart from the opt-in, so goals can be
// queued before a run starts, and kept when the session is turned off
const goals = atom({ plugin: 'spare-quota', key: 'queue' } as const, [] as string[])
// this session's own replies have carried plan limits: a reply without them is a gap, not API-key use
const hadLimits = atom({ plugin: 'spare-quota', key: 'hadLimits' } as const, false)
// the main-loop turn a person's own typed prompt is running (see `noteTyped`)
const personTurn = atom({ plugin: 'spare-quota', key: 'personTurn' } as const, null as string | null)

const COMMAND = 'spare-quota'
const USAGE = `/${COMMAND} start [up to <n>%:] [goal] starts a spare run (a bare /${COMMAND} shows its status); the others are status, off, resume and queue [goal | clear | remove <n>].`
// how often a session with nothing happening looks again (the band, a waiting goal)
const REFRESH_MS = 60_000
// a pause ends this long after the window's reset, once the new reading can show it
const RESUME_SLACK_MS = 60_000
const RESUME_TEXT = 'continue'
// $.state lasts as long as the process: each opt-in is kept in the store too, under its session's
// id, and restored when the session starts again. One key each, so sessions never overwrite each other.
const OPT_IN_PREFIX = 'optIn:'
const OPT_IN_KEPT_MS = 30 * 24 * 60 * 60 * 1000
const OPT_INS_KEPT = 200
// a person's own words, as the engine stamps them (the desktop app's typed prompts read as the
// composer): never a schedule, a peer session, a notification or a plugin's "continue"
const PERSON_ORIGINS: readonly PromptOrigin['kind'][] = ['composer', 'bridge', 'slack-ping']
const TYPED_KEPT = 8
// the hint's transcript line: when one last went out, from any session, and how often it may
const HINT_LOGGED_KEY = 'hintLoggedAt'
const HINT_LOG_EVERY_MS = 24 * 60 * 60 * 1000
const OUTDATED_LINE =
  'This session runs an older spare-quota than another session has used, so it no longer writes shared figures and holds any spare run. Restart or reload this session to update.'
// an amber readable on light and dark themes alike
const AMBER = '#ea8a0c'
const GREEN = '#22c55e'

type Settings = { showHint: boolean; spread: boolean; stopAt: number; renew: boolean }
type Saved = { at: number; limits: Limit[] }
// `session` absent: the session was turned off, and only its queued goals are kept
type OptIn = { at: number; session?: SpareSession; goals?: string[]; hadLimits?: boolean }
/**
 * `isBlind`: this session's own replies carry no plan limits (API-key use), so cached figures
 * don't judge it. `isOutdated`: another session runs a newer build (see `checkVersion`).
 * `account`: whose figures, pace and run these are (see `identify`).
 */
type Context = { now: number; a: Assessment; run: Run | undefined; hasReading: boolean; isBlind: boolean; isOutdated: boolean; account: string; isUnsure: boolean; hasOwn: boolean; ownShort: boolean }

// the main loop's running turn: what a pause cuts short
let mainTurn: string | undefined
let resumeTimer: { cancel(): void } | undefined
// checks run one after another, each on fresh figures: a check never skips for another
let queue: Promise<unknown> = Promise.resolve()
// a main-loop turn is running: every check meanwhile, a timer's too, finds the session at work
let isTurnActive = false
// a reply from Claude has come in this session, so its usage figures are as good as they get
let hasReplied = false
// a reply came in since limits were last read, so this session's own figures are fresh
let isReplyNew = false
// a reply came in since this session's last check (see `hasNewReply` in the core)
let isReplySinceCheck = false
// when this session's own figures were last known fresh: a reply came in, or they changed
// since the last read (a response the hooks didn't see). 0 when unknown (a reload, or no
// reply yet), and figures of unknown age never lower the shared ones.
let ownAt = 0
// this session's own figures at the last read, to see them change
let lastOwn: string | undefined
// another session runs a newer build: this one writes nothing shared (see `checkVersion`)
let isOutdated = false
// the account this session's own figures last came from (see `accountOf`)
let ownAccount: string | undefined
// the known accounts as this session last wrote them, and when
let accountsAt = 0
// the transcript file, as the settings-hook events name it
let transcriptPath: string | undefined
// the session id a kept opt-in was last looked for under (see `restoreOptIn`)
let restoredFor: string | undefined
// a prompt the person typed while idle starts the next main-loop turn
let isPersonNext = false
// what the person typed over a running turn, or a slash command's line: it starts a later turn, found by its text
let typedAhead: string[] = []
// the pause ended during a person's turn, with cut work left and no goal to pick it up
let shouldResumeAfterTurn = false
// the last check found a hold a typed turn runs on through (see `letsTypedThrough`)
let isTypedThrough = false
// the cap hold a typed prompt last went past, so that is said once
let notedHold: string | undefined

// The plugin store, never throwing: a failed read finds nothing, and a failed write is left
// for the next check to make. An outdated build writes nothing shared (see `checkVersion`).
async function storeGet($: EngineInterface, key: string): Promise<unknown> {
  try {
    return await $.store.get(key)
  } catch {
    return undefined
  }
}

async function storeSet($: EngineInterface, key: string, value: unknown): Promise<void> {
  if (isOutdated) return
  try {
    await $.store.set(key, value)
  } catch {
    // the next check writes it
  }
}

// Reads the highest code version any session has recorded. Older than this build: raise
// it. Newer: this session runs outdated code and stops writing (see `storeSet`).
async function checkVersion($: EngineInterface): Promise<boolean> {
  const stored = await storeGet($, 'codeVersion')
  isOutdated = typeof stored === 'number' && stored > CODE_VERSION
  if (!isOutdated && stored !== CODE_VERSION) await storeSet($, 'codeVersion', CODE_VERSION)
  return isOutdated
}

// One account's pace history: the keys `trackPace` and `noteRunUse` use, kept per account.
function storageOf($: EngineInterface, id: string): Storage {
  return { get: key => storeGet($, accountKey(key, id)), set: (key, value) => storeSet($, accountKey(key, id), value) }
}

// how often a session notes it read an account it already knows, so a quiet one isn't forgotten
const ACCOUNT_NOTE_EVERY_MS = 60 * 60_000
const ACCOUNT_KEYS = ['limits', 'run', 'pace'] as const

// The account this session's own figures come from: a tool can answer one session from several
// accounts (Claude Graft moves a conversation to another as one fills), each with its own week.
// Told apart by the weekly reset (see `identify`). Without a reset to go by, the account the
// session last read, the one its run belongs to, or the one read most recently.
// `isUnsure`: nothing tells which account will answer this session (no figures of its own yet,
// none followed before, and more than one account known), so the shared figures are a guess.
async function accountOf($: EngineInterface, own: Limit[] | undefined, now: number): Promise<{ id: string; isUnsure: boolean }> {
  const stored = (await storeGet($, 'accounts')) as AccountSeen[] | undefined
  // figures of a week that has since reset (no reply since) tell no account: its next week may be read already
  const reset = own?.length ? weeklyResetOf(own) : undefined
  const resetsAt = reset !== undefined && reset > now ? reset : undefined
  if (resetsAt === undefined) {
    const followed = ownAccount ?? (await read($, session))?.account
    if (followed !== undefined) return { id: followed, isUnsure: false }
    // no week still running in this session's own figures (none yet, only a 5 hour window, a
    // week that has reset, a week with no reset): that tells no account either
    return { id: latestAccount(stored), isUnsure: Array.isArray(stored) && stored.length > 1 }
  }
  // a reading without the general week (only a model's week, say) is told by the weekly
  // limits it does name: an account whose stored figures hold the same limit in the same window
  if (!own!.some(l => l.kind === 'seven_day')) {
    const known = await accountNaming($, stored, own!)
    if (known !== undefined) {
      ownAccount = known
      return { id: known, isUnsure: false }
    }
  }
  let found = identify(stored, resetsAt, now)
  if (found.isNew) {
    // the general week first seen for an account known so far by a model's week alone: the
    // same account, its reset now the general week's (see `weeklyResetOf`)
    const known = await accountNaming($, stored, own!, now)
    if (known !== undefined) {
      const list = (Array.isArray(stored) ? stored : []).filter(a => a.id !== known)
      found = { id: known, isNew: false, accounts: [...list, { id: known, resetsAt, seenAt: now }] }
    }
  }
  const had = (Array.isArray(stored) ? stored : []).find(a => a.id === found.id)
  const isChanged = found.isNew || !had || had.resetsAt !== resetsAt || found.id !== ownAccount || now - accountsAt >= ACCOUNT_NOTE_EVERY_MS
  ownAccount = found.id
  if (isChanged && !isOutdated) {
    // read again right before writing: another session may have met an account meanwhile
    const latest = (await storeGet($, 'accounts')) as AccountSeen[] | undefined
    const merged = mergeAccounts(latest, found.accounts, now)
    await storeSet($, 'accounts', merged.accounts)
    accountsAt = now
    for (const id of merged.dropped) for (const key of ACCOUNT_KEYS) await storeDelete($, accountKey(key, id))
  }
  return { id: found.id, isUnsure: false }
}

// The known account whose stored figures name one of these weekly limits in the same window:
// the one this session follows if it is among them, else the one read most recently. With
// `generalUnknownAt`: only an account whose figures hold no running general week, as its reset
// would have told it apart already.
async function accountNaming($: EngineInterface, stored: AccountSeen[] | undefined, own: Limit[], generalUnknownAt?: number): Promise<string | undefined> {
  const weekly = own.filter(l => {
    const w = windowOf(l)
    return w !== undefined && isWeeklyType(w) && l.resetsAt !== undefined
  })
  const matches: AccountSeen[] = []
  for (const a of Array.isArray(stored) ? stored : []) {
    const saved = (await storeGet($, accountKey('limits', a.id))) as Saved | undefined
    const limits = Array.isArray(saved?.limits) ? saved.limits : []
    if (generalUnknownAt !== undefined && limits.some(k => k.kind === 'seven_day' && k.resetsAt !== undefined && Date.parse(k.resetsAt) > generalUnknownAt)) continue
    if (weekly.some(l => l.kind !== 'seven_day' && limits.some(k => k.kind === l.kind && sameWindow(k.resetsAt, l.resetsAt)))) matches.push(a)
  }
  if (matches.length === 0) return undefined
  const followed = ownAccount ?? (await read($, session))?.account
  return (matches.find(a => a.id === followed) ?? matches.reduce((x, y) => (y.seenAt > x.seenAt ? y : x))).id
}

async function storeDelete($: EngineInterface, key: string): Promise<void> {
  if (isOutdated) return
  try {
    await $.store.delete(key)
  } catch {
    // the next prune deletes it
  }
}

// The limits this session's replies carry, merged with the figures other sessions saved
// (see `mergeLimits`). No reading at all (a new session before its first reply, API-key
// billing) leaves no limits, so no spare, and nothing is paused for it. Once a reply has come in,
// replies carrying no limits mean this session has none (API-key use): figures other
// sessions saved are not its own, so it reads none and is judged by none.
async function readLimits(
  $: EngineInterface,
  now: number,
): Promise<{ limits: Limit[]; isBlind: boolean; account: string; isUnsure: boolean; hasOwn: boolean; ownShort: boolean }> {
  let own: Limit[] | undefined
  try {
    const usage = await $.session.usage()
    own = usage.rateLimits.map(r => ({ kind: r.kind, percentUsed: r.percentUsed, resetsAt: r.resetsAt }))
  } catch {
    // no reading this time
  }
  // A session whose replies have carried limits stays judged, by the shared figures, through
  // a reply without them: that gap once let a session run hours past its cap, unchecked.
  if (own?.length) await noteHadLimits($)
  const { id, isUnsure } = await accountOf($, own, now)
  // confirmed: this session's replies carry no plan limits, whichever account it is
  if (!own?.length && hasReplied && own?.length === 0 && !(await read($, hadLimits))) return { limits: [], isBlind: true, account: id, isUnsure: false, hasOwn: false, ownShort: false }
  // merged per limit, the newer reading last: this session's figures may be older than the
  // saved ones (it last replied a while ago), and then only a higher figure or a newer window
  // counts. Fresh from a reply, they also count when lower, as use can go down mid-week (a
  // credit, or a reset that kept its time); see `mergeLimits`.
  if (own?.length) {
    const figures = JSON.stringify(own)
    if (isReplyNew || (lastOwn !== undefined && figures !== lastOwn)) ownAt = now
    lastOwn = figures
  }
  isReplyNew = false
  const s = await read($, session)
  const ownShort = (own ?? []).some(l => {
    const w = windowOf(l)
    return w !== undefined && !isWeeklyType(w)
  })
  // a 5 hour window this session saw full, while it waited to learn its account, holds until
  // it resets or a reading of its own shows that window again (see `evaluateNow`)
  const withHold = (limits: Limit[]): Limit[] => {
    const hold = s?.shortHold
    if (!hold || hold.resetsAt <= now || ownShort) return limits
    return [...limits.filter(l => l.kind !== hold.kind), { kind: hold.kind, percentUsed: hold.percent, resetsAt: new Date(hold.resetsAt).toISOString() }]
  }
  const result = (limits: Limit[], o: { isUnsure?: boolean; hasOwn: boolean }) =>
    ({ limits: withHold(limits), isBlind: false, account: id, isUnsure: o.isUnsure ?? isUnsure, hasOwn: o.hasOwn, ownShort })
  // a week that never resets (a plan with nothing spare, whichever account): judged by itself alone
  const isResetless = hasReplied && (own ?? []).some(l => {
    const w = windowOf(l)
    return w !== undefined && isWeeklyType(w) && l.resetsAt === undefined
  })
  if (isUnsure && isResetless) return result(dropExpired(own!, now), { isUnsure: false, hasOwn: true })
  // which account these figures are is not known: they stand for this session alone, and the
  // store's figures (a guessed account's) neither judge it nor take them in. A session not
  // opted in still shows the newest account's hint until it has figures of its own.
  if (isUnsure && (own?.length || s)) return result(dropExpired(own ?? [], now), { hasOwn: !!own?.length })
  const saved = (await storeGet($, accountKey('limits', id))) as Saved | undefined
  if (!own?.length) return result(dropExpired(saved?.limits ?? [], now), { hasOwn: false })
  const isOwnNewer = ownAt > 0 && ownAt >= (saved?.at ?? 0)
  const limits = dropExpired(isOwnNewer ? mergeLimits(saved?.limits, own) : mergeLimits(own, saved?.limits), now)
  if (JSON.stringify(limits) !== JSON.stringify(saved?.limits)) await storeSet($, accountKey('limits', id), { at: isOwnNewer || !saved ? now : saved.at, limits })
  return result(limits, { hasOwn: true })
}

async function contextOf($: EngineInterface): Promise<Context> {
  const now = await $.clock.now()
  const outdated = await checkVersion($)
  const { limits, isBlind, account: id, isUnsure, hasOwn, ownShort } = await readLimits($, now)
  const run = (await storeGet($, accountKey('run', id))) as Run | undefined
  // figures whose account is not known are this session's alone: they read the guessed
  // account's pace history but never write it (a stale week would close that account's week)
  const paceStore = storageOf($, id)
  const pace = await trackPace(isUnsure ? { get: paceStore.get, set: async () => {} } : paceStore, limits, now, skipOf(run, now))
  // figures only of weeks that have reset are history: no reading stands for now
  return { now, a: assess(limits, now, pace), run, hasReading: isCurrent(limits, now), isBlind, isOutdated: outdated, account: id, isUnsure, hasOwn, ownShort }
}

// The run, and what it used on the pace windows it belongs to (see `noteRunUse`). Other
// sessions write the same run, and the store has no lock: the stored run is read again
// right before writing and merged with this session's (see `mergeRuns`), so another
// session's counted rise or activity is never overwritten by an older read.
async function saveRun($: EngineInterface, before: Run | undefined, after: Run, sessionId: string, id: string): Promise<Run | undefined> {
  if (JSON.stringify(before) === JSON.stringify(after)) return after
  const stored = (await storeGet($, accountKey('run', id))) as Run | undefined
  const merged = mergeRuns(stored, after, sessionId)
  if (!merged) return stored
  if (JSON.stringify(merged) !== JSON.stringify(stored)) await storeSet($, accountKey('run', id), merged)
  await noteRunUse(storageOf($, id), merged.spent, merged.resets, merged.dropAt)
  return merged
}

async function drawView($: EngineInterface, settings: Settings, ctx: Context, s: SpareSession | null): Promise<void> {
  let next: SpareView = null
  if (ctx.isOutdated) {
    next = { text: OUTDATED_LINE, chip: 'spare-quota: restart needed', tone: 'paused' }
  } else if (isRenewing(s)) {
    const isWaiting = s!.status === 'waiting'
    next = { text: renewalLine(s!, ctx.now), chip: isWaiting ? 'Spare run waiting' : 'Spare run renewing', tone: isWaiting ? 'paused' : 'running' }
  } else if (s && ctx.run && ctx.run.id === s.runId) {
    const cap = Math.round(s.cap ?? ctx.run.caps[ctx.run.lead] ?? 0)
    const chip = s.status === 'running' ? `Spare run: up to ${cap}%` : `Spare run ${s.status === 'ended' ? 'ended' : s.status}`
    next = { text: runLine(ctx.run, statusOf(s), ctx.now, settings.renew), chip, tone: s.status === 'running' ? 'running' : 'paused' }
  } else if (s?.status === 'pending') {
    next = { text: 'Spare run: its cap is set from the first reply\'s usage figures.', chip: 'Spare run on', tone: 'running' }
  } else if (s) {
    const chip = `Spare run ${s.status === 'ended' ? 'ended' : 'waiting'}`
    next = { text: `${chip}. /${COMMAND} status has the figures.`, chip, tone: 'paused' }
  } else if (settings.showHint) {
    const text = spareHint(ctx.a, `/${COMMAND} start`)
    if (text && ctx.a.lead) next = { text, chip: `${unusedPct(ctx.a.lead.unused)}% spare: /${COMMAND} start`, tone: 'hint' }
  }
  await update($, view, current => (JSON.stringify(current) === JSON.stringify(next) ? current : next))
  // the hint as a transcript line too, once a day across all sessions: every surface shows
  // those, where a surface may never ask this mod to draw (or another band hides the line)
  if (next?.tone === 'hint' && !(await read($, isHinted))) {
    await update($, isHinted, () => true)
    const last = Number(await storeGet($, HINT_LOGGED_KEY)) || 0
    if (ctx.now - last >= HINT_LOG_EVERY_MS) {
      await storeSet($, HINT_LOGGED_KEY, ctx.now)
      $.ui.log(next.text)
    }
  }
}

async function setSession($: EngineInterface, s: SpareSession | null): Promise<void> {
  await update($, session, () => s)
  await keepOptIn($)
}

async function setGoals($: EngineInterface, change: (q: string[]) => string[]): Promise<void> {
  await update($, goals, change)
  await keepOptIn($)
}

async function noteHadLimits($: EngineInterface): Promise<void> {
  if (await read($, hadLimits)) return
  await update($, hadLimits, () => true)
  await keepOptIn($)
}

// Keeps this session's opt-in past a restart, or removes it once the session is out of the
// run. Not shared figures, so an outdated build writes it too: `off` must always take.
async function keepOptIn($: EngineInterface): Promise<void> {
  try {
    const key = `${OPT_IN_PREFIX}${await $.session.id()}`
    const s = await read($, session)
    const queued = await read($, goals)
    // turned off: the opt-in goes, and queued goals stay, as they do in the running session
    if (!s && queued.length === 0) return await $.store.delete(key)
    const entry: OptIn = { at: await $.clock.now(), ...(s ? { session: s } : {}), goals: queued, hadLimits: await read($, hadLimits) }
    await $.store.set(key, entry)
  } catch {
    // the next change writes it again
  }
}

// Puts back the opt-in the process lost in a restart: only into an empty session, and only as it
// stood. It starts no work of its own: a run already at work waits for its next turn, a pause
// for its own time. Also looked for when the session id has changed since the last look: the
// conversation changed under this process, so what it held belongs to the old one and goes first.
// An entry untouched past OPT_IN_KEPT_MS is gone, not restored.
async function restoreOptIn($: EngineInterface): Promise<void> {
  const sid = await $.session.id()
  if (restoredFor === sid) return
  const wasOther = restoredFor !== undefined
  restoredFor = sid
  if (wasOther) await forgetConversation($)
  if (await read($, session)) return
  const key = `${OPT_IN_PREFIX}${sid}`
  const entry = (await storeGet($, key)) as OptIn | undefined
  if (!entry || typeof entry !== 'object') return
  if (typeof entry.at !== 'number' || (await $.clock.now()) - entry.at >= OPT_IN_KEPT_MS) return await storeDelete($, key)
  const hasSession = typeof entry.session?.status === 'string'
  if (!hasSession && !entry.goals?.length) return
  if (hasSession) await update($, session, () => entry.session!)
  if (entry.hadLimits) await update($, hadLimits, () => true)
  if (entry.goals?.length) await update($, goals, q => (q.length > 0 ? q : entry.goals!))
  await keepOptIn($)
  if (hasSession) $.ui.log('Spare run restored after a restart of this session.')
}

// What this process held for the conversation it answered before: its opt-in, queue, timers and turn marks.
async function forgetConversation($: EngineInterface): Promise<void> {
  resumeTimer?.cancel()
  resumeTimer = undefined
  await update($, session, () => null)
  await update($, goals, () => [])
  await update($, hadLimits, () => false)
  await update($, personTurn, () => null)
  hasReplied = false
  isReplyNew = false
  isReplySinceCheck = false
  ownAt = 0
  lastOwn = undefined
  ownAccount = undefined
  transcriptPath = undefined
  isPersonNext = false
  typedAhead = []
  shouldResumeAfterTurn = false
  isTypedThrough = false
  notedHold = undefined
}

// The store can't grow without bound: opt-ins untouched for a month go, then the oldest past a limit.
async function pruneOptIns($: EngineInterface, now: number): Promise<void> {
  try {
    const keys = (await $.store.keys()).filter(k => k.startsWith(OPT_IN_PREFIX))
    const kept: { key: string; at: number }[] = []
    for (const key of keys) {
      const at = ((await storeGet($, key)) as OptIn | undefined)?.at
      if (typeof at === 'number' && now - at < OPT_IN_KEPT_MS) kept.push({ key, at })
      else await $.store.delete(key)
    }
    kept.sort((a, b) => b.at - a.at)
    for (const { key } of kept.slice(OPT_INS_KEPT)) await $.store.delete(key)
  } catch {
    // the next session start prunes
  }
}

// The conversation moved to another account: its activity on the old account's run ends, by that
// account's last figures, so personal use there is never counted as this run's.
async function leaveAccount($: EngineInterface, id: string, sid: string, now: number): Promise<void> {
  const run = (await storeGet($, accountKey('run', id))) as Run | undefined
  if (!run || !(sid in run.active)) return
  const saved = (await storeGet($, accountKey('limits', id))) as Saved | undefined
  await saveRun($, run, account(run, assess(dropExpired(saved?.limits ?? [], now), now), sid, false, now), sid, id)
}

// Ends this session's part in the run, the last of what it used counted.
async function leave($: EngineInterface, ctx: Context, sid: string): Promise<Run | undefined> {
  const run = ctx.run
  if (!run) return undefined
  const after = account(run, ctx.a, sid, false, ctx.now)
  return (await saveRun($, run, after, sid, ctx.account)) ?? after
}

function scheduleResume($: EngineInterface, settings: Settings, at: number, now: number): void {
  resumeTimer?.cancel()
  resumeTimer = $.clock.after(Math.max(1000, at - now + RESUME_SLACK_MS), () => {
    resumeTimer = undefined
    void evaluate($, settings, 'timer')
  })
}

/**
 * Checks an opted-in session against the shared run and moves it on (the core's
 * `advance`): running, paused (the 5 hour ceiling, or this window's share used), waiting
 * (a goal past its weekly cap or reset) or ended (no goal). Resumes a pause or a waiting
 * goal when it can, submitting "continue" when the pause had cut a turn short. Returns
 * the session's state after the check, or null when it is not opted in.
 */
function evaluate(
  $: EngineInterface,
  settings: Settings,
  why: 'turn' | 'prompt' | 'timer' | 'command' | 'turn-end',
): Promise<SpareSession['status'] | null> {
  // captured when the check is queued, before a later Stop or turn-end changes it
  const turn = mainTurn
  const isMidTurn = isTurnActive || why === 'turn'
  const own = isMidTurn && why !== 'turn-end' ? read($, personTurn) : Promise.resolve(null)
  return enqueue(async () => evaluateNow($, settings, why, isMidTurn && why !== 'turn-end' && !isPersons(await own, turn)))
}

// The running main-loop turn is the person's own (see `noteTyped`): what it uses, its
// subagents' too, is theirs and not the run's, until the model's reply ends.
const isPersons = (own: string | null, turn: string | undefined) => own !== null && own === turn

function enqueue<T>(work: () => Promise<T>): Promise<T> {
  const next = queue.then(work)
  queue = next.catch(() => undefined)
  return next
}

async function evaluateNow(
  $: EngineInterface,
  settings: Settings,
  why: 'turn' | 'prompt' | 'timer' | 'command' | 'turn-end',
  isAtWork?: boolean,
): Promise<SpareSession['status'] | null> {
  // at work for the run: mid-turn on background work, not on a turn the person typed
  const isBusy = isAtWork ?? ((why === 'turn' || (isTurnActive && why !== 'turn-end')) && !isPersons(await read($, personTurn), mainTurn))
  isTypedThrough = false
  const read0 = await read($, session)
  if (!read0 || read0.status === 'ended') return read0?.status ?? null
  const ctx = await contextOf($)
  // the 5 hour hold kept while the account was unknown ends at its reset, or with a reading of
  // this session's own that shows its 5 hour window (which judges it from then on)
  let s = read0
  if (s.shortHold && (s.shortHold.resetsAt <= ctx.now || ctx.ownShort)) {
    s = { ...s, shortHold: undefined }
    await setSession($, s)
  }
  // an outdated build holds its spare run, rather than run on stale logic, until restarted
  if (ctx.isOutdated) {
    await drawView($, settings, ctx, s)
    return 'paused'
  }
  // no plan limits in this session's replies: judge nothing, hold nothing (a pending
  // opt-in goes on, to learn there is no spare and drop)
  if (ctx.isBlind && s.status !== 'pending') {
    await drawView($, settings, ctx, s)
    return null
  }
  // which account answers this fresh session is not known yet: its first reply's figures tell
  // it, and a pending opt-in waits for them rather than bind to a guessed account's run
  // Its own 5 hour window still holds it meanwhile, as it would any run.
  if (ctx.isUnsure && s.status === 'pending' && s.renewFrom === undefined) {
    // a week still running in its own figures (a model's week, say) is judged now, by those
    // figures alone, as a start would be: past the limit asked for, or with no spare, it ends
    if (ctx.hasOwn && ctx.a.weekly.length > 0) {
      const probe = openRun(ctx.a, undefined, ctx.now, settings, 'probe', { limit: s.limit, command: `/${COMMAND}` })
      if ('refuse' in probe) {
        const ended: SpareSession = { ...s, status: 'ended', reason: 'weekly' }
        $.ui.log(`No spare run: ${probe.refuse}`)
        await setSession($, ended)
        await drawView($, settings, ctx, ended)
        return 'ended'
      }
    }
    const short = ctx.hasOwn || s.shortHold ? ctx.a.short : undefined
    const isFull = short !== undefined && Number.isFinite(short.resetsAt) && short.resetsAt > ctx.now && short.percentUsed >= FIVE_HOUR_CEILING
    if (isFull) {
      // kept on the session, so a later reading without that window (or with only the week)
      // doesn't lift it before it resets
      const hold = { kind: short.kind, percent: short.percentUsed, resetsAt: short.resetsAt }
      if (JSON.stringify(hold) !== JSON.stringify(s.shortHold)) await setSession($, { ...s, shortHold: hold })
      scheduleResume($, settings, short.resetsAt, ctx.now)
    } else if (s.wasCut && why === 'timer' && !(await read($, personTurn))) {
      // the window that cut its turn has reset: the work picks up again
      await setSession($, { ...s, wasCut: false })
      submitResume($)
    }
    await drawView($, settings, ctx, s)
    return isFull ? 'paused' : s.status
  }
  const sessionId = await $.session.id()
  // Activity is captured when a check is queued, before a later turn-end changes it.
  // the conversation now draws on another account than its run's (see `accountOf`)
  const isMoved = s.account !== undefined && s.account !== ctx.account
  if (isMoved) await leaveAccount($, s.account!, sessionId, ctx.now)
  const hasNewReply = isReplySinceCheck
  isReplySinceCheck = false
  const out = advance(
    { s, run: ctx.run, a: ctx.a, now: ctx.now, sessionId, settings, hasReading: ctx.hasReading, hasReplied, hasNewReply, isBusy, isStart: why === 'command', command: `/${COMMAND}`, isMoved },
    `run-${ctx.now}`,
  )
  if (out.s) out.s = { ...out.s, account: ctx.account }
  const run = out.isRunChanged && out.run ? await saveRun($, ctx.run, out.run, sessionId, ctx.account) : out.run
  for (const note of out.notes) if (why !== 'command' || !note.startsWith('Spare run resumed')) $.ui.log(note)
  // queued, as a prompt cannot be submitted from inside a command's own hook; a prompt
  // that resumes the run is its own continuation
  let isResumeDue = false
  if (out.shouldResume && why !== 'prompt') {
    // during a person's turn the work waits for its end: a goal's own check picks it up
    if (await read($, personTurn)) shouldResumeAfterTurn = out.s?.goal === undefined
    else isResumeDue = true
  }
  // a pause, or a renewal waiting for spare, looks again on its own timer
  if ((out.s?.status === 'paused' || out.s?.status === 'waiting') && out.s.until) scheduleResume($, settings, out.s.until, ctx.now)
  isTypedThrough = letsTypedThrough(out.s, run, ctx.a, ctx.now)
  if (JSON.stringify(out.s) !== JSON.stringify(s)) await setSession($, out.s)
  // a pending opt-in dropped (no plan limits: nothing spare) takes its goal with it, as that
  // goal was set to run on spare alone
  if (out.s === null && s.goal) {
    clearGoal($)
    $.ui.log('spare-quota cleared the goal it set: it was to run on spare alone.')
  }
  // once the session as it now stands is kept: the "continue" checks it again before it goes
  if (isResumeDue) submitResume($)
  await drawView($, settings, { ...ctx, run }, out.s)
  return out.s?.status ?? null
}

// Deferred work (a "continue", a goal handed on) is checked again right before it goes out:
// `off`, or a new conversation, in between leaves it undone.
async function isStillFor($: EngineInterface, sid: string, check: (s: SpareSession) => boolean): Promise<boolean> {
  const s = await read($, session)
  return s !== null && check(s) && (await $.session.id()) === sid
}

function submitResume($: EngineInterface): void {
  void $.session.id().then(sid =>
    $.clock.after(0, () =>
      void (async () => {
        if (!(await isStillFor($, sid, s => s.status === 'running' || s.status === 'pending'))) return
        await $.prompt.submit({ text: RESUME_TEXT, asUser: true })
      })().catch(() => undefined),
    ),
  )
}

/**
 * The person typed this prompt. It goes through a pace pause, and its turn runs on through one
 * until the model's reply ends (`classic.Stop`): only what a goal's check starts after that is
 * background work, and each further step of the same turn. Typed over a running turn, that
 * turn runs on as well, as the words may reach the model inside it.
 */
async function noteTyped($: EngineInterface, turnId: string | undefined, text: string, command: string | undefined, wait: boolean): Promise<void> {
  // a prompt asked to wait its turn never enters the running one: only the turn it starts is the person's
  if (turnId !== undefined && turnId === mainTurn && !wait) await update($, personTurn, () => turnId)
  if (command !== undefined) typedAhead = [...typedAhead, `<command-name>/${command}</command-name>`].slice(-TYPED_KEPT)
  else if (turnId !== undefined) typedAhead = [...typedAhead, text.trim()].slice(-TYPED_KEPT)
  else isPersonNext = true
}

// Whether the main-loop turn starting now is the person's: what they typed, not a "continue".
function takeTyped(text: string): boolean {
  const isTyped = isPersonNext || typedAhead.some(t => t !== '' && text.includes(t))
  isPersonNext = false
  if (isTyped) typedAhead = []
  return isTyped
}

// A hold that cuts the running turn, unless the turn is the person's and the hold one it runs
// on through: the last check's, as each comes right after it.
async function isCutHere($: EngineInterface, status: SpareSession['status'] | null): Promise<boolean> {
  if (!isHeld(status)) return false
  const own = await read($, personTurn)
  return !(own !== null && own === mainTurn && isTypedThrough)
}

// The goal keeps Claude working until it is met; /goal starts that work now. Queued, as a
// command cannot run another while it answers.
function setGoal($: EngineInterface, goal: string): void {
  void $.session.id().then(sid =>
    $.clock.after(0, () =>
      void (async () => {
        // turned off, or another goal took over, since this was queued: leave it
        if (!(await isStillFor($, sid, s => s.goal === goal))) return
        await $.command.run({ command: 'goal', args: goal })
      })().catch(error => {
        $.ui.log(`spare-quota: /goal could not be set: ${error instanceof Error ? error.message : String(error)}`)
      }),
    ),
  )
}

// Clears the goal `off` leaves behind, queued as `setGoal` is (a command cannot run another while
// it answers). Only in the conversation that asked, and only while it is still out of a run.
function clearGoal($: EngineInterface): void {
  void $.session.id().then(sid =>
    $.clock.after(0, () =>
      void (async () => {
        // another conversation now, or a new goal took over (one start a moment later set it)
        if ((await $.session.id()) !== sid || (await read($, session))?.goal !== undefined) return
        await $.command.run({ command: 'goal', args: 'clear' })
      })().catch(error => {
        $.ui.log(`spare-quota: /goal could not be cleared: ${error instanceof Error ? error.message : String(error)}. /goal clear clears it.`)
      }),
    ),
  )
}

// Cuts the main loop's running turn short; resuming submits "continue".
async function cut($: EngineInterface, turnId: string | undefined): Promise<void> {
  const s = await read($, session)
  if (s && !s.wasCut) await setSession($, { ...s, wasCut: true })
  if (!turnId) return
  try {
    await $.turn.abort({ turnId })
  } catch {
    // the turn had already ended
  }
}

async function runCommand($: EngineInterface, settings: Settings, args: string): Promise<{ text: string; context?: string[] }> {
  const [first = '', ...rest] = args.trim().split('\n')
  const [, verb = '', after = ''] = /^(\S*)\s*(.*)$/.exec(first.trim()) ?? []
  const word = verb.toLowerCase()
  await restoreOptIn($)
  if (!['', 'start', 'status', 'off', 'resume', 'queue'].includes(word)) return { text: `Unknown: /${COMMAND} ${verb}. ${USAGE}` }
  // the queue needs no figures: goals can be queued before a run starts, or by an older build
  if (word === 'queue') return { text: await queueCommand($, [after, ...rest].join('\n')) }
  const sid = await $.session.id()
  const ctx = await contextOf($)
  const s = await read($, session)
  // an outdated build starts and resumes nothing; off still works (it writes nothing shared)
  if (ctx.isOutdated && word !== 'off' && word !== 'status' && word !== '') return { text: OUTDATED_LINE }

  if (word === 'status' || word === '') {
    if (ctx.isOutdated) return { text: OUTDATED_LINE }
    const lines = statusLines(ctx.a, ctx.run, ctx.now)
    if (isRenewing(s)) lines.unshift(renewalLine(s!, ctx.now) + (s!.goal ? ` Goal: ${s!.goal}` : ''))
    else if (s?.status === 'pending') lines.unshift(s.limit !== undefined ? `Spare run on: your limit of ${s.limit}% is checked against the first reply's usage figures.` : 'Spare run on: its cap is set from the first reply\'s usage figures.')
    else if (s && ctx.run) lines.unshift(runLine(ctx.run, statusOf(s), ctx.now, settings.renew) + (s.goal ? ` Goal: ${s.goal}` : ''))
    else lines.unshift(`This session is not in a spare run. /${COMMAND} start [goal] starts one.`)
    const queued = (await read($, goals)).length
    if (queued > 0) lines.push(`Queued goals: ${queued} (/${COMMAND} queue lists them).`)
    if (!s && ctx.a.lead && !ctx.a.hasSpare) lines.push(limitHint(`/${COMMAND}`))
    return { text: lines.join('\n') }
  }

  if (word === 'off') {
    if (!s) return { text: 'This session is not in a spare run.' }
    const run = await leave($, ctx, sid)
    await setSession($, null)
    resumeTimer?.cancel()
    if (s.goal) clearGoal($)
    await drawView($, settings, { ...ctx, run }, null)
    const used = run ? ` Spare used this week: ${Math.round(run.spent[run.lead] ?? 0)}% of the weekly limit.` : ''
    return { text: `Spare run off for this session.${used}` }
  }

  if (word === 'resume' && s?.status !== 'ended') {
    if (!s) return { text: `This session is not in a spare run. /${COMMAND} start [goal] starts one.` }
    if (s.status === 'running') return { text: 'The spare run is already running.' }
    // evaluate picks the work up itself (a cut turn, or a held goal): never twice
    const status = await evaluateNow($, settings, 'command')
    if (status === 'running') return { text: 'Spare run resumed.' }
    const now = await contextOf($)
    const after = await read($, session)
    if (isRenewing(after)) return { text: renewalLine(after!, now.now) }
    return { text: after && now.run ? runLine(now.run, statusOf(after), now.now, settings.renew) : 'The spare run has ended.' }
  }

  // start, or join the run another session is working in (a resume after a run ended, or a
  // run nobody works in, starts anew); with no goal named or held, the first queued goal
  const parsed = word === 'start' ? parseStart(after, `/${COMMAND}`) : { goal: s?.goal ?? '' }
  if ('refuse' in parsed) return { text: `No spare run: ${parsed.refuse}` }
  // this session's replies carry no plan limits: nothing is spare, whatever another session runs,
  // so nothing is joined and no queued goal is taken
  if (ctx.isBlind) return { text: 'No spare run: this session\'s replies carry no plan limits (API-key use), so nothing is spare.' }
  const queued = await read($, goals)
  const named = parsed.goal
  const isFromQueue = word === 'start' && !named && !s?.goal && queued.length > 0
  const goal = isFromQueue ? queued[0]! : named
  const takeFromQueue = async () => {
    if (isFromQueue) await setGoals($, q => (q[0] === goal ? q.slice(1) : q))
  }
  const brief = rest.join('\n').trim()
  // a new goal counts only the goal_status rows after this point: an older goal's met row is not its own
  const goalSince = goal ? (await goalOutcome($)).rows : s?.goalSince
  const since = goalSince !== undefined ? { goalSince } : {}
  let run = ctx.run
  // a limit named on a start still waiting for its first figures stays through a plain start,
  // as a running session's does (see `openRun`)
  const limitAsked = parsed.limit ?? (s?.status === 'pending' && s.renewFrom === undefined ? s.limit : undefined)
  if ((!isLive(run, ctx.now) && !ctx.hasReading && !hasReplied) || ctx.isUnsure) {
    // no usage figures yet (a routine's fresh session): the first reply's set the cap
    await setSession($, { runId: '', goal: goal || s?.goal, status: 'pending', ...since, ...(limitAsked !== undefined ? { limit: limitAsked } : {}) })
    await takeFromQueue()
    await drawView($, settings, ctx, await read($, session))
    if (goal) setGoal($, goal)
    const what = limitAsked !== undefined ? `It runs toward your limit of ${limitAsked}%, checked against the first reply's usage figures.` : "Its cap is set from the first reply's usage figures."
    const text = `Spare run on. ${what}${goal ? ` Goal: ${goal}` : ''}`
    return brief ? { text, context: [brief] } : { text }
  }
  const opened = openRun(ctx.a, run, ctx.now, settings, `run-${ctx.now}`, { limit: limitAsked, ownRunId: s?.runId, command: `/${COMMAND}` })
  if ('refuse' in opened) return { text: `No spare run: ${opened.refuse}${ctx.a.lead && limitAsked === undefined ? ` ${limitHint(`/${COMMAND}`)}` : ''}` }
  const wasLive = isLive(run, ctx.now)
  run = opened.run
  if (!opened.isJoined) await storeSet($, accountKey('run', ctx.account), run)
  const joined = opened.isJoined
  const next: SpareSession = { runId: run.id, goal: goal || s?.goal, status: 'running', account: ctx.account, ...since, ...(run.limit !== undefined ? { limit: run.limit } : {}) }
  await setSession($, next)
  await takeFromQueue()
  const status = await evaluateNow($, settings, 'command')
  const after2 = (await read($, session)) ?? next
  const fresh = await contextOf($)
  const line = fresh.run ? runLine(fresh.run, statusOf(after2), fresh.now, settings.renew) : runLine(run, { state: 'running' }, ctx.now, settings.renew)
  if (goal && status !== null) setGoal($, goal)
  const warned = run.limit !== undefined ? ` ${limitLine(run, ctx.a, ctx.now, limitAsked)}${!joined && wasLive ? ' Other sessions in the spare run follow this limit too.' : ''}` : ''
  const text = `${joined ? 'Joined the spare run' : 'Spare run on'}. ${line}${goal ? ` Goal: ${goal}` : ''}${warned}`
  return brief ? { text, context: [brief] } : { text }
}

// `/spare-quota queue`: lists, appends to, clears or removes from this session's queue.
async function queueCommand($: EngineInterface, args: string): Promise<string> {
  const edit = editQueue(await read($, goals), args, `/${COMMAND}`)
  await setGoals($, () => edit.queue)
  if (!edit.isAdded) return edit.text
  return `${edit.text} ${queuedWhen((await read($, session))?.goal !== undefined, `/${COMMAND}`)}`
}

export const register: Register = (on, options) => {
  const settings: Settings = {
    showHint: options.showHint !== false,
    spread: options.spread !== false,
    stopAt: stopAtOf(options.stopAt),
    renew: options.renewWeekly !== false,
  }

  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: COMMAND,
      description: 'Let background work use only the spare part of your weekly limit',
      argumentHint: 'start [up to <n>%:] [goal] | status | off | resume | queue [goal | clear | remove <n>]',
    })
    await restoreOptIn($)
    await pruneOptIns($, await $.clock.now())
    const s = await read($, session)
    if ((s?.status === 'paused' || s?.status === 'waiting') && s.until) scheduleResume($, settings, s.until, await $.clock.now())
    $.clock.every(REFRESH_MS, () => void tick($, settings))
    await tick($, settings)
    return next(e)
  })

  on('command.run', { command: COMMAND }, async ($, e) => enqueue(() => runCommand($, settings, e.args)))

  // A held session takes no new prompt, but a pace pause takes one the person typed: only
  // background work waits for the pace. Slash commands pass (/spare-quota off). A goal's
  // continuation raises no prompt, as it is a further step of the same turn: see `turn.step`.
  on('prompt.submit', async ($, e, next) => {
    await restoreOptIn($)
    if (!(await read($, session))) return next(e)
    const isTyped = PERSON_ORIGINS.includes(e.origin.kind)
    // noted before `next`, which resolves with the turn already started
    const pass = async () => {
      if (isTyped) await noteTyped($, e.turnId, e.text, e.command?.name, e.wait === true)
      const result = await next(e)
      if (result.drop !== undefined) isPersonNext = false
      return result
    }
    if (e.command) return pass()
    const status = await evaluate($, settings, 'prompt')
    if (!isHeld(status)) return pass()
    const ctx = await contextOf($)
    if (ctx.isOutdated) return { drop: OUTDATED_LINE }
    const s = await read($, session)
    if (s?.status === 'pending' && ctx.a.short) {
      // a pending session whose account is not known yet, held by its own 5 hour window
      return { drop: `Spare run on hold: the 5 hour window is at ${Math.round(ctx.a.short.percentUsed)}%, so new prompts wait until it resets ${when(ctx.a.short.resetsAt, ctx.now)}. /${COMMAND} off turns the spare run off.` }
    }
    if (!s || !ctx.run) return next(e)
    if (isTyped && letsTypedThrough(s, ctx.run, ctx.a, ctx.now)) {
      // past the weekly cap or a limit, said once: the line above the prompt says it too
      const key = `${s.runId}:${Math.round(s.cap ?? 0)}`
      if (s.reason === 'cap' && notedHold !== key) {
        notedHold = key
        $.ui.log(typedThroughLine(ctx.run, s.cap ?? ctx.run.caps[ctx.run.lead] ?? 0))
      }
      return pass()
    }
    if (isTyped && isAtStopLine(ctx.run, ctx.a)) return { drop: stopLineLine(ctx.run, `/${COMMAND} off`) }
    if (isRenewing(s)) return { drop: `${renewalLine(s, ctx.now)} New prompts wait too. /${COMMAND} off turns the spare run off.` }
    return { drop: refuseLine(ctx.run, statusOf(s), ctx.now, `/${COMMAND} off`, settings.renew) }
  }).catch(($, e, next) => next(e)) // a fault of this plugin's never holds a prompt back

  on('turn.start', async ($, e, next) => {
    const result = await next(e)
    if (e.agentId !== undefined) return result
    mainTurn = e.turnId
    isTurnActive = true
    const isPerson = takeTyped(e.text)
    await update($, personTurn, () => (isPerson ? e.turnId : null))
    await restoreOptIn($)
    if (!(await read($, session))) return result
    const status = await evaluate($, settings, 'turn')
    if (await isCutHere($, status)) await cut($, e.turnId)
    return result
  })

  // every model request of an opted-in session, its subagents' too: past the cap or the
  // ceiling, the main loop's turn is cut short at this step
  on('turn.step', async function* ($, e, next) {
    // a turn running across a reload is found here: the module's own variables start over
    if (e.agentId === undefined) {
      mainTurn = e.turnId
      isTurnActive = true
    }
    if (e.index > 0) {
      hasReplied = true
      isReplyNew = true
      isReplySinceCheck = true
    }
    if (await read($, session)) {
      const status = await evaluate($, settings, 'turn')
      if (await isCutHere($, status)) await cut($, mainTurn)
    }
    return yield* next(e)
  })

  on('turn.complete', async ($, e, next) => {
    const result = await next(e)
    // only a reply brings new figures: a turn aborted or failed before one came in has none
    // (and figures that changed anyway still count: see `readLimits`)
    if (e.reason === 'answer' || e.reason === 'refusal') {
      if (e.reason === 'answer') hasReplied = true
      isReplyNew = true
      isReplySinceCheck = true
    }
    if (e.agentId === undefined && e.turnId === mainTurn) mainTurn = undefined
    if (e.agentId === undefined) {
      isTurnActive = false
      await update($, personTurn, () => null)
    }
    if (e.agentId === undefined && (await read($, session))) {
      await enqueue(async () => {
        const wasPending = (await read($, session))?.status === 'pending'
        await afterTurn($, settings, e.reason)
        // Completion and goal cleanup share the queue with timers and commands.
        if (await read($, session)) await evaluateNow($, settings, 'turn-end', false)
        // the reply that set a pending session's cap may have met its goal too: judged once more
        const now = (await read($, session))?.status
        if (wasPending && (now === 'running' || now === 'paused')) await afterTurn($, settings, e.reason)
        if (shouldResumeAfterTurn) {
          shouldResumeAfterTurn = false
          if ((await read($, session))?.status === 'running') submitResume($)
        }
      })
      return result
    }
    void tick($, settings)
    return result
  })

  // the goal's own check is a Stop hook; this one notes where the transcript is, and that the
  // model's reply has ended, so what a Stop hook starts from here is no longer the person's
  on('classic.Stop', async ($, e, next) => {
    transcriptPath = e.transcript_path
    await update($, personTurn, () => null)
    return next(e)
  }).catch(($, e, next) => next(e))

  // The full line above the prompt, drawn alongside any band beneath this one. A band
  // above that does not pass the drawing on hides it, so the footer label below says it too.
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const below = await next(e)
    if (e.props.hasSurvey) return below
    const line = await read($, view)
    if (!line) return below
    const { Box, Text } = $.ui.resolve(e)
    // amber draws the eye without the alarm red carries (a limit reached); green while a run runs
    const color = line.tone === 'running' ? GREEN : AMBER
    // its own bordered box with a gap under it, so it reads apart from the band beneath
    return (
      <Box flexDirection="column">
        <Box borderStyle="round" borderColor={color} paddingX={1} marginBottom={1}>
          <Text color={color} wrap="truncate-end">
            {line.text}
          </Text>
        </Box>
        {below}
      </Box>
    )
  })

  // A short label in the footer beside the session's modes, on every surface that has one
  on('ui.render', { component: 'SessionMode' }, async ($, e, next) => {
    const line = await read($, view)
    if (!line) return next(e)
    return next({ ...e, props: { ...e.props, modes: [...e.props.modes, line.chip] } })
  })
}

// The band's figures between turns: a session not opted in only redraws its hint.
async function tick($: EngineInterface, settings: Settings): Promise<void> {
  try {
    await restoreOptIn($)
    if (await read($, session)) {
      await evaluate($, settings, 'timer')
      return
    }
    const ctx = await contextOf($)
    await drawView($, settings, ctx, null)
  } catch (error) {
    $.ui.log(`spare-quota: ${error instanceof Error ? error.message : String(error)}`, { to: 'debug' })
  }
}

// After a main-loop turn of an opted-in session with a goal: a goal that is no longer
// set was met (or given up). Met, with goals queued: the next one becomes the goal under the
// same run. Otherwise the run ends for this session with what it used. The transcript file
// may lag the turn's end by a moment, so a goal still active is read once more shortly after.
async function afterTurn($: EngineInterface, settings: Settings, reason: string, isRecheck = false): Promise<void> {
  const s = await read($, session)
  // a goal can be met in a turn the person typed during a pause
  if (!s?.goal || (s.status !== 'running' && s.status !== 'paused') || reason === 'aborted') return
  const { outcome: read0, rows } = await goalOutcome($)
  // a goal handed over from the queue counts only its own rows: the met one before it is done
  const outcome = s.goalSince !== undefined && rows <= s.goalSince && read0 !== 'unknown' ? 'active' : read0
  if (outcome === 'active' && !isRecheck) $.clock.after(3000, () => void enqueue(() => afterTurn($, settings, reason, true)))
  if (outcome === 'active' || outcome === 'unknown') return
  const [next, ...more] = await read($, goals)
  if (outcome === 'met' && next !== undefined) {
    await update($, goals, () => more)
    await setSession($, { ...s, goal: next, goalSince: rows })
    $.ui.log(handoffLine(next, more.length))
    setGoal($, next)
    return
  }
  const sid = await $.session.id()
  const ctx = await contextOf($)
  const run = await leave($, ctx, sid)
  await setSession($, null)
  await drawView($, settings, { ...ctx, run }, null)
  if (!run) return
  const n = more.length + 1
  const left = next !== undefined ? ` ${n} ${n === 1 ? 'goal stays' : 'goals stay'} queued: /${COMMAND} start runs the next.` : ''
  $.ui.log((outcome === 'met' ? doneLine(run) : `The goal could not be met. The spare run ended after ${shareUsed(run)}% of its ${budgetName(run)}.`) + left)
}

// Where the session's goal stands, as the engine itself reads it back on resume: the
// newest goal_status row of the transcript. Neither met nor given up: still active.
// `rows`: how many goal_status rows the transcript holds. Read with grep, as a long
// session's transcript is past what one $.fs.read takes.
async function goalOutcome($: EngineInterface): Promise<{ outcome: 'active' | 'met' | 'failed' | 'unknown'; rows: number }> {
  try {
    const path = transcriptPath ?? (await guessTranscript($))
    if (!path) return { outcome: 'unknown', rows: 0 }
    const { exitCode, stdout } = await $.process.run(['grep', '-F', '"goal_status"', path], { timeoutMs: 10_000 })
    if (exitCode !== 0) return { outcome: 'unknown', rows: 0 }
    const rows = stdout
      .trim()
      .split('\n')
      .map(line => JSON.parse(line) as { type?: string; attachment?: { type?: string; met?: boolean; failed?: boolean } })
      .filter(row => row.type === 'attachment' && row.attachment?.type === 'goal_status')
    const last = rows.at(-1)?.attachment
    if (!last) return { outcome: 'unknown', rows: 0 }
    return { outcome: last.failed ? 'failed' : last.met ? 'met' : 'active', rows: rows.length }
  } catch {
    return { outcome: 'unknown', rows: 0 }
  }
}

// ~/.claude/projects/<the session's folder, each other character a dash>/<session id>.jsonl
async function guessTranscript($: EngineInterface): Promise<string | undefined> {
  const home = await $.env.get('HOME')
  const config = (await $.env.get('CLAUDE_CONFIG_DIR')) ?? (home ? `${home}/.claude` : undefined)
  if (!config) return undefined
  const path = `${config}/projects/${(await $.session.root()).replace(/[^A-Za-z0-9]/g, '-')}/${await $.session.id()}.jsonl`
  return (await $.fs.exists(path)) ? path : undefined
}
