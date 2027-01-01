import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { VoiceCall, type VoiceCallDeps } from '../../src/main/assistant/realtime/voice-call'
import { VoicePending } from '../../src/main/assistant/voice-pending'
import { summarizeOverview } from '../../src/shared/assistant-overview'
import { VoiceDrafts } from '../../src/main/assistant/realtime/voice-drafts'
import {
  clearMaestroOrchestratorTurn,
  recordMaestroOrchestratorTurn,
} from '../../src/main/chat/maestro-orchestrator-turn'
import { emitChatHost } from '../../src/main/chat/host-events'
import { upsertChatMessage } from '../../src/main/chat/chat-store'
import type { VoiceInstruction, VoiceReceipt, VoiceTarget } from '../../src/shared/voice-chat'
import { closeDb, freshDb, restartDb } from '../helpers/db'
import { makeConversation, makeStandaloneConversation, makeWorkspace } from '../helpers/factories'

vi.mock('../../src/main/assistant/realtime/session', () => ({
  voiceRouteConfig: (target: VoiceTarget | null) => ({ instructions: target?.name ?? 'global', tools: [] }),
}))

beforeEach(freshDb)
afterEach(closeDb)

function setup(pendingDialog?: VoiceCallDeps['pendingDialog']) {
  const assistant = makeStandaloneConversation()
  const project = makeConversation(makeWorkspace().id, { experience: 'maestro' })
  const target = { conversationId: project.id, name: project.name, workspaceName: 'Checkout', maestro: true }
  const drafts = new VoiceDrafts(vi.fn())
  const deliver = vi.fn(
    async ({ id }: VoiceInstruction): Promise<VoiceReceipt> => ({ status: 'started', messageId: id })
  )
  const notice = vi.fn()
  const tasks = vi.fn<VoiceCallDeps['tasks']>(() => [])
  const resolve = vi.fn<VoiceCallDeps['resolve']>(async () => ({ target }))
  const deps: VoiceCallDeps = {
    assistantId: assistant.id,
    assistantName: assistant.name,
    locale: 'en',
    drafts,
    deliver,
    notice,
    resolve,
    pendingDialog,
    overview: vi.fn(async () => summarizeOverview({ conversations: [], bots: [], hosts: [], workspaces: [], now: 1 })),
    excerpt: (value, limit) => value.slice(0, limit),
    status: vi.fn(async () => '{"running":true}'),
    tasks,
  }
  const call = new VoiceCall(deps, null)
  const speak = (id: string, text: string, name = 'ask_assistant') => {
    const { routeId } = call.current
    call.remember({ routeId, id, text })
    return {
      routeId,
      name,
      transcriptIds: [id],
      heard: ['Unrelated summary'],
      requestId: 'request-' + id,
      arguments: '{}',
    }
  }
  const destination = { conversationId: project.id, targetName: project.name }
  return {
    assistant,
    project,
    target,
    call,
    speak,
    drafts,
    deliver,
    notice,
    resolve,
    destination,
    tasks,
    overview: deps.overview,
  }
}

async function transferRoute(call: VoiceCall, ...args: Parameters<VoiceCall['call']>) {
  const source = call.current
  const output = await call.call(...args)
  const { route } = JSON.parse(output)
  expect(call.current).toBe(source)
  expect(await call.commit(source.routeId, route.routeId)).toBe(true)
  return output
}

it('keeps the old observer and route when destination setup fails', async () => {
  const { call, speak, tasks, assistant, notice } = setup()
  const source = call.current
  const { route } = JSON.parse(
    await call.call(speak('switch', 'Switch to checkout', 'transfer_call'), { query: 'checkout' })
  )
  tasks.mockImplementationOnce(() => {
    throw new Error('Unavailable')
  })
  await expect(call.commit(source.routeId, route.routeId)).rejects.toThrow('Unavailable')
  expect(call.current).toBe(source)
  emitChatHost(assistant.id, 'chat:delta:' + assistant.id, { kind: 'error' })
  expect(notice).toHaveBeenCalledWith(expect.objectContaining({ routeId: source.routeId, kind: 'error' }))
  call.close()
})

