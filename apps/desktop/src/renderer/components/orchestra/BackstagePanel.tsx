import { type KeyboardEvent as ReactKeyboardEvent, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ArrowDown, ArrowUpRight, Loader2, Pause, Square } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { ChatMessageList } from '@/components/chat/ChatMessageList'
import { openConversationById } from '@/components/chat/ConversationDispatchCard'
import { type MaestroQueueNotice, MaestroQueuePanel } from '@/components/chat/MaestroQueuePanel'
import { SWARM_PHASE_DOT_CLASS, SWARM_PHASE_TEXT_CLASS, swarmPhaseLabel } from '@/components/sidebar/SwarmPhaseBadge'
import { useHostApi } from '@/lib/hosts/host-context'
import type { OrchestraViewRequest } from '@/lib/orchestra-events'
import { type BackstageFeed, useBackstageFeed } from '@/lib/use-backstage-feed'
import { useMaestroQueue, useMaestroSwarm } from '@/lib/use-maestro-swarm'
import { cn } from '@/lib/utils'
import type { HostId } from '../../../shared/host-key'
import type { MaestroSwarmTask } from '../../../shared/maestro-swarm'

export type BackstageTab = 'activity' | 'tasks' | 'queue' | 'history'
const TABS: readonly BackstageTab[] = ['activity', 'tasks', 'queue', 'history']
const HIGHLIGHT_MS = 2_500
const noop = () => undefined
const noOlder = async () => 0

/** Requests already brought into view: coming back to the panel does not jump to an old one again. */
const shownFocus = new WeakSet<object>()

/** Progress of the swarm, and the only control over the whole of it. */
export function BackstageHeader({
  tasks,
  stopping,
  onStop,
}: {
  tasks: readonly MaestroSwarmTask[]
  stopping: boolean
  onStop: () => void
}) {
  const { t } = useTranslation('chat')
  const merged = tasks.filter((task) => task.phase === 'merged').length
  const total = tasks.filter((task) => task.phase !== 'cancelled').length
  const working = tasks.some((task) => task.phase === 'implementing' || task.phase === 'planning')
  if (!total && !working) return null
  return (
    <div className="flex min-h-7 items-center justify-between gap-3">
      <p className="min-w-0 truncate text-[12px] tabular-nums text-muted-foreground">
        {t('maestro.swarm.progress', { merged, total })}
      </p>
      {working && (
        <Button
          variant="ghost"
          size="sm"
          disabled={stopping}
          onClick={onStop}
          data-testid="maestro-swarm-stop"
          className="h-7 gap-1.5 px-2 text-[12px] text-red-300 hover:bg-red-400/[0.1] hover:text-red-200 [&_svg]:size-3"
        >
          <Square className="fill-current" aria-hidden="true" />
          {t('maestro.swarm.stop')}
        </Button>
      )}
    </div>
  )
}

export function BackstageTasks({
  tasks,
  onOpenConversation,
}: {
  tasks: readonly MaestroSwarmTask[]
  onOpenConversation: (conversationId: string) => void
}) {
  const { t } = useTranslation('chat')
  const ordered = useMemo(() => [...tasks].sort((a, b) => a.createdAt - b.createdAt), [tasks])
  if (!ordered.length)
    return <p className="py-10 text-center text-[13px] text-muted-foreground">{t('maestro.backstage.noTasks')}</p>
  return (
    <ul className="divide-y divide-border overflow-hidden rounded-lg border border-border bg-white/[0.02]">
      {ordered.map((task) => {
        const row = (
          <>
            <span
              className={cn('size-2 shrink-0 rounded-full', SWARM_PHASE_DOT_CLASS[task.phase])}
              aria-hidden="true"
            />
            <span className="min-w-0 flex-1">
              <span className="block truncate text-[13px] font-medium text-foreground">{task.title}</span>
              {task.resourceId && (
                <span className="block truncate text-[11px] text-muted-foreground">{task.resourceId}</span>
              )}
            </span>
            <span className={cn('shrink-0 text-[12px]', SWARM_PHASE_TEXT_CLASS[task.phase])}>
              {swarmPhaseLabel(t, task)}
            </span>
          </>
        )
        const { conversationId } = task
        return (
          <li key={task.key} data-testid="maestro-backstage-task" data-task-key={task.key}>
            {conversationId ? (
              <button
                type="button"
                onClick={() => onOpenConversation(conversationId)}
                className="flex w-full items-center gap-3 px-3 py-2.5 text-left transition-colors hover:bg-white/[0.04] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring"
              >
                {row}
                <ArrowUpRight className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
              </button>
            ) : (
              <div className="flex items-center gap-3 px-3 py-2.5">{row}</div>
            )}
          </li>
        )
      })}
    </ul>
  )
}

