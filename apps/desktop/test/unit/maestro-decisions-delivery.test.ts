/**
 * Delivery of the person's answers to pinned decisions, through the real chat service and database: only the model is
 * simulated. The answer must reach the agent exactly once, before anything that waits behind it.
 */
import { afterAll, afterEach, beforeEach, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  webContents: { isDestroyed: () => false, send: vi.fn() } as {
    isDestroyed: () => boolean
    send: ReturnType<typeof vi.fn>
  } | null,
  runChat: vi.fn(),
}))
const wc = h.webContents!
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

import { addProvider, removeProvider } from '../../src/main/chat/catalog'
import { listChatMessages } from '../../src/main/chat/chat-store'
import { setApiKey } from '../../src/main/chat/credentials'
import { openMaestroDecision } from '../../src/main/chat/maestro-decisions'
import { ensureSwarmTasks, onSwarmDispatchStarted } from '../../src/main/chat/maestro-swarm'
import type { ChatIpcDeps } from '../../src/main/chat/service'
import {
  answerMaestroDecision,
  convertMaestroConversationToStandard,
  deliverMaestroAnswers,
  disposeChat,
  hasDeliverableMaestroAnswers,
  isChatConversationRunning,
  registerChatIpc,
  replyChatQuestion,
  startConversationPeerTurn,
  stopChat,
  waitForChatConversationSlot,
} from '../../src/main/chat/service'
import { subscribeChatStream } from '../../src/main/chat/stream-subscribers'
import { createConversationLinkService } from '../../src/main/conversation-link-service'
import { reservePeerMessage } from '../../src/main/conversation-link-store'
import { getConversation, listAllConversations, patchConvUiPrefs } from '../../src/main/store'
import {
  conversationsWithUndeliveredMaestroAnswers,
  listPendingMaestroDecisions,
} from '../../src/main/store/maestro-decisions'
import { maestroDecisionCallId, type MaestroDecision } from '../../src/shared/maestro-decisions'
import { closeDb, freshDb } from '../helpers/db'
import { makeConversation, makeWorkspace } from '../helpers/factories'

type Handler = (event: unknown, ...args: any[]) => any
let handlers: Map<string, Handler>
let orch: string
let worker: string
let providerId: string
/** Turns the model holds open, in order; each ends when its function is called. */
let turns: Array<() => void>
let hold: boolean
const statuses: Array<[string, { quiet?: boolean } | undefined]> = []

const typed = (text: string) =>
  handlers.get('chat:queue:enqueue')!({ sender: wc }, { conversationId: orch, text, sendIfIdle: true })
const userMessages = () => listChatMessages(orch).filter((message) => message.role === 'user')
const textOf = (message: { parts: Array<{ type: string; text?: string }> }) =>
  message.parts.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('\n')
const hiddenOf = (message: { parts: Array<{ type: string; name?: string; data?: string }> }, name: string) =>
  message.parts.find((part) => part.type === 'file' && part.name === name)?.data ?? ''
const idle = () => vi.waitFor(() => expect(isChatConversationRunning(orch)).toBe(false), { timeout: 5_000 })

function open(key: string, question = `${key}?`): MaestroDecision {
  const opened = openMaestroDecision(orch, { key, question, options: [{ label: 'Yes' }, { label: 'No' }] }, null)
  if (!opened.ok) throw new Error(opened.error)
  return opened.decision
}
const yes = (decision: MaestroDecision) =>
  answerMaestroDecision({
    decisionId: decision.id,
    revision: decision.revision,
    answer: { kind: 'option', label: 'Yes' },
  })

beforeEach(() => {
  freshDb()
  vi.clearAllMocks()
  h.webContents = wc
  turns = []
  hold = false
  statuses.length = 0
  h.runChat.mockImplementation(async (args: { signal?: AbortSignal }) => {
    if (hold)
      await new Promise<void>((resolve) => {
        turns.push(resolve)
        args.signal?.addEventListener('abort', () => resolve(), { once: true })
      })
    return { planSubmitted: false }
  })
  handlers = new Map()
  registerChatIpc({
    mhandle: (channel, fn) => void handlers.set(channel, fn as Handler),
    mon: (channel, fn) => void handlers.set(channel, fn as Handler),
    emitStatus: (_id, status, opts) => void statuses.push([status, opts]),
  } satisfies ChatIpcDeps)
  const workspaceId = makeWorkspace().id
  orch = makeConversation(workspaceId, { experience: 'maestro', name: 'Maestro' }).id
  worker = makeConversation(workspaceId, { name: 'Worker' }).id
  const provider = addProvider({ name: 'Shared', baseURL: 'https://api.example.test/v1/', kind: 'openai' })
  providerId = provider.id
  setApiKey(providerId, 'synthetic-key')
  patchConvUiPrefs(orch, { chat: { providerId, modelId: 'shared-model' } })
})

