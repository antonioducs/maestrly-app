import type { MemorySettings } from './memory'
import { unwrapCursorMcpToolCall } from './cursor-mcp-tool'
import type { HarnessProfileIdentity } from './harness'
import type { JSONObject, JSONValue, SharedV3ProviderOptions } from '@ai-sdk/provider'
import type { SubagentExecutionSnapshotV1 } from './subagent-profiles'
import type { BackgroundCompactionConfig, BackgroundCompactionStatus } from './background-compaction'
import type { AppToolGroupState } from './app-tool-groups'
import type { PluginScope } from './plugins'
import type { WebSearchConfig } from './web-search'
import type { ImageGenProvider } from './image-generation'
import type { ChatBehavior } from './conversation-experience'
import type { StructuredAgentMentionDraft } from './chat-agent-mentions'

export type ChatRole = 'user' | 'assistant'

export type ChatPermMode = 'full' | 'ask' | 'auto'

export type ChatMode = 'agent' | 'design' | 'plan' | 'ask'

export interface ChatConvTools {
  app: boolean
  /** Resolved state of each app-tool group. Absent (bot conversations) means every group is on. */
  appGroups?: AppToolGroupState

  mcpDisabled: string[]

  imageGen: boolean
  /** Ids of the plugin MCP servers that serve this conversation (its plugins' scope). Absent where unknown (bots). */
  pluginMcpServers?: string[]
  /** Servers with several signed-in accounts that serve this conversation, each account on or off in it. */
  mcpAccounts?: { serverId: string; serverName: string; accounts: { id: string; label: string; enabled: boolean }[] }[]
  /** Accounts turned off in this conversation, as `<serverId>#<accountId>` (also those not listed right now). */
  mcpAccountsDisabled?: string[]
}

/** Partial update of a conversation's tool overrides; `appGroups` merges per group. */
export interface ChatConvToolsPatch {
  app?: boolean
  appGroups?: Partial<AppToolGroupState>
  mcpDisabled?: string[]
  /** Accounts turned off in this conversation, as `<serverId>#<accountId>`. */
  mcpAccountsDisabled?: string[]
  imageGen?: boolean
}

export interface ChatModelRef {
  providerId: string
  modelId: string
}

export interface ChatSubagentUsage {
  providerId: string
  modelId: string
  input: number
  output: number
  cachedInput?: number
  cacheCreate?: number

  runtimeEstimatedCostUsd?: number

  catalogInput?: number
  catalogOutput?: number
  catalogCacheRead?: number
  catalogCacheCreate?: number
}

export interface ChatUsage {
  usageVersion?: 2

  input: number
  output: number

  contextInput?: number

  contextOutput?: number

  modelContextWindow?: number

  cachedInput?: number

  cacheCreate?: number

  subInput?: number
  subOutput?: number
  subCachedInput?: number
  subCacheCreate?: number

  subagentUsage?: ChatSubagentUsage[]

  billingOnly?: boolean

  runtimeEstimatedCostUsd?: number

  catalogInput?: number
  catalogOutput?: number
  catalogCacheRead?: number
  catalogCacheCreate?: number
}

export interface ChatModelUsage {
  providerId: string
  modelId: string
  turns: number
  input: number
  output: number
  cacheRead: number
  cacheCreate: number
  runtimeEstimatedCostUsd?: number

  catalogInput?: number
  catalogOutput?: number
  catalogCacheRead?: number
  catalogCacheCreate?: number
  firstAt: number
  lastAt: number
}

export type ChatUsageMode = ChatBehavior | 'unknown'

export interface ChatModeUsage {
  mode: ChatUsageMode
  perModel: ChatModelUsage[]
  turns: number
  input: number
  output: number
  cacheRead: number
  cacheCreate: number
  runtimeEstimatedCostUsd?: number
  firstAt: number | null
  lastAt: number | null
}

export interface ChatUsageStats {
  perModel: ChatModelUsage[]
  perMode?: ChatModeUsage[]
  totalTurns: number
  firstAt: number | null
  lastAt: number | null
}

export function totalTokensOf(u: { input: number; output: number; cacheRead?: number; cacheCreate?: number }): number {
  return Math.max(0, u.input) + Math.max(0, u.output) + Math.max(0, u.cacheRead ?? 0) + Math.max(0, u.cacheCreate ?? 0)
}

type UsagePricing = {
  inputPer1M?: number
  outputPer1M?: number
  cacheReadPer1M?: number
  cacheWritePer1M?: number
}

export function hasUsagePricing(meta: UsagePricing | null | undefined): boolean {
  return !!meta && [meta.inputPer1M, meta.outputPer1M, meta.cacheReadPer1M, meta.cacheWritePer1M].some(Number.isFinite)
}

export function costOfUsage(
  t: { input: number; output: number; cacheRead?: number; cacheCreate?: number },
  meta: UsagePricing | null | undefined
): number {
  const inRate = meta?.inputPer1M ?? 0
  const outRate = meta?.outputPer1M ?? 0
  const cacheReadRate = meta?.cacheReadPer1M ?? inRate
  const cacheWriteRate = meta?.cacheWritePer1M ?? inRate * 1.25
  const input = Math.max(0, t.input)
  const output = Math.max(0, t.output)
  const cacheRead = Math.max(0, t.cacheRead ?? 0)
  const cacheCreate = Math.max(0, t.cacheCreate ?? 0)
  return (input * inRate + cacheRead * cacheReadRate + cacheCreate * cacheWriteRate + output * outRate) / 1e6
}

function hasUsagePricingFor(
  usage: { input: number; output: number; cacheRead?: number; cacheCreate?: number },
  meta: UsagePricing | null | undefined
): boolean {
  const hasInput = Number.isFinite(meta?.inputPer1M)
  const hasOutput = Number.isFinite(meta?.outputPer1M)
  const hasCacheRead = Number.isFinite(meta?.cacheReadPer1M) || hasInput
  const hasCacheWrite = Number.isFinite(meta?.cacheWritePer1M) || hasInput
  return (
    (Math.max(0, usage.input) === 0 || hasInput) &&
    (Math.max(0, usage.output) === 0 || hasOutput) &&
    (Math.max(0, usage.cacheRead ?? 0) === 0 || hasCacheRead) &&
    (Math.max(0, usage.cacheCreate ?? 0) === 0 || hasCacheWrite)
  )
}

export function estimatedCostOfUsage(
  usage: { input: number; output: number; cacheRead?: number; cacheCreate?: number },
  meta: UsagePricing | null | undefined,
  runtimeEstimatedCostUsd?: number | null,
  catalogUsage: { input: number; output: number; cacheRead?: number; cacheCreate?: number } = {
    input: 0,
    output: 0,
  }
): number | null {
  const runtimeCost =
    typeof runtimeEstimatedCostUsd === 'number' &&
    Number.isFinite(runtimeEstimatedCostUsd) &&
    runtimeEstimatedCostUsd >= 0
      ? runtimeEstimatedCostUsd
      : null
  if (runtimeCost == null) return hasUsagePricingFor(usage, meta) ? costOfUsage(usage, meta) : null
  if (totalTokensOf(catalogUsage) === 0) return runtimeCost
  return hasUsagePricingFor(catalogUsage, meta) ? runtimeCost + costOfUsage(catalogUsage, meta) : null
}

export function estimatedCostOfUsageWithSubagents(
  usage: Pick<
    ChatUsage,
    | 'input'
    | 'output'
    | 'cachedInput'
    | 'cacheCreate'
    | 'subInput'
    | 'subOutput'
    | 'subCachedInput'
    | 'subCacheCreate'
    | 'subagentUsage'
    | 'runtimeEstimatedCostUsd'
    | 'catalogInput'
    | 'catalogOutput'
    | 'catalogCacheRead'
    | 'catalogCacheCreate'
  >,
  parent: ChatModelRef | null | undefined,
  resolveMeta: (providerId: string, modelId: string) => UsagePricing | null | undefined
): number | null {
  const zeroCatalog = { input: 0, output: 0 }
  let total = 0

  const add = (
    tokens: { input: number; output: number; cacheRead?: number; cacheCreate?: number },
    runtime: number | null | undefined,
    catalog: { input: number; output: number; cacheRead?: number; cacheCreate?: number },
    meta: () => UsagePricing | null | undefined
  ): boolean => {
    const cost = estimatedCostOfUsage(
      tokens,
      runtime == null || totalTokensOf(catalog) > 0 ? meta() : null,
      runtime,
      catalog
    )
    if (cost == null) return false
    total += cost
    return true
  }

  const parentTokens = {
    input: usage.input,
    output: usage.output,
    cacheRead: usage.cachedInput ?? 0,
    cacheCreate: usage.cacheCreate ?? 0,
  }
  const parentCatalog = {
    input: usage.catalogInput ?? 0,
    output: usage.catalogOutput ?? 0,
    cacheRead: usage.catalogCacheRead ?? 0,
    cacheCreate: usage.catalogCacheCreate ?? 0,
  }
  if (usage.runtimeEstimatedCostUsd != null || totalTokensOf(parentTokens) > 0) {
    if (!parent) return null
    if (
      !add(parentTokens, usage.runtimeEstimatedCostUsd, parentCatalog, () =>
        resolveMeta(parent.providerId, parent.modelId)
      )
    )
      return null
  }

  let subInput = 0
  let subOutput = 0
  let subCacheRead = 0
  let subCacheCreate = 0
  for (const s of usage.subagentUsage ?? []) {
    if (!s.providerId || !s.modelId) continue
    subInput += s.input
    subOutput += s.output
    subCacheRead += s.cachedInput ?? 0
    subCacheCreate += s.cacheCreate ?? 0
    if (
      !add(
        { input: s.input, output: s.output, cacheRead: s.cachedInput ?? 0, cacheCreate: s.cacheCreate ?? 0 },
        s.runtimeEstimatedCostUsd,
        {
          input: s.catalogInput ?? 0,
          output: s.catalogOutput ?? 0,
          cacheRead: s.catalogCacheRead ?? 0,
          cacheCreate: s.catalogCacheCreate ?? 0,
        },
        () => resolveMeta(s.providerId, s.modelId)
      )
    )
      return null
  }

  const residual = {
    input: (usage.subInput ?? 0) - subInput,
    output: (usage.subOutput ?? 0) - subOutput,
    cacheRead: (usage.subCachedInput ?? 0) - subCacheRead,
    cacheCreate: (usage.subCacheCreate ?? 0) - subCacheCreate,
  }
  if (totalTokensOf(residual) > 0) {
    if (!parent) return null
    if (!add(residual, undefined, zeroCatalog, () => resolveMeta(parent.providerId, parent.modelId))) return null
  }
  return total
}

