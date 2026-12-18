import { useTranslation } from 'react-i18next'
import { AudioLines } from 'lucide-react'
import { cn } from '@/lib/utils'

/** How many live conversations a root row runs; stays in sight on hover, unlike the time it sits next to. */
export function OrchestraCountBadge({ count, className }: { count: number; className?: string }) {
  const { t } = useTranslation('ui')
  const label = t('sidebar.orchestraAgents', { count })
  return (
    <span
      data-testid="orchestra-member-count"
      role="img"
      aria-label={label}
      title={label}
      className={cn(
        'flex shrink-0 items-center gap-0.5 rounded bg-white/[0.05] px-1 text-[10px] tabular-nums leading-4 text-muted-foreground',
        className
      )}
    >
      <AudioLines className="size-3" aria-hidden="true" />
      {count}
    </span>
  )
}
