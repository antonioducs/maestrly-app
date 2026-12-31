import { describe, expect, it } from 'vitest'
import { compareFleetTranscriptItems } from '@maestrly/bot-fleet-protocol'
import type { ChatMessage, MessagePart } from '../../src/shared/chat'
import {
  flattenConsumedSteeringMessages,
  interleaveConsumedSteering,
  resolveSteeringCutIndex,
} from '../../src/shared/steering-timeline'
import { chatActivitySegments } from '../../src/renderer/lib/agent-activity'
import { projectChatMessages } from '../../src/main/fleet/instance/transcript'
import { renderTranscript, toModelMessages } from '../../src/main/chat/message'

const textPart = (id: string, text: string): MessagePart => ({ type: 'text', id, text })
const reasoningPart = (id: string, text: string): MessagePart => ({ type: 'reasoning', id, text })
const toolPart = (id: string, toolName: string, status: 'running' | 'completed' = 'completed'): MessagePart => ({
  type: 'tool',
  id,
  toolCallId: id,
  toolName,
  input: { command: 'ls' },
  state: status === 'running' ? { status: 'running' } : { status: 'completed', output: 'ok' },
})

const msg = (overrides: Partial<ChatMessage> & Pick<ChatMessage, 'id' | 'role' | 'parts'>): ChatMessage => ({
  conversationId: 'conv-1',
  createdAt: 1000,
  ...overrides,
})

