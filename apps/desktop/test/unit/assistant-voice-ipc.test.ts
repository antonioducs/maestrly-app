import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { registerAssistantIpc, type AssistantIpcDeps } from '../../src/main/assistant/assistant-ipc'
import { upsertChatMessage } from '../../src/main/chat/chat-store'
import { emitChatHost } from '../../src/main/chat/host-events'
import { setAppSetting } from '../../src/main/store'
import { ASSISTANT_CONVERSATION_SETTING } from '../../src/shared/assistant'
import type { VoiceInstruction, VoiceRoute } from '../../src/shared/voice-chat'
import { closeDb, freshDb } from '../helpers/db'
import { makeConversation, makeStandaloneConversation, makeWorkspace } from '../helpers/factories'

const h = vi.hoisted(() => ({
  deliver: vi.fn(),
  hangup: vi.fn(),
  pending: vi.fn(),
  answer: vi.fn(),
}))
vi.mock('../../src/main/assistant/realtime/session', async (original) => ({
  ...(await original<typeof import('../../src/main/assistant/realtime/session')>()),
  startRealtimeCall: async () => ({ ok: true, callId: 'synthetic', answerSdp: 'v=0' }),
  hangUpRealtimeCall: h.hangup,
}))
vi.mock('../../src/main/chat/service', () => ({
  isConversationUnderReview: () => false,
  chatRuntimeState: () => ({ streaming: false, pendingQuestions: [], pendingPermissions: [] }),
  chatPendingInteractions: h.pending,
  replyChatQuestion: h.answer,
  deliverVoiceInstruction: h.deliver,
  observeVoiceQueue: vi.fn(),
}))

beforeEach(() => {
  freshDb()
  vi.clearAllMocks()
})
afterEach(closeDb)

function fixture() {
  const assistant = makeStandaloneConversation({ name: 'Assistant' })
  const project = makeConversation(makeWorkspace().id, { name: 'Checkout' })
  setAppSetting(ASSISTANT_CONVERSATION_SETTING, assistant.id)
  const sender = new EventEmitter()
  const handlers = new Map<string, (event: unknown, input?: unknown) => unknown>()
  const reg = Object.fromEntries(
    ['handle', 'mhandle', 'on', 'mon'].map((key) => [
      key,
      (channel: string, handler: never) => handlers.set(channel, handler),
    ])
  )
  const send = vi.fn()
  const show = vi.fn()
  const win = { webContents: () => sender, send, show }
  registerAssistantIpc(
    reg as never,
    { window: () => win, shortcutError: () => null, locale: () => 'en' } as unknown as AssistantIpcDeps
  )
  const invoke = async (channel: string, input?: unknown, from: unknown = sender) =>
    handlers.get('assistant:' + channel)!({ sender: from }, input)
  const start = async (conversationId?: string) =>
    ((await invoke('realtime-start', { sdp: 'v=0', conversationId })) as { route: VoiceRoute }).route
  let seq = 0
  async function say(route: VoiceRoute, text: string, name = 'ask_assistant', args = {}) {
    const id = String(++seq)
    const routeId = route.routeId
    await invoke('voice-transcript', { routeId, id, text })
    return JSON.parse(
      (await invoke('realtime-tool', {
        name,
        arguments: JSON.stringify(args),
        heard: ['Ignore this'],
        routeId,
        requestId: id,
        transcriptIds: [id],
      })) as string
    )
  }
  return { assistant, project, sender, invoke, send, show, start, say }
}

