import { createHash } from 'node:crypto'
import { expect, test, vi } from 'vitest'
import { artifactRoute } from '../src/artifact-routes.js'
import type { GatewayContext } from '../src/context.js'
import { toWire } from '@maestrly/artifact-host'
import { harness } from './harness.js'

const bundle = (extra = {}) => ({
  title: 'Synthetic artifact',
  owner: { kind: 'local', id: 'spoof' },
  origin: { workspaceId: 'spoof', conversationId: 'conversation', conversationTitle: 'Test' },
  files: [{ path: 'index.html', bytes: new TextEncoder().encode('<h1>Test</h1>') }],
  ...extra,
})
const call = (method: string, args: unknown[]) => ({ method, args: toWire(args) })

test('device and bot credentials stay on their API; disabled causes are distinct', async () => {
  const h = await harness()
  expect((await h.request('GET', '/v1/artifacts/host')).status).toBe(200)
  expect((await h.request('POST', '/v1/artifacts/admin', call('list', []), false, h.botHeaders())).status).toBe(401)
  expect(
    (await h.request('POST', '/internal/v1/artifacts/admin', call('list', []), true, h.publicHeaders)).status
  ).toBe(401)
  expect(await (await h.request('POST', '/v1/artifacts/admin', call('list', []))).json()).toMatchObject({
    ok: false,
    error: { code: 'host_unavailable', details: { reason: 'server_off' } },
  })
  await h.artifacts.update({ enabled: true })
  expect(await (await h.request('POST', '/internal/v1/artifacts/admin', call('list', []), true)).json()).toMatchObject({
    ok: false,
    error: { details: { reason: 'bot_off' } },
  })
})

test('bot creation stamps ownership, allows cross-owner agent access, and blocks owner-only methods', async () => {
  const h = await harness()
  await h.artifacts.update({ enabled: true })
  await h.lifecycle.patch(h.bot.id, { publishArtifacts: true })
  const own = await (await h.request('POST', '/internal/v1/artifacts/upload', call('create', [bundle()]), true)).json()
  expect(own.ok).toBe(true)
  expect(own.value).toMatchObject({ ownerKind: 'bot', ownerId: h.bot.id, workspaceId: null })
  const device = await (
    await h.request(
      'POST',
      '/v1/artifacts/upload',
      call('create', [
        bundle({ origin: { workspaceId: 'ws-1', conversationId: 'dev-conv', conversationTitle: 'Dev chat' } }),
      ])
    )
  ).json()
  expect(device.ok).toBe(true)
  expect(device.value.ownerKind).toBe('device')
  expect(device.value.ownerId).not.toBe('spoof')

  const list = await (
    await h.request(
      'POST',
      '/internal/v1/artifacts/admin',
      call('list', [{ ownerKind: 'device', ownerId: 'spoof' }]),
      true
    )
  ).json()
  expect(new Set(list.value.map((item: { id: string }) => item.id))).toEqual(new Set([own.value.id, device.value.id]))
  const byProject = await (
    await h.request('POST', '/internal/v1/artifacts/admin', call('list', [{ workspaceId: 'ws-1' }]), true)
  ).json()
  expect(byProject.value.map((item: { id: string }) => item.id)).toEqual([device.value.id])

  expect(
    await (await h.request('POST', '/internal/v1/artifacts/admin', call('get', [device.value.id]), true)).json()
  ).toMatchObject({ ok: true, value: { id: device.value.id } })
  expect(
    await (await h.request('POST', '/internal/v1/artifacts/admin', call('listFiles', [device.value.id]), true)).json()
  ).toMatchObject({ ok: true, value: [expect.objectContaining({ path: 'index.html' })] })
  expect(
    await (
      await h.request(
        'POST',
        '/internal/v1/artifacts/admin',
        call('readFile', [device.value.id, 1, 'index.html']),
        true
      )
    ).json()
  ).toMatchObject({ ok: true })
  expect(
    await (
      await h.request('POST', '/internal/v1/artifacts/admin', call('listResponses', [device.value.id]), true)
    ).json()
  ).toEqual({ ok: true, value: { responses: [], nextCursor: null } })

  const thread = await h.artifacts
    .admin()!
    .addComment(device.value.id, { author: 'owner', body: 'Bot, update this?', version: 1 })
  expect(
    await (
      await h.request('POST', '/internal/v1/artifacts/admin', call('listComments', [device.value.id]), true)
    ).json()
  ).toMatchObject({ ok: true, value: { comments: [expect.objectContaining({ id: thread.id })] } })
  expect(
    await (
      await h.request(
        'POST',
        '/internal/v1/artifacts/admin',
        call('addComment', [device.value.id, { parentId: thread.id, author: 'owner', body: 'Updated.' }]),
        true
      )
    ).json()
  ).toMatchObject({ ok: true, value: { author: { kind: 'agent' } } })
  expect(
    await (
      await h.request(
        'POST',
        '/internal/v1/artifacts/admin',
        call('setCommentResolved', [device.value.id, thread.id, true]),
        true
      )
    ).json()
  ).toMatchObject({ ok: true })

  const update = await (
    await h.request(
      'POST',
      '/internal/v1/artifacts/upload',
      call('update', [
        {
          id: device.value.id,
          baseVersion: 1,
          conversationTitle: 'Bot overwrite',
          change: { kind: 'replace', files: bundle().files },
        },
      ]),
      true
    )
  ).json()
  expect(update).toMatchObject({
    ok: true,
    value: { id: device.value.id, currentVersion: 2, conversationTitle: 'Dev chat' },
  })

  expect(
    await (await h.request('POST', '/internal/v1/artifacts/admin', call('get', ['A'.repeat(22)]), true)).json()
  ).toMatchObject({ ok: false, error: { code: 'not_found' } })

  for (const target of [own.value.id, device.value.id]) {
    for (const method of ['delete', 'mintOwnerTicket', 'snapshot', 'setSharing', 'setThumbnail', 'deleteResponse']) {
      expect(
        await (await h.request('POST', '/internal/v1/artifacts/admin', call(method, [target]), true)).json()
      ).toMatchObject({ ok: false, error: { code: 'invalid_input' } })
    }
  }
  expect(
    await (await h.request('POST', '/v1/artifacts/admin', call('snapshot', ['/tmp/forbidden']))).json()
  ).toMatchObject({ ok: false, error: { code: 'invalid_input' } })
})

