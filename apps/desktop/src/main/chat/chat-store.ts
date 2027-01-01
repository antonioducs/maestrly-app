import { normalizeForSearch } from '../memory/relevance'
/**
 * BYOK chat message persistence (`chat_messages`, created by store.ts initStore).
 *
 * Lean port of opencode `session/store.ts` + `sql.ts`: one row per message, JSON parts, monotonically increasing
 * conversation `seq` (stable ordering even with equal created_at). Conversation IS the session
 * (conversation_id), so no separate `chat_session` table — envelope (model/finish/usage/error)
 * goes in `meta_json`. Idempotent upserts persist the assistant under construction at every checkpoint.
 */

import type { SQLInputValue } from 'node:sqlite'
import { recordOperationDuration } from '../performance/latency'
import { getDb, inTransaction } from '../store'
import type {
  ChatContextSnapshot,
  ChatExecutionScope,
  ChatHistoryPage,
  ChatHistoryPageRequest,
  ChatHistoryStats,
  ChatMessage,
  ChatModelRef,
  ChatModelUsage,
  ChatModeUsage,
  ChatPerModelUsage,
  ChatReviewLoopMeta,
  ChatRoutineRunMeta,
  ChatSearchHit,
  ChatUsage,
  ChatUsageMode,
  ChatUsageStats,
  MessagePart,
} from '../../shared/chat'
import { CHAT_BEHAVIORS, isChatBehavior } from '../../shared/chat-mode'
import type { ChatBehavior } from '../../shared/conversation-experience'
import { abortOpenToolParts, totalTokensOf, toolOutputImages, toolOutputMedia } from '../../shared/chat'
import { backstageTailOf, type ChatBackstageRun } from '../../shared/maestro-backstage'
import { parseChatDecisionAnswers } from '../../shared/maestro-decisions'
import { parseChatReviewReport } from '../../shared/review'
import { deleteConversationGeneratedImages, deleteGeneratedImages } from './generated-images'
import { deleteAttachmentImages, deleteConversationAttachmentImages } from './attachment-artifacts'
import { clipPersistedToolOutput, isPortableCompactionMarker, parseParts } from './message'
import { CheckpointToolText } from './checkpoint-tool-text'
import { parseCompactionProgress, parseContextSnapshot } from './context-metadata'
import {
  clearConversationToolImageMetadata,
  onEphemeralImageConversationCleanup,
  releaseConversationToolImageMetadata,
  releaseUnreferencedEphemeralToolImages,
  releaseUnreferencedEphemeralToolMedia,
  sanitizeToolOutputForPersistence,
  sanitizeToolOutputMetadata,
  sanitizeToolTextForPersistence,
} from './tool-output'
import { invalidateBackgroundCompaction } from './background-compaction/invalidation'
import { forgetConversationPlans, forgetPlansOfMessages } from './plans/store'

/**
 * PERSISTED/INTERNAL main-process usage. Extends public `ChatUsage` with the OPAQUE identity
 * of the backend measuring context (same BYOK `providerFingerprint` hash; Claude
 * subscription hashes account+prompt). Used ONLY to invalidate measurements after endpoint/transport/key
 * changes — NEVER crosses IPC/preload/renderer. Use `toPublicChatUsage` at boundaries.
 */
export interface StoredChatUsage extends ChatUsage {
  contextIdentity?: string
}

/**
 * PERSISTED/INTERNAL main-process message. Extends public `ChatMessage` with:
 *  - `providerFingerprint`: opaque BYOK backend identity for reasoning replay;
 *  - `geminiThoughtSignature`: opaque state bound to a single tool call;
 *  - `usage` as `StoredChatUsage` (may carry `contextIdentity` to revalidate context measurements).
 * Never crosses main boundary — use `toPublicChatMessage` at boundaries.
 */
export interface StoredChatMessage extends Omit<ChatMessage, 'usage'> {
  parts: Array<
    | Exclude<MessagePart, { type: 'tool' }>
    | (Extract<MessagePart, { type: 'tool' }> & { geminiThoughtSignature?: string })
  >
  usage?: StoredChatUsage
  providerFingerprint?: string
}

/** Internal history stats — `lastUsage` may contain `contextIdentity`; project before IPC. */
export interface StoredChatHistoryStats extends Omit<ChatHistoryStats, 'lastUsage'> {
  lastUsage: StoredChatUsage | null
}

/** Internal history page (StoredChatMessage) — must NOT reach IPC without public projection. */
export interface StoredChatHistoryPage {
  messages: StoredChatMessage[]
  hasMore: boolean
  earliestSeq: number | null
  latestSeq: number | null
  hasMoreAfter?: boolean
  backstageRuns?: ChatBackstageRun[]
  backstageTail?: StoredChatMessage
}

/** Visible conversation row with its per-conversation `seq`. */
export interface VisibleConversationMessageRow {
  seq: number
  message: StoredChatMessage
}

interface MetaJson {
  model?: ChatModelRef
  mode?: ChatBehavior
  providerFingerprint?: string
  source?: ChatMessage['source']
  peer?: ChatMessage['peer']
  routineRun?: ChatMessage['routineRun']
  decisionAnswers?: ChatMessage['decisionAnswers']
  botName?: string
  finishReason?: string
  usage?: StoredChatUsage
  error?: string
  errorCode?: ChatMessage['errorCode']
  responseDurationMs?: number
  internal?: boolean
  space?: ChatMessage['space']
  mergedTasks?: ChatMessage['mergedTasks']
  /** Execution scope; absent = main conversation (legacy). */
  executionScope?: ChatExecutionScope
  /** Code review report carried by a `review-report` message. */
  review?: unknown
  memoryContext?: ChatMessage['memoryContext']
  steering?: ChatMessage['steering']
  contextSnapshot?: ChatMessage['contextSnapshot']
  compactionProgress?: ChatMessage['compactionProgress']
}

function parseSteering(raw: unknown): ChatMessage['steering'] | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const value = raw as Record<string, unknown>
  if (value.status === 'queued') return { status: 'queued' }
  if (value.status === 'failed') {
    return {
      status: 'failed',
      ...(value.unconfirmed === true ? { unconfirmed: true as const } : {}),
    }
  }
  if (value.status === 'consumed') {
    const assistantMessageId =
      typeof value.assistantMessageId === 'string' && value.assistantMessageId.length > 0
        ? value.assistantMessageId.slice(0, 200)
        : undefined
    const afterPartId =
      value.afterPartId === null
        ? null
        : typeof value.afterPartId === 'string' && value.afterPartId.length > 0
          ? value.afterPartId.slice(0, 200)
          : undefined
    return {
      status: 'consumed',
      ...(assistantMessageId ? { assistantMessageId } : {}),
      ...(afterPartId !== undefined ? { afterPartId } : {}),
    }
  }
  return undefined
}

function parseMemoryContext(raw: unknown): ChatMessage['memoryContext'] | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const value = raw as Record<string, unknown>
  if (typeof value.revision !== 'string' || !Array.isArray(value.sources)) return undefined
  const sources = value.sources.slice(0, 10).flatMap((source) => {
    if (!source || typeof source !== 'object' || Array.isArray(source)) return []
    const item = source as Record<string, unknown>
    if (
      (item.kind !== 'local' && item.kind !== 'shared') ||
      typeof item.id !== 'string' ||
      typeof item.title !== 'string'
    )
      return []
    return [
      {
        kind: item.kind as 'local' | 'shared',
        id: item.id.slice(0, 500),
        title: item.title.slice(0, 500),
        ...(typeof item.repo === 'string' ? { repo: item.repo.slice(0, 2_000) } : {}),
        ...(typeof item.path === 'string' ? { path: item.path.slice(0, 2_000) } : {}),
        ...(typeof item.heading === 'string' ? { heading: item.heading.slice(0, 500) } : {}),
        ...(typeof item.startLine === 'number' ? { startLine: item.startLine } : {}),
        ...(typeof item.endLine === 'number' ? { endLine: item.endLine } : {}),
      },
    ]
  })
  return {
    revision: value.revision.slice(0, 200),
    sources,
    ...(typeof value.degradedReason === 'string' ? { degradedReason: value.degradedReason.slice(0, 500) } : {}),
  }
}

function parseExecutionScope(raw: unknown): ChatExecutionScope | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const scope = raw as Record<string, unknown>
  if (scope.kind === 'conversation') return { kind: 'conversation' }
  // Summary of a removed review loop (older conversations) and code review reports: outside main context and the
  // resume boundary. Deliberately lenient — degrading to main-context (undefined) would reintroduce contamination;
  // kind alone suffices for exclusion.
  if (scope.kind === 'review-summary') {
    return {
      kind: 'review-summary',
      loopId: typeof scope.loopId === 'string' ? scope.loopId : '',
    }
  }
  if (scope.kind === 'review-report') {
    return {
      kind: 'review-report',
      reviewId: typeof scope.reviewId === 'string' ? scope.reviewId : '',
    }
  }
  if (scope.kind === 'person-note') {
    return {
      kind: 'person-note',
      turnMessageId: typeof scope.turnMessageId === 'string' ? scope.turnMessageId : '',
    }
  }
  if (scope.kind === 'host') {
    return typeof scope.executionId === 'string' && scope.executionId
      ? { kind: 'host', executionId: scope.executionId }
      : undefined
  }
  if (scope.kind !== 'review-loop') return undefined
  const executionId = typeof scope.executionId === 'string' ? scope.executionId : ''
  const loopId = typeof scope.loopId === 'string' ? scope.loopId : ''
  const iteration =
    typeof scope.iteration === 'number' && Number.isFinite(scope.iteration) ? Math.floor(scope.iteration) : 0
  const maxIterations =
    typeof scope.maxIterations === 'number' && Number.isFinite(scope.maxIterations)
      ? Math.floor(scope.maxIterations)
      : 0
  if (!executionId || !loopId || iteration < 1 || maxIterations < 1) return undefined
  return { kind: 'review-loop', executionId, loopId, iteration, maxIterations }
}

function reviewLoopMetaOf(scope: ChatExecutionScope | undefined): ChatReviewLoopMeta | undefined {
  if (scope?.kind !== 'review-loop') return undefined
  return {
    loopId: scope.loopId,
    executionId: scope.executionId,
    iteration: scope.iteration,
    maxIterations: scope.maxIterations,
  }
}

/** Main-context messages (legacy or `kind: 'conversation'`). */
export function isConversationContextMessage(message: Pick<StoredChatMessage, 'executionScope'>): boolean {
  return !message.executionScope || message.executionScope.kind === 'conversation'
}

/** Isolated internal execution messages. */
export function isExecutionContextMessage(
  message: Pick<StoredChatMessage, 'executionScope'>,
  executionId: string
): boolean {
  return message.executionScope?.kind === 'review-loop' && message.executionScope.executionId === executionId
}

/** Reads meta_json usage, retaining `contextIdentity` only if a nonempty string (defensive). */
function parseStoredUsage(raw: unknown): StoredChatUsage | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const u = raw as StoredChatUsage
  if (typeof u.input !== 'number' || typeof u.output !== 'number') return undefined
  const identity = typeof u.contextIdentity === 'string' && u.contextIdentity.length > 0 ? u.contextIdentity : undefined
  // Shallow copy: do not reuse parsed object (caller may mutate); discard invalid identity.
  const { contextIdentity: _drop, ...rest } = u
  return identity ? { ...rest, contextIdentity: identity } : { ...rest }
}

interface UsageSlice {
  providerId: string
  modelId: string
  input: number
  output: number
  cacheRead: number
  cacheCreate: number
  runtimeEstimatedCostUsd?: number
  catalogInput: number
  catalogOutput: number
  catalogCacheRead: number
  catalogCacheCreate: number
  subagent: boolean
}

const tokenCount = (value: unknown): number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0

const runtimeCost = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined

function usageSlice(
  providerId: string,
  modelId: string,
  values: {
    input?: unknown
    output?: unknown
    cachedInput?: unknown
    cacheCreate?: unknown
    runtimeEstimatedCostUsd?: unknown
    catalogInput?: unknown
    catalogOutput?: unknown
    catalogCacheRead?: unknown
    catalogCacheCreate?: unknown
  },
  subagent: boolean,
  disjoint: boolean
): UsageSlice {
  const reportedInput = tokenCount(values.input)
  const reportedRead = tokenCount(values.cachedInput)
  const reportedCreate = tokenCount(values.cacheCreate)
  const cacheRead = disjoint ? reportedRead : Math.min(reportedRead, reportedInput)
  const cacheCreate = disjoint ? reportedCreate : Math.min(reportedCreate, reportedInput - cacheRead)
  return {
    providerId,
    modelId,
    input: disjoint ? reportedInput : reportedInput - cacheRead - cacheCreate,
    output: tokenCount(values.output),
    cacheRead,
    cacheCreate,
    runtimeEstimatedCostUsd: runtimeCost(values.runtimeEstimatedCostUsd),
    catalogInput: tokenCount(values.catalogInput),
    catalogOutput: tokenCount(values.catalogOutput),
    catalogCacheRead: tokenCount(values.catalogCacheRead),
    catalogCacheCreate: tokenCount(values.catalogCacheCreate),
    subagent,
  }
}

function persistedAggregate<T extends ChatModelUsage | ChatPerModelUsage>(usage: T): T {
  if (usage.runtimeEstimatedCostUsd != null) return usage
  const copy = { ...usage }
  delete copy.catalogInput
  delete copy.catalogOutput
  delete copy.catalogCacheRead
  delete copy.catalogCacheCreate
  return copy
}

/** Expands persisted envelope into provider+model slices without duplicating `sub*` totals. */
function usageSlices(usage: StoredChatUsage | ChatUsage, parent: ChatModelRef): UsageSlice[] {
  const disjoint = usage.usageVersion === 2
  const slices = [usageSlice(parent.providerId, parent.modelId, usage, false, disjoint)]
  const subTotal = usageSlice(
    parent.providerId,
    parent.modelId,
    {
      input: usage.subInput,
      output: usage.subOutput,
      cachedInput: usage.subCachedInput,
      cacheCreate: usage.subCacheCreate,
    },
    true,
    disjoint
  )
  const detailed = Array.isArray(usage.subagentUsage)
    ? usage.subagentUsage.filter(
        (u) => u && typeof u.providerId === 'string' && !!u.providerId && typeof u.modelId === 'string' && !!u.modelId
      )
    : []
  const detailedTotal = { input: 0, output: 0, cacheRead: 0, cacheCreate: 0 }
  for (const u of detailed) {
    const slice = usageSlice(u.providerId, u.modelId, u, true, true)
    slices.push(slice)
    detailedTotal.input += slice.input
    detailedTotal.output += slice.output
    detailedTotal.cacheRead += slice.cacheRead
    detailedTotal.cacheCreate += slice.cacheCreate
  }

  // Detailed breakdown replaces its covered portion; any envelope residual stays on the parent model.
  // Preserves partial records without duplicating complete breakdowns or trusting smaller corrupt totals.
  const residual: UsageSlice = {
    ...subTotal,
    input: Math.max(0, subTotal.input - detailedTotal.input),
    output: Math.max(0, subTotal.output - detailedTotal.output),
    cacheRead: Math.max(0, subTotal.cacheRead - detailedTotal.cacheRead),
    cacheCreate: Math.max(0, subTotal.cacheCreate - detailedTotal.cacheCreate),
  }
  if (residual.input || residual.output || residual.cacheRead || residual.cacheCreate) slices.push(residual)
  return slices
}

