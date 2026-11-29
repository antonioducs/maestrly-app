import { describe, expect, it } from 'vitest'
import type { ChatMessage, ChatStreamEvent } from '../../src/shared/chat'
import { applyChatEvent, findPendingChatQuestion } from '../../src/shared/chat'
import {
  adoptSavedMessageId,
  boundChatHistoryWindow,
  CHAT_HISTORY_MAX_BYTES,
  CHAT_HISTORY_MAX_MESSAGES,
  estimateHistoryWindowBytes,
  mergeLiveChatHistory,
  seedLiveChatHistory,
  withConversationId,
} from '../../src/renderer/lib/chat-history-window'

/**
 * History message and byte budgets are invariants
 * for replacement, prepend and live streaming growth,
 * not merely the original pagination path.
 */

function textMessage(id: string, text = 'x'): ChatMessage {
  return {
    id,
    conversationId: 'c1',
    role: 'user',
    parts: [{ type: 'text', id: `${id}:p`, text }],
    createdAt: 1,
  }
}

it('preserves an in-flight assistant snapshot when SQLite hydration lags streaming', () => {
  const saved: ChatMessage = { ...textMessage('assistant', ''), role: 'assistant' }
  const live: ChatMessage = { ...saved, parts: [{ type: 'text', id: 'part', text: 'first chunk ' }] }
  const hydrated = mergeLiveChatHistory([textMessage('user'), saved], [live])
  const next = applyChatEvent(hydrated, { kind: 'text-delta', messageId: 'assistant', partId: 'part', delta: 'second chunk' })
  expect(next[1].parts).toEqual([{ type: 'text', id: 'part', text: 'first chunk second chunk' }])
  expect(next.map(message => message.id)).toEqual(['user', 'assistant'])
  expect(mergeLiveChatHistory([textMessage('user')], [live])).toHaveLength(2)
  expect(mergeLiveChatHistory([saved], [])).toEqual([saved])
})

it('closes an answered question in a standalone view mounted after the response started', () => {
  const asking: ChatMessage = {
    id: 'assistant',
    conversationId: 'c1',
    role: 'assistant',
    parts: [
      {
        type: 'tool',
        id: 'q1',
        toolCallId: 'q1',
        toolName: 'ask_question',
        input: { questions: [{ question: 'Pick one?', header: 'Pick', options: [{ label: 'A' }] }] },
        state: { status: 'running' },
      },
    ],
    createdAt: 2,
  }
  const shown = [textMessage('user'), asking]
  expect(findPendingChatQuestion(shown)?.toolCallId).toBe('q1')

  const answered: ChatStreamEvent = {
    kind: 'tool-state',
    messageId: 'assistant',
    toolCallId: 'q1',
    state: { status: 'completed', output: '- Pick one? → A' },
  }
  // An empty live buffer drops the event, which kept the answered question on screen.
  expect(findPendingChatQuestion(mergeLiveChatHistory(shown, applyChatEvent([], answered)))).not.toBeNull()

  const live = applyChatEvent(seedLiveChatHistory([], shown, 'assistant'), answered)
  expect(findPendingChatQuestion(mergeLiveChatHistory(shown, live))).toBeNull()

  expect(seedLiveChatHistory(live, shown, 'assistant')).toEqual(live)
  expect(seedLiveChatHistory([], shown, 'user')).toEqual([])
  expect(seedLiveChatHistory([], shown, undefined)).toEqual([])
})

it('mirrors the live buffer idempotently, unlike folding the same delta twice', () => {
  const saved: ChatMessage = { ...textMessage('assistant', ''), role: 'assistant', parts: [] }
  const delta = { kind: 'text-delta', messageId: 'assistant', partId: 'part', delta: 'chunk ' } as const
  const live = applyChatEvent([saved], delta)

  // A replayed or reordered updater must not append the same token again.
  const once = mergeLiveChatHistory([saved], live)
  const twice = mergeLiveChatHistory(once, live)
  expect(twice).toEqual(once)
  expect(twice[0].parts).toEqual([{ type: 'text', id: 'part', text: 'chunk ' }])
  // The relative fold is not idempotent, which is exactly the duplication this mirroring avoids.
  expect(applyChatEvent(once, delta)[0].parts).toEqual([{ type: 'text', id: 'part', text: 'chunk chunk ' }])
})

