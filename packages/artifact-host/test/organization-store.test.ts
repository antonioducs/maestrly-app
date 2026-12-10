import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { ArtifactHostError } from '../src/errors.js'
import { newArtifactId } from '../src/ids.js'
import { MAX_FOLDER_DEPTH, MAX_TAGS_PER_ARTIFACT } from '../src/limits.js'
import { ARTIFACT_TAG_COLORS, autoTagColor, normalizeFolderName, normalizeTagName, parseFolderPathSegments } from '../src/organization.js'
import { ArtifactStore } from '../src/store/artifact-store.js'
import { openDatabase, SCHEMA_VERSION } from '../src/store/db.js'
import { OrganizationStore } from '../src/store/organization-store.js'
import { tempDir } from './helpers.js'

const V5 = `
CREATE TABLE host_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
INSERT INTO host_meta VALUES ('schema_version', '5'), ('capability_key', 'a2V5');
CREATE TABLE artifacts (
  id TEXT PRIMARY KEY, title TEXT NOT NULL, description TEXT NOT NULL DEFAULT '',
  owner_kind TEXT NOT NULL CHECK (owner_kind IN ('local', 'device', 'bot')), owner_id TEXT NOT NULL,
  workspace_id TEXT, conversation_id TEXT, conversation_title TEXT, current_version INTEGER NOT NULL,
  visibility TEXT NOT NULL DEFAULT 'private' CHECK (visibility IN ('private', 'people', 'link')),
  link_expires_at INTEGER, access_code_hash TEXT, comments_enabled INTEGER NOT NULL DEFAULT 1,
  responses_enabled INTEGER NOT NULL DEFAULT 1, versions_visible INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  kind TEXT NOT NULL DEFAULT 'page' CHECK (kind IN ('page', 'whiteboard')),
  board_revision INTEGER NOT NULL DEFAULT 0,
  board_editors TEXT NOT NULL DEFAULT 'owner' CHECK (board_editors IN ('owner', 'people')));
INSERT INTO artifacts (id, title, owner_kind, owner_id, current_version, created_at, updated_at)
  VALUES ('AAAAAAAAAAAAAAAAAAAAAA', 'Legacy Page', 'device', 'dev-1', 1, 1000, 2000);`

const cleanups: Array<() => void> = []
afterEach(() => {
  while (cleanups.length) cleanups.pop()?.()
})

function openTestStores() {
  const temp = tempDir()
  const db = openDatabase(path.join(temp.dir, 'artifacts.sqlite'))
  cleanups.push(() => {
    db.close()
    temp.cleanup()
  })
  return {
    db,
    artifacts: new ArtifactStore(db),
    org: new OrganizationStore(db),
  }
}

function seedArtifact(
  artifacts: ArtifactStore,
  overrides: {
    id?: string
    title?: string
    folderId?: string | null
    createdAt?: number
    kind?: 'page' | 'whiteboard'
  } = {}
) {
  const id = overrides.id ?? newArtifactId()
  const createdAt = overrides.createdAt ?? 10_000
  artifacts.createArtifact(
    {
      id,
      kind: overrides.kind ?? 'page',
      title: overrides.title ?? `Artifact ${id.slice(0, 4)}`,
      description: '',
      ownerKind: 'device',
      ownerId: 'dev-1',
      workspaceId: 'ws-1',
      conversationId: 'conv-1',
      conversationTitle: 'Chat',
      folderId: overrides.folderId ?? null,
      createdAt,
    },
    {
      entry: 'index.html',
      summary: 'init',
      createdBy: 'agent',
      createdAt,
      files: [{ path: 'index.html', sha256: 'a'.repeat(64), bytes: 10, contentType: 'text/html' }],
    }
  )
  return id
}

describe('organization helpers', () => {
  it('normalizes folder and tag names and parses paths', () => {
    expect(normalizeFolderName('  Clients  ')).toBe('Clients')
    expect(() => normalizeFolderName('')).toThrow(ArtifactHostError)
    expect(() => normalizeFolderName('Clients/Acme')).toThrow(ArtifactHostError)
    expect(() => normalizeFolderName('Bad\nName')).toThrow(ArtifactHostError)

    expect(normalizeTagName('  Design   System  ')).toBe('Design System')
    expect(() => normalizeTagName('   ')).toThrow(ArtifactHostError)
    expect(() => normalizeTagName('Bad\tTag')).toThrow(ArtifactHostError)

    expect(parseFolderPathSegments(' /Clients/Acme/Q4/ ')).toEqual(['Clients', 'Acme', 'Q4'])
    expect(parseFolderPathSegments('////Clients/Acme////')).toEqual(['Clients', 'Acme'])
    expect(() => parseFolderPathSegments('/////')).toThrow(ArtifactHostError)
    expect(() => parseFolderPathSegments('Clients//Acme')).toThrow(ArtifactHostError)
    expect(() => parseFolderPathSegments('   ')).toThrow(ArtifactHostError)

    const color = autoTagColor('dashboard')
    expect(ARTIFACT_TAG_COLORS).toContain(color)
    expect(color).not.toBe('slate')
    expect(autoTagColor('DASHBOARD')).toBe(color)
  })
})