function addHistoryUsage(byModel: Map<string, ChatPerModelUsage>, usage: StoredChatUsage, parent: ChatModelRef): void {
  for (const slice of usageSlices(usage, parent)) {
    const key = `${slice.providerId}\0${slice.modelId}`
    const agg =
      byModel.get(key) ??
      ({
        providerId: slice.providerId || null,
        modelId: slice.modelId || null,
        input: 0,
        output: 0,
        cachedInput: 0,
        cacheCreate: 0,
        subInput: 0,
        subOutput: 0,
        subCachedInput: 0,
        subCacheCreate: 0,
        catalogInput: 0,
        catalogOutput: 0,
        catalogCacheRead: 0,
        catalogCacheCreate: 0,
      } satisfies ChatPerModelUsage)
    if (slice.subagent) {
      agg.subInput += slice.input
      agg.subOutput += slice.output
      agg.subCachedInput += slice.cacheRead
      agg.subCacheCreate += slice.cacheCreate
    } else {
      agg.input += slice.input
      agg.output += slice.output
      agg.cachedInput += slice.cacheRead
      agg.cacheCreate += slice.cacheCreate
    }
    if (slice.runtimeEstimatedCostUsd != null) {
      agg.runtimeEstimatedCostUsd = (agg.runtimeEstimatedCostUsd ?? 0) + slice.runtimeEstimatedCostUsd
      agg.catalogInput = (agg.catalogInput ?? 0) + slice.catalogInput
      agg.catalogOutput = (agg.catalogOutput ?? 0) + slice.catalogOutput
      agg.catalogCacheRead = (agg.catalogCacheRead ?? 0) + slice.catalogCacheRead
      agg.catalogCacheCreate = (agg.catalogCacheCreate ?? 0) + slice.catalogCacheCreate
    } else {
      agg.catalogInput = (agg.catalogInput ?? 0) + slice.input
      agg.catalogOutput = (agg.catalogOutput ?? 0) + slice.output
      agg.catalogCacheRead = (agg.catalogCacheRead ?? 0) + slice.cacheRead
      agg.catalogCacheCreate = (agg.catalogCacheCreate ?? 0) + slice.cacheCreate
    }
    byModel.set(key, agg)
  }
}

function parsePeerOrigin(raw: unknown): ChatMessage['peer'] | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const value = raw as Record<string, unknown>
  const text = (key: string, max: number) =>
    typeof value[key] === 'string' && value[key] ? (value[key] as string).slice(0, max) : null
  const messageId = text('messageId', 200)
  const fromConversationId = text('fromConversationId', 300)
  const kind = value.kind
  const batch =
    kind === 'result' && Array.isArray(value.batch)
      ? value.batch.slice(0, 20).flatMap((item) => {
          if (
            !item ||
            typeof item !== 'object' ||
            typeof item.messageId !== 'string' ||
            typeof item.fromConversationId !== 'string' ||
            typeof item.fromConversationName !== 'string' ||
            typeof item.taskKey !== 'string'
          )
            return []
          return [
            {
              messageId: item.messageId.slice(0, 200),
              fromConversationId: item.fromConversationId.slice(0, 300),
              fromConversationName: item.fromConversationName.slice(0, 200),
              taskKey: item.taskKey.slice(0, 300),
            },
          ]
        })
      : []
  if (!messageId || !fromConversationId || (kind !== 'message' && kind !== 'report' && kind !== 'result'))
    return undefined
  return {
    messageId,
    fromConversationId,
    fromConversationName: text('fromConversationName', 200) ?? '',
    ...(batch.length > 1 ? { batch } : {}),
    kind,
  }
}

function parseRoutineRunMeta(raw: unknown): ChatRoutineRunMeta | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const value = raw as Record<string, unknown>
  if (
    typeof value.routineId !== 'string' ||
    typeof value.runId !== 'string' ||
    typeof value.title !== 'string' ||
    typeof value.instruction !== 'string' ||
    !value.schedule ||
    typeof value.schedule !== 'object' ||
    (value.trigger !== 'schedule' && value.trigger !== 'manual' && value.trigger !== 'late') ||
    typeof value.scheduledAt !== 'number' ||
    typeof value.startedAt !== 'number' ||
    typeof value.hasPreviousReport !== 'boolean'
  ) {
    return undefined
  }
  return {
    routineId: value.routineId,
    runId: value.runId,
    title: value.title,
    instruction: value.instruction,
    schedule: value.schedule as ChatRoutineRunMeta['schedule'],
    trigger: value.trigger,
    scheduledAt: value.scheduledAt,
    startedAt: value.startedAt,
    hasPreviousReport: value.hasPreviousReport,
  }
}

function rowToMessage(r: any): StoredChatMessage {
  let meta: MetaJson = {}
  try {
    meta = r.meta_json ? JSON.parse(r.meta_json) : {}
  } catch {
    meta = {}
  }
  const executionScope = parseExecutionScope(meta.executionScope)
  const reviewLoop = reviewLoopMetaOf(executionScope)
  const memoryContext = parseMemoryContext(meta.memoryContext)
  const source =
    meta.source === 'maestrly-review' ||
    meta.source === 'conversation-dispatch' ||
    meta.source === 'conversation-message' ||
    meta.source === 'routine-run' ||
    meta.source === 'maestro-decision'
      ? meta.source
      : undefined
  const peer = source === 'conversation-message' ? parsePeerOrigin(meta.peer) : undefined
  const routineRun = source === 'routine-run' ? parseRoutineRunMeta(meta.routineRun) : undefined
  const decisionAnswers = parseChatDecisionAnswers(meta.decisionAnswers)
  const review = source === 'maestrly-review' ? parseChatReviewReport(meta.review) : undefined
  const mode = isChatBehavior(meta.mode) ? meta.mode : undefined
  const steering = parseSteering(meta.steering)
  const mergedTasks = Array.isArray(meta.mergedTasks)
    ? meta.mergedTasks.filter((key): key is string => typeof key === 'string').slice(0, 1_000)
    : []
  return {
    id: r.id,
    conversationId: r.conversation_id,
    role: r.role === 'assistant' ? 'assistant' : 'user',
    parts: parseParts(r.parts_json ?? '[]'),
    model: meta.model,
    ...(mode ? { mode } : {}),
    // Defensive: non-string or empty/corrupt value is absent (untrusted origin).
    ...(typeof meta.providerFingerprint === 'string' && meta.providerFingerprint.length > 0
      ? { providerFingerprint: meta.providerFingerprint }
      : {}),
    ...(source ? { source } : {}),
    ...(peer ? { peer } : {}),
    ...(routineRun ? { routineRun } : {}),
    ...(decisionAnswers ? { decisionAnswers } : {}),
    ...(typeof meta.botName === 'string' && meta.botName ? { botName: meta.botName.slice(0, 160) } : {}),
    finishReason: meta.finishReason,
    usage: parseStoredUsage(meta.usage),
    contextSnapshot: parseContextSnapshot(meta.contextSnapshot),
    compactionProgress: parseCompactionProgress(meta.compactionProgress),
    error: meta.error,
    errorCode: meta.errorCode,
    ...(typeof meta.responseDurationMs === 'number' ? { responseDurationMs: meta.responseDurationMs } : {}),
    ...(meta.internal ? { internal: true } : {}),
    ...(meta.space === 'backstage' ? { space: 'backstage' as const } : {}),
    ...(mergedTasks.length ? { mergedTasks } : {}),
    ...(executionScope ? { executionScope } : {}),
    ...(reviewLoop ? { reviewLoop } : {}),
    ...(review ? { review } : {}),
    ...(memoryContext ? { memoryContext } : {}),
    ...(steering ? { steering } : {}),
    createdAt: r.created_at,
  }
}

function metaOf(m: StoredChatMessage): string {
  const meta: MetaJson = {}
  if (m.model) meta.model = m.model
  if (isChatBehavior(m.mode)) meta.mode = m.mode
  if (typeof m.providerFingerprint === 'string' && m.providerFingerprint.length > 0) {
    meta.providerFingerprint = m.providerFingerprint
  }
  if (m.source) meta.source = m.source
  if (m.peer) meta.peer = m.peer
  if (m.routineRun) meta.routineRun = m.routineRun
  if (m.decisionAnswers?.length) meta.decisionAnswers = m.decisionAnswers
  if (m.botName) meta.botName = m.botName.slice(0, 160)
  if (m.finishReason) meta.finishReason = m.finishReason
  if (m.usage) meta.usage = m.usage
  if (m.contextSnapshot) meta.contextSnapshot = m.contextSnapshot
  if (m.compactionProgress) meta.compactionProgress = m.compactionProgress
  if (m.error) meta.error = m.error
  if (m.errorCode) meta.errorCode = m.errorCode
  if (typeof m.responseDurationMs === 'number') meta.responseDurationMs = m.responseDurationMs
  if (m.internal) meta.internal = true
  if (m.space === 'backstage') meta.space = 'backstage'
  if (m.mergedTasks?.length) meta.mergedTasks = m.mergedTasks
  if (m.executionScope) meta.executionScope = m.executionScope
  else if (m.reviewLoop) {
    meta.executionScope = {
      kind: 'review-loop',
      executionId: m.reviewLoop.executionId,
      loopId: m.reviewLoop.loopId,
      iteration: m.reviewLoop.iteration,
      maxIterations: m.reviewLoop.maxIterations,
    }
  }
  if (m.review) meta.review = m.review
  const steering = parseSteering(m.steering)
  if (steering) meta.steering = steering
  const memoryContext = parseMemoryContext(m.memoryContext)
  if (memoryContext) {
    // Sanitize at the write boundary too. TypeScript callers are not the only possible runtime source, and
    // retrieved content must never reach meta_json even if an untyped adapter adds extra source fields.
    meta.memoryContext = memoryContext
  }
  return JSON.stringify(meta)
}

/** Next monotonic conversation seq. */
function nextSeq(conversationId: string): number {
  const r = getDb()
    .prepare('SELECT COALESCE(MAX(seq), -1) + 1 AS n FROM chat_messages WHERE conversation_id = ?')
    .get(conversationId) as { n: number }
  return r.n
}

const checkpointText = new CheckpointToolText()
let checkpointDb: ReturnType<typeof getDb> | undefined
// Includes conversation and workspace cascades as well as ordinary message deletion.
onEphemeralImageConversationCleanup(() => checkpointText.clear())

/**
 * Tool image bytes live outside SQLite. Keep this last line of defence so a future adapter cannot
 * accidentally put a data URL/base64 field into `parts_json`, even if it arrives through an untyped runtime.
 */
function persistedPartsJson(parts: MessagePart[], cache?: CheckpointToolText): string {
  const projected = parts.map((part) => {
    if (part.type !== 'tool') return part
    const state = part.state
    if (state.status === 'error') {
      const error = sanitizeToolOutputForPersistence(state.error)
      return {
        ...part,
        state: {
          ...state,
          error: clipPersistedToolOutput(typeof error === 'string' ? error : error.text),
        },
      }
    }
    if (state.status === 'denied') {
      if (!state.reason) return part
      const reason = sanitizeToolOutputForPersistence(state.reason)
      return {
        ...part,
        state: {
          ...state,
          reason: typeof reason === 'string' ? clipPersistedToolOutput(reason) : reason.text,
        },
      }
    }
    if (state.status !== 'completed' && state.status !== 'running') return part
    const output = state.output
    if (output === undefined) return part
    const value = typeof output === 'string' ? output : output.text
    const text =
      cache && state.status === 'completed'
        ? cache.project(value)
        : clipPersistedToolOutput(sanitizeToolTextForPersistence(value))
    return {
      ...part,
      state: { ...state, output: typeof output === 'string' ? text : { text, ...sanitizeToolOutputMetadata(output) } },
    }
  })
  return JSON.stringify(projected)
}

function toolImageRefsFromParts(parts: MessagePart[]): Set<string> {
  const refs = new Set<string>()
  for (const part of parts) {
    if (part.type !== 'tool' || (part.state.status !== 'completed' && part.state.status !== 'running')) continue
    for (const image of toolOutputImages(part.state.output)) {
      if (typeof image.id === 'string') refs.add(image.id)
    }
    for (const media of toolOutputMedia(part.state.output)) {
      if (typeof media.id === 'string') refs.add(media.id)
    }
  }
  return refs
}

function toolImageRefsFromRows(rows: Array<{ parts_json: string | null }>): Set<string> {
  const refs = new Set<string>()
  for (const row of rows) {
    for (const ref of toolImageRefsFromParts(parseParts(row.parts_json ?? '[]'))) refs.add(ref)
  }
  return refs
}

function toolImageRefsFromJson(value: unknown, refs = new Set<string>()): Set<string> {
  if (Array.isArray(value)) {
    for (const entry of value) toolImageRefsFromJson(entry, refs)
    return refs
  }
  if (!value || typeof value !== 'object') return refs
  const candidate = value as Record<string, unknown>
  if (Array.isArray(candidate.images)) {
    for (const image of candidate.images) {
      if (
        image &&
        typeof image === 'object' &&
        typeof (image as { id?: unknown }).id === 'string' &&
        (image as { id: string }).id.startsWith('tool-image:')
      ) {
        refs.add((image as { id: string }).id)
      }
    }
  }
  if (Array.isArray(candidate.media)) {
    for (const item of candidate.media) {
      if (
        item &&
        typeof item === 'object' &&
        typeof (item as { id?: unknown }).id === 'string' &&
        (item as { id: string }).id.startsWith('tool-media:')
      ) {
        refs.add((item as { id: string }).id)
      }
    }
  }
  for (const entry of Object.values(candidate)) toolImageRefsFromJson(entry, refs)
  return refs
}

function toolImageRefsFromJsonText(value: string | null): Set<string> {
  if (!value) return new Set<string>()
  try {
    return toolImageRefsFromJson(JSON.parse(value))
  } catch {
    return new Set<string>()
  }
}

function jsonTextContainsToolImage(value: string | null, imageId: string): boolean {
  return !!value && toolImageRefsFromJsonText(value).has(imageId)
}

function inferenceStateContainsToolImage(value: string | null, toolPartId: string, imageId: string): boolean {
  if (!value) return false
  try {
    const parsed = JSON.parse(value) as { ledger?: { entries?: unknown } }
    if (!Array.isArray(parsed?.ledger?.entries)) return false
    return parsed.ledger.entries.some((entry) => {
      if (!entry || typeof entry !== 'object') return false
      const candidate = entry as {
        type?: unknown
        toolCallId?: unknown
        output?: unknown
      }
      return (
        candidate.type === 'tool-result' &&
        candidate.toolCallId === toolPartId &&
        toolImageRefsFromJson(candidate.output).has(imageId)
      )
    })
  } catch {
    return false
  }
}

function mergeToolImageRefs(target: Set<string>, source: ReadonlySet<string>): void {
  for (const ref of source) target.add(ref)
}