/** The backstage messages themselves, as the chat shows messages, read-only. */
function BackstageActivity({
  conversationId,
  feed,
  focus,
}: {
  conversationId: string
  feed: BackstageFeed
  focus: OrchestraViewRequest['focus']
}) {
  const { t } = useTranslation('chat')
  const scrollRef = useRef<HTMLDivElement>(null)
  const [highlighted, setHighlighted] = useState<string | null>(null)
  const { showAround, showLatest } = feed

  // A request names a message by its place: load what surrounds it, then bring it into view once it is there.
  const wanted = useRef<OrchestraViewRequest['focus']>(undefined)
  useEffect(() => {
    const next = focus && !shownFocus.has(focus) ? focus : undefined
    wanted.current = next
    void (next ? showAround(next.seq) : showLatest())
  }, [focus, showAround, showLatest])
  useEffect(() => {
    const target = wanted.current
    if (!target) return
    const row = scrollRef.current?.querySelector<HTMLElement>(`[data-msg-id="${CSS.escape(target.messageId)}"]`)
    if (!row) return
    wanted.current = undefined
    shownFocus.add(target)
    // After the list settled its own scroll for the messages it just received.
    const frame = requestAnimationFrame(() => row.scrollIntoView({ block: 'start' }))
    setHighlighted(target.messageId)
    const timer = setTimeout(() => setHighlighted(null), HIGHLIGHT_MS)
    return () => {
      cancelAnimationFrame(frame)
      clearTimeout(timer)
    }
  }, [feed.messages])

  const hits = useMemo(() => (focus?.query ? new Set([focus.messageId]) : undefined), [focus])

  if (!feed.loaded)
    return (
      <p role="status" className="flex items-center justify-center gap-2 py-10 text-[13px] text-muted-foreground">
        <Loader2 className="size-3.5 animate-spin motion-reduce:animate-none" aria-hidden="true" />
        {t('maestro.backstage.loading')}
      </p>
    )
  if (feed.failed && !feed.messages.length)
    return (
      <div className="flex flex-col items-center gap-3 py-10 text-[13px] text-muted-foreground">
        <p>{t('maestro.backstage.loadFailed')}</p>
        <Button variant="outline" size="sm" onClick={() => void showLatest()}>
          {t('maestro.queue.retry')}
        </Button>
      </div>
    )
  if (!feed.messages.length)
    return (
      <p className="mx-auto max-w-sm px-4 py-10 text-center text-[13px] leading-5 text-muted-foreground">
        {t('maestro.backstage.empty')}
      </p>
    )
  return (
    <div className="relative min-h-0 flex-1">
      <div ref={scrollRef} data-testid="maestro-backstage-feed" className="absolute inset-0 overflow-y-auto">
        <ChatMessageList
          conversationId={conversationId}
          messages={feed.messages}
          experience="maestro"
          readOnly
          streaming={feed.live}
          visible
          editingId={null}
          onStartEdit={noop}
          onCancelEdit={noop}
          onSubmitEdit={noop}
          scrollContainerRef={scrollRef}
          onLoadOlder={feed.hasMore ? feed.loadOlder : noOlder}
          hasMore={feed.hasMore}
          highlightMsgId={highlighted}
          searchQuery={focus?.query}
          searchHitIds={hits}
          currentSearchHitId={focus?.query ? focus.messageId : null}
        />
      </div>
      {feed.behind && (
        <Button
          variant="secondary"
          size="sm"
          onClick={() => void showLatest()}
          className="absolute bottom-3 left-1/2 h-7 -translate-x-1/2 gap-1.5 border border-white/[0.1] bg-[#1a1a1f] text-[12px] shadow-lg hover:bg-[#26262d]"
        >
          <ArrowDown aria-hidden="true" />
          {t('maestro.backstage.latest')}
        </Button>
      )}
    </div>
  )
}

