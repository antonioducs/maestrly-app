import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { type ArtifactHost, openArtifactHost } from '@maestrly/artifact-host'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { InviteVault } from '../../src/main/artifacts/invite-vault'
import { ArtifactsService } from '../../src/main/artifacts/service'
import type { ArtifactSource } from '../../src/main/artifacts/sources'
import { APP_TOOL_POLICY } from '../../src/main/chat/tool-policy'
import { registerArtifactOrganizationTools } from '../../src/main/mcp/tools/artifact-organization'
import { registerArtifactTools } from '../../src/main/mcp/tools/artifacts'
import { registerWhiteboardTools } from '../../src/main/mcp/tools/whiteboard'
import { getConversation } from '../../src/main/store'
import { tFor } from '../../src/shared/i18n'
import { closeDb, freshDb } from '../helpers/db'
import { makeConversation, makeWorkspace } from '../helpers/factories'

let root: string
let host: ArtifactHost
let service: ArtifactsService
let convId: string
let client: Client
let server: McpServer

async function call(name: string, args: Record<string, unknown>) {
  const result = (await client.callTool({ name, arguments: args })) as {
    content: Array<{ type: string; text: string }>
    isError?: boolean
  }
  return { text: result.content[0]?.text ?? '', isError: result.isError === true }
}

beforeEach(async () => {
  freshDb()
  root = mkdtempSync(path.join(os.tmpdir(), 'maestrly-art-org-tools-'))
  const viewerDir = path.join(root, 'viewer')
  mkdirSync(viewerDir, { recursive: true })
  writeFileSync(path.join(viewerDir, 'index.html'), '<html><body>board</body></html>')
  host = await openArtifactHost({
    dataDir: path.join(root, 'host'),
    host: '127.0.0.1',
    port: 0,
    anyLoopbackPort: true,
    quotaBytes: 50 * 1024 * 1024,
    whiteboardViewerDir: viewerDir,
  })
  const source: ArtifactSource = {
    key: 'server',
    owner: { kind: 'device', id: 'dev-1' },
    admin: async () => host.admin,
    ready: () => true,
    supportsOrganization: () => true,
    viewerBase: () => null,
    publicBase: () => null,
    linkExpiryDays: () => null,
  }
  const stored = new Map<string, string>()
  service = new ArtifactsService({
    sources: { publishTarget: () => source, forConversation: () => [source], managed: () => [source] },
    vault: new InviteVault({
      get: (key) => stored.get(key) ?? null,
      set: (key, value) => {
        stored.set(key, value)
        return true
      },
      remove: (key) => stored.delete(key),
    }),
    getConversation,
    workspaceName: () => 'Workspace',
    resolveDirectory: async () => root,
    openExternal: vi.fn(async () => {}),
    openInDrawer: vi.fn(() => {}),
  })
  convId = makeConversation(makeWorkspace().id).id

  server = new McpServer({ name: 'app-tools', version: '1.0.0' })
  const ctx = { server, convId, locale: 'en' as const, t: tFor('en', 'mcp') }
  registerArtifactTools(ctx, () => service)
  registerArtifactOrganizationTools(ctx, () => service)
  registerWhiteboardTools(ctx, () => service)

  const [clientT, serverT] = InMemoryTransport.createLinkedPair()
  client = new Client({ name: 'org-tools-test', version: '1.0.0' })
  await server.connect(serverT)
  await client.connect(clientT)
})

afterEach(async () => {
  await client.close().catch(() => {})
  await server.close().catch(() => {})
  await host.close()
  rmSync(root, { recursive: true, force: true })
  closeDb()
})

