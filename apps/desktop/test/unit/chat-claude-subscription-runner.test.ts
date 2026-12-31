import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createHash } from 'node:crypto'
import type { ActiveSteering } from '../../src/main/chat/active-steering'
import type { SDKMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import type { ChatStreamEvent } from '../../src/shared/chat'
import type { ChatBehavior } from '../../src/shared/conversation-experience'

const h = vi.hoisted(() => ({
  stagePlan: vi.fn(),
  claudeManagers: new Map<string, unknown>(),
  listAgents: vi.fn(),
  resolveSubagentExecutionProfile: vi.fn(),
  runClaudeSubagent: vi.fn(),
  getCodexClient: vi.fn(),
  codexPreferredServiceTier: vi.fn(),
  codexStatusSnapshot: null as { authenticated: boolean } | null,
  codexSetServerRequestHandler: vi.fn(),
  codexOnNotification: vi.fn(),
  runCodexSubagent: vi.fn(),
  buildMcpTools: vi.fn(async () => ({ tools: {}, close: vi.fn(async () => {}) })),
  buildAppTools: vi.fn(async () => ({ tools: {}, close: vi.fn(async () => {}) })),
  gitEnvInfo: vi.fn(async () => null as { branch: string; dirty: boolean } | null),
  refreshContentionRetryDelay: vi.fn((attempt: number): number | null => (attempt < 3 ? 1 : null)),
}))

vi.mock('../../src/main/chat/claude-agent-sdk/errors', async (original) => ({
  ...(await original<typeof import('../../src/main/chat/claude-agent-sdk/errors')>()),
  // The errors tests cover the real schedule; turns here retry without waiting it out.
  claudeRefreshContentionRetryDelay: (attempt: number) => h.refreshContentionRetryDelay(attempt),
}))

vi.mock('../../src/main/plan-broker', () => ({
  stagePlan: h.stagePlan,
}))
vi.mock('../../src/main/chat/mcp', async (original) => ({
  ...(await original<typeof import('../../src/main/chat/mcp')>()),
  buildMcpTools: h.buildMcpTools,
  buildAppTools: h.buildAppTools,
}))
vi.mock('../../src/main/chat/skills', () => ({
  listSkills: vi.fn(async () => []),
  readSkillBody: vi.fn(async () => null),
}))
vi.mock('../../src/main/chat/agents', () => ({
  listAgents: h.listAgents,
}))
vi.mock('../../src/main/chat/subagent-execution-profile', () => ({
  resolveSubagentExecutionProfile: h.resolveSubagentExecutionProfile,
}))
vi.mock('../../src/main/chat/claude-agent-sdk/subagent-runner', () => ({
  runClaudeSubagent: h.runClaudeSubagent,
}))
vi.mock('../../src/main/chat/claude-agent-sdk/manager', async (original) => {
  const actual = await original<typeof import('../../src/main/chat/claude-agent-sdk/manager')>()
  return {
    ...actual,
    getClaudeSubscriptionManager: (accountId: string | null = null) =>
      h.claudeManagers.get(accountId ?? '') ?? actual.getClaudeSubscriptionManager(accountId),
  }
})
vi.mock('../../src/main/chat/codex-subscription/manager', () => ({
  getCodexSubscriptionManager: () => ({
    getClient: h.getCodexClient,
    preferredServiceTier: h.codexPreferredServiceTier,
    // Cached Codex authentication gates generate_image through the ChatGPT subscription.
    getStatusSnapshot: () => h.codexStatusSnapshot,
  }),
}))
vi.mock('../../src/main/chat/codex-subscription/subagent-runner', () => ({
  runCodexSubagent: h.runCodexSubagent,
}))
vi.mock('../../src/main/chat/project-context', () => ({
  buildProjectContext: vi.fn(async () => ''),
}))
vi.mock('../../src/main/git-service', () => ({
  gitEnvInfo: h.gitEnvInfo,
}))
vi.mock('../../src/main/chat/runner', async () => {
  const { renderDesignModePrompt } = await import('../../src/main/chat/design-mode-prompt')
  return {
    IN_TURN_COMPACT_RATIO: 0.9,
    SYSTEM_PROMPT: vi.fn(
      (_cwd: string, _appToolsEnabled: boolean, mode: ChatBehavior, _notes: boolean, profile?: { id: string } | null) =>
        [
          profile ? `Maestrly Fable system prompt ${profile.id}` : 'Maestrly system prompt',
          renderDesignModePrompt(mode),
        ]
          .filter(Boolean)
          .join('\n\n')
    ),
  }
})
vi.mock('../../src/main/chat/usage-diagnostics', () => ({
  recordModelCallUsage: vi.fn(),
}))

import {
  compactClaudeSession,
  inspectClaudeSessionCompatibility,
  runClaudeChat,
  type RunClaudeChatArgs,
} from '../../src/main/chat/claude-agent-sdk/runner'
import { setSubagentRouter } from '../../src/main/chat/subagent-route'
import type {
  ClaudeSubscriptionAccountIdentity,
  ClaudeSubscriptionManager,
} from '../../src/main/chat/claude-agent-sdk/manager'
import {
  getClaudeMessageMapping,
  getClaudeSessionBinding,
  putClaudeSessionBinding,
} from '../../src/main/chat/claude-agent-sdk/session-store'
import {
  deleteChatMessagesFrom,
  getMessageSeq,
  listChatMessages,
  upsertChatMessage,
} from '../../src/main/chat/chat-store'
import { closeDb, freshDb } from '../helpers/db'
import { makeConversation, makeWorkspace } from '../helpers/factories'
import { setConversationShellEnv } from '../../src/main/chat/conversation-env'
import type { ClaudeRuntimeTarget } from '../../src/main/chat/subscription-failover/claude-adapter'
import { harnessFor } from '../../src/main/chat/harness/execution'
import { harnessUltraGuidance } from '../../src/main/chat/harness/host-contracts'
import { commandShellEnvironment } from '../../src/main/chat/tools/command-shell'

const opusUltraGuidance = (mode: Parameters<typeof harnessUltraGuidance>[1]) =>
  harnessUltraGuidance(harnessFor('claude-subscription', 'claude-opus-5'), mode)!

const identity: ClaudeSubscriptionAccountIdentity = {
  fingerprint: 'sha256:claude-account',
  epoch: 2,
}

const intentionalPlanInterruptDiagnostic =
  'Claude Code returned an error result: [ede_diagnostic] result_type=user last_content_type=n/a stop_reason=null'

function resultMessage(sessionId = 'claude-session-1', withCost = true): SDKMessage {
  return {
    type: 'result',
    subtype: 'success',
    uuid: 'result-uuid',
    session_id: sessionId,
    duration_ms: 500,
    duration_api_ms: 450,
    is_error: false,
    num_turns: 2,
    result: '',
    stop_reason: 'end_turn',
    ...(withCost ? { total_cost_usd: 0.0123 } : {}),
    usage: {
      input_tokens: 120,
      output_tokens: 8,
      cache_creation_input_tokens: 10,
      cache_read_input_tokens: 40,
      server_tool_use: null,
      service_tier: null,
      cache_creation: null,
    },
    modelUsage: {
      'claude-sonnet': {
        inputTokens: 120,
        outputTokens: 8,
        cacheReadInputTokens: 40,
        cacheCreationInputTokens: 10,
        webSearchRequests: 0,
        costUSD: 0.0123,
        contextWindow: 200_000,
        maxOutputTokens: 32_000,
      },
    },
    permission_denials: [],
    user_message_uuid: 'sdk-user-uuid',
  } as unknown as SDKMessage
}

function errorResultMessage(errors: string[], sessionId = 'claude-session-1'): SDKMessage {
  return {
    ...resultMessage(sessionId),
    subtype: 'error_during_execution',
    is_error: true,
    stop_reason: null,
    errors,
  } as unknown as SDKMessage
}

class PlanQuery implements AsyncIterable<SDKMessage> {
  readonly close = vi.fn()
  readonly lifecycle: string[] = []
  private interrupted = false
  private iteratorFinished = false
  readonly interrupt = vi.fn(async () => {
    this.lifecycle.push('interrupt')
    this.interrupted = true
  })
  readonly getContextUsage = vi.fn(async () => {
    if (this.iteratorFinished) throw new Error('Claude transport already closed.')
    this.lifecycle.push('context')
    return {
      totalTokens: 420,
      maxTokens: 200_000,
      percentage: 0.21,
      model: this.options.model === 'claude-opus-5' ? 'claude-opus-5' : 'claude-sonnet',
    }
  })
  readonly initializationResult = vi.fn(async () => ({
    account: { apiProvider: 'firstParty' },
  }))

  constructor(
    private readonly options: Record<string, unknown>,
    private readonly emitToolResult = true,
    private readonly sessionId = 'claude-session-1',
    private readonly interruptErrorMessage: string | null = null,
    private readonly resultErrors: string[] | null = null
  ) {}

  async *[Symbol.asyncIterator](): AsyncIterator<SDKMessage> {
    try {
      yield {
        type: 'assistant',
        uuid: 'sdk-assistant-uuid',
        session_id: this.sessionId,
        parent_tool_use_id: null,
        message: {
          id: 'anthropic-assistant',
          type: 'message',
          role: 'assistant',
          model: this.options.model === 'claude-opus-5' ? 'claude-opus-5' : 'claude-sonnet',
          content: [
            {
              type: 'tool_use',
              id: 'tool-plan-1',
              name: 'mcp__maestrly__review_plan',
              input: { plan: '# Final plan', title: 'Ship Claude' },
            },
          ],
          stop_reason: 'tool_use',
          stop_sequence: null,
          usage: {
            input_tokens: 100,
            output_tokens: 4,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 20,
          },
        },
      } as unknown as SDKMessage

      const server = (this.options.mcpServers as Record<string, { instance: any }>).maestrly.instance
      const tool = server._registeredTools.review_plan
      const preToolUse = (
        this.options.hooks as {
          PreToolUse: Array<{
            hooks: Array<(input: unknown, toolUseId: string, options: { signal: AbortSignal }) => Promise<unknown>>
          }>
        }
      ).PreToolUse[0].hooks[0]
      await preToolUse(
        {
          hook_event_name: 'PreToolUse',
          tool_name: 'mcp__maestrly__review_plan',
          tool_input: { plan: '# Final plan', title: 'Ship Claude' },
          tool_use_id: 'tool-plan-1',
        },
        'tool-plan-1',
        { signal: new AbortController().signal }
      )
      const toolResult = await tool.handler({ plan: '# Final plan', title: 'Ship Claude' }, {})
      expect(toolResult).toMatchObject({
        content: [{ type: 'text', text: expect.any(String) }],
      })

      if (!this.emitToolResult) return
      yield {
        type: 'user',
        uuid: 'sdk-tool-result-uuid',
        session_id: this.sessionId,
        parent_tool_use_id: null,
        message: {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'tool-plan-1',
              content: 'Plan staged.',
              is_error: false,
            },
          ],
        },
      } as unknown as SDKMessage
      if (this.interruptErrorMessage) {
        while (!this.interrupted) await new Promise<void>((resolve) => setImmediate(resolve))
        throw new Error(this.interruptErrorMessage)
      }
      yield this.resultErrors ? errorResultMessage(this.resultErrors, this.sessionId) : resultMessage(this.sessionId)
    } finally {
      this.iteratorFinished = true
    }
  }
}

class FakeManager {
  readonly calls: Array<{ prompt: unknown; options?: Record<string, unknown> }> = []
  readonly assertAccountIdentity = vi.fn()
  readonly assertSubscriptionRuntimeAccount = vi.fn()
  readonly deleteManagedSession = vi.fn(async () => {})
  emitToolResult = true
  interruptErrorMessage: string | null = null
  resultErrors: string[] | null = null
  sessionIds: string[] = []
  query: PlanQuery | null = null

  createQuery(input: { prompt: unknown; options?: Record<string, unknown> }) {
    this.calls.push(input)
    const sessionId = this.sessionIds[this.calls.length - 1] ?? 'claude-session-1'
    this.query = new PlanQuery(
      input.options ?? {},
      this.emitToolResult,
      sessionId,
      this.interruptErrorMessage,
      this.resultErrors
    )
    return this.query
  }
}

const streamedApiMessageId = 'anthropic-streamed-response'
const streamedReasoning = 'I will respond briefly.'
const streamedText = 'Hello! How can I help with the project `my-web-page`?'

function partialMessage(
  uuid: string,
  event: Record<string, unknown>,
  parentToolUseId: string | null = null
): SDKMessage {
  return {
    type: 'stream_event',
    uuid,
    session_id: 'claude-stream-session',
    parent_tool_use_id: parentToolUseId,
    event,
  } as unknown as SDKMessage
}

function finalAssistant(uuid: string, content: Array<Record<string, unknown>>): SDKMessage {
  return {
    type: 'assistant',
    uuid,
    session_id: 'claude-stream-session',
    parent_tool_use_id: null,
    message: {
      id: streamedApiMessageId,
      type: 'message',
      role: 'assistant',
      model: 'claude-sonnet',
      content,
      stop_reason: 'end_turn',
      stop_sequence: null,
      usage: {
        input_tokens: 2,
        output_tokens: 12,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
      },
    },
  } as unknown as SDKMessage
}

class StreamingTextQuery implements AsyncIterable<SDKMessage> {
  readonly close = vi.fn()
  readonly interrupt = vi.fn(async () => {})
  readonly getContextUsage = vi.fn(async () => ({
    totalTokens: 100,
    maxTokens: 200_000,
    percentage: 0.05,
    model: 'claude-sonnet',
  }))
  readonly initializationResult = vi.fn(async () => ({
    account: { apiProvider: 'firstParty' },
  }))

  async *[Symbol.asyncIterator](): AsyncIterator<SDKMessage> {
    yield partialMessage('partial-message-start', {
      type: 'message_start',
      message: { id: streamedApiMessageId },
    })
    yield partialMessage(
      'nested-message-start',
      {
        type: 'message_start',
        message: { id: 'nested-api-message' },
      },
      'parent-tool-use'
    )
    yield partialMessage(
      'nested-text-delta',
      {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'text_delta', text: 'Must not leak into the parent response.' },
      },
      'parent-tool-use'
    )
    yield partialMessage('partial-thinking-start', {
      type: 'content_block_start',
      index: 0,
      content_block: { type: 'thinking', thinking: '' },
    })
    yield partialMessage('partial-thinking-delta', {
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'thinking_delta', thinking: streamedReasoning },
    })
    yield partialMessage('partial-thinking-stop', {
      type: 'content_block_stop',
      index: 0,
    })
    // The SDK emits normalized assistant envelopes while the raw API stream is
    // still active. Their UUIDs are unrelated to the UUIDs on stream_event.
    yield finalAssistant('final-thinking-envelope', [
      { type: 'thinking', thinking: streamedReasoning, signature: 'signed-thinking' },
    ])
    yield partialMessage('partial-text-start', {
      type: 'content_block_start',
      index: 1,
      content_block: { type: 'text', text: '' },
    })
    yield partialMessage('partial-text-delta-1', {
      type: 'content_block_delta',
      index: 1,
      delta: { type: 'text_delta', text: 'Hello! How can I help with the project `my-web-' },
    })
    yield partialMessage('partial-text-delta-2', {
      type: 'content_block_delta',
      index: 1,
      delta: { type: 'text_delta', text: 'page`?' },
    })
    yield partialMessage('partial-text-stop', {
      type: 'content_block_stop',
      index: 1,
    })
    yield finalAssistant('final-text-envelope', [{ type: 'text', text: streamedText }])
    yield partialMessage('partial-tool-start', {
      type: 'content_block_start',
      index: 2,
      content_block: {
        type: 'tool_use',
        id: 'streamed-tool-use',
        name: 'mcp__maestrly__read',
        input: {},
      },
    })
    yield partialMessage('partial-tool-delta-1', {
      type: 'content_block_delta',
      index: 2,
      delta: { type: 'input_json_delta', partial_json: '{"path":' },
    })
    yield partialMessage('partial-tool-delta-2', {
      type: 'content_block_delta',
      index: 2,
      delta: { type: 'input_json_delta', partial_json: '"/repo/README.md"}' },
    })
    yield partialMessage('partial-tool-stop', {
      type: 'content_block_stop',
      index: 2,
    })
    yield finalAssistant('final-tool-envelope', [
      {
        type: 'tool_use',
        id: 'streamed-tool-use',
        name: 'mcp__maestrly__read',
        input: { path: '/repo/README.md' },
      },
    ])
    yield partialMessage('partial-message-stop', { type: 'message_stop' })
    yield {
      type: 'user',
      uuid: 'streamed-tool-result',
      session_id: 'claude-stream-session',
      parent_tool_use_id: null,
      message: {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'streamed-tool-use',
            content: 'README contents',
            is_error: false,
          },
        ],
      },
    } as unknown as SDKMessage
    yield resultMessage('claude-stream-session')
  }
}

class StreamingTextManager {
  readonly calls: Array<{ prompt: unknown; options?: Record<string, unknown> }> = []
  readonly runtimeOptions: unknown[] = []
  readonly assertAccountIdentity = vi.fn()
  readonly assertSubscriptionRuntimeAccount = vi.fn()
  readonly deleteManagedSession = vi.fn(async () => {})
  readonly query = new StreamingTextQuery()

  createQuery(input: { prompt: unknown; options?: Record<string, unknown> }, runtimeOptions?: unknown) {
    this.calls.push(input)
    this.runtimeOptions.push(runtimeOptions)
    return this.query
  }
}

const expiredOAuthDiagnostic = 'OAuth token expired. Please run claude auth login.'

class AuthenticationErrorQuery implements AsyncIterable<SDKMessage> {
  readonly close = vi.fn()
  readonly interrupt = vi.fn(async () => {})
  readonly initializationResult = vi.fn(async () => ({
    account: { apiProvider: 'firstParty' },
  }))
  readonly getContextUsage = vi.fn(async () => ({
    totalTokens: 20,
    maxTokens: 200_000,
    percentage: 0.01,
    model: 'claude-sonnet',
  }))

  async *[Symbol.asyncIterator](): AsyncIterator<SDKMessage> {
    yield finalAssistant('oauth-error-assistant', [{ type: 'text', text: expiredOAuthDiagnostic }])
    yield errorResultMessage([expiredOAuthDiagnostic], 'claude-stream-session')
  }
}

class AuthenticationErrorManager {
  readonly assertAccountIdentity = vi.fn()
  readonly assertSubscriptionRuntimeAccount = vi.fn()
  readonly deleteManagedSession = vi.fn(async () => {})
  readonly requireAuthentication = vi.fn(() => true)
  readonly query = new AuthenticationErrorQuery()

  createQuery() {
    return this.query
  }
}

const refreshContentionDiagnostic =
  'Failed to refresh OAuth token: another Claude Code process is refreshing it or exited mid-refresh. This is usually transient; retry in a minute, and if it persists close other Claude Code processes or sign in again'

/** What Claude Code 2.1.284 streams when it cannot take the OAuth refresh lock: a synthetic error and an is_error result. */
function refreshContentionAttempt(sessionId: string): SDKMessage[] {
  const envelope = finalAssistant('contention-envelope', [
    { type: 'text', text: refreshContentionDiagnostic },
  ]) as unknown as { message: Record<string, unknown> }
  return [
    {
      ...envelope,
      session_id: sessionId,
      error: 'server_error',
      message: { ...envelope.message, id: 'contention-api-message' },
    } as unknown as SDKMessage,
    { ...resultMessage(sessionId), is_error: true, result: refreshContentionDiagnostic } as unknown as SDKMessage,
  ]
}

function answerAttempt(sessionId: string, uuid: string, text: string): SDKMessage[] {
  return [
    { ...finalAssistant(uuid, [{ type: 'text', text }]), session_id: sessionId } as SDKMessage,
    resultMessage(sessionId),
  ]
}

/** Streams one scripted attempt per query and records the user prompt each one received. */
class ScriptedAttemptsManager {
  readonly calls: Array<{ options?: Record<string, unknown> }> = []
  readonly prompts: string[] = []
  readonly assertAccountIdentity = vi.fn()
  readonly assertSubscriptionRuntimeAccount = vi.fn()
  readonly deleteManagedSession = vi.fn(async (_sessionId: string, _cwd: string) => {})
  readonly requireAuthentication = vi.fn(() => true)

  constructor(private readonly attempts: SDKMessage[][]) {}

  createQuery(input: { prompt: AsyncIterable<unknown>; options?: Record<string, unknown> }) {
    this.calls.push(input)
    const messages = this.attempts[this.calls.length - 1] ?? []
    const prompts = this.prompts
    return {
      close: vi.fn(),
      interrupt: vi.fn(async () => {}),
      initializationResult: vi.fn(async () => ({ account: { apiProvider: 'firstParty' } })),
      getContextUsage: vi.fn(async () => ({
        totalTokens: 100,
        maxTokens: 200_000,
        percentage: 0.05,
        model: 'claude-sonnet',
      })),
      async *[Symbol.asyncIterator]() {
        const prompt = await input.prompt[Symbol.asyncIterator]().next()
        prompts.push(JSON.stringify(prompt.value))
        yield* messages
      },
    }
  }
}

class ManagedTaskQuery implements AsyncIterable<SDKMessage> {
  readonly close = vi.fn()
  readonly interrupt = vi.fn(async () => {})
  readonly getContextUsage = vi.fn(async () => ({
    totalTokens: 640,
    maxTokens: 200_000,
    percentage: 0.32,
    model: 'claude-sonnet',
  }))
  readonly initializationResult = vi.fn(async () => ({
    account: { apiProvider: 'firstParty' },
  }))

  constructor(
    private readonly options: Record<string, unknown>,
    private readonly summarizeAfterResult = false,
    private readonly taskAgent = 'general-purpose',
    private readonly taskPrompt = 'Inspect the project.'
  ) {}

