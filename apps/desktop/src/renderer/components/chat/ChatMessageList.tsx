import { useChatOwnerWindow, useChatSourceFocus } from '@/lib/chat-window-context'
import { subscriptionExhaustionMessageKey } from './subscription-failover-route'
import {
  Fragment,
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type RefObject,
} from 'react'
import { useTranslation } from 'react-i18next'
import { ChevronRight, Copy, Check, Pencil, FileText, ScanText, TriangleAlert, Sparkles } from 'lucide-react'
import { MarkdownViewer, type OpenFileReference } from '@/components/MarkdownViewer'
import { GenUiContext, type GenUiHost } from '@/genui/context'
import { genUiPreviewsOf } from '../../../shared/genui-widget'
import { cn } from '@/lib/utils'
import { useSettings } from '@/lib/use-settings'
import { hostApi, useHostId } from '@/lib/hosts/host-context'
import { useHosts } from '@/lib/hosts/use-hosts'
import { isRoutineHostCapable, shellRoutine } from '@/lib/routines/host-routines'
import { useAgentActivityMode } from '@/lib/agent-activity-preference'
import { baseToolName, chatActivitySegments, isSharedScreenshot } from '@/lib/agent-activity'
import { MemorySourcesChip } from './MemorySourcesChip'
import { ChatAgentActivity } from './ChatAgentActivity'
import { SharedToolImages, ToolCallCard } from './ToolCallCard'
import { ConversationDispatchCard, openConversationById } from './ConversationDispatchCard'
import { WorkspaceCreationCard } from './WorkspaceCreationCard'
import { LiveRoutineCreatedNotice, RoutineProposalCard } from '../routines/RoutineProposalCard'
import { RoutineReportCard } from '../routines/RoutineReportCard'
import { RoutineRunFailureCard } from '../routines/RoutineRunFailureCard'
import { RoutineRunTrigger } from '../routines/RoutineRunTrigger'
import type { LocalRoutine, LocalRoutineRun } from '../../../shared/routines'
import { ArtifactCard } from '../artifacts/ArtifactCard'
import { ARTIFACT_CARD_TOOLS } from '../../../shared/artifacts'
import { SubagentCard } from './SubagentCard'
import { BackstageRunLine } from './BackstageRunLine'
import { DecisionAnswerLines } from './MaestroDecisionTray'
import { type ChatBackstageRun, foldBackstageRuns, isBackstageMessage } from '../../../shared/maestro-backstage'
import { QuestionCard } from './QuestionCard'
import { TodoCard } from './TodoCard'
import { GeneratedImageCard } from './GeneratedImageCard'
import { ChatImageLightbox } from './ChatImageLightbox'
import { AttachmentImage } from './AttachmentImage'
import { PdfAttachmentChip } from './PdfAttachmentChip'
import { MediaAttachmentChip } from './MediaAttachmentChip'
import { ReviewReceiptCard, type ReviewReceiptActions } from './review/ReviewReceiptCard'
import type { ReviewJobInfo } from '../../../shared/review'
import { CUT_FINISH_REASONS, toolOutputText } from '../../../shared/chat'
import { formatResponseDuration, responseDurationMs } from '../../../shared/response-duration'
import type { ChatMessage, MessagePart } from '../../../shared/chat'
import { interleaveConsumedSteering, type SteeringTimelineEntry } from '../../../shared/steering-timeline'
import type { StructuredAgentMentionDraft } from '../../../shared/chat-agent-mentions'
import type { ConversationExperience } from '../../../shared/conversation-experience'
import type { SubagentAgentDto } from '../../../shared/subagent-profiles'
import { pasteShortcutLabel } from '../../../shared/shortcuts'
import { MentionEditor, type MentionEditorHandle } from './MentionEditor'
import { StandaloneEmptyState } from './StandaloneEmptyState'
import { TurnChanges, visibleTurnChanges, type TurnChangesEntry, type TurnChangesState } from './TurnChanges'

type AssistantSlice = Extract<SteeringTimelineEntry, { kind: 'assistant-slice' }>

type ChatMessageListEntry = SteeringTimelineEntry | { kind: 'menu-routine'; routine: LocalRoutine }

function interleaveMenuRoutines(
  entries: readonly SteeringTimelineEntry[],
  menuRoutines: readonly LocalRoutine[]
): ChatMessageListEntry[] {
  if (menuRoutines.length === 0) return [...entries]
  const sortedRoutines = [...menuRoutines].sort((a, b) => a.createdAt - b.createdAt)
  const out: ChatMessageListEntry[] = []
  let rIdx = 0
  for (const entry of entries) {
    // Only place routine notices before a full message or the first slice of a split turn.
    const anchorTime = entry.kind === 'message' || entry.isFirst ? entry.message.createdAt : null
    if (anchorTime !== null) {
      while (rIdx < sortedRoutines.length && sortedRoutines[rIdx].createdAt <= anchorTime) {
        out.push({ kind: 'menu-routine', routine: sortedRoutines[rIdx] })
        rIdx += 1
      }
    }
    out.push(entry)
  }
  while (rIdx < sortedRoutines.length) {
    out.push({ kind: 'menu-routine', routine: sortedRoutines[rIdx] })
    rIdx += 1
  }
  return out
}

function textOnlyParts(parts: readonly MessagePart[]): string {
  return parts
    .filter((p): p is Extract<MessagePart, { type: 'text' }> => p.type === 'text')
    .map((p) => p.text)
    .join('')
}

function textOnly(m: ChatMessage): string {
  return textOnlyParts(m.parts)
}

function messagePartsMarker(parts: readonly MessagePart[]): string {
  return parts
    .map((p) => {
      if (p.type === 'text' || p.type === 'reasoning' || p.type === 'compaction' || p.type === 'context')
        return `${p.type}:${p.text.length}`
      if (p.type === 'file') return `file:${p.kind}:${p.hidden ? 'h' : 'v'}:${p.name.length}`

      if (p.type === 'generated-image') return `img:${p.id}:${p.artifactId}`
      if (p.type === 'skill-invocation') return `skill:${p.name}:${p.args?.length ?? 0}`
      if (p.type === 'agent-mention') return `agent-mention:${p.name}`
      const out =
        p.state.status === 'completed'
          ? toolOutputText(p.state.output).length
          : p.state.status === 'error'
            ? p.state.error.length
            : p.state.status === 'denied'
              ? (p.state.reason?.length ?? 0)
              : p.state.status === 'running'
                ? toolOutputText(p.state.output).length // Follow live task output as the card grows.
                : 0
      return `tool:${p.toolCallId}:${p.toolName}:${p.state.status}:${out}`
    })
    .join('|')
}

const todoWriters = new WeakMap<ChatMessage, boolean>()

/** Whether a message holds a to-do card, the one part that reads which to-do list is the latest. */
function writesTodos(message: ChatMessage): boolean {
  let writes = todoWriters.get(message)
  if (writes === undefined) {
    writes = message.parts.some((part) => part.type === 'tool' && baseToolName(part.toolName) === 'todo_write')
    todoWriters.set(message, writes)
  }
  return writes
}

