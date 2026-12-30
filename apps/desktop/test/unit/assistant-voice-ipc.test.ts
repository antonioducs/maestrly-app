import { randomUUID } from 'node:crypto'
import { setAssistantSettings } from '../../src/main/assistant/assistant-settings'
import { setAssistantRoleResolver } from '../../src/main/chat/harness/assistant-role'
import { recordHumanTurnOrigin, clearHumanTurnOrigin } from '../../src/main/chat/conversation-dispatch-authorization'
import { assistantRuntimeFor } from '../../src/main/chat/tools/assistant'
import { localItems } from '../../src/main/assistant/pending-host'
import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { setAssistantHostAccess } from '../../src/main/assistant/assistant-context'
import { registerAssistantIpc, type AssistantIpcDeps } from '../../src/main/assistant/assistant-ipc'
import { upsertChatMessage } from '../../src/main/chat/chat-store'
import { registerVoiceEndpoint } from '../../src/main/assistant/realtime/voice-endpoint'
import { registerRemoteUiTarget } from '../../src/main/remote-ui-targets'
import { VirtualSender } from '../../src/main/remote-host/server/virtual-sender'
import { emitChatHost } from '../../src/main/chat/host-events'
import { getConversation, setAppSetting, setConversationArchived } from '../../src/main/store'
import { ASSISTANT_CONVERSATION_SETTING } from '../../src/shared/assistant'
import type { VoiceInstruction, VoiceRoute } from '../../src/shared/voice-chat'
import { closeDb, freshDb } from '../helpers/db'
import { makeConversation, makeStandaloneConversation, makeWorkspace } from '../helpers/factories'

const h = vi.hoisted(() => ({
  deliver: vi.fn(),
  hangup: vi.fn(),
  pending: vi.fn(),
  ids: [] as string[],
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
  getChatQuestionBroker: () => ({ pendingConversationIds: () => h.ids, revision: () => 'instance' }),
  getChatPermissionBroker: () => ({ pendingConversationIds: () => [] }),
  replyChatQuestion: h.answer,
  deliverVoiceInstruction: h.deliver,
  observeVoiceQueue: vi.fn(),
}))

