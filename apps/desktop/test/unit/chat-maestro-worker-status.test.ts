import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  getMainWebContents: vi.fn(),
  getConversation: vi.fn(),
  getConvUiPrefs: vi.fn(),
  patchConvUiPrefs: vi.fn(),
  getAppFlag: vi.fn(),
  getAppSetting: vi.fn(),
  updateConversationStatus: vi.fn(),
  upsertChatMessage: vi.fn(),
  listConversationContextMessages: vi.fn(() => [] as unknown[]),
  runChat: vi.fn(),
}))

vi.mock('../../src/main/window-ipc', () => ({ getMainWebContents: h.getMainWebContents }))
vi.mock('../../src/main/conversation-migration/store', () => ({
  incompleteMigrationForConversation: () => null,
}))

vi.mock('../../src/main/store', () => ({
  getConversation: h.getConversation,
  getConvUiPrefs: h.getConvUiPrefs,
  getAppFlag: h.getAppFlag,
  getAppSetting: h.getAppSetting,
  getDb: vi.fn(() => ({
    prepare: vi.fn(() => ({ get: vi.fn(() => undefined), all: vi.fn(() => []), run: vi.fn() })),
  })),
  getLocale: vi.fn(() => 'en'),
  getWorkspace: vi.fn(() => undefined),
  updateConversationStatus: h.updateConversationStatus,
  patchConvUiPrefs: h.patchConvUiPrefs,
  setAppFlag: vi.fn(),
  setAppSetting: vi.fn(),
}))

vi.mock('../../src/main/chat/catalog', () => ({
  PROVIDER_PRESETS: [],
  CODEX_SUBSCRIPTION_PROVIDER_ID: 'builtin_codex_subscription',
  getProvider: vi.fn(() => ({ id: 'provider-1', name: 'Provider', baseURL: 'https://example.test/v1' })),
  getProviderKind: vi.fn(() => 'openai'),
  isClaudeSubscriptionProvider: vi.fn(() => false),
  isCursorSubscriptionProvider: vi.fn(() => false),
  isAntigravitySubscriptionProvider: vi.fn(() => false),
  isGrokSubscriptionProvider: vi.fn(() => false),
  isCodexSubscriptionProvider: vi.fn(() => false),
  isGitHubCopilotSubscriptionProvider: vi.fn(() => false),
  isSubscriptionProvider: vi.fn(() => false),
  subscriptionAccountId: vi.fn(() => null),
  subscriptionProviderIdFor: vi.fn(() => 'builtin'),
  getSubscriptionAccount: vi.fn(() => undefined),
  addSubscriptionAccount: vi.fn(),
  renameSubscriptionAccount: vi.fn(),
  removeSubscriptionAccount: vi.fn(),
  listAvailableChatProviders: vi.fn(() => [{ id: 'provider-1', name: 'Provider', baseURL: 'https://example.test/v1' }]),
  listProviders: vi.fn(() => [{ id: 'provider-1', name: 'Provider', baseURL: 'https://example.test/v1' }]),
}))

vi.mock('../../src/main/chat/credentials', () => ({
  apiKeyStorageMode: vi.fn(() => 'secure'),
  hasApiKey: vi.fn(() => true),
}))

vi.mock('../../src/main/chat/chat-store', () => ({
  getChatMessage: vi.fn(() => null),
  listUndeliveredReviewReports: vi.fn(() => []),
  chatHistoryStats: vi.fn(() => ({ lastUsage: null })),
  listChatMessages: vi.fn(() => []),
  listConversationContextMessages: h.listConversationContextMessages,
  upsertChatMessage: h.upsertChatMessage,
}))

vi.mock('../../src/main/chat/runner', () => ({
  normalizeAiUsage: vi.fn(() => ({ input: 0, output: 0, totalInput: 0, cacheRead: 0, cacheCreate: 0 })),
  runChat: h.runChat,
}))

