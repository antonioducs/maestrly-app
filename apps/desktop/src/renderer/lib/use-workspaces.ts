/** Manage local workspace and conversation mutations through named preload operations.
 * Reconcile persisted state after mutations while preserving mounted conversations and drawer state. */
import { useCallback, useRef, useState, type Dispatch, type SetStateAction } from 'react'
import { useStandaloneChats } from './use-standalone-chats'
import { hostApi } from './hosts/host-context'
import { i18n } from './i18n'
import type { Conversation, WorkspaceGroup, WorkspaceWithConversations } from '../../preload'
import { type HostId, LOCAL_HOST_ID } from '../../shared/host-key'
import type { OrchestraCloseRequest, OrchestraCloseResult } from '../../shared/orchestra'
import {
  cleanConversationDeleteError,
  orderConversationsForDeletion,
  type BulkDeleteProgress,
  type BulkDeleteResult,
} from '@/components/sidebar/conversation-selection'

type UseWorkspacesParams = {
  active: Conversation | null
  setActive: Dispatch<SetStateAction<Conversation | null>>
  forgetConvDrawerState: (id: string) => void
  hostId?: HostId
}

function reorderByIds<T extends { id: string }>(list: T[], ids: string[]): T[] {
  const rank = new Map(ids.map((id, i) => [id, i]))
  const known = list.filter((x) => rank.has(x.id)).sort((a, b) => rank.get(a.id)! - rank.get(b.id)!)
  const unknown = list.filter((x) => !rank.has(x.id))
  return [...known, ...unknown]
}