  async *[Symbol.asyncIterator](): AsyncIterator<SDKMessage> {
    yield {
      type: 'assistant',
      uuid: 'sdk-task-assistant',
      session_id: 'claude-task-session',
      parent_tool_use_id: null,
      message: {
        id: 'anthropic-task-assistant',
        type: 'message',
        role: 'assistant',
        model: 'claude-sonnet',
        content: [
          {
            type: 'tool_use',
            id: 'tool-task-1',
            name: 'mcp__maestrly__task',
            input: { agent: this.taskAgent, prompt: this.taskPrompt },
          },
        ],
        stop_reason: 'tool_use',
        stop_sequence: null,
        usage: {
          input_tokens: 100,
          output_tokens: 4,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 20,
        },
      },
    } as unknown as SDKMessage

    const server = (this.options.mcpServers as Record<string, { instance: any }>).maestrly.instance
    const taskTool = server._registeredTools.task
    const preToolUse = (
      this.options.hooks as {
        PreToolUse: Array<{
          hooks: Array<(input: unknown, toolUseId: string, options: { signal: AbortSignal }) => Promise<unknown>>
        }>
      }
    ).PreToolUse[0].hooks[0]
    await preToolUse(
      {
        hook_event_name: 'PreToolUse',
        tool_name: 'mcp__maestrly__task',
        tool_input: { agent: this.taskAgent, prompt: this.taskPrompt },
        tool_use_id: 'tool-task-1',
      },
      'tool-task-1',
      { signal: new AbortController().signal }
    )
    const toolResult = await taskTool.handler({ agent: this.taskAgent, prompt: this.taskPrompt }, {})
    const output = toolResult.content
      .filter((entry: { type?: string; text?: string }) => entry.type === 'text')
      .map((entry: { text?: string }) => entry.text ?? '')
      .join('\n')

    yield {
      type: 'user',
      uuid: 'sdk-task-result',
      session_id: 'claude-task-session',
      parent_tool_use_id: null,
      message: {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'tool-task-1',
            content: output,
            is_error: false,
          },
        ],
      },
    } as unknown as SDKMessage
    if (this.summarizeAfterResult) {
      yield {
        type: 'tool_use_summary',
        uuid: 'sdk-task-summary',
        session_id: 'claude-task-session',
        parent_tool_use_id: null,
        summary: 'Late task summary',
        preceding_tool_use_ids: ['tool-task-1'],
      } as unknown as SDKMessage
    }
    yield resultMessage('claude-task-session')
  }
}

class ManagedTaskManager {
  readonly assertAccountIdentity = vi.fn()
  readonly assertSubscriptionRuntimeAccount = vi.fn()
  readonly deleteManagedSession = vi.fn(async () => {})
  readonly calls: Array<{ prompt: unknown; options?: Record<string, unknown> }> = []
  query: ManagedTaskQuery | null = null

  constructor(
    private readonly summarizeAfterResult = false,
    private readonly taskAgent = 'general-purpose',
    private readonly taskPrompt = 'Inspect the project.'
  ) {}

  createQuery(input: { prompt: unknown; options?: Record<string, unknown> }) {
    this.calls.push(input)
    this.query = new ManagedTaskQuery(input.options ?? {}, this.summarizeAfterResult, this.taskAgent, this.taskPrompt)
    return this.query
  }
}

class PortableCompactionQuery implements AsyncIterable<SDKMessage> {
  readonly close = vi.fn()
  readonly interrupt = vi.fn(async () => {})
  readonly initializationResult = vi.fn(async () => ({
    account: { apiProvider: 'firstParty' },
  }))
  readonly getContextUsage = vi.fn(async () => ({
    totalTokens: this.attempt === 0 ? 900 : 100,
    // The provider-reported maximum is runtime metadata; the test's effective window is 1,000.
    maxTokens: 200_000,
    percentage: this.attempt === 0 ? 0.45 : 0.05,
    model: 'claude-sonnet',
  }))

  constructor(
    readonly attempt: number,
    private readonly withCost = true
  ) {}

  async *[Symbol.asyncIterator](): AsyncIterator<SDKMessage> {
    const sessionId = this.attempt === 0 ? 'claude-portable-old' : 'claude-portable-fresh'
    if (this.attempt === 0) {
      yield {
        type: 'assistant',
        uuid: 'portable-old-assistant-uuid',
        session_id: sessionId,
        parent_tool_use_id: null,
        message: {
          id: 'portable-old-assistant-message',
          type: 'message',
          role: 'assistant',
          model: 'claude-sonnet',
          content: [
            { type: 'text', text: 'I inspected the project before compacting.' },
            {
              type: 'tool_use',
              id: 'portable-tool-use',
              name: 'mcp__maestrly__read',
              input: { path: '/repo/README.md' },
            },
          ],
          stop_reason: 'tool_use',
          stop_sequence: null,
          usage: {
            input_tokens: 70,
            output_tokens: 11,
            cache_creation_input_tokens: 10,
            cache_read_input_tokens: 20,
          },
        },
      } as unknown as SDKMessage
      yield {
        type: 'user',
        uuid: 'portable-tool-result-uuid',
        session_id: sessionId,
        parent_tool_use_id: null,
        message: {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'portable-tool-use',
              content: 'README portable contents',
              is_error: false,
            },
          ],
        },
      } as unknown as SDKMessage
    } else {
      yield {
        type: 'assistant',
        uuid: 'portable-fresh-assistant-uuid',
        session_id: sessionId,
        parent_tool_use_id: null,
        message: {
          id: 'portable-fresh-assistant-message',
          type: 'message',
          role: 'assistant',
          model: 'claude-sonnet',
          content: [{ type: 'text', text: 'Completed after portable compaction.' }],
          stop_reason: 'end_turn',
          stop_sequence: null,
          usage: {
            input_tokens: 30,
            output_tokens: 7,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 5,
          },
        },
      } as unknown as SDKMessage
    }
    yield resultMessage(sessionId, this.withCost)
  }
}

class PortableCompactionManager {
  readonly assertAccountIdentity = vi.fn()
  readonly assertSubscriptionRuntimeAccount = vi.fn()
  readonly deleteManagedSession = vi.fn(async () => {})
  readonly calls: Array<{ prompt: unknown; options?: Record<string, unknown> }> = []
  readonly queries: PortableCompactionQuery[] = []

  constructor(private readonly withCost = true) {}

  createQuery(input: { prompt: unknown; options?: Record<string, unknown> }) {
    this.calls.push(input)
    const query = new PortableCompactionQuery(this.queries.length, this.withCost)
    this.queries.push(query)
    return query
  }
}

class CompactQuery implements AsyncIterable<SDKMessage> {
  readonly close = vi.fn()
  private iteratorFinished = false
  readonly getContextUsage = vi.fn(async () => {
    if (this.iteratorFinished) throw new Error('Claude transport already closed.')
    if (this.hangContextUsage) return await new Promise<never>(() => {})
    return {
      totalTokens: 100,
      maxTokens: 200_000,
      percentage: 0.05,
      model: 'claude-sonnet',
    }
  })

  constructor(private readonly hangContextUsage = false) {}

  async *[Symbol.asyncIterator](): AsyncIterator<SDKMessage> {
    try {
      yield {
        type: 'system',
        subtype: 'compact_boundary',
        uuid: 'compact-boundary-uuid',
        session_id: 'claude-session-1',
        compact_metadata: {
          trigger: 'manual',
          pre_tokens: 420,
        },
      } as unknown as SDKMessage
      yield resultMessage()
    } finally {
      this.iteratorFinished = true
    }
  }
}

class CompactManager {
  readonly assertAccountIdentity = vi.fn()
  readonly listModels = vi.fn(async () => [])
  readonly calls: Array<{ prompt: unknown; options?: Record<string, unknown> }> = []
  readonly query: CompactQuery

  constructor(hangContextUsage = false) {
    this.query = new CompactQuery(hangContextUsage)
  }

  createQuery(input: { prompt: unknown; options?: Record<string, unknown> }) {
    this.calls.push(input)
    return this.query
  }
}

