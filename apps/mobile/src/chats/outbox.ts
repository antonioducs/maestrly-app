import { MobileBridgeError } from '@maestrly/bot-fleet-protocol'
import { z } from 'zod'
import type { OutboxAttachment } from '../fleet/attachments'
import { MissingFileError } from '../fleet/outbox'

export type ChatOutboxErrorKey =
  | 'invalid'
  | 'chatGone'
  | 'noModel'
  | 'blockedByHook'
  | 'botLocked'
  | 'missingFile'
  | 'generic'

/** A message written on the phone for a chat that the host has not admitted yet. Its id is the host's send key. */
export type ChatOutboxEntry = {
  id: string
  serverId: string
  conversationId: string
  text: string
  attachments: OutboxAttachment[]
  createdAt: string
  state: 'waiting' | 'sending' | 'failed'
  error: ChatOutboxErrorKey | null
  attempts: number
}

export const chatOutboxEntriesSchema = z.array(
  z.object({
    id: z.string().min(1),
    serverId: z.string(),
    conversationId: z.string(),
    text: z.string(),
    attachments: z.array(
      z.object({
        name: z.string(),
        kind: z.enum(['image', 'pdf', 'text']),
        mediaType: z.string(),
        uri: z.string(),
        byteSize: z.number(),
      })
    ),
    createdAt: z.string(),
    state: z.enum(['waiting', 'sending', 'failed']),
    error: z
      .enum(['invalid', 'chatGone', 'noModel', 'blockedByHook', 'botLocked', 'missingFile', 'generic'])
      .nullable(),
    attempts: z.number(),
  })
)

/**
 * One message per chat at a time, its oldest waiting one, and none to a chat whose turn is running: the host takes a
 * message when the chat is free, as the desktop's queue does.
 */
export function nextChatsToSend(
  entries: ChatOutboxEntry[],
  serverId: string,
  busy: (conversationId: string) => boolean
): ChatOutboxEntry[] {
  const mine = entries.filter((entry) => entry.serverId === serverId)
  const sending = new Set(mine.filter((entry) => entry.state === 'sending').map((entry) => entry.conversationId))
  const next = new Map<string, ChatOutboxEntry>()
  for (const entry of [...mine].sort((a, b) => a.createdAt.localeCompare(b.createdAt))) {
    if (entry.state === 'failed') {
      // A message that failed holds back the later ones of its chat, which would otherwise arrive out of order.
      sending.add(entry.conversationId)
      continue
    }
    if (entry.state !== 'waiting' || sending.has(entry.conversationId) || next.has(entry.conversationId)) continue
    if (busy(entry.conversationId)) continue
    next.set(entry.conversationId, entry)
  }
  return [...next.values()]
}

/** Edits a waiting or failed outbox entry's text in place, keeping its attachments and queue position. */
export function editChatOutboxEntry(entries: ChatOutboxEntry[], id: string, text: string): ChatOutboxEntry[] {
  return entries.map((entry) => {
    if (entry.id !== id || entry.state === 'sending') return entry
    if (!text.trim() && entry.attachments.length === 0) return entry
    return { ...entry, text }
  })
}

/**
 * Moves a waiting outbox entry one place up or down within its conversation, updating timestamps so both list order
 * and `nextChatsToSend` preserve the new order across restarts.
 */
export function moveChatOutboxEntry(
  entries: ChatOutboxEntry[],
  id: string,
  direction: 'up' | 'down'
): ChatOutboxEntry[] {
  const target = entries.find((entry) => entry.id === id)
  if (target?.state !== 'waiting') return entries
  const siblings = entries
    .filter(
      (entry) =>
        entry.serverId === target.serverId &&
        entry.conversationId === target.conversationId &&
        entry.state === 'waiting'
    )
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
  const pos = siblings.findIndex((entry) => entry.id === id)
  const swapPos = pos + (direction === 'up' ? -1 : 1)
  if (pos < 0 || swapPos < 0 || swapPos >= siblings.length) return entries
  const times = siblings
    .map((entry) => Date.parse(entry.createdAt))
    .map((ms) => (Number.isFinite(ms) ? ms : Date.now()))
    .sort((a, b) => a - b)
  for (let i = 1; i < times.length; i++) {
    if (times[i] <= times[i - 1]) times[i] = times[i - 1] + 1
  }
  const reordered = [...siblings]
  ;[reordered[pos], reordered[swapPos]] = [reordered[swapPos], reordered[pos]]
  const updatedById = new Map<string, ChatOutboxEntry>(
    reordered.map((entry, index) => [entry.id, { ...entry, createdAt: new Date(times[index]).toISOString() }])
  )
  const slotIds = new Set(siblings.map((entry) => entry.id))
  let cursor = 0
  return entries.map((entry) => {
    if (!slotIds.has(entry.id)) return entry
    const next = updatedById.get(reordered[cursor++].id)!
    return next
  })
}

const failed = (entry: ChatOutboxEntry, error: ChatOutboxErrorKey): ChatOutboxEntry => ({
  ...entry,
  state: 'failed',
  error,
})

/**
 * What a message becomes after a failed send: back in line when the connection dropped or the chat was busy, or not
 * sent with a reason. `busy` and the connection never count as attempts.
 */
export function afterChatSendFailure(entry: ChatOutboxEntry, error: unknown): ChatOutboxEntry {
  if (error instanceof MissingFileError) return failed(entry, 'missingFile')
  if (!(error instanceof MobileBridgeError)) return failed(entry, 'generic')
  if (error.retryable || error.code === 'busy') return { ...entry, state: 'waiting', error: null }
  if (error.code === 'invalid' || error.code === 'invalid-attachment' || error.code === 'empty')
    return failed(entry, 'invalid')
  if (error.code === 'not-found' || error.code === 'invalid-conversation') return failed(entry, 'chatGone')
  if (error.code === 'no-provider' || error.code === 'no-model') return failed(entry, 'noModel')
  // A plugin hook on the server refused the message: sending it again would be refused too.
  if (error.code === 'blocked-by-hook') return failed(entry, 'blockedByHook')
  // The bot that started the chat holds it: the person releases it before sending again.
  if (error.code === 'bot-locked') return failed(entry, 'botLocked')
  return failed(entry, 'generic')
}
