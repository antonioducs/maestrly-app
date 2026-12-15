import { useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import {
  AlertTriangle,
  ArrowUpRight,
  CheckCheck,
  ChevronDown,
  ChevronRight,
  Clock,
  GitMerge,
  Layers,
  Loader2,
  Pause,
  Play,
  RotateCcw,
  X,
  XCircle,
} from 'lucide-react'
import { ConfirmDialog } from '@/components/ui/confirm-dialog'
import { cn } from '@/lib/utils'
import type { MaestroQueueItem } from '../../../shared/maestro-swarm'

export interface MaestroQueueNotice {
  resolved: number
  unavailable: number
}

export type MaestroQueueGroup =
  { kind: 'batch'; batchId: string; items: MaestroQueueItem[] } | { kind: 'single'; item: MaestroQueueItem }

export interface MaestroQueuePanelProps {
  mode: 'queue' | 'history'
  items: MaestroQueueItem[]
  nextCursor: string | null
  paused: boolean
  mergedPending: number
  loading: boolean
  loadingMore: boolean
  mutating: boolean
  error: string | null
  now: number
  selectedIds: ReadonlySet<string>
  expandedIds: ReadonlySet<string>
  notice: MaestroQueueNotice | null
  confirmingDismiss: boolean
  onToggleSelect: (messageId: string) => void
  onToggleSelectAll: (selectableIds: string[]) => void
  onToggleExpand: (messageId: string) => void
  onTogglePause: (paused: boolean) => void
  onCancelItems: (messageIds: string[]) => void
  onRequestDismissMerged: () => void
  onCancelDismissMerged: () => void
  onConfirmDismissMerged: () => void
  onDismissNotice: () => void
  onLoadMore: () => void
  onRetry: () => void
  onOpenConversation: (conversationId: string) => void
}

const QUEUE_PHASE_BADGE_CLASS: Record<MaestroQueueItem['phase'], string> = {
  queued: 'border-sky-400/25 bg-sky-400/[0.08] text-sky-300',
  delivered: 'border-emerald-400/25 bg-emerald-400/[0.08] text-emerald-300',
  reported: 'border-emerald-400/25 bg-emerald-400/[0.08] text-emerald-300',
  failed: 'border-red-400/25 bg-red-400/[0.08] text-red-300',
  cancelled: 'border-white/[0.1] bg-white/[0.04] text-muted-foreground',
  dismissed: 'border-white/[0.1] bg-white/[0.04] text-muted-foreground',
}

const RESULT_STATUS_TEXT_CLASS: Record<NonNullable<MaestroQueueItem['resultStatus']>, string> = {
  success: 'text-emerald-300',
  error: 'text-red-300',
  cancelled: 'text-muted-foreground',
}

/**
 * Group deliveries sharing a non-null `batchId` (2+ items) into a single visual group positioned where the first item
 * appeared, while keeping unbatched and singleton items ungrouped.
 */
export function groupQueueItems(items: MaestroQueueItem[]): MaestroQueueGroup[] {
  const counts = new Map<string, number>()
  for (const item of items) {
    if (!item.batchId) continue
    counts.set(item.batchId, (counts.get(item.batchId) ?? 0) + 1)
  }

  const groups: MaestroQueueGroup[] = []
  const batchGroups = new Map<string, { kind: 'batch'; batchId: string; items: MaestroQueueItem[] }>()

  for (const item of items) {
    if (item.batchId && (counts.get(item.batchId) ?? 0) >= 2) {
      let group = batchGroups.get(item.batchId)
      if (!group) {
        group = { kind: 'batch', batchId: item.batchId, items: [] }
        batchGroups.set(item.batchId, group)
        groups.push(group)
      }
      group.items.push(item)
    } else {
      groups.push({ kind: 'single', item })
    }
  }

  return groups
}

/** Concise human duration for queue wait times. */
export function formatQueueDuration(ms: number, lessThanSecondLabel: string): string {
  const safeMs = Number.isFinite(ms) ? Math.max(0, ms) : 0
  if (safeMs < 1_000) return lessThanSecondLabel
  const totalSeconds = Math.floor(safeMs / 1_000)
  const seconds = totalSeconds % 60
  const totalMinutes = Math.floor(totalSeconds / 60)
  const minutes = totalMinutes % 60
  const totalHours = Math.floor(totalMinutes / 60)
  const hours = totalHours % 24
  const days = Math.floor(totalHours / 24)

  if (days > 0) return hours > 0 ? `${days}d ${hours}h` : `${days}d`
  if (totalHours > 0) return minutes > 0 ? `${totalHours}h ${minutes}m` : `${totalHours}h`
  if (totalMinutes > 0) return seconds > 0 ? `${totalMinutes}m ${seconds}s` : `${totalMinutes}m`
  return `${seconds}s`
}

function shortBatchTag(batchId: string): string {
  return batchId.length > 8 ? batchId.slice(-6) : batchId
}

function QueueItemRow({
  item,
  mode,
  now,
  selected,
  expanded,
  mutating,
  inBatch,
  onToggleSelect,
  onToggleExpand,
  onCancel,
  onOpenConversation,
}: {
  item: MaestroQueueItem
  mode: 'queue' | 'history'
  now: number
  selected: boolean
  expanded: boolean
  mutating: boolean
  inBatch: boolean
  onToggleSelect: (messageId: string) => void
  onToggleExpand: (messageId: string) => void
  onCancel: (messageId: string) => void
  onOpenConversation: (conversationId: string) => void
}) {
  const { t } = useTranslation('chat')
  const isQueueMode = mode === 'queue'
  const canModify = isQueueMode && item.phase === 'queued' && !item.inFlight
  const waitMs =
    item.phase === 'queued'
      ? Math.max(0, now - item.createdAt)
      : Math.max(0, (item.admittedAt ?? item.updatedAt) - item.createdAt)
  const duration = formatQueueDuration(waitMs, t('maestro.queue.durationLessThanSecond'))
  const waitLabel =
    item.phase === 'queued' ? t('maestro.queue.waiting', { duration }) : t('maestro.queue.wait', { duration })
  const attemptsLabel =
    item.attempts === null
      ? t('maestro.queue.attemptsUnknown')
      : t('maestro.queue.attemptsCount', { count: item.attempts })
  const previewText = item.preview.trim()
  const previewId = `maestro-queue-preview-${item.messageId}`
  const displayTitle = item.title || item.taskKey
  const displayAgent = item.agent || item.fromConversationId

  return (
    <div
      data-testid="maestro-queue-item"
      data-message-id={item.messageId}
      data-queue-phase={item.phase}
      className={cn(
        'rounded-lg border px-2.5 py-2 transition',
        inBatch ? 'border-white/[0.06] bg-black/25' : 'border-white/[0.06] bg-black/15 hover:border-white/[0.1]',
        selected && 'border-amber-400/35 bg-amber-400/[0.05]'
      )}
    >
      <div className="flex items-start gap-2">
        {isQueueMode && (
          <input
            type="checkbox"
            checked={selected}
            disabled={mutating || !canModify}
            onChange={() => onToggleSelect(item.messageId)}
            aria-label={t('maestro.queue.selectItem', { title: displayTitle })}
            title={item.inFlight ? t('maestro.queue.inFlightCannotCancel') : undefined}
            className="mt-0.5 size-3.5 shrink-0 cursor-pointer rounded border-white/20 bg-black/30 accent-amber-400 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-amber-300/70 disabled:cursor-not-allowed disabled:opacity-45"
          />
        )}

        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-x-1.5 gap-y-1">
            <button
              type="button"
              onClick={() => onOpenConversation(item.fromConversationId)}
              title={t('maestro.queue.openOrigin', { agent: displayAgent })}
              className="inline-flex max-w-full min-w-0 items-center gap-0.5 rounded bg-white/[0.05] px-1.5 py-0.5 text-[10px] font-medium text-sky-300 transition hover:bg-white/[0.1] hover:text-sky-200 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-amber-300/70"
            >
              <span className="truncate">{displayAgent}</span>
              <ArrowUpRight className="size-2.5 shrink-0 opacity-80" aria-hidden="true" />
            </button>

            <span className="min-w-0 flex-1 truncate text-[11px] font-medium text-foreground" title={displayTitle}>
              {displayTitle}
            </span>

            {item.taskKey && item.taskKey !== displayTitle && (
              <span
                title={item.taskKey}
                className="max-w-28 truncate rounded bg-white/[0.04] px-1 py-0.5 font-mono text-[9.5px] text-muted-foreground"
              >
                {item.taskKey}
              </span>
            )}

            {item.taskPhase === 'merged' && (
              <span
                data-testid="maestro-queue-merged-badge"
                className="inline-flex shrink-0 items-center gap-0.5 rounded border border-emerald-400/25 bg-emerald-400/[0.08] px-1.5 py-0.5 text-[9.5px] font-medium text-emerald-300"
              >
                <GitMerge className="size-2.5" aria-hidden="true" />
                {t('maestro.queue.mergedMarker')}
              </span>
            )}

            {item.inFlight && (
              <span className="inline-flex shrink-0 items-center gap-1 rounded border border-amber-400/30 bg-amber-400/[0.1] px-1.5 py-0.5 text-[9.5px] font-medium text-amber-200">
                <Loader2 className="size-2.5 animate-spin" aria-hidden="true" />
                {t('maestro.queue.inFlight')}
              </span>
            )}

            <span
              className={cn(
                'inline-flex shrink-0 items-center rounded border px-1.5 py-0.5 text-[9.5px] font-medium leading-none',
                QUEUE_PHASE_BADGE_CLASS[item.phase]
              )}
            >
              {t(`maestro.queue.phase.${item.phase}`)}
            </span>

            {item.resultStatus && (
              <span className={cn('shrink-0 text-[9.5px] font-medium', RESULT_STATUS_TEXT_CLASS[item.resultStatus])}>
                {t('maestro.queue.workerOutcome', { status: t(`maestro.queue.resultStatus.${item.resultStatus}`) })}
              </span>
            )}

            {isQueueMode && (
              <button
                type="button"
                disabled={mutating || !canModify}
                onClick={() => onCancel(item.messageId)}
                title={item.inFlight ? t('maestro.queue.inFlightCannotCancel') : t('maestro.queue.cancel')}
                className="ml-auto inline-flex shrink-0 items-center gap-0.5 rounded px-1.5 py-0.5 text-[10px] text-muted-foreground transition hover:bg-red-400/[0.12] hover:text-red-300 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-amber-300/70 disabled:cursor-not-allowed disabled:opacity-40"
              >
                <XCircle className="size-3" aria-hidden="true" />
                <span>{t('maestro.queue.cancel')}</span>
              </button>
            )}
          </div>

          <div className="mt-1 flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-[10px] tabular-nums text-muted-foreground">
            <span className="inline-flex items-center gap-1">
              <Clock className="size-2.5 shrink-0 opacity-75" aria-hidden="true" />
              {waitLabel}
            </span>
            <span>{attemptsLabel}</span>
            <span className="opacity-75">{t(`maestro.queue.kind.${item.kind}`)}</span>
          </div>

          {item.reason && (
            <p
              className={cn(
                'mt-1 break-words text-[10.5px] leading-snug',
                item.phase === 'failed' ? 'text-red-300/90' : 'text-amber-200/80'
              )}
            >
              {item.reason}
            </p>
          )}

          {previewText.length > 0 && (
            <div className="mt-1.5">
              <button
                type="button"
                aria-expanded={expanded}
                aria-controls={previewId}
                onClick={() => onToggleExpand(item.messageId)}
                className="flex w-full min-w-0 items-center gap-1 rounded py-0.5 text-left text-[10px] text-muted-foreground transition hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-amber-300/70"
              >
                {expanded ? (
                  <ChevronDown className="size-3 shrink-0" aria-hidden="true" />
                ) : (
                  <ChevronRight className="size-3 shrink-0" aria-hidden="true" />
                )}
                <span className="shrink-0 font-medium">
                  {expanded ? t('maestro.queue.hidePreview') : t('maestro.queue.showPreview')}
                </span>
                {!expanded && <span className="min-w-0 truncate opacity-70">{previewText}</span>}
              </button>
              {expanded && (
                <pre
                  id={previewId}
                  className="mt-1 max-h-36 overflow-y-auto whitespace-pre-wrap break-words rounded border border-white/[0.06] bg-black/30 px-2 py-1.5 font-mono text-[10.5px] leading-relaxed text-foreground/90"
                >
                  {item.preview}
                </pre>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}

export function MaestroQueuePanel({
  mode,
  items,
  nextCursor,
  paused,
  mergedPending,
  loading,
  loadingMore,
  mutating,
  error,
  now,
  selectedIds,
  expandedIds,
  notice,
  confirmingDismiss,
  onToggleSelect,
  onToggleSelectAll,
  onToggleExpand,
  onTogglePause,
  onCancelItems,
  onRequestDismissMerged,
  onCancelDismissMerged,
  onConfirmDismissMerged,
  onDismissNotice,
  onLoadMore,
  onRetry,
  onOpenConversation,
}: MaestroQueuePanelProps) {
  const { t } = useTranslation('chat')
  const isQueueMode = mode === 'queue'
  const groups = useMemo(() => groupQueueItems(items), [items])

  const selectableIds = useMemo(
    () => items.filter((item) => item.phase === 'queued' && !item.inFlight).map((item) => item.messageId),
    [items]
  )
  const activeSelectedIds = useMemo(
    () => selectableIds.filter((id) => selectedIds.has(id)),
    [selectableIds, selectedIds]
  )
  const selectedCount = activeSelectedIds.length
  const allSelected = selectableIds.length > 0 && selectedCount === selectableIds.length

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {isQueueMode && (
        <div className="shrink-0 space-y-1.5 border-b border-white/[0.07] bg-white/[0.015] px-2.5 py-2">
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              data-testid="maestro-queue-pause"
              disabled={mutating}
              onClick={() => onTogglePause(!paused)}
              className={cn(
                'inline-flex items-center gap-1 rounded-md border px-2 py-1 text-[10.5px] font-medium transition focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-amber-300/70 disabled:opacity-50',
                paused
                  ? 'border-amber-400/35 bg-amber-400/[0.14] text-amber-200 hover:bg-amber-400/[0.22]'
                  : 'border-white/[0.1] bg-white/[0.04] text-foreground hover:bg-white/[0.08]'
              )}
            >
              {paused ? (
                <Play className="size-3 fill-current" aria-hidden="true" />
              ) : (
                <Pause className="size-3" aria-hidden="true" />
              )}
              <span>{paused ? t('maestro.queue.resume') : t('maestro.queue.pause')}</span>
            </button>

            <button
              type="button"
              data-testid="maestro-queue-cancel-selected"
              disabled={mutating || selectedCount === 0}
              onClick={() => onCancelItems(activeSelectedIds)}
              className="inline-flex items-center gap-1 rounded-md border border-red-400/25 bg-red-400/[0.08] px-2 py-1 text-[10.5px] font-medium text-red-300 transition hover:bg-red-400/[0.16] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-amber-300/70 disabled:cursor-not-allowed disabled:opacity-45"
            >
              <XCircle className="size-3" aria-hidden="true" />
              <span>
                {selectedCount > 0
                  ? t('maestro.queue.cancelSelectedCount', { count: selectedCount })
                  : t('maestro.queue.cancelSelected')}
              </span>
            </button>

            {mergedPending > 0 && (
              <button
                type="button"
                data-testid="maestro-queue-dismiss"
                disabled={mutating}
                onClick={onRequestDismissMerged}
                className="inline-flex items-center gap-1 rounded-md border border-emerald-400/25 bg-emerald-400/[0.08] px-2 py-1 text-[10.5px] font-medium text-emerald-200 transition hover:bg-emerald-400/[0.16] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-amber-300/70 disabled:opacity-50"
              >
                <CheckCheck className="size-3" aria-hidden="true" />
                <span>{t('maestro.queue.dismissMerged', { count: mergedPending })}</span>
              </button>
            )}

            {selectableIds.length > 0 && (
              <button
                type="button"
                disabled={mutating}
                onClick={() => onToggleSelectAll(selectableIds)}
                className="ml-auto rounded px-1.5 py-0.5 text-[10px] text-muted-foreground transition hover:bg-white/[0.06] hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-amber-300/70 disabled:opacity-45"
              >
                {allSelected ? t('maestro.queue.clearSelection') : t('maestro.queue.selectAll')}
              </button>
            )}
          </div>

          {paused && (
            <div className="flex items-start gap-1.5 rounded-md border border-amber-400/20 bg-amber-400/[0.07] px-2 py-1.5 text-[10.5px] leading-snug text-amber-200">
              <Pause className="mt-0.5 size-3 shrink-0" aria-hidden="true" />
              <span>{t('maestro.queue.pausedBanner')}</span>
            </div>
          )}
        </div>
      )}

      {notice && notice.unavailable > 0 && (
        <div
          role="status"
          className="flex shrink-0 items-start gap-1.5 border-b border-amber-400/20 bg-amber-400/[0.08] px-2.5 py-1.5 text-[10.5px] leading-snug text-amber-200"
        >
          <AlertTriangle className="mt-0.5 size-3 shrink-0" aria-hidden="true" />
          <span className="min-w-0 flex-1">
            {notice.resolved > 0
              ? t('maestro.queue.unavailablePartial', { count: notice.unavailable, resolved: notice.resolved })
              : t('maestro.queue.unavailableOnly', { count: notice.unavailable })}
          </span>
          <button
            type="button"
            onClick={onDismissNotice}
            aria-label={t('maestro.queue.dismissNotice')}
            className="rounded p-0.5 text-amber-200/80 hover:bg-white/[0.08] hover:text-amber-100 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-amber-300/70"
          >
            <X className="size-3" />
          </button>
        </div>
      )}

      {error && (
        <div
          role="alert"
          className="flex shrink-0 items-center gap-2 border-b border-red-400/20 bg-red-400/[0.08] px-2.5 py-1.5 text-[10.5px] text-red-200"
        >
          <span className="min-w-0 flex-1 break-words">{error}</span>
          <button
            type="button"
            onClick={onRetry}
            className="inline-flex shrink-0 items-center gap-1 rounded border border-red-400/30 px-1.5 py-0.5 text-[10px] font-medium hover:bg-red-400/[0.15] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-amber-300/70"
          >
            <RotateCcw className="size-2.5" aria-hidden="true" />
            {t('maestro.queue.retry')}
          </button>
        </div>
      )}

      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-2">
        {loading && items.length === 0 ? (
          <div className="flex items-center justify-center gap-2 py-8 text-[11px] text-muted-foreground">
            <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
            <span>{t('maestro.queue.loading')}</span>
          </div>
        ) : groups.length === 0 ? (
          <div className="py-8 text-center text-[11px] text-muted-foreground">
            {isQueueMode
              ? paused
                ? t('maestro.queue.emptyQueuePaused')
                : t('maestro.queue.emptyQueue')
              : t('maestro.queue.emptyHistory')}
          </div>
        ) : (
          <div className="space-y-1.5">
            {groups.map((group) =>
              group.kind === 'batch' ? (
                <div
                  key={`batch:${group.batchId}`}
                  data-testid="maestro-queue-batch"
                  data-batch-id={group.batchId}
                  className="rounded-lg border border-white/[0.08] border-l-2 border-l-sky-400/50 bg-white/[0.02] p-1.5"
                >
                  <div className="mb-1.5 flex items-center gap-1.5 px-1 text-[10px] font-medium text-sky-200/90">
                    <Layers className="size-3 shrink-0 text-sky-300" aria-hidden="true" />
                    <span>{t('maestro.queue.batchTitle', { count: group.items.length })}</span>
                    <span className="ml-auto font-mono text-[9.5px] text-muted-foreground">
                      #{shortBatchTag(group.batchId)}
                    </span>
                  </div>
                  <div className="space-y-1">
                    {group.items.map((item) => (
                      <QueueItemRow
                        key={item.messageId}
                        item={item}
                        mode={mode}
                        now={now}
                        selected={selectedIds.has(item.messageId)}
                        expanded={expandedIds.has(item.messageId)}
                        mutating={mutating}
                        inBatch={true}
                        onToggleSelect={onToggleSelect}
                        onToggleExpand={onToggleExpand}
                        onCancel={(id) => onCancelItems([id])}
                        onOpenConversation={onOpenConversation}
                      />
                    ))}
                  </div>
                </div>
              ) : (
                <QueueItemRow
                  key={group.item.messageId}
                  item={group.item}
                  mode={mode}
                  now={now}
                  selected={selectedIds.has(group.item.messageId)}
                  expanded={expandedIds.has(group.item.messageId)}
                  mutating={mutating}
                  inBatch={false}
                  onToggleSelect={onToggleSelect}
                  onToggleExpand={onToggleExpand}
                  onCancel={(id) => onCancelItems([id])}
                  onOpenConversation={onOpenConversation}
                />
              )
            )}

            {nextCursor !== null && (
              <button
                type="button"
                disabled={loadingMore}
                onClick={onLoadMore}
                className="flex w-full items-center justify-center gap-1.5 rounded-lg border border-white/[0.08] bg-white/[0.03] px-3 py-1.5 text-[11px] font-medium text-muted-foreground transition hover:bg-white/[0.07] hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-amber-300/70 disabled:opacity-50"
              >
                {loadingMore && <Loader2 className="size-3 animate-spin" aria-hidden="true" />}
                <span>{t('maestro.queue.loadMore')}</span>
              </button>
            )}
          </div>
        )}
      </div>

      {confirmingDismiss && mergedPending > 0 && (
        <ConfirmDialog
          title={t('maestro.queue.dismissMergedTitle')}
          message={t('maestro.queue.dismissMergedMessage', { count: mergedPending })}
          confirmLabel={t('maestro.queue.dismissMergedConfirm', { count: mergedPending })}
          cancelLabel={t('maestro.queue.keep')}
          busy={mutating}
          error={error}
          onCancel={onCancelDismissMerged}
          onConfirm={onConfirmDismissMerged}
        />
      )}
    </div>
  )
}
