import {
  requireProjectConversation,
  permissionScopeKey,
  conversationPermissionScope,
} from '../shared/conversation-scope'
import { conversationDispatchBranchSlug } from '../shared/conversation-dispatch'
import { removeStandaloneConversationDirectory } from './standalone-conversation-service'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import * as git from './git-service'
import { cwdLeaseOwner } from './cwd-activity-coordinator'
import { removeCheckedWorktree, type CheckedRemoval } from './orchestra-worktrees'
import { runGit, runGitOrNull, runGitRaw } from './git-command'
import { worktreeTreeOid } from './conversation-move/git-snapshot'
import * as store from './store'
import type { ConversationExperience } from '../shared/conversation-experience'
import type { ProjectConversation, ConversationMode, Workspace } from './store'
import { createAggregator, cleanupAggregator, aggregatorDir, type RepoSpec } from './aggregator-service'
import { externalWorktreeDir } from './app-paths'
import { collectChatToolImageRefs, releaseUnreferencedChatToolImages } from './chat/chat-store'
import { deleteConversationGeneratedImages } from './chat/generated-images'
import { deleteConversationAttachmentImages } from './chat/attachment-artifacts'
import { deleteConversationToolImageMetadata } from './chat/tool-output'
import { removeConversationTempDir } from './chat/conversation-temp'
import { scheduleTurnSnapshotCleanup } from './turn-snapshots/maintenance'

import { tMain } from './i18n'
import { deleteCodexThreadForConversation } from './chat/codex-subscription/lifecycle'
import { deleteGitHubCopilotSessionForConversation } from './chat/github-copilot/lifecycle'
import { deleteCursorAgentForConversation } from './chat/cursor-subscription/lifecycle'
import { deleteAntigravitySessionForConversation } from './chat/antigravity-subscription/lifecycle'
import { deleteClaudeSessionForConversation } from './chat/claude-agent-sdk/lifecycle'
import { assertConversationMigrationMutationAllowed } from './conversation-migration/store'
import { scheduleWorkspaceMemoryIndexWarmup, stopWorkspaceMemoryIndex } from './memory/index'
import { stopConversationProcesses } from './process-ownership/conversation-processes'

/** Validate a non-bare Git repository and register its top-level directory as a workspace. */
export async function addWorkspace(
  dir: string,
  options: {
    beforeInsert?: () => void
    validated?: { top: string; defaultBranch: string }
  } = {}
): Promise<Workspace> {
  if (!options.validated && !(await git.isGitRepo(dir))) {
    throw new Error(tMain('main')('workspace.notGitRepo'))
  }
  if (!options.validated && (await git.isBareRepo(dir))) {
    throw new Error(tMain('main')('workspace.bareNotSupported'))
  }
  const top = options.validated?.top ?? (await git.getToplevel(dir))
  if (!top) throw new Error(tMain('main')('workspace.cannotResolveRoot'))

  const existing = store.getWorkspaceByPath(top)
  if (existing) {
    options.beforeInsert?.()
    scheduleWorkspaceMemoryIndexWarmup(existing.id)
    return existing
  }

  const defaultBranch = options.validated?.defaultBranch ?? (await git.getDefaultBranch(top))
  const workspace: Workspace = {
    id: randomUUID(),
    path: top,
    name: path.basename(top),
    defaultBranch,
    addedAt: Date.now(),
  }

  options.beforeInsert?.()
  store.insertWorkspace(workspace)
  const inserted = store.getWorkspaceByPath(top)!
  scheduleWorkspaceMemoryIndexWarmup(inserted.id)
  return inserted
}

export interface WorkspaceWithConversations extends Workspace {
  conversations: ProjectConversation[]
  archivedCount: number

  groupId: string | null

  collapsed: boolean
}

export function listWorkspacesWithConversations(includeArchived = false): WorkspaceWithConversations[] {
  const uiState = new Map(store.listWorkspaceGroupIds().map((r) => [r.id, r]))
  const knownGroups = new Set(store.listWorkspaceGroups().map((g) => g.id))
  return store.listWorkspaces().map((w) => {
    const all = store.listConversations(w.id, true)
    const archivedCount = all.filter((c) => c.archived === 1).length
    const st = uiState.get(w.id)
    const groupId = st?.groupId && knownGroups.has(st.groupId) ? st.groupId : null
    return {
      ...w,
      conversations: includeArchived ? all : all.filter((c) => c.archived === 0),
      archivedCount,
      groupId,
      collapsed: st?.collapsed ?? false,
    }
  })
}