describe('interleaveConsumedSteering', () => {
  it('returns plain message entries when no steering message was consumed', () => {
    const messages = [
      msg({ id: 'u1', role: 'user', parts: [textPart('t0', 'hello')] }),
      msg({ id: 'a1', role: 'assistant', parts: [textPart('t1', 'working')] }),
      msg({ id: 's1', role: 'user', parts: [textPart('t2', 'wait')], steering: { status: 'queued' } }),
    ]
    const entries = interleaveConsumedSteering(messages)
    expect(entries).toEqual(messages.map((message) => ({ kind: 'message', message })))
  })

  it('places a consumed mid-turn instruction between pre-steer and post-steer assistant parts', () => {
    const u1 = msg({ id: 'u1', role: 'user', parts: [textPart('u1-t', 'Question')], createdAt: 100 })
    const a1 = msg({
      id: 'a1',
      role: 'assistant',
      parts: [
        reasoningPart('r1', 'Initial thought'),
        toolPart('tool1', 'bash'),
        textPart('p1', 'Before steer'),
        reasoningPart('r2', 'Reconsidering after steer'),
        textPart('p2', 'That changes the answer'),
      ],
      createdAt: 101,
    })
    const s1 = msg({
      id: 's1',
      role: 'user',
      parts: [textPart('s1-t', 'Probably not +9')],
      steering: { status: 'consumed', assistantMessageId: 'a1', afterPartId: 'p1' },
      createdAt: 150,
    })

    const entries = interleaveConsumedSteering([u1, a1, s1])
    expect(entries.map((entry) => (entry.kind === 'message' ? entry.message.id : `${entry.message.id}#${entry.sliceIndex}`))).toEqual([
      'u1',
      'a1#0',
      's1',
      'a1#1',
    ])
    expect(entries[1]).toMatchObject({
      kind: 'assistant-slice',
      partOffset: 0,
      isFirst: true,
      isTail: false,
      parts: [a1.parts[0], a1.parts[1], a1.parts[2]],
    })
    expect(entries[3]).toMatchObject({
      kind: 'assistant-slice',
      partOffset: 3,
      isFirst: false,
      isTail: true,
      parts: [a1.parts[3], a1.parts[4]],
    })
  })

  it('omits an empty pre-steer slice when consumed before part 0 (afterPartId: null)', () => {
    const a1 = msg({
      id: 'a1',
      role: 'assistant',
      parts: [textPart('p1', 'Reply after steer')],
    })
    const s1 = msg({
      id: 's1',
      role: 'user',
      parts: [textPart('s1-t', 'Early steer')],
      steering: { status: 'consumed', assistantMessageId: 'a1', afterPartId: null },
    })

    const entries = interleaveConsumedSteering([a1, s1])
    expect(entries).toHaveLength(2)
    expect(entries[0]).toEqual({ kind: 'message', message: s1 })
    expect(entries[1]).toMatchObject({
      kind: 'assistant-slice',
      partOffset: 0,
      sliceIndex: 0,
      isFirst: true,
      isTail: true,
      parts: a1.parts,
    })
  })

  it('keeps an empty tail slice right after a freshly consumed steer so live thinking renders beneath it', () => {
    const a1 = msg({
      id: 'a1',
      role: 'assistant',
      parts: [textPart('p1', 'Initial progress')],
    })
    const s1 = msg({
      id: 's1',
      role: 'user',
      parts: [textPart('s1-t', 'Change course')],
      steering: { status: 'consumed', assistantMessageId: 'a1', afterPartId: 'p1' },
    })

    const entries = interleaveConsumedSteering([a1, s1])
    expect(entries).toHaveLength(3)
    expect(entries[0]).toMatchObject({ kind: 'assistant-slice', isFirst: true, isTail: false, parts: [a1.parts[0]] })
    expect(entries[1]).toEqual({ kind: 'message', message: s1 })
    expect(entries[2]).toMatchObject({ kind: 'assistant-slice', partOffset: 1, isFirst: false, isTail: true, parts: [] })
  })

  it('supports multiple steers at the same and different anchors while leaving queued/failed steers at the bottom', () => {
    const a1 = msg({
      id: 'a1',
      role: 'assistant',
      parts: [textPart('p1', 'Step 1'), textPart('p2', 'Step 2'), textPart('p3', 'Step 3')],
    })
    const s1 = msg({
      id: 's1',
      role: 'user',
      parts: [textPart('s1-t', 'First')],
      steering: { status: 'consumed', assistantMessageId: 'a1', afterPartId: 'p1' },
    })
    const s2 = msg({
      id: 's2',
      role: 'user',
      parts: [textPart('s2-t', 'Second (same boundary)')],
      steering: { status: 'consumed', assistantMessageId: 'a1', afterPartId: 'p1' },
    })
    const s3 = msg({
      id: 's3',
      role: 'user',
      parts: [textPart('s3-t', 'Third')],
      steering: { status: 'consumed', assistantMessageId: 'a1', afterPartId: 'p2' },
    })
    const sQueued = msg({
      id: 's-queued',
      role: 'user',
      parts: [textPart('sq-t', 'Still waiting')],
      steering: { status: 'queued' },
    })
    const sFailed = msg({
      id: 's-failed',
      role: 'user',
      parts: [textPart('sf-t', 'Missed')],
      steering: { status: 'failed' },
    })

    const entries = interleaveConsumedSteering([a1, s1, s2, s3, sQueued, sFailed])
    expect(
      entries.map((entry) =>
        entry.kind === 'message'
          ? entry.message.id
          : `a1[${entry.parts.map((p) => p.id).join(',')}]${entry.isFirst ? ':first' : ''}${entry.isTail ? ':tail' : ''}`
      )
    ).toEqual(['a1[p1]:first', 's1', 's2', 'a1[p2]', 's3', 'a1[p3]:tail', 's-queued', 's-failed'])
  })

  it('keeps a consumed steer in place if its owner assistant message is outside the loaded page', () => {
    const s1 = msg({
      id: 's1',
      role: 'user',
      parts: [textPart('s1-t', 'Orphan page steer')],
      steering: { status: 'consumed', assistantMessageId: 'older-assistant', afterPartId: 'p1' },
    })
    expect(interleaveConsumedSteering([s1])).toEqual([{ kind: 'message', message: s1 }])
  })

  it('resolves cut indices accurately', () => {
    const parts = [textPart('p0', 'a'), textPart('p1', 'b')]
    expect(resolveSteeringCutIndex(parts, null)).toBe(0)
    expect(resolveSteeringCutIndex(parts, 'p0')).toBe(1)
    expect(resolveSteeringCutIndex(parts, 'p1')).toBe(2)
    expect(resolveSteeringCutIndex(parts, 'missing')).toBeNull()
    expect(resolveSteeringCutIndex(parts, undefined)).toBeNull()
  })
})

describe('chatActivitySegments with split steering slices', () => {
  it('keeps open tools running in a non-tail slice while the turn is still live', () => {
    const sliceParts = [toolPart('tool1', 'bash', 'running')]
    const segments = chatActivitySegments(sliceParts, false, { turnLive: true })
    expect(segments).toHaveLength(1)
    expect(segments[0]).toMatchObject({
      kind: 'activity',
      writing: false,
      steps: [{ kind: 'tool', id: 'tool1', status: 'running' }],
    })
  })

  it('shows a live thinking activity line for an empty tail slice right after steering is consumed', () => {
    const segments = chatActivitySegments([], true)
    expect(segments).toEqual([
      {
        kind: 'activity',
        steps: [],
        writing: false,
        waitingAnswer: false,
        subagents: { total: 0, running: 0 },
      },
    ])
  })
})

