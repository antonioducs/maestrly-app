import {
  buildPath,
  computerOrigin,
  FLEET_GATEWAY_ROUTES,
  FLEET_PROTOCOL_HEADER,
  FLEET_PROTOCOL_VERSION,
  fleetErrorEnvelopeSchema,
  PEER_PHONE_PATHS,
  type FleetErrorCode,
  type MobileBridgeSocket,
} from '@maestrly/bot-fleet-protocol'
import {
  GatewayError,
  routeTimeoutMs,
  type CallOptions,
  type FetchLike,
  type GatewayClient,
  type RouteKey,
  type RouteResponse,
} from '../gateway/client'
import type { StreamingFetch, StreamReader } from '../gateway/event-stream'
import type { ComputerPeerInfo } from '../servers/registry'
import type { PinnedTransportNativeModule } from './native-types'

export type ComputerEndpoint = { origin: string; pin: string | null }

const BASE64_LOOKUP = (() => {
  const table = new Int16Array(128).fill(-1)
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
  for (let i = 0; i < chars.length; i++) table[chars.charCodeAt(i)] = i
  return table
})()

/** Pure-JS base64 decoder (works on Hermes, browsers, and Node without Buffer). */
export function bytesFromBase64(input: string): Uint8Array {
  const clean = input.replace(/[^A-Za-z0-9+/=]/g, '')
  let padding = 0
  if (clean.endsWith('==')) padding = 2
  else if (clean.endsWith('=')) padding = 1
  const outLen = Math.max(0, Math.floor((clean.length * 3) / 4) - padding)
  const out = new Uint8Array(outLen)
  let pos = 0
  for (let i = 0; i < clean.length; i += 4) {
    const a = BASE64_LOOKUP[clean.charCodeAt(i)] ?? 0
    const b = BASE64_LOOKUP[clean.charCodeAt(i + 1)] ?? 0
    const c = clean.charCodeAt(i + 2) === 61 ? 0 : (BASE64_LOOKUP[clean.charCodeAt(i + 2)] ?? 0)
    const d = clean.charCodeAt(i + 3) === 61 ? 0 : (BASE64_LOOKUP[clean.charCodeAt(i + 3)] ?? 0)
    const triple = (a << 18) | (b << 12) | (c << 6) | d
    if (pos < outLen) out[pos++] = (triple >> 16) & 0xff
    if (pos < outLen) out[pos++] = (triple >> 8) & 0xff
    if (pos < outLen) out[pos++] = triple & 0xff
  }
  return out
}

/** Candidate endpoints for reaching a paired computer: optional trusted HTTPS first, then TLS-pinned addresses. */
export function computerCandidates(peer: ComputerPeerInfo, hasNativePinning: boolean): ComputerEndpoint[] {
  const out: ComputerEndpoint[] = []
  const seen = new Set<string>()
  const add = (origin: string, pin: string | null) => {
    const key = `${origin}|${pin ?? ''}`
    if (seen.has(key)) return
    seen.add(key)
    out.push({ origin, pin })
  }
  if (peer.trustedOrigin) add(peer.trustedOrigin, null)
  if (peer.fingerprint && hasNativePinning) {
    for (const host of peer.addresses) add(computerOrigin(host, peer.port), peer.fingerprint)
  }
  return out
}

/** Wraps the native TLS-pinned module as a `FetchLike` implementation. */
export function createPinnedFetch(
  native: PinnedTransportNativeModule,
  pin: string | null,
  timeoutMs = 15_000
): FetchLike {
  return async (url, init) => {
    if (init.signal.aborted) throw new Error('Aborted')
    const abortPromise = new Promise<never>((_, reject) => {
      init.signal.addEventListener('abort', () => reject(new Error('Aborted')), { once: true })
    })
    abortPromise.catch(() => {})
    const response = await Promise.race([
      native.request({
        url,
        method: init.method,
        headers: init.headers,
        ...(init.body !== undefined ? { body: init.body } : {}),
        pin,
        timeoutMs,
      }),
      abortPromise,
    ])
    return {
      ok: response.status >= 200 && response.status < 300,
      status: response.status,
      json: async () => (response.body ? JSON.parse(response.body) : null),
    }
  }
}