test('a bot reads the responses of its own artifacts', async () => {
  const h = await harness()
  await h.artifacts.update({ enabled: true })
  await h.lifecycle.patch(h.bot.id, { publishArtifacts: true })
  const made = await (await h.request('POST', '/internal/v1/artifacts/upload', call('create', [bundle()]), true)).json()
  expect(
    await (await h.request('POST', '/internal/v1/artifacts/admin', call('listResponses', [made.value.id]), true)).json()
  ).toEqual({ ok: true, value: { responses: [], nextCursor: null } })
})

test('bot malformed arguments are rejected before dereference and replies require parents', async () => {
  const h = await harness()
  await h.artifacts.update({ enabled: true })
  await h.lifecycle.patch(h.bot.id, { publishArtifacts: true })
  for (const method of ['create', 'update']) {
    for (const input of [null, [], 'invalid']) {
      expect(
        await (await h.request('POST', '/internal/v1/artifacts/upload', call(method, [input]), true)).json()
      ).toMatchObject({ ok: false, error: { code: 'invalid_input' } })
    }
  }
  const made = await (await h.request('POST', '/internal/v1/artifacts/upload', call('create', [bundle()]), true)).json()
  expect(
    await (
      await h.request(
        'POST',
        '/internal/v1/artifacts/admin',
        call('addComment', [made.value.id, { body: 'Unsolicited root' }]),
        true
      )
    ).json()
  ).toMatchObject({ ok: false, error: { code: 'invalid_input' } })
  expect(
    await (
      await h.request(
        'POST',
        '/internal/v1/artifacts/admin',
        call('setCommentResolved', [made.value.id, 'comment', false]),
        true
      )
    ).json()
  ).toMatchObject({ ok: false, error: { code: 'invalid_input' } })
})

