import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { Conversation, MultiReviewData } from '../../preload'
import type { ConversationStatus } from '../../shared/conversation'
import { type HostId, hostKey } from '../../shared/host-key'
import {
  type OrchestraBucket,
  type OrchestraChangedEvent,
  type OrchestraGroup,
  type OrchestraMember,
  type OrchestraMemberDetail,
  orchestraBucket,
} from '../../shared/orchestra'
import { hostApi } from './hosts/host-context'
import { ORCHESTRA_CLOSE_EVENT, ORCHESTRA_OPEN_EVENT, type OrchestraEventDetail } from './orchestra-events'

/**
 * The Orchestra panel's data: one root conversation's members, as its host lists them, with the live status and
 * pending plans the window already tracks laid over them. Member ids are the host's own; `key` is the window's.
 */

/** Several `orchestra:changed` events may arrive during one operation: refetch once they settle. */
export const ORCHESTRA_REFETCH_DEBOUNCE_MS = 200

export const ALL_WORKSPACES = 'all'

export interface OrchestraMemberView extends OrchestraMember {
  /** The conversation's key in the window (its host key on a remote host). */
  key: string
  /** The window's live status when it has one, else the persisted one. */
  liveStatus: ConversationStatus
  pendingPlan: boolean
  bucket: OrchestraBucket
}

export interface OrchestraLiveState {
  /** Live statuses by window key, as the shell merges them for every host. */
  statuses: Readonly<Record<string, ConversationStatus>>
  /** Window keys of conversations with a plan waiting for review. */
  pendingPlanIds: ReadonlySet<string>
}

export function overlayOrchestraMembers(
  members: readonly OrchestraMember[],
  hostId: HostId,
  live: OrchestraLiveState
): OrchestraMemberView[] {
  return members.map((member) => {
    const key = hostKey(hostId, member.conversationId)
    const liveStatus = live.statuses[key] ?? member.status
    const pendingPlan = live.pendingPlanIds.has(key)
    return {
      ...member,
      key,
      liveStatus,
      pendingPlan,
      bucket: orchestraBucket(liveStatus, { pendingPlan, dispatchPhase: member.dispatchPhase }),
    }
  })
}

export type OrchestraSectionKind = OrchestraBucket | 'archived'

export interface OrchestraSection {
  kind: OrchestraSectionKind
  members: OrchestraMemberView[]
}

export interface OrchestraSections {
  /** Non-empty sections in display order: waiting for the person, in progress, done, then archived when shown. */
  sections: OrchestraSection[]
  /** Members outside the archive that match the workspace filter. */
  liveCount: number
  /** Archived members that match the workspace filter, shown or not. */
  archivedCount: number
}

const SECTION_ORDER: readonly OrchestraBucket[] = ['attention', 'working', 'done']

/** Groups members by bucket, keeping the host's order (oldest first) inside each one so rows do not jump around. */
export function groupOrchestraMembers(
  members: readonly OrchestraMemberView[],
  { workspaceId = ALL_WORKSPACES, showArchived = false }: { workspaceId?: string; showArchived?: boolean } = {}
): OrchestraSections {
  const matching = members.filter((member) => workspaceId === ALL_WORKSPACES || member.workspaceId === workspaceId)
  const live = matching.filter((member) => !member.archived)
  const archived = matching.filter((member) => member.archived)
  const sections: OrchestraSection[] = SECTION_ORDER.map((kind) => ({
    kind,
    members: live.filter((member) => member.bucket === kind),
  })).filter((section) => section.members.length > 0)
  if (showArchived && archived.length > 0) sections.push({ kind: 'archived', members: archived })
  return { sections, liveCount: live.length, archivedCount: archived.length }
}

type CountedConversation = Pick<Conversation, 'id' | 'archived' | 'dispatchOrigin'>

/**
 * How many conversations outside the archive a conversation started, directly or through one it started, from the
 * window's own lists: instant, without asking the host. Members name their root (`dispatchOrigin.rootConversationId`);
 * the links to their source also count a member's own delegations when it is the conversation on screen.
 */
