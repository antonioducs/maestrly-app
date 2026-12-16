import { jsonSchema, tool } from 'ai'
import { net } from 'electron'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { addProvider } from '../../src/main/chat/catalog'
import { listChatMessages, toPublicChatMessages, upsertChatMessage } from '../../src/main/chat/chat-store'
import { setApiKey } from '../../src/main/chat/credentials'
import { chatDiag } from '../../src/main/chat/diag-log'
import { parseParts, toModelMessages } from '../../src/main/chat/message'
import { invalidateProvider } from '../../src/main/chat/provider'
import { runChat } from '../../src/main/chat/runner'
import { closeDb, freshDb, restartDb } from '../helpers/db'
import { makeConversation, makeWorkspace } from '../helpers/factories'

vi.mock('../../src/main/chat/diag-log', () => ({ chatDiag: vi.fn() }))
vi.mock('../../src/main/chat/model-meta', async (original) => ({
  ...(await original<typeof import('../../src/main/chat/model-meta')>()),
  getProviderModelMetaWithStatus: async (id: string) => ({
    status: 'available',
    meta: { reasoning: true, reasoningEfforts: id.startsWith('gemini-4-') ? ['high', 'xhigh'] : ['high'] },
  }),
}))
vi.mock('../../src/main/chat/mcp', async (original) => ({
  ...(await original<typeof import('../../src/main/chat/mcp')>()),
  buildAppTools: async () => ({ tools: {}, close: async () => {} }),
  buildMcpTools: async () => ({ tools: {}, close: async () => {} }),
}))
vi.mock('../../src/main/chat/tools', async (original) => ({
  ...(await original<typeof import('../../src/main/chat/tools')>()),
  buildTools: () => ({
    probe: tool({ inputSchema: jsonSchema({ type: 'object', properties: {} }), execute: async () => 'ok' }),
  }),
}))

const baseURL = 'https://generativelanguage.googleapis.com/v1beta/openai'
const extra_content = { google: { thought_signature: 'synthetic-opaque-value' } }

function sse(deltas: unknown[], finish: string) {
  const choices = [...deltas.map((delta) => ({ delta, finish_reason: null })), { delta: {}, finish_reason: finish }]
  const frames = choices.map((choice) => `data: ${JSON.stringify({ choices: [{ index: 0, ...choice }] })}\r\n\r\n`)
  return new Response(frames.join('') + 'data: [DONE]\r\n\r\n', { headers: { 'content-type': 'text/event-stream' } })
}

type RequestBody = {
  reasoning_effort?: string
  messages: Array<{ tool_calls?: Array<{ id: string; extra_content?: typeof extra_content }> }>
}

function setup(deltas: unknown[]) {
  const ws = makeWorkspace()
  const conv = makeConversation(ws.id)
  const gemini = addProvider({ name: 'Gemini', baseURL })
  setApiKey(gemini.id, 'test-key')
  const requests: RequestBody[] = []
  const events: unknown[] = []
  vi.spyOn(net, 'fetch').mockImplementation(async (_url, init) => {
    requests.push(JSON.parse(String(init?.body)))
    return (requests.length === 1 ? sse(deltas, 'tool_calls') : sse([{ content: 'Done.' }], 'stop')) as never
  })
  let turn = 0
  async function run(modelId: string, providerId = gemini.id) {
    turn++
    upsertChatMessage({
      id: `u${turn}`,
      conversationId: conv.id,
      role: 'user',
      createdAt: turn * 10,
      parts: [{ type: 'text', id: 't', text: 'Probe.' }],
    })
    await runChat({
      conversationId: conv.id,
      projectId: ws.id,
      cwd: conv.cwd,
      selection: { providerId, modelId },
      reasoningOverride: 'xhigh',
      broker: { assert: async () => {} } as never,
      questionBroker: {} as never,
      emit: (event) => events.push(event),
      signal: new AbortController().signal,
      assistantMessageId: `a${turn}`,
      assistantCreatedAt: turn * 10 + 1,
      responseStartedAt: turn * 10 + 1,
    })
    expect(listChatMessages(conv.id).at(-1)?.error).toBeUndefined()
  }
  const calls = (index: number) => requests[index]?.messages.flatMap((m) => m.tool_calls ?? [])
  return { run, calls, requests, events, gemini, conv }
}

const call = { index: 0, id: 'call_0', type: 'function', function: { name: 'probe', arguments: '{}' } }