export const CUT_FINISH_REASONS: ReadonlySet<string> = new Set([
  'interrupted',
  'length',
  'other',
  'tool-calls',
  'unknown',
])

export function contextOccupancy(u: ChatUsage): number {
  if (u.contextInput != null) return u.contextInput + (u.contextOutput ?? 0)
  return u.usageVersion === 2 ? u.input + (u.cachedInput ?? 0) + (u.cacheCreate ?? 0) + u.output : u.input + u.output
}

export interface SubagentRunMeta {
  profile?: SubagentExecutionSnapshotV1
  /** Wall-clock origin of this run. Persisted so the live timer survives renderer remounts and reloads. */
  startedAt?: number
  usage?: { input: number; output: number; cacheRead: number; cacheCreate: number }

  runtimeEstimatedCostUsd?: number
  durationMs?: number

  sessionId?: string

  phase?: string

  lastActivityAt?: number

  inputTokens?: number

  outputTokens?: number
}

export type SubagentSessionOrigin = 'task' | 'delegate'

export type SubagentSessionStatus = 'preparing' | 'running' | 'completed' | 'failed' | 'cancelled' | 'interrupted'

export interface SubagentSessionUsage {
  input: number
  output: number
  cacheRead: number
  cacheCreate: number
}

/** `failed`: the attempt to reopen the previous session failed and no fresh worker took over. */
export type SubagentResumeStatus = 'resumed' | 'recreated' | 'failed'

export type SubagentRuntimeHandle =
  | { kind: 'codex-thread'; threadId: string; accountId: string | null; toolSignature: string }
  | {
      kind: 'claude-session'
      sessionId: string
      cwd: string
      accountId: string | null
      /** Optional only for persisted handles created before the versioned behavior contract. */
      modelId?: string
      behaviorProfileId?: string | null
      runtimeSignature?: string
    }

export interface SubagentSessionSummary {
  id: string
  conversationId: string
  parentMessageId: string
  toolCallId: string
  origin: SubagentSessionOrigin
  agentName: string
  task: string
  status: SubagentSessionStatus
  phase?: string
  currentTool?: string
  profile?: SubagentExecutionSnapshotV1
  startedAt: number
  lastActivityAt: number
  finishedAt?: number
  durationMs?: number
  usage?: SubagentSessionUsage
  runtimeEstimatedCostUsd?: number
  revision: number
  toolNames: string[]
  files: string[]
  commands: string[]
  tests: string[]
  error?: string

  resumedFrom?: string
  resumeStatus?: SubagentResumeStatus

  resumeReason?: string
}

export interface SubagentTranscriptPage {
  session: SubagentSessionSummary
  messages: ChatMessage[]
  cursor: number
  hasMore: boolean
}

export interface SubagentTranscriptChange {
  cursor: number
  messageId: string
  role: ChatRole
  part: MessagePart
  createdAt: number
  updatedAt: number
}

export interface SubagentWaitResult {
  session: SubagentSessionSummary
  cursor: number
  changes: SubagentTranscriptChange[]
  timedOut: boolean
}

export interface SubagentSessionChangedEvent {
  conversationId: string
  sessionId: string
  revision: number
}

export interface ChatToolImage {
  id: string
  mediaType: string
  name?: string
  byteSize?: number

  description?: string
  descriptionModel?: string
}

export interface ChatToolMedia {
  id: string
  kind: 'audio' | 'video'
  mediaType: string
  name?: string
  byteSize?: number

  description?: string
  descriptionModel?: string
}

export interface ChatToolOutput {
  text: string
  images?: ChatToolImage[]
  media?: ChatToolMedia[]
  structuredContent?: JSONValue
  isError?: boolean
}

export type ToolOutput = string | ChatToolOutput

export function toolOutputText(output: ToolOutput | undefined): string {
  if (typeof output === 'string') return output
  return output?.text ?? ''
}

export function toolOutputImages(output: ToolOutput | undefined): readonly ChatToolImage[] {
  return typeof output === 'object' && output !== null && Array.isArray(output.images) ? output.images : []
}

export function toolOutputMedia(output: ToolOutput | undefined): readonly ChatToolMedia[] {
  return typeof output === 'object' && output !== null && Array.isArray(output.media) ? output.media : []
}

export type ToolState =
  | { status: 'pending' } // Call announced; arguments are still streaming.
  | { status: 'awaiting-permission'; title?: string }
  | { status: 'running'; output?: ToolOutput; sub?: SubagentRunMeta } // Running; optional output shows incremental progress.
  | { status: 'completed'; output: ToolOutput; title?: string; sub?: SubagentRunMeta }
  | { status: 'error'; error: string; sub?: SubagentRunMeta } // Failed.
  | { status: 'denied'; reason?: string }

export interface ChatQuestionOption {
  label: string
  description?: string
}

export interface ChatQuestion {
  header: string
  question: string
  multiSelect?: boolean

  isSecret?: boolean
  /** An individual assistant approval. Only the owner may answer, by card or a scoped spoken choice. */
  ownerApproval?: boolean
  /** Requires a click on the card. */
  clickOnly?: boolean
  options: ChatQuestionOption[]
}

export interface ChatTodo {
  content: string
  status: 'pending' | 'in_progress' | 'completed'
}

/** The valid entries of a todo_write input: streamed and failed calls can carry input that never passed validation. */
export function chatTodosFromInput(input: unknown): ChatTodo[] {
  const todos = (input as { todos?: unknown } | null)?.todos
  return (Array.isArray(todos) ? todos : []).filter(
    (x: unknown): x is ChatTodo =>
      typeof x === 'object' &&
      x !== null &&
      'content' in x &&
      typeof x.content === 'string' &&
      'status' in x &&
      (x.status === 'pending' || x.status === 'in_progress' || x.status === 'completed')
  )
}

/** The valid questions of an ask_question input: a call rejected by validation can carry `questions` as a JSON string. */
export function chatQuestionsFromInput(input: unknown): ChatQuestion[] {
  const questions = (input as { questions?: unknown } | null)?.questions
  return (Array.isArray(questions) ? questions : []).filter(
    (q: unknown): q is ChatQuestion =>
      typeof q === 'object' && q !== null && Array.isArray((q as { options?: unknown }).options)
  )
}

export type MessagePart =
  | {
      type: 'text'
      id: string
      text: string

      checkpoint?: 'openai-native'
    }
  | { type: 'reasoning'; id: string; text: string }
  | {
      type: 'tool'
      id: string // == toolCallId
      toolCallId: string
      toolName: string
      input: unknown
      state: ToolState
      /**
       * What the model receives instead of an older output that compaction pruned from its context. The output itself
       * stays for the person and for history_read.
       */
      contextStub?: string
    }
  | {
      type: 'file'
      id: string
      name: string
      mediaType: string
      kind: ChatAttachmentKind

      /** Text files: content. PDFs: text extracted by Maestrly (may be empty for scanned documents). */
      data?: string

      previewUrl?: string

      artifactId?: string
      byteSize?: number

      hidden?: boolean

      description?: string

      descriptionModel?: string

      /** PDF only. */
      pageCount?: number
      /** PDF only: extracted text was cut at the attachment text cap. */
      textTruncated?: boolean
    }
  | {
      type: 'compaction'
      id: string
      text: string
      origin?: 'prepared' | 'manual'
      strategy?: 'summary' | 'openai-native' | 'claude-native' | 'codex-native'
      /** The model summary failed: `text` is a mechanical digest and the older messages left the model context. */
      degraded?: boolean
    }
  | {
      type: 'skill-invocation'
      id: string
      name: string
      args?: string
      body: string

      dir?: string
    }
  | {
      type: 'context'
      id: string
      text: string
      source?: string
    }
  | {
      type: 'agent-mention'
      id: string

      name: string

      start: number

      end: number
    }
  | {
      type: 'generated-image'
      id: string

      artifactId: string
      name: string
      mediaType: string

      revisedPrompt?: string

      byteSize?: number
    }

export type ChatGeneratedImageResult =
  | { ok: true; bytes: Uint8Array; mediaType: string; byteSize: number }
  | { ok: false; error: 'not-found' | 'unreadable' | 'invalid' }

export type ChatToolImageResult =
  | { ok: true; bytes: Uint8Array; mediaType: string; byteSize: number }
  | { ok: false; error: 'not-found' | 'unreadable' | 'invalid' }

export type ChatAttachmentImageResult = ChatGeneratedImageResult

export type ChatOpenAttachmentResult =
  | { ok: true }
  | { ok: false; error: 'not-found' | 'unreadable' | 'invalid' | 'open-failed' }

/** Where a host keeps the read-only copy of a PDF attachment, for a computer to download and open. */
export type ChatAttachmentPdfFileResult =
  | { ok: true; path: string }
  | { ok: false; error: 'not-found' | 'unreadable' | 'invalid' }

