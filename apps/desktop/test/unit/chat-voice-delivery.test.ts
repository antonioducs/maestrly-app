import { randomUUID } from 'node:crypto'
import type { WebContents } from 'electron'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { ActiveSteering, SteeringCallbacks } from '../../src/main/chat/active-steering'

const h = vi.hoisted(() => ({
  wc: { isDestroyed: () => false, send: vi.fn() },
  run: vi.fn<(options: SteeringCallbacks & { signal: AbortSignal }) => Promise<{ planSubmitted: boolean }>>(),
  models: vi.fn(async () => [{ id: 'synthetic', efforts: { high: 'synthetic-high' }, defaultEffort: 'high' }]),
  hook: false,
  attach: vi.fn(async (_id: string) => {}),
}))

vi.mock('../../src/main/turn-snapshots/lifecycle', async (original) => ({
  ...(await original<typeof import('../../src/main/turn-snapshots/lifecycle')>()),
  beginTurnSnapshot: () => ({ attach: h.attach, end: vi.fn(), abandon: vi.fn() }),
}))
vi.mock('../../src/main/window-ipc', async (original) => ({
  ...(await original<typeof import('../../src/main/window-ipc')>()),
  getMainWebContents: () => h.wc,
  broadcast: vi.fn(),
}))
vi.mock('../../src/main/chat/antigravity-subscription/manager', async (original) => ({
  ...(await original<typeof import('../../src/main/chat/antigravity-subscription/manager')>()),
  getAntigravitySubscriptionManager: () => ({
    getStatus: () => ({ authenticated: true, state: 'signed-in' }),
    getAccountIdentity: () => ({ fingerprint: 'synthetic', epoch: 1 }),
    assertAccountIdentity: vi.fn(),
    listModels: h.models,
    onAuthChanged: vi.fn(),
  }),
  listAntigravitySubscriptionManagers: () => [],
}))
vi.mock('../../src/main/runtime-assets/app-service', async (original) => ({
  ...(await original<typeof import('../../src/main/runtime-assets/app-service')>()),
  ensureRuntimeAsset: vi.fn(async () => ({ state: 'ready', path: '/synthetic' })),
}))
vi.mock('../../src/main/chat/antigravity-subscription/runner', () => ({ runAntigravitySubscriptionChat: h.run }))
vi.mock('../../src/main/chat/plugin-hooks', async (original) => ({
  ...(await original<typeof import('../../src/main/chat/plugin-hooks')>()),
  hasHookEvent: () => h.hook,
}))

import {
  acquireChatConversationSlot,
  chatRuntimeState,
  deliverVoiceInstruction,
  deliverRemoteVoiceInstruction,
  getChatQuestionBroker,
  getChatPermissionBroker,
  isChatConversationRunning,
  observeVoiceQueue,
  registerChatIpc,
  startConversationPeerTurn,
  stopChatAndWait,
  subscribeChatStream,
  trySteerAssistantMessage,
  unsubscribeChatStream,
} from '../../src/main/chat/service'
import { registerRemoteUiTarget } from '../../src/main/remote-ui-targets'
import { VirtualSender } from '../../src/main/remote-host/server/virtual-sender'
import { currentHumanTurnOrigin } from '../../src/main/chat/conversation-dispatch-authorization'
import { setAssistantRoleResolver } from '../../src/main/chat/harness/assistant-role'
import { getChatMessage, listChatMessages, upsertChatMessage } from '../../src/main/chat/chat-store'
import { tryAcquireLongCwdLease } from '../../src/main/cwd-activity-coordinator'
import { stagePlan, clearPlan } from '../../src/main/plan-broker'
import { getConversation, getDb, patchConvUiPrefs, setConversationArchived } from '../../src/main/store'
import { closeDb, freshDb } from '../helpers/db'
import { makeConversation, makeWorkspace } from '../helpers/factories'

