import { describe, expect, it, vi } from 'vitest'
import {
  formatComputerPairingLink,
  MOBILE_API_VERSION,
  MOBILE_BRIDGE_CLOSE,
  MOBILE_BRIDGE_PROTOCOL,
  parseComputerPairingLink,
  PEER_PHONE_ENV_ID,
  PEER_PHONE_FEATURES,
} from '@maestrly/bot-fleet-protocol'
import { createAttentionWatcher } from '../src/inbox/watcher'
import { pushLink, pushTarget, registerWithServers } from '../src/notifications/push'
import { createComputerChatsSource } from '../src/peer/chats-source'
import type { PinnedTransportNativeModule } from '../src/peer/native-types'
import { pairWithComputer } from '../src/peer/pairing'
import {
  bytesFromBase64,
  ComputerEndpointResolver,
  createComputerClient,
  createComputerStreamingFetch,
} from '../src/peer/transport'
import { createMetaFeatureRefresher } from '../src/servers/meta-refresh'
import { isComputerServer, memoryStores, ServerRegistry, type PairedServer } from '../src/servers/registry'

const FP = 'b'.repeat(64)

function createMockNativeTransport() {
  const listeners = new Map<string, Set<(event: any) => void>>()
  const emit = (event: string, payload: any) => {
    for (const listener of [...(listeners.get(event) ?? [])]) listener(payload)
  }
  const calls = {
    requests: [] as Array<{ url: string; method: string; pin?: string | null; body?: string }>,
    streams: [] as Array<{ id: string; url: string; pin?: string | null }>,
    sockets: [] as Array<{ id: string; url: string; headers: Record<string, string>; pin?: string | null }>,
    sent: [] as Array<{ id: string; data: string }>,
  }
  let requestHandler: (options: any) => Promise<any> = async () => ({
    status: 200,
    headers: {},
    body: '{}',
    fingerprint: FP,
  })
  const native: PinnedTransportNativeModule = {
    request: async (options) => {
      calls.requests.push({ url: options.url, method: options.method, pin: options.pin, body: options.body })
      return requestHandler(options)
    },
    openStream: (id, options) => {
      calls.streams.push({ id, url: options.url, pin: options.pin })
    },
    closeStream: () => {},
    openSocket: (id, options) => {
      calls.sockets.push({ id, url: options.url, headers: options.headers, pin: options.pin })
    },
    sendSocket: (id, data) => {
      calls.sent.push({ id, data })
    },
    closeSocket: () => {},
    addListener: (eventName: string, listener: (event: any) => void) => {
      let set = listeners.get(eventName)
      if (!set) {
        set = new Set()
        listeners.set(eventName, set)
      }
      set.add(listener)
      return { remove: () => set!.delete(listener) }
    },
  }
  return {
    native,
    calls,
    emit,
    onRequest: (fn: (options: any) => Promise<any>) => {
      requestHandler = fn
    },
  }
}

const sampleComputer = (overrides: Partial<PairedServer> = {}): PairedServer => ({
  id: '11111111-1111-4111-8111-111111111111',
  origin: 'https://100.88.1.5:7690',
  name: 'MacBook Pro',
  deviceName: 'iPhone',
  features: [...PEER_PHONE_FEATURES],
  pairedAt: '2026-12-25T10:00:00.000Z',
  kind: 'computer',
  peer: {
    hostDeviceId: '22222222-2222-4222-8222-222222222222',
    os: 'mac',
    fingerprint: FP,
    port: 7690,
    addresses: ['192.168.1.20', '100.88.1.5'],
    trustedOrigin: null,
  },
  ...overrides,
})

