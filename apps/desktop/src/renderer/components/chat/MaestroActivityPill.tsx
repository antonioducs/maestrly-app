import { type KeyboardEvent as ReactKeyboardEvent, type RefObject, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ArrowUpRight, Bot, Loader2, Pause, Route, Square, X } from 'lucide-react'
import { useChatDocument, useChatOwnerWindow, useChatSourceFocus } from '@/lib/chat-window-context'
import { useHostApi, useHostId } from '@/lib/hosts/host-context'
import { type MaestroQueueState, useMaestroQueue, useMaestroSwarm } from '@/lib/use-maestro-swarm'
import { cn } from '@/lib/utils'
import {
  SWARM_PHASE_DOT_CLASS,
  SWARM_PHASE_TEXT_CLASS,
  swarmPhaseLabel,
} from '@/components/sidebar/SwarmPhaseBadge'
import type { SubagentSessionSummary } from '../../../shared/chat'
import type { MaestroQueueView, MaestroSwarmTask } from '../../../shared/maestro-swarm'
import { openConversationById } from './ConversationDispatchCard'
import { type MaestroQueueNotice, MaestroQueuePanel } from './MaestroQueuePanel'
import { isSubagentSessionActive, SubagentActivityList } from './SubagentActivityPill'

export type MaestroActivityTab = 'agents' | 'queue' | 'history'

const ACTIVITY_TABS: readonly MaestroActivityTab[] = ['agents', 'queue', 'history']

export interface MaestroActivityPillViewProps {
  tasks: MaestroSwarmTask[]
  subagentSessions: SubagentSessionSummary[]
  queue: MaestroQueueState
  open: boolean
  activeTab: MaestroActivityTab
  stopping: boolean
  now: number
  selectedIds: ReadonlySet<string>
  expandedIds: ReadonlySet<string>
  notice: MaestroQueueNotice | null
  confirmingDismiss: boolean
  rootRef?: RefObject<HTMLDivElement | null>
  triggerRef?: RefObject<HTMLButtonElement | null>
  tabRefs?: RefObject<Record<MaestroActivityTab, HTMLButtonElement | null>>
  onToggleOpen: () => void
  onClose: () => void
  onSelectTab: (tab: MaestroActivityTab) => void
  onStopSwarm: () => void
  onOpenConversation: (conversationId: string) => void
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
}

function defaultTabForState(
  totalTasks: number,
  subagentCount: number,
  queue: Pick<MaestroQueueState, 'pending' | 'history' | 'paused'>
): MaestroActivityTab {
  if (totalTasks > 0 || subagentCount > 0) return 'agents'
  if (queue.pending > 0 || queue.paused) return 'queue'
  if (queue.history > 0) return 'history'
  return 'agents'
}

