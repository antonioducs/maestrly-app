import { describe, expect, it } from 'vitest'
import {
  batchTagStates,
  canDropArtifacts,
  canDropFolder,
  folderBreadcrumb,
  folderDescendantIds,
  folderTreeOptions,
  isBrowsingMode,
  nearestSurvivingFolderId,
  pruneSelectedTags,
  TAG_COLOR_STYLES,
  visibleFolders,
} from '../../src/renderer/components/artifacts/artifacts-organization-view'
import { ALL_PROJECTS, centerBody, showToolbar, visibleArtifacts } from '../../src/renderer/components/artifacts/artifacts-view'
import {
  ARTIFACT_TAG_COLORS,
  type ArtifactFolderView,
  type ArtifactListItem,
  type ArtifactServerStatus,
  type ArtifactTagView,
  MAX_ARTIFACT_FOLDER_DEPTH,
} from '../../src/shared/artifacts'

function folder(id: string, name: string, overrides: Partial<ArtifactFolderView> = {}): ArtifactFolderView {
  return {
    id,
    name,
    parentId: null,
    path: name,
    depth: 1,
    directArtifactCount: 0,
    totalArtifactCount: 0,
    directSubfolderCount: 0,
    createdAt: 1,
    updatedAt: 1,
    server: null,
    ...overrides,
  }
}

function tag(id: string, name: string, overrides: Partial<ArtifactTagView> = {}): ArtifactTagView {
  return {
    id,
    name,
    color: 'blue',
    artifactCount: 0,
    createdAt: 1,
    updatedAt: 1,
    server: null,
    ...overrides,
  }
}

function item(id: string, overrides: Partial<ArtifactListItem> = {}): ArtifactListItem {
  return {
    id,
    title: `Title ${id}`,
    description: '',
    currentVersion: 1,
    versionCount: 1,
    visibility: 'private',
    createdAt: 1,
    updatedAt: 1,
    bot: null,
    elsewhere: false,
    server: null,
    conversation: null,
    project: { id: 'p1', name: 'Project' },
    storageBytes: 10,
    thumbnailVersion: null,
    unseenEvents: 0,
    pendingRequests: 0,
    openComments: 0,
    folderId: null,
    tags: [],
    ...overrides,
  }
}

const ready: ArtifactServerStatus = {
  state: 'ready',
  canOpen: true,
  canMove: true,
  canOrganize: true,
  artifactCount: 3,
  storageBytes: 30,
  quotaBytes: 100,
  problem: null,
}

