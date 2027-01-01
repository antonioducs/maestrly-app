import { createElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Conversation, ProjectConversation, StandaloneConversation, WorkspaceGroup, WorkspaceWithConversations } from '../../src/preload'
import en from '../../src/shared/i18n/en/ui'
import ptBR from '../../src/shared/i18n/pt-BR/ui'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, values?: Record<string, unknown>) => (values ? `${key} ${JSON.stringify(values)}` : key),
    i18n: { language: 'en' },
  }),
  initReactI18next: { type: '3rdParty', init: () => undefined },
}))

import {
  cleanConversationDeleteError,
  collectVisibleConversationEntries,
  groupSelectionState,
  orderConversationsForDeletion,
  pruneConversationSelection,
  summarizeConversationsForDeletion,
  toggleConversationSelection,
  toggleGroupSelection,
  toggleSelectAllVisible,
  uniqueVisibleIds,
  type VisibleConversationEntry,
} from '../../src/renderer/components/sidebar/conversation-selection'
import { SelectionCheckbox } from '../../src/renderer/components/sidebar/SelectionCheckbox'
import { useConvRows, type SidebarRowSelection } from '../../src/renderer/components/sidebar/conv-rows'
import { useSidebarMenus } from '../../src/renderer/components/sidebar/use-sidebar-menus'
import type { MenuKit } from '../../src/renderer/components/sidebar/menu-kit'

const noop = () => undefined

function makeChat(id: string, patch: Partial<StandaloneConversation> = {}): StandaloneConversation {
  return {
    id,
    name: `Chat ${id}`,
    cwd: `/chats/${id}`,
    status: 'idle',
    createdAt: 1,
    archived: 0,
    pinnedAt: null,
    lastActivityAt: 0,
    scope: 'standalone',
    workspaceId: null,
    branch: null,
    mode: null,
    experience: 'standard',
    isMulti: 0,
    ...patch,
  } as StandaloneConversation
}

function makeProject(
  id: string,
  workspaceId = 'ws-1',
  patch: Partial<ProjectConversation> = {}
): ProjectConversation {
  return {
    id,
    name: `Conv ${id}`,
    cwd: `/repo/${workspaceId}/${id}`,
    status: 'idle',
    createdAt: 1,
    archived: 0,
    pinnedAt: null,
    lastActivityAt: 0,
    scope: 'project',
    workspaceId,
    branch: `feat/${id}`,
    mode: 'worktree',
    experience: 'standard',
    isMulti: 0,
    ...patch,
  } as ProjectConversation
}

function makeWorkspace(
  id: string,
  conversations: ProjectConversation[],
  patch: Partial<WorkspaceWithConversations> = {}
): WorkspaceWithConversations {
  return {
    id,
    name: `Workspace ${id}`,
    path: `/repos/${id}`,
    defaultBranch: 'main',
    collapsed: false,
    groupId: null,
    sortOrder: 0,
    archivedCount: 0,
    conversations,
    ...patch,
  } as WorkspaceWithConversations
}

