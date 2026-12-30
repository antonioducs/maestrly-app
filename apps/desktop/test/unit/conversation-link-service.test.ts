import {
  declareSwarmTasks,
  onSwarmDispatchStarted,
  onSwarmWorkerResult,
  reconcileSwarmMerges,
} from '../../src/main/chat/maestro-swarm'
import {
  listMaestroQueue,
  beginMaestroAttempt,
  admitMaestroReturns,
  setMaestroQueuePaused,
} from '../../src/main/store/maestro-queue'
import { getChatMessage } from '../../src/main/chat/chat-store'
import { transaction } from '../../src/main/store/db'
import { getEventListeners } from 'node:events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { closeDb, freshDb, restartDb } from '../helpers/db'
import { makeConversation, makeWorkspace } from '../helpers/factories'
import { getConversation, getWorkspace, listAllConversations, setConversationArchived } from '../../src/main/store'
import { listSequencedChatMessagesBefore, upsertChatMessage } from '../../src/main/chat/chat-store'
import { reserveConversationDispatch, transitionConversationDispatch } from '../../src/main/conversation-dispatch-store'
import {
  getPeerMessage,
  listPeerMessagesInPhases,
  relationBetween,
  reservePeerMessage,
  transitionPeerMessage,
} from '../../src/main/conversation-link-store'
import {
  createConversationLinkService,
  type ConversationLinkCaller,
  type ConversationLinkServiceDeps,
} from '../../src/main/conversation-link-service'
import type { ConversationPeerTurnInput } from '../../src/main/chat/service'
import { tFor } from '../../src/shared/i18n'
import type { StoredChatMessage } from '../../src/main/chat/chat-store'

let workspaceId: string
let source: string
let child: string
let other: string
let clock: number

function harness(overrides: Partial<ConversationLinkServiceDeps> = {}) {
  const deps: ConversationLinkServiceDeps = {
    getConversation,
    listConversations: listAllConversations,
    workspaceName: (id) => (id ? (getWorkspace(id)?.name ?? null) : null),
    isRunning: vi.fn(() => false),
    startPeerTurn: vi.fn(async (_input: ConversationPeerTurnInput) => ({ ok: true as const })),
    waitForSlot: vi.fn(async () => undefined),
    messagesPage: (conversationId, opts) => listSequencedChatMessagesBefore(conversationId, opts.beforeSeq, opts.limit),
    sleep: vi.fn(async (ms: number) => {
      clock += ms
    }),
    now: () => clock,
    text: (key, params) => tFor('en', 'prompts')(key, params),
    ...overrides,
  }
  return { deps, service: createConversationLinkService(deps) }
}

function human(conversationId = source, overrides: Partial<ConversationLinkCaller> = {}): ConversationLinkCaller {
  return {
    conversationId,
    originKey: 'message:typed-1',
    kind: 'human',
    hop: 0,
    peerConversationId: null,
    reportBack: false,
    assertCurrent: () => undefined,
    ...overrides,
  }
}

function linked(
  conversationId: string,
  peer: string,
  hop: number,
  overrides: Partial<ConversationLinkCaller> = {}
): ConversationLinkCaller {
  return {
    conversationId,
    originKey: `message:linked-${hop}`,
    kind: 'linked',
    hop,
    peerConversationId: peer,
    reportBack: false,
    assertCurrent: () => undefined,
    ...overrides,
  }
}

function dispatch(from: string, to: string): void {
  reserveConversationDispatch({
    dispatchId: `dispatch-${to}`,
    sourceConversationId: from,
    originKey: 'message:m0',
    requestKey: to,
    kind: 'task',
    fingerprint: 'fp',
    title: 'Review',
    prompt: 'Review it',
    placement: 'shared',
    settings: { providerId: 'p', modelId: 'm', reasoning: 'off', fastMode: false },
    inherited: [],
    sourceRef: null,
    workspaceId,
    conversationId: to,
    conversationName: 'Review',
    branch: null,
    baseRevision: null,
  })
  transitionConversationDispatch(`dispatch-${to}`, ['reserved'], 'started')
}

let messageSeq = 0
function say(conversationId: string, role: 'user' | 'assistant', text: string, extra: Partial<StoredChatMessage> = {}) {
  messageSeq += 1
  upsertChatMessage({
    id: `m-${messageSeq}`,
    conversationId,
    role,
    parts: text ? [{ type: 'text', id: `p-${messageSeq}`, text }] : [],
    createdAt: messageSeq,
    ...extra,
  })
}

const peerCalls = (deps: ConversationLinkServiceDeps) =>
  vi.mocked(deps.startPeerTurn).mock.calls.map(([input]) => input)

beforeEach(() => {
  freshDb()
  clock = 1_000
  workspaceId = makeWorkspace({ name: 'Repo' }).id
  source = makeConversation(workspaceId, { name: 'Source', lastActivityAt: 3 }).id
  child = makeConversation(workspaceId, { name: 'Review', lastActivityAt: 1 }).id
  other = makeConversation(workspaceId, { name: 'Ótimo Other', lastActivityAt: 2 }).id
})

afterEach(() => closeDb())