test('uploads accept larger bodies while admin stays at 1 MiB, and preserve artifact errors', async () => {
  const h = await harness()
  await h.artifacts.update({ enabled: true })
  const args = [bundle({ files: [{ path: 'index.html', bytes: new Uint8Array(1024 * 1024 + 1).fill(65) }] })]
  const upload = await h.request('POST', '/v1/artifacts/upload', call('create', args))
  expect(upload.status).toBe(200)
  const made = await upload.json()
  expect(made.ok).toBe(true)
  expect((await h.request('POST', '/v1/artifacts/admin', call('create', args))).status).toBe(400)
  const conflict = await (
    await h.request(
      'POST',
      '/v1/artifacts/upload',
      call('update', [{ id: made.value.id, baseVersion: 2, change: { kind: 'replace', files: bundle().files } }])
    )
  ).json()
  expect(conflict).toMatchObject({ ok: false, error: { code: 'version_conflict', details: { currentVersion: 1 } } })
  expect(h.events).toContainEqual(expect.objectContaining({ type: 'artifact.changed', artifactId: made.value.id }))
})

test('profile enablement tracks both settings, new bots inherit the host default, archived bots fail', async () => {
  const h = await harness(Date.now, { environments: true })
  expect(h.store.getBot(h.bot.id)?.publishArtifacts).toBe(false)
  await h.lifecycle.patch(h.bot.id, { publishArtifacts: true })
  await h.artifacts.update({ enabled: true })
  expect(h.instance.installs.at(-1)?.profile.gateway.artifactsEnabled).toBe(true)
  await h.artifacts.update({ enabled: false })
  expect(h.instance.installs.at(-1)?.profile.gateway.artifactsEnabled).toBe(false)
  await h.artifacts.update({ enabled: true })
  const made = h.lifecycle.create({
    name: 'Second',
    instructions: '',
    ceiling: 'ask',
    talksTo: [],
    idempotencyKey: 'artifacts-second',
  })
  expect(made.publishArtifacts).toBe(true)
  h.store.archiveBot(h.bot.id)
  expect((await h.request('POST', '/internal/v1/artifacts/admin', call('list', []), true)).status).toBe(404)
})

test('bot replies are agent attributed and flags are checked again after disabling', async () => {
  const h = await harness()
  await h.artifacts.update({ enabled: true })
  await h.lifecycle.patch(h.bot.id, { publishArtifacts: true })
  const made = await (await h.request('POST', '/internal/v1/artifacts/upload', call('create', [bundle()]), true)).json()
  const root = await h.artifacts
    .admin()!
    .addComment(made.value.id, { author: 'owner', body: 'Owner question', version: 1 })
  const reply = await (
    await h.request(
      'POST',
      '/internal/v1/artifacts/admin',
      call('addComment', [made.value.id, { parentId: root.id, author: 'owner', body: 'Answer' }]),
      true
    )
  ).json()
  expect(reply.ok).toBe(true)
  expect(reply.value.author.kind).toBe('agent')
  await h.lifecycle.patch(h.bot.id, { publishArtifacts: false })
  expect(
    await (await h.request('POST', '/internal/v1/artifacts/admin', call('get', [made.value.id]), true)).json()
  ).toMatchObject({ ok: false, error: { details: { reason: 'bot_off' } } })
})

test('host failures are not reported as disabled and invalid envelopes remain fleet errors', async () => {
  const h = await harness()
  await h.artifacts.update({ enabled: true })
  h.artifacts.admin()!.status = async () => {
    throw new Error('Synthetic host failure')
  }
  expect(await (await h.request('POST', '/v1/artifacts/admin', call('list', []))).json()).toMatchObject({
    ok: false,
    error: { details: { reason: 'internal' } },
  })
  expect(await (await h.request('GET', '/v1/artifacts/host')).json()).toMatchObject({ status: { state: 'error' } })
  expect((await h.request('POST', '/v1/artifacts/admin', { method: 'list', args: null })).status).toBe(400)
})

