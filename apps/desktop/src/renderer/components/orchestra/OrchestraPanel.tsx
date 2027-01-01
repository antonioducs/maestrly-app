import { useCallback, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import { useTranslation } from 'react-i18next'
import { Archive } from 'lucide-react'
import { type HostId, hostKey } from '../../../shared/host-key'
import type { ConversationStatus } from '../../../shared/conversation'
import {
  ALL_WORKSPACES,
  useOrchestraGroup,
  useOrchestraMemberChanges,
  useOrchestraMemberDetail,
} from '@/lib/use-orchestra'
import {
  onOrchestraViewChange,
  openOrchestraClose,
  orchestraViewOf,
  requestOrchestraView,
} from '@/lib/orchestra-events'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'
import { openConversationById } from '@/components/chat/ConversationDispatchCard'
import { BackstagePanel } from './BackstagePanel'
import { OrchestraListView, OrchestraMemberDetailView, type OrchestraMemberTab } from './OrchestraViews'

export interface OrchestraPanelProps {
  hostId: HostId
  /** The root's id on its own host. */
  rootConversationId: string
  /** The root orchestrates a swarm, so it has a backstage beside its agents. */
  maestro: boolean
  /** Live statuses and pending plans by window key, as the shell tracks them for every host. */
  statuses: Readonly<Record<string, ConversationStatus>>
  pendingPlanIds: ReadonlySet<string>
}

/**
 * The Orchestra drawer tab: every conversation the root started, across the workspaces of its host, and one of them
 * read in place (its task, latest answer and changes) without leaving the chat.
 */
export function OrchestraPanel({ hostId, rootConversationId, maestro, statuses, pendingPlanIds }: OrchestraPanelProps) {
  const { t, i18n } = useTranslation('ui')
  const key = hostKey(hostId, rootConversationId)
  const request = useSyncExternalStore(onOrchestraViewChange, () => orchestraViewOf(key))
  const view = request?.view ?? 'agents'
  // A chat that left Maestro keeps the backstage it had, which its conversation still opens.
  const switchable = maestro || view === 'backstage'
  const { group, members, loading, error, reload } = useOrchestraGroup(hostId, rootConversationId, {
    statuses,
    pendingPlanIds,
  })
  const [workspaceId, setWorkspaceId] = useState(ALL_WORKSPACES)
  const [showArchived, setShowArchived] = useState(false)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [tab, setTab] = useState<OrchestraMemberTab>('summary')
  const selected = members.find((member) => member.conversationId === selectedId) ?? null

  const detail = useOrchestraMemberDetail(hostId, selected?.conversationId ?? null, selected?.liveStatus)
  const changes = useOrchestraMemberChanges(
    hostId,
    selected && tab === 'changes' && selected.workspaceId ? selected.conversationId : null,
    selected?.liveStatus
  )

  // Moving between the list and a member keeps the keyboard where the person was: the back button, then their row.
  const rootRef = useRef<HTMLDivElement>(null)
  const scrollRef = useRef<HTMLDivElement>(null)
  const focusNext = useRef<{ kind: 'back' } | { kind: 'row'; id: string } | null>(null)
  const showMember = useCallback((conversationId: string) => {
    focusNext.current = { kind: 'back' }
    setTab('summary')
    setSelectedId(conversationId)
  }, [])
  const showList = useCallback(() => {
    setSelectedId((current) => {
      if (current) focusNext.current = { kind: 'row', id: current }
      return null
    })
  }, [])
  const shownId = selected?.conversationId ?? null
  useLayoutEffect(() => {
    scrollRef.current?.scrollTo({ top: 0 })
    const next = focusNext.current
    const root = rootRef.current
    if (!next || !root) return
    focusNext.current = null
    const target =
      next.kind === 'back'
        ? root.querySelector<HTMLElement>('[data-orchestra-back]')
        : [...root.querySelectorAll<HTMLElement>('[data-member-id]')].find(
            (element) => element.dataset.memberId === next.id
          )
    target?.focus({ preventScroll: next.kind === 'back' })
  }, [shownId])

  return (
    <div
      ref={rootRef}
      data-testid="orchestra-panel"
      className="absolute inset-0 flex flex-col"
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || view !== 'agents' || !selected || event.defaultPrevented) return
        event.preventDefault()
        showList()
      }}
    >
      {switchable && (
        <div className="shrink-0 px-4 pb-2 pt-3">
          <div
            role="group"
            aria-label={t('orchestra.views.label')}
            className="inline-flex rounded-lg bg-white/[0.035] p-0.5"
          >
            {(['agents', 'backstage'] as const).map((value) => (
              <button
                key={value}
                type="button"
                data-testid={`orchestra-view-${value}`}
                aria-pressed={view === value}
                onClick={() => requestOrchestraView(key, { view: value })}
                className={cn(
                  'rounded-md px-3 py-1 text-[12px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring',
                  view === value ? 'bg-white/[0.1] text-foreground' : 'text-muted-foreground hover:text-foreground'
                )}
              >
                {t(`orchestra.views.${value}`)}
              </button>
            ))}
          </div>
        </div>
      )}
      {view === 'backstage' ? (
        <BackstagePanel hostId={hostId} conversationId={rootConversationId} request={request} />
      ) : (
        <>
          <div
            ref={scrollRef}
            className={cn(
              'min-h-0 flex-1 overflow-y-auto px-4 [scrollbar-width:thin]',
              switchable ? 'pb-5 pt-2' : 'py-5'
            )}
          >
            <div className="mx-auto w-full max-w-2xl">
              {selected ? (
                <OrchestraMemberDetailView
                  member={selected}
                  tab={tab}
                  onTabChange={setTab}
                  onBack={showList}
                  onOpen={() => openConversationById(hostId, selected.conversationId)}
                  detail={detail.state}
                  onRetryDetail={detail.reload}
                  changes={selected.workspaceId ? changes.state : null}
                  onReloadChanges={changes.reload}
                  locale={i18n.language}
                />
              ) : (
                <OrchestraListView
                  loading={loading}
                  error={error}
                  group={group}
                  members={members}
                  workspaceId={workspaceId}
                  onWorkspaceChange={setWorkspaceId}
                  showArchived={showArchived}
                  onToggleArchived={() => setShowArchived((value) => !value)}
                  onSelect={showMember}
                  onRetry={reload}
                />
              )}
            </div>
          </div>
          {!selected && members.length > 0 && (
            <div className="shrink-0 border-t border-border p-3">
              <Button
                variant="outline"
                size="sm"
                data-testid="orchestra-close-group"
                className="mx-auto flex w-full max-w-2xl gap-1.5"
                onClick={() => openOrchestraClose(hostId, rootConversationId)}
              >
                <Archive aria-hidden="true" />
                {t('orchestra.closeGroup')}
              </Button>
            </div>
          )}
        </>
      )}
    </div>
  )
}
