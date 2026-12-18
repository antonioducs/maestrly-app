import { useTranslation } from 'react-i18next'
import { AudioLines } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'

/** Whether the title bar shows the button: the chat started someone still at work, or its Orchestra tab is open. */
export const showOrchestraHeaderButton = (count: number, tabOpen: boolean): boolean => count > 0 || tabOpen

/**
 * The title bar's Orchestra button: how many conversations outside the archive this one started, counted from the
 * window's own lists. It toggles the drawer on the Orchestra tab.
 */
export function OrchestraHeaderButton({
  count,
  open,
  onToggle,
}: {
  count: number
  /** The drawer is open on the Orchestra tab. */
  open: boolean
  onToggle: () => void
}) {
  const { t } = useTranslation('ui')
  const hint = t(open ? 'orchestra.header.hideHint' : 'orchestra.header.showHint')
  return (
    <Button
      variant="ghost"
      size="sm"
      data-testid="orchestra-header-button"
      aria-pressed={open}
      aria-label={`${t('orchestra.header.label')} · ${t('orchestra.header.count', { count })}`}
      title={hint}
      onClick={onToggle}
      className={cn('h-7 min-w-0 shrink-0 gap-1.5 px-2 text-[11px]', open && 'bg-white/[0.08] text-foreground')}
    >
      <AudioLines aria-hidden="true" className="!size-3.5" />
      <span className="truncate">{t('orchestra.header.label')}</span>
      {count > 0 && (
        <span
          aria-hidden="true"
          className="inline-flex min-w-4 justify-center rounded bg-white/[0.08] px-1 text-[11px] font-medium tabular-nums text-foreground"
        >
          {count}
        </span>
      )}
    </Button>
  )
}
