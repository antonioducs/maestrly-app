import * as context from '../../src/main/assistant/assistant-context'
import { fleetItem } from '../../src/main/assistant/pending-data'
import { confirmAssistantAction } from '../../src/main/assistant/action-budget'
import { respondVersioned } from '../../src/main/assistant/respond-pending'
import { beforeEach, afterEach, it, expect, vi } from 'vitest'
import { makeConversation, makeWorkspace } from '../helpers/factories'
import { freshDb, closeDb } from '../helpers/db'
import { createTestRegistrar } from './ipc-registrar-test-utils'
import { registerPendingIpc, localItems, decidePending } from '../../src/main/assistant/pending-host'
import { remoteSnapshot, SNAPSHOT, DECIDE } from '../../src/main/assistant/pending-data'
import { applyPending } from '../../src/main/assistant/pending-access'
import { VoicePending } from '../../src/main/assistant/voice-pending'
import { setAssistantHostAccess } from '../../src/main/assistant/assistant-context'
import { createHostInvoker } from '../../src/main/remote-host/host-invoker'
import { getChatQuestionBroker, getChatPermissionBroker } from '../../src/main/chat/service'
import { stagePlan, clearPlan, getPending } from '../../src/main/plan-broker'
import { registerPlanIpc } from '../../src/main/plan-ipc'
import { conversationDispatchRuntimeFor } from '../../src/main/chat/tools/conversation-dispatch'
import { clearHumanTurnOrigin, recordHumanTurnOrigin } from '../../src/main/chat/conversation-dispatch-authorization'
import { createConversationDispatchService } from '../../src/main/conversation-dispatch-service'
import { getConversation, getWorkspace, patchConvUiPrefs, listAllConversations } from '../../src/main/store'
import { openMaestroDecision } from '../../src/main/chat/maestro-decisions'
import { listUndeliveredMaestroAnswers } from '../../src/main/store/maestro-decisions'
import type { PendingTarget } from '../../src/shared/assistant-pending'
import type { ChatQuestion } from '../../src/shared/chat'

const h = vi.hoisted(() => ({
  dispatchBatch: vi.fn<ReturnType<typeof createConversationDispatchService>['dispatchBatch']>(),
  start: vi.fn(async () => ({ ok: true as const })),
}))
vi.mock('../../src/main/conversation-dispatch-service', async (original) => ({
  ...(await original<typeof import('../../src/main/conversation-dispatch-service')>()),
  getConversationDispatchService: async () => ({ dispatchBatch: h.dispatchBatch }),
}))

const host = 'synthetic/ws'
let conversationId: string
let token: object
let connected = true
const { reg, mhandles } = createTestRegistrar()
const invoke = vi.fn(async (channel: string, args: unknown[]) => mhandles.get(channel)!({} as never, ...args))
const invoker = createHostInvoker({
  mainWebContentsId: () => 9,
  registry: () => ({
    list: () => [{ id: host, state: connected ? 'online' : 'offline' }],
    use: () => ({ invoke: (_origin, channel, args) => invoke(channel, args) }),
  }),
})

