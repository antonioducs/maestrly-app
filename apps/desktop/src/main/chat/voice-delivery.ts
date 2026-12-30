import type { VoiceInstruction, VoiceReceipt } from '../../shared/voice-chat'

type QueueStatus = 'started' | 'failed' | 'cancelled'
type Listener = (id: string, status: QueueStatus | 'unconsumed', instruction?: VoiceInstruction) => void
const listeners = new Set<Listener>()

export function observeVoiceQueue(listener: Listener): () => void {
  listeners.add(listener)
  return () => void listeners.delete(listener)
}

// Keep the receipt while the instruction is in flight or queued. Once admitted the
// chat row is the receipt, including across restarts. Never retain completed transcripts.
interface PendingDelivery {
  input: VoiceInstruction
  receipt: Promise<VoiceReceipt>
  unconsumed?: boolean
}

const pending = new Map<string, PendingDelivery>()

export function voicePending(id: string): boolean {
  return pending.has(id)
}

export function finishVoiceQueueItem(id: string, status: QueueStatus): void {
  if (pending.delete(id)) notify(id, status)
}

export function voiceSteeringUnconsumed(instruction: VoiceInstruction): void {
  // A failure may race the microtasks between the transport ack and delivery of
  // the receipt. In that window the caller still owns the draft.
  const delivery = pending.get(instruction.id)
  if (delivery?.input === instruction) {
    delivery.unconsumed = true
    return
  }
  notify(instruction.id, 'unconsumed', instruction)
}

function notify(id: string, status: QueueStatus | 'unconsumed', instruction?: VoiceInstruction): void {
  for (const listener of listeners) {
    try {
      if (instruction) listener(id, status, { ...instruction })
      else listener(id, status)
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
    return existing.input.conversationId === conversationId && existing.input.text === text
      ? existing.receipt
      : Promise.resolve({ status: 'failed', error: 'duplicate-id' })
  }
  let resolve!: (receipt: VoiceReceipt) => void
  const receipt = new Promise<VoiceReceipt>((done) => {
    resolve = done
  })
  const delivery: PendingDelivery = { input, receipt }
  pending.set(id, delivery)
  // Resolve on the synchronous durable write, before snapshot attachment or runner startup.
  const admitted = () => resolve({ status: 'started', messageId: id })
  void route(admitted)
    .catch((): VoiceReceipt => ({ status: 'failed', error: 'send-failed' }))
    .then((result) => {
      if (result.status !== 'queued' && pending.get(id)?.receipt === receipt) pending.delete(id)
      resolve(delivery.unconsumed ? { status: 'uncertain', error: 'steering-uncertain' } : result)
    })
  return receipt
}