export function renameConversation(id: string, name: string): void {
  const trimmed = name.trim()
  if (trimmed) {
    store.renameConversation(id, trimmed)
    if (store.getConversation(id)?.scope === 'standalone') store.patchConvUiPrefs(id, { autoName: false })
  }
}

const conversationChangeListeners = new Set<(conversationId: string) => void>()

/** Notifies host listeners when a conversation is archived, unarchived, or deleted. */
export function observeConversationChanges(listener: (conversationId: string) => void): () => void {
  conversationChangeListeners.add(listener)
  return () => conversationChangeListeners.delete(listener)
}

function notifyConversationChanged(conversationId: string): void {
  for (const listener of [...conversationChangeListeners]) listener(conversationId)
}

export function setConversationArchived(id: string, archived: boolean): void {
  store.setConversationArchived(id, archived)
  notifyConversationChanged(id)
}

export function removeWorkspace(id: string): void {
  stopWorkspaceMemoryIndex(id)
  store.deleteWorkspace(id)
}

export interface DeleteConversationOptions {
  preserveBranch?: boolean
  preserveWorktree?: boolean
  /** Main-only group close: never fall back to force removal when verification fails. */
  checkedRemovals?: ReadonlyMap<string, CheckedRemoval>
}

/** Remove the conversation and its owned resources, preserving shared worktrees and referenced images. */
export async function deleteConversation(
  id: string,
  options: DeleteConversationOptions = {}
): Promise<void> {
  const conv = store.getConversation(id)
  if (!conv) return
  assertConversationMigrationMutationAllowed(id, 'Delete conversation')

  // Every deletion path (purge, dispatch rollback, a moved conversation's source) ends what the conversation left
  // running before its directory goes; the IPC handlers already did it, and then nothing is left to stop.
  await stopConversationProcesses(id)

  await deleteCursorAgentForConversation(id)
  await deleteAntigravitySessionForConversation(id)
  await deleteCodexThreadForConversation(id)
  await deleteGitHubCopilotSessionForConversation(id, { strict: true })
  await deleteClaudeSessionForConversation(id, { strict: true })

  const deleteRowAndArtifacts = async (): Promise<void> => {
    const toolImageRefs = collectChatToolImageRefs(id)
    store.deleteConversation(id)
    notifyConversationChanged(id)
    releaseUnreferencedChatToolImages(toolImageRefs)

    deleteConversationToolImageMetadata(id)
    await deleteConversationGeneratedImages(id)
    // Attached images and PDFs, plus any PDF copy opened in the system viewer.
    await deleteConversationAttachmentImages(id)
    // Its processes were stopped above; a borrowed or shared checkout still loses only this conversation's directory.
    await removeConversationTempDir(id)
    scheduleTurnSnapshotCleanup()
  }

  if (conv.scope === 'standalone') {
    await removeStandaloneConversationDirectory(conv)
    if (!conv.routineId) {
      store
        .getDb()
        .prepare('DELETE FROM permission_saved WHERE project_id = ?')
        .run(permissionScopeKey(conversationPermissionScope(conv)))
    }
    await deleteRowAndArtifacts()
    return
  }

  if (conv.isMulti && conv.repos?.length) {
    if (options.checkedRemovals) await cleanupAggregator(id, conv.repos, options.checkedRemovals)
    else await cleanupAggregator(id, conv.repos)
    await deleteRowAndArtifacts()
    return
  }

  const ws = store.listWorkspaces().find((w) => w.id === conv.workspaceId)

  const sharesWorktree = store.countOtherConversationsInCwd(conv.cwd, id) > 0

  // A destination that only borrowed a checkout (shared dispatch rollback) never removes it, even when it is
  // momentarily the last conversation there.
  if (ws && conv.mode === 'worktree' && !sharesWorktree && !options.preserveWorktree) {
    if (options.checkedRemovals) {
      await removeCheckedWorktree(options.checkedRemovals, ws.path, conv.cwd, conv.branch)
    } else {
      try {
        await git.removeWorktree(ws.path, conv.cwd, true)
      } catch {
        /* The worktree may already have been removed manually. */
      }
      if (!options.preserveBranch) await git.deleteBranch(ws.path, conv.branch)
    }
  }

  await deleteRowAndArtifacts()
}

export async function getBranches(workspaceId: string): Promise<git.BranchInfo & { defaultBranch: string }> {
  const ws = store.listWorkspaces().find((w) => w.id === workspaceId)
  if (!ws) throw new Error(tMain('main')('workspace.notFound'))
  const info = await git.listBranches(ws.path)
  return { ...info, defaultBranch: ws.defaultBranch }
}

