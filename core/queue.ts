// A session's goal queue: when the current goal is met, the next one becomes the goal under
// the same run and cap, and the run ends for "goal met" only once the queue is empty. The
// adapters keep the queue; this is what its command does to it, and the lines it shows.

export type QueueEdit = {
  queue: string[]
  text: string
  /** a goal was appended (the adapter may add when it starts) */
  isAdded: boolean
}

/**
 * The queue command: nothing after it lists the goals, `clear` empties the queue, `remove <n>`
 * takes the nth goal out, and anything else is a goal to append. `command`: this tool's
 * command (`/spare-quota`, `spare-quota codex`), for the lines that name it.
 */
export function editQueue(queue: readonly string[], args: string, command: string): QueueEdit {
  const text = args.trim()
  const list = [...queue]
  if (text === '') {
    return {
      queue: list,
      text: list.length > 0 ? ['Queued goals:', ...list.map((g, i) => `${i + 1}. ${g}`)].join('\n') : `No goals queued. ${command} queue <goal> adds one.`,
      isAdded: false,
    }
  }
  if (text.toLowerCase() === 'clear') {
    return { queue: [], text: list.length > 0 ? `Queue cleared (${list.length} ${list.length === 1 ? 'goal' : 'goals'}).` : 'The queue was already empty.', isAdded: false }
  }
  const remove = /^remove\s+(\d+)$/i.exec(text)
  if (remove) {
    const n = Number(remove[1])
    if (n < 1 || n > list.length) {
      return { queue: list, text: `No goal ${n} to remove: ${list.length > 0 ? `the queue has ${list.length}` : 'the queue is empty'}.`, isAdded: false }
    }
    const [gone] = list.splice(n - 1, 1)
    return { queue: list, text: `Removed goal ${n}: ${gone}`, isAdded: false }
  }
  list.push(text)
  return { queue: list, text: `Queued as goal ${list.length}: ${text}`, isAdded: true }
}

/** When a goal just queued starts: after the current goal, or with the start command. */
export const queuedWhen = (hasGoal: boolean, command: string) =>
  hasGoal ? 'It starts once the current goal is met.' : `${command} start starts it.`

/** The current goal is met and the next queued one takes over. */
export const handoffLine = (next: string, more: number) =>
  `Goal met. Next queued goal: ${next}${more > 0 ? ` (${more} more queued)` : ''}.`
