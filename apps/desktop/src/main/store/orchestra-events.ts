import type { OrchestraChangedEvent } from '../../shared/orchestra'
import { getDb } from './db'

export const MAX_DISPATCH_DEPTH = 32

let listener: ((event: OrchestraChangedEvent) => void) | undefined

export function setOrchestraListener(next: typeof listener): void {
  listener = next
}

/** Every intermediate source can itself have an open panel. Capture these before a delete cascades. */
export function orchestraRoots(id: string): string[] {
  const rows = getDb()
    .prepare(
      `WITH RECURSIVE roots(id, depth) AS (
         SELECT ?, 0
         UNION ALL
         SELECT d.source_conversation_id, r.depth + 1
         FROM roots r JOIN conversation_dispatches d ON d.conversation_id = r.id
         WHERE r.depth < ? AND d.phase NOT IN ('deleted', 'discarded')
       ) SELECT DISTINCT id FROM roots`
    )
    .all(id, MAX_DISPATCH_DEPTH)
  return rows.map((row) => String(row.id))
}

export function notifyOrchestraChanged(id: string, roots?: string[]): void {
  listener?.({ rootConversationIds: roots ?? orchestraRoots(id) })
}
