import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type {
  ChatContextProjection,
  ChatContextSnapshot,
  ChatHistoryStats,
  ChatMessage,
  ChatSubscriptionAuthStatus,
} from '../../src/shared/chat'

const h = vi.hoisted(() => {
  const calls: string[] = []
  const managers = new Map<string | null, ReturnType<typeof makeManager>>()
  const MODELS = [
    {
      id: 'gemini-3.1-pro',
      displayName: 'Gemini 3.1 Pro',
      efforts: { high: 'gemini-pro-agent', low: 'gemini-3.1-pro-low' },
      defaultEffort: 'high',
    },
    {
      id: 'gemini-3.8-flash',
      displayName: 'Gemini 3.8 Flash',
      efforts: { high: 'gemini-3.8-flash-high' },
      defaultEffort: 'high',
    },
  ]
  function makeManager(accountId: string | null) {
    const listeners = new Set<() => void>()
    const state = { authenticated: true, fingerprint: `project:${accountId}` as string | null, epoch: 1 }
    return {
      accountId,
      state,
      getStatus: vi.fn(
        (): ChatSubscriptionAuthStatus =>
          state.authenticated
            ? { state: 'signed-in', authenticated: true }
            : { state: 'signed-out', authenticated: false }
      ),
      getAccountIdentity: vi.fn(() => ({
        fingerprint: state.authenticated ? state.fingerprint : null,
        epoch: state.epoch,
      })),
      assertAccountIdentity: vi.fn(),
      listModels: vi.fn(async () => MODELS),
      readUsage: vi.fn(
        async (): Promise<Array<Record<string, unknown>> | null> => [
          {
            id: 'gemini-models-weekly-limit',
            kind: 'weekly-model',
            usedPercent: 9,
            resetsAt: null,
            durationMins: 10_080,
            label: 'Gemini Models',
          },
        ]
      ),
      login: vi.fn(async (_signal: AbortSignal, _onUrl: unknown, _onManual: AntigravityManualLogin) => {
        calls.push(`login:${accountId}`)
        state.authenticated = true
        return { ok: true, status: { state: 'signed-in', authenticated: true } }
      }),
      cancelLogin: vi.fn(),
      logout: vi.fn(async () => {
        state.authenticated = false
      }),
      onAuthChanged: vi.fn((listener: () => void) => {
        listeners.add(listener)
        return () => listeners.delete(listener)
      }),
      closeSessions: vi.fn(async () => {}),
      dropLiveSession: vi.fn(),
      deleteSession: vi.fn(async () => {}),
      dispose: vi.fn(async () => {}),
    }
  }
  const managerFor = vi.fn((id: string | null = null) => {
    let manager = managers.get(id)
    if (!manager) {
      manager = makeManager(id)
      managers.set(id, manager)
    }
    return manager
  })
  return {
    calls,
    managers,
    managerFor,
    run: vi.fn<(opts: any) => Promise<{ planSubmitted: boolean; sessionId: string | null }>>(async () => ({
      planSubmitted: false,
      sessionId: null,
    })),
    ensure: vi.fn(async (id: string) => {
      calls.push(`ensure:${id}`)
      return { id, state: 'ready', path: '/managed' }
    }),
    genericRun: vi.fn(),
    send: vi.fn(),
    summarize: vi.fn(async () => ({ text: 'Gemini summary' })),
    generateText: vi.fn(),
    resolveLanguageModel: vi.fn(async () => ({ modelId: 'synthetic-model' })),
    byokProviderIds: new Set<string>(),
  }
})

vi.mock('ai', async (importOriginal) => ({
  ...(await importOriginal<typeof import('ai')>()),
  generateText: h.generateText,
}))
vi.mock('../../src/main/chat/provider', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/chat/provider')>()),
  resolveLanguageModel: h.resolveLanguageModel,
}))
vi.mock('../../src/main/chat/credentials', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/chat/credentials')>()
  return {
    ...actual,
    hasApiKey: (providerId: string) => h.byokProviderIds.has(providerId) || actual.hasApiKey(providerId),
    getApiKey: (providerId: string) =>
      h.byokProviderIds.has(providerId) ? 'synthetic-key' : actual.getApiKey(providerId),
  }
})