describe('artifact organization MCP tools', () => {
  it('registers flat schemas with descriptions and proper tool policies', async () => {
    const listed = await client.listTools()
    for (const name of ['artifact_organize', 'artifact_folder_manage', 'artifact_tag_manage'] as const) {
      const tool = listed.tools.find((entry) => entry.name === name)
      expect(tool, name).toBeDefined()
      const schema = tool!.inputSchema as { properties?: Record<string, { description?: string }>; anyOf?: unknown; oneOf?: unknown }
      expect(schema.anyOf).toBeUndefined()
      expect(schema.oneOf).toBeUndefined()
      for (const [prop, def] of Object.entries(schema.properties ?? {})) {
        expect(typeof def.description, `${name}.${prop}`).toBe('string')
        expect(def.description!.length, `${name}.${prop}`).toBeGreaterThan(0)
      }
      expect(APP_TOOL_POLICY[name]).toEqual({ allowedInPlanAsk: true, readOnly: false, parallelSafe: false })
    }
    expect(APP_TOOL_POLICY.artifact_list).toEqual({ allowedInPlanAsk: true, readOnly: true, parallelSafe: true })
    expect(APP_TOOL_POLICY.artifact_get).toEqual({ allowedInPlanAsk: true, readOnly: true, parallelSafe: true })
  })

  it('creates pages and whiteboards with folderPath and tags, and surfaces organization in list and get', async () => {
    const pageRes = await call('artifact_create', {
      title: 'MRR Q4',
      files: [{ path: 'index.html', content: '<h1>MRR</h1>' }],
      folderPath: 'Clients/Acme',
      tags: ['dashboard', 'q4'],
    })
    expect(pageRes.isError).toBe(false)
    const pageJson = JSON.parse(pageRes.text)
    expect(pageJson.artifact.folder).toMatchObject({ path: 'Clients/Acme' })
    expect(pageJson.artifact.tags).toEqual(['dashboard', 'q4'])

    const boardRes = await call('whiteboard_create', {
      title: 'Roadmap',
      folderPath: 'clients/acme/boards',
      tags: ['DASHBOARD', 'planning'],
    })
    expect(boardRes.isError).toBe(false)
    const boardJson = JSON.parse(boardRes.text)
    expect(boardJson.artifact.folder).toMatchObject({ path: 'Clients/Acme/boards' })

    // artifact_get returns folder + colored tags.
    const got = JSON.parse((await call('artifact_get', { id: pageJson.artifact.id })).text)
    expect(got.folder).toMatchObject({ name: 'Acme', path: 'Clients/Acme' })
    expect(got.tags.map((t: { name: string }) => t.name)).toEqual(['dashboard', 'q4'])

    // artifact_list returns full folders/tags catalog and supports filtering.
    const all = JSON.parse((await call('artifact_list', {})).text)
    expect(all.folders.map((f: { path: string }) => f.path)).toEqual([
      'Clients',
      'Clients/Acme',
      'Clients/Acme/boards',
    ])
    expect(all.tags.map((t: { name: string }) => t.name)).toEqual(['dashboard', 'planning', 'q4'])
    expect(all.artifacts).toHaveLength(2)

    const directOnly = JSON.parse(
      (await call('artifact_list', { folderPath: 'Clients/Acme', recursive: false })).text
    )
    expect(directOnly.artifacts.map((a: { id: string }) => a.id)).toEqual([pageJson.artifact.id])

    const byTags = JSON.parse((await call('artifact_list', { tags: ['dashboard', 'planning'] })).text)
    expect(byTags.artifacts.map((a: { id: string }) => a.id)).toEqual([boardJson.artifact.id])

    const missingPath = JSON.parse((await call('artifact_list', { folderPath: 'Nonexistent' })).text)
    expect(missingPath.artifacts).toEqual([])
    expect(missingPath.folders.length).toBe(3)
  })

  it('organizes artifacts and manages folders and tags end-to-end', async () => {
    const a1 = JSON.parse(
      (await call('artifact_create', { title: 'One', files: [{ path: 'index.html', content: '<p>1</p>' }] })).text
    ).artifact.id
    const a2 = JSON.parse(
      (await call('artifact_create', { title: 'Two', files: [{ path: 'index.html', content: '<p>2</p>' }] })).text
    ).artifact.id

    // Create nested folder via path.
    const madeFolder = JSON.parse(
      (await call('artifact_folder_manage', { action: 'create', path: 'Product/Experiments' })).text
    )
    expect(madeFolder).toMatchObject({ ok: true, folder: { path: 'Product/Experiments' } })

    // Create colored tag.
    const madeTag = JSON.parse(
      (await call('artifact_tag_manage', { action: 'create', name: 'beta', color: 'amber' })).text
    )
    expect(madeTag).toMatchObject({ ok: true, tag: { name: 'beta', color: 'amber' } })

    // Batch organize both artifacts into folder + tags.
    const orgRes = JSON.parse(
      (await call('artifact_organize', { ids: [a1, a2], folderPath: 'Product/Experiments', addTags: ['beta', 'v1'] }))
        .text
    )
    expect(orgRes).toMatchObject({ ok: true, updated: [a1, a2], folder: { path: 'Product/Experiments' } })

    // Move a1 to root and replace its tags.
    const unfile = JSON.parse(
      (await call('artifact_organize', { id: a1, folderPath: '', setTags: ['archived'] })).text
    )
    expect(unfile).toMatchObject({ ok: true, updated: [a1], folder: null })

    // Unfiled filter sees only a1.
    const unfiled = JSON.parse((await call('artifact_list', { unfiled: true })).text)
    expect(unfiled.artifacts.map((a: { id: string }) => a.id)).toEqual([a1])

    // Rename tag by name and recolor.
    const updTag = JSON.parse(
      (await call('artifact_tag_manage', { action: 'update', name: 'beta', newName: 'preview', color: 'cyan' })).text
    )
    expect(updTag).toMatchObject({ ok: true, tag: { name: 'preview', color: 'cyan' } })

    // Rename & delete folder safely without deleting a2.
    const renamed = JSON.parse(
      (await call('artifact_folder_manage', { action: 'rename', path: 'Product', name: 'R&D' })).text
    )
    expect(renamed).toMatchObject({ ok: true, folder: { path: 'R&D' } })

    const deleted = JSON.parse(
      (await call('artifact_folder_manage', { action: 'delete', path: 'R&D' })).text
    )
    expect(deleted).toMatchObject({ ok: true, deleted: true, movedArtifacts: 1, deletedFolders: 2 })

    // a2 is still alive at root.
    const gotA2 = JSON.parse((await call('artifact_get', { id: a2 })).text)
    expect(gotA2.folder).toBeNull()
    expect(gotA2.tags.map((t: { name: string }) => t.name)).toEqual(['preview', 'v1'])

    // Delete tag by name.
    const delTag = JSON.parse((await call('artifact_tag_manage', { action: 'delete', name: 'preview' })).text)
    expect(delTag).toEqual({ ok: true, deleted: true })

    // Reject conflicting params cleanly.
    expect((await call('artifact_organize', { id: a1, setTags: ['a'], addTags: ['b'] })).isError).toBe(true)
    expect((await call('artifact_organize', { id: a1 })).isError).toBe(true)
  })
})