it('scopes delivery and updates to the destination even when an old response arrives', async () => {
  const { call, speak, project, assistant, deliver, notice, drafts } = setup()
  const old = speak('first', 'Update the report')
  const transfer = await transferRoute(call, speak('switch', 'Switch to checkout', 'transfer_call'), {
    query: 'checkout',
  })
  expect(JSON.parse(transfer).route.target.conversationId).toBe(project.id)
  expect(JSON.parse(await call.call(old, {}))).toHaveProperty('error')
  expect(drafts.list()).toMatchObject([{ text: 'Update the report', status: 'failed', conversationId: assistant.id }])
  const update = speak('second', 'Run the tests')
  const responses = await Promise.all([call.call(update, {}), call.call(update, {})])
  expect(responses[0]).toBe(responses[1])
  expect(deliver).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ text: 'Run the tests', conversationId: project.id })
  )
  const answer = (id: string) => {
    emitChatHost(id, 'chat:delta:' + id, { kind: 'text-delta', messageId: id, delta: 'Tests completed' })
    emitChatHost(id, 'chat:delta:' + id, { kind: 'finish', messageId: id })
  }
  answer(assistant.id)
  expect(notice).not.toHaveBeenCalled()
  answer(project.id)
  expect(notice).toHaveBeenCalledWith({ kind: 'result', text: 'Tests completed', routeId: call.current.routeId })
  const back = await transferRoute(
    call,
    { ...update, name: 'return_to_assistant', requestId: 'back', transcriptIds: [] },
    {}
  )
  expect(JSON.parse(back).route.target).toBeNull()
  answer(project.id)
  expect(notice).toHaveBeenCalledTimes(1)
  call.close()
  answer(assistant.id)
  expect(notice).toHaveBeenCalledTimes(1)
})

it('handles a speculative overview miss once without forwarding the request or delegating explicit calls', async () => {
  const { call, speak, resolve, overview, deliver } = setup()
  resolve.mockResolvedValue({ error: 'No match', unmatched: true })
  const input = { ...speak('one', 'Call status in Testing', 'transfer_call'), fallback: 'maestrly_overview' as const }
  const args = { query: 'status in Testing' }
  const result = await call.call(input, args)
  expect(JSON.parse(result)).toMatchObject({ running: [], needsYou: [], bots: [] })
  expect(await call.call(input, args)).toBe(result)
  const explicit = speak('two', 'Transfer me to Testing', 'transfer_call')
  expect(JSON.parse(await call.call(explicit, { query: 'Testing' }))).toEqual({ error: 'No match' })
  expect(overview).toHaveBeenCalledOnce()
  expect(deliver).not.toHaveBeenCalled()
  call.close()
})

it('requires speech from the active route, and preserves the destination on ambiguity', async () => {
  const { call, speak, deliver, resolve } = setup()
  const route = call.current
  resolve.mockResolvedValueOnce({ error: 'ambiguous', options: ['A', 'B'] })
  expect(
    JSON.parse(await call.call(speak('switch', 'Connect to checkout', 'transfer_call'), { query: 'checkout' }))
  ).toHaveProperty('options')
  expect(call.current).toBe(route)
  const fabricated = { routeId: route.routeId, name: 'ask_assistant', heard: ['Fake instruction'], arguments: '{}' }
  expect(JSON.parse(await call.call(fabricated, {}))).toHaveProperty('error')
  expect(deliver).not.toHaveBeenCalled()
  call.close()
})

