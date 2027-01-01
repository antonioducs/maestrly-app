import type { ServerResponse } from 'node:http'
import {
  FLEET_ATTENTION_LIMITS,
  fleetAttentionKey,
  parseFleetAttentionKey,
  PEER_PHONE_ENV_ID,
  type FleetAttentionEntry,
  type FleetAttentionKind,
  type FleetAttentionSeenResponse,
  type FleetAttentionSnapshot,
  type FleetAttentionUpdatedEvent,
  type FleetChatAttentionKind,
} from '@maestrly/bot-fleet-protocol'
import {
  buildChatAttentionSnapshot,
  clearChatAttentionIds,
  createChatAttentionSync,
  type ChatAttentionState,
  type ChatAttentionStatusMeta,
  type ChatAttentionSync,
} from '../remote-host/server/chat-attention'
import type { RoutineNotify } from '../../shared/routines'

const CHAT_KIND_MAP: Record<FleetChatAttentionKind, FleetAttentionKind> = {
  waiting: 'approval',
  question: 'question',
  plan: 'plan',
  finished: 'finished',
  failed: 'error',
}

const HEARTBEAT_MS = 15_000
const MAX_STREAMS_PER_DEVICE = 4

type Emitter = {
  on(event: 'asked', listener: (payload: { conversationId: string }) => void): unknown
  off(event: 'asked', listener: (payload: { conversationId: string }) => void): unknown
}

export interface PeerAttentionSource {
  permissions: Emitter
  questions: Emitter
  decisions?: Emitter
  watchStatuses(listener: (conversationId: string, status: string, meta?: ChatAttentionStatusMeta) => void): () => void
  conversation(id: string): { name: string } | undefined
  listConversationsForAttention(): ReadonlyArray<{
    id: string
    name: string
    status: string
    marked: boolean
    at: number
    routine?: boolean
  }>
  conversationState(id: string): ChatAttentionState | null
  hasPendingPlan(id: string): boolean
  hasOpenDecision?(id: string): boolean
  routineRun(
    conversationId: string
  ): { notify: RoutineNotify; outcome: 'notable' | 'nothing_new' | 'done'; active: boolean } | null
  watchChanges(listener: (conversationId: string) => void): () => void
  watchSeen(listener: (conversationId: string) => void): () => void
  clearMark(conversationId: string): boolean
  emitAttention(conversationId: string, attention: boolean): void
}

export interface PeerAttentionHubDeps {
  source: PeerAttentionSource
  onNotify?: (event: { conversationId: string; name: string; kind: FleetChatAttentionKind; routine: boolean }) => void
  now?: () => number
  heartbeatMs?: number
}

function newestFirst(a: FleetAttentionEntry, b: FleetAttentionEntry): number {
  if (a.at !== b.at) return a.at > b.at ? -1 : 1
  return a.key < b.key ? -1 : a.key > b.key ? 1 : 0
}

function oldestFirst(a: FleetAttentionEntry, b: FleetAttentionEntry): number {
  return -newestFirst(a, b)
}

function toEntry(conversationId: string, name: string, kind: FleetChatAttentionKind, at: string): FleetAttentionEntry {
  return {
    key: fleetAttentionKey.chat(PEER_PHONE_ENV_ID, conversationId),
    source: 'chat',
    kind: CHAT_KIND_MAP[kind],
    at,
    title: name.slice(0, FLEET_ATTENTION_LIMITS.titleMax),
    environmentId: PEER_PHONE_ENV_ID,
    conversationId,
  }
}

/**
 * Tracks what chats on this desktop need the owner's attention, serves `GET /v1/attention`, `POST /v1/attention/seen`,
 * and `GET /v1/events?attention=2` SSE deltas for paired phones, and forwards attention arrivals to push delivery.
 */
export class PeerAttentionHub {
  private readonly entries = new Map<string, FleetAttentionEntry>()
  private readonly subscribers = new Map<ServerResponse, string>()
  private sync: ChatAttentionSync | null = null
  private heartbeat: ReturnType<typeof setInterval> | null = null
  private readonly now: () => number
  private readonly heartbeatMs: number

  constructor(private readonly deps: PeerAttentionHubDeps) {
    this.now = deps.now ?? Date.now
    this.heartbeatMs = deps.heartbeatMs ?? HEARTBEAT_MS
  }

  start(): void {
    if (this.sync) return
    const { source } = this.deps
    const initial = buildChatAttentionSnapshot(
      source.listConversationsForAttention(),
      source.hasPendingPlan,
      [],
      source.hasOpenDecision
    )
    this.entries.clear()
    for (const item of initial) {
      const entry = toEntry(item.conversationId, item.name, item.kind, item.at)
      this.entries.set(entry.key, entry)
    }
    this.trimEntries()

    this.sync = createChatAttentionSync({
      permissions: source.permissions,
      questions: source.questions,
      decisions: source.decisions,
      watchStatuses: source.watchStatuses,
      conversation: source.conversation,
      hasPendingPlan: source.hasPendingPlan,
      routineRun: source.routineRun,
      initialAttention: () => initial.map(({ conversationId, kind }) => ({ conversationId, kind })),
      conversationState: source.conversationState,
      watchChanges: source.watchChanges,
      watchSeen: source.watchSeen,
      publish: ({ conversationId, name, kind }) => {
        const entry = toEntry(conversationId, name, kind, new Date(this.now()).toISOString())
        this.entries.set(entry.key, entry)
        const evicted = this.trimEntries()
        this.broadcast({ type: 'attention.updated', upsert: [entry], remove: evicted })
        const isRoutine = source.conversationState(conversationId)?.routine === true
        this.deps.onNotify?.({ conversationId, name, kind, routine: isRoutine })
      },
      publishCleared: (conversationId) => {
        const key = fleetAttentionKey.chat(PEER_PHONE_ENV_ID, conversationId)
        if (!this.entries.delete(key)) return
        this.broadcast({ type: 'attention.updated', upsert: [], remove: [key] })
      },
    })
  }

