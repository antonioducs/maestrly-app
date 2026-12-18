import type { ChatMode } from './chat'
import type { ConversationStatus } from './conversation'
import type { ConversationDispatchPhase } from './conversation-dispatch'
import type { ConversationExperience } from './conversation-experience'

/**
 * An orchestra is a root conversation plus every conversation it started with `start_conversations`, directly or
 * through another started conversation, across all workspaces of one host. Links come from `conversation_dispatches`.
 */

/** One conversation started, directly or not, by the root. */
export interface OrchestraMember {
  conversationId: string
  name: string
  /** The conversation that started this one: the root, or another member. */
  sourceConversationId: string
  /** 1 when the root started it, 2 when a depth-1 member did, and so on. */
  depth: number
  workspaceId: string | null
  workspaceName: string | null
  branch: string | null
  mode: 'worktree' | 'local' | null
  experience: ConversationExperience
  /** Persisted status; the renderer overlays the live status it receives. */
  status: ConversationStatus
  archived: boolean
  createdAt: number
  lastActivityAt: number
  /** The member's chat selection (`uiPrefs.chat`), with a display label from the model catalog when known. */
  providerId: string | null
  modelId: string | null
  modelLabel: string | null
  reasoning: string | null
  fastMode: boolean
  chatMode: ChatMode | null
  /** Agent Pool resource that chose the member's settings (`uiPrefs.chat.dispatchAgent`, or its Maestro task). */
  agentResourceId: string | null
  agentResourceLabel: string | null
  /** Title the source gave the task, and the dispatch lifecycle phase. */
  taskTitle: string
  dispatchPhase: ConversationDispatchPhase
  reportBack: boolean
}

export interface OrchestraWorkspace {
  workspaceId: string
  name: string
  /** Members in this workspace, archived ones included. */
  memberCount: number
}

export interface OrchestraGroup {
  rootConversationId: string
  rootName: string
  /** Every member, archived ones included, oldest first. Empty when the root started nothing. */
  members: OrchestraMember[]
  workspaces: OrchestraWorkspace[]
}

/** What the person reads about one member without opening its conversation. */
export interface OrchestraMemberDetail {
  conversationId: string
  /** The prompt the source gave the member, truncated to ORCHESTRA_DETAIL_MAX_CHARS. */
  task: string
  /** The member's latest final answer, truncated to ORCHESTRA_DETAIL_MAX_CHARS; null before its first answer. */
  latestAnswer: string | null
  latestAnswerAt: number | null
}

export const ORCHESTRA_DETAIL_MAX_CHARS = 4000

/** Facts the close dialog warns about, per conversation (the root included). */
export interface OrchestraClosePreviewEntry {
  conversationId: string
  name: string
  workspaceId: string | null
  workspaceName: string | null
  branch: string | null
  archived: boolean
  /** A turn is running; closing stops it. */
  running: boolean
  /** Deleting removes a worktree that no other conversation uses. */
  ownsWorktree: boolean
  /** The worktree has uncommitted changes. Null when unknown or not a git worktree. */
  uncommittedChanges: boolean | null
  /** The branch has commits that no remote-tracking ref and no default branch contain. Null when unknown. */
  unpublishedCommits: boolean | null
}

export interface OrchestraClosePreview {
  rootConversationId: string
  root: OrchestraClosePreviewEntry
  members: OrchestraClosePreviewEntry[]
}

export type OrchestraCloseAction = 'archive' | 'delete'

export interface OrchestraCloseRequest {
  rootConversationId: string
  action: OrchestraCloseAction
  /** Conversations (the root and/or members) to leave untouched. */
  keepConversationIds: string[]
  /**
   * Delete only. Without it, a member whose worktree has uncommitted changes is refused with
   * `uncommitted-changes` and left untouched.
   */
  discardUncommittedChanges: boolean
}

export type OrchestraCloseFailure = 'uncommitted-changes' | 'not-found' | 'not-member' | 'failed'

export interface OrchestraCloseResult {
  action: OrchestraCloseAction
  /** Archived or deleted, in the order they were processed (deepest members first, the root last). */
  closed: string[]
  kept: string[]
  failed: { conversationId: string; error: OrchestraCloseFailure; message: string }[]
  /** Delete only: branches left in place because they hold unpublished commits. */
  preservedBranches: { conversationId: string; workspaceId: string; branch: string }[]
}

/** Emitted when the membership or the persisted state of one or more orchestras changed. */
export interface OrchestraChangedEvent {
  rootConversationIds: string[]
}

/** How the Orchestra panel groups members. */
export type OrchestraBucket = 'attention' | 'working' | 'done'

/**
 * `attention`: the member waits for the person (a question, an approval, a plan to review) or failed.
 * `working`: a turn is running or the dispatch has not settled yet. `done`: idle after its work.
 */
export function orchestraBucket(
  status: ConversationStatus,
  opts: { pendingPlan?: boolean; dispatchPhase?: ConversationDispatchPhase } = {}
): OrchestraBucket {
  if (opts.pendingPlan) return 'attention'
  if (opts.dispatchPhase === 'start-failed') return 'attention'
  if (status === 'waiting' || status === 'asking' || status === 'error') return 'attention'
  if (status === 'working') return 'working'
  if (
    opts.dispatchPhase === 'reserved' ||
    opts.dispatchPhase === 'allocating' ||
    opts.dispatchPhase === 'prepared' ||
    opts.dispatchPhase === 'starting' ||
    opts.dispatchPhase === 'recovery'
  ) {
    return 'working'
  }
  return 'done'
}

/** Priority used to summarize several statuses into one (higher wins). */
const STATUS_WEIGHT: Record<ConversationStatus, number> = {
  asking: 5,
  waiting: 5,
  error: 4,
  working: 3,
  ready: 2,
  idle: 1,
}

/** One status for a root row: what most needs the person across the root and its live members. */
export function summarizeOrchestraStatus(statuses: readonly ConversationStatus[]): ConversationStatus {
  let best: ConversationStatus = 'idle'
  for (const status of statuses) if (STATUS_WEIGHT[status] > STATUS_WEIGHT[best]) best = status
  return best
}