/** Where a host keeps the read-only copy of an audio or video attachment, for a computer to download and open. */
export type ChatAttachmentMediaFileResult = ChatAttachmentPdfFileResult

export type ChatAttachmentKind = 'image' | 'text' | 'pdf' | 'audio' | 'video'

export interface ChatAttachmentInput {
  name: string
  mediaType: string
  kind: ChatAttachmentKind

  data?: string
  artifactId?: string
  byteSize?: number
  bytes?: Uint8Array

  description?: string
  descriptionModel?: string
}

export interface ChatImageInterpreter {
  providerId: string
  modelId: string

  effort?: string
}

export interface ChatFileHit {
  path: string
  name: string
  kind: 'file' | 'dir'
}

export interface ChatModelMeta extends UsagePricing {
  catalogName?: string
  contextWindow?: number
  maxOutput?: number
  inputPer1M?: number
  outputPer1M?: number
  cacheReadPer1M?: number
  cacheWritePer1M?: number
  reasoning?: boolean

  reasoningEfforts?: string[]

  interleavedReasoning?: { field: string; format: 'text' }
  vision?: boolean
  /** models.dev `modalities.input` lists `pdf`. */
  pdf?: boolean

  chatCapable?: boolean
  /** The model advertises Fast/Priority support (Codex service tiers, Claude supportsFastMode, xAI Priority Processing). */
  fastModeCapability?: boolean

  nativeUltraMode?: boolean

  contextLimitEditable?: boolean
  /** Manual context limit in effect, already applied to `contextWindow`; caps the window a runtime reports. */
  contextLimit?: number
  /** The runtime runs each turn on its own: a manual limit only compacts between turns, never during one. */
  contextLimitBetweenTurns?: boolean
}

export function usageMetaForModel(
  metaByModel: Record<string, ChatModelMeta | null> | undefined,
  target: { providerId: string | null; modelId: string | null },
  current: { providerId?: string | null; modelId?: string | null; meta: ChatModelMeta | null }
): ChatModelMeta | null {
  const providerId = target.providerId ?? ''
  const modelId = target.modelId ?? ''
  const key = `${providerId}\0${modelId}`
  if (metaByModel && Object.hasOwn(metaByModel, key)) return metaByModel[key]

  if (modelId && metaByModel && Object.hasOwn(metaByModel, modelId)) return metaByModel[modelId]
  if (providerId === (current.providerId ?? '') && modelId === (current.modelId ?? '')) return current.meta
  return null
}

export type ChatReasoningEffort =
  | 'off'
  | 'minimal'
  | 'low'
  | 'medium'
  | 'high'
  | 'xhigh'
  | 'max'
  | 'none'
  | (string & {})

export const DEFAULT_REASONING_EFFORTS = ['low', 'medium', 'high'] as const

export const MAESTRLY_ULTRA_EFFORT = 'maestrly-ultra'

export function reasoningPickerUltraState(
  supportedEfforts: readonly string[],
  nativeUltraMode: boolean
): { regularEfforts: string[]; ultraValue: ChatReasoningEffort; unifiedNativeUltra: boolean } {
  const unifiedNativeUltra = nativeUltraMode && supportedEfforts.includes('ultra')
  return {
    regularEfforts: unifiedNativeUltra
      ? supportedEfforts.filter((effort) => effort !== 'ultra')
      : [...supportedEfforts],
    ultraValue: unifiedNativeUltra ? 'ultra' : MAESTRLY_ULTRA_EFFORT,
    unifiedNativeUltra,
  }
}

export function nextQuickReasoningEffort(
  current: string | undefined,
  supportedEfforts: readonly string[],
  nativeUltraMode: boolean
): ChatReasoningEffort {
  const regularEfforts = reasoningPickerUltraState(supportedEfforts, nativeUltraMode).regularEfforts
  const order = ['off', ...regularEfforts]
  const currentIndex = order.indexOf(current ?? '')
  if (currentIndex < 0) return 'off'
  return order[(currentIndex + 1) % order.length] ?? 'off'
}

export function isMaestrlyUltraEffort(reasoning: string | undefined, supportedEfforts: readonly string[]): boolean {
  return reasoning === MAESTRLY_ULTRA_EFFORT || (reasoning === 'ultra' && !supportedEfforts.includes('ultra'))
}

const EFFORT_RANK = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'] as const

export function resolveUltraEffort(efforts: string[]): string {
  let best: string | null = null
  let bestRank = -1
  for (const e of efforts) {
    const rank = EFFORT_RANK.indexOf(e as (typeof EFFORT_RANK)[number])
    if (rank > bestRank) {
      best = e
      bestRank = rank
    }
  }
  if (best && bestRank >= 0) return best
  return efforts.length ? efforts[efforts.length - 1] : DEFAULT_REASONING_EFFORTS[DEFAULT_REASONING_EFFORTS.length - 1]
}

export function buildProviderOptions(
  kind: ChatProviderKind,
  reasoning: string | undefined,
  meta: Pick<ChatModelMeta, 'reasoning' | 'reasoningEfforts'> | null | undefined
): SharedV3ProviderOptions | undefined {
  if (
    kind === 'codex-subscription' ||
    kind === 'github-copilot-subscription' ||
    kind === 'claude-subscription' ||
    kind === 'cursor-subscription' ||
    kind === 'antigravity-subscription'
  ) {
    return undefined
  }

  let effort: string | null = null
  if (reasoning && reasoning !== 'off' && meta?.reasoning) {
    const validEfforts = meta.reasoningEfforts?.length ? meta.reasoningEfforts : [...DEFAULT_REASONING_EFFORTS]
    const effective = isMaestrlyUltraEffort(reasoning, validEfforts) ? resolveUltraEffort(validEfforts) : reasoning
    if (validEfforts.includes(effective)) effort = effective
  }
  return buildProviderOptionsForSentEffort(kind, effort)
}

export function buildProviderOptionsForSentEffort(
  kind: ChatProviderKind,
  sentEffort: string | null
): SharedV3ProviderOptions | undefined {
  if (kind === 'openai-responses') {
    const openai: JSONObject = { store: false, include: ['reasoning.encrypted_content'] }
    if (sentEffort) {
      openai.reasoningEffort = sentEffort
      openai.reasoningSummary = 'auto'
    }
    return { openai }
  }

  if (!sentEffort) return undefined
  if (kind === 'anthropic') return { anthropic: { effort: sentEffort } }
  // OpenAI, Grok subscriptions, and other OpenAI-compatible providers.
  return { 'openai-compatible': { reasoningEffort: sentEffort } }
}

export function resolveFrozenSentEffort(input: {
  reasoning: string
  supportedEfforts: readonly string[]
  serializableEfforts?: readonly string[]
}): string | null {
  if (input.supportedEfforts.length === 0) return null
  const effective = isMaestrlyUltraEffort(input.reasoning, input.supportedEfforts)
    ? resolveUltraEffort([...input.supportedEfforts])
    : input.reasoning
  if (!input.supportedEfforts.includes(effective)) return null
  if (
    input.serializableEfforts &&
    !input.serializableEfforts.includes(effective as (typeof input.serializableEfforts)[number])
  ) {
    return null
  }
  return effective
}

export function frozenEffortReproducible(
  kind: ChatProviderKind,
  reasoning: string | undefined,
  frozenSentEffort: string | undefined,
  meta: Pick<ChatModelMeta, 'reasoning' | 'reasoningEfforts'> | null | undefined
): boolean {
  if (
    kind === 'codex-subscription' ||
    kind === 'github-copilot-subscription' ||
    kind === 'claude-subscription' ||
    kind === 'cursor-subscription' ||
    kind === 'antigravity-subscription'
  ) {
    return true
  }
  if (!reasoning || reasoning === 'off') return true
  if (!meta?.reasoning) return false
  const liveSent = resolveFrozenSentEffort({ reasoning, supportedEfforts: meta.reasoningEfforts ?? [] })
  return liveSent !== null && liveSent === frozenSentEffort
}

export interface ChatUserPrompt {
  id: string
  name: string
  description?: string
  content: string
}

export interface ChatProjectCommand {
  name: string
  description?: string
  content: string
  source: string // e.g. '.agents/commands/review.md'
}

export interface ChatSkillCommand {
  name: string
  description?: string
  /** Argument hint from frontmatter, e.g. `[env]`. */
  argumentHint?: string
  source: string // e.g. '.agents/skills/deploy/SKILL.md'
}

export interface ChatSlashCommand {
  name: string
  description?: string
  kind: 'action' | 'prompt' | 'project' | 'skill'

  action?: string
  content?: string
  /** Argument hint for skills. */
  argumentHint?: string
}

/**
 * Canonical skill name: like a slash-command name (lowercase `[\w-]`), but keeps the FIRST `:` when it separates two
 * non-empty parts, which namespaces plugin skills as `<plugin>:<skill>`. Later colons are dropped.
 */
export function normalizeSkillName(s: string): string {
  const clean = (part: string) =>
    part
      .trim()
      .replace(/\s+/g, '-')
      .replace(/[^\w-]/g, '')
      .toLowerCase()
  const text = (s ?? '').trim().replace(/^\/+/, '')
  const index = text.indexOf(':')
  if (index < 0) return clean(text)
  const namespace = clean(text.slice(0, index))
  const rest = clean(text.slice(index + 1))
  return namespace && rest ? `${namespace}:${rest}` : namespace || rest
}

export function parseSlashInvocation(text: string): { name: string; args: string } | null {
  const m = /^\s*\/([A-Za-z0-9_:-]+)(?:[ \t\r\n]+([\s\S]*))?$/.exec(text ?? '')
  if (!m) return null
  const name = normalizeSkillName(m[1])
  return name ? { name, args: (m[2] ?? '').trim() } : null
}