beforeEach(() => {
  freshDb()
  token = {}
  vi.clearAllMocks()
  connected = true
  const workspaceId = makeWorkspace({ name: 'Example' }).id
  conversationId = makeConversation(workspaceId, { name: 'Release' }).id
  // Use the real reservation journal. Only worktree creation and the provider turn are simulated.
  const settings = { providerId: 'claude', modelId: 'synthetic', reasoning: 'high', fastMode: false }
  const service = createConversationDispatchService({
    getConversation,
    getWorkspace,
    resolveSettings: async () => ({ ok: true, settings, inherited: [] }),
    readSettings: () => settings,
    applySettings: vi.fn(),
    resolveHead: async () => 'a'.repeat(40),
    resolveBranch: async () => 'b'.repeat(40),
    validateBranch: async () => true,
    branchExists: async () => false,
    hasUncommittedChanges: async () => false,
    createIsolated: async (args) =>
      makeConversation(workspaceId, { id: args.id, name: args.name, branch: args.branch }),
    createShared: async (_id, options) => makeConversation(workspaceId, options),
    deleteConversation: vi.fn(),
    startTurn: h.start,
    hasPersistedMessages: () => false,
    openConversation: vi.fn(),
    notifyChanged: vi.fn(),
    reportStartFailure: vi.fn(),
    isMigrating: () => false,
    text: (key) => key,
  })
  h.dispatchBatch.mockImplementation(service.dispatchBatch)
  registerPendingIpc(reg, registerPlanIpc(reg, { sendToWindow: vi.fn() }))
  setAssistantHostAccess({ invoker, hosts: () => [{ id: host, label: 'Home', state: 'online' }] })
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  getChatQuestionBroker().rejectConversation(conversationId)
  getChatPermissionBroker().rejectConversation(conversationId)
  clearPlan(conversationId)
  clearHumanTurnOrigin(conversationId, token)
  setAssistantHostAccess(null)
  closeDb()
})

const ask = (questions: ChatQuestion[]) =>
  getChatQuestionBroker().ask({ conversationId, toolCallId: 'tool', messageId: 'm', questions })
const simple = { header: 'Project', question: 'Which branch?', options: [{ label: 'Main' }, { label: 'Dev' }] }
async function items(remote = false): Promise<PendingTarget[]> {
  const list = remote ? await remoteSnapshot(invoker.invoke, host) : localItems(conversationId)
  return list.map((p) => ({
    ...p,
    place: remote ? 'Home' : '',
    ref: (remote ? 'host:' + host : 'local') + ':' + conversationId,
  }))
}
async function dialog(remote = false) {
  const d = new VoicePending('pt-BR')
  d.offer({ items: await items(remote), unavailable: [] })
  return d
}
const say = (d: VoicePending, text: string) => d.answer(d.prompt!.id, text)

it.each([true, false])(
  'answers a real dispatch gate exactly once across the broker and IPC (remote %s)',
  async (remote) => {
    const signal = new AbortController().signal
    recordHumanTurnOrigin({
      token,
      conversationId,
      messageId: 'human',
      text: 'Manda outro agent revisar o PROJ-1 em paralelo.',
      signal,
    })
    const runtime = conversationDispatchRuntimeFor(conversationId, 'agent')!
    const work = runtime.startConversations(
      { tasks: [{ requestKey: 'task', title: 'Review', prompt: 'Check the example.' }] },
      signal,
      ask
    )
    await vi.waitFor(() => expect(localItems(conversationId)).toHaveLength(1))
    const d = await dialog(remote)
    expect(d.prompt?.question).toContain('Review')
    expect(d.prompt?.question).toContain('Release')
    expect(d.prompt?.options).toEqual(['Start', "Don't start"])
    expect((await say(d, 'talvez pode iniciar')).status).toBe('waiting')
    expect((await say(d, 'um')).status).toBe('waiting')
    expect(h.dispatchBatch).not.toHaveBeenCalled()
    const id = d.prompt!.id
    const replies = await Promise.all([d.answer(id, 'pode iniciar'), d.answer(id, 'pode iniciar')])
    expect(replies.map((r) => r.status)).toEqual(['answered', 'error'])
    expect(replies[0].text).toContain('1 de 1')
    expect((await work).ok).toBe(true)
    expect(h.dispatchBatch).toHaveBeenCalledOnce()
    expect(h.start).toHaveBeenCalledOnce()
    expect(listAllConversations().filter((c) => c.id !== conversationId)).toHaveLength(1)
    expect(invoke.mock.calls.filter(([ch]) => ch === DECIDE)).toHaveLength(remote ? 1 : 0)
  }
)

