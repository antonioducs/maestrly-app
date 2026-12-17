import { readFileSync } from 'node:fs'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { resources } from '../../src/shared/i18n/resources'
import type {
  MaestroQueueAction,
  MaestroQueueItem,
  MaestroQueuePage,
  MaestroQueueResolution,
  MaestroSwarmTask,
} from '../../src/shared/maestro-swarm'
import {
  createMaestroQueueController,
  EMPTY_MAESTRO_QUEUE_STATE,
  type MaestroQueueHostApi,
  type MaestroQueueState,
} from '../../src/renderer/lib/use-maestro-swarm'
import {
  formatQueueDuration,
  groupQueueItems,
  MaestroQueuePanel,
  type MaestroQueuePanelProps,
} from '../../src/renderer/components/chat/MaestroQueuePanel'
import { MaestroActivityPillView } from '../../src/renderer/components/chat/MaestroActivityPill'
import { ChatWindowEnvironment } from '../../src/renderer/lib/chat-window-context'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, values?: Record<string, unknown>) => (values ? `${key} ${JSON.stringify(values)}` : key),
    i18n: { language: 'en' },
  }),
}))

function lookup(catalog: unknown, key: string): unknown {
  return key.split('.').reduce<unknown>((node, part) => (node as Record<string, unknown> | undefined)?.[part], catalog)
}

function makeQueueItem(patch: Partial<MaestroQueueItem> = {}): MaestroQueueItem {
  return {
    messageId: 'msg-1',
    fromConversationId: 'conv-worker-1',
    agent: 'worker-alpha',
    taskKey: 'task-a',
    title: 'Implement queue panel',
    taskPhase: 'delivered',
    kind: 'report',
    phase: 'queued',
    resultStatus: null,
    attempts: 1,
    lastAttemptAt: 1_700_000_005_000,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_010_000,
    admittedAt: null,
    turnId: null,
    batchId: null,
    reason: null,
    preview: 'Worker report preview payload',
    inFlight: false,
    ...patch,
  }
}

function makePage(patch: Partial<MaestroQueuePage> = {}): MaestroQueuePage {
  return {
    items: [],
    nextCursor: null,
    paused: false,
    pending: 0,
    history: 0,
    mergedPending: 0,
    ...patch,
  }
}

function makeTask(patch: Partial<MaestroSwarmTask> = {}): MaestroSwarmTask {
  return {
    orchestratorConversationId: 'conv-orch',
    key: 'a',
    title: 'Task Alpha',
    resourceId: 'worker-alpha',
    dependsOn: [],
    conversationId: 'conv-worker-1',
    branch: 'maestro/a',
    baseCommit: 'abc123',
    implementMode: null,
    phase: 'implementing',
    changesReason: null,
    reviewRound: 0,
    note: null,
    mergedCommit: null,
    createdAt: 1_000,
    updatedAt: 2_000,
    ...patch,
  }
}

function makeDeferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function createFakeHostApi() {
  const listeners = new Set<(payload: { conversationId: string }) => void>()
  const chatMaestroQueueGet = vi.fn<MaestroQueueHostApi['chatMaestroQueueGet']>()
  const chatMaestroQueuePause = vi.fn<MaestroQueueHostApi['chatMaestroQueuePause']>(async () => undefined)
  const chatMaestroQueueResolve = vi.fn<MaestroQueueHostApi['chatMaestroQueueResolve']>(
    async (_id: string, messageIds: string[], _action: MaestroQueueAction): Promise<MaestroQueueResolution> => ({
      resolved: messageIds,
      unavailable: [],
    })
  )
  const onMaestroSwarmChanged = vi.fn((callback: (payload: { conversationId: string }) => void) => {
    listeners.add(callback)
    return () => {
      listeners.delete(callback)
    }
  })

  return {
    api: {
      chatMaestroQueueGet,
      chatMaestroQueuePause,
      chatMaestroQueueResolve,
      onMaestroSwarmChanged,
    } satisfies MaestroQueueHostApi,
    emit(conversationId: string) {
      for (const listener of [...listeners]) listener({ conversationId })
    },
    listenerCount() {
      return listeners.size
    },
  }
}

const plain = (html: string) => html.replaceAll('&quot;', '"').replaceAll('&#x27;', "'")

afterEach(() => {
  vi.useRealTimers()
})