let nextTransportId = 1
const genId = (prefix: string) => `${prefix}-${nextTransportId++}-${Date.now().toString(36)}`

/** Wraps the native TLS-pinned SSE stream as a `StreamingFetch` compatible with `openEventStream`. */
export function createPinnedStreamingFetch(
  native: PinnedTransportNativeModule,
  pin: string | null,
  makeId: () => string = () => genId('sse')
): StreamingFetch {
  return (url, init) =>
    new Promise((resolve, reject) => {
      if (init.signal.aborted) return reject(new Error('Aborted'))
      const id = makeId()
      const queue: Uint8Array[] = []
      const waiters: Array<(result: { done: boolean; value?: Uint8Array }) => void> = []
      let ended = false
      let opened = false

      const cleanup = () => {
        subOpen.remove()
        subData.remove()
        subEnd.remove()
        init.signal.removeEventListener('abort', onAbort)
      }

      const finish = () => {
        if (ended) return
        ended = true
        cleanup()
        while (waiters.length > 0) waiters.shift()!({ done: true })
      }

      const onAbort = () => {
        native.closeStream(id)
        if (!opened) {
          cleanup()
          reject(new Error('Aborted'))
        } else {
          finish()
        }
      }

      const reader: StreamReader = {
        read: () => {
          if (queue.length > 0) return Promise.resolve({ done: false, value: queue.shift()! })
          if (ended) return Promise.resolve({ done: true })
          return new Promise((res) => waiters.push(res))
        },
        cancel: async () => {
          native.closeStream(id)
          finish()
        },
      }

      const subOpen = native.addListener('streamOpen', (event) => {
        if (event.id !== id || opened) return
        opened = true
        resolve({ status: event.status, body: event.status === 200 ? { getReader: () => reader } : null })
        if (event.status !== 200) finish()
      })

      const subData = native.addListener('streamData', (event) => {
        if (event.id !== id || ended) return
        const bytes = bytesFromBase64(event.chunk)
        if (bytes.length === 0) return
        const waiter = waiters.shift()
        if (waiter) waiter({ done: false, value: bytes })
        else queue.push(bytes)
      })

      const subEnd = native.addListener('streamEnd', (event) => {
        if (event.id !== id) return
        if (!opened) {
          cleanup()
          const error = new Error(event.error ?? 'Stream failed') as Error & { code?: string }
          if (event.code) error.code = event.code
          reject(error)
        } else {
          finish()
        }
      })

      init.signal.addEventListener('abort', onAbort, { once: true })
      native.openStream(id, { url, headers: init.headers, pin, timeoutMs: 15_000 })
    })
}

/** Wraps the native TLS-pinned WebSocket as a `MobileBridgeSocket` for `MobileBridgeClient`. */
export function createPinnedBridgeSocket(
  native: PinnedTransportNativeModule,
  url: string,
  headers: Record<string, string>,
  pin: string | null,
  makeId: () => string = () => genId('ws')
): MobileBridgeSocket {
  const id = makeId()
  let closed = false

  const cleanup = () => {
    subOpen.remove()
    subMessage.remove()
    subError.remove()
    subClose.remove()
  }

  const socket: MobileBridgeSocket = {
    onopen: null,
    onmessage: null,
    onclose: null,
    onerror: null,
    send(data: string) {
      if (!closed) native.sendSocket(id, data)
    },
    close(code = 1000, reason = '') {
      if (closed) return
      closed = true
      native.closeSocket(id, code, reason)
      cleanup()
    },
  }

  const subOpen = native.addListener('wsOpen', (event) => {
    if (event.id === id && !closed) socket.onopen?.()
  })
  const subMessage = native.addListener('wsMessage', (event) => {
    if (event.id === id && !closed) socket.onmessage?.({ data: event.data })
  })
  const subError = native.addListener('wsError', (event) => {
    if (event.id === id && !closed) socket.onerror?.(event)
  })
  const subClose = native.addListener('wsClose', (event) => {
    if (event.id !== id || closed) return
    closed = true
    cleanup()
    socket.onclose?.({ code: event.code, reason: event.reason })
  })

  native.openSocket(id, { url, headers, pin })
  return socket
}

