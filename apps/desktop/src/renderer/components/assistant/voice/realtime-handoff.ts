import type { RealtimeHistory, ServerEvent } from './realtime-protocol'

type Send = (event: Record<string, unknown>) => void
type Session = { instructions: string; tools: unknown[] }

/** Realtime acknowledges deletions by item ID and updates with the effective session. */
export class RealtimeHandoff {
  private readonly deleting = new Set<string>()
  private readonly operations = new Map<string, string | undefined>()
  private cancelled = false
  private cleared = false
  private updating = false
  private readonly ready = Promise.withResolvers<boolean>()

  constructor(
    private readonly send: Send,
    private readonly session: Session
  ) {}

  private issue = (event: Record<string, unknown>) => {
    const event_id = `proposal_${crypto.randomUUID()}`
    const item =
      event.type === 'conversation.item.delete' && typeof event.item_id === 'string' ? event.item_id : undefined
    this.operations.set(event_id, item)
    if (item) this.deleting.add(item)
    this.send({ ...event, event_id })
  }

  async install(history: RealtimeHistory) {
    const timer = setTimeout(() => this.cancel(), 5000)
    try {
      history.reset(this.issue)
      this.issue({ type: 'input_audio_buffer.clear' })
      return await this.ready.promise
    } finally {
      clearTimeout(timer)
    }
  }

  cancel() {
    this.cancelled = true
    this.ready.resolve(false)
  }

  accept(event: ServerEvent, history: RealtimeHistory) {
    if (event.type === 'error') {
      const operation = event.error?.event_id
      if (operation && !this.operations.has(operation)) return false
      const item = operation && this.operations.get(operation)
      const code = event.error?.code
      // A lost acknowledgement can leave an already-deleted item in our retry set.
      if (!item || (code !== 'item_not_found' && code !== 'conversation_item_not_found')) {
        this.cancel()
        return true
      }
      this.deleting.delete(item)
      history.deleted(item)
    }
    if (this.cancelled) return false
    if (event.type === 'session.updated' && this.updating) {
      const actual = event.session
      if (actual?.instructions === this.session.instructions && Array.isArray(actual.tools)) {
        const names = (tools: unknown[]) => tools.map((tool) => (tool as { name?: string } | null)?.name).sort()
        this.ready.resolve(JSON.stringify(names(actual.tools)) === JSON.stringify(names(this.session.tools)))
      }
      return true
    }
    if (event.type === 'input_audio_buffer.cleared') this.cleared = true
    if (event.type === 'conversation.item.deleted') this.deleting.delete(event.item_id ?? event.item?.id ?? '')
    if (this.cleared && !this.deleting.size && !this.updating) {
      this.updating = true
      try {
        this.issue({ type: 'session.update', session: this.session })
      } catch {
        this.cancel()
      }
    }
    return event.type === 'error'
  }

  restore(previous: Session) {
    if (!this.updating) return
    // Even a lost acknowledgement may have applied the update. Restore in data-channel order.
    this.send({ type: 'session.update', session: previous })
  }
}
