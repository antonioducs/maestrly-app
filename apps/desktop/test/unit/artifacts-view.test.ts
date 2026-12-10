import type { FleetTranscriptItem } from '@maestrly/bot-fleet-protocol'
import { fleetActivitySegments } from '../../src/renderer/lib/agent-activity'
import { describe, expect, it } from 'vitest'
import {
  ALL_PROJECTS,
  artifactSource,
  arrivals,
  centerBody,
  deletionSummary,
  hasNews,
  matchesProject,
  nearQuota,
  nextFocusAfterDelete,
  projectFilter,
  projectOptions,
  pruneSelection,
  STANDALONE,
  showToolbar,
  toggleSelectAllVisible,
  toggleSelection,
  visibleArtifacts,
} from '../../src/renderer/components/artifacts/artifacts-view'
import type { ArtifactListItem, ArtifactServerStatus } from '../../src/shared/artifacts'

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
    project: { id: 'p1', name: 'Zeta' },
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
  artifactCount: 1,
  storageBytes: 10,
  quotaBytes: 100,
  problem: null,
}

describe('artifacts center view', () => {
  it('filters by project, standalone conversations, and search over title and description', () => {
    const items = [
      item('a', { title: 'Token dashboard' }),
      item('b', { project: { id: 'p2', name: 'Alpha' }, description: 'Sign-in prototype' }),
      item('c', { project: null, title: 'Latency chart' }),
    ]
    expect(matchesProject(items[2]!, STANDALONE)).toBe(true)
    expect(matchesProject(items[0]!, projectFilter('p2'))).toBe(false)
    const view = (query: string, project = ALL_PROJECTS) =>
      visibleArtifacts(items, { query, project, sort: 'title', locale: 'en' }).map((entry) => entry.id)
    expect(view('')).toEqual(['c', 'b', 'a'])
    expect(view('SIGN-IN')).toEqual(['b'])
    expect(view('', projectFilter('p1'))).toEqual(['a'])
    expect(view('', STANDALONE)).toEqual(['c'])
    expect(view('token', projectFilter('p2'))).toEqual([])
  })

  it('sorts by update, creation, title and storage', () => {
    const items = [
      item('a', { title: 'b', updatedAt: 3, createdAt: 1, storageBytes: 5 }),
      item('b', { title: 'a', updatedAt: 1, createdAt: 3, storageBytes: 50 }),
      item('c', { title: 'c', updatedAt: 2, createdAt: 2, storageBytes: 20 }),
    ]
    const sorted = (sort: 'updated' | 'created' | 'title' | 'size') =>
      visibleArtifacts(items, { query: '', project: ALL_PROJECTS, sort, locale: 'en' }).map((entry) => entry.id)
    expect(sorted('updated')).toEqual(['a', 'c', 'b'])
    expect(sorted('created')).toEqual(['b', 'c', 'a'])
    expect(sorted('title')).toEqual(['b', 'a', 'c'])
    expect(sorted('size')).toEqual(['b', 'c', 'a'])
  })

  it('offers every project by name, a removed one last, then standalone conversations', () => {
    const options = projectOptions(
      [
        item('a'),
        item('b', { project: { id: 'p2', name: 'Alpha' } }),
        item('c', { project: { id: 'gone', name: null } }),
        item('d', { project: null }),
        item('e'),
      ],
      'en'
    )
    expect(options.map((option) => [option.value, option.name, option.count])).toEqual([
      ['all', null, 5],
      ['project:p2', 'Alpha', 1],
      ['project:p1', 'Zeta', 2],
      ['project:gone', null, 1],
      ['standalone', null, 1],
    ])
    expect(projectOptions([item('a')], 'en').some((option) => option.kind === 'standalone')).toBe(false)
  })

  it('shows search and filters only for a list worth searching, or while they are in use', () => {
    expect(showToolbar(3, '', ALL_PROJECTS)).toBe(false)
    expect(showToolbar(4, '', ALL_PROJECTS)).toBe(true)
    expect(showToolbar(1, 'x', ALL_PROJECTS)).toBe(true)
    expect(showToolbar(1, '', STANDALONE)).toBe(true)
    expect(showToolbar(1, '', ALL_PROJECTS, true)).toBe(true)
  })

  it('filters to artifacts with unseen activity, keeping the open one after it is seen', () => {
    const items = [item('a', { unseenEvents: 2 }), item('b'), item('c', { unseenEvents: 1, project: null })]
    expect(hasNews(items[0]!)).toBe(true)
    expect(hasNews(items[1]!)).toBe(false)
    const view = (options: { newsOnly?: boolean; keep?: string | null; project?: string }) =>
      visibleArtifacts(items, { query: '', project: ALL_PROJECTS, sort: 'title', locale: 'en', ...options }).map(
        (entry) => entry.id
      )
    expect(view({})).toEqual(['a', 'b', 'c'])
    expect(view({ newsOnly: true })).toEqual(['a', 'c'])
    expect(view({ newsOnly: true, project: STANDALONE })).toEqual(['c'])
    expect(view({ newsOnly: true, keep: 'b' })).toEqual(['a', 'b', 'c'])
    expect(view({ keep: 'b' })).toEqual(['a', 'b', 'c'])
  })

  it('warns near the storage limit of the bot server', () => {
    expect(nearQuota({ ...ready, storageBytes: 89 })).toBe(false)
    expect(nearQuota({ ...ready, storageBytes: 90 })).toBe(true)
    expect(nearQuota({ state: 'off', canMove: true })).toBe(false)
    expect(nearQuota(null)).toBe(false)
  })

  it('explains every state of the bot server instead of claiming there are no artifacts', () => {
    const body = (input: Partial<Parameters<typeof centerBody>[0]>) =>
      centerBody({ loading: false, server: ready, listed: true, total: 0, visible: 0, ...input })
    expect(body({ loading: true })).toEqual({ kind: 'loading' })
    const reasons: [ArtifactServerStatus | null, string][] = [
      [{ state: 'absent' }, 'absent'],
      [{ state: 'unsupported' }, 'unsupported'],
      [{ state: 'unreachable' }, 'unreachable'],
      [{ state: 'off', canMove: true }, 'off'],
      [{ ...ready, problem: 'port_in_use' }, 'problem'],
      [null, 'unreachable'],
    ]
    for (const [server, reason] of reasons)
      expect(body({ server, listed: false }), reason).toEqual({ kind: 'unavailable', reason })
    // A ready server that could not list says so, rather than "no artifacts".
    expect(body({ listed: false })).toEqual({ kind: 'unavailable', reason: 'unreachable' })
    expect(body({})).toEqual({ kind: 'empty' })
    expect(body({ total: 2, visible: 0 })).toEqual({ kind: 'no-match' })
    expect(body({ total: 2, visible: 2 })).toEqual({ kind: 'grid' })
  })

  it('marks artifacts that appear and artifacts that gain a version', () => {
    const before = [item('a'), item('b', { currentVersion: 2 })]
    const after = [item('a'), item('b', { currentVersion: 3 }), item('c')]
    expect([...arrivals(before, after)]).toEqual([
      ['b', 'version'],
      ['c', 'artifact'],
    ])
    expect(arrivals(after, before).size).toBe(0)
  })

  it('toggles single items and Shift-click ranges in visible order', () => {
    const visibleIds = ['a', 'b', 'c', 'd', 'e']
    const first = toggleSelection(new Set(), 'b', { visibleIds, anchorId: null })
    expect([...first.selected]).toEqual(['b'])
    expect(first.anchorId).toBe('b')

    const extended = toggleSelection(first.selected, 'd', { visibleIds, anchorId: first.anchorId, range: true })
    expect([...extended.selected]).toEqual(['b', 'c', 'd'])
    expect(extended.anchorId).toBe('b')

    // Reverse range from a deselected anchor clears the span.
    const deselected = toggleSelection(extended.selected, 'd', { visibleIds, anchorId: extended.anchorId })
    expect([...deselected.selected]).toEqual(['b', 'c'])
    const clearedRange = toggleSelection(deselected.selected, 'b', {
      visibleIds,
      anchorId: deselected.anchorId,
      range: true,
    })
    expect([...clearedRange.selected]).toEqual([])
  })

  it('selects and clears only visible items while keeping off-filter selections intact', () => {
    const initial = new Set(['hidden'])
    const selected = toggleSelectAllVisible(initial, ['a', 'b'])
    expect([...selected]).toEqual(['hidden', 'a', 'b'])
    const cleared = toggleSelectAllVisible(selected, ['a', 'b'])
    expect([...cleared]).toEqual(['hidden'])
    expect([...toggleSelectAllVisible(initial, [])]).toEqual(['hidden'])
  })

  it('prunes deleted IDs without churning reference identity when nothing changed', () => {
    const selected = new Set(['a', 'b'])
    expect(pruneSelection(selected, [item('a'), item('b'), item('c')])).toBe(selected)
    expect([...pruneSelection(selected, [item('b'), item('c')])]).toEqual(['b'])
  })

  it('picks the closest surviving neighbor to focus after single or batch deletion', () => {
    const visibleIds = ['a', 'b', 'c', 'd', 'e']
    expect(nextFocusAfterDelete(visibleIds, new Set(['c']), 'c')).toBe('d')
    expect(nextFocusAfterDelete(visibleIds, new Set(['e']), 'e')).toBe('d')
    expect(nextFocusAfterDelete(visibleIds, new Set(['b', 'c', 'd']), 'c')).toBe('e')
    expect(nextFocusAfterDelete(visibleIds, new Set(['c', 'd', 'e']), 'd')).toBe('b')
    expect(nextFocusAfterDelete(visibleIds, new Set(visibleIds), 'a')).toBeNull()
    expect(nextFocusAfterDelete([], new Set(['a']))).toBeNull()
  })

  it('summarizes versions, storage, and shared artifacts for batch deletion', () => {
    const summary = deletionSummary([
      item('a', { versionCount: 3, storageBytes: 120, visibility: 'private' }),
      item('b', { versionCount: 2, storageBytes: 80, visibility: 'link' }),
      item('c', { versionCount: 1, storageBytes: 50, visibility: 'people' }),
    ])
    expect(summary.count).toBe(3)
    expect(summary.totalVersions).toBe(6)
    expect(summary.totalBytes).toBe(250)
    expect(summary.shared.map((entry) => entry.id)).toEqual(['b', 'c'])
  })
})

