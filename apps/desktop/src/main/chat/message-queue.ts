import { randomUUID } from 'node:crypto'
import type { ChatAttachmentInput, ChatQueuedMessage, ChatQueuedMessagePayload } from '../../shared/chat'
import type { StructuredAgentMentionDraft } from '../../shared/chat-agent-mentions'

const MAX_QUEUED_PER_CONVERSATION = 200

interface StoredEntry extends ChatQueuedMessagePayload {
  /** Host only. Renderer-supplied queue ids must never become persisted message ids. */
  voice?: boolean
  clientId?: string
}

function summarize(entry: StoredEntry): ChatQueuedMessage {
  return {
    id: entry.id,
    text: entry.text,
    attachments: entry.attachments.map((attachment) => ({
      name: attachment.name,
      kind: attachment.kind,
      mediaType: attachment.mediaType,
    })),
    agentMentions: entry.agentMentions,
    createdAt: entry.createdAt,
  }
}

/**
 * Host-owned message queue per conversation, shared across desktop windows and paired phones.
 * Entries stay ordered in memory and drain automatically as each turn or compaction completes;
 * stopping or clearing a conversation discards its pending queue.
 */
export class ChatMessageQueue {
  private readonly queues = new Map<string, StoredEntry[]>()

  constructor(private readonly onVoiceRemoved?: (id: string, reason: 'cancelled' | 'failed') => void) {}

  hasVoice(conversationId: string): boolean {
    return this.queues.get(conversationId)?.some((item) => item.voice) ?? false
  }

  failVoice(conversationId: string): void {
    const entries = this.queues.get(conversationId)
    if (!entries) return
    const remaining = entries.filter((entry) => !entry.voice)
    if (remaining.length) this.queues.set(conversationId, remaining)
    else this.queues.delete(conversationId)
    for (const entry of entries) if (entry.voice) this.onVoiceRemoved?.(entry.id, 'failed')
  }

  list(conversationId: string): ChatQueuedMessage[] {
    const entries = this.queues.get(conversationId)
    return entries ? entries.map(summarize) : []
  }

  has(conversationId: string): boolean {
    return (this.queues.get(conversationId)?.length ?? 0) > 0
  }

  enqueue(
    conversationId: string,
    input: {
      voice?: boolean
      first?: boolean
      id?: string
      text: string
      attachments?: ChatAttachmentInput[]
      agentMentions?: StructuredAgentMentionDraft[]
      clientId?: string
    }
  ): { ok: true; entry: ChatQueuedMessage; duplicate: boolean } | { ok: false; error: 'empty' | 'queue-full' } {
    const attachments = input.attachments ?? []
    const agentMentions = input.agentMentions ?? []
    if (!input.text.trim() && attachments.length === 0) return { ok: false, error: 'empty' }
    let entries = this.queues.get(conversationId)
    if (entries) {
      if (input.clientId) {
        const existing = entries.find((item) => item.clientId === input.clientId)
        if (existing) return { ok: true, entry: summarize(existing), duplicate: true }
      }
      if (input.id) {
        const existing = entries.find((item) => item.id === input.id)
        if (existing) return { ok: true, entry: summarize(existing), duplicate: true }
      }
      if (entries.length >= MAX_QUEUED_PER_CONVERSATION) return { ok: false, error: 'queue-full' }
    } else {
      entries = []
      this.queues.set(conversationId, entries)
    }
    const entry: StoredEntry = {
      id: input.id?.trim() ? input.id : randomUUID(),
      text: input.text,
      attachments: [...attachments],
      agentMentions: [...agentMentions],
      createdAt: Date.now(),
      ...(input.voice ? { voice: true } : {}),
      ...(input.clientId ? { clientId: input.clientId } : {}),
    }
    if (input.first) entries.unshift(entry)
    else entries.push(entry)
    return { ok: true, entry: summarize(entry), duplicate: false }
  }

  edit(
    conversationId: string,
    itemId: string,
    text: string
  ): { ok: true; entry: ChatQueuedMessage } | { ok: false; error: 'not-found' | 'empty' } {
    const entries = this.queues.get(conversationId)
    const entry = entries?.find((item) => item.id === itemId)
    if (!entry) return { ok: false, error: 'not-found' }
    if (!text.trim() && entry.attachments.length === 0) return { ok: false, error: 'empty' }
    if (entry.text !== text) {
      entry.text = text
      entry.agentMentions = []
    }
    return { ok: true, entry: summarize(entry) }
  }

  move(
    conversationId: string,
    itemId: string,
    direction: 'up' | 'down'
  ): { ok: true; moved: boolean } | { ok: false; error: 'not-found' } {
    const entries = this.queues.get(conversationId)
    if (!entries) return { ok: false, error: 'not-found' }
    const index = entries.findIndex((item) => item.id === itemId)
    if (index < 0) return { ok: false, error: 'not-found' }
    const target = index + (direction === 'up' ? -1 : 1)
    if (target < 0 || target >= entries.length) return { ok: true, moved: false }
    ;[entries[index], entries[target]] = [entries[target], entries[index]]
    return { ok: true, moved: true }
  }

  remove(
    conversationId: string,
    itemId: string
  ): { ok: true; item: ChatQueuedMessagePayload } | { ok: false; error: 'not-found' } {
    const entries = this.queues.get(conversationId)
    if (!entries) return { ok: false, error: 'not-found' }
    const index = entries.findIndex((item) => item.id === itemId)
    if (index < 0) return { ok: false, error: 'not-found' }
    const [removed] = entries.splice(index, 1)
    if (entries.length === 0) this.queues.delete(conversationId)
    if (removed.voice) this.onVoiceRemoved?.(removed.id, 'cancelled')
    return {
      ok: true,
      item: {
        id: removed.id,
        text: removed.text,
        attachments: removed.attachments,
        agentMentions: removed.agentMentions,
        createdAt: removed.createdAt,
      },
    }
  }

  shift(conversationId: string): StoredEntry | null {
    const entries = this.queues.get(conversationId)
    if (!entries || entries.length === 0) return null
    const head = entries.shift()!
    if (entries.length === 0) this.queues.delete(conversationId)
    return head
  }

  unshift(conversationId: string, item: StoredEntry): void {
    const entries = this.queues.get(conversationId) ?? []
    entries.unshift({ ...item })
    this.queues.set(conversationId, entries)
  }

  clear(conversationId: string): boolean {
    const entries = this.queues.get(conversationId)
    if (!entries) return false
    this.queues.delete(conversationId)
    for (const entry of entries) if (entry.voice) this.onVoiceRemoved?.(entry.id, 'cancelled')
    return true
  }

  resetAll(): void {
    for (const id of [...this.queues.keys()]) this.clear(id)
  }
}