beforeEach(() => {
  h.ids = []
  freshDb()
  vi.clearAllMocks()
})
afterEach(() => {
  setAssistantHostAccess(null)
  closeDb()
})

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
        promptId: send.mock.calls.findLast((call) => call[0] === 'assistant:voice-notice')?.[1]?.promptId,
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
  expect(await invoke('voice-commit', { routeId: second.routeId, nextId: route.routeId })).toBe(true)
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
  h.ids = [assistant.id]
  h.pending.mockReturnValue({ questions, permissions: [] })
  emitChatHost(assistant.id, 'chat:delta:' + assistant.id, { kind: 'questions-pending', questions })
  await vi.waitFor(() => expect(send).toHaveBeenCalled())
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
    promptId: send.mock.calls.findLast((call) => call[0] === 'assistant:voice-notice')?.[1]?.promptId,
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
  for (const channel of [
    'voice-commit',
    'voice-connect',
    'pending-voice',
    'voice-drafts',
    'voice-discard',
    'voice-retry',
    'voice-transcript',
    'realtime-tool',
  ]) {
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

it('clarifies a garbled workspace, switches to the busy chat and only sends fresh instructions there', async () => {
  const { start, say, invoke } = fixture()
  const dest = makeConversation(makeWorkspace({ name: 'open-wyd-go' }).id, { name: 'main', status: 'working' })
  makeConversation(makeWorkspace({ name: 'Store' }).id, { name: 'main' })
  upsertChatMessage({
    id: 'answer',
    role: 'assistant',
    conversationId: dest.id,
    createdAt: 3,
    parts: [{ type: 'text', id: 't', text: 'Existing context' }],
  })
  const source = await start()
  const { options, error } = await say(source, 'chama pra mim o main loop em Widget', 'transfer_call', {
    query: 'main loop em Widget',
  })
  expect(error).toBeTruthy()
  expect(options).toHaveLength(2)
  const { route } = await say(source, 'Open WYD', 'transfer_call', { query: 'main do Open WYD' })
  expect(route.target.conversationId).toBe(dest.id)
  expect(await invoke('voice-commit', { routeId: source.routeId, nextId: 'fake' })).toBe(false)
  expect(await invoke('voice-commit', { routeId: source.routeId, nextId: route.routeId })).toBe(true)
  expect(getConversation(dest.id)?.status).toBe('working')
  expect(await say(route, 'Status', 'conversation_status')).toMatchObject({ lastAnswer: 'Existing context' })
  expect(h.deliver).not.toHaveBeenCalled()
  expect(h.hangup).not.toHaveBeenCalled()
  h.deliver.mockResolvedValueOnce({ status: 'queued', messageId: 'later' })
  expect(await say(route, 'Run tests')).toMatchObject({ status: 'queued' })
  expect(h.deliver).toHaveBeenCalledExactlyOnceWith(
    expect.anything(),
    expect.objectContaining({ conversationId: dest.id, text: 'Run tests' })
  )
  await invoke('realtime-stop', route.routeId)
})

it('rechecks access at commit and never substitutes a local chat for an unavailable computer', async () => {
  const { project, start, invoke, say } = fixture()
  const source = await start()
  const routeId = source.routeId
  expect(await say(source, 'Call remote', 'transfer_call', { query: 'host:other:' + project.id })).toHaveProperty(
    'error'
  )
  const { route } = JSON.parse((await invoke('voice-connect', { routeId, conversationId: project.id })) as string)
  setConversationArchived(project.id, true)
  expect(await invoke('voice-commit', { routeId, nextId: route.routeId })).toBe(false)
  expect(await say(source, 'Status', 'conversation_status')).toHaveProperty('recentVoiceRequests')
  expect(h.hangup).not.toHaveBeenCalled()
  await invoke('realtime-stop', routeId)
})

function paired() {
  const local = fixture()
  const host = { id: 'server/work', label: 'Studio', state: 'online' }
  // The same conversation ID exists in both profiles.
  const target = { conversationId: local.project.id, name: 'Checkout', workspaceName: 'Payments', maestro: false }
  const key = 'host:' + host.id + ':' + target.conversationId
  const events = new EventEmitter()
  const writes = vi.fn(async (input: VoiceInstruction) => ({ status: 'queued', messageId: input.id }))
  const watch = vi.fn(async () => target)
  const invoke = vi.fn(async (_id: string, channel: string, args: unknown[]): Promise<unknown> => {
    expect(channel).toBe('chat:voice')
    const input = args[0] as VoiceInstruction & { op: string }
    switch (input.op) {
      case 'list':
        return [target]
      case 'target':
        return target
      case 'watch':
        return watch()
      case 'send':
        return writes(input)
      case 'leave':
        return true
      default:
        throw new Error('Unsupported')
    }
  })
  setAssistantHostAccess({
    hosts: () => [host],
    invoker: { online: () => host.state === 'online', invoke: invoke as never },
    onEvent(listener) {
      events.on('push', listener)
      return () => void events.off('push', listener)
    },
    onChanged(listener) {
      events.on('change', listener)
      return () => void events.off('change', listener)
    },
  })
  return { ...local, host, target, key, events, writes, watch, bridge: invoke }
}

it('disambiguates across computers, including equal IDs, and scopes live notices to this leg', async () => {
  const { start, say, invoke, send, project, events, host, key, writes } = paired()
  const source = await start()
  const { options } = await say(source, 'Call Checkout', 'transfer_call', { query: 'Checkout' })
  expect(options).toEqual([expect.stringContaining('this computer'), expect.stringContaining('Studio')])
  const { route } = await say(source, 'Studio', 'transfer_call', { query: options[1] })
  expect(route.target).toMatchObject({ conversationId: key, hostName: 'Studio' })
  expect(await invoke('voice-commit', { routeId: source.routeId, nextId: route.routeId })).toBe(true)
  const event = { routeId: route.routeId, kind: 'result', text: 'Remote response' }
  events.emit('push', 'other/computer', 'chat:voice-notice', [event])
  events.emit('push', host.id, 'chat:voice-notice', [{ ...event, routeId: source.routeId }])
  emitChatHost(project.id, 'chat:delta:' + project.id, { kind: 'error' })
  expect(send).not.toHaveBeenCalledWith('assistant:voice-notice', expect.anything())
  events.emit('push', host.id, 'chat:voice-notice', [event])
  expect(send).toHaveBeenCalledWith('assistant:voice-notice', event)
  expect(writes).not.toHaveBeenCalled()
  expect(h.deliver).not.toHaveBeenCalled()
  await invoke('realtime-stop', route.routeId)
  expect(events.listenerCount('push')).toBe(0)
})

it('replaces a stranded remote session and ignores the old renderer stop', async () => {
  const { start, say, invoke, key, events, bridge, sender } = paired()
  const old = await start(key)
  expect(events.listenerCount('push')).toBe(1)
  await invoke('voice-transcript', { routeId: old.routeId, id: 'unfinished', text: 'Recover me' })
  const current = await start()
  expect(h.hangup).toHaveBeenCalledExactlyOnceWith('synthetic')
  expect(events.listenerCount('push')).toBe(0)
  expect(events.listenerCount('change')).toBe(0)
  expect(sender.listenerCount('destroyed')).toBe(1)
  expect(bridge).toHaveBeenCalledWith(
    expect.anything(),
    'chat:voice',
    [{ op: 'leave', routeId: old.routeId }],
    expect.anything()
  )
  expect(await invoke('voice-drafts')).toMatchObject([{ conversationId: key, text: 'Recover me', status: 'failed' }])
  await invoke('realtime-stop', old.routeId)
  expect(await say(current, 'Status', 'conversation_status')).toHaveProperty('recentVoiceRequests')
  await invoke('realtime-stop', current.routeId)
  expect(h.hangup).toHaveBeenCalledTimes(2)
})

it.each(['offline', 'unsupported'])(
  'accepts an exact local destination with an %s host but never substitutes it for that host',
  async (state) => {
    const { start, say, invoke, host, bridge } = paired()
    const local = makeConversation(makeWorkspace({ name: 'open-wyd-go' }).id, { name: 'main' })
    if (state === 'offline') host.state = 'offline'
    else bridge.mockRejectedValue(new Error('unknown-channel'))
    const source = await start()
    const query = 'main do open-wyd-go'
    expect(await say(source, query, 'transfer_call', { query })).toMatchObject({
      route: { target: { conversationId: local.id } },
    })
    const remote = query + ' no Studio'
    expect(await say(source, remote, 'transfer_call', { query: remote })).toHaveProperty('error')
    expect(h.deliver).not.toHaveBeenCalled()
    await invoke('realtime-stop', source.routeId)
  }
)

it('never delegates a speculative call naming an offline computer to the current chat', async () => {
  const { start, invoke, host } = paired()
  host.state = 'offline'
  const { routeId } = await start()
  const text = 'Transfer me to Checkout on Studio'
  await invoke('voice-transcript', { routeId, id: 'one', text })
  const result = await invoke('realtime-tool', {
    routeId,
    transcriptIds: ['one'],
    heard: [text],
    name: 'transfer_call',
    fallback: 'ask_assistant',
    arguments: JSON.stringify({ query: 'Checkout on Studio' }),
  })
  expect(JSON.parse(result as string)).toHaveProperty('error')
  expect(h.deliver).not.toHaveBeenCalled()
  expect(await invoke('voice-drafts')).toMatchObject([{ status: 'failed', text }])
  await invoke('realtime-stop', routeId)
})

it.each(['started', 'failed'])(
  'runs the original tool once on a speculative miss and preserves a %s delivery',
  async (status) => {
    const { start, invoke, project } = fixture()
    const { routeId } = await start(project.id)
    const text = 'Chama pra mim o validador fiscal'
    await invoke('voice-transcript', { routeId, id: 'one', text })
    const input = {
      name: 'transfer_call',
      fallback: 'ask_assistant',
      arguments: JSON.stringify({ query: 'validador fiscal' }),
      routeId,
      requestId: 'same',
      transcriptIds: ['one'],
      heard: ['Fabricated summary'],
    }
    h.deliver.mockResolvedValueOnce(status === 'started' ? { status, messageId: 'abc' } : { status, error: 'offline' })
    const run = async () => JSON.parse((await invoke('realtime-tool', input)) as string)
    expect(await Promise.all([run(), run()])).toMatchObject([{ status }, { status }])
    expect(h.deliver).toHaveBeenCalledExactlyOnceWith(
      expect.anything(),
      expect.objectContaining({ conversationId: project.id, text })
    )
    expect(await invoke('voice-drafts')).toMatchObject(
      status === 'started' ? [] : [{ text, status, conversationId: project.id }]
    )
    await invoke('realtime-stop', routeId)
  }
)

it('keeps the source if a remote watch fails, the host goes offline or the host lacks voice', async () => {
  const { start, say, invoke, host, watch, key, events, bridge } = paired()
  const source = await start()
  const { route } = await say(source, 'Call Checkout on Studio', 'transfer_call', { query: 'Checkout on Studio' })
  expect(route.target.conversationId).toBe(key)
  watch.mockRejectedValueOnce(new Error('unavailable'))
  expect(await invoke('voice-commit', { routeId: source.routeId, nextId: route.routeId })).toBe(false)
  expect(events.listenerCount('push')).toBe(0)
  bridge.mockRejectedValueOnce(new Error('unknown-channel'))
  expect(await say(source, 'Call Checkout on Studio', 'transfer_call', { query: 'Checkout on Studio' })).toHaveProperty(
    'error'
  )
  host.state = 'offline'
  const partial = await say(source, 'Call Check', 'transfer_call', { query: 'Check' })
  expect(partial).toMatchObject({ error: expect.any(String), options: [expect.stringContaining('this computer')] })
  expect(partial).not.toHaveProperty('route')
  expect(await invoke('call-conversation', key, {})).toBe(false)
  await expect(start(key)).rejects.toThrow()
  expect(await say(source, 'Call Checkout on Studio', 'transfer_call', { query: 'Checkout on Studio' })).toHaveProperty(
    'error'
  )
  expect(await say(source, 'Status', 'conversation_status')).toHaveProperty('recentVoiceRequests')
  expect(h.hangup).not.toHaveBeenCalled()
  expect(h.deliver).not.toHaveBeenCalled()
  await invoke('realtime-stop', source.routeId)
})

it.each(['timeout', 'wrong receipt', 'disconnect'])(
  'retains an uncertain remote draft on %s and never retries locally',
  async (reason) => {
    const { start, say, invoke, host, key, events, writes, project } = paired()
    const route = await start(key)
    if (reason === 'timeout') writes.mockRejectedValueOnce(new Error('lost receipt'))
    if (reason === 'wrong receipt') writes.mockResolvedValueOnce({ status: 'started', messageId: 'wrong' })
    const receipt = await say(route, 'Do it')
    expect(receipt.status).toBe(reason === 'disconnect' ? 'queued' : 'uncertain')
    expect(writes).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ conversationId: project.id, text: 'Do it', routeId: route.routeId })
    )
    host.state = 'offline'
    events.emit('change')
    const drafts = (await invoke('voice-drafts')) as VoiceInstruction[]
    expect(drafts).toMatchObject([{ conversationId: key, text: 'Do it', status: 'uncertain' }])
    expect(await invoke('voice-retry', { id: drafts[0].id, text: 'Try again' })).toMatchObject({ status: 'failed' })
    expect(writes).toHaveBeenCalledOnce()
    expect(h.deliver).not.toHaveBeenCalled()
    const back = await say(route, 'Return', 'return_to_assistant')
    expect(await invoke('voice-commit', { routeId: route.routeId, nextId: back.route.routeId })).toBe(true)
    expect(events.listenerCount('push')).toBe(0)
    await invoke('realtime-stop', back.route.routeId)
  }
)