function heavyMessage(id: string, textSize: number): ChatMessage {
  return textMessage(id, 'x'.repeat(textSize))
}

function messageStart(messageId: string): ChatStreamEvent {
  return { kind: 'message-start', messageId, createdAt: 2, responseStartedAt: 2 }
}

describe('history prepend regression contract', () => {
  it('trims newest history to preserve older prepended messages', () => {
    const current = Array.from({ length: CHAT_HISTORY_MAX_MESSAGES }, (_, i) => textMessage(`m${i}`))
    const incoming = Array.from({ length: 50 }, (_, i) => textMessage(`old${i}`))

    const next = boundChatHistoryWindow({ messages: current, incoming, side: 'prepend', keepIds: new Set() })

    expect(next.messages).toHaveLength(CHAT_HISTORY_MAX_MESSAGES)
    expect(next.trimmedBack).toBe(true)
    expect(next.messages[0]?.id).toBe('old0') // Older messages remain.
    expect(next.messages.at(-1)?.id).toBe(`m${CHAT_HISTORY_MAX_MESSAGES - 50 - 1}`) // Trims newer messages from the end.
  })
})

describe('oversized history replacement pages', () => {
  it('trims oversized legacy images from the front while retaining the tail', () => {
    // 3 messages of approximately 2 MiB each = approximately 6 MiB, above the 4 MiB cap.
    const page = [heavyMessage('a', 2_000_000), heavyMessage('b', 2_000_000), heavyMessage('c', 2_000_000)]

    const next = boundChatHistoryWindow({ messages: [], incoming: page, side: 'replace', keepIds: new Set() })

    expect(next.trimmedFront).toBe(true)
    expect(estimateHistoryWindowBytes(next.messages)).toBeLessThanOrEqual(CHAT_HISTORY_MAX_BYTES)
    expect(next.messages.map((m) => m.id)).toEqual(['b', 'c']) // Preserves latest-window semantics.
  })

  it('protects edited messages through keepIds despite budget overflow', () => {
    const page = [heavyMessage('edit', 2_500_000), heavyMessage('big', 2_500_000), heavyMessage('big2', 2_500_000)]

    const next = boundChatHistoryWindow({ messages: [], incoming: page, side: 'replace', keepIds: new Set(['edit']) })

    // Front trimming skips protected edit messages and removes later candidates.
    expect(next.messages.map((m) => m.id)).toEqual(['edit'])
    expect(estimateHistoryWindowBytes(next.messages)).toBeLessThanOrEqual(CHAT_HISTORY_MAX_BYTES)
  })

  it('preserves oversized live messages alone', () => {
    // ChatView passes the turn message as an anchor (keepIds); otherwise trimming the front would empty
    // the window when ONE message alone exceeds the cap.
    const page = [textMessage('small'), heavyMessage('live', 5_000_000)]

    const next = boundChatHistoryWindow({ messages: [], incoming: page, side: 'replace', keepIds: new Set(['live']) })

    expect(next.messages.map((m) => m.id)).toEqual(['live'])
    expect(next.trimmedFront).toBe(true)
    // Without anchors the result is empty; every caller must protect the live message.
    const unprotected = boundChatHistoryWindow({ messages: [], incoming: page, side: 'replace', keepIds: new Set() })
    expect(unprotected.messages).toHaveLength(0)
  })
})

