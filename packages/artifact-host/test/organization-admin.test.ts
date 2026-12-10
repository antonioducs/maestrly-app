import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createArtifactAdmin } from '../src/admin.js'
import { openArtifactHost } from '../src/host.js'
import { ARTIFACT_ID_PATTERN, newArtifactId } from '../src/ids.js'
import { callAdmin, createRemoteAdmin } from '../src/remote-admin.js'
import { ADMIN_METHODS, createAdminClient, type RpcChannel, serveAdmin } from '../src/rpc.js'
import { ArtifactStore } from '../src/store/artifact-store.js'
import { BlobStore } from '../src/store/blobs.js'
import { openDatabase } from '../src/store/db.js'
import { tempDir, testClock, utf8 } from './helpers.js'

const cleanups: Array<() => void | Promise<void>> = []
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()?.()
})

function setupAdmin() {
  const temp = tempDir()
  const db = openDatabase(path.join(temp.dir, 'artifacts.sqlite'))
  const store = new ArtifactStore(db)
  const blobs = new BlobStore(path.join(temp.dir, 'blobs'))
  const clock = testClock()
  const changes: string[] = []
  const admin = createArtifactAdmin({
    store,
    blobs,
    clock: clock.now,
    quotaBytes: 50 * 1024 * 1024,
    onChange: (id) => changes.push(id),
    whiteboardViewer: { html: () => '<html><body>board</body></html>', asset: () => null },
  })
  cleanups.push(() => {
    db.close()
    temp.cleanup()
  })
  return { admin, clock, changes }
}

const pageInput = (title: string, extra: Record<string, unknown> = {}) => ({
  title,
  owner: { kind: 'device' as const, id: 'dev-1' },
  origin: { workspaceId: 'ws-1', conversationId: 'conv-1', conversationTitle: 'Chat' },
  files: [{ path: 'index.html', bytes: utf8(`<h1>${title}</h1>`) }],
  ...extra,
})

function memoryChannelPair(): [RpcChannel, RpcChannel] {
  const aListeners = new Set<(message: unknown) => void>()
  const bListeners = new Set<(message: unknown) => void>()
  const a: RpcChannel = {
    post: (msg) => queueMicrotask(() => bListeners.forEach((fn) => fn(msg))),
    onMessage: (fn) => {
      aListeners.add(fn)
      return () => aListeners.delete(fn)
    },
  }
  const b: RpcChannel = {
    post: (msg) => queueMicrotask(() => aListeners.forEach((fn) => fn(msg))),
    onMessage: (fn) => {
      bListeners.add(fn)
      return () => bListeners.delete(fn)
    },
  }
  return [a, b]
}