it('settles remote drafts after hang-up only on the sending computer’s receipt', async () => {
  const { start, say, invoke, host, key, events } = paired()
  const route = await start(key)
  const { messageId: id } = await say(route, 'Check tests')
  await invoke('realtime-stop', route.routeId)
  events.emit('push', 'wrong/host', 'chat:voice-receipt', [{ id, status: 'started' }])
  expect(await invoke('voice-drafts')).toMatchObject([{ id, status: 'pending' }])
  events.emit('push', host.id, 'chat:voice-receipt', [{ id, status: 'started' }])
  expect(await invoke('voice-drafts')).toEqual([])
  expect(events.listenerCount('push')).toBe(0)
})

it('keeps remote status public, refuses confirmations and retries only the selected remote draft', async () => {
  const { start, say, invoke, bridge, target, writes, key } = paired()
  const route = await start(key)
  bridge.mockResolvedValueOnce(target).mockResolvedValueOnce(
    JSON.stringify({
      name: target.name,
      workspace: target.workspaceName,
      mode: 'agent',
      status: 'working',
      running: true,
      queued: 1,
      pending: { questions: 1, permissions: 0, planReview: null, secret: 'private' },
      recent: [],
      lastAnswer: 'Done. token=private',
      tools: 'private',
    })
  )
  const status = await say(route, 'Status', 'conversation_status')
  expect(status).toMatchObject({ computer: 'Studio', running: true, queued: 1 })
  expect(JSON.stringify(status)).not.toContain('private')
  expect(await say(route, 'Send', 'answer_confirmation', { option: 'Send' })).toHaveProperty('error')
  expect(h.answer).not.toHaveBeenCalled()
  writes.mockRejectedValueOnce(new Error('lost'))
  expect(await say(route, 'Run tests')).toHaveProperty('status', 'uncertain')
  const [draft] = (await invoke('voice-drafts')) as VoiceInstruction[]
  writes.mockImplementationOnce(async (input) => ({ status: 'started', messageId: input.id }))
  expect(await invoke('voice-retry', { id: draft.id, text: 'Edited' })).toMatchObject({ status: 'started' })
  expect(writes).toHaveBeenLastCalledWith(
    expect.objectContaining({ conversationId: target.conversationId, routeId: null, text: 'Edited' })
  )
  expect(h.deliver).not.toHaveBeenCalled()
  expect(await invoke('voice-drafts')).toEqual([])
  await invoke('realtime-stop', route.routeId)
})