describe('sending messages', () => {
  it('asks the person before the first message to a conversation that is not linked', async () => {
    const { deps, service } = harness()
    const decline = vi.fn(async () => false)
    expect(await service.send(human(), { conversationId: other, message: 'README changed.' }, decline)).toMatchObject({
      ok: false,
      code: 'declined',
    })
    expect(decline).toHaveBeenCalledWith(
      expect.objectContaining({ conversationId: other, relation: null }),
      'README changed.'
    )
    expect(listPeerMessagesInPhases(['queued', 'delivered', 'failed'])).toEqual([])
    expect(deps.startPeerTurn).not.toHaveBeenCalled()

    const accept = vi.fn(async () => true)
    const result = await service.send(human(), { conversationId: other, message: 'README changed.' }, accept)
    expect(result).toMatchObject({
      ok: true,
      status: 'delivered',
      conversationId: other,
      conversationName: 'Ótimo Other',
    })
    expect(peerCalls(deps)[0]).toMatchObject({
      conversationId: other,
      fromConversationId: source,
      fromConversationName: 'Source',
      kind: 'message',
      body: 'README changed.',
      hop: 1,
      reportBack: false,
    })
    expect(peerCalls(deps)[0].onOutcome).toBeUndefined()
    // Linked now: a later message does not ask again.
    await service.send(
      human(source, { originKey: 'message:typed-2' }),
      { conversationId: other, message: 'More.' },
      accept
    )
    expect(accept).toHaveBeenCalledTimes(1)
  })

  it('messages a conversation started from this one without asking', async () => {
    dispatch(source, child)
    const { service } = harness()
    const confirm = vi.fn(async () => true)
    expect(await service.send(human(), { conversationId: child, message: 'Fix item 2.' }, confirm)).toMatchObject({
      status: 'delivered',
    })
    expect(confirm).not.toHaveBeenCalled()
  })

  it('refuses unknown, archived and own targets', async () => {
    const { service } = harness()
    const confirm = vi.fn(async () => true)
    expect(await service.send(human(), { conversationId: source, message: 'x' }, confirm)).toMatchObject({
      code: 'self',
    })
    expect(await service.send(human(), { conversationId: 'missing', message: 'x' }, confirm)).toMatchObject({
      code: 'not-found',
    })
    setConversationArchived(other, true)
    expect(await service.send(human(), { conversationId: other, message: 'x' }, confirm)).toMatchObject({
      code: 'archived',
    })
    expect(confirm).not.toHaveBeenCalled()
  })

  it('lets turns started by another conversation reach only linked conversations', async () => {
    dispatch(source, child)
    const { deps, service } = harness()
    const confirm = vi.fn(async () => true)
    expect(
      await service.send(linked(child, source, 1), { conversationId: other, message: 'x' }, confirm)
    ).toMatchObject({
      code: 'not-linked',
    })
    expect(confirm).not.toHaveBeenCalled()

    expect(
      await service.send(linked(child, source, 2), { conversationId: source, message: 'Done.' }, confirm)
    ).toMatchObject({
      status: 'delivered',
    })
    expect(peerCalls(deps).at(-1)).toMatchObject({ conversationId: source, hop: 3 })
    expect(
      await service.send(
        linked(child, source, 1),
        { conversationId: source, message: 'Tell me.', reportBack: true },
        confirm
      )
    ).toMatchObject({ status: 'delivered' })
  })

  it('delivers a linked send with reportBack at hop 5', async () => {
    dispatch(source, child)
    const { deps, service } = harness()
    const confirm = vi.fn(async () => true)
    const sent = await service.send(
      linked(child, source, 5),
      { conversationId: source, message: 'Tell me.', reportBack: true },
      confirm
    )
    expect(sent).toMatchObject({ ok: true, status: 'delivered' })
    expect(sent.ok && sent.messageId ? getPeerMessage(sent.messageId)?.hop : null).toBe(6)
    expect(peerCalls(deps).at(-1)).toMatchObject({ conversationId: source, hop: 6, reportBack: true })
  })

  it('records nothing when the turn that asked has ended', async () => {
    dispatch(source, child)
    const { deps, service } = harness()
    const ended = human(source, {
      assertCurrent: () => {
        throw new Error('The turn that made this request is no longer active.')
      },
    })
    expect(await service.send(ended, { conversationId: child, message: 'x' }, async () => true)).toMatchObject({
      code: 'turn-ended',
      error: expect.stringMatching(/no longer active/),
    })
    expect(deps.startPeerTurn).not.toHaveBeenCalled()
    expect(listPeerMessagesInPhases(['queued'])).toEqual([])
  })

  it('replays the same message in the same turn instead of delivering it twice', async () => {
    dispatch(source, child)
    const { deps, service } = harness()
    const input = { conversationId: child, message: 'Fix item 2.' }
    const first = await service.send(human(), input, async () => true)
    const again = await service.send(human(), input, async () => true)
    expect(again).toMatchObject({ ok: true, status: 'delivered', replayed: true })
    expect(again.ok && first.ok && again.messageId).toBe(first.ok && first.messageId)
    expect(deps.startPeerTurn).toHaveBeenCalledTimes(1)
  })

  it('queues messages for a busy conversation and delivers them in order when its turn ends', async () => {
    dispatch(source, child)
    let release!: () => void
    const slot = new Promise<void>((resolve) => {
      release = resolve
    })
    const { deps, service } = harness({ waitForSlot: vi.fn(() => slot) })
    vi.mocked(deps.startPeerTurn).mockResolvedValueOnce({ ok: false, error: 'busy' })
    const first = await service.send(human(), { conversationId: child, message: 'first' }, async () => true)
    const second = await service.send(human(), { conversationId: child, message: 'second' }, async () => true)
    expect(first).toMatchObject({ status: 'queued' })
    expect(second).toMatchObject({ status: 'queued' })
    expect(peerCalls(deps).map((input) => input.body)).toEqual(['first'])
    release()
    await service.idle()
    expect(peerCalls(deps).map((input) => input.body)).toEqual(['first', 'first', 'second'])
    expect(listPeerMessagesInPhases(['delivered']).map((record) => record.body)).toEqual(['first', 'second'])
  })

  it('queues a message for a conversation held by a review until the review lets go', async () => {
    dispatch(source, child)
    let release!: () => void
    const slot = new Promise<void>((resolve) => {
      release = resolve
    })
    const { deps, service } = harness({ waitForSlot: vi.fn(() => slot) })
    vi.mocked(deps.startPeerTurn).mockResolvedValueOnce({ ok: false, error: 'review-active' })
    const queued = await service.send(human(), { conversationId: child, message: 'after the review' }, async () => true)
    expect(queued).toMatchObject({ status: 'queued' })
    release()
    await service.idle()
    expect(listPeerMessagesInPhases(['delivered']).map((record) => record.body)).toEqual(['after the review'])
  })

  it('reports a delivery that cannot start and keeps it out of the links', async () => {
    const { deps, service } = harness()
    vi.mocked(deps.startPeerTurn).mockResolvedValueOnce({ ok: false, error: 'executor-active' })
    expect(await service.send(human(), { conversationId: other, message: 'x' }, async () => true)).toMatchObject({
      ok: false,
      code: 'delivery-failed',
      error: expect.stringContaining('executor-active'),
    })
    expect(listPeerMessagesInPhases(['failed'])).toHaveLength(1)
    const confirm = vi.fn(async () => false)
    await service.send(
      human(source, { originKey: 'message:typed-2' }),
      { conversationId: other, message: 'y' },
      confirm
    )
    expect(confirm).toHaveBeenCalledTimes(1)
  })

  it('keeps a message queued while the chat engine is not ready', async () => {
    dispatch(source, child)
    const { deps, service } = harness()
    vi.mocked(deps.startPeerTurn).mockResolvedValue({ ok: false, error: 'desktop-window-unavailable' })
    expect(await service.send(human(), { conversationId: child, message: 'x' }, async () => true)).toMatchObject({
      status: 'queued',
    })
    await service.idle()
    expect(listPeerMessagesInPhases(['queued'])).toHaveLength(1)
  })
})

