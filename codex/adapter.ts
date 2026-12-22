import type { Limit, Run, RunSettings, SessionState, Storage } from '../core/index.ts'
import {
  account,
  advance,
  assess,
  budgetName,
  doneLine,
  editQueue,
  handoffLine,
  isHeld,
  dropExpired,
  isLive,
  isAtStopLine,
  isCurrent,
  isRenewing,
  letsTypedThrough,
  limitHint,
  limitLine,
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
  stopLineLine,
  trackPace,
  typedThroughLine,
} from '../core/index.ts'
import type { LogCursor, LogFacts, Reading } from './logs.ts'
import { idsOf, mergeReadings, readLogFrom } from './logs.ts'

// The Codex adapter, the same core and rules as the Claude Code one: UserPromptSubmit and
// PreToolUse refuse past the cap or the ceiling, Stop keeps a goal going while spare
// remains. Codex has no goal check of its own, so the goal's continuation asks Codex to
// end its reply with GOAL_MARK once the condition is met.

export const GOAL_MARK = 'SPARE GOAL MET'

/** The reply reports its goal met: its own last line is the marker, alone (as the continuation asks). */
export function reportsGoalMet(said: string): boolean {
  const lines = said.split('\n').map(line => line.trim()).filter(line => line !== '')
  return lines.at(-1) === GOAL_MARK
}
/** a goal that never reports itself met still ends: at most this many continuations */
export const MAX_CONTINUES = 100
export const COMMAND = 'spare-quota codex'
export const OFF = `${COMMAND} off`
export const START = `${COMMAND} start`
/** A hook cannot start a Codex turn, so a held session's messages say how to go on. */
export const GO_ON = 'Codex starts no turn by itself: send "continue" once the spare run can go on.'

export type CodexSession = {
  /** every id the session goes by: the hook's session_id, its log's ids */
  keys: string[]
  state: SessionState
  continues: number
  /** false: started with --no-renew, so the run ends for this session at the weekly reset */
  renew?: boolean
  /** the turn running now is one the person typed: a hold of background work lets it finish, and Stop clears this */
  isPersonTurn?: boolean
  /** the cap hold a typed prompt last went past, so that is said once */
  notedHold?: string
}

export type World = {
  storage: Storage
  now: number
  /** the newest reading across Codex's recent session logs */
  newest: () => Reading | undefined
  /** this session's log, read from where the last hook left it (a cursor in the store) */
  ownPath?: string
  /** what this session's own log holds */
  own?: LogFacts
}

type Sessions = Record<string, CodexSession>

async function sessionsOf(storage: Storage): Promise<Sessions> {
  const s = (await storage.get('sessions')) as Sessions | undefined
  return s && typeof s === 'object' ? s : {}
}

/** The opted-in record for any of these ids, by its store key. */
export async function findSession(storage: Storage, ids: string[]): Promise<[string, CodexSession] | undefined> {
  const all = await sessionsOf(storage)
  for (const [key, rec] of Object.entries(all)) if (rec.keys.some(k => ids.includes(k))) return [key, rec]
  return undefined
}

async function saveSession(storage: Storage, key: string, rec: CodexSession | null): Promise<void> {
  const all = await sessionsOf(storage)
  if (rec) all[key] = rec
  else delete all[key]
  await storage.set('sessions', all)
}

// Each session's goal queue, by the session's store key: kept apart from the opt-in, so goals
// can be queued before a run starts, and kept when the session is turned off.
async function queueOf(storage: Storage, key: string): Promise<string[]> {
  const all = (await storage.get('queues')) as Record<string, string[]> | undefined
  return Array.isArray(all?.[key]) ? all[key] : []
}

async function saveQueue(storage: Storage, key: string, queue: string[]): Promise<void> {
  const all = { ...((await storage.get('queues')) as Record<string, string[]> | undefined) }
  if (queue.length > 0) all[key] = queue
  else delete all[key]
  await storage.set('queues', all)
}