describe('live streaming history bounds', () => {
  // The SAME ChatView contract: fold and normalize every event; replace trims the front.
  const fold = (window: ChatMessage[], ev: ChatStreamEvent): ChatMessage[] =>
    boundChatHistoryWindow({
      messages: [],
      incoming: applyChatEvent(window, ev),
      side: 'replace',
      keepIds: new Set(),
    }).messages

  it('trims old messages while preserving live message-start events', () => {
    let window = Array.from({ length: CHAT_HISTORY_MAX_MESSAGES }, (_, i) => textMessage(`m${i}`))

    window = fold(window, messageStart('live'))

    expect(window).toHaveLength(CHAT_HISTORY_MAX_MESSAGES)
    expect(window.at(-1)?.id).toBe('live')
    expect(window[0]?.id).toBe('m1') // The oldest message was trimmed.
  })

  it('bounds long deltas by trimming older history', () => {
    // A roughly 4.5 MiB base window plus a growing 2.8 MiB turn.
    let window = Array.from({ length: CHAT_HISTORY_MAX_MESSAGES }, (_, i) => heavyMessage(`m${i}`, 15_000))
    window = fold(window, messageStart('live'))

    const delta: ChatStreamEvent = {
      kind: 'text-delta',
      messageId: 'live',
      partId: 'live:p',
      delta: 'y'.repeat(400_000),
    }
    for (let i = 0; i < 7; i++) window = fold(window, delta)

    // The ENTIRE window (including the live message) fits the cap, and the turn message survives.
    expect(estimateHistoryWindowBytes(window)).toBeLessThanOrEqual(CHAT_HISTORY_MAX_BYTES)
    expect(window.some((m) => m.id === 'live')).toBe(true)
    // Old messages are trimmed from the front to fit the budget.
    expect(window[0]?.id).not.toBe('m0')
  })

  it('successive turns never exceed the message cap', () => {
    let window = Array.from({ length: CHAT_HISTORY_MAX_MESSAGES - 2 }, (_, i) => textMessage(`m${i}`))
    for (let turn = 0; turn < 5; turn++) {
      window = fold(window, messageStart(`live${turn}`))
      window = fold(window, {
        kind: 'finish',
        messageId: `live${turn}`,
        finishReason: 'end_turn',
        responseDurationMs: 100,
      })
      expect(window.length).toBeLessThanOrEqual(CHAT_HISTORY_MAX_MESSAGES)
    }
    expect(window.some((m) => m.id === 'live4')).toBe(true)
  })
})

describe('adoptSavedMessageId', () => {
  const assistant = (id: string): ChatMessage => ({ ...textMessage(id), role: 'assistant' })

  it('gives the shown message the id it was saved under, so an edit names the saved message', () => {
    const shown = [textMessage('u1'), assistant('a1'), textMessage('provisional', 'edited'), assistant('a2')]

    const next = adoptSavedMessageId(shown, 'provisional', 'saved')

    expect(next.map((message) => message.id)).toEqual(['u1', 'a1', 'saved', 'a2'])
    expect(next[2]).toEqual({ ...shown[2], id: 'saved' })
    expect(shown[2]?.id).toBe('provisional')
  })

  it('keeps the saved message once when a history read already brought it', () => {
    const shown = [textMessage('provisional'), textMessage('saved')]

    expect(adoptSavedMessageId(shown, 'provisional', 'saved').map((message) => message.id)).toEqual(['saved'])
  })

  it('leaves the history alone when the shown message is gone or is not a user message', () => {
    const reloaded = [textMessage('saved'), assistant('a1')]
    expect(adoptSavedMessageId(reloaded, 'provisional', 'saved')).toBe(reloaded)

    const response = [assistant('provisional')]
    expect(adoptSavedMessageId(response, 'provisional', 'saved')).toBe(response)

    expect(adoptSavedMessageId(reloaded, 'saved', 'saved')).toBe(reloaded)
  })
})

describe('withConversationId', () => {
  it('gives a response started before any history arrived the id of its conversation', () => {
    // With no earlier message to copy it from, the reducer starts the assistant message without a conversation.
    const started = applyChatEvent([], { kind: 'message-start', messageId: 'a1', createdAt: 2, responseStartedAt: 1 })
    expect(started[0]?.conversationId).toBe('')
    expect(withConversationId(started, 'c1')[0]?.conversationId).toBe('c1')
  })

  it('keeps messages that already know their conversation, and the same array when nothing changes', () => {
    const messages = [{ ...textMessage('m1'), conversationId: 'other' }]
    expect(withConversationId(messages, 'c1')).toBe(messages)
  })
})