describe('Claude official chat runner', () => {
  beforeEach(() => {
    freshDb()
    h.stagePlan.mockReset()
    h.stagePlan.mockReturnValue({ ok: true })
    h.listAgents.mockReset()
    h.listAgents.mockResolvedValue([])
    h.resolveSubagentExecutionProfile.mockReset()
    h.runClaudeSubagent.mockReset()
    h.codexStatusSnapshot = null
    h.getCodexClient.mockReset()
    h.codexPreferredServiceTier.mockReset()
    h.codexPreferredServiceTier.mockResolvedValue('priority')
    h.codexSetServerRequestHandler.mockReset()
    h.codexOnNotification.mockReset()
    h.codexOnNotification.mockReturnValue(() => {})
    h.getCodexClient.mockResolvedValue({
      setServerRequestHandler: h.codexSetServerRequestHandler,
      onNotification: h.codexOnNotification,
    })
    h.runCodexSubagent.mockReset()
    h.buildMcpTools.mockClear()
    h.buildAppTools.mockClear()
    h.gitEnvInfo.mockReset()
    h.gitEnvInfo.mockResolvedValue(null)
    h.refreshContentionRetryDelay.mockReset()
    h.refreshContentionRetryDelay.mockImplementation((attempt: number) => (attempt < 3 ? 1 : null))
  })
  afterEach(closeDb)

  it('preserves full transferred history and tool output in the native request', async () => {
    const workspace = makeWorkspace()
    const conversation = makeConversation(workspace.id, { cwd: '/repo' })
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
    const manager = new StreamingTextManager()
    await runClaudeChat({
      conversationId: conversation.id,
      projectId: workspace.id,
      cwd: '/repo',
      selection: { providerId: 'builtin_claude_subscription', modelId: 'claude-opus-5' },
      mode: 'ask',
      permMode: 'ask',
      manager: manager as unknown as ClaudeSubscriptionManager,
      accountIdentity: identity,
      broker: { assert: vi.fn(), on: vi.fn() } as never,
      questionBroker: { ask: vi.fn() } as never,
      emit: vi.fn(),
      signal: new AbortController().signal,
    })
    const structured = (
      await (
        manager.calls[0].prompt as AsyncIterable<{
          message: { content: Array<{ text?: string }> }
        }>
      )
        [Symbol.asyncIterator]()
        .next()
    ).value
    const prompt = structured.message.content.map((p: { text?: string }) => p.text ?? '').join('')
    expect(prompt.length).toBeGreaterThan(800_000)
    expect(prompt.includes(historyText)).toBe(true)
    expect(prompt.includes(toolOutput)).toBe(true)
  })

  it.each(['agent', 'design', 'plan', 'ask', 'maestro'] as const)(
    'uses Opus Ultra guidance in %s mode',
    async (mode) => {
      const workspace = makeWorkspace()
      const conversation = makeConversation(workspace.id, { cwd: '/repo' })
      upsertChatMessage({
        id: 'user-opus-ultra',
        conversationId: conversation.id,
        role: 'user',
        parts: [{ type: 'text', id: 'text-opus-ultra', text: 'Inspect the project.' }],
        createdAt: 1,
      })
      const manager = new StreamingTextManager()
      await runClaudeChat({
        conversationId: conversation.id,
        projectId: workspace.id,
        cwd: '/repo',
        selection: { providerId: 'builtin_claude_subscription', modelId: 'claude-opus-5' },
        mode,
        permMode: 'ask',
        maestrlyUltra: true,
        reasoningEffort: 'high',
        manager: manager as unknown as ClaudeSubscriptionManager,
        accountIdentity: identity,
        broker: { assert: vi.fn(), on: vi.fn() } as never,
        questionBroker: { ask: vi.fn() } as never,
        emit: vi.fn(),
        signal: new AbortController().signal,
      })
      const options = manager.calls[0].options ?? {}
      expect(options.systemPrompt).toContain(opusUltraGuidance(mode))
      expect(options.systemPrompt).not.toContain('integrate results, verify, and review before finishing')
      expect(options.systemPrompt).not.toContain('Stay read-only, investigate deeply, and cross-check')
      expect(options.effort).toBe('high')
      expect((options.hooks as Record<string, unknown[]>).PostToolUse).toBeUndefined()
      if (mode === 'design') expect(options.systemPrompt).toContain('## Design + Ultra guidance')
      if (mode === 'maestro') expect(options.systemPrompt).toContain(opusUltraGuidance('agent'))
    }
  )

  it('starts each query with the shell environment of its own conversation', async () => {
    const workspace = makeWorkspace()
    const botA = makeConversation(workspace.id, { cwd: '/repo' })
    const botB = makeConversation(workspace.id, { cwd: '/repo' })
    setConversationShellEnv(botA.id, { DISPLAY: ':3', DBUS_SESSION_BUS_ADDRESS: 'unix:path=/tmp/synthetic-bot-a/bus' })
    try {
      const run = async (conversationId: string) => {
        upsertChatMessage({
          id: `user-${conversationId}`,
          conversationId,
          role: 'user',
          parts: [{ type: 'text', id: `text-${conversationId}`, text: 'Open the app.' }],
          createdAt: 1,
        })
        const manager = new StreamingTextManager()
        await runClaudeChat({
          conversationId,
          projectId: workspace.id,
          cwd: '/repo',
          selection: { providerId: 'builtin_claude_subscription', modelId: 'claude-opus-5' },
          mode: 'agent',
          permMode: 'ask',
          manager: manager as unknown as ClaudeSubscriptionManager,
          accountIdentity: identity,
          broker: { assert: vi.fn(), on: vi.fn() } as never,
          questionBroker: { ask: vi.fn() } as never,
          emit: vi.fn(),
          signal: new AbortController().signal,
        })
        return manager.runtimeOptions
      }

      expect(await run(botA.id)).toEqual([
        { shellEnvironment: { DISPLAY: ':3', DBUS_SESSION_BUS_ADDRESS: 'unix:path=/tmp/synthetic-bot-a/bus' } },
      ])
      expect(await run(botB.id)).toEqual([{ shellEnvironment: {} }])
    } finally {
      setConversationShellEnv(botA.id, null)
    }
  })

  it('asks for the difficulty of every task once the conversation routes its tasks', async () => {
    const workspace = makeWorkspace()
    h.listAgents.mockResolvedValue([
      {
        name: 'general-purpose',
        description: 'Worker with full tools.',
        tools: ['read', 'bash', 'write', 'edit'],
        prompt: 'Do the work.',
        source: 'test',
      },
    ])
    const run = async (routed: boolean) => {
      const conversation = makeConversation(workspace.id, { cwd: '/repo' })
      upsertChatMessage({
        id: `user-routed-${routed}`,
        conversationId: conversation.id,
        role: 'user',
        parts: [{ type: 'text', id: `text-routed-${routed}`, text: 'Split the work.' }],
        createdAt: 1,
      })
      if (routed)
        setSubagentRouter(conversation.id, () => ({
          info: { complexity: 'medium', declared: true, tier: null, upgraded: false },
          candidates: [],
        }))
      try {
        const manager = new StreamingTextManager()
        await runClaudeChat({
          conversationId: conversation.id,
          projectId: workspace.id,
          cwd: '/repo',
          selection: { providerId: 'builtin_claude_subscription', modelId: 'sonnet' },
          mode: 'agent',
          permMode: 'ask',
          manager: manager as unknown as ClaudeSubscriptionManager,
          accountIdentity: identity,
          broker: { assert: vi.fn(), on: vi.fn() } as never,
          questionBroker: { ask: vi.fn() } as never,
          emit: vi.fn(),
          signal: new AbortController().signal,
        })
        const options = manager.calls[0].options ?? {}
        return (
          (options.mcpServers as Record<string, { instance: unknown }>).maestrly.instance as {
            _registeredTools: Record<string, { inputSchema: { safeParse(value: unknown): { success: boolean } } }>
          }
        )._registeredTools.task.inputSchema
      } finally {
        setSubagentRouter(conversation.id, null)
      }
    }
    const plain = { agent: 'general-purpose', prompt: 'Rename the photos.' }
    const routed = await run(true)
    expect(routed.safeParse(plain).success).toBe(false)
    expect(routed.safeParse({ ...plain, complexity: 'simple' }).success).toBe(true)
    // Without routing the task keeps today's input, with no difficulty to declare.
    expect((await run(false)).safeParse(plain).success).toBe(true)
  })

  it('gives Design the Agent tool surface, hashes its prompt once, and keeps Plan/Ask restricted', async () => {
    const workspace = makeWorkspace()
    h.listAgents.mockResolvedValue([
      {
        name: 'general-purpose',
        description: 'Worker with full tools.',
        tools: ['read', 'bash', 'write', 'edit'],
        prompt: 'Do the work.',
        source: 'test',
      },
    ])

    const runMode = async (mode: 'agent' | 'design' | 'plan' | 'ask') => {
      const conversation = makeConversation(workspace.id, { cwd: '/repo' })
      upsertChatMessage({
        id: `user-tools-${mode}`,
        conversationId: conversation.id,
        role: 'user',
        parts: [{ type: 'text', id: `text-tools-${mode}`, text: `Work in ${mode}.` }],
        createdAt: 1,
      })
      const manager = new StreamingTextManager()
      await runClaudeChat({
        conversationId: conversation.id,
        projectId: workspace.id,
        cwd: '/repo',
        selection: { providerId: 'builtin_claude_subscription', modelId: 'sonnet' },
        mode,
        permMode: 'ask',
        maestrlyUltra: mode === 'design',
        manager: manager as unknown as ClaudeSubscriptionManager,
        accountIdentity: identity,
        broker: { assert: vi.fn(), on: vi.fn() } as never,
        questionBroker: { ask: vi.fn() } as never,
        emit: vi.fn(),
        signal: new AbortController().signal,
      })
      return { conversation, options: manager.calls[0].options ?? {} }
    }

    const agent = await runMode('agent')
    const design = await runMode('design')
    const plan = await runMode('plan')
    const ask = await runMode('ask')
    const allowed = (value: { options: Record<string, unknown> }) =>
      [...((value.options.allowedTools as string[] | undefined) ?? [])].sort()
    const designPrompt = design.options.systemPrompt as string

    expect(allowed(design)).toEqual(allowed(agent))
    expect(allowed(design)).toEqual(expect.arrayContaining(['mcp__maestrly__bash', 'mcp__maestrly__task']))
    // Independent task calls must reach the Claude runtime as concurrency-safe; mutators stay serial.
    const registered = (
      (agent.options.mcpServers as Record<string, { instance: unknown }>).maestrly.instance as {
        _registeredTools: Record<string, { annotations?: { readOnlyHint?: boolean } }>
      }
    )._registeredTools
    expect(registered.task?.annotations?.readOnlyHint).toBe(true)
    expect(registered.read?.annotations?.readOnlyHint).toBe(true)
    expect(registered.bash?.annotations?.readOnlyHint).toBeUndefined()
    for (const restricted of [plan, ask]) {
      for (const toolName of [
        'mcp__maestrly__bash',
        'mcp__maestrly__edit',
        'mcp__maestrly__write',
        'mcp__maestrly__task',
      ]) {
        expect(allowed(restricted)).not.toContain(toolName)
      }
    }
    expect(designPrompt.match(/# Maestrly Design mode — design-v2/g)).toHaveLength(1)
    expect(designPrompt).toContain('## Design + Ultra guidance')
    expect(designPrompt).not.toContain('Stay read-only, investigate deeply')
    expect(agent.options.systemPrompt).not.toContain('# Maestrly Design mode')
    expect(getClaudeSessionBinding(design.conversation.id)?.promptHash).toBe(
      createHash('sha256').update(designPrompt).digest('hex')
    )
    expect(getClaudeSessionBinding(agent.conversation.id)?.promptHash).not.toBe(
      getClaudeSessionBinding(design.conversation.id)?.promptHash
    )
  })

  it.each([
    { measured: true, terminal: 'completed' },
    { measured: false, terminal: 'failed' },
    { measured: false, terminal: 'aborted' },
  ] as const)(
    'publishes live Claude context and flushes before $terminal (measured=$measured)',
    async ({ measured, terminal }) => {
      const workspace = makeWorkspace()
      const conversation = makeConversation(workspace.id, { cwd: '/repo' })
      upsertChatMessage({
        id: 'user-live-context',
        conversationId: conversation.id,
        role: 'user',
        parts: [{ type: 'text', id: 'live-context-text', text: 'Keep working' }],
        createdAt: 1,
      })
      const controller = new AbortController()
      const events: ChatStreamEvent[] = []
      let releaseNext!: () => void
      let releaseFinish!: () => void
      const next = new Promise<void>((resolve) => {
        releaseNext = resolve
      })
      const finish = new Promise<void>((resolve) => {
        releaseFinish = resolve
      })
      let measuredTokens = 250
      const assistantMessage = (id: string, input: number, parent: string | null = null): SDKMessage => {
        const base = finalAssistant(id, [{ type: 'text', text: id }]) as Extract<SDKMessage, { type: 'assistant' }>
        return {
          ...base,
          parent_tool_use_id: parent,
          message: {
            ...base.message,
            id,
            usage: { ...base.message.usage, input_tokens: input, cache_read_input_tokens: 80, output_tokens: 10 },
          },
        }
      }
      const query = {
        close: vi.fn(),
        interrupt: vi.fn(async () => {}),
        initializationResult: vi.fn(async () => ({ account: { apiProvider: 'firstParty' } })),
        getContextUsage: vi.fn(async () => {
          if (!measured) throw new Error('context control unavailable')
          return { totalTokens: measuredTokens, maxTokens: 200_000, model: 'claude-sonnet' }
        }),
        async *[Symbol.asyncIterator](): AsyncIterator<SDKMessage> {
          yield assistantMessage('live-first', 100)
          await next
          yield assistantMessage('child-usage', 99_000, 'parent-tool')
          measuredTokens = 400
          yield assistantMessage('live-second', 200)
          await finish
          measuredTokens = 450
          yield assistantMessage('live-third', 300)
          if (terminal === 'failed') {
            const failure = finalAssistant('runtime-error', [{ type: 'text', text: 'Usage limit reached' }]) as Extract<
              SDKMessage,
              { type: 'assistant' }
            >
            yield {
              ...failure,
              error: 'rate_limit' as const,
              message: {
                ...failure.message,
                usage: {
                  ...failure.message.usage,
                  input_tokens: 0,
                  output_tokens: 0,
                  cache_read_input_tokens: 0,
                  cache_creation_input_tokens: 0,
                },
              },
            }
          }
          if (terminal === 'aborted') controller.abort()
          if (terminal !== 'completed') throw new Error('runtime failed')
          yield resultMessage('claude-stream-session')
        },
      }
      const manager = {
        assertAccountIdentity: vi.fn(),
        assertSubscriptionRuntimeAccount: vi.fn(),
        deleteManagedSession: vi.fn(async () => {}),
        createQuery: vi.fn(() => query),
      }
      const selection = { providerId: 'builtin_claude_subscription', modelId: 'sonnet' }
      const running = runClaudeChat({
        conversationId: conversation.id,
        projectId: workspace.id,
        cwd: '/repo',
        selection,
        mode: 'agent',
        permMode: 'ask',
        manager: manager as unknown as ClaudeSubscriptionManager,
        accountIdentity: identity,
        broker: { assert: vi.fn(), on: vi.fn() } as never,
        questionBroker: { ask: vi.fn() } as never,
        emit: (event) => events.push(event),
        signal: controller.signal,
        contextWindow: 200_000,
      })
      const assistant = () => listChatMessages(conversation.id).find((message) => message.role === 'assistant')
      await vi.waitFor(() => expect(assistant()?.contextSnapshot?.usedTokens).toBe(190))
      releaseNext()
      await vi.waitFor(() => expect(assistant()?.contextSnapshot?.usedTokens).toBe(measured ? 400 : 290), {
        timeout: 2_000,
      })
      expect(events.some((event) => ['finish', 'error', 'aborted'].includes(event.kind))).toBe(false)
      releaseFinish()
      await running
      expect(assistant()?.contextSnapshot).toMatchObject({
        usedTokens: measured ? 450 : 390,
        model: selection,
        modelContextWindow: 200_000,
        quality: measured ? 'measured' : 'estimated',
      })
      const samples = events.filter((event) => event.kind === 'context-usage')
      expect(samples.every((event) => event.snapshot.usedTokens < 1_000)).toBe(true)
      const terminalKind = terminal === 'completed' ? 'finish' : terminal === 'failed' ? 'error' : 'aborted'
      expect(events.findIndex((event) => event.kind === terminalKind)).toBeGreaterThan(events.indexOf(samples.at(-1)!))
    }
  )

  it('compacts at a folded tool-result boundary, continues in a fresh session and aggregates usage', async () => {
    const workspace = makeWorkspace()
    const conversation = makeConversation(workspace.id, { cwd: '/repo' })
    upsertChatMessage({
      id: 'user-portable-compaction',
      conversationId: conversation.id,
      role: 'user',
      parts: [{ type: 'text', id: 'text-portable-compaction', text: 'Inspect and finish the work.' }],
      createdAt: 1,
    })
    const manager = new PortableCompactionManager()
    const events: Array<{ kind: string; [key: string]: unknown }> = []
    let durableAssistantAtCompaction: ReturnType<typeof listChatMessages>[number] | undefined
    const compactHistory = vi.fn<NonNullable<RunClaudeChatArgs['compactHistory']>>(async (target, onProgress) => {
      expect(target).toBeUndefined()
      expect(
        listChatMessages(conversation.id).find((message) => message.role === 'assistant')?.compactionProgress
      ).toMatchObject({ status: 'running', beforeTokens: 900 })
      onProgress?.({ status: 'retrying', phase: 'chunk', completed: 0, total: 2, attempt: 2 })
      durableAssistantAtCompaction = listChatMessages(conversation.id).find((message) => message.role === 'assistant')
      return {
        summary: 'Portable summary of the original history and completed README inspection.',
        usage: { input: 3, output: 4, cacheRead: 5, cacheCreate: 6, totalInput: 14 },
      }
    })

    const outcome = await runClaudeChat({
      conversationId: conversation.id,
      projectId: workspace.id,
      cwd: '/repo',
      selection: { providerId: 'builtin_claude_subscription', modelId: 'sonnet' },
      mode: 'agent',
      permMode: 'ask',
      manager: manager as unknown as ClaudeSubscriptionManager,
      accountIdentity: identity,
      broker: { assert: vi.fn(), on: vi.fn() } as never,
      questionBroker: { ask: vi.fn() } as never,
      emit: (event) => events.push(event as (typeof events)[number]),
      signal: new AbortController().signal,
      contextWindow: 1_000,
      compactHistory,
    })

    expect(manager.queries[0].getContextUsage).toHaveBeenCalledOnce()
    expect(compactHistory).toHaveBeenCalledOnce()
    expect(outcome).toEqual({ planSubmitted: false, sessionId: 'claude-portable-fresh' })
    expect(durableAssistantAtCompaction?.parts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: 'text', text: 'I inspected the project before compacting.' }),
        expect.objectContaining({
          type: 'tool',
          toolCallId: 'portable-tool-use',
          state: { status: 'completed', output: 'README portable contents' },
        }),
      ])
    )
    expect(manager.queries).toHaveLength(2)
    expect(manager.queries[0].interrupt).toHaveBeenCalledOnce()
    expect(manager.queries[0].close).toHaveBeenCalledOnce()
    expect(manager.deleteManagedSession).toHaveBeenCalledWith('claude-portable-old', '/repo')
    expect(manager.calls[1].options).not.toHaveProperty('resume')

    const continuation = (
      await (
        manager.calls[1].prompt as AsyncIterable<{
          message: { content: Array<{ type: string; text?: string }> }
        }>
      )
        [Symbol.asyncIterator]()
        .next()
    ).value
    const continuationText = continuation.message.content.map((part: { text?: string }) => part.text ?? '').join('\n')
    expect(continuationText).toContain(
      'Previous summary:\nPortable summary of the original history and completed README inspection.'
    )
    expect(continuationText).toContain(
      'Continue the same assistant turn from the imported transcript. Do not repeat completed work or prior progress updates.'
    )

    const assistant = listChatMessages(conversation.id).find((message) => message.role === 'assistant')
    expect(assistant?.parts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'compaction',
          text: 'Portable summary of the original history and completed README inspection.',
          strategy: 'summary',
        }),
        expect.objectContaining({ type: 'text', text: 'Completed after portable compaction.' }),
      ])
    )
    expect(assistant?.contextSnapshot).toMatchObject({ usedTokens: 100, quality: 'measured' })
    expect(assistant?.compactionProgress).toMatchObject({
      status: 'completed',
      beforeTokens: 900,
      afterTokens: 100,
      afterQuality: 'measured',
    })
    expect(assistant?.usage).toMatchObject({
      input: 193,
      output: 23,
      cachedInput: 65,
      cacheCreate: 26,
      contextInput: 100,
      modelContextWindow: 200_000,
    })
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: 'compaction', strategy: 'summary' }),
        expect.objectContaining({ kind: 'finish' }),
      ])
    )
    expect(events.some((event) => event.kind === 'error' || event.kind === 'aborted')).toBe(false)
    expect(getClaudeSessionBinding(conversation.id)).toMatchObject({
      sessionId: 'claude-portable-fresh',
      lastMessageId: assistant?.id,
      lastAssistantUuid: 'portable-fresh-assistant-uuid',
      usage: {
        inputTokens: 193,
        outputTokens: 23,
        cacheReadTokens: 65,
        cacheWriteTokens: 26,
      },
    })
    expect(getClaudeMessageMapping(conversation.id, 'user-portable-compaction')).toMatchObject({
      sessionId: 'claude-portable-fresh',
    })
  })

  it('adds native intra-turn compaction cost to main turn cost', async () => {
    const workspace = makeWorkspace()
    const conversation = makeConversation(workspace.id, { cwd: '/repo' })
    upsertChatMessage({
      id: 'user-portable-cost',
      conversationId: conversation.id,
      role: 'user',
      parts: [{ type: 'text', id: 'text-portable-cost', text: 'Inspect and finish the work.' }],
      createdAt: 1,
    })
    const manager = new PortableCompactionManager()
    const compactHistory = vi.fn(async () => ({
      summary: 'Portable summary with native cost.',
      usage: { input: 3, output: 4, cacheRead: 5, cacheCreate: 6, totalInput: 14 },
      runtimeEstimatedCostUsd: 0.0045, // COMPLETE estimate for auxiliary calls
    }))
    const outcome = await runClaudeChat({
      conversationId: conversation.id,
      projectId: workspace.id,
      cwd: '/repo',
      selection: { providerId: 'builtin_claude_subscription', modelId: 'sonnet' },
      mode: 'agent',
      permMode: 'ask',
      manager: manager as unknown as ClaudeSubscriptionManager,
      accountIdentity: identity,
      broker: { assert: vi.fn(), on: vi.fn() } as never,
      questionBroker: { ask: vi.fn() } as never,
      emit: () => {},
      signal: new AbortController().signal,
      contextWindow: 1_000,
      compactHistory,
    })
    expect(outcome).toEqual({ planSubmitted: false, sessionId: 'claude-portable-fresh' })
    const assistant = listChatMessages(conversation.id).find((message) => message.role === 'assistant')
    // Cost combines main 0.0123 and compaction 0.0045; every token is priced.
    expect(assistant?.usage?.runtimeEstimatedCostUsd).toBeCloseTo(0.0123 + 0.0045, 6)
    expect(assistant?.usage?.catalogInput).toBeUndefined()
    expect(assistant?.usage?.catalogOutput).toBeUndefined()
    // Compactor tokens still add to turn tokens (existing contract).
    expect(assistant?.usage).toMatchObject({ input: 193, output: 23, cachedInput: 65, cacheCreate: 26 })
  })

  it('adds the bill of a positional intra-turn compaction to the turn', async () => {
    const workspace = makeWorkspace()
    const conversation = makeConversation(workspace.id, { cwd: '/repo' })
    upsertChatMessage({
      id: 'user-portable-positional',
      conversationId: conversation.id,
      role: 'user',
      parts: [{ type: 'text', id: 'text-portable-positional', text: 'Inspect and finish the work.' }],
      createdAt: 1,
    })
    const manager = new PortableCompactionManager()
    const compactHistory = vi.fn(async () => {
      // The service commits the boundary after the summarized step before returning it.
      const live = listChatMessages(conversation.id).find((message) => message.role === 'assistant')!
      upsertChatMessage({
        ...live,
        parts: [
          live.parts[0],
          { type: 'compaction', id: 'positional-marker', text: 'Positional summary.', strategy: 'summary' },
          ...live.parts.slice(1),
        ],
      })
      return {
        summary: 'Positional summary.',
        usage: { input: 3, output: 4, cacheRead: 5, cacheCreate: 6, totalInput: 14 },
        runtimeEstimatedCostUsd: 0.0045,
        prepared: { messageId: live.id, afterPartId: live.parts[0].id, partId: 'positional-marker' },
      }
    })
    await runClaudeChat({
      conversationId: conversation.id,
      projectId: workspace.id,
      cwd: '/repo',
      selection: { providerId: 'builtin_claude_subscription', modelId: 'sonnet' },
      mode: 'agent',
      permMode: 'ask',
      manager: manager as unknown as ClaudeSubscriptionManager,
      accountIdentity: identity,
      broker: { assert: vi.fn(), on: vi.fn() } as never,
      questionBroker: { ask: vi.fn() } as never,
      emit: () => {},
      signal: new AbortController().signal,
      contextWindow: 1_000,
      compactHistory,
    })
    const assistant = listChatMessages(conversation.id).find((message) => message.role === 'assistant')
    expect(assistant?.usage?.runtimeEstimatedCostUsd).toBeCloseTo(0.0123 + 0.0045, 6)
    expect(assistant?.usage).toMatchObject({ input: 193, output: 23, cachedInput: 65, cacheCreate: 26 })
    expect(assistant?.parts.filter((part) => part.type === 'compaction')).toEqual([
      expect.objectContaining({ id: 'positional-marker' }),
    ])
  })

  it('prices compaction without native estimates using catalog buckets', async () => {
    const workspace = makeWorkspace()
    const conversation = makeConversation(workspace.id, { cwd: '/repo' })
    upsertChatMessage({
      id: 'user-portable-catalog',
      conversationId: conversation.id,
      role: 'user',
      parts: [{ type: 'text', id: 'text-portable-catalog', text: 'Inspect and finish the work.' }],
      createdAt: 1,
    })
    const manager = new PortableCompactionManager()
    const compactHistory = vi.fn(async () => ({
      summary: 'Portable summary with catalog-only cost.',
      usage: { input: 3, output: 4, cacheRead: 5, cacheCreate: 6, totalInput: 14 },
      // Without native estimates, compactor tokens use catalog pricing.
    }))
    const outcome = await runClaudeChat({
      conversationId: conversation.id,
      projectId: workspace.id,
      cwd: '/repo',
      selection: { providerId: 'builtin_claude_subscription', modelId: 'sonnet' },
      mode: 'agent',
      permMode: 'ask',
      manager: manager as unknown as ClaudeSubscriptionManager,
      accountIdentity: identity,
      broker: { assert: vi.fn(), on: vi.fn() } as never,
      questionBroker: { ask: vi.fn() } as never,
      emit: () => {},
      signal: new AbortController().signal,
      contextWindow: 1_000,
      compactHistory,
    })
    expect(outcome).toEqual({ planSubmitted: false, sessionId: 'claude-portable-fresh' })
    const assistant = listChatMessages(conversation.id).find((message) => message.role === 'assistant')
    // Main uses native cost; compactor tokens remain explicit catalog buckets.
    expect(assistant?.usage?.runtimeEstimatedCostUsd).toBeCloseTo(0.0123, 6)
    expect(assistant?.usage).toMatchObject({
      catalogInput: 3,
      catalogOutput: 4,
      catalogCacheRead: 5,
      catalogCacheCreate: 6,
    })
  })

  it('prices only main tokens when compaction has native cost estimates', async () => {
    const workspace = makeWorkspace()
    const conversation = makeConversation(workspace.id, { cwd: '/repo' })
    upsertChatMessage({
      id: 'user-portable-aux-covered',
      conversationId: conversation.id,
      role: 'user',
      parts: [{ type: 'text', id: 'text-portable-aux-covered', text: 'Inspect and finish the work.' }],
      createdAt: 1,
    })
    // Runtime results WITHOUT total_cost_usd (main has no native estimate).
    const manager = new PortableCompactionManager(false)
    const compactHistory = vi.fn(async () => ({
      summary: 'Portable summary with runtime cost but no main cost.',
      usage: { input: 3, output: 4, cacheRead: 5, cacheCreate: 6, totalInput: 14 },
      runtimeEstimatedCostUsd: 0.0045, // COMPLETE auxiliary estimate (its tokens are COVERED)
    }))
    const outcome = await runClaudeChat({
      conversationId: conversation.id,
      projectId: workspace.id,
      cwd: '/repo',
      selection: { providerId: 'builtin_claude_subscription', modelId: 'sonnet' },
      mode: 'agent',
      permMode: 'ask',
      manager: manager as unknown as ClaudeSubscriptionManager,
      accountIdentity: identity,
      broker: { assert: vi.fn(), on: vi.fn() } as never,
      questionBroker: { ask: vi.fn() } as never,
      emit: () => {},
      signal: new AbortController().signal,
      contextWindow: 1_000,
      compactHistory,
    })
    expect(outcome).toEqual({ planSubmitted: false, sessionId: 'claude-portable-fresh' })
    const assistant = listChatMessages(conversation.id).find((message) => message.role === 'assistant')
    // Runtime covers only auxiliary cost; catalog pricing covers only main tokens.
    // Runtime-covered tokens never return to the residual for duplicate pricing.
    expect(assistant?.usage?.runtimeEstimatedCostUsd).toBeCloseTo(0.0045, 6)
    expect(assistant?.usage).toMatchObject({
      catalogInput: 190,
      catalogOutput: 19,
      catalogCacheRead: 60,
      catalogCacheCreate: 20,
    })
    expect(assistant?.usage).toMatchObject({ input: 193, output: 23, cachedInput: 65, cacheCreate: 26 })
  })

  it('stops safely when portable intra-turn compaction fails', async () => {
    const workspace = makeWorkspace()
    const conversation = makeConversation(workspace.id, { cwd: '/repo' })
    upsertChatMessage({
      id: 'user-portable-failure',
      conversationId: conversation.id,
      role: 'user',
      parts: [{ type: 'text', id: 'text-portable-failure', text: 'Inspect this without looping.' }],
      createdAt: 1,
    })
    const manager = new PortableCompactionManager()
    const compactHistory = vi.fn(async () => {
      throw new Error('summarizer unavailable sk-ant-1234567890abcdefghij')
    })
    const events: Array<{ kind: string; [key: string]: unknown }> = []

    await runClaudeChat({
      conversationId: conversation.id,
      projectId: workspace.id,
      cwd: '/repo',
      selection: { providerId: 'builtin_claude_subscription', modelId: 'sonnet' },
      mode: 'agent',
      permMode: 'ask',
      manager: manager as unknown as ClaudeSubscriptionManager,
      accountIdentity: identity,
      broker: { assert: vi.fn(), on: vi.fn() } as never,
      questionBroker: { ask: vi.fn() } as never,
      emit: (event) => events.push(event as (typeof events)[number]),
      signal: new AbortController().signal,
      contextWindow: 1_000,
      compactHistory,
    })

    expect(manager.queries[0].getContextUsage).toHaveBeenCalledOnce()
    expect(compactHistory).toHaveBeenCalledOnce()
    expect(manager.calls).toHaveLength(1)
    expect(manager.queries[0].interrupt).toHaveBeenCalledOnce()
    expect(manager.deleteManagedSession).toHaveBeenCalledWith('claude-portable-old', '/repo')
    expect(getClaudeSessionBinding(conversation.id)).toBeNull()
    expect(listChatMessages(conversation.id).at(-1)).toMatchObject({
      role: 'assistant',
      error: 'summarizer unavailable [REDACTED]',
      contextSnapshot: { usedTokens: 900, quality: 'measured' },
      compactionProgress: { status: 'failed', beforeTokens: 900, error: 'summarizer unavailable [REDACTED]' },
    })
    expect(events.filter((event) => event.kind === 'error')).toHaveLength(1)
    expect(events.some((event) => event.kind === 'aborted' || event.kind === 'finish')).toBe(false)
  })

  it('does not trigger portable compaction without an effective runtime window', async () => {
    const workspace = makeWorkspace()
    const conversation = makeConversation(workspace.id, { cwd: '/repo' })
    upsertChatMessage({
      id: 'user-portable-no-window',
      conversationId: conversation.id,
      role: 'user',
      parts: [{ type: 'text', id: 'text-portable-no-window', text: 'Use provider runtime metadata only.' }],
      createdAt: 1,
    })
    const manager = new PortableCompactionManager()
    const compactHistory = vi.fn(async () => ({ summary: 'must not run' }))

    const outcome = await runClaudeChat({
      conversationId: conversation.id,
      projectId: workspace.id,
      cwd: '/repo',
      selection: { providerId: 'builtin_claude_subscription', modelId: 'sonnet' },
      mode: 'agent',
      permMode: 'ask',
      manager: manager as unknown as ClaudeSubscriptionManager,
      accountIdentity: identity,
      broker: { assert: vi.fn(), on: vi.fn() } as never,
      questionBroker: { ask: vi.fn() } as never,
      emit: vi.fn(),
      signal: new AbortController().signal,
      compactHistory,
    })

    expect(outcome.sessionId).toBe('claude-portable-old')
    expect(compactHistory).not.toHaveBeenCalled()
    expect(manager.calls).toHaveLength(1)
    expect(manager.queries[0].interrupt).not.toHaveBeenCalled()
  })

  it('compacts on a synthetic Prompt is too long envelope without leaking the diagnostic into the bubble', async () => {
    const workspace = makeWorkspace()
    const conversation = makeConversation(workspace.id, { cwd: '/repo' })
    upsertChatMessage({
      id: 'user-prompt-too-long',
      conversationId: conversation.id,
      role: 'user',
      parts: [{ type: 'text', id: 'text-prompt-too-long', text: 'Continue cleanly.' }],
      createdAt: 1,
    })

    const capturedPrompts: string[] = []
    let attempt = 0
    const queries: Array<{ close: ReturnType<typeof vi.fn>; interrupt: ReturnType<typeof vi.fn> }> = []
    const manager = {
      assertAccountIdentity: vi.fn(),
      assertSubscriptionRuntimeAccount: vi.fn(),
      deleteManagedSession: vi.fn(async () => {}),
      createQuery: vi.fn((params: { prompt: AsyncIterable<unknown> }) => {
        const currentAttempt = attempt++
        const close = vi.fn()
        const interrupt = vi.fn(async () => {})
        queries.push({ close, interrupt })
        const readPrompt = (async () => {
          const texts: string[] = []
          for await (const item of params.prompt) {
            const content = (item as { message?: { content?: unknown } })?.message?.content
            if (typeof content === 'string') texts.push(content)
            else if (Array.isArray(content)) {
              for (const part of content) {
                if (part && typeof part === 'object' && 'text' in part && typeof part.text === 'string') {
                  texts.push(part.text)
                }
              }
            }
          }
          capturedPrompts[currentAttempt] = texts.join('\n')
        })()
        return {
          close,
          interrupt,
          initializationResult: vi.fn(async () => ({ account: { apiProvider: 'firstParty' } })),
          getContextUsage: vi.fn(async () => ({
            totalTokens: currentAttempt === 0 ? 1_118_285 : 123_022,
            maxTokens: 1_000_000,
            percentage: currentAttempt === 0 ? 111.8 : 12.3,
            model: 'claude-opus-5-6',
          })),
          async *[Symbol.asyncIterator](): AsyncIterator<SDKMessage> {
            await readPrompt
            if (currentAttempt === 0) {
              yield {
                type: 'assistant',
                uuid: 'prompt-too-long-synthetic-uuid',
                session_id: 'claude-overflow-old',
                parent_tool_use_id: null,
                error: 'invalid_request',
                is_api_error_message: true,
                api_error: 'prompt_too_long',
                message: {
                  id: 'prompt-too-long-synthetic-id',
                  type: 'message',
                  role: 'assistant',
                  model: '<synthetic>',
                  content: [{ type: 'text', text: 'Prompt is too long' }],
                  stop_reason: 'stop_sequence',
                  stop_sequence: '',
                  usage: {
                    input_tokens: 0,
                    output_tokens: 0,
                    cache_creation_input_tokens: 0,
                    cache_read_input_tokens: 0,
                  },
                },
              } as unknown as SDKMessage
              throw new Error('Claude Code returned an error result: Prompt is too long')
            }
            yield {
              type: 'assistant',
              uuid: 'recovered-assistant-uuid',
              session_id: 'claude-overflow-fresh',
              parent_tool_use_id: null,
              message: {
                id: 'recovered-assistant-msg',
                type: 'message',
                role: 'assistant',
                model: 'claude-opus-5-6',
                content: [{ type: 'text', text: 'Recovered cleanly after compaction.' }],
                stop_reason: 'end_turn',
                stop_sequence: null,
                usage: {
                  input_tokens: 10,
                  output_tokens: 12,
                  cache_creation_input_tokens: 0,
                  cache_read_input_tokens: 0,
                },
              },
            } as unknown as SDKMessage
            yield resultMessage('claude-overflow-fresh')
          },
        }
      }),
    }

    const compactHistory = vi.fn(async () => ({ summary: 'Compacted summary.' }))
    const events: Array<{ kind: string; [key: string]: unknown }> = []

    const outcome = await runClaudeChat({
      conversationId: conversation.id,
      projectId: workspace.id,
      cwd: '/repo',
      selection: { providerId: 'builtin_claude_subscription', modelId: 'claude-opus-5-6' },
      mode: 'agent',
      permMode: 'ask',
      manager: manager as unknown as ClaudeSubscriptionManager,
      accountIdentity: identity,
      broker: { assert: vi.fn(), on: vi.fn() } as never,
      questionBroker: { ask: vi.fn() } as never,
      emit: (event) => events.push(event),
      signal: new AbortController().signal,
      contextWindow: 1_000_000,
      compactHistory,
    })

    expect(outcome.sessionId).toBe('claude-overflow-fresh')
    expect(compactHistory).toHaveBeenCalledOnce()
    expect(queries).toHaveLength(2)
    expect(capturedPrompts[1]).not.toContain('Prompt is too long')
    const assistant = listChatMessages(conversation.id).find((message) => message.role === 'assistant')
    expect(assistant?.error).toBeUndefined()
    const texts = (assistant?.parts ?? [])
      .filter((part): part is Extract<typeof part, { type: 'text' }> => part.type === 'text')
      .map((part) => part.text)
    expect(texts).toEqual(['Recovered cleanly after compaction.'])
    expect(
      events.some((event) => event.kind === 'text-delta' && String(event.delta).includes('Prompt is too long'))
    ).toBe(false)
    expect(events.at(-1)?.kind).toBe('finish')
  })

  it('submits and releases a plan with strict Maestrly-only tools, complete tool state and resumable UUIDs', async () => {
    const workspace = makeWorkspace()
    const conversation = makeConversation(workspace.id, { cwd: '/repo' })
    upsertChatMessage({
      id: 'user-1',
      conversationId: conversation.id,
      role: 'user',
      parts: [{ type: 'text', id: 'text-1', text: 'Make a plan.' }],
      createdAt: 1,
    })
    const manager = new FakeManager()
    const events: Array<{ kind: string; [key: string]: unknown }> = []

    const outcome = await runClaudeChat({
      conversationId: conversation.id,
      projectId: workspace.id,
      cwd: '/repo',
      selection: { providerId: 'builtin_claude_subscription', modelId: 'sonnet' },
      mode: 'plan',
      permMode: 'ask',
      reasoningEffort: 'high',
      fastMode: true,
      manager: manager as unknown as ClaudeSubscriptionManager,
      accountIdentity: identity,
      broker: { assert: vi.fn(), on: vi.fn() } as never,
      questionBroker: { ask: vi.fn() } as never,
      emit: (event) => events.push(event as (typeof events)[number]),
      signal: new AbortController().signal,
      onSessionReady: () => true,
      canPersistSession: () => true,
    })

    expect(outcome).toEqual({ planSubmitted: true, sessionId: 'claude-session-1' })
    expect(h.stagePlan).toHaveBeenCalledWith({
      agentId: conversation.id,
      cwd: '/repo',
      plan: '# Final plan',
      title: 'Ship Claude',
    })
    await vi.waitFor(() => expect(manager.query?.interrupt).toHaveBeenCalled())
    expect(manager.calls[0].options).toMatchObject({
      cwd: '/repo',
      model: 'sonnet',
      effort: 'high',
      settingSources: [],
      strictMcpConfig: true,
      tools: [],
      skills: [],
      plugins: [],
      agents: {},
      permissionMode: 'dontAsk',
      includePartialMessages: true,
      persistSession: true,
    })
    expect(manager.calls[0].prompt).not.toBe('Make a plan.')
    const structuredPrompt = (
      await (
        manager.calls[0].prompt as AsyncIterable<{
          origin?: { kind?: string }
          message: { content: Array<{ type: string; text?: string }> }
        }>
      )
        [Symbol.asyncIterator]()
        .next()
    ).value
    expect(structuredPrompt).toMatchObject({
      origin: { kind: 'human' },
      message: {
        content: [
          { type: 'text', text: expect.stringMatching(/^# Current environment\n/) },
          { type: 'text', text: 'Make a plan.' },
        ],
      },
    })
    expect(manager.calls[0].options?.allowedTools).toEqual(
      expect.arrayContaining(['mcp__maestrly__review_plan', 'mcp__maestrly__ask_question'])
    )
    expect(manager.calls[0].options?.toolAliases).toMatchObject({
      ExitPlanMode: 'mcp__maestrly__review_plan',
      AskUserQuestion: 'mcp__maestrly__ask_question',
    })
    expect(manager.calls[0].options?.mcpServers).toEqual({
      maestrly: expect.objectContaining({ type: 'sdk', name: 'maestrly' }),
    })

    const planCall = listChatMessages(conversation.id)
      .flatMap((message) => message.parts)
      .find((part) => part.type === 'tool' && part.toolCallId === 'tool-plan-1')
    expect(planCall).toMatchObject({
      type: 'tool',
      toolName: 'review_plan',
      state: {
        status: 'completed',
        output: expect.stringContaining('Plan submitted to the user for review.'),
      },
    })
    const assistant = listChatMessages(conversation.id).find((message) => message.role === 'assistant')
    expect(assistant?.usage).toMatchObject({
      input: 120,
      output: 8,
      cachedInput: 40,
      cacheCreate: 10,
      contextInput: 420,
      modelContextWindow: 200_000,
      runtimeEstimatedCostUsd: 0.0123,
    })
    expect(getClaudeSessionBinding(conversation.id)).toMatchObject({
      sessionId: 'claude-session-1',
      modelId: 'sonnet',
      effort: 'high',
      fastMode: true,
      promptHash: expect.any(String),
      toolSignature: expect.any(String),
      lastMessageId: assistant?.id,
      lastAssistantUuid: 'sdk-assistant-uuid',
      accountFingerprint: identity.fingerprint,
      accountEpoch: identity.epoch,
    })
    expect(getClaudeMessageMapping(conversation.id, 'user-1')).toMatchObject({
      sdkUserUuid: 'sdk-user-uuid',
    })
    expect(getClaudeMessageMapping(conversation.id, assistant!.id)).toMatchObject({
      sdkAssistantUuid: 'sdk-assistant-uuid',
    })
    expect(manager.deleteManagedSession).not.toHaveBeenCalled()
    expect(manager.query?.close).toHaveBeenCalledOnce()
    expect(events.some((event) => event.kind === 'finish')).toBe(true)
  })

  // Include an unprofiled model to check that the transport alone keeps environment changes transient.
  it.each([
    'claude-fable-5-1',
    'claude-opus-5',
    'claude-sonnet-4',
    'claude-opus-5-5',
    'claude-fable-5-2',
    'claude-sonnet-5-5',
  ])(
    'keeps the %s system/hash stable across environment changes and sends current state transiently',
    async (modelId) => {
      const harness = harnessFor('claude-subscription', modelId)
      const workspace = makeWorkspace()
      const runWithGit = async (dirty: boolean) => {
        const conversation = makeConversation(workspace.id, { cwd: '/repo' })
        upsertChatMessage({
          id: `user-fable-${dirty}`,
          conversationId: conversation.id,
          role: 'user',
          parts: [{ type: 'text', id: `text-fable-${dirty}`, text: 'Make a plan.' }],
          createdAt: 1,
        })
        h.gitEnvInfo.mockResolvedValueOnce({ branch: 'main', dirty })
        const manager = new FakeManager()
        await runClaudeChat({
          conversationId: conversation.id,
          projectId: workspace.id,
          cwd: '/repo',
          selection: { providerId: 'builtin_claude_subscription', modelId: 'sonnet' },
          harness: modelId === 'claude-fable-5-1' ? harness : undefined,
          resolvedModelId: modelId === 'claude-fable-5-1' ? undefined : modelId,
          mode: 'plan',
          permMode: 'ask',
          manager: manager as unknown as ClaudeSubscriptionManager,
          accountIdentity: identity,
          broker: { assert: vi.fn(), on: vi.fn() } as never,
          questionBroker: { ask: vi.fn() } as never,
          emit: vi.fn(),
          signal: new AbortController().signal,
        })
        const structured = (
          await (
            manager.calls[0].prompt as AsyncIterable<{
              message: { content: Array<{ type: string; text?: string }> }
            }>
          )
            [Symbol.asyncIterator]()
            .next()
        ).value
        return {
          options: manager.calls[0].options ?? {},
          prompt: structured.message.content.map((part: { text?: string }) => part.text ?? '').join('\n'),
          binding: getClaudeSessionBinding(conversation.id),
        }
      }

      const clean = await runWithGit(false)
      const dirty = await runWithGit(true)
      expect(clean.options.systemPrompt).toBe(dirty.options.systemPrompt)
      expect(clean.binding?.promptHash).toBe(dirty.binding?.promptHash)
      expect(clean.options.systemPrompt).not.toContain('# Environment')
      expect(clean.prompt).toContain('# Current environment')
      expect(clean.prompt).not.toContain(commandShellEnvironment())
      expect(clean.options.systemPrompt).toMatch(/<system-reminder>.*hook.*application.*user/)
      expect(clean.prompt).toContain('Git branch: main (clean)')
      expect(dirty.prompt).toContain('Git branch: main (uncommitted changes)')
      expect(clean.options.systemPrompt).toContain(harness.prompts.styleAndWork!)
      if (modelId === 'claude-sonnet-4') expect(harness.identity.behaviorProfileId).toBeNull()
      if (modelId === 'claude-opus-5') expect(clean.options.systemPrompt).toContain(harness.identity.behaviorProfileId!)
      if (modelId === 'claude-fable-5-1') {
        expect(clean.options.thinking).toEqual({ type: 'adaptive', display: 'summarized' })
        expect((clean.options.hooks as Record<string, unknown[]>).PostToolUse).toHaveLength(1)
      } else {
        expect(clean.options.thinking).toBeUndefined()
        expect((clean.options.hooks as Record<string, unknown[]>).PostToolUse).toBeUndefined()
      }
    }
  )

  // Non-Codex image generation uses an ephemeral Codex thread and therefore
  // offered with the toggle enabled AND the ChatGPT subscription connected.
  it('offers generate_image according to the toggle and ChatGPT connection', async () => {
    const { setAppFlag } = await import('../../src/main/store')
    const workspace = makeWorkspace()

    const runTurn = async (conversationId: string, userId: string, mode: 'agent' | 'design' = 'agent') => {
      upsertChatMessage({
        id: userId,
        conversationId,
        role: 'user',
        parts: [{ type: 'text', id: `${userId}-text`, text: 'Draw a robot.' }],
        createdAt: 1,
      })
      const manager = new FakeManager()
      await runClaudeChat({
        conversationId,
        projectId: workspace.id,
        cwd: '/repo',
        selection: { providerId: 'builtin_claude_subscription', modelId: 'sonnet' },
        mode,
        permMode: 'ask',
        manager: manager as unknown as ClaudeSubscriptionManager,
        accountIdentity: identity,
        broker: { assert: vi.fn(), on: vi.fn() } as never,
        questionBroker: { ask: vi.fn() } as never,
        emit: () => {},
        signal: new AbortController().signal,
        onSessionReady: () => true,
        canPersistSession: () => true,
      })
      return (manager.calls[0].options?.allowedTools ?? []) as string[]
    }

    // (a) Connected + default toggle (ON): Claude sees the tool.
    h.codexStatusSnapshot = { authenticated: true }
    const connected = makeConversation(workspace.id, { cwd: '/repo' })
    expect(await runTurn(connected.id, 'user-img-on')).toContain('mcp__maestrly__generate_image')
    const design = makeConversation(workspace.id, { cwd: '/repo' })
    expect(await runTurn(design.id, 'user-img-design', 'design')).toContain('mcp__maestrly__generate_image')

    // (b) Global toggle disabled: hidden even with the account connected.
    setAppFlag('chat.imageGen', false)
    const toggledOff = makeConversation(workspace.id, { cwd: '/repo' })
    expect(await runTurn(toggledOff.id, 'user-img-off')).not.toContain('mcp__maestrly__generate_image')
    setAppFlag('chat.imageGen', true)

    // Without a connected ChatGPT subscription, the tool is unavailable.
    h.codexStatusSnapshot = { authenticated: false }
    const disconnected = makeConversation(workspace.id, { cwd: '/repo' })
    expect(await runTurn(disconnected.id, 'user-img-noauth')).not.toContain('mcp__maestrly__generate_image')
  })

  // The context preflight inspects the stored session BEFORE the next turn is admitted, and host turns (an approved
  // plan, a review loop) are never typed. Both used to rebuild a tool set without the conversation tools or
  // generate_image, so every check and every switch between typed and host turns discarded the session, and the next
  // turn reseeded the whole transcript.
  it('keeps one tool set across typed and host turns, so the session survives the preflight and the switch', async () => {
    const { recordHumanTurnOrigin, clearHumanTurnOrigin } = await import(
      '../../src/main/chat/conversation-dispatch-authorization'
    )
    h.codexStatusSnapshot = { authenticated: true }
    const workspace = makeWorkspace()
    const conversation = makeConversation(workspace.id, { cwd: '/repo' })
    const manager = new FakeManager()
    const turn = {
      conversationId: conversation.id,
      projectId: workspace.id,
      cwd: '/repo',
      selection: { providerId: 'builtin_claude_subscription', modelId: 'sonnet' },
      mode: 'agent' as const,
      permMode: 'ask' as const,
      manager: manager as unknown as ClaudeSubscriptionManager,
      accountIdentity: identity,
      broker: { assert: vi.fn(), on: vi.fn() } as never,
      questionBroker: { ask: vi.fn() } as never,
      signal: new AbortController().signal,
    }
    const runTurn = async (id: string, text: string, typed: boolean) => {
      upsertChatMessage({
        id,
        conversationId: conversation.id,
        role: 'user',
        parts: [{ type: 'text', id: `${id}-text`, text }],
        createdAt: Date.now(),
      })
      const token = {}
      if (typed)
        recordHumanTurnOrigin({
          token,
          conversationId: conversation.id,
          messageId: id,
          text,
          signal: new AbortController().signal,
        })
      try {
        await runClaudeChat({ ...turn, emit: () => {}, onSessionReady: () => true, canPersistSession: () => true })
      } finally {
        clearHumanTurnOrigin(conversation.id, token)
      }
    }

    await runTurn('user-typed-1', 'Fix the race.', true)
    const tools = manager.calls[0].options?.allowedTools
    expect(tools).toEqual(
      expect.arrayContaining([
        'mcp__maestrly__start_conversations',
        'mcp__maestrly__send_to_conversation',
        'mcp__maestrly__generate_image',
      ])
    )
    // Only the assistant conversation gets its tools.
    expect(tools).not.toContain('mcp__maestrly__maestrly_overview')
    // What the preflight checks between turns, before the next one is admitted.
    expect(await inspectClaudeSessionCompatibility(turn)).toBe(true)

    await runTurn('user-host', 'Approved. Implement the plan.', false)
    expect(manager.calls[1].options?.allowedTools).toEqual(tools)
    expect(manager.calls[1].options).toMatchObject({ resume: 'claude-session-1' })

    await runTurn('user-typed-2', 'Continue.', true)
    expect(manager.calls[2].options?.allowedTools).toEqual(tools)
    expect(manager.calls[2].options).toMatchObject({ resume: 'claude-session-1' })
  })

  it('treats the acknowledged review_plan interrupt diagnostic as a successful measured turn', async () => {
    const workspace = makeWorkspace()
    const conversation = makeConversation(workspace.id, { cwd: '/repo' })
    upsertChatMessage({
      id: 'user-plan-interrupt',
      conversationId: conversation.id,
      role: 'user',
      parts: [{ type: 'text', id: 'text-plan-interrupt', text: 'Make a test plan.' }],
      createdAt: 1,
    })
    const manager = new FakeManager()
    manager.interruptErrorMessage = intentionalPlanInterruptDiagnostic
    const events: Array<{ kind: string; [key: string]: unknown }> = []
    const onModelContextWindow = vi.fn()

    const outcome = await runClaudeChat({
      conversationId: conversation.id,
      projectId: workspace.id,
      cwd: '/repo',
      selection: { providerId: 'builtin_claude_subscription', modelId: 'sonnet' },
      mode: 'plan',
      permMode: 'ask',
      manager: manager as unknown as ClaudeSubscriptionManager,
      accountIdentity: identity,
      broker: { assert: vi.fn(), on: vi.fn() } as never,
      questionBroker: { ask: vi.fn() } as never,
      emit: (event) => events.push(event as (typeof events)[number]),
      signal: new AbortController().signal,
      onModelContextWindow,
    })

    expect(outcome).toEqual({ planSubmitted: true, sessionId: 'claude-session-1' })
    const assistant = listChatMessages(conversation.id).find((message) => message.role === 'assistant')
    expect(assistant?.error).toBeUndefined()
    expect(assistant?.usage).toMatchObject({
      usageVersion: 2,
      input: 100,
      output: 4,
      cachedInput: 20,
      cacheCreate: 0,
      contextInput: 420,
      modelContextWindow: 200_000,
    })
    expect(events.some((event) => event.kind === 'error')).toBe(false)
    expect(events.some((event) => event.kind === 'finish')).toBe(true)
    expect(onModelContextWindow).toHaveBeenCalledWith(
      200_000,
      expect.objectContaining({ providerId: 'builtin_claude_subscription' })
    )
    expect(manager.query?.lifecycle).toEqual(['context', 'interrupt'])
    expect(getClaudeSessionBinding(conversation.id)).toMatchObject({
      sessionId: 'claude-session-1',
      lastMessageId: assistant?.id,
      lastAssistantUuid: 'sdk-assistant-uuid',
      context: {
        totalTokens: 420,
        maxTokens: 200_000,
      },
    })
    expect(manager.deleteManagedSession).not.toHaveBeenCalled()
  })

  it('reports unexpected post-plan errors and retires a resumed session binding', async () => {
    const workspace = makeWorkspace()
    const conversation = makeConversation(workspace.id, { cwd: '/repo' })
    const manager = new FakeManager()
    manager.sessionIds = ['claude-session-1', 'claude-session-1']
    const run = (signal: AbortSignal, events: Array<{ kind: string; [key: string]: unknown }>) =>
      runClaudeChat({
        conversationId: conversation.id,
        projectId: workspace.id,
        cwd: '/repo',
        selection: { providerId: 'builtin_claude_subscription', modelId: 'sonnet' },
        mode: 'plan',
        permMode: 'ask',
        manager: manager as unknown as ClaudeSubscriptionManager,
        accountIdentity: identity,
        broker: { assert: vi.fn(), on: vi.fn() } as never,
        questionBroker: { ask: vi.fn() } as never,
        emit: (event) => events.push(event as (typeof events)[number]),
        signal,
      })
    const addUser = (id: string, text: string) =>
      upsertChatMessage({
        id,
        conversationId: conversation.id,
        role: 'user',
        parts: [{ type: 'text', id: `${id}-text`, text }],
        createdAt: Date.now(),
      })

    addUser('user-plan-ok', 'Make the first plan.')
    await run(new AbortController().signal, [])
    const firstAssistant = listChatMessages(conversation.id).at(-1)!
    expect(getClaudeSessionBinding(conversation.id)).toMatchObject({
      sessionId: 'claude-session-1',
      lastMessageId: firstAssistant.id,
    })

    addUser('user-plan-error', 'Revise the plan.')
    manager.interruptErrorMessage = 'Claude transport failed after the plan result.'
    const events: Array<{ kind: string; [key: string]: unknown }> = []
    const outcome = await run(new AbortController().signal, events)

    expect(outcome).toEqual({ planSubmitted: true, sessionId: 'claude-session-1' })
    expect(manager.calls[1].options).toMatchObject({ resume: 'claude-session-1' })
    expect(events.some((event) => event.kind === 'finish')).toBe(false)
    expect(events.some((event) => event.kind === 'error')).toBe(true)
    expect(listChatMessages(conversation.id).at(-1)?.error).toContain('Claude transport failed after the plan result.')
    expect(getClaudeSessionBinding(conversation.id)).toBeNull()
    expect(manager.deleteManagedSession).toHaveBeenCalledWith('claude-session-1', '/repo')
  })

  it('does not hide an SDK result error mixed with the plan interrupt diagnostic', async () => {
    const workspace = makeWorkspace()
    const conversation = makeConversation(workspace.id, { cwd: '/repo' })
    upsertChatMessage({
      id: 'user-plan-mixed-error',
      conversationId: conversation.id,
      role: 'user',
      parts: [{ type: 'text', id: 'text-plan-mixed-error', text: 'Make a test plan.' }],
      createdAt: 1,
    })
    const manager = new FakeManager()
    manager.resultErrors = [
      '[ede_diagnostic] result_type=user last_content_type=n/a stop_reason=null',
      'Claude transport failed while persisting the turn.',
    ]
    const events: Array<{ kind: string; [key: string]: unknown }> = []

    const outcome = await runClaudeChat({
      conversationId: conversation.id,
      projectId: workspace.id,
      cwd: '/repo',
      selection: { providerId: 'builtin_claude_subscription', modelId: 'sonnet' },
      mode: 'plan',
      permMode: 'ask',
      manager: manager as unknown as ClaudeSubscriptionManager,
      accountIdentity: identity,
      broker: { assert: vi.fn(), on: vi.fn() } as never,
      questionBroker: { ask: vi.fn() } as never,
      emit: (event) => events.push(event as (typeof events)[number]),
      signal: new AbortController().signal,
    })

    expect(outcome).toEqual({ planSubmitted: true, sessionId: 'claude-session-1' })
    expect(events.some((event) => event.kind === 'finish')).toBe(false)
    expect(events.some((event) => event.kind === 'error')).toBe(true)
    expect(listChatMessages(conversation.id).at(-1)?.error).toContain(
      'Claude transport failed while persisting the turn.'
    )
    expect(getClaudeSessionBinding(conversation.id)).toBeNull()
    expect(manager.deleteManagedSession).toHaveBeenCalledWith('claude-session-1', '/repo')
  })

  it('persists the Maestrly-managed subagent profile, effort, duration and token buckets', async () => {
    const workspace = makeWorkspace()
    const conversation = makeConversation(workspace.id, { cwd: '/repo' })
    upsertChatMessage({
      id: 'user-managed-task',
      conversationId: conversation.id,
      role: 'user',
      parts: [{ type: 'text', id: 'text-managed-task', text: 'Delegate this task.' }],
      createdAt: 1,
    })
    const definition = {
      name: 'general-purpose',
      description: 'General worker',
      prompt: 'Complete the delegated task.',
      source: 'built-in',
    }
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
    h.listAgents.mockResolvedValue([definition])
    h.resolveSubagentExecutionProfile.mockResolvedValue({ definition, profile })
    h.runClaudeSubagent.mockImplementation(async (args: { progress?: (line: string) => void }) => {
      args.progress?.('Reading project files')
      return {
        text: 'Managed subagent result.',
        model: { providerId: 'builtin_claude_subscription', modelId: 'opus[1m]' },
        usage: { input: 10, output: 30, cacheRead: 120, cacheCreate: 40, totalInput: 170 },
        runtimeEstimatedCostUsd: 0.0042,
      }
    })
    const manager = new ManagedTaskManager()
    const events: Array<{ kind: string; [key: string]: unknown }> = []

    await runClaudeChat({
      conversationId: conversation.id,
      projectId: workspace.id,
      cwd: '/repo',
      selection: { providerId: 'builtin_claude_subscription', modelId: 'sonnet' },
      mode: 'agent',
      permMode: 'ask',
      manager: manager as unknown as ClaudeSubscriptionManager,
      accountIdentity: identity,
      broker: { assert: vi.fn(), on: vi.fn() } as never,
      questionBroker: { ask: vi.fn() } as never,
      emit: (event) => events.push(event as (typeof events)[number]),
      signal: new AbortController().signal,
    })

    expect(h.resolveSubagentExecutionProfile).toHaveBeenCalledWith(
      expect.objectContaining({
        agentName: 'general-purpose',
        conversationId: conversation.id,
        parent: expect.objectContaining({
          providerId: 'builtin_claude_subscription',
          modelId: 'sonnet',
        }),
      })
    )
    expect(h.runClaudeSubagent).toHaveBeenCalledWith(
      expect.objectContaining({
        profile,
        agentName: 'general-purpose',
        task: 'Inspect the project.',
      })
    )
    const assistant = listChatMessages(conversation.id).find((message) => message.role === 'assistant')
    const taskPart = assistant?.parts.find((part) => part.type === 'tool' && part.toolCallId === 'tool-task-1')
    expect(taskPart).toMatchObject({
      type: 'tool',
      toolName: 'task',
      state: {
        status: 'completed',
        output: 'Managed subagent result.',
        sub: {
          profile,
          usage: {
            input: 10,
            output: 30,
            cacheRead: 120,
            cacheCreate: 40,
          },
          runtimeEstimatedCostUsd: 0.0042,
          durationMs: expect.any(Number),
        },
      },
    })
    expect(assistant?.usage).toMatchObject({
      subInput: 10,
      subOutput: 30,
      subCachedInput: 120,
      subCacheCreate: 40,
      subagentUsage: [
        {
          providerId: 'builtin_claude_subscription',
          modelId: 'opus[1m]',
          input: 10,
          output: 30,
          cachedInput: 120,
          cacheCreate: 40,
          runtimeEstimatedCostUsd: 0.0042,
        },
      ],
    })
    expect(events).toContainEqual(
      expect.objectContaining({
        kind: 'tool-state',
        toolCallId: 'tool-task-1',
        state: expect.objectContaining({
          status: 'running',
          output: 'Reading project files',
          sub: expect.objectContaining({ profile }),
        }),
      })
    )
  })

  it('runs virtual #testing tasks with the logical testing identity', async () => {
    const workspace = makeWorkspace()
    const conversation = makeConversation(workspace.id, { cwd: '/repo' })
    // Structured selection turns the composer chip into an agent-mention part; plain text
    // typed text does NOT feed the guard (covered by turn-request unit tests).
    upsertChatMessage({
      id: 'user-virtual-task',
      conversationId: conversation.id,
      role: 'user',
      parts: [
        { type: 'text', id: 'text-virtual-task', text: 'run a simple validation.' },
        { type: 'agent-mention', id: 'mention-virtual-task', name: 'testing', start: 0, end: 8 },
      ],
      createdAt: 1,
    })
    const definition = {
      name: 'testing',
      description: 'Custom virtual agent based on general-purpose with a dedicated host-managed profile.',
      prompt: 'Complete the delegated task.',
      source: 'virtual-profile',
      virtual: true,
      baseAgentName: 'general-purpose',
    }
    const profile = {
      version: 1 as const,
      agentName: 'testing',
      effective: {
        providerId: 'builtin_claude_subscription',
        modelId: 'opus[1m]',
        configuredEffort: 'xhigh',
        sentEffort: 'xhigh',
        source: 'conversation-agent' as const,
        ruleKey: 'testing',
        candidateIndex: 0,
      },
      attempts: [],
    }
    h.listAgents.mockResolvedValue([definition])
    h.resolveSubagentExecutionProfile.mockResolvedValue({ definition, profile })
    h.runClaudeSubagent.mockImplementation(async (args: { progress?: (line: string) => void }) => {
      args.progress?.('Validando')
      return {
        text: 'Validation complete.',
        model: { providerId: 'builtin_claude_subscription', modelId: 'opus[1m]' },
        usage: { input: 8, output: 20, cacheRead: 90, cacheCreate: 30, totalInput: 98 },
      }
    })
    const manager = new ManagedTaskManager(false, 'testing', 'Valide o fluxo.')
    const events: Array<{ kind: string; [key: string]: unknown }> = []

    await runClaudeChat({
      conversationId: conversation.id,
      projectId: workspace.id,
      cwd: '/repo',
      selection: { providerId: 'builtin_claude_subscription', modelId: 'sonnet' },
      mode: 'agent',
      permMode: 'ask',
      manager: manager as unknown as ClaudeSubscriptionManager,
      accountIdentity: identity,
      broker: { assert: vi.fn(), on: vi.fn() } as never,
      questionBroker: { ask: vi.fn() } as never,
      emit: (event) => events.push(event as (typeof events)[number]),
      signal: new AbortController().signal,
    })

    // The structured mention feeds the guard; agent=testing resolves the
    // profile by its LOGICAL name (the alias), never general-purpose.
    expect(h.resolveSubagentExecutionProfile).toHaveBeenCalledWith(
      expect.objectContaining({
        agentName: 'testing',
        conversationId: conversation.id,
        parent: expect.objectContaining({ providerId: 'builtin_claude_subscription', modelId: 'sonnet' }),
      })
    )
    expect(h.runClaudeSubagent).toHaveBeenCalledWith(
      expect.objectContaining({ profile, agentName: 'testing', task: 'Valide o fluxo.' })
    )
    const assistant = listChatMessages(conversation.id).find((message) => message.role === 'assistant')
    const taskPart = assistant?.parts.find((part) => part.type === 'tool' && part.toolCallId === 'tool-task-1')
    expect(taskPart).toMatchObject({
      type: 'tool',
      toolName: 'task',
      state: {
        status: 'completed',
        output: 'Validation complete.',
        sub: { profile, usage: { input: 8, output: 20, cacheRead: 90, cacheCreate: 30 } },
      },
    })
    expect(assistant?.usage).toMatchObject({
      subagentUsage: [expect.objectContaining({ providerId: 'builtin_claude_subscription', modelId: 'opus[1m]' })],
    })
  })

  it('dispatches a Claude parent task to the configured Codex Fast model without exposing recursive task tools', async () => {
    const workspace = makeWorkspace()
    const conversation = makeConversation(workspace.id, { cwd: '/repo' })
    upsertChatMessage({
      id: 'user-claude-to-codex',
      conversationId: conversation.id,
      role: 'user',
      parts: [{ type: 'text', id: 'text-claude-to-codex', text: 'Delegate to Codex.' }],
      createdAt: 1,
    })
    const definition = {
      name: 'general-purpose',
      description: 'General worker',
      prompt: 'Complete the delegated task.',
      source: 'built-in',
      tools: ['read', 'grep', 'task'],
    }
    const profile = {
      version: 1 as const,
      agentName: 'general-purpose',
      effective: {
        providerId: 'builtin_codex_subscription',
        modelId: 'gpt-5.6-luna',
        configuredEffort: 'medium',
        sentEffort: 'medium',
        fastMode: true,
        source: 'conversation-default' as const,
        candidateIndex: 0,
      },
      attempts: [],
    }
    h.listAgents.mockResolvedValue([definition])
    h.resolveSubagentExecutionProfile.mockResolvedValue({ definition, profile })
    h.runCodexSubagent.mockImplementation(async (args: { progress?: (line: string) => void }) => {
      args.progress?.('Reading with Codex')
      return {
        text: 'Codex worker result.',
        model: { providerId: 'builtin_codex_subscription', modelId: 'gpt-5.6-luna' },
        usage: { input: 20, output: 12, cacheRead: 80, cacheCreate: 0, totalInput: 100 },
      }
    })
    const manager = new ManagedTaskManager()

    await runClaudeChat({
      conversationId: conversation.id,
      projectId: workspace.id,
      cwd: '/repo',
      selection: { providerId: 'builtin_claude_subscription', modelId: 'sonnet' },
      mode: 'agent',
      permMode: 'ask',
      manager: manager as unknown as ClaudeSubscriptionManager,
      accountIdentity: identity,
      broker: { assert: vi.fn(), on: vi.fn() } as never,
      questionBroker: { ask: vi.fn() } as never,
      emit: vi.fn(),
      signal: new AbortController().signal,
    })

    expect(h.runCodexSubagent).toHaveBeenCalledWith(
      expect.objectContaining({
        profile,
        agentName: 'general-purpose',
        task: 'Inspect the project.',
        readOnly: true,
        serviceTier: 'priority',
      })
    )
    expect(h.codexPreferredServiceTier).toHaveBeenCalledWith('gpt-5.6-luna')
    const codexDynamicTools = (h.runCodexSubagent.mock.calls[0][0] as { dynamicTools: Array<{ name: string }> })
      .dynamicTools
    expect(codexDynamicTools.map((tool) => tool.name)).not.toContain('task')
    expect(codexDynamicTools.map((tool) => tool.name)).not.toContain('review_plan')
    const assistant = listChatMessages(conversation.id).find((message) => message.role === 'assistant')
    expect(assistant?.parts.find((part) => part.type === 'tool' && part.toolCallId === 'tool-task-1')).toMatchObject({
      state: {
        status: 'completed',
        output: 'Codex worker result.',
        sub: {
          profile,
          usage: { input: 20, output: 12, cacheRead: 80, cacheCreate: 0 },
          durationMs: expect.any(Number),
        },
      },
    })
    expect(assistant?.usage).toMatchObject({
      subagentUsage: [
        {
          providerId: 'builtin_codex_subscription',
          modelId: 'gpt-5.6-luna',
          input: 20,
          output: 12,
          cachedInput: 80,
          cacheCreate: 0,
        },
      ],
    })
  })

  it('blocks general-purpose when the user requests an available specialist', async () => {
    const workspace = makeWorkspace()
    const conversation = makeConversation(workspace.id, { cwd: '/repo' })
    upsertChatMessage({
      id: 'user-explicit-claude',
      conversationId: conversation.id,
      role: 'user',
      parts: [
        {
          type: 'text',
          id: 'text-explicit-claude',
          text: 'Use o api-integration-engineer para analisar esta integração.',
        },
      ],
      createdAt: 1,
    })
    h.listAgents.mockResolvedValue([
      {
        name: 'api-integration-engineer',
        description: 'Integrates third-party APIs.',
        prompt: 'You are the API integration specialist.',
        source: '.claude/agents/api-integration-engineer.md',
        tools: ['read', 'bash', 'write', 'edit'],
      },
      {
        name: 'general-purpose',
        description: 'General worker',
        prompt: 'Complete the delegated task.',
        source: 'built-in',
        tools: ['read', 'grep'],
      },
    ])
    const manager = new ManagedTaskManager()

    // The SDK fixture calls task(general-purpose): the guard rejects before resolving the profile.
    const emitted: ChatStreamEvent[] = []
    await runClaudeChat({
      conversationId: conversation.id,
      projectId: workspace.id,
      cwd: '/repo',
      selection: { providerId: 'builtin_claude_subscription', modelId: 'sonnet' },
      mode: 'agent',
      permMode: 'ask',
      manager: manager as unknown as ClaudeSubscriptionManager,
      accountIdentity: identity,
      broker: { assert: vi.fn(), on: vi.fn() } as never,
      questionBroker: { ask: vi.fn() } as never,
      emit: (streamEvent) => emitted.push(streamEvent),
      signal: new AbortController().signal,
    })
    expect(emitted.find((streamEvent) => streamEvent.kind === 'error')).toMatchObject({
      message: expect.stringContaining('explicitly requested the available subagent'),
    })
    expect(h.resolveSubagentExecutionProfile).not.toHaveBeenCalled()
  })

  it('allows explore while the requested specialist awaits dispatch', async () => {
    const workspace = makeWorkspace()
    const conversation = makeConversation(workspace.id, { cwd: '/repo' })
    upsertChatMessage({
      id: 'user-multi-claude',
      conversationId: conversation.id,
      role: 'user',
      parts: [
        {
          type: 'text',
          id: 'text-multi-claude',
          text: 'Use o api-integration-engineer para implementar. Antes, use explore para mapear os pontos.',
        },
      ],
      createdAt: 1,
    })
    h.listAgents.mockResolvedValue([
      {
        name: 'api-integration-engineer',
        description: 'Integrates third-party APIs.',
        prompt: 'You are the API integration specialist.',
        source: '.claude/agents/api-integration-engineer.md',
        tools: ['read', 'bash', 'write', 'edit'],
      },
      {
        name: 'explore',
        description: 'Read-only search agent.',
        prompt: 'Explore.',
        source: 'built-in',
      },
      {
        name: 'general-purpose',
        description: 'General worker',
        prompt: 'Complete the delegated task.',
        source: 'built-in',
        tools: ['read', 'grep'],
      },
    ])
    const exploreProfile = {
      version: 1 as const,
      agentName: 'explore',
      effective: {
        providerId: 'builtin_claude_subscription',
        modelId: 'sonnet',
        configuredEffort: 'low',
        sentEffort: 'low',
        source: 'parent' as const,
        candidateIndex: 0,
      },
      attempts: [],
    }
    h.resolveSubagentExecutionProfile.mockResolvedValue({
      definition: { name: 'explore', description: 'Read-only search agent.', prompt: 'Explore.', source: 'built-in' },
      profile: exploreProfile,
    })
    h.runClaudeSubagent.mockImplementation(async (args: { progress?: (line: string) => void }) => {
      args.progress?.('Mapping')
      return {
        text: 'integration point map',
        model: { providerId: 'builtin_claude_subscription', modelId: 'sonnet' },
        usage: { input: 5, output: 2, cacheRead: 1, cacheCreate: 0, totalInput: 7 },
      }
    })
    // The SDK fixture calls task(explore): an allowed helper even with a pending specialist.
    const manager = new ManagedTaskManager(false, 'explore', 'Map the integration points.')
    const emitted: ChatStreamEvent[] = []
    await runClaudeChat({
      conversationId: conversation.id,
      projectId: workspace.id,
      cwd: '/repo',
      selection: { providerId: 'builtin_claude_subscription', modelId: 'sonnet' },
      mode: 'agent',
      permMode: 'ask',
      manager: manager as unknown as ClaudeSubscriptionManager,
      accountIdentity: identity,
      broker: { assert: vi.fn(), on: vi.fn() } as never,
      questionBroker: { ask: vi.fn() } as never,
      emit: (streamEvent) => emitted.push(streamEvent),
      signal: new AbortController().signal,
    })
    expect(h.resolveSubagentExecutionProfile).toHaveBeenCalledWith(expect.objectContaining({ agentName: 'explore' }))
    const toolPart = listChatMessages(conversation.id)
      .flatMap((message) => message.parts)
      .find((part) => part.type === 'tool' && part.toolCallId === 'tool-task-1')
    expect(toolPart).toMatchObject({
      state: { status: 'completed', output: 'integration point map', sub: { profile: exploreProfile } },
    })
  })

  it('does not let a late Claude tool summary erase completed subagent metadata', async () => {
    const workspace = makeWorkspace()
    const conversation = makeConversation(workspace.id, { cwd: '/repo' })
    upsertChatMessage({
      id: 'user-late-task-summary',
      conversationId: conversation.id,
      role: 'user',
      parts: [{ type: 'text', id: 'text-late-task-summary', text: 'Delegate and summarize.' }],
      createdAt: 1,
    })
    const definition = {
      name: 'general-purpose',
      description: 'General worker',
      prompt: 'Complete the delegated task.',
      source: 'built-in',
      tools: ['read', 'grep'],
    }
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
    h.listAgents.mockResolvedValue([definition])
    h.resolveSubagentExecutionProfile.mockResolvedValue({ definition, profile })
    h.runClaudeSubagent.mockResolvedValue({
      text: 'Managed subagent result.',
      model: { providerId: 'builtin_claude_subscription', modelId: 'opus[1m]' },
      usage: { input: 10, output: 30, cacheRead: 120, cacheCreate: 40, totalInput: 170 },
    })

    await runClaudeChat({
      conversationId: conversation.id,
      projectId: workspace.id,
      cwd: '/repo',
      selection: { providerId: 'builtin_claude_subscription', modelId: 'sonnet' },
      mode: 'agent',
      permMode: 'ask',
      manager: new ManagedTaskManager(true) as unknown as ClaudeSubscriptionManager,
      accountIdentity: identity,
      broker: { assert: vi.fn(), on: vi.fn() } as never,
      questionBroker: { ask: vi.fn() } as never,
      emit: vi.fn(),
      signal: new AbortController().signal,
    })

    const assistant = listChatMessages(conversation.id).find((message) => message.role === 'assistant')
    expect(assistant?.parts.find((part) => part.type === 'tool' && part.toolCallId === 'tool-task-1')).toMatchObject({
      state: {
        status: 'completed',
        output: 'Managed subagent result.',
        sub: {
          profile,
          usage: { input: 10, output: 30, cacheRead: 120, cacheCreate: 40 },
          durationMs: expect.any(Number),
        },
      },
    })
  })

  it.each([
    { terminal: 'error' as const, abort: false },
    { terminal: 'abort' as const, abort: true },
  ])('preserves final subagent metadata and usage after a worker $terminal', async ({ abort }) => {
    const workspace = makeWorkspace()
    const conversation = makeConversation(workspace.id, { cwd: '/repo' })
    upsertChatMessage({
      id: `user-task-${abort ? 'abort' : 'error'}`,
      conversationId: conversation.id,
      role: 'user',
      parts: [
        {
          type: 'text',
          id: `text-task-${abort ? 'abort' : 'error'}`,
          text: 'Delegate a failing task.',
        },
      ],
      createdAt: 1,
    })
    const definition = {
      name: 'general-purpose',
      description: 'General worker',
      prompt: 'Complete the delegated task.',
      source: 'built-in',
      tools: ['read', 'grep'],
    }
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
    const controller = new AbortController()
    const failure = Object.assign(new Error('Worker transport failed.'), {
      subagentModel: {
        providerId: 'builtin_claude_subscription',
        modelId: 'opus[1m]',
      },
      subagentUsage: {
        input: 15,
        output: 9,
        cacheRead: 60,
        cacheCreate: 5,
        totalInput: 80,
      },
      subagentRuntimeEstimatedCostUsd: 0.003,
    })
    h.listAgents.mockResolvedValue([definition])
    h.resolveSubagentExecutionProfile.mockResolvedValue({ definition, profile })
    h.runClaudeSubagent.mockImplementation(async () => {
      if (abort) controller.abort()
      throw failure
    })

    await runClaudeChat({
      conversationId: conversation.id,
      projectId: workspace.id,
      cwd: '/repo',
      selection: { providerId: 'builtin_claude_subscription', modelId: 'sonnet' },
      mode: 'agent',
      permMode: 'ask',
      manager: new ManagedTaskManager() as unknown as ClaudeSubscriptionManager,
      accountIdentity: identity,
      broker: { assert: vi.fn(), on: vi.fn() } as never,
      questionBroker: { ask: vi.fn() } as never,
      emit: vi.fn(),
      signal: controller.signal,
    })

    const assistant = listChatMessages(conversation.id).find((message) => message.role === 'assistant')
    expect(assistant?.parts.find((part) => part.type === 'tool' && part.toolCallId === 'tool-task-1')).toMatchObject({
      state: {
        status: 'error',
        sub: {
          profile,
          usage: { input: 15, output: 9, cacheRead: 60, cacheCreate: 5 },
          runtimeEstimatedCostUsd: 0.003,
          durationMs: expect.any(Number),
        },
      },
    })
    expect(assistant?.usage).toMatchObject({
      subInput: 15,
      subOutput: 9,
      subCachedInput: 60,
      subCacheCreate: 5,
      subagentUsage: [
        {
          providerId: 'builtin_claude_subscription',
          modelId: 'opus[1m]',
          input: 15,
          output: 9,
          cachedInput: 60,
          cacheCreate: 5,
          runtimeEstimatedCostUsd: 0.003,
        },
      ],
    })
  })

  it('folds partial envelopes by API message id without duplicate text or chunk-split markdown', async () => {
    const workspace = makeWorkspace()
    const conversation = makeConversation(workspace.id, { cwd: '/repo' })
    upsertChatMessage({
      id: 'user-stream',
      conversationId: conversation.id,
      role: 'user',
      parts: [{ type: 'text', id: 'text-stream', text: 'Hello' }],
      createdAt: 1,
    })
    const manager = new StreamingTextManager()
    const events: Array<{ kind: string; [key: string]: unknown }> = []

    await runClaudeChat({
      conversationId: conversation.id,
      projectId: workspace.id,
      cwd: '/repo',
      selection: { providerId: 'builtin_claude_subscription', modelId: 'sonnet' },
      mode: 'ask',
      permMode: 'ask',
      manager: manager as unknown as ClaudeSubscriptionManager,
      accountIdentity: identity,
      broker: { assert: vi.fn(), on: vi.fn() } as never,
      questionBroker: { ask: vi.fn() } as never,
      emit: (event) => events.push(event as (typeof events)[number]),
      signal: new AbortController().signal,
    })

    const assistant = listChatMessages(conversation.id).find((message) => message.role === 'assistant')
    expect(assistant?.parts).toHaveLength(3)
    expect(assistant?.parts[0]).toEqual({
      type: 'reasoning',
      id: `claude_reasoning_${streamedApiMessageId}:0`,
      text: streamedReasoning,
    })
    expect(assistant?.parts[1]).toEqual({
      type: 'text',
      id: `claude_text_${streamedApiMessageId}:1`,
      text: streamedText,
    })
    expect(assistant?.parts[2]).toMatchObject({
      type: 'tool',
      id: 'streamed-tool-use',
      toolCallId: 'streamed-tool-use',
      toolName: 'read',
      input: { path: '/repo/README.md' },
      state: { status: 'completed', output: 'README contents' },
    })
    expect(events.filter((event) => event.kind === 'text-start')).toHaveLength(1)
    expect(events.filter((event) => event.kind === 'text-delta')).toEqual([
      expect.objectContaining({ delta: streamedText }),
    ])
    expect(events.filter((event) => event.kind === 'reasoning-start')).toHaveLength(1)
    expect(events.filter((event) => event.kind === 'reasoning-delta')).toEqual([
      expect.objectContaining({ delta: streamedReasoning }),
    ])
    expect(events.filter((event) => event.kind === 'tool-input-start')).toHaveLength(1)
    expect(getClaudeSessionBinding(conversation.id)).toMatchObject({
      sessionId: 'claude-stream-session',
      lastAssistantUuid: 'final-tool-envelope',
    })
  })

  it('emits and persists one structured authentication error without duplicated assistant text', async () => {
    const workspace = makeWorkspace()
    const conversation = makeConversation(workspace.id, { cwd: '/repo' })
    upsertChatMessage({
      id: 'user-oauth-error',
      conversationId: conversation.id,
      role: 'user',
      parts: [{ type: 'text', id: 'text-oauth-error', text: 'Continue.' }],
      createdAt: 1,
    })
    const manager = new AuthenticationErrorManager()
    const events: Array<{ kind: string; [key: string]: unknown }> = []

    await runClaudeChat({
      conversationId: conversation.id,
      projectId: workspace.id,
      cwd: '/repo',
      selection: { providerId: 'builtin_claude_subscription', modelId: 'sonnet' },
      mode: 'ask',
      permMode: 'ask',
      manager: manager as unknown as ClaudeSubscriptionManager,
      accountIdentity: identity,
      broker: { assert: vi.fn(), on: vi.fn() } as never,
      questionBroker: { ask: vi.fn() } as never,
      emit: (event) => events.push(event as (typeof events)[number]),
      signal: new AbortController().signal,
    })

    const errors = events.filter((event) => event.kind === 'error')
    expect(errors).toEqual([
      expect.objectContaining({
        code: 'claude-authentication-required',
        removeAssistantText: true,
      }),
    ])
    expect(manager.requireAuthentication).toHaveBeenCalledOnce()
    expect(listChatMessages(conversation.id).at(-1)).toMatchObject({
      errorCode: 'claude-authentication-required',
      parts: [],
    })
  })

  describe('OAuth refresh contention', () => {
    function contentionRun(manager: ScriptedAttemptsManager, signal = new AbortController().signal) {
      const workspace = makeWorkspace()
      const conversation = makeConversation(workspace.id, { cwd: '/repo' })
      const events: ChatStreamEvent[] = []
      const addUser = (id: string, text: string) =>
        upsertChatMessage({
          id,
          conversationId: conversation.id,
          role: 'user',
          parts: [{ type: 'text', id: `${id}-text`, text }],
          createdAt: Date.now(),
        })
      const run = () =>
        runClaudeChat({
          conversationId: conversation.id,
          projectId: workspace.id,
          cwd: '/repo',
          selection: { providerId: 'builtin_claude_subscription', modelId: 'sonnet' },
          mode: 'ask',
          permMode: 'ask',
          manager: manager as unknown as ClaudeSubscriptionManager,
          accountIdentity: identity,
          broker: { assert: vi.fn(), on: vi.fn() } as never,
          questionBroker: { ask: vi.fn() } as never,
          emit: (event) => events.push(event),
          signal,
        })
      return { conversation, events, addUser, run }
    }

    it('retries the turn on a fork taken before the failed prompt, without asking for a sign-in', async () => {
      const manager = new ScriptedAttemptsManager([
        answerAttempt('claude-session-1', 'first-answer', 'First answer.'),
        refreshContentionAttempt('claude-session-1'),
        answerAttempt('claude-session-2', 'second-answer', 'Second answer.'),
      ])
      const { conversation, events, addUser, run } = contentionRun(manager)
      addUser('user-first', 'First request.')
      await run()
      const firstAssistant = listChatMessages(conversation.id).at(-1)!
      addUser('user-second', 'Second request.')
      events.length = 0
      await run()

      expect(manager.calls).toHaveLength(3)
      expect(manager.calls[1].options).toMatchObject({ resume: 'claude-session-1' })
      expect(manager.calls[1].options).not.toHaveProperty('resumeSessionAt')
      // The failed attempt appended its prompt to claude-session-1; the retry forks before it.
      expect(manager.calls[2].options).toMatchObject({
        resume: 'claude-session-1',
        resumeSessionAt: 'first-answer',
        forkSession: true,
      })
      expect(manager.prompts[2]).toContain('Second request.')
      expect(manager.prompts[2]).not.toContain('First request.')
      expect(manager.deleteManagedSession).not.toHaveBeenCalled()
      expect(manager.requireAuthentication).not.toHaveBeenCalled()
      expect(events.filter((event) => event.kind === 'error')).toEqual([])
      expect(events.filter((event) => event.kind === 'finish')).toHaveLength(1)
      expect(JSON.stringify(events)).not.toContain('Failed to refresh OAuth token')
      const assistant = listChatMessages(conversation.id).at(-1)!
      expect(JSON.stringify(assistant.parts)).toContain('Second answer.')
      expect(JSON.stringify(assistant.parts)).not.toContain('Failed to refresh OAuth token')
      expect(getClaudeSessionBinding(conversation.id)).toMatchObject({
        sessionId: 'claude-session-2',
        lastAssistantUuid: 'second-answer',
      })
      expect(getClaudeMessageMapping(conversation.id, firstAssistant.id)).toMatchObject({
        sessionId: 'claude-session-2',
      })
    })

    it('discards the resumed session holding the failed prompt when every retry fails', async () => {
      const manager = new ScriptedAttemptsManager([
        answerAttempt('claude-session-1', 'first-answer', 'First answer.'),
        ...['claude-session-1', 'fork-1', 'fork-2', 'fork-3'].map(refreshContentionAttempt),
      ])
      const { conversation, addUser, run } = contentionRun(manager)
      addUser('user-first', 'First request.')
      await run()
      addUser('user-second', 'Second request.')
      await run()

      expect(manager.calls).toHaveLength(5)
      for (const call of manager.calls.slice(2)) {
        expect(call.options).toMatchObject({
          resume: 'claude-session-1',
          resumeSessionAt: 'first-answer',
          forkSession: true,
        })
      }
      expect(manager.deleteManagedSession.mock.calls.map(([sessionId]) => sessionId)).toEqual([
        'fork-1',
        'fork-2',
        'fork-3',
        'claude-session-1',
      ])
      expect(getClaudeSessionBinding(conversation.id)).toBeNull()
      expect(manager.requireAuthentication).not.toHaveBeenCalled()
    })

    it('ends with the transient diagnostic, never a required sign-in, when the contention outlasts the retries', async () => {
      const manager = new ScriptedAttemptsManager(['s1', 's2', 's3', 's4'].map(refreshContentionAttempt))
      const { conversation, events, addUser, run } = contentionRun(manager)
      addUser('user-contention', 'Continue.')
      await run()

      expect(manager.calls).toHaveLength(4)
      for (const call of manager.calls) expect(call.options).not.toHaveProperty('resume')
      // Each failed fresh session is discarded: before the next attempt, and the last one when the turn ends.
      expect(manager.deleteManagedSession.mock.calls.map(([sessionId]) => sessionId)).toEqual(['s1', 's2', 's3', 's4'])
      expect(manager.requireAuthentication).not.toHaveBeenCalled()
      const errors = events.filter((event) => event.kind === 'error')
      expect(errors).toEqual([expect.objectContaining({ message: refreshContentionDiagnostic })])
      expect(errors[0]).not.toHaveProperty('code')
      expect(listChatMessages(conversation.id).at(-1)).toMatchObject({ error: refreshContentionDiagnostic, parts: [] })
      expect(getClaudeSessionBinding(conversation.id)).toBeNull()
    })

    it('does not replay a turn whose output already reached the conversation', async () => {
      const manager = new ScriptedAttemptsManager([
        [
          {
            ...finalAssistant('partial-answer', [{ type: 'text', text: 'Working on it.' }]),
            session_id: 's1',
          } as SDKMessage,
          ...refreshContentionAttempt('s1'),
        ],
      ])
      const { conversation, events, addUser, run } = contentionRun(manager)
      addUser('user-partial', 'Continue.')
      await run()

      expect(manager.calls).toHaveLength(1)
      expect(h.refreshContentionRetryDelay).not.toHaveBeenCalled()
      expect(manager.requireAuthentication).not.toHaveBeenCalled()
      expect(events.filter((event) => event.kind === 'error')).toEqual([
        expect.objectContaining({ message: refreshContentionDiagnostic }),
      ])
      const assistant = listChatMessages(conversation.id).at(-1)!
      expect(JSON.stringify(assistant.parts)).toContain('Working on it.')
      expect(JSON.stringify(assistant.parts)).not.toContain('Failed to refresh OAuth token')
    })

    it('stops waiting for the next attempt when the turn is cancelled', async () => {
      h.refreshContentionRetryDelay.mockImplementation(() => 60_000)
      const controller = new AbortController()
      const manager = new ScriptedAttemptsManager([
        refreshContentionAttempt('s1'),
        answerAttempt('s2', 'late-answer', 'Too late.'),
      ])
      const { events, addUser, run } = contentionRun(manager, controller.signal)
      addUser('user-cancelled', 'Continue.')
      const turn = run()
      await vi.waitFor(() => expect(h.refreshContentionRetryDelay).toHaveBeenCalledOnce())
      controller.abort()
      await turn

      expect(manager.calls).toHaveLength(1)
      expect(events.filter((event) => event.kind === 'aborted')).toHaveLength(1)
      expect(events.filter((event) => event.kind === 'error')).toEqual([])
    })
  })

  it('validates the admitted identity before committing a terminal event', async () => {
    const workspace = makeWorkspace()
    const conversation = makeConversation(workspace.id, { cwd: '/repo' })
    upsertChatMessage({
      id: 'user-identity-boundary',
      conversationId: conversation.id,
      role: 'user',
      parts: [{ type: 'text', id: 'text-identity-boundary', text: 'Continue.' }],
      createdAt: 1,
    })
    const manager = new StreamingTextManager()
    manager.assertAccountIdentity.mockImplementationOnce(() => undefined)
    manager.assertAccountIdentity.mockImplementationOnce(() => undefined)
    manager.assertAccountIdentity.mockImplementation(() => {
      throw new Error('Claude account changed at the terminal boundary.')
    })
    const events: Array<{ kind: string; [key: string]: unknown }> = []

    await runClaudeChat({
      conversationId: conversation.id,
      projectId: workspace.id,
      cwd: '/repo',
      selection: { providerId: 'builtin_claude_subscription', modelId: 'sonnet' },
      mode: 'ask',
      permMode: 'ask',
      manager: manager as unknown as ClaudeSubscriptionManager,
      accountIdentity: identity,
      broker: { assert: vi.fn(), on: vi.fn() } as never,
      questionBroker: { ask: vi.fn() } as never,
      emit: (event) => events.push(event as (typeof events)[number]),
      signal: new AbortController().signal,
    })

    expect(events.filter((event) => event.kind === 'finish')).toEqual([])
    expect(events.filter((event) => event.kind === 'error')).toHaveLength(1)
    expect(listChatMessages(conversation.id).at(-1)?.error).toContain('terminal boundary')
  })

  it('uses resume for the tip and resumeSessionAt+fork after edit/resend rewinds history', async () => {
    const workspace = makeWorkspace()
    const conversation = makeConversation(workspace.id, { cwd: '/repo' })
    const manager = new FakeManager()
    manager.sessionIds = ['claude-session-1', 'claude-session-1', 'claude-session-2', 'claude-session-3']
    const run = () =>
      runClaudeChat({
        conversationId: conversation.id,
        projectId: workspace.id,
        cwd: '/repo',
        selection: { providerId: 'builtin_claude_subscription', modelId: 'sonnet' },
        mode: 'plan',
        permMode: 'ask',
        reasoningEffort: 'high',
        fastMode: true,
        manager: manager as unknown as ClaudeSubscriptionManager,
        accountIdentity: identity,
        broker: { assert: vi.fn(), on: vi.fn() } as never,
        questionBroker: { ask: vi.fn() } as never,
        emit: vi.fn(),
        signal: new AbortController().signal,
      })
    const addUser = (id: string, text: string) =>
      upsertChatMessage({
        id,
        conversationId: conversation.id,
        role: 'user',
        parts: [{ type: 'text', id: `${id}-text`, text }],
        createdAt: Date.now(),
      })

    addUser('user-first', 'First plan.')
    await run()
    const firstAssistant = listChatMessages(conversation.id).at(-1)!

    addUser('user-second', 'Continue.')
    await run()
    expect(manager.calls[1].options).toMatchObject({ resume: 'claude-session-1' })
    expect(manager.calls[1].options).not.toHaveProperty('resumeSessionAt')

    const secondSeq = getMessageSeq('user-second')
    expect(secondSeq).not.toBeNull()
    deleteChatMessagesFrom(conversation.id, secondSeq!)
    addUser('user-second-edited', 'Continue with an edited request.')
    await run()

    expect(manager.calls[2].options).toMatchObject({
      resume: 'claude-session-1',
      resumeSessionAt: 'sdk-assistant-uuid',
      forkSession: true,
    })
    expect(getClaudeMessageMapping(conversation.id, firstAssistant.id)).toMatchObject({
      sessionId: 'claude-session-2',
      sdkAssistantUuid: 'sdk-assistant-uuid',
    })

    const editedSeq = getMessageSeq('user-second-edited')
    expect(editedSeq).not.toBeNull()
    deleteChatMessagesFrom(conversation.id, editedSeq!)
    addUser('user-second-edited-again', 'Continue with another edited request.')
    await run()

    expect(manager.calls[3].options).toMatchObject({
      resume: 'claude-session-2',
      resumeSessionAt: 'sdk-assistant-uuid',
      forkSession: true,
    })
    expect(getClaudeMessageMapping(conversation.id, firstAssistant.id)).toMatchObject({
      sessionId: 'claude-session-3',
      sdkAssistantUuid: 'sdk-assistant-uuid',
    })
  })

  it.each(['fable', 'opus'] as const)(
    'resumes %s with a stable system while appending the latest environment observation',
    async (family) => {
      const workspace = makeWorkspace()
      const conversation = makeConversation(workspace.id, { cwd: '/repo' })
      const manager = new FakeManager()
      const run = () =>
        runClaudeChat({
          conversationId: conversation.id,
          projectId: workspace.id,
          cwd: '/repo',
          selection: { providerId: 'builtin_claude_subscription', modelId: 'sonnet' },
          harness: family === 'fable' ? harnessFor('claude-subscription', 'claude-fable-5-1') : undefined,
          resolvedModelId: family === 'opus' ? 'claude-opus-5' : undefined,
          mode: 'plan',
          permMode: 'ask',
          manager: manager as unknown as ClaudeSubscriptionManager,
          accountIdentity: identity,
          broker: { assert: vi.fn(), on: vi.fn() } as never,
          questionBroker: { ask: vi.fn() } as never,
          emit: vi.fn(),
          signal: new AbortController().signal,
        })
      const addUser = (id: string) =>
        upsertChatMessage({
          id,
          conversationId: conversation.id,
          role: 'user',
          parts: [{ type: 'text', id: `${id}-text`, text: 'Continue.' }],
          createdAt: Date.now(),
        })

      h.gitEnvInfo.mockResolvedValueOnce({ branch: 'main', dirty: false })
      addUser('user-fable-resume-1')
      await run()
      h.gitEnvInfo.mockResolvedValueOnce({ branch: 'main', dirty: true })
      addUser('user-fable-resume-2')
      await run()

      expect(manager.calls[1].options).toMatchObject({ resume: 'claude-session-1' })
      expect(manager.calls[1].options?.systemPrompt).toBe(manager.calls[0].options?.systemPrompt)
      const second = (
        await (
          manager.calls[1].prompt as AsyncIterable<{
            message: { content: Array<{ type: string; text?: string }> }
          }>
        )
          [Symbol.asyncIterator]()
          .next()
      ).value
      const secondText = second.message.content.map((part: { text?: string }) => part.text ?? '').join('\n')
      expect(secondText).toContain('# Current environment')
      expect(secondText).toContain('Git branch: main (uncommitted changes)')
    }
  )

  it('discards a plan session when the matching tool result is never acknowledged', async () => {
    const workspace = makeWorkspace()
    const conversation = makeConversation(workspace.id, { cwd: '/repo' })
    upsertChatMessage({
      id: 'user-orphan',
      conversationId: conversation.id,
      role: 'user',
      parts: [{ type: 'text', id: 'text-orphan', text: 'Make a plan.' }],
      createdAt: 1,
    })
    const manager = new FakeManager()
    manager.emitToolResult = false
    const events: Array<{ kind: string; [key: string]: unknown }> = []

    const outcome = await runClaudeChat({
      conversationId: conversation.id,
      projectId: workspace.id,
      cwd: '/repo',
      selection: { providerId: 'builtin_claude_subscription', modelId: 'sonnet' },
      mode: 'plan',
      permMode: 'ask',
      manager: manager as unknown as ClaudeSubscriptionManager,
      accountIdentity: identity,
      broker: { assert: vi.fn(), on: vi.fn() } as never,
      questionBroker: { ask: vi.fn() } as never,
      emit: (event) => events.push(event as (typeof events)[number]),
      signal: new AbortController().signal,
    })

    expect(outcome).toEqual({ planSubmitted: false, sessionId: 'claude-session-1' })
    expect(getClaudeSessionBinding(conversation.id)).toBeNull()
    expect(manager.deleteManagedSession).toHaveBeenCalledWith('claude-session-1', '/repo')
    const planCall = listChatMessages(conversation.id)
      .flatMap((message) => message.parts)
      .find((part) => part.type === 'tool' && part.toolCallId === 'tool-plan-1')
    expect(planCall).toMatchObject({
      type: 'tool',
      state: {
        status: 'error',
        error: expect.stringContaining('did not acknowledge'),
      },
    })
    expect(events.some((event) => event.kind === 'error')).toBe(true)
  })

  it('preserves disjoint cache buckets and usage for provider-native compaction', async () => {
    const workspace = makeWorkspace()
    const conversation = makeConversation(workspace.id, { cwd: '/repo' })
    upsertChatMessage({
      id: 'user-before-compact',
      conversationId: conversation.id,
      role: 'user',
      parts: [{ type: 'text', id: 'text-before-compact', text: 'Make a plan.' }],
      createdAt: 1,
    })
    await runClaudeChat({
      conversationId: conversation.id,
      projectId: workspace.id,
      cwd: '/repo',
      selection: { providerId: 'builtin_claude_subscription', modelId: 'sonnet' },
      mode: 'plan',
      permMode: 'ask',
      reasoningEffort: 'high',
      fastMode: true,
      manager: new FakeManager() as unknown as ClaudeSubscriptionManager,
      accountIdentity: identity,
      broker: { assert: vi.fn(), on: vi.fn() } as never,
      questionBroker: { ask: vi.fn() } as never,
      emit: vi.fn(),
      signal: new AbortController().signal,
    })
    const manager = new CompactManager()

    const result = await compactClaudeSession({
      conversationId: conversation.id,
      projectId: workspace.id,
      cwd: '/repo',
      selection: { providerId: 'builtin_claude_subscription', modelId: 'sonnet' },
      mode: 'plan',
      permMode: 'ask',
      reasoningEffort: 'high',
      fastMode: true,
      manager: manager as unknown as ClaudeSubscriptionManager,
      accountIdentity: identity,
      broker: { assert: vi.fn(), on: vi.fn() } as never,
      questionBroker: { ask: vi.fn() } as never,
      signal: new AbortController().signal,
    })

    expect(result).toMatchObject({
      success: true,
      tokensRemoved: 320,
      usage: {
        input: 120,
        output: 8,
        cacheRead: 40,
        cacheCreate: 10,
        totalInput: 170,
        runtimeEstimatedCostUsd: 0.0123,
      },
    })
    expect(manager.calls[0]).toMatchObject({
      prompt: '/compact',
      options: {
        resume: 'claude-session-1',
        settingSources: [],
        strictMcpConfig: true,
        allowedTools: [],
      },
    })
    expect(manager.query.getContextUsage).toHaveBeenCalledOnce()
    expect(manager.query.close).toHaveBeenCalledOnce()
  })

  it('continues provider-native compaction when live context usage times out', async () => {
    const workspace = makeWorkspace()
    const conversation = makeConversation(workspace.id, { cwd: '/repo' })
    upsertChatMessage({
      id: 'user-before-compact-timeout',
      conversationId: conversation.id,
      role: 'user',
      parts: [{ type: 'text', id: 'text-before-compact-timeout', text: 'Make a plan.' }],
      createdAt: 1,
    })
    await runClaudeChat({
      conversationId: conversation.id,
      projectId: workspace.id,
      cwd: '/repo',
      selection: { providerId: 'builtin_claude_subscription', modelId: 'sonnet' },
      mode: 'plan',
      permMode: 'ask',
      manager: new FakeManager() as unknown as ClaudeSubscriptionManager,
      accountIdentity: identity,
      broker: { assert: vi.fn(), on: vi.fn() } as never,
      questionBroker: { ask: vi.fn() } as never,
      emit: vi.fn(),
      signal: new AbortController().signal,
    })
    const manager = new CompactManager(true)

    const result = await compactClaudeSession({
      conversationId: conversation.id,
      projectId: workspace.id,
      cwd: '/repo',
      selection: { providerId: 'builtin_claude_subscription', modelId: 'sonnet' },
      mode: 'plan',
      permMode: 'ask',
      manager: manager as unknown as ClaudeSubscriptionManager,
      accountIdentity: identity,
      broker: { assert: vi.fn(), on: vi.fn() } as never,
      questionBroker: { ask: vi.fn() } as never,
      signal: new AbortController().signal,
    })

    expect(result).toMatchObject({
      success: true,
      context: {
        totalTokens: 178,
        maxTokens: 200_000,
      },
    })
    expect(manager.query.getContextUsage).toHaveBeenCalledOnce()
    expect(manager.query.close).toHaveBeenCalledOnce()
  })

  it('persists ephemeral messages and cleans sessions without changing the main binding', async () => {
    const workspace = makeWorkspace()
    const conversation = makeConversation(workspace.id, { cwd: '/repo' })
    putClaudeSessionBinding({
      conversationId: conversation.id,
      sessionId: 'claude-main',
      modelId: 'sonnet',
      effort: 'high',
      fastMode: false,
      cwd: '/repo',
      harnessProfile: 'maestrly-claude-v1',
      promptHash: 'main-prompt',
      toolSignature: 'main-tools',
      lastMessageId: 'main-assistant',
      lastAssistantUuid: 'sdk-main',
      accountFingerprint: identity.fingerprint ?? 'sha256:claude-account',
      accountEpoch: identity.epoch,
      usage: {
        inputTokens: 10,
        outputTokens: 2,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        costUsd: 0,
        turns: 1,
        durationMs: 0,
        durationApiMs: 0,
      },
      context: null,
    })
    const mainBefore = structuredClone(getClaudeSessionBinding(conversation.id))
    const executionId = 'exec-claude-1'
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
      id: 'iso-user-claude',
      conversationId: conversation.id,
      role: 'user',
      parts: [{ type: 'text', id: 'iso-user-claude-text', text: 'revise isolated' }],
      createdAt: 1,
      ...messageMeta,
    })
    const manager = new StreamingTextManager()
    await runClaudeChat({
      conversationId: conversation.id,
      projectId: workspace.id,
      cwd: '/repo',
      selection: { providerId: 'builtin_claude_subscription', modelId: 'sonnet' },
      mode: 'ask',
      permMode: 'ask',
      manager: manager as unknown as ClaudeSubscriptionManager,
      accountIdentity: identity,
      broker: { assert: vi.fn(), on: vi.fn() } as never,
      questionBroker: { ask: vi.fn() } as never,
      emit: () => undefined,
      signal: new AbortController().signal,
      ephemeralSession: true,
      messageMeta,
    })

    expect(getClaudeSessionBinding(conversation.id)).toEqual(mainBefore)
    expect(manager.deleteManagedSession).toHaveBeenCalledWith('claude-stream-session', '/repo')
    const assistants = listChatMessages(conversation.id).filter(
      (m) => m.role === 'assistant' && m.executionScope?.kind === 'review-loop'
    )
    expect(assistants).toHaveLength(1)
    expect(assistants[0]?.parts.some((p) => p.type === 'text' && p.text.includes('Hello!'))).toBe(true)
    expect(assistants[0]?.usage).toMatchObject({ input: expect.any(Number), output: expect.any(Number) })
  })
})