it('declines dispatch on explicit refusal without starting a task', async () => {
  const signal = new AbortController().signal
  recordHumanTurnOrigin({
    token,
    conversationId,
    messageId: 'human',
    text: 'Manda outro agent revisar o PROJ-1 em paralelo.',
    signal,
  })
  const work = conversationDispatchRuntimeFor(conversationId, 'agent')!.startConversations(
    { tasks: [{ requestKey: 'task', title: 'Review', prompt: 'Check the example.' }] },
    signal,
    ask
  )
  await vi.waitFor(() => expect(localItems(conversationId)).toHaveLength(1))
  expect((await say(await dialog(true), 'não')).status).toBe('answered')
  expect((await work).ok).toBe(false)
  expect(listAllConversations()).toHaveLength(1)
  expect(h.start).not.toHaveBeenCalled()
  expect(h.dispatchBatch).not.toHaveBeenCalled()
})

it('reads back compound selections and dictation and delivers once on confirmation', async () => {
  const work = ask([simple, { ...simple, multiSelect: true }, { ...simple, question: 'Details?', options: [] }])
  const d = await dialog(true)
  await say(d, 'segunda')
  await say(d, 'um e dois')
  await say(d, 'Adicionar índices')
  expect(d.prompt?.question).toContain('Adicionar índices')
  expect(getChatQuestionBroker().pendingFor(conversationId)).toEqual(['tool'])
  await say(d, 'confirmo')
  expect(await work).toEqual([['Dev'], ['Main', 'Dev'], ['Adicionar índices']])
})

it('binds a dictated custom answer to its field, and rejects replaced or expired items', async () => {
  const first = ask([simple])
  const old = await dialog()
  getChatQuestionBroker().reply('tool', [])
  await first
  const work = ask([simple])
  expect((await say(old, 'Dev')).status).toBe('error')
  vi.useFakeTimers()
  const expired = await dialog()
  vi.advanceTimersByTime(121000)
  expect((await say(expired, 'Main')).status).toBe('error')
  const d = await dialog()
  await say(d, 'Minha resposta é outra branch')
  await say(d, 'sim')
  expect(await work).toEqual([['outra branch']])
})

it('requires disambiguation before a one-time permission, never persists a rule or accepts an ambiguous yes', async () => {
  patchConvUiPrefs(conversationId, { chat: { permMode: 'ask' } })
  const permission = getChatPermissionBroker().assertDecision({
    conversationId,
    projectId: null,
    action: 'bash',
    resources: ['echo test'],
  })
  const question = ask([simple])
  const d = await dialog(true)
  await say(d, 'sim')
  expect(d.prompt?.question).toContain('várias')
  await say(d, 'item dois')
  expect(d.prompt?.question).toContain('echo test')
  expect((await say(d, 'sim, não')).status).toBe('waiting')
  expect((await say(d, 'sim')).status).toBe('waiting')
  await say(d, 'permitir uma vez')
  expect(await permission).toBe('once')
  expect((await say(await dialog(), 'Dev')).status).toBe('answered')
  expect(await question).toEqual([['Dev']])
})

it('fails closed on incompatible replies, disconnection, lost acknowledgements and malformed decisions', async () => {
  const work = ask([simple])
  invoke.mockResolvedValueOnce({ version: 2, items: [] })
  await expect(remoteSnapshot(invoker.invoke, host)).rejects.toThrow('Incompatible')
  const [p] = await items(true)
  const answer = { kind: 'question', answers: [['Main']] } as const
  connected = false
  expect(await applyPending(p, { ...answer, answers: [['Main']] }, () => true)).toBe('stale')
  connected = true
  await expect(
    decidePending({ version: 2, conversationId, itemId: p.itemId, revision: p.revision, answer })
  ).rejects.toThrow()
  expect(
    await decidePending({
      version: 1,
      conversationId,
      itemId: p.itemId,
      revision: p.revision,
      answer: { kind: 'permission', decision: 'allow' },
    })
  ).toMatchObject({ ok: false })
  invoke.mockRejectedValueOnce(new Error('connection lost'))
  expect(await applyPending(p, { kind: 'question', answers: [['Main']] }, () => true)).toBe('unknown')
  expect(invoke.mock.calls.filter(([ch]) => ch === DECIDE)).toHaveLength(1)
  expect(invoke.mock.calls[0][0]).toBe(SNAPSHOT)
  getChatQuestionBroker().reply('tool', [])
  expect(await work).toEqual([])
})