export function useWorkspaces({
  active,
  setActive,
  forgetConvDrawerState,
  hostId = LOCAL_HOST_ID,
}: UseWorkspacesParams) {
  const api = hostApi(hostId)
  const [workspaces, setWorkspaces] = useState<WorkspaceWithConversations[]>([])

  // Deletion removes the store row only after stopping the agent and removing its worktree and branch. Until then
  // every refresh (another deletion finishing, a workspace broadcast) would list the conversation again.
  const pendingDeletesRef = useRef<Set<string>>(new Set())
  const standalone = useStandaloneChats(hostId, pendingDeletesRef)

  const [groups, setGroups] = useState<WorkspaceGroup[]>([])
  const [showArchived, setShowArchived] = useState(false)

  const workspacesRef = useRef<WorkspaceWithConversations[]>([])
  workspacesRef.current = workspaces
  const groupsRef = useRef<WorkspaceGroup[]>([])
  groupsRef.current = groups
  const refreshRevisionRef = useRef(0)

  const refreshWorkspaces = useCallback(
    async (includeArchived = showArchived) => {
      const request = ++refreshRevisionRef.current
      const [stored, gs] = await Promise.all([
        api.listWorkspaces(includeArchived),
        api.listGroups(),
        standalone.refresh(includeArchived),
      ])
      const pending = pendingDeletesRef.current
      const list = pending.size
        ? stored.map((w) => ({ ...w, conversations: w.conversations.filter((c) => !pending.has(c.id)) }))
        : stored
      // A slower, earlier request must not overwrite a newer snapshot.
      if (request === refreshRevisionRef.current) {
        setWorkspaces(list)
        setGroups(gs)
      }
      return list
    },
    [showArchived, standalone.refresh, api]
  )

  /** Hide conversations while `run` deletes them; afterwards the store decides, so failures show them again. */
  const whileDeleting = useCallback(
    async (ids: string[], run: () => Promise<void>) => {
      for (const id of ids) pendingDeletesRef.current.add(id)
      const hidden = new Set(ids)
      setWorkspaces((wss) =>
        wss.map((w) => ({ ...w, conversations: w.conversations.filter((c) => !hidden.has(c.id)) }))
      )
      standalone.setConversations((chats) => chats.filter((chat) => !hidden.has(chat.id)))
      try {
        await run()
      } finally {
        // Release and refresh together: the new revision discards any refresh that read the rows before deletion.
        for (const id of ids) pendingDeletesRef.current.delete(id)
        await refreshWorkspaces()
      }
    },
    [refreshWorkspaces, standalone.setConversations]
  )

  const reconcileWorkspace = useCallback(
    async (workspaceId: string) => {
      const list = await refreshWorkspaces()
      return list.find((workspace) => workspace.id === workspaceId) ?? null
    },
    [refreshWorkspaces]
  )

  const handleRemoveWorkspace = useCallback(
    async (workspaceId: string) => {
      if (!confirm(i18n.t('ui:app.confirmRemoveWorkspace'))) return
      try {
        await api.removeWorkspace(workspaceId)
      } catch (e: any) {
        alert(String(e?.message ?? e).replace(/^Error invoking remote method '[^']*':\s*(Error:\s*)?/, ''))
        return
      }
      if (active?.workspaceId === workspaceId) setActive(null)
      await refreshWorkspaces()
    },
    [active, refreshWorkspaces, api]
  )

  const handleRename = useCallback(
    async (conv: Conversation, name: string) => {
      await api.renameConversation(conv.id, name)
      if (active?.id === conv.id) setActive({ ...active, name })
      await refreshWorkspaces()
    },
    [active, refreshWorkspaces, api]
  )

  const handleArchive = useCallback(
    async (conv: Conversation, archived: boolean) => {
      await api.archiveConversation(conv.id, archived)
      if (archived) {
        if (active?.id === conv.id) setActive(null)
        forgetConvDrawerState(conv.id)
      }
      await refreshWorkspaces()
    },
    [active, refreshWorkspaces, forgetConvDrawerState, api]
  )

  const handlePinConversation = useCallback(
    async (conv: Conversation, pinned: boolean) => {
      try {
        const pinnedAt = await api.setConversationPinned(conv.id, pinned)
        setWorkspaces((wss) =>
          wss.map((w) => ({
            ...w,
            conversations: w.conversations.map((c) => (c.id === conv.id ? { ...c, pinnedAt } : c)),
          }))
        )
        standalone.setConversations((chats) =>
          chats.map((chat) => (chat.id === conv.id ? { ...chat, pinnedAt } : chat))
        )
        setActive((current) => (current?.id === conv.id ? { ...current, pinnedAt } : current))
      } catch (e) {
        await refreshWorkspaces()
        throw e
      }
    },
    [refreshWorkspaces, api]
  )

  const handleDelete = useCallback(
    async (conv: Conversation) => {
      const msg =
        conv.scope === 'standalone'
          ? i18n.t('ui:app.confirmDeleteChat', { name: conv.name })
          : conv.mode === 'worktree'
            ? i18n.t('ui:app.confirmDeleteConvWorktree', { name: conv.name, cwd: conv.cwd, branch: conv.branch })
            : i18n.t('ui:app.confirmDeleteConvBranch', { name: conv.name, branch: conv.branch })
      if (!confirm(msg)) return

      if (active?.id === conv.id) setActive(null)
      forgetConvDrawerState(conv.id)
      await whileDeleting([conv.id], async () => {
        try {
          await api.deleteConversation(conv.id)
        } catch (error) {
          alert(String(error))
        }
      })
    },
    [active, whileDeleting, forgetConvDrawerState, api]
  )

  const handleArchiveSiblings = useCallback(
    async (members: Conversation[], archived: boolean) => {
      for (const conv of members) {
        await api.archiveConversation(conv.id, archived)
        if (archived) {
          if (active?.id === conv.id) setActive(null)
          forgetConvDrawerState(conv.id)
        }
      }
      await refreshWorkspaces()
    },
    [active, refreshWorkspaces, forgetConvDrawerState, api]
  )

  const handleDeleteSiblings = useCallback(
    async (members: Conversation[]) => {
      if (!members.length) return
      const msg = i18n.t('ui:app.confirmDeleteSiblings', { count: members.length })
      if (!confirm(msg)) return
      const ids = members.map((c) => c.id)
      if (active && ids.includes(active.id)) setActive(null)
      members.forEach((c) => forgetConvDrawerState(c.id))
      void whileDeleting(ids, async () => {
        // One failure must not keep the remaining siblings.
        const errors: string[] = []
        for (const conv of members) {
          try {
            await api.deleteConversation(conv.id)
          } catch (error) {
            errors.push(String(error))
          }
        }
        if (errors.length) alert(errors.join('\n'))
      })
    },
    [active, whileDeleting, forgetConvDrawerState, api]
  )

  /**
   * Bulk permanent deletion from sidebar multi-select: orders dispatched workers before their roots, deletes
   * sequentially so shared-worktree reference counting and git locks stay race-free, and reports per-item failures.
   */
  const handleDeleteConversations = useCallback(
    async (
      conversations: Conversation[],
      onProgress?: (progress: BulkDeleteProgress) => void
    ): Promise<BulkDeleteResult> => {
      if (conversations.length === 0) return { deletedIds: [], failed: [] }
      const ordered = orderConversationsForDeletion(conversations)
      const ids = ordered.map((c) => c.id)
      const idSet = new Set(ids)
      setActive((current) => (current && idSet.has(current.id) ? null : current))
      for (const conv of ordered) forgetConvDrawerState(conv.id)

      const deletedIds: string[] = []
      const failed: BulkDeleteResult['failed'] = []
      const total = ordered.length
      onProgress?.({ completed: 0, total })

      await whileDeleting(ids, async () => {
        for (let index = 0; index < ordered.length; index++) {
          const conv = ordered[index]!
          try {
            await api.deleteConversation(conv.id)
            deletedIds.push(conv.id)
          } catch (error) {
            failed.push({ id: conv.id, name: conv.name, error: cleanConversationDeleteError(error) })
          }
          onProgress?.({ completed: index + 1, total })
        }
      })

      return { deletedIds, failed }
    },
    [setActive, whileDeleting, forgetConvDrawerState, api]
  )

  /**
   * "Close group…": the host archives or deletes the orchestra (deepest members first, the root last) and says what it
   * closed. Deleting hides what is expected to go while it works, as the other deletes do; afterwards the lists are
   * read again and a conversation that closed is left, with its drawer state, like after an ordinary delete.
   */
  const handleCloseOrchestra = useCallback(
    async (request: OrchestraCloseRequest, expectedClosedIds: string[]): Promise<OrchestraCloseResult> => {
      let result: OrchestraCloseResult | null = null
      const run = async () => {
        result = await api.orchestraClose(request)
      }
      if (request.action === 'delete') await whileDeleting(expectedClosedIds, run)
      else {
        try {
          await run()
        } finally {
          await refreshWorkspaces()
        }
      }
      const done = result as OrchestraCloseResult | null
      if (!done) throw new Error('The host did not report the result.')
      const closed = new Set(done.closed)
      setActive((current) => (current && closed.has(current.id) ? null : current))
      for (const id of done.closed) forgetConvDrawerState(id)
      return done
    },
    [api, whileDeleting, refreshWorkspaces, setActive, forgetConvDrawerState]
  )

  const handleReorderWorkspaces = useCallback(
    (ids: string[]) => {
      setWorkspaces((wss) => reorderByIds(wss, ids))
      api.reorderWorkspaces(ids).catch(() => refreshWorkspaces())
    },
    [refreshWorkspaces, api]
  )
  const handleReorderConversations = useCallback(
    (workspaceId: string, ids: string[]) => {
      setWorkspaces((wss) =>
        wss.map((w) => (w.id === workspaceId ? { ...w, conversations: reorderByIds(w.conversations, ids) } : w))
      )
      api.reorderConversations(workspaceId, ids).catch(() => refreshWorkspaces())
    },
    [refreshWorkspaces, api]
  )

  const handleCreateGroup = useCallback(
    async (name: string): Promise<WorkspaceGroup> => {
      const g = await api.createGroup(name)
      setGroups((gs) => [...gs, g])
      return g
    },
    [api]
  )
  const handleRenameGroup = useCallback(
    (id: string, name: string) => {
      setGroups((gs) => gs.map((g) => (g.id === id ? { ...g, name } : g)))
      api.renameGroup(id, name).catch(() => refreshWorkspaces())
    },
    [refreshWorkspaces, api]
  )
  const handleDeleteGroup = useCallback(
    (id: string) => {
      setGroups((gs) => gs.filter((g) => g.id !== id))
      setWorkspaces((wss) => wss.map((w) => (w.groupId === id ? { ...w, groupId: null } : w)))
      api.deleteGroup(id).catch(() => refreshWorkspaces())
    },
    [refreshWorkspaces, api]
  )
  const handleReorderGroups = useCallback(
    (ids: string[]) => {
      setGroups((gs) => reorderByIds(gs, ids))
      api.reorderGroups(ids).catch(() => refreshWorkspaces())
    },
    [refreshWorkspaces, api]
  )
  const handleToggleGroupCollapsed = useCallback(
    (id: string) => {
      const next = !(groupsRef.current.find((g) => g.id === id)?.collapsed ?? false)
      setGroups((gs) => gs.map((g) => (g.id === id ? { ...g, collapsed: next } : g)))
      api.setGroupCollapsed(id, next) // Optimistic fire-and-forget update.
    },
    [api]
  )
  const handleMoveWorkspaceToGroup = useCallback(
    (wsId: string, groupId: string | null, flatIds: string[]) => {
      setWorkspaces((wss) => reorderByIds(wss, flatIds).map((w) => (w.id === wsId ? { ...w, groupId } : w)))
      api.moveWorkspaceToGroup(wsId, groupId, flatIds).catch(() => refreshWorkspaces())
    },
    [refreshWorkspaces, api]
  )
  const handleToggleWorkspaceCollapsed = useCallback(
    (id: string) => {
      const next = !(workspacesRef.current.find((w) => w.id === id)?.collapsed ?? false)
      setWorkspaces((wss) => wss.map((w) => (w.id === id ? { ...w, collapsed: next } : w)))
      api.setWorkspaceCollapsed(id, next) // Optimistic update.
    },
    [api]
  )

  return {
    workspaces,
    standaloneConversations: standalone.conversations,
    standaloneArchivedCount: standalone.archivedCount,
    handleReorderStandaloneConversations: async (ids: string[]) => {
      standalone.setConversations((chats) => reorderByIds(chats, ids))
      try {
        await api.reorderStandaloneConversations(ids)
      } catch {
        await refreshWorkspaces()
      }
    },
    groups,
    showArchived,
    setShowArchived,
    refreshWorkspaces,
    reconcileWorkspace,
    handleRemoveWorkspace,
    handleRename,
    handleArchive,
    handlePinConversation,
    handleDelete,
    handleArchiveSiblings,
    handleDeleteSiblings,
    handleDeleteConversations,
    handleCloseOrchestra,
    handleReorderWorkspaces,
    handleReorderConversations,
    handleCreateGroup,
    handleRenameGroup,
    handleDeleteGroup,
    handleReorderGroups,
    handleToggleGroupCollapsed,
    handleMoveWorkspaceToGroup,
    handleToggleWorkspaceCollapsed,
  }
}