describe('assistant messages to a running conversation', () => {
  const assistant = () => human(source, { isAssistant: true })
  const input = () => ({ conversationId: other, message: 'Include the test results.' })
  const yes = async () => true

  it('steers once after admission and dedupe with the journal identity and sender attribution', async () => {
    const trySteerAssistantMessage = vi.fn(async () => 'accepted' as const)
    const { service, deps } = harness({ isRunning: () => true, trySteerAssistantMessage })
    const confirm = vi.fn(async () => false)
    const admit = vi.fn(yes)
    const send = () => service.send(assistant(), input(), confirm, admit)
    const first = await send()
    expect(first).toMatchObject({ status: 'delivered', note: expect.stringContaining('steering') })
    const messageId = first.ok && first.messageId
    expect(trySteerAssistantMessage).toHaveBeenCalledWith({
      conversationId: other,
      messageId,
      text: input().message,
      fromConversationId: source,
      fromConversationName: 'Source',
    })
    expect(await send()).toMatchObject({ status: 'delivered', messageId, replayed: true })
    expect(confirm).not.toHaveBeenCalled()
    expect(admit).toHaveBeenCalledTimes(2)
    expect(trySteerAssistantMessage).toHaveBeenCalledOnce()
    expect(relationBetween(source, other)).toBe('linked')
    restartDb()
    await service.reconcile()
    await service.idle()
    expect(deps.startPeerTurn).not.toHaveBeenCalled()
  })

  it('refuses a decline, an expired turn and a target archived during confirmation before journaling', async () => {
    const trySteerAssistantMessage = vi.fn(async () => 'accepted' as const)
    const { service, deps } = harness({ isRunning: () => true, trySteerAssistantMessage })
    expect(await service.send(assistant(), input(), yes, async () => false)).toMatchObject({ code: 'declined' })
    const expired = {
      ...assistant(),
      assertCurrent: () => {
        throw new Error('ended')
      },
    }
    expect(await service.send(expired, input(), yes, yes)).toMatchObject({ code: 'turn-ended' })
    expect(
      await service.send(assistant(), input(), yes, async () => {
        setConversationArchived(other, true)
        return true
      })
    ).toMatchObject({ code: 'archived' })
    expect(trySteerAssistantMessage).not.toHaveBeenCalled()
    expect(deps.startPeerTurn).not.toHaveBeenCalled()
    expect(listPeerMessagesInPhases(['queued', 'delivered', 'failed'])).toEqual([])
  })

  it('keeps normal sends, linked turns, reportBack, reports and idle targets on the peer path', async () => {
    const trySteerAssistantMessage = vi.fn(async () => 'accepted' as const)
    const { service, deps } = harness({ isRunning: (id) => id !== child, trySteerAssistantMessage })
    await service.send(human(), input(), yes)
    await service.send(linked(source, other, 1, { isAssistant: true }), input(), yes, yes)
    await service.send(assistant(), { ...input(), reportBack: true }, yes, yes)
    await service.report(linked(source, other, 1, { isAssistant: true }), { message: 'Report' })
    await service.send(assistant(), { ...input(), conversationId: child }, yes, yes)
    expect(trySteerAssistantMessage).not.toHaveBeenCalled()
    expect(peerCalls(deps).map((entry) => entry.kind)).toEqual(['message', 'message', 'message', 'report', 'message'])
    expect(peerCalls(deps)[2].onOutcome).toBeTypeOf('function')
  })

  it('keeps a concurrent message behind a steer and drains a safe fallback in order', async () => {
    let release!: () => void
    const wait = new Promise<void>((resolve) => {
      release = resolve
    })
    const trySteerAssistantMessage = vi.fn(async () => {
      await wait
      return 'target-unavailable' as const
    })
    const { service, deps } = harness({ isRunning: () => true, trySteerAssistantMessage })
    const send = () => service.send(assistant(), input(), yes, yes)
    const first = send()
    await vi.waitFor(() => expect(trySteerAssistantMessage).toHaveBeenCalledOnce())
    expect(await send()).toMatchObject({ code: 'delivery-uncertain' })
    expect(await service.send(assistant(), { ...input(), message: 'Second' }, yes, yes)).toMatchObject({
      status: 'queued',
    })
    await service.reconcile()
    expect(deps.startPeerTurn).not.toHaveBeenCalled()
    vi.mocked(deps.startPeerTurn).mockResolvedValueOnce({ ok: false, error: 'busy' })
    release()
    const result = await first
    expect(result).toMatchObject({ status: 'queued' })
    await service.idle()
    expect(trySteerAssistantMessage).toHaveBeenCalledOnce()
    expect(peerCalls(deps).map((item) => item.body)).toEqual([input().message, input().message, 'Second'])
    expect(peerCalls(deps)[1]).toMatchObject({
      messageId: result.ok && result.messageId,
      fromConversationId: source,
      hop: 1,
    })
    expect(listPeerMessagesInPhases(['delivered'])).toHaveLength(2)
  })

  it.each(['uncertain', 'exception'])('does not link or retry after %s, even across restart', async (outcome) => {
    const trySteerAssistantMessage = vi.fn(async () => {
      if (outcome === 'exception') throw new Error('timeout')
      return 'uncertain' as const
    })
    const { deps, service } = harness({ isRunning: () => true, trySteerAssistantMessage })
    const result = await service.send(assistant(), input(), yes, yes)
    expect(result).toMatchObject({ code: 'delivery-uncertain', error: expect.stringContaining('Do not resend') })
    expect(relationBetween(source, other)).toBeNull()
    restartDb()
    const recovered = createConversationLinkService(deps)
    await recovered.reconcile()
    await recovered.idle()
    expect(await recovered.send(assistant(), input(), yes, yes)).toEqual(result)
    expect(trySteerAssistantMessage).toHaveBeenCalledOnce()
    expect(deps.startPeerTurn).not.toHaveBeenCalled()
  })

  it('releases the queue on a steering timeout and ignores a late fallback request', async () => {
    vi.useFakeTimers()
    try {
      let finish!: () => void
      const pending = new Promise<'target-unavailable'>((resolve) => {
        finish = () => resolve('target-unavailable')
      })
      const { service, deps } = harness({ isRunning: () => true, trySteerAssistantMessage: () => pending })
      const first = service.send(assistant(), input(), yes, yes)
      await vi.advanceTimersByTimeAsync(0)
      expect(await service.send(assistant(), { ...input(), message: 'Next' }, yes, yes)).toMatchObject({
        status: 'queued',
      })
      await vi.advanceTimersByTimeAsync(10_000)
      expect(await first).toMatchObject({ code: 'delivery-uncertain' })
      await service.idle()
      finish()
      await vi.advanceTimersByTimeAsync(0)
      expect(peerCalls(deps).map((item) => item.body)).toEqual(['Next'])
      expect(listPeerMessagesInPhases(['queued'])).toEqual([])
      expect(listPeerMessagesInPhases(['failed']).map((record) => record.body)).toEqual([input().message])
    } finally {
      vi.useRealTimers()
    }
  })

  it('uses the existing peer queue when the engine has no steering support', async () => {
    const { service, deps } = harness({ isRunning: () => true })
    vi.mocked(deps.startPeerTurn).mockResolvedValueOnce({ ok: false, error: 'busy' })
    expect(await service.send(assistant(), input(), yes, yes)).toMatchObject({ status: 'queued' })
    await service.idle()
    expect(listPeerMessagesInPhases(['delivered'])).toHaveLength(1)
  })

  it('recovers an already admitted fallback without starting it again', async () => {
    const { service, deps } = harness({
      isRunning: () => true,
      trySteerAssistantMessage: async () => 'target-unavailable',
    })
    vi.mocked(deps.startPeerTurn).mockResolvedValue({ ok: false, error: 'chat-unavailable' })
    const result = await service.send(assistant(), input(), yes, yes)
    await service.idle()
    if (!result.ok || !result.messageId) throw new Error('missing journal id')
    say(other, 'user', input().message, {
      source: 'conversation-message',
      peer: {
        messageId: result.messageId,
        fromConversationId: source,
        fromConversationName: 'Source',
        kind: 'message',
      },
    })
    restartDb()
    const recovered = harness()
    await recovered.service.reconcile()
    await recovered.service.idle()
    expect(getPeerMessage(result.messageId)?.phase).toBe('delivered')
    expect(recovered.deps.startPeerTurn).not.toHaveBeenCalled()
  })
})

