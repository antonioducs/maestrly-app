/**
 * Decisions a Maestro orchestrator asks of the person without stopping: opening, changing and closing them, the
 * person's answer, and who hears about each. Delivering an answer to the agent is the chat service's job.
 */
import { EventEmitter } from 'node:events'
import { randomUUID } from 'node:crypto'
import {
  MAESTRO_DECISION_LIMITS,
  MAESTRO_QUESTION_REFUSED,
  maestroSwarmHasRunningTasks,
  parseMaestroDecisionAnswer,
  type MaestroDecision,
  type MaestroDecisionAnswerResult,
  type MaestroDecisionOption,
} from '../../shared/maestro-decisions'
import { getConversation, transaction } from '../store'
import {
  answerOpenMaestroDecision,
  closeOpenMaestroDecision,
  countOpenMaestroDecisions,
  findMaestroDecisionByKey,
  getMaestroDecision,
  insertMaestroDecision,
  listPendingMaestroDecisions,
  settleMaestroDecisionsForCut,
  updateOpenMaestroDecision,
  withdrawPendingMaestroDecisions,
} from '../store/maestro-decisions'
import { listMaestroSwarmTasks } from '../store/maestro-swarm'
import { currentMaestroOrchestratorTurn } from './maestro-orchestrator-turn'

export interface MaestroDecisionEvent {
  conversationId: string
  decisionId?: string
}

/**
 * `asked`: a decision was opened and needs the person now (same shape as the question broker's event).
 * `changed`: the pinned decisions of a conversation changed in any way.
 */
export const maestroDecisionEvents = new EventEmitter()

function emit(event: 'asked' | 'changed', payload: MaestroDecisionEvent): void {
  try {
    maestroDecisionEvents.emit(event, payload)
  } catch {
    // A failing observer must never undo a recorded decision.
  }
}

export function notifyMaestroDecisionsChanged(conversationId: string): void {
  emit('changed', { conversationId })
}

export interface MaestroDecisionDraft {
  key: string
  question?: string
  reason?: string
  options?: MaestroDecisionOption[]
  recommended?: string
  blocks?: string[]
}

export type MaestroDecisionChange =
  | { ok: true; decision: MaestroDecision; created?: true; unchanged?: true }
  /** The person answered before the agent's change: first write wins, and the agent learns the answer. */
  | { ok: false; error: string; answered?: MaestroDecision }

const normalized = (value: string) => value.replace(/\s+/g, ' ').trim()

type Content = Pick<MaestroDecision, 'question' | 'reason' | 'options' | 'recommended' | 'blocks'>

function contentOf(
  conversationId: string,
  draft: MaestroDecisionDraft,
  current?: MaestroDecision
): { ok: true; content: Content } | { ok: false; error: string } {
  const question = normalized(draft.question ?? current?.question ?? '')
  if (!question) return { ok: false, error: 'question is required.' }
  const options = draft.options
    ? draft.options.map((option) => ({
        label: normalized(option.label),
        ...(option.description?.trim() ? { description: normalized(option.description) } : {}),
      }))
    : (current?.options ?? [])
  if (options.some((option) => !option.label) || new Set(options.map((option) => option.label)).size !== options.length)
    return { ok: false, error: 'Each option needs its own non-empty label.' }
  if (options.length === 1) return { ok: false, error: 'Offer at least two options, or none for a free-text answer.' }
  const recommended =
    draft.recommended !== undefined
      ? normalized(draft.recommended) || null
      : options.some((option) => option.label === current?.recommended)
        ? current!.recommended
        : null
  if (recommended && !options.some((option) => option.label === recommended))
    return { ok: false, error: 'recommended must be the label of one of the options.' }
  const blocks = draft.blocks
    ? [...new Set(draft.blocks.map((key) => key.trim()).filter(Boolean))]
    : (current?.blocks ?? [])
  if (draft.blocks) {
    const known = new Set(listMaestroSwarmTasks(conversationId).map((task) => task.key))
    const unknown = blocks.filter((key) => !known.has(key))
    if (unknown.length)
      return {
        ok: false,
        error: `blocks has task keys that are not in the swarm: ${unknown.join(', ')}. Use keys declared with swarm_update.`,
      }
  }
  const reason = draft.reason !== undefined ? normalized(draft.reason) || null : (current?.reason ?? null)
  return { ok: true, content: { question, reason, options, recommended, blocks } }
}

const sameContent = (a: Content, b: Content) =>
  JSON.stringify([a.question, a.reason, a.options, a.recommended, a.blocks]) ===
  JSON.stringify([b.question, b.reason, b.options, b.recommended, b.blocks])

const answeredFirst = (decision: MaestroDecision): MaestroDecisionChange => ({
  ok: false,
  error: 'The person already answered this decision.',
  answered: decision,
})

