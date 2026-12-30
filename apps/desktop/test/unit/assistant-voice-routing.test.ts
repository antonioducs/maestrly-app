import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  resolveVoiceTarget,
  voiceAssistantStatus,
  voiceConversationStatus,
  voiceExcerpt,
} from '../../src/main/assistant/realtime/voice-routing'
import { setBotManualChatEnabled } from '../../src/main/bot/store'
import { registerAutonomousConversation } from '../../src/main/chat/autonomous'
import { upsertChatMessage } from '../../src/main/chat/chat-store'
import { registerRemoteChatPolicy } from '../../src/main/chat/remote-policy'
import { reservePeerMessage } from '../../src/main/conversation-link-store'
import { setAppSetting, setConversationArchived, upsertMaestroSwarmTask } from '../../src/main/store'
import { setMaestroQueuePaused } from '../../src/main/store/maestro-queue'
import { ASSISTANT_CONVERSATION_SETTING } from '../../src/shared/assistant'
import type { MaestroSwarmTask } from '../../src/shared/maestro-swarm'
import { closeDb, freshDb } from '../helpers/db'
import { makeConversation, makeStandaloneConversation, makeWorkspace } from '../helpers/factories'

const h = vi.hoisted(() => ({
  runtime: vi.fn(),
  pending: vi.fn(),
  underReview: vi.fn(),
  plan: vi.fn(),
}))
vi.mock('../../src/main/chat/service', () => ({
  chatRuntimeState: h.runtime,
  chatPendingInteractions: h.pending,
  isConversationUnderReview: h.underReview,
  isChatConversationRunning: () => true,
}))
vi.mock('../../src/main/plan-broker', () => ({ getPending: h.plan }))

beforeEach(() => {
  freshDb()
  vi.resetAllMocks()
  h.runtime.mockReturnValue({ streaming: false, pendingPermissions: [], pendingQuestions: [] })
  h.pending.mockReturnValue({ questions: [], permissions: [] })
})
afterEach(closeDb)

const byName = (query: string) => resolveVoiceTarget({ query }, 'assistant')
const byId = (conversationId: string) => resolveVoiceTarget({ conversationId }, 'assistant')
async function targetFor(id: string) {
  const result = await byId(id)
  if ('error' in result) throw new Error(result.error)
  return result.target
}

