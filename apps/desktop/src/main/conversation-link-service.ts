/**
 * Messages between conversations: list, read and wait for other conversations, send them messages, report back to
 * the conversation that gave the work, and bring a final answer back when the sender asked for it.
 *
 * Authorization is decided by the caller's turn provenance (see chat/conversation-link-authorization): a turn the
 * person typed may read any conversation and message any of them (the first message to one not linked to it needs
 * the person's confirmation); a turn started by another conversation only reaches linked conversations. Every
 * message is journaled first. A human assistant turn can steer a running target. Otherwise a busy target
 * receives the message when its turn ends. Queued messages survive a restart, with one drain per target.
 */
import { createHash, randomUUID } from 'node:crypto'
import { selectMaestroResultBatch } from './chat/maestro-result-batch'
import { notifyMaestroSwarmChanged } from './chat/maestro-swarm'
import { findMaestroSwarmTaskByConversation } from './store/maestro-swarm'
import * as queue from './store/maestro-queue'
import { isBackstageMessage, isPersonNote } from '../shared/maestro-backstage'
import type { MaestroQueueAction } from '../shared/maestro-swarm'
import type { ChatMode, InternalTurnOutcome } from '../shared/chat'
import type { Conversation } from '../shared/conversation'
import {
  CONVERSATION_LIST_DEFAULT_LIMIT,
  CONVERSATION_READ_DEFAULT_MESSAGES,
  CONVERSATION_READ_MAX_TEXT,
  CONVERSATION_RESULT_MAX_BODY,
  CONVERSATION_WAIT_DEFAULT_SECONDS,
  type ConversationLinkError,
  type ConversationLinkErrorCode,
  type ConversationReadResult,
  type ConversationRelation,
  type ConversationSendResult,
  type ConversationSummary,
  type ConversationTranscriptEntry,
  type ConversationTurnResultStatus,
  type ConversationWaitResult,
  type ListConversationsInput,
  type ReadConversationInput,
  type ReportToSourceInput,
  type SendToConversationInput,
  type WaitConversationInput,
} from '../shared/conversation-link'
import type { SequencedChatMessage, StoredChatMessage } from './chat/chat-store'
import { portableContextOutputReserveTokens } from './chat/portable-context'
import {
  latestMeasuredContextSnapshot,
  isConversationContextMessage,
  listSequencedChatMessagesBefore,
} from './chat/chat-store'
import type { ConversationPeerTurnInput } from './chat/service'
import { getConversationDispatchByDestination } from './conversation-dispatch-store'
import {
  conversationRelations,
  getPeerMessage,
  hasQueuedPeerMessage,
  latestPeerSender,
  listPeerMessagesInPhases,
  listQueuedPeerMessagesTo,
  recoverAdmittedDirectMessages,
  relationBetween,
  reservePeerMessage,
  transitionPeerMessage,
  type ConversationPeerMessageRecord,
  type NewConversationPeerMessage,
} from './conversation-link-store'

/** Who is calling: bound to one admitted turn of `conversationId`. */
export interface ConversationLinkCaller {
  conversationId: string
  /** `message:<id of the message that started the turn>`; replays are deduplicated within it. */
  originKey: string
  kind: 'human' | 'linked'
  hop: number
  /** Linked turns: the conversation whose message or dispatch started this turn. */
  peerConversationId: string | null
  peerConversationIds?: string[]
  /** Linked turns: the sender asked for this turn's final answer. */
  reportBack: boolean
  /** The Maestrly assistant conversation: its sends go through the per-turn action budget instead. */
  isAssistant?: boolean
  /** Throws when the turn is no longer the conversation's live turn. */
  assertCurrent(): void
}

/** Lets a send go ahead (true) or declines it, given the target and the start of the message. */
export type ConversationSendGate = (target: ConversationSummary, preview: string) => Promise<boolean>

export interface ConversationLinkServiceDeps {
  getConversation(id: string): Conversation | undefined
  listConversations(): Conversation[]
  workspaceName(workspaceId: string | null): string | null
  isRunning(conversationId: string): boolean
  startPeerTurn(input: ConversationPeerTurnInput): Promise<{ ok: true } | { ok: false; error: string }>
  trySteerAssistantMessage?(input: {
    conversationId: string
    text: string
    messageId: string
    fromConversationId: string
    fromConversationName: string
  }): Promise<'accepted' | 'target-unavailable' | 'uncertain'>
  waitForSlot(conversationId: string): Promise<void>
  messagesPage(
    conversationId: string,
    opts: { beforeSeq?: number; limit: number }
  ): { messages: SequencedChatMessage[]; hasMore: boolean }
  /**
   * Answers the person gave to pinned Maestro decisions that no turn carried yet. They go before every queued message:
   * a worker's return never overtakes the person.
   */
  hasPersonAnswers?(conversationId: string): boolean
  deliverPersonAnswers?(conversationId: string): Promise<{ ok: true } | { ok: false; error: string }>
  /** Conversations whose answers were left undelivered by the previous run. */
  conversationsWithPersonAnswers?(): string[]
  /** Resolves after `ms`, or early when `signal` aborts. */
  sleep(ms: number, signal?: AbortSignal): Promise<void>
  now(): number
  /** `prompts` catalog in the app locale. */
  text(key: string, params?: Record<string, string>): string
  onPeerTurnStarted?(input: { fromConversationId: string; toConversationId: string; currentMode?: ChatMode }): void
  onResult?(input: {
    orchestratorId: string
    workerConversationId: string
    status: string
    planSubmitted?: boolean
  }): void
  /** A worker's return could not start its turn and is not tried again. */
  onReturnFailed?(input: { orchestratorId: string; reason: string }): void
  hasPendingMaestroPlan?(workerConversationId: string, orchestratorId: string): boolean
  rehydrateMaestroPendingPlans?(): void
}