export async function fetchBranches(workspaceId: string): Promise<git.BranchInfo & { defaultBranch: string }> {
  const ws = store.listWorkspaces().find((w) => w.id === workspaceId)
  if (!ws) throw new Error(tMain('main')('workspace.notFound'))
  await git.fetchRemotes(ws.path)
  return getBranches(workspaceId)
}

export interface CreateConvRepo {
  workspaceId: string
  branch: string
  isNewBranch: boolean
  base?: string
}

export interface CreateConversationArgs {
  workspaceId: string
  branch: string
  isNewBranch: boolean
  base?: string
  mode: ConversationMode
  /** Immutable chat experience. Omitted legacy/programmatic callers always create Standard. */
  experience?: ConversationExperience
  name?: string

  repos?: CreateConvRepo[]

  attach?: { cwd: string; branch: string; mode?: ConversationMode }
  /** Main-only: id reserved in advance by a durable allocation journal (never accepted from IPC). */
  id?: string
  /** Main-only: new branches start at this exact commit instead of the freshest base ref. */
  baseRevision?: string
}

/** Prepare a worktree or an explicitly confirmed local attachment before persisting the conversation. */
export async function createConversation(args: CreateConversationArgs): Promise<ProjectConversation> {
  if (args.mode === 'local' && !args.attach) {
    throw new Error('Local creation requires preview and confirmation.')
  }
  const now = Date.now()

  if (args.repos && args.repos.length > 0) {
    const id = randomUUID()
    const specs: RepoSpec[] = args.repos.map((r) => {
      const ws = store.listWorkspaces().find((w) => w.id === r.workspaceId)
      if (!ws) throw new Error(tMain('main')('workspace.notFound'))
      return {
        workspaceId: ws.id,
        repoTop: ws.path,
        branch: r.branch,
        base: r.base || ws.defaultBranch,
        isNewBranch: r.isNewBranch,
      }
    })
    const convRepos = await createAggregator(id, specs)
    const primary = convRepos[0]
    const conversation: ProjectConversation = {
      scope: 'project',
      id,
      workspaceId: primary.workspaceId,
      name: args.name || primary.branch,
      branch: primary.branch,
      mode: 'worktree',
      experience: args.experience ?? 'standard',
      cwd: aggregatorDir(id),
      status: 'idle',
      createdAt: now,
      archived: 0,
      pinnedAt: null,
      lastActivityAt: now,
      isMulti: 1,
    }
    try {
      store.transaction(() => {
        store.insertConversation(conversation)
        store.insertConvRepos(id, convRepos)
      })
    } catch (e) {
      await cleanupAggregator(id, convRepos).catch(() => {})
      throw e
    }
    conversation.repos = convRepos

    return conversation
  }

  const ws = store.listWorkspaces().find((w) => w.id === args.workspaceId)
  if (!ws) throw new Error(tMain('main')('workspace.notFound'))

  const base = args.base || ws.defaultBranch
  let cwd: string
  let branch: string
  if (args.attach) {
    const owners = store.listAllConversations().filter((conversation) => conversation.cwd === args.attach!.cwd)
    if (owners.some((conversation) => conversation.botOrigin))
      throw new Error('Bot conversations own exclusive worktrees and cannot be attached.')
    cwd = args.attach.cwd
    branch = args.attach.branch
  } else if (args.mode === 'worktree') {
    if (args.baseRevision && !args.isNewBranch) throw new Error('A pinned base revision requires a new branch.')
    cwd = await git.createWorktree({
      top: ws.path,
      branch: args.branch,
      base,
      isNewBranch: args.isNewBranch,
      dest: externalWorktreeDir(ws.id, args.baseRevision && args.id ? `dispatch-${args.id}` : args.branch),
      // A pinned task branch must be new: never attach to an existing branch or checkout.
      ...(args.baseRevision ? { baseRevision: args.baseRevision, exclusive: true, reserveDestination: !!args.id } : {}),
    })
    branch = args.branch
  } else {
    throw new Error('Local creation requires preview and confirmation.')
  }

  const conversation: ProjectConversation = {
    scope: 'project',
    id: args.id ?? randomUUID(),
    workspaceId: ws.id,
    name: args.name || branch,
    branch,
    mode: args.attach?.mode ?? (args.attach ? 'worktree' : args.mode),
    experience: args.experience ?? 'standard',
    cwd,
    status: 'idle',
    createdAt: now,
    archived: 0,
    pinnedAt: null,
    lastActivityAt: now,
    isMulti: 0,
  }
  store.insertConversation(conversation)

  return conversation
}

