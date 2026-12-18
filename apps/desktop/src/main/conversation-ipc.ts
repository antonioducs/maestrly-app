import { z } from 'zod'
import { createStandaloneConversation } from './standalone-conversation-service'
import { publicCreateConversationSchema } from '../shared/local-conversation'
import type { ConversationExperience } from '../shared/conversation-experience'
import { isDrawerTab } from '../shared/tool-tabs'
import { getConversationBranchInfo } from './conversation-branch-service'
import { assertConversationMigrationMutationAllowed } from './conversation-migration/store'
import * as floatingManager from './floating-manager'
import { serverComputers } from './remote-host/server/computers-registry'
import * as popupManager from './popup-manager'
import { disposeConversation } from './drawer-manager'
import type { IpcRegistrar } from './ipc-registrar'
import { unwatchNotes } from './notes/notes-service'
import { clearPlan } from './plan-broker'
import { unwatchConversation } from './selection-bridge'
import {
  clearConversationAttention,
  countOtherActiveConversationsInCwd,
  getConversation,
  listConversationAttention,
  listConversations,
  listStandaloneConversations,
  setStandaloneConversationOrder,
  patchConvUiPrefs,
  setConversationOrder,
  setConversationPinned,
} from './store'
import { stopConversationProcesses } from './process-ownership/conversation-processes'
import {
  createConversation,
  createSiblingConversation,
  deleteConversation,
  type DeleteConversationOptions,
  renameConversation,
  setConversationArchived,
} from './workspace-service'

export interface ConversationIpcDeps {
  stopChat: (id: string) => void | Promise<void>
  resumeBackgroundCompaction?: (id: string) => void
  /** Tells every window, on this computer and connected ones, that the conversation's attention mark changed. */
  emitAttention?: (conversationId: string, attention: boolean) => void
  /** Notifies host attention sync when a conversation is seen, even without a DB attention mark. */
  onAttentionSeen?: (conversationId: string) => void
}

/** Archive or restore a conversation, as the conversation list does. */
export async function archiveConversation(
  deps: ConversationIpcDeps,
  id: string,
  archived: boolean,
  assertCurrent?: () => void
): Promise<void> {
  assertConversationMigrationMutationAllowed(id, archived ? 'Archive conversation' : 'Unarchive conversation')
  if (archived) {
    // Stop streams and invalidate late callbacks before destroying views. stopChat retires active
    // official sessions; preserve completed sessions because archive is reversible. What its terminals and commands
    // left running ends too: after a restart nothing could tell it belonged to this conversation.
    clearPlan(id)
    await deps.stopChat(id)
    await stopConversationProcesses(id)
    // On a workspaces host its computer goes back at once, before the windows it presents.
    await serverComputers()?.close(id)
    floatingManager.disposeConversation(id) // close floating windows before destroying views
    popupManager.disposeConversation(id) // clear popup state before destroying views (#328)
    disposeConversation(id)
    cleanupSharedWatchers(id) // #322: release shared watchers only when no active sibling needs them
  }
  assertCurrent?.()
  setConversationArchived(id, archived)
  if (archived) {
    if (clearConversationAttention(id)) deps.emitAttention?.(id, false)
  }
  if (!archived) deps.resumeBackgroundCompaction?.(id)
}