/**
 * Probes candidate addresses of a paired computer in staggered parallel (like `reachPeer` on desktop) and caches the
 * last reachable endpoint so subsequent calls avoid redundant probes while still failing over when switching networks
 * (e.g. home Wi-Fi -> 4G/Tailscale).
 */
export class ComputerEndpointResolver {
  private current: ComputerEndpoint | null = null
  private inflight: Promise<ComputerEndpoint> | null = null

  constructor(
    private readonly peer: ComputerPeerInfo,
    private readonly deps: {
      native: PinnedTransportNativeModule | null
      fetch: FetchLike
      staggerMs?: number
      probeTimeoutMs?: number
    }
  ) {}

  candidates(): ComputerEndpoint[] {
    return computerCandidates(this.peer, this.deps.native !== null)
  }

  /** Returns the cached endpoint when available, otherwise probes all candidates. */
  async resolve(options: { forceProbe?: boolean } = {}): Promise<ComputerEndpoint> {
    if (!options.forceProbe && this.current) return this.current
    const list = this.candidates()
    if (list.length === 0) throw new Error('No reachable address for this computer')
    if (list.length === 1) {
      this.current = list[0]
      return list[0]
    }
    if (this.inflight) return this.inflight
    this.inflight = this.race(list).finally(() => {
      this.inflight = null
    })
    return this.inflight
  }

  invalidate(endpoint?: ComputerEndpoint): void {
    if (!endpoint || this.current?.origin === endpoint.origin) this.current = null
  }

  private async race(list: ComputerEndpoint[]): Promise<ComputerEndpoint> {
    const staggerMs = this.deps.staggerMs ?? 250
    const timeoutMs = this.deps.probeTimeoutMs ?? 5_000
    const controllers: AbortController[] = []
    const timers: ReturnType<typeof setTimeout>[] = []

    const stopAll = () => {
      for (const timer of timers) clearTimeout(timer)
      for (const controller of controllers) controller.abort()
    }

    return new Promise<ComputerEndpoint>((resolve, reject) => {
      let remaining = list.length
      let settled = false
      let lastError: unknown = new Error('Could not reach computer')

      const probe = async (candidate: ComputerEndpoint) => {
        if (settled) return
        const controller = new AbortController()
        controllers.push(controller)
        const timer = setTimeout(() => controller.abort(), timeoutMs)
        timers.push(timer)
        try {
          const fetcher =
            candidate.pin !== null && this.deps.native
              ? createPinnedFetch(this.deps.native, candidate.pin, timeoutMs)
              : this.deps.fetch
          const response = await fetcher(`${candidate.origin}${PEER_PHONE_PATHS.hello}`, {
            method: 'GET',
            headers: { Accept: 'application/json' },
            signal: controller.signal,
          })
          clearTimeout(timer)
          if (!response.ok) throw new Error(`HTTP ${response.status}`)
          const body = (await response.json().catch(() => null)) as { deviceId?: unknown } | null
          if (body?.deviceId && body.deviceId !== this.peer.hostDeviceId)
            throw new Error('The computer identity changed.')
          if (!settled) {
            settled = true
            this.current = candidate
            stopAll()
            resolve(candidate)
          }
        } catch (error) {
          clearTimeout(timer)
          lastError = error
          remaining--
          if (!settled && remaining === 0) {
            settled = true
            stopAll()
            reject(lastError)
          }
        }
      }

      list.forEach((candidate, index) => {
        if (index === 0) void probe(candidate)
        else {
          const delay = setTimeout(() => void probe(candidate), index * staggerMs)
          timers.push(delay)
        }
      })
    })
  }
}

/**
 * GatewayClient-compatible client talking directly to a paired computer's peer server. Supports push registration,
 * test push, attention snapshot/seen, and remote unpair (`DELETE /v1/peer/self`), failing over across LAN/Tailscale.
 */