const handlers = new Map<string, (...args: any[]) => any>()
const wc = h.wc as unknown as WebContents
const steer = vi.fn<ActiveSteering['steer']>()
const observe = vi.fn()
let unsubscribe: () => void
let conversationId: string
let finish: () => void

function instruction(text = 'Include the tests.') {
  return { conversationId, id: randomUUID(), text }
}

function relay() {
  return {
    conversationId,
    messageId: randomUUID(),
    text: 'Please report progress.',
    fromConversationId: 'assistant',
    fromConversationName: 'My assistant',
  }
}

async function running() {
  const input = instruction('Start here.')
  expect(await deliverVoiceInstruction(wc, input)).toEqual({ status: 'started', messageId: input.id })
  await vi.waitFor(() => expect(h.run).toHaveBeenCalledTimes(1))
  return input
}

beforeEach(() => {
  freshDb()
  vi.clearAllMocks()
  h.hook = false
  conversationId = makeConversation(makeWorkspace().id).id
  patchConvUiPrefs(conversationId, { chat: { providerId: 'builtin_antigravity_subscription', modelId: 'synthetic' } })
  registerChatIpc({
    mhandle: (channel, fn) => void handlers.set(channel, fn),
    mon: (channel, fn) => void handlers.set(channel, fn),
    emitStatus: vi.fn(),
  })
  setAssistantRoleResolver((id) => id === 'assistant')
  subscribeChatStream(wc, conversationId)
  unsubscribe = observeVoiceQueue(observe)
  steer.mockResolvedValue('accepted')
  h.run.mockImplementation(async ({ signal, onSteering }) => {
    onSteering?.({ steer })
    await new Promise<void>((resolve) => {
      finish = resolve
      if (signal.aborted) resolve()
      else signal.addEventListener('abort', finish, { once: true })
    })
    onSteering?.(null)
    return { planSubmitted: false }
  })
})

afterEach(async () => {
  unsubscribe()
  unsubscribeChatStream(wc, conversationId)
  setAssistantRoleResolver(null)
  await stopChatAndWait(conversationId)
  closeDb()
})

it('returns the durable human id during admission, coalesces calls and refuses global collisions', async () => {
  const input = instruction()
  const receipt = { status: 'started', messageId: input.id }
  expect(await Promise.all([deliverVoiceInstruction(wc, input), deliverVoiceInstruction(wc, input)])).toEqual([
    receipt,
    receipt,
  ])
  expect(getChatMessage(conversationId, input.id)).toMatchObject({ role: 'user', parts: [{ text: input.text }] })
  await vi.waitFor(() => expect(currentHumanTurnOrigin(conversationId)?.messageId).toBe(input.id))
  expect(await deliverVoiceInstruction(wc, input)).toEqual(receipt)
  expect(await deliverVoiceInstruction(wc, { ...input, text: 'Changed.' })).toMatchObject({ status: 'failed' })
  const other = makeConversation(makeWorkspace().id).id
  const collision = instruction()
  upsertChatMessage({ id: collision.id, conversationId: other, role: 'assistant', parts: [], createdAt: 1 })
  expect(await deliverVoiceInstruction(wc, collision)).toEqual({ status: 'failed', error: 'duplicate-id' })
  expect(getChatMessage(other, collision.id)?.parts).toEqual([])
  expect(h.run).toHaveBeenCalledTimes(1)
  expect(steer).not.toHaveBeenCalled()
})

it('rejects malformed input, missing, archived and bot-locked targets before provider work', async () => {
  for (const patch of [{ text: ' ' }, { text: 'x'.repeat(200001) }, { id: '../bad' }, { conversationId: 'missing' }])
    expect(await deliverVoiceInstruction(wc, { ...instruction(), ...patch })).toMatchObject({ status: 'failed' })
  setConversationArchived(conversationId, true)
  expect(await deliverVoiceInstruction(wc, instruction())).toMatchObject({ status: 'failed' })
  setConversationArchived(conversationId, false)
  getDb()
    .prepare("UPDATE conversations SET bot_origin=?, bot_management_state='active' WHERE id=?")
    .run(JSON.stringify({ kind: 'bot', connectionId: 'synthetic', botName: 'Test' }), conversationId)
  expect(await deliverVoiceInstruction(wc, instruction())).toEqual({ status: 'failed', error: 'bot-locked' })
  expect(h.run).not.toHaveBeenCalled()
  expect(observe).not.toHaveBeenCalled()
})