it('scopes the host endpoint to remote main windows, eligible chats and live watches', async () => {
  const { assistant, project } = fixture()
  const push = vi.fn()
  const sender = new VirtualSender(push)
  let endpoint!: (event: unknown, input: unknown) => Promise<unknown>
  registerVoiceEndpoint({
    mhandle: (_channel: string, fn: typeof endpoint) => {
      endpoint = fn
    },
  } as never)
  const request = (op: string, fields = {}) => endpoint({ sender }, { op, ...fields })
  await expect(request('list')).rejects.toThrow('Remote desktop required')
  const panel = registerRemoteUiTarget(sender, { role: 'panel', panel: 'notes', convId: project.id })
  await expect(request('list')).rejects.toThrow('Remote desktop required')
  panel()
  const off = registerRemoteUiTarget(sender, { role: 'main' })
  const routeId = randomUUID()
  const watch = { routeId, conversationId: project.id, locale: 'en' }
  try {
    expect(await request('list')).toMatchObject([{ conversationId: project.id }])
    expect(await request('watch', { ...watch, conversationId: assistant.id })).toBeNull()
    await expect(request('watch', { ...watch, conversationId: 'host:another/host:' + project.id })).rejects.toThrow()
    const pending = request('watch', watch)
    await request('leave', { routeId })
    expect(await pending).toBeNull()
    expect(await request('watch', watch)).toMatchObject({ conversationId: project.id })
    emitChatHost(project.id, 'chat:permission:' + project.id, { kind: 'request', title: 'secret' })
    expect(push).toHaveBeenCalledExactlyOnceWith('chat:voice-notice', [
      expect.objectContaining({ routeId, kind: 'question' }),
    ])
    expect(JSON.stringify(push.mock.calls)).not.toContain('secret')
    await request('leave', { routeId })
    emitChatHost(project.id, 'chat:delta:' + project.id, { kind: 'error' })
    expect(push).toHaveBeenCalledOnce()
    expect(
      await request('send', { conversationId: project.id, routeId, id: randomUUID(), text: 'Late' })
    ).toMatchObject({ status: 'failed' })
    setConversationArchived(project.id, true)
    expect(await request('watch', watch)).toBeNull()
  } finally {
    off()
    sender.destroy()
  }
})

