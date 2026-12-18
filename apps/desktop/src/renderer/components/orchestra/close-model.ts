import type {
  OrchestraCloseAction,
  OrchestraClosePreview,
  OrchestraClosePreviewEntry,
  OrchestraCloseRequest,
  OrchestraCloseResult,
} from '../../../shared/orchestra'

/**
 * What the "Close group" dialog shows and sends, from the host's preview and the person's choices. Closing never
 * loses work silently: deleting a conversation whose own worktree has uncommitted changes needs the explicit
 * "Discard uncommitted changes" choice, and without it that conversation is left as it is.
 */

export interface CloseSelection {
  action: OrchestraCloseAction
  /** Conversations the person unchecked: they stay untouched. */
  keep: ReadonlySet<string>
  /** The explicit "Discard uncommitted changes" checkbox; it only counts while deleting such a conversation. */
  discard: boolean
}

export const defaultCloseSelection = (): CloseSelection => ({ action: 'archive', keep: new Set(), discard: false })

export type CloseWarningKind = 'running' | 'uncommittedSkipped' | 'uncommittedDiscarded' | 'unpublished'
export type CloseWarningTone = 'warn' | 'danger' | 'muted'

export interface CloseWarning {
  kind: CloseWarningKind
  tone: CloseWarningTone
}

export interface CloseEntryModel {
  entry: OrchestraClosePreviewEntry
  isRoot: boolean
  /** Checked: the conversation closes. */
  selected: boolean
  warnings: CloseWarning[]
  /** Selected, but the host will refuse it (uncommitted changes, no discard). */
  skipped: boolean
}

export interface CloseModel {
  /** The root first ("This chat"), then the members in the host's order. */
  entries: CloseEntryModel[]
  selectedCount: number
  /** Selected conversations, while deleting, whose own worktree has uncommitted changes. */
  uncommitted: OrchestraClosePreviewEntry[]
  /** Show the "Discard uncommitted changes" checkbox. */
  showDiscard: boolean
  /** What the host is expected to close: what the person selected, minus what it will refuse. */
  expectedClosedIds: string[]
  request: OrchestraCloseRequest
  /** The confirm button: its catalog key, the count it names, and whether it is the destructive variant. */
  confirm: {
    key: 'orchestra.close.confirmArchive' | 'orchestra.close.confirmDelete'
    count: number
    destructive: boolean
  }
  canConfirm: boolean
}

/** The worktree is this conversation's alone and holds uncommitted changes: deleting it would lose them. */
export const hasOwnUncommittedChanges = (entry: OrchestraClosePreviewEntry): boolean =>
  entry.ownsWorktree && entry.uncommittedChanges === true

export function buildCloseModel(preview: OrchestraClosePreview, selection: CloseSelection): CloseModel {
  const deleting = selection.action === 'delete'
  const all = [{ entry: preview.root, isRoot: true }, ...preview.members.map((entry) => ({ entry, isRoot: false }))]
  const selectedEntries = all.filter(({ entry }) => !selection.keep.has(entry.conversationId))
  const uncommitted = deleting ? selectedEntries.map(({ entry }) => entry).filter(hasOwnUncommittedChanges) : []
  const discard = deleting && selection.discard && uncommitted.length > 0

  const entries: CloseEntryModel[] = all.map(({ entry, isRoot }) => {
    const selected = !selection.keep.has(entry.conversationId)
    const warnings: CloseWarning[] = []
    const ownUncommitted = deleting && hasOwnUncommittedChanges(entry)
    if (selected) {
      if (entry.running) warnings.push({ kind: 'running', tone: 'warn' })
      if (ownUncommitted)
        warnings.push(
          discard ? { kind: 'uncommittedDiscarded', tone: 'danger' } : { kind: 'uncommittedSkipped', tone: 'warn' }
        )
      if (deleting && entry.unpublishedCommits === true) warnings.push({ kind: 'unpublished', tone: 'muted' })
    }
    return { entry, isRoot, selected, warnings, skipped: selected && ownUncommitted && !discard }
  })

  const expectedClosedIds = entries
    .filter((item) => item.selected && !item.skipped)
    .map((item) => item.entry.conversationId)
  return {
    entries,
    selectedCount: selectedEntries.length,
    uncommitted,
    showDiscard: uncommitted.length > 0,
    expectedClosedIds,
    request: {
      rootConversationId: preview.rootConversationId,
      action: selection.action,
      keepConversationIds: entries.filter((item) => !item.selected).map((item) => item.entry.conversationId),
      discardUncommittedChanges: discard,
    },
    confirm: {
      key: deleting ? 'orchestra.close.confirmDelete' : 'orchestra.close.confirmArchive',
      count: expectedClosedIds.length,
      destructive: deleting,
    },
    canConfirm: expectedClosedIds.length > 0,
  }
}

/** Checks or unchecks one conversation, returning a new selection. */
export function toggleCloseEntry(selection: CloseSelection, conversationId: string): CloseSelection {
  const keep = new Set(selection.keep)
  if (keep.has(conversationId)) keep.delete(conversationId)
  else keep.add(conversationId)
  return { ...selection, keep }
}

type Translate = (key: string, options?: Record<string, unknown>) => string

export interface CloseResultToast {
  tone: 'ok' | 'warn' | 'error'
  icon: 'check' | 'trash' | 'alert'
  title: string
  description?: string
  durationMs?: number
}

/** One toast for the whole close: what closed, what did not and why, and the branches kept for their commits. */
export function closeResultToast(
  result: OrchestraCloseResult,
  names: ReadonlyMap<string, string>,
  t: Translate
): CloseResultToast {
  const closed = result.closed.length
  const title =
    closed === 0
      ? t('orchestra.close.result.nothing')
      : t(result.action === 'delete' ? 'orchestra.close.result.deleted' : 'orchestra.close.result.archived', {
          count: closed,
        })
  const lines: string[] = []
  if (result.failed.length > 0) {
    const list = result.failed
      .map((failure) => {
        const name = names.get(failure.conversationId) ?? failure.conversationId
        const reason =
          failure.error === 'failed'
            ? t('orchestra.close.reason.failed', { message: failure.message })
            : t(`orchestra.close.reason.${failure.error}`)
        return t('orchestra.close.result.failure', { name, reason })
      })
      .join('; ')
    lines.push(t('orchestra.close.result.failed', { count: result.failed.length, list }))
  }
  if (result.preservedBranches.length > 0) {
    const list = [...new Set(result.preservedBranches.map((item) => item.branch))].join(', ')
    lines.push(t('orchestra.close.result.preserved', { count: result.preservedBranches.length, list }))
  }
  const failed = result.failed.length > 0
  return {
    tone: failed ? (closed > 0 ? 'warn' : 'error') : 'ok',
    icon: failed ? 'alert' : result.action === 'delete' ? 'trash' : 'check',
    title,
    // The toast shows its description as one paragraph: each line is a sentence of its own.
    ...(lines.length ? { description: lines.join(' ') } : {}),
    ...(failed || result.preservedBranches.length > 0 ? { durationMs: 12_000 } : {}),
  }
}