afterEach(async () => {
  hold = false
  for (const end of turns) end()
  await stopChat(orch)
  await idle()
  closeDb()
})
// The service shuts down for good: only after the last test.
afterAll(() => disposeChat())

it('starts the person’s turn with every answer given so far, as soon as the conversation is free', async () => {
  const currency = open('currency', 'Assume BRL?')
  const pdf = open('pdf', 'Attach a PDF?')
  hold = true
  await typed('Start.')
  await vi.waitFor(() => expect(turns).toHaveLength(1))

  expect(yes(currency)).toMatchObject({ ok: true })
  expect(answerMaestroDecision({ decisionId: pdf.id, revision: 1, answer: { kind: 'delegate' } }).ok).toBe(true)
  await typed('And after that, the docs.')
  // Recorded, still pinned as on its way, and nothing overtakes the running turn.
  expect(listPendingMaestroDecisions(orch).map((decision) => decision.state)).toEqual(['answered', 'answered'])
  expect(userMessages()).toHaveLength(1)

  turns.shift()!()
  await vi.waitFor(() => expect(turns).toHaveLength(1))
  const answers = userMessages()[1]!
  expect(answers).toMatchObject({
    source: 'maestro-decision',
    decisionAnswers: [
      { key: 'currency', question: 'Assume BRL?', answer: { kind: 'option', label: 'Yes' } },
      { key: 'pdf', question: 'Attach a PDF?', answer: { kind: 'delegate' } },
    ],
  })
  expect(textOf(answers)).toBe('Assume BRL? → Yes\n\nAttach a PDF? → You decide')
  expect(hiddenOf(answers, 'maestro-decisions.md')).toContain('currency — Assume BRL? → Yes')
  expect(listPendingMaestroDecisions(orch)).toEqual([])

  // What was typed after the answers goes after them, and carries none of them again.
  turns.shift()!()
  await vi.waitFor(() => expect(userMessages()).toHaveLength(3))
  expect(textOf(userMessages()[2]!)).toBe('And after that, the docs.')
  expect(userMessages()[2]!.decisionAnswers).toBeUndefined()
})

it('keeps an answer when the person presses Stop, and sends it with their next message', async () => {
  const decision = open('currency')
  hold = true
  await typed('Start.')
  await vi.waitFor(() => expect(turns).toHaveLength(1))
  yes(decision)
  await stopChat(orch)
  await idle()
  expect(userMessages()).toHaveLength(1)
  expect(hasDeliverableMaestroAnswers(orch)).toBe(true)

  hold = false
  await typed('Go on.')
  await vi.waitFor(() => expect(userMessages()).toHaveLength(2))
  const next = userMessages()[1]!
  expect(next.source).toBeUndefined()
  expect(textOf(next)).toBe('Go on.')
  expect(next.decisionAnswers).toMatchObject([{ key: 'currency', answer: { kind: 'option', label: 'Yes' } }])
  await idle()
  expect(h.runChat).toHaveBeenCalledTimes(2)
})

it('delivers what the previous run left behind before the returns that were waiting', async () => {
  ensureSwarmTasks(orch, [{ key: 'api', title: 'API', resourceId: 'builder' }])
  onSwarmDispatchStarted({ orchestratorId: orch, requestKey: 'api', conversationId: worker, branch: 'b', title: 'API' })
  reservePeerMessage({
    messageId: 'result-1',
    fromConversationId: worker,
    toConversationId: orch,
    originKey: 'dispatch-result:1',
    dedupeKey: 'result',
    kind: 'result',
    body: 'API done.',
    hop: 2,
    reportBack: false,
    resultStatus: 'success',
  })
  // The window is not there yet: nothing starts, and nothing is lost.
  h.webContents = null
  const decision = open('currency')
  const answered = yes(decision)
  expect(answered.ok).toBe(true)
  let windowAt = 2
  const link = createConversationLinkService({
    getConversation,
    listConversations: listAllConversations,
    workspaceName: () => null,
    isRunning: isChatConversationRunning,
    startPeerTurn: startConversationPeerTurn,
    waitForSlot: waitForChatConversationSlot,
    hasPersonAnswers: hasDeliverableMaestroAnswers,
    deliverPersonAnswers: deliverMaestroAnswers,
    conversationsWithPersonAnswers: conversationsWithUndeliveredMaestroAnswers,
    messagesPage: () => ({ messages: [], hasMore: false }),
    sleep: async () => {
      if (--windowAt <= 0) h.webContents = wc
      await new Promise((resolve) => setTimeout(resolve, 1))
    },
    now: Date.now,
    text: (key) => key,
  })
  await link.reconcile()
  await link.idle()
  await idle()
  expect(userMessages().map((message) => message.source)).toEqual(['maestro-decision', 'conversation-message'])
  expect(userMessages()[1]!.peer).toMatchObject({ messageId: 'result-1' })
})

