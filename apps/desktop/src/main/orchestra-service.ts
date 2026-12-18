import { z } from 'zod'
import type { Conversation } from '../shared/conversation'
import {
  ORCHESTRA_DETAIL_MAX_CHARS,
  type OrchestraClosePreview,
  type OrchestraClosePreviewEntry,
  type OrchestraCloseResult,
  type OrchestraGroup,
  type OrchestraMember,
  type OrchestraMemberDetail,
  type OrchestraWorkspace,
} from '../shared/orchestra'
import { getConversationMaestroConfig } from './chat/maestro-config'
import { catalogModelLabel } from './chat/model-meta'
import { getConversationDispatchByDestination } from './conversation-dispatch-store'
import { latestConversationReply } from './conversation-link-service'
import { tryWithCwdExclusive } from './cwd-activity-coordinator'
import { archiveConversation, deleteConversationWithCleanup, type ConversationIpcDeps } from './conversation-ipc'
import { notifyOrchestraChanged, orchestraRoots } from './store/orchestra-events'
import {
  findMaestroSwarmTaskByConversation,
  getConversation,
  getWorkspace,
  listOrchestraMembers,
  type OrchestraRow,
} from './store'
import { inspectWorktrees, ownsWorktreeNow, prepareRemoval, UncommittedChangesError } from './orchestra-worktrees'

const idSchema = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[^\s\0/\\]+$/)
const closeSchema = z
  .object({
    rootConversationId: idSchema,
    action: z.enum(['archive', 'delete']),
    keepConversationIds: z.array(idSchema),
    discardUncommittedChanges: z.boolean(),
  })
  .strict()

function rootConversation(input: unknown): Conversation {
  const conversation = getConversation(idSchema.parse(input))
  if (!conversation) throw new Error('Orchestra root conversation not found.')
  return conversation
}

function dispatchAgent(conversation: Conversation) {
  const agent = conversation.uiPrefs?.chat?.dispatchAgent
  if (agent) return agent
  const task = findMaestroSwarmTaskByConversation(conversation.id)
  if (!task?.resourceId) return null
  const { pool } = getConversationMaestroConfig(task.orchestratorConversationId).config
  const label = pool.find((resource) => resource.id === task.resourceId)?.label
  return { id: task.resourceId, label: label ?? task.resourceId }
}

function describeMember({ conversation, ...link }: OrchestraRow): OrchestraMember {
  const chat = conversation.uiPrefs?.chat
  const agent = dispatchAgent(conversation)
  return {
    ...link,
    conversationId: conversation.id,
    name: conversation.name,
    workspaceId: conversation.workspaceId,
    branch: conversation.branch,
    mode: conversation.mode,
    experience: conversation.experience,
    status: conversation.status,
    archived: !!conversation.archived,
    createdAt: conversation.createdAt,
    lastActivityAt: conversation.lastActivityAt,
    providerId: chat?.providerId ?? null,
    modelId: chat?.modelId ?? null,
    modelLabel: chat?.modelId ? catalogModelLabel(chat.modelId, chat.providerId) : null,
    reasoning: chat?.reasoning ?? null,
    fastMode: chat?.fastMode === true,
    chatMode: chat?.mode ?? null,
    agentResourceId: agent?.id ?? null,
    agentResourceLabel: agent?.label ?? null,
  }
}

export function getOrchestraGroup(input: unknown): OrchestraGroup {
  const root = rootConversation(input)
  const members = listOrchestraMembers(root.id).map(describeMember)
  const workspaces = new Map<string, OrchestraWorkspace>()
  for (const { workspaceId, workspaceName } of members) {
    if (!workspaceId || workspaceName === null) continue
    const summary = workspaces.get(workspaceId) ?? { workspaceId, name: workspaceName, memberCount: 0 }
    summary.memberCount++
    workspaces.set(workspaceId, summary)
  }
  return { rootConversationId: root.id, rootName: root.name, members, workspaces: [...workspaces.values()] }
}

export function getOrchestraMemberDetail(input: unknown): OrchestraMemberDetail {
  const conversationId = idSchema.parse(input)
  const row = getConversationDispatchByDestination(conversationId)
  if (!row || row.phase === 'deleted' || row.phase === 'discarded' || !getConversation(conversationId))
    throw new Error('Dispatched conversation not found.')
  const answer = latestConversationReply(conversationId)
  return {
    conversationId,
    task: row.prompt.slice(0, ORCHESTRA_DETAIL_MAX_CHARS),
    latestAnswer: answer?.text.slice(0, ORCHESTRA_DETAIL_MAX_CHARS) ?? null,
    latestAnswerAt: answer?.at ?? null,
  }
}

