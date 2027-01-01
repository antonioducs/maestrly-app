/**
 * One Maestrly chat turn on Google's Antigravity ACP server.
 *
 * Built-in Antigravity tools are disabled; Maestrly's tool set is served to the session over a loopback MCP server
 * that also emits the tool events. Text streams from `session/update`. A session is reused (in memory) or resumed
 * (after a process restart) only while its account, instructions, tool signature, and last message still
 * match; otherwise a new session starts with the conversation transcript as a seed.
 */
import { randomUUID } from 'node:crypto'
import { jsonSchema, tool, type ToolSet } from 'ai'
import type { PermissionScope } from '../../../shared/conversation-scope'
import type {
  ChatExecutionScope,
  ChatMessage,
  ChatMessageSource,
  ChatModelRef,
  ChatPermMode,
  ChatReviewLoopMeta,
  ChatStreamEvent,
  ChatSubagentUsage,
  ChatUsage,
  SubagentRunMeta,
  ToolState,
} from '../../../shared/chat'
import { applyChatEvent, toolOutputText } from '../../../shared/chat'
import type { ChatBehavior } from '../../../shared/conversation-experience'
import type { MaestroTurnSnapshotV1, PoolRoutingTurn } from '../../../shared/maestro'
import { responseDurationMs } from '../../../shared/response-duration'
import { tMain } from '../../i18n'
import { currentMaestroWorkerTurn, stageChatPlan } from '../maestro-worker-turn'
import { getConvUiPrefs } from '../../store'
import { resolveAppToolAccess } from '../app-tool-access'
import { autonomousPolicy, governAutonomousTools } from '../autonomous'
import { generatedInterfacesEnabled } from '../generated-interfaces'
import { remoteChatPolicy } from '../remote-policy'
import {
  appToolDeferrable,
  ASSISTANT_TOOL_NAMES,
  CONVERSATION_DISPATCH_TOOL_NAMES,
  CONVERSATION_LINK_TOOL_NAMES,
  deferredLoadingToolNames,
  MAESTRO_SWARM_TOOL_NAMES,
  ROUTINE_PROPOSE_TOOL_NAME,
} from '../tool-policy'
import type { SteeringCallbacks } from '../active-steering'
import { AcpRpcError } from '../acp/client'
import {
  ACP_RESOURCE_NOT_FOUND_CODE,
  type AcpPromptUsage,
  type AcpSessionUpdate,
  isAcpMessageChunk,
} from '../acp/protocol'
import {
  activatePreparedCompaction,
  createBackgroundCompactionPrefixNotifier,
  type PreparedBackgroundCompaction,
} from '../background-compaction/runner'
import { runnerContextHistory, upsertChatMessage } from '../chat-store'
import { createContextProgressPublisher } from '../context-progress'
import { createDeltaCoalescer } from '../delta-coalescer'
import { chatDiag } from '../diag-log'
import type { ResolvedHarness } from '../harness/types'
import { describeEphemeralToolImage } from '../image-interpreter'
import { describeEphemeralToolMedia } from '../media-interpreter'
import {
  emitGeneratedImagePart,
  GENERATE_IMAGE_TOOL_NAME,
  generateConversationImage,
  generateImageToolEnabled,
  mergeGeneratedImageUsage,
} from '../image-gen'
import { withTaskComplexity } from '../subagent-route'
import { buildSubagentSupervisionTools } from '../maestro-supervision-tools'
import { buildAppTools, buildMcpTools, hasPersonalMemoryTools, PERSONAL_MEMORY_TOOLS } from '../mcp'
import { clipPersistedToolOutput } from '../message'
import type { PortableSummaryProgress } from '../portable-context'
import type { PermissionBroker } from '../permission'
import type { QuestionBroker } from '../question-broker'
import { findEffectiveSkill } from '../skill-state'
import { renderSkillContext } from '../skills'
import { adaptToolSetForModel } from '../tool-capabilities'
import { buildTools, builtinToolNamesForMode } from '../tools'
import { enableConversationDispatchTools } from '../tools/conversation-dispatch'
import { conversationLinkToolsOffered, enableConversationLinkTools } from '../tools/conversation-link'
import { assistantToolsOffered, enableAssistantTools } from '../tools/assistant'
import { enableRoutineTools } from '../tools/routine-propose'
import type { GeneratedImageEmission, ToolContext } from '../tools/util'
import {
  AntigravityApiError,
  type AntigravityExecutionError,
  AntigravityModelUnavailableError,
  AntigravityPromptTooLargeError,
  AntigravityToolsUnavailableError,
  antigravityErrorMessage,
  antigravityExecutionErrorChunk,
  createAntigravityApiFailureHold,
  isAntigravityHarnessLost,
  redactAntigravityCredentials,
} from './errors'
import { type AntigravityHostToolset, createMediaReplyTracker, registerAntigravityHostToolset } from './host-mcp'
import {
  antigravitySessionMeta,
  type AntigravityAccountIdentity,
  type AntigravityLiveSession,
  type AntigravitySubscriptionManager,
} from './manager'
import {
  antigravitySupportsNativeAudio,
  antigravitySupportsNativePdf,
  antigravitySupportsNativeVideo,
  resolveAntigravityModelValue,
} from './models'
import {
  ANTIGRAVITY_PROMPT_TEXT_MAX_BYTES,
  antigravityPromptTextBytes,
  assertAntigravityPromptFits,
} from './prompt-limit'
import {
  antigravityMemoryRefreshText,
  buildAntigravityInstructions,
  buildAntigravityPromptBlocks,
  buildAntigravitySeedTranscript,
  buildAntigravitySystemPrompt,
  estimateAntigravityContextTokens,
  estimateAntigravityMessageTokens,
  pruneAntigravitySeedHistory,
} from './session'
import {
  antigravitySessionMismatch,
  getAntigravitySessionBinding,
  putAntigravitySessionBinding,
  retireAntigravitySessionBinding,
} from './session-store'
import {
  createAntigravityContextUsageTracker,
  createAntigravityStreamMapper,
  createAntigravityUsageReader,
  readAntigravityContextUsage,
  releasesApiFailure,
} from './stream-map'
import { createAntigravityTaskRuntime } from './task-runtime'
import { decideAntigravityPermission } from './permissions'
import {
  ANTIGRAVITY_CALL_TOOL,
  ANTIGRAVITY_CONTINUE_OUTPUT,
  ANTIGRAVITY_TOOL_SCHEMAS_TOOL,
  type HostToolSpec,
} from './tool-catalog'
import { type AntigravityTurnPromptController, createAntigravityTurnPrompt } from './turn-prompt'
import { SubagentCoordinator } from '../subagent-coordinator'
import { createExplicitSubagentTurnState } from '../subagent-selection-guard'
import { detectExplicitSubagentsForTurn } from '../subagent-turn-request'
import { runnerHookContext, wrapToolSetWithHooks } from '../plugin-hooks'