it('does not fail again after every turn when the answers cannot start one', async () => {
  subscribeChatStream(wc as never, orch)
  removeProvider(providerId)
  const decision = open('currency')
  yes(decision)
  await vi.waitFor(() =>
    expect(wc.send.mock.calls.some(([, payload]) => (payload as { kind?: string })?.kind === 'error')).toBe(true)
  )
  await new Promise((resolve) => setTimeout(resolve, 60))
  expect(wc.send.mock.calls.filter(([, payload]) => (payload as { kind?: string })?.kind === 'error')).toHaveLength(1)
  expect(hasDeliverableMaestroAnswers(orch)).toBe(false)
  // Still recorded and still on the person's screen: it goes with their next message.
  expect(listPendingMaestroDecisions(orch)).toHaveLength(1)
  const provider = addProvider({ name: 'Other', baseURL: 'https://api.example.test/v1/', kind: 'openai' })
  setApiKey(provider.id, 'synthetic-key')
  patchConvUiPrefs(orch, { chat: { providerId: provider.id, modelId: 'shared-model' } })
  await typed('Now.')
  await vi.waitFor(() => expect(userMessages()[0]?.decisionAnswers).toHaveLength(1))
})

it('answers by question id, as phones and the assistant do, and refuses an outdated one', async () => {
  const decision = open('currency')
  replyChatQuestion(maestroDecisionCallId({ id: decision.id, revision: 9 }), [['Yes']])
  expect(listPendingMaestroDecisions(orch)[0]).toMatchObject({ state: 'open' })
  replyChatQuestion(maestroDecisionCallId(decision), [])
  await vi.waitFor(() => expect(userMessages()).toHaveLength(1))
  expect(userMessages()[0]!.decisionAnswers).toMatchObject([{ answer: { kind: 'delegate' } }])
})

it('does not alert again for a turn whose decision already did', async () => {
  h.runChat.mockImplementationOnce(async () => {
    open('currency')
    return { planSubmitted: false }
  })
  await typed('Start.')
  await vi.waitFor(() => expect(statuses.at(-1)?.[0]).toBe('ready'))
  expect(statuses.at(-1)?.[1]).toEqual({ quiet: true })
  await idle()
  await typed('Another.')
  await vi.waitFor(() => expect(statuses.filter(([status]) => status === 'ready')).toHaveLength(2))
  expect(statuses.at(-1)?.[1]).toBeUndefined()
})

it('unpins everything when the conversation is cleared, edited before it, or leaves Maestro', async () => {
  open('one')
  await handlers.get('chat:clear')!({ sender: wc }, orch)
  expect(listPendingMaestroDecisions(orch)).toEqual([])

  h.runChat.mockImplementationOnce(async (args: { assistantMessageId?: string }) => {
    const assistant = listChatMessages(orch).find((message) => message.role === 'assistant')
    openMaestroDecision(orch, { key: 'two', question: 'two?' }, args.assistantMessageId ?? assistant!.id)
    return { planSubmitted: false }
  })
  await typed('First.')
  await vi.waitFor(() => expect(listPendingMaestroDecisions(orch)).toHaveLength(1))
  await idle()
  const [first] = userMessages()
  await expect(
    handlers.get('chat:resend')!({ sender: wc }, { conversationId: orch, fromMessageId: first!.id, text: 'Edited.' })
  ).resolves.toMatchObject({ ok: true })
  expect(listPendingMaestroDecisions(orch)).toEqual([])
  await idle()

  open('three')
  expect(convertMaestroConversationToStandard(orch)).toEqual({ ok: true })
  expect(listPendingMaestroDecisions(orch)).toEqual([])
})