it('uses the same live port for Maestro voice and typed text and marks unconsumed instructions visibly', async () => {
  getDb().prepare("UPDATE conversations SET experience='maestro' WHERE id=?").run(conversationId)
  await running()
  const grant = currentHumanTurnOrigin(conversationId)
  expect(grant).not.toBeNull()
  const peer = relay()
  expect(await trySteerAssistantMessage(peer)).toBe('target-unavailable')
  expect(currentHumanTurnOrigin(conversationId)).toBe(grant)
  expect(getChatMessage(conversationId, peer.messageId)).toBeNull()
  expect(steer).not.toHaveBeenCalled()
  const input = instruction()
  expect(await deliverVoiceInstruction(wc, input)).toEqual({ status: 'steered', messageId: input.id })
  expect(await deliverVoiceInstruction(wc, input)).toEqual({ status: 'steered', messageId: input.id })
  const typed = instruction('Check lint.')
  expect(await handlers.get('chat:steer')!({}, conversationId, typed.text, typed.id)).toEqual({
    ok: true,
    accepted: true,
  })
  expect(steer).toHaveBeenCalledTimes(2)
  h.run.mock.calls[0][0].onSteeringFailed?.(input.id)
  expect(getChatMessage(conversationId, input.id)?.steering?.status).toBe('failed')
  expect(h.wc.send).toHaveBeenCalledWith(
    `chat:delta:${conversationId}`,
    expect.objectContaining({
      kind: 'steering-accepted',
      message: expect.objectContaining({ id: input.id, steering: { status: 'failed' } }),
    })
  )
  expect(getChatMessage(conversationId, typed.id)?.steering?.status).toBe('queued')
  expect(currentHumanTurnOrigin(conversationId)).toBe(grant)
  h.run.mock.calls[0][0].onSteeringFailed?.(input.id)
  h.run.mock.calls[0][0].onSteeringFailed?.(typed.id)
  expect(observe.mock.calls).toEqual([[input.id, 'unconsumed', input]])
})

it('refuses unsafe live input and cancels exactly the removed or stopped voice items', async () => {
  await running()
  const first = instruction()
  const second = instruction()
  const pending = getChatQuestionBroker().ask({ conversationId, toolCallId: 'ask', messageId: 'answer', questions: [] })
  expect(await trySteerAssistantMessage(relay())).toBe('target-unavailable')
  expect(await deliverVoiceInstruction(wc, first)).toMatchObject({ status: 'queued' })
  getChatQuestionBroker().reply('ask', [])
  await pending
  expect(await deliverVoiceInstruction(wc, first)).toMatchObject({ status: 'queued' })
  expect(await deliverVoiceInstruction(wc, second)).toMatchObject({ status: 'queued' })
  expect(handlers.get('chat:queue:remove')!({}, conversationId, first.id)).toMatchObject({ ok: true })
  handlers.get('chat:stop')!({}, conversationId)
  expect(observe.mock.calls).toEqual([
    [first.id, 'cancelled'],
    [second.id, 'cancelled'],
  ])
  expect(steer).not.toHaveBeenCalled()
})