it('reads and confirms dictated text in tap mode without submitting a message, and rejects stale prompts', async () => {
  const { assistant, invoke } = fixture()
  h.ids = [assistant.id]
  h.pending.mockReturnValue({
    permissions: [],
    questions: [{ messageId: 'm', toolCallId: 'q', questions: [{ question: 'Describe the task', options: [] }] }],
  })
  const pending = async (input: unknown) =>
    (await invoke('pending-voice', input)) as import('../../src/shared/voice-chat').PendingUpdate
  const { prompt, localQuestion } = await pending({ action: 'list' })
  expect(localQuestion).toEqual({ conversationId: assistant.id, toolCallId: 'q' })
  expect(prompt?.question).toContain('Describe the task')
  const { prompt: check } = await pending({ action: 'answer', id: prompt!.id, text: 'Run tests' })
  expect(check?.question).toContain('Run tests')
  await pending({ action: 'answer', id: prompt!.id, text: 'yes' })
  expect(h.answer).not.toHaveBeenCalled()
  await pending({ action: 'answer', id: check!.id, text: 'confirm' })
  await pending({ action: 'answer', id: check!.id, text: 'confirm' })
  expect(h.answer).toHaveBeenCalledExactlyOnceWith('q', [['Run tests']])
  expect(h.deliver).not.toHaveBeenCalled()
})

