/**
 * Backstage turns of a Maestro orchestrator, through the real chat service and database: only the model is simulated.
 */
import { afterAll, afterEach, beforeEach, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  webContents: { isDestroyed: () => false, send: vi.fn() },
  runChat: vi.fn(),
  runStop: vi.fn(),
  hooks: false,
}))
const wc = h.webContents
vi.mock('../../src/main/window-ipc', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/window-ipc')>()),
  getMainWebContents: () => h.webContents,
  broadcast: vi.fn(),
}))
vi.mock('../../src/main/chat/runner', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/chat/runner')>()),
  runChat: h.runChat,
}))
vi.mock('../../src/main/chat/virtual-subagents', () => ({ listEffectiveAgents: vi.fn(async () => []) }))
vi.mock('../../src/main/chat/plugin-hooks', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/chat/plugin-hooks')>()),
  hooksActive: () => h.hooks,
  runSessionStart: async () => ({ context: [] }),
  runUserPromptSubmit: async () => ({ context: [] }),
  runStop: h.runStop,
}))

import { addProvider } from '../../src/main/chat/catalog'
import { getChatMessage, listChatMessagesPage, upsertChatMessage } from '../../src/main/chat/chat-store'
import { setApiKey } from '../../src/main/chat/credentials'
import { openMaestroDecision } from '../../src/main/chat/maestro-decisions'
import { ensureSwarmTasks, onSwarmDispatchStarted } from '../../src/main/chat/maestro-swarm'
import type { ChatIpcDeps } from '../../src/main/chat/service'
import {
  disposeChat,
  isChatConversationRunning,
  registerChatIpc,
  reportMaestroReturnFailure,
  startConversationPeerTurn,
  stopChat,
} from '../../src/main/chat/service'
import { subscribeChatStream } from '../../src/main/chat/stream-subscribers'
import { tellPersonTool } from '../../src/main/chat/tools/tell-person'
import type { ToolContext } from '../../src/main/chat/tools/util'
import { patchConvUiPrefs } from '../../src/main/store'
import { reservePeerMessage } from '../../src/main/conversation-link-store'
import type { ChatMessage, MessagePart } from '../../src/shared/chat'
import { closeDb, freshDb } from '../helpers/db'
import { makeConversation, makeWorkspace } from '../helpers/factories'

type Handler = (event: unknown, ...args: any[]) => any
interface Turn {
  assistantMessageId: string
  conversationId: string
  messageMeta?: { space?: string }
  emit: (channel: string, payload: unknown) => void
}
let handlers: Map<string, Handler>
let orch: string
let worker: string
const statuses: Array<[string, { quiet?: boolean; silent?: boolean } | undefined]> = []

const idle = () => vi.waitFor(() => expect(isChatConversationRunning(orch)).toBe(false), { timeout: 5_000 })
const conversation = () => listChatMessagesPage(orch, { space: 'conversation' }).messages
const backstage = () => listChatMessagesPage(orch, { space: 'backstage' }).messages
const textOf = (message: { parts: MessagePart[] }) =>
  message.parts.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('\n')
const events = (kind: string) =>
  wc.send.mock.calls.flatMap(([channel, payload]) =>
    channel === `chat:delta:${orch}` && (payload as { kind?: string })?.kind === kind ? [payload as any] : []
  )

function toolCtx(messageId = 'assistant'): ToolContext {
  return {
    conversationId: orch,
    projectId: 'ws',
    messageId,
    toolCallId: 'call',
    cwd: '/repo',
    signal: new AbortController().signal,
    ask: async () => undefined,
    askQuestion: async () => [],
  }
}

/** The model's turn: writes its answer where the runner would, then ends. */
function model(answer: string | ((turn: Turn) => Promise<string>)) {
  h.runChat.mockImplementationOnce(async (turn: Turn) => {
    const text = typeof answer === 'string' ? answer : await answer(turn)
    upsertChatMessage({
      id: turn.assistantMessageId,
      conversationId: orch,
      role: 'assistant',
      parts: [{ type: 'text', id: 'answer', text }],
      ...(turn.messageMeta as { space?: 'backstage' } | undefined),
      finishReason: 'stop',
      createdAt: Date.now(),
    })
    return { planSubmitted: false }
  })
}