export async function getOrchestraClosePreview(
  input: unknown,
  isRunning: (id: string) => boolean
): Promise<OrchestraClosePreview> {
  const root = rootConversation(input)
  const conversations = [root, ...listOrchestraMembers(root.id).map((row) => row.conversation)]
  const entries: OrchestraClosePreviewEntry[] = []
  let cursor = 0
  await Promise.all(
    Array.from({ length: Math.min(4, conversations.length) }, async () => {
      while (cursor < conversations.length) {
        const index = cursor++
        const conversation = conversations[index]
        const { id, name, branch, archived, workspaceId } = conversation
        const { ownsWorktree, uncommittedChanges, unpublishedCommits } = await inspectWorktrees(conversation)
        entries[index] = {
          conversationId: id,
          name,
          branch,
          archived: !!archived,
          workspaceId,
          workspaceName: workspaceId ? (getWorkspace(workspaceId)?.name ?? null) : null,
          running: isRunning(id),
          ownsWorktree,
          uncommittedChanges,
          unpublishedCommits,
        }
      }
    })
  )
  return { rootConversationId: root.id, root: entries[0], members: entries.slice(1) }
}

class MembershipError extends Error {
  constructor(
    readonly code: 'not-found' | 'not-member',
    message: string
  ) {
    super(message)
  }
}

function requireMember(rootId: string, id: string): Conversation {
  const conversation = getConversation(id)
  if (!conversation) throw new MembershipError('not-found', 'Conversation not found.')
  if (!orchestraRoots(id).includes(rootId)) throw new MembershipError('not-member', 'Conversation left the orchestra.')
  return conversation
}

async function closeMember(
  rootId: string,
  conversationId: string,
  discardUncommittedChanges: boolean,
  deps: ConversationIpcDeps,
  result: OrchestraCloseResult
): Promise<void> {
  const conversation = requireMember(rootId, conversationId)
  const assertCurrent = () => {
    const current = requireMember(rootId, conversationId)
    if (
      current.cwd !== conversation.cwd ||
      current.branch !== conversation.branch ||
      current.mode !== conversation.mode
    )
      throw new Error('Conversation location changed during close.')
  }
  const closed = await tryWithCwdExclusive(
    conversation.cwd,
    async () => {
      if (result.action === 'archive') return archiveConversation(deps, conversationId, true, assertCurrent)
      const before = await prepareRemoval(conversation, discardUncommittedChanges)
      assertCurrent()
      let preserved = before.preserved
      await deleteConversationWithCleanup(deps, conversationId, async () => {
        // Shutdown can write files, finish commits or change which refs still contain them.
        // Check the entire set again before deleting any repository or provider session.
        const after = await prepareRemoval(conversation, discardUncommittedChanges)
        assertCurrent()
        for (const [cwd, check] of after.options.checkedRemovals ?? []) {
          if (before.options.checkedRemovals?.get(cwd)?.head !== check.head)
            throw new Error('Worktree changed during shutdown.')
        }
        preserved = after.preserved
        return after.options
      })
      result.preservedBranches.push(...preserved)
    },
    { allowActivity: true }
  )
  if (!closed.ok) throw new Error('Conversation directory is busy.')
}

export async function closeOrchestra(input: unknown, deps: ConversationIpcDeps): Promise<OrchestraCloseResult> {
  const { rootConversationId, action, keepConversationIds, discardUncommittedChanges } = closeSchema.parse(input)
  const root = rootConversation(rootConversationId)
  const roots = orchestraRoots(root.id)
  const keep = new Set(keepConversationIds)
  const result: OrchestraCloseResult = { action, closed: [], kept: [], failed: [], preservedBranches: [] }
  const targets = listOrchestraMembers(root.id)
    .sort((a, b) => b.depth - a.depth)
    .map((row) => row.conversation.id)
  targets.push(root.id)
  // Consent to discard covers what the close dialog listed: worktrees their conversation owned when the close began.
  // One that becomes the last owner during this close, because a conversation sharing its worktree closed first, keeps
  // its changes and is refused like any dirty worktree without consent.
  const discardable = new Set(
    action === 'delete' && discardUncommittedChanges
      ? targets.filter((id) => {
          const conversation = getConversation(id)
          return !keep.has(id) && !!conversation && ownsWorktreeNow(conversation)
        })
      : []
  )
  for (const conversationId of targets) {
    if (keep.has(conversationId)) {
      result.kept.push(conversationId)
      continue
    }
    try {
      await closeMember(root.id, conversationId, discardable.has(conversationId), deps, result)
      result.closed.push(conversationId)
    } catch (error) {
      result.failed.push({
        conversationId,
        error:
          error instanceof MembershipError
            ? error.code
            : error instanceof UncommittedChangesError
              ? 'uncommitted-changes'
              : 'failed',
        message: error instanceof Error ? error.message : 'Could not close conversation.',
      })
    }
  }
  notifyOrchestraChanged(root.id, roots)
  return result
}
