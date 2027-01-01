import { type ChatQuestion, type MessagePart, toolOutputText } from './chat'
import { isMaestroSwarmTaskRunning, type MaestroSwarmTask } from './maestro-swarm'

/**
 * Decisions a Maestro orchestrator asks of the person without blocking its turn. Each one stays pinned above the
 * composer until the person answers it or the orchestrator closes it.
 *
 * - `open`: waits for the person.
 * - `answered`: the person answered here; `deliveredMessageId` names the message that took the answer to the agent.
 * - `resolved`: the person answered in the chat and the orchestrator closed it.
 * - `withdrawn`: no longer needed.
 */
export type MaestroDecisionState = 'open' | 'answered' | 'resolved' | 'withdrawn'

export interface MaestroDecisionOption {
  label: string
  description?: string
}

/** `delegate` is "You decide": the orchestrator goes on with its own judgment. */
export type MaestroDecisionAnswer =
  { kind: 'option'; label: string } | { kind: 'text'; text: string } | { kind: 'delegate' }

export interface MaestroDecision {
  id: string
  conversationId: string
  /** Stable key the orchestrator chose; at most one open decision has it. */
  key: string
  question: string
  reason: string | null
  options: MaestroDecisionOption[]
  /** Label of the option the orchestrator recommends. */
  recommended: string | null
  /** Keys of the swarm tasks that wait for this decision. */
  blocks: string[]
  /** Grows with each update, so an answer to an older wording is refused. */
  revision: number
  state: MaestroDecisionState
  answer: MaestroDecisionAnswer | null
  /** Why it was resolved or withdrawn. */
  note: string | null
  /** Assistant message whose turn opened it. */
  sourceMessageId: string | null
  /** User message that carried the answer to the agent; null while the answer waits for a turn. */
  deliveredMessageId: string | null
  createdAt: number
  updatedAt: number
}

/** What the conversation keeps of an answered decision, on the message that delivered it. */
export interface ChatDecisionAnswer {
  decisionId: string
  key: string
  question: string
  answer: MaestroDecisionAnswer
}

export type MaestroDecisionAnswerResult =
  | { ok: true; decision: MaestroDecision }
  | { ok: false; error: 'not-found' | 'stale' | 'closed' | 'invalid'; decision: MaestroDecision | null }

export const MAESTRO_DECISION_LIMITS = {
  question: 500,
  reason: 1_000,
  optionLabel: 120,
  optionDescription: 300,
  optionsMax: 4,
  blocksMax: 50,
  note: 1_000,
  answerText: 8_000,
  /** More pinned questions than this stop being a list the person can act on. */
  openMax: 10,
} as const

/** Starts the refusal of a question that would hold the swarm, so that no card shows a question nobody was asked. */
export const MAESTRO_QUESTION_REFUSED =
  'Not asked: ask_question would hold this turn and every worker result behind it.'

/** Whether an `ask_question` call ended in that refusal. Runtimes wrap a tool's error in different ways. */
export function isRefusedMaestroQuestion(part: Extract<MessagePart, { type: 'tool' }>): boolean {
  const text =
    part.state.status === 'error'
      ? part.state.error
      : part.state.status === 'completed'
        ? toolOutputText(part.state.output)
        : ''
  return text.includes(MAESTRO_QUESTION_REFUSED)
}

const CALL_ID = /^maestro-decision:([\w-]{1,80}):(\d{1,9})$/

/**
 * A decision as the id of a question: phones, the assistant and the voice answer questions by tool call id, and the
 * revision in it refuses an answer to an older wording.
 */
export function maestroDecisionCallId(decision: Pick<MaestroDecision, 'id' | 'revision'>): string {
  return `maestro-decision:${decision.id}:${decision.revision}`
}

export function parseMaestroDecisionCallId(callId: unknown): { decisionId: string; revision: number } | null {
  const match = typeof callId === 'string' ? CALL_ID.exec(callId) : null
  return match ? { decisionId: match[1]!, revision: Number(match[2]) } : null
}

/** The same decision as a question card; the recommended option goes first, as `ask_question` orders them. */
export function maestroDecisionQuestion(decision: MaestroDecision): ChatQuestion {
  const options = [...decision.options].sort(
    (a, b) => Number(b.label === decision.recommended) - Number(a.label === decision.recommended)
  )
  return {
    header: '',
    question: decision.question,
    options: options.map((option) => ({
      label: option.label,
      ...(option.description ? { description: option.description } : {}),
    })),
  }
}

/** Answers of a question card: an option, free text, or nothing when the person skips it ("You decide"). */
export function maestroDecisionAnswerFrom(
  decision: Pick<MaestroDecision, 'options'>,
  answers: readonly (readonly string[])[]
): MaestroDecisionAnswer {
  const value = (answers[0]?.[0] ?? '').trim()
  if (!value) return { kind: 'delegate' }
  return decision.options.some((option) => option.label === value)
    ? { kind: 'option', label: value }
    : { kind: 'text', text: value.slice(0, MAESTRO_DECISION_LIMITS.answerText) }
}