export type ChatSkillOverride = 'on' | 'off'

export interface ChatSkillGroup {
  id: string
  name: string
  description?: string
  skills: string[]
}

export type ChatSkillSelection = { kind: 'all' } | { kind: 'none' } | { kind: 'group'; groupId: string }

export interface ChatSkillInfo {
  name: string
  description: string
  source: string

  dir: string
  scope: 'project' | 'global' | 'plugin' | 'bot'
  /** Set for skills and commands an installed plugin provides (managed in Settings → Plugins). */
  plugin?: { key: string; displayName: string; kind: 'skill' | 'command' }
  argumentHint?: string
  license?: string
  modelInvocable: boolean
  userInvocable: boolean

  resources: { scripts: number; references: number; assets: number }

  enabled: boolean

  baseEnabled: boolean

  enabledGlobally: boolean

  override?: ChatSkillOverride

  groupIds: string[]

  inSelectedGroup: boolean

  installedFrom?: string
}

export interface ChatSkillsState {
  skills: ChatSkillInfo[]
  groups: ChatSkillGroup[]
  selection: ChatSkillSelection

  selectedGroupMissing: boolean

  hasOverrides: boolean
}

export interface ChatSkillDetail extends ChatSkillInfo {
  body: string
  files: string[]
}

export interface ChatSkillSearchHit {
  /** Full ID, e.g. `vercel-labs/agent-skills/vercel-react-best-practices`. */
  id: string
  name: string

  source: string
  installs: number

  slug: string
  url: string

  installed: boolean
}

/**
 * Where a message belongs. Only `conversation` (or no scope) is part of the model's context.
 * `review-loop` is an isolated internal execution; nothing starts one anymore, but older conversations keep their
 * rounds out of the context. `review-summary` only exists in older conversations. `review-report` holds a code review,
 * which reaches the model attached to the person's next message instead.
 */
export type ChatExecutionScope =
  | { kind: 'conversation' }
  | {
      kind: 'review-loop'
      executionId: string
      loopId: string
      iteration: number
      maxIterations: number
    }
  | { kind: 'host'; executionId: string }
  | { kind: 'review-summary'; loopId: string }
  | { kind: 'review-report'; reviewId: string }
  /** A message sent to the person from a backstage Maestro turn, whose own message the model already has. */
  | { kind: 'person-note'; turnMessageId: string }

/** Isolated internal execution round, projected from a `review-loop` execution scope. */
export interface ChatReviewLoopMeta {
  loopId: string
  executionId: string
  iteration: number
  maxIterations: number
}

/**
 * `conversation-dispatch`: first message of a conversation started from another conversation (host-generated).
 * `conversation-message`: a message, report or result sent by the agent of another conversation (see `peer`).
 * `routine-run`: first message of a local routine run conversation (host-generated).
 * `maestro-decision`: the person answered pinned Maestro decisions; the text only repeats `decisionAnswers`.
 */
export type ChatMessageSource =
  'maestrly-review' | 'conversation-dispatch' | 'conversation-message' | 'routine-run' | 'maestro-decision'

export interface ChatRoutineRunMeta {
  routineId: string
  runId: string
  title: string
  instruction: string
  schedule: import('@maestrly/bot-fleet-protocol').FleetRoutineSchedule
  trigger: 'schedule' | 'manual' | 'late'
  scheduledAt: number
  startedAt: number
  hasPreviousReport: boolean
}

/** Sender of a message that came from another conversation; the name is captured when it was delivered. */
export interface ChatMessagePeerOrigin {
  /** For batched results these are all authors, including the first journal entry. */
  batch?: import('./conversation-link').MaestroReturnOrigin[]
  /** Journal id of the delivered message. */
  messageId: string
  fromConversationId: string
  fromConversationName: string
  kind: import('./conversation-link').ConversationPeerMessageKind
}

/** Last observed occupancy of this message's runtime, independent of billing and next-request estimates. */
export interface ChatContextSnapshot {
  usedTokens: number
  modelContextWindow?: number
  model: ChatModelRef
  quality: 'measured' | 'estimated'
  observedAt: number
  /** Monotonic within the assistant message, including after compaction and account failover. */
  sequence: number
}

export interface ChatCompactionProgress {
  id: string
  /** Conversation operations may attach progress to an already completed assistant message. */
  scope?: 'turn' | 'conversation'
  model?: ChatModelRef
  status: 'running' | 'retrying' | 'completed' | 'failed' | 'cancelled'
  phase?: 'chunk' | 'consolidate' | 'native'
  completed?: number
  total?: number
  attempt?: number
  beforeTokens?: number
  afterTokens?: number
  /** A summary estimate is replaced by a measurement on the next provider request. */
  afterQuality?: 'measured' | 'estimated'
  error?: string
  updatedAt: number
}

export interface ChatMessage {
  id: string
  conversationId: string
  role: ChatRole
  parts: MessagePart[]
  model?: ChatModelRef
  /** Effective turn mode frozen when this assistant message was produced. */
  mode?: ChatBehavior

  source?: ChatMessageSource
  /** Present with source `conversation-message`. */
  peer?: ChatMessagePeerOrigin
  /** Present with source `routine-run`. */
  routineRun?: ChatRoutineRunMeta
  /** Pinned Maestro decisions this message answers, alone (source `maestro-decision`) or beside what was typed. */
  decisionAnswers?: import('./maestro-decisions').ChatDecisionAnswer[]
  /** Trusted bot identity captured when this particular message was admitted by main. */
  botName?: string
  createdAt: number

  finishReason?: string
  usage?: ChatUsage
  contextSnapshot?: ChatContextSnapshot
  compactionProgress?: ChatCompactionProgress
  error?: string
  errorCode?: ChatErrorCode

  responseStartedAt?: number

  responseDurationMs?: number

  internal?: boolean

  /** Where a Maestro message shows; absent: the conversation. It never changes what the model reads. */
  space?: 'backstage'
  /** Swarm tasks found merged when this orchestrator turn ended. */
  mergedTasks?: string[]

  executionScope?: ChatExecutionScope

  reviewLoop?: ChatReviewLoopMeta

  /** Present with source `maestrly-review`. */
  review?: import('./review').ChatReviewReport

  memoryContext?: import('./memory').MemoryContextMeta

  /** Input offered to a live execution. A lost receipt is unsafe to retry automatically. */
  steering?: {
    status: 'queued' | 'consumed' | 'failed'
    unconfirmed?: true
    /** Assistant message whose turn read this instruction (present when `status === 'consumed'`). */
    assistantMessageId?: string
    /** Last part ID in that assistant message before the agent read this instruction; null = before part 0. */
    afterPartId?: string | null
  }
}

/** Whether a tool part still waits for its outcome. */
export function isOpenToolPart(part: MessagePart): part is Extract<MessagePart, { type: 'tool' }> {
  return (
    part.type === 'tool' &&
    (part.state.status === 'running' || part.state.status === 'pending' || part.state.status === 'awaiting-permission')
  )
}

/** The parts of a turn that ended early: each tool still waiting for its outcome ends as aborted. */
export function abortOpenToolParts(parts: MessagePart[]): MessagePart[] {
  return parts.map((p) =>
    isOpenToolPart(p)
      ? {
          ...p,
          state: {
            status: 'error',
            error: 'Aborted',
            ...('sub' in p.state && p.state.sub ? { sub: p.state.sub } : {}),
          },
        }
      : p
  )
}

export interface PendingChatQuestion {
  messageId: string
  toolCallId: string
  questions: ChatQuestion[]
}

export function findPendingChatQuestion(messages: readonly ChatMessage[]): PendingChatQuestion | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]
    if (message.role !== 'assistant') continue
    for (let j = message.parts.length - 1; j >= 0; j--) {
      const part = message.parts[j]
      if (part.type !== 'tool') continue
      const unwrapped = unwrapCursorMcpToolCall(part.toolName, part.input)
      if (unwrapped.toolName !== 'ask_question') continue
      if (part.state.status !== 'running' && part.state.status !== 'pending') continue
      const questions = chatQuestionsFromInput(unwrapped.input)
      if (questions.length > 0) return { messageId: message.id, toolCallId: part.toolCallId, questions }
    }
    break
  }
  return null
}

export function mergePendingChatQuestions(
  messages: readonly ChatMessage[],
  conversationId: string,
  pendingQuestions: readonly PendingChatQuestion[]
): ChatMessage[] {
  if (pendingQuestions.length === 0) return messages.slice()
  const next = messages.slice()

  for (const pending of pendingQuestions) {
    const toolPart: Extract<MessagePart, { type: 'tool' }> = {
      type: 'tool',
      id: pending.toolCallId,
      toolCallId: pending.toolCallId,
      toolName: 'ask_question',
      input: { questions: pending.questions },
      state: { status: 'running' },
    }
    const messageIndex = next.findIndex((message) => message.id === pending.messageId && message.role === 'assistant')
    if (messageIndex < 0) {
      next.push({
        id: pending.messageId,
        conversationId,
        role: 'assistant',
        parts: [toolPart],
        createdAt: Date.now(),
      })
      continue
    }

    const message = next[messageIndex]
    const parts = message.parts.slice()
    const partIndex = parts.findIndex((part) => part.type === 'tool' && part.toolCallId === pending.toolCallId)
    if (partIndex < 0) parts.push(toolPart)
    else parts[partIndex] = toolPart
    next[messageIndex] = { ...message, parts }
  }

  return next
}

