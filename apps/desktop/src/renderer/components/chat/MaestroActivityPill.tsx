import { useTranslation } from 'react-i18next'
import { Loader2, Pause, Route } from 'lucide-react'
import { useChatSourceFocus } from '@/lib/chat-window-context'
import { useHostId } from '@/lib/hosts/host-context'
import { openOrchestraPanel } from '@/lib/orchestra-events'
import { type MaestroQueueState, useMaestroQueue, useMaestroSwarm } from '@/lib/use-maestro-swarm'
import { cn } from '@/lib/utils'
import type { MaestroSwarmTask } from '../../../shared/maestro-swarm'

/** The swarm's progress at a glance. Everything about it is one click away, in the backstage panel. */
export function MaestroActivityPillView({
  tasks,
  queue,
  onOpen,
}: {
  tasks: readonly MaestroSwarmTask[]
  queue: Pick<MaestroQueueState, 'pending' | 'history' | 'paused'>
  onOpen: () => void
}) {
  const { t } = useTranslation('chat')
  const merged = tasks.filter((task) => task.phase === 'merged').length
  const total = tasks.filter((task) => task.phase !== 'cancelled').length
  const active =
    tasks.some((task) => task.phase === 'implementing' || task.phase === 'planning') ||
    (queue.pending > 0 && !queue.paused)
  if (tasks.length === 0 && queue.pending === 0 && queue.history === 0 && !queue.paused) return null
  return (
    <button
      type="button"
      data-testid="maestro-activity-pill"
      onClick={onOpen}
      title={t('maestro.backstage.open')}
      className={cn(
        'flex max-w-[min(28rem,calc(100vw-1.5rem))] items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] shadow-lg transition focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-amber-300/70',
        queue.paused
          ? 'border-amber-400/45 bg-[color-mix(in_oklab,var(--color-amber-400)_14%,#1a1a1f)] text-amber-100 hover:bg-[color-mix(in_oklab,var(--color-amber-400)_20%,#1a1a1f)]'
          : active
            ? 'border-amber-400/35 bg-[color-mix(in_oklab,var(--color-amber-400)_12%,#1a1a1f)] text-amber-100 hover:bg-[color-mix(in_oklab,var(--color-amber-400)_18%,#1a1a1f)]'
            : 'border-white/[0.1] bg-[#1a1a1f] text-muted-foreground hover:bg-[#26262d] hover:text-foreground'
      )}
    >
      <Route
        aria-hidden="true"
        className={cn('size-3.5 shrink-0', active || queue.paused ? 'text-amber-300' : 'text-muted-foreground')}
      />
      {active && <Loader2 aria-hidden="true" className="size-3 shrink-0 animate-spin motion-reduce:animate-none" />}
      <span className="shrink-0 font-medium">{t('maestro.swarm.title')}</span>
      {tasks.length > 0 ? (
        <span className="shrink-0 tabular-nums opacity-85">{t('maestro.swarm.progress', { merged, total })}</span>
      ) : (
        queue.pending === 0 &&
        !queue.paused && (
          <span className="min-w-0 truncate tabular-nums opacity-85">
            · {t('maestro.swarm.pillHistory', { count: queue.history })}
          </span>
        )
      )}
      {queue.pending > 0 && (
        <span
          data-testid="maestro-pill-pending"
          className="inline-flex shrink-0 items-center rounded-full bg-sky-400/20 px-1.5 py-px text-[10px] font-medium tabular-nums text-sky-200"
        >
          {t('maestro.swarm.pillPending', { count: queue.pending })}
        </span>
      )}
      {queue.paused && (
        <span
          data-testid="maestro-pill-paused"
          className="inline-flex shrink-0 items-center gap-0.5 rounded-full bg-amber-400/20 px-1.5 py-px text-[10px] font-medium text-amber-200"
        >
          <Pause className="size-2.5 shrink-0" aria-hidden="true" />
          {t('maestro.swarm.pillPaused')}
        </span>
      )}
    </button>
  )
}

export function MaestroActivityPill({ conversationId }: { conversationId: string }) {
  const hostId = useHostId()
  const focusSource = useChatSourceFocus()
  const tasks = useMaestroSwarm(conversationId)
  const queue = useMaestroQueue(conversationId, 'summary')
  return (
    <MaestroActivityPillView
      tasks={tasks}
      queue={queue}
      onOpen={() => {
        openOrchestraPanel(hostId, conversationId, { view: 'backstage' })
        // A detached chat has no side panel of its own: the main window shows it.
        focusSource()
      }}
    />
  )
}