function plainText(m: ChatMessage): string {
  const invocation = m.parts
    .filter((p): p is Extract<MessagePart, { type: 'skill-invocation' }> => p.type === 'skill-invocation')
    .map((p) => `/${p.name}${p.args ? ` ${p.args}` : ''}`)
  return [...invocation, textOnly(m)].filter(Boolean).join('\n')
}

function CopyButton({ text }: { text: string }) {
  const ownerWindow = useChatOwnerWindow()
  const { t } = useTranslation('chat')
  const [done, setDone] = useState(false)
  return (
    <button
      type="button"
      title={t('messages.copy')}
      onClick={() => {
        ownerWindow.navigator.clipboard.writeText(text).then(() => {
          setDone(true)
          setTimeout(() => setDone(false), 1200)
        })
      }}
      className="rounded p-1 text-muted-foreground hover:bg-white/[0.06] hover:text-foreground"
    >
      {done ? <Check className="h-3.5 w-3.5 text-emerald-400" /> : <Copy className="h-3.5 w-3.5" />}
    </button>
  )
}

/** A worker's return in the backstage feed: who sent it, and its text folded until someone asks for it. */
function BackstageReturn({
  message,
  text,
  onOpenMention,
  searchQuery,
  currentSearchMatch,
}: {
  message: ChatMessage
  text: string
  onOpenMention?: (path: string, startLine?: number, endLine?: number) => void
  searchQuery?: string
  currentSearchMatch?: boolean
}) {
  const { t } = useTranslation('chat')
  const [open, setOpen] = useState(false)
  // A match must be on screen to be seen.
  const shown = open || !!searchQuery
  return (
    <div data-testid="maestro-backstage-return" className="flex min-w-0 max-w-full flex-col gap-1.5">
      {message.peer && <PeerMessageOrigin peer={message.peer} />}
      <button
        type="button"
        aria-expanded={shown}
        onClick={() => setOpen(!shown)}
        className="-mx-1 flex min-w-0 max-w-full items-center gap-1 self-start rounded px-1 py-0.5 text-left text-[12px] text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
      >
        <ChevronRight className={cn('size-3.5 shrink-0 transition-transform', shown && 'rotate-90')} aria-hidden="true" />
        <span className="shrink-0">{t(shown ? 'maestro.backstage.hideReturn' : 'maestro.backstage.showReturn')}</span>
        {!shown && <span className="min-w-0 truncate opacity-70">{text.replace(/\s+/g, ' ').slice(0, 160)}</span>}
      </button>
      {shown && (
        <div className="break-words rounded-xl border border-white/[0.06] bg-white/[0.03] px-3.5 py-2.5 text-[14px] leading-relaxed text-foreground [&_li]:whitespace-pre-wrap [&_p]:whitespace-pre-wrap">
          <MarkdownViewer
            markdown={text}
            onOpenMention={onOpenMention}
            searchQuery={searchQuery}
            currentSearchMatch={currentSearchMatch}
          />
        </div>
      )}
    </div>
  )
}

/** Which conversation sent a message, report or result; its name opens that conversation. */
function PeerMessageOrigin({ peer }: { peer: NonNullable<ChatMessage['peer']> }) {
  const { t } = useTranslation('chat')
  const focusSource = useChatSourceFocus()
  const hostId = useHostId()
  const key =
    peer.kind === 'report' ? 'link.reportFrom' : peer.kind === 'result' ? 'link.resultFrom' : 'link.messageFrom'
  if (peer.batch?.length) {
    return (
      <div className="flex flex-wrap gap-1" data-testid="maestro-result-batch">
        {peer.batch.map((origin) => (
          <PeerMessageOrigin key={origin.messageId} peer={{ ...origin, kind: 'result' }} />
        ))}
      </div>
    )
  }
  const label = t(key, { name: peer.fromConversationName })
  return (
    <button
      type="button"
      data-testid="conversation-message-origin"
      aria-label={label}
      title={label}
      onClick={() => {
        openConversationById(hostId, peer.fromConversationId)
        focusSource()
      }}
      className="w-fit rounded border border-violet-400/25 bg-violet-400/[0.08] px-2 py-0.5 text-left text-[10px] text-violet-200 hover:bg-violet-400/[0.16]"
    >
      {label}
    </button>
  )
}

function ResponseDuration({ message }: { message: ChatMessage }) {
  const { t } = useTranslation('chat')
  const [, tick] = useState(0)
  const live = message.responseStartedAt != null && message.responseDurationMs == null
  useEffect(() => {
    if (!live) return
    const id = setInterval(() => tick((n) => n + 1), 1000)
    return () => clearInterval(id)
  }, [live])
  const duration =
    message.responseDurationMs ??
    (message.responseStartedAt != null ? responseDurationMs(message.responseStartedAt) : undefined)
  if (duration == null) return null
  return (
    <span
      title={t('messages.responseTime', { duration: formatResponseDuration(duration) })}
      className="font-mono text-[11px] tabular-nums text-muted-foreground/70"
    >
      {formatResponseDuration(duration)}
    </span>
  )
}

/** Turns the host stopped on its own (tool loop, invalid calls, repetitive output); the stored text is English. */
function automaticStopMessageKey(errorCode?: string) {
  if (errorCode === 'tool-loop-stopped') return 'messages.toolLoopStopped' as const
  if (errorCode === 'invalid-tool-calls-stopped') return 'messages.invalidToolCallsStopped' as const
  if (errorCode === 'repetitive-output-stopped') return 'messages.repetitiveOutputStopped' as const
  return undefined
}

function Reasoning({ text, onOpenMention, searchQuery, currentSearchMatch }: SearchableTextProps) {
  if (!text.trim()) return null
  return (
    <div className="min-w-0 max-w-full rounded-lg border border-white/[0.06] bg-white/[0.015] px-3 py-2 text-[13px] italic text-muted-foreground">
      <MarkdownViewer
        markdown={text}
        onOpenMention={onOpenMention}
        searchQuery={searchQuery}
        currentSearchMatch={currentSearchMatch}
      />
    </div>
  )
}

interface SearchableTextProps {
  text: string
  onOpenMention?: OpenFileReference
  searchQuery?: string
  currentSearchMatch?: boolean
}

function Compaction({
  text,
  native = false,
  degraded = false,
  onOpenMention,
  searchQuery,
  currentSearchMatch,
}: SearchableTextProps & { native?: boolean; degraded?: boolean }) {
  const { t } = useTranslation('chat')
  return (
    <div className="my-1 flex min-w-0 max-w-full flex-col gap-2">
      <div className="flex items-center gap-2 text-[10px] font-medium uppercase tracking-wider text-muted-foreground/60">
        <span className="h-px flex-1 bg-white/[0.1]" />
        {t('messages.compacted')}
        <span className="h-px flex-1 bg-white/[0.1]" />
      </div>
      {degraded && (
        <div
          role="status"
          className="min-w-0 max-w-full rounded-lg border border-amber-400/20 bg-amber-400/[0.06] px-3 py-2 text-[12px] text-amber-200/90"
        >
          {t('messages.compactionDegraded')}
        </div>
      )}
      {native ? (
        <div className="min-w-0 max-w-full rounded-lg border border-white/[0.06] bg-white/[0.015] px-3 py-2 text-[12px] text-muted-foreground/80">
          {t('messages.nativeContextCheckpoint')}
        </div>
      ) : (
        <details className="min-w-0 max-w-full rounded-lg border border-white/[0.06] bg-white/[0.015] px-3 py-2">
          <summary className="cursor-pointer select-none text-[12px] text-muted-foreground/80 hover:text-foreground">
            {t('messages.previousContextSummary')}
          </summary>
          <div className="mt-2 text-[13px] text-muted-foreground">
            <MarkdownViewer
              markdown={text}
              onOpenMention={onOpenMention}
              searchQuery={searchQuery}
              currentSearchMatch={currentSearchMatch}
            />
          </div>
        </details>
      )}
    </div>
  )
}

