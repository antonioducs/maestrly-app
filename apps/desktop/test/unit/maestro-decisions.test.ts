import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { closeDb, freshDb } from '../helpers/db'
import { makeConversation, makeWorkspace } from '../helpers/factories'
import { interactiveTool } from '../../src/main/chat/autonomous'
import { upsertChatMessage } from '../../src/main/chat/chat-store'
import {
  closeMaestroDecision,
  hasOpenMaestroDecision,
  maestroDecisionEvents,
  maestroQuestionRefusal,
  openMaestroDecision,
  recordMaestroDecisionAnswer,
  settleMaestroDecisionsBeforeCut,
  updateMaestroDecision,
  withdrawMaestroDecisions,
} from '../../src/main/chat/maestro-decisions'
import {
  clearMaestroOrchestratorTurn,
  recordMaestroOrchestratorTurn,
} from '../../src/main/chat/maestro-orchestrator-turn'
import { declareSwarmTasks, maestroSwarmStatePart, onSwarmDispatchStarted } from '../../src/main/chat/maestro-swarm'
import { questionTool } from '../../src/main/chat/tools/question'
import { personDecisionTool } from '../../src/main/chat/tools/person-decision'
import type { ToolContext } from '../../src/main/chat/tools/util'
import { deleteConversation, getDb, transaction } from '../../src/main/store'
import {
  conversationsWithOpenMaestroDecisions,
  conversationsWithUndeliveredMaestroAnswers,
  getMaestroDecision,
  listPendingMaestroDecisions,
  listUndeliveredMaestroAnswers,
  markMaestroAnswersDelivered,
} from '../../src/main/store/maestro-decisions'
import {
  isRefusedMaestroQuestion,
  maestroDecisionAnswerFrom,
  maestroDecisionCallId,
  maestroDecisionImpact,
  maestroDecisionQuestion,
  parseChatDecisionAnswers,
  parseMaestroDecisionCallId,
  renderMaestroDecisions,
} from '../../src/shared/maestro-decisions'
import type { MaestroSwarmTask } from '../../src/shared/maestro-swarm'

let orch: string
let other: string
const events: string[] = []
const onAsked = ({ conversationId }: { conversationId: string }) => void events.push(`asked:${conversationId}`)
const onChanged = ({ conversationId }: { conversationId: string }) => void events.push(`changed:${conversationId}`)

function ctx(conversationId = orch): ToolContext {
  return {
    conversationId,
    projectId: 'ws',
    messageId: 'assistant-1',
    toolCallId: 'call-1',
    cwd: '/repo',
    signal: new AbortController().signal,
    ask: async () => undefined,
    askQuestion: vi.fn(async () => [['Yes']]),
  }
}

const currency = {
  key: 'currency',
  question: 'Old orders have no currency. Assume BRL?',
  reason: 'Reports group by currency.',
  options: [{ label: 'Leave empty' }, { label: 'Assume BRL', description: 'Backfills 312 orders' }],
  recommended: 'Assume BRL',
}

function message(id: string, role: 'user' | 'assistant' = 'assistant') {
  upsertChatMessage({
    id,
    conversationId: orch,
    role,
    parts: [{ type: 'text', id: `${id}-t`, text: id }],
    createdAt: 1,
  })
}

beforeEach(() => {
  freshDb()
  events.length = 0
  const workspaceId = makeWorkspace().id
  orch = makeConversation(workspaceId, { experience: 'maestro' }).id
  other = makeConversation(workspaceId).id
  maestroDecisionEvents.on('asked', onAsked)
  maestroDecisionEvents.on('changed', onChanged)
})

afterEach(() => {
  maestroDecisionEvents.off('asked', onAsked)
  maestroDecisionEvents.off('changed', onChanged)
  closeDb()
})

