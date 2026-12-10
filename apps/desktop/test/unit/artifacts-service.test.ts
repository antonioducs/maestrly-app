import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { type ArtifactHost, ArtifactHostError, openArtifactHost } from '@maestrly/artifact-host'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { InviteVault } from '../../src/main/artifacts/invite-vault'
import { ArtifactsService, BOARD_THUMBNAIL_DELAY_MS } from '../../src/main/artifacts/service'
import { type ArtifactSource, createDesktopSources, serverUnavailable } from '../../src/main/artifacts/sources'
import { deleteConversation, getConversation, insertConversation } from '../../src/main/store'
import type { Conversation, StandaloneConversation } from '../../src/shared/conversation'
import type { FleetServerId } from '../../src/shared/fleet-servers'
import { closeDb, freshDb } from '../helpers/db'
import { makeConversation, makeWorkspace } from '../helpers/factories'

const encode = (text: string) => new TextEncoder().encode(text)
const page = [{ path: 'index.html', bytes: encode('<h1>Hello</h1>') }]

let root: string
let host: ArtifactHost
/** The bot server's address for other people, and whether it is ready. */
let publicAddress: string | null
let serverReady: boolean
function makeDeps() {
  return {
    serverAdmin: vi.fn(async () => {
      if (!serverReady) throw serverUnavailable('server_unreachable')
      return host.admin
    }),
    openExternal: vi.fn(async (_url: string) => {}),
    openInDrawer: vi.fn((_convId: string, _url: string, _activate: boolean) => {}),
    resolveDirectory: vi.fn(async (_conversation: Conversation, relative: string) => path.join(root, relative)),
    requestThumbnail: vi.fn((_id: string, _version: number, _options?: { again?: boolean }) => {}),
    captureSnapshot: vi.fn(async (_url: string) => new Uint8Array([0xff, 0xd8])),
  }
}
let deps: ReturnType<typeof makeDeps>
let service: ArtifactsService
let vault: InviteVault

/** Joins an artifact the way the viewer does after "Continue as …", and returns what the host answered. */
async function join(link: string): Promise<number> {
  const url = new URL(link)
  const origin = `http://127.0.0.1:${host.port}`
  const response = await fetch(`${origin}${url.pathname}/api/session/invite`, {
    method: 'POST',
    headers: { origin, 'content-type': 'application/json', 'x-maestrly-artifact': '1' },
    body: JSON.stringify({ token: new URLSearchParams(url.hash.slice(1)).get('i') }),
  })
  return response.status
}

/** Enters a shared link as a guest named `name` and sends a response, the way the viewer does for a page. */
async function respondAsGuest(id: string, name: string, data: Record<string, unknown>, expected = 200): Promise<void> {
  const origin = `http://127.0.0.1:${host.port}`
  const api = `${origin}/a/${id}/api`
  const headers: Record<string, string> = { origin, 'content-type': 'application/json', 'x-maestrly-artifact': '1' }
  const entered = await fetch(`${api}/session/code`, { method: 'POST', headers, body: '{}' })
  expect(entered.status).toBe(204)
  headers.cookie = entered.headers
    .getSetCookie()
    .map((cookie) => cookie.split(';')[0])
    .join('; ')
  const named = await fetch(`${api}/session/name`, { method: 'PUT', headers, body: JSON.stringify({ name }) })
  expect(named.status).toBe(204)
  const sent = await fetch(`${api}/responses/mine`, {
    method: 'PUT',
    headers,
    body: JSON.stringify({ version: 1, data }),
  })
  expect(sent.status).toBe(expected)
}

function standalone(name = 'Standalone chat'): StandaloneConversation {
  const conversation: StandaloneConversation = {
    id: crypto.randomUUID(),
    scope: 'standalone',
    cwd: path.join(root, 'chat'),
    isMulti: 0,
    workspaceId: null,
    branch: null,
    mode: null,
    experience: 'standard',
    name,
    status: 'idle',
    archived: 0,
    pinnedAt: null,
    createdAt: 1,
    lastActivityAt: 1,
  }
  insertConversation(conversation)
  return conversation
}

async function errorOf(promise: Promise<unknown>): Promise<ArtifactHostError> {
  try {
    await promise
  } catch (error) {
    if (error instanceof ArtifactHostError) return error
    throw error
  }
  throw new Error('expected an error')
}

beforeEach(async () => {
  freshDb()
  root = mkdtempSync(path.join(os.tmpdir(), 'artifacts-service-'))
  // Whiteboards need a viewer to serve; an empty page stands in for the canvas.
  const viewer = path.join(root, 'viewer')
  mkdirSync(viewer)
  writeFileSync(path.join(viewer, 'index.html'), '<!doctype html><title>Board</title>')
  host = await openArtifactHost({
    dataDir: path.join(root, 'artifacts'),
    port: 0,
    quotaBytes: 1024 * 1024,
    whiteboardViewerDir: viewer,
  })
  publicAddress = null
  serverReady = true
  deps = makeDeps()
  // The bot server, played by a host in this process; the computer reaches its viewer on port 4010.
  const server: ArtifactSource = {
    key: 'server',
    owner: { kind: 'device', id: 'device-1' },
    ready: () => serverReady,
    admin: deps.serverAdmin,
    viewerBase: () => 'http://127.0.0.1:4010',
    publicBase: () => publicAddress,
    linkExpiryDays: () => 30,
  }
  const stored = new Map<string, string>()
  vault = new InviteVault({
    get: (key) => stored.get(key) ?? null,
    set: (key, value) => {
      stored.set(key, value)
      return true
    },
    remove: (key) => stored.delete(key),
  })
  service = new ArtifactsService({
    sources: createDesktopSources({
      servers: () => [
        {
          serverId: SERVER_ID,
          source: serverReady ? server : null,
          unavailable: () => serverUnavailable('server_unreachable'),
        },
      ],
      publishing: () => SERVER_ID,
    }),
    vault,
    getConversation,
    workspaceName: (id) => (id === 'gone' ? undefined : `Project ${id.slice(0, 4)}`),
    requestThumbnail: deps.requestThumbnail,
    captureSnapshot: deps.captureSnapshot,
    resolveDirectory: deps.resolveDirectory,
    openExternal: deps.openExternal,
    openInDrawer: deps.openInDrawer,
  })
})