describe('OrganizationAdmin', () => {
  it('validates inputs, emits valid 22-char onChange IDs, and manages folders and tags', async () => {
    const { admin, changes } = setupAdmin()

    await expect(admin.createFolder({ name: 'Bad/Name' })).rejects.toMatchObject({ code: 'invalid_input' })
    await expect(admin.createTag({ name: '   ' })).rejects.toMatchObject({ code: 'invalid_input' })
    await expect(admin.createTag({ name: 'ok', color: 'neon' as never })).rejects.toMatchObject({
      code: 'invalid_input',
    })

    const clients = await admin.createFolder({ name: 'Clients' })
    const acme = await admin.createFolder({ name: 'Acme', parentId: clients.id })
    const renamed = await admin.renameFolder(acme.id, 'Acme Corp')
    expect(renamed.path).toBe('Clients/Acme Corp')

    const other = await admin.createFolder({ name: 'Archive' })
    const moved = await admin.moveFolder(acme.id, other.id)
    expect(moved.path).toBe('Archive/Acme Corp')

    const dash = await admin.createTag({ name: 'dashboard', color: 'blue' })
    const updatedTag = await admin.updateTag(dash.id, { name: 'KPI', color: 'emerald' })
    expect(updatedTag).toMatchObject({ name: 'KPI', color: 'emerald' })

    const delFolder = await admin.deleteFolder(other.id)
    expect(delFolder).toEqual({ deleted: true, movedArtifacts: 0, deletedFolders: 2 })

    expect(await admin.deleteTag(dash.id)).toBe(true)

    expect(changes.length).toBeGreaterThanOrEqual(8)
    for (const id of changes) expect(id).toMatch(ARTIFACT_ID_PATTERN)
  })

  it('creates pages and whiteboards atomically with folderId and tags, failing cleanly on missing folder', async () => {
    const { admin } = setupAdmin()
    const folder = await admin.createFolder({ name: 'Reports' })

    // Invalid folder rejects cleanly without leaving an orphan artifact.
    await expect(admin.create(pageInput('Bad', { folderId: newArtifactId(), tags: ['x'] }))).rejects.toMatchObject({
      code: 'not_found',
    })
    expect(await admin.list()).toHaveLength(0)
    expect(await admin.listTags()).toHaveLength(0)

    const page = await admin.create(pageInput('MRR Q4', { folderId: folder.id, tags: ['dashboard', 'q4'] }))
    expect(page.folderId).toBe(folder.id)
    expect(page.tagIds).toHaveLength(2)

    const board = await admin.createBoard({
      title: 'Architecture Board',
      owner: { kind: 'device', id: 'dev-1' },
      origin: { workspaceId: 'ws-1', conversationId: 'conv-1', conversationTitle: 'Chat' },
      folderId: folder.id,
      tags: ['DASHBOARD', 'architecture'],
    })
    expect(board.detail.folderId).toBe(folder.id)
    expect(board.detail.tagIds).toHaveLength(2)

    const tags = await admin.listTags()
    expect(tags.map((t) => t.name)).toEqual(['architecture', 'dashboard', 'q4'])
    const dashId = tags.find((t) => t.name === 'dashboard')!.id

    // List filtering via admin.list.
    expect((await admin.list({ folderId: folder.id })).map((a) => a.id).sort()).toEqual([page.id, board.detail.id].sort())
    expect((await admin.list({ folderId: null })).length).toBe(0)
    expect((await admin.list({ tagIds: [dashId] })).length).toBe(2)
  })

  it('works identically across RPC channel and JSON remote-admin wire transport', async () => {
    const { admin } = setupAdmin()
    const [serverCh, clientCh] = memoryChannelPair()
    const stop = serveAdmin(serverCh, admin)
    const rpcClient = createAdminClient(clientCh)
    cleanups.push(() => {
      stop()
      rpcClient.dispose()
    })

    const remoteClient = createRemoteAdmin((method, wireArgs) =>
      callAdmin(admin, method, wireArgs, { allowed: ADMIN_METHODS })
    )

    const f1 = await rpcClient.createFolder({ name: 'Work' })
    const f2 = await remoteClient.createFolder({ name: 'Specs', parentId: f1.id })
    expect(f2.path).toBe('Work/Specs')

    const created = await remoteClient.create(pageInput('Spec Page', { folderId: f2.id, tags: ['spec'] }))
    const tag = await rpcClient.createTag({ name: 'reviewed', color: 'violet' })
    const tagged = await remoteClient.setArtifactTags([created.id], { add: [tag.id], by: 'id' })
    expect(tagged.updated).toEqual([created.id])

    const moved = await rpcClient.setArtifactFolder([created.id], null)
    expect(moved).toEqual({ updated: [created.id], missing: [] })
    expect((await remoteClient.get(created.id))?.folderId).toBeNull()
    expect((await remoteClient.get(created.id))?.tagIds).toHaveLength(2)
  })

  it('never leaks folder or tag metadata on the public viewer HTTP routes', async () => {
    const temp = tempDir()
    const host = await openArtifactHost({
      dataDir: temp.dir,
      host: '127.0.0.1',
      port: 0,
      anyLoopbackPort: true,
      quotaBytes: 50 * 1024 * 1024,
    })
    cleanups.push(async () => {
      await host.close()
      temp.cleanup()
    })

    const secretFolder = await host.admin.createFolder({ name: 'TopSecretFolder' })
    const secretTag = await host.admin.createTag({ name: 'ConfidentialTag', color: 'rose' })
    const created = await host.admin.create(pageInput('Public Check', { folderId: secretFolder.id, tags: [secretTag.name] }))
    const { ticket } = await host.admin.mintOwnerTicket(created.id)

    const shellRes = await fetch(`http://127.0.0.1:${host.port}/a/${created.id}`)
    const shellText = await shellRes.text()
    expect(shellText).not.toContain('TopSecretFolder')
    expect(shellText).not.toContain('ConfidentialTag')

    const bootRes = await fetch(`http://127.0.0.1:${host.port}/a/${created.id}/owner-session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ticket }),
    })
    const bootText = await bootRes.text()
    expect(bootText).not.toContain('TopSecretFolder')
    expect(bootText).not.toContain('ConfidentialTag')
  })
})