function toolImageRefsFromMessageSidecars(messageIds: readonly string[]): Set<string> {
  const refs = new Set<string>()
  const db = getDb()
  for (let offset = 0; offset < messageIds.length; offset += 500) {
    const chunk = messageIds.slice(offset, offset + 500)
    const placeholders = chunk.map(() => '?').join(', ')
    const toolRows = db
      .prepare(`SELECT output_json FROM chat_tool_executions WHERE message_id IN (${placeholders})`)
      .all(...chunk) as Array<{ output_json: string | null }>
    for (const row of toolRows) mergeToolImageRefs(refs, toolImageRefsFromJsonText(row.output_json))
    const inferenceRows = db
      .prepare(`SELECT state_json FROM chat_inference_state WHERE message_id IN (${placeholders})`)
      .all(...chunk) as Array<{ state_json: string | null }>
    for (const row of inferenceRows) mergeToolImageRefs(refs, toolImageRefsFromJsonText(row.state_json))
  }
  return refs
}

function toolImageRefsFromMessageRows(rows: Array<{ id: string; parts_json: string | null }>): Set<string> {
  const refs = toolImageRefsFromRows(rows)
  mergeToolImageRefs(refs, toolImageRefsFromMessageSidecars(rows.map((row) => row.id)))
  return refs
}

function persistedToolImageRefs(): Set<string> {
  const rows = getDb().prepare('SELECT id, parts_json FROM chat_messages').all() as Array<{
    id: string
    parts_json: string | null
  }>
  return toolImageRefsFromMessageRows(rows)
}

function releaseRemovedToolImageRefs(refs: ReadonlySet<string>): void {
  if (refs.size === 0) return
  const persisted = persistedToolImageRefs()
  releaseUnreferencedEphemeralToolImages(refs, persisted)
  releaseUnreferencedEphemeralToolMedia(refs, persisted)
}

/**
 * Verifies that a tool-image handle is owned by the exact message/tool part requested at the IPC boundary.
 * Message parts are the normal source; provider-native OpenAI checkpoints are accepted only when their sidecar
 * row is tied to the same message and tool call. The lookup deliberately returns a boolean so no persisted
 * output metadata crosses into the renderer.
 */
export function hasChatToolImageOwner(
  conversationId: string,
  messageId: string,
  toolPartId: string,
  imageId: string
): boolean {
  if (!conversationId || !messageId || !toolPartId || !imageId) return false
  const db = getDb()
  const message = db
    .prepare('SELECT parts_json FROM chat_messages WHERE id = ? AND conversation_id = ?')
    .get(messageId, conversationId) as { parts_json?: string | null } | undefined
  if (!message) return false

  const part = parseParts(message.parts_json ?? '[]').find(
    (candidate): candidate is Extract<MessagePart, { type: 'tool' }> =>
      candidate.type === 'tool' && (candidate.id === toolPartId || candidate.toolCallId === toolPartId)
  )
  if (
    part &&
    (part.state.status === 'running' || part.state.status === 'completed') &&
    toolOutputImages(part.state.output).some((image) => image.id === imageId)
  ) {
    return true
  }

  // OpenAI's native execution checkpoint can be newer than, or intentionally separate from, the visual part.
  // Bind the sidecar lookup to both the message and call id; never accept an image found anywhere in the DB.
  const execution = db
    .prepare(
      `SELECT status, output_json
       FROM chat_tool_executions
       WHERE conversation_id = ? AND message_id = ? AND call_id = ?`
    )
    .get(conversationId, messageId, toolPartId) as { status?: unknown; output_json?: string | null } | undefined
  if (
    execution &&
    (execution.status === 'running' || execution.status === 'completed') &&
    jsonTextContainsToolImage(execution.output_json ?? null, imageId)
  ) {
    return true
  }

  const inference = db.prepare('SELECT state_json FROM chat_inference_state WHERE message_id = ?').get(messageId) as
    | { state_json?: string | null }
    | undefined
  return inferenceStateContainsToolImage(inference?.state_json ?? null, toolPartId, imageId)
}

/**
 * Inserts OR updates a message (idempotent by ID). First write allocates `seq`; updates
 * preserve existing `seq` (replace only parts/meta), allowing assistant persistence at every streaming
 * checkpoint without reordering history.
 */
export function upsertChatMessage(m: StoredChatMessage): void {
  const started = performance.now()
  try {
    writeChatMessage(m)
  } finally {
    recordOperationDuration('chatPersist', performance.now() - started)
  }
}

function writeChatMessage(m: StoredChatMessage): void {
  const db = getDb()
  if (checkpointDb !== db) {
    checkpointText.clear()
    checkpointDb = db
  }
  const existing = db.prepare('SELECT seq, conversation_id FROM chat_messages WHERE id = ?').get(m.id) as
    | { seq: number; conversation_id: string }
    | undefined
  const seq = existing ? existing.seq : nextSeq(m.conversationId)
  // An update never moves a row: the conversation that owns it is the one whose row changes.
  const owner = existing ? existing.conversation_id : m.conversationId
  noteHistoryStatsWrite(owner, seq)
  // A message back under the id of a billed, deleted one: the ledger row has a message again, in whichever
  // conversation it bills.
  if (!existing && historyStatsOrphans.size) {
    const billed = db.prepare('SELECT conversation_id FROM chat_usage_ledger WHERE message_id = ?').get(m.id) as
      | { conversation_id: string | null }
      | undefined
    if (billed?.conversation_id) noteHistoryStatsLedger(billed.conversation_id)
  }
  db.prepare(
    `INSERT INTO chat_messages (id, conversation_id, role, parts_json, meta_json, seq, created_at)
     VALUES (@id, @conversationId, @role, @parts, @meta, @seq, @createdAt)
     ON CONFLICT(id) DO UPDATE SET parts_json = excluded.parts_json, meta_json = excluded.meta_json`
  ).run({
    id: m.id,
    conversationId: m.conversationId,
    role: m.role,
    parts: persistedPartsJson(m.parts, checkpointText),
    meta: metaOf(m),
    seq,
    createdAt: m.createdAt,
  })
  noteContextWrite(owner, m.parts)
}

/** Reads ONE message by ID + conversation; null if absent (clear/delete/truncate). */
export function getChatMessage(conversationId: string, messageId: string): StoredChatMessage | null {
  const row = getDb()
    .prepare('SELECT * FROM chat_messages WHERE id = ? AND conversation_id = ?')
    .get(messageId, conversationId) as any
  return row ? (rowToMessage(row) as StoredChatMessage) : null
}

/**
 * UPDATE-only parts for an EXISTING message: never inserts. Used by post-turn enrichment
 * (background image descriptions) — if row disappeared (clear/delete/truncate) or belongs elsewhere,
 * do nothing and return false instead of resurrecting the bubble.
 */
export function updateChatMessageParts(conversationId: string, messageId: string, parts: MessagePart[]): boolean {
  const result = getDb()
    .prepare('UPDATE chat_messages SET parts_json = ? WHERE id = ? AND conversation_id = ?')
    .run(persistedPartsJson(parts), messageId, conversationId)
  if (result.changes <= 0) return false
  noteContextWrite(conversationId, parts)
  noteHistoryStatsWrite(conversationId, getMessageSeq(messageId))
  invalidateBackgroundCompaction(conversationId)
  return true
}

/** Conversation messages in seq ASC order. INTERNAL to main (StoredChatMessage) — project for IPC. */
export function listChatMessages(conversationId: string): StoredChatMessage[] {
  return (
    getDb()
      .prepare('SELECT * FROM chat_messages WHERE conversation_id = ? ORDER BY seq ASC')
      .all(conversationId) as any[]
  ).map(rowToMessage)
}

/**
 * SQL predicate: MAIN-context message (legacy without executionScope OR kind=conversation).
 * Excludes isolated internal-turn messages. NULL/invalid meta_json DEGRADES to legacy main-context — store
 * parses corruption defensively, so SQL predicates must not throw `malformed JSON`.
 */
const CONVERSATION_CONTEXT_SQL = `(json_valid(meta_json) <> 1
  OR json_extract(meta_json, '$.executionScope.kind') IS NULL
  OR json_extract(meta_json, '$.executionScope.kind') = 'conversation')`

/**
 * Hidden orchestration messages are never part of the visible conversation (reviewer brief, bot transcript).
 *
 * Unlike the local runner predicate, malformed non-empty metadata fails closed here: it cannot prove that
 * a row is a legacy/main-context message without risking that an internal or isolated message is exposed.
 * SQL NULL and empty metadata remain the explicitly supported legacy representation.
 */
const VISIBLE_MESSAGE_SQL = `(
  meta_json IS NULL
  OR trim(meta_json) = ''
  OR (
    json_valid(meta_json) = 1
    AND (
      json_extract(meta_json, '$.executionScope.kind') IS NULL
      OR json_extract(meta_json, '$.executionScope.kind') = 'conversation'
    )
    AND COALESCE(json_extract(meta_json, '$.internal'), 0) <> 1
  )
)`

/**
 * SQL predicate: ISOLATED execution message (review-loop). Invalid meta_json NEVER matches —
 * `json_valid` prevents json_extract `malformed JSON` and avoids classifying corruption as a round.
 */
const EXECUTION_SCOPE_REVIEW_LOOP_SQL = `json_valid(meta_json) = 1
  AND json_extract(meta_json, '$.executionScope.kind') = 'review-loop'`

/**
 * Reusable main-context transcript (manual turns + legacy).
 * Excludes isolated review-loop execution messages.
 */
export function listConversationContextMessages(conversationId: string): StoredChatMessage[] {
  return (
    getDb()
      .prepare(
        `SELECT * FROM chat_messages
         WHERE conversation_id = ? AND ${CONVERSATION_CONTEXT_SQL}
         ORDER BY seq ASC`
      )
      .all(conversationId) as any[]
  ).map(rowToMessage)
}

/**
 * Code review receipts the person sent to the agent whose report has not reached the model yet, oldest first. The next
 * message the person sends carries them, once.
 */
export function listUndeliveredReviewReports(conversationId: string, limit = 3): StoredChatMessage[] {
  return (
    getDb()
      .prepare(
        `SELECT * FROM chat_messages
         WHERE conversation_id = @conversationId
           AND json_valid(meta_json) = 1
           AND json_extract(meta_json, '$.executionScope.kind') = 'review-report'
           AND json_extract(meta_json, '$.review.target') = 'code'
           AND json_extract(meta_json, '$.review.handoff.state') = 'sent'
           AND json_extract(meta_json, '$.review.handoff.deliveredAt') IS NULL
         ORDER BY seq ASC
         LIMIT @limit`
      )
      .all({ conversationId, limit }) as any[]
  ).map(rowToMessage)
}

/** Visible conversation rows in order. The caller must still sanitize parts before they leave the store. */
export function listVisibleConversationMessages(conversationId: string): VisibleConversationMessageRow[] {
  const rows = getDb()
    .prepare(
      `SELECT * FROM chat_messages
       WHERE conversation_id = ? AND ${VISIBLE_MESSAGE_SQL}
       ORDER BY seq ASC`
    )
    .all(conversationId) as any[]
  return rows.map((row) => ({
    seq: row.seq as number,
    message: rowToMessage(row),
  }))
}

/**
 * Highest visible `seq` in a conversation, bounding a paginated read.
 *
 * `seq` starts at zero, so a conversation with nothing visible answers -1: a ceiling that matches no
 * row, rather than one that would include the first message of a chat that has none to give.
 */
export function latestVisibleConversationSeq(conversationId: string): number {
  const row = getDb()
    .prepare(
      `SELECT MAX(seq) AS seq FROM chat_messages
       WHERE conversation_id = ? AND ${VISIBLE_MESSAGE_SQL}`
    )
    .get(conversationId) as { seq: number | null } | undefined
  return row?.seq === null || row?.seq === undefined ? -1 : Number(row.seq)
}

/**
 * One page of visible conversation rows, in order, bounded above so later messages cannot shift it.
 *
 * `seq` is monotonic per conversation, so it orders rows that share a timestamp and survives restarts.
 * The caller asks for one row more than it needs to learn whether another page exists, and must still
 * sanitize the parts before anything leaves this computer.
 */
export function listVisibleConversationMessagePage(
  conversationId: string,
  afterSeq: number,
  throughSeq: number,
  limit: number
): VisibleConversationMessageRow[] {
  const rows = getDb()
    .prepare(
      `SELECT * FROM chat_messages
       WHERE conversation_id = ? AND seq > ? AND seq <= ? AND ${VISIBLE_MESSAGE_SQL}
       ORDER BY seq ASC
       LIMIT ?`
    )
    .all(conversationId, afterSeq, throughSeq, Math.max(0, Math.floor(limit))) as any[]
  return rows.map((row) => ({
    seq: row.seq as number,
    message: rowToMessage(row),
  }))
}

/**
 * Transcript of ONE isolated review-loop execution. Only that iteration's messages.
 */
export function listExecutionContextMessages(
  conversationId: string,
  executionId: string,
  opts?: { throughSeq?: number }
): StoredChatMessage[] {
  if (!executionId) return []
  return (
    getDb()
      .prepare(
        `SELECT * FROM chat_messages
         WHERE conversation_id = ? AND seq <= ?
           AND ${EXECUTION_SCOPE_REVIEW_LOOP_SQL}
           AND json_extract(meta_json, '$.executionScope.executionId') = ?
         ORDER BY seq ASC`
      )
      .all(conversationId, opts?.throughSeq ?? Number.MAX_SAFE_INTEGER, executionId) as any[]
  ).map(rowToMessage)
}

/**
 * SINGLE source of model-bound turn context (ALL runners, BYOK and native): isolated
 * review-loop → only that execution's messages; normal/main turn → main context
 * (legacy + kind=conversation, WITHOUT isolated rounds), from its last portable compaction marker on.
 * UI/audit/billing still use `listChatMessages` — nothing here changes renderer visibility or billing.
 */
export function runnerContextHistory(
  conversationId: string,
  opts: {
    ephemeralSession?: boolean
    executionScope?: ChatExecutionScope
    /** Last row available at turn entry, when reading after the assistant started streaming. */
    throughSeq?: number
  } = {}
): StoredChatMessage[] {
  if (opts.ephemeralSession && opts.executionScope?.kind === 'review-loop') {
    return listExecutionContextMessages(conversationId, opts.executionScope.executionId, opts)
  }
  return listActiveConversationContextMessages(conversationId, opts)
}

/** Whether the conversation has any main-context message. */
export function hasConversationContextMessages(conversationId: string): boolean {
  return !!getDb()
    .prepare(`SELECT 1 FROM chat_messages WHERE conversation_id = ? AND ${CONVERSATION_CONTEXT_SQL} LIMIT 1`)
    .get(conversationId)
}

/**
 * Per conversation, where its newest portable compaction marker was last found: the message holding it (null without
 * one), every row below `checkedBelow` checked. A hint only: the message is checked again before each use, and a write
 * holding a compaction drops it.
 */
interface MarkerHint {
  markerId: string | null
  markerSeq: number
  checkedBelow: number
}
/** Where each conversation's model context starts: main-context rows, its newest message set apart. */
const contextStarts = new Map<string, MarkerHint>()
/** The newest marker among every row of each conversation. */
const newestMarkers = new Map<string, MarkerHint>()

/** Conversations whose read shortcuts are kept: the least recently kept go first. */
const KEPT_CONVERSATIONS = 256
function keep<V>(map: Map<string, V>, conversationId: string, value: V): void {
  map.delete(conversationId)
  map.set(conversationId, value)
  if (map.size > KEPT_CONVERSATIONS) map.delete(map.keys().next().value as string)
}

/** A write whose parts hold a compaction may move where the newest marker is, even into an older message. */
function noteContextWrite(conversationId: string, parts: readonly MessagePart[]): void {
  if (!parts.some((part) => part.type === 'compaction')) return
  contextStarts.delete(conversationId)
  newestMarkers.delete(conversationId)
}

