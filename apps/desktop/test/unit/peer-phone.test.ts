import { EventEmitter } from 'node:events'
import https from 'node:https'
import { describe, expect, it } from 'vitest'
import { WebSocket, type ClientOptions } from 'ws'
import {
  FLEET_INSTANCE_BRIDGE_PATH,
  FLEET_PROTOCOL_HEADER,
  FLEET_PROTOCOL_VERSION,
  MobileBridgeClient,
  PEER_PHONE_ENV_ID,
  PEER_PHONE_PATHS,
  type MobileBridgeSocket,
} from '@maestrly/bot-fleet-protocol'
import { REMOTE_BRIDGE_CLOSE, REMOTE_BRIDGE_PROTOCOL } from '../../src/shared/remote-bridge'
import { PeerAttentionHub, type PeerAttentionSource } from '../../src/main/peer/attention'
import { PeerController } from '../../src/main/peer/controller'
import { PeerHosting } from '../../src/main/peer/hosting'
import { peerRequest, pinnedTls } from '../../src/main/peer/http'
import { loadOrCreateIdentity, type PeerStorage } from '../../src/main/peer/identity'
import { PeerHosts } from '../../src/main/peer/peer-hosts'
import { PhonePairings } from '../../src/main/peer/phone-pairing'
import { PeerPushNotifier, type PeerPushMessage, type PeerPushSender } from '../../src/main/peer/push'
import { newPhonePeerRecord, PeerStore } from '../../src/main/peer/store'
import { IpcHandlerTable } from '../../src/main/remote-host/ipc-handler-table'

function memoryStorage(secretsAvailable = true): PeerStorage & { data: Map<string, string>; secrets: Map<string, string> } {
  const data = new Map<string, string>()
  const secrets = new Map<string, string>()
  return {
    data,
    secrets,
    get: (key) => data.get(key) ?? null,
    set: (key, value) => void data.set(key, value),
    getSecret: (key) => (secretsAvailable ? (secrets.get(key) ?? null) : null),
    setSecret: (key, value) => {
      if (!secretsAvailable) return false
      secrets.set(key, value)
      return true
    },
    removeSecret: (key) => void secrets.delete(key),
    secretsAvailable: () => secretsAvailable,
  }
}

function fakeAttentionHarness() {
  const permissions = new EventEmitter()
  const questions = new EventEmitter()
  const statusListeners = new Set<(id: string, status: string) => void>()
  const changeListeners = new Set<(id: string) => void>()
  const seenListeners = new Set<(id: string) => void>()
  const conversations = new Map<string, { name: string; status: string; marked: boolean; routine?: boolean }>()
  conversations.set('conv-1', { name: 'Fix mobile sync', status: 'working', marked: false })

  const source: PeerAttentionSource = {
    permissions,
    questions,
    watchStatuses: (listener) => {
      statusListeners.add(listener)
      return () => statusListeners.delete(listener)
    },
    conversation: (id) => {
      const item = conversations.get(id)
      return item ? { name: item.name } : undefined
    },
    listConversationsForAttention: () =>
      [...conversations.entries()].map(([id, item]) => ({
        id,
        name: item.name,
        status: item.status,
        marked: item.marked,
        at: Date.now(),
        routine: item.routine,
      })),
    conversationState: (id) => {
      const item = conversations.get(id)
      if (!item) return null
      return {
        status: item.status,
        marked: item.marked,
        hasPendingPlan: false,
        eligible: !item.routine,
        routine: item.routine === true,
      }
    },
    hasPendingPlan: () => false,
    routineRun: () => null,
    watchChanges: (listener) => {
      changeListeners.add(listener)
      return () => changeListeners.delete(listener)
    },
    watchSeen: (listener) => {
      seenListeners.add(listener)
      return () => seenListeners.delete(listener)
    },
    clearMark: (id) => {
      const item = conversations.get(id)
      if (!item) return false
      const had = item.marked
      item.marked = false
      if (item.status === 'waiting') item.status = 'idle'
      return had
    },
    emitAttention: () => {},
  }

  return {
    source,
    conversations,
    askPermission(id: string) {
      const item = conversations.get(id)
      if (item) {
        item.status = 'waiting'
        item.marked = true
      }
      permissions.emit('asked', { conversationId: id })
    },
    finishTurn(id: string) {
      const item = conversations.get(id)
      if (item) {
        item.status = 'ready'
        item.marked = true
      }
      for (const listener of statusListeners) listener(id, 'ready')
    },
  }
}

