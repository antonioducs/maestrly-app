import type { Conversation, WorkspaceGroup, WorkspaceWithConversations } from '../../../preload'
import type { StandaloneConversation } from '../../../shared/conversation'
import type { AgentStatus } from '@/components/sidebar/StatusIcon'
import { buildConvTopNodes } from '@/components/sidebar/conv-top-nodes'
import { collectPinnedConversations } from '@/components/sidebar/pinned-conversations'
import { partitionStandaloneChats } from '@/lib/orchestra-roots'
import { filterStandaloneConversations } from '@/lib/standalone-conversations'

export interface VisibleConversationEntry {
  id: string
  instanceKey: string
}

export interface BulkDeleteProgress {
  completed: number
  total: number
}

export interface BulkDeleteFailure {
  id: string
  name: string
  error: string
}

export interface BulkDeleteResult {
  deletedIds: string[]
  failed: BulkDeleteFailure[]
}

export type GroupSelectionState = 'none' | 'some' | 'all'

export interface BulkDeleteSummary {
  total: number
  worktreeCount: number
  localProjectCount: number
  standaloneCount: number
  runningCount: number
  multiRepoCount: number
}

export function cleanConversationDeleteError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error ?? '')
  return raw.replace(/^Error invoking remote method '[^']*':\s*(Error:\s*)?/, '').trim() || 'Unknown error'
}

/**
 * Toggles one conversation in a multi-selection, or extends a Shift-click range from `anchorKey` to `instanceKey` in
 * visual `visibleEntries` order. Tracking `instanceKey` prevents range jumps when a pinned conversation appears both in
 * the Pinned section and inside its workspace tree.
 */
export function toggleConversationSelection(
  selected: ReadonlySet<string>,
  id: string,
  options: {
    instanceKey: string
    visibleEntries: readonly VisibleConversationEntry[]
    anchorKey: string | null
    range?: boolean
  }
): { selected: Set<string>; anchorKey: string } {
  const next = new Set(selected)
  if (options.range && options.anchorKey && options.anchorKey !== options.instanceKey) {
    const start = options.visibleEntries.findIndex((entry) => entry.instanceKey === options.anchorKey)
    const end = options.visibleEntries.findIndex((entry) => entry.instanceKey === options.instanceKey)
    if (start !== -1 && end !== -1) {
      const anchorEntry = options.visibleEntries[start]!
      const add = selected.has(anchorEntry.id)
      const [from, to] = start <= end ? [start, end] : [end, start]
      for (let index = from; index <= to; index++) {
        const entry = options.visibleEntries[index]!
        if (add) next.add(entry.id)
        else next.delete(entry.id)
      }
      return { selected: next, anchorKey: options.anchorKey }
    }
  }
  if (next.has(id)) next.delete(id)
  else next.add(id)
  return { selected: next, anchorKey: options.instanceKey }
}

/** Selects every visible conversation, or deselects all visible ones when every visible conversation is selected. */
export function toggleSelectAllVisible(selected: ReadonlySet<string>, visibleIds: readonly string[]): Set<string> {
  const next = new Set(selected)
  const allVisible = visibleIds.length > 0 && visibleIds.every((id) => next.has(id))
  for (const id of visibleIds) {
    if (allVisible) next.delete(id)
    else next.add(id)
  }
  return next
}

export function groupSelectionState(
  selected: ReadonlySet<string>,
  memberIds: readonly string[]
): GroupSelectionState {
  if (memberIds.length === 0) return 'none'
  let count = 0
  for (const id of memberIds) if (selected.has(id)) count += 1
  if (count === 0) return 'none'
  if (count === memberIds.length) return 'all'
  return 'some'
}

/** Checks every conversation in a folder/workspace, or unchecks them all when every member is already selected. */
export function toggleGroupSelection(selected: ReadonlySet<string>, memberIds: readonly string[]): Set<string> {
  if (memberIds.length === 0) return new Set(selected)
  const next = new Set(selected)
  const allSelected = memberIds.every((id) => next.has(id))
  for (const id of memberIds) {
    if (allSelected) next.delete(id)
    else next.add(id)
  }
  return next
}