let returned = 0
function workerReturn() {
  const messageId = `result-${++returned}`
  return startConversationPeerTurn({
    conversationId: orch,
    messageId,
    fromConversationId: worker,
    fromConversationName: 'Worker',
    kind: 'result',
    body: 'API done.',
    hop: 2,
    reportBack: false,
    resultStatus: 'success',
    maestroReturns: [{ messageId, fromConversationId: worker, fromConversationName: 'Worker', taskKey: 'api' }],
  })
}
const typed = (text: string) => handlers.get('chat:send')!({ sender: wc }, { conversationId: orch, text })
/** A message the orchestrator still expects an answer to, so its worker counts as active. */
const expectAnotherResult = () =>
  reservePeerMessage({
    messageId: 'fix-1',
    fromConversationId: orch,
    toConversationId: worker,
    originKey: 'turn',
    dedupeKey: 'fix',
    kind: 'message',
    body: 'Fix it.',
    hop: 1,
    reportBack: true,
    resultStatus: null,
  })

function boot() {
  registerChatIpc({
    mhandle: (channel, fn) => void handlers.set(channel, fn as Handler),
    mon: (channel, fn) => void handlers.set(channel, fn as Handler),
    emitStatus: (_id, status, opts) => void statuses.push([status, opts]),
  } satisfies ChatIpcDeps)
}

beforeEach(() => {
  freshDb()
  vi.clearAllMocks()
  h.hooks = false
  statuses.length = 0
  h.runChat.mockResolvedValue({ planSubmitted: false })
  handlers = new Map()
  boot()
  const workspaceId = makeWorkspace().id
  orch = makeConversation(workspaceId, { experience: 'maestro', name: 'Maestro' }).id
  worker = makeConversation(workspaceId, { name: 'Worker' }).id
  const provider = addProvider({ name: 'Shared', baseURL: 'https://api.example.test/v1/', kind: 'openai' })
  setApiKey(provider.id, 'synthetic-key')
  patchConvUiPrefs(orch, { chat: { providerId: provider.id, modelId: 'shared-model' } })
  ensureSwarmTasks(orch, [{ key: 'api', title: 'API', resourceId: 'builder' }])
  onSwarmDispatchStarted({ orchestratorId: orch, requestKey: 'api', conversationId: worker, branch: 'b', title: 'API' })
  subscribeChatStream(wc as never, orch)
})
afterEach(async () => {
  await stopChat(orch)
  await idle()
  closeDb()
})
// The service shuts down for good: only after the last test.
afterAll(() => disposeChat())

it('keeps a return and the answer to it backstage, and ends without alerting while work goes on', async () => {
  model('Dispatched and waiting.')
  expect(await typed('Build the checkout.')).toMatchObject({ ok: true })
  await idle()
  expectAnotherResult()
  model('Reviewed, asked for a fix.')
  expect(await workerReturn()).toEqual({ ok: true })
  await idle()

  expect(h.runChat.mock.calls[0]![0].messageMeta).toBeUndefined()
  expect(h.runChat.mock.calls[1]![0].messageMeta).toEqual({ space: 'backstage' })
  expect(conversation().map(textOf)).toEqual(['Build the checkout.', 'Dispatched and waiting.'])
  expect(backstage().map((message) => [message.role, textOf(message)])).toEqual([
    ['user', 'API done.'],
    ['assistant', 'Reviewed, asked for a fix.'],
  ])
  expect(events('user-saved').map((event) => event.space)).toEqual([undefined, 'backstage'])
  const ready = statuses.filter(([status]) => status === 'ready').map(([, opts]) => opts)
  expect(ready).toEqual([undefined, { quiet: true }])
})

it('sends the person one message from backstage, at once, and alerts for it', async () => {
  expectAnotherResult()
  const results: unknown[] = []
  model(async (turn) => {
    results.push(
      await tellPersonTool.execute({ message: 'The checkout is ready to try.' }, toolCtx(turn.assistantMessageId))
    )
    // It is there while the turn goes on.
    expect(conversation().map(textOf)).toEqual(['The checkout is ready to try.'])
    results.push(await tellPersonTool.execute({ message: 'And more.' }, toolCtx(turn.assistantMessageId)))
    return 'Reviewing the rest.'
  })
  await workerReturn()
  await idle()
  expect(results).toEqual([{ ok: true }, { ok: false, error: expect.stringContaining('already sent') }])
  const [note] = conversation()
  expect(note).toMatchObject({
    role: 'assistant',
    executionScope: { kind: 'person-note', turnMessageId: backstage()[1]!.id },
  })
  expect(events('message-added').map((event) => (event.message as ChatMessage).id)).toEqual([note!.id])
  expect(statuses.at(-1)).toEqual(['ready', undefined])
})

