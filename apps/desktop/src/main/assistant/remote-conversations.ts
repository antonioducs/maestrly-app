/**
 * The assistant reads and messages conversations of the person's remote computers through the host's own handlers,
 * as this computer's main window does. What it reads there is data; what it sends is marked as coming from the
 * assistant, so the remote transcript keeps a trace.
 */
import { createHash } from 'node:crypto'
import { hostRef } from '../../shared/assistant-overview'
import type { ChatHistoryPage, ChatRuntimeState } from '../../shared/chat'
import type { Conversation } from '../../shared/conversation'
import {
  CONVERSATION_READ_DEFAULT_MESSAGES,
  type ConversationLinkError,
  type ConversationReadResult,
  type ConversationSendResult,
  type ConversationSummary,
} from '../../shared/conversation-link'
import type { HostId } from '../../shared/host-key'
import { transcriptFromMessages } from '../conversation-link-service'
import { finishRemoteRelay, reserveRemoteRelay } from '../conversation-link-store'
import type { HostInvoker } from '../remote-host/host-invoker'

/** Messages of a remote conversation read per page; `beforeSeq` moves a whole page back. */
export const REMOTE_READ_PAGE = 60
const REMOTE_TIMEOUT_MS = 10_000

export interface RemoteConversationDeps {
  invoke: HostInvoker['invoke']
  /** The remote hosts this computer knows. */
  hosts(): Array<{ id: HostId; label: string; state: string }>
  /** The line that starts each message the assistant sends, e.g. "— via Maestrly Assistant". */
  viaLine(): string
}

const fail = (code: ConversationLinkError['code'], error: string): ConversationLinkError => ({ ok: false, code, error })
const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error))

function host(deps: RemoteConversationDeps, hostId: HostId): { name: string } | ConversationLinkError {
  const known = deps.hosts().find((h) => h.id === hostId)
  if (!known) return fail('not-found', 'No remote computer has this id; call maestrly_overview again.')
  const name = known.label || hostId
  if (known.state !== 'online')
    return fail('unavailable', `The remote computer "${name}" is not connected now; try again when it is back.`)
  return { name }
}

async function find(
  deps: RemoteConversationDeps,
  hostId: HostId,
  conversationId: string
): Promise<{ conversation: Conversation; workspaceName: string | null } | null> {
  const opts = { timeoutMs: REMOTE_TIMEOUT_MS }
  const [workspaces, standalone] = await Promise.all([
    deps.invoke<Array<{ name: string; conversations: Conversation[] }> | null>(hostId, 'workspace:list', [false], opts),
    deps.invoke<Conversation[] | null>(hostId, 'conversation:list-standalone', [false], opts),
  ])
  for (const workspace of workspaces ?? []) {
    const conversation = workspace.conversations.find((c) => c.id === conversationId)
    if (conversation) return { conversation, workspaceName: workspace.name }
  }
  const conversation = (standalone ?? []).find((c) => c.id === conversationId)
  return conversation ? { conversation, workspaceName: null } : null
}

function summarize(
  hostId: HostId,
  hostName: string,
  conversation: Conversation,
  workspaceName: string | null
): ConversationSummary {
  return {
    conversationId: hostRef(hostId, conversation.id),
    name: conversation.name,
    scope: conversation.scope,
    workspaceId: conversation.workspaceId,
    workspaceName: workspaceName ? `${workspaceName} · ${hostName}` : hostName,
    branch: conversation.scope === 'project' ? conversation.branch : null,
    status: conversation.status,
    running: conversation.status === 'working',
    archived: !!conversation.archived,
    relation: null,
    lastActivityAt: conversation.lastActivityAt ?? null,
  }
}