export type ChatErrorCode =
  | 'claude-authentication-required'
  | 'claude-code-not-installed'
  | 'claude-code-incompatible'
  | 'codex-accounts-exhausted'
  | 'claude-accounts-exhausted'
  | 'review-loop-process-interrupted'
  /** The app stopped (a crash or a killed process) while this turn ran; found at the next start. */
  | 'process-interrupted'
  /** The build lacks the provider's public OAuth configuration; installing its runtime cannot fix it. */
  | 'subscription-provider-not-configured'
  /** Automatic stops of a BYOK turn (docs/chat-context.md, "Stopping and queueing"). */
  | 'tool-loop-stopped'
  | 'invalid-tool-calls-stopped'
  | 'repetitive-output-stopped'

export type ChatStreamEvent =
  | {
      kind: 'runtime-capabilities'
      midTurnSteering: boolean
      liveReasoningUpdate: boolean
      /** Efforts the active execution accepts for a live change. Empty when unknown or unsupported. */
      liveReasoningEfforts: readonly string[]
      /** Whether the active execution accepts clearing the effort back to the provider default. */
      liveReasoningReset: boolean
      /** Diagnostic identity of the active harness. Never an authorization signal. */
      activeHarnessProfile: ChatActiveHarnessProfile | null
    }
  | { kind: 'steering-accepted'; message: ChatMessage }
  /**
   * Questions a running tool is waiting on, replacing the previous list. ask_question cards come from their tool
   * part; this also covers confirmations asked from inside other tools (for example starting conversations).
   */
  | { kind: 'questions-pending'; questions: PendingChatQuestion[] }
  | {
      kind: 'message-start'
      messageId: string
      model?: ChatModelRef
      createdAt: number
      responseStartedAt: number

      source?: ChatMessage['source']
      space?: ChatMessage['space']
      reviewLoop?: ChatReviewLoopMeta
    }
  /** A finished message the host added to the conversation while another one may still be streaming. */
  | { kind: 'message-added'; message: ChatMessage }
  | { kind: 'context-usage'; messageId: string; snapshot: ChatContextSnapshot }
  | { kind: 'compaction-progress'; messageId: string; progress: ChatCompactionProgress }
  /** Manual compaction released its reservation; only completed work may advance the send queue. */
  | { kind: 'compaction-finished'; status: 'completed' | 'failed' | 'cancelled' }
  | { kind: 'background-compaction'; state: BackgroundCompactionStatus }
  | { kind: 'text-start'; messageId: string; partId: string }
  | { kind: 'text-delta'; messageId: string; partId: string; delta: string }
  | { kind: 'reasoning-start'; messageId: string; partId: string }
  | { kind: 'reasoning-delta'; messageId: string; partId: string; delta: string }
  | { kind: 'tool-input-start'; messageId: string; toolCallId: string; toolName: string }
  | { kind: 'tool-call'; messageId: string; toolCallId: string; toolName: string; input: unknown }
  | { kind: 'tool-state'; messageId: string; toolCallId: string; state: ToolState }
  | {
      kind: 'generated-image'
      messageId: string
      partId: string
      artifactId: string
      name: string
      mediaType: string
      revisedPrompt?: string
      byteSize?: number
    }
  | {
      kind: 'compaction'
      messageId: string
      partId: string
      origin?: 'prepared' | 'manual'
      /** Insert after this durable part; absent preserves the legacy append behavior. */
      afterPartId?: string
      text: string
      strategy?: 'summary' | 'openai-native' | 'claude-native' | 'codex-native'
      degraded?: boolean
      usage?: ChatUsage
    }
  | { kind: 'finish'; messageId: string; finishReason: string; usage?: ChatUsage; responseDurationMs: number }
  /** A plugin hook's message, or its failure: shown above the composer, never stored. */
  | { kind: 'hook-notice'; plugin: string; event: string; text: string; level: 'info' | 'error' }
  | { kind: 'aborted'; messageId?: string; usage?: ChatUsage; responseDurationMs?: number }
  | {
      kind: 'error'
      messageId?: string
      message: string
      code?: ChatErrorCode
      removeAssistantText?: boolean
      usage?: ChatUsage
      responseDurationMs?: number
    }

export interface ChatPermissionRequest {
  id: string
  conversationId: string
  toolCallId?: string
  toolName: string
  action: string
  title: string
  resources: string[]
  /** Exact text under review (the whole command, line breaks included); resources may only hold its segments. */
  preview?: string

  allowAlways?: boolean
}

export type PermissionReply = 'once' | 'always' | 'reject'

export type ChatPermissionEvent =
  | { kind: 'request'; request: ChatPermissionRequest }
  | { kind: 'resolved'; requestId: string; toolCallId?: string; decision: 'allow' | 'deny' }

export interface ChatQueuedAttachmentSummary {
  name: string
  kind: ChatAttachmentKind
  mediaType: string
}

/** Lightweight summary of a message waiting in the host's chat queue, broadcast to renderers and phones. */
export interface ChatQueuedMessage {
  id: string
  text: string
  attachments: ChatQueuedAttachmentSummary[]
  agentMentions: StructuredAgentMentionDraft[]
  createdAt: number
}

/** Full queued entry returned when a desktop composer pops a message back into the input field for editing. */
export interface ChatQueuedMessagePayload {
  id: string
  text: string
  attachments: ChatAttachmentInput[]
  agentMentions: StructuredAgentMentionDraft[]
  createdAt: number
}

export interface ChatRuntimeState {
  streaming: boolean
  /** The running turn is a Maestro's backstage work: its message does not show in the conversation. */
  backstage?: boolean
  /** Manual/preflight compaction, including its native binding cleanup. */
  compacting?: boolean
  backgroundCompaction?: BackgroundCompactionStatus
  pendingPermissions: ChatPermissionRequest[]
  pendingQuestions: PendingChatQuestion[]
  /** Messages waiting in the host's queue for the current turn or compaction to end. */
  queuedMessages?: ChatQueuedMessage[]

  midTurnSteering: boolean
  liveReasoningUpdate: boolean
  liveReasoningEfforts: readonly string[]
  liveReasoningReset: boolean
  activeHarnessProfile: ChatActiveHarnessProfile | null
}

/**
 * Validated, extensible identity of the active harness. It exists for diagnostics: the interface must
 * consult effective capabilities, never compare this value to decide what an action may do.
 */
export type ChatActiveHarnessProfile = HarnessProfileIdentity

export type ChatProviderKind =
  | 'anthropic'
  | 'openai'
  | 'openai-responses'
  | 'codex-subscription'
  | 'github-copilot-subscription'
  | 'claude-subscription'
  | 'grok-subscription'
  | 'cursor-subscription'
  | 'antigravity-subscription'

export type ChatSubscriptionProviderKind = Extract<
  ChatProviderKind,
  | 'codex-subscription'
  | 'github-copilot-subscription'
  | 'claude-subscription'
  | 'grok-subscription'
  | 'cursor-subscription'
  | 'antigravity-subscription'
>

export const CHAT_SUBSCRIPTION_PROVIDER_KINDS: readonly ChatSubscriptionProviderKind[] = [
  'codex-subscription',
  'github-copilot-subscription',
  'claude-subscription',
  'grok-subscription',
  'cursor-subscription',
  'antigravity-subscription',
]

export function isChatSubscriptionProviderKind(kind: string | null | undefined): kind is ChatSubscriptionProviderKind {
  return kind != null && (CHAT_SUBSCRIPTION_PROVIDER_KINDS as readonly string[]).includes(kind)
}

// ----------------------------------------------------------------------------

// ----------------------------------------------------------------------------

export interface FrozenChatSelection {
  /** Effective Cursor model and catalog parameters, frozen for isolated execution. */
  cursorModelSelection?: {
    modelId: string
    params: ReadonlyArray<{ id: string; value: string }>
  }

  providerId: string
  modelId: string
  reasoning?: string

  reasoningEffort?: string
  fastMode: boolean

  serviceTier?: string

  resolvedModelId?: string

  /** Frozen behavioral contract. null/absent means the legacy prompt path. */
  behaviorProfileId?: string | null

  identityFingerprint?: string

  identityEpoch?: number

  providerFingerprint?: string

  /**
   * Physical accounts the frozen execution may use, in failover order, each with the identity it had at freeze.
   * Present only for a Claude/Codex account whose fallback route was enabled; the first entry is `providerId`.
   * Accounts switch only on quota or unavailability; one re-logged as another identity ends the execution.
   */
  failoverRoute?: ReadonlyArray<FrozenFailoverAccount>
  /** Active-account selection this profile was frozen from; later rounds start where its pool points then. */
  accountPoolProviderId?: string
}

export interface FrozenFailoverAccount {
  providerId: string
  identityFingerprint?: string
  identityEpoch?: number
}

export type FrozenChatExecutionProfile = FrozenChatSelection

export type InternalTurnOutcome =
  | {
      status: 'success'
      assistantMessageId: string | null
      summaryText?: string
      submittedPlan?: { version: number; title?: string; content: string }
    }
  | { status: 'error'; error: string; assistantMessageId: string | null }
  | { status: 'cancelled'; assistantMessageId: string | null }

export interface InternalTurnHandle {
  executionId: string
  conversationId: string
  assistantMessageId: () => string | null
  done: Promise<InternalTurnOutcome>
  cancel(): void
}

// ----------------------------------------------------------------------------

// ----------------------------------------------------------------------------

export interface ChatSubscriptionAccount {
  id: string
  kind: ChatSubscriptionProviderKind
  label: string
  createdAt: number
}

export interface ChatSubscriptionFailoverRoute {
  primaryProviderId: string
  enabled: boolean
  fallbackProviderIds: string[]
}

export interface ChatSubscriptionFailoverConfigV1 {
  version: 1
  routes: ChatSubscriptionFailoverRoute[]
}

export interface ChatSubscriptionFailoverEvent {
  scope: 'root' | 'subagent' | 'helper'
  fromProviderId: string
  toProviderId: string
  reason: string
  resetsAt?: number | null
  /** `model`: the work moved to another provider/model of the fallback list; absent: another account. */
  kind?: 'account' | 'model'
  fromModelId?: string
  toModelId?: string
  /** Classified failure reason (model-fallback/error-classifier) for a model switch. */
  reasonKind?: string
}