describe('Maestro decisions: lifecycle', () => {
  it('pins a decision once, alerts once, and never pins the same question twice', () => {
    const opened = openMaestroDecision(orch, currency, 'assistant-1')
    expect(opened).toMatchObject({ ok: true, created: true, decision: { state: 'open', revision: 1 } })
    expect(events).toEqual([`changed:${orch}`, `asked:${orch}`])

    expect(openMaestroDecision(orch, currency, 'assistant-2')).toMatchObject({ ok: true, unchanged: true })
    expect(openMaestroDecision(orch, { ...currency, question: 'Something else?' }, null)).toMatchObject({
      ok: false,
      error: expect.stringContaining('"update"'),
    })
    expect(
      openMaestroDecision(orch, { ...currency, key: 'again', question: currency.question.toUpperCase() }, null)
    ).toMatchObject({ ok: false, error: expect.stringContaining('already pinned as "currency"') })
    expect(listPendingMaestroDecisions(orch)).toHaveLength(1)
    expect(events).toHaveLength(2)
    expect(conversationsWithOpenMaestroDecisions()).toEqual([orch])
  })

  it('refuses an unusable draft without pinning anything', () => {
    const refuse = (draft: Parameters<typeof openMaestroDecision>[1], text: string) =>
      expect(openMaestroDecision(orch, draft, null)).toMatchObject({ ok: false, error: expect.stringContaining(text) })
    refuse({ key: 'k' }, 'question is required')
    refuse({ key: 'k', question: 'Q?', options: [{ label: 'Only' }] }, 'at least two')
    refuse({ key: 'k', question: 'Q?', options: [{ label: 'A' }, { label: ' A ' }] }, 'own non-empty label')
    refuse({ key: 'k', question: 'Q?', options: [{ label: 'A' }, { label: 'B' }], recommended: 'C' }, 'recommended')
    refuse({ key: 'k', question: 'Q?', blocks: ['ghost'] }, 'ghost')
    expect(events).toEqual([])
  })

  it('refuses an answer to an older wording and returns the current one', () => {
    const opened = openMaestroDecision(orch, currency, null)
    if (!opened.ok) throw new Error(opened.error)
    const updated = updateMaestroDecision(orch, { key: 'currency', question: 'Assume BRL for orders before 2024?' })
    expect(updated).toMatchObject({ ok: true, decision: { revision: 2, recommended: 'Assume BRL', options: [{}, {}] } })

    const answer = { kind: 'option', label: 'Assume BRL' }
    expect(recordMaestroDecisionAnswer({ decisionId: opened.decision.id, revision: 1, answer })).toMatchObject({
      ok: false,
      error: 'stale',
      decision: { revision: 2, state: 'open' },
    })
    expect(recordMaestroDecisionAnswer({ decisionId: opened.decision.id, revision: 2, answer })).toMatchObject({
      ok: true,
      decision: { state: 'answered', answer },
    })
  })

  it('keeps the first write when the person answers and the agent withdraws', () => {
    const opened = openMaestroDecision(orch, currency, null)
    if (!opened.ok) throw new Error(opened.error)
    const { id } = opened.decision
    recordMaestroDecisionAnswer({ decisionId: id, revision: 1, answer: { kind: 'text', text: ' Only 2023 ' } })
    expect(closeMaestroDecision(orch, 'currency', 'withdrawn', 'not needed')).toMatchObject({
      ok: false,
      answered: { answer: { kind: 'text', text: 'Only 2023' } },
    })
    // Its answer is still on the way: asking again would pin what the person just settled.
    expect(openMaestroDecision(orch, currency, null)).toMatchObject({ ok: false, answered: { id } })

    const second = openMaestroDecision(orch, { key: 'pdf', question: 'Attach a PDF?' }, null)
    if (!second.ok) throw new Error(second.error)
    expect(closeMaestroDecision(orch, 'pdf', 'withdrawn', 'the contract says no')).toMatchObject({ ok: true })
    expect(
      recordMaestroDecisionAnswer({ decisionId: second.decision.id, revision: 1, answer: { kind: 'delegate' } })
    ).toMatchObject({ ok: false, error: 'closed', decision: { state: 'withdrawn', note: 'the contract says no' } })
  })

  it('rejects answers that do not belong to the decision', () => {
    const opened = openMaestroDecision(orch, currency, null)
    if (!opened.ok) throw new Error(opened.error)
    const target = { decisionId: opened.decision.id, revision: 1 }
    expect(recordMaestroDecisionAnswer({ ...target, answer: { kind: 'option', label: 'USD' } })).toMatchObject({
      error: 'invalid',
    })
    expect(recordMaestroDecisionAnswer({ ...target, answer: 'BRL' })).toMatchObject({ error: 'invalid' })
    expect(
      recordMaestroDecisionAnswer({ ...target, conversationId: other, answer: { kind: 'delegate' } })
    ).toMatchObject({ error: 'not-found', decision: null })
    expect(hasOpenMaestroDecision(orch)).toBe(true)
  })

  it('delivers an answer exactly with the message that carries it', () => {
    const opened = openMaestroDecision(orch, currency, null)
    if (!opened.ok) throw new Error(opened.error)
    recordMaestroDecisionAnswer({ decisionId: opened.decision.id, revision: 1, answer: { kind: 'delegate' } })
    expect(listUndeliveredMaestroAnswers(orch)).toHaveLength(1)
    expect(conversationsWithUndeliveredMaestroAnswers()).toEqual([orch])

    expect(() =>
      transaction(() => {
        markMaestroAnswersDelivered([opened.decision.id], 'message-1')
        throw new Error('the message could not be stored')
      })
    ).toThrow()
    expect(listUndeliveredMaestroAnswers(orch)).toHaveLength(1)

    markMaestroAnswersDelivered([opened.decision.id], 'message-1')
    expect(listUndeliveredMaestroAnswers(orch)).toEqual([])
    expect(getMaestroDecision(opened.decision.id)).toMatchObject({ deliveredMessageId: 'message-1' })
  })

  it('settles the decisions an edit, a clear or the end of Maestro leaves behind', () => {
    message('u1', 'user')
    message('a1')
    message('u2', 'user')
    message('a2')
    const before = openMaestroDecision(orch, { key: 'before', question: 'Before?' }, 'a1')
    const after = openMaestroDecision(orch, { key: 'after', question: 'After?' }, 'a2')
    if (!before.ok || !after.ok) throw new Error('not opened')
    recordMaestroDecisionAnswer({ decisionId: before.decision.id, revision: 1, answer: { kind: 'delegate' } })
    markMaestroAnswersDelivered([before.decision.id], 'u2')

    settleMaestroDecisionsBeforeCut(orch, 2)
    expect(getMaestroDecision(after.decision.id)).toMatchObject({ state: 'withdrawn', note: 'message-edited' })
    // The message that carried this answer goes away, but the person did answer: it waits for a turn again.
    expect(listUndeliveredMaestroAnswers(orch).map((decision) => decision.key)).toEqual(['before'])

    withdrawMaestroDecisions(orch, 'conversation-cleared')
    expect(listPendingMaestroDecisions(orch)).toEqual([])
    events.length = 0
    withdrawMaestroDecisions(orch, 'conversation-cleared')
    expect(events).toEqual([])
  })

  it('goes away with its conversation', () => {
    openMaestroDecision(orch, currency, null)
    deleteConversation(orch)
    expect(getDb().prepare('SELECT COUNT(*) AS n FROM maestro_decisions').get()).toEqual({ n: 0 })
  })
})