vi.mock('../../src/main/chat/antigravity-subscription/manager', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/chat/antigravity-subscription/manager')>()),
  getAntigravitySubscriptionManager: h.managerFor,
  listAntigravitySubscriptionManagers: () => [...h.managers.values()],
  disposeAntigravitySubscriptionManager: vi.fn(async () => {}),
  disposeAllAntigravitySubscriptionManagers: vi.fn(async () => {}),
}))
vi.mock('../../src/main/chat/antigravity-subscription/runner', () => ({ runAntigravitySubscriptionChat: h.run }))
vi.mock('../../src/main/chat/antigravity-subscription/isolated-prompt', () => ({
  runAntigravityIsolatedPrompt: vi.fn(),
  summarizeWithAntigravityRuntime: h.summarize,
}))
vi.mock('../../src/main/runtime-assets/app-service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/runtime-assets/app-service')>()),
  ensureRuntimeAsset: h.ensure,
}))
vi.mock('../../src/main/window-ipc', () => ({ getMainWebContents: () => ({ isDestroyed: () => false, send: h.send }) }))
vi.mock('../../src/main/chat/runner', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/chat/runner')>()),
  runChat: h.genericRun,
}))

import {
  getAntigravitySessionBinding,
  putAntigravitySessionBinding,
} from '../../src/main/chat/antigravity-subscription/session-store'
import {
  ANTIGRAVITY_PROMPT_TEXT_MAX_BYTES,
  antigravityIsolatedPromptText,
} from '../../src/main/chat/antigravity-subscription/prompt-limit'
import { addProvider, addSubscriptionAccount, subscriptionProviderIdFor } from '../../src/main/chat/catalog'
import { type ChatIpcDeps, registerChatIpc } from '../../src/main/chat/service'
import {
  chatHistoryStats,
  listChatMessages,
  listConversationContextMessages,
  upsertChatMessage,
} from '../../src/main/chat/chat-store'
import { clearCompactionSummarizer, setCompactionSummarizer } from '../../src/main/chat/compaction-summarizer'
import { setContextLimit } from '../../src/main/chat/context-limits'
import { estimateNativeSeedContextTokens } from '../../src/main/chat/portable-context'
import { patchConvUiPrefs } from '../../src/main/store'
import { registerRemoteUiTarget } from '../../src/main/remote-ui-targets'
import type { AntigravityManualLogin } from '../../src/main/chat/antigravity-subscription/manual-login'
import { closeDb, freshDb } from '../helpers/db'
import { makeConversation, makeWorkspace } from '../helpers/factories'

function register() {
  const handlers = new Map<string, (...args: any[]) => any>()
  registerChatIpc({
    mhandle: (name, fn) => {
      handlers.set(name, fn)
    },
    mon: vi.fn(),
    emitStatus: vi.fn(),
  } as ChatIpcDeps)
  return handlers
}

beforeEach(() => {
  freshDb()
  vi.clearAllMocks()
  h.calls.length = 0
  h.managers.clear()
  delete process.env.MAESTRLY_ANTIGRAVITY_ACP_DIR
})
afterEach(() => closeDb())