export async function readRemoteConversation(
  deps: RemoteConversationDeps,
  hostId: HostId,
  conversationId: string,
  input: { messages?: number; beforeSeq?: number }
): Promise<ConversationReadResult | ConversationLinkError> {
  const reached = host(deps, hostId)
  if ('ok' in reached) return reached
  try {
    const found = await find(deps, hostId, conversationId)
    if (!found) return fail('not-found', `No conversation of "${reached.name}" has this id; call maestrly_overview.`)
    const page = await deps.invoke<ChatHistoryPage | null>(
      hostId,
      'chat:history:page',
      [
        conversationId,
        { limit: REMOTE_READ_PAGE, ...(input.beforeSeq !== undefined ? { beforeSeq: input.beforeSeq } : {}) },
      ],
      { timeoutMs: REMOTE_TIMEOUT_MS }
    )
    const messages = page?.messages ?? []
    const scan = transcriptFromMessages(
      messages.map((message) => ({ message })),
      {
        messages: input.messages ?? CONVERSATION_READ_DEFAULT_MESSAGES,
        wantsReply: input.beforeSeq === undefined,
        olderExist: page?.hasMore === true,
      }
    )
    return {
      conversation: summarize(hostId, reached.name, found.conversation, found.workspaceName),
      lastReply: scan.lastReply,
      messages: scan.entries,
      hasMore: scan.hasMore || page?.hasMore === true,
      earliestSeq: page?.hasMore ? (page.earliestSeq ?? null) : null,
    }
  } catch (error) {
    return fail('unavailable', `The remote computer "${reached.name}" did not answer: ${errorText(error)}`)
  }
}

export interface RemoteSendDeps extends RemoteConversationDeps {
  sourceMessageId: string
  assertCurrent(): void
}

/** Queue ids disappear on drain. The host assigns its own chat message id, so the attribution line carries
 * a request tag to distinguish identical messages sent in different turns. Only check durable history:
 * without beforeSeq the host also returns a temporary input bubble before admission. */
async function checkRemoteRelay(
  deps: RemoteConversationDeps,
  hostId: HostId,
  conversationId: string,
  requestId: string,
  text: string
): Promise<'queued' | 'delivered' | 'uncertain'> {
  const opts = { timeoutMs: 3_000 }
  try {
    const runtime = await deps.invoke<ChatRuntimeState>(hostId, 'chat:runtime', [conversationId], opts)
    if (runtime.queuedMessages?.some((item) => item.id === requestId && item.text === text)) return 'queued'
  } catch {
    // The host may still answer the history query.
  }
  try {
    const page = await deps.invoke<ChatHistoryPage>(
      hostId,
      'chat:history:page',
      [conversationId, { beforeSeq: Number.MAX_SAFE_INTEGER, limit: REMOTE_READ_PAGE }],
      opts
    )
    if (
      page.messages.some(
        (message) =>
          message.role === 'user' &&
          !message.internal &&
          message.parts.some((part) => part.type === 'text' && part.text === text)
      )
    )
      return 'delivered'
  } catch {
    // A timeout, a disconnected host or a missing page cannot prove that a send failed.
  }
  return 'uncertain'
}

type QueueResponse = {
  ok: boolean
  id?: string
  status?: 'started' | 'queued' | 'duplicate'
  entry?: { id: string; text: string }
  error?: string
}

/** The host queue deduplicates only *waiting* items, not an immediate start or an item already drained.
 * Claim once per human turn before invoking it. Old hosts without the queue cannot safely emulate this
 * with chat:send. Never fall back to a second write, even if the first answer is missing or malformed. */
