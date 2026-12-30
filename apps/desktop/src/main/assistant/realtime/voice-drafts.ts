import { randomUUID } from 'node:crypto'
import { ASSISTANT_VOICE_MARKER } from '../../chat/harness/assistant-role'
import type { VoiceDraft, VoiceInstruction, VoiceReceipt } from '../../../shared/voice-chat'
import { getDb, transaction } from '../../store/db'

type Destination = { conversationId: string; targetName: string }
type DraftRow = VoiceInstruction &
  Destination & {
    createdAt: number
    state: 'heard' | 'sending' | 'queued' | 'failed' | 'uncertain'
  }

const tables = ['voice_drafts', 'remote_voice_drafts'] as const
const tableFor = (conversationId: string) => (conversationId.startsWith('host:') ? tables[1] : tables[0])
const columns = 'id, conversation_id AS conversationId, target_name AS targetName, text, state, created_at AS createdAt'

/** One instance per desktop process. In-flight state is never replayed automatically after a crash. */
export class VoiceDrafts {
  private recovered = false

  constructor(private readonly changed: () => void) {}

  private db() {
    const db = getDb()
    if (!this.recovered) {
      transaction(() => {
        db.exec(`DELETE FROM voice_drafts WHERE state IN ('sending','queued') AND EXISTS (
          SELECT 1 FROM chat_messages m WHERE m.id = voice_drafts.id
            AND m.conversation_id = voice_drafts.conversation_id AND m.role = 'user'
        )`)
        for (const table of tables) {
          db.exec(`UPDATE ${table} SET state = 'uncertain' WHERE state IN ('sending','queued')`)
          db.exec(`UPDATE ${table} SET state = 'failed' WHERE state = 'heard'`)
        }
      })
      this.recovered = true
    }
    return db
  }

  list(): VoiceDraft[] {
    const rows = this.db()
      .prepare(`SELECT ${columns} FROM (
        SELECT rowid AS position, * FROM voice_drafts UNION ALL SELECT rowid AS position, * FROM remote_voice_drafts
      ) WHERE state <> 'heard' ORDER BY created_at DESC, position DESC`)
      .all() as unknown as DraftRow[]
    return rows.map(({ state, ...draft }) => ({
      ...draft,
      status: state === 'failed' || state === 'uncertain' ? state : 'pending',
    }))
  }

  get(id: string): DraftRow | undefined {
    const db = this.db()
    for (const table of tables) {
      const row = db.prepare(`SELECT ${columns} FROM ${table} WHERE id = ?`).get(id)
      if (row) return row as unknown as DraftRow
    }
  }

  private insert(destination: Destination, text: string, state: DraftRow['state']): string {
    const id = randomUUID()
    this.db()
      .prepare(
        `INSERT INTO ${tableFor(destination.conversationId)} (id, conversation_id, target_name, text, state, created_at) VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run(id, destination.conversationId, destination.targetName, text, state, Date.now())
    return id
  }

  hear(destination: Destination, text: string) {
    return this.insert(destination, text, 'heard')
  }

  /** Only unclaimed speech may be consumed by status/transfer tools or released on disconnect. */
  release(ids: string[], failed: boolean) {
    if (!ids.length) return
    const db = this.db()
    transaction(() => {
      for (const table of tables) {
        const action = failed ? `UPDATE ${table} SET state = 'failed'` : `DELETE FROM ${table}`
        const update = db.prepare(action + " WHERE id = ? AND state = 'heard'")
        for (const id of ids) update.run(id)
      }
    })
    if (failed && ids.length) this.changed()
  }

  discard(id: string) {
    const row = this.get(id)
    if (!row) return
    const deleted = this.db()
      .prepare(`DELETE FROM ${tableFor(row.conversationId)} WHERE id = ? AND state IN ('failed','uncertain')`)
      .run(id)
    if (deleted.changes) this.changed()
  }

  /** Claim once, before awaiting the host. An explicit retry replaces the old draft atomically. */
  async submit(
    ids: string[],
    destination: Destination,
    text: string,
    deliver: (instruction: VoiceInstruction) => Promise<VoiceReceipt>,
    retry = false
  ): Promise<VoiceReceipt> {
    const db = this.db()
    const rows = ids.map((id) => this.get(id))
    if (
      !ids.length ||
      new Set(ids).size !== ids.length ||
      rows.some(
        (row) =>
          !row ||
          (retry
            ? !['failed', 'uncertain'].includes(row.state)
            : row.state !== 'heard' || row.conversationId !== destination.conversationId)
      )
    )
      return { status: 'failed', error: 'draft-unavailable' }
    let id = ''
    transaction(() => {
      id = this.insert(destination, text, 'sending')
      for (const row of rows)
        if (row) db.prepare(`DELETE FROM ${tableFor(row.conversationId)} WHERE id = ?`).run(row.id)
    })
    this.changed()
    let result: VoiceReceipt
    try {
      result = await deliver({ id, text, conversationId: destination.conversationId })
    } catch {
      result = { status: 'uncertain', error: 'delivery-unconfirmed' }
    }
    const table = tableFor(destination.conversationId)
    // A queue notification may already have settled the row before the receipt arrives.
    if (result.status === 'started' || result.status === 'steered')
      db.prepare(`DELETE FROM ${table} WHERE id = ? AND state = 'sending'`).run(id)
    else db.prepare(`UPDATE ${table} SET state = ? WHERE id = ? AND state = 'sending'`).run(result.status, id)
    this.changed()
    return result
  }

  /** The provider took the input but closed without confirming it. Never resend on its behalf. */
  unconsumed(input: VoiceInstruction) {
    const text = input.text.startsWith(ASSISTANT_VOICE_MARKER + ' ')
      ? input.text.slice(ASSISTANT_VOICE_MARKER.length + 1)
      : input.text
    const result = this.db()
      .prepare(`INSERT INTO voice_drafts(id, conversation_id, target_name, text, state, created_at)
        SELECT ?, id, name, ?, 'uncertain', ? FROM conversations WHERE id = ?
        ON CONFLICT(id) DO UPDATE SET state='uncertain' WHERE voice_drafts.state='sending'`)
      .run(input.id, text, Date.now(), input.conversationId)
    if (result.changes) this.changed()
  }

  settle(id: string, status: 'started' | 'failed' | 'cancelled' | 'uncertain', remote = false) {
    const table = remote ? tables[1] : tables[0]
    const db = this.db()
    const where = " WHERE id = ? AND state IN ('queued','sending')"
    const result =
      status === 'failed' || status === 'uncertain'
        ? db.prepare(`UPDATE ${table} SET state = ?` + where).run(status, id)
        : db.prepare(`DELETE FROM ${table}` + where).run(id)
    if (result.changes) this.changed()
  }
}
