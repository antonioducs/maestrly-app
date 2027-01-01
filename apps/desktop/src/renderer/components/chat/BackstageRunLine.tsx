import { useTranslation } from 'react-i18next'
import { ChevronRight, Loader2, Route } from 'lucide-react'
import type { ChatBackstageRun } from '../../../shared/maestro-backstage'

/**
 * The one line the conversation keeps of a stretch of backstage work, in place of the returns and reviews themselves.
 * It opens them in the side panel.
 */
export function BackstageRunLine({
  run,
  live,
  onOpen,
}: {
  /** Null while the first return of a live stretch is not counted yet. */
  run: ChatBackstageRun | null
  live: boolean
  onOpen?: (run: ChatBackstageRun | null) => void
}) {
  const { t } = useTranslation('chat')
  const counts = [
    // While the stretch is open, the newest return is still being handled.
    run && run.returns > 0
      ? t(live ? 'maestro.backstage.returnsSoFar' : 'maestro.backstage.returns', { count: run.returns })
      : null,
    run && run.merged > 0 ? t('maestro.backstage.merged', { count: run.merged }) : null,
  ].filter(Boolean)
  const text = live
    ? [t('maestro.backstage.working'), ...counts].join(' · ')
    : counts.length
      ? counts.join(', ')
      : t('maestro.backstage.worked')
  return (
    <button
      type="button"
      data-testid="maestro-backstage-line"
      data-live={live || undefined}
      onClick={() => onOpen?.(run)}
      disabled={!onOpen}
      title={t('maestro.backstage.open')}
      className="group/line -mx-1.5 flex w-fit max-w-full items-center gap-2 rounded-md px-1.5 py-0.5 text-left text-[13px] text-muted-foreground transition-colors enabled:hover:bg-white/[0.04] enabled:hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
    >
      {live ? (
        <Loader2 className="size-3.5 shrink-0 animate-spin motion-reduce:animate-none" aria-hidden="true" />
      ) : (
        <Route className="size-3.5 shrink-0 opacity-80" aria-hidden="true" />
      )}
      <span className="min-w-0 truncate tabular-nums">{text}</span>
      {onOpen && (
        <ChevronRight
          className="size-3.5 shrink-0 opacity-60 transition-transform group-hover/line:translate-x-0.5 motion-reduce:transition-none"
          aria-hidden="true"
        />
      )}
    </button>
  )
}