export function createComputerClient(options: {
  fallbackOrigin: string
  token: string
  resolver: ComputerEndpointResolver
  native: PinnedTransportNativeModule | null
  fetch: FetchLike
}): GatewayClient {
  const headers = (): Record<string, string> => ({
    [FLEET_PROTOCOL_HEADER]: String(FLEET_PROTOCOL_VERSION),
    Authorization: `Bearer ${options.token}`,
  })

  async function callOnce<K extends RouteKey>(
    endpoint: ComputerEndpoint,
    key: K,
    o: CallOptions<K>
  ): Promise<RouteResponse<K>> {
    const route = FLEET_GATEWAY_ROUTES[key]
    const path = key === 'devicesSelfDelete' ? PEER_PHONE_PATHS.self : buildPath(route.path, o.params, o.query)
    const requestHeaders = headers()
    let body: string | undefined
    if (route.body) {
      body = JSON.stringify(route.body.parse(o.body))
      requestHeaders['Content-Type'] = 'application/json'
    }
    const timeoutMs = o.timeoutMs ?? routeTimeoutMs(key)
    const fetcher =
      endpoint.pin !== null && options.native
        ? createPinnedFetch(options.native, endpoint.pin, timeoutMs)
        : options.fetch
    const controller = new AbortController()
    const tooLong = () => new GatewayError('TIMEOUT', 0, 'The computer took too long to answer')
    const timedOut = new Promise<never>((_, reject) => {
      controller.signal.addEventListener('abort', () => reject(tooLong()))
    })
    timedOut.catch(() => {})
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      let response: Awaited<ReturnType<FetchLike>>
      try {
        response = await fetcher(endpoint.origin + path, {
          method: route.method,
          headers: requestHeaders,
          body,
          signal: controller.signal,
        })
      } catch (error) {
        throw controller.signal.aborted
          ? tooLong()
          : new GatewayError('NETWORK', 0, error instanceof Error ? error.message : 'Network error')
      }
      const read = <T>(fallback: T) => Promise.race([response.json().catch(() => fallback), timedOut])
      if (!response.ok) {
        const envelope = fleetErrorEnvelopeSchema.safeParse(await read(null))
        if (envelope.success) throw new GatewayError(envelope.data.code, response.status, envelope.data.message)
        const code: FleetErrorCode =
          response.status === 401 ? 'UNAUTHORIZED' : response.status === 426 ? 'PROTOCOL_INCOMPATIBLE' : 'INTERNAL'
        throw new GatewayError(code, response.status, `Request failed (${response.status})`)
      }
      if (!route.response) return undefined as RouteResponse<K>
      const parsed = route.response.safeParse(await read(undefined))
      if (!parsed.success) throw new GatewayError('BAD_RESPONSE', response.status, 'Unexpected computer response')
      return parsed.data as RouteResponse<K>
    } finally {
      clearTimeout(timer)
    }
  }

  async function call<K extends RouteKey>(key: K, o: CallOptions<K> = {}): Promise<RouteResponse<K>> {
    const endpoint = await options.resolver.resolve().catch((error) => {
      throw new GatewayError('NETWORK', 0, error instanceof Error ? error.message : 'Computer unreachable')
    })
    try {
      return await callOnce(endpoint, key, o)
    } catch (error) {
      if (error instanceof GatewayError && (error.code === 'NETWORK' || error.code === 'TIMEOUT')) {
        options.resolver.invalidate(endpoint)
        if (options.resolver.candidates().length > 1) {
          const next = await options.resolver.resolve({ forceProbe: true }).catch(() => null)
          if (next && next.origin !== endpoint.origin) return callOnce(next, key, o)
        }
      }
      throw error
    }
  }

  return { origin: options.fallbackOrigin, headers, call }
}

/**
 * Dynamic `StreamingFetch` for `AttentionWatcher` against a paired computer: resolves the best reachable LAN/Tailscale
 * endpoint whenever the stream opens or reconnects, using native TLS pinning when needed.
 */
export function createComputerStreamingFetch(options: {
  resolver: ComputerEndpointResolver
  native: PinnedTransportNativeModule | null
  fetchStream: StreamingFetch
}): StreamingFetch {
  return async (url, init) => {
    const parsed = new URL(url)
    const pathAndQuery = parsed.pathname + parsed.search
    const endpoint = await options.resolver.resolve()
    const targetUrl = endpoint.origin + pathAndQuery
    const streamer =
      endpoint.pin !== null && options.native
        ? createPinnedStreamingFetch(options.native, endpoint.pin)
        : options.fetchStream
    try {
      return await streamer(targetUrl, init)
    } catch (error) {
      options.resolver.invalidate(endpoint)
      throw error
    }
  }
}