vi.mock('../../src/main/chat/models', () => ({
  fetchModels: vi.fn(() => Promise.resolve(['model-1'])),
  fetchModelWindow: vi.fn(() => Promise.resolve(undefined)),
  invalidateModels: vi.fn(),
}))

vi.mock('../../src/main/chat/context-limits', () => ({
  getContextLimit: vi.fn(() => undefined),
  setContextLimit: vi.fn(),
  resolveContextWindow: vi.fn(() => undefined),
}))

vi.mock('../../src/main/chat/model-meta', () => ({
  catalogProviderForBaseURL: vi.fn(() => null),
  composeEffectiveMeta: vi.fn(() => null),
  getModelMeta: vi.fn(() => Promise.resolve(null)),
  getProviderModelMeta: vi.fn(() => Promise.resolve(null)),
  filterChatModels: vi.fn((models: string[]) => models),
}))

vi.mock('../../src/main/chat/provider', () => ({
  ChatConfigError: class ChatConfigError extends Error {},
  invalidateProvider: vi.fn(),
  resolveChatHarnessMetadata: vi.fn(() => ({ harnessProfile: 'legacy', capabilities: {} })),
  resolveLanguageModel: vi.fn(),
}))

vi.mock('../../src/main/chat/mcp', () => ({
  listMcpServers: vi.fn(() => []),
  listRuntimeMcpServers: vi.fn(() => []),
}))

vi.mock('../../src/main/plugins/runtime', async (original) => ({
  ...(await original<typeof import('../../src/main/plugins/runtime')>()),
  listPluginHooks: () => [],
}))

import {
  getChatPermissionBroker,
  registerChatIpc,
  replyChatPermission,
  startConversationDispatchTurn,
  startConversationPeerTurn,
} from '../../src/main/chat/service'
import { clearAllChatSubscriptions, subscribeChatStream } from '../../src/main/chat/stream-subscribers'
import { __resetCwdActivityForTests } from '../../src/main/cwd-activity-coordinator'

const wc = { isDestroyed: vi.fn(() => false), send: vi.fn() }
let cwd = ''

const doneCount = () =>
  wc.send.mock.calls.filter(([, payload]) => (payload as { kind?: string } | undefined)?.kind === 'done').length