it('keeps FIFO across a rejected steer, then admits with the queued id even when a listener throws', async () => {
  await running()
  const first = instruction('First')
  const second = instruction('Second')
  let reject!: () => void
  steer.mockImplementationOnce(
    () =>
      new Promise((done) => {
        reject = () => done('target-unavailable')
      })
  )
  const sending = deliverVoiceInstruction(wc, first)
  expect(await deliverVoiceInstruction(wc, second)).toMatchObject({ status: 'queued' })
  reject()
  expect(await sending).toMatchObject({ status: 'queued' })
  expect(chatRuntimeState(conversationId).queuedMessages?.map((m) => m.id)).toEqual([first.id, second.id])
  const remove = observeVoiceQueue(() => {
    throw new Error('synthetic')
  })
  try {
    finish()
    await vi.waitFor(() => expect(h.run).toHaveBeenCalledTimes(2))
    expect(getChatMessage(conversationId, first.id)?.parts[0]).toMatchObject({ text: 'First' })
    expect(currentHumanTurnOrigin(conversationId)?.messageId).toBe(first.id)
    finish()
    await vi.waitFor(() => expect(h.run).toHaveBeenCalledTimes(3))
    expect(observe.mock.calls).toEqual([
      [first.id, 'started'],
      [second.id, 'started'],
    ])
    expect(
      listChatMessages(conversationId)
        .slice(-2)
        .map((m) => m.id)
    ).toEqual([first.id, second.id])
  } finally {
    remove()
  }
})

it('wakes after a reservation and rechecks archive state before admitting a queued instruction', async () => {
  const slot = await acquireChatConversationSlot(conversationId, new AbortController().signal)
  const input = instruction()
  expect(await deliverVoiceInstruction(wc, input)).toMatchObject({ status: 'queued' })
  setConversationArchived(conversationId, true)
  slot.release()
  await vi.waitFor(() => expect(observe).toHaveBeenCalledWith(input.id, 'failed'))
  expect(getChatMessage(conversationId, input.id)).toBeNull()
  expect(h.run).not.toHaveBeenCalled()
})

it('does not requeue a stopped steer that rejects after stop', async () => {
  await running()
  let reject!: () => void
  steer.mockImplementationOnce(
    () =>
      new Promise((done) => {
        reject = () => done('target-unavailable')
      })
  )
  const sending = deliverVoiceInstruction(wc, instruction())
  handlers.get('chat:stop')!({}, conversationId)
  reject()
  expect(await sending).toEqual({ status: 'failed', error: 'cancelled' })
  expect(chatRuntimeState(conversationId).queuedMessages).toEqual([])
})

it('never retries an ambiguous transport outcome, even through the composer fallback', async () => {
  await running()
  const input = instruction()
  steer.mockRejectedValueOnce(new Error('timed out'))
  expect(await deliverVoiceInstruction(wc, input)).toMatchObject({ status: 'uncertain' })
  expect(await deliverVoiceInstruction(wc, input)).toMatchObject({ status: 'uncertain' })
  const typed = instruction()
  steer.mockResolvedValueOnce('uncertain')
  expect(await handlers.get('chat:steer')!({}, conversationId, typed.text, typed.id)).toMatchObject({
    error: 'uncertain',
  })
  expect(await handlers.get('chat:queue:enqueue')!({}, { ...typed, sendIfIdle: true })).toMatchObject({ ok: false })
  expect(steer).toHaveBeenCalledTimes(2)
  expect(chatRuntimeState(conversationId).queuedMessages).toEqual([])
  expect(getChatMessage(conversationId, input.id)).toBeNull()
})