function ContextImport({
  text,
  source,
  onOpenMention,
  searchQuery,
  currentSearchMatch,
}: SearchableTextProps & { source?: string }) {
  const { t } = useTranslation('chat')
  return (
    <div className="my-1 flex min-w-0 max-w-full flex-col gap-2">
      <div className="flex items-center gap-2 text-[10px] font-medium uppercase tracking-wider text-muted-foreground/60">
        <span className="h-px flex-1 bg-white/[0.1]" />
        {t('messages.contextImported')}
        {source ? ` · ${source}` : ''}
        <span className="h-px flex-1 bg-white/[0.1]" />
      </div>
      <details className="min-w-0 max-w-full rounded-lg border border-white/[0.06] bg-white/[0.015] px-3 py-2">
        <summary className="cursor-pointer select-none text-[12px] text-muted-foreground/80 hover:text-foreground">
          {t('messages.historyFrom', { source: source ?? t('messages.otherTool') })}
        </summary>
        <div className="mt-2 text-[13px] text-muted-foreground">
          <MarkdownViewer
            markdown={text}
            onOpenMention={onOpenMention}
            searchQuery={searchQuery}
            currentSearchMatch={currentSearchMatch}
          />
        </div>
      </details>
    </div>
  )
}

function SkillChip({ name, args, dir }: { name: string; args?: string; dir?: string }) {
  const { t } = useTranslation('chat')
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      <span
        title={dir ? t('messages.skillFolder', { dir }) : undefined}
        className="inline-flex items-center gap-1 rounded-md border border-violet-400/25 bg-violet-400/[0.14] px-1.5 py-0.5 font-mono text-[13px] text-violet-200"
      >
        <Sparkles className="h-3 w-3" />/{name}
      </span>
      {args && <span className="min-w-0 break-words text-[13px] text-foreground">{args}</span>}
    </div>
  )
}

function Part({
  part,
  latestTodoId,
  conversationId,
  messageId,
  onOpenImage,
  onOpenMention,
  searchQuery,
  currentSearchMatch,
}: {
  part: MessagePart
  latestTodoId: string | null

  conversationId: string
  messageId: string
  onOpenImage?: (src: string, name: string) => void
  onOpenMention?: OpenFileReference
  searchQuery?: string
  currentSearchMatch?: boolean
}) {
  if (part.type === 'text') {
    if (part.checkpoint === 'openai-native')
      return (
        <Compaction
          text={part.text}
          native
          onOpenMention={onOpenMention}
          searchQuery={searchQuery}
          currentSearchMatch={currentSearchMatch}
        />
      )
    if (!part.text) return null
    return (
      <MarkdownViewer
        markdown={part.text}
        onOpenMention={onOpenMention}
        searchQuery={searchQuery}
        currentSearchMatch={currentSearchMatch}
      />
    )
  }
  if (part.type === 'reasoning')
    return (
      <Reasoning
        text={part.text}
        onOpenMention={onOpenMention}
        searchQuery={searchQuery}
        currentSearchMatch={currentSearchMatch}
      />
    )
  if (part.type === 'file') return null
  if (part.type === 'compaction')
    return (
      <Compaction
        text={part.text}
        native={
          part.strategy === 'openai-native' || part.strategy === 'codex-native' || part.strategy === 'claude-native'
        }
        degraded={part.degraded === true}
        onOpenMention={onOpenMention}
        searchQuery={searchQuery}
        currentSearchMatch={currentSearchMatch}
      />
    )
  if (part.type === 'context')
    return (
      <ContextImport
        text={part.text}
        source={part.source}
        onOpenMention={onOpenMention}
        searchQuery={searchQuery}
        currentSearchMatch={currentSearchMatch}
      />
    )
  if (part.type === 'generated-image')
    return (
      <GeneratedImageCard part={part} conversationId={conversationId} messageId={messageId} onOpenImage={onOpenImage} />
    )

  if (part.type === 'skill-invocation') return <SkillChip name={part.name} args={part.args} dir={part.dir} />
  // Agent mentions are composer metadata and do not render inside message bubbles.
  if (part.type === 'agent-mention') return null
  if (part.type === 'tool') {
    const toolPart = part
    const toolBase = baseToolName(toolPart.toolName)
    if (toolBase === 'ask_question') return <QuestionCard part={toolPart} />
    if (toolBase === 'todo_write') return toolPart.toolCallId === latestTodoId ? <TodoCard part={toolPart} /> : null
    if (toolBase === 'start_conversations')
      return <ConversationDispatchCard part={toolPart} conversationId={conversationId} messageId={messageId} />
    if (toolBase === 'create_workspace')
      return <WorkspaceCreationCard part={toolPart} conversationId={conversationId} messageId={messageId} />
    if (toolBase === 'routine_propose')
      return <RoutineProposalCard part={toolPart} conversationId={conversationId} messageId={messageId} />
    if (toolBase === 'routine_run_report')
      return <RoutineReportCard part={toolPart} conversationId={conversationId} messageId={messageId} />
    if (ARTIFACT_CARD_TOOLS.includes(toolPart.toolName))
      return <ArtifactCard part={toolPart} conversationId={conversationId} messageId={messageId} />
    if (toolBase === 'task')
      return (
        <SubagentCard
          part={toolPart}
          conversationId={conversationId}
          messageId={messageId}
          onOpenMention={onOpenMention}
        />
      )
    return <ToolCallCard part={toolPart} conversationId={conversationId} messageId={messageId} />
  }
  return null
}

interface EditCtx {
  editingId: string | null
  onStartEdit: (id: string, text: string) => void
  onCancelEdit: () => void
  onSubmitEdit: (id: string, payload: { text: string; agentMentions: StructuredAgentMentionDraft[] }) => void
}