/** Session schemas only. Never pass this union to hooks, execution, or a child agent. */
function builtinCatalog(conversationId: string): ToolSet {
  const enabled = builtinToolNamesForMode('agent')
  enabled.add(GENERATE_IMAGE_TOOL_NAME)
  if (!autonomousPolicy(conversationId) && !remoteChatPolicy(conversationId)) {
    for (const name of [...CONVERSATION_DISPATCH_TOOL_NAMES, ...MAESTRO_SWARM_TOOL_NAMES]) enabled.add(name)
  }
  if (conversationLinkToolsOffered(conversationId, 'agent'))
    for (const name of CONVERSATION_LINK_TOOL_NAMES) enabled.add(name)
  if (assistantToolsOffered(conversationId, 'agent')) for (const name of ASSISTANT_TOOL_NAMES) enabled.add(name)
  enableRoutineTools(enabled, conversationId, 'agent')
  return buildTools({
    enabled,
    makeCtx: () => {
      throw new Error('Declaration-only tool')
    },
  })
}

export interface AntigravityManagedTaskUpdate {
  output?: string
  sub?: SubagentRunMeta
}

export interface AntigravityManagedTaskResult {
  output: string
  error?: string
  sub?: SubagentRunMeta
}

export type AntigravityManagedTaskRunner = (
  input: unknown,
  toolCallId: string,
  signal: AbortSignal,
  update: (state: AntigravityManagedTaskUpdate) => void
) => Promise<AntigravityManagedTaskResult>

export interface RunAntigravitySubscriptionChatArgs extends SteeringCallbacks {
  conversationId: string
  /** Null for standalone chats, which have no workspace; permissionScope then carries the isolation. */
  projectId: string | null
  permissionScope?: PermissionScope
  cwd: string
  selection: ChatModelRef
  mode: ChatBehavior
  permMode?: ChatPermMode
  harness?: ResolvedHarness
  maestro?: MaestroTurnSnapshotV1
  poolRouting?: PoolRoutingTurn
  reasoningEffort?: string
  maestrlyUltra?: boolean
  dropImages?: boolean
  manager: AntigravitySubscriptionManager
  accountIdentity: AntigravityAccountIdentity
  broker: PermissionBroker
  questionBroker: QuestionBroker
  emit: (event: ChatStreamEvent) => void
  signal: AbortSignal
  responseStartedAt?: number
  /** Effective window of this turn (catalog window after any manual limit); caps the server-reported one. */
  contextWindow?: number
  canPersistSession?: () => boolean
  onBackgroundCompactionPrefix?: (boundary: { messageId: string; partId: string }) => void
  /**
   * Summarizes the durable history when a new session's seed would not fit Antigravity's prompt limit; the runner
   * records the returned boundary in the live bubble and seeds from the summary.
   */
  compactHistory?: (onProgress?: (progress: PortableSummaryProgress) => void) => Promise<{
    summary: string
    prepared?: PreparedBackgroundCompaction
  } | null>
  /** Host-managed subagent executor; built per turn when absent (see task-runtime.ts). */
  runTask?: AntigravityManagedTaskRunner
  ephemeralSession?: boolean
  /** Override for the initial mid-turn steering acknowledgment threshold (primarily for tests). */
  steerAckTimeoutMs?: number
  messageMeta?: {
    source?: ChatMessageSource
    internal?: boolean
    /** Backstage turn of a Maestro orchestrator; only where its message shows. */
    space?: 'backstage'
    executionScope?: ChatExecutionScope
    reviewLoop?: ChatReviewLoopMeta
  }
  executionScope?: ChatExecutionScope
}

export interface RunAntigravitySubscriptionChatResult {
  planSubmitted: boolean
  sessionId: string | null
}

/** How long a cancelled turn may take to acknowledge `session/cancel` before the host stops waiting. */
const CANCEL_GRACE_MS = 5_000

/**
 * What each kept session was bound with, for the diagnostic of a rejected binding; the binding stores only hashes. In
 * memory only, so the details are missing after an app restart.
 */
interface BoundSessionShape {
  names: readonly string[]
  summarized: readonly string[]
  instructionBytes: number
}
const boundSessionShapes = new Map<string, BoundSessionShape>()
const BOUND_SESSION_SHAPES_MAX = 200
const DIAG_TOOL_NAMES_MAX = 20

function rememberBoundSessionShape(conversationId: string, toolset: AntigravityHostToolset, instructions: string) {
  boundSessionShapes.delete(conversationId)
  boundSessionShapes.set(conversationId, {
    names: toolset.specs.map((spec) => spec.name),
    summarized: [...toolset.summarized],
    instructionBytes: Buffer.byteLength(instructions, 'utf8'),
  })
  if (boundSessionShapes.size > BOUND_SESSION_SHAPES_MAX)
    boundSessionShapes.delete(boundSessionShapes.keys().next().value as string)
}

function instructionsDiff(conversationId: string, instructions: string): Record<string, unknown> {
  const before = boundSessionShapes.get(conversationId)
  return {
    instructionBytes: Buffer.byteLength(instructions, 'utf8'),
    ...(before ? { boundInstructionBytes: before.instructionBytes } : {}),
  }
}

function toolNamesDiff(conversationId: string, toolset: AntigravityHostToolset): Record<string, unknown> {
  const before = boundSessionShapes.get(conversationId)
  if (!before) return { toolsDiff: 'unknown' }
  const now = toolset.specs.map((spec) => spec.name)
  const had = new Set(before.names)
  const has = new Set(now)
  const added = now.filter((name) => !had.has(name))
  const removed = before.names.filter((name) => !has.has(name))
  const summarized = [...toolset.summarized].sort().join('\0') !== [...before.summarized].sort().join('\0')
  return {
    toolsAdded: added.slice(0, DIAG_TOOL_NAMES_MAX),
    toolsRemoved: removed.slice(0, DIAG_TOOL_NAMES_MAX),
    ...(summarized ? { summarizedChanged: true } : {}),
  }
}

function nonNegativeInt(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0
}