export function MaestroActivityPillView({
  tasks,
  subagentSessions,
  queue,
  open,
  activeTab,
  stopping,
  now,
  selectedIds,
  expandedIds,
  notice,
  confirmingDismiss,
  rootRef,
  triggerRef,
  tabRefs,
  onToggleOpen,
  onClose,
  onSelectTab,
  onStopSwarm,
  onOpenConversation,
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
}: MaestroActivityPillViewProps) {
  const { t } = useTranslation('chat')
  const orderedTasks = useMemo(() => [...tasks].sort((a, b) => a.createdAt - b.createdAt), [tasks])
  const activeSubagents = useMemo(() => subagentSessions.filter(isSubagentSessionActive), [subagentSessions])
  const hasActiveWorker = tasks.some((task) => task.phase === 'implementing' || task.phase === 'planning')
  const merged = tasks.filter((task) => task.phase === 'merged').length
  const total = tasks.length
  const activeTotal = tasks.filter((task) => task.phase !== 'cancelled').length
  const hasQueueOrHistory = queue.pending > 0 || queue.history > 0 || queue.paused
  const active = hasActiveWorker || activeSubagents.length > 0 || (queue.pending > 0 && !queue.paused)

  if (total === 0 && activeSubagents.length === 0 && !hasQueueOrHistory) return null

  const agentsCount = total + subagentSessions.length

  const handleTabKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>, index: number) => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return
    event.preventDefault()
    const nextIndex =
      event.key === 'Home'
        ? 0
        : event.key === 'End'
          ? ACTIVITY_TABS.length - 1
          : (index + (event.key === 'ArrowRight' ? 1 : ACTIVITY_TABS.length - 1)) % ACTIVITY_TABS.length
    const nextTab = ACTIVITY_TABS[nextIndex]
    onSelectTab(nextTab)
    tabRefs?.current[nextTab]?.focus({ preventScroll: true })
  }

  return (
    <div ref={rootRef} className="absolute bottom-3 right-[max(0.75rem,calc((100%_-_var(--container-3xl))/2))] z-10">
      {open && (
        <div className="absolute bottom-full right-0 mb-2 flex max-h-[min(65vh,34rem)] w-[min(32rem,calc(100vw-1.5rem))] flex-col overflow-hidden rounded-xl border border-white/[0.1] bg-[#15151a] shadow-xl">
          {total > 0 || hasQueueOrHistory ? (
            <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-white/[0.07] px-3 py-2">
              <Route className="size-4 shrink-0 text-amber-300" aria-hidden="true" />
              <span className="text-xs font-medium text-foreground">{t('maestro.swarm.title')}</span>
              {total > 0 && (
                <span className="text-[10px] tabular-nums text-muted-foreground">
                  {t('maestro.swarm.progress', { merged, total: activeTotal })}
                </span>
              )}
              <div className="ml-auto flex items-center gap-1.5">
                {hasActiveWorker && (
                  <button
                    type="button"
                    disabled={stopping}
                    onClick={onStopSwarm}
                    className="inline-flex items-center gap-1 rounded-md border border-red-400/25 bg-red-400/[0.08] px-2 py-0.5 text-[10px] font-medium text-red-300 transition hover:bg-red-400/[0.16] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-amber-300/70 disabled:opacity-50"
                  >
                    <Square className="size-2.5 fill-current" aria-hidden="true" />
                    {t('maestro.swarm.stop')}
                  </button>
                )}
                <button
                  type="button"
                  onClick={onClose}
                  aria-label={t('maestro.close')}
                  className="rounded p-0.5 text-muted-foreground hover:bg-white/[0.06] hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-amber-300/70"
                  title={t('maestro.close')}
                >
                  <X className="size-3.5" />
                </button>
              </div>
            </div>
          ) : (
            <div className="flex shrink-0 items-center gap-2 border-b border-white/[0.07] px-3 py-2">
              <Bot className="size-4 shrink-0 text-violet-300" aria-hidden="true" />
              <span className="text-xs font-medium text-foreground">{t('maestro.swarm.subagents')}</span>
              <span className="text-[10px] text-muted-foreground">{subagentSessions.length}</span>
              <button
                type="button"
                onClick={onClose}
                aria-label={t('maestro.close')}
                className="ml-auto rounded p-0.5 text-muted-foreground hover:bg-white/[0.06] hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-amber-300/70"
                title={t('maestro.close')}
              >
                <X className="size-3.5" />
              </button>
            </div>
          )}

          <div
            role="tablist"
            aria-label={t('maestro.swarm.tabsLabel')}
            className="flex shrink-0 items-center gap-1 overflow-x-auto border-b border-white/[0.07] px-2 pt-1"
          >
            {ACTIVITY_TABS.map((tab, index) => {
              const selected = activeTab === tab
              const testId =
                tab === 'queue'
                  ? 'maestro-queue-tab'
                  : tab === 'history'
                    ? 'maestro-history-tab'
                    : 'maestro-agents-tab'
              const count = tab === 'agents' ? agentsCount : tab === 'queue' ? queue.pending : queue.history
              return (
                <button
                  key={tab}
                  ref={(node) => {
                    if (tabRefs) tabRefs.current[tab] = node
                  }}
                  id={`maestro-activity-tab-${tab}`}
                  type="button"
                  role="tab"
                  data-testid={testId}
                  aria-selected={selected}
                  aria-controls={`maestro-activity-panel-${tab}`}
                  tabIndex={selected ? 0 : -1}
                  onClick={() => onSelectTab(tab)}
                  onKeyDown={(event) => handleTabKeyDown(event, index)}
                  className={cn(
                    'inline-flex items-center gap-1.5 border-b-2 px-2.5 py-1.5 text-[11px] font-medium transition focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-amber-300/70',
                    selected
                      ? 'border-amber-300 text-foreground'
                      : 'border-transparent text-muted-foreground hover:text-foreground'
                  )}
                >
                  <span>{t(`maestro.swarm.tabs.${tab}`)}</span>
                  {count > 0 && (
                    <span
                      className={cn(
                        'rounded-full px-1.5 py-px text-[9.5px] tabular-nums leading-tight',
                        tab === 'queue'
                          ? queue.paused
                            ? 'bg-amber-400/20 text-amber-200'
                            : 'bg-sky-400/20 text-sky-200'
                          : 'bg-white/[0.08] text-muted-foreground'
                      )}
                    >
                      {count}
                    </span>
                  )}
                  {tab === 'queue' && queue.paused && (
                    <Pause className="size-2.5 text-amber-300" aria-hidden="true" />
                  )}
                </button>
              )
            })}
          </div>

          <div
            id={`maestro-activity-panel-${activeTab}`}
            role="tabpanel"
            aria-labelledby={`maestro-activity-tab-${activeTab}`}
            className="flex min-h-0 flex-1 flex-col"
          >
            {activeTab === 'agents' ? (
              <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-2">
                {orderedTasks.length > 0 && (
                  <div className="space-y-1">
                    {orderedTasks.map((task) => {
                      const rowContent = (
                        <>
                          <span
                            className={cn('size-2 shrink-0 rounded-full', SWARM_PHASE_DOT_CLASS[task.phase])}
                            aria-hidden="true"
                          />
                          <span className="min-w-0 flex-1">
                            <span className="block truncate text-[11px] font-medium text-foreground">{task.title}</span>
                            {task.resourceId && (
                              <span className="block truncate text-[9px] text-muted-foreground">{task.resourceId}</span>
                            )}
                          </span>
                          <span className={cn('shrink-0 text-[10px] font-medium', SWARM_PHASE_TEXT_CLASS[task.phase])}>
                            {swarmPhaseLabel(t, task)}
                          </span>
                          {task.conversationId && (
                            <ArrowUpRight className="size-3 shrink-0 text-muted-foreground" aria-hidden="true" />
                          )}
                        </>
                      )

                      if (task.conversationId) {
                        const targetConversationId = task.conversationId
                        return (
                          <button
                            key={task.key}
                            type="button"
                            onClick={() => onOpenConversation(targetConversationId)}
                            className="flex w-full items-center gap-2 rounded-lg border border-white/[0.06] bg-black/15 px-2.5 py-2 text-left transition hover:bg-white/[0.05] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-amber-300/70"
                          >
                            {rowContent}
                          </button>
                        )
                      }

                      return (
                        <div
                          key={task.key}
                          className="flex w-full items-center gap-2 rounded-lg border border-white/[0.06] bg-black/15 px-2.5 py-2 text-left"
                        >
                          {rowContent}
                        </div>
                      )
                    })}
                  </div>
                )}

                {subagentSessions.length > 0 && (
                  <div className={cn(orderedTasks.length > 0 && 'mt-2.5 border-t border-white/[0.07] pt-2')}>
                    {orderedTasks.length > 0 && (
                      <div className="mb-1.5 flex items-center gap-1.5 px-0.5 text-[11px] font-medium text-muted-foreground">
                        <Bot className="size-3.5 text-violet-300" aria-hidden="true" />
                        <span>{t('maestro.swarm.subagents')}</span>
                        <span className="text-[10px] opacity-75">{subagentSessions.length}</span>
                      </div>
                    )}
                    <SubagentActivityList sessions={subagentSessions} onSelectSession={onClose} />
                  </div>
                )}

                {orderedTasks.length === 0 && subagentSessions.length === 0 && (
                  <div className="py-8 text-center text-[11px] text-muted-foreground">
                    {t('maestro.swarm.emptyAgents')}
                  </div>
                )}
              </div>
            ) : (
              <MaestroQueuePanel
                mode={activeTab}
                items={queue.items}
                nextCursor={queue.nextCursor}
                paused={queue.paused}
                mergedPending={queue.mergedPending}
                loading={queue.loading}
                loadingMore={queue.loadingMore}
                mutating={queue.mutating}
                error={queue.error}
                now={now}
                selectedIds={selectedIds}
                expandedIds={expandedIds}
                notice={notice}
                confirmingDismiss={confirmingDismiss}
                onToggleSelect={onToggleSelect}
                onToggleSelectAll={onToggleSelectAll}
                onToggleExpand={onToggleExpand}
                onTogglePause={onTogglePause}
                onCancelItems={onCancelItems}
                onRequestDismissMerged={onRequestDismissMerged}
                onCancelDismissMerged={onCancelDismissMerged}
                onConfirmDismissMerged={onConfirmDismissMerged}
                onDismissNotice={onDismissNotice}
                onLoadMore={onLoadMore}
                onRetry={onRetry}
                onOpenConversation={onOpenConversation}
              />
            )}
          </div>
        </div>
      )}

      <button
        ref={triggerRef}
        type="button"
        onClick={onToggleOpen}
        aria-expanded={open}
        className={cn(
          'flex max-w-[min(28rem,calc(100vw-1.5rem))] items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] shadow-lg transition focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-amber-300/70',
          queue.paused
            ? 'border-amber-400/45 bg-[color-mix(in_oklab,var(--color-amber-400)_14%,#1a1a1f)] text-amber-100 hover:bg-[color-mix(in_oklab,var(--color-amber-400)_20%,#1a1a1f)]'
            : active
              ? 'border-amber-400/35 bg-[color-mix(in_oklab,var(--color-amber-400)_12%,#1a1a1f)] text-amber-100 hover:bg-[color-mix(in_oklab,var(--color-amber-400)_18%,#1a1a1f)]'
              : 'border-white/[0.1] bg-[#1a1a1f] text-muted-foreground hover:bg-[#26262d] hover:text-foreground'
        )}
      >
        <Route className={cn('size-3.5 shrink-0', active || queue.paused ? 'text-amber-300' : 'text-muted-foreground')} />
        {active && <Loader2 className="size-3 shrink-0 animate-spin" />}
        {total > 0 ? (
          <>
            <span className="shrink-0 font-medium">{t('maestro.swarm.title')}</span>
            <span className="shrink-0 tabular-nums opacity-85">
              {t('maestro.swarm.progress', { merged, total: activeTotal })}
            </span>
            {activeSubagents.length > 0 && (
              <span className="min-w-0 truncate opacity-80">
                · {t('maestro.swarm.subagentsCount', { count: activeSubagents.length })}
              </span>
            )}
          </>
        ) : activeSubagents.length > 0 ? (
          <span className="shrink-0 font-medium">
            {t('maestro.swarm.subagentsCount', { count: activeSubagents.length })}
          </span>
        ) : (
          <>
            <span className="shrink-0 font-medium">{t('maestro.swarm.title')}</span>
            {queue.pending === 0 && !queue.paused && queue.history > 0 && (
              <span className="min-w-0 truncate tabular-nums opacity-85">
                · {t('maestro.swarm.pillHistory', { count: queue.history })}
              </span>
            )}
          </>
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
    </div>
  )
}

export function MaestroActivityPill({
  conversationId,
  subagentSessions,
}: {
  conversationId: string
  subagentSessions: SubagentSessionSummary[]
}) {
  const ownerDocument = useChatDocument()
  const ownerWindow = useChatOwnerWindow()
  const focusSource = useChatSourceFocus()
  const hostId = useHostId()
  const api = useHostApi()
  const { t } = useTranslation('chat')
  const tasks = useMaestroSwarm(conversationId)

  const [open, setOpen] = useState(false)
  const [activeTab, setActiveTab] = useState<MaestroActivityTab>('agents')
  const [stopping, setStopping] = useState(false)
  const [now, setNow] = useState(() => Date.now())
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set())
  const [expandedIds, setExpandedIds] = useState<Set<string>>(() => new Set())
  const [notice, setNotice] = useState<MaestroQueueNotice | null>(null)
  const [confirmingDismiss, setConfirmingDismiss] = useState(false)

  const rootRef = useRef<HTMLDivElement | null>(null)
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const tabRefs = useRef<Record<MaestroActivityTab, HTMLButtonElement | null>>({
    agents: null,
    queue: null,
    history: null,
  })
  const prevOpenRef = useRef(false)

  const queueView: MaestroQueueView = !open || activeTab === 'agents' ? 'summary' : activeTab
  const queue = useMaestroQueue(conversationId, queueView)

  // Reset local panel state whenever conversation or host changes.
  useEffect(() => {
    setOpen(false)
    setActiveTab('agents')
    setSelectedIds(new Set())
    setExpandedIds(new Set())
    setNotice(null)
    setConfirmingDismiss(false)
  }, [hostId, conversationId])

  // Keep wait times live while the Queue tab is open with pending items.
  const hasQueuedItems = open && activeTab === 'queue' && queue.items.some((item) => item.phase === 'queued')
  useEffect(() => {
    if (!hasQueuedItems) return
    setNow(Date.now())
    const timer = ownerWindow.setInterval(() => setNow(Date.now()), 1_000)
    return () => ownerWindow.clearInterval(timer)
  }, [ownerWindow, hasQueuedItems])

  // Prune selection when items leave the pending selectable set.
  useEffect(() => {
    if (activeTab !== 'queue') return
    const selectable = new Set(
      queue.items.filter((item) => item.phase === 'queued' && !item.inFlight).map((item) => item.messageId)
    )
    setSelectedIds((prev) => {
      let changed = false
      for (const id of prev) {
        if (!selectable.has(id)) {
          changed = true
          break
        }
      }
      if (!changed) return prev
      const next = new Set<string>()
      for (const id of prev) {
        if (selectable.has(id)) next.add(id)
      }
      return next
    })
  }, [activeTab, queue.items])

  // Move focus into the active tab when opening, and return focus to the pill button when closing via keyboard.
  useEffect(() => {
    if (open && !prevOpenRef.current) {
      tabRefs.current[activeTab]?.focus({ preventScroll: true })
    }
    prevOpenRef.current = open
  }, [open, activeTab])

  useEffect(() => {
    if (!open) return
    const onPointerDown = (event: MouseEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) {
        setConfirmingDismiss(false)
        setOpen(false)
      }
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !confirmingDismiss) {
        setOpen(false)
        triggerRef.current?.focus({ preventScroll: true })
      }
    }
    ownerDocument.addEventListener('mousedown', onPointerDown)
    ownerDocument.addEventListener('keydown', onKeyDown)
    return () => {
      ownerDocument.removeEventListener('mousedown', onPointerDown)
      ownerDocument.removeEventListener('keydown', onKeyDown)
    }
  }, [ownerDocument, open, confirmingDismiss])

  const handleToggleOpen = () => {
    if (!open) {
      setActiveTab(defaultTabForState(tasks.length, subagentSessions.length, queue))
      setNow(Date.now())
    } else {
      setConfirmingDismiss(false)
    }
    setOpen(!open)
  }

  const handleClose = useCallback(() => {
    setConfirmingDismiss(false)
    setOpen(false)
    triggerRef.current?.focus({ preventScroll: true })
  }, [])

  const handleSelectTab = useCallback((tab: MaestroActivityTab) => {
    setActiveTab(tab)
    setConfirmingDismiss(false)
    setNotice(null)
    if (tab === 'queue' || tab === 'history') setNow(Date.now())
  }, [])

  const handleStopSwarm = useCallback(async () => {
    if (stopping) return
    if (!ownerWindow.confirm(t('maestro.swarm.confirmStop'))) return
    setStopping(true)
    try {
      await api.chatMaestroSwarmStop(conversationId)
    } finally {
      setStopping(false)
    }
  }, [stopping, ownerWindow, t, api, conversationId])

  const handleOpenConversation = useCallback(
    (targetConversationId: string) => {
      openConversationById(hostId, targetConversationId)
      focusSource()
      setConfirmingDismiss(false)
      setOpen(false)
    },
    [hostId, focusSource]
  )

  const handleToggleSelect = useCallback((messageId: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev)
      if (next.has(messageId)) next.delete(messageId)
      else next.add(messageId)
      return next
    })
  }, [])

  const handleToggleSelectAll = useCallback((selectableIds: string[]) => {
    setSelectedIds((prev) => {
      const allSelected = selectableIds.length > 0 && selectableIds.every((id) => prev.has(id))
      return allSelected ? new Set() : new Set(selectableIds)
    })
  }, [])

  const handleToggleExpand = useCallback((messageId: string) => {
    setExpandedIds((prev) => {
      const next = new Set(prev)
      if (next.has(messageId)) next.delete(messageId)
      else next.add(messageId)
      return next
    })
  }, [])

  const handleTogglePause = useCallback(
    (paused: boolean) => {
      void queue.setPaused(paused)
    },
    [queue]
  )

  const handleCancelItems = useCallback(
    (messageIds: string[]) => {
      if (messageIds.length === 0) return
      void queue.resolve(messageIds, 'cancel').then((resolution) => {
        if (!resolution) return
        setSelectedIds((prev) => {
          const next = new Set(prev)
          for (const id of [...resolution.resolved, ...resolution.unavailable]) next.delete(id)
          return next
        })
        if (resolution.unavailable.length > 0) {
          setNotice({ resolved: resolution.resolved.length, unavailable: resolution.unavailable.length })
        }
      })
    },
    [queue]
  )

  const handleConfirmDismissMerged = useCallback(() => {
    void queue.dismissMerged().then((resolution) => {
      if (!resolution) return
      setConfirmingDismiss(false)
      setSelectedIds((prev) => {
        const next = new Set(prev)
        for (const id of [...resolution.resolved, ...resolution.unavailable]) next.delete(id)
        return next
      })
      if (resolution.unavailable.length > 0) {
        setNotice({ resolved: resolution.resolved.length, unavailable: resolution.unavailable.length })
      }
    })
  }, [queue])

  return (
    <MaestroActivityPillView
      tasks={tasks}
      subagentSessions={subagentSessions}
      queue={queue}
      open={open}
      activeTab={activeTab}
      stopping={stopping}
      now={now}
      selectedIds={selectedIds}
      expandedIds={expandedIds}
      notice={notice}
      confirmingDismiss={confirmingDismiss}
      rootRef={rootRef}
      triggerRef={triggerRef}
      tabRefs={tabRefs}
      onToggleOpen={handleToggleOpen}
      onClose={handleClose}
      onSelectTab={handleSelectTab}
      onStopSwarm={() => void handleStopSwarm()}
      onOpenConversation={handleOpenConversation}
      onToggleSelect={handleToggleSelect}
      onToggleSelectAll={handleToggleSelectAll}
      onToggleExpand={handleToggleExpand}
      onTogglePause={handleTogglePause}
      onCancelItems={handleCancelItems}
      onRequestDismissMerged={() => setConfirmingDismiss(true)}
      onCancelDismissMerged={() => setConfirmingDismiss(false)}
      onConfirmDismissMerged={handleConfirmDismissMerged}
      onDismissNotice={() => setNotice(null)}
      onLoadMore={() => void queue.loadMore()}
      onRetry={queue.refresh}
    />
  )
}
