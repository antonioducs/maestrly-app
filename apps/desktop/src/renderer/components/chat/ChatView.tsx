/** Conversation host for provider streams, queued turns, draft attachments, and paginated history.
 * Bound hidden rendering work while preserving session state and reconciling on visibility changes. */
import {
  labelForSubscriptionProvider,
  subscriptionDefaultLabelKey,
  subscriptionExhaustionMessageKey,
} from './subscription-failover-route'
import { chatProviderChoices } from './account-pool'
import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from 'react'
import { useTranslation } from 'react-i18next'
import { X, Pencil, ArrowDown, ArrowUp, Lock } from 'lucide-react'
import {
  COMPOSER_DRAFT_EVENT,
  clearComposerPrefill,
  joinDraft,
  peekComposerPrefill,
  withStarterPrompt,
} from '@/lib/composer-prefill'
import { scrollChatSearchResult } from '@/lib/chat-search-scroll'
import { subscribeSubagentProfilesChanged } from '@/lib/subagent-catalog-events'
import { useHostApi, useHostId } from '@/lib/hosts/host-context'
import { useTurnChangesState } from './TurnChanges'
import { hostRef } from '../../../shared/assistant-overview'
import { hostKey, isRemoteHostId } from '../../../shared/host-key'
import {
  composeReviewHandoff,
  lastAgentText,
  REVIEW_CODE_EVENT,
  reviewErrorText,
  roomReview,
  useConversationReview,
  type ReviewCodeEventDetail,
} from '@/lib/review'
import { reviewLocksConversation, type ChatReviewReport, type ReviewTarget } from '../../../shared/review'
import { useHostInfo } from '@/lib/hosts/use-hosts'
import { cn } from '@/lib/utils'
import {
  applyChatEvent,
  CHAT_SUBSCRIPTION_PROVIDER_KINDS,
  DEFAULT_REASONING_EFFORTS,
  findPendingChatQuestion,
  isMaestrlyUltraEffort,
  isChatProviderConnected,
  MAESTRLY_ULTRA_EFFORT,
  mergePendingChatQuestions,
  nextQuickReasoningEffort,
  parseSlashInvocation,
} from '../../../shared/chat'
import type {
  ChatAttachmentInput,
  ChatHistoryPage,
  ChatHistoryStats,
  ChatMessage,
  ChatMode,
  ChatModelMeta,
  ChatModelRef,
  ChatPermissionEvent,
  ChatPermissionRequest,
  ChatQueuedMessage,
  PendingChatQuestion,
  ChatProjectCommand,
  ChatReasoningEffort,
  ChatSearchHit,
  ChatSkillCommand,
  ChatSlashCommand,
  ChatStreamEvent,
  ChatSubscriptionFailoverEvent,
  ChatConfig,
  ChatUserPrompt,
  MessagePart,
  SubagentSessionSummary,
} from '../../../shared/chat'
import type { SubagentAgentDto } from '../../../shared/subagent-profiles'
import type { BackgroundCompactionStatus as BackgroundCompactionState } from '../../../shared/background-compaction'
import type { Conversation } from '../../../shared/conversation'
import type { ConversationExperience } from '../../../shared/conversation-experience'
import { BotManualChatControl } from '../bot/BotManualChatControl'
import { cycleChatMode } from '../../../shared/chat-mode'
import {
  shouldReloadOnUserSaved,
  validateStructuredAgentMentions,
  type StructuredAgentMentionDraft,
} from '../../../shared/chat-agent-mentions'

import { ChatMessageList } from './ChatMessageList'
import {
  adoptSavedMessageId,
  boundChatHistoryWindow,
  mergeLiveChatHistory,
  reuseShownMessages,
  sameMessageList,
  seedLiveChatHistory,
  withConversationId,
  CHAT_HISTORY_PAGE_SIZE as HISTORY_PAGE_SIZE,
} from '@/lib/chat-history-window'
import { boundDraftAttachments } from '@/lib/draft-attachment-budget'
import { useChatOwnerWindow, useChatSourceConversation, useChatSourceFocus } from '@/lib/chat-window-context'
import { draftAttachmentKind, hasArtifactAttachment } from '@/lib/attachment-kind'
import {
  MAX_ATTACHMENT_AUDIO_BYTES,
  MAX_ATTACHMENT_AUDIO_PER_MESSAGE,
  MAX_ATTACHMENT_BINARY_BYTES_PER_MESSAGE,
  MAX_ATTACHMENT_IMAGE_BYTES,
  MAX_ATTACHMENT_IMAGES_PER_MESSAGE,
  MAX_ATTACHMENT_IMAGE_BYTES_PER_MESSAGE,
  MAX_ATTACHMENT_PDF_BYTES,
  MAX_ATTACHMENT_PDFS_PER_MESSAGE,
  MAX_ATTACHMENT_TEXT_BYTES,
  MAX_ATTACHMENT_VIDEO_BYTES,
  MAX_ATTACHMENT_VIDEO_PER_MESSAGE,
} from '../../../shared/memory-policy'
import { ChatSearchBar } from './ChatSearchBar'
import { ChatComposer, type ChatComposerHandle, type UIAttachment } from './ChatComposer'
import { QuestionComposer } from './QuestionComposer'
import { PermissionPrompt } from './PermissionPrompt'
import { ChatModelChip, type ChatModelChipHandle } from './ChatModelChip'
import { ChatPermModePicker } from './ChatPermModePicker'
import { ChatModePicker } from './ChatModePicker'
import { PoolRoutingChip } from './PoolRoutingChip'
import { ChatSkillsMenu } from './ChatSkillsMenu'
import { ChatReasoningPicker } from './ChatReasoningPicker'
import { ChatFastModeToggle } from './ChatFastModeToggle'
import { modelDisplayName } from './model-search'
import { ChatPlusMenu } from './ChatPlusMenu'
import { ChatContextMeter } from './ChatContextMeter'
import { ContextCompactionStatus } from './ContextCompactionStatus'
import { BackgroundCompactionStatus } from './BackgroundCompactionStatus'
import { contextMeterReading, sameContextModel, selectContextObservation } from './context-observation'
import { ChatMicButton } from './ChatMicButton'
import { appendDictation } from '@/lib/dictation'
import { addHookNotice, BLOCKED_BY_HOOK, HOOK_NOTICE_INFO_MS, type HookNoticeItem, HookNotices } from './HookNotices'
import { ConversationDispatchBanner } from './ConversationDispatchBanner'
import { ReviewRoom } from './review/ReviewRoom'
import type { ReviewReceiptActions } from './review/ReviewReceiptCard'
import { MaestroControl } from './MaestroControl'
import { MaestroActivityPill } from './MaestroActivityPill'
import { MaestroDecisionTray } from './MaestroDecisionTray'
import {
  type ChatBackstageRun,
  followBackstageTail,
  refreshBackstageRuns,
  withBackstageTail,
} from '../../../shared/maestro-backstage'
import { openOrchestraPanel } from '@/lib/orchestra-events'
import { SubagentSessionPanel } from './SubagentSessionPanel'
import { SubagentSessionContext, SubagentSessionsContext, type OpenSubagentSession } from './SubagentSessionContext'
import { CHAT_PILL_POSITION, SubagentActivityPill } from './SubagentActivityPill'
import {
  type HarnessSteerAnswer,
  routeHarnessComposerSubmit,
  routeHarnessReasoningChange,
  steerOutcome,
} from './harness-turn-controls'
import { type SteerReceipt, UnconfirmedSteers } from './UnconfirmedSteers'
import { ConversationCallButton, useConversationCall } from './ConversationCallButton'

interface Props {
  /** A bot holds this conversation: it created it and the person has not paused or revoked it. */
  botManaged?: boolean
  /** The person released this bot chat, so they write in it without taking it from the bot. */
  botConversation?: Conversation
  botName?: string
  workspaceId: string | null
  conversationId: string
  /** Shown while a review holds the conversation. */
  conversationName?: string
  isRoutineRun?: boolean
  routineRun?: import('../../../shared/routines').LocalRoutineRun | null
  onEditRoutineModel?: () => void
  onRunRoutineAgain?: () => void
  /** Opens this conversation's Plan tab. */
  onOpenPlan?: () => void
  cwd: string
  experience: ConversationExperience
  onExperienceChange?: (conversationId: string, experience: ConversationExperience) => void
  visible: boolean

  status?: string

  onEvictionSafetyChange?: (conversationId: string, safeToEvict: boolean) => void
  /**
   * Replaces the composer's microphone (the assistant window puts its voice there). `submitText` sends a message as
   * a dictation does, joined to the draft; it returns false when the message could not be sent.
   */
  micSlotOverride?: (api: { submitText(text: string): boolean }) => ReactNode
}

/**
 * Grace period between an authoritative turn ending and the local recovery check. The ordinary
 * terminal event arrives first in normal operation; this only covers an event that never arrives.
 */
const TURN_RELEASE_RECOVERY_MS = 2_000
/** Swarm changes come in bursts: one read of the totals serves each. */
const BACKSTAGE_REFRESH_MS = 300

/** The stored copy of a running answer lags its stream, so what was followed live wins over the same one read back. */
function newerTail(shown: ChatMessage | null, read: ChatMessage | undefined): ChatMessage | null {
  if (!read) return null
  if (!shown || shown.createdAt < read.createdAt) return read
  const sequence = (message: ChatMessage) => message.contextSnapshot?.sequence ?? -1
  return shown.id === read.id && sequence(read) >= sequence(shown) ? read : shown
}

function toChatAttachmentInputs(attachments: readonly UIAttachment[]): ChatAttachmentInput[] {
  return attachments.map((a) => ({
    name: a.name,
    mediaType: a.mediaType,
    kind: a.kind,
    data: a.data,
    bytes: a.bytes,
    artifactId: a.artifactId,
    byteSize: a.byteSize,
  }))
}

function fromChatAttachmentInputs(attachments: readonly ChatAttachmentInput[]): UIAttachment[] {
  return attachments.map((a) => {
    let previewUrl: string | undefined
    if (a.kind === 'image' || a.kind === 'video') {
      if (a.bytes && a.bytes.byteLength > 0) {
        previewUrl = URL.createObjectURL(new Blob([new Uint8Array(a.bytes)], { type: a.mediaType }))
      } else if (a.data && a.kind === 'image') {
        previewUrl = `data:${a.mediaType};base64,${a.data}`
      }
    }
    return {
      id: crypto.randomUUID(),
      name: a.name,
      mediaType: a.mediaType,
      kind: a.kind,
      data: a.data,
      bytes: a.bytes,
      artifactId: a.artifactId,
      byteSize: a.byteSize,
      ...(previewUrl ? { previewUrl } : {}),
    }
  })
}

function revokeAttachmentPreview(attachment: UIAttachment): void {
  if (attachment.previewUrl?.startsWith('blob:')) URL.revokeObjectURL(attachment.previewUrl)
}

function revokeAttachmentPreviews(attachments: readonly UIAttachment[]): void {
  for (const attachment of attachments) revokeAttachmentPreview(attachment)
}

/**
 * Memoized: the shell renders every mounted conversation, hidden ones included, whenever any status, list or panel of
 * the window changes. With stable props from the shell, a conversation renders only for its own changes.
 */