it('preserves peer attribution and takes away human grants before the relay reaches the model', async () => {
  await running()
  const peer = relay()
  expect(await trySteerAssistantMessage({ ...peer, fromConversationId: 'other' })).toBe('target-unavailable')
  steer.mockImplementationOnce(async () => {
    expect(currentHumanTurnOrigin(conversationId)).toBeNull()
    return 'accepted'
  })
  expect(await trySteerAssistantMessage(peer)).toBe('accepted')
  expect(steer).toHaveBeenCalledWith(expect.stringContaining(peer.fromConversationName), peer.messageId)
  expect(getChatMessage(conversationId, peer.messageId)).toMatchObject({
    source: 'conversation-message',
    peer: { messageId: peer.messageId, fromConversationId: 'assistant', kind: 'message' },
    parts: [{ hidden: true }, { text: peer.text }],
  })
  expect(currentHumanTurnOrigin(conversationId)).toBeNull()
  h.run.mock.calls[0][0].onSteeringFailed?.(peer.messageId)
  expect(getChatMessage(conversationId, peer.messageId)?.steering?.status).toBe('failed')
  expect(observe).not.toHaveBeenCalled()
})

it('does not steer a linked result or a turn with a prompt hook', async () => {
  const peer = relay()
  expect(
    await startConversationPeerTurn({ ...peer, body: peer.text, kind: 'result', hop: 1, reportBack: false })
  ).toEqual({ ok: true })
  await vi.waitFor(() => expect(h.run).toHaveBeenCalledTimes(1))
  expect(await trySteerAssistantMessage(relay())).toBe('target-unavailable')
  finish()
  await vi.waitFor(() => expect(isChatConversationRunning(conversationId)).toBe(false))
  await deliverVoiceInstruction(wc, instruction())
  await vi.waitFor(() => expect(h.run).toHaveBeenCalledTimes(2))
  h.hook = true
  expect(await deliverVoiceInstruction(wc, instruction())).toMatchObject({ status: 'queued' })
  expect(steer).not.toHaveBeenCalled()
})

it('acknowledges the write even while snapshot attachment is still waiting', async () => {
  let unblock!: () => void
  h.attach.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        unblock = resolve
      })
  )
  const input = instruction()
  const received = vi.fn()
  void deliverVoiceInstruction(wc, input).then(received)
  try {
    await vi.waitFor(() => expect(received).toHaveBeenCalledWith({ status: 'started', messageId: input.id }))
    expect(h.attach).toHaveBeenCalledWith(input.id)
    expect(getChatMessage(conversationId, input.id)?.role).toBe('user')
    expect(h.run).not.toHaveBeenCalled()
  } finally {
    unblock()
  }
  await vi.waitFor(() => expect(h.run).toHaveBeenCalled())
})

it('rejects a locked workspace and checks the target again after asynchronous preflight', async () => {
  const lease = tryAcquireLongCwdLease(getConversation(conversationId)!.cwd, 'migration')!
  try {
    expect(await deliverVoiceInstruction(wc, instruction())).toEqual({ status: 'failed', error: 'cwd-locked' })
  } finally {
    lease.release()
  }
  h.models.mockImplementationOnce(async () => {
    setConversationArchived(conversationId, true)
    return [{ id: 'synthetic', efforts: { high: 'synthetic-high' }, defaultEffort: 'high' }]
  })
  const input = instruction()
  expect(await deliverVoiceInstruction(wc, input)).toMatchObject({ status: 'failed' })
  expect(getChatMessage(conversationId, input.id)).toBeNull()
  expect(h.run).not.toHaveBeenCalled()
})

it('never injects a relay into pending permissions, plans or a run with outdated permissions', async () => {
  patchConvUiPrefs(conversationId, { chat: { ...getConversation(conversationId)!.uiPrefs?.chat, permMode: 'ask' } })
  await running()
  const broker = getChatPermissionBroker()
  const approval = broker.assert({ conversationId, projectId: null, action: 'bash', resources: ['echo test'] })
  const [request] = broker.pendingFor(conversationId)
  expect(request).toBeDefined()
  expect(await trySteerAssistantMessage(relay())).toBe('target-unavailable')
  broker.reply({ requestId: request.id, reply: 'once' })
  await approval
  stagePlan({ agentId: conversationId, cwd: '/synthetic', plan: 'Review the tests' })
  try {
    expect(await trySteerAssistantMessage(relay())).toBe('target-unavailable')
  } finally {
    clearPlan(conversationId)
  }
  patchConvUiPrefs(conversationId, { chat: { permMode: 'full' } })
  expect(await trySteerAssistantMessage(relay())).toBe('target-unavailable')
  expect(steer).not.toHaveBeenCalled()
})

