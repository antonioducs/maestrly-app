import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  hasBackstageAfter,
  listChatMessagesPage,
  listConversationContextMessages,
  listPublicChatMessagesPage,
  searchChatMessages,
  setMergedTasks,
  upsertChatMessage,
  type StoredChatMessage,
} from '../../src/main/chat/chat-store'
import { transcriptFromMessages } from '../../src/main/conversation-link-service'
import { applyChatEvent, type ChatMessage, type MessagePart } from '../../src/shared/chat'
import {
  backstageTurnDelivery,
  finalTurnText,
  foldBackstageRuns,
  followBackstageTail,
  refreshBackstageRuns,
  withBackstageTail,
  type BackstageTurnFacts,
  type ChatBackstageRun,
} from '../../src/shared/maestro-backstage'
import { selectContextObservation } from '../../src/shared/context-observation'
import { closeDb, freshDb } from '../helpers/db'
import { makeConversation, makeWorkspace } from '../helpers/factories'

let orch: string
let at = 0
const text = (value: string): MessagePart => ({ type: 'text', id: `t-${value}`, text: value })

function add(id: string, patch: Partial<StoredChatMessage> = {}): void {
  upsertChatMessage({
    id,
    conversationId: orch,
    role: 'assistant',
    parts: [text(`${id} text`)],
    createdAt: ++at,
    ...patch,
  })
}
const worker = (messageId: string, batch = 0): Partial<StoredChatMessage> => ({
  role: 'user',
  space: 'backstage',
  source: 'conversation-message',
  peer: {
    messageId,
    fromConversationId: 'worker',
    fromConversationName: 'Worker',
    kind: 'result',
    ...(batch > 1
      ? {
          batch: Array.from({ length: batch }, (_, index) => ({
            messageId: `${messageId}-${index}`,
            fromConversationId: `worker-${index}`,
            fromConversationName: `Worker ${index}`,
            taskKey: `task-${index}`,
          })),
        }
      : {}),
  },
})
const note = { executionScope: { kind: 'person-note' as const, turnMessageId: 'b2' }, finishReason: 'stop' }

/** ask → [3 returns in 2 turns, 2 merged] → note → [1 return] → thanks → answer → [1 return] */
function seed(): void {
  add('ask', { role: 'user' })
  add('plan')
  add('b1', worker('r1', 2))
  add('b2', { space: 'backstage', mergedTasks: ['a'] })
  add('b3', worker('r2'))
  add('b4', { space: 'backstage' })
  setMergedTasks('b4', ['b'])
  add('note', note)
  add('b5', worker('r3'))
  add('b6', { space: 'backstage' })
  add('thanks', { role: 'user' })
  add('answer')
  add('b7', worker('r4'))
}
const ids = (messages: readonly { id: string }[]) => messages.map((message) => message.id)
const runs = (page: { backstageRuns?: ChatBackstageRun[] }) =>
  (page.backstageRuns ?? []).map((run) => [run.afterMessageId, run.firstMessageId, run.returns, run.merged])

beforeEach(() => {
  freshDb()
  at = 0
  orch = makeConversation(makeWorkspace().id, { experience: 'maestro' }).id
})
afterEach(() => closeDb())