async function settingsOf(storage: Storage): Promise<RunSettings> {
  return ((await storage.get('settings')) as RunSettings | undefined) ?? { spread: true }
}

/** Saves the stop line `install` asked for; the runs that start from then on use it. */
export async function saveStopAt(storage: Storage, stopAt: number): Promise<void> {
  await storage.set('settings', { ...(await settingsOf(storage)), stopAt })
}

type Saved = Reading

// a cursor per session log; the logs of the last days are enough to keep
const CURSORS_KEPT = 64

/** The world with this session's log read up to now, from where the last read left it. */
async function withOwn(w: World): Promise<World> {
  if (w.own || !w.ownPath) return w
  const cursors = ((await w.storage.get('cursors')) as Record<string, LogCursor> | undefined) ?? {}
  // read without a fitting cursor, the log must still show each limit the run caps
  const run = (await w.storage.get('run')) as Run | undefined
  const { facts, cursor } = readLogFrom(w.ownPath, cursors[w.ownPath], undefined, Object.keys(run?.caps ?? {}))
  if (cursor) {
    delete cursors[w.ownPath]
    const kept = Object.entries({ ...cursors, [w.ownPath]: cursor }).slice(-CURSORS_KEPT)
    await w.storage.set('cursors', Object.fromEntries(kept))
  }
  return { ...w, own: facts }
}

// the run, and what it used on the pace windows it belongs to (see `noteRunUse`)
async function putRun(w: World, run: Run): Promise<void> {
  await w.storage.set('run', run)
  await noteRunUse(w.storage, run.spent, run.resets, run.dropAt)
}

// Each limit as its newest reading has it, across this session's log, the other sessions'
// logs and what the store keeps (a store from before per-limit times reads as one time).
async function limitsOf(w: World): Promise<{ limits: Limit[]; hasReading: boolean }> {
  // this session's newest usage event carries no limits: cached figures do not stand for it
  if (w.own?.hasNoLimits || w.own?.isUnreadable) return { limits: [], hasReading: false }
  const saved = (await w.storage.get('limits')) as Saved | undefined
  // on a timestamp tie this session's own reading wins: it is listed last
  const read = mergeReadings([saved, w.newest(), w.own?.reading])
  if (!read) return { limits: [], hasReading: false }
  const merged = { ...read, limits: dropExpired(read.limits, w.now) }
  if (JSON.stringify(merged) !== JSON.stringify(saved)) await w.storage.set('limits', merged)
  // figures only of weeks that have reset are history: no reading stands for now
  return { limits: merged.limits, hasReading: isCurrent(merged.limits, w.now) }
}

async function contextOf(w: World) {
  const { limits, hasReading } = await limitsOf(w)
  const run = (await w.storage.get('run')) as Run | undefined
  const pace = await trackPace(w.storage, limits, w.now, skipOf(run, w.now))
  return { a: assess(limits, w.now, pace), run, hasReading }
}

/**
 * Moves an opted-in session on and stores the result. `isBusy`: the session is mid-turn
 * (a prompt starting one, a tool call, a goal's continuation), so what rises meanwhile is
 * the run's. A null `rec` back: the opt-in was dropped (no limit resets: stay quiet).
 */
async function evaluate(w: World, key: string, rec: CodexSession, stored: RunSettings, isBusy: boolean, isStart = false, hasNewReply = false) {
  const ctx = await contextOf(w)
  const settings = { ...stored, renew: rec.renew !== false }
  const out = advance(
    { s: rec.state, run: ctx.run, a: ctx.a, now: w.now, sessionId: key, settings, hasReading: ctx.hasReading, hasReplied: w.own?.hasReplied ?? false, hasNewReply, isBusy, isStart, command: COMMAND },
    `run-${w.now}`,
  )
  if (out.isRunChanged && out.run) await putRun(w, out.run)
  const next = out.s ? { ...rec, state: out.s } : null
  await saveSession(w.storage, key, next)
  return { rec: next, run: out.run, notes: out.notes, a: ctx.a }
}

