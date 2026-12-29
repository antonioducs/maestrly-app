import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { app } from 'electron'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { closeDb, freshDb, restartDb } from '../helpers/db'
import { makeConversation, makeWorkspace } from '../helpers/factories'
import { getDb, transaction } from '../../src/main/store'
import { mainTimings, resetMainTimings } from '../../src/main/performance/latency'
import * as outputStore from '../../src/main/chat/tool-output'
import { clipPersistedToolOutput } from '../../src/main/chat/message'
import {
  type StoredChatMessage,
  chatHistoryStats,
  clearChatMessages,
  deleteChatMessage,
  deleteChatMessagesFrom,
  forgetChatStoreCaches,
  getChatMessage,
  getMessageSeq,
  hasChatToolImageOwner,
  updateChatMessageParts,
  upsertChatMessage,
} from '../../src/main/chat/chat-store'
import type { ToolOutput } from '../../src/shared/chat'

// Keep production commit durability even though test/setup.ts normally skips the disk flush.
vi.unmock('node:sqlite')
beforeEach(freshDb)
afterEach(() => {
  forgetChatStoreCaches()
  closeDb()
  vi.restoreAllMocks()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

function tool(id: string, output: ToolOutput) {
  return {
    type: 'tool' as const,
    id,
    toolCallId: id,
    toolName: 'shell',
    input: { args: ['run'] },
    state: { status: 'completed' as const, output },
  }
}

function message(id: string, conversationId = makeConversation(makeWorkspace().id).id): StoredChatMessage {
  return { id, conversationId, role: 'assistant', createdAt: 100, parts: [] }
}

function stored(id: string): string {
  return getDb().prepare('SELECT parts_json FROM chat_messages WHERE id = ?').get(id)?.parts_json as string
}

function checkProjection(m: StoredChatMessage) {
  upsertChatMessage(m)
  const checkpoint = stored(m.id)
  expect(updateChatMessageParts(m.conversationId, m.id, m.parts)).toBe(true)
  expect(stored(m.id)).toBe(checkpoint)
  return checkpoint
}

const log = 'compiled 34 modules in 90 ms\n'.repeat(200)
const dataUrl = 'data:image/png;base64,aGVsbG8='

it('records one persistence duration per attempt, including failed projections', () => {
  const m = message('measured')
  resetMainTimings()
  upsertChatMessage(m)
  m.parts = [tool('call', log)]
  upsertChatMessage(m)
  expect(mainTimings().chatPersist.count).toBe(2)
  const invalid = tool('invalid', { text: 1 } as unknown as ToolOutput)
  expect(() => upsertChatMessage({ ...m, parts: [invalid] })).toThrow()
  expect(mainTimings().chatPersist.count).toBe(3)
  expect(getChatMessage(m.conversationId, m.id)?.parts).toEqual(m.parts)
})

it('revalidates mutable parts and multimodal metadata even on text hits', () => {
  const image = { id: 'tool-image:snapshot', mediaType: 'image/png', description: 'first', base64: 'hidden' }
  const media = {
    id: 'tool-media:audio',
    kind: 'audio' as const,
    mediaType: 'audio/wav',
    name: 'audio',
    data: 'hidden',
  }
  const output = {
    text: log,
    images: [image],
    media: [media],
    structuredContent: { nested: [1], bytes: 'hidden' },
    isError: false,
  }
  const part = { ...tool('call', output), geminiThoughtSignature: 'first' }
  const m = message('mutable')
  m.parts = [part, tool('another', log)]
  expect(checkProjection(m)).not.toContain('hidden')
  expect(hasChatToolImageOwner(m.conversationId, m.id, 'call', image.id)).toBe(true)
  part.input.args[0] = 'check'
  part.geminiThoughtSignature = 'second'
  output.structuredContent.nested[0] = 2
  output.isError = true
  image.id = media.id = image.description = media.name = dataUrl
  m.parts.reverse()
  const json = checkProjection(m)
  expect(json).not.toMatch(/hidden|aGVsbG8|data:image/)
  expect(hasChatToolImageOwner(m.conversationId, m.id, 'call', 'tool-image:snapshot')).toBe(false)
  expect(getChatMessage(m.conversationId, m.id)?.parts[1]).toMatchObject({
    input: { args: ['check'] },
    geminiThoughtSignature: 'second',
    state: {
      output: {
        isError: true,
        structuredContent: { nested: [2] },
        images: [{ id: 'tool-image:unavailable' }],
        media: [{ id: 'tool-media:unavailable' }],
      },
    },
  })
  output.text = 'changed!' + log.slice(8)
  expect(checkProjection(m)).toContain('changed!')
  for (const state of [
    { status: 'running', output: dataUrl },
    { status: 'error', error: dataUrl },
    { status: 'denied', reason: dataUrl },
  ]) {
    Object.assign(part, { state })
    expect(checkProjection(m)).not.toContain('aGVsbG8')
  }
})

it.each([true, false])('matches uncached JSON for cuts, escapes and lone surrogates (raw JSON %s)', (raw) => {
  if (!raw) vi.stubGlobal('JSON', Object.create(JSON, { rawJSON: { value: undefined } }))
  const m = message('escaping')
  const part = tool('call', log)
  m.parts = [part]
  const head = 'word '.repeat(2470)
  const tail = ' end'.repeat(13000)
  for (const text of [
    log + '\ud800' + log,
    log + '\ud801' + log,
    log + '"}, {"type":"text"\n\t\\\0\u{10400}' + log,
    head + 'A'.repeat(300) + tail,
    head + 'data:image/png;base64,' + 'A'.repeat(300) + tail,
    head + 'A'.repeat(150) + ' ' + 'A'.repeat(149) + tail,
  ]) {
    part.state.output = text
    const expected = clipPersistedToolOutput(outputStore.sanitizeToolTextForPersistence(text))
    checkProjection(m)
    expect(checkProjection(m)).toBe(JSON.stringify([{ ...part, state: { status: 'completed', output: expected } }]))
  }
})

it('bounds LRU entries and escaped bytes, refreshes hits and expires idle projections', async () => {
  const { CheckpointToolText } = await import('../../src/main/chat/checkpoint-tool-text')
  vi.useFakeTimers()
  const cache = new CheckpointToolText()
  const calls = vi.spyOn(outputStore, 'sanitizeToolTextForPersistence')
  const project = (i: number) => cache.project(log + i)
  try {
    for (let i = 0; i < 256; i++) project(i)
    project(0)
    project(256)
    project(0)
    expect(calls).toHaveBeenCalledTimes(257)
    project(1)
    expect(calls).toHaveBeenCalledTimes(258)
    vi.advanceTimersByTime(40_000)
    project(0)
    vi.advanceTimersByTime(21_000)
    project(0)
    project(1)
    expect(calls).toHaveBeenCalledTimes(259)
    cache.clear()
    calls.mockClear()
    // Redacted entries require a replacement. Escaped NULs alone use 576,000 bytes per entry.
    const large = '\0'.repeat(48_000) + dataUrl + '!'
    for (let i = 0; i < 15; i++) cache.project(large + i)
    cache.project(large + 14)
    expect(calls).toHaveBeenCalledTimes(15)
    cache.project(large + 0)
    expect(calls).toHaveBeenCalledTimes(16)
    // There is no room for another literal. A digest-only hit still has to clip clean text.
    const clean = '\0'.repeat(51_000)
    cache.project(clean)
    expect(cache.project(clean)).toBe(clipPersistedToolOutput(clean))
    expect(calls).toHaveBeenCalledTimes(17)
  } finally {
    cache.clear()
  }
})

it('drops checkpoint projections on reset, database change and history removal', () => {
  const calls = vi.spyOn(outputStore, 'sanitizeToolTextForPersistence')
  const m = message('invalidate')
  m.parts = [tool('call', log)]
  upsertChatMessage(m)
  upsertChatMessage(m)
  expect(calls).toHaveBeenCalledTimes(1)
  forgetChatStoreCaches()
  upsertChatMessage(m)
  restartDb()
  upsertChatMessage(m)
  deleteChatMessage(m.id)
  upsertChatMessage(m)
  expect(calls).toHaveBeenCalledTimes(4)
})

it('keeps the original owner, ordering, history queue and billing triggers on repeated writes', () => {
  const m = message('owned')
  const other = message('other')
  m.parts = [tool('call', log)]
  m.usage = { input: 1, output: 1, contextIdentity: 'private' }
  upsertChatMessage(m)
  upsertChatMessage(other)
  const db = getDb()
  const clearQueue = () => db.exec('DELETE FROM chat_history_index_queue')
  const queue = () => db.prepare('SELECT conversation_id FROM chat_history_index_queue').all()
  clearQueue()
  upsertChatMessage(m)
  expect(queue()).toEqual([])
  const patch = { ...m, conversationId: other.conversationId, role: 'user' as const, createdAt: 200 }
  m.usage.output = 2
  upsertChatMessage(patch)
  expect(queue()).toEqual([{ conversation_id: m.conversationId }])
  expect(getChatMessage(other.conversationId, m.id)).toBeNull()
  expect(getChatMessage(m.conversationId, m.id)).toMatchObject({ role: 'assistant', createdAt: 100 })
  expect(getMessageSeq(m.id)).toBe(0)
  expect(chatHistoryStats(m.conversationId).lastUsage?.output).toBe(2)
  db.prepare('DELETE FROM chat_usage_ledger WHERE message_id = ?').run(m.id)
  clearQueue()
  upsertChatMessage(patch)
  expect(queue()).toEqual([])
  expect(db.prepare('SELECT conversation_id,usage_json FROM chat_usage_ledger WHERE message_id = ?').get(m.id)).toEqual(
    { conversation_id: m.conversationId, usage_json: '{"input":1,"output":2}' }
  )
})

it('writes through after rollback, external replacement and restart', () => {
  const m = message('rollback')
  const read = () => getChatMessage(m.conversationId, m.id)
  upsertChatMessage(m)
  m.parts = [tool('call', log)]
  expect(() =>
    transaction(() => {
      upsertChatMessage(m)
      expect(read()?.parts).toEqual(m.parts)
      throw new Error('rollback')
    })
  ).toThrow('rollback')
  expect(read()?.parts).toEqual([])
  upsertChatMessage(m)
  expect(read()?.parts).toEqual(m.parts)
  const file = getDb().prepare("SELECT file FROM pragma_database_list WHERE name = 'main'").get()!.file as string
  const other = new DatabaseSync(file)
  try {
    other.prepare("UPDATE chat_messages SET parts_json = '[]' WHERE id = ?").run(m.id)
    expect(read()?.parts).toEqual([])
    upsertChatMessage(m)
    expect(other.prepare('SELECT parts_json FROM chat_messages WHERE id = ?').get(m.id)?.parts_json).toBe(
      JSON.stringify(m.parts)
    )
  } finally {
    other.close()
  }
  restartDb()
  expect(read()?.parts).toEqual(m.parts)
  upsertChatMessage(m)
  const malformed = tool('invalid', { text: 1 } as unknown as ToolOutput)
  expect(() => upsertChatMessage({ ...m, parts: [malformed] })).toThrow()
  expect(read()?.parts).toEqual(m.parts)
})

it('keeps shared image bytes until the last owner goes and never resurrects a deleted row', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'checkpoint-'))
  vi.spyOn(app, 'getPath').mockReturnValue(dir)
  try {
    const image = outputStore.cacheEphemeralToolImage(Buffer.from('image'), 'image/png')!
    const first = message('first')
    const second = message('second')
    const owns = (m: StoredChatMessage) => hasChatToolImageOwner(m.conversationId, m.id, 'call', image.id)
    for (const m of [first, second]) {
      m.parts = [tool('call', { text: log, images: [image] })]
      upsertChatMessage(m)
      expect(owns(m)).toBe(true)
      expect(hasChatToolImageOwner(m.conversationId, m.id, 'other', image.id)).toBe(false)
    }
    const enriched = [tool('call', { text: log, images: [{ ...image, description: 'enriched' }] })]
    expect(updateChatMessageParts(first.conversationId, first.id, enriched)).toBe(true)
    expect(getChatMessage(first.conversationId, first.id)?.parts).toEqual(enriched)
    expect(getChatMessage(second.conversationId, second.id)?.parts).toEqual(second.parts)
    deleteChatMessagesFrom(first.conversationId, 0)
    expect(owns(first)).toBe(false)
    expect(updateChatMessageParts(first.conversationId, first.id, first.parts)).toBe(false)
    expect(outputStore.hasEphemeralToolImage(image)).toBe(true)
    expect(owns(second)).toBe(true)
    deleteChatMessage(second.id)
    expect(outputStore.hasEphemeralToolImage(image)).toBe(false)
    await clearChatMessages(second.conversationId)
    expect(getChatMessage(second.conversationId, second.id)).toBeNull()
    upsertChatMessage({ ...first, conversationId: second.conversationId, parts: [tool('call', log)] })
    expect(owns(first)).toBe(false)
    expect(getMessageSeq(first.id)).toBe(0)
    await clearChatMessages(second.conversationId)
    expect(getMessageSeq(first.id)).toBeNull()
  } finally {
    outputStore.clearEphemeralToolImages()
    rmSync(dir, { recursive: true, force: true })
  }
})