function subagentOnlyUsage(subagents: ReadonlyMap<string, ChatSubagentUsage>): ChatUsage | undefined {
  if (!subagents.size) return undefined
  const usages = [...subagents.values()].sort((a, b) =>
    `${a.providerId}\0${a.modelId}`.localeCompare(`${b.providerId}\0${b.modelId}`)
  )
  const subCachedInput = usages.reduce((total, usage) => total + (usage.cachedInput ?? 0), 0)
  const subCacheCreate = usages.reduce((total, usage) => total + (usage.cacheCreate ?? 0), 0)
  return {
    usageVersion: 2,
    input: 0,
    output: 0,
    billingOnly: true,
    subInput: usages.reduce((total, usage) => total + usage.input, 0),
    subOutput: usages.reduce((total, usage) => total + usage.output, 0),
    ...(subCachedInput ? { subCachedInput } : {}),
    ...(subCacheCreate ? { subCacheCreate } : {}),
    subagentUsage: usages,
  }
}

function buildAntigravityTurnUsage(
  promptUsage: AcpPromptUsage | undefined,
  subagents: ReadonlyMap<string, ChatSubagentUsage>,
  contextInput: number,
  modelContextWindow: number
): ChatUsage | undefined {
  const input = nonNegativeInt(promptUsage?.inputTokens)
  const output = nonNegativeInt(promptUsage?.outputTokens)
  const cachedInput = nonNegativeInt(promptUsage?.cachedReadTokens)
  const cacheCreate = nonNegativeInt(promptUsage?.cachedWriteTokens)
  const hasMainUsage = input > 0 || output > 0 || cachedInput > 0 || cacheCreate > 0
  if (!hasMainUsage) return subagentOnlyUsage(subagents)
  const sub = subagentOnlyUsage(subagents)
  return {
    usageVersion: 2,
    input,
    output,
    ...(contextInput > 0 ? { contextInput } : {}),
    ...(modelContextWindow > 0 ? { modelContextWindow } : {}),
    ...(cachedInput > 0 ? { cachedInput } : {}),
    ...(cacheCreate > 0 ? { cacheCreate } : {}),
    ...(sub
      ? {
          subInput: sub.subInput,
          subOutput: sub.subOutput,
          ...(sub.subCachedInput ? { subCachedInput: sub.subCachedInput } : {}),
          ...(sub.subCacheCreate ? { subCacheCreate: sub.subCacheCreate } : {}),
          subagentUsage: sub.subagentUsage,
        }
      : {}),
  }
}

