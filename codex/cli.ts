import { homedir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { fileURLToPath } from 'node:url'

import { STOP_AT_DEFAULT, STOP_AT_MAX, STOP_AT_MIN } from '../core/index.ts'
import type { RunSettings } from '../core/index.ts'
import { onCommand, onHook, saveStopAt } from './adapter.ts'
import type { Command, HookInput, HookOutput, World } from './adapter.ts'
import { findLog, idsOf, newestReading } from './logs.ts'
import { FileStorage, withLock } from './store.ts'

// spare-quota codex start [up to <n>%:] [goal] | status | off | resume | queue [goal | clear | remove <n>]
//   [--session <id>] [--no-spread] [--no-renew]
// spare-quota codex hook <UserPromptSubmit|PreToolUse|Stop>   (stdin: the hook's JSON)
// spare-quota codex install [--stop-at N]   (asks for the stop line in a terminal and saves it
//   in spare-quota's own store; prints the ~/.codex/hooks.json entries, writing nothing there)

const USAGE = 'Usage: spare-quota codex start [up to <n>%:] [goal] | status | off | resume | queue [goal | clear | remove <n>] | install [--stop-at N] | hook <event>'

const HOOK_EVENTS = ['UserPromptSubmit', 'PreToolUse', 'Stop'] as const

function codexHome(): string {
  return process.env.CODEX_HOME || join(homedir(), '.codex')
}

function storePath(): string {
  return process.env.SPARE_QUOTA_STORE || join(homedir(), '.spare-quota', 'codex.json')
}

function storage(): FileStorage {
  return new FileStorage(storePath())
}

function world(ownPath?: string): World {
  const sessions = join(codexHome(), 'sessions')
  const now = Date.now()
  return { storage: storage(), now, newest: () => newestReading(sessions, now), ownPath }
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer)
  return Buffer.concat(chunks).toString('utf8')
}

// A hook never fails Codex: anything unexpected prints the empty answer and exits 0, so
// nothing is blocked. Stop needs JSON on stdout; the others take none.
async function hook(event: string): Promise<void> {
  let out: HookOutput
  try {
    const input = JSON.parse(await readStdin()) as HookInput
    // the store is busy past the wait: judge nothing this time rather than race another writer
    const locked = await withLock(storePath(), () => onHook(event, input, world(input.transcript_path)))
    out = locked.isHeld ? locked.value : undefined
  } catch {
    out = undefined
  }
  if (out) process.stdout.write(JSON.stringify(out) + '\n')
  else if (event === 'Stop') process.stdout.write('{}\n')
}