/** Drops selected IDs that are no longer listed, preserving reference identity when nothing changed. */
export function pruneConversationSelection(
  selected: ReadonlySet<string>,
  existingIds: ReadonlySet<string>
): ReadonlySet<string> {
  if (selected.size === 0) return selected
  let changed = false
  for (const id of selected) {
    if (!existingIds.has(id)) {
      changed = true
      break
    }
  }
  if (!changed) return selected
  const next = new Set<string>()
  for (const id of selected) if (existingIds.has(id)) next.add(id)
  return next
}

/**
 * Orders conversations so dispatched child/worker conversations are stopped and deleted before their source or root
 * orchestrator conversations. Unrelated conversations keep their input order.
 */
export function orderConversationsForDeletion<T extends Pick<Conversation, 'id' | 'dispatchOrigin'>>(
  conversations: readonly T[]
): T[] {
  const byId = new Map<string, T>()
  const indexById = new Map<string, number>()
  conversations.forEach((conversation, index) => {
    byId.set(conversation.id, conversation)
    indexById.set(conversation.id, index)
  })

  const depthCache = new Map<string, number>()
  const depthOf = (conversation: T): number => {
    const cached = depthCache.get(conversation.id)
    if (cached !== undefined) return cached
    let depth = 0
    const seen = new Set<string>([conversation.id])
    let current: T | undefined = conversation
    while (current?.dispatchOrigin) {
      const parentId = current.dispatchOrigin.sourceConversationId
      if (!parentId || parentId === current.id || seen.has(parentId)) break
      seen.add(parentId)
      depth += 1
      const parent = byId.get(parentId)
      if (!parent) {
        // Still derived from an unselected root/parent: delete before roots in this batch.
        break
      }
      current = parent
    }
    depthCache.set(conversation.id, depth)
    return depth
  }

  return conversations.slice().sort((a, b) => {
    const diff = depthOf(b) - depthOf(a)
    if (diff !== 0) return diff
    return (indexById.get(a.id) ?? 0) - (indexById.get(b.id) ?? 0)
  })
}

export function isConversationRunningStatus(status: AgentStatus): boolean {
  return status === 'working' || status === 'waiting' || status === 'asking'
}

export function summarizeConversationsForDeletion(
  conversations: readonly Conversation[],
  statuses: Readonly<Record<string, AgentStatus | undefined>>
): BulkDeleteSummary {
  let worktreeCount = 0
  let localProjectCount = 0
  let standaloneCount = 0
  let runningCount = 0
  let multiRepoCount = 0

  for (const conv of conversations) {
    if (conv.scope === 'standalone') {
      standaloneCount += 1
    } else if (conv.mode === 'worktree') {
      worktreeCount += 1
      if (conv.isMulti) multiRepoCount += 1
    } else {
      localProjectCount += 1
    }
    const liveStatus = statuses[conv.id] ?? conv.status
    if (isConversationRunningStatus(liveStatus)) runningCount += 1
  }

  return {
    total: conversations.length,
    worktreeCount,
    localProjectCount,
    standaloneCount,
    runningCount,
    multiRepoCount,
  }
}

export function uniqueVisibleIds(entries: readonly VisibleConversationEntry[]): string[] {
  const seen = new Set<string>()
  const ids: string[] = []
  for (const entry of entries) {
    if (seen.has(entry.id)) continue
    seen.add(entry.id)
    ids.push(entry.id)
  }
  return ids
}

function filterWorkspacesForSidebar(
  workspaces: readonly WorkspaceWithConversations[],
  q: string
): WorkspaceWithConversations[] {
  if (!q) return [...workspaces]
  return workspaces
    .map((ws) => ({
      ...ws,
      conversations: ws.conversations.filter(
        (c) => c.name.toLowerCase().includes(q) || (c.branch ?? '').toLowerCase().includes(q)
      ),
    }))
    .filter((ws) => ws.conversations.length > 0 || ws.name.toLowerCase().includes(q))
}