export function parseMaestroDecisionAnswer(raw: unknown): MaestroDecisionAnswer | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const value = raw as Record<string, unknown>
  if (value.kind === 'delegate') return { kind: 'delegate' }
  if (value.kind === 'option' && typeof value.label === 'string' && value.label.trim())
    return { kind: 'option', label: value.label }
  if (value.kind === 'text' && typeof value.text === 'string' && value.text.trim())
    return { kind: 'text', text: value.text.trim().slice(0, MAESTRO_DECISION_LIMITS.answerText) }
  return null
}

/** Answers a stored message carries, rebuilt field by field: metadata is untrusted. */
export function parseChatDecisionAnswers(raw: unknown): ChatDecisionAnswer[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const answers = raw.slice(0, 50).flatMap((entry): ChatDecisionAnswer[] => {
    if (!entry || typeof entry !== 'object') return []
    const value = entry as Record<string, unknown>
    const answer = parseMaestroDecisionAnswer(value.answer)
    if (
      !answer ||
      typeof value.decisionId !== 'string' ||
      typeof value.key !== 'string' ||
      typeof value.question !== 'string'
    )
      return []
    return [
      {
        decisionId: value.decisionId.slice(0, 100),
        key: value.key.slice(0, 300),
        question: value.question.slice(0, MAESTRO_DECISION_LIMITS.question),
        answer,
      },
    ]
  })
  return answers.length ? answers : undefined
}

export interface MaestroDecisionImpact {
  /** Tasks that wait for the answer, directly or through a task that does. */
  blocked: MaestroSwarmTask[]
  /** Tasks that go on meanwhile. */
  continuing: number
}

/**
 * What the decision holds back, computed from the swarm rather than claimed by the model: the tasks it names, every
 * unfinished task that depends on them, and how many unfinished tasks go on.
 */
export function maestroDecisionImpact(
  decision: Pick<MaestroDecision, 'blocks'>,
  tasks: readonly MaestroSwarmTask[]
): MaestroDecisionImpact {
  const pending = tasks.filter((task) => task.phase !== 'merged' && task.phase !== 'cancelled')
  const held = new Set(decision.blocks)
  for (let grew = true; grew; ) {
    grew = false
    for (const task of pending) {
      if (held.has(task.key) || !task.dependsOn.some((key) => held.has(key))) continue
      held.add(task.key)
      grew = true
    }
  }
  return {
    blocked: pending.filter((task) => held.has(task.key)),
    continuing: pending.filter((task) => !held.has(task.key) && task.phase !== 'blocked' && task.phase !== 'failed')
      .length,
  }
}

/** Whether some worker is at work now: a question that holds the turn would hold its result too. */
export function maestroSwarmHasRunningTasks(tasks: readonly MaestroSwarmTask[]): boolean {
  return tasks.some(isMaestroSwarmTaskRunning)
}

function cell(value: string): string {
  return value.replace(/\s+/g, ' ').replace(/\\/g, '\\\\').replace(/\|/g, '\\|').trim()
}

export function describeMaestroDecisionAnswer(answer: MaestroDecisionAnswer): string {
  if (answer.kind === 'delegate') return 'the person leaves it to you: decide with your own judgment'
  return answer.kind === 'option' ? answer.label : answer.text
}

/**
 * The decisions the orchestrator must keep in mind, for the hidden state of each turn: the open ones, and those
 * answered whose answer is still on its way. Empty when there is none.
 */
export function renderMaestroDecisions(decisions: readonly MaestroDecision[]): string {
  const open = decisions.filter((decision) => decision.state === 'open')
  const answered = decisions.filter((decision) => decision.state === 'answered' && !decision.deliveredMessageId)
  const sections: string[] = []
  if (open.length)
    sections.push(
      [
        '# Decisions waiting for the person',
        '',
        'They are pinned on the person’s screen. Never ask them again or mention them as reminders. Go on with everything that does not depend on them. If the person already answered one in the chat, close it with person_decision action "resolve"; if it is no longer needed, "withdraw" it.',
        '',
        '| key | question | blocks |',
        '| --- | --- | --- |',
        ...open.map(
          (decision) =>
            `| ${cell(decision.key)} | ${cell(decision.question)} | ${cell(decision.blocks.join(', ')) || '-'} |`
        ),
      ].join('\n')
    )
  if (answered.length)
    sections.push(
      [
        '# Decisions the person answered, arriving as their next message',
        '',
        ...answered.map(
          (decision) => `- ${cell(decision.key)}: ${cell(describeMaestroDecisionAnswer(decision.answer!))}`
        ),
      ].join('\n')
    )
  return sections.join('\n\n')
}

/** What the agent reads with the answers a message carries. */
export function renderMaestroDecisionAnswers(answers: readonly ChatDecisionAnswer[]): string {
  return [
    'The person answered pinned decisions you opened with person_decision. They are closed now; do not ask them again. Act on each answer, unblock its tasks, and reply to the person in this conversation.',
    '',
    ...answers.map((entry) => `- ${entry.key} — ${entry.question} → ${describeMaestroDecisionAnswer(entry.answer)}`),
  ].join('\n')
}
