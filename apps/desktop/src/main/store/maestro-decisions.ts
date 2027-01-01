import { getDb, transaction } from './db'
import {
  parseMaestroDecisionAnswer,
  type MaestroDecision,
  type MaestroDecisionAnswer,
  type MaestroDecisionOption,
  type MaestroDecisionState,
} from '../../shared/maestro-decisions'

interface Row {
  id: string
  conversationId: string
  key: string
  question: string
  reason: string | null
  optionsJson: string
  recommended: string | null
  blocksJson: string
  revision: number
  state: MaestroDecisionState
  answerJson: string | null
  note: string | null
  sourceMessageId: string | null
  deliveredMessageId: string | null
  createdAt: number
  updatedAt: number
}

const COLUMNS = `decision_id AS id,
  conversation_id AS conversationId,
  decision_key AS key,
  question,
  reason,
  options_json AS optionsJson,
  recommended,
  blocks_json AS blocksJson,
  revision,
  state,
  answer_json AS answerJson,
  note,
  source_message_id AS sourceMessageId,
  delivered_message_id AS deliveredMessageId,
  created_at AS createdAt,
  updated_at AS updatedAt`

function parseJson(raw: string | null): unknown {
  if (raw === null) return null
  try {
    return JSON.parse(raw)
  } catch {
    return null
  }
}

function parseOptions(raw: string): MaestroDecisionOption[] {
  const parsed = parseJson(raw)
  if (!Array.isArray(parsed)) return []
  return parsed.flatMap((entry): MaestroDecisionOption[] => {
    const value = entry as { label?: unknown; description?: unknown } | null
    if (!value || typeof value.label !== 'string' || !value.label) return []
    return [
      { label: value.label, ...(typeof value.description === 'string' ? { description: value.description } : {}) },
    ]
  })
}

function fromRow(row: Row): MaestroDecision {
  const blocks = parseJson(row.blocksJson)
  return {
    id: row.id,
    conversationId: row.conversationId,
    key: row.key,
    question: row.question,
    reason: row.reason,
    options: parseOptions(row.optionsJson),
    recommended: row.recommended,
    blocks: Array.isArray(blocks) ? blocks.filter((value): value is string => typeof value === 'string') : [],
    revision: Number(row.revision),
    state: row.state,
    // An unreadable answer must not disappear: the agent gets its own judgment back instead of waiting forever.
    answer:
      row.state === 'answered' ? (parseMaestroDecisionAnswer(parseJson(row.answerJson)) ?? { kind: 'delegate' }) : null,
    note: row.note,
    sourceMessageId: row.sourceMessageId,
    deliveredMessageId: row.deliveredMessageId,
    createdAt: Number(row.createdAt),
    updatedAt: Number(row.updatedAt),
  }
}

/** Open decisions, and answered ones whose answer no turn carried yet: what the person's screen keeps pinned. */
const PENDING_SQL = `(state = 'open' OR (state = 'answered' AND delivered_message_id IS NULL))`

export function getMaestroDecision(id: string): MaestroDecision | null {
  const row = getDb().prepare(`SELECT ${COLUMNS} FROM maestro_decisions WHERE decision_id = ?`).get(id) as unknown as
    | Row
    | undefined
  return row ? fromRow(row) : null
}

/** The open decision with this key, or the newest one that had it. */
export function findMaestroDecisionByKey(conversationId: string, key: string): MaestroDecision | null {
  const row = getDb()
    .prepare(
      `SELECT ${COLUMNS} FROM maestro_decisions WHERE conversation_id = ? AND decision_key = ?
       ORDER BY state = 'open' DESC, created_at DESC, rowid DESC LIMIT 1`
    )
    .get(conversationId, key) as unknown as Row | undefined
  return row ? fromRow(row) : null
}

/** Oldest first. */
export function listPendingMaestroDecisions(conversationId: string): MaestroDecision[] {
  return (
    getDb()
      .prepare(
        `SELECT ${COLUMNS} FROM maestro_decisions WHERE conversation_id = ? AND ${PENDING_SQL}
         ORDER BY created_at ASC, rowid ASC`
      )
      .all(conversationId) as unknown as Row[]
  ).map(fromRow)
}

/** Answers no turn carried yet, in the order they were given. */
export function listUndeliveredMaestroAnswers(conversationId: string): MaestroDecision[] {
  return (
    getDb()
      .prepare(
        `SELECT ${COLUMNS} FROM maestro_decisions
         WHERE conversation_id = ? AND state = 'answered' AND delivered_message_id IS NULL
         ORDER BY updated_at ASC, rowid ASC`
      )
      .all(conversationId) as unknown as Row[]
  ).map(fromRow)
}

export function countOpenMaestroDecisions(conversationId: string): number {
  const row = getDb()
    .prepare(`SELECT COUNT(*) AS n FROM maestro_decisions WHERE conversation_id = ? AND state = 'open'`)
    .get(conversationId) as { n: number }
  return Number(row.n)
}

/** Conversations outside the archive with a decision that waits for the person. */
export function conversationsWithOpenMaestroDecisions(): string[] {
  return (
    getDb()
      .prepare(
        `SELECT DISTINCT d.conversation_id AS id FROM maestro_decisions d
         JOIN conversations c ON c.id = d.conversation_id
         WHERE d.state = 'open' AND c.archived = 0`
      )
      .all() as Array<{ id: string }>
  ).map((row) => row.id)
}