export type HookInput = {
  hook_event_name?: string
  session_id?: string
  transcript_path?: string
  prompt?: string
  tool_name?: string
  stop_hook_active?: boolean
  last_assistant_message?: string
}

/** What a hook prints on stdout (JSON), or nothing. */
export type HookOutput = Record<string, unknown> | undefined

function lineOf(run: Run | undefined, rec: CodexSession, now: number): string {
  if (isRenewing(rec.state)) return renewalLine(rec.state, now)
  if (rec.state.status === 'pending' || !run) return 'Spare run: its cap is set from the first reply with usage figures.'
  return runLine(run, statusOf(rec.state), now, rec.renew !== false)
}

/** The goal's continuation: Codex goes on with it as the next prompt. */
const continuation = (goal: string) =>
  `Keep working toward the spare run goal: ${goal}. When the goal is fully met, end your reply with the line "${GOAL_MARK}".`

/** One Codex hook event for an opted-in session; undefined (no output) for any other. */
export async function onHook(event: string, input: HookInput, world: World): Promise<HookOutput> {
  // a session that never opted in is matched by its ids alone, from the hook and the log's
  // first line: its log is not read, and nothing of it is kept in the store
  const preIds = [input.session_id, ...(world.own?.ids ?? (world.ownPath ? idsOf(world.ownPath) : []))].filter((x): x is string => !!x)
  if (!(await findSession(world.storage, preIds))) return undefined
  const w = await withOwn(world)
  const ids = [...new Set([...preIds, ...(w.own?.ids ?? [])])]
  const found = await findSession(w.storage, ids)
  if (!found) return undefined
  const [key, stored] = found
  // the newest usage event has figures this cannot read, or none at all: older figures no
  // longer stand, so judge nothing and block nothing (a pending opt-in still learns there
  // is no spare, and drops)
  const isBlind = w.own?.isUnreadable || (w.own?.hasNoLimits && stored.state.status !== 'pending')
  if (isBlind) return event === 'Stop' ? {} : undefined
  const settings = await settingsOf(w.storage)
  // a run renewing at the weekly reset goes on too: the next reply brings the new week's figures
  const goesOn = (s: SessionState) => s.status === 'running' || (s.status === 'pending' && s.renewFrom !== undefined)
  // anything but the goal's own continuation is the person's: Codex sends no other prompt by itself
  const isTyped = event === 'UserPromptSubmit' && (stored.state.goal === undefined || input.prompt !== continuation(stored.state.goal))
  // at work for the run: mid-turn on background work. A turn the person typed is theirs, its
  // tool calls included; its Stop settles it as theirs, and a continuation from there is the run's.
  const isBusy =
    event === 'Stop'
      ? stored.state.goal !== undefined && goesOn(stored.state)
      : event === 'UserPromptSubmit'
        ? !isTyped
        : !stored.isPersonTurn
  // a tool call or a Stop follows a reply from the model; a prompt does not
  const evaluated = await evaluate(w, key, stored, settings, isBusy, false, event !== 'UserPromptSubmit')
  const { run, notes } = evaluated
  const message = notes.length > 0 ? notes.join(' ') : undefined
  if (!evaluated.rec) {
    // the opt-in was dropped (no limit resets): say so once, block nothing
    if (event === 'Stop') return message ? { systemMessage: message } : {}
    return event === 'UserPromptSubmit' && message ? { systemMessage: message } : undefined
  }
  // a Stop ends the person's turn: what the goal's continuation does from here is background work
  const rec: CodexSession = event === 'Stop' && evaluated.rec.isPersonTurn ? { ...evaluated.rec, isPersonTurn: false } : evaluated.rec
  if (rec !== evaluated.rec) await saveSession(w.storage, key, rec)
  const held = isHeld(rec.state.status)

  if (event === 'UserPromptSubmit') {
    if (!isTyped && rec.isPersonTurn) await saveSession(w.storage, key, { ...rec, isPersonTurn: false })
    if (isTyped && (!held || letsTypedThrough(rec.state, run, evaluated.a, w.now))) {
      // past the weekly cap or a limit, said once
      const hold = held && run && rec.state.reason === 'cap' ? `${rec.state.runId}:${Math.round(rec.state.cap ?? 0)}` : undefined
      const said = hold !== undefined && rec.notedHold !== hold ? typedThroughLine(run!, rec.state.cap ?? run!.caps[run!.lead] ?? 0) : undefined
      await saveSession(w.storage, key, { ...rec, isPersonTurn: true, ...(said ? { notedHold: hold } : {}) })
      const lines = [message, said].filter(Boolean).join(' ')
      return lines ? { systemMessage: lines } : undefined
    }
    if (isTyped && held && run && isAtStopLine(run, evaluated.a)) return { decision: 'block', reason: stopLineLine(run, OFF) }
    // an ended run won't go on: only off lets the session work again
    const goOn = rec.state.status === 'ended' ? '' : ` ${GO_ON}`
    if (held && run && !isRenewing(rec.state)) return { decision: 'block', reason: `${refuseLine(run, statusOf(rec.state), w.now, OFF, rec.renew !== false)}${goOn}` }
    if (held) return { decision: 'block', reason: `${lineOf(run, rec, w.now)} New prompts wait until then. ${OFF} turns the spare run off. ${GO_ON}` }
    return message ? { systemMessage: message } : undefined
  }

  if (event === 'PreToolUse') {
    if (!held || (rec.isPersonTurn && letsTypedThrough(rec.state, run, evaluated.a, w.now))) return undefined
    if (!rec.state.wasCut) await saveSession(w.storage, key, { ...rec, state: { ...rec.state, wasCut: true } })
    const reason = run ? refuseLine(run, statusOf(rec.state), w.now, OFF) : `${OFF} turns the spare run off.`
    return {
      hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: `Spare run: ${reason} Stop here and say why.` },
    }
  }

  if (event === 'Stop') {
    const goal = rec.state.goal
    const isMet = goal !== undefined && reportsGoalMet(input.last_assistant_message ?? '')
    // every continuation counts, a renewal's included
    const isSpent = goal !== undefined && goesOn(rec.state) && rec.continues >= MAX_CONTINUES
    // judged after this reply's use was counted and before any hold: a reply that both
    // completes the goal and reaches a limit completes it (the run's cap stays for others)
    const queued = await queueOf(w.storage, key)
    // an ended run goes on for no goal (only off lets the session work again): the queue stays
    if (isMet && rec.state.status !== 'ended') {
      // the next queued goal takes over, under the same run and cap
      const [next, ...more] = queued
      if (next !== undefined) {
        await saveQueue(w.storage, key, more)
        const handed: CodexSession = { ...rec, state: { ...rec.state, goal: next }, continues: 1 }
        await saveSession(w.storage, key, handed)
        const line = handoffLine(next, more.length)
        if (held || !goesOn(rec.state)) return { systemMessage: `${line} It starts when the spare run goes on: ${lineOf(run, rec, w.now)} ${GO_ON}` }
        return { decision: 'block', reason: continuation(next), systemMessage: line }
      }
    }
    if (isMet || isSpent) {
      // the goal is met (or never will report itself met): the run ends for this session
      const after = run ? account(run, (await contextOf(w)).a, key, false, w.now) : undefined
      if (after) await putRun(w, after)
      await saveSession(w.storage, key, null)
      const line = after
        ? isMet
          ? doneLine(after)
          : `The goal did not report itself met after ${MAX_CONTINUES} continuations, so the spare run ended after ${shareUsed(after)}% of its ${budgetName(after)}.`
        : 'Goal done.'
      const left = queued.length > 0 ? ` ${queued.length} ${queued.length === 1 ? 'goal stays' : 'goals stay'} queued: ${START} runs the next.` : ''
      return { systemMessage: `${line}${left}` }
    }
    // newly held: say why, and how to go on (a hook cannot start the next turn)
    if (held && !isHeld(stored.state.status)) {
      return { systemMessage: [message ?? lineOf(run, rec, w.now), rec.state.status === 'ended' ? '' : GO_ON].filter(Boolean).join(' ') }
    }
    if (held) return message ? { systemMessage: message } : {}
    if (!goal || !goesOn(rec.state)) return message ? { systemMessage: message } : {}
    await saveSession(w.storage, key, { ...rec, continues: rec.continues + 1 })
    return { decision: 'block', reason: continuation(goal), ...(message ? { systemMessage: message } : {}) }
  }
  return undefined
}