it('persists consumed steering anchors (including in-flight consumption), ignores late failures, and trims post-steer parts on resend', async () => {
  await running()
  const assistantId = 'assistant-turn-1'
  upsertChatMessage({
    id: assistantId,
    conversationId,
    role: 'assistant',
    parts: [
      { type: 'text', id: 'part-before', text: 'Before steer' },
      { type: 'text', id: 'part-after', text: 'After steer' },
    ],
    createdAt: Date.now(),
  })

  // Case 1: consumed after steer() already persisted the queued row.
  const first = instruction('Read after part-before')
  expect(await handlers.get('chat:steer')!({}, conversationId, first.text, first.id)).toEqual({
    ok: true,
    accepted: true,
  })
  expect(getChatMessage(conversationId, first.id)?.steering).toEqual({ status: 'queued' })
  h.run.mock.calls[0][0].onSteeringConsumed?.(first.id, {
    assistantMessageId: assistantId,
    afterPartId: 'part-before',
  })
  expect(getChatMessage(conversationId, first.id)?.steering).toEqual({
    status: 'consumed',
    assistantMessageId: assistantId,
    afterPartId: 'part-before',
  })
  expect(h.wc.send).toHaveBeenCalledWith(
    `chat:delta:${conversationId}`,
    expect.objectContaining({
      kind: 'steering-accepted',
      message: expect.objectContaining({
        id: first.id,
        steering: { status: 'consumed', assistantMessageId: assistantId, afterPartId: 'part-before' },
      }),
    })
  )

  // Case 2: runtime consumes the instruction synchronously inside steer() before steer() resolves.
  const second = instruction('Consumed in flight')
  steer.mockImplementationOnce(async (_text, id) => {
    h.run.mock.calls[0][0].onSteeringConsumed?.(id, {
      assistantMessageId: assistantId,
      afterPartId: null,
    })
    return 'accepted'
  })
  expect(await handlers.get('chat:steer')!({}, conversationId, second.text, second.id)).toEqual({
    ok: true,
    accepted: true,
  })
  expect(getChatMessage(conversationId, second.id)?.steering).toEqual({
    status: 'consumed',
    assistantMessageId: assistantId,
    afterPartId: null,
  })

  // Consumed instructions must never flip back to failed on late failure or abort.
  h.run.mock.calls[0][0].onSteeringFailed?.(first.id)
  handlers.get('chat:stop')!({}, conversationId)
  await vi.waitFor(() => expect(isChatConversationRunning(conversationId)).toBe(false))
  expect(getChatMessage(conversationId, first.id)?.steering?.status).toBe('consumed')
  expect(getChatMessage(conversationId, second.id)?.steering?.status).toBe('consumed')

  // Editing the consumed steering message trims post-steer parts from the assistant message.
  expect(
    await handlers.get('chat:resend')!(
      { sender: wc },
      { conversationId, fromMessageId: first.id, text: 'Edited steer prompt' }
    )
  ).toMatchObject({ ok: true })
  expect(getChatMessage(conversationId, assistantId)?.parts.map((part) => part.id)).toEqual(['part-before'])
  expect(getChatMessage(conversationId, first.id)).toBeNull()
})

it('cancels voice queue entries on clear and ignores a renderer-supplied voice marker', async () => {
  const slot = await acquireChatConversationSlot(conversationId, new AbortController().signal)
  const input = instruction()
  const typed = instruction()
  await handlers.get('chat:queue:enqueue')!({}, { ...typed, voice: true })
  expect(await deliverVoiceInstruction(wc, input)).toMatchObject({ status: 'queued' })
  slot.release()
  await handlers.get('chat:clear')!({}, conversationId)
  expect(observe.mock.calls).toEqual([[input.id, 'cancelled']])
  expect(chatRuntimeState(conversationId).queuedMessages).toEqual([])
})