const PAGE = 100
/** Bounds how far back read_conversation looks for text. */
const MAX_SCAN_PAGES = 20
const DRAIN_SETTLE_MS = 250
/** The chat engine or its window is not ready (app start or shutdown): try again later, keep the message queued. */
const UNAVAILABLE_ERRORS = new Set(['chat-unavailable', 'desktop-window-unavailable'])
const UNAVAILABLE_RETRY_MS = 2_000
const UNAVAILABLE_MAX_RETRIES = 30
const WAIT_POLL_MS = 1_000
const STEER_TIMEOUT_MS = 10_000
const STEER_UNCONFIRMED = 'assistant-steering-unconfirmed'

function unconfirmedSteer(): ConversationLinkError {
  return fail('delivery-uncertain', 'The running turn may already have received this message. Do not resend it.')
}

function fail(code: ConversationLinkErrorCode, error: string): ConversationLinkError {
  return { ok: false, code, error }
}

function fold(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
}

function textOf(message: Pick<StoredChatMessage, 'parts'>): string {
  return message.parts
    .filter((part): part is Extract<typeof part, { type: 'text' }> => part.type === 'text')
    .map((part) => part.text)
    .join('\n')
    .trim()
}

function cut(text: string, max: number): { text: string; truncated?: true } {
  return text.length > max ? { text: text.slice(0, max), truncated: true } : { text }
}

function sha256(...values: string[]): string {
  return createHash('sha256').update(values.join('\0')).digest('hex')
}

/** What `transcriptFromMessages` reads of a message: stored here, or public from a remote computer's history page. */
export interface TranscriptMessage {
  /** Absent for a remote computer's messages: its history pages do not number them. */
  seq?: number
  message: Pick<StoredChatMessage, 'role' | 'parts' | 'internal' | 'peer' | 'executionScope' | 'space'>
}

/**
 * Readable text of `messages` (oldest first), newest last: tool activity, hidden framing, internal and review-loop
 * messages are omitted. Also finds the latest assistant answer with text when `wantsReply`. `complete` says it holds
 * `opts.messages` entries (and the reply when wanted), so older messages need not be read.
 */
export function transcriptFromMessages(
  messages: readonly TranscriptMessage[],
  opts: { messages: number; wantsReply: boolean; olderExist: boolean }
): {
  entries: ConversationTranscriptEntry[]
  lastReply: ConversationReadResult['lastReply']
  hasMore: boolean
  complete: boolean
} {
  const entries: ConversationTranscriptEntry[] = []
  let lastReply: ConversationReadResult['lastReply'] = null
  let hasMore = false
  for (let index = messages.length - 1; index >= 0; index--) {
    const { seq, message } = messages[index]
    // Backstage of a Maestro conversation is the orchestrator's own working room, not what it told anyone.
    if (message.internal || isBackstageMessage(message)) continue
    if (!isConversationContextMessage(message) && !isPersonNote(message)) continue
    const text = textOf(message)
    if (!text) continue
    const at = seq !== undefined ? { seq } : {}
    if (opts.wantsReply && !lastReply && message.role === 'assistant')
      lastReply = { ...at, ...cut(text, CONVERSATION_RESULT_MAX_BODY) }
    if (entries.length < opts.messages)
      entries.unshift({
        ...at,
        role: message.role,
        ...(message.peer ? { from: message.peer.fromConversationName } : {}),
        ...cut(text, CONVERSATION_READ_MAX_TEXT),
      })
    else hasMore = true
    if (entries.length >= opts.messages && (lastReply || !opts.wantsReply))
      return { entries, lastReply, hasMore: hasMore || index > 0 || opts.olderExist, complete: true }
  }
  return { entries, lastReply, hasMore, complete: false }
}

/** Same visibility, text extraction and scan budget as read_conversation, retaining the answer timestamp. */
export function latestConversationReply(conversationId: string): { text: string; at: number } | null {
  let before: number | undefined
  for (let page = 0; page < MAX_SCAN_PAGES; page++) {
    const { messages, hasMore } = listSequencedChatMessagesBefore(conversationId, before, PAGE)
    const { lastReply } = transcriptFromMessages(messages, { messages: 0, wantsReply: true, olderExist: hasMore })
    if (lastReply) {
      const answer = messages.find((entry) => entry.seq === lastReply.seq)!
      return { text: lastReply.text, at: answer.message.createdAt }
    }
    if (!hasMore || !messages.length) break
    before = messages[0].seq
  }
  return null
}

