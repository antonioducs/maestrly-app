import { useEffect, useMemo, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import { AlertTriangle, Loader2, Sparkles, Square } from 'lucide-react'
import type { Conversation } from '../../../preload'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { StatusIcon, type AgentStatus } from './StatusIcon'
import {
  isConversationRunningStatus,
  summarizeConversationsForDeletion,
  type BulkDeleteProgress,
} from './conversation-selection'

export function BulkDeleteConversationsDialog({
  conversations,
  statuses,
  workspaceNames,
  busy,
  progress,
  error,
  onCancel,
  onConfirm,
}: {
  conversations: Conversation[]
  statuses: Readonly<Record<string, AgentStatus>>
  workspaceNames: ReadonlyMap<string, string>
  busy: boolean
  progress: BulkDeleteProgress | null
  error: string | null
  onCancel: () => void
  onConfirm: () => void
}) {
  const { t } = useTranslation('ui')
  const open = conversations.length > 0
  const confirmRef = useRef<HTMLButtonElement>(null)
  // Keep the last non-empty list while the dialog fades out so its text does not flash empty.
  const lastConversationsRef = useRef<Conversation[]>([])
  if (open) lastConversationsRef.current = conversations
  const shown = open ? conversations : lastConversationsRef.current

  const summary = useMemo(() => summarizeConversationsForDeletion(shown, statuses), [shown, statuses])

  useEffect(() => {
    if (!open) return
    const frame = requestAnimationFrame(() => confirmRef.current?.focus({ preventScroll: true }))
    return () => cancelAnimationFrame(frame)
  }, [open])

  const descriptionKey =
    summary.standaloneCount === summary.total
      ? 'sidebar.select.deleteDialog.descStandalone'
      : summary.worktreeCount > 0 && summary.standaloneCount === 0
        ? 'sidebar.select.deleteDialog.descWorktree'
        : summary.worktreeCount > 0
          ? 'sidebar.select.deleteDialog.descMixed'
          : 'sidebar.select.deleteDialog.descLocal'

  return (
    <Dialog open={open} onOpenChange={(next) => !next && !busy && onCancel()}>
      <DialogContent
        data-testid="sidebar-bulk-delete-dialog"
        closeLabel={t('common.close')}
        className="flex max-h-[min(85vh,640px)] w-[calc(100vw-2rem)] max-w-md flex-col gap-0 p-0"
        onOpenAutoFocus={(event) => {
          event.preventDefault()
          confirmRef.current?.focus({ preventScroll: true })
        }}
        onEscapeKeyDown={(event) => busy && event.preventDefault()}
        onPointerDownOutside={(event) => busy && event.preventDefault()}
        onInteractOutside={(event) => busy && event.preventDefault()}
      >
        <DialogHeader className="shrink-0 px-6 pb-4 pt-6 pr-12">
          <DialogTitle>{t('sidebar.select.deleteDialog.title', { count: shown.length })}</DialogTitle>
          <DialogDescription className="text-[13px] leading-5">
            {t(descriptionKey, { count: shown.length })}
          </DialogDescription>
        </DialogHeader>

        <div className="min-h-0 flex-1 overflow-y-auto px-6 pb-4">
          <ul
            data-testid="sidebar-bulk-delete-list"
            className="divide-y divide-border overflow-hidden rounded-lg border border-border bg-white/[0.02]"
          >
            {shown.map((conv) => {
              const liveStatus = statuses[conv.id] ?? conv.status
              const running = isConversationRunningStatus(liveStatus)
              const workspaceName = conv.scope === 'project' ? workspaceNames.get(conv.workspaceId) : undefined
              const subtitle =
                conv.scope === 'standalone'
                  ? t('sidebar.select.deleteDialog.standalone')
                  : [workspaceName, conv.branch].filter(Boolean).join(' · ')
              return (
                <li
                  key={conv.id}
                  data-testid="sidebar-bulk-delete-item"
                  className="flex items-start gap-2.5 px-3 py-2"
                >
                  <span className="mt-0.5 inline-flex shrink-0">
                    <StatusIcon status={liveStatus} />
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="flex min-w-0 items-center gap-1.5">
                      <span className="min-w-0 truncate text-[12.5px] font-medium text-foreground">{conv.name}</span>
                      {conv.experience === 'maestro' && (
                        <span
                          className="inline-flex shrink-0 items-center text-amber-300/80"
                          title={t('sidebar.maestroConversation')}
                        >
                          <Sparkles aria-hidden="true" className="size-3" />
                        </span>
                      )}
                      {conv.archived === 1 && (
                        <span className="shrink-0 rounded bg-white/[0.06] px-1.5 py-px text-[10px] font-medium text-muted-foreground">
                          {t('orchestra.close.archivedTag')}
                        </span>
                      )}
                    </div>
                    {subtitle && <span className="mt-0.5 block truncate text-[11px] text-muted-foreground">{subtitle}</span>}
                    {running && (
                      <span className="mt-1 flex items-center gap-1 text-[11px] text-artifact-warn">
                        <Square aria-hidden="true" className="size-2.5 shrink-0" />
                        {t('sidebar.select.deleteDialog.runningRow')}
                      </span>
                    )}
                  </div>
                </li>
              )
            })}
          </ul>

          {summary.runningCount > 0 && (
            <p
              data-testid="sidebar-bulk-delete-running-warning"
              className="mt-3 flex items-start gap-2 rounded-md border border-artifact-warn/25 bg-artifact-warn/[0.08] px-3 py-2 text-[12px] leading-relaxed text-foreground"
            >
              <AlertTriangle aria-hidden="true" className="mt-0.5 size-3.5 shrink-0 text-artifact-warn" />
              <span>{t('sidebar.select.deleteDialog.runningWarning', { count: summary.runningCount })}</span>
            </p>
          )}

          {error && (
            <p role="alert" data-testid="sidebar-bulk-delete-error" className="mt-3 text-[12px] leading-5 text-destructive">
              {error}
            </p>
          )}
        </div>

        <DialogFooter className="shrink-0 gap-2 border-t border-border px-6 py-4">
          <Button variant="ghost" size="sm" onClick={onCancel} disabled={busy}>
            {t('common.cancel')}
          </Button>
          <Button
            ref={confirmRef}
            data-testid="sidebar-bulk-delete-confirm"
            variant="destructive"
            size="sm"
            disabled={busy || shown.length === 0}
            onClick={onConfirm}
          >
            {busy && <Loader2 aria-hidden="true" className="animate-spin motion-reduce:animate-none" />}
            {busy
              ? progress && progress.total > 1
                ? t('sidebar.select.deleteDialog.deletingProgress', {
                    completed: Math.min(progress.completed, progress.total),
                    total: progress.total,
                  })
                : t('sidebar.select.deleteDialog.deleting')
              : t('sidebar.select.deleteDialog.confirm', { count: shown.length })}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
