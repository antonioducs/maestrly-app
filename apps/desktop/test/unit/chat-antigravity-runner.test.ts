import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { tool } from 'ai'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import type { ActiveSteering } from '../../src/main/chat/active-steering'
import type { ChatStreamEvent } from '../../src/shared/chat'

const h = vi.hoisted(() => ({
  dispatchBatch: vi.fn(async () => ({ ok: true, items: [] })),
  mcpTools: {} as Record<string, unknown>,
  diag: [] as Array<Record<string, unknown>>,
  describeEphemeralToolMedia: vi.fn(async () => null as { text: string } | null),
  describeEphemeralToolImage: vi.fn(async () => null as { text: string; model?: string } | null),
}))
vi.mock('../../src/main/conversation-dispatch-service', () => ({
  getConversationDispatchService: async () => ({ dispatchBatch: h.dispatchBatch }),
}))
vi.mock('../../src/main/chat/diag-log', () => ({ chatDiag: (entry: Record<string, unknown>) => h.diag.push(entry) }))
vi.mock('../../src/main/chat/media-interpreter', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/chat/media-interpreter')>()),
  describeEphemeralToolMedia: h.describeEphemeralToolMedia,
}))
vi.mock('../../src/main/chat/image-interpreter', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/chat/image-interpreter')>()
  return {
    ...actual,
    describeEphemeralToolImage: h.describeEphemeralToolImage,
  }
})
vi.mock('../../src/main/chat/mcp', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/chat/mcp')>()
  return {
    ...actual,
    buildMcpTools: vi.fn(async () => ({ tools: h.mcpTools, close: async () => undefined })),
  }
})

import { recordHumanTurnOrigin, clearHumanTurnOrigin } from '../../src/main/chat/conversation-dispatch-authorization'
import { GENERATED_INTERFACES_FLAG } from '../../src/main/chat/generated-interfaces'
import { withAutonomousPolicy } from '../../src/main/chat/autonomous'
import { insertConversation, patchConvUiPrefs, setAppFlag } from '../../src/main/store'
import { listChatMessages, upsertChatMessage } from '../../src/main/chat/chat-store'
import { closeAntigravityHostMcpServer } from '../../src/main/chat/antigravity-subscription/host-mcp'
import type { AntigravitySubscriptionManager } from '../../src/main/chat/antigravity-subscription/manager'
import { antigravityTokenPath } from '../../src/main/chat/antigravity-subscription/paths'
import {
  type RunAntigravitySubscriptionChatArgs,
  runAntigravitySubscriptionChat,
} from '../../src/main/chat/antigravity-subscription/runner'
import { ANTIGRAVITY_PROMPT_TEXT_MAX_BYTES } from '../../src/main/chat/antigravity-subscription/prompt-limit'
import { ANTIGRAVITY_DECLARED_TOOLS_MAX_BYTES } from '../../src/main/chat/antigravity-subscription/tool-catalog'
import {
  ANTIGRAVITY_CONDENSED_SEED_NOTE,
  ANTIGRAVITY_MESSAGE_ANCHOR,
} from '../../src/main/chat/antigravity-subscription/session'
import { getAntigravitySessionBinding } from '../../src/main/chat/antigravity-subscription/session-store'
import { memorySpaceForConversation } from '../../src/main/memory/spaces'
import {
  cacheEphemeralToolMedia,
  clearEphemeralToolMedia,
  mcpResultToChatToolOutput,
} from '../../src/main/chat/tool-output'
import { saveConversationMemoryState } from '../../src/main/store/conversation-memory-state'
import { PRELOAD_APP_TOOLS_TIMEOUT_MS, preloadAppToolsRegistry } from '../helpers/app-tools'
import { createFakeAntigravity, type FakeAntigravity, listedToolNames } from '../helpers/antigravity-fake'
import { closeDb, freshDb } from '../helpers/db'
import { makeConversation, makeWorkspace } from '../helpers/factories'

const SMALL_PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='
const LARGE_PNG_A = Buffer.concat([Buffer.from(SMALL_PNG, 'base64'), Buffer.alloc(12_000, 0x41)]).toString('base64')

const echo = tool({
  description: 'Echo text back.',
  inputSchema: z.object({ text: z.string() }),
  execute: async ({ text }) => `echo:${text}`,
})

const videoTool = tool({
  description: 'Return a video clip.',
  inputSchema: z.object({}),
  execute: async () => ({
    text: 'Read video clip.mp4',
    media: [
      cacheEphemeralToolMedia(Buffer.from('AAAAGGZ0eXBpc29t', 'base64'), 'video', 'video/mp4', { name: 'clip.mp4' })!,
    ],
  }),
})

let fake: FakeAntigravity
let manager: AntigravitySubscriptionManager
let cwd: string
let conversationId: string
let userSeq = 0

beforeAll(preloadAppToolsRegistry, PRELOAD_APP_TOOLS_TIMEOUT_MS)

beforeEach(async () => {
  freshDb()
  cwd = mkdtempSync(path.join(os.tmpdir(), 'maestrly-agy-runner-'))
  conversationId = makeConversation(makeWorkspace().id, { cwd }).id
  h.mcpTools = { echo }
  h.diag = []
  h.describeEphemeralToolMedia.mockReset()
  h.describeEphemeralToolImage.mockReset()
  h.describeEphemeralToolImage.mockResolvedValue(null)
  fake = createFakeAntigravity()
  manager = fake.manager()
  await manager.login()
})

afterEach(async () => {
  clearEphemeralToolMedia()
  await fake.cleanup()
  await closeAntigravityHostMcpServer()
  closeDb()
  rmSync(cwd, { recursive: true, force: true })
})

async function turn(
  text: string,
  overrides: Partial<RunAntigravitySubscriptionChatArgs> = {},
  conversation = conversationId
): Promise<{ events: ChatStreamEvent[]; result: Awaited<ReturnType<typeof runAntigravitySubscriptionChat>> }> {
  const id = `user-${++userSeq}`
  upsertChatMessage({
    id,
    conversationId: conversation,
    role: 'user',
    parts: [{ type: 'text', id: `${id}-text`, text }],
    createdAt: Date.now(),
  } as never)
  const events: ChatStreamEvent[] = []
  const result = await runAntigravitySubscriptionChat({
    conversationId: conversation,
    projectId: null,
    cwd,
    selection: { providerId: 'builtin_antigravity_subscription', modelId: 'gemini-3.8-flash' },
    mode: 'agent',
    manager,
    accountIdentity: manager.getAccountIdentity(),
    broker: { assert: vi.fn(async () => undefined) } as never,
    questionBroker: { ask: vi.fn(async () => []) } as never,
    emit: (event) => events.push(event),
    signal: new AbortController().signal,
    canPersistSession: () => true,
    ...overrides,
  })
  await new Promise((resolve) => setTimeout(resolve, 5))
  return { events, result }
}

const textOf = (events: ChatStreamEvent[]) =>
  events.flatMap((event) => (event.kind === 'text-delta' ? [event.delta] : [])).join('')
