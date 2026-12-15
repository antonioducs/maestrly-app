import { getDb, transaction } from './db'
import type {
  MaestroQueueAction,
  MaestroQueueItem,
  MaestroQueuePage,
  MaestroQueueResolution,
  MaestroQueueView,
  MaestroSwarmPhase,
} from '../../shared/maestro-swarm'

const MAX_PAGE_LIMIT = 50
const PREVIEW_MAX_CHARS = 240

interface QueueCountsRow {
  pending: number
  history: number
  mergedPending: number
}

interface QueueItemRow {
  rowid: number
  messageId: string
  fromConversationId: string
  agent: string | null
  taskKey: string
  title: string
  taskPhase: MaestroSwarmPhase
  kind: 'result' | 'report'
  phase: MaestroQueueItem['phase']
  resultStatus: MaestroQueueItem['resultStatus']
  attempts: number | null
  lastAttemptAt: number | null
  createdAt: number
  updatedAt: number
  admittedAt: number | null
  turnId: string | null
  batchId: string | null
  reason: string | null
  error: string | null
  body: string
  inFlight: number | null
}

function dedupeIds(ids: readonly string[]): string[] {
  const unique: string[] = []
  const seen = new Set<string>()
  for (const id of ids) {
    if (typeof id !== 'string' || id.length === 0 || seen.has(id)) continue
    seen.add(id)
    unique.push(id)
  }
  return unique
}

function clampLimit(limit?: number): number {
  if (typeof limit !== 'number' || !Number.isFinite(limit)) return MAX_PAGE_LIMIT
  const floored = Math.floor(limit)
  if (floored < 1) return 1
  return Math.min(floored, MAX_PAGE_LIMIT)
}

function encodeCursor(view: 'queue' | 'history', ts: number, rowid: number): string {
  return `${view}:${ts}:${rowid}`
}

function decodeCursor(
  view: 'queue' | 'history',
  cursor: string | null | undefined
): { ts: number; rowid: number } | null {
  if (!cursor) return null
  const parts = cursor.split(':')
  if (parts.length !== 3 || parts[0] !== view) return null
  const ts = Number(parts[1])
  const rowid = Number(parts[2])
  if (!Number.isSafeInteger(ts) || !Number.isSafeInteger(rowid)) return null
  return { ts, rowid }
}

function formatPreview(body: string): string {
  const collapsed = body.replace(/\s+/g, ' ').trim()
  if (collapsed.length <= PREVIEW_MAX_CHARS) return collapsed
  return `${collapsed.slice(0, PREVIEW_MAX_CHARS - 1).trimEnd()}…`
}

function toQueueItem(row: QueueItemRow): MaestroQueueItem {
  return {
    messageId: row.messageId,
    fromConversationId: row.fromConversationId,
    agent: row.agent ?? '',
    taskKey: row.taskKey,
    title: row.title,
    taskPhase: row.taskPhase,
    kind: row.kind,
    phase: row.phase,
    resultStatus: row.resultStatus ?? null,
    attempts: row.attempts === null ? null : Number(row.attempts),
    lastAttemptAt: row.lastAttemptAt === null ? null : Number(row.lastAttemptAt),
    createdAt: Number(row.createdAt),
    updatedAt: Number(row.updatedAt),
    admittedAt: row.admittedAt === null ? null : Number(row.admittedAt),
    turnId: row.turnId ?? null,
    batchId: row.batchId ?? null,
    reason: row.reason ?? row.error ?? null,
    preview: formatPreview(row.body),
    inFlight: Number(row.inFlight) === 1,
  }
}

export function isMaestroQueuePaused(id: string): boolean {
  const row = getDb()
    .prepare('SELECT paused FROM maestro_queue_state WHERE orchestrator_conversation_id = ?')
    .get(id) as { paused: number } | undefined
  return row ? Number(row.paused) === 1 : false
}

export function setMaestroQueuePaused(id: string, paused: boolean): void {
  const db = getDb()
  const now = Date.now()
  if (paused) {
    db.prepare(
      `INSERT INTO maestro_queue_state (orchestrator_conversation_id, paused, updated_at)
       VALUES (?, 1, ?)
       ON CONFLICT(orchestrator_conversation_id) DO UPDATE SET
         paused = 1,
         updated_at = excluded.updated_at`
    ).run(id, now)
    return
  }
  db.prepare(
    `UPDATE maestro_queue_state
     SET paused = 0, updated_at = ?
     WHERE orchestrator_conversation_id = ?`
  ).run(now, id)
}