describe('Maestro spaces in the history', () => {
  it('pages each space on its own and tells the totals of each stretch between the messages', () => {
    seed()
    const page = listPublicChatMessagesPage(orch, { space: 'conversation' })
    expect(ids(page.messages)).toEqual(['ask', 'plan', 'note', 'thanks', 'answer'])
    expect(runs(page)).toEqual([
      ['plan', 'b1', 3, 2],
      ['note', 'b5', 1, 0],
      ['answer', 'b7', 1, 0],
    ])
    const backstage = listPublicChatMessagesPage(orch, { space: 'backstage', limit: 3 })
    expect(ids(backstage.messages)).toEqual(['b5', 'b6', 'b7'])
    expect(backstage).toMatchObject({ hasMore: true })
    expect(backstage.backstageRuns).toBeUndefined()
    // Without a space, every message: what exports and older readers get.
    expect(listChatMessagesPage(orch).messages).toHaveLength(12)
  })

  it('never lets hundreds of returns push the person’s messages off the page', () => {
    add('ask', { role: 'user' })
    for (let index = 0; index < 300; index++) add(`r${index}`, worker(`r${index}`))
    add('later', { role: 'user' })
    const page = listPublicChatMessagesPage(orch, { space: 'conversation', limit: 2 })
    expect(ids(page.messages)).toEqual(['ask', 'later'])
    expect(page.hasMore).toBe(false)
    expect(runs(page)).toEqual([['ask', 'r0', 300, 0]])
  })

  it('tells only the stretches of the page it returns, whole even at its edges', () => {
    seed()
    const latest = listPublicChatMessagesPage(orch, { space: 'conversation', limit: 2 })
    expect(ids(latest.messages)).toEqual(['thanks', 'answer'])
    expect(runs(latest)).toEqual([['answer', 'b7', 1, 0]])
    const older = listPublicChatMessagesPage(orch, {
      space: 'conversation',
      limit: 2,
      beforeSeq: latest.earliestSeq!,
    })
    expect(ids(older.messages)).toEqual(['plan', 'note'])
    expect(runs(older)).toEqual([
      ['plan', 'b1', 3, 2],
      ['note', 'b5', 1, 0],
    ])
    expect(older.hasMore).toBe(true)
    // The newest page read again replaces its own stretches and keeps the older ones already on screen.
    expect(
      refreshBackstageRuns([...older.backstageRuns!, ...latest.backstageRuns!], latest).map((run) => run.firstMessageId)
    ).toEqual(['b1', 'b5', 'b7'])
  })

  it('leaves what the model reads exactly as it was, and keeps the note out of it', () => {
    seed()
    const context = ids(listConversationContextMessages(orch))
    expect(context).toEqual(['ask', 'plan', 'b1', 'b2', 'b3', 'b4', 'b5', 'b6', 'thanks', 'answer', 'b7'])
  })

  it('tells other conversations what was said to the person, not the backstage', () => {
    seed()
    const messages = listChatMessagesPage(orch).messages.map((message) => ({ message }))
    const { entries, lastReply } = transcriptFromMessages(messages, {
      messages: 20,
      wantsReply: true,
      olderExist: false,
    })
    expect(entries.map((entry) => entry.text)).toEqual([
      'ask text',
      'plan text',
      'note text',
      'thanks text',
      'answer text',
    ])
    expect(lastReply?.text).toBe('answer text')
  })

  it('marks search hits that are backstage', () => {
    seed()
    expect(searchChatMessages(orch, 'text').filter((hit) => hit.space === 'backstage')).toHaveLength(7)
    expect(searchChatMessages(orch, 'note text')).toMatchObject([{ messageId: 'note' }])
    expect(searchChatMessages(orch, 'note text')[0]).not.toHaveProperty('space')
  })

  it('knows when backstage work followed a message', () => {
    seed()
    const seqOf = (id: string) => searchChatMessages(orch, `${id} text`)[0]!.seq
    expect(hasBackstageAfter(orch, seqOf('thanks'))).toBe(true)
    expect(hasBackstageAfter(orch, seqOf('b7'))).toBe(false)
  })

  it('keeps the space through the stream', () => {
    const [message] = applyChatEvent([], {
      kind: 'message-start',
      messageId: 'm',
      createdAt: 1,
      responseStartedAt: 1,
      space: 'backstage',
    })
    expect(message).toMatchObject({ id: 'm', space: 'backstage' })
    const added = { id: 'note', conversationId: orch, role: 'assistant', parts: [], createdAt: 2 } as ChatMessage
    const list = applyChatEvent([message!], { kind: 'message-added', message: added })
    expect(ids(list)).toEqual(['m', 'note'])
    expect(applyChatEvent(list, { kind: 'message-added', message: added })).toBe(list)
  })
})