it('waits for manual compaction to release its reservation even when the history is too short', async () => {
  const compacting = handlers.get('chat:compact')!({}, conversationId)
  const input = instruction()
  expect(await deliverVoiceInstruction(wc, input)).toEqual({ status: 'queued', messageId: input.id })
  expect(await compacting).toMatchObject({ error: 'too-short' })
  await vi.waitFor(() => expect(observe).toHaveBeenCalledWith(input.id, 'started'))
  expect(getChatMessage(conversationId, input.id)?.role).toBe('user')
})

it('refuses new instructions while stop is unwinding and no queue drain is scheduled', async () => {
  await running()
  handlers.get('chat:stop')!({}, conversationId)
  expect(await deliverVoiceInstruction(wc, instruction())).toEqual({ status: 'failed', error: 'cancelled' })
  expect(chatRuntimeState(conversationId).queuedMessages).toEqual([])
})

it('does not deliver a shifted voice item when stop interrupts provider preflight', async () => {
  await running()
  h.run.mock.calls[0][0].onSteering?.(null)
  const input = instruction()
  expect(await deliverVoiceInstruction(wc, input)).toMatchObject({ status: 'queued' })
  let unblock: (() => void) | undefined
  h.models.mockImplementationOnce(async () => {
    await new Promise<void>((resolve) => {
      unblock = resolve
    })
    return [{ id: 'synthetic', efforts: { high: 'synthetic-high' }, defaultEffort: 'high' }]
  })
  finish()
  await vi.waitFor(() => expect(unblock).toBeDefined())
  handlers.get('chat:stop')!({}, conversationId)
  unblock!()
  await vi.waitFor(() => expect(observe.mock.calls).toEqual([[input.id, 'cancelled']]))
  expect(getChatMessage(conversationId, input.id)).toBeNull()
  expect(chatRuntimeState(conversationId).queuedMessages).toEqual([])
})

it('fences a late acceptance after the host timeout and never retries a peer relay', async () => {
  await running()
  let accept!: () => void
  steer.mockImplementationOnce(
    () =>
      new Promise((done) => {
        accept = () => done('accepted')
      })
  )
  const peer = relay()
  vi.useFakeTimers()
  try {
    const sending = trySteerAssistantMessage(peer)
    await vi.advanceTimersByTimeAsync(30_001)
    expect(await sending).toBe('uncertain')
    accept()
    expect(await trySteerAssistantMessage(peer)).toBe('uncertain')
    expect(steer).toHaveBeenCalledTimes(1)
    expect(currentHumanTurnOrigin(conversationId)).toBeNull()
    expect(getChatMessage(conversationId, peer.messageId)).toBeNull()
  } finally {
    vi.useRealTimers()
  }
})

it('restores the original grant only after a definite refusal and honors early failure callbacks', async () => {
  await running()
  const origin = currentHumanTurnOrigin(conversationId)
  steer.mockResolvedValueOnce('target-unavailable')
  expect(await trySteerAssistantMessage(relay())).toBe('target-unavailable')
  expect(currentHumanTurnOrigin(conversationId)).toBe(origin)
  const input = instruction()
  steer.mockImplementationOnce(async (_text, id) => {
    h.run.mock.calls[0][0].onSteeringFailed?.(id)
    return 'accepted'
  })
  expect(await deliverVoiceInstruction(wc, input)).toMatchObject({ status: 'uncertain' })
  expect(getChatMessage(conversationId, input.id)?.steering).toEqual({ status: 'failed', unconfirmed: true })
  expect(await deliverVoiceInstruction(wc, input)).toMatchObject({ status: 'uncertain' })
  expect(chatRuntimeState(conversationId).queuedMessages).toEqual([])
  expect(observe).not.toHaveBeenCalled()
})