it('delivers short prose replies, protects a live choice and keeps blocked transcripts recoverable', async () => {
  const { assistant, project, start, say, invoke, send } = fixture()
  h.deliver.mockResolvedValue({ status: 'started', messageId: 'receipt' })
  const route = await start()
  try {
    expect(await say(route, 'sim')).toMatchObject({ status: 'started' })
    expect(h.deliver).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ text: '🎙 sim' }))
    h.ids = [project.id]
    h.pending.mockReturnValue({
      permissions: [],
      questions: [
        {
          messageId: 'm',
          toolCallId: 'other',
          questions: [{ question: 'Start?', options: [{ label: 'Start' }, { label: 'Cancel' }] }],
        },
      ],
    })
    emitChatHost(assistant.id, 'chat:delta:' + assistant.id, { kind: 'questions-pending', questions: [] })
    await vi.waitFor(() =>
      expect(send).toHaveBeenCalledWith('assistant:voice-notice', expect.objectContaining({ kind: 'question' }))
    )
    const request = 'Cria uma conversa no projeto Loja para corrigir o login'
    expect(await say(route, request)).toMatchObject({ status: 'started' })
    expect(h.deliver).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ text: '🎙 ' + request }))
    expect(await say(route, 'Start')).toHaveProperty('error')
    expect(await invoke('voice-drafts')).toContainEqual(expect.objectContaining({ text: 'Start', status: 'failed' }))
    expect(h.answer).not.toHaveBeenCalled()
    expect(await say(route, 'pode iniciar', 'answer_confirmation', { option: 'Start' })).toMatchObject({
      status: 'answered',
    })
    expect(await say(route, 'pode iniciar')).toHaveProperty('error')
    expect(h.deliver).toHaveBeenCalledTimes(2)
    expect(h.answer).toHaveBeenCalledExactlyOnceWith('other', [['Start']])
    vi.useFakeTimers()
    vi.setSystemTime(Date.now() + 10000)
    expect(await say(route, 'sim')).toMatchObject({ status: 'started' })
    expect(h.deliver).toHaveBeenCalledTimes(3)
  } finally {
    vi.useRealTimers()
    await invoke('realtime-stop', route.routeId)
  }
})

it('keeps the card confirmation path for spoken turns without an active prompt', async () => {
  const { assistant, project, invoke } = fixture()
  const token = {}
  setAssistantRoleResolver((id) => id === assistant.id)
  recordHumanTurnOrigin({
    token,
    conversationId: assistant.id,
    messageId: 'human',
    text: '🎙 Answer Dev',
    signal: new AbortController().signal,
  })
  try {
    h.ids = [project.id]
    h.pending.mockReturnValue({
      permissions: [],
      questions: [
        { messageId: 'm', toolCallId: 'q', questions: [{ question: 'Which branch?', options: [{ label: 'Dev' }] }] },
      ],
    })
    const { itemId, revision } = localItems(project.id)[0]
    const runtime = assistantRuntimeFor(assistant.id, 'agent')!
    const ask = vi.fn(async () => [['Cancel']])
    const propose = () =>
      runtime.respondPending(
        { ref: 'local:' + project.id, itemId, revision, answer: { kind: 'question', option: 'Dev' } },
        ask
      )
    await invoke('pending-voice', { action: 'list' })
    expect(await propose()).toMatchObject({ code: 'unavailable', error: expect.stringContaining('spoken prompt') })
    expect(ask).not.toHaveBeenCalled()
    setAssistantSettings({ voice: { autoSpeak: false } })
    expect(await propose()).toMatchObject({ code: 'declined' })
    expect(ask).toHaveBeenCalledWith([
      expect.objectContaining({ ownerApproval: true, question: expect.stringContaining('Dev') }),
    ])
    expect(h.answer).not.toHaveBeenCalled()
    ask.mockResolvedValueOnce([['Approve']])
    expect(await propose()).toMatchObject({ status: 'answered' })
    expect(h.answer).toHaveBeenCalledExactlyOnceWith('q', [['Dev']])
  } finally {
    await invoke('pending-voice', { action: 'close' })
    clearHumanTurnOrigin(assistant.id, token)
    setAssistantRoleResolver(null)
  }
})