export function countLiveOrchestraMembers(conversations: readonly CountedConversation[], rootKey: string): number {
  const counted = new Set<string>()
  const children = new Map<string, CountedConversation[]>()
  for (const conversation of conversations) {
    const origin = conversation.dispatchOrigin
    if (!origin || conversation.id === rootKey) continue
    if (origin.rootConversationId === rootKey && conversation.archived === 0) counted.add(conversation.id)
    const siblings = children.get(origin.sourceConversationId)
    if (siblings) siblings.push(conversation)
    else children.set(origin.sourceConversationId, [conversation])
  }
  const seen = new Set<string>([rootKey])
  const queue = [rootKey]
  while (queue.length > 0) {
    const source = queue.shift() as string
    for (const child of children.get(source) ?? []) {
      if (seen.has(child.id)) continue
      seen.add(child.id)
      if (child.archived === 0) counted.add(child.id)
      queue.push(child.id)
    }
  }
  return counted.size
}

export const orchestraEventConcerns = (event: OrchestraChangedEvent, rootConversationId: string): boolean =>
  Array.isArray(event?.rootConversationIds) && event.rootConversationIds.includes(rootConversationId)

/** The message of a rejected IPC call, without Electron's "Error invoking remote method" prefix. */
export function orchestraErrorMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error)
  return raw.replace(/^Error invoking remote method '[^']*':\s*(Error:\s*)?/, '')
}

interface GroupState {
  rootId: string | null
  group: OrchestraGroup | null
  loading: boolean
  error: string | null
}

export interface OrchestraGroupResult {
  group: OrchestraGroup | null
  members: OrchestraMemberView[]
  /** True while the first listing of this root is on its way; refetches keep the last listing on screen. */
  loading: boolean
  error: string | null
  reload: () => void
}

/** One root's orchestra on its host, refetched when the host says it changed, with live statuses laid over it. */
export function useOrchestraGroup(
  hostId: HostId,
  rootConversationId: string | null,
  live: OrchestraLiveState
): OrchestraGroupResult {
  const api = hostApi(hostId)
  const [state, setState] = useState<GroupState>({ rootId: null, group: null, loading: false, error: null })
  const loadRef = useRef<() => void>(() => undefined)

  useEffect(() => {
    if (!rootConversationId) return
    let alive = true
    let request = 0
    let timer: ReturnType<typeof setTimeout> | undefined
    const load = (): void => {
      const mine = ++request
      void api.orchestraGet(rootConversationId).then(
        (group) => {
          if (alive && mine === request) setState({ rootId: rootConversationId, group, loading: false, error: null })
        },
        (error: unknown) => {
          if (!alive || mine !== request) return
          setState((previous) => ({
            rootId: rootConversationId,
            group: previous.rootId === rootConversationId ? previous.group : null,
            loading: false,
            error: orchestraErrorMessage(error),
          }))
        }
      )
    }
    setState({ rootId: rootConversationId, group: null, loading: true, error: null })
    load()
    loadRef.current = () => {
      setState((previous) => ({ ...previous, loading: previous.group === null, error: null }))
      load()
    }
    const off = api.onOrchestraChanged((event) => {
      if (!orchestraEventConcerns(event, rootConversationId)) return
      clearTimeout(timer)
      timer = setTimeout(load, ORCHESTRA_REFETCH_DEBOUNCE_MS)
    })
    return () => {
      alive = false
      clearTimeout(timer)
      loadRef.current = () => undefined
      off()
    }
  }, [api, rootConversationId])

  const current = state.rootId === rootConversationId ? state : null
  const group = current?.group ?? null
  const { statuses, pendingPlanIds } = live
  const members = useMemo(
    () => (group ? overlayOrchestraMembers(group.members, hostId, { statuses, pendingPlanIds }) : []),
    [group, hostId, statuses, pendingPlanIds]
  )
  const reload = useCallback(() => loadRef.current(), [])
  return {
    group,
    members,
    loading: rootConversationId !== null && (current === null || current.loading),
    error: current?.error ?? null,
    reload,
  }
}

export type AsyncState<T> = { kind: 'loading' } | { kind: 'ready'; value: T } | { kind: 'error'; message: string }