export async function runAntigravitySubscriptionChat(
  args: RunAntigravitySubscriptionChatArgs
): Promise<RunAntigravitySubscriptionChatResult> {
  const dropImages = args.dropImages === true
  const permMode = args.permMode ?? 'ask'
  const responseStartedAt = args.responseStartedAt ?? Date.now()
  const ephemeral = Boolean(args.ephemeralSession)
  const canPersistSession = args.canPersistSession ?? (() => true)
  const accountId = args.manager.accountId ?? null
  let history = runnerContextHistory(args.conversationId, {
    ephemeralSession: args.ephemeralSession,
    executionScope: args.messageMeta?.executionScope,
  })
  const currentUser = history.at(-1)
  if (currentUser?.role !== 'user') throw new Error('Current user message was not persisted')

  const assistantId = randomUUID()
  const createdAt = Date.now()
  let messages: ChatMessage[] = [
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
  let lastPersistAt = 0
  const persist = (): void => {
    lastPersistAt = Date.now()
    upsertChatMessage(messages[0])
  }
  const backgroundPrefix = createBackgroundCompactionPrefixNotifier({
    callback: args.onBackgroundCompactionPrefix,
    message: () => messages[0],
  })
  const coalescer = createDeltaCoalescer(args.emit)
  const apply = (event: ChatStreamEvent, force = false): void => {
    if (event.kind === 'finish' || event.kind === 'error' || event.kind === 'aborted') contextProgress.dispose()
    if (event.kind === 'text-start' || event.kind === 'reasoning-start') backgroundPrefix.open(event.partId)
    messages = applyChatEvent(messages, event)
    coalescer.push(event)
    if (force || Date.now() - lastPersistAt > 300) persist()
  }
  const contextProgress = createContextProgressPublisher({
    messageId: assistantId,
    model: args.selection,
    apply,
    sanitizeError: (error) => redactAntigravityCredentials(error instanceof Error ? error.message : String(error)),
    onCompactionError: () => {},
  })
  const turnContextWindow = Math.floor(Number(args.contextWindow) || 0)
  const contextWindowFor = (reported: number | undefined): number | undefined =>
    reported && turnContextWindow > 0
      ? Math.min(reported, turnContextWindow)
      : (reported ?? (turnContextWindow > 0 ? turnContextWindow : undefined))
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

  const subagentUsage = new Map<string, ChatSubagentUsage>()
  const subagentRuns = new Map<string, SubagentRunMeta>()
  const taskTerminalStates = new Map<string, ToolState>()
  let planSubmitted = false
  const emitGeneratedImage = (toolCallId: string, image: GeneratedImageEmission) =>
    emitGeneratedImagePart(apply, assistantId, toolCallId, image)
  const onGeneratedImageUsage = (usage: import('../tools/util').GeneratedImageUsage) =>
    mergeGeneratedImageUsage(subagentUsage, usage)
  // Images follow the preference; when Google AI draws, this conversation's own account and server go first.
  const generateImage: NonNullable<ToolContext['generateImage']> = (prompt, signal, onUsage) =>
    generateConversationImage({
      conversationId: args.conversationId,
      cwd: args.cwd,
      prompt,
      signal,
      onUsage,
      antigravityAccountId: accountId,
    })

  const toolAbort = new AbortController()
  const toolSignal = AbortSignal.any([args.signal, toolAbort.signal])
  const releaseProcess = args.manager.retain()
  let releaseConnection: (() => void) | null = null
  let toolset: AntigravityHostToolset | null = null
  let sessionId: string | null = null
  let sessionCreated = false
  let sessionKept = false
  let turnPrompt: AntigravityTurnPromptController | undefined
  let removePermissionPolicy: (() => void) | undefined
  let unsubscribe: (() => void) | null = null
  let mcpClose: (() => Promise<void>) | null = null
  let appClose: (() => Promise<void>) | null = null

  try {
    args.signal.throwIfAborted()
    args.manager.assertAccountIdentity(args.accountIdentity)
    const accountFingerprint = args.accountIdentity.fingerprint as string
    const modelValue = resolveAntigravityModelValue(
      await args.manager.listModels(),
      args.selection.modelId,
      args.reasoningEffort
    )
    if (!modelValue) throw new AntigravityModelUnavailableError(args.selection.modelId)

    const makeContext = (toolCallId: string, signal: AbortSignal): ToolContext => ({
      conversationId: args.conversationId,
      projectId: args.projectId,
      permissionScope: args.permissionScope,
      messageId: assistantId,
      toolCallId,
      cwd: args.cwd,
      signal,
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
          signal,
        }),
      askQuestion: (questions) =>
        args.questionBroker.ask({
          conversationId: args.conversationId,
          messageId: assistantId,
          toolCallId,
          questions,
          signal,
        }),
      submitPlan: (plan, title) => {
        stageChatPlan({ conversationId: args.conversationId, cwd: args.cwd, plan, title })
        planSubmitted = true
        return true
      },
      emitGeneratedImage: (image: GeneratedImageEmission) => emitGeneratedImage(toolCallId, image),
      onGeneratedImageUsage,
      generateImage,
      ...(conversationDispatch ? { conversationDispatch } : {}),
      ...(conversationLink ? { conversationLink } : {}),
      ...(assistantTools ? { assistant: assistantTools } : {}),
    })

    const enabledBuiltins = builtinToolNamesForMode(args.mode, {
      maestroWorker: Boolean(currentMaestroWorkerTurn(args.conversationId)),
    })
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
    if (await generateImageToolEnabled(args.conversationId, args.mode, { antigravityAccountId: accountId })) {
      enabledBuiltins.add(GENERATE_IMAGE_TOOL_NAME)
    }
    const core = buildTools({ enabled: enabledBuiltins, makeCtx: makeContext })
    const gate = (toolName: string, toolCallId: string, signal?: AbortSignal) =>
      args.broker.assert({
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
    const describeImage = (image: Parameters<typeof describeEphemeralToolImage>[0]['image']) =>
      describeEphemeralToolImage({ image, conversationId: args.conversationId, cwd: args.cwd, signal: args.signal })
    const describeMedia = (media: Parameters<typeof describeEphemeralToolMedia>[0]['media']) =>
      describeEphemeralToolMedia({ media, conversationId: args.conversationId, cwd: args.cwd, signal: args.signal })
    const prefs = getConvUiPrefs(args.conversationId).chat?.tools
    const appAccess = resolveAppToolAccess(args.conversationId)
    const appToolsEnabled = appAccess.enabled
    const mcp = await buildMcpTools({
      conversationId: args.conversationId,
      mode: args.mode,
      signal: args.signal,
      gate,
      disabledIds: new Set(prefs?.mcpDisabled ?? []),
      codexSafeNames: true,
      supportsImages: true,
      surface: 'stable-on-demand',
      describeImage,
    })
    mcpClose = mcp.close
    const interfacesEnabled = generatedInterfacesEnabled()
    const appDeclarations: HostToolSpec[] = []
    const app = await buildAppTools({
      onDeclaration: ({ name, description, inputSchema }) => {
        appDeclarations.push({
          name,
          description: description ?? `Maestrly app tool: ${name}.`,
          inputSchema: (inputSchema ?? { type: 'object', properties: {} }) as Record<string, unknown>,
        })
      },
      only: appToolsEnabled
        ? undefined
        : hasPersonalMemoryTools(args.conversationId)
          ? PERSONAL_MEMORY_TOOLS
          : new Set(),
      disabledGroups: appAccess.disabledGroups,
      conversationId: args.conversationId,
      mode: args.mode,
      gate,
      exclude: new Set(interfacesEnabled ? ['review_plan'] : ['review_plan', 'preview_interface']),
      supportsImages: true,
      describeImage,
    })
    appClose = app.close

    const {
      instructions,
      instructionHash,
      legacyInstructionHash,
      memoryCore,
      memoryHash,
      environment,
      turnReminder,
      turnSections,
      skills,
      agents,
    } = await buildAntigravityInstructions({
      projectId: args.projectId,
      cwd: args.cwd,
      conversationId: args.conversationId,
      mode: args.mode,
      maestro: args.maestro,
      poolRouting: args.poolRouting,
      modelId: args.selection.modelId,
      maestrlyUltra: args.maestrlyUltra,
      harness: args.harness,
      appToolsEnabled,
      memoryToolsEnabled: Object.hasOwn(app.tools, 'memory_read'),
      generatedInterfaces: interfacesEnabled,
      disabledAppToolGroups: appAccess.disabledGroups,
    })

    const skillTools: ToolSet = {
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
          return skill?.modelInvocable && skills.some((entry) => entry.name === name)
            ? renderSkillContext(skill)
            : `Skill "${name}" not found. Available: ${skills.map((item) => item.name).join(', ') || '(none)'}`
        },
      }),
    }

    let runTask: AntigravityManagedTaskRunner | null = args.runTask ?? null
    const taskTools: ToolSet = {
      task: tool({
        description:
          'Delegate a self-contained slice of work to an isolated Maestrly subagent. ' +
          'Give the full context; the subagent does not see this conversation.',
        inputSchema: jsonSchema(
          withTaskComplexity(
            {
              type: 'object',
              properties: {
                agent: { type: 'string', description: 'Name from the current subagent catalog.' },
                prompt: { type: 'string', description: 'Self-contained subtask and all required context.' },
              },
              required: ['agent', 'prompt'],
              additionalProperties: false,
            },
            args.conversationId
          )
        ),
        // The host MCP server announces the call; this reports the authoritative terminal state (with `sub`).
        execute: async (input, options) => {
          if (!runTask) throw new Error('The Maestrly subagent executor is not ready')
          const name = (input as { agent?: unknown } | null)?.agent
          if (!agents.some((agent) => agent.name === name)) throw new Error('Subagent not enabled for this turn.')
          const toolCallId = options.toolCallId
          let result: AntigravityManagedTaskResult
          try {
            result = await runTask(input, toolCallId, options.abortSignal ?? args.signal, (update) => {
              if (update.sub) subagentRuns.set(toolCallId, update.sub)
            })
          } catch (error) {
            const sub = subagentRuns.get(toolCallId)
            taskTerminalStates.set(toolCallId, {
              status: 'error',
              error: redactAntigravityCredentials(error instanceof Error ? error.message : String(error)),
              ...(sub ? { sub } : {}),
            })
            throw error
          }
          const sub = result.sub ?? subagentRuns.get(toolCallId)
          if (sub) subagentRuns.set(toolCallId, sub)
          const resultError = result.error ? redactAntigravityCredentials(result.error) : undefined
          taskTerminalStates.set(
            toolCallId,
            resultError
              ? { status: 'error', error: resultError, ...(sub ? { sub } : {}) }
              : { status: 'completed', output: result.output, ...(sub ? { sub } : {}) }
          )
          if (resultError) throw new Error(resultError)
          return result.output
        },
      }),
    }
    const supervisionTools = buildSubagentSupervisionTools({
      conversationId: args.conversationId,
      parentMessageId: assistantId,
    })
    const rawTools: ToolSet = {
      ...core,
      ...mcp.tools,
      ...app.tools,
      ...(skills.length ? skillTools : {}),
      ...(agents.length ? { ...taskTools, ...supervisionTools } : {}),
    }
    // Loopback requests run outside the admitting async context. Bind the current policy on each turn.
    governAutonomousTools(rawTools, args.conversationId)
    const deferredNames = deferredLoadingToolNames({ ...mcp.tools, ...app.tools })
    // Acquire the ACP connection first so negotiated promptCapabilities (audio/video/PDF) govern both
    // tool adaptation and user prompt assembly.
    const connection = await args.manager.connection(args.signal)
    releaseConnection = connection.release
    const client = connection.client
    const workDir = args.manager.workDir
    const supportsAudio = antigravitySupportsNativeAudio(connection.promptCapabilities)
    const supportsVideo = antigravitySupportsNativeVideo(connection.promptCapabilities)
    const supportsPdf = antigravitySupportsNativePdf(connection.promptCapabilities)

    // Vision-capable models inspect tool images/media directly (inline <= 10 KiB in MCP, or via mid-turn ACP steering
    // for larger images, audio, and video); interpreters only run for unsupported turns or if steering fails.
    const tools = adaptToolSetForModel({
      tools: wrapToolSetWithHooks(rawTools, runnerHookContext(args)),
      supportsImages: !dropImages,
      supportsAudio,
      supportsVideo,
      describeImage,
      describeMedia,
    })
    if (!runTask && agents.length) {
      const selectableAgentNames = agents.map((agent) => agent.name)
      runTask = createAntigravityTaskRuntime({
        conversationId: args.conversationId,
        projectId: args.projectId,
        permissionScope: args.permissionScope,
        cwd: args.cwd,
        mode: args.mode,
        turnState: createExplicitSubagentTurnState(
          detectExplicitSubagentsForTurn(history, selectableAgentNames),
          selectableAgentNames
        ),
        permMode,
        selection: args.selection,
        fastMode: false,
        reasoningEffort: args.reasoningEffort,
        manager: args.manager,
        accountIdentity: args.accountIdentity,
        broker: args.broker,
        questionBroker: args.questionBroker,
        assistantId,
        agents,
        tools: rawTools,
        deferredToolNames: deferredNames,
        coordinator: new SubagentCoordinator({
          onEvent: (event) =>
            chatDiag({
              kind: 'subagent-coordinator',
              runtime: 'antigravity-subscription',
              conv: args.conversationId,
              ...event,
            }),
        }),
        subagentUsage,
        apply,
        emitGeneratedImage,
        onGeneratedImageUsage,
        generateImage,
      })
    }

    // Session selection: reuse the live session, resume the persisted one, or start fresh with a seed.
    const binding = ephemeral ? undefined : getAntigravitySessionBinding(args.conversationId)
    const previousMessageId = history.at(-2)?.id ?? null
    const catalog = {
      ...builtinCatalog(args.conversationId),
      ...mcp.tools,
      ...skillTools,
      ...taskTools,
      ...supervisionTools,
    }
    const appNames = appDeclarations.map((entry) => entry.name)
    const turnToolset = await registerAntigravityHostToolset(catalog, {
      appDeclarations,
      summarizable: [Object.keys(mcp.tools), appNames],
      // Leave room for memory/history readers and the external MCP directory even outside Maestro.
      deferred: [
        ...MAESTRO_SWARM_TOOL_NAMES,
        ROUTINE_PROPOSE_TOOL_NAME,
        ...deferredLoadingToolNames(mcp.tools),
        ...appNames.filter(appToolDeferrable),
      ],
    })
    toolset = turnToolset
    const toolSignature = turnToolset.toolSignature
    const mismatch = ephemeral
      ? null
      : antigravitySessionMismatch(binding, {
          previousMessageId,
          toolSignature,
          instructionHash,
          legacyInstructionHash,
          accountFingerprint,
          accountId,
        })
    const compatible = !!binding && mismatch === null
    let resumeNotFound = false
    const live = ephemeral ? undefined : args.manager.getLiveSession(args.conversationId)
    let current: AntigravityLiveSession | null = null
    if (
      compatible &&
      live &&
      live.sessionId === binding.sessionId &&
      live.generation === connection.generation &&
      live.toolSignature === toolSignature &&
      live.instructionHash === instructionHash
    ) {
      turnToolset.dispose()
      toolset = live.toolset
      current = live
    } else if (live) {
      args.manager.dropLiveSession(args.conversationId)
    }
    const sessionMeta = antigravitySessionMeta(buildAntigravitySystemPrompt(instructions, turnToolset.catalog))
    if (!current && compatible) {
      try {
        await connection.resumeSession({
          sessionId: binding.sessionId,
          cwd: workDir,
          mcpServers: [turnToolset.mcpServer],
          _meta: sessionMeta,
        })
        current = {
          sessionId: binding.sessionId,
          generation: connection.generation,
          toolset: turnToolset,
          toolSignature,
          instructionHash,
          modelValue: null,
        }
      } catch (error) {
        if (!(error instanceof AcpRpcError && error.code === ACP_RESOURCE_NOT_FOUND_CODE)) throw error
        resumeNotFound = true
      }
    }
    if (!ephemeral) {
      const reused = !!live && current === live
      const reason = mismatch ?? (resumeNotFound ? 'not-found' : null)
      chatDiag({
        kind: 'antigravity-session-resolution',
        conv: args.conversationId,
        outcome: reused ? 'live' : current ? 'resumed' : 'new',
        ...(reason ? { reason } : {}),
        ...(mismatch === 'tools' ? toolNamesDiff(args.conversationId, turnToolset) : {}),
        ...(mismatch === 'instructions' ? instructionsDiff(args.conversationId, instructions) : {}),
        historyMessages: history.length,
      })
    }
    let newSession = false
    if (!current) {
      if (binding) {
        retireAntigravitySessionBinding(args.conversationId, binding.sessionId)
        if (binding.accountId === accountId) void args.manager.deleteSession(binding.sessionId)
      }
      const created = await connection.newSession({
        cwd: workDir,
        mcpServers: [turnToolset.mcpServer],
        _meta: sessionMeta,
      })
      if (!created.sessionId) throw new Error('Google Antigravity did not create a session.')
      sessionCreated = true
      newSession = true
      current = {
        sessionId: created.sessionId,
        generation: connection.generation,
        toolset: turnToolset,
        toolSignature,
        instructionHash,
        modelValue: null,
      }
    }
    const session = current
    sessionId = session.sessionId
    // A legacy binding matched on the whole-text hash, so its session already has this memory core.
    const memoryRefresh =
      !newSession && binding && binding.memoryHash !== '' && binding.memoryHash !== memoryHash
        ? antigravityMemoryRefreshText(memoryCore)
        : undefined
    const activeToolset = session.toolset
    if (session.modelValue !== modelValue) {
      await client.request('session/set_config_option', {
        sessionId: session.sessionId,
        configId: 'model',
        value: modelValue,
      })
      session.modelValue = modelValue
    }

    // The runtime keeps only the start of an oversized prompt, which would drop the request at its end. A seed that
    // does not fit first loses its older tool outputs, then is replaced by a summary; whatever still does not fit
    // fails here instead of being cut silently.
    let compactedSeed = false
    let pruneSeed = false
    let seedPruning: { source: ChatMessage[]; history: ChatMessage[]; stubs: number } | null = null
    // Recomputed only when compaction replaces the history, so the verbatim tail after a summary is pruned too.
    const prunedSeedHistory = () => {
      if (seedPruning?.source !== history) seedPruning = { source: history, ...pruneAntigravitySeedHistory(history) }
      return seedPruning
    }
    // The note names tools the model must actually have.
    const historyToolsAvailable = 'history_search' in tools && 'history_read' in tools
    const helpers = new Set([ANTIGRAVITY_CALL_TOOL, ANTIGRAVITY_TOOL_SCHEMAS_TOOL, ANTIGRAVITY_CONTINUE_OUTPUT])
    const enabled = new Set(
      activeToolset.specs.map(({ name }) => name).filter((name) => helpers.has(name) || Object.hasOwn(tools, name))
    )
    const currentGuidance = `${turnReminder}\n\nEnabled tools this turn: ${[...enabled].sort().join(', ')}`
    // The rendered guidance includes mode and tool names. Permission can change without changing either.
    const unchanged = session.turnSections?.guidance === currentGuidance && session.turnSections.permMode === permMode
    const guidance = [
      unchanged
        ? `Maestrly mode: ${args.mode}. Use only the enabled tools listed earlier in this session.`
        : currentGuidance,
      ...(['interfaces', 'skills', 'agents'] as const)
        .filter((key) => session.turnSections?.[key] !== turnSections[key])
        .map((key) => turnSections[key]),
    ].join('\n\n')
    const buildPrompt = (withSeed = true) => {
      const pruned = pruneSeed ? prunedSeedHistory() : null
      return buildAntigravityPromptBlocks({
        conversationId: args.conversationId,
        message: currentUser,
        newSession,
        instructions,
        toolCatalog: activeToolset.catalog,
        systemPromptAttached: true,
        seedTranscript:
          newSession && withSeed
            ? buildAntigravitySeedTranscript(pruned?.history ?? history, compactedSeed ? messages[0] : undefined)
            : '',
        seedCondensed: historyToolsAvailable && (compactedSeed || Boolean(pruned?.stubs)),
        dropImages,
        supportsAudio,
        supportsVideo,
        supportsPdf,
        environment,
        turnReminder: guidance,
        memoryRefresh,
      })
    }
    const compactSeed = async (compactHistory: NonNullable<RunAntigravitySubscriptionChatArgs['compactHistory']>) => {
      const compacted = await contextProgress.compact(
        async (onProgress) => {
          const result = await compactHistory(onProgress)
          // Completion progress persists the live bubble; reload the committed boundary before it does.
          if (result?.prepared && result.summary.trim()) {
            const activated = activatePreparedCompaction({
              conversationId: args.conversationId,
              assistantMessageId: assistantId,
              prepared: result.prepared,
              scope: { ephemeralSession: args.ephemeralSession, executionScope: args.messageMeta?.executionScope },
            })
            history = activated.history
            messages = [activated.assistant]
            coalescer.push(activated.event)
          }
          return result
        },
        {
          signal: args.signal,
          validate: (result) => Boolean(result?.summary.trim()),
          failureMessage: 'Google Antigravity could not compact the conversation to fit its prompt limit',
        }
      )
      // The Antigravity summarizer reports no token usage, so the boundary carries none.
      if (compacted && !compacted.prepared) {
        apply(
          {
            kind: 'compaction',
            messageId: assistantId,
            partId: randomUUID(),
            text: compacted.summary.trim(),
            strategy: 'summary',
          },
          true
        )
      }
      compactedSeed = true
    }
    if (newSession && activeToolset.summarized.size) {
      chatDiag({
        kind: 'antigravity-tool-catalog-summarized',
        conv: args.conversationId,
        summarized: activeToolset.summarized.size,
        declared: activeToolset.declared.length,
        declaredBytes: activeToolset.declaredBytes,
        catalogBytes: Buffer.byteLength(activeToolset.catalog, 'utf8'),
      })
    }
    if (newSession) {
      const setupBytes = Buffer.byteLength(buildAntigravitySystemPrompt(instructions, activeToolset.catalog), 'utf8')
      if (setupBytes > ANTIGRAVITY_PROMPT_TEXT_MAX_BYTES) {
        chatDiag({
          kind: 'antigravity-prompt-too-large',
          conv: args.conversationId,
          bytes: setupBytes,
          fixedBytes: setupBytes,
          setupBytes,
          cause: 'setup',
        })
        throw new AntigravityPromptTooLargeError(setupBytes, 'setup')
      }
    }
    let prompt = buildPrompt()
    const promptBytes = antigravityPromptTextBytes(prompt)
    if (promptBytes > ANTIGRAVITY_PROMPT_TEXT_MAX_BYTES) {
      // Compaction only shrinks the seed: when the rest of the prompt alone exceeds the limit, it cannot help.
      const fixedBytes = antigravityPromptTextBytes(buildPrompt(false))
      if (fixedBytes > ANTIGRAVITY_PROMPT_TEXT_MAX_BYTES) {
        chatDiag({
          kind: 'antigravity-prompt-too-large',
          conv: args.conversationId,
          bytes: promptBytes,
          fixedBytes,
          setupBytes: 0,
          cause: 'message',
        })
        throw new AntigravityPromptTooLargeError(promptBytes, 'message')
      }
      if (newSession && history.length > 1) {
        pruneSeed = true
        prompt = buildPrompt()
        const { stubs } = prunedSeedHistory()
        if (stubs) {
          const afterBytes = antigravityPromptTextBytes(prompt)
          chatDiag({
            kind: 'antigravity-seed-pruned',
            conv: args.conversationId,
            beforeBytes: promptBytes,
            afterBytes,
            stubs,
            fits: afterBytes <= ANTIGRAVITY_PROMPT_TEXT_MAX_BYTES,
          })
        }
      }
    }
    // A prepared background summary can leave a suffix that is still too large; the second pass summarizes it too.
    for (
      let pass = 0;
      pass < 2 &&
      newSession &&
      history.length > 1 &&
      args.compactHistory &&
      antigravityPromptTextBytes(prompt) > ANTIGRAVITY_PROMPT_TEXT_MAX_BYTES;
      pass += 1
    ) {
      await compactSeed(args.compactHistory)
      prompt = buildPrompt()
    }
    if (compactedSeed) {
      chatDiag({
        kind: 'antigravity-seed-compacted',
        conv: args.conversationId,
        beforeBytes: promptBytes,
        afterBytes: antigravityPromptTextBytes(prompt),
      })
    }
    assertAntigravityPromptFits(prompt)

    // The turn itself.
    const mapper = createAntigravityStreamMapper(assistantId)
    const mediaReply = createMediaReplyTracker(() => mapper.state.text)
    // The service persists each accepted user instruction after the in-progress assistant row.
    let lastBindingMessageId: string = assistantId
    let steeringTokens = 0
    let executionError = null as AntigravityExecutionError | null
    turnPrompt = createAntigravityTurnPrompt({
      onSteering: args.onSteering,
      canSteerText: () => {
        try {
          args.manager.assertAccountIdentity(args.accountIdentity)
          return client.alive && !executionError && canPersistSession()
        } catch {
          return false
        }
      },
      onTextAccepted: (text, messageId) => {
        lastBindingMessageId = messageId
        steeringTokens += estimateAntigravityMessageTokens([{ type: 'text', id: messageId, text }])
        mapper.breakTextPart()
        backgroundPrefix.closeAll()
        persist()
        coalescer.flush()
        args.onSteeringConsumed?.(messageId, {
          assistantMessageId: assistantId,
          afterPartId: messages[0].parts.at(-1)?.id ?? null,
        })
      },
      client,
      sessionId: session.sessionId,
      signal: args.signal,
      cancelGraceMs: CANCEL_GRACE_MS,
      ...(args.steerAckTimeoutMs !== undefined ? { steerAckTimeoutMs: args.steerAckTimeoutMs } : {}),
      onSteerDelayed: (elapsedMs) => {
        chatDiag({ kind: 'antigravity-media-steer-delayed', conv: args.conversationId, elapsedMs })
      },
      onSteerFallback: (reason, detail) => {
        chatDiag({
          kind: 'antigravity-tool-image-steer-fallback',
          conv: args.conversationId,
          reason,
          ...(detail ? { detail: redactAntigravityCredentials(detail).slice(0, 200) } : {}),
        })
      },
    })
    removePermissionPolicy = args.manager.setSessionPermissionPolicy(session.sessionId, (request) =>
      decideAntigravityPermission(request, (name) => !toolSignal.aborted && enabled.has(name))
    )
    activeToolset.setActiveTurn({
      tools,
      signal: toolSignal,
      supportsImages: !dropImages,
      supportsAudio,
      supportsVideo,
      ...(!dropImages ? { deliverToolImages: turnPrompt.deliverToolImages } : {}),
      ...(!dropImages || supportsAudio || supportsVideo ? { deliverToolMedia: turnPrompt.deliverToolMedia } : {}),
      describeImage,
      describeMedia,
      onToolStart: ({ toolCallId, toolName, input }) => {
        mapper.breakTextPart()
        backgroundPrefix.closeAll()
        apply({ kind: 'tool-input-start', messageId: assistantId, toolCallId, toolName })
        apply({ kind: 'tool-call', messageId: assistantId, toolCallId, toolName, input }, toolName === 'ask_question')
      },
      onToolResult: ({ toolCallId, output, isError }) => {
        if (!isError) mediaReply.record(output)
        const authoritative = taskTerminalStates.get(toolCallId)
        const text = clipPersistedToolOutput(toolOutputText(output))
        const state: ToolState =
          authoritative ??
          (isError
            ? { status: 'error', error: redactAntigravityCredentials(text || 'Tool failed') }
            : { status: 'completed', output: typeof output === 'string' ? text : { ...output, text } })
        apply({ kind: 'tool-state', messageId: assistantId, toolCallId, state }, true)
        backgroundPrefix.notifyAfterPersist()
      },
    })
    const observeContext = contextProgress.observeAttempt()
    // The server ends a failed turn normally and sends the failure as its last text, which must not read as the answer.
    const apiFailure = createAntigravityApiFailureHold<AcpSessionUpdate>()
    const readUsage = createAntigravityUsageReader()
    const contextTracker = createAntigravityContextUsageTracker()
    let lastContextUsed = 0
    let lastContextWindow = 0
    unsubscribe = connection.subscribe(session.sessionId, (update) => {
      const reported = readAntigravityContextUsage(update)
      if (reported) {
        const estimated =
          steeringTokens +
          estimateAntigravityContextTokens({
            // Include the latest catalogs even when this prompt reused them from a previous turn.
            instructions: [instructions, currentGuidance, ...Object.values(turnSections), environment].join('\n'),
            toolCatalog: activeToolset.catalog,
            toolDeclarationBytes: activeToolset.declaredBytes,
            history,
            assistant: messages[0],
          })
        const usage = readUsage(reported.used)
        const sample = contextTracker.observe({ reportedUsed: reported.used, estimated })
        const windowSize = contextWindowFor(reported.size)
        if (sample.quality === 'measured') lastContextUsed = sample.usedTokens
        // Persist the runtime's uncapped ceiling on usage so manual limit changes apply dynamically on later turns.
        if (reported.size) lastContextWindow = reported.size
        else if (windowSize) lastContextWindow = windowSize
        chatDiag({
          kind: 'antigravity-context-usage',
          conv: args.conversationId,
          reported: reported.used,
          perCall: usage.perCall,
          ...(usage.calls > 1 ? { foldedCalls: usage.calls } : {}),
          ...(reported.size ? { size: reported.size } : {}),
          estimated,
          ...(sample.calibratedEstimated != null ? { calibratedEstimated: sample.calibratedEstimated } : {}),
        })
        observeContext({
          usedTokens: sample.usedTokens,
          modelContextWindow: windowSize,
          quality: sample.quality,
        })
      }
      if (releasesApiFailure(update)) {
        const released = apiFailure.release()
        if (released) for (const event of mapper.push(released)) apply(event)
      }
      if (update.sessionUpdate === 'agent_message_chunk' && isAcpMessageChunk(update)) {
        const content = update.content as { type?: string; text?: unknown }
        const text = content.type === 'text' && typeof content.text === 'string' ? content.text : null
        const failure = text === null ? null : antigravityExecutionErrorChunk(text)
        if (failure) {
          executionError ??= failure
          return
        }
        if (text !== null && apiFailure.hold(text, update)) return
      }
      for (const event of mapper.push(update)) apply(event)
    })
    const outcome = await turnPrompt.run(prompt)
    const aborted = args.signal.aborted || outcome.result?.stopReason === 'cancelled'
    const usage = buildAntigravityTurnUsage(
      outcome.result?.usage ?? turnPrompt.supersededUsage,
      subagentUsage,
      lastContextUsed,
      lastContextWindow
    )
    executionError ??= apiFailure.settle()

    if (!aborted && executionError) {
      chatDiag({
        kind: 'antigravity-execution-error',
        conv: args.conversationId,
        harnessLost: isAntigravityHarnessLost(executionError),
        ...(executionError instanceof AntigravityApiError ? { status: executionError.status } : {}),
      })
      // A lost harness leaves the server session unusable; the next turn starts a fresh one.
      if (!ephemeral) retireAntigravitySessionBinding(args.conversationId, session.sessionId)
      apply(
        {
          kind: 'error',
          messageId: assistantId,
          message: antigravityErrorMessage(executionError).message,
          ...(usage ? { usage } : {}),
          responseDurationMs: responseDurationMs(responseStartedAt),
        },
        true
      )
      coalescer.flush()
      return { planSubmitted, sessionId: session.sessionId }
    }

    if (!aborted && !activeToolset.wasInitialized()) {
      chatDiag({ kind: 'antigravity-tools-unavailable', conv: args.conversationId })
      // The session never reached Maestrly's tools; the next turn starts a fresh one.
      if (!ephemeral) retireAntigravitySessionBinding(args.conversationId, session.sessionId)
      apply(
        {
          kind: 'error',
          messageId: assistantId,
          message: new AntigravityToolsUnavailableError().message,
          removeAssistantText: true,
          ...(usage ? { usage } : {}),
          responseDurationMs: responseDurationMs(responseStartedAt),
        },
        true
      )
      coalescer.flush()
      return { planSubmitted, sessionId: session.sessionId }
    }

    const stopReason = outcome.result?.stopReason
    const missingReply = !aborted && !planSubmitted && stopReason === 'end_turn' && mediaReply.missing()
    if (missingReply) {
      chatDiag({ kind: 'antigravity-media-no-reply', conv: args.conversationId, tainted: outcome.tainted })
    }
    const terminal: ChatStreamEvent = aborted
      ? {
          kind: 'aborted',
          messageId: assistantId,
          ...(usage ? { usage } : {}),
          responseDurationMs: responseDurationMs(responseStartedAt),
        }
      : stopReason === 'refusal' || missingReply
        ? {
            kind: 'error',
            messageId: assistantId,
            message: missingReply
              ? tMain('main')('antigravity.mediaNoReply')
              : 'Google declined to answer this request.',
            ...(usage ? { usage } : {}),
            responseDurationMs: responseDurationMs(responseStartedAt),
          }
        : {
            kind: 'finish',
            messageId: assistantId,
            finishReason: stopReason === 'max_tokens' || stopReason === 'max_turn_requests' ? 'length' : 'stop',
            ...(usage ? { usage } : {}),
            responseDurationMs: responseDurationMs(responseStartedAt),
          }
    apply(terminal, true)
    if (terminal.kind === 'finish') backgroundPrefix.closeAll()
    backgroundPrefix.notifyAfterPersist()

    const identityCurrent = (() => {
      try {
        args.manager.assertAccountIdentity(args.accountIdentity)
        return true
      } catch {
        return false
      }
    })()
    // A stop the runtime acknowledged leaves the session idle with the partial turn Maestrly persisted, so the next
    // turn resumes it; a fresh session would have to replay the whole conversation, which a long one only fits by
    // compacting. Without the acknowledgement the session may still be running and is discarded.
    const reusable =
      !outcome.tainted &&
      (terminal.kind === 'finish' ||
        (terminal.kind === 'aborted' && outcome.result !== null && activeToolset.wasInitialized()))
    if ((outcome.tainted || missingReply) && !ephemeral) {
      retireAntigravitySessionBinding(args.conversationId, session.sessionId)
    }
    if (reusable && !ephemeral && identityCurrent && canPersistSession()) {
      putAntigravitySessionBinding({
        conversationId: args.conversationId,
        accountId,
        accountFingerprint,
        sessionId: session.sessionId,
        modelValue,
        toolSignature: session.toolSignature,
        instructionHash: session.instructionHash,
        memoryHash,
        lastMessageId: lastBindingMessageId,
      })
      session.turnSections =
        terminal.kind === 'finish' ? { ...turnSections, guidance: currentGuidance, permMode } : undefined
      args.manager.setLiveSession(args.conversationId, session)
      rememberBoundSessionShape(args.conversationId, session.toolset, instructions)
      sessionKept = true
    }
    if (mapper.state.ignoredNativeTools.length) {
      chatDiag({
        kind: 'antigravity-native-tools-denied',
        conv: args.conversationId,
        count: mapper.state.ignoredNativeTools.length,
      })
    }
    coalescer.flush()
    return { planSubmitted, sessionId: session.sessionId }
  } catch (error) {
    const translated = args.manager.translateError(error)
    const usage = buildAntigravityTurnUsage(turnPrompt?.supersededUsage, subagentUsage, 0, 0)
    if (args.signal.aborted) {
      apply({ kind: 'aborted', messageId: assistantId, ...(usage ? { usage } : {}) }, true)
    } else {
      apply(
        {
          kind: 'error',
          messageId: assistantId,
          message: antigravityErrorMessage(translated).message,
          ...(usage ? { usage } : {}),
          responseDurationMs: responseDurationMs(responseStartedAt),
        },
        true
      )
    }
    chatDiag({
      kind: 'antigravity-run-error',
      conv: args.conversationId,
      error: translated instanceof Error ? translated.name : typeof translated,
    })
    coalescer.flush()
    return { planSubmitted, sessionId }
  } finally {
    toolAbort.abort()
    removePermissionPolicy?.()
    unsubscribe?.()
    if (toolset && !sessionKept) {
      toolset.setActiveTurn(null)
      // A failed turn, or a stop the runtime never acknowledged, leaves no reusable live session behind.
      args.manager.dropLiveSession(args.conversationId)
      toolset.dispose()
    } else {
      toolset?.setActiveTurn(null)
    }
    if (sessionId && sessionCreated && !sessionKept) void args.manager.deleteSession(sessionId)
    await mcpClose?.().catch(() => undefined)
    await appClose?.().catch(() => undefined)
    releaseConnection?.()
    releaseProcess()
    contextProgress.dispose()
    try {
      persist()
    } catch {
      // Incremental writes already persisted the visible transcript.
    }
    coalescer.flush()
    coalescer.dispose()
  }
}