describe('schema v5 -> v6 migration', () => {
  it('migrates an existing v5 database keeping artifacts at root with empty tags', () => {
    const temp = tempDir()
    const file = path.join(temp.dir, 'artifacts.sqlite')
    const old = new DatabaseSync(file)
    old.exec(V5)
    old.close()

    const db = openDatabase(file)
    cleanups.push(() => {
      db.close()
      temp.cleanup()
    })

    const version = (db.prepare(`SELECT value FROM host_meta WHERE key = 'schema_version'`).get() as { value: string })
      .value
    expect(version).toBe(String(SCHEMA_VERSION))
    expect(db.prepare(`SELECT 1 FROM sqlite_master WHERE name = 'artifacts_folder'`).get()).toBeDefined()

    const store = new ArtifactStore(db)
    const legacy = store.getArtifact('AAAAAAAAAAAAAAAAAAAAAA')
    expect(legacy).not.toBeNull()
    expect(legacy?.folderId).toBeNull()
    expect(legacy?.tagIds).toEqual([])
    expect(legacy?.updatedAt).toBe(2000)
  })
})

describe('OrganizationStore folders', () => {
  it('supports nested folders, path calculation, counts, sibling uniqueness and depth limit', () => {
    const { artifacts, org } = openTestStores()
    const clients = org.createFolder({ id: newArtifactId(), name: 'Clients', parentId: null, now: 100 })
    const acme = org.createFolder({ id: newArtifactId(), name: 'Acme', parentId: clients.id, now: 101 })
    const q4 = org.createFolder({ id: newArtifactId(), name: 'Q4', parentId: acme.id, now: 102 })
    // Same name under a different parent is allowed.
    const product = org.createFolder({ id: newArtifactId(), name: 'Product', parentId: null, now: 103 })
    const productQ4 = org.createFolder({ id: newArtifactId(), name: 'q4', parentId: product.id, now: 104 })

    expect(q4.path).toBe('Clients/Acme/Q4')
    expect(q4.depth).toBe(3)
    expect(productQ4.path).toBe('Product/q4')

    // Case-insensitive sibling collision rejected.
    expect(() => org.createFolder({ id: newArtifactId(), name: 'clients', parentId: null, now: 105 })).toThrow(
      expect.objectContaining({ code: 'already_exists' })
    )
    expect(() => org.createFolder({ id: newArtifactId(), name: 'ACME', parentId: clients.id, now: 106 })).toThrow(
      expect.objectContaining({ code: 'already_exists' })
    )

    seedArtifact(artifacts, { folderId: clients.id })
    seedArtifact(artifacts, { folderId: acme.id })
    seedArtifact(artifacts, { folderId: q4.id })
    seedArtifact(artifacts, { folderId: q4.id })

    const listed = org.listFolders()
    const byId = new Map(listed.map((f) => [f.id, f]))
    expect(byId.get(clients.id)).toMatchObject({
      path: 'Clients',
      depth: 1,
      directArtifactCount: 1,
      totalArtifactCount: 4,
      directSubfolderCount: 1,
    })
    expect(byId.get(acme.id)).toMatchObject({
      path: 'Clients/Acme',
      depth: 2,
      directArtifactCount: 1,
      totalArtifactCount: 3,
      directSubfolderCount: 1,
    })
    expect(byId.get(q4.id)).toMatchObject({
      path: 'Clients/Acme/Q4',
      depth: 3,
      directArtifactCount: 2,
      totalArtifactCount: 2,
      directSubfolderCount: 0,
    })

    // Depth limit enforcement (MAX_FOLDER_DEPTH = 10).
    let parentId: string | null = q4.id
    for (let depth = 4; depth <= MAX_FOLDER_DEPTH; depth++) {
      const next = org.createFolder({ id: newArtifactId(), name: `L${depth}`, parentId, now: 200 + depth })
      expect(next.depth).toBe(depth)
      parentId = next.id
    }
    expect(() => org.createFolder({ id: newArtifactId(), name: 'TooDeep', parentId, now: 300 })).toThrow(
      expect.objectContaining({ code: 'limit_reached' })
    )
  })

  it('renames and moves folders while guarding cycles, collisions and subtree depth', () => {
    const { org } = openTestStores()
    const a = org.createFolder({ id: newArtifactId(), name: 'Alpha', parentId: null, now: 100 })
    const b = org.createFolder({ id: newArtifactId(), name: 'Beta', parentId: a.id, now: 101 })
    const c = org.createFolder({ id: newArtifactId(), name: 'Gamma', parentId: b.id, now: 102 })
    const other = org.createFolder({ id: newArtifactId(), name: 'Other', parentId: null, now: 103 })

    // Cycle guards.
    expect(() => org.moveFolder(a.id, a.id, 110)).toThrow(expect.objectContaining({ code: 'invalid_input' }))
    expect(() => org.moveFolder(a.id, c.id, 111)).toThrow(expect.objectContaining({ code: 'invalid_input' }))

    // Rename updates descendant paths.
    const renamed = org.renameFolder(a.id, 'Accounts', 120)
    expect(renamed.path).toBe('Accounts')
    expect(org.getFolder(c.id)?.path).toBe('Accounts/Beta/Gamma')

    // Move to another parent.
    const moved = org.moveFolder(b.id, other.id, 130)
    expect(moved.path).toBe('Other/Beta')
    expect(org.getFolder(c.id)?.path).toBe('Other/Beta/Gamma')

    // Sibling collision on move.
    org.createFolder({ id: newArtifactId(), name: 'beta', parentId: a.id, now: 140 })
    expect(() => org.moveFolder(b.id, a.id, 141)).toThrow(expect.objectContaining({ code: 'already_exists' }))

    // Subtree depth limit on move.
    let deepParent: string | null = null
    for (let depth = 1; depth <= MAX_FOLDER_DEPTH - 1; depth++) {
      deepParent = org.createFolder({ id: newArtifactId(), name: `D${depth}`, parentId: deepParent, now: 200 + depth })
        .id
    }
    // Moving `b` (which has child `c`, height 2) under depth 9 would put `c` at depth 11.
    expect(() => org.moveFolder(b.id, deepParent, 250)).toThrow(expect.objectContaining({ code: 'limit_reached' }))
  })

  it('deletes a folder subtree and moves all contained artifacts safely up to its parent without bumping updatedAt', () => {
    const { artifacts, org } = openTestStores()
    const rootFolder = org.createFolder({ id: newArtifactId(), name: 'Clients', parentId: null, now: 100 })
    const acme = org.createFolder({ id: newArtifactId(), name: 'Acme', parentId: rootFolder.id, now: 101 })
    const proposals = org.createFolder({ id: newArtifactId(), name: 'Proposals', parentId: acme.id, now: 102 })

    const a1 = seedArtifact(artifacts, { folderId: acme.id, createdAt: 5_000 })
    const a2 = seedArtifact(artifacts, { folderId: proposals.id, createdAt: 6_000 })

    // Deleting `acme` removes `acme` and `proposals` and moves a1, a2 up to `rootFolder`.
    const res1 = org.deleteFolder(acme.id)
    expect(res1).toEqual({ deleted: true, movedArtifacts: 2, deletedFolders: 2 })
    expect(org.getFolder(acme.id)).toBeNull()
    expect(org.getFolder(proposals.id)).toBeNull()
    expect(artifacts.getArtifact(a1)).toMatchObject({ folderId: rootFolder.id, updatedAt: 5_000 })
    expect(artifacts.getArtifact(a2)).toMatchObject({ folderId: rootFolder.id, updatedAt: 6_000 })

    // Deleting top-level `rootFolder` moves a1, a2 to root (null).
    const res2 = org.deleteFolder(rootFolder.id)
    expect(res2).toEqual({ deleted: true, movedArtifacts: 2, deletedFolders: 1 })
    expect(artifacts.getArtifact(a1)).toMatchObject({ folderId: null, updatedAt: 5_000 })
    expect(artifacts.getArtifact(a2)).toMatchObject({ folderId: null, updatedAt: 6_000 })

    // Deleting a non-existent folder is a clean no-op.
    expect(org.deleteFolder(newArtifactId())).toEqual({ deleted: false, movedArtifacts: 0, deletedFolders: 0 })
  })
})