it('has the orchestrator answer in the conversation when the person started the turn', async () => {
  let result: unknown
  model(async (turn) => {
    result = await tellPersonTool.execute({ message: 'Hi.' }, toolCtx(turn.assistantMessageId))
    return 'Hello.'
  })
  await typed('Hi?')
  await idle()
  expect(result).toMatchObject({ ok: false, error: expect.stringContaining('reads your answer in the conversation') })
  expect(conversation().map(textOf)).toEqual(['Hi?', 'Hello.'])
})

it('shows the last words when nothing is left that could go on', async () => {
  model('Everything is merged and tested.')
  await workerReturn()
  await idle()
  expect(conversation().map(textOf)).toEqual(['Everything is merged and tested.'])
  expect(statuses.at(-1)).toEqual(['ready', undefined])
})

it('does not repeat itself while a decision waits, though nothing else runs', async () => {
  model(async () => {
    openMaestroDecision(orch, { key: 'currency', question: 'Assume BRL?' }, null)
    return 'Waiting for the currency.'
  })
  await workerReturn()
  await idle()
  expect(conversation()).toEqual([])
  expect(statuses.at(-1)).toEqual(['ready', { quiet: true }])
})

it('always shows a backstage failure, once for the same one', async () => {
  const fail = () =>
    h.runChat.mockImplementationOnce(async () => {
      throw new Error('The provider is down.')
    })
  fail()
  await workerReturn()
  await idle()
  fail()
  await workerReturn()
  await idle()
  expect(conversation()).toMatchObject([{ error: 'The provider is down.', executionScope: { kind: 'person-note' } }])
  expect(statuses.at(-1)).toEqual(['error', undefined])
})

it('tells of a return that could not even start its turn', () => {
  reportMaestroReturnFailure(orch, 'no-model')
  expect(conversation()).toMatchObject([{ error: 'no-model' }])
  expect(statuses).toEqual([
    ['working', { silent: true, quiet: true }],
    ['error', undefined],
  ])
})

it('tells of a backstage turn the app died in the middle of, at the next start', () => {
  const tool = {
    type: 'tool',
    id: 'c',
    toolCallId: 'c',
    toolName: 'bash',
    input: {},
    state: { status: 'running' },
  } as const
  const died = (id: string, space?: 'backstage') =>
    upsertChatMessage({
      id,
      conversationId: orch,
      role: 'assistant',
      parts: [tool],
      ...(space ? { space } : {}),
      createdAt: Date.now(),
    })
  died('told', undefined)
  died('hidden', 'backstage')
  boot()
  expect(conversation().map((message) => [message.errorCode, message.executionScope?.kind])).toEqual([
    ['process-interrupted', undefined],
    ['process-interrupted', 'person-note'],
  ])
  boot()
  expect(conversation()).toHaveLength(2)
})

it('keeps a continuation of a backstage turn backstage, with what was already told', async () => {
  h.hooks = true
  h.runStop.mockResolvedValueOnce({ continueWith: 'Check the tests too.', plugin: 'guard' }).mockResolvedValue({})
  expectAnotherResult()
  model(async (turn) => {
    await tellPersonTool.execute({ message: 'First part is ready.' }, toolCtx(turn.assistantMessageId))
    return 'Done?'
  })
  let second: unknown
  model(async (turn) => {
    second = await tellPersonTool.execute({ message: 'Again.' }, toolCtx(turn.assistantMessageId))
    return 'Tests pass.'
  })
  await workerReturn()
  await vi.waitFor(() => expect(h.runChat).toHaveBeenCalledTimes(2))
  await idle()
  expect(h.runChat.mock.calls[1]![0].messageMeta).toEqual({ space: 'backstage' })
  expect(second).toMatchObject({ ok: false })
  expect(conversation().map(textOf)).toEqual(['First part is ready.'])
  expect(backstage().filter((message) => message.internal)).toHaveLength(1)
  expect(statuses.at(-1)).toEqual(['ready', undefined])
})

it('does not let an edit remove reviews of work that stays merged', async () => {
  model('Dispatched.')
  await typed('Build it.')
  await idle()
  const [ask] = conversation()
  const resend = () =>
    handlers.get('chat:resend')!({ sender: wc }, { conversationId: orch, fromMessageId: ask!.id, text: 'Build less.' })
  expectAnotherResult()
  model('Reviewed.')
  await workerReturn()
  await idle()
  expect(await resend()).toEqual({ ok: false, error: 'backstage-after' })
  expect(getChatMessage(orch, ask!.id)).not.toBeNull()
  expect(backstage()).toHaveLength(2)
})