/** One entry of the ordered model fallback list. */
export interface ChatModelFallbackCandidate {
  providerId: string
  modelId: string
  /** Effort for this model; absent uses the model's default (never the primary's effort). */
  reasoning?: string
  fastMode?: boolean
}

/** Global ordered fallback list used when a model fails with quota, rate limit, billing, auth or overflow. */
export interface ChatModelFallbackConfigV1 {
  version: 1
  enabled: boolean
  fallbacks: ChatModelFallbackCandidate[]
}

export const SUBSCRIPTION_ACCOUNT_ID_SEPARATOR = '@'

/**
 * Account slot of the virtual active-account selection. `~` is outside real account ids, which managers reject,
 * so a selection that was not resolved to a physical account fails instead of reaching a wrong one.
 */
export const ACTIVE_ACCOUNT_SLOT = '~active'

export const SUBSCRIPTION_ACCOUNT_POOL_KINDS = ['claude-subscription', 'codex-subscription'] as const
export type ChatSubscriptionAccountPoolKind = (typeof SUBSCRIPTION_ACCOUNT_POOL_KINDS)[number]
/** drain: stay on an account until it runs out; prefer-active: return to the active account once it resets. */
export type ChatSubscriptionAccountPoolPolicy = 'drain' | 'prefer-active'

export interface ChatSubscriptionAccountPool {
  kind: ChatSubscriptionAccountPoolKind
  /** Physical accounts the active-account selection may run on, in rotation order. */
  memberProviderIds: string[]
  /** Drain: the account turns run on now. Prefer-active: the preferred account turns return to. */
  activeProviderId: string
  policy: ChatSubscriptionAccountPoolPolicy
  /** False while the pool follows every account of the provider. */
  customMembers: boolean
  /** Off: the active-account selection stays on the active account and never moves to another one. */
  enabled: boolean
  /** Accounts connected later join the end of the rotation. */
  autoJoin: boolean
}

export type ChatSubscriptionAccountPoolSwitchReason = 'exhausted' | 'manual'

export interface ChatSubscriptionAccountPoolSwitch {
  /** ISO time of the switch. */
  at: string
  fromProviderId: string
  toProviderId: string
  reason: ChatSubscriptionAccountPoolSwitchReason
}

export interface ChatSubscriptionAccountPoolInfo extends ChatSubscriptionAccountPool {
  /** Virtual provider id the selections store (`builtin_*@~active`). */
  providerId: string
  /** Localized picker name, with the active account's label. */
  name: string
  connected: boolean
  /** The account a turn starts on now: the active one, or under prefer-active the first member not out of quota. */
  currentProviderId?: string
  /** Members out of quota, with when they are tried again (ISO). */
  limitedUntil?: Record<string, string>
  /** Most recent first. */
  recentSwitches?: ChatSubscriptionAccountPoolSwitch[]
}

export interface ChatSubscriptionAccountPoolPatch {
  kind: ChatSubscriptionAccountPoolKind
  activeProviderId?: string
  policy?: ChatSubscriptionAccountPoolPolicy
  memberProviderIds?: string[]
  enabled?: boolean
  autoJoin?: boolean
}

export function accountPoolBaseProviderId(kind: ChatSubscriptionAccountPoolKind): string {
  return kind === 'claude-subscription' ? 'builtin_claude_subscription' : 'builtin_codex_subscription'
}

export function accountPoolKindOf(providerId: string | null | undefined): ChatSubscriptionAccountPoolKind | null {
  if (!providerId) return null
  const base = subscriptionBaseProviderId(providerId)
  if (base === 'builtin_claude_subscription') return 'claude-subscription'
  if (base === 'builtin_codex_subscription') return 'codex-subscription'
  return null
}

export function isActiveAccountProviderId(providerId: string | null | undefined): boolean {
  return accountPoolKindOf(providerId) !== null && subscriptionAccountId(providerId) === ACTIVE_ACCOUNT_SLOT
}

export function activeAccountProviderId(kind: ChatSubscriptionAccountPoolKind): string {
  return withSubscriptionAccount(accountPoolBaseProviderId(kind), ACTIVE_ACCOUNT_SLOT)
}

export function subscriptionAccountId(providerId: string | null | undefined): string | null {
  if (!providerId) return null
  const idx = providerId.indexOf(SUBSCRIPTION_ACCOUNT_ID_SEPARATOR)
  return idx > 0 ? providerId.slice(idx + 1) || null : null
}

/** Removes the account suffix to return the base provider ID (`builtin_*`). */
export function subscriptionBaseProviderId(providerId: string): string {
  const idx = providerId.indexOf(SUBSCRIPTION_ACCOUNT_ID_SEPARATOR)
  return idx > 0 ? providerId.slice(0, idx) : providerId
}

/** Provider families supported by ordered subscription account failover. */
export function isSubscriptionFailoverProviderId(providerId: string | null | undefined): boolean {
  if (!providerId) return false
  if (subscriptionAccountId(providerId) === ACTIVE_ACCOUNT_SLOT) return false
  const base = subscriptionBaseProviderId(providerId)
  return base === 'builtin_codex_subscription' || base === 'builtin_claude_subscription'
}

/** Stable provider-family identities. Credentials and account labels always stay local. */
export const PORTABLE_EXECUTION_BUILTIN_PROVIDER_IDS = [
  'builtin_codex_subscription',
  'builtin_github_copilot_subscription',
  'builtin_claude_subscription',
  'builtin_grok_subscription',
  'builtin_cursor_subscription',
] as const

/** Portable shared configs deliberately exclude random BYOK IDs and account-scoped built-in IDs. */
export function isPortableExecutionBuiltinProviderId(providerId: string | null | undefined): boolean {
  if (!providerId || providerId !== subscriptionBaseProviderId(providerId)) return false
  return (PORTABLE_EXECUTION_BUILTIN_PROVIDER_IDS as readonly string[]).includes(providerId)
}