describe('mobile direct computer connections', () => {
  it('persists paired computers alongside legacy bot servers in ServerRegistry', async () => {
    const { secrets, kv } = memoryStores()
    const registry = new ServerRegistry(secrets, kv)
    const botServer: PairedServer = {
      id: 'srv-1',
      origin: 'https://bots.example.ts.net',
      name: 'bots',
      deviceName: 'iPhone',
      features: ['phones', 'attention'],
      pairedAt: '2026-12-25T09:00:00.000Z',
    }
    const computer = sampleComputer()

    await registry.add(botServer, 'bot-token')
    await registry.add(computer, 'peer-token')

    const listed = await registry.list()
    expect(listed).toHaveLength(2)
    expect(isComputerServer(listed.find((s) => s.id === 'srv-1'))).toBe(false)
    expect(isComputerServer(listed.find((s) => s.id === computer.id))).toBe(true)
    expect(listed.find((s) => s.id === computer.id)?.peer?.addresses).toEqual(['192.168.1.20', '100.88.1.5'])
    expect(await registry.token(computer.id)).toBe('peer-token')
  })

  it('pairs via QR link with failover across candidate addresses and pinned certificate verification', async () => {
    const mock = createMockNativeTransport()
    const rawLink = formatComputerPairingLink({
      addresses: ['192.168.1.20', '100.88.1.5'],
      port: 7690,
      fingerprint: FP,
      code: '7KQ2-M9XD',
      name: 'MacBook Pro',
    })
    const parsedLink = parseComputerPairingLink(rawLink)!

    mock.onRequest(async (options) => {
      if (options.url.includes('192.168.1.20')) throw new Error('Network unreachable')
      return {
        status: 200,
        headers: {},
        fingerprint: FP,
        body: JSON.stringify({
          deviceId: '11111111-1111-4111-8111-111111111111',
          token: 't'.repeat(43),
          hostDeviceId: '22222222-2222-4222-8222-222222222222',
          name: 'MacBook Pro',
          os: 'mac',
          fingerprint: FP,
          port: 7690,
          addresses: ['100.88.1.5', '192.168.1.20'],
          features: ['phones', 'attention'],
        }),
      }
    })

    const result = await pairWithComputer(
      { link: parsedLink, code: parsedLink.code, deviceName: 'iPhone', platform: 'ios', locale: 'pt-BR' },
      { native: mock.native, fetch: vi.fn() }
    )
    expect(result.server.kind).toBe('computer')
    expect(result.server.name).toBe('MacBook Pro')
    expect(result.server.peer?.fingerprint).toBe(FP)
    expect(mock.calls.requests.map((r) => r.url)).toEqual([
      'https://192.168.1.20:7690/v1/peer/phone-pair',
      'https://100.88.1.5:7690/v1/peer/phone-pair',
    ])
    expect(mock.calls.requests[1].pin).toBe(FP)
  })

  it('rejects manual pairing if TLS fingerprint disagrees with the computer response', async () => {
    const mock = createMockNativeTransport()
    mock.onRequest(async () => ({
      status: 200,
      headers: {},
      fingerprint: 'c'.repeat(64),
      body: JSON.stringify({
        deviceId: '11111111-1111-4111-8111-111111111111',
        token: 't'.repeat(43),
        hostDeviceId: '22222222-2222-4222-8222-222222222222',
        name: 'MacBook Pro',
        os: 'mac',
        fingerprint: FP,
        port: 7690,
        addresses: ['100.88.1.5'],
        features: ['phones', 'attention'],
      }),
    }))

    await expect(
      pairWithComputer(
        { address: '100.88.1.5', code: '7KQ2-M9XD', deviceName: 'iPhone', platform: 'ios' },
        { native: mock.native, fetch: vi.fn() }
      )
    ).rejects.toThrow(/fingerprint/i)
  })

  it('resolves LAN vs Tailscale endpoints, routes push/attention/unpair, and skips /v1/meta refresh', async () => {
    const computer = sampleComputer()
    const mock = createMockNativeTransport()
    mock.onRequest(async (options) => {
      if (options.url.includes('192.168.1.20')) throw new Error('LAN unreachable')
      if (options.url.endsWith('/v1/peer/hello')) {
        return {
          status: 200,
          headers: {},
          fingerprint: FP,
          body: JSON.stringify({ deviceId: computer.peer!.hostDeviceId, name: 'MacBook Pro' }),
        }
      }
      if (options.url.endsWith('/v1/devices/self/push')) {
        return {
          status: 200,
          headers: {},
          fingerprint: FP,
          body: JSON.stringify({ ...JSON.parse(options.body), updatedAt: '2026-12-25T10:00:00.000Z' }),
        }
      }
      if (options.url.endsWith('/v1/peer/self') && options.method === 'DELETE') {
        return { status: 204, headers: {}, fingerprint: FP, body: '' }
      }
      return { status: 404, headers: {}, fingerprint: FP, body: '{}' }
    })

    const resolver = new ComputerEndpointResolver(computer.peer!, {
      native: mock.native,
      fetch: vi.fn(),
      staggerMs: 5,
      probeTimeoutMs: 500,
    })
    const client = createComputerClient({
      fallbackOrigin: computer.origin,
      token: 'peer-token',
      resolver,
      native: mock.native,
      fetch: vi.fn(),
    })

    // Register push notifications with badgeOthers via standard registerWithServers
    const regResults = await registerWithServers({
      servers: [computer],
      token: 'ExponentPushToken[dddddddddddddddddddddd]',
      platform: 'ios',
      locale: 'pt-BR',
      preferences: { waiting: true, replies: true, routines: true, errors: true },
      badgeOthersByServer: { [computer.id]: 2 },
      clientFor: async () => client,
    })
    expect(regResults[computer.id]).toBe('registered')

    // Push tap opens the computer's chat directly
    const target = pushTarget(
      { v: 1, device: computer.id, kind: 'chat', id: 'conv-42', category: 'waiting', env: PEER_PHONE_ENV_ID },
      [computer]
    )
    expect(target).toEqual({ serverId: computer.id, kind: 'chat', id: 'conv-42', environmentId: 'local' })
    expect(pushLink(target!)).toBe(`/chat/conv-42?server=${computer.id}&env=local`)

    // Unpair calls DELETE /v1/peer/self
    await client.call('devicesSelfDelete')
    expect(mock.calls.requests.some((r) => r.method === 'DELETE' && r.url.endsWith('/v1/peer/self'))).toBe(true)

    // Meta refresher skips computers
    const clientForSpy = vi.fn(async () => client)
    const refresher = createMetaFeatureRefresher({ clientFor: clientForSpy, onFeatures: vi.fn() })
    await refresher.refresh([computer])
    expect(clientForSpy).not.toHaveBeenCalled()
  })

  it('streams SSE attention over pinned transport preserving multibyte UTF-8 across chunk boundaries', async () => {
    const computer = sampleComputer({
      peer: {
        hostDeviceId: '22222222-2222-4222-8222-222222222222',
        os: 'mac',
        fingerprint: FP,
        port: 7690,
        addresses: ['100.88.1.5'],
        trustedOrigin: null,
      },
    })
    const mock = createMockNativeTransport()
    const resolver = new ComputerEndpointResolver(computer.peer!, { native: mock.native, fetch: vi.fn() })
    const streamFetch = createComputerStreamingFetch({
      resolver,
      native: mock.native,
      fetchStream: vi.fn(),
    })

    const watcher = createAttentionWatcher({
      serverId: computer.id,
      features: computer.features,
      call: (async (key: string) => {
        if (key === 'attention') return { entries: [], at: '2026-12-25T10:00:00.000Z' }
        throw new Error(`Unexpected call ${key}`)
      }) as any,
      transport: {
        mode: 'standalone',
        origin: computer.origin,
        headers: () => ({ Authorization: 'Bearer tok' }),
        fetchStream: streamFetch,
      },
    })

    watcher.start()
    await new Promise((resolve) => setTimeout(resolve, 10))
    const streamId = mock.calls.streams[0]?.id
    expect(streamId).toBeTruthy()
    expect(mock.calls.streams[0]?.pin).toBe(FP)

    mock.emit('streamOpen', { id: streamId, status: 200, fingerprint: FP })

    // Split a multibyte UTF-8 title ("Revisão 🚀") across two base64 chunks!
    const ssePayload =
      `event: fleet\ndata: ${JSON.stringify({ type: 'hello', at: '2026-12-25T10:00:00.000Z', lastActivitySeq: 0 })}\n\n` +
      `event: fleet\ndata: ${JSON.stringify({
        type: 'attention.updated',
        upsert: [
          {
            key: 'chat:local/conv-9',
            source: 'chat',
            kind: 'approval',
            at: '2026-12-25T10:01:00.000Z',
            title: 'Revisão 🚀',
            environmentId: 'local',
            conversationId: 'conv-9',
          },
        ],
        remove: [],
      })}\n\n`
    const bytes = new TextEncoder().encode(ssePayload)
    // Cut right inside the 4-byte emoji UTF-8 sequence.
    const emojiIdx = ssePayload.indexOf('🚀')
    const splitPoint = new TextEncoder().encode(ssePayload.slice(0, emojiIdx)).length + 2
    const chunkA = Buffer.from(bytes.subarray(0, splitPoint)).toString('base64')
    const chunkB = Buffer.from(bytes.subarray(splitPoint)).toString('base64')

    expect(bytesFromBase64(chunkA).length).toBe(splitPoint)
    mock.emit('streamData', { id: streamId, chunk: chunkA })
    mock.emit('streamData', { id: streamId, chunk: chunkB })
    await new Promise((resolve) => setTimeout(resolve, 20))

    expect(watcher.getState().entries.get('chat:local/conv-9')?.title).toBe('Revisão 🚀')
    watcher.stop()
  })

  it('connects MobileBridgeClient directly to a computer via pinned WebSocket and handles remote removal', async () => {
    const computer = sampleComputer({
      peer: {
        hostDeviceId: '22222222-2222-4222-8222-222222222222',
        os: 'mac',
        fingerprint: FP,
        port: 7690,
        addresses: ['100.88.1.5'],
        trustedOrigin: null,
      },
    })
    const mock = createMockNativeTransport()
    const resolver = new ComputerEndpointResolver(computer.peer!, { native: mock.native, fetch: vi.fn() })
    const source = createComputerChatsSource(
      computer,
      'peer-token',
      resolver,
      { appVersion: '0.1.1', deviceName: 'iPhone', os: 'ios', locale: 'en' },
      async () => '',
      { native: mock.native }
    )

    const states: string[] = []
    const connection = source.connect({
      onEvent: () => {},
      onState: (state) => states.push(state),
      onReady: () => {},
    })

    await new Promise((resolve) => setTimeout(resolve, 10))
    const ws = mock.calls.sockets[0]
    expect(ws.url).toBe('wss://100.88.1.5:7690/v1/bridge')
    expect(ws.pin).toBe(FP)
    expect(ws.headers.Authorization).toBe('Bearer peer-token')

    mock.emit('wsOpen', { id: ws.id, fingerprint: FP })
    mock.emit('wsMessage', {
      id: ws.id,
      data: JSON.stringify({
        t: 'welcome',
        protocol: MOBILE_BRIDGE_PROTOCOL,
        appVersion: '0.52.0',
        mobileApi: MOBILE_API_VERSION,
        host: { os: 'mac' },
      }),
    })
    expect(states).toContain('open')

    // Computer removes this phone (close code 4010) -> unauthorized terminal state.
    mock.emit('wsClose', { id: ws.id, code: MOBILE_BRIDGE_CLOSE.removed, reason: 'removed' })
    expect(states.at(-1)).toBe('unauthorized')
    connection.close()
  })
})