// Transport fixtures deliberately omit the tool_result ACK after the host side effect.
describe('Claude account rotation', () => {
  beforeEach(() => {
    freshDb()
    h.runClaudeSubagent.mockReset()
    h.resolveSubagentExecutionProfile.mockReset()
    h.listAgents.mockResolvedValue([])
    h.buildMcpTools.mockReset()
    h.buildMcpTools.mockResolvedValue({ tools: {}, close: vi.fn(async () => {}) })
    h.buildAppTools.mockResolvedValue({ tools: {}, close: vi.fn(async () => {}) })
  })
  afterEach(() => {
    h.claudeManagers.clear()
    closeDb()
  })

  type RotationStream = (
    options: any,
    input: AsyncIterator<SDKUserMessage>,
    initial: SDKUserMessage
  ) => AsyncGenerator<SDKMessage>

  function rotationManager(accountId: string, stream: RotationStream) {
    const received: string[] = []
    const manager = {
      accountId,
      getStatusSnapshot: () => ({ authenticated: true, accountFingerprint: accountId, accountEpoch: 1 }),
      assertAccountIdentity: vi.fn(),
      assertSubscriptionRuntimeAccount: vi.fn(),
      deleteManagedSession: vi.fn(async () => {}),
      createQuery: vi.fn((input: { prompt: AsyncIterable<SDKUserMessage>; options?: unknown }) => ({
        close: vi.fn(),
        interrupt: vi.fn(async () => {}),
        initializationResult: vi.fn(async () => ({ account: { apiProvider: 'firstParty' } })),
        getContextUsage: vi.fn(async () => ({ totalTokens: 200, maxTokens: 200_000, model: 'claude-sonnet' })),
        async *[Symbol.asyncIterator]() {
          const reader = input.prompt[Symbol.asyncIterator]()
          const prompt = await reader.next()
          received.push(JSON.stringify(prompt.value))
          yield* stream(input.options, reader, prompt.value)
        },
      })),
    }
    h.claudeManagers.set(accountId, manager)
    return { manager, received }
  }

  async function setupRotation(streamA: RotationStream) {
    const { getSubscriptionFailoverRouter } = await import('../../src/main/chat/subscription-failover/router')
    const { tool, jsonSchema } = await import('ai')
    const router = getSubscriptionFailoverRouter()
    const workspace = makeWorkspace()
    const conversation = makeConversation(workspace.id, { cwd: '/repo' })
    upsertChatMessage({
      id: 'rotation-user',
      conversationId: conversation.id,
      role: 'user',
      parts: [{ type: 'text', id: 'rotation-prompt', text: 'Finish the existing work.' }],
      createdAt: 1,
    })
    const effect = vi.fn(async () => 'effect-recorded')
    h.buildMcpTools.mockResolvedValue({
      tools: {
        record_effect: tool({
          description: 'Record a test effect',
          inputSchema: jsonSchema({ type: 'object', properties: {} }),
          execute: effect,
        }),
      },
      close: vi.fn(async () => {}),
    } as never)
    const a = rotationManager('acc_rotation_a', streamA)
    const b = rotationManager('acc_rotation_b', async function* () {
      yield {
        ...finalAssistant('answer-b', [{ type: 'text', text: 'Finished on B.' }]),
        session_id: 'session-b',
      } as SDKMessage
      yield resultMessage('session-b')
    })
    const target = (manager: typeof a.manager): ClaudeRuntimeTarget => ({
      providerId: `builtin_claude_subscription@${manager.accountId}`,
      accountId: manager.accountId,
      manager: manager as unknown as ClaudeSubscriptionManager,
      accountIdentity: { fingerprint: manager.accountId, epoch: 1 },
      model: { value: 'sonnet', displayName: 'Sonnet', description: '', resolvedModel: 'claude-sonnet' },
      runtimeModelId: 'claude-sonnet',
      fastMode: false,
      maestrlyUltra: false,
      contextWindow: 200_000,
    })
    const targetA = target(a.manager)
    const targetB = target(b.manager)
    router.resetProvider(targetA.providerId)
    router.resetProvider(targetB.providerId)
    const events: ChatStreamEvent[] = []
    const transitions = vi.fn()
    const resolve = vi.fn<NonNullable<RunClaudeChatArgs['resolveNextTarget']>>(async () => ({
      ok: true as const,
      target: targetB,
    }))
    const controller = new AbortController()
    const args = {
      conversationId: conversation.id,
      projectId: workspace.id,
      cwd: '/repo',
      selection: { providerId: targetA.providerId, modelId: 'sonnet' },
      resolvedModelId: 'claude-sonnet',
      mode: 'agent' as const,
      permMode: 'ask' as const,
      manager: targetA.manager,
      accountIdentity: targetA.accountIdentity,
      initialTarget: targetA,
      failoverChain: [targetA.providerId, targetB.providerId],
      resolveNextTarget: resolve,
      onFailoverTransition: transitions,
      broker: { assert: vi.fn(), on: vi.fn() } as never,
      questionBroker: { ask: vi.fn() } as never,
      emit: (event: ChatStreamEvent) => events.push(event),
      signal: controller.signal,
    }
    return { args, a, b, events, transitions, resolve, controller, effect, conversation, targetA, targetB, router }
  }

  async function* quotaAfterTool(options: any): AsyncGenerator<SDKMessage> {
    yield {
      ...finalAssistant('answer-a', [
        { type: 'text', text: 'Work started on A.' },
        { type: 'tool_use', id: 'effect-call', name: 'mcp__maestrly__record_effect', input: {} },
      ]),
      session_id: 'session-a',
    } as SDKMessage
    const hook = options.hooks.PreToolUse[0].hooks[0]
    await hook(
      {
        hook_event_name: 'PreToolUse',
        tool_name: 'mcp__maestrly__record_effect',
        tool_input: {},
        tool_use_id: 'effect-call',
      },
      'effect-call',
      { signal: new AbortController().signal }
    )
    await options.mcpServers.maestrly.instance._registeredTools.record_effect.handler({}, {})
    yield errorResultMessage(['Usage limit reached'], 'session-a')
    yield {
      type: 'rate_limit_event',
      uuid: '00000000-0000-4000-8000-000000000001',
      session_id: 'session-a',
      rate_limit_info: { status: 'rejected', rateLimitType: 'five_hour' },
    } as SDKMessage
  }

  it('folds concurrent instructions after tools and resumes from the last consumed row', async () => {
    const onSteering = vi.fn<(port: ActiveSteering | null) => void>()
    const onSteeringConsumed = vi.fn()
    const onSteeringFailed = vi.fn()
    const run = await setupRotation(async function* (options, input, initial) {
      if (options.resume) {
        yield* answerAttempt('session-a', 'follow-up', 'Resumed.')
        return
      }
      const tool = finalAssistant('tool-request', [{ type: 'tool_use', id: 'read-file', name: 'Read', input: {} }])
      if (tool.type !== 'assistant') throw new Error('Expected an assistant frame')
      yield {
        ...tool,
        session_id: 'session-a',
        message: { ...tool.message, stop_reason: 'tool_use' },
      } as SDKMessage
      const port = onSteering.mock.calls[0][0]!
      const send = async (text: string, id: string) => {
        expect(await port.steer(text, id)).toBe('accepted')
        upsertChatMessage({
          conversationId: run.conversation.id,
          id,
          role: 'user',
          parts: [{ type: 'text', id: id + '-part', text }],
          createdAt: Date.now(),
          steering: { status: 'queued' },
        })
      }
      const sends = Promise.all([send('/compact @private', 'instruction-one'), send('Also verify', 'instruction-two')])
      const first: SDKUserMessage = (await input.next()).value
      const second: SDKUserMessage = (await input.next()).value
      await sends
      expect(first).toMatchObject({
        type: 'user',
        origin: { kind: 'human' },
        parent_tool_use_id: null,
        client_composed: true,
        priority: 'next',
        message: { role: 'user', content: [{ type: 'text', text: '/compact @private' }] },
      })
      expect(second.message.content).toEqual([{ type: 'text', text: 'Also verify' }])
      const uuids = [initial.uuid, first.uuid, second.uuid]
      expect(new Set(uuids).size).toBe(3)
      for (const uuid of uuids) expect(uuid).toMatch(/^[0-9a-f-]{36}$/)
      yield {
        type: 'user',
        session_id: 'session-a',
        parent_tool_use_id: null,
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'read-file', content: 'Done' }] },
      } as SDKMessage
      yield {
        ...finalAssistant('final-answer', [{ type: 'text', text: 'Verified.' }]),
        session_id: 'session-a',
      } as SDKMessage
      const eof = input.next()
      yield { ...resultMessage('session-a'), user_message_uuid: second.uuid, user_message_uuids: uuids } as SDKMessage
      expect((await eof).done).toBe(true)
      expect(getClaudeSessionBinding(run.conversation.id)).toBeNull()
    })
    await runClaudeChat({ ...run.args, onSteering, onSteeringConsumed, onSteeringFailed })
    expect(run.events.at(-1)?.kind).toBe('finish')
    expect(run.a.manager.assertSubscriptionRuntimeAccount).toHaveBeenCalledBefore(onSteering)
    expect(onSteering.mock.calls).toEqual([[expect.any(Object)], [null]])
    const assistantRow = listChatMessages(run.conversation.id).find((m) => m.role === 'assistant')!
    // Even when Claude only echoes the UUIDs on `result`, both instructions anchor after the pre-steer tool call
    // and before the post-steer `Verified.` answer.
    expect(onSteeringConsumed.mock.calls).toEqual([
      ['instruction-one', { assistantMessageId: assistantRow.id, afterPartId: 'read-file' }],
      ['instruction-two', { assistantMessageId: assistantRow.id, afterPartId: 'read-file' }],
    ])
    expect(onSteeringFailed).not.toHaveBeenCalled()
    expect(run.a.manager.createQuery.mock.results[0].value.interrupt).not.toHaveBeenCalled()
    const conversationId = run.conversation.id
    expect(getClaudeMessageMapping(conversationId, 'rotation-user')?.sdkUserUuid).toBe(
      JSON.parse(run.a.received[0]).uuid
    )
    expect(getClaudeMessageMapping(conversationId, 'instruction-two')).toMatchObject({
      sdkUserUuid: expect.any(String),
      sdkAssistantUuid: 'final-answer',
    })
    expect(getClaudeSessionBinding(conversationId)).toMatchObject({
      lastMessageId: 'instruction-two',
      sessionId: 'session-a',
    })
    upsertChatMessage({
      conversationId,
      id: 'next-user',
      role: 'user',
      parts: [{ type: 'text', id: 'next', text: 'Continue' }],
      createdAt: Date.now(),
    })
    await runClaudeChat(run.args)
    expect(run.a.manager.createQuery.mock.calls[1][0].options).toMatchObject({ resume: 'session-a' })
    expect(run.a.received[1]).not.toContain('Also verify')
    expect(run.events.at(-1)?.kind).toBe('finish')
  })

  it('drains late results after input EOF and fails only instructions without receipts', async () => {
    const onSteering = vi.fn<(port: ActiveSteering | null) => void>()
    const onSteeringFailed = vi.fn()
    const run = await setupRotation(async function* (_options, input, initial) {
      const port = onSteering.mock.calls[0][0]!
      const sends = Promise.all([port.steer('Late', 'late-message'), port.steer('Dropped', 'dropped-message')])
      const late = (await input.next()).value
      const dropped = (await input.next()).value
      expect(await sends).toEqual(['accepted', 'accepted'])
      yield { ...resultMessage('session-a'), user_message_uuid: initial.uuid } as SDKMessage
      expect((await input.next()).done).toBe(true)
      expect(await port.steer('Too late', 'extra-message')).toBe('target-unavailable')
      expect(onSteeringFailed).not.toHaveBeenCalled()
      yield {
        ...finalAssistant('nested', []),
        parent_tool_use_id: 'task',
        user_message_uuids: [dropped.uuid],
      } as SDKMessage
      yield { ...resultMessage('session-a'), user_message_uuid: late.uuid, total_cost_usd: 0.03 } as SDKMessage
    })
    await runClaudeChat({ ...run.args, onSteering, onSteeringFailed })
    expect(run.events.at(-1)?.kind).toBe('finish')
    expect(onSteeringFailed.mock.calls).toEqual([['dropped-message']])
    // Neither synthetic send created a durable user row. A mapping must not break the binding.
    const assistant = listChatMessages(run.conversation.id).find((message) => message.role === 'assistant')!
    expect(getClaudeSessionBinding(run.conversation.id)?.lastMessageId).toBe(assistant.id)
    expect(getClaudeSessionBinding(run.conversation.id)?.usage).toMatchObject({
      inputTokens: 240,
      outputTokens: 16,
      costUsd: 0.03,
    })
  })

  it('retires the failed port and carries only confirmed instructions into fallback context', async () => {
    const onSteering = vi.fn<(port: ActiveSteering | null) => void>()
    const onSteeringFailed = vi.fn()
    const run = await setupRotation(async function* (_options, input) {
      const port = onSteering.mock.calls[0][0]!
      const sends = Promise.all([
        port.steer('Keep the tests', 'instruction-one'),
        port.steer('Never replay this', 'instruction-two'),
      ])
      const first = (await input.next()).value
      await input.next()
      expect(await sends).toEqual(['accepted', 'accepted'])
      yield {
        ...finalAssistant('answer-a', [{ type: 'text', text: 'Started' }]),
        session_id: 'session-a',
        user_message_uuids: [first.uuid],
      } as SDKMessage
      yield errorResultMessage(["You've hit your usage limit"], 'session-a')
    })
    await runClaudeChat({ ...run.args, onSteering, onSteeringFailed })
    expect(run.events.at(-1)?.kind).toBe('finish')
    expect(onSteering.mock.calls).toEqual([[expect.any(Object)], [null], [expect.any(Object)], [null]])
    expect(await onSteering.mock.calls[0][0]!.steer('Late', 'instruction-late')).toBe('target-unavailable')
    expect(await onSteering.mock.calls[2][0]!.steer('Duplicate', 'instruction-two')).toBe('uncertain')
    expect(onSteeringFailed.mock.calls).toEqual([['instruction-two']])
    expect(run.b.received[0].match(/Keep the tests/g)).toHaveLength(1)
    expect(run.b.received[0]).not.toContain('Never replay this')
  })

  it.each(['abort', 'error'] as const)('settles outstanding input on %s', async (exit) => {
    const onSteering = vi.fn<(port: ActiveSteering | null) => void>()
    const onSteeringFailed = vi.fn()
    const run = await setupRotation(async function* (_options, input) {
      yield partialMessage('stream', { type: 'message_stop' })
      const port = onSteering.mock.calls[0][0]!
      const read = input.next()
      await port.steer('Not consumed', 'instruction-one')
      await read
      if (exit === 'error') throw new Error('SDK transport closed')
      const eof = input.next()
      run.controller.abort()
      await eof
    })
    await runClaudeChat({ ...run.args, onSteering, onSteeringFailed })
    expect(run.events.at(-1)?.kind).toBe(exit === 'error' ? 'error' : 'aborted')
    expect(onSteering.mock.calls).toEqual([[expect.any(Object)], [null]])
    expect(onSteeringFailed.mock.calls).toEqual([['instruction-one']])
    expect(run.b.manager.createQuery).not.toHaveBeenCalled()
  })

  it('keeps the original one-shot input when a prompt hook must run', async () => {
    const hooks = await import('../../src/main/chat/plugin-hooks')
    const hook = vi.spyOn(hooks, 'hasHookEvent').mockReturnValue(true)
    try {
      const onSteering = vi.fn()
      const run = await setupRotation(async function* (_options, input) {
        expect((await input.next()).done).toBe(true)
        yield resultMessage('session-a')
      })
      await runClaudeChat({ ...run.args, onSteering })
      expect(run.events.at(-1)?.kind).toBe('finish')
      expect(hook).toHaveBeenCalledWith(run.conversation.id, run.args.mode, 'UserPromptSubmit')
      expect(onSteering).not.toHaveBeenCalled()
    } finally {
      hook.mockRestore()
    }
  })

  it('never exposes input before account validation', async () => {
    const onSteering = vi.fn()
    const run = await setupRotation(async function* () {
      yield resultMessage('session-a')
    })
    run.a.manager.assertSubscriptionRuntimeAccount.mockImplementationOnce(() => {
      throw new Error('Account mismatch')
    })
    await runClaudeChat({ ...run.args, onSteering })
    expect(run.events.at(-1)?.kind).toBe('error')
    expect(run.a.received).toEqual([])
    expect(onSteering).not.toHaveBeenCalled()
  })

  it('continues the same bubble with a completed tool missing its SDK acknowledgment', async () => {
    const run = await setupRotation(quotaAfterTool)
    await runClaudeChat(run.args)
    expect(run.effect).toHaveBeenCalledTimes(1)
    expect(run.b.received).toHaveLength(1)
    expect(run.b.received[0]).toContain('effect-recorded')
    expect(run.b.received[0]).toContain('Work started on A.')
    expect(
      listChatMessages(run.conversation.id).find((message) => message.role === 'assistant')?.contextSnapshot
    ).toMatchObject({ usedTokens: 200, model: run.args.selection, quality: 'measured' })
    expect(run.b.manager.createQuery.mock.calls[0][0].options).not.toHaveProperty('resume')
    expect(run.events.filter((e) => e.kind === 'message-start')).toHaveLength(1)
    expect(run.events.filter((e) => ['finish', 'error', 'aborted'].includes(e.kind))).toHaveLength(1)
    expect(run.events.at(-1)?.kind).toBe('finish')
    expect(run.transitions).toHaveBeenCalledTimes(1)
    expect(run.router.getHealth(run.targetA.providerId).exhaustion?.generation).toBe(1)
    expect(getClaudeSessionBinding(run.conversation.id)).toMatchObject({
      sessionId: 'session-b',
      accountId: run.targetB.accountId,
    })
    expect(run.a.manager.deleteManagedSession).toHaveBeenCalledWith('session-a', '/repo')
    const assistant = listChatMessages(run.conversation.id).find((m) => m.role === 'assistant')!
    expect(assistant.usage).toMatchObject({ input: 240, output: 16, runtimeEstimatedCostUsd: 0.0246 })
  })

  it('rotates an ephemeral review-loop round with a frozen model and deletes each account session', async () => {
    const run = await setupRotation(quotaAfterTool)
    for (const manager of [run.a.manager, run.b.manager])
      Object.assign(manager, { resolveModelId: vi.fn(async () => 'claude-sonnet') })
    const messageMeta = {
      internal: true as const,
      executionScope: {
        kind: 'review-loop' as const,
        executionId: 'exec-rotation',
        loopId: 'loop-rotation',
        iteration: 1,
        maxIterations: 3,
      },
    }
    upsertChatMessage({
      id: 'rotation-loop-user',
      conversationId: run.conversation.id,
      role: 'user',
      parts: [{ type: 'text', id: 'rotation-loop-prompt', text: 'Apply the review findings.' }],
      createdAt: 2,
      ...messageMeta,
    })

    const onSteering = vi.fn()
    await runClaudeChat({
      ...run.args,
      onSteering,
      ephemeralSession: true,
      frozenResolvedModelId: 'claude-sonnet',
      messageMeta,
    })

    expect(onSteering).not.toHaveBeenCalled()
    expect(run.resolve).toHaveBeenCalled()
    expect(run.b.manager.createQuery).toHaveBeenCalledOnce()
    expect(run.b.received[0]).toContain('Apply the review findings.')
    expect(run.events.at(-1)?.kind).toBe('finish')
    expect(run.router.getHealth(run.targetA.providerId).state).toBe('exhausted')
    expect(run.a.manager.deleteManagedSession).toHaveBeenCalledWith('session-a', '/repo')
    expect(run.b.manager.deleteManagedSession).toHaveBeenCalledWith('session-b', '/repo')
    expect(getClaudeSessionBinding(run.conversation.id)).toBeNull()
  })

  it('does not rotate generic transport failures', async () => {
    const run = await setupRotation(async function* () {
      yield errorResultMessage(['HTTP 429 request throttled'], 'session-a')
    })
    await runClaudeChat(run.args)
    expect(run.resolve).not.toHaveBeenCalled()
    expect(run.b.manager.createQuery).not.toHaveBeenCalled()
    expect(run.events.filter((e) => e.kind === 'error')).toHaveLength(1)
  })

  it('honors Stop while resolving the next account', async () => {
    const run = await setupRotation(quotaAfterTool)
    run.resolve.mockImplementation(async () => {
      run.controller.abort()
      return { ok: true, target: run.targetB }
    })
    await runClaudeChat(run.args)
    expect(run.b.manager.createQuery).not.toHaveBeenCalled()
    expect(run.events.filter((e) => e.kind === 'aborted')).toHaveLength(1)
    expect(run.events.filter((e) => e.kind === 'error')).toHaveLength(0)
  })

  it.each(['quota-exhausted', 'unavailable'] as const)('emits one correctly typed terminal for %s', async (reason) => {
    const run = await setupRotation(quotaAfterTool)
    run.resolve.mockResolvedValue({ ok: false, error: 'no-eligible-account', reason, message: reason })
    await runClaudeChat(run.args)
    const failures = run.events.filter((event) => event.kind === 'error')
    expect(failures).toHaveLength(1)
    expect(failures[0]).toMatchObject({ message: reason })
    if (reason === 'quota-exhausted') expect(failures[0]).toHaveProperty('code', 'claude-accounts-exhausted')
    else expect(failures[0]).not.toHaveProperty('code')
    expect(run.b.manager.createQuery).not.toHaveBeenCalled()
    const assistant = listChatMessages(run.conversation.id).find((message) => message.role === 'assistant')!
    expect(assistant.usage).toMatchObject({ input: 120, output: 8, runtimeEstimatedCostUsd: 0.0123 })
  })

  it('releases a half-open target if Stop arrives at final admission', async () => {
    const run = await setupRotation(quotaAfterTool)
    run.resolve.mockImplementation(async ({ admit }) => {
      if (admit) {
        run.router.markExhausted(run.targetB.providerId, {
          reason: 'old quota',
          source: 'probe',
          now: Date.now() - 300_001,
        })
        const admission = run.router.tryAdmit(run.targetB.providerId)
        if (!admission.ok) throw new Error('Probe should be due')
        run.targetB.availabilityLease = admission.lease
        run.controller.abort()
      }
      return { ok: true, target: run.targetB }
    })
    await runClaudeChat(run.args)
    expect(run.b.manager.createQuery).not.toHaveBeenCalled()
    expect(run.events.filter((event) => event.kind === 'aborted')).toHaveLength(1)
    const { listClaudeAttempts } = await import('../../src/main/chat/subscription-failover/claude-attempts')
    expect(listClaudeAttempts()).toHaveLength(0)
    expect(run.router.getHealth(run.targetB.providerId).state).toBe('exhausted')
    expect(run.router.tryAdmit(run.targetB.providerId).ok).toBe(true)
  })

  it('rotates initialization quota without creating a second assistant bubble', async () => {
    const run = await setupRotation(quotaAfterTool)
    run.a.manager.createQuery.mockImplementation(() => {
      throw new Error("You've hit your usage limit")
    })
    await runClaudeChat(run.args)
    expect(run.effect).not.toHaveBeenCalled()
    expect(run.b.received[0]).toContain('Finish the existing work.')
    expect(run.events.filter((event) => event.kind === 'message-start')).toHaveLength(1)
    expect(run.events.filter((event) => event.kind === 'finish')).toHaveLength(1)
  })

  it.each(['unavailable', 'empty'] as const)('blocks overfull failover when compaction is %s', async (failure) => {
    const run = await setupRotation(quotaAfterTool)
    run.targetB.contextWindow = 24_000
    run.effect.mockResolvedValue('recorded-effect '.repeat(5_000))
    await runClaudeChat({
      ...run.args,
      ...(failure === 'empty' ? { compactHistory: async () => ({ summary: '' }) } : {}),
    })
    expect(run.b.manager.createQuery).not.toHaveBeenCalled()
    expect(run.resolve.mock.calls.every(([input]) => input.admit === false)).toBe(true)
    expect(run.events).toContainEqual(
      expect.objectContaining({
        kind: 'error',
        message: expect.stringContaining('compaction'),
      })
    )
  })

  it('compacts the full checkpoint before admitting a smaller fallback', async () => {
    const run = await setupRotation(quotaAfterTool)
    run.targetB.contextWindow = 24_000
    run.effect.mockResolvedValue('recorded-effect '.repeat(5_000))
    const compactHistory = vi.fn(async () => {
      expect(run.resolve.mock.calls.every(([input]) => input.admit === false)).toBe(true)
      return {
        summary: 'The effect completed on A. Continue without repeating it.',
        usage: { input: 5, output: 2, cacheRead: 0, cacheCreate: 0, totalInput: 5 },
      }
    })
    await runClaudeChat({ ...run.args, compactHistory })
    expect(compactHistory).toHaveBeenCalledOnce()
    expect(run.b.received[0]).toContain('The effect completed on A.')
    expect(run.b.received[0]).not.toContain('recorded-effect recorded-effect')
    expect(run.events.filter((event) => event.kind === 'compaction')).toHaveLength(1)
    expect(run.events.filter((event) => event.kind === 'finish')).toHaveLength(1)
  })

  it.each([0, 20_000, 360_000])('waits for %i ms of admitted work during quota recovery', async (duration) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    let started!: () => void
    const toolStarted = new Promise<void>((resolve) => {
      started = resolve
    })
    try {
      const run = await setupRotation(async function* (options) {
        yield {
          ...finalAssistant('running-a', [
            { type: 'tool_use', id: 'slow-call', name: 'mcp__maestrly__record_effect', input: {} },
          ]),
          session_id: 'session-a',
        } as SDKMessage
        await options.hooks.PreToolUse[0].hooks[0](
          {
            hook_event_name: 'PreToolUse',
            tool_name: 'mcp__maestrly__record_effect',
            tool_input: {},
            tool_use_id: 'slow-call',
          },
          'slow-call',
          { signal: new AbortController().signal }
        )
        void options.mcpServers.maestrly.instance._registeredTools.record_effect.handler({}, {}).catch(() => {})
        await toolStarted
        yield {
          type: 'rate_limit_event',
          uuid: '00000000-0000-4000-8000-000000000002',
          session_id: 'session-a',
          rate_limit_info: { status: 'rejected' },
        } as SDKMessage
      })
      run.effect.mockImplementation(
        () =>
          new Promise<string>((resolve) => {
            started()
            setTimeout(() => resolve('slow-effect-completed'), duration)
          })
      )
      const promise = runClaudeChat(run.args)
      await toolStarted
      for (let i = 0; i < 30; i++) await Promise.resolve()
      expect(run.b.manager.createQuery).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(duration)
      await promise
      expect(run.effect).toHaveBeenCalledOnce()
      expect(run.b.received[0]).toContain('slow-effect-completed')
      expect(run.events.filter((event) => event.kind === 'finish')).toHaveLength(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it.each(['rate-event', 'result'])(
    'publishes %s exhaustion before waiting for a recovering managed child',
    async (failureKind) => {
      let started!: () => void
      const childStarted = new Promise<void>((resolve) => {
        started = resolve
      })
      let childFinished!: () => void
      const childDone = new Promise<void>((resolve) => {
        childFinished = resolve
      })
      const run = await setupRotation(async function* (options) {
        const input = { agent: 'general-purpose', prompt: 'Finish the child work.' }
        yield {
          ...finalAssistant('parent-a', [{ type: 'tool_use', id: 'child-task', name: 'mcp__maestrly__task', input }]),
          session_id: 'session-a',
        } as SDKMessage
        await options.hooks.PreToolUse[0].hooks[0](
          {
            hook_event_name: 'PreToolUse',
            tool_name: 'mcp__maestrly__task',
            tool_input: input,
            tool_use_id: 'child-task',
          },
          'child-task',
          { signal: new AbortController().signal }
        )
        void options.mcpServers.maestrly.instance._registeredTools.task.handler(input, {}).catch(() => {})
        await childStarted
        if (failureKind === 'result') {
          yield errorResultMessage(["You've hit your usage limit"], 'session-a')
          await childDone
        } else {
          yield {
            type: 'rate_limit_event',
            uuid: '00000000-0000-4000-8000-000000000003',
            session_id: 'session-a',
            rate_limit_info: { status: 'rejected' },
          } as SDKMessage
        }
      })
      const definition = {
        name: 'general-purpose',
        description: 'Worker',
        prompt: 'Complete the work.',
        source: 'built-in',
      }
      const profile = {
        version: 1,
        agentName: definition.name,
        effective: {
          providerId: run.targetA.providerId,
          modelId: 'sonnet',
          configuredEffort: 'off',
          source: 'conversation-default',
          candidateIndex: 0,
        },
        attempts: [],
      }
      h.listAgents.mockResolvedValue([definition])
      h.resolveSubagentExecutionProfile.mockResolvedValue({ definition, profile })
      h.runClaudeSubagent.mockImplementation(async () => {
        started()
        await vi.waitFor(() => expect(run.router.getHealth(run.targetA.providerId).state).toBe('exhausted'))
        childFinished()
        return {
          text: 'Child recovered and completed without redispatch.',
          model: { providerId: run.targetB.providerId, modelId: 'sonnet' },
          usage: { input: 4, output: 2, cacheRead: 0, cacheCreate: 0, totalInput: 4 },
        }
      })
      await runClaudeChat(run.args)
      expect(h.runClaudeSubagent).toHaveBeenCalledTimes(1)
      expect(run.b.received[0]).toContain('Child recovered and completed without redispatch.')
      const assistant = listChatMessages(run.conversation.id).find((message) => message.role === 'assistant')!
      expect(assistant.parts.filter((part) => part.type === 'tool' && part.toolCallId === 'child-task')).toHaveLength(1)
      expect(assistant.usage).toMatchObject({ subInput: 4, subOutput: 2 })
      expect(run.events.filter((event) => event.kind === 'finish')).toHaveLength(1)
    }
  )

  it('retires a quota-blocked native compact session before requesting a portable summary', async () => {
    const run = await setupRotation(async function* () {
      yield {
        ...finalAssistant('native-a', [{ type: 'text', text: 'Initial work.' }]),
        session_id: 'session-a',
      } as SDKMessage
      yield resultMessage('session-a')
    })
    await runClaudeChat(run.args)
    Object.assign(run.a.manager, { listModels: vi.fn(async () => []) })
    const query = {
      close: vi.fn(),
      interrupt: vi.fn(async () => {}),
      initializationResult: vi.fn(async () => ({ account: { apiProvider: 'firstParty' } })),
      getContextUsage: vi.fn(async () => ({ totalTokens: 200, maxTokens: 200_000, model: 'claude-sonnet' })),
      async *[Symbol.asyncIterator]() {
        yield errorResultMessage(["You've hit your usage limit"], 'session-a')
        yield {
          type: 'rate_limit_event',
          uuid: '00000000-0000-4000-8000-000000000004',
          session_id: 'session-a',
          rate_limit_info: { status: 'rejected' },
        } as SDKMessage
      },
    }
    run.a.manager.createQuery.mockReturnValue(query)
    const compactHistory = vi.fn(async () => {
      expect(getClaudeSessionBinding(run.conversation.id)).toBeNull()
      return {
        summary: 'Portable continuation.',
        usage: { input: 3, output: 2, cacheRead: 0, cacheCreate: 0, totalInput: 3 },
        runtimeEstimatedCostUsd: 0.01,
      }
    })
    const result = await compactClaudeSession({ ...run.args, compactHistory })
    expect(result).toMatchObject({
      success: true,
      portable: true,
      summary: 'Portable continuation.',
      usage: { input: 123, output: 10, runtimeEstimatedCostUsd: 0.0223 },
    })
    expect(compactHistory).toHaveBeenCalledOnce()
    expect(query.close).toHaveBeenCalledOnce()
    expect(run.b.manager.createQuery).not.toHaveBeenCalled()
  })

  it('preserves a known failed tool diagnostic when quota precedes its SDK ACK', async () => {
    const run = await setupRotation(quotaAfterTool)
    run.effect.mockResolvedValue({ text: 'The first write succeeded but verification failed.', isError: true } as never)
    await runClaudeChat(run.args)
    expect(run.b.received[0]).toContain('The first write succeeded but verification failed.')
    expect(run.b.received[0]).not.toContain('Tool execution outcome is uncertain')
    expect(run.effect).toHaveBeenCalledOnce()
  })

  it('prices token-only failed attempts after an earlier attempt supplied native cost', async () => {
    const run = await setupRotation(quotaAfterTool)
    const b = rotationManager('acc_rotation_b', async function* () {
      yield {
        ...finalAssistant('partial-b', [{ type: 'text', text: 'Partial B work.' }]),
        session_id: 'session-b',
      } as SDKMessage
      yield {
        type: 'rate_limit_event',
        uuid: '00000000-0000-4000-8000-000000000005',
        session_id: 'session-b',
        rate_limit_info: { status: 'rejected' },
      } as SDKMessage
    })
    run.targetB.manager = b.manager as unknown as ClaudeSubscriptionManager
    const c = rotationManager('acc_rotation_c', async function* () {
      yield resultMessage('session-c')
    })
    c.manager.createQuery.mockImplementation(() => {
      throw new Error('Connection failed before initialization')
    })
    const targetC = {
      ...run.targetB,
      providerId: 'builtin_claude_subscription@acc_rotation_c',
      accountId: 'acc_rotation_c',
      manager: c.manager as unknown as ClaudeSubscriptionManager,
      accountIdentity: { fingerprint: 'acc_rotation_c', epoch: 1 },
    }
    run.router.resetProvider(targetC.providerId)
    run.args.failoverChain.push(targetC.providerId)
    run.resolve.mockImplementation(async ({ attemptedProviderIds }) => ({
      ok: true,
      target: attemptedProviderIds.has(run.targetB.providerId) ? targetC : run.targetB,
    }))
    await runClaudeChat(run.args)
    const assistant = listChatMessages(run.conversation.id).find((message) => message.role === 'assistant')!
    expect(assistant.usage).toMatchObject({
      input: 122,
      output: 20,
      runtimeEstimatedCostUsd: 0.0123,
      catalogInput: 2,
      catalogOutput: 12,
    })
    expect(run.events.filter((event) => event.kind === 'error')).toHaveLength(1)
  })

  it('drains parallel tools before a portable compaction hides their transcript prefix', async () => {
    let started!: () => void
    let release!: (value: string) => void
    const toolStarted = new Promise<void>((resolve) => {
      started = resolve
    })
    let queries = 0
    const run = await setupRotation(async function* (options) {
      if (queries++ > 0) {
        yield resultMessage('session-fresh')
        return
      }
      const assistant = finalAssistant('parallel-a', [
        { type: 'tool_use', id: 'fast-tool', name: 'mcp__maestrly__record_effect', input: {} },
        { type: 'tool_use', id: 'slow-tool', name: 'mcp__maestrly__record_effect', input: {} },
      ]) as Extract<SDKMessage, { type: 'assistant' }>
      yield {
        ...assistant,
        session_id: 'session-a',
        message: { ...assistant.message, stop_reason: 'tool_use' as const },
      }
      const hook = options.hooks.PreToolUse[0].hooks[0]
      const handler = options.mcpServers.maestrly.instance._registeredTools.record_effect.handler
      await hook(
        {
          hook_event_name: 'PreToolUse',
          tool_name: 'mcp__maestrly__record_effect',
          tool_input: {},
          tool_use_id: 'fast-tool',
        },
        'fast-tool',
        {}
      )
      const first = handler({}, {})
      await hook(
        {
          hook_event_name: 'PreToolUse',
          tool_name: 'mcp__maestrly__record_effect',
          tool_input: {},
          tool_use_id: 'slow-tool',
        },
        'slow-tool',
        {}
      )
      void handler({}, {}).catch(() => {})
      await first
      await toolStarted
      yield {
        type: 'user',
        session_id: 'session-a',
        uuid: '00000000-0000-4000-8000-000000000006',
        parent_tool_use_id: null,
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'fast-tool', content: 'fast-result' }] },
      } as SDKMessage
    })
    run.effect.mockResolvedValueOnce('fast-result').mockImplementationOnce(
      () =>
        new Promise<string>((resolve) => {
          release = resolve
          started()
        })
    )
    const originalFactory = run.a.manager.createQuery.getMockImplementation()!
    run.a.manager.createQuery.mockImplementation((input) => {
      const query = originalFactory(input)
      query.getContextUsage.mockResolvedValue({
        totalTokens: queries === 0 ? 900 : 100,
        maxTokens: 200_000,
        model: 'claude-sonnet',
      })
      return query
    })
    const compactHistory = vi.fn(async () => {
      const assistant = listChatMessages(run.conversation.id).find((message) => message.role === 'assistant')!
      expect(assistant.parts).toContainEqual(
        expect.objectContaining({
          toolCallId: 'slow-tool',
          state: { status: 'completed', output: 'slow-result-before-summary' },
        })
      )
      return { summary: 'Both tools completed: fast-result and slow-result-before-summary.' }
    })
    const pending = runClaudeChat({ ...run.args, contextWindow: 1000, compactHistory })
    await toolStarted
    for (let i = 0; i < 30; i++) await Promise.resolve()
    expect(compactHistory).not.toHaveBeenCalled()
    release('slow-result-before-summary')
    await pending
    expect(compactHistory).toHaveBeenCalledOnce()
    expect(run.a.received[1]).toContain('slow-result-before-summary')
    expect(run.effect).toHaveBeenCalledTimes(2)
    expect(run.events.filter((event) => event.kind === 'finish')).toHaveLength(1)
  })

  it('keeps failed compaction usage in the terminal turn accounting', async () => {
    const run = await setupRotation(quotaAfterTool)
    run.targetB.contextWindow = 24_000
    run.effect.mockResolvedValue('large output '.repeat(5000))
    const compactHistory = vi.fn(async () => {
      throw Object.assign(new Error('All summary attempts failed'), {
        partialUsage: { input: 5, output: 1, cacheRead: 0, cacheCreate: 0, totalInput: 5 },
        runtimeEstimatedCostUsd: 0.02,
      })
    })
    await runClaudeChat({ ...run.args, compactHistory })
    expect(run.b.manager.createQuery).not.toHaveBeenCalled()
    expect(compactHistory).toHaveBeenCalledOnce()
    const assistant = listChatMessages(run.conversation.id).find((message) => message.role === 'assistant')!
    expect(assistant.usage).toMatchObject({ input: 125, output: 9 })
    expect(assistant.usage?.runtimeEstimatedCostUsd).toBeCloseTo(0.0323)
    expect(run.events.filter((event) => event.kind === 'error')).toHaveLength(1)
  })
})