describe('Gemini BYOK tool signatures', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    freshDb()
  })
  afterEach(() => {
    invalidateProvider()
    vi.restoreAllMocks()
    closeDb()
  })

  it('keeps legacy and malformed optional metadata usable, and fails closed on missing provenance', () => {
    const geminiReplay = { providerId: 'google', modelId: 'gemini-4-neon', providerFingerprint: 'test-backend' }
    const part = { type: 'tool', toolName: 'probe', input: {}, state: { status: 'completed', output: 'ok' } }
    const parts = parseParts(
      JSON.stringify([
        { ...part, id: 'a', toolCallId: 'a' },
        { ...part, id: 'b', toolCallId: 'b', geminiThoughtSignature: 42 },
        { ...part, id: 'c', toolCallId: 'c', geminiThoughtSignature: extra_content.google.thought_signature },
      ])
    )
    const message = {
      role: 'assistant' as const,
      id: 'message',
      conversationId: 'conv',
      createdAt: 1,
      parts,
      model: { providerId: geminiReplay.providerId, modelId: geminiReplay.modelId },
      providerFingerprint: geminiReplay.providerFingerprint,
    }
    const [assistant] = toModelMessages([message], { geminiReplay })
    expect(assistant.content).toHaveLength(3)
    expect(assistant.content[0]).not.toHaveProperty('providerOptions')
    expect(assistant.content[1]).not.toHaveProperty('providerOptions')
    expect(assistant.content[2]).toHaveProperty('providerOptions.google.thoughtSignature')
    for (const other of [undefined, { ...geminiReplay, providerId: 'other' }, { ...geminiReplay, modelId: 'other' }]) {
      expect(JSON.stringify(toModelMessages([message], { geminiReplay: other }))).not.toContain('thoughtSignature')
    }
    const legacy = { ...message, providerFingerprint: undefined }
    expect(JSON.stringify(toModelMessages([legacy], { geminiReplay }))).not.toContain('thoughtSignature')
  })

  it.each([
    ['gemini-4-neon', [{ tool_calls: [{ ...call, extra_content }] }]],
    [
      'gemini-4-hydrogen',
      [{ tool_calls: [call] }, { tool_calls: [{ index: 0, function: { arguments: '' }, extra_content }] }],
    ],
  ] as const)('replays a signature within a turn and after SQLite reload for %s', async (modelId, deltas) => {
    const { run, calls, requests, events, gemini, conv } = setup([...deltas])
    await run(modelId)
    expect(requests[0].reasoning_effort).toBe('xhigh')
    expect(calls(1)?.[0]?.extra_content).toEqual(extra_content)
    expect(requests[1].messages).toContainEqual({ role: 'tool', tool_call_id: 'call_0', content: 'ok' })
    restartDb()
    invalidateProvider()
    await run(modelId)
    expect(calls(2)?.[0]?.extra_content).toEqual(extra_content)
    const other = addProvider({ name: 'Other', baseURL: 'https://other.invalid/v1' })
    setApiKey(other.id, 'test-key')
    await run('other-model', other.id)
    expect(calls(3)?.[0]?.id).toBe('call_0')
    expect(JSON.stringify(requests[3])).not.toContain('extra_content')
    setApiKey(gemini.id, 'changed-key')
    await run(modelId)
    expect(calls(4)?.[0]?.extra_content).toBeUndefined()
    const publicData = [events, toPublicChatMessages(listChatMessages(conv.id)), vi.mocked(chatDiag).mock.calls]
    expect(JSON.stringify(publicData).includes(extra_content.google.thought_signature)).toBe(false)
  })

  it('keeps the SDK-generated id and name when the signature arrives with a blank name', async () => {
    const { run, calls } = setup([
      { tool_calls: [{ index: 0, function: { name: 'probe', arguments: '{}' } }] },
      { tool_calls: [{ index: 0, function: { name: '', arguments: '' }, extra_content }] },
    ])
    await run('models/gemini-3-flash-preview')
    expect(calls(1)?.[0]?.id).toBeTruthy()
    expect(calls(1)?.[0]?.extra_content).toEqual(extra_content)
    await run('models/gemini-3-flash-preview')
    expect(calls(2)).toEqual(calls(1))
  })

  it('matches a delayed signature by index and keeps unsigned calls usable', async () => {
    const { run, calls, requests } = setup([
      {
        tool_calls: [
          { ...call, id: 'call_1', index: 1 },
          { ...call, function: { name: 'probe', arguments: '{' } },
        ],
      },
      { tool_calls: [{ index: 0, function: { arguments: '}' } }] },
      { tool_calls: [{ index: 0, extra_content }] },
    ])
    await run('gemini-3-flash-preview')
    expect(requests[0].reasoning_effort).toBeUndefined()
    expect(calls(1)?.map((c) => c.extra_content)).toEqual([extra_content, undefined])
    restartDb()
    await run('gemini-3-flash-preview')
    expect(calls(2)?.map((c) => c.extra_content)).toEqual([extra_content, undefined])
  })
})