type MarkerRow = {
  id: string
  seq: number
  size: number
  parts_json: string | null
}
const markerFound = (row: MarkerRow | undefined) =>
  row && parseParts(row.parts_json ?? '[]').some(isPortableCompactionMarker)
    ? { id: row.id, seq: Number(row.seq), size: Number(row.size) }
    : null

/** The newest message of `scope` from `fromSeq` to below `belowSeq` holding a portable compaction marker. */
function scanPortableMarker(conversationId: string, scope: string, fromSeq: number, belowSeq: number) {
  const candidate = getDb().prepare(
    `SELECT id, seq, length(parts_json) AS size, parts_json FROM chat_messages
     WHERE conversation_id = ? AND seq >= ? AND seq < ? ${scope} AND parts_json LIKE '%"type":"compaction"%'
     ORDER BY seq DESC LIMIT 1`
  )
  let before = belowSeq
  for (;;) {
    const row = candidate.get(conversationId, fromSeq, before) as MarkerRow | undefined
    if (!row) return null
    const found = markerFound(row)
    if (found) return found
    before = Number(row.seq)
  }
}

/**
 * The newest message of `scope` below `belowSeq` holding a portable compaction marker, and the length of its parts:
 * from the conversation's hint, reading only the rows it has not checked.
 */
function portableMarkerBelow(hints: Map<string, MarkerHint>, conversationId: string, scope: string, belowSeq: number) {
  let hint = hints.get(conversationId)
  let found: ReturnType<typeof markerFound> = null
  if (hint?.markerId) {
    found = markerFound(
      getDb()
        .prepare(
          `SELECT id, seq, length(parts_json) AS size, parts_json FROM chat_messages
           WHERE id = ? AND conversation_id = ? ${scope}`
        )
        .get(hint.markerId, conversationId) as MarkerRow | undefined
    )
    if (!found || found.seq !== hint.markerSeq || found.seq >= belowSeq) {
      found = null
      hint = undefined
    }
  }
  if (!hint) {
    found = scanPortableMarker(conversationId, scope, Number.MIN_SAFE_INTEGER, belowSeq)
    hint = {
      markerId: found?.id ?? null,
      markerSeq: found?.seq ?? Number.MIN_SAFE_INTEGER,
      checkedBelow: belowSeq,
    }
  } else if (belowSeq > hint.checkedBelow) {
    const newer = scanPortableMarker(conversationId, scope, hint.checkedBelow, belowSeq)
    if (newer) found = newer
    hint = {
      markerId: found?.id ?? null,
      markerSeq: found?.seq ?? Number.MIN_SAFE_INTEGER,
      checkedBelow: belowSeq,
    }
  } else if (belowSeq < hint.checkedBelow) {
    // Rows above went: those that take their seqs are checked when they come.
    hint = { ...hint, checkedBelow: belowSeq }
  }
  keep(hints, conversationId, hint)
  return found
}

/**
 * The main context a model sees, read from the message holding the last portable compaction marker on (that message
 * whole, like `activeChatContext` needs it): everything before was summarized, so `activeChatContext` of this is
 * that of `listConversationContextMessages`. The newest message never starts it: a caller that sets that message
 * apart (a turn's own message) still finds, in the rest, what it found in the whole context. Without a marker, every
 * main-context message.
 */
export function listActiveConversationContextMessages(
  conversationId: string,
  opts?: { throughSeq?: number }
): StoredChatMessage[] {
  chatStoreCachesCurrent()
  const db = getDb()
  const newest = db
    .prepare(
      `SELECT seq FROM chat_messages
       WHERE conversation_id = ? AND seq <= ? AND ${CONVERSATION_CONTEXT_SQL}
       ORDER BY seq DESC LIMIT 1`
    )
    .get(conversationId, opts?.throughSeq ?? Number.MAX_SAFE_INTEGER) as { seq: number } | undefined
  if (!newest) return []
  const topSeq = Number(newest.seq)
  const marker = portableMarkerBelow(contextStarts, conversationId, `AND ${CONVERSATION_CONTEXT_SQL}`, topSeq)
  return (
    db
      .prepare(
        `SELECT * FROM chat_messages
         WHERE conversation_id = ? AND seq BETWEEN ? AND ? AND ${CONVERSATION_CONTEXT_SQL}
         ORDER BY seq ASC`
      )
      .all(conversationId, marker?.seq ?? Number.MIN_SAFE_INTEGER, topSeq) as any[]
  ).map(rowToMessage)
}

export interface ConversationContextTurnTail {
  current: StoredChatMessage
  seq: number
  previousMessageId: string | null
}

/**
 * Newest main-context message with its `seq` and the immediately preceding main-context message's ID,
 * without scanning or parsing earlier transcript rows.
 */
export function lastConversationContextTurn(conversationId: string): ConversationContextTurnTail | null {
  const db = getDb()
  const currentRow = db
    .prepare(
      `SELECT * FROM chat_messages
       WHERE conversation_id = ? AND ${CONVERSATION_CONTEXT_SQL}
       ORDER BY seq DESC LIMIT 1`
    )
    .get(conversationId) as any
  if (!currentRow) return null
  const seq = Number(currentRow.seq)
  const previousRow = db
    .prepare(
      `SELECT id FROM chat_messages
       WHERE conversation_id = ? AND seq < ? AND ${CONVERSATION_CONTEXT_SQL}
       ORDER BY seq DESC LIMIT 1`
    )
    .get(conversationId, seq) as { id: string } | undefined
  return {
    current: rowToMessage(currentRow),
    seq,
    previousMessageId: previousRow ? String(previousRow.id) : null,
  }
}

/** A single assistant row can hold megabytes of results. Projection only needs its identity and measurements. */
export function lastConversationContextMessage(
  conversationId: string,
  opts: { metadataOnly: true }
): Omit<StoredChatMessage, 'parts'> | undefined
export function lastConversationContextMessage(conversationId: string): StoredChatMessage | undefined
export function lastConversationContextMessage(
  conversationId: string,
  opts?: { metadataOnly: true }
): Omit<StoredChatMessage, 'parts'> | undefined {
  const columns = opts?.metadataOnly ? 'id, conversation_id, role, meta_json, created_at' : '*'
  const row = getDb()
    .prepare(
      `SELECT ${columns} FROM chat_messages
       WHERE conversation_id = ? AND ${CONVERSATION_CONTEXT_SQL}
       ORDER BY seq DESC LIMIT 1`
    )
    .get(conversationId) as any
  if (!row) return undefined
  const message = rowToMessage(row)
  if (!opts?.metadataOnly) return message
  const { parts: _parts, ...metadata } = message
  return metadata
}

/** Assistant message of an isolated execution (if present). */
export function getExecutionAssistantMessage(
  conversationId: string,
  executionId: string
): StoredChatMessage | undefined {
  if (!executionId) return undefined
  const row = getDb()
    .prepare(
      `SELECT * FROM chat_messages
       WHERE conversation_id = ?
         AND role = 'assistant'
         AND ${EXECUTION_SCOPE_REVIEW_LOOP_SQL}
         AND json_extract(meta_json, '$.executionScope.executionId') = ?
       ORDER BY seq DESC LIMIT 1`
    )
    .get(conversationId, executionId) as any
  return row ? rowToMessage(row) : undefined
}

/**
 * Interrupted isolated executions (assistant without terminal outcome). Used at boot to mark
 * interrupted/process failure without fabricating success.
 */
export function listInterruptedExecutionAssistantMessages(conversationId?: string): StoredChatMessage[] {
  const params: string[] = []
  const convFilter = conversationId ? 'AND conversation_id = ?' : ''
  if (conversationId) params.push(conversationId)
  const rows = getDb()
    .prepare(
      `SELECT * FROM chat_messages
       WHERE role = 'assistant'
         AND ${EXECUTION_SCOPE_REVIEW_LOOP_SQL}
         AND (json_extract(meta_json, '$.finishReason') IS NULL OR json_extract(meta_json, '$.finishReason') = '')
         AND (json_extract(meta_json, '$.error') IS NULL OR json_extract(meta_json, '$.error') = '')
         ${convFilter}
       ORDER BY seq ASC`
    )
    .all(...params) as any[]
  return rows.map(rowToMessage)
}

/**
 * Boot/crash recovery: marks nonterminal isolated-execution assistants interrupted.
 * Preserves durable usage; NEVER fabricates success or touches main bindings. Raw `error` is audit-only —
 * renderer translates PUBLIC `errorCode` (never exposes internal codes to users).
 */
export function reconcileInterruptedExecutionMessages(conversationId?: string): number {
  const pending = listInterruptedExecutionAssistantMessages(conversationId)
  for (const message of pending) {
    upsertChatMessage({
      ...message,
      finishReason: message.finishReason || 'interrupted',
      error: message.error || 'process-interrupted',
      errorCode: message.errorCode || 'review-loop-process-interrupted',
      parts: abortOpenToolParts(message.parts),
    })
  }
  return pending.length
}

/**
 * Turns the app stopped in the middle of (a crash, a killed process): assistant messages outside review loops with no
 * outcome and a tool still waiting for its result. A tool's outcome lives only in the process that ran it, so at
 * start none of them can finish; left alone, their cards (subagents included) would spin forever. Messages with no
 * open tool are left as they are: a compaction-only message has no outcome by design.
 */
export function listInterruptedTurnAssistantMessages(conversationId?: string): StoredChatMessage[] {
  const params: string[] = []
  const convFilter = conversationId ? 'AND conversation_id = ?' : ''
  if (conversationId) params.push(conversationId)
  const rows = getDb()
    .prepare(
      `SELECT * FROM chat_messages
       WHERE role = 'assistant'
         AND (
           meta_json IS NULL
           OR trim(meta_json) = ''
           OR (
             json_valid(meta_json) = 1
             AND COALESCE(json_extract(meta_json, '$.executionScope.kind'), '') <> 'review-loop'
             AND COALESCE(json_extract(meta_json, '$.finishReason'), '') = ''
             AND COALESCE(json_extract(meta_json, '$.error'), '') = ''
           )
         )
         AND json_valid(parts_json) = 1
         AND EXISTS (
           SELECT 1 FROM json_each(chat_messages.parts_json) AS part
           WHERE json_extract(part.value, '$.type') = 'tool'
             AND json_extract(part.value, '$.state.status') IN ('pending', 'running', 'awaiting-permission')
         )
         ${convFilter}
       ORDER BY seq ASC`
    )
    .all(...params) as any[]
  return rows.map(rowToMessage)
}

/**
 * Boot/crash recovery for ordinary turns: ends each interrupted turn with a public `process-interrupted` error and its
 * open tools aborted. Run only at start, before any turn: a turn running in this process is never matched.
 */
export function reconcileInterruptedTurnMessages(conversationId?: string): number {
  const pending = listInterruptedTurnAssistantMessages(conversationId)
  for (const message of pending) {
    upsertChatMessage({
      ...message,
      error: 'The app stopped before this response finished.',
      errorCode: 'process-interrupted',
      parts: abortOpenToolParts(message.parts),
    })
  }
  return pending.length
}

/** SQL predicate: the message shows in the backstage space of a Maestro conversation. Corrupt metadata never does. */
const BACKSTAGE_SQL = `(json_valid(meta_json) = 1 AND json_extract(meta_json, '$.space') = 'backstage')`
const SPACE_SQL: Record<NonNullable<ChatHistoryPageRequest['space']>, string> = {
  conversation: `AND NOT COALESCE(${BACKSTAGE_SQL}, 0)`,
  backstage: `AND ${BACKSTAGE_SQL}`,
}

/**
 * UI message page (#559, RENDER-ONLY). Returns LAST `limit` messages (or those before
 * `beforeSeq`) in ASC order using `(conversation_id, seq)` index. Does NOT replace `listChatMessages`
 * (still supplies model context/export) — a separate NEW function.
 */
export function listChatMessagesPage(
  conversationId: string,
  opts: ChatHistoryPageRequest = {}
): StoredChatHistoryPage {
  const space = opts.space === 'conversation' || opts.space === 'backstage' ? SPACE_SQL[opts.space] : ''
  const rawLimit = typeof opts.limit === 'number' && Number.isFinite(opts.limit) ? Math.floor(opts.limit) : 100
  const limit = Math.max(1, Math.min(rawLimit, 1000))
  const beforeSeq =
    typeof opts.beforeSeq === 'number' && Number.isFinite(opts.beforeSeq) ? Math.floor(opts.beforeSeq) : undefined
  const aroundSeq =
    typeof opts.aroundSeq === 'number' && Number.isFinite(opts.aroundSeq) ? Math.floor(opts.aroundSeq) : undefined
  const db = getDb()
  let rows: any[]
  if (typeof aroundSeq === 'number') {
    // ANCHORED WINDOW (search, #559): half BEFORE + half FROM target seq → center the match
    // with context on both sides, WITHOUT paging 50 times from the end (duplicated pages + DOM growth).
    const half = Math.floor(limit / 2)
    const before = db
      .prepare(`SELECT * FROM chat_messages WHERE conversation_id = ? AND seq < ? ${space} ORDER BY seq DESC LIMIT ?`)
      .all(conversationId, aroundSeq, half) as any[]
    before.reverse() // ASC
    const fromTarget = db
      .prepare(`SELECT * FROM chat_messages WHERE conversation_id = ? AND seq >= ? ${space} ORDER BY seq ASC LIMIT ?`)
      .all(conversationId, aroundSeq, limit - before.length) as any[]
    rows = [...before, ...fromTarget]
  } else {
    // seq DESC + LIMIT selects most RECENT (or before cursor); reorder ASC on return.
    rows = (
      typeof beforeSeq === 'number'
        ? db
            .prepare(
              `SELECT * FROM chat_messages WHERE conversation_id = ? AND seq < ? ${space} ORDER BY seq DESC LIMIT ?`
            )
            .all(conversationId, beforeSeq, limit)
        : db
            .prepare(`SELECT * FROM chat_messages WHERE conversation_id = ? ${space} ORDER BY seq DESC LIMIT ?`)
            .all(conversationId, limit)
    ) as any[]
    rows.reverse() // DESC → ASC (display order).
  }
  const earliestSeq = rows.length ? (rows[0].seq as number) : null
  const latestSeq = rows.length ? (rows[rows.length - 1].seq as number) : null
  // Older available? Any message with seq below this page's minimum.
  let hasMore = false
  if (earliestSeq != null) {
    hasMore = !!db
      .prepare(`SELECT 1 FROM chat_messages WHERE conversation_id = ? AND seq < ? ${space} LIMIT 1`)
      .get(conversationId, earliestSeq)
  }
  // Newer available? Any seq above page maximum (relevant for middle-anchored windows).
  let hasMoreAfter = false
  if (latestSeq != null) {
    hasMoreAfter = !!db
      .prepare(`SELECT 1 FROM chat_messages WHERE conversation_id = ? AND seq > ? ${space} LIMIT 1`)
      .get(conversationId, latestSeq)
  }
  return {
    ...(opts.space === 'conversation'
      ? {
          backstageRuns: listBackstageRuns(conversationId, rows, { leading: !hasMore }),
          ...(hasMoreAfter ? {} : newestBackstageAnswer(conversationId, earliestSeq)),
        }
      : {}),
    messages: rows.map(rowToMessage),
    hasMore,
    earliestSeq,
    latestSeq,
    hasMoreAfter,
  }
}