describe('Maestro swarm renderer contract', () => {
  it('mounts the unified MaestroActivityPill in ChatView with subagentSessions and removes maestroRuns', () => {
    const view = readFileSync('src/renderer/components/chat/ChatView.tsx', 'utf8')
    expect(view).toContain('<MaestroActivityPill conversationId={conversationId} subagentSessions={subagentSessions} />')
    expect(view).not.toContain('maestroRuns')
    expect(view).not.toContain('type MaestroRun')
    expect(view).not.toContain("from './OrchestrationRun'")
  })

  it('implements the unified swarm + subagents activity pill with stop confirmation, tabs, and row navigation', () => {
    const pill = readFileSync('src/renderer/components/chat/MaestroActivityPill.tsx', 'utf8')
    expect(pill).toContain('useMaestroSwarm(')
    expect(pill).toContain('useMaestroQueue(')
    expect(pill).toContain("t('maestro.swarm.title')")
    expect(pill).toContain("t('maestro.swarm.progress'")
    expect(pill).toContain("t('maestro.swarm.stop')")
    expect(pill).toContain("t('maestro.swarm.confirmStop')")
    expect(pill).toContain("t('maestro.swarm.subagents')")
    expect(pill).toContain('ownerWindow.confirm(')
    expect(pill).toContain('chatMaestroSwarmStop(')
    expect(pill).toContain('openConversationById(')
    expect(pill).toContain('SubagentActivityList')
    expect(pill).toContain('MaestroQueuePanel')
    expect(pill).toContain('maestro-queue-tab')
    expect(pill).toContain('maestro-history-tab')
    expect(pill).toContain('right-[max(0.75rem,calc((100%_-_var(--container-3xl))/2))]')
    expect(pill).not.toContain('OrchestrationGroups')
    expect(pill).not.toContain('maestro.run.')
  })

  it('extracts SubagentActivityList from SubagentActivityPill for reuse by both pills', () => {
    const subagentPill = readFileSync('src/renderer/components/chat/SubagentActivityPill.tsx', 'utf8')
    expect(subagentPill).toContain('export function SubagentActivityList(')
    expect(subagentPill).toContain('<SubagentActivityList')
  })

  it('provides useMaestroSwarm, useMaestroSwarmPhases, and useMaestroQueue hooks wired to host APIs', () => {
    const hook = readFileSync('src/renderer/lib/use-maestro-swarm.ts', 'utf8')
    expect(hook).toContain('export function useMaestroSwarm(')
    expect(hook).toContain('export function useMaestroSwarmPhases(')
    expect(hook).toContain('export function useMaestroQueue(')
    expect(hook).toContain('chatMaestroSwarmGet')
    expect(hook).toContain('chatMaestroQueueGet')
    expect(hook).toContain('chatMaestroQueuePause')
    expect(hook).toContain('chatMaestroQueueResolve')
    expect(hook).toContain('onMaestroSwarmChanged')
    expect(hook).not.toContain('window.api.')
  })

  it('renders SwarmPhaseBadge in Maestro dispatch folder child rows and fetches phases at the list level', () => {
    const badge = readFileSync('src/renderer/components/sidebar/SwarmPhaseBadge.tsx', 'utf8')
    const rows = readFileSync('src/renderer/components/sidebar/conv-rows.tsx', 'utf8')
    const list = readFileSync('src/renderer/components/sidebar/WorkspaceConvList.tsx', 'utf8')

    expect(badge).toContain('export function SwarmPhaseBadge(')
    expect(badge).toContain('maestro.swarm.phase.changesReview')
    expect(badge).toContain('maestro.swarm.phase.changesConflict')
    expect(rows).toContain('SwarmPhaseBadge')
    expect(rows).not.toContain('useMaestroSwarmPhases(')
    expect(list).toContain('useMaestroSwarmPhases(')
  })

  it('defines every maestro.swarm and maestro.queue i18n key in both en and pt-BR chat catalogs', () => {
    const requiredKeys: Record<string, { en: string; ptBR: string }> = {
      'maestro.swarm.title': { en: 'Swarm', ptBR: 'Swarm' },
      'maestro.swarm.progress': { en: '{{merged}}/{{total}} merged', ptBR: '{{merged}}/{{total}} integradas' },
      'maestro.swarm.subagents': { en: 'Subagents', ptBR: 'Subagentes' },
      'maestro.swarm.subagentsCount_one': { en: '{{count}} subagent', ptBR: '{{count}} subagente' },
      'maestro.swarm.subagentsCount_other': { en: '{{count}} subagents', ptBR: '{{count}} subagentes' },
      'maestro.swarm.stop': { en: 'Stop swarm', ptBR: 'Parar swarm' },
      'maestro.swarm.confirmStop': {
        en: 'Stop the orchestrator and every running worker conversation?',
        ptBR: 'Parar a orquestradora e todas as conversas de worker em andamento?',
      },
      'maestro.swarm.phase.queued': { en: 'queued', ptBR: 'fila' },
      'maestro.swarm.phase.planning': { en: 'planning', ptBR: 'planejando' },
      'maestro.swarm.phase.plan_review': { en: 'plan review', ptBR: 'plano' },
      'maestro.swarm.phase.implementing': { en: 'implementing', ptBR: 'implementando' },
      'maestro.swarm.phase.delivered': { en: 'delivered', ptBR: 'entregue' },
      'maestro.swarm.phase.reviewing': { en: 'review', ptBR: 'review' },
      'maestro.swarm.phase.changesReview': { en: 'changes r{{round}}', ptBR: 'ajuste r{{round}}' },
      'maestro.swarm.phase.changesConflict': { en: 'conflict', ptBR: 'conflito' },
      'maestro.swarm.phase.merged': { en: 'merged', ptBR: 'merged' },
      'maestro.swarm.phase.blocked': { en: 'blocked', ptBR: 'bloqueado' },
      'maestro.swarm.phase.failed': { en: 'failed', ptBR: 'falhou' },
      'maestro.swarm.phase.cancelled': { en: 'cancelled', ptBR: 'cancelado' },
      'maestro.swarm.tabs.agents': { en: 'Agents', ptBR: 'Agentes' },
      'maestro.swarm.tabs.queue': { en: 'Queue', ptBR: 'Fila' },
      'maestro.swarm.tabs.history': { en: 'History', ptBR: 'Histórico' },
      'maestro.queue.pause': { en: 'Pause', ptBR: 'Pausar' },
      'maestro.queue.resume': { en: 'Resume', ptBR: 'Retomar' },
      'maestro.queue.cancelSelected': { en: 'Cancel selected', ptBR: 'Cancelar selecionados' },
      'maestro.queue.attemptsUnknown': { en: 'Attempts: unknown', ptBR: 'Tentativas indisponíveis' },
      'maestro.queue.mergedMarker': { en: 'Merged', ptBR: 'Integrada' },
      'maestro.queue.inFlight': { en: 'Already starting', ptBR: 'Já iniciando' },
    }

    for (const [key, expected] of Object.entries(requiredKeys)) {
      expect(lookup(resources.en.chat, key), `en ${key}`).toBe(expected.en)
      expect(lookup(resources['pt-BR'].chat, key), `pt-BR ${key}`).toBe(expected.ptBR)
    }
  })
})

