import type { Conversation } from '../shared/conversation'
import type { OrchestraCloseResult } from '../shared/orchestra'
import { runGit, runGitOrNull } from './git-command'
import { isValidDispatchBranch, removeWorktree } from './git-service'
import { countOtherConversationsInCwd, getWorkspace } from './store'
import type { DeleteConversationOptions } from './workspace-service'

export class UncommittedChangesError extends Error {
  constructor() {
    super('Worktree has uncommitted changes.')
  }
}

interface Checkout {
  workspaceId: string
  cwd: string
  branch: string
}

async function status(cwd: string) {
  const output = await runGitOrNull(
    cwd,
    ['status', '--porcelain=v2', '--branch', '--untracked-files=normal', '--ignore-submodules=none'],
    10_000
  )
  if (!output) return null
  const lines = output.split('\n')
  return {
    dirty: lines.some((line) => !line.startsWith('# ')),
    head: lines.find((line) => line.startsWith('# branch.oid '))?.slice('# branch.oid '.length),
    branch: lines.find((line) => line.startsWith('# branch.head '))?.slice('# branch.head '.length),
  }
}

async function inspectCheckout(checkout: Checkout) {
  const workspace = getWorkspace(checkout.workspaceId)
  const current = await status(checkout.cwd)
  const head = current?.head
  let unpublished: boolean | null = null
  if (
    workspace &&
    current?.branch === checkout.branch &&
    head &&
    /^[a-f0-9]{40,64}$/.test(head) &&
    (await isValidDispatchBranch(checkout.branch)) &&
    (await isValidDispatchBranch(workspace.defaultBranch))
  ) {
    // Resolve from the workspace, using only local refs. A failed walk never authorizes deleting a ref.
    const unique = await runGitOrNull(
      workspace.path,
      ['rev-list', '--max-count=1', head, '--not', '--remotes', `refs/heads/${workspace.defaultBranch}`, '--'],
      10_000
    )
    if (unique !== null) unpublished = unique !== ''
  }
  return { ...checkout, workspace, head, dirty: current?.dirty ?? null, unpublished }
}

function anyTrue(values: (boolean | null)[]): boolean | null {
  return values.includes(true) ? true : values.length === 0 || values.includes(null) ? null : false
}

export async function inspectWorktrees(conversation: Conversation) {
  const checks = []
  if (conversation.mode === 'worktree') {
    if (conversation.isMulti) {
      for (const repo of conversation.repos ?? []) {
        checks.push(await inspectCheckout({ ...repo, cwd: repo.worktreePath }))
      }
    } else {
      const { workspaceId, cwd, branch } = conversation
      checks.push(await inspectCheckout({ workspaceId, cwd, branch }))
    }
  }
  return {
    checks,
    ownsWorktree:
      checks.length > 0 &&
      checks.every((check) => !!check.workspace) &&
      countOtherConversationsInCwd(conversation.cwd, conversation.id) === 0,
    uncommittedChanges: anyTrue(checks.map((check) => check.dirty)),
    unpublishedCommits: anyTrue(checks.map((check) => check.unpublished)),
  }
}

/** The conversation alone uses its worktree right now, so deleting it would remove the checkout. */
export function ownsWorktreeNow(conversation: Conversation): boolean {
  return conversation.mode === 'worktree' && countOtherConversationsInCwd(conversation.cwd, conversation.id) === 0
}

/** Preflight all repositories before stopping a turn or deleting any part of an aggregator. */
export async function prepareRemoval(conversation: Conversation, discard: boolean) {
  const { checks, ownsWorktree, uncommittedChanges } = await inspectWorktrees(conversation)
  const preserved: OrchestraCloseResult['preservedBranches'] = []
  const options: DeleteConversationOptions = { preserveWorktree: !ownsWorktree }
  if (conversation.isMulti && !ownsWorktree) throw new Error('Cannot verify multi-repository ownership.')
  if (!ownsWorktree) return { options, preserved }
  if (uncommittedChanges && !discard) throw new UncommittedChangesError()
  const removals = new Map<string, CheckedRemoval>()
  for (const { cwd, branch, workspace, head, unpublished } of checks) {
    if (!workspace || !head || unpublished === null) throw new Error('Cannot verify worktree or branch safety.')
    if (unpublished) preserved.push({ conversationId: conversation.id, workspaceId: workspace.id, branch })
    removals.set(cwd, {
      top: workspace.path,
      branch,
      head,
      discard,
      preserveBranch: unpublished || branch === workspace.defaultBranch,
    })
  }
  options.preserveBranch = removals.get(conversation.cwd)?.preserveBranch
  options.checkedRemovals = removals
  return { options, preserved }
}

export interface CheckedRemoval {
  top: string
  branch: string
  head: string
  discard: boolean
  preserveBranch: boolean
}

/** Recheck after shutdown. Without consent Git itself must also refuse a late edit. */
export async function removeCheckedWorktree(
  removals: ReadonlyMap<string, CheckedRemoval>,
  top: string,
  cwd: string,
  branch: string
): Promise<void> {
  const check = removals.get(cwd)
  const current = await status(cwd)
  if (
    !check ||
    check.top !== top ||
    check.branch !== branch ||
    current?.branch !== branch ||
    current.head !== check.head
  )
    throw new Error('Worktree or branch changed during deletion.')
  if (current.dirty && !check.discard) throw new UncommittedChangesError()
  await removeWorktree(top, cwd, check.discard)
  // A concurrent commit must survive even if it lands between worktree removal and ref cleanup.
  if (!check.preserveBranch) await runGit(top, ['update-ref', '--no-deref', '-d', `refs/heads/${branch}`, check.head])
}