export function createConversationLinkService(deps: ConversationLinkServiceDeps) {
  const draining = new Map<string, Promise<void>>()
  const starting = new Set<string>()
  const wakeDrain = new Map<string, () => void>()

  function summarize(conversation: Conversation, relation: ConversationRelation | null): ConversationSummary {
    return {
      conversationId: conversation.id,
      name: conversation.name,
      scope: conversation.scope,
      workspaceId: conversation.workspaceId,
      workspaceName: deps.workspaceName(conversation.workspaceId),
      branch: conversation.scope === 'project' ? conversation.branch : null,
      status: conversation.status,
      running: deps.isRunning(conversation.id),
      archived: !!conversation.archived,
      relation,
      lastActivityAt: conversation.lastActivityAt ?? null,
    }
  }

  /** The target of read/wait: exists, is not the caller, and is linked when the caller's turn is. */
  function readable(
    caller: ConversationLinkCaller,
    conversationId: string
  ): { conversation: Conversation; relation: ConversationRelation | null } | ConversationLinkError {
    if (conversationId === caller.conversationId)
      return fail('self', 'That is this conversation; read your own transcript instead.')
    const conversation = deps.getConversation(conversationId)
    if (!conversation) return fail('not-found', 'No conversation has this conversationId; use list_conversations.')
    const relation = relationBetween(caller.conversationId, conversationId)
    if (caller.kind === 'linked' && !relation)
      return fail(
        'not-linked',
        'Turns not started by the person can only reach linked conversations (the one that started this ' +
          'conversation, conversations started from it, or ones that exchanged messages with it).'
      )
    return { conversation, relation }
  }

  function list(caller: ConversationLinkCaller, input: ListConversationsInput): ConversationSummary[] {
    const relations = conversationRelations(caller.conversationId)
    const words = input.query ? fold(input.query).split(/\s+/).filter(Boolean) : []
    return deps
      .listConversations()
      .filter((conversation) => conversation.id !== caller.conversationId)
      .filter((conversation) => input.includeArchived || !conversation.archived)
      .filter((conversation) => !input.workspaceId || conversation.workspaceId === input.workspaceId)
      .map((conversation) => summarize(conversation, relations.get(conversation.id) ?? null))
      .filter((summary) => caller.kind === 'human' || summary.relation !== null)
      .filter((summary) => {
        if (!words.length) return true
        const haystack = fold(`${summary.name} ${summary.workspaceName ?? ''}`)
        return words.every((word) => haystack.includes(word))
      })
      .sort((a, b) => (a.relation ? 0 : 1) - (b.relation ? 0 : 1) || (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0))
      .slice(0, input.limit ?? CONVERSATION_LIST_DEFAULT_LIMIT)
  }

  /**
   * Readable text of a conversation, newest last (see transcriptFromMessages), scanning older pages until it has
   * enough.
   */
  function transcript(conversationId: string, input: { messages: number; beforeSeq?: number }) {
    const wantsReply = input.beforeSeq === undefined
    let collected: SequencedChatMessage[] = []
    let before = input.beforeSeq
    for (let page = 0; page < MAX_SCAN_PAGES; page++) {
      const { messages, hasMore: older } = deps.messagesPage(conversationId, {
        ...(before !== undefined ? { beforeSeq: before } : {}),
        limit: PAGE,
      })
      collected = [...messages, ...collected]
      const scan = transcriptFromMessages(collected, { messages: input.messages, wantsReply, olderExist: older })
      if (scan.complete || !older || !messages.length)
        return { entries: scan.entries, lastReply: scan.lastReply, hasMore: scan.hasMore }
      before = messages[0].seq
    }
    const scan = transcriptFromMessages(collected, { messages: input.messages, wantsReply, olderExist: true })
    return { entries: scan.entries, lastReply: scan.lastReply, hasMore: true }
  }

  function read(
    caller: ConversationLinkCaller,
    input: ReadConversationInput
  ): ConversationReadResult | ConversationLinkError {
    const target = readable(caller, input.conversationId)
    if ('ok' in target) return target
    const { entries, lastReply, hasMore } = transcript(target.conversation.id, {
      messages: input.messages ?? CONVERSATION_READ_DEFAULT_MESSAGES,
      ...(input.beforeSeq !== undefined ? { beforeSeq: input.beforeSeq } : {}),
    })
    return {
      conversation: summarize(target.conversation, target.relation),
      lastReply,
      messages: entries,
      hasMore,
      earliestSeq: entries[0]?.seq ?? null,
    }
  }

  async function wait(
    caller: ConversationLinkCaller,
    input: WaitConversationInput,
    signal: AbortSignal
  ): Promise<ConversationWaitResult> {
    const target = readable(caller, input.conversationId)
    if ('ok' in target) return target
    const id = target.conversation.id
    const deadline = deps.now() + (input.timeoutSeconds ?? CONVERSATION_WAIT_DEFAULT_SECONDS) * 1000
    const busy = () =>
      deps.isRunning(id) ||
      (hasQueuedPeerMessage(caller.conversationId, id) &&
        ready(id).some((record) => record.fromConversationId === caller.conversationId))
    const result = () => read(caller, { conversationId: id }) as ConversationReadResult
    let stalledSlot = false
    while (busy()) {
      if (signal.aborted) throw new Error('The wait was cancelled.')
      const remaining = deadline - deps.now()
      if (remaining <= 0) return { ok: true, status: 'timeout', result: result() }
      const ms = Math.min(WAIT_POLL_MS, remaining)
      const running = deps.isRunning(id)
      // When the target turn has ended and only queued peer messages remain (e.g. during DRAIN_SETTLE_MS),
      // waitForSlot resolves in a microtask and would starve the event loop if raced unconditionally.
      const wakeup = running && !stalledSlot ? deps.waitForSlot(id) : !running ? draining.get(id) : undefined
      if (!wakeup) {
        stalledSlot = false
        await deps.sleep(ms, signal)
        continue
      }
      const poll = new AbortController()
      const onAbort = () => poll.abort()
      if (signal.aborted) poll.abort()
      else signal.addEventListener('abort', onAbort, { once: true })
      let slept = false
      try {
        await Promise.race([
          wakeup,
          deps.sleep(ms, poll.signal).then(() => {
            slept = true
          }),
        ])
      } finally {
        poll.abort()
        signal.removeEventListener('abort', onAbort)
      }
      stalledSlot = running && !slept && deps.isRunning(id)
    }
    if (signal.aborted) throw new Error('The wait was cancelled.')
    return { ok: true, status: 'idle', result: result() }
  }

  function sent(
    record: ConversationPeerMessageRecord,
    status: 'delivered' | 'queued',
    extra: { replayed?: true; note?: string } = {}
  ): ConversationSendResult {
    return {
      ok: true,
      status,
      conversationId: record.toConversationId,
      conversationName: deps.getConversation(record.toConversationId)?.name ?? record.toConversationId,
      messageId: record.messageId,
      ...extra,
    }
  }

  function replayed(record: ConversationPeerMessageRecord): ConversationSendResult {
    if (record.phase === 'failed' && record.error === STEER_UNCONFIRMED) return unconfirmedSteer()
    if (record.phase === 'cancelled' || record.phase === 'dismissed')
      return fail('delivery-failed', `This return was ${record.phase}. Do not resend it.`)
    if (record.phase === 'failed')
      return fail(
        'delivery-failed',
        `This message was already sent in this turn and could not be delivered: ${record.error ?? 'unknown error'}.`
      )
    return sent(record, record.phase === 'queued' ? 'queued' : 'delivered', { replayed: true })
  }

  function peerInput(record: ConversationPeerMessageRecord): ConversationPeerTurnInput {
    return {
      conversationId: record.toConversationId,
      messageId: record.messageId,
      fromConversationId: record.fromConversationId,
      fromConversationName: deps.getConversation(record.fromConversationId)?.name ?? record.fromConversationId,
      kind: record.kind,
      body: record.body,
      hop: record.hop,
      reportBack: record.reportBack,
      ...(record.resultStatus ? { resultStatus: record.resultStatus } : {}),
      ...(record.kind === 'message' && record.reportBack
        ? { onOutcome: (outcome: InternalTurnOutcome) => void relayPeerResult(record.messageId, outcome) }
        : {}),
    }
  }

  function swarmTask(record: ConversationPeerMessageRecord) {
    return record.kind === 'message' || deps.getConversation(record.toConversationId)?.experience !== 'maestro'
      ? null
      : findMaestroSwarmTaskByConversation(record.fromConversationId, record.toConversationId)
  }

  function ready(to: string) {
    const waiting = listQueuedPeerMessagesTo(to)
    return waiting.length && queue.isMaestroQueuePaused(to) ? waiting.filter((r) => !swarmTask(r)) : waiting
  }

  function maestroInput(waiting: ConversationPeerMessageRecord[]) {
    const first = waiting[0]!
    const results = []
    for (const record of waiting.slice(0, 20)) {
      if (record !== first && (first.kind !== 'result' || record.kind !== 'result' || record.reportBack)) break
      const task = swarmTask(record)
      if (!task) break
      const { messageId, fromConversationId, body, resultStatus, hop } = record
      results.push({
        messageId,
        fromConversationId,
        body,
        resultStatus,
        hop,
        taskKey: task.key,
        fromConversationName: deps.getConversation(fromConversationId)?.name ?? fromConversationId,
      })
    }
    // The last provider measurement includes prior system/tool overhead. Leave room for the next answer.
    const snapshot = results.length > 1 ? latestMeasuredContextSnapshot(first.toConversationId) : null
    const window = snapshot?.modelContextWindow
    const available =
      snapshot && window ? window - snapshot.usedTokens - portableContextOutputReserveTokens(window) : undefined
    const { items, body, manifest } = selectMaestroResultBatch(results, CONVERSATION_RESULT_MAX_BODY, available)
    return {
      ...peerInput(first),
      maestroManifest: manifest,
      body,
      hop: Math.max(...items.map((item) => item.hop)),
      maestroReturns: items.map(({ messageId, fromConversationId, fromConversationName, taskKey }) => ({
        messageId,
        fromConversationId,
        fromConversationName,
        taskKey,
      })),
    }
  }

  /** One delivery attempt of a queued record. */
  async function attempt(
    record: ConversationPeerMessageRecord,
    waiting?: ConversationPeerMessageRecord[]
  ): Promise<'delivered' | 'busy' | 'unavailable' | 'failed'> {
    if (getPeerMessage(record.messageId)?.phase !== 'queued') return 'delivered'
    if (!deps.getConversation(record.toConversationId)) {
      transitionPeerMessage(record.messageId, ['queued'], 'failed', 'target-deleted')
      return 'failed'
    }
    const input = waiting && swarmTask(record) ? maestroInput(waiting) : peerInput(record)
    const ids = input.maestroReturns?.map((item) => item.messageId)
    if (ids) {
      queue.beginMaestroAttempt(ids, ids.length > 1 ? randomUUID() : null)
      notifyMaestroSwarmChanged(record.toConversationId)
    }
    let result: { ok: true } | { ok: false; error: string }
    try {
      result = await deps.startPeerTurn(input)
    } catch (error) {
      result = { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
    if (ids) {
      // The real chat engine commits admission with the visible user message, before startPeerTurn returns.
      const admitted = result.ok || getPeerMessage(record.messageId)?.phase === 'delivered'
      const reason = result.ok || admitted ? null : result.error
      const retryable =
        reason !== null && (reason === 'busy' || reason === 'review-active' || UNAVAILABLE_ERRORS.has(reason))
      for (const id of ids) {
        if (admitted) transitionPeerMessage(id, ['queued'], 'delivered')
        else if (!retryable) transitionPeerMessage(id, ['queued'], 'failed', reason)
      }
      queue.finishMaestroAttempt(ids, reason)
      notifyMaestroSwarmChanged(record.toConversationId)
      if (admitted) return 'delivered'
      if (!retryable) {
        try {
          deps.onReturnFailed?.({ orchestratorId: record.toConversationId, reason: reason ?? 'unavailable' })
        } catch {
          // Hook failures must never break delivery.
        }
        return 'failed'
      }
      return reason && UNAVAILABLE_ERRORS.has(reason) ? 'unavailable' : 'busy'
    }
    if (result.ok) {
      const transitioned = transitionPeerMessage(record.messageId, ['queued'], 'delivered')
      if (transitioned && record.kind === 'message') {
        try {
          deps.onPeerTurnStarted?.({
            fromConversationId: record.fromConversationId,
            toConversationId: record.toConversationId,
          })
        } catch {
          // Hook failures must never break delivery.
        }
      }
      return 'delivered'
    }
    // A review holds the target until it is handed off; waitForSlot waits for that too.
    if (result.error === 'busy' || result.error === 'review-active') return 'busy'
    if (UNAVAILABLE_ERRORS.has(result.error)) return 'unavailable'
    transitionPeerMessage(record.messageId, ['queued'], 'failed', result.error)
    return 'failed'
  }

  /** Deliver queued messages to `to` in order, each once its current turn has ended. */
  function enqueue(to: string): void {
    if (draining.has(to) || starting.has(to)) return
    const run = Promise.resolve().then(async () => {
      try {
        let unavailable = 0
        const answers = () => deps.hasPersonAnswers?.(to) === true
        for (;;) {
          if (!answers() && !ready(to)[0]) return
          const changed = new Promise<boolean>((resolve) => wakeDrain.set(to, () => resolve(true)))
          try {
            if (await Promise.race([deps.waitForSlot(to), changed])) continue
            if (await Promise.race([deps.sleep(DRAIN_SETTLE_MS), changed])) continue
          } finally {
            wakeDrain.delete(to)
          }
          // Read the head after waiting: a direct delivery may have taken it meanwhile, and attempting a stale record
          // would start the same turn twice.
          const waiting = ready(to)
          const next = waiting[0]
          let outcome: Awaited<ReturnType<typeof attempt>>
          if (answers()) {
            const delivery = await deps.deliverPersonAnswers!(to)
            outcome = !delivery.ok && UNAVAILABLE_ERRORS.has(delivery.error) ? 'unavailable' : 'delivered'
          } else if (next) outcome = await attempt(next, waiting)
          else return
          if (outcome !== 'unavailable') {
            unavailable = 0
            continue
          }
          if (++unavailable > UNAVAILABLE_MAX_RETRIES) return
          await deps.sleep(UNAVAILABLE_RETRY_MS)
        }
      } catch {
        // A failed drain leaves the rest queued; the next send or restart drains them again.
      } finally {
        draining.delete(to)
      }
    })
    draining.set(to, run)
  }

  /** The journal has no in-flight phase. Fail closed before calling the provider so neither a concurrent
   * drain nor crash recovery can replay a possibly accepted steer or grant a link on an uncertain send.
   * Only an explicit refusal before delivery makes the record eligible for the ordinary peer queue again. */
  async function steer(
    record: ConversationPeerMessageRecord,
    trySteer: NonNullable<ConversationLinkServiceDeps['trySteerAssistantMessage']>
  ): Promise<ConversationSendResult | null> {
    const { conversationId, body, messageId, fromConversationId, fromConversationName } = peerInput(record)
    if (!transitionPeerMessage(messageId, ['queued'], 'failed', STEER_UNCONFIRMED)) return unconfirmedSteer()
    const timer = new AbortController()
    try {
      // A stuck provider must not block every subsequent message for this target. Late replies cannot requeue.
      const result = await Promise.race([
        trySteer({ conversationId, text: body, messageId, fromConversationId, fromConversationName }),
        abortableSleep(STEER_TIMEOUT_MS, timer.signal),
      ])
      if (result === 'accepted') {
        transitionPeerMessage(messageId, ['failed'], 'delivered')
        return sent(record, 'delivered', { note: 'The running turn accepted the message as steering.' })
      }
      if (result === 'target-unavailable') {
        const target = deps.getConversation(conversationId)
        if (!target) return fail('not-found', 'The conversation no longer exists.')
        if (target.archived) {
          transitionPeerMessage(messageId, ['failed'], 'failed', 'archived')
          return fail('archived', 'The conversation was archived before sending.')
        }
        if (transitionPeerMessage(messageId, ['failed'], 'queued')) return null
      }
    } catch {
      // A lost acknowledgement is not a refusal.
    } finally {
      timer.abort()
    }
    return unconfirmedSteer()
  }

  /** Try a newly recorded message now, unless older messages are already waiting for the same target. */
  async function deliver(record: ConversationPeerMessageRecord, allowSteer = false): Promise<ConversationSendResult> {
    if (swarmTask(record)) {
      notifyMaestroSwarmChanged(record.toConversationId)
      if (!queue.isMaestroQueuePaused(record.toConversationId)) enqueue(record.toConversationId)
      return sent(record, 'queued')
    }
    const to = record.toConversationId
    const queued = () => sent(record, 'queued', { note: 'Queued for a separate turn when the conversation is free.' })
    if (starting.has(to) || draining.has(to) || ready(to)[0]?.messageId !== record.messageId) {
      enqueue(to)
      return queued()
    }
    // Keep later arrivals behind the direct attempt, even while steering temporarily takes it out of the queue.
    starting.add(to)
    try {
      if (allowSteer && deps.trySteerAssistantMessage && deps.isRunning(to)) {
        const receipt = await steer(record, deps.trySteerAssistantMessage)
        if (receipt) return receipt
      }
      const outcome = await attempt(record)
      if (outcome === 'delivered') return sent(record, 'delivered', allowSteer ? { note: 'Started a new turn.' } : {})
      if (outcome === 'busy' || outcome === 'unavailable') return queued()
      const latest = getPeerMessage(record.messageId)
      return fail('delivery-failed', `Could not deliver the message: ${latest?.error ?? 'unknown error'}.`)
    } finally {
      starting.delete(to)
      if (ready(to).length) enqueue(to)
    }
  }

  function guarded(caller: ConversationLinkCaller): ConversationLinkError | null {
    try {
      caller.assertCurrent()
      return null
    } catch (error) {
      return fail('turn-ended', error instanceof Error ? error.message : String(error))
    }
  }

  async function record(
    value: Omit<NewConversationPeerMessage, 'messageId'>,
    allowSteer = false
  ): Promise<ConversationSendResult> {
    const { record: entry, created } = reservePeerMessage({ messageId: randomUUID(), ...value })
    return created ? deliver(entry, allowSteer) : replayed(entry)
  }

  /**
   * `confirm` asks the person before a turn they typed messages a conversation not linked to this one. The assistant
   * passes `admit` instead, its per-turn action budget, consulted for every target it messages.
   */
  async function send(
    caller: ConversationLinkCaller,
    input: SendToConversationInput,
    confirm: ConversationSendGate,
    admit?: ConversationSendGate
  ): Promise<ConversationSendResult> {
    if (input.conversationId === caller.conversationId)
      return fail('self', 'That is this conversation; a message to yourself is not needed.')
    const conversation = deps.getConversation(input.conversationId)
    if (!conversation) return fail('not-found', 'No conversation has this conversationId; use list_conversations.')
    if (conversation.archived)
      return fail('archived', `"${conversation.name}" is archived; ask the person to restore it first.`)
    if (
      deps.getConversation(caller.conversationId)?.experience === 'maestro' &&
      deps.hasPendingMaestroPlan?.(conversation.id, caller.conversationId)
    ) {
      return fail(
        'delivery-failed',
        'This worker has a pending plan awaiting your decision. Use decide_worker_plan with action "approve", "revise", or "cancel" instead.'
      )
    }
    const relation = relationBetween(caller.conversationId, conversation.id)
    const reportBack = input.reportBack === true
    if (caller.kind === 'linked' && !relation)
      return fail(
        'not-linked',
        'Turns not started by the person can only message linked conversations (the one that started this ' +
          'conversation, conversations started from it, or ones that exchanged messages with it). Tell the person instead.'
      )
    const gate = caller.kind !== 'human' ? null : caller.isAssistant && admit ? admit : relation ? null : confirm
    if (gate) {
      const confirmed = await gate(summarize(conversation, null), input.message.slice(0, 400)).catch(() => false)
      if (!confirmed) return fail('declined', 'The person declined sending this message. Do not send it or retry.')
    }
    const ended = guarded(caller)
    if (ended) return ended
    const current = deps.getConversation(conversation.id)
    if (!current) return fail('not-found', 'The conversation no longer exists.')
    if (current.archived) return fail('archived', 'The conversation was archived before sending.')
    return record(
      {
        fromConversationId: caller.conversationId,
        toConversationId: conversation.id,
        originKey: caller.originKey,
        dedupeKey: sha256('message', conversation.id, input.message, String(reportBack)),
        kind: 'message',
        body: input.message,
        hop: caller.hop + 1,
        reportBack,
        resultStatus: null,
      },
      caller.kind === 'human' && caller.isAssistant === true && !reportBack
    )
  }

  function reportTarget(caller: ConversationLinkCaller): Conversation | null {
    const exists = (id: string | null | undefined) => (id ? (deps.getConversation(id) ?? null) : null)
    if (caller.kind === 'linked') {
      const peer = exists(caller.peerConversationId)
      if (peer) return peer
    }
    const dispatch = getConversationDispatchByDestination(caller.conversationId)
    if (dispatch && dispatch.phase !== 'discarded' && dispatch.phase !== 'deleted') {
      const source = exists(dispatch.sourceConversationId)
      if (source) return source
    }
    return exists(latestPeerSender(caller.conversationId))
  }

  async function report(caller: ConversationLinkCaller, input: ReportToSourceInput): Promise<ConversationSendResult> {
    if (caller.peerConversationIds?.length)
      return fail(
        'no-source',
        'A batch has no single recipient. Use send_to_conversation with an explicit conversationId.'
      )
    const target = reportTarget(caller)
    if (!target) return fail('no-source', 'No conversation gave this conversation work: there is nobody to report to.')
    if (caller.kind === 'linked' && caller.reportBack && target.id === caller.peerConversationId)
      return {
        ok: true,
        status: 'deferred',
        conversationId: target.id,
        conversationName: target.name,
        note: `Your final answer in this turn is delivered to "${target.name}" automatically; put the report there.`,
      }
    if (target.archived) return fail('archived', `"${target.name}" is archived; ask the person to restore it first.`)
    const ended = guarded(caller)
    if (ended) return ended
    return record({
      fromConversationId: caller.conversationId,
      toConversationId: target.id,
      originKey: caller.originKey,
      dedupeKey: sha256('report', target.id, input.message),
      kind: 'report',
      body: input.message,
      hop: caller.hop + 1,
      reportBack: false,
      resultStatus: null,
    })
  }

  function latestReplyText(conversationId: string): string | null {
    return transcript(conversationId, { messages: 0 }).lastReply?.text ?? null
  }

  function resultBody(
    outcome: InternalTurnOutcome,
    conversationId: string
  ): { body: string; status: ConversationTurnResultStatus; planSubmitted: boolean } {
    if (outcome.status === 'success') {
      if (outcome.submittedPlan) {
        const titleSuffix = outcome.submittedPlan.title?.trim() ? `: ${outcome.submittedPlan.title.trim()}` : ''
        const full = [
          `[Plan submitted for Maestro review — v${outcome.submittedPlan.version}${titleSuffix}]`,
          'Decide on this plan with `decide_worker_plan` (`approve`, `revise`, or `cancel`) for this worker conversation. Do not use `send_to_conversation` until decided.',
          '',
          outcome.submittedPlan.content,
        ].join('\n')
        const { text: kept, truncated } = cut(full, CONVERSATION_RESULT_MAX_BODY)
        return {
          body: truncated ? kept + deps.text('conversationLink.resultTruncated') : kept,
          status: 'success',
          planSubmitted: true,
        }
      }
      const text = outcome.summaryText?.trim() || latestReplyText(conversationId)
      if (text) {
        const { text: kept, truncated } = cut(text, CONVERSATION_RESULT_MAX_BODY)
        return {
          body: truncated ? kept + deps.text('conversationLink.resultTruncated') : kept,
          status: 'success',
          planSubmitted: false,
        }
      }
      return {
        body: deps.text('conversationLink.resultEmpty', { status: 'success', error: '' }),
        status: 'success',
        planSubmitted: false,
      }
    }
    const error = outcome.status === 'error' ? `; error: ${outcome.error}` : ''
    return {
      body: deps.text('conversationLink.resultEmpty', { status: outcome.status, error }),
      status: outcome.status,
      planSubmitted: false,
    }
  }

  /** Bring the final answer of a turn started by a message back to its sender, once. */
  async function relayPeerResult(messageId: string, outcome: InternalTurnOutcome): Promise<void> {
    const original = getPeerMessage(messageId)
    if (!original || (original.phase !== 'delivered' && original.phase !== 'queued')) return
    if (!deps.getConversation(original.fromConversationId)) return
    const { body, status, planSubmitted } = resultBody(outcome, original.toConversationId)
    const { record: result, created } = reservePeerMessage({
      messageId: randomUUID(),
      fromConversationId: original.toConversationId,
      toConversationId: original.fromConversationId,
      originKey: `result:${original.messageId}`,
      dedupeKey: 'result',
      kind: 'result',
      body,
      hop: original.hop + 1,
      reportBack: false,
      resultStatus: status,
    })
    if (!created) return
    transitionPeerMessage(original.messageId, ['queued', 'delivered'], 'reported')
    try {
      deps.onResult?.({
        orchestratorId: original.fromConversationId,
        workerConversationId: original.toConversationId,
        status,
        ...(planSubmitted ? { planSubmitted: true } : {}),
      })
    } catch {
      // Hook failures must never break result delivery.
    }
    await deliver(result)
  }

  /** Bring the final answer of a dispatched conversation's first turn back to its source, once. */
  async function relayDispatchResult(input: {
    dispatchId: string
    sourceConversationId: string
    conversationId: string
    outcome: InternalTurnOutcome
  }): Promise<void> {
    if (!deps.getConversation(input.sourceConversationId) || !deps.getConversation(input.conversationId)) return
    const { body, status, planSubmitted } = resultBody(input.outcome, input.conversationId)
    const { record: result, created } = reservePeerMessage({
      messageId: randomUUID(),
      fromConversationId: input.conversationId,
      toConversationId: input.sourceConversationId,
      originKey: `dispatch-result:${input.dispatchId}`,
      dedupeKey: 'result',
      kind: 'result',
      body,
      // The person's turn (0) started the seed (1); its result is the next agent turn.
      hop: 2,
      reportBack: false,
      resultStatus: status,
    })
    if (created) {
      try {
        deps.onResult?.({
          orchestratorId: input.sourceConversationId,
          workerConversationId: input.conversationId,
          status,
          ...(planSubmitted ? { planSubmitted: true } : {}),
        })
      } catch {
        // Hook failures must never break result delivery.
      }
      await deliver(result)
    }
  }

  /** Bring the final answer (or revised plan) of a Maestro plan approve/revise turn back to its orchestrator. */
  async function relayWorkerPlanTurnResult(input: {
    decisionId: string
    orchestratorId: string
    workerConversationId: string
    outcome: InternalTurnOutcome
  }): Promise<void> {
    if (!deps.getConversation(input.orchestratorId) || !deps.getConversation(input.workerConversationId)) return
    const { body, status, planSubmitted } = resultBody(input.outcome, input.workerConversationId)
    const { record: result, created } = reservePeerMessage({
      messageId: randomUUID(),
      fromConversationId: input.workerConversationId,
      toConversationId: input.orchestratorId,
      originKey: `plan-decision:${input.decisionId}`,
      dedupeKey: 'result',
      kind: 'result',
      body,
      hop: 2,
      reportBack: false,
      resultStatus: status,
    })
    if (created) {
      try {
        deps.onResult?.({
          orchestratorId: input.orchestratorId,
          workerConversationId: input.workerConversationId,
          status,
          ...(planSubmitted ? { planSubmitted: true } : {}),
        })
      } catch {
        // Hook failures must never break result delivery.
      }
      await deliver(result)
    }
  }

  function setMaestroQueuePaused(id: string, paused: boolean) {
    queue.setMaestroQueuePaused(id, paused)
    notifyMaestroSwarmChanged(id)
    if (paused) wakeDrain.get(id)?.()
    else enqueue(id)
  }

  function resolveMaestroReturns(id: string, messageIds: string[], action: MaestroQueueAction) {
    const resolution = queue.resolveMaestroReturns(id, messageIds, action)
    if (resolution.resolved.length) wakeDrain.get(id)?.()
    notifyMaestroSwarmChanged(id)
    return resolution
  }

  /** Recover before scheduling any turn so an admitted return is never retried. */
  async function reconcile(): Promise<void> {
    deps.rehydrateMaestroPendingPlans?.()
    queue.recoverMaestroAttempts()
    recoverAdmittedDirectMessages()
    for (const record of listPeerMessagesInPhases(['delivered']))
      if (record.reportBack)
        transitionPeerMessage(record.messageId, ['delivered'], 'failed', 'interrupted-before-result')
    const targets = new Set([
      ...listPeerMessagesInPhases(['queued']).map((record) => record.toConversationId),
      ...(deps.conversationsWithPersonAnswers?.() ?? []),
    ])
    for (const target of targets) enqueue(target)
  }

  /** Test seam: resolves when every drain in flight has finished. */
  async function idle(): Promise<void> {
    while (draining.size) await Promise.all([...draining.values()])
  }

  return {
    list,
    read,
    wait,
    send,
    report,
    relayDispatchResult,
    relayWorkerPlanTurnResult,
    reconcile,
    idle,
    setMaestroQueuePaused,
    resolveMaestroReturns,
  }
}

export type ConversationLinkService = ReturnType<typeof createConversationLinkService>

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve()
    const timer = setTimeout(done, ms)
    function done() {
      clearTimeout(timer)
      signal?.removeEventListener('abort', done)
      resolve()
    }
    signal?.addEventListener('abort', done, { once: true })
  })
}