describe('Maestro queue controller (summary, pagination, coalescing, stale discard)', () => {
  it('fetches summary when closed and paginates with deduplication when open', async () => {
    const host = createFakeHostApi()
    const page1Item = makeQueueItem({ messageId: 'm-1' })
    const page2Item = makeQueueItem({ messageId: 'm-2', taskKey: 'task-b', title: 'Second task' })

    host.api.chatMaestroQueueGet
      .mockResolvedValueOnce(makePage({ paused: true, pending: 3, history: 5, mergedPending: 1 }))
      .mockResolvedValueOnce(
        makePage({ items: [page1Item], nextCursor: 'cursor-2', paused: true, pending: 3, history: 5, mergedPending: 1 })
      )
      .mockResolvedValueOnce(
        makePage({
          items: [page1Item, page2Item],
          nextCursor: null,
          paused: true,
          pending: 3,
          history: 5,
          mergedPending: 1,
        })
      )

    let latest: MaestroQueueState = EMPTY_MAESTRO_QUEUE_STATE
    const controller = createMaestroQueueController((state) => {
      latest = state
    }, { pageSize: 10, coalesceMs: 50 })

    controller.setTarget(host.api, 'conv-orch', 'summary')
    await vi.waitFor(() => expect(latest.pending).toBe(3))
    expect(host.api.chatMaestroQueueGet).toHaveBeenNthCalledWith(1, 'conv-orch', 'summary')
    expect(latest.items).toEqual([])
    expect(latest.paused).toBe(true)
    expect(latest.history).toBe(5)
    expect(latest.mergedPending).toBe(1)

    controller.setTarget(host.api, 'conv-orch', 'queue')
    await vi.waitFor(() => expect(latest.items.map((item) => item.messageId)).toEqual(['m-1']))
    expect(host.api.chatMaestroQueueGet).toHaveBeenNthCalledWith(2, 'conv-orch', 'queue', null, 10)
    expect(latest.nextCursor).toBe('cursor-2')

    await controller.loadMore()
    expect(host.api.chatMaestroQueueGet).toHaveBeenNthCalledWith(3, 'conv-orch', 'queue', 'cursor-2', 10)
    expect(latest.items.map((item) => item.messageId)).toEqual(['m-1', 'm-2'])
    expect(latest.nextCursor).toBeNull()

    controller.dispose()
    expect(host.listenerCount()).toBe(0)
  })

  it('refreshes 120 loaded returns without exceeding the host page size', async () => {
    const host = createFakeHostApi()
    const rows = Array.from({ length: 120 }, (_, index) => makeQueueItem({ messageId: String(index) }))
    host.api.chatMaestroQueueGet.mockImplementation(async (_id, _view, cursor, limit = 50) => {
      const start = Number(cursor ?? 0)
      const end = start + limit
      return makePage({
        items: rows.slice(start, end),
        pending: rows.length,
        nextCursor: end < rows.length ? String(end) : null,
      })
    })
    let latest = EMPTY_MAESTRO_QUEUE_STATE
    const controller = createMaestroQueueController(
      (state) => {
        latest = state
      },
      { pageSize: 50 }
    )
    controller.setTarget(host.api, 'root', 'queue')
    await vi.waitFor(() => expect(latest.items).toHaveLength(50))
    await controller.loadMore()
    await controller.loadMore()
    expect(latest.items).toHaveLength(120)
    rows.shift()
    controller.refresh()
    await vi.waitFor(() => expect(latest.items).toEqual(rows))
    expect(host.api.chatMaestroQueueGet.mock.calls.every((call) => (call[3] ?? 50) <= 50)).toBe(true)
    controller.dispose()
  })

  it('coalesces bursts of live swarm events and runs one trailing refresh when events arrive mid-flight', async () => {
    vi.useFakeTimers()
    const host = createFakeHostApi()
    const initial = makeDeferred<MaestroQueuePage>()
    const burst = makeDeferred<MaestroQueuePage>()
    const trailing = makeDeferred<MaestroQueuePage>()

    host.api.chatMaestroQueueGet
      .mockReturnValueOnce(initial.promise)
      .mockReturnValueOnce(burst.promise)
      .mockReturnValueOnce(trailing.promise)

    let latest: MaestroQueueState = EMPTY_MAESTRO_QUEUE_STATE
    const controller = createMaestroQueueController((state) => {
      latest = state
    }, { coalesceMs: 50 })

    controller.setTarget(host.api, 'conv-orch', 'summary')
    expect(host.api.chatMaestroQueueGet).toHaveBeenCalledTimes(1)

    // Unrelated conversation events are ignored.
    host.emit('other-conv')
    initial.resolve(makePage({ pending: 1 }))
    await Promise.resolve()
    await Promise.resolve()
    expect(latest.pending).toBe(1)

    // Five rapid events coalesce into a single IPC refresh.
    host.emit('conv-orch')
    host.emit('conv-orch')
    host.emit('conv-orch')
    host.emit('conv-orch')
    host.emit('conv-orch')
    expect(host.api.chatMaestroQueueGet).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(50)
    expect(host.api.chatMaestroQueueGet).toHaveBeenCalledTimes(2)

    // Events arriving while the burst fetch is in-flight schedule one trailing refresh.
    host.emit('conv-orch')
    host.emit('conv-orch')
    burst.resolve(makePage({ pending: 2 }))
    await Promise.resolve()
    await Promise.resolve()
    expect(latest.pending).toBe(2)
    expect(host.api.chatMaestroQueueGet).toHaveBeenCalledTimes(2)

    await vi.advanceTimersByTimeAsync(50)
    expect(host.api.chatMaestroQueueGet).toHaveBeenCalledTimes(3)
    trailing.resolve(makePage({ pending: 4 }))
    await Promise.resolve()
    await Promise.resolve()
    expect(latest.pending).toBe(4)

    controller.dispose()
  })

  it('discards stale responses across conversation and host switches', async () => {
    const hostA = createFakeHostApi()
    const hostB = createFakeHostApi()
    const conv1Req = makeDeferred<MaestroQueuePage>()
    const conv2Req = makeDeferred<MaestroQueuePage>()
    const hostBReq = makeDeferred<MaestroQueuePage>()

    hostA.api.chatMaestroQueueGet.mockReturnValueOnce(conv1Req.promise).mockReturnValueOnce(conv2Req.promise)
    hostB.api.chatMaestroQueueGet.mockReturnValueOnce(hostBReq.promise)

    let latest: MaestroQueueState = EMPTY_MAESTRO_QUEUE_STATE
    const controller = createMaestroQueueController((state) => {
      latest = state
    })

    controller.setTarget(hostA.api, 'conv-1', 'queue')
    controller.setTarget(hostA.api, 'conv-2', 'queue')
    // Immediately cleared on conversation switch.
    expect(latest.items).toEqual([])
    expect(latest.pending).toBe(0)

    conv2Req.resolve(makePage({ items: [makeQueueItem({ messageId: 'conv-2-msg' })], pending: 1 }))
    await vi.waitFor(() => expect(latest.items.map((item) => item.messageId)).toEqual(['conv-2-msg']))

    // Late conv-1 response is discarded.
    conv1Req.resolve(makePage({ items: [makeQueueItem({ messageId: 'stale-conv-1' })], pending: 9 }))
    await Promise.resolve()
    await Promise.resolve()
    expect(latest.items.map((item) => item.messageId)).toEqual(['conv-2-msg'])
    expect(latest.pending).toBe(1)

    // Switch to host B: unsubscribes host A, clears state, ignores late host A events.
    controller.setTarget(hostB.api, 'conv-2', 'queue')
    expect(hostA.listenerCount()).toBe(0)
    expect(hostB.listenerCount()).toBe(1)
    expect(latest.items).toEqual([])
    expect(latest.pending).toBe(0)

    hostBReq.resolve(makePage({ items: [makeQueueItem({ messageId: 'host-b-msg' })], pending: 2 }))
    await vi.waitFor(() => expect(latest.items.map((item) => item.messageId)).toEqual(['host-b-msg']))
    expect(latest.pending).toBe(2)

    controller.dispose()
  })

  it('handles pause, cancel with unavailable items, and multi-page dismissMerged', async () => {
    const host = createFakeHostApi()
    const merged1 = makeQueueItem({ messageId: 'm-merged-1', taskPhase: 'merged' })
    const unmerged = makeQueueItem({ messageId: 'm-open', taskPhase: 'delivered' })
    const merged2 = makeQueueItem({ messageId: 'm-merged-2', taskPhase: 'merged' })

    host.api.chatMaestroQueueGet
      // initial queue page 1
      .mockResolvedValueOnce(
        makePage({ items: [merged1, unmerged], nextCursor: 'p2', paused: false, pending: 3, mergedPending: 2 })
      )
      // refresh after pause
      .mockResolvedValueOnce(
        makePage({ items: [merged1, unmerged], nextCursor: 'p2', paused: true, pending: 3, mergedPending: 2 })
      )
      // refresh after cancel
      .mockResolvedValueOnce(
        makePage({ items: [merged1], nextCursor: 'p2', paused: true, pending: 2, mergedPending: 2 })
      )
      // page 2 fetch during dismissMerged to collect remaining merged items
      .mockResolvedValueOnce(
        makePage({ items: [merged2], nextCursor: null, paused: true, pending: 2, mergedPending: 2 })
      )
      // refresh after dismiss
      .mockResolvedValueOnce(makePage({ items: [], nextCursor: null, paused: true, pending: 0, mergedPending: 0 }))

    host.api.chatMaestroQueueResolve
      .mockResolvedValueOnce({ resolved: ['m-open'], unavailable: ['m-in-flight'] })
      .mockResolvedValueOnce({ resolved: ['m-merged-1', 'm-merged-2'], unavailable: [] })

    let latest: MaestroQueueState = EMPTY_MAESTRO_QUEUE_STATE
    const controller = createMaestroQueueController((state) => {
      latest = state
    })

    controller.setTarget(host.api, 'conv-orch', 'queue')
    await vi.waitFor(() => expect(latest.items).toHaveLength(2))

    await controller.setPaused(true)
    expect(host.api.chatMaestroQueuePause).toHaveBeenCalledWith('conv-orch', true)
    await vi.waitFor(() => expect(latest.paused).toBe(true))

    const cancelResult = await controller.resolve(['m-open', 'm-in-flight'], 'cancel')
    expect(cancelResult).toEqual({ resolved: ['m-open'], unavailable: ['m-in-flight'] })
    expect(host.api.chatMaestroQueueResolve).toHaveBeenNthCalledWith(
      1,
      'conv-orch',
      ['m-open', 'm-in-flight'],
      'cancel'
    )

    const dismissResult = await controller.dismissMerged()
    expect(dismissResult).toEqual({ resolved: ['m-merged-1', 'm-merged-2'], unavailable: [] })
    expect(host.api.chatMaestroQueueResolve).toHaveBeenNthCalledWith(
      2,
      'conv-orch',
      ['m-merged-1', 'm-merged-2'],
      'dismiss'
    )

    controller.dispose()
  })
})