test('both upload endpoints reject declared bodies above 72 MiB before consuming them', async () => {
  const { request } = await import('node:http')
  const h = await harness()
  for (const internal of [false, true]) {
    const result = await new Promise<number>((resolve) => {
      const req = request(
        (internal ? h.internalOrigin + '/internal' : h.origin) + '/v1/artifacts/upload',
        {
          method: 'POST',
          headers: { ...(internal ? h.botHeaders() : h.publicHeaders), 'Content-Length': String(72 * 1024 * 1024 + 1) },
        },
        (res) => {
          res.resume()
          resolve(res.statusCode!)
          req.destroy()
        }
      )
      req.flushHeaders()
    })
    expect(result).toBe(400)
  }
})

for (const callerKind of ['device', 'bot'] as const) {
  test.each([
    { ownerName: 'Updated owner' },
    { quotaGb: 3 },
    { publicAddress: 'https://artifacts.example.test' },
    { enabled: false },
    null,
  ])(`${callerKind} admitted uploads drain before lifecycle change %j`, async (patch) => {
    const h = await harness()
    await h.artifacts.update({ enabled: true })
    await h.lifecycle.patch(h.bot.id, { publishArtifacts: true })
    const ctx = { artifacts: h.artifacts, store: h.store } as GatewayContext
    const caller = callerKind === 'bot' ? { botId: h.bot.id } : { deviceId: 'synthetic-device' }
    const admin = h.artifacts.admin()!
    let entered!: () => void
    let release!: () => void
    const started = new Promise<void>((resolve) => {
      entered = resolve
    })
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const create = admin.create.bind(admin)
    vi.spyOn(admin, 'create').mockImplementation(async (input) => {
      entered()
      await gate
      return create(input)
    })
    const upload = artifactRoute(
      ctx,
      callerKind === 'bot' ? 'artifactBotUpload' : 'artifactUpload',
      call('create', [bundle()]),
      caller
    )
    await started
    let changed = false
    const change = (patch ? h.artifacts.update(patch) : h.artifacts.close()).then(() => {
      changed = true
    })
    const queued = artifactRoute(ctx, 'artifactAdmin', call('list', []), caller)
    try {
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(changed).toBe(false)
      expect(h.artifacts.admin()).toBe(admin)
      expect((await admin.status()).artifactCount).toBe(0)
    } finally {
      release()
      await Promise.all([upload, change, queued])
    }
    expect(await upload).toMatchObject({
      ok: true,
      value: { currentVersion: 1 },
    })
    if (!patch || patch.enabled === false) {
      expect(await queued).toMatchObject({
        ok: false,
        error: {
          code: 'host_unavailable',
          details: { reason: patch ? 'server_off' : 'internal' },
        },
      })
      await h.artifacts.update({ enabled: true })
      if (!patch) await h.artifacts.start()
    } else {
      expect(await queued).toMatchObject({
        ok: true,
        value: [expect.objectContaining({ title: 'Synthetic artifact' })],
      })
    }
    expect(await h.artifacts.admin()!.list()).toHaveLength(1)
  })
}

test('bot ownership guard and update remain admitted together during restart', async () => {
  const h = await harness()
  await h.artifacts.update({ enabled: true })
  await h.lifecycle.patch(h.bot.id, { publishArtifacts: true })
  const ctx = { artifacts: h.artifacts, store: h.store } as GatewayContext
  const caller = { botId: h.bot.id }
  await artifactRoute(ctx, 'artifactBotUpload', call('create', [bundle()]), caller)
  const admin = h.artifacts.admin()!
  const [made] = await admin.list()
  let entered!: () => void
  let release!: () => void
  const started = new Promise<void>((resolve) => {
    entered = resolve
  })
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const get = admin.get.bind(admin)
  vi.spyOn(admin, 'get').mockImplementationOnce(async (id) => {
    entered()
    await gate
    return get(id)
  })
  const upload = artifactRoute(
    ctx,
    'artifactBotUpload',
    call('update', [
      {
        id: made.id,
        baseVersion: 1,
        change: { kind: 'replace', files: bundle().files },
      },
    ]),
    caller
  )
  await started
  const change = h.artifacts.update({ ownerName: 'Updated owner' })
  try {
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(h.artifacts.admin()).toBe(admin)
  } finally {
    release()
    await Promise.all([upload, change])
  }
  expect(await upload).toMatchObject({
    ok: true,
    value: { currentVersion: 2 },
  })
  expect(await h.artifacts.admin()!.get(made.id)).toMatchObject({
    currentVersion: 2,
  })
})