describe('local voice transfers', () => {
  it('matches accent-insensitive names, workspaces, branches and exact IDs even while busy', async () => {
    const workspace = makeWorkspace({ name: 'São Paulo' })
    const c = makeConversation(workspace.id, {
      name: 'Revisão do app',
      branch: 'feat/áudio',
      status: 'working',
      experience: 'maestro',
    })
    const target = { name: c.name, workspaceName: workspace.name, conversationId: c.id, maestro: true }
    for (const query of [' REVISAO ', 'sao paulo', 'FEAT/audio', 'feat audio', c.id, `local:${c.id}`])
      expect(await byName(query)).toEqual({ target })
    expect(await byId(c.id)).toEqual({ target })
    expect(await byId('REVISAO')).toHaveProperty('error')
    expect(await resolveVoiceTarget({ conversationId: 'missing', query: c.name }, 'assistant')).toHaveProperty('error')
    expect(await byName('  ')).toHaveProperty('error')
    for (const ref of [`host:desktop:${c.id}`, 'bot:server:worker', 'local:missing']) {
      makeStandaloneConversation({ name: ref })
      expect(await byName(ref)).toHaveProperty('error')
    }
    const chat = makeStandaloneConversation({ name: 'Journal' })
    expect(await byName('Journal')).toEqual({
      target: { name: chat.name, workspaceName: null, conversationId: chat.id, maestro: false },
    })
  })

  it('uses both names, in either order, across punctuation, spelling and workspace suffixes', async () => {
    const project = makeWorkspace({ name: 'open-wyd-go' })
    const main = makeConversation(project.id, { name: 'main', status: 'working' })
    makeConversation(project.id, { name: 'Release' })
    makeConversation(makeWorkspace({ name: 'Shop' }).id, { name: 'main' })
    for (const query of ['main do Open WYD', 'main in Open W Y D', 'Open WYD main', 'main wyd']) {
      expect(await byName(query)).toEqual(await byId(main.id))
    }
    expect(await byName('main')).toMatchObject({
      options: expect.arrayContaining([expect.stringContaining('open-wyd-go'), expect.stringContaining('Shop')]),
    })
    const uncertain = await byName('main loop em Widget')
    expect(uncertain).toMatchObject({
      error: expect.any(String),
      options: expect.arrayContaining([expect.stringContaining('open-wyd-go'), expect.stringContaining('Shop')]),
    })
    expect(uncertain).not.toHaveProperty('target')
  })

  it('asks even for a single phonetic or damaged match, and accepts the clarified label', async () => {
    const chat = makeConversation(makeWorkspace({ name: 'Phoenix' }).id, { name: 'Checkout' })
    for (const query of ['F o e n i x', 'Foenix', 'checkaut', 'Checkout in an unknown project']) {
      const result = await byName(query)
      expect(result).not.toHaveProperty('target')
      if (!('error' in result) || !result.options) throw new Error('Expected a clarification')
      expect(await byName(result.options[0])).toEqual(await byId(chat.id))
    }
  })

  it('keeps a requested Maestro distinct from the workers in its workspace', async () => {
    const ws = makeWorkspace({ name: 'Checkout' })
    makeConversation(ws.id, { name: 'API' })
    expect(await byName('Maestro do Checkout')).toHaveProperty('error')
    const root = makeConversation(ws.id, { name: 'Payments', experience: 'maestro' })
    expect(await byName('Checkout')).toHaveProperty('options')
    expect(await byName('Maestro do Checkout')).toEqual(await byId(root.id))
    expect(await byName('the Maestro for Checkout')).toEqual(await byId(root.id))
    makeConversation(ws.id, { name: 'Billing', experience: 'maestro' })
    expect(await byName('Maestro do Checkout')).toHaveProperty('options')
  })

  it('offers distinct actionable choices even for identical names and branches, never picking by recency', async () => {
    const ws = makeWorkspace({ name: 'Café' })
    const first = makeConversation(ws.id, { name: 'Build' })
    const second = makeConversation(ws.id, { name: 'Build' })
    makeConversation(ws.id, { name: 'Build', branch: 'release' })
    const result = await byName('build')
    if (!('error' in result) || !result.options) throw new Error('Expected options')
    expect(new Set(result.options).size).toBe(3)
    expect(result.options.join(' ')).toContain('Café')
    expect(result.options.join(' ')).toContain('release')
    expect(await byName(result.options[0])).toEqual(await byId(first.id))
    expect(await byName(result.options[1])).toEqual(await byId(second.id))
    expect(await byName('cafe')).toHaveProperty('options')
  })

  it('never redirects a locked exact match to a similarly named chat', async () => {
    makeStandaloneConversation({ name: 'Ops', botOrigin: { kind: 'bot', connectionId: 'test', botName: 'Bot' } })
    const open = makeStandaloneConversation({ name: 'DevOps' })
    expect(await byName('Ops')).toEqual({ error: expect.any(String) })
    expect(await byName('DevOps')).toEqual(await byId(open.id))
  })

  it('excludes the assistant, archived, unattended, remote, review and locked bot conversations', async () => {
    const assistant = makeStandaloneConversation({ id: 'assistant' })
    const current = makeStandaloneConversation()
    setAppSetting(ASSISTANT_CONVERSATION_SETTING, current.id)
    const archived = makeStandaloneConversation({ archived: 1 })
    const routine = makeStandaloneConversation({ routineId: 'test-routine' })
    const locked = makeStandaloneConversation({ botOrigin: { kind: 'bot', connectionId: 'test', botName: 'Worker' } })
    const review = makeStandaloneConversation()
    h.underReview.mockImplementation((id) => id === review.id)
    const executor = makeStandaloneConversation()
    const remote = makeStandaloneConversation()
    const policy = { cwd: '/tmp', allowCommands: false, allowWeb: false, allowAppTools: false, allowMcp: false }
    const stop = registerAutonomousConversation(executor.id, { ...policy, allowPush: false })
    const disconnect = registerRemoteChatPolicy({
      ...policy,
      conversationId: remote.id,
      mode: 'ask',
      permMode: 'ask',
      providerIds: [],
    })
    try {
      for (const c of [assistant, current, archived, routine, locked, review, executor, remote]) {
        expect(await byId(c.id)).toHaveProperty('error')
        expect(await byName(c.name)).toHaveProperty('error')
      }
      for (const c of [executor, remote, review]) {
        setAppSetting(ASSISTANT_CONVERSATION_SETTING, c.id)
        expect(JSON.parse(await voiceAssistantStatus(c.id))).toHaveProperty('error')
      }
      setAppSetting(ASSISTANT_CONVERSATION_SETTING, current.id)
      setBotManualChatEnabled(locked.id, true)
      const released = await targetFor(locked.id)
      setBotManualChatEnabled(locked.id, false)
      expect(JSON.parse(await voiceConversationStatus(released))).toHaveProperty('error')
      expect(h.runtime).not.toHaveBeenCalled()
    } finally {
      stop()
      disconnect()
    }
  })
})