describe('sidebar conversation selection logic', () => {
  const entries: VisibleConversationEntry[] = [
    { id: 'c1', instanceKey: 'pinned:c1' },
    { id: 'c1', instanceKey: 'tree:c1' },
    { id: 'c2', instanceKey: 'tree:c2' },
    { id: 'c3', instanceKey: 'tree:c3' },
    { id: 'c4', instanceKey: 'tree:c4' },
  ]

  it('toggles single items and updates anchorKey', () => {
    const first = toggleConversationSelection(new Set(), 'c2', {
      instanceKey: 'tree:c2',
      visibleEntries: entries,
      anchorKey: null,
    })
    expect([...first.selected]).toEqual(['c2'])
    expect(first.anchorKey).toBe('tree:c2')

    const second = toggleConversationSelection(first.selected, 'c2', {
      instanceKey: 'tree:c2',
      visibleEntries: entries,
      anchorKey: first.anchorKey,
    })
    expect([...second.selected]).toEqual([])
    expect(second.anchorKey).toBe('tree:c2')
  })

  it('extends Shift+click ranges forward and backward using instanceKey without pinned jumps', () => {
    // Anchor inside tree at tree:c1 (NOT pinned:c1) and Shift-click tree:c3.
    const start = toggleConversationSelection(new Set(), 'c1', {
      instanceKey: 'tree:c1',
      visibleEntries: entries,
      anchorKey: null,
    })
    const forward = toggleConversationSelection(start.selected, 'c3', {
      instanceKey: 'tree:c3',
      visibleEntries: entries,
      anchorKey: start.anchorKey,
      range: true,
    })
    expect([...forward.selected]).toEqual(['c1', 'c2', 'c3'])
    expect(forward.anchorKey).toBe('tree:c1')

    // Backward range from tree:c4 to tree:c2.
    const fromEnd = toggleConversationSelection(new Set(), 'c4', {
      instanceKey: 'tree:c4',
      visibleEntries: entries,
      anchorKey: null,
    })
    const backward = toggleConversationSelection(fromEnd.selected, 'c2', {
      instanceKey: 'tree:c2',
      visibleEntries: entries,
      anchorKey: fromEnd.anchorKey,
      range: true,
    })
    expect([...backward.selected].sort()).toEqual(['c2', 'c3', 'c4'])
  })

  it('deselects a Shift+click range when anchor is unchecked', () => {
    const initial = new Set(['c1', 'c2', 'c3', 'c4'])
    const uncheckedAnchor = toggleConversationSelection(initial, 'c2', {
      instanceKey: 'tree:c2',
      visibleEntries: entries,
      anchorKey: null,
    })
    const cleared = toggleConversationSelection(uncheckedAnchor.selected, 'c4', {
      instanceKey: 'tree:c4',
      visibleEntries: entries,
      anchorKey: uncheckedAnchor.anchorKey,
      range: true,
    })
    expect([...cleared.selected]).toEqual(['c1'])
  })

  it('toggles all visible items without losing hidden selections outside filter', () => {
    const selected = new Set(['hidden-1', 'v1'])
    const all = toggleSelectAllVisible(selected, ['v1', 'v2', 'v3'])
    expect([...all].sort()).toEqual(['hidden-1', 'v1', 'v2', 'v3'])

    const clearedVisible = toggleSelectAllVisible(all, ['v1', 'v2', 'v3'])
    expect([...clearedVisible]).toEqual(['hidden-1'])
  })

  it('computes tri-state group selection and toggles entire folders/workspaces', () => {
    expect(groupSelectionState(new Set(), [])).toBe('none')
    expect(groupSelectionState(new Set(), ['a', 'b'])).toBe('none')
    expect(groupSelectionState(new Set(['a']), ['a', 'b'])).toBe('some')
    expect(groupSelectionState(new Set(['a', 'b']), ['a', 'b'])).toBe('all')

    const checked = toggleGroupSelection(new Set(['a', 'other']), ['a', 'b'])
    expect([...checked].sort()).toEqual(['a', 'b', 'other'])

    const unchecked = toggleGroupSelection(checked, ['a', 'b'])
    expect([...unchecked]).toEqual(['other'])
  })

  it('prunes stale IDs while preserving Set identity when unchanged', () => {
    const current = new Set(['a', 'b'])
    const unchanged = pruneConversationSelection(current, new Set(['a', 'b', 'c']))
    expect(unchanged).toBe(current)

    const pruned = pruneConversationSelection(current, new Set(['b', 'c']))
    expect([...pruned]).toEqual(['b'])
  })

  it('orders dispatched workers and nested children before their Maestro root orchestrator', () => {
    const root = makeProject('root', 'ws-1', { experience: 'maestro' })
    const worker1 = makeProject('w1', 'ws-1', {
      dispatchOrigin: {
        sourceConversationId: 'root',
        sourceName: 'Root',
        rootConversationId: 'root',
        rootName: 'Root',
      },
    })
    const grandChild = makeProject('gc1', 'ws-1', {
      dispatchOrigin: {
        sourceConversationId: 'w1',
        sourceName: 'W1',
        rootConversationId: 'root',
        rootName: 'Root',
      },
    })
    const standalone = makeChat('chat-1')

    const ordered = orderConversationsForDeletion([root, standalone, worker1, grandChild])
    expect(ordered.map((c) => c.id)).toEqual(['gc1', 'w1', 'root', 'chat-1'])
  })

  it('handles self-referential or cyclic dispatchOrigin without infinite recursion', () => {
    const a = makeProject('a', 'ws-1', {
      dispatchOrigin: { sourceConversationId: 'b', sourceName: 'B', rootConversationId: 'a', rootName: 'A' },
    })
    const b = makeProject('b', 'ws-1', {
      dispatchOrigin: { sourceConversationId: 'a', sourceName: 'A', rootConversationId: 'a', rootName: 'A' },
    })
    const ordered = orderConversationsForDeletion([a, b])
    expect(ordered.map((c) => c.id)).toEqual(['a', 'b'])
  })

  it('summarizes worktree, local, standalone, multi-repo, and live running counts', () => {
    const list: Conversation[] = [
      makeChat('s1', { status: 'idle' }),
      makeProject('w1', 'ws-1', { mode: 'worktree', status: 'idle' }),
      makeProject('w2', 'ws-1', { mode: 'worktree', isMulti: 1, status: 'working' }),
      makeProject('l1', 'ws-1', { mode: 'local', status: 'idle' }),
    ]
    const summary = summarizeConversationsForDeletion(list, { s1: 'waiting', l1: 'asking' })
    expect(summary).toEqual({
      total: 4,
      worktreeCount: 2,
      localProjectCount: 1,
      standaloneCount: 1,
      runningCount: 3,
      multiRepoCount: 1,
    })
  })

  it('strips Electron IPC invoke wrapper prefixes from delete errors', () => {
    expect(
      cleanConversationDeleteError(new Error("Error invoking remote method 'conversation:delete': Error: Migration busy"))
    ).toBe('Migration busy')
    expect(cleanConversationDeleteError('Plain failure')).toBe('Plain failure')
  })

  it('collects visible entries matching sidebar Chats and Workspaces ordering and collapse rules', () => {
    const rootChat = makeChat('root-chat', { pinnedAt: null })
    const pinnedChat = makeChat('pinned-chat', { pinnedAt: 500 })
    const recentChat = makeChat('recent-chat', { pinnedAt: null })
    const orchestraMembers = new Map<string, readonly Conversation[]>([['root-chat', [makeProject('w1')]]])

    const chatEntries = collectVisibleConversationEntries({
      tab: 'chats',
      query: '',
      chats: [recentChat, pinnedChat, rootChat],
      workspaces: [],
      groups: [],
      collapsedFolders: {},
      orchestraMembers,
    })
    expect(chatEntries).toEqual([
      { id: 'pinned-chat', instanceKey: 'pinned:pinned-chat' },
      { id: 'root-chat', instanceKey: 'chat:root-chat' },
      { id: 'recent-chat', instanceKey: 'chat:recent-chat' },
    ])

    // Workspaces tab: pinned + expanded loose workspace + dispatch folder (collapsed vs expanded) + collapsed workspace skipped.
    const maestroRoot = makeProject('m-root', 'ws-open', { experience: 'maestro', createdAt: 1 })
    const maestroWorker = makeProject('m-worker', 'ws-open', {
      createdAt: 2,
      dispatchOrigin: {
        sourceConversationId: 'm-root',
        sourceName: 'Maestro',
        rootConversationId: 'm-root',
        rootName: 'Maestro',
      },
    })
    const pinnedConv = makeProject('p-conv', 'ws-open', { pinnedAt: 100, createdAt: 3 })
    const hiddenInCollapsedWs = makeProject('hidden-ws', 'ws-collapsed')
    const groupedConv = makeProject('grouped', 'ws-grouped')

    const workspaces: WorkspaceWithConversations[] = [
      makeWorkspace('ws-open', [maestroRoot, maestroWorker, pinnedConv]),
      makeWorkspace('ws-collapsed', [hiddenInCollapsedWs], { collapsed: true }),
      makeWorkspace('ws-grouped', [groupedConv], { groupId: 'g-1' }),
    ]
    const openGroups: WorkspaceGroup[] = [{ id: 'g-1', name: 'Group', collapsed: false, position: 0 }]

    const wsExpanded = collectVisibleConversationEntries({
      tab: 'workspaces',
      query: '',
      chats: [],
      workspaces,
      groups: openGroups,
      collapsedFolders: {},
      orchestraMembers: new Map(),
    })
    expect(wsExpanded).toEqual([
      { id: 'p-conv', instanceKey: 'pinned:p-conv' },
      { id: 'm-root', instanceKey: 'tree:m-root' },
      { id: 'm-worker', instanceKey: 'tree:m-worker' },
      { id: 'p-conv', instanceKey: 'tree:p-conv' },
      { id: 'grouped', instanceKey: 'tree:grouped' },
    ])
    expect(uniqueVisibleIds(wsExpanded)).toEqual(['p-conv', 'm-root', 'm-worker', 'grouped'])

    const wsFolderAndGroupCollapsed = collectVisibleConversationEntries({
      tab: 'workspaces',
      query: '',
      chats: [],
      workspaces,
      groups: [{ ...openGroups[0]!, collapsed: true }],
      collapsedFolders: { 'dispatch:m-root': true },
      orchestraMembers: new Map(),
    })
    expect(wsFolderAndGroupCollapsed).toEqual([
      { id: 'p-conv', instanceKey: 'pinned:p-conv' },
      { id: 'p-conv', instanceKey: 'tree:p-conv' },
    ])

    // Search expands collapsed workspaces and flattens results without pinned duplicates.
    const wsSearched = collectVisibleConversationEntries({
      tab: 'workspaces',
      query: 'hidden-ws',
      chats: [],
      workspaces,
      groups: openGroups,
      collapsedFolders: {},
      orchestraMembers: new Map(),
    })
    expect(wsSearched).toEqual([{ id: 'hidden-ws', instanceKey: 'tree:hidden-ws' }])
  })
})