/**
 * Collects currently rendered conversation rows in top-to-bottom visual order for the active sidebar tab (`chats` or
 * `workspaces`), matching Sidebar rendering rules for search filters, pinned sections, collapsed groups/workspaces, and
 * collapsed shared/dispatch folders.
 */
export function collectVisibleConversationEntries(params: {
  tab: 'chats' | 'workspaces'
  query: string
  chats: readonly StandaloneConversation[]
  workspaces: readonly WorkspaceWithConversations[]
  groups: readonly WorkspaceGroup[]
  collapsedFolders: Readonly<Record<string, boolean>>
  orchestraMembers: ReadonlyMap<string, readonly Conversation[]>
}): VisibleConversationEntry[] {
  const q = params.query.trim().toLowerCase()
  const entries: VisibleConversationEntry[] = []

  if (params.tab === 'chats') {
    if (!q) {
      const pinnedChats = params.chats
        .filter((chat) => chat.pinnedAt !== null && chat.archived !== 1)
        .sort((a, b) => (b.pinnedAt ?? 0) - (a.pinnedAt ?? 0))
      for (const chat of pinnedChats) entries.push({ id: chat.id, instanceKey: `pinned:${chat.id}` })

      const unpinned = params.chats.filter((chat) => chat.pinnedAt === null)
      const { inProgress, recent } = partitionStandaloneChats(unpinned, params.orchestraMembers)
      for (const chat of inProgress) entries.push({ id: chat.id, instanceKey: `chat:${chat.id}` })
      for (const chat of recent) entries.push({ id: chat.id, instanceKey: `chat:${chat.id}` })
      return entries
    }

    const filteredChats = filterStandaloneConversations([...params.chats], q)
    for (const chat of filteredChats) entries.push({ id: chat.id, instanceKey: `chat:${chat.id}` })
    return entries
  }

  // Workspaces tab
  if (q) {
    const filteredWorkspaces = filterWorkspacesForSidebar(params.workspaces, q)
    for (const ws of filteredWorkspaces) {
      for (const conv of ws.conversations) entries.push({ id: conv.id, instanceKey: `tree:${conv.id}` })
    }
    return entries
  }

  const pinned = collectPinnedConversations([...params.workspaces])
  for (const item of pinned) entries.push({ id: item.conversation.id, instanceKey: `pinned:${item.conversation.id}` })

  const byGroup = new Map<string, WorkspaceWithConversations[]>()
  for (const group of params.groups) byGroup.set(group.id, [])
  const loose: WorkspaceWithConversations[] = []
  for (const ws of params.workspaces) {
    if (ws.groupId && byGroup.has(ws.groupId)) byGroup.get(ws.groupId)!.push(ws)
    else loose.push(ws)
  }

  const pushWorkspace = (ws: WorkspaceWithConversations) => {
    if (ws.collapsed) return
    for (const node of buildConvTopNodes(ws.conversations)) {
      if (node.kind === 'conv') {
        entries.push({ id: node.conv.id, instanceKey: `tree:${node.conv.id}` })
      } else if (node.kind === 'group') {
        if (params.collapsedFolders[node.info.key]) continue
        for (const member of node.members) entries.push({ id: member.id, instanceKey: `tree:${member.id}` })
      } else {
        if (params.collapsedFolders[`dispatch:${node.info.rootId}`]) continue
        for (const member of node.members) entries.push({ id: member.id, instanceKey: `tree:${member.id}` })
      }
    }
  }

  for (const ws of loose) pushWorkspace(ws)
  for (const group of params.groups) {
    if (group.collapsed) continue
    for (const ws of byGroup.get(group.id) ?? []) pushWorkspace(ws)
  }

  return entries
}