function task(root: string, key: string, overrides: Partial<MaestroSwarmTask> = {}) {
  upsertMaestroSwarmTask({
    orchestratorConversationId: root,
    key,
    title: key,
    resourceId: 'coder',
    dependsOn: [],
    conversationId: null,
    branch: null,
    baseCommit: null,
    implementMode: null,
    phase: 'queued',
    changesReason: null,
    reviewRound: 0,
    note: null,
    mergedCommit: null,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  })
}

describe('focused voice status', () => {
  it('reads only public prose and safe card summaries, omitting permission, plan, queue and secret contents', async () => {
    const c = makeStandaloneConversation({ uiPrefs: { chat: { mode: 'plan' } } })
    const target = await targetFor(c.id)
    upsertChatMessage({
      id: 'u',
      conversationId: c.id,
      role: 'user',
      createdAt: 1,
      parts: [{ type: 'text', id: 'u', text: 'Check this. password=private' }],
    })
    upsertChatMessage({
      id: 'a',
      conversationId: c.id,
      role: 'assistant',
      createdAt: 2,
      parts: [
        { type: 'text', id: 'a', text: 'Tests passed. Bearer private\n```\nprivate\n```' },
        { type: 'reasoning', id: 'b', text: 'private' },
        { type: 'tool', id: 't', toolCallId: 't', toolName: 'read', input: 'private', state: { status: 'pending' } },
      ],
    })
    upsertChatMessage({
      id: 'i',
      conversationId: c.id,
      role: 'assistant',
      createdAt: 3,
      internal: true,
      parts: [{ type: 'text', id: 'i', text: 'private' }],
    })
    h.runtime.mockReturnValue({
      streaming: true,
      queuedMessages: [{ text: 'private' }],
      pendingPermissions: [{ preview: 'private' }],
      pendingQuestions: [
        {
          questions: [
            { question: 'Which folder?', options: [{ label: 'private' }] },
            { question: 'private', isSecret: true },
            { question: 'private', clickOnly: true },
          ],
        },
      ],
    })
    h.plan.mockReturnValue({ plan: 'private' })
    const raw = await voiceConversationStatus({ ...target, maestro: true, name: 'private' })
    expect(raw).not.toContain('private')
    const status = JSON.parse(raw)
    expect(status).toMatchObject({
      mode: 'plan',
      running: true,
      queued: 1,
      recent: [{ role: 'user', text: expect.stringContaining('Check this') }],
      lastAnswer: expect.stringContaining('Tests passed'),
      pending: { questions: 1, permissions: 1, planReview: 'person', onCard: ['Which folder?'] },
    })
    expect(status).not.toHaveProperty('maestro')
    setConversationArchived(c.id, true)
    expect(JSON.parse(await voiceConversationStatus(target))).toHaveProperty('error')
    expect(h.runtime).toHaveBeenCalledTimes(1)
  })

  it('redacts credentials in names and prose and refuses to expose the current global assistant', async () => {
    const c = makeStandaloneConversation({ name: 'Sync sk-private' })
    const target = await targetFor(c.id)
    expect(target.name).not.toContain('private')
    upsertChatMessage({
      id: 'creds',
      conversationId: c.id,
      role: 'assistant',
      createdAt: 1,
      parts: [{ type: 'text', id: 't', text: 'Details ghp_private https://example.invalid/private api_key=private' }],
    })
    const raw = await voiceConversationStatus(target)
    expect(raw).toContain('Details')
    expect(raw).not.toContain('private')
    setAppSetting(ASSISTANT_CONVERSATION_SETTING, c.id)
    expect(JSON.parse(await voiceConversationStatus(target))).toHaveProperty('error')
    expect(h.runtime).toHaveBeenCalledTimes(1)
  })

  it('keeps blockers, worker needs, dependencies and the return queue within a valid JSON budget', async () => {
    const workspace = makeWorkspace()
    const root = makeConversation(workspace.id, { experience: 'maestro' })
    const worker = makeConversation(workspace.id, { status: 'waiting' })
    task(worker.id, 'private')
    for (let i = 0; i < 30; i++) task(root.id, `job-${i}`, { title: '"'.repeat(500), note: 'long '.repeat(80) })
    task(root.id, 'ship', {
      conversationId: worker.id,
      phase: 'blocked',
      dependsOn: ['job-2'],
      note: 'Waiting for review. sk-private',
    })
    h.pending.mockReturnValue({
      permissions: [{ title: 'private' }],
      questions: [{ questions: [{ question: 'private' }] }],
    })
    reservePeerMessage({
      messageId: 'm',
      fromConversationId: worker.id,
      toConversationId: root.id,
      originKey: 'message:test',
      dedupeKey: 'test',
      body: 'private',
      hop: 1,
      reportBack: false,
      kind: 'report',
      resultStatus: null,
    })
    setMaestroQueuePaused(root.id, true)
    const raw = await voiceConversationStatus(await targetFor(root.id))
    expect(raw.length).toBeLessThanOrEqual(6000)
    expect(raw).not.toContain('private')
    const status = JSON.parse(raw)
    expect(status).toMatchObject({
      mode: 'maestro',
      truncated: true,
      maestro: { total: 31, queue: { paused: true, pending: 1 } },
    })
    expect(status.maestro.tasks[0]).toMatchObject({
      key: 'ship',
      phase: 'blocked',
      dependsOn: ['job-2'],
      note: expect.stringContaining('Waiting for review'),
      worker: { status: 'waiting', running: true, pending: { permissions: 1, questions: 1 } },
    })
    expect(h.pending).toHaveBeenCalledWith(worker.id)
    expect(h.runtime).toHaveBeenCalledTimes(1)
  })
})