/**
 * Totals of the backstage stretches that follow each of `anchors`, consecutive messages of the conversation space.
 * Only metadata is read: a stretch can hold hundreds of returns. `leading` also tells the one before the first anchor.
 */
function listBackstageRuns(
  conversationId: string,
  anchors: ReadonlyArray<{ id: string; seq: number }>,
  opts: { leading: boolean }
): ChatBackstageRun[] {
  const db = getDb()
  const last = anchors.at(-1)
  const next = last
    ? (db
        .prepare(
          `SELECT seq FROM chat_messages WHERE conversation_id = ? AND seq > ? ${SPACE_SQL.conversation}
           ORDER BY seq ASC LIMIT 1`
        )
        .get(conversationId, last.seq) as { seq: number } | undefined)
    : undefined
  const from = opts.leading || !anchors.length ? -1 : anchors[0]!.seq
  const rows = db
    .prepare(
      `SELECT id, seq, role, meta_json FROM chat_messages
       WHERE conversation_id = ? AND seq > ? AND seq < ? AND ${BACKSTAGE_SQL} ORDER BY seq ASC`
    )
    .all(conversationId, from, next?.seq ?? Number.MAX_SAFE_INTEGER) as Array<{
    id: string
    seq: number
    role: string
    meta_json: string
  }>
  const runs: ChatBackstageRun[] = []
  let anchor = -1
  let run: ChatBackstageRun | null = null
  for (const row of rows) {
    const before = anchor
    while (anchor + 1 < anchors.length && anchors[anchor + 1]!.seq < row.seq) anchor++
    if (!run || anchor !== before) {
      run = {
        afterMessageId: anchors[anchor]?.id ?? null,
        firstMessageId: row.id,
        firstSeq: row.seq,
        lastSeq: row.seq,
        returns: 0,
        merged: 0,
      }
      runs.push(run)
    }
    run.lastSeq = row.seq
    const meta = JSON.parse(row.meta_json) as MetaJson
    if (row.role === 'user' && meta.peer) run.returns += meta.peer.batch?.length || 1
    if (Array.isArray(meta.mergedTasks)) run.merged += meta.mergedTasks.length
  }
  return runs
}

/** The newest backstage answer since a place in the conversation, reduced to what the context meter reads. */
function newestBackstageAnswer(
  conversationId: string,
  fromSeq: number | null
): { backstageTail?: StoredChatMessage } {
  const row = getDb()
    .prepare(
      `SELECT * FROM chat_messages WHERE conversation_id = ? AND seq > ? AND role = 'assistant' AND ${BACKSTAGE_SQL}
       ORDER BY seq DESC LIMIT 1`
    )
    .get(conversationId, fromSeq ?? -1)
  return row ? { backstageTail: backstageTailOf(rowToMessage(row)) as StoredChatMessage } : {}
}

/** Records on an orchestrator message the tasks its turn merged, known once the turn ended. */
export function setMergedTasks(messageId: string, keys: readonly string[]): void {
  getDb()
    .prepare(
      `UPDATE chat_messages SET meta_json = json_set(meta_json, '$.mergedTasks', json(?))
       WHERE id = ? AND json_valid(meta_json) = 1`
    )
    .run(JSON.stringify(keys), messageId)
}

/** Whether backstage work followed this message: editing it away would hide merges that stay in the branch. */
export function hasBackstageAfter(conversationId: string, seq: number): boolean {
  return !!getDb()
    .prepare(`SELECT 1 FROM chat_messages WHERE conversation_id = ? AND seq > ? AND ${BACKSTAGE_SQL} LIMIT 1`)
    .get(conversationId, seq)
}

// ----------------------------------------------------------------------------
// Public boundary (IPC → renderer): strips private replay and usage metadata.
// ----------------------------------------------------------------------------

/** Removes `contextIdentity` from usage. Pure: does not mutate input. */
export function toPublicChatUsage(usage: StoredChatUsage | undefined): ChatUsage | undefined {
  if (!usage) return undefined
  const { contextIdentity: _private, ...publicUsage } = usage
  return publicUsage
}

/** Removes private replay and usage metadata without mutating stored history. */
export function toPublicChatMessage(message: StoredChatMessage): ChatMessage {
  const { providerFingerprint: _fp, usage, parts, ...rest } = message
  return {
    ...rest,
    parts: parts.map((part) => {
      if (part.type !== 'tool' || !('geminiThoughtSignature' in part)) return part
      const { geminiThoughtSignature: _signature, ...publicPart } = part
      return publicPart
    }),
    ...(usage ? { usage: toPublicChatUsage(usage) } : {}),
  }
}

/** Projects an internal list — the only way to send messages to renderer without leaking identity. */
export const toPublicChatMessages = (messages: readonly StoredChatMessage[]): ChatMessage[] =>
  messages.map(toPublicChatMessage)

/**
 * History page ALREADY PROJECTED for renderer (only legitimate caller: `chat:history:page` handler).
 * Deliberately explicit name: internal `listChatMessagesPage` must not reach IPC without passing
 * here (projection cannot be forgotten).
 */
export function listPublicChatMessagesPage(
  conversationId: string,
  opts: ChatHistoryPageRequest = {}
): ChatHistoryPage {
  const page = listChatMessagesPage(conversationId, opts)
  const { backstageTail, ...rest } = page
  return {
    ...rest,
    messages: toPublicChatMessages(page.messages),
    ...(backstageTail ? { backstageTail: toPublicChatMessage(backstageTail) } : {}),
  }
}

/** Removes `contextIdentity` from stats `lastUsage`. Pure: does not mutate input. */
export function toPublicChatHistoryStats(stats: StoredChatHistoryStats): ChatHistoryStats {
  return {
    ...stats,
    lastUsage: stats.lastUsage ? (toPublicChatUsage(stats.lastUsage) ?? null) : null,
  }
}

/**
 * Chat search (Cmd/Ctrl+F, #559). Scans ENTIRE conversation (not only renderer's paginated window):
 * prefilter with `parts_json LIKE` (fast; skips JSON.parse for nonmatches), then extract only
 * renderable TEXT from VISIBLE candidate parts (text/reasoning/compaction/context) to confirm match and build snippet —
 * avoids structural matches (IDs, image base64, tool JSON) and hidden internal instructions.
 * Returns `seq ASC` order.
 */
export function searchChatMessages(conversationId: string, query: string, limit = 500): ChatSearchHit[] {
  const q = query.trim().toLowerCase()
  if (!q) return []
  // LIKE escapes %/_/\ to treat the term literally; prefilter before JSON.parse.
  const like = '%' + q.replace(/[\\%_]/g, (c) => '\\' + c) + '%'
  const rows = getDb()
    .prepare(
      `SELECT id, parts_json, meta_json, seq FROM chat_messages
       WHERE conversation_id = ? AND LOWER(parts_json) LIKE ? ESCAPE '\\'
       ORDER BY seq ASC`
    )
    .all(conversationId, like) as Array<{
    id: string
    parts_json: string | null
    meta_json: string | null
    seq: number
  }>
  const hits: ChatSearchHit[] = []
  for (const r of rows) {
    let backstage = false
    try {
      const meta = r.meta_json ? (JSON.parse(r.meta_json) as MetaJson) : {}
      if (meta.internal) continue
      backstage = meta.space === 'backstage'
    } catch {
      // Invalid legacy metadata must not make previously visible messages unsearchable.
    }
    const text = textOfParts(r.parts_json ?? '[]')
    const idx = text.toLowerCase().indexOf(q)
    if (idx < 0) continue // Matched raw JSON (ID/base64/tool), not visible text → ignore.
    const start = Math.max(0, idx - 40)
    const end = Math.min(text.length, idx + q.length + 40)
    const snippet =
      (start > 0 ? '…' : '') + text.slice(start, end).replace(/\s+/g, ' ').trim() + (end < text.length ? '…' : '')
    hits.push({ messageId: r.id, seq: r.seq, snippet, ...(backstage ? { space: 'backstage' as const } : {}) })
    if (hits.length >= limit) break
  }
  return hits
}

/** Concatenates only visible part TEXT (ignores IDs, tool I/O, image base64) for search/snippets. */
function textOfParts(partsJson: string): string {
  let parts: MessagePart[]
  try {
    parts = parseParts(partsJson)
  } catch {
    return ''
  }
  const out: string[] = []
  for (const p of parts) {
    if (p.type === 'text') {
      if (p.checkpoint !== 'openai-native') out.push(p.text)
    } else if (p.type === 'reasoning' || p.type === 'compaction' || p.type === 'context') out.push(p.text)
    else if (p.type === 'file') out.push(p.name)
    // Generated image: name + revised prompt are visible card text (artifact itself is not searchable).
    else if (p.type === 'generated-image') out.push([p.name, p.revisedPrompt ?? ''].join(' ').trim())
    // Search finds invocation by what users SAW (chip), not skill body.
    else if (p.type === 'skill-invocation') out.push(`/${p.name}${p.args ? ` ${p.args}` : ''}`)
  }
  return out.join('\n')
}

type HistoryStatsRow = {
  id: string
  seq: number
  role: string
  meta_json: string | null
  is_comp: number
  is_native_comp: number
  is_main_ctx: number
}
// is_comp via raw JSON LIKE (cheap — does NOT parse parts_json, potentially MBs of tool output).
// Patterns occur only as part keys (user-quoted text is ESCAPED \" by JSON.stringify
// and cannot match). New native checkpoint deliberately uses `text`: older versions preserve it without treating
// it as a compaction boundary.
// is_main_ctx: legacy without executionScope OR kind=conversation — only these affect lastUsage/compaction.
const HISTORY_STATS_ROWS = `SELECT id, seq, role, meta_json,
        CASE WHEN parts_json LIKE '%"type":"compaction"%'
               OR parts_json LIKE '%"checkpoint":"openai-native"%' THEN 1 ELSE 0 END AS is_comp,
        CASE WHEN parts_json LIKE '%"strategy":"openai-native"%'
               OR parts_json LIKE '%"strategy":"claude-native"%'
               OR parts_json LIKE '%"strategy":"codex-native"%'
               OR parts_json LIKE '%"checkpoint":"openai-native"%' THEN 1 ELSE 0 END AS is_native_comp,
        CASE WHEN json_valid(meta_json) <> 1
               OR json_extract(meta_json, '$.executionScope.kind') IS NULL
               OR json_extract(meta_json, '$.executionScope.kind') = 'conversation' THEN 1 ELSE 0 END AS is_main_ctx
 FROM chat_messages WHERE conversation_id = ? AND seq > ? ORDER BY seq ASC`

/** What the rows of a conversation add up to, in seq order. */
interface HistoryStatsTotals {
  /** Billing: main + isolated review (each round counts as a real turn). */
  byModel: Map<string, ChatPerModelUsage>
  /** The newest main-context usage that measured the context (helper calls do not replace it). */
  last: {
    usage: StoredChatUsage
    model: ChatModelRef | null
    seq: number
  } | null
  /**
   * Main-context compaction milestones from the newest portable one (always effective) on. A provider-bound native
   * one counts only if the caller confirms its sidecar against the current identity, at the time of the call.
   */
  milestones: Array<{
    id: string
    seq: number
    native: boolean
    summaryTokens: number
    contextWindow: number
  }>
  /** The snapshot of the newest assistant message shown to the user whose snapshot measured its window. */
  snapshot: ChatContextSnapshot | null
}
const emptyHistoryTotals = (): HistoryStatsTotals => ({
  byModel: new Map(),
  last: null,
  milestones: [],
  snapshot: null,
})
const copyHistoryTotals = (totals: HistoryStatsTotals): HistoryStatsTotals => ({
  byModel: new Map([...totals.byModel].map(([key, usage]) => [key, { ...usage }])),
  last: totals.last,
  milestones: [...totals.milestones],
  snapshot: totals.snapshot,
})
function addHistoryStatsRow(totals: HistoryStatsTotals, r: HistoryStatsRow): void {
  let meta: MetaJson = {}
  try {
    meta = r.meta_json ? JSON.parse(r.meta_json) : {}
  } catch {
    meta = {}
  }
  const isMainCtx = r.is_main_ctx === 1
  if (r.role === 'assistant' && !meta.internal && meta.contextSnapshot) {
    const snapshot = parseContextSnapshot(meta.contextSnapshot)
    if (
      snapshot &&
      Number.isFinite(snapshot.usedTokens) &&
      snapshot.usedTokens >= 0 &&
      Number.isFinite(snapshot.modelContextWindow) &&
      (snapshot.modelContextWindow ?? 0) > 0
    )
      totals.snapshot = snapshot
  }
  // Isolated-round compaction does NOT affect main-context occupancy.
  if (isMainCtx && r.is_comp) {
    const milestone = {
      id: r.id,
      seq: Number(r.seq),
      native: r.is_native_comp === 1,
      // Compaction-call output ≈ summary tokens.
      summaryTokens: meta.usage?.contextInput ?? meta.usage?.output ?? 0,
      contextWindow: meta.usage?.modelContextWindow ?? 0,
    }
    if (milestone.native) totals.milestones.push(milestone)
    else totals.milestones = [milestone]
  }
  const u = parseStoredUsage(meta.usage)
  if (!u) return
  // lastUsage / context meter: MAIN context only (isolated rounds do not contaminate percentages).
  if (isMainCtx && !u.billingOnly) totals.last = { usage: u, model: meta.model ?? null, seq: Number(r.seq) }
  addHistoryUsage(totals.byModel, u, meta.model ?? { providerId: '', modelId: '' })
}

/**
 * Per conversation: the totals of its rows through `throughSeq` (`rows` of them), kept while those rows stay as they
 * are; the newer rows are read on every call. Writes through this module drop an entry whose rows they touch, and a
 * write by another connection or another database handle clears them all. On this connection, rows are otherwise
 * only written at startup (imports) and removed with their conversation (cascades) or by a local data reset (which
 * clears them all): a changed count of kept rows catches the first two.
 */
const historyStatsPrefixes = new Map<string, { throughSeq: number; rows: number; totals: HistoryStatsTotals }>()
/** Ledger rows of messages that no longer exist (or never did: auxiliary attempts), per conversation. */
const historyStatsOrphans = new Map<string, Array<{ usage: StoredChatUsage; model: ChatModelRef }>>()
/** Rows always read again: a turn changes its newest messages while they stream. */
const HISTORY_STATS_FRESH_ROWS = 64
let chatStoreSource: { db: unknown; dataVersion: number } | null = null
/**
 * Drops every read shortcut once another connection committed or the database handle changed, and tells whether what
 * is read now may be kept: totals seen inside a transaction may still be rolled back.
 */
function chatStoreCachesCurrent(): boolean {
  const db = getDb()
  const dataVersion = Number((db.prepare('PRAGMA data_version').get() as { data_version: number }).data_version)
  if (chatStoreSource?.db !== db || chatStoreSource.dataVersion !== dataVersion) {
    forgetChatStoreCaches()
    chatStoreSource = { db, dataVersion }
  }
  return !inTransaction()
}
/** Drops all store caches: for a database changed behind the store's back (a reset, tests). */
export function forgetChatStoreCaches(): void {
  checkpointText.clear()
  historyStatsPrefixes.clear()
  historyStatsOrphans.clear()
  contextStarts.clear()
  newestMarkers.clear()
}
/** A row of the conversation is written: the totals that include it no longer hold. */
function noteHistoryStatsWrite(conversationId: string, seq: number | null): void {
  const prefix = historyStatsPrefixes.get(conversationId)
  if (prefix && (seq === null || seq <= prefix.throughSeq)) historyStatsPrefixes.delete(conversationId)
}
/** The ledger rows without a message of this conversation changed. */
function noteHistoryStatsLedger(conversationId: string): void {
  historyStatsOrphans.delete(conversationId)
}
/**
 * Messages matching `where` are about to be deleted: their ledger rows lose their message in the conversations they
 * bill, which need not be theirs (a ledger row follows the last message that billed under its id).
 */