async function relay(
  deps: RemoteSendDeps,
  hostId: HostId,
  conversationId: string,
  target: ConversationSummary,
  message: string
): Promise<ConversationSendResult> {
  const requestId = createHash('sha256')
    .update(JSON.stringify([deps.sourceMessageId, hostId, conversationId, message]))
    .digest('hex')
    .slice(0, 24)
  const text = `${deps.viaLine()} [${requestId}]\n\n${message}`
  let prior: ReturnType<typeof reserveRemoteRelay>
  try {
    prior = reserveRemoteRelay(deps.sourceMessageId, requestId)
  } catch {
    return fail('delivery-failed', 'Could not record the request locally. No message was sent.')
  }
  const finish = (status: 'delivered' | 'refused') => {
    try {
      finishRemoteRelay(requestId, status)
    } catch {
      // The pending claim already prevents resubmission. Keep the host's actual receipt.
    }
  }
  const receipt = (status: 'queued' | 'delivered', replayed = prior !== 'new'): ConversationSendResult => {
    // A host's queue lives in memory. Recheck on replay instead of promising the item survived a restart.
    if (status === 'delivered' && prior !== 'delivered') finish('delivered')
    return {
      ok: true,
      status,
      conversationId: target.conversationId,
      conversationName: target.name,
      messageId: requestId,
      ...(replayed ? { replayed: true } : {}),
      note:
        status === 'queued'
          ? 'Waiting in the remote host queue. It has not started and can be cleared on stop or restart.'
          : 'The remote conversation accepted the message for a new turn.',
    }
  }
  if (prior === 'delivered') return receipt('delivered')
  if (prior === 'refused')
    return fail('delivery-failed', 'The remote computer already refused this request. Do not retry.')
  if (prior === 'new') {
    let result: QueueResponse | null = null
    try {
      result = await deps.invoke<QueueResponse | null>(
        hostId,
        'chat:queue:enqueue',
        [{ conversationId, text, attachments: [], id: requestId, clientId: requestId, sendIfIdle: true }],
        { timeoutMs: REMOTE_TIMEOUT_MS }
      )
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code
      if (code === 'unknown-channel' || code === 'remote-unsupported') {
        finish('refused')
        return fail(
          'unavailable',
          'This remote computer needs an update to support queued messages. No message was sent.'
        )
      }
    }
    if (result?.ok === false) {
      finish('refused')
      return fail(
        'delivery-failed',
        typeof result.error === 'string' ? result.error : 'The remote computer refused the message.'
      )
    }
    if (result?.ok === true && result.id === requestId) {
      if (result.status === 'started') return receipt('delivered')
      if (
        (result.status === 'queued' || result.status === 'duplicate') &&
        (!result.entry || (result.entry.id === requestId && result.entry.text === text))
      )
        return receipt('queued', result.status === 'duplicate')
    }
  }
  const status = await checkRemoteRelay(deps, hostId, conversationId, requestId, text)
  if (status !== 'uncertain') return receipt(status)
  return fail(
    'delivery-uncertain',
    'The remote computer may already have the message. Do not resend it. Check with read_conversation later.'
  )
}

export async function sendRemoteConversation(
  deps: RemoteSendDeps,
  hostId: HostId,
  conversationId: string,
  input: { message: string; reportBack?: boolean },
  admit: (target: ConversationSummary, preview: string) => Promise<boolean>
): Promise<ConversationSendResult> {
  if (input.reportBack)
    return fail(
      'unavailable',
      "reportBack does not reach a remote computer's conversation. Send without it and read the conversation " +
        'later with read_conversation.'
    )
  const reached = host(deps, hostId)
  if ('ok' in reached) return reached
  try {
    const found = await find(deps, hostId, conversationId)
    if (!found) return fail('not-found', `No conversation of "${reached.name}" has this id; call maestrly_overview.`)
    if (found.conversation.archived)
      return fail('archived', `"${found.conversation.name}" is archived; ask the person to restore it first.`)
    const target = summarize(hostId, reached.name, found.conversation, found.workspaceName)
    if (!(await admit(target, input.message.slice(0, 400)).catch(() => false)))
      return fail('declined', 'The person declined sending this message. Do not send it or retry.')
    try {
      deps.assertCurrent()
    } catch (error) {
      return fail('turn-ended', errorText(error))
    }
    return await relay(deps, hostId, conversationId, target, input.message)
  } catch (error) {
    return fail('unavailable', `The remote computer "${reached.name}" did not answer: ${errorText(error)}`)
  }
}