/** A path as one word for the shell Codex runs hook commands with: quoted when it holds anything but safe characters. */
function shellQuote(path: string): string {
  return /^[A-Za-z0-9_\/.,:@%+=-]+$/.test(path) ? path : `'${path.replace(/'/g, `'\\''`)}'`
}

function installText(): string {
  const cli = fileURLToPath(new URL('./spare-quota', import.meta.url))
  const entry = (event: string, matcher?: string) => ({
    ...(matcher ? { matcher } : {}),
    hooks: [{ type: 'command', command: `${shellQuote(cli)} codex hook ${event}`, timeout: 10 }],
  })
  const json = {
    hooks: {
      UserPromptSubmit: [entry('UserPromptSubmit')],
      PreToolUse: [entry('PreToolUse', '.*')],
      Stop: [entry('Stop')],
    },
  }
  return [
    `Add these entries to ${join(codexHome(), 'hooks.json')} (merge them with any hooks already there):`,
    '',
    JSON.stringify(json, null, 2),
    '',
    'Codex runs a new or changed hook only after you trust it: run /hooks in Codex and trust the three spare-quota entries.',
  ].join('\n')
}

/** A stop line as typed: a number from 90 to 100, else undefined. */
function stopAtFrom(text: string | undefined): number | undefined {
  const n = text === undefined || text.trim() === '' ? NaN : Number(text)
  return Number.isFinite(n) && n >= STOP_AT_MIN && n <= STOP_AT_MAX ? n : undefined
}

// Asks for the stop line in a terminal; elsewhere it comes from --stop-at, or stays as saved.
async function askStopAt(saved: number): Promise<number> {
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  try {
    for (;;) {
      const answer = await rl.question(
        `Stop line: the most of your weekly limit background work may use in the last 5 hours before the reset (${STOP_AT_MIN} to ${STOP_AT_MAX}, Enter for ${saved}): `,
      )
      if (answer.trim() === '') return saved
      const n = stopAtFrom(answer)
      if (n !== undefined) return n
      process.stdout.write(`A number from ${STOP_AT_MIN} to ${STOP_AT_MAX}, please.\n`)
    }
  } finally {
    rl.close()
  }
}

async function install(rest: string[]): Promise<number> {
  const at = rest.indexOf('--stop-at')
  const given = at >= 0 ? stopAtFrom(rest[at + 1]) : undefined
  if (at >= 0 && given === undefined) {
    process.stdout.write(`--stop-at takes a number from ${STOP_AT_MIN} to ${STOP_AT_MAX}.\n`)
    return 1
  }
  const saved = (((await storage().get('settings')) as RunSettings | undefined)?.stopAt) ?? STOP_AT_DEFAULT
  const stopAt = given ?? (process.stdin.isTTY && process.stdout.isTTY ? await askStopAt(saved) : saved)
  const locked = await withLock(storePath(), () => saveStopAt(storage(), stopAt))
  if (!locked.isHeld) {
    process.stdout.write('spare-quota is busy: another session is updating it. Try again in a moment.\n')
    return 1
  }
  const paid = stopAt >= STOP_AT_MAX ? ' A step can run slightly past the line: if paid extra usage is on, that overshoot is paid for.' : ''
  process.stdout.write(`Stop line: ${stopAt}%, saved in ${storePath()}. Runs started from now on use it.${paid}\n\n${installText()}\n`)
  return 0
}

async function main(argv: string[]): Promise<number> {
  const [tool, action, ...rest] = argv
  if (tool !== 'codex' || !action) {
    process.stdout.write(USAGE + '\n')
    return tool === undefined || tool === '--help' ? 0 : 1
  }
  if (action === 'hook') {
    const event = rest[0] ?? ''
    if ((HOOK_EVENTS as readonly string[]).includes(event)) await hook(event)
    return 0
  }
  if (action === 'install') return install(rest)
  if (!['start', 'off', 'status', 'resume', 'queue'].includes(action)) {
    process.stdout.write(`Unknown command: ${action}\n${USAGE}\n`)
    return 1
  }
  let named: string | undefined
  let spread: boolean | undefined
  let renew: boolean | undefined
  const words: string[] = []
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === '--session') named = rest[++i]
    else if (rest[i] === '--no-spread') spread = false
    else if (rest[i] === '--spread') spread = true
    else if (rest[i] === '--no-renew') renew = false
    else words.push(rest[i]!)
  }
  // --session names another session: the ids of the session this runs in stay out of it,
  // and only the ids that session's own log gives are added
  const ambient = [process.env.CODEX_THREAD_ID, process.env.CODEX_SESSION_ID].filter((x): x is string => !!x)
  const session = named ?? ambient[0]
  const ids = named ? [named] : [...new Set(ambient)]
  const log = session ? findLog(join(codexHome(), 'sessions'), session, Date.now()) : undefined
  const w = world(log)
  if (log) ids.push(...idsOf(log).filter(id => !ids.includes(id)))
  // run by Codex in this session's own turn: its thread id, and no --session naming one from outside
  const inTurn = !named && !!process.env.CODEX_THREAD_ID
  const cmd: Command = { action: action as Command['action'], goal: words.join(' ').trim() || undefined, spread, renew, inTurn }
  const locked = await withLock(storePath(), () => onCommand(cmd, session, ids, w))
  if (!locked.isHeld) {
    process.stdout.write('spare-quota is busy: another session is updating it. Try again in a moment.\n')
    return 1
  }
  process.stdout.write(locked.value + '\n')
  return 0
}

// A store that can't be written: most often Codex ran the command in its sandbox, which
// writes only in the workspace, and ~/.spare-quota is outside it.
function errorText(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  const code = (error as { code?: unknown } | null)?.code
  if (code !== 'EPERM' && code !== 'EACCES' && code !== 'EROFS') return `spare-quota: ${message}`
  return `spare-quota can't write its store (${message}). If Codex ran this in its sandbox, let it run the command outside the sandbox, or run it in a terminal with --session <id>.`
}

main(process.argv.slice(2)).then(
  code => process.exit(code),
  error => {
    process.stderr.write(`${errorText(error)}\n`)
    process.exit(1)
  },
)