export type Command = {
  action: 'start' | 'off' | 'status' | 'resume' | 'queue'
  /** start: the goal; queue: what follows `queue` */
  goal?: string
  spread?: boolean
  /** start: false with --no-renew */
  renew?: boolean
  /**
   * run by Codex inside the session's own turn (its thread id, not --session). Before the
   * session opts in, Codex sends no prompt of its own, so that turn is one the person typed
   */
  inTurn?: boolean
}

/** The CLI's commands for one Codex session (`key` and the ids it goes by). */
export async function onCommand(cmd: Command, key: string | undefined, ids: string[], world: World): Promise<string> {
  const w = await withOwn(world)
  const found = ids.length > 0 ? await findSession(w.storage, ids) : undefined
  // the queue needs no figures: goals can be queued before a run starts
  if (cmd.action === 'queue') {
    if (!key) return 'Run this inside a Codex session (it reads CODEX_THREAD_ID), or pass --session <id>.'
    const qkey = found?.[0] ?? key
    const edit = editQueue(await queueOf(w.storage, qkey), cmd.goal ?? '', COMMAND)
    await saveQueue(w.storage, qkey, edit.queue)
    return edit.isAdded ? `${edit.text} ${queuedWhen(found?.[1].state.goal !== undefined, COMMAND)}` : edit.text
  }
  if ((w.own?.hasNoLimits || w.own?.isUnreadable) && cmd.action !== 'off') {
    return cmd.action === 'status'
      ? 'Usage figures are unavailable for this session, so there is no spare budget to assess.'
      : 'No spare run: usage figures are unavailable for this session.'
  }
  const ctx = await contextOf(w)

  if (cmd.action === 'status') {
    const lines = statusLines(ctx.a, ctx.run, w.now)
    if (found) lines.unshift(lineOf(ctx.run, found[1], w.now) + (found[1].state.goal ? ` Goal: ${found[1].state.goal}` : ''))
    else {
      lines.unshift(key ? 'This Codex session is not in a spare run.' : 'No Codex session named (run this inside one, or pass --session).')
      const hint = ctx.a.lead && !ctx.a.hasSpare ? limitHint(COMMAND) : spareHint(ctx.a, START)
      if (hint) lines.push(hint)
    }
    const queued = key ? (await queueOf(w.storage, found?.[0] ?? key)).length : 0
    if (queued > 0) lines.push(`Queued goals: ${queued} (${COMMAND} queue lists them).`)
    return lines.join('\n')
  }

  if (!key) return 'Run this inside a Codex session (it reads CODEX_THREAD_ID), or pass --session <id>.'

  if (cmd.action === 'off') {
    if (!found) return 'This Codex session is not in a spare run.'
    const after = ctx.run ? account(ctx.run, ctx.a, found[0], false, w.now) : undefined
    if (after) await putRun(w, after)
    await saveSession(w.storage, found[0], null)
    return `Spare run off for this session.${after ? ` Spare used this week: ${Math.round(after.spent[after.lead] ?? 0)}% of the weekly limit.` : ''}`
  }

  const stored = await settingsOf(w.storage)
  const settings: RunSettings = { ...stored, spread: cmd.spread ?? stored.spread ?? true }
  await w.storage.set('settings', settings)

  if (cmd.action === 'resume' && found && found[1].state.status !== 'ended') {
    const { rec, run, notes } = await evaluate(w, found[0], found[1], settings, false, true)
    if (!rec) return notes.join(' ') || 'This Codex session is not in a spare run.'
    const raised = notes.filter(n => n.startsWith('Spare run cap raised')).map(n => ` ${n}`).join('')
    if (rec.state.status === 'running') return `Spare run resumed. Say "continue" in the Codex session to pick the work up.${raised}`
    return `${lineOf(run, rec, w.now)}${raised}`
  }

  // start, or join the run another session is working in (a resume after an end, or a run
  // nobody works in, starts anew); with no goal named or held, the first queued goal
  const parsed = cmd.action === 'start' ? parseStart(cmd.goal ?? '', COMMAND) : { goal: '' }
  if ('refuse' in parsed) return `No spare run: ${parsed.refuse}`
  const queue = await queueOf(w.storage, found?.[0] ?? key)
  const held = cmd.action === 'resume' ? found?.[1].state.goal : parsed.goal || found?.[1].state.goal
  const isFromQueue = held === undefined && cmd.action === 'start' && queue.length > 0
  const goal = isFromQueue ? queue[0] : held
  const takeFromQueue = async () => {
    if (isFromQueue) await saveQueue(w.storage, found?.[0] ?? key, queue.slice(1))
  }
  const keys = [...new Set([key, ...ids])]
  const renew = cmd.action === 'start' && cmd.renew === false ? false : found?.[1].renew
  // a turn the person typed stays theirs through a start inside it: a goal changed mid-turn,
  // or the first start, which the person's own prompt asked for
  const turn = found?.[1].isPersonTurn
    ? { isPersonTurn: true, ...(found[1].notedHold ? { notedHold: found[1].notedHold } : {}) }
    : !found && cmd.inTurn && cmd.action === 'start'
      ? { isPersonTurn: true }
      : {}
  const extra = { ...(renew === false ? { renew } : {}), ...turn }
  // a limit named on a start still waiting for its first figures stays through a plain start,
  // as a running session's does (see `openRun`)
  const pending = found?.[1].state
  const limitAsked = parsed.limit ?? (pending?.status === 'pending' && pending.renewFrom === undefined ? pending.limit : undefined)
  if (!isLive(ctx.run, w.now) && !ctx.hasReading) {
    const limit = limitAsked !== undefined ? { limit: limitAsked } : {}
    await saveSession(w.storage, key, { keys, state: { runId: '', goal, status: 'pending', ...limit }, continues: 0, ...extra })
    await takeFromQueue()
    const what = limitAsked !== undefined ? `It runs toward your limit of ${limitAsked}%, checked against the first reply with usage figures.` : 'Its cap is set from the first reply with usage figures.'
    return `Spare run on. ${what}${goal ? ` Goal: ${goal}` : ''}`
  }
  const opened = openRun(ctx.a, ctx.run, w.now, settings, `run-${w.now}`, { limit: limitAsked, ownRunId: found?.[1].state.runId, command: COMMAND })
  if ('refuse' in opened) return `No spare run: ${opened.refuse}${ctx.a.lead && limitAsked === undefined ? ` ${limitHint(COMMAND)}` : ''}`
  const wasLive = isLive(ctx.run, w.now)
  const run = opened.run
  if (!opened.isJoined) await w.storage.set('run', run)
  const joined = opened.isJoined
  const rec: CodexSession = { keys, state: { runId: run.id, goal, status: 'running', ...(run.limit !== undefined ? { limit: run.limit } : {}) }, continues: 0, ...extra }
  await saveSession(w.storage, key, rec)
  await takeFromQueue()
  const checked = await evaluate(w, key, rec, settings, false, true)
  if (!checked.rec) return checked.notes.join(' ')
  const line = lineOf(checked.run, checked.rec, w.now)
  const raised = checked.notes.filter(n => n.startsWith('Spare run cap raised')).map(n => ` ${n}`).join('')
  const warned = run.limit !== undefined ? ` ${limitLine(run, ctx.a, w.now, limitAsked)}${!joined && wasLive ? ' Other sessions in the spare run follow this limit too.' : ''}` : ''
  return `${joined ? 'Joined the spare run' : 'Spare run on'}. ${line}${raised}${goal ? ` Goal: ${goal}` : ''}${warned}`
}
