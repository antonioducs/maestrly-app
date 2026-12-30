/**
 * The voice messages whose delivery nobody confirmed, for the recovery list. The main process keeps them; this holds
 * what the person is doing with them: the edited text, a send under way, and how the last one went. Without React.
 */
import type { VoiceDraft, VoiceReceipt } from '../../../../shared/voice-chat'

export interface VoiceDraftView extends VoiceDraft {
  /** The person's text for it, edited or not. */
  text: string
  /** A send or a discard of this one is under way: nothing else may be done with it. */
  busy: boolean
}

export interface VoiceDraftDestination {
  conversationId: string
  name: string
}

/** How the last action went, said aloud by screen readers. */
export interface VoiceDraftOutcome {
  status: VoiceReceipt['status'] | 'discard-failed'
  name: string
}

export interface VoiceDraftsState {
  drafts: VoiceDraftView[]
  outcome: VoiceDraftOutcome | null
}

export interface VoiceDraftsApi {
  assistantVoiceDrafts(): Promise<VoiceDraft[]>
  assistantVoiceRetry(id: string, text: string, conversationId?: string): Promise<VoiceReceipt>
  assistantVoiceDiscard(id: string): Promise<void>
}

export interface VoiceDraftsStore {
  snapshot(): VoiceDraftsState
  subscribe(listener: () => void): () => void
  load(): Promise<void>
  edit(id: string, text: string): void
  /** Sends one again, to its own conversation or to another; false when it cannot be sent now. */
  retry(id: string, destination?: VoiceDraftDestination): Promise<boolean>
  discard(id: string): Promise<boolean>
  clearOutcome(): void
}

const ATTENTION: ReadonlySet<VoiceDraft['status']> = new Set(['failed', 'uncertain'])

/** A failed or unconfirmed message waits for the person; a pending one is on its way. */
export const needsAttention = (draft: VoiceDraft): boolean => ATTENTION.has(draft.status)

export function createVoiceDrafts(api: VoiceDraftsApi): VoiceDraftsStore {
  let stored: VoiceDraft[] = []
  let outcome: VoiceDraftOutcome | null = null
  let request = 0
  const edits = new Map<string, string>()
  const busy = new Set<string>()
  /** Sends whose answer was lost here, whatever the stored copy says: they may have arrived. */
  const uncertain = new Set<string>()
  const listeners = new Set<() => void>()
  let state: VoiceDraftsState = { drafts: [], outcome }

  const publish = () => {
    const seen = new Set<string>()
    const drafts = stored
      .filter((draft) => !seen.has(draft.id) && seen.add(draft.id))
      .map((draft) => ({
        ...draft,
        status: uncertain.has(draft.id) && draft.status === 'failed' ? ('uncertain' as const) : draft.status,
        text: edits.get(draft.id) ?? draft.text,
        busy: busy.has(draft.id),
      }))
      // What waits for the person first, the newest on top.
      .sort((a, b) => Number(needsAttention(b)) - Number(needsAttention(a)) || b.createdAt - a.createdAt)
    state = { drafts, outcome }
    for (const listener of listeners) listener()
  }

  const load = async () => {
    const current = ++request
    const next = await api.assistantVoiceDrafts().catch(() => null)
    // A slower, older answer says less than the one already shown.
    if (current !== request || !next) return
    stored = next
    const known = new Map(next.map((draft) => [draft.id, draft.status]))
    for (const id of edits.keys()) if (!known.has(id)) edits.delete(id)
    // Any other status is a newer account of it than the answer lost here.
    for (const id of uncertain) if (known.get(id) !== 'failed') uncertain.delete(id)
    publish()
  }

  /** Delivered or discarded: a list read before that must not bring it back, only one read from now on. */
  const settle = (id: string) => {
    request++
    edits.delete(id)
    uncertain.delete(id)
    stored = stored.filter((draft) => draft.id !== id)
  }

  /** The draft, when the person may act on it now. */
  const open = (id: string) => {
    const draft = state.drafts.find((item) => item.id === id)
    return draft && !draft.busy && needsAttention(draft) ? draft : null
  }

  return {
    snapshot: () => state,
    subscribe(listener) {
      listeners.add(listener)
      return () => void listeners.delete(listener)
    },
    load,
    edit(id, text) {
      if (!open(id)) return
      edits.set(id, text)
      publish()
    },
    async retry(id, destination) {
      const draft = open(id)
      const text = draft?.text.trim()
      if (!draft || !text) return false
      busy.add(id)
      outcome = null
      publish()
      // An answer that never comes back may follow a message that did arrive.
      const receipt = await api
        .assistantVoiceRetry(id, text, destination?.conversationId)
        .catch((): VoiceReceipt => ({ status: 'uncertain', error: 'no-receipt' }))
      busy.delete(id)
      const arrived = receipt.status !== 'failed' && receipt.status !== 'uncertain'
      if (arrived) settle(id)
      else if (receipt.status === 'uncertain') uncertain.add(id)
      else uncertain.delete(id)
      outcome = { status: receipt.status, name: destination?.name ?? draft.targetName }
      publish()
      await load()
      return arrived
    },
    async discard(id) {
      const draft = open(id)
      if (!draft) return false
      busy.add(id)
      outcome = null
      publish()
      const discarded = await api.assistantVoiceDiscard(id).then(
        () => true,
        () => false
      )
      busy.delete(id)
      if (discarded) settle(id)
      else outcome = { status: 'discard-failed', name: draft.targetName }
      publish()
      await load()
      return discarded
    },
    clearOutcome() {
      if (!outcome) return
      outcome = null
      publish()
    },
  }
}
