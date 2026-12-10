import { useCallback, useEffect, useRef, useState } from 'react'
import type {
  ArtifactListItem,
  ArtifactServerStatus,
  LegacyArtifactView,
  LegacyMoveState,
} from '../../../shared/artifacts'

const CHANGED_COALESCE_MS = 60

/** Artifacts on the bot server and the server's state, kept current by the main process's change events. */
export function useArtifacts() {
  const [items, setItems] = useState<ArtifactListItem[]>([])
  const [serverStatus, setServerStatus] = useState<ArtifactServerStatus | null>(null)
  const [loading, setLoading] = useState(true)
  // Whether the last list came from the server: without it, an empty list says nothing about what is stored.
  const [listed, setListed] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const mounted = useRef(true)
  const inFlight = useRef<Promise<void> | null>(null)
  const queued = useRef<Promise<void> | null>(null)
  const changeTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  const fetchOnce = useCallback(async () => {
    const server = await window.api.artifacts.serverStatus().catch(() => null)
    if (!mounted.current) return
    try {
      const next = server?.state === 'ready' ? await window.api.artifacts.list() : []
      if (!mounted.current) return
      setServerStatus(server)
      setItems(next)
      setListed(server?.state === 'ready')
      setError(null)
    } catch (reason) {
      if (!mounted.current) return
      setServerStatus(server)
      setItems([])
      setListed(false)
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      if (mounted.current) setLoading(false)
    }
  }, [])

  // Serializes refreshes so a burst of `artifacts:changed` events (e.g. during batch delete) never races out of order,
  // while still guaranteeing that an awaited `refresh()` completes a fetch started after it was called.
  const refresh = useCallback((): Promise<void> => {
    if (changeTimer.current !== null) {
      clearTimeout(changeTimer.current)
      changeTimer.current = null
    }
    if (!inFlight.current) {
      let run: Promise<void> | null = null
      run = (async () => {
        try {
          await fetchOnce()
        } finally {
          if (inFlight.current === run) inFlight.current = null
        }
      })()
      inFlight.current = run
      return run
    }
    if (!queued.current) {
      const current = inFlight.current
      let next: Promise<void> | null = null
      next = current.then(() => {
        if (queued.current === next) queued.current = null
        return refresh()
      })
      queued.current = next
    }
    return queued.current
  }, [fetchOnce])

  const scheduleRefresh = useCallback(() => {
    if (changeTimer.current !== null) return
    changeTimer.current = setTimeout(() => {
      changeTimer.current = null
      void refresh()
    }, CHANGED_COALESCE_MS)
  }, [refresh])

  useEffect(() => {
    mounted.current = true
    void refresh()
    const offChanged = window.api.artifacts.onChanged(scheduleRefresh)
    // Pairing, reconnecting or unpairing the server changes everything listed here.
    const offConnection = window.api.onFleetConnection(() => void refresh())
    return () => {
      mounted.current = false
      if (changeTimer.current !== null) {
        clearTimeout(changeTimer.current)
        changeTimer.current = null
      }
      offChanged()
      offConnection()
    }
  }, [refresh, scheduleRefresh])

  return { items, serverStatus, loading, listed, error, refresh }
}

const IDLE: LegacyMoveState = { phase: 'idle', items: [], moved: [], current: null, stopping: false, error: null }

/** What earlier versions left on this computer, and the move of it to the bot server, which runs in the main process. */
export function useLegacyArtifacts() {
  const [items, setItems] = useState<LegacyArtifactView[]>([])
  const [move, setMove] = useState<LegacyMoveState>(IDLE)
  const [loaded, setLoaded] = useState(false)

  const refresh = useCallback(async () => {
    const [list, state] = await Promise.allSettled([
      window.api.artifacts.legacyList(),
      window.api.artifacts.legacyState(),
    ])
    if (list.status === 'fulfilled') setItems(list.value)
    if (state.status === 'fulfilled') setMove(state.value)
    setLoaded(true)
  }, [])

  useEffect(() => {
    void refresh()
    const offState = window.api.artifacts.onLegacyState((state) => {
      setMove(state)
      if (state.phase !== 'running') void refresh()
    })
    const offChanged = window.api.artifacts.onChanged(() => void refresh())
    return () => {
      offState()
      offChanged()
    }
  }, [refresh])

  return { items, move, loaded, refresh }
}