describe('artifacts-organization-view pure helpers', () => {
  it('defines styles for every palette color', () => {
    for (const color of ARTIFACT_TAG_COLORS) {
      expect(TAG_COLOR_STYLES[color]).toMatchObject({
        bg: expect.any(String),
        text: expect.any(String),
        border: expect.any(String),
        dot: expect.any(String),
      })
    }
  })

  it('computes folder breadcrumbs, descendants, tree order, and nearest surviving ancestor', () => {
    const clients = folder('f1', 'Clients', { path: 'Clients', depth: 1 })
    const acme = folder('f2', 'Acme', { parentId: 'f1', path: 'Clients/Acme', depth: 2 })
    const q4 = folder('f3', 'Q4', { parentId: 'f2', path: 'Clients/Acme/Q4', depth: 3 })
    const product = folder('f4', 'Product', { path: 'Product', depth: 1 })
    const all = [q4, product, acme, clients]

    expect(folderBreadcrumb(all, null)).toEqual([])
    expect(folderBreadcrumb(all, 'f3').map((f) => f.id)).toEqual(['f1', 'f2', 'f3'])
    expect(folderBreadcrumb(all, 'missing')).toEqual([])

    expect([...folderDescendantIds(all, 'f1')].sort()).toEqual(['f1', 'f2', 'f3'])
    expect(visibleFolders(all, null, 'en').map((f) => f.name)).toEqual(['Clients', 'Product'])
    expect(visibleFolders(all, 'f1', 'en').map((f) => f.name)).toEqual(['Acme'])

    expect(folderTreeOptions(all, 'en').map((entry) => `${entry.depth}:${entry.folder.name}`)).toEqual([
      '0:Clients',
      '1:Acme',
      '2:Q4',
      '0:Product',
    ])

    // When Q4 is deleted, step up to Acme; when Acme + Q4 are deleted, step up to Clients; when all deleted, null.
    expect(nearestSurvivingFolderId([clients, acme, product], ['f1', 'f2', 'f3'])).toBe('f2')
    expect(nearestSurvivingFolderId([clients, product], ['f1', 'f2', 'f3'])).toBe('f1')
    expect(nearestSurvivingFolderId([product], ['f1', 'f2', 'f3'])).toBeNull()
  })

  it('distinguishes Drive browsing mode from recursive filter/search mode', () => {
    const clients = folder('f1', 'Clients', { path: 'Clients', depth: 1 })
    const acme = folder('f2', 'Acme', { parentId: 'f1', path: 'Clients/Acme', depth: 2 })
    const folders = [clients, acme]

    const dash = { id: 't1', name: 'dashboard', color: 'blue' as const }
    const q4 = { id: 't2', name: 'q4', color: 'violet' as const }
    const aRoot = item('a1', { title: 'Root Doc', folderId: null, tags: [dash], updatedAt: 10 })
    const aClient = item('a2', { title: 'Client Overview', folderId: 'f1', tags: [dash, q4], updatedAt: 20 })
    const aAcme = item('a3', { title: 'Acme Deck', folderId: 'f2', tags: [q4], updatedAt: 30 })
    const items = [aRoot, aClient, aAcme]

    expect(isBrowsingMode({ query: '', selectedTags: [], project: ALL_PROJECTS, newsOnly: false })).toBe(true)
    expect(isBrowsingMode({ query: '', selectedTags: ['dashboard'], project: ALL_PROJECTS, newsOnly: false })).toBe(false)

    // Browsing at root shows only unfiled artifacts (Drive style).
    expect(
      visibleArtifacts(items, { query: '', project: ALL_PROJECTS, sort: 'updated', locale: 'en', currentFolderId: null, folders, selectedTags: [] }).map(
        (x) => x.id
      )
    ).toEqual(['a1'])

    // Browsing inside Clients shows only direct children of Clients.
    expect(
      visibleArtifacts(items, { query: '', project: ALL_PROJECTS, sort: 'updated', locale: 'en', currentFolderId: 'f1', folders, selectedTags: [] }).map(
        (x) => x.id
      )
    ).toEqual(['a2'])

    // Filtering by tag from root searches recursively across all folders.
    expect(
      visibleArtifacts(items, {
        query: '',
        project: ALL_PROJECTS,
        sort: 'updated',
        locale: 'en',
        currentFolderId: null,
        folders,
        selectedTags: ['dashboard'],
      }).map((x) => x.id)
    ).toEqual(['a2', 'a1'])

    // Multi-tag filter uses AND semantics.
    expect(
      visibleArtifacts(items, {
        query: '',
        project: ALL_PROJECTS,
        sort: 'updated',
        locale: 'en',
        currentFolderId: null,
        folders,
        selectedTags: ['dashboard', 'q4'],
      }).map((x) => x.id)
    ).toEqual(['a2'])

    // Filtering inside Clients searches Clients + nested Acme (excludes Root Doc).
    expect(
      visibleArtifacts(items, {
        query: '',
        project: ALL_PROJECTS,
        sort: 'updated',
        locale: 'en',
        currentFolderId: 'f1',
        folders,
        selectedTags: ['q4'],
      }).map((x) => x.id)
    ).toEqual(['a3', 'a2'])

    // Query also matches tag names recursively.
    expect(
      visibleArtifacts(items, {
        query: 'DASHBOARD',
        project: ALL_PROJECTS,
        sort: 'updated',
        locale: 'en',
        currentFolderId: null,
        folders,
        selectedTags: [],
      }).map((x) => x.id)
    ).toEqual(['a2', 'a1'])
  })

  it('validates drag-and-drop targets for folders and artifacts', () => {
    const sA = { id: 'srv-a', name: 'Alpha' }
    const sB = { id: 'srv-b', name: 'Beta' }
    const f1 = folder('f1', 'Clients', { depth: 1, server: sA })
    const f2 = folder('f2', 'Acme', { parentId: 'f1', depth: 2, server: sA })
    const fOther = folder('f3', 'Other', { depth: 1, server: sA })
    const fBeta = folder('f4', 'BetaFolder', { depth: 1, server: sB })
    const deep = folder('fDeep', 'Deep', { depth: MAX_ARTIFACT_FOLDER_DEPTH, server: sA })
    const folders = [f1, f2, fOther, fBeta, deep]

    // Folder drop guards.
    expect(canDropFolder(folders, 'f1', 'f1')).toBe(false) // self
    expect(canDropFolder(folders, 'f1', 'f2')).toBe(false) // descendant
    expect(canDropFolder(folders, 'f2', 'f1')).toBe(false) // already in parent
    expect(canDropFolder(folders, 'f1', null)).toBe(false) // already at root
    expect(canDropFolder(folders, 'f2', null)).toBe(true) // move to root
    expect(canDropFolder(folders, 'f1', 'f3')).toBe(true) // valid sibling
    expect(canDropFolder(folders, 'f1', 'f4')).toBe(false) // different server
    expect(canDropFolder(folders, 'f1', 'fDeep')).toBe(false) // exceeds MAX_ARTIFACT_FOLDER_DEPTH

    // Artifact drop guards.
    const a1 = item('a1', { folderId: 'f1', server: sA })
    const a2 = item('a2', { folderId: null, server: sA })
    const aBeta = item('a3', { folderId: null, server: sB })
    const items = [a1, a2, aBeta]
    expect(canDropArtifacts(items, folders, ['a1'], 'f1')).toBe(false) // no-op
    expect(canDropArtifacts(items, folders, ['a1'], 'f2')).toBe(true)
    expect(canDropArtifacts(items, folders, ['a1'], null)).toBe(true)
    expect(canDropArtifacts(items, folders, ['a1'], 'f4')).toBe(false) // cross-server
    expect(canDropArtifacts(items, folders, ['a1', 'a3'], 'f2')).toBe(false) // mixed servers
  })

  it('computes batch tag states, prunes deleted tags, and handles empty-folder centerBody & showToolbar', () => {
    const t1 = tag('t1', 'dashboard')
    const t2 = tag('t2', 'q4')
    const a1 = item('a1', { tags: [{ id: 't1', name: 'dashboard', color: 'blue' }] })
    const a2 = item('a2', {
      tags: [
        { id: 't1', name: 'dashboard', color: 'blue' },
        { id: 't2', name: 'q4', color: 'violet' },
      ],
    })
    expect(batchTagStates([a1, a2], 't1')).toBe('all')
    expect(batchTagStates([a1, a2], 't2')).toBe('some')
    expect(batchTagStates([a1, a2], 't3')).toBe('none')

    expect(pruneSelectedTags(['dashboard', 'removed'], [t1, t2])).toEqual(['dashboard'])

    expect(
      centerBody({ loading: false, server: ready, listed: true, total: 3, visible: 0, visibleFolders: 0, inFolder: true, filtering: false })
    ).toEqual({ kind: 'empty-folder' })
    expect(
      centerBody({ loading: false, server: ready, listed: true, total: 0, visible: 0, visibleFolders: 2, inFolder: false, filtering: false })
    ).toEqual({ kind: 'grid' })
    expect(showToolbar(1, '', ALL_PROJECTS, false, { foldersCount: 1 })).toBe(true)
    expect(showToolbar(1, '', ALL_PROJECTS, false, { tagsCount: 1 })).toBe(true)
  })
})