/**
 * Backstage of a Maestro conversation: what its workers returned and what the orchestrator did with it, the tasks, and
 * the queue of returns with its controls.
 */
export function BackstagePanel({
  hostId,
  conversationId,
  request,
}: {
  hostId: HostId
  conversationId: string
  /** The latest request to show this view; a new object for each one. */
  request?: OrchestraViewRequest
}) {
  const { t } = useTranslation('chat')
  const api = useHostApi()
  const feed = useBackstageFeed(conversationId)
  const tasks = useMaestroSwarm(conversationId)
  const [chosen, setChosen] = useState<BackstageTab | null>(null)
  const tab = chosen ?? (feed.loaded && !feed.messages.length && !request?.focus && tasks.length ? 'tasks' : 'activity')
  const queue = useMaestroQueue(conversationId, tab === 'queue' || tab === 'history' ? tab : 'summary')
  const [stopping, setStopping] = useState(false)
  const [now, setNow] = useState(() => Date.now())
  const [selectedIds, setSelectedIds] = useState<ReadonlySet<string>>(() => new Set())
  const [expandedIds, setExpandedIds] = useState<ReadonlySet<string>>(() => new Set())
  const [notice, setNotice] = useState<MaestroQueueNotice | null>(null)
  const [confirmingDismiss, setConfirmingDismiss] = useState(false)
  const tabRefs = useRef<Partial<Record<BackstageTab, HTMLButtonElement | null>>>({})

  useEffect(() => {
    if (request) setChosen(request.focus ? 'activity' : null)
  }, [request])

  // Wait times tick only while someone reads them.
  const ticking = tab === 'queue' && queue.items.some((item) => item.phase === 'queued')
  useEffect(() => {
    if (!ticking) return
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 1_000)
    return () => clearInterval(timer)
  }, [ticking])

  // Returns that left the queue, or are on their way, can no longer be selected.
  useEffect(() => {
    if (tab !== 'queue') return
    const selectable = new Set(
      queue.items.filter((item) => item.phase === 'queued' && !item.inFlight).map((item) => item.messageId)
    )
    setSelectedIds((current) =>
      [...current].every((id) => selectable.has(id))
        ? current
        : new Set([...current].filter((id) => selectable.has(id)))
    )
  }, [tab, queue.items])

  const selectTab = (next: BackstageTab) => {
    setChosen(next)
    setConfirmingDismiss(false)
    setNotice(null)
    setNow(Date.now())
  }
  const onTabKey = (event: ReactKeyboardEvent<HTMLButtonElement>, index: number) => {
    const step = { ArrowLeft: TABS.length - 1, ArrowRight: 1 }[event.key]
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? TABS.length - 1 : step && (index + step) % TABS.length
    if (next === undefined) return
    event.preventDefault()
    selectTab(TABS[next]!)
    tabRefs.current[TABS[next]!]?.focus({ preventScroll: true })
  }

  const stopSwarm = async () => {
    if (stopping || !window.confirm(t('maestro.swarm.confirmStop'))) return
    setStopping(true)
    try {
      await api.chatMaestroSwarmStop(conversationId)
    } finally {
      setStopping(false)
    }
  }
  const openConversation = useCallback((id: string) => openConversationById(hostId, id), [hostId])
  const toggle = (set: ReadonlySet<string>, id: string) => {
    const next = new Set(set)
    if (!next.delete(id)) next.add(id)
    return next
  }
  const afterResolve = (resolution: { resolved: string[]; unavailable: string[] } | null) => {
    if (!resolution) return
    const gone = new Set([...resolution.resolved, ...resolution.unavailable])
    setSelectedIds((current) => new Set([...current].filter((id) => !gone.has(id))))
    if (resolution.unavailable.length)
      setNotice({ resolved: resolution.resolved.length, unavailable: resolution.unavailable.length })
  }

  const count = (value: BackstageTab) =>
    value === 'tasks' ? tasks.length : value === 'queue' ? queue.pending : value === 'history' ? queue.history : 0
  return (
    <div data-testid="maestro-backstage-panel" className="flex min-h-0 flex-1 flex-col">
      <div className="shrink-0 px-4">
        <BackstageHeader tasks={tasks} stopping={stopping} onStop={() => void stopSwarm()} />
      </div>
      <div
        role="tablist"
        aria-label={t('maestro.backstage.tabsLabel')}
        className="flex shrink-0 items-center gap-1 overflow-x-auto border-b border-border px-2 [scrollbar-width:none]"
      >
        {TABS.map((value, index) => (
          <button
            key={value}
            ref={(node) => {
              tabRefs.current[value] = node
            }}
            type="button"
            role="tab"
            id={`maestro-backstage-tab-${value}`}
            data-testid={`maestro-${value}-tab`}
            aria-selected={tab === value}
            aria-controls="maestro-backstage-tabpanel"
            tabIndex={tab === value ? 0 : -1}
            onClick={() => selectTab(value)}
            onKeyDown={(event) => onTabKey(event, index)}
            className={cn(
              'inline-flex shrink-0 items-center gap-1.5 border-b-2 px-2 py-2 text-[12px] font-medium focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring',
              tab === value
                ? 'border-foreground/80 text-foreground'
                : 'border-transparent text-muted-foreground hover:text-foreground'
            )}
          >
            {t(`maestro.backstage.tabs.${value}`)}
            {count(value) > 0 && (
              <span className="rounded bg-white/[0.08] px-1 text-[11px] tabular-nums text-muted-foreground">
                {count(value)}
              </span>
            )}
            {value === 'queue' && queue.paused && (
              <Pause className="size-3 text-amber-300" aria-label={t('maestro.swarm.pillPaused')} />
            )}
          </button>
        ))}
      </div>
      <div
        id="maestro-backstage-tabpanel"
        role="tabpanel"
        aria-labelledby={`maestro-backstage-tab-${tab}`}
        className="flex min-h-0 flex-1 flex-col"
      >
        {tab === 'activity' ? (
          <BackstageActivity conversationId={conversationId} feed={feed} focus={request?.focus} />
        ) : tab === 'tasks' ? (
          <div className="min-h-0 flex-1 overflow-y-auto p-4">
            <BackstageTasks tasks={tasks} onOpenConversation={openConversation} />
          </div>
        ) : (
          <MaestroQueuePanel
            mode={tab}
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
            onToggleSelect={(id) => setSelectedIds((current) => toggle(current, id))}
            onToggleSelectAll={(ids) =>
              setSelectedIds((current) => (ids.length && ids.every((id) => current.has(id)) ? new Set() : new Set(ids)))
            }
            onToggleExpand={(id) => setExpandedIds((current) => toggle(current, id))}
            onTogglePause={(paused) => void queue.setPaused(paused)}
            onCancelItems={(ids) => ids.length && void queue.resolve(ids, 'cancel').then(afterResolve)}
            onRequestDismissMerged={() => setConfirmingDismiss(true)}
            onCancelDismissMerged={() => setConfirmingDismiss(false)}
            onConfirmDismissMerged={() =>
              void queue.dismissMerged().then((resolution) => {
                if (resolution) setConfirmingDismiss(false)
                afterResolve(resolution)
              })
            }
            onDismissNotice={() => setNotice(null)}
            onLoadMore={() => void queue.loadMore()}
            onRetry={queue.refresh}
            onOpenConversation={openConversation}
          />
        )}
      </div>
    </div>
  )
}
