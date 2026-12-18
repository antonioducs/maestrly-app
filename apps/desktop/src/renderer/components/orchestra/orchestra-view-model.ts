import type { MultiReviewData } from '../../../preload'
import type { ConversationStatus } from '../../../shared/conversation'
import type { ConversationDispatchPhase } from '../../../shared/conversation-dispatch'
import { type DiffFile, parseUnifiedDiff } from '@/components/ui/diff-view'

/** The `orchestra.status.*` key that names a member's state, from the most to the least specific signal. */
export type OrchestraStatusKey = 'planPending' | 'startFailed' | 'starting' | ConversationStatus

const STARTING_PHASES: ReadonlySet<ConversationDispatchPhase> = new Set([
  'reserved',
  'allocating',
  'prepared',
  'starting',
  'recovery',
])

export function orchestraStatusKey(member: {
  liveStatus: ConversationStatus
  pendingPlan: boolean
  dispatchPhase: ConversationDispatchPhase
}): OrchestraStatusKey {
  if (member.pendingPlan) return 'planPending'
  if (member.dispatchPhase === 'start-failed') return 'startFailed'
  if (member.liveStatus === 'idle' && STARTING_PHASES.has(member.dispatchPhase)) return 'starting'
  return member.liveStatus
}

export interface OrchestraChangedFile {
  path: string
  additions: number
  deletions: number
  lines: DiffFile['lines']
}

export interface OrchestraRepoChanges {
  /** The repository's link name in a multi-repository conversation; empty for a single repository. */
  name: string
  branch: string
  source: 'pr' | 'local'
  files: OrchestraChangedFile[]
}

export type OrchestraChanges =
  /** Not one of the member's checkouts is a Git repository. */
  | { kind: 'no-git' }
  /** Git, but nothing changed yet against the pull request or the default branch. */
  | { kind: 'empty'; branch: string; source: 'pr' | 'local' }
  | { kind: 'files'; repos: OrchestraRepoChanges[]; fileCount: number; additions: number; deletions: number }

/** What the Changes view shows of `getReview`: changed files with their counts, per repository with Git. */
export function describeMemberChanges(data: MultiReviewData): OrchestraChanges {
  const withGit = data.repos.filter((repo) => repo.error !== 'no-repo')
  if (withGit.length === 0) return { kind: 'no-git' }
  const repos: OrchestraRepoChanges[] = withGit.map((repo) => ({
    name: repo.linkName,
    branch: repo.branch,
    source: repo.diffSource,
    files: parseUnifiedDiff(repo.diff).map((file) => ({
      path: file.path,
      additions: file.lines.filter((line) => line.kind === 'add').length,
      deletions: file.lines.filter((line) => line.kind === 'del').length,
      // The file's row already names it: Git's header lines (index, ---/+++, modes) would only repeat it.
      lines: file.lines.filter((line) => line.kind !== 'meta'),
    })),
  }))
  const files = repos.flatMap((repo) => repo.files)
  if (files.length === 0) return { kind: 'empty', branch: repos[0].branch, source: repos[0].source }
  return {
    kind: 'files',
    repos: repos.filter((repo) => repo.files.length > 0),
    fileCount: files.length,
    additions: files.reduce((sum, file) => sum + file.additions, 0),
    deletions: files.reduce((sum, file) => sum + file.deletions, 0),
  }
}
