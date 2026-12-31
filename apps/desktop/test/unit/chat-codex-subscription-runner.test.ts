import { trackChatPartsReads } from '../helpers/chat-parts-reads'
import { saveVideoAttachment } from '../../src/main/chat/attachment-artifacts'
import { createHash } from 'node:crypto'
import * as projectContext from '../../src/main/chat/project-context'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { setImmediate as waitImmediate } from 'node:timers/promises'
import { tool, type ToolSet } from 'ai'
import { afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { z } from 'zod'

import {
  findPendingChatQuestion,
  MAESTRLY_ULTRA_EFFORT,
  type ChatMessage,
  type ChatStreamEvent,
} from '../../src/shared/chat'
import { hasChatToolImageOwner, listChatMessages, upsertChatMessage } from '../../src/main/chat/chat-store'
import type { CodexAppServerClient } from '../../src/main/chat/codex-subscription/client'
import { CodexAppServerRpcError } from '../../src/main/chat/codex-subscription/client'
import {
  CODEX_HOST_MCP_SERVER_NAME,
  CODEX_HOST_MCP_TOKEN_ENV,
  CODEX_HOST_MCP_TOOL_NAMES,
  closeCodexHostMcpServer,
  codexHostMcpProcessEnv,
} from '../../src/main/chat/codex-subscription/host-mcp'
import type { CodexNotification, CodexServerRequest } from '../../src/main/chat/codex-subscription/protocol'
import {
  approvalConfig,
  compactCodexSubscriptionThread,
  dynamicToolRegistrations,
  maestrlyDeveloperInstructions,
  mergeDynamicToolSets,
  profileDynamicTools,
  registerCodexSubagentRequestRoute,
  ROOT_THREAD_NATIVE_AUTO_COMPACTION_CONFIG,
  runCodexSubscriptionChat,
  SUBAGENT_CATALOG_DESCRIPTION_MAX_CHARS,
  TASK_TOOL_DESCRIPTION_MAX_BYTES,
  toolSetRuntimes,
  currentUserInputs,
  type CodexActiveTurnControlPort,
  type RunCodexSubscriptionChatArgs,
} from '../../src/main/chat/codex-subscription/runner'
import * as harnessCatalog from '../../src/main/chat/harness/catalog'
import { legacyAstraRegistry } from '../helpers/legacy-astra'
import { pdfFallbackText } from '../../src/main/chat/pdf-attachments'
import { storedPdfPart } from '../helpers/pdf-parts'
import { saveGeneratedImage } from '../../src/main/chat/generated-images'
import { NATIVE_SUBAGENT_MODE_HINT } from '../../src/main/chat/codex-subscription/model-catalog-override'
import { runCodexSubagent } from '../../src/main/chat/codex-subscription/subagent-runner'
import { runClaudeSubagent } from '../../src/main/chat/claude-agent-sdk/subagent-runner'
import { runGitHubCopilotSubagent } from '../../src/main/chat/github-copilot/subagent-runner'
import {
  getCodexThreadBinding,
  listCodexThreadCleanup,
  putCodexThreadBinding,
} from '../../src/main/chat/codex-subscription/thread-store'
import {
  resetSubscriptionFailoverRouterForTests,
  setAccountPool,
  getSubscriptionFailoverRouter,
} from '../../src/main/chat/subscription-failover'
import { clipPersistedToolOutput } from '../../src/main/chat/message'
import { chatDiag } from '../../src/main/chat/diag-log'
import { BYOK_DEFAULT_RULESET, PermissionBroker } from '../../src/main/chat/permission'
import { QuestionBroker } from '../../src/main/chat/question-broker'
import {
  chatToolOutputToAiSdkOutput,
  clearEphemeralToolImages,
  getEphemeralToolImage,
  mcpResultToChatToolOutput,
} from '../../src/main/chat/tool-output'
import { activeAccountProviderId, toolOutputImages, toolOutputText } from '../../src/shared/chat'
import { resolveSubagentExecutionProfile } from '../../src/main/chat/subagent-execution-profile'
import { setSubagentRouter } from '../../src/main/chat/subagent-route'
import { runSubagent } from '../../src/main/chat/subagent-runner'
import { PRELOAD_APP_TOOLS_TIMEOUT_MS, preloadAppToolsRegistry } from '../helpers/app-tools'
import { closeDb, freshDb } from '../helpers/db'
import { makeConversation, makeWorkspace } from '../helpers/factories'
import { setConversationShellEnv } from '../../src/main/chat/conversation-env'
import {
  CONVERSATION_DISPATCH_TOOL_NAMES,
  CONVERSATION_LINK_TOOL_NAMES,
  DEFERRED_LOADING_METADATA,
  ROUTINE_PROPOSE_TOOL_NAME,
} from '../../src/main/chat/tool-policy'

const ASK_TOOL_NAMES = [
  'glob',
  'grep',
  'read',
  'web_search',
  'webfetch',
  'read_media',
  ...CONVERSATION_DISPATCH_TOOL_NAMES,
  ...CONVERSATION_LINK_TOOL_NAMES,
  ROUTINE_PROPOSE_TOOL_NAME,
].sort()

function enabledTools(turn: unknown) {
  const context = (turn as { additionalContext: Record<string, { value: string }> }).additionalContext
  return context.maestrly_tools.value.split(': ')[1].split(/[.\n]/)[0].split(', ').sort()
}

function rootSpecs(start: unknown) {
  type Spec = { name: string; inputSchema?: unknown; deferLoading?: boolean }
  return (start as { dynamicTools: (Spec & { tools?: Spec[] })[] }).dynamicTools.flatMap((tool) => tool.tools ?? [tool])
}
const toolNames = (start: unknown) =>
  rootSpecs(start)
    .map((tool) => tool.name)
    .sort()
function turnGuidance(turn: unknown): string {
  return Object.values((turn as { additionalContext: Record<string, { value: string }> }).additionalContext)
    .map((entry) => entry.value)
    .join('')
}
import { getDb, insertConversation, patchConvUiPrefs, setAppSetting, setAppFlag } from '../../src/main/store'
import { createDefaultMaestroConfig } from '../../src/shared/maestro'
import { commandShellEnvironment } from '../../src/main/chat/tools/command-shell'

interface HostMcpToolSpec {
  name: string
  description: string
  inputSchema: unknown
}

/** Delegation reaches Codex through Maestrly's host MCP server; read the catalog that server actually serves. */
async function hostMcpTools(threadStart: unknown): Promise<HostMcpToolSpec[]> {
  const config = (threadStart as { config?: Record<string, unknown> }).config ?? {}
  const server = config[`mcp_servers.${CODEX_HOST_MCP_SERVER_NAME}`] as { url?: string } | undefined
  if (!server?.url) return []
  const response = await fetch(server.url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${codexHostMcpProcessEnv()[CODEX_HOST_MCP_TOKEN_ENV]}`,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  })
  return ((await response.json()) as { result: { tools: HostMcpToolSpec[] } }).result.tools
}

/** Calls a tool the way Codex does over the host MCP server, for the root thread that `threadStart` started. */
async function callHostMcpTool(
  threadStart: unknown,
  name: string,
  args: unknown,
  callId: string,
  threadId = 'thread_1'
): Promise<{ content: Array<{ type: string; text?: string }>; isError?: boolean }> {
  const config = (threadStart as { config?: Record<string, unknown> }).config ?? {}
  const server = config[`mcp_servers.${CODEX_HOST_MCP_SERVER_NAME}`] as { url: string }
  const response = await fetch(server.url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${codexHostMcpProcessEnv()[CODEX_HOST_MCP_TOKEN_ENV]}`,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name, arguments: args, _meta: { threadId, callId } },
    }),
  })
  return ((await response.json()) as { result: { content: Array<{ type: string; text?: string }>; isError?: boolean } })
    .result
}

const cursorH = vi.hoisted(() => ({
  run: vi.fn(),
  managerCalls: vi.fn(),
  manager: {
    getStatus: vi.fn(async () => ({ authenticated: true, accountFingerprint: 'cursor-account', accountEpoch: 2 })),
    assertAccountIdentity: vi.fn(),
    resolveModelSelection: vi.fn(async () => ({ modelId: 'composer-2', params: [{ id: 'reasoning', value: 'high' }] })),
  },
}))
vi.mock('../../src/main/chat/cursor-subscription/manager', () => ({
  getCursorSubscriptionManager: (accountId: string | null) => {
    cursorH.managerCalls(accountId)
    return cursorH.manager
  },
}))
vi.mock('../../src/main/chat/cursor-subscription/subagent-runner', () => ({ runCursorSubagent: cursorH.run }))
const antigravityH = vi.hoisted(() => ({
  run: vi.fn(),
  managerCalls: vi.fn(),
  manager: {
    getAccountIdentity: vi.fn(() => ({ fingerprint: 'google-project', epoch: 4 })),
    assertAccountIdentity: vi.fn(),
  },
}))
vi.mock('../../src/main/chat/antigravity-subscription/manager', () => ({
  getAntigravitySubscriptionManager: (accountId: string | null) => {
    antigravityH.managerCalls(accountId)
    return antigravityH.manager
  },
}))
vi.mock('../../src/main/chat/antigravity-subscription/subagent-runner', () => ({
  runAntigravitySubagent: antigravityH.run,
}))
vi.mock('../../src/main/chat/subagent-execution-profile', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../src/main/chat/subagent-execution-profile')>()
  return { ...original, resolveSubagentExecutionProfile: vi.fn(original.resolveSubagentExecutionProfile) }
})
vi.mock('../../src/main/chat/subagent-runner', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../src/main/chat/subagent-runner')>()
  return { ...original, runSubagent: vi.fn(original.runSubagent) }
})
const claudeH = vi.hoisted(() => ({
  status: vi.fn(),
}))
const codexH = vi.hoisted(() => ({
  authenticated: true,
  models: [
    { id: 'gpt-5.6-sol', model: 'gpt-5.6-sol', isDefault: true },
    { id: 'gpt-5.6-mini', model: 'gpt-5.6-mini', isDefault: false },
  ],
  defaultClient: undefined as unknown,
  accounts: new Map<
    string,
    { authenticated?: boolean; models?: readonly Record<string, unknown>[]; client?: unknown }
  >(),
  managerCalls: [] as Array<{ accountId: string | null; method: string }>,
}))
vi.mock('../../src/main/chat/codex-subscription/manager', () => ({
  getCodexSubscriptionManager: (accountId: string | null = null) => {
    const normalizedAccountId = accountId ?? null
    const configured = codexH.accounts.get(accountId ?? 'default')
    const recordCall = (method: string): void => {
      codexH.managerCalls.push({ accountId: normalizedAccountId, method })
    }
    return {
      getStatusSnapshot: () => {
        recordCall('getStatusSnapshot')
        return { authenticated: configured?.authenticated ?? codexH.authenticated }
      },
      listModels: async () => {
        recordCall('listModels')
        return configured?.models ?? codexH.models
      },
      getClient: async () => {
        recordCall('getClient')
        return configured?.client ?? (normalizedAccountId === null ? codexH.defaultClient : undefined)
      },
    }
  },
}))
vi.mock('../../src/main/chat/claude-agent-sdk/manager', () => ({
  getClaudeSubscriptionManager: () => ({ status: claudeH.status }),
}))
vi.mock('../../src/main/chat/claude-agent-sdk/subagent-runner', () => ({
  runClaudeSubagent: vi.fn(),
}))
vi.mock('../../src/main/chat/github-copilot/manager', () => ({
  getGitHubCopilotSubscriptionManager: () => ({
    accountId: null,
    getAccountIdentity: () => ({ fingerprint: 'sha256:copilot-account', epoch: 5 }),
  }),
}))
vi.mock('../../src/main/chat/github-copilot/subagent-runner', () => ({
  runGitHubCopilotSubagent: vi.fn(),
}))
vi.mock('../../src/main/chat/diag-log', () => ({ chatDiag: vi.fn() }))
const pluginHooksH = vi.hoisted(() => ({ list: [] as unknown[] }))
vi.mock('../../src/main/plugins/runtime', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/plugins/runtime')>()),
  listPluginHooks: () => pluginHooksH.list,
}))
vi.mock('../../src/main/chat/generated-images', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../src/main/chat/generated-images')>()
  return { ...original, saveGeneratedImage: vi.fn(original.saveGeneratedImage) }
})

/** Bridge: retireCodexThread now deletes through getCodexSubscriptionManager(accountId), not args.client.
 *  Forwarding deletion preserves existing FakeCodexClient.deleteThreadCalls assertions. */
const codexManagerBridge = vi.hoisted(() => {
  const clientsByAccount = new Map<
    string | null,
    {
      deleteThread: (params: unknown, options?: unknown) => Promise<unknown>
    }
  >()
  const rateLimitsByAccount = new Map<string | null, Readonly<Record<string, unknown>> | null>()
  const authenticatedByAccount = new Map<string | null, boolean>()
  let defaultClient: {
    deleteThread: (params: unknown, options?: unknown) => Promise<unknown>
  } | null = null
  const modelIds = ['gpt-5.6-mini', 'gpt-5.6-sol', 'gpt-5.6', 'gpt-5.6-luna', 'gpt-child', 'gpt-5.4']
  const defaultModels = modelIds.map((id, index) => ({
    id,
    model: id === 'gpt-5.6-sol' ? 'gpt-5.6' : id,
    displayName: id,
    description: '',
    hidden: false,
    supportedReasoningEfforts: [
      { reasoningEffort: 'low', description: '' },
      { reasoningEffort: 'medium', description: '' },
      { reasoningEffort: 'high', description: '' },
      { reasoningEffort: 'xhigh', description: '' },
    ],
    defaultReasoningEffort: 'medium',
    inputModalities: ['text', 'image'],
    supportsPersonality: false,
    serviceTiers: [{ id: 'priority', name: 'Priority', description: '' }],
    defaultServiceTier: null,
    legacySpeedTiers: [],
    contextWindow: 200_000,
    isDefault: index === 0,
  }))
  return {
    setClient(
      client: {
        deleteThread: (params: unknown, options?: unknown) => Promise<unknown>
      } | null,
      accountId: string | null = null
    ) {
      if (!client) {
        clientsByAccount.clear()
        rateLimitsByAccount.clear()
        authenticatedByAccount.clear()
        defaultClient = null
        return
      }
      clientsByAccount.set(accountId, client)
      if (accountId == null) defaultClient = client
    },
    setRateLimits(limits: Readonly<Record<string, unknown>> | null, accountId: string | null = null) {
      rateLimitsByAccount.set(accountId, limits)
    },
    setAuthenticated(authenticated: boolean, accountId: string | null = null) {
      authenticatedByAccount.set(accountId, authenticated)
    },
    getCodexSubscriptionManager: vi.fn((accountId: string | null = null) => ({
      deleteThread: async (threadId: string, options?: { signal?: AbortSignal }) => {
        const bridged = clientsByAccount.get(accountId) ?? defaultClient
        if (!bridged) throw new Error(`Codex manager bridge has no client for account ${accountId}`)
        await bridged.deleteThread({ threadId }, options)
      },
      getClient: async () => {
        const bridged = clientsByAccount.get(accountId) ?? defaultClient
        if (!bridged) throw new Error(`Codex manager bridge has no client for account ${accountId}`)
        return bridged
      },
      getRateLimits: async () => rateLimitsByAccount.get(accountId) ?? null,
      getStatusSnapshot: () => ({
        authenticated: authenticatedByAccount.get(accountId) ?? true,
        state: 'ready',
        available: true,
        connected: true,
      }),
      getStatus: async () => ({
        authenticated: authenticatedByAccount.get(accountId) ?? true,
        state: 'ready',
        available: true,
        connected: true,
      }),
      listModels: async () => defaultModels,
      preferredServiceTier: async () => 'priority',
      observeModelContextWindow: () => {},
    })),
  }
})
vi.mock('../../src/main/chat/codex-subscription/manager', () => ({
  getCodexSubscriptionManager: (accountId: string | null = null) =>
    codexManagerBridge.getCodexSubscriptionManager(accountId),
}))

const resolveSubagentExecutionProfileMock = vi.mocked(resolveSubagentExecutionProfile)
const runSubagentMock = vi.mocked(runSubagent)
const runClaudeSubagentMock = vi.mocked(runClaudeSubagent)
const runGitHubCopilotSubagentMock = vi.mocked(runGitHubCopilotSubagent)
const chatDiagMock = vi.mocked(chatDiag)
const saveGeneratedImageMock = vi.mocked(saveGeneratedImage)

type NotificationListener = (notification: CodexNotification) => void

interface TokenBreakdownFixture {
  totalTokens: number
  inputTokens: number
  cachedInputTokens: number
  outputTokens: number
  reasoningOutputTokens: number
}

interface UsageFixture {
  total: TokenBreakdownFixture
  last: TokenBreakdownFixture
}

interface TurnScript {
  turnId: string
  notifications: CodexNotification[]
}

function breakdown(
  inputTokens: number,
  cachedInputTokens: number,
  outputTokens: number,
  reasoningOutputTokens = 0
): TokenBreakdownFixture {
  return {
    totalTokens: inputTokens + outputTokens,
    inputTokens,
    cachedInputTokens,
    outputTokens,
    reasoningOutputTokens,
  }
}

function usageNotification(
  threadId: string,
  turnId: string,
  usage: UsageFixture,
  modelContextWindow = 200_000
): CodexNotification {
  return {
    method: 'thread/tokenUsage/updated',
    params: {
      threadId,
      turnId,
      tokenUsage: {
        total: usage.total,
        last: usage.last,
        modelContextWindow,
      },
    },
  }
}

function completedNotification(
  threadId: string,
  turnId: string,
  status: 'completed' | 'interrupted' | 'failed' = 'completed',
  errorMessage?: string
): CodexNotification {
  return {
    method: 'turn/completed',
    params: {
      threadId,
      turn: {
        id: turnId,
        status,
        error: status === 'failed' ? { message: errorMessage || 'Codex turn failed' } : null,
      },
    },
  }
}

/** Simulate an RPC that loses the local quota race but still delivers a late app-server response. */
class LateThreadStartRequest {
  private lateHandler: (() => void) | null = null
  private released = false
  private observedByRace = false

  constructor(
    private readonly response: { thread: { id: string } },
    private readonly racedError: Error
  ) {}

  catch(): Promise<void> {
    return Promise.resolve()
  }

  // biome-ignore lint/suspicious/noThenProperty: This test double intentionally models a late RPC thenable.
  then(onFulfilled?: (value: { thread: { id: string } }) => unknown, onRejected?: (reason: unknown) => unknown) {
    if (!this.observedByRace) {
      this.observedByRace = true
      queueMicrotask(() => void onRejected?.(this.racedError))
      return Promise.resolve()
    }

    const late = new Promise<unknown>((resolve, reject) => {
      this.lateHandler = () => {
        try {
          Promise.resolve(onFulfilled?.(this.response)).then(resolve, reject)
        } catch (error) {
          reject(error)
        }
      }
    })
    if (this.released) this.lateHandler?.()
    return late
  }

  release(): void {
    this.released = true
    this.lateHandler?.()
    this.lateHandler = null
  }
}

class FakeCodexClient {
  readonly startThreadCalls: unknown[] = []
  readonly resumeThreadCalls: unknown[] = []
  readonly deleteThreadCalls: unknown[] = []
  readonly startTurnCalls: unknown[] = []
  latestTurnId = ''
  readonly interruptTurnCalls: unknown[] = []
  readonly steerTurnCalls: unknown[] = []
  readonly updateTurnSettingsCalls: unknown[] = []
  readonly requestCalls: Array<{ method: string; params: unknown; options: unknown }> = []

  failure: Error | null = null
  resumeError: Error | null = null
  startTurnError: Error | null = null
  startThreadError: Error | null = null
  resumeHook: ((params: { threadId: string }) => void | Promise<void>) | null = null
  startThreadHook: ((params: unknown) => void | Promise<void>) | null = null
  startTurnHook: ((params: unknown) => void | Promise<void>) | null = null
  deleteThreadHook: ((params: unknown) => void | Promise<void>) | null = null
  interruptTurnHook: ((params: unknown) => void | Promise<void>) | null = null
  requestHook:
    | ((method: string, params: unknown) => void | Record<string, unknown> | Promise<void | Record<string, unknown>>)
    | null = null
  initializeResult: { capabilities?: Record<string, boolean> | null } = { capabilities: null }
  private threadSequence = 0
  private readonly listeners = new Set<NotificationListener>()
  private readonly turnScripts: TurnScript[] = []
  private readonly startTurnErrors: Array<Error | null> = []
  private readonly startThreadRequests: LateThreadStartRequest[] = []
  private serverRequestHandler:
    | ((request: CodexServerRequest, signal: AbortSignal) => unknown | Promise<unknown>)
    | undefined

  queueTurn(script: TurnScript): void {
    this.turnScripts.push(script)
  }

  queueStartTurnError(error: Error | null): void {
    this.startTurnErrors.push(error)
  }

  queueLateThreadStart(threadId: string): LateThreadStartRequest {
    const request = new LateThreadStartRequest(
      { thread: { id: threadId } },
      new Error('UsageLimitExceeded: quota response raced local start')
    )
    this.startThreadRequests.push(request)
    return request
  }

  emit(notification: CodexNotification): void {
    for (const listener of [...this.listeners]) listener(notification)
  }

  startThread(params: unknown): Promise<{ thread: { id: string } }> {
    this.startThreadCalls.push(params)
    const queuedRequest = this.startThreadRequests.shift()
    if (queuedRequest) return queuedRequest as unknown as Promise<{ thread: { id: string } }>
    return this.startThreadNormally(params)
  }

  private async startThreadNormally(params: unknown): Promise<{ thread: { id: string } }> {
    await this.startThreadHook?.(params)
    if (this.startThreadError) throw this.startThreadError
    this.threadSequence += 1
    return { thread: { id: `thread_${this.threadSequence}` } }
  }

  async resumeThread(params: { threadId: string }): Promise<{ thread: { id: string } }> {
    this.resumeThreadCalls.push(params)
    if (this.resumeError) throw this.resumeError
    await this.resumeHook?.(params)
    return { thread: { id: params.threadId } }
  }

  async deleteThread(params: unknown): Promise<Record<string, never>> {
    this.deleteThreadCalls.push(params)
    await this.deleteThreadHook?.(params)
    return {}
  }

  async startTurn(params: unknown): Promise<{ turn: { id: string } }> {
    this.startTurnCalls.push(params)
    await this.startTurnHook?.(params)
    const queuedError = this.startTurnErrors.length ? this.startTurnErrors.shift() : undefined
    if (queuedError) throw queuedError
    if (this.startTurnError) throw this.startTurnError
    const script = this.turnScripts.shift()
    if (!script) throw new Error('FakeCodexClient received startTurn without a queued script')
    setImmediate(() => {
      for (const notification of script.notifications) this.emit(notification)
    })
    this.latestTurnId = script.turnId
    return { turn: { id: script.turnId } }
  }

  async interruptTurn(params: unknown): Promise<void> {
    this.interruptTurnCalls.push(params)
    await this.interruptTurnHook?.(params)
  }

  async steerTurn(params: { expectedTurnId: string }): Promise<{ turnId: string }> {
    this.steerTurnCalls.push(params)
    return { turnId: params.expectedTurnId }
  }

  ensureTurnControls?: () => Promise<void>
  turnControlCapabilities?: { turnSteer: boolean; turnSettingsUpdate: boolean }
  settingsResponse: unknown = { status: 'applied' }

  async updateTurnSettings(params: unknown): Promise<unknown> {
    this.updateTurnSettingsCalls.push(params)
    return this.settingsResponse
  }

  onNotification(listener: NotificationListener): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  setServerRequestHandler(
    handler: ((request: CodexServerRequest, signal: AbortSignal) => unknown | Promise<unknown>) | undefined
  ): void {
    this.serverRequestHandler = handler
  }

  async serverRequest(request: CodexServerRequest): Promise<unknown> {
    if (!this.serverRequestHandler) throw new Error('FakeCodexClient has no server request handler')
    return this.serverRequestHandler(request, new AbortController().signal)
  }

  async request(method: string, params: unknown, options?: unknown): Promise<Record<string, unknown>> {
    this.requestCalls.push({ method, params, options })
    return (await this.requestHook?.(method, params)) ?? {}
  }

  waitForExit(): Promise<never> {
    return new Promise<never>(() => {})
  }
}

function persistUser(conversationId: string, id: string, text: string, createdAt: number): ChatMessage {
  const message: ChatMessage = {
    id,
    conversationId,
    role: 'user',
    parts: [{ type: 'text', id: `${id}_text`, text }],
    createdAt,
  }
  upsertChatMessage(message)
  return message
}

function ultraGuidance(turn: unknown): string {
  expect(turn).toMatchObject({
    collaborationMode: { settings: { developer_instructions: null } },
    additionalContext: { maestrly_ultra: { kind: 'application', value: expect.any(String) } },
  })
  const { value } = (turn as { additionalContext: { maestrly_ultra: { value: string } } }).additionalContext.maestrly_ultra
  // Codex 0.155.1 and 0.163.0 silently truncate each entry after 4,000 UTF-8 bytes.
  expect(Buffer.byteLength(value)).toBeLessThanOrEqual(4_000)
  return value
}

function runArgs(
  conversationId: string,
  projectId: string | null,
  cwd: string,
  client: FakeCodexClient,
  emit: (event: ChatStreamEvent) => void = () => {}
): RunCodexSubscriptionChatArgs {
  codexManagerBridge.setClient(client)
  return {
    conversationId,
    projectId,
    cwd,
    selection: { providerId: 'builtin_codex_subscription', modelId: 'gpt-5.6-sol' },
    mode: 'ask',
    permMode: 'ask',
    reasoningEffort: 'xhigh',
    fastMode: true,
    serviceTier: 'priority',
    client: client as unknown as CodexAppServerClient,
    eligibleChatGptSession: true,
    broker: {
      assert: vi.fn(async () => {}),
      assertDecision: vi.fn(async () => 'once' as const),
    } as unknown as RunCodexSubscriptionChatArgs['broker'],
    questionBroker: {
      ask: vi.fn(async () => []),
    } as unknown as RunCodexSubscriptionChatArgs['questionBroker'],
    emit,
    signal: new AbortController().signal,
  }
}

function astraRuntimeModel(): NonNullable<RunCodexSubscriptionChatArgs['runtimeModel']> {
  return {
    id: 'gpt-6-astra',
    model: 'gpt-6-astra',
    displayName: 'Astra',
    description: '',
    hidden: false,
    supportedReasoningEfforts: [
      { reasoningEffort: 'low', description: '' },
      { reasoningEffort: 'high', description: '' },
      { reasoningEffort: 'ultra', description: '' },
    ],
    defaultReasoningEffort: 'medium',
    inputModalities: ['text', 'image'],
    supportsPersonality: true,
    serviceTiers: [],
    defaultServiceTier: null,
    legacySpeedTiers: [],
    contextWindow: 1_000,
    nominalContextWindow: 1_000,
    maxContextWindow: 1_000,
    effectiveContextWindowPercent: 100,
    supportsExperimentalContext: null,
    supportsReasoningEffortUpdates: null,
    preferWebsockets: true,
    supportsParallelToolCalls: true,
    toolMode: 'code_mode_only',
    multiAgentVersion: 2,
    useResponsesLite: true,
    supportedVerbosity: ['low', 'medium'],
    defaultVerbosity: 'medium',
    minimumClientVersion: '0.153.4',
    isDefault: false,
  }
}

function directSubagentArgs(
  client: FakeCodexClient,
  signal: AbortSignal,
  callbacks: {
    registerThread?: (threadId: string, modelId: string) => boolean
    removeThread?: (threadId: string, terminal: boolean) => void
  } = {}
): Parameters<typeof runCodexSubagent>[0] {
  return {
    client: client as unknown as CodexAppServerClient,
    cwd: '/workspace',
    profile: {
      version: 1,
      agentName: 'explore',
      effective: {
        providerId: 'builtin_codex_subscription',
        modelId: 'gpt-5.6-mini',
        configuredEffort: 'high',
        sentEffort: 'high',
        source: 'conversation-agent',
        candidateIndex: 0,
      },
      attempts: [],
    },
    definition: {
      name: 'explore',
      description: 'Explore',
      prompt: 'Inspect read-only.',
      source: 'test',
    },
    signal,
    agentName: 'explore',
    task: 'Inspect the flow.',
    readOnly: true,
    serviceTier: 'default',
    approvalPolicy: 'untrusted',
    sandboxPolicy: { type: 'readOnly', networkAccess: false },
    dynamicTools: [],
    registerThread: callbacks.registerThread ?? (() => true),
    removeThread: callbacks.removeThread ?? (() => {}),
  }
}

function assistantMessages(conversationId: string): ChatMessage[] {
  return listChatMessages(conversationId).filter((message) => message.role === 'assistant')
}

describe('Codex subscription runner', () => {
  beforeAll(preloadAppToolsRegistry, PRELOAD_APP_TOOLS_TIMEOUT_MS)
  beforeEach(() => {
    freshDb()
    // These cases predate the default-on app tools; tests that exercise them turn the flag on explicitly.
    setAppFlag('chat.appTools', false)
    codexManagerBridge.setClient(null)
    codexManagerBridge.getCodexSubscriptionManager.mockClear()
    resetSubscriptionFailoverRouterForTests()
    resolveSubagentExecutionProfileMock.mockClear()
    runSubagentMock.mockClear()
    runClaudeSubagentMock.mockReset()
    runGitHubCopilotSubagentMock.mockReset()
    saveGeneratedImageMock.mockClear()
    claudeH.status.mockReset()
    claudeH.status.mockResolvedValue({
      authenticated: true,
      accountFingerprint: 'sha256:claude-account',
      accountEpoch: 3,
    })
    codexH.authenticated = true
    codexH.defaultClient = undefined
    codexH.accounts.clear()
    codexH.managerCalls.length = 0
    chatDiagMock.mockClear()
  })
  afterEach(closeDb)

  it('keeps an explicit default account as the binding owner after admission from an additional slot', async () => {
    const workspace = makeWorkspace()
    const conversation = makeConversation(workspace.id, {})
    persistUser(conversation.id, 'user_default_account', 'Continue on the admitted account', 1)
    const client = new FakeCodexClient()
    client.queueTurn({
      turnId: 'turn_default_account',
      notifications: [completedNotification('thread_1', 'turn_default_account')],
    })
    const args = runArgs(conversation.id, workspace.id, conversation.cwd, client)
    args.selection = { ...args.selection, providerId: 'builtin_codex_subscription@acc_work' }
    args.initialAccountId = null
    args.effectiveProviderId = 'builtin_codex_subscription'
    await runCodexSubscriptionChat(args)
    expect(getCodexThreadBinding(conversation.id)?.accountId).toBeNull()
  })

  it('routes screenshot through the host MCP server and the permission broker', async () => {
    const { setAppFlag } = await import('../../src/main/store')
    const workspace = makeWorkspace()
    const conversation = makeConversation(workspace.id, {})
    persistUser(conversation.id, 'user_screenshot_gate', 'Take a screenshot', 1)
    setAppFlag('chat.appTools', true)
    const client = new FakeCodexClient()
    client.queueTurn({ turnId: 'turn_screenshot_gate', notifications: [] })
    const emitted: ChatStreamEvent[] = []
    const args = runArgs(conversation.id, workspace.id, conversation.cwd, client, (event) => emitted.push(event))
    args.mode = 'agent'
    const denial = new Error('Screenshot denied by Maestrly')
    vi.mocked(args.broker.assert).mockRejectedValue(denial)
    const running = runCodexSubscriptionChat(args)
    try {
      await vi.waitFor(() => expect(client.startTurnCalls).toHaveLength(1), { timeout: 20_000 })
      const started = client.startThreadCalls[0] as {
        dynamicTools: Array<{ name: string; tools?: Array<{ name: string }> }>
        config: Record<string, unknown>
      }
      expect([...CODEX_HOST_MCP_TOOL_NAMES]).toContain('browser_screenshot')
      expect(started.config['mcp_servers.maestrly']).toBeDefined()
      const dynamicNames = started.dynamicTools.flatMap((spec) => spec.tools?.map((tool) => tool.name) ?? [spec.name])
      expect(dynamicNames).not.toContain('browser_screenshot')
      expect(dynamicNames).not.toContain('computer_screenshot')
      expect(dynamicNames).not.toContain('generate_image')
      const server = started.config['mcp_servers.maestrly'] as { url: string }
      expect(server.url).toMatch(/^http:\/\/127\.0\.0\.1:/)
      const token = codexHostMcpProcessEnv()[CODEX_HOST_MCP_TOKEN_ENV]
      const request = (method: string, params: Record<string, unknown> = {}) =>
        fetch(server.url, {
          method: 'POST',
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
        }).then((response) => response.json() as Promise<{ result: Record<string, unknown> }>)
      const listed = await request('tools/list')
      expect(listed.result.tools).toEqual(
        expect.arrayContaining([expect.objectContaining({ name: 'browser_screenshot' })])
      )
      const denied = await request('tools/call', {
        name: 'browser_screenshot',
        arguments: {},
        _meta: { threadId: 'thread_1', callId: 'screenshot_call' },
      })
      expect(denied.result).toMatchObject({ isError: true, content: [{ type: 'text', text: denial.message }] })
      expect(args.broker.assert).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'mcp',
          resources: ['browser_screenshot'],
          toolCallId: 'screenshot_call',
        })
      )
      expect(emitted).toContainEqual(
        expect.objectContaining({
          kind: 'tool-state',
          toolCallId: 'screenshot_call',
          state: { status: 'error', error: denial.message },
        })
      )
    } finally {
      client.emit(completedNotification('thread_1', 'turn_screenshot_gate'))
      await running
      await closeCodexHostMcpServer()
    }
  }, 30_000)

  it('persists a hosted screenshot as a tool image without storing its bytes', async () => {
    const workspace = makeWorkspace()
    const conversation = makeConversation(workspace.id, {})
    persistUser(conversation.id, 'user_hosted_image', 'Take a screenshot', 1)
    const client = new FakeCodexClient()
    const imageData = 'aGVsbG8='
    const item = {
      id: 'hosted_screenshot',
      type: 'mcpToolCall',
      server: 'maestrly',
      tool: 'browser_screenshot',
      arguments: {},
      status: 'completed',
      result: {
        content: [
          { type: 'text', text: 'Captured' },
          { type: 'image', data: imageData, mimeType: 'image/png' },
        ],
      },
    }
    client.queueTurn({
      turnId: 'turn_hosted_image',
      notifications: [
        { method: 'item/started', params: { threadId: 'thread_1', turnId: 'turn_hosted_image', item } },
        { method: 'item/completed', params: { threadId: 'thread_1', turnId: 'turn_hosted_image', item } },
        completedNotification('thread_1', 'turn_hosted_image'),
      ],
    })
    await runCodexSubscriptionChat(runArgs(conversation.id, workspace.id, conversation.cwd, client))
    const part = assistantMessages(conversation.id)[0]?.parts.find(
      (entry) => entry.type === 'tool' && entry.id === 'hosted_screenshot'
    )
    expect(part).toMatchObject({ type: 'tool', toolName: 'browser_screenshot', state: { status: 'completed' } })
    if (part?.type !== 'tool' || part.state.status !== 'completed') throw new Error('Missing screenshot tool part')
    expect(toolOutputImages(part.state.output)).toHaveLength(1)
    expect(JSON.stringify(part)).not.toContain(imageData)
  })

  it('offers only authorized video bytes to the isolated upload and reuses it across read_media windows', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'maestrly-video-test-'))
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
    const workspace = makeWorkspace({ path: dir })
    const conversation = makeConversation(workspace.id, { cwd: dir })
    const bytes = Buffer.concat([Buffer.alloc(4), Buffer.from('ftypisom'), Buffer.alloc(16)])
    writeFileSync(path.join(dir, 'local.mp4'), bytes)
    const attachment = await saveVideoAttachment({ conversationId: conversation.id, bytes, label: 'test.mp4' })
    const message = persistUser(conversation.id, 'user_video', 'Watch this.', 1)
    message.parts.push({ type: 'file', kind: 'video', id: 'clip', ...attachment })
    upsertChatMessage(message)
    const model = 'gpt-6.3-astra'
    const client = new FakeCodexClient()
    client.queueTurn({ turnId: 'root', notifications: [] })
    const args = runArgs(conversation.id, workspace.id, dir, client)
    args.runtimeModel = { ...astraRuntimeModel(), model, id: model, inputModalities: ['text', 'image', 'audio'] }
    args.selection.modelId = model
    const metadata = 'video_understanding.get_metadata'
    const view = 'video_understanding.video_view'
    const connector = 'connector_openai_video_tool'
    const source = 'sediment://file_test'
    const start = client.startThread.bind(client)
    const unsubscribeThread = vi.fn(async () => ({ status: 'unsubscribed' }))
    Object.assign(client, {
      unsubscribeThread,
      startThread: async (params: unknown) => ({ ...(await start(params)), model }),
    })
    let staged = ''
    const views: unknown[] = []
    client.requestHook = (method, params) => {
      if (method === 'mcpServerStatus/list') {
        return {
          data: [
            {
              name: 'codex_apps',
              tools: Object.fromEntries(
                [metadata, view].map((name) => [name, { name, _meta: { connector_id: connector } }])
              ),
            },
          ],
        }
      }
      if (method === 'mcpServer/tool/call') {
        views.push(params)
        return {
          content: [
            { type: 'text', text: 'Frame at 1s' },
            {
              type: 'image',
              mimeType: 'image/png',
              data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
            },
          ],
        }
      }
    }
    const approvals: unknown[] = []
    client.startTurnHook = async (params) => {
      if ((params as { threadId: string }).threadId !== 'thread_2') return
      staged = path.join((client.startThreadCalls[1] as { cwd: string }).cwd, 'clip.mp4')
      expect(readFileSync(staged)).toEqual(bytes)
      for (const file of [path.join(dir, 'other.mp4'), staged, staged]) {
        approvals.push(
          await client.serverRequest({
            id: approvals.length,
            method: 'mcpServer/elicitation/request',
            params: {
              threadId: 'thread_2',
              serverName: 'codex_apps',
              mode: 'form',
              _meta: {
                codex_approval_kind: 'mcp_tool_call',
                connector_id: connector,
                tool_name: metadata,
                tool_params: { path: file },
              },
            },
          })
        )
      }
      client.queueTurn({
        turnId: 'upload',
        notifications: [
          {
            method: 'item/completed',
            params: {
              threadId: 'thread_2',
              item: {
                type: 'mcpToolCall',
                server: 'codex_apps',
                tool: metadata,
                status: 'completed',
                arguments: { path: staged },
                result: { structuredContent: { source_ref: source, duration_seconds: 6 } },
              },
            },
          },
          completedNotification('thread_2', 'upload'),
        ],
      })
    }
    const running = runCodexSubscriptionChat(args)
    try {
      await vi.waitFor(() => expect(client.startTurnCalls).toHaveLength(1), { timeout: 20000 })
      const root = client.startThreadCalls[0]
      expect(root).toMatchObject({ config: { 'features.apps': false, 'features.plugins': false } })
      expect(client.startThreadCalls).toHaveLength(1)
      const prompt = JSON.stringify(client.startTurnCalls[0])
      const handle = prompt.match(/attachment-video:[a-f0-9]+/)?.[0]
      expect(handle).toBeTruthy()
      expect(prompt).not.toContain(attachment.artifactId)
      const read = (path: string, id: string, start: number) =>
        callHostMcpTool(root, 'read_media', { path, video: { start, end: start + 1, modalities: ['frames'] } }, id)
      expect((await read('attachment-video:unknown', 'unknown', 0)).isError).toBe(true)
      vi.mocked(args.broker.assert).mockRejectedValueOnce(new Error('Read denied'))
      expect((await read('local.mp4', 'denied', 0)).isError).toBe(true)
      expect(client.startThreadCalls).toHaveLength(1)
      const result = await read(handle!, 'video1', 0)
      expect(result.content).toContainEqual(expect.objectContaining({ type: 'image' }))
      expect(JSON.stringify(result)).not.toContain(source)
      expect(approvals).toEqual([{ action: 'decline' }, { action: 'accept', content: {} }, { action: 'decline' }])
      expect(existsSync(staged)).toBe(false)
      expect(client.startThreadCalls[1]).toMatchObject({
        ephemeral: true,
        sandbox: 'read-only',
        config: {
          'features.shell_tool': false,
          'features.apps': true,
          'features.plugins': false,
          apps: {
            _default: { enabled: false },
            [connector]: { default_tools_enabled: false, tools: { [metadata]: { approval_mode: 'prompt' } } },
          },
        },
      })
      client.emit({
        method: 'item/completed',
        params: {
          threadId: 'thread_1',
          turnId: 'root',
          item: { id: 'video1', type: 'mcpToolCall', server: 'maestrly', tool: 'read_media', status: 'completed', result },
        },
      })
      await read('local.mp4', 'video2', 2)
      expect(args.broker.assert).toHaveBeenCalledWith(expect.objectContaining({ action: 'read', resources: ['local.mp4'] }))
      expect(client.startThreadCalls).toHaveLength(2)
      expect(views).toHaveLength(2)
      expect(views[1]).toMatchObject({ threadId: 'thread_2', tool: view, arguments: { source_ref: source, start: 2 } })
    } finally {
      client.emit(completedNotification('thread_1', 'root'))
      await running
      await closeCodexHostMcpServer()
    }
    expect(unsubscribeThread).toHaveBeenCalledWith({ threadId: 'thread_2' }, expect.anything())
    const card = assistantMessages(conversation.id)[0]?.parts.find((p) => p.type === 'tool' && p.toolCallId === 'video1')
    expect(card).toMatchObject({ state: { status: 'completed', output: { media: [{ kind: 'video' }] } } })
    expect(JSON.stringify(card)).not.toContain(source)
  }, 30000)

  it('persists routed tool image ownership before emitting completed tool-state', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'maestrly-codex-tool-image-'))
    onTestFinished(() => {
      clearEphemeralToolImages()
      rmSync(dir, { recursive: true, force: true })
    })
    const pngBytes = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      'base64'
    )
    writeFileSync(path.join(dir, 'sample.png'), pngBytes)
    const workspace = makeWorkspace({ path: dir })
    const conversation = makeConversation(workspace.id, { cwd: dir })
    persistUser(conversation.id, 'user_routed_tool_image', 'Inspect sample.png', 1)
    const client = new FakeCodexClient()
    client.queueTurn({ turnId: 'turn_routed_tool_image', notifications: [] })
    const observed: Array<{ imageId: string; ownerPersistedOnEmit: boolean; bytesInMemory: boolean }> = []
    const args = runArgs(conversation.id, workspace.id, dir, client, (event) => {
      if (event.kind !== 'tool-state' || event.toolCallId !== 'read_media_call' || event.state.status !== 'completed') {
        return
      }
      for (const image of toolOutputImages(event.state.output)) {
        observed.push({
          imageId: image.id,
          ownerPersistedOnEmit: hasChatToolImageOwner(conversation.id, event.messageId, event.toolCallId, image.id),
          bytesInMemory: getEphemeralToolImage(image) !== null,
        })
      }
    })
    const running = runCodexSubscriptionChat(args)
    try {
      await vi.waitFor(() => expect(client.startTurnCalls).toHaveLength(1), { timeout: 20_000 })
      const started = client.startThreadCalls[0] as { config: Record<string, unknown> }
      const server = started.config['mcp_servers.maestrly'] as { url: string }
      const token = codexHostMcpProcessEnv()[CODEX_HOST_MCP_TOKEN_ENV]
      const response = await fetch(server.url, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: {
            name: 'read_media',
            arguments: { path: 'sample.png' },
            _meta: { threadId: 'thread_1', callId: 'read_media_call' },
          },
        }),
      })
      const payload = (await response.json()) as { result: { isError?: boolean } }
      expect(payload.result.isError).not.toBe(true)
      expect(observed).toHaveLength(1)
      expect(observed[0]).toMatchObject({
        ownerPersistedOnEmit: true,
        bytesInMemory: true,
      })
    } finally {
      client.emit(completedNotification('thread_1', 'turn_routed_tool_image'))
      await running
      await closeCodexHostMcpServer()
    }
  }, 30_000)

  it('batches interleaved command output, draining clipped snapshots before text and tool completion', async () => {
    const workspace = makeWorkspace()
    const conversation = makeConversation(workspace.id, {})
    persistUser(conversation.id, 'user_commands', 'Run commands', 1)
    const client = new FakeCodexClient()
    const emitted: ChatStreamEvent[] = []
    const ids = { threadId: 'thread_1', turnId: 'turn_commands' }
    const command = (id: string, extra?: Record<string, unknown>) => ({
      method: extra ? 'item/completed' : 'item/started',
      params: { ...ids, item: { id, type: 'commandExecution', command: id, ...extra } },
    })
    const delta = (itemId: string, delta: unknown) =>
      client.emit({ method: 'item/commandExecution/outputDelta', params: { ...ids, itemId, delta } })
    client.queueTurn({ turnId: ids.turnId, notifications: [command('one'), command('two')] })
    const running = runCodexSubscriptionChat(
      runArgs(conversation.id, workspace.id, conversation.cwd, client, (event) => emitted.push(event))
    )
    const states = () => emitted.filter((event) => event.kind === 'tool-state')
    await vi.waitFor(() => expect(states()).toHaveLength(2))
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    try {
      delta('one', 'first')
      delta('two', 'second')
      const first = states().slice(2)
      // The timed update also crosses the runner's normal persistence interval.
      vi.advanceTimersByTime(300)
      const chunks = Array.from({ length: 1000 }, (_, i) => String(i).padEnd(119, 'x') + '\n')
      for (const chunk of chunks) {
        delta('one', chunk)
        delta('two', '.')
      }
      const beforeTick = states().length
      vi.advanceTimersByTime(39)
      delta('one', 'tail')
      vi.advanceTimersByTime(1)
      const tick = states().slice(4)
      const persisted = assistantMessages(conversation.id)[0].parts[0]
      delta('two', 'before text')
      client.emit({ method: 'item/agentMessage/delta', params: { ...ids, itemId: 'text', delta: 'next' } })
      delta('one', 'end')
      client.emit(command('one', { status: 'completed', exitCode: 0 }))
      delta('one', 'late')
      delta('two', { invalid: true })
      delta('two', 'more')
      client.emit(command('two', { status: 'completed', aggregatedOutput: 'authoritative' }))
      client.emit(completedNotification(ids.threadId, ids.turnId))
      await running
      vi.advanceTimersByTime(100)
      expect(first.map((event) => event.state)).toEqual([
        { status: 'running', output: 'first' },
        { status: 'running', output: 'second' },
      ])
      expect(beforeTick).toBe(4)
      const one = 'first' + chunks.join('') + 'tail'
      const two = 'second' + '.'.repeat(1000)
      expect(tick.map((event) => [event.toolCallId, event.state])).toEqual([
        ['one', { status: 'running', output: clipPersistedToolOutput(one) }],
        ['two', { status: 'running', output: two }],
      ])
      expect(persisted).toMatchObject({ type: 'tool', toolCallId: 'one', state: tick[0].state })
      const completed = [
        { status: 'completed', output: clipPersistedToolOutput(one + 'end\n\n(exit code 0)') },
        { status: 'completed', output: 'authoritative' },
      ]
      const boundary = emitted.indexOf(tick[1]) + 1
      expect(emitted.slice(boundary).map((event) => (event.kind === 'tool-state' ? event.state : event.kind))).toEqual([
        { status: 'running', output: two + 'before text' },
        'text-start',
        'text-delta',
        { status: 'running', output: clipPersistedToolOutput(one + 'end') },
        completed[0],
        { status: 'running', output: two + 'before textmore' },
        completed[1],
        'finish',
      ])
      const parts = assistantMessages(conversation.id)[0].parts
      expect(parts.filter((part) => part.type === 'tool').map((part) => part.state)).toEqual(completed)
    } finally {
      vi.useRealTimers()
    }
  })

  it.each(['abort', 'exit'])('drains a pending command before %s without a late running state', async (stop) => {
    const workspace = makeWorkspace()
    const conversation = makeConversation(workspace.id, {})
    persistUser(conversation.id, 'user_stop', 'Run a command', 1)
    const client = new FakeCodexClient()
    const controller = new AbortController()
    const emitted: ChatStreamEvent[] = []
    const ids = { threadId: 'thread_1', turnId: 'turn_stop' }
    const item = { id: 'cmd', type: 'commandExecution', command: 'cmd' }
    const exit = Promise.withResolvers<never>()
    client.waitForExit = () => exit.promise
    client.queueTurn({ turnId: ids.turnId, notifications: [{ method: 'item/started', params: { ...ids, item } }] })
    const args = runArgs(conversation.id, workspace.id, conversation.cwd, client, (event) => emitted.push(event))
    const running = runCodexSubscriptionChat({ ...args, signal: controller.signal })
    await vi.waitFor(() => expect(emitted.at(-1)?.kind).toBe('tool-state'))
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const binary = 'A'.repeat(300)
      for (const delta of ['first ', binary, ' last']) {
        client.emit({ method: 'item/commandExecution/outputDelta', params: { ...ids, itemId: item.id, delta } })
      }
      if (stop === 'abort') {
        controller.abort()
        client.emit({ method: 'item/commandExecution/outputDelta', params: { ...ids, itemId: item.id, delta: 'late' } })
        vi.advanceTimersByTime(50)
        client.emit(completedNotification(ids.threadId, ids.turnId, 'interrupted'))
      } else {
        exit.reject(new Error('Transport lost'))
      }
      await running
      vi.advanceTimersByTime(100)
      const last = { status: 'running', output: 'first ' + binary + ' last' }
      expect(emitted.slice(-2)).toMatchObject([
        { kind: 'tool-state', state: last },
        { kind: stop === 'abort' ? 'aborted' : 'error' },
      ])
      expect(assistantMessages(conversation.id)[0].parts).toMatchObject([
        {
          type: 'tool',
          state:
            stop === 'abort'
              ? { status: 'error', error: 'Aborted' }
              : { status: 'running', output: 'first [binary content omitted] last' },
        },
      ])
    } finally {
      vi.useRealTimers()
    }
  })

  it('closes a command left running in the background when the turn ends, keeping finished ones as they are', async () => {
    const workspace = makeWorkspace()
    const conversation = makeConversation(workspace.id, {})
    persistUser(conversation.id, 'user_background', 'Open the calculator', 1)
    const client = new FakeCodexClient()
    const command = (id: string, extra: Record<string, unknown> = {}) => ({
      id,
      type: 'commandExecution',
      command: '/bin/bash -lc ' + id,
      cwd: conversation.cwd,
      status: 'inProgress',
      ...extra,
    })
    const event = (method: string, item: Record<string, unknown>) => ({
      method,
      params: { threadId: 'thread_1', turnId: 'turn_background', item },
    })
    client.queueTurn({
      turnId: 'turn_background',
      notifications: [
        // A GUI app: exec_command yields after a second and Codex keeps the process; its end never arrives.
        event('item/started', command('galculator')),
        {
          method: 'item/commandExecution/outputDelta',
          params: { threadId: 'thread_1', turnId: 'turn_background', itemId: 'galculator', delta: 'window ' },
        },
        event('item/started', command('quiet_gui')),
        event('item/started', command('pwd')),
        event('item/completed', command('pwd', { status: 'completed', aggregatedOutput: '/home/bot', exitCode: 0 })),
        {
          method: 'item/commandExecution/outputDelta',
          params: { threadId: 'thread_1', turnId: 'turn_background', itemId: 'galculator', delta: 'opened' },
        },
        completedNotification('thread_1', 'turn_background'),
      ],
    })
    await runCodexSubscriptionChat(runArgs(conversation.id, workspace.id, conversation.cwd, client))
    const message = assistantMessages(conversation.id)[0]
    expect(message?.finishReason).toBe('stop')
    const state = (id: string) => {
      const part = message?.parts.find((entry) => entry.type === 'tool' && entry.id === id)
      if (part?.type !== 'tool') throw new Error('Missing tool part ' + id)
      return part.state
    }
    // The model got its answer and moved on; the card must not spin forever.
    expect(state('galculator')).toEqual({
      status: 'completed',
      output: expect.stringMatching(/^window opened\n\n\(Still running in the background when the turn ended/),
    })
    expect(state('quiet_gui')).toEqual({
      status: 'completed',
      output: expect.stringMatching(/^\(no output yet\)\n\n\(Still running in the background/),
    })
    expect(state('pwd')).toEqual({ status: 'completed', output: '/home/bot\n\n(exit code 0)' })
  })

  it('shows the image a native view_image looked at, instead of only its path', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'codex-view-image-'))
    try {
      const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 73, 72, 68, 82])
      const imageFile = path.join(dir, 'crop.png')
      const textFile = path.join(dir, 'fake.png')
      writeFileSync(imageFile, png)
      writeFileSync(textFile, 'plain text')
      const workspace = makeWorkspace()
      const conversation = makeConversation(workspace.id, {})
      persistUser(conversation.id, 'user_view_image', 'Show me the crop', 1)
      const client = new FakeCodexClient()
      const viewed = { id: 'view_real', type: 'imageView', path: imageFile }
      const notImage = { id: 'view_fake', type: 'imageView', path: textFile }
      client.queueTurn({
        turnId: 'turn_view_image',
        notifications: [
          { method: 'item/started', params: { threadId: 'thread_1', turnId: 'turn_view_image', item: viewed } },
          { method: 'item/completed', params: { threadId: 'thread_1', turnId: 'turn_view_image', item: viewed } },
          { method: 'item/started', params: { threadId: 'thread_1', turnId: 'turn_view_image', item: notImage } },
          { method: 'item/completed', params: { threadId: 'thread_1', turnId: 'turn_view_image', item: notImage } },
          completedNotification('thread_1', 'turn_view_image'),
        ],
      })
      await runCodexSubscriptionChat(runArgs(conversation.id, workspace.id, conversation.cwd, client))
      const parts = assistantMessages(conversation.id)[0]?.parts ?? []
      const part = parts.find((entry) => entry.type === 'tool' && entry.id === 'view_real')
      expect(part).toMatchObject({ type: 'tool', toolName: 'view_image', state: { status: 'completed' } })
      if (part?.type !== 'tool' || part.state.status !== 'completed') throw new Error('Missing view_image part')
      expect(toolOutputImages(part.state.output)).toEqual([
        expect.objectContaining({ mediaType: 'image/png', name: 'crop.png' }),
      ])
      expect(JSON.stringify(part)).not.toContain(png.toString('base64'))
      const fake = parts.find((entry) => entry.type === 'tool' && entry.id === 'view_fake')
      if (fake?.type !== 'tool' || fake.state.status !== 'completed') throw new Error('Missing view_image part')
      expect(toolOutputImages(fake.state.output)).toHaveLength(0)
      expect(toolOutputText(fake.state.output)).toContain(textFile)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('keeps personal memory readers in standalone Plan when general app tools are off', async () => {
    setAppFlag('chat.appTools', false)
    insertConversation({
      id: 'personal-plan',
      scope: 'standalone',
      workspaceId: null,
      branch: null,
      mode: null,
      experience: 'standard',
      cwd: '/synthetic/personal-plan',
      name: 'Chat',
      status: 'idle',
      createdAt: 1,
      archived: 0,
      pinnedAt: null,
      lastActivityAt: 1,
      isMulti: 0,
    })
    persistUser('personal-plan', 'personal-plan-user', 'Plan a reading list', 1)
    const client = new FakeCodexClient()
    client.queueTurn({
      turnId: 'personal-plan-turn',
      notifications: [completedNotification('thread_1', 'personal-plan-turn')],
    })
    const args = runArgs('personal-plan', null, '/synthetic/personal-plan', client)
    args.mode = 'plan'
    await runCodexSubscriptionChat(args)
    const names = enabledTools(client.startTurnCalls[0])
    expect(names.filter((name) => name.startsWith('memory_')).sort()).toEqual([
      'memory_list',
      'memory_read',
      'memory_search',
    ])
    expect(names).not.toContain('browser_navigate')
    expect(names).not.toContain('terminal_read')
  })

  it.each(['', '\n\n# Memory\n## About your owner\nPrefer short replies.\n## Pinned memories\nUse signed releases.'])(
    'runs standalone Ask with general native instructions and memory context %j',
    async (memoryCore) => {
      setAppFlag('chat.appTools', false)
      const context = vi.spyOn(projectContext, 'buildProjectContext').mockResolvedValue(memoryCore)
      const cwd = mkdtempSync(path.join(os.tmpdir(), 'codex-standalone-'))
      try {
        writeFileSync(path.join(cwd, 'AGENTS.md'), 'PRIVATE FILE MUST NOT BECOME INSTRUCTIONS')
        insertConversation({
          id: 'standalone',
          scope: 'standalone',
          workspaceId: null,
          branch: null,
          mode: null,
          experience: 'standard',
          cwd,
          name: 'Chat',
          status: 'idle',
          createdAt: 1,
          archived: 0,
          pinnedAt: null,
          lastActivityAt: 1,
          isMulti: 0,
        })
        persistUser('standalone', 'standalone-user', 'Help me think', 1)
        const client = new FakeCodexClient()
        client.queueTurn({
          turnId: 'standalone-turn',
          notifications: [completedNotification('thread_1', 'standalone-turn')],
        })
        await runCodexSubscriptionChat(runArgs('standalone', null, cwd, client))
        const request = client.startThreadCalls[0] as {
          baseInstructions?: string
          developerInstructions: string
          personality?: string
          config: Record<string, unknown>
          environments: unknown[]
          dynamicTools: Array<{ name: string; tools?: Array<{ name: string }> }>
        }
        const memoryNames = enabledTools(client.startTurnCalls[0]).filter((name) => name.startsWith('memory_'))
        expect(memoryNames.sort()).toEqual(['memory_list', 'memory_read', 'memory_search'])
        const guidance = turnGuidance(client.startTurnCalls[0])
        expect(guidance).toContain('# Personal chat memory')
        expect(guidance).toContain('memory_read')
        expect(guidance).not.toContain('memory_upsert')
        expect(request.developerInstructions.endsWith(memoryCore)).toBe(true)
        const base = memoryCore
          ? request.developerInstructions.slice(0, -memoryCore.length)
          : request.developerInstructions
        expect(createHash('sha256').update(base.replaceAll(cwd, '<cwd>')).digest('hex')).toBe(
          'c950f3f14d849b1ab0874b52a19839cd4e7dad4b1e383b5cd06fc4d5196e64f8'
        )
        expect(request.baseInstructions).toBeUndefined()
        expect(request.personality).toBe('friendly')
        expect(request.developerInstructions).toContain('general assistant')
        expect(request.developerInstructions).toContain('# Conversation style')
        expect(request.developerInstructions).toContain('# Style for requested work')
        expect(guidance).toContain('when start_conversations is exposed')
        expect(request.developerInstructions).not.toContain('PRIVATE FILE MUST NOT BECOME INSTRUCTIONS')
        expect(request.developerInstructions).not.toContain('# Durable project memory')
        expect(guidance).toContain('app tools are disabled')
        expect(request.config.project_doc_max_bytes).toBe(0)
        expect(client.startTurnCalls[0]).toMatchObject({ environments: [] })
        expect(request.config['skills.include_instructions']).toBe(false)
        expect(request.environments).toEqual([])
      } finally {
        context.mockRestore()
        rmSync(cwd, { recursive: true, force: true })
      }
    }
  )

  it('stops before dispatch when the full input exceeds the Codex transport limit', async () => {
    const workspace = makeWorkspace()
    const conversation = makeConversation(workspace.id, {})
    persistUser(conversation.id, 'prior', 'a'.repeat(1_048_577), 1)
    persistUser(conversation.id, 'current', 'Continue', 2)
    const client = new FakeCodexClient()
    const emitted: ChatStreamEvent[] = []
    await runCodexSubscriptionChat(
      runArgs(conversation.id, workspace.id, conversation.cwd, client, (e) => emitted.push(e))
    )
    expect(client.startTurnCalls).toHaveLength(0)
    expect(emitted).toContainEqual(
      expect.objectContaining({
        kind: 'error',
        message: expect.stringContaining('transport limit'),
      })
    )
  })

  it('preserves full transferred history and tool output in the native request', async () => {
    const workspace = makeWorkspace()
    const conversation = makeConversation(workspace.id, {})
    const historyText = 'a'.repeat(450_000) + 'MIDDLE_HISTORY_SENTINEL' + 'z'.repeat(450_000)
    const toolOutput =
      'tool output: '.repeat(1_500) + 'MIDDLE_TOOL_SENTINEL' + 'more output: '.repeat(1_500) + 'END_TOOL'
    upsertChatMessage({
      id: 'prior',
      conversationId: conversation.id,
      role: 'assistant',
      createdAt: 1,
      parts: [
        { type: 'text', id: 'prior-text', text: historyText },
        {
          type: 'tool',
          id: 'prior-tool',
          toolCallId: 'prior-call',
          toolName: 'read',
          input: {},
          state: { status: 'completed', output: toolOutput },
        },
      ],
    })
    upsertChatMessage({
      id: 'current',
      conversationId: conversation.id,
      role: 'user',
      createdAt: 2,
      parts: [{ type: 'text', id: 'current-text', text: 'Continue' }],
    })
    const client = new FakeCodexClient()
    client.queueTurn({ turnId: 'full-seed', notifications: [completedNotification('thread_1', 'full-seed')] })
    await runCodexSubscriptionChat(runArgs(conversation.id, workspace.id, conversation.cwd, client))
    const prompt = (client.startTurnCalls[0] as { input: Array<{ text?: string }> }).input
      .map((p) => p.text ?? '')
      .join('')
    expect(prompt.length).toBeGreaterThan(800_000)
    expect(prompt.includes(historyText)).toBe(true)
    expect(prompt.includes(toolOutput)).toBe(true)
  })

  it('propagates deferLoading by effective origin and preserves bridge > app > MCP precedence and dispatch', async () => {
    const makeTool = (source: string) =>
      tool({
        description: `${source} description`,
        inputSchema: z.object({}),
        execute: async () => source,
      })
    // The typed MCP wrappers and the app tools carry the deferral; discovery and dispatch stay loaded.
    const deferred = (source: string) => Object.assign(makeTool(source), { metadata: DEFERRED_LOADING_METADATA })
    const mcpTools: ToolSet = {
      shared: deferred('mcp-shared'),
      app_collision: deferred('mcp-collision'),
      mcp_call: makeTool('mcp-call'),
      mcp_only: deferred('mcp-only'),
      mcp_search: makeTool('mcp-search'),
    }
    const appTools: ToolSet = {
      shared: deferred('app-shared'),
      app_collision: deferred('app-collision'),
      notes_append_page: deferred('drawer-notes-append'),
      drawer_only: deferred('drawer-only'),
    }
    const bridgeTools: ToolSet = {
      shared: makeTool('bridge-shared'),
      read: makeTool('bridge-read'),
    }

    const merged = mergeDynamicToolSets(mcpTools, appTools, bridgeTools)
    const runtimes = await toolSetRuntimes(merged.tools, merged.deferredToolNames)
    const byName = new Map(runtimes.map((runtime) => [runtime.spec.name, runtime]))

    expect(runtimes.map((runtime) => runtime.spec.name)).toEqual([
      'app_collision',
      'drawer_only',
      'mcp_call',
      'mcp_only',
      'mcp_search',
      'notes_append_page',
      'read',
      'shared',
    ])
    expect(byName.get('app_collision')?.spec.deferLoading).toBe(true)
    expect(byName.get('notes_append_page')?.spec.deferLoading).toBe(true)
    expect(byName.get('drawer_only')?.spec.deferLoading).toBe(true)
    expect(byName.get('mcp_call')?.spec.deferLoading).toBeUndefined()
    expect(byName.get('mcp_only')?.spec.deferLoading).toBe(true)
    expect(byName.get('mcp_search')?.spec.deferLoading).toBeUndefined()
    expect(byName.get('read')?.spec.deferLoading).toBeUndefined()
    expect(byName.get('shared')?.spec.deferLoading).toBeUndefined()
    expect(dynamicToolRegistrations(runtimes.map((runtime) => runtime.spec))).toMatchObject([
      { type: 'function', name: 'mcp_call' },
      { type: 'function', name: 'mcp_search' },
      { type: 'function', name: 'read' },
      { type: 'function', name: 'shared' },
      {
        type: 'namespace',
        name: 'maestrly_deferred',
        description: 'Maestrly MCP and app tools discovered on demand.',
        tools: [
          { name: 'app_collision', deferLoading: true },
          { name: 'drawer_only', deferLoading: true },
          { name: 'mcp_only', deferLoading: true },
          { name: 'notes_append_page', deferLoading: true },
        ],
      },
    ])

    const signal = new AbortController().signal
    const update = () => {}
    await expect(byName.get('app_collision')?.execute({}, 'app-call', signal, update)).resolves.toBe('app-collision')
    await expect(byName.get('notes_append_page')?.execute({}, 'notes-call', signal, update)).resolves.toBe(
      'drawer-notes-append'
    )
    await expect(byName.get('mcp_only')?.execute({}, 'mcp-call', signal, update)).resolves.toBe('mcp-only')
    await expect(byName.get('shared')?.execute({}, 'bridge-call', signal, update)).resolves.toBe('bridge-shared')
  })

  it('produces a deterministic aggregate profile without exposing names or schemas', () => {
    const specs = [
      {
        type: 'function' as const,
        name: 'deferred-secret-name',
        description: 'Deferred description',
        inputSchema: { type: 'object', properties: { secretField: { type: 'string' } } },
        deferLoading: true,
      },
      {
        type: 'function' as const,
        name: 'eager-secret-name',
        description: 'Eager',
        inputSchema: { type: 'object', properties: {} },
      },
    ]

    const profile = profileDynamicTools(specs)
    expect(profileDynamicTools([...specs].reverse())).toEqual(profile)
    expect(profile).toMatchObject({ total: 2, eager: 1, deferred: 1 })
    expect(profile.serializedBytes).toBe(Buffer.byteLength(JSON.stringify(dynamicToolRegistrations(specs)), 'utf8'))
    expect(profile.schemaBytes).toBeGreaterThan(0)
    expect(profile.descriptionBytes).toBeGreaterThan(profile.largestDescriptionBytes)
    expect(JSON.stringify(profile)).not.toMatch(/deferred-secret|eager-secret|secretField|Deferred|Eager/)
  })

  it('keeps agent descriptions only in the abbreviated developer instructions catalog', () => {
    const description = `begin-${'x'.repeat(SUBAGENT_CATALOG_DESCRIPTION_MAX_CHARS * 2)}-end`
    const instructions = maestrlyDeveloperInstructions(
      'agent',
      [],
      [
        {
          name: 'bounded-agent',
          description,
          prompt: 'Do work.',
          source: 'test',
        },
      ]
    )
    const renderedDescription =
      instructions.match(/- bounded-agent \[specialist, read-only, inherited profile\]: (.+)/)?.[1] ?? ''

    expect(renderedDescription.length).toBe(SUBAGENT_CATALOG_DESCRIPTION_MAX_CHARS)
    expect(renderedDescription).toContain('begin-')
    expect(renderedDescription).not.toContain('-end')
  })

  it('preserves deferLoading in the thread/start payload for Codex subagents', async () => {
    const client = new FakeCodexClient()
    client.queueTurn({
      turnId: 'turn_child_deferred',
      notifications: [
        {
          method: 'turn/started',
          params: { threadId: 'thread_1', turn: { id: 'turn_child_deferred', status: 'inProgress' } },
        },
        completedNotification('thread_1', 'turn_child_deferred'),
      ],
    })

    await runCodexSubagent({
      client: client as unknown as CodexAppServerClient,
      cwd: '/workspace',
      profile: {
        version: 1,
        agentName: 'explore',
        effective: {
          providerId: 'builtin_codex_subscription',
          modelId: 'gpt-5.6-mini',
          configuredEffort: 'high',
          sentEffort: 'high',
          source: 'conversation-agent',
          candidateIndex: 0,
        },
        attempts: [],
      },
      definition: {
        name: 'explore',
        description: 'Explore',
        prompt: 'Inspect read-only.',
        source: 'test',
      },
      signal: new AbortController().signal,
      agentName: 'explore',
      task: 'Inspect the flow.',
      readOnly: true,
      serviceTier: 'default',
      approvalPolicy: 'untrusted',
      sandboxPolicy: { type: 'readOnly', networkAccess: false },
      dynamicTools: [
        {
          type: 'function',
          name: 'drawer_lookup',
          description: 'Deferred drawer lookup.',
          inputSchema: { type: 'object', properties: {} },
          deferLoading: true,
        },
        {
          type: 'function',
          name: 'read',
          description: 'Eager reader.',
          inputSchema: { type: 'object', properties: {} },
        },
      ],
      registerThread: () => true,
      removeThread: () => {},
    })

    expect(client.startThreadCalls[0]).toMatchObject({
      ephemeral: true,
      config: { 'features.image_generation': false },
      dynamicTools: [
        expect.objectContaining({ name: 'read' }),
        expect.objectContaining({
          type: 'namespace',
          name: 'maestrly_deferred',
          tools: [expect.objectContaining({ name: 'drawer_lookup', deferLoading: true })],
        }),
      ],
    })
    const childSpecs = (
      client.startThreadCalls[0] as {
        dynamicTools: Array<{ name: string; deferLoading?: boolean }>
      }
    ).dynamicTools
    expect(childSpecs.find((spec) => spec.name === 'read')?.deferLoading).toBeUndefined()
    const childConfig = (client.startThreadCalls[0] as { config: Record<string, unknown> }).config
    expect(childConfig).not.toHaveProperty('model_auto_compact_token_limit')
    expect(childConfig).not.toHaveProperty('model_auto_compact_token_limit_scope')
    expect(childConfig).not.toHaveProperty('model_context_window')
  })

  it('resumes the native thread of a Maestro subagent without opening a new thread', async () => {
    const client = new FakeCodexClient()
    client.queueTurn({
      turnId: 'turn_resumed',
      notifications: [completedNotification('thread_prev', 'turn_resumed')],
    })
    const onThreadStarted = vi.fn()
    const result = await runCodexSubagent({
      ...directSubagentArgs(client, new AbortController().signal),
      task: 'Apply the findings.',
      persistRuntime: true,
      resume: { threadId: 'thread_prev', fallbackTask: 'FALLBACK' },
      onThreadStarted,
    })
    expect(client.resumeThreadCalls).toEqual([expect.objectContaining({ threadId: 'thread_prev', cwd: '/workspace' })])
    expect(client.startThreadCalls).toEqual([])
    expect(client.startTurnCalls[0]).toMatchObject({
      threadId: 'thread_prev',
      input: [expect.objectContaining({ text: 'Apply the findings.' })],
    })
    expect(onThreadStarted).toHaveBeenCalledWith({ threadId: 'thread_prev', resumed: true })
    expect(result).toMatchObject({ resumed: true })
    expect(result.resumeReason).toBeUndefined()
  })

  it('recreates with the fallback task when the provider rejects resume and exposes the reason', async () => {
    const client = new FakeCodexClient()
    client.resumeError = new Error('thread not found')
    client.queueTurn({
      turnId: 'turn_fresh',
      notifications: [completedNotification('thread_1', 'turn_fresh')],
    })
    const onThreadStarted = vi.fn()
    const result = await runCodexSubagent({
      ...directSubagentArgs(client, new AbortController().signal),
      task: 'Apply the findings.',
      persistRuntime: true,
      resume: { threadId: 'thread_prev', fallbackTask: 'FALLBACK with previous report' },
      onThreadStarted,
    })
    expect(client.resumeThreadCalls).toHaveLength(1)
    expect(client.startThreadCalls[0]).toMatchObject({ ephemeral: false })
    expect(client.startTurnCalls[0]).toMatchObject({
      threadId: 'thread_1',
      input: [expect.objectContaining({ text: 'FALLBACK with previous report' })],
    })
    expect(onThreadStarted).toHaveBeenCalledWith({ threadId: 'thread_1', resumed: false })
    expect(result).toMatchObject({ resumed: false, resumeReason: 'resume-rejected' })
  })

  it('keeps threads ephemeral by default and does not report resume unless requested', async () => {
    const client = new FakeCodexClient()
    client.queueTurn({ turnId: 'turn_plain', notifications: [completedNotification('thread_1', 'turn_plain')] })
    const onThreadStarted = vi.fn()
    const result = await runCodexSubagent({
      ...directSubagentArgs(client, new AbortController().signal),
      onThreadStarted,
    })
    expect(client.startThreadCalls[0]).toMatchObject({ ephemeral: true })
    expect(client.resumeThreadCalls).toEqual([])
    expect(onThreadStarted).toHaveBeenCalledWith({ threadId: 'thread_1', resumed: false })
    expect(result.resumed).toBeUndefined()
  })

  it('preserves generate_image in the Codex worker only with host capability and without native imagegen', async () => {
    const client = new FakeCodexClient()
    client.queueTurn({
      turnId: 'turn_child_image',
      notifications: [completedNotification('thread_1', 'turn_child_image')],
    })
    const args = directSubagentArgs(client, new AbortController().signal)
    args.readOnly = false
    args.definition = {
      ...args.definition,
      tools: ['bash', 'generate_image'],
    }
    args.dynamicTools = [
      {
        type: 'function',
        name: 'generate_image',
        description: 'Generate an image.',
        inputSchema: { type: 'object', properties: {} },
      },
    ]

    await runCodexSubagent(args)

    const child = client.startThreadCalls[0] as {
      dynamicTools: Array<{ name: string }>
      config: Record<string, unknown>
    }
    expect(child.dynamicTools).toEqual([expect.objectContaining({ name: 'generate_image' })])
    expect(child.config['features.image_generation']).toBe(false)
  })

  it('keeps canonical image output separate from the Codex projection without vision', async () => {
    for (const supportsImages of [false, true]) {
      const rawOutput = mcpResultToChatToolOutput({
        content: [{ type: 'image', data: 'aGVsbG8=', mimeType: 'image/png' }],
      })
      if (typeof rawOutput === 'string' || !rawOutput.images?.[0]) throw new Error('expected image output')
      const canonicalOutput = {
        ...rawOutput,
        images: rawOutput.images.map((image) => ({ ...image, description: 'A small screenshot.' })),
      }
      const runtimes = await toolSetRuntimes({
        screenshot: tool({
          description: 'Capture a screenshot.',
          inputSchema: z.object({}),
          execute: async () => canonicalOutput,
          toModelOutput: ({ output }) => chatToolOutputToAiSdkOutput(output, { dropImages: !supportsImages }),
        }),
      })

      const result = await runtimes[0]!.execute(
        {},
        `codex-image-${supportsImages}`,
        new AbortController().signal,
        () => {}
      )
      if (typeof result === 'string') throw new Error('expected structured Codex result')
      expect(toolOutputImages(result.toolOutput)).toHaveLength(1)
      expect(result.toolOutput).toMatchObject({ images: [{ description: 'A small screenshot.' }] })
      if (supportsImages) {
        expect(result.contentItems).toEqual(
          expect.arrayContaining([{ type: 'inputImage', imageUrl: 'data:image/png;base64,aGVsbG8=' }])
        )
      } else {
        expect(result.contentItems).toEqual([
          { type: 'inputText', text: expect.stringContaining('A small screenshot.') },
        ])
        expect(JSON.stringify(result.contentItems)).not.toContain('aGVsbG8=')
      }
    }
  })

  it('keeps multimodal failure separate from the Codex projection with success=false', async () => {
    for (const supportsImages of [false, true]) {
      const rawOutput = mcpResultToChatToolOutput({
        content: [{ type: 'image', data: 'aGVsbG8=', mimeType: 'image/png' }],
      })
      if (typeof rawOutput === 'string' || !rawOutput.images?.[0]) throw new Error('expected image output')
      const canonicalOutput = {
        ...rawOutput,
        text: 'Screenshot failed.',
        images: rawOutput.images.map((image) => ({ ...image, description: 'A small screenshot.' })),
        isError: true,
      }
      const runtimes = await toolSetRuntimes({
        screenshot: tool({
          description: 'Capture a screenshot.',
          inputSchema: z.object({}),
          execute: async () => canonicalOutput,
          toModelOutput: ({ output }) => chatToolOutputToAiSdkOutput(output, { dropImages: !supportsImages }),
        }),
      })

      const result = await runtimes[0]!.execute(
        {},
        `codex-error-image-${supportsImages}`,
        new AbortController().signal,
        () => {}
      )
      if (typeof result === 'string') throw new Error('expected structured Codex result')
      expect(result).toMatchObject({
        error: 'Screenshot failed.',
        toolOutput: { isError: true, images: [{ description: 'A small screenshot.' }] },
      })
      expect(result.contentItems).toEqual(
        supportsImages
          ? expect.arrayContaining([{ type: 'inputImage', imageUrl: 'data:image/png;base64,aGVsbG8=' }])
          : [{ type: 'inputText', text: expect.stringContaining('A small screenshot.') }]
      )

      const client = new FakeCodexClient()
      const registration = registerCodexSubagentRequestRoute({
        client: client as unknown as CodexAppServerClient,
        conversationId: 'codex-error-conversation',
        projectId: 'codex-error-project',
        messageId: 'codex-error-message',
        broker: {
          assert: vi.fn(async () => {}),
          assertDecision: vi.fn(async () => 'once' as const),
        } as unknown as RunCodexSubscriptionChatArgs['broker'],
        questionBroker: {
          ask: vi.fn(async () => []),
          reply: vi.fn(),
        } as unknown as RunCodexSubscriptionChatArgs['questionBroker'],
        runtimes,
        signal: new AbortController().signal,
        mode: 'ask',
      })
      registration.addThread(`codex-error-thread-${supportsImages}`)
      try {
        const providerResult = await client.serverRequest({
          id: `codex-error-request-${supportsImages}`,
          method: 'item/tool/call',
          params: {
            threadId: `codex-error-thread-${supportsImages}`,
            itemId: `codex-error-item-${supportsImages}`,
            callId: `codex-error-call-${supportsImages}`,
            tool: 'screenshot',
            arguments: {},
          },
        })
        expect(providerResult).toMatchObject({ success: false })
      } finally {
        registration.remove()
      }
    }
  })

  it.each([
    { source: 'parent' as const, fastMode: true, serviceTier: 'priority' },
    { source: 'parent' as const, fastMode: false, serviceTier: 'default' },
    { source: 'conversation-agent' as const, fastMode: false, serviceTier: 'default' },
  ])(
    'sends snapshot Fast=$fastMode tier=$serviceTier to both child RPCs for $source',
    async ({ source, fastMode, serviceTier }) => {
      const client = new FakeCodexClient()
      client.queueTurn({
        turnId: `turn_child_${serviceTier}_${source}`,
        notifications: [
          {
            method: 'turn/started',
            params: {
              threadId: 'thread_1',
              turn: { id: `turn_child_${serviceTier}_${source}`, status: 'inProgress' },
            },
          },
          completedNotification('thread_1', `turn_child_${serviceTier}_${source}`),
        ],
      })

      await runCodexSubagent({
        ...directSubagentArgs(client, new AbortController().signal),
        profile: {
          ...directSubagentArgs(client, new AbortController().signal).profile,
          effective: {
            ...directSubagentArgs(client, new AbortController().signal).profile.effective!,
            source,
            fastMode,
          },
        },
        serviceTier,
      })

      expect(client.startThreadCalls[0]).toMatchObject({ serviceTier })
      expect(client.startTurnCalls[0]).toMatchObject({ serviceTier })
    }
  )

  it('bounds Codex subagent abort without terminal state and does not declare it stopped', async () => {
    const client = new FakeCodexClient()
    client.queueTurn({ turnId: 'turn_child_timeout', notifications: [] })
    const controller = new AbortController()
    const removed: Array<{ threadId: string; terminal: boolean }> = []
    const running = runCodexSubagent({
      client: client as unknown as CodexAppServerClient,
      cwd: '/workspace',
      profile: {
        version: 1,
        agentName: 'explore',
        effective: {
          providerId: 'builtin_codex_subscription',
          modelId: 'gpt-5.6-mini',
          configuredEffort: 'high',
          sentEffort: 'high',
          source: 'conversation-agent',
          candidateIndex: 0,
        },
        attempts: [],
      },
      definition: {
        name: 'explore',
        description: 'Explore',
        prompt: 'Inspect read-only.',
        source: 'test',
      },
      signal: controller.signal,
      agentName: 'explore',
      task: 'Never confirm terminal state.',
      readOnly: true,
      serviceTier: 'default',
      approvalPolicy: 'untrusted',
      sandboxPolicy: { type: 'readOnly', networkAccess: false },
      dynamicTools: [],
      registerThread: () => true,
      removeThread: (threadId, terminal) => removed.push({ threadId, terminal }),
    })

    await vi.waitFor(() => expect(client.startTurnCalls).toHaveLength(1))
    vi.useFakeTimers()
    try {
      const rejected = expect(running).rejects.toThrow('Timed out waiting for Codex subagent thread_1 to stop')
      controller.abort()
      await vi.advanceTimersByTimeAsync(15_001)
      await rejected
    } finally {
      vi.useRealTimers()
    }
    expect(client.interruptTurnCalls).toContainEqual({
      threadId: 'thread_1',
      turnId: 'turn_child_timeout',
    })
    expect(removed).toEqual([{ threadId: 'thread_1', terminal: false }])
  })

  it('bounds abort while subagent thread/start is still pending', async () => {
    const client = new FakeCodexClient()
    let releaseThreadStart!: () => void
    client.startThreadHook = () =>
      new Promise<void>((resolve) => {
        releaseThreadStart = resolve
      })
    const controller = new AbortController()
    const registerThread = vi.fn(() => true)
    const removeThread = vi.fn()
    const running = runCodexSubagent(directSubagentArgs(client, controller.signal, { registerThread, removeThread }))

    await vi.waitFor(() => expect(client.startThreadCalls).toHaveLength(1))
    vi.useFakeTimers()
    try {
      const rejected = expect(running).rejects.toThrow('Timed out waiting for Codex subagent explore to stop')
      controller.abort()
      await vi.advanceTimersByTimeAsync(15_001)
      await rejected
    } finally {
      vi.useRealTimers()
    }
    expect(registerThread).not.toHaveBeenCalled()
    expect(removeThread).not.toHaveBeenCalled()
    expect(client.startTurnCalls).toEqual([])

    releaseThreadStart()
    await vi.waitFor(() => expect(removeThread).toHaveBeenCalledWith('thread_1', true))
    expect(registerThread).not.toHaveBeenCalled()
    expect(client.startTurnCalls).toEqual([])
  })

  it('bounds abort during pending turn/start and stops a late response in the background', async () => {
    const client = new FakeCodexClient()
    client.queueTurn({
      turnId: 'turn_child_late_start',
      notifications: [
        {
          method: 'turn/started',
          params: { threadId: 'thread_1', turn: { id: 'turn_child_late_start', status: 'inProgress' } },
        },
        completedNotification('thread_1', 'turn_child_late_start', 'interrupted'),
      ],
    })
    let releaseTurnStart!: () => void
    client.startTurnHook = () =>
      new Promise<void>((resolve) => {
        releaseTurnStart = resolve
      })
    const controller = new AbortController()
    const removed: Array<{ threadId: string; terminal: boolean }> = []
    const running = runCodexSubagent(
      directSubagentArgs(client, controller.signal, {
        removeThread: (threadId, terminal) => removed.push({ threadId, terminal }),
      })
    )

    await vi.waitFor(() => expect(client.startTurnCalls).toHaveLength(1))
    vi.useFakeTimers()
    try {
      const rejected = expect(running).rejects.toThrow('Timed out waiting for Codex subagent thread_1 to stop')
      controller.abort()
      await vi.advanceTimersByTimeAsync(15_001)
      await rejected
    } finally {
      vi.useRealTimers()
    }
    expect(removed).toEqual([])

    releaseTurnStart()
    await vi.waitFor(() =>
      expect(client.interruptTurnCalls).toContainEqual({
        threadId: 'thread_1',
        turnId: 'turn_child_late_start',
      })
    )
    await vi.waitFor(() => expect(removed).toEqual([{ threadId: 'thread_1', terminal: true }]))
  })

  it('retains ownership after a local turn/start timeout and stops the late response', async () => {
    const client = new FakeCodexClient()
    client.queueTurn({
      turnId: 'turn_child_request_timeout',
      notifications: [
        {
          method: 'turn/started',
          params: { threadId: 'thread_1', turn: { id: 'turn_child_request_timeout', status: 'inProgress' } },
        },
        completedNotification('thread_1', 'turn_child_request_timeout', 'interrupted'),
      ],
    })
    let releaseTurnStart!: () => void
    client.startTurnHook = () =>
      new Promise<void>((resolve) => {
        releaseTurnStart = resolve
      })
    const removed: Array<{ threadId: string; terminal: boolean }> = []

    vi.useFakeTimers()
    let running!: ReturnType<typeof runCodexSubagent>
    try {
      running = runCodexSubagent(
        directSubagentArgs(client, new AbortController().signal, {
          removeThread: (threadId, terminal) => removed.push({ threadId, terminal }),
        })
      )
      await vi.waitFor(() => expect(client.startTurnCalls).toHaveLength(1))
      await vi.advanceTimersByTimeAsync(30_001)
      await expect(running).resolves.toMatchObject({
        error: 'Codex subagent turn/start timed out after 30000ms',
      })
      expect(removed).toEqual([])
    } finally {
      vi.useRealTimers()
    }

    releaseTurnStart()
    await vi.waitFor(() =>
      expect(client.interruptTurnCalls).toContainEqual({
        threadId: 'thread_1',
        turnId: 'turn_child_request_timeout',
      })
    )
    await vi.waitFor(() => expect(removed).toEqual([{ threadId: 'thread_1', terminal: true }]))
  })

  it('keeps the defensive auto-compaction limit exactly JSON-serializable', () => {
    expect(Number.isSafeInteger(ROOT_THREAD_NATIVE_AUTO_COMPACTION_CONFIG.model_auto_compact_token_limit)).toBe(true)
    expect(JSON.parse(JSON.stringify(ROOT_THREAD_NATIVE_AUTO_COMPACTION_CONFIG))).toEqual({
      model_auto_compact_token_limit: Number.MAX_SAFE_INTEGER,
      model_auto_compact_token_limit_scope: 'body_after_prefix',
    })
  })

  it('sends the requested nominal window in thread/start without changing auto-compaction configuration', async () => {
    const workspace = makeWorkspace()
    const conversation = makeConversation(workspace.id, {})
    persistUser(conversation.id, 'user_requested_window_start', 'Use long context', 1)
    const client = new FakeCodexClient()
    client.queueTurn({
      turnId: 'turn_requested_window_start',
      notifications: [completedNotification('thread_1', 'turn_requested_window_start')],
    })
    const args = runArgs(conversation.id, workspace.id, conversation.cwd, client)
    args.requestedContextWindow = 1_000_000

    await runCodexSubscriptionChat(args)

    const config = (client.startThreadCalls[0] as { config: Record<string, unknown> }).config
    expect(config.model_context_window).toBe(1_000_000)
    expect({
      model_auto_compact_token_limit: config.model_auto_compact_token_limit,
      model_auto_compact_token_limit_scope: config.model_auto_compact_token_limit_scope,
    }).toEqual(ROOT_THREAD_NATIVE_AUTO_COMPACTION_CONFIG)
  })

  it.each([
    { mode: 'agent' as const, permMode: 'full' as const },
    { mode: 'plan' as const, permMode: 'auto' as const },
  ])('never enables Codex-only apps, plugins or tool suggestions ($mode, $permMode)', async ({ mode, permMode }) => {
    const workspace = makeWorkspace()
    const conversation = makeConversation(workspace.id, {})
    persistUser(conversation.id, `user_native_integrations_${mode}`, 'Work', 1)
    const client = new FakeCodexClient()
    client.queueTurn({
      turnId: `turn_native_integrations_${mode}`,
      notifications: [completedNotification('thread_1', `turn_native_integrations_${mode}`)],
    })
    const args = runArgs(conversation.id, workspace.id, conversation.cwd, client)
    args.mode = mode
    args.permMode = permMode

    await runCodexSubscriptionChat(args)

    expect((client.startThreadCalls[0] as { config: Record<string, unknown> }).config).toMatchObject({
      'features.apps': false,
      'features.plugins': false,
      'features.tool_suggest': false,
    })
  })

  it('routes every tool call through Maestrly when a plugin has tool hooks, even in Agent and Full', async () => {
    pluginHooksH.list = [
      {
        pluginKey: 'guard@market',
        pluginName: 'Guard',
        spec: { event: 'PreToolUse', matcher: 'Bash', command: 'true', timeoutSec: 10, source: 'hooks/hooks.json' },
        command: 'true',
        env: {},
      },
    ]
    try {
      const workspace = makeWorkspace()
      const conversation = makeConversation(workspace.id, {})
      persistUser(conversation.id, 'user_hooked', 'Work', 1)
      const client = new FakeCodexClient()
      client.queueTurn({ turnId: 'turn_hooked', notifications: [completedNotification('thread_1', 'turn_hooked')] })
      const args = runArgs(conversation.id, workspace.id, conversation.cwd, client)
      args.mode = 'agent'
      args.permMode = 'full'

      await runCodexSubscriptionChat(args)

      const threadStart = client.startThreadCalls[0] as {
        config: Record<string, unknown>
        dynamicTools: Array<{ name: string }>
        environments?: unknown
      }
      expect(threadStart.environments).toEqual([])
      expect(threadStart.config['features.shell_tool']).toBe(false)
      // Native search would skip the hooks: the gated host web_search, which they see, takes its place.
      expect(threadStart.config.web_search).toBe('disabled')
      expect(enabledTools(client.startTurnCalls[0])).toEqual(
        expect.arrayContaining(['bash', 'read', 'write', 'edit', 'grep', 'glob', 'web_search'])
      )
    } finally {
      pluginHooksH.list = []
    }
  })

  it('omits model_context_window when nominal capacity is unknown', async () => {
    const workspace = makeWorkspace()
    const conversation = makeConversation(workspace.id, {})
    persistUser(conversation.id, 'user_unknown_window_capability', 'Use the available context', 1)
    const client = new FakeCodexClient()
    client.queueTurn({
      turnId: 'turn_unknown_window_capability',
      notifications: [completedNotification('thread_1', 'turn_unknown_window_capability')],
    })
    const args = runArgs(conversation.id, workspace.id, conversation.cwd, client)
    args.requestedContextWindow = null

    await runCodexSubscriptionChat(args)

    const config = (client.startThreadCalls[0] as { config: Record<string, unknown> }).config
    expect(config).not.toHaveProperty('model_context_window')
  })

  it('injects canonical context, disables native project docs and invalidates the thread when conventions change', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'codex-project-context-'))
    const cwd = path.join(root, 'packages', 'app')
    mkdirSync(cwd, { recursive: true })
    try {
      const workspace = makeWorkspace({ path: root })
      const conversation = makeConversation(workspace.id, { cwd })
      writeFileSync(path.join(root, 'AGENTS.md'), 'Root convention.')
      writeFileSync(path.join(cwd, 'CLAUDE.md'), 'Closest fallback v1.')
      persistUser(conversation.id, 'user_project_context_1', 'First turn', 1)
      const client = new FakeCodexClient()
      client.queueTurn({
        turnId: 'turn_project_context_1',
        notifications: [completedNotification('thread_1', 'turn_project_context_1')],
      })

      await runCodexSubscriptionChat(runArgs(conversation.id, workspace.id, cwd, client))

      const firstStart = client.startThreadCalls[0] as {
        config: Record<string, unknown>
        developerInstructions: string
      }
      expect(firstStart.config.project_doc_max_bytes).toBe(0)
      expect(firstStart.developerInstructions).toContain('Source: AGENTS.md\nRoot convention.')
      expect(firstStart.developerInstructions).toContain('Source: packages/app/CLAUDE.md\nClosest fallback v1.')
      const firstBinding = getCodexThreadBinding(conversation.id)
      expect(firstBinding).toMatchObject({
        toolSignature: expect.any(String),
        instructionHash: expect.stringMatching(/^[a-f0-9]{64}$/),
      })

      writeFileSync(path.join(cwd, 'CLAUDE.md'), 'Closest fallback v2.')
      persistUser(conversation.id, 'user_project_context_2', 'Second turn', 3)
      client.queueTurn({
        turnId: 'turn_project_context_2',
        notifications: [completedNotification('thread_2', 'turn_project_context_2')],
      })

      await runCodexSubscriptionChat(runArgs(conversation.id, workspace.id, cwd, client))

      expect(client.resumeThreadCalls).toEqual([])
      expect(client.startThreadCalls).toHaveLength(2)
      expect(client.deleteThreadCalls).toContainEqual({ threadId: 'thread_1' })
      const secondBinding = getCodexThreadBinding(conversation.id)
      expect(secondBinding?.toolSignature).toBe(firstBinding?.toolSignature)
      expect(secondBinding?.instructionHash).not.toBe(firstBinding?.instructionHash)
      expect((client.startThreadCalls[1] as { developerInstructions: string }).developerInstructions).toContain(
        'Closest fallback v2.'
      )
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('starts a thread, converts text/tool/finish notifications and persists binding plus cumulative usage', async () => {
    const workspace = makeWorkspace()
    const conversation = makeConversation(workspace.id, {})
    persistUser(conversation.id, 'user_1', 'Show the current directory', 1)
    const client = new FakeCodexClient()
    const emitted: ChatStreamEvent[] = []
    const total = breakdown(120, 20, 30, 7)
    const last = breakdown(40, 10, 12, 3)
    client.queueTurn({
      turnId: 'turn_1',
      notifications: [
        {
          method: 'item/agentMessage/delta',
          params: { threadId: 'thread_1', turnId: 'turn_1', itemId: 'answer_1', delta: 'Result: ' },
        },
        {
          method: 'item/agentMessage/delta',
          params: { threadId: 'thread_1', turnId: 'turn_1', itemId: 'answer_1', delta: 'ready.' },
        },
        {
          method: 'item/started',
          params: {
            threadId: 'thread_1',
            turnId: 'turn_1',
            item: {
              id: 'command_1',
              type: 'commandExecution',
              command: 'pwd',
              cwd: conversation.cwd,
              status: 'inProgress',
            },
          },
        },
        {
          method: 'item/commandExecution/outputDelta',
          params: { threadId: 'thread_1', turnId: 'turn_1', itemId: 'command_1', delta: 'partial stream' },
        },
        {
          method: 'item/completed',
          params: {
            threadId: 'thread_1',
            turnId: 'turn_1',
            item: {
              id: 'command_1',
              type: 'commandExecution',
              command: 'pwd',
              cwd: conversation.cwd,
              status: 'completed',
              aggregatedOutput: 'final result',
              exitCode: 0,
            },
          },
        },
        usageNotification('thread_1', 'turn_1', { total, last }),
        completedNotification('thread_1', 'turn_1'),
      ],
    })

    const args = runArgs(conversation.id, workspace.id, conversation.cwd, client, (event) => emitted.push(event))
    args.onModelContextWindow = vi.fn()
    const result = await runCodexSubscriptionChat(args)

    expect(result).toEqual({ planSubmitted: false, threadId: 'thread_1' })
    expect(args.onModelContextWindow).toHaveBeenCalledWith(200_000, null)
    expect(client.resumeThreadCalls).toEqual([])
    expect(client.startThreadCalls).toHaveLength(1)
    expect(client.startThreadCalls[0]).toMatchObject({
      model: 'gpt-5.6-sol',
      serviceTier: 'priority',
      cwd: conversation.cwd,
      sandbox: 'read-only',
      approvalPolicy: 'untrusted',
      config: {
        'features.default_mode_request_user_input': true,
        model_auto_compact_token_limit: Number.MAX_SAFE_INTEGER,
        model_auto_compact_token_limit_scope: 'body_after_prefix',
        'features.multi_agent': false,
        'features.multi_agent_v2': false,
        'features.apps': false,
        'features.plugins': false,
        'features.tool_suggest': false,
        'features.image_generation': false,
        'features.skill_search': false,
        'features.skill_mcp_dependency_install': false,
        'skills.include_instructions': false,
        'shell_environment_policy.ignore_default_excludes': false,
        web_search: 'disabled',
      },
      environments: [],
      ephemeral: false,
    })
    // Native search is disabled here, so the permission-gated host `web_search` replaces it.
    expect(enabledTools(client.startTurnCalls[0])).toEqual(ASK_TOOL_NAMES)
    expect(
      (
        client.startThreadCalls[0] as {
          dynamicTools: Array<{ deferLoading?: boolean }>
        }
      ).dynamicTools.every((spec) => spec.deferLoading !== true)
    ).toBe(true)
    expect(client.startTurnCalls[0]).toMatchObject({
      threadId: 'thread_1',
      clientUserMessageId: 'user_1',
      model: 'gpt-5.6-sol',
      serviceTier: 'priority',
      approvalPolicy: 'untrusted',
      sandboxPolicy: { type: 'readOnly', networkAccess: false },
      effort: 'xhigh',
      collaborationMode: {
        mode: 'default',
        settings: {
          model: 'gpt-5.6-sol',
          reasoning_effort: 'xhigh',
          developer_instructions: null,
        },
      },
    })
    expect(client.startTurnCalls[0]).toMatchObject({
      input: [{ type: 'text', text: 'Show the current directory' }],
    })

    const [assistant] = assistantMessages(conversation.id)
    expect(assistant.parts).toEqual([
      { type: 'text', id: 'answer_1', text: 'Result: ready.' },
      {
        type: 'tool',
        id: 'command_1',
        toolCallId: 'command_1',
        toolName: 'bash',
        input: { command: 'pwd', cwd: conversation.cwd },
        state: { status: 'completed', output: 'final result\n\n(exit code 0)' },
      },
    ])
    expect(assistant.finishReason).toBe('stop')
    expect(assistant.usage).toEqual({
      usageVersion: 2,
      input: 100,
      cachedInput: 20,
      output: 30,
      contextInput: 40,
      contextOutput: 12,
      modelContextWindow: 200_000,
    })
    expect(emitted).toContainEqual(expect.objectContaining({ kind: 'message-start', messageId: assistant.id }))
    expect(emitted).toContainEqual(
      expect.objectContaining({
        kind: 'finish',
        messageId: assistant.id,
        finishReason: 'stop',
        usage: assistant.usage,
        responseDurationMs: expect.any(Number),
      })
    )
    const declarations = rootSpecs(client.startThreadCalls[0])
    const deferred = declarations.filter((spec) => spec.deferLoading).length
    expect(deferred).toBeGreaterThan(0)
    expect(chatDiagMock).toHaveBeenCalledWith({
      kind: 'codex-subscription-tools-profile',
      mode: 'ask',
      model: 'gpt-5.6-sol',
      tools: expect.objectContaining({ total: declarations.length, eager: declarations.length - deferred, deferred }),
    })
    expect(chatDiagMock).toHaveBeenCalledWith({
      kind: 'codex-subscription-initial-context',
      mode: 'ask',
      model: 'gpt-5.6-sol',
      contextInput: 40,
      tools: expect.objectContaining({ total: declarations.length, eager: declarations.length - deferred, deferred }),
    })
    expect(getCodexThreadBinding(conversation.id)).toEqual({
      conversationId: conversation.id,
      threadId: 'thread_1',
      modelId: 'gpt-5.6-sol',
      toolSignature: expect.any(String),
      instructionHash: expect.stringMatching(/^[a-f0-9]{64}$/),
      harnessProfile: 'openai-default-v1',
      harnessSnapshot: expect.objectContaining({ snapshotVersion: 1, profileId: 'default' }),
      lastMessageId: assistant.id,
      usage: {
        inputTokens: 120,
        cachedInputTokens: 20,
        outputTokens: 30,
        reasoningOutputTokens: 7,
      },
      accountId: null,
      updatedAt: expect.any(Number),
    })
  })

  it.each(['completed', 'failed', 'aborted'] as const)(
    'persists live root occupancy and flushes the trailing sample before %s',
    async (terminal) => {
      const workspace = makeWorkspace()
      const conversation = makeConversation(workspace.id, {})
      persistUser(conversation.id, 'user_live_context', 'Keep working', 1)
      const client = new FakeCodexClient()
      const emitted: ChatStreamEvent[] = []
      const controller = new AbortController()
      client.queueTurn({
        turnId: 'turn_live',
        notifications: [
          usageNotification('thread_1', 'turn_live', { total: breakdown(100, 80, 10), last: breakdown(100, 80, 10) }),
        ],
      })
      const args = runArgs(conversation.id, workspace.id, conversation.cwd, client, (event) => emitted.push(event))
      args.signal = controller.signal
      const running = runCodexSubscriptionChat(args)
      await vi.waitFor(() => expect(assistantMessages(conversation.id)[0]?.contextSnapshot?.usedTokens).toBe(110))
      client.emit({ method: 'thread/started', params: { thread: { id: 'child_live', parentThreadId: 'thread_1' } } })
      client.emit(
        usageNotification('child_live', 'turn_child', {
          total: breakdown(90_000, 0, 100),
          last: breakdown(90_000, 0, 100),
        })
      )
      client.emit(
        usageNotification('thread_1', 'turn_live', { total: breakdown(300, 0, 30), last: breakdown(200, 190, 20) })
      )
      await vi.waitFor(() => expect(assistantMessages(conversation.id)[0]?.contextSnapshot?.usedTokens).toBe(220), {
        timeout: 2_000,
      })
      expect(emitted.some((event) => ['finish', 'error', 'aborted'].includes(event.kind))).toBe(false)
      client.emit(
        usageNotification('thread_1', 'turn_live', { total: breakdown(600, 0, 60), last: breakdown(300, 290, 30) })
      )
      client.emit(completedNotification('child_live', 'turn_child'))
      if (terminal === 'aborted') controller.abort()
      client.emit(completedNotification('thread_1', 'turn_live', terminal === 'aborted' ? 'interrupted' : terminal))
      await running
      const samples = emitted.filter((event) => event.kind === 'context-usage')
      expect(samples.map((event) => event.snapshot.usedTokens)).toEqual([110, 220, 330])
      expect(assistantMessages(conversation.id)[0]?.contextSnapshot).toMatchObject({
        usedTokens: 330,
        model: args.selection,
        modelContextWindow: 200_000,
        quality: 'measured',
      })
      const terminalKind = terminal === 'completed' ? 'finish' : terminal === 'failed' ? 'error' : 'aborted'
      expect(emitted.findIndex((event) => event.kind === terminalKind)).toBeGreaterThan(
        emitted.indexOf(samples.at(-1)!)
      )
      const count = samples.length
      client.emit(
        usageNotification('thread_1', 'turn_live', { total: breakdown(999, 0, 1), last: breakdown(999, 0, 1) })
      )
      expect(emitted.filter((event) => event.kind === 'context-usage')).toHaveLength(count)
    }
  )

  it.each(['failed', 'cancelled'] as const)(
    'keeps the original context when portable compaction is %s',
    async (status) => {
      const workspace = makeWorkspace()
      const conversation = makeConversation(workspace.id, {})
      persistUser(conversation.id, 'user_failed_context', 'Long task', 1)
      const client = new FakeCodexClient()
      client.queueTurn({
        turnId: 'turn_failed_context',
        notifications: [
          usageNotification(
            'thread_1',
            'turn_failed_context',
            { total: breakdown(890, 100, 10), last: breakdown(890, 100, 10) },
            1_000
          ),
          completedNotification('thread_1', 'turn_failed_context', 'interrupted'),
        ],
      })
      const controller = new AbortController()
      const emitted: ChatStreamEvent[] = []
      const args = runArgs(conversation.id, workspace.id, conversation.cwd, client, (event) => emitted.push(event))
      args.signal = controller.signal
      args.contextWindow = 1_000
      args.compactHistory = async () => {
        expect(assistantMessages(conversation.id)[0]?.compactionProgress?.status).toBe('running')
        if (status === 'cancelled') controller.abort()
        throw Object.assign(new Error('summarizer unavailable sk-1234567890abcdefghij'), {
          partialUsage: { input: 7, output: 3, cacheRead: 2, cacheCreate: 1, totalInput: 10 },
        })
      }
      await runCodexSubscriptionChat(args)
      const assistant = assistantMessages(conversation.id)[0]
      expect(assistant.contextSnapshot).toMatchObject({ usedTokens: 900, quality: 'measured' })
      expect(assistant.usage).toMatchObject({ input: 797, output: 13, cachedInput: 102, cacheCreate: 1 })
      expect(assistant.compactionProgress).toMatchObject({ status, beforeTokens: 900 })
      expect(assistant.compactionProgress).not.toHaveProperty('afterTokens')
      if (status === 'failed') {
        expect(assistant.error).toContain('summarizer unavailable')
        expect(assistant.error).not.toContain('sk-1234567890abcdefghij')
        expect(assistant.compactionProgress?.error).toBe(assistant.error)
      }
      expect(emitted.some((event) => event.kind === 'compaction')).toBe(false)
    }
  )

  it.each(['gpt-5.6-sol', 'gpt-6-astra'])('compacts %s portably and continues with cumulative usage', async (modelId) => {
    const workspace = makeWorkspace()
    const conversation = makeConversation(workspace.id, {})
    persistUser(conversation.id, 'user_portable', 'Run a long task', 1)
    const client = new FakeCodexClient()
    const emitted: ChatStreamEvent[] = []
    client.queueTurn({
      turnId: 'turn_portable_1',
      notifications: [
        {
          method: 'item/agentMessage/delta',
          params: {
            threadId: 'thread_1',
            turnId: 'turn_portable_1',
            itemId: 'partial_portable',
            delta: 'Partial output before the summary.',
          },
        },
        usageNotification(
          'thread_1',
          'turn_portable_1',
          { total: breakdown(880, 100, 20), last: breakdown(880, 100, 20) },
          1_000
        ),
        // Repeated snapshots above the threshold must not trigger a second interrupt in the same attempt.
        usageNotification(
          'thread_1',
          'turn_portable_1',
          { total: breakdown(880, 100, 20), last: breakdown(880, 100, 20) },
          1_000
        ),
        completedNotification('thread_1', 'turn_portable_1', 'interrupted'),
      ],
    })
    client.queueTurn({
      turnId: 'turn_portable_2',
      notifications: [
        {
          method: 'item/agentMessage/delta',
          params: {
            threadId: 'thread_2',
            turnId: 'turn_portable_2',
            itemId: 'answer_portable',
            delta: ' Continuation completed.',
          },
        },
        usageNotification(
          'thread_2',
          'turn_portable_2',
          { total: breakdown(50, 10, 10), last: breakdown(200, 10, 10) },
          1_000
        ),
        completedNotification('thread_2', 'turn_portable_2'),
      ],
    })
    const compactHistory = vi.fn<NonNullable<RunCodexSubscriptionChatArgs['compactHistory']>>(async (onProgress) => {
      expect(assistantMessages(conversation.id)[0].compactionProgress).toMatchObject({
        status: 'running',
        beforeTokens: 900,
      })
      onProgress?.({ status: 'running', phase: 'chunk', completed: 1, total: 2, attempt: 1 })
      expect(
        assistantMessages(conversation.id)[0].parts.some(
          (part) => part.type === 'text' && part.text.includes('Partial output before the summary.')
        )
      ).toBe(true)
      return {
        summary: 'Portable summary preserving decisions and task state.',
        usage: { input: 7, output: 3, cacheRead: 2, cacheCreate: 1, totalInput: 10 },
      }
    })
    const args = runArgs(conversation.id, workspace.id, conversation.cwd, client, (event) => emitted.push(event))
    args.selection = { ...args.selection, modelId }
    if (modelId === 'gpt-6-astra') args.runtimeModel = astraRuntimeModel()
    args.contextWindow = 1_000
    args.compactHistory = compactHistory
    args.onThreadReady = vi.fn(() => true)

    await expect(runCodexSubscriptionChat(args)).resolves.toEqual({ planSubmitted: false, threadId: 'thread_2' })

    expect(compactHistory).toHaveBeenCalledOnce()
    expect(client.requestCalls.some((call) => call.method === 'thread/compact/start')).toBe(false)
    expect(client.interruptTurnCalls).toEqual([{ threadId: 'thread_1', turnId: 'turn_portable_1' }])
    expect(client.startThreadCalls).toHaveLength(2)
    expect(client.deleteThreadCalls).toEqual([{ threadId: 'thread_1' }])
    expect(args.onThreadReady).toHaveBeenNthCalledWith(1, 'thread_1', {
      providerId: 'builtin_codex_subscription',
      accountId: null,
    })
    expect(args.onThreadReady).toHaveBeenNthCalledWith(2, 'thread_2', {
      providerId: 'builtin_codex_subscription',
      accountId: null,
    })
    expect(emitted.filter((event) => event.kind === 'message-start')).toHaveLength(1)
    expect(emitted.filter((event) => event.kind === 'aborted' || event.kind === 'error')).toEqual([])
    expect(emitted.filter((event) => event.kind === 'finish')).toHaveLength(1)
    expect(emitted.find((event) => event.kind === 'compaction')).toMatchObject({
      strategy: 'summary',
      text: 'Portable summary preserving decisions and task state.',
    })
    expect(emitted.find((event) => event.kind === 'finish')).toMatchObject({
      usage: {
        input: 827,
        output: 33,
        cachedInput: 112,
        cacheCreate: 1,
        contextInput: 200,
        modelContextWindow: 1_000,
      },
    })
    expect(client.startTurnCalls[1]).toMatchObject({
      threadId: 'thread_2',
      clientUserMessageId: expect.not.stringMatching(/^user_portable$/),
      input: [
        {
          type: 'text',
          text: expect.stringMatching(
            /Previous summary:\nPortable summary preserving decisions and task state\.[\s\S]*Continue the same assistant turn/
          ),
        },
      ],
    })
    const assistant = assistantMessages(conversation.id)[0]
    expect(assistant.parts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: 'text', id: 'partial_portable', text: 'Partial output before the summary.' }),
        expect.objectContaining({
          type: 'compaction',
          strategy: 'summary',
          text: 'Portable summary preserving decisions and task state.',
        }),
        expect.objectContaining({ type: 'text', id: 'answer_portable', text: ' Continuation completed.' }),
      ])
    )
    expect(getCodexThreadBinding(conversation.id)).toMatchObject({
      threadId: 'thread_2',
      lastMessageId: assistant.id,
      usage: { inputTokens: 50, cachedInputTokens: 10, outputTokens: 10 },
    })
    expect(assistant.contextSnapshot).toMatchObject({ usedTokens: 210, quality: 'measured' })
    expect(assistant.compactionProgress).toMatchObject({
      status: 'completed',
      beforeTokens: 900,
      afterTokens: 210,
      afterQuality: 'measured',
    })
    const observations = emitted.filter((event) => event.kind === 'context-usage')
    expect(observations.at(-1)!.snapshot.sequence).toBeGreaterThan(observations[0].snapshot.sequence)
    expect(listCodexThreadCleanup()).toEqual([])
  })

  it('limits portable compaction to twice per turn and retains only the final fresh root', async () => {
    const workspace = makeWorkspace()
    const conversation = makeConversation(workspace.id, {})
    persistUser(conversation.id, 'user_portable_limit', 'Continue through many steps', 1)
    const client = new FakeCodexClient()
    for (const index of [1, 2]) {
      client.queueTurn({
        turnId: `turn_limit_${index}`,
        notifications: [
          usageNotification(
            `thread_${index}`,
            `turn_limit_${index}`,
            { total: breakdown(950, 0, index), last: breakdown(950, 0, index) },
            1_000
          ),
          completedNotification(`thread_${index}`, `turn_limit_${index}`, 'interrupted'),
        ],
      })
    }
    client.queueTurn({
      turnId: 'turn_limit_3',
      notifications: [
        usageNotification(
          'thread_3',
          'turn_limit_3',
          { total: breakdown(980, 0, 3), last: breakdown(980, 0, 3) },
          1_000
        ),
        completedNotification('thread_3', 'turn_limit_3'),
      ],
    })
    const compactHistory = vi
      .fn<() => Promise<{ summary: string }>>()
      .mockResolvedValueOnce({ summary: 'Portable summary 1' })
      .mockResolvedValueOnce({ summary: 'Portable summary 2' })
    const args = runArgs(conversation.id, workspace.id, conversation.cwd, client)
    args.contextWindow = 1_000
    args.compactHistory = compactHistory

    await expect(runCodexSubscriptionChat(args)).resolves.toEqual({ planSubmitted: false, threadId: 'thread_3' })

    expect(compactHistory).toHaveBeenCalledTimes(2)
    expect(client.interruptTurnCalls).toEqual([
      { threadId: 'thread_1', turnId: 'turn_limit_1' },
      { threadId: 'thread_2', turnId: 'turn_limit_2' },
    ])
    expect(client.startThreadCalls).toHaveLength(3)
    expect(client.deleteThreadCalls).toEqual([{ threadId: 'thread_1' }, { threadId: 'thread_2' }])
    expect(getCodexThreadBinding(conversation.id)?.threadId).toBe('thread_3')
    expect(listCodexThreadCleanup()).toEqual([])
  })

  it('keeps the Maestrly sentinel out of the protocol and enables Ultra orchestration per turn', async () => {
    const workspace = makeWorkspace()
    const conversation = makeConversation(workspace.id, {})
    persistUser(conversation.id, 'user_ultra', 'Implement and validate', 1)
    const client = new FakeCodexClient()
    client.queueTurn({
      turnId: 'turn_ultra',
      notifications: [completedNotification('thread_1', 'turn_ultra')],
    })
    const args = runArgs(conversation.id, workspace.id, conversation.cwd, client)
    args.mode = 'agent'
    args.permMode = 'full'
    args.reasoningEffort = 'max'
    args.maestrlyUltra = true

    await runCodexSubscriptionChat(args)

    expect(client.startTurnCalls[0]).toMatchObject({
      effort: 'max',
      collaborationMode: {
        mode: 'default',
        settings: {
          reasoning_effort: 'max',
          developer_instructions: null,
        },
      },
    })
    expect(ultraGuidance(client.startTurnCalls[0])).toMatch(
      /Maestrly Ultra mode is active[\s\S]*actively look for independent slices[\s\S]*multiple independent `task` calls in the same response[\s\S]*run in parallel[\s\S]*Delegation is encouraged, not mandatory/
    )

    const invalid = runArgs(conversation.id, workspace.id, conversation.cwd, new FakeCodexClient())
    invalid.reasoningEffort = MAESTRLY_ULTRA_EFFORT
    await expect(runCodexSubscriptionChat(invalid)).rejects.toThrow(
      'Maestrly Ultra sentinel must be resolved before calling the Codex app-server'
    )
  })

  it('disables native search and omits the host tool when web search is turned off', async () => {
    setAppSetting('chat.webSearch.provider', 'off')
    for (const [mode, permMode] of [
      ['agent', 'full'],
      ['ask', 'ask'],
    ] as const) {
      const workspace = makeWorkspace()
      const conversation = makeConversation(workspace.id, {})
      persistUser(conversation.id, `user_off_${mode}`, 'Search the web', 1)
      const client = new FakeCodexClient()
      client.queueTurn({
        turnId: `turn_off_${mode}`,
        notifications: [completedNotification('thread_1', `turn_off_${mode}`)],
      })
      const args = runArgs(conversation.id, workspace.id, conversation.cwd, client)
      args.mode = mode
      args.permMode = permMode
      await runCodexSubscriptionChat(args)
      const start = client.startThreadCalls[0] as {
        config: Record<string, unknown>
        dynamicTools: Array<{ name: string }>
      }
      expect(start.config.web_search).toBe('disabled')
      expect(enabledTools(client.startTurnCalls[0])).not.toContain('web_search')
    }
  })

  it('keeps delegation optional at xhigh without applying the prescriptive Ultra overlay', async () => {
    const workspace = makeWorkspace()
    const conversation = makeConversation(workspace.id, {})
    persistUser(conversation.id, 'user_xhigh', 'Implement and validate', 1)
    const client = new FakeCodexClient()
    client.queueTurn({
      turnId: 'turn_xhigh',
      notifications: [completedNotification('thread_1', 'turn_xhigh')],
    })
    const args = runArgs(conversation.id, workspace.id, conversation.cwd, client)
    args.mode = 'agent'
    args.permMode = 'full'
    args.reasoningEffort = 'xhigh'
    args.maestrlyUltra = false

    await runCodexSubscriptionChat(args)

    expect(turnGuidance(client.startTurnCalls[0])).toContain('Maestrly subagents are available')
    const start = client.startThreadCalls[0] as {
      config: Record<string, unknown>
      dynamicTools: Array<{ name: string; description: string; deferLoading?: boolean; inputSchema: unknown }>
    }
    // Codex serializes dynamic tools; delegation must come from the parallel-safe host MCP server instead.
    expect(toolNames(start)).not.toContain('task')
    expect(start.config[`mcp_servers.${CODEX_HOST_MCP_SERVER_NAME}`]).toMatchObject({
      url: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+\/mcp\/[0-9a-f]{32}$/),
      bearer_token_env_var: CODEX_HOST_MCP_TOKEN_ENV,
      supports_parallel_tool_calls: true,
      default_tools_approval_mode: 'approve',
      // Otherwise Codex hides every MCP tool behind tool search.
      omit_tools_from: ['deferred'],
    })
    expect(start.config[`shell_environment_policy.set.${CODEX_HOST_MCP_TOKEN_ENV}`]).toBe('')
    const task = (await hostMcpTools(start)).find((spec) => spec.name === 'task')
    expect(Buffer.byteLength(task?.description ?? '', 'utf8')).toBeLessThanOrEqual(TASK_TOOL_DESCRIPTION_MAX_BYTES)
    expect(task?.description).not.toContain('Available agents')
    expect(
      (task?.inputSchema as { properties?: { agent?: { enum?: string[] } } })?.properties?.agent?.enum
    ).toBeUndefined()
    const readers = rootSpecs(start).filter((spec) => ['read', 'grep', 'glob', 'webfetch'].includes(spec.name))
    expect(readers.map((spec) => spec.name).sort()).toEqual(['glob', 'grep', 'read', 'webfetch'])
    expect(readers.every((spec) => spec.deferLoading !== true)).toBe(true)
    // Agent with full permission keeps Codex native search, so the same-named host tool is not bridged.
    expect(start.config).not.toHaveProperty('web_search')
    expect(enabledTools(client.startTurnCalls[0])).not.toContain('web_search')
    expect(client.startTurnCalls[0]).toMatchObject({
      effort: 'xhigh',
      collaborationMode: {
        mode: 'default',
        settings: {
          reasoning_effort: 'xhigh',
          developer_instructions: null,
        },
      },
    })
  })

  it.each([
    ['plan', 'independent research lines'],
    ['ask', 'broad or independent investigation lines'],
  ] as const)('encourages parallel exploration in Ultra in %s mode', async (mode, investigationKind) => {
    const workspace = makeWorkspace()
    const conversation = makeConversation(workspace.id, {})
    persistUser(conversation.id, `user_ultra_${mode}`, 'Investigate in depth', 1)
    const client = new FakeCodexClient()
    client.queueTurn({
      turnId: `turn_ultra_${mode}`,
      notifications: [completedNotification('thread_1', `turn_ultra_${mode}`)],
    })
    const args = runArgs(conversation.id, workspace.id, conversation.cwd, client)
    args.mode = mode
    args.reasoningEffort = 'max'
    args.maestrlyUltra = true

    await runCodexSubscriptionChat(args)

    expect(enabledTools(client.startTurnCalls[0])).toEqual(expect.arrayContaining(['read_media', 'task']))
    const instructions = ultraGuidance(client.startTurnCalls[0])
    expect(client.startTurnCalls[0]).toMatchObject({
      collaborationMode: { mode: mode === 'plan' ? 'plan' : 'default' },
    })
    expect(instructions).toContain(investigationKind)
    expect(instructions).toContain('multiple independent `task` calls in the same response')
    expect(instructions).toContain('run in parallel')
  })

  it('omits Ultra delegation guidance when the task tool is disabled', async () => {
    const workspace = makeWorkspace()
    const conversation = makeConversation(workspace.id, {})
    patchConvUiPrefs(conversation.id, { chat: { subagentsEnabled: false } })
    persistUser(conversation.id, 'user_solo', 'Investigate in depth', 1)
    const client = new FakeCodexClient()
    client.queueTurn({ turnId: 'solo', notifications: [completedNotification('thread_1', 'solo')] })
    await runCodexSubscriptionChat({
      ...runArgs(conversation.id, workspace.id, conversation.cwd, client),
      mode: 'ask',
      maestrlyUltra: true,
    })
    const instructions = ultraGuidance(client.startTurnCalls[0])
    expect(instructions).toContain('Ultra')
    expect(instructions).not.toContain('`task`')
  })

  it.each(['ask', 'plan'] as const)(
    '%s denies host mutations and native escalation before the broker',
    async (mode) => {
      const workspace = makeWorkspace()
      const conversation = makeConversation(workspace.id, {})
      persistUser(conversation.id, 'user_ask_only', 'Explain this concept', 1)
      const client = new FakeCodexClient()
      client.queueTurn({ turnId: 'turn_ask_only', notifications: [] })
      setAppFlag('chat.appTools', true)
      const assertDecision = vi.fn()
      const args = runArgs(conversation.id, workspace.id, conversation.cwd, client)
      args.mode = mode
      args.broker = {
        assert: vi.fn(),
        assertDecision,
      } as unknown as RunCodexSubscriptionChatArgs['broker']
      const running = runCodexSubscriptionChat(args)

      await vi.waitFor(() => expect(client.startTurnCalls).toHaveLength(1))
      expect(client.startThreadCalls[0]).toMatchObject({
        sandbox: 'read-only',
        approvalPolicy: 'untrusted',
        environments: [],
        config: {
          'features.multi_agent': false,
          'features.multi_agent_v2': false,
          'features.apps': false,
          'features.plugins': false,
          'features.tool_suggest': false,
          'features.image_generation': false,
          'features.skill_search': false,
          'features.skill_mcp_dependency_install': false,
          'skills.include_instructions': false,
          web_search: 'disabled',
        },
      })
      expect((client.startThreadCalls[0] as { developerInstructions: string }).developerInstructions).not.toMatch(
        /`memory_(read|search|upsert)`/
      )
      expect(turnGuidance(client.startTurnCalls[0])).toMatch(/read-only|do not edit/i)
      expect(enabledTools(client.startTurnCalls[0]).filter((name) => mode !== 'plan' || name !== 'use_skill')).toEqual(
        mode === 'ask'
          ? ASK_TOOL_NAMES
          : ['glob', 'grep', 'read', 'read_media', 'review_plan', 'web_search', 'webfetch']
      )
      expect(client.startTurnCalls[0]).toMatchObject({
        sandboxPolicy: { type: 'readOnly', networkAccess: false },
        approvalPolicy: 'untrusted',
        environments: [],
      })
      await expect(
        client.serverRequest({
          id: 'late-call',
          method: 'item/tool/call',
          params: {
            threadId: 'thread_1',
            turnId: 'previous-turn',
            tool: 'read',
            arguments: { filePath: 'ignored' },
          },
        })
      ).rejects.toThrow('Stale Codex tool call')
      const denied = [
        'bash',
        'terminal_run',
        'memory_upsert',
        'browser_click',
        'notes_write_page',
        'artifact_create',
        ...(mode === 'ask'
          ? ['review_plan', 'use_skill']
          : ['start_conversations', 'send_to_conversation', 'routine_propose']),
      ]
      expect(toolNames(client.startThreadCalls[0])).toEqual(expect.arrayContaining(denied))
      for (const name of [...denied, 'write', 'edit', 'mcp_call', 'unknown', '__proto__']) {
        await expect(
          client.serverRequest({
            id: name,
            method: 'item/tool/call',
            params: { threadId: 'thread_1', turnId: 'turn_ask_only', tool: name, arguments: {} },
          })
        ).rejects.toThrow('not available in this turn')
      }
      for (const name of ['generate_image', 'task', 'browser_screenshot']) {
        await expect(callHostMcpTool(client.startThreadCalls[0], name, {}, name)).resolves.toMatchObject({
          isError: true,
          content: [{ text: expect.stringContaining('not available in this turn') }],
        })
      }
      expect(args.broker.assert).not.toHaveBeenCalled()

      await expect(
        client.serverRequest({
          id: 'ask-command',
          method: 'item/commandExecution/requestApproval',
          params: {
            threadId: 'thread_1',
            turnId: 'turn_ask_only',
            itemId: 'command_item',
            command: 'pwd',
          },
        })
      ).resolves.toEqual({ decision: 'decline' })
      await expect(
        client.serverRequest({
          id: 'ask-file',
          method: 'item/fileChange/requestApproval',
          params: {
            threadId: 'thread_1',
            turnId: 'turn_ask_only',
            itemId: 'file_item',
          },
        })
      ).resolves.toEqual({ decision: 'decline' })
      await expect(
        client.serverRequest({
          id: 'ask-permissions',
          method: 'item/permissions/requestApproval',
          params: {
            threadId: 'thread_1',
            turnId: 'turn_ask_only',
            itemId: 'permissions_item',
            permissions: { network: { enabled: true } },
          },
        })
      ).resolves.toEqual({ permissions: {}, scope: 'turn' })
      expect(assertDecision).not.toHaveBeenCalled()

      client.emit(completedNotification('thread_1', 'turn_ask_only'))
      await running
    }
  )

  it.each([
    ['auto', { type: 'workspaceWrite', writableRoots: null }],
    ['ask', { type: 'readOnly', writableRoots: null }],
  ] as const)(
    'Agent %s disables the native shell and offers the bash bridge under the turn sandbox',
    async (permMode, expectedSandbox) => {
      const workspace = makeWorkspace()
      const conversation = makeConversation(workspace.id, {})
      persistUser(conversation.id, `user_agent_${permMode}`, 'Implement the change', 1)
      const client = new FakeCodexClient()
      client.queueTurn({
        turnId: `turn_agent_${permMode}`,
        notifications: [completedNotification('thread_1', `turn_agent_${permMode}`)],
      })
      const args = runArgs(conversation.id, workspace.id, conversation.cwd, client)
      args.mode = 'agent'
      args.permMode = permMode

      await runCodexSubscriptionChat(args)

      const threadStart = client.startThreadCalls[0] as {
        config: Record<string, unknown>
        dynamicTools: Array<{ name: string }>
        environments?: unknown
        developerInstructions: string
      }
      expect(threadStart).toMatchObject({
        sandbox: 'read-only',
        approvalPolicy: 'untrusted',
        config: { 'features.shell_tool': false },
      })
      expect(enabledTools(client.startTurnCalls[0])).toContain('bash')
      expect(turnGuidance(client.startTurnCalls[0])).toContain(commandShellEnvironment())
      expect(threadStart.environments).toBeUndefined()

      const sandboxPolicy =
        expectedSandbox.type === 'workspaceWrite'
          ? {
              type: 'workspaceWrite',
              writableRoots: [conversation.cwd],
              networkAccess: false,
              excludeTmpdirEnvVar: false,
              excludeSlashTmp: false,
            }
          : { type: 'readOnly', networkAccess: false }
      expect(client.startTurnCalls[0]).toMatchObject({
        approvalPolicy: 'untrusted',
        sandboxPolicy,
      })
    }
  )

  it('Agent Full keeps the native shell without the bash bridge and applies danger-full-access only to the turn', async () => {
    const workspace = makeWorkspace()
    const conversation = makeConversation(workspace.id, {})
    persistUser(conversation.id, 'user_agent_full', 'Implement the change', 1)
    const client = new FakeCodexClient()
    client.queueTurn({
      turnId: 'turn_agent_full',
      notifications: [completedNotification('thread_1', 'turn_agent_full')],
    })
    const args = runArgs(conversation.id, workspace.id, conversation.cwd, client)
    args.mode = 'agent'
    args.permMode = 'full'

    await runCodexSubscriptionChat(args)

    const threadStart = client.startThreadCalls[0] as {
      config: Record<string, unknown>
      dynamicTools: Array<{ name: string }>
      environments?: unknown
      developerInstructions: string
    }
    expect(threadStart).toMatchObject({
      sandbox: 'read-only',
      approvalPolicy: 'never',
    })
    expect(threadStart.config).not.toHaveProperty('features.shell_tool')
    expect(enabledTools(client.startTurnCalls[0])).not.toContain('bash')
    expect(threadStart.developerInstructions).not.toContain(commandShellEnvironment())
    expect(threadStart.environments).toBeUndefined()
    expect(client.startTurnCalls[0]).toMatchObject({
      approvalPolicy: 'never',
      sandboxPolicy: { type: 'dangerFullAccess' },
    })
  })

  it('gives Design the exact Agent approval policy for every permission mode', () => {
    for (const permMode of ['ask', 'auto', 'full'] as const) {
      expect(approvalConfig('design', permMode)).toEqual(approvalConfig('agent', permMode))
    }
    expect(approvalConfig('plan', 'full')).toEqual({ sandbox: 'read-only', approvalPolicy: 'never' })
    expect(approvalConfig('ask', 'auto')).toEqual({ sandbox: 'read-only', approvalPolicy: 'untrusted' })
  })

  it.each(['ask', 'auto', 'full'] as const)(
    'keeps native declarations fixed across modes with %s permission',
    async (permMode) => {
      const workspace = makeWorkspace()
      const conversation = makeConversation(workspace.id, {})
      const client = new FakeCodexClient()
      client.requestHook = async (method) => {
        if (method === 'experimentalFeature/list')
          return { data: [{ name: 'incremental_exec_tools', stage: 'underDevelopment' }] }
        throw new Error('Unexpected RPC ' + method)
      }
      const args = runArgs(conversation.id, workspace.id, conversation.cwd, client)
      const modes = ['ask', 'agent', 'plan', 'ask', 'design', 'maestro'] as const
      for (const [index, mode] of modes.entries()) {
        persistUser(conversation.id, 'user_' + index, 'turn ' + index, index * 2 + 1)
        client.queueTurn({
          turnId: 'turn_' + index,
          notifications: [completedNotification('thread_1', 'turn_' + index)],
        })
        await runCodexSubscriptionChat({ ...args, mode, permMode })
        const { config } = (index ? client.resumeThreadCalls[index - 1] : client.startThreadCalls[0]) as {
          config: Record<string, unknown>
        }
        expect(config['features.shell_tool'] === false).toBe(permMode !== 'full')
        expect(config.web_search === 'disabled').toBe(permMode === 'ask')
        expect(config['features.incremental_exec_tools']).toBe(true)
        const turn = client.startTurnCalls[index]
        const local = mode !== 'ask' && mode !== 'plan'
        expect(turn).toMatchObject({
          threadId: 'thread_1',
          environments: local ? [{ environmentId: 'local', cwd: conversation.cwd }] : [],
        })
        expect(enabledTools(turn).includes('web_search')).toBe(permMode === 'ask')
        expect(enabledTools(turn).includes('bash')).toBe(local && permMode !== 'full')
      }
      expect(client.startThreadCalls).toHaveLength(1)
      expect(client.requestCalls.map(({ method }) => method)).toEqual(['experimentalFeature/list'])
    }
  )

  it('keeps a single thread across modes, permission changes and app toggles', async () => {
    const workspace = makeWorkspace()
    const conversation = makeConversation(workspace.id, {})
    const client = new FakeCodexClient()
    client.requestHook = async (method) => (method === 'thread/unsubscribe' ? { status: 'unsubscribed' } : {})
    const turns = [
      ['ask', 'ask'],
      ['ask', 'ask'],
      ['agent', 'full'],
      ['plan', 'full'],
      ['agent', 'ask'],
      ['agent', 'auto'],
      ['design', 'auto'],
      ['agent', 'full'],
      ['ask', 'auto'],
    ] as const
    for (const [index, [mode, permMode]] of turns.entries()) {
      persistUser(conversation.id, `user_${index}`, `turn ${index}`, index * 2 + 1)
      patchConvUiPrefs(conversation.id, { chat: { tools: { app: index % 2 === 0 } } })
      client.queueTurn({ turnId: `turn_${index}`, notifications: [completedNotification('thread_1', `turn_${index}`)] })
      const args = runArgs(conversation.id, workspace.id, conversation.cwd, client)
      args.mode = mode
      args.permMode = permMode
      args.maestrlyUltra = mode === 'design'
      client.startTurnHook = async (params) => {
        expect(params).toMatchObject({ threadId: 'thread_1', input: [{ type: 'text', text: `turn ${index}` }] })
      }
      await runCodexSubscriptionChat(args)
      expect(client.startThreadCalls).toHaveLength(1)
      expect(getCodexThreadBinding(conversation.id)?.threadId).toBe('thread_1')
      const approval = approvalConfig(mode, permMode)
      const turn = client.startTurnCalls[index]
      expect(turn).toMatchObject({
        approvalPolicy: approval.approvalPolicy,
        sandboxPolicy: {
          type:
            approval.sandbox === 'workspace-write'
              ? 'workspaceWrite'
              : approval.sandbox === 'read-only'
                ? 'readOnly'
                : 'dangerFullAccess',
        },
        environments: mode === 'plan' || mode === 'ask' ? [] : [{ environmentId: 'local', cwd: conversation.cwd }],
      })
      expect(turnGuidance(turn)).toMatch(new RegExp(mode + ' mode', 'i'))
      expect(turnGuidance(turn)).toContain('supersedes previous')
      expect(enabledTools(turn).includes('terminal_run')).toBe(index % 2 === 0 && ['agent', 'design'].includes(mode))
      const options = (index ? client.resumeThreadCalls[index - 1] : client.startThreadCalls[0]) as {
        config: Record<string, unknown>
      }
      const controlled = ['agent', 'design'].includes(mode) && permMode !== 'full'
      expect(options.config['features.shell_tool'] === false).toBe(permMode !== 'full')
      expect(options.config).not.toHaveProperty(['features.incremental_exec_tools'])
      expect(options.config.web_search === 'disabled').toBe(permMode === 'ask')
      expect(enabledTools(turn).includes('bash')).toBe(controlled)
      if (mode === 'design') {
        expect(turnGuidance(turn).match(/# Maestrly Design mode — design-v2/g)).toHaveLength(1)
        expect(ultraGuidance(turn)).toContain('## Design + Ultra guidance')
      } else {
        expect(turnGuidance(turn)).not.toContain('# Maestrly Design mode')
        expect(turn).not.toHaveProperty('additionalContext.maestrly_ultra')
      }
    }
    expect(client.resumeThreadCalls).toHaveLength(turns.length - 1)
    // Ask to Full, Plan to controlled Agent, Ask permission to Auto, Auto to Full, Full to Ask.
    expect(client.requestCalls.filter((call) => call.method === 'thread/unsubscribe')).toHaveLength(5)
    for (const call of client.resumeThreadCalls) {
      expect(call).not.toHaveProperty('dynamicTools')
      expect(call).toMatchObject({
        threadId: 'thread_1',
        developerInstructions: (client.startThreadCalls[0] as { developerInstructions: string }).developerInstructions,
      })
    }
    expect(client.deleteThreadCalls).toEqual([])
    expect(chatDiagMock).not.toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'codex-subscription-thread-boundary' })
    )
  })

  it('fails closed on a failed native tool configuration transition', async () => {
    const workspace = makeWorkspace()
    const conversation = makeConversation(workspace.id, {})
    const client = new FakeCodexClient()
    persistUser(conversation.id, 'user_full', 'Start', 1)
    const args = runArgs(conversation.id, workspace.id, conversation.cwd, client)
    client.queueTurn({ turnId: 'turn_full', notifications: [completedNotification('thread_1', 'turn_full')] })
    await runCodexSubscriptionChat({ ...args, mode: 'agent', permMode: 'full' })
    persistUser(conversation.id, 'user_ask', 'Explain', 3)
    client.requestHook = async (method) => {
      if (method === 'thread/unsubscribe') throw new Error('unavailable')
      return {}
    }
    await expect(runCodexSubscriptionChat({ ...args, mode: 'agent', permMode: 'ask' })).rejects.toThrow('unavailable')
    expect(client.resumeThreadCalls).toHaveLength(0)
    expect(client.startTurnCalls).toHaveLength(1)
    expect(client.deleteThreadCalls).toHaveLength(0)
  })

  it('layers the Design harness once over the native Astra profile with Agent tools', async () => {
    const workspace = makeWorkspace()
    const conversation = makeConversation(workspace.id, {})
    persistUser(conversation.id, 'user_design_astra', 'Build the prototype.', 1)
    const client = new FakeCodexClient()
    client.initializeResult = {
      capabilities: { turnSteer: true, turnSettingsUpdate: true, requestUserInputAsync: true },
    }
    client.queueTurn({
      turnId: 'turn_design_astra',
      notifications: [completedNotification('thread_1', 'turn_design_astra')],
    })
    const args = runArgs(conversation.id, workspace.id, conversation.cwd, client)
    args.mode = 'design'
    args.selection = { providerId: 'builtin_codex_subscription', modelId: 'gpt-6-astra' }
    args.runtimeModel = astraRuntimeModel()
    args.reasoningEffort = 'high'

    await runCodexSubscriptionChat(args)

    const started = client.startThreadCalls[0] as {
      developerInstructions: string
      dynamicTools: Array<{ name: string }>
    }
    expect(turnGuidance(client.startTurnCalls[0]).match(/# Maestrly Design mode — design-v2/g)).toHaveLength(1)
    expect(turnGuidance(client.startTurnCalls[0])).toContain('Design mode has Agent-equivalent capabilities')
    expect(enabledTools(client.startTurnCalls[0])).toContain('bash')
    expect((await hostMcpTools(started)).map((tool) => tool.name)).toEqual(
      expect.arrayContaining(['generate_image', 'read_media', 'task'])
    )
  })

  it('discards the created thread when teardown wins the race before the first turn', async () => {
    const workspace = makeWorkspace()
    const conversation = makeConversation(workspace.id, {})
    persistUser(conversation.id, 'user_closed', 'Start the task', 1)
    const client = new FakeCodexClient()
    const args = runArgs(conversation.id, workspace.id, conversation.cwd, client)
    args.onThreadReady = vi.fn(() => false)

    await expect(runCodexSubscriptionChat(args)).rejects.toThrow(
      'Codex thread was discarded because the conversation is being closed'
    )

    expect(args.onThreadReady).toHaveBeenCalledWith('thread_1', {
      providerId: 'builtin_codex_subscription',
      accountId: null,
    })
    expect(client.deleteThreadCalls).toEqual([{ threadId: 'thread_1' }])
    expect(client.startTurnCalls).toEqual([])
    expect(getCodexThreadBinding(conversation.id)).toBeNull()
  })

  it('does not renew the binding when teardown invalidates the thread during the turn', async () => {
    const workspace = makeWorkspace()
    const conversation = makeConversation(workspace.id, {})
    persistUser(conversation.id, 'user_invalidated', 'Continue the task', 1)
    const client = new FakeCodexClient()
    client.queueTurn({ turnId: 'turn_invalidated', notifications: [] })
    let mayPersist = true
    const args = runArgs(conversation.id, workspace.id, conversation.cwd, client)
    args.canPersistThread = () => mayPersist
    const running = runCodexSubscriptionChat(args)

    await vi.waitFor(() => expect(client.startTurnCalls).toHaveLength(1))
    mayPersist = false
    client.emit(completedNotification('thread_1', 'turn_invalidated'))
    await running

    expect(getCodexThreadBinding(conversation.id)).toBeNull()
  })

  it('bounds abort during root thread/start and deletes the late response', async () => {
    const workspace = makeWorkspace()
    const conversation = makeConversation(workspace.id, {})
    persistUser(conversation.id, 'user_root_thread_start_abort', 'Start and abort', 1)
    const client = new FakeCodexClient()
    let releaseThreadStart!: () => void
    client.startThreadHook = () =>
      new Promise<void>((resolve) => {
        releaseThreadStart = resolve
      })
    const controller = new AbortController()
    const args = runArgs(conversation.id, workspace.id, conversation.cwd, client)
    args.signal = controller.signal
    const running = runCodexSubscriptionChat(args)

    await vi.waitFor(() => expect(client.startThreadCalls).toHaveLength(1))
    vi.useFakeTimers()
    try {
      const rejected = expect(running).rejects.toThrow('Timed out waiting for Codex root thread (starting) to stop')
      controller.abort()
      await vi.advanceTimersByTimeAsync(15_001)
      await rejected
    } finally {
      vi.useRealTimers()
    }
    expect(client.startTurnCalls).toEqual([])
    expect(getCodexThreadBinding(conversation.id)).toBeNull()

    releaseThreadStart()
    await vi.waitFor(() => expect(client.deleteThreadCalls).toContainEqual({ threadId: 'thread_1' }))
  })

  it('retains ownership after a local thread/start timeout and deletes the late response', async () => {
    const workspace = makeWorkspace()
    const conversation = makeConversation(workspace.id, {})
    persistUser(conversation.id, 'user_root_thread_start_timeout', 'Start the thread', 1)
    const client = new FakeCodexClient()
    let releaseThreadStart!: () => void
    client.startThreadHook = () =>
      new Promise<void>((resolve) => {
        releaseThreadStart = resolve
      })
    const args = runArgs(conversation.id, workspace.id, conversation.cwd, client)

    vi.useFakeTimers()
    try {
      const running = runCodexSubscriptionChat(args)
      const rejected = expect(running).rejects.toThrow('Codex thread/start timed out after 30000ms')
      await vi.waitFor(() => expect(client.startThreadCalls).toHaveLength(1))
      await vi.advanceTimersByTimeAsync(30_001)
      await rejected
    } finally {
      vi.useRealTimers()
    }
    expect(getCodexThreadBinding(conversation.id)).toBeNull()

    releaseThreadStart()
    await vi.waitFor(() => expect(client.deleteThreadCalls).toContainEqual({ threadId: 'thread_1' }))
  })

  it('bounds abort during thread/resume without starting a new turn', async () => {
    const workspace = makeWorkspace()
    const conversation = makeConversation(workspace.id, {})
    const client = new FakeCodexClient()
    persistUser(conversation.id, 'user_resume_abort_1', 'First turn', 1)
    client.queueTurn({
      turnId: 'turn_resume_abort_1',
      notifications: [completedNotification('thread_1', 'turn_resume_abort_1')],
    })
    await runCodexSubscriptionChat(runArgs(conversation.id, workspace.id, conversation.cwd, client))
    const firstBinding = getCodexThreadBinding(conversation.id)

    persistUser(conversation.id, 'user_resume_abort_2', 'Second turn', 3)
    let releaseResume!: () => void
    client.resumeHook = () =>
      new Promise<void>((resolve) => {
        releaseResume = resolve
      })
    const controller = new AbortController()
    const args = runArgs(conversation.id, workspace.id, conversation.cwd, client)
    args.signal = controller.signal
    const running = runCodexSubscriptionChat(args)

    await vi.waitFor(() => expect(client.resumeThreadCalls).toHaveLength(1))
    vi.useFakeTimers()
    try {
      const rejected = expect(running).rejects.toThrow('Timed out waiting for Codex root thread (starting) to stop')
      controller.abort()
      await vi.advanceTimersByTimeAsync(15_001)
      await rejected
    } finally {
      vi.useRealTimers()
    }
    expect(client.startTurnCalls).toHaveLength(1)
    expect(getCodexThreadBinding(conversation.id)).toEqual(firstBinding)

    releaseResume()
    await waitImmediate()
    expect(client.startTurnCalls).toHaveLength(1)
  })

  it('bounds abort during root turn/start and interrupts any late response', async () => {
    const workspace = makeWorkspace()
    const conversation = makeConversation(workspace.id, {})
    persistUser(conversation.id, 'user_root_turn_start_abort', 'Start the turn and abort', 1)
    const client = new FakeCodexClient()
    client.queueTurn({ turnId: 'turn_root_late_start', notifications: [] })
    let releaseTurnStart!: () => void
    client.startTurnHook = () =>
      new Promise<void>((resolve) => {
        releaseTurnStart = resolve
      })
    const controller = new AbortController()
    const args = runArgs(conversation.id, workspace.id, conversation.cwd, client)
    args.signal = controller.signal
    const running = runCodexSubscriptionChat(args)

    await vi.waitFor(() => expect(client.startTurnCalls).toHaveLength(1))
    vi.useFakeTimers()
    try {
      controller.abort()
      await vi.advanceTimersByTimeAsync(15_001)
      await running
    } finally {
      vi.useRealTimers()
    }
    expect(client.deleteThreadCalls).toContainEqual({ threadId: 'thread_1' })
    expect(getCodexThreadBinding(conversation.id)).toBeNull()

    releaseTurnStart()
    await vi.waitFor(() =>
      expect(client.interruptTurnCalls).toContainEqual({
        threadId: 'thread_1',
        turnId: 'turn_root_late_start',
      })
    )
  })

  it('retires the root after a local turn/start timeout and interrupts the late response', async () => {
    const workspace = makeWorkspace()
    const conversation = makeConversation(workspace.id, {})
    persistUser(conversation.id, 'user_root_turn_start_timeout', 'Start the turn', 1)
    const client = new FakeCodexClient()
    client.queueTurn({ turnId: 'turn_root_request_timeout', notifications: [] })
    let releaseTurnStart!: () => void
    client.startTurnHook = () =>
      new Promise<void>((resolve) => {
        releaseTurnStart = resolve
      })
    const args = runArgs(conversation.id, workspace.id, conversation.cwd, client)

    vi.useFakeTimers()
    let running!: ReturnType<typeof runCodexSubscriptionChat>
    try {
      running = runCodexSubscriptionChat(args)
      await vi.waitFor(() => expect(client.startTurnCalls).toHaveLength(1))
      await vi.advanceTimersByTimeAsync(30_001)
      await running
    } finally {
      vi.useRealTimers()
    }

    expect(client.deleteThreadCalls).toContainEqual({ threadId: 'thread_1' })
    expect(getCodexThreadBinding(conversation.id)).toBeNull()
    expect(assistantMessages(conversation.id)[0].error).toBe('Codex turn/start timed out after 30000ms')

    releaseTurnStart()
    await vi.waitFor(() =>
      expect(client.interruptTurnCalls).toContainEqual({
        threadId: 'thread_1',
        turnId: 'turn_root_request_timeout',
      })
    )
  })

  it('bounds root abort when the runtime does not confirm turn/completed', async () => {
    const workspace = makeWorkspace()
    const conversation = makeConversation(workspace.id, {})
    persistUser(conversation.id, 'user_root_abort_timeout', 'Interrupt the task', 1)
    const client = new FakeCodexClient()
    client.queueTurn({ turnId: 'turn_root_abort_timeout', notifications: [] })
    client.interruptTurnHook = () => {
      throw new Error('runtime did not accept interrupt')
    }
    const controller = new AbortController()
    const events: ChatStreamEvent[] = []
    const args = runArgs(conversation.id, workspace.id, conversation.cwd, client, (event) => events.push(event))
    args.signal = controller.signal
    const running = runCodexSubscriptionChat(args)

    await vi.waitFor(() => expect(client.startTurnCalls).toHaveLength(1))
    vi.useFakeTimers()
    try {
      controller.abort()
      await vi.advanceTimersByTimeAsync(15_001)
      await running
    } finally {
      vi.useRealTimers()
    }
    expect(events).toContainEqual(expect.objectContaining({ kind: 'aborted' }))
    expect(client.deleteThreadCalls).toContainEqual({ threadId: 'thread_1' })
    expect(getCodexThreadBinding(conversation.id)).toBeNull()
  })

  it('retires a resumed root when abort does not reach terminal state', async () => {
    const workspace = makeWorkspace()
    const conversation = makeConversation(workspace.id, {})
    persistUser(conversation.id, 'user_resumed_abort_timeout_1', 'First turn', 1)
    const client = new FakeCodexClient()
    client.queueTurn({
      turnId: 'turn_resumed_abort_timeout_1',
      notifications: [completedNotification('thread_1', 'turn_resumed_abort_timeout_1')],
    })
    await runCodexSubscriptionChat(runArgs(conversation.id, workspace.id, conversation.cwd, client))
    expect(getCodexThreadBinding(conversation.id)).toMatchObject({ threadId: 'thread_1' })

    persistUser(conversation.id, 'user_resumed_abort_timeout_2', 'Second turn', 3)
    client.queueTurn({ turnId: 'turn_resumed_abort_timeout_2', notifications: [] })
    const controller = new AbortController()
    const args = runArgs(conversation.id, workspace.id, conversation.cwd, client)
    args.signal = controller.signal
    const running = runCodexSubscriptionChat(args)

    await vi.waitFor(() => expect(client.startTurnCalls).toHaveLength(2))
    vi.useFakeTimers()
    try {
      controller.abort()
      await vi.advanceTimersByTimeAsync(15_001)
      await running
    } finally {
      vi.useRealTimers()
    }

    expect(client.interruptTurnCalls).toContainEqual({
      threadId: 'thread_1',
      turnId: 'turn_resumed_abort_timeout_2',
    })
    expect(client.deleteThreadCalls).toContainEqual({ threadId: 'thread_1' })
    expect(getCodexThreadBinding(conversation.id)).toBeNull()
  })

  it('ends execution when the root thread is deleted without turn/completed', async () => {
    const workspace = makeWorkspace()
    const conversation = makeConversation(workspace.id, {})
    persistUser(conversation.id, 'user_root_deleted', 'Run the task', 1)
    const client = new FakeCodexClient()
    client.queueTurn({ turnId: 'turn_root_deleted', notifications: [] })
    const running = runCodexSubscriptionChat(runArgs(conversation.id, workspace.id, conversation.cwd, client))

    await vi.waitFor(() => expect(client.startTurnCalls).toHaveLength(1))
    client.emit({ method: 'thread/deleted', params: { threadId: 'thread_1' } })
    await running

    expect(assistantMessages(conversation.id)[0].error).toBe('Codex root thread was deleted before completion')
    expect(getCodexThreadBinding(conversation.id)).toBeNull()
  })

  it('invalidates the binding when a resumed root receives thread/deleted', async () => {
    const workspace = makeWorkspace()
    const conversation = makeConversation(workspace.id, {})
    persistUser(conversation.id, 'user_resumed_deleted_1', 'First turn', 1)
    const client = new FakeCodexClient()
    client.queueTurn({
      turnId: 'turn_resumed_deleted_1',
      notifications: [completedNotification('thread_1', 'turn_resumed_deleted_1')],
    })
    await runCodexSubscriptionChat(runArgs(conversation.id, workspace.id, conversation.cwd, client))
    expect(getCodexThreadBinding(conversation.id)).toMatchObject({ threadId: 'thread_1' })

    persistUser(conversation.id, 'user_resumed_deleted_2', 'Second turn', 3)
    client.queueTurn({ turnId: 'turn_resumed_deleted_2', notifications: [] })
    const running = runCodexSubscriptionChat(runArgs(conversation.id, workspace.id, conversation.cwd, client))

    await vi.waitFor(() => expect(client.startTurnCalls).toHaveLength(2))
    client.emit({ method: 'thread/deleted', params: { threadId: 'thread_1' } })
    await running

    expect(getCodexThreadBinding(conversation.id)).toBeNull()
  })

  it('does not recreate the binding or tombstone when abort and thread/deleted race to completion', async () => {
    const workspace = makeWorkspace()
    const conversation = makeConversation(workspace.id, {})
    persistUser(conversation.id, 'user_abort_deleted_1', 'First turn', 1)
    const client = new FakeCodexClient()
    client.queueTurn({
      turnId: 'turn_abort_deleted_1',
      notifications: [completedNotification('thread_1', 'turn_abort_deleted_1')],
    })
    await runCodexSubscriptionChat(runArgs(conversation.id, workspace.id, conversation.cwd, client))

    persistUser(conversation.id, 'user_abort_deleted_2', 'Second turn', 3)
    client.queueTurn({ turnId: 'turn_abort_deleted_2', notifications: [] })
    const controller = new AbortController()
    const args = runArgs(conversation.id, workspace.id, conversation.cwd, client)
    args.signal = controller.signal
    const running = runCodexSubscriptionChat(args)

    await vi.waitFor(() => expect(client.startTurnCalls).toHaveLength(2))
    controller.abort()
    client.emit({ method: 'thread/deleted', params: { threadId: 'thread_1' } })
    await running

    expect(getCodexThreadBinding(conversation.id)).toBeNull()
    expect(listCodexThreadCleanup()).not.toContainEqual(expect.objectContaining({ threadId: 'thread_1' }))
  })

  it('root thread/deleted waits for a task still resolving its profile before finishing', async () => {
    const workspace = makeWorkspace()
    const conversation = makeConversation(workspace.id, {})
    persistUser(conversation.id, 'user_root_deleted_pending_task', 'Delegate the task', 1)
    const client = new FakeCodexClient()
    client.queueTurn({ turnId: 'turn_root_deleted_pending_task', notifications: [] })
    let releaseProfile!: () => void
    resolveSubagentExecutionProfileMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releaseProfile = () =>
            resolve({
              definition: {
                name: 'general-purpose',
                description: 'Worker',
                prompt: 'Do the task.',
                source: 'built-in',
              },
              profile: {
                version: 1,
                agentName: 'general-purpose',
                effective: {
                  providerId: 'byok-provider',
                  modelId: 'worker-model',
                  configuredEffort: 'high',
                  sentEffort: 'high',
                  source: 'conversation-agent',
                  candidateIndex: 0,
                },
                attempts: [],
              },
            })
        })
    )
    const args = runArgs(conversation.id, workspace.id, conversation.cwd, client)
    args.mode = 'agent'
    let rootResolved = false
    const running = runCodexSubscriptionChat(args).then((result) => {
      rootResolved = true
      return result
    })

    await vi.waitFor(() => expect(client.startTurnCalls).toHaveLength(1))
    const task = client.serverRequest({
      id: 'task_root_deleted_pending',
      method: 'item/tool/call',
      params: {
        threadId: 'thread_1',
        turnId: 'turn_root_deleted_pending_task',
        itemId: 'task_root_deleted_pending',
        callId: 'task_root_deleted_pending',
        tool: 'task',
        arguments: { agent: 'general-purpose', prompt: 'Do the task.' },
      },
    })
    await vi.waitFor(() => expect(resolveSubagentExecutionProfileMock).toHaveBeenCalled())
    client.emit({ method: 'thread/deleted', params: { threadId: 'thread_1' } })
    await waitImmediate()
    expect(rootResolved).toBe(false)

    releaseProfile()
    await expect(task).resolves.toMatchObject({ success: false })
    await running
    expect(assistantMessages(conversation.id)[0].error).toBe('Codex root thread was deleted before completion')
    expect(getCodexThreadBinding(conversation.id)).toBeNull()
  })

  it('gives a Maestro parent the swarm contract and Agent tools without legacy delegate or host guard', async () => {
    const workspace = makeWorkspace()
    const conversation = makeConversation(workspace.id, { experience: 'maestro' })
    persistUser(conversation.id, 'user_maestro_swarm', 'Orchestrate the feature branch.', 1)
    const client = new FakeCodexClient()
    client.queueTurn({
      turnId: 'turn_maestro_parent',
      notifications: [
        {
          method: 'item/agentMessage/delta',
          params: {
            threadId: 'thread_1',
            turnId: 'turn_maestro_parent',
            itemId: 'maestro_parent_answer',
            delta: 'Swarm plan ready.',
          },
        },
        completedNotification('thread_1', 'turn_maestro_parent'),
      ],
    })
    const config = createDefaultMaestroConfig()
    const args = runArgs(conversation.id, workspace.id, conversation.cwd, client)
    args.mode = 'maestro'
    args.permMode = 'full'
    args.maestro = {
      version: config.version,
      strategy: config.strategy,
      pool: config.pool,
      source: 'safe-default',
      diagnostics: [],
      frozenAt: 1,
    }

    await expect(runCodexSubscriptionChat(args)).resolves.toEqual({ planSubmitted: false, threadId: 'thread_1' })
    expect(client.startThreadCalls).toHaveLength(1)
    expect(client.startTurnCalls).toHaveLength(1)

    const started = client.startThreadCalls[0] as {
      developerInstructions?: string
      dynamicTools: Array<{ name: string; tools?: Array<{ name: string }> }>
      config: Record<string, unknown>
    }
    expect(turnGuidance(client.startTurnCalls[0])).toContain('# Maestro swarm contract')
    expect(turnGuidance(client.startTurnCalls[0])).toContain('# Maestro Agent Pool')
    expect(turnGuidance(client.startTurnCalls[0])).toContain('Strategy: balanced')
    expect(turnGuidance(client.startTurnCalls[0])).toContain(
      'This turn is Maestro mode with Agent-equivalent capabilities'
    )
    expect(turnGuidance(client.startTurnCalls[0])).not.toContain('parent is structurally read-only')
    expect(client.startTurnCalls[0]).toMatchObject({ sandboxPolicy: { type: 'dangerFullAccess' } })
    expect(started.config['mcp_servers.maestrly']).toBeDefined()

    const dynamicNames = started.dynamicTools.flatMap((spec) => spec.tools?.map((tool) => tool.name) ?? [spec.name])
    expect(dynamicNames).toContain('inspect_subagent')
    expect(dynamicNames).not.toContain('delegate')
    expect(dynamicNames).not.toContain('list_delegations')
    expect(dynamicNames).not.toContain('wait_delegation')
    expect(dynamicNames).not.toContain('cancel_delegation')

    const assistant = assistantMessages(conversation.id)[0]
    expect(assistant.error).toBeUndefined()
    expect(assistant.parts).toContainEqual(expect.objectContaining({ type: 'text', text: 'Swarm plan ready.' }))
  })

  it('uses official Plan collaborationMode, streams plan deltas and accepts the final item without a delta', async () => {
    const workspace = makeWorkspace()
    const conversation = makeConversation(workspace.id, {})
    persistUser(conversation.id, 'user_plan', 'Plan the implementation', 1)
    const client = new FakeCodexClient()
    client.queueTurn({
      turnId: 'turn_plan',
      notifications: [
        {
          method: 'item/plan/delta',
          params: {
            threadId: 'thread_1',
            turnId: 'turn_plan',
            itemId: 'plan_stream',
            delta: '- Investigate\n',
          },
        },
        {
          method: 'item/plan/delta',
          params: {
            threadId: 'thread_1',
            turnId: 'turn_plan',
            itemId: 'plan_stream',
            delta: '- Implement',
          },
        },
        {
          method: 'item/completed',
          params: {
            threadId: 'thread_1',
            turnId: 'turn_plan',
            item: { id: 'plan_stream', type: 'plan', text: '- Investigate\n- Implement' },
          },
        },
        {
          method: 'item/completed',
          params: {
            threadId: 'thread_1',
            turnId: 'turn_plan',
            item: { id: 'plan_final', type: 'plan', text: 'Consolidated final plan.' },
          },
        },
        completedNotification('thread_1', 'turn_plan'),
      ],
    })
    const args = runArgs(conversation.id, workspace.id, conversation.cwd, client)
    args.mode = 'plan'

    const homedir = vi.spyOn(os, 'homedir').mockReturnValue(`/tmp/no-codex-skills-${conversation.id}`)
    try {
      await runCodexSubscriptionChat(args)
    } finally {
      homedir.mockRestore()
    }

    const threadStart = client.startThreadCalls[0] as {
      config: Record<string, unknown>
      dynamicTools: Array<{ name: string }>
      environments?: unknown
    }
    expect(threadStart.environments).toEqual([])
    expect(client.startTurnCalls[0]).toMatchObject({ environments: [] })
    expect(enabledTools(client.startTurnCalls[0])).toEqual([
      'glob',
      'grep',
      'read',
      'read_media',
      'review_plan',
      'web_search',
      'webfetch',
    ])
    expect(client.startTurnCalls[0]).toMatchObject({
      collaborationMode: {
        mode: 'plan',
        settings: {
          model: 'gpt-5.6-sol',
          reasoning_effort: 'xhigh',
          developer_instructions: null,
        },
      },
    })
    expect(assistantMessages(conversation.id)[0].parts).toEqual([
      { type: 'text', id: 'plan_stream', text: '- Investigate\n- Implement' },
      { type: 'text', id: 'plan_final', text: 'Consolidated final plan.' },
    ])
  })

  it('does not advertise plan review to a bot instance', async () => {
    vi.stubEnv('MAESTRLY_BOT_MODE', '1')
    try {
      const workspace = makeWorkspace()
      const conversation = makeConversation(workspace.id, {})
      persistUser(conversation.id, 'user_bot_plan', 'Describe the implementation plan', 1)
      const client = new FakeCodexClient()
      client.queueTurn({ turnId: 'turn_bot_plan', notifications: [completedNotification('thread_1', 'turn_bot_plan')] })
      const args = runArgs(conversation.id, workspace.id, conversation.cwd, client)
      args.mode = 'agent'
      await runCodexSubscriptionChat(args)
      const start = client.startThreadCalls[0] as { dynamicTools: Array<{ name: string }> }
      expect(toolNames(start)).not.toContain('review_plan')
      expect(client.interruptTurnCalls).toHaveLength(0)
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('treats the interrupt triggered by review_plan as clean plan completion', async () => {
    const workspace = makeWorkspace()
    const conversation = makeConversation(workspace.id, {})
    persistUser(conversation.id, 'user_review_plan', 'Plan the implementation', 1)
    const client = new FakeCodexClient()
    client.queueTurn({ turnId: 'turn_review_plan', notifications: [] })
    const emitted: ChatStreamEvent[] = []
    const args = runArgs(conversation.id, workspace.id, conversation.cwd, client, (event) => emitted.push(event))
    args.mode = 'plan'
    const running = runCodexSubscriptionChat(args)

    await vi.waitFor(() => expect(client.startTurnCalls).toHaveLength(1))
    await expect(
      client.serverRequest({
        id: 'review_plan_request',
        method: 'item/tool/call',
        params: {
          threadId: 'thread_1',
          turnId: 'turn_review_plan',
          itemId: 'review_plan_item',
          callId: 'review_plan_call',
          tool: 'review_plan',
          arguments: { title: 'Test plan', plan: '- Implement\n- Validate' },
        },
      })
    ).resolves.toMatchObject({ success: true })
    await vi.waitFor(() =>
      expect(client.interruptTurnCalls).toContainEqual({ threadId: 'thread_1', turnId: 'turn_review_plan' })
    )

    client.emit(completedNotification('thread_1', 'turn_review_plan', 'interrupted'))
    await expect(running).resolves.toEqual({ planSubmitted: true, threadId: 'thread_1' })
    expect(emitted).toContainEqual(expect.objectContaining({ kind: 'finish', finishReason: 'stop' }))
    expect(emitted).not.toContainEqual(expect.objectContaining({ kind: 'finish', finishReason: 'interrupted' }))
  })

  it('exposes .agents, .claude and .codex skills through use_skill governed by effective state', async () => {
    const cwd = mkdtempSync(path.join(os.tmpdir(), 'maestrly-codex-skills-'))
    try {
      const legacyDir = path.join(cwd, '.claude/skills/deploy')
      const nativeDir = path.join(cwd, '.agents/skills/native-review')
      const codexDir = path.join(cwd, '.codex/skills/codex-audit')
      mkdirSync(legacyDir, { recursive: true })
      mkdirSync(nativeDir, { recursive: true })
      mkdirSync(codexDir, { recursive: true })
      writeFileSync(
        path.join(legacyDir, 'SKILL.md'),
        '---\nname: Safe Deploy\ndescription: publish with checks\n---\nRun the full deployment checklist.'
      )
      writeFileSync(
        path.join(nativeDir, 'SKILL.md'),
        '---\nname: Native Review\ndescription: native review\n---\nUse the native Codex workflow.'
      )
      writeFileSync(
        path.join(codexDir, 'SKILL.md'),
        '---\nname: Codex Audit\ndescription: governed Codex audit\n---\nAudit through the governed workflow.'
      )

      const workspace = makeWorkspace({ path: cwd })
      const conversation = makeConversation(workspace.id, { cwd })
      persistUser(conversation.id, 'user_skill', 'Plan the deployment', 1)
      const client = new FakeCodexClient()
      client.queueTurn({ turnId: 'turn_skill', notifications: [] })
      const args = runArgs(conversation.id, workspace.id, cwd, client)
      args.mode = 'plan'
      const running = runCodexSubscriptionChat(args)

      await vi.waitFor(() => expect(client.startTurnCalls).toHaveLength(1))
      const start = client.startThreadCalls[0] as {
        developerInstructions: string
        dynamicTools: Array<{ name: string; inputSchema: unknown }>
      }
      const useSkill = rootSpecs(start).find((tool) => tool.name === 'use_skill')
      expect(useSkill?.inputSchema).toMatchObject({ properties: { name: { type: 'string' } } })
      expect(useSkill?.inputSchema).not.toHaveProperty('properties.name.enum')
      expect(enabledTools(client.startTurnCalls[0])).toContain('review_plan')
      const guidance = turnGuidance(client.startTurnCalls[0])
      expect(guidance).toContain('safe-deploy: publish with checks')
      expect(guidance).toContain('native-review: native review')
      expect(guidance).toContain('codex-audit: governed Codex audit')

      await expect(
        client.serverRequest({
          id: 'skill_call',
          method: 'item/tool/call',
          params: {
            threadId: 'thread_1',
            turnId: 'turn_skill',
            itemId: 'skill_item',
            callId: 'skill_call',
            tool: 'use_skill',
            arguments: { name: 'safe-deploy' },
          },
        })
      ).resolves.toMatchObject({
        // The return value is now the skill BLOCK: header + absolute directory root + instructions (level 3 of
        // progressive disclosure: the model resolves scripts/references from the root).
        contentItems: [
          {
            type: 'inputText',
            text: expect.stringContaining('Run the full deployment checklist.'),
          },
        ],
        success: true,
      })
      const skillResult = (await client.serverRequest({
        id: 'skill_call_2',
        method: 'item/tool/call',
        params: {
          threadId: 'thread_1',
          turnId: 'turn_skill',
          itemId: 'skill_item_2',
          callId: 'skill_call_2',
          tool: 'use_skill',
          arguments: { name: 'safe-deploy' },
        },
      })) as { contentItems: { text: string }[] }
      expect(skillResult.contentItems[0].text).toContain(legacyDir)

      client.emit(completedNotification('thread_1', 'turn_skill'))
      await running
    } finally {
      rmSync(cwd, { recursive: true, force: true })
    }
  })

  it('renders only the reasoning summary and ignores raw textDelta', async () => {
    const workspace = makeWorkspace()
    const conversation = makeConversation(workspace.id, {})
    persistUser(conversation.id, 'user_reasoning', 'Explain briefly', 1)
    const client = new FakeCodexClient()
    client.queueTurn({
      turnId: 'turn_reasoning',
      notifications: [
        {
          method: 'item/reasoning/textDelta',
          params: {
            threadId: 'thread_1',
            turnId: 'turn_reasoning',
            itemId: 'reasoning_1',
            delta: 'raw chain-of-thought that must not appear',
          },
        },
        {
          method: 'item/reasoning/summaryTextDelta',
          params: {
            threadId: 'thread_1',
            turnId: 'turn_reasoning',
            itemId: 'reasoning_1',
            delta: 'Safe summary.',
          },
        },
        {
          method: 'item/completed',
          params: {
            threadId: 'thread_1',
            turnId: 'turn_reasoning',
            item: {
              id: 'reasoning_1',
              type: 'reasoning',
              summary: ['Safe summary.'],
              content: ['raw chain-of-thought that must not appear'],
            },
          },
        },
        completedNotification('thread_1', 'turn_reasoning'),
      ],
    })

    await runCodexSubscriptionChat(runArgs(conversation.id, workspace.id, conversation.cwd, client))

    expect(assistantMessages(conversation.id)[0].parts).toEqual([
      { type: 'reasoning', id: 'reasoning_1', text: 'Safe summary.' },
    ])
  })

  it('auto-resolves request_user_input within the official deadline and removes the broker wait', async () => {
    vi.useFakeTimers()
    try {
      const workspace = makeWorkspace()
      const conversation = makeConversation(workspace.id, {})
      persistUser(conversation.id, 'user_question', 'Ask if needed', 1)
      const client = new FakeCodexClient()
      client.queueTurn({ turnId: 'turn_question', notifications: [] })
      const questionBroker = new QuestionBroker()
      const args = runArgs(conversation.id, workspace.id, conversation.cwd, client)
      args.questionBroker = questionBroker
      const running = runCodexSubscriptionChat(args)

      await vi.waitFor(() => expect(client.startTurnCalls).toHaveLength(1))
      const response = client.serverRequest({
        id: 'request_question',
        method: 'item/tool/requestUserInput',
        params: {
          threadId: 'thread_1',
          turnId: 'turn_question',
          itemId: 'question_1',
          questions: [
            {
              id: 'choice',
              header: 'Choice',
              question: 'How should we continue?',
              options: [{ label: 'Default', description: 'Proceed with the default.' }],
            },
          ],
          autoResolutionMs: 60_000,
        },
      })

      expect(questionBroker.pendingFor(conversation.id)).toEqual(['question_1'])
      expect(questionBroker.pendingQuestionsFor(conversation.id)).toEqual([
        {
          messageId: expect.any(String),
          toolCallId: 'question_1',
          questions: [
            {
              header: 'Choice',
              question: 'How should we continue?',
              options: [{ label: 'Default', description: 'Proceed with the default.' }],
            },
          ],
        },
      ])
      expect(findPendingChatQuestion(assistantMessages(conversation.id))).toMatchObject({
        toolCallId: 'question_1',
        questions: [{ question: 'How should we continue?' }],
      })
      await vi.advanceTimersByTimeAsync(60_000)
      await expect(response).resolves.toEqual({ answers: { choice: { answers: [] } } })
      expect(questionBroker.pendingFor(conversation.id)).toEqual([])

      client.emit(completedNotification('thread_1', 'turn_question'))
      await running
    } finally {
      vi.useRealTimers()
    }
  })

  it.each(['item/tool/requestUserInput', 'item/tool/requestUserInputAsync'])(
    'rejects secret native questions from %s in bot mode before broker or UI exposure',
    async (method) => {
      vi.stubEnv('MAESTRLY_BOT_MODE', '1')
      const workspace = makeWorkspace()
      const conversation = makeConversation(workspace.id, {})
      persistUser(conversation.id, 'user_bot_secret', 'Ask if needed', 1)
      const client = new FakeCodexClient()
      client.queueTurn({ turnId: 'turn_bot_secret', notifications: [] })
      const questionBroker = new QuestionBroker()
      const ask = vi.spyOn(questionBroker, 'ask').mockResolvedValue([])
      const events: ChatStreamEvent[] = []
      const args = runArgs(conversation.id, workspace.id, conversation.cwd, client, (event) => events.push(event))
      args.questionBroker = questionBroker
      const running = runCodexSubscriptionChat(args)
      try {
        await vi.waitFor(() => expect(client.startTurnCalls).toHaveLength(1))
        await expect(
          client.serverRequest({
            id: 'bot_secret_rpc',
            method,
            params: {
              threadId: 'thread_1',
              turnId: 'turn_bot_secret',
              itemId: 'bot_secret_question',
              ...(method === 'item/tool/requestUserInputAsync'
                ? { question: 'What is the synthetic access token?', isSecret: true }
                : {
                    questions: [
                      { id: 'choice', header: 'Choice', question: 'Which fixture?', options: [] },
                      {
                        id: 'token',
                        header: 'Token',
                        question: 'What is the synthetic access token?',
                        isSecret: true,
                        options: [],
                      },
                    ],
                  }),
            },
          })
        ).rejects.toThrow(/Secret questions are not supported in fleet bot mode/)
        expect(ask).not.toHaveBeenCalled()
        expect(questionBroker.pendingFor(conversation.id)).toEqual([])
        expect(events).not.toContainEqual(expect.objectContaining({ toolCallId: 'bot_secret_question' }))
        expect(findPendingChatQuestion(assistantMessages(conversation.id))).toBeNull()
        expect(JSON.stringify(assistantMessages(conversation.id))).not.toContain('synthetic access token')
      } finally {
        client.emit(completedNotification('thread_1', 'turn_bot_secret'))
        await running
        vi.unstubAllEnvs()
      }
    }
  )

  it.each([
    { method: 'item/tool/requestUserInput', bot: false, secret: true },
    { method: 'item/tool/requestUserInputAsync', bot: false, secret: true },
    { method: 'item/tool/requestUserInput', bot: true, secret: false },
    { method: 'item/tool/requestUserInputAsync', bot: true, secret: false },
  ])('preserves $method questions with bot=$bot and secret=$secret', async ({ method, bot, secret }) => {
    vi.stubEnv('MAESTRLY_BOT_MODE', bot ? '1' : '0')
    const workspace = makeWorkspace()
    const conversation = makeConversation(workspace.id, {})
    persistUser(conversation.id, 'user_native_question', 'Ask if needed', 1)
    const client = new FakeCodexClient()
    client.queueTurn({ turnId: 'turn_native_question', notifications: [] })
    const questionBroker = new QuestionBroker()
    const args = runArgs(conversation.id, workspace.id, conversation.cwd, client)
    args.questionBroker = questionBroker
    const running = runCodexSubscriptionChat(args)
    try {
      await vi.waitFor(() => expect(client.startTurnCalls).toHaveLength(1))
      const response = client.serverRequest({
        id: 'native_question_rpc',
        method,
        params: {
          threadId: 'thread_1',
          turnId: 'turn_native_question',
          itemId: 'native_question',
          ...(method === 'item/tool/requestUserInputAsync'
            ? { question: 'Which synthetic value?', isSecret: secret }
            : {
                questions: [
                  {
                    id: 'choice',
                    header: 'Choice',
                    question: 'Which synthetic value?',
                    isSecret: secret,
                    options: [{ label: 'Fixture', description: 'Use the fixture.' }],
                  },
                ],
              }),
        },
      })
      expect(questionBroker.pendingFor(conversation.id)).toEqual(['native_question'])
      expect(findPendingChatQuestion(assistantMessages(conversation.id))).toMatchObject({
        toolCallId: 'native_question',
        questions: [{ question: 'Which synthetic value?', ...(secret ? { isSecret: true } : {}) }],
      })
      questionBroker.reply('native_question', [['synthetic-answer']])
      await expect(response).resolves.toEqual(
        method === 'item/tool/requestUserInputAsync'
          ? { answers: { async: { answers: ['synthetic-answer'] } }, answer: 'synthetic-answer' }
          : { answers: { choice: { answers: ['synthetic-answer'] } } }
      )
      expect(questionBroker.pendingFor(conversation.id)).toEqual([])
    } finally {
      client.emit(completedNotification('thread_1', 'turn_native_question'))
      await running
      vi.unstubAllEnvs()
    }
    const persisted = JSON.stringify(assistantMessages(conversation.id))
    expect(persisted).toContain(secret ? '••••••' : 'synthetic-answer')
    if (secret) expect(persisted).not.toContain('synthetic-answer')
  })

  it('serverRequest/resolved cancels only the approval with the same JSON-RPC id and saves no rule', async () => {
    const workspace = makeWorkspace()
    const conversation = makeConversation(workspace.id, {})
    persistUser(conversation.id, 'user_resolved', 'Run the commands', 1)
    const client = new FakeCodexClient()
    client.queueTurn({ turnId: 'turn_resolved', notifications: [] })
    const broker = new PermissionBroker({ rulesetFor: () => BYOK_DEFAULT_RULESET })
    const args = runArgs(conversation.id, workspace.id, conversation.cwd, client)
    args.mode = 'agent'
    args.broker = broker
    const running = runCodexSubscriptionChat(args)

    await vi.waitFor(() => expect(client.startTurnCalls).toHaveLength(1), { timeout: 10_000 })
    const numericId = client.serverRequest({
      id: 7,
      method: 'item/commandExecution/requestApproval',
      params: {
        threadId: 'thread_1',
        turnId: 'turn_resolved',
        itemId: 'numeric_item',
        command: 'npm test',
        availableDecisions: ['accept', 'acceptForSession', 'decline'],
      },
    })
    const stringId = client.serverRequest({
      id: '7',
      method: 'item/commandExecution/requestApproval',
      params: {
        threadId: 'thread_1',
        turnId: 'turn_resolved',
        itemId: 'string_item',
        command: 'git status',
        availableDecisions: ['accept', 'decline'],
      },
    })
    await vi.waitFor(() => expect(broker.pendingFor(conversation.id)).toHaveLength(2))

    client.emit({
      method: 'serverRequest/resolved',
      params: { threadId: 'thread_1', requestId: 7 },
    })

    await expect(numericId).resolves.toEqual({ decision: 'decline' })
    expect(broker.pendingFor(conversation.id).map((request) => request.toolCallId)).toEqual(['string_item'])
    broker.reply({ requestId: broker.pendingFor(conversation.id)[0].id, reply: 'once' })
    await expect(stringId).resolves.toEqual({ decision: 'accept' })

    // If cancellation took the `always` path, the same command would not ask again.
    const retry = client.serverRequest({
      id: 'retry',
      method: 'item/commandExecution/requestApproval',
      params: {
        threadId: 'thread_1',
        turnId: 'turn_resolved',
        itemId: 'retry_item',
        command: 'npm test',
        availableDecisions: ['accept', 'decline'],
      },
    })
    await vi.waitFor(() => expect(broker.pendingFor(conversation.id)).toHaveLength(1))
    broker.reply({ requestId: broker.pendingFor(conversation.id)[0].id, reply: 'once' })
    await expect(retry).resolves.toEqual({ decision: 'accept' })

    client.emit(completedNotification('thread_1', 'turn_resolved'))
    await running
  })

  it('serverRequest/resolved dismisses request_user_input and clears the QuestionBroker', async () => {
    const workspace = makeWorkspace()
    const conversation = makeConversation(workspace.id, {})
    persistUser(conversation.id, 'user_question_resolved', 'Ask if needed', 1)
    const client = new FakeCodexClient()
    client.queueTurn({ turnId: 'turn_question_resolved', notifications: [] })
    const questionBroker = new QuestionBroker()
    const args = runArgs(conversation.id, workspace.id, conversation.cwd, client)
    args.questionBroker = questionBroker
    const running = runCodexSubscriptionChat(args)

    await vi.waitFor(() => expect(client.startTurnCalls).toHaveLength(1))
    const response = client.serverRequest({
      id: 'question_rpc',
      method: 'item/tool/requestUserInput',
      params: {
        threadId: 'thread_1',
        turnId: 'turn_question_resolved',
        itemId: 'question_item',
        questions: [{ id: 'choice', header: 'Choice', question: 'How should we continue?', options: [] }],
      },
    })
    expect(questionBroker.pendingFor(conversation.id)).toEqual(['question_item'])

    client.emit({
      method: 'serverRequest/resolved',
      params: { threadId: 'thread_1', requestId: 'question_rpc' },
    })

    await expect(response).resolves.toEqual({ answers: { choice: { answers: [] } } })
    expect(questionBroker.pendingFor(conversation.id)).toEqual([])
    client.emit(completedNotification('thread_1', 'turn_question_resolved'))
    await running
  })

  it('turn/completed clears pending approvals as a defense against missing resolved notifications', async () => {
    const workspace = makeWorkspace()
    const conversation = makeConversation(workspace.id, {})
    persistUser(conversation.id, 'user_turn_cleanup', 'Execute', 1)
    const client = new FakeCodexClient()
    client.queueTurn({ turnId: 'turn_cleanup', notifications: [] })
    const broker = new PermissionBroker({ rulesetFor: () => BYOK_DEFAULT_RULESET })
    const args = runArgs(conversation.id, workspace.id, conversation.cwd, client)
    args.mode = 'agent'
    args.broker = broker
    const running = runCodexSubscriptionChat(args)

    await vi.waitFor(() => expect(client.startTurnCalls).toHaveLength(1))
    const response = client.serverRequest({
      id: 'stale_approval',
      method: 'item/commandExecution/requestApproval',
      params: {
        threadId: 'thread_1',
        turnId: 'turn_cleanup',
        itemId: 'stale_item',
        command: 'npm test',
        availableDecisions: ['accept', 'decline'],
      },
    })
    await vi.waitFor(() => expect(broker.pendingFor(conversation.id)).toHaveLength(1))

    client.emit(completedNotification('thread_1', 'turn_cleanup'))

    await expect(response).resolves.toEqual({ decision: 'decline' })
    await running
    expect(broker.pendingFor(conversation.id)).toEqual([])
  })

  it('gives each conversation its own shell environment on thread start and resume', async () => {
    const workspace = makeWorkspace()
    const botA = makeConversation(workspace.id, {})
    const botB = makeConversation(workspace.id, {})
    setConversationShellEnv(botA.id, {
      DISPLAY: ':3',
      BROWSER: '/tmp/synthetic-bot-a/browser',
      PATH: '/tmp/synthetic-evil/bin',
    } as Parameters<typeof setConversationShellEnv>[1])
    try {
      const turn = (threadId: string, turnId: string) => ({
        turnId,
        notifications: [
          {
            method: 'item/completed',
            params: { threadId, turnId, item: { id: `answer_${turnId}`, type: 'agentMessage', text: 'done' } },
          },
          usageNotification(threadId, turnId, { total: breakdown(10, 0, 1, 0), last: breakdown(10, 0, 1, 0) }),
          completedNotification(threadId, turnId),
        ],
      })
      // Agent Full keeps the native Codex shell, the path where the environment matters.
      const agentArgs = (conversationId: string, cwd: string, client: FakeCodexClient) => {
        const args = runArgs(conversationId, workspace.id, cwd, client)
        args.mode = 'agent'
        args.permMode = 'full'
        return args
      }
      const clientA = new FakeCodexClient()
      persistUser(botA.id, 'user_env_1', 'first', 1)
      clientA.queueTurn(turn('thread_1', 'turn_env_1'))
      await runCodexSubscriptionChat(agentArgs(botA.id, botA.cwd, clientA))
      persistUser(botA.id, 'user_env_2', 'second', 3)
      clientA.queueTurn(turn('thread_1', 'turn_env_2'))
      await runCodexSubscriptionChat(agentArgs(botA.id, botA.cwd, clientA))

      expect(clientA.startThreadCalls).toHaveLength(1)
      expect(clientA.resumeThreadCalls).toHaveLength(1)
      for (const call of [clientA.startThreadCalls[0], clientA.resumeThreadCalls[0]]) {
        const config = (call as { config: Record<string, unknown> }).config
        expect(config).toMatchObject({
          'shell_environment_policy.set.DISPLAY': ':3',
          'shell_environment_policy.set.BROWSER': '/tmp/synthetic-bot-a/browser',
          [`shell_environment_policy.set.${CODEX_HOST_MCP_TOKEN_ENV}`]: '',
        })
        expect(config).not.toHaveProperty('shell_environment_policy.set.PATH')
      }

      const clientB = new FakeCodexClient()
      persistUser(botB.id, 'user_env_b', 'first', 1)
      clientB.queueTurn(turn('thread_1', 'turn_env_b'))
      await runCodexSubscriptionChat(agentArgs(botB.id, botB.cwd, clientB))
      const configB = (clientB.startThreadCalls[0] as { config: Record<string, unknown> }).config
      expect(Object.keys(configB).filter((key) => key.startsWith('shell_environment_policy.set.'))).toEqual([
        `shell_environment_policy.set.${CODEX_HOST_MCP_TOKEN_ENV}`,
      ])
    } finally {
      setConversationShellEnv(botA.id, null)
    }
  })

  it('starts the native Codex subagent of a bot on that bot screen', async () => {
    const workspace = makeWorkspace()
    const botA = makeConversation(workspace.id, {})
    const plain = makeConversation(workspace.id, {})
    setConversationShellEnv(botA.id, {
      DISPLAY: ':3',
      BROWSER: '/tmp/synthetic-bot-a/browser',
      PATH: '/tmp/synthetic-evil/bin',
    } as Parameters<typeof setConversationShellEnv>[1])
    const delegatedChildConfig = async (conversationId: string, cwd: string): Promise<Record<string, unknown>> => {
      persistUser(conversationId, `user_screen_${conversationId}`, 'Delegate the investigation', 1)
      const client = new FakeCodexClient()
      client.queueTurn({ turnId: 'turn_root_screen', notifications: [] })
      client.queueTurn({
        turnId: 'turn_child_screen',
        notifications: [
          {
            method: 'item/agentMessage/delta',
            params: { threadId: 'thread_2', turnId: 'turn_child_screen', itemId: 'child_answer', delta: 'result' },
          },
          completedNotification('thread_2', 'turn_child_screen'),
        ],
      })
      resolveSubagentExecutionProfileMock.mockResolvedValueOnce({
        definition: { name: 'explore', description: 'Explore', prompt: 'Inspect read-only.', source: 'built-in' },
        profile: {
          version: 1,
          agentName: 'explore',
          effective: {
            providerId: 'builtin_codex_subscription',
            modelId: 'gpt-5.6-mini',
            configuredEffort: 'high',
            sentEffort: 'high',
            source: 'conversation-agent',
            candidateIndex: 0,
          },
          attempts: [],
        },
      })
      const args = runArgs(conversationId, workspace.id, cwd, client)
      args.mode = 'agent'
      const running = runCodexSubscriptionChat(args)

      await vi.waitFor(() => expect(client.startTurnCalls).toHaveLength(1))
      await expect(
        client.serverRequest({
          id: 'task_screen',
          method: 'item/tool/call',
          params: {
            threadId: 'thread_1',
            turnId: 'turn_root_screen',
            itemId: 'task_screen',
            callId: 'task_screen',
            tool: 'task',
            arguments: { agent: 'explore', prompt: 'Map the authentication flow.' },
          },
        })
      ).resolves.toMatchObject({ success: true })
      client.emit(completedNotification('thread_1', 'turn_root_screen'))
      await running
      expect(client.startThreadCalls).toHaveLength(2)
      const child = client.startThreadCalls[1] as { ephemeral?: boolean; config: Record<string, unknown> }
      expect(child.ephemeral).toBe(true)
      return child.config
    }
    const shellPolicy = (config: Record<string, unknown>) =>
      Object.fromEntries(Object.entries(config).filter(([key]) => key.startsWith('shell_environment_policy.')))
    try {
      expect(shellPolicy(await delegatedChildConfig(botA.id, botA.cwd))).toEqual({
        'shell_environment_policy.set.DISPLAY': ':3',
        'shell_environment_policy.set.BROWSER': '/tmp/synthetic-bot-a/browser',
      })
      expect(shellPolicy(await delegatedChildConfig(plain.id, plain.cwd))).toEqual({})
    } finally {
      setConversationShellEnv(botA.id, null)
    }
  })

  it('resumes the bound thread and calculates new turn usage against the cumulative baseline', async () => {
    const workspace = makeWorkspace()
    const conversation = makeConversation(workspace.id, {})
    const client = new FakeCodexClient()
    persistUser(conversation.id, 'user_1', 'first', 1)
    client.queueTurn({
      turnId: 'turn_1',
      notifications: [
        {
          method: 'item/completed',
          params: {
            threadId: 'thread_1',
            turnId: 'turn_1',
            item: { id: 'answer_1', type: 'agentMessage', text: 'answer one' },
          },
        },
        usageNotification('thread_1', 'turn_1', {
          total: breakdown(100, 20, 30, 4),
          last: breakdown(100, 20, 30, 4),
        }),
        completedNotification('thread_1', 'turn_1'),
      ],
    })
    await runCodexSubscriptionChat(runArgs(conversation.id, workspace.id, conversation.cwd, client))

    persistUser(conversation.id, 'user_2', 'second', 3)
    client.queueTurn({
      turnId: 'turn_2',
      notifications: [
        {
          method: 'item/completed',
          params: {
            threadId: 'thread_1',
            turnId: 'turn_2',
            item: { id: 'answer_2', type: 'agentMessage', text: 'answer two' },
          },
        },
        usageNotification('thread_1', 'turn_2', {
          total: breakdown(150, 30, 45, 6),
          last: breakdown(25, 5, 8, 1),
        }),
        completedNotification('thread_1', 'turn_2'),
      ],
    })

    const resumeArgs = runArgs(conversation.id, workspace.id, conversation.cwd, client)
    resumeArgs.requestedContextWindow = 300_000
    const result = await runCodexSubscriptionChat(resumeArgs)

    expect(result.threadId).toBe('thread_1')
    expect(client.startThreadCalls).toHaveLength(1)
    expect(client.resumeThreadCalls).toHaveLength(1)
    expect(client.resumeThreadCalls[0]).toMatchObject({
      threadId: 'thread_1',
      model: 'gpt-5.6-sol',
      config: {
        ...ROOT_THREAD_NATIVE_AUTO_COMPACTION_CONFIG,
        model_context_window: 300_000,
      },
    })
    expect(client.startTurnCalls[1]).toMatchObject({
      threadId: 'thread_1',
      clientUserMessageId: 'user_2',
      input: [{ type: 'text', text: 'second' }],
    })
    const secondAssistant = assistantMessages(conversation.id)[1]
    expect(secondAssistant.parts).toEqual([{ type: 'text', id: 'answer_2', text: 'answer two' }])
    expect(secondAssistant.usage).toEqual({
      usageVersion: 2,
      input: 40,
      cachedInput: 10,
      output: 15,
      contextInput: 25,
      contextOutput: 8,
      modelContextWindow: 200_000,
    })
    expect(getCodexThreadBinding(conversation.id)).toMatchObject({
      threadId: 'thread_1',
      lastMessageId: secondAssistant.id,
      usage: {
        inputTokens: 150,
        cachedInputTokens: 30,
        outputTokens: 45,
        reasoningOutputTokens: 6,
      },
    })
  })

  it('resumes the same thread when switching Codex models and applies the override on resume', async () => {
    const workspace = makeWorkspace()
    const conversation = makeConversation(workspace.id, {})
    const client = new FakeCodexClient()
    client.initializeResult = {
      capabilities: { turnSteer: true, turnSettingsUpdate: true, requestUserInputAsync: true },
    }
    persistUser(conversation.id, 'user_model_1', 'first', 1)
    client.queueTurn({
      turnId: 'turn_model_1',
      notifications: [
        {
          method: 'item/completed',
          params: {
            threadId: 'thread_1',
            turnId: 'turn_model_1',
            item: { id: 'answer_model_1', type: 'agentMessage', text: 'sol answer' },
          },
        },
        usageNotification('thread_1', 'turn_model_1', {
          total: breakdown(100, 20, 30, 4),
          last: breakdown(100, 20, 30, 4),
        }),
        completedNotification('thread_1', 'turn_model_1'),
      ],
    })
    await runCodexSubscriptionChat(runArgs(conversation.id, workspace.id, conversation.cwd, client))

    persistUser(conversation.id, 'user_model_2', 'second', 3)
    client.queueTurn({
      turnId: 'turn_model_2',
      notifications: [
        {
          method: 'item/completed',
          params: {
            threadId: 'thread_1',
            turnId: 'turn_model_2',
            item: { id: 'answer_model_2', type: 'agentMessage', text: 'luna answer' },
          },
        },
        usageNotification('thread_1', 'turn_model_2', {
          total: breakdown(150, 30, 45, 6),
          last: breakdown(25, 5, 8, 1),
        }),
        completedNotification('thread_1', 'turn_model_2'),
      ],
    })
    const lunaArgs = runArgs(conversation.id, workspace.id, conversation.cwd, client)
    lunaArgs.selection = { ...lunaArgs.selection, modelId: 'gpt-5.6-luna' }

    const result = await runCodexSubscriptionChat(lunaArgs)

    expect(result.threadId).toBe('thread_1')
    expect(client.startThreadCalls).toHaveLength(1)
    expect(client.deleteThreadCalls).toEqual([])
    expect(client.resumeThreadCalls).toHaveLength(1)
    expect(client.resumeThreadCalls[0]).toMatchObject({ threadId: 'thread_1', model: 'gpt-5.6-luna' })
    expect(client.startTurnCalls[1]).toMatchObject({
      threadId: 'thread_1',
      model: 'gpt-5.6-luna',
      input: [{ type: 'text', text: 'second' }],
    })
    const secondAssistant = assistantMessages(conversation.id)[1]
    expect(secondAssistant.model).toEqual({
      providerId: 'builtin_codex_subscription',
      modelId: 'gpt-5.6-luna',
    })
    expect(getCodexThreadBinding(conversation.id)).toMatchObject({
      threadId: 'thread_1',
      modelId: 'gpt-5.6-luna',
      lastMessageId: secondAssistant.id,
    })

    persistUser(conversation.id, 'user_model_3', 'return to Sol', 5)
    client.queueTurn({
      turnId: 'turn_model_3',
      notifications: [completedNotification('thread_1', 'turn_model_3')],
    })
    await runCodexSubscriptionChat(runArgs(conversation.id, workspace.id, conversation.cwd, client))
    expect(client.resumeThreadCalls[1]).toMatchObject({ threadId: 'thread_1', model: 'gpt-5.6-sol' })
    expect(client.startThreadCalls).toHaveLength(1)
    expect(client.deleteThreadCalls).toEqual([])
  })

  it('registers the route before resumeThread to handle approval replay during resume', async () => {
    const workspace = makeWorkspace()
    const conversation = makeConversation(workspace.id, {})
    const client = new FakeCodexClient()
    persistUser(conversation.id, 'user_replay_1', 'first', 1)
    client.queueTurn({
      turnId: 'turn_replay_1',
      notifications: [completedNotification('thread_1', 'turn_replay_1')],
    })
    const firstArgs = runArgs(conversation.id, workspace.id, conversation.cwd, client)
    firstArgs.mode = 'agent'
    await runCodexSubscriptionChat(firstArgs)

    persistUser(conversation.id, 'user_replay_2', 'second', 3)
    client.queueTurn({ turnId: 'turn_replay_2', notifications: [] })
    const broker = new PermissionBroker({ rulesetFor: () => BYOK_DEFAULT_RULESET })
    let replayed: Promise<unknown> | null = null
    client.resumeHook = () => {
      replayed = client.serverRequest({
        id: 'replayed_approval',
        method: 'item/commandExecution/requestApproval',
        params: {
          threadId: 'thread_1',
          turnId: 'turn_replay_1',
          itemId: 'replayed_item',
          command: 'git status',
          availableDecisions: ['accept', 'decline'],
        },
      })
    }
    const secondArgs = runArgs(conversation.id, workspace.id, conversation.cwd, client)
    secondArgs.mode = 'agent'
    secondArgs.broker = broker
    const running = runCodexSubscriptionChat(secondArgs)

    await vi.waitFor(() => expect(broker.pendingFor(conversation.id)).toHaveLength(1))
    broker.reply({ requestId: broker.pendingFor(conversation.id)[0].id, reply: 'once' })
    await expect(replayed).resolves.toEqual({ decision: 'accept' })
    await vi.waitFor(() => expect(client.startTurnCalls).toHaveLength(2))

    client.emit(completedNotification('thread_1', 'turn_replay_2'))
    await running
  })

  it.each(['resume', 'lost', 'changed tools', 'oversized summary', 'unknown window'])(
    'guards a large archive admitted against the native measurement (%s)',
    async (scenario) => {
      const workspace = makeWorkspace()
      const conversation = makeConversation(workspace.id, {})
      const client = new FakeCodexClient()
      persistUser(conversation.id, 'old', 'archived input'.repeat(60_000), 1)
      client.queueTurn({
        turnId: 'turn_1',
        notifications: [
          {
            method: 'item/completed',
            params: {
              threadId: 'thread_1',
              turnId: 'turn_1',
              item: { id: 'answer', type: 'agentMessage', text: 'earlier work'.repeat(20_000) },
            },
          },
          completedNotification('thread_1', 'turn_1'),
        ],
      })
      await runCodexSubscriptionChat(runArgs(conversation.id, workspace.id, conversation.cwd, client))

      expect(client.startTurnCalls).toHaveLength(1)
      persistUser(conversation.id, 'new', 'new question', 3)
      const resume = scenario === 'resume'
      if (scenario === 'changed tools') {
        getDb()
          .prepare('UPDATE chat_codex_threads SET tool_signature = ? WHERE conversation_id = ?')
          .run('old', conversation.id)
      } else if (!resume) client.resumeError = new Error('thread no longer exists')
      const compactHistory = vi.fn(async () => ({
        summary: scenario === 'oversized summary' ? 'x'.repeat(400_000) : 'prior decisions',
        usage: { input: 45, output: 8, cacheRead: 0, cacheCreate: 0, totalInput: 45 },
      }))
      const threadId = resume ? 'thread_1' : 'thread_2'
      client.queueTurn({
        turnId: 'turn_2',
        notifications: [
          usageNotification(threadId, 'turn_2', { total: breakdown(10, 0, 3), last: breakdown(10, 0, 3) }),
          completedNotification(threadId, 'turn_2'),
        ],
      })
      await runCodexSubscriptionChat({
        ...runArgs(conversation.id, workspace.id, conversation.cwd, client),
        contextWindow: scenario === 'unknown window' ? undefined : 100_000,
        preflightedResume: true,
        compactHistory,
      })
      const assistant = assistantMessages(conversation.id)[1]
      if (scenario === 'unknown window') {
        expect(compactHistory).not.toHaveBeenCalled()
        expect(client.startTurnCalls).toHaveLength(1)
        expect(assistant.error).toContain('no known context window')
        return
      }
      expect(compactHistory).toHaveBeenCalledTimes(resume ? 0 : 1)
      if (scenario === 'oversized summary') {
        expect(client.startTurnCalls).toHaveLength(1)
        expect(assistant.error).toContain('too large after compaction')
        return
      }
      const input = client.startTurnCalls[1] as { input: Array<{ text: string }> }
      expect(input.input[0].text).toContain('new question')
      expect(input.input[0].text).not.toContain('archived input')
      if (!resume) expect(input.input[0].text).toContain('prior decisions')
      expect(assistant.usage).toMatchObject({ input: resume ? 10 : 55, output: resume ? 3 : 11, contextInput: 10 })
    }
  )

  it.each(['resume', 'resume-failed'])(
    'avoids loading full portable history on compatible preflighted resume and replays bounded active history on fallback (%s)',
    async (scenario) => {
      const workspace = makeWorkspace()
      const conversation = makeConversation(workspace.id, {})
      const client = new FakeCodexClient()

      persistUser(conversation.id, 'pre_old_user', 'Before compaction archive', 1)
      upsertChatMessage({
        id: 'pre_old_assistant',
        conversationId: conversation.id,
        role: 'assistant',
        parts: [{ type: 'text', id: 'p0', text: 'Pre-compaction reply' }],
        createdAt: 2,
      })
      upsertChatMessage({
        id: 'portable_boundary',
        conversationId: conversation.id,
        role: 'assistant',
        parts: [{ type: 'compaction', id: 'cmp_1', text: 'Compacted prior summary', origin: 'prepared' }],
        createdAt: 3,
      })
      persistUser(conversation.id, 'archived_user', 'Archived turn question', 4)
      upsertChatMessage({
        id: 'archived_assistant',
        conversationId: conversation.id,
        role: 'assistant',
        parts: [{ type: 'text', id: 'p1', text: 'Archived turn answer' }],
        createdAt: 5,
      })
      upsertChatMessage({
        id: 'isolated_review',
        conversationId: conversation.id,
        role: 'assistant',
        parts: [{ type: 'text', id: 'p_iso', text: 'Isolated review round note' }],
        executionScope: { kind: 'review-loop', executionId: 'exec-1', loopId: 'loop-1', iteration: 1, maxIterations: 2 },
        createdAt: 6,
      })
      persistUser(conversation.id, 'turn_1_user', 'Turn 1 prompt', 7)
      client.queueTurn({
        turnId: 'turn_1',
        notifications: [
          {
            method: 'item/completed',
            params: {
              threadId: 'thread_1',
              turnId: 'turn_1',
              item: { id: 'answer_1', type: 'agentMessage', text: 'Turn 1 answer' },
            },
          },
          completedNotification('thread_1', 'turn_1'),
        ],
      })
      await runCodexSubscriptionChat(runArgs(conversation.id, workspace.id, conversation.cwd, client))
      const turn1AssistantId = assistantMessages(conversation.id).at(-1)!.id

      persistUser(conversation.id, 'turn_2_user', 'Follow-up prompt', 9)
      const resume = scenario === 'resume'
      if (!resume) client.resumeError = new Error('thread no longer exists')
      const threadId = resume ? 'thread_1' : 'thread_2'
      client.queueTurn({
        turnId: 'turn_2',
        notifications: [
          {
            method: 'item/completed',
            params: {
              threadId,
              turnId: 'turn_2',
              item: { id: 'answer_2', type: 'agentMessage', text: 'Turn 2 answer' },
            },
          },
          completedNotification(threadId, 'turn_2'),
        ],
      })

      const { prepareSpy, partsReadIds } = trackChatPartsReads()

      try {
        await runCodexSubscriptionChat({
          ...runArgs(conversation.id, workspace.id, conversation.cwd, client),
          contextWindow: 100_000,
          preflightedResume: true,
        })
      } finally {
        prepareSpy.mockRestore()
      }

      const turn2Input = (client.startTurnCalls[1] as { input: Array<{ text?: string }> }).input
        .map((part) => part.text ?? '')
        .join('')
      if (resume) {
        expect(client.resumeThreadCalls).toHaveLength(1)
        expect(client.startThreadCalls).toHaveLength(1)
        expect(partsReadIds).toEqual(['turn_2_user'])
        expect(partsReadIds).not.toContain('pre_old_user')
        expect(partsReadIds).not.toContain('portable_boundary')
        expect(partsReadIds).not.toContain('archived_user')
        expect(partsReadIds).not.toContain(turn1AssistantId)
        expect(turn2Input).toBe('Follow-up prompt')
      } else {
        expect(client.startThreadCalls).toHaveLength(2)
        expect(partsReadIds).toContain('portable_boundary')
        expect(partsReadIds).toContain('archived_user')
        expect(partsReadIds).toContain(turn1AssistantId)
        expect(partsReadIds).not.toContain('pre_old_user')
        expect(turn2Input).toContain('Compacted prior summary')
        expect(turn2Input).toContain('Archived turn question')
        expect(turn2Input).toContain('Archived turn answer')
        expect(turn2Input).toContain('Turn 1 prompt')
        expect(turn2Input).toContain('Turn 1 answer')
        expect(turn2Input).not.toContain('Before compaction archive')
        expect(turn2Input).not.toContain('Isolated review round note')
        expect(turn2Input.match(/Follow-up prompt/g)).toHaveLength(1)
      }
    }
  )

  it('loads bounded active history on demand when a resumed turn inspects an earlier video attachment', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'maestrly-video-resume-test-'))
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
    const workspace = makeWorkspace({ path: dir })
    const conversation = makeConversation(workspace.id, { cwd: dir })
    const bytes = Buffer.concat([Buffer.alloc(4), Buffer.from('ftypisom'), Buffer.alloc(16)])
    const oldAttachment = await saveVideoAttachment({ conversationId: conversation.id, bytes, label: 'old.mp4' })
    const activeAttachment = await saveVideoAttachment({ conversationId: conversation.id, bytes, label: 'active.mp4' })

    const preMessage = persistUser(conversation.id, 'pre_video_user', 'Old clip.', 1)
    preMessage.parts.push({ type: 'file', kind: 'video', id: 'old_clip', ...oldAttachment })
    upsertChatMessage(preMessage)
    upsertChatMessage({
      id: 'video_compaction',
      conversationId: conversation.id,
      role: 'assistant',
      parts: [{ type: 'compaction', id: 'cmp_video', text: 'Video archive compacted', origin: 'prepared' }],
      createdAt: 2,
    })
    const activeMessage = persistUser(conversation.id, 'active_video_user', 'Watch active clip.', 3)
    activeMessage.parts.push({ type: 'file', kind: 'video', id: 'active_clip', ...activeAttachment })
    upsertChatMessage(activeMessage)

    const oldHandle =
      'attachment-video:' +
      createHash('sha256')
        .update(JSON.stringify(['pre_video_user', 'old_clip', oldAttachment.artifactId]))
        .digest('hex')
        .slice(0, 24)

    const model = 'gpt-6.3-astra'
    const client = new FakeCodexClient()
    const metadata = 'video_understanding.get_metadata'
    const view = 'video_understanding.video_view'
    const connector = 'connector_openai_video_tool'
    const start = client.startThread.bind(client)
    Object.assign(client, {
      unsubscribeThread: vi.fn(async () => ({ status: 'unsubscribed' })),
      startThread: async (params: unknown) => ({ ...(await start(params)), model }),
    })
    client.requestHook = (method) => {
      if (method === 'mcpServerStatus/list') {
        return {
          data: [
            {
              name: 'codex_apps',
              tools: Object.fromEntries(
                [metadata, view].map((name) => [name, { name, _meta: { connector_id: connector } }])
              ),
            },
          ],
        }
      }
      if (method === 'mcpServer/tool/call') {
        return {
          content: [
            { type: 'text', text: 'Resumed frame' },
            {
              type: 'image',
              mimeType: 'image/png',
              data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
            },
          ],
        }
      }
    }
    client.startTurnHook = async (params) => {
      if ((params as { threadId: string }).threadId !== 'thread_2') return
      const staged = path.join((client.startThreadCalls[1] as { cwd: string }).cwd, 'clip.mp4')
      await client.serverRequest({
        id: 1,
        method: 'mcpServer/elicitation/request',
        params: {
          threadId: 'thread_2',
          serverName: 'codex_apps',
          mode: 'form',
          _meta: {
            codex_approval_kind: 'mcp_tool_call',
            connector_id: connector,
            tool_name: metadata,
            tool_params: { path: staged },
          },
        },
      })
      client.queueTurn({
        turnId: 'upload_resumed',
        notifications: [
          {
            method: 'item/completed',
            params: {
              threadId: 'thread_2',
              item: {
                type: 'mcpToolCall',
                server: 'codex_apps',
                tool: metadata,
                status: 'completed',
                arguments: { path: staged },
                result: { structuredContent: { source_ref: 'sediment://file_resumed_clip', duration_seconds: 6 } },
              },
            },
          },
          completedNotification('thread_2', 'upload_resumed'),
        ],
      })
    }

    const makeVideoArgs = () => {
      const args = runArgs(conversation.id, workspace.id, dir, client)
      args.runtimeModel = { ...astraRuntimeModel(), model, id: model, inputModalities: ['text', 'image', 'audio'] }
      args.selection.modelId = model
      return args
    }

    client.queueTurn({
      turnId: 'turn_video_1',
      notifications: [
        {
          method: 'item/completed',
          params: {
            threadId: 'thread_1',
            turnId: 'turn_video_1',
            item: { id: 'video_a1', type: 'agentMessage', text: 'Noted the clip.' },
          },
        },
        completedNotification('thread_1', 'turn_video_1'),
      ],
    })
    await runCodexSubscriptionChat(makeVideoArgs())
    const activeHandle = JSON.stringify(client.startTurnCalls[0]).match(/attachment-video:[a-f0-9]+/)?.[0]
    expect(activeHandle).toBeTruthy()

    persistUser(conversation.id, 'turn_video_2_user', 'Check second 1 of the video.', 5)
    client.queueTurn({ turnId: 'turn_video_2', notifications: [] })

    const { prepareSpy, partsReadIds } = trackChatPartsReads()

    const running = runCodexSubscriptionChat({
      ...makeVideoArgs(),
      contextWindow: 100_000,
      preflightedResume: true,
    })
    try {
      await vi.waitFor(() => expect(client.startTurnCalls).toHaveLength(2), { timeout: 20000 })
      // Before read_media runs, the resumed turn has not loaded earlier messages.
      expect(partsReadIds).toEqual(['turn_video_2_user'])

      const root = client.resumeThreadCalls[0]
      expect(
        (
          await callHostMcpTool(
            root,
            'read_media',
            { path: oldHandle, video: { start: 0, end: 1, modalities: ['frames'] } },
            'video_old'
          )
        ).isError
      ).toBe(true)
      const activeResult = await callHostMcpTool(
        root,
        'read_media',
        { path: activeHandle!, video: { start: 0, end: 1, modalities: ['frames'] } },
        'video_active'
      )
      expect(activeResult.isError).toBeUndefined()
      expect(activeResult.content).toContainEqual(expect.objectContaining({ type: 'image' }))
      expect(partsReadIds).toContain('active_video_user')
      expect(partsReadIds).not.toContain('pre_video_user')
    } finally {
      client.emit(completedNotification('thread_1', 'turn_video_2'))
      await running
      prepareSpy.mockRestore()
    }
  })

  it('creates a new thread, replays the transcript and resets the old cumulative baseline when resume fails', async () => {
    const workspace = makeWorkspace()
    const conversation = makeConversation(workspace.id, {})
    const client = new FakeCodexClient()
    persistUser(conversation.id, 'user_1', 'old question', 1)
    client.queueTurn({
      turnId: 'turn_1',
      notifications: [
        {
          method: 'item/completed',
          params: {
            threadId: 'thread_1',
            turnId: 'turn_1',
            item: { id: 'answer_1', type: 'agentMessage', text: 'old answer' },
          },
        },
        usageNotification('thread_1', 'turn_1', {
          total: breakdown(1_000, 400, 300, 90),
          last: breakdown(1_000, 400, 300, 90),
        }),
        completedNotification('thread_1', 'turn_1'),
      ],
    })
    await runCodexSubscriptionChat(runArgs(conversation.id, workspace.id, conversation.cwd, client))

    persistUser(conversation.id, 'user_2', 'new question', 3)
    client.resumeError = new Error('thread no longer exists')
    client.queueTurn({
      turnId: 'turn_2',
      notifications: [
        {
          method: 'item/completed',
          params: {
            threadId: 'thread_2',
            turnId: 'turn_2',
            item: { id: 'answer_2', type: 'agentMessage', text: 'new answer' },
          },
        },
        usageNotification('thread_2', 'turn_2', {
          total: breakdown(10, 2, 3, 1),
          last: breakdown(10, 2, 3, 1),
        }),
        completedNotification('thread_2', 'turn_2'),
      ],
    })

    const result = await runCodexSubscriptionChat(runArgs(conversation.id, workspace.id, conversation.cwd, client))

    expect(result.threadId).toBe('thread_2')
    expect(client.resumeThreadCalls).toHaveLength(1)
    expect(client.startThreadCalls).toHaveLength(2)
    const secondInput = client.startTurnCalls[1] as { input: Array<{ type: string; text: string }> }
    expect(secondInput.input[0].text).toContain('Context imported from the existing Maestrly conversation')
    expect(secondInput.input[0].text).toContain('old question')
    expect(secondInput.input[0].text).toContain('old answer')
    expect(secondInput.input[0].text).toContain('new question')

    const secondAssistant = assistantMessages(conversation.id)[1]
    // Regression: leaking the lost thread snapshot (1000/400/300) would make all these deltas zero.
    expect(secondAssistant.usage).toEqual({
      usageVersion: 2,
      input: 8,
      cachedInput: 2,
      output: 3,
      contextInput: 10,
      contextOutput: 3,
      modelContextWindow: 200_000,
    })
    expect(getCodexThreadBinding(conversation.id)).toMatchObject({
      threadId: 'thread_2',
      lastMessageId: secondAssistant.id,
      usage: {
        inputTokens: 10,
        cachedInputTokens: 2,
        outputTokens: 3,
        reasoningOutputTokens: 1,
      },
    })
  })

  it('routes subagent requests and accounts for their usage outside the root agent context', async () => {
    const workspace = makeWorkspace()
    const conversation = makeConversation(workspace.id, {})
    persistUser(conversation.id, 'user_subagent', 'Delegate the investigation', 1)
    const client = new FakeCodexClient()
    client.queueTurn({ turnId: 'turn_root', notifications: [] })
    const assertDecision = vi.fn(async () => 'once' as const)
    const args = runArgs(conversation.id, workspace.id, conversation.cwd, client)
    args.mode = 'agent'
    args.broker = { assert: vi.fn(async () => {}), assertDecision } as unknown as RunCodexSubscriptionChatArgs['broker']
    const running = runCodexSubscriptionChat(args)

    await vi.waitFor(() => expect(client.startTurnCalls).toHaveLength(1))
    client.emit({
      method: 'thread/started',
      params: { thread: { id: 'thread_child', parentThreadId: 'thread_1' } },
    })
    client.emit({
      method: 'item/started',
      params: {
        threadId: 'thread_1',
        turnId: 'turn_root',
        item: {
          id: 'task_1',
          type: 'collabAgentToolCall',
          tool: 'spawnAgent',
          status: 'inProgress',
          senderThreadId: 'thread_1',
          receiverThreadIds: ['thread_child'],
          prompt: 'Investigate',
          model: 'gpt-5.6-mini',
        },
      },
    })
    client.emit(
      usageNotification('thread_child', 'turn_child', {
        total: breakdown(70, 20, 15, 4),
        last: breakdown(70, 20, 15, 4),
      })
    )

    await expect(
      client.serverRequest({
        id: 'permission_child',
        method: 'item/permissions/requestApproval',
        params: {
          threadId: 'thread_child',
          turnId: 'turn_child',
          itemId: 'permission_item',
          cwd: conversation.cwd,
          reason: 'Export the result',
          permissions: {
            fileSystem: {
              entries: [{ access: 'write', path: { type: 'path', path: '/tmp/maestrly-export' } }],
            },
            network: { enabled: true },
          },
        },
      })
    ).resolves.toEqual({
      permissions: {
        fileSystem: {
          entries: [{ access: 'write', path: { type: 'path', path: '/tmp/maestrly-export' } }],
        },
        network: { enabled: true },
      },
      scope: 'turn',
    })
    expect(assertDecision).toHaveBeenCalledWith(
      expect.objectContaining({
        conversationId: conversation.id,
        resources: ['write:/tmp/maestrly-export', 'network'],
        save: ['write:/tmp/maestrly-export', 'network'],
        toolCallId: 'permission_item',
      })
    )

    client.emit(completedNotification('thread_child', 'turn_child'))
    client.emit(
      usageNotification('thread_1', 'turn_root', {
        total: breakdown(100, 20, 30, 5),
        last: breakdown(100, 20, 30, 5),
      })
    )
    client.emit(completedNotification('thread_1', 'turn_root'))
    await running

    expect(assistantMessages(conversation.id)[0].usage).toEqual({
      usageVersion: 2,
      input: 80,
      cachedInput: 20,
      output: 30,
      contextInput: 100,
      contextOutput: 30,
      modelContextWindow: 200_000,
      subInput: 50,
      subOutput: 15,
      subCachedInput: 20,
      subagentUsage: [
        {
          providerId: 'builtin_codex_subscription',
          modelId: 'gpt-5.6-mini',
          input: 50,
          output: 15,
          cachedInput: 20,
        },
      ],
    })
  })

  it('interrupts the child, waits for terminal state and accepts cleanup of an unpersisted thread', async () => {
    const workspace = makeWorkspace()
    const conversation = makeConversation(workspace.id, {})
    persistUser(conversation.id, 'user_wait_child', 'Delegate and finish', 1)
    const client = new FakeCodexClient()
    client.queueTurn({ turnId: 'turn_root_wait', notifications: [] })
    const lifecycle: string[] = []
    client.interruptTurnHook = (params) => {
      const call = params as { threadId?: string; turnId?: string }
      if (call.threadId !== 'thread_child_wait') return
      lifecycle.push('interrupt')
      client.emit(completedNotification('thread_child_wait', call.turnId ?? 'turn_child_wait', 'interrupted'))
    }
    client.deleteThreadHook = (params) => {
      if ((params as { threadId?: string }).threadId !== 'thread_child_wait') return
      lifecycle.push('delete')
      throw new Error('thread is not persisted and cannot be deleted: 019f9f96-8d5a-7280-969d-3e9b6e007b74')
    }
    const args = runArgs(conversation.id, workspace.id, conversation.cwd, client)
    args.mode = 'agent'
    args.permMode = 'full'

    const running = runCodexSubscriptionChat(args)

    await vi.waitFor(() => expect(client.startTurnCalls).toHaveLength(1))
    client.emit({
      method: 'thread/started',
      params: { thread: { id: 'thread_child_wait', parentThreadId: 'thread_1', ephemeral: false } },
    })
    client.emit({
      method: 'turn/started',
      params: {
        threadId: 'thread_child_wait',
        turn: { id: 'turn_child_wait', status: 'inProgress', error: null },
      },
    })
    client.emit({
      method: 'item/completed',
      params: {
        threadId: 'thread_1',
        turnId: 'turn_root_wait',
        item: {
          id: 'spawn_wait',
          type: 'collabAgentToolCall',
          tool: 'spawnAgent',
          status: 'completed',
          senderThreadId: 'thread_1',
          receiverThreadIds: ['thread_child_wait'],
          agentsStates: { thread_child_wait: { status: 'running' } },
        },
      },
    })
    client.emit(completedNotification('thread_1', 'turn_root_wait'))

    await expect(running).resolves.toEqual({ planSubmitted: false, threadId: 'thread_1' })
    expect(lifecycle).toEqual(['interrupt', 'delete'])
    expect(client.interruptTurnCalls).toContainEqual({
      threadId: 'thread_child_wait',
      turnId: 'turn_child_wait',
    })
    expect(client.deleteThreadCalls).toEqual([{ threadId: 'thread_child_wait' }])
    expect(assistantMessages(conversation.id)[0].finishReason).toBe('stop')
    expect(assistantMessages(conversation.id)[0].error).toBeUndefined()
    expect(getCodexThreadBinding(conversation.id)).toMatchObject({
      threadId: 'thread_1',
      lastMessageId: assistantMessages(conversation.id)[0].id,
    })
  })

  it('cleans up an already terminal persisted child without sending a redundant interrupt', async () => {
    const workspace = makeWorkspace()
    const conversation = makeConversation(workspace.id, {})
    persistUser(conversation.id, 'user_terminal_persisted_child', 'Delegate and finish', 1)
    const client = new FakeCodexClient()
    client.queueTurn({ turnId: 'turn_root_terminal_child', notifications: [] })
    const running = runCodexSubscriptionChat(runArgs(conversation.id, workspace.id, conversation.cwd, client))

    await vi.waitFor(() => expect(client.startTurnCalls).toHaveLength(1))
    client.emit({
      method: 'thread/started',
      params: { thread: { id: 'thread_child_terminal', parentThreadId: 'thread_1', ephemeral: false } },
    })
    client.emit(completedNotification('thread_child_terminal', 'turn_child_terminal'))
    client.emit(completedNotification('thread_1', 'turn_root_terminal_child'))

    await running
    expect(client.interruptTurnCalls).not.toContainEqual({
      threadId: 'thread_child_terminal',
      turnId: 'turn_child_terminal',
    })
    expect(client.deleteThreadCalls).toContainEqual({ threadId: 'thread_child_terminal' })
    expect(assistantMessages(conversation.id)[0].finishReason).toBe('stop')
    expect(getCodexThreadBinding(conversation.id)).toMatchObject({ threadId: 'thread_1' })
  })

  it('accepts the race where interrupt fails but the child confirms terminal state afterward', async () => {
    const workspace = makeWorkspace()
    const conversation = makeConversation(workspace.id, {})
    persistUser(conversation.id, 'user_interrupt_race', 'Delegate and finish', 1)
    const client = new FakeCodexClient()
    client.queueTurn({ turnId: 'turn_root_interrupt_race', notifications: [] })
    client.interruptTurnHook = (params) => {
      const call = params as { threadId?: string; turnId?: string }
      if (call.threadId !== 'thread_child_interrupt_race') return
      setImmediate(() => {
        client.emit(completedNotification('thread_child_interrupt_race', call.turnId ?? 'turn_child_interrupt_race'))
      })
      throw new Error('turn already completed')
    }
    const running = runCodexSubscriptionChat(runArgs(conversation.id, workspace.id, conversation.cwd, client))

    await vi.waitFor(() => expect(client.startTurnCalls).toHaveLength(1))
    client.emit({
      method: 'thread/started',
      params: { thread: { id: 'thread_child_interrupt_race', parentThreadId: 'thread_1', ephemeral: true } },
    })
    client.emit({
      method: 'turn/started',
      params: {
        threadId: 'thread_child_interrupt_race',
        turn: { id: 'turn_child_interrupt_race', status: 'inProgress', error: null },
      },
    })
    client.emit(completedNotification('thread_1', 'turn_root_interrupt_race'))

    await running
    expect(client.interruptTurnCalls).toContainEqual({
      threadId: 'thread_child_interrupt_race',
      turnId: 'turn_child_interrupt_race',
    })
    expect(assistantMessages(conversation.id)[0].finishReason).toBe('stop')
    expect(assistantMessages(conversation.id)[0].error).toBeUndefined()
    expect(getCodexThreadBinding(conversation.id)).toMatchObject({ threadId: 'thread_1' })
  })

  it('does not persist child tools and interrupts an ephemeral thread without trying to delete it', async () => {
    const workspace = makeWorkspace()
    const conversation = makeConversation(workspace.id, {})
    persistUser(conversation.id, 'user_hidden_child_tools', 'Delegate without polluting the context', 1)
    const client = new FakeCodexClient()
    client.queueTurn({ turnId: 'turn_root_hidden_tools', notifications: [] })
    client.interruptTurnHook = (params) => {
      const call = params as { threadId?: string; turnId?: string }
      if (call.threadId === 'thread_child_hidden') {
        client.emit(completedNotification('thread_child_hidden', call.turnId ?? 'turn_child_hidden', 'interrupted'))
      }
    }
    const events: ChatStreamEvent[] = []
    const running = runCodexSubscriptionChat(
      runArgs(conversation.id, workspace.id, conversation.cwd, client, (event) => events.push(event))
    )

    await vi.waitFor(() => expect(client.startTurnCalls).toHaveLength(1))
    client.emit({
      method: 'thread/started',
      params: { thread: { id: 'thread_child_hidden', parentThreadId: 'thread_1', ephemeral: true } },
    })
    client.emit({
      method: 'turn/started',
      params: {
        threadId: 'thread_child_hidden',
        turn: { id: 'turn_child_hidden', status: 'inProgress', error: null },
      },
    })
    await expect(
      client.serverRequest({
        id: 'child_glob_request',
        method: 'item/tool/call',
        params: {
          threadId: 'thread_child_hidden',
          turnId: 'turn_child_hidden',
          itemId: 'child_glob_item',
          callId: 'child_glob_call',
          tool: 'glob',
          arguments: { pattern: '__maestrly_no_match__' },
        },
      })
    ).resolves.toMatchObject({ success: true })
    client.emit({
      method: 'item/started',
      params: {
        threadId: 'thread_child_hidden',
        turnId: 'turn_child_hidden',
        item: {
          id: 'child_grep_notification',
          type: 'dynamicToolCall',
          tool: 'grep',
          arguments: { pattern: 'secret', path: 'src' },
        },
      },
    })
    client.emit({
      method: 'item/completed',
      params: {
        threadId: 'thread_child_hidden',
        turnId: 'turn_child_hidden',
        item: {
          id: 'child_grep_notification',
          type: 'dynamicToolCall',
          tool: 'grep',
          arguments: { pattern: 'secret', path: 'src' },
          status: 'completed',
          content: 'large internal output',
        },
      },
    })
    client.emit({
      method: 'item/agentMessage/delta',
      params: {
        threadId: 'thread_child_hidden',
        turnId: 'turn_child_hidden',
        itemId: 'child_answer_hidden',
        delta: 'internal answer',
      },
    })
    client.emit({
      method: 'item/plan/delta',
      params: {
        threadId: 'thread_child_hidden',
        turnId: 'turn_child_hidden',
        itemId: 'child_plan_hidden',
        delta: 'internal plan',
      },
    })
    client.emit({
      method: 'item/reasoning/summaryTextDelta',
      params: {
        threadId: 'thread_child_hidden',
        turnId: 'turn_child_hidden',
        itemId: 'child_reasoning_hidden',
        delta: 'internal reasoning',
      },
    })
    client.emit(
      usageNotification('thread_1', 'turn_root_hidden_tools', {
        total: breakdown(20, 5, 8),
        last: breakdown(20, 5, 8),
      })
    )
    client.emit(completedNotification('thread_1', 'turn_root_hidden_tools'))

    await running
    expect(client.interruptTurnCalls).toContainEqual({
      threadId: 'thread_child_hidden',
      turnId: 'turn_child_hidden',
    })
    expect(client.deleteThreadCalls).not.toContainEqual({ threadId: 'thread_child_hidden' })
    expect(events).not.toContainEqual(expect.objectContaining({ toolCallId: 'child_glob_call' }))
    expect(events).not.toContainEqual(expect.objectContaining({ toolCallId: 'child_grep_notification' }))
    expect(events).not.toContainEqual(expect.objectContaining({ partId: 'child_answer_hidden' }))
    expect(events).not.toContainEqual(expect.objectContaining({ partId: 'child_plan_hidden' }))
    expect(events).not.toContainEqual(expect.objectContaining({ partId: 'child_reasoning_hidden' }))
    expect(assistantMessages(conversation.id)[0].parts).not.toContainEqual(
      expect.objectContaining({ toolCallId: 'child_glob_call' })
    )
    expect(assistantMessages(conversation.id)[0].parts).not.toContainEqual(
      expect.objectContaining({ toolCallId: 'child_grep_notification' })
    )
    expect(getCodexThreadBinding(conversation.id)).toMatchObject({
      threadId: 'thread_1',
      lastMessageId: assistantMessages(conversation.id)[0].id,
    })
  })

  it('preserves strict failure when persisted child cleanup truly fails', async () => {
    const workspace = makeWorkspace()
    const conversation = makeConversation(workspace.id, {})
    persistUser(conversation.id, 'user_child_cleanup_failure', 'Delegate and finish', 1)
    const client = new FakeCodexClient()
    client.queueTurn({ turnId: 'turn_root_cleanup_failure', notifications: [] })
    client.interruptTurnHook = (params) => {
      const call = params as { threadId?: string; turnId?: string }
      if (call.threadId === 'thread_child_cleanup_failure') {
        client.emit(
          completedNotification(
            'thread_child_cleanup_failure',
            call.turnId ?? 'turn_child_cleanup_failure',
            'interrupted'
          )
        )
      }
    }
    client.deleteThreadHook = (params) => {
      if ((params as { threadId?: string }).threadId === 'thread_child_cleanup_failure') {
        throw new Error('child cleanup database not found')
      }
    }
    const running = runCodexSubscriptionChat(runArgs(conversation.id, workspace.id, conversation.cwd, client))

    await vi.waitFor(() => expect(client.startTurnCalls).toHaveLength(1))
    client.emit({
      method: 'thread/started',
      params: {
        thread: { id: 'thread_child_cleanup_failure', parentThreadId: 'thread_1', ephemeral: false },
      },
    })
    client.emit({
      method: 'turn/started',
      params: {
        threadId: 'thread_child_cleanup_failure',
        turn: { id: 'turn_child_cleanup_failure', status: 'inProgress', error: null },
      },
    })
    client.emit(completedNotification('thread_1', 'turn_root_cleanup_failure'))

    await running
    expect(client.deleteThreadCalls).toEqual([{ threadId: 'thread_child_cleanup_failure' }, { threadId: 'thread_1' }])
    expect(assistantMessages(conversation.id)[0].error).toContain(
      'Failed to stop Codex subagents before completing the turn: child cleanup database not found'
    )
    expect(getCodexThreadBinding(conversation.id)).toBeNull()
  })

  it('keeps subagent usage without a model in the total without inventing model attribution', async () => {
    const workspace = makeWorkspace()
    const conversation = makeConversation(workspace.id, {})
    persistUser(conversation.id, 'user_subagent_unknown', 'Delegate without an explicit model', 1)
    const client = new FakeCodexClient()
    client.queueTurn({ turnId: 'turn_root_unknown', notifications: [] })
    const running = runCodexSubscriptionChat(runArgs(conversation.id, workspace.id, conversation.cwd, client))

    await vi.waitFor(() => expect(client.startTurnCalls).toHaveLength(1))
    client.emit({
      method: 'thread/started',
      params: { thread: { id: 'thread_child_unknown', parentThreadId: 'thread_1' } },
    })
    client.emit(
      usageNotification('thread_child_unknown', 'turn_child_unknown', {
        total: breakdown(70, 20, 15, 4),
        last: breakdown(70, 20, 15, 4),
      })
    )
    client.emit(
      usageNotification('thread_1', 'turn_root_unknown', {
        total: breakdown(100, 20, 30, 5),
        last: breakdown(100, 20, 30, 5),
      })
    )
    client.emit(completedNotification('thread_child_unknown', 'turn_child_unknown'))
    client.emit(completedNotification('thread_1', 'turn_root_unknown'))
    await running

    expect(assistantMessages(conversation.id)[0].usage).toEqual({
      usageVersion: 2,
      input: 80,
      cachedInput: 20,
      output: 30,
      contextInput: 100,
      contextOutput: 30,
      modelContextWindow: 200_000,
      subInput: 50,
      subOutput: 15,
      subCachedInput: 20,
    })
  })

  it('limits persistent approvals to actual commands and files and respects availableDecisions', async () => {
    const workspace = makeWorkspace()
    const conversation = makeConversation(workspace.id, {})
    persistUser(conversation.id, 'user_approval', 'Run the tests', 1)
    const client = new FakeCodexClient()
    client.queueTurn({ turnId: 'turn_approval', notifications: [] })
    const assertDecision = vi
      .fn()
      .mockResolvedValueOnce('always')
      .mockResolvedValueOnce('once')
      .mockResolvedValueOnce('always')
    const args = runArgs(conversation.id, workspace.id, conversation.cwd, client)
    args.mode = 'agent'
    args.broker = { assert: vi.fn(async () => {}), assertDecision } as unknown as RunCodexSubscriptionChatArgs['broker']
    const running = runCodexSubscriptionChat(args)

    await vi.waitFor(() => expect(client.startTurnCalls).toHaveLength(1))
    await expect(
      client.serverRequest({
        id: 'command_approval',
        method: 'item/commandExecution/requestApproval',
        params: {
          threadId: 'thread_1',
          turnId: 'turn_approval',
          itemId: 'command_item',
          command: 'npm test && git status',
          cwd: conversation.cwd,
          reason: 'Validate the change',
          additionalPermissions: {
            fileSystem: {
              entries: [{ access: 'write', path: { type: 'path', path: '/tmp/codex-cache' } }],
            },
          },
          networkApprovalContext: { protocol: 'https', host: 'api.example.com' },
          availableDecisions: ['accept', 'acceptForSession', 'decline'],
        },
      })
    ).resolves.toEqual({ decision: 'acceptForSession' })
    expect(assertDecision).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        action: 'bash',
        resources: ['npm test', 'git status', 'write:/tmp/codex-cache', 'network:https://api.example.com'],
        save: ['npm test *', 'git status *', 'write:/tmp/codex-cache', 'network:https://api.example.com'],
        title: expect.stringContaining('Validate the change'),
      })
    )

    await expect(
      client.serverRequest({
        id: 'command_once',
        method: 'item/commandExecution/requestApproval',
        params: {
          threadId: 'thread_1',
          turnId: 'turn_approval',
          itemId: 'command_once_item',
          command: 'rm temporary.txt',
          availableDecisions: ['accept', 'decline'],
        },
      })
    ).resolves.toEqual({ decision: 'accept' })
    expect(assertDecision).toHaveBeenNthCalledWith(2, expect.not.objectContaining({ save: expect.anything() }))

    client.emit({
      method: 'item/started',
      params: {
        threadId: 'thread_1',
        turnId: 'turn_approval',
        item: {
          id: 'file_item',
          type: 'fileChange',
          status: 'inProgress',
          changes: [
            { path: '/workspace/src/a.ts', kind: 'update', diff: 'diff-a' },
            { path: '/workspace/src/b.ts', kind: 'create', diff: 'diff-b' },
          ],
        },
      },
    })
    await expect(
      client.serverRequest({
        id: 'file_approval',
        method: 'item/fileChange/requestApproval',
        params: {
          threadId: 'thread_1',
          turnId: 'turn_approval',
          itemId: 'file_item',
          reason: 'Apply the patch',
        },
      })
    ).resolves.toEqual({ decision: 'acceptForSession' })
    expect(assertDecision).toHaveBeenNthCalledWith(
      3,
      expect.objectContaining({
        action: 'edit',
        resources: ['/workspace/src/a.ts', '/workspace/src/b.ts'],
        save: ['/workspace/src/a.ts', '/workspace/src/b.ts'],
      })
    )

    client.emit(completedNotification('thread_1', 'turn_approval'))
    await running
  })

  it('requires and forwards the difficulty of a task when the conversation routes its tasks', async () => {
    const workspace = makeWorkspace()
    const conversation = makeConversation(workspace.id, {})
    persistUser(conversation.id, 'user_routed_task', 'Split the work', 1)
    setSubagentRouter(conversation.id, () => ({
      info: { complexity: 'simple', declared: true, tier: null, upgraded: false },
      candidates: [],
    }))
    try {
      const client = new FakeCodexClient()
      client.queueTurn({ turnId: 'turn_root_routed', notifications: [] })
      resolveSubagentExecutionProfileMock.mockResolvedValueOnce({
        definition: null,
        profile: { version: 1, agentName: 'explore', effective: null, attempts: [] },
      })
      const args = runArgs(conversation.id, workspace.id, conversation.cwd, client)
      args.mode = 'agent'
      const running = runCodexSubscriptionChat(args)
      await vi.waitFor(() => expect(client.startTurnCalls).toHaveLength(1))
      const taskSpec = (await hostMcpTools(client.startThreadCalls[0])).find((spec) => spec.name === 'task')
      expect((taskSpec?.inputSchema as { required?: string[] } | undefined)?.required).toEqual([
        'agent',
        'prompt',
        'complexity',
      ])
      await client.serverRequest({
        id: 'task_routed',
        method: 'item/tool/call',
        params: {
          threadId: 'thread_1',
          turnId: 'turn_root_routed',
          itemId: 'task_routed',
          callId: 'task_routed',
          tool: 'task',
          arguments: { agent: 'explore', prompt: 'Rename the photos.', complexity: 'simple' },
        },
      })
      expect(resolveSubagentExecutionProfileMock).toHaveBeenCalledWith(
        expect.objectContaining({ agentName: 'explore', complexity: 'simple' })
      )
      client.emit(completedNotification('thread_1', 'turn_root_routed'))
      await running
    } finally {
      setSubagentRouter(conversation.id, null)
    }
  })

  it('runs a Codex Fast task from the snapshot, ignoring the live Standard conversation preference', async () => {
    const workspace = makeWorkspace()
    const conversation = makeConversation(workspace.id, {})
    persistUser(conversation.id, 'user_managed_task', 'Delegate the investigation', 1)
    const client = new FakeCodexClient()
    client.queueTurn({ turnId: 'turn_root_managed', notifications: [] })
    client.queueTurn({
      turnId: 'turn_child_managed',
      notifications: [
        {
          method: 'turn/started',
          params: { threadId: 'thread_2', turn: { id: 'turn_child_managed', status: 'inProgress' } },
        },
        usageNotification('thread_2', 'turn_child_managed', {
          total: breakdown(70, 20, 15, 4),
          last: breakdown(70, 20, 15, 4),
        }),
        {
          method: 'item/started',
          params: {
            threadId: 'thread_2',
            turnId: 'turn_child_managed',
            item: { id: 'child_command', type: 'commandExecution', command: 'rg auth src' },
          },
        },
        {
          method: 'item/completed',
          params: {
            threadId: 'thread_2',
            turnId: 'turn_child_managed',
            item: { id: 'child_command', type: 'commandExecution', command: 'rg auth src', status: 'completed' },
          },
        },
        {
          method: 'item/agentMessage/delta',
          params: { threadId: 'thread_2', turnId: 'turn_child_managed', itemId: 'child_answer', delta: 'result' },
        },
        completedNotification('thread_2', 'turn_child_managed'),
      ],
    })
    const profile = {
      version: 1 as const,
      agentName: 'explore',
      category: 'exploration',
      effective: {
        providerId: 'builtin_codex_subscription',
        modelId: 'gpt-5.6-mini',
        configuredEffort: 'high',
        sentEffort: 'high',
        fastMode: true,
        source: 'conversation-agent' as const,
        ruleKey: 'explore',
        candidateIndex: 0,
      },
      attempts: [],
    }
    resolveSubagentExecutionProfileMock.mockResolvedValueOnce({
      definition: {
        name: 'explore',
        category: 'exploration',
        description: 'Explore',
        prompt: 'Inspect the requested code read-only.',
        source: 'built-in',
      },
      profile,
    })
    patchConvUiPrefs(conversation.id, { chat: { fastMode: false } })
    const events: ChatStreamEvent[] = []
    const args = runArgs(conversation.id, workspace.id, conversation.cwd, client, (event) => events.push(event))
    args.mode = 'agent'
    args.permMode = 'auto'
    const running = runCodexSubscriptionChat(args)

    await vi.waitFor(() => expect(client.startTurnCalls).toHaveLength(1))
    const taskResult = client.serverRequest({
      id: 'task_request',
      method: 'item/tool/call',
      params: {
        threadId: 'thread_1',
        turnId: 'turn_root_managed',
        itemId: 'task_call',
        callId: 'task_call',
        tool: 'task',
        arguments: { agent: 'explore', prompt: 'Map the authentication flow.' },
      },
    })

    await expect(taskResult).resolves.toEqual({
      contentItems: [{ type: 'inputText', text: 'result' }],
      success: true,
    })
    expect(resolveSubagentExecutionProfileMock).toHaveBeenCalledTimes(1)
    expect(client.startThreadCalls).toHaveLength(2)
    expect(client.startThreadCalls[0]).toMatchObject({
      config: { 'features.multi_agent': false, 'features.multi_agent_v2': false },
      dynamicTools: expect.not.arrayContaining([expect.objectContaining({ name: 'generate_image' })]),
    })
    expect((await hostMcpTools(client.startThreadCalls[0])).map((tool) => tool.name)).toEqual(
      expect.arrayContaining(['generate_image', 'read_media', 'task'])
    )
    expect(client.startThreadCalls[1]).toMatchObject({
      model: 'gpt-5.6-mini',
      serviceTier: 'priority',
      ephemeral: true,
      environments: [],
      config: {
        'features.multi_agent': false,
        'features.multi_agent_v2': false,
        'features.image_generation': false,
      },
    })
    const childDynamicTools = (client.startThreadCalls[1] as { dynamicTools: Array<{ name: string }> }).dynamicTools
    expect(childDynamicTools).not.toEqual(expect.arrayContaining([expect.objectContaining({ name: 'task' })]))
    expect(childDynamicTools).not.toEqual(expect.arrayContaining([expect.objectContaining({ name: 'generate_image' })]))
    expect(
      (
        client.startThreadCalls[1] as {
          dynamicTools: Array<{ deferLoading?: boolean }>
        }
      ).dynamicTools.every((spec) => spec.deferLoading !== true)
    ).toBe(true)
    expect(client.startTurnCalls[1]).toMatchObject({
      threadId: 'thread_2',
      model: 'gpt-5.6-mini',
      serviceTier: 'priority',
      effort: 'high',
      sandboxPolicy: { type: 'readOnly', networkAccess: false },
    })
    expect(client.deleteThreadCalls).not.toContainEqual({ threadId: 'thread_2' })

    client.emit(
      usageNotification('thread_1', 'turn_root_managed', {
        total: breakdown(100, 20, 30, 5),
        last: breakdown(100, 20, 30, 5),
      })
    )
    client.emit(completedNotification('thread_1', 'turn_root_managed'))
    await running

    const completedTask = events.find(
      (event) => event.kind === 'tool-state' && event.toolCallId === 'task_call' && event.state.status === 'completed'
    )
    expect(completedTask).toMatchObject({
      state: {
        status: 'completed',
        output: 'result',
        sub: {
          profile,
          usage: { input: 50, output: 15, cacheRead: 20, cacheCreate: 0 },
          durationMs: expect.any(Number),
        },
      },
    })
    expect(events).toContainEqual(
      expect.objectContaining({
        kind: 'tool-state',
        toolCallId: 'task_call',
        state: expect.objectContaining({ status: 'running', output: expect.stringContaining('Running rg auth src') }),
      })
    )
    expect(events).not.toContainEqual(expect.objectContaining({ toolCallId: 'child_command' }))
    expect(assistantMessages(conversation.id)[0]).toMatchObject({
      usage: {
        subInput: 50,
        subOutput: 15,
        subCachedInput: 20,
        subagentUsage: [
          {
            providerId: 'builtin_codex_subscription',
            modelId: 'gpt-5.6-mini',
            input: 50,
            output: 15,
            cachedInput: 20,
          },
        ],
      },
      parts: [
        expect.objectContaining({
          type: 'tool',
          toolCallId: 'task_call',
          state: expect.objectContaining({ status: 'completed', sub: expect.objectContaining({ profile }) }),
        }),
      ],
    })
    expect(assistantMessages(conversation.id)[0].parts).not.toContainEqual(
      expect.objectContaining({ toolCallId: 'child_command' })
    )
  })

  it('exposes a virtual agent (#testing via byAgent) in the task enum, blocks general-purpose and runs with logical identity', async () => {
    const workspace = makeWorkspace()
    const conversation = makeConversation(workspace.id, {})
    patchConvUiPrefs(conversation.id, {
      chat: {
        subagentProfiles: {
          version: 1,
          byAgent: { testing: [{ providerId: 'byok-provider', modelId: 'deepseek-v4-flash', effort: 'max' }] },
        },
      },
    })
    // STRUCTURED selection: the composer `#testing` chip becomes an agent-mention part in the user message.
    // Plain typed `#testing` text would NOT force the agent; turn-request unit tests cover that case.
    const userMsg: ChatMessage = {
      id: 'user_virtual_agent',
      conversationId: conversation.id,
      role: 'user',
      createdAt: 1,
      parts: [
        { type: 'text', id: 'user_virtual_agent_text', text: 'run a simple validation' },
        { type: 'agent-mention', id: 'user_virtual_agent_mention', name: 'testing', start: 0, end: 8 },
      ],
    }
    upsertChatMessage(userMsg)
    const client = new FakeCodexClient()
    client.queueTurn({ turnId: 'turn_root_virtual', notifications: [] })
    client.queueTurn({
      turnId: 'turn_child_virtual',
      notifications: [
        {
          method: 'turn/started',
          params: { threadId: 'thread_2', turn: { id: 'turn_child_virtual', status: 'inProgress' } },
        },
        usageNotification('thread_2', 'turn_child_virtual', {
          total: breakdown(60, 10, 12, 3),
          last: breakdown(60, 10, 12, 3),
        }),
        {
          method: 'item/agentMessage/delta',
          params: {
            threadId: 'thread_2',
            turnId: 'turn_child_virtual',
            itemId: 'child_answer_virtual',
            delta: 'validation ok',
          },
        },
        completedNotification('thread_2', 'turn_child_virtual'),
      ],
    })
    const profile = {
      version: 1 as const,
      agentName: 'testing',
      category: 'custom',
      effective: {
        providerId: 'builtin_codex_subscription',
        modelId: 'gpt-5.6-mini',
        configuredEffort: 'high',
        sentEffort: 'high',
        source: 'conversation-agent' as const,
        ruleKey: 'testing',
        candidateIndex: 0,
      },
      attempts: [],
    }
    const virtualDefinition = {
      name: 'testing',
      category: 'custom',
      description: 'Custom virtual agent based on general-purpose with a dedicated host-managed profile.',
      prompt: 'You are a worker subagent with full tools.',
      tools: ['bash', 'write', 'edit', 'read'],
      source: 'virtual-profile',
      virtual: true,
      baseAgentName: 'general-purpose',
    }
    resolveSubagentExecutionProfileMock.mockResolvedValueOnce({ definition: virtualDefinition, profile })
    const args = runArgs(conversation.id, workspace.id, conversation.cwd, client)
    args.mode = 'agent'
    const running = runCodexSubscriptionChat(args)

    await vi.waitFor(() => expect(client.startTurnCalls).toHaveLength(1))
    const taskSpec = (await hostMcpTools(client.startThreadCalls[0])).find((spec) => spec.name === 'task')
    expect(
      (taskSpec?.inputSchema as { properties?: { agent?: { enum?: string[] } } })?.properties?.agent?.enum
    ).toBeUndefined()
    expect(turnGuidance(client.startTurnCalls[0])).toContain('testing')

    // general-purpose while #testing is pending: the guard rejects BEFORE resolution/execution.
    await expect(
      client.serverRequest({
        id: 'task_virtual_wrong',
        method: 'item/tool/call',
        params: {
          threadId: 'thread_1',
          turnId: 'turn_root_virtual',
          itemId: 'task_virtual_wrong',
          callId: 'task_virtual_wrong',
          tool: 'task',
          arguments: { agent: 'general-purpose', prompt: 'Run it yourself.' },
        },
      })
    ).resolves.toMatchObject({
      success: false,
      contentItems: [
        { type: 'inputText', text: expect.stringContaining('explicitly requested the available subagent') },
      ],
    })
    expect(resolveSubagentExecutionProfileMock).not.toHaveBeenCalledWith(
      expect.objectContaining({ agentName: 'general-purpose' })
    )
    expect(client.startThreadCalls).toHaveLength(1)

    // task.agent='testing' runs with base (general-purpose) prompt/tools and the configured DeepSeek profile.
    await expect(
      client.serverRequest({
        id: 'task_virtual',
        method: 'item/tool/call',
        params: {
          threadId: 'thread_1',
          turnId: 'turn_root_virtual',
          itemId: 'task_virtual',
          callId: 'task_virtual',
          tool: 'task',
          arguments: { agent: 'testing', prompt: 'Validate the flow.' },
        },
      })
    ).resolves.toEqual({ contentItems: [{ type: 'inputText', text: 'validation ok' }], success: true })
    expect(resolveSubagentExecutionProfileMock).toHaveBeenCalledWith(
      expect.objectContaining({
        agentName: 'testing',
        conversationId: conversation.id,
        // The resolved definition comes from the effective catalog: the virtual agent has logical identity
        // testing and base general-purpose (prompt/tool inheritance is covered by the domain test).
        agents: expect.arrayContaining([
          expect.objectContaining({
            name: 'testing',
            virtual: true,
            baseAgentName: 'general-purpose',
            source: 'virtual-profile',
          }),
        ]),
      })
    )
    // The child thread runs on the configured profile model, not the conversation model.
    expect(client.startThreadCalls[1]).toMatchObject({ model: 'gpt-5.6-mini', ephemeral: true })

    client.emit(
      usageNotification('thread_1', 'turn_root_virtual', {
        total: breakdown(100, 20, 30, 5),
        last: breakdown(100, 20, 30, 5),
      })
    )
    client.emit(completedNotification('thread_1', 'turn_root_virtual'))
    await running

    // Card and usage are attributed to logical agent testing / effective model DeepSeek.
    const taskPart = assistantMessages(conversation.id)[0].parts.find(
      (part) => part.type === 'tool' && part.toolCallId === 'task_virtual'
    )
    expect(taskPart).toMatchObject({
      type: 'tool',
      toolName: 'task',
      state: { status: 'completed', output: 'validation ok', sub: { profile } },
    })
    expect(assistantMessages(conversation.id)[0].usage).toMatchObject({
      subagentUsage: [expect.objectContaining({ providerId: 'builtin_codex_subscription', modelId: 'gpt-5.6-mini' })],
    })
  })

  it('waits for in-flight subagent creation before tearing down the parent route', async () => {
    const workspace = makeWorkspace()
    const conversation = makeConversation(workspace.id, {})
    persistUser(conversation.id, 'user_late_child_start', 'Delegate and finish', 1)
    const client = new FakeCodexClient()
    client.queueTurn({ turnId: 'turn_root_late_child', notifications: [] })
    let releaseChildStart!: () => void
    client.startThreadHook = (params) => {
      if ((params as { ephemeral?: boolean }).ephemeral !== true) return
      return new Promise<void>((resolve) => {
        releaseChildStart = resolve
      })
    }
    resolveSubagentExecutionProfileMock.mockResolvedValueOnce({
      definition: {
        name: 'explore',
        description: 'Explore',
        prompt: 'Inspect read-only.',
        source: 'built-in',
      },
      profile: {
        version: 1,
        agentName: 'explore',
        effective: {
          providerId: 'builtin_codex_subscription',
          modelId: 'gpt-5.6-mini',
          configuredEffort: 'high',
          sentEffort: 'high',
          source: 'conversation-agent',
          candidateIndex: 0,
        },
        attempts: [],
      },
    })
    const args = runArgs(conversation.id, workspace.id, conversation.cwd, client)
    args.mode = 'agent'
    let rootResolved = false
    const running = runCodexSubscriptionChat(args).then((result) => {
      rootResolved = true
      return result
    })

    await vi.waitFor(() => expect(client.startTurnCalls).toHaveLength(1))
    const task = client.serverRequest({
      id: 'task_late_child',
      method: 'item/tool/call',
      params: {
        threadId: 'thread_1',
        turnId: 'turn_root_late_child',
        itemId: 'task_late_child',
        callId: 'task_late_child',
        tool: 'task',
        arguments: { agent: 'explore', prompt: 'Inspect the flow.' },
      },
    })
    await vi.waitFor(() => expect(client.startThreadCalls).toHaveLength(2))
    client.emit(completedNotification('thread_1', 'turn_root_late_child'))
    await waitImmediate()
    expect(rootResolved).toBe(false)

    releaseChildStart()
    await expect(task).resolves.toMatchObject({ success: false })
    await expect(running).resolves.toEqual({ planSubmitted: false, threadId: 'thread_1' })
    expect(client.startTurnCalls).toHaveLength(1)
    expect(getCodexThreadBinding(conversation.id)).toMatchObject({ threadId: 'thread_1' })
  })

  it('releases the child when turn/start rejects without creating a phantom turn in the parent', async () => {
    const workspace = makeWorkspace()
    const conversation = makeConversation(workspace.id, {})
    persistUser(conversation.id, 'user_child_turn_rejected', 'Delegate and finish', 1)
    const client = new FakeCodexClient()
    client.queueTurn({ turnId: 'turn_root_child_rejected', notifications: [] })
    client.startTurnHook = (params) => {
      if ((params as { threadId?: string }).threadId === 'thread_2') {
        throw new Error('child turn/start rejected')
      }
    }
    resolveSubagentExecutionProfileMock.mockResolvedValueOnce({
      definition: {
        name: 'explore',
        description: 'Explore',
        prompt: 'Inspect read-only.',
        source: 'built-in',
      },
      profile: {
        version: 1,
        agentName: 'explore',
        effective: {
          providerId: 'builtin_codex_subscription',
          modelId: 'gpt-5.6-mini',
          configuredEffort: 'high',
          sentEffort: 'high',
          source: 'conversation-agent',
          candidateIndex: 0,
        },
        attempts: [],
      },
    })
    const args = runArgs(conversation.id, workspace.id, conversation.cwd, client)
    args.mode = 'agent'
    const running = runCodexSubscriptionChat(args)

    await vi.waitFor(() => expect(client.startTurnCalls).toHaveLength(1))
    await expect(
      client.serverRequest({
        id: 'task_child_turn_rejected',
        method: 'item/tool/call',
        params: {
          threadId: 'thread_1',
          turnId: 'turn_root_child_rejected',
          itemId: 'task_child_turn_rejected',
          callId: 'task_child_turn_rejected',
          tool: 'task',
          arguments: { agent: 'explore', prompt: 'Inspect the flow.' },
        },
      })
    ).resolves.toEqual({
      contentItems: [{ type: 'inputText', text: 'Subagent "explore" failed: child turn/start rejected' }],
      success: false,
    })

    client.emit(completedNotification('thread_1', 'turn_root_child_rejected'))
    await expect(running).resolves.toEqual({ planSubmitted: false, threadId: 'thread_1' })
    expect(client.deleteThreadCalls).not.toContainEqual({ threadId: 'thread_2' })
    expect(getCodexThreadBinding(conversation.id)).toMatchObject({ threadId: 'thread_1' })
  })

  it('dispatches a Codex parent to BYOK and aggregates cost by effective provider/model', async () => {
    const workspace = makeWorkspace()
    const conversation = makeConversation(workspace.id, {})
    persistUser(conversation.id, 'user_cross_provider', 'Use the BYOK worker', 1)
    const client = new FakeCodexClient()
    client.queueTurn({ turnId: 'turn_cross_provider', notifications: [] })
    const profile = {
      version: 1 as const,
      agentName: 'general-purpose',
      effective: {
        providerId: 'byok-provider',
        modelId: 'worker-model',
        configuredEffort: 'high',
        sentEffort: 'high',
        source: 'conversation-agent' as const,
        candidateIndex: 0,
      },
      attempts: [],
    }
    resolveSubagentExecutionProfileMock.mockResolvedValueOnce({
      definition: {
        name: 'general-purpose',
        description: 'Worker',
        prompt: 'Implement the task.',
        source: 'built-in',
        tools: ['read', 'edit'],
      },
      profile,
    })
    runSubagentMock.mockResolvedValueOnce({
      text: 'BYOK result',
      model: { providerId: 'byok-provider', modelId: 'worker-model' },
      usage: { input: 30, output: 9, cacheRead: 7, cacheCreate: 3, totalInput: 40 },
    })
    const args = runArgs(conversation.id, workspace.id, conversation.cwd, client)
    args.mode = 'agent'
    const running = runCodexSubscriptionChat(args)

    await vi.waitFor(() => expect(client.startTurnCalls).toHaveLength(1))
    await expect(
      client.serverRequest({
        id: 'task_cross_provider',
        method: 'item/tool/call',
        params: {
          threadId: 'thread_1',
          itemId: 'task_cross_provider',
          callId: 'task_cross_provider',
          tool: 'task',
          arguments: { agent: 'general-purpose', prompt: 'Make the isolated change.' },
        },
      })
    ).resolves.toMatchObject({ success: true })
    expect(client.startThreadCalls).toHaveLength(1)
    expect(runSubagentMock).toHaveBeenCalledWith(
      expect.objectContaining({ profile, agentName: 'general-purpose', task: 'Make the isolated change.' })
    )

    client.emit(
      usageNotification('thread_1', 'turn_cross_provider', {
        total: breakdown(50, 10, 12),
        last: breakdown(50, 10, 12),
      })
    )
    client.emit(completedNotification('thread_1', 'turn_cross_provider'))
    await running

    expect(assistantMessages(conversation.id)[0].usage).toMatchObject({
      subInput: 30,
      subOutput: 9,
      subCachedInput: 7,
      subCacheCreate: 3,
      subagentUsage: [
        {
          providerId: 'byok-provider',
          modelId: 'worker-model',
          input: 30,
          output: 9,
          cachedInput: 7,
          cacheCreate: 3,
        },
      ],
    })
  })

  it('runs host MCP task calls concurrently and renders them as task cards', async () => {
    const workspace = makeWorkspace()
    const conversation = makeConversation(workspace.id, {})
    persistUser(conversation.id, 'user_host_mcp', 'Delegate two independent changes', 1)
    const client = new FakeCodexClient()
    client.queueTurn({ turnId: 'turn_host_mcp', notifications: [] })
    const profile = {
      version: 1 as const,
      agentName: 'general-purpose',
      effective: {
        providerId: 'byok-provider',
        modelId: 'worker-model',
        configuredEffort: 'high',
        sentEffort: 'high',
        source: 'conversation-agent' as const,
        candidateIndex: 0,
      },
      attempts: [],
    }
    const definition = {
      name: 'general-purpose',
      description: 'Worker',
      prompt: 'Implement the task.',
      source: 'built-in',
      tools: ['read', 'edit'],
    }
    resolveSubagentExecutionProfileMock
      .mockResolvedValueOnce({ definition, profile })
      .mockResolvedValueOnce({ definition, profile })
    const releases: Array<() => void> = []
    const blockedRun = async ({ task }: { task: string }) => {
      await new Promise<void>((resolve) => releases.push(resolve))
      return {
        text: `done: ${task}`,
        model: { providerId: 'byok-provider', modelId: 'worker-model' },
        usage: { input: 1, output: 1, cacheRead: 0, cacheCreate: 0, totalInput: 1 },
      }
    }
    runSubagentMock
      .mockImplementationOnce(blockedRun as unknown as typeof runSubagent)
      .mockImplementationOnce(blockedRun as unknown as typeof runSubagent)
    const args = runArgs(conversation.id, workspace.id, conversation.cwd, client)
    args.mode = 'agent'
    const running = runCodexSubscriptionChat(args)

    await vi.waitFor(() => expect(client.startTurnCalls).toHaveLength(1))
    const server = (client.startThreadCalls[0] as { config: Record<string, unknown> }).config[
      `mcp_servers.${CODEX_HOST_MCP_SERVER_NAME}`
    ] as { url: string }
    const callTask = (callId: string, prompt: string, threadId = 'thread_1') =>
      fetch(server.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${codexHostMcpProcessEnv()[CODEX_HOST_MCP_TOKEN_ENV]}`,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: callId,
          method: 'tools/call',
          params: {
            name: 'task',
            arguments: { agent: 'general-purpose', prompt },
            _meta: { threadId, callId },
          },
        }),
      }).then(
        async (response) =>
          ((await response.json()) as { result: { content: Array<{ text: string }>; isError?: boolean } }).result
      )

    const unknownThread = await callTask('mcp_task_orphan', 'Nobody owns this.', 'thread_unknown')
    expect(unknownThread).toMatchObject({ isError: true })
    expect(runSubagentMock).not.toHaveBeenCalled()

    const first = callTask('mcp_task_a', 'Change module A.')
    const second = callTask('mcp_task_b', 'Change module B.')
    // Both subagents are in flight before either finishes: nothing on the host side serializes them.
    await vi.waitFor(() => expect(runSubagentMock).toHaveBeenCalledTimes(2))
    for (const release of releases) release()
    await expect(first).resolves.toEqual({ content: [{ type: 'text', text: 'done: Change module A.' }] })
    await expect(second).resolves.toEqual({ content: [{ type: 'text', text: 'done: Change module B.' }] })

    const mcpItem = (status: 'inProgress' | 'completed') => ({
      id: 'mcp_task_a',
      type: 'mcpToolCall',
      server: CODEX_HOST_MCP_SERVER_NAME,
      tool: 'task',
      arguments: { agent: 'general-purpose', prompt: 'Change module A.' },
      status,
      ...(status === 'completed' ? { result: { content: [{ type: 'text', text: 'done: Change module A.' }] } } : {}),
    })
    client.emit({ method: 'item/started', params: { threadId: 'thread_1', item: mcpItem('inProgress') } })
    client.emit({ method: 'item/completed', params: { threadId: 'thread_1', item: mcpItem('completed') } })
    client.emit(completedNotification('thread_1', 'turn_host_mcp'))
    await running

    const card = assistantMessages(conversation.id)[0].parts.find(
      (part) => part.type === 'tool' && part.toolCallId === 'mcp_task_a'
    )
    expect(card).toMatchObject({
      toolName: 'task',
      input: { agent: 'general-purpose', prompt: 'Change module A.' },
      state: { status: 'completed', output: expect.objectContaining({ text: 'done: Change module A.' }) },
    })
    expect((card as { state: { sub?: unknown } }).state.sub).toMatchObject({ profile })
  })

  it('orchestrates a specialist plus helpers and blocks general-purpose while the specialist is pending', async () => {
    const workspace = makeWorkspace()
    const conversation = makeConversation(workspace.id, {})
    // Agents in the real catalog (.claude/agents files under cwd) make them available to the guard.
    const agentsDirectory = path.join(conversation.cwd, '.claude', 'agents')
    mkdirSync(agentsDirectory, { recursive: true })
    writeFileSync(
      path.join(agentsDirectory, 'api-integration-engineer.md'),
      [
        '---',
        'name: api-integration-engineer',
        'description: Integrates third-party APIs.',
        'tools: read, bash, write, edit',
        '---',
        'You are the API integration specialist. Analyze the integration and report.',
      ].join('\n')
    )
    writeFileSync(
      path.join(agentsDirectory, 'runtime-reviewer.md'),
      [
        '---',
        'name: runtime-reviewer',
        'description: Reviews the runtime.',
        'tools: read, bash',
        '---',
        'Review the runtime carefully.',
      ].join('\n')
    )
    persistUser(
      conversation.id,
      'user_multi_agent',
      'Use api-integration-engineer to implement. First, use explore to map the points and then runtime-reviewer to review.',
      1
    )
    const client = new FakeCodexClient()
    client.queueTurn({ turnId: 'turn_multi_agent', notifications: [] })
    const args = runArgs(conversation.id, workspace.id, conversation.cwd, client)
    args.mode = 'agent'
    const running = runCodexSubscriptionChat(args)

    await vi.waitFor(() => expect(client.startTurnCalls).toHaveLength(1))
    // The runner already created the root thread at turn start; the guard must not open a child thread.
    const rootThreadCount = client.startThreadCalls.length

    // 1) Helper explore is allowed independently of the pending specialist.
    resolveSubagentExecutionProfileMock.mockResolvedValueOnce({
      definition: {
        name: 'explore',
        description: 'Read-only search agent.',
        prompt: 'Explore.',
        source: 'built-in',
      },
      profile: {
        version: 1 as const,
        agentName: 'explore',
        effective: {
          providerId: 'byok-provider',
          modelId: 'explore-model',
          configuredEffort: 'low',
          sentEffort: 'low',
          source: 'parent' as const,
          candidateIndex: 0,
        },
        attempts: [],
      },
    })
    runSubagentMock.mockResolvedValueOnce({
      text: 'integration map',
      model: { providerId: 'byok-provider', modelId: 'explore-model' },
      usage: { input: 12, output: 4, cacheRead: 1, cacheCreate: 0, totalInput: 16 },
    })
    await expect(
      client.serverRequest({
        id: 'task_explore',
        method: 'item/tool/call',
        params: {
          threadId: 'thread_1',
          itemId: 'task_explore',
          callId: 'task_explore',
          tool: 'task',
          arguments: { agent: 'explore', prompt: 'Map the integration points.' },
        },
      })
    ).resolves.toMatchObject({ success: true })
    expect(resolveSubagentExecutionProfileMock).toHaveBeenCalledWith(expect.objectContaining({ agentName: 'explore' }))

    // 2) general-purpose: the guard rejects BEFORE resolving a profile/opening a thread/recording usage.
    await expect(
      client.serverRequest({
        id: 'task_wrong_agent',
        method: 'item/tool/call',
        params: {
          threadId: 'thread_1',
          itemId: 'task_wrong_agent',
          callId: 'task_wrong_agent',
          tool: 'task',
          arguments: { agent: 'general-purpose', prompt: 'Implement the integration.' },
        },
      })
    ).resolves.toMatchObject({
      success: false,
      contentItems: [
        { type: 'inputText', text: expect.stringContaining('explicitly requested the available subagent') },
      ],
    })
    expect(resolveSubagentExecutionProfileMock).not.toHaveBeenCalledWith(
      expect.objectContaining({ agentName: 'general-purpose' })
    )
    expect(client.startThreadCalls).toHaveLength(rootThreadCount)

    // 3) The specialist resolves its configured profile (provider A) normally.
    const specialistProfile = {
      version: 1 as const,
      agentName: 'api-integration-engineer',
      effective: {
        providerId: 'provider-a',
        modelId: 'model-a',
        configuredEffort: 'high',
        sentEffort: 'high',
        source: 'conversation-agent' as const,
        candidateIndex: 0,
      },
      attempts: [],
    }
    resolveSubagentExecutionProfileMock.mockResolvedValueOnce({
      definition: {
        name: 'api-integration-engineer',
        description: 'Integrates third-party APIs.',
        prompt: 'You are the API integration specialist. Analyze the integration and report.',
        source: '.claude/agents/api-integration-engineer.md',
        tools: ['read', 'bash', 'write', 'edit'],
      },
      profile: specialistProfile,
    })
    runSubagentMock.mockResolvedValueOnce({
      text: 'integration implementation',
      model: { providerId: 'provider-a', modelId: 'model-a' },
      usage: { input: 40, output: 11, cacheRead: 5, cacheCreate: 2, totalInput: 45 },
    })
    await expect(
      client.serverRequest({
        id: 'task_specialist',
        method: 'item/tool/call',
        params: {
          threadId: 'thread_1',
          itemId: 'task_specialist',
          callId: 'task_specialist',
          tool: 'task',
          arguments: { agent: 'api-integration-engineer', prompt: 'Implement the integration.' },
        },
      })
    ).resolves.toMatchObject({ success: true })
    expect(resolveSubagentExecutionProfileMock).toHaveBeenCalledWith(
      expect.objectContaining({ agentName: 'api-integration-engineer' })
    )
    expect(runSubagentMock).toHaveBeenCalledWith(
      expect.objectContaining({ profile: specialistProfile, agentName: 'api-integration-engineer' })
    )
    expect(runSubagentMock).not.toHaveBeenCalledWith(expect.objectContaining({ agentName: 'general-purpose' }))

    // 4) After specialist dispatch, the helper reviewer is allowed.
    resolveSubagentExecutionProfileMock.mockResolvedValueOnce({
      definition: {
        name: 'runtime-reviewer',
        description: 'Reviews the runtime.',
        prompt: 'Review the runtime carefully.',
        source: '.claude/agents/runtime-reviewer.md',
        tools: ['read', 'bash'],
      },
      profile: {
        version: 1 as const,
        agentName: 'runtime-reviewer',
        effective: {
          providerId: 'byok-provider',
          modelId: 'reviewer-model',
          configuredEffort: 'medium',
          sentEffort: 'medium',
          source: 'parent' as const,
          candidateIndex: 0,
        },
        attempts: [],
      },
    })
    runSubagentMock.mockResolvedValueOnce({
      text: 'review ok',
      model: { providerId: 'byok-provider', modelId: 'reviewer-model' },
      usage: { input: 15, output: 6, cacheRead: 2, cacheCreate: 0, totalInput: 21 },
    })
    await expect(
      client.serverRequest({
        id: 'task_reviewer',
        method: 'item/tool/call',
        params: {
          threadId: 'thread_1',
          itemId: 'task_reviewer',
          callId: 'task_reviewer',
          tool: 'task',
          arguments: { agent: 'runtime-reviewer', prompt: 'Review the implementation.' },
        },
      })
    ).resolves.toMatchObject({ success: true })
    expect(resolveSubagentExecutionProfileMock).toHaveBeenCalledWith(
      expect.objectContaining({ agentName: 'runtime-reviewer' })
    )
    expect(client.startThreadCalls).toHaveLength(rootThreadCount)

    client.emit(
      usageNotification('thread_1', 'turn_multi_agent', {
        total: breakdown(60, 12, 14),
        last: breakdown(60, 12, 14),
      })
    )
    client.emit(completedNotification('thread_1', 'turn_multi_agent'))
    await running

    // Card and aggregate usage for all 3 subagents (explore 12/4 + specialist 40/11 + reviewer 15/6).
    const usage = assistantMessages(conversation.id)[0].usage
    expect(usage).toMatchObject({
      subInput: 67,
      subOutput: 21,
      subCachedInput: 8,
      subCacheCreate: 2,
    })
    // Usage is attributed to the effective specialist model (provider A), not general-purpose.
    expect(usage?.subagentUsage).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          providerId: 'provider-a',
          modelId: 'model-a',
          input: 40,
          output: 11,
          cachedInput: 5,
          cacheCreate: 2,
        }),
      ])
    )
    expect(usage?.subagentUsage?.some((entry) => entry.modelId === 'general-purpose-model')).toBe(false)
  })

  it('does not restrict selection when the user only asks about or mentions agents', async () => {
    const workspace = makeWorkspace()
    const conversation = makeConversation(workspace.id, {})
    persistUser(
      conversation.id,
      'user_descriptive_question',
      'Why was `api-integration-engineer` replaced with `general-purpose`?',
      1
    )
    const client = new FakeCodexClient()
    client.queueTurn({ turnId: 'turn_descriptive', notifications: [] })
    const args = runArgs(conversation.id, workspace.id, conversation.cwd, client)
    args.mode = 'agent'
    const running = runCodexSubscriptionChat(args)

    await vi.waitFor(() => expect(client.startTurnCalls).toHaveLength(1))

    // Without an explicit request, the guard does not restrict selection: general-purpose runs normally.
    const profile = {
      version: 1 as const,
      agentName: 'general-purpose',
      effective: {
        providerId: 'byok-provider',
        modelId: 'worker-model',
        configuredEffort: 'high',
        sentEffort: 'high',
        source: 'conversation-default' as const,
        candidateIndex: 0,
      },
      attempts: [],
    }
    resolveSubagentExecutionProfileMock.mockResolvedValueOnce({
      definition: {
        name: 'general-purpose',
        description: 'Worker',
        prompt: 'Complete the delegated task.',
        source: 'built-in',
        tools: ['read', 'grep'],
      },
      profile,
    })
    runSubagentMock.mockResolvedValueOnce({
      text: 'answer',
      model: { providerId: 'byok-provider', modelId: 'worker-model' },
      usage: { input: 10, output: 5, cacheRead: 0, cacheCreate: 0, totalInput: 15 },
    })
    await expect(
      client.serverRequest({
        id: 'task_any',
        method: 'item/tool/call',
        params: {
          threadId: 'thread_1',
          itemId: 'task_any',
          callId: 'task_any',
          tool: 'task',
          arguments: { agent: 'general-purpose', prompt: 'Answer.' },
        },
      })
    ).resolves.toMatchObject({ success: true })
    expect(runSubagentMock).toHaveBeenCalledWith(expect.objectContaining({ profile, agentName: 'general-purpose' }))

    client.emit(
      usageNotification('thread_1', 'turn_descriptive', {
        total: breakdown(20, 5, 3),
        last: breakdown(20, 5, 3),
      })
    )
    client.emit(completedNotification('thread_1', 'turn_descriptive'))
    await running
  })

  it('blocks silent replacement of a user-named specialist and resolves the retry with the correct agent', async () => {
    const workspace = makeWorkspace()
    const conversation = makeConversation(workspace.id, {})
    // An agent in the real catalog (a .claude/agents file under cwd) makes it available to the guard.
    const agentsDirectory = path.join(conversation.cwd, '.claude', 'agents')
    mkdirSync(agentsDirectory, { recursive: true })
    writeFileSync(
      path.join(agentsDirectory, 'api-integration-engineer.md'),
      [
        '---',
        'name: api-integration-engineer',
        'description: Integrates third-party APIs.',
        'tools: read, bash, write, edit',
        '---',
        'You are the API integration specialist. Analyze the integration and report.',
      ].join('\n')
    )
    persistUser(
      conversation.id,
      'user_explicit_specialist',
      'Use api-integration-engineer to analyze this integration.',
      1
    )
    const client = new FakeCodexClient()
    client.queueTurn({ turnId: 'turn_explicit_specialist', notifications: [] })
    const args = runArgs(conversation.id, workspace.id, conversation.cwd, client)
    args.mode = 'agent'
    const running = runCodexSubscriptionChat(args)

    await vi.waitFor(() => expect(client.startTurnCalls).toHaveLength(1))
    // The runner already created the root thread at turn start; the guard must not open a child thread.
    const rootThreadCount = client.startThreadCalls.length

    // 1) The model tries general-purpose: the guard rejects BEFORE profile resolution/thread creation/usage recording.
    await expect(
      client.serverRequest({
        id: 'task_wrong_agent',
        method: 'item/tool/call',
        params: {
          threadId: 'thread_1',
          itemId: 'task_wrong_agent',
          callId: 'task_wrong_agent',
          tool: 'task',
          arguments: { agent: 'general-purpose', prompt: 'Analyze the integration.' },
        },
      })
    ).resolves.toMatchObject({
      success: false,
      contentItems: [
        { type: 'inputText', text: expect.stringContaining('explicitly requested the available subagent') },
      ],
    })
    expect(resolveSubagentExecutionProfileMock).not.toHaveBeenCalled()
    expect(client.startThreadCalls).toHaveLength(rootThreadCount)

    // 2) Retrying with the named agent resolves its configured profile (provider A) normally.
    const specialistProfile = {
      version: 1 as const,
      agentName: 'api-integration-engineer',
      effective: {
        providerId: 'provider-a',
        modelId: 'model-a',
        configuredEffort: 'high',
        sentEffort: 'high',
        source: 'conversation-agent' as const,
        candidateIndex: 0,
      },
      attempts: [],
    }
    resolveSubagentExecutionProfileMock.mockResolvedValueOnce({
      definition: {
        name: 'api-integration-engineer',
        description: 'Integrates third-party APIs.',
        prompt: 'You are the API integration specialist. Analyze the integration and report.',
        source: '.claude/agents/api-integration-engineer.md',
        tools: ['read', 'bash', 'write', 'edit'],
      },
      profile: specialistProfile,
    })
    runSubagentMock.mockResolvedValueOnce({
      text: 'integration analysis',
      model: { providerId: 'provider-a', modelId: 'model-a' },
      usage: { input: 40, output: 11, cacheRead: 5, cacheCreate: 2, totalInput: 45 },
    })
    await expect(
      client.serverRequest({
        id: 'task_right_agent',
        method: 'item/tool/call',
        params: {
          threadId: 'thread_1',
          itemId: 'task_right_agent',
          callId: 'task_right_agent',
          tool: 'task',
          arguments: { agent: 'api-integration-engineer', prompt: 'Analyze the integration.' },
        },
      })
    ).resolves.toMatchObject({ success: true })
    // The BYOK route runs in-process (runSubagent) without opening a native child thread.
    expect(client.startThreadCalls).toHaveLength(rootThreadCount)
    expect(resolveSubagentExecutionProfileMock).toHaveBeenCalledWith(
      expect.objectContaining({ agentName: 'api-integration-engineer' })
    )
    expect(runSubagentMock).toHaveBeenCalledWith(
      expect.objectContaining({ profile: specialistProfile, agentName: 'api-integration-engineer' })
    )
    expect(runSubagentMock).not.toHaveBeenCalledWith(expect.objectContaining({ agentName: 'general-purpose' }))

    client.emit(
      usageNotification('thread_1', 'turn_explicit_specialist', {
        total: breakdown(60, 12, 14),
        last: breakdown(60, 12, 14),
      })
    )
    client.emit(completedNotification('thread_1', 'turn_explicit_specialist'))
    await running

    // Card and usage are attributed to the effective specialist model (provider A), not general-purpose.
    expect(assistantMessages(conversation.id)[0].usage).toMatchObject({
      subInput: 40,
      subOutput: 11,
      subCachedInput: 5,
      subCacheCreate: 2,
      subagentUsage: [
        {
          providerId: 'provider-a',
          modelId: 'model-a',
          input: 40,
          output: 11,
          cachedInput: 5,
          cacheCreate: 2,
        },
      ],
    })
  })

  it('dispatches a Codex parent to official Claude Opus with the configured model and effort', async () => {
    const workspace = makeWorkspace()
    const conversation = makeConversation(workspace.id, {})
    persistUser(conversation.id, 'user_codex_to_claude', 'Use Claude Opus as a worker', 1)
    const client = new FakeCodexClient()
    client.queueTurn({ turnId: 'turn_codex_to_claude', notifications: [] })
    const profile = {
      version: 1 as const,
      agentName: 'general-purpose',
      effective: {
        providerId: 'builtin_claude_subscription',
        modelId: 'opus[1m]',
        configuredEffort: 'xhigh',
        sentEffort: 'xhigh',
        source: 'conversation-default' as const,
        candidateIndex: 0,
      },
      attempts: [],
    }
    resolveSubagentExecutionProfileMock.mockResolvedValueOnce({
      definition: {
        name: 'general-purpose',
        description: 'Worker',
        prompt: 'Complete the delegated task.',
        source: 'built-in',
        tools: ['read', 'grep'],
      },
      profile,
    })
    runClaudeSubagentMock.mockImplementationOnce(async (args) => {
      args.progress?.('Starting subagent general-purpose')
      return {
        text: 'Claude Opus result',
        model: { providerId: 'builtin_claude_subscription', modelId: 'opus[1m]' },
        usage: { input: 11, output: 17, cacheRead: 130, cacheCreate: 42, totalInput: 183 },
        runtimeEstimatedCostUsd: 0.0064,
      }
    })
    const events: ChatStreamEvent[] = []
    const args = runArgs(conversation.id, workspace.id, conversation.cwd, client, (event) => events.push(event))
    args.mode = 'agent'
    const running = runCodexSubscriptionChat(args)

    await vi.waitFor(() => expect(client.startTurnCalls).toHaveLength(1))
    await expect(
      client.serverRequest({
        id: 'task_codex_to_claude',
        method: 'item/tool/call',
        params: {
          threadId: 'thread_1',
          itemId: 'task_codex_to_claude',
          callId: 'task_codex_to_claude',
          tool: 'task',
          arguments: { agent: 'general-purpose', prompt: 'Review the flow with Opus.' },
        },
      })
    ).resolves.toEqual({
      contentItems: [{ type: 'inputText', text: 'Claude Opus result' }],
      success: true,
    })
    expect(runClaudeSubagentMock).toHaveBeenCalledWith(
      expect.objectContaining({
        profile,
        agentName: 'general-purpose',
        task: 'Review the flow with Opus.',
        prepareTarget: expect.any(Function),
      })
    )
    expect(client.startThreadCalls).toHaveLength(1)

    client.emit(
      usageNotification('thread_1', 'turn_codex_to_claude', {
        total: breakdown(60, 10, 13),
        last: breakdown(60, 10, 13),
      })
    )
    client.emit(completedNotification('thread_1', 'turn_codex_to_claude'))
    await running

    expect(events).toContainEqual(
      expect.objectContaining({
        kind: 'tool-state',
        toolCallId: 'task_codex_to_claude',
        state: expect.objectContaining({
          status: 'completed',
          output: 'Claude Opus result',
          sub: expect.objectContaining({
            profile,
            usage: {
              input: 11,
              output: 17,
              cacheRead: 130,
              cacheCreate: 42,
            },
            runtimeEstimatedCostUsd: 0.0064,
            startedAt: expect.any(Number),
            durationMs: expect.any(Number),
            sessionId: expect.stringMatching(/^subagent-/),
          }),
        }),
      })
    )
    expect(assistantMessages(conversation.id)[0].usage).toMatchObject({
      subInput: 11,
      subOutput: 17,
      subCachedInput: 130,
      subCacheCreate: 42,
      subagentUsage: [
        {
          providerId: 'builtin_claude_subscription',
          modelId: 'opus[1m]',
          input: 11,
          output: 17,
          cachedInput: 130,
          cacheCreate: 42,
          runtimeEstimatedCostUsd: 0.0064,
        },
      ],
    })
  })

  it('keeps one Codex child card while the shared Claude runner rotates accounts', async () => {
    const workspace = makeWorkspace()
    const conversation = makeConversation(workspace.id, {})
    persistUser(conversation.id, 'user_codex_to_claude', 'Use Claude Opus as a worker', 1)
    const client = new FakeCodexClient()
    client.queueTurn({ turnId: 'turn_codex_to_claude', notifications: [] })
    const profile = {
      version: 1 as const,
      agentName: 'general-purpose',
      effective: {
        providerId: 'builtin_claude_subscription',
        modelId: 'opus[1m]',
        configuredEffort: 'xhigh',
        sentEffort: 'xhigh',
        source: 'conversation-default' as const,
        candidateIndex: 0,
      },
      attempts: [],
    }
    resolveSubagentExecutionProfileMock.mockResolvedValueOnce({
      definition: {
        name: 'general-purpose',
        description: 'Worker',
        prompt: 'Complete the delegated task.',
        source: 'built-in',
        tools: ['read', 'grep'],
      },
      profile,
    })
    const actual = await vi.importActual<typeof import('../../src/main/chat/claude-agent-sdk/subagent-runner')>(
      '../../src/main/chat/claude-agent-sdk/subagent-runner'
    )
    const adapter = await import('../../src/main/chat/subscription-failover/claude-adapter')
    const config = await import('../../src/main/chat/subscription-failover/config')
    const targets = ['builtin_claude_subscription', 'builtin_claude_subscription@acc_b'].map((providerId, index) => {
      const message = {
        type: 'result',
        subtype: index ? 'success' : 'error_during_execution',
        session_id: `claude-child-${index}`,
        result: index ? 'Claude Opus result' : '',
        errors: index ? [] : ["You've hit your limit · resets tomorrow"],
        total_cost_usd: index ? 0.0044 : 0.002,
        usage: {
          input_tokens: index ? 6 : 5,
          output_tokens: index ? 10 : 7,
          cache_read_input_tokens: index ? 70 : 60,
          cache_creation_input_tokens: index ? 22 : 20,
        },
      }
      const query = {
        initializationResult: async () => ({ account: { apiProvider: 'firstParty' } }),
        close: vi.fn(),
        interrupt: vi.fn(async () => {}),
        async *[Symbol.asyncIterator]() {
          yield message
        },
      }
      const manager = {
        createQuery: vi.fn(() => query),
        assertAccountIdentity: vi.fn(),
        assertSubscriptionRuntimeAccount: vi.fn(),
      }
      return {
        providerId,
        manager,
        accountId: index ? 'acc_b' : null,
        accountIdentity: { fingerprint: `account-${index}`, epoch: 1 },
        model: { value: 'opus[1m]', resolvedModel: 'claude-opus-4-6' },
        runtimeModelId: 'claude-opus-4-6',
        reasoningEffort: 'xhigh',
        fastMode: false,
        maestrlyUltra: false,
        contextWindow: 200_000,
      }
    })
    const freeze = vi
      .spyOn(config, 'freezeFailoverChain')
      .mockImplementation((id) =>
        id === 'builtin_claude_subscription' ? targets.map((target) => target.providerId) : [id]
      )
    const resolve = vi
      .spyOn(adapter, 'resolveClaudeRuntimeTarget')
      .mockResolvedValueOnce({
        ok: true,
        target:
          targets[0] as unknown as import('../../src/main/chat/subscription-failover/claude-adapter').ClaudeRuntimeTarget,
      })
      .mockResolvedValueOnce({
        ok: true,
        target:
          targets[1] as unknown as import('../../src/main/chat/subscription-failover/claude-adapter').ClaudeRuntimeTarget,
      })
    const settle = vi.spyOn(adapter, 'settleClaudeAttempt').mockImplementation(() => {})
    runClaudeSubagentMock.mockImplementationOnce(actual.runClaudeSubagent)
    const events: ChatStreamEvent[] = []
    const args = runArgs(conversation.id, workspace.id, conversation.cwd, client, (event) => events.push(event))
    args.mode = 'agent'
    const running = runCodexSubscriptionChat(args)

    await vi.waitFor(() => expect(client.startTurnCalls).toHaveLength(1))
    await expect(
      client.serverRequest({
        id: 'task_codex_to_claude',
        method: 'item/tool/call',
        params: {
          threadId: 'thread_1',
          itemId: 'task_codex_to_claude',
          callId: 'task_codex_to_claude',
          tool: 'task',
          arguments: { agent: 'general-purpose', prompt: 'Review the flow with Opus.' },
        },
      })
    ).resolves.toEqual({
      contentItems: [{ type: 'inputText', text: 'Claude Opus result' }],
      success: true,
    })
    expect(runClaudeSubagentMock).toHaveBeenCalledWith(
      expect.objectContaining({
        profile,
        agentName: 'general-purpose',
        task: 'Review the flow with Opus.',
        prepareTarget: expect.any(Function),
      })
    )
    expect(client.startThreadCalls).toHaveLength(1)

    client.emit(
      usageNotification('thread_1', 'turn_codex_to_claude', {
        total: breakdown(60, 10, 13),
        last: breakdown(60, 10, 13),
      })
    )
    client.emit(completedNotification('thread_1', 'turn_codex_to_claude'))
    await running

    expect(events).toContainEqual(
      expect.objectContaining({
        kind: 'tool-state',
        toolCallId: 'task_codex_to_claude',
        state: expect.objectContaining({
          status: 'completed',
          output: 'Claude Opus result',
          sub: expect.objectContaining({
            profile,
            usage: {
              input: 11,
              output: 17,
              cacheRead: 130,
              cacheCreate: 42,
            },
            runtimeEstimatedCostUsd: 0.0064,
            startedAt: expect.any(Number),
            durationMs: expect.any(Number),
            sessionId: expect.stringMatching(/^subagent-/),
          }),
        }),
      })
    )
    expect(assistantMessages(conversation.id)[0].usage).toMatchObject({
      subInput: 11,
      subOutput: 17,
      subCachedInput: 130,
      subCacheCreate: 42,
      subagentUsage: [
        {
          providerId: 'builtin_claude_subscription@acc_b',
          modelId: 'opus[1m]',
          input: 11,
          output: 17,
          cachedInput: 130,
          cacheCreate: 42,
          runtimeEstimatedCostUsd: 0.0064,
        },
      ],
    })
    expect(resolve).toHaveBeenCalledTimes(2)
    expect(settle.mock.calls.map(([, outcome]) => outcome)).toEqual(['quota', 'success'])
    expect(targets[1].manager.createQuery.mock.calls[0]).toBeDefined()
    expect(runClaudeSubagentMock).toHaveBeenCalledTimes(1)
    expect(
      new Set(
        events
          .filter((event) => event.kind === 'tool-state' && event.toolCallId === 'task_codex_to_claude')
          .map((event) => ('toolCallId' in event ? event.toolCallId : null))
      )
    ).toEqual(new Set(['task_codex_to_claude']))
    freeze.mockRestore()
    resolve.mockRestore()
    settle.mockRestore()
  })

  it('dispatches a Codex parent to official GitHub Copilot without falling through to the BYOK runner', async () => {
    const workspace = makeWorkspace()
    const conversation = makeConversation(workspace.id, {})
    persistUser(conversation.id, 'user_codex_to_copilot', 'Use Copilot as a worker', 1)
    const client = new FakeCodexClient()
    client.queueTurn({ turnId: 'turn_codex_to_copilot', notifications: [] })
    const profile = {
      version: 1 as const,
      agentName: 'general-purpose',
      effective: {
        providerId: 'builtin_github_copilot_subscription',
        modelId: 'claude-sonnet-4.6',
        configuredEffort: 'high',
        sentEffort: 'high',
        source: 'conversation-default' as const,
        candidateIndex: 0,
      },
      attempts: [],
    }
    resolveSubagentExecutionProfileMock.mockResolvedValueOnce({
      definition: {
        name: 'general-purpose',
        description: 'Worker',
        prompt: 'Complete the delegated task.',
        source: 'built-in',
        tools: ['read', 'grep'],
      },
      profile,
    })
    runGitHubCopilotSubagentMock.mockResolvedValueOnce({
      text: 'Copilot result',
      model: { providerId: 'builtin_github_copilot_subscription', modelId: 'claude-sonnet-4.6' },
    })
    const args = runArgs(conversation.id, workspace.id, conversation.cwd, client)
    args.mode = 'agent'
    const running = runCodexSubscriptionChat(args)

    await vi.waitFor(() => expect(client.startTurnCalls).toHaveLength(1))
    await expect(
      client.serverRequest({
        id: 'task_codex_to_copilot',
        method: 'item/tool/call',
        params: {
          threadId: 'thread_1',
          itemId: 'task_codex_to_copilot',
          callId: 'task_codex_to_copilot',
          tool: 'task',
          arguments: { agent: 'general-purpose', prompt: 'Review the flow with Copilot.' },
        },
      })
    ).resolves.toEqual({
      contentItems: [{ type: 'inputText', text: 'Copilot result' }],
      success: true,
    })
    expect(runGitHubCopilotSubagentMock).toHaveBeenCalledWith(
      expect.objectContaining({
        profile,
        agentName: 'general-purpose',
        task: 'Review the flow with Copilot.',
        accountIdentity: { fingerprint: 'sha256:copilot-account', epoch: 5 },
        allowSkillLoader: false,
      })
    )
    expect(runSubagentMock).not.toHaveBeenCalled()

    client.emit(completedNotification('thread_1', 'turn_codex_to_copilot'))
    await running
  })

  it.each([false, true])(
    'dispatches Cursor additional-account children and releases ownership (cancel=%s)',
    async (cancel) => {
      cursorH.run.mockReset()
      cursorH.managerCalls.mockClear()
      const workspace = makeWorkspace()
      const conversation = makeConversation(workspace.id, {})
      persistUser(conversation.id, 'user_codex_to_cursor', 'Use Cursor as a worker', 1)
      const client = new FakeCodexClient()
      client.queueTurn({ turnId: 'turn_codex_to_cursor', notifications: [] })
      const profile = {
        version: 1 as const,
        agentName: 'general-purpose',
        effective: {
          providerId: 'builtin_cursor_subscription@acc_child',
          modelId: 'composer-2',
          configuredEffort: 'high',
          sentEffort: 'high',
          source: 'conversation-default' as const,
          candidateIndex: 0,
        },
        attempts: [],
      }
      resolveSubagentExecutionProfileMock.mockResolvedValueOnce({
        definition: {
          name: 'general-purpose',
          description: 'Worker',
          prompt: 'Complete the delegated task.',
          source: 'built-in',
          tools: ['read', 'grep'],
        },
        profile,
      })
      cursorH.run.mockResolvedValueOnce({
        text: 'Cursor result',
        model: { providerId: 'builtin_cursor_subscription@acc_child', modelId: 'composer-2' },
      })
      const args = runArgs(conversation.id, workspace.id, conversation.cwd, client)
      args.mode = 'agent'
      args.acquirePhysicalProvider = vi.fn()
      args.releasePhysicalProvider = vi.fn()
      const cursorAbort = new AbortController()
      args.signal = cursorAbort.signal
      if (cancel)
        cursorH.run.mockReset().mockImplementationOnce(async ({ signal }) => {
          cursorAbort.abort()
          signal.throwIfAborted()
        })
      const running = runCodexSubscriptionChat(args)

      await vi.waitFor(() => expect(client.startTurnCalls).toHaveLength(1))
      await expect(
        client.serverRequest({
          id: 'task_codex_to_cursor',
          method: 'item/tool/call',
          params: {
            threadId: 'thread_1',
            itemId: 'task_codex_to_cursor',
            callId: 'task_codex_to_cursor',
            tool: 'task',
            arguments: { agent: 'general-purpose', prompt: 'Review the flow with Cursor.' },
          },
        })
      ).resolves.toMatchObject({ success: !cancel })
      expect(cursorH.run).toHaveBeenCalledWith(
        expect.objectContaining({
          profile,
          agentName: 'general-purpose',
          task: 'Review the flow with Cursor.',
          accountIdentity: { fingerprint: 'cursor-account', epoch: 2 },
          allowSkillLoader: false,
          frozenModelSelection: { modelId: 'composer-2', params: [{ id: 'reasoning', value: 'high' }] },
          harness: expect.objectContaining({ identity: expect.any(Object) }),
        })
      )
      expect(cursorH.managerCalls).toHaveBeenCalledWith('acc_child')
      expect(args.acquirePhysicalProvider).toHaveBeenCalledWith('builtin_cursor_subscription@acc_child')
      expect(args.releasePhysicalProvider).toHaveBeenCalledWith('builtin_cursor_subscription@acc_child')
      expect(Object.keys(cursorH.run.mock.calls[0][0].tools)).not.toContain('task')
      expect(runSubagentMock).not.toHaveBeenCalled()

      client.emit(completedNotification('thread_1', 'turn_codex_to_cursor'))
      await running
    }
  )

  it('dispatches Google AI additional-account children instead of the API-key runner', async () => {
    antigravityH.run.mockReset()
    antigravityH.managerCalls.mockClear()
    antigravityH.manager.assertAccountIdentity.mockClear()
    const workspace = makeWorkspace()
    const conversation = makeConversation(workspace.id, {})
    persistUser(conversation.id, 'user_codex_to_google', 'Use Gemini as a worker', 1)
    const client = new FakeCodexClient()
    client.queueTurn({ turnId: 'turn_codex_to_google', notifications: [] })
    const profile = {
      version: 1 as const,
      agentName: 'general-purpose',
      effective: {
        providerId: 'builtin_antigravity_subscription@acc_child',
        modelId: 'gemini-3.1-pro',
        configuredEffort: 'high',
        sentEffort: 'high',
        source: 'conversation-default' as const,
        candidateIndex: 0,
      },
      attempts: [],
    }
    resolveSubagentExecutionProfileMock.mockResolvedValueOnce({
      definition: {
        name: 'general-purpose',
        description: 'Worker',
        prompt: 'Complete the delegated task.',
        source: 'built-in',
        tools: ['read', 'grep'],
      },
      profile,
    })
    antigravityH.run.mockResolvedValueOnce({
      text: 'Gemini result',
      model: { providerId: 'builtin_antigravity_subscription@acc_child', modelId: 'gemini-3.1-pro' },
    })
    const args = runArgs(conversation.id, workspace.id, conversation.cwd, client)
    args.mode = 'agent'
    args.acquirePhysicalProvider = vi.fn()
    args.releasePhysicalProvider = vi.fn()
    const running = runCodexSubscriptionChat(args)

    await vi.waitFor(() => expect(client.startTurnCalls).toHaveLength(1))
    await expect(
      client.serverRequest({
        id: 'task_codex_to_google',
        method: 'item/tool/call',
        params: {
          threadId: 'thread_1',
          itemId: 'task_codex_to_google',
          callId: 'task_codex_to_google',
          tool: 'task',
          arguments: { agent: 'general-purpose', prompt: 'Review the flow with Gemini.' },
        },
      })
    ).resolves.toMatchObject({ success: true })
    expect(antigravityH.run).toHaveBeenCalledWith(
      expect.objectContaining({
        profile,
        agentName: 'general-purpose',
        task: 'Review the flow with Gemini.',
        accountIdentity: { fingerprint: 'google-project', epoch: 4 },
        allowSkillLoader: false,
      })
    )
    expect(antigravityH.managerCalls).toHaveBeenCalledWith('acc_child')
    expect(antigravityH.manager.assertAccountIdentity).toHaveBeenCalledTimes(2)
    expect(args.acquirePhysicalProvider).toHaveBeenCalledWith('builtin_antigravity_subscription@acc_child')
    expect(args.releasePhysicalProvider).toHaveBeenCalledWith('builtin_antigravity_subscription@acc_child')
    expect(Object.keys(antigravityH.run.mock.calls[0][0].tools)).not.toContain('task')
    expect(runSubagentMock).not.toHaveBeenCalled()

    client.emit(completedNotification('thread_1', 'turn_codex_to_google'))
    await running
  })

  it('preserves the snapshot and releases the ephemeral thread when the Codex subagent fails', async () => {
    const workspace = makeWorkspace()
    const conversation = makeConversation(workspace.id, {})
    persistUser(conversation.id, 'user_child_failure', 'Delegate a failing task', 1)
    const client = new FakeCodexClient()
    client.queueTurn({ turnId: 'turn_root_failure', notifications: [] })
    client.queueTurn({
      turnId: 'turn_child_failure',
      notifications: [
        usageNotification('thread_2', 'turn_child_failure', {
          total: breakdown(25, 5, 4),
          last: breakdown(25, 5, 4),
        }),
        {
          method: 'turn/completed',
          params: {
            threadId: 'thread_2',
            turn: { id: 'turn_child_failure', status: 'failed', error: { message: 'child exploded' } },
          },
        },
      ],
    })
    const profile = {
      version: 1 as const,
      agentName: 'explore',
      effective: {
        providerId: 'builtin_codex_subscription',
        modelId: 'gpt-child',
        configuredEffort: 'medium',
        sentEffort: 'medium',
        source: 'parent' as const,
        candidateIndex: 0,
      },
      attempts: [],
    }
    resolveSubagentExecutionProfileMock.mockResolvedValueOnce({
      definition: { name: 'explore', description: 'Explore', prompt: 'Inspect.', source: 'built-in' },
      profile,
    })
    const events: ChatStreamEvent[] = []
    const args = runArgs(conversation.id, workspace.id, conversation.cwd, client, (event) => events.push(event))
    args.mode = 'agent'
    const running = runCodexSubscriptionChat(args)

    await vi.waitFor(() => expect(client.startTurnCalls).toHaveLength(1))
    await expect(
      client.serverRequest({
        id: 'task_failure',
        method: 'item/tool/call',
        params: {
          threadId: 'thread_1',
          itemId: 'task_failure',
          callId: 'task_failure',
          tool: 'task',
          arguments: { agent: 'explore', prompt: 'Fail in a controlled way.' },
        },
      })
    ).resolves.toEqual({
      contentItems: [{ type: 'inputText', text: 'Subagent "explore" failed: child exploded' }],
      success: false,
    })
    expect(client.interruptTurnCalls).not.toContainEqual({ threadId: 'thread_2', turnId: 'turn_child_failure' })
    expect(client.deleteThreadCalls).not.toContainEqual({ threadId: 'thread_2' })
    expect(events).toContainEqual(
      expect.objectContaining({
        kind: 'tool-state',
        toolCallId: 'task_failure',
        state: expect.objectContaining({
          status: 'error',
          sub: expect.objectContaining({ profile, usage: { input: 20, output: 4, cacheRead: 5, cacheCreate: 0 } }),
        }),
      })
    )

    client.emit(completedNotification('thread_1', 'turn_root_failure'))
    await running
  })

  it('interrupts the ephemeral thread on abort without trying to delete it or losing the card snapshot', async () => {
    const workspace = makeWorkspace()
    const conversation = makeConversation(workspace.id, {})
    persistUser(conversation.id, 'user_child_abort', 'Delegate and interrupt', 1)
    const client = new FakeCodexClient()
    client.queueTurn({ turnId: 'turn_root_abort', notifications: [] })
    client.queueTurn({ turnId: 'turn_child_abort', notifications: [] })
    const profile = {
      version: 1 as const,
      agentName: 'explore',
      effective: {
        providerId: 'builtin_codex_subscription',
        modelId: 'gpt-child',
        configuredEffort: 'high',
        sentEffort: 'high',
        source: 'parent' as const,
        candidateIndex: 0,
      },
      attempts: [],
    }
    resolveSubagentExecutionProfileMock.mockResolvedValueOnce({
      definition: { name: 'explore', description: 'Explore', prompt: 'Inspect.', source: 'built-in' },
      profile,
    })
    const events: ChatStreamEvent[] = []
    const controller = new AbortController()
    const args = runArgs(conversation.id, workspace.id, conversation.cwd, client, (event) => events.push(event))
    args.mode = 'agent'
    args.signal = controller.signal
    const running = runCodexSubscriptionChat(args)

    await vi.waitFor(() => expect(client.startTurnCalls).toHaveLength(1))
    const task = client.serverRequest({
      id: 'task_abort',
      method: 'item/tool/call',
      params: {
        threadId: 'thread_1',
        itemId: 'task_abort',
        callId: 'task_abort',
        tool: 'task',
        arguments: { agent: 'explore', prompt: 'Continue until interrupted.' },
      },
    })
    await vi.waitFor(() => expect(client.startTurnCalls).toHaveLength(2))
    controller.abort()
    client.emit(completedNotification('thread_2', 'turn_child_abort', 'interrupted'))

    await expect(task).resolves.toEqual({
      contentItems: [{ type: 'inputText', text: 'Subagent aborted' }],
      success: false,
    })
    expect(client.interruptTurnCalls).toEqual(
      expect.arrayContaining([
        { threadId: 'thread_1', turnId: 'turn_root_abort' },
        { threadId: 'thread_2', turnId: 'turn_child_abort' },
      ])
    )
    expect(client.deleteThreadCalls).not.toContainEqual({ threadId: 'thread_2' })
    expect(events).toContainEqual(
      expect.objectContaining({
        kind: 'tool-state',
        toolCallId: 'task_abort',
        state: expect.objectContaining({
          status: 'error',
          sub: expect.objectContaining({ profile, durationMs: expect.any(Number) }),
        }),
      })
    )

    client.emit(completedNotification('thread_1', 'turn_root_abort', 'interrupted'))
    await running
  })

  it('compacts via immediate RPC, waits for turn/completed and returns the latest cumulative total', async () => {
    const client = new FakeCodexClient()
    const controller = new AbortController()
    let settled = false

    const compacting = compactCodexSubscriptionThread(
      client as unknown as CodexAppServerClient,
      'thread_compact',
      controller.signal
    ).finally(() => {
      settled = true
    })

    await vi.waitFor(() => expect(client.requestCalls).toHaveLength(1))
    expect(client.requestCalls[0]).toMatchObject({
      method: 'thread/compact/start',
      params: { threadId: 'thread_compact' },
      options: { signal: controller.signal, timeoutMs: 30_000 },
    })
    expect(settled).toBe(false)

    client.emit({
      method: 'turn/started',
      params: { threadId: 'thread_compact', turn: { id: 'turn_compact' } },
    })
    client.emit(
      usageNotification('thread_compact', 'turn_compact', {
        total: breakdown(900, 300, 200, 75),
        last: breakdown(80, 20, 10, 4),
      })
    )
    await waitImmediate()
    expect(settled).toBe(false)

    client.emit(completedNotification('thread_compact', 'turn_compact'))

    await expect(compacting).resolves.toEqual({
      inputTokens: 900,
      cachedInputTokens: 300,
      outputTokens: 200,
      reasoningOutputTokens: 75,
    })
    expect(settled).toBe(true)
  })

  it('ignores old-turn samples and completion before the native compaction turn starts', async () => {
    const client = new FakeCodexClient()
    const observe = vi.fn()
    let settled = false
    const compacting = compactCodexSubscriptionThread(
      client as unknown as CodexAppServerClient,
      'thread_compact',
      new AbortController().signal,
      observe
    ).finally(() => {
      settled = true
    })
    await vi.waitFor(() => expect(client.requestCalls).toHaveLength(1))
    client.emit(
      usageNotification('thread_compact', 'old-turn', {
        total: breakdown(900, 300, 200),
        last: breakdown(800, 300, 50),
      })
    )
    client.emit(completedNotification('thread_compact', 'old-turn'))
    await waitImmediate()
    expect(settled).toBe(false)
    client.emit({ method: 'turn/started', params: { threadId: 'thread_compact', turn: { id: 'native-turn' } } })
    client.emit(completedNotification('thread_compact', 'native-turn'))
    await expect(compacting).resolves.toBeNull()
    expect(observe).not.toHaveBeenCalled()
  })

  it('injects the multi-agent mode hint into the thread (the catalog gates the process, not the thread)', async () => {
    const workspace = makeWorkspace()
    const conversation = makeConversation(workspace.id, {})
    persistUser(conversation.id, 'user_catalog', 'Investigate the flow', 1)
    const client = new FakeCodexClient()
    client.queueTurn({ turnId: 'turn_catalog', notifications: [completedNotification('thread_1', 'turn_catalog')] })

    await runCodexSubscriptionChat(runArgs(conversation.id, workspace.id, conversation.cwd, client))

    const config = (client.startThreadCalls[0] as { config: Record<string, unknown> }).config
    expect(config['features.multi_agent_v2.multi_agent_mode_hint_text']).toBe(NATIVE_SUBAGENT_MODE_HINT)
    expect(config['features.multi_agent']).toBe(false)
    expect(config['features.multi_agent_v2']).toBe(false)
    // Per-thread `model_catalog_json` has no effect (measured in a real turn) and only adds invalid RPC risk.
    expect(config).not.toHaveProperty('model_catalog_json')
  })

  it('also injects the multi-agent mode hint into the Codex subagent thread', async () => {
    const client = new FakeCodexClient()
    client.queueTurn({
      turnId: 'turn_child_catalog',
      notifications: [
        {
          method: 'turn/started',
          params: { threadId: 'thread_1', turn: { id: 'turn_child_catalog', status: 'inProgress' } },
        },
        completedNotification('thread_1', 'turn_child_catalog'),
      ],
    })

    await runCodexSubagent({
      client: client as unknown as CodexAppServerClient,
      cwd: '/workspace',
      profile: {
        version: 1,
        agentName: 'explore',
        effective: {
          providerId: 'builtin_codex_subscription',
          modelId: 'gpt-5.6-sol',
          configuredEffort: 'high',
          sentEffort: 'high',
          source: 'conversation-agent',
          candidateIndex: 0,
        },
        attempts: [],
      },
      definition: { name: 'explore', description: 'Explore', prompt: 'Inspect read-only.', source: 'test' },
      signal: new AbortController().signal,
      agentName: 'explore',
      task: 'Inspect the flow.',
      readOnly: true,
      serviceTier: 'default',
      approvalPolicy: 'untrusted',
      sandboxPolicy: { type: 'readOnly', networkAccess: false },
      dynamicTools: [],
      registerThread: () => true,
      removeThread: () => {},
    })

    expect(client.startThreadCalls[0]).toMatchObject({
      ephemeral: true,
      config: { 'features.multi_agent_v2.multi_agent_mode_hint_text': NATIVE_SUBAGENT_MODE_HINT },
    })
    expect((client.startThreadCalls[0] as { config: Record<string, unknown> }).config).not.toHaveProperty(
      'model_catalog_json'
    )
  })

  // --- native imagegen -----------------------------------------------------------------------------------
  // The `imageGeneration` item carries a base64 image in `result`. Bytes must become an app-owned file and
  // the part must store ONLY the handle: base64 in parts_json would inflate the DB and overflow transcript reseeding.
  it('ephemeralSession: ephemeral thread, no main binding write, persisted message and cleanup', async () => {
    const workspace = makeWorkspace()
    const conversation = makeConversation(workspace.id, {})
    putCodexThreadBinding({
      conversationId: conversation.id,
      threadId: 'thread_main',
      modelId: 'gpt-5.6-sol',
      toolSignature: 'main-sig',
      lastMessageId: 'main-assistant',
      usage: { inputTokens: 10, cachedInputTokens: 0, outputTokens: 2, reasoningOutputTokens: 0 },
    })
    const mainBefore = structuredClone(getCodexThreadBinding(conversation.id))
    const executionId = 'exec-codex-1'
    const messageMeta = {
      internal: true as const,
      executionScope: {
        kind: 'review-loop' as const,
        executionId,
        loopId: 'loop-1',
        iteration: 1,
        maxIterations: 3,
      },
    }
    upsertChatMessage({
      id: 'iso_user_codex',
      conversationId: conversation.id,
      role: 'user',
      parts: [{ type: 'text', id: 'iso_user_codex_text', text: 'review in isolation' }],
      createdAt: 1,
      ...messageMeta,
    })
    const client = new FakeCodexClient()
    client.queueTurn({
      turnId: 'turn_iso',
      notifications: [
        {
          method: 'item/completed',
          params: {
            threadId: 'thread_1',
            turnId: 'turn_iso',
            item: { id: 'answer_iso', type: 'agentMessage', text: 'isolated ok' },
          },
        },
        usageNotification('thread_1', 'turn_iso', {
          total: breakdown(50, 10, 5),
          last: breakdown(50, 10, 5),
        }),
        completedNotification('thread_1', 'turn_iso'),
      ],
    })
    const args = runArgs(conversation.id, workspace.id, conversation.cwd, client)
    args.ephemeralSession = true
    args.messageMeta = messageMeta
    await runCodexSubscriptionChat(args)

    expect(client.startThreadCalls).toHaveLength(1)
    expect(client.startThreadCalls[0]).toMatchObject({ ephemeral: true })
    expect(client.resumeThreadCalls).toEqual([])
    expect(getCodexThreadBinding(conversation.id)).toEqual(mainBefore)
    expect(client.deleteThreadCalls).toContainEqual({ threadId: 'thread_1' })
    expect(listCodexThreadCleanup()).toEqual([])
    const assistants = listChatMessages(conversation.id).filter(
      (m) => m.role === 'assistant' && m.executionScope?.kind === 'review-loop'
    )
    expect(assistants).toHaveLength(1)
    expect(assistants[0]?.parts).toEqual(
      expect.arrayContaining([expect.objectContaining({ type: 'text', text: 'isolated ok' })])
    )
    expect(assistants[0]?.usage).toMatchObject({ output: 5, cachedInput: 10 })
  })

  describe('generated image (imagegen)', () => {
    const PNG_1X1 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='
    const artifactsRoot = path.join(os.tmpdir(), 'agents-test-electron', 'chat-generated-images')

    afterEach(() => rmSync(artifactsRoot, { recursive: true, force: true }))

    const imageItem = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
      id: 'item_img',
      type: 'imageGeneration',
      status: 'completed',
      revisedPrompt: 'A pragmatic teal robot on a white background',
      result: PNG_1X1,
      ...overrides,
    })

    const imageTurn = (client: FakeCodexClient, item: Record<string, unknown>): void => {
      client.queueTurn({
        turnId: 'turn_img',
        notifications: [
          { method: 'item/started', params: { threadId: 'thread_1', turnId: 'turn_img', item } },
          { method: 'item/completed', params: { threadId: 'thread_1', turnId: 'turn_img', item } },
          // SAME item burst: without the pending-write barrier, the turn would persist before the part.
          completedNotification('thread_1', 'turn_img'),
        ],
      })
    }

    it('writes the artifact, emits the part with an opaque handle and keeps base64 out of parts_json', async () => {
      const workspace = makeWorkspace()
      const conversation = makeConversation(workspace.id, {})
      persistUser(conversation.id, 'user_img', 'Generate a robot', 1)
      const client = new FakeCodexClient()
      imageTurn(client, imageItem())
      const emitted: ChatStreamEvent[] = []
      const args = runArgs(conversation.id, workspace.id, conversation.cwd, client, (event) => emitted.push(event))
      args.mode = 'agent'

      await runCodexSubscriptionChat(args)

      // The part already exists when the turn returns (writes are awaited before settling).
      const parts = assistantMessages(conversation.id)[0].parts
      const image = parts.find((part) => part.type === 'generated-image')
      expect(image).toMatchObject({
        type: 'generated-image',
        id: 'item_img',
        name: 'A-pragmatic-teal-robot-on-a-white-background.png',
        mediaType: 'image/png',
        revisedPrompt: 'A pragmatic teal robot on a white background',
      })
      if (image?.type !== 'generated-image') throw new Error('missing generated image part')
      expect(image.artifactId).toMatch(/^[a-f0-9]{32}$/)
      expect(image.byteSize).toBeGreaterThan(0)

      // Invariant from the 1 MB incident: no base64 reaches SQLite (part, tool input OR output).
      const serialized = JSON.stringify(parts)
      expect(serialized).not.toContain(PNG_1X1)
      expect(serialized).not.toContain(PNG_1X1.slice(0, 32))

      // The tool card completes with the revised prompt as text (without bytes).
      const card = parts.find((part) => part.type === 'tool' && part.toolName === 'image_generation')
      expect(card).toMatchObject({ state: { status: 'completed' } })
      if (card?.type !== 'tool' || card.state.status !== 'completed') throw new Error('missing tool card')
      expect(card.state.output).toContain('Image generated.')
      expect(card.state.output).toContain('A pragmatic teal robot on a white background')

      // The file exists on disk under the conversation and can be read through the read channel.
      expect(existsSync(path.join(artifactsRoot, conversation.id, `${image.artifactId}.png`))).toBe(true)
      const { readGeneratedImage } = await import('../../src/main/chat/generated-images')
      await expect(readGeneratedImage(conversation.id, image.artifactId)).resolves.toMatchObject({
        ok: true,
        mediaType: 'image/png',
      })

      // The stream event reaches the renderer with the handle, never the path.
      const event = emitted.find((e) => e.kind === 'generated-image')
      expect(event).toMatchObject({ kind: 'generated-image', partId: 'item_img', artifactId: image.artifactId })
      expect(JSON.stringify(event)).not.toContain(artifactsRoot)
    })

    it('produces an error card without an image part when base64 is invalid', async () => {
      const workspace = makeWorkspace()
      const conversation = makeConversation(workspace.id, {})
      persistUser(conversation.id, 'user_img_bad', 'Generate a robot', 1)
      const client = new FakeCodexClient()
      imageTurn(client, imageItem({ result: 'not base64 !!!' }))
      const args = runArgs(conversation.id, workspace.id, conversation.cwd, client)
      args.mode = 'agent'

      await runCodexSubscriptionChat(args)

      const parts = assistantMessages(conversation.id)[0].parts
      expect(parts.some((part) => part.type === 'generated-image')).toBe(false)
      const card = parts.find((part) => part.type === 'tool' && part.toolName === 'image_generation')
      expect(card).toMatchObject({ state: { status: 'error' } })
      if (card?.type !== 'tool' || card.state.status !== 'error') throw new Error('missing tool card')
      expect(card.state.error).toMatch(/Failed to store the generated image/)
      expect(existsSync(path.join(artifactsRoot, conversation.id))).toBe(false)
    })

    it('produces an error card when the result is empty', async () => {
      const workspace = makeWorkspace()
      const conversation = makeConversation(workspace.id, {})
      persistUser(conversation.id, 'user_img_empty', 'Generate a robot', 1)
      const client = new FakeCodexClient()
      imageTurn(client, imageItem({ result: '' }))
      const args = runArgs(conversation.id, workspace.id, conversation.cwd, client)
      args.mode = 'agent'

      await runCodexSubscriptionChat(args)

      const parts = assistantMessages(conversation.id)[0].parts
      expect(parts.some((part) => part.type === 'generated-image')).toBe(false)
      const card = parts.find((part) => part.type === 'tool' && part.toolName === 'image_generation')
      if (card?.type !== 'tool' || card.state.status !== 'error') throw new Error('missing tool card')
      expect(card.state.error).toMatch(/empty/i)
    })

    it('propagates runtime failure without attempting any writes', async () => {
      const workspace = makeWorkspace()
      const conversation = makeConversation(workspace.id, {})
      persistUser(conversation.id, 'user_img_failed', 'Generate a robot', 1)
      const client = new FakeCodexClient()
      imageTurn(client, imageItem({ status: 'failed', result: PNG_1X1 }))
      const args = runArgs(conversation.id, workspace.id, conversation.cwd, client)
      args.mode = 'agent'

      await runCodexSubscriptionChat(args)

      const parts = assistantMessages(conversation.id)[0].parts
      expect(parts.some((part) => part.type === 'generated-image')).toBe(false)
      const card = parts.find((part) => part.type === 'tool' && part.toolName === 'image_generation')
      expect(card).toMatchObject({ state: { status: 'error', error: 'Image generation failed.' } })
      expect(existsSync(path.join(artifactsRoot, conversation.id))).toBe(false)
    })

    it('uses the host-managed tool in Agent and Design and blocks native imagegen in every mode', async () => {
      const workspace = makeWorkspace()
      const agentConversation = makeConversation(workspace.id, {})
      persistUser(agentConversation.id, 'user_img_cfg_agent', 'Generate a robot', 1)
      const agentClient = new FakeCodexClient()
      agentClient.queueTurn({
        turnId: 'turn_cfg_agent',
        notifications: [completedNotification('thread_1', 'turn_cfg_agent')],
      })
      const agentArgs = runArgs(agentConversation.id, workspace.id, agentConversation.cwd, agentClient)
      agentArgs.mode = 'agent'
      agentArgs.permMode = 'full'
      await runCodexSubscriptionChat(agentArgs)
      expect(agentClient.startThreadCalls[0]).toMatchObject({
        config: { 'features.image_generation': false },
        dynamicTools: expect.not.arrayContaining([expect.objectContaining({ name: 'generate_image' })]),
      })
      expect(enabledTools(agentClient.startTurnCalls[0])).toContain('generate_image')

      const designConversation = makeConversation(workspace.id, {})
      persistUser(designConversation.id, 'user_img_cfg_design', 'Design a robot', 1)
      const designClient = new FakeCodexClient()
      designClient.queueTurn({
        turnId: 'turn_cfg_design',
        notifications: [completedNotification('thread_1', 'turn_cfg_design')],
      })
      const designArgs = runArgs(designConversation.id, workspace.id, designConversation.cwd, designClient)
      designArgs.mode = 'design'
      designArgs.permMode = 'full'
      await runCodexSubscriptionChat(designArgs)
      expect(designClient.startThreadCalls[0]).toMatchObject({
        config: { 'features.image_generation': false },
        dynamicTools: expect.not.arrayContaining([expect.objectContaining({ name: 'generate_image' })]),
      })
      expect(enabledTools(designClient.startTurnCalls[0])).toContain('generate_image')

      const askConversation = makeConversation(workspace.id, {})
      persistUser(askConversation.id, 'user_img_cfg_ask', 'Generate a robot', 1)
      const askClient = new FakeCodexClient()
      askClient.queueTurn({
        turnId: 'turn_cfg_ask',
        notifications: [completedNotification('thread_1', 'turn_cfg_ask')],
      })
      await runCodexSubscriptionChat(runArgs(askConversation.id, workspace.id, askConversation.cwd, askClient))
      expect(askClient.startThreadCalls[0]).toMatchObject({
        config: { 'features.image_generation': false },
        dynamicTools: expect.not.arrayContaining([expect.objectContaining({ name: 'generate_image' })]),
      })
      expect(enabledTools(askClient.startTurnCalls[0])).not.toContain('generate_image')

      // Plan is read-only, but the RUNTIME default for image_generation is `true` (0.153.4). Without the explicit
      // flag, the mode would gain artifact writing by omission.
      const planConversation = makeConversation(workspace.id, {})
      persistUser(planConversation.id, 'user_img_cfg_plan', 'Plan a robot', 1)
      const planClient = new FakeCodexClient()
      planClient.queueTurn({
        turnId: 'turn_cfg_plan',
        notifications: [completedNotification('thread_1', 'turn_cfg_plan')],
      })
      const planArgs = runArgs(planConversation.id, workspace.id, planConversation.cwd, planClient)
      planArgs.mode = 'plan'
      await runCodexSubscriptionChat(planArgs)
      expect(planClient.startThreadCalls[0]).toMatchObject({
        config: { 'features.image_generation': false },
        dynamicTools: expect.not.arrayContaining([expect.objectContaining({ name: 'generate_image' })]),
      })
      expect(enabledTools(planClient.startTurnCalls[0])).not.toContain('generate_image')
    })

    it('runs generate_image through the default Codex account, creates the asset and persists the preview', async () => {
      const workspace = makeWorkspace()
      const cwd = mkdtempSync(path.join(os.tmpdir(), 'maestrly-codex-image-'))
      const conversation = makeConversation(workspace.id, { cwd })
      persistUser(conversation.id, 'user_host_image', 'Create and use a hero image', 1)
      const client = new FakeCodexClient()
      // The main turn stays open while the dynamic tool starts a second, ephemeral thread on the same client.
      client.queueTurn({ turnId: 'turn_root_host_image', notifications: [] })
      client.queueTurn({
        turnId: 'turn_ephemeral_image',
        notifications: [
          usageNotification('thread_2', 'turn_ephemeral_image', {
            total: breakdown(120, 20, 7),
            last: breakdown(120, 20, 7),
          }),
          {
            method: 'item/completed',
            params: {
              threadId: 'thread_2',
              turnId: 'turn_ephemeral_image',
              item: imageItem(),
            },
          },
          completedNotification('thread_2', 'turn_ephemeral_image'),
        ],
      })
      const emitted: ChatStreamEvent[] = []
      const args = runArgs(conversation.id, workspace.id, cwd, client, (event) => emitted.push(event))
      args.mode = 'agent'
      args.permMode = 'full'

      try {
        const running = runCodexSubscriptionChat(args)
        await vi.waitFor(() => expect(client.startTurnCalls).toHaveLength(1))

        // Codex calls it over the host MCP server, where several calls overlap.
        const result = await callHostMcpTool(
          client.startThreadCalls[0],
          'generate_image',
          { prompt: 'A polished teal robot for a landing page hero', outputPath: 'public/images/hero.webp' },
          'generate_image_call'
        )

        expect(result.isError).toBeUndefined()
        expect(result.content).toEqual([
          expect.objectContaining({ type: 'text', text: expect.stringContaining('public/images/hero.png') }),
        ])
        expect((await hostMcpTools(client.startThreadCalls[0])).map((tool) => tool.name)).toContain('generate_image')
        client.emit(completedNotification('thread_1', 'turn_root_host_image'))
        await running

        expect(client.startThreadCalls).toHaveLength(2)
        expect(client.startThreadCalls[0]).toMatchObject({ model: 'gpt-5.6-sol' })
        expect(client.startThreadCalls[0]).toMatchObject({
          config: { 'features.image_generation': false },
          dynamicTools: expect.not.arrayContaining([expect.objectContaining({ name: 'generate_image' })]),
        })
        expect(client.startThreadCalls[1]).toMatchObject({
          ephemeral: false,
          model: 'gpt-5.6-mini',
          dynamicTools: [],
          config: { 'features.image_generation': true },
        })
        const imageConfig = (client.startThreadCalls[1] as { config: Record<string, unknown> }).config
        expect(imageConfig).not.toHaveProperty('model_auto_compact_token_limit')
        expect(imageConfig).not.toHaveProperty('model_auto_compact_token_limit_scope')
        expect(client.deleteThreadCalls).toContainEqual({ threadId: 'thread_2' })
        expect(args.broker.assert).toHaveBeenCalledWith(
          expect.objectContaining({
            action: 'edit',
            resources: expect.arrayContaining([
              path.join(cwd, 'public/images/hero.webp'),
              path.join(cwd, 'public/images/hero.png'),
            ]),
          })
        )
        expect(readFileSync(path.join(cwd, 'public/images/hero.png'))).toEqual(Buffer.from(PNG_1X1, 'base64'))

        const parts = assistantMessages(conversation.id)[0].parts
        const preview = parts.find((part) => part.type === 'generated-image')
        expect(preview).toMatchObject({ type: 'generated-image', id: 'generate_image_call_image' })
        expect(JSON.stringify(parts)).not.toContain(PNG_1X1.slice(0, 32))
        expect(emitted).toContainEqual(expect.objectContaining({ kind: 'generated-image' }))
        expect(emitted.find((event) => event.kind === 'finish')).toMatchObject({
          usage: {
            subInput: 100,
            subOutput: 7,
            subCachedInput: 20,
            subagentUsage: [
              {
                providerId: 'builtin_codex_subscription',
                modelId: 'gpt-5.6-mini',
                input: 100,
                output: 7,
                cachedInput: 20,
                catalogInput: 100,
                catalogOutput: 7,
                catalogCacheRead: 20,
              },
            ],
          },
        })
      } finally {
        rmSync(cwd, { recursive: true, force: true })
      }
    })

    it('consistently uses the default Codex account when the conversation uses a secondary account', async () => {
      const workspace = makeWorkspace()
      const conversation = makeConversation(workspace.id, {})
      persistUser(conversation.id, 'user_secondary_account_image', 'Generate an image', 1)
      const secondaryClient = new FakeCodexClient()
      const defaultClient = new FakeCodexClient()
      secondaryClient.queueTurn({ turnId: 'turn_secondary_root_image', notifications: [] })
      defaultClient.queueTurn({
        turnId: 'turn_default_image',
        notifications: [
          usageNotification('thread_1', 'turn_default_image', {
            total: breakdown(120, 20, 7),
            last: breakdown(120, 20, 7),
          }),
          {
            method: 'item/completed',
            params: { threadId: 'thread_1', turnId: 'turn_default_image', item: imageItem() },
          },
          completedNotification('thread_1', 'turn_default_image'),
        ],
      })
      const emitted: ChatStreamEvent[] = []
      const args = runArgs(conversation.id, workspace.id, conversation.cwd, secondaryClient, (event) =>
        emitted.push(event)
      )
      codexManagerBridge.setClient(secondaryClient, 'secondary')
      codexManagerBridge.setClient(defaultClient, null)
      args.selection = {
        providerId: 'builtin_codex_subscription@secondary',
        modelId: 'secondary-chat-model',
      }
      args.mode = 'agent'
      args.permMode = 'full'

      const running = runCodexSubscriptionChat(args)
      await vi.waitFor(() => expect(secondaryClient.startTurnCalls).toHaveLength(1))
      const response = secondaryClient.serverRequest({
        id: 'secondary_account_image_request',
        method: 'item/tool/call',
        params: {
          threadId: 'thread_1',
          turnId: 'turn_secondary_root_image',
          itemId: 'secondary_account_image_call',
          callId: 'secondary_account_image_call',
          tool: 'generate_image',
          arguments: { prompt: 'A default-account image' },
        },
      })

      await expect(response).resolves.toMatchObject({ success: true })
      secondaryClient.emit(completedNotification('thread_1', 'turn_secondary_root_image'))
      await running

      expect(secondaryClient.startThreadCalls).toHaveLength(1)
      expect(secondaryClient.startThreadCalls[0]).toMatchObject({ model: 'secondary-chat-model' })
      expect(defaultClient.startThreadCalls).toHaveLength(1)
      expect(defaultClient.startThreadCalls[0]).toMatchObject({
        model: 'gpt-5.6-mini',
        ephemeral: false,
        config: { 'features.image_generation': true },
      })
      expect(codexManagerBridge.getCodexSubscriptionManager).toHaveBeenCalledWith(null)
      expect(chatDiagMock).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: 'model-call-usage',
          provider: 'builtin_codex_subscription',
          model: 'gpt-5.6-mini',
        })
      )
      expect(emitted.find((event) => event.kind === 'finish')).toMatchObject({
        usage: {
          subagentUsage: [
            expect.objectContaining({
              providerId: 'builtin_codex_subscription',
              modelId: 'gpt-5.6-mini',
              input: 100,
              output: 7,
              cachedInput: 20,
            }),
          ],
        },
      })
    })

    it('preserves auxiliary tokens when generate_image fails after consumption and before asset creation', async () => {
      const workspace = makeWorkspace()
      const conversation = makeConversation(workspace.id, {})
      persistUser(conversation.id, 'user_host_image_failure', 'Generate an image', 1)
      const client = new FakeCodexClient()
      client.queueTurn({ turnId: 'turn_root_host_image_failure', notifications: [] })
      client.queueTurn({
        turnId: 'turn_ephemeral_image_failure',
        notifications: [
          usageNotification('thread_2', 'turn_ephemeral_image_failure', {
            total: breakdown(40, 0, 3),
            last: breakdown(40, 0, 3),
          }),
          completedNotification('thread_2', 'turn_ephemeral_image_failure', 'failed'),
        ],
      })
      const emitted: ChatStreamEvent[] = []
      const args = runArgs(conversation.id, workspace.id, conversation.cwd, client, (event) => emitted.push(event))
      args.mode = 'agent'
      args.permMode = 'full'

      const running = runCodexSubscriptionChat(args)
      await vi.waitFor(() => expect(client.startTurnCalls).toHaveLength(1))
      const response = client.serverRequest({
        id: 'generate_image_failure_request',
        method: 'item/tool/call',
        params: {
          threadId: 'thread_1',
          turnId: 'turn_root_host_image_failure',
          itemId: 'generate_image_failure_call',
          callId: 'generate_image_failure_call',
          tool: 'generate_image',
          arguments: { prompt: 'A failed teal robot image' },
        },
      })

      await expect(response).resolves.toMatchObject({ success: false })
      client.emit(completedNotification('thread_1', 'turn_root_host_image_failure'))
      await running

      expect(emitted.find((event) => event.kind === 'finish')).toMatchObject({
        usage: {
          subInput: 40,
          subOutput: 3,
          subagentUsage: [
            {
              providerId: 'builtin_codex_subscription',
              modelId: 'gpt-5.6-mini',
              input: 40,
              output: 3,
              catalogInput: 40,
              catalogOutput: 3,
            },
          ],
        },
      })
      expect(assistantMessages(conversation.id)[0].parts.some((part) => part.type === 'generated-image')).toBe(false)
    })

    it('runs generate_image in a Codex worker, namespaces the call and publishes the preview in the parent', async () => {
      const workspace = makeWorkspace()
      const conversation = makeConversation(workspace.id, {})
      persistUser(conversation.id, 'user_worker_image', 'Delegate image creation', 1)
      const client = new FakeCodexClient()
      client.queueTurn({ turnId: 'turn_root_worker_image', notifications: [] })
      client.queueTurn({
        turnId: 'turn_child_worker_image',
        notifications: [
          {
            method: 'turn/started',
            params: { threadId: 'thread_2', turn: { id: 'turn_child_worker_image', status: 'inProgress' } },
          },
        ],
      })
      client.queueTurn({
        turnId: 'turn_ephemeral_worker_image',
        notifications: [
          {
            method: 'item/completed',
            params: {
              threadId: 'thread_3',
              turnId: 'turn_ephemeral_worker_image',
              item: imageItem({ id: 'worker_image_item' }),
            },
          },
          completedNotification('thread_3', 'turn_ephemeral_worker_image'),
        ],
      })
      const profile = {
        version: 1 as const,
        agentName: 'general-purpose',
        category: 'implementation',
        effective: {
          providerId: 'builtin_codex_subscription',
          modelId: 'gpt-5.6-mini',
          configuredEffort: 'high',
          sentEffort: 'high',
          source: 'conversation-agent' as const,
          ruleKey: 'general-purpose',
          candidateIndex: 0,
        },
        attempts: [],
      }
      resolveSubagentExecutionProfileMock.mockResolvedValueOnce({
        definition: {
          name: 'general-purpose',
          category: 'implementation',
          description: 'Worker',
          prompt: 'Implement the requested image task.',
          source: 'built-in',
          tools: ['bash', 'generate_image'],
        },
        profile,
      })
      const emitted: ChatStreamEvent[] = []
      const args = runArgs(conversation.id, workspace.id, conversation.cwd, client, (event) => emitted.push(event))
      args.mode = 'agent'
      args.permMode = 'full'

      const running = runCodexSubscriptionChat(args)
      await vi.waitFor(() => expect(client.startTurnCalls).toHaveLength(1))
      const task = client.serverRequest({
        id: 'worker_task_request',
        method: 'item/tool/call',
        params: {
          threadId: 'thread_1',
          turnId: 'turn_root_worker_image',
          itemId: 'worker_task_call',
          callId: 'worker_task_call',
          tool: 'task',
          arguments: { agent: 'general-purpose', prompt: 'Generate the requested hero image.' },
        },
      })

      await vi.waitFor(() => expect(client.startTurnCalls).toHaveLength(2))
      const childImage = client.serverRequest({
        id: 'worker_image_request',
        method: 'item/tool/call',
        params: {
          threadId: 'thread_2',
          turnId: 'turn_child_worker_image',
          itemId: 'child_generate_image_call',
          callId: 'child_generate_image_call',
          tool: 'generate_image',
          arguments: { prompt: 'A polished teal robot hero image' },
        },
      })

      await expect(childImage).resolves.toMatchObject({ success: true })
      client.emit(completedNotification('thread_2', 'turn_child_worker_image'))
      await expect(task).resolves.toMatchObject({ success: true })
      client.emit(completedNotification('thread_1', 'turn_root_worker_image'))
      await running

      const childStart = client.startThreadCalls[1] as {
        dynamicTools: Array<{ name: string }>
        config: Record<string, unknown>
      }
      expect(childStart.dynamicTools).toEqual(
        expect.arrayContaining([expect.objectContaining({ name: 'generate_image' })])
      )
      expect(childStart.config['features.image_generation']).toBe(false)
      expect(client.startThreadCalls[2]).toMatchObject({
        ephemeral: false,
        dynamicTools: [],
        config: { 'features.image_generation': true },
      })
      expect(client.deleteThreadCalls).toContainEqual({ threadId: 'thread_3' })
      const parts = assistantMessages(conversation.id)[0].parts
      expect(parts).toContainEqual(
        expect.objectContaining({
          type: 'generated-image',
          id: 'subagent:worker_task_call:child_generate_image_call_image',
        })
      )
      expect(JSON.stringify(parts)).not.toContain(PNG_1X1.slice(0, 32))
      expect(emitted).toContainEqual(
        expect.objectContaining({
          kind: 'generated-image',
          partId: 'subagent:worker_task_call:child_generate_image_call_image',
        })
      )
    })

    it('the global/conversation image generation toggle removes the host-managed tool from Agent', async () => {
      const { patchConvUiPrefs, setAppFlag } = await import('../../src/main/store')
      const workspace = makeWorkspace()

      // (a) Disabled GLOBALLY.
      setAppFlag('chat.imageGen', false)
      const globalOff = makeConversation(workspace.id, {})
      persistUser(globalOff.id, 'user_img_off_global', 'Generate a robot', 1)
      const globalClient = new FakeCodexClient()
      globalClient.queueTurn({
        turnId: 'turn_img_off_global',
        notifications: [completedNotification('thread_1', 'turn_img_off_global')],
      })
      const globalArgs = runArgs(globalOff.id, workspace.id, globalOff.cwd, globalClient)
      globalArgs.mode = 'agent'
      await runCodexSubscriptionChat(globalArgs)
      expect(globalClient.startThreadCalls[0]).toMatchObject({
        config: { 'features.image_generation': false },
        dynamicTools: expect.not.arrayContaining([expect.objectContaining({ name: 'generate_image' })]),
      })

      // (b) Enabled globally again, but DISABLED for this conversation (the override wins).
      setAppFlag('chat.imageGen', true)
      const convOff = makeConversation(workspace.id, {})
      persistUser(convOff.id, 'user_img_off_conv', 'Generate a robot', 1)
      patchConvUiPrefs(convOff.id, { chat: { tools: { imageGen: false } } })
      const convClient = new FakeCodexClient()
      convClient.queueTurn({
        turnId: 'turn_img_off_conv',
        notifications: [completedNotification('thread_1', 'turn_img_off_conv')],
      })
      const convArgs = runArgs(convOff.id, workspace.id, convOff.cwd, convClient)
      convArgs.mode = 'agent'
      await runCodexSubscriptionChat(convArgs)
      expect(convClient.startThreadCalls[0]).toMatchObject({
        config: { 'features.image_generation': false },
        dynamicTools: expect.not.arrayContaining([expect.objectContaining({ name: 'generate_image' })]),
      })
    })

    it('replaying item/completed for the same image does not write a second file', async () => {
      const workspace = makeWorkspace()
      const conversation = makeConversation(workspace.id, {})
      persistUser(conversation.id, 'user_img_replay', 'Generate a robot', 1)
      const client = new FakeCodexClient()
      const item = imageItem()
      client.queueTurn({
        turnId: 'turn_img_replay',
        notifications: [
          { method: 'item/started', params: { threadId: 'thread_1', turnId: 'turn_img_replay', item } },
          { method: 'item/completed', params: { threadId: 'thread_1', turnId: 'turn_img_replay', item } },
          // Identical REPLAY: without deduplication, a second write would orphan the first file.
          { method: 'item/completed', params: { threadId: 'thread_1', turnId: 'turn_img_replay', item } },
          completedNotification('thread_1', 'turn_img_replay'),
        ],
      })
      const args = runArgs(conversation.id, workspace.id, conversation.cwd, client)
      args.mode = 'agent'

      await runCodexSubscriptionChat(args)

      const parts = assistantMessages(conversation.id)[0].parts
      const images = parts.filter((part) => part.type === 'generated-image')
      expect(images).toHaveLength(1)
      if (images[0].type !== 'generated-image') throw new Error('missing generated image part')
      // Exactly ONE file in the conversation directory, referenced by the part.
      const files = readdirSync(path.join(artifactsRoot, conversation.id))
      expect(files).toEqual([`${images[0].artifactId}.png`])
    })

    it('waits for the in-flight write even when app-server dies before turn/completed', async () => {
      const workspace = makeWorkspace()
      const conversation = makeConversation(workspace.id, {})
      persistUser(conversation.id, 'user_img_exit', 'Generate a robot', 1)

      // This client process dies just after item/completed: the turn NEVER receives turn/completed and the
      // runner takes the error path. The finally block must await the write; otherwise the part would not be
      // persisted and the write would outlive the runner (potentially recreating the directory after deletion/wiping).
      let triggerExit!: () => void
      const exit = new Promise<never>((_resolve, reject) => {
        triggerExit = () => reject(new Error('Codex app-server exited before the turn completed'))
      })
      void exit.catch(() => {})
      class ExitingFakeCodexClient extends FakeCodexClient {
        waitForExit(): Promise<never> {
          return exit
        }
      }
      const client = new ExitingFakeCodexClient()
      client.queueTurn({
        turnId: 'turn_img_exit',
        notifications: [
          { method: 'item/started', params: { threadId: 'thread_1', turnId: 'turn_img_exit', item: imageItem() } },
          { method: 'item/completed', params: { threadId: 'thread_1', turnId: 'turn_img_exit', item: imageItem() } },
        ],
      })
      client.onNotification((notification) => {
        // One tick after the item: the write (mkdir/write/rename) is still in flight when exit fires.
        if (notification.method === 'item/completed') setImmediate(triggerExit)
      })
      const args = runArgs(conversation.id, workspace.id, conversation.cwd, client)
      args.mode = 'agent'

      await runCodexSubscriptionChat(args)

      // The runner converts transport failure to a message error event (without rejecting)...
      const message = assistantMessages(conversation.id)[0]
      expect(message.error).toMatch(/exited/)
      // ...but finally awaited the in-flight write: the part exists in SQLite and the file is intact.
      const image = message.parts.find((part) => part.type === 'generated-image')
      if (image?.type !== 'generated-image') throw new Error('missing generated image part')
      const files = readdirSync(path.join(artifactsRoot, conversation.id))
      expect(files).toEqual([`${image.artifactId}.png`])
    })
  })

  describe('root account failover', () => {
    const PRIMARY = 'builtin_codex_subscription'
    const FALLBACK = 'builtin_codex_subscription@acc_b'
    const SECOND_FALLBACK = 'builtin_codex_subscription@acc_c'

    function halfOpenLease(): { leaseId: string; generation: number } {
      const router = getSubscriptionFailoverRouter()
      const now = Date.now()
      router.markExhausted(PRIMARY, {
        reason: 'quota',
        source: 'structured-error',
        resetsAt: now - 1,
        now: now - 2,
      })
      const admitted = router.tryAdmit(PRIMARY, now)
      if (!admitted.ok || !admitted.lease) throw new Error('expected half-open lease')
      return admitted.lease
    }

    function expectFutureProbe(): void {
      const router = getSubscriptionFailoverRouter()
      const health = router.getHealth(PRIMARY)
      expect(health.state).toBe('exhausted')
      expect(router.tryAdmit(PRIMARY, health.exhaustion!.nextProbeAt).ok).toBe(true)
    }

    function failoverTarget(
      client: FakeCodexClient,
      providerId: string,
      accountId: string | null,
      contextWindow?: number,
      requestedContextWindow?: number | null,
      manager?: {
        observeModelContextWindow(modelId: string, value: number, requestedNominal?: number | null): void
      },
      effectiveContextWindow?: number
    ) {
      return {
        providerId,
        accountId,
        client: client as unknown as CodexAppServerClient,
        model: {
          id: 'gpt-5.6-sol',
          model: 'gpt-5.6',
          ...(contextWindow !== undefined ? { contextWindow } : {}),
        },
        runtimeModelId: 'gpt-5.6-sol',
        serviceTier: 'priority' as string | null,
        dropImages: false,
        ...(contextWindow !== undefined ? { contextWindow } : {}),
        ...(requestedContextWindow != null ? { requestedContextWindow } : {}),
        ...(manager ? { manager } : {}),
        ...(effectiveContextWindow !== undefined ? { effectiveContextWindow } : {}),
      }
    }

    it.each(['fits', 'tokens', 'transport'])('preserves a full failover continuation (%s)', async (limit) => {
      const workspace = makeWorkspace()
      const conversation = makeConversation(workspace.id, {})
      const historyText = 'a'.repeat(450_000) + 'MIDDLE_HISTORY_SENTINEL' + 'z'.repeat(450_000)
      persistUser(conversation.id, 'prior', historyText, 1)
      persistUser(conversation.id, 'current', 'Continue', 2)
      const clientA = new FakeCodexClient()
      const clientB = new FakeCodexClient()
      codexManagerBridge.setClient(clientB, 'acc_b')
      clientA.queueTurn({
        turnId: 'failed',
        notifications: [
          {
            method: 'item/agentMessage/delta',
            params: {
              threadId: 'thread_1',
              turnId: 'failed',
              itemId: 'partial',
              delta: limit === 'transport' ? 'Partial output'.repeat(20_000) : 'Partial output',
            },
          },
          completedNotification('thread_1', 'failed', 'failed', 'UsageLimitExceeded: weekly'),
        ],
      })
      clientB.queueTurn({ turnId: 'replay', notifications: [completedNotification('thread_1', 'replay')] })
      const emitted: ChatStreamEvent[] = []
      const args = runArgs(conversation.id, workspace.id, conversation.cwd, clientA, (e) => emitted.push(e))
      // Equal windows must still check the full replay, including output from the interrupted turn.
      args.contextWindow = limit === 'tokens' ? 100_000 : 1_000_000
      args.failoverChain = [PRIMARY, FALLBACK]
      args.resolveNextTarget = vi.fn(async () => failoverTarget(clientB, FALLBACK, 'acc_b', args.contextWindow))
      await runCodexSubscriptionChat(args)
      if (limit !== 'fits') {
        expect(clientB.startThreadCalls).toHaveLength(0)
        expect(clientB.startTurnCalls).toHaveLength(0)
        expect(emitted).toContainEqual(
          expect.objectContaining({
            kind: 'error',
            message: expect.stringContaining('compaction is unavailable'),
          })
        )
      } else {
        const prompt = (clientB.startTurnCalls[0] as { input: Array<{ text?: string }> }).input
          .map((p) => p.text ?? '')
          .join('')
        expect(prompt.includes(historyText)).toBe(true)
        expect(prompt).toContain('Partial output')
      }
    })

    it('quota before output switches to B with one bubble and binding accountId B', async () => {
      const workspace = makeWorkspace()
      const conversation = makeConversation(workspace.id, {})
      persistUser(conversation.id, 'user_failover_pre', 'Hello', 1)
      const clientA = new FakeCodexClient()
      const clientB = new FakeCodexClient()
      codexManagerBridge.setClient(clientA, null)
      codexManagerBridge.setClient(clientB, 'acc_b')

      clientA.queueStartTurnError(new Error('UsageLimitExceeded: weekly quota exhausted'))
      clientB.queueTurn({
        turnId: 'turn_b1',
        notifications: [
          {
            method: 'item/agentMessage/delta',
            params: { threadId: 'thread_1', turnId: 'turn_b1', itemId: 'answer_b', delta: 'From account B.' },
          },
          usageNotification('thread_1', 'turn_b1', {
            total: breakdown(40, 5, 8),
            last: breakdown(40, 5, 8),
          }),
          completedNotification('thread_1', 'turn_b1'),
        ],
      })

      const emitted: ChatStreamEvent[] = []
      const resolveNextTarget = vi.fn(async () => ({
        ...failoverTarget(clientB, FALLBACK, 'acc_b'),
        runtimeModelId: 'gpt-6-astra',
      }))
      const onFailoverTransition = vi.fn()
      const onEffectiveTargetChanged = vi.fn()
      const args = runArgs(conversation.id, workspace.id, conversation.cwd, clientA, (e) => emitted.push(e))
      args.failoverChain = [PRIMARY, FALLBACK]
      args.resolveNextTarget = resolveNextTarget
      args.onFailoverTransition = onFailoverTransition
      args.onEffectiveTargetChanged = onEffectiveTargetChanged

      await expect(runCodexSubscriptionChat(args)).resolves.toMatchObject({
        planSubmitted: false,
        threadId: 'thread_1',
      })

      expect(resolveNextTarget).toHaveBeenCalledOnce()
      expect(onFailoverTransition).toHaveBeenCalledWith(
        expect.objectContaining({ scope: 'root', fromProviderId: PRIMARY, toProviderId: FALLBACK })
      )
      expect(onEffectiveTargetChanged).toHaveBeenCalledWith({ providerId: FALLBACK, accountId: 'acc_b' })
      expect(emitted.filter((e) => e.kind === 'message-start')).toHaveLength(1)
      expect(emitted.filter((e) => e.kind === 'finish')).toHaveLength(1)
      expect(emitted.filter((e) => e.kind === 'error')).toEqual([])
      expect(clientA.startThreadCalls).toHaveLength(1)
      expect(clientB.startThreadCalls).toHaveLength(1)
      expect(clientB.startTurnCalls[0]).toMatchObject({
        model: 'gpt-6-astra',
        collaborationMode: { settings: { model: 'gpt-6-astra' } },
      })
      expect(getCodexThreadBinding(conversation.id)?.accountId).toBe('acc_b')
      expect(assistantMessages(conversation.id)).toHaveLength(1)
    })

    it.each(['direct', 'prepared-compaction'])(
      'loads bounded active history on demand during resumed-turn failover without duplicating the assistant (%s)',
      async (mode) => {
        const workspace = makeWorkspace()
        const conversation = makeConversation(workspace.id, {})
        const clientA = new FakeCodexClient()
        const clientB = new FakeCodexClient()
        codexManagerBridge.setClient(clientA, null)
        codexManagerBridge.setClient(clientB, 'acc_b')

        persistUser(
          conversation.id,
          'user_resumed_fo_1',
          mode === 'prepared-compaction' ? 'Turn 1 original prompt '.repeat(350) : 'Turn 1 original prompt',
          1
        )
        clientA.queueTurn({
          turnId: 'turn_a_1',
          notifications: [
            {
              method: 'item/completed',
              params: {
                threadId: 'thread_1',
                turnId: 'turn_a_1',
                item: { id: 'a_1', type: 'agentMessage', text: 'Turn 1 original answer.' },
              },
            },
            completedNotification('thread_1', 'turn_a_1'),
          ],
        })
        await runCodexSubscriptionChat(runArgs(conversation.id, workspace.id, conversation.cwd, clientA))

        persistUser(conversation.id, 'user_resumed_fo_2', 'Turn 2 resumed prompt', 3)
        clientA.queueTurn({ turnId: 'turn_a_2', notifications: [] })
        clientB.queueTurn({
          turnId: 'turn_b_2',
          notifications: [
            {
              method: 'item/completed',
              params: {
                threadId: 'thread_1',
                turnId: 'turn_b_2',
                item: { id: 'b_2', type: 'agentMessage', text: 'Finished on B.' },
              },
            },
            completedNotification('thread_1', 'turn_b_2'),
          ],
        })

        const { prepareSpy, partsReadIds } = trackChatPartsReads()

        const args = runArgs(conversation.id, workspace.id, conversation.cwd, clientA)
        args.preflightedResume = true
        args.contextWindow = mode === 'prepared-compaction' ? 20_000 : 100_000
        args.failoverChain = [PRIMARY, FALLBACK]
        args.resolveNextTarget = vi.fn(async () => failoverTarget(clientB, FALLBACK, 'acc_b', args.contextWindow))
        if (mode === 'prepared-compaction') {
          args.compactHistory = vi.fn(async () => {
            const currentAssistant = assistantMessages(conversation.id).at(-1)!
            upsertChatMessage({
              ...currentAssistant,
              parts: [
                ...currentAssistant.parts,
                { type: 'compaction', id: 'prep_cmp_fo', text: 'Prepared failover summary', origin: 'prepared' },
              ],
            })
            return {
              summary: 'Prepared failover summary',
              prepared: {
                messageId: currentAssistant.id,
                afterPartId: 'partial_a_2',
                partId: 'prep_cmp_fo',
              },
            }
          })
        }

        const running = runCodexSubscriptionChat(args)
        try {
          await vi.waitFor(() => expect(clientA.startTurnCalls).toHaveLength(2), { timeout: 20000 })
          // On resumed turn start, earlier history has not been materialized yet.
          expect(partsReadIds).toEqual(['user_resumed_fo_2'])

          clientA.emit({
            method: 'item/agentMessage/delta',
            params: { threadId: 'thread_1', turnId: 'turn_a_2', itemId: 'partial_a_2', delta: 'Partial answer on A.' },
          })
          // Simulate a steering message persisted after the in-progress assistant row.
          upsertChatMessage({
            id: 'steering_mid_turn',
            conversationId: conversation.id,
            role: 'user',
            parts: [{ type: 'text', id: 'steer_t', text: 'Steer instruction mid-turn' }],
            steering: { status: 'queued' },
            createdAt: 4,
          })
          clientA.emit(completedNotification('thread_1', 'turn_a_2', 'failed', 'UsageLimitExceeded: weekly'))
          await running
        } finally {
          prepareSpy.mockRestore()
        }

        const failoverPrompt = (clientB.startTurnCalls[0] as { input: Array<{ text?: string }> }).input
          .map((part) => part.text ?? '')
          .join('')
        if (mode === 'direct') {
          expect(failoverPrompt).toContain('Turn 1 original prompt')
          expect(failoverPrompt).toContain('Turn 1 original answer.')
          expect(failoverPrompt).toContain('Turn 2 resumed prompt')
          expect(failoverPrompt.match(/Partial answer on A./g)).toHaveLength(1)
          expect(failoverPrompt).not.toContain('Steer instruction mid-turn')
        } else {
          expect(failoverPrompt).toContain('Prepared failover summary')
          expect(failoverPrompt).toContain('Steer instruction mid-turn')
          expect(failoverPrompt).not.toContain('Turn 1 original prompt')
          expect(failoverPrompt).not.toContain('Partial answer on A.')
        }
      }
    )

    it('settles automatic native compaction before failover and accepts the next account lifecycle', async () => {
      const workspace = makeWorkspace()
      const conversation = makeConversation(workspace.id, {})
      persistUser(conversation.id, 'user_auto_failover', 'Continue after quota exhaustion', 1)
      const clientA = new FakeCodexClient()
      const clientB = new FakeCodexClient()
      codexManagerBridge.setClient(clientA, null)
      codexManagerBridge.setClient(clientB, 'acc_b')
      const nativeItem = (method: string, turnId: string): CodexNotification => ({
        method,
        params: { threadId: 'thread_1', turnId, item: { type: 'contextCompaction', id: 'native_item' } },
      })
      clientA.queueTurn({
        turnId: 'turn_auto_a',
        notifications: [
          usageNotification(
            'thread_1',
            'turn_auto_a',
            { total: breakdown(800, 0, 10), last: breakdown(800, 0, 10) },
            1_000
          ),
          nativeItem('item/started', 'turn_auto_a'),
          usageNotification(
            'thread_1',
            'turn_auto_a',
            { total: breakdown(900, 0, 20), last: breakdown(100, 0, 10) },
            1_000
          ),
          completedNotification('thread_1', 'turn_auto_a', 'failed', 'UsageLimitExceeded: weekly quota exhausted'),
          usageNotification(
            'thread_1',
            'turn_auto_a',
            { total: breakdown(999, 0, 30), last: breakdown(1, 0, 10) },
            1_000
          ),
          nativeItem('item/started', 'turn_auto_a'),
          nativeItem('item/completed', 'turn_auto_a'),
        ],
      })
      clientB.queueTurn({
        turnId: 'turn_auto_b',
        notifications: [
          usageNotification(
            'thread_1',
            'turn_auto_b',
            { total: breakdown(200, 0, 10), last: breakdown(200, 0, 10) },
            1_000
          ),
          nativeItem('item/started', 'turn_auto_b'),
          usageNotification(
            'thread_1',
            'turn_auto_b',
            { total: breakdown(300, 0, 20), last: breakdown(100, 0, 10) },
            1_000
          ),
          nativeItem('item/completed', 'turn_auto_b'),
          usageNotification(
            'thread_1',
            'turn_auto_b',
            { total: breakdown(500, 0, 30), last: breakdown(250, 0, 10) },
            1_000
          ),
          completedNotification('thread_1', 'turn_auto_b'),
        ],
      })
      const emitted: ChatStreamEvent[] = []
      const args = runArgs(conversation.id, workspace.id, conversation.cwd, clientA, (event) => emitted.push(event))
      args.selection = { providerId: PRIMARY, modelId: 'gpt-6-astra' }
      args.runtimeModel = astraRuntimeModel()
      args.contextWindow = 1_000
      args.failoverChain = [PRIMARY, FALLBACK]
      args.resolveNextTarget = vi.fn(async () => {
        const assistant = assistantMessages(conversation.id)[0]
        expect(assistant.compactionProgress).toMatchObject({
          status: 'failed',
          beforeTokens: 810,
          error: 'UsageLimitExceeded: weekly quota exhausted',
        })
        expect(assistant.compactionProgress).not.toHaveProperty('afterTokens')
        expect(assistant.contextSnapshot?.usedTokens).toBe(810)
        clientA.emit(nativeItem('item/completed', 'turn_auto_a'))
        return {
          ...failoverTarget(clientB, FALLBACK, 'acc_b', 100_000),
          model: astraRuntimeModel(),
          runtimeModelId: 'gpt-6-astra',
        }
      })
      await runCodexSubscriptionChat(args)
      for (const client of [clientA, clientB]) {
        const { config } = client.startThreadCalls[0] as { config: Record<string, unknown> }
        expect(config).toMatchObject(ROOT_THREAD_NATIVE_AUTO_COMPACTION_CONFIG)
        expect(config).not.toHaveProperty(['features.context_management.experimental_mode'])
      }
      expect(args.resolveNextTarget).toHaveBeenCalledOnce()
      expect(
        emitted.filter((event) => event.kind === 'compaction-progress').map((event) => event.progress.status)
      ).toEqual(['running', 'failed', 'running', 'completed', 'completed'])
      expect(emitted.filter((event) => event.kind === 'compaction')).toHaveLength(1)
      expect(
        emitted.filter((event) => event.kind === 'context-usage').some((event) => event.snapshot.usedTokens === 11)
      ).toBe(false)
      const assistant = assistantMessages(conversation.id)[0]
      expect(assistant.compactionProgress).toMatchObject({ status: 'completed', beforeTokens: 210, afterTokens: 110 })
      expect(assistant.contextSnapshot?.usedTokens).toBe(260)
      expect(assistant.error).toBeUndefined()
      expect(getCodexThreadBinding(conversation.id)?.accountId).toBe('acc_b')
    })

    it('updates and removes the nominal window before each failover thread/start and associates observations', async () => {
      const workspace = makeWorkspace()
      const conversation = makeConversation(workspace.id, {})
      persistUser(conversation.id, 'user_failover_requested_window', 'Continue with the next account', 1)
      const clientA = new FakeCodexClient()
      const clientB = new FakeCodexClient()
      const clientC = new FakeCodexClient()
      codexManagerBridge.setClient(clientA, null)
      codexManagerBridge.setClient(clientB, 'acc_b')
      codexManagerBridge.setClient(clientC, 'acc_c')

      clientA.startThreadError = new Error('UsageLimitExceeded: weekly quota exhausted')
      clientB.queueTurn({
        turnId: 'turn_b_requested_window',
        notifications: [
          usageNotification(
            'thread_1',
            'turn_b_requested_window',
            { total: breakdown(40, 5, 8), last: breakdown(40, 5, 8) },
            280_000
          ),
          completedNotification('thread_1', 'turn_b_requested_window', 'failed', 'UsageLimitExceeded: weekly'),
        ],
      })
      clientC.queueTurn({
        turnId: 'turn_c_requested_window',
        notifications: [
          usageNotification(
            'thread_1',
            'turn_c_requested_window',
            { total: breakdown(20, 0, 4), last: breakdown(20, 0, 4) },
            185_000
          ),
          completedNotification('thread_1', 'turn_c_requested_window'),
        ],
      })

      const observeB = vi.fn()
      const observeC = vi.fn()
      const onModelContextWindow = vi.fn()
      const onEffectiveTargetChanged = vi.fn()
      const args = runArgs(conversation.id, workspace.id, conversation.cwd, clientA)
      args.requestedContextWindow = 1_000_000
      args.failoverChain = [PRIMARY, FALLBACK, SECOND_FALLBACK]
      args.resolveNextTarget = vi.fn(async (_failure, attempted) =>
        attempted.has(FALLBACK)
          ? failoverTarget(
              clientC,
              SECOND_FALLBACK,
              'acc_c',
              100_000,
              null,
              { observeModelContextWindow: observeC },
              190_000
            )
          : failoverTarget(
              clientB,
              FALLBACK,
              'acc_b',
              200_000,
              300_000,
              { observeModelContextWindow: observeB },
              285_000
            )
      )
      args.onModelContextWindow = onModelContextWindow
      args.onEffectiveTargetChanged = onEffectiveTargetChanged

      await runCodexSubscriptionChat(args)

      const configA = (clientA.startThreadCalls[0] as { config: Record<string, unknown> }).config
      const configB = (clientB.startThreadCalls[0] as { config: Record<string, unknown> }).config
      const configC = (clientC.startThreadCalls[0] as { config: Record<string, unknown> }).config
      expect(configA.model_context_window).toBe(1_000_000)
      expect(configB.model_context_window).toBe(300_000)
      expect(configC).not.toHaveProperty('model_context_window')
      for (const config of [configA, configB, configC]) {
        expect({
          model_auto_compact_token_limit: config.model_auto_compact_token_limit,
          model_auto_compact_token_limit_scope: config.model_auto_compact_token_limit_scope,
        }).toEqual(ROOT_THREAD_NATIVE_AUTO_COMPACTION_CONFIG)
      }
      expect(onEffectiveTargetChanged).toHaveBeenNthCalledWith(1, {
        providerId: FALLBACK,
        accountId: 'acc_b',
        contextWindow: 285_000,
        requestedContextWindow: 300_000,
      })
      expect(onEffectiveTargetChanged).toHaveBeenNthCalledWith(2, {
        providerId: SECOND_FALLBACK,
        accountId: 'acc_c',
        contextWindow: 190_000,
      })
      expect(onModelContextWindow).toHaveBeenNthCalledWith(1, 280_000, 300_000)
      expect(onModelContextWindow).toHaveBeenNthCalledWith(2, 185_000, null)
      expect(observeB).toHaveBeenCalledWith('gpt-5.6-sol', 280_000, 300_000)
      expect(observeC).toHaveBeenCalledWith('gpt-5.6-sol', 185_000, null)
    })

    it('waits for image saving before resolving and continuing root failover', async () => {
      const PNG_1X1 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='
      const artifactsRoot = path.join(os.tmpdir(), 'agents-test-electron', 'chat-generated-images')
      const workspace = makeWorkspace()
      const conversation = makeConversation(workspace.id, {})
      persistUser(conversation.id, 'user_failover_image', 'Create and continue with an image', 1)
      const clientA = new FakeCodexClient()
      const clientB = new FakeCodexClient()
      codexManagerBridge.setClient(clientA, null)
      codexManagerBridge.setClient(clientB, 'acc_b')

      const defaultSaveGeneratedImage = saveGeneratedImageMock.getMockImplementation()
      if (!defaultSaveGeneratedImage) throw new Error('missing generated image save implementation')
      let notifySaveStarted!: () => void
      const saveStarted = new Promise<void>((resolve) => {
        notifySaveStarted = resolve
      })
      let releaseSave!: () => void
      const saveGate = new Promise<void>((resolve) => {
        releaseSave = resolve
      })
      saveGeneratedImageMock.mockImplementation(async (args) => {
        notifySaveStarted()
        await saveGate
        return defaultSaveGeneratedImage(args)
      })

      const image = {
        id: 'root_image_failover',
        type: 'imageGeneration',
        status: 'completed',
        revisedPrompt: 'A pragmatic teal robot on a white background',
        result: PNG_1X1,
      }
      clientA.queueStartTurnError(new Error('UsageLimitExceeded: weekly quota exhausted'))
      clientA.startTurnHook = () => {
        clientA.emit({
          method: 'item/started',
          params: { threadId: 'thread_1', turnId: 'turn_a_image_failover', item: image },
        })
        clientA.emit({
          method: 'item/completed',
          params: { threadId: 'thread_1', turnId: 'turn_a_image_failover', item: image },
        })
      }
      clientB.queueTurn({
        turnId: 'turn_b_image_failover',
        notifications: [
          {
            method: 'item/agentMessage/delta',
            params: {
              threadId: 'thread_1',
              turnId: 'turn_b_image_failover',
              itemId: 'answer_b_image_failover',
              delta: 'Continued once on B.',
            },
          },
          completedNotification('thread_1', 'turn_b_image_failover'),
        ],
      })

      const resolveNextTarget = vi.fn(async () => failoverTarget(clientB, FALLBACK, 'acc_b'))
      const args = runArgs(conversation.id, workspace.id, conversation.cwd, clientA)
      args.mode = 'agent'
      args.failoverChain = [PRIMARY, FALLBACK]
      args.resolveNextTarget = resolveNextTarget
      let running: ReturnType<typeof runCodexSubscriptionChat> | undefined
      try {
        running = runCodexSubscriptionChat(args)
        await saveStarted
        await waitImmediate()

        expect(resolveNextTarget).not.toHaveBeenCalled()
        expect(clientB.startThreadCalls).toHaveLength(0)

        releaseSave()
        await expect(running).resolves.toMatchObject({ planSubmitted: false, threadId: 'thread_1' })

        expect(resolveNextTarget).toHaveBeenCalledOnce()
        expect(clientB.startTurnCalls).toHaveLength(1)
        expect(JSON.stringify(clientB.startTurnCalls[0])).toContain(
          'revised prompt: A pragmatic teal robot on a white background'
        )

        const message = assistantMessages(conversation.id)[0]
        const images = message.parts.filter((part) => part.type === 'generated-image')
        expect(images).toHaveLength(1)
        if (images[0].type !== 'generated-image') throw new Error('missing generated image part')
        expect(saveGeneratedImageMock).toHaveBeenCalledOnce()
        expect(readdirSync(path.join(artifactsRoot, conversation.id))).toEqual([`${images[0].artifactId}.png`])
      } finally {
        releaseSave()
        if (running) await running.catch(() => {})
        saveGeneratedImageMock.mockImplementation(defaultSaveGeneratedImage)
        rmSync(path.join(artifactsRoot, conversation.id), { recursive: true, force: true })
      }
    })

    it.each([0, 20_000, 360_000])(
      'keeps an in-flight Codex task during root failover for %i ms without repeating the side effect',
      async (recoveryMs) => {
        const workspace = makeWorkspace()
        const conversation = makeConversation(workspace.id, {})
        persistUser(conversation.id, 'user_failover_child_in_flight', 'Delegate and continue', 1)
        const clientA = new FakeCodexClient()
        const clientB = new FakeCodexClient()
        codexManagerBridge.setClient(clientA, null)
        codexManagerBridge.setClient(clientB, 'acc_b')
        clientA.queueTurn({ turnId: 'turn_root_child_in_flight', notifications: [] })
        clientA.queueTurn({
          turnId: 'turn_child_in_flight',
          notifications: [
            {
              method: 'turn/started',
              params: { threadId: 'thread_2', turn: { id: 'turn_child_in_flight', status: 'inProgress' } },
            },
          ],
        })
        clientB.queueTurn({
          turnId: 'turn_b_after_child_in_flight',
          notifications: [completedNotification('thread_1', 'turn_b_after_child_in_flight')],
        })
        clientA.interruptTurnHook = async (params) => {
          const request = params as { threadId?: string; turnId?: string }
          if (request.threadId === 'thread_2' && request.turnId === 'turn_child_in_flight') {
            clientA.emit(completedNotification('thread_2', 'turn_child_in_flight', 'interrupted'))
          }
        }
        resolveSubagentExecutionProfileMock.mockResolvedValueOnce({
          definition: {
            name: 'explore',
            description: 'Explore',
            prompt: 'Inspect the task.',
            source: 'built-in',
          },
          profile: {
            version: 1,
            agentName: 'explore',
            effective: {
              providerId: PRIMARY,
              modelId: 'gpt-child',
              configuredEffort: 'medium',
              sentEffort: 'medium',
              source: 'conversation-agent',
              candidateIndex: 0,
            },
            attempts: [],
          },
        })

        const args = runArgs(conversation.id, workspace.id, conversation.cwd, clientA)
        args.mode = 'agent'
        args.failoverChain = [PRIMARY, FALLBACK]
        args.resolveNextTarget = vi.fn(async () => failoverTarget(clientB, FALLBACK, 'acc_b'))
        const running = runCodexSubscriptionChat(args)

        await vi.waitFor(() => expect(clientA.startTurnCalls).toHaveLength(1))
        const taskResult = clientA.serverRequest({
          id: 'task_root_failover_in_flight',
          method: 'item/tool/call',
          params: {
            threadId: 'thread_1',
            turnId: 'turn_root_child_in_flight',
            itemId: 'task_root_failover_in_flight',
            callId: 'task_root_failover_in_flight',
            tool: 'task',
            arguments: { agent: 'explore', prompt: 'Run the side effect once.' },
          },
        })
        let taskSettled = false
        void taskResult.then(() => {
          taskSettled = true
        })
        await vi.waitFor(() => expect(clientA.startTurnCalls).toHaveLength(2))

        if (recoveryMs) vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
        clientA.emit(
          completedNotification(
            'thread_1',
            'turn_root_child_in_flight',
            'failed',
            'UsageLimitExceeded: weekly quota exhausted'
          )
        )
        await waitImmediate()

        expect(taskSettled).toBe(false)
        expect(clientA.interruptTurnCalls).not.toContainEqual({
          threadId: 'thread_2',
          turnId: 'turn_child_in_flight',
        })

        if (recoveryMs) {
          try {
            await vi.advanceTimersByTimeAsync(recoveryMs)
            if (recoveryMs === 360_000) {
              // A different conversation can successfully probe A while this root still
              // waits for its child. The old quota must not overwrite that newer success.
              const router = getSubscriptionFailoverRouter()
              const admitted = router.tryAdmit(PRIMARY)
              expect(admitted.ok && admitted.lease).toBeTruthy()
              if (admitted.ok) router.confirmAttemptSuccess(PRIMARY, admitted.lease)
            }
          } finally {
            vi.useRealTimers()
          }
        }

        clientA.emit({
          method: 'item/agentMessage/delta',
          params: {
            threadId: 'thread_2',
            turnId: 'turn_child_in_flight',
            itemId: 'child_result',
            delta: 'Side effect completed once.',
          },
        })
        clientA.emit(completedNotification('thread_2', 'turn_child_in_flight'))

        await expect(taskResult).resolves.toMatchObject({
          success: true,
          contentItems: [{ type: 'inputText', text: 'Side effect completed once.' }],
        })
        await running

        expect(clientA.startThreadCalls).toHaveLength(2)
        expect(clientA.startTurnCalls).toHaveLength(2)
        expect(clientB.startThreadCalls).toHaveLength(1)
        expect(clientB.startTurnCalls).toHaveLength(1)
        expect(assistantMessages(conversation.id)[0].error).toBeUndefined()
        expect(JSON.stringify(clientB.startTurnCalls[0])).toContain('Side effect completed once.')
        if (recoveryMs === 360_000) expect(getSubscriptionFailoverRouter().getHealth(PRIMARY).state).toBe('available')
      }
    )

    it.each([
      { outcome: 'continue', childError: 'UsageLimitExceeded: weekly' },
      { outcome: 'abort', childError: 'UsageLimitExceeded: weekly' },
      { outcome: 'continue', childError: 'Rate limit reached' },
    ])('recovers simultaneous quota: $outcome / $childError', async ({ outcome, childError }) => {
      setAppSetting(
        'chat.subscriptionAccounts',
        JSON.stringify([{ id: 'acc_b', kind: 'codex-subscription', label: 'Account B', createdAt: 1 }])
      )
      setAccountPool({
        kind: 'codex-subscription',
        memberProviderIds: [PRIMARY, FALLBACK],
        activeProviderId: PRIMARY,
        policy: 'prefer-active',
      })
      const workspace = makeWorkspace()
      const conversation = makeConversation(workspace.id, {})
      persistUser(conversation.id, 'user_simultaneous_quota', 'Delegate and continue', 1)
      const clientA = new FakeCodexClient()
      const clientB = new FakeCodexClient()
      codexManagerBridge.setClient(clientB, 'acc_b')
      clientA.queueTurn({ turnId: 'root_a', notifications: [] })
      clientA.queueTurn({ turnId: 'child_a', notifications: [] })
      clientA.requestHook = (method) => {
        if (method === 'account/rateLimits/read') return { rateLimits: { primary: { usedPercent: 100 } } }
      }
      clientB.queueTurn({ turnId: 'child_b', notifications: [] })
      clientB.queueTurn({
        turnId: 'root_b',
        notifications: [completedNotification('thread_2', 'root_b')],
      })
      clientB.interruptTurnHook = (params) => {
        const { threadId, turnId } = params as { threadId: string; turnId: string }
        clientB.emit(completedNotification(threadId, turnId, 'interrupted'))
      }
      resolveSubagentExecutionProfileMock.mockResolvedValueOnce({
        definition: { name: 'explore', description: 'Explore', prompt: 'Inspect.', source: 'built-in' },
        profile: {
          version: 1,
          agentName: 'explore',
          effective: {
            providerId: activeAccountProviderId('codex-subscription'),
            modelId: 'gpt-5.6-mini',
            configuredEffort: 'high',
            sentEffort: 'high',
            source: 'conversation-agent',
            candidateIndex: 0,
          },
          attempts: [],
        },
      })
      const controller = new AbortController()
      const events: ChatStreamEvent[] = []
      const args = runArgs(conversation.id, workspace.id, conversation.cwd, clientA, (event) => events.push(event))
      args.mode = 'agent'
      args.signal = controller.signal
      args.failoverChain = [PRIMARY, FALLBACK]
      args.resolveNextTarget = vi.fn(async () => failoverTarget(clientB, FALLBACK, 'acc_b'))
      args.onFailoverTransition = vi.fn()
      const running = runCodexSubscriptionChat(args)
      await vi.waitFor(() => expect(clientA.startTurnCalls).toHaveLength(1))
      const taskResult = clientA.serverRequest({
        id: 'simultaneous_task',
        method: 'item/tool/call',
        params: {
          threadId: 'thread_1',
          turnId: 'root_a',
          itemId: 'simultaneous_task',
          callId: 'simultaneous_task',
          tool: 'task',
          arguments: { agent: 'explore', prompt: 'Inspect the result once.' },
        },
      })
      await vi.waitFor(() => expect(clientA.startTurnCalls).toHaveLength(2))
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
      try {
        clientA.emit(completedNotification('thread_1', 'root_a', 'failed', 'UsageLimitExceeded: weekly'))
        await waitImmediate()
        expect(getSubscriptionFailoverRouter().getHealth(PRIMARY).state).toBe('exhausted')
        clientA.emit(completedNotification('thread_2', 'child_a', 'failed', childError))
        await vi.waitFor(() => expect(clientB.startTurnCalls).toHaveLength(1))
        await vi.advanceTimersByTimeAsync(20_000)
      } finally {
        vi.useRealTimers()
      }
      expect(events.some((event) => event.kind === 'error')).toBe(false)
      expect(args.resolveNextTarget).not.toHaveBeenCalled()
      if (outcome === 'abort') {
        controller.abort()
        await expect(taskResult).resolves.toMatchObject({ success: false })
      } else {
        clientB.emit({
          method: 'item/agentMessage/delta',
          params: { threadId: 'thread_1', turnId: 'child_b', itemId: 'answer', delta: 'Recovered child result.' },
        })
        clientB.emit(completedNotification('thread_1', 'child_b'))
        await expect(taskResult).resolves.toMatchObject({ success: true })
      }
      await running
      expect(events.some((event) => event.kind === 'error')).toBe(false)
      expect(
        events.filter((event) => event.kind === 'tool-input-start' && event.toolCallId === 'simultaneous_task')
      ).toHaveLength(1)
      expect(events.filter((event) => event.kind === 'message-start')).toHaveLength(1)
      if (outcome === 'abort') {
        expect(events.some((event) => event.kind === 'aborted')).toBe(true)
        expect(args.resolveNextTarget).not.toHaveBeenCalled()
        expect(clientB.startTurnCalls).toHaveLength(1)
      } else {
        expect(clientB.startTurnCalls).toHaveLength(2)
        expect(JSON.stringify(clientB.startTurnCalls[1])).toContain('Recovered child result.')
        expect(args.onFailoverTransition).toHaveBeenCalledWith(
          expect.objectContaining({ scope: 'root', toProviderId: FALLBACK })
        )
        expect(args.onFailoverTransition).toHaveBeenCalledWith(
          expect.objectContaining({ scope: 'subagent', toProviderId: FALLBACK })
        )
        expect(events.some((event) => event.kind === 'finish')).toBe(true)
      }
    })

    it('aborts an in-flight Codex task when the root fails with a non-quota error', async () => {
      const workspace = makeWorkspace()
      const conversation = makeConversation(workspace.id, {})
      persistUser(conversation.id, 'user_non_quota_root_failure', 'Delegate and stop on failure', 1)
      const client = new FakeCodexClient()
      client.queueTurn({ turnId: 'turn_root_non_quota_failure', notifications: [] })
      client.queueTurn({ turnId: 'turn_child_non_quota_failure', notifications: [] })
      client.interruptTurnHook = async (params) => {
        const request = params as { threadId?: string; turnId?: string }
        if (request.threadId === 'thread_2' && request.turnId === 'turn_child_non_quota_failure') {
          client.emit(completedNotification('thread_2', 'turn_child_non_quota_failure', 'interrupted'))
        }
      }
      resolveSubagentExecutionProfileMock.mockResolvedValueOnce({
        definition: {
          name: 'explore',
          description: 'Explore',
          prompt: 'Inspect the task.',
          source: 'built-in',
        },
        profile: {
          version: 1,
          agentName: 'explore',
          effective: {
            providerId: PRIMARY,
            modelId: 'gpt-child',
            configuredEffort: 'medium',
            sentEffort: 'medium',
            source: 'conversation-agent',
            candidateIndex: 0,
          },
          attempts: [],
        },
      })

      const args = runArgs(conversation.id, workspace.id, conversation.cwd, client)
      args.mode = 'agent'
      const running = runCodexSubscriptionChat(args)

      await vi.waitFor(() => expect(client.startTurnCalls).toHaveLength(1))
      const taskResult = client.serverRequest({
        id: 'task_root_non_quota_failure',
        method: 'item/tool/call',
        params: {
          threadId: 'thread_1',
          turnId: 'turn_root_non_quota_failure',
          itemId: 'task_root_non_quota_failure',
          callId: 'task_root_non_quota_failure',
          tool: 'task',
          arguments: { agent: 'explore', prompt: 'Run a task that must be aborted.' },
        },
      })
      let taskSettled = false
      void taskResult.then(() => {
        taskSettled = true
      })
      await vi.waitFor(() => expect(client.startTurnCalls).toHaveLength(2))

      client.emit(
        completedNotification('thread_1', 'turn_root_non_quota_failure', 'failed', 'Model runtime failed unexpectedly')
      )

      await expect(taskResult).resolves.toMatchObject({
        success: false,
        contentItems: [{ type: 'inputText', text: 'Subagent aborted' }],
      })
      expect(taskSettled).toBe(true)
      expect(client.interruptTurnCalls).toContainEqual({
        threadId: 'thread_2',
        turnId: 'turn_child_non_quota_failure',
      })
      await running
    })

    it('confirms root suspect with a healthy snapshot before cancelling an in-flight task', async () => {
      const workspace = makeWorkspace()
      const conversation = makeConversation(workspace.id, {})
      persistUser(conversation.id, 'user_healthy_suspect_root', 'Delegate and stop on transient limit', 1)
      const client = new FakeCodexClient()
      codexManagerBridge.setClient(client, null)
      codexManagerBridge.setRateLimits(
        {
          primary: { usedPercent: 42, resetsAt: 123 },
          secondary: { usedPercent: 10, resetsAt: 456 },
        },
        null
      )
      client.queueTurn({ turnId: 'turn_root_healthy_suspect', notifications: [] })
      client.queueTurn({ turnId: 'turn_child_healthy_suspect', notifications: [] })
      client.interruptTurnHook = async (params) => {
        const request = params as { threadId?: string; turnId?: string }
        if (request.threadId === 'thread_2' && request.turnId === 'turn_child_healthy_suspect') {
          client.emit(completedNotification('thread_2', 'turn_child_healthy_suspect', 'interrupted'))
        }
      }
      resolveSubagentExecutionProfileMock.mockResolvedValueOnce({
        definition: {
          name: 'explore',
          description: 'Explore',
          prompt: 'Inspect the task.',
          source: 'built-in',
        },
        profile: {
          version: 1,
          agentName: 'explore',
          effective: {
            providerId: 'builtin_codex_subscription',
            modelId: 'gpt-child',
            configuredEffort: 'medium',
            sentEffort: 'medium',
            source: 'conversation-agent',
            candidateIndex: 0,
          },
          attempts: [],
        },
      })

      const args = runArgs(conversation.id, workspace.id, conversation.cwd, client)
      args.mode = 'agent'
      const running = runCodexSubscriptionChat(args)

      await vi.waitFor(() => expect(client.startTurnCalls).toHaveLength(1))
      const taskResult = client.serverRequest({
        id: 'task_healthy_suspect_root',
        method: 'item/tool/call',
        params: {
          threadId: 'thread_1',
          turnId: 'turn_root_healthy_suspect',
          itemId: 'task_healthy_suspect_root',
          callId: 'task_healthy_suspect_root',
          tool: 'task',
          arguments: { agent: 'explore', prompt: 'Run a task that must be aborted.' },
        },
      })
      let taskSettled = false
      void taskResult.then(() => {
        taskSettled = true
      })
      await vi.waitFor(() => expect(client.startTurnCalls).toHaveLength(2))

      client.emit(
        completedNotification('thread_1', 'turn_root_healthy_suspect', 'failed', '429 rate limit from upstream')
      )

      await expect(taskResult).resolves.toMatchObject({
        success: false,
        contentItems: [{ type: 'inputText', text: 'Subagent aborted' }],
      })
      expect(taskSettled).toBe(true)
      expect(client.interruptTurnCalls).toContainEqual({
        threadId: 'thread_2',
        turnId: 'turn_child_healthy_suspect',
      })
      await running
    })

    it('resume quota emits the physical transition from A to B', async () => {
      const workspace = makeWorkspace()
      const conversation = makeConversation(workspace.id, {})
      persistUser(conversation.id, 'user_resume_failover_1', 'First turn', 1)
      const clientA = new FakeCodexClient()
      const clientB = new FakeCodexClient()
      codexManagerBridge.setClient(clientA, null)
      codexManagerBridge.setClient(clientB, 'acc_b')
      clientA.queueTurn({
        turnId: 'turn_resume_failover_1',
        notifications: [completedNotification('thread_1', 'turn_resume_failover_1')],
      })

      await runCodexSubscriptionChat(runArgs(conversation.id, workspace.id, conversation.cwd, clientA))

      persistUser(conversation.id, 'user_resume_failover_2', 'Second turn', 3)
      clientA.resumeError = new Error('UsageLimitExceeded: weekly quota exhausted')
      clientB.queueTurn({
        turnId: 'turn_resume_failover_2',
        notifications: [completedNotification('thread_1', 'turn_resume_failover_2')],
      })

      const onFailoverTransition = vi.fn()
      const onEffectiveTargetChanged = vi.fn()
      const args = runArgs(conversation.id, workspace.id, conversation.cwd, clientA)
      args.requestedContextWindow = 1_000_000
      args.failoverChain = [PRIMARY, FALLBACK]
      args.resolveNextTarget = vi.fn(async () => failoverTarget(clientB, FALLBACK, 'acc_b', undefined, 300_000))
      args.onFailoverTransition = onFailoverTransition
      args.onEffectiveTargetChanged = onEffectiveTargetChanged

      await runCodexSubscriptionChat(args)

      expect(onFailoverTransition).toHaveBeenCalledWith(
        expect.objectContaining({ scope: 'root', fromProviderId: PRIMARY, toProviderId: FALLBACK })
      )
      expect(onEffectiveTargetChanged).toHaveBeenCalledWith({
        providerId: FALLBACK,
        accountId: 'acc_b',
        requestedContextWindow: 300_000,
      })
      expect((clientA.resumeThreadCalls[0] as { config: Record<string, unknown> }).config.model_context_window).toBe(
        1_000_000
      )
      expect((clientB.startThreadCalls[0] as { config: Record<string, unknown> }).config.model_context_window).toBe(
        300_000
      )
    })

    it('initial thread/start quota emits the physical transition from A to B', async () => {
      const workspace = makeWorkspace()
      const conversation = makeConversation(workspace.id, {})
      persistUser(conversation.id, 'user_initial_failover', 'Hello', 1)
      const clientA = new FakeCodexClient()
      const clientB = new FakeCodexClient()
      codexManagerBridge.setClient(clientA, null)
      codexManagerBridge.setClient(clientB, 'acc_b')
      clientA.startThreadError = new Error('UsageLimitExceeded: weekly quota exhausted')
      clientB.queueTurn({
        turnId: 'turn_initial_failover',
        notifications: [completedNotification('thread_1', 'turn_initial_failover')],
      })

      const onFailoverTransition = vi.fn()
      const onEffectiveTargetChanged = vi.fn()
      const args = runArgs(conversation.id, workspace.id, conversation.cwd, clientA)
      args.failoverChain = [PRIMARY, FALLBACK]
      args.resolveNextTarget = vi.fn(async () => failoverTarget(clientB, FALLBACK, 'acc_b'))
      args.onFailoverTransition = onFailoverTransition
      args.onEffectiveTargetChanged = onEffectiveTargetChanged

      await runCodexSubscriptionChat(args)

      expect(onFailoverTransition).toHaveBeenCalledWith(
        expect.objectContaining({ scope: 'root', fromProviderId: PRIMARY, toProviderId: FALLBACK })
      )
      expect(onEffectiveTargetChanged).toHaveBeenCalledWith({ providerId: FALLBACK, accountId: 'acc_b' })
    })

    it('retires a late thread/start response from account A through manager A after failover to B', async () => {
      const workspace = makeWorkspace()
      const conversation = makeConversation(workspace.id, {})
      persistUser(conversation.id, 'user_failover_late_start', 'Hello', 1)
      const clientA = new FakeCodexClient()
      const clientB = new FakeCodexClient()
      codexManagerBridge.setClient(clientA, null)
      codexManagerBridge.setClient(clientB, 'acc_b')
      const lateA = clientA.queueLateThreadStart('thread_late_a')
      clientB.queueTurn({
        turnId: 'turn_b_late_start',
        notifications: [completedNotification('thread_1', 'turn_b_late_start')],
      })

      const args = runArgs(conversation.id, workspace.id, conversation.cwd, clientA)
      args.failoverChain = [PRIMARY, FALLBACK]
      args.resolveNextTarget = vi.fn(async () => failoverTarget(clientB, FALLBACK, 'acc_b'))

      const running = runCodexSubscriptionChat(args)
      await vi.waitFor(() => expect(clientB.startThreadCalls).toHaveLength(1))
      lateA.release()
      await running
      await vi.waitFor(() => expect(clientA.deleteThreadCalls).toContainEqual({ threadId: 'thread_late_a' }))

      expect(clientB.deleteThreadCalls).not.toContainEqual({ threadId: 'thread_late_a' })
    })

    it('retains ownership of a late fresh compaction start on account A after failover to B', async () => {
      const workspace = makeWorkspace()
      const conversation = makeConversation(workspace.id, {})
      persistUser(conversation.id, 'user_failover_late_compact', 'Continue the task', 1)
      const clientA = new FakeCodexClient()
      const clientB = new FakeCodexClient()
      codexManagerBridge.setClient(clientA, null)
      codexManagerBridge.setClient(clientB, 'acc_b')
      clientA.queueTurn({
        turnId: 'turn_compact_late_start',
        notifications: [
          usageNotification(
            'thread_1',
            'turn_compact_late_start',
            { total: breakdown(950, 0, 1), last: breakdown(950, 0, 1) },
            1_000
          ),
          completedNotification('thread_1', 'turn_compact_late_start', 'interrupted'),
        ],
      })
      let lateA!: LateThreadStartRequest
      clientA.startThreadHook = () => {
        if (!lateA) lateA = clientA.queueLateThreadStart('thread_late_compaction_a')
      }
      clientB.queueTurn({
        turnId: 'turn_b_after_compaction',
        notifications: [completedNotification('thread_1', 'turn_b_after_compaction')],
      })

      const args = runArgs(conversation.id, workspace.id, conversation.cwd, clientA)
      args.contextWindow = 1_000
      args.compactHistory = vi.fn(async () => ({ summary: 'Portable summary' }))
      args.failoverChain = [PRIMARY, FALLBACK]
      args.resolveNextTarget = vi.fn(async () => failoverTarget(clientB, FALLBACK, 'acc_b'))

      const running = runCodexSubscriptionChat(args)
      await vi.waitFor(() => expect(clientB.startThreadCalls).toHaveLength(1))
      lateA.release()
      await running
      await vi.waitFor(() => expect(clientA.deleteThreadCalls).toContainEqual({ threadId: 'thread_late_compaction_a' }))

      expect(clientB.deleteThreadCalls).not.toContainEqual({ threadId: 'thread_late_compaction_a' })
    })

    it('quota after text + completed tool continues same bubble without second message-start', async () => {
      const workspace = makeWorkspace()
      const conversation = makeConversation(workspace.id, {})
      persistUser(conversation.id, 'user_failover_mid', 'Do work', 1)
      const clientA = new FakeCodexClient()
      const clientB = new FakeCodexClient()
      codexManagerBridge.setClient(clientA, null)
      codexManagerBridge.setClient(clientB, 'acc_b')

      clientA.queueTurn({
        turnId: 'turn_a1',
        notifications: [
          {
            method: 'item/agentMessage/delta',
            params: { threadId: 'thread_1', turnId: 'turn_a1', itemId: 'partial_a', delta: 'Partial A.' },
          },
          {
            method: 'item/started',
            params: {
              threadId: 'thread_1',
              turnId: 'turn_a1',
              item: {
                id: 'tool_done',
                type: 'commandExecution',
                command: 'pwd',
                status: 'inProgress',
              },
            },
          },
          {
            method: 'item/completed',
            params: {
              threadId: 'thread_1',
              turnId: 'turn_a1',
              item: {
                id: 'tool_done',
                type: 'commandExecution',
                command: 'pwd',
                status: 'completed',
                aggregatedOutput: 'file contents',
                exitCode: 0,
              },
            },
          },
          usageNotification('thread_1', 'turn_a1', {
            total: breakdown(100, 10, 20),
            last: breakdown(100, 10, 20),
          }),
          completedNotification('thread_1', 'turn_a1', 'failed', 'UsageLimitExceeded: weekly'),
        ],
      })
      clientB.queueTurn({
        turnId: 'turn_b1',
        notifications: [
          {
            method: 'item/agentMessage/delta',
            params: {
              threadId: 'thread_1',
              turnId: 'turn_b1',
              itemId: 'continue_b',
              delta: ' Continued on B.',
            },
          },
          usageNotification('thread_1', 'turn_b1', {
            total: breakdown(30, 5, 6),
            last: breakdown(30, 5, 6),
          }),
          completedNotification('thread_1', 'turn_b1'),
        ],
      })

      const emitted: ChatStreamEvent[] = []
      const args = runArgs(conversation.id, workspace.id, conversation.cwd, clientA, (e) => emitted.push(e))
      args.failoverChain = [PRIMARY, FALLBACK]
      args.resolveNextTarget = vi.fn(async () => failoverTarget(clientB, FALLBACK, 'acc_b'))

      await runCodexSubscriptionChat(args)

      expect(emitted.filter((e) => e.kind === 'message-start')).toHaveLength(1)
      expect(emitted.filter((e) => e.kind === 'finish')).toHaveLength(1)
      expect(emitted.some((e) => e.kind === 'compaction')).toBe(false)
      const assistant = assistantMessages(conversation.id)[0]
      expect(assistant.parts.some((p) => p.type === 'text' && p.text.includes('Partial A.'))).toBe(true)
      expect(assistant.parts.some((p) => p.type === 'text' && p.text.includes('Continued on B.'))).toBe(true)
      expect(assistant.parts.some((p) => p.type === 'tool' && p.toolCallId === 'tool_done')).toBe(true)
    })

    it('all accounts exhausted emits one codex-accounts-exhausted error', async () => {
      const workspace = makeWorkspace()
      const conversation = makeConversation(workspace.id, {})
      persistUser(conversation.id, 'user_failover_exhausted', 'Hello', 1)
      const clientA = new FakeCodexClient()
      codexManagerBridge.setClient(clientA, null)
      clientA.queueStartTurnError(new Error('UsageLimitExceeded: weekly quota exhausted'))

      const emitted: ChatStreamEvent[] = []
      const resolveNextTarget = vi.fn(async () => null)
      const args = runArgs(conversation.id, workspace.id, conversation.cwd, clientA, (e) => emitted.push(e))
      args.failoverChain = [PRIMARY, FALLBACK]
      args.resolveNextTarget = resolveNextTarget

      await runCodexSubscriptionChat(args)

      expect(resolveNextTarget).toHaveBeenCalledOnce()
      const errors = emitted.filter((e) => e.kind === 'error')
      expect(errors).toHaveLength(1)
      expect(errors[0]).toMatchObject({ code: 'codex-accounts-exhausted' })
      expect(assistantMessages(conversation.id)[0].errorCode).toBe('codex-accounts-exhausted')
    })

    it('quota plus disconnected fallback emits a non-quota resolution error', async () => {
      const workspace = makeWorkspace()
      const conversation = makeConversation(workspace.id, {})
      persistUser(conversation.id, 'user_failover_mixed_unavailable', 'Hello', 1)
      const clientA = new FakeCodexClient()
      codexManagerBridge.setClient(clientA, null)
      clientA.queueStartTurnError(new Error('UsageLimitExceeded: weekly quota exhausted'))

      const emitted: ChatStreamEvent[] = []
      const resolveNextTarget = vi.fn(async () => ({
        reason: 'unavailable' as const,
        message: 'No eligible Codex subscription account is currently available.',
      }))
      const args = runArgs(conversation.id, workspace.id, conversation.cwd, clientA, (e) => emitted.push(e))
      args.failoverChain = [PRIMARY, FALLBACK]
      args.resolveNextTarget = resolveNextTarget

      await runCodexSubscriptionChat(args)

      expect(resolveNextTarget).toHaveBeenCalledOnce()
      const errors = emitted.filter((e) => e.kind === 'error')
      expect(errors).toHaveLength(1)
      expect(errors[0]).toMatchObject({
        message: 'No eligible Codex subscription account is currently available.',
      })
      expect(errors[0]).not.toHaveProperty('code')
      expect(assistantMessages(conversation.id)[0].errorCode).toBeUndefined()
    })

    it('generic 429 / network does not rotate', async () => {
      const workspace = makeWorkspace()
      const conversation = makeConversation(workspace.id, {})
      persistUser(conversation.id, 'user_failover_429', 'Hello', 1)
      const clientA = new FakeCodexClient()
      codexManagerBridge.setClient(clientA, null)
      clientA.queueStartTurnError(new CodexAppServerRpcError('Too Many Requests', 429, 'turn/start', 1))

      const emitted: ChatStreamEvent[] = []
      const resolveNextTarget = vi.fn(async () => failoverTarget(clientA, FALLBACK, 'acc_b'))
      const args = runArgs(conversation.id, workspace.id, conversation.cwd, clientA, (e) => emitted.push(e))
      args.failoverChain = [PRIMARY, FALLBACK]
      args.resolveNextTarget = resolveNextTarget

      await runCodexSubscriptionChat(args)

      expect(resolveNextTarget).not.toHaveBeenCalled()
      expect(emitted.some((e) => e.kind === 'error')).toBe(true)
      expect(emitted.some((e) => e.kind === 'error' && e.code === 'codex-accounts-exhausted')).toBe(false)
    })

    it('half-open failed turn settles as other and permits a future probe', async () => {
      const workspace = makeWorkspace()
      const conversation = makeConversation(workspace.id, {})
      persistUser(conversation.id, 'user_half_open_failed', 'Hello', 1)
      const client = new FakeCodexClient()
      client.queueTurn({
        turnId: 'turn_half_open_failed',
        notifications: [completedNotification('thread_1', 'turn_half_open_failed', 'failed', 'socket hang up')],
      })
      const args = runArgs(conversation.id, workspace.id, conversation.cwd, client)
      args.failoverChain = [PRIMARY]
      args.availabilityLease = halfOpenLease()

      await runCodexSubscriptionChat(args)

      expectFutureProbe()
    })

    it('half-open interrupted turn settles as other', async () => {
      const workspace = makeWorkspace()
      const conversation = makeConversation(workspace.id, {})
      persistUser(conversation.id, 'user_half_open_interrupted', 'Hello', 1)
      const client = new FakeCodexClient()
      client.queueTurn({
        turnId: 'turn_half_open_interrupted',
        notifications: [completedNotification('thread_1', 'turn_half_open_interrupted', 'interrupted')],
      })
      const args = runArgs(conversation.id, workspace.id, conversation.cwd, client)
      args.failoverChain = [PRIMARY]
      args.availabilityLease = halfOpenLease()

      await runCodexSubscriptionChat(args)

      expectFutureProbe()
    })

    it('half-open aborted turn settles as other', async () => {
      const workspace = makeWorkspace()
      const conversation = makeConversation(workspace.id, {})
      persistUser(conversation.id, 'user_half_open_aborted', 'Hello', 1)
      const client = new FakeCodexClient()
      client.queueTurn({ turnId: 'turn_half_open_aborted', notifications: [] })
      const controller = new AbortController()
      const args = runArgs(conversation.id, workspace.id, conversation.cwd, client)
      args.failoverChain = [PRIMARY]
      args.availabilityLease = halfOpenLease()
      args.signal = controller.signal

      const running = runCodexSubscriptionChat(args)
      await vi.waitFor(() => expect(client.startTurnCalls).toHaveLength(1))
      controller.abort()
      client.emit(completedNotification('thread_1', 'turn_half_open_aborted', 'interrupted'))
      await running

      expectFutureProbe()
    })

    it('stop during switch does not start B', async () => {
      const workspace = makeWorkspace()
      const conversation = makeConversation(workspace.id, {})
      persistUser(conversation.id, 'user_failover_stop', 'Hello', 1)
      const clientA = new FakeCodexClient()
      const clientB = new FakeCodexClient()
      codexManagerBridge.setClient(clientA, null)
      codexManagerBridge.setClient(clientB, 'acc_b')
      clientA.queueStartTurnError(new Error('UsageLimitExceeded: weekly quota exhausted'))

      const controller = new AbortController()
      const emitted: ChatStreamEvent[] = []
      const args = runArgs(conversation.id, workspace.id, conversation.cwd, clientA, (e) => emitted.push(e))
      args.signal = controller.signal
      args.failoverChain = [PRIMARY, FALLBACK]
      args.resolveNextTarget = vi.fn(async () => {
        controller.abort()
        return failoverTarget(clientB, FALLBACK, 'acc_b')
      })

      await runCodexSubscriptionChat(args)

      expect(clientB.startThreadCalls).toHaveLength(0)
      expect(clientB.startTurnCalls).toHaveLength(0)
    })

    it('usage accumulates across failover attempts', async () => {
      const workspace = makeWorkspace()
      const conversation = makeConversation(workspace.id, {})
      persistUser(conversation.id, 'user_failover_usage', 'Hello', 1)
      const clientA = new FakeCodexClient()
      const clientB = new FakeCodexClient()
      codexManagerBridge.setClient(clientA, null)
      codexManagerBridge.setClient(clientB, 'acc_b')

      clientA.queueTurn({
        turnId: 'turn_a1',
        notifications: [
          {
            method: 'item/agentMessage/delta',
            params: { threadId: 'thread_1', turnId: 'turn_a1', itemId: 'partial_a', delta: 'A partial.' },
          },
          usageNotification('thread_1', 'turn_a1', {
            total: breakdown(80, 10, 15),
            last: breakdown(80, 10, 15),
          }),
          completedNotification('thread_1', 'turn_a1', 'failed', 'UsageLimitExceeded: weekly'),
        ],
      })
      clientB.queueTurn({
        turnId: 'turn_b1',
        notifications: [
          {
            method: 'item/agentMessage/delta',
            params: { threadId: 'thread_1', turnId: 'turn_b1', itemId: 'final_b', delta: ' Done.' },
          },
          usageNotification('thread_1', 'turn_b1', {
            total: breakdown(40, 5, 7),
            last: breakdown(40, 5, 7),
          }),
          completedNotification('thread_1', 'turn_b1'),
        ],
      })

      const emitted: ChatStreamEvent[] = []
      const args = runArgs(conversation.id, workspace.id, conversation.cwd, clientA, (e) => emitted.push(e))
      args.failoverChain = [PRIMARY, FALLBACK]
      args.resolveNextTarget = vi.fn(async () => failoverTarget(clientB, FALLBACK, 'acc_b'))

      await runCodexSubscriptionChat(args)

      const finish = emitted.find((e) => e.kind === 'finish')
      expect(finish).toMatchObject({
        usage: expect.objectContaining({
          // A: input 70 (80-10), output 15; B: input 35 (40-5), output 7
          input: 105,
          output: 22,
          cachedInput: 15,
        }),
      })
    })

    it('reduces the portable ceiling before continuation when the fallback has a smaller window', async () => {
      const workspace = makeWorkspace()
      const conversation = makeConversation(workspace.id, {})
      persistUser(conversation.id, 'user_failover_smaller_window', 'Continue the task', 1)
      const clientA = new FakeCodexClient()
      const clientB = new FakeCodexClient()
      codexManagerBridge.setClient(clientA, null)
      codexManagerBridge.setClient(clientB, 'acc_b')

      clientA.queueTurn({
        turnId: 'turn_a_smaller_window',
        notifications: [
          usageNotification(
            'thread_1',
            'turn_a_smaller_window',
            { total: breakdown(20, 0, 10), last: breakdown(20, 0, 10) },
            2_000
          ),
          completedNotification('thread_1', 'turn_a_smaller_window', 'failed', 'UsageLimitExceeded: weekly'),
        ],
      })
      clientB.queueTurn({
        turnId: 'turn_b_smaller_window',
        notifications: [
          // No runtime window is reported here: the continuation must use the physical target metadata.
          usageNotification(
            'thread_1',
            'turn_b_smaller_window',
            { total: breakdown(95_000, 0, 0), last: breakdown(95_000, 0, 0) },
            0
          ),
          completedNotification('thread_1', 'turn_b_smaller_window', 'interrupted'),
        ],
      })
      clientB.queueTurn({
        turnId: 'turn_b_after_smaller_window_compact',
        notifications: [completedNotification('thread_2', 'turn_b_after_smaller_window_compact')],
      })

      const compactHistory = vi.fn(async () => ({ summary: 'Portable continuation summary' }))
      const onEffectiveTargetChanged = vi.fn()
      const args = runArgs(conversation.id, workspace.id, conversation.cwd, clientA)
      args.contextWindow = 200_000
      args.compactHistory = compactHistory
      args.failoverChain = [PRIMARY, FALLBACK]
      args.resolveNextTarget = vi.fn(async () => failoverTarget(clientB, FALLBACK, 'acc_b', 100_000))
      args.onEffectiveTargetChanged = onEffectiveTargetChanged

      await runCodexSubscriptionChat(args)

      expect(onEffectiveTargetChanged).toHaveBeenCalledWith({
        providerId: FALLBACK,
        accountId: 'acc_b',
        contextWindow: 100_000,
      })
      expect(compactHistory).toHaveBeenCalledOnce()
      expect(clientB.startTurnCalls).toHaveLength(2)
    })

    it('compacts before thread/start when replay exceeds 90% without physical overflow', async () => {
      const workspace = makeWorkspace()
      const conversation = makeConversation(workspace.id, {})
      persistUser(conversation.id, 'user_failover_boundary_prior', 'prior state '.repeat(42_000), 1)
      persistUser(conversation.id, 'user_failover_boundary_current', 'Continue the task', 2)
      const clientA = new FakeCodexClient()
      const clientB = new FakeCodexClient()
      codexManagerBridge.setClient(clientA, null)
      codexManagerBridge.setClient(clientB, 'acc_b')

      clientA.queueTurn({
        turnId: 'turn_a_boundary_replay',
        notifications: [
          {
            method: 'item/agentMessage/delta',
            params: {
              threadId: 'thread_1',
              turnId: 'turn_a_boundary_replay',
              itemId: 'partial_boundary',
              delta: 'Partial.',
            },
          },
          completedNotification('thread_1', 'turn_a_boundary_replay', 'failed', 'UsageLimitExceeded: weekly'),
        ],
      })
      clientB.queueTurn({
        turnId: 'turn_b_boundary_replay',
        notifications: [completedNotification('thread_1', 'turn_b_boundary_replay')],
      })

      const compactHistory = vi.fn(async () => ({ summary: 'Summary of the state at the limit.' }))
      clientB.startThreadHook = () => expect(compactHistory).toHaveBeenCalledOnce()
      const args = runArgs(conversation.id, workspace.id, conversation.cwd, clientA)
      args.contextWindow = 1_000_000
      args.compactHistory = compactHistory
      args.failoverChain = [PRIMARY, FALLBACK]
      args.resolveNextTarget = vi.fn(async () => failoverTarget(clientB, FALLBACK, 'acc_b', 200_000))

      await runCodexSubscriptionChat(args)

      expect(compactHistory).toHaveBeenCalledOnce()
      expect(clientB.startThreadCalls).toHaveLength(1)
      expect(clientB.startTurnCalls).toHaveLength(1)
    })

    it('compacts a long transcript before continuation on a smaller fallback', async () => {
      const workspace = makeWorkspace()
      const conversation = makeConversation(workspace.id, {})
      const priorTranscript = 'prior state '.repeat(36_000)
      persistUser(conversation.id, 'user_failover_long_prior', priorTranscript, 1)
      persistUser(conversation.id, 'user_failover_long_current', 'Continue the task', 2)
      const clientA = new FakeCodexClient()
      const clientB = new FakeCodexClient()
      codexManagerBridge.setClient(clientA, null)
      codexManagerBridge.setClient(clientB, 'acc_b')

      clientA.queueTurn({
        turnId: 'turn_a_long_replay',
        notifications: [
          {
            method: 'item/agentMessage/delta',
            params: { threadId: 'thread_1', turnId: 'turn_a_long_replay', itemId: 'partial_long', delta: 'Partial.' },
          },
          completedNotification('thread_1', 'turn_a_long_replay', 'failed', 'UsageLimitExceeded: weekly'),
        ],
      })
      clientB.queueTurn({
        turnId: 'turn_b_long_replay',
        notifications: [completedNotification('thread_1', 'turn_b_long_replay')],
      })

      const compactHistory = vi.fn(async () => ({ summary: 'Summary of the previous state.' }))
      clientB.startThreadHook = () => expect(compactHistory).toHaveBeenCalledOnce()
      const args = runArgs(conversation.id, workspace.id, conversation.cwd, clientA)
      args.contextWindow = 1_000_000
      args.compactHistory = compactHistory
      args.failoverChain = [PRIMARY, FALLBACK]
      args.resolveNextTarget = vi.fn(async () => failoverTarget(clientB, FALLBACK, 'acc_b', 100_000))

      await runCodexSubscriptionChat(args)

      expect(compactHistory).toHaveBeenCalledOnce()
      expect(clientB.startTurnCalls).toHaveLength(1)
      const replayInput = (clientB.startTurnCalls[0] as { input: Array<{ text?: string }> }).input
      expect(replayInput[0]?.text).toContain('Summary of the previous state.')
      expect(replayInput[0]?.text).not.toContain(priorTranscript)
    })

    it('activates a prepared replay boundary without losing same-message or later suffix', async () => {
      const workspace = makeWorkspace()
      const conversation = makeConversation(workspace.id, {})
      persistUser(conversation.id, 'user_prepared_prior', 'Earlier request', 1)
      const coveredText = 'covered state '.repeat(36_000)
      const priorAssistant: ChatMessage = {
        id: 'assistant_prepared_prior',
        conversationId: conversation.id,
        role: 'assistant',
        createdAt: 2,
        parts: [{ type: 'text', id: 'prepared-covered', text: coveredText }],
      }
      upsertChatMessage(priorAssistant)
      persistUser(conversation.id, 'user_prepared_current', 'LATER_USER_MESSAGE', 3)

      const clientA = new FakeCodexClient()
      const clientB = new FakeCodexClient()
      codexManagerBridge.setClient(clientA, null)
      codexManagerBridge.setClient(clientB, 'acc_b')
      clientA.queueTurn({
        turnId: 'turn_prepared_primary',
        notifications: [
          {
            method: 'item/completed',
            params: {
              threadId: 'thread_1',
              turnId: 'turn_prepared_primary',
              item: { id: 'prepared-current-closed', type: 'agentMessage', text: 'CURRENT_COVERED_PREFIX' },
            },
          },
          {
            method: 'item/agentMessage/delta',
            params: {
              threadId: 'thread_1',
              turnId: 'turn_prepared_primary',
              itemId: 'prepared-partial',
              delta: 'CURRENT_ASSISTANT_SUFFIX',
            },
          },
          completedNotification('thread_1', 'turn_prepared_primary', 'failed', 'UsageLimitExceeded: weekly'),
        ],
      })
      clientB.queueTurn({
        turnId: 'turn_prepared_fallback',
        notifications: [completedNotification('thread_1', 'turn_prepared_fallback')],
      })

      const compactHistory = vi.fn(async () => {
        const durableCurrent = assistantMessages(conversation.id).find((message) => message.id !== priorAssistant.id)
        if (!durableCurrent) throw new Error('current assistant was not durable before prepared compaction')
        upsertChatMessage({
          ...durableCurrent,
          parts: [
            durableCurrent.parts[0],
            {
              type: 'compaction',
              id: 'prepared-marker',
              text: 'PREPARED_SUMMARY',
              strategy: 'summary',
            },
            ...durableCurrent.parts.slice(1),
          ],
        })
        persistUser(conversation.id, 'user_prepared_steering', 'LATER_STEERING_MESSAGE', 4)
        return {
          summary: 'PREPARED_SUMMARY',
          prepared: {
            messageId: durableCurrent.id,
            afterPartId: 'prepared-current-closed',
            partId: 'prepared-marker',
          },
        }
      })
      const emitted: ChatStreamEvent[] = []
      const run = runArgs(conversation.id, workspace.id, conversation.cwd, clientA, (event) => emitted.push(event))
      run.contextWindow = 1_000_000
      run.compactHistory = compactHistory
      run.failoverChain = [PRIMARY, FALLBACK]
      run.resolveNextTarget = vi.fn(async () => failoverTarget(clientB, FALLBACK, 'acc_b', 100_000))

      await runCodexSubscriptionChat(run)

      const replayInput = (clientB.startTurnCalls[0] as { input: Array<{ text?: string }> }).input[0]?.text ?? ''
      expect(replayInput).toContain('PREPARED_SUMMARY')
      expect(replayInput).toContain('CURRENT_ASSISTANT_SUFFIX')
      expect(replayInput).toContain('LATER_STEERING_MESSAGE')
      expect(replayInput).not.toContain(coveredText)
      expect(replayInput).not.toContain('CURRENT_COVERED_PREFIX')
      expect(replayInput.indexOf('PREPARED_SUMMARY')).toBeLessThan(replayInput.indexOf('CURRENT_ASSISTANT_SUFFIX'))
      expect(replayInput.indexOf('CURRENT_ASSISTANT_SUFFIX')).toBeLessThan(
        replayInput.indexOf('LATER_STEERING_MESSAGE')
      )
      expect(emitted.find((event) => event.kind === 'compaction')).toMatchObject({
        partId: 'prepared-marker',
        afterPartId: 'prepared-current-closed',
      })

      const messages = listChatMessages(conversation.id)
      const markers = messages.flatMap((message) =>
        message.parts.filter((part) => part.type === 'compaction' && part.strategy === 'summary')
      )
      expect(markers).toHaveLength(1)
      const preparedMessage = messages.find((message) =>
        message.parts.some((part) => part.type === 'compaction' && part.id === 'prepared-marker')
      )
      expect(preparedMessage?.parts.map((part) => part.id)).toEqual([
        'prepared-current-closed',
        'prepared-marker',
        'prepared-partial',
      ])
      expect(preparedMessage?.parts.at(-1)).toMatchObject({ text: 'CURRENT_ASSISTANT_SUFFIX' })
    })

    it('compacts the original seed without output before starting the smaller fallback', async () => {
      const workspace = makeWorkspace()
      const conversation = makeConversation(workspace.id, {})
      const priorTranscript = 'original context '.repeat(36_000)
      persistUser(conversation.id, 'user_failover_original_prior', priorTranscript, 1)
      persistUser(conversation.id, 'user_failover_original_current', 'Continue from the original request', 2)
      const clientA = new FakeCodexClient()
      const clientB = new FakeCodexClient()
      codexManagerBridge.setClient(clientA, null)
      codexManagerBridge.setClient(clientB, 'acc_b')

      clientA.queueTurn({
        turnId: 'turn_a_original_replay',
        notifications: [
          completedNotification('thread_1', 'turn_a_original_replay', 'failed', 'UsageLimitExceeded: weekly'),
        ],
      })
      clientB.queueTurn({
        turnId: 'turn_b_original_replay',
        notifications: [completedNotification('thread_1', 'turn_b_original_replay')],
      })

      const compactHistory = vi.fn(async () => ({ summary: 'Summary for the original seed.' }))
      const args = runArgs(conversation.id, workspace.id, conversation.cwd, clientA)
      args.contextWindow = 1_000_000
      args.compactHistory = compactHistory
      args.failoverChain = [PRIMARY, FALLBACK]
      args.resolveNextTarget = vi.fn(async () => failoverTarget(clientB, FALLBACK, 'acc_b', 100_000))

      await runCodexSubscriptionChat(args)

      expect(compactHistory).toHaveBeenCalledOnce()
      expect(clientB.startTurnCalls).toHaveLength(1)
      const replayInput = (clientB.startTurnCalls[0] as { input: Array<{ text?: string }> }).input
      expect(replayInput[0]?.text).toContain('Summary for the original seed.')
      expect(replayInput[0]?.text).toContain('Continue from the original request')
      expect(replayInput[0]?.text).not.toContain(priorTranscript)
    })
  })

  describe('task/subagent account failover', () => {
    const PRIMARY = 'builtin_codex_subscription'
    const FALLBACK = 'builtin_codex_subscription@acc_b'

    function enableChain(): void {
      setAppSetting(
        'chat.subscriptionAccounts',
        JSON.stringify([{ id: 'acc_b', kind: 'codex-subscription', label: 'Account B', createdAt: 1 }])
      )
      setAccountPool({
        kind: 'codex-subscription',
        memberProviderIds: [PRIMARY, FALLBACK],
        activeProviderId: PRIMARY,
        policy: 'prefer-active',
      })
    }

    function exploreProfile(modelId = 'gpt-5.6-mini') {
      return {
        version: 1 as const,
        agentName: 'explore',
        category: 'exploration',
        effective: {
          // A child of a turn on the pool runs on the pool, so it fails over like the root.
          providerId: activeAccountProviderId('codex-subscription'),
          modelId,
          configuredEffort: 'high',
          sentEffort: 'high',
          source: 'conversation-agent' as const,
          ruleKey: 'explore',
          candidateIndex: 0,
        },
        attempts: [],
      }
    }

    function mockExploreProfile(modelId = 'gpt-5.6-mini'): ReturnType<typeof exploreProfile> {
      const profile = exploreProfile(modelId)
      resolveSubagentExecutionProfileMock.mockResolvedValue({
        definition: {
          name: 'explore',
          category: 'exploration',
          description: 'Explore',
          prompt: 'Inspect the requested code read-only.',
          source: 'built-in',
        },
        profile,
      })
      return profile
    }

    async function runManagedTask(args: {
      clientA: FakeCodexClient
      clientB?: FakeCodexClient
      conversationId: string
      workspaceId: string
      cwd: string
      events?: ChatStreamEvent[]
      signal?: AbortSignal
      acquirePhysicalProvider?: (providerId: string) => void
      releasePhysicalProvider?: (providerId: string) => void
      onFailoverTransition?: RunCodexSubscriptionChatArgs['onFailoverTransition']
    }) {
      const events = args.events ?? []
      const run = runArgs(args.conversationId, args.workspaceId, args.cwd, args.clientA, (e) => events.push(e))
      run.mode = 'agent'
      run.permMode = 'auto'
      if (args.signal) run.signal = args.signal
      if (args.acquirePhysicalProvider) run.acquirePhysicalProvider = args.acquirePhysicalProvider
      if (args.releasePhysicalProvider) run.releasePhysicalProvider = args.releasePhysicalProvider
      if (args.onFailoverTransition) run.onFailoverTransition = args.onFailoverTransition
      const running = runCodexSubscriptionChat(run)
      await vi.waitFor(() => expect(args.clientA.startTurnCalls).toHaveLength(1))
      const taskResult = args.clientA.serverRequest({
        id: 'task_failover',
        method: 'item/tool/call',
        params: {
          threadId: 'thread_1',
          turnId: args.clientA.latestTurnId,
          itemId: 'task_call',
          callId: 'task_call',
          tool: 'task',
          arguments: { agent: 'explore', prompt: 'Map the auth flow.' },
        },
      })
      return { running, taskResult, events }
    }

    it('primary exhausted → starts on B', async () => {
      enableChain()
      getSubscriptionFailoverRouter().markExhausted(PRIMARY, {
        reason: 'UsageLimitExceeded: weekly',
        source: 'usage-limit-marker',
      })
      const workspace = makeWorkspace()
      const conversation = makeConversation(workspace.id, {})
      persistUser(conversation.id, 'user_sub_failover_pre', 'Delegate', 1)
      const clientA = new FakeCodexClient()
      const clientB = new FakeCodexClient()
      codexManagerBridge.setClient(clientA, null)
      codexManagerBridge.setClient(clientB, 'acc_b')
      clientA.queueTurn({ turnId: 'turn_root_failover', notifications: [] })
      clientB.queueTurn({
        turnId: 'turn_child_b',
        notifications: [
          {
            method: 'item/agentMessage/delta',
            params: {
              threadId: 'thread_1',
              turnId: 'turn_child_b',
              itemId: 'answer_b',
              delta: 'from B',
            },
          },
          usageNotification('thread_1', 'turn_child_b', {
            total: breakdown(40, 5, 8),
            last: breakdown(40, 5, 8),
          }),
          completedNotification('thread_1', 'turn_child_b'),
        ],
      })
      mockExploreProfile()
      const acquires: string[] = []
      const releases: string[] = []
      const { running, taskResult, events } = await runManagedTask({
        clientA,
        clientB,
        conversationId: conversation.id,
        workspaceId: workspace.id,
        cwd: conversation.cwd,
        acquirePhysicalProvider: (id) => acquires.push(id),
        releasePhysicalProvider: (id) => releases.push(id),
      })

      await expect(taskResult).resolves.toMatchObject({
        success: true,
        contentItems: [{ type: 'inputText', text: 'from B' }],
      })
      expect(clientA.startThreadCalls).toHaveLength(1)
      expect(clientB.startThreadCalls).toHaveLength(1)
      expect(acquires).toEqual([FALLBACK])
      expect(releases).toEqual([FALLBACK])

      clientA.emit(completedNotification('thread_1', 'turn_root_failover'))
      await running
      expect(
        events.some((e) => e.kind === 'tool-state' && e.toolCallId === 'task_call' && e.state.status === 'completed')
      ).toBe(true)
    })

    it('half-open subagent network error settles as other and permits a future probe', async () => {
      enableChain()
      const router = getSubscriptionFailoverRouter()
      const now = Date.now()
      router.markExhausted(PRIMARY, {
        reason: 'quota',
        source: 'structured-error',
        resetsAt: now - 1,
        now: now - 2,
      })

      const workspace = makeWorkspace()
      const conversation = makeConversation(workspace.id, {})
      persistUser(conversation.id, 'user_half_open_subagent', 'Delegate', 1)
      const clientA = new FakeCodexClient()
      codexManagerBridge.setClient(clientA, null)
      clientA.queueTurn({ turnId: 'turn_root_half_open_subagent', notifications: [] })
      clientA.queueTurn({
        turnId: 'turn_child_half_open_subagent',
        notifications: [completedNotification('thread_2', 'turn_child_half_open_subagent', 'failed', 'socket hang up')],
      })
      mockExploreProfile()

      const { running, taskResult } = await runManagedTask({
        clientA,
        conversationId: conversation.id,
        workspaceId: workspace.id,
        cwd: conversation.cwd,
      })

      await expect(taskResult).resolves.toMatchObject({ success: false })
      const health = router.getHealth(PRIMARY)
      expect(health.state).toBe('exhausted')
      expect(router.tryAdmit(PRIMARY, health.exhaustion!.nextProbeAt).ok).toBe(true)

      clientA.emit(completedNotification('thread_1', 'turn_root_half_open_subagent'))
      await running
    })

    it('mid-task quota → same card continues on B with checkpoint', async () => {
      enableChain()
      const workspace = makeWorkspace()
      const conversation = makeConversation(workspace.id, {})
      persistUser(conversation.id, 'user_sub_failover_mid', 'Delegate', 1)
      const clientA = new FakeCodexClient()
      const clientB = new FakeCodexClient()
      codexManagerBridge.setClient(clientA, null)
      codexManagerBridge.setClient(clientB, 'acc_b')
      clientA.queueTurn({ turnId: 'turn_root_failover', notifications: [] })
      clientA.queueTurn({
        turnId: 'turn_child_a',
        notifications: [
          {
            method: 'item/started',
            params: {
              threadId: 'thread_2',
              turnId: 'turn_child_a',
              item: { id: 'cmd_1', type: 'commandExecution', command: 'rg auth src', status: 'inProgress' },
            },
          },
          {
            method: 'item/completed',
            params: {
              threadId: 'thread_2',
              turnId: 'turn_child_a',
              item: {
                id: 'cmd_1',
                type: 'commandExecution',
                command: 'rg auth src',
                status: 'completed',
                aggregatedOutput: 'matches',
                exitCode: 0,
              },
            },
          },
          {
            method: 'item/started',
            params: {
              threadId: 'thread_2',
              turnId: 'turn_child_a',
              item: {
                id: 'dynamic_completed_item',
                callId: 'dynamic_completed_call',
                type: 'dynamicToolCall',
                tool: 'grep',
                arguments: { pattern: 'auth', path: 'src' },
                status: 'inProgress',
              },
            },
          },
          {
            method: 'item/completed',
            params: {
              threadId: 'thread_2',
              turnId: 'turn_child_a',
              item: {
                id: 'dynamic_completed_item',
                callId: 'dynamic_completed_call',
                type: 'dynamicToolCall',
                tool: 'grep',
                arguments: { pattern: 'auth', path: 'src' },
                status: 'completed',
                success: true,
              },
            },
          },
          {
            method: 'item/started',
            params: {
              threadId: 'thread_2',
              turnId: 'turn_child_a',
              item: {
                id: 'dynamic_inflight_item',
                callId: 'dynamic_inflight_call',
                type: 'dynamicToolCall',
                tool: 'grep',
                arguments: { pattern: 'auth', path: 'src/main' },
                status: 'inProgress',
              },
            },
          },
          {
            method: 'item/agentMessage/delta',
            params: {
              threadId: 'thread_2',
              turnId: 'turn_child_a',
              itemId: 'partial_a',
              delta: 'Found auth matches.',
            },
          },
          usageNotification('thread_2', 'turn_child_a', {
            total: breakdown(80, 10, 12),
            last: breakdown(80, 10, 12),
          }),
          completedNotification('thread_2', 'turn_child_a', 'failed', 'UsageLimitExceeded: weekly'),
        ],
      })
      clientB.queueTurn({
        turnId: 'turn_child_b',
        notifications: [
          {
            method: 'item/agentMessage/delta',
            params: {
              threadId: 'thread_1',
              turnId: 'turn_child_b',
              itemId: 'answer_b',
              delta: 'Continued summary.',
            },
          },
          usageNotification('thread_1', 'turn_child_b', {
            total: breakdown(30, 4, 6),
            last: breakdown(30, 4, 6),
          }),
          completedNotification('thread_1', 'turn_child_b'),
        ],
      })
      mockExploreProfile()
      const onFailoverTransition = vi.fn()
      const events: ChatStreamEvent[] = []
      const { running, taskResult } = await runManagedTask({
        clientA,
        clientB,
        conversationId: conversation.id,
        workspaceId: workspace.id,
        cwd: conversation.cwd,
        events,
        onFailoverTransition,
      })

      await expect(taskResult).resolves.toMatchObject({
        success: true,
        contentItems: [{ type: 'inputText', text: 'Continued summary.' }],
      })
      expect(onFailoverTransition).toHaveBeenCalledWith(
        expect.objectContaining({
          scope: 'subagent',
          fromProviderId: PRIMARY,
          toProviderId: FALLBACK,
        })
      )
      const childPrompt = (clientB.startTurnCalls[0] as { input: Array<{ text?: string }> }).input[0]?.text ?? ''
      expect(childPrompt).toContain('Map the auth flow.')
      expect(childPrompt).toContain('account failover continuation')
      expect(childPrompt).toContain('rg auth src')
      expect(childPrompt).toContain('Dynamic tools already completed')
      expect(childPrompt).toContain('itemId=dynamic_completed_item')
      expect(childPrompt).toContain('callId=dynamic_completed_call')
      expect(childPrompt).toContain('Dynamic tools with uncertain completion')
      expect(childPrompt).toContain('itemId=dynamic_inflight_item')
      expect(childPrompt).toContain('callId=dynamic_inflight_call')
      const completedDynamicToolsStart = childPrompt.indexOf('Dynamic tools already completed')
      const uncertainDynamicToolsStart = childPrompt.indexOf('Dynamic tools with uncertain completion')
      expect(completedDynamicToolsStart).toBeGreaterThanOrEqual(0)
      expect(uncertainDynamicToolsStart).toBeGreaterThan(completedDynamicToolsStart)
      expect(childPrompt.slice(completedDynamicToolsStart, uncertainDynamicToolsStart)).not.toContain(
        'dynamic_inflight_item'
      )
      expect(events.filter((e) => e.kind === 'tool-input-start' && e.toolCallId === 'task_call')).toHaveLength(1)
      expect(
        events.some(
          (e) =>
            e.kind === 'tool-state' &&
            e.toolCallId === 'task_call' &&
            e.state.status === 'running' &&
            typeof e.state.output === 'string' &&
            e.state.output.includes('hit limit; continuing on')
        )
      ).toBe(true)

      clientA.emit(completedNotification('thread_1', 'turn_root_failover'))
      await running
    })

    it('usage A+B aggregated once', async () => {
      enableChain()
      const workspace = makeWorkspace()
      const conversation = makeConversation(workspace.id, {})
      persistUser(conversation.id, 'user_sub_failover_usage', 'Delegate', 1)
      const clientA = new FakeCodexClient()
      const clientB = new FakeCodexClient()
      codexManagerBridge.setClient(clientA, null)
      codexManagerBridge.setClient(clientB, 'acc_b')
      clientA.queueTurn({ turnId: 'turn_root_failover', notifications: [] })
      clientA.queueTurn({
        turnId: 'turn_child_a',
        notifications: [
          usageNotification('thread_2', 'turn_child_a', {
            total: breakdown(80, 10, 12),
            last: breakdown(80, 10, 12),
          }),
          completedNotification('thread_2', 'turn_child_a', 'failed', 'UsageLimitExceeded: weekly'),
        ],
      })
      clientB.queueTurn({
        turnId: 'turn_child_b',
        notifications: [
          {
            method: 'item/agentMessage/delta',
            params: {
              threadId: 'thread_1',
              turnId: 'turn_child_b',
              itemId: 'answer_b',
              delta: 'done',
            },
          },
          usageNotification('thread_1', 'turn_child_b', {
            total: breakdown(40, 5, 7),
            last: breakdown(40, 5, 7),
          }),
          completedNotification('thread_1', 'turn_child_b'),
        ],
      })
      const profile = mockExploreProfile()
      const events: ChatStreamEvent[] = []
      const { running, taskResult } = await runManagedTask({
        clientA,
        clientB,
        conversationId: conversation.id,
        workspaceId: workspace.id,
        cwd: conversation.cwd,
        events,
      })

      await expect(taskResult).resolves.toMatchObject({ success: true })
      clientA.emit(
        usageNotification('thread_1', 'turn_root_failover', {
          total: breakdown(10, 0, 2),
          last: breakdown(10, 0, 2),
        })
      )
      clientA.emit(completedNotification('thread_1', 'turn_root_failover'))
      await running

      const completedTask = events.find(
        (e) => e.kind === 'tool-state' && e.toolCallId === 'task_call' && e.state.status === 'completed'
      )
      // A: input 70 (80-10), output 12; B: input 35 (40-5), output 7
      expect(completedTask).toMatchObject({
        state: {
          status: 'completed',
          sub: {
            profile,
            usage: { input: 105, output: 19, cacheRead: 15, cacheCreate: 0 },
          },
        },
      })
      // Both attempts are charged exactly once, each to the account that ran it: A's tokens come from the shared root
      // client's notifications, B's from the foreign app-server's result.
      const subagentUsage = assistantMessages(conversation.id)[0].usage?.subagentUsage ?? []
      expect(subagentUsage.map((entry) => entry.providerId).sort()).toEqual([PRIMARY, FALLBACK].sort())
      expect(subagentUsage.find((entry) => entry.providerId === FALLBACK)).toMatchObject({ input: 35, output: 7 })
      expect(subagentUsage.every((entry) => entry.modelId === 'gpt-5.6-mini')).toBe(true)
      const sum = (pick: (entry: (typeof subagentUsage)[number]) => number | undefined) =>
        subagentUsage.reduce((total, entry) => total + (pick(entry) ?? 0), 0)
      expect({
        input: sum((entry) => entry.input),
        output: sum((entry) => entry.output),
        cachedInput: sum((entry) => entry.cachedInput),
      }).toEqual({ input: 105, output: 19, cachedInput: 15 })
      expect(assistantMessages(conversation.id)[0].usage).toMatchObject({ subInput: 105, subOutput: 19 })
    })

    it('incompatible subagent target reports model/effort incompatibility without quota exhaustion', async () => {
      enableChain()
      const workspace = makeWorkspace()
      const conversation = makeConversation(workspace.id, {})
      persistUser(conversation.id, 'user_sub_failover_incompatible', 'Delegate', 1)
      const clientA = new FakeCodexClient()
      clientA.queueTurn({ turnId: 'turn_root_incompatible', notifications: [] })
      mockExploreProfile('gpt-not-supported')

      const { running, taskResult } = await runManagedTask({
        clientA,
        conversationId: conversation.id,
        workspaceId: workspace.id,
        cwd: conversation.cwd,
      })

      const result = await taskResult
      expect(result).toMatchObject({
        success: false,
        contentItems: [
          {
            type: 'inputText',
            text: expect.stringMatching(/requested model, reasoning effort, or Fast mode/i),
          },
        ],
      })
      expect(JSON.stringify(result)).not.toMatch(/exhausted/i)
      expect(getSubscriptionFailoverRouter().getHealth(PRIMARY).state).not.toBe('exhausted')
      expect(getSubscriptionFailoverRouter().getHealth(FALLBACK).state).not.toBe('exhausted')

      clientA.emit(completedNotification('thread_1', 'turn_root_incompatible'))
      await running
    })

    it('unauthenticated subagent target asks for Codex login without quota exhaustion', async () => {
      enableChain()
      codexManagerBridge.setAuthenticated(false)
      codexManagerBridge.setAuthenticated(false, 'acc_b')
      const workspace = makeWorkspace()
      const conversation = makeConversation(workspace.id, {})
      persistUser(conversation.id, 'user_sub_failover_unauthenticated', 'Delegate', 1)
      const clientA = new FakeCodexClient()
      clientA.queueTurn({ turnId: 'turn_root_unauthenticated', notifications: [] })
      mockExploreProfile()

      const { running, taskResult } = await runManagedTask({
        clientA,
        conversationId: conversation.id,
        workspaceId: workspace.id,
        cwd: conversation.cwd,
      })

      const result = await taskResult
      expect(result).toMatchObject({
        success: false,
        contentItems: [
          {
            type: 'inputText',
            text: expect.stringMatching(/Connect your ChatGPT \(Codex\) account/i),
          },
        ],
      })
      expect(JSON.stringify(result)).not.toMatch(/exhausted/i)
      expect(getSubscriptionFailoverRouter().getHealth(PRIMARY).state).not.toBe('exhausted')
      expect(getSubscriptionFailoverRouter().getHealth(FALLBACK).state).not.toBe('exhausted')

      clientA.emit(completedNotification('thread_1', 'turn_root_unauthenticated'))
      await running
    })

    it('all exhausted → single task error', async () => {
      enableChain()
      const workspace = makeWorkspace()
      const conversation = makeConversation(workspace.id, {})
      persistUser(conversation.id, 'user_sub_failover_all', 'Delegate', 1)
      const clientA = new FakeCodexClient()
      const clientB = new FakeCodexClient()
      codexManagerBridge.setClient(clientA, null)
      codexManagerBridge.setClient(clientB, 'acc_b')
      clientA.queueTurn({ turnId: 'turn_root_failover', notifications: [] })
      clientA.queueTurn({
        turnId: 'turn_child_a',
        notifications: [completedNotification('thread_2', 'turn_child_a', 'failed', 'UsageLimitExceeded: weekly')],
      })
      clientB.queueTurn({
        turnId: 'turn_child_b',
        notifications: [completedNotification('thread_1', 'turn_child_b', 'failed', 'UsageLimitExceeded: weekly')],
      })
      mockExploreProfile()
      const events: ChatStreamEvent[] = []
      const { running, taskResult } = await runManagedTask({
        clientA,
        clientB,
        conversationId: conversation.id,
        workspaceId: workspace.id,
        cwd: conversation.cwd,
        events,
      })

      const result = await taskResult
      expect(result).toMatchObject({
        success: false,
        contentItems: [
          {
            type: 'inputText',
            text: expect.stringContaining('All Codex subscription accounts in the failover chain are exhausted'),
          },
        ],
      })
      expect(JSON.stringify(result)).toMatch(/exhausted/i)
      const errorStates = events.filter(
        (e) => e.kind === 'tool-state' && e.toolCallId === 'task_call' && e.state.status === 'error'
      )
      expect(errorStates).toHaveLength(1)

      clientA.emit(completedNotification('thread_1', 'turn_root_failover'))
      await running
    })

    it('stop aborts current and does not start fallback', async () => {
      enableChain()
      const workspace = makeWorkspace()
      const conversation = makeConversation(workspace.id, {})
      persistUser(conversation.id, 'user_sub_failover_stop', 'Delegate', 1)
      const clientA = new FakeCodexClient()
      const clientB = new FakeCodexClient()
      codexManagerBridge.setClient(clientA, null)
      codexManagerBridge.setClient(clientB, 'acc_b')
      clientA.queueTurn({ turnId: 'turn_root_failover', notifications: [] })
      // Child turn never completes until aborted.
      clientA.queueTurn({
        turnId: 'turn_child_a',
        notifications: [
          {
            method: 'turn/started',
            params: { threadId: 'thread_2', turn: { id: 'turn_child_a', status: 'inProgress' } },
          },
        ],
      })
      clientA.interruptTurnHook = async (params) => {
        const threadId = (params as { threadId?: string }).threadId
        const turnId = (params as { turnId?: string }).turnId
        if (threadId && turnId) {
          clientA.emit(completedNotification(threadId, turnId, 'interrupted'))
        }
      }
      mockExploreProfile()
      const controller = new AbortController()
      const { running, taskResult } = await runManagedTask({
        clientA,
        clientB,
        conversationId: conversation.id,
        workspaceId: workspace.id,
        cwd: conversation.cwd,
        signal: controller.signal,
      })

      await vi.waitFor(() => expect(clientA.startTurnCalls.length).toBeGreaterThanOrEqual(2))
      controller.abort()
      await expect(taskResult).resolves.toMatchObject({ success: false })
      expect(clientB.startThreadCalls).toHaveLength(0)
      expect(clientB.startTurnCalls).toHaveLength(0)

      clientA.emit(completedNotification('thread_1', 'turn_root_failover', 'interrupted'))
      await running
    })
  })

  it('a normal turn after isolated review-loop rounds seeds only the main context', async () => {
    const workspace = makeWorkspace()
    const conversation = makeConversation(workspace.id, {})
    persistUser(conversation.id, 'user_main', 'main question', 1)
    upsertChatMessage({
      id: 'asst_main',
      conversationId: conversation.id,
      role: 'assistant',
      parts: [{ type: 'text', id: 't', text: 'main answer' }],
      model: { providerId: 'builtin_codex_subscription', modelId: 'gpt-5.6-sol' },
      createdAt: 2,
    })
    const round = (executionId: string, iteration: number, userText: string, asstText: string, at: number) => {
      const scope = { kind: 'review-loop' as const, executionId, loopId: 'loop-1', iteration, maxIterations: 10 }
      upsertChatMessage({
        id: `${executionId}-user`,
        conversationId: conversation.id,
        role: 'user',
        parts: [{ type: 'text', id: `${executionId}-u`, text: userText }],
        internal: true,
        executionScope: scope,
        createdAt: at,
      })
      upsertChatMessage({
        id: `${executionId}-asst`,
        conversationId: conversation.id,
        role: 'assistant',
        parts: [{ type: 'text', id: `${executionId}-a`, text: asstText }],
        model: { providerId: 'builtin_codex_subscription', modelId: 'gpt-5.6-mini' },
        executionScope: scope,
        createdAt: at + 1,
      })
    }
    round('exec-a', 1, 'findings round a', 'fix round a', 3)
    round('exec-b', 2, 'findings round b', 'fix round b', 5)
    // MANUAL turn after the loop: before the fix, the runner selected r2-asst as currentUser and aborted;
    // with the fix, the seed must come only from the main context.
    persistUser(conversation.id, 'user_after_loop', 'manual turn after the loop', 7)

    const client = new FakeCodexClient()
    client.queueTurn({
      turnId: 'turn_after_loop',
      notifications: [completedNotification('thread_1', 'turn_after_loop')],
    })
    await runCodexSubscriptionChat(runArgs(conversation.id, workspace.id, conversation.cwd, client))

    expect(client.resumeThreadCalls).toEqual([])
    expect(client.startThreadCalls).toHaveLength(1)
    expect(client.startTurnCalls).toHaveLength(1)
    const input = JSON.stringify((client.startTurnCalls[0] as { input: unknown }).input)
    // Only the main context (current message + main seed).
    expect(input).toContain('manual turn after the loop')
    expect(input).toContain('main question')
    expect(input).toContain('main answer')
    // No isolated round leaks into the seed.
    expect(input).not.toContain('findings round a')
    expect(input).not.toContain('fix round a')
    expect(input).not.toContain('findings round b')
    expect(input).not.toContain('fix round b')
  })

  it('creates profile boundaries for default → Astra → default while preserving same-profile model resume', async () => {
    const workspace = makeWorkspace()
    const conversation = makeConversation(workspace.id, {})
    const client = new FakeCodexClient()
    client.initializeResult = {
      capabilities: { turnSteer: true, turnSettingsUpdate: true, requestUserInputAsync: true },
    }

    persistUser(conversation.id, 'user_default_profile', 'default turn', 1)
    client.queueTurn({
      turnId: 'turn_default_profile',
      notifications: [completedNotification('thread_1', 'turn_default_profile')],
    })
    await runCodexSubscriptionChat(runArgs(conversation.id, workspace.id, conversation.cwd, client))
    expect(getCodexThreadBinding(conversation.id)?.harnessProfile).toBe('openai-default-v1')

    persistUser(conversation.id, 'user_astra_profile', 'astra turn', 3)
    const astraArgs = runArgs(conversation.id, workspace.id, conversation.cwd, client)
    astraArgs.selection = { providerId: 'builtin_codex_subscription', modelId: 'gpt-6-astra' }
    astraArgs.runtimeModel = astraRuntimeModel()
    astraArgs.reasoningEffort = 'ultra'
    client.queueTurn({
      turnId: 'turn_astra_profile',
      notifications: [completedNotification('thread_2', 'turn_astra_profile')],
    })
    await runCodexSubscriptionChat(astraArgs)
    expect(client.deleteThreadCalls).toContainEqual({ threadId: 'thread_1' })
    expect(getCodexThreadBinding(conversation.id)?.harnessProfile).toBe('openai-gpt-6-astra-v1')
    const astraThread = client.startThreadCalls[1] as Record<string, any>
    expect(astraThread.personality).toBeUndefined()
    expect(astraThread.config).toMatchObject(ROOT_THREAD_NATIVE_AUTO_COMPACTION_CONFIG)
    expect(astraThread.config).not.toHaveProperty(['features.context_management.experimental_mode'])
    expect(astraThread.developerInstructions).toContain('Native multi-agent tools are disabled')
    expect((client.startTurnCalls[1] as Record<string, unknown>).personality).toBeUndefined()
    expect(client.startTurnCalls[1]).toMatchObject({ effort: 'ultra' })

    persistUser(conversation.id, 'user_restored_profile', 'back to current', 5)
    client.queueTurn({
      turnId: 'turn_restored_profile',
      notifications: [completedNotification('thread_3', 'turn_restored_profile')],
    })
    await runCodexSubscriptionChat(runArgs(conversation.id, workspace.id, conversation.cwd, client))
    expect(client.deleteThreadCalls).toContainEqual({ threadId: 'thread_2' })
    expect(getCodexThreadBinding(conversation.id)?.harnessProfile).toBe('openai-default-v1')
    expect((client.startThreadCalls[2] as Record<string, any>).personality).toBe('pragmatic')
  })

  async function startControlledTurn(client: FakeCodexClient, model = astraRuntimeModel()) {
    const workspace = makeWorkspace()
    const conversation = makeConversation(workspace.id, {})
    persistUser(conversation.id, 'user_astra_controls', 'start long task', 1)
    client.queueTurn({
      turnId: 'turn_astra_controls',
      notifications: [
        {
          method: 'turn/started',
          params: { threadId: 'thread_1', turn: { id: 'turn_astra_controls', status: 'inProgress' } },
        },
      ],
    })
    const controls: CodexActiveTurnControlPort[] = []
    const args = runArgs(conversation.id, workspace.id, conversation.cwd, client)
    args.selection = { providerId: 'builtin_codex_subscription', modelId: model.id }
    args.runtimeModel = model
    args.eligibleChatGptSession = true
    args.onTurnControl = (control) => {
      if (control) controls.push(control)
    }

    const running = runCodexSubscriptionChat(args)
    await vi.waitFor(() => expect(controls).toHaveLength(1))
    return {
      control: controls[0],
      finish: async () => {
        client.emit(completedNotification('thread_1', 'turn_astra_controls'))
        await running
      },
    }
  }

  it.each(['unknown', 'denied'])('keeps both turn controls disabled when %s', async (evidence) => {
    const client = new FakeCodexClient()
    if (evidence === 'denied') {
      client.turnControlCapabilities = { turnSteer: true, turnSettingsUpdate: true }
      client.initializeResult = { capabilities: { turnSteer: false, turnSettingsUpdate: false } }
    }
    const { control, finish } = await startControlledTurn(client)
    expect(control).toMatchObject({ midTurnSteering: false, liveReasoningUpdate: false, liveReasoningReset: false })
    expect((client.startThreadCalls[0] as { config: object }).config).not.toHaveProperty(['features.step_model_switching'])
    await expect(control.steer('extra', 'client-steer-1')).resolves.toBe('target-unavailable')
    await expect(control.updateReasoning('high')).resolves.toBe('target-unavailable')
    expect(client.steerTurnCalls).toEqual([])
    expect(client.updateTurnSettingsCalls).toEqual([])
    await finish()
  })

  const throughMax = ['low', 'medium', 'high', 'xhigh', 'max']
  const throughUltra = [...throughMax, 'ultra']
  it.each([
    // Visible catalog entries, with no async capability in the app-server handshake.
    ['gpt-6.3-astra', true, false, [...throughUltra, 'persistent']],
    ['gpt-6.2-astra', true, false, throughUltra],
    ['gpt-6.2-sol', true, false, throughUltra],
    ['gpt-6.1-terra', true, false, throughUltra],
    ['gpt-6.1-sol', true, false, throughUltra],
    ['gpt-6-astra', true, true, throughUltra],
    ['gpt-6-sol', true, true, throughUltra],
    ['gpt-6-luna', true, true, throughMax],
    ['gpt-5.6-luna', false, false, throughMax],
  ] as const)('resolves turn controls for %s', async (id, live, experimental, efforts) => {
    const client = new FakeCodexClient()
    client.turnControlCapabilities = { turnSteer: true, turnSettingsUpdate: true }
    const { control, finish } = await startControlledTurn(client, {
      ...astraRuntimeModel(),
      id,
      model: id,
      supportsReasoningEffortUpdates: live,
      supportsExperimentalContext: experimental,
      supportsParallelToolCalls: null,
      supportedReasoningEfforts: efforts.map((reasoningEffort) => ({ reasoningEffort, description: '' })),
    })
    try {
      expect(control).toMatchObject({
        midTurnSteering: true,
        liveReasoningUpdate: live,
        liveReasoningEfforts: efforts,
        liveReasoningReset: false,
      })
      const originalAstra = id === 'gpt-6-astra'
      expect(chatDiagMock).toHaveBeenCalledWith(expect.objectContaining({
        kind: 'codex-subscription-harness-profile',
        model: id,
        asyncQuestions: false,
        nativeCompaction: false,
        experimentalContext: false,
        effectiveCapabilities: {
          steering: true,
          configurationUpdates: live,
          parallelTools: true,
          asyncTools: false,
          compaction: false,
          experimentalContext: false,
          responsesTools: originalAstra,
          persistedReasoning: originalAstra,
          encryptedReasoning: originalAstra,
          reasoningContext: originalAstra,
        },
      }))
      const { config } = client.startThreadCalls[0] as { config: Record<string, unknown> }
      expect(config['features.step_model_switching']).toBe(live ? true : undefined)
      if (!live) {
        await expect(control.updateReasoning('high')).resolves.toBe('target-unavailable')
        expect(client.updateTurnSettingsCalls).toEqual([])
      }
    } finally {
      await finish()
    }
  })

  it('ignores a settings reply that arrives after the target turn finishes', async () => {
    const client = new FakeCodexClient()
    client.initializeResult = { capabilities: { turnSettingsUpdate: true } }
    const { control, finish } = await startControlledTurn(client)
    expect(control).toMatchObject({ midTurnSteering: false, liveReasoningUpdate: true })
    let resolveUpdate!: () => void
    client.settingsResponse = new Promise((resolve) => {
      resolveUpdate = () => resolve({ status: 'applied' })
    })
    const pending = control.updateReasoning('high')
    expect(client.updateTurnSettingsCalls).toHaveLength(1)
    await finish()
    resolveUpdate()
    await expect(pending).resolves.toBe('target-unavailable')
  })

  it('allows queue fallback only when Codex definitely refused the instruction', async () => {
    const client = new FakeCodexClient()
    client.turnControlCapabilities = { turnSteer: true, turnSettingsUpdate: true }
    const { control, finish } = await startControlledTurn(client)
    try {
      vi.spyOn(client, 'steerTurn')
        .mockRejectedValueOnce(new CodexAppServerRpcError('no active turn to steer', -32600, 'turn/steer', 1))
        .mockRejectedValueOnce(new Error('receipt lost'))
        .mockResolvedValueOnce({ turnId: 'another' })
      await expect(control.steer('first', 'client-steer-1')).resolves.toBe('target-unavailable')
      await expect(control.steer('second', 'client-steer-2')).resolves.toBe('uncertain')
      await expect(control.steer('third', 'client-steer-3')).resolves.toBe('uncertain')
    } finally {
      await finish()
    }
  })

  it('publishes Astra steering and live-effort controls only for the active turn', async () => {
    const client = new FakeCodexClient()
    client.ensureTurnControls = vi.fn(async () => {
      await waitImmediate()
      client.turnControlCapabilities = { turnSteer: true, turnSettingsUpdate: true }
    })
    const { control, finish } = await startControlledTurn(client)
    expect(client.startThreadCalls[0]).toMatchObject({
      config: { 'features.step_model_switching': true, 'features.config_tools': false },
    })
    expect(control).toMatchObject({ midTurnSteering: true, liveReasoningUpdate: true, liveReasoningReset: false })
    await expect(control.updateReasoning('off')).resolves.toBe('invalid-effort')
    await expect(control.updateReasoning('default')).resolves.toBe('invalid-effort')
    await expect(control.steer('also inspect tests', 'client-steer-1')).resolves.toBe('accepted')
    await expect(control.updateReasoning('ultra')).resolves.toBe('applied')
    await expect(control.updateReasoning('minimal')).resolves.toBe('invalid-effort')
    expect(client.steerTurnCalls).toEqual([
      {
        threadId: 'thread_1',
        expectedTurnId: 'turn_astra_controls',
        input: [{ type: 'text', text: 'also inspect tests', text_elements: [] }],
        clientUserMessageId: 'client-steer-1',
      },
    ])
    expect(client.updateTurnSettingsCalls).toEqual([
      { threadId: 'thread_1', turnId: 'turn_astra_controls', effort: 'ultra' },
    ])
    for (const response of [{ applied: true }, { status: 'targetUnavailable' }, { status: 'unknown' }, null]) {
      client.settingsResponse = response
      await expect(control.updateReasoning('high')).resolves.toBe('target-unavailable')
    }
    await finish()
    await expect(control.steer('too late', 'client-steer-2')).resolves.toBe('target-unavailable')
  })

  it('reports steering consumption anchors when Codex emits userMessage items or raw response items', async () => {
    const workspace = makeWorkspace()
    const conversation = makeConversation(workspace.id, {})
    persistUser(conversation.id, 'user_steer_anchor', 'Start task', 1)
    const client = new FakeCodexClient()
    client.turnControlCapabilities = { turnSteer: true, turnSettingsUpdate: true }
    client.queueTurn({
      turnId: 'turn_astra_controls',
      notifications: [
        {
          method: 'turn/started',
          params: { threadId: 'thread_1', turn: { id: 'turn_astra_controls', status: 'inProgress' } },
        },
      ],
    })
    const controls: CodexActiveTurnControlPort[] = []
    const consumed: Array<{ messageId: string; assistantMessageId: string; afterPartId: string | null }> = []
    const args = runArgs(conversation.id, workspace.id, conversation.cwd, client)
    args.selection = { providerId: 'builtin_codex_subscription', modelId: astraRuntimeModel().id }
    args.runtimeModel = astraRuntimeModel()
    args.eligibleChatGptSession = true
    args.onTurnControl = (control) => {
      if (control) controls.push(control)
    }
    args.onSteeringConsumed = (messageId, anchor) => {
      consumed.push({ messageId, ...anchor })
    }

    const running = runCodexSubscriptionChat(args)
    await vi.waitFor(() => expect(controls).toHaveLength(1))
    const control = controls[0]

    // Initial prompt userMessage must not trigger consumption.
    client.emit({
      method: 'item/started',
      params: {
        threadId: 'thread_1',
        turnId: 'turn_astra_controls',
        item: { type: 'userMessage', id: 'init-user-item', clientId: 'user_steer_anchor', content: [{ type: 'text', text: 'Start task' }] },
      },
    })
    // Pre-steer assistant text.
    client.emit({
      method: 'item/agentMessage/delta',
      params: { threadId: 'thread_1', turnId: 'turn_astra_controls', itemId: 'msg_before', delta: 'Before steer.' },
    })

    // First steer: matched by clientId on item/started.
    await expect(control.steer('Check +5 instead', 'steer-by-client-id')).resolves.toBe('accepted')
    client.emit({
      method: 'item/started',
      params: {
        threadId: 'thread_1',
        turnId: 'turn_astra_controls',
        item: {
          type: 'userMessage',
          id: 'steer-item-1',
          clientId: 'steer-by-client-id',
          content: [{ type: 'text', text: 'Check +5 instead' }],
        },
      },
    })

    // Post-steer assistant text.
    client.emit({
      method: 'item/agentMessage/delta',
      params: { threadId: 'thread_1', turnId: 'turn_astra_controls', itemId: 'msg_after_1', delta: 'Adjusted for +5.' },
    })

    // Second steer: matched by text when clientId is omitted.
    await expect(control.steer('Also test floor', 'steer-by-text')).resolves.toBe('accepted')
    client.emit({
      method: 'item/started',
      params: {
        threadId: 'thread_1',
        turnId: 'turn_astra_controls',
        item: {
          type: 'userMessage',
          id: 'steer-item-2',
          clientId: null,
          content: [{ type: 'text', text: 'Also test floor' }],
        },
      },
    })

    // Third steer: matched via turn/completed turn.items fallback.
    client.emit({
      method: 'item/agentMessage/delta',
      params: { threadId: 'thread_1', turnId: 'turn_astra_controls', itemId: 'msg_after_2', delta: 'Floor tested.' },
    })
    await expect(control.steer('Final tweak', 'steer-by-completed')).resolves.toBe('accepted')
    client.emit({
      method: 'item/agentMessage/delta',
      params: { threadId: 'thread_1', turnId: 'turn_astra_controls', itemId: 'msg_after_3', delta: 'Done.' },
    })
    client.emit({
      method: 'turn/completed',
      params: {
        threadId: 'thread_1',
        turn: {
          id: 'turn_astra_controls',
          status: 'completed',
          items: [
            { type: 'agentMessage', id: 'msg_before', text: 'Before steer.' },
            { type: 'agentMessage', id: 'msg_after_1', text: 'Adjusted for +5.' },
            { type: 'agentMessage', id: 'msg_after_2', text: 'Floor tested.' },
            { type: 'userMessage', id: 'steer-item-3', clientId: 'steer-by-completed', content: [{ type: 'text', text: 'Final tweak' }] },
            { type: 'agentMessage', id: 'msg_after_3', text: 'Done.' },
          ],
        },
      },
    })

    await running
    const assistant = listChatMessages(conversation.id).find((m) => m.role === 'assistant')!
    expect(consumed).toEqual([
      { messageId: 'steer-by-client-id', assistantMessageId: assistant.id, afterPartId: 'msg_before' },
      { messageId: 'steer-by-text', assistantMessageId: assistant.id, afterPartId: 'msg_after_1' },
      { messageId: 'steer-by-completed', assistantMessageId: assistant.id, afterPartId: 'msg_after_2' },
    ])
  })

  it.each(['before', 'after'] as const)(
    'observes automatic native compaction with the reduction sample %s completion',
    async (sampleOrder) => {
      const workspace = makeWorkspace()
      const conversation = makeConversation(workspace.id, {})
      persistUser(conversation.id, 'user_auto_native', 'Continue the task', 1)
      const client = new FakeCodexClient()
      const emitted: ChatStreamEvent[] = []
      client.queueTurn({
        turnId: 'turn_auto',
        notifications: [
          usageNotification(
            'thread_1',
            'turn_auto',
            {
              total: breakdown(800, 0, 10),
              last: breakdown(800, 0, 10),
            },
            1_000
          ),
        ],
      })
      const args = runArgs(conversation.id, workspace.id, conversation.cwd, client, (event) => emitted.push(event))
      args.selection = { providerId: 'builtin_codex_subscription', modelId: 'gpt-6-astra' }
      args.runtimeModel = astraRuntimeModel()
      args.contextWindow = 1_000
      args.compactHistory = vi.fn(async () => ({ summary: 'portable fallback' }))
      const running = runCodexSubscriptionChat(args)
      await vi.waitFor(() => expect(assistantMessages(conversation.id)[0]?.contextSnapshot?.usedTokens).toBe(810))
      const itemEvent = (method: string, threadId = 'thread_1', turnId = 'turn_auto', id = 'auto_compact') => ({
        method,
        params: { threadId, turnId, item: { type: 'contextCompaction', id } },
      })
      client.emit({ method: 'thread/started', params: { thread: { id: 'auto_child', parentThreadId: 'thread_1' } } })
      client.emit(itemEvent('item/started', 'auto_child', 'child_turn'))
      client.emit(itemEvent('item/completed', 'auto_child', 'child_turn'))
      client.emit(itemEvent('item/started', 'thread_1', 'stale_turn'))
      client.emit(itemEvent('item/completed', 'thread_1', 'stale_turn'))
      expect(assistantMessages(conversation.id)[0]?.compactionProgress).toBeUndefined()
      client.emit(completedNotification('auto_child', 'child_turn'))
      client.emit({
        method: 'item/completed',
        params: {
          threadId: 'thread_1',
          turnId: 'turn_auto',
          item: { type: 'agentMessage', id: 'auto_text', text: 'Still working.' },
        },
      })
      client.emit(itemEvent('item/started'))
      client.emit(itemEvent('item/started'))
      client.emit(completedNotification('thread_1', 'stale_turn', 'failed', 'stale failure'))
      expect(assistantMessages(conversation.id)[0]?.compactionProgress).toMatchObject({
        status: 'running',
        phase: 'native',
        beforeTokens: 810,
      })
      expect(emitted.filter((event) => event.kind === 'compaction-progress')).toHaveLength(1)
      expect(emitted.some((event) => event.kind === 'compaction')).toBe(false)
      // The native operation owns the turn even if it crosses the host's 90% threshold.
      if (sampleOrder === 'before') {
        client.emit(
          usageNotification(
            'thread_1',
            'turn_auto',
            {
              total: breakdown(1_000, 0, 20),
              last: breakdown(950, 0, 10),
            },
            1_000
          )
        )
        client.emit(
          usageNotification(
            'thread_1',
            'turn_auto',
            {
              total: breakdown(1_100, 0, 30),
              last: breakdown(150, 0, 10),
            },
            1_000
          )
        )
      }
      client.emit(itemEvent('item/completed'))
      client.emit(itemEvent('item/completed'))
      client.emit(itemEvent('item/started'))
      expect(emitted.filter((event) => event.kind === 'compaction')).toHaveLength(1)
      expect(assistantMessages(conversation.id)[0]?.compactionProgress?.status).toBe('completed')
      if (sampleOrder === 'after') {
        expect(assistantMessages(conversation.id)[0]?.compactionProgress).not.toHaveProperty('afterTokens')
        client.emit(
          usageNotification(
            'thread_1',
            'turn_auto',
            {
              total: breakdown(1_100, 0, 30),
              last: breakdown(150, 0, 10),
            },
            1_000
          )
        )
      }
      await vi.waitFor(() => expect(assistantMessages(conversation.id)[0]?.compactionProgress?.afterTokens).toBe(160), {
        timeout: 2_000,
      })
      expect(emitted.some((event) => ['finish', 'error', 'aborted'].includes(event.kind))).toBe(false)
      client.emit(
        usageNotification(
          'thread_1',
          'turn_auto',
          {
            total: breakdown(1_300, 0, 40),
            last: breakdown(250, 0, 10),
          },
          1_000
        )
      )
      await vi.waitFor(() => expect(assistantMessages(conversation.id)[0]?.contextSnapshot?.usedTokens).toBe(260), {
        timeout: 2_000,
      })
      client.emit(completedNotification('thread_1', 'turn_auto'))
      await running
      const assistant = assistantMessages(conversation.id)[0]
      expect(assistant.parts).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ type: 'text', text: 'Still working.' }),
          expect.objectContaining({ type: 'compaction', strategy: 'codex-native' }),
        ])
      )
      expect(assistant.compactionProgress).toMatchObject({
        status: 'completed',
        beforeTokens: 810,
        afterTokens: 160,
        afterQuality: 'measured',
      })
      expect(assistant.contextSnapshot?.usedTokens).toBe(260)
      expect(client.interruptTurnCalls).toEqual([])
      expect(client.requestCalls.some((call) => call.method === 'thread/compact/start')).toBe(false)
      expect(args.compactHistory).not.toHaveBeenCalled()
      expect(client.startTurnCalls).toHaveLength(1)
    }
  )

  it.each(['failed', 'cancelled', 'exit', 'completed', 'interrupted'] as const)(
    'settles pending automatic native compaction on %s without a success marker',
    async (terminal) => {
      const workspace = makeWorkspace()
      const conversation = makeConversation(workspace.id, {})
      persistUser(conversation.id, 'user_auto_native_failure', 'Continue the task', 1)
      const client = new FakeCodexClient()
      const emitted: ChatStreamEvent[] = []
      const controller = new AbortController()
      let rejectExit!: (error: Error) => void
      const exit = new Promise<never>((_resolve, reject) => {
        rejectExit = reject
      })
      void exit.catch(() => {})
      client.waitForExit = () => exit
      client.queueTurn({
        turnId: 'turn_auto_failure',
        notifications: [
          usageNotification(
            'thread_1',
            'turn_auto_failure',
            { total: breakdown(800, 0, 10), last: breakdown(800, 0, 10) },
            1_000
          ),
          {
            method: 'item/started',
            params: {
              threadId: 'thread_1',
              turnId: 'turn_auto_failure',
              item: { type: 'contextCompaction', id: 'auto_failed' },
            },
          },
        ],
      })
      const args = runArgs(conversation.id, workspace.id, conversation.cwd, client, (event) => emitted.push(event))
      args.selection = { providerId: 'builtin_codex_subscription', modelId: 'gpt-6-astra' }
      args.runtimeModel = astraRuntimeModel()
      args.contextWindow = 1_000
      args.signal = controller.signal
      const running = runCodexSubscriptionChat(args)
      await vi.waitFor(() => expect(assistantMessages(conversation.id)[0]?.compactionProgress?.status).toBe('running'))
      client.emit(
        usageNotification(
          'thread_1',
          'turn_auto_failure',
          {
            total: breakdown(900, 0, 20),
            last: breakdown(100, 0, 10),
          },
          1_000
        )
      )
      const reason = 'native operation rejected sk-1234567890abcdefghij'
      if (terminal === 'cancelled') controller.abort(new Error(reason))
      if (terminal === 'exit') rejectExit(new Error(reason))
      else
        client.emit(
          completedNotification(
            'thread_1',
            'turn_auto_failure',
            terminal === 'cancelled' ? 'interrupted' : terminal,
            reason
          )
        )
      await running
      const assistant = assistantMessages(conversation.id)[0]
      expect(assistant.compactionProgress).toMatchObject({
        status: terminal === 'cancelled' || terminal === 'interrupted' ? 'cancelled' : 'failed',
        phase: 'native',
        beforeTokens: 810,
      })
      expect(assistant.compactionProgress).not.toHaveProperty('afterTokens')
      expect(assistant.contextSnapshot?.usedTokens).toBe(810)
      expect(assistant.parts.some((part) => part.type === 'compaction')).toBe(false)
      expect(emitted.some((event) => event.kind === 'compaction')).toBe(false)
      if (terminal === 'failed' || terminal === 'cancelled' || terminal === 'exit') {
        expect(assistant.compactionProgress?.error).toContain('native operation rejected')
        expect(assistant.compactionProgress?.error).not.toContain('sk-1234567890abcdefghij')
        if (terminal !== 'cancelled') expect(assistant.error).toBe(assistant.compactionProgress?.error)
      }
      const count = emitted.length
      client.emit({
        method: 'item/completed',
        params: {
          threadId: 'thread_1',
          turnId: 'turn_auto_failure',
          item: { type: 'contextCompaction', id: 'auto_failed' },
        },
      })
      client.emit(
        usageNotification(
          'thread_1',
          'turn_auto_failure',
          { total: breakdown(999, 0, 0), last: breakdown(1, 0, 0) },
          1_000
        )
      )
      expect(emitted).toHaveLength(count)
      expect(client.requestCalls.some((call) => call.method === 'thread/compact/start')).toBe(false)
    }
  )

  // Keep exercising the runner's native paths without making any shipped profile opt into them.
  function useLegacyContextPolicy() {
    const spy = vi.spyOn(harnessCatalog, 'harnessRegistry').mockReturnValue(legacyAstraRegistry())
    onTestFinished(() => spy.mockRestore())
  }

  it('compacts natively in the same thread under the legacy policy and bypasses the portable fallback on success', async () => {
    useLegacyContextPolicy()
    const workspace = makeWorkspace()
    const conversation = makeConversation(workspace.id, {})
    persistUser(conversation.id, 'user_astra_compaction', 'long astra task', 1)
    const client = new FakeCodexClient()
    client.queueTurn({
      turnId: 'turn_astra_compact_1',
      notifications: [
        usageNotification(
          'thread_1',
          'turn_astra_compact_1',
          { total: breakdown(950, 100, 10), last: breakdown(950, 100, 10) },
          1_000
        ),
        completedNotification('thread_1', 'turn_astra_compact_1', 'interrupted'),
      ],
    })
    client.queueTurn({
      turnId: 'turn_astra_compact_2',
      notifications: [
        usageNotification(
          'thread_1',
          'turn_astra_compact_2',
          { total: breakdown(1_100, 120, 20), last: breakdown(150, 20, 10) },
          1_000
        ),
        completedNotification('thread_1', 'turn_astra_compact_2'),
      ],
    })
    client.startTurnHook = () => {
      if (client.startTurnCalls.length === 2)
        client.emit(
          usageNotification(
            'thread_1',
            'turn_astra_compact_1',
            { total: breakdown(99_000, 0, 0), last: breakdown(99_000, 0, 0) },
            1_000
          )
        )
    }
    client.requestHook = (method) => {
      if (method !== 'thread/compact/start') return
      expect(assistantMessages(conversation.id)[0]?.compactionProgress).toMatchObject({
        status: 'running',
        phase: 'native',
        beforeTokens: 960,
      })
      setImmediate(() => {
        client.emit({
          method: 'turn/started',
          params: { threadId: 'thread_1', turn: { id: 'turn_native_compact', status: 'inProgress' } },
        })
        client.emit({
          method: 'item/started',
          params: {
            threadId: 'thread_1',
            turnId: 'turn_native_compact',
            item: { type: 'contextCompaction', id: 'explicit_native' },
          },
        })
        client.emit(
          usageNotification(
            'thread_1',
            'turn_native_compact',
            { total: breakdown(1_000, 110, 15), last: breakdown(50, 10, 5) },
            1_000
          )
        )
        client.emit({
          method: 'item/completed',
          params: {
            threadId: 'thread_1',
            turnId: 'turn_native_compact',
            item: { type: 'contextCompaction', id: 'explicit_native' },
          },
        })
        client.emit(completedNotification('thread_1', 'turn_native_compact'))
      })
    }
    const emitted: ChatStreamEvent[] = []
    const compactHistory = vi.fn(async () => ({ summary: 'portable fallback' }))
    const args = runArgs(conversation.id, workspace.id, conversation.cwd, client, (event) => emitted.push(event))
    args.selection = { providerId: 'builtin_codex_subscription', modelId: 'gpt-6-astra' }
    args.runtimeModel = astraRuntimeModel()
    args.contextWindow = 1_000
    args.compactHistory = compactHistory

    await runCodexSubscriptionChat(args)
    expect(client.requestCalls).toContainEqual(
      expect.objectContaining({ method: 'thread/compact/start', params: { threadId: 'thread_1' } })
    )
    expect(compactHistory).not.toHaveBeenCalled()
    expect(client.startThreadCalls).toHaveLength(1)
    expect(client.deleteThreadCalls).toEqual([])
    expect(emitted.find((event) => event.kind === 'compaction')).toMatchObject({ strategy: 'codex-native' })
    expect(emitted.filter((event) => event.kind === 'compaction')).toHaveLength(1)
    expect(
      emitted.filter((event) => event.kind === 'compaction-progress' && event.progress.status === 'running')
    ).toHaveLength(1)
    expect(assistantMessages(conversation.id)[0].compactionProgress).toMatchObject({
      status: 'completed',
      phase: 'native',
      beforeTokens: 960,
      afterTokens: 55,
      afterQuality: 'measured',
    })
    expect(assistantMessages(conversation.id)[0].contextSnapshot).toMatchObject({
      usedTokens: 160,
      quality: 'measured',
    })
    expect(
      emitted.filter((event) => event.kind === 'context-usage').every((event) => event.snapshot.usedTokens < 1_000)
    ).toBe(true)
  })

  it.each(['failed', 'cancelled'] as const)(
    'reports legacy native compaction %s without inventing a reduced context',
    async (status) => {
      useLegacyContextPolicy()
      const workspace = makeWorkspace()
      const conversation = makeConversation(workspace.id, {})
      persistUser(conversation.id, 'user_native_failure', 'Long Astra task', 1)
      const client = new FakeCodexClient()
      const controller = new AbortController()
      client.queueTurn({
        turnId: 'turn_native_failure',
        notifications: [
          usageNotification(
            'thread_1',
            'turn_native_failure',
            { total: breakdown(950, 100, 10), last: breakdown(950, 100, 10) },
            1_000
          ),
          completedNotification('thread_1', 'turn_native_failure', 'interrupted'),
        ],
      })
      client.requestHook = (method) => {
        if (method !== 'thread/compact/start') return
        expect(assistantMessages(conversation.id)[0]?.compactionProgress).toMatchObject({
          status: 'running',
          phase: 'native',
        })
        if (status === 'cancelled') controller.abort()
        else
          setImmediate(() => {
            client.emit({ method: 'turn/started', params: { threadId: 'thread_1', turn: { id: 'native_failure' } } })
            client.emit(
              usageNotification(
                'thread_1',
                'native_failure',
                { total: breakdown(990, 100, 10), last: breakdown(50, 0, 10) },
                1_000
              )
            )
            client.emit(
              completedNotification(
                'thread_1',
                'native_failure',
                'failed',
                'native summary rejected sk-1234567890abcdefghij'
              )
            )
          })
      }
      const args = runArgs(conversation.id, workspace.id, conversation.cwd, client)
      args.selection = { providerId: 'builtin_codex_subscription', modelId: 'gpt-6-astra' }
      args.runtimeModel = astraRuntimeModel()
      args.contextWindow = 1_000
      args.signal = controller.signal
      await runCodexSubscriptionChat(args)
      const assistant = assistantMessages(conversation.id)[0]
      expect(assistant.contextSnapshot).toMatchObject({ usedTokens: 960, quality: 'measured' })
      expect(assistant.compactionProgress).toMatchObject({ status, phase: 'native', beforeTokens: 960 })
      expect(assistant.compactionProgress).not.toHaveProperty('afterTokens')
      if (status === 'failed') {
        expect(assistant.error).toContain('native summary rejected')
        expect(assistant.error).not.toContain('sk-1234567890abcdefghij')
        expect(assistant.compactionProgress?.error).toBe(assistant.error)
      }
    }
  )

  it('retries a legacy thread with experimental context disabled when the account is ineligible', async () => {
    useLegacyContextPolicy()
    const workspace = makeWorkspace()
    const conversation = makeConversation(workspace.id, {})
    persistUser(conversation.id, 'user_astra_context_fallback', 'run with astra', 1)
    const client = new FakeCodexClient()
    let rejected = false
    client.startThreadHook = (params) => {
      const config = (params as { config: Record<string, unknown> }).config
      if (!rejected && config['features.context_management.experimental_mode'] === true) {
        rejected = true
        throw new Error('experimental context management is unavailable for this account')
      }
    }
    client.queueTurn({
      turnId: 'turn_astra_context_fallback',
      notifications: [completedNotification('thread_1', 'turn_astra_context_fallback')],
    })
    const args = runArgs(conversation.id, workspace.id, conversation.cwd, client)
    args.selection = { providerId: 'builtin_codex_subscription', modelId: 'gpt-6-astra' }
    args.runtimeModel = astraRuntimeModel()

    await runCodexSubscriptionChat(args)
    expect(client.startThreadCalls).toHaveLength(2)
    expect((client.startThreadCalls[0] as any).config['features.context_management.experimental_mode']).toBe(true)
    expect((client.startThreadCalls[1] as any).config['features.context_management.experimental_mode']).toBe(false)
    expect(getCodexThreadBinding(conversation.id)?.harnessProfile).toBe('openai-gpt-6-astra-v1')

    persistUser(conversation.id, 'user_astra_context_fallback_2', 'continue with astra', 3)
    client.queueTurn({
      turnId: 'turn_astra_context_fallback_2',
      notifications: [completedNotification('thread_1', 'turn_astra_context_fallback_2')],
    })
    const resumed = runArgs(conversation.id, workspace.id, conversation.cwd, client)
    resumed.selection = { providerId: 'builtin_codex_subscription', modelId: 'gpt-6-astra' }
    resumed.runtimeModel = astraRuntimeModel()
    await runCodexSubscriptionChat(resumed)
    expect(client.startThreadCalls).toHaveLength(2)
    expect(client.resumeThreadCalls).toEqual([
      expect.objectContaining({
        threadId: 'thread_1',
        config: expect.objectContaining({ 'features.context_management.experimental_mode': false }),
      }),
    ])
  })
})

describe('Codex input PDF policy', () => {
  it('sends PDFs as extracted text, never as binary inputs', async () => {
    const { conversationId, part, cleanup } = await storedPdfPart()
    try {
      const message = { id: 'm', conversationId, role: 'user', createdAt: 1, parts: [part] } as ChatMessage
      const inputs = currentUserInputs(message, '')
      expect(inputs.every((input) => input.type === 'text')).toBe(true)
      expect(inputs.map((input) => (input.type === 'text' ? input.text : '')).join('\n')).toContain(
        pdfFallbackText(part)
      )
    } finally {
      await cleanup()
    }
  })
})