function UserEditor({
  id,
  initial,
  mentions,
  agents,
  onCancel,
  onSubmit,
  onOpenMention,
}: {
  id: string
  initial: string
  mentions: StructuredAgentMentionDraft[]

  agents: SubagentAgentDto[] | null
  onCancel: () => void
  onSubmit: (id: string, payload: { text: string; agentMentions: StructuredAgentMentionDraft[] }) => void
  onOpenMention?: (path: string, startLine?: number, endLine?: number) => void
}) {
  const { t } = useTranslation('chat')
  const [text, setText] = useState(initial)
  const [draftMentions, setDraftMentions] = useState<StructuredAgentMentionDraft[]>(mentions)
  const editorRef = useRef<MentionEditorHandle>(null)

  const submit = () => {
    const { text: serialized, mentions: liveMentions } = editorRef.current?.serialize() ?? {
      text,
      mentions: draftMentions,
    }
    if (!serialized.trim()) return
    onSubmit(id, { text: serialized, agentMentions: liveMentions })
  }

  return (
    <div className="rounded-xl border border-white/[0.12] bg-white/[0.05] px-3.5 py-2.5">
      <MentionEditor
        ref={editorRef}
        value={text}
        onChange={setText}
        onMentionsChange={setDraftMentions}
        structuredAgentMentions={draftMentions}
        agents={agents}
        autoFocus
        placeholder={t('composer.placeholder', { pasteShortcut: pasteShortcutLabel(window.api.platformInfo.os) })}
        className="max-h-[240px] w-full resize-none overflow-y-auto bg-transparent"
        maxHeight={240}
        onOpenMention={onOpenMention}
        onRequestSubmit={submit}
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            onCancel()
            return true
          }
          return false
        }}
      />
      <div className="mt-1.5 flex justify-end gap-2">
        <button
          type="button"
          onClick={onCancel}
          className="rounded-md border border-white/10 px-2.5 py-1 text-[12px] text-muted-foreground hover:bg-white/5"
        >
          {t('messages.cancel')}
        </button>
        <button
          type="button"
          onClick={submit}
          disabled={!text.trim()}
          className="rounded-md bg-indigo-500 px-2.5 py-1 text-[12px] font-medium text-white hover:bg-indigo-400 disabled:opacity-50"
        >
          {t('messages.send')}
        </button>
      </div>
    </div>
  )
}

function FileParts({
  files,
  onOpenImage,
  conversationId,
  messageId,
}: {
  files: Extract<MessagePart, { type: 'file' }>[]
  onOpenImage?: (src: string, name: string) => void
  conversationId: string
  messageId: string
}) {
  const { t } = useTranslation('chat')
  if (files.length === 0) return null
  return (
    <div className="flex flex-wrap gap-1.5">
      {files.map((f) =>
        f.kind === 'image' ? (
          <span key={f.id} className="relative">
            <AttachmentImage part={f} conversationId={conversationId} messageId={messageId} onOpenImage={onOpenImage} />

            {f.description && (
              <span className="absolute bottom-0 right-0 flex items-center gap-0.5 rounded-tl bg-black/75 px-1 py-0.5 text-[9px] text-emerald-300">
                <ScanText className="h-2.5 w-2.5" />
                {t('messages.imageDescribedBadge')}
              </span>
            )}
          </span>
        ) : f.kind === 'pdf' ? (
          <PdfAttachmentChip key={f.id} part={f} conversationId={conversationId} messageId={messageId} />
        ) : f.kind === 'audio' || f.kind === 'video' ? (
          <MediaAttachmentChip key={f.id} part={f} conversationId={conversationId} messageId={messageId} />
        ) : (
          <span
            key={f.id}
            className="inline-flex items-center gap-1.5 rounded-md border border-white/[0.08] bg-white/[0.04] px-2 py-1 text-[12px] text-foreground"
            title={f.name}
          >
            <FileText className="h-3.5 w-3.5 text-muted-foreground" />
            <span className="max-w-[160px] truncate">{f.name}</span>
          </span>
        )
      )}
    </div>
  )
}

