import { randomUUID } from 'node:crypto'
import type {
  ChatAttachmentInput,
  ChatQueuedMessage,
  ChatQueuedMessagePayload,
} from '../../shared/chat'
import type { StructuredAgentMentionDraft } from '../../shared/chat-agent-mentions'

const MAX_QUEUED_PER_CONVERSATION = 200

interface StoredEntry extends ChatQueuedMessagePayload {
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
      ...(input.clientId ? { clientId: input.clientId } : {}),
    }
    entries.push(entry)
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

  shift(conversationId: string): ChatQueuedMessagePayload | null {
    const entries = this.queues.get(conversationId)
    if (!entries || entries.length === 0) return null
    const head = entries.shift()!
    if (entries.length === 0) this.queues.delete(conversationId)
    return {
      id: head.id,
      text: head.text,
      attachments: head.attachments,
      agentMentions: head.agentMentions,
      createdAt: head.createdAt,
    }
  }

  unshift(conversationId: string, item: ChatQueuedMessagePayload): void {
    const entries = this.queues.get(conversationId) ?? []
    entries.unshift({ ...item })
    this.queues.set(conversationId, entries)
  }

  clear(conversationId: string): boolean {
    return this.queues.delete(conversationId)
  }

  resetAll(): void {
    this.queues.clear()
  }
}
