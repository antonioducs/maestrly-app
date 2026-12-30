import type { VoiceInstruction, VoiceReceipt } from '../../shared/voice-chat'

type QueueStatus = 'started' | 'failed' | 'cancelled'
type Listener = (id: string, status: QueueStatus) => void
const listeners = new Set<Listener>()

export function observeVoiceQueue(listener: Listener): () => void {
  listeners.add(listener)
  return () => void listeners.delete(listener)
}

// Keep the receipt while the instruction is in flight or queued. Once admitted the
// chat row is the receipt, including across restarts. Never retain completed transcripts.
const pending = new Map<string, { conversationId: string; text: string; receipt: Promise<VoiceReceipt> }>()

export function voicePending(id: string): boolean {
  return pending.has(id)
}

export function finishVoiceQueueItem(id: string, status: QueueStatus): void {
  if (!pending.delete(id)) return
  for (const listener of listeners) {
    try {
      listener(id, status)
    } catch {
      // A draft observer must not interrupt admission, cancellation or other observers.
    }
  }
}

export function deliverOnce(
  input: VoiceInstruction,
  route: (admitted: () => void) => Promise<VoiceReceipt>
): Promise<VoiceReceipt> {
  const { id, conversationId, text } = input
  const existing = pending.get(id)
  if (existing) {
    return existing.conversationId === conversationId && existing.text === text
      ? existing.receipt
      : Promise.resolve({ status: 'failed', error: 'duplicate-id' })
  }
  let resolve!: (receipt: VoiceReceipt) => void
  const receipt = new Promise<VoiceReceipt>((done) => {
    resolve = done
  })
  pending.set(id, { conversationId, text, receipt })
  // Resolve on the synchronous durable write, before snapshot attachment or runner startup.
  const admitted = () => resolve({ status: 'started', messageId: id })
  void route(admitted)
    .catch((): VoiceReceipt => ({ status: 'failed', error: 'send-failed' }))
    .then((result) => {
      if (result.status !== 'queued' && pending.get(id)?.receipt === receipt) pending.delete(id)
      resolve(result)
    })
  return receipt
}