it('does not expose secrets or offer a click-only question to the voice', async () => {
  void ask([simple, { ...simple, question: 'Confidential', isSecret: true }])
  expect(JSON.stringify(await items(true))).not.toContain('Confidential')
  expect((await dialog()).prompt).toBeUndefined()
  getChatQuestionBroker().reply('tool', [])
  void ask([{ ...simple, clickOnly: true }])
  expect((await dialog()).prompt).toBeUndefined()
})

it('uses plan:decide and refuses an earlier revision even if the version counter resets', async () => {
  const plan = { agentId: conversationId, cwd: '/example', title: 'Test plan', plan: 'Test checkout.' }
  stagePlan(plan)
  const d = await dialog(true)
  await say(d, 'Descartar plano')
  clearPlan(conversationId)
  stagePlan(plan)
  expect((await say(d, 'confirmar')).status).toBe('error')
  expect(getPending(conversationId)).toBeTruthy()
  const active = await dialog(true)
  await say(active, 'Descartar plano')
  await say(active, 'confirmar')
  expect(getPending(conversationId)).toBeNull()
  stagePlan({ ...plan, managedByMaestro: { orchestratorConversationId: 'owner' } })
  expect(await items(true)).toEqual([])
})

it('reads the assistant approval preview and refuses generic consent or a contradictory interpretation', async () => {
  const work = confirmAssistantAction(ask, { kind: 'respond', targetName: 'Release', preview: 'echo test' })
  await vi.waitFor(() => expect(localItems(conversationId)).toHaveLength(1))
  const d = await dialog()
  expect(d.prompt?.question).toContain('echo test')
  expect(d.prompt?.options).toEqual(['Approve', 'Cancel'])
  expect(d.agrees('Cancel', 'Approve')).toBe(false)
  expect((await say(d, 'sim')).status).toBe('waiting')
  for (const word of ['um', 'uma', '1', 'primeiro', 'option 1']) {
    expect((await say(d, word)).status).toBe('waiting')
    expect(d.prompt?.options).toEqual(['Approve', 'Cancel'])
  }
  await say(d, 'Approve')
  expect(await work).toBe('once')
})

it('revalidates a remote response after the individual owner gate', async () => {
  const work = ask([simple])
  const [p] = await items(true)
  const input = { ...p, answer: { kind: 'question' as const, option: 'Dev' } }
  const declined = await respondVersioned(
    input,
    'assistant',
    () => true,
    async () => false
  )
  expect(declined).toMatchObject({ ok: false, code: 'declined' })
  expect(getChatQuestionBroker().pendingFor(conversationId)).toHaveLength(1)
  const accepted = await respondVersioned(
    input,
    'assistant',
    () => true,
    async () => true
  )
  expect(accepted).toMatchObject({ ok: true, status: 'answered' })
  expect(await work).toEqual([['Dev']])
})

