import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import { steerOutcome } from '../../src/renderer/components/chat/harness-turn-controls'
import type { SteerReceipt } from '../../src/renderer/components/chat/UnconfirmedSteers'
import type { ChatMessage } from '../../src/shared/chat'

const source = readFileSync(new URL('../../src/renderer/components/chat/ChatView.tsx', import.meta.url), 'utf8')
const between = (from: string, to: string) => {
  const start = source.indexOf(from)
  const end = source.indexOf(to, start)
  if (start < 0 || end < 0) throw new Error(`ChatView no longer has: ${from}`)
  return source.slice(start, end)
}

/** Runs ChatView's own event branch and receipt callback over plain state, in the order the main process sends them. */
function setup(steers: SteerReceipt[] = [{ id: 'steer-1', text: 'Cover the coupon case', status: 'sending' }]) {
  const state = { steers, messages: [] as ChatMessage[] }
  const steeredIdsRef = { current: new Set<string>() }
  const enqueueMessage = vi.fn()
  const setSteers = (next: (current: SteerReceipt[]) => SteerReceipt[]) => (state.steers = next(state.steers))
  const onEvent = new Function(
    'event',
    'hidden',
    'steers',
    'steeredIdsRef',
    'setSteers',
    'setMessages',
    'normalizeHistoryWindow',
    'applyChatEvent',
    between("    if (event.kind === 'steering-accepted') {", '    if (\n')
  )
  const settle = new Function(
    'answer',
    'clientUserMessageId',
    'text',
    'steeredIdsRef',
    'steerOutcome',
    'setSteers',
    'enqueueMessage',
    between('            const outcome = steeredIdsRef', '\n          }\n          void api.chatSteer(')
  )
  return {
    state,
    enqueueMessage,
    event(status: 'queued' | 'consumed' | 'failed', hidden = false) {
      const message = {
        id: 'steer-1',
        role: 'user',
        parts: [],
        steering:
          status === 'consumed'
            ? { status: 'consumed', assistantMessageId: 'assistant-1', afterPartId: 'part-1' }
            : { status },
      }
      onEvent(
        { kind: 'steering-accepted', message },
        hidden,
        state.steers,
        steeredIdsRef,
        setSteers,
        (next: (current: ChatMessage[]) => ChatMessage[]) => (state.messages = next(state.messages)),
        (_previous: ChatMessage[], incoming: ChatMessage[]) => incoming,
        (_previous: ChatMessage[], event: { message: ChatMessage }) => [event.message]
      )
    },
    answer: (answer: Parameters<typeof steerOutcome>[0]) =>
      settle(answer, 'steer-1', 'Cover the coupon case', steeredIdsRef, steerOutcome, setSteers, enqueueMessage),
  }
}

describe('the receipt of an instruction sent to the running turn', () => {
  it.each([false, true])(
    'keeps the text when the failed event comes with an uncertain answer (hidden: %s)',
    (hidden) => {
      const { state, event, answer, enqueueMessage } = setup()
      event('failed', hidden)
      expect(state.steers).toHaveLength(1)
      answer({ ok: false, error: 'uncertain' })
      expect(state.steers).toEqual([{ id: 'steer-1', text: 'Cover the coupon case', status: 'uncertain' }])
      // No message says it was not applied, with a retry beside the warning.
      expect(state.messages).toEqual([])
      expect(enqueueMessage).not.toHaveBeenCalled()
    }
  )

  it('keeps the text when the failed event comes and the answer is lost', () => {
    const { state, event, answer, enqueueMessage } = setup()
    event('failed')
    answer(null)
    expect(state.steers[0]).toMatchObject({ status: 'uncertain' })
    expect(enqueueMessage).not.toHaveBeenCalled()
  })

  it('settles an accepted instruction, even when its answer is lost', () => {
    const { state, event, answer, enqueueMessage } = setup()
    event('queued')
    expect(state.steers).toEqual([])
    answer(null)
    expect(state.steers).toEqual([])
    expect(state.messages).toMatchObject([{ id: 'steer-1', steering: { status: 'queued' } }])
    expect(enqueueMessage).not.toHaveBeenCalled()
  })

  it('still marks in the conversation an accepted instruction the turn ended without', () => {
    const { state, event, answer } = setup()
    event('queued')
    answer({ ok: true, accepted: true })
    event('failed')
    expect(state.messages).toMatchObject([{ id: 'steer-1', steering: { status: 'failed' } }])
    expect(state.steers).toEqual([])
  })

  it('settles an instruction immediately when consumed before its queued receipt', () => {
    const { state, event, answer, enqueueMessage } = setup()
    event('consumed')
    expect(state.steers).toEqual([])
    answer({ ok: true, accepted: true })
    expect(state.messages).toMatchObject([
      {
        id: 'steer-1',
        steering: { status: 'consumed', assistantMessageId: 'assistant-1', afterPartId: 'part-1' },
      },
    ])
    expect(enqueueMessage).not.toHaveBeenCalled()
  })
})