describe('MaestroQueuePanel rendering & helpers', () => {
  it('groups batchId deliveries of 2+ items while preserving order and keeping singletons ungrouped', () => {
    const a = makeQueueItem({ messageId: 'a', batchId: 'batch-1' })
    const solo = makeQueueItem({ messageId: 'solo', batchId: 'batch-solo' })
    const b = makeQueueItem({ messageId: 'b', batchId: 'batch-1' })
    const none = makeQueueItem({ messageId: 'none', batchId: null })

    const grouped = groupQueueItems([a, solo, b, none])
    expect(grouped).toEqual([
      { kind: 'batch', batchId: 'batch-1', items: [a, b] },
      { kind: 'single', item: solo },
      { kind: 'single', item: none },
    ])
  })

  it('formats wait durations across sub-second, seconds, minutes, hours, and days', () => {
    expect(formatQueueDuration(400, '< 1s')).toBe('< 1s')
    expect(formatQueueDuration(14_000, '< 1s')).toBe('14s')
    expect(formatQueueDuration(135_000, '< 1s')).toBe('2m 15s')
    expect(formatQueueDuration(3_900_000, '< 1s')).toBe('1h 5m')
    expect(formatQueueDuration(93_600_000, '< 1s')).toBe('1d 2h')
  })

  it('renders queue controls, testids, checkboxes inside items, merged markers, legacy unknown attempts, previews, and starting notices', () => {
    const now = 1_700_000_065_000
    const mergedItem = makeQueueItem({
      messageId: 'msg-merged',
      agent: 'neon',
      taskKey: 'auth-fix',
      title: 'Fix auth middleware',
      taskPhase: 'merged',
      attempts: null,
      createdAt: now - 45_000,
      preview: 'Merged branch output preview',
      reason: 'Waiting for turn slot',
    })
    const startingItem = makeQueueItem({
      messageId: 'msg-starting',
      agent: 'hydro',
      taskKey: 'ui-polish',
      title: 'Polish header',
      inFlight: true,
      attempts: 2,
      createdAt: now - 12_000,
      preview: 'Starting delivery body',
    })

    const props: MaestroQueuePanelProps = {
      mode: 'queue',
      items: [mergedItem, startingItem],
      nextCursor: 'next-1',
      paused: true,
      mergedPending: 1,
      loading: false,
      loadingMore: false,
      mutating: false,
      error: null,
      now,
      selectedIds: new Set(['msg-merged']),
      expandedIds: new Set(['msg-merged']),
      notice: { resolved: 1, unavailable: 1 },
      confirmingDismiss: true,
      onToggleSelect: vi.fn(),
      onToggleSelectAll: vi.fn(),
      onToggleExpand: vi.fn(),
      onTogglePause: vi.fn(),
      onCancelItems: vi.fn(),
      onRequestDismissMerged: vi.fn(),
      onCancelDismissMerged: vi.fn(),
      onConfirmDismissMerged: vi.fn(),
      onDismissNotice: vi.fn(),
      onLoadMore: vi.fn(),
      onRetry: vi.fn(),
      onOpenConversation: vi.fn(),
    }

    const env = { document: { defaultView: {} } as Document, portalContainer: {} as HTMLElement }
    const html = plain(
      renderToStaticMarkup(
        createElement(ChatWindowEnvironment.Provider, { value: env }, createElement(MaestroQueuePanel, props))
      )
    )

    // Required E2E testids
    expect(html).toContain('data-testid="maestro-queue-pause"')
    expect(html).toContain('data-testid="maestro-queue-cancel-selected"')
    expect(html).toContain('data-testid="maestro-queue-dismiss"')
    expect(html).toContain('data-testid="maestro-queue-item"')
    // Checkbox inside maestro-queue-item
    expect(html).toMatch(/data-testid="maestro-queue-item"[\s\S]*?<input[^>]*type="checkbox"/)

    // Paused banner, merged marker, legacy unknown attempts, numeric attempts, wait time, preview, reason, starting notice
    expect(html).toContain('maestro.queue.pausedBanner')
    expect(html).toContain('maestro.queue.mergedMarker')
    expect(html).toContain('maestro.queue.attemptsUnknown')
    expect(html).toContain('maestro.queue.attemptsCount {"count":2}')
    expect(html).toContain('maestro.queue.waiting {"duration":"45s"}')
    expect(html).toContain('Merged branch output preview')
    expect(html).toContain('Waiting for turn slot')
    expect(html).toContain('maestro.queue.inFlight')
    expect(html).toContain('maestro.queue.unavailablePartial {"count":1,"resolved":1}')
    expect(html).toContain('maestro.queue.loadMore')
    // Confirmation dialog with count
    expect(html).toContain('role="dialog"')
    expect(html).toContain('maestro.queue.dismissMergedMessage {"count":1}')
  })

  it('visually groups batchId deliveries in history while keeping each individual item accessible', () => {
    const now = 1_700_000_100_000
    const batchA = makeQueueItem({
      messageId: 'h-1',
      agent: 'neon',
      taskKey: 'a',
      title: 'Batch task A',
      phase: 'delivered',
      resultStatus: 'success',
      batchId: 'batch-xyz',
      admittedAt: now - 30_000,
      createdAt: now - 50_000,
      attempts: 1,
    })
    const batchB = makeQueueItem({
      messageId: 'h-2',
      agent: 'hydro',
      taskKey: 'b',
      title: 'Batch task B',
      phase: 'failed',
      resultStatus: 'error',
      reason: 'Worker exited with code 1',
      batchId: 'batch-xyz',
      attempts: null,
    })

    const html = plain(
      renderToStaticMarkup(
        createElement(MaestroQueuePanel, {
          mode: 'history',
          items: [batchA, batchB],
          nextCursor: null,
          paused: false,
          mergedPending: 0,
          loading: false,
          loadingMore: false,
          mutating: false,
          error: null,
          now,
          selectedIds: new Set<string>(),
          expandedIds: new Set<string>(),
          notice: null,
          confirmingDismiss: false,
          onToggleSelect: vi.fn(),
          onToggleSelectAll: vi.fn(),
          onToggleExpand: vi.fn(),
          onTogglePause: vi.fn(),
          onCancelItems: vi.fn(),
          onRequestDismissMerged: vi.fn(),
          onCancelDismissMerged: vi.fn(),
          onConfirmDismissMerged: vi.fn(),
          onDismissNotice: vi.fn(),
          onLoadMore: vi.fn(),
          onRetry: vi.fn(),
          onOpenConversation: vi.fn(),
        })
      )
    )

    expect(html).toContain('data-testid="maestro-queue-batch"')
    expect(html).toContain('maestro.queue.batchTitle {"count":2}')
    expect(html).toContain('Batch task A')
    expect(html).toContain('Batch task B')
    expect(html).toContain('Worker exited with code 1')
    expect(html).toContain('maestro.queue.attemptsUnknown')
    expect(html).not.toContain('data-testid="maestro-queue-pause"')
    expect(html).not.toContain('type="checkbox"')
  })
})