export const ChatView = memo(function ChatView({
  botManaged = false,
  botConversation,
  botName,
  workspaceId,
  conversationId,
  conversationName,
  isRoutineRun = false,
  routineRun = null,
  onEditRoutineModel,
  onRunRoutineAgain,
  onOpenPlan,
  cwd: _cwd,
  experience,
  onExperienceChange,
  visible,
  status,
  onEvictionSafetyChange,
  micSlotOverride,
}: Props) {
  const { t } = useTranslation('chat')
  const api = useHostApi()
  const ownerWindow = useChatOwnerWindow()
  const showSourceConversation = useChatSourceConversation()
  // A released chat still belongs to its bot; what changes is that the person may write in it too.
  const botBlocked = botManaged && !botConversation?.botManualChatEnabled
  const [currentExperience, setCurrentExperience] = useState(experience)
  useEffect(() => setCurrentExperience(experience), [conversationId, experience])
  const isMaestro = currentExperience === 'maestro'
  useEffect(() => {
    if (!visible || workspaceId !== null) return
    const frame = requestAnimationFrame(() => composerRef.current?.focus())
    return () => cancelAnimationFrame(frame)
  }, [conversationId, visible, workspaceId])
  const hostId = useHostId()
  const focusSource = useChatSourceFocus()
  // An agent on a workspaces host cannot show an artifact in its browser: this computer, which shows the conversation,
  // opens it through its own connection to the server.
  useEffect(() => {
    if (!visible || !isRemoteHostId(hostId)) return
    return api.onChatArtifactOpen((request) => {
      if (request.conversationId !== conversationId) return
      void window.api.artifacts.openExternal(request.artifactId, request.version).catch(() => undefined)
    })
  }, [api, conversationId, hostId, visible])
  const maestroPanelHostId = `chat-maestro-panel-${conversationId}`
  const [messages, setMessages] = useState<ChatMessage[]>([])
  const [subagentSessions, setSubagentSessions] = useState<SubagentSessionSummary[]>([])
  const [selectedSubagentSessionId, setSelectedSubagentSessionId] = useState<string | null>(null)
  const [subagentPaneWidth, setSubagentPaneWidth] = useState(42)
  const rootRef = useRef<HTMLDivElement>(null)

  const [hasMore, setHasMore] = useState(false)
  const [historyStatsState, setHistoryStats] = useState<{
    conversationId: string
    model: ChatModelRef | null
    stats: ChatHistoryStats
  } | null>(null)
  const earliestSeqRef = useRef<number | null>(null)
  const anchoredRef = useRef(false)
  const scrollRef = useRef<HTMLDivElement>(null)
  const composerRef = useRef<ChatComposerHandle>(null)
  const modelChipRef = useRef<ChatModelChipHandle>(null)
  const [atBottom, setAtBottom] = useState(true)
  // Chat search (Cmd/Ctrl+F).
  const [searchOpen, setSearchOpen] = useState(false)
  const [searchQuery, setSearchQuery] = useState('')
  const [searchHits, setSearchHits] = useState<ChatSearchHit[]>([])
  /** Matches in the backstage of a Maestro conversation, newest last, and the one the panel was last sent to. */
  const [backstageHits, setBackstageHits] = useState<ChatSearchHit[]>([])
  const backstageHitRef = useRef(0)
  const [searchResultQuery, setSearchResultQuery] = useState('')
  const [searchIndex, setSearchIndex] = useState(-1)
  const [searchLoading, setSearchLoading] = useState(false)
  const [highlightMsgId, setHighlightMsgId] = useState<string | null>(null)
  // Sidebar status only seeds initial state; the chat lifecycle owns it after mount.
  // A sidebar status effect can commit `working` after `done` and resurrect Stop.
  const [streaming, setStreaming] = useState(() => status === 'working' || status === 'asking' || status === 'waiting')
  const [stopPending, setStopPending] = useState(false)
  const [pending, setPending] = useState<ChatPermissionRequest[]>([])
  const [runtimeQuestions, setRuntimeQuestions] = useState<PendingChatQuestion[]>([])
  const [keyMissing, setKeyMissing] = useState(false)
  const [editingId, setEditingId] = useState<string | null>(null)

  const editingIdRef = useRef(editingId)
  editingIdRef.current = editingId
  const pendingRef = useRef(pending)
  pendingRef.current = pending
  const runtimeQuestionsRef = useRef(runtimeQuestions)
  runtimeQuestionsRef.current = runtimeQuestions

  const runtimeQuestionRevisionRef = useRef(0)
  const setRuntimeQuestionState = useCallback(
    (next: PendingChatQuestion[] | ((current: PendingChatQuestion[]) => PendingChatQuestion[])) => {
      const resolved = typeof next === 'function' ? next(runtimeQuestionsRef.current) : next
      runtimeQuestionsRef.current = resolved
      setRuntimeQuestions(resolved)
    },
    []
  )

  const keepIdsFor = useCallback((): Set<string> => {
    const ids = new Set<string>()
    if (editingIdRef.current) ids.add(editingIdRef.current)
    for (const request of pendingRef.current) if (request.toolCallId) ids.add(request.toolCallId)
    for (const question of runtimeQuestionsRef.current) ids.add(question.messageId)
    return ids
  }, [])
  const [queue, setQueue] = useState<ChatQueuedMessage[]>([])

  const [failoverNotice, setFailoverNotice] = useState<string | null>(null)
  const [hookNotices, setHookNotices] = useState<HookNoticeItem[]>([])
  const hookNoticeIdRef = useRef(0)
  const { review, apply: applyReview } = useConversationReview(api, conversationId)
  // The review room: opened at its first stage for a target, or showing the review that holds the conversation.
  const [reviewRoomTarget, setReviewRoomTarget] = useState<ReviewTarget | null>(null)
  const [dismissedReviewId, setDismissedReviewId] = useState<string | null>(null)
  const [reviewNotice, setReviewNotice] = useState<string | null>(null)
  const [chatProviders, setChatProviders] = useState<ChatConfig['providers']>([])
  const [chatAccountPools, setChatAccountPools] = useState<ChatConfig['subscriptionAccountPools']>([])
  // A conversation opened for a purpose (such as a suggested request) starts with that text in the composer.
  const [draft, setDraft] = useState(() => peekComposerPrefill(conversationId) ?? '')
  useEffect(() => clearComposerPrefill(conversationId), [conversationId])
  // Text offered while this conversation is already on screen joins what is being written; nothing is sent.
  useEffect(() => {
    const onDraft = (event: Event) => {
      if ((event as CustomEvent<{ conversationId?: string }>).detail?.conversationId !== conversationId) return
      const offered = peekComposerPrefill(conversationId)
      if (offered === undefined) return
      clearComposerPrefill(conversationId)
      setDraft((current) => joinDraft(current, offered))
    }
    window.addEventListener(COMPOSER_DRAFT_EVENT, onDraft)
    return () => window.removeEventListener(COMPOSER_DRAFT_EVENT, onDraft)
  }, [conversationId])
  // A starter prompt picked in a new chat's empty state goes into the composer, focused, for the person to finish.
  const applyStarterPrompt = useCallback((prompt: string, starters: string[]) => {
    setDraft((current) => withStarterPrompt(current, prompt, starters))
    requestAnimationFrame(() => composerRef.current?.focus())
  }, [])

  // Promoted attachments are handled by ChatComposer.
  const [draftMentions, setDraftMentions] = useState<StructuredAgentMentionDraft[]>([])
  const [attachments, setAttachments] = useState<UIAttachment[]>([])
  const attachmentsRef = useRef<UIAttachment[]>(attachments)
  attachmentsRef.current = attachments
  const [compacting, setCompacting] = useState(false)
  const [compactDismissed, setCompactDismissed] = useState(false)
  const [selModelId, setSelModelId] = useState<string | null>(null)
  const [selProviderId, setSelProviderId] = useState<string | null>(null)
  const [modelMetaState, setModelMeta] = useState<{ model: ChatModelRef; meta: ChatModelMeta | null } | null>(null)
  const selectedContextModel = useMemo(
    () => (selProviderId && selModelId ? { providerId: selProviderId, modelId: selModelId } : null),
    [selProviderId, selModelId]
  )
  const modelMeta = sameContextModel(modelMetaState?.model, selectedContextModel)
    ? (modelMetaState?.meta ?? null)
    : null
  const historyStats = useMemo(() => {
    if (historyStatsState?.conversationId !== conversationId) return null
    if (sameContextModel(historyStatsState.model, selectedContextModel)) return historyStatsState.stats
    // Keep accumulated billing while the next target's context estimate is loading.
    return { ...historyStatsState.stats, contextProjection: undefined, lastUsage: null, lastModel: null }
  }, [conversationId, historyStatsState, selectedContextModel])
  const contextTargetRef = useRef({ conversationId, model: selectedContextModel })
  contextTargetRef.current = { conversationId, model: selectedContextModel }
  const statsRequestRef = useRef(0)
  const [contextObservationBoundary, setContextObservationBoundary] = useState({ conversationId, after: 0 })
  const contextObservationAfter =
    contextObservationBoundary.conversationId === conversationId ? contextObservationBoundary.after : 0
  const [modelRefresh, setModelRefresh] = useState(0)
  const [mode, setMode] = useState<ChatMode>(workspaceId === null ? 'ask' : 'agent')
  const [modeChangeError, setModeChangeError] = useState<string | null>(null)
  const modeChangeRequestRef = useRef<{ id: number; conversationId: string } | null>(null)
  const modeChangeSeqRef = useRef(0)
  const [reasoning, setReasoning] = useState<ChatReasoningEffort>('off')
  const [midTurnSteering, setMidTurnSteering] = useState(false)
  const [steers, setSteers] = useState<SteerReceipt[]>([])
  const [callFailed, setCallFailed] = useState(false)
  const callDestination = isRemoteHostId(hostId) ? hostRef(hostId, conversationId) : conversationId
  const callable = useConversationCall(
    callDestination,
    visible && !micSlotOverride && !botBlocked && !isRoutineRun,
    workspaceId === null
  )
  // Instructions the turn is known to have taken, even when their receipt was lost on the way back.
  const steeredIdsRef = useRef(new Set<string>())
  const [liveReasoningUpdate, setLiveReasoningUpdate] = useState(false)
  const [liveReasoningEfforts, setLiveReasoningEfforts] = useState<readonly string[]>([])
  const [liveReasoningReset, setLiveReasoningReset] = useState(false)

  const [subagents, setSubagents] = useState<SubagentAgentDto[] | null>(null)
  const [fontScale, setFontScaleState] = useState<number>(() => {
    const v = Number(localStorage.getItem('chat.fontScale'))
    return v >= 0.8 && v <= 1.6 ? v : 1
  })
  const setFontScale = useCallback((n: number) => {
    setFontScaleState(n)
    localStorage.setItem('chat.fontScale', String(n))
  }, [])

  const streamingRef = useRef(false)
  streamingRef.current = streaming
  const liveHistoryRef = useRef<ChatMessage[]>([])
  const messagesRef = useRef(messages)
  messagesRef.current = messages
  useEffect(() => {
    liveHistoryRef.current = []
  }, [conversationId])
  const compactingRef = useRef(false)
  const localManualCompactionRef = useRef(false)
  const compactionRevisionRef = useRef(0)
  const queueRef = useRef<ChatQueuedMessage[]>(queue)
  const setQueueState = useCallback(
    (next: ChatQueuedMessage[] | ((current: ChatQueuedMessage[]) => ChatQueuedMessage[])) => {
      const resolved = typeof next === 'function' ? next(queueRef.current) : next
      queueRef.current = resolved
      setQueue(resolved)
    },
    []
  )
  useEffect(
    () => () => {
      revokeAttachmentPreviews(attachmentsRef.current)
    },
    []
  )
  const stoppedRef = useRef(false)
  const convIdRef = useRef(conversationId)
  convIdRef.current = conversationId
  const visibleRef = useRef(visible)
  visibleRef.current = visible

  const backgroundCompactionRevisionRef = useRef({ conversationId, revision: -1 })
  const [backgroundCompactionState, setBackgroundCompactionState] = useState<{
    conversationId: string
    state: BackgroundCompactionState
  } | null>(null)
  const applyBackgroundCompactionState = useCallback(
    (targetConversationId: string, next: BackgroundCompactionState) => {
      if (convIdRef.current !== targetConversationId) return
      const current = backgroundCompactionRevisionRef.current
      if (current.conversationId !== targetConversationId) {
        backgroundCompactionRevisionRef.current = { conversationId: targetConversationId, revision: -1 }
      }
      if (next.revision <= backgroundCompactionRevisionRef.current.revision) return
      backgroundCompactionRevisionRef.current = { conversationId: targetConversationId, revision: next.revision }
      setBackgroundCompactionState({ conversationId: targetConversationId, state: next })
    },
    []
  )
  useEffect(() => {
    backgroundCompactionRevisionRef.current = { conversationId, revision: -1 }
    setBackgroundCompactionState((current) => (current?.conversationId === conversationId ? current : null))
  }, [conversationId])
  const backgroundCompaction =
    backgroundCompactionState?.conversationId === conversationId ? backgroundCompactionState.state : undefined

  const historyReloadRevisionRef = useRef(0)
  // Identifies the turn a delayed recovery was scheduled for, so a newer send is never released by it.
  const turnRevisionRef = useRef(0)

  const messagePendingQuestion = useMemo(() => findPendingChatQuestion(messages), [messages])
  // Maestro may refuse a question that would hold the swarm. Waiting for the host to list it keeps the composer, and
  // what is being typed in it, from giving way to a question nobody was asked.
  const pendingQuestion =
    (isMaestro
      ? runtimeQuestions.find((question) => question.toolCallId === messagePendingQuestion?.toolCallId)
      : messagePendingQuestion) ??
    runtimeQuestions.at(-1) ??
    null

  const safeToEvict =
    draft.length === 0 &&
    draftMentions.length === 0 &&
    attachments.length === 0 &&
    queue.length === 0 &&
    steers.length === 0 &&
    pending.length === 0 &&
    editingId === null &&
    !compacting &&
    pendingQuestion === null &&
    status !== 'asking'
  useEffect(() => {
    onEvictionSafetyChange?.(conversationId, safeToEvict)
  }, [conversationId, onEvictionSafetyChange, safeToEvict])

  const refreshStats = useCallback(() => {
    const target = contextTargetRef.current
    const request = ++statsRequestRef.current
    void api.chatHistoryStats(conversationId).then((s) => {
      if (
        request === statsRequestRef.current &&
        convIdRef.current === conversationId &&
        sameContextModel(target.model, contextTargetRef.current.model)
      )
        setHistoryStats({ ...target, stats: s })
    })
  }, [api, conversationId])
  useEffect(() => {
    if (selectedContextModel) refreshStats()
  }, [selectedContextModel, refreshStats])

  const normalizeHistoryWindow = useCallback(
    (
      prev: readonly ChatMessage[],
      incoming: readonly ChatMessage[],
      side: 'prepend' | 'replace',
      anchorId?: string
    ): ChatMessage[] => {
      const keepIds = keepIdsFor()
      if (anchorId) keepIds.add(anchorId)
      // A response that starts before any history arrived has no conversation id of its own.
      return withConversationId(
        boundChatHistoryWindow({ messages: prev, incoming, side, keepIds }).messages,
        convIdRef.current
      )
    },
    []
  )

  const [backstageRuns, setBackstageRuns] = useState<readonly ChatBackstageRun[]>([])
  const [backstageLive, setBackstageLive] = useState(false)
  /** The newest backstage answer, without its content: it fills the same context this conversation's meter shows. */
  const [backstageTail, setBackstageTail] = useState<ChatMessage | null>(null)
  const showBackstage = useCallback((page: Pick<ChatHistoryPage, 'backstageRuns' | 'backstageTail' | 'hasMoreAfter'>) => {
    const runs = page.backstageRuns ?? []
    setBackstageRuns((shown) => (JSON.stringify(shown) === JSON.stringify(runs) ? shown : runs))
    // A window around an old message says nothing of the newest one.
    if (!page.hasMoreAfter) setBackstageTail((shown) => newerTail(shown, page.backstageTail))
  }, [])
  const openBackstage = useCallback(
    (focus?: { messageId: string; seq: number; query?: string }) => {
      openOrchestraPanel(hostId, conversationId, { view: 'backstage', ...(focus ? { focus } : {}) })
      // A detached chat has no side panel of its own: the main window shows it.
      focusSource()
    },
    [conversationId, focusSource, hostId]
  )
  const backstage = useMemo(
    () => ({
      runs: backstageRuns,
      live: backstageLive,
      onOpen: (run: ChatBackstageRun | null) =>
        openBackstage(run ? { messageId: run.firstMessageId, seq: run.firstSeq } : undefined),
    }),
    [backstageLive, backstageRuns, openBackstage]
  )

  const reloadLatestPage = useCallback(async () => {
    const revision = ++historyReloadRevisionRef.current
    const preserveLive = workspaceId === null && streamingRef.current
    const page = await api.chatHistoryPage(conversationId, { limit: HISTORY_PAGE_SIZE, space: 'conversation' })
    if (convIdRef.current !== conversationId || revision !== historyReloadRevisionRef.current) return
    showBackstage(page)

    const hydrated = mergePendingChatQuestions(page.messages, conversationId, runtimeQuestionsRef.current)
    // Snapshot the live buffer outside the updater: React may replay updaters, and reading the mutable
    // ref there would mix a newer response with a delta still queued, duplicating that delta.
    const live = liveHistoryRef.current
    setMessages((prev) => {
      const read =
        preserveLive || (workspaceId === null && streamingRef.current) ? mergeLiveChatHistory(hydrated, live) : hydrated
      // Messages that did not change keep their identity, so their rows skip rendering when the view is shown again.
      const next = normalizeHistoryWindow(prev, reuseShownMessages(prev, read), 'replace', hydrated.at(-1)?.id)
      return sameMessageList(prev, next) ? prev : next
    })
    setHasMore(page.hasMore)
    earliestSeqRef.current = page.earliestSeq
    anchoredRef.current = false
    refreshStats()
  }, [api, conversationId, normalizeHistoryWindow, refreshStats, showBackstage, workspaceId])

  /** Reads only the totals: the messages on screen, and where the person is in them, stay as they are. */
  const refreshRuns = useCallback(async () => {
    // A window around an old message keeps the totals it was read with.
    if (anchoredRef.current) return
    const page = await api
      .chatHistoryPage(conversationId, { limit: HISTORY_PAGE_SIZE, space: 'conversation' })
      .catch(() => null)
    if (!page || convIdRef.current !== conversationId || anchoredRef.current) return
    setBackstageRuns((shown) => {
      const next = refreshBackstageRuns(shown, page)
      return JSON.stringify(shown) === JSON.stringify(next) ? shown : next
    })
    setBackstageTail((shown) => newerTail(shown, page.backstageTail))
  }, [api, conversationId])

  // What a backstage turn merged is known only after it ended, and no message of the conversation tells it.
  useEffect(() => {
    if (!isMaestro || !visible) return
    let timer: ReturnType<typeof setTimeout> | undefined
    const off = api.onMaestroSwarmChanged((payload) => {
      if (payload.conversationId !== conversationId || timer !== undefined) return
      timer = setTimeout(() => {
        timer = undefined
        void refreshRuns()
      }, BACKSTAGE_REFRESH_MS)
    })
    return () => {
      clearTimeout(timer)
      off()
    }
  }, [api, conversationId, isMaestro, refreshRuns, visible])

  // Load older messages on demand and return the number prepended.

  const loadOlder = useCallback(async (): Promise<number> => {
    const cursor = earliestSeqRef.current
    if (cursor == null) return 0
    const page = await api.chatHistoryPage(conversationId, {
      beforeSeq: cursor,
      limit: HISTORY_PAGE_SIZE,
      space: 'conversation',
    })
    if (convIdRef.current !== conversationId || page.messages.length === 0) {
      if (convIdRef.current === conversationId) setHasMore(false)
      return 0
    }
    earliestSeqRef.current = page.earliestSeq ?? cursor
    setHasMore(page.hasMore)
    setBackstageRuns((shown) => (page.backstageRuns?.length ? [...page.backstageRuns, ...shown] : shown))
    setMessages((prev) => {
      const next = boundChatHistoryWindow({
        messages: prev,
        incoming: page.messages,
        side: 'prepend',
        keepIds: keepIdsFor(),
      })
      if (next.trimmedBack) anchoredRef.current = true
      return next.messages
    })
    return page.messages.length
  }, [api, conversationId, keepIdsFor])

  useEffect(() => {
    void reloadLatestPage()
  }, [reloadLatestPage])

  useEffect(() => {
    const el = scrollRef.current
    if (!el) return
    const onScroll = () => setAtBottom(el.scrollHeight - el.scrollTop - el.clientHeight < 80)
    onScroll()
    el.addEventListener('scroll', onScroll, { passive: true })
    return () => el.removeEventListener('scroll', onScroll)
  }, [conversationId])

  useEffect(() => {
    const el = scrollRef.current
    if (el) setAtBottom(el.scrollHeight - el.scrollTop - el.clientHeight < 80)
  }, [messages.length])

  const scrollToBottom = useCallback(async () => {
    if (anchoredRef.current) {
      anchoredRef.current = false
      await reloadLatestPage()
    }
    requestAnimationFrame(() => {
      const el = scrollRef.current
      if (el) el.scrollTo({ top: el.scrollHeight, behavior: anchoredRef.current ? 'auto' : 'smooth' })
    })
  }, [reloadLatestPage])

  // --- Chat search (Cmd/Ctrl+F). -----------------------------------------------------------

  const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const searchRequestRef = useRef(0)
  const searchNavigationRef = useRef(0)
  const searchScrollRafRef = useRef<number | null>(null)
  const cancelSearchNavigation = useCallback(() => {
    searchNavigationRef.current++
    if (searchScrollRafRef.current !== null) cancelAnimationFrame(searchScrollRafRef.current)
    searchScrollRafRef.current = null
  }, [])
  const flashHighlight = useCallback((id: string) => {
    if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current)
    setHighlightMsgId(id)
    highlightTimerRef.current = setTimeout(() => setHighlightMsgId(null), 2500)
  }, [])

  const goToHit = useCallback(
    async (hit: ChatSearchHit) => {
      cancelSearchNavigation()
      const navigation = searchNavigationRef.current
      const reqConv = conversationId
      const isCurrent = () => convIdRef.current === reqConv && searchNavigationRef.current === navigation
      const present = !!scrollRef.current?.querySelector(`[data-msg-id="${CSS.escape(hit.messageId)}"]`)
      if (!present) {
        const page = await api.chatHistoryPage(conversationId, {
          aroundSeq: hit.seq,
          limit: HISTORY_PAGE_SIZE,
          space: 'conversation',
        })
        if (!isCurrent()) return
        showBackstage(page)
        earliestSeqRef.current = page.earliestSeq
        setHasMore(page.hasMore)
        anchoredRef.current = !!page.hasMoreAfter

        setMessages((prev) => normalizeHistoryWindow(prev, page.messages, 'replace', hit.messageId))
      }
      if (!isCurrent()) return

      searchScrollRafRef.current = requestAnimationFrame(() => {
        searchScrollRafRef.current = null
        if (!isCurrent()) return
        const message = scrollRef.current?.querySelector<HTMLElement>(`[data-msg-id="${CSS.escape(hit.messageId)}"]`)
        if (!message) return
        const isRevealed = (match: HTMLElement) => {
          let details = match.closest('details')
          while (details) {
            if (!details.open) return false
            details = details.parentElement?.closest('details') ?? null
          }
          return true
        }
        scrollChatSearchResult(
          message.querySelectorAll<HTMLElement>('.chat-search-match--current'),
          message.querySelectorAll<HTMLElement>('.chat-search-match'),
          message,
          isRevealed
        )
        flashHighlight(hit.messageId)
      })
    },
    [api, cancelSearchNavigation, conversationId, flashHighlight, normalizeHistoryWindow, showBackstage]
  )

  useEffect(() => {
    if (!searchOpen) return
    const q = searchQuery.trim()
    if (!q) {
      searchRequestRef.current++
      cancelSearchNavigation()
      setSearchHits([])
      setBackstageHits([])
      setSearchResultQuery('')
      setSearchIndex(-1)
      setSearchLoading(false)
      return
    }
    setSearchLoading(true)
    const reqConv = conversationId
    const request = ++searchRequestRef.current
    const handle = setTimeout(async () => {
      const found = await api.chatSearchMessages(conversationId, q)
      if (convIdRef.current !== reqConv || searchRequestRef.current !== request) return
      // Backstage hits are in another panel: they are counted apart, and stepping stays in this conversation.
      const hits = found.filter((hit) => hit.space !== 'backstage')
      setBackstageHits(found.filter((hit) => hit.space === 'backstage'))
      backstageHitRef.current = 0
      setSearchHits(hits)
      setSearchResultQuery(q)
      setSearchLoading(false)
      if (hits.length > 0) {
        const idx = hits.length - 1 // Most recent.
        setSearchIndex(idx)
        void goToHit(hits[idx])
      } else {
        setSearchIndex(-1)
      }
    }, 180)
    return () => {
      clearTimeout(handle)
      if (searchRequestRef.current === request) searchRequestRef.current++
    }
  }, [api, searchQuery, searchOpen, conversationId, goToHit, cancelSearchNavigation])

  const searchHitIds = useMemo(() => new Set(searchHits.map((hit) => hit.messageId)), [searchHits])
  const currentSearchHitId = searchIndex >= 0 ? (searchHits[searchIndex]?.messageId ?? null) : null

  const searchIndexRef = useRef(-1)
  searchIndexRef.current = searchIndex
  const stepSearch = useCallback(
    (dir: 1 | -1) => {
      if (searchHits.length === 0) return
      const next = (searchIndexRef.current + dir + searchHits.length) % searchHits.length
      setSearchIndex(next)
      void goToHit(searchHits[next])
    },
    [searchHits, goToHit]
  )

  const changeSearchQuery = useCallback(
    (query: string) => {
      searchRequestRef.current++
      cancelSearchNavigation()
      setSearchQuery(query)
    },
    [cancelSearchNavigation]
  )

  const closeSearch = useCallback(() => {
    searchRequestRef.current++
    cancelSearchNavigation()
    setSearchOpen(false)
    setSearchQuery('')
    setSearchHits([])
    setSearchResultQuery('')
    setSearchIndex(-1)
    setHighlightMsgId(null)
  }, [cancelSearchNavigation])

  useEffect(() => {
    if (!visible) return
    const onKey = (e: KeyboardEvent) => {
      const isMac = window.api.platformInfo.os === 'mac'
      const modelShortcut =
        !e.repeat &&
        (e.key === 'm' || e.key === 'M') &&
        (isMac
          ? e.metaKey && e.shiftKey && !e.ctrlKey && !e.altKey
          : e.ctrlKey && e.shiftKey && !e.metaKey && !e.altKey)
      if (modelShortcut && modelChipRef.current) {
        e.preventDefault()
        modelChipRef.current.open()
        return
      }
      if ((e.metaKey || e.ctrlKey) && (e.key === 'f' || e.key === 'F')) {
        e.preventDefault()
        setSearchOpen(true)
      } else if (e.key === 'Escape' && searchOpen) {
        closeSearch()
      }
    }
    ownerWindow.addEventListener('keydown', onKey)
    return () => ownerWindow.removeEventListener('keydown', onKey)
  }, [visible, searchOpen, closeSearch, ownerWindow])

  useEffect(
    () => () => {
      searchRequestRef.current++
      if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current)
      cancelSearchNavigation()
    },
    [cancelSearchNavigation]
  )

  const errorMsgFor = (error?: string) =>
    error === 'busy'
      ? t('view.errBusy')
      : error === 'no-model'
        ? t('view.errNoModel')
        : error === 'no-provider'
          ? t('view.errNoProvider')
          : error === 'account-pending-deletion'
            ? t('view.errAccountDeleting')
            : subscriptionExhaustionMessageKey(error)
              ? t(subscriptionExhaustionMessageKey(error)!)
              : error === 'context-overflow'
                ? t('view.errContextOverflow')
                : error === 'context-compaction-failed'
                  ? t('view.errContextCompactionFailed')
                  : error === 'invalid-attachment'
                    ? t('view.errInvalidAttachment')
                    : error === 'pdf-unreadable'
                      ? t('view.errPdfUnreadable')
                      : error?.startsWith(BLOCKED_BY_HOOK)
                        ? t('view.errBlockedByHook', { reason: error.slice(BLOCKED_BY_HOOK.length) })
                        : error === 'message-not-found'
                          ? t('view.errMessageNotFound')
                          : error === 'backstage-after'
                            ? t('messages.editResendBackstage')
                            : t('view.errSendFailed')

  const pushAssistantError = useCallback(
    (text: string) => {
      if (!visibleRef.current) return
      const errorId = crypto.randomUUID()
      setMessages((prev) =>
        normalizeHistoryWindow(
          prev,
          [...prev, { id: errorId, conversationId, role: 'assistant', parts: [], createdAt: Date.now(), error: text }],
          'replace',
          errorId
        )
      )
    },
    [conversationId, normalizeHistoryWindow]
  )

  const remoteCmdsRef = useRef<{ skills: ChatSkillCommand[] }>({ skills: [] })

  const slashSentRef = useRef(false)

  const agentMentionsSentRef = useRef(false)

  // Covers every artifact-backed attachment (images and PDFs), not only images: see hasArtifactAttachment.
  const imagesSentRef = useRef(false)

  // The id under which this composer showed the user message it sent. Any other turn (a bot, another window, a queued
  // handoff) reaches this view only as stream events, so its user message must be read back once it is saved.
  const optimisticSentRef = useRef<string | null>(null)

  useEffect(() => {
    slashSentRef.current = false
    agentMentionsSentRef.current = false
    imagesSentRef.current = false
    optimisticSentRef.current = null
  }, [conversationId])

  const doSend = useCallback(
    async (
      text: string,
      atts: UIAttachment[],
      agentMentions: StructuredAgentMentionDraft[] = [],
      updateVisual = visibleRef.current
    ) => {
      if (anchoredRef.current) {
        if (updateVisual) await reloadLatestPage()
        else {
          anchoredRef.current = false
        }
      }
      const parts: MessagePart[] = []

      const invocation = parseSlashInvocation(text)
      slashSentRef.current = invocation != null

      agentMentionsSentRef.current = agentMentions.length > 0

      imagesSentRef.current = hasArtifactAttachment(atts)
      const invokedSkill = invocation
        ? remoteCmdsRef.current.skills.find((skill) => skill.name === invocation.name)
        : undefined
      if (invocation && invokedSkill) {
        parts.push({
          type: 'skill-invocation',
          id: crypto.randomUUID(),
          name: invokedSkill.name,
          ...(invocation.args ? { args: invocation.args } : {}),
          body: '',
        })
      } else if (text) parts.push({ type: 'text', id: crypto.randomUUID(), text })
      for (const a of atts)
        parts.push({
          type: 'file',
          id: a.id,
          name: a.name,
          mediaType: a.mediaType,
          kind: a.kind,
          ...(a.artifactId ? { artifactId: a.artifactId, byteSize: a.byteSize } : {}),
          ...(!a.artifactId && a.byteSize != null ? { byteSize: a.byteSize } : {}),
          ...(a.data ? { data: a.data } : {}),

          ...(a.previewUrl ? { previewUrl: a.previewUrl } : {}),
        })

      const mentionText = invocation && invokedSkill ? '' : text

      const catalogNames = (subagents ?? []).map((a) => a.name)
      for (const m of validateStructuredAgentMentions(agentMentions, mentionText, catalogNames)) {
        parts.push({ type: 'agent-mention', id: m.id, name: m.name, start: m.start, end: m.end })
      }
      const optimisticId = updateVisual ? crypto.randomUUID() : null
      if (optimisticId) {
        setMessages((prev) =>
          normalizeHistoryWindow(
            prev,
            [...prev, { id: optimisticId, conversationId, role: 'user', parts, createdAt: Date.now() }],
            'replace',
            optimisticId
          )
        )
      }
      optimisticSentRef.current = optimisticId
      streamingRef.current = true
      turnRevisionRef.current++
      if (updateVisual) setStreaming(true)
      const res = await api
        .chatSend(
          conversationId,
          text,
          atts.map((a) => ({
            name: a.name,
            mediaType: a.mediaType,
            kind: a.kind,
            data: a.data,
            bytes: a.bytes,
            artifactId: a.artifactId,
            byteSize: a.byteSize,
          })),
          agentMentions
        )

        .finally(() => {
          if (!updateVisual) revokeAttachmentPreviews(atts)
        })
      if (!res.ok) {
        slashSentRef.current = false
        agentMentionsSentRef.current = false
        imagesSentRef.current = false
        optimisticSentRef.current = null
        streamingRef.current = false
        if (visibleRef.current) setStreaming(false)
        if (res.error !== 'empty') pushAssistantError(errorMsgFor(res.error))
      }
      return res
    },
    [api, conversationId, pushAssistantError, reloadLatestPage, subagents]
  )

  const enqueueMessage = useCallback(
    (
      text: string,
      atts: UIAttachment[] = [],
      agentMentions: StructuredAgentMentionDraft[] = [],
      options?: { id?: string; sendIfIdle?: boolean }
    ) => {
      const payload = toChatAttachmentInputs(atts)
      revokeAttachmentPreviews(atts)
      void api
        .chatQueueEnqueue({
          conversationId,
          text,
          attachments: payload,
          agentMentions,
          ...(options?.id ? { id: options.id } : {}),
          ...(options?.sendIfIdle ? { sendIfIdle: true } : {}),
        })
        .then((res) => {
          if (!res.ok) {
            if (res.error !== 'empty') pushAssistantError(errorMsgFor(res.error))
            return
          }
          if (res.status === 'queued' && res.entry) {
            const entry = res.entry
            setQueueState((current) => (current.some((item) => item.id === entry.id) ? current : [...current, entry]))
          }
        })
    },
    [api, conversationId, pushAssistantError, setQueueState]
  )
  // A message row skips a render only while every callback it receives keeps its identity: an inline function here
  // rendered every row of the conversation again on each streamed token.
  const retrySteering = useCallback(
    (text: string) => enqueueMessage(text, [], [], { sendIfIdle: true }),
    [enqueueMessage]
  )
  const moveQueuedMessage = useCallback(
    (id: string, offset: -1 | 1) => {
      setQueueState((current) => {
        const index = current.findIndex((item) => item.id === id)
        const target = index + offset
        if (index < 0 || target < 0 || target >= current.length) return current
        const next = [...current]
        ;[next[index], next[target]] = [next[target], next[index]]
        return next
      })
      void api.chatQueueMove(conversationId, id, offset === -1 ? 'up' : 'down')
    },
    [api, conversationId, setQueueState]
  )

  // Reviews: a review takes over the conversation in the review room and continues here as a receipt.
  const reviewRef = useRef(review)
  useEffect(() => {
    reviewRef.current = review
  }, [review])
  const openReviewRoom = useCallback((target: ReviewTarget) => {
    setReviewNotice(null)
    // A review that already holds the conversation is what the room shows; it is not replaced.
    if (!reviewLocksConversation(reviewRef.current)) setReviewRoomTarget(target)
  }, [])
  useEffect(() => {
    setReviewRoomTarget(null)
    setReviewNotice(null)
  }, [conversationId])
  useEffect(() => {
    const onReview = (event: Event) => {
      const detail = (event as CustomEvent<ReviewCodeEventDetail>).detail
      if (detail?.conversationId === conversationId && detail.hostId === hostId) openReviewRoom('code')
    }
    window.addEventListener(REVIEW_CODE_EVENT, onReview)
    const off = api.onChatReviewOpen((request) => {
      if (request.conversationId === conversationId) openReviewRoom(request.target)
    })
    return () => {
      window.removeEventListener(REVIEW_CODE_EVENT, onReview)
      off()
    }
  }, [api, conversationId, hostId, openReviewRoom])
  // Once a review starts, the room follows it; when it ends, the room closes and the receipt (if any) loads.
  const reviewEnded =
    review && (review.status === 'completed' || review.status === 'discarded' || review.status === 'cancelled')
      ? `${review.kind}:${review.reviewId}:${review.status}`
      : null
  useEffect(() => {
    if (reviewLocksConversation(review)) setReviewRoomTarget(null)
  }, [review])
  useEffect(() => {
    if (!reviewEnded) return
    setReviewRoomTarget(null)
    void reloadLatestPage()
  }, [reviewEnded, reloadLatestPage])
  const activeRoomReview = roomReview(review, dismissedReviewId)
  const reviewRoomOpen = !!activeRoomReview || reviewRoomTarget !== null
  const checkRunning = review?.kind === 'check' && review.status === 'running'
  const reviewLastAgentText = useMemo(() => lastAgentText(messages), [messages])
  const sendReviewMessage = useCallback(
    (text: string) => {
      if (streamingRef.current || compactingRef.current || queueRef.current.length > 0) {
        enqueueMessage(text, [], [], { sendIfIdle: true })
        return
      }
      void doSend(text, [])
    },
    [doSend, enqueueMessage]
  )
  const reviewReceiptActions = useMemo<ReviewReceiptActions>(
    () => ({
      send: (messageId: string, report: ChatReviewReport) => {
        const message = composeReviewHandoff(t, report.findings, {
          decisions: report.decisions ?? {},
          notes: report.notes ?? {},
        })
        void api
          .chatReviewSendReport(conversationId, messageId, message || t('review.receipt.defaultMessage'))
          .then((result) => {
            if (!result.ok) {
              setReviewNotice(reviewErrorText(t, result.error))
              return
            }
            sendReviewMessage(result.message)
            void reloadLatestPage()
          })
          .catch((error: unknown) => setReviewNotice(error instanceof Error ? error.message : String(error)))
      },
      check: async (messageId: string) => {
        try {
          const result = await api.chatReviewCheck(conversationId, messageId)
          if (!result.ok) return result.error
          applyReview(result.review)
          return null
        } catch (error) {
          return error instanceof Error ? error.message : String(error)
        }
      },
      sendBack: (text: string) => {
        setDraft(text)
        requestAnimationFrame(() => composerRef.current?.focus())
      },
      errorText: (error: string) => reviewErrorText(t, error),
    }),
    [api, applyReview, conversationId, reloadLatestPage, sendReviewMessage, t]
  )
  const checkJob = review?.kind === 'check' ? review : null
  const turnChanges = useTurnChangesState(conversationId, streaming)
  const reviewReceipt = useMemo(
    () => ({ check: checkJob, busy: streaming, actions: reviewReceiptActions }),
    [checkJob, streaming, reviewReceiptActions]
  )

  const finishTurn = useCallback(
    (hidden = false) => {
      if (localManualCompactionRef.current) return
      compactingRef.current = false
      compactionRevisionRef.current++
      setCompacting(false)
      streamingRef.current = false
      if (!hidden) setStreaming(false)
      if (stoppedRef.current) {
        stoppedRef.current = false
        setStopPending(false)
        setQueueState([])
      }
    },
    [setQueueState]
  )
  const finishTurnRef = useRef(finishTurn)
  finishTurnRef.current = finishTurn

  /**
   * The terminal event is the only signal that releases the composer, and it reaches this renderer
   * only while the main process has it subscribed: an event lost to a subscription gap, a crashed
   * listener, or a hidden view would otherwise keep the conversation reporting an active response
   * forever, with its queue frozen behind it. When the local stream outlives a non-running status,
   * confirm with the main process shortly after and complete the turn locally if nothing is running.
   * Also watch streaming: a fast turn can start and finish between sidebar refreshes, so its
   * intermediate working status may never reach this renderer.
   */
  useEffect(() => {
    if (!streaming) return
    if (status === 'working' || status === 'asking' || status === 'waiting') return

    const revision = turnRevisionRef.current
    let alive = true
    const timer = window.setTimeout(() => {
      // The ordinary terminal event usually lands first; only an unreleased turn reaches the runtime.
      if (!streamingRef.current || compactingRef.current || localManualCompactionRef.current) return
      if (revision !== turnRevisionRef.current) return
      void api.chatRuntime(conversationId).then((runtime) => {
        if (!alive || convIdRef.current !== conversationId) return
        if (runtime.streaming || runtime.compacting) return
        if (revision !== turnRevisionRef.current || !streamingRef.current) return
        finishTurnRef.current(false)
      })
    }, TURN_RELEASE_RECOVERY_MS)
    return () => {
      alive = false
      window.clearTimeout(timer)
    }
  }, [api, conversationId, status, streaming])

  const pendingQuestionToolCallId = pendingQuestion?.toolCallId
  const needsLiveSubscription =
    visible ||
    queue.length > 0 ||
    pending.length > 0 ||
    stopPending ||
    pendingQuestion !== null ||
    status === 'asking' ||
    status === 'waiting' ||
    // A hidden standalone turn keeps its own live buffer; dropping the subscription would lose the
    // tokens emitted while hidden and later overwrite the history with that stale buffer.
    (workspaceId === null && status === 'working')

  // The main process delivers conversation events only to subscribed renderers, so this
  // subscription must survive callback identity changes: recreating it mid-turn leaves a window
  // in which a terminal event is dropped, and the composer then reports a live response forever.
  // Keep the handlers in refs and bind the subscription to the conversation and live need alone.
  const streamEventRef = useRef<(ev: ChatStreamEvent | { kind: string }) => void>(() => undefined)
  streamEventRef.current = (ev) => {
    const kind = (ev as { kind: string }).kind
    const hidden = !visibleRef.current
    const event = ev as ChatStreamEvent

    if (event.kind === 'background-compaction') {
      applyBackgroundCompactionState(conversationId, event.state)
      return
    }
    if (event.kind === 'hook-notice') {
      const notice = { id: ++hookNoticeIdRef.current, ...event }
      setHookNotices((current) => addHookNotice(current, notice))
      return
    }

    // Hidden standalone views do not render tokens, but must retain the active response before
    // its throttled SQLite checkpoint. Use the same event reducer, with only one assistant cached.
    if (workspaceId === null && kind !== 'done' && kind !== 'user-saved') {
      // Compaction rewrites history, so the buffered response must not be replayed over it.
      if (event.kind === 'message-start' || event.kind === 'compaction-finished') liveHistoryRef.current = []
      if (event.kind !== 'compaction-finished') {
        // A view mounted mid-turn (first open, or remounted after eviction) holds the response only as read
        // from history; without it here, a finished ask_question would stay open on screen until a reload.
        const live =
          'messageId' in event && event.kind !== 'message-start'
            ? seedLiveChatHistory(liveHistoryRef.current, messagesRef.current, event.messageId)
            : liveHistoryRef.current
        liveHistoryRef.current = applyChatEvent(live, event)
          .filter((message) => message.role === 'assistant')
          .map((message) => (message.conversationId === conversationId ? message : { ...message, conversationId }))
      }
    }

    if (event.kind === 'compaction-finished') {
      // The local IPC promise owns history hydration and queue release when present.
      if (localManualCompactionRef.current) return
      compactionRevisionRef.current++
      compactingRef.current = false
      setCompacting(false)
      streamingRef.current = false
      if (!hidden) setStreaming(false)
      if (event.status === 'completed') finishTurn(hidden)
      return
    }

    // External preflight can reserve the conversation before user-saved. Progress is
    // authoritative; sidebar status is not. Keep the reservation through progress
    // completion until done (preflight) or compaction-finished (manual) releases it.
    if (
      event.kind === 'compaction-progress' &&
      event.progress.scope === 'conversation' &&
      event.progress.status === 'running'
    ) {
      compactionRevisionRef.current++
      compactingRef.current = true
      setCompacting(true)
      if (!localManualCompactionRef.current) {
        streamingRef.current = true
        if (!hidden) setStreaming(true)
      }
    }

    if (kind === 'done') {
      setBackstageLive(false)
      // The turn ended: drop every live capability before any further action can be routed.
      setMidTurnSteering(false)
      setLiveReasoningUpdate(false)
      // Lists already empty keep their identity, so a hidden view with nothing left to drop does not render.
      setLiveReasoningEfforts((current) => (current.length === 0 ? current : []))
      setLiveReasoningReset(false)
      runtimeQuestionRevisionRef.current += 1
      setRuntimeQuestionState((current) => (current.length === 0 ? current : []))
      finishTurn(hidden)
      if (hidden) return
      if (isMaestro) void refreshRuns()
      refreshStats()

      setModelRefresh((n) => n + 1)
      return
    }

    if (event.kind === 'runtime-capabilities') {
      setMidTurnSteering(event.midTurnSteering)
      setLiveReasoningUpdate(event.liveReasoningUpdate)
      setLiveReasoningEfforts(event.liveReasoningEfforts)
      setLiveReasoningReset(event.liveReasoningReset)
      return
    }
    if (event.kind === 'questions-pending') {
      runtimeQuestionRevisionRef.current += 1
      setRuntimeQuestionState(event.questions)
      return
    }
    if (event.kind === 'steering-accepted') {
      const { id, steering } = event.message
      // The same event reports an instruction the turn did not take, or whose delivery nobody can confirm.
      const failed = steering?.status === 'failed'
      if (!failed) {
        steeredIdsRef.current.add(id)
        setSteers((current) => current.filter((steer) => steer.id !== id))
      }
      // One still without a receipt stays in its warning: a message saying it was not applied could be wrong.
      const unconfirmed = failed && steers.some((steer) => steer.id === id)
      if (!hidden && !unconfirmed) {
        setMessages((prev) => normalizeHistoryWindow(prev, applyChatEvent(prev, event), 'replace', event.message.id))
      }
      return
    }

    if (event.kind === 'message-added') {
      if (!hidden)
        setMessages((prev) => normalizeHistoryWindow(prev, applyChatEvent(prev, event), 'replace', event.message.id))
      return
    }

    if (
      kind !== 'finish' &&
      kind !== 'aborted' &&
      kind !== 'error' &&
      kind !== 'context-usage' &&
      kind !== 'compaction-progress'
    ) {
      streamingRef.current = true
      if (!hidden) setStreaming(true)
    }
    if (isMaestro) setBackstageTail((tail) => followBackstageTail(tail, event, conversationId))
    if (event.kind === 'message-start') {
      setBackstageLive(event.space === 'backstage')
      // Backstage keeps the conversation busy without showing in it. Later events name a message that is not here.
      if (event.space === 'backstage') return
    }
    if (kind === 'user-saved' && (ev as { space?: string }).space === 'backstage') {
      setBackstageLive(true)
      void refreshRuns()
      return
    }
    if (kind === 'user-saved') {
      const localSlash = slashSentRef.current
      const localAgentMentions = agentMentionsSentRef.current
      const localImages = imagesSentRef.current
      const optimisticId = optimisticSentRef.current
      slashSentRef.current = false
      agentMentionsSentRef.current = false
      imagesSentRef.current = false
      optimisticSentRef.current = null
      const saved = ev as {
        messageId?: string
        compacted?: boolean
        imagesDescribed?: number
        memoryRecalled?: boolean
      }
      // Without the saved id, editing this message later would cut nothing and save the edit beside it.
      const savedId = saved.messageId
      if (optimisticId && typeof savedId === 'string' && savedId)
        setMessages((prev) => adoptSavedMessageId(prev, optimisticId, savedId))
      if (
        shouldReloadOnUserSaved({
          memoryRecalled: saved.memoryRecalled,
          // Not the streaming flag: this very event already set it, so a message sent elsewhere never loaded.
          optimistic: optimisticId != null,
          compacted: saved.compacted,
          imagesDescribed: saved.imagesDescribed,
          localSlash,
          localAgentMentions,
          localImages,
        })
      )
        if (!hidden) void reloadLatestPage()
      return
    }
    if (event.kind === 'tool-state' && event.state.status !== 'pending' && event.state.status !== 'running') {
      runtimeQuestionRevisionRef.current += 1
      // Every finished tool lands here, hidden views included: only a question it answers changes the list.
      setRuntimeQuestionState((current) =>
        current.some((question) => question.toolCallId === event.toolCallId)
          ? current.filter((question) => question.toolCallId !== event.toolCallId)
          : current
      )
    }

    if (hidden) {
      if (
        event.kind === 'tool-state' &&
        event.toolCallId === pendingQuestionToolCallId &&
        event.state.status !== 'pending' &&
        event.state.status !== 'running'
      ) {
        setMessages((prev) => normalizeHistoryWindow(prev, applyChatEvent(prev, event), 'replace', event.messageId))
      }
    }
    if (hidden) return

    // Standalone views already fold every event into their live buffer. Mirroring that snapshot keeps
    // the update idempotent, so a replayed or reordered updater cannot apply the same delta twice.
    const liveSnapshot = workspaceId === null ? liveHistoryRef.current : null
    setMessages((prev) =>
      normalizeHistoryWindow(
        prev,
        liveSnapshot ? mergeLiveChatHistory(prev, liveSnapshot) : applyChatEvent(prev, event),
        'replace',
        event.messageId
      )
    )

    if (kind === 'finish' || kind === 'aborted' || kind === 'error') setStreaming(false)
  }
  const permissionEventRef = useRef<(ev: ChatPermissionEvent) => void>(() => undefined)
  permissionEventRef.current = (ev) => {
    if (ev.kind === 'request') {
      if (visibleRef.current) setPending((prev) => [...prev.filter((r) => r.id !== ev.request.id), ev.request])
    } else if (ev.kind === 'resolved') {
      setPending((prev) => {
        const next = prev.filter((r) => r.id !== ev.requestId)
        return next.length === prev.length ? prev : next
      })
    }
  }

  useEffect(() => {
    if (!needsLiveSubscription) return

    const offStream = api.onChatStream(conversationId, (ev) => streamEventRef.current(ev))
    const offPerm = api.onChatPermission(conversationId, (ev) => permissionEventRef.current(ev))
    return () => {
      offStream()
      offPerm()
    }
  }, [api, conversationId, needsLiveSubscription])

  useEffect(() => {
    setQueueState([])
    return api.onChatQueue(conversationId, (next) => {
      if (convIdRef.current !== conversationId) return
      setQueueState(next)
    })
  }, [api, conversationId, setQueueState])

  useEffect(() => {
    if (!visible) return

    if (workspaceId === null && streamingRef.current) {
      const live = liveHistoryRef.current
      setMessages((prev) => normalizeHistoryWindow(prev, mergeLiveChatHistory(prev, live), 'replace'))
    }

    void reloadLatestPage()
    let alive = true
    const compactionRevision = compactionRevisionRef.current
    const questionRevision = runtimeQuestionRevisionRef.current
    void api.chatRuntime(conversationId).then((runtime) => {
      if (!alive || convIdRef.current !== conversationId) return
      if (runtime.backgroundCompaction) {
        applyBackgroundCompactionState(conversationId, runtime.backgroundCompaction)
      }
      if (!localManualCompactionRef.current && compactionRevision === compactionRevisionRef.current) {
        compactingRef.current = runtime.compacting ?? false
        setCompacting(compactingRef.current)
        streamingRef.current = runtime.streaming
        setStreaming(runtime.streaming)
        setBackstageLive(runtime.streaming && runtime.backstage === true)
      }
      setPending(runtime.pendingPermissions)
      if (Array.isArray(runtime.queuedMessages)) setQueueState(runtime.queuedMessages)
      setMidTurnSteering(runtime.midTurnSteering)
      setLiveReasoningUpdate(runtime.liveReasoningUpdate)
      setLiveReasoningEfforts(runtime.liveReasoningEfforts)
      setLiveReasoningReset(runtime.liveReasoningReset)
      if (questionRevision === runtimeQuestionRevisionRef.current) {
        setRuntimeQuestionState(runtime.pendingQuestions)
        setMessages((prev) => {
          const hydrated = mergePendingChatQuestions(prev, conversationId, runtime.pendingQuestions)
          return normalizeHistoryWindow(prev, hydrated, 'replace', runtime.pendingQuestions.at(-1)?.messageId)
        })
      }
    })
    return () => {
      alive = false
    }
  }, [
    api,
    applyBackgroundCompactionState,
    conversationId,
    normalizeHistoryWindow,
    reloadLatestPage,
    setQueueState,
    setRuntimeQuestionState,
    visible,
    workspaceId,
  ])

  useEffect(() => {
    Promise.all([api.chatGetSelection(conversationId), api.chatConfig()]).then(([sel, cfg]) => {
      if (!alive) return
      const p = sel ? chatProviderChoices(cfg).find((pp) => pp.id === sel.providerId) : undefined
      setKeyMissing(!p || !isChatProviderConnected(p))
      setSelModelId(sel?.modelId ?? null)
      setSelProviderId(sel?.providerId ?? null)
      setChatProviders(cfg.providers)
      setChatAccountPools(cfg.subscriptionAccountPools)
    })
    let alive = true
    return () => {
      alive = false
    }
  }, [api, conversationId, messages.length, modelRefresh])

  useEffect(() => {
    setFailoverNotice(null)
    const labelFor = (providerId: string): string =>
      labelForSubscriptionProvider(providerId, chatProviders, t(subscriptionDefaultLabelKey(providerId)))
    return api.onChatSubscriptionFailover(conversationId, (ev: ChatSubscriptionFailoverEvent) => {
      if (ev.kind === 'model') {
        const modelLabel = (modelId: string | undefined, providerId: string) =>
          modelId ? modelDisplayName(modelId) : labelFor(providerId)
        const reason = ev.reasonKind ?? ev.reason
        setFailoverNotice(
          t('settings.modelFallbackSwitchStatus', {
            from: modelLabel(ev.fromModelId, ev.fromProviderId),
            to: modelLabel(ev.toModelId, ev.toProviderId),
            reason: t(`settings.modelFallbackReason.${reason}`, {
              defaultValue: t('settings.modelFallbackReason.unknown'),
            }),
          })
        )
        return
      }
      setFailoverNotice(
        t('settings.failoverSwitchStatus', {
          from: labelFor(ev.fromProviderId),
          to: labelFor(ev.toProviderId),
        })
      )
    })
  }, [api, conversationId, chatProviders, t])

  useEffect(() => {
    if (!failoverNotice) return
    const timer = window.setTimeout(() => setFailoverNotice(null), 6_000)
    return () => window.clearTimeout(timer)
  }, [failoverNotice])

  useEffect(() => {
    setHookNotices([])
  }, [conversationId])

  useEffect(() => {
    const info = hookNotices.find((notice) => notice.level === 'info')
    if (!info) return
    const timer = window.setTimeout(
      () => setHookNotices((current) => current.filter((notice) => notice.id !== info.id)),
      HOOK_NOTICE_INFO_MS
    )
    return () => window.clearTimeout(timer)
  }, [hookNotices])

  useEffect(() => {
    const unsubscribes = CHAT_SUBSCRIPTION_PROVIDER_KINDS.map((provider) =>
      api.onChatSubscriptionStatus(provider, () => setModelRefresh((n) => n + 1))
    )
    unsubscribes.push(api.onChatModelsCatalogChanged(() => setModelRefresh((n) => n + 1)))
    return () => unsubscribes.forEach((unsubscribe) => unsubscribe())
  }, [api])

  useEffect(() => {
    if (!selModelId) {
      setModelMeta(null)
      return
    }
    let alive = true

    api.chatModelMeta(selModelId, selProviderId ?? undefined).then((m) => {
      if (alive && selProviderId) setModelMeta({ model: { providerId: selProviderId, modelId: selModelId }, meta: m })
    })
    return () => {
      alive = false
    }
  }, [api, selModelId, selProviderId, modelRefresh])

  const [metaByModel, setMetaByModel] = useState<Record<string, ChatModelMeta | null>>({})
  const metaByModelRef = useRef(metaByModel)
  metaByModelRef.current = metaByModel

  const modelPairsKey = useMemo(() => {
    const pairs = new Map<string, [string, string]>()
    for (const pm of historyStats?.perModel ?? []) {
      if (!pm.modelId) continue
      const providerId = pm.providerId ?? ''
      pairs.set(`${providerId}\0${pm.modelId}`, [providerId, pm.modelId])
    }
    if (selModelId) pairs.set(`${selProviderId ?? ''}\0${selModelId}`, [selProviderId ?? '', selModelId])
    return JSON.stringify(
      [...pairs.values()].sort(([pa, ma], [pb, mb]) => pa.localeCompare(pb) || ma.localeCompare(mb))
    )
  }, [historyStats, selModelId, selProviderId])
  useEffect(() => {
    const pairs = JSON.parse(modelPairsKey) as Array<[string, string]>
    const missing = pairs.filter(([providerId, modelId]) => !(`${providerId}\0${modelId}` in metaByModelRef.current))
    if (missing.length === 0) return
    let alive = true
    Promise.all(
      missing.map(([providerId, modelId]) =>
        api.chatModelMeta(modelId, providerId || undefined).then((mm) => [`${providerId}\0${modelId}`, mm] as const)
      )
    ).then((loaded) => {
      if (alive) setMetaByModel((prev) => ({ ...prev, ...Object.fromEntries(loaded) }))
    })
    return () => {
      alive = false
    }
  }, [api, modelPairsKey])

  useEffect(() => {
    if (isMaestro) {
      setMode('agent')
      setModeChangeError(null)
      return
    }
    let active = true
    setModeChangeError(null)
    void api.chatGetMode(conversationId).then((storedMode) => {
      if (active && convIdRef.current === conversationId) setMode(storedMode)
    })
    const unsubscribe = api.onChatModeChanged(conversationId, (storedMode) => {
      if (active && convIdRef.current === conversationId) setMode(storedMode)
    })
    return () => {
      active = false
      unsubscribe()
    }
  }, [api, conversationId, isMaestro])

  useEffect(() => {
    const load = () =>
      void api.chatGetReasoning(conversationId).then((effort) => {
        if (convIdRef.current === conversationId) setReasoning(effort)
      })
    load()
    // A fleet bot, a project chat or a provider failover moves this conversation's account, model, effort
    // and behavior mode without anyone touching the pickers. Read them again so the composer never
    // shows a selection the next turn will not use.
    return api.onChatSettingsChanged(conversationId, () => {
      if (convIdRef.current !== conversationId) return
      load()
      setModelRefresh((n) => n + 1)
      if (isMaestro) return
      void api.chatGetMode(conversationId).then((storedMode) => {
        // A change the person is making right now wins: their pending answer is not overwritten here.
        if (convIdRef.current === conversationId && !modeChangeRequestRef.current) setMode(storedMode)
      })
    })
  }, [api, conversationId, isMaestro])
  const applyReasoning = useCallback(
    (r: ChatReasoningEffort) => {
      setReasoning(r)
      void api.chatSetReasoning(conversationId, r)
      if (
        routeHarnessReasoningChange({
          streaming: streamingRef.current,
          liveReasoningUpdate,
          effort: r,
          liveReasoningEfforts,
          liveReasoningReset,
        }) === 'live-and-next-turn'
      ) {
        void api.chatUpdateLiveReasoning(conversationId, r)
      }
    },
    [api, conversationId, liveReasoningEfforts, liveReasoningReset, liveReasoningUpdate]
  )

  const applyMode = useCallback(
    async (m: ChatMode): Promise<{ ok: boolean; error?: string }> => {
      if (isMaestro) return { ok: false, error: 'maestro-experience' }
      if (modeChangeRequestRef.current?.conversationId === conversationId) {
        return { ok: false, error: 'mode-change-pending' }
      }
      const request = { id: ++modeChangeSeqRef.current, conversationId }
      modeChangeRequestRef.current = request
      setModeChangeError(null)
      try {
        const result = await api.chatSetMode(conversationId, m)
        if (convIdRef.current !== conversationId || modeChangeRequestRef.current !== request) return result
        if (result.ok) setMode(m)
        else setModeChangeError(t('mode.changeFailed'))
        return result
      } catch (reason) {
        if (convIdRef.current === conversationId && modeChangeRequestRef.current === request) {
          setModeChangeError(t('mode.changeFailed'))
        }
        return { ok: false, error: reason instanceof Error ? reason.message : String(reason) }
      } finally {
        if (modeChangeRequestRef.current === request) modeChangeRequestRef.current = null
      }
    },
    [api, conversationId, isMaestro, t]
  )

  const cycleMode = useCallback(() => {
    if (isMaestro) return
    void applyMode(cycleChatMode(mode))
  }, [applyMode, isMaestro, mode])

  const convertMaestroToStandard = useCallback(async () => {
    const result = await api.chatMaestroConvertToStandard(conversationId)
    if (result.ok) {
      const restoredMode = await api.chatGetMode(conversationId)
      setCurrentExperience('standard')
      setMode(restoredMode)
      onExperienceChange?.(conversationId, 'standard')
    }
    return result
  }, [api, conversationId, onExperienceChange])

  const convertStandardToMaestro = useCallback(async () => {
    const result = await api.chatStandardConvertToMaestro(conversationId)
    if (result.ok) {
      setCurrentExperience('maestro')
      setMode('agent')
      onExperienceChange?.(conversationId, 'maestro')
    }
    return result
  }, [api, conversationId, onExperienceChange])

  // A generated interface sends as the user without touching the draft; a busy chat queues it like the composer.
  const sendUiMessage = useCallback(
    (text: string) => {
      if (streamingRef.current || compactingRef.current || queueRef.current.length > 0) {
        enqueueMessage(text, [], [], { sendIfIdle: true })
        return
      }
      void doSend(text, []).then((result) => {
        if (result?.error === 'busy') enqueueMessage(text, [], [], { sendIfIdle: true })
      })
    },
    [doSend, enqueueMessage]
  )

  const submitDraft = useCallback(
    ({ text: rawText, agentMentions }: { text: string; agentMentions: StructuredAgentMentionDraft[] }) => {
      const text = rawText
      if (!text.trim() && attachments.length === 0) return
      const atts = attachments
      setDraft('')
      setDraftMentions([])
      setAttachments([])
      if (compactingRef.current || queueRef.current.length > 0) {
        enqueueMessage(text, atts, agentMentions, { sendIfIdle: true })
        return
      }
      if (streamingRef.current) {
        const invocation = parseSlashInvocation(text)
        const invokesSkill = Boolean(
          invocation && remoteCmdsRef.current.skills.some((skill) => skill.name === invocation.name)
        )
        if (
          routeHarnessComposerSubmit({
            streaming: true,
            midTurnSteering,
            text,
            attachmentCount: atts.length,
            agentMentionCount: agentMentions.length,
            invokesSkill,
          }) === 'steer'
        ) {
          const clientUserMessageId = crypto.randomUUID()
          setSteers((current) => [...current, { id: clientUserMessageId, text, status: 'sending' }])
          const settle = (answer: HarnessSteerAnswer) => {
            const outcome = steeredIdsRef.current.has(clientUserMessageId) ? 'accepted' : steerOutcome(answer)
            setSteers((current) =>
              outcome === 'uncertain'
                ? current.map((steer) => (steer.id === clientUserMessageId ? { ...steer, status: 'uncertain' } : steer))
                : current.filter((steer) => steer.id !== clientUserMessageId)
            )
            if (outcome === 'queue') enqueueMessage(text, [], [], { id: clientUserMessageId, sendIfIdle: true })
          }
          void api.chatSteer(conversationId, text, clientUserMessageId).then(settle, () => settle(null))
          return
        }
        enqueueMessage(text, atts, agentMentions, { sendIfIdle: true })
        return
      }
      // A refused send must not cost what was written: a busy chat, or a prompt a plugin hook blocked, gives the
      // draft back to be sent again.
      void doSend(text, atts, agentMentions).then((result) => {
        if (result?.error !== 'busy' && !result?.error?.startsWith(BLOCKED_BY_HOOK)) return
        setDraft((current) => current || text)
        setDraftMentions((current) => (current.length ? current : agentMentions))
        setAttachments((current) => (current.length ? current : atts))
      })
    },
    [api, attachments, conversationId, doSend, enqueueMessage, midTurnSteering]
  )

  /** A dictation or the assistant's voice, sent joined to the draft. */
  const sendDictation = (text: string): boolean => {
    if (keyMissing || botBlocked) return false
    submitDraft({ text: appendDictation(draft, text), agentMentions: draftMentions })
    return true
  }

  const searchFiles = useCallback((q: string) => api.chatSearchFiles(conversationId, q), [api, conversationId])

  // ChatPlusMenu → ConversationSubagentProfiles).

  const reloadSubagents = useCallback(() => {
    setSubagents(null)
    const request = isMaestro
      ? api.chatMaestroGetConversation(conversationId).then((payload) => ({
          agents: payload.config.pool
            .filter((resource) => resource.enabled)
            .map((resource) => ({
              name: resource.id,
              description: resource.description,
              category: resource.specialties[0],
              source: 'maestro-pool',
              virtual: true,
            })),
        }))
      : api.chatSubagentProfilesCatalog(conversationId)
    request.then((catalog) => {
      if (convIdRef.current === conversationId) setSubagents(catalog.agents)
    })
  }, [api, conversationId, isMaestro])
  // Reload on mount, when the conversation's catalog changes, and each time the view is shown, since the subscription
  // below runs only on screen. Hiding needs no reload: clearing the catalog rendered the hidden conversation twice on
  // every switch to another one.
  const loadedSubagentsRef = useRef<typeof reloadSubagents | null>(null)
  useEffect(() => {
    if (!visible && loadedSubagentsRef.current === reloadSubagents) return
    loadedSubagentsRef.current = reloadSubagents
    reloadSubagents()
  }, [reloadSubagents, visible])
  useEffect(() => {
    if (!visible) return

    return subscribeSubagentProfilesChanged(reloadSubagents)
  }, [reloadSubagents, visible])

  // A file chip opens the file in the conversation's editor: this computer's, or a remote host's when it serves one.
  const currentHostInfo = useHostInfo()
  const opensFiles = useHostInfo().editor
  const hostSupportsRoutines = !currentHostInfo.remote || (currentHostInfo.routines && currentHostInfo.peer === null)
  const openMention = useCallback(
    (relPath: string, startLine?: number, endLine?: number) => {
      if (!opensFiles) return
      showSourceConversation()
      void api.openPlanFile(conversationId, relPath, startLine, endLine)
    },
    [api, conversationId, opensFiles, showSourceConversation]
  )

  const [remoteCmds, setRemoteCmds] = useState<{
    prompts: ChatUserPrompt[]
    project: ChatProjectCommand[]
    skills: ChatSkillCommand[]
  }>({ prompts: [], project: [], skills: [] })
  remoteCmdsRef.current = remoteCmds

  const reloadCommands = useCallback(() => {
    void api.chatCommands(conversationId).then(setRemoteCmds)
  }, [api, conversationId])
  useEffect(() => {
    if (!visible) return
    window.addEventListener('maestrly:skills-changed', reloadCommands)
    return () => window.removeEventListener('maestrly:skills-changed', reloadCommands)
  }, [reloadCommands, visible])
  useEffect(() => {
    if (!visible) return
    let alive = true
    api.chatCommands(conversationId).then((c) => {
      if (alive) setRemoteCmds(c)
    })
    return () => {
      alive = false
    }
  }, [api, conversationId, visible])

  const commands = useMemo<ChatSlashCommand[]>(
    () => [
      { name: 'clear', description: t('view.cmdClear'), kind: 'action', action: 'clear' },
      { name: 'compact', description: t('view.cmdCompact'), kind: 'action', action: 'compact' },
      { name: 'code-review', description: t('view.cmdCodeReview'), kind: 'action', action: 'code-review' },
      ...remoteCmds.skills.map((s) => ({
        name: s.name,
        description: s.description,
        kind: 'skill' as const,
        argumentHint: s.argumentHint,
      })),
      ...remoteCmds.prompts.map((p) => ({
        name: p.name,
        description: p.description,
        kind: 'prompt' as const,
        content: p.content,
      })),
      ...remoteCmds.project.map((p) => ({
        name: p.name,
        description: p.description,
        kind: 'project' as const,
        content: p.content,
      })),
    ],
    [remoteCmds, t]
  )

  const runCompactAsync = useCallback(async (): Promise<boolean> => {
    if (streamingRef.current || compactingRef.current) return false
    compactingRef.current = true
    localManualCompactionRef.current = true
    compactionRevisionRef.current++
    setCompacting(true)
    let completed = false
    try {
      const res = await api.chatCompact(conversationId)
      if (!res.ok && res.error !== 'too-short') {
        pushAssistantError(res.error === 'no-model' ? t('view.errNoModel') : t('view.errCompactFailed'))
        return false
      }
      await reloadLatestPage()
      setCompactDismissed(false)
      completed = true
      return true
    } catch {
      pushAssistantError(t('view.errCompactFailed'))
      return false
    } finally {
      localManualCompactionRef.current = false
      compactingRef.current = false
      compactionRevisionRef.current++
      setCompacting(false)
      // Do not clobber streaming if the host already drained a queued message while history was reloading.
      if (!streamingRef.current) {
        if (completed) finishTurn(!visibleRef.current)
        setStreaming(streamingRef.current)
      }
    }
  }, [api, conversationId, finishTurn, pushAssistantError, reloadLatestPage, t])
  const runCompact = useCallback(() => void runCompactAsync(), [runCompactAsync])

  const pickCommand = useCallback(
    (cmd: ChatSlashCommand) => {
      if (cmd.kind === 'action') {
        if (cmd.action === 'clear') {
          void api.chatClear(conversationId).then((result) => {
            if (!result.ok) return
            setMessages([])
            showBackstage({})
            setQueueState([])
            setDraft('')
            setDraftMentions([])
            setHasMore(false)
            earliestSeqRef.current = null
            setHistoryStats(null)
          })
        } else if (cmd.action === 'compact') {
          setDraft('')
          setDraftMentions([])
          runCompact()
        } else if (cmd.action === 'code-review') {
          setDraft('')
          setDraftMentions([])
          openReviewRoom('code')
        }
        return
      }

      if (cmd.kind === 'skill') {
        setDraft(`/${cmd.name} `)
        setDraftMentions([])
        return
      }
      setDraft((cmd.content ?? '').replace(/\$ARGUMENTS/g, '').trim())
      setDraftMentions([])
    },
    [api, conversationId, runCompact, setQueueState, openReviewRoom]
  )

  useEffect(
    () =>
      api.onChatReference(conversationId, (r) => {
        const range = r.startLine
          ? `:L${r.startLine}${r.endLine && r.endLine !== r.startLine ? '-' + r.endLine : ''}`
          : ''

        const p = r.path.includes('/') || r.path.includes('.') ? r.path : './' + r.path
        const mention = `@${p}${range}`
        setDraft((d) => (d && !d.endsWith(' ') ? `${d} ${mention} ` : `${d}${mention} `))
      }),
    [api, conversationId]
  )

  // Apply both per-file limits and the aggregate binary budget (images + PDFs) to the existing draft plus the
  // new batch, before reading bytes into memory.

  const addFiles = useCallback((files: File[]) => {
    void (async () => {
      const existing = attachmentsRef.current
      const candidates: UIAttachment[] = []

      let imagePdfBytes = existing.reduce(
        (sum, a) => sum + (a.kind === 'image' || a.kind === 'pdf' ? (a.byteSize ?? a.bytes?.byteLength ?? 0) : 0),
        0
      )
      let totalBinaryBytes = existing.reduce(
        (sum, a) =>
          sum +
          (a.kind === 'image' || a.kind === 'pdf' || a.kind === 'audio' || a.kind === 'video'
            ? (a.byteSize ?? a.bytes?.byteLength ?? 0)
            : 0),
        0
      )
      let imageCount = existing.filter((a) => a.kind === 'image').length
      let pdfCount = existing.filter((a) => a.kind === 'pdf').length
      let audioCount = existing.filter((a) => a.kind === 'audio').length
      let videoCount = existing.filter((a) => a.kind === 'video').length
      for (const file of files) {
        const kind = draftAttachmentKind(file)
        if (kind === 'pdf') {
          if (file.size > MAX_ATTACHMENT_PDF_BYTES) continue
          if (pdfCount >= MAX_ATTACHMENT_PDFS_PER_MESSAGE) continue
          if (imagePdfBytes + file.size > MAX_ATTACHMENT_IMAGE_BYTES_PER_MESSAGE) continue
          if (totalBinaryBytes + file.size > MAX_ATTACHMENT_BINARY_BYTES_PER_MESSAGE) continue
          const bytes = new Uint8Array(await file.arrayBuffer())
          imagePdfBytes += bytes.byteLength
          totalBinaryBytes += bytes.byteLength
          pdfCount += 1
          candidates.push({
            id: crypto.randomUUID(),
            name: file.name,
            mediaType: 'application/pdf',
            kind: 'pdf',
            bytes,
            byteSize: bytes.byteLength,
          })
        } else if (kind === 'image') {
          if (file.size > MAX_ATTACHMENT_IMAGE_BYTES) continue
          if (imageCount >= MAX_ATTACHMENT_IMAGES_PER_MESSAGE) continue
          if (imagePdfBytes + file.size > MAX_ATTACHMENT_IMAGE_BYTES_PER_MESSAGE) continue
          if (totalBinaryBytes + file.size > MAX_ATTACHMENT_BINARY_BYTES_PER_MESSAGE) continue
          const bytes = new Uint8Array(await file.arrayBuffer())
          imagePdfBytes += bytes.byteLength
          totalBinaryBytes += bytes.byteLength
          imageCount += 1
          candidates.push({
            id: crypto.randomUUID(),
            name: file.name,
            mediaType: file.type || 'image/png',
            kind: 'image',
            bytes,
            byteSize: bytes.byteLength,
            previewUrl: URL.createObjectURL(file),
          })
        } else if (kind === 'audio') {
          if (file.size > MAX_ATTACHMENT_AUDIO_BYTES) continue
          if (audioCount >= MAX_ATTACHMENT_AUDIO_PER_MESSAGE) continue
          if (totalBinaryBytes + file.size > MAX_ATTACHMENT_BINARY_BYTES_PER_MESSAGE) continue
          const bytes = new Uint8Array(await file.arrayBuffer())
          totalBinaryBytes += bytes.byteLength
          audioCount += 1
          candidates.push({
            id: crypto.randomUUID(),
            name: file.name,
            mediaType: file.type || 'audio/mpeg',
            kind: 'audio',
            bytes,
            byteSize: bytes.byteLength,
          })
        } else if (kind === 'video') {
          if (file.size > MAX_ATTACHMENT_VIDEO_BYTES) continue
          if (videoCount >= MAX_ATTACHMENT_VIDEO_PER_MESSAGE) continue
          if (totalBinaryBytes + file.size > MAX_ATTACHMENT_BINARY_BYTES_PER_MESSAGE) continue
          const bytes = new Uint8Array(await file.arrayBuffer())
          totalBinaryBytes += bytes.byteLength
          videoCount += 1
          candidates.push({
            id: crypto.randomUUID(),
            name: file.name,
            mediaType: file.type || 'video/mp4',
            kind: 'video',
            bytes,
            byteSize: bytes.byteLength,
          })
        } else {
          if (file.size > MAX_ATTACHMENT_TEXT_BYTES) continue
          const data = await file.text()
          candidates.push({
            id: crypto.randomUUID(),
            name: file.name,
            mediaType: file.type || 'text/plain',
            kind: 'text',
            data,
            byteSize: new TextEncoder().encode(data).length,
          })
        }
      }
      if (candidates.length === 0) return

      // Functional updaters reconcile concurrent additions; revoke previews for rejected attachments.
      setAttachments((prev) => {
        const { kept, rejected } = boundDraftAttachments(prev, candidates)
        for (const item of rejected) revokeAttachmentPreview(item)
        return kept
      })
    })()
  }, [])
  const removeAttachment = useCallback(
    (id: string) =>
      setAttachments((prev) => {
        const removed = prev.find((attachment) => attachment.id === id)
        if (removed) revokeAttachmentPreview(removed)
        return prev.filter((attachment) => attachment.id !== id)
      }),
    []
  )

  const stop = useCallback(() => {
    stoppedRef.current = true
    setStopPending(true)
    api.chatStop(conversationId)
    setStreaming(false)
    setQueueState([]) // Stop cancels the active turn and the pending queue.
  }, [api, conversationId, setQueueState])

  const decide = useCallback(
    (requestId: string, reply: 'once' | 'always' | 'reject') => {
      // The broker's resolved event dismisses the prompt only after it accepts the decision.
      api.chatPermissionRespond(requestId, reply)
    },
    [api]
  )

  const startEdit = useCallback((id: string) => setEditingId(id), [])
  const cancelEdit = useCallback(() => setEditingId(null), [])

  const submitEdit = useCallback(
    async (id: string, payload: { text: string; agentMentions: StructuredAgentMentionDraft[] }) => {
      const { text, agentMentions } = payload
      setEditingId(null)
      let resendHasImage = false
      const optimisticId = crypto.randomUUID()
      setMessages((prev) => {
        const idx = prev.findIndex((m) => m.id === id)
        const kept = idx >= 0 ? prev.slice(0, idx) : prev

        const files = (idx >= 0 ? prev[idx].parts : []).filter(
          (p): p is Extract<MessagePart, { type: 'file' }> => p.type === 'file' && !p.hidden
        )
        resendHasImage = hasArtifactAttachment(files)
        const parts: MessagePart[] = []

        if (text.trim()) parts.push({ type: 'text', id: crypto.randomUUID(), text })
        parts.push(...files)

        const catalogNames = (subagents ?? []).map((a) => a.name)
        for (const m of validateStructuredAgentMentions(agentMentions, text, catalogNames)) {
          parts.push({ type: 'agent-mention', id: m.id, name: m.name, start: m.start, end: m.end })
        }
        return normalizeHistoryWindow(
          prev,
          [...kept, { id: optimisticId, conversationId, role: 'user', parts, createdAt: Date.now() }],
          'replace',
          optimisticId
        )
      })

      const invocation = parseSlashInvocation(text)
      slashSentRef.current = invocation != null
      agentMentionsSentRef.current = agentMentions.length > 0

      imagesSentRef.current = resendHasImage
      optimisticSentRef.current = optimisticId
      setStreaming(true)
      const res = await api.chatResend(conversationId, id, text, agentMentions)
      if (!res.ok) {
        slashSentRef.current = false
        agentMentionsSentRef.current = false
        imagesSentRef.current = false
        optimisticSentRef.current = null
        setStreaming(false)
        if (res.error !== 'empty') pushAssistantError(errorMsgFor(res.error))
      }
    },
    [api, conversationId, pushAssistantError, subagents]
  )
  // Every message row receives these. They follow the agent catalog, which empties and loads again each time the
  // conversation is shown; the rows get callbacks that keep their identity and run the version React last committed,
  // never one of a render it abandoned.
  const rowActionsRef = useRef({ submitEdit, sendUiMessage })
  useLayoutEffect(() => {
    rowActionsRef.current = { submitEdit, sendUiMessage }
  }, [submitEdit, sendUiMessage])
  const submitRowEdit = useCallback(
    (id: string, payload: { text: string; agentMentions: StructuredAgentMentionDraft[] }) =>
      rowActionsRef.current.submitEdit(id, payload),
    []
  )
  const sendRowUiMessage = useCallback((text: string) => rowActionsRef.current.sendUiMessage(text), [])

  const contextAccountProviderIds = chatAccountPools?.find(
    (pool) => pool.providerId === selectedContextModel?.providerId
  )?.memberProviderIds
  const contextObservation = useMemo(
    () =>
      selectContextObservation(withBackstageTail(messages, backstageTail), {
        conversationId,
        model: selectedContextModel,
        accountProviderIds: contextAccountProviderIds,
        streaming,
        compacting,
        after: contextObservationAfter,
      }),
    [
      messages,
      backstageTail,
      conversationId,
      selectedContextModel,
      contextAccountProviderIds,
      streaming,
      compacting,
      contextObservationAfter,
    ]
  )
  const contextRatio = useMemo(() => {
    const reading = contextMeterReading(historyStats, modelMeta, contextObservation.snapshot, selectedContextModel)
    return reading.window && reading.used ? reading.used / reading.window : null
  }, [historyStats, modelMeta, contextObservation.snapshot, selectedContextModel])
  const showCompactBanner =
    contextRatio != null &&
    contextRatio >= 0.8 &&
    !compactDismissed &&
    !compacting &&
    !streaming &&
    messages.length >= 2

  const reloadSubagentSessions = useCallback(async () => {
    const sessions = await api.chatSubagentSessions(conversationId, { limit: 200 })
    setSubagentSessions(sessions)
    return sessions
  }, [api, conversationId])

  useEffect(() => {
    if (!visible) return
    void reloadSubagentSessions()
    let timer: ReturnType<typeof setTimeout> | null = null
    const off = api.onChatSubagentSession(conversationId, () => {
      if (timer) return
      timer = setTimeout(() => {
        timer = null
        void reloadSubagentSessions()
      }, 120)
    })
    return () => {
      off()
      if (timer) clearTimeout(timer)
    }
  }, [api, conversationId, reloadSubagentSessions, visible])

  const openSubagentSession = useCallback<OpenSubagentSession>(
    async ({ conversationId: ownerConversationId, parentMessageId, toolCallId }) => {
      if (ownerConversationId !== conversationId) return false
      const session = await api.chatSubagentResolve(conversationId, parentMessageId, toolCallId)
      if (!session) return false
      setSubagentSessions((current) => [session, ...current.filter((item) => item.id !== session.id)])
      setSelectedSubagentSessionId(session.id)
      return true
    },
    [api, conversationId]
  )

  const beginSubagentPaneResize = useCallback(
    (event: ReactMouseEvent<HTMLDivElement>) => {
      event.preventDefault()
      const root = rootRef.current
      if (!root) return
      const onMove = (move: MouseEvent) => {
        const rect = root.getBoundingClientRect()
        const percent = ((rect.right - move.clientX) / Math.max(1, rect.width)) * 100
        setSubagentPaneWidth(Math.max(28, Math.min(65, percent)))
      }
      const onUp = () => {
        ownerWindow.document.body.style.cursor = ''
        ownerWindow.removeEventListener('mousemove', onMove)
        ownerWindow.removeEventListener('mouseup', onUp)
      }
      ownerWindow.document.body.style.cursor = 'col-resize'
      ownerWindow.addEventListener('mousemove', onMove)
      ownerWindow.addEventListener('mouseup', onUp, { once: true })
    },
    [ownerWindow]
  )

  useEffect(() => {
    if (!selectedSubagentSessionId) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setSelectedSubagentSessionId(null)
    }
    ownerWindow.addEventListener('keydown', onKeyDown)
    return () => ownerWindow.removeEventListener('keydown', onKeyDown)
  }, [selectedSubagentSessionId, ownerWindow])

  const reasoningEfforts = modelMeta?.reasoning
    ? modelMeta.reasoningEfforts?.length
      ? modelMeta.reasoningEfforts
      : [...DEFAULT_REASONING_EFFORTS]
    : []

  const maestrlyUltraActive =
    reasoning === MAESTRLY_ULTRA_EFFORT || (modelMeta !== null && isMaestrlyUltraEffort(reasoning, reasoningEfforts))

  const ultraVisualActive = maestrlyUltraActive || (modelMeta?.nativeUltraMode === true && reasoning === 'ultra')
  const designVisualActive = !isMaestro && mode === 'design'
  const cycleReasoning = useCallback(() => {
    const next = nextQuickReasoningEffort(reasoning, reasoningEfforts, modelMeta?.nativeUltraMode === true)
    applyReasoning(next)
  }, [applyReasoning, modelMeta?.nativeUltraMode, reasoning, reasoningEfforts])
  const canCycleReasoning = modelMeta?.reasoning === true || maestrlyUltraActive
  const experienceTransitionDisabled =
    streaming || compacting || queue.length > 0 || pending.length > 0 || pendingQuestion !== null

  // What the composer promises must be what submitDraft does with the text: it steers only when nothing is ahead.
  const draftInvocation = parseSlashInvocation(draft)
  const steersNow =
    streaming &&
    !compacting &&
    queue.length === 0 &&
    routeHarnessComposerSubmit({
      streaming: true,
      midTurnSteering,
      // An empty composer already says where the next message would go.
      text: draft.trim() || 'next',
      attachmentCount: attachments.length,
      agentMentionCount: draftMentions.length,
      invokesSkill: !!draftInvocation && remoteCmds.skills.some((skill) => skill.name === draftInvocation.name),
    }) === 'steer'

  return (
    <SubagentSessionContext.Provider value={openSubagentSession}>
      <SubagentSessionsContext.Provider value={subagentSessions}>
        <div
          ref={rootRef}
          id={maestroPanelHostId}
          className={cn(
            'relative flex h-full w-full flex-row bg-[#0d0d10] transition-[background,box-shadow] duration-500',
            designVisualActive
              ? 'chat-design-ambient ring-1 ring-inset ring-amber-400/35 shadow-[inset_0_0_44px_rgba(249,115,22,0.08)]'
              : ultraVisualActive &&
                  'ring-1 ring-inset ring-fuchsia-500/30 shadow-[inset_0_0_32px_rgba(217,70,239,0.05)]'
          )}
          style={
            {
              '--chat-font': `${(14.5 * fontScale).toFixed(2)}px`,
              '--subagent-pane-width': `${subagentPaneWidth}%`,
            } as CSSProperties
          }
        >
          <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
            {reviewRoomOpen && (
              <ReviewRoom
                conversationId={conversationId}
                conversationName={conversationName ?? ''}
                target={reviewRoomTarget}
                review={activeRoomReview}
                lastAgentText={reviewLastAgentText}
                onClose={() => {
                  setReviewRoomTarget(null)
                  if (activeRoomReview?.status === 'failed') {
                    setDismissedReviewId(activeRoomReview.reviewId)
                    void api.chatReviewDismiss(conversationId)
                  }
                  requestAnimationFrame(() => composerRef.current?.focus())
                }}
                onRetry={(target) => {
                  if (activeRoomReview) setDismissedReviewId(activeRoomReview.reviewId)
                  void api.chatReviewDismiss(conversationId)
                  setReviewRoomTarget(target)
                }}
                onApply={applyReview}
                onSendMessage={sendReviewMessage}
                onHandoffError={setReviewNotice}
                onOpenFile={opensFiles ? openMention : undefined}
                onOpenPlan={onOpenPlan}
              />
            )}
            {/* While a review holds the conversation, nothing under the room can be used. */}
            <div className="contents" inert={reviewRoomOpen || undefined}>
              <div className="relative flex min-h-0 flex-1 flex-col">
                {searchOpen && (
                  <ChatSearchBar
                    query={searchQuery}
                    onQueryChange={changeSearchQuery}
                    total={searchHits.length}
                    index={searchIndex}
                    loading={searchLoading}
                    onPrev={() => stepSearch(-1)}
                    onNext={() => stepSearch(1)}
                    onClose={closeSearch}
                    backstageTotal={backstageHits.length}
                    onOpenBackstage={() => {
                      // Each press goes one match further back, from the newest.
                      const index = backstageHitRef.current++ % backstageHits.length
                      const hit = backstageHits[backstageHits.length - 1 - index]!
                      openBackstage({ messageId: hit.messageId, seq: hit.seq, query: searchResultQuery })
                    }}
                  />
                )}
                <div ref={scrollRef} className="min-h-0 min-w-0 flex-1 overflow-y-auto overflow-x-hidden">
                  <ChatMessageList
                    conversationId={conversationId}
                    isRoutineRun={isRoutineRun}
                    routineRun={routineRun}
                    onEditRoutineModel={onEditRoutineModel}
                    onRunRoutineAgain={onRunRoutineAgain}
                    messages={messages}
                    experience={currentExperience}
                    scope={isRoutineRun ? undefined : workspaceId === null ? 'standalone' : 'project'}
                    onStarterPrompt={botBlocked || keyMissing ? undefined : applyStarterPrompt}
                    // A backstage turn shows as its own line, not as an answer being written here.
                    streaming={streaming && !backstageLive}
                    backstage={backstage}
                    visible={visible}
                    agents={subagents}
                    editingId={editingId}
                    onStartEdit={startEdit}
                    onCancelEdit={cancelEdit}
                    onSubmitEdit={submitRowEdit}
                    onRetrySteering={retrySteering}
                    reviewReceipt={reviewReceipt}
                    turnChanges={turnChanges}
                    onOpenMention={openMention}
                    onUiSend={sendRowUiMessage}
                    scrollContainerRef={scrollRef}
                    onLoadOlder={loadOlder}
                    hasMore={hasMore}
                    highlightMsgId={highlightMsgId}
                    searchQuery={searchOpen && searchResultQuery === searchQuery.trim() ? searchResultQuery : undefined}
                    searchHitIds={searchHitIds}
                    currentSearchHitId={currentSearchHitId}
                  />
                </div>

                {!atBottom && messages.length > 0 && (
                  <button
                    type="button"
                    onClick={scrollToBottom}
                    title={t('messages.goToBottom')}
                    className="absolute bottom-3 left-1/2 z-10 flex h-9 w-9 -translate-x-1/2 items-center justify-center rounded-full border border-white/[0.1] bg-[#1a1a1f] text-foreground shadow-lg transition hover:bg-[#26262d]"
                  >
                    <ArrowDown className="h-4 w-4" />
                  </button>
                )}

                {isMaestro ? (
                  <div className={cn('absolute z-10 flex items-center gap-1.5', CHAT_PILL_POSITION)}>
                    <SubagentActivityPill sessions={subagentSessions} inline />
                    <MaestroActivityPill conversationId={conversationId} />
                  </div>
                ) : (
                  <SubagentActivityPill sessions={subagentSessions} />
                )}
              </div>

              {isMaestro && <MaestroDecisionTray conversationId={conversationId} running={streaming || compacting} />}

              {pending.map((req) => (
                <PermissionPrompt
                  scope={isRoutineRun ? 'routine' : workspaceId === null ? 'standalone' : 'project'}
                  routineWaitingSince={isRoutineRun ? (routineRun?.startedAt ?? routineRun?.scheduledAt ?? null) : null}
                  key={req.id}
                  request={req}
                  onDecide={(reply) => decide(req.id, reply)}
                />
              ))}

              {compacting && (
                <div className="mx-auto flex w-full max-w-3xl items-center gap-1.5 px-4 pb-1 text-[12px] text-muted-foreground">
                  <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-muted-foreground" />
                  {t('view.compacting')}
                </div>
              )}

              {showCompactBanner && (
                <div className="mx-auto mb-1 flex w-full max-w-3xl items-center gap-2 px-4">
                  <div className="flex flex-1 items-center gap-2 rounded-lg border border-amber-500/30 bg-amber-500/[0.08] px-3 py-1.5 text-[12px] text-amber-200">
                    <span className="min-w-0 flex-1">
                      {t('view.autoCompactBanner', { pct: Math.round((contextRatio ?? 0) * 100) })}
                    </span>
                    <button
                      type="button"
                      onClick={runCompact}
                      className="shrink-0 rounded-md bg-amber-500/20 px-2 py-0.5 font-medium text-amber-100 hover:bg-amber-500/30"
                    >
                      {t('view.compactButton')}
                    </button>
                    <button
                      type="button"
                      onClick={() => setCompactDismissed(true)}
                      className="shrink-0 text-amber-300/70 hover:text-amber-100"
                      title={t('view.dismiss')}
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>
              )}

              {queue.length > 0 && (
                <div className="mx-auto w-full max-w-3xl px-4 pb-1">
                  <div className="mb-1 text-[11px] text-muted-foreground">
                    {t('view.queueCount', { count: queue.length })}
                  </div>
                  <div className="flex flex-col gap-1">
                    {queue.map((q, index) => (
                      <div
                        key={q.id}
                        className="flex items-center gap-2 rounded-lg border border-white/[0.06] bg-white/[0.03] px-2.5 py-1.5 text-[13px]"
                      >
                        <span className="min-w-0 flex-1 truncate text-foreground">
                          {q.text.trim() ? q.text : q.attachments.map((attachment) => attachment.name).join(', ')}
                        </span>
                        {queue.length > 1 && (
                          <>
                            <button
                              type="button"
                              title={t('view.queueMoveUp')}
                              aria-label={t('view.queueMoveUp')}
                              disabled={index === 0}
                              onClick={() => moveQueuedMessage(q.id, -1)}
                              className="rounded p-1 text-muted-foreground enabled:hover:text-foreground disabled:opacity-30"
                            >
                              <ArrowUp className="size-3.5" />
                            </button>
                            <button
                              type="button"
                              title={t('view.queueMoveDown')}
                              aria-label={t('view.queueMoveDown')}
                              disabled={index === queue.length - 1}
                              onClick={() => moveQueuedMessage(q.id, 1)}
                              className="rounded p-1 text-muted-foreground enabled:hover:text-foreground disabled:opacity-30"
                            >
                              <ArrowDown className="size-3.5" />
                            </button>
                          </>
                        )}
                        <button
                          type="button"
                          title={t('view.queueEdit')}
                          aria-label={t('view.queueEdit')}
                          onClick={() => {
                            void api.chatQueueRemove(conversationId, q.id).then((res) => {
                              if (!res.ok || !res.item) return
                              setDraft(res.item.text)
                              setDraftMentions(res.item.agentMentions)
                              setAttachments(fromChatAttachmentInputs(res.item.attachments))
                            })
                          }}
                          className="rounded p-0.5 text-muted-foreground hover:text-foreground"
                        >
                          <Pencil className="h-3 w-3" />
                        </button>
                        <button
                          type="button"
                          title={t('view.queueRemove')}
                          aria-label={t('view.queueRemove')}
                          onClick={() => {
                            void api.chatQueueRemove(conversationId, q.id)
                          }}
                          className="rounded p-0.5 text-muted-foreground hover:text-destructive"
                        >
                          <X className="h-3 w-3" />
                        </button>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              <ConversationDispatchBanner conversationId={conversationId} />
              {reviewNotice && (
                <div className="mx-auto mb-1.5 w-full max-w-3xl px-1">
                  <div
                    role="alert"
                    className="flex items-center gap-2 rounded-lg border border-amber-500/25 bg-amber-500/[0.08] px-3 py-1.5 text-[12px] text-amber-100"
                  >
                    <span className="min-w-0 flex-1">{reviewNotice}</span>
                    <button
                      type="button"
                      onClick={() => setReviewNotice(null)}
                      className="rounded p-0.5 text-amber-200/80 hover:text-amber-50"
                      aria-label={t('view.dismiss')}
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>
              )}

              <UnconfirmedSteers
                steers={steers}
                onEdit={(steer) => {
                  setDraft((current) => joinDraft(current, steer.text))
                  setSteers((current) => current.filter((item) => item.id !== steer.id))
                  requestAnimationFrame(() => composerRef.current?.focus())
                }}
                onDismiss={(id) => setSteers((current) => current.filter((item) => item.id !== id))}
              />

              <HookNotices
                notices={hookNotices}
                onDismiss={(id) => setHookNotices((current) => current.filter((notice) => notice.id !== id))}
              />

              {failoverNotice && (
                <div className="mx-auto mb-1.5 w-full max-w-3xl px-1">
                  <div
                    role="status"
                    className="flex items-center gap-2 rounded-lg border border-sky-500/25 bg-sky-500/[0.08] px-3 py-1.5 text-[12px] text-sky-100"
                  >
                    <span className="min-w-0 flex-1">{failoverNotice}</span>
                    <button
                      type="button"
                      onClick={() => setFailoverNotice(null)}
                      className="rounded p-0.5 text-sky-200/80 hover:text-sky-50"
                      aria-label={t('messages.cancel')}
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>
              )}

              {callFailed && (
                <div className="mx-auto mb-1.5 w-full max-w-3xl px-1">
                  <div
                    role="alert"
                    className="flex items-center gap-2 rounded-lg border border-red-500/25 bg-red-500/[0.08] px-3 py-1.5 text-[12px] text-red-100"
                  >
                    <span className="min-w-0 flex-1">{t('composer.callFailed')}</span>
                    <button
                      type="button"
                      onClick={() => setCallFailed(false)}
                      className="rounded p-0.5 text-red-200/80 hover:text-red-50"
                      aria-label={t('view.dismiss')}
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>
              )}

              {modeChangeError && (
                <div className="mx-auto mb-1.5 w-full max-w-3xl px-1">
                  <div
                    role="alert"
                    className="flex items-center gap-2 rounded-lg border border-red-500/25 bg-red-500/[0.08] px-3 py-1.5 text-[12px] text-red-100"
                  >
                    <span className="min-w-0 flex-1">{modeChangeError}</span>
                    <button
                      type="button"
                      onClick={() => setModeChangeError(null)}
                      className="rounded p-0.5 text-red-200/80 hover:text-red-50"
                      aria-label={t('messages.cancel')}
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>
              )}

              {botManaged && botConversation && (
                <div className="mx-auto mb-1.5 w-full max-w-3xl px-3" data-testid="bot-manual-chat">
                  <BotManualChatControl conversation={botConversation} />
                </div>
              )}
              {checkRunning ? (
                <div className="mx-auto mb-3 w-full max-w-3xl px-4" data-testid="review-check-lock">
                  <div className="flex items-center gap-2.5 rounded-2xl border border-white/[0.12] bg-[repeating-linear-gradient(135deg,rgba(255,255,255,0.025)_0_8px,transparent_8px_16px)] px-4 py-4 text-[13px] text-foreground/85">
                    <Lock className="size-4 shrink-0 text-amber-300" />
                    <span>
                      {t(review?.target === 'plan' ? 'review.receipt.lockedPlan' : 'review.receipt.lockedCode')}
                    </span>
                  </div>
                </div>
              ) : pendingQuestion ? (
                <QuestionComposer
                  key={pendingQuestion.toolCallId}
                  questions={pendingQuestion.questions}
                  onSubmit={(answers) => api.chatQuestionRespond(pendingQuestion.toolCallId, answers)}
                  onDismiss={() => api.chatQuestionRespond(pendingQuestion.toolCallId, [])}
                />
              ) : (
                <ChatComposer
                  ref={composerRef}
                  value={draft}
                  onChange={setDraft}
                  onMentionsChange={setDraftMentions}
                  structuredAgentMentions={draftMentions}
                  streaming={streaming}
                  sendWhileStreaming={steersNow}
                  placeholder={isRoutineRun ? t('run.composerPlaceholderDone', { ns: 'routines' }) : undefined}
                  streamingPlaceholder={
                    isRoutineRun
                      ? t('run.composerPlaceholderRunning', { ns: 'routines' })
                      : steersNow
                        ? t('composer.placeholderSteer')
                        : undefined
                  }
                  disabled={keyMissing || botBlocked}
                  disabledPlaceholder={botBlocked ? t('bots.managedBy', { ns: 'ui', name: botName }) : undefined}
                  onSend={submitDraft}
                  onStop={stop}
                  attachments={attachments}
                  onAddFiles={addFiles}
                  onRemoveAttachment={removeAttachment}
                  onSearchFiles={searchFiles}
                  onOpenMention={openMention}
                  agents={subagents}
                  commands={commands}
                  onPickCommand={pickCommand}
                  onCycleMode={isMaestro ? undefined : cycleMode}
                  onCycleReasoning={canCycleReasoning ? cycleReasoning : undefined}
                  callSlot={
                    callable ? (
                      <ConversationCallButton
                        conversationId={callDestination}
                        disabled={keyMissing}
                        onFailed={setCallFailed}
                      />
                    ) : undefined
                  }
                  micSlot={
                    micSlotOverride ? (
                      micSlotOverride({ submitText: sendDictation })
                    ) : (
                      <ChatMicButton
                        onTranscribed={(t) => setDraft((d) => (d.trim() ? d.replace(/\s*$/, ' ') + t : t))}
                        onSendDictation={sendDictation}
                        disabled={keyMissing}
                      />
                    )
                  }
                  leftSlot={
                    <>
                      <ChatPlusMenu
                        conversationId={conversationId}
                        mode={mode}
                        onAddFiles={addFiles}
                        fontScale={fontScale}
                        onFontScale={setFontScale}
                        onScheduleRoutine={
                          !botManaged && !botConversation && hostSupportsRoutines && !isRoutineRun
                            ? () => {
                                void Promise.all([
                                  api.chatGetPermMode(conversationId).catch(() => 'auto' as const),
                                  api.chatGetFastMode(conversationId).catch(() => false),
                                ]).then(([initialPermMode, fastMode]) => {
                                  window.dispatchEvent(
                                    new CustomEvent('maestrly:schedule-from-chat', {
                                      detail: {
                                        sourceHostId: hostId,
                                        sourceConversationId: hostKey(hostId, conversationId),
                                        originTitle: conversationName ?? '',
                                        initialInstruction: draft,
                                        initialPermMode,
                                        initialModel:
                                          selProviderId && selModelId
                                            ? {
                                                providerId: selProviderId,
                                                modelId: selModelId,
                                                reasoning,
                                                fastMode,
                                              }
                                            : undefined,
                                        onCreated: () => {
                                          setDraft('')
                                          setDraftMentions([])
                                        },
                                      },
                                    })
                                  )
                                })
                              }
                            : undefined
                        }
                      />
                      <ChatSkillsMenu conversationId={conversationId} onChanged={reloadCommands} />
                      {isMaestro ? (
                        <MaestroControl
                          conversationId={conversationId}
                          panelHostId={maestroPanelHostId}
                          onChanged={reloadSubagents}
                          onConvertToStandard={convertMaestroToStandard}
                          convertToStandardDisabled={experienceTransitionDisabled}
                          directModelId={selModelId}
                          orchestratorSlot={
                            <>
                              {(modelMeta?.reasoning || maestrlyUltraActive) && (
                                <ChatReasoningPicker
                                  avoidOverflow
                                  value={reasoning}
                                  onChange={applyReasoning}
                                  efforts={reasoningEfforts}
                                  nativeUltraMode={modelMeta?.nativeUltraMode === true}
                                />
                              )}
                              {modelMeta?.fastModeCapability === true && (
                                <ChatFastModeToggle conversationId={conversationId} />
                              )}
                              <ChatModelChip
                                avoidOverflow
                                ref={modelChipRef}
                                conversationId={conversationId}
                                refreshToken={modelRefresh}
                                onChange={(selection) => {
                                  if (!sameContextModel(selection, selectedContextModel))
                                    setContextObservationBoundary({ conversationId, after: Date.now() })
                                  setSelProviderId(selection.providerId)
                                  setSelModelId(selection.modelId)
                                  setModelMeta(null)
                                  setModelRefresh((n) => n + 1)
                                }}
                              />
                            </>
                          }
                        />
                      ) : (
                        <>
                          <ChatModePicker
                            conversationId={conversationId}
                            mode={mode}
                            onChange={applyMode}
                            onUseMaestro={workspaceId ? convertStandardToMaestro : undefined}
                            maestroDisabled={experienceTransitionDisabled || !selModelId}
                            modelId={selModelId}
                          />
                          {(modelMeta?.reasoning || maestrlyUltraActive) && (
                            <ChatReasoningPicker
                              value={reasoning}
                              onChange={applyReasoning}
                              efforts={reasoningEfforts}
                              nativeUltraMode={modelMeta?.nativeUltraMode === true}
                            />
                          )}
                          {modelMeta?.fastModeCapability === true && (
                            <ChatFastModeToggle conversationId={conversationId} />
                          )}
                          <ChatModelChip
                            ref={modelChipRef}
                            conversationId={conversationId}
                            refreshToken={modelRefresh}
                            onChange={(selection) => {
                              if (!sameContextModel(selection, selectedContextModel))
                                setContextObservationBoundary({ conversationId, after: Date.now() })
                              setSelProviderId(selection.providerId)
                              setSelModelId(selection.modelId)
                              setModelMeta(null)
                              setModelRefresh((n) => n + 1)
                              requestAnimationFrame(() => composerRef.current?.focus())
                            }}
                          />
                          {!isRoutineRun && <PoolRoutingChip conversationId={conversationId} />}
                        </>
                      )}
                    </>
                  }
                  metaSlot={
                    <>
                      {!isMaestro && <ChatPermModePicker conversationId={conversationId} />}
                      <div className="ml-auto flex min-w-0 flex-wrap items-center justify-end gap-x-2 gap-y-1">
                        <ContextCompactionStatus progress={contextObservation.progress} />
                        <BackgroundCompactionStatus
                          key={conversationId}
                          conversationId={conversationId}
                          state={backgroundCompaction}
                        />
                        <ChatContextMeter
                          key={`${conversationId}:${selProviderId}:${selModelId}`}
                          stats={historyStats}
                          snapshot={contextObservation.snapshot}
                          meta={modelMeta}
                          metaByModel={metaByModel}
                          providerId={selProviderId}
                          modelId={selModelId}
                          onLimitChange={() => {
                            setModelRefresh((n) => n + 1)
                            refreshStats()
                          }}
                        />
                      </div>
                    </>
                  }
                />
              )}
            </div>
          </div>

          {selectedSubagentSessionId && (
            <>
              <div
                role="separator"
                aria-orientation="vertical"
                aria-label={t('subagentSession.resize')}
                tabIndex={0}
                onMouseDown={beginSubagentPaneResize}
                onKeyDown={(event) => {
                  if (event.key === 'ArrowLeft') setSubagentPaneWidth((value) => Math.min(65, value + 2))
                  if (event.key === 'ArrowRight') setSubagentPaneWidth((value) => Math.max(28, value - 2))
                }}
                className="hidden w-1 shrink-0 cursor-col-resize bg-violet-400/10 transition-colors hover:bg-violet-400/35 lg:block"
              />
              <div className="absolute inset-0 z-30 min-h-0 min-w-0 bg-[#111018] lg:relative lg:inset-auto lg:z-auto lg:h-full lg:w-[var(--subagent-pane-width)] lg:shrink-0">
                <SubagentSessionPanel
                  conversationId={conversationId}
                  sessionId={selectedSubagentSessionId}
                  sessions={subagentSessions}
                  onSelect={setSelectedSubagentSessionId}
                  onClose={() => setSelectedSubagentSessionId(null)}
                  onOpenMention={openMention}
                />
              </div>
            </>
          )}
        </div>
      </SubagentSessionsContext.Provider>
    </SubagentSessionContext.Provider>
  )
})