describe('Maestro worker provenance on chat service status emissions', () => {
  const emitted: Array<[string, string, { silent?: boolean; maestroWorker?: boolean } | undefined]> = []
  let handlers: Map<string, (...args: any[]) => unknown>

  beforeEach(() => {
    vi.clearAllMocks()
    emitted.length = 0
    __resetCwdActivityForTests()
    cwd = mkdtempSync(path.join(os.tmpdir(), 'maestro-worker-status-'))
    h.getMainWebContents.mockReturnValue(wc)
    h.getConversation.mockImplementation((id: string) => {
      if (id === 'orch-maestro') {
        return { id, scope: 'project', experience: 'maestro', cwd, workspaceId: 'ws-1' }
      }
      if (id === 'root-standard') {
        return { id, scope: 'project', experience: 'standard', cwd, workspaceId: 'ws-1' }
      }
      return { id, scope: 'project', experience: 'standard', cwd, workspaceId: 'ws-1' }
    })
    h.getConvUiPrefs.mockReturnValue({
      chat: { providerId: 'provider-1', modelId: 'model-1', mode: 'agent', permMode: 'ask' },
    })
    h.getAppFlag.mockImplementation((_key: string, fallback: boolean) => fallback)
    h.getAppSetting.mockReturnValue(null)
    h.listConversationContextMessages.mockReturnValue([])
    h.runChat.mockResolvedValue({ planSubmitted: false })

    handlers = new Map()
    registerChatIpc({
      mhandle: (channel, fn) => void handlers.set(channel, fn),
      mon: vi.fn(),
      emitStatus: (conversationId, status, opts) => {
        emitted.push([conversationId, status, opts])
      },
    })
    subscribeChatStream(wc as never, 'worker-1')
    subscribeChatStream(wc as never, 'std-child-1')
  })

  afterEach(() => {
    clearAllChatSubscriptions()
    rmSync(cwd, { recursive: true, force: true })
  })

  it('tags Maestro dispatch, permission prompt/resolution, and Maestro peer follow-up turns as maestroWorker, while manual user turns and Standard dispatches are untagged', async () => {
    // 1. Maestro initial dispatch turn that hits a permission prompt and resumes.
    h.runChat.mockImplementationOnce(async () => {
      const broker = getChatPermissionBroker()
      const decisionPromise = broker.assertDecision({
        conversationId: 'worker-1',
        projectId: 'ws-1',
        action: 'bash',
        resources: ['npm test'],
        save: ['npm test'],
        toolName: 'bash',
        title: 'Run tests',
        preview: 'npm test',
      })
      const [pending] = broker.pendingFor('worker-1')
      expect(pending).toBeDefined()
      replyChatPermission(pending.id, 'once')
      await decisionPromise
      return { planSubmitted: false }
    })

    const before1 = doneCount()
    const r1 = await startConversationDispatchTurn({
      conversationId: 'worker-1',
      prompt: 'implement API',
      dispatchId: 'disp-1',
      sourceConversationId: 'orch-maestro',
      visible: true,
    })
    expect(r1).toEqual({ ok: true })
    await vi.waitFor(() => expect(doneCount()).toBe(before1 + 1), { timeout: 10_000 })

    expect(emitted).toEqual([
      ['worker-1', 'working', { maestroWorker: true }],
      ['worker-1', 'waiting', { maestroWorker: true }],
      ['worker-1', 'working', { maestroWorker: true }],
      ['worker-1', 'ready', { maestroWorker: true }],
    ])

    // 2. Manual user message in the same worker conversation is NOT tagged as maestroWorker.
    emitted.length = 0
    const before2 = doneCount()
    const r2 = (await handlers.get('chat:send')?.(
      { sender: wc },
      { conversationId: 'worker-1', text: 'quick check' }
    )) as {
      ok: boolean
    }
    expect(r2.ok).toBe(true)
    await vi.waitFor(() => expect(doneCount()).toBe(before2 + 1), { timeout: 10_000 })

    expect(emitted).toEqual([
      ['worker-1', 'working', undefined],
      ['worker-1', 'ready', undefined],
    ])

    // 3. Orchestrator resumes operating the worker via peer message -> tagged as maestroWorker again.
    emitted.length = 0
    const before3 = doneCount()
    const r3 = await startConversationPeerTurn({
      conversationId: 'worker-1',
      messageId: 'msg-1',
      fromConversationId: 'orch-maestro',
      fromConversationName: 'Maestro',
      kind: 'message',
      body: 'please fix lint',
      hop: 1,
      reportBack: true,
    })
    expect(r3).toEqual({ ok: true })
    await vi.waitFor(() => expect(doneCount()).toBe(before3 + 1), { timeout: 10_000 })

    expect(emitted).toEqual([
      ['worker-1', 'working', { maestroWorker: true }],
      ['worker-1', 'ready', { maestroWorker: true }],
    ])

    // 4. Standard (non-Maestro) dispatch is NOT tagged as maestroWorker.
    emitted.length = 0
    const before4 = doneCount()
    const r4 = await startConversationDispatchTurn({
      conversationId: 'std-child-1',
      prompt: 'do standard task',
      dispatchId: 'disp-2',
      sourceConversationId: 'root-standard',
      visible: true,
    })
    expect(r4).toEqual({ ok: true })
    await vi.waitFor(() => expect(doneCount()).toBe(before4 + 1), { timeout: 10_000 })

    expect(emitted).toEqual([
      ['std-child-1', 'working', undefined],
      ['std-child-1', 'ready', undefined],
    ])
  })
})