describe('artifact sources', () => {
  it('labels bots and other computers, and nothing else', () => {
    expect(artifactSource(item('a'))).toBe('own')
    expect(artifactSource(item('a', { elsewhere: true }))).toBe('elsewhere')
    expect(artifactSource(item('a', { bot: { id: 'bot', name: null }, elsewhere: true }))).toBe('bot')
  })
})

it('keeps normalized artifact tool results outside compact bot activity', () => {
  for (const name of ['artifact_create', 'mcp__maestrly__artifact_update']) {
    const artifact: FleetTranscriptItem = {
      kind: 'tool',
      id: 'm1:0',
      at: '2026-09-30T12:00:00Z',
      name,
      target: null,
      state: 'done',
      output: '{"id":"page","title":"Page","version":1}',
      images: [],
    }
    const following: FleetTranscriptItem = { ...artifact, id: 'm1:1', name: 'bash', output: null }
    const segments = fleetActivitySegments([artifact, following], { working: false })
    expect(segments.some((segment) => segment.kind === 'item' && segment.item.id === artifact.id)).toBe(true)
    expect(
      segments
        .filter((segment) => segment.kind === 'activity')
        .flatMap((segment) => segment.steps)
        .some((step) => step.id === artifact.id)
    ).toBe(false)
  }
})