describe('global assistant recall', () => {
  it('reads only the current assistant’s bounded recent exchange without tool, memory or other chat content', async () => {
    const assistant = makeStandaloneConversation()
    const other = makeStandaloneConversation()
    setAppSetting(ASSISTANT_CONVERSATION_SETTING, assistant.id)
    for (const [index, text] of ['private old turn', 'Use A4', 'Create a PDF', 'Open it'].entries()) {
      upsertChatMessage({
        id: `u-${index}`,
        conversationId: assistant.id,
        role: 'user',
        createdAt: index,
        parts: [{ type: 'text', id: 'u', text }],
      })
    }
    upsertChatMessage({
      id: 'answer',
      conversationId: assistant.id,
      role: 'assistant',
      createdAt: 5,
      parts: [
        { type: 'reasoning', id: 'r', text: 'private thought' },
        {
          type: 'tool',
          id: 't',
          toolCallId: 't',
          toolName: 'memory_read',
          input: 'private memory',
          state: { status: 'pending' },
        },
        { type: 'text', id: 'a', text: 'Opened report.pdf. Bearer private ' + 'details '.repeat(500) },
      ],
    })
    upsertChatMessage({
      id: 'hidden',
      conversationId: assistant.id,
      role: 'assistant',
      createdAt: 6,
      internal: true,
      parts: [{ type: 'text', id: 'h', text: 'private orchestration' }],
    })
    upsertChatMessage({
      id: 'unrelated',
      conversationId: other.id,
      role: 'assistant',
      createdAt: 7,
      parts: [{ type: 'text', id: 'o', text: 'private chat' }],
    })
    const raw = await voiceAssistantStatus(assistant.id)
    const status = JSON.parse(raw)
    expect(status).toEqual({
      recent: ['Use A4', 'Create a PDF', 'Open it'].map((text) => ({ role: 'user', text })),
      lastAnswer: expect.stringContaining('Opened report.pdf.'),
    })
    expect(status.lastAnswer.length).toBeLessThanOrEqual(600)
    expect(raw).not.toContain('private')
    expect(h.runtime).not.toHaveBeenCalled()
    expect(h.pending).not.toHaveBeenCalled()
    expect(h.plan).not.toHaveBeenCalled()
    setAppSetting(ASSISTANT_CONVERSATION_SETTING, other.id)
    expect(JSON.parse(await voiceAssistantStatus(assistant.id))).toHaveProperty('error')
  })

  it('refuses unset, missing, archived, project, routine and bot destinations even with a stale or invalid setting', async () => {
    const ordinary = makeStandaloneConversation()
    expect(JSON.parse(await voiceAssistantStatus(ordinary.id))).toHaveProperty('error')
    const bot = makeStandaloneConversation({ botOrigin: { kind: 'bot', connectionId: 'test', botName: 'Bot' } })
    setBotManualChatEnabled(bot.id, true)
    for (const id of [
      'missing',
      makeStandaloneConversation({ archived: 1 }).id,
      makeConversation(makeWorkspace().id).id,
      makeStandaloneConversation({ routineId: 'routine' }).id,
      bot.id,
    ]) {
      setAppSetting(ASSISTANT_CONVERSATION_SETTING, id)
      expect(JSON.parse(await voiceAssistantStatus(id))).toHaveProperty('error')
    }
  })

  it('redacts credentials and bounds live notice text including the ellipsis', () => {
    const safe = voiceExcerpt('Ready.\nBearer private sk-private password=private', 120)
    expect(safe).toContain('Ready.')
    expect(safe).not.toMatch(/private|\n/)
    expect(voiceExcerpt('Ready for review', 6)).toBe('Ready…')
    expect(voiceExcerpt('Ready', 0)).toBe('')
  })
})