describe('Maestro decisions: what the agent sees', () => {
  it('keeps open and answered decisions in the hidden state of each turn, with no swarm declared', () => {
    openMaestroDecision(orch, { ...currency, question: 'Use | as separator?' }, null)
    const state = () => {
      const part = maestroSwarmStatePart(orch, 'maestro')
      return part?.type === 'file' && part.kind === 'text' ? part.data : ''
    }
    expect(state()).toContain('# Decisions waiting for the person')
    expect(state()).toContain('Use \\| as separator?')

    const [decision] = listPendingMaestroDecisions(orch)
    recordMaestroDecisionAnswer({
      decisionId: decision!.id,
      revision: 1,
      answer: { kind: 'option', label: 'Assume BRL' },
    })
    expect(state()).not.toContain('waiting for the person')
    expect(state()).toContain('currency: Assume BRL')
    // The message that carries the answer does not also announce it.
    expect(maestroSwarmStatePart(orch, 'maestro', [decision!.id])).toBeNull()
    expect(renderMaestroDecisions([])).toBe('')
  })

  it('reports each action of the tool, and the answer that came first', async () => {
    const run = async (args: Parameters<typeof personDecisionTool.execute>[0]) =>
      personDecisionTool.toModelText(args, await personDecisionTool.execute(args, ctx()))
    expect(await run({ action: 'open', ...currency })).toContain('go on with everything that does not depend on it')
    expect(listPendingMaestroDecisions(orch)[0]).toMatchObject({ sourceMessageId: 'assistant-1' })
    const [decision] = listPendingMaestroDecisions(orch)
    recordMaestroDecisionAnswer({ decisionId: decision!.id, revision: 1, answer: { kind: 'text', text: 'Use USD' } })
    expect(await run({ action: 'withdraw', key: 'currency' })).toContain(
      'The person already answered "currency": Use USD'
    )
    expect(await run({ action: 'resolve', key: 'nope' })).toContain('No decision has the key "nope"')
    expect(await personDecisionTool.execute({ action: 'open', ...currency }, ctx(other))).toMatchObject({
      ok: false,
      error: expect.stringContaining('only available in Maestro'),
    })
    expect(interactiveTool('person_decision')).toBe(true)
  })

  it('computes what waits and what goes on from the swarm, not from the claim', () => {
    const task = (key: string, phase: MaestroSwarmTask['phase'], dependsOn: string[] = []) =>
      ({ key, title: key, phase, dependsOn, conversationId: null }) as unknown as MaestroSwarmTask
    const impact = maestroDecisionImpact({ blocks: ['reports'] }, [
      task('db', 'merged'),
      task('reports', 'queued', ['db']),
      task('dashboard', 'queued', ['reports']),
      task('api', 'implementing'),
      task('ui', 'reviewing'),
      task('broken', 'failed'),
      task('dropped', 'cancelled'),
    ])
    expect(impact.blocked.map((item) => item.key)).toEqual(['reports', 'dashboard'])
    expect(impact.continuing).toBe(2)
  })
})