/**
 * Fetches one value per key, again when `refreshKey` changes (a member's status moved, so it may have answered), and
 * on `reload`. A newer request always wins over a slower, older one.
 */
function useKeyedFetch<T>(
  key: string | null,
  fetch: (() => Promise<T>) | null,
  refreshKey: unknown
): { state: AsyncState<T>; reload: () => void } {
  const [state, setState] = useState<{ key: string | null; state: AsyncState<T> }>({
    key: null,
    state: { kind: 'loading' },
  })
  const [nonce, setNonce] = useState(0)
  const fetchRef = useRef(fetch)
  fetchRef.current = fetch
  useEffect(() => {
    const run = fetchRef.current
    if (!key || !run) return
    let alive = true
    setState((previous) => (previous.key === key ? previous : { key, state: { kind: 'loading' } }))
    run().then(
      (value) => alive && setState({ key, state: { kind: 'ready', value } }),
      (error: unknown) => alive && setState({ key, state: { kind: 'error', message: orchestraErrorMessage(error) } })
    )
    return () => {
      alive = false
    }
  }, [key, refreshKey, nonce])
  const reload = useCallback(() => {
    setState((previous) => ({ key: previous.key, state: { kind: 'loading' } }))
    setNonce((value) => value + 1)
  }, [])
  return { state: state.key === key ? state.state : { kind: 'loading' }, reload }
}

/** What a member was asked and what it answered last. */
export function useOrchestraMemberDetail(
  hostId: HostId,
  conversationId: string | null,
  refreshKey: unknown
): { state: AsyncState<OrchestraMemberDetail>; reload: () => void } {
  const api = hostApi(hostId)
  return useKeyedFetch(
    conversationId ? `${hostId}:${conversationId}` : null,
    conversationId ? () => api.orchestraMemberDetail(conversationId) : null,
    refreshKey
  )
}

/** A member's code changes, as the Review tab reads them; null `conversationId` skips the request. */
export function useOrchestraMemberChanges(
  hostId: HostId,
  conversationId: string | null,
  refreshKey: unknown
): { state: AsyncState<MultiReviewData>; reload: () => void } {
  const api = hostApi(hostId)
  return useKeyedFetch(
    conversationId ? `${hostId}:${conversationId}` : null,
    conversationId ? () => api.getReview(conversationId) : null,
    refreshKey
  )
}

function eventDetail(event: Event): OrchestraEventDetail | null {
  const detail = (event as CustomEvent<Partial<OrchestraEventDetail> | undefined>).detail
  return detail &&
    typeof detail.hostId === 'string' &&
    typeof detail.rootConversationId === 'string' &&
    detail.rootConversationId
    ? { hostId: detail.hostId, rootConversationId: detail.rootConversationId }
    : null
}

/** The orchestra the window was asked to close ("Close group…", ORCHESTRA_CLOSE_EVENT) until the dialog goes away. */
export function useOrchestraCloseTarget(): { target: OrchestraEventDetail | null; dismiss: () => void } {
  const [target, setTarget] = useState<OrchestraEventDetail | null>(null)
  useEffect(() => {
    const onClose = (event: Event): void => {
      const detail = eventDetail(event)
      if (detail) setTarget(detail)
    }
    window.addEventListener(ORCHESTRA_CLOSE_EVENT, onClose)
    return () => window.removeEventListener(ORCHESTRA_CLOSE_EVENT, onClose)
  }, [])
  const dismiss = useCallback(() => setTarget(null), [])
  return { target, dismiss }
}

/** Calls `open` for each request to show an orchestra (ORCHESTRA_OPEN_EVENT), with the latest `open`. */
export function useOrchestraOpenRequests(open: (detail: OrchestraEventDetail) => void): void {
  const openRef = useRef(open)
  openRef.current = open
  useEffect(() => {
    const onOpen = (event: Event): void => {
      const detail = eventDetail(event)
      if (detail) openRef.current(detail)
    }
    window.addEventListener(ORCHESTRA_OPEN_EVENT, onOpen)
    return () => window.removeEventListener(ORCHESTRA_OPEN_EVENT, onOpen)
  }, [])
}