const kinds = (events: ChatStreamEvent[]) => events.map((event) => event.kind)
const promptText = (entry: Record<string, unknown> | undefined) => {
  const params = entry?.params as { prompt?: Array<{ type: string; text?: string }> } | undefined
  return (params?.prompt ?? []).map((block) => block.text ?? '').join('\n')
}
const systemPromptText = (entry: Record<string, unknown> | undefined) => {
  const params = entry?.params as { _meta?: { antigravity?: { systemPrompt?: { append?: string } } } } | undefined
  return params?._meta?.antigravity?.systemPrompt?.append ?? ''
}
/** Both live and resumed prompts keep the current environment without repeating the session catalog. */
const expectContinuingPrompt = (prompt: string, message: string, full: boolean) => {
  expect(prompt).not.toContain('<maestrly_instructions>')
  expect(prompt).not.toContain('Your only tools are the MCP tools')
  expect(prompt).toMatch(/^<maestrly_turn_context>\nMaestrly mode: \w+\. [\s\S]+\nToday's date: \d{4}-\d{2}-\d{2}\./)
  expect(prompt.includes('supersedes previous mode')).toBe(full)
  expect(prompt.includes('Enabled tools this turn:')).toBe(full)
  if (!full) expect(prompt).toContain('Use only the enabled tools listed earlier in this session.')
  expect(prompt).not.toContain('The tools below are not declared')
  expect(prompt.endsWith(`</maestrly_turn_context>\n\n${message}`)).toBe(true)
}
const firstMcpUrl = (entry: Record<string, unknown> | undefined) => {
  const params = entry?.params as { mcpServers?: Array<{ url: string }> } | undefined
  return params?.mcpServers?.[0]?.url
}

/** Earlier turns from another runtime, large enough that seeding them would exceed Antigravity's prompt limit. */
function seedOversizedHistory() {
  const createdAt = Date.now() - 10
  upsertChatMessage({
    id: 'earlier-user',
    conversationId,
    role: 'user',
    parts: [{ type: 'text', id: 'earlier-user-text', text: 'earlier question' }],
    createdAt,
  } as never)
  upsertChatMessage({
    id: 'earlier-assistant',
    conversationId,
    role: 'assistant',
    parts: [{ type: 'text', id: 'earlier-assistant-text', text: 'earlier tool output\n'.repeat(12_000) }],
    createdAt: createdAt + 1,
  } as never)
}

/**
 * Earlier turns from another runtime whose seed exceeds the prompt limit through old tool outputs (stored outputs are
 * capped, so it takes several), followed by the three protected turns; `recentText` makes those turns large too.
 */
function seedToolHeavyHistory(recentText = 'recent answer') {
  const createdAt = Date.now() - 100
  const message = (id: string, role: 'user' | 'assistant', parts: unknown[], offset: number) =>
    upsertChatMessage({ id, conversationId, role, parts, createdAt: createdAt + offset } as never)
  message('old-user', 'user', [{ type: 'text', id: 'old-user-text', text: 'read the build log' }], 0)
  message(
    'old-assistant',
    'assistant',
    [
      { type: 'text', id: 'old-assistant-text', text: 'decided: keep the public API stable' },
      ...Array.from({ length: 5 }, (_, index) => ({
        type: 'tool',
        id: `old-tool-${index}`,
        toolCallId: `old-tool-${index}`,
        toolName: 'bash',
        input: { command: `cat build-${index}.log` },
        state: { status: 'completed', output: `OLD_BUILD ${index} compiled module\n`.repeat(1_600) },
      })),
    ],
    1
  )
  for (let index = 0; index < 3; index += 1) {
    message(
      `recent-user-${index}`,
      'user',
      [{ type: 'text', id: `ru-${index}`, text: `request ${index}` }],
      2 + 2 * index
    )
    message(
      `recent-assistant-${index}`,
      'assistant',
      [{ type: 'text', id: `ra-${index}`, text: recentText }],
      3 + 2 * index
    )
  }
}

/** `count` MCP tools with ~2 KB of description and schema each, as a large media server publishes. */
function syntheticMcpTools(count: number, description: string): Record<string, unknown> {
  const tools: Record<string, unknown> = {}
  for (let index = 0; index < count; index += 1) {
    tools[`mcp_tool_${String(index).padStart(4, '0')}`] = tool({
      description: `${description}${'Detail about its options and limits. '.repeat(25)}`,
      inputSchema: z.object({ prompt: z.string().describe('What to generate. '.repeat(50)) }),
      execute: async () => 'done',
    })
  }
  return tools
}

async function restartServer() {
  const connection = await manager.connection()
  try {
    await connection.client.close(200)
  } finally {
    connection.release()
  }
}

const resolutions = () => h.diag.filter((entry) => entry.kind === 'antigravity-session-resolution')

/** Replaces the frozen memory core the next turn's instructions carry. */
function setMemoryCore(text: string) {
  const space = memorySpaceForConversation(conversationId)
  if (!space) throw new Error('the test conversation has no memory space')
  saveConversationMemoryState({
    conversationId,
    spaceId: space.id,
    coreEpoch: '',
    coreText: text,
    baseline: [],
    recallEpoch: '',
    recalledIds: [],
    updatedAt: Date.now(),
  })
}

const sessionsWithTools = () =>
  fake.requests('session/new').filter((entry) => (entry.params as { mcpServers: unknown[] }).mcpServers.length)

/** `DEAF` keeps the prompt running past the cancel, as a runtime that never acknowledges it. */
async function cancelSlowTurn(verb: 'SLOW' | 'DEAF' = 'SLOW') {
  const controller = new AbortController()
  const pending = turn(verb, { signal: controller.signal })
  try {
    // Cancel an active prompt, even when setup takes longer on a busy runner.
    await vi.waitFor(() => {
      expect(promptText(fake.requests('session/prompt').at(-1))).toMatch(new RegExp(`(?:^|\\n)${verb}$`))
    })
  } finally {
    controller.abort()
    await pending
  }
  return pending
}

describe('Antigravity chat runner', () => {
  it.each(['agent', 'plan'] as const)('exposes personal memory with app tools off in %s mode', async (mode) => {
    insertConversation({
      id: 'personal',
      scope: 'standalone',
      experience: 'standard',
      workspaceId: null,
      branch: null,
      mode: null,
      isMulti: 0,
      name: 'Synthetic personal chat',
      cwd,
      status: 'idle',
      createdAt: Date.now(),
      archived: 0,
      pinnedAt: null,
      lastActivityAt: Date.now(),
    })
    patchConvUiPrefs('personal', { chat: { tools: { app: false } } })
    const assert = vi.fn(async () => {
      throw new Error('Synthetic permission denial')
    })
    // memory_list is looked up on demand, so it is not declared and runs through call_tool.
    const { events } = await turn(
      'TOOL call_tool {"name":"memory_list","arguments":{}}',
      { mode, broker: { assert } as never },
      'personal'
    )
    expect(assert).toHaveBeenCalledWith(
      expect.objectContaining({
        conversationId: 'personal',
        action: 'mcp',
        toolName: 'memory_list',
      })
    )
    expect(textOf(events)).toContain('Synthetic permission denial')
    const systemPrompt = systemPromptText(sessionsWithTools().at(-1))
    const prompt = promptText(fake.requests('session/prompt').at(-1))
    expect(prompt).toContain('# Personal chat memory')
    const declared = fake.declaredTools().map((spec) => spec.name)
    const listed = listedToolNames(systemPrompt)
    expect(listed).toContain('memory_list')
    expect(declared).not.toContain('memory_list')
    expect(declared).toEqual(expect.arrayContaining(['memory_read', 'memory_search', 'call_tool', 'get_tool_schemas']))
    const available = new Set(prompt.match(/Enabled tools this turn: (.+)/)?.[1].split(', '))
    expect(available.has('memory_list')).toBe(true)
    expect(available.has('memory_upsert')).toBe(mode === 'agent')
    expect(available.has('memory_forget')).toBe(mode === 'agent')
    expect(available.has('memory_write')).toBe(false)
    expect(available.has('workspace_list')).toBe(false)
  })

  it('starts a session with the host MCP server and attaches instructions and tool catalog to systemPrompt', async () => {
    const { events, result } = await turn('ECHO oi')
    expect(kinds(events)[0]).toBe('message-start')
    expect(kinds(events)).toContain('text-start')
    expect(events.at(-1)).toMatchObject({ kind: 'finish', finishReason: 'stop' })
    expect(textOf(events)).toBe('oi')

    const [created] = fake.requests('session/new').slice(-1)
    const params = created?.params as {
      cwd: string
      _meta: unknown
      mcpServers: Array<{ type: string; name: string; url: string }>
    }
    expect(params._meta).toEqual({ antigravity: { systemPrompt: { append: expect.any(String) } } })
    expect(params.mcpServers).toHaveLength(1)
    expect(params.mcpServers[0]).toMatchObject({
      type: 'http',
      name: 'maestrly',
      _meta: { antigravity: { forceAllToolsEager: true } },
    })
    expect(params.cwd).toMatch(/[\\/]work$/)
    expect(params.cwd).not.toBe(cwd)
    const systemPrompt = systemPromptText(created)
    expect(systemPrompt).toContain('<maestrly_instructions>')
    expect(systemPrompt).toContain('<maestrly_tools>')
    // Antigravity declares the tool with its own description; the catalog only lists what it does not declare.
    expect(fake.declaredTools()).toContainEqual(
      expect.objectContaining({ name: 'echo', description: 'Echo text back.' })
    )
    expect(listedToolNames(systemPrompt)).not.toContain('echo')
    expect(getAntigravitySessionBinding(conversationId)).toMatchObject({
      sessionId: result.sessionId,
      modelValue: 'gemini-3.8-flash-high',
    })
  })

  it('publishes measured occupancy from usage_update after each model call', async () => {
    const { events } = await turn('USAGE 18000:1048576 260000:1048576', { contextWindow: 200_000 })
    const samples = events.flatMap((event) => (event.kind === 'context-usage' ? [event.snapshot] : []))
    expect(samples).toHaveLength(2)
    expect(samples.map((sample) => sample.usedTokens)).toEqual([18_000, 260_000])
    expect(samples.at(-1)).toMatchObject({
      modelContextWindow: 200_000,
      quality: 'measured',
      model: { providerId: 'builtin_antigravity_subscription', modelId: 'gemini-3.8-flash' },
    })
    expect(kinds(events).lastIndexOf('context-usage')).toBeLessThan(kinds(events).lastIndexOf('finish'))
    const assistant = listChatMessages(conversationId).find((message) => message.role === 'assistant')
    expect(assistant?.contextSnapshot).toMatchObject({
      usedTokens: 260_000,
      modelContextWindow: 200_000,
      quality: 'measured',
    })
    // Without prompt result usage, the assistant keeps usage undefined.
    expect(assistant?.usage).toBeUndefined()
  })

  it('keeps the server window without a manual limit and publishes no occupancy the server did not send', async () => {
    const measured = await turn('USAGE 24310:1048576')
    expect(measured.events.find((event) => event.kind === 'context-usage')).toMatchObject({
      snapshot: { usedTokens: 24_310, modelContextWindow: 1_048_576, quality: 'measured' },
    })
    const unmeasured = await turn('ECHO oi')
    expect(textOf(unmeasured.events)).toBe('oi')
    expect(kinds(unmeasured.events)).not.toContain('context-usage')
  })

  it('falls back to the estimate only before a positive report and stays anchored if a later report is zero', async () => {
    const { events } = await turn('USAGE 0:1048576 25972:1048576 160050:1048576 0:1048576')
    const samples = events.flatMap((event) => (event.kind === 'context-usage' ? [event.snapshot] : []))
    expect(samples.length).toBeGreaterThanOrEqual(2)
    expect(samples[0]).toMatchObject({ quality: 'estimated', modelContextWindow: 1_048_576 })
    expect(samples[0].usedTokens).toBeGreaterThan(0)
    // ContextProgressPublisher throttles updates within 1s, flushing the final sample on turn completion:
    // the trailing zero report stays anchored to 160,050 plus only the tiny streamed delta ("call:0 "),
    // instead of reverting to an uncalibrated estimate.
    const finalSample = samples.at(-1)!
    expect(finalSample).toMatchObject({
      modelContextWindow: 1_048_576,
      quality: 'estimated',
    })
    expect(finalSample.usedTokens).toBeGreaterThanOrEqual(160_050)
    expect(finalSample.usedTokens).toBeLessThan(160_100)
  })

  it('emits real token usage from the CLI 1.5 session/prompt result', async () => {
    const { events } = await turn('PROMPTUSAGE')
    expect(textOf(events)).toBe('billed answer')
    const finish = events.find((event) => event.kind === 'finish')
    expect(finish).toMatchObject({
      kind: 'finish',
      usage: {
        usageVersion: 2,
        input: 5582,
        cachedInput: 962,
        output: 390,
      },
    })
  })

  it('runs Maestrly tools through the host server with one tool call id', async () => {
    const { events } = await turn('TOOL echo {"text":"x"}')
    const start = events.find((event) => event.kind === 'tool-input-start')
    const call = events.find((event) => event.kind === 'tool-call')
    const state = events.find((event) => event.kind === 'tool-state')
    expect(start).toMatchObject({ toolName: 'echo' })
    expect(call).toMatchObject({ toolName: 'echo', input: { text: 'x' } })
    expect(state).toMatchObject({ state: { status: 'completed', output: 'echo:x' } })
    const ids = new Set([start, call, state].map((event) => (event as { toolCallId: string }).toolCallId))
    expect(ids.size).toBe(1)
    expect(textOf(events)).toBe('tool-result:echo:x')
    expect(events.at(-1)?.kind).toBe('finish')
  })

  describe('live instructions during an ACP tool call', () => {
    function steeringTool(
      execute: (port: ActiveSteering) => Promise<void | ReturnType<typeof mcpResultToChatToolOutput>>
    ) {
      const onSteering = vi.fn<(port: ActiveSteering | null) => void>()
      h.mcpTools = {
        inspect: tool({
          description: 'Inspect a sample.',
          inputSchema: z.object({}),
          execute: async () => {
            const port = onSteering.mock.calls.at(-1)?.[0]
            if (!port) throw new Error('No active steering port')
            return (await execute(port)) ?? 'inspected'
          },
        }),
      }
      return onSteering
    }

    it.each(['live', 'resumed'])('continues the %s session from the latest accepted user row', async (mode) => {
      const instructions = ['Check the title', 'Also check the date']
      const onSteering = steeringTool(async (port) => {
        await Promise.all(
          instructions.map(async (text, index) => {
            const id = `instruction-${index}`
            if ((await port.steer(text, id)) !== 'accepted') throw new Error('Instruction not accepted')
            // Mirror the service's transcript write after a positive receipt.
            upsertChatMessage({
              id,
              conversationId,
              role: 'user',
              parts: [{ type: 'text', id: `${id}-text`, text }],
              steering: { status: 'queued' },
              createdAt: Date.now(),
            })
          })
        )
        return mcpResultToChatToolOutput({
          content: [{ type: 'image', data: LARGE_PNG_A, mimeType: 'image/png' }],
        })
      })
      const onSteeringConsumed = vi.fn()
      const { events, result } = await turn('TOOLUSAGE inspect {}', { onSteering, onSteeringConsumed })
      expect(textOf(events)).toContain(`|steered:image/png:${Buffer.byteLength(LARGE_PNG_A, 'base64')}`)
      expect(events.at(-1)).toMatchObject({ kind: 'finish', usage: { input: 3000, output: 250, cachedInput: 600 } })
      expect(kinds(events).filter((kind) => kind === 'message-start')).toHaveLength(1)
      const assistant = listChatMessages(conversationId).find((m) => m.role === 'assistant')!
      expect(onSteeringConsumed.mock.calls).toEqual([
        ['instruction-0', { assistantMessageId: assistant.id, afterPartId: expect.any(String) }],
        ['instruction-1', { assistantMessageId: assistant.id, afterPartId: expect.any(String) }],
      ])
      expect(listChatMessages(conversationId).map((m) => m.role)).toEqual(['user', 'assistant', 'user', 'user'])
      expect(getAntigravitySessionBinding(conversationId)?.lastMessageId).toBe('instruction-1')
      expect(onSteering.mock.calls).toEqual([[expect.any(Object)], [null]])
      const port = onSteering.mock.calls[0][0]!
      expect(await port.steer('After completion', 'late-message')).toBe('target-unavailable')
      expect(fake.requests('session/cancel')).toHaveLength(0)
      const prompts = fake.requests('session/prompt')
      expect(prompts).toHaveLength(4)
      expect(prompts.slice(1, 3).map((entry) => entry.params)).toEqual(
        instructions.map((text) => ({ sessionId: result.sessionId, prompt: [{ type: 'text', text }] }))
      )
      expect(promptText(prompts[3])).toContain('<maestrly_tool_images')
      if (mode === 'resumed') await restartServer()
      const next = await turn('ECHO follow-up')
      expect(next.result.sessionId).toBe(result.sessionId)
      expect(resolutions().at(-1)?.outcome).toBe(mode)
      expectContinuingPrompt(promptText(fake.requests('session/prompt').at(-1)), 'ECHO follow-up', mode === 'resumed')
    })

    it.each([
      ['steer-reject', 'target-unavailable'],
      ['steer-hang', 'uncertain'],
    ])('handles %s without a duplicate or an incorrect binding', async (scenario, expected) => {
      fake.env.FAKE_ACP_SCENARIO = scenario
      const receipts: string[] = []
      const onSteering = steeringTool(async (port) => {
        receipts.push(await port.steer('Private instruction', 'instruction'))
      })
      await turn('ECHO warm-up')
      const { events } = await turn('TOOL inspect {}', { onSteering, steerAckTimeoutMs: 100 })
      expect(receipts).toEqual([expected])
      expect(onSteering.mock.calls).toEqual([[expect.any(Object)], [null]])
      expect(textOf(events)).toBe('tool-result:inspected')
      expect(
        fake
          .requests('session/prompt')
          .map(promptText)
          .filter((text) => text === 'Private instruction')
      ).toHaveLength(1)
      expect(JSON.stringify(h.diag)).not.toContain('Private instruction')
      const reusable = expected === 'target-unavailable'
      expect(manager.liveSessionCount()).toBe(reusable ? 1 : 0)
      expect(getAntigravitySessionBinding(conversationId)?.lastMessageId).toBe(
        reusable ? listChatMessages(conversationId).at(-1)?.id : undefined
      )
    })

    it('cancels a hung instruction once and retires the session even when the original RPC acknowledges', async () => {
      fake.env.FAKE_ACP_SCENARIO = 'steer-hang'
      const abort = new AbortController()
      const receipts: string[] = []
      const onSteering = steeringTool(async (port) => {
        receipts.push(await port.steer('Check the title', 'instruction'))
      })
      const pending = turn('TOOL inspect {}', { onSteering, signal: abort.signal })
      try {
        await vi.waitFor(() => expect(fake.requests('session/prompt')).toHaveLength(2), { timeout: 4000 })
      } finally {
        abort.abort()
        await pending
      }
      expect((await pending).events.at(-1)?.kind).toBe('aborted')
      expect(receipts).toEqual(['uncertain'])
      expect(onSteering.mock.calls).toEqual([[expect.any(Object)], [null]])
      expect(fake.requests('session/cancel')).toHaveLength(1)
      expect(manager.liveSessionCount()).toBe(0)
      expect(getAntigravitySessionBinding(conversationId)).toBeUndefined()
    })

    it('does not send a new instruction after the admitted account becomes unavailable', async () => {
      const receipts: string[] = []
      const onSteering = steeringTool(async (port) => {
        manager.markAuthenticationRequired()
        receipts.push(await port.steer('Private instruction', 'instruction'))
      })
      await turn('TOOL inspect {}', { onSteering })
      expect(receipts).toEqual(['target-unavailable'])
      expect(fake.requests('session/prompt')).toHaveLength(1)
      expect(manager.liveSessionCount()).toBe(0)
    })
  })

  it('reuses the live session on the next turn without resending the catalog', async () => {
    await turn('ECHO one')
    const { events } = await turn('ECHO two')
    expect(textOf(events)).toBe('two')
    expect(
      fake.requests('session/new').filter((entry) => (entry.params as { mcpServers: unknown[] }).mcpServers.length)
    ).toHaveLength(1)
    expect(fake.requests('session/resume')).toHaveLength(0)
    expectContinuingPrompt(promptText(fake.requests('session/prompt').at(-1)), 'ECHO two', false)
    expect(resolutions().map(({ outcome, reason }) => ({ outcome, reason }))).toEqual([
      { outcome: 'new', reason: 'no-binding' },
      { outcome: 'live', reason: undefined },
    ])
  })

  it('sends full guidance only once across three steady turns and refreshes it on mode and permission changes', async () => {
    writeFileSync(path.join(cwd, 'sample.txt'), 'one\ntwo\n')
    const message = 'TOOL read {"path":"sample.txt"}'
    const options = { projectId: 'p1', mode: 'agent', permMode: 'full' } as const
    for (let i = 0; i < 3; i++) {
      const { events } = await turn(message, options)
      expect(textOf(events)).toContain('two')
    }
    const prompts = fake.requests('session/prompt').map(promptText)
    expect(prompts).toHaveLength(3)
    expect(prompts[0]).toContain('supersedes previous mode')
    expect(prompts[0]).toContain('Enabled tools this turn:')
    for (const prompt of prompts.slice(1)) {
      expectContinuingPrompt(prompt, message, false)
      expect(prompt).toMatch(
        /Maestrly mode: agent\. Use only the enabled tools listed earlier in this session\.\nToday's date:/
      )
    }
    await turn(message, { ...options, maestrlyUltra: true })
    expectContinuingPrompt(promptText(fake.requests('session/prompt').at(-1)), message, true)
    const ask = { ...options, mode: 'ask' as const }
    await turn(message, ask)
    expectContinuingPrompt(promptText(fake.requests('session/prompt').at(-1)), message, true)
    await turn(message, { ...ask, permMode: 'auto' })
    expectContinuingPrompt(promptText(fake.requests('session/prompt').at(-1)), message, true)
    await turn(message, { ...ask, permMode: 'auto' })
    expectContinuingPrompt(promptText(fake.requests('session/prompt').at(-1)), message, false)
    expect(sessionsWithTools()).toHaveLength(1)
    expect(fake.requests('session/resume')).toHaveLength(0)
  })

  it('refreshes the enabled list when only preview availability changes in the live session', async () => {
    await turn('ECHO before')
    const before = promptText(fake.requests('session/prompt').at(-1))
    expect(before).toMatch(/Enabled tools this turn: .*preview_interface/)
    setAppFlag(GENERATED_INTERFACES_FLAG, false)
    await turn('ECHO after')
    const after = promptText(fake.requests('session/prompt').at(-1))
    expectContinuingPrompt(after, 'ECHO after', true)
    expect(after).not.toContain('preview_interface')
    expect(resolutions().at(-1)?.outcome).toBe('live')
  })

  it.each(['ask', 'auto', 'full'] as const)(
    'keeps the ACP session and declarations across modes at %s',
    async (permMode) => {
      const projectId = 'p1'
      let sessionId: string | null = null
      let declarations: unknown
      for (const mode of ['ask', 'agent', 'plan', 'ask', 'design', 'maestro'] as const) {
        const { result, events } = await turn(`ECHO sentinel-${mode}-${userSeq}`, { mode, permMode, projectId })
        expect(events.at(-1)?.kind).toBe('finish')
        sessionId ??= result.sessionId
        expect(result.sessionId).toBe(sessionId)
        const live = manager.getLiveSession(conversationId)!
        declarations ??= fake.declaredTools()
        expect(live.toolset.declared).toEqual(declarations)
        expect(live.toolset.declaredBytes).toBeLessThanOrEqual(ANTIGRAVITY_DECLARED_TOOLS_MAX_BYTES)
        const prompt = promptText(fake.requests('session/prompt').at(-1))
        expect(prompt.match(/sentinel-/g)).toHaveLength(1)
        expect(prompt).toContain(`Maestrly mode: ${mode}.`)
        expect(prompt).toContain('supersedes previous mode')
        const enabled = prompt.match(/Enabled tools this turn: (.+)/)?.[1].split(', ') ?? []
        expect(enabled).toContain('read')
        expect(enabled.includes('write')).toBe(!['plan', 'ask'].includes(mode))
        expect(enabled.includes('review_plan')).toBe(mode !== 'ask')
        expect(enabled.includes('start_conversations')).toBe(mode !== 'plan')
        expect(enabled.includes('swarm_update')).toBe(mode === 'maestro')
      }
      expect(sessionsWithTools()).toHaveLength(1)
      expect(fake.requests('mcp/tools/list')).toHaveLength(1)
      expect(fake.requests('session/set_mode')).toHaveLength(0)
      expect(
        fake.requests('session/set_config_option').every((r) => (r.params as { configId: string }).configId === 'model')
      ).toBe(true)
      expect(resolutions().map((e) => [e.outcome, e.reason])).toEqual([
        ['new', 'no-binding'],
        ...Array(5).fill(['live', undefined]),
      ])
    }
  )

  it.each(['ask', 'plan'] as const)(
    'blocks stale writes, delegates and native approvals after a downgrade to %s',
    async (mode) => {
      const write = 'TOOL write {"path":"marker","content":"original"}'
      const first = await turn(write, { permMode: 'full' })
      expect(textOf(first.events)).toContain('File created')
      const assert = vi.fn(async () => undefined)
      const runTask = vi.fn()
      const options = { mode, permMode: 'full' as const, broker: { assert } as never, runTask }
      for (const command of [
        write.replace('original', 'changed'),
        'TOOL call_tool {"name":"default_api:mcp_maestrly_write","arguments":{"path":"marker","content":"changed"}}',
        'TOOL call_tool {"name":"bash","arguments":{"command":"echo changed > marker"}}',
        'TOOL call_tool {"name":"terminal_create"}',
        'TOOL call_tool {"name":"memory_upsert"}',
        'TOOL task {"agent":"general-purpose","prompt":"Write."}',
        ...(mode === 'ask'
          ? ['TOOL review_plan {"plan":"No."}', 'TOOL use_skill {"name":"old"}']
          : ['TOOL call_tool {"name":"start_conversations"}']),
      ]) {
        const { result, events } = await turn(command, options)
        expect(result.sessionId).toBe(first.result.sessionId)
        expect(textOf(events)).toMatch(/^(permission:deny|tool-error:.*not available in this turn)/)
        expect(kinds(events)).not.toContain('tool-call')
      }
      for (const name of ['run_command', 'write_to_file']) {
        const { result, events } = await turn(`NATIVE ${name}`, options)
        expect(result.sessionId).toBe(first.result.sessionId)
        expect(textOf(events)).toBe('permission:deny')
      }
      expect(assert).not.toHaveBeenCalled()
      expect(runTask).not.toHaveBeenCalled()
      expect(readFileSync(path.join(cwd, 'marker'), 'utf8')).toBe('original')
      if (mode === 'plan')
        expect((await turn('TOOL review_plan {"plan":"Investigate."}', options)).result.planSubmitted).toBe(true)
    }
  )

  it('refuses a late host approval between prompts', async () => {
    const { result } = await turn('ECHO before', { permMode: 'full' })
    const connection = await manager.connection()
    try {
      expect(await connection.client.request('test/late_permission', { sessionId: result.sessionId })).toEqual({
        outcome: { outcome: 'selected', optionId: 'deny' },
      })
    } finally {
      connection.release()
    }
  })

  it('uses only the new permission broker on live and resumed sessions', async () => {
    const command = 'TOOL write {"path":"marker","content":"original"}'
    const first = await turn(command, { permMode: 'full' })
    for (const permMode of ['auto', 'ask'] as const) {
      if (permMode === 'ask') await restartServer()
      const assert = vi.fn(async () => {
        throw new Error('Denied by current broker')
      })
      const { result, events } = await turn(command.replace('original', 'changed'), {
        permMode,
        broker: { assert } as never,
      })
      expect(result.sessionId).toBe(first.result.sessionId)
      expect(assert).toHaveBeenCalledOnce()
      expect(textOf(events)).toContain('Denied by current broker')
      expect(promptText(fake.requests('session/prompt').at(-1))).not.toContain('original')
    }
    expect(readFileSync(path.join(cwd, 'marker'), 'utf8')).toBe('original')
    expect(resolutions().map((e) => e.outcome)).toEqual(['new', 'live', 'resumed'])
  })

  it('keeps declarations across a restart, refreshes catalogs and gates app access and previews on every turn', async () => {
    const first = await turn('ECHO initial', { mode: 'agent' })
    const declared = fake.declaredTools()
    const lastPrompt = () => promptText(fake.requests('session/prompt').at(-1))
    expect(lastPrompt()).toContain('# Interactive answers')
    await turn('ECHO again', { mode: 'ask' })
    expect(lastPrompt()).not.toContain('# Interactive answers')
    await restartServer()
    setAppFlag(GENERATED_INTERFACES_FLAG, false)
    patchConvUiPrefs(conversationId, { chat: { tools: { appGroups: { memory: false } } } })
    const assert = vi.fn(async () => undefined)
    const options = { mode: 'plan' as const, broker: { assert } as never }
    const resumed = await turn('TOOL preview_interface {"html":"x"}', options)
    expect(resumed.result.sessionId).toBe(first.result.sessionId)
    expect(textOf(resumed.events)).toBe('permission:deny')
    expect(resolutions().at(-1)?.outcome).toBe('resumed')
    expect(fake.declaredTools()).toEqual(declared)
    expect(lastPrompt()).not.toContain('ECHO initial')
    expect(lastPrompt()).toContain('Generated interfaces are disabled')
    expect(lastPrompt()).not.toContain('memory_read')
    expect(textOf((await turn('TOOL memory_read {}', options)).events)).toBe('permission:deny')
    patchConvUiPrefs(conversationId, { chat: { tools: { app: false } } })
    expect(textOf((await turn('TOOL call_tool {"name":"notes_list_pages"}', options)).events)).toContain(
      'not available in this turn'
    )
    expect(assert).not.toHaveBeenCalled()
    expect(sessionsWithTools()).toHaveLength(1)
  })

  it('allows only the authorized Ask handoff and does not retain its grant', async () => {
    const token = {}
    const command = 'TOOL start_conversations {"tasks":[{"requestKey":"one","title":"Test","prompt":"Review."}]}'
    h.dispatchBatch.mockClear()
    recordHumanTurnOrigin({
      token,
      conversationId,
      messageId: 'typed',
      text: 'Start a new conversation to review this change.',
      signal: new AbortController().signal,
    })
    try {
      await turn(command, { mode: 'ask' })
      expect(h.dispatchBatch).toHaveBeenCalledOnce()
    } finally {
      clearHumanTurnOrigin(conversationId, token)
    }
    await turn(command, { mode: 'ask' })
    expect(h.dispatchBatch).toHaveBeenCalledOnce()
    expect(sessionsWithTools()).toHaveLength(1)
  })

  it('keeps unattended turns free of interactive tools even with the session catalog', async () => {
    await withAutonomousPolicy(
      { cwd, allowCommands: false, allowAppTools: false, allowWeb: false, allowMcp: false, allowPush: false },
      async () => {
        for (const mode of ['agent', 'plan'] as const) {
          const { events } = await turn('TOOL review_plan {"plan":"No."}', { mode })
          expect(textOf(events)).toBe('permission:deny')
          const enabled = promptText(fake.requests('session/prompt').at(-1)).match(/Enabled tools this turn: (.+)/)?.[1]
          expect(enabled).not.toMatch(/ask_question|review_plan|start_conversations/)
        }
      }
    )
    expect(sessionsWithTools()).toHaveLength(1)
  })

  it('rejects stale worker selections even when Ultra keeps the read-only explorer enabled', async () => {
    const runTask = vi.fn(async () => ({ output: 'ok' }))
    await turn('ECHO before')
    const { events } = await turn('TOOL task {"agent":"general-purpose","prompt":"Change."}', {
      mode: 'plan',
      maestrlyUltra: true,
      runTask,
    })
    expect(textOf(events)).toContain('Subagent not enabled')
    expect(runTask).not.toHaveBeenCalled()
    expect(sessionsWithTools()).toHaveLength(1)
  })

  it('refreshes added and removed memory without invalidating the project contract', async () => {
    const options = { projectId: 'p1' }
    await turn('ECHO before', options)
    setMemoryCore('New fact.')
    await turn('ECHO updated', options)
    expect(promptText(fake.requests('session/prompt').at(-1))).toContain('New fact.')
    setMemoryCore('')
    await turn('ECHO removed', options)
    expect(promptText(fake.requests('session/prompt').at(-1))).toContain('no longer available')
    writeFileSync(path.join(cwd, 'AGENTS.md'), 'Updated project rules.')
    await turn('ECHO after', options)
    expect(resolutions().map((e) => e.outcome)).toEqual(['new', 'live', 'live', 'new'])
    expect(resolutions().at(-1)?.reason).toBe('instructions')
  })

  it('keeps the session when the memory core changes and sends the new core once', async () => {
    setMemoryCore('---\n# Memory\nSynthetic pinned fact A.')
    await turn('ECHO one')
    expect(systemPromptText(sessionsWithTools().at(-1))).toContain('Synthetic pinned fact A.')
    setMemoryCore('---\n# Memory\nSynthetic pinned fact B.')
    await turn('ECHO two')
    expect(sessionsWithTools()).toHaveLength(1)
    const refreshed = promptText(fake.requests('session/prompt').at(-1))
    expect(refreshed).toContain('<maestrly_memory_refresh>')
    expect(refreshed).toContain('Synthetic pinned fact B.')
    expect(refreshed).not.toContain('<maestrly_instructions>')
    expect(refreshed.endsWith('ECHO two')).toBe(true)
    await turn('ECHO three')
    expect(sessionsWithTools()).toHaveLength(1)
    expectContinuingPrompt(promptText(fake.requests('session/prompt').at(-1)), 'ECHO three', false)
  })

  it('starts a new seeded session when the tool set changes', async () => {
    await turn('ECHO first answer')
    const firstSession = getAntigravitySessionBinding(conversationId)?.sessionId
    h.mcpTools = {
      echo,
      extra: tool({ description: 'Extra.', inputSchema: z.object({}), execute: async () => 'extra' }),
    }
    await turn('ECHO second')
    const sessions = fake
      .requests('session/new')
      .filter((entry) => (entry.params as { mcpServers: unknown[] }).mcpServers.length)
    expect(sessions).toHaveLength(2)
    expect(fake.declaredTools().map((spec) => spec.name)).toContain('extra')
    const prompt = promptText(fake.requests('session/prompt').at(-1))
    expect(prompt).toContain('first answer')
    expect(resolutions().at(-1)).toMatchObject({
      outcome: 'new',
      reason: 'tools',
      toolsAdded: [expect.stringContaining('extra')],
      toolsRemoved: [],
    })
    expect(getAntigravitySessionBinding(conversationId)?.sessionId).not.toBe(firstSession)
    await expect
      .poll(() =>
        fake
          .requests('session/close')
          .some((entry) => (entry.params as { sessionId: string }).sessionId === firstSession)
      )
      .toBe(true)
  })

  it('replaces a seed that would not fit the prompt limit with a summary and keeps the request last', async () => {
    seedOversizedHistory()
    const compactHistory = vi.fn(async () => ({ summary: 'Summary of the earlier work.' }))
    const { events } = await turn('ECHO hi', { compactHistory })
    expect(compactHistory).toHaveBeenCalledTimes(1)
    expect(events.find((event) => event.kind === 'compaction')).toMatchObject({
      text: 'Summary of the earlier work.',
      strategy: 'summary',
    })
    const prompt = promptText(fake.requests('session/prompt').at(-1))
    expect(prompt).toContain('Previous summary:\nSummary of the earlier work.')
    expect(prompt).not.toContain('earlier tool output')
    expect(prompt.endsWith(`${ANTIGRAVITY_MESSAGE_ANCHOR}\n\nECHO hi`)).toBe(true)
    expect(Buffer.byteLength(prompt, 'utf8')).toBeLessThanOrEqual(ANTIGRAVITY_PROMPT_TEXT_MAX_BYTES)
    expect(events.at(-1)).toMatchObject({ kind: 'finish' })
    expect(textOf(events)).toBe('hi')
    const assistant = listChatMessages(conversationId).at(-1)
    expect(assistant?.parts.some((part) => part.type === 'compaction')).toBe(true)
  })

  it('fits an oversized seed by stubbing older tool outputs, without summarizing or touching the stored history', async () => {
    seedToolHeavyHistory()
    const compactHistory = vi.fn(async () => ({ summary: 'unused' }))
    const { events } = await turn('ECHO hi', { compactHistory })
    expect(compactHistory).not.toHaveBeenCalled()
    expect(kinds(events)).not.toContain('compaction')
    const prompt = promptText(fake.requests('session/prompt').at(-1))
    expect(Buffer.byteLength(prompt, 'utf8')).toBeLessThanOrEqual(ANTIGRAVITY_PROMPT_TEXT_MAX_BYTES)
    expect(prompt).toContain('decided: keep the public API stable')
    expect(prompt).toContain('output removed — rerun or use history_search/history_read')
    expect(prompt).not.toContain('OLD_BUILD compiled module')
    expect(prompt).toContain('request 2')
    expect(prompt).toContain(ANTIGRAVITY_CONDENSED_SEED_NOTE)
    expect(prompt.endsWith(`${ANTIGRAVITY_MESSAGE_ANCHOR}\n\nECHO hi`)).toBe(true)
    expect(textOf(events)).toBe('hi')
    const stored = listChatMessages(conversationId).find((message) => message.id === 'old-assistant')
    const tools = stored?.parts.filter((part) => part.type === 'tool') ?? []
    expect(tools).toHaveLength(5)
    for (const part of tools) {
      expect(part).toMatchObject({ state: { status: 'completed', output: expect.stringContaining('OLD_BUILD') } })
      expect('contextStub' in part ? part.contextStub : undefined).toBeUndefined()
    }
  })

  it('summarizes when stubbing older tool outputs is not enough, and notes the condensed seed', async () => {
    seedToolHeavyHistory('recent answer text\n'.repeat(4_000))
    const compactHistory = vi.fn(async () => ({ summary: 'Summary of the earlier work.' }))
    const { events } = await turn('ECHO hi', { compactHistory })
    expect(compactHistory).toHaveBeenCalledTimes(1)
    const prompt = promptText(fake.requests('session/prompt').at(-1))
    expect(prompt).toContain('Previous summary:\nSummary of the earlier work.')
    expect(prompt).toContain(ANTIGRAVITY_CONDENSED_SEED_NOTE)
    expect(Buffer.byteLength(prompt, 'utf8')).toBeLessThanOrEqual(ANTIGRAVITY_PROMPT_TEXT_MAX_BYTES)
    expect(textOf(events)).toBe('hi')
  })

  it('sends a seed that fits without the condensed note', async () => {
    await turn('ECHO first answer')
    h.mcpTools = {
      echo,
      extra: tool({ description: 'Extra.', inputSchema: z.object({}), execute: async () => 'extra' }),
    }
    await turn('ECHO second')
    expect(promptText(fake.requests('session/prompt').at(-1))).not.toContain(ANTIGRAVITY_CONDENSED_SEED_NOTE)
  })

  it('keeps the full seed when it fits', async () => {
    await turn('ECHO first answer')
    h.mcpTools = {
      echo,
      extra: tool({ description: 'Extra.', inputSchema: z.object({}), execute: async () => 'extra' }),
    }
    const compactHistory = vi.fn(async () => ({ summary: 'unused' }))
    await turn('ECHO second', { compactHistory })
    expect(compactHistory).not.toHaveBeenCalled()
    expect(promptText(fake.requests('session/prompt').at(-1))).toContain('first answer')
  })

  it('fails before prompting when an oversized seed cannot be compacted', async () => {
    seedOversizedHistory()
    const { events } = await turn('ECHO hi')
    expect(events.at(-1)).toMatchObject({
      kind: 'error',
      message: expect.stringMatching(/too large for Google Antigravity.*Nothing was sent/),
    })
    expect(fake.requests('session/prompt')).toHaveLength(0)
    expect(getAntigravitySessionBinding(conversationId)).toBeUndefined()
  })

  it('fails before prompting when the summary still does not fit', async () => {
    seedOversizedHistory()
    const compactHistory = vi.fn(async () => ({ summary: 'still too long\n'.repeat(15_000) }))
    const { events } = await turn('ECHO hi', { compactHistory })
    expect(compactHistory).toHaveBeenCalledTimes(2)
    expect(events.at(-1)).toMatchObject({ kind: 'error', message: expect.stringMatching(/too large/) })
    expect(fake.requests('session/prompt')).toHaveLength(0)
  })

  it('stops declaring MCP tools once the declarations outgrow their budget and serves them on request', async () => {
    h.mcpTools = { echo, ...syntheticMcpTools(60, 'Generates media on the synthetic server. ') }
    const { events } = await turn('TOOL get_tool_schemas {"names":["mcp_maestrly_mcp_tool_0007"]}')
    const systemPrompt = systemPromptText(sessionsWithTools().at(-1))
    const declared = fake.declaredTools()
    const names = declared.map((spec) => spec.name)
    // Antigravity would drop the largest declarations past its own budget; Maestrly keeps them under it.
    expect(Buffer.byteLength(JSON.stringify(declared), 'utf8')).toBeLessThanOrEqual(
      ANTIGRAVITY_DECLARED_TOOLS_MAX_BYTES
    )
    expect(names).toEqual(expect.arrayContaining(['get_tool_schemas', 'call_tool', 'memory_search', 'read']))
    // The whole MCP tier stops being declared, echo included.
    expect(names).not.toContain('mcp_tool_0007')
    expect(listedToolNames(systemPrompt)).toEqual(expect.arrayContaining(['echo', 'mcp_tool_0007']))
    expect(systemPrompt).toContain('- mcp_tool_0007: Generates media on the synthetic server.\n')
    // The tools the prompt asks the model to use unprompted stay declared; the other app tools are listed by name.
    expect(names).not.toContain('memory_list')
    expect(listedToolNames(systemPrompt)).toContain('memory_list')
    expect(listedToolNames(systemPrompt)).not.toContain('memory_search')
    expect(Buffer.byteLength(systemPrompt, 'utf8')).toBeLessThan(ANTIGRAVITY_PROMPT_TEXT_MAX_BYTES)
    expect(textOf(events)).toMatch(/^tool-result:- mcp_tool_0007: Generates media .+\n {2}arguments: \{/)
    // The lookup is the host's own: no tool card.
    expect(kinds(events)).not.toContain('tool-call')
    expect(events.at(-1)).toMatchObject({ kind: 'finish' })
    expect(h.diag.find((entry) => entry.kind === 'antigravity-tool-catalog-summarized')).toMatchObject({
      declared: declared.length,
      declaredBytes: Buffer.byteLength(JSON.stringify(declared), 'utf8'),
    })
  })

  it('runs a tool it does not declare through call_tool with its own card, and the runtime rejects a direct call', async () => {
    const generate = vi.fn(async () => 'generated')
    h.mcpTools = {
      echo,
      ...syntheticMcpTools(60, 'Generates media on the synthetic server. '),
      mcp_tool_0003: tool({
        description: 'Generates media on the synthetic server.',
        inputSchema: z.object({ prompt: z.string() }),
        execute: generate,
      }),
    }
    const direct = await turn('TOOL mcp_tool_0003 {"prompt":"cat"}')
    expect(textOf(direct.events)).toBe('tool-error:unknown tool: "mcp_maestrly_mcp_tool_0003" — check spelling')
    expect(generate).not.toHaveBeenCalled()
    const { events } = await turn('TOOL call_tool {"name":"mcp_tool_0003","arguments":{"prompt":"cat"}}')
    expect(generate).toHaveBeenCalledWith({ prompt: 'cat' }, expect.anything())
    expect(events.find((event) => event.kind === 'tool-call')).toMatchObject({
      toolName: 'mcp_tool_0003',
      input: { prompt: 'cat' },
    })
    expect(textOf(events)).toBe('tool-result:generated')
  })

  it('fails without compacting when the instructions and tool list alone exceed the limit', async () => {
    seedOversizedHistory()
    h.mcpTools = syntheticMcpTools(1_500, `Handles ${'a very long clause without a full stop '.repeat(8)}`)
    const compactHistory = vi.fn(async () => ({ summary: 'unused' }))
    const { events } = await turn('ECHO hi', { compactHistory })
    expect(compactHistory).not.toHaveBeenCalled()
    expect(events.at(-1)).toMatchObject({
      kind: 'error',
      message: expect.stringMatching(/Nothing was sent\. Maestrly's instructions and tool list alone exceed it/),
    })
    expect(fake.requests('session/prompt')).toHaveLength(0)
  })

  it('fails without compacting when the message alone exceeds the limit', async () => {
    seedOversizedHistory()
    const compactHistory = vi.fn(async () => ({ summary: 'unused' }))
    const { events } = await turn(`ECHO ${'y'.repeat(ANTIGRAVITY_PROMPT_TEXT_MAX_BYTES)}`, { compactHistory })
    expect(compactHistory).not.toHaveBeenCalled()
    expect(events.at(-1)).toMatchObject({
      kind: 'error',
      message: expect.stringMatching(/The message alone exceeds it/),
    })
    expect(fake.requests('session/prompt')).toHaveLength(0)
  })

  it('denies native Antigravity tool permission requests', async () => {
    const { events } = await turn('NATIVE')
    expect(textOf(events)).toBe('permission:deny')
  })

  it('cancels the ACP turn when Maestrly aborts and keeps the session the runtime stopped', async () => {
    const { events, result } = await cancelSlowTurn()
    expect(events.at(-1)?.kind).toBe('aborted')
    expect(fake.requests('session/cancel')).toHaveLength(1)
    expect(getAntigravitySessionBinding(conversationId)).toMatchObject({
      sessionId: result.sessionId,
      lastMessageId: listChatMessages(conversationId).at(-1)?.id,
    })
  })

  it('continues the session after a stop instead of seeding a new one', async () => {
    await turn('ECHO before')
    await cancelSlowTurn()
    const { events } = await turn('ECHO after')
    expect(textOf(events)).toBe('after')
    expect(sessionsWithTools()).toHaveLength(1)
    expect(fake.requests('session/delete')).toHaveLength(0)
    expectContinuingPrompt(promptText(fake.requests('session/prompt').at(-1)), 'ECHO after', true)
    expect(manager.liveSessionCount()).toBe(1)
  })

  it('reports a rejected sign-in and marks the account signed out', async () => {
    await manager.listModels()
    rmSync(antigravityTokenPath(manager.root))
    const { events } = await turn('ECHO hi')
    expect(events.at(-1)).toMatchObject({
      kind: 'error',
      message: expect.stringMatching(/sign-in is missing or expired/),
    })
    expect(manager.getStatus().state).toBe('signed-out')
  })

  it('fails the turn when the session never reached the host tools', async () => {
    const { events } = await turn('SKIPMCP')
    expect(events.at(-1)).toMatchObject({
      kind: 'error',
      removeAssistantText: true,
      message: expect.stringMatching(/could not connect to Maestrly's tools/),
    })
    expect(getAntigravitySessionBinding(conversationId)).toBeUndefined()
  })

  it('ends the turn with an error when the server reports a lost harness as its text', async () => {
    await turn('ECHO before')
    expect(getAntigravitySessionBinding(conversationId)).toBeDefined()
    const { events } = await turn('LOSEHARNESS')
    expect(textOf(events)).not.toContain('Agent execution error')
    expect(events.at(-1)).toMatchObject({
      kind: 'error',
      message:
        'Google Antigravity lost this session: Harness process exited unexpectedly (WS close code 1011). Send the message again.',
    })
    expect(getAntigravitySessionBinding(conversationId)).toBeUndefined()
    expect(manager.liveSessionCount()).toBe(0)
  })

  it('ends the turn with an error when the server reports a rejected model call as its last text', async () => {
    await turn('ECHO before')
    const { events } = await turn('APIFAIL')
    expect(textOf(events)).toBe('Reading the files. ')
    expect(events.at(-1)).toMatchObject({
      kind: 'error',
      message: expect.stringMatching(/^Google AI rejected this request as invalid \(400 INVALID_ARGUMENT/),
    })
    expect(getAntigravitySessionBinding(conversationId)).toBeUndefined()
  })

  it('keeps model text that only quotes an API error message', async () => {
    const { events } = await turn('APIQUOTE')
    expect(textOf(events)).toBe('Request contains an invalid argument. is what the API answers.')
    expect(events.at(-1)).toMatchObject({ kind: 'finish', finishReason: 'stop' })
  })

  it('resumes the persisted session on a restarted process with a fresh tool server', async () => {
    await turn('ECHO before')
    const firstUrl = firstMcpUrl(fake.requests('session/new').at(-1))
    await restartServer()
    const { events } = await turn('ECHO after')
    expect(textOf(events)).toBe('after')
    const resumedUrl = firstMcpUrl(fake.requests('session/resume')[0])
    expect(firstUrl).toBeTruthy()
    expect(resumedUrl).toBeTruthy()
    expect(resumedUrl).not.toBe(firstUrl)
    const log = fake.log().map((entry) => entry.method)
    expect(log.lastIndexOf('session/set_config_option')).toBeGreaterThan(log.lastIndexOf('session/resume'))
    expectContinuingPrompt(promptText(fake.requests('session/prompt').at(-1)), 'ECHO after', true)
  })

  it('selects the ACP model variant for the requested effort', async () => {
    await turn('ECHO hi', {
      selection: { providerId: 'builtin_antigravity_subscription', modelId: 'gemini-3.1-pro' },
      reasoningEffort: 'low',
    })
    expect(fake.requests('session/set_config_option').at(-1)?.params).toMatchObject({
      configId: 'model',
      value: 'gemini-3.1-pro-low',
    })
  })

  it('reports an unknown model without starting a session', async () => {
    const { events } = await turn('ECHO hi', {
      selection: { providerId: 'builtin_antigravity_subscription', modelId: 'missing-model' },
    })
    expect(events.at(-1)).toMatchObject({ kind: 'error', message: expect.stringMatching(/missing-model/) })
    expect(fake.requests('session/prompt')).toHaveLength(0)
  })

  it('runs task delegations through the host subagent runtime with the authoritative terminal state', async () => {
    const runTask = vi.fn(
      async (_input: unknown, _id: string, _signal: AbortSignal, update: (state: object) => void) => {
        update({ sub: { profile: null, startedAt: 1 } })
        return { output: 'subagent report', sub: { profile: null, startedAt: 1, durationMs: 5 } }
      }
    )
    const first = await turn('ECHO warm-up')
    const task = fake.declaredTools().find((spec) => spec.name === 'task')
    expect(task?.inputSchema?.properties).toMatchObject({ agent: { type: 'string' } })
    const agent = 'explore'
    expect(promptText(fake.requests('session/prompt').at(-1))).toContain('- explore:')
    expect(first.events.at(-1)?.kind).toBe('finish')
    const { events } = await turn(`TOOL task {"agent":"${agent}","prompt":"Investigate."}`, {
      runTask: runTask as never,
    })
    expect(runTask).toHaveBeenCalledWith(
      { agent, prompt: 'Investigate.' },
      expect.stringMatching(/^agy_/),
      expect.any(AbortSignal),
      expect.any(Function)
    )
    expect(events.find((event) => event.kind === 'tool-state')).toMatchObject({
      state: { status: 'completed', output: 'subagent report', sub: { durationMs: 5 } },
    })
    expect(textOf(events)).toBe('tool-result:subagent report')
  })

  it('deletes an ACP session and its files from the account home', async () => {
    const { result } = await turn('ECHO bye')
    const sessionId = result.sessionId as string
    const meta = path.join(manager.root, '.gemini', 'antigravity-cli', 'conversations', `${sessionId}.meta`)
    expect(existsSync(meta)).toBe(true)
    await manager.deleteSession(sessionId)
    expect(existsSync(meta)).toBe(false)
    await manager.deleteSession('../../escape')
    expect(existsSync(manager.root)).toBe(true)
  })

  it('discards a session that never acknowledged a stop and seeds the next turn', async () => {
    await turn('ECHO earlier-answer')
    expect(manager.liveSessionCount()).toBe(1)
    const { events } = await cancelSlowTurn('DEAF')
    expect(events.at(-1)?.kind).toBe('aborted')
    expect(manager.liveSessionCount()).toBe(0)
    const next = await turn('ECHO after')
    expect(textOf(next.events)).toBe('after')
    expect(sessionsWithTools()).toHaveLength(2)
    expect(promptText(fake.requests('session/prompt').at(-1))).toContain('earlier-answer')
  }, 20_000)

  it('keeps the reply when the video interpreter recovers a timed-out handoff', async () => {
    fake.env.FAKE_ACP_SCENARIO = 'steer-hang'
    h.mcpTools = { video_clip: videoTool }
    h.describeEphemeralToolMedia.mockResolvedValue({ text: 'A kite flies over the beach.' })
    const { events } = await turn('TOOL video_clip {}', { steerAckTimeoutMs: 50 })
    expect(h.describeEphemeralToolMedia).toHaveBeenCalledTimes(1)
    expect(textOf(events)).toContain('A kite flies over the beach.')
    expect(events.at(-1)?.kind).toBe('finish')
    expect(manager.liveSessionCount()).toBe(0)
    expect(getAntigravitySessionBinding(conversationId)).toBeUndefined()
  })

  it.each(['steer-empty', 'steer-late-empty'])('reports missing video replies in %s', async (scenario) => {
    fake.env.FAKE_ACP_SCENARIO = scenario
    h.mcpTools = { video_clip: videoTool }
    await turn('ECHO warm-up')
    const { events } = await turn('TOOL video_clip {}', { steerAckTimeoutMs: 50 })
    expect(textOf(events).trim()).toBe('Checking the video.')
    expect(fake.requests('session/prompt')).toHaveLength(3)
    if (scenario === 'steer-late-empty') {
      expect(h.diag).toContainEqual(expect.objectContaining({ reason: 'timeout' }))
    }
    expect(events.at(-1)).toMatchObject({ kind: 'error', message: expect.stringMatching(/media.*try again/i) })
    expect(h.diag).toContainEqual(expect.objectContaining({ kind: 'antigravity-media-no-reply' }))
    expect(manager.liveSessionCount()).toBe(0)
    expect(getAntigravitySessionBinding(conversationId)).toBeUndefined()
  })

  describe('direct tool image delivery', () => {
    const LARGE_PNG_B = Buffer.concat([Buffer.from(SMALL_PNG, 'base64'), Buffer.alloc(13_000, 0x42)]).toString('base64')
    const LARGE_BYTES_A = Buffer.byteLength(LARGE_PNG_A, 'base64')
    const LARGE_BYTES_B = Buffer.byteLength(LARGE_PNG_B, 'base64')

    const makeShotTool = (base64: string, label: string) =>
      tool({
        description: `Capture ${label}.`,
        inputSchema: z.object({}),
        execute: async () =>
          mcpResultToChatToolOutput({
            content: [
              { type: 'text', text: label },
              { type: 'image', data: base64, mimeType: 'image/png' },
            ],
          }),
      })

    it('delivers small tool images inline and oversized screenshots via mid-turn ACP steering without calling the interpreter', async () => {
      h.mcpTools = {
        small_shot: makeShotTool(SMALL_PNG, 'small-shot'),
        large_shot: makeShotTool(LARGE_PNG_A, 'large-shot'),
      }

      const inline = await turn('TOOL small_shot {}')
      expect(textOf(inline.events)).toBe('tool-result:small-shot[image]')
      expect(fake.requests('session/prompt')).toHaveLength(1)
      expect(h.describeEphemeralToolImage).not.toHaveBeenCalled()

      const steered = await turn('TOOL large_shot {}')
      expect(textOf(steered.events)).toContain('tool-result:large-shot[Full-resolution image from large_shot')
      expect(textOf(steered.events)).toContain(`|steered:image/png:${LARGE_BYTES_A}`)
      expect(h.describeEphemeralToolImage).not.toHaveBeenCalled()
      // Turn 1 (1 prompt) + Turn 2 (1 initial prompt + 1 mid-turn steer prompt) on the same reused session.
      const prompts = fake.requests('session/prompt')
      expect(prompts).toHaveLength(3)
      const steerPrompt = prompts[2].params as { prompt: Array<Record<string, unknown>> }
      expect(steerPrompt.prompt[0]).toMatchObject({
        type: 'text',
        text: expect.stringContaining('<maestrly_tool_images tool="large_shot"'),
      })
      expect(steerPrompt.prompt[1]).toMatchObject({
        type: 'image',
        mimeType: 'image/png',
        dataLength: LARGE_PNG_A.length,
      })
      expect(manager.liveSessionCount()).toBe(1)
    })

    it('sums token usage across superseded prompts and the final steered prompt', async () => {
      h.mcpTools = { large_shot: makeShotTool(LARGE_PNG_A, 'usage-shot') }
      const { events } = await turn('TOOLUSAGE large_shot {}')
      expect(textOf(events)).toContain(`|steered:image/png:${LARGE_BYTES_A}`)
      expect(events.at(-1)).toMatchObject({
        kind: 'finish',
        usage: {
          usageVersion: 2,
          input: 3000,
          output: 250,
          cachedInput: 600,
        },
      })
    })

    it('serializes concurrent oversized screenshot calls without races', async () => {
      h.mcpTools = {
        shot_a: makeShotTool(LARGE_PNG_A, 'shot-a'),
        shot_b: makeShotTool(LARGE_PNG_B, 'shot-b'),
      }
      const { events } = await turn('TOOLS2 shot_a shot_b')
      const answer = textOf(events)
      expect(answer).toContain(`image/png:${LARGE_BYTES_A}`)
      expect(answer).toContain(`image/png:${LARGE_BYTES_B}`)
      expect(h.describeEphemeralToolImage).not.toHaveBeenCalled()
      // 1 initial prompt + 2 serialized steer prompts.
      expect(fake.requests('session/prompt')).toHaveLength(3)
    })

    it('uses the Image Interpreter when dropImages is true', async () => {
      h.mcpTools = { large_shot: makeShotTool(LARGE_PNG_A, 'text-only-shot') }
      h.describeEphemeralToolImage.mockResolvedValue({
        text: 'Summary from fallback interpreter',
        model: 'test-interpreter',
      })
      const { events } = await turn('TOOL large_shot {}', { dropImages: true })
      expect(h.describeEphemeralToolImage).toHaveBeenCalledTimes(1)
      expect(fake.requests('session/prompt')).toHaveLength(1)
      expect(textOf(events)).toContain('Summary from fallback interpreter')
      expect(textOf(events)).not.toContain('|steered:')
    })

    it('falls back to the Image Interpreter when mid-turn steering is rejected', async () => {
      fake.env.FAKE_ACP_SCENARIO = 'steer-reject'
      h.mcpTools = { large_shot: makeShotTool(LARGE_PNG_A, 'rejected-shot') }
      h.describeEphemeralToolImage.mockResolvedValue({
        text: 'Described after steer rejection',
        model: 'fallback-model',
      })
      const { events } = await turn('TOOL large_shot {}')
      expect(events.at(-1)?.kind).toBe('finish')
      expect(h.describeEphemeralToolImage).toHaveBeenCalledTimes(1)
      expect(textOf(events)).toContain('Described after steer rejection')
      expect(h.diag).toContainEqual(
        expect.objectContaining({ kind: 'antigravity-tool-image-steer-fallback', reason: 'error' })
      )
      // A clean RPC rejection leaves the original prompt and session intact.
      expect(manager.liveSessionCount()).toBe(1)
    })

    it('falls back on steer timeout and discards the tainted session', async () => {
      fake.env.FAKE_ACP_SCENARIO = 'steer-hang'
      h.mcpTools = { large_shot: makeShotTool(LARGE_PNG_A, 'hung-shot') }
      // Establish a bound live session first so we verify timeout retires both live and persisted state.
      await turn('ECHO warm-up')
      expect(manager.liveSessionCount()).toBe(1)
      expect(getAntigravitySessionBinding(conversationId)).toBeDefined()

      h.describeEphemeralToolImage.mockResolvedValue({
        text: 'Described after steer timeout',
        model: 'fallback-model',
      })
      const { events } = await turn('TOOL large_shot {}', { steerAckTimeoutMs: 60 })
      expect(events.at(-1)?.kind).toBe('finish')
      expect(h.describeEphemeralToolImage).toHaveBeenCalledTimes(1)
      expect(textOf(events)).toContain('Described after steer timeout')
      expect(h.diag).toContainEqual(
        expect.objectContaining({ kind: 'antigravity-tool-image-steer-fallback', reason: 'timeout' })
      )
      // Tainted session must not be reused on the next turn.
      expect(manager.liveSessionCount()).toBe(0)
      expect(getAntigravitySessionBinding(conversationId)).toBeUndefined()
    })

    it('unblocks without deadlock when aborted during a hung steer', async () => {
      fake.env.FAKE_ACP_SCENARIO = 'steer-hang'
      h.mcpTools = { large_shot: makeShotTool(LARGE_PNG_A, 'abort-shot') }
      const controller = new AbortController()
      const pending = turn('TOOL large_shot {}', { signal: controller.signal, steerAckTimeoutMs: 10_000 })
      await vi.waitFor(() => expect(fake.requests('session/prompt')).toHaveLength(2))
      controller.abort()
      const { events } = await pending
      expect(events.at(-1)?.kind).toBe('aborted')
      expect(h.describeEphemeralToolImage).not.toHaveBeenCalled()
    })
  })
})