describe('OrganizationStore tags & artifact assignments', () => {
  it('supports tag CRUD, case-insensitive uniqueness, palette colors and cascading delete', () => {
    const { artifacts, org } = openTestStores()
    const t1 = org.createTag({ id: newArtifactId(), name: 'Dashboard', color: 'blue', now: 100 })
    expect(t1).toMatchObject({ name: 'Dashboard', color: 'blue', artifactCount: 0 })

    expect(() => org.createTag({ id: newArtifactId(), name: 'dashboard', color: 'rose', now: 101 })).toThrow(
      expect.objectContaining({ code: 'already_exists' })
    )

    const a1 = seedArtifact(artifacts, { createdAt: 7_000 })
    org.setArtifactTags([a1], { set: [t1.id], by: 'id' }, 200)
    expect(org.listTags()).toEqual([expect.objectContaining({ id: t1.id, artifactCount: 1 })])

    const updated = org.updateTag(t1.id, { name: 'KPI', color: 'emerald' }, 300)
    expect(updated).toMatchObject({ name: 'KPI', color: 'emerald', artifactCount: 1 })

    expect(org.deleteTag(t1.id)).toBe(true)
    expect(org.deleteTag(t1.id)).toBe(false)
    expect(artifacts.getArtifact(a1)?.tagIds).toEqual([])
    expect(artifacts.getArtifact(a1)?.updatedAt).toBe(7_000)
  })

  it('supports batch folder/tag assignment by id or name, preserves updatedAt, and filters listArtifacts', () => {
    const { artifacts, org } = openTestStores()
    const clients = org.createFolder({ id: newArtifactId(), name: 'Clients', parentId: null, now: 100 })
    const acme = org.createFolder({ id: newArtifactId(), name: 'Acme', parentId: clients.id, now: 101 })

    const rootArt = seedArtifact(artifacts, { title: 'Root Item', createdAt: 1_000 })
    const clientArt = seedArtifact(artifacts, { title: 'Client Item', createdAt: 2_000 })
    const acmeArt = seedArtifact(artifacts, { title: 'Acme Board', kind: 'whiteboard', createdAt: 3_000 })
    const missingId = newArtifactId()

    const moved = org.setArtifactFolder([clientArt, missingId], clients.id)
    expect(moved).toEqual({ updated: [clientArt], missing: [missingId] })
    org.setArtifactFolder([acmeArt], acme.id)

    // Assign tags by name (auto-creates missing, reuses case-insensitively).
    const tagged1 = org.setArtifactTags([clientArt, acmeArt, missingId], { set: ['Dashboard', 'Q4'], by: 'name' }, 400)
    expect(tagged1.updated).toEqual([clientArt, acmeArt])
    expect(tagged1.missing).toEqual([missingId])
    expect(tagged1.tags.map((t) => t.name).sort()).toEqual(['Dashboard', 'Q4'])

    // Add + remove incrementally using mixed case.
    org.setArtifactTags([acmeArt], { add: ['dashboard', 'Approved'], remove: ['q4'], by: 'name' }, 500)

    const allTags = org.listTags()
    const dashId = allTags.find((t) => t.name === 'Dashboard')!.id
    const q4Id = allTags.find((t) => t.name === 'Q4')!.id
    const approvedId = allTags.find((t) => t.name === 'Approved')!.id

    // Tag IDs returned sorted alphabetically by tag name (`Approved`, `Dashboard`).
    expect(artifacts.getArtifact(acmeArt)).toMatchObject({
      folderId: acme.id,
      tagIds: [approvedId, dashId],
      updatedAt: 3_000,
      currentVersion: 1,
    })
    expect(artifacts.getArtifact(clientArt)).toMatchObject({
      folderId: clients.id,
      tagIds: [dashId, q4Id],
      updatedAt: 2_000,
    })

    // Reject unknown tag ID when `by: 'id'`.
    expect(() => org.setArtifactTags([rootArt], { add: [newArtifactId()], by: 'id' }, 600)).toThrow(
      expect.objectContaining({ code: 'not_found' })
    )

    // Reject exceeding MAX_TAGS_PER_ARTIFACT.
    const tooMany = Array.from({ length: MAX_TAGS_PER_ARTIFACT + 1 }, (_, i) => `t${i}`)
    expect(() => org.setArtifactTags([rootArt], { set: tooMany, by: 'name' }, 700)).toThrow(
      expect.objectContaining({ code: 'limit_reached' })
    )

    // Filtering in ArtifactStore.listArtifacts:
    expect(artifacts.listArtifacts({ folderId: null }).map((a) => a.id)).toEqual([rootArt])
    expect(artifacts.listArtifacts({ folderId: clients.id, includeSubfolders: false }).map((a) => a.id)).toEqual([
      clientArt,
    ])
    expect(artifacts.listArtifacts({ folderId: clients.id, includeSubfolders: true }).map((a) => a.id)).toEqual([
      acmeArt,
      clientArt,
    ])
    expect(artifacts.listArtifacts({ tagIds: [dashId] }).map((a) => a.id)).toEqual([acmeArt, clientArt])
    expect(artifacts.listArtifacts({ tagIds: [dashId, q4Id] }).map((a) => a.id)).toEqual([clientArt])
    expect(artifacts.listArtifacts({ folderId: clients.id, includeSubfolders: true, tagIds: [approvedId] }).map((a) => a.id)).toEqual([
      acmeArt,
    ])
  })
})