describe('bringing results back', () => {
  it('delivers the final answer of a message sent with reportBack once', async () => {
    dispatch(source, child)
    const { deps, service } = harness()
    const sent = await service.send(
      human(),
      { conversationId: child, message: 'Review it.', reportBack: true },
      async () => true
    )
    expect(sent).toMatchObject({ status: 'delivered' })
    const delivery = peerCalls(deps)[0]
    expect(delivery).toMatchObject({ reportBack: true, hop: 1 })
    delivery.onOutcome!({ status: 'success', assistantMessageId: 'a', summaryText: 'OK' })
    await vi.waitFor(() => expect(deps.startPeerTurn).toHaveBeenCalledTimes(2))
    expect(peerCalls(deps)[1]).toMatchObject({
      conversationId: source,
      fromConversationId: child,
      fromConversationName: 'Review',
      kind: 'result',
      body: 'OK',
      hop: 2,
      resultStatus: 'success',
    })
    expect(getPeerMessage(sent.ok ? sent.messageId! : '')?.phase).toBe('reported')
    delivery.onOutcome!({ status: 'success', assistantMessageId: 'a', summaryText: 'OK again' })
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(deps.startPeerTurn).toHaveBeenCalledTimes(2)
  })

  it('says why there is no answer and falls back to the latest reply', async () => {
    dispatch(source, child)
    const { deps, service } = harness()
    await service.send(human(), { conversationId: child, message: 'A', reportBack: true }, async () => true)
    peerCalls(deps)[0].onOutcome!({ status: 'error', error: 'turn-failed', assistantMessageId: null })
    await vi.waitFor(() => expect(deps.startPeerTurn).toHaveBeenCalledTimes(2))
    expect(peerCalls(deps)[1]).toMatchObject({ resultStatus: 'error' })
    expect(peerCalls(deps)[1].body).toMatch(/No final answer/)
    expect(peerCalls(deps)[1].body).toMatch(/turn-failed/)

    say(child, 'assistant', 'Reviewed after the guard.')
    await service.send(
      human(source, { originKey: 'message:typed-2' }),
      { conversationId: child, message: 'B', reportBack: true },
      async () => true
    )
    peerCalls(deps)[2].onOutcome!({ status: 'success', assistantMessageId: null })
    await vi.waitFor(() => expect(deps.startPeerTurn).toHaveBeenCalledTimes(4))
    expect(peerCalls(deps)[3].body).toBe('Reviewed after the guard.')
  })

  it('cuts a long answer and says where to read the rest', async () => {
    dispatch(source, child)
    const { deps, service } = harness()
    await service.send(human(), { conversationId: child, message: 'A', reportBack: true }, async () => true)
    peerCalls(deps)[0].onOutcome!({ status: 'success', assistantMessageId: 'a', summaryText: 'x'.repeat(25_000) })
    await vi.waitFor(() => expect(deps.startPeerTurn).toHaveBeenCalledTimes(2))
    expect(peerCalls(deps)[1].body).toMatch(/^x{20000}\n\n\[Truncated; read_conversation shows the full reply\.\]$/)
  })

  it('brings a dispatched conversation result back to its source once', async () => {
    dispatch(source, child)
    const { deps, service } = harness()
    const relay = () =>
      service.relayDispatchResult({
        dispatchId: `dispatch-${child}`,
        sourceConversationId: source,
        conversationId: child,
        outcome: { status: 'success', assistantMessageId: 'a', summaryText: 'Review: README OK.' },
      })
    await relay()
    await relay()
    expect(peerCalls(deps)).toHaveLength(1)
    expect(peerCalls(deps)[0]).toMatchObject({
      conversationId: source,
      fromConversationId: child,
      kind: 'result',
      body: 'Review: README OK.',
      hop: 2,
    })
  })
})

