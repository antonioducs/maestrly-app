import type { ChatMessage } from '../../shared/chat'
import { CHAT_HISTORY_MAX_BYTES, CHAT_HISTORY_MAX_MESSAGES, CHAT_HISTORY_PAGE_SIZE } from '../../shared/memory-policy'

export { CHAT_HISTORY_MAX_BYTES, CHAT_HISTORY_MAX_MESSAGES, CHAT_HISTORY_PAGE_SIZE }

export interface HistoryWindowInput {
  messages: readonly ChatMessage[]
  incoming: readonly ChatMessage[]
  side: 'prepend' | 'replace'
  keepIds?: ReadonlySet<string>
}

export interface HistoryWindowResult {
  messages: ChatMessage[]
  trimmedFront: boolean
  trimmedBack: boolean
  estimatedBytes: number
}

const weightCache = new WeakMap<ChatMessage, number>()

function messageWeight(message: ChatMessage): number {
  const cached = weightCache.get(message)
  if (cached !== undefined) return cached
  let weight: number
  try {
    weight = JSON.stringify(message).length
  } catch {
    weight = 256
  }
  weightCache.set(message, weight)
  return weight
}

export function estimateHistoryWindowBytes(messages: readonly ChatMessage[]): number {
  return messages.reduce((sum, message) => sum + messageWeight(message), 0)
}

/**
 * `applyChatEvent` copies a new response's conversation from the first message it already holds; a response that
 * starts before any history arrived has none. Cards inside it use this id to act on the conversation.
 */
export function withConversationId(messages: ChatMessage[], conversationId: string): ChatMessage[] {
  if (messages.every(message => message.conversationId)) return messages
  return messages.map(message => (message.conversationId ? message : { ...message, conversationId }))
}

/**
 * A composer shows the message it sends under an id of its own before the host saves it under another. Edit and
 * resend name the message by id, so the shown message takes the saved id once the host reports it.
 */
export function adoptSavedMessageId(
  messages: ChatMessage[], provisionalId: string, savedId: string
): ChatMessage[] {
  if (provisionalId === savedId) return messages
  const index = messages.findIndex(message => message.id === provisionalId && message.role === 'user')
  if (index < 0) return messages
  // A history read may already hold the saved message: keep it once.
  if (messages.some(message => message.id === savedId)) return messages.filter((_, i) => i !== index)
  return messages.map((message, i) => (i === index ? { ...message, id: savedId } : message))
}

/** SQLite checkpoints can lag a live stream. Overlay only the current in-memory assistant snapshot. */
export function mergeLiveChatHistory(
  saved: readonly ChatMessage[], live: readonly ChatMessage[]
): ChatMessage[] {
  const byId = new Map(live.filter(message => message.role === 'assistant').map(message => [message.id, message]))
  const merged = saved.map(message => {
    const current = byId.get(message.id)
    byId.delete(message.id)
    return current ?? message
  })
  return [...merged, ...byId.values()]
}

/**
 * A view mounted after a response started never saw its first event, so its live buffer lacks that message and
 * every later event would fold into nothing. Adopt the copy on screen (read from history) for events to land on.
 */
export function seedLiveChatHistory(
  live: readonly ChatMessage[], shown: readonly ChatMessage[], messageId: string | undefined
): ChatMessage[] {
  if (!messageId || live.some(message => message.id === messageId)) return live.slice()
  const message = shown.find(candidate => candidate.id === messageId && candidate.role === 'assistant')
  return message ? [...live, message] : live.slice()
}

export function boundChatHistoryWindow(input: HistoryWindowInput): HistoryWindowResult {
  const keepIds = input.keepIds ?? new Set<string>()
  const merged = input.side === 'replace' ? [...input.incoming] : [...input.incoming, ...input.messages]
  const seen = new Set<string>()
  const unique: ChatMessage[] = []
  for (const message of merged) {
    if (seen.has(message.id)) continue
    seen.add(message.id)
    unique.push(message)
  }

  const start = 0
  let end = unique.length
  let bytes = estimateHistoryWindowBytes(unique)
  let trimmedFront = false
  let trimmedBack = false

  const canDrop = (index: number): boolean => !keepIds.has(unique[index]!.id)

  while (end - start > CHAT_HISTORY_MAX_MESSAGES || bytes > CHAT_HISTORY_MAX_BYTES) {
    if (input.side === 'prepend') {
      let drop = end - 1
      while (drop >= start && !canDrop(drop)) drop--
      if (drop < start) break
      bytes -= messageWeight(unique[drop]!)
      unique.splice(drop, 1)
      end = unique.length
      trimmedBack = true
      continue
    }
    let drop = start
    while (drop < end && !canDrop(drop)) drop++
    if (drop >= end) break
    bytes -= messageWeight(unique[drop]!)
    unique.splice(drop, 1)
    end = unique.length
    trimmedFront = true
  }

  return {
    messages: unique,
    trimmedFront,
    trimmedBack,
    estimatedBytes: bytes,
  }
}