export function registerConversationIpc(reg: IpcRegistrar, deps: ConversationIpcDeps): void {
  reg.mhandle('conversation:create-standalone', (_e, payload: unknown) => createStandaloneConversation(payload))
  reg.handle('conversation:list-standalone', (_e, includeArchived: unknown = false) =>
    listStandaloneConversations(z.boolean().parse(includeArchived))
  )
  reg.mhandle('conversation:reorder-standalone', (_e, ids: unknown) =>
    setStandaloneConversationOrder(z.array(z.string().uuid()).parse(ids))
  )
  reg.mhandle('conversation:create', (_e, payload: unknown) => {
    const parsed = publicCreateConversationSchema.safeParse(payload)
    if (!parsed.success) throw new Error('Invalid payload for creating a worktree conversation.')
    if (parsed.data.repos && parsed.data.repos[0]?.workspaceId !== parsed.data.workspaceId) {
      throw new Error('The primary workspace must match the first repository.')
    }
    return createConversation(parsed.data)
  })
  // #322: Attach a sibling to the same worktree/branch of an unbound conversation. Renderer supplies only
  // sourceConversationId; main derives cwd/branch and validates eligibility without exposing raw attach.
  reg.mhandle(
    'conversation:createSibling',
    (_e, args: { sourceConversationId: string; experience?: ConversationExperience }) => {
      assertConversationMigrationMutationAllowed(args.sourceConversationId, 'Create sibling conversation')
      if (args.experience !== undefined && args.experience !== 'standard' && args.experience !== 'maestro') {
        throw new Error('Invalid conversation experience.')
      }
      return createSiblingConversation(args.sourceConversationId, { experience: args.experience })
    }
  )
  // Conversations started from another conversation: journal status and retry of a failed first turn.
  reg.handle('conversation-dispatch:status', async (_e, conversationId: unknown) => {
    if (typeof conversationId !== 'string' || !conversationId) return null
    const { getConversationDispatchService } = await import('./conversation-dispatch-service')
    return (await getConversationDispatchService()).status(conversationId)
  })
  reg.mhandle('conversation-dispatch:retry', async (_e, conversationId: unknown) => {
    if (typeof conversationId !== 'string' || !conversationId) return { ok: false, error: 'invalid-input' }
    const { getConversationDispatchService } = await import('./conversation-dispatch-service')
    return (await getConversationDispatchService()).retryStart(conversationId)
  })
  reg.handle('conversation:list', (_e, workspaceId: string) => listConversations(workspaceId))
  reg.handle('conversation:branch-info', (_e, id: string) => getConversationBranchInfo(id))
  reg.mhandle('conversation:rename', (_e, id: string, name: string) => {
    renameConversation(id, name)
    floatingManager.refreshFloatingTitles() // floating strip/title shows the conversation name
  })
  // Main drawer tab order persists per conversation in ui_prefs.
  reg.mon('conv:set-main-tab-order', (_e, id: string, order: string[]) => patchConvUiPrefs(id, { mainTabOrder: order }))
  // Open drawer tabs (on-demand tab bar) and the active one persist per conversation in ui_prefs.
  reg.mon('conv:set-open-tabs', (_e, id: string, tabs: unknown, active: unknown) => {
    // The Orchestra tab is kept too: it has no native view, but it reopens with the conversation.
    const openTabs = Array.isArray(tabs) ? tabs.filter(isDrawerTab) : []
    const activeTab = isDrawerTab(active) && openTabs.includes(active) ? active : undefined
    patchConvUiPrefs(id, { openTabs, activeTab })
  })
  reg.mhandle('conversation:reorder', (_e, workspaceId: string, ids: string[]) =>
    setConversationOrder(workspaceId, ids)
  )
  // Pin/unpin returns the canonical timestamp or null so UI can update without refresh. Store requires a
  // regular, unarchived conversation.
  reg.mhandle('conversation:pin', (_e, id: string, pinned: boolean) => setConversationPinned(id, pinned))
  // Conversations waiting for the person, kept by the host so that seeing one on any computer clears it everywhere.
  reg.handle('conversation:attention-list', () => listConversationAttention())
  reg.mhandle('conversation:attention-clear', (_e, id: unknown) => {
    const conversationId = z.string().min(1).parse(id)
    if (clearConversationAttention(conversationId)) deps.emitAttention?.(conversationId, false)
    deps.onAttentionSeen?.(conversationId)
  })
  reg.mhandle('conversation:archive', (_e, id: string, archived: boolean) => archiveConversation(deps, id, archived))
  reg.mhandle('conversation:delete', (_e, id: string) => deleteConversationWithCleanup(deps, id))
}

export async function deleteConversationWithCleanup(
  deps: ConversationIpcDeps,
  id: string,
  prepareDelete?: () => Promise<DeleteConversationOptions>
): Promise<void> {
  assertConversationMigrationMutationAllowed(id, 'Delete conversation')
  // Permanent deletion stops the agent, the drawer terminals and what both started, releases views, and removes
  // worktree/store state.
  clearPlan(id)
  await deps.stopChat(id)
  const processes = await stopConversationProcesses(id)
  if (prepareDelete && !processes.ok) throw new Error('Could not stop conversation processes.')
  // On a workspaces host its computer goes back at once, before the windows it presents.
  await serverComputers()?.close(id)
  floatingManager.disposeConversation(id) // close floating windows before destroying views
  popupManager.disposeConversation(id) // clear popup state before destroying views (#328)
  disposeConversation(id)
  cleanupSharedWatchers(id) // before deleting the row needed to resolve notes paths and cwd
  // Persistent cleanup lives in the service and also covers workspace removal.
  if (prepareDelete) await deleteConversation(id, await prepareDelete())
  else await deleteConversation(id)
}

/**
 * Reference-count watcher cleanup before conversation deletion while its row still exists. Always
 * unwatch selection for this sibling; selection-bridge closes a cwd watcher only after the last
 * registered sibling leaves. Shared notes are unwatched only when no other active conversation uses
 * the cwd. Count active siblings, excluding archived ones, so archiving the last active sibling
 * releases the watcher (#322).
 */
function cleanupSharedWatchers(id: string): void {
  const conv = getConversation(id)
  if (!conv) {
    void unwatchNotes(id)
    return
  }
  if (countOtherActiveConversationsInCwd(conv.cwd, id) === 0) void unwatchNotes(id)
  unwatchConversation(id, conv.cwd)
}