describe('reporting to the source', () => {
  it('reports to the sender of the current turn, or defers to the automatic result', async () => {
    dispatch(source, child)
    const { deps, service } = harness()
    expect(await service.report(linked(child, source, 1), { message: 'Fixed item 2.' })).toMatchObject({
      ok: true,
      status: 'delivered',
      conversationId: source,
    })
    expect(peerCalls(deps)[0]).toMatchObject({ conversationId: source, kind: 'report', hop: 2, reportBack: false })

    const deferred = await service.report(linked(child, source, 1, { reportBack: true, originKey: 'message:x' }), {
      message: 'Done.',
    })
    expect(deferred).toMatchObject({ ok: true, status: 'deferred', conversationId: source })
    expect(deps.startPeerTurn).toHaveBeenCalledTimes(1)
    const deep = await service.report(linked(child, source, 5), { message: 'Still reporting.' })
    expect(deep).toMatchObject({ ok: true, status: 'delivered', conversationId: source })
    expect(deep.ok && deep.messageId ? getPeerMessage(deep.messageId)?.hop : null).toBe(6)
    expect(peerCalls(deps).at(-1)).toMatchObject({ conversationId: source, kind: 'report', hop: 6, reportBack: false })
  })

  it('reports from a typed turn to the conversation that started this one or last sent work', async () => {
    dispatch(source, child)
    const { deps, service } = harness()
    expect(await service.report(human(child), { message: 'Status.' })).toMatchObject({ conversationId: source })

    reservePeerMessage({
      messageId: 'from-source',
      fromConversationId: source,
      toConversationId: other,
      originKey: 'message:m',
      dedupeKey: 'd',
      kind: 'message',
      body: 'Do it.',
      hop: 1,
      reportBack: false,
      resultStatus: null,
    })
    transitionPeerMessage('from-source', ['queued'], 'delivered')
    expect(await service.report(human(other), { message: 'Done.' })).toMatchObject({ conversationId: source })
    expect(peerCalls(deps).map((input) => input.hop)).toEqual([1, 1])

    // A report hands over work too: the latest one the source received came from `other`.
    expect(await service.report(human(source), { message: 'Back.' })).toMatchObject({ conversationId: other })
    const lonely = makeConversation(workspaceId, { name: 'Lonely' }).id
    expect(await service.report(human(lonely), { message: 'Nobody.' })).toMatchObject({ code: 'no-source' })
  })
})

describe('reading conversations', () => {
  it('returns the latest answer and recent text, omitting internal, review-loop and tool-only messages', async () => {
    dispatch(source, child)
    const { service } = harness()
    say(child, 'user', 'Review the README.')
    say(child, 'assistant', 'Looking.')
    say(child, 'assistant', '', {
      parts: [{ type: 'tool', id: 't', toolCallId: 't', toolName: 'read', input: {}, state: { status: 'running' } }],
    })
    say(child, 'user', 'Hidden plan', { internal: true })
    say(child, 'assistant', 'Loop work', {
      executionScope: { kind: 'review-loop', executionId: 'e', loopId: 'l', iteration: 1, maxIterations: 2 },
    })
    say(child, 'user', 'Fix item 2.', {
      source: 'conversation-message',
      peer: { messageId: 'pm', fromConversationId: source, fromConversationName: 'Source', kind: 'message' },
    })
    say(child, 'assistant', 'y'.repeat(5_000))

    const result = await service.read(human(), { conversationId: child })
    if ('ok' in result) throw new Error(result.error)
    expect(result.conversation).toMatchObject({
      conversationId: child,
      name: 'Review',
      relation: 'child',
      workspaceName: 'Repo',
    })
    expect(result.messages.map((entry) => entry.role)).toEqual(['user', 'assistant', 'user', 'assistant'])
    expect(result.messages[2]).toMatchObject({ text: 'Fix item 2.', from: 'Source' })
    expect(result.messages[3]).toMatchObject({ truncated: true })
    expect(result.messages[3].text).toHaveLength(4_000)
    expect(result.lastReply?.text).toHaveLength(5_000)
    expect(result.hasMore).toBe(false)

    const older = await service.read(human(), { conversationId: child, messages: 1, beforeSeq: result.messages[2].seq })
    if ('ok' in older) throw new Error(older.error)
    expect(older.messages.map((entry) => entry.text)).toEqual(['Looking.'])
    expect(older.lastReply).toBeNull()
    expect(older.hasMore).toBe(true)
  })

  it('keeps turns started by another conversation to linked conversations', async () => {
    dispatch(source, child)
    const { service } = harness()
    expect(await service.read(linked(child, source, 1), { conversationId: other })).toMatchObject({
      code: 'not-linked',
    })
    expect(await service.read(linked(child, source, 1), { conversationId: source })).toMatchObject({
      conversation: { relation: 'source' },
    })
    expect(await service.read(human(), { conversationId: other })).toMatchObject({ conversation: { relation: null } })
  })

  it('lists conversations with their relation, filtered by name and access', () => {
    dispatch(source, child)
    const archived = makeConversation(workspaceId, { name: 'Old' }).id
    setConversationArchived(archived, true)
    const { service } = harness()
    const all = service.list(human(), {})
    expect(all.map((item) => [item.name, item.relation])).toEqual([
      ['Review', 'child'],
      ['Ótimo Other', null],
    ])
    expect(service.list(human(), { includeArchived: true }).map((item) => item.name)).toContain('Old')
    expect(service.list(human(), { query: 'otimo' }).map((item) => item.name)).toEqual(['Ótimo Other'])
    expect(service.list(human(), { query: 'REPO review' }).map((item) => item.name)).toEqual(['Review'])
    expect(service.list(linked(child, source, 1), {}).map((item) => [item.name, item.relation])).toEqual([
      ['Source', 'source'],
    ])
    expect(service.list(human(), { limit: 1 })).toHaveLength(1)
  })
})