export function listMaestroQueue(
  id: string,
  view: MaestroQueueView,
  cursor?: string | null,
  limit?: number
): MaestroQueuePage {
  const db = getDb()
  const paused = isMaestroQueuePaused(id)
  const counts = db
    .prepare(
      `SELECT
         COALESCE(SUM(CASE WHEN pm.phase = 'queued' THEN 1 ELSE 0 END), 0) AS pending,
         COALESCE(SUM(CASE WHEN pm.phase <> 'queued' THEN 1 ELSE 0 END), 0) AS history,
         COALESCE(SUM(CASE WHEN pm.phase = 'queued' AND t.phase = 'merged' THEN 1 ELSE 0 END), 0) AS mergedPending
       FROM conversation_peer_messages pm
       INNER JOIN maestro_swarm_tasks t
         ON t.orchestrator_conversation_id = pm.to_conversation_id
        AND t.conversation_id = pm.from_conversation_id
       WHERE pm.to_conversation_id = ?
         AND pm.kind IN ('result', 'report')`
    )
    .get(id) as unknown as QueueCountsRow | undefined

  const pending = Number(counts?.pending ?? 0)
  const history = Number(counts?.history ?? 0)
  const mergedPending = Number(counts?.mergedPending ?? 0)

  if (view === 'summary') {
    return {
      items: [],
      nextCursor: null,
      paused,
      pending,
      history,
      mergedPending,
    }
  }

  const pageSize = clampLimit(limit)
  const decoded = decodeCursor(view, cursor)
  const isQueue = view === 'queue'
  const phaseFilter = isQueue ? "pm.phase = 'queued'" : "pm.phase <> 'queued'"
  const cursorPredicate = decoded
    ? isQueue
      ? 'AND (pm.created_at > ? OR (pm.created_at = ? AND pm.rowid > ?))'
      : 'AND (pm.updated_at < ? OR (pm.updated_at = ? AND pm.rowid < ?))'
    : ''
  const orderBy = isQueue ? 'ORDER BY pm.created_at ASC, pm.rowid ASC' : 'ORDER BY pm.updated_at DESC, pm.rowid DESC'

  const params: Array<string | number> = [id]
  if (decoded) {
    params.push(decoded.ts, decoded.ts, decoded.rowid)
  }
  params.push(pageSize + 1)

  const rows = db
    .prepare(
      `SELECT
         pm.rowid AS rowid,
         pm.message_id AS messageId,
         pm.from_conversation_id AS fromConversationId,
         t.resource_id AS agent,
         t.task_key AS taskKey,
         t.title AS title,
         t.phase AS taskPhase,
         pm.kind AS kind,
         pm.phase AS phase,
         pm.result_status AS resultStatus,
         m.attempts AS attempts,
         m.last_attempt_at AS lastAttemptAt,
         pm.created_at AS createdAt,
         pm.updated_at AS updatedAt,
         m.admitted_at AS admittedAt,
         m.turn_id AS turnId,
         m.batch_id AS batchId,
         m.reason AS reason,
         pm.error AS error,
         pm.body AS body,
         m.in_flight AS inFlight
       FROM conversation_peer_messages pm
       INNER JOIN maestro_swarm_tasks t
         ON t.orchestrator_conversation_id = pm.to_conversation_id
        AND t.conversation_id = pm.from_conversation_id
       LEFT JOIN maestro_queue_metadata m
         ON m.message_id = pm.message_id
       WHERE pm.to_conversation_id = ?
         AND pm.kind IN ('result', 'report')
         AND ${phaseFilter}
         ${cursorPredicate}
       ${orderBy}
       LIMIT ?`
    )
    .all(...params) as unknown as QueueItemRow[]

  const hasMore = rows.length > pageSize
  const pageRows = hasMore ? rows.slice(0, pageSize) : rows
  const lastRow = hasMore ? pageRows[pageRows.length - 1] : undefined
  const nextCursor = lastRow
    ? encodeCursor(view, Number(isQueue ? lastRow.createdAt : lastRow.updatedAt), Number(lastRow.rowid))
    : null

  return {
    items: pageRows.map(toQueueItem),
    nextCursor,
    paused,
    pending,
    history,
    mergedPending,
  }
}