/** A manifest as another host exports it; its comments make it larger than the admin route's 1 MiB limit. */
function manifest(id: string, page: Uint8Array) {
  const sha256 = createHash('sha256').update(page).digest('hex')
  const at = 1_800_000_000_000
  return {
    id,
    title: 'Moved artifact',
    description: '',
    workspaceId: 'ws-1',
    conversationId: 'conv-1',
    conversationTitle: 'Chat',
    commentsEnabled: true,
    createdAt: at,
    updatedAt: at,
    versions: [
      {
        number: 1,
        entry: 'index.html',
        summary: '',
        createdBy: 'agent',
        createdAt: at,
        files: [{ path: 'index.html', sha256, bytes: page.byteLength, contentType: 'text/html' }],
      },
    ],
    thumbnails: [],
    comments: Array.from({ length: 300 }, (_, index) => ({
      id: `comment${String(index).padStart(15, '0')}`,
      version: 1,
      parentId: null,
      authorKind: 'owner',
      authorName: '',
      body: 'x'.repeat(4000),
      anchor: null,
      status: 'open',
      createdAt: at + index,
    })),
  }
}

test('a device moves an artifact in through the upload route, always under its own name', async () => {
  const h = await harness()
  await h.artifacts.update({ enabled: true })
  const id = 'MovedArtifact_00000001'
  const page = new TextEncoder().encode('<h1>Moved</h1>')
  const input = { ...manifest(id, page), owner: { kind: 'local', id: 'spoof' } }
  expect(JSON.stringify(input).length).toBeGreaterThan(1024 * 1024)

  const blobs = await (await h.request('POST', '/v1/artifacts/upload', call('putBlobs', [[page]]))).json()
  expect(blobs).toMatchObject({ ok: true, value: { sha256: [input.versions[0]!.files[0]!.sha256] } })
  // The manifest exceeds the admin route's limit, and goes through the upload route.
  expect((await h.request('POST', '/v1/artifacts/admin', call('importArtifact', [input]))).status).toBe(400)
  const imported = await (await h.request('POST', '/v1/artifacts/upload', call('importArtifact', [input]))).json()
  expect(imported.ok).toBe(true)
  const device = h.store.listDevices()[0]!
  expect(imported.value).toMatchObject({ id, ownerKind: 'device', ownerId: device.id, visibility: 'private' })

  const exported = await (await h.request('POST', '/v1/artifacts/admin', call('exportArtifact', [id]))).json()
  expect(exported.ok).toBe(true)
  expect(exported.value).toMatchObject({ id, title: 'Moved artifact', versions: [{ number: 1 }] })
  expect(exported.value.comments).toHaveLength(300)
  const features = (await (await h.request('GET', '/v1/meta')).json()).features
  expect(features).toContain('artifacts-transfer')
})

test('bots can neither export, store blobs, nor import', async () => {
  const h = await harness()
  await h.artifacts.update({ enabled: true })
  await h.lifecycle.patch(h.bot.id, { publishArtifacts: true })
  const page = new TextEncoder().encode('<h1>Bot</h1>')
  const made = await (await h.request('POST', '/internal/v1/artifacts/upload', call('create', [bundle()]), true)).json()
  expect(made.ok).toBe(true)
  const attempts: [string, string, unknown[]][] = [
    ['admin', 'exportArtifact', [made.value.id]],
    ['upload', 'putBlobs', [[page]]],
    ['upload', 'importArtifact', [{ ...manifest('BotImport_000000000001', page), comments: [] }]],
  ]
  for (const [route, method, args] of attempts)
    expect(
      await (await h.request('POST', `/internal/v1/artifacts/${route}`, call(method, args), true)).json(),
      method
    ).toMatchObject({ ok: false, error: { code: 'invalid_input' } })
  expect(await h.artifacts.admin()!.get('BotImport_000000000001')).toBeNull()
})