describe('the context both spaces fill', () => {
  const model = { providerId: 'p', modelId: 'm' }
  const snapshot = (usedTokens: number) => ({
    model,
    sequence: 1,
    usedTokens,
    quality: 'measured' as const,
    observedAt: 1,
  })
  const used = (messages: readonly ChatMessage[]) =>
    selectContextObservation(messages, { conversationId: orch, model, streaming: false }).snapshot?.usedTokens

  it('comes with the page that reaches the newest message, without the content of the answer', () => {
    add('ask', { role: 'user' })
    add('answer', { model, contextSnapshot: snapshot(1_000) })
    add('b1', worker('r1'))
    add('b2', { space: 'backstage', model, contextSnapshot: snapshot(9_000) })
    const page = listPublicChatMessagesPage(orch, { space: 'conversation' })
    expect(page.backstageTail).toMatchObject({ id: 'b2', parts: [] })
    expect(used(page.messages)).toBe(1_000)
    expect(used(withBackstageTail(page.messages, page.backstageTail!))).toBe(9_000)

    // An answer after it is newer, wherever the page was read from.
    add('later', { model, contextSnapshot: snapshot(9_500) })
    const next = listPublicChatMessagesPage(orch, { space: 'conversation' })
    expect(used(withBackstageTail(next.messages, next.backstageTail!))).toBe(9_500)
    const old = listPublicChatMessagesPage(orch, { space: 'conversation', aroundSeq: 0, limit: 1 })
    expect(old).toMatchObject({ hasMoreAfter: true })
    expect(old.backstageTail).toBeUndefined()
  })

  it('follows the running backstage answer, and keeps nothing it says', () => {
    const start = { kind: 'message-start' as const, messageId: 'b', model, createdAt: 5, responseStartedAt: 5 }
    expect(followBackstageTail(null, start, orch)).toBeNull()
    let tail = followBackstageTail(null, { ...start, space: 'backstage' }, orch)
    expect(tail).toMatchObject({ id: 'b', conversationId: orch })
    tail = followBackstageTail(tail, { kind: 'text-start', messageId: 'b', partId: 't' }, orch)
    tail = followBackstageTail(tail, { kind: 'context-usage', messageId: 'b', snapshot: snapshot(7_000) }, orch)
    expect(tail!.parts).toEqual([])
    expect(used(withBackstageTail([], tail))).toBe(7_000)
    expect(followBackstageTail(tail, { kind: 'context-usage', messageId: 'x', snapshot: snapshot(1) }, orch)).toBe(tail)
  })
})

describe('summary lines', () => {
  const run = (afterMessageId: string | null, seq: number, returns = 1): ChatBackstageRun => ({
    afterMessageId,
    firstMessageId: `f${seq}`,
    firstSeq: seq,
    lastSeq: seq,
    returns,
    merged: 1,
  })

  it('joins stretches with only hidden messages between them, under the last message the person sees', () => {
    const folded = foldBackstageRuns(
      [{ id: 'a' }, { id: 'hidden', internal: true }, { id: 'b' }],
      [run('a', 2), run('hidden', 4, 2), run('b', 7)]
    )
    expect([...folded.keys()]).toEqual(['a', 'b'])
    expect(folded.get('a')).toMatchObject({ firstMessageId: 'f2', lastSeq: 4, returns: 3, merged: 2 })
    expect(foldBackstageRuns([{ id: 'hidden', internal: true }], [run('hidden', 1)]).get(null)).toMatchObject({
      afterMessageId: null,
    })
  })
})

describe('what a backstage turn owes the conversation', () => {
  const facts: BackstageTurnFacts = {
    outcome: 'success',
    toldPerson: false,
    openDecisions: 0,
    answersOnTheWay: 0,
    returnsWaiting: 0,
    workersActive: 0,
  }
  it('always shows a failure, and the last words when nothing is left to wake the orchestrator', () => {
    expect(backstageTurnDelivery(facts)).toBe('final-text')
    expect(backstageTurnDelivery({ ...facts, outcome: 'error', toldPerson: true, workersActive: 3 })).toBe('error')
  })
  it.each([
    { toldPerson: true },
    { openDecisions: 1 },
    { answersOnTheWay: 1 },
    { returnsWaiting: 1 },
    { workersActive: 1 },
    { outcome: 'cancelled' },
  ] as Partial<BackstageTurnFacts>[])('stays silent with %o', (patch) => {
    expect(backstageTurnDelivery({ ...facts, ...patch })).toBe('nothing')
  })
  it('takes the text after the last tool call, or all of it when the turn ended on one', () => {
    const tool: MessagePart = {
      type: 'tool',
      id: 'c',
      toolCallId: 'c',
      toolName: 'bash',
      input: {},
      state: { status: 'completed', output: 'ok' },
    }
    expect(finalTurnText([text('looking'), tool, text('all done'), text('  ')])).toBe('all done')
    expect(finalTurnText([text('looking'), tool])).toBe('looking')
    expect(finalTurnText([tool])).toBe('')
  })
})