describe('Maestro decisions: as a question', () => {
  it('round-trips the call id and the answers of a question card', () => {
    const opened = openMaestroDecision(orch, currency, null)
    if (!opened.ok) throw new Error(opened.error)
    const callId = maestroDecisionCallId(opened.decision)
    expect(parseMaestroDecisionCallId(callId)).toEqual({ decisionId: opened.decision.id, revision: 1 })
    expect(parseMaestroDecisionCallId('toolu_123')).toBeNull()
    expect(parseMaestroDecisionCallId(undefined)).toBeNull()
    expect(maestroDecisionQuestion(opened.decision).options.map((option) => option.label)).toEqual([
      'Assume BRL',
      'Leave empty',
    ])
    expect(maestroDecisionAnswerFrom(opened.decision, [['Assume BRL']])).toEqual({
      kind: 'option',
      label: 'Assume BRL',
    })
    expect(maestroDecisionAnswerFrom(opened.decision, [['Only 2023']])).toEqual({ kind: 'text', text: 'Only 2023' })
    expect(maestroDecisionAnswerFrom(opened.decision, [])).toEqual({ kind: 'delegate' })
  })

  it('rebuilds stored answers field by field', () => {
    expect(
      parseChatDecisionAnswers([
        { decisionId: 'd', key: 'k', question: 'Q?', answer: { kind: 'delegate', extra: 1 }, secret: 'x' },
        { decisionId: 'd', key: 'k', question: 'Q?', answer: { kind: 'nope' } },
        null,
      ])
    ).toEqual([{ decisionId: 'd', key: 'k', question: 'Q?', answer: { kind: 'delegate' } }])
    expect(parseChatDecisionAnswers('x')).toBeUndefined()
    expect(parseChatDecisionAnswers([])).toBeUndefined()
  })

  it('refuses a question that would hold the swarm, and only then', async () => {
    const question = { questions: [{ header: 'H', question: 'Q?', options: [{ label: 'Yes' }, { label: 'No' }] }] }
    const planning = ctx()
    await expect(questionTool.execute(question, planning)).resolves.toEqual({ answers: [['Yes']] })

    const token = {}
    recordMaestroOrchestratorTurn({
      token,
      conversationId: orch,
      space: 'backstage',
      askedPerson: false,
      toldPerson: false,
      signal: new AbortController().signal,
    })
    const backstage = ctx()
    await expect(questionTool.execute(question, backstage)).rejects.toThrow('person_decision')
    expect(backstage.askQuestion).not.toHaveBeenCalled()
    clearMaestroOrchestratorTurn(orch, token)
    expect(maestroQuestionRefusal(orch)).toBeNull()

    declareSwarmTasks(orch, [{ key: 'api', title: 'API' }])
    expect(maestroQuestionRefusal(orch)).toBeNull()
    onSwarmDispatchStarted({
      orchestratorId: orch,
      requestKey: 'api',
      conversationId: other,
      branch: 'b',
      title: 'API',
    })
    const refusal = maestroQuestionRefusal(orch)
    expect(refusal).toContain('person_decision')
    expect(maestroQuestionRefusal(other)).toBeNull()

    const part = { type: 'tool', id: 't', toolCallId: 't', toolName: 'ask_question', input: question } as const
    expect(isRefusedMaestroQuestion({ ...part, state: { status: 'error', error: `Error: ${refusal}` } })).toBe(true)
    expect(isRefusedMaestroQuestion({ ...part, state: { status: 'completed', output: refusal! } })).toBe(true)
    expect(isRefusedMaestroQuestion({ ...part, state: { status: 'running' } })).toBe(false)
  })
})