function noteDeletedMessages(where: string, ...params: Array<string | number>): void {
  if (!historyStatsOrphans.size) return
  const billed = getDb()
    .prepare(
      `SELECT DISTINCT l.conversation_id FROM chat_messages m JOIN chat_usage_ledger l ON l.message_id = m.id
       WHERE ${where} AND l.conversation_id IS NOT NULL`
    )
    .all(...params) as Array<{ conversation_id: string }>
  for (const row of billed) noteHistoryStatsLedger(row.conversation_id)
}

/**
 * The totals of every row of a conversation, reading only the rows after its kept ones, and whether what was read
 * may be kept.
 */
function historyTotals(conversationId: string): {
  totals: HistoryStatsTotals
  cacheable: boolean
} {
  const db = getDb()
  const cacheable = chatStoreCachesCurrent()
  let prefix = historyStatsPrefixes.get(conversationId)
  if (prefix) {
    const count = db
      .prepare('SELECT COUNT(*) AS n FROM chat_messages WHERE conversation_id = ? AND seq <= ?')
      .get(conversationId, prefix.throughSeq) as { n: number }
    if (Number(count.n) !== prefix.rows) {
      // Rows came or went behind the store's back: billed messages may have gone with them.
      historyStatsPrefixes.delete(conversationId)
      historyStatsOrphans.delete(conversationId)
      prefix = undefined
    }
  }
  const totals = prefix ? copyHistoryTotals(prefix.totals) : emptyHistoryTotals()
  const rows = db
    .prepare(HISTORY_STATS_ROWS)
    .all(conversationId, prefix?.throughSeq ?? Number.MIN_SAFE_INTEGER) as HistoryStatsRow[]
  // All but the newest rows join the kept totals: they are summed in the same order either way.
  const settled = rows.length - HISTORY_STATS_FRESH_ROWS
  rows.forEach((row, index) => {
    if (index === settled && settled > 0 && cacheable)
      keep(historyStatsPrefixes, conversationId, {
        throughSeq: Number(rows[index - 1].seq),
        rows: (prefix?.rows ?? 0) + settled,
        totals: copyHistoryTotals(totals),
      })
    addHistoryStatsRow(totals, row)
  })
  return { totals, cacheable }
}

/**
 * The context snapshot of the newest assistant message shown to the user (not internal) whose snapshot has a finite,
 * non-negative occupancy and a positive window, or null: read like `chatHistoryStats`, only the newest rows each call.
 */
export function latestMeasuredContextSnapshot(conversationId: string): ChatContextSnapshot | null {
  const snapshot = historyTotals(conversationId).totals.snapshot
  return snapshot ? structuredClone(snapshot) : null
}

/**
 * FULL history summary for context/cost meter (#559). Reads only `meta_json` (no
 * `parts_json`), cheap even in huge conversations: the totals of older rows are kept, so each call reads only the
 * newest ones. Aggregates usage by provider+model — linear cost means sum tokens per pair and price once == price
 * each turn and sum.
 */
export function chatHistoryStats(
  conversationId: string,
  opts: { isNativeCompactionActive?: (messageId: string) => boolean } = {}
): StoredChatHistoryStats {
  const db = getDb()
  const { totals, cacheable } = historyTotals(conversationId)

  // Host-managed transcript anchors are intentionally deleted after execution. Their ledger rows retain the
  // conversation key (without an FK), so billing remains visible in this conversation's historical cost summary.
  let orphans = historyStatsOrphans.get(conversationId)
  if (!orphans) {
    orphans = []
    const orphanLedgerRows = db
      .prepare(
        `SELECT l.provider_id, l.model_id, l.usage_json
         FROM chat_usage_ledger l
         LEFT JOIN chat_messages m ON m.id = l.message_id
         WHERE l.conversation_id = ? AND m.id IS NULL
         ORDER BY l.rowid`
      )
      .all(conversationId) as Array<{
      provider_id: string
      model_id: string
      usage_json: string
    }>
    for (const row of orphanLedgerRows) {
      let rawUsage: unknown
      try {
        rawUsage = JSON.parse(row.usage_json)
      } catch {
        continue
      }
      const usage = parseStoredUsage(rawUsage)
      if (usage)
        orphans.push({
          usage,
          model: { providerId: row.provider_id, modelId: row.model_id },
        })
    }
    if (cacheable) keep(historyStatsOrphans, conversationId, orphans)
  }
  for (const orphan of orphans) addHistoryUsage(totals.byModel, orphan.usage, orphan.model)

  // Provider-bound native markers reduce the window only after caller confirms sidecar against current
  // identity. Conservative default prevents stats/auto-compact underestimating context after account/model changes.
  let milestone: HistoryStatsTotals['milestones'][number] | undefined
  for (let index = totals.milestones.length - 1; index >= 0 && !milestone; index--) {
    const candidate = totals.milestones[index]
    if (!candidate.native || opts.isNativeCompactionActive?.(candidate.id) === true) milestone = candidate
  }
  // Copies: the kept totals share these, and every call used to return objects of its own.
  let lastUsage: StoredChatUsage | null = totals.last ? structuredClone(totals.last.usage) : null
  let lastModel: ChatModelRef | null = totals.last?.model ? structuredClone(totals.last.model) : null
  // Compaction is the NEWEST milestone (no real turn afterward): meter must reflect post-compaction context
  // IMMEDIATELY — otherwise it stayed at "100%" until the next turn, making compaction appear ineffective.
  // Estimate: SUMMARY tokens (compaction-call output ≈ next-turn summary input;
  // remaining history ends at the milestone). Without usage → ~4 text chars/token.
  if (milestone && milestone.seq > (totals.last?.seq ?? -1)) {
    let est = milestone.summaryTokens
    if (!est) {
      try {
        const row = db
          .prepare('SELECT parts_json FROM chat_messages WHERE conversation_id = ? AND seq = ?')
          .get(conversationId, milestone.seq) as { parts_json?: string } | undefined
        const parts = row?.parts_json
          ? (JSON.parse(row.parts_json) as Array<{
              type?: string
              text?: string
            }>)
          : []
        est = Math.ceil((parts.find((p) => p?.type === 'compaction')?.text?.length ?? 0) / 4)
      } catch {
        est = 0
      }
    }
    lastUsage = {
      usageVersion: 2,
      input: 0,
      output: 0,
      contextInput: est,
      contextOutput: 0,
      ...(milestone.contextWindow ? { modelContextWindow: milestone.contextWindow } : {}),
    }
    lastModel = null
  }
  return {
    lastUsage,
    ...(lastModel ? { lastModel } : {}),
    perModel: [...totals.byModel.values()].map(persistedAggregate),
    modelIds: [...new Set([...totals.byModel.values()].map((u) => u.modelId).filter((id): id is string => !!id))],
    bytesSaved: getChatBytesSaved(conversationId),
  }
}

// ---- Bash tool output-filter savings (bash-filters.ts). ----

/**
 * Ensures `chat_savings` exists at runtime (idempotent). `initStore` creates it at boot; this guards
 * existing DBs whose main process booted BEFORE this feature's schema (hot reload does not rerun
 * initStore) — otherwise first write fails "no such table" and counting never starts.
 */
function ensureSavingsTable(): void {
  getDb().exec(
    `CREATE TABLE IF NOT EXISTS chat_savings (
       conversation_id TEXT PRIMARY KEY REFERENCES conversations(id) ON DELETE CASCADE,
       bytes_saved     INTEGER NOT NULL DEFAULT 0
     )`
  )
}

/** Accumulates conversation filter bytes saved (upsert +=). Caller handles best-effort. */
export function addChatBytesSaved(conversationId: string, bytes: number): void {
  if (!Number.isFinite(bytes) || bytes <= 0) return
  ensureSavingsTable()
  getDb()
    .prepare(
      `INSERT INTO chat_savings (conversation_id, bytes_saved) VALUES (?, ?)
       ON CONFLICT(conversation_id) DO UPDATE SET bytes_saved = bytes_saved + excluded.bytes_saved`
    )
    .run(conversationId, Math.round(bytes))
}

/** Total conversation bytes saved (0 if never filtered). */
export function getChatBytesSaved(conversationId: string): number {
  try {
    const r = getDb().prepare('SELECT bytes_saved FROM chat_savings WHERE conversation_id = ?').get(conversationId) as
      | { bytes_saved?: number }
      | undefined
    return r?.bytes_saved ?? 0
  } catch {
    return 0 // Table absent (old DB predating feature boot) → no recorded savings.
  }
}

/**
 * Records a billable turn owned by a host surface without Conversation/Workspace.
 * Ledger deliberately lacks FK to outlive transcripts; the same boundary avoids
 * inventing an invisible conversation merely to account for Maestro Configurator.
 */
export function recordStandaloneChatUsage(args: {
  id: string
  model: ChatModelRef
  mode?: ChatBehavior | null
  usage: {
    input: number
    output: number
    cacheRead: number
    cacheCreate: number
  }
  runtimeEstimatedCostUsd?: number
  createdAt?: number
}): void {
  const count = (value: number): number =>
    typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0
  const runtimeEstimatedCostUsd =
    typeof args.runtimeEstimatedCostUsd === 'number' &&
    Number.isFinite(args.runtimeEstimatedCostUsd) &&
    args.runtimeEstimatedCostUsd >= 0
      ? args.runtimeEstimatedCostUsd
      : undefined
  const usage: ChatUsage = {
    usageVersion: 2,
    input: count(args.usage.input),
    output: count(args.usage.output),
    cachedInput: count(args.usage.cacheRead),
    cacheCreate: count(args.usage.cacheCreate),
    ...(runtimeEstimatedCostUsd !== undefined ? { runtimeEstimatedCostUsd } : {}),
  }
  const mode = isChatBehavior(args.mode) ? args.mode : null
  getDb()
    .prepare(
      `INSERT INTO chat_usage_ledger
         (message_id, conversation_id, provider_id, model_id, mode, usage_json, created_at)
       VALUES (?, NULL, ?, ?, ?, ?, ?)
       ON CONFLICT(message_id) DO UPDATE SET
         provider_id = excluded.provider_id,
         model_id = excluded.model_id,
         mode = COALESCE(excluded.mode, chat_usage_ledger.mode),
         usage_json = excluded.usage_json,
         created_at = excluded.created_at`
    )
    .run(args.id, args.model.providerId, args.model.modelId, mode, JSON.stringify(usage), args.createdAt ?? Date.now())
}

