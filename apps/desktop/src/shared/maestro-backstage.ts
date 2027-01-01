import { applyChatEvent, type ChatMessage, type ChatStreamEvent, type MessagePart } from './chat'

/**
 * A Maestro conversation has two spaces. The conversation is between the person and the orchestrator; backstage holds
 * the turns its workers' returns woke: reviews, fixes and merges. One orchestrator writes in both with one context, so
 * the space only decides where a message shows.
 */
export const isBackstageMessage = (message: Pick<ChatMessage, 'space'>): boolean => message.space === 'backstage'

/**
 * A message the orchestrator sent from backstage to the person. It shows in the conversation, and stays out of the
 * model's context, which already holds the backstage turn that wrote it.
 */
export const isPersonNote = (message: Pick<ChatMessage, 'executionScope'>): boolean =>
  message.executionScope?.kind === 'person-note'

/** A stretch of backstage between two messages of the conversation, as its summary line tells it. */
export interface ChatBackstageRun {
  /** The conversation message it follows; null before the first one. */
  afterMessageId: string | null
  firstMessageId: string
  firstSeq: number
  lastSeq: number
  /** Worker returns handled; a batch counts each one. */
  returns: number
  /** Tasks found merged by the end of its turns. */
  merged: number
}

/**
 * The summary lines of a page: each stretch under the last message the person sees before it. Stretches with only
 * hidden messages between them read as one.
 */
export function foldBackstageRuns(
  messages: readonly Pick<ChatMessage, 'id' | 'internal'>[],
  runs: readonly ChatBackstageRun[]
): Map<string | null, ChatBackstageRun> {
  const folded = new Map<string | null, ChatBackstageRun>()
  if (!runs.length) return folded
  const byAnchor = new Map(runs.map((run) => [run.afterMessageId, run]))
  const add = (anchor: string | null, run: ChatBackstageRun | undefined) => {
    if (!run) return
    const current = folded.get(anchor)
    folded.set(
      anchor,
      current
        ? {
            ...current,
            lastSeq: run.lastSeq,
            returns: current.returns + run.returns,
            merged: current.merged + run.merged,
          }
        : { ...run, afterMessageId: anchor }
    )
  }
  let visible: string | null = null
  add(null, byAnchor.get(null))
  for (const message of messages) {
    if (!message.internal) visible = message.id
    add(visible, byAnchor.get(message.id))
  }
  return folded
}

/** The stretches on screen after the newest page was read again: older ones stay, and the page tells its own. */
export function refreshBackstageRuns(
  shown: readonly ChatBackstageRun[],
  page: { earliestSeq: number | null; backstageRuns?: readonly ChatBackstageRun[] }
): ChatBackstageRun[] {
  const from = page.earliestSeq ?? Number.NEGATIVE_INFINITY
  return [...shown.filter((run) => run.firstSeq < from), ...(page.backstageRuns ?? [])]
}

const TAIL_EVENTS = new Set<ChatStreamEvent['kind']>([
  'context-usage',
  'compaction',
  'compaction-progress',
  'finish',
  'aborted',
  'error',
])

/** Of a backstage answer, what the context meter reads: no text, no tools. */
export function backstageTailOf(message: ChatMessage): ChatMessage {
  return { ...message, parts: message.parts.filter((part) => part.type === 'compaction') }
}

/**
 * Both spaces fill one context, so the meter of the conversation must read the newest answer of either. This follows
 * the newest backstage one through the stream, without its content.
 */
export function followBackstageTail(
  tail: ChatMessage | null,
  event: ChatStreamEvent,
  conversationId: string
): ChatMessage | null {
  if (event.kind === 'message-start')
    return event.space === 'backstage' ? { ...applyChatEvent([], event)[0]!, conversationId } : tail
  if (!tail || !TAIL_EVENTS.has(event.kind) || !('messageId' in event) || event.messageId !== tail.id) return tail
  return applyChatEvent([tail], event)[0]!
}

/** The conversation with that answer in its place by time, for reading the context and nothing else. */
export function withBackstageTail(messages: readonly ChatMessage[], tail: ChatMessage | null): readonly ChatMessage[] {
  if (!tail) return messages
  const after = messages.findIndex((message) => message.createdAt > tail.createdAt)
  return after < 0 ? [...messages, tail] : [...messages.slice(0, after), tail, ...messages.slice(after)]
}

/** What the orchestrator said last in a turn: the text after its last tool call, or all of it when there is none. */
export function finalTurnText(parts: readonly MessagePart[]): string {
  const text = (from: number) =>
    parts
      .slice(from)
      .flatMap((part) => (part.type === 'text' && part.text.trim() ? [part.text.trim()] : []))
      .join('\n\n')
  let lastTool = -1
  parts.forEach((part, index) => {
    if (part.type === 'tool') lastTool = index
  })
  return text(lastTool + 1) || text(0)
}

export interface BackstageTurnFacts {
  outcome: 'success' | 'error' | 'cancelled'
  /** The orchestrator already sent the person a message in this turn. */
  toldPerson: boolean
  openDecisions: number
  /** Answers of the person that still wait for a turn. */
  answersOnTheWay: number
  /** Worker returns waiting, held by a paused queue or not. */
  returnsWaiting: number
  /** Workers whose result is still to come. */
  workersActive: number
}

/**
 * What a backstage turn owes the conversation when it ends, whatever the model chose to tell. A failure always shows.
 * When nothing is left that could wake the orchestrator again, silence would look like work going on, so its last
 * words go to the person.
 */
export function backstageTurnDelivery(facts: BackstageTurnFacts): 'nothing' | 'error' | 'final-text' {
  if (facts.outcome === 'error') return 'error'
  // The person stopped it: they know.
  if (facts.outcome === 'cancelled') return 'nothing'
  const stalled =
    !facts.toldPerson &&
    facts.openDecisions === 0 &&
    facts.answersOnTheWay === 0 &&
    facts.returnsWaiting === 0 &&
    facts.workersActive === 0
  return stalled ? 'final-text' : 'nothing'
}