  stop(): void {
    this.sync?.stop()
    this.sync = null
    this.closeAll()
    this.entries.clear()
  }

  count(): number {
    return this.entries.size
  }

  snapshot(): FleetAttentionSnapshot {
    return {
      entries: [...this.entries.values()].sort(newestFirst).map((entry) => ({ ...entry })),
      at: new Date(this.now()).toISOString(),
    }
  }

  seen(keys: readonly string[]): FleetAttentionSeenResponse {
    if (!this.sync) return { cleared: [] }
    const ids: string[] = []
    for (const key of keys) {
      const parsed = parseFleetAttentionKey(key)
      if (parsed?.source === 'chat' && parsed.environmentId === PEER_PHONE_ENV_ID) ids.push(parsed.conversationId)
    }
    if (!ids.length) return { cleared: [] }
    const { cleared: clearedIds } = clearChatAttentionIds(ids, {
      clearMark: this.deps.source.clearMark,
      emitAttention: this.deps.source.emitAttention,
      attention: this.sync,
    })
    const cleared: string[] = []
    const removed: string[] = []
    for (const id of clearedIds) {
      const key = fleetAttentionKey.chat(PEER_PHONE_ENV_ID, id)
      cleared.push(key)
      if (this.entries.delete(key)) removed.push(key)
    }
    if (removed.length) this.broadcast({ type: 'attention.updated', upsert: [], remove: removed })
    return { cleared }
  }

  /** Attaches an authenticated phone's SSE connection (`GET /v1/events?attention=2`). */
  attachSse(deviceId: string, response: ServerResponse): void {
    const existing = [...this.subscribers.entries()]
      .filter(([, id]) => id === deviceId)
      .map(([stream]) => stream)
    while (existing.length >= MAX_STREAMS_PER_DEVICE) {
      const oldest = existing.shift()
      if (oldest) this.dropStream(oldest)
    }
    response.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      'X-Content-Type-Options': 'nosniff',
    })
    this.subscribers.set(response, deviceId)
    this.writeFrame(response, { type: 'hello', at: new Date(this.now()).toISOString(), lastActivitySeq: 0 })
    response.on('close', () => {
      this.subscribers.delete(response)
      this.updateHeartbeat()
    })
    this.updateHeartbeat()
  }

  closeDevice(deviceId: string): void {
    for (const [stream, id] of [...this.subscribers]) {
      if (id === deviceId) this.dropStream(stream)
    }
  }

  closeAll(): void {
    for (const stream of [...this.subscribers.keys()]) this.dropStream(stream)
    this.updateHeartbeat()
  }

  private trimEntries(): string[] {
    const evicted: string[] = []
    while (this.entries.size > FLEET_ATTENTION_LIMITS.entriesMax) {
      const oldest = [...this.entries.values()].sort(oldestFirst)[0]
      if (!oldest) break
      this.entries.delete(oldest.key)
      evicted.push(oldest.key)
    }
    return evicted
  }

  private broadcast(event: FleetAttentionUpdatedEvent): void {
    for (const stream of [...this.subscribers.keys()]) this.writeFrame(stream, event)
  }

  private writeFrame(response: ServerResponse, payload: unknown): void {
    if (response.destroyed || response.writableEnded) {
      this.subscribers.delete(response)
      this.updateHeartbeat()
      return
    }
    try {
      response.write(`event: fleet\ndata: ${JSON.stringify(payload)}\n\n`)
    } catch {
      this.dropStream(response)
    }
  }

  private dropStream(response: ServerResponse): void {
    this.subscribers.delete(response)
    try {
      if (!response.destroyed) response.end()
    } catch {
      /* Already closed. */
    }
    this.updateHeartbeat()
  }

  private updateHeartbeat(): void {
    if (this.subscribers.size === 0) {
      if (this.heartbeat) clearInterval(this.heartbeat)
      this.heartbeat = null
      return
    }
    if (this.heartbeat) return
    this.heartbeat = setInterval(() => {
      for (const stream of [...this.subscribers.keys()]) {
        if (stream.destroyed || stream.writableEnded) {
          this.subscribers.delete(stream)
          continue
        }
        try {
          stream.write(': ping\n\n')
        } catch {
          this.dropStream(stream)
        }
      }
      this.updateHeartbeat()
    }, this.heartbeatMs)
    this.heartbeat.unref?.()
  }
}