/** Immutable, idempotent billing entry for one auxiliary attempt; it never creates a visible message. */
export function recordChatUsageAttempt(args: {
  id: string
  conversationId: string
  model: ChatModelRef
  mode?: ChatBehavior | null
  usage: {
    input: number
    output: number
    cacheRead: number
    cacheCreate: number
  }
  runtimeEstimatedCostUsd?: number
  createdAt?: number
}): void {
  const count = (value: number): number =>
    typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0
  const runtimeEstimatedCostUsd =
    typeof args.runtimeEstimatedCostUsd === 'number' &&
    Number.isFinite(args.runtimeEstimatedCostUsd) &&
    args.runtimeEstimatedCostUsd >= 0
      ? args.runtimeEstimatedCostUsd
      : undefined
  const usage: ChatUsage = {
    usageVersion: 2,
    input: count(args.usage.input),
    output: count(args.usage.output),
    cachedInput: count(args.usage.cacheRead),
    cacheCreate: count(args.usage.cacheCreate),
    billingOnly: true,
    ...(runtimeEstimatedCostUsd !== undefined ? { runtimeEstimatedCostUsd } : {}),
  }
  const mode = isChatBehavior(args.mode) ? args.mode : null
  const usageJson = JSON.stringify(usage)
  const inserted = getDb()
    .prepare(
      `INSERT OR IGNORE INTO chat_usage_ledger
         (message_id, conversation_id, provider_id, model_id, mode, usage_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      args.id,
      args.conversationId,
      args.model.providerId,
      args.model.modelId,
      mode,
      usageJson,
      args.createdAt ?? Date.now()
    )
  if (!Number(inserted.changes)) return
  // A new ledger row without a message is read last among the conversation's (by rowid): kept totals take it as a
  // full read would, unless a transaction may still roll it back.
  const orphans = historyStatsOrphans.get(args.conversationId)
  const stored = parseStoredUsage(JSON.parse(usageJson))
  if (
    orphans &&
    stored &&
    !inTransaction() &&
    !getDb().prepare('SELECT 1 FROM chat_messages WHERE id = ?').get(args.id)
  )
    orphans.push({
      usage: stored,
      model: { providerId: args.model.providerId, modelId: args.model.modelId },
    })
  else noteHistoryStatsLedger(args.conversationId)
}

export interface AggregateChatUsageOptions {
  since?: number
  until?: number
  /** Filter ledger rows by effective mode; `'unknown'` (or `null`) matches legacy/unattributed rows. */
  mode?: ChatUsageMode | null | ReadonlyArray<ChatUsageMode | null>
  /** Include `perMode` breakdown grouped by effective mode (each with its own `perModel` list for catalog pricing). */
  groupByMode?: boolean
}

/**
 * GLOBAL chat usage (all conversations) aggregated by provider+model, optionally filtered and/or
 * grouped by effective chat mode. Subagents use effective models with v2 breakdowns; legacy records
 * stay on parent model. On demand (full ledger scan); renderer calculates cost (requires models.dev
 * per-model prices).
 */
export function aggregateChatUsage(
  opts: AggregateChatUsageOptions & { groupByMode: true }
): ChatUsageStats & { perMode: ChatModeUsage[] }
export function aggregateChatUsage(opts?: AggregateChatUsageOptions): ChatUsageStats
export function aggregateChatUsage(opts: AggregateChatUsageOptions = {}): ChatUsageStats {
  const where: string[] = []
  const params: SQLInputValue[] = []
  if (typeof opts.since === 'number') {
    where.push('created_at >= ?')
    params.push(opts.since)
  }
  if (typeof opts.until === 'number') {
    where.push('created_at <= ?')
    params.push(opts.until)
  }
  if (opts.mode !== undefined) {
    const rawModes = Array.isArray(opts.mode) ? opts.mode : [opts.mode]
    const knownModes = new Set<ChatBehavior>()
    let includeUnknown = false
    for (const candidate of rawModes) {
      if (candidate === null || candidate === 'unknown') includeUnknown = true
      else if (isChatBehavior(candidate)) knownModes.add(candidate)
    }
    if (!includeUnknown && knownModes.size === 0) {
      return {
        perModel: [],
        ...(opts.groupByMode ? { perMode: [] } : {}),
        totalTurns: 0,
        firstAt: null,
        lastAt: null,
      }
    }
    const modePredicates: string[] = []
    if (knownModes.size > 0) {
      const list = [...knownModes]
      modePredicates.push(`mode IN (${list.map(() => '?').join(', ')})`)
      params.push(...list)
    }
    if (includeUnknown) {
      modePredicates.push(`mode IS NULL OR mode NOT IN (${CHAT_BEHAVIORS.map(() => '?').join(', ')})`)
      params.push(...CHAT_BEHAVIORS)
    }
    where.push(`(${modePredicates.join(' OR ')})`)
  }
  const rows = getDb()
    .prepare(
      `SELECT provider_id, model_id, mode, usage_json, created_at
       FROM chat_usage_ledger${where.length ? ` WHERE ${where.join(' AND ')}` : ''}`
    )
    .all(...params) as Array<{
    provider_id: string
    model_id: string
    mode: string | null
    usage_json: string
    created_at: number
  }>
  const byModel = new Map<string, ChatModelUsage>()
  const byMode = opts.groupByMode
    ? new Map<
        ChatUsageMode,
        {
          mode: ChatUsageMode
          byModel: Map<string, ChatModelUsage>
          turns: number
          input: number
          output: number
          cacheRead: number
          cacheCreate: number
          runtimeEstimatedCostUsd?: number
          firstAt: number
          lastAt: number
        }
      >()
    : null
  const accumulateModelSlice = (
    target: Map<string, ChatModelUsage>,
    slice: ReturnType<typeof usageSlices>[number],
    billingOnly: boolean | undefined,
    at: number
  ): void => {
    const key = `${slice.providerId}\0${slice.modelId}`
    const agg =
      target.get(key) ??
      ({
        providerId: slice.providerId,
        modelId: slice.modelId,
        turns: 0,
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheCreate: 0,
        catalogInput: 0,
        catalogOutput: 0,
        catalogCacheRead: 0,
        catalogCacheCreate: 0,
        firstAt: at,
        lastAt: at,
      } satisfies ChatModelUsage)
    // Turn belongs to main model; subagents contribute usage/cost, not extra interactions.
    if (!slice.subagent && !billingOnly) agg.turns++
    agg.input += slice.input
    agg.output += slice.output
    agg.cacheRead += slice.cacheRead
    agg.cacheCreate += slice.cacheCreate
    if (slice.runtimeEstimatedCostUsd != null) {
      agg.runtimeEstimatedCostUsd = (agg.runtimeEstimatedCostUsd ?? 0) + slice.runtimeEstimatedCostUsd
      agg.catalogInput = (agg.catalogInput ?? 0) + slice.catalogInput
      agg.catalogOutput = (agg.catalogOutput ?? 0) + slice.catalogOutput
      agg.catalogCacheRead = (agg.catalogCacheRead ?? 0) + slice.catalogCacheRead
      agg.catalogCacheCreate = (agg.catalogCacheCreate ?? 0) + slice.catalogCacheCreate
    } else {
      agg.catalogInput = (agg.catalogInput ?? 0) + slice.input
      agg.catalogOutput = (agg.catalogOutput ?? 0) + slice.output
      agg.catalogCacheRead = (agg.catalogCacheRead ?? 0) + slice.cacheRead
      agg.catalogCacheCreate = (agg.catalogCacheCreate ?? 0) + slice.cacheCreate
    }
    agg.firstAt = Math.min(agg.firstAt, at)
    agg.lastAt = Math.max(agg.lastAt, at)
    target.set(key, agg)
  }
  let totalTurns = 0
  let firstAt: number | null = null
  let lastAt: number | null = null
  for (const r of rows) {
    let rawUsage: unknown
    try {
      rawUsage = JSON.parse(r.usage_json)
    } catch {
      continue
    }
    const u = parseStoredUsage(rawUsage)
    if (!u) continue
    const parent = { providerId: r.provider_id, modelId: r.model_id }
    const slices = usageSlices(u, parent).filter((slice) => !!slice.modelId)
    if (slices.length === 0) continue
    const isTurn = Boolean(parent.modelId && !u.billingOnly)
    if (isTurn) totalTurns++
    const at = r.created_at
    firstAt = firstAt == null ? at : Math.min(firstAt, at)
    lastAt = lastAt == null ? at : Math.max(lastAt, at)
    let modeBucket:
      | {
          mode: ChatUsageMode
          byModel: Map<string, ChatModelUsage>
          turns: number
          input: number
          output: number
          cacheRead: number
          cacheCreate: number
          runtimeEstimatedCostUsd?: number
          firstAt: number
          lastAt: number
        }
      | undefined
    if (byMode) {
      const rowMode: ChatUsageMode = isChatBehavior(r.mode) ? r.mode : 'unknown'
      modeBucket = byMode.get(rowMode) ?? {
        mode: rowMode,
        byModel: new Map<string, ChatModelUsage>(),
        turns: 0,
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheCreate: 0,
        firstAt: at,
        lastAt: at,
      }
      if (isTurn) modeBucket.turns++
      modeBucket.firstAt = Math.min(modeBucket.firstAt, at)
      modeBucket.lastAt = Math.max(modeBucket.lastAt, at)
      byMode.set(rowMode, modeBucket)
    }
    for (const slice of slices) {
      accumulateModelSlice(byModel, slice, u.billingOnly, at)
      if (modeBucket) {
        accumulateModelSlice(modeBucket.byModel, slice, u.billingOnly, at)
        modeBucket.input += slice.input
        modeBucket.output += slice.output
        modeBucket.cacheRead += slice.cacheRead
        modeBucket.cacheCreate += slice.cacheCreate
        if (slice.runtimeEstimatedCostUsd != null) {
          modeBucket.runtimeEstimatedCostUsd = (modeBucket.runtimeEstimatedCostUsd ?? 0) + slice.runtimeEstimatedCostUsd
        }
      }
    }
  }
  const perModel = [...byModel.values()].map(persistedAggregate).sort((a, b) => totalTokensOf(b) - totalTokensOf(a))
  if (!byMode) return { perModel, totalTurns, firstAt, lastAt }
  const perMode: ChatModeUsage[] = [...byMode.values()]
    .map((bucket) => ({
      mode: bucket.mode,
      perModel: [...bucket.byModel.values()]
        .map(persistedAggregate)
        .sort((a, b) => totalTokensOf(b) - totalTokensOf(a)),
      turns: bucket.turns,
      input: bucket.input,
      output: bucket.output,
      cacheRead: bucket.cacheRead,
      cacheCreate: bucket.cacheCreate,
      ...(bucket.runtimeEstimatedCostUsd != null ? { runtimeEstimatedCostUsd: bucket.runtimeEstimatedCostUsd } : {}),
      firstAt: bucket.firstAt,
      lastAt: bucket.lastAt,
    }))
    .sort((a, b) => totalTokensOf(b) - totalTokensOf(a))
  return { perModel, perMode, totalTurns, firstAt, lastAt }
}

/** Artifacts and ephemeral tool-image refs owned by rows that are about to be removed. */
interface ChatDeletionArtifacts {
  conversationId: string
  generatedImageIds: string[]
  attachmentImageIds: string[]
  toolImageRefs: Set<string>
  /** File-part attachment IDs from removed rows — clears negative description cache. */
  filePartIds: Set<string>
}

function chatDeletionArtifacts(sql: string, ...params: unknown[]): ChatDeletionArtifacts | null {
  const rows = getDb()
    .prepare(sql)
    .all(...(params as [])) as Array<{
    id: string
    conversation_id: string
    parts_json: string | null
  }>
  const ids: string[] = []
  const attachmentIds: string[] = []
  const toolImageRefs = toolImageRefsFromMessageRows(rows)
  const filePartIds = new Set<string>()
  // Conversation comes from the row ITSELF — description metadata cleanup must not depend on generated-image
  // parts (text messages also durably own cached descriptions).
  let conversationId = ''
  for (const row of rows) {
    conversationId = row.conversation_id
    const parts = parseParts(row.parts_json ?? '[]')
    for (const part of parts) {
      if (part.type === 'generated-image') ids.push(part.artifactId)
      if (part.type === 'file') {
        filePartIds.add(part.id)
        if (part.artifactId) attachmentIds.push(part.artifactId)
      }
    }
  }
  return rows.length
    ? {
        conversationId,
        generatedImageIds: ids,
        attachmentImageIds: attachmentIds,
        toolImageRefs,
        filePartIds,
      }
    : null
}

/** IDs whose positive AND negative cached descriptions follow removed rows. */
function deletionDescriptionIds(artifacts: ChatDeletionArtifacts): Set<string> {
  if (artifacts.filePartIds.size === 0) return artifacts.toolImageRefs
  const ids = new Set(artifacts.toolImageRefs)
  for (const id of artifacts.filePartIds) ids.add(id)
  return ids
}

/** Tool-image refs owned by one conversation, captured before its row is deleted by the conversation store. */
export function collectChatToolImageRefs(conversationId: string): Set<string> {
  const rows = getDb()
    .prepare('SELECT id, parts_json FROM chat_messages WHERE conversation_id = ?')
    .all(conversationId) as Array<{ id: string; parts_json: string | null }>
  return toolImageRefsFromMessageRows(rows)
}

/** Releases refs captured before a conversation-level cascade/delete, using current persisted rows as ownership. */
export function releaseUnreferencedChatToolImages(refs: ReadonlySet<string>): void {
  releaseRemovedToolImageRefs(refs)
}

/**
 * Resolves a message's generated-image part. Renderer supplies conversation+message+part (never path or
 * bare artifactId): read only if the part ACTUALLY exists in that conversation, so leaked handles cannot
 * open artifacts from another conversation.
 */
function findAttachmentPart(
  conversationId: string,
  messageId: string,
  partId: string,
  kind: 'image' | 'pdf' | 'audio' | 'video'
): Extract<MessagePart, { type: 'file' }> | null {
  const row = getDb()
    .prepare('SELECT parts_json FROM chat_messages WHERE id = ? AND conversation_id = ?')
    .get(messageId, conversationId) as { parts_json?: string } | undefined
  if (!row) return null
  for (const part of parseParts(row.parts_json ?? '[]')) {
    if (part.type === 'file' && part.kind === kind && part.id === partId) return part
  }
  return null
}

export function findAttachmentImagePart(
  conversationId: string,
  messageId: string,
  partId: string
): Extract<MessagePart, { type: 'file' }> | null {
  return findAttachmentPart(conversationId, messageId, partId, 'image')
}

/** Same ownership check as images: the PDF must belong to that message of that conversation. */
export function findAttachmentPdfPart(
  conversationId: string,
  messageId: string,
  partId: string
): Extract<MessagePart, { type: 'file' }> | null {
  return findAttachmentPart(conversationId, messageId, partId, 'pdf')
}

/** Ownership check for persisted audio or video attachments (for read-only OS viewer previews). */
export function findAttachmentMediaPart(
  conversationId: string,
  messageId: string,
  partId: string
): (Extract<MessagePart, { type: 'file' }> & { kind: 'audio' | 'video' }) | null {
  const row = getDb()
    .prepare('SELECT parts_json FROM chat_messages WHERE id = ? AND conversation_id = ?')
    .get(messageId, conversationId) as { parts_json?: string } | undefined
  if (!row) return null
  for (const part of parseParts(row.parts_json ?? '[]')) {
    if (part.type === 'file' && (part.kind === 'audio' || part.kind === 'video') && part.id === partId) {
      return part as Extract<MessagePart, { type: 'file' }> & {
        kind: 'audio' | 'video'
      }
    }
  }
  return null
}

export function findGeneratedImagePart(
  conversationId: string,
  messageId: string,
  partId: string
): Extract<MessagePart, { type: 'generated-image' }> | null {
  const row = getDb()
    .prepare('SELECT parts_json FROM chat_messages WHERE id = ? AND conversation_id = ?')
    .get(messageId, conversationId) as { parts_json?: string } | undefined
  if (!row) return null
  for (const part of parseParts(row.parts_json ?? '[]')) {
    if (part.type === 'generated-image' && part.id === partId) return part
  }
  return null
}

/**
 * Writes the messages of a conversation that moved here from another host, as they were there. Usage stays billed to
 * the machine that spent it: the ledger rows the insert trigger copies are dropped again, while rows this machine
 * already had for those messages (a conversation coming back) are kept.
 */
export function insertMovedChatMessages(conversationId: string, rows: Array<Record<string, SQLInputValue>>): void {
  const db = getDb()
  const columns = new Set(
    (
      db.prepare('PRAGMA table_info(chat_messages)').all() as Array<{
        name: string
      }>
    ).map((column) => column.name)
  )
  const ids = rows.map((row) => String(row.id))
  const kept = new Set<string>()
  for (let index = 0; index < ids.length; index += 500) {
    const chunk = ids.slice(index, index + 500)
    const existing = db
      .prepare(`SELECT message_id FROM chat_usage_ledger WHERE message_id IN (${chunk.map(() => '?').join(',')})`)
      .all(...chunk) as Array<{ message_id: string }>
    for (const row of existing) kept.add(row.message_id)
  }
  for (const row of rows) {
    if (row.conversation_id !== conversationId) throw new Error('A moved message belongs to another conversation.')
    const names = Object.keys(row)
    if (names.some((name) => !columns.has(name))) throw new Error('A moved message has columns this schema lacks.')
    db.prepare(`INSERT INTO chat_messages (${names.join(', ')}) VALUES (${names.map(() => '?').join(', ')})`).run(
      ...names.map((name) => row[name])
    )
  }
  const copied = ids.filter((id) => !kept.has(id))
  for (let index = 0; index < copied.length; index += 500) {
    const chunk = copied.slice(index, index + 500)
    db.prepare(`DELETE FROM chat_usage_ledger WHERE message_id IN (${chunk.map(() => '?').join(',')})`).run(...chunk)
  }
  contextStarts.delete(conversationId)
  newestMarkers.delete(conversationId)
  noteHistoryStatsWrite(conversationId, null)
  noteHistoryStatsLedger(conversationId)
}

/**
 * Deletes all conversation messages ("clear") + generated-image artifacts. Deliberately ASYNC and
 * awaitable: `chat:clear` may release the conversation reservation only AFTER directory rm
 * finishes — in-flight rm could delete an artifact just written by the next generation.
 */
export async function clearChatMessages(conversationId: string): Promise<void> {
  invalidateBackgroundCompaction(conversationId)
  contextStarts.delete(conversationId)
  newestMarkers.delete(conversationId)
  noteHistoryStatsWrite(conversationId, null)
  noteDeletedMessages('m.conversation_id = ?', conversationId)
  forgetConversationPlans(conversationId)
  const pending = chatDeletionArtifacts(
    'SELECT id, conversation_id, parts_json FROM chat_messages WHERE conversation_id = ?',
    conversationId
  )
  getDb().prepare('DELETE FROM chat_messages WHERE conversation_id = ?').run(conversationId)
  if (pending) releaseRemovedToolImageRefs(pending.toolImageRefs)
  // Even without rows, conversation-scoped description metadata no longer has a durable owner.
  clearConversationToolImageMetadata(conversationId)
  await deleteConversationGeneratedImages(conversationId)
  await deleteConversationAttachmentImages(conversationId)
}

/** Deletes one message. */
export function deleteChatMessage(id: string): void {
  const pending = chatDeletionArtifacts('SELECT id, conversation_id, parts_json FROM chat_messages WHERE id = ?', id)
  const seq = getMessageSeq(id)
  noteDeletedMessages('m.id = ?', id)
  if (pending) forgetPlansOfMessages(pending.conversationId, 'AND m.id = ?', id)
  getDb().prepare('DELETE FROM chat_messages WHERE id = ?').run(id)
  if (!pending) return
  noteHistoryStatsWrite(pending.conversationId, seq)
  invalidateBackgroundCompaction(pending.conversationId)
  releaseRemovedToolImageRefs(pending.toolImageRefs)
  releaseConversationToolImageMetadata(pending.conversationId, deletionDescriptionIds(pending))
  if (pending.generatedImageIds.length) void deleteGeneratedImages(pending.conversationId, pending.generatedImageIds)
  if (pending.attachmentImageIds.length) void deleteAttachmentImages(pending.conversationId, pending.attachmentImageIds)
}

/** Message seq (to truncate from here on edit+resend). null if absent. */
export function getMessageSeq(id: string): number | null {
  const r = getDb().prepare('SELECT seq FROM chat_messages WHERE id = ?').get(id) as { seq: number } | undefined
  return r ? r.seq : null
}

/** Deletes conversation messages with seq >= `fromSeq` (edit last message → rewrite from there). */
export function deleteChatMessagesFrom(conversationId: string, fromSeq: number): void {
  invalidateBackgroundCompaction(conversationId)
  noteHistoryStatsWrite(conversationId, fromSeq)
  noteDeletedMessages('m.conversation_id = ? AND m.seq >= ?', conversationId, fromSeq)
  forgetPlansOfMessages(conversationId, 'AND m.seq >= ?', fromSeq)
  const pending = chatDeletionArtifacts(
    'SELECT id, conversation_id, parts_json FROM chat_messages WHERE conversation_id = ? AND seq >= ?',
    conversationId,
    fromSeq
  )
  getDb().prepare('DELETE FROM chat_messages WHERE conversation_id = ? AND seq >= ?').run(conversationId, fromSeq)
  if (pending) {
    releaseRemovedToolImageRefs(pending.toolImageRefs)
    releaseConversationToolImageMetadata(pending.conversationId, deletionDescriptionIds(pending))
    if (pending.generatedImageIds.length) void deleteGeneratedImages(conversationId, pending.generatedImageIds)
    if (pending.attachmentImageIds.length) void deleteAttachmentImages(conversationId, pending.attachmentImageIds)
  }
}

/** Total chat messages (local-data summary / wipe). */
export function countChatMessages(): number {
  const r = getDb().prepare('SELECT COUNT(*) AS n FROM chat_messages').get() as { n: number }
  return r.n
}

/** Runner helper: builds a text part (stable ID). */
export function textPart(id: string, text: string): MessagePart {
  return { type: 'text', id, text }
}

/** Ids of the latest portable compaction marker and of the latest marker of any strategy ('' when none). */
export function latestCompactionMarkers(conversationId: string): {
  portable: string
  any: string
} {
  let portable = ''
  let any = ''
  let before = Number.MAX_SAFE_INTEGER
  while (!portable) {
    const rows = getDb()
      .prepare(
        `SELECT seq, parts_json FROM chat_messages WHERE conversation_id = ? AND seq < ?
         AND (parts_json LIKE '%"type":"compaction"%' ${any ? '' : `OR parts_json LIKE '%"checkpoint":"openai-native"%'`})
         ORDER BY seq DESC LIMIT 20`
      )
      .all(conversationId, before) as Array<{
      seq: number
      parts_json: string | null
    }>
    if (!rows.length) break
    for (const row of rows) {
      const parts = parseParts(row.parts_json ?? '[]')
      for (let index = parts.length - 1; index >= 0; index--) {
        const part = parts[index]
        const native =
          (part.type === 'text' && part.checkpoint === 'openai-native') ||
          (part.type === 'compaction' && part.strategy !== undefined && part.strategy !== 'summary')
        if (part.type !== 'compaction' && !native) continue
        if (!any) any = part.id
        if (!portable && part.type === 'compaction' && !native) portable = part.id
      }
      if (portable) break
    }
    before = rows[rows.length - 1].seq
  }
  return { portable, any }
}

export interface ConversationHistoryHit {
  messageId: string
  seq: number
  role: 'user' | 'assistant'
  createdAt: number
  snippet: string
}
const HISTORY_SCAN = {
  pageSize: 400,
  maxMessages: 20_000,
  snippetChars: 240,
} as const

/** Every query term must appear in the visible text; newest matches first; hidden memory blocks are not searched. */
export function searchConversationHistory(
  conversationId: string,
  query: string,
  limit = 8,
  options: { beforeSeq?: number } = {}
): ConversationHistoryHit[] {
  const terms = [
    ...new Set(
      normalizeForSearch(query)
        .split(/[^\p{L}\p{N}]+/u)
        .filter((term) => term.length >= 2)
    ),
  ].slice(0, 8)
  if (!terms.length) return []
  const bounded = Math.max(1, Math.min(limit, 30))
  const page = getDb().prepare(
    `SELECT id, role, parts_json, meta_json, seq, created_at FROM chat_messages
     WHERE conversation_id = ? AND seq < ? AND ${CONVERSATION_CONTEXT_SQL} ORDER BY seq DESC LIMIT ?`
  )
  const hits: ConversationHistoryHit[] = []
  let cursor = options.beforeSeq ?? Number.MAX_SAFE_INTEGER
  let scanned = 0
  while (hits.length < bounded && scanned < HISTORY_SCAN.maxMessages) {
    const rows = page.all(conversationId, cursor, HISTORY_SCAN.pageSize) as Array<{
      id: string
      role: string
      parts_json: string | null
      meta_json: string | null
      seq: number
      created_at: number
    }>
    if (!rows.length) break
    for (const row of rows) {
      scanned += 1
      cursor = row.seq
      const text = textOfParts(row.parts_json ?? '[]')
      try {
        // The approved plan arrives as an internal prompt; it stays findable so the agent can reread it.
        if (row.meta_json && JSON.parse(row.meta_json).internal && !text.includes('<approved_plan>')) continue
      } catch {
        // Invalid legacy metadata stays searchable.
      }
      const normalized = normalizeForSearch(text)
      if (!terms.every((term) => normalized.includes(term))) continue
      const at = Math.max(0, normalized.indexOf(terms[0]) - 60)
      const flat = text
        .slice(at, at + HISTORY_SCAN.snippetChars + 60)
        .replace(/\s+/g, ' ')
        .trim()
      hits.push({
        messageId: row.id,
        seq: row.seq,
        role: row.role === 'assistant' ? 'assistant' : 'user',
        createdAt: row.created_at,
        snippet: `${at > 0 ? '…' : ''}${flat}`.slice(0, HISTORY_SCAN.snippetChars),
      })
      if (hits.length >= bounded) break
    }
  }
  return hits
}

export function listChatMessagesAround(
  conversationId: string,
  seq: number,
  before: number,
  after: number
): Array<{ seq: number; message: StoredChatMessage }> {
  const db = getDb()
  const earlier = (
    db
      .prepare(
        `SELECT * FROM chat_messages WHERE conversation_id = ? AND seq < ? AND ${CONVERSATION_CONTEXT_SQL} ORDER BY seq DESC LIMIT ?`
      )
      .all(conversationId, seq, before) as any[]
  ).reverse()
  const later = db
    .prepare(
      `SELECT * FROM chat_messages WHERE conversation_id = ? AND seq >= ? AND ${CONVERSATION_CONTEXT_SQL} ORDER BY seq ASC LIMIT ?`
    )
    .all(conversationId, seq, after + 1) as any[]
  return [...earlier, ...later].map((row) => ({
    seq: Number(row.seq),
    message: rowToMessage(row),
  }))
}

export function maxChatSeq(conversationId: string): number {
  return Number(
    (
      getDb()
        .prepare('SELECT COALESCE(MAX(seq), 0) AS seq FROM chat_messages WHERE conversation_id = ?')
        .get(conversationId) as { seq: number }
    ).seq
  )
}
export function listChatMessagesRange(
  conversationId: string,
  afterSeq: number,
  upToSeq: number,
  options: { limit?: number; newestFirst?: boolean } = {}
): Array<{ seq: number; message: StoredChatMessage }> {
  return (
    getDb()
      .prepare(
        `SELECT * FROM chat_messages WHERE conversation_id = ? AND seq > ? AND seq <= ? AND ${CONVERSATION_CONTEXT_SQL} ORDER BY seq ${options.newestFirst ? 'DESC' : 'ASC'} LIMIT ?`
      )
      .all(conversationId, afterSeq, upToSeq, options.limit ?? -1) as any[]
  ).map((row) => ({ seq: Number(row.seq), message: rowToMessage(row) }))
}

// ----------------------------------------------------------------------------
// Bounded reads for conversations that never end (a bot's): what changed, what a page needs, one message by content.
// Main and isolated context alike, like `listChatMessages`.
// ----------------------------------------------------------------------------

export interface SequencedChatMessage {
  seq: number
  message: StoredChatMessage
}
const sequenced = (rows: any[]): SequencedChatMessage[] =>
  rows.map((row) => ({ seq: Number(row.seq), message: rowToMessage(row) }))

/** The highest seq of the conversation, or null without messages. */
export function newestChatSeq(conversationId: string): number | null {
  const row = getDb()
    .prepare('SELECT MAX(seq) AS seq FROM chat_messages WHERE conversation_id = ?')
    .get(conversationId) as { seq: number | null } | undefined
  return row?.seq == null ? null : Number(row.seq)
}

/** Up to `limit` messages before `beforeSeq` (or the newest), oldest first, and whether older ones exist. */
export function listSequencedChatMessagesBefore(
  conversationId: string,
  beforeSeq: number | undefined,
  limit: number
): { messages: SequencedChatMessage[]; hasMore: boolean } {
  const db = getDb()
  const rows = (
    typeof beforeSeq === 'number'
      ? db
          .prepare('SELECT * FROM chat_messages WHERE conversation_id = ? AND seq < ? ORDER BY seq DESC LIMIT ?')
          .all(conversationId, beforeSeq, limit)
      : db
          .prepare('SELECT * FROM chat_messages WHERE conversation_id = ? ORDER BY seq DESC LIMIT ?')
          .all(conversationId, limit)
  ) as any[]
  rows.reverse()
  const hasMore =
    rows.length > 0 &&
    !!db
      .prepare('SELECT 1 FROM chat_messages WHERE conversation_id = ? AND seq < ? LIMIT 1')
      .get(conversationId, rows[0].seq)
  return { messages: sequenced(rows), hasMore }
}

/** The messages with seq above `afterSeq`, oldest first. */
export function listChatMessagesAfter(conversationId: string, afterSeq: number): SequencedChatMessage[] {
  return sequenced(
    getDb()
      .prepare('SELECT * FROM chat_messages WHERE conversation_id = ? AND seq > ? ORDER BY seq ASC')
      .all(conversationId, afterSeq) as any[]
  )
}

/**
 * Up to `limit` messages created at or before `atOrBefore`, newest first by creation time then seq, after `after` in
 * that order when given: however their stamps and seqs disagree, the rows not read yet were created at or before the
 * last one read.
 */
export function listChatMessagesByTime(
  conversationId: string,
  atOrBefore: number,
  after: { createdAt: number; seq: number } | null,
  limit: number
): SequencedChatMessage[] {
  const rows = after
    ? getDb()
        .prepare(
          `SELECT * FROM chat_messages WHERE conversation_id = ? AND created_at <= ? AND (created_at, seq) < (?, ?)
           ORDER BY created_at DESC, seq DESC LIMIT ?`
        )
        .all(conversationId, atOrBefore, after.createdAt, after.seq, limit)
    : getDb()
        .prepare(
          `SELECT * FROM chat_messages WHERE conversation_id = ? AND created_at <= ?
           ORDER BY created_at DESC, seq DESC LIMIT ?`
        )
        .all(conversationId, atOrBefore, limit)
  return sequenced(rows as any[])
}

/** Every message created at or after `time`, in seq order. */
export function listChatMessagesSince(conversationId: string, time: number): StoredChatMessage[] {
  // Read in the creation-time index's order, which keeps the planner on it, then put in seq order.
  return (
    getDb()
      .prepare(
        'SELECT * FROM chat_messages WHERE conversation_id = ? AND created_at >= ? ORDER BY created_at ASC, seq ASC'
      )
      .all(conversationId, time) as any[]
  )
    .sort((a, b) => Number(a.seq) - Number(b.seq))
    .map(rowToMessage)
}

/** The named messages of the conversation that still exist, with their seq. */
export function getChatMessagesWithSeq(conversationId: string, ids: readonly string[]): SequencedChatMessage[] {
  if (!ids.length) return []
  const statement = getDb().prepare('SELECT * FROM chat_messages WHERE id = ? AND conversation_id = ?')
  const rows: any[] = []
  for (const id of ids) {
    const row = statement.get(id, conversationId)
    if (row) rows.push(row)
  }
  return sequenced(rows)
}

/**
 * The newest message holding a portable compaction marker, with the length of its parts. A prepared compaction goes
 * into an older message, after the last portable marker, and changes these without any other trace. Scans back only
 * to that message.
 */
export function latestPortableCompactionMessage(
  conversationId: string
): { id: string; seq: number; size: number } | null {
  chatStoreCachesCurrent()
  const top = newestChatSeq(conversationId)
  return top === null ? null : portableMarkerBelow(newestMarkers, conversationId, '', top + 1)
}

/**
 * The newest message for which `matches` holds, scanning back from the newest message in pages. The literal
 * substrings `partsContaining` / `metaContaining` and `role` skip rows before they are parsed; `withinNewest` bounds
 * the scan to that many newest messages.
 */
export function findLatestChatMessage(
  conversationId: string,
  matches: (message: StoredChatMessage) => boolean,
  options: {
    partsContaining?: string
    metaContaining?: string
    role?: 'user' | 'assistant'
    withinNewest?: number
  } = {}
): SequencedChatMessage | null {
  const db = getDb()
  let floor = Number.MIN_SAFE_INTEGER
  if (options.withinNewest !== undefined) {
    const oldest = db
      .prepare('SELECT seq FROM chat_messages WHERE conversation_id = ? ORDER BY seq DESC LIMIT 1 OFFSET ?')
      .get(conversationId, Math.max(0, options.withinNewest - 1)) as { seq: number } | undefined
    if (oldest) floor = Number(oldest.seq)
  }
  const filters = [
    options.partsContaining !== undefined ? 'instr(parts_json, @parts) > 0' : null,
    options.metaContaining !== undefined ? "instr(COALESCE(meta_json, ''), @meta) > 0" : null,
    options.role ? 'role = @role' : null,
  ].filter(Boolean)
  const page = db.prepare(
    `SELECT * FROM chat_messages WHERE conversation_id = @conversationId AND seq < @before AND seq >= @floor
     ${filters.map((filter) => 'AND ' + filter).join(' ')} ORDER BY seq DESC LIMIT 50`
  )
  let before = Number.MAX_SAFE_INTEGER
  for (;;) {
    const rows = page.all({
      conversationId,
      before,
      floor,
      ...(options.partsContaining !== undefined ? { parts: options.partsContaining } : {}),
      ...(options.metaContaining !== undefined ? { meta: options.metaContaining } : {}),
      ...(options.role ? { role: options.role } : {}),
    }) as any[]
    if (!rows.length) return null
    for (const row of rows) {
      const message = rowToMessage(row)
      if (matches(message)) return { seq: Number(row.seq), message }
    }
    before = Number(rows[rows.length - 1].seq)
  }
}