it('returns uncertain without a second send when a relay fails before the transport acknowledges it', async () => {
  await running()
  const peer = relay()
  steer.mockImplementationOnce(async (_text, id) => {
    h.run.mock.calls[0][0].onSteeringFailed?.(id)
    return 'accepted'
  })
  expect(await trySteerAssistantMessage(peer)).toBe('uncertain')
  expect(await trySteerAssistantMessage(peer)).toBe('uncertain')
  expect(getChatMessage(conversationId, peer.messageId)?.steering?.status).toBe('failed')
  expect(steer).toHaveBeenCalledTimes(1)
  expect(observe).not.toHaveBeenCalled()
})

it('keeps typed id replays idempotent without adopting them as voice drafts', async () => {
  await running()
  const input = instruction()
  const typed = handlers.get('chat:steer')!
  for (let n = 0; n < 2; n++) {
    expect(await typed({}, conversationId, input.text, input.id)).toEqual({ ok: true, accepted: true })
  }
  expect(await deliverVoiceInstruction(wc, input)).toEqual({ status: 'failed', error: 'duplicate-id' })
  h.run.mock.calls[0][0].onSteeringFailed?.(input.id)
  expect(steer).toHaveBeenCalledTimes(1)
  expect(observe).not.toHaveBeenCalled()
})

it('recovers only the accepted speech with its original destination and text after a late failure', async () => {
  await running()
  const input = instruction()
  const original = { ...input }
  const receipt = await deliverVoiceInstruction(wc, input)
  expect(receipt.status).toBe('steered')
  expect(await handlers.get('chat:steer')!({}, conversationId, input.text, input.id)).toEqual({
    ok: false,
    error: 'duplicate-id',
  })
  input.text = 'Changed after the transfer'
  input.conversationId = randomUUID()
  h.run.mock.calls[0][0].onSteeringFailed?.(input.id)
  h.run.mock.calls[0][0].onSteeringFailed?.(input.id)
  expect(observe.mock.calls).toEqual([[original.id, 'unconsumed', original]])
  expect(chatRuntimeState(conversationId).queuedMessages).toEqual([])
  expect(steer).toHaveBeenCalledTimes(1)
})

it('does not recover an accepted voice instruction on stop or after the turn is gone', async () => {
  await running()
  const input = instruction()
  expect(await deliverVoiceInstruction(wc, input)).toMatchObject({ status: 'steered' })
  const fail = h.run.mock.calls[0][0].onSteeringFailed!
  handlers.get('chat:stop')!({}, conversationId)
  fail(input.id)
  await vi.waitFor(() => expect(isChatConversationRunning(conversationId)).toBe(false))
  fail(input.id)
  expect(observe).not.toHaveBeenCalled()
  expect(getChatMessage(conversationId, input.id)?.steering?.status).toBe('failed')
})

it('only accepts remote voice from a main bridge origin and queues behind a steerable turn', async () => {
  await running()
  const sender = new VirtualSender(vi.fn())
  const remote = sender as unknown as WebContents
  const input = instruction()
  const panel = registerRemoteUiTarget(sender, { role: 'panel', convId: conversationId, panel: 'notes' })
  expect(await deliverRemoteVoiceInstruction(remote, input)).toMatchObject({ status: 'failed' })
  panel()
  const detach = registerRemoteUiTarget(sender, { role: 'main' })
  try {
    expect(await deliverVoiceInstruction(remote, input)).toMatchObject({ status: 'failed' })
    expect(await deliverRemoteVoiceInstruction(remote, input)).toEqual({ status: 'queued', messageId: input.id })
    expect(steer).not.toHaveBeenCalled()
    expect(h.run).toHaveBeenCalledOnce()
    expect(chatRuntimeState(conversationId).queuedMessages).toMatchObject([{ id: input.id }])
  } finally {
    detach()
    sender.destroy()
  }
})
