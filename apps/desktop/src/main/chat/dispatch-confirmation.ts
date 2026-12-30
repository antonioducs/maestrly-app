import type { ChatQuestion } from '../../shared/chat'
import type { ConversationDispatchBatchResult } from '../../shared/conversation-dispatch'

/** Correlate the live broker question with its own dispatch, never with the next chat message.
 * Keep promises out of serialized renderer payloads and discard them with the original question. */
export type DispatchReceipt = 'declined' | 'unconfirmed' | { started: number; total: number }
const receipts = new WeakMap<ChatQuestion, Promise<DispatchReceipt>>()

export function dispatchConfirmation(total: number) {
  let resolve!: (result: DispatchReceipt) => void
  const promise = new Promise<DispatchReceipt>((done) => {
    resolve = done
  })
  return {
    track(question: ChatQuestion) {
      receipts.set(question, promise)
      return question
    },
    declined: () => resolve('declined'),
    failed: () => resolve('unconfirmed'),
    settled(result: ConversationDispatchBatchResult) {
      resolve(
        result.items.length === total
          ? { total, started: result.items.filter((item) => item.status === 'started').length }
          : 'unconfirmed'
      )
    },
  }
}

export function dispatchReceipt(question: ChatQuestion) {
  return receipts.get(question)
}