export function openMaestroDecision(
  conversationId: string,
  draft: MaestroDecisionDraft,
  sourceMessageId: string | null
): MaestroDecisionChange {
  let result!: MaestroDecisionChange
  transaction(() => {
    const existing = findMaestroDecisionByKey(conversationId, draft.key)
    // Its answer is on the way: asking again would pin what the person just settled.
    if (existing?.state === 'answered' && !existing.deliveredMessageId) {
      result = answeredFirst(existing)
      return
    }
    const built = contentOf(conversationId, draft)
    if (!built.ok) {
      result = built
      return
    }
    if (existing?.state === 'open') {
      result = sameContent(existing, built.content)
        ? { ok: true, decision: existing, unchanged: true }
        : { ok: false, error: `"${draft.key}" is already pinned for the person. Use action "update" to change it.` }
      return
    }
    const open = listPendingMaestroDecisions(conversationId).filter((decision) => decision.state === 'open')
    const repeated = open.find((decision) => decision.question.toLowerCase() === built.content.question.toLowerCase())
    if (repeated) {
      result = { ok: false, error: `The same question is already pinned as "${repeated.key}". Do not ask it again.` }
      return
    }
    if (open.length >= MAESTRO_DECISION_LIMITS.openMax) {
      result = {
        ok: false,
        error: `${open.length} decisions are already waiting. Withdraw or merge some before asking for more.`,
      }
      return
    }
    result = {
      ok: true,
      created: true,
      decision: insertMaestroDecision({
        id: randomUUID(),
        conversationId,
        key: draft.key,
        ...built.content,
        sourceMessageId,
        createdAt: Date.now(),
      }),
    }
  })
  if (result.ok && result.created) {
    const turn = currentMaestroOrchestratorTurn(conversationId)
    if (turn) turn.askedPerson = true
    emit('changed', { conversationId })
    emit('asked', { conversationId, decisionId: result.decision.id })
  }
  return result
}

/** The open decision a change is about, or why there is none. */
function openDecision(conversationId: string, key: string): MaestroDecisionChange {
  const existing = findMaestroDecisionByKey(conversationId, key)
  if (!existing) return { ok: false, error: `No decision has the key "${key}".` }
  if (existing.state === 'open') return { ok: true, decision: existing }
  return existing.state === 'answered'
    ? answeredFirst(existing)
    : { ok: false, error: `"${key}" is already ${existing.state}.` }
}

export function updateMaestroDecision(conversationId: string, draft: MaestroDecisionDraft): MaestroDecisionChange {
  const target = openDecision(conversationId, draft.key)
  if (!target.ok) return target
  const built = contentOf(conversationId, draft, target.decision)
  if (!built.ok) return built
  if (sameContent(target.decision, built.content)) return { ok: true, decision: target.decision, unchanged: true }
  const updated = updateOpenMaestroDecision(target.decision.id, built.content)
  if (!updated) return openDecision(conversationId, draft.key)
  emit('changed', { conversationId })
  return { ok: true, decision: updated }
}

export function closeMaestroDecision(
  conversationId: string,
  key: string,
  state: 'resolved' | 'withdrawn',
  note: string | null
): MaestroDecisionChange {
  const target = openDecision(conversationId, key)
  if (!target.ok) return target
  if (!closeOpenMaestroDecision(target.decision.id, state, note)) return openDecision(conversationId, key)
  emit('changed', { conversationId })
  return { ok: true, decision: getMaestroDecision(target.decision.id)! }
}

/**
 * Records the person's answer. It is durable before anything tries to deliver it. An answer to an older wording, or to
 * a decision the agent closed meanwhile, is refused with the current state.
 */
export function recordMaestroDecisionAnswer(input: {
  decisionId: string
  revision: number
  answer: unknown
  conversationId?: string
}): MaestroDecisionAnswerResult {
  const current = getMaestroDecision(input.decisionId)
  if (!current || (input.conversationId !== undefined && current.conversationId !== input.conversationId))
    return { ok: false, error: 'not-found', decision: null }
  const answer = parseMaestroDecisionAnswer(input.answer)
  if (!answer || (answer.kind === 'option' && !current.options.some((option) => option.label === answer.label)))
    return {
      ok: false,
      error: current.state !== 'open' ? 'closed' : current.revision !== input.revision ? 'stale' : 'invalid',
      decision: current,
    }
  const answered = answerOpenMaestroDecision(current.id, input.revision, answer)
  const decision = getMaestroDecision(current.id)
  if (!answered)
    return { ok: false, error: decision?.state === 'open' ? 'stale' : decision ? 'closed' : 'not-found', decision }
  emit('changed', { conversationId: current.conversationId })
  return { ok: true, decision: decision! }
}

export function hasOpenMaestroDecision(conversationId: string): boolean {
  return countOpenMaestroDecisions(conversationId) > 0
}

/** The person cleared the conversation or left Maestro: nothing stays pinned. */
export function withdrawMaestroDecisions(conversationId: string, note: string): void {
  if (withdrawPendingMaestroDecisions(conversationId, note)) emit('changed', { conversationId })
}

/** Call before an edit removes the messages from `fromSeq` on. */
export function settleMaestroDecisionsBeforeCut(conversationId: string, fromSeq: number): void {
  if (settleMaestroDecisionsForCut(conversationId, fromSeq, 'message-edited')) emit('changed', { conversationId })
}

/**
 * Why a question that holds the turn is refused here, or null. While workers run, or in a turn one of them woke, the
 * turn must go on: a held turn would hold every result behind it, and the question would be lost among them.
 */
export function maestroQuestionRefusal(conversationId: string): string | null {
  if (getConversation(conversationId)?.experience !== 'maestro') return null
  const backstage = currentMaestroOrchestratorTurn(conversationId)?.space === 'backstage'
  if (!backstage && !maestroSwarmHasRunningTasks(listMaestroSwarmTasks(conversationId))) return null
  return (
    `${MAESTRO_QUESTION_REFUSED} Pin the decision ` +
    'with person_decision (action "open") instead, and go on with everything that does not depend on it.'
  )
}