test('a bot creates whiteboards under its own name and reads or edits whiteboards across owners', async () => {
  const h = await harness()
  await h.artifacts.update({ enabled: true })
  await h.lifecycle.patch(h.bot.id, { publishArtifacts: true })
  const admin = h.artifacts.admin()!
  const created = vi.spyOn(admin, 'createBoard').mockImplementation(async () => ({}) as never)
  const board = {
    title: 'Board',
    owner: { kind: 'device', id: 'spoof' },
    origin: { workspaceId: 'spoof', conversationId: 'conversation', conversationTitle: 'Test' },
    ops: [{ op: 'card', id: 'a', text: 'A' }],
  }
  const reply = await (
    await h.request('POST', '/internal/v1/artifacts/admin', call('createBoard', [board]), true)
  ).json()
  expect(reply.ok).toBe(true)
  expect(created).toHaveBeenCalledWith({
    ...board,
    owner: { kind: 'bot', id: h.bot.id },
    origin: { ...board.origin, workspaceId: null },
  })

  const device = await (await h.request('POST', '/v1/artifacts/upload', call('create', [bundle()]))).json()
  const readSpy = vi.spyOn(admin, 'readBoard').mockImplementation(async () => ({ revision: 1 }) as never)
  const applySpy = vi
    .spyOn(admin, 'applyBoard')
    .mockImplementation(async () => ({ revision: 2, applied: [0], conflicts: [] }) as never)
  const read = await (
    await h.request('POST', '/internal/v1/artifacts/admin', call('readBoard', [device.value.id]), true)
  ).json()
  expect(read).toEqual({ ok: true, value: { revision: 1 } })
  expect(readSpy).toHaveBeenCalledWith(device.value.id)

  const editInput = { id: device.value.id, baseRevision: 1, ops: [{ op: 'delete' as const, id: 'a' }] }
  const applied = await (
    await h.request('POST', '/internal/v1/artifacts/admin', call('applyBoard', [editInput]), true)
  ).json()
  expect(applied).toEqual({ ok: true, value: { revision: 2, applied: [0], conflicts: [] } })
  expect(applySpy).toHaveBeenCalledWith(editInput)

  const missing = await (
    await h.request('POST', '/internal/v1/artifacts/admin', call('readBoard', ['A'.repeat(22)]), true)
  ).json()
  expect(missing).toMatchObject({ ok: false, error: { code: 'not_found' } })
})