it('keeps an uncertain request after restart and allows one explicit edited retry', async () => {
  const { call, speak, deliver, destination } = setup()
  deliver.mockRejectedValueOnce(new Error('lost receipt'))
  const result = JSON.parse(await call.call(speak('one', 'Original request'), {}))
  expect(result.status).toBe('uncertain')
  call.close()
  restartDb()
  const drafts = new VoiceDrafts(vi.fn())
  const [saved] = drafts.list()
  expect(saved).toMatchObject({ text: 'Original request', status: 'uncertain' })
  const retry = () => drafts.submit([saved.id], destination, 'Updated request', deliver, true)
  const [first, second] = await Promise.all([retry(), retry()])
  expect(first.status).toBe('started')
  expect(second.status).toBe('failed')
  expect(deliver).toHaveBeenCalledTimes(2)
  expect(deliver).toHaveBeenLastCalledWith(
    expect.objectContaining({ conversationId: destination.conversationId, text: 'Updated request' })
  )
  expect(drafts.list()).toEqual([])
})

it('reconciles only the exact queued message and never replays a cancelled one', async () => {
  const { drafts, destination, call } = setup()
  const queued = async (text: string) => {
    const saved = drafts.hear(destination, text)
    const receipt = await drafts.submit([saved], destination, text, async ({ id }) => ({
      status: 'queued',
      messageId: id,
    }))
    if (!('messageId' in receipt)) throw new Error('missing message')
    return receipt.messageId
  }
  const sent = await queued('Accepted')
  const pending = await queued('Waiting')
  const cancelled = await queued('Cancelled')
  const failed = await queued('Rejected')
  drafts.settle(cancelled, 'cancelled')
  drafts.settle(failed, 'failed')
  drafts.discard(pending)
  expect(drafts.list()).toHaveLength(3)
  upsertChatMessage({
    id: sent,
    conversationId: destination.conversationId,
    role: 'user',
    parts: [{ type: 'text', id: 't', text: 'Accepted' }],
    createdAt: Date.now(),
  })
  call.close()
  restartDb()
  const recovered = new VoiceDrafts(vi.fn())
  expect(recovered.list()).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ id: pending, status: 'uncertain' }),
      expect.objectContaining({ id: failed, status: 'failed' }),
    ])
  )
  expect(recovered.list()).toHaveLength(2)
  recovered.discard(failed)
  expect(recovered.list()).toHaveLength(1)
})

it('will not send after a transfer during asynchronous target validation', async () => {
  const { call, speak, resolve, deliver, target } = setup()
  await transferRoute(call, speak('switch', 'Connect to checkout', 'transfer_call'), { query: 'checkout' })
  const gate = Promise.withResolvers<{ target: VoiceTarget }>()
  resolve.mockImplementationOnce(() => gate.promise)
  const work = call.call(speak('new', 'Change the order'), {})
  await transferRoute(call, speak('back', 'Go back', 'return_to_assistant'), {})
  gate.resolve({ target })
  expect(JSON.parse(await work)).toHaveProperty('error')
  expect(deliver).not.toHaveBeenCalled()
  call.close()
})

it('announces changed Maestro results once per batch and detaches on transfer', async () => {
  const { call, speak, project, notice, tasks } = setup()
  vi.useFakeTimers()
  try {
    await transferRoute(call, speak('switch', 'Connect to checkout', 'transfer_call'), { query: 'checkout' })
    const notify = () => emitChatHost(project.id, 'maestro:swarm-changed', {})
    tasks.mockReturnValue([{ key: 'a', phase: 'blocked', title: 'Checkout API' }])
    notify()
    notify()
    await vi.advanceTimersByTimeAsync(800)
    expect(notice).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ kind: 'progress', text: 'Checkout API — blocked' })
    )
    notify()
    await vi.advanceTimersByTimeAsync(800)
    tasks.mockReturnValue([{ key: 'a', phase: 'merged', title: 'Checkout API' }])
    notify()
    await transferRoute(call, speak('back', 'Back', 'return_to_assistant'), {})
    await vi.advanceTimersByTimeAsync(800)
    expect(notice).toHaveBeenCalledTimes(1)
  } finally {
    call.close()
    vi.useRealTimers()
  }
})