function wsToMobileBridgeSocket(ws: WebSocket): MobileBridgeSocket {
  const adapter: MobileBridgeSocket = {
    onopen: null,
    onmessage: null,
    onclose: null,
    onerror: null,
    send: (data) => ws.send(data),
    close: (code, reason) => ws.close(code, reason),
  }
  ws.on('open', () => adapter.onopen?.())
  ws.on('message', (data) => adapter.onmessage?.({ data: data.toString('utf8') }))
  ws.on('close', (code, reason) => adapter.onclose?.({ code, reason: reason.toString('utf8') }))
  ws.on('error', (error) => adapter.onerror?.(error))
  return adapter
}

describe('peer phone pairing, push notifications, and direct mobile bridge', () => {
  it('creates one-use pairing codes, redeems once, stores push tokens in keyring, and excludes phones from PeerHosts', () => {
    const now = 1_700_000_000_000
    const storage = memoryStorage()
    const identity = loadOrCreateIdentity(storage, { defaultName: () => 'Studio Mac' })!
    const store = new PeerStore(storage)
    const pairings = new PhonePairings({
      identity: () => identity,
      name: () => 'Studio Mac',
      os: 'mac',
      port: () => 7690,
      localAddresses: () => ['100.88.1.5', '192.168.1.20'],
      store,
      now: () => now,
      generateCode: () => '7KQ2M9XD',
    })

    const created = pairings.create()
    expect(created.code).toBe('7KQ2-M9XD')
    expect(created.fingerprint).toBe(identity.fingerprint)

    const redeemed = pairings.redeem(
      { code: '7kq2-m9xd', deviceName: 'Work iPhone', platform: 'ios', locale: 'pt-BR' },
      '100.88.1.9'
    )
    expect(redeemed.name).toBe('Studio Mac')
    expect(redeemed.os).toBe('mac')
    expect(redeemed.features).toEqual(['phones', 'attention'])

    // Code is single-use: redeeming a second time fails with 401.
    expect(() =>
      pairings.redeem({ code: '7KQ2-M9XD', deviceName: 'Second', platform: 'android' }, '100.88.1.9')
    ).toThrow(/Invalid or expired/)

    // Phones are stored in PeerStore but never dialed by PeerHosts.
    expect(store.list()).toHaveLength(1)
    expect(store.list()[0].kind).toBe('phone')
    expect(new PeerHosts({ store }).list()).toHaveLength(0)

    // Push tokens live only in the secret store, never in plain record JSON.
    const saved = store.setPushRegistration(redeemed.deviceId, {
      provider: 'expo',
      token: 'ExponentPushToken[aaaaaaaaaaaaaaaaaaaaaa]',
      platform: 'ios',
      locale: 'pt-BR',
      preferences: { waiting: true, replies: true, routines: false, errors: true },
      badgeOthers: 3,
      updatedAt: new Date(now).toISOString(),
    })
    expect(saved).toBe(true)
    expect(storage.data.get('peer.records')).not.toContain('aaaaaaaaaaaaaaaaaaaaaa')
    expect(store.getPushRegistration(redeemed.deviceId)?.token).toBe('ExponentPushToken[aaaaaaaaaaaaaaaaaaaaaa]')

    // Removing the phone also clears its push token from the keyring.
    expect(store.remove(redeemed.deviceId)).toBe(true)
    expect(storage.secrets.get(`peer.push.${redeemed.deviceId}`)).toBeUndefined()
  })

  it('sends localized push notifications with badges, respects preferences, deduplicates bursts, and drops unregistered tokens', async () => {
    const now = 1_700_000_000_000
    const storage = memoryStorage()
    const store = new PeerStore(storage)
    const phoneId = '11111111-1111-4111-8111-111111111111'
    store.savePhone(
      newPhonePeerRecord({
        deviceId: phoneId,
        name: 'iPhone',
        platform: 'ios',
        issuedToken: 't'.repeat(40),
        now,
      })
    )
    const sent: PeerPushMessage[] = []
    let nextOutcome: { ok: true } | { ok: false; unregistered: boolean } = { ok: true }
    const sender: PeerPushSender = {
      send: async (messages) => {
        sent.push(...messages)
        return messages.map(() => nextOutcome)
      },
    }
    const notifier = new PeerPushNotifier({
      store,
      sender,
      computerName: () => 'Studio Mac',
      attentionCount: () => 2,
      now: () => now,
    })

    notifier.register(phoneId, {
      provider: 'expo',
      token: 'ExponentPushToken[bbbbbbbbbbbbbbbbbbbbbb]',
      platform: 'ios',
      locale: 'pt-BR',
      preferences: { waiting: true, replies: false, routines: true, errors: true },
      badgeOthers: 4,
    })

    // Replies disabled -> nothing sent.
    await notifier.chat('conv-1', 'Meu Chat', 'finished')
    expect(sent).toHaveLength(0)

    // Permission waiting enabled -> localized PT-BR push with badge = 2 + 4 = 6.
    await notifier.chat('conv-1', 'Meu Chat', 'waiting')
    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({
      title: 'Meu Chat',
      body: 'Precisa da sua aprovação',
      badge: 6,
      data: { v: 1, device: phoneId, kind: 'chat', id: 'conv-1', category: 'waiting', env: PEER_PHONE_ENV_ID },
    })

    // Same event inside dedup window (20s) is suppressed.
    await notifier.chat('conv-1', 'Meu Chat', 'waiting')
    expect(sent).toHaveLength(1)

    // Test notification works and drops token on DeviceNotRegistered.
    await notifier.test(phoneId)
    expect(sent).toHaveLength(2)
    expect(sent[1].body).toBe('As notificações de Studio Mac funcionam.')

    nextOutcome = { ok: false, unregistered: true }
    await expect(notifier.test(phoneId)).rejects.toThrow(/push service/i)
    expect(store.getPushRegistration(phoneId)).toBeNull()
  })

  it('pairs a real phone over HTTPS, isolates phone routes, bridges MobileBridgeClient, streams SSE attention, and triggers push', async () => {
    const storage = memoryStorage()
    const identity = loadOrCreateIdentity(storage, { defaultName: () => 'MacBook Pro' })!
    const store = new PeerStore(storage)
    const table = new IpcHandlerTable()
    table.record('workspace:list', 'invoke', () => [
      { id: 'ws-1', name: 'maestrly-app', conversations: [] },
    ])
    table.record('conversation:list-standalone', 'invoke', () => [
      {
        id: 'conv-1',
        name: 'Fix mobile sync',
        scope: 'standalone',
        status: 'working',
        createdAt: 1_700_000_000_000,
        lastActivityAt: 1_700_000_000_000,
      },
    ])

    const harness = fakeAttentionHarness()
    const pushed: PeerPushMessage[] = []
    const hosting = new PeerHosting({
      storage,
      identity: () => identity,
      store,
      appVersion: '0.52.0',
      os: 'mac',
      hub: {
        table,
        appVersion: '0.52.0',
        hostInfo: () => ({
          os: 'mac',
          hostName: 'macbook.local',
          homeDir: '/Users/dev',
          roots: ['/Users/dev'],
          desktopEffects: false,
          editor: false,
          browser: false,
          computer: false,
          folderTransfers: false,
          routines: false,
        }),
        log: () => {},
      },
      hostFiles: {
        stat: async () => ({ exists: false }),
        list: async () => ({ entries: [] }),
        read: async () => ({ ok: false, status: 404, message: 'no' }),
        write: async () => ({ ok: false, status: 403, message: 'no' }),
        uploadStart: async () => ({ ok: false, status: 403, message: 'no' }),
        uploadChunk: async () => ({ ok: false, status: 403, message: 'no' }),
        uploadFinish: async () => ({ ok: false, status: 403, message: 'no' }),
        archiveStart: async () => ({ ok: false, status: 403, message: 'no' }),
        archiveRead: async () => ({ ok: false, status: 403, message: 'no' }),
        sweep: async () => {},
      } as unknown as ConstructorParameters<typeof PeerHosting>[0]['hostFiles'],
      editor: { request: async () => {}, upgrade: () => {}, closeAll: () => {} },
      attention: harness.source,
      pushSender: {
        send: async (messages) => {
          pushed.push(...messages)
          return messages.map(() => ({ ok: true as const }))
        },
      },
      holdAwake: () => () => {},
      localAddresses: () => ['127.0.0.1'],
      onPrompt: () => {},
      onChange: () => {},
      bind: { host: '127.0.0.1', port: 0 },
    })

    const controller = new PeerController({
      available: () => true,
      name: () => 'MacBook Pro',
      identity: () => identity,
      rename: () => false,
      store,
      hosting: () => hosting,
      appVersion: '0.52.0',
      os: 'mac',
      localAddresses: () => ['127.0.0.1'],
      onChange: () => {},
    })

    await hosting.setEnabled(true)
    const port = hosting.listeningPort()!
    expect(port).toBeGreaterThan(0)

    try {
      const codeResult = controller.createPhonePairing()
      expect(codeResult.ok).toBe(true)
      if (!codeResult.ok) return

      // 1. Pair phone over pinned HTTPS
      const pairRes = await peerRequest<{
        deviceId: string
        token: string
        fingerprint: string
        name: string
      }>({ host: '127.0.0.1', port }, 'POST', PEER_PHONE_PATHS.pair, {
        pin: identity.certPem,
        body: { code: codeResult.pairing.code, deviceName: 'My iPhone', platform: 'ios', locale: 'en' },
      })
      expect(pairRes.status).toBe(200)
      expect(pairRes.body.fingerprint).toBe(identity.fingerprint)
      const authHeaders = {
        [FLEET_PROTOCOL_HEADER]: String(FLEET_PROTOCOL_VERSION),
        Authorization: `Bearer ${pairRes.body.token}`,
      }

      // 2. Overview lists the phone with kind='phone' and platform='ios'
      const overview = controller.overview()
      expect(overview.computers).toHaveLength(1)
      expect(overview.computers[0]).toMatchObject({
        deviceId: pairRes.body.deviceId,
        name: 'My iPhone',
        kind: 'phone',
        platform: 'ios',
        address: null,
      })

      // 3. Phone token cannot access computer-only routes (editor/host-files) -> 403
      const forbidden = await peerRequest({ host: '127.0.0.1', port }, 'GET', '/v1/editor/index.html', {
        pin: identity.certPem,
        headers: authHeaders,
      })
      expect(forbidden.status).toBe(403)

      // 4. Phone token cannot open a desktop IPC session on /v1/bridge (mobileOnly enforced)
      const desktopAttempt = await new Promise<number>((resolve, reject) => {
        const ws = new WebSocket(`wss://127.0.0.1:${port}${FLEET_INSTANCE_BRIDGE_PATH}`, {
          headers: authHeaders,
          ...pinnedTls(identity.certPem),
        } as unknown as ClientOptions)
        ws.on('open', () => {
          ws.send(
            JSON.stringify({
              t: 'hello',
              protocol: REMOTE_BRIDGE_PROTOCOL,
              appVersion: '0.52.0',
              client: { deviceName: 'Fake Mac', os: 'mac', locale: 'en' },
            })
          )
        })
        ws.on('close', (code) => resolve(code))
        ws.on('error', reject)
      })
      expect(desktopAttempt).toBe(REMOTE_BRIDGE_CLOSE.refused)

      // 5. Phone connects via MobileBridgeClient (with React Native-style same-host Origin) and reads workspaces/chats
      let bridgeReady!: () => void
      const readyPromise = new Promise<void>((resolve) => {
        bridgeReady = resolve
      })
      const bridge = new MobileBridgeClient({
        connect: async () => {
          const ws = new WebSocket(`wss://127.0.0.1:${port}${FLEET_INSTANCE_BRIDGE_PATH}`, {
            headers: { ...authHeaders, Origin: `https://127.0.0.1:${port}` },
            ...pinnedTls(identity.certPem),
          } as unknown as ClientOptions)
          return wsToMobileBridgeSocket(ws)
        },
        appVersion: '0.1.1',
        client: { deviceName: 'My iPhone', os: 'ios', locale: 'en' },
        onEvent: () => {},
        onState: () => {},
        onReady: () => bridgeReady(),
      })
      bridge.start()
      await readyPromise

      expect(hosting.connected()).toContain(pairRes.body.deviceId)
      const lists = await bridge.invoke('lists', {})
      expect(lists.workspaces.map((w) => w.name)).toEqual(['maestrly-app'])
      expect(lists.chats.map((c) => c.name)).toEqual(['Fix mobile sync'])

      // 6. Register push notifications and send a test push
      const regRes = await peerRequest({ host: '127.0.0.1', port }, 'PUT', PEER_PHONE_PATHS.push, {
        pin: identity.certPem,
        headers: authHeaders,
        body: {
          provider: 'expo',
          token: 'ExponentPushToken[cccccccccccccccccccccc]',
          platform: 'ios',
          locale: 'en',
          preferences: { waiting: true, replies: true, routines: true, errors: true },
          badgeOthers: 1,
        },
      })
      expect(regRes.status).toBe(200)

      const testRes = await peerRequest({ host: '127.0.0.1', port }, 'POST', PEER_PHONE_PATHS.pushTest, {
        pin: identity.certPem,
        headers: authHeaders,
        body: {},
      })
      expect(testRes.status).toBe(200)
      expect(pushed).toHaveLength(1)
      expect(pushed[0]).toMatchObject({ body: 'Notifications from MacBook Pro work.', badge: 1 })

      // 7. Subscribe to SSE attention stream, trigger permission request, verify SSE + push, then mark seen
      const sseFrames: string[] = []
      const sseReq = https.request({
        host: '127.0.0.1',
        port,
        method: 'GET',
        path: `${PEER_PHONE_PATHS.events}?attention=2`,
        headers: authHeaders,
        ...pinnedTls(identity.certPem),
      })
      const gotHello = new Promise<void>((resolve) => {
        sseReq.on('response', (res) => {
          expect(res.statusCode).toBe(200)
          res.setEncoding('utf8')
          res.on('data', (chunk: string) => {
            sseFrames.push(chunk)
            if (chunk.includes('"type":"hello"')) resolve()
          })
        })
      })
      sseReq.end()
      await gotHello

      harness.askPermission('conv-1')
      await new Promise((resolve) => setTimeout(resolve, 40))

      const snapshotRes = await peerRequest<{ entries: Array<{ key: string; kind: string }> }>(
        { host: '127.0.0.1', port },
        'GET',
        PEER_PHONE_PATHS.attention,
        { pin: identity.certPem, headers: authHeaders }
      )
      expect(snapshotRes.status).toBe(200)
      expect(snapshotRes.body.entries).toHaveLength(1)
      expect(snapshotRes.body.entries[0]).toMatchObject({ key: 'chat:local/conv-1', kind: 'approval' })
      expect(sseFrames.join('')).toContain('"type":"attention.updated"')
      expect(pushed.some((m) => m.title === 'Fix mobile sync' && m.body === 'Needs your approval')).toBe(true)

      const seenRes = await peerRequest<{ cleared: string[] }>(
        { host: '127.0.0.1', port },
        'POST',
        PEER_PHONE_PATHS.attentionSeen,
        { pin: identity.certPem, headers: authHeaders, body: { keys: ['chat:local/conv-1'] } }
      )
      expect(seenRes.status).toBe(200)
      expect(seenRes.body.cleared).toEqual(['chat:local/conv-1'])

      // 8. Remote self-unpair removes phone and closes sessions
      sseReq.destroy()
      const unpairRes = await peerRequest({ host: '127.0.0.1', port }, 'DELETE', PEER_PHONE_PATHS.self, {
        pin: identity.certPem,
        headers: authHeaders,
      })
      expect(unpairRes.status).toBe(204)
      expect(store.list()).toHaveLength(0)

      bridge.stop()
    } finally {
      await hosting.stop()
    }
  })

  it('PeerAttentionHub clears seen keys and evicts entries cleanly', () => {
    const harness = fakeAttentionHarness()
    const notified: string[] = []
    const hub = new PeerAttentionHub({
      source: harness.source,
      onNotify: (event) => notified.push(`${event.conversationId}:${event.kind}`),
    })
    hub.start()
    harness.finishTurn('conv-1')
    expect(hub.count()).toBe(1)
    expect(notified).toEqual(['conv-1:finished'])
    expect(hub.seen(['chat:local/conv-1'])).toEqual({ cleared: ['chat:local/conv-1'] })
    expect(hub.count()).toBe(0)
    hub.stop()
  })
})