describe('waiting for a conversation', () => {
  it('returns once the turn and the queued messages are done', async () => {
    dispatch(source, child)
    let running = true
    const { service } = harness({
      isRunning: vi.fn(() => running),
      waitForSlot: vi.fn(async () => {
        running = false
      }),
    })
    say(child, 'assistant', 'Done.')
    const result = await service.wait(human(), { conversationId: child }, new AbortController().signal)
    expect(result).toMatchObject({ ok: true, status: 'idle', result: { lastReply: { text: 'Done.' } } })
  })

  it('times out with what is there so far, and stops when cancelled', async () => {
    dispatch(source, child)
    const { service } = harness({
      isRunning: vi.fn(() => true),
      waitForSlot: vi.fn(() => new Promise<void>(() => undefined)),
    })
    expect(
      await service.wait(human(), { conversationId: child, timeoutSeconds: 5 }, new AbortController().signal)
    ).toMatchObject({ ok: true, status: 'timeout', result: { conversation: { running: true } } })
    const controller = new AbortController()
    controller.abort()
    await expect(service.wait(human(), { conversationId: child }, controller.signal)).rejects.toThrow(/cancelled/)
    expect(
      await service.wait(linked(child, source, 1), { conversationId: other }, new AbortController().signal)
    ).toMatchObject({ code: 'not-linked' })
  })

  it('does not starve the event loop or leak abort listeners while a queued message settles between turns', async () => {
    dispatch(source, child)
    let releaseFirstTurn!: () => void
    let activeTurn: Promise<void> | null = new Promise<void>((resolve) => {
      releaseFirstTurn = resolve
    })
    const realSleep = vi.fn(
      (ms: number, signal?: AbortSignal) =>
        new Promise<void>((resolve) => {
          if (signal?.aborted) return resolve()
          const timer = setTimeout(done, Math.min(ms, 30))
          function done() {
            clearTimeout(timer)
            signal?.removeEventListener('abort', done)
            resolve()
          }
          signal?.addEventListener('abort', done, { once: true })
        })
    )
    const { deps, service } = harness({
      isRunning: vi.fn((id) => (id === child ? activeTurn !== null : false)),
      waitForSlot: vi.fn((id) => (id === child && activeTurn ? activeTurn : Promise.resolve())),
      startPeerTurn: vi.fn(async () => {
        if (activeTurn) return { ok: false as const, error: 'busy' }
        activeTurn = new Promise<void>((resolve) => {
          setTimeout(() => {
            say(child, 'assistant', 'Handled queued message.')
            activeTurn = null
            resolve()
          }, 10)
        })
        return { ok: true as const }
      }),
      sleep: realSleep,
      now: Date.now,
    })

    const queued = await service.send(human(), { conversationId: child, message: 'follow up' }, async () => true)
    expect(queued).toMatchObject({ status: 'queued' })

    const controller = new AbortController()
    const waiting = service.wait(human(), { conversationId: child, timeoutSeconds: 5 }, controller.signal)
    setTimeout(() => {
      const done = releaseFirstTurn
      activeTurn = null
      done()
    }, 10)

    const result = await waiting
    expect(result).toMatchObject({
      ok: true,
      status: 'idle',
      result: { lastReply: { text: 'Handled queued message.' } },
    })
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0)
    expect(vi.mocked(deps.waitForSlot).mock.calls.length).toBeLessThan(10)
  })

  it('yields to sleep instead of spinning if waitForSlot resolves while isRunning stays true', async () => {
    dispatch(source, child)
    const controller = new AbortController()
    const { deps, service } = harness({
      isRunning: vi.fn(() => true),
      waitForSlot: vi.fn(async () => undefined),
    })
    const result = await service.wait(human(), { conversationId: child, timeoutSeconds: 5 }, controller.signal)
    expect(result).toMatchObject({ ok: true, status: 'timeout' })
    expect(vi.mocked(deps.waitForSlot).mock.calls.length).toBeLessThanOrEqual(10)
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0)
  })
})

describe('results arriving together', () => {
  it('delivers each result once when the second one queues while the first is still starting', async () => {
    dispatch(source, child)
    dispatch(source, other)
    let releaseStart!: () => void
    const starting = new Promise<void>((resolve) => {
      releaseStart = resolve
    })
    let activeTurn: Promise<void> | null = null
    let endTurn = () => undefined
    const { deps, service } = harness({
      isRunning: vi.fn((id) => id === source && activeTurn !== null),
      waitForSlot: vi.fn((id) => (id === source && activeTurn ? activeTurn : Promise.resolve())),
      startPeerTurn: vi.fn(async (input: ConversationPeerTurnInput) => {
        if (activeTurn) return { ok: false as const, error: 'busy' }
        activeTurn = new Promise<void>((resolve) => {
          endTurn = () => {
            activeTurn = null
            resolve()
          }
        })
        if (input.body.includes('A done')) await starting
        return { ok: true as const }
      }),
    })
    const outcome = (summaryText: string) => ({ status: 'success' as const, assistantMessageId: 'a', summaryText })

    const first = service.relayDispatchResult({
      dispatchId: `dispatch-${child}`,
      sourceConversationId: source,
      conversationId: child,
      outcome: outcome('A done.'),
    })
    await vi.waitFor(() => expect(deps.startPeerTurn).toHaveBeenCalledTimes(1))
    await service.relayDispatchResult({
      dispatchId: `dispatch-${other}`,
      sourceConversationId: source,
      conversationId: other,
      outcome: outcome('B done.'),
    })
    releaseStart()
    await first
    endTurn()
    await vi.waitFor(() => expect(deps.startPeerTurn).toHaveBeenCalledTimes(2))
    endTurn()
    await service.idle()

    const bodies = peerCalls(deps).map((input) => input.body)
    expect(bodies).toHaveLength(2)
    expect(bodies[0]).toContain('A done.')
    expect(bodies[1]).toContain('B done.')
  })
})

