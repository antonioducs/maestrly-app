import type { ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { Circle, CircleDot, HelpCircle, Loader2, ShieldAlert } from 'lucide-react'

export type AgentStatus = 'idle' | 'working' | 'ready' | 'waiting' | 'asking' | 'error'

const LOOK: Record<AgentStatus, { color: string; icon: ReactNode }> = {
  working: { color: 'animate-breathe text-status-working', icon: <Loader2 className="size-3.5 animate-spin" /> },
  ready: { color: 'text-status-ready', icon: <CircleDot className="size-3.5" /> },
  waiting: { color: 'text-status-waiting', icon: <ShieldAlert className="size-3.5" /> },
  asking: { color: 'text-status-waiting', icon: <HelpCircle className="size-3.5" /> },
  error: { color: 'text-status-error', icon: <CircleDot className="size-3.5" /> },
  idle: { color: 'text-muted-foreground', icon: <Circle className="size-3.5" /> },
}

/**
 * `label` names the status on hover and for assistive technology when the default does not fit, such as a root row
 * whose status summarizes the conversations it started. Without one, only waiting and error are named.
 */
export function StatusIcon({ status, label }: { status: AgentStatus; label?: string }) {
  const { t } = useTranslation('ui')
  const look = LOOK[status] ?? LOOK.idle
  const name =
    label ??
    (status === 'waiting' ? t('sidebar.statusWaiting') : status === 'error' ? t('sidebar.statusError') : undefined)
  return (
    <span
      role={name ? 'img' : undefined}
      aria-label={name}
      title={name}
      className={`inline-flex shrink-0 ${look.color}`}
    >
      {look.icon}
    </span>
  )
}