describe('Google AI subscription service', () => {
  it('reports the status of the requested account and rejects malformed account ids', async () => {
    const handlers = register()
    const account = addSubscriptionAccount('antigravity-subscription', 'Work')
    h.managerFor(account.id).state.authenticated = false
    await expect(handlers.get('chat:antigravity-subscription:status')!({}, {})).resolves.toEqual({
      state: 'signed-in',
      authenticated: true,
    })
    await expect(handlers.get('chat:antigravity-subscription:status')!({}, { accountId: account.id })).resolves.toEqual(
      { state: 'signed-out', authenticated: false, accountId: account.id }
    )
    const wrong = addSubscriptionAccount('cursor-subscription', 'Other provider')
    h.managerFor.mockClear()
    for (const accountId of ['', false, 123, {}, '../escape', wrong.id]) {
      await expect(handlers.get('chat:antigravity-subscription:login')!({}, { accountId })).resolves.toMatchObject({
        ok: false,
      })
      await expect(
        handlers.get('chat:antigravity-subscription:submit-code')!({}, { accountId, code: 'fixture' })
      ).resolves.toEqual({ ok: false, error: 'unknown-account' })
      await expect(handlers.get('chat:antigravity-subscription:logout')!({}, { accountId })).resolves.toMatchObject({
        ok: false,
      })
    }
    expect(h.managerFor).not.toHaveBeenCalled()
  })

  it('relays a manual sign-in to a remote main and submits only to the requested account', async () => {
    const handlers = register()
    const accountId = addSubscriptionAccount('antigravity-subscription', 'Work').id
    const sender = { id: -123, isDestroyed: () => false, send: vi.fn() }
    const unregister = registerRemoteUiTarget(sender, { role: 'main' })
    const url =
      'https://accounts.google.com/o/oauth2/auth?redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback'
    const submit = handlers.get('chat:antigravity-subscription:submit-code')!
    let finish!: () => void
    const done = new Promise<void>((resolve) => {
      finish = resolve
    })
    h.managerFor(accountId).login.mockImplementationOnce(async (_signal, _onUrl, onManual) => {
      onManual(url, (input) => input === '4/fixture')
      await done
      return { ok: true, status: { state: 'signed-in', authenticated: true } }
    })
    try {
      await handlers.get('chat:antigravity-subscription:login')!({ sender }, { accountId })
      await vi.waitFor(() =>
        expect(sender.send).toHaveBeenCalledWith(
          'chat:antigravity-subscription:auth-changed',
          expect.objectContaining({ accountId, manualUrl: url })
        )
      )
      await expect(submit({ sender }, { code: '4/fixture' })).resolves.toEqual({ ok: false, error: 'not-waiting' })
      await expect(submit({ sender }, { accountId, code: 42 })).resolves.toEqual({ ok: false, error: 'invalid-code' })
      await expect(submit({ sender }, { accountId, code: '4/fixture' })).resolves.toEqual({ ok: true })
      expect(JSON.stringify(sender.send.mock.calls)).not.toContain('4/fixture')
    } finally {
      finish()
      unregister()
    }
  })

  it('installs the ACP server before signing in and broadcasts the result', async () => {
    const handlers = register()
    h.managerFor(null).state.authenticated = false
    await expect(handlers.get('chat:antigravity-subscription:login')!({}, {})).resolves.toEqual({
      ok: true,
      status: { state: 'signing-in', authenticated: false },
    })
    await vi.waitFor(() => expect(h.calls).toEqual(['ensure:antigravity-acp-runtime', 'login:null']))
    await vi.waitFor(() =>
      expect(h.send).toHaveBeenCalledWith(
        'chat:antigravity-subscription:auth-changed',
        expect.objectContaining({ state: 'signed-in', authenticated: true })
      )
    )
    expect(h.send).toHaveBeenCalledWith(
      'chat:antigravity-subscription:auth-changed',
      expect.objectContaining({ state: 'signing-in' })
    )
  })

  it('signs out and forgets only that account sessions', async () => {
    const handlers = register()
    const account = addSubscriptionAccount('antigravity-subscription', 'Work')
    const workspace = makeWorkspace()
    const own = makeConversation(workspace.id)
    const other = makeConversation(workspace.id)
    const bind = (conversationId: string, accountId: string | null) =>
      putAntigravitySessionBinding({
        conversationId,
        accountId,
        accountFingerprint: 'project:x',
        sessionId: `s-${conversationId}`,
        modelValue: 'gemini-pro-agent',
        toolSignature: 't',
        instructionHash: 'i',
        lastMessageId: null,
      })
    bind(own.id, account.id)
    bind(other.id, null)
    await expect(
      handlers.get('chat:antigravity-subscription:logout')!({}, { accountId: account.id })
    ).resolves.toMatchObject({ ok: true, status: { authenticated: false } })
    expect(h.managerFor(account.id).logout).toHaveBeenCalledTimes(1)
    expect(getAntigravitySessionBinding(own.id)).toBeUndefined()
    expect(getAntigravitySessionBinding(other.id)).toBeDefined()
  })

  it('routes a turn through Antigravity with the admitted identity and effort, and aborts it on logout', async () => {
    const account = addSubscriptionAccount('antigravity-subscription', 'Work')
    const conv = makeConversation(makeWorkspace().id)
    patchConvUiPrefs(conv.id, {
      chat: {
        providerId: subscriptionProviderIdFor('antigravity-subscription', account.id),
        modelId: 'gemini-3.1-pro',
        reasoning: 'low',
        permMode: 'ask',
        mode: 'agent',
      },
    })
    h.run.mockImplementationOnce(
      (opts) =>
        new Promise((_resolve, reject) => {
          opts.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
        })
    )
    const handlers = register()
    const sender = { isDestroyed: () => false, send: h.send }
    await expect(handlers.get('chat:send')!({ sender }, { conversationId: conv.id, text: 'Hi' })).resolves.toEqual({
      ok: true,
    })
    await vi.waitFor(() => expect(h.run).toHaveBeenCalledTimes(1))
    const args = h.run.mock.calls[0][0]
    expect(args.reasoningEffort).toBe('low')
    expect(args.accountIdentity).toEqual({ fingerprint: `project:${account.id}`, epoch: 1 })
    expect(args.manager).toBe(h.managerFor(account.id))
    expect(args.harness).toBeDefined()
    expect(args.permMode).toBe('ask')
    expect(args.canPersistSession()).toBe(true)
    expect(args.compactHistory).toEqual(expect.any(Function))
    expect(h.genericRun).not.toHaveBeenCalled()
    const manager = h.managerFor(account.id)
    manager.logout.mockImplementationOnce(async () => {
      expect(args.signal.aborted).toBe(true)
      expect(args.canPersistSession()).toBe(false)
    })
    await expect(
      handlers.get('chat:antigravity-subscription:logout')!({}, { accountId: account.id })
    ).resolves.toMatchObject({ ok: true })
  })

  describe('summary for a conversation that moves to Antigravity', () => {
    const antigravity = { providerId: 'builtin_antigravity_subscription', modelId: 'gemini-3.1-pro' }
    const summarySuccess = { text: 'Handoff summary', totalUsage: { inputTokens: 80, outputTokens: 16 } }

    /** One earlier exchange answered by `answeredBy`, then a turn on Antigravity whose runner needs a summary. */
    async function summarizeOnSend(
      answeredBy: { providerId: string; modelId: string },
      beforeSend: (conversationId: string) => void = () => {}
    ) {
      const conv = makeConversation(makeWorkspace().id)
      beforeSend(conv.id)
      patchConvUiPrefs(conv.id, { chat: { ...antigravity, reasoning: 'low' } })
      upsertChatMessage({
        id: 'earlier-user',
        conversationId: conv.id,
        role: 'user',
        parts: [{ type: 'text', id: 'u', text: 'Keep the public API stable. '.repeat(400) }],
        createdAt: 1,
      })
      upsertChatMessage({
        id: 'earlier-answer',
        conversationId: conv.id,
        role: 'assistant',
        parts: [{ type: 'text', id: 'a', text: 'Agreed; the API stays as it is.' }],
        model: answeredBy,
        createdAt: 2,
      })
      let summary: unknown
      h.run.mockImplementationOnce(async (opts) => {
        // The runner persists its own bubble before it asks for a summary.
        upsertChatMessage({
          id: 'live',
          conversationId: conv.id,
          role: 'assistant',
          parts: [],
          model: antigravity,
          createdAt: Date.now(),
        })
        summary = await opts.compactHistory()
        return { planSubmitted: false, sessionId: null }
      })
      const handlers = register()
      const sender = { isDestroyed: () => false, send: h.send }
      await expect(
        handlers.get('chat:send')!({ sender }, { conversationId: conv.id, text: 'Continue.' })
      ).resolves.toEqual({ ok: true })
      await vi.waitFor(() => expect(summary).toBeDefined(), { timeout: 10_000 })
      return { conversationId: conv.id, summary }
    }

    function byokModel(modelId = 'synthetic-model') {
      const provider = addProvider({ name: 'Synthetic', baseURL: 'https://provider.invalid/v1', kind: 'openai' })
      h.byokProviderIds.add(provider.id)
      return { providerId: provider.id, modelId }
    }

    afterEach(() => h.byokProviderIds.clear())

    it('is written by the model of the last answer when it came from another provider', async () => {
      const previous = byokModel()
      h.generateText.mockResolvedValue(summarySuccess)
      const { conversationId, summary } = await summarizeOnSend(previous)
      expect(summary).toMatchObject({ summary: expect.stringContaining('Handoff summary') })
      expect(h.resolveLanguageModel).toHaveBeenCalledWith(previous.providerId, previous.modelId)
      expect(h.summarize).not.toHaveBeenCalled()
      expect(
        chatHistoryStats(conversationId).perModel.find((item) => item.providerId === previous.providerId)?.input
      ).toBeGreaterThan(0)
    })

    it('falls back to Antigravity when the previous model cannot summarize', async () => {
      const previous = byokModel()
      h.generateText.mockRejectedValue(new Error('Synthetic quota exhausted'))
      const { summary } = await summarizeOnSend(previous)
      expect(h.generateText).toHaveBeenCalled()
      expect(h.summarize).toHaveBeenCalled()
      expect(summary).toMatchObject({ summary: expect.stringContaining('Gemini summary') })
    })

    it('stays on Antigravity when the last answer was already its own', async () => {
      const { summary } = await summarizeOnSend(antigravity)
      expect(h.generateText).not.toHaveBeenCalled()
      expect(h.summarize).toHaveBeenCalled()
      expect(summary).toMatchObject({ summary: expect.stringContaining('Gemini summary') })
    })

    it("leaves the choice to a bot's compaction model", async () => {
      const previous = byokModel()
      const bot = { ...previous, modelId: 'synthetic-helper' }
      h.generateText.mockResolvedValue(summarySuccess)
      let conversationId = ''
      try {
        ;({ conversationId } = await summarizeOnSend(previous, (id) => {
          conversationId = id
          setCompactionSummarizer(id, () => ({ ...bot, effort: '', fastMode: false }))
        }))
      } finally {
        clearCompactionSummarizer(conversationId)
      }
      expect(h.resolveLanguageModel).toHaveBeenCalledWith(bot.providerId, bot.modelId)
      expect(h.resolveLanguageModel).not.toHaveBeenCalledWith(previous.providerId, previous.modelId)
      for (const [options] of h.generateText.mock.calls)
        expect((options as { system?: string }).system).not.toContain('handed to a different model')
    })
  })

  it('refuses to send when the account is signed out', async () => {
    const conv = makeConversation(makeWorkspace().id)
    patchConvUiPrefs(conv.id, { chat: { providerId: 'builtin_antigravity_subscription', modelId: 'gemini-3.1-pro' } })
    h.managerFor(null).state.authenticated = false
    const handlers = register()
    const sender = { isDestroyed: () => false, send: h.send }
    await expect(handlers.get('chat:send')!({ sender }, { conversationId: conv.id, text: 'Hi' })).resolves.toEqual({
      ok: false,
      error: 'no-key',
    })
    expect(h.run).not.toHaveBeenCalled()
  })

  it('reports the quota the runtime publishes, and unsupported when it publishes none', async () => {
    const handlers = register()
    await expect(
      handlers.get('chat:subscription-usage')!({}, { providerKind: 'antigravity-subscription', force: true })
    ).resolves.toMatchObject({
      state: 'ready',
      providerKind: 'antigravity-subscription',
      accountId: null,
      windows: [{ id: 'gemini-models-weekly-limit', usedPercent: 9 }],
    })
    expect(h.managerFor(null).readUsage).toHaveBeenCalledWith(true)
    h.managerFor(null).readUsage.mockResolvedValueOnce(null)
    await expect(
      handlers.get('chat:subscription-usage')!({}, { providerKind: 'antigravity-subscription' })
    ).resolves.toMatchObject({ state: 'unsupported', providerKind: 'antigravity-subscription' })
  })

  it('validates a picked model against the cached catalog instead of forcing a new server session', async () => {
    const handlers = register()
    const conv = makeConversation(makeWorkspace().id)
    const manager = h.managerFor(null)
    const selection = { providerId: 'builtin_antigravity_subscription', modelId: 'gemini-3.1-pro' }
    await expect(
      Promise.all([
        handlers.get('chat:set-selection')!({}, conv.id, selection),
        handlers.get('chat:set-default')!({}, selection),
      ])
    ).resolves.toEqual([{ ok: true }, { ok: true }])
    expect(manager.listModels).toHaveBeenCalledTimes(2)
    for (const call of manager.listModels.mock.calls as unknown[][]) expect(call[0]).toBeFalsy()
    await expect(
      handlers.get('chat:set-selection')!({}, conv.id, { ...selection, modelId: 'gemini-unknown' })
    ).resolves.toEqual({ ok: false, error: 'no-model' })
  })

  it('lists the account models for the picker, and none while signed out', async () => {
    const handlers = register()
    await expect(handlers.get('chat:models')!({}, 'builtin_antigravity_subscription')).resolves.toEqual([
      'gemini-3.1-pro',
      'gemini-3.8-flash',
    ])
    h.managerFor(null).state.authenticated = false
    await expect(handlers.get('chat:models')!({}, 'builtin_antigravity_subscription', true)).resolves.toEqual([])
  })

  it('compacts through Antigravity and retires the old ACP session', async () => {
    const conv = makeConversation(makeWorkspace().id)
    patchConvUiPrefs(conv.id, {
      chat: { providerId: 'builtin_antigravity_subscription', modelId: 'gemini-3.1-pro', reasoning: 'low' },
    })
    upsertChatMessage({
      id: 'agy-user',
      conversationId: conv.id,
      role: 'user',
      parts: [{ type: 'text', id: 'u', text: 'Implement the feature.' }],
      createdAt: 1,
    })
    upsertChatMessage({
      id: 'agy-answer',
      conversationId: conv.id,
      role: 'assistant',
      parts: [{ type: 'text', id: 'a', text: 'Work completed.' }],
      model: { providerId: 'builtin_antigravity_subscription', modelId: 'gemini-3.1-pro' },
      createdAt: 2,
    })
    putAntigravitySessionBinding({
      conversationId: conv.id,
      accountId: null,
      accountFingerprint: 'project:null',
      sessionId: 'old-session',
      modelValue: 'gemini-3.1-pro-low',
      toolSignature: 't',
      instructionHash: 'i',
      lastMessageId: 'agy-answer',
    })
    const handlers = register()
    await expect(handlers.get('chat:compact')!({}, conv.id)).resolves.toMatchObject({
      ok: true,
      summary: 'Gemini summary',
    })
    expect(h.summarize).toHaveBeenCalledWith(
      expect.objectContaining({
        modelId: 'gemini-3.1-pro',
        reasoningEffort: 'low',
        accountIdentity: { fingerprint: 'project:null', epoch: 1 },
      })
    )
    expect(h.managerFor(null).deleteSession).toHaveBeenCalledWith('old-session')
    expect(getAntigravitySessionBinding(conv.id)).toBeUndefined()
    expect(listChatMessages(conv.id).at(-1)?.parts).toContainEqual(
      expect.objectContaining({ type: 'compaction', text: 'Gemini summary' })
    )
  })

  it('summarizes a long history in stages that each fit the Antigravity prompt limit', async () => {
    const conv = makeConversation(makeWorkspace().id)
    patchConvUiPrefs(conv.id, {
      chat: { providerId: 'builtin_antigravity_subscription', modelId: 'gemini-3.1-pro', reasoning: 'low' },
    })
    upsertChatMessage({
      id: 'agy-user',
      conversationId: conv.id,
      role: 'user',
      parts: [{ type: 'text', id: 'u', text: 'Investigate the failure.' }],
      createdAt: 1,
    })
    upsertChatMessage({
      id: 'agy-answer',
      conversationId: conv.id,
      role: 'assistant',
      parts: [{ type: 'text', id: 'a', text: 'tool output line\n'.repeat(30_000) }],
      model: { providerId: 'builtin_antigravity_subscription', modelId: 'gemini-3.1-pro' },
      createdAt: 2,
    })
    const handlers = register()
    await expect(handlers.get('chat:compact')!({}, conv.id)).resolves.toMatchObject({ ok: true })
    const stages = h.summarize.mock.calls.map((call) => (call as unknown[])[0] as { system: string; prompt: string })
    expect(stages.length).toBeGreaterThan(2)
    for (const stage of stages) {
      expect(Buffer.byteLength(antigravityIsolatedPromptText(stage.system, stage.prompt), 'utf8')).toBeLessThanOrEqual(
        ANTIGRAVITY_PROMPT_TEXT_MAX_BYTES
      )
    }
  })
})

