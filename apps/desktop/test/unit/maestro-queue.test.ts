import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  userData: '',
}))

vi.mock('electron', () => ({
  app: { getPath: () => h.userData },
}))

vi.mock('../../src/main/chat/codex-subscription/lifecycle', () => ({
  deleteAllManagedCodexThreads: vi.fn(async () => {}),
}))

vi.mock('../../src/main/chat/codex-subscription/manager', () => ({
  getCodexSubscriptionManager: () => ({ resetLocalData: vi.fn(async () => {}) }),
}))

vi.mock('../../src/main/chat/github-copilot/lifecycle', () => ({
  deleteAllManagedGitHubCopilotSessions: vi.fn(async () => {}),
}))

vi.mock('../../src/main/chat/github-copilot/manager', () => ({
  getGitHubCopilotSubscriptionManager: () => ({ resetLocalData: vi.fn(async () => {}) }),
}))

vi.mock('../../src/main/chat/claude-agent-sdk/lifecycle', () => ({
  deleteAllManagedClaudeSessions: vi.fn(async () => {}),
}))

vi.mock('../../src/main/chat/claude-agent-sdk/manager', () => ({
  getClaudeSubscriptionManager: () => ({ wipe: vi.fn(async () => {}) }),
}))

vi.mock('../../src/main/chat/cursor-subscription/lifecycle', () => ({
  wipeAllCursorSubscriptionState: vi.fn(async () => {}),
  deleteAllManagedCursorAgents: vi.fn(async () => {}),
}))

vi.mock('../../src/main/chat/antigravity-subscription/lifecycle', () => ({
  wipeAllAntigravitySubscriptionState: vi.fn(async () => {}),
}))

vi.mock('../../src/main/chat/grok-subscription/manager', () => ({
  getGrokSubscriptionManager: () => ({ resetLocalData: vi.fn(async () => {}) }),
}))

vi.mock('../../src/main/memory/index', () => ({
  stopWorkspaceMemoryIndex: vi.fn(),
}))

import { closeDb, freshDb, restartDb } from '../helpers/db'
import { makeConversation, makeWorkspace } from '../helpers/factories'
import { deleteConversation, getDb, transaction } from '../../src/main/store'
import { upsertMaestroSwarmTask } from '../../src/main/store/maestro-swarm'
import {
  getPeerMessage,
  reservePeerMessage,
  transitionPeerMessage,
} from '../../src/main/conversation-link-store'
import { resetLocalAppData } from '../../src/main/local-data/local-data-reset'
import {
  admitMaestroReturns,
  beginMaestroAttempt,
  finishMaestroAttempt,
  isMaestroQueuePaused,
  listMaestroQueue,
  recoverMaestroAttempts,
  resolveMaestroReturns,
  setMaestroQueuePaused,
} from '../../src/main/store/maestro-queue'
import type { MaestroSwarmTask } from '../../src/shared/maestro-swarm'

let workspaceId: string
let orchA: string
let orchB: string
let workerA1: string
let workerA2: string
let workerB1: string
let outsider: string

function seedTask(overrides: Partial<MaestroSwarmTask> & Pick<MaestroSwarmTask, 'orchestratorConversationId' | 'key'>): void {
  upsertMaestroSwarmTask({
    title: `Task ${overrides.key}`,
    resourceId: 'coder',
    dependsOn: [],
    conversationId: null,
    branch: null,
    baseCommit: null,
    implementMode: null,
    phase: 'delivered',
    changesReason: null,
    reviewRound: 0,
    note: null,
    mergedCommit: null,
    createdAt: 1000,
    updatedAt: 1000,
    ...overrides,
  })
}

