import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { hostApi, useHostApi } from '@/lib/hosts/host-context'
import type { HostApi } from '../../preload'
import { type HostId, hostKey, parseHostKey } from '../../shared/host-key'
import type {
  MaestroQueueAction,
  MaestroQueueItem,
  MaestroQueuePage,
  MaestroQueueResolution,
  MaestroQueueView,
  MaestroSwarmTask,
} from '../../shared/maestro-swarm'

const EMPTY_TASKS: MaestroSwarmTask[] = []
const EMPTY_PHASES = new Map<string, MaestroSwarmTask>()

export const DEFAULT_MAESTRO_QUEUE_PAGE_SIZE = 25
export const DEFAULT_MAESTRO_QUEUE_COALESCE_MS = 60
const MAX_QUEUE_PAGE_SIZE = 50
const MAX_DISMISS_SCAN_PAGES = 20

export interface MaestroQueueHostApi {
  chatMaestroQueueGet: (
    conversationId: string,
    view: MaestroQueueView,
    cursor?: string | null,
    limit?: number
  ) => Promise<MaestroQueuePage>
  chatMaestroQueuePause: (conversationId: string, paused: boolean) => Promise<void>
  chatMaestroQueueResolve: (
    conversationId: string,
    messageIds: string[],
    action: MaestroQueueAction
  ) => Promise<MaestroQueueResolution>
  onMaestroSwarmChanged: (callback: (payload: { conversationId: string }) => void) => () => void
}

export type PartialMaestroQueueHostApi = Partial<MaestroQueueHostApi> & Pick<HostApi, 'onMaestroSwarmChanged'>

export interface MaestroQueueState {
  items: MaestroQueueItem[]
  nextCursor: string | null
  paused: boolean
  pending: number
  history: number
  mergedPending: number
  loading: boolean
  loadingMore: boolean
  mutating: boolean
  error: string | null
}

export const EMPTY_MAESTRO_QUEUE_STATE: MaestroQueueState = {
  items: [],
  nextCursor: null,
  paused: false,
  pending: 0,
  history: 0,
  mergedPending: 0,
  loading: false,
  loadingMore: false,
  mutating: false,
  error: null,
}

export interface MaestroQueueControllerOptions {
  pageSize?: number
  coalesceMs?: number
}

export interface MaestroQueueController {
  setTarget: (api: PartialMaestroQueueHostApi | null, conversationId: string | null, view: MaestroQueueView) => void
  refresh: () => void
  loadMore: () => Promise<void>
  setPaused: (paused: boolean) => Promise<void>
  resolve: (messageIds: string[], action: MaestroQueueAction) => Promise<MaestroQueueResolution | null>
  dismissMerged: () => Promise<MaestroQueueResolution | null>
  dispose: () => void
}

export interface UseMaestroQueueResult extends MaestroQueueState {
  refresh: () => void
  loadMore: () => Promise<void>
  setPaused: (paused: boolean) => Promise<void>
  resolve: (messageIds: string[], action: MaestroQueueAction) => Promise<MaestroQueueResolution | null>
  dismissMerged: () => Promise<MaestroQueueResolution | null>
}

function dedupeQueueItems(items: MaestroQueueItem[]): MaestroQueueItem[] {
  const seen = new Set<string>()
  const unique: MaestroQueueItem[] = []
  for (const item of items) {
    if (seen.has(item.messageId)) continue
    seen.add(item.messageId)
    unique.push(item)
  }
  return unique
}