/** Attach a sibling to the original checkout; share its existing worktree rather than creating another. */
export async function createSiblingConversation(
  sourceConversationId: string,
  options: { experience?: ConversationExperience; name?: string; id?: string } = {}
): Promise<ProjectConversation> {
  const source = store.getConversation(sourceConversationId)
  if (!source) throw new Error(tMain('main')('workspace.siblingSourceNotFound'))
  const src = requireProjectConversation(source)
  if (src.botOrigin) throw new Error('Bot conversations own exclusive worktrees and cannot have siblings.')
  // The last owner may be between its sharing check and the asynchronous Git removal.
  if (cwdLeaseOwner(src.cwd)) throw new Error('Conversation directory is busy.')
  assertConversationMigrationMutationAllowed(sourceConversationId, 'Create sibling conversation')

  if (src.isMulti || src.archived === 1) {
    throw new Error(tMain('main')('workspace.siblingSourceInvalid'))
  }

  return createConversation({
    workspaceId: src.workspaceId,
    branch: src.branch,
    isNewBranch: false,
    mode: src.mode,
    experience: options.experience ?? src.experience,
    name: options.name,
    attach: { cwd: src.cwd, branch: src.branch, mode: src.mode },
    ...(options.id ? { id: options.id } : {}),
  })
}

function maestroFeatureBranchBase(branchHint: string): string {
  const normalized = branchHint.normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
  const slug = /[a-z0-9]/i.test(normalized) ? conversationDispatchBranchSlug(branchHint) : ''
  return slug ? `feat/${slug}` : 'feat/maestro'
}

/**
 * The source's HEAD plus its uncommitted work (tracked and untracked, never ignored), as one commit on top of HEAD.
 * Work done while planning, such as a Design prototype, often stays uncommitted and would otherwise never reach the
 * swarm. Built through a temporary index, so the source checkout and its index are left as they were.
 */
async function carryUncommittedChanges(cwd: string, head: string): Promise<string> {
  if (await git.hasUnmergedFiles(cwd)) {
    throw new Error('The source conversation has unresolved merge conflicts. Resolve them before starting Maestro.')
  }
  const tree = await worktreeTreeOid(cwd)
  if (tree === (await runGit(cwd, ['rev-parse', `${head}^{tree}`]))) return head
  // The repository's own identity when it has one: this commit belongs to the feature branch and its pull request.
  const identity = (await runGitOrNull(cwd, ['config', 'user.email']))
    ? undefined
    : {
        GIT_AUTHOR_NAME: 'Maestrly',
        GIT_AUTHOR_EMAIL: 'maestrly@localhost',
        GIT_COMMITTER_NAME: 'Maestrly',
        GIT_COMMITTER_EMAIL: 'maestrly@localhost',
      }
  const message = 'chore: carry uncommitted work into the Maestro feature branch'
  const args = ['commit-tree', '--no-gpg-sign', tree, '-p', head, '-m', message]
  return (await runGitRaw(cwd, args, identity ? { env: identity } : undefined)).trim()
}

/**
 * Create a Maestro orchestrator conversation in its own worktree on a new feature branch from the source HEAD,
 * including the source's uncommitted work.
 */
export async function createMaestroWorktreeConversation(
  sourceConversationId: string,
  options: { name: string; branchHint: string }
): Promise<ProjectConversation> {
  const source = store.getConversation(sourceConversationId)
  if (!source) throw new Error(tMain('main')('workspace.siblingSourceNotFound'))
  const src = requireProjectConversation(source)
  if (src.botOrigin) {
    throw new Error('Bot conversations own exclusive worktrees and cannot start a Maestro orchestrator.')
  }
  assertConversationMigrationMutationAllowed(sourceConversationId, 'Create Maestro worktree conversation')

  if (src.isMulti || src.archived === 1) {
    throw new Error(tMain('main')('workspace.siblingSourceInvalid'))
  }

  const ws = store.listWorkspaces().find((w) => w.id === src.workspaceId)
  if (!ws) throw new Error(tMain('main')('workspace.notFound'))

  const sourceHead = await git.resolveCommit(src.cwd)
  if (!sourceHead) {
    throw new Error('Could not resolve HEAD commit of the source conversation.')
  }
  const baseRevision = await carryUncommittedChanges(src.cwd, sourceHead)

  const baseBranch = maestroFeatureBranchBase(options.branchHint)
  let branch = baseBranch
  let suffix = 2
  while (await git.branchExists(ws.path, branch)) {
    branch = `${baseBranch}-${suffix}`
    suffix += 1
  }

  return createConversation({
    id: randomUUID(),
    workspaceId: ws.id,
    branch,
    isNewBranch: true,
    baseRevision,
    mode: 'worktree',
    experience: 'maestro',
    name: options.name,
  })
}