function insertPeerRow(input: {
  rowid?: number
  messageId: string
  fromConversationId: string
  toConversationId: string
  originKey?: string
  dedupeKey?: string
  kind?: 'message' | 'report' | 'result'
  body?: string
  resultStatus?: 'success' | 'error' | 'cancelled' | null
  phase?: 'queued' | 'delivered' | 'reported' | 'failed' | 'cancelled' | 'dismissed'
  error?: string | null
  createdAt?: number
  updatedAt?: number
}): void {
  const createdAt = input.createdAt ?? 1000
  const updatedAt = input.updatedAt ?? createdAt
  const cols = input.rowid !== undefined ? 'rowid, ' : ''
  const vals = input.rowid !== undefined ? '?, ' : ''
  const params: Array<string | number | null> = []
  if (input.rowid !== undefined) params.push(input.rowid)
  params.push(
    input.messageId,
    input.fromConversationId,
    input.toConversationId,
    input.originKey ?? `origin:${input.messageId}`,
    input.dedupeKey ?? `dedupe:${input.messageId}`,
    input.kind ?? 'result',
    input.body ?? `Body for ${input.messageId}`,
    2,
    0,
    input.resultStatus === undefined ? 'success' : input.resultStatus,
    input.phase ?? 'queued',
    input.error ?? null,
    createdAt,
    updatedAt
  )
  getDb()
    .prepare(
      `INSERT INTO conversation_peer_messages
        (${cols}message_id, from_conversation_id, to_conversation_id, origin_key, dedupe_key,
         kind, body, hop, report_back, result_status, phase, error, created_at, updated_at)
       VALUES (${vals}?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(...params)
}

beforeEach(() => {
  h.userData = mkdtempSync(path.join(os.tmpdir(), 'maestro-queue-test-'))
  freshDb()
  workspaceId = makeWorkspace().id
  orchA = makeConversation(workspaceId, { name: 'Orch A', experience: 'maestro' }).id
  orchB = makeConversation(workspaceId, { name: 'Orch B', experience: 'maestro' }).id
  workerA1 = makeConversation(workspaceId, { name: 'Worker A1' }).id
  workerA2 = makeConversation(workspaceId, { name: 'Worker A2' }).id
  workerB1 = makeConversation(workspaceId, { name: 'Worker B1' }).id
  outsider = makeConversation(workspaceId, { name: 'Outsider' }).id

  seedTask({
    orchestratorConversationId: orchA,
    key: 'api',
    title: 'API endpoints',
    resourceId: 'backend',
    conversationId: workerA1,
    phase: 'delivered',
  })
  seedTask({
    orchestratorConversationId: orchA,
    key: 'ui',
    title: 'UI view',
    resourceId: null,
    conversationId: workerA2,
    phase: 'merged',
  })
  seedTask({
    orchestratorConversationId: orchB,
    key: 'ops',
    title: 'Ops pipeline',
    resourceId: 'infra',
    conversationId: workerB1,
    phase: 'merged',
  })
})

afterEach(() => {
  closeDb()
  rmSync(h.userData, { recursive: true, force: true })
})

describe('maestro queue persistence', () => {
  it('scopes to result and report from matching swarm workers across two swarms and returns summary counts', () => {
    insertPeerRow({
      messageId: 'a-result',
      fromConversationId: workerA1,
      toConversationId: orchA,
      kind: 'result',
      body: '  Finished\n\n  API   changes  ',
      createdAt: 1000,
    })
    insertPeerRow({
      messageId: 'a-report-merged',
      fromConversationId: workerA2,
      toConversationId: orchA,
      kind: 'report',
      resultStatus: null,
      body: 'Merged UI report',
      createdAt: 1100,
    })
    // Excluded from orchA: kind = 'message'
    insertPeerRow({
      messageId: 'a-message-ignored',
      fromConversationId: workerA1,
      toConversationId: orchA,
      kind: 'message',
      resultStatus: null,
      createdAt: 1200,
    })
    // Excluded from orchA: worker belongs to orchB, not orchA
    insertPeerRow({
      messageId: 'cross-swarm-ignored',
      fromConversationId: workerB1,
      toConversationId: orchA,
      kind: 'result',
      createdAt: 1300,
    })
    // Excluded from orchA: non-swarm conversation
    insertPeerRow({
      messageId: 'outsider-ignored',
      fromConversationId: outsider,
      toConversationId: orchA,
      kind: 'result',
      createdAt: 1400,
    })
    // Historical item in orchA with legacy error and no metadata row
    insertPeerRow({
      messageId: 'a-legacy-failed',
      fromConversationId: workerA1,
      toConversationId: orchA,
      kind: 'result',
      phase: 'failed',
      resultStatus: 'error',
      error: 'target-deleted',
      createdAt: 900,
      updatedAt: 950,
    })
    // Swarm B item
    insertPeerRow({
      messageId: 'b-result',
      fromConversationId: workerB1,
      toConversationId: orchB,
      kind: 'result',
      createdAt: 1500,
    })

    const summaryA = listMaestroQueue(orchA, 'summary')
    expect(summaryA).toEqual({
      items: [],
      nextCursor: null,
      paused: false,
      pending: 2,
      history: 1,
      mergedPending: 1,
    })

    const queueA = listMaestroQueue(orchA, 'queue')
    expect(queueA.items.map((item) => item.messageId)).toEqual(['a-result', 'a-report-merged'])
    expect(queueA.items[0]).toMatchObject({
      messageId: 'a-result',
      fromConversationId: workerA1,
      agent: 'backend',
      taskKey: 'api',
      title: 'API endpoints',
      taskPhase: 'delivered',
      kind: 'result',
      phase: 'queued',
      resultStatus: 'success',
      attempts: null,
      lastAttemptAt: null,
      admittedAt: null,
      turnId: null,
      batchId: null,
      reason: null,
      preview: 'Finished API changes',
      inFlight: false,
    })
    expect(queueA.items[1]).toMatchObject({
      messageId: 'a-report-merged',
      agent: '',
      taskKey: 'ui',
      taskPhase: 'merged',
      kind: 'report',
      resultStatus: null,
    })

    const historyA = listMaestroQueue(orchA, 'history')
    expect(historyA.items).toHaveLength(1)
    expect(historyA.items[0]).toMatchObject({
      messageId: 'a-legacy-failed',
      phase: 'failed',
      attempts: null,
      lastAttemptAt: null,
      admittedAt: null,
      turnId: null,
      batchId: null,
      reason: 'target-deleted',
      inFlight: false,
    })

    const queueB = listMaestroQueue(orchB, 'queue')
    expect(queueB.items.map((item) => item.messageId)).toEqual(['b-result'])
    expect(queueB).toMatchObject({
      pending: 1,
      history: 0,
      mergedPending: 1,
      paused: false,
    })
  })

  it('paginates queue oldest-first and history newest-first with stable keyset cursors across tied dates and caps at 50', () => {
    // 55 queued items with heavily tied created_at dates
    for (let i = 1; i <= 55; i++) {
      insertPeerRow({
        rowid: i * 10,
        messageId: `q-${String(i).padStart(2, '0')}`,
        fromConversationId: workerA1,
        toConversationId: orchA,
        kind: 'result',
        phase: 'queued',
        createdAt: i <= 25 ? 5000 : i <= 45 ? 6000 : 7000,
      })
    }

    // Limit > 50 clamps to 50
    const clamped = listMaestroQueue(orchA, 'queue', null, 120)
    expect(clamped.items).toHaveLength(50)
    expect(clamped.nextCursor).not.toBeNull()
    const rest = listMaestroQueue(orchA, 'queue', clamped.nextCursor, 120)
    expect(rest.items).toHaveLength(5)
    expect(rest.nextCursor).toBeNull()
    expect([...clamped.items, ...rest.items].map((i) => i.messageId)).toEqual(
      Array.from({ length: 55 }, (_, idx) => `q-${String(idx + 1).padStart(2, '0')}`)
    )

    // Small page walk across tied created_at with concurrent mutation of an earlier item
    const seenQueue: string[] = []
    let cursor: string | null = null
    for (let pageIndex = 0; pageIndex < 20; pageIndex++) {
      const page = listMaestroQueue(orchA, 'queue', cursor, 7)
      seenQueue.push(...page.items.map((i) => i.messageId))
      if (pageIndex === 0) {
        // Removing an already-seen item must not shift keyset pagination
        resolveMaestroReturns(orchA, ['q-01'], 'cancel')
      }
      cursor = page.nextCursor
      if (!cursor) break
    }
    expect(seenQueue).toEqual(Array.from({ length: 55 }, (_, idx) => `q-${String(idx + 1).padStart(2, '0')}`))

    // History pagination: newest first with tied updated_at
    const historyIds = ['h-1', 'h-2', 'h-3', 'h-4', 'h-5', 'h-6']
    historyIds.forEach((id, idx) => {
      insertPeerRow({
        rowid: 1000 + idx * 5,
        messageId: id,
        fromConversationId: workerA1,
        toConversationId: orchA,
        kind: 'report',
        resultStatus: null,
        phase: idx % 2 === 0 ? 'delivered' : 'cancelled',
        createdAt: 1000 + idx,
        updatedAt: idx < 3 ? 9000 : 9500,
      })
    })
    // Also remove q-01 from our history assertion or include it by setting its updated_at deterministically
    getDb().prepare("UPDATE conversation_peer_messages SET updated_at = 8000 WHERE message_id = 'q-01'").run()

    const seenHistory: string[] = []
    let hCursor: string | null = null
    for (;;) {
      const page = listMaestroQueue(orchA, 'history', hCursor, 2)
      seenHistory.push(...page.items.map((i) => i.messageId))
      hCursor = page.nextCursor
      if (!hCursor) break
    }
    // updatedAt 9500 (rowid desc: h-6, h-5, h-4), then 9000 (h-3, h-2, h-1), then 8000 (q-01)
    expect(seenHistory).toEqual(['h-6', 'h-5', 'h-4', 'h-3', 'h-2', 'h-1', 'q-01'])
  })

  it('persists pause per root across restarts and cascades deletion without touching another swarm', () => {
    expect(isMaestroQueuePaused(orchA)).toBe(false)
    expect(isMaestroQueuePaused(orchB)).toBe(false)

    setMaestroQueuePaused(orchA, true)
    expect(isMaestroQueuePaused(orchA)).toBe(true)
    expect(isMaestroQueuePaused(orchB)).toBe(false)
    expect(listMaestroQueue(orchA, 'summary').paused).toBe(true)
    expect(listMaestroQueue(orchB, 'summary').paused).toBe(false)

    restartDb()
    expect(isMaestroQueuePaused(orchA)).toBe(true)
    expect(isMaestroQueuePaused(orchB)).toBe(false)

    insertPeerRow({ messageId: 'a-1', fromConversationId: workerA1, toConversationId: orchA })
    insertPeerRow({ messageId: 'b-1', fromConversationId: workerB1, toConversationId: orchB })
    beginMaestroAttempt(['a-1', 'b-1'], 'batch-1')
    setMaestroQueuePaused(orchB, true)

    deleteConversation(orchA)
    expect(isMaestroQueuePaused(orchA)).toBe(false)
    expect(isMaestroQueuePaused(orchB)).toBe(true)
    expect(
      getDb().prepare('SELECT message_id FROM maestro_queue_metadata').all()
    ).toEqual([{ message_id: 'b-1' }])
    expect(
      getDb().prepare('SELECT orchestrator_conversation_id FROM maestro_queue_state').all()
    ).toEqual([{ orchestrator_conversation_id: orchB }])

    setMaestroQueuePaused(orchB, false)
    expect(isMaestroQueuePaused(orchB)).toBe(false)
  })

  it('handles resolveMaestroReturns scoping, merged-only dismiss, inFlight races, and result dedupe', () => {
    const resUnmerged = reservePeerMessage({
      messageId: 'a-unmerged',
      fromConversationId: workerA1,
      toConversationId: orchA,
      originKey: 'dispatch-result:d-api',
      dedupeKey: 'result',
      kind: 'result',
      body: 'API done',
      hop: 2,
      reportBack: false,
      resultStatus: 'success',
    }).record
    const resMerged = reservePeerMessage({
      messageId: 'a-merged',
      fromConversationId: workerA2,
      toConversationId: orchA,
      originKey: 'dispatch-result:d-ui',
      dedupeKey: 'result',
      kind: 'result',
      body: 'UI done',
      hop: 2,
      reportBack: false,
      resultStatus: 'success',
    }).record
    insertPeerRow({
      messageId: 'a-plain-msg',
      fromConversationId: workerA2,
      toConversationId: orchA,
      kind: 'message',
      resultStatus: null,
    })
    insertPeerRow({
      messageId: 'b-merged',
      fromConversationId: workerB1,
      toConversationId: orchB,
      kind: 'result',
    })

    expect(listMaestroQueue(orchA, 'queue').items.find(item => item.messageId === 'a-merged')?.attempts).toBe(0)
    // Dismiss allows ONLY merged queued returns of orchA
    const dismissRes = resolveMaestroReturns(
      orchA,
      [resUnmerged.messageId, resMerged.messageId, resMerged.messageId, 'a-plain-msg', 'b-merged', 'missing'],
      'dismiss'
    )
    expect(dismissRes).toEqual({
      resolved: ['a-merged'],
      unavailable: ['a-unmerged', 'a-plain-msg', 'b-merged', 'missing'],
    })
    expect(getPeerMessage('a-merged')?.phase).toBe('dismissed')
    expect(getPeerMessage('a-unmerged')?.phase).toBe('queued')
    expect(getPeerMessage('a-plain-msg')?.phase).toBe('queued')
    expect(getPeerMessage('b-merged')?.phase).toBe('queued')

    // Automatic result dedupe still holds after dismiss
    const dupMerged = reservePeerMessage({
      messageId: 'a-merged-dup',
      fromConversationId: workerA2,
      toConversationId: orchA,
      originKey: 'dispatch-result:d-ui',
      dedupeKey: 'result',
      kind: 'result',
      body: 'UI done again',
      hop: 2,
      reportBack: false,
      resultStatus: 'success',
    })
    expect(dupMerged).toMatchObject({ created: false, record: { messageId: 'a-merged', phase: 'dismissed' } })

    // Race 1: beginMaestroAttempt marks inFlight before async -> cancel is rejected
    beginMaestroAttempt(['a-unmerged'], 'batch-race')
    expect(listMaestroQueue(orchA, 'queue').items[0]).toMatchObject({
      messageId: 'a-unmerged',
      inFlight: true,
      attempts: 1,
      batchId: 'batch-race',
    })
    expect(resolveMaestroReturns(orchA, ['a-unmerged'], 'cancel')).toEqual({
      resolved: [],
      unavailable: ['a-unmerged'],
    })

    // Release inFlight with transient reason -> now cancel succeeds and preserves prior attempt metadata
    finishMaestroAttempt(['a-unmerged'], 'busy')
    expect(listMaestroQueue(orchA, 'queue').items[0]).toMatchObject({
      messageId: 'a-unmerged',
      inFlight: false,
      attempts: 1,
      reason: 'busy',
    })
    expect(resolveMaestroReturns(orchA, ['a-unmerged'], 'cancel')).toEqual({
      resolved: ['a-unmerged'],
      unavailable: [],
    })
    expect(listMaestroQueue(orchA, 'history').items.find((i) => i.messageId === 'a-unmerged')).toMatchObject({
      phase: 'cancelled',
      attempts: 1,
      reason: 'busy',
      inFlight: false,
    })

    // Race 2: stale beginMaestroAttempt and admitMaestroReturns after cancel are ignored
    beginMaestroAttempt(['a-unmerged'], 'stale-batch')
    admitMaestroReturns(['a-unmerged'], 'stale-turn')
    expect(getPeerMessage('a-unmerged')?.phase).toBe('cancelled')
    expect(listMaestroQueue(orchA, 'history').items.find((i) => i.messageId === 'a-unmerged')).toMatchObject({
      phase: 'cancelled',
      attempts: 1,
      admittedAt: null,
      turnId: null,
      inFlight: false,
    })
  })

  it('admits returns atomically inside an outer SQL transaction and rolls back on failure', () => {
    insertPeerRow({ messageId: 'm-1', fromConversationId: workerA1, toConversationId: orchA })
    insertPeerRow({ messageId: 'm-2', fromConversationId: workerA2, toConversationId: orchA })

    beginMaestroAttempt(['m-1', 'm-2'], 'batch-admit')
    finishMaestroAttempt(['m-1', 'm-2'], 'busy')
    beginMaestroAttempt(['m-1', 'm-2'], 'batch-admit-2')

    // Rolled back outer transaction leaves both queued and inFlight
    expect(() =>
      transaction(() => {
        admitMaestroReturns(['m-1', 'm-2'], 'turn-rolled-back')
        throw new Error('chat save failed')
      })
    ).toThrow('chat save failed')

    const afterRollback = listMaestroQueue(orchA, 'queue').items
    expect(afterRollback.map((i) => [i.messageId, i.phase, i.inFlight, i.admittedAt, i.turnId, i.attempts])).toEqual([
      ['m-1', 'queued', true, null, null, 2],
      ['m-2', 'queued', true, null, null, 2],
    ])

    // Committed outer transaction sets phase=delivered, admittedAt, turnId, clears inFlight and reason
    transaction(() => {
      admitMaestroReturns(['m-1', 'm-2'], 'turn-committed')
    })
    // Post-admission finishMaestroAttempt(..., null) must keep admitted fields intact
    finishMaestroAttempt(['m-1', 'm-2'], null)

    expect(listMaestroQueue(orchA, 'summary')).toMatchObject({ pending: 0, history: 2, mergedPending: 0 })
    const history = listMaestroQueue(orchA, 'history').items
    for (const item of history) {
      expect(item.phase).toBe('delivered')
      expect(item.turnId).toBe('turn-committed')
      expect(item.admittedAt).toBeTypeOf('number')
      expect(item.inFlight).toBe(false)
      expect(item.attempts).toBe(2)
      expect(item.batchId).toBe('batch-admit-2')
      expect(item.reason).toBeNull()
    }
    expect(resolveMaestroReturns(orchA, ['m-1', 'm-2'], 'cancel')).toEqual({
      resolved: [],
      unavailable: ['m-1', 'm-2'],
    })
  })

  it('recovers interrupted in-flight attempts on startup without touching admitted items', () => {
    insertPeerRow({ messageId: 'crashed', fromConversationId: workerA1, toConversationId: orchA })
    insertPeerRow({ messageId: 'admitted', fromConversationId: workerA2, toConversationId: orchA })

    beginMaestroAttempt(['crashed'], 'batch-crash')
    beginMaestroAttempt(['admitted'], 'batch-ok')
    admitMaestroReturns(['admitted'], 'turn-ok')

    // Simulate process restart before crashed finished
    restartDb()

    expect(listMaestroQueue(orchA, 'queue').items[0]).toMatchObject({
      messageId: 'crashed',
      inFlight: true,
      attempts: 1,
      admittedAt: null,
    })
    expect(resolveMaestroReturns(orchA, ['crashed'], 'cancel')).toEqual({
      resolved: [],
      unavailable: ['crashed'],
    })

    recoverMaestroAttempts()

    expect(listMaestroQueue(orchA, 'queue').items[0]).toMatchObject({
      messageId: 'crashed',
      inFlight: false,
      attempts: 1,
      batchId: 'batch-crash',
      admittedAt: null,
    })
    expect(listMaestroQueue(orchA, 'history').items[0]).toMatchObject({
      messageId: 'admitted',
      phase: 'delivered',
      turnId: 'turn-ok',
      inFlight: false,
    })

    // Recovered item can now retry (attempts -> 2) or be cancelled
    beginMaestroAttempt(['crashed'], 'batch-retry')
    expect(listMaestroQueue(orchA, 'queue').items[0]).toMatchObject({ attempts: 2, inFlight: true })
    finishMaestroAttempt(['crashed'], null)
    expect(resolveMaestroReturns(orchA, ['crashed'], 'cancel')).toEqual({
      resolved: ['crashed'],
      unavailable: [],
    })
  })

  it('clears pause state and queue metadata during local data reset', async () => {
    setMaestroQueuePaused(orchA, true)
    insertPeerRow({ messageId: 'reset-1', fromConversationId: workerA1, toConversationId: orchA })
    beginMaestroAttempt(['reset-1'], 'batch-reset')

    await resetLocalAppData({ stopConversation: vi.fn(), stopWorkspace: vi.fn() })

    expect(getDb().prepare('SELECT COUNT(*) AS n FROM maestro_queue_state').get()).toEqual({ n: 0 })
    expect(getDb().prepare('SELECT COUNT(*) AS n FROM maestro_queue_metadata').get()).toEqual({ n: 0 })
    expect(getDb().prepare('SELECT COUNT(*) AS n FROM maestro_swarm_tasks').get()).toEqual({ n: 0 })
    expect(getDb().prepare('SELECT COUNT(*) AS n FROM conversation_peer_messages').get()).toEqual({ n: 0 })
    expect(isMaestroQueuePaused(orchA)).toBe(false)
  })

  it('migrates a legacy database and leaves unknown queue metadata null', () => {
    const db = getDb()
    db.exec(`
      DROP TABLE IF EXISTS maestro_queue_metadata;
      DROP TABLE IF EXISTS maestro_queue_state;
      DROP TABLE conversation_peer_messages;
      CREATE TABLE conversation_peer_messages (
        message_id TEXT PRIMARY KEY,
        from_conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        to_conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        origin_key TEXT NOT NULL,
        dedupe_key TEXT NOT NULL,
        kind TEXT NOT NULL CHECK(kind IN ('message','report','result')),
        body TEXT NOT NULL,
        hop INTEGER NOT NULL,
        report_back INTEGER NOT NULL DEFAULT 0,
        result_status TEXT CHECK(result_status IN ('success','error','cancelled')),
        phase TEXT NOT NULL CHECK(phase IN ('queued','delivered','reported','failed')),
        error TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE(from_conversation_id, origin_key, dedupe_key)
      );
      CREATE INDEX idx_peer_messages_to ON conversation_peer_messages(to_conversation_id, phase, created_at);
      CREATE INDEX idx_peer_messages_from ON conversation_peer_messages(from_conversation_id, to_conversation_id);
    `)
    insertPeerRow({
      rowid: 4,
      messageId: 'legacy-q',
      fromConversationId: workerA1,
      toConversationId: orchA,
      kind: 'result',
      phase: 'queued',
      createdAt: 1000,
    })
    insertPeerRow({
      rowid: 11,
      messageId: 'legacy-d',
      fromConversationId: workerA2,
      toConversationId: orchA,
      kind: 'report',
      resultStatus: null,
      phase: 'delivered',
      createdAt: 1000,
      updatedAt: 1200,
    })

    restartDb()

    const q = listMaestroQueue(orchA, 'queue')
    expect(q.items).toHaveLength(1)
    expect(q.items[0]).toMatchObject({
      messageId: 'legacy-q',
      attempts: null,
      lastAttemptAt: null,
      admittedAt: null,
      turnId: null,
      batchId: null,
      reason: null,
      inFlight: false,
    })

    const hist = listMaestroQueue(orchA, 'history')
    expect(hist.items).toHaveLength(1)
    expect(hist.items[0]).toMatchObject({
      messageId: 'legacy-d',
      attempts: null,
      lastAttemptAt: null,
      admittedAt: null,
      turnId: null,
      batchId: null,
      reason: null,
      inFlight: false,
    })

    // Post-migration cancel works against the migrated CHECK constraint
    expect(resolveMaestroReturns(orchA, ['legacy-q'], 'cancel')).toEqual({
      resolved: ['legacy-q'],
      unavailable: [],
    })
    expect(transitionPeerMessage('legacy-q', ['cancelled'], 'cancelled')).toBe(true)
  })
})