describe('MaestroActivityPillView tabs and closed indicator', () => {
  it('stays accessible after completion even when only history exists', () => {
    const html = plain(
      renderToStaticMarkup(
        createElement(MaestroActivityPillView, {
          tasks: [],
          subagentSessions: [],
          queue: {
            ...EMPTY_MAESTRO_QUEUE_STATE,
            history: 4,
          },
          open: false,
          activeTab: 'history',
          stopping: false,
          now: 1_700_000_000_000,
          selectedIds: new Set<string>(),
          expandedIds: new Set<string>(),
          notice: null,
          confirmingDismiss: false,
          onToggleOpen: vi.fn(),
          onClose: vi.fn(),
          onSelectTab: vi.fn(),
          onStopSwarm: vi.fn(),
          onOpenConversation: vi.fn(),
          onToggleSelect: vi.fn(),
          onToggleSelectAll: vi.fn(),
          onToggleExpand: vi.fn(),
          onTogglePause: vi.fn(),
          onCancelItems: vi.fn(),
          onRequestDismissMerged: vi.fn(),
          onCancelDismissMerged: vi.fn(),
          onConfirmDismissMerged: vi.fn(),
          onDismissNotice: vi.fn(),
          onLoadMore: vi.fn(),
          onRetry: vi.fn(),
        })
      )
    )

    expect(html).not.toBe('')
    expect(html).toContain('aria-expanded="false"')
    expect(html).toContain('maestro.swarm.pillHistory {"count":4}')
  })

  it('shows pending count and paused state on the closed indicator and renders Agents/Queue/History tabs when open', () => {
    const tasks = [makeTask({ key: 'a', title: 'Task Alpha', phase: 'implementing' })]
    const closedHtml = plain(
      renderToStaticMarkup(
        createElement(MaestroActivityPillView, {
          tasks,
          subagentSessions: [],
          queue: {
            ...EMPTY_MAESTRO_QUEUE_STATE,
            paused: true,
            pending: 3,
            history: 2,
          },
          open: false,
          activeTab: 'agents',
          stopping: false,
          now: 1_700_000_000_000,
          selectedIds: new Set<string>(),
          expandedIds: new Set<string>(),
          notice: null,
          confirmingDismiss: false,
          onToggleOpen: vi.fn(),
          onClose: vi.fn(),
          onSelectTab: vi.fn(),
          onStopSwarm: vi.fn(),
          onOpenConversation: vi.fn(),
          onToggleSelect: vi.fn(),
          onToggleSelectAll: vi.fn(),
          onToggleExpand: vi.fn(),
          onTogglePause: vi.fn(),
          onCancelItems: vi.fn(),
          onRequestDismissMerged: vi.fn(),
          onCancelDismissMerged: vi.fn(),
          onConfirmDismissMerged: vi.fn(),
          onDismissNotice: vi.fn(),
          onLoadMore: vi.fn(),
          onRetry: vi.fn(),
        })
      )
    )

    expect(closedHtml).toContain('maestro.swarm.title')
    expect(closedHtml).toContain('maestro.swarm.progress {"merged":0,"total":1}')
    expect(closedHtml).toContain('maestro.swarm.pillPending {"count":3}')
    expect(closedHtml).toContain('maestro.swarm.pillPaused')

    const openHtml = plain(
      renderToStaticMarkup(
        createElement(MaestroActivityPillView, {
          tasks,
          subagentSessions: [],
          queue: {
            ...EMPTY_MAESTRO_QUEUE_STATE,
            paused: true,
            pending: 3,
            history: 2,
          },
          open: true,
          activeTab: 'agents',
          stopping: false,
          now: 1_700_000_000_000,
          selectedIds: new Set<string>(),
          expandedIds: new Set<string>(),
          notice: null,
          confirmingDismiss: false,
          onToggleOpen: vi.fn(),
          onClose: vi.fn(),
          onSelectTab: vi.fn(),
          onStopSwarm: vi.fn(),
          onOpenConversation: vi.fn(),
          onToggleSelect: vi.fn(),
          onToggleSelectAll: vi.fn(),
          onToggleExpand: vi.fn(),
          onTogglePause: vi.fn(),
          onCancelItems: vi.fn(),
          onRequestDismissMerged: vi.fn(),
          onCancelDismissMerged: vi.fn(),
          onConfirmDismissMerged: vi.fn(),
          onDismissNotice: vi.fn(),
          onLoadMore: vi.fn(),
          onRetry: vi.fn(),
        })
      )
    )

    expect(openHtml).toContain('role="tablist"')
    expect(openHtml).toContain('data-testid="maestro-queue-tab"')
    expect(openHtml).toContain('data-testid="maestro-history-tab"')
    expect(openHtml).toContain('maestro.swarm.stop')
    expect(openHtml).toContain('Task Alpha')
  })

  it('treats planning tasks as active (showing Stop swarm) and excludes cancelled tasks from progress denominator', () => {
    const tasks = [
      makeTask({ key: 'a', title: 'Task Planning', phase: 'planning' }),
      makeTask({ key: 'b', title: 'Task Plan Review', phase: 'plan_review' }),
      makeTask({ key: 'c', title: 'Task Merged', phase: 'merged' }),
      makeTask({ key: 'd', title: 'Task Cancelled', phase: 'cancelled' }),
    ]
    const html = plain(
      renderToStaticMarkup(
        createElement(MaestroActivityPillView, {
          tasks,
          subagentSessions: [],
          queue: EMPTY_MAESTRO_QUEUE_STATE,
          open: true,
          activeTab: 'agents',
          stopping: false,
          now: 1_700_000_000_000,
          selectedIds: new Set<string>(),
          expandedIds: new Set<string>(),
          notice: null,
          confirmingDismiss: false,
          onToggleOpen: vi.fn(),
          onClose: vi.fn(),
          onSelectTab: vi.fn(),
          onStopSwarm: vi.fn(),
          onOpenConversation: vi.fn(),
          onToggleSelect: vi.fn(),
          onToggleSelectAll: vi.fn(),
          onToggleExpand: vi.fn(),
          onTogglePause: vi.fn(),
          onCancelItems: vi.fn(),
          onRequestDismissMerged: vi.fn(),
          onCancelDismissMerged: vi.fn(),
          onConfirmDismissMerged: vi.fn(),
          onDismissNotice: vi.fn(),
          onLoadMore: vi.fn(),
          onRetry: vi.fn(),
        })
      )
    )

    expect(html).toContain('maestro.swarm.stop')
    expect(html).toContain('maestro.swarm.progress {"merged":1,"total":3}')
    expect(html).toContain('maestro.swarm.phase.planning')
    expect(html).toContain('maestro.swarm.phase.plan_review')
    expect(html).toContain('maestro.swarm.phase.cancelled')
  })
})
