import type { ChatMessage, MessagePart } from './chat'

export type SteeringTimelineEntry =
  | { kind: 'message'; message: ChatMessage }
  | {
      kind: 'assistant-slice'
      message: ChatMessage
      parts: MessagePart[]
      /** Index in `message.parts` of `parts[0]`. Keeps part keys and IDs stable across splits. */
      partOffset: number
      sliceIndex: number
      /** True on the first rendered slice of this assistant message. */
      isFirst: boolean
      /** True on the final slice of this assistant message (after all consumed steers). */
      isTail: boolean
    }

export function hasVisibleAssistantPart(parts: readonly MessagePart[]): boolean {
  return parts.some((part) => {
    if (part.type === 'text') return Boolean(part.checkpoint || part.text)
    if (part.type === 'reasoning') return Boolean(part.text.trim())
    return true
  })
}

function isConsumedSteerFor(
  message: ChatMessage,
  assistantIds: ReadonlySet<string>
): message is ChatMessage & {
  steering: { status: 'consumed'; assistantMessageId: string; afterPartId: string | null }
} {
  return (
    message.role === 'user' &&
    message.steering?.status === 'consumed' &&
    typeof message.steering.assistantMessageId === 'string' &&
    message.steering.assistantMessageId.length > 0 &&
    (message.steering.afterPartId === null || typeof message.steering.afterPartId === 'string') &&
    assistantIds.has(message.steering.assistantMessageId)
  )
}

/**
 * Interleaves consumed mid-turn steering instructions into the assistant message that read them, right after
 * `afterPartId`. Queued and failed instructions stay at their raw transcript position; consumed instructions whose
 * owner assistant is absent from this window also stay in place so pagination never drops a user message.
 */
export function interleaveConsumedSteering(messages: readonly ChatMessage[]): SteeringTimelineEntry[] {
  const assistantIds = new Set<string>()
  for (const message of messages) {
    if (message.role === 'assistant') assistantIds.add(message.id)
  }

  const consumedByAssistant = new Map<string, ChatMessage[]>()
  const interleavedUserIds = new Set<string>()
  for (const message of messages) {
    if (!isConsumedSteerFor(message, assistantIds)) continue
    let list = consumedByAssistant.get(message.steering.assistantMessageId)
    if (!list) {
      list = []
      consumedByAssistant.set(message.steering.assistantMessageId, list)
    }
    list.push(message)
    interleavedUserIds.add(message.id)
  }

  if (interleavedUserIds.size === 0) {
    return messages.map((message) => ({ kind: 'message', message }))
  }

  const out: SteeringTimelineEntry[] = []
  for (const message of messages) {
    if (interleavedUserIds.has(message.id)) continue
    const steers = message.role === 'assistant' ? consumedByAssistant.get(message.id) : undefined
    if (!steers || steers.length === 0) {
      out.push({ kind: 'message', message })
      continue
    }

    const cuts: Array<{ cutIndex: number; steer: ChatMessage }> = []
    let minCut = 0
    for (const steer of steers) {
      const afterPartId = steer.steering?.afterPartId
      let rawCut: number
      if (afterPartId === null) {
        rawCut = 0
      } else if (typeof afterPartId === 'string') {
        const idx = message.parts.findIndex((part) => part.id === afterPartId)
        rawCut = idx >= 0 ? idx + 1 : message.parts.length
      } else {
        rawCut = message.parts.length
      }
      const cutIndex = Math.max(minCut, Math.min(rawCut, message.parts.length))
      minCut = cutIndex
      cuts.push({ cutIndex, steer })
    }

    let cursor = 0
    let sliceIndex = 0
    let emittedFirst = false
    for (const { cutIndex, steer } of cuts) {
      const sliceParts = message.parts.slice(cursor, cutIndex)
      if (sliceParts.length > 0 && hasVisibleAssistantPart(sliceParts)) {
        out.push({
          kind: 'assistant-slice',
          message,
          parts: sliceParts,
          partOffset: cursor,
          sliceIndex: sliceIndex++,
          isFirst: !emittedFirst,
          isTail: false,
        })
        emittedFirst = true
      }
      out.push({ kind: 'message', message: steer })
      cursor = cutIndex
    }

    out.push({
      kind: 'assistant-slice',
      message,
      parts: message.parts.slice(cursor),
      partOffset: cursor,
      sliceIndex: sliceIndex++,
      isFirst: !emittedFirst,
      isTail: true,
    })
  }

  return out
}

/**
 * Resolves the part index in `assistantParts` immediately after a consumed steering anchor (`0` when `afterPartId`
 * is `null`, `idx + 1` when found, or `null` when the anchored part is no longer present).
 */
export function resolveSteeringCutIndex(
  assistantParts: readonly MessagePart[],
  afterPartId: string | null | undefined
): number | null {
  if (afterPartId === null) return 0
  if (typeof afterPartId !== 'string') return null
  const idx = assistantParts.findIndex((part) => part.id === afterPartId)
  return idx >= 0 ? idx + 1 : null
}

/**
 * Flattens consumed steering interleaving back into chronological `ChatMessage` entries for model/transcript
 * serialization. Error/finish metadata stays only on the tail slice.
 */
export function flattenConsumedSteeringMessages<T extends ChatMessage>(messages: readonly T[]): T[] {
  const entries = interleaveConsumedSteering(messages)
  const out: T[] = []
  for (const entry of entries) {
    if (entry.kind === 'message') {
      out.push(entry.message as T)
      continue
    }
    if (entry.parts.length === 0 && !entry.isTail) continue
    if (entry.isTail) {
      if (entry.parts.length === 0 && !entry.message.error) continue
      out.push({ ...(entry.message as T), parts: entry.parts })
    } else {
      const { error: _error, errorCode: _errorCode, finishReason: _finishReason, ...base } = entry.message as T
      out.push({ ...(base as T), parts: entry.parts })
    }
  }
  return out
}