describe('sidebar selection UI rendering & i18n', () => {
  beforeEach(() => {
    vi.stubGlobal('window', {
      api: { platformInfo: { openLabels: { files: 'Files' } } },
    })
  })
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  const kit: MenuKit = {
    Item: ({ children }: { children?: ReactNode }) => createElement('div', { role: 'menuitem' }, children),
    Separator: () => createElement('hr'),
    Sub: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
    SubTrigger: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
    SubContent: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  }

  it('renders SelectionCheckbox with accurate tri-state aria-checked', () => {
    expect(
      renderToStaticMarkup(createElement(SelectionCheckbox, { state: 'none', label: 'Pick', onToggle: noop }))
    ).toContain('aria-checked="false"')
    expect(
      renderToStaticMarkup(createElement(SelectionCheckbox, { state: 'some', label: 'Pick', onToggle: noop }))
    ).toContain('aria-checked="mixed"')
    expect(
      renderToStaticMarkup(createElement(SelectionCheckbox, { state: 'all', label: 'Pick', onToggle: noop }))
    ).toContain('aria-checked="true"')
  })

  it('renders checkboxes on conversation rows and Maestro dispatch folders in selection mode', () => {
    const root = makeProject('root', 'ws-1', { experience: 'maestro' })
    const worker = makeProject('worker', 'ws-1', {
      dispatchOrigin: {
        sourceConversationId: 'root',
        sourceName: 'Root',
        rootConversationId: 'root',
        rootName: 'Root',
      },
    })
    const selection: SidebarRowSelection = {
      active: true,
      canSelect: true,
      selectedIds: new Set(['worker']),
      onToggle: noop,
      onToggleGroup: noop,
    }

    function Harness() {
      const menus = useSidebarMenus({
        openTargets: { vscode: false },
        onOpenExternal: noop,
        groups: [],
        groupsEditable: true,
        startRename: noop,
        onPinConversation: noop,
        onOpenChatWindow: noop,
        onArchiveConversation: noop,
        onDeleteConversation: noop,
        onMigrateConversation: noop,
        moveTargetsOf: () => [],
        onMoveConversation: noop,
        onArchiveSiblings: noop,
        onDeleteSiblings: noop,
        onNewConversation: noop,
        onOpenProjectNotes: noop,
        onOpenProjectMemory: noop,
        onEditDefaultBranch: noop,
        onRemoveWorkspace: noop,
        moveWsToGroupMenu: noop,
        startRenameGroup: noop,
        onDeleteGroup: noop,
        newSiblingConversation: async () => undefined,
        canSelectConversations: true,
        selectedConversationIds: selection.selectedIds,
        onToggleSelectConversation: noop,
      })
      const { dispatchFolder } = useConvRows({
        statuses: {},
        attention: new Set(),
        activeId: null,
        pendingPlanIds: new Set(),
        openDecisionIds: new Set(),
        onSelect: noop,
        renaming: null,
        setRenaming: noop,
        renameValue: '',
        setRenameValue: noop,
        startRename: noop,
        commitRename: noop,
        creatingSiblings: new Set(),
        newSiblingConversation: async () => undefined,
        showQuickTooltip: noop,
        hideQuickTooltip: noop,
        menus,
        selection,
      })
      return createElement(
        'div',
        null,
        createElement('ul', null, dispatchFolder({ key: 'dispatch:root', rootId: 'root', rootName: 'Root' }, [root, worker])),
        createElement('div', { 'data-testid': 'menu-selected' }, menus.convMenuItems(worker, false, 'tree:worker', kit)),
        createElement('div', { 'data-testid': 'menu-unselected' }, menus.convMenuItems(root, false, 'tree:root', kit))
      )
    }

    const html = renderToStaticMarkup(createElement(Harness))
    // Folder checkbox is indeterminate because 1 of 2 members is checked.
    expect(html).toContain('data-testid="sidebar-dispatch-folder-checkbox"')
    expect(html).toContain('aria-checked="mixed"')
    // Checked worker row carries data-checked="true" and checkbox testid.
    expect(html).toContain('data-conv-id="worker" data-checked="true"')
    expect(html).toContain('data-testid="sidebar-conv-checkbox"')
    // Context menu exposes Select / Deselect labels.
    expect(html).toContain('sidebar.select.deselectItem')
    expect(html).toContain('sidebar.select.selectItem')
  })

  it('defines multi-select sidebar copy in both English and Brazilian Portuguese', () => {
    expect(en.sidebar.select.start).toBe('Select conversations')
    expect(ptBR.sidebar.select.start).toBe('Selecionar conversas')
    expect(en.sidebar.select.deleteDialog.confirm_other).toContain('{{count}}')
    expect(ptBR.sidebar.select.deleteDialog.confirm_other).toContain('{{count}}')
  })
})