/** Conversations outside the archive with an answer that still waits for a turn. */
export function conversationsWithUndeliveredMaestroAnswers(): string[] {
  return (
    getDb()
      .prepare(
        `SELECT DISTINCT d.conversation_id AS id FROM maestro_decisions d
         JOIN conversations c ON c.id = d.conversation_id
         WHERE d.state = 'answered' AND d.delivered_message_id IS NULL AND c.archived = 0`
      )
      .all() as Array<{ id: string }>
  ).map((row) => row.id)
}

export function insertMaestroDecision(
  decision: Omit<MaestroDecision, 'revision' | 'state' | 'answer' | 'note' | 'deliveredMessageId' | 'updatedAt'>
): MaestroDecision {
  getDb()
    .prepare(
      `INSERT INTO maestro_decisions
         (decision_id, conversation_id, decision_key, question, reason, options_json, recommended, blocks_json,
          revision, state, source_message_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, 'open', ?, ?, ?)`
    )
    .run(
      decision.id,
      decision.conversationId,
      decision.key,
      decision.question,
      decision.reason,
      JSON.stringify(decision.options),
      decision.recommended,
      JSON.stringify(decision.blocks),
      decision.sourceMessageId,
      decision.createdAt,
      decision.createdAt
    )
  return getMaestroDecision(decision.id)!
}

/** Rewrites an open decision under a new revision; null when the person or the agent closed it meanwhile. */
export function updateOpenMaestroDecision(
  id: string,
  next: Pick<MaestroDecision, 'question' | 'reason' | 'options' | 'recommended' | 'blocks'>
): MaestroDecision | null {
  const changed = getDb()
    .prepare(
      `UPDATE maestro_decisions
       SET question = ?, reason = ?, options_json = ?, recommended = ?, blocks_json = ?, revision = revision + 1,
           updated_at = ?
       WHERE decision_id = ? AND state = 'open'`
    )
    .run(
      next.question,
      next.reason,
      JSON.stringify(next.options),
      next.recommended,
      JSON.stringify(next.blocks),
      Date.now(),
      id
    ).changes
  return changed === 1 ? getMaestroDecision(id) : null
}

/** Records the person's answer. First write wins: false when the decision changed or closed in the meantime. */
export function answerOpenMaestroDecision(id: string, revision: number, answer: MaestroDecisionAnswer): boolean {
  return (
    getDb()
      .prepare(
        `UPDATE maestro_decisions SET state = 'answered', answer_json = ?, updated_at = ?
         WHERE decision_id = ? AND revision = ? AND state = 'open'`
      )
      .run(JSON.stringify(answer), Date.now(), id, revision).changes === 1
  )
}

/** Closes an open decision from the agent's side; false when the person answered first. */
export function closeOpenMaestroDecision(id: string, state: 'resolved' | 'withdrawn', note: string | null): boolean {
  return (
    getDb()
      .prepare(
        `UPDATE maestro_decisions SET state = ?, note = ?, updated_at = ? WHERE decision_id = ? AND state = 'open'`
      )
      .run(state, note, Date.now(), id).changes === 1
  )
}

/** Call in the transaction that stores the message: an answer is delivered exactly when its message exists. */
export function markMaestroAnswersDelivered(ids: readonly string[], messageId: string): void {
  const mark = getDb().prepare(
    `UPDATE maestro_decisions SET delivered_message_id = ?, updated_at = ?
     WHERE decision_id = ? AND state = 'answered' AND delivered_message_id IS NULL`
  )
  const now = Date.now()
  for (const id of ids) mark.run(messageId, now, id)
}

/** Withdraws everything the person's screen still has pinned in a conversation; true when something was. */
export function withdrawPendingMaestroDecisions(conversationId: string, note: string): boolean {
  return (
    Number(
      getDb()
        .prepare(
          `UPDATE maestro_decisions SET state = 'withdrawn', note = ?, updated_at = ?
           WHERE conversation_id = ? AND ${PENDING_SQL}`
        )
        .run(note, Date.now(), conversationId).changes
    ) > 0
  )
}

/**
 * Settles decisions before the messages from `fromSeq` on are removed by an edit: what was asked there is withdrawn,
 * and an answer whose message goes away waits for a turn again. Call before the removal; true when something changed.
 */
export function settleMaestroDecisionsForCut(conversationId: string, fromSeq: number, note: string): boolean {
  let changed = 0
  transaction(() => {
    const db = getDb()
    const now = Date.now()
    const removed = 'SELECT id FROM chat_messages WHERE conversation_id = ? AND seq >= ?'
    changed += Number(
      db
        .prepare(
          `UPDATE maestro_decisions SET state = 'withdrawn', note = ?, updated_at = ?
           WHERE conversation_id = ? AND ${PENDING_SQL} AND source_message_id IN (${removed})`
        )
        .run(note, now, conversationId, conversationId, fromSeq).changes
    )
    changed += Number(
      db
        .prepare(
          `UPDATE maestro_decisions SET delivered_message_id = NULL, updated_at = ?
           WHERE conversation_id = ? AND state = 'answered' AND delivered_message_id IN (${removed})
             AND (source_message_id IS NULL OR source_message_id NOT IN (${removed}))`
        )
        .run(now, conversationId, conversationId, fromSeq, conversationId, fromSeq).changes
    )
  })
  return changed > 0
}