describe('fleet/mobile and portable transcript ordering with consumed steering', () => {
  it('projects consumed steering in chronological order with monotonic timestamps and stable part IDs', () => {
    const u1 = msg({ id: 'u1', role: 'user', parts: [textPart('u1-t', 'Question')], createdAt: 1000 })
    const a1 = msg({
      id: 'a1',
      role: 'assistant',
      parts: [textPart('p0', 'Before steer'), textPart('p1', 'After steer')],
      createdAt: 1001,
    })
    const s1 = msg({
      id: 's1',
      role: 'user',
      parts: [textPart('s1-t', 'Mid-turn correction')],
      steering: { status: 'consumed', assistantMessageId: 'a1', afterPartId: 'p0' },
      createdAt: 1050,
    })
    const u2 = msg({ id: 'u2', role: 'user', parts: [textPart('u2-t', 'Next turn')], createdAt: 1050 })

    const projected = projectChatMessages([u1, a1, s1, u2]).sort(compareFleetTranscriptItems)
    expect(projected.map((item) => [item.kind, item.id, 'text' in item ? item.text : ''])).toEqual([
      ['user', 'u1:0', 'Question'],
      ['assistant', 'a1:0', 'Before steer'],
      ['user', 's1:0', 'Mid-turn correction'],
      ['assistant', 'a1:1', 'After steer'],
      ['user', 'u2:0', 'Next turn'],
    ])
    // Only the tail slice is still streaming while the turn has no finishReason.
    expect(projected[1]).toMatchObject({ kind: 'assistant', streaming: false })
    expect(projected[3]).toMatchObject({ kind: 'assistant', streaming: true })
  })

  it('serializes chronological order in renderTranscript and toModelMessages and drops pre-compaction steers', () => {
    const u1 = msg({ id: 'u1', role: 'user', parts: [textPart('u1-t', 'Start')] })
    const a1 = msg({
      id: 'a1',
      role: 'assistant',
      parts: [textPart('p0', 'First answer'), textPart('p1', 'Adjusted answer')],
      finishReason: 'stop',
    })
    const s1 = msg({
      id: 's1',
      role: 'user',
      parts: [textPart('s1-t', 'Adjust for +5')],
      steering: { status: 'consumed', assistantMessageId: 'a1', afterPartId: 'p0' },
    })

    const transcript = renderTranscript([u1, a1, s1])
    expect(transcript.indexOf('First answer')).toBeLessThan(transcript.indexOf('Adjust for +5'))
    expect(transcript.indexOf('Adjust for +5')).toBeLessThan(transcript.indexOf('Adjusted answer'))

    const modelMsgs = toModelMessages([u1, a1, s1])
    expect(modelMsgs.map((entry) => entry.role)).toEqual(['user', 'assistant', 'user', 'assistant'])
    expect(modelMsgs[2]).toMatchObject({ role: 'user', content: 'Adjust for +5' })

    // Compaction marker after p0 compacts sEarly (anchored at p0) while keeping sLate (anchored at p1).
    const compactedAssistant = msg({
      id: 'a2',
      role: 'assistant',
      parts: [
        textPart('c0', 'Old step'),
        { type: 'compaction', id: 'cmp-1', text: 'Summary so far', strategy: 'summary' },
        textPart('c1', 'Post-compaction step'),
        textPart('c2', 'Post-steer step'),
      ],
      finishReason: 'stop',
    })
    const sEarly = msg({
      id: 's-early',
      role: 'user',
      parts: [textPart('se', 'Before compaction')],
      steering: { status: 'consumed', assistantMessageId: 'a2', afterPartId: 'c0' },
    })
    const sLate = msg({
      id: 's-late',
      role: 'user',
      parts: [textPart('sl', 'After compaction')],
      steering: { status: 'consumed', assistantMessageId: 'a2', afterPartId: 'c1' },
    })
    const compactedTranscript = renderTranscript([u1, compactedAssistant, sEarly, sLate])
    expect(compactedTranscript).not.toContain('Before compaction')
    expect(compactedTranscript.indexOf('Post-compaction step')).toBeLessThan(
      compactedTranscript.indexOf('After compaction')
    )
    expect(compactedTranscript.indexOf('After compaction')).toBeLessThan(compactedTranscript.indexOf('Post-steer step'))
  })

  it('keeps error/finish metadata only on the tail slice when flattening', () => {
    const a1 = msg({
      id: 'a1',
      role: 'assistant',
      parts: [textPart('p0', 'Before'), textPart('p1', 'After')],
      finishReason: 'stop',
      error: 'Stopped',
    })
    const s1 = msg({
      id: 's1',
      role: 'user',
      parts: [textPart('s1-t', 'Steer')],
      steering: { status: 'consumed', assistantMessageId: 'a1', afterPartId: 'p0' },
    })
    const flat = flattenConsumedSteeringMessages([a1, s1])
    expect(flat).toHaveLength(3)
    expect(flat[0].error).toBeUndefined()
    expect(flat[0].finishReason).toBeUndefined()
    expect(flat[2].error).toBe('Stopped')
    expect(flat[2].finishReason).toBe('stop')
  })
})