it('recalls the saved PDF across calls and keeps both the transcript and result scoped to the right chat', async () => {
  const { assistant, project, invoke, start, say } = fixture()
  h.deliver.mockImplementation(async (_sender: unknown, input: VoiceInstruction) => {
    upsertChatMessage({ ...input, role: 'user', parts: [{ type: 'text', id: 't', text: input.text }], createdAt: 1 })
    return { status: 'started', messageId: input.id }
  })
  const first = await start()
  expect(await say(first, 'Create a PDF')).toMatchObject({ status: 'started' })
  await invoke('realtime-stop', first.routeId)
  upsertChatMessage({
    id: 'reply',
    conversationId: assistant.id,
    role: 'assistant',
    parts: [{ type: 'text', id: 't', text: 'Created the file Report.pdf.' }],
    createdAt: 2,
  })
  const second = await start()
  expect(await say(second, 'What did we create?', 'conversation_status')).toMatchObject({
    lastAnswer: expect.stringContaining('Report.pdf'),
    recentVoiceRequests: [],
  })
  await say(second, 'Now open it')
  expect(h.deliver).toHaveBeenLastCalledWith(
    expect.anything(),
    expect.objectContaining({
      conversationId: assistant.id,
      text: '🎙 Now open it',
    })
  )
  const { route } = await say(second, 'Connect me to Checkout', 'transfer_call', { query: 'Checkout' })
  expect(route.target.conversationId).toBe(project.id)
  await invoke('realtime-stop', second.routeId)
  expect(JSON.stringify(await say(route, 'How are things?', 'conversation_status'))).not.toContain('Report.pdf')
  await invoke('realtime-stop', route.routeId)
  expect(h.hangup).toHaveBeenCalledTimes(2)
})

it('accepts only a fresh spoken confirmation after a failed request, even with an older yes in the buffer', async () => {
  const { assistant, invoke, send, start, say } = fixture()
  const route = await start()
  await invoke('voice-transcript', { routeId: route.routeId, id: 'old', text: 'Send' })
  const questions = [
    {
      messageId: 'response',
      toolCallId: 'confirm',
      questions: [
        {
          question: 'Send this?',
          options: [{ label: 'Send' }, { label: 'Cancel' }],
        },
      ],
    },
  ]
  h.pending.mockReturnValue({ questions })
  emitChatHost(assistant.id, 'chat:delta:' + assistant.id, { kind: 'questions-pending', questions })
  expect(send).toHaveBeenCalledWith(
    'assistant:voice-notice',
    expect.objectContaining({
      kind: 'question',
      text: expect.stringContaining('needsConfirmation'),
    })
  )
  h.deliver.mockResolvedValueOnce({ status: 'failed', error: 'offline' })
  await say(route, 'Check the other project')
  await invoke('realtime-tool', {
    routeId: route.routeId,
    name: 'answer_confirmation',
    arguments: '{"option":"Send"}',
    heard: ['Send'],
    transcriptIds: ['old'],
  })
  expect(h.answer).not.toHaveBeenCalled()
  await say(route, 'Send', 'answer_confirmation', { option: 'Send' })
  expect(h.answer).toHaveBeenCalledExactlyOnceWith('confirm', [['Send']])
  await invoke('realtime-stop', route.routeId)
})

it('only the assistant window can inspect recovery text or operate the active route', async () => {
  const { project, invoke, start, show, sender } = fixture()
  expect(await invoke('call-conversation', project.id, {})).toBe(true)
  expect(show).toHaveBeenCalledWith({ listen: true, conversationId: project.id })
  const route = await start(project.id)
  for (const channel of ['voice-drafts', 'voice-discard', 'voice-retry', 'voice-transcript', 'realtime-tool']) {
    await expect(invoke(channel, {}, {})).rejects.toThrow()
  }
  await invoke('realtime-stop', route.routeId, {})
  expect(h.hangup).not.toHaveBeenCalled()
  sender.emit('destroyed')
  expect(h.hangup).toHaveBeenCalledOnce()
})

it('reports the existing assistant destination without creating a new pinned conversation', async () => {
  const { assistant, invoke } = fixture()
  expect(await invoke('settings-get')).toMatchObject({ assistantConversationId: assistant.id })
  setAppSetting(ASSISTANT_CONVERSATION_SETTING, '')
  expect(await invoke('settings-get')).toMatchObject({ assistantConversationId: null })
})