const SERVER_ID = 'aaaaaaaa-0000-4000-8000-000000000001' as FleetServerId

afterEach(async () => {
  await host.close()
  closeDb()
  rmSync(root, { recursive: true, force: true })
})

describe('ArtifactsService', () => {
  it('records the origin of what an agent publishes', async () => {
    const workspace = makeWorkspace()
    const conversation = makeConversation(workspace.id, { name: 'Landing page chat' })
    const { detail, skipped } = await service.create(conversation.id, { title: 'Landing', files: page })
    expect(skipped).toEqual([])
    expect(detail).toMatchObject({
      ownerKind: 'device',
      ownerId: 'device-1',
      workspaceId: workspace.id,
      conversationId: conversation.id,
      conversationTitle: 'Landing page chat',
    })
    const chat = standalone()
    const own = await service.create(chat.id, { title: 'Mine', files: page })
    expect(own.detail).toMatchObject({ workspaceId: null, conversationId: chat.id })
  })

  it('lets agents read, update and list artifacts across projects, standalone chats and owners', async () => {
    const first = makeConversation(makeWorkspace().id, { name: 'Origin chat' })
    const other = makeConversation(makeWorkspace().id, { name: 'Implementer chat' })
    const sibling = makeConversation(first.workspaceId)
    const { detail } = await service.create(first.id, { title: 'Scoped', files: page })
    expect((await service.getForConversation(sibling.id, detail.id)).id).toBe(detail.id)
    expect((await service.getForConversation(other.id, detail.id)).id).toBe(detail.id)

    const chat = standalone()
    const otherChat = standalone()
    const own = await service.create(chat.id, { title: 'Own', files: page })
    const bot = await host.admin.create({
      title: 'Bot report',
      owner: { kind: 'bot', id: 'scout' },
      origin: { workspaceId: null, conversationId: 'bot-conv', conversationTitle: 'Scout' },
      files: page,
    })
    expect((await service.getForConversation(otherChat.id, own.detail.id)).id).toBe(own.detail.id)
    expect((await service.getForConversation(chat.id, detail.id)).id).toBe(detail.id)
    expect((await service.getForConversation(other.id, bot.id)).id).toBe(bot.id)

    const updated = await service.update(other.id, {
      id: detail.id,
      baseVersion: 1,
      change: { kind: 'edits', edits: [{ path: 'index.html', oldText: 'Hello', newText: 'Updated across projects' }] },
    })
    expect(updated.detail).toMatchObject({ currentVersion: 2, conversationTitle: 'Origin chat' })

    const allIds = (await service.listForConversation(other.id)).map((item) => item.id)
    expect(new Set(allIds)).toEqual(new Set([detail.id, own.detail.id, bot.id]))
    expect(allIds[0]).toBe(detail.id)
    expect((await service.listForConversation(chat.id, 'project')).map((item) => item.id)).toEqual([own.detail.id])
    expect((await service.listForConversation(sibling.id, 'project')).map((item) => item.id)).toEqual([detail.id])
    expect(await service.listForConversation(sibling.id, 'conversation')).toEqual([])
  })

  it('lists artifacts whose conversation was deleted', async () => {
    const conversation = makeConversation(makeWorkspace().id, { name: 'Gone soon' })
    const { detail } = await service.create(conversation.id, { title: 'Survivor', files: page })
    deleteConversation(conversation.id)
    const [item] = await service.listAll()
    expect(item).toMatchObject({
      id: detail.id,
      visibility: 'private',
      versionCount: 1,
      conversation: { id: conversation.id, title: 'Gone soon', exists: false },
    })
  })

  it('opens the owner view with a single-use ticket', async () => {
    const conversation = makeConversation(makeWorkspace().id)
    const { detail } = await service.create(conversation.id, { title: 'Open me', files: page })
    await service.update(conversation.id, {
      id: detail.id,
      baseVersion: 1,
      change: { kind: 'edits', edits: [{ path: 'index.html', oldText: 'Hello', newText: 'Hi' }] },
    })
    await service.openInConversation(conversation.id, detail.id, 2, { activate: true })
    expect(deps.openInDrawer).toHaveBeenCalledWith(
      conversation.id,
      expect.stringMatching(new RegExp(`^http://127\\.0\\.0\\.1:4010/a/${detail.id}#o=[A-Za-z0-9_-]{43}&v=2$`)),
      true
    )
    await service.openExternal(detail.id)
    expect(deps.openExternal).toHaveBeenCalledWith(
      expect.stringMatching(new RegExp(`^http://127\\.0\\.0\\.1:4010/a/${detail.id}#o=[A-Za-z0-9_-]{43}$`))
    )
    const outsider = makeConversation(makeWorkspace().id)
    await service.openInConversation(outsider.id, detail.id)
    expect(deps.openInDrawer).toHaveBeenLastCalledWith(
      outsider.id,
      expect.stringMatching(new RegExp(`^http://127\\.0\\.0\\.1:4010/a/${detail.id}#o=[A-Za-z0-9_-]{43}$`)),
      true
    )
    expect((await errorOf(service.openInConversation(outsider.id, 'A'.repeat(22)))).code).toBe('not_found')
    expect(service.opensOnViewer).toBe(false)
  })

  it('on a workspaces host, asks the computer showing the conversation to open any server artifact', async () => {
    const openOnViewer = vi.fn()
    const owner: ArtifactSource = {
      key: 'server',
      owner: { kind: 'device', id: 'workspaces' },
      ready: () => true,
      admin: async () => host.admin,
      // The host's browser cannot reach the viewer.
      viewerBase: () => null,
      publicBase: () => null,
      linkExpiryDays: () => null,
    }
    const onHost = new ArtifactsService({
      sources: { publishTarget: () => owner, forConversation: () => [owner], managed: () => [owner] },
      vault,
      getConversation,
      workspaceName: () => undefined,
      resolveDirectory: deps.resolveDirectory,
      openExternal: deps.openExternal,
      openInDrawer: deps.openInDrawer,
      openOnViewer,
    })
    const conversation = makeConversation(makeWorkspace().id)
    const { detail } = await onHost.create(conversation.id, { title: 'Remote page', files: page })
    expect(onHost.opensOnViewer).toBe(true)
    expect(await onHost.openInConversation(conversation.id, detail.id)).toMatchObject({
      id: detail.id,
    })
    expect(openOnViewer).toHaveBeenCalledWith(conversation.id, {
      conversationId: conversation.id,
      artifactId: detail.id,
      version: 1,
    })
    await onHost.openInConversation(conversation.id, detail.id, 1)
    expect(openOnViewer).toHaveBeenLastCalledWith(conversation.id, expect.objectContaining({ version: 1 }))
    expect(deps.openInDrawer).not.toHaveBeenCalled()
    const outsider = makeConversation(makeWorkspace().id)
    await onHost.openInConversation(outsider.id, detail.id)
    expect(openOnViewer).toHaveBeenLastCalledWith(outsider.id, {
      conversationId: outsider.id,
      artifactId: detail.id,
      version: 1,
    })
    expect((await errorOf(onHost.openInConversation(outsider.id, 'A'.repeat(22)))).code).toBe('not_found')
    expect(openOnViewer).toHaveBeenCalledTimes(3)
  })

  it('publishes a folder as a full replacement', async () => {
    const conversation = makeConversation(makeWorkspace().id)
    const { detail } = await service.create(conversation.id, { title: 'Build', files: page })
    mkdirSync(path.join(root, 'dist', 'assets'), { recursive: true })
    writeFileSync(path.join(root, 'dist', 'index.html'), '<p>built</p>')
    writeFileSync(path.join(root, 'dist', 'assets', 'app.js'), 'console.log(1)')
    writeFileSync(path.join(root, 'dist', 'app.js.map'), '{}')
    const result = await service.update(conversation.id, {
      id: detail.id,
      baseVersion: 1,
      change: { kind: 'directory', directory: 'dist' },
    })
    expect(deps.resolveDirectory).toHaveBeenCalledWith(expect.objectContaining({ id: conversation.id }), 'dist')
    expect(result.skipped).toEqual(['app.js.map'])
    expect(result.detail.currentVersion).toBe(2)
    expect((await service.listFilesForConversation(conversation.id, detail.id)).map((file) => file.path)).toEqual([
      'assets/app.js',
      'index.html',
    ])
  })

  it('reads text files within limits', async () => {
    const conversation = makeConversation(makeWorkspace().id)
    const big = 'x'.repeat(300 * 1024)
    const { detail } = await service.create(conversation.id, {
      title: 'Big',
      files: [...page, { path: 'data.txt', bytes: encode(big) }, { path: 'logo.png', bytes: new Uint8Array(4) }],
    })
    const small = await service.readTextForConversation(conversation.id, detail.id, 1, 'index.html')
    expect(small).toEqual({ text: '<h1>Hello</h1>', truncated: false })
    const long = await service.readTextForConversation(conversation.id, detail.id, 1, 'data.txt')
    expect(long.truncated).toBe(true)
    expect(long.text).toHaveLength(200 * 1024)
    expect((await errorOf(service.readTextForConversation(conversation.id, detail.id, 1, 'logo.png'))).code).toBe(
      'edit_binary'
    )
    expect((await errorOf(service.readTextForConversation(conversation.id, detail.id, 1, 'missing.txt'))).code).toBe(
      'not_found'
    )
  })

  it('invites a person with a link it can show again', async () => {
    const conversation = makeConversation(makeWorkspace().id)
    const { detail } = await service.create(conversation.id, { title: 'Shared', files: page })
    const id = detail.id
    await service.setSharing(id, { visibility: 'people' })
    const invite = await service.createInvite(id, 'Maria')
    expect(invite.link).toMatch(new RegExp(`^http://127\\.0\\.0\\.1:4010/a/${id}#i=[A-Za-z0-9_-]{43}$`))
    expect(await service.inviteLink(id, invite.principalId)).toBe(invite.link)

    const view = await service.sharing(id)
    expect(view).toMatchObject({
      visibility: 'people',
      hasAccessCode: false,
      commentsEnabled: true,
      requests: [],
      publicBase: null,
      localBase: 'http://127.0.0.1:4010',
    })
    expect(view.people).toEqual([
      expect.objectContaining({
        id: invite.principalId,
        kind: 'invited',
        name: 'Maria',
        linkAvailable: true,
        devices: [],
      }),
    ])
    expect(JSON.stringify(view)).not.toContain(invite.link.split('#i=')[1])

    // Without the stored token the link cannot be shown again, only reset.
    vault.remove(invite.principalId)
    expect(await service.inviteLink(id, invite.principalId)).toBeNull()
    expect((await service.sharing(id)).people[0]?.linkAvailable).toBe(false)
    const fresh = await service.resetInvite(id, invite.principalId)
    expect(fresh).not.toBe(invite.link)
    expect(await service.inviteLink(id, invite.principalId)).toBe(fresh)
    expect(await join(invite.link)).toBe(404)
    expect(await join(fresh)).toBe(204)
  })

  it('builds links on the public address when there is one', async () => {
    const conversation = makeConversation(makeWorkspace().id)
    const { detail } = await service.create(conversation.id, { title: 'Public', files: page })
    publicAddress = 'https://mac.tail1234.ts.net'
    const invite = await service.createInvite(detail.id, 'Maria')
    expect(invite.link.startsWith(`https://mac.tail1234.ts.net/a/${detail.id}#i=`)).toBe(true)
    expect(await service.sharing(detail.id)).toMatchObject({
      publicBase: 'https://mac.tail1234.ts.net',
      localBase: 'http://127.0.0.1:4010',
    })
  })

  it('never hands out a link through another artifact', async () => {
    const conversation = makeConversation(makeWorkspace().id)
    const first = await service.create(conversation.id, { title: 'First', files: page })
    const second = await service.create(conversation.id, { title: 'Second', files: page })
    const invite = await service.createInvite(first.detail.id, 'Maria')
    expect(await service.inviteLink(second.detail.id, invite.principalId)).toBeNull()
    expect((await errorOf(service.resetInvite(second.detail.id, invite.principalId))).code).toBe('not_found')
    expect(await service.inviteLink(first.detail.id, invite.principalId)).toBe(invite.link)
  })

  it('shows devices and events, and forgets links with the person or the artifact', async () => {
    const conversation = makeConversation(makeWorkspace().id)
    const { detail } = await service.create(conversation.id, { title: 'Watched', files: page })
    const id = detail.id
    await service.setSharing(id, { visibility: 'people' })
    const maria = await service.createInvite(id, 'Maria')
    const ana = await service.createInvite(id, 'Ana')
    expect(await join(maria.link)).toBe(204)

    const mariaOf = async () => (await service.sharing(id)).people.find((item) => item.id === maria.principalId)
    const person = await mariaOf()
    expect(person?.devices).toEqual([expect.objectContaining({ label: expect.any(String) })])
    expect(await service.unseenCount()).toBe(1)
    expect((await service.listAll())[0]).toMatchObject({ unseenEvents: 1, pendingRequests: 0 })
    expect(await service.events(id)).toEqual([
      expect.objectContaining({ artifactId: id, kind: 'device_added', seen: false }),
    ])
    await service.markSeen(id)
    expect(await service.unseenCount()).toBe(0)
    expect((await service.events())[0]?.seen).toBe(true)

    await service.revokeDevice(id, person!.devices[0]!.id)
    expect((await mariaOf())?.devices).toEqual([])
    await service.revokePerson(id, maria.principalId)
    expect(vault.get(maria.principalId)).toBeNull()
    expect((await service.sharing(id)).people.map((item) => item.id)).toEqual([ana.principalId])
    expect(await service.inviteLink(id, maria.principalId)).toBeNull()
    expect(await join(maria.link)).toBe(404)
    await service.revokeAllSessions(id)

    expect(vault.get(ana.principalId)).not.toBeNull()
    await service.remove(id)
    expect(vault.get(ana.principalId)).toBeNull()
  })

  it('decides access requests', async () => {
    const conversation = makeConversation(makeWorkspace().id)
    const { detail } = await service.create(conversation.id, { title: 'Asked', files: page })
    const id = detail.id
    await service.setSharing(id, { visibility: 'people' })
    const origin = `http://127.0.0.1:${host.port}`
    const asked = await fetch(`${origin}/a/${id}/api/access-requests`, {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json', 'x-maestrly-artifact': '1' },
      body: JSON.stringify({ name: 'João', message: 'Please' }),
    })
    expect(asked.status).toBe(202)
    const [request] = (await service.sharing(id)).requests
    expect(request).toMatchObject({ name: 'João', message: 'Please' })
    expect((await service.listAll())[0]).toMatchObject({ pendingRequests: 1, unseenEvents: 1 })
    await service.decideRequest(id, request!.id, { approve: true, name: 'João Silva' })
    const view = await service.sharing(id)
    expect(view.requests).toEqual([])
    expect(view.people).toEqual([
      expect.objectContaining({ kind: 'approved', name: 'João Silva', linkAvailable: false }),
    ])
  })

  it('lets the owner read, delete and close responses, and agents read them across conversations', async () => {
    const conversation = makeConversation(makeWorkspace().id)
    const outsider = makeConversation(makeWorkspace().id)
    const { detail } = await service.create(conversation.id, { title: 'Form', files: page })
    const id = detail.id
    await service.setSharing(id, { visibility: 'link' })
    expect((await service.sharing(id)).responsesEnabled).toBe(true)
    expect((await service.sharing(id)).versionsVisible).toBe(false)
    expect(await service.setSharing(id, { versionsVisible: true })).toMatchObject({ versionsVisible: true })
    expect(await service.setSharing(id, { versionsVisible: false })).toMatchObject({ versionsVisible: false })
    await respondAsGuest(id, 'Paula', { answer: 'yes' })
    await respondAsGuest(id, 'Ana', { answer: 'no' })

    const responses = await service.responses(id)
    expect(responses).toEqual([
      {
        id: expect.any(String),
        version: 1,
        author: { kind: 'guest', name: 'Paula', verified: false },
        data: { answer: 'yes' },
        createdAt: expect.any(Number),
        updatedAt: expect.any(Number),
      },
      expect.objectContaining({ author: { kind: 'guest', name: 'Ana', verified: false }, data: { answer: 'no' } }),
    ])
    expect((await service.events(id)).filter((event) => event.kind === 'response_submitted')).toHaveLength(2)

    const read = await service.responsesForConversation(conversation.id, id, { limit: 1 })
    expect(read).toMatchObject({ currentVersion: 1, nextCursor: expect.any(String) })
    expect(read.responses.map((item) => item.data)).toEqual([{ answer: 'yes' }])
    const rest = await service.responsesForConversation(conversation.id, id, { cursor: read.nextCursor! })
    expect(rest).toMatchObject({ nextCursor: null })
    expect(rest.responses.map((item) => item.data)).toEqual([{ answer: 'no' }])
    expect((await service.responsesForConversation(outsider.id, id, {})).responses).toHaveLength(2)
    expect((await errorOf(service.responsesForConversation(outsider.id, 'A'.repeat(22), {}))).code).toBe('not_found')

    await service.deleteResponse(id, responses[0]!.id)
    expect((await service.responses(id)).map((item) => item.author.name)).toEqual(['Ana'])
    expect(await service.setSharing(id, { responsesEnabled: false })).toMatchObject({ responsesEnabled: false })
    await respondAsGuest(id, 'Late', { answer: 'maybe' }, 403)
  })

  it('lets agents create, read and edit whiteboards across conversations', async () => {
    const conversation = makeConversation(makeWorkspace().id)
    const outsider = makeConversation(makeWorkspace().id)
    const created = await service.createBoard(conversation.id, {
      title: 'Plan',
      ops: [{ op: 'card', id: 'api', text: 'API' }],
    })
    const id = created.detail.id
    expect(created.detail).toMatchObject({
      kind: 'whiteboard',
      ownerKind: 'device',
      ownerId: 'device-1',
      workspaceId: conversation.workspaceId,
      conversationId: conversation.id,
    })
    expect(deps.requestThumbnail).toHaveBeenCalledWith(id, 1)

    const read = await service.readBoardForConversation(outsider.id, id, { since: 0 })
    expect(read.outline.cards.map((card) => card.text)).toEqual(['API'])
    for (const attempt of [
      service.readBoardForConversation(outsider.id, 'A'.repeat(22)),
      service.applyBoardForConversation(outsider.id, {
        id: 'A'.repeat(22),
        baseRevision: read.revision,
        ops: [{ op: 'delete', id: 'api' }],
      }),
      service.boardSnapshotForConversation(outsider.id, 'A'.repeat(22)),
    ])
      expect((await errorOf(attempt)).code).toBe('not_found')

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      deps.requestThumbnail.mockClear()
      const move = (x: number) => ({ op: 'move' as const, id: 'api', to: { x, y: 0 } })
      const first = await service.applyBoardForConversation(outsider.id, {
        id,
        baseRevision: read.revision,
        ops: [move(100)],
      })
      expect(first).toMatchObject({ title: 'Plan', revision: read.revision + 1, applied: [0], conflicts: [] })
      vi.advanceTimersByTime(BOARD_THUMBNAIL_DELAY_MS - 1)
      await service.applyBoardForConversation(conversation.id, { id, baseRevision: first.revision, ops: [move(200)] })
      vi.advanceTimersByTime(BOARD_THUMBNAIL_DELAY_MS - 1)
      expect(deps.requestThumbnail).not.toHaveBeenCalled()
      vi.advanceTimersByTime(1)
      // One new preview once the agent stops, of the version that changed in place.
      expect(deps.requestThumbnail.mock.calls).toEqual([[id, 1, { again: true }]])
    } finally {
      vi.useRealTimers()
    }

    const snapshot = await service.boardSnapshotForConversation(outsider.id, id)
    expect(snapshot).toEqual({ revision: read.revision + 2, image: new Uint8Array([0xff, 0xd8]) })
    expect(deps.captureSnapshot.mock.calls[0]?.[0]).toMatch(
      new RegExp(`^http://127\\.0\\.0\\.1:4010/a/${id}#o=.+&v=1&preview=1$`)
    )
    const { detail: pageDetail } = await service.create(conversation.id, { title: 'Page', files: page })
    expect((await errorOf(service.boardSnapshotForConversation(conversation.id, pageDetail.id))).code).toBe(
      'unsupported_type'
    )
  })

  it('tells a whiteboard from a page, and lets the owner choose who draws on it', async () => {
    const conversation = makeConversation(makeWorkspace().id)
    const { detail: pageDetail } = await service.create(conversation.id, { title: 'Page', files: page })
    const { detail } = await host.admin.createBoard({
      title: 'Board',
      owner: { kind: 'device', id: 'device-1' },
      origin: { workspaceId: conversation.workspaceId, conversationId: conversation.id, conversationTitle: null },
    })
    const kinds = new Map((await service.listAll()).map((item) => [item.id, item.kind]))
    expect(kinds.get(detail.id)).toBe('whiteboard')
    expect(kinds.get(pageDetail.id)).toBe('page')
    expect((await service.detail(detail.id))?.kind).toBe('whiteboard')

    expect((await service.sharing(detail.id)).boardEditors).toBe('owner')
    expect((await service.setSharing(detail.id, { boardEditors: 'people' })).boardEditors).toBe('people')
    expect((await host.admin.readBoard(detail.id)).editors).toBe('people')
    expect((await service.sharing(pageDetail.id)).boardEditors).toBeUndefined()
    expect((await errorOf(service.setSharing(pageDetail.id, { boardEditors: 'people' }))).code).toBe('invalid_input')
  })

  it('lets agents read, answer and resolve comments across conversations', async () => {
    const conversation = makeConversation(makeWorkspace().id)
    const outsider = makeConversation(makeWorkspace().id)
    const { detail } = await service.create(conversation.id, { title: 'Discussed', files: page })
    const id = detail.id
    const thread = await host.admin.addComment(id, { author: 'owner', version: 1, body: 'Is this right?' })
    const resolved = await host.admin.addComment(id, { author: 'owner', version: 1, body: 'Done already' })
    await host.admin.setCommentResolved(id, resolved.id, true)

    const open = await service.commentsForConversation(outsider.id, id, { status: 'open' })
    expect(open).toMatchObject({ currentVersion: 1, nextCursor: null })
    expect(open.comments.map((comment) => comment.body)).toEqual(['Is this right?'])
    expect((await service.commentsForConversation(outsider.id, id, { status: 'all' })).comments).toHaveLength(2)
    expect((await service.commentsForConversation(outsider.id, id, { version: 2 })).comments).toEqual([])

    const reply = await service.replyForConversation(outsider.id, id, thread.id, 'Yes, checked.')
    expect(reply).toMatchObject({ parentId: thread.id, body: 'Yes, checked.', author: { kind: 'agent' } })
    await service.resolveForConversation(outsider.id, id, thread.id)
    expect((await service.commentsForConversation(conversation.id, id, { status: 'open' })).comments).toEqual([])
    expect((await service.listAll())[0]).toMatchObject({ openComments: 0 })

    for (const attempt of [
      service.commentsForConversation(outsider.id, 'A'.repeat(22), {}),
      service.replyForConversation(outsider.id, 'A'.repeat(22), thread.id, 'Missing'),
      service.resolveForConversation(outsider.id, 'A'.repeat(22), thread.id),
    ])
      expect((await errorOf(attempt)).code).toBe('not_found')
    expect((await service.commentsForConversation(conversation.id, id, { status: 'all' })).comments).toHaveLength(3)
  })

  it('lets the owner read, answer, resolve and delete comments from the app', async () => {
    const conversation = makeConversation(makeWorkspace().id)
    const { detail } = await service.create(conversation.id, { title: 'Discussed', files: page })
    const id = detail.id
    const thread = await host.admin.addComment(id, {
      author: 'agent',
      version: 1,
      body: 'Should the heading change?',
      anchor: { quote: { exact: 'Hello', prefix: '', suffix: '' } },
    })
    expect((await service.listAll())[0]).toMatchObject({ openComments: 1 })
    expect(await service.comments(id)).toEqual([
      {
        id: thread.id,
        version: 1,
        parentId: null,
        author: { kind: 'agent', name: '', verified: true },
        body: 'Should the heading change?',
        place: 'passage',
        quote: 'Hello',
        suggestion: null,
        status: 'open',
        createdAt: expect.any(Number),
      },
    ])

    const reply = await service.replyComment(id, thread.id, 'Keep it.')
    expect(reply).toMatchObject({
      parentId: thread.id,
      author: { kind: 'owner' },
      body: 'Keep it.',
      place: 'page',
      quote: null,
    })
    const spot = await host.admin.addComment(id, {
      author: 'owner',
      version: 1,
      body: 'This heading?',
      anchor: { point: { selector: 'h1', rx: 0.5, ry: 0.5 } },
    })
    expect((await service.comments(id)).find((comment) => comment.id === spot.id)).toMatchObject({
      place: 'spot',
      quote: null,
    })
    await service.deleteComment(id, spot.id)
    expect(JSON.stringify(await service.comments(id))).not.toContain('principalId')
    await service.resolveComment(id, thread.id, true)
    expect((await service.comments(id))[0]?.status).toBe('resolved')
    expect((await service.listAll())[0]).toMatchObject({ openComments: 0 })
    await service.resolveComment(id, thread.id, false)
    await service.deleteComment(id, reply.id)
    expect((await service.comments(id)).map((comment) => comment.id)).toEqual([thread.id])
    await service.deleteComment(id, thread.id)
    expect(await service.comments(id)).toEqual([])
    expect((await errorOf(service.replyComment(id, thread.id, 'Too late'))).code).toBe('not_found')
  })

  it('reads every page of a long list of comments', async () => {
    const conversation = makeConversation(makeWorkspace().id)
    const { detail } = await service.create(conversation.id, { title: 'Busy', files: page })
    for (let n = 0; n < 205; n++) await host.admin.addComment(detail.id, { author: 'owner', version: 1, body: `#${n}` })
    const all = await service.comments(detail.id)
    expect(all).toHaveLength(205)
    expect(all[204]?.body).toBe('#204')
  })

  it('counts nothing, and asks nothing, while the server is not ready', async () => {
    serverReady = false
    expect(await service.unseenCount()).toBe(0)
    expect(await service.events()).toEqual([])
    expect(deps.serverAdmin).not.toHaveBeenCalled()
  })

  it('asks for a thumbnail of every version it publishes, and of listed artifacts that lack one', async () => {
    const conversation = makeConversation(makeWorkspace().id)
    const { detail } = await service.create(conversation.id, { title: 'Pictured', files: page })
    expect(deps.requestThumbnail).toHaveBeenLastCalledWith(detail.id, 1)
    await service.update(conversation.id, {
      id: detail.id,
      baseVersion: 1,
      change: { kind: 'edits', edits: [{ path: 'index.html', oldText: 'Hello', newText: 'Hi' }] },
    })
    expect(deps.requestThumbnail).toHaveBeenLastCalledWith(detail.id, 2)

    deps.requestThumbnail.mockClear()
    await service.listAll()
    expect(deps.requestThumbnail).toHaveBeenCalledWith(detail.id, 2)
    const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2])
    await service.saveThumbnail(detail.id, 2, jpeg)
    deps.requestThumbnail.mockClear()
    const [item] = await service.listAll()
    expect(item.thumbnailVersion).toBe(2)
    expect(deps.requestThumbnail).not.toHaveBeenCalled()
    expect(await service.thumbnail(detail.id)).toEqual({
      version: 2,
      dataUrl: `data:image/jpeg;base64,${Buffer.from(jpeg).toString('base64')}`,
    })
    expect(await service.thumbnail(detail.id, 1)).toBeNull()
  })

  it('gives the thumbnail capture a single-use owner link to one version', async () => {
    const conversation = makeConversation(makeWorkspace().id)
    const { detail } = await service.create(conversation.id, { title: 'Source', files: page })
    expect(await service.thumbnailSourceUrl(detail.id, 1)).toMatch(
      new RegExp(`^http://127\\.0\\.0\\.1:4010/a/${detail.id}#o=[A-Za-z0-9_-]{43}&v=1&preview=1$`)
    )
  })

  it('lists the project, size and preview of each artifact', async () => {
    const workspace = makeWorkspace()
    const conversation = makeConversation(workspace.id)
    await service.create(conversation.id, { title: 'In a project', files: page })
    await service.create(standalone().id, { title: 'Standalone', files: page })
    const items = await service.listAll()
    expect(items.find((item) => item.title === 'In a project')).toMatchObject({
      project: { id: workspace.id, name: `Project ${workspace.id.slice(0, 4)}` },
      storageBytes: 14,
      thumbnailVersion: null,
    })
    expect(items.find((item) => item.title === 'Standalone')!.project).toBeNull()
  })

  it('reports the storage a deletion frees', async () => {
    const conversation = makeConversation(makeWorkspace().id)
    const shared = await service.create(conversation.id, { title: 'Shared', files: page })
    const alone = await service.create(conversation.id, {
      title: 'Alone',
      files: [{ path: 'index.html', bytes: encode('<p>own</p>') }],
    })
    const twin = await service.create(conversation.id, { title: 'Twin', files: page })
    expect(await service.remove(alone.detail.id)).toEqual({ removed: true, freedBytes: 10 })
    // Identical content stays stored while another artifact uses it.
    expect(await service.remove(shared.detail.id)).toEqual({ removed: true, freedBytes: 0 })
    expect(await service.remove(twin.detail.id)).toEqual({ removed: true, freedBytes: 14 })
    expect(await service.remove(twin.detail.id)).toEqual({ removed: false, freedBytes: 0 })
  })

  it('removes many artifacts in one pass, cleaning invite tokens and measuring total freed storage', async () => {
    const conversation = makeConversation(makeWorkspace().id)
    const first = await service.create(conversation.id, { title: 'First', files: page })
    const second = await service.create(conversation.id, { title: 'Second', files: page })
    const third = await service.create(conversation.id, {
      title: 'Third',
      files: [{ path: 'index.html', bytes: encode('<p>kept</p>') }],
    })
    const invite = await service.createInvite(first.detail.id, 'Maria')
    expect(vault.get(invite.principalId)).not.toBeNull()

    const missingId = 'Z'.repeat(22)
    const result = await service.removeMany([first.detail.id, second.detail.id, first.detail.id, missingId])
    expect(result).toEqual({
      deleted: [first.detail.id, second.detail.id],
      failed: [],
      freedBytes: 14,
    })
    expect(vault.get(invite.principalId)).toBeNull()
    expect((await service.listAll()).map((entry) => entry.id)).toEqual([third.detail.id])
  })

  it('reports failures in removeMany without losing completed deletions', async () => {
    const conversation = makeConversation(makeWorkspace().id)
    const first = await service.create(conversation.id, { title: 'First', files: page })
    const second = await service.create(conversation.id, {
      title: 'Second',
      files: [{ path: 'index.html', bytes: encode('<p>two</p>') }],
    })
    // Pre-populate location cache via listAll, then simulate server dropping right after the first delete.
    await service.listAll()
    const realDelete = host.admin.delete.bind(host.admin)
    const deleteSpy = vi.spyOn(host.admin, 'delete').mockImplementation(async (id) => {
      if (id === second.detail.id) throw new ArtifactHostError('internal', 'disk full')
      return realDelete(id)
    })
    try {
      const result = await service.removeMany([first.detail.id, second.detail.id])
      expect(result.deleted).toEqual([first.detail.id])
      expect(result.failed).toEqual([{ id: second.detail.id, message: 'disk full' }])
      expect(result.freedBytes).toBe(14)
    } finally {
      deleteSpy.mockRestore()
    }
  })

  it('enriches listAll and detail with folderId and resolved colored tags, and manages folders/tags', async () => {
    const conversation = makeConversation(makeWorkspace().id)
    const clients = await service.createFolder({ name: 'Clients' })
    const acme = await service.createFolder({ name: 'Acme', parentId: clients.id })
    const dash = await service.createTag({ name: 'dashboard', color: 'blue' })
    const q4 = await service.createTag({ name: 'q4', color: 'violet' })

    const created = await service.create(conversation.id, {
      title: 'MRR Report',
      files: page,
      folderPath: 'clients/acme/reports',
      tags: ['DASHBOARD', 'q4'],
    })
    expect(created.detail.folderId).not.toBeNull()

    const org = await service.organization()
    expect(org.folders.map((f) => f.path)).toEqual(['Clients', 'Clients/Acme', 'Clients/Acme/reports'])
    expect(org.tags.map((t) => ({ name: t.name, color: t.color, artifactCount: t.artifactCount }))).toEqual([
      { name: 'dashboard', color: 'blue', artifactCount: 1 },
      { name: 'q4', color: 'violet', artifactCount: 1 },
    ])

    const [listed] = await service.listAll()
    expect(listed.folderId).toBe(created.detail.folderId)
    expect(listed.tags).toEqual([
      { id: dash.id, name: 'dashboard', color: 'blue' },
      { id: q4.id, name: 'q4', color: 'violet' },
    ])

    const detailView = await service.detail(created.detail.id)
    expect(detailView?.folderId).toBe(created.detail.folderId)
    expect(detailView?.tags).toEqual(listed.tags)

    // Rename & recolor tag globally, move artifact to root, delete folder subtree safely.
    await service.updateTag(dash.id, { name: 'KPI', color: 'emerald' })
    await service.setArtifactsFolder([created.detail.id], acme.id)
    await service.setArtifactsTags([created.detail.id], { add: ['approved'], remove: ['q4'], by: 'name' })
    const [afterEdit] = await service.listAll()
    expect(afterEdit.folderId).toBe(acme.id)
    expect(afterEdit.tags.map((t) => t.name)).toEqual(['approved', 'KPI'])

    const del = await service.deleteFolder(clients.id)
    expect(del).toEqual({ deleted: true, movedArtifacts: 1, deletedFolders: 3 })
    expect((await service.listAll())[0]?.folderId).toBeNull()
  })

  it('degrades cleanly on older servers without artifacts-organization and fails fast on explicit org ops', async () => {
    const conversation = makeConversation(makeWorkspace().id)
    const legacySource: ArtifactSource = {
      key: 'server',
      owner: { kind: 'device', id: 'dev-legacy' },
      admin: async () => host.admin,
      ready: () => true,
      supportsOrganization: () => false,
      viewerBase: () => null,
      publicBase: () => null,
      linkExpiryDays: () => null,
    }
    const legacyService = new ArtifactsService({
      sources: {
        publishTarget: () => legacySource,
        forConversation: () => [legacySource],
        managed: () => [legacySource],
      },
      vault,
      getConversation,
      workspaceName: () => 'Project',
      resolveDirectory: deps.resolveDirectory,
      openExternal: deps.openExternal,
      openInDrawer: deps.openInDrawer,
    })

    const created = await legacyService.create(conversation.id, { title: 'Plain', files: page })
    expect(created.detail.id).toBeTruthy()
    expect(await legacyService.organization()).toEqual({ folders: [], tags: [] })
    const [item] = await legacyService.listAll()
    expect(item.folderId).toBeNull()
    expect(item.tags).toEqual([])

    // Explicit folder/tag on create or manage fails fast with server_unsupported.
    const createErr = await errorOf(
      legacyService.create(conversation.id, { title: 'Tagged', files: page, folderPath: 'Clients' })
    )
    expect(createErr.code).toBe('host_unavailable')
    expect(createErr.details?.reason).toBe('server_unsupported')

    const manageErr = await errorOf(
      legacyService.manageFolderForConversation(conversation.id, { action: 'create', name: 'Clients' })
    )
    expect(manageErr.code).toBe('host_unavailable')
    expect(manageErr.details?.reason).toBe('server_unsupported')
  })

  it('rejects cross-server folder moves and routes mutations to the owning server', async () => {
    const secondRoot = mkdtempSync(path.join(os.tmpdir(), 'maestrly-art-svc-2-'))
    const secondHost = await openArtifactHost({
      dataDir: secondRoot,
      host: '127.0.0.1',
      port: 0,
      anyLoopbackPort: true,
      quotaBytes: 50 * 1024 * 1024,
    })
    try {
      const serverA = 'aaaaaaaa-0000-4000-8000-000000000001' as FleetServerId
      const serverB = 'bbbbbbbb-0000-4000-8000-000000000002' as FleetServerId
      const srcA: ArtifactSource = {
        key: 'server',
        server: serverA,
        owner: { kind: 'device', id: 'dev-a' },
        admin: async () => host.admin,
        ready: () => true,
        supportsOrganization: () => true,
        viewerBase: () => null,
        publicBase: () => null,
        linkExpiryDays: () => null,
      }
      const srcB: ArtifactSource = {
        key: 'server',
        server: serverB,
        owner: { kind: 'device', id: 'dev-b' },
        admin: async () => secondHost.admin,
        ready: () => true,
        supportsOrganization: () => true,
        viewerBase: () => null,
        publicBase: () => null,
        linkExpiryDays: () => null,
      }
      const multi = new ArtifactsService({
        sources: createDesktopSources({
          servers: () => [
            { serverId: serverA, source: srcA, unavailable: () => serverUnavailable() },
            { serverId: serverB, source: srcB, unavailable: () => serverUnavailable() },
          ],
          publishing: () => serverA,
        }),
        servers: {
          publishing: () => null,
          publishingId: () => serverA,
          get: () => null,
          entries: () => [],
          views: () => [],
          name: (id) => (id === serverA ? 'Alpha' : 'Beta'),
          refresh: async () => {},
        },
        vault,
        getConversation,
        workspaceName: () => 'Project',
        resolveDirectory: deps.resolveDirectory,
        openExternal: deps.openExternal,
        openInDrawer: deps.openInDrawer,
      })

      const conv = makeConversation(makeWorkspace().id)
      const artA = await multi.create(conv.id, { title: 'On A', files: page })
      const folderB = await multi.createFolder({ name: 'Beta Folder', serverId: serverB })
      expect(folderB.server).toEqual({ id: serverB, name: 'Beta' })

      const crossErr = await errorOf(multi.setArtifactsFolder([artA.detail.id], folderB.id))
      expect(crossErr.code).toBe('invalid_input')
    } finally {
      await secondHost.close()
      rmSync(secondRoot, { recursive: true, force: true })
    }
  })
})