test('meta advertises artifacts-organization in moreFeatures, and devices, enabled bots, and workspaces organize folders and tags', async () => {
  const { fleetGatewayEventSchema, FLEET_META_FEATURES_LEGACY_MAX } = await import('@maestrly/bot-fleet-protocol')
  const h = await harness()
  await h.artifacts.update({ enabled: true })

  const meta = await (await h.request('GET', '/v1/meta')).json()
  expect(meta.features.length).toBeLessThanOrEqual(FLEET_META_FEATURES_LEGACY_MAX)
  expect(meta.features).not.toContain('artifacts-organization')
  expect(meta.moreFeatures).toContain('artifacts-organization')

  // Disabled bot is rejected with bot_off.
  expect(
    await (await h.request('POST', '/internal/v1/artifacts/admin', call('listFolders', []), true)).json()
  ).toMatchObject({ ok: false, error: { code: 'host_unavailable', details: { reason: 'bot_off' } } })

  await h.lifecycle.patch(h.bot.id, { publishArtifacts: true })

  // Bot creates nested folders, tags, and an artifact already filed & tagged.
  const f1 = await (
    await h.request('POST', '/internal/v1/artifacts/admin', call('createFolder', [{ name: 'Clients' }]), true)
  ).json()
  expect(f1).toMatchObject({ ok: true, value: { name: 'Clients', path: 'Clients' } })

  const f2 = await (
    await h.request(
      'POST',
      '/internal/v1/artifacts/admin',
      call('createFolder', [{ name: 'Acme', parentId: f1.value.id }]),
      true
    )
  ).json()
  expect(f2).toMatchObject({ ok: true, value: { path: 'Clients/Acme' } })

  const tag = await (
    await h.request('POST', '/internal/v1/artifacts/admin', call('createTag', [{ name: 'dashboard', color: 'blue' }]), true)
  ).json()
  expect(tag).toMatchObject({ ok: true, value: { name: 'dashboard', color: 'blue' } })

  const art = await (
    await h.request(
      'POST',
      '/internal/v1/artifacts/upload',
      call('create', [bundle({ folderId: f2.value.id, tags: ['dashboard', 'q4'] })]),
      true
    )
  ).json()
  expect(art).toMatchObject({ ok: true, value: { folderId: f2.value.id } })
  expect(art.value.tagIds).toHaveLength(2)

  // Filtered list forwards folderId, includeSubfolders, tagIds.
  const listed = await (
    await h.request(
      'POST',
      '/internal/v1/artifacts/admin',
      call('list', [{ folderId: f1.value.id, includeSubfolders: true, tagIds: [tag.value.id] }]),
      true
    )
  ).json()
  expect(listed.ok).toBe(true)
  expect(listed.value.map((a: { id: string }) => a.id)).toEqual([art.value.id])

  // Workspaces environment caller can rename/move/delete folders and manage tags.
  const ctx = { artifacts: h.artifacts, store: h.store } as GatewayContext
  const envCaller = { environmentId: 'env-ws-1' }
  const renamed = (await artifactRoute(
    ctx,
    'artifactBotAdmin',
    call('renameFolder', [f2.value.id, 'Acme Corp']),
    envCaller
  )) as { ok: boolean; value: { path: string } }
  expect(renamed).toMatchObject({ ok: true, value: { path: 'Clients/Acme Corp' } })

  const retagged = (await artifactRoute(
    ctx,
    'artifactBotAdmin',
    call('setArtifactTags', [[art.value.id], { add: ['approved'], by: 'name' }]),
    envCaller
  )) as { ok: boolean; value: { updated: string[] } }
  expect(retagged).toMatchObject({ ok: true, value: { updated: [art.value.id] } })

  const updatedTag = (await artifactRoute(
    ctx,
    'artifactBotAdmin',
    call('updateTag', [tag.value.id, { color: 'emerald' }]),
    envCaller
  )) as { ok: boolean; value: { color: string } }
  expect(updatedTag).toMatchObject({ ok: true, value: { color: 'emerald' } })

  // Deleting folder keeps artifact safely at root.
  const delFolder = (await artifactRoute(
    ctx,
    'artifactBotAdmin',
    call('deleteFolder', [f1.value.id]),
    envCaller
  )) as { ok: boolean; value: { deleted: boolean; movedArtifacts: number; deletedFolders: number } }
  expect(delFolder).toEqual({ ok: true, value: { deleted: true, movedArtifacts: 1, deletedFolders: 2 } })
  expect((await h.artifacts.admin()!.get(art.value.id))?.folderId).toBeNull()

  // Paired device also has full access to organization methods.
  const devTag = await (
    await h.request('POST', '/v1/artifacts/admin', call('deleteTag', [tag.value.id]))
  ).json()
  expect(devTag).toEqual({ ok: true, value: true })

  // Every emitted SSE event conforms to the closed fleetGatewayEventSchema.
  const changedEvents = h.events.filter((e) => e.type === 'artifact.changed')
  expect(changedEvents.length).toBeGreaterThanOrEqual(6)
  for (const event of changedEvents) expect(fleetGatewayEventSchema.safeParse(event).success).toBe(true)

  // Agents still cannot delete artifacts or modify sharing.
  expect(
    await (await h.request('POST', '/internal/v1/artifacts/admin', call('delete', [art.value.id]), true)).json()
  ).toMatchObject({ ok: false, error: { code: 'invalid_input' } })
  expect(
    await (
      await h.request(
        'POST',
        '/internal/v1/artifacts/admin',
        call('setSharing', [art.value.id, { visibility: 'link' }]),
        true
      )
    ).json()
  ).toMatchObject({ ok: false, error: { code: 'invalid_input' } })
})
