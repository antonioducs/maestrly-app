import { useState, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import {
  ArrowUpRight,
  AudioLines,
  Bot,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  CircleAlert,
  ClipboardList,
  FileDiff,
  Folder,
  GitBranch,
  Loader2,
  RotateCw,
} from 'lucide-react'
import type { MultiReviewData } from '../../../preload'
import type { OrchestraGroup, OrchestraMemberDetail } from '../../../shared/orchestra'
import { cn } from '@/lib/utils'
import {
  ALL_WORKSPACES,
  type AsyncState,
  groupOrchestraMembers,
  type OrchestraMemberView,
  type OrchestraSectionKind,
} from '@/lib/use-orchestra'
import { Button } from '@/components/ui/button'
import { OptionSelect, SelectOption } from '@/components/ui/option-select'
import { DiffLines } from '@/components/ui/diff-view'
import { MarkdownViewer } from '@/components/MarkdownViewer'
import { StatusIcon } from '@/components/sidebar/StatusIcon'
import { relativeTime } from '@/components/sidebar/relative-time'
import { describeMemberChanges, type OrchestraChangedFile, orchestraStatusKey } from './orchestra-view-model'

// The prototype's hues: amber for what waits for the person, the running tool's sky, ready green.
const SECTION_TONE: Record<OrchestraSectionKind, string> = {
  attention: 'text-artifact-warn',
  working: 'text-sky-400',
  done: 'text-status-ready',
  archived: 'text-muted-foreground',
}

const SECTION_LABEL_CLASS = 'mb-2 mt-5 text-[11px] font-medium uppercase tracking-[0.06em]'

/** The member's state as an icon with its own shape, and its name for assistive technology. */
export function OrchestraStatusIcon({ member }: { member: OrchestraMemberView }) {
  const { t } = useTranslation('ui')
  const key = orchestraStatusKey(member)
  const label = t(`orchestra.status.${key}`)
  const icon =
    key === 'planPending' ? (
      <ClipboardList className="size-3.5 shrink-0 text-status-waiting" />
    ) : key === 'startFailed' ? (
      <CircleAlert className="size-3.5 shrink-0 text-status-error" />
    ) : key === 'starting' ? (
      <Loader2 className="size-3.5 shrink-0 animate-spin text-status-working motion-reduce:animate-none" />
    ) : (
      <StatusIcon status={member.liveStatus} />
    )
  return (
    <span role="img" aria-label={label} title={label} className="inline-flex shrink-0">
      {icon}
    </span>
  )
}

/** Workspace, model and Agent Pool resource of a member, on one muted line. */
function MemberMeta({ member, className }: { member: OrchestraMemberView; className?: string }) {
  const { t } = useTranslation('ui')
  const model = member.modelLabel ?? member.modelId
  return (
    <span className={cn('flex min-w-0 items-center gap-1.5 text-[11px] text-muted-foreground', className)}>
      <Folder aria-hidden="true" className="size-3 shrink-0" />
      <span className="min-w-0 truncate">{member.workspaceName ?? t('orchestra.noWorkspace')}</span>
      {model && (
        <>
          <span aria-hidden="true">·</span>
          <span className="min-w-0 truncate">{model}</span>
        </>
      )}
      {member.agentResourceLabel && (
        <>
          <span aria-hidden="true">·</span>
          <Bot aria-hidden="true" className="size-3 shrink-0" />
          <span className="min-w-0 truncate" title={t('orchestra.resourceHint')}>
            {member.agentResourceLabel}
          </span>
        </>
      )}
    </span>
  )
}

function ArchivedTag() {
  const { t } = useTranslation('ui')
  return (
    <span className="shrink-0 rounded bg-white/[0.06] px-1.5 py-px text-[10px] font-medium text-muted-foreground">
      {t('orchestra.archivedTag')}
    </span>
  )
}

function MemberRow({ member, onSelect }: { member: OrchestraMemberView; onSelect: (id: string) => void }) {
  return (
    <li>
      <button
        type="button"
        data-testid="orchestra-member-row"
        data-member-id={member.conversationId}
        data-bucket={member.bucket}
        onClick={() => onSelect(member.conversationId)}
        title={member.taskTitle && member.taskTitle !== member.name ? member.taskTitle : undefined}
        className="flex w-full min-w-0 items-center gap-3 px-3 py-3 text-left transition-colors duration-150 hover:bg-white/[0.04] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring"
      >
        <OrchestraStatusIcon member={member} />
        <span className="min-w-0 flex-1">
          <span className="flex min-w-0 items-center gap-2">
            <span className="min-w-0 truncate text-[13px] font-medium text-foreground">{member.name}</span>
            {member.archived && <ArchivedTag />}
          </span>
          <MemberMeta member={member} className="mt-1" />
        </span>
        <ChevronRight aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
      </button>
    </li>
  )
}

function Notice({ children, action }: { children: ReactNode; action?: ReactNode }) {
  return (
    <div className="mt-5 flex flex-col items-center gap-3 rounded-lg border border-border bg-white/[0.02] px-4 py-6 text-center text-[13px] leading-5 text-muted-foreground">
      <p>{children}</p>
      {action}
    </div>
  )
}

/** The chat started nothing yet: say what the tab is for and how to fill it. */
export function OrchestraEmptyState() {
  const { t } = useTranslation('ui')
  return (
    <div data-testid="orchestra-empty" className="flex flex-col items-center gap-3 px-4 py-12 text-center">
      <div className="flex size-12 items-center justify-center rounded-2xl border border-border-strong bg-surface-elevated text-muted-foreground">
        <AudioLines aria-hidden="true" className="size-5" />
      </div>
      <h2 className="mt-1 text-[14px] font-semibold text-foreground">{t('orchestra.empty.title')}</h2>
      <p className="max-w-sm text-[13px] leading-5 text-muted-foreground">{t('orchestra.empty.hint')}</p>
    </div>
  )
}

export interface OrchestraListViewProps {
  loading: boolean
  error: string | null
  group: OrchestraGroup | null
  members: OrchestraMemberView[]
  workspaceId: string
  onWorkspaceChange: (workspaceId: string) => void
  showArchived: boolean
  onToggleArchived: () => void
  onSelect: (conversationId: string) => void
  onRetry: () => void
}

/** The agents of one orchestra, by what they need: the person, more time, or nothing. */
export function OrchestraListView({
  loading,
  error,
  group,
  members,
  workspaceId,
  onWorkspaceChange,
  showArchived,
  onToggleArchived,
  onSelect,
  onRetry,
}: OrchestraListViewProps) {
  const { t } = useTranslation('ui')
  if (!group) {
    if (error)
      return (
        <Notice
          action={
            <Button variant="outline" size="sm" onClick={onRetry}>
              {t('orchestra.retry')}
            </Button>
          }
        >
          {t('orchestra.loadFailed', { error })}
        </Notice>
      )
    return (
      <p className="flex items-center gap-2 py-6 text-[13px] text-muted-foreground" role="status">
        <Loader2 aria-hidden="true" className="size-3.5 animate-spin motion-reduce:animate-none" />
        {loading ? t('orchestra.loading') : null}
      </p>
    )
  }
  if (members.length === 0) return <OrchestraEmptyState />

  const filter = group.workspaces.some((workspace) => workspace.workspaceId === workspaceId)
    ? workspaceId
    : ALL_WORKSPACES
  const { sections, liveCount, archivedCount } = groupOrchestraMembers(members, { workspaceId: filter, showArchived })
  const liveWorkspaces = new Set(
    members.filter((member) => !member.archived && member.workspaceId).map((member) => member.workspaceId)
  ).size
  const totalLive = members.filter((member) => !member.archived).length
  return (
    <div data-testid="orchestra-list">
      <div className="flex min-w-0 items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 className="text-[14px] font-semibold text-foreground">{t('orchestra.listTitle')}</h2>
          {totalLive > 0 && (
            <p className="mt-0.5 truncate text-[12px] text-muted-foreground">
              {liveWorkspaces > 0
                ? t('orchestra.summary', {
                    count: totalLive,
                    workspaces: t('orchestra.workspaceCount', { count: liveWorkspaces }),
                  })
                : t('orchestra.agentCount', { count: totalLive })}
            </p>
          )}
        </div>
        {group.workspaces.length > 1 && (
          <OptionSelect
            value={filter}
            onValueChange={onWorkspaceChange}
            aria-label={t('orchestra.filterLabel')}
            className="h-7 w-auto min-w-0 max-w-[55%] gap-1.5 text-xs"
          >
            <SelectOption value={ALL_WORKSPACES}>{t('orchestra.allWorkspaces')}</SelectOption>
            {group.workspaces.map((workspace) => (
              <SelectOption key={workspace.workspaceId} value={workspace.workspaceId}>
                {workspace.name}
              </SelectOption>
            ))}
          </OptionSelect>
        )}
      </div>

      {sections.map((section) => (
        <section key={section.kind} aria-label={t(`orchestra.bucket.${section.kind}`)}>
          <h3 className={cn(SECTION_LABEL_CLASS, SECTION_TONE[section.kind])}>
            {t(`orchestra.bucket.${section.kind}`)} · <span className="tabular-nums">{section.members.length}</span>
          </h3>
          <ul className="divide-y divide-border overflow-hidden rounded-lg border border-border bg-white/[0.02]">
            {section.members.map((member) => (
              <MemberRow key={member.conversationId} member={member} onSelect={onSelect} />
            ))}
          </ul>
        </section>
      ))}

      {liveCount === 0 && !(showArchived && archivedCount > 0) && (
        <Notice>{archivedCount > 0 ? t('orchestra.allArchived') : t('orchestra.noneInWorkspace')}</Notice>
      )}

      {archivedCount > 0 && (
        <button
          type="button"
          onClick={onToggleArchived}
          aria-expanded={showArchived}
          className="mx-auto mt-4 block rounded-md px-2 py-1 text-[12px] text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
        >
          {showArchived ? t('orchestra.hideArchived') : t('orchestra.showArchived', { count: archivedCount })}
        </button>
      )}
    </div>
  )
}

export type OrchestraMemberTab = 'summary' | 'changes'

export interface OrchestraMemberDetailViewProps {
  member: OrchestraMemberView
  tab: OrchestraMemberTab
  onTabChange: (tab: OrchestraMemberTab) => void
  onBack: () => void
  onOpen: () => void
  detail: AsyncState<OrchestraMemberDetail>
  onRetryDetail: () => void
  /** Null when the member has no workspace, so it has no checkout to compare. */
  changes: AsyncState<MultiReviewData> | null
  onReloadChanges: () => void
  locale?: string
}

/** One member, read without leaving the chat: what it was asked, what it answered, and its code. */
export function OrchestraMemberDetailView({
  member,
  tab,
  onTabChange,
  onBack,
  onOpen,
  detail,
  onRetryDetail,
  changes,
  onReloadChanges,
  locale = 'en',
}: OrchestraMemberDetailViewProps) {
  const { t } = useTranslation('ui')
  const model = member.modelLabel ?? member.modelId
  const tabs: OrchestraMemberTab[] = ['summary', 'changes']
  const tabId = (value: OrchestraMemberTab) => `orchestra-member-tab-${value}`
  return (
    <div data-testid="orchestra-member-detail">
      <div className="flex min-w-0 items-center justify-between gap-2">
        <Button
          variant="ghost"
          size="sm"
          onClick={onBack}
          data-orchestra-back=""
          aria-label={t('orchestra.member.backLabel')}
          className="-ml-2 h-7 gap-1 px-2 text-[12px] text-muted-foreground hover:text-foreground"
        >
          <ChevronLeft aria-hidden="true" />
          {t('orchestra.member.back')}
        </Button>
        <Button
          variant="ghost"
          size="sm"
          onClick={onOpen}
          data-testid="orchestra-open-conversation"
          className="-mr-2 h-7 min-w-0 gap-1.5 px-2 text-[12px]"
        >
          <ArrowUpRight aria-hidden="true" />
          <span className="truncate">{t('orchestra.member.open')}</span>
        </Button>
      </div>

      <div className="mt-3 flex min-w-0 items-start gap-2">
        <h2 className="min-w-0 flex-1 text-[14px] font-semibold leading-snug text-foreground [overflow-wrap:anywhere]">
          {member.name}
        </h2>
        {member.archived && <ArchivedTag />}
      </div>
      <div className="mt-1.5 flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1 text-[12px] text-muted-foreground">
        <OrchestraStatusIcon member={member} />
        <span>{t(`orchestra.status.${orchestraStatusKey(member)}`)}</span>
        {model && (
          <>
            <span aria-hidden="true">·</span>
            <span className="min-w-0 truncate">{model}</span>
          </>
        )}
        {member.agentResourceLabel && (
          <>
            <span aria-hidden="true">·</span>
            <span className="flex min-w-0 items-center gap-1" title={t('orchestra.resourceHint')}>
              <Bot aria-hidden="true" className="size-3 shrink-0" />
              <span className="truncate">{member.agentResourceLabel}</span>
            </span>
          </>
        )}
      </div>
      <div className="mt-3 flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-[12px] text-muted-foreground">
        <span className="flex min-w-0 items-center gap-1.5">
          <Folder aria-hidden="true" className="size-3.5 shrink-0" />
          <span className="truncate">{member.workspaceName ?? t('orchestra.noWorkspace')}</span>
        </span>
        {member.branch && (
          <span className="flex min-w-0 items-center gap-1.5">
            <GitBranch aria-hidden="true" className="size-3.5 shrink-0" />
            <code className="truncate font-mono text-[11.5px] text-foreground/80">{member.branch}</code>
          </span>
        )}
      </div>

      <div
        role="tablist"
        aria-label={t('orchestra.member.viewsLabel')}
        className="my-5 flex gap-1 rounded-md bg-white/[0.04] p-1 ring-1 ring-white/[0.05]"
      >
        {tabs.map((value) => (
          <button
            key={value}
            id={tabId(value)}
            type="button"
            role="tab"
            aria-selected={tab === value}
            aria-controls="orchestra-member-panel"
            tabIndex={tab === value ? 0 : -1}
            onClick={() => onTabChange(value)}
            onKeyDown={(event) => {
              if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
              event.preventDefault()
              const next = tabs[(tabs.indexOf(value) + 1) % tabs.length]
              onTabChange(next)
              event.currentTarget.parentElement?.querySelector<HTMLButtonElement>(`#${tabId(next)}`)?.focus()
            }}
            className={cn(
              'flex-1 rounded px-2 py-1.5 text-center text-[12px] font-medium transition-colors duration-150 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring',
              tab === value
                ? 'bg-white/[0.10] text-foreground shadow-sm'
                : 'text-muted-foreground hover:bg-white/[0.04] hover:text-foreground'
            )}
          >
            {t(`orchestra.member.${value}`)}
          </button>
        ))}
      </div>

      <div id="orchestra-member-panel" role="tabpanel" aria-labelledby={tabId(tab)}>
        {tab === 'summary' ? (
          <OrchestraSummaryView state={detail} onRetry={onRetryDetail} locale={locale} />
        ) : (
          <OrchestraChangesView state={changes} onReload={onReloadChanges} />
        )}
      </div>
    </div>
  )
}

function SectionLabel({ children }: { children: ReactNode }) {
  return <h3 className={cn(SECTION_LABEL_CLASS, 'text-muted-foreground first:mt-0')}>{children}</h3>
}

function Pending({ label }: { label: string }) {
  return (
    <p role="status" className="flex items-center gap-2 py-4 text-[13px] text-muted-foreground">
      <Loader2 aria-hidden="true" className="size-3.5 animate-spin motion-reduce:animate-none" />
      {label}
    </p>
  )
}

export function OrchestraSummaryView({
  state,
  onRetry,
  locale = 'en',
}: {
  state: AsyncState<OrchestraMemberDetail>
  onRetry: () => void
  locale?: string
}) {
  const { t } = useTranslation('ui')
  if (state.kind === 'loading') return <Pending label={t('orchestra.member.loadingSummary')} />
  if (state.kind === 'error')
    return (
      <Notice
        action={
          <Button variant="outline" size="sm" onClick={onRetry}>
            {t('orchestra.retry')}
          </Button>
        }
      >
        {t('orchestra.member.summaryFailed', { error: state.message })}
      </Notice>
    )
  const { task, latestAnswer, latestAnswerAt } = state.value
  return (
    <div data-testid="orchestra-member-summary">
      <SectionLabel>{t('orchestra.member.task')}</SectionLabel>
      <div className="rounded-lg bg-white/[0.05] px-3.5 py-2.5 text-foreground ring-1 ring-white/[0.04]">
        {task.trim() ? <MarkdownViewer markdown={task} breaks /> : t('orchestra.member.noTask')}
      </div>
      <SectionLabel>
        {t('orchestra.member.latestAnswer')}
        {latestAnswerAt ? (
          <span className="normal-case tracking-normal"> · {relativeTime(locale, latestAnswerAt)}</span>
        ) : null}
      </SectionLabel>
      {latestAnswer?.trim() ? (
        <MarkdownViewer markdown={latestAnswer} />
      ) : (
        <p className="text-[13px] leading-5 text-muted-foreground">{t('orchestra.member.noAnswer')}</p>
      )}
    </div>
  )
}

function FileChanges({ file, defaultOpen }: { file: OrchestraChangedFile; defaultOpen: boolean }) {
  const { t } = useTranslation('ui')
  const [open, setOpen] = useState(defaultOpen)
  return (
    <li>
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
        className="flex w-full min-w-0 items-center gap-2 px-3 py-2 text-left transition-colors duration-150 hover:bg-white/[0.04] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring"
      >
        <FileDiff aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
        <code className="min-w-0 flex-1 truncate font-mono text-[12px] text-foreground/90" title={file.path}>
          {file.path || t('orchestra.member.unnamedFile')}
        </code>
        <code className="shrink-0 font-mono text-[11px] tabular-nums text-status-ready">+{file.additions}</code>
        <code className="shrink-0 font-mono text-[11px] tabular-nums text-destructive">−{file.deletions}</code>
        <ChevronDown
          aria-hidden="true"
          className={cn('size-3 shrink-0 text-muted-foreground transition-transform', open && 'rotate-180')}
        />
      </button>
      {open && <DiffLines lines={file.lines} className="border-t border-border bg-black/20 py-1" />}
    </li>
  )
}

/** A member's files and diff, as the Review tab reads them, or why there is nothing to show. */
export function OrchestraChangesView({
  state,
  onReload,
}: {
  state: AsyncState<MultiReviewData> | null
  onReload: () => void
}) {
  const { t } = useTranslation('ui')
  if (state === null) return <Notice>{t('orchestra.member.noWorkspaceChanges')}</Notice>
  if (state.kind === 'loading') return <Pending label={t('orchestra.member.loadingChanges')} />
  const reload = (
    <Button variant="outline" size="sm" onClick={onReload}>
      {t('orchestra.retry')}
    </Button>
  )
  if (state.kind === 'error')
    return <Notice action={reload}>{t('orchestra.member.changesFailed', { error: state.message })}</Notice>
  const changes = describeMemberChanges(state.value)
  if (changes.kind === 'no-git') return <Notice>{t('orchestra.member.noGit')}</Notice>
  if (changes.kind === 'empty')
    return (
      <Notice action={reload}>
        {changes.source === 'pr'
          ? t('orchestra.member.noChangesPr')
          : changes.branch
            ? t('orchestra.member.noChangesBranch', { branch: changes.branch })
            : t('orchestra.member.noChanges')}
      </Notice>
    )
  const manyRepos = changes.repos.length > 1
  const expandAll = changes.fileCount <= 3
  return (
    <div data-testid="orchestra-member-changes">
      <div className="mb-2 flex min-w-0 items-center justify-between gap-2">
        <p className="min-w-0 text-[11px] text-muted-foreground">
          {t('orchestra.member.filesChanged', { count: changes.fileCount })} ·{' '}
          <span className="tabular-nums text-status-ready">+{changes.additions}</span>{' '}
          <span className="tabular-nums text-destructive">−{changes.deletions}</span>
        </p>
        <Button
          variant="ghost"
          size="icon"
          className="size-6 shrink-0"
          onClick={onReload}
          title={t('orchestra.member.refreshChanges')}
          aria-label={t('orchestra.member.refreshChanges')}
        >
          <RotateCw className="!size-3.5" />
        </Button>
      </div>
      {changes.repos.map((repo) => (
        <section key={repo.name || 'repo'} className={cn(manyRepos && 'mt-4 first:mt-0')}>
          {manyRepos && (
            <h3 className={cn(SECTION_LABEL_CLASS, 'mt-0 flex items-center gap-1.5 text-muted-foreground')}>
              <GitBranch aria-hidden="true" className="size-3" />
              <span className="normal-case tracking-normal">{repo.name}</span>
            </h3>
          )}
          <ul className="divide-y divide-border overflow-hidden rounded-lg border border-border bg-white/[0.02]">
            {repo.files.map((file, index) => (
              <FileChanges key={`${file.path}-${index}`} file={file} defaultOpen={expandAll} />
            ))}
          </ul>
          <p className="mt-2 text-[11px] text-muted-foreground">
            {repo.source === 'pr' ? t('orchestra.member.diffPr') : t('orchestra.member.diffLocal')}
          </p>
        </section>
      ))}
    </div>
  )
}