describe('restart', () => {
  it('delivers queued messages and drops results whose turn died with the app', async () => {
    dispatch(source, child)
    const base = {
      fromConversationId: source,
      toConversationId: child,
      originKey: 'message:m',
      kind: 'message' as const,
      hop: 1,
      resultStatus: null,
    }
    reservePeerMessage({ ...base, messageId: 'queued', dedupeKey: 'q', body: 'Queued.', reportBack: false })
    reservePeerMessage({ ...base, messageId: 'waiting', dedupeKey: 'w', body: 'Waiting.', reportBack: true })
    transitionPeerMessage('waiting', ['queued'], 'delivered')
    const { deps, service } = harness()
    await service.reconcile()
    await service.idle()
    expect(getPeerMessage('queued')?.phase).toBe('delivered')
    expect(getPeerMessage('waiting')).toMatchObject({ phase: 'failed', error: 'interrupted-before-result' })
    expect(peerCalls(deps).map((input) => input.body)).toEqual(['Queued.'])
  })

  it('fails queued messages for a deleted target', async () => {
    dispatch(source, child)
    reservePeerMessage({
      messageId: 'orphan',
      fromConversationId: source,
      toConversationId: child,
      originKey: 'message:m',
      dedupeKey: 'o',
      kind: 'message',
      body: 'x',
      hop: 1,
      reportBack: false,
      resultStatus: null,
    })
    const { deps, service } = harness({ getConversation: (id) => (id === child ? undefined : getConversation(id)) })
    await service.reconcile()
    await service.idle()
    expect(getPeerMessage('orphan')).toMatchObject({ phase: 'failed', error: 'target-deleted' })
    expect(deps.startPeerTurn).not.toHaveBeenCalled()
  })
})

describe('swarm lifecycle hooks', () => {
  it('calls onPeerTurnStarted when delivering a message, and ignores throwing hooks', async () => {
    dispatch(source, child)
    const onPeerTurnStarted = vi.fn()
    const { deps, service } = harness({ onPeerTurnStarted })

    const sent = await service.send(human(), { conversationId: child, message: 'Apply fixes.' }, async () => true)
    expect(sent).toMatchObject({ ok: true, status: 'delivered' })
    expect(onPeerTurnStarted).toHaveBeenCalledTimes(1)
    expect(onPeerTurnStarted).toHaveBeenCalledWith({ fromConversationId: source, toConversationId: child })

    // Report delivery does not invoke onPeerTurnStarted.
    const reportRes = await service.report(linked(child, source, 1), { message: 'Update.' })
    expect(reportRes).toMatchObject({ ok: true, status: 'delivered' })
    expect(onPeerTurnStarted).toHaveBeenCalledTimes(1)
    expect(deps.startPeerTurn).toHaveBeenCalledTimes(2)

    // Throwing hook must never break delivery.
    const throwing = vi.fn(() => {
      throw new Error('hook boom')
    })
    const second = harness({ onPeerTurnStarted: throwing })
    const sent2 = await second.service.send(
      human(source, { originKey: 'message:typed-2' }),
      { conversationId: child, message: 'Another fix.' },
      async () => true
    )
    expect(sent2).toMatchObject({ ok: true, status: 'delivered' })
    expect(throwing).toHaveBeenCalledTimes(1)
    expect(getPeerMessage(sent2.ok ? sent2.messageId! : '')?.phase).toBe('delivered')
  })

  it('calls onResult for dispatch results and peer results, and ignores throwing hooks', async () => {
    dispatch(source, child)
    const onResult = vi.fn()
    const { deps, service } = harness({ onResult })

    await service.relayDispatchResult({
      dispatchId: `dispatch-${child}`,
      sourceConversationId: source,
      conversationId: child,
      outcome: { status: 'success', assistantMessageId: 'a', summaryText: 'Done.' },
    })
    // Replaying the same dispatch result does not invoke onResult a second time.
    await service.relayDispatchResult({
      dispatchId: `dispatch-${child}`,
      sourceConversationId: source,
      conversationId: child,
      outcome: { status: 'success', assistantMessageId: 'a', summaryText: 'Done.' },
    })
    expect(onResult).toHaveBeenCalledTimes(1)
    expect(onResult).toHaveBeenCalledWith({
      orchestratorId: source,
      workerConversationId: child,
      status: 'success',
    })
    expect(deps.startPeerTurn).toHaveBeenCalledTimes(1)

    // Peer result with error status invokes onResult with 'error'.
    await service.send(
      human(source, { originKey: 'message:typed-err' }),
      { conversationId: child, message: 'Retry it.', reportBack: true },
      async () => true
    )
    peerCalls(deps)[1].onOutcome!({ status: 'error', error: 'crash', assistantMessageId: null })
    await vi.waitFor(() => expect(deps.startPeerTurn).toHaveBeenCalledTimes(3))
    expect(onResult).toHaveBeenCalledTimes(2)
    expect(onResult).toHaveBeenLastCalledWith({
      orchestratorId: source,
      workerConversationId: child,
      status: 'error',
    })

    // Throwing onResult must never break result delivery.
    const throwingOnResult = vi.fn(() => {
      throw new Error('result hook boom')
    })
    const second = harness({ onResult: throwingOnResult })
    await second.service.relayDispatchResult({
      dispatchId: `dispatch-${child}-2`,
      sourceConversationId: source,
      conversationId: child,
      outcome: { status: 'success', assistantMessageId: 'b', summaryText: 'Delivered anyway.' },
    })
    expect(throwingOnResult).toHaveBeenCalledTimes(1)
    expect(second.deps.startPeerTurn).toHaveBeenCalledTimes(1)
    expect(peerCalls(second.deps)[0]).toMatchObject({
      conversationId: source,
      fromConversationId: child,
      kind: 'result',
      body: 'Delivered anyway.',
      resultStatus: 'success',
    })
  })
})

