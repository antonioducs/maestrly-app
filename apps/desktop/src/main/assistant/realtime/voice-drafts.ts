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
        db.exec("UPDATE voice_drafts SET state = 'uncertain' WHERE state IN ('sending','queued')")
        db.exec("UPDATE voice_drafts SET state = 'failed' WHERE state = 'heard'")
      })
      this.recovered = true
    }
    return db
  }

  list(): VoiceDraft[] {
    const rows = this.db()
      .prepare(`SELECT ${columns} FROM voice_drafts WHERE state <> 'heard' ORDER BY created_at DESC, rowid DESC`)
      .all() as unknown as DraftRow[]
    return rows.map(({ state, ...draft }) => ({
      ...draft,
      status: state === 'failed' || state === 'uncertain' ? state : 'pending',
    }))
  }

  get(id: string): DraftRow | undefined {
    return this.db().prepare(`SELECT ${columns} FROM voice_drafts WHERE id = ?`).get(id) as DraftRow | undefined
  }

  private insert(destination: Destination, text: string, state: DraftRow['state']): string {
    const id = randomUUID()
    this.db()
      .prepare(
        'INSERT INTO voice_drafts (id, conversation_id, target_name, text, state, created_at) VALUES (?, ?, ?, ?, ?, ?)'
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
    const update = db.prepare(
      (failed ? "UPDATE voice_drafts SET state = 'failed'" : 'DELETE FROM voice_drafts') +
        " WHERE id = ? AND state = 'heard'"
    )
    transaction(() => {
      for (const id of ids) update.run(id)
    })
    if (failed && ids.length) this.changed()
  }

  discard(id: string) {
    const deleted = this.db()
      .prepare("DELETE FROM voice_drafts WHERE id = ? AND state IN ('failed','uncertain')")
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
      for (const old of ids) db.prepare('DELETE FROM voice_drafts WHERE id = ?').run(old)
    })
    this.changed()
    let result: VoiceReceipt
    try {
      result = await deliver({ id, text, conversationId: destination.conversationId })
    } catch {
      result = { status: 'uncertain', error: 'delivery-unconfirmed' }
    }
    // A queue notification may already have settled the row before the receipt arrives.
    if (result.status === 'started' || result.status === 'steered')
      db.prepare("DELETE FROM voice_drafts WHERE id = ? AND state = 'sending'").run(id)
    else db.prepare("UPDATE voice_drafts SET state = ? WHERE id = ? AND state = 'sending'").run(result.status, id)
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

  settle(id: string, status: 'started' | 'failed' | 'cancelled') {
    const action = status === 'failed' ? "UPDATE voice_drafts SET state = 'failed'" : 'DELETE FROM voice_drafts'
    if (
      this.db()
        .prepare(action + " WHERE id = ? AND state IN ('queued','sending')")
        .run(id).changes
    )
      this.changed()
  }
}
