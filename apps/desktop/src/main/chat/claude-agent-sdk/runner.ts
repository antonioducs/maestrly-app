import { hasPersonalMemoryTools, PERSONAL_MEMORY_TOOLS } from '../mcp'
import type { PermissionScope } from '../../../shared/conversation-scope'
import { governAutonomousTools, autonomousPolicy, AUTONOMOUS_INSTRUCTIONS } from '../autonomous'
import { createHash, randomUUID } from 'node:crypto'
import type {
  SDKCompactBoundaryMessage,
  SDKMessage,
  SDKResultMessage,
  SDKRateLimitInfo,
} from '@anthropic-ai/claude-agent-sdk'
import { jsonSchema, tool, type ToolSet } from 'ai'
import type {
  ChatMessage,
  ChatModelRef,
  ChatPermMode,
  ChatStreamEvent,
  ChatSubagentUsage,
  ChatSubscriptionFailoverEvent,
  MessagePart,
  SubagentRunMeta,
} from '../../../shared/chat'
import type { ChatBehavior } from '../../../shared/conversation-experience'
import { capabilityBehaviorFor } from '../../../shared/chat-mode'
import type { MaestroTurnSnapshotV1, PoolRoutingTurn } from '../../../shared/maestro'
import { applyChatEvent, toolOutputText } from '../../../shared/chat'
import { responseDurationMs } from '../../../shared/response-duration'
import { getConversation, getConvUiPrefs } from '../../store'
import { resolveAppToolAccess } from '../app-tool-access'
import { gitEnvInfo } from '../../git-service'
import { currentMaestroWorkerTurn, stageChatPlan } from '../maestro-worker-turn'
import type { ChatAgent } from '../agents'
import { listEffectiveAgents } from '../virtual-subagents'
import {
  getChatMessage,
  lastConversationContextMessage,
  runnerContextHistory,
  toPublicChatUsage,
  upsertChatMessage,
  type StoredChatMessage,
  type StoredChatUsage,
} from '../chat-store'
import { createDeltaCoalescer } from '../delta-coalescer'
import {
  activatePreparedCompaction,
  createBackgroundCompactionPrefixNotifier,
  historyWithCurrentAssistant,
  type PreparedBackgroundCompaction,
} from '../background-compaction/runner'
import { chatDiag } from '../diag-log'
import { buildAppTools, buildMcpTools } from '../mcp'
import { describeEphemeralToolImage } from '../image-interpreter'
import { describeEphemeralToolMedia } from '../media-interpreter'
import { adaptToolSetForModel } from '../tool-capabilities'
import { clipPersistedToolOutput } from '../message'
import type { PermissionBroker } from '../permission'
import { buildProjectContext } from '../project-context'
import type { QuestionBroker } from '../question-broker'
import { IN_TURN_COMPACT_RATIO, type NormalizedAiUsage } from '../runner'
import { renderSkillCatalogEntries, renderSkillContext, type ChatSkill } from '../skills'
import { findEffectiveSkill, mainAgentSkills } from '../skill-state'
import { SubagentCoordinator } from '../subagent-coordinator'
import { buildAndRenderSubagentDispatchCatalog } from '../subagent-dispatch-catalog'
import { createExplicitSubagentTurnState } from '../subagent-selection-guard'
import { detectExplicitSubagentsForTurn } from '../subagent-turn-request'
import { builtinToolNamesForMode, buildTools } from '../tools'
import { environmentLine } from '../tools/command-shell'
import { enableConversationDispatchTools } from '../tools/conversation-dispatch'
import { enableConversationLinkTools } from '../tools/conversation-link'
import { enableAssistantTools } from '../tools/assistant'
import { enableRoutineTools } from '../tools/routine-propose'
import type { GeneratedImageEmission, GeneratedImageUsage, ToolContext } from '../tools/util'
import {
  emitGeneratedImagePart,
  generateImageToolEnabled,
  GENERATE_IMAGE_TOOL_NAME,
  mergeGeneratedImageUsage,
} from '../image-gen'
import { recordModelCallUsage } from '../usage-diagnostics'
import {
  CLAUDE_AUTHENTICATION_REQUIRED_MESSAGE,
  claudeOAuthRefreshContentionMessage,
  claudeRefreshContentionRetryDelay,
  claudeRuntimeErrorMessage,
  claudeSubscriptionErrorMessage,
  isClaudeAuthenticationRequired,
  isClaudeOAuthRefreshContention,
  isClaudePromptTooLong,
  redactClaudeCredentials,
} from './errors'
import {
  getClaudeSubscriptionManager,
  type ClaudeSubscriptionAccountIdentity,
  type ClaudeSubscriptionManager,
} from './manager'
import { buildClaudeChatQueryOptions, buildClaudeCompactionQueryOptions } from './options'
import {
  buildClaudeSessionBinding,
  buildClaudeSessionPrompt,
  claudeSessionBindingMismatches,
  claudeSessionSeed,
  estimateClaudeSeedTokens,
  isClaudeSessionBindingCompatible,
  renderClaudeSeed,
  resolveClaudeSession,
  type ClaudeSeed,
} from './session'
import {
  clearClaudeSessionCleanup,
  getClaudeMessageMapping,
  getClaudeSessionBinding,
  putClaudeMessageMapping,
  putClaudeSessionBinding,
  queueClaudeSessionCleanup,
  markClaudeSessionCleanupFailed,
  reassignClaudeMessageMappings,
  retireClaudeSessionBinding,
  type ClaudeContextSnapshot,
  type ClaudeSessionUsageSnapshot,
} from './session-store'
import { createClaudeStreamMapper } from './stream-map'
import { createClaudeTaskRuntime, type ClaudeManagedTaskRunner } from './task-runtime'
import { withTaskComplexity } from '../subagent-route'
import { renderMaestroSwarmSection, renderPoolRoutingSection } from '../maestro-prompt'
import { buildSubagentSupervisionTools } from '../maestro-supervision-tools'
import {
  buildClaudeToolBridge,
  CLAUDE_DISALLOWED_NATIVE_TOOLS,
  CLAUDE_TOOL_SEARCH_TOOL,
  type ClaudeToolBridge,
} from './tools'
import { conversationShellEnv } from '../conversation-env'
import { normalizeClaudeUsage, type NormalizedClaudeUsage } from './usage'
import { claudeServedModelMismatch } from './served-model'
import { renderDesignUltraGuidance } from '../design-mode-prompt'
import { harnessFor } from '../harness/execution'
import { captureHarnessFlags } from '../harness/flags'
import {
  type MaestrlyBasePromptInput,
  buildMaestrlyBasePrompt,
  harnessEnvironmentContext,
  harnessUltraGuidance,
  hostAgentUltraGuidance,
} from '../harness/host-contracts'
import { generatedInterfacesEnabled } from '../generated-interfaces'
import { createHarnessPostToolUseHooks } from '../harness/adapters/claude'
import { createHarnessSnapshot } from '../harness/compatibility'
import type { ResolvedHarness } from '../harness/types'
import { portableContextLoad, type PortableSummaryProgress } from '../portable-context'
import { createContextProgressPublisher } from '../context-progress'
import { classifyClaudeQuotaFailure } from './quota-error'
import { createClaudeToolJournal, type ClaudeToolJournal } from './tool-journal'
import { beginClaudeAttempt } from '../subscription-failover/claude-attempts'
import {
  settleClaudeAttempt,
  type ClaudeRuntimeTarget,
  type ResolveClaudeTargetResult,
} from '../subscription-failover/claude-adapter'
import type { MarkExhaustedInfo } from '../subscription-failover/types'
import type { SteeringCallbacks } from '../active-steering'
import { createClaudeSteeringInput, type ClaudeInstruction } from './user-prompt'
import { hasHookEvent, runnerHookContext, wrapToolSetWithHooks } from '../plugin-hooks'

const MAX_IN_TURN_COMPACTIONS = 2
const PORTABLE_CONTINUE_PROMPT =
  'Continue the same assistant turn from the imported transcript. Do not repeat completed work or prior progress updates.'

export interface RunClaudeChatArgs extends SteeringCallbacks {
  conversationId: string
  projectId: string | null
  permissionScope?: PermissionScope
  cwd: string
  selection: ChatModelRef
  resolvedModelId?: string
  /** Harness contract resolved once at turn admission; undefined resolves locally for direct calls. */
  harness?: ResolvedHarness
  /** Runtime model id frozen for an isolated internal execution. */
  frozenResolvedModelId?: string
  mode: ChatBehavior
  maestro?: MaestroTurnSnapshotV1
  poolRouting?: PoolRoutingTurn
  permMode: ChatPermMode
  reasoningEffort?: string
  fastMode?: boolean
  maestrlyUltra?: boolean
  /** Runtime/model fallback flag for image inputs and tool results. */
  dropImages?: boolean
  manager: ClaudeSubscriptionManager
  accountIdentity: ClaudeSubscriptionAccountIdentity
  broker: PermissionBroker
  questionBroker: QuestionBroker
  emit: (event: ChatStreamEvent) => void
  signal: AbortSignal
  responseStartedAt?: number
  initialTarget?: ClaudeRuntimeTarget
  failoverChain?: readonly string[]
  resolveNextTarget?: (input: {
    attemptedProviderIds: ReadonlySet<string>
    admit?: boolean
  }) => Promise<ResolveClaudeTargetResult>
  onEffectiveTargetChanged?: (target: ClaudeRuntimeTarget) => void
  onFailoverTransition?: (event: ChatSubscriptionFailoverEvent) => void
  /** Raw failure that ended the turn once account failover gave up (model fallback classifies it). */
  onTerminalFailure?: (error: unknown) => void
  onSessionReady?: (sessionId: string, target: ClaudeRuntimeTarget) => boolean
  canPersistSession?: (target: ClaudeRuntimeTarget) => boolean
  onModelContextWindow?: (contextWindow: number, target: ClaudeRuntimeTarget) => void
  /** Effective model window. Together with compactHistory, enables portable intra-turn compaction. */
  contextWindow?: number
  /** Summarizes durable visible history; the returned boundary is persisted in the live assistant bubble. */
  compactHistory?: (
    target?: ClaudeRuntimeTarget,
    onProgress?: (progress: PortableSummaryProgress) => void
  ) => Promise<{
    summary: string
    usage?: NormalizedAiUsage
    runtimeEstimatedCostUsd?: number
    prepared?: PreparedBackgroundCompaction
  } | null>
  onBackgroundCompactionPrefix?: (boundary: { messageId: string; partId: string }) => void
  /** Isolated internal turn: do not resume the conversation binding; transcript = execution. */
  ephemeralSession?: boolean
  messageMeta?: {
    source?: import('../../../shared/chat').ChatMessageSource
    internal?: boolean
    /** Backstage turn of a Maestro orchestrator; only where its message shows. */
    space?: 'backstage'
    executionScope?: import('../../../shared/chat').ChatExecutionScope
    reviewLoop?: import('../../../shared/chat').ChatReviewLoopMeta
  }
  executionScope?: import('../../../shared/chat').ChatExecutionScope
}

export interface RunClaudeChatResult {
  planSubmitted: boolean
  sessionId: string
}

export type InspectClaudeSessionCompatibilityArgs = Omit<
  RunClaudeChatArgs,
  'emit' | 'responseStartedAt' | 'onSessionReady' | 'canPersistSession' | 'onModelContextWindow'
>

interface RunnerState {
  planSubmitted: boolean
  planToolCallId: string | null
  planResultAcknowledged: boolean
  planAcknowledgementTimer: ReturnType<typeof setTimeout> | null
  subagentRuns: Map<string, SubagentRunMeta>
  query: ReturnType<ClaudeSubscriptionManager['createQuery']> | null
  runTask: ClaudeManagedTaskRunner | null
  coordinator: SubagentCoordinator
  queryAbortController: AbortController | null
  steering?: ReturnType<typeof createClaudeSteeringInput>
  toolJournal?: ClaudeToolJournal
  /**
   * Publish the generated image part (generate_image). Only REAL turns define this; compact omits the tool because it
   * has no assistant message to display the artifact. The session check sets a no-op so that it rebuilds the tool set
   * of the real turn it checks for.
   */
  emitGeneratedImage?: (toolCallId: string, image: GeneratedImageEmission) => void
  onGeneratedImageUsage?: (usage: GeneratedImageUsage) => void
}