describe('Maestro return delivery', () => {
  beforeEach(() => {
    source = makeConversation(workspaceId, { name: 'Orchestrator', experience: 'maestro' }).id
  })

  function register(id: string, key: string) {
    dispatch(source, id)
    declareSwarmTasks(source, [{ key, title: key }])
    onSwarmDispatchStarted({ orchestratorId: source, requestKey: key, conversationId: id, branch: key, title: key })
    return {
      dispatchId: 'dispatch-' + id,
      sourceConversationId: source,
      conversationId: id,
      outcome: { status: 'success' as const, assistantMessageId: 'a', summaryText: 'Identical report' },
    }
  }

  it('admits 120 results exactly once despite 360 callbacks and ten busy retries', async () => {
    let release!: () => void
    const slot = new Promise<void>((resolve) => {
      release = resolve
    })
    let busy = 10
    const admitted: ConversationPeerTurnInput[] = []
    const { service } = harness({
      waitForSlot: () => slot,
      startPeerTurn: async (input) => {
        if (busy-- > 0) return { ok: false, error: 'busy' }
        admitted.push(input)
        return { ok: true }
      },
    })
    const workers = Array.from({ length: 120 }, (_, i) =>
      register(makeConversation(workspaceId, { name: 'Worker ' + i }).id, 'task' + i)
    )
    await Promise.all(workers.flatMap((input) => Array.from({ length: 3 }, () => service.relayDispatchResult(input))))
    release()
    await service.idle()
    const ids = admitted.flatMap((input) => input.maestroReturns?.map((p) => p.messageId) ?? [input.messageId])
    expect(ids).toHaveLength(120)
    expect(new Set(ids).size).toBe(120)
    expect(admitted).toHaveLength(6)
    expect(admitted[0]?.body).toContain('task19')
    expect(listPeerMessagesInPhases(['queued'])).toHaveLength(0)
  })

  it('pauses while waiting, allows direct messages and never replays cancelled returns', async () => {
    let release!: () => void
    const slot = new Promise<void>((resolve) => {
      release = resolve
    })
    const { service, deps } = harness({ waitForSlot: vi.fn(() => slot) })
    const a = register(child, 'a')
    const b = register(other, 'b')
    await service.relayDispatchResult(a)
    await vi.waitFor(() => expect(deps.waitForSlot).toHaveBeenCalled())
    service.setMaestroQueuePaused(source, true)
    await service.idle()
    await service.relayDispatchResult(b)
    release()
    await service.idle()
    expect(peerCalls(deps)).toHaveLength(0)
    await service.send(human(child), { conversationId: source, message: 'direct' }, async () => true)
    expect(peerCalls(deps)[0]?.body).toBe('direct')
    const id = listPeerMessagesInPhases(['queued'])[0]!.messageId
    expect(service.resolveMaestroReturns(source, [id], 'cancel').resolved).toEqual([id])
    await service.relayDispatchResult(a)
    await service.reconcile()
    await service.idle()
    expect(peerCalls(deps)).toHaveLength(1)
    service.setMaestroQueuePaused(source, false)
    await service.idle()
    expect(peerCalls(deps).map((p) => p.fromConversationId)).toEqual([child, other])
  })

  it('does not cross a manual report boundary or silently dismiss merged task warnings', async () => {
    const { service, deps } = harness({ onResult: onSwarmWorkerResult })
    const a = register(child, 'a')
    const b = register(other, 'b')
    service.setMaestroQueuePaused(source, true)
    await service.relayDispatchResult({ ...a, outcome: { ...a.outcome, summaryText: 'Check this warning' } })
    const caller = linked(child, source, 1)
    await service.report(caller, { message: 'Manual report' })
    await service.relayDispatchResult({
      ...b,
      outcome: { status: 'error', assistantMessageId: 'b', error: 'Test failed' },
    })
    await reconcileSwarmMerges(source, { branchTip: async (branch) => branch + '-tip', isAncestor: async () => true })
    expect(listMaestroQueue(source, 'queue').mergedPending).toBe(3)
    service.setMaestroQueuePaused(source, false)
    await service.idle()
    expect(peerCalls(deps).map((i) => i.kind)).toEqual(['result', 'report', 'result'])
    expect(peerCalls(deps)[0]?.body).toContain('Check this warning')
    expect(peerCalls(deps)[2]?.resultStatus).toBe('error')
  })

  it('recovers unfinished attempts without replaying a durably admitted batch', async () => {
    const { service } = harness()
    service.setMaestroQueuePaused(source, true)
    await service.relayDispatchResult(register(child, 'a'))
    await service.relayDispatchResult(register(other, 'b'))
    await service.idle()
    const records = listPeerMessagesInPhases(['queued'])
    const nextIds = records.map((item) => item.messageId)
    setMaestroQueuePaused(source, false)
    beginMaestroAttempt(nextIds, 'before')
    restartDb()
    setMaestroQueuePaused(source, true)
    const restarted = harness()
    await restarted.service.reconcile()
    await restarted.service.idle()
    expect(listMaestroQueue(source, 'queue').items.map((item) => item.inFlight)).toEqual([false, false])
    setMaestroQueuePaused(source, false)
    beginMaestroAttempt(nextIds, 'after')
    const batch = records.map((item, i) => ({
      messageId: nextIds[i]!,
      fromConversationId: item.fromConversationId,
      fromConversationName: 'Worker ' + i,
      taskKey: 'task' + i,
    }))
    transaction(() => {
      upsertChatMessage({
        id: 'admitted',
        role: 'user',
        source: 'conversation-message',
        conversationId: source,
        parts: [],
        peer: { ...batch[0]!, kind: 'result', batch },
        createdAt: 123,
      })
      admitMaestroReturns(nextIds, 'admitted')
    })
    restartDb()
    const after = harness()
    await after.service.reconcile()
    after.service.setMaestroQueuePaused(source, false)
    await after.service.idle()
    expect(peerCalls(after.deps)).toHaveLength(0)
    expect(getChatMessage(source, 'admitted')?.peer?.batch).toEqual(batch)
    expect(listMaestroQueue(source, 'history').items.filter((item) => item.turnId === 'admitted')).toHaveLength(2)
  })

  it('rejects cancellation once admission starts', async () => {
    let release!: () => void
    const slot = new Promise<void>((resolve) => {
      release = resolve
    })
    const { service, deps } = harness({
      startPeerTurn: vi.fn(async () => {
        await slot
        return { ok: true as const }
      }),
    })
    const pending = service.relayDispatchResult(register(child, 'a'))
    await vi.waitFor(() => expect(peerCalls(deps)).toHaveLength(1))
    const id = peerCalls(deps)[0]!.messageId
    release()
    expect(service.resolveMaestroReturns(source, [id], 'cancel').unavailable).toEqual([id])
    await pending
    await service.idle()
    expect(getPeerMessage(id)?.phase).toBe('delivered')
  })

  it('does not route an ambiguous report to the first or last worker', async () => {
    const { service, deps } = harness()
    const caller = linked(source, child, 2, { peerConversationIds: [child, other] })
    expect(await service.report(caller, { message: 'feedback' })).toMatchObject({
      ok: false,
      code: 'no-source',
      error: expect.stringContaining('send_to_conversation'),
    })
    expect(peerCalls(deps)).toEqual([])
  })
})