function waitingQuestion(id: string) {
  h.ids = [id]
  h.pending.mockReturnValue({
    permissions: [],
    questions: [
      {
        messageId: 'm',
        toolCallId: 'q',
        questions: [{ question: 'Which branch?', options: [{ label: 'Main' }, { label: 'Dev' }] }],
      },
    ],
  })
}

it('reads a live prompt again after a failed transfer, and only on the global route', async () => {
  const { project, start, invoke, say, send } = fixture()
  const prompts = () =>
    send.mock.calls.flatMap(([channel, notice]) =>
      channel === 'assistant:voice-notice' && notice.promptId ? [notice as { promptId: string; routeId: string }] : []
    )
  vi.useFakeTimers()
  let routeId = ''
  try {
    waitingQuestion(project.id)
    const source = await start()
    routeId = source.routeId
    await vi.advanceTimersByTimeAsync(2600)
    expect(prompts()).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(5000)
    expect(prompts()).toHaveLength(1)

    // The renderer clears its prompt while the call moves, so nothing may be announced until the move settles.
    const refused = await say(source, 'Connect me to Checkout', 'transfer_call', { query: 'Checkout' })
    await vi.advanceTimersByTimeAsync(5000)
    expect(prompts()).toHaveLength(1)
    setConversationArchived(project.id, true)
    expect(await invoke('voice-commit', { routeId, nextId: refused.route.routeId })).toBe(false)
    setConversationArchived(project.id, false)
    await vi.advanceTimersByTimeAsync(2600)
    expect(prompts()).toHaveLength(2)
    expect(prompts()[1]).toEqual(prompts()[0])
    expect(
      await invoke('realtime-tool', {
        ...(await (async () => {
          await invoke('voice-transcript', { routeId, id: 'answer', text: 'Dev' })
          return { routeId, requestId: 'answer', transcriptIds: ['answer'], heard: ['Dev'] }
        })()),
        name: 'answer_confirmation',
        promptId: prompts()[1].promptId,
        arguments: JSON.stringify({ option: 'Dev' }),
      }).then((result) => JSON.parse(result as string))
    ).toMatchObject({ status: 'answered' })
    expect(h.answer).toHaveBeenCalledExactlyOnceWith('q', [['Dev']])

    // A conversation keeps its cards. Returning to the assistant starts a fresh dialog.
    const away = await say(source, 'Connect me to Checkout', 'transfer_call', { query: 'Checkout' })
    expect(await invoke('voice-commit', { routeId, nextId: away.route.routeId })).toBe(true)
    routeId = away.route.routeId
    await vi.advanceTimersByTimeAsync(6000)
    expect(prompts()).toHaveLength(2)
    const back = await say(away.route, 'Go back', 'return_to_assistant')
    expect(await invoke('voice-commit', { routeId, nextId: back.route.routeId })).toBe(true)
    routeId = back.route.routeId
    await vi.advanceTimersByTimeAsync(2600)
    expect(prompts()).toHaveLength(3)
    expect(prompts()[2].routeId).toBe(routeId)
  } finally {
    vi.useRealTimers()
    await invoke('realtime-stop', routeId)
  }
})

it('ends the tap-mode prompt when a call starts, so its answer cannot be applied', async () => {
  const { project, start, invoke } = fixture()
  waitingQuestion(project.id)
  const { prompt } = (await invoke('pending-voice', {
    action: 'list',
  })) as import('../../src/shared/voice-chat').PendingUpdate
  expect(prompt?.question).toContain('Which branch?')
  const starting = start()
  await invoke('pending-voice', { action: 'answer', id: prompt!.id, text: 'Dev' })
  const { routeId } = await starting
  expect(await invoke('pending-voice', { action: 'answer', id: prompt!.id, text: 'Dev' })).toEqual({})
  expect(h.answer).not.toHaveBeenCalled()
  await invoke('realtime-stop', routeId)
})