function timings(samples: number[]) {
  const sorted = samples.slice().sort((a, b) => a - b)
  const at = (p: number) => +sorted[Math.ceil(sorted.length * p) - 1].toFixed(2)
  return { p50: at(0.5), p95: at(0.95), max: at(1), total: Math.round(sorted.reduce((a, b) => a + b)) }
}

// CHAT_CHECKPOINT_BENCH=1 vitest run test/unit/chat-store-checkpoints.test.ts --maxWorkers=1 -t "checkpoint benchmark" --reporter=verbose
it.runIf(process.env.CHAT_CHECKPOINT_BENCH === '1').each([
  ['small', 1, 128, 1],
  ['stream', 1, 48_000, 24],
  ['stream', 4, 48_000, 24],
  ['identical', 1, 48_000, 24],
  ['clipped', 1, 96_000, 24],
  ['structured', 4, 48_000, 24],
] as const)('checkpoint benchmark %s x%i', { timeout: 120_000 }, (scenario, count, size, tools) => {
  const db = getDb()
  expect(db.prepare('PRAGMA synchronous').get()).toMatchObject({ synchronous: 2 })
  expect(db.prepare('PRAGMA journal_mode').get()).toMatchObject({ journal_mode: 'wal' })
  expect(db.prepare('PRAGMA foreign_keys').get()).toMatchObject({ foreign_keys: 1 })
  const agents = Array.from({ length: count }, (_, index) => {
    const m = message('agent-' + index)
    for (let i = 0; i < tools; i++) {
      const id = m.id + '-' + i
      const line = `[build ${id}] bundled 123 modules in 45 ms\n`
      const text = line.repeat(Math.ceil(size / line.length)).slice(0, size)
      m.parts.push(
        tool(
          id,
          scenario === 'structured'
            ? {
                text,
                structuredContent: { id, steps: ['compile', 'check'] },
                images: [{ id: 'tool-image:' + id, mediaType: 'image/png' }],
                media: [{ id: 'tool-media:' + id, kind: 'audio', mediaType: 'audio/wav' }],
              }
            : text
        )
      )
    }
    const tail = { type: 'text' as const, id: 'tail', text: '' }
    m.parts.push(tail)
    return { m, tail }
  })
  const checkpoint = (step: number) => {
    const { m, tail } = agents[step % count]
    if (scenario !== 'identical' || !m.usage) {
      tail.text += 'progress '
      m.usage = { input: 100, output: step }
    }
    const start = performance.now()
    upsertChatMessage(m)
    return performance.now() - start
  }
  const cold = agents.map((_, i) => checkpoint(i))
  const row = db.prepare('SELECT length(parts_json) AS size FROM chat_messages WHERE id = ?').get(agents[0].m.id)
  expect(Number(row?.size)).toBeGreaterThan(tools * Math.min(size, 50_000))
  for (let i = count; i < 20; i++) checkpoint(i)
  const samples = Array.from({ length: 3 }, (_, run) =>
    Array.from({ length: 100 }, (_, i) => checkpoint(20 + run * 100 + i))
  )
  const all = samples.flat()
  const groups = Array.from({ length: all.length / count }, (_, i) =>
    all.slice(i * count, i * count + count).reduce((a, b) => a + b)
  )
  console.log(
    JSON.stringify({
      scenario,
      count,
      chars: row?.size,
      cold: timings(cold),
      ms: timings(all),
      seriesP50: samples.map((s) => timings(s).p50),
      group: timings(groups),
    })
  )
})