async function buildDefaultConversationLinkService(): Promise<ConversationLinkService> {
  const [store, chat, chatStore, i18n, maestroSwarm, decisions] = await Promise.all([
    import('./store'),
    import('./chat/service'),
    import('./chat/chat-store'),
    import('./i18n'),
    import('./chat/maestro-swarm'),
    import('./store/maestro-decisions'),
  ])
  return createConversationLinkService({
    getConversation: store.getConversation,
    listConversations: store.listAllConversations,
    workspaceName: (workspaceId) => (workspaceId ? (store.getWorkspace(workspaceId)?.name ?? null) : null),
    isRunning: chat.isChatConversationRunning,
    startPeerTurn: chat.startConversationPeerTurn,
    trySteerAssistantMessage: chat.trySteerAssistantMessage,
    waitForSlot: chat.waitForChatConversationSlot,
    hasPersonAnswers: chat.hasDeliverableMaestroAnswers,
    deliverPersonAnswers: chat.deliverMaestroAnswers,
    conversationsWithPersonAnswers: decisions.conversationsWithUndeliveredMaestroAnswers,
    messagesPage: (conversationId, opts) =>
      chatStore.listSequencedChatMessagesBefore(conversationId, opts.beforeSeq, opts.limit),
    sleep: abortableSleep,
    now: Date.now,
    text: (key, params) => i18n.tFor(store.getLocale(), 'prompts')(key, params),
    onPeerTurnStarted: (input) =>
      maestroSwarm.onSwarmWorkerTurnStarted({
        ...input,
        currentMode: chat.conversationChatMode(input.toConversationId),
      }),
    onResult: maestroSwarm.onSwarmWorkerResult,
    onReturnFailed: ({ orchestratorId, reason }) => chat.reportMaestroReturnFailure(orchestratorId, reason),
    hasPendingMaestroPlan: (workerConversationId, orchestratorId) =>
      Boolean(maestroSwarm.ensureMaestroPendingPlan(orchestratorId, workerConversationId)),
    rehydrateMaestroPendingPlans: maestroSwarm.rehydrateMaestroPendingPlans,
  })
}

let instance: Promise<ConversationLinkService> | null = null

export function getConversationLinkService(): Promise<ConversationLinkService> {
  instance ??= buildDefaultConversationLinkService().catch((error) => {
    instance = null
    throw error
  })
  return instance
}