export function resolveMaestroReturns(
  id: string,
  messageIds: string[],
  action: MaestroQueueAction
): MaestroQueueResolution {
  const uniqueIds = dedupeIds(messageIds)
  if (uniqueIds.length === 0) return { resolved: [], unavailable: [] }

  const targetPhase = action === 'cancel' ? 'cancelled' : 'dismissed'
  const resolved: string[] = []
  const unavailable: string[] = []
  const db = getDb()
  const now = Date.now()

  const update = db.prepare(
    `UPDATE conversation_peer_messages
     SET phase = ?, updated_at = ?
     WHERE message_id = ?
       AND to_conversation_id = ?
       AND kind IN ('result', 'report')
       AND phase = 'queued'
       AND EXISTS (
         SELECT 1 FROM maestro_swarm_tasks t
         WHERE t.orchestrator_conversation_id = conversation_peer_messages.to_conversation_id
           AND t.conversation_id = conversation_peer_messages.from_conversation_id
           AND (? = 'cancel' OR t.phase = 'merged')
       )
       AND NOT EXISTS (
         SELECT 1 FROM maestro_queue_metadata m
         WHERE m.message_id = conversation_peer_messages.message_id
           AND m.in_flight = 1
       )`
  )

  transaction(() => {
    for (const messageId of uniqueIds) {
      const result = update.run(targetPhase, now, messageId, id, action)
      if (Number(result.changes) > 0) {
        resolved.push(messageId)
      } else {
        unavailable.push(messageId)
      }
    }
  })

  return { resolved, unavailable }
}

export function beginMaestroAttempt(ids: string[], batchId: string | null): void {
  const uniqueIds = dedupeIds(ids)
  if (uniqueIds.length === 0) return
  const db = getDb()
  const now = Date.now()
  const stmt = db.prepare(
    `INSERT INTO maestro_queue_metadata (
       message_id, attempts, last_attempt_at, admitted_at, turn_id, batch_id, reason, in_flight, updated_at
     )
     SELECT pm.message_id, 1, ?, NULL, NULL, ?, NULL, 1, ?
     FROM conversation_peer_messages pm
     WHERE pm.message_id = ? AND pm.phase = 'queued'
     ON CONFLICT(message_id) DO UPDATE SET
       attempts = COALESCE(maestro_queue_metadata.attempts, 0) + 1,
       last_attempt_at = excluded.last_attempt_at,
       batch_id = excluded.batch_id,
       in_flight = 1,
       updated_at = excluded.updated_at`
  )

  transaction(() => {
    for (const messageId of uniqueIds) {
      stmt.run(now, batchId, now, messageId)
    }
  })
}

export function finishMaestroAttempt(ids: string[], reason: string | null): void {
  const uniqueIds = dedupeIds(ids)
  if (uniqueIds.length === 0) return
  const db = getDb()
  const now = Date.now()
  const upsertWithReason = db.prepare(
    `INSERT INTO maestro_queue_metadata (
       message_id, attempts, last_attempt_at, admitted_at, turn_id, batch_id, reason, in_flight, updated_at
     )
     SELECT pm.message_id, NULL, NULL, NULL, NULL, NULL, ?, 0, ?
     FROM conversation_peer_messages pm
     WHERE pm.message_id = ?
     ON CONFLICT(message_id) DO UPDATE SET
       in_flight = 0,
       batch_id = NULL,
       reason = excluded.reason,
       updated_at = excluded.updated_at`
  )
  const releaseOnly = db.prepare(
    `UPDATE maestro_queue_metadata
     SET in_flight = 0, reason = NULL, updated_at = ?
     WHERE message_id = ?`
  )

  transaction(() => {
    for (const messageId of uniqueIds) {
      if (reason === null) {
        releaseOnly.run(now, messageId)
      } else {
        upsertWithReason.run(reason, now, messageId)
      }
    }
  })
}

export function admitMaestroReturns(ids: string[], turnId: string): void {
  const uniqueIds = dedupeIds(ids)
  if (uniqueIds.length === 0) return
  const db = getDb()
  const now = Date.now()
  const updateMessage = db.prepare(
    `UPDATE conversation_peer_messages
     SET phase = 'delivered', error = NULL, updated_at = ?
     WHERE message_id = ? AND phase = 'queued'`
  )
  const upsertMetadata = db.prepare(
    `INSERT INTO maestro_queue_metadata (
       message_id, attempts, last_attempt_at, admitted_at, turn_id, batch_id, reason, in_flight, updated_at
     )
     VALUES (?, NULL, NULL, ?, ?, NULL, NULL, 0, ?)
     ON CONFLICT(message_id) DO UPDATE SET
       admitted_at = excluded.admitted_at,
       turn_id = excluded.turn_id,
       reason = NULL,
       in_flight = 0,
       updated_at = excluded.updated_at`
  )

  transaction(() => {
    for (const messageId of uniqueIds) {
      const changed = updateMessage.run(now, messageId)
      if (Number(changed.changes) === 0) continue
      upsertMetadata.run(messageId, now, turnId, now)
    }
  })
}

export function recoverMaestroAttempts(): void {
  getDb()
    .prepare(
      `UPDATE maestro_queue_metadata
       SET in_flight = 0, updated_at = ?
       WHERE in_flight = 1 AND admitted_at IS NULL`
    )
    .run(Date.now())
}