it('delivers a confirmed help note via the paired bot action once', async () => {
  const entry = {
    botId: 'worker',
    interaction: { id: 'help', itemId: 'tool', kind: 'help' as const, at: '', reason: 'Check login' },
  }
  const call = vi.fn(async () => null)
  vi.spyOn(context, 'assistantBotServer').mockResolvedValue({
    connected: true,
    name: 'Example',
    fleet: { call } as never,
    snapshot: () => ({ bots: [{ id: 'worker', name: 'Worker' }] as never, inbox: [entry] }),
  })
  const target = { ...fleetItem(entry, 'Worker'), ref: 'bot:test:worker', place: 'Example' }
  const d = new VoicePending('en')
  d.offer({ items: [target], unavailable: [] })
  await say(d, 'Access restored')
  expect(call).not.toHaveBeenCalled()
  await say(d, 'Confirm')
  expect(call).toHaveBeenCalledExactlyOnceWith('botInteractionResolve', {
    params: { id: 'worker', interactionId: 'help' },
    body: { kind: 'help', note: 'Access restored' },
  })
})

it('requests plan changes with dictated feedback and supports approval in place', async () => {
  const decide = vi.fn(async () => ({ ok: true }))
  registerPendingIpc(reg, decide)
  stagePlan({ agentId: conversationId, cwd: '/test', plan: 'Check tests' })
  const d = await dialog()
  await say(d, 'pedir alterações')
  await say(d, 'Incluir um teste de falha')
  expect(decide).not.toHaveBeenCalled()
  await say(d, 'confirmar')
  expect(decide).toHaveBeenCalledWith(
    conversationId,
    { action: 'revise', feedback: 'Incluir um teste de falha' },
    expect.any(String)
  )
  const next = await dialog(true)
  await say(next, 'Aprovar e implementar aqui')
  await say(next, 'confirmar')
  expect(decide).toHaveBeenLastCalledWith(conversationId, { action: 'approve' }, expect.any(String))
})

it('keeps plan decisions gated through the last narrated page', async () => {
  stagePlan({ agentId: conversationId, cwd: '/test', plan: 'Test the example. '.repeat(280) })
  const d = await dialog(true)
  expect(d.prompt?.options).toEqual(['Próxima parte'])
  await say(d, 'Descartar plano')
  expect(getPending(conversationId)).toBeTruthy()
  for (let i = 0; i < 10 && d.prompt?.options[0] === 'Próxima parte'; i++) await say(d, 'continuar')
  expect(d.prompt?.options).toContain('Descartar plano')
  await say(d, 'Descartar plano')
  await say(d, 'confirmo')
  expect(getPending(conversationId)).toBeNull()
})

it.each(['en', 'pt-BR'] as const)('requires explicit consent for a permission in %s', async (locale) => {
  const apply = vi.fn(async () => 'accepted' as const)
  const d = new VoicePending(locale, apply)
  const target = {
    conversationId,
    name: 'Example',
    workspace: null,
    itemId: 'permission:test',
    revision: '1',
    ref: 'local:' + conversationId,
    place: '',
    detail: { kind: 'permission' as const, tool: 'bash', title: 'Run', preview: 'echo test' },
  }
  d.offer({ items: [target], unavailable: [] })
  for (const word of [
    'Um.',
    'um',
    'Uma',
    '1',
    'one',
    'first',
    '2',
    'item 1',
    locale === 'en' ? 'opção 1' : 'option 1',
  ]) {
    expect((await say(d, word)).status).toBe('waiting')
    expect(d.agrees(word, d.prompt!.options[0])).toBe(false)
  }
  expect(apply).not.toHaveBeenCalled()
  expect((await say(d, locale === 'en' ? 'option one' : 'opção 1')).status).toBe('answered')
  expect(apply).toHaveBeenCalledExactlyOnceWith(target, { kind: 'permission', decision: 'allow' }, expect.any(Function))
})

it('uses only numerals of the active language for plain options', async () => {
  const work = ask([simple])
  const d = new VoicePending('en')
  d.offer({ items: await items(), unavailable: [] })
  expect((await say(d, 'Um.')).status).toBe('waiting')
  expect((await say(d, 'second')).status).toBe('answered')
  expect(await work).toEqual([['Dev']])
})