function toQueueHostApi(api: HostApi): PartialMaestroQueueHostApi {
  return api as HostApi & Partial<MaestroQueueHostApi>
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Pure async state controller for Maestro delivery queues:
 * - fetches lightweight `summary` when closed and paginated `queue` / `history` when open,
 * - coalesces bursts of `onMaestroSwarmChanged` events (with a single trailing refresh if one arrives mid-flight),
 * - discards stale responses whenever host (`api`), `conversationId`, or `view` changes.
 */
export function createMaestroQueueController(
  onState: (state: MaestroQueueState) => void,
  options?: MaestroQueueControllerOptions
): MaestroQueueController {
  const pageSize = Math.min(MAX_QUEUE_PAGE_SIZE, Math.max(1, options?.pageSize ?? DEFAULT_MAESTRO_QUEUE_PAGE_SIZE))
  const coalesceMs = Math.max(0, options?.coalesceMs ?? DEFAULT_MAESTRO_QUEUE_COALESCE_MS)

  let api: PartialMaestroQueueHostApi | null = null
  let conversationId: string | null = null
  let view: MaestroQueueView = 'summary'
  let state: MaestroQueueState = EMPTY_MAESTRO_QUEUE_STATE
  let epoch = 0
  let requestSeq = 0
  let inFlightFetch = false
  let trailingRefresh = false
  let coalesceTimer: ReturnType<typeof setTimeout> | null = null
  let unsubscribe: (() => void) | null = null
  let disposed = false

  const emit = (next: MaestroQueueState) => {
    state = next
    if (!disposed) onState(next)
  }

  const clearTimer = () => {
    if (coalesceTimer !== null) {
      clearTimeout(coalesceTimer)
      coalesceTimer = null
    }
  }

  const scheduleRefresh = () => {
    if (disposed || !conversationId || !api) return
    if (inFlightFetch) {
      trailingRefresh = true
      return
    }
    if (coalesceTimer !== null) return
    coalesceTimer = setTimeout(() => {
      coalesceTimer = null
      void runRefresh()
    }, coalesceMs)
  }

  const runRefresh = async () => {
    if (disposed || !conversationId || !api) return
    const reqEpoch = epoch
    const reqSeq = ++requestSeq
    const reqApi = api
    const reqConv = conversationId
    const reqView = view

    if (typeof reqApi.chatMaestroQueueGet !== 'function') {
      if (state.loading || state.loadingMore) {
        emit({ ...state, loading: false, loadingMore: false })
      }
      return
    }

    inFlightFetch = true
    try {
      const target = Math.max(pageSize, state.items.length)
      const page =
        reqView === 'summary'
          ? await reqApi.chatMaestroQueueGet(reqConv, 'summary')
          : await reqApi.chatMaestroQueueGet(reqConv, reqView, null, Math.min(MAX_QUEUE_PAGE_SIZE, target))
      // Keep already loaded rows visible during live refreshes without exceeding the host page limit.
      const items = [...page.items]
      let cursor = page.nextCursor
      while (reqView !== 'summary' && target > MAX_QUEUE_PAGE_SIZE && cursor && items.length < target) {
        if (disposed || reqEpoch !== epoch || reqSeq !== requestSeq) return
        const next = await reqApi.chatMaestroQueueGet(
          reqConv,
          reqView,
          cursor,
          Math.min(MAX_QUEUE_PAGE_SIZE, target - items.length)
        )
        items.push(...next.items)
        cursor = next.nextCursor
        if (!next.items.length) break
      }

      if (disposed || reqEpoch !== epoch || reqSeq !== requestSeq) return
      emit({
        ...state,
        items: reqView === 'summary' ? [] : dedupeQueueItems(items),
        nextCursor: reqView === 'summary' ? null : cursor,
        paused: page.paused,
        pending: page.pending,
        history: page.history,
        mergedPending: page.mergedPending,
        loading: false,
        loadingMore: false,
        error: null,
      })
    } catch (error) {
      if (disposed || reqEpoch !== epoch || reqSeq !== requestSeq) return
      emit({
        ...state,
        loading: false,
        loadingMore: false,
        error: errorMessage(error),
      })
    } finally {
      if (!disposed && reqEpoch === epoch && reqSeq === requestSeq) {
        inFlightFetch = false
        if (trailingRefresh) {
          trailingRefresh = false
          scheduleRefresh()
        }
      }
    }
  }

  const setTarget = (
    nextApi: PartialMaestroQueueHostApi | null,
    nextConversationId: string | null,
    nextView: MaestroQueueView
  ) => {
    if (disposed) return
    const contextChanged = nextApi !== api || nextConversationId !== conversationId
    const viewChanged = nextView !== view
    if (!contextChanged && !viewChanged) return

    epoch += 1
    clearTimer()
    inFlightFetch = false
    trailingRefresh = false

    if (contextChanged) {
      unsubscribe?.()
      unsubscribe = null
      api = nextApi
      conversationId = nextConversationId
      view = nextView
      emit({
        ...EMPTY_MAESTRO_QUEUE_STATE,
        loading: Boolean(nextApi && nextConversationId),
      })
      if (nextApi && nextConversationId) {
        const targetConversationId = nextConversationId
        unsubscribe = nextApi.onMaestroSwarmChanged((payload) => {
          if (payload.conversationId === targetConversationId) scheduleRefresh()
        })
      }
    } else {
      view = nextView
      emit({
        ...state,
        items: [],
        nextCursor: null,
        mutating: false,
        loading: nextView !== 'summary',
        loadingMore: false,
        error: null,
      })
    }

    if (api && conversationId) {
      void runRefresh()
    }
  }

  const loadMore = async () => {
    if (
      disposed ||
      !api ||
      !conversationId ||
      view === 'summary' ||
      !state.nextCursor ||
      state.loadingMore ||
      inFlightFetch ||
      typeof api.chatMaestroQueueGet !== 'function'
    ) {
      return
    }

    const reqEpoch = epoch
    const reqSeq = ++requestSeq
    const reqConv = conversationId
    const reqView = view
    const cursor = state.nextCursor

    inFlightFetch = true
    emit({ ...state, loadingMore: true, error: null })
    try {
      const page = await api.chatMaestroQueueGet(reqConv, reqView, cursor, pageSize)
      if (disposed || reqEpoch !== epoch || reqSeq !== requestSeq) return
      emit({
        ...state,
        items: dedupeQueueItems([...state.items, ...page.items]),
        nextCursor: page.nextCursor,
        paused: page.paused,
        pending: page.pending,
        history: page.history,
        mergedPending: page.mergedPending,
        loadingMore: false,
        error: null,
      })
    } catch (error) {
      if (disposed || reqEpoch !== epoch || reqSeq !== requestSeq) return
      emit({
        ...state,
        loadingMore: false,
        error: errorMessage(error),
      })
    } finally {
      if (!disposed && reqEpoch === epoch && reqSeq === requestSeq) {
        inFlightFetch = false
        if (trailingRefresh) {
          trailingRefresh = false
          scheduleRefresh()
        }
      }
    }
  }

  const setPaused = async (paused: boolean) => {
    if (disposed || !api || !conversationId || typeof api.chatMaestroQueuePause !== 'function') return
    const reqEpoch = epoch
    const reqConv = conversationId

    emit({ ...state, mutating: true, error: null })
    try {
      await api.chatMaestroQueuePause(reqConv, paused)
      if (disposed || reqEpoch !== epoch) return
      emit({ ...state, paused, mutating: false, error: null })
      void runRefresh()
    } catch (error) {
      if (disposed || reqEpoch !== epoch) return
      emit({ ...state, mutating: false, error: errorMessage(error) })
    }
  }

  const resolve = async (messageIds: string[], action: MaestroQueueAction): Promise<MaestroQueueResolution | null> => {
    if (disposed || !api || !conversationId || typeof api.chatMaestroQueueResolve !== 'function') return null
    const uniqueIds = [...new Set(messageIds.filter(Boolean))]
    if (uniqueIds.length === 0) return null

    const reqEpoch = epoch
    const reqConv = conversationId

    emit({ ...state, mutating: true, error: null })
    try {
      const resolution = await api.chatMaestroQueueResolve(reqConv, uniqueIds, action)
      if (disposed || reqEpoch !== epoch) return null
      emit({ ...state, mutating: false, error: null })
      void runRefresh()
      return resolution
    } catch (error) {
      if (disposed || reqEpoch !== epoch) return null
      emit({ ...state, mutating: false, error: errorMessage(error) })
      return null
    }
  }

  const dismissMerged = async (): Promise<MaestroQueueResolution | null> => {
    if (disposed || !api || !conversationId || typeof api.chatMaestroQueueResolve !== 'function') return null
    const reqEpoch = epoch
    const reqApi = api
    const reqConv = conversationId

    const mergedIds = new Set<string>()
    if (view === 'queue') {
      for (const item of state.items) {
        if (item.phase === 'queued' && item.taskPhase === 'merged') mergedIds.add(item.messageId)
      }
    }

    const needsScan =
      typeof reqApi.chatMaestroQueueGet === 'function' &&
      (view !== 'queue' || (state.nextCursor !== null && mergedIds.size < state.mergedPending))

    if (needsScan && typeof reqApi.chatMaestroQueueGet === 'function') {
      emit({ ...state, mutating: true, error: null })
      try {
        let cursor: string | null = view === 'queue' ? state.nextCursor : null
        for (let pageIndex = 0; pageIndex < MAX_DISMISS_SCAN_PAGES; pageIndex += 1) {
          const page = await reqApi.chatMaestroQueueGet(reqConv, 'queue', cursor, MAX_QUEUE_PAGE_SIZE)
          if (disposed || reqEpoch !== epoch) return null
          for (const item of page.items) {
            if (item.phase === 'queued' && item.taskPhase === 'merged') mergedIds.add(item.messageId)
          }
          cursor = page.nextCursor
          if (!cursor) break
        }
      } catch (error) {
        if (disposed || reqEpoch !== epoch) return null
        emit({ ...state, mutating: false, error: errorMessage(error) })
        return null
      }
    }

    if (mergedIds.size === 0) {
      if (!disposed && reqEpoch === epoch && state.mutating) {
        emit({ ...state, mutating: false })
      }
      return { resolved: [], unavailable: [] }
    }

    return resolve([...mergedIds], 'dismiss')
  }

  const dispose = () => {
    disposed = true
    epoch += 1
    clearTimer()
    unsubscribe?.()
    unsubscribe = null
  }

  return {
    setTarget,
    refresh: () => {
      if (disposed || !api || !conversationId) return
      clearTimer()
      void runRefresh()
    },
    loadMore,
    setPaused,
    resolve,
    dismissMerged,
    dispose,
  }
}

/** Fetch and live-update the delivery queue summary or paginated queue/history of a Maestro orchestrator conversation. */
export function useMaestroQueue(
  conversationId: string | null,
  view: MaestroQueueView,
  options?: MaestroQueueControllerOptions
): UseMaestroQueueResult {
  const api = useHostApi()
  const pageSize = options?.pageSize ?? DEFAULT_MAESTRO_QUEUE_PAGE_SIZE
  const coalesceMs = options?.coalesceMs ?? DEFAULT_MAESTRO_QUEUE_COALESCE_MS

  const [snapshot, setSnapshot] = useState<{
    api: HostApi | null
    conversationId: string | null
    state: MaestroQueueState
  }>({
    api: null,
    conversationId: null,
    state: EMPTY_MAESTRO_QUEUE_STATE,
  })

  const controllerRef = useRef<MaestroQueueController | null>(null)
  const targetRef = useRef<{ api: HostApi; conversationId: string | null }>({ api, conversationId })


  useEffect(() => {
    const controller = createMaestroQueueController(
      (nextState) => {
        const current = targetRef.current
        setSnapshot({ api: current.api, conversationId: current.conversationId, state: nextState })
      },
      { pageSize, coalesceMs }
    )
    controllerRef.current = controller
    return () => {
      controller.dispose()
      if (controllerRef.current === controller) controllerRef.current = null
    }
  }, [pageSize, coalesceMs])

  useEffect(() => {
    targetRef.current = { api, conversationId }
    controllerRef.current?.setTarget(conversationId ? toQueueHostApi(api) : null, conversationId, view)
  }, [api, conversationId, view, pageSize, coalesceMs])

  const refresh = useCallback(() => {
    controllerRef.current?.refresh()
  }, [])

  const loadMore = useCallback(() => {
    return controllerRef.current?.loadMore() ?? Promise.resolve()
  }, [])

  const setPaused = useCallback((paused: boolean) => {
    return controllerRef.current?.setPaused(paused) ?? Promise.resolve()
  }, [])

  const resolve = useCallback((messageIds: string[], action: MaestroQueueAction) => {
    return controllerRef.current?.resolve(messageIds, action) ?? Promise.resolve(null)
  }, [])

  const dismissMerged = useCallback(() => {
    return controllerRef.current?.dismissMerged() ?? Promise.resolve(null)
  }, [])

  const matchesTarget = Boolean(conversationId) && snapshot.api === api && snapshot.conversationId === conversationId
  const current = matchesTarget ? snapshot.state : EMPTY_MAESTRO_QUEUE_STATE

  return {
    ...current,
    refresh,
    loadMore,
    setPaused,
    resolve,
    dismissMerged,
  }
}

/** Fetch and live-update the swarm tasks of a single Maestro orchestrator conversation. */
export function useMaestroSwarm(conversationId: string | null): MaestroSwarmTask[] {
  const api = useHostApi()
  const [state, setState] = useState<{ api: HostApi | null; conversationId: string | null; tasks: MaestroSwarmTask[] }>({
    api: null,
    conversationId: null,
    tasks: EMPTY_TASKS,
  })

  useEffect(() => {
    if (!conversationId) {
      setState((prev) =>
        prev.conversationId === null && prev.tasks.length === 0 ? prev : { api: null, conversationId: null, tasks: EMPTY_TASKS }
      )
      return
    }

    let cancelled = false
    let seq = 0
    const refresh = () => {
      const requestSeq = ++seq
      void api
        .chatMaestroSwarmGet(conversationId)
        .then((tasks) => {
          if (!cancelled && requestSeq === seq) setState({ api, conversationId, tasks })
        })
        .catch(() => undefined)
    }

    refresh()
    let timer: ReturnType<typeof setTimeout> | undefined
    const off = api.onMaestroSwarmChanged((payload) => {
      if (payload.conversationId !== conversationId || timer !== undefined) return
      timer = setTimeout(() => {
        timer = undefined
        refresh()
      }, DEFAULT_MAESTRO_QUEUE_COALESCE_MS)
    })

    return () => {
      cancelled = true
      clearTimeout(timer)
      off()
    }
  }, [api, conversationId])

  return conversationId && state.api === api && state.conversationId === conversationId ? state.tasks : EMPTY_TASKS
}

/**
 * Fetch and live-update swarm tasks for a set of Maestro root conversations, keyed by worker conversationId.
 * Stable when `rootConversationIds` contains the same set of ids across renders.
 */
export function useMaestroSwarmPhases(rootConversationIds: string[]): Map<string, MaestroSwarmTask> {
  const idsKey = (() => {
    const seen = new Set<string>()
    const unique: string[] = []
    for (const id of rootConversationIds) {
      if (!id || seen.has(id)) continue
      seen.add(id)
      unique.push(id)
    }
    unique.sort()
    return unique.join('\0')
  })()

  const stableIds = useMemo(() => (idsKey ? idsKey.split('\0') : []), [idsKey])
  const [phases, setPhases] = useState<Map<string, MaestroSwarmTask>>(EMPTY_PHASES)

  useEffect(() => {
    if (stableIds.length === 0) {
      setPhases((prev) => (prev.size === 0 ? prev : EMPTY_PHASES))
      return
    }

    let cancelled = false
    const byRoot = new Map<string, MaestroSwarmTask[]>()
    const seqByRoot = new Map<string, number>()

    const rebuild = () => {
      const next = new Map<string, MaestroSwarmTask>()
      for (const [shellRootId, tasks] of byRoot) {
        const { hostId } = parseHostKey(shellRootId)
        for (const task of tasks) {
          if (task.conversationId) next.set(hostKey(hostId, task.conversationId), task)
        }
      }
      setPhases(next)
    }

    const fetchRoot = (hostId: HostId, rawRootId: string, shellRootId: string) => {
      const requestSeq = (seqByRoot.get(shellRootId) ?? 0) + 1
      seqByRoot.set(shellRootId, requestSeq)
      void hostApi(hostId)
        .chatMaestroSwarmGet(rawRootId)
        .then((tasks) => {
          if (cancelled || seqByRoot.get(shellRootId) !== requestSeq) return
          byRoot.set(shellRootId, tasks)
          rebuild()
        })
        .catch(() => undefined)
    }

    const byHost = new Map<HostId, Map<string, string>>()
    for (const shellRootId of stableIds) {
      const { hostId, id: rawRootId } = parseHostKey(shellRootId)
      let hostRoots = byHost.get(hostId)
      if (!hostRoots) {
        hostRoots = new Map<string, string>()
        byHost.set(hostId, hostRoots)
      }
      hostRoots.set(rawRootId, shellRootId)
    }

    const timers = new Map<string, ReturnType<typeof setTimeout>>()
    const unsubscribers: Array<() => void> = []
    for (const [hostId, rawToShell] of byHost) {
      for (const [rawRootId, shellRootId] of rawToShell) {
        fetchRoot(hostId, rawRootId, shellRootId)
      }
      const off = hostApi(hostId).onMaestroSwarmChanged((payload) => {
        const shellRootId = rawToShell.get(payload.conversationId)
        if (!shellRootId || timers.has(shellRootId)) return
        timers.set(shellRootId, setTimeout(() => {
          timers.delete(shellRootId)
          fetchRoot(hostId, payload.conversationId, shellRootId)
        }, DEFAULT_MAESTRO_QUEUE_COALESCE_MS))
      })
      unsubscribers.push(off)
    }

    return () => {
      cancelled = true
      for (const timer of timers.values()) clearTimeout(timer)
      for (const off of unsubscribers) off()
    }
  }, [stableIds])

  return phases
}