const PORTABLE_EXECUTION_ACCOUNT_SLOT_ID =
  /^acc_[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

export function isPortableExecutionProviderId(providerId: string | null | undefined): boolean {
  if (!providerId) return false
  const baseProviderId = subscriptionBaseProviderId(providerId)
  if (!isPortableExecutionBuiltinProviderId(baseProviderId)) return false
  if (providerId === baseProviderId) return true
  const accountId = subscriptionAccountId(providerId)
  return accountId !== null && PORTABLE_EXECUTION_ACCOUNT_SLOT_ID.test(accountId)
}

export function withSubscriptionAccount(baseProviderId: string, accountId: string | null): string {
  return accountId ? `${baseProviderId}${SUBSCRIPTION_ACCOUNT_ID_SEPARATOR}${accountId}` : baseProviderId
}

export type ChatSubscriptionAuthState = 'unavailable' | 'signed-out' | 'signing-in' | 'signed-in' | 'error'

export interface ChatSubscriptionAuthStatus {
  /** Per-account credential persistence; absent for runtimes that manage their own login. */
  storageMode?: 'secure' | 'memory'
  state: ChatSubscriptionAuthState

  authenticated: boolean

  accountId?: string | null
  email?: string | null

  username?: string | null
  planType?: string | null

  enterpriseUrl?: string | null
  /** While `signing-in`: the provider's sign-in page, offered for copying when no browser opened. */
  authUrl?: string
  /** While `signing-in`: a sign-in page whose code or callback URL must be pasted back to finish sign-in. */
  manualUrl?: string
  /**
   * While `unavailable` because the runtime the account needs is missing or too old: the slot still holds a sign-in,
   * used again once that is fixed. `email` names it when known.
   */
  savedSignIn?: boolean
  error?: string
  errorCode?: ChatErrorCode
}

/** The subscriptions whose providers report quota usage. */
export const CHAT_SUBSCRIPTION_USAGE_PROVIDER_KINDS = [
  'codex-subscription',
  'claude-subscription',
  'antigravity-subscription',
] as const satisfies readonly ChatSubscriptionProviderKind[]

export type ChatSubscriptionUsageProviderKind = (typeof CHAT_SUBSCRIPTION_USAGE_PROVIDER_KINDS)[number]

export function supportsSubscriptionUsage(
  providerKind: string | null | undefined
): providerKind is ChatSubscriptionUsageProviderKind {
  return (CHAT_SUBSCRIPTION_USAGE_PROVIDER_KINDS as readonly string[]).includes(providerKind ?? '')
}

export type ChatSubscriptionUsageWindowKind = 'five-hour' | 'weekly' | 'weekly-model' | 'other'

export interface ChatSubscriptionUsageWindow {
  id: string
  kind: ChatSubscriptionUsageWindowKind
  usedPercent: number

  resetsAt: number | null

  durationMins: number | null

  label?: string
}

export interface ChatSubscriptionUsageReady {
  state: 'ready'
  providerKind: ChatSubscriptionProviderKind
  accountId: string | null
  fetchedAt: number
  windows: ChatSubscriptionUsageWindow[]
}

export interface ChatSubscriptionUsageUnsupported {
  state: 'unsupported'
  providerKind: ChatSubscriptionProviderKind
  accountId: string | null
  reason?: 'provider' | 'excluded' | 'unavailable'
}

export interface ChatSubscriptionUsageError {
  state: 'error'
  providerKind: ChatSubscriptionProviderKind
  accountId: string | null
  error: string
}

export type ChatSubscriptionUsage =
  | ChatSubscriptionUsageReady
  | ChatSubscriptionUsageUnsupported
  | ChatSubscriptionUsageError

export interface ChatSubscriptionLoginResult {
  ok: boolean

  authUrl?: string
  /** A page that shows a code to paste back, for when the browser does not open or cannot reach the app (Claude). */
  manualUrl?: string

  verificationUrl?: string
  userCode?: string
  status?: ChatSubscriptionAuthStatus
  error?: string
}

/** Longest sign-in code a Claude manual page shows that Maestrly forwards. */
export const CLAUDE_LOGIN_CODE_MAX_LENGTH = 2048

/** Longest sign-in code or full callback URL a Google AI manual page shows that Maestrly forwards. */
export const ANTIGRAVITY_LOGIN_CODE_MAX_LENGTH = 2048

export interface ChatSubscriptionCodeResult {
  ok: boolean
  error?: 'unknown-account' | 'not-waiting' | 'invalid-code'
}

export interface ChatSubscriptionLogoutResult {
  ok: boolean
  status?: ChatSubscriptionAuthStatus
  error?: string
}

export type CodexSubscriptionAuthState = ChatSubscriptionAuthState
export type CodexSubscriptionAuthStatus = ChatSubscriptionAuthStatus
export type CodexSubscriptionLoginResult = ChatSubscriptionLoginResult

export function isOfficialOpenAIProvider(baseURL: string): boolean {
  try {
    return new URL(baseURL).host === 'api.openai.com'
  } catch {
    return false
  }
}

export function defaultProviderKind(baseURL: string): ChatProviderKind {
  try {
    const host = new URL(baseURL).host
    if (host === 'api.anthropic.com') return 'anthropic'
    if (host === 'api.openai.com') return 'openai-responses'
    return 'openai'
  } catch {
    return 'openai'
  }
}

export function effectiveProviderKind(baseURL: string, kind?: ChatProviderKind): ChatProviderKind {
  if (isOfficialOpenAIProvider(baseURL)) return 'openai-responses'
  return kind ?? defaultProviderKind(baseURL)
}

export interface ChatProviderInfo {
  id: string
  name: string
  baseURL: string
  apiKeyPresent: boolean

  builtIn?: boolean

  connected?: boolean

  kind?: ChatProviderKind

  accountId?: string | null

  accountLabel?: string

  /** Renderer-side entry for the active-account selection; never present in `ChatConfig.providers`. */
  accountPool?: true

  /** Last check of the saved API key against the provider; absent until one ran for this key. */
  keyCheck?: ChatProviderKeyCheck
}

/**
 * accepted: the provider answered the check. rejected: it refused the key (HTTP 401/403). unverified: the check could
 * not tell (network failure, timeout, no `/models`, other HTTP errors); the key stays saved and usable.
 */
export type ChatProviderKeyCheckOutcome = 'accepted' | 'rejected' | 'unverified'

export interface ChatProviderKeyCheck {
  outcome: ChatProviderKeyCheckOutcome
  /** HTTP status of the check when the provider answered. */
  status?: number
  /** Provider message, redacted: never contains the key. */
  detail?: string
  checkedAt: number
}

export function isChatProviderKeyRejected(provider: Pick<ChatProviderInfo, 'keyCheck'>): boolean {
  return provider.keyCheck?.outcome === 'rejected'
}

export function isChatProviderConnected(provider: ChatProviderInfo): boolean {
  return provider.connected ?? provider.apiKeyPresent
}

export interface ChatProviderPreset {
  name: string
  baseURL: string
  apiKeyUrl?: string

  kind?: ChatProviderKind
}

export interface McpServerInfo {
  unavailable?: boolean
  id: string
  name: string
  transport: 'http' | 'stdio' | 'sse'
  enabled: boolean
  url?: string
  command?: string
  /** Set for servers an installed plugin provides; they are managed in Settings → Plugins. */
  plugin?: { key: string; displayName: string }
  /** OAuth sign-in of a remote server: absent when none is known to be needed. */
  oauth?: McpOAuthSummaryDto
}

/** One signed-in account of a remote MCP server. */
export interface McpOAuthAccountDto {
  id: string
  /** Unique per server; the model names the account by it. */
  label: string
  email: string | null
  /** Conversations the account serves: all of them, or those of selected projects. */
  scope: PluginScope
  status: 'connected' | 'needs-auth'
}

/** OAuth sign-in of a remote MCP server: its accounts and the person's own client, never a token or a secret. */
export interface McpOAuthSummaryDto {
  /** The server asked for a sign-in that no account answers yet. */
  needsAuth: boolean
  accounts: McpOAuthAccountDto[]
  client: { clientId: string } | null
}

/** Outcome of signing in to a remote MCP server from this computer. */
export type McpOAuthConnectResult =
  | { ok: true; accountId: string }
  | {
      ok: false
      error:
        | 'cancelled'
        | 'timeout'
        | 'denied'
        | 'registration-unsupported'
        | 'discovery-failed'
        | 'unavailable'
        | 'server-changed'
        | 'storage'
        | 'failed'
        | 'label-taken'
        | 'port-in-use'
      /** With `registration-unsupported`: the authorization server, where the person registers their own client. */
      issuer?: string
    }

/** The loopback ports of sign-ins with the person's own OAuth client: one per server, in this range. */
export const MCP_OAUTH_OWN_CLIENT_PORTS = { first: 41_000, count: 1_000 } as const

/**
 * The redirect URL of every sign-in to a server with the person's own OAuth client, so it is registered once with the
 * client's provider: some, such as Slack, accept only the redirect URLs they know, port included. It depends only on
 * the server's id, so this computer and the window that shows it agree. Sign-ins that register an app get a random
 * port instead.
 */
export function mcpOAuthOwnClientRedirectUri(serverId: string): string {
  return `http://127.0.0.1:${mcpOAuthOwnClientPort(serverId)}/callback`
}

export function mcpOAuthOwnClientPort(serverId: string): number {
  let hash = 0x811c9dc5
  for (let i = 0; i < serverId.length; i++) hash = Math.imul(hash ^ serverId.charCodeAt(i), 0x01000193) >>> 0
  return MCP_OAUTH_OWN_CLIENT_PORTS.first + (hash % MCP_OAUTH_OWN_CLIENT_PORTS.count)
}

/** A new account (optionally labelled and scoped), or with `accountId` an account signed in again. */
export interface McpOAuthConnectOptions {
  accountId?: string
  label?: string
  scope?: PluginScope
}

export interface ChatConfig {
  memory?: MemorySettings
  providers: ChatProviderInfo[]

  presets: ChatProviderPreset[]

  mcpServers: McpServerInfo[]

  appToolsEnabled: boolean
  /** Global state of each app-tool group. Absent means every group is on. */
  appToolGroups?: AppToolGroupState

  imageGenEnabled: boolean
  /** Subscription that draws images. Absent on hosts that predate the choice, whose settings then omit it. */
  imageGenProvider?: ImageGenProvider
  /** Generated interfaces: the inline HTML instructions in the prompt and the preview tool. Default on. */
  generatedInterfacesEnabled: boolean

  /**
   * Selected provider and whether each key is stored; never the keys themselves. Absent on hosts that predate web
   * search, whose settings then omit the section.
   */
  webSearch?: WebSearchConfig

  bashFiltersEnabled: boolean

  openAIHarnessEnabled: boolean

  astraHarnessEnabled: boolean

  storageMode: 'secure' | 'unavailable'

  defaultSelection: ChatModelRef | null

  defaultReasoning: string

  defaultFastMode?: boolean

  backgroundCompaction?: BackgroundCompactionConfig

  imageInterpreter: ChatImageInterpreter | null
  /**
   * Superseded by `subscriptionAccountPools`: `routes` is always empty and is kept only for older clients, which read
   * it unguarded.
   */
  subscriptionFailover: {
    supportedKinds: ChatSubscriptionProviderKind[]
    routes: ChatSubscriptionFailoverRoute[]
  }
  /** One entry per provider with two or more accounts; absent on older hosts. */
  subscriptionAccountPools?: ChatSubscriptionAccountPoolInfo[]
  /** Fallback between providers and models (absent from hosts that do not offer it). */
  modelFallback?: ChatModelFallbackConfigV1
}

export interface ChatHistoryPageRequest {
  beforeSeq?: number
  aroundSeq?: number
  limit?: number
  /** Only the messages of one space of a Maestro conversation; absent: every message. */
  space?: 'conversation' | 'backstage'
}

export interface ChatHistoryPage {
  messages: ChatMessage[]

  /** With `space: 'conversation'`: the backstage stretches between the messages of this page. */
  backstageRuns?: import('./maestro-backstage').ChatBackstageRun[]
  /** With it, when the page reaches the newest message: the newest backstage answer, for what it says of the context. */
  backstageTail?: ChatMessage

  hasMore: boolean

  earliestSeq: number | null

  latestSeq?: number | null

  hasMoreAfter?: boolean
}

export interface ChatSearchHit {
  messageId: string

  /** The message shows backstage, not in the conversation. */
  space?: 'backstage'

  seq: number

  snippet: string
}

export interface ChatPerModelUsage {
  providerId: string | null
  modelId: string | null
  input: number
  output: number
  cachedInput: number
  cacheCreate: number
  subInput: number
  subOutput: number
  subCachedInput: number
  subCacheCreate: number

  runtimeEstimatedCostUsd?: number

  catalogInput?: number
  catalogOutput?: number
  catalogCacheRead?: number
  catalogCacheCreate?: number
}

export interface ChatContextProjection {
  /** Occupancy that the currently selected provider/model will use for its next request. */
  usedTokens: number
  /** Native runtime/session usage, or the provider-neutral transcript reconstructed by Maestrly. */
  source: 'runtime-usage' | 'portable-transcript'
  /** Portable tokenization is conservative because providers tokenize text and images differently. */
  quality: 'measured' | 'estimated'
  /** Runtime-reported effective window when it belongs to this exact target. */
  modelContextWindow?: number
  /**
   * The target's runtime has not measured its occupancy (it reports none, or none for this session). `usedTokens`
   * then counts only Maestrly's transcript, without the runtime's own instructions and tools, so it is no reading of
   * the context size: it remains the floor admission checks use.
   */
  occupancyUnknown?: true
}

export interface ChatHistoryStats {
  lastUsage: ChatUsage | null

  lastModel?: ChatModelRef | null
  /** Target-specific next-request projection; unlike lastUsage, it never leaks usage from another runtime. */
  contextProjection?: ChatContextProjection

  perModel: ChatPerModelUsage[]
  /** Distinct model IDs used for compatibility and UI lookup. */
  modelIds: string[]

  bytesSaved: number
}

// ----------------------------------------------------------------------------

// ----------------------------------------------------------------------------

function patchMessage(
  messages: ChatMessage[],
  messageId: string,
  patch: (m: ChatMessage) => ChatMessage
): ChatMessage[] {
  let found = false
  const next = messages.map((m) => {
    if (m.id !== messageId) return m
    found = true
    return patch(m)
  })
  if (!found) return messages
  return next
}

function lastPart<T extends MessagePart['type']>(
  parts: MessagePart[],
  type: T,
  id: string
): Extract<MessagePart, { type: T }> | undefined {
  for (let i = parts.length - 1; i >= 0; i--) {
    const p = parts[i]
    if (p.type === type && p.id === id) return p as Extract<MessagePart, { type: T }>
  }
  return undefined
}

export function applyChatEvent(messages: ChatMessage[], ev: ChatStreamEvent): ChatMessage[] {
  switch (ev.kind) {
    case 'runtime-capabilities':
    case 'hook-notice':
      return messages
    case 'steering-accepted':
      return messages.some((message) => message.id === ev.message.id)
        ? messages.map((message) => (message.id === ev.message.id ? ev.message : message))
        : [...messages, ev.message]
    case 'message-added':
      return messages.some((message) => message.id === ev.message.id) ? messages : [...messages, ev.message]
    case 'message-start': {
      if (messages.some((m) => m.id === ev.messageId)) {
        return patchMessage(messages, ev.messageId, (m) => {
          const nextStarted =
            m.responseDurationMs == null && m.responseStartedAt == null
              ? { responseStartedAt: ev.responseStartedAt }
              : {}
          const nextSource = !m.source && ev.source ? { source: ev.source } : {}
          const nextLoop = !m.reviewLoop && ev.reviewLoop ? { reviewLoop: ev.reviewLoop } : {}
          const nextSpace = !m.space && ev.space ? { space: ev.space } : {}
          if (!nextStarted.responseStartedAt && !nextSource.source && !nextLoop.reviewLoop && !nextSpace.space) return m
          return { ...m, ...nextStarted, ...nextSource, ...nextLoop, ...nextSpace }
        })
      }
      const msg: ChatMessage = {
        id: ev.messageId,
        conversationId: messages[0]?.conversationId ?? '',
        role: 'assistant',
        parts: [],
        model: ev.model,
        createdAt: ev.createdAt,
        responseStartedAt: ev.responseStartedAt,
        ...(ev.source ? { source: ev.source } : {}),
        ...(ev.space ? { space: ev.space } : {}),
        ...(ev.reviewLoop ? { reviewLoop: ev.reviewLoop } : {}),
      }
      return [...messages, msg]
    }
    case 'context-usage':
      return patchMessage(messages, ev.messageId, (m) =>
        m.contextSnapshot && m.contextSnapshot.sequence >= ev.snapshot.sequence
          ? m
          : { ...m, contextSnapshot: ev.snapshot }
      )
    case 'compaction-progress':
      return patchMessage(messages, ev.messageId, (m) => {
        const previous = m.compactionProgress
        if (previous && previous.updatedAt > ev.progress.updatedAt) return m
        if (
          previous?.id === ev.progress.id &&
          previous.status !== 'running' &&
          previous.status !== 'retrying' &&
          (ev.progress.status === 'running' || ev.progress.status === 'retrying')
        )
          return m
        return { ...m, compactionProgress: ev.progress }
      })
    case 'text-start':
      return patchMessage(messages, ev.messageId, (m) => ({
        ...m,
        parts: [...m.parts, { type: 'text', id: ev.partId, text: '' }],
      }))
    case 'text-delta':
      return patchMessage(messages, ev.messageId, (m) => {
        const parts = m.parts.slice()
        const existing = lastPart(parts, 'text', ev.partId)
        if (existing) {
          const idx = parts.lastIndexOf(existing)
          parts[idx] = { ...existing, text: existing.text + ev.delta }
        } else {
          parts.push({ type: 'text', id: ev.partId, text: ev.delta })
        }
        return { ...m, parts }
      })
    case 'reasoning-start':
      return patchMessage(messages, ev.messageId, (m) => ({
        ...m,
        parts: [...m.parts, { type: 'reasoning', id: ev.partId, text: '' }],
      }))
    case 'reasoning-delta':
      return patchMessage(messages, ev.messageId, (m) => {
        const parts = m.parts.slice()
        const existing = lastPart(parts, 'reasoning', ev.partId)
        if (existing) {
          const idx = parts.lastIndexOf(existing)
          parts[idx] = { ...existing, text: existing.text + ev.delta }
        } else {
          parts.push({ type: 'reasoning', id: ev.partId, text: ev.delta })
        }
        return { ...m, parts }
      })
    case 'tool-input-start':
      return patchMessage(messages, ev.messageId, (m) => {
        if (m.parts.some((p) => p.type === 'tool' && p.toolCallId === ev.toolCallId)) return m
        return {
          ...m,
          parts: [
            ...m.parts,
            {
              type: 'tool',
              id: ev.toolCallId,
              toolCallId: ev.toolCallId,
              toolName: ev.toolName,
              input: undefined,
              state: { status: 'pending' },
            },
          ],
        }
      })
    case 'tool-call':
      return patchMessage(messages, ev.messageId, (m) => {
        const parts = m.parts.slice()
        const idx = parts.findIndex((p) => p.type === 'tool' && p.toolCallId === ev.toolCallId)
        if (idx >= 0) {
          const prev = parts[idx] as Extract<MessagePart, { type: 'tool' }>
          parts[idx] = { ...prev, toolName: ev.toolName, input: ev.input }
        } else {
          parts.push({
            type: 'tool',
            id: ev.toolCallId,
            toolCallId: ev.toolCallId,
            toolName: ev.toolName,
            input: ev.input,
            state: { status: 'pending' },
          })
        }
        return { ...m, parts }
      })
    case 'tool-state':
      return patchMessage(messages, ev.messageId, (m) => {
        const parts = m.parts.slice()
        const idx = parts.findIndex((p) => p.type === 'tool' && p.toolCallId === ev.toolCallId)
        if (idx < 0) return m
        const prev = parts[idx] as Extract<MessagePart, { type: 'tool' }>
        parts[idx] = { ...prev, state: ev.state }
        return { ...m, parts }
      })
    case 'generated-image':
      return patchMessage(messages, ev.messageId, (m) => {
        const part: MessagePart = {
          type: 'generated-image',
          id: ev.partId,
          artifactId: ev.artifactId,
          name: ev.name,
          mediaType: ev.mediaType,
          ...(ev.revisedPrompt ? { revisedPrompt: ev.revisedPrompt } : {}),
          ...(typeof ev.byteSize === 'number' ? { byteSize: ev.byteSize } : {}),
        }
        const idx = m.parts.findIndex((p) => p.type === 'generated-image' && p.id === ev.partId)
        if (idx < 0) return { ...m, parts: [...m.parts, part] }
        const parts = m.parts.slice()
        parts[idx] = part
        return { ...m, parts }
      })
    case 'compaction':
      return patchMessage(messages, ev.messageId, (m) => ({
        ...m,
        parts: m.parts.some((p) => p.type === 'compaction' && p.id === ev.partId)
          ? m.parts
          : (() => {
              const marker: MessagePart = {
                type: 'compaction',
                id: ev.partId,
                text: ev.text,
                ...(ev.origin ? { origin: ev.origin } : {}),
                ...(ev.strategy ? { strategy: ev.strategy } : {}),
                ...(ev.degraded ? { degraded: true } : {}),
              }
              if (!ev.afterPartId) return [...m.parts, marker]
              const afterIndex = m.parts.findIndex((part) => part.id === ev.afterPartId)
              if (afterIndex < 0) return m.parts
              return [...m.parts.slice(0, afterIndex + 1), marker, ...m.parts.slice(afterIndex + 1)]
            })(),
        usage: ev.usage ?? m.usage,
      }))
    case 'finish':
      return patchMessage(messages, ev.messageId, (m) => ({
        ...m,
        finishReason: ev.finishReason,
        usage: ev.usage,
        responseStartedAt: undefined,
        responseDurationMs: ev.responseDurationMs,
      }))
    case 'aborted':
      if (!ev.messageId) return messages

      return patchMessage(messages, ev.messageId, (m) => ({
        ...m,
        finishReason: m.finishReason ?? 'aborted',
        usage: ev.usage ?? m.usage,
        responseStartedAt: undefined,
        responseDurationMs: ev.responseDurationMs ?? m.responseDurationMs,
        parts: abortOpenToolParts(m.parts),
      }))
    case 'error':
      if (!ev.messageId) return messages
      return patchMessage(messages, ev.messageId, (m) => ({
        ...m,
        error: ev.message,
        errorCode: ev.code,
        parts: ev.removeAssistantText ? m.parts.filter((part) => part.type !== 'text') : m.parts,
        usage: ev.usage ?? m.usage,
        responseStartedAt: undefined,
        responseDurationMs: ev.responseDurationMs ?? m.responseDurationMs,
      }))
    default:
      return messages
  }
}