const Bubble = memo(function Bubble({
  message,
  slice,
  steeringPending,
  isRoutineRun = false,
  onEditRoutineModel,
  onRunRoutineAgain,
  canEdit,
  editLocked = false,
  isEditing,
  latestTodoId,
  compact,
  live,
  agents,
  onStartEdit,
  onCancelEdit,
  onSubmitEdit,
  onRetrySteering,
  reviewReceipt,
  onOpenMention,
  onOpenImage,
  onUiSend,
  searchQuery,
  currentSearchMatch,
  turnChangesEntry,
}: {
  message: ChatMessage
  slice?: AssistantSlice
  /** True only for a queued steering message while its turn is still running. */
  steeringPending?: boolean
  isRoutineRun?: boolean
  onEditRoutineModel?: () => void
  onRunRoutineAgain?: () => void
  canEdit: boolean
  /** Editing would remove work that stays merged; the button says so instead. */
  editLocked?: boolean
  isEditing: boolean

  latestTodoId: string | null
  /** Fold the reasoning and tool calls into an activity line (the compact agent-activity view). */
  compact: boolean
  /** This is the assistant message the running turn is writing. */
  live: boolean

  agents?: SubagentAgentDto[] | null
  onStartEdit: (id: string, text: string) => void
  onCancelEdit: () => void
  onSubmitEdit: (id: string, payload: { text: string; agentMentions: StructuredAgentMentionDraft[] }) => void
  onRetrySteering?: (text: string) => void
  reviewReceipt?: ReviewReceiptProps
  onOpenMention?: (path: string, startLine?: number, endLine?: number) => void
  onOpenImage?: (src: string, name: string) => void
  /** Sends what a generated interface of this message asks to send as the user. */
  onUiSend?: (text: string) => void
  searchQuery?: string
  currentSearchMatch?: boolean
  /** The file changes of the turn that wrote this answer. */
  turnChangesEntry?: TurnChangesEntry
}) {
  const { t } = useTranslation('chat')
  const { openSettings } = useSettings()
  const isFirst = slice ? slice.isFirst : true
  const isTail = slice ? slice.isTail : true
  const sliceLive = isTail && live
  const renderedParts = slice ? slice.parts : message.parts
  const partOffset = slice ? slice.partOffset : 0
  const previews = useMemo(() => genUiPreviewsOf(message.parts), [message.parts])
  const genUiHost = useMemo<GenUiHost>(() => ({ live: sliceLive, send: onUiSend, previews }), [sliceLive, onUiSend, previews])
  const isUser = message.role === 'user'
  const text = plainText(message)
  const bodyText = textOnly(message)
  const sliceText = slice ? textOnlyParts(renderedParts) : text
  const copyText = sliceText.trim() ? sliceText : text
  const turnChanges = isTail ? visibleTurnChanges(message, turnChangesEntry) : null

  const files = message.parts.filter((p): p is Extract<MessagePart, { type: 'file' }> => p.type === 'file' && !p.hidden)

  const skillInvocations = message.parts.filter(
    (p): p is Extract<MessagePart, { type: 'skill-invocation' }> => p.type === 'skill-invocation'
  )

  const hasAgentMentions = message.parts.some((p) => p.type === 'agent-mention')
  const catalogLoading = agents === null || agents === undefined
  const editBlockedByCatalog = hasAgentMentions && catalogLoading

  if (isUser) {
    if (message.source === 'routine-run' && message.routineRun) {
      return <RoutineRunTrigger meta={message.routineRun} />
    }
    if (isBackstageMessage(message) && message.peer) {
      return (
        <BackstageReturn
          message={message}
          text={bodyText}
          onOpenMention={onOpenMention}
          searchQuery={searchQuery}
          currentSearchMatch={currentSearchMatch}
        />
      )
    }
    if (message.source === 'maestro-decision' && message.decisionAnswers) {
      return <DecisionAnswerLines answers={message.decisionAnswers} />
    }
    if (isEditing) {
      const editMentions: StructuredAgentMentionDraft[] = message.parts
        .filter((p): p is Extract<MessagePart, { type: 'agent-mention' }> => p.type === 'agent-mention')
        .filter((p) => typeof p.start === 'number' && typeof p.end === 'number')
        .map((p) => ({ id: p.id, name: p.name, start: p.start!, end: p.end! }))
      return (
        <UserEditor
          id={message.id}
          initial={text}
          mentions={editMentions}
          agents={agents ?? null}
          onCancel={onCancelEdit}
          onSubmit={onSubmitEdit}
          onOpenMention={onOpenMention}
        />
      )
    }
    return (
      <div className="group flex w-full min-w-0 max-w-full flex-col gap-1">
        {message.source === 'conversation-dispatch' && (
          <span
            data-testid="conversation-dispatch-origin"
            className="w-fit rounded border border-violet-400/25 bg-violet-400/[0.08] px-2 py-0.5 text-[10px] text-violet-200"
          >
            {t('dispatch.startedFrom')}
          </span>
        )}
        {message.source === 'conversation-message' && message.peer && <PeerMessageOrigin peer={message.peer} />}
        {message.decisionAnswers && <DecisionAnswerLines answers={message.decisionAnswers} />}
        {message.botName && (
          <span
            data-testid="bot-message-author"
            className="w-fit rounded border border-sky-400/25 bg-sky-400/[0.08] px-2 py-0.5 text-[10px] text-sky-300"
          >
            {t('bots.sentBy', { ns: 'ui', name: message.botName })}
          </span>
        )}
        <FileParts
          files={files}
          onOpenImage={onOpenImage}
          conversationId={message.conversationId}
          messageId={message.id}
        />
        {skillInvocations.map((p) => (
          <SkillChip key={p.id} name={p.name} args={p.args} dir={p.dir} />
        ))}

        {bodyText.trim() && (
          // Only paragraphs and list items keep line breaks: on the whole bubble, the line endings Markdown leaves
          // between blocks showed as blank lines.
          <div className="break-words rounded-xl border border-white/[0.06] bg-white/[0.05] px-3.5 py-2.5 text-[15px] leading-relaxed text-foreground [&_li]:whitespace-pre-wrap [&_p]:whitespace-pre-wrap">
            <MarkdownViewer
              markdown={bodyText}
              onOpenMention={onOpenMention}
              searchQuery={searchQuery}
              currentSearchMatch={currentSearchMatch}
            />
          </div>
        )}
        <MemorySourcesChip message={message} variant="recalled" onOpenMention={onOpenMention} />
        {message.steering &&
          message.steering.status !== 'consumed' &&
          (message.steering.status === 'failed' || steeringPending) && (
            <div className="flex items-center gap-2 text-[11px] text-muted-foreground">
              <span>
                {message.steering.unconfirmed
                  ? t('view.steerUncertain')
                  : message.steering.status === 'failed'
                    ? t('messages.steeringFailed', { defaultValue: 'Not applied to the active turn.' })
                    : t('messages.steeringQueued', { defaultValue: 'Queued into the active turn.' })}
              </span>
              {message.steering.status === 'failed' &&
                !message.steering.unconfirmed &&
                !message.peer &&
                onRetrySteering && (
                  <button
                    type="button"
                    onClick={() => onRetrySteering(text)}
                    className="rounded border border-white/10 px-1.5 py-0.5 text-foreground hover:bg-white/[0.06]"
                  >
                    {t('messages.steeringRetry', { defaultValue: 'Queue retry' })}
                  </button>
                )}
            </div>
          )}
        {/* Sits in the gap under the bubble (the list pulls the next message up by its height), shown on hover. */}
        <div className="-mt-1 flex h-5 items-center justify-end gap-0.5 opacity-0 transition-opacity focus-within:opacity-100 group-hover:opacity-100 [&_button]:p-[3px]">
          <CopyButton text={text} />
          {canEdit && (
            <button
              type="button"
              title={
                editLocked
                  ? t('messages.editResendBackstage')
                  : editBlockedByCatalog
                    ? t('messages.editResendLoading', { defaultValue: 'Loading agents…' })
                    : t('messages.editResend')
              }
              disabled={editBlockedByCatalog || editLocked}
              onClick={() => {
                if (editBlockedByCatalog || editLocked) return
                onStartEdit(message.id, text)
              }}
              className="rounded p-1 text-muted-foreground hover:bg-white/[0.06] hover:text-foreground disabled:cursor-not-allowed disabled:opacity-40"
            >
              <Pencil className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
      </div>
    )
  }

  if (message.review) {
    return (
      <ReviewReceiptCard
        messageId={message.id}
        report={message.review}
        check={reviewReceipt?.check}
        busy={reviewReceipt?.busy}
        actions={reviewReceipt?.actions}
        onOpenFile={onOpenMention}
      />
    )
  }

  const wasCut = !message.error && message.finishReason != null && CUT_FINISH_REASONS.has(message.finishReason)
  const renderPart = (p: MessagePart, i: number) => (
    <Part
      key={p.type === 'tool' ? p.toolCallId : `${p.type}-${i}`}
      part={p}
      latestTodoId={latestTodoId}
      conversationId={message.conversationId}
      messageId={message.id}
      onOpenImage={onOpenImage}
      onOpenMention={onOpenMention}
      searchQuery={searchQuery}
      currentSearchMatch={currentSearchMatch}
    />
  )

  const renderSharedImages = (part: Extract<MessagePart, { type: 'tool' }>) => (
    <SharedToolImages
      key={`shared-images-${part.toolCallId}`}
      part={part}
      conversationId={message.conversationId}
      messageId={message.id}
      onOpenImage={onOpenImage}
    />
  )

  const body = (
    <>
      {isFirst && <MemorySourcesChip message={message} variant="used" onOpenMention={onOpenMention} />}
      {compact
        ? chatActivitySegments(renderedParts, sliceLive, { turnLive: live }).map((segment) =>
            segment.kind === 'activity' ? (
              <ChatAgentActivity
                key={`agent-activity-${slice ? slice.sliceIndex : 0}`}
                message={message}
                steps={segment.steps}
                live={sliceLive}
                showDuration={isTail}
                writing={segment.writing}
                waitingAnswer={segment.waitingAnswer}
                subagents={segment.subagents}
                onOpenMention={onOpenMention}
                searchQuery={searchQuery}
                currentSearchMatch={currentSearchMatch}
              />
            ) : segment.kind === 'images' ? (
              renderSharedImages(segment.part)
            ) : (
              renderPart(segment.part, partOffset + segment.index)
            )
          )
        : renderedParts.map((p, i) =>
            // The expanded view shows a shared screenshot under its tool card, which stays collapsed.
            isSharedScreenshot(p) ? (
              <Fragment key={p.toolCallId}>
                {renderPart(p, partOffset + i)}
                {renderSharedImages(p)}
              </Fragment>
            ) : (
              renderPart(p, partOffset + i)
            )
          )}
      {isTail &&
        message.error &&
        (isRoutineRun ? (
          <RoutineRunFailureCard
            error={
              message.errorCode === 'process-interrupted'
                ? t('messages.processInterruptedError')
                : message.errorCode === 'claude-authentication-required'
                  ? t('messages.claudeAuthenticationRequired')
                  : subscriptionExhaustionMessageKey(message.errorCode)
                    ? t(subscriptionExhaustionMessageKey(message.errorCode)!)
                    : automaticStopMessageKey(message.errorCode)
                      ? t(automaticStopMessageKey(message.errorCode)!)
                      : message.error
            }
            onSwitchModel={onEditRoutineModel}
            onRunAgain={onRunRoutineAgain}
          />
        ) : (
          <div
            role={
              message.errorCode === 'claude-authentication-required' ||
              subscriptionExhaustionMessageKey(message.errorCode)
                ? 'alert'
                : undefined
            }
            className="flex min-w-0 max-w-full flex-col items-start gap-2 rounded-lg border border-red-500/40 bg-red-500/10 px-3 py-2 text-[14px] text-red-300"
          >
            <span>
              {message.errorCode === 'process-interrupted'
                ? t('messages.processInterruptedError')
                : message.errorCode === 'claude-authentication-required'
                  ? t('messages.claudeAuthenticationRequired')
                  : subscriptionExhaustionMessageKey(message.errorCode)
                    ? t(subscriptionExhaustionMessageKey(message.errorCode)!)
                    : automaticStopMessageKey(message.errorCode)
                      ? t(automaticStopMessageKey(message.errorCode)!)
                      : message.error}
            </span>
            {message.errorCode === 'claude-authentication-required' && (
              <button
                type="button"
                onClick={() => openSettings('chat')}
                className="rounded-md border border-red-300/30 bg-red-300/10 px-2.5 py-1.5 text-[12px] font-medium text-red-100 hover:bg-red-300/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-red-300/70"
              >
                {t('messages.manageClaudeConnection')}
              </button>
            )}
          </div>
        ))}
      {isTail && wasCut && (
        <div className="flex min-w-0 max-w-full items-center gap-1.5 rounded-lg border border-amber-500/30 bg-amber-500/[0.08] px-3 py-1.5 text-[12px] text-amber-200/90">
          <TriangleAlert className="h-3.5 w-3.5 shrink-0" />
          {t('messages.interrupted')}
        </div>
      )}
      {isTail && (copyText.trim() || turnChanges || message.responseDurationMs != null || message.responseStartedAt != null) && (
        <div className="flex flex-wrap items-center gap-1.5">
          <div className="opacity-0 transition-opacity group-hover:opacity-100">
            {copyText.trim() && <CopyButton text={copyText} />}
          </div>
          <ResponseDuration message={message} />
          {turnChanges && <TurnChanges entry={turnChanges} />}
        </div>
      )}
    </>
  )

  return (
    <div className="group flex w-full min-w-0 max-w-full flex-col gap-2.5">
      <GenUiContext.Provider value={genUiHost}>{body}</GenUiContext.Provider>
    </div>
  )
})

interface Props extends EditCtx {
  conversationId?: string
  isRoutineRun?: boolean
  routineRun?: LocalRoutineRun | null
  onEditRoutineModel?: () => void
  onRunRoutineAgain?: () => void
  messages: ChatMessage[]

  readOnly?: boolean
  experience?: ConversationExperience
  /** A standalone chat opens on its own empty state, which offers starter prompts through `onStarterPrompt`. */
  scope?: 'standalone' | 'project'
  onStarterPrompt?: (prompt: string, starters: string[]) => void
  streaming: boolean
  visible: boolean

  agents?: SubagentAgentDto[] | null

  onOpenMention?: OpenFileReference

  scrollContainerRef?: RefObject<HTMLDivElement | null>
  /** Prepend older messages when scrolling to the top and return the count added. */
  onLoadOlder?: () => Promise<number>

  hasMore?: boolean

  highlightMsgId?: string | null

  searchQuery?: string

  searchHitIds?: ReadonlySet<string>

  currentSearchHitId?: string | null
  onRetrySteering?: (text: string) => void
  /** Sends what a generated interface asks to send as the user; absent where the person cannot write. */
  onUiSend?: (text: string) => void
  /** What review receipts need: a check that runs, whether the agent works, and their actions. */
  reviewReceipt?: ReviewReceiptProps
  /** Each turn's file changes, with undo; absent where turns are not snapshotted. */
  turnChanges?: TurnChangesState
  /** The backstage stretches between these messages, one line each; absent where there is none to tell. */
  backstage?: BackstageLines
}

export interface BackstageLines {
  runs: readonly ChatBackstageRun[]
  /** The running turn works backstage. */
  live: boolean
  onOpen?: (run: ChatBackstageRun | null) => void
}

/** Absent actions leave receipts read-only. */
export interface ReviewReceiptProps {
  check: ReviewJobInfo | null
  busy: boolean
  actions?: ReviewReceiptActions
}

export const ChatMessageList = memo(function ChatMessageList({
  conversationId: providedConversationId,
  isRoutineRun = false,
  routineRun = null,
  onEditRoutineModel,
  onRunRoutineAgain,
  messages,
  experience = 'standard',
  scope,
  onStarterPrompt,
  streaming,
  visible,
  agents,
  onOpenMention,
  editingId,
  onStartEdit,
  onCancelEdit,
  onSubmitEdit,
  scrollContainerRef,
  onLoadOlder,
  hasMore,
  highlightMsgId,
  searchQuery,
  searchHitIds,
  currentSearchHitId,
  readOnly = false,
  onRetrySteering,
  onUiSend,
  reviewReceipt,
  turnChanges,
  backstage,
}: Props) {
  const ownerWindow = useChatOwnerWindow() as Window & typeof globalThis
  const { t } = useTranslation('chat')
  const [lightbox, setLightbox] = useState<{ src: string; name: string } | null>(null)
  const rowReviewReceipt = useMemo(
    () => (readOnly && reviewReceipt ? { ...reviewReceipt, actions: undefined } : reviewReceipt),
    [readOnly, reviewReceipt]
  )

  const openImage = useCallback((src: string, name: string) => setLightbox({ src, name }), [])
  const closeImage = useCallback(() => setLightbox(null), [])

  const hostId = useHostId()
  const hosts = useHosts()
  const activeConversationId = providedConversationId ?? messages[0]?.conversationId ?? null
  const [menuRoutines, setMenuRoutines] = useState<LocalRoutine[]>([])

  const onlineRoutineHostIds = useMemo(
    () => hosts.filter((h) => isRoutineHostCapable(h) && (!h.remote || h.state === 'online')).map((h) => h.id),
    [hosts]
  )
  const onlineRoutineHostKey = onlineRoutineHostIds.join('|')

  useEffect(() => {
    if (!activeConversationId || isRoutineRun || onlineRoutineHostIds.length === 0) {
      setMenuRoutines([])
      return
    }
    let alive = true
    const load = async () => {
      try {
        const lists = await Promise.all(
          onlineRoutineHostIds.map(async (hId) => {
            try {
              const list = await hostApi(hId).routinesList()
              return list
                .filter(
                  (r) =>
                    r.origin?.via === 'menu' &&
                    r.origin.conversationId === activeConversationId &&
                    (r.origin.hostId ?? hId) === hostId
                )
                .map((r) => shellRoutine(hId, r))
            } catch {
              return []
            }
          })
        )
        if (!alive) return
        setMenuRoutines(lists.flat())
      } catch {
        /* Ignore when routines API is unavailable in isolated contexts. */
      }
    }
    void load()
    const unsubs = onlineRoutineHostIds.map((hId) => hostApi(hId).onRoutinesChanged?.(() => void load()))
    return () => {
      alive = false
      for (const off of unsubs) off?.()
    }
  }, [activeConversationId, isRoutineRun, hostId, onlineRoutineHostKey])

  const visibleMessages = useMemo(() => messages.filter((m) => !m.internal), [messages])
  const steeredTimeline = useMemo(() => interleaveConsumedSteering(visibleMessages), [visibleMessages])
  const timeline = useMemo(
    () => interleaveMenuRoutines(steeredTimeline, menuRoutines),
    [steeredTimeline, menuRoutines]
  )

  const backstageRuns = useMemo(
    () => foldBackstageRuns(messages, backstage?.runs ?? []),
    [messages, backstage?.runs]
  )
  const backstageLive = backstage?.live === true
  const lastVisibleId = visibleMessages.at(-1)?.id ?? null
  /** The line under a message: its stretch of backstage work, or the one that just started. */
  const backstageLine = (anchor: string | null) => {
    const run = backstageRuns.get(anchor) ?? null
    const live = backstageLive && anchor === lastVisibleId
    return run || live ? <BackstageRunLine run={run} live={live} onOpen={backstage?.onOpen} /> : null
  }

  let lastUserId: string | null = null
  for (let i = visibleMessages.length - 1; i >= 0; i--) {
    if (visibleMessages[i].role === 'user') {
      lastUserId = visibleMessages[i].id
      break
    }
  }

  // Backstage work after a message reviewed and merged on top of it: cutting the message would hide that, not undo it.
  const lastUserIndex = visibleMessages.findIndex((message) => message.id === lastUserId)
  const editLocked =
    lastUserIndex >= 0 && visibleMessages.slice(lastUserIndex).some((message) => backstageRuns.has(message.id))

  let latestTodoId: string | null = null
  for (const m of visibleMessages)
    for (const p of m.parts) if (p.type === 'tool' && p.toolName === 'todo_write') latestTodoId = p.toolCallId

  const compact = useAgentActivityMode() === 'compact'
  // The running turn writes the newest assistant message until it finishes; a steering message may follow it.
  let liveMessageId: string | null = null
  if (streaming)
    for (let i = visibleMessages.length - 1; i >= 0; i--) {
      const m = visibleMessages[i]
      if (m.role !== 'assistant') continue
      if (m.finishReason == null && !m.error && m.responseDurationMs == null) liveMessageId = m.id
      break
    }
  const liveMessage = liveMessageId ? visibleMessages.find((m) => m.id === liveMessageId) : undefined
  const liveTailEntry = liveMessageId
    ? steeredTimeline.find(
        (entry): entry is AssistantSlice =>
          entry.kind === 'assistant-slice' && entry.message.id === liveMessageId && entry.isTail
      )
    : undefined
  const liveTailParts = liveTailEntry ? liveTailEntry.parts : liveMessage?.parts
  // The live activity line replaces the "generating" footer; a plain answer still streaming keeps the footer.
  const liveLine =
    compact &&
    !!liveMessage &&
    !!liveTailParts &&
    chatActivitySegments(liveTailParts, true).some((s) => s.kind === 'activity')

  const last = visibleMessages.length ? visibleMessages[visibleMessages.length - 1] : null
  const trackedMessage = liveMessage ?? last
  const lastRun = lastVisibleId ? backstageRuns.get(lastVisibleId) : undefined
  const lastMarker = `${backstageLive}:${lastRun?.returns ?? 0}:${timeline.length}:${trackedMessage ? messagePartsMarker(trackedMessage.parts) : ''}`
  const lastTimelineEntry = timeline.length ? timeline[timeline.length - 1] : null
  const trailingUserId =
    lastTimelineEntry?.kind === 'message' && lastTimelineEntry.message.role === 'user'
      ? lastTimelineEntry.message.id
      : null

  const previousOwnerWindowRef = useRef(ownerWindow)
  const nearBottomRef = useRef(true)
  const prevVisibleRef = useRef(false)
  const lastScrolledUserIdRef = useRef<string | null>(null)

  const postSendScrollRafRef = useRef<number | null>(null)

  const anchorRef = useRef<{ scrollHeight: number; scrollTop: number } | null>(null)
  const firstIdRef = useRef<string | null>(null)
  const contentRef = useRef<HTMLDivElement>(null)

  const triggerLoadOlder = useCallback(async () => {
    const el = scrollContainerRef?.current
    if (!el || anchorRef.current || !onLoadOlder) return
    anchorRef.current = { scrollHeight: el.scrollHeight, scrollTop: el.scrollTop }
    let added = 0
    try {
      added = await onLoadOlder()
    } catch {
      added = 0
    }

    if (!added) anchorRef.current = null
  }, [scrollContainerRef, onLoadOlder])

  useEffect(() => {
    const el = scrollContainerRef?.current
    if (!el) return
    const onScroll = () => {
      nearBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80
      if (el.scrollTop < 240 && hasMore) void triggerLoadOlder()
    }
    el.addEventListener('scroll', onScroll, { passive: true })
    return () => el.removeEventListener('scroll', onScroll)
  }, [scrollContainerRef, hasMore, triggerLoadOlder])

  useLayoutEffect(
    () => () => {
      if (postSendScrollRafRef.current !== null) ownerWindow.cancelAnimationFrame(postSendScrollRafRef.current)
      postSendScrollRafRef.current = null
    },
    [ownerWindow]
  )

  useLayoutEffect(() => {
    const destinationChanged = previousOwnerWindowRef.current !== ownerWindow
    previousOwnerWindowRef.current = ownerWindow
    const becameVisible = visible && !prevVisibleRef.current
    prevVisibleRef.current = visible
    if (!visible) {
      if (postSendScrollRafRef.current !== null) ownerWindow.cancelAnimationFrame(postSendScrollRafRef.current)
      postSendScrollRafRef.current = null
      return
    }
    if (anchorRef.current) return
    const el = scrollContainerRef?.current
    if (!el) return
    const userMessageArrived = !destinationChanged && trailingUserId !== null && trailingUserId !== lastScrolledUserIdRef.current
    lastScrolledUserIdRef.current = trailingUserId
    if (userMessageArrived) {
      nearBottomRef.current = true
      if (postSendScrollRafRef.current !== null) ownerWindow.cancelAnimationFrame(postSendScrollRafRef.current)
      postSendScrollRafRef.current = ownerWindow.requestAnimationFrame(() => {
        postSendScrollRafRef.current = null
        const currentEl = scrollContainerRef?.current
        if (!currentEl || anchorRef.current) return
        currentEl.scrollTop = currentEl.scrollHeight
        nearBottomRef.current = true
      })
    }
    if (becameVisible || nearBottomRef.current) el.scrollTop = el.scrollHeight
  }, [ownerWindow, visibleMessages, lastMarker, trailingUserId, visible, scrollContainerRef])

  useEffect(() => {
    const content = contentRef.current
    const scroller = scrollContainerRef?.current
    if (!content || !scroller || typeof ownerWindow.ResizeObserver === 'undefined') return
    let frame = 0
    const observer = new ownerWindow.ResizeObserver(() => {
      if (!visible || anchorRef.current || !nearBottomRef.current) return
      ownerWindow.cancelAnimationFrame(frame)
      frame = ownerWindow.requestAnimationFrame(() => {
        if (visible && !anchorRef.current && nearBottomRef.current) scroller.scrollTop = scroller.scrollHeight
      })
    })
    observer.observe(content)
    return () => {
      observer.disconnect()
      ownerWindow.cancelAnimationFrame(frame)
    }
  }, [ownerWindow, scrollContainerRef, visible])

  useLayoutEffect(() => {
    const el = scrollContainerRef?.current
    const firstId = messages.length ? messages[0].id : null
    if (anchorRef.current && el && firstId !== firstIdRef.current) {
      el.scrollTop = anchorRef.current.scrollTop + (el.scrollHeight - anchorRef.current.scrollHeight)
      anchorRef.current = null
    }
    firstIdRef.current = firstId
  }, [messages])

  if (visibleMessages.length === 0 && menuRoutines.length === 0) {
    if (scope === 'standalone' && experience !== 'maestro')
      return <StandaloneEmptyState onPick={readOnly ? undefined : onStarterPrompt} />
    return (
      <div className="flex h-full items-center justify-center px-6 text-center text-[14px] text-muted-foreground">
        <div className="max-w-sm">
          <p className="text-[15px] font-medium text-foreground">
            {experience === 'maestro' ? 'Maestro' : 'Maestrly Chat'}
          </p>
          <p className="mt-1.5">
            {experience === 'maestro' ? t('messages.maestroEmptyState') : t('messages.emptyState')}
          </p>
        </div>
      </div>
    )
  }

  return (
    <div
      ref={contentRef}
      className={cn(
        'chat-msgs mx-auto flex w-full min-w-0 max-w-3xl flex-col gap-5 px-3 py-5',
        // The swarm pill floats over the bottom corner, where a backstage line is often the last thing said.
        backstage && experience === 'maestro' && 'pb-14'
      )}
    >
      {lightbox && <ChatImageLightbox src={lightbox.src} name={lightbox.name} onClose={closeImage} />}
      {backstageLine(null)}
      {timeline.map((entry, i) => {
        if (entry.kind === 'menu-routine') {
          return (
            <div key={`routine-menu:${entry.routine.id}`} className="min-w-0 max-w-full">
              <LiveRoutineCreatedNotice routine={entry.routine} />
            </div>
          )
        }
        const m = entry.message
        const slice = entry.kind === 'assistant-slice' ? entry : undefined
        const line = !slice || slice.isTail ? backstageLine(m.id) : null
        const isLiveMessage = m.id === liveMessageId
        const messageTurnChanges = turnChanges?.byMessage.get(m.id)
        if (slice?.isTail && !isLiveMessage && slice.parts.length === 0) {
          const wasCut = !m.error && m.finishReason != null && CUT_FINISH_REASONS.has(m.finishReason)
          const hasFooter = Boolean(
            textOnly(m).trim() ||
              visibleTurnChanges(m, messageTurnChanges) ||
              m.responseDurationMs != null ||
              m.responseStartedAt != null
          )
          const hasMemory = slice.isFirst && Boolean(m.memoryContext?.sources?.length)
          if (!m.error && !wasCut && !hasFooter && !hasMemory) return line && <div key={`${m.id}:backstage`}>{line}</div>
        }
        const entryKey = slice && !slice.isFirst ? `${m.id}:slice:${slice.sliceIndex}` : m.id
        const anchorMsgId = !slice || slice.isFirst ? m.id : undefined
        return (
          // Keep the scroll anchor stable while content visibility updates card height.

          <Fragment key={entryKey}>
          <div
            data-msg-id={anchorMsgId}
            className={cn(
              'min-w-0 max-w-full scroll-mt-16 rounded-xl transition-shadow',
              // A user message's hover actions fill the gap before the next message instead of adding a row. The
              // margin sits on this element: its content visibility clips whatever overflows it.
              m.role === 'user' &&
                m.source !== 'routine-run' &&
                m.source !== 'maestro-decision' &&
                !isBackstageMessage(m) &&
                editingId !== m.id &&
                '-mb-5',
              highlightMsgId === m.id && 'ring-2 ring-sky-400/60 ring-offset-2 ring-offset-[#0d0d10]'
            )}
            style={
              i < timeline.length - 1
                ? ({ contentVisibility: 'auto', containIntrinsicSize: 'auto 360px' } as CSSProperties)
                : ({ containIntrinsicSize: 'auto 360px' } as CSSProperties)
            }
          >
            <Bubble
              message={m}
              slice={slice}
              steeringPending={m.steering?.status === 'queued' ? streaming : undefined}
              isRoutineRun={isRoutineRun}
              onEditRoutineModel={onEditRoutineModel}
              onRunRoutineAgain={onRunRoutineAgain}
              canEdit={!readOnly && !streaming && !backstageLive && m.id === lastUserId}
              editLocked={editLocked}
              isEditing={editingId === m.id}
              // Each to-do update moves the latest list; rows without a to-do card do not render for it.
              latestTodoId={writesTodos(m) ? latestTodoId : null}
              compact={compact}
              live={isLiveMessage}
              // Only a user message's edit reads the catalog, which reloads (empty, then listed) whenever the
              // conversation is shown: answers do not render for it.
              agents={m.role === 'user' ? agents : undefined}
              onStartEdit={onStartEdit}
              onCancelEdit={onCancelEdit}
              onSubmitEdit={onSubmitEdit}
              onRetrySteering={onRetrySteering}
              // Only a review's receipt reads it; it changes whenever a turn starts or ends.
              reviewReceipt={m.review ? rowReviewReceipt : undefined}
              onOpenMention={onOpenMention}
              onOpenImage={openImage}
              onUiSend={readOnly ? undefined : onUiSend}
              searchQuery={searchHitIds?.has(m.id) ? searchQuery : undefined}
              currentSearchMatch={currentSearchHitId === m.id}
              turnChangesEntry={messageTurnChanges}
            />
          </div>
          {line && <div className={cn(m.role === 'user' && 'mt-2')}>{line}</div>}
          </Fragment>
        )
      })}
      {isRoutineRun && routineRun?.status === 'failed' && !visibleMessages.some((m) => Boolean(m.error)) && (
        <div className="min-w-0 max-w-full">
          <RoutineRunFailureCard
            error={routineRun.error ?? t('inbox.failedDesc', { ns: 'routines' })}
            onSwitchModel={onEditRoutineModel}
            onRunAgain={onRunRoutineAgain}
          />
        </div>
      )}
      {streaming && !liveLine && (
        <div className="flex items-center gap-1.5 text-[13px] text-muted-foreground">
          <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-muted-foreground" />
          {t('messages.generating')}
        </div>
      )}
    </div>
  )
})