describe('Google AI context projection', () => {
  const selection = { providerId: 'builtin_antigravity_subscription', modelId: 'gemini-3.1-pro' }
  const measured = (patch: Partial<ChatContextSnapshot> = {}): ChatContextSnapshot => ({
    usedTokens: 24_310,
    modelContextWindow: 1_048_576,
    model: selection,
    quality: 'measured',
    observedAt: 3,
    sequence: 2,
    ...patch,
  })

  function seed(answer: Partial<ChatMessage> = {}, earlier: (conversationId: string) => void = () => {}): string {
    const conv = makeConversation(makeWorkspace().id)
    patchConvUiPrefs(conv.id, { chat: { ...selection } })
    earlier(conv.id)
    upsertChatMessage({
      id: `${conv.id}-user`,
      conversationId: conv.id,
      role: 'user',
      parts: [{ type: 'text', id: 'u', text: 'Run two commands and save their output.' }],
      createdAt: 1,
    })
    upsertChatMessage({
      id: `${conv.id}-answer`,
      conversationId: conv.id,
      role: 'assistant',
      parts: [{ type: 'text', id: 'a', text: 'Saved to /tmp/out.txt.' }],
      model: selection,
      createdAt: 2,
      ...answer,
    })
    putAntigravitySessionBinding({
      conversationId: conv.id,
      accountId: null,
      accountFingerprint: 'project:null',
      sessionId: 'session',
      modelValue: 'gemini-pro-agent',
      toolSignature: 't',
      instructionHash: 'i',
      lastMessageId: `${conv.id}-answer`,
    })
    return conv.id
  }
  const projection = async (conversationId: string): Promise<ChatContextProjection | undefined> =>
    ((await register().get('chat:history:stats')!({}, conversationId)) as ChatHistoryStats).contextProjection

  it('uses the runtime-reported occupancy on a reusable session and reflects manual context limits', async () => {
    const withUsage = seed({
      usage: {
        usageVersion: 2,
        input: 420_000,
        output: 4_000,
        contextInput: 160_050,
        modelContextWindow: 1_048_576,
      },
      contextSnapshot: measured({ usedTokens: 155_000, modelContextWindow: 300_000 }),
    })
    expect(await projection(withUsage)).toEqual({
      usedTokens: 160_050,
      source: 'runtime-usage',
      quality: 'measured',
      modelContextWindow: 1_048_576,
    })

    // Adding a manual limit caps the projected window; clearing it restores the server ceiling.
    setContextLimit(selection.providerId, selection.modelId, 300_000)
    expect(await projection(withUsage)).toMatchObject({
      usedTokens: 160_050,
      source: 'runtime-usage',
      quality: 'measured',
      modelContextWindow: 300_000,
    })
    setContextLimit(selection.providerId, selection.modelId, null)
    expect(await projection(withUsage)).toMatchObject({
      usedTokens: 160_050,
      modelContextWindow: 1_048_576,
    })

    // Falls back to a measured contextSnapshot when prompt usage was not recorded (e.g. acknowledged cancel).
    const snapshotOnly = seed({ contextSnapshot: measured({ usedTokens: 160_050 }) })
    expect(await projection(snapshotOnly)).toEqual({
      usedTokens: 160_050,
      source: 'runtime-usage',
      quality: 'measured',
      modelContextWindow: 1_048_576,
    })
  })

  it('reports unknown occupancy when the server measured none, instead of the transcript size', async () => {
    const conversationId = seed()
    const reading = await projection(conversationId)
    expect(reading).toMatchObject({ source: 'portable-transcript', quality: 'estimated', occupancyUnknown: true })
    expect(reading?.usedTokens).toBe(estimateNativeSeedContextTokens(listConversationContextMessages(conversationId)))
  })

  it('does not lend an earlier runtime’s usage to the Antigravity session', async () => {
    const conversationId = seed({}, (id) =>
      upsertChatMessage({
        id: `${id}-claude-answer`,
        conversationId: id,
        role: 'assistant',
        parts: [{ type: 'text', id: 'c', text: 'Earlier answer.' }],
        model: { providerId: 'builtin_claude_subscription', modelId: 'claude-opus' },
        usage: { usageVersion: 2, input: 90_000, output: 100, contextInput: 90_000, contextOutput: 100 },
        createdAt: 0,
      })
    )
    expect(await projection(conversationId)).toMatchObject({ occupancyUnknown: true, quality: 'estimated' })
  })

  it('treats a measurement as unknown once the session or the model no longer matches', async () => {
    const otherModel = seed({ contextSnapshot: measured({ model: { ...selection, modelId: 'gemini-3.8-flash' } }) })
    expect(await projection(otherModel)).toMatchObject({ occupancyUnknown: true })
    const retired = seed({ contextSnapshot: measured() })
    putAntigravitySessionBinding({ ...getAntigravitySessionBinding(retired)!, lastMessageId: 'another-message' })
    expect(await projection(retired)).toMatchObject({ occupancyUnknown: true })
  })

  describe('preflight compaction decisions', () => {
    const largeReadParts = (count: number): ChatMessage['parts'] =>
      Array.from({ length: count }, (_, index) => ({
        type: 'tool',
        id: `tool-${index}`,
        toolCallId: `call-${index}`,
        toolName: 'read',
        input: { path: `/repo/module-${index}.ts` },
        state: {
          status: 'completed',
          output: `export function reviewModule${index}() { return 'sample line'; }\n`.repeat(750),
        },
      })) as unknown as ChatMessage['parts']

    async function sendFollowUp(conversationId: string) {
      const handlers = register()
      const sender = { isDestroyed: () => false, send: h.send }
      await expect(
        handlers.get('chat:send')!({ sender }, { conversationId, text: 'Continue review.' })
      ).resolves.toEqual({ ok: true })
      await vi.waitFor(() => expect(h.run).toHaveBeenCalledTimes(1))
    }

    it('does not trigger premature preflight compaction when reported usage is far below the limit', async () => {
      setContextLimit(selection.providerId, selection.modelId, 300_000)
      // 20 large tool reads push the portable transcript estimate well over 280k (> 90% of 300k),
      // while Antigravity reported only 160,050 tokens (as observed in the long read-only review).
      const conversationId = seed({
        parts: largeReadParts(20),
        usage: {
          usageVersion: 2,
          input: 500_000,
          output: 3_000,
          contextInput: 160_050,
          modelContextWindow: 1_048_576,
        },
        contextSnapshot: measured({ usedTokens: 160_050, modelContextWindow: 300_000 }),
      })
      expect(estimateNativeSeedContextTokens(listConversationContextMessages(conversationId))).toBeGreaterThan(280_000)

      await sendFollowUp(conversationId)

      expect(h.summarize).not.toHaveBeenCalled()
      expect(getAntigravitySessionBinding(conversationId)).toBeDefined()
    })

    it('still triggers preflight compaction when reported usage approaches the real limit', async () => {
      setContextLimit(selection.providerId, selection.modelId, 300_000)
      const conversationId = seed({
        parts: largeReadParts(4),
        usage: {
          usageVersion: 2,
          input: 600_000,
          output: 3_000,
          contextInput: 265_000,
          modelContextWindow: 1_048_576,
        },
        contextSnapshot: measured({ usedTokens: 265_000, modelContextWindow: 300_000 }),
      })

      await sendFollowUp(conversationId)

      expect(h.summarize).toHaveBeenCalled()
    })

    it('compacts near the server-reported window even without catalog metadata or a manual limit', async () => {
      const conversationId = seed({
        parts: largeReadParts(4),
        usage: {
          usageVersion: 2,
          input: 1_400_000,
          output: 5_000,
          contextInput: 920_000,
          modelContextWindow: 1_048_576,
        },
        contextSnapshot: measured({ usedTokens: 920_000, modelContextWindow: 1_048_576 }),
      })

      await sendFollowUp(conversationId)

      expect(h.summarize).toHaveBeenCalled()
    })

    it('falls back to the conservative portable transcript estimate when runtime reports are missing', async () => {
      setContextLimit(selection.providerId, selection.modelId, 300_000)
      const conversationId = seed({
        parts: largeReadParts(20),
      })
      expect(estimateNativeSeedContextTokens(listConversationContextMessages(conversationId))).toBeGreaterThan(280_000)

      await sendFollowUp(conversationId)

      expect(h.summarize).toHaveBeenCalled()
    })
  })
})