it('requires an explicit choice both for a plan and for the final readback', async () => {
  stagePlan({ agentId: conversationId, cwd: '/example', plan: 'Check tests.' })
  const d = await dialog()
  await say(d, '1')
  expect(d.prompt?.options).toContain('Descartar plano')
  await say(d, 'opção três')
  expect(d.prompt?.options).toContain('Confirmar')
  expect((await say(d, 'uma')).status).toBe('waiting')
  expect((await say(d, '1')).status).toBe('waiting')
  expect(getPending(conversationId)).toBeTruthy()
  await say(d, 'opção 1')
  expect(getPending(conversationId)).toBeNull()
})

it('keeps passive offline checks quiet unless the active item was lost', async () => {
  const d = new VoicePending('en')
  const offline = { items: [], unavailable: ['Home', 'Notebook'] }
  expect(d.offer(offline)).toBeUndefined()
  const requested = d.offer(offline, true)
  expect(requested).toContain('Home')
  expect(requested).toContain('Notebook')
  void ask([simple])
  expect(d.offer({ items: await items(true), unavailable: ['Notebook'] })).toBeUndefined()
  const lost = d.offer(offline)
  expect(lost).toContain('Home')
  expect(lost).not.toContain('Notebook')
  expect(d.prompt).toBeUndefined()
  expect(d.offer(offline)).toBeUndefined()
})

it('guards stale and expired confirmations briefly, without extending the guard on idle polls', async () => {
  vi.useFakeTimers()
  const d = new VoicePending('en')
  void ask([simple])
  const list = { items: await items(), unavailable: [] }
  d.offer(list)
  expect(d.couldBeReply('Dev')).toBe(true)
  d.offer({ items: [], unavailable: [] })
  expect(d.couldBeReply('Dev')).toBe(true)
  vi.advanceTimersByTime(10000)
  d.offer({ items: [], unavailable: [] })
  expect(d.couldBeReply('Dev')).toBe(false)
  d.offer(list, true)
  vi.advanceTimersByTime(121000)
  d.offer(list)
  expect(d.couldBeReply('sim')).toBe(true)
  vi.advanceTimersByTime(10000)
  expect(d.couldBeReply('sim')).toBe(false)
})

it('lists a pinned Maestro decision as a question and answers it once, here and from another computer', async () => {
  const maestro = makeConversation(makeWorkspace({ name: 'Shop' }).id, { name: 'Checkout', experience: 'maestro' }).id
  const pin = (key: string) =>
    openMaestroDecision(
      maestro,
      { key, question: `Assume ${key}?`, options: [{ label: 'No' }, { label: 'Yes' }], recommended: 'Yes' },
      null
    )
  pin('BRL')
  const [local] = localItems(maestro)
  expect(local).toMatchObject({
    itemId: expect.stringMatching(/^question:maestro-decision:/),
    detail: { kind: 'question', fields: [{ question: 'Assume BRL?', options: [{ label: 'Yes' }, { label: 'No' }] }] },
  })
  expect((await remoteSnapshot(invoker.invoke, host)).map((item) => item.itemId)).toContain(local!.itemId)

  const answer = { kind: 'question', answers: [['Yes']] } as const
  const decide = () =>
    decidePending({ version: 1, conversationId: maestro, itemId: local!.itemId, revision: local!.revision, answer })
  expect(await decide()).toEqual({ version: 1, ok: true, revision: local!.revision })
  expect(await decide()).toEqual({ version: 1, ok: false })
  expect(localItems(maestro)).toEqual([])
  expect(listUndeliveredMaestroAnswers(maestro)).toMatchObject([{ answer: { kind: 'option', label: 'Yes' } }])

  pin('USD')
  const [next] = localItems(maestro)
  const target = { ...next!, ref: 'local:' + maestro, place: 'here' } as PendingTarget
  expect(await applyPending(target, { kind: 'dismiss' }, () => true)).toBe('accepted')
  expect(listUndeliveredMaestroAnswers(maestro).at(-1)).toMatchObject({ answer: { kind: 'delegate' } })
})
