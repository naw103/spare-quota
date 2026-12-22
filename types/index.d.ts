/** Where this session stands in the shared spare run, if it opted in. */
export type SpareSession = {
  /** the shared run this session follows */
  runId: string
  /** the /goal condition this session set, if any */
  goal?: string
  /**
   * pending: opted in before any usage reading (a routine's fresh session), the cap set
   * from the first reply, or renewing, from the new week's first); waiting: a renewal in a week
   * with under 10% unused; ended: no spare at opt-in, or the week reset with renewal off, and
   * prompts wait for /spare-quota off
   */
  status: 'pending' | 'running' | 'paused' | 'waiting' | 'ended'
  /** why it is paused, waiting or ended ('weekly' only from older versions; 'replaced': the run went on under terms this session did not start with) */
  reason?: 'five_hour' | 'share' | 'cap' | 'pace' | 'weekly' | 'expired' | 'replaced'
  /** the lead limit's effective cap at the last check (raised in the endgame) */
  cap?: number
  /** when a pause ends (the 5 hour window's reset, or the even pace's next step), or when a waiting renewal checks again */
  until?: number
  /** a pause cut a turn short, so resuming submits "continue" */
  wasCut?: boolean
  /** renewing for a new week: the reset the last run expired at */
  renewFrom?: number
  /** the limit the person set on `start`: the run's, or the one a pending opt-in will start with */
  limit?: number
  /** the transcript's goal_status rows before this goal (a new start, or one taken from the queue), which are not its own */
  goalSince?: number
  /** the account whose run this session follows, told apart by its weekly reset ('' the first one seen) */
  account?: string
  /** the weekly reset of the run this session last followed: with renewal off, the session ends there */
  weekEnds?: number
  /** a renewal waiting for a reply that carries the new week's figures: background work waits, typed prompts go through */
  noFigures?: boolean
  /** a renewal held by a stop still in force from before the reset (the 5 hour ceiling, or another weekly limit at the stop line): nothing runs, typed or not */
  heldBy?: { reason: 'five_hour' | 'stop'; kind: string; percent: number }
  /** a 5 hour window this session's own figures showed full while its account was not known yet: it holds until `resetsAt` (epoch ms) */
  shortHold?: { kind: string; percent: number; resetsAt: number }
}

/**
 * What the session shows: the full line above the prompt, and a short label in the footer
 * beside the session's modes (which no band can hide); null shows nothing.
 */
export type SpareView = { text: string; chip: string; tone: 'hint' | 'running' | 'paused' } | null

declare module 'claude-code' {
  interface PluginState {
    'spare-quota': {
      session: SpareSession | null
      view: SpareView
      /** the hint was shown as a transcript line this session */
      isHinted: boolean
      /** goals waiting their turn: when the goal is met, the next becomes the goal */
      queue: string[]
      /** this session's own replies have carried plan limits */
      hadLimits: boolean
      /** the main-loop turn a person's own typed prompt is running: a pace pause lets its reply finish */
      personTurn: string | null
    }
  }
}