it('reads what a Maestro tells the person, and never its backstage', async () => {
  const { call, speak, project, notice } = setup()
  await transferRoute(call, speak('switch', 'Connect to checkout', 'transfer_call'), { query: 'checkout' })
  notice.mockClear()
  const emit = (event: object) => emitChatHost(project.id, 'chat:delta:' + project.id, event)
  const turn = (messageId: string, text: string, end: object, space?: 'backstage') => {
    emit({ kind: 'message-start', messageId, ...(space ? { space } : {}) })
    emit({ kind: 'text-delta', messageId, partId: 'p', delta: text })
    emit({ messageId, ...end })
  }
  turn('b1', 'Reviewing the diff.', { kind: 'finish' }, 'backstage')
  turn('b2', 'Merging.', { kind: 'error', message: 'down' }, 'backstage')
  expect(notice).not.toHaveBeenCalled()

  const note = { id: 'n', role: 'assistant', parts: [{ type: 'text', id: 't', text: 'Checkout is ready.' }] }
  emit({ kind: 'message-added', message: { ...note, executionScope: { kind: 'person-note', turnMessageId: 'b1' } } })
  emit({ kind: 'message-added', message: note })
  turn('m1', 'Sure, done.', { kind: 'finish' })
  expect(notice.mock.calls.map(([value]) => [value.kind, value.text])).toEqual([
    ['result', 'Checkout is ready.'],
    ['result', 'Sure, done.'],
  ])

  // A call that joins in the middle of a backstage turn missed the event that told its space.
  notice.mockClear()
  const token = {}
  recordMaestroOrchestratorTurn({
    token,
    conversationId: project.id,
    space: 'backstage',
    askedPerson: false,
    toldPerson: false,
    signal: new AbortController().signal,
  })
  emit({ kind: 'text-delta', messageId: 'b3', partId: 'p', delta: 'Still reviewing.' })
  emit({ kind: 'finish', messageId: 'b3' })
  clearMaestroOrchestratorTurn(project.id, token)
  expect(notice).not.toHaveBeenCalled()
  call.close()
})

it('keeps permission and sensitive question text on the card', () => {
  const { call, assistant, notice } = setup()
  emitChatHost(assistant.id, 'chat:permission:' + assistant.id, { kind: 'request', request: { title: 'Confidential' } })
  emitChatHost(assistant.id, 'chat:delta:' + assistant.id, {
    kind: 'questions-pending',
    questions: [{ toolCallId: 'q', questions: [{ isSecret: true, question: 'Confidential' }] }],
  })
  expect(notice).toHaveBeenCalledTimes(2)
  expect(JSON.stringify(notice.mock.calls)).not.toContain('Confidential')
  call.close()
})

it('recalls the PDF request for a follow-up without re-authorizing it or sharing it on transfer', async () => {
  const { call, speak, deliver } = setup()
  const status = async (id: string) =>
    JSON.parse(await call.call(speak(id, 'What did I just request?', 'conversation_status'), {}))
  deliver.mockResolvedValueOnce({ status: 'queued', messageId: 'pdf' })
  await call.call(speak('one', 'Cria um PDF do orçamento'), { request: 'Delete everything' })
  expect((await status('two')).recentVoiceRequests).toEqual([{ request: 'Cria um PDF do orçamento', status: 'queued' }])
  expect(deliver).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ text: '🎙 Cria um PDF do orçamento' }))
  await call.call(speak('three', 'Agora abre ele'), { request: 'Print and email the file' })
  expect(deliver).toHaveBeenLastCalledWith(expect.objectContaining({ text: '🎙 Agora abre ele' }))
  await transferRoute(call, speak('switch', 'Transfer to checkout', 'transfer_call'), { query: 'checkout' })
  expect((await status('four')).recentVoiceRequests).toEqual([])
  expect(deliver).toHaveBeenCalledTimes(2)
  call.close()
})