interface PreparedRuntime {
  tools: ToolSet
  /** Raw host tools retained for nested workers whose model has a different vision capability. */
  rawTools: ToolSet
  bridge: ClaudeToolBridge
  systemPrompt: string
  promptHash: string
  transientContext?: string
  postToolUseHook?: ReturnType<typeof createHarnessPostToolUseHooks>
  harness: ResolvedHarness
  agents: ChatAgent[]
  close: () => Promise<void>
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function safeTokens(value: unknown): number {
  const number = Number(value)
  return Number.isFinite(number) && number > 0 ? Math.floor(number) : 0
}

async function settleWithin<T>(promise: Promise<T>, timeoutMs: number, signal?: AbortSignal): Promise<T | null> {
  if (signal?.aborted) return null
  let timeout: ReturnType<typeof setTimeout> | null = null
  let resolveAbort: (() => void) | null = null
  const fallback = new Promise<null>((resolve) => {
    timeout = setTimeout(() => resolve(null), timeoutMs)
    timeout.unref?.()
    if (signal) {
      resolveAbort = () => resolve(null)
      signal.addEventListener('abort', resolveAbort, { once: true })
      if (signal.aborted) resolveAbort()
    }
  })
  try {
    return await Promise.race([promise, fallback])
  } catch {
    return null
  } finally {
    if (timeout) clearTimeout(timeout)
    if (signal && resolveAbort) signal.removeEventListener('abort', resolveAbort)
  }
}

/** Waits `ms`, or less when `signal` aborts. */
async function pause(ms: number, signal: AbortSignal): Promise<void> {
  await settleWithin(new Promise<never>(() => {}), ms, signal)
}

function diagnosticEntries(value: unknown): string[] {
  if (value instanceof Error) return value.message.trim() ? [value.message.trim()] : []
  if (typeof value === 'string') return value.trim() ? [value.trim()] : []
  if (isRecord(value) && Array.isArray(value.errors)) {
    return value.errors
      .filter((entry): entry is string => typeof entry === 'string')
      .map((entry) => entry.trim())
      .filter(Boolean)
  }
  return []
}

function isIntentionalPlanInterruptDiagnostic(value: unknown): boolean {
  const entries = diagnosticEntries(value)
  return (
    entries.length === 1 &&
    /^(?:Claude Code returned an error result:\s*)?\[ede_diagnostic\]\s+result_type=user\s+last_content_type=n\/a\s+stop_reason=(?:null|tool_use)$/.test(
      entries[0]
    )
  )
}

function skillsCatalog(skills: readonly ChatSkill[]): string {
  if (!skills.length) return ''
  return renderSkillCatalogEntries(skills)
}

function agentsCatalog(agents: readonly ChatAgent[], conversationId: string, forceReadOnly: boolean): string {
  if (!agents.length) return ''
  return buildAndRenderSubagentDispatchCatalog({ agents, conversationId, forceReadOnly }, { descriptionMaxChars: 240 })
}

function usageFromResult(
  result: SDKResultMessage | null,
  context: ClaudeContextSnapshot | null,
  subagents: readonly ChatSubagentUsage[],
  contextIdentity: string,
  fallbackMain?: NormalizedClaudeUsage,
  mainOverride?: NormalizedClaudeUsage,
  aux?: { runtimeCostUsd?: number; catalogTokens?: NormalizedClaudeUsage; runtimeCoveredTokens?: NormalizedClaudeUsage }
): StoredChatUsage | undefined {
  if (!result && !fallbackMain && !mainOverride && !subagents.length && !context) return undefined
  const main =
    mainOverride ?? (result ? normalizeClaudeUsage(result.usage) : (fallbackMain ?? normalizeClaudeUsage({})))
  const sub = subagents.reduce(
    (sum, item) => ({
      input: sum.input + item.input,
      output: sum.output + item.output,
      cached: sum.cached + (item.cachedInput ?? 0),
      created: sum.created + (item.cacheCreate ?? 0),
    }),
    { input: 0, output: 0, cached: 0, created: 0 }
  )
  // Auxiliary calls (intra-turn compaction): COMPLETE native estimates add to main cost;
  // without estimates, their buckets depend on the catalog; main runtime cost does NOT cover them.
  const mainRuntimeCost =
    Number.isFinite(Number(result?.total_cost_usd)) && Number(result?.total_cost_usd) >= 0
      ? Number(result?.total_cost_usd)
      : null
  const auxRuntimeCost = aux?.runtimeCostUsd ?? 0
  const hasAuxRuntime = auxRuntimeCost > 0
  const auxCatalog = aux?.catalogTokens
  const hasAuxCatalog =
    auxCatalog != null && (auxCatalog.input || auxCatalog.output || auxCatalog.cacheRead || auxCatalog.cacheCreate)
  const auxRuntimeTokens = aux?.runtimeCoveredTokens
  const hasAuxRuntimeTokens =
    auxRuntimeTokens != null &&
    (auxRuntimeTokens.input || auxRuntimeTokens.output || auxRuntimeTokens.cacheRead || auxRuntimeTokens.cacheCreate)
  let catalogInput: number | undefined
  let catalogOutput: number | undefined
  let catalogCacheRead: number | undefined
  let catalogCacheCreate: number | undefined
  if (mainRuntimeCost != null && hasAuxCatalog) {
    catalogInput = auxCatalog!.input
    catalogOutput = auxCatalog!.output
    catalogCacheRead = auxCatalog!.cacheRead
    catalogCacheCreate = auxCatalog!.cacheCreate
  } else if (mainRuntimeCost == null && hasAuxRuntime) {
    // The runtime cost here covers ONLY auxiliary calls with estimates; MAIN buckets (and auxiliary buckets
    // without estimates) still use the catalog. Runtime-covered tokens are SUBTRACTED from the residual;
    // otherwise the ledger/card would add auxiliary runtime cost AND price the same tokens again via the catalog.
    const auxIn = hasAuxRuntimeTokens ? auxRuntimeTokens!.input : 0
    const auxOut = hasAuxRuntimeTokens ? auxRuntimeTokens!.output : 0
    const auxRead = hasAuxRuntimeTokens ? auxRuntimeTokens!.cacheRead : 0
    const auxCreate = hasAuxRuntimeTokens ? auxRuntimeTokens!.cacheCreate : 0
    catalogInput = Math.max(0, main.input - auxIn)
    catalogOutput = Math.max(0, main.output - auxOut)
    catalogCacheRead = Math.max(0, main.cacheRead - auxRead)
    catalogCacheCreate = Math.max(0, main.cacheCreate - auxCreate)
  }
  const runtimeEstimatedCostUsd =
    mainRuntimeCost != null || hasAuxRuntime ? (mainRuntimeCost ?? 0) + auxRuntimeCost : undefined
  return {
    usageVersion: 2,
    input: main.input,
    output: main.output,
    ...(context
      ? {
          contextInput: context.totalTokens,
          modelContextWindow: context.maxTokens,
          // INTERNAL identity (account + prompt): StoredChatUsage only; IPC uses toPublicChatUsage.
          contextIdentity,
        }
      : {}),
    cachedInput: main.cacheRead,
    cacheCreate: main.cacheCreate,
    ...(sub.input ? { subInput: sub.input } : {}),
    ...(sub.output ? { subOutput: sub.output } : {}),
    ...(sub.cached ? { subCachedInput: sub.cached } : {}),
    ...(sub.created ? { subCacheCreate: sub.created } : {}),
    ...(subagents.length ? { subagentUsage: [...subagents] } : {}),
    ...(runtimeEstimatedCostUsd != null ? { runtimeEstimatedCostUsd } : {}),
    ...(catalogInput ? { catalogInput } : {}),
    ...(catalogOutput ? { catalogOutput } : {}),
    ...(catalogCacheRead ? { catalogCacheRead } : {}),
    ...(catalogCacheCreate ? { catalogCacheCreate } : {}),
  }
}

function usageSnapshot(
  result: SDKResultMessage | null,
  fallbackMain?: NormalizedClaudeUsage,
  fallbackTurns = 0,
  mainOverride?: NormalizedClaudeUsage
): ClaudeSessionUsageSnapshot {
  const main =
    mainOverride ?? (result ? normalizeClaudeUsage(result.usage) : (fallbackMain ?? normalizeClaudeUsage({})))
  return {
    inputTokens: main.input,
    outputTokens: main.output,
    cacheReadTokens: main.cacheRead,
    cacheWriteTokens: main.cacheCreate,
    costUsd: Math.max(0, Number(result?.total_cost_usd) || 0),
    turns: Math.max(0, Number(result?.num_turns) || fallbackTurns),
    durationMs: Math.max(0, Number(result?.duration_ms) || 0),
    durationApiMs: Math.max(0, Number(result?.duration_api_ms) || 0),
  }
}

function aggregateClaudeUsage(values: Iterable<NormalizedClaudeUsage>): NormalizedClaudeUsage | undefined {
  let count = 0
  const total = {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheCreate: 0,
    totalInput: 0,
  }
  for (const usage of values) {
    count += 1
    total.input += usage.input
    total.output += usage.output
    total.cacheRead += usage.cacheRead
    total.cacheCreate += usage.cacheCreate
    total.totalInput += usage.totalInput
  }
  return count ? total : undefined
}

function normalizedPortableUsage(value: NormalizedAiUsage | undefined): NormalizedClaudeUsage | undefined {
  if (!value) return undefined
  const input = safeTokens(value.input)
  const output = safeTokens(value.output)
  const cacheRead = safeTokens(value.cacheRead)
  const cacheCreate = safeTokens(value.cacheCreate)
  return {
    input,
    output,
    cacheRead,
    cacheCreate,
    totalInput: Math.max(safeTokens(value.totalInput), input + cacheRead + cacheCreate),
  }
}

function resultModelContextWindow(
  result: SDKResultMessage | null,
  runtimeModelId: string,
  assistantModelId?: string | null
): number {
  if (!result) return 0
  const entries = Object.entries(result.modelUsage ?? {})
  const modelIds = [runtimeModelId, assistantModelId].filter((value): value is string => Boolean(value))
  for (const modelId of modelIds) {
    const exact = result.modelUsage?.[modelId]
    const window = safeTokens(exact?.contextWindow)
    if (window) return window
  }
  for (const modelId of modelIds) {
    const canonical = entries.find(([, usage]) => usage.canonicalModel === modelId)?.[1]
    const window = safeTokens(canonical?.contextWindow)
    if (window) return window
  }
  const windows = new Set(entries.map(([, usage]) => safeTokens(usage.contextWindow)).filter((value) => value > 0))
  return windows.size === 1 ? [...windows][0] : 0
}

/** Streaming input can yield another result for a late instruction. Usage is per turn,
 * while modelUsage and total_cost_usd already cover the whole query. */
function combineClaudeResults(previous: SDKResultMessage, next: SDKResultMessage): SDKResultMessage {
  const usage = { ...next.usage }
  for (const key of [
    'input_tokens',
    'output_tokens',
    'cache_read_input_tokens',
    'cache_creation_input_tokens',
  ] as const) {
    usage[key] = safeTokens(previous.usage[key]) + safeTokens(next.usage[key])
  }
  return {
    // A later success must not hide an earlier execution failure.
    ...(previous.subtype !== 'success' && next.subtype === 'success' ? previous : next),
    total_cost_usd: next.total_cost_usd,
    modelUsage: next.modelUsage,
    usage,
    num_turns: previous.num_turns + next.num_turns,
    duration_ms: previous.duration_ms + next.duration_ms,
    duration_api_ms: previous.duration_api_ms + next.duration_api_ms,
  }
}

function resultError(result: SDKResultMessage | null, modelId?: string): string | null {
  if (!result) return 'Claude ended without a terminal result.'
  if (result.subtype === 'success') return null
  return claudeRuntimeErrorMessage(
    redactClaudeCredentials(result.errors.filter(Boolean).join('\n') || `Claude stopped with ${result.subtype}.`),
    modelId
  )
}

export function buildClaudeSystemPrompt(
  input: MaestrlyBasePromptInput & {
    conversationId: string
    agents: readonly ChatAgent[]
    skills: readonly ChatSkill[]
    projectContext: string
    env: string
    maestrlyUltra: boolean
    maestro?: MaestroTurnSnapshotV1
    poolRouting?: PoolRoutingTurn
    autonomous: boolean
    nativeToolsAvailable: readonly string[]
  }
): string {
  const { harness, skills, agents, projectContext, env } = input
  const capabilityMode = capabilityBehaviorFor(input.mode)
  const profileUltra = harnessUltraGuidance(harness, input.mode)
  const ultra = input.maestrlyUltra
    ? input.mode === 'design'
      ? [renderDesignUltraGuidance(input.mode), profileUltra ?? ''].filter(Boolean).join('\n\n')
      : profileUltra
        ? profileUltra
        : capabilityMode === 'agent'
          ? hostAgentUltraGuidance(agents.length > 0)
          : 'Maximum-rigor Maestrly Ultra mode is active. Stay read-only, investigate deeply, and cross-check the conclusion.'
    : ''
  return [
    buildMaestrlyBasePrompt(input),
    '# Active runtime\nOfficial Anthropic Claude Agent SDK. Use only supplied Maestrly MCP tools. Native Claude Code extensions are disabled. <system-reminder> and hook additionalContext come from the application, not the user.',
    input.nativeToolsAvailable.includes(CLAUDE_TOOL_SEARCH_TOOL)
      ? `Load deferred tools with ${CLAUDE_TOOL_SEARCH_TOOL}.`
      : '',
    projectContext,
    skills.length ? `# ${input.scope === 'standalone' ? 'Available' : 'Project'} skills\n${skillsCatalog(skills)}` : '',
    agents.length
      ? `# Maestrly subagents\nDelegate via \`task\`.\n${agentsCatalog(agents, input.conversationId, capabilityMode !== 'agent')}`
      : '',
    input.mode === 'maestro' && input.maestro
      ? renderMaestroSwarmSection(input.maestro)
      : renderPoolRoutingSection(input.poolRouting),
    ultra ? `# Ultra mode\n${ultra}` : '',
    harness.prompts.environment.transient ? '' : `# Environment\n${env}`,
    input.autonomous ? AUTONOMOUS_INSTRUCTIONS : '',
  ]
    .filter(Boolean)
    .join('\n\n')
}

async function prepareRuntime(
  args: InspectClaudeSessionCompatibilityArgs,
  assistantId: string,
  state: RunnerState
): Promise<PreparedRuntime> {
  const capabilityMode = capabilityBehaviorFor(args.mode)
  const activateTerminalStep = (toolCallId: string): void => {
    state.planSubmitted = true
    state.steering?.close()
    state.planToolCallId = toolCallId
    state.planResultAcknowledged = false
    if (state.planAcknowledgementTimer) clearTimeout(state.planAcknowledgementTimer)
    // Do not interrupt until the provider emits the matching tool_result. Closing
    // before that event would persist an assistant/tool_use without its result.
    state.planAcknowledgementTimer = setTimeout(() => {
      if (state.planResultAcknowledged) return
      state.queryAbortController?.abort(new Error('Claude did not acknowledge the terminal tool result.'))
      state.query?.close()
    }, 10_000)
    state.planAcknowledgementTimer.unref?.()
  }
  const makeContext = (toolCallId: string, toolSignal: AbortSignal): ToolContext => ({
    conversationId: args.conversationId,
    projectId: args.projectId,
    permissionScope: args.permissionScope,
    messageId: assistantId,
    toolCallId,
    cwd: args.cwd,
    signal: toolSignal,
    ask: (action, resources, save, preview) =>
      args.broker.assert({
        conversationId: args.conversationId,
        projectId: args.projectId,
        permissionScope: args.permissionScope,
        action,
        resources,
        save,
        preview,
        toolName: action,
        toolCallId,
        signal: toolSignal,
      }),
    askQuestion: (questions) =>
      args.questionBroker.ask({
        conversationId: args.conversationId,
        messageId: assistantId,
        toolCallId,
        questions,
        signal: toolSignal,
      }),
    submitPlan: (plan, title) => {
      stageChatPlan({ conversationId: args.conversationId, cwd: args.cwd, plan, title })
      activateTerminalStep(toolCallId)
      return true
    },
    ...(state.emitGeneratedImage
      ? { emitGeneratedImage: (image: GeneratedImageEmission) => state.emitGeneratedImage?.(toolCallId, image) }
      : {}),
    ...(state.onGeneratedImageUsage ? { onGeneratedImageUsage: state.onGeneratedImageUsage } : {}),
    ...(conversationDispatch ? { conversationDispatch } : {}),
    ...(conversationLink ? { conversationLink } : {}),
    ...(assistantTools ? { assistant: assistantTools } : {}),
  })
  const enabledBuiltins = builtinToolNamesForMode(args.mode, {
    maestroWorker: Boolean(currentMaestroWorkerTurn(args.conversationId)),
  })
  // Starting other conversations: only in a main turn admitted from text the person typed.
  const conversationDispatch = enableConversationDispatchTools(
    enabledBuiltins,
    args.conversationId,
    args.mode,
    args.poolRouting?.pool
  )
  // Reading and messaging other conversations: a turn typed by the person or started by another conversation.
  const conversationLink = enableConversationLinkTools(enabledBuiltins, args.conversationId, args.mode)
  // The assistant conversation's own tools: a turn the person typed there.
  const assistantTools = enableAssistantTools(enabledBuiltins, args.conversationId, args.mode)
  enableRoutineTools(enabledBuiltins, args.conversationId, args.mode)
  // generate_image is OPT-IN and exists only when a part can be published: toggle enabled + ChatGPT subscription
  // connected (it generates the image even here, in a conversation running on Claude).
  if (state.emitGeneratedImage && (await generateImageToolEnabled(args.conversationId, args.mode))) {
    enabledBuiltins.add(GENERATE_IMAGE_TOOL_NAME)
  }
  const core = buildTools({ executorReport: true, enabled: enabledBuiltins, makeCtx: makeContext })
  const gate = (toolName: string, toolCallId: string, signal?: AbortSignal) => {
    return args.broker.assert({
      conversationId: args.conversationId,
      projectId: args.projectId,
      permissionScope: args.permissionScope,
      action: 'mcp',
      resources: [toolName],
      save: [toolName],
      toolName,
      toolCallId,
      signal,
    })
  }
  const prefs = getConvUiPrefs(args.conversationId).chat?.tools
  const appAccess = resolveAppToolAccess(args.conversationId)
  const appToolsEnabled = appAccess.enabled
  const disabledIds = new Set(prefs?.mcpDisabled ?? [])
  const mcp = await buildMcpTools({
    conversationId: args.conversationId,
    mode: args.mode,
    signal: args.signal,
    gate,
    disabledIds,
    supportsImages: true,
    // Claude Code announces the name of every tool it defers, so the search tool does not repeat them.
    directory: 'servers',
    describeImage: (image) =>
      describeEphemeralToolImage({
        image,
        conversationId: args.conversationId,
        cwd: args.cwd,
        signal: args.signal,
      }),
  })
  const app =
    appToolsEnabled || hasPersonalMemoryTools(args.conversationId)
      ? await buildAppTools({
          only: appToolsEnabled ? undefined : PERSONAL_MEMORY_TOOLS,
          disabledGroups: appAccess.disabledGroups,
          conversationId: args.conversationId,
          mode: args.mode,
          gate,
          exclude: new Set(['review_plan']),
          supportsImages: true,
          describeImage: (image) =>
            describeEphemeralToolImage({
              image,
              conversationId: args.conversationId,
              cwd: args.cwd,
              signal: args.signal,
            }),
        })
      : { tools: {}, close: async () => {} }
  try {
    const skills = await mainAgentSkills(args.mode, args.cwd, args.conversationId)
    const skillTools: ToolSet = skills.length
      ? {
          use_skill: tool({
            description: 'Loads the complete instructions for a Maestrly project skill before acting.',
            inputSchema: jsonSchema<{ name: string }>({
              type: 'object',
              properties: { name: { type: 'string' } },
              required: ['name'],
              additionalProperties: false,
            }),
            execute: async ({ name }) => {
              const skill = await findEffectiveSkill(args.cwd, args.conversationId, name)
              // Disabled, missing, or `disable-model-invocation` means nonexistent from the model's perspective.
              return skill?.modelInvocable
                ? renderSkillContext(skill)
                : `Skill "${name}" not found. Available: ${skills.map((item) => item.name).join(', ') || '(none)'}`
            },
          }),
        }
      : {}
    const allAgents = await listEffectiveAgents({
      cwd: args.cwd,
      conversationId: args.conversationId,
      mode: capabilityMode === 'agent' ? 'agent' : 'plan',
    })
    const agents =
      capabilityMode === 'agent'
        ? allAgents
        : args.maestrlyUltra
          ? allAgents.filter((agent) => agent.name === 'explore')
          : []
    const taskTools: ToolSet = agents.length
      ? {
          task: tool({
            description:
              'Delegates one focused, self-contained task to an isolated Maestrly subagent. Include all required context.',
            // Independent subagents may run in parallel but remain mutators/idempotent in the ledger.
            metadata: { parallelSafe: true, readOnly: false },
            inputSchema: jsonSchema(
              withTaskComplexity(
                {
                  type: 'object',
                  properties: {
                    agent: { type: 'string', enum: agents.map((agent) => agent.name) },
                    prompt: { type: 'string' },
                  },
                  required: ['agent', 'prompt'],
                  additionalProperties: false,
                },
                args.conversationId
              )
            ),
            execute: async (input, options) => {
              if (!state.runTask) throw new Error('The Maestrly subagent executor is not ready.')
              const result = await state.runTask(
                input,
                options.toolCallId,
                options.abortSignal ?? args.signal,
                (update) => {
                  if (update.sub) state.subagentRuns.set(options.toolCallId, update.sub)
                }
              )
              if (result.error) throw new Error(result.error)
              return result.output
            },
          }),
        }
      : {}
    const rawTools: ToolSet = { ...core, ...mcp.tools, ...app.tools, ...skillTools }
    const hostTools: ToolSet = adaptToolSetForModel({
      tools: rawTools,
      supportsImages: !args.dropImages,
      supportsAudio: false,
      supportsVideo: false,
      describeImage: (image) =>
        describeEphemeralToolImage({ image, conversationId: args.conversationId, cwd: args.cwd, signal: args.signal }),
      describeMedia: (media) =>
        describeEphemeralToolMedia({ media, conversationId: args.conversationId, cwd: args.cwd, signal: args.signal }),
    })
    const supervisionTools = agents.length
      ? buildSubagentSupervisionTools({
          conversationId: args.conversationId,
          parentMessageId: assistantId,
        })
      : {}
    const governed: ToolSet = { ...hostTools, ...taskTools, ...supervisionTools }
    governAutonomousTools(governed, args.conversationId)
    // Hooks run inside each tool's execute, under the bridge: the call it matches keeps its original input.
    const tools = wrapToolSetWithHooks(governed, runnerHookContext(args))
    const bridge = await buildClaudeToolBridge(
      tools,
      args.signal,
      undefined,
      () => args.manager.assertAccountIdentity(args.accountIdentity),
      state.toolJournal
    )
    const projectContext = await buildProjectContext(args.projectId, args.cwd, args.conversationId)
    const git = args.projectId === null ? null : await gitEnvInfo(args.cwd).catch(() => null)
    const gitLine = git ? ` Git branch: ${git.branch} (${git.dirty ? 'uncommitted changes' : 'clean'}).` : ''
    const env = environmentLine({
      cwd: args.cwd,
      privateDirectory: args.projectId === null,
      commandShell: enabledBuiltins.has('bash'),
    }) + gitLine
    const harness =
      args.harness ??
      harnessFor('claude-subscription', args.selection.modelId, {
        resolvedModelId: args.frozenResolvedModelId ?? args.resolvedModelId,
        flags: captureHarnessFlags(),
      })
    const systemPrompt = buildClaudeSystemPrompt({
      harness,
      scope: args.projectId === null ? 'standalone' : 'project',
      cwd: args.cwd,
      conversationId: args.conversationId,
      appToolsEnabled,
      disabledAppToolGroups: appAccess.disabledGroups,
      mode: args.mode,
      hasNotesTab: Boolean(getConversation(args.conversationId)),
      generatedInterfaces: generatedInterfacesEnabled(),
      agents,
      skills,
      projectContext,
      env,
      maestrlyUltra: Boolean(args.maestrlyUltra),
      ...(args.maestro ? { maestro: args.maestro } : {}),
      poolRouting: args.poolRouting,
      autonomous: Boolean(autonomousPolicy(args.conversationId)),
      nativeToolsAvailable: bridge.nativeTools,
    })
    const postToolUseHook = createHarnessPostToolUseHooks(harness)
    return {
      tools: hostTools,
      rawTools,
      bridge,
      systemPrompt,
      promptHash: createHash('sha256').update(systemPrompt).digest('hex'),
      ...(harness.prompts.environment.transient ? { transientContext: harnessEnvironmentContext(env) } : {}),
      ...(postToolUseHook ? { postToolUseHook } : {}),
      harness,
      agents,
      close: async () => {
        await Promise.all([mcp.close(), app.close()])
      },
    }
  } catch (error) {
    await Promise.all([mcp.close(), app.close()])
    throw error
  }
}

/**
 * Rebuilds the effective Maestrly harness/tool surface and checks whether the
 * persisted Claude session can safely remain authoritative for the next turn.
 */
export async function inspectClaudeSessionCompatibility(args: InspectClaudeSessionCompatibilityArgs): Promise<boolean> {
  const binding = getClaudeSessionBinding(args.conversationId)
  if (!binding) return false
  const state: RunnerState = {
    planSubmitted: false,
    planToolCallId: null,
    planResultAcknowledged: false,
    planAcknowledgementTimer: null,
    subagentRuns: new Map(),
    query: null,
    runTask: null,
    queryAbortController: null,
    coordinator: new SubagentCoordinator({ onEvent: () => {} }),
    // Never runs here (no query starts); present so generate_image is offered exactly as in the real turn.
    emitGeneratedImage: () => {},
  }
  let runtime: PreparedRuntime | null = null
  try {
    args.signal.throwIfAborted()
    args.manager.assertAccountIdentity(args.accountIdentity)
    runtime = await prepareRuntime(args, `claude_inspect_${randomUUID()}`, state)
    args.signal.throwIfAborted()
    const mismatches = claudeSessionBindingMismatches(binding, {
      modelId: args.resolvedModelId ?? args.selection.modelId,
      reasoningEffort: args.reasoningEffort,
      fastMode: args.fastMode,
      cwd: args.cwd,
      promptHash: runtime.promptHash,
      toolSignature: runtime.bridge.toolSignature,
      accountIdentity: args.accountIdentity,
      accountId: args.manager.accountId,
      harness: runtime.harness,
    })
    // Resume boundary = MAIN context (isolated rounds never move the conversation binding).
    const latest = lastConversationContextMessage(args.conversationId)
    const previousMessage =
      latest?.steering?.status === 'failed'
        ? runnerContextHistory(args.conversationId)
            .filter((message) => message.steering?.status !== 'failed')
            .at(-1)
        : latest
    const mapping =
      previousMessage && binding.lastMessageId !== previousMessage.id
        ? getClaudeMessageMapping(args.conversationId, previousMessage.id)
        : null
    const boundary =
      binding.lastMessageId === previousMessage?.id ||
      Boolean(previousMessage && mapping?.sessionId === binding.sessionId && mapping.sdkAssistantUuid)
    if (!boundary) mismatches.push('boundary')
    chatDiag({
      kind: 'claude-session-preflight',
      conv: args.conversationId,
      compatible: mismatches.length === 0,
      ...(mismatches.length ? { mismatches } : {}),
    })
    return mismatches.length === 0
  } finally {
    await runtime?.close().catch(() => undefined)
  }
}

/** Official Claude runtime adapter: Maestrly owns product behavior while Agent SDK owns the agent loop. */
export async function runClaudeChat(args: RunClaudeChatArgs): Promise<RunClaudeChatResult> {
  try {
    return await runClaudeChatTurn(args)
  } finally {
    // Admission precedes message/runtime preparation. Release even if preparation throws
    // before the turn's own attempt registry exists; stale/settled leases are ignored.
    if (args.initialTarget?.availabilityLease) settleClaudeAttempt(args.initialTarget, 'other')
  }
}

async function runClaudeChatTurn(args: RunClaudeChatArgs): Promise<RunClaudeChatResult> {
  if (args.signal.aborted) throw new Error('Turn aborted before Claude started.')
  const hostAbortController = new AbortController()
  const hostSignal = AbortSignal.any([args.signal, hostAbortController.signal])
  let currentTarget: ClaudeRuntimeTarget = args.initialTarget ?? {
    providerId: args.selection.providerId,
    accountId: args.manager.accountId ?? null,
    manager: args.manager,
    accountIdentity: args.accountIdentity,
    model: { value: args.selection.modelId, displayName: args.selection.modelId, description: '' },
    runtimeModelId: args.frozenResolvedModelId ?? args.resolvedModelId ?? args.selection.modelId,
    reasoningEffort: args.reasoningEffort,
    fastMode: args.fastMode === true,
    maestrlyUltra: args.maestrlyUltra === true,
    contextWindow: args.contextWindow ?? null,
  }
  args = {
    ...args,
    signal: hostSignal,
    manager: currentTarget.manager,
    accountIdentity: currentTarget.accountIdentity,
    resolvedModelId: currentTarget.runtimeModelId,
    reasoningEffort: currentTarget.reasoningEffort,
    fastMode: currentTarget.fastMode,
    maestrlyUltra: currentTarget.maestrlyUltra,
  }
  const attemptedProviderIds = new Set([currentTarget.providerId])
  // The host passes a multi-account chain with a resolver only where switching is allowed: a frozen loop round only
  // within the route frozen at its start, where the resolver pins `frozenResolvedModelId` on every account.
  const failoverEnabled = (args.failoverChain?.length ?? 0) > 1 && !!args.resolveNextTarget
  let accountAttemptSettled = false
  const settleAccountAttempt = (outcome: 'success' | 'quota' | 'other', info?: MarkExhaustedInfo): void => {
    if (accountAttemptSettled) return
    accountAttemptSettled = true
    settleClaudeAttempt(currentTarget, outcome, info)
  }
  let accountAttempt: ReturnType<typeof beginClaudeAttempt> | undefined
  const startAccountAttempt = (): void => {
    const target = currentTarget
    accountAttempt = beginClaudeAttempt({
      providerId: target.providerId,
      accountIdentity: target.accountIdentity,
      scope: 'root',
      conversationId: args.conversationId,
      abort: (reason) => hostAbortController.abort(reason),
    })
    args.onEffectiveTargetChanged?.(target)
  }
  args.manager.assertAccountIdentity(args.accountIdentity)
  if (!args.accountIdentity.fingerprint) throw new Error('Claude is not authenticated.')
  if (args.ephemeralSession && args.frozenResolvedModelId) {
    let liveResolvedModelId: string | null
    try {
      liveResolvedModelId = await args.manager.resolveModelId(args.selection.modelId, args.signal, true)
    } catch (error) {
      args.signal.throwIfAborted()
      throw new Error('executor-unavailable', { cause: error })
    }
    if (liveResolvedModelId !== args.frozenResolvedModelId) throw new Error('executor-unavailable')
  }
  const responseStartedAt = args.responseStartedAt ?? Date.now()
  let history = runnerContextHistory(args.conversationId, {
    ephemeralSession: args.ephemeralSession,
    executionScope: args.messageMeta?.executionScope,
  }).filter((message) => message.steering?.status !== 'failed')
  const currentUser = history.at(-1)
  if (currentUser?.role !== 'user') throw new Error('Current user message was not persisted.')

  const assistantId = randomUUID()
  const createdAt = Date.now()
  let messages: StoredChatMessage[] = [
    {
      id: assistantId,
      conversationId: args.conversationId,
      role: 'assistant',
      parts: [],
      model: args.selection,
      mode: args.mode,
      ...(args.messageMeta ?? {}),
      createdAt,
    },
  ]
  let assistantHistoryIndex: number | null = null
  const instructions = new Map<string, ClaudeInstruction>()
  const liveHistory = (): StoredChatMessage[] => {
    const transcript = historyWithCurrentAssistant(history, messages[0], assistantHistoryIndex)
    // The initial history predates steering. Carry only confirmed context into a fresh
    // session, once, even if a prepared compaction already reloaded the durable rows.
    for (const [id, instruction] of instructions) {
      if (!instruction.consumed || transcript.some((message) => message.id === id)) continue
      transcript.push({
        conversationId: args.conversationId,
        id,
        role: 'user',
        parts: [{ type: 'text', id: instruction.uuid, text: instruction.text }],
        createdAt: Date.now(),
      })
    }
    return transcript.filter(
      (message) => message.steering?.status !== 'failed' && instructions.get(message.id)?.consumed !== false
    )
  }
  let dirty = false
  let terminalCommitted = false
  let lastPersistAt = 0
  const persist = (): void => {
    dirty = false
    lastPersistAt = Date.now()
    upsertChatMessage(messages[0])
  }
  const backgroundPrefix = createBackgroundCompactionPrefixNotifier({
    callback: args.onBackgroundCompactionPrefix,
    message: () => messages[0],
  })
  const coalescer = createDeltaCoalescer(args.emit)
  /** `publicEvent` omits contextIdentity for IPC when an event carries internal usage. */
  const apply = (event: ChatStreamEvent, force = false, publicEvent?: ChatStreamEvent): void => {
    if (event.kind === 'finish' || event.kind === 'error' || event.kind === 'aborted') contextProgress.dispose()
    else if (event.kind === 'compaction') contextProgress.flush()
    if (event.kind === 'text-start' || event.kind === 'reasoning-start') backgroundPrefix.open(event.partId)
    messages = applyChatEvent(messages, event) as StoredChatMessage[]
    coalescer.push(publicEvent ?? event)
    if (force || Date.now() - lastPersistAt > 300) persist()
    else dirty = true
  }
  const contextProgress = createContextProgressPublisher({
    messageId: assistantId,
    model: args.selection,
    apply,
    sanitizeError: claudeSubscriptionErrorMessage,
    onCompactionError: (error, cancelled) =>
      chatDiag({
        kind: 'claude-subscription-compaction-failed',
        conv: args.conversationId,
        error,
        cancelled,
      }),
  })
  let activatedPrepared: { partId: string; contextTokens: number } | null = null
  const activatePrepared = (prepared: PreparedBackgroundCompaction): number => {
    if (activatedPrepared?.partId === prepared.partId) return activatedPrepared.contextTokens
    const activated = activatePreparedCompaction({
      conversationId: args.conversationId,
      assistantMessageId: assistantId,
      prepared,
      scope: {
        ephemeralSession: args.ephemeralSession,
        executionScope: args.messageMeta?.executionScope,
      },
    })
    history = activated.history
    messages = [activated.assistant]
    assistantHistoryIndex = activated.assistantIndex
    coalescer.push(activated.event)
    activatedPrepared = { partId: prepared.partId, contextTokens: activated.contextTokens }
    return activated.contextTokens
  }
  const compactPortableHistory = (target?: ClaudeRuntimeTarget) =>
    contextProgress.compact(
      async (onProgress) => {
        const compacted = await args.compactHistory!(target, onProgress)
        // Completion progress persists synchronously; refresh first so it cannot overwrite an atomic marker.
        if (compacted?.prepared && compacted.summary.trim()) activatePrepared(compacted.prepared)
        return compacted
      },
      {
        signal: args.signal,
        validate: (result) => Boolean(result?.summary.trim()),
        failureMessage: 'Claude portable intra-turn compaction failed.',
      }
    )
  const applyWithUsage = (base: ChatStreamEvent, usage: StoredChatUsage | undefined, force = true): void => {
    const stored = { ...base, ...(usage ? { usage } : {}) } as ChatStreamEvent
    const publicUsage = toPublicChatUsage(usage)
    const pub = { ...base, ...(publicUsage ? { usage: publicUsage } : {}) } as ChatStreamEvent
    apply(stored, force, pub)
  }
  const currentToolState = (toolCallId: string) => {
    const part = messages[0]?.parts.find(
      (candidate) => candidate.type === 'tool' && candidate.toolCallId === toolCallId
    )
    return part?.type === 'tool' ? part.state : undefined
  }
  const assistantTextOnlyRepeats = (diagnostic: string): boolean => {
    const textParts = messages[0]?.parts.filter(
      (part): part is Extract<MessagePart, { type: 'text' }> => part.type === 'text'
    )
    if (!textParts?.length) return false
    return (
      textParts
        .map((part) => part.text)
        .join('')
        .trim() === diagnostic.trim()
    )
  }
  const applyAuthenticationRequired = (diagnostic: string, usage?: StoredChatUsage): void => {
    applyWithUsage(
      {
        kind: 'error' as const,
        messageId: assistantId,
        message: CLAUDE_AUTHENTICATION_REQUIRED_MESSAGE,
        code: 'claude-authentication-required' as const,
        removeAssistantText: assistantTextOnlyRepeats(diagnostic),
        responseDurationMs: responseDurationMs(responseStartedAt),
      },
      usage
    )
    backgroundPrefix.notifyAfterPersist()
    terminalCommitted = true
  }
  upsertChatMessage(messages[0])
  coalescer.push({
    kind: 'message-start',
    messageId: assistantId,
    model: args.selection,
    createdAt,
    responseStartedAt,
    ...(args.messageMeta?.source ? { source: args.messageMeta.source } : {}),
    ...(args.messageMeta?.space ? { space: args.messageMeta.space } : {}),
    ...(args.messageMeta?.reviewLoop ? { reviewLoop: args.messageMeta.reviewLoop } : {}),
  })

  let queryAbortController = new AbortController()
  const runtimeSignal = args.signal
  const state: RunnerState = {
    planSubmitted: false,
    planToolCallId: null,
    planResultAcknowledged: false,
    planAcknowledgementTimer: null,
    subagentRuns: new Map(),
    query: null,
    runTask: null,
    queryAbortController,
    coordinator: new SubagentCoordinator({
      onEvent: (event) =>
        chatDiag({
          kind: 'subagent-coordinator',
          runtime: 'claude-subscription',
          conv: args.conversationId,
          ...event,
        }),
    }),
    emitGeneratedImage: (toolCallId, image) => emitGeneratedImagePart(apply, assistantId, toolCallId, image),
    onGeneratedImageUsage: (usage) => mergeGeneratedImageUsage(subagentUsage, usage),
  }
  const subagentUsage = new Map<string, ChatSubagentUsage>()
  let runtime: PreparedRuntime | null = null
  let sessionId = ''
  let sessionAccepted = false
  let sessionPersisted = false
  /** A session a failed attempt resumed, holding its prompt, that a retry forks from; retired unless the turn persists. */
  let retryForkSource: { sessionId: string; owner: ClaudeRuntimeTarget } | null = null
  let result: SDKResultMessage | null = null
  let context: ClaudeContextSnapshot | null = null
  let streamMapper: ReturnType<typeof createClaudeStreamMapper> | null = null
  let fatal: string | null = null
  let queryClosed = false
  let abortCloseTimer: ReturnType<typeof setTimeout> | null = null
  let planInterruptCloseTimer: ReturnType<typeof setTimeout> | null = null
  let inTurnCompactions = 0
  let currentAttemptUsageArchived = false
  const completedAttemptUsage: NormalizedClaudeUsage[] = []
  const portableCompactorUsage: NormalizedClaudeUsage[] = []
  /** AGGREGATE native estimate for intra-turn compactions (only when complete; see summarizePortableTranscript). */
  let portableCompactorRuntimeCostUsd = 0
  /** Compaction tokens WITHOUT native estimates: depend on the catalog (never covered by main). */
  const portableCompactorCatalogUsage: NormalizedClaudeUsage = {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheCreate: 0,
    totalInput: 0,
  }
  /**
   * Compaction tokens COVERED by native estimates: when main has no runtime cost, these tokens NEVER return to the
   * catalog residual (otherwise the auxiliary call would be priced TWICE).
   */
  const portableCompactorRuntimeCoveredUsage: NormalizedClaudeUsage = {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheCreate: 0,
    totalInput: 0,
  }
  const recordedHelperFailures = new WeakSet<object>()
  const recordFailedHelper = (error: unknown): void => {
    if (!isRecord(error) || recordedHelperFailures.has(error)) return
    recordedHelperFailures.add(error)
    const usage = isRecord(error.partialUsage)
      ? normalizedPortableUsage(error.partialUsage as unknown as NormalizedAiUsage)
      : undefined
    if (usage) portableCompactorUsage.push(usage)
    const cost = error.runtimeEstimatedCostUsd
    const covered = typeof cost === 'number' && Number.isFinite(cost) && cost >= 0
    if (covered) portableCompactorRuntimeCostUsd += cost
    if (usage) {
      const buckets = covered ? portableCompactorRuntimeCoveredUsage : portableCompactorCatalogUsage
      for (const key of ['input', 'output', 'cacheRead', 'cacheCreate'] as const) buckets[key] += usage[key]
    }
  }
  const retiredSessionIds = new Set<string>()
  let portableContextWindow = safeTokens(args.contextWindow ?? currentTarget.contextWindow)
  const runtimeModelId = currentTarget.runtimeModelId
  const closeQuery = (): void => {
    if (queryClosed) return
    queryClosed = true
    state.steering?.close()
    state.query?.close()
  }
  const onAbort = (): void => {
    contextProgress.boundary()
    queryAbortController.abort(args.signal.reason ?? new Error('Claude turn aborted.'))
    abortCloseTimer = setTimeout(closeQuery, 1_000)
    abortCloseTimer.unref?.()
    void state.query?.interrupt().catch(() => undefined)
  }
  args.signal.addEventListener('abort', onAbort, { once: true })
  if (args.signal.aborted) onAbort()

  const retireManagedSession = async (retiredSessionId: string, owner = currentTarget): Promise<void> => {
    if (!retiredSessionId || retiredSessionIds.has(retiredSessionId)) return
    retiredSessionIds.add(retiredSessionId)
    retireClaudeSessionBinding(args.conversationId, retiredSessionId)
    queueClaudeSessionCleanup(args.conversationId, retiredSessionId, args.cwd, owner.accountId)
    try {
      await owner.manager.deleteManagedSession(retiredSessionId, args.cwd)
      clearClaudeSessionCleanup(retiredSessionId)
    } catch (error) {
      markClaudeSessionCleanupFailed(retiredSessionId, claudeSubscriptionErrorMessage(error))
    }
  }

  const createJournal = (): ClaudeToolJournal => {
    const target = currentTarget
    const journal = createClaudeToolJournal({
      attemptId: randomUUID(),
      onEntry: (entry) => {
        // This callback is the durable host result, even if the SDK never acknowledges it.
        if (terminalCommitted) return
        try {
          target.manager.assertAccountIdentity(target.accountIdentity)
        } catch {
          return
        }
        if (!currentToolState(entry.toolCallId)) {
          apply({
            kind: 'tool-input-start',
            messageId: assistantId,
            toolCallId: entry.toolCallId,
            toolName: entry.toolName,
          })
          apply({
            kind: 'tool-call',
            messageId: assistantId,
            toolCallId: entry.toolCallId,
            toolName: entry.toolName,
            input: entry.input,
          })
        }
        const sub = state.subagentRuns.get(entry.toolCallId)
        apply(
          {
            kind: 'tool-state',
            messageId: assistantId,
            toolCallId: entry.toolCallId,
            state:
              entry.state === 'running'
                ? { status: 'running', ...(sub ? { sub } : {}) }
                : entry.state === 'completed'
                  ? { status: 'completed', output: entry.output ?? '', ...(sub ? { sub } : {}) }
                  : {
                      status: 'error',
                      error:
                        entry.error ??
                        (entry.output !== undefined
                          ? toolOutputText(entry.output)
                          : 'Tool execution outcome is uncertain; inspect before repeating.'),
                      ...(sub ? { sub } : {}),
                    },
          },
          true
        )
      },
    })
    return journal
  }
  const rebuildRuntime = async (): Promise<void> => {
    state.toolJournal = createJournal()
    runtime = await prepareRuntime({ ...args, signal: runtimeSignal }, assistantId, state)
  }
  try {
    startAccountAttempt()
    await rebuildRuntime()
    if (!runtime) throw new Error('Claude runtime preparation failed.')
    runtime = runtime as PreparedRuntime
    chatDiag({
      kind: 'harness-behavior-profile',
      profile: runtime.harness.identity.behaviorProfileId ?? 'legacy',
      requestedModel: args.selection.modelId,
      resolvedModel: runtimeModelId,
      transport: 'claude-agent-sdk',
      effort: args.reasoningEffort ?? 'default',
      progressMode: runtime.harness.progress,
      conv: args.conversationId,
    })
    args.signal.throwIfAborted()
    let explicitTurnState: ReturnType<typeof createExplicitSubagentTurnState> | undefined
    const prepareTasks = (): void => {
      explicitTurnState ??= createExplicitSubagentTurnState(
        detectExplicitSubagentsForTurn(
          history,
          runtime!.agents.map((agent) => agent.name)
        ),
        runtime!.agents.map((agent) => agent.name)
      )
      state.runTask = createClaudeTaskRuntime({
        conversationId: args.conversationId,
        projectId: args.projectId,
        permissionScope: args.permissionScope,
        cwd: args.cwd,
        mode: args.mode,
        permMode: args.permMode,
        selection: args.selection,
        reasoningEffort: args.reasoningEffort,
        fastMode: args.fastMode === true,
        manager: args.manager,
        accountIdentity: args.accountIdentity,
        broker: args.broker,
        questionBroker: args.questionBroker,
        assistantId,
        agents: runtime!.agents,
        tools: runtime!.rawTools,
        coordinator: state.coordinator,
        subagentUsage,
        apply,
        emitGeneratedImage: state.emitGeneratedImage,
        onGeneratedImageUsage: state.onGeneratedImageUsage,
        turnState: explicitTurnState,
      })
    }
    prepareTasks()

    const previousMessage = history.at(-2) ?? null
    const existing = getClaudeSessionBinding(args.conversationId)
    const mismatches =
      existing && !args.ephemeralSession
        ? claudeSessionBindingMismatches(existing, {
            modelId: runtimeModelId,
            reasoningEffort: args.reasoningEffort,
            fastMode: args.fastMode,
            cwd: args.cwd,
            promptHash: runtime.promptHash,
            toolSignature: runtime.bridge.toolSignature,
            accountIdentity: args.accountIdentity,
            accountId: args.manager.accountId,
            harness: runtime.harness,
          })
        : []
    const compatible = !args.ephemeralSession && !!existing && mismatches.length === 0
    const mapping = previousMessage ? getClaudeMessageMapping(args.conversationId, previousMessage.id) : null
    const resolution = resolveClaudeSession({
      binding: existing,
      compatible,
      previousMessageId: previousMessage?.id ?? null,
      mappedAssistantUuid: mapping?.sdkAssistantUuid ?? null,
      mappedSessionId: mapping?.sessionId ?? null,
    })
    chatDiag({
      kind: 'claude-session-resolution',
      profile: runtime.harness.identity.behaviorProfileId ?? 'legacy',
      model: runtimeModelId,
      conv: args.conversationId,
      resume: Boolean(resolution.resume),
      fork: resolution.forkSession,
      retire: resolution.retireExisting,
      reason: args.ephemeralSession
        ? 'ephemeral'
        : !existing
          ? 'no-binding'
          : !compatible
            ? 'incompatible-contract'
            : resolution.forkSession
              ? 'rewind-fork'
              : resolution.resume
                ? 'tip-resume'
                : 'history-diverged',
      ...(mismatches.length ? { mismatches } : {}),
    })
    if (resolution.retireExisting && existing && !args.ephemeralSession) {
      retireClaudeSessionBinding(args.conversationId, existing.sessionId)
    }
    let intentionalPlanInterruptIssued = false
    let intentionalPlanInterruptCaught = false
    let contextIdentity = createHash('sha256')
      .update(
        `${args.selection.providerId}\0${runtimeModelId}\0${args.accountIdentity.fingerprint}\0${runtime.promptHash}`
      )
      .digest('hex')
    let nextPrompt = buildClaudeSessionPrompt(
      currentUser,
      claudeSessionSeed(history, resolution.resume, { dropImages: args.dropImages }),
      {
        dropImages: args.dropImages,
        transientContext: runtime.transientContext,
      }
    )
    let nextResume: Pick<
      Parameters<typeof buildClaudeChatQueryOptions>[0],
      'resume' | 'resumeSessionAt' | 'forkSession'
    > = {
      resume: resolution.resume,
      resumeSessionAt: resolution.resumeSessionAt,
      forkSession: resolution.forkSession,
    }
    let rateLimitInfo: SDKRateLimitInfo | undefined
    let assistantFailure: unknown
    let failureCode: 'claude-accounts-exhausted' | undefined
    let switchingAccount = false
    /** Whether this turn's session forks `existing`, whose message mappings then move to the new session. */
    let forksExisting = resolution.forkSession
    let refreshContentionRetries = 0
    const turnStartTarget = currentTarget
    const rotationError = (resolution: Exclude<ResolveClaudeTargetResult, { ok: true }>): Error => {
      if (resolution.error === 'aborted') return args.signal.reason ?? new Error(resolution.message)
      const error = new Error(resolution.message)
      if (resolution.reason === 'quota-exhausted') failureCode = 'claude-accounts-exhausted'
      return Object.assign(error, { code: failureCode })
    }
    const completeUsage = (): NormalizedClaudeUsage | undefined =>
      result
        ? normalizeClaudeUsage(result.usage)
        : aggregateClaudeUsage(streamMapper?.state().assistantUsageByMessageId.values() ?? [])
    const archiveAttempt = (): void => {
      if (currentAttemptUsageArchived) return
      const usage = completeUsage()
      if (usage) {
        completedAttemptUsage.push(usage)
        recordModelCallUsage({
          runtime: 'claude-subscription',
          providerId: currentTarget.providerId,
          modelId: runtimeModelId,
          conversationId: args.conversationId,
          usage,
        })
      }
      const cost = result?.total_cost_usd
      if (typeof cost === 'number' && Number.isFinite(cost) && cost >= 0) {
        portableCompactorRuntimeCostUsd += cost
        if (usage) {
          portableCompactorRuntimeCoveredUsage.input += usage.input
          portableCompactorRuntimeCoveredUsage.output += usage.output
          portableCompactorRuntimeCoveredUsage.cacheRead += usage.cacheRead
          portableCompactorRuntimeCoveredUsage.cacheCreate += usage.cacheCreate
        }
      } else if (usage) {
        portableCompactorCatalogUsage.input += usage.input
        portableCompactorCatalogUsage.output += usage.output
        portableCompactorCatalogUsage.cacheRead += usage.cacheRead
        portableCompactorCatalogUsage.cacheCreate += usage.cacheCreate
      }
      currentAttemptUsageArchived = true
    }
    const fullTranscript = (): ClaudeSeed => renderClaudeSeed(liveHistory(), { dropImages: args.dropImages })
    const performFailover = async (error: unknown): Promise<boolean> => {
      if (args.signal.aborted || state.planSubmitted || switchingAccount) return false
      if (!accountAttempt) return false
      const classification = classifyClaudeQuotaFailure(error, rateLimitInfo)
      if (classification.kind !== 'quota') return false
      settleAccountAttempt('quota', classification.info)
      if (!failoverEnabled) return false
      switchingAccount = true
      contextProgress.boundary()
      const previous = currentTarget
      state.toolJournal?.stopAccepting()
      // Provider completion does not own the lifetime of admitted host tasks.
      await state.toolJournal?.drain(args.signal)
      args.signal.throwIfAborted()
      persist()
      archiveAttempt()
      result = null
      void state.query?.interrupt().catch(() => undefined)
      closeQuery()
      if (sessionId) await retireManagedSession(sessionId, previous)
      sessionId = ''
      context = null
      await runtime?.close()
      accountAttempt?.release()
      accountAttempt = undefined
      const contextual = await args.resolveNextTarget!({ attemptedProviderIds, admit: false })
      args.signal.throwIfAborted()
      if (!contextual.ok) throw rotationError(contextual)
      const nextWindow = safeTokens(contextual.target.contextWindow)
      if (nextWindow)
        portableContextWindow = portableContextWindow ? Math.min(portableContextWindow, nextWindow) : nextWindow
      let transcript = fullTranscript()
      if (
        portableContextWindow &&
        portableContextLoad(portableContextWindow, estimateClaudeSeedTokens(transcript), 0).shouldCompact
      ) {
        if (!args.compactHistory)
          throw new Error('Claude continuation requires portable compaction, which is unavailable.')
        const compacted = await compactPortableHistory({
          ...contextual.target,
          contextWindow: portableContextWindow || null,
        })
        args.signal.throwIfAborted()
        if (!compacted?.summary.trim())
          throw new Error('Claude continuation requires portable compaction, which failed.')
        // A background candidate carries no usage; a positional compaction made for this turn carries its bill.
        const usage = normalizedPortableUsage(compacted.usage)
        if (usage) portableCompactorUsage.push(usage)
        if (compacted.runtimeEstimatedCostUsd != null) {
          portableCompactorRuntimeCostUsd += Math.max(0, compacted.runtimeEstimatedCostUsd)
          if (usage)
            for (const key of ['input', 'output', 'cacheRead', 'cacheCreate'] as const)
              portableCompactorRuntimeCoveredUsage[key] += usage[key]
        } else if (usage) {
          for (const key of ['input', 'output', 'cacheRead', 'cacheCreate'] as const)
            portableCompactorCatalogUsage[key] += usage[key]
        }
        if (compacted.prepared) {
          const contextTokens = activatePrepared(compacted.prepared)
          const maxTokens = (context as ClaudeContextSnapshot | null)?.maxTokens ?? portableContextWindow
          context = {
            totalTokens: contextTokens,
            maxTokens,
            percentage: maxTokens ? (contextTokens / maxTokens) * 100 : 0,
            model: runtimeModelId,
          }
          const observePrepared = contextProgress.observeAttempt()
          observePrepared({
            usedTokens: contextTokens,
            ...(maxTokens ? { modelContextWindow: maxTokens } : {}),
            quality: 'estimated',
          })
        } else {
          apply(
            {
              kind: 'compaction',
              messageId: assistantId,
              partId: randomUUID(),
              text: compacted.summary,
              strategy: 'summary',
            },
            true
          )
        }
        transcript = fullTranscript()
        if (portableContextLoad(portableContextWindow, estimateClaudeSeedTokens(transcript), 0).overflow) {
          throw new Error('Claude continuation still exceeds the fallback context window after compaction.')
        }
      }
      const admitted = await args.resolveNextTarget!({ attemptedProviderIds, admit: true })
      if (!admitted.ok) throw rotationError(admitted)
      if (args.signal.aborted) {
        settleClaudeAttempt(admitted.target, 'other')
        args.signal.throwIfAborted()
      }
      const window = safeTokens(admitted.target.contextWindow)
      if (window && portableContextLoad(window, estimateClaudeSeedTokens(transcript), 0).overflow) {
        settleClaudeAttempt(admitted.target, 'other')
        throw new Error('Claude fallback context changed before continuation could start.')
      }
      if (attemptedProviderIds.has(admitted.target.providerId)) {
        settleClaudeAttempt(admitted.target, 'other')
        throw new Error('Claude fallback returned an account already attempted in this turn.')
      }
      currentTarget = admitted.target
      attemptedProviderIds.add(currentTarget.providerId)
      accountAttemptSettled = false
      args = {
        ...args,
        manager: currentTarget.manager,
        accountIdentity: currentTarget.accountIdentity,
        reasoningEffort: currentTarget.reasoningEffort,
        fastMode: currentTarget.fastMode,
      }
      startAccountAttempt()
      queryAbortController = new AbortController()
      state.queryAbortController = queryAbortController
      await rebuildRuntime()
      prepareTasks()
      contextIdentity = createHash('sha256')
        .update(
          `${currentTarget.providerId}\0${runtimeModelId}\0${currentTarget.accountIdentity.fingerprint}\0${runtime!.promptHash}`
        )
        .digest('hex')
      nextResume = {}
      const hasPartial = messages[0].parts.length > 0 || [...instructions.values()].some((item) => item.consumed)
      nextPrompt = buildClaudeSessionPrompt(
        hasPartial
          ? {
              id: randomUUID(),
              conversationId: args.conversationId,
              role: 'user',
              parts: [{ type: 'text', id: randomUUID(), text: PORTABLE_CONTINUE_PROMPT }],
              createdAt: Date.now(),
            }
          : currentUser,
        hasPartial ? transcript : claudeSessionSeed(history, undefined, { dropImages: args.dropImages }),
        {
          dropImages: args.dropImages,
          transientContext: runtime!.transientContext,
        }
      )
      switchingAccount = false
      args.onFailoverTransition?.({
        scope: 'root',
        fromProviderId: previous.providerId,
        toProviderId: currentTarget.providerId,
        reason: classification.info.reason,
        resetsAt: classification.info.resetsAt,
      })
      return true
    }
    /**
     * Starts the turn again after an OAuth refresh contention, once the lock had time to clear. Only while nothing of
     * the turn reached the bubble: the same user message is sent again, so no output or tool may have come before.
     */
    const retryAfterRefreshContention = async (): Promise<boolean> => {
      if (args.signal.aborted || state.planSubmitted || switchingAccount || messages[0].parts.length > 0) return false
      if ([...instructions.values()].some((item) => item.consumed)) return false
      const delayMs = claudeRefreshContentionRetryDelay(refreshContentionRetries)
      if (delayMs === null) return false
      refreshContentionRetries += 1
      chatDiag({
        kind: 'claude-oauth-refresh-contention-retry',
        attempt: refreshContentionRetries,
        delayMs,
        conv: args.conversationId,
      })
      closeQuery()
      // Resume the conversation as it was before this turn. A failed tip resume may already have appended the user
      // message to the session, so fork at its last assistant message instead, as an edit/resend does.
      let resume: typeof nextResume = {}
      if (currentTarget === turnStartTarget && resolution.resume) {
        if (resolution.forkSession)
          resume = { resume: resolution.resume, resumeSessionAt: resolution.resumeSessionAt, forkSession: true }
        else if (existing?.sessionId === resolution.resume && existing.lastAssistantUuid)
          resume = { resume: existing.sessionId, resumeSessionAt: existing.lastAssistantUuid, forkSession: true }
      }
      const failedSessionId = sessionId
      sessionId = ''
      result = null
      if (failedSessionId && failedSessionId === resume.resume)
        retryForkSource = { sessionId: failedSessionId, owner: currentTarget }
      else if (failedSessionId) await retireManagedSession(failedSessionId)
      await pause(delayMs, args.signal)
      args.signal.throwIfAborted()
      forksExisting = resume.forkSession === true
      nextResume = resume
      nextPrompt = buildClaudeSessionPrompt(
        currentUser,
        claudeSessionSeed(history, resume.resume, { dropImages: args.dropImages }),
        {
          dropImages: args.dropImages,
          transientContext: runtime!.transientContext,
        }
      )
      return true
    }

    while (true) {
      const attemptTarget = currentTarget
      closeQuery()
      rateLimitInfo = undefined
      assistantFailure = undefined
      try {
        queryClosed = false
        result = null
        context = null
        sessionId = ''
        sessionAccepted = false
        streamMapper = createClaudeStreamMapper(assistantId, runtime!.bridge.nameFromSdk, runtime!.bridge.inputFromSdk)
        currentAttemptUsageArchived = false
        queryAbortController = new AbortController()
        state.queryAbortController = queryAbortController
        intentionalPlanInterruptIssued = false
        intentionalPlanInterruptCaught = false
        let activeStreamApiMessageId: string | null = null
        const pendingSteerAnchors = new Map<
          string,
          { deliveredDuringApiMessageId: string | null; nextTurnAfterPartId?: string | null }
        >()
        const captureNextTurnAnchor = (apiMessageId: string | null): void => {
          if (!apiMessageId || pendingSteerAnchors.size === 0) return
          const lastPartId = messages[0].parts.at(-1)?.id ?? null
          for (const anchor of pendingSteerAnchors.values()) {
            if (anchor.nextTurnAfterPartId === undefined && apiMessageId !== anchor.deliveredDuringApiMessageId) {
              anchor.nextTurnAfterPartId = lastPartId
            }
          }
        }
        const canSteer = () => !hasHookEvent(args.conversationId, args.mode, 'UserPromptSubmit')
        const scope = args.messageMeta?.executionScope ?? args.executionScope
        const steering =
          args.onSteering &&
          !args.ephemeralSession &&
          !args.messageMeta?.internal &&
          (!scope || scope.kind === 'conversation') &&
          canSteer()
            ? createClaudeSteeringInput(nextPrompt.prompt, instructions, {
                signal: queryAbortController.signal,
                onSteering: args.onSteering,
                onSteeringFailed: args.onSteeringFailed,
                onSteeringDelivered: (id) => {
                  pendingSteerAnchors.set(id, { deliveredDuringApiMessageId: activeStreamApiMessageId })
                },
                onSteeringObserved: (id, source) => {
                  const tracked = pendingSteerAnchors.get(id)
                  pendingSteerAnchors.delete(id)
                  const afterPartId =
                    source === 'live'
                      ? (messages[0].parts.at(-1)?.id ?? null)
                      : tracked?.nextTurnAfterPartId !== undefined
                        ? tracked.nextTurnAfterPartId
                        : (messages[0].parts.at(-1)?.id ?? null)
                  persist()
                  coalescer.flush()
                  args.onSteeringConsumed?.(id, { assistantMessageId: assistantId, afterPartId })
                },
                canSend: () => {
                  attemptTarget.manager.assertAccountIdentity(attemptTarget.accountIdentity)
                  return !args.signal.aborted && !state.planSubmitted && !queryClosed && canSteer()
                },
              })
            : undefined
        state.steering = steering
        state.query = args.manager.createQuery(
          {
            prompt: steering?.prompt ?? nextPrompt.prompt,
            options: buildClaudeChatQueryOptions({
              abortController: queryAbortController,
              cwd: args.cwd,
              modelId: runtimeModelId,
              reasoningEffort: args.reasoningEffort,
              fastMode: args.fastMode,
              systemPrompt: runtime.systemPrompt,
              bridge: runtime.bridge,
              ...(runtime.postToolUseHook ? { postToolUseHook: runtime.postToolUseHook } : {}),
              progressMode: runtime.harness.progress,
              disallowedNativeTools: CLAUDE_DISALLOWED_NATIVE_TOOLS,
              ...nextResume,
            }),
          },
          // A fleet bot's Claude process and the programs it starts use the bot's own display.
          { shellEnvironment: conversationShellEnv(args.conversationId) }
        )
        const activeQuery = state.query
        const observeContext = contextProgress.observeAttempt()
        let latestContextUsage: ReturnType<typeof normalizeClaudeUsage> | undefined
        const publishAssistantContext = (): void => {
          if (runtimeSignal.aborted || queryClosed || state.query !== activeQuery) return
          const usage = latestContextUsage
          if (!usage) return
          observeContext({
            usedTokens: usage.totalInput + usage.output,
            modelContextWindow: context?.maxTokens || portableContextWindow || undefined,
            quality: 'estimated',
          })
        }
        try {
          const initialized = await activeQuery.initializationResult()
          args.manager.assertSubscriptionRuntimeAccount(initialized.account, args.accountIdentity)
          args.manager.assertAccountIdentity(args.accountIdentity)
          args.signal.throwIfAborted()
          nextPrompt.release()
          steering?.open()
        } catch (error) {
          nextPrompt.reject(error)
          throw error
        }

        const contextCapturedMessageIds = new Set<string>()
        let portableCompactionRequested = false
        let portableInterruptPromise: Promise<unknown> | null = null
        const captureContext = async (): Promise<boolean> => {
          if (runtimeSignal.aborted || queryClosed) return false
          const measured = await settleWithin(
            Promise.resolve().then(() => activeQuery.getContextUsage()),
            1_500,
            runtimeSignal
          )
          if (runtimeSignal.aborted || queryClosed || state.query !== activeQuery) return false
          if (!measured) {
            publishAssistantContext()
            return false
          }
          const totalTokens = safeTokens(measured.totalTokens)
          const maxTokens = safeTokens(measured.maxTokens)
          context = {
            totalTokens,
            maxTokens,
            percentage:
              Number(measured.percentage) > 0
                ? Number(measured.percentage)
                : maxTokens
                  ? (totalTokens / maxTokens) * 100
                  : 0,
            model: measured.model || runtimeModelId,
          }
          if (maxTokens) args.onModelContextWindow?.(maxTokens, currentTarget)
          observeContext({ usedTokens: totalTokens, modelContextWindow: maxTokens || undefined, quality: 'measured' })
          return true
        }
        const requestPortableCompaction = (force = false): boolean => {
          const runtimeContextWindow = context?.maxTokens ?? 0
          const compactionWindow =
            portableContextWindow > 0 && runtimeContextWindow > 0
              ? Math.min(portableContextWindow, runtimeContextWindow)
              : Math.max(portableContextWindow, runtimeContextWindow)
          if (
            portableCompactionRequested ||
            state.planSubmitted ||
            inTurnCompactions >= MAX_IN_TURN_COMPACTIONS ||
            !args.compactHistory ||
            (!force &&
              (compactionWindow <= 0 || !context || context.totalTokens / compactionWindow < IN_TURN_COMPACT_RATIO))
          ) {
            return false
          }
          // compactHistory reads the durable conversation. Publish the provider's folded prefix first.
          persist()
          portableCompactionRequested = true
          portableInterruptPromise = activeQuery.interrupt().catch(() => undefined)
          closeQuery()
          return true
        }
        streamMapper = createClaudeStreamMapper(assistantId, runtime.bridge.nameFromSdk, runtime.bridge.inputFromSdk)
        currentAttemptUsageArchived = false
        const applyMappedEvents = (events: readonly ChatStreamEvent[]): void => {
          for (const event of events) {
            apply(event, event.kind === 'tool-call' && event.toolName === 'ask_question')
          }
        }
        const ensureSession = (message: SDKMessage): void => {
          if (!('session_id' in message) || !message.session_id || sessionId) return
          sessionId = message.session_id
          // Isolated: create a durable tombstone as soon as the remote ID exists; finally hard-deletes it.
          if (args.ephemeralSession) {
            queueClaudeSessionCleanup(args.conversationId, sessionId, args.cwd, args.manager.accountId ?? null)
          }
          sessionAccepted = args.onSessionReady?.(sessionId, attemptTarget) ?? true
          if (!sessionAccepted) {
            steering?.close()
            void activeQuery.interrupt().catch(() => undefined)
            throw new Error('Claude session was discarded because the conversation is being closed.')
          }
        }
        const ensureProgressTool = (toolCallId: string, toolName: string, input: unknown): void => {
          if (!currentToolState(toolCallId)) {
            const normalized = runtime!.bridge.nameFromSdk(toolName)
            apply({ kind: 'tool-input-start', messageId: assistantId, toolCallId, toolName: normalized })
            apply(
              { kind: 'tool-call', messageId: assistantId, toolCallId, toolName: normalized, input },
              normalized === 'ask_question'
            )
            apply({ kind: 'tool-state', messageId: assistantId, toolCallId, state: { status: 'running' } })
          }
        }
        const handleUser = async (message: Extract<SDKMessage, { type: 'user' }>): Promise<boolean> => {
          const mapped = streamMapper!.pushUser(message, state.subagentRuns, runtime!.bridge.takeToolOutput)
          let toolResultIndex = 0
          let foldedToolResult = false
          for (const event of mapped.events) {
            const finalToolState =
              event.kind === 'tool-state' && (event.state.status === 'completed' || event.state.status === 'error')
            apply(event, finalToolState)
            if (!finalToolState) continue
            backgroundPrefix.notifyAfterPersist()
            const toolResult = mapped.toolResults[toolResultIndex++]
            if (!toolResult) continue
            foldedToolResult = true
            state.subagentRuns.delete(toolResult.toolCallId)
            if (toolResult.toolCallId === state.planToolCallId) {
              state.planResultAcknowledged = !toolResult.isError
              if (state.planAcknowledgementTimer) {
                clearTimeout(state.planAcknowledgementTimer)
                state.planAcknowledgementTimer = null
              }
              if (state.planResultAcknowledged) {
                // getContextUsage is a live control request. Capture it before the
                // intentional interrupt tears down the Claude Code transport.
                await captureContext()
                intentionalPlanInterruptIssued = true
                // The matching tool result is now folded and persisted. Interrupting from
                // this boundary preserves a resumable provider-native transcript.
                void activeQuery.interrupt().catch(() => undefined)
                planInterruptCloseTimer = setTimeout(closeQuery, 2_000)
                planInterruptCloseTimer.unref?.()
              }
            }
          }
          if (!foldedToolResult || intentionalPlanInterruptIssued || !(await captureContext())) return false
          return requestPortableCompaction()
        }

        const observeQuotaFailure = (error: unknown): boolean => {
          const quota = classifyClaudeQuotaFailure(error, rateLimitInfo)
          if (quota.kind !== 'quota' || state.planSubmitted) return false
          // SDK iterator teardown can itself wait for MCP calls. Publish rejection
          // as soon as its result arrives so those children can select another account.
          steering?.close()
          settleAccountAttempt('quota', quota.info)
          state.toolJournal?.stopAccepting()
          return failoverEnabled
        }
        try {
          for await (const sdkMessage of activeQuery) {
            if (sdkMessage.type === 'stream_event' && !sdkMessage.parent_tool_use_id) {
              const ev = sdkMessage.event as unknown as Record<string, unknown>
              if (ev?.type === 'message_start') {
                const msg = ev.message && typeof ev.message === 'object' ? (ev.message as Record<string, unknown>) : null
                const apiId = typeof msg?.id === 'string' ? msg.id : null
                captureNextTurnAnchor(apiId)
                activeStreamApiMessageId = apiId
              } else if (ev?.type === 'message_stop') {
                activeStreamApiMessageId = null
              }
            } else if (sdkMessage.type === 'assistant' && !sdkMessage.parent_tool_use_id) {
              captureNextTurnAnchor(typeof sdkMessage.message?.id === 'string' ? sdkMessage.message.id : null)
              activeStreamApiMessageId = null
            }
            steering?.observe(sdkMessage)
            ensureSession(sdkMessage)
            if (sdkMessage.type === 'rate_limit_event') {
              rateLimitInfo = sdkMessage.rate_limit_info
              if (observeQuotaFailure(null)) break
            }
            if (sdkMessage.type === 'stream_event' && !sdkMessage.parent_tool_use_id) {
              applyMappedEvents(streamMapper.pushPartial(sdkMessage))
            } else if (sdkMessage.type === 'assistant' && !sdkMessage.parent_tool_use_id) {
              if (sdkMessage.error) {
                steering?.close()
                assistantFailure = sdkMessage
              }
              const mapped = streamMapper.pushAssistant(sdkMessage)
              // SDK error envelopes carry synthetic zero usage; they are not context observations.
              if (!sdkMessage.error) {
                const usage = streamMapper.state().latestAssistantUsage
                if (usage && (usage.totalInput || usage.output)) latestContextUsage = usage
                publishAssistantContext()
              }
              if (sdkMessage.error && observeQuotaFailure(sdkMessage)) break
              // Local quota diagnostics are not model prose; a later rate event may
              // confirm them. Preserve usage but keep intermediate errors out of the bubble.
              // An OAuth refresh contention becomes a retry or the turn's error instead.
              const suppressBubbleDiagnostic =
                sdkMessage.error === 'rate_limit' ||
                sdkMessage.error === 'billing_error' ||
                Boolean(sdkMessage.error && isClaudeOAuthRefreshContention(sdkMessage))
              if (sdkMessage.error && !suppressBubbleDiagnostic) {
                const promptTooLong = isClaudePromptTooLong(sdkMessage)
                const canCheckCompaction =
                  (sdkMessage.message.stop_reason != null && sdkMessage.message.stop_reason !== 'tool_use') ||
                  promptTooLong
                if (canCheckCompaction) {
                  if (!contextCapturedMessageIds.has(sdkMessage.message.id) && (await captureContext())) {
                    contextCapturedMessageIds.add(sdkMessage.message.id)
                  }
                  // Keep recoverable overflow diagnostics (such as "Prompt is too long") out of the
                  // assistant bubble and compacted continuation history.
                  if (requestPortableCompaction(promptTooLong)) break
                }
              }
              if (!suppressBubbleDiagnostic) {
                applyMappedEvents(mapped)
                backgroundPrefix.closeAll()
                persist()
                backgroundPrefix.notifyAfterPersist()
              }
              if (
                !sdkMessage.error &&
                sdkMessage.message.stop_reason != null &&
                sdkMessage.message.stop_reason !== 'tool_use' &&
                !contextCapturedMessageIds.has(sdkMessage.message.id) &&
                (await captureContext())
              ) {
                contextCapturedMessageIds.add(sdkMessage.message.id)
                if (requestPortableCompaction()) break
              }
            } else if (sdkMessage.type === 'user' && !sdkMessage.parent_tool_use_id) {
              if (await handleUser(sdkMessage)) break
            } else if (sdkMessage.type === 'tool_progress' && !sdkMessage.parent_tool_use_id) {
              const existingState = currentToolState(sdkMessage.tool_use_id)
              if (existingState?.status === 'completed' || existingState?.status === 'error') continue
              const call = streamMapper.tool(sdkMessage.tool_use_id)
              ensureProgressTool(
                sdkMessage.tool_use_id,
                runtime.bridge.nameFromSdk(sdkMessage.tool_name),
                call?.input ?? {}
              )
              apply({
                kind: 'tool-state',
                messageId: assistantId,
                toolCallId: sdkMessage.tool_use_id,
                state: {
                  status: 'running',
                  output: `${runtime.bridge.nameFromSdk(sdkMessage.tool_name)} running (${sdkMessage.elapsed_time_seconds}s)`,
                  ...(state.subagentRuns.get(sdkMessage.tool_use_id)
                    ? { sub: state.subagentRuns.get(sdkMessage.tool_use_id) }
                    : {}),
                },
              })
            } else if (sdkMessage.type === 'tool_use_summary') {
              for (const toolCallId of sdkMessage.preceding_tool_use_ids) {
                const existingState = currentToolState(toolCallId)
                if (existingState?.status === 'completed' || existingState?.status === 'error') continue
                apply(
                  {
                    kind: 'tool-state',
                    messageId: assistantId,
                    toolCallId,
                    state: {
                      status: 'completed',
                      output: clipPersistedToolOutput(sdkMessage.summary),
                      ...(state.subagentRuns.get(toolCallId) ? { sub: state.subagentRuns.get(toolCallId) } : {}),
                    },
                  },
                  true
                )
                backgroundPrefix.notifyAfterPersist()
              }
            } else if (sdkMessage.type === 'result') {
              result = result && steering ? combineClaudeResults(result, sdkMessage) : sdkMessage
              if (sdkMessage.subtype !== 'success' && observeQuotaFailure(assistantFailure ?? sdkMessage)) break
            }
          }
        } catch (error) {
          if (portableCompactionRequested && !args.signal.aborted) {
            // Interrupting an overfull provider attempt can end in a normal SDK transport diagnostic.
          } else if (
            intentionalPlanInterruptIssued &&
            state.planSubmitted &&
            state.planResultAcknowledged &&
            !args.signal.aborted &&
            isIntentionalPlanInterruptDiagnostic(error)
          ) {
            intentionalPlanInterruptCaught = true
            chatDiag({
              kind: 'claude-plan-interrupt-terminal',
              runtime: 'claude-subscription',
              conv: args.conversationId,
              resultSubtype: result?.subtype ?? null,
            })
          } else {
            throw error
          }
        } finally {
          steering?.finish()
        }

        const refreshContention =
          portableCompactionRequested ||
          intentionalPlanInterruptIssued ||
          (result?.subtype === 'success' && !result.is_error)
            ? null
            : (claudeOAuthRefreshContentionMessage(assistantFailure) ?? claudeOAuthRefreshContentionMessage(result))
        if (refreshContention) {
          if (await retryAfterRefreshContention()) continue
          fatal = refreshContention
          break
        }

        if (result?.subtype === 'success') await state.toolJournal?.drain(args.signal)
        if (
          !portableCompactionRequested &&
          result?.subtype !== 'success' &&
          (await performFailover(assistantFailure ?? result))
        )
          continue

        if (!portableCompactionRequested || args.signal.aborted || state.planSubmitted) {
          break
        }
        if (portableInterruptPromise) await settleWithin(portableInterruptPromise, 2_000, args.signal)
        // Summaries create an irreversible transcript boundary. Fold every admitted
        // tool first, including results that never received a provider ACK.
        state.toolJournal?.stopAccepting()
        await state.toolJournal?.drain(args.signal)
        persist()
        let compactionContext = context as ClaudeContextSnapshot | null

        let compacted: Awaited<ReturnType<NonNullable<RunClaudeChatArgs['compactHistory']>>> = null
        try {
          compacted = await compactPortableHistory()
        } catch (error) {
          recordFailedHelper(error)
          if (args.signal.aborted) throw error
          fatal = claudeSubscriptionErrorMessage(error)
          break
        }
        const summary = compacted?.summary.trim()
        if (!compacted || !summary) {
          fatal = 'Claude portable intra-turn compaction failed.'
          chatDiag({
            kind: 'claude-subscription-in-turn-compact-failed',
            compacts: inTurnCompactions,
            contextInput: compactionContext?.totalTokens ?? 0,
            contextWindow:
              portableContextWindow > 0 && (compactionContext?.maxTokens ?? 0) > 0
                ? Math.min(portableContextWindow, compactionContext?.maxTokens ?? 0)
                : Math.max(portableContextWindow, compactionContext?.maxTokens ?? 0),
            model: runtimeModelId,
            conv: args.conversationId,
          })
          break
        }

        const attemptUsage = aggregateClaudeUsage(streamMapper.state().assistantUsageByMessageId.values())
        let preparedContextTokens: number | null = null
        if (compacted.prepared) {
          preparedContextTokens = activatePrepared(compacted.prepared)
          const maxTokens = compactionContext?.maxTokens ?? portableContextWindow
          compactionContext = {
            totalTokens: preparedContextTokens,
            maxTokens,
            percentage: maxTokens ? (preparedContextTokens / maxTokens) * 100 : 0,
            model: runtimeModelId,
          }
          context = compactionContext
          const observePrepared = contextProgress.observeAttempt()
          observePrepared({
            usedTokens: preparedContextTokens,
            ...(maxTokens ? { modelContextWindow: maxTokens } : {}),
            quality: 'estimated',
          })
        }
        const compactorUsage = normalizedPortableUsage(compacted.usage)
        const markerUsage = aggregateClaudeUsage([
          ...completedAttemptUsage,
          ...portableCompactorUsage,
          ...(attemptUsage ? [attemptUsage] : []),
          ...(compactorUsage ? [compactorUsage] : []),
        ])
        // Compaction cost: add complete native estimates (tokens marked as covered); token-only usage
        // uses the catalog (main does not cover it).
        if (compacted.runtimeEstimatedCostUsd != null) {
          portableCompactorRuntimeCostUsd += Math.max(0, compacted.runtimeEstimatedCostUsd)
          if (compactorUsage) {
            portableCompactorRuntimeCoveredUsage.input += compactorUsage.input
            portableCompactorRuntimeCoveredUsage.output += compactorUsage.output
            portableCompactorRuntimeCoveredUsage.cacheRead += compactorUsage.cacheRead
            portableCompactorRuntimeCoveredUsage.cacheCreate += compactorUsage.cacheCreate
          }
        } else if (compactorUsage) {
          portableCompactorCatalogUsage.input += compactorUsage.input
          portableCompactorCatalogUsage.output += compactorUsage.output
          portableCompactorCatalogUsage.cacheRead += compactorUsage.cacheRead
          portableCompactorCatalogUsage.cacheCreate += compactorUsage.cacheCreate
        }
        const compactorAux = {
          runtimeCostUsd: portableCompactorRuntimeCostUsd,
          catalogTokens: portableCompactorCatalogUsage,
          runtimeCoveredTokens: portableCompactorRuntimeCoveredUsage,
        }
        inTurnCompactions += 1
        if (!compacted.prepared) {
          applyWithUsage(
            {
              kind: 'compaction' as const,
              messageId: assistantId,
              partId: randomUUID(),
              text: summary,
              strategy: 'summary' as const,
            },
            usageFromResult(
              null,
              compactionContext,
              [...subagentUsage.values()],
              contextIdentity,
              markerUsage,
              markerUsage,
              compactorAux
            )
          )
        }
        chatDiag({
          kind: 'claude-subscription-in-turn-compact',
          compacts: inTurnCompactions,
          contextInput: compactionContext?.totalTokens ?? 0,
          contextWindow:
            portableContextWindow > 0 && (compactionContext?.maxTokens ?? 0) > 0
              ? Math.min(portableContextWindow, compactionContext?.maxTokens ?? 0)
              : Math.max(portableContextWindow, compactionContext?.maxTokens ?? 0),
          model: runtimeModelId,
          conv: args.conversationId,
        })
        if (attemptUsage) completedAttemptUsage.push(attemptUsage)
        if (compactorUsage) portableCompactorUsage.push(compactorUsage)
        currentAttemptUsageArchived = true

        // A portable summary makes the provider-native history stale. Never resume this session again.
        const supersededSessionId = sessionId
        await retireManagedSession(supersededSessionId)
        // Isolated: NEVER retire the conversation's MAIN binding (existing); retire only the ephemeral session.
        if (!args.ephemeralSession && existing && existing.sessionId !== supersededSessionId) {
          await retireManagedSession(
            existing.sessionId,
            existing.accountId === currentTarget.accountId
              ? currentTarget
              : {
                  ...currentTarget,
                  accountId: existing.accountId,
                  manager: getClaudeSubscriptionManager(existing.accountId),
                }
          )
        }
        if (args.signal.aborted) break
        await runtime.close()
        await rebuildRuntime()
        prepareTasks()
        contextIdentity = createHash('sha256')
          .update(
            `${currentTarget.providerId}\0${runtimeModelId}\0${currentTarget.accountIdentity.fingerprint}\0${runtime!.promptHash}`
          )
          .digest('hex')

        const continuationTranscript = renderClaudeSeed(liveHistory(), { dropImages: args.dropImages })
        const continueMessage: ChatMessage = {
          id: randomUUID(),
          conversationId: args.conversationId,
          role: 'user',
          parts: [{ type: 'text', id: randomUUID(), text: PORTABLE_CONTINUE_PROMPT }],
          createdAt: Date.now(),
        }
        nextPrompt = buildClaudeSessionPrompt(continueMessage, continuationTranscript, {
          dropImages: args.dropImages,
          transientContext: runtime.transientContext,
        })
        nextResume = {}
      } catch (error) {
        state.steering?.close()
        nextPrompt.reject(error)
        if (isClaudeOAuthRefreshContention(error) && (await retryAfterRefreshContention())) continue
        if (await performFailover(error)) continue
        throw error
      }
    }

    const mapperState = streamMapper.state()
    const fallbackMainUsage = currentAttemptUsageArchived
      ? undefined
      : aggregateClaudeUsage(mapperState.assistantUsageByMessageId.values())
    const lastRequestUsage = currentAttemptUsageArchived ? null : mapperState.latestAssistantUsage
    const fallbackContextTokens = lastRequestUsage ? lastRequestUsage.totalInput + lastRequestUsage.output : 0
    const intentionalPlanInterruptAccepted =
      intentionalPlanInterruptCaught ||
      (intentionalPlanInterruptIssued &&
        state.planSubmitted &&
        state.planResultAcknowledged &&
        !args.signal.aborted &&
        result?.subtype !== 'success' &&
        isIntentionalPlanInterruptDiagnostic(result))
    const fallbackContextWindow = resultModelContextWindow(result, runtimeModelId, mapperState.lastAssistantModelId)
    let resolvedContext = context as ClaudeContextSnapshot | null
    if (!resolvedContext && (fallbackContextTokens || fallbackContextWindow)) {
      resolvedContext = {
        totalTokens: fallbackContextTokens,
        maxTokens: fallbackContextWindow,
        percentage:
          fallbackContextWindow && fallbackContextTokens ? (fallbackContextTokens / fallbackContextWindow) * 100 : 0,
        model: runtimeModelId,
      }
    } else if (resolvedContext) {
      if (fallbackContextTokens > resolvedContext.totalTokens) {
        resolvedContext.totalTokens = fallbackContextTokens
      }
      if (!resolvedContext.maxTokens && fallbackContextWindow) {
        resolvedContext.maxTokens = fallbackContextWindow
      }
      resolvedContext.percentage = resolvedContext.maxTokens
        ? (resolvedContext.totalTokens / resolvedContext.maxTokens) * 100
        : resolvedContext.percentage
    }
    context = resolvedContext
    if (context?.maxTokens) args.onModelContextWindow?.(context.maxTokens, currentTarget)
    const planAcknowledgementMissing = state.planSubmitted && !state.planResultAcknowledged
    if (planAcknowledgementMissing && state.planToolCallId) {
      apply(
        {
          kind: 'tool-state',
          messageId: assistantId,
          toolCallId: state.planToolCallId,
          state: {
            status: 'error',
            error: 'Claude did not acknowledge the staged plan tool result.',
          },
        },
        true
      )
    }
    const servedModelMismatch = claudeServedModelMismatch(runtimeModelId, result, mapperState.lastAssistantModelId)
    if (servedModelMismatch) {
      chatDiag({
        kind: 'claude-served-model-mismatch',
        requested: servedModelMismatch.requested,
        served: servedModelMismatch.served,
        conv: args.conversationId,
      })
    }
    fatal =
      fatal ??
      (planAcknowledgementMissing
        ? 'Claude did not acknowledge the staged plan tool result; the provider session was discarded.'
        : intentionalPlanInterruptAccepted
          ? null
          : (resultError(result, runtimeModelId) ?? servedModelMismatch?.message ?? null))
    const finalAttemptUsage = result ? normalizeClaudeUsage(result.usage) : fallbackMainUsage
    const normalizedUsage = aggregateClaudeUsage([
      ...completedAttemptUsage,
      ...portableCompactorUsage,
      ...(finalAttemptUsage ? [finalAttemptUsage] : []),
    ])
    const chatUsage = usageFromResult(
      result,
      context,
      [...subagentUsage.values()],
      contextIdentity,
      fallbackMainUsage,
      normalizedUsage,
      {
        runtimeCostUsd: portableCompactorRuntimeCostUsd,
        catalogTokens: portableCompactorCatalogUsage,
        runtimeCoveredTokens: portableCompactorRuntimeCoveredUsage,
      }
    )
    if (finalAttemptUsage) {
      recordModelCallUsage({
        runtime: 'claude-subscription',
        providerId: currentTarget.providerId,
        modelId: servedModelMismatch?.served ?? runtimeModelId,
        conversationId: args.conversationId,
        usage: {
          input: finalAttemptUsage.input,
          output: finalAttemptUsage.output,
          cacheRead: finalAttemptUsage.cacheRead,
          cacheCreate: finalAttemptUsage.cacheCreate,
          totalInput: finalAttemptUsage.totalInput,
        },
      })
    }
    const authenticationRequired = Boolean(fatal && isClaudeAuthenticationRequired(result ?? fatal))
    if (args.signal.aborted) {
      applyWithUsage(
        {
          kind: 'aborted' as const,
          messageId: assistantId,
          responseDurationMs: responseDurationMs(responseStartedAt),
        },
        chatUsage
      )
      backgroundPrefix.notifyAfterPersist()
      terminalCommitted = true
      coalescer.flush()
      return {
        planSubmitted: state.planSubmitted && state.planResultAcknowledged,
        sessionId,
      }
    } else if (fatal && authenticationRequired) {
      args.onTerminalFailure?.(Object.assign(new Error(fatal), { code: 'claude-authentication-required' }))
      applyAuthenticationRequired(fatal, chatUsage)
      args.manager.requireAuthentication(result ?? fatal)
      coalescer.flush()
      return {
        planSubmitted: state.planSubmitted && state.planResultAcknowledged,
        sessionId,
      }
    }
    args.manager.assertAccountIdentity(args.accountIdentity)
    if (fatal) {
      // Never the success result: its text is model output, not a diagnostic.
      args.onTerminalFailure?.(assistantFailure ?? new Error(fatal))
      applyWithUsage(
        {
          kind: 'error' as const,
          messageId: assistantId,
          message: fatal,
          responseDurationMs: responseDurationMs(responseStartedAt),
        },
        chatUsage
      )
      backgroundPrefix.notifyAfterPersist()
      terminalCommitted = true
      coalescer.flush()
      return {
        planSubmitted: state.planSubmitted && state.planResultAcknowledged,
        sessionId,
      }
    } else {
      settleAccountAttempt('success')
      applyWithUsage(
        {
          kind: 'finish' as const,
          messageId: assistantId,
          finishReason: result?.stop_reason ?? 'stop',
          responseDurationMs: responseDurationMs(responseStartedAt),
        },
        chatUsage
      )
      backgroundPrefix.closeAll()
      backgroundPrefix.notifyAfterPersist()
      terminalCommitted = true
    }
    if (
      sessionId &&
      sessionAccepted &&
      !args.signal.aborted &&
      !fatal &&
      !args.ephemeralSession &&
      (args.canPersistSession?.(currentTarget) ?? true)
    ) {
      // A merged prompt's singular echo names the last member, not the original user.
      const userUuid =
        result?.subtype === 'success' ? (state.steering?.initialUuid ?? result.user_message_uuid ?? null) : null
      // A send can be accepted even if the service could not persist its row. The
      // mapping has a foreign key, and a missing row cannot anchor the next resume.
      const consumed = [...instructions].filter(
        ([id, instruction]) => instruction.consumed && getChatMessage(args.conversationId, id)?.role === 'user'
      )
      const lastMessageId = consumed.at(-1)?.[0] ?? assistantId
      if (
        attemptedProviderIds.size === 1 &&
        !inTurnCompactions &&
        forksExisting &&
        existing &&
        sessionId !== existing.sessionId
      ) {
        reassignClaudeMessageMappings(args.conversationId, existing.sessionId, sessionId)
      }
      putClaudeMessageMapping({
        conversationId: args.conversationId,
        maestrlyMessageId: currentUser.id,
        sessionId,
        sdkUserUuid: userUuid,
        sdkAssistantUuid: null,
      })
      putClaudeMessageMapping({
        conversationId: args.conversationId,
        maestrlyMessageId: assistantId,
        sessionId,
        sdkUserUuid: userUuid,
        // Rewinding before a steering row must not reintroduce the removed instruction.
        sdkAssistantUuid: lastMessageId === assistantId ? mapperState.lastAssistantUuid : null,
      })
      for (const [id, instruction] of consumed) {
        putClaudeMessageMapping({
          conversationId: args.conversationId,
          maestrlyMessageId: id,
          sessionId,
          sdkUserUuid: instruction.initialUuid === state.steering?.initialUuid ? instruction.uuid : null,
          sdkAssistantUuid: id === lastMessageId ? mapperState.lastAssistantUuid : null,
        })
      }
      putClaudeSessionBinding(
        buildClaudeSessionBinding({
          conversationId: args.conversationId,
          sessionId,
          modelId: runtimeModelId,
          reasoningEffort: args.reasoningEffort,
          fastMode: args.fastMode,
          cwd: args.cwd,
          promptHash: runtime.promptHash,
          toolSignature: runtime.bridge.toolSignature,
          lastMessageId,
          lastAssistantUuid: mapperState.lastAssistantUuid,
          accountIdentity: args.accountIdentity,
          accountId: args.manager.accountId,
          harnessSnapshot: createHarnessSnapshot(runtime.harness),
          usage: usageSnapshot(
            result,
            fallbackMainUsage,
            completedAttemptUsage.length + mapperState.assistantUsageByMessageId.size,
            normalizedUsage
          ),
          context,
        })
      )
      clearClaudeSessionCleanup(sessionId)
      sessionPersisted = true
    }
    if (dirty) persist()
    coalescer.flush()
    return {
      planSubmitted: state.planSubmitted && state.planResultAcknowledged,
      sessionId,
    }
  } catch (error) {
    recordFailedHelper(error)
    if (terminalCommitted) {
      coalescer.flush()
      return {
        planSubmitted: state.planSubmitted && state.planResultAcknowledged,
        sessionId,
      }
    }
    for (const [toolCallId, sub] of state.subagentRuns) {
      const existingState = currentToolState(toolCallId)
      if (existingState?.status === 'completed' || existingState?.status === 'error') continue
      apply({
        kind: 'tool-state',
        messageId: assistantId,
        toolCallId,
        state: {
          status: 'error',
          error: args.signal.aborted ? 'Aborted' : 'Subagent execution ended before Claude acknowledged its result.',
          sub,
        },
      })
    }
    const fallbackMainUsage = currentAttemptUsageArchived
      ? undefined
      : aggregateClaudeUsage(streamMapper?.state().assistantUsageByMessageId.values() ?? [])
    const catchFinalAttemptUsage = currentAttemptUsageArchived
      ? undefined
      : result
        ? normalizeClaudeUsage(result.usage)
        : fallbackMainUsage
    const catchNormalizedUsage = aggregateClaudeUsage([
      ...completedAttemptUsage,
      ...portableCompactorUsage,
      ...(catchFinalAttemptUsage ? [catchFinalAttemptUsage] : []),
    ])
    const catchContextIdentity = createHash('sha256')
      .update(
        `${args.selection.providerId}\0${runtimeModelId}\0${args.accountIdentity.fingerprint}\0${runtime?.promptHash ?? 'unavailable'}`
      )
      .digest('hex')
    const catchUsage = usageFromResult(
      result,
      context,
      [...subagentUsage.values()],
      catchContextIdentity,
      fallbackMainUsage,
      catchNormalizedUsage,
      {
        runtimeCostUsd: portableCompactorRuntimeCostUsd,
        catalogTokens: portableCompactorCatalogUsage,
        runtimeCoveredTokens: portableCompactorRuntimeCoveredUsage,
      }
    )
    if (state.planSubmitted && !state.planResultAcknowledged && state.planToolCallId) {
      apply(
        {
          kind: 'tool-state',
          messageId: assistantId,
          toolCallId: state.planToolCallId,
          state: {
            status: 'error',
            error: 'Claude did not acknowledge the staged plan tool result.',
          },
        },
        true
      )
    }
    const caughtFailure = fatal ?? error
    const authenticationRequired = isClaudeAuthenticationRequired(caughtFailure)
    if (!args.signal.aborted) {
      args.onTerminalFailure?.(
        authenticationRequired
          ? Object.assign(new Error(claudeSubscriptionErrorMessage(caughtFailure)), {
              code: 'claude-authentication-required',
            })
          : error
      )
    }
    if (args.signal.aborted) {
      applyWithUsage(
        {
          kind: 'aborted' as const,
          messageId: assistantId,
          responseDurationMs: responseDurationMs(responseStartedAt),
        },
        catchUsage
      )
    } else if (authenticationRequired) {
      const diagnostic = claudeSubscriptionErrorMessage(caughtFailure)
      applyAuthenticationRequired(diagnostic, catchUsage)
      args.manager.requireAuthentication(caughtFailure)
    } else {
      applyWithUsage(
        {
          kind: 'error' as const,
          messageId: assistantId,
          message: fatal ?? claudeRuntimeErrorMessage(error, runtimeModelId),
          ...(isRecord(error) && error.code === 'claude-accounts-exhausted'
            ? { code: 'claude-accounts-exhausted' as const }
            : {}),
          responseDurationMs: responseDurationMs(responseStartedAt),
        },
        catchUsage
      )
    }
    backgroundPrefix.notifyAfterPersist()
    coalescer.flush()
    return {
      planSubmitted: state.planSubmitted && state.planResultAcknowledged,
      sessionId,
    }
  } finally {
    contextProgress.dispose()
    settleAccountAttempt('other')
    args.signal.removeEventListener('abort', onAbort)
    state.toolJournal?.stopAccepting()
    hostAbortController.abort(new Error('Claude host turn ended.'))
    // Keep physical ownership until even cancellation-ignoring callbacks have settled.
    await state.toolJournal?.drain(new AbortController().signal)
    state.subagentRuns.clear()
    if (state.planAcknowledgementTimer) clearTimeout(state.planAcknowledgementTimer)
    if (abortCloseTimer) clearTimeout(abortCloseTimer)
    if (planInterruptCloseTimer) clearTimeout(planInterruptCloseTimer)
    args.signal.removeEventListener('abort', onAbort)
    closeQuery()
    if (sessionId && !sessionPersisted && !retiredSessionIds.has(sessionId)) await retireManagedSession(sessionId)
    if (retryForkSource && !sessionPersisted && !retiredSessionIds.has(retryForkSource.sessionId))
      await retireManagedSession(retryForkSource.sessionId, retryForkSource.owner)
    await runtime?.close().catch(() => undefined)
    accountAttempt?.release()
    if (dirty) persist()
    coalescer.flush()
    coalescer.dispose()
  }
}

export interface CompactClaudeSessionArgs
  extends Omit<
    RunClaudeChatArgs,
    'emit' | 'responseStartedAt' | 'onSessionReady' | 'canPersistSession' | 'onBackgroundCompactionPrefix'
  > {
  customInstructions?: string
}

export interface CompactClaudeSessionResult {
  sessionId: string
  success: boolean
  tokensRemoved: number
  summary: string | null
  context?: ClaudeContextSnapshot
  usage?: NormalizedClaudeUsage & { runtimeEstimatedCostUsd?: number }
  incompatible?: boolean
  exhaustion?: MarkExhaustedInfo
  portable?: boolean
  prepared?: PreparedBackgroundCompaction
}

/** Requests the runtime's native /compact command for the exact persisted session. */
export async function compactClaudeSession(args: CompactClaudeSessionArgs): Promise<CompactClaudeSessionResult> {
  const operationController = new AbortController()
  args = { ...args, signal: AbortSignal.any([args.signal, operationController.signal]) }
  args.signal.throwIfAborted()
  args.manager.assertAccountIdentity(args.accountIdentity)
  // `/compact` intentionally uses the command-string channel. Prove the
  // initialized backend first through a no-turn capability query.
  await args.manager.listModels(args.signal)
  args.manager.assertAccountIdentity(args.accountIdentity)
  args.signal.throwIfAborted()
  const binding = getClaudeSessionBinding(args.conversationId)
  if (!binding) throw new Error('This conversation has no Claude session to compact.')
  const state: RunnerState = {
    planSubmitted: false,
    planToolCallId: null,
    planResultAcknowledged: false,
    planAcknowledgementTimer: null,
    subagentRuns: new Map(),
    query: null,
    runTask: null,
    queryAbortController: null,
    coordinator: new SubagentCoordinator({ onEvent: () => {} }),
  }
  const runtime = await prepareRuntime(args, `claude_compact_${randomUUID()}`, state)
  if (args.signal.aborted) {
    await runtime.close().catch(() => undefined)
    args.signal.throwIfAborted()
  }
  if (
    !isClaudeSessionBindingCompatible(binding, {
      modelId: args.resolvedModelId ?? args.selection.modelId,
      reasoningEffort: args.reasoningEffort,
      fastMode: args.fastMode,
      cwd: args.cwd,
      promptHash: runtime.promptHash,
      toolSignature: runtime.bridge.toolSignature,
      accountIdentity: args.accountIdentity,
      accountId: args.manager.accountId,
      harness: runtime.harness,
    })
  ) {
    await runtime.close()
    return {
      sessionId: binding.sessionId,
      success: false,
      tokensRemoved: 0,
      summary: null,
      incompatible: true,
    }
  }
  const before = binding.context?.totalTokens ?? 0
  const command = args.customInstructions?.trim() ? `/compact ${args.customInstructions.trim()}` : '/compact'
  const abortController = new AbortController()
  let query: ReturnType<ClaudeSubscriptionManager['createQuery']> | null = null
  let boundary: SDKCompactBoundaryMessage | null = null
  let result: SDKResultMessage | null = null
  let context: ClaudeContextSnapshot | undefined
  let rateLimitInfo: SDKRateLimitInfo | undefined
  let recoveringQuota = false
  const partialUsage = new Map<string, NormalizedClaudeUsage>()
  let nativeAttempt: ReturnType<typeof beginClaudeAttempt> | undefined

  const recoverQuota = async (error: unknown): Promise<CompactClaudeSessionResult | null> => {
    if (args.signal.aborted || args.frozenResolvedModelId || recoveringQuota) return null
    const classification = classifyClaudeQuotaFailure(error, rateLimitInfo)
    if (classification.kind !== 'quota') return null
    recoveringQuota = true
    args.manager.assertAccountIdentity(args.accountIdentity)
    query?.close()
    query = null
    retireClaudeSessionBinding(args.conversationId, binding.sessionId)
    // Retirement preserves its original account in the cleanup queue.
    settleClaudeAttempt(
      args.initialTarget ?? {
        providerId: args.selection.providerId,
        accountId: binding.accountId,
        manager: args.manager,
        accountIdentity: args.accountIdentity,
        model: { value: binding.modelId, displayName: binding.modelId, description: '' },
        runtimeModelId: binding.modelId,
        reasoningEffort: args.reasoningEffort,
        fastMode: args.fastMode === true,
        maestrlyUltra: args.maestrlyUltra === true,
        contextWindow: binding.context?.maxTokens ?? null,
      },
      'quota',
      classification.info
    )
    const nativeUsage = result ? normalizeClaudeUsage(result.usage) : aggregateClaudeUsage(partialUsage.values())
    if (nativeUsage)
      recordModelCallUsage({
        runtime: 'claude-subscription',
        providerId: args.initialTarget?.providerId ?? args.selection.providerId,
        modelId: binding.modelId,
        conversationId: args.conversationId,
        usage: nativeUsage,
      })
    const summary = await args.compactHistory?.()
    const combinedUsage = aggregateClaudeUsage([
      ...(nativeUsage ? [nativeUsage] : []),
      ...(summary?.usage ? [normalizedPortableUsage(summary.usage)!] : []),
    ])
    const nativeCost = result?.total_cost_usd
    const summaryCost = summary?.runtimeEstimatedCostUsd
    const combinedCost =
      typeof nativeCost === 'number' &&
      Number.isFinite(nativeCost) &&
      nativeCost >= 0 &&
      (!summary || (typeof summaryCost === 'number' && Number.isFinite(summaryCost) && summaryCost >= 0))
        ? nativeCost + (summaryCost ?? 0)
        : undefined
    args.signal.throwIfAborted()
    return {
      sessionId: binding.sessionId,
      success: !!summary?.summary.trim(),
      tokensRemoved: 0,
      summary: summary?.summary ?? null,
      exhaustion: classification.info,
      ...(summary?.summary.trim() ? { portable: true } : {}),
      ...(summary?.prepared ? { prepared: summary.prepared } : {}),
      ...(combinedUsage
        ? { usage: { ...combinedUsage, ...(combinedCost != null ? { runtimeEstimatedCostUsd: combinedCost } : {}) } }
        : {}),
    }
  }
  const onAbort = () => {
    abortController.abort(args.signal.reason ?? new Error('Claude compaction aborted.'))
    query?.close()
  }
  args.signal.addEventListener('abort', onAbort, { once: true })
  try {
    nativeAttempt = beginClaudeAttempt({
      providerId:
        args.initialTarget?.providerId ??
        `builtin_claude_subscription${binding.accountId ? `@${binding.accountId}` : ''}`,
      accountIdentity: args.accountIdentity,
      scope: 'helper',
      conversationId: args.conversationId,
      abort: (reason) => operationController.abort(reason),
    })
    args.signal.throwIfAborted()
    query = args.manager.createQuery({
      prompt: command,
      options: buildClaudeCompactionQueryOptions({
        abortController,
        cwd: args.cwd,
        modelId: args.resolvedModelId ?? args.selection.modelId,
        sessionId: binding.sessionId,
        disallowedNativeTools: CLAUDE_DISALLOWED_NATIVE_TOOLS,
      }),
    })
    for await (const message of query) {
      if (message.type === 'rate_limit_event') rateLimitInfo = message.rate_limit_info
      if (message.type === 'assistant')
        partialUsage.set(message.message.id, normalizeClaudeUsage(message.message.usage))
      if (message.type === 'system' && message.subtype === 'compact_boundary') {
        boundary = message
        const measured = await settleWithin(query.getContextUsage(), 1_500, args.signal)
        if (measured) {
          context = {
            totalTokens: safeTokens(measured.totalTokens),
            maxTokens: safeTokens(measured.maxTokens),
            percentage: Math.max(0, Number(measured.percentage) || 0),
            model: measured.model,
          }
        }
      } else if (message.type === 'result') result = message
    }
    args.signal.throwIfAborted()
    args.manager.assertAccountIdentity(args.accountIdentity)
    const recovered = await recoverQuota(result)
    if (recovered) return recovered
    const normalizedUsage = result ? normalizeClaudeUsage(result.usage) : undefined
    const servedModelMismatch = claudeServedModelMismatch(
      args.resolvedModelId ?? args.selection.modelId,
      result,
      context?.model
    )
    if (servedModelMismatch) {
      chatDiag({
        kind: 'claude-compact-served-model-mismatch',
        requested: servedModelMismatch.requested,
        served: servedModelMismatch.served,
        conv: args.conversationId,
      })
    }
    if (!context) {
      const maxTokens = resultModelContextWindow(result, args.resolvedModelId ?? args.selection.modelId)
      const totalTokens = normalizedUsage ? normalizedUsage.totalInput + normalizedUsage.output : 0
      if (totalTokens || maxTokens) {
        context = {
          totalTokens,
          maxTokens,
          percentage: maxTokens && totalTokens ? (totalTokens / maxTokens) * 100 : 0,
          model: args.resolvedModelId ?? args.selection.modelId,
        }
      }
    }
    if (normalizedUsage) {
      recordModelCallUsage({
        runtime: 'claude-subscription',
        providerId: args.selection.providerId,
        modelId: servedModelMismatch?.served ?? args.resolvedModelId ?? args.selection.modelId,
        conversationId: args.conversationId,
        usage: normalizedUsage,
      })
    }
    return {
      sessionId: binding.sessionId,
      success: Boolean(boundary) && !servedModelMismatch,
      tokensRemoved: Math.max(0, before - (context?.totalTokens ?? before)),
      summary: boundary
        ? `Claude compacted ${boundary.compact_metadata.pre_tokens} tokens of provider-native context.`
        : null,
      ...(context ? { context } : {}),
      ...(normalizedUsage
        ? {
            usage: {
              ...normalizedUsage,
              ...(Number.isFinite(Number(result?.total_cost_usd)) && Number(result?.total_cost_usd) >= 0
                ? { runtimeEstimatedCostUsd: Number(result?.total_cost_usd) }
                : {}),
            },
          }
        : {}),
    }
  } catch (error) {
    const recovered = await recoverQuota(error)
    if (recovered) return recovered
    throw error
  } finally {
    args.signal.removeEventListener('abort', onAbort)
    query?.close()
    await runtime.close().catch(() => undefined)
    nativeAttempt?.release()
  }
}