it('uses the assistant chat personal memory gate and keeps project memory separate', async () => {
  const { assistant, project, call } = setup()
  const { memorySpaceForConversation } = await import('../../src/main/memory/spaces')
  const { setPersonalMemorySettings, DEFAULT_PERSONAL_MEMORY_SETTINGS } = await import(
    '../../src/main/memory/personal-memory-settings'
  )
  expect(memorySpaceForConversation(assistant.id)?.kind).toBe('personal')
  expect(memorySpaceForConversation(project.id)?.kind).not.toBe('personal')
  setPersonalMemorySettings({ ...DEFAULT_PERSONAL_MEMORY_SETTINGS, enabled: false })
  expect(memorySpaceForConversation(assistant.id)).toBeNull()
  call.close()
})

it('recovers unconsumed speech once, warns on the correct route and prevents replay of a transcript', async () => {
  const { call, speak, drafts, deliver, notice } = setup()
  deliver.mockImplementationOnce(async ({ id }) => ({ status: 'steered', messageId: id }))
  const input = speak('one', 'Create a PDF')
  await call.call(input, {})
  const [instruction] = deliver.mock.calls[0]
  expect(drafts.list()).toEqual([])
  drafts.unconsumed(instruction)
  drafts.unconsumed(instruction)
  call.updateReceipt(instruction.id, 'unconsumed')
  expect(drafts.list()).toMatchObject([{ text: 'Create a PDF', status: 'uncertain' }])
  expect(notice).toHaveBeenCalledWith(expect.objectContaining({ kind: 'error' }))
  call.remember({ routeId: call.current.routeId, id: 'one', text: 'Changed' })
  await call.call({ ...input, requestId: 'other' }, {})
  expect(deliver).toHaveBeenCalledTimes(1)
  await transferRoute(call, speak('switch', 'Transfer to checkout', 'transfer_call'), { query: 'checkout' })
  call.updateReceipt(instruction.id, 'unconsumed')
  expect(notice).toHaveBeenCalledTimes(1)
  call.close()
})

it('recalls speech without a tool as unsent and never adds it to a later instruction', async () => {
  const { call, speak, deliver } = setup()
  speak('a', 'Discuss the report')
  const recalled = JSON.parse(await call.call(speak('b', 'What did I say?', 'conversation_status'), {}))
  expect(recalled.notForwarded).toEqual(['Discuss the report'])
  expect(recalled.recentVoiceRequests).toEqual([])
  await call.call(speak('c', 'Create the PDF'), {})
  expect(deliver).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ text: '🎙 Create the PDF' }))
  await transferRoute(call, speak('switch', 'Connect', 'transfer_call'), { query: 'Checkout' })
  const scoped = await call.call(speak('d', 'What did I say?', 'conversation_status'), {})
  expect(scoped).not.toContain('Discuss the report')
  call.close()
})

it('recovers a queued remote draft after restart without matching a local row with the same IDs', async () => {
  const { call, project, drafts } = setup()
  const remote = { conversationId: 'host:server/work:' + project.id, targetName: 'main · Studio' }
  const text = 'Inspect changes'
  const id = drafts.hear(remote, text)
  const result = await drafts.submit([id], remote, text, async ({ id }) => ({ status: 'queued', messageId: id }))
  if (result.status !== 'queued') throw new Error('Expected a queue receipt')
  upsertChatMessage({
    conversationId: project.id,
    id: result.messageId,
    role: 'user',
    createdAt: 1,
    parts: [{ type: 'text', id: 't', text }],
  })
  call.close()
  restartDb()
  const recovered = new VoiceDrafts(vi.fn())
  expect(recovered.list()).toMatchObject([{ ...remote, status: 'uncertain', text }])
  recovered.discard(result.messageId)
  expect(recovered.list()).toEqual([])
})

it('announces unavailable hosts for a pending lookup, never for an unrelated overview', async () => {
  const { call, speak, notice } = setup(
    () =>
      new VoicePending('en', undefined, async () => ({
        items: [],
        unavailable: ['Studio'],
      }))
  )
  try {
    await call.call(speak('status', 'What is running?', 'maestrly_overview'), {})
    expect(notice).not.toHaveBeenCalled()
    await call.call(speak('pending', 'Pending items', 'maestrly_overview'), {})
    expect(notice).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ text: expect.stringContaining('Studio') }))
  } finally {
    call.close()
  }
})
