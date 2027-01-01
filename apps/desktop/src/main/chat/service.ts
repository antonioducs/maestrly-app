import { MEMORY_SETTINGS_KEY, parseMemorySettings, readMemorySettings } from '../memory/settings'
import { scheduleMemoryExtraction } from '../memory/extraction/scheduler'
import { prepareTurnMemory } from '../memory/turn-memory'
import { conversationPermissionScope } from '../../shared/conversation-scope'
import { resolveConversationExecutionContext } from '../conversation-context'
import { ensureStandaloneConversationDirectory } from '../standalone-conversation-service'
import { nameStandaloneConversationFromText } from '../standalone-conversation-title'
import { autonomousPolicy } from './autonomous'
import { ChatMessageQueue } from './message-queue'
import type { VoiceInstruction, VoiceReceipt } from '../../shared/voice-chat'
import type { ActiveSteering, SteeringAnchor, SteeringCallbacks } from './active-steering'
import { resolveSteeringCutIndex } from '../../shared/steering-timeline'
import { deliverOnce, finishVoiceQueueItem, voicePending, voiceSteeringUnconsumed } from './voice-delivery'
import { isAssistantRoleConversation } from './harness/assistant-role'
export { observeVoiceQueue } from './voice-delivery'
import { MAESTRO_PLAN_GUARD_PROMPT, PLAN_GUARD_PROMPT, shouldGuardPlanSubmission } from './plan-guard'
import { emitChatHost } from './host-events'
import {
  chatSubscribersOf,
  clearAllChatSubscriptions,
  sendChatEvent,
  subscribeChatStream,
  unsubscribeChatStream,
} from './stream-subscribers'

export { subscribeChatStream, unsubscribeChatStream } from './stream-subscribers'
import { remoteChatPolicy } from './remote-policy'
import {
  clearHumanTurnOrigin,
  currentHumanTurnOrigin,
  isHostTurnAdmission,
  isHumanTurnAdmission,
  recordHostTurnOrigin,
  recordHumanTurnOrigin,
} from './conversation-dispatch-authorization'
import { clearLinkedTurnOrigin, recordLinkedTurnOrigin } from './conversation-link-authorization'
import {
  clearMaestroWorkerTurn,
  currentMaestroWorkerTurn,
  hasActiveMaestroWorkerTurn,
  recordMaestroWorkerTurn,
} from './maestro-worker-turn'
import {
  clearMaestroOrchestratorTurn,
  currentMaestroOrchestratorTurn,
  type MaestroTurnSpace,
  maestroTurnCarry,
  recordMaestroOrchestratorTurn,
  type MaestroOrchestratorTurn,
  type MaestroTurnCarry,
} from './maestro-orchestrator-turn'
import {
  notifyMaestroDecisionsChanged,
  recordMaestroDecisionAnswer,
  settleMaestroDecisionsBeforeCut,
  withdrawMaestroDecisions,
} from './maestro-decisions'
import {
  getMaestroDecision,
  listUndeliveredMaestroAnswers,
  markMaestroAnswersDelivered,
} from '../store/maestro-decisions'
import { backstageDeliveryFor } from './maestro-backstage'
import { finalTurnText, isBackstageMessage, isPersonNote } from '../../shared/maestro-backstage'
import {
  parseMaestroDecisionCallId,
  maestroDecisionAnswerFrom,
  renderMaestroDecisionAnswers,
  type ChatDecisionAnswer,
  type MaestroDecisionAnswerResult,
} from '../../shared/maestro-decisions'
import { assistantActionBudget } from '../assistant/action-budget'
import type { ConversationDispatchSettings } from '../../shared/conversation-dispatch'
import { admitMaestroReturns } from '../store/maestro-queue'
import type {
  ConversationPeerMessageKind,
  ConversationTurnResultStatus,
  MaestroReturnOrigin,
} from '../../shared/conversation-link'
import {
  assertBotTurnAdmission,
  botBlocksManualSend,
  botSharesConversation,
  pauseBotForHuman,
  type BotTurnAdmission,
} from '../bot/control'
/**
 * BYOK chat service in main: registers `chat:*` IPC channels, orchestrates the runner per conversation,
 * forwards permission broker events to the renderer, and maintains conversation status (working/ready).
 *
 * Streaming by ID (like `pty:data:<id>`): turn events on `chat:delta:<convId>`, permissions on
 * `chat:permission:<convId>`. API keys NEVER cross into the renderer (only presence + mode).
 */
import type { IpcMainInvokeEvent, IpcMainEvent, WebContents } from 'electron'
import { app, net, shell, systemPreferences } from 'electron'
import { ensureRuntimeAsset } from '../runtime-assets/app-service'
import {
  addProvider,
  addSubscriptionAccount,
  CODEX_SUBSCRIPTION_PROVIDER_ID,
  CODEX_SUBSCRIPTION_PROVIDER,
  CLAUDE_SUBSCRIPTION_PROVIDER,
  getProvider,
  getProviderKind,
  getSubscriptionAccount,
  isClaudeSubscriptionProvider,
  isCursorSubscriptionProvider,
  isAntigravitySubscriptionProvider,
  isCodexSubscriptionProvider,
  isGitHubCopilotSubscriptionProvider,
  isGrokSubscriptionProvider,
  isManagedProvider,
  isSubscriptionProvider,
  listAvailableChatProviders,
  PROVIDER_PRESETS,
  removeProvider,
  removeSubscriptionAccount,
  renameSubscriptionAccount,
  subscriptionAccountId,
  subscriptionProviderIdFor,
  updateProvider,
} from './catalog'
import {
  freezeFailoverChain,
  CodexEphemeralAttemptTimeoutError,
  getSubscriptionFailoverRouter,
  listCodexEphemeralAttempts,
  migrateFailoverRoutesToAccountPools,
  resetCodexRateLimitBinding,
  resolveCodexRuntimeTarget,
  runCodexEphemeralWithFailover,
  setCodexEphemeralAttemptOwner,
  SUPPORTED_FAILOVER_KINDS,
  type CodexRuntimeTarget,
} from './subscription-failover'
import {
  accountPoolInfos,
  accountPoolSuccessors,
  advanceAccountPoolsAfterExhaustion,
  isAccountPoolMember,
  removeAccountFromAccountPools,
  resolveAccountPoolProviderId,
  rotateToActive,
  routerAccountPoolHealth,
  setAccountPool,
} from './subscription-failover/account-pool'
import { onSubscriptionAccountExhausted } from './subscription-failover/router'
import { resolveClaudeRuntimeTarget, type ClaudeRuntimeTarget } from './subscription-failover/claude-adapter'
import { listClaudeAttempts, setClaudeAttemptOwner } from './subscription-failover/claude-attempts'
import { runClaudeEphemeralWithFailover } from './subscription-failover/claude-ephemeral'
import {
  getModelFallbackConfig,
  removeProviderFromModelFallback,
  setModelFallbackConfig,
} from './model-fallback/config'
import type { ModelFailureReason } from './model-fallback/error-classifier'
import { holdStrictModelSelection, runHelperWithModelFallback } from './model-fallback/run-with-fallback'
import { runOneShotTextOn } from './one-shot-text'
import {
  admitRootCandidate,
  beginRootModelFallback,
  continuationAfterFailure,
  fallbackAxes,
  fallbackSelectionOverride,
  MODEL_FALLBACK_CONTINUE_PROMPT,
  nextAfterAdmissionFailure,
  settleRootModelFallback,
  shouldRetryInPlaceFor,
  startedOffPrimaryEvent,
  transitionEvent as modelFallbackTransitionEvent,
  type FallbackContinuation,
  type RootModelFallbackState,
} from './model-fallback/turn-fallback'
import {
  forgetLearnedContextWindow,
  learnContextLimitFromError,
  learnContextLimitFromFailureText,
  resolveProviderContextWindow,
} from './context-window-discovery'
import { recordModelCallUsage } from './usage-diagnostics'
import { apiKeyStorageMode, clearApiKey, hasApiKey, setApiKey } from './credentials'
import { currentApiKeyCheck, fetchModels, fetchModelWindow, invalidateModels } from './models'
import { getContextLimit, setContextLimit, resolveContextWindow } from './context-limits'
import { limitConversationContextWindow } from './conversation-context-limit'
import {
  addMcpServer,
  disposeMcpRuntime,
  listRuntimeMcpServers,
  removeMcpServer,
  updateMcpServer,
  type McpServer,
  type UserMcpServer,
} from './mcp'
import { activeMcpOAuthAccounts, mcpOAuthField } from './mcp-oauth'
import {
  invalidateProvider,
  resolveLanguageModel,
  resolveChatModel,
  resolveChatHarnessMetadata,
  ChatConfigError,
} from './provider'
import { isHarnessReasoningReset } from '../../shared/harness'
import { isOpenAIHarnessActive } from './harness/adapters/responses'
import { harnessFor, resolveHarnessContract } from './harness/execution'
import { captureHarnessFlags } from './harness/flags'
import { harnessCompactionSystem } from './harness/host-contracts'
import { createHarnessSnapshot, snapshotAllowsResume } from './harness/compatibility'
import { offeredReasoningEfforts } from './harness/policies'
import type { ResolvedHarness } from './harness/types'
import {
  PermissionBroker,
  AUTO_RULESET,
  BYOK_DEFAULT_RULESET,
  BOT_MEMORY_WRITE_RULES,
  BOT_DESKTOP_READ_RULES,
  BOT_RUNNER_READ_RULES,
  BOT_SKILL_READ_RULES,
  YOLO_RULESET,
  type PermissionRequest,
  type Ruleset,
} from './permission'
import { applyFastModeServiceTier, normalizeAiUsage, runChat, type NormalizedAiUsage } from './runner'
import {
  deleteAllManagedCodexThreads,
  deleteCodexThreadForConversation,
  deleteManagedCodexThread,
  getCodexSubscriptionManager,
  listCodexSubscriptionManagers,
  getCodexThreadBinding,
  retryManagedCodexThreadCleanup,
  runCodexSubscriptionChat,
  type CodexActiveTurnControlPort,
  type CodexStatusOptions,
  type CodexSubscriptionStatus,
} from './codex-subscription'
import { resolveCodexContextWindow } from './codex-subscription/context-window'
import {
  deleteAllManagedGitHubCopilotSessions,
  deleteGitHubCopilotSessionForConversation,
  getGitHubCopilotSessionBinding,
  getGitHubCopilotSubscriptionManager,
  listGitHubCopilotSubscriptionManagers,
  githubCopilotErrorMessage,
  retryManagedGitHubCopilotSessionCleanup,
  runGitHubCopilotChat,
  type GitHubCopilotAccountIdentity,
  type GitHubCopilotPublicError,
  type GitHubCopilotSubscriptionManager,
  type GitHubCopilotSubscriptionStatus,
} from './github-copilot'
import { GITHUB_COPILOT_SERIALIZABLE_EFFORTS } from './github-copilot/runner'
import {
  claudeSubscriptionErrorMessage,
  deleteAllManagedClaudeSessions,
  deleteClaudeSessionForConversation,
  getClaudeSessionBinding,
  getClaudeSubscriptionManager,
  listClaudeSubscriptionManagers,
  inspectClaudeSessionCompatibility,
  retryManagedClaudeSessionCleanupOnce,
  runClaudeChat,
  type ClaudeSubscriptionAccountIdentity,
  type ClaudeSubscriptionStatus,
} from './claude-agent-sdk'
import {
  disposeGrokSubscriptionManager,
  getGrokSubscriptionManager,
  listGrokSubscriptionManagers,
  grokSubscriptionErrorMessage,
  type GrokAccountIdentity,
  type GrokLoginMethod,
  type GrokSubscriptionStatus,
} from './grok-subscription'
import {
  buildCursorHarnessContext,
  CURSOR_HARNESS_PROFILE,
  getCursorAgentBinding,
  hashCursorHarnessEnvelope,
  hashCursorToolSignature,
  isCursorAgentBindingCompatible,
  cursorModelSelectionsEqual,
  deleteAllManagedCursorAgents,
  deleteCursorAgentForConversation,
  disposeCursorSubscriptionManagers,
  drainCursorAgentCleanup,
  getCursorSubscriptionManager,
  listCursorSubscriptionManagers,
  resetCursorSubscriptionAccount,
  runCursorSubscriptionChat,
  summarizeWithCursorRuntime,
  type CursorSubscriptionAccountIdentity,
} from './cursor-subscription'
import { cursorSdkErrorMessage } from './cursor-sdk/errors'
import {
  cursorProviderContextWindow,
  cursorPublishedUsagePricing,
  cursorReasoningEfforts,
  findCursorFastParameter,
  pickFastOnValue,
} from './cursor-sdk/models'
import { isCursorSdkPlatformSupported } from './cursor-sdk/platform'
import { CursorServiceAuth } from './cursor-subscription/service-auth'
import { abortCursorAccountRuns } from './cursor-subscription/account-runs'
import {
  antigravityErrorMessage,
  antigravityModelEfforts,
  antigravityModelMeta,
  antigravityRuntimeOverrideDir,
  antigravitySummaryChunkBytes,
  clearAntigravitySessionBindings,
  closeAntigravityHostMcpServer,
  deleteAntigravitySessionForConversation,
  disposeAllAntigravitySubscriptionManagers,
  disposeAntigravitySubscriptionManager,
  getAntigravitySessionBinding,
  getAntigravitySubscriptionManager,
  listAntigravitySubscriptionManagers,
  resolveAntigravityReportedOccupancy,
  runAntigravitySubscriptionChat,
  summarizeWithAntigravityRuntime,
  type AntigravityAccountIdentity,
} from './antigravity-subscription'
import { AntigravityServiceAuth } from './antigravity-subscription/service-auth'
import { grokReasoningMeta } from './grok-subscription/models'
import { finalTurnCompletion } from './turn-status'
import { QuestionBroker } from './question-broker'
import { activeChatContext, latestApprovedPlan, renderTranscript, summaryWithApprovedPlan } from './message'
import { summaryWithPlans, summaryWithoutPlans } from './plans/context'
import { listConversationPlans, recordApprovedPlan } from './plans/store'
import { summaryWithLoadedSkills } from './compaction-skills'
import { createContextProgressPublisher } from './context-progress'
import { CODEX_TRANSFER_MAX_CHARACTERS, codexTransferCharacters } from './native-transfer'
import { redactClaudeCredentials } from './claude-agent-sdk/errors'
import { startClaudeDesktopLogin, type ClaudeDesktopLogin } from './claude-agent-sdk/desktop-login'
import { redactTokens } from '../pii-scrub'
import { conversationBrief } from './review/conversation-brief'
import {
  buildAgentMentionParts,
  findAgentMentions,
  type StructuredAgentMentionDraft,
} from '../../shared/chat-agent-mentions'
import {
  parseReviewerPreference,
  parseReviewModelChoice,
  type ChatReviewReport,
  type ReviewerPreference,
  type ReviewJobInfo,
  type ReviewModelChoice,
  type ReviewModelInfo,
  type ReviewReviewerOptions,
} from '../../shared/review'
import { executeSubagent } from './subagent-executor'
import { resolveParentSubagentExecutionProfile, setTurnAccountPoolLookup } from './subagent-execution-profile'
import { createReviewService, REVIEWER_AGENT, type ReviewService, type ReviewSpend } from './review/service'
import { reviewReportMarkdown, reviewReportPart } from './review/report'
import { listEffectiveAgents } from './virtual-subagents'
import {
  chatHistoryStats,
  clearChatMessages,
  deleteChatMessage,
  deleteChatMessagesFrom,
  hasBackstageAfter,
  toPublicChatMessage,
  listChatMessagesPage,
  setMergedTasks,
  findAttachmentImagePart,
  findAttachmentMediaPart,
  findAttachmentPdfPart,
  findGeneratedImagePart,
  getChatMessage,
  getMessageSeq,
  getChatMessagesWithSeq,
  hasChatToolImageOwner,
  lastConversationContextMessage,
  listConversationContextMessages,
  listActiveConversationContextMessages,
  hasConversationContextMessages,
  listExecutionContextMessages,
  listInterruptedTurnAssistantMessages,
  listPublicChatMessagesPage,
  listUndeliveredReviewReports,
  recordChatUsageAttempt,
  reconcileInterruptedExecutionMessages,
  reconcileInterruptedTurnMessages,
  searchChatMessages,
  toPublicChatHistoryStats,
  updateChatMessageParts,
  upsertChatMessage,
  type StoredChatHistoryStats,
  type StoredChatMessage,
} from './chat-store'
import { readGeneratedImage } from './generated-images'
import {
  decodeLegacyAttachmentData,
  deleteAttachmentImages,
  materializeMediaPreview,
  materializePdfPreview,
  readAttachmentImage,
  preserveResendAttachments,
} from './attachment-artifacts'
import { AttachmentAdmissionError, admitChatAttachments } from './attachment-admission'
import {
  clearEphemeralToolMedia,
  disposeEphemeralToolImages,
  getEphemeralToolImage,
  getEphemeralToolImageCacheSnapshot,
  getEphemeralToolMediaCacheSnapshot,
} from './tool-output'
import { onSubagentSessionChanged } from './subagent-session'
import {
  findSubagentSession,
  getSubagentSession,
  getSubagentTranscriptPage,
  listSubagentSessions,
  markInterruptedSubagentSessions,
} from './subagent-session-store'
import { registerPerformanceCache } from '../performance/metrics'
import { builtinToolNamesForMode } from './tools'
import {
  GENERATE_IMAGE_TOOL_NAME,
  generateImageToolEnabled,
  getImageGenProvider,
  imageGenEnabledFor,
  IMAGE_GEN_FLAG,
  setImageGenProvider,
} from './image-gen'
import { isImageGenProvider } from '../../shared/image-generation'
import { GENERATED_INTERFACES_FLAG, generatedInterfacesEnabled } from './generated-interfaces'
import { beginTurnSnapshot, type TurnSnapshotHandle } from '../turn-snapshots/lifecycle'
import {
  clearWebSearchKey,
  getWebSearchProvider,
  setWebSearchKey,
  setWebSearchProvider,
  webSearchKeysPresent,
} from './web-search/settings'
import { isWebSearchKeyProvider, isWebSearchProvider } from '../../shared/web-search'
import { supportsChatToolImages } from './tool-capabilities'
import {
  getAppFlag,
  getAppSetting,
  getConversation,
  getConvUiPrefs,
  getHiddenChatModels,
  getLocale,
  patchConvUiPrefs,
  setAppFlag,
  setAppSetting,
  setHiddenChatModels,
  transaction,
  updateConversationExperience,
  updateConversationStatus,
} from '../store'
import { incompleteMigrationForConversation } from '../conversation-migration/store'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { generateText } from 'ai'
import type { ModelInfo as GitHubCopilotModelInfo } from '@github/copilot-sdk'
import type { ModelInfo as ClaudeModelInfo } from '@anthropic-ai/claude-agent-sdk'
import { searchFiles } from './file-search'
import { listUserPrompts, addUserPrompt, updateUserPrompt, removeUserPrompt, listProjectCommands } from './commands'
import {
  createSkill,
  parseSkillInvocation,
  removeSkillDir,
  renderSkillContext,
  writeSkillFromPrompt,
  type ChatSkillScope,
} from './skills'
import {
  createSkillGroup,
  conversationCwd,
  effectiveSkills,
  findEffectiveSkill,
  listSkillGroups,
  listSkillInfos,
  listSkillsState,
  readSkillDetail,
  removeSkillGroup,
  resetConversationSkillOverrides,
  setConversationSkillSelection,
  setConversationSkillOverride,
  setSkillEnabledGlobal,
  updateSkillGroup,
} from './skill-state'
import { forgetInstalledSkill, installSkillFromSlug, searchSkillLibrary } from './skills-registry'
import { authorizeEnvironmentSkill, revokeEnvironmentSkill } from './environment-skill-registry'
import { buildProjectContext } from './project-context'
import { releasePlanRevision, getPending as getPendingPlan } from '../plan-broker'
import {
  catalogProviderForBaseURL,
  filterChatModels,
  filterChatModelsSnapshot,
  getClaudeHarnessModelMeta,
  getModelMeta,
  getProviderModelMeta,
} from './model-meta'
import { rememberChatSelection, rememberStandaloneChatMode, rememberedChatSelection } from './new-chat-defaults'
import { currentAsrSupport, warmAsr } from '../asr-service'
import { asrLanguage } from '../../shared/asr'
import { checkDictationKey } from '@maestrly/bot-fleet-protocol'
import { isDictationApiProvider, isDictationEngine } from '../../shared/dictation'
import { transcribeDictation } from '../dictation/transcribe'
import {
  clearDictationKey,
  dictationConfig,
  getDictationEngine,
  setDictationEngine,
  setDictationKey,
} from '../dictation/settings'
import {
  applyChatEvent,
  buildProviderOptions,
  buildProviderOptionsForSentEffort,
  contextOccupancy,
  CUT_FINISH_REASONS,
  DEFAULT_REASONING_EFFORTS,
  hasUsagePricing,
  isChatSubscriptionProviderKind,
  isActiveAccountProviderId,
  isPortableExecutionProviderId,
  isMaestrlyUltraEffort,
  resolveFrozenSentEffort,
  resolveUltraEffort,
} from '../../shared/chat'
import { responseDurationMs } from '../../shared/response-duration'
import type {
  ChatAttachmentInput,
  ChatConfig,
  ChatConvTools,
  ChatConvToolsPatch,
  ChatMessage,
  ChatModelMeta,
  ChatModelRef,
  ChatPermissionEvent,
  ChatProviderInfo,
  ChatProviderKind,
  ChatRoutineRunMeta,
  ChatRuntimeState,
  ChatStreamEvent,
  ChatSubscriptionAuthStatus,
  ChatSubscriptionProviderKind,
  ChatSubscriptionAccountPoolInfo,
  ChatSubscriptionAccountPoolKind,
  ChatSubscriptionAccountPoolPatch,
  ChatSkillSelection,
  CodexSubscriptionAuthStatus,
  FrozenChatSelection,
  FrozenFailoverAccount,
  InternalTurnHandle,
  InternalTurnOutcome,
  McpServerInfo,
  MessagePart,
  ChatSubscriptionFailoverEvent,
} from '../../shared/chat'
import type { ConversationStatus } from '../store'
import {
  resolveChatBehavior,
  type ChatBehavior,
  type MaestroToStandardResult,
  type StandardToMaestroResult,
} from '../../shared/conversation-experience'
import type {
  ChatAttachmentMediaFileResult,
  ChatAttachmentPdfFileResult,
  ChatMode,
  ChatOpenAttachmentResult,
  ChatPermissionRequest,
  PendingChatQuestion,
  PermissionReply,
} from '../../shared/chat'
import type { ConvUiPrefs } from '../../shared/conversation'
import { isChatMode, normalizeChatMode } from '../../shared/chat-mode'
import type { MaestroOrchestratorProfileV1, MaestroTurnSnapshotV1, PoolRoutingTurn } from '../../shared/maestro'
import { tFor, tMain } from '../i18n'
import { getMainWebContents, sendToConversation } from '../window-ipc'
import { isRemoteMain, isRemoteUiTarget, sendToRemoteMains } from '../remote-ui-targets'
import { registerSubagentProfileIpc } from './subagent-profile-ipc'
import { registerMaestroIpc } from './maestro-ipc'
import { maestroSwarmStatePart, notifyMaestroSwarmChanged, reconcileSwarmMerges } from './maestro-swarm'
import { createMaestroSwarmGit } from './maestro-swarm-git'
import { registerMaestroConfiguratorIpc } from './maestro-configurator-ipc'
import { maestroConfiguratorService } from './maestro-configurator'
import { freezeMaestroTurn } from './maestro-config'
import { freezePoolRoutingTurn, registerPoolRoutingIpc } from './pool-routing'
import { canReplayOpenAIInferenceState, getOpenAIInferenceState } from './openai/inference-store'
import { cwdLeaseOwner, tryAcquireCwdActivity } from '../cwd-activity-coordinator'
import {
  estimateNativeSeedContextTokens,
  estimatePortableContextTokens,
  estimatePortablePartsTokens,
  estimateTextTokens,
  portableContextLoad,
  portableContextReserveTokens,
  preflightContextLoad,
  summarizePortableTranscript,
  type PortableSummaryProgress,
  type PortableSummaryCheckpoint,
  type PortableSummaryResult,
} from './portable-context'
import { chatDiag } from './diag-log'
import { getCompactionFocus, getCompactionSummarizer } from './compaction-summarizer'
import {
  auditCompactionSummary,
  COMPACTION_SYSTEM_PROMPT,
  compactionSummaryTargetTokens,
  compactionTargetInstruction,
} from './compaction/summary-prompt'
import { isBotMode } from '../fleet/instance/config'
import { isAppToolGroup, sanitizeAppToolGroupPatch } from '../../shared/app-tool-groups'
import {
  globalAppToolGroups,
  globalAppToolsEnabled,
  resolveAppToolAccess,
  setGlobalAppToolGroup,
  setGlobalAppToolsEnabled,
} from './app-tool-access'
import { invalidateUnifiedUsageCache } from '../usage/usage-service'
import { registerSubscriptionUsageIpc } from './subscription-usage-ipc'
import {
  summarizeWithClaudeRuntime,
  summarizeWithCodexRuntime,
  summarizeWithGitHubCopilotRuntime,
  type IsolatedSummaryResult,
} from './portable-summarizer'
import * as portableSummarizer from './portable-summarizer'
import {
  describeConversationImages,
  getImageInterpreter,
  hasImagesToDescribe,
  setImageInterpreter,
} from './image-interpreter'
import { describeConversationMedia, hasMediaToDescribe } from './media-interpreter'
import { antigravitySupportsNativeAudio, antigravitySupportsNativeVideo } from './antigravity-subscription/models'
import { codexModelSupportsAudio, codexVideoCandidate } from './codex-subscription/protocol'
import {
  previewPreparedActivation,
  commitPreparedActivation,
  previewPositionalCompaction,
  commitPositionalCompaction,
  commitToolPruning,
  type PreparedMarker,
} from './background-compaction/activation'
import { applyToolPruning, planToolPruning, protectedRecentMessageIds } from './compaction/tool-pruning'
import type { LiveSummarizer } from './compaction/live-summary'
import { COMPACTION_OVERFLOW_LADDER, isContextOverflowError } from './compaction/overflow'
import { fallbackCompactionSummary } from './compaction/fallback-summary'
import {
  automaticCompactionSuspended,
  compactionBreakerKey,
  recordAutomaticCompaction,
  resetCompactionBreaker,
} from './compaction/breaker'
import {
  compactionTailBudget,
  historyAfterCut,
  historyEndCut,
  historyThroughCut,
  selectCompactionCut,
  summaryWithoutApprovedPlan,
  summaryWithTurnRequest,
  turnRequestBeforeCut,
} from './compaction/cut-point'
import { validateSubagentProfileEffort, validateSubagentProfileFastMode } from '../../shared/subagent-profile-effort'
import type { BackgroundCompactionConfig, BackgroundCompactionStatus } from '../../shared/background-compaction'
import {
  backgroundCompactionConfigIdentity,
  ChatBackgroundCompactionCoordinator,
  parseBackgroundCompactionConfig,
} from './background-compaction'
import type { BackgroundCompactionAttemptHandle, BackgroundCompactionCandidate } from './background-compaction/types'
import {
  hasHookEvent,
  hookContextPart,
  hookSessionBoundary,
  hooksActive,
  MAX_STOP_HOOK_CONTINUATIONS,
  removeHookTranscript,
  runnerHookContext,
  runSessionStart,
  runStop,
  runUserPromptSubmit,
  sessionStartSource,
  shouldContinueAfterStop,
  stopHookPrompt,
} from './plugin-hooks'

type SafeSend = (channel: string, payload: unknown) => void

async function ensurePackagedProviderAsset(
  id: 'codex-runtime' | 'github-copilot-runtime',
  signal?: AbortSignal
): Promise<void> {
  if (app.isPackaged) await ensureRuntimeAsset(id, signal)
}

/** Antigravity has no bundled or PATH fallback: development also installs the managed asset unless overridden. */
async function ensureAntigravityRuntimeAsset(signal?: AbortSignal): Promise<void> {
  if (!antigravityRuntimeOverrideDir()) await ensureRuntimeAsset('antigravity-acp-runtime', signal)
}

const extractIsolatedSummaryAttemptUsage = (value: unknown): NormalizedAiUsage | undefined => {
  try {
    return portableSummarizer.isolatedSummaryAttemptUsage?.(value)
  } catch {
    return undefined
  }
}

const mergeIsolatedSummaryAttemptUsage = (
  result: IsolatedSummaryResult,
  failedAttemptUsage: NormalizedAiUsage
): IsolatedSummaryResult => {
  try {
    const merge = portableSummarizer.mergeIsolatedSummaryUsage
    if (merge) return merge(result, failedAttemptUsage)
  } catch {
    // Older test doubles may not expose the optional helper exports.
  }
  return {
    ...result,
    usage: {
      input: (result.usage?.input ?? 0) + failedAttemptUsage.input,
      output: (result.usage?.output ?? 0) + failedAttemptUsage.output,
      cacheRead: (result.usage?.cacheRead ?? 0) + failedAttemptUsage.cacheRead,
      cacheCreate: (result.usage?.cacheCreate ?? 0) + failedAttemptUsage.cacheCreate,
      totalInput: (result.usage?.totalInput ?? 0) + failedAttemptUsage.totalInput,
    },
  }
}

interface ActiveRun {
  controller: AbortController
  send: SafeSend
  /** Admitted for a bot command; a shared chat may otherwise be running what the person sent. */
  botTurn?: boolean
  /** Assistant message ID for the current turn (captured at message-start). */
  messageId: string
  /** LOGICAL conversation selection (compat / patchConv / messages). */
  providerId: string
  /** Active-account selection this turn runs for; absent when it runs on an individual account. */
  accountPoolProviderId?: string
  /** Physical account in use (failover); absent = unresolved / same as logical. */
  effectiveProviderId?: string
  /** Reference count of physical accounts with active work in this run (root + children). */
  activeSubscriptionProviders: Map<string, number>
  /** ChatGPT identity generation captured at admission; account changes revoke persistence. */
  codexAccountEpoch?: number
  /** Official thread created/resumed in this run; exists before the persisted binding. */
  codexThreadId?: string
  /** Physical provider owning this run's Codex thread. */
  codexThreadProviderId?: string
  /** Physical accountId owning the thread (null = default account). */
  codexThreadAccountId?: string | null
  /** Teardown/new account revokes the running thread, including ephemeral threads. */
  allowCodexThreadLifecycle: boolean
  /** Teardown/new account revokes the runner's right to resurrect a binding on late completion. */
  allowCodexPersistence: boolean
  /** GitHub/Copilot identity captured at admission; token changes revoke the session. */
  githubCopilotIdentity?: GitHubCopilotAccountIdentity
  githubCopilotSessionId?: string
  allowGitHubCopilotPersistence: boolean
  /** Claude identity captured at admission; account changes/logout revoke the native session. */
  claudeIdentity?: ClaudeSubscriptionAccountIdentity
  claudeSessionId?: string
  claudeSessionProviderId?: string
  claudeSessionAccountId?: string | null
  allowClaudePersistence: boolean
  /** Grok identity captured at admission; account changes/logout abort the turn (generic runner). */
  grokIdentity?: GrokAccountIdentity
  cursorIdentity?: CursorSubscriptionAccountIdentity
  allowCursorPersistence: boolean
  /** Google AI identity captured at admission; account changes/logout revoke the ACP session. */
  antigravityIdentity?: AntigravityAccountIdentity
  allowAntigravityPersistence: boolean
  done: Promise<void>
  settleDone: () => void
  /** Structured terminal outcome (internal automated turn API). Resolves ONCE. */
  outcome: Promise<InternalTurnOutcome>
  settleOutcome: (outcome: InternalTurnOutcome) => void
  activeHarnessProfile: import('../../shared/chat').ChatActiveHarnessProfile | null
  midTurnSteering: boolean
  liveReasoningUpdate: boolean
  liveReasoningEfforts: readonly string[]
  liveReasoningReset: boolean
  codexTurnControl?: CodexActiveTurnControlPort
  steering?: ActiveSteering
  steeringMode?: ChatBehavior
  steeringPermission?: ReturnType<typeof permModeFor>
  steeringInFlight?: string
  /** Only a directly spoken instruction can be recovered as a voice draft. */
  acceptedSteering: Map<string, VoiceInstruction | null>
  consumedSteeringIds: Set<string>
  consumedSteeringAnchors: Map<string, SteeringAnchor>
  failedSteeringMessageIds: Set<string>
}

interface PendingConversationOperation {
  token: symbol
  /** LOGICAL selection (conversation). */
  providerId: string | null
  /** Admitted/resolved physical account; logout/reset target it, not just the logical account. */
  effectiveProviderId?: string
  /** Render-only admission input; never part of persisted/model context before admission. */
  pendingMessage?: ChatMessage
  compacting?: boolean
  controller: AbortController
  done: Promise<void>
  settleDone: () => void
}

function acquireActiveProvider(run: ActiveRun, providerId: string): void {
  const current = run.activeSubscriptionProviders.get(providerId) ?? 0
  run.activeSubscriptionProviders.set(providerId, current + 1)
}

function releaseActiveProvider(run: ActiveRun, providerId: string): void {
  const current = run.activeSubscriptionProviders.get(providerId) ?? 0
  if (current <= 1) run.activeSubscriptionProviders.delete(providerId)
  else run.activeSubscriptionProviders.set(providerId, current - 1)
}

function runUsesPhysicalProvider(run: ActiveRun, providerId: string): boolean {
  return (
    (run.activeSubscriptionProviders.get(providerId) ?? 0) > 0 ||
    run.effectiveProviderId === providerId ||
    run.codexThreadProviderId === providerId ||
    run.claudeSessionProviderId === providerId
  )
}

function physicalAccountId(run: ActiveRun): string | null {
  // undefined = not yet known; null = physical default account (do not fall back to the logical provider).
  if (run.claudeSessionAccountId !== undefined) return run.claudeSessionAccountId
  if (run.codexThreadAccountId !== undefined) return run.codexThreadAccountId
  if (run.effectiveProviderId) return subscriptionAccountId(run.effectiveProviderId)
  return subscriptionAccountId(run.providerId)
}

function pendingPhysicalProviderId(operation: PendingConversationOperation): string | null {
  return operation.effectiveProviderId ?? operation.providerId
}

const CODEX_EPHEMERAL_TEARDOWN_TIMEOUT_MS = 1_000

function abortPendingCodexHelperOperations(
  providerId: string,
  excludeOperations: ReadonlySet<PendingConversationOperation> = new Set()
): PendingConversationOperation[] {
  const aborted = new Set<PendingConversationOperation>()
  for (const attempt of listCodexEphemeralAttempts()) {
    if (attempt.providerId !== providerId) continue
    const operation = attempt.conversationId ? pendingConversationOperations.get(attempt.conversationId) : undefined
    if (operation && excludeOperations.has(operation)) continue
    attempt.abort(new Error('Codex account changed'))
    if (operation) aborted.add(operation)
  }
  return [...aborted]
}

function abortAllCodexEphemeralAttempts(
  excludeOperations: ReadonlySet<PendingConversationOperation> = new Set()
): void {
  for (const attempt of listCodexEphemeralAttempts()) {
    const operation = attempt.conversationId ? pendingConversationOperations.get(attempt.conversationId) : undefined
    if (operation && excludeOperations.has(operation)) continue
    attempt.abort(new Error('Chat service is shutting down'))
  }
}

async function waitForCodexEphemeralAttempts(
  providerId: string,
  additionalDone: readonly Promise<void>[] = []
): Promise<void> {
  await waitForEphemeralAttempts(
    () => [
      ...listCodexEphemeralAttempts().filter((attempt) => attempt.providerId === providerId),
      ...additionalDone.map((done) => ({ done })),
    ],
    `provider ${providerId}`
  )
}

async function waitForAllCodexEphemeralAttemptsBestEffort(
  additionalDone: readonly Promise<void>[] = []
): Promise<void> {
  try {
    await waitForEphemeralAttempts(
      () => [...listCodexEphemeralAttempts(), ...additionalDone.map((done) => ({ done }))],
      'all providers'
    )
  } catch (error) {
    console.warn('[chat] continuing shutdown with Codex ephemeral attempts still in flight:', error)
  }
}

async function waitForEphemeralAttempts(
  snapshot: () => readonly (object & { done: Promise<void> })[],
  scope: string
): Promise<void> {
  const deadline = Date.now() + CODEX_EPHEMERAL_TEARDOWN_TIMEOUT_MS
  while (true) {
    const attempts = snapshot()
    if (attempts.length === 0) return
    const remaining = deadline - Date.now()
    if (remaining <= 0) {
      const error = new CodexEphemeralAttemptTimeoutError(scope)
      console.warn(`[chat] ${error.message}`)
      throw error
    }
    let timer: NodeJS.Timeout | undefined
    const timedOut = new Promise<false>((resolve) => {
      timer = setTimeout(() => resolve(false), remaining)
    })
    const settled = Promise.allSettled(attempts.map((attempt) => attempt.done)).then(() => true as const)
    const finished = await Promise.race([settled, timedOut])
    if (timer) clearTimeout(timer)
    if (!finished) {
      const error = new CodexEphemeralAttemptTimeoutError(scope)
      console.warn(`[chat] ${error.message}`)
      throw error
    }
  }
}

export interface ChatIpcDeps {
  handle?: ChatIpcDeps['mhandle']
  mhandle: (channel: string, fn: (event: IpcMainInvokeEvent, ...args: any[]) => unknown) => void
  mon: (channel: string, fn: (event: IpcMainEvent, ...args: any[]) => void) => void
  emitStatus: (
    conversationId: string,
    status: ConversationStatus,
    /** `quiet`: the transition asks nothing of the person, so nothing marks, sounds or notifies it. */
    opts?: { silent?: boolean; maestroWorker?: boolean; quiet?: boolean }
  ) => void
}

const active = new Map<string, ActiveRun>()
setTurnAccountPoolLookup((conversationId) => active.get(conversationId))

/** Chat turns running now: a host reports itself busy while there are any, and its scheduled update waits. */
export const activeChatRunCount = (): number => active.size
const pendingConversationOperations = new Map<string, PendingConversationOperation>()
const chatMessageQueue = new ChatMessageQueue(finishVoiceQueueItem)
// While awaiting a steering receipt, later arrivals queue behind this instruction.
const routingVoice = new Map<string, AbortController>()
const drainingMessageQueue = new Set<string>()

function publishChatQueue(conversationId: string): void {
  sendToConversation(conversationId, `chat:queue:${conversationId}`, chatMessageQueue.list(conversationId))
}

function queueDrainWebContents(conversationId: string): WebContents {
  const subscribers = chatSubscribersOf(conversationId)
  const local = subscribers.find((sub) => !isRemoteUiTarget(sub) && !sub.isDestroyed())
  if (local) return local
  const main = getMainWebContents()
  if (main && !main.isDestroyed()) return main
  const remote = subscribers.find((sub) => !sub.isDestroyed())
  if (remote) return remote
  return { isDestroyed: () => true, send: () => undefined } as unknown as WebContents
}

/**
 * Conversations whose answers to pinned decisions could not start a turn of their own (no model, a hook refused them).
 * They stay recorded and go with the person's next message, instead of failing again after every turn.
 */
const heldDecisionAnswers = new Set<string>()

/** Answers to pinned Maestro decisions ready to start a turn. */
export function hasDeliverableMaestroAnswers(conversationId: string): boolean {
  return (
    !heldDecisionAnswers.has(conversationId) &&
    getConversation(conversationId)?.experience === 'maestro' &&
    listUndeliveredMaestroAnswers(conversationId).length > 0
  )
}

const DECISION_RETRY_MS = 250
/** Refusals that say nothing against the answers: the slot was taken or released, or the person pressed Stop. */
const keepsDecisionAnswers = (error: string | undefined) =>
  error === 'busy' || error === 'review-active' || error === 'cancelled' || error === 'answers-delivered'

/** Starts the person's turn that takes their answers to the agent. The admission marks them as delivered. */
async function startDecisionAnswersTurn(
  wc: WebContents,
  conversationId: string
): Promise<{ ok: boolean; error?: string }> {
  const t = tFor(getLocale(), 'prompts')
  const text = listUndeliveredMaestroAnswers(conversationId)
    .map(({ question, answer }) => {
      const reply =
        answer!.kind === 'delegate'
          ? t('maestroDecision.delegate')
          : answer!.kind === 'option'
            ? answer!.label
            : answer!.text
      return `${question} → ${reply}`
    })
    .join('\n\n')
  if (!text || !savedDeps) return { ok: false, error: 'answers-delivered' }
  const result = await startSend(savedDeps, wc, conversationId, text, undefined, { decisionAnswersOnly: true })
  if (!result.ok && !keepsDecisionAnswers(result.error)) heldDecisionAnswers.add(conversationId)
  return result
}

/**
 * Delivers the answers before anything that waits behind them, such as a worker's return. Needs a live window, like
 * every turn another part of the app starts.
 */
export async function deliverMaestroAnswers(
  conversationId: string
): Promise<{ ok: true } | { ok: false; error: string }> {
  if (!savedDeps) return { ok: false, error: 'chat-unavailable' }
  if (!getMainWebContents()) return { ok: false, error: 'desktop-window-unavailable' }
  await drainChatQueue(conversationId)
  return hasDeliverableMaestroAnswers(conversationId) ? { ok: false, error: 'busy' } : { ok: true }
}

/** Records the person's answer to a pinned decision and, when the conversation is free, takes it to the agent now. */
export function answerMaestroDecision(input: {
  decisionId: string
  revision: number
  answer: unknown
  conversationId?: string
}): MaestroDecisionAnswerResult {
  const result = recordMaestroDecisionAnswer(input)
  if (result.ok) {
    const { conversationId } = result.decision
    heldDecisionAnswers.delete(conversationId)
    queueMicrotask(() => void drainChatQueue(conversationId))
  }
  return result
}

async function drainChatQueue(conversationId: string): Promise<void> {
  if (!savedDeps || chatDisposePromise || drainingMessageQueue.has(conversationId) || routingVoice.has(conversationId))
    return
  if (active.has(conversationId) || pendingConversationOperations.has(conversationId)) return
  const answers = hasDeliverableMaestroAnswers(conversationId)
  if (!chatMessageQueue.has(conversationId) && !answers) return
  if (!getConversation(conversationId)) {
    chatMessageQueue.failVoice(conversationId)
    chatMessageQueue.clear(conversationId)
    publishChatQueue(conversationId)
    return
  }
  drainingMessageQueue.add(conversationId)
  let retryLater = false
  try {
    if (active.has(conversationId) || pendingConversationOperations.has(conversationId)) return
    const wc = queueDrainWebContents(conversationId)
    if (answers) {
      // Answers to pinned decisions go first: what the person typed later stays behind them.
      const delivery = await startDecisionAnswersTurn(wc, conversationId).catch((error: unknown) => {
        heldDecisionAnswers.add(conversationId)
        return { ok: false, error: error instanceof Error ? error.message : String(error) }
      })
      if (!delivery.ok && heldDecisionAnswers.has(conversationId)) {
        const event = { kind: 'error', message: delivery.error ?? 'send-failed' } as const
        if (!wc.isDestroyed()) sendChatEvent(wc, `chat:delta:${conversationId}`, event)
        else emitChatHost(conversationId, `chat:delta:${conversationId}`, event)
      } else if (delivery.error === 'cancelled') {
        // Stop: the answers wait for the next turn, as everything else the person stopped.
        retryLater = true
      } else if (!delivery.ok && hasDeliverableMaestroAnswers(conversationId)) {
        // Another turn or a review took the conversation first: try again once it is free.
        retryLater = true
        void waitForConversationSlot(conversationId).then(() =>
          setTimeout(() => void drainChatQueue(conversationId), DECISION_RETRY_MS)
        )
      }
      return
    }
    const head = chatMessageQueue.shift(conversationId)
    if (!head) return
    let result: { ok: boolean; error?: string }
    const cancellation = new AbortController()
    if (head.voice) routingVoice.set(conversationId, cancellation)
    try {
      publishChatQueue(conversationId)
      result = head.voice
        ? await startVoice(wc, { conversationId, id: head.id, text: head.text }, cancellation.signal, () =>
            finishVoiceQueueItem(head.id, 'started')
          )
        : await startSend(
            savedDeps,
            wc,
            conversationId,
            head.text,
            head.attachments.length ? head.attachments : undefined,
            undefined,
            head.agentMentions.length ? head.agentMentions : undefined
          )
    } catch (error) {
      result = { ok: false, error: error instanceof Error ? error.message : String(error) }
    } finally {
      if (head.voice) routingVoice.delete(conversationId)
    }
    if (!result.ok) {
      if (result.error === 'busy' && !cancellation.signal.aborted && isChatConversationRunning(conversationId)) {
        chatMessageQueue.unshift(conversationId, head)
        publishChatQueue(conversationId)
        return
      }
      if (head.voice) {
        finishVoiceQueueItem(head.id, cancellation.signal.aborted ? 'cancelled' : 'failed')
        if (cancellation.signal.aborted) return
      }
      const message = result.error ?? 'send-failed'
      const channel = `chat:delta:${conversationId}`
      if (!wc.isDestroyed()) sendChatEvent(wc, channel, { kind: 'error', message })
      else emitChatHost(conversationId, channel, { kind: 'error', message })
    }
  } finally {
    drainingMessageQueue.delete(conversationId)
    // A refusal or a runner that finished before startSend returned must not strand the tail.
    if (
      !retryLater &&
      (chatMessageQueue.has(conversationId) || hasDeliverableMaestroAnswers(conversationId)) &&
      !isChatConversationRunning(conversationId)
    )
      queueMicrotask(() => void drainChatQueue(conversationId))
  }
}

// Ephemeral Codex helpers may run inside a non-Codex ActiveRun (imagegen/interpreter/compact) or before one
// exists. The failover module keeps the independent attempt registry; this bridge adds the same physical
// provider refcount to an admitted conversation run exactly once for the lifetime of each attempt.
setCodexEphemeralAttemptOwner((attempt) => {
  if (!attempt.conversationId) return
  const run = active.get(attempt.conversationId)
  if (!run) return
  acquireActiveProvider(run, attempt.providerId)
  let released = false
  return () => {
    if (released) return
    released = true
    releaseActiveProvider(run, attempt.providerId)
  }
})

setClaudeAttemptOwner((attempt) => {
  if (claudePhysicalIdentityIsChanging(attempt.providerId)) {
    const error = new Error('Claude account changed')
    attempt.abort(error)
    throw error
  }
  // Manual/preflight compaction has a reservation but no ActiveRun yet.
  const operation = attempt.conversationId ? pendingConversationOperations.get(attempt.conversationId) : undefined
  if (operation && attempt.scope === 'helper') operation.effectiveProviderId = attempt.providerId
  const run = attempt.conversationId ? active.get(attempt.conversationId) : undefined
  if (!run) return
  acquireActiveProvider(run, attempt.providerId)
  return () => {
    releaseActiveProvider(run, attempt.providerId)
    // Between physical attempts there is no root session owner. Keeping A here
    // would let logout of an already-retired A cancel B's preflight/helper work.
    if (attempt.scope === 'root' && run.effectiveProviderId === attempt.providerId) {
      run.effectiveProviderId = undefined
      if (run.claudeSessionProviderId === attempt.providerId) {
        run.claudeSessionProviderId = undefined
        run.claudeSessionAccountId = undefined
        run.claudeSessionId = undefined
      }
    }
  }
})

let broker: PermissionBroker | null = null
let questionBroker: QuestionBroker | null = null
let chatDisposePromise: Promise<void> | null = null

const CHAT_DEFAULT_PROVIDER_KEY = 'chat.defaultProvider'
const CHAT_DEFAULT_MODEL_KEY = 'chat.defaultModel'
const CHAT_DEFAULT_REASONING_KEY = 'chat.defaultReasoning'
const CHAT_DEFAULT_FAST_MODE_KEY = 'chat.defaultFastMode'
const CHAT_BACKGROUND_COMPACTION_KEY = 'chat.backgroundCompaction'
const CODEX_ACCOUNT_FINGERPRINT_KEY = 'chat.codexSubscription.accountFingerprint'
const AUTO_COMPACT_RATIO = 0.9
const MAX_SUMMARY_CHUNK_BYTES = 400_000
let codexLoginPending = false
let codexIdentityTransitionPending = false
let codexLoginGeneration = 0
let codexConfigRefreshPromise: Promise<void> | null = null
let codexAccountUpdatedUnsubscribe: (() => void) | null = null
let codexExternalAccountRefreshPromise: Promise<void> | null = null
let codexAccountUpdateEpoch = 0
let lastCodexAccountFingerprint: string | null = null
let codexIdentityReconciledThisProcess = false
let codexIdentityReconciliation: {
  fingerprint: string
  accountEpoch: number
  admittedOperations: Set<PendingConversationOperation>
  promise: Promise<void>
} | null = null
let githubCopilotLoginPending = false
let githubCopilotAuthGeneration = 0
let githubCopilotConfigRefreshPromise: Promise<void> | null = null
let githubCopilotAuthUpdatedUnsubscribe: (() => void) | null = null
let githubCopilotIdentityTransitionPromise: Promise<void> | null = null
const claudeSlotTransitions = new Set<string>()
/** Sign-ins waiting for the browser or a pasted code, by provider id (one per account slot). */
const claudeDesktopLogins = new Map<string, ClaudeDesktopLogin>()
let claudeLoginPending = false
let claudeAuthGeneration = 0
let claudeConfigRefreshPromise: Promise<void> | null = null
let claudeIdentityTransitionPromise: Promise<void> | null = null
let lastClaudeAccountFingerprint: string | null = null
let claudeAuthenticationRequiredUnsubscribe: (() => void) | null = null
let grokLoginPending = false
let grokAuthGeneration = 0
let grokConfigRefreshPromise: Promise<void> | null = null
let grokAuthUpdatedUnsubscribe: (() => void) | null = null
let grokIdentityTransitionPromise: Promise<void> | null = null

export interface ChatRunnerCapabilityChange {
  /** Removes the persisted snapshot before refresh at explicit identity/configuration boundaries. */
  resetCachedCatalog: boolean
}

const chatRunnerCapabilityListeners = new Set<(change: ChatRunnerCapabilityChange) => void>()

export function subscribeChatRunnerCapabilityChanges(
  listener: (change: ChatRunnerCapabilityChange) => void
): () => void {
  chatRunnerCapabilityListeners.add(listener)
  return () => chatRunnerCapabilityListeners.delete(listener)
}

function notifyChatRunnerCapabilityChanges(resetCachedCatalog: boolean): void {
  for (const listener of chatRunnerCapabilityListeners) {
    try {
      listener({ resetCachedCatalog })
    } catch {
      // A catalog consumer must not break chat authentication/configuration transitions.
    }
  }
}

function authChangeResetsRunnerCatalog(status: ChatSubscriptionAuthStatus | CodexSubscriptionAuthStatus): boolean {
  return status.state === 'signed-out' || status.state === 'signing-in'
}

const GITHUB_COPILOT_PROVISIONAL_AUTH_STATUS: ChatSubscriptionAuthStatus = {
  state: 'signed-out',
  authenticated: false,
}

const CODEX_PROVISIONAL_AUTH_STATUS: CodexSubscriptionAuthStatus = {
  state: 'signed-out',
  authenticated: false,
}

const CLAUDE_PROVISIONAL_AUTH_STATUS: ChatSubscriptionAuthStatus = {
  state: 'signed-out',
  authenticated: false,
}

const GROK_PROVISIONAL_AUTH_STATUS: ChatSubscriptionAuthStatus = {
  state: 'signed-out',
  authenticated: false,
}

function reserveConversationOperation(
  conversationId: string,
  providerId: string | null,
  existing?: PendingConversationOperation
): PendingConversationOperation | null {
  if (existing) {
    return pendingConversationOperations.get(conversationId) === existing && !existing.controller.signal.aborted
      ? existing
      : null
  }
  if (active.has(conversationId) || pendingConversationOperations.has(conversationId)) return null
  let settleDone!: () => void
  const done = new Promise<void>((resolve) => {
    settleDone = resolve
  })
  const operation: PendingConversationOperation = {
    token: Symbol(conversationId),
    // Account boundaries (login/logout) wait on the physical account the operation is about to use.
    providerId: providerId ? resolveAccountPoolProviderId(providerId) : providerId,
    controller: new AbortController(),
    done,
    settleDone,
  }
  pendingConversationOperations.set(conversationId, operation)
  return operation
}

function conversationOperationIsCurrent(conversationId: string, operation: PendingConversationOperation): boolean {
  return pendingConversationOperations.get(conversationId) === operation && !operation.controller.signal.aborted
}

function releaseConversationOperation(
  conversationId: string,
  operation: PendingConversationOperation,
  manualCompaction = false
): void {
  if (pendingConversationOperations.get(conversationId) === operation) {
    pendingConversationOperations.delete(conversationId)
    // A compound reservation or a refused preflight has no runner to wake the queue.
    if (!manualCompaction && !operation.controller.signal.aborted && chatMessageQueue.hasVoice(conversationId))
      setImmediate(() => void drainChatQueue(conversationId))
  }
  operation.settleDone()
}

async function cancelPendingConversationOperation(conversationId: string): Promise<void> {
  const operation = pendingConversationOperations.get(conversationId)
  if (!operation) return
  operation.controller.abort(new Error('Conversation is being closed'))
  await Promise.race([operation.done, new Promise<void>((resolve) => setTimeout(resolve, 5_000))])
}

/** One conversation runs one turn at a time; this is that slot, held by whoever reserved it. */
export interface ChatConversationSlot {
  readonly operation: PendingConversationOperation
  release(): void
}

/** How long a bot command waits for the person's own turn before it gives up and says so. */
const BOT_SLOT_WAIT_MS = 300_000
const BOT_SLOT_POLL_MS = 150

/**
 * Hold this conversation's execution slot for a bot command, waiting for a turn already running.
 *
 * A released chat has two writers, so the bot reserves the slot BEFORE it configures the account, model
 * and permission mode of its turn: nothing it chooses may land on a message the person sent. The wait
 * ends when the caller's signal aborts — a pause, a revocation, an expired lease or Stop — and the slot
 * is handed to `startExecutorChatTurn`, which releases it through its own admission path.
 */
export async function acquireChatConversationSlot(
  conversationId: string,
  signal: AbortSignal,
  timeoutMs = BOT_SLOT_WAIT_MS
): Promise<ChatConversationSlot> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (signal.aborted) throw new Error('The bot command was interrupted while the chat was busy.')
    const operation = reserveConversationOperation(conversationId, null)
    if (operation) return { operation, release: () => releaseConversationOperation(conversationId, operation) }
    if (Date.now() >= deadline)
      throw new Error('The chat stayed busy with another turn; the bot command did not start.')
    await new Promise<void>((resolve) => {
      const finish = () => {
        clearTimeout(timer)
        signal.removeEventListener('abort', finish)
        resolve()
      }
      const timer = setTimeout(finish, BOT_SLOT_POLL_MS)
      signal.addEventListener('abort', finish, { once: true })
    })
  }
}

/** Whether the turn running now was admitted for a bot command rather than for the person. */
export function activeTurnIsBotOwned(conversationId: string): boolean {
  return active.get(conversationId)?.botTurn === true
}

/**
 * Stop a turn on the bot's own request. A message the person sent in a released chat is theirs to
 * stop, so the bot's cancellation is refused instead of silently taking it down.
 */
export async function stopBotChatTurn(conversationId: string): Promise<void> {
  const run = active.get(conversationId)
  if (run && !run.botTurn) throw new Error('This chat is running a message the person sent; the bot did not stop it.')
  await stopChat(conversationId)
}

function cancelPendingCodexOperations(exclude: ReadonlySet<PendingConversationOperation> = new Set()): void {
  const operations = [...pendingConversationOperations.entries()].filter(([, operation]) => {
    const physical = pendingPhysicalProviderId(operation)
    return (
      isCodexSubscriptionProvider(physical ?? '') && subscriptionAccountId(physical) === null && !exclude.has(operation)
    )
  })
  for (const [, operation] of operations) operation.controller.abort(new Error('ChatGPT account changed'))
}

function toCodexAuthStatus(
  status: CodexSubscriptionStatus,
  accountId: string | null = null
): CodexSubscriptionAuthStatus {
  // loginPending belongs to the DEFAULT ACCOUNT state machine; an authenticated extra slot must not become "signing-in".
  if (!accountId && codexLoginPending) return { state: 'signing-in', authenticated: false }
  if (status.authenticated) {
    const account = status.account?.type === 'chatgpt' ? status.account : null
    return {
      state: 'signed-in',
      authenticated: true,
      ...(account ? { email: account.email, planType: account.planType } : {}),
    }
  }
  if (status.state === 'error') {
    return {
      state: status.available ? 'error' : 'unavailable',
      authenticated: false,
      ...(status.error?.message ? { error: status.error.message } : {}),
    }
  }
  if (!status.available || status.state === 'disposed') return { state: 'unavailable', authenticated: false }
  return { state: 'signed-out', authenticated: false }
}

function codexAccountFingerprint(status: CodexSubscriptionAuthStatus): string {
  if (!status.authenticated) return 'signed-out'
  const email = status.email?.trim().toLowerCase()
  if (!email) return 'chatgpt:<unknown>'
  return `chatgpt:${createHash('sha256').update(email).digest('hex')}`
}

function rememberCodexAuth(status: CodexSubscriptionAuthStatus): CodexSubscriptionAuthStatus {
  lastCodexAccountFingerprint = codexAccountFingerprint(status)
  return status
}

async function performCodexIdentityReconciliation(
  current: string,
  accountEpoch: number,
  admittedOperations: ReadonlySet<PendingConversationOperation>
): Promise<void> {
  if (accountEpoch !== codexAccountUpdateEpoch) return
  const stored = getAppSetting(CODEX_ACCOUNT_FINGERPRINT_KEY)
  const unknownFirstRead = current === 'chatgpt:<unknown>' && !codexIdentityReconciledThisProcess
  if (stored === null || stored !== current || unknownFirstRead) {
    // The runtime may omit email. Prioritize isolation in that case: clear once per process,
    // preventing cross-account resume after restart even without a stable identifier.
    await resetCodexAccountThreads(admittedOperations)
  } else if (!codexIdentityReconciledThisProcess) {
    // A hard-delete that failed offline must not be forgotten forever. On the process's first authoritative
    // status, retry only old tombstones without touching valid bindings for the confirmed identity.
    await retryManagedCodexThreadCleanup()
  }
  // An account/updated during teardown makes this snapshot stale. The read owning the new epoch will retry.
  if (accountEpoch !== codexAccountUpdateEpoch) return
  setAppSetting(CODEX_ACCOUNT_FINGERPRINT_KEY, current)
  codexIdentityReconciledThisProcess = true
}

function reconcileCodexIdentity(
  status: CodexSubscriptionAuthStatus,
  admittedOperation?: PendingConversationOperation,
  accountEpoch = codexAccountUpdateEpoch
): Promise<void> {
  // Error/unavailable does not prove logout and must never erase context. Only authoritative account/read qualifies.
  if (status.state !== 'signed-in' && status.state !== 'signed-out') return Promise.resolve()
  const fingerprint = codexAccountFingerprint(status)
  const activeReconciliation = codexIdentityReconciliation
  if (
    activeReconciliation &&
    activeReconciliation.fingerprint === fingerprint &&
    activeReconciliation.accountEpoch === accountEpoch
  ) {
    if (admittedOperation) activeReconciliation.admittedOperations.add(admittedOperation)
    return activeReconciliation.promise
  }

  const admittedOperations = new Set<PendingConversationOperation>()
  if (admittedOperation) admittedOperations.add(admittedOperation)
  const previous = activeReconciliation?.promise ?? Promise.resolve()
  let record!: NonNullable<typeof codexIdentityReconciliation>
  const promise = previous
    .catch(() => undefined)
    .then(() => performCodexIdentityReconciliation(fingerprint, accountEpoch, admittedOperations))
    .finally(() => {
      if (codexIdentityReconciliation === record) codexIdentityReconciliation = null
    })
  record = { fingerprint, accountEpoch, admittedOperations, promise }
  codexIdentityReconciliation = record
  return promise
}

async function codexAuthStatus(
  options: boolean | CodexStatusOptions = false,
  admittedOperation?: PendingConversationOperation,
  accountId: string | null = null
): Promise<CodexSubscriptionAuthStatus> {
  const initialForce = typeof options === 'boolean' ? options : options.force === true || options.refreshToken === true
  const initialRefreshToken = typeof options === 'boolean' ? options : options.refreshToken === true
  // ADDITIONAL slots bypass default-account reconciliation: each account's CODEX_HOME is exclusively
  // app-owned, and explicit slot login/removal flows define identity boundaries.
  if (accountId) {
    return toCodexAuthStatus(
      await getCodexSubscriptionManager(accountId).getStatus({
        force: initialForce,
        refreshToken: initialRefreshToken,
      }),
      accountId
    )
  }
  let force = initialForce
  let refreshToken = initialRefreshToken
  while (true) {
    const accountEpoch = codexAccountUpdateEpoch
    const status = toCodexAuthStatus(await getCodexSubscriptionManager().getStatus({ force, refreshToken }))
    if (accountEpoch !== codexAccountUpdateEpoch) {
      force = true
      refreshToken = false
      continue
    }
    if (!codexLoginPending) await reconcileCodexIdentity(status, admittedOperation, accountEpoch)
    if (accountEpoch !== codexAccountUpdateEpoch) {
      force = true
      refreshToken = false
      continue
    }
    return !codexLoginPending && (status.state === 'signed-in' || status.state === 'signed-out')
      ? rememberCodexAuth(status)
      : status
  }
}

function codexAuthSnapshot(accountId: string | null = null): CodexSubscriptionAuthStatus {
  const snapshot = getCodexSubscriptionManager(accountId).getStatusSnapshot()
  if (snapshot) return toCodexAuthStatus(snapshot, accountId)
  if (!accountId && codexLoginPending) return { state: 'signing-in', authenticated: false }
  return CODEX_PROVISIONAL_AUTH_STATUS
}

function sameCodexAuthStatus(a: CodexSubscriptionAuthStatus, b: CodexSubscriptionAuthStatus): boolean {
  return (
    a.state === b.state &&
    a.authenticated === b.authenticated &&
    a.email === b.email &&
    a.planType === b.planType &&
    a.error === b.error
  )
}

/**
 * `chat:config` is on the startup critical path for ALL providers. Initializes Codex in the background,
 * deduplicated, and only notifies the renderer when public state changes (avoids config → broadcast loops).
 */
function scheduleCodexConfigRefresh(previous: CodexSubscriptionAuthStatus): void {
  const manager = getCodexSubscriptionManager()
  if (manager.isDisposed || codexLoginPending || codexIdentityTransitionPending || codexConfigRefreshPromise) return

  const loginGeneration = codexLoginGeneration
  const accountEpoch = codexAccountUpdateEpoch
  const promise = manager
    .getStatus()
    .then(async (status) => {
      // Login/logout own their flows and broadcasts. A refresh started before them must not publish afterward.
      if (
        loginGeneration !== codexLoginGeneration ||
        accountEpoch !== codexAccountUpdateEpoch ||
        codexLoginPending ||
        codexIdentityTransitionPending
      )
        return
      const current = toCodexAuthStatus(status)
      await reconcileCodexIdentity(current)
      if (!sameCodexAuthStatus(previous, current)) broadcastCodexAuth(current)
    })
    .catch(() => {
      // getStatus already converts failures to public status; this guard prevents unhandled rejections during shutdown/races.
    })
    .finally(() => {
      if (codexConfigRefreshPromise === promise) codexConfigRefreshPromise = null
    })
  codexConfigRefreshPromise = promise
}

let subagentSessionUnsubscribe: (() => void) | null = null

/**
 * Profile events the main window shows (accounts, reviews, chat settings): this app's window and, on a host,
 * the main renderer of every connected computer.
 */
function sendToMainRenderers(channel: string, ...args: unknown[]): void {
  const wc = getMainWebContents()
  if (wc && !wc.isDestroyed()) {
    try {
      wc.send(channel, ...args)
    } catch {
      /* Window closed during the state transition. */
    }
  }
  sendToRemoteMains(channel, args[0])
}

function broadcastCodexAuth(status: CodexSubscriptionAuthStatus): void {
  // The dynamic execution catalog comes from the connected account → probe in the background
  // on each DEFAULT account transition. This boundary invalidates model/list calls started under the previous account.
  notifyChatRunnerCapabilityChanges(authChangeResetsRunnerCatalog(status))
  sendToMainRenderers('chat:codex-subscription:auth-changed', status)
}

/**
 * Users can also switch/log out through the Codex CLI/App sharing CODEX_HOME. We then lack
 * authority to delete the previous identity's threads, but must abort turns and invalidate
 * all local bindings to prevent resuming context under another account.
 */
function handleExternalCodexAccountUpdated(): void {
  codexAccountUpdateEpoch += 1
  codexIdentityTransitionPending = true
  if (codexExternalAccountRefreshPromise) return
  const promise = (async () => {
    let handledEpoch = -1
    while (handledEpoch !== codexAccountUpdateEpoch) {
      let targetEpoch = codexAccountUpdateEpoch
      const boundaryFingerprint = lastCodexAccountFingerprint
      // `account/updated` already notified of an auth state change: re-read without triggering another
      // proactive OAuth token refresh (which would rewrite auth.json and re-broadcast AuthChangeNotification).
      const status = await codexAuthStatus({ force: true, refreshToken: false })
      // codexAuthStatus already repeats account/read until it gets the latest epoch's snapshot. Adopt that epoch;
      // looping with the old target would cause a third read and a false signed-out boundary.
      targetEpoch = codexAccountUpdateEpoch
      // Another account/updated arrived during account/read or teardown: restart with the new generation.
      const currentFingerprint = codexAccountFingerprint(status)
      // Without a stable email, the event itself is the boundary: it may represent an invisible account switch.
      if (currentFingerprint === 'chatgpt:<unknown>' && boundaryFingerprint === currentFingerprint) {
        await resetCodexAccountThreads()
      }
      if (targetEpoch !== codexAccountUpdateEpoch) continue
      broadcastCodexAuth(status)
      handledEpoch = targetEpoch
    }
  })()
    .catch((error) => {
      console.warn('[codex-subscription] failed to reconcile account/updated:', (error as Error).message)
    })
    .finally(() => {
      if (codexExternalAccountRefreshPromise === promise) {
        codexExternalAccountRefreshPromise = null
        codexIdentityTransitionPending = false
      }
    })
  codexExternalAccountRefreshPromise = promise
}

function cancelPendingGitHubCopilotOperations(): void {
  for (const [, operation] of pendingConversationOperations) {
    if (
      isGitHubCopilotSubscriptionProvider(operation.providerId) &&
      subscriptionAccountId(operation.providerId) === null
    ) {
      operation.controller.abort(new Error('GitHub Copilot account changed'))
    }
  }
}

function toGitHubCopilotAuthStatus(
  status: GitHubCopilotSubscriptionStatus,
  accountId: string | null = null
): ChatSubscriptionAuthStatus {
  // loginPending belongs to the DEFAULT ACCOUNT state machine; an authenticated extra slot must not become "signing-in".
  if (!accountId && githubCopilotLoginPending) return { state: 'signing-in', authenticated: false }
  if (status.authenticated) {
    return {
      state: 'signed-in',
      authenticated: true,
      username: status.account?.login,
      enterpriseUrl: status.account?.host,
    }
  }
  if (status.error?.code === 'configuration_missing' && !status.available) {
    return githubCopilotNotConfiguredStatus(status.error)
  }
  if (status.state === 'error') {
    return {
      state: status.available ? 'error' : 'unavailable',
      authenticated: false,
      ...(status.error?.message ? { error: status.error.message } : {}),
    }
  }
  if (!status.available || status.state === 'disposed') {
    return { state: 'unavailable', authenticated: false, ...(status.error ? { error: status.error.message } : {}) }
  }
  return { state: 'signed-out', authenticated: false }
}

function githubCopilotNotConfiguredStatus(error: GitHubCopilotPublicError): ChatSubscriptionAuthStatus {
  return {
    state: 'unavailable',
    authenticated: false,
    error: error.message,
    errorCode: 'subscription-provider-not-configured',
  }
}

/** Refuses sign-in before the runtime download when this build cannot complete it anyway. */
function githubCopilotLoginBlocked(
  manager: GitHubCopilotSubscriptionManager,
  accountId: string | null
): { ok: false; error: string; status: ChatSubscriptionAuthStatus } | null {
  const configurationError = manager.missingConfigurationError()
  if (!configurationError) return null
  const status = { ...githubCopilotNotConfiguredStatus(configurationError), ...(accountId ? { accountId } : {}) }
  broadcastGitHubCopilotAuth(status)
  return { ok: false, error: configurationError.message, status }
}

async function githubCopilotAuthStatus(
  refresh = false,
  accountId: string | null = null
): Promise<ChatSubscriptionAuthStatus> {
  return toGitHubCopilotAuthStatus(await getGitHubCopilotSubscriptionManager(accountId).getStatus(refresh), accountId)
}

function githubCopilotAuthSnapshot(accountId: string | null = null): ChatSubscriptionAuthStatus {
  const snapshot = getGitHubCopilotSubscriptionManager(accountId).getStatusSnapshot()
  if (snapshot) return toGitHubCopilotAuthStatus(snapshot, accountId)
  if (!accountId && githubCopilotLoginPending) return { state: 'signing-in', authenticated: false }
  return GITHUB_COPILOT_PROVISIONAL_AUTH_STATUS
}

async function validateGitHubCopilotModelSelection(
  modelId: string,
  accountId: string | null = null
): Promise<{ ok: true; model: GitHubCopilotModelInfo } | { ok: false; error: string }> {
  if (!accountId && (githubCopilotLoginPending || githubCopilotIdentityTransitionPromise))
    return { ok: false, error: 'busy' }
  const manager = getGitHubCopilotSubscriptionManager(accountId)
  try {
    const status = await githubCopilotAuthStatus(true, accountId)
    if (!accountId && (githubCopilotLoginPending || githubCopilotIdentityTransitionPromise))
      return { ok: false, error: 'busy' }
    if (!status.authenticated) return { ok: false, error: 'no-key' }
    const identity = manager.getAccountIdentity()
    if (!identity.fingerprint) return { ok: false, error: 'no-key' }
    const models = await manager.listModels(true)
    if (!accountId && (githubCopilotLoginPending || githubCopilotIdentityTransitionPromise))
      return { ok: false, error: 'busy' }
    manager.assertAccountIdentity(identity)
    const model = models.find((candidate) => candidate.id === modelId)
    return model && model.policy?.state !== 'disabled' ? { ok: true, model } : { ok: false, error: 'no-model' }
  } catch (error) {
    return { ok: false, error: githubCopilotErrorMessage(error) }
  }
}

async function validateClaudeModelSelection(
  modelId: string,
  accountId: string | null = null
): Promise<{ ok: true; model: ClaudeModelInfo } | { ok: false; error: string }> {
  if (!accountId && (claudeLoginPending || claudeIdentityTransitionPromise)) return { ok: false, error: 'busy' }
  const manager = getClaudeSubscriptionManager(accountId)
  try {
    const status = await manager.status({ refresh: true })
    if (!accountId && (claudeLoginPending || claudeIdentityTransitionPromise)) return { ok: false, error: 'busy' }
    if (!status.authenticated || !status.accountFingerprint) return { ok: false, error: 'no-key' }
    const identity = { fingerprint: status.accountFingerprint, epoch: status.accountEpoch }
    const models = await manager.listModels()
    manager.assertAccountIdentity(identity)
    const model = models.find((candidate) => candidate.value === modelId || candidate.resolvedModel === modelId)
    return model ? { ok: true, model } : { ok: false, error: 'no-model' }
  } catch (error) {
    return { ok: false, error: claudeSubscriptionErrorMessage(error) }
  }
}

export function claudeRuntimeAxes(
  conversationId: string,
  model: ClaudeModelInfo,
  reasoningOverride?: string,
  fastModeOverride?: boolean,
  strictFrozen = false
): {
  reasoningEffort?: string
  fastMode: boolean
  maestrlyUltra: boolean
  /** strictFrozen: the frozen profile was reproduced EXACTLY (fail-closed; manual turns = true). */
  frozenReproducible: boolean
} {
  const supportedEfforts = model.supportedEffortLevels ?? []
  const requestedEffort = reasoningOverride ?? turnChatReasoning(conversationId)
  const maestrlyUltra = isMaestrlyUltraEffort(requestedEffort, supportedEfforts)
  const reasoningEffort =
    requestedEffort && requestedEffort !== 'off' && model.supportsEffort
      ? maestrlyUltra
        ? supportedEfforts.length
          ? resolveUltraEffort([...supportedEfforts])
          : undefined
        : supportedEfforts.length === 0 ||
            supportedEfforts.includes(requestedEffort as (typeof supportedEfforts)[number])
          ? requestedEffort
          : undefined
      : undefined
  const liveFast = model.supportsFastMode === true && turnChatFastMode(conversationId)
  const fastMode =
    model.supportsFastMode === true && (typeof fastModeOverride === 'boolean' ? fastModeOverride : liveFast)
  let frozenReproducible = true
  if (strictFrozen) {
    // Frozen effort (non-'off') is reproducible only if the stream sends EXACTLY that level (or translates ultra
    // using known levels) AND support is evidenced (empty list = no evidence → NEVER pass through).
    // Frozen fast=true requires actual model support. Never silently degrade.
    if (requestedEffort && requestedEffort !== 'off') {
      const reproduced =
        !!reasoningEffort && supportedEfforts.length > 0 && (maestrlyUltra || reasoningEffort === requestedEffort)
      if (!reproduced) frozenReproducible = false
    }
    if (fastModeOverride === true && !fastMode) frozenReproducible = false
  }
  return {
    ...(reasoningEffort ? { reasoningEffort } : {}),
    fastMode,
    maestrlyUltra,
    frozenReproducible,
  }
}

function sameSubscriptionAuthStatus(a: ChatSubscriptionAuthStatus, b: ChatSubscriptionAuthStatus): boolean {
  return (
    a.state === b.state &&
    a.authenticated === b.authenticated &&
    a.email === b.email &&
    a.username === b.username &&
    a.planType === b.planType &&
    a.enterpriseUrl === b.enterpriseUrl &&
    a.authUrl === b.authUrl &&
    a.savedSignIn === b.savedSignIn &&
    a.error === b.error &&
    a.errorCode === b.errorCode
  )
}

function broadcastGitHubCopilotAuth(status: ChatSubscriptionAuthStatus): void {
  notifyChatRunnerCapabilityChanges(authChangeResetsRunnerCatalog(status))
  sendToMainRenderers('chat:github-copilot-subscription:auth-changed', status)
}

function scheduleGitHubCopilotConfigRefresh(previous: ChatSubscriptionAuthStatus): void {
  const manager = getGitHubCopilotSubscriptionManager()
  if (manager.isDisposed || githubCopilotLoginPending || githubCopilotConfigRefreshPromise) return
  const promise = githubCopilotAuthStatus()
    .then(async (current) => {
      if (current.authenticated) await retryManagedGitHubCopilotSessionCleanup().catch(() => undefined)
      if (!sameSubscriptionAuthStatus(previous, current)) broadcastGitHubCopilotAuth(current)
    })
    .catch(() => undefined)
    .finally(() => {
      if (githubCopilotConfigRefreshPromise === promise) githubCopilotConfigRefreshPromise = null
    })
  githubCopilotConfigRefreshPromise = promise
}

function claudePhysicalIdentityIsChanging(providerId: string): boolean {
  return subscriptionAccountId(providerId) === null
    ? claudeLoginPending || claudeIdentityTransitionPromise !== null
    : claudeSlotTransitions.has(providerId)
}

function cancelPendingClaudeOperations(): void {
  for (const [, operation] of pendingConversationOperations) {
    if (
      isClaudeSubscriptionProvider(pendingPhysicalProviderId(operation)) &&
      subscriptionAccountId(pendingPhysicalProviderId(operation)) === null
    ) {
      operation.controller.abort(new Error('Claude account changed'))
    }
  }
}

function toClaudeAuthStatus(
  status: ClaudeSubscriptionStatus,
  accountId: string | null = null
): ChatSubscriptionAuthStatus {
  // loginPending belongs to the DEFAULT ACCOUNT state machine; an authenticated extra slot must not become "signing-in".
  if ((!accountId && claudeLoginPending) || status.state === 'signing-in') {
    return { state: 'signing-in', authenticated: false }
  }
  if (status.authenticated) {
    return {
      state: 'signed-in',
      authenticated: true,
      email: status.account?.email,
      planType: status.account?.subscriptionType,
      username: status.account?.organizationName,
    }
  }
  if (status.state === 'error') {
    return {
      state: 'error',
      authenticated: false,
      ...(status.error ? { error: status.error } : {}),
      ...(status.errorCode ? { errorCode: status.errorCode } : {}),
    }
  }
  if (!status.available || status.state === 'disposed' || status.state === 'unavailable') {
    return {
      state: 'unavailable',
      authenticated: false,
      ...(status.savedSignIn ? { savedSignIn: true, email: status.savedSignIn.email } : {}),
      ...(status.error ? { error: status.error } : {}),
      ...(status.errorCode ? { errorCode: status.errorCode } : {}),
    }
  }
  return { state: 'signed-out', authenticated: false }
}

async function claudeAuthStatus(refresh = false, accountId: string | null = null): Promise<ChatSubscriptionAuthStatus> {
  // Additional slots: direct status, bypassing the default-account state machine (boundaries belong to slot flows).
  if (accountId) {
    return toClaudeAuthStatus(await getClaudeSubscriptionManager(accountId).status({ refresh }), accountId)
  }
  const manager = getClaudeSubscriptionManager()
  const previousFingerprint = lastClaudeAccountFingerprint
  const status = await manager.status({ refresh })
  const currentFingerprint = status.accountFingerprint
  if (
    refresh &&
    previousFingerprint !== null &&
    previousFingerprint !== currentFingerprint &&
    !claudeLoginPending &&
    !claudeIdentityTransitionPromise
  ) {
    const generation = ++claudeAuthGeneration
    const transition = resetClaudeAccountSessions()
    claudeIdentityTransitionPromise = transition
    try {
      await transition
      if (generation !== claudeAuthGeneration) return toClaudeAuthStatus(await manager.status({ refresh: true }))
    } finally {
      if (claudeIdentityTransitionPromise === transition) claudeIdentityTransitionPromise = null
    }
  }
  lastClaudeAccountFingerprint = currentFingerprint
  return toClaudeAuthStatus(status)
}

function claudeAuthSnapshot(accountId: string | null = null): ChatSubscriptionAuthStatus {
  const snapshot = getClaudeSubscriptionManager(accountId).getStatusSnapshot()
  if (snapshot) return toClaudeAuthStatus(snapshot, accountId)
  if (!accountId && claudeLoginPending) return { state: 'signing-in', authenticated: false }
  return CLAUDE_PROVISIONAL_AUTH_STATUS
}

function broadcastClaudeAuth(status: ChatSubscriptionAuthStatus): void {
  notifyChatRunnerCapabilityChanges(authChangeResetsRunnerCatalog(status))
  sendToMainRenderers('chat:claude-subscription:auth-changed', status)
}

function scheduleClaudeConfigRefresh(previous: ChatSubscriptionAuthStatus): void {
  const manager = getClaudeSubscriptionManager()
  if (manager.isDisposed || claudeLoginPending || claudeIdentityTransitionPromise || claudeConfigRefreshPromise) return
  const generation = claudeAuthGeneration
  const promise = claudeAuthStatus()
    .then(async (current) => {
      if (generation !== claudeAuthGeneration || claudeLoginPending) return
      if (current.authenticated) await retryManagedClaudeSessionCleanupOnce().catch(() => undefined)
      if (!sameSubscriptionAuthStatus(previous, current)) broadcastClaudeAuth(current)
    })
    .catch(() => undefined)
    .finally(() => {
      if (claudeConfigRefreshPromise === promise) claudeConfigRefreshPromise = null
    })
  claudeConfigRefreshPromise = promise
}

function handleClaudeAuthenticationRequired(status: ClaudeSubscriptionStatus): void {
  if (claudeLoginPending) return
  const generation = ++claudeAuthGeneration
  lastClaudeAccountFingerprint = null
  broadcastClaudeAuth(toClaudeAuthStatus(status))
  const transition = resetClaudeAccountSessions()
    .then(() => {
      if (generation !== claudeAuthGeneration) return
      const current = getClaudeSubscriptionManager().getStatusSnapshot()
      if (current) broadcastClaudeAuth(toClaudeAuthStatus(current))
    })
    .catch((error) => {
      console.warn(
        '[claude-subscription] failed to clear sessions after authentication expired:',
        claudeSubscriptionErrorMessage(error)
      )
    })
    .finally(() => {
      if (claudeIdentityTransitionPromise === transition) claudeIdentityTransitionPromise = null
    })
  claudeIdentityTransitionPromise = transition
}

/** Token/account changes are hard context boundaries even when the GitHub login name is unchanged. */
function handleGitHubCopilotAuthUpdated(): void {
  // Login/logout initiated by this service already owns the identity barrier and its final status broadcast.
  // Manager notifications emitted inside those flows must not start a competing cleanup or clear the barrier.
  if (githubCopilotLoginPending || githubCopilotIdentityTransitionPromise) return
  const generation = ++githubCopilotAuthGeneration
  cancelPendingGitHubCopilotOperations()
  for (const run of active.values()) {
    if (!isGitHubCopilotSubscriptionProvider(run.providerId) || subscriptionAccountId(run.providerId) !== null) continue
    run.allowGitHubCopilotPersistence = false
    run.controller.abort(new Error('GitHub Copilot account changed'))
  }
  const promise = deleteAllManagedGitHubCopilotSessions(undefined, { accountId: null })
    .catch((error) => {
      console.warn('[github-copilot] failed to clear sessions after auth change:', githubCopilotErrorMessage(error))
    })
    .then(() => githubCopilotAuthStatus(true))
    .then((status) => {
      if (generation === githubCopilotAuthGeneration) broadcastGitHubCopilotAuth(status)
    })
    .catch(() => undefined)
    .finally(() => {
      if (githubCopilotIdentityTransitionPromise === promise) githubCopilotIdentityTransitionPromise = null
    })
  githubCopilotIdentityTransitionPromise = promise
}

function cancelPendingGrokOperations(): void {
  for (const [, operation] of pendingConversationOperations) {
    if (isGrokSubscriptionProvider(operation.providerId) && subscriptionAccountId(operation.providerId) === null) {
      operation.controller.abort(new Error('Grok account changed'))
    }
  }
}

function toGrokAuthStatus(status: GrokSubscriptionStatus, accountId: string | null = null): ChatSubscriptionAuthStatus {
  // loginPending belongs to the DEFAULT ACCOUNT state machine; an authenticated extra slot must not become "signing-in".
  if (!accountId && grokLoginPending) return { state: 'signing-in', authenticated: false }
  if (status.authenticated) {
    return {
      state: 'signed-in',
      authenticated: true,
      email: status.account?.email,
      username: status.account?.name,
      planType: status.account?.planType,
    }
  }
  if (status.state === 'error') {
    return {
      state: status.available ? 'error' : 'unavailable',
      authenticated: false,
      ...(status.error?.message ? { error: status.error.message } : {}),
    }
  }
  if (!status.available || status.state === 'disposed') return { state: 'unavailable', authenticated: false }
  return { state: 'signed-out', authenticated: false }
}

async function grokAuthStatus(refresh = false, accountId: string | null = null): Promise<ChatSubscriptionAuthStatus> {
  return toGrokAuthStatus(await getGrokSubscriptionManager(accountId).getStatus(refresh), accountId)
}

function grokAuthSnapshot(accountId: string | null = null): ChatSubscriptionAuthStatus {
  const snapshot = getGrokSubscriptionManager(accountId).getStatusSnapshot()
  if (snapshot) return toGrokAuthStatus(snapshot, accountId)
  if (!accountId && grokLoginPending) return { state: 'signing-in', authenticated: false }
  return GROK_PROVISIONAL_AUTH_STATUS
}

async function validateGrokModelSelection(
  modelId: string,
  accountId: string | null = null
): Promise<{ ok: true } | { ok: false; error: string }> {
  if (!accountId && (grokLoginPending || grokIdentityTransitionPromise)) return { ok: false, error: 'busy' }
  const manager = getGrokSubscriptionManager(accountId)
  try {
    const status = await grokAuthStatus(true, accountId)
    if (!accountId && (grokLoginPending || grokIdentityTransitionPromise)) return { ok: false, error: 'busy' }
    if (!status.authenticated) return { ok: false, error: 'no-key' }
    const identity = manager.getAccountIdentity()
    if (!identity.fingerprint) return { ok: false, error: 'no-key' }
    const models = await manager.listModels(true)
    if (!accountId && (grokLoginPending || grokIdentityTransitionPromise)) return { ok: false, error: 'busy' }
    manager.assertAccountIdentity(identity)
    return models.some((candidate) => candidate.id === modelId) ? { ok: true } : { ok: false, error: 'no-model' }
  } catch (error) {
    return { ok: false, error: grokSubscriptionErrorMessage(error) }
  }
}

const cursorAuth = new CursorServiceAuth({
  reset: resetCursorAccountSessions,
  broadcast: broadcastCursorAuth,
})
const cursorAuthSnapshot = (accountId: string | null = null) => cursorAuth.snapshot(accountId)
const cursorAuthStatus = (refresh = false, accountId: string | null = null) => cursorAuth.status(refresh, accountId)

function broadcastCursorAuth(status: ChatSubscriptionAuthStatus): void {
  notifyChatRunnerCapabilityChanges(authChangeResetsRunnerCatalog(status))
  sendToMainRenderers('chat:cursor-subscription:auth-changed', status)
}

async function validateCursorModelSelection(
  modelId: string,
  accountId: string | null = null
): Promise<{ ok: true } | { ok: false; error: string }> {
  if (!validSubscriptionAccountId('cursor-subscription', accountId)) return { ok: false, error: 'invalid-account' }
  if (cursorAuth.busy(accountId)) return { ok: false, error: 'busy' }
  if (!isCursorSdkPlatformSupported()) return { ok: false, error: 'unavailable' }
  const manager = getCursorSubscriptionManager(accountId)
  try {
    const status = await cursorAuthStatus(true, accountId)
    if (cursorAuth.busy(accountId)) return { ok: false, error: 'busy' }
    if (!status.authenticated) return { ok: false, error: 'no-key' }
    const identity = manager.getAccountIdentity()
    if (!identity.fingerprint) return { ok: false, error: 'no-key' }
    const models = await manager.listModels(true)
    if (cursorAuth.busy(accountId)) return { ok: false, error: 'busy' }
    manager.assertAccountIdentity(identity)
    return models.some((candidate) => candidate.id === modelId) ? { ok: true } : { ok: false, error: 'no-model' }
  } catch (error) {
    return { ok: false, error: cursorSdkErrorMessage(error) }
  }
}

const antigravityAuth = new AntigravityServiceAuth({
  reset: resetAntigravityAccountSessions,
  ensureRuntime: ensureAntigravityRuntimeAsset,
  broadcast: broadcastAntigravityAuth,
  openBrowser: (url) => void shell.openExternal(url).catch(() => undefined),
})

function broadcastAntigravityAuth(status: ChatSubscriptionAuthStatus): void {
  notifyChatRunnerCapabilityChanges(authChangeResetsRunnerCatalog(status))
  sendToMainRenderers('chat:antigravity-subscription:auth-changed', status)
}

async function validateAntigravityModelSelection(
  modelId: string,
  accountId: string | null = null
): Promise<{ ok: true } | { ok: false; error: string }> {
  if (!validSubscriptionAccountId('antigravity-subscription', accountId)) {
    return { ok: false, error: 'invalid-account' }
  }
  if (antigravityAuth.busy(accountId)) return { ok: false, error: 'busy' }
  const manager = getAntigravitySubscriptionManager(accountId)
  try {
    if (!manager.getStatus().authenticated) return { ok: false, error: 'no-key' }
    const identity = manager.getAccountIdentity()
    // The picker listed this catalog; forcing a refresh would only open another server session.
    const models = await manager.listModels()
    if (antigravityAuth.busy(accountId)) return { ok: false, error: 'busy' }
    manager.assertAccountIdentity(identity)
    return models.some((candidate) => candidate.id === modelId) ? { ok: true } : { ok: false, error: 'no-model' }
  } catch (error) {
    return { ok: false, error: antigravityErrorMessage(error).message }
  }
}

function broadcastGrokAuth(status: ChatSubscriptionAuthStatus): void {
  notifyChatRunnerCapabilityChanges(authChangeResetsRunnerCatalog(status))
  sendToMainRenderers('chat:grok-subscription:auth-changed', status)
}

function scheduleGrokConfigRefresh(previous: ChatSubscriptionAuthStatus): void {
  const manager = getGrokSubscriptionManager()
  if (manager.isDisposed || grokLoginPending || grokConfigRefreshPromise) return
  const promise = grokAuthStatus()
    .then((current) => {
      if (!sameSubscriptionAuthStatus(previous, current)) broadcastGrokAuth(current)
    })
    .catch(() => undefined)
    .finally(() => {
      if (grokConfigRefreshPromise === promise) grokConfigRefreshPromise = null
    })
  grokConfigRefreshPromise = promise
}

/** Token/account changes are hard context boundaries for Grok (generic AI SDK runner). */
function handleGrokAuthUpdated(): void {
  if (grokLoginPending || grokIdentityTransitionPromise) return
  const generation = ++grokAuthGeneration
  cancelPendingGrokOperations()
  for (const run of active.values()) {
    if (!isGrokSubscriptionProvider(run.providerId) || subscriptionAccountId(run.providerId) !== null) continue
    run.controller.abort(new Error('Grok account changed'))
  }
  invalidateProvider(subscriptionProviderIdFor('grok-subscription', null))
  const promise = grokAuthStatus(true)
    .then((status) => {
      if (generation === grokAuthGeneration) broadcastGrokAuth(status)
    })
    .catch(() => undefined)
    .finally(() => {
      if (grokIdentityTransitionPromise === promise) grokIdentityTransitionPromise = null
    })
  grokIdentityTransitionPromise = promise
}

/** Normalizes accountId from IPC: nonempty string → additional slot; anything else → default account. */
function normalizeAccountId(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

/**
 * IPC boundary for additional slots: accountId must be an EXISTING slot of the channel's provider.
 * Otherwise, a compromised renderer could instantiate managers (and disk homes) with arbitrary IDs —
 * including path traversal in the directory suffix — or authenticate a slot belonging to another provider.
 */
function validSubscriptionAccountId(kind: ChatSubscriptionProviderKind, accountId: string | null): boolean {
  return (
    accountId === null ||
    (typeof accountId === 'string' && accountId.length > 0 && getSubscriptionAccount(accountId)?.kind === kind)
  )
}

/** Sanitizes effort from UI/IPC: a short slug without spaces (low/medium/high/xhigh/max…). */
function sanitizeEffort(effort: string): string {
  return effort
    .trim()
    .toLowerCase()
    .slice(0, 24)
    .replace(/[^a-z0-9_-]/g, '')
}

/** Default reasoning level for new conversations; 'off' (= none) if unconfigured. */
function defaultReasoningEffort(): string {
  const r = getAppSetting(CHAT_DEFAULT_REASONING_KEY)
  return typeof r === 'string' && r.trim() ? r : 'off'
}

/** Transport kind of a selection, used to resolve the harness contract outside the model factory. */
function providerKindOf(providerId: string): ChatProviderKind {
  return getProviderKind(getProvider(providerId))
}

/** Inspect a contract without recording a new execution in the fallback diagnostics. */
function harnessMetadataOptions() {
  return { metadataOnly: true, flags: captureHarnessFlags() }
}

/** Single filter for the Codex effort axis: the profile manifest, or the catalog when none is declared. */
function codexSerializableReasoningEfforts(modelId: string, efforts: readonly string[]): string[] {
  const reasoning = harnessFor('codex-subscription', modelId, {
    ...harnessMetadataOptions(),
    runtimeReasoningEfforts: efforts,
  }).reasoning
  return reasoning.manifestEfforts ? [...reasoning.effectiveEfforts] : [...efforts]
}

function makeSafeSend(wc: WebContents): SafeSend {
  return (channel, payload) => sendChatEvent(wc, channel, payload)
}

/** Global default (provider/model) for new conversations; null if unconfigured. */
function defaultSelection(): ChatModelRef | null {
  const providers = listAvailableChatProviders()
  if (providers.length === 0) return null
  const configured = configuredDefaultSelection(providers)
  if (configured) return configured
  const savedM = getAppSetting(CHAT_DEFAULT_MODEL_KEY)
  // Fallback: first provider with a key (or any first provider); empty modelId = user picks in the chip / auto-pick on send.
  const provider =
    providers.find((p) =>
      isCodexSubscriptionProvider(p.id)
        ? codexAuthSnapshot(subscriptionAccountId(p.id)).authenticated
        : isGitHubCopilotSubscriptionProvider(p.id)
          ? githubCopilotAuthSnapshot(subscriptionAccountId(p.id)).authenticated
          : isClaudeSubscriptionProvider(p.id)
            ? claudeAuthSnapshot(subscriptionAccountId(p.id)).authenticated
            : isGrokSubscriptionProvider(p.id)
              ? grokAuthSnapshot(subscriptionAccountId(p.id)).authenticated
              : isCursorSubscriptionProvider(p.id)
                ? cursorAuthSnapshot(subscriptionAccountId(p.id)).authenticated
                : isAntigravitySubscriptionProvider(p.id)
                  ? antigravityAuth.status(subscriptionAccountId(p.id)).authenticated
                  : hasApiKey(p.id)
    ) ?? providers[0]
  return { providerId: provider.id, modelId: savedM ?? '' }
}

/** A saved provider is still selectable: an existing account, or the active account of an existing provider. */
function selectableProviderExists(providers: readonly { id: string }[], providerId: string): boolean {
  return (
    providers.some((p) => p.id === providerId) || (isActiveAccountProviderId(providerId) && !!getProvider(providerId))
  )
}

/** The default model chosen in Settings, while its account still exists. */
function configuredDefaultSelection(providers: readonly { id: string }[]): ChatModelRef | null {
  const savedP = getAppSetting(CHAT_DEFAULT_PROVIDER_KEY)
  const savedM = getAppSetting(CHAT_DEFAULT_MODEL_KEY)
  return savedP && savedM && selectableProviderExists(providers, savedP)
    ? { providerId: savedP, modelId: savedM }
    : null
}

/**
 * Selection of a conversation that has not chosen one: the default model from Settings, else the model the person
 * last picked in any conversation (while its account exists), else the first connected account with no model yet.
 */
function inheritedSelection(): ChatModelRef | null {
  const providers = listAvailableChatProviders()
  const configured = configuredDefaultSelection(providers)
  if (configured) return configured
  const last = rememberedChatSelection()
  if (last && selectableProviderExists(providers, last.providerId)) return last
  return defaultSelection()
}

/** Effective global profile inherited by the Maestro parent and captured by named strategies. */
export function getGlobalMaestroOrchestratorProfile(): MaestroOrchestratorProfileV1 | null {
  const selection = defaultSelection()
  if (!selection?.providerId || !selection.modelId) return null
  return {
    ...selection,
    reasoning: defaultReasoningEffort(),
    fastMode: getAppFlag(CHAT_DEFAULT_FAST_MODE_KEY, false),
  }
}

/** A chat the person drives here, whose mode and model become the defaults of their next one; never a bot's. */
function choicesCarryToNewChats(conversationId: string): boolean {
  const conversation = getConversation(conversationId)
  return !!conversation && !conversation.botOrigin && !isBotMode()
}

/** Effective conversation selection: conversation prefs (if the provider still exists) → inherited selection. */
function selectionFor(conversationId: string): ChatModelRef | null {
  const prefs = getConvUiPrefs(conversationId).chat
  if (prefs?.providerId && getProvider(prefs.providerId)) {
    return { providerId: prefs.providerId, modelId: prefs.modelId ?? '' }
  }
  return inheritedSelection()
}

/**
 * Cold start for additional SLOTS: managers start without a cache and provisional snapshots return `connected:false`,
 * which would hide accounts from selectors and invalidate saved model selections until the user opens
 * Settings. Resolve status in the background — deduplicated per account — and publish auth-changed with
 * accountId for renderer reconciliation, mirroring the default account's schedule*ConfigRefresh helpers.
 */
const subscriptionAccountConfigRefreshes = new Set<string>()
function scheduleSubscriptionAccountConfigRefresh(providerId: string, accountId: string): void {
  if (subscriptionAccountConfigRefreshes.has(accountId)) return
  let refresh: (() => Promise<void>) | null = null
  if (isCodexSubscriptionProvider(providerId)) {
    if (getCodexSubscriptionManager(accountId).getStatusSnapshot()) return
    refresh = async () => broadcastCodexAccountAuth(accountId, await codexAuthStatus(false, undefined, accountId))
  } else if (isGitHubCopilotSubscriptionProvider(providerId)) {
    if (getGitHubCopilotSubscriptionManager(accountId).getStatusSnapshot()) return
    refresh = async () => broadcastGitHubCopilotAccountAuth(accountId, await githubCopilotAuthStatus(false, accountId))
  } else if (isClaudeSubscriptionProvider(providerId)) {
    if (getClaudeSubscriptionManager(accountId).getStatusSnapshot()) return
    refresh = async () => broadcastClaudeAccountAuth(accountId, await claudeAuthStatus(false, accountId))
  } else if (isGrokSubscriptionProvider(providerId)) {
    if (getGrokSubscriptionManager(accountId).getStatusSnapshot()) return
    refresh = async () => broadcastGrokAccountAuth(accountId, await grokAuthStatus(false, accountId))
  }
  if (!refresh) return
  subscriptionAccountConfigRefreshes.add(accountId)
  void refresh()
    .catch(() => undefined)
    .finally(() => subscriptionAccountConfigRefreshes.delete(accountId))
}

function backgroundCompactionConfig(): BackgroundCompactionConfig | undefined {
  const stored = getAppSetting(CHAT_BACKGROUND_COMPACTION_KEY)
  if (!stored) return undefined
  try {
    return parseBackgroundCompactionConfig(JSON.parse(stored)) ?? undefined
  } catch {
    return undefined
  }
}

/** Per-conversation background-compaction settings (a fleet bot's own), kept in memory by their owner. */
const backgroundCompactionOverrides = new Map<string, BackgroundCompactionConfig>()
const BACKGROUND_COMPACTION_DISABLED: BackgroundCompactionConfig = {
  enabled: false,
  intervalTokens: 100_000,
  selection: null,
}

/** The background-compaction settings that apply to one conversation: its own override, else the global one. */
function effectiveBackgroundCompactionConfig(conversationId: string): BackgroundCompactionConfig | undefined {
  return backgroundCompactionOverrides.get(conversationId) ?? backgroundCompactionConfig()
}

export async function fleetChatCommands(conversationId: string) {
  const conv = typeof conversationId === 'string' ? getConversation(conversationId) : undefined
  // Skills enter the palette WITHOUT bodies: choosing one only inserts `/name` into the draft; expansion happens
  // on send (startSend). Show only ENABLED, `user-invocable` skills.
  const skills = conv
    ? (await effectiveSkills(conv.cwd, conversationId))
        .filter((s) => s.userInvocable)
        .map((s) => ({
          name: s.name,
          description: s.description,
          ...(s.argumentHint ? { argumentHint: s.argumentHint } : {}),
          source: s.source,
        }))
    : []
  return {
    prompts: listUserPrompts(),
    project: conv && conv.scope !== 'standalone' ? await listProjectCommands(conv.cwd) : [],
    skills,
  }
}

export function fleetChatGetConvTools(conversationId: string): ChatConvTools {
  return typeof conversationId === 'string'
    ? convToolsFor(conversationId)
    : { app: false, mcpDisabled: [], imageGen: getAppFlag(IMAGE_GEN_FLAG, true) }
}

export function fleetChatSetConvTools(conversationId: string, patch: ChatConvToolsPatch): { ok: boolean } {
  if (typeof conversationId === 'string') {
    const cur = getConvUiPrefs(conversationId).chat?.tools ?? {}
    const { appGroups, mcpAccountsDisabled, ...rest } = patch ?? {}
    const accountsOff = Array.isArray(mcpAccountsDisabled)
      ? {
          mcpAccountsDisabled: [
            ...new Set(mcpAccountsDisabled.filter((key) => typeof key === 'string' && MCP_ACCOUNT_KEY.test(key))),
          ].slice(0, 500),
        }
      : {}
    // Group overrides merge per group, so pinning one group keeps the others inheriting the global setting.
    const groups =
      appGroups === undefined ? cur.appGroups : { ...cur.appGroups, ...sanitizeAppToolGroupPatch(appGroups) }
    patchConvChat(conversationId, {
      tools: { ...cur, ...rest, ...accountsOff, ...(groups ? { appGroups: groups } : {}) },
    })
  }
  return { ok: true }
}

export function fleetChatConfig(): Pick<ChatConfig, 'mcpServers' | 'appToolsEnabled' | 'imageGenEnabled'> {
  const config = buildConfig()
  return {
    mcpServers: config.mcpServers.map(({ id, name, transport, enabled }) => ({ id, name, transport, enabled })),
    appToolsEnabled: config.appToolsEnabled,
    imageGenEnabled: config.imageGenEnabled,
  }
}

/** Scheme and host of a URL, without path, query or credentials. */
function safeUrlHost(url: string): string {
  try {
    const parsed = new URL(url)
    return `${parsed.protocol}//${parsed.host}`
  } catch {
    return ''
  }
}

/** The sign-in Settings shows for a remote server; nothing for local or unreadable ones. */
function mcpAuthField(server: McpServer): Pick<McpServerInfo, 'oauth'> {
  const oauth = mcpOAuthField(server)
  return oauth ? { oauth } : {}
}

/** The saved key's last check, for API-key accounts only. */
function apiKeyCheckField(providerId: string): Pick<ChatProviderInfo, 'keyCheck'> {
  if (isManagedProvider(providerId)) return {}
  const keyCheck = currentApiKeyCheck(providerId)
  return keyCheck ? { keyCheck } : {}
}

function accountPoolName(kind: ChatSubscriptionAccountPoolKind, active: ChatProviderInfo | undefined): string {
  const t = tMain('main')
  const provider = (kind === 'claude-subscription' ? CLAUDE_SUBSCRIPTION_PROVIDER : CODEX_SUBSCRIPTION_PROVIDER).name
  return t('accountPool.providerNameWithAccount', {
    provider,
    account: active?.accountLabel?.trim() || t('accountPool.defaultAccountLabel'),
  })
}

/** The active-account entries of the providers with a rotation, named after the account a turn starts on now. */
export function listChatAccountPoolInfos(): ChatSubscriptionAccountPoolInfo[] {
  const providers = listAvailableChatProviders().map(
    (p): ChatProviderInfo => ({
      id: p.id,
      name: p.name,
      baseURL: p.baseURL,
      apiKeyPresent: false,
      ...(p.accountLabel ? { accountLabel: p.accountLabel } : {}),
    })
  )
  return accountPoolInfos(providers, accountPoolName, routerAccountPoolHealth())
}

function buildConfig(): ChatConfig {
  const codexStatus = codexAuthSnapshot()
  const githubCopilotStatus = githubCopilotAuthSnapshot()
  const claudeStatus = claudeAuthSnapshot()
  const grokStatus = grokAuthSnapshot()
  const backgroundCompaction = backgroundCompactionConfig()
  const providers: ChatProviderInfo[] = listAvailableChatProviders().map((p) => ({
    id: p.id,
    name: p.name,
    baseURL: p.baseURL,
    apiKeyPresent: isManagedProvider(p.id) ? false : hasApiKey(p.id),
    ...(isCodexSubscriptionProvider(p.id)
      ? {
          builtIn: true,
          connected: p.accountId ? codexAuthSnapshot(p.accountId).authenticated : codexStatus.authenticated,
        }
      : isGitHubCopilotSubscriptionProvider(p.id)
        ? {
            builtIn: true,
            connected: p.accountId
              ? githubCopilotAuthSnapshot(p.accountId).authenticated
              : githubCopilotStatus.authenticated,
          }
        : isClaudeSubscriptionProvider(p.id)
          ? {
              builtIn: true,
              connected: p.accountId ? claudeAuthSnapshot(p.accountId).authenticated : claudeStatus.authenticated,
            }
          : isGrokSubscriptionProvider(p.id)
            ? {
                builtIn: true,
                connected: p.accountId ? grokAuthSnapshot(p.accountId).authenticated : grokStatus.authenticated,
              }
            : isCursorSubscriptionProvider(p.id)
              ? {
                  builtIn: true,
                  connected: cursorAuthSnapshot(p.accountId ?? null).authenticated,
                }
              : isAntigravitySubscriptionProvider(p.id)
                ? {
                    builtIn: true,
                    connected: antigravityAuth.status(p.accountId ?? null).authenticated,
                  }
                : { connected: hasApiKey(p.id), ...apiKeyCheckField(p.id) }),
    ...(p.kind ? { kind: getProviderKind(p) } : {}),
    ...(p.accountId ? { accountId: p.accountId } : {}),
    ...(p.accountLabel ? { accountLabel: p.accountLabel } : {}),
  }))
  const config: ChatConfig = {
    providers,
    presets: PROVIDER_PRESETS,
    mcpServers: listRuntimeMcpServers({ includeInactivePlugins: true }).map((s) => ({
      id: s.id,
      name: s.name,
      transport: s.transport,
      enabled: s.enabled,
      unavailable: s.unavailable === true,
      // Plugin servers expand local paths and user inputs: show where they go, not their launch details.
      url: s.origin ? (s.url ? safeUrlHost(s.url) : undefined) : s.url,
      command: s.origin ? (s.command ? path.basename(s.command) : undefined) : s.command,
      ...(s.origin ? { plugin: { key: s.origin.pluginKey, displayName: s.origin.pluginName } } : {}),
      ...mcpAuthField(s),
    })),
    appToolsEnabled: globalAppToolsEnabled(),
    appToolGroups: globalAppToolGroups(),
    imageGenEnabled: getAppFlag(IMAGE_GEN_FLAG, true),
    imageGenProvider: getImageGenProvider(),
    generatedInterfacesEnabled: generatedInterfacesEnabled(),
    webSearch: { provider: getWebSearchProvider(), keys: webSearchKeysPresent() },
    bashFiltersEnabled: getAppFlag('chat.bashFilters', true),
    openAIHarnessEnabled: getAppFlag('chat.openAIHarness', true),
    astraHarnessEnabled: getAppFlag('chat.astraHarness', true),
    storageMode: apiKeyStorageMode(),
    defaultSelection: defaultSelection(),
    defaultReasoning: defaultReasoningEffort(),
    defaultFastMode: getAppFlag(CHAT_DEFAULT_FAST_MODE_KEY, false),
    memory: readMemorySettings(),
    ...(backgroundCompaction ? { backgroundCompaction } : {}),
    imageInterpreter: getImageInterpreter(),
    subscriptionFailover: {
      supportedKinds: [...SUPPORTED_FAILOVER_KINDS],
      routes: [],
    },
    subscriptionAccountPools: accountPoolInfos(providers, accountPoolName, routerAccountPoolHealth()),
    modelFallback: getModelFallbackConfig(),
  }
  scheduleCodexConfigRefresh(codexStatus)
  scheduleGitHubCopilotConfigRefresh(githubCopilotStatus)
  scheduleClaudeConfigRefresh(claudeStatus)
  scheduleGrokConfigRefresh(grokStatus)
  for (const provider of config.providers) {
    if (provider.accountId) scheduleSubscriptionAccountConfigRefresh(provider.id, provider.accountId)
  }
  return config
}

async function bestEffortWithin<T>(promise: Promise<T>, timeoutMs: number, fallback: T): Promise<T> {
  let timer: NodeJS.Timeout | null = null
  try {
    return await Promise.race([
      promise,
      new Promise<T>((resolve) => {
        timer = setTimeout(() => resolve(fallback), timeoutMs)
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

async function runnerCapabilityMetaFallback(providerId: string, modelId: string): Promise<ChatModelMeta | null> {
  const accountId = subscriptionAccountId(resolveAccountPoolProviderId(providerId))
  if (isCodexSubscriptionProvider(providerId)) {
    const model = (
      await getCodexSubscriptionManager(accountId)
        .listModels()
        .catch(() => [])
    ).find((candidate) => candidate.id === modelId || candidate.model === modelId)
    if (!model) return null
    const reasoningEfforts = model.supportedReasoningEfforts?.map((option) => option.reasoningEffort) ?? []
    const fastModeCapability =
      (model.serviceTiers ?? []).some(
        (tier) =>
          tier.id.toLowerCase() === 'priority' || tier.id.toLowerCase() === 'fast' || tier.name.toLowerCase() === 'fast'
      ) ||
      /^(priority|fast)$/i.test(model.defaultServiceTier ?? '') ||
      (model.legacySpeedTiers ?? []).some((tier) => /^(priority|fast)$/i.test(tier))
    return {
      reasoning: reasoningEfforts.length > 0,
      reasoningEfforts,
      fastModeCapability,
      nativeUltraMode:
        harnessFor('codex-subscription', modelId, harnessMetadataOptions()).reasoning.nativeUltra &&
        reasoningEfforts.includes('ultra'),
    }
  }
  if (isGitHubCopilotSubscriptionProvider(providerId)) {
    const model = (
      await getGitHubCopilotSubscriptionManager(accountId)
        .listModels()
        .catch(() => [])
    ).find((candidate) => candidate.id === modelId)
    return model
      ? {
          reasoning: model.capabilities.supports.reasoningEffort,
          reasoningEfforts: model.supportedReasoningEfforts ?? [],
          fastModeCapability: false,
        }
      : null
  }
  if (isClaudeSubscriptionProvider(providerId)) {
    const model = (
      await getClaudeSubscriptionManager(accountId)
        .listModels()
        .catch(() => [])
    ).find((candidate) => candidate.value === modelId || candidate.resolvedModel === modelId)
    if (!model) return null
    const reasoningEfforts = model.supportedEffortLevels ?? []
    return {
      reasoning:
        model.supportsEffort === true || model.supportsAdaptiveThinking === true || reasoningEfforts.length > 0,
      reasoningEfforts,
      fastModeCapability: model.supportsFastMode === true,
    }
  }
  if (isGrokSubscriptionProvider(providerId)) {
    return { ...grokReasoningMeta(modelId, null), fastModeCapability: true }
  }
  if (isCursorSubscriptionProvider(providerId)) {
    const model = (
      await getCursorSubscriptionManager(accountId)
        .listModels()
        .catch(() => [])
    ).find((candidate) => candidate.id === modelId)
    if (!model) return null
    const fastParam = findCursorFastParameter(model)
    return {
      reasoning: cursorReasoningEfforts(model).length > 0,
      reasoningEfforts: cursorReasoningEfforts(model),
      fastModeCapability: Boolean(fastParam && pickFastOnValue(fastParam)),
    }
  }
  if (isAntigravitySubscriptionProvider(providerId)) {
    const manager = getAntigravitySubscriptionManager(accountId)
    if (!manager.getStatus().authenticated) return null
    const entry = (await manager.listModels().catch(() => [])).find((candidate) => candidate.id === modelId)
    if (!entry) return null
    const meta = antigravityModelMeta(entry)
    return { reasoning: meta.reasoning, reasoningEfforts: meta.reasoningEfforts, fastModeCapability: false }
  }

  return null
}

/** Return usable models per provider, including authenticated built-in account slots. */
export async function listChatExecutionModels(
  options: {
    refreshSubscriptionAuth?: boolean
    /** Executable runner catalog: excludes BYOK but preserves explicitly selectable built-in account slots. */
    portableExecutionOnly?: boolean
    /** An unavailable runtime must not block other providers in the shared catalog. */
    subscriptionProviderTimeoutMs?: number
  } = {}
): Promise<Array<{ id: string; name: string; models: string[] }>> {
  const providers = listAvailableChatProviders().filter(
    (provider) => !options.portableExecutionOnly || isPortableExecutionProviderId(provider.id)
  )
  const withKey = providers.filter((p) => !isSubscriptionProvider(p.id) && hasApiKey(p.id))
  const custom = await Promise.all(
    withKey.map(async (p) => {
      const models = await fetchModels(p.id)
      return {
        id: p.id,
        name: p.name,
        models: options.refreshSubscriptionAuth ? filterChatModelsSnapshot(models) : await filterChatModels(models),
      }
    })
  )
  // Use only the known snapshot unless explicit refresh was requested, avoiding accidental runtime startup.
  // Built-ins are represented once per account.
  const builtIns = (
    await Promise.all(
      providers
        .filter((provider) => isSubscriptionProvider(provider.id))
        .map((provider): Promise<{ id: string; name: string; models: string[] } | null> => {
          const load = async (): Promise<{ id: string; name: string; models: string[] } | null> => {
            const accountId = subscriptionAccountId(provider.id)
            if (isCodexSubscriptionProvider(provider.id)) {
              const status = options.refreshSubscriptionAuth
                ? await codexAuthStatus(false, undefined, accountId).catch(() => codexAuthSnapshot(accountId))
                : codexAuthSnapshot(accountId)
              if (!status.authenticated) return null
              const models = await getCodexSubscriptionManager(accountId)
                .listModels()
                .catch(() => [])
              return {
                id: provider.id,
                name: provider.name,
                models: models
                  .filter((model) => !model.hidden && model.inputModalities.includes('text'))
                  .map((model) => model.id),
              }
            }
            if (isGitHubCopilotSubscriptionProvider(provider.id)) {
              const status = options.refreshSubscriptionAuth
                ? await githubCopilotAuthStatus(false, accountId).catch(() => githubCopilotAuthSnapshot(accountId))
                : githubCopilotAuthSnapshot(accountId)
              if (!status.authenticated) return null
              const models = await getGitHubCopilotSubscriptionManager(accountId)
                .listModels()
                .catch(() => [])
              return {
                id: provider.id,
                name: provider.name,
                models: filterChatModelsSnapshot(
                  models.filter((model) => model.policy?.state !== 'disabled').map((model) => model.id)
                ),
              }
            }
            if (isClaudeSubscriptionProvider(provider.id)) {
              const status = options.refreshSubscriptionAuth
                ? await claudeAuthStatus(false, accountId).catch(() => claudeAuthSnapshot(accountId))
                : claudeAuthSnapshot(accountId)
              if (!status.authenticated) return null
              const models = await getClaudeSubscriptionManager(accountId)
                .listModels()
                .catch(() => [])
              return {
                id: provider.id,
                name: provider.name,
                models: filterChatModelsSnapshot(models.map((model) => model.value)),
              }
            }
            if (isGrokSubscriptionProvider(provider.id)) {
              const status = options.refreshSubscriptionAuth
                ? await grokAuthStatus(false, accountId).catch(() => grokAuthSnapshot(accountId))
                : grokAuthSnapshot(accountId)
              if (!status.authenticated) return null
              const models = await getGrokSubscriptionManager(accountId)
                .listModels()
                .catch(() => [])
              return {
                id: provider.id,
                name: provider.name,
                models: filterChatModelsSnapshot(models.map((model) => model.id)),
              }
            }
            if (isCursorSubscriptionProvider(provider.id)) {
              const status = options.refreshSubscriptionAuth
                ? await cursorAuthStatus(false, accountId).catch(() => cursorAuthSnapshot(accountId))
                : cursorAuthSnapshot(accountId)
              if (!status.authenticated) return null
              const models = await getCursorSubscriptionManager(accountId)
                .listModels()
                .catch(() => [])
              return {
                id: provider.id,
                name: provider.name,
                models: filterChatModelsSnapshot(models.map((model) => model.id)),
              }
            }
            if (isAntigravitySubscriptionProvider(provider.id)) {
              if (!antigravityAuth.status(accountId).authenticated) return null
              const models = await getAntigravitySubscriptionManager(accountId)
                .listModels()
                .catch(() => [])
              return {
                id: provider.id,
                name: provider.name,
                models: filterChatModelsSnapshot(models.map((model) => model.id)),
              }
            }
            return null
          }
          return options.subscriptionProviderTimeoutMs
            ? bestEffortWithin(load(), options.subscriptionProviderTimeoutMs, null)
            : load()
        })
    )
  ).filter((provider): provider is { id: string; name: string; models: string[] } => provider !== null)
  return [...builtIns, ...custom]
}

/**
 * Minimal catalog a cloud runner may publish. It includes the operator-configured provider label so an authorized
 * user can distinguish account slots, but excludes base URLs, keys, fingerprints, and native provider state.
 */
export async function listChatRunnerCapabilities(
  includeApiProviders = false
): Promise<
  Array<{ providerId: string; providerLabel: string; modelId: string; reasoningEfforts: string[]; fastMode: boolean }>
> {
  const providers = await listChatExecutionModels({
    refreshSubscriptionAuth: true,
    portableExecutionOnly: !includeApiProviders,
    subscriptionProviderTimeoutMs: 8_000,
  })
  const pairs = providers.flatMap((provider) =>
    provider.models.map((modelId) => ({ providerId: provider.id, providerLabel: provider.name, modelId }))
  )
  const output: Array<{
    providerId: string
    providerLabel: string
    modelId: string
    reasoningEfforts: string[]
    fastMode: boolean
  }> = []
  let cursor = 0
  const workers = Array.from({ length: Math.min(8, pairs.length) }, async () => {
    for (;;) {
      const index = cursor++
      const pair = pairs[index]
      if (!pair) return
      let meta: ChatModelMeta | null = null
      try {
        meta = await bestEffortWithin(
          effectiveModelMeta(pair.modelId, pair.providerId).then((result) => result.meta),
          2_000,
          null
        )
        if (!meta)
          meta = await bestEffortWithin(runnerCapabilityMetaFallback(pair.providerId, pair.modelId), 2_000, null)
      } catch {
        /* The pair remains executable without a reasoning override; the remote catalog degrades conservatively. */
      }
      const efforts =
        meta?.reasoning === true
          ? meta.reasoningEfforts?.length
            ? meta.reasoningEfforts
            : [...DEFAULT_REASONING_EFFORTS]
          : []
      output[index] = {
        ...pair,
        reasoningEfforts: [...new Set(efforts.map((effort) => effort.trim()).filter(Boolean))],
        fastMode: meta?.fastModeCapability === true,
      }
    }
  })
  // The array is filled by index; on cold start return discovered pairs and let slow runtimes
  // warm up in the background. Catalog SWR will probe again without blocking model selection for minutes.
  await bestEffortWithin(
    Promise.all(workers).then(() => undefined),
    8_000,
    undefined
  )
  return output.filter(Boolean)
}

function toRequestPayload(req: PermissionRequest): Extract<ChatPermissionEvent, { kind: 'request' }> {
  return {
    kind: 'request',
    request: {
      id: req.id,
      conversationId: req.conversationId,
      toolCallId: req.toolCallId,
      toolName: req.toolName ?? req.action,
      action: req.action,
      title: req.title,
      resources: req.resources,
      ...(req.preview ? { preview: req.preview } : {}),
      ...(req.save?.length && !remoteChatPolicy(req.conversationId) ? { allowAlways: true } : {}),
    },
  }
}

/** Minimal live snapshot for a remounted ChatView; history still comes from chat-store. */
export function chatRuntimeState(conversationId: string): ChatRuntimeState {
  void maybeScheduleBackgroundCompaction(conversationId)
  const run = active.get(conversationId)
  return {
    streaming: active.has(conversationId) || pendingConversationOperations.has(conversationId),
    ...(currentMaestroOrchestratorTurn(conversationId)?.space === 'backstage' ? { backstage: true } : {}),
    compacting: pendingConversationOperations.get(conversationId)?.compacting === true,
    backgroundCompaction: backgroundCompactionStatus(conversationId),
    pendingPermissions: getBroker()
      .pendingFor(conversationId)
      .map((request) => toRequestPayload(request).request),
    pendingQuestions: getQuestionBroker().pendingQuestionsFor(conversationId),
    queuedMessages: chatMessageQueue.list(conversationId),
    midTurnSteering: run?.midTurnSteering === true,
    liveReasoningUpdate: run?.liveReasoningUpdate === true,
    liveReasoningEfforts: run?.liveReasoningEfforts ?? [],
    liveReasoningReset: run?.liveReasoningReset === true,
    activeHarnessProfile: run?.activeHarnessProfile ?? null,
  }
}

/** Connects the broker to active conversations (asked → prompt + awaiting; resolved → dismiss + transition). */
function wireBroker(b: PermissionBroker): void {
  b.on('asked', (req: PermissionRequest) => {
    const run = active.get(req.conversationId)
    if (!run) return
    run.send(`chat:permission:${req.conversationId}`, toRequestPayload(req))
    // The turn waits for the person: the conversation says so wherever it is listed, as a pending question does.
    savedDeps?.emitStatus(
      req.conversationId,
      'waiting',
      hasActiveMaestroWorkerTurn(req.conversationId) ? { maestroWorker: true } : undefined
    )
    if (req.toolCallId) {
      const ev: ChatStreamEvent = {
        kind: 'tool-state',
        messageId: run.messageId,
        toolCallId: req.toolCallId,
        state: { status: 'awaiting-permission', title: req.title },
      }
      run.send(`chat:delta:${req.conversationId}`, ev)
    }
  })
  b.on(
    'resolved',
    (ev: { conversationId: string; toolCallId?: string; requestId: string; decision: 'allow' | 'deny' }) => {
      const run = active.get(ev.conversationId)
      if (!run) return
      const resolved: ChatPermissionEvent = {
        kind: 'resolved',
        requestId: ev.requestId,
        toolCallId: ev.toolCallId,
        decision: ev.decision,
      }
      run.send(`chat:permission:${ev.conversationId}`, resolved)
      // The request may still be listed while it resolves; the turn waits as long as another one is. A stopped turn
      // rejects its requests before it ends, so the status it ends with comes after this one.
      const othersPending = b.pendingFor(ev.conversationId).some((request) => request.id !== ev.requestId)
      if (!othersPending) {
        const nextStatus: ConversationStatus =
          getQuestionBroker().pendingFor(ev.conversationId).length > 0 ? 'asking' : 'working'
        try {
          updateConversationStatus(ev.conversationId, nextStatus)
        } catch {
          /* The conversation may no longer exist in the store. */
        }
        savedDeps?.emitStatus(
          ev.conversationId,
          nextStatus,
          hasActiveMaestroWorkerTurn(ev.conversationId) ? { maestroWorker: true } : undefined
        )
      }
      if (ev.toolCallId && ev.decision === 'allow') {
        const stateEv: ChatStreamEvent = {
          kind: 'tool-state',
          messageId: run.messageId,
          toolCallId: ev.toolCallId,
          state: { status: 'running' },
        }
        run.send(`chat:delta:${ev.conversationId}`, stateEv)
      }
      // deny: the runner also emits tool-state 'denied' through tool-error (idempotent).
    }
  )
}

/** Effective conversation permission mode: conversation prefs → global Chat default. */
export function permModeFor(conversationId: string): 'full' | 'ask' | 'auto' {
  const m = getConvUiPrefs(conversationId).chat?.permMode
  if (m === 'full' || m === 'ask' || m === 'auto') return m
  const configured = getAppSetting('chat.defaultPermissionMode')
  if (configured === 'full' || configured === 'ask' || configured === 'auto') return configured
  const migrated = getAppFlag('yoloMode', true) ? 'full' : 'ask'
  setAppSetting('chat.defaultPermissionMode', migrated)
  return migrated
}

/** Base conversation ruleset for the mode. */
function rulesetFor(conversationId: string): Ruleset {
  const base =
    permModeFor(conversationId) === 'full'
      ? YOLO_RULESET
      : permModeFor(conversationId) === 'auto'
        ? AUTO_RULESET
        : BYOK_DEFAULT_RULESET
  return isBotMode()
    ? [...base, ...BOT_MEMORY_WRITE_RULES, ...BOT_DESKTOP_READ_RULES, ...BOT_RUNNER_READ_RULES, ...BOT_SKILL_READ_RULES]
    : base
}

/** Effective conversation behavior mode (default agent). */
function modeFor(conversationId: string): ChatMode {
  return normalizeChatMode(getConvUiPrefs(conversationId).chat?.mode)
}

/** Single structural behavior resolver used by admission, compatibility checks and every runtime. */
function behaviorFor(conversationId: string): ChatBehavior {
  return resolveChatBehavior(getConversation(conversationId)?.experience, modeFor(conversationId))
}

/** Persisted working mode of a conversation (default agent). */
export function conversationChatMode(conversationId: string): ChatMode {
  return modeFor(conversationId)
}

/** Sets conversation behavior mode (used by index when approving a plan → return to agent). */
export function setChatMode(conversationId: string, mode: ChatMode): void {
  if (getConversation(conversationId)?.experience === 'maestro') return
  patchConvChat(conversationId, { mode })
}

/**
 * Ends orchestration without forking or rewriting history. Admission is synchronous in the main process, so checking
 * the host-owned pending/active registries before the compare-and-set prevents a new turn from crossing the boundary.
 */
export function convertMaestroConversationToStandard(conversationId: string): MaestroToStandardResult {
  const conversation = getConversation(conversationId)
  if (!conversation) return { ok: false, error: 'invalid-conversation' }
  if (conversation.experience !== 'maestro') return { ok: false, error: 'not-maestro' }
  if (incompleteMigrationForConversation(conversationId)) {
    return { ok: false, error: 'conversation-migrating' }
  }
  if (
    active.has(conversationId) ||
    pendingConversationOperations.has(conversationId) ||
    (conversation.status !== 'idle' && conversation.status !== 'ready' && conversation.status !== 'error')
  ) {
    return { ok: false, error: 'conversation-busy' }
  }

  const converted = updateConversationExperience(conversationId, 'maestro', 'standard')
  if (converted) {
    // A standard chat has no orchestrator to take an answer.
    withdrawMaestroDecisions(conversationId, 'left-maestro')
    return { ok: true }
  }
  return getConversation(conversationId)
    ? { ok: false, error: 'not-maestro' }
    : { ok: false, error: 'invalid-conversation' }
}

/** Starts orchestration in place and pins the currently effective model without rewriting the Standard transcript. */
export function convertStandardConversationToMaestro(conversationId: string): StandardToMaestroResult {
  const conversation = getConversation(conversationId)
  if (!conversation) return { ok: false, error: 'invalid-conversation' }
  if (conversation.experience !== 'standard') return { ok: false, error: 'not-standard' }
  if (incompleteMigrationForConversation(conversationId)) {
    return { ok: false, error: 'conversation-migrating' }
  }
  if (
    active.has(conversationId) ||
    pendingConversationOperations.has(conversationId) ||
    (conversation.status !== 'idle' && conversation.status !== 'ready' && conversation.status !== 'error')
  ) {
    return { ok: false, error: 'conversation-busy' }
  }

  const selection = selectionFor(conversationId)
  let converted = false
  transaction(() => {
    converted = updateConversationExperience(conversationId, 'standard', 'maestro')
    if (converted && selection?.providerId && selection.modelId) {
      patchConvChat(conversationId, { providerId: selection.providerId, modelId: selection.modelId })
    }
  })
  if (converted) return { ok: true }
  return getConversation(conversationId)
    ? { ok: false, error: 'not-standard' }
    : { ok: false, error: 'invalid-conversation' }
}

/** Exactly what the composer shows about a conversation, and therefore what a change has to announce. */
const COMPOSER_SETTINGS = ['providerId', 'modelId', 'reasoning', 'fastMode', 'permMode', 'mode'] as const

/** Merges into ui_prefs.chat (patchConvUiPrefs is shallow at the first level → preserve other fields). */
function patchConvChat(conversationId: string, partial: Record<string, unknown>): void {
  const cur = getConvUiPrefs(conversationId).chat ?? {}
  const next = { ...cur, ...partial }
  patchConvUiPrefs(conversationId, { chat: next })
  /**
   * The person at the composer is not the only one who writes these: a fleet bot configures its
   * conversation, a project chat freezes a selection, and a failover moves the account mid-turn. Announcing the
   * change keeps the pickers showing what the next turn will actually use. A write that moved nothing
   * announces nothing, so a read that rewrites the same fallback cannot loop.
   */
  const settled = next as NonNullable<ConvUiPrefs['chat']>
  if (COMPOSER_SETTINGS.some((key) => cur[key] !== settled[key])) publishConvChatSettings(conversationId)
}

/**
 * Tell the window to read this conversation's composer settings again. Callers that replace `ui_prefs.chat`
 * wholesale — a fleet bot, a project chat worker — announce it themselves; a read that
 * rewrites the same values announces nothing, so this can never feed itself.
 */
export function publishConvChatSettings(conversationId: string): void {
  sendToMainRenderers(`chat:settings:${conversationId}`)
}

/**
 * Persists a server-side turn's frozen selection before revealing the conversation to the renderer. Start
 * repeats this patch inside the admission reservation; this early step only prevents provisional UI.
 */
export function primeChatTurnSelection(
  conversationId: string,
  selection: { providerId: string; modelId: string; reasoning?: string; fastMode?: boolean }
): void {
  const previous = getConvUiPrefs(conversationId).chat
  const changed = previous?.providerId !== selection.providerId || previous?.modelId !== selection.modelId
  patchConvChat(conversationId, {
    providerId: selection.providerId,
    modelId: selection.modelId,
    reasoning: selection.reasoning || 'off',
    fastMode: selection.fastMode === true,
    ...(changed ? { imagesUnsupported: false } : {}),
  })
}

/** Resolved conversation tool state (app-tools + app-tool groups + disabled MCP servers + image generation). */
function convToolsFor(conversationId: string): ChatConvTools {
  const t = getConvUiPrefs(conversationId).chat?.tools
  const appAccess = resolveAppToolAccess(conversationId)
  return {
    app: appAccess.enabled,
    appGroups: appAccess.groups,
    mcpDisabled: t?.mcpDisabled ?? [],
    imageGen: imageGenEnabledFor(conversationId),
    pluginMcpServers: listRuntimeMcpServers({ conversationId })
      .filter((server) => server.origin)
      .map((server) => server.id),
    mcpAccounts: conversationAccountChoices(conversationId, t?.mcpAccountsDisabled ?? []),
    mcpAccountsDisabled: t?.mcpAccountsDisabled ?? [],
  }
}

/** Servers with several accounts in a conversation's scope, for turning accounts on or off in it. */
function conversationAccountChoices(conversationId: string, disabled: readonly string[]): ChatConvTools['mcpAccounts'] {
  const off = new Set(disabled)
  return listRuntimeMcpServers({ conversationId }).flatMap((server) => {
    if (!server.enabled || server.unavailable || server.transport === 'stdio') return []
    const accounts = activeMcpOAuthAccounts(server, conversationId)
    if (accounts.length < 2) return []
    return [
      {
        serverId: server.id,
        serverName: server.name,
        accounts: accounts.map((account) => ({
          id: account.id,
          label: account.label,
          enabled: !off.has(`${server.id}#${account.id}`),
        })),
      },
    ]
  })
}

const MCP_ACCOUNT_KEY = /^(mcp_[0-9a-f-]{36}|plg_[0-9a-f]{20})#acc_[0-9a-f]{12}$/

function getBroker(): PermissionBroker {
  if (!broker) {
    broker = new PermissionBroker({ rulesetFor })
    wireBroker(broker)
  }
  return broker
}

/** Shared executor boundary for host workflows that reuse Chat subagents outside a model tool call. */
export function getChatPermissionBroker(): PermissionBroker {
  return getBroker()
}

/** The person's reply to a permission request, as the window's prompt sends it (`chat:permission-respond`). */
export function replyChatPermission(requestId: string, reply: PermissionReply, message?: string): void {
  getBroker().reply({ requestId, reply, message })
}

/** The person's answers to an ask_question card, as the window sends them (`chat:question-respond`). */
export function replyChatQuestion(toolCallId: string, answers: string[][]): void {
  // A pinned Maestro decision is answered as the question it is shown as on phones, by the assistant and by voice.
  const pinned = parseMaestroDecisionCallId(toolCallId)
  if (!pinned) return getQuestionBroker().reply(toolCallId, answers)
  const decision = getMaestroDecision(pinned.decisionId)
  if (decision) answerMaestroDecision({ ...pinned, answer: maestroDecisionAnswerFrom(decision, answers) })
}

/** What a conversation waits for from the person, read without the side effects of `chatRuntimeState`. */
export function chatPendingInteractions(conversationId: string): {
  permissions: ChatPermissionRequest[]
  questions: PendingChatQuestion[]
} {
  return {
    permissions: getBroker()
      .pendingFor(conversationId)
      .map((request) => toRequestPayload(request).request),
    questions: getQuestionBroker().pendingQuestionsFor(conversationId),
  }
}

/** ask_question broker (round trip from toolCallId to answers; the card comes from the part). Event wiring here
 * only reflects conversation STATUS: pending question → 'asking' (sound + badge + "?"); answered → 'working'. */
export function getChatQuestionBroker(): QuestionBroker {
  if (!questionBroker) {
    questionBroker = new QuestionBroker()
    // Questions asked from inside a tool other than ask_question have no card of their own: publish the list.
    const publishPending = (conversationId: string) =>
      active.get(conversationId)?.send(`chat:delta:${conversationId}`, {
        kind: 'questions-pending',
        questions: questionBroker!.pendingQuestionsFor(conversationId),
      } satisfies ChatStreamEvent)
    questionBroker.on('asked', ({ conversationId }: { conversationId: string }) => {
      if (active.has(conversationId)) {
        savedDeps?.emitStatus(
          conversationId,
          'asking',
          hasActiveMaestroWorkerTurn(conversationId) ? { maestroWorker: true } : undefined
        )
      }
      publishPending(conversationId)
    })
    questionBroker.on('answered', ({ conversationId }: { conversationId: string }) => {
      // Return to 'working' only when NO other question is pending in this conversation.
      if (active.has(conversationId) && questionBroker!.pendingFor(conversationId).length === 0) {
        try {
          updateConversationStatus(conversationId, 'working')
        } catch {
          /* The conversation may no longer exist in the store. */
        }
        savedDeps?.emitStatus(
          conversationId,
          'working',
          hasActiveMaestroWorkerTurn(conversationId) ? { maestroWorker: true } : undefined
        )
      }
      publishPending(conversationId)
    })
  }
  return questionBroker
}

const getQuestionBroker = getChatQuestionBroker

/**
 * The manual limit in effect, already applied to `contextWindow`. Runtimes that report their real ceiling during a
 * turn (Claude, Copilot) would otherwise replace it as the meter's denominator, so the meter caps them with it.
 */
function manualContextLimitMeta(
  limit: number | undefined,
  effective: number | undefined
): Pick<ChatModelMeta, 'contextLimit'> {
  return limit && effective ? { contextLimit: effective } : {}
}

/**
 * Claude's window comes from its runtime target, which ignores the manual limit of the logical model. Apply it so
 * the preflight and the turn compact at the same budget the meter shows. `null` (window not observed yet) stays
 * `null` without a limit: callers distinguish it from `undefined`.
 */
function claudeWindowWithManualLimit(selection: ChatModelRef, window: number | null | undefined): number | null {
  const limited = resolveContextWindow({
    limit: getContextLimit(selection.providerId, selection.modelId),
    providerWindow: window ?? undefined,
  })
  return limited ?? null
}

/**
 * Model metadata with the EFFECTIVE WINDOW resolved by precedence: `clamp(userLimit, ceiling)`, where
 * `ceiling = providerWindow (/models/runtime) ?? modelsDevWindow`. Pricing requires an exact host→provider models.dev match;
 * custom/proxy retains capabilities but has unknown pricing. No providerId → canonical metadata (compat). Also powers
 * auto-compact to keep them aligned. Returns raw sources too (so the UI can show the actual ceiling).
 */
export async function effectiveModelMeta(
  modelId: string,
  providerId?: string,
  signal?: AbortSignal
): Promise<{ meta: ChatModelMeta | null; providerWindow?: number; catalogWindow?: number; limit?: number }> {
  signal?.throwIfAborted()
  if (!providerId) {
    const canonical = await getModelMeta(modelId)
    signal?.throwIfAborted()
    return { meta: canonical, catalogWindow: canonical?.contextWindow }
  }

  const canonical = await getModelMeta(modelId)
  signal?.throwIfAborted()
  const subscriptionAccount = subscriptionAccountId(resolveAccountPoolProviderId(providerId))

  if (isCodexSubscriptionProvider(providerId)) {
    const manager = getCodexSubscriptionManager(subscriptionAccount)
    const codexModel = (await manager.listModels().catch(() => [])).find(
      (model) => model.id === modelId || model.model === modelId
    )
    const catalogWindow = canonical?.contextWindow
    // models.dev describes the public API (currently advertising up to 1.1M), not the Codex subscription product.
    // For this provider, only the runtime's dynamic catalog metadata can define the denominator.
    const limit = getContextLimit(providerId, modelId)
    const initialContext = resolveCodexContextWindow({ model: codexModel, userLimit: limit })
    const observed =
      initialContext.requestedNominal != null
        ? manager.getObservedModelContextWindowObservation?.(modelId, initialContext.requestedNominal)
        : undefined
    const resolvedContext = resolveCodexContextWindow({
      model: codexModel,
      userLimit: limit,
      sameRequestObservation: observed,
    })
    // This is nominal by design: the popover's value is exactly what we send as `model_context_window`.
    const providerWindow = resolvedContext.maxNominal ?? undefined
    const effective = resolvedContext.effectiveEstimate ?? undefined
    const reasoningEfforts = codexModel?.supportedReasoningEfforts?.map((option) => option.reasoningEffort) ?? []
    const nativeUltraProfile = harnessFor('codex-subscription', codexModel?.model ?? modelId, harnessMetadataOptions())
      .reasoning.nativeUltra
    const nativeUltraMode = Boolean(
      codexModel?.supportedReasoningEfforts?.some(
        (option) =>
          option.reasoningEffort === 'ultra' && (nativeUltraProfile || /delegat|subagent/i.test(option.description))
      )
    )
    const fastModeCapability = Boolean(
      codexModel &&
        ((codexModel.serviceTiers ?? []).some(
          (tier) =>
            tier.id.toLowerCase() === 'priority' ||
            tier.id.toLowerCase() === 'fast' ||
            tier.name.toLowerCase() === 'fast'
        ) ||
          /^(priority|fast)$/i.test(codexModel.defaultServiceTier ?? '') ||
          (codexModel.legacySpeedTiers ?? []).some((tier) => /^(priority|fast)$/i.test(tier)))
    )
    const canonicalFields = canonical ? { ...canonical } : {}
    // Prevent the spread from reintroducing the public API window before the runtime cache exists.
    delete canonicalFields.contextWindow
    // Even when both catalogs are temporarily unavailable, expose the explicit false so the generic meter does
    // not infer editability from an omitted metadata object.
    const meta: ChatModelMeta = {
      ...canonicalFields,
      ...(effective != null ? { contextWindow: effective } : {}),
      ...manualContextLimitMeta(resolvedContext.configurable ? limit : undefined, effective),
      ...(reasoningEfforts.length ? { reasoning: true, reasoningEfforts } : {}),
      // Without a runtime-published nominal maximum the existing popover must stay locked; models.dev is
      // informational only for Codex Subscription and cannot authorize a synthetic 1M request.
      contextLimitEditable: resolvedContext.configurable,
      ...(codexModel
        ? {
            vision: (codexModel.inputModalities ?? []).includes('image'),
            chatCapable: true,
            fastModeCapability,
            nativeUltraMode,
          }
        : {}),
    }
    return { meta, providerWindow, catalogWindow, limit }
  }

  if (isGitHubCopilotSubscriptionProvider(providerId)) {
    const copilotModel = (
      await getGitHubCopilotSubscriptionManager(subscriptionAccount)
        .listModels()
        .catch(() => [])
    ).find((model) => model.id === modelId)
    const catalogWindow = canonical?.contextWindow
    const providerWindow = copilotModel?.capabilities.limits.max_context_window_tokens || undefined
    const limit = getContextLimit(providerId, modelId)
    const effective = resolveContextWindow({ limit, providerWindow })
    const canonicalFields = canonical ? { ...canonical } : {}
    delete canonicalFields.contextWindow
    const reasoningEfforts = copilotModel?.supportedReasoningEfforts ?? []
    const meta: ChatModelMeta | null =
      canonical || copilotModel
        ? {
            ...canonicalFields,
            ...(effective ? { contextWindow: effective } : {}),
            ...manualContextLimitMeta(limit, effective),
            ...(copilotModel
              ? {
                  reasoning: copilotModel.capabilities.supports.reasoningEffort,
                  ...(reasoningEfforts.length ? { reasoningEfforts: [...reasoningEfforts] } : {}),
                  vision: copilotModel.capabilities.supports.vision,
                  chatCapable: true,
                  fastModeCapability: false,
                  nativeUltraMode: false,
                }
              : {}),
          }
        : null
    return { meta, providerWindow, catalogWindow, ...(limit ? { limit } : {}) }
  }

  if (isClaudeSubscriptionProvider(providerId)) {
    const manager = getClaudeSubscriptionManager(subscriptionAccount)
    const claudeModels = await manager.listModels(signal).catch(() => {
      signal?.throwIfAborted()
      return []
    })
    signal?.throwIfAborted()
    const claudeModel = claudeModels.find((model) => model.value === modelId || model.resolvedModel === modelId)
    const catalogWindow = canonical?.contextWindow
    const providerWindow =
      manager.getObservedModelContextWindow(modelId) ??
      (claudeModel?.resolvedModel ? manager.getObservedModelContextWindow(claudeModel.resolvedModel) : undefined)
    const limit = getContextLimit(providerId, modelId)
    const effective = resolveContextWindow({ limit, providerWindow, catalogWindow })
    const canonicalFields = canonical ? { ...canonical } : {}
    delete canonicalFields.contextWindow
    // The harness reports ALIASES (`opus[1m]`, `fable`), while models.dev indexes concrete IDs → canonical metadata lacks
    // pricing, leaving catalog-priced portions (without native cost) unpriceable. Inject ONLY pricing from the equivalent
    // anthropic entry; retain the observed/canonical window (the latest family
    // advertises 1M, which would inflate a 200k alias's denominator).
    const harnessPricing = hasUsagePricing(canonicalFields)
      ? null
      : await getClaudeHarnessModelMeta(claudeModel?.resolvedModel ?? modelId)
    signal?.throwIfAborted()
    const pricingFields: Pick<ChatModelMeta, 'inputPer1M' | 'outputPer1M' | 'cacheReadPer1M' | 'cacheWritePer1M'> =
      harnessPricing
        ? {
            ...(harnessPricing.inputPer1M != null ? { inputPer1M: harnessPricing.inputPer1M } : {}),
            ...(harnessPricing.outputPer1M != null ? { outputPer1M: harnessPricing.outputPer1M } : {}),
            ...(harnessPricing.cacheReadPer1M != null ? { cacheReadPer1M: harnessPricing.cacheReadPer1M } : {}),
            ...(harnessPricing.cacheWritePer1M != null ? { cacheWritePer1M: harnessPricing.cacheWritePer1M } : {}),
          }
        : {}
    const reasoningEfforts = claudeModel?.supportedEffortLevels ?? []
    const meta: ChatModelMeta | null =
      canonical || claudeModel || hasUsagePricing(pricingFields)
        ? {
            ...canonicalFields,
            ...pricingFields,
            ...(effective ? { contextWindow: effective } : {}),
            ...manualContextLimitMeta(limit, effective),
            ...(claudeModel
              ? {
                  reasoning:
                    claudeModel.supportsEffort === true ||
                    claudeModel.supportsAdaptiveThinking === true ||
                    reasoningEfforts.length > 0,
                  ...(reasoningEfforts.length ? { reasoningEfforts: [...reasoningEfforts] } : {}),
                  vision: true,
                  chatCapable: true,
                  fastModeCapability: claudeModel.supportsFastMode === true,
                  nativeUltraMode: false,
                }
              : {}),
          }
        : null
    return { meta, providerWindow, catalogWindow, ...(limit ? { limit } : {}) }
  }

  if (isGrokSubscriptionProvider(providerId)) {
    const grokModel = (
      await getGrokSubscriptionManager(subscriptionAccount)
        .listModels()
        .catch(() => [])
    ).find((model) => model.id === modelId)
    const catalogWindow = canonical?.contextWindow
    const providerWindow = grokModel?.contextWindow
    const limit = getContextLimit(providerId, modelId)
    const effective = resolveContextWindow({ limit, providerWindow, catalogWindow })
    const canonicalFields = canonical ? { ...canonical } : {}
    delete canonicalFields.contextWindow
    const reasoningFields = grokReasoningMeta(modelId, canonical)
    const meta: ChatModelMeta | null =
      canonical || grokModel || Object.keys(reasoningFields).length
        ? {
            ...canonicalFields,
            ...reasoningFields,
            ...(effective ? { contextWindow: effective } : {}),
            ...manualContextLimitMeta(limit, effective),
            ...(grokModel
              ? {
                  chatCapable: true,
                  // xAI Priority Processing (`service_tier: "priority"`) — opt-in via toggle Fast.
                  fastModeCapability: true,
                }
              : {}),
          }
        : null
    return { meta, providerWindow, catalogWindow, ...(limit ? { limit } : {}) }
  }

  if (isCursorSubscriptionProvider(providerId)) {
    const cursorModels = await getCursorSubscriptionManager(subscriptionAccount)
      .listModels()
      .catch(() => [])
    const cursorModel = cursorModels.find((model) => model.id === modelId)
    const catalogWindow = canonical?.contextWindow
    const providerWindow = cursorProviderContextWindow(cursorModel?.id ?? modelId)
    const limit = getContextLimit(providerId, modelId)
    const effective = resolveContextWindow({ limit, providerWindow, catalogWindow })
    const canonicalFields = canonical ? { ...canonical } : {}
    delete canonicalFields.contextWindow
    const legacyPricing = cursorPublishedUsagePricing(cursorModel?.id ?? modelId, false)
    const fastParam = cursorModel ? findCursorFastParameter(cursorModel) : undefined
    const fastCapable = Boolean(fastParam && pickFastOnValue(fastParam))
    const reasoningEfforts = cursorModel ? cursorReasoningEfforts(cursorModel) : []
    const meta: ChatModelMeta | null =
      canonical || cursorModel || legacyPricing
        ? {
            ...canonicalFields,
            ...(legacyPricing ?? {}),
            ...(effective ? { contextWindow: effective } : {}),
            ...manualContextLimitMeta(limit, effective),
            // The Cursor agent runs the whole turn itself; Maestrly can only compact before the next one.
            contextLimitBetweenTurns: true,
            ...(cursorModel
              ? {
                  chatCapable: true,
                  reasoning: reasoningEfforts.length > 0,
                  ...(reasoningEfforts.length ? { reasoningEfforts } : {}),
                  fastModeCapability: fastCapable,
                }
              : {}),
          }
        : null
    return { meta, providerWindow, catalogWindow, ...(limit ? { limit } : {}) }
  }

  if (isAntigravitySubscriptionProvider(providerId)) {
    const manager = getAntigravitySubscriptionManager(subscriptionAccount)
    const entry = manager.getStatus().authenticated
      ? (await manager.listModels().catch(() => [])).find((model) => model.id === modelId)
      : undefined
    // The ACP server publishes no context window; the public catalog (models.dev) is the only source.
    const catalogWindow = canonical?.contextWindow
    const limit = getContextLimit(providerId, modelId)
    const effective = resolveContextWindow({ limit, catalogWindow })
    const canonicalFields = canonical ? { ...canonical } : {}
    delete canonicalFields.contextWindow
    const meta: ChatModelMeta | null =
      canonical || entry
        ? {
            ...canonicalFields,
            ...(effective ? { contextWindow: effective } : {}),
            ...manualContextLimitMeta(limit, effective),
            // The ACP agent runs the whole turn itself; Maestrly can only compact before the next one.
            contextLimitBetweenTurns: true,
            ...(entry ? { ...antigravityModelMeta(entry), fastModeCapability: false } : {}),
          }
        : null
    return { meta, catalogWindow, ...(limit ? { limit } : {}) }
  }

  const provider = getProvider(providerId)
  const catalogProviderId = provider ? catalogProviderForBaseURL(provider.baseURL) : null
  // The same precedence powers the main selector and profiles: exact provider → canonical model ID.
  const baseMeta = await getProviderModelMeta(modelId, catalogProviderId)
  const catalogWindow = baseMeta?.contextWindow
  const providerWindow = await resolveProviderContextWindow(providerId, modelId, () =>
    fetchModelWindow(providerId, modelId)
  )
  const limit = getContextLimit(providerId, modelId)
  const effective = resolveContextWindow({ limit, providerWindow, catalogWindow })
  const outMeta = baseMeta
    ? { ...baseMeta, contextWindow: effective, ...manualContextLimitMeta(limit, effective) }
    : effective != null
      ? ({ contextWindow: effective, ...manualContextLimitMeta(limit, effective) } as ChatModelMeta)
      : null
  let reasoning: ResolvedHarness['reasoning'] | null = null
  try {
    reasoning = resolveChatHarnessMetadata(providerId, modelId, harnessMetadataOptions()).harness.reasoning
  } catch {
    // Missing provider metadata already degrades through the normal selector path.
  }
  if (outMeta && reasoning?.manifestEfforts) {
    // The runner applies the same rule, so the picker never offers a tier the turn would drop.
    const reasoningEfforts = offeredReasoningEfforts(reasoning, baseMeta?.reasoningEfforts)
    outMeta.reasoning = reasoningEfforts.length > 0
    outMeta.reasoningEfforts = reasoningEfforts
  }
  if (outMeta?.reasoningEfforts?.includes('ultra') && reasoning?.nativeUltra) outMeta.nativeUltraMode = true
  return { meta: outMeta, providerWindow, catalogWindow, limit }
}

interface ContextPreflightResult {
  ok: boolean
  compacted: boolean
  /** Only the native Codex thread was budgeted. A fresh thread must check its full seed before dispatch. */
  codexResume?: boolean
  error?: 'context-overflow' | 'context-compaction-failed'
}

/**
 * The turn a preflight runs for. Its Claude session check must rebuild the surface THAT turn will run with (its frozen
 * mode and Maestro snapshot), not the live preferences, or it discards a session the turn could resume.
 */
interface PreflightClaudeTurn {
  mode: ChatBehavior
  maestro?: MaestroTurnSnapshotV1
  poolRouting?: PoolRoutingTurn
}

/** Axes frozen at admission; the session check compares the binding against these, as the runner will. */
type PreflightClaudeAxes = Pick<ClaudeRuntimeTarget, 'reasoningEffort' | 'fastMode'> & { maestrlyUltra?: boolean }

/** Target-specific guard. It runs before the pending user message is persisted. */
async function preflightContext(
  conversationId: string,
  selection: ChatModelRef,
  pendingParts: readonly MessagePart[],
  operation: PendingConversationOperation,
  signal: AbortSignal,
  /** Physical Codex window; `undefined` means use the logical provider metadata path. */
  physicalContextWindow?: number | null,
  claudeFailoverChain?: readonly string[],
  physicalClaudeProviderId?: string,
  claudeExecutionAxes?: PreflightClaudeAxes,
  claudeTurn?: PreflightClaudeTurn
): Promise<ContextPreflightResult> {
  const readStats = () =>
    currentChatHistoryStats(
      conversationId,
      physicalClaudeProviderId,
      isCodexSubscriptionProvider(selection.providerId) && operation.effectiveProviderId
        ? { ...selection, providerId: operation.effectiveProviderId }
        : selection,
      claudeFailoverChain
    )
  const hasPhysicalContextWindow = physicalContextWindow !== undefined
  const { meta } = hasPhysicalContextWindow
    ? { meta: null }
    : await effectiveModelMeta(selection.modelId, selection.providerId, signal)
  if (isClaudeSubscriptionProvider(selection.providerId) && getClaudeSessionBinding(conversationId)) {
    const conv = getConversation(conversationId)
    const binding = getClaudeSessionBinding(conversationId)!
    const manager = getClaudeSubscriptionManager(binding.accountId)
    const status = manager.getStatusSnapshot()
    const models = await manager.listModels(signal).catch(() => {
      signal.throwIfAborted()
      return []
    })
    signal.throwIfAborted()
    const model = models.find(
      (candidate) => candidate.value === selection.modelId || candidate.resolvedModel === selection.modelId
    )
    if (conv && status?.authenticated && status.accountFingerprint && model) {
      const axes = claudeRuntimeAxes(conversationId, model)
      const compatible = await inspectClaudeSessionCompatibility({
        conversationId,
        projectId: conv.workspaceId,
        permissionScope: conversationPermissionScope(conv),
        cwd: conv.cwd,
        selection,
        resolvedModelId: model.resolvedModel ?? model.value,
        mode: claudeTurn?.mode ?? behaviorFor(conversationId),
        poolRouting: claudeTurn?.poolRouting,
        ...(claudeTurn?.maestro ? { maestro: claudeTurn.maestro } : {}),
        permMode: permModeFor(conversationId),
        ...axes,
        ...(claudeExecutionAxes
          ? {
              reasoningEffort: claudeExecutionAxes.reasoningEffort,
              fastMode: claudeExecutionAxes.fastMode,
              ...(claudeExecutionAxes.maestrlyUltra !== undefined
                ? { maestrlyUltra: claudeExecutionAxes.maestrlyUltra }
                : {}),
            }
          : {}),
        dropImages: !supportsChatToolImages({
          modelVision: true,
          runtimeImageUnsupported: getConvUiPrefs(conversationId).chat?.imagesUnsupported === true,
        }),
        manager,
        accountIdentity: {
          fingerprint: status.accountFingerprint,
          epoch: status.accountEpoch,
        },
        broker: getBroker(),
        questionBroker: getQuestionBroker(),
        signal,
      }).catch((error: unknown) => {
        // A cancelled send must not cost the session it never got to check.
        signal.throwIfAborted()
        chatDiag({
          kind: 'claude-session-preflight',
          conv: conversationId,
          compatible: false,
          error: redactClaudeCredentials(error instanceof Error ? error.message : String(error)).slice(0, 300),
        })
        return false
      })
      if (!compatible) await deleteClaudeSessionForConversation(conversationId)
    }
  }
  const physicalWindow =
    hasPhysicalContextWindow && isClaudeSubscriptionProvider(selection.providerId)
      ? claudeWindowWithManualLimit(selection, physicalContextWindow)
      : physicalContextWindow
  let window = limitConversationContextWindow(
    conversationId,
    hasPhysicalContextWindow ? (physicalWindow ?? undefined) : meta?.contextWindow
  )
  if (
    !window &&
    !isCodexSubscriptionProvider(selection.providerId) &&
    !isAntigravitySubscriptionProvider(selection.providerId)
  )
    return { ok: true, compacted: false }
  // Reducing history cannot rescue a pending message that already exceeds the transport limit.
  const codex = isCodexSubscriptionProvider(selection.providerId)
  if (codex && codexTransferCharacters([], pendingParts) > CODEX_TRANSFER_MAX_CHARACTERS) {
    return { ok: false, compacted: false, error: 'context-overflow' }
  }
  const projection = (await readStats()).contextProjection
  const admitted: ContextPreflightResult = {
    ok: true,
    compacted: false,
    ...(codex && projection?.source === 'runtime-usage' ? { codexResume: true } : {}),
  }
  if (!window && isAntigravitySubscriptionProvider(selection.providerId) && projection?.modelContextWindow) {
    window = limitConversationContextWindow(
      conversationId,
      resolveContextWindow({
        limit: getContextLimit(selection.providerId, selection.modelId),
        providerWindow: projection.modelContextWindow,
      })
    )
  }
  if (!window) {
    // A fresh Codex seed must be checked against a known destination budget. Old provider
    // measurements cannot establish that budget, and silently accepting an unbounded transfer
    // would leave its history at the mercy of provider-side truncation.
    const nativeTransfer =
      codex && projection?.source === 'portable-transcript' && hasConversationContextMessages(conversationId)
    if (nativeTransfer) {
      chatDiag({
        kind: 'preflight-context-window-unknown',
        conv: conversationId,
        provider: selection.providerId,
        model: selection.modelId,
        usedTokens: projection?.usedTokens,
        admitted: false,
      })
      return { ok: false, compacted: false, error: 'context-overflow' }
    }
    return admitted
  }
  const pending = estimatePortablePartsTokens(pendingParts) + 16
  const before = projection?.usedTokens ?? 0
  const source = projection?.source ?? 'portable-transcript'
  const load = preflightContextLoad(window, before, pending, source, AUTO_COMPACT_RATIO)
  if (codex && pending + load.reserveTokens >= window) {
    return { ok: false, compacted: false, error: 'context-overflow' }
  }
  const exceedsTransport = (projectionSource: string): boolean =>
    codex &&
    projectionSource !== 'runtime-usage' &&
    codexTransferCharacters(listActiveConversationContextMessages(conversationId), pendingParts) >
      CODEX_TRANSFER_MAX_CHARACTERS
  if (!load.shouldCompact && !exceedsTransport(source)) return admitted
  const breakerKey = compactionBreakerKey(selection.providerId, selection.modelId, window)
  if (
    !exceedsTransport(source) &&
    automaticCompactionSuspended(conversationId, breakerKey, {
      usedTokens: load.requiredTokens,
      contextWindow: window,
      overflow: load.overflow,
    })
  ) {
    // Recent rounds freed almost nothing: admit the turn, whose own compaction still guards an overflow.
    chatDiag({ kind: 'preflight-compact-suspended', conv: conversationId, requiredTokens: load.requiredTokens })
    return admitted
  }

  // Step 0: when older tool outputs alone free enough, the model reads one-line stubs instead and nothing is summarized.
  const pruned = pruneToolOutputsBeforeCompaction(conversationId, selection, window, pendingParts, pending, operation)
  if (pruned) {
    chatDiag({ kind: 'preflight-tool-pruning', conv: conversationId, beforeTokens: load.requiredTokens, ...pruned })
    return { ok: true, compacted: true }
  }

  // Preparation is speculative and never delays ordinary turns. Only consume a ready candidate when this
  // destination actually needs compaction and its summary plus the complete append-only suffix fits.
  try {
    const activated = await activateBackgroundCompactionCandidate(conversationId, selection, pendingParts, window)
    if (activated) {
      const activatedProjection = (await readStats()).contextProjection
      const activatedTokens = activatedProjection?.usedTokens ?? 0
      const activatedSource = activatedProjection?.source ?? 'portable-transcript'
      if (
        !preflightContextLoad(window, activatedTokens, pending, activatedSource, AUTO_COMPACT_RATIO).overflow &&
        !exceedsTransport(activatedSource)
      ) {
        return { ok: true, compacted: true }
      }
    }
  } catch {
    // A stale/unavailable candidate is invisible to foreground chat; normal compaction remains the fallback.
  }

  chatDiag({
    kind: 'preflight-compact-start',
    conv: conversationId,
    provider: selection.providerId,
    model: selection.modelId,
    source,
    usedTokens: before,
    requiredTokens: load.requiredTokens,
    effectiveWindow: window,
    overflow: load.overflow,
  })
  const preflightCompaction = (tail: boolean) =>
    compactReserved(conversationId, {
      allowActive: true,
      signal,
      mode: claudeTurn?.mode ?? behaviorFor(conversationId),
      contextWindow: window,
      pendingTokens: pending,
      operation,
      claudeFailoverChain,
      claudeExecutionAxes,
      // A turn blocked by a failed summary is worse than one that continues on a mechanical digest.
      fallback: true,
      tail,
    })
  const projectedLoad = async () => {
    const projected = (await readStats()).contextProjection
    const projectedSource = projected?.source ?? 'portable-transcript'
    const projectedContext = preflightContextLoad(
      window,
      projected?.usedTokens ?? 0,
      pending,
      projectedSource,
      AUTO_COMPACT_RATIO
    )
    return { load: projectedContext, fits: !projectedContext.overflow && !exceedsTransport(projectedSource) }
  }
  let compacted = await preflightCompaction(true)
  if (!compacted.ok) {
    // Automatic compaction failed AND preflight required it (shouldCompact): do NOT admit the
    // turn — proceeding near the custom limit only postpones overflow with repeated silent failures.
    chatDiag({
      kind: 'preflight-compact-failed',
      conv: conversationId,
      provider: selection.providerId,
      model: selection.modelId,
      effectiveWindow: window,
      usedTokens: before,
      pendingTokens: pending,
      reserveTokens: load.reserveTokens,
      requiredTokens: load.requiredTokens,
      ratio: load.ratio,
      source,
      overflow: load.overflow,
      admitted: false,
      error: compacted.error ?? 'unknown',
    })
    return { ok: false, compacted: false, error: 'context-compaction-failed' }
  }
  let after = await projectedLoad()
  if (!after.fits && compacted.marker) {
    // The verbatim tail itself does not fit next to the pending input: fold it into the summary too.
    chatDiag({
      kind: 'preflight-compact-without-tail',
      conv: conversationId,
      requiredTokens: after.load.requiredTokens,
    })
    const folded = await preflightCompaction(false)
    if (folded.ok) {
      compacted = folded
      after = await projectedLoad()
    }
  }
  if (!after.fits) return { ok: false, compacted: true, error: 'context-overflow' }
  const outcome = recordAutomaticCompaction(conversationId, breakerKey, {
    before: load.requiredTokens,
    after: after.load.requiredTokens,
    threshold: window * AUTO_COMPACT_RATIO,
  })
  if (outcome.ineffective || compacted.degraded) {
    chatDiag({
      kind: 'preflight-compact-outcome',
      conv: conversationId,
      beforeTokens: load.requiredTokens,
      afterTokens: after.load.requiredTokens,
      ineffective: outcome.ineffective,
      suspended: outcome.suspended,
      degraded: compacted.degraded === true,
    })
  }
  return { ok: true, compacted: true }
}

/**
 * Load, relative to the window, that a shortcut (pruning alone, or a prepared background summary) must reach to replace
 * a full compaction. Anything above it would leave the next compaction only a few steps away.
 */
const SHORTCUT_COMPACTION_MAX_LOAD = 0.5

/**
 * Commits only the pruning of older tool outputs when that brings the next request to half the window. All in one
 * synchronous transaction, so the history it planned on cannot change before the commit.
 */
function pruneToolOutputsBeforeCompaction(
  conversationId: string,
  selection: ChatModelRef,
  window: number,
  pendingParts: readonly MessagePart[],
  pendingTokens: number,
  operation: PendingConversationOperation
): { afterTokens: number; prunedOutputs: number; savedChars: number } | null {
  let outcome: { afterTokens: number; prunedOutputs: number; savedChars: number } | null = null
  let observation: ReturnType<typeof commitToolPruning> = null
  transaction(() => {
    if (operation.controller.signal.aborted || !conversationOperationIsCurrent(conversationId, operation)) return
    const history = listConversationContextMessages(conversationId)
    const activeMessages = activeChatContext(history).messages
    const targets = planToolPruning(activeMessages, {
      protectedIds: protectedRecentMessageIds(activeMessages),
      mode: 'stub',
    })
    if (targets.length === 0) return
    const prunedHistory = applyToolPruning(history, targets)
    const prunedLoad = portableContextLoad(window, estimatePortableContextTokens(prunedHistory), pendingTokens)
    if (prunedLoad.requiredTokens > window * SHORTCUT_COMPACTION_MAX_LOAD) return
    if (
      isCodexSubscriptionProvider(selection.providerId) &&
      codexTransferCharacters(prunedHistory, pendingParts) > CODEX_TRANSFER_MAX_CHARACTERS
    )
      return
    observation = commitToolPruning({
      conversationId,
      history: prunedHistory,
      touchedIds: [...new Set(targets.map((target) => target.messageId))],
      destination: selection,
      contextWindow: window,
    })
    outcome = {
      afterTokens: prunedLoad.requiredTokens,
      prunedOutputs: targets.length,
      savedChars: targets.reduce((total, target) => total + target.savedChars, 0),
    }
  })
  const committed = observation as ReturnType<typeof commitToolPruning>
  if (committed && !active.has(conversationId)) {
    const channel = `chat:delta:${conversationId}`
    const event: ChatStreamEvent = { kind: 'context-usage', ...committed }
    const wc = getMainWebContents()
    if (wc) sendChatEvent(wc, channel, event)
    else emitChatHost(conversationId, channel, event)
  }
  if (outcome) {
    // Drain retired native thread tombstones committed atomically inside the transaction above.
    void deleteSubscriptionStateForConversation(conversationId).catch(() => undefined)
  }
  return outcome
}

/** Stats recognize an opaque marker only when the same identity will actually be used in the next request.
 * INTERNAL to main: `lastUsage` may contain `contextIdentity`. Project through `toPublicChatHistoryStats` for IPC. */
async function currentChatHistoryStats(
  conversationId: string,
  physicalClaudeProviderId?: string,
  selectionOverride?: ChatModelRef,
  failoverChainOverride?: readonly string[]
): Promise<StoredChatHistoryStats> {
  const storedSelection = selectionOverride ?? selectionFor(conversationId)
  const selection =
    storedSelection && isActiveAccountProviderId(storedSelection.providerId)
      ? { ...storedSelection, providerId: resolveAccountPoolProviderId(storedSelection.providerId) }
      : storedSelection
  // Isolated rounds do not invalidate a main conversation's binding or inflate its projection.
  const latestMessage = lastConversationContextMessage(conversationId, { metadataOnly: true })
  let stats: StoredChatHistoryStats
  let runtimeReusable = false
  let runtimeWindowReusable = false
  let usesNativeSeedProjection = false
  // Set by runtimes that report occupancy apart from billing usage: the measured tokens, or null when this target has
  // no measurement. A transcript estimate then leaves out the runtime's own instructions and tools, so it is unknown.
  let reportedOccupancy: number | null | undefined
  let reportedWindow: number | undefined
  if (isCodexSubscriptionProvider(selection?.providerId)) {
    usesNativeSeedProjection = true
    const binding = getCodexThreadBinding(conversationId)
    // Modern instructionHash covers the complete thread configuration, including runtime-only tool and
    // prompt decisions. Comparing it with a project-only digest always discards the native measurement.
    // Project a possible resume here. The runner checks the full identity and guards any replacement seed.
    if (
      selection &&
      binding &&
      binding.lastMessageId === latestMessage?.id &&
      // A steering message may be the anchor. An assistant without a sample cannot inherit an older turn's usage.
      (latestMessage.role === 'user' ||
        (latestMessage.usage?.contextInput != null && !latestMessage.usage.billingOnly)) &&
      binding.accountId === subscriptionAccountId(selection.providerId)
    ) {
      if (binding.harnessSnapshot != null) {
        const harness = harnessFor('codex-subscription', selection.modelId, harnessMetadataOptions())
        runtimeReusable =
          binding.harnessProfile === harness.identity.harnessProfileId &&
          snapshotAllowsResume(binding.harnessSnapshot, harness)
      } else {
        const conv = getConversation(conversationId)
        const projectContext = await buildProjectContext(conv?.workspaceId ?? null, conv?.cwd ?? '')
        runtimeReusable = binding.instructionHash === createHash('sha256').update(projectContext).digest('hex')
      }
    }
    // `thread/resume` accepts a model override. Measured occupancy remains valid within the thread, but the window
    // reported by the previous model does not: after a switch, the renderer uses target metadata until fresh usage arrives.
    runtimeWindowReusable = runtimeReusable && binding?.modelId === selection?.modelId
    stats = chatHistoryStats(conversationId, {
      // The visual marker represents a real boundary only while linked to the native Codex thread.
      // If the binding disappears/changes account, history reverts to the complete portable reseed projection.
      isNativeCompactionActive: (messageId) => runtimeReusable && binding?.lastMessageId === messageId,
    })
    const input = stats.lastUsage?.contextInput ?? 0
    const output = stats.lastUsage?.contextOutput ?? 0
    if (!Number.isFinite(input) || input <= 0 || !Number.isFinite(output) || output < 0) runtimeReusable = false
    if (runtimeWindowReusable && stats.lastUsage?.modelContextWindow && selection) {
      try {
        // Thread occupancy remains valid, but the persisted denominator applies only to the currently requested
        // nominal limit. This also covers manual limit changes without switching model/provider.
        const current = await effectiveModelMeta(selection.modelId, selection.providerId)
        runtimeWindowReusable = current.meta?.contextWindow === stats.lastUsage.modelContextWindow
      } catch {
        // If the current effective window cannot be confirmed, retain measured occupancy but omit the denominator.
        runtimeWindowReusable = false
      }
    }
  } else if (isGitHubCopilotSubscriptionProvider(selection?.providerId)) {
    usesNativeSeedProjection = true
    const binding = getGitHubCopilotSessionBinding(conversationId)
    const identity = getGitHubCopilotSubscriptionManager(
      subscriptionAccountId(selection?.providerId)
    ).getAccountIdentity()
    runtimeReusable = !!(
      binding &&
      binding.lastMessageId === latestMessage?.id &&
      binding.modelId === selection?.modelId &&
      binding.accountFingerprint === identity.fingerprint
    )
    runtimeWindowReusable = runtimeReusable
    stats = chatHistoryStats(conversationId, {
      isNativeCompactionActive: (messageId) => runtimeReusable && binding?.lastMessageId === messageId,
    })
  } else if (isClaudeSubscriptionProvider(selection?.providerId)) {
    usesNativeSeedProjection = true
    const binding = getClaudeSessionBinding(conversationId)
    const manager = getClaudeSubscriptionManager(
      binding ? binding.accountId : subscriptionAccountId(selection?.providerId)
    )
    const identity = manager.getStatusSnapshot()
    const physicalProviderId = subscriptionProviderIdFor(
      'claude-subscription',
      binding ? binding.accountId : subscriptionAccountId(selection?.providerId)
    )
    const eligible =
      (failoverChainOverride ?? freezeFailoverChain(storedSelection!.providerId)).includes(physicalProviderId) &&
      getSubscriptionFailoverRouter().isAdmissible(physicalProviderId)
    runtimeReusable = !!(
      binding &&
      binding.lastMessageId === latestMessage?.id &&
      eligible &&
      (!physicalClaudeProviderId || physicalClaudeProviderId === physicalProviderId) &&
      identity?.available !== false &&
      identity?.authenticated &&
      binding.modelId === manager.getResolvedModelId(selection?.modelId ?? '') &&
      binding.accountFingerprint === identity?.accountFingerprint &&
      binding.accountEpoch === identity?.accountEpoch
    )
    runtimeWindowReusable = runtimeReusable
    stats = chatHistoryStats(conversationId, {
      isNativeCompactionActive: (messageId) => runtimeReusable && binding?.lastMessageId === messageId,
    })
  } else if (isAntigravitySubscriptionProvider(selection?.providerId)) {
    usesNativeSeedProjection = true
    const binding = getAntigravitySessionBinding(conversationId)
    const accountId = subscriptionAccountId(selection?.providerId)
    const identity = getAntigravitySubscriptionManager(accountId).getAccountIdentity()
    runtimeReusable = !!(
      binding &&
      binding.lastMessageId === latestMessage?.id &&
      binding.accountId === accountId &&
      binding.accountFingerprint === identity.fingerprint
    )
    // Antigravity CLI 1.5.20+ reports per-call occupancy in `usage_update` (saved in `usage.contextInput` and
    // `contextSnapshot`). Reuse that measurement only while the same session and model remain active; otherwise fall
    // back to the conservative native-seed transcript estimate.
    const measuredAntigravity = resolveAntigravityReportedOccupancy({
      runtimeReusable,
      latestMessage,
      selection,
    })
    reportedOccupancy = measuredAntigravity?.usedTokens ?? null
    reportedWindow =
      measuredAntigravity?.modelContextWindow != null && selection
        ? resolveContextWindow({
            limit: getContextLimit(selection.providerId, selection.modelId),
            providerWindow: measuredAntigravity.modelContextWindow,
          })
        : undefined
    runtimeWindowReusable = false
    stats = chatHistoryStats(conversationId, {
      isNativeCompactionActive: (messageId) => runtimeReusable && binding?.lastMessageId === messageId,
    })
  } else if (isCursorSubscriptionProvider(selection?.providerId)) {
    usesNativeSeedProjection = true
    const binding = getCursorAgentBinding(conversationId)
    const manager = getCursorSubscriptionManager(subscriptionAccountId(selection?.providerId))
    const identity = manager.getAccountIdentity()
    runtimeReusable = false
    if (
      !autonomousPolicy(conversationId) &&
      behaviorFor(conversationId) !== 'maestro' &&
      binding &&
      latestMessage?.usage &&
      !latestMessage.usage.billingOnly &&
      binding.lastMessageId === latestMessage.id &&
      selection &&
      identity.fingerprint
    ) {
      const conv = getConversation(conversationId)
      if (conv) {
        try {
          const chatPrefs = getConvUiPrefs(conversationId).chat
          const mode = behaviorFor(conversationId)
          const cursorModel = (await manager.listModels()).find((model) => model.id === selection.modelId)
          const effort = resolveNativeReasoningEffort({
            requestedEffort: chatPrefs?.reasoning,
            supportedEfforts: cursorModel ? cursorReasoningEfforts(cursorModel) : [],
            defaultEffort: undefined,
            strict: false,
          })
          const resolvedModel = await manager.resolveModelSelection(
            selection.modelId,
            chatPrefs?.fastMode === true,
            false,
            effort.ok ? effort.reasoningEffort : undefined
          )
          const appAccess = resolveAppToolAccess(conversationId)
          const { skills, agents, envelope } = await buildCursorHarnessContext({
            projectId: conv.workspaceId,
            cwd: conv.cwd,
            conversationId,
            mode,
            ...(mode === 'maestro'
              ? { maestro: freezeMaestroTurn(conversationId) }
              : { poolRouting: freezePoolRoutingTurn(conv, mode) }),
            modelId: resolvedModel.modelId,
            harness: harnessFor('cursor-subscription', selection.modelId, harnessMetadataOptions()),
            appToolsEnabled: appAccess.enabled,
            disabledAppToolGroups: appAccess.disabledGroups,
            maestrlyUltra: effort.ok && effort.maestrlyUltra,
          })
          const names = new Set(
            builtinToolNamesForMode(mode, { maestroWorker: Boolean(currentMaestroWorkerTurn(conversationId)) })
          )
          if (await generateImageToolEnabled(conversationId, mode)) names.add(GENERATE_IMAGE_TOOL_NAME)
          if (skills.length) names.add('use_skill')
          if (agents.length) names.add('task')
          runtimeReusable = isCursorAgentBindingCompatible({
            binding,
            previousMessageId: latestMessage.id,
            modelId: resolvedModel.modelId,
            modelParams: resolvedModel.params,
            cwd: conv.cwd,
            harnessProfile: CURSOR_HARNESS_PROFILE,
            instructionHash: hashCursorHarnessEnvelope(envelope),
            toolSignature: hashCursorToolSignature([...names]),
            accountFingerprint: identity.fingerprint,
            accountId: manager.accountId ?? null,
          })
        } catch {
          runtimeReusable = false
        }
      }
    }
    runtimeWindowReusable = runtimeReusable
    // The Cursor SDK reports the tokens billed for a turn, summed over all of its model calls, never the occupancy.
    // Only a usage that carries an explicit occupancy (`contextInput`) is a measurement of this agent's context.
    if (!runtimeReusable || latestMessage?.usage?.contextInput == null) reportedOccupancy = null
    stats = chatHistoryStats(conversationId, {
      isNativeCompactionActive: (messageId) => runtimeReusable && binding?.lastMessageId === messageId,
    })
  } else {
    stats = chatHistoryStats(conversationId)
    runtimeReusable = !!(
      selection?.providerId &&
      selection.modelId &&
      stats.lastUsage &&
      stats.lastModel?.providerId === selection.providerId &&
      stats.lastModel.modelId === selection.modelId &&
      latestMessage?.model?.providerId === selection.providerId &&
      latestMessage.model.modelId === selection.modelId
    )
    if (runtimeReusable) {
      try {
        const resolved = resolveChatModel(selection!.providerId, selection!.modelId, harnessMetadataOptions())
        runtimeReusable = stats.lastUsage?.contextIdentity === resolved.providerFingerprint
        if (
          runtimeReusable &&
          getAppFlag('chat.openAIHarness', true) &&
          isOpenAIHarnessActive(true, resolved.harnessProfile)
        ) {
          const state = getOpenAIInferenceState(latestMessage!.id)
          runtimeReusable = !!(
            state &&
            canReplayOpenAIInferenceState(state, {
              providerId: selection!.providerId,
              modelId: selection!.modelId,
              providerFingerprint: resolved.providerFingerprint,
              modelHarnessProfileId: resolved.modelHarnessProfileId,
              harnessSnapshot: createHarnessSnapshot(resolved.harness),
            })
          )
        }
      } catch {
        runtimeReusable = false
      }
    }
    runtimeWindowReusable = runtimeReusable
  }

  const hasReusableUsage = reportedOccupancy === undefined && runtimeReusable && stats.lastUsage !== null
  const measuredTokens =
    reportedOccupancy != null
      ? reportedOccupancy
      : hasReusableUsage && stats.lastUsage
        ? contextOccupancy(stats.lastUsage)
        : undefined
  const measured = measuredTokens !== undefined
  // A measured thread can have millions of tokens of archived tool output. Only materialize it for a reseed.
  const estimateHistory = usesNativeSeedProjection ? estimateNativeSeedContextTokens : estimatePortableContextTokens
  const usedTokens = measuredTokens ?? estimateHistory(listActiveConversationContextMessages(conversationId))
  const projectionWindow =
    reportedWindow ??
    (hasReusableUsage && runtimeWindowReusable && stats.lastUsage?.modelContextWindow
      ? stats.lastUsage.modelContextWindow
      : undefined)
  return {
    ...stats,
    contextProjection: {
      usedTokens,
      source: measured ? 'runtime-usage' : 'portable-transcript',
      quality: measured ? 'measured' : 'estimated',
      ...(projectionWindow ? { modelContextWindow: projectionWindow } : {}),
      ...(reportedOccupancy === null ? { occupancyUnknown: true as const } : {}),
    },
  }
}

/** Internal send options (used by plan decision turns; not exposed to user IPC). */
interface StartSendOpts {
  /** Trusted direct speech is a human admission, independent of runner/peer provenance. */
  voice?: { id: string; signal: AbortSignal; admitted: () => void }
  /** Host-generated continuations skip memory admission. */
  skipMemory?: boolean
  /** Recall against the actual input when the host wraps it in a prompt. */
  memoryQuery?: string
  remoteAdmission?: boolean
  botAdmission?: BotTurnAdmission
  runnerAdmission?: (run: ActiveRun) => void
  runnerSignal?: AbortSignal

  /** Marks the user message internal (sent to the model, but the renderer does NOT draw a bubble). */
  internal?: boolean
  /** Extra HIDDEN parts (e.g. a code review report) — sent to the model, not rendered. */
  hiddenParts?: MessagePart[]
  /** Reservation already acquired by a compound operation (e.g. resend/server-side selection). */
  operation?: PendingConversationOperation
  /** Review-turn callback; releases the reservation if no v2 is accepted. */
  onComplete?: (result: { planSubmitted: boolean; outcome: 'success' | 'error' | 'cancelled' }) => void
  /** First turn of a conversation started from another conversation; host-generated, never a human origin. */
  dispatchSeed?: { dispatchId: string; sourceConversationId: string; reportBack?: boolean }
  /** First turn of a local routine run conversation; host-generated, never a human origin. */
  routineRun?: ChatRoutineRunMeta
  /**
   * Message, report or result sent by the agent of another conversation: a visible, attributed bubble that starts a
   * linked (never human) turn. Framing for the model travels in hiddenParts.
   */
  peerMessage?: {
    maestroReturns?: MaestroReturnOrigin[]
    messageId: string
    fromConversationId: string
    fromConversationName: string
    kind: ConversationPeerMessageKind
    hop: number
    reportBack: boolean
  }
  /** Structured outcome of this admitted turn, on every terminal path. Not called when admission fails. */
  onOutcome?: (outcome: InternalTurnOutcome) => void
  /** How many turns in a row plugin Stop hooks already kept going (this turn is one of them when above zero). */
  stopHookContinuations?: number
  /** The Plan-mode guard already continued this user turn (this turn is its continuation, or follows it). */
  planGuardContinued?: boolean
  /** Model fallback chain frozen when the person's turn started; a continuation runs on its current candidate. */
  modelFallback?: RootModelFallbackState
  /** Explicit Maestro orchestrator owning this worker turn (set for plan approve/revise turns and continuations). */
  maestroWorker?: { orchestratorConversationId: string }
  /** The text only repeats the pinned decisions the person answered; the turn carries the answers themselves. */
  decisionAnswersOnly?: boolean
  /** Continuation of a Maestro orchestrator turn: it keeps the space and what the person was already told. */
  maestroTurn?: MaestroTurnCarry
}

/** Announces a model switch to the conversation's window (the same channel as an account switch). */
function emitModelFallbackEvent(wc: WebContents, conversationId: string, event: ChatSubscriptionFailoverEvent): void {
  chatDiag({ type: 'subscription-failover', conversationId, ...event })
  sendChatEvent(wc, `chat:subscription-failover:${conversationId}`, event)
}

/** Bot executions keep their selection: their contract is fail-closed. */
function modelFallbackIsStrict(opts: StartSendOpts | undefined): boolean {
  return Boolean(opts?.botAdmission)
}

/** Fallback candidate axes of the turn being admitted or running, keyed by conversation (one turn at a time). */
const activeModelFallback = new Map<string, RootModelFallbackState>()

function clearActiveModelFallback(conversationId: string, state: RootModelFallbackState | undefined): void {
  if (state && activeModelFallback.get(conversationId) === state) activeModelFallback.delete(conversationId)
}

/** Effort of the turn: a fallback candidate's own, otherwise the conversation's. */
function turnChatReasoning(conversationId: string): string | undefined {
  const axes = fallbackAxes(activeModelFallback.get(conversationId))
  return axes ? axes.reasoning : getConvUiPrefs(conversationId).chat?.reasoning
}

/** Fast mode of the turn: a fallback candidate's own, otherwise the conversation's. */
function turnChatFastMode(conversationId: string): boolean {
  const axes = fallbackAxes(activeModelFallback.get(conversationId))
  return axes ? axes.fastMode : getConvUiPrefs(conversationId).chat?.fastMode === true
}

/** Context window a fallback candidate would get, as preflight computes it. */
async function modelFallbackWindowOf(candidate: { providerId: string; modelId: string }): Promise<number | undefined> {
  const meta = await effectiveModelMeta(candidate.modelId, candidate.providerId).catch(() => null)
  return meta?.meta?.contextWindow ?? undefined
}

const modelFallbackDeps = {
  windowOf: modelFallbackWindowOf,
  learnContextLimit: (candidate: { providerId: string; modelId: string }, limit: number) =>
    void learnContextLimitFromError(candidate.providerId, candidate.modelId, limit),
}

const ADMISSION_SWITCH_REASON: Record<string, string> = {
  'claude-accounts-exhausted': 'quota',
  'codex-accounts-exhausted': 'quota',
  'no-key': 'auth',
  unavailable: 'server_error',
}

/**
 * Admits a turn along the model fallback chain. The person's selection runs first (or a sticky winner); when it
 * cannot be admitted for lack of a usable account, the next candidate is admitted instead. The conversation's own
 * selection is never rewritten. Without a chain (disabled, pinned, frozen) this is exactly one admission.
 */
async function startSend(
  deps: ChatIpcDeps,
  wc: WebContents,
  conversationId: string,
  text: string,
  attachments?: ChatAttachmentInput[],
  opts?: StartSendOpts,
  agentMentions?: readonly StructuredAgentMentionDraft[]
): Promise<{ ok: boolean; error?: string }> {
  let state =
    opts?.modelFallback ??
    (modelFallbackIsStrict(opts) || typeof conversationId !== 'string' || !conversationId
      ? null
      : await beginRootModelFallback({
          conversationId,
          primary: selectionFor(conversationId) ?? { providerId: '', modelId: '' },
          deps: modelFallbackDeps,
        }))
  if (!state) return startSendAttempt(deps, wc, conversationId, text, attachments, opts, agentMentions)
  if (!opts?.modelFallback) {
    const startedOff = startedOffPrimaryEvent(state, modelFallbackDeps)
    if (startedOff) emitModelFallbackEvent(wc, conversationId, startedOff)
  }
  let attemptOpts = opts
  for (;;) {
    admitRootCandidate(state, modelFallbackDeps)
    activeModelFallback.set(conversationId, state)
    let result: { ok: boolean; error?: string }
    try {
      result = await startSendAttempt(
        deps,
        wc,
        conversationId,
        text,
        attachments,
        { ...attemptOpts, modelFallback: state },
        agentMentions
      )
    } catch (error) {
      // A thrown admission must not leave this candidate's effort for the next turn to read.
      clearActiveModelFallback(conversationId, state)
      settleRootModelFallback(state, 'cancelled', modelFallbackDeps)
      throw error
    }
    if (result.ok) return result
    clearActiveModelFallback(conversationId, state)
    const next = await nextAfterAdmissionFailure(state, result.error, modelFallbackDeps)
    if (!next) return result
    chatDiag({
      kind: 'model-fallback-admission',
      conv: conversationId,
      from: `${state.current.providerId}/${state.current.modelId}`,
      to: `${next.current.providerId}/${next.current.modelId}`,
      error: result.error,
    })
    emitModelFallbackEvent(
      wc,
      conversationId,
      modelFallbackTransitionEvent(state.current, next.current, {
        reason: (ADMISSION_SWITCH_REASON[result.error ?? ''] ?? 'server_error') as ModelFailureReason,
      })
    )
    state = next
    // A slot reserved by the caller was released with the failed admission; the next one reserves its own.
    if (attemptOpts?.operation) attemptOpts = { ...attemptOpts, operation: undefined }
  }
}

async function startSendAttempt(
  deps: ChatIpcDeps,
  wc: WebContents,
  conversationId: string,
  text: string,
  attachments?: ChatAttachmentInput[],
  opts?: StartSendOpts,
  agentMentions?: readonly StructuredAgentMentionDraft[]
): Promise<{ ok: boolean; error?: string }> {
  if (typeof conversationId !== 'string' || !conversationId) return { ok: false, error: 'invalid-input' }
  const atts = Array.isArray(attachments) ? attachments : []
  const hiddenParts = opts?.hiddenParts ?? []
  if ((typeof text !== 'string' || !text.trim()) && atts.length === 0 && hiddenParts.length === 0)
    return { ok: false, error: 'empty' }
  const conv = getConversation(conversationId)
  if (!conv) return { ok: false, error: 'invalid-conversation' }
  if (conv.scope === 'standalone') {
    try {
      const directory = await ensureStandaloneConversationDirectory(conv)
      if (directory.recreated)
        return {
          ok: false,
          error:
            getLocale() === 'pt-BR'
              ? 'A pasta deste chat estava ausente e foi recriada. O histórico foi preservado, mas os arquivos anteriores podem estar ausentes. Envie a mensagem novamente para continuar.'
              : 'This chat folder was missing and has been recreated. History is preserved, but previous files may be missing. Send the message again to continue.',
        }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
  }
  // Freeze persisted ownership for every provider, retry and delegated execution in this turn.
  const executionContext = Object.freeze(resolveConversationExecutionContext(conv))

  if (opts?.voice?.signal.aborted) return { ok: false, error: 'cancelled' }
  if (opts?.runnerSignal?.aborted) return { ok: false, error: 'cancelled' }
  if (opts?.botAdmission) {
    try {
      assertBotTurnAdmission(conversationId, opts.botAdmission)
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
  } else if (botBlocksManualSend(conversationId)) {
    // Released chats accept what the person writes; the bot keeps the chat either way.
    return { ok: false, error: 'Release this chat for your own messages before sending here.' }
  }
  if (autonomousPolicy(conversationId) && !opts?.runnerAdmission && !opts?.internal)
    return { ok: false, error: 'executor-active' }
  const turnBehavior: ChatBehavior = behaviorFor(conversationId)
  const maestroTurn = turnBehavior === 'maestro' ? freezeMaestroTurn(conversationId) : undefined
  const poolRouting =
    !maestroTurn &&
    (isHumanTurnAdmission(opts) || isHostTurnAdmission(opts)) &&
    !opts?.maestroWorker &&
    !opts?.dispatchSeed &&
    !(opts?.peerMessage && getConversation(opts.peerMessage.fromConversationId)?.experience === 'maestro')
      ? freezePoolRoutingTurn(conv, turnBehavior)
      : undefined
  // A review (or a check of the fixes it asked for) holds the conversation until it is handed off or ends.
  if (reviewService?.lockFor(conversationId)) return { ok: false, error: 'review-active' }

  // Resolve provider/model. BYOK requires a key; the built-in provider requires a valid ChatGPT session in the
  // official runtime. If no model is chosen, both auto-select the default/first and persist it in the conversation.
  // A model fallback candidate runs this attempt without becoming the conversation's selection.
  const fallbackOverride = fallbackSelectionOverride(opts?.modelFallback)
  let selection = opts?.botAdmission
    ? { providerId: opts.botAdmission.providerId, modelId: opts.botAdmission.modelId }
    : (fallbackOverride ?? selectionFor(conversationId))
  if (!selection?.providerId) return { ok: false, error: 'no-provider' }
  // The active-account selection runs on the account its pool points to now; the conversation keeps the virtual id.
  const storedProviderId = selection.providerId
  if (isActiveAccountProviderId(storedProviderId)) {
    selection = { ...selection, providerId: resolveAccountPoolProviderId(storedProviderId) }
  }
  const turnAccountPoolProviderId = isActiveAccountProviderId(storedProviderId) ? storedProviderId : undefined
  const operation = reserveConversationOperation(conversationId, selection.providerId, opts?.operation)
  if (!operation) return { ok: false, error: 'busy' }
  // Compound operations may reserve the slot before switching provider/model.
  // From here, the label must reflect the provider that will actually start for account boundaries.
  operation.providerId = selection.providerId
  // An inherited model follows the last one picked anywhere; once a turn runs on it, the conversation keeps it.
  if (!opts?.botAdmission && !fallbackOverride && selection.modelId && !getConvUiPrefs(conversationId).chat?.modelId) {
    patchConvChat(conversationId, { providerId: storedProviderId, modelId: selection.modelId })
  }
  if (!opts?.internal) {
    operation.pendingMessage = {
      id: opts?.botAdmission ? `bot-${opts.botAdmission.commandId}` : (opts?.voice?.id ?? randomUUID()),
      conversationId,
      role: 'user',
      ...(opts?.botAdmission ? { botName: opts.botAdmission.botName } : {}),
      parts: text.trim() ? [{ type: 'text', id: randomUUID(), text }] : [],
      createdAt: Date.now(),
    }
  }
  const accountEpochAtAdmission = codexAccountUpdateEpoch
  let githubCopilotIdentityAtAdmission: GitHubCopilotAccountIdentity | undefined
  let githubCopilotModelAtAdmission: GitHubCopilotModelInfo | undefined
  let claudeIdentityAtAdmission: ClaudeSubscriptionAccountIdentity | undefined
  let claudeModelAtAdmission: ClaudeModelInfo | undefined
  const claudeFailoverChain = isClaudeSubscriptionProvider(selection.providerId)
    ? freezeFailoverChain(storedProviderId)
    : []
  const claudeRequestedEffort = turnChatReasoning(conversationId)
  const claudeRequestedFast = turnChatFastMode(conversationId)
  let claudeRuntimeTarget: ClaudeRuntimeTarget | undefined
  let claudeRuntimeLeaseTransferred = false
  const settleClaudeRuntimeLeaseIfUnowned = (): void => {
    if (claudeRuntimeLeaseTransferred || !claudeRuntimeTarget?.availabilityLease) return
    getSubscriptionFailoverRouter().confirmAttemptOther(
      claudeRuntimeTarget.providerId,
      claudeRuntimeTarget.availabilityLease
    )
    claudeRuntimeLeaseTransferred = true
  }
  const claudeAdmissionError = (
    result: Exclude<Awaited<ReturnType<typeof resolveClaudeRuntimeTarget>>, { ok: true }>
  ): string => {
    if (result.error === 'aborted') return 'busy'
    if (result.reason === 'quota-exhausted') return 'claude-accounts-exhausted'
    if (result.reason === 'not-authenticated') return 'no-key'
    if (result.reason === 'incompatible') return 'no-model'
    return 'unavailable'
  }
  let cursorIdentityAtAdmission: CursorSubscriptionAccountIdentity | undefined
  let antigravityIdentityAtAdmission: AntigravityAccountIdentity | undefined
  let grokIdentityAtAdmission: GrokAccountIdentity | undefined
  let releaseCwdActivity: (() => void) | null = null
  let turnSnapshot: TurnSnapshotHandle | null = null
  let admittedRun: ActiveRun | null = null
  // A frozen or isolated turn keeps its children on their model too (released when the turn or its admission ends).
  let releaseStrictSelection: (() => void) | null = null
  let codexRuntimeTarget: CodexRuntimeTarget | null = null
  let codexRuntimeLeaseTransferred = false
  let codexFailoverChain: string[] | null = null
  const settleCodexRuntimeLeaseIfUnowned = (): void => {
    if (codexRuntimeLeaseTransferred || !codexRuntimeTarget?.availabilityLease) return
    codexRuntimeLeaseTransferred = true
    getSubscriptionFailoverRouter().confirmAttemptOther(
      codexRuntimeTarget.providerId,
      codexRuntimeTarget.availabilityLease
    )
  }
  const releaseCwdActivityOnce = () => {
    const release = releaseCwdActivity
    releaseCwdActivity = null
    release?.()
  }
  // SIDECAR OWNERSHIP (declared at function scope for the final finally): artifacts written in
  // startSend belong to the NOT-YET-persisted user message. Any exit before message upsert
  // (preflight/admission/busy return, invalid attachment, interpreter exception) would leave files
  // without an owner row — finally removes those CREATED here until `messageDurable`. After upsert, ownership
  // transfers and nothing is deleted. REUSED artifactIds (from renderer `a.artifactId`) never
  // enter createdArtifactIds and remain untouched.
  const createdArtifactIds: string[] = []
  let messageDurable = false
  try {
    const useCodexSubscription = isCodexSubscriptionProvider(selection.providerId)
    const useGitHubCopilot = isGitHubCopilotSubscriptionProvider(selection.providerId)
    const useClaudeSubscription = isClaudeSubscriptionProvider(selection.providerId)
    const useGrokSubscription = isGrokSubscriptionProvider(selection.providerId)
    // Grok uses the generic AI SDK runner — never mark it official or it would skip runChat.
    const useCursorSubscription = isCursorSubscriptionProvider(selection.providerId)
    const useAntigravitySubscription = isAntigravitySubscriptionProvider(selection.providerId)
    const useOfficialSubscription =
      useCodexSubscription ||
      useGitHubCopilot ||
      useClaudeSubscription ||
      useCursorSubscription ||
      useAntigravitySubscription
    // Conversation subscription account slot (null = default). Global transition/login state machines govern
    // only the default account; additional slots have their own boundaries (explicit reset on login/removal).
    const selectionAccountId = subscriptionAccountId(selection.providerId)
    if (useCodexSubscription) {
      if (!selectionAccountId && codexIdentityTransitionPending) return { ok: false, error: 'no-key' }
      // Status/configuration is passive and installs no components. Sending explicitly uses the provider:
      // ensure its runtime before probing identity, so a missing/outdated installation does not become
      // `no-key`. ensureRuntimeAsset neither touches CODEX_HOME nor starts OAuth; the same slot is revalidated below.
      await ensurePackagedProviderAsset('codex-runtime', operation.controller.signal)
      // Bypass cache to pick up external logouts/switches without triggering a network OAuth refresh on every turn.
      const status = await codexAuthStatus({ force: true, refreshToken: false }, operation, selectionAccountId)
      if (
        !conversationOperationIsCurrent(conversationId, operation) ||
        (!selectionAccountId && (codexIdentityTransitionPending || accountEpochAtAdmission !== codexAccountUpdateEpoch))
      )
        return { ok: false, error: 'busy' }
      // With a failover chain, the logical account may be unavailable; resolveCodexRuntimeTarget decides.
      const earlyChain = freezeFailoverChain(storedProviderId)
      if (!status.authenticated && earlyChain.length <= 1) return { ok: false, error: 'no-key' }
    } else if (useGitHubCopilot) {
      if (!selectionAccountId && (githubCopilotLoginPending || githubCopilotIdentityTransitionPromise)) {
        return { ok: false, error: 'no-key' }
      }
      // As with Codex, admission is the boundary that may install/update the component. The token store
      // stays intact; getStatus(true) below probes the same identity again once the runtime is available.
      await ensurePackagedProviderAsset('github-copilot-runtime', operation.controller.signal)
      const manager = getGitHubCopilotSubscriptionManager(selectionAccountId)
      const status = await githubCopilotAuthStatus(true, selectionAccountId)
      if (
        !conversationOperationIsCurrent(conversationId, operation) ||
        (!selectionAccountId && (githubCopilotLoginPending || !!githubCopilotIdentityTransitionPromise))
      ) {
        return { ok: false, error: 'busy' }
      }
      if (!status.authenticated) return { ok: false, error: 'no-key' }
      githubCopilotIdentityAtAdmission = manager.getAccountIdentity()
      if (!githubCopilotIdentityAtAdmission.fingerprint) return { ok: false, error: 'no-key' }
      manager.assertAccountIdentity(githubCopilotIdentityAtAdmission)
      // Policy is an admission contract, not a late runtime error. Refresh the official catalog before the
      // user message is persisted, and fail closed for unknown/disabled IDs (including manually entered IDs).
      const models = await manager.listModels(true)
      if (
        !conversationOperationIsCurrent(conversationId, operation) ||
        (!selectionAccountId && (githubCopilotLoginPending || !!githubCopilotIdentityTransitionPromise))
      ) {
        return { ok: false, error: 'busy' }
      }
      manager.assertAccountIdentity(githubCopilotIdentityAtAdmission)
      if (!selection.modelId) {
        const modelId = models.find((model) => model.policy?.state !== 'disabled')?.id ?? ''
        if (!modelId) return { ok: false, error: 'no-model' }
        selection = { providerId: selection.providerId, modelId }
        patchConvChat(conversationId, { providerId: storedProviderId, modelId })
      }
      const selectedGitHubCopilotModelId = selection?.modelId ?? ''
      githubCopilotModelAtAdmission = models.find((model) => model.id === selectedGitHubCopilotModelId)
      if (!githubCopilotModelAtAdmission || githubCopilotModelAtAdmission.policy?.state === 'disabled') {
        return { ok: false, error: 'no-model' }
      }
    } else if (useClaudeSubscription) {
      if (claudeFailoverChain.length > 1) {
        if (!selection.modelId) {
          for (const providerId of claudeFailoverChain) {
            if (
              claudePhysicalIdentityIsChanging(providerId) ||
              !getSubscriptionFailoverRouter().isAdmissible(providerId)
            )
              continue
            const manager = getClaudeSubscriptionManager(subscriptionAccountId(providerId))
            const status = await manager.status()
            if (!status.authenticated || !status.accountFingerprint) continue
            const modelId = (await manager.listModels(operation.controller.signal))[0]?.value
            if (!modelId) continue
            selection = { providerId: selection.providerId, modelId }
            patchConvChat(conversationId, { providerId: storedProviderId, modelId: selection.modelId })
            break
          }
          if (!selection.modelId) return { ok: false, error: 'no-model' }
        }
        const resolved = await resolveClaudeRuntimeTarget({
          logicalProviderId: selection.providerId,
          modelId: selection.modelId,
          reasoningEffort: claudeRequestedEffort,
          fastMode: claudeRequestedFast,
          chain: claudeFailoverChain,
          attemptedProviderIds: new Set(claudeFailoverChain.filter(claudePhysicalIdentityIsChanging)),
          admit: false,
          signal: operation.controller.signal,
        })
        if (!resolved.ok) return { ok: false, error: claudeAdmissionError(resolved) }
        claudeRuntimeTarget = resolved.target
        settleClaudeRuntimeLeaseIfUnowned()
        claudeModelAtAdmission = resolved.target.model
        claudeIdentityAtAdmission = resolved.target.accountIdentity
        operation.effectiveProviderId = resolved.target.providerId
      } else {
        if (!selectionAccountId && (claudeLoginPending || claudeIdentityTransitionPromise))
          return { ok: false, error: 'no-key' }
        const manager = getClaudeSubscriptionManager(selectionAccountId)
        const status = await manager.status({ refresh: true })
        if (
          !conversationOperationIsCurrent(conversationId, operation) ||
          (!selectionAccountId && (claudeLoginPending || !!claudeIdentityTransitionPromise))
        )
          return { ok: false, error: 'busy' }
        if (!status.authenticated || !status.accountFingerprint) return { ok: false, error: 'no-key' }
        claudeIdentityAtAdmission = {
          fingerprint: status.accountFingerprint,
          epoch: status.accountEpoch,
        }
        manager.assertAccountIdentity(claudeIdentityAtAdmission)
        const models = await manager.listModels(operation.controller.signal)
        if (
          !conversationOperationIsCurrent(conversationId, operation) ||
          (!selectionAccountId && (claudeLoginPending || !!claudeIdentityTransitionPromise))
        )
          return { ok: false, error: 'busy' }
        manager.assertAccountIdentity(claudeIdentityAtAdmission)
        if (!selection.modelId) {
          const modelId = models[0]?.value ?? ''
          if (!modelId) return { ok: false, error: 'no-model' }
          selection = { providerId: selection.providerId, modelId }
          patchConvChat(conversationId, {
            providerId: storedProviderId,
            modelId,
          })
        }
        claudeModelAtAdmission = models.find(
          (model) => model.value === selection?.modelId || model.resolvedModel === selection?.modelId
        )
        if (!claudeModelAtAdmission) return { ok: false, error: 'no-model' }
      }
    } else if (useGrokSubscription) {
      if (!selectionAccountId && (grokLoginPending || grokIdentityTransitionPromise)) {
        return { ok: false, error: 'no-key' }
      }
      const manager = getGrokSubscriptionManager(selectionAccountId)
      const status = await grokAuthStatus(true, selectionAccountId)
      if (
        !conversationOperationIsCurrent(conversationId, operation) ||
        (!selectionAccountId && (grokLoginPending || !!grokIdentityTransitionPromise))
      ) {
        return { ok: false, error: 'busy' }
      }
      if (!status.authenticated) return { ok: false, error: 'no-key' }
      grokIdentityAtAdmission = manager.getAccountIdentity()
      if (!grokIdentityAtAdmission.fingerprint) return { ok: false, error: 'no-key' }
      manager.assertAccountIdentity(grokIdentityAtAdmission)
      const models = await manager.listModels(true)
      if (
        !conversationOperationIsCurrent(conversationId, operation) ||
        (!selectionAccountId && (grokLoginPending || !!grokIdentityTransitionPromise))
      ) {
        return { ok: false, error: 'busy' }
      }
      manager.assertAccountIdentity(grokIdentityAtAdmission)
      if (!selection.modelId) {
        const modelId = models[0]?.id ?? ''
        if (!modelId) return { ok: false, error: 'no-model' }
        selection = { providerId: selection.providerId, modelId }
        patchConvChat(conversationId, { providerId: storedProviderId, modelId })
      }
      if (!models.some((model) => model.id === selection?.modelId)) {
        return { ok: false, error: 'no-model' }
      }
    } else if (useCursorSubscription) {
      if (cursorAuth.busy(selectionAccountId)) {
        return { ok: false, error: 'no-key' }
      }
      if (!isCursorSdkPlatformSupported()) return { ok: false, error: 'unavailable' }
      const manager = getCursorSubscriptionManager(selectionAccountId)
      const status = await cursorAuthStatus(true, selectionAccountId)
      if (!conversationOperationIsCurrent(conversationId, operation) || cursorAuth.busy(selectionAccountId)) {
        return { ok: false, error: 'busy' }
      }
      if (!status.authenticated) return { ok: false, error: 'no-key' }
      cursorIdentityAtAdmission = manager.getAccountIdentity()
      if (!cursorIdentityAtAdmission.fingerprint) return { ok: false, error: 'no-key' }
      manager.assertAccountIdentity(cursorIdentityAtAdmission)
      const models = await manager.listModels(true)
      if (!conversationOperationIsCurrent(conversationId, operation) || cursorAuth.busy(selectionAccountId)) {
        return { ok: false, error: 'busy' }
      }
      manager.assertAccountIdentity(cursorIdentityAtAdmission)
      if (!selection.modelId) return { ok: false, error: 'no-model' }
      if (!models.some((model) => model.id === selection?.modelId)) {
        return { ok: false, error: 'no-model' }
      }
    } else if (useAntigravitySubscription) {
      if (antigravityAuth.busy(selectionAccountId)) return { ok: false, error: 'no-key' }
      const manager = getAntigravitySubscriptionManager(selectionAccountId)
      if (!manager.getStatus().authenticated) return { ok: false, error: 'no-key' }
      antigravityIdentityAtAdmission = manager.getAccountIdentity()
      if (!antigravityIdentityAtAdmission.fingerprint) return { ok: false, error: 'no-key' }
      // Sending uses the provider explicitly: make sure its server is installed before starting it.
      await ensureAntigravityRuntimeAsset(operation.controller.signal)
      const models = await manager.listModels()
      if (!conversationOperationIsCurrent(conversationId, operation) || antigravityAuth.busy(selectionAccountId)) {
        return { ok: false, error: 'busy' }
      }
      manager.assertAccountIdentity(antigravityIdentityAtAdmission)
      if (!selection.modelId) {
        const modelId = models[0]?.id ?? ''
        if (!modelId) return { ok: false, error: 'no-model' }
        selection = { providerId: selection.providerId, modelId }
        patchConvChat(conversationId, { providerId: storedProviderId, modelId })
      }
      if (!models.some((model) => model.id === selection?.modelId)) {
        return { ok: false, error: 'no-model' }
      }
    } else if (!hasApiKey(selection.providerId)) {
      return { ok: false, error: 'no-key' }
    }
    if (!selection.modelId) {
      let modelId = ''
      if (useCodexSubscription) {
        const models = await getCodexSubscriptionManager(selectionAccountId).listModels()
        modelId = (models.find((model) => model.isDefault) ?? models[0])?.id ?? ''
      } else if (useClaudeSubscription) {
        modelId =
          (await getClaudeSubscriptionManager(selectionAccountId).listModels(operation.controller.signal))[0]?.value ??
          ''
      } else if (useGrokSubscription) {
        modelId = (await getGrokSubscriptionManager(selectionAccountId).listModels(true))[0]?.id ?? ''
      } else {
        modelId = (await fetchModels(selection.providerId))[0] ?? ''
      }
      if (!modelId) return { ok: false, error: 'no-model' }
      selection = { providerId: selection.providerId, modelId }
      patchConvChat(conversationId, { providerId: storedProviderId, modelId: selection.modelId })
    }

    if (
      !conversationOperationIsCurrent(conversationId, operation) ||
      (useCodexSubscription &&
        !selectionAccountId &&
        (codexIdentityTransitionPending || accountEpochAtAdmission !== codexAccountUpdateEpoch)) ||
      (useGitHubCopilot &&
        !selectionAccountId &&
        (githubCopilotLoginPending || githubCopilotIdentityTransitionPromise)) ||
      (useClaudeSubscription &&
        !subscriptionAccountId(operation.effectiveProviderId ?? selection.providerId) &&
        (claudeLoginPending || claudeIdentityTransitionPromise)) ||
      (useGrokSubscription && !selectionAccountId && (grokLoginPending || grokIdentityTransitionPromise))
    )
      return { ok: false, error: 'busy' }
    if (useGitHubCopilot && githubCopilotIdentityAtAdmission) {
      getGitHubCopilotSubscriptionManager(selectionAccountId).assertAccountIdentity(githubCopilotIdentityAtAdmission)
    }
    if (useClaudeSubscription && claudeIdentityAtAdmission) {
      ;(claudeRuntimeTarget?.manager ?? getClaudeSubscriptionManager(selectionAccountId)).assertAccountIdentity(
        claudeIdentityAtAdmission
      )
    }
    if (useGrokSubscription && grokIdentityAtAdmission) {
      getGrokSubscriptionManager(selectionAccountId).assertAccountIdentity(grokIdentityAtAdmission)
    }
    if (useCursorSubscription && cursorIdentityAtAdmission) {
      if (cursorAuth.busy(selectionAccountId)) return { ok: false, error: 'busy' }
      getCursorSubscriptionManager(selectionAccountId).assertAccountIdentity(cursorIdentityAtAdmission)
    }
    if (useAntigravitySubscription && antigravityIdentityAtAdmission) {
      if (antigravityAuth.busy(selectionAccountId)) return { ok: false, error: 'busy' }
      getAntigravitySubscriptionManager(selectionAccountId).assertAccountIdentity(antigravityIdentityAtAdmission)
    }
    releaseCwdActivity = tryAcquireCwdActivity(conv.cwd, 'chat')
    if (!releaseCwdActivity) return { ok: false, error: 'cwd-locked' }
    turnSnapshot = beginTurnSnapshot({ conversation: conv, botTurn: !!opts?.botAdmission })

    // Include attachment processing and portable compaction in the response time.
    const responseStartedAt = Date.now()
    const parts: MessagePart[] = []
    // `/name args` at message start = skill INVOCATION: a dedicated part (UI chip) with its body
    // ALREADY expanded here (instructions + folder root + inventory). User text retains only the args, and
    // the skill body never appears in the transcript or draft.
    const invocation = opts?.decisionAnswersOnly ? null : parseSkillInvocation(text)
    const invokedSkill = invocation ? await findEffectiveSkill(conv.cwd, conversationId, invocation.name) : null
    let messageText = text
    if (invocation && invokedSkill?.userInvocable) {
      parts.push({
        type: 'skill-invocation',
        id: randomUUID(),
        name: invokedSkill.name,
        ...(invocation.args ? { args: invocation.args } : {}),
        body: renderSkillContext(invokedSkill, { args: invocation.args, invokedBy: 'user' }),
        dir: invokedSkill.dir,
      })
      // Args live ONLY in the skill part (already included in the expanded block) — no duplicate text part.
      messageText = ''
    }
    // Keep @paths and line ranges in the text. Only explicit attachments contribute file parts.
    if (messageText.trim()) parts.push({ type: 'text', id: randomUUID(), text: messageText })
    // STRUCTURED `#agent` mentions (composer chip occurrences): VALIDATED host-side against the
    // final persisted text (`messageText` — the ranges use these same coordinates) and the
    // conversation's EFFECTIVE catalog; never blindly trust the payload. One part per VALID occurrence,
    // preserving id/name/start/end (id identifies the occurrence — two mentions of one agent can coexist).
    // Text detection remains a fallback for manually entered text; these parts are the ONLY
    // deterministic source for the guard (subagent-turn-request).
    if (conv && Array.isArray(agentMentions) && agentMentions.length > 0) {
      const effectiveNames =
        turnBehavior === 'maestro' && maestroTurn
          ? maestroTurn.pool.filter((resource) => resource.enabled).map((resource) => resource.id)
          : (await listEffectiveAgents({ cwd: conv.cwd, conversationId })).map((agent) => agent.name)
      for (const p of buildAgentMentionParts(agentMentions, messageText, effectiveNames)) {
        parts.push(p)
      }
    }

    // Freeze all runtime-selection inputs for this admission. Revalidation may change only the physical
    // account selected from this chain; it must not observe a concurrent model/effort preference change.
    const codexFastMode = useCodexSubscription && turnChatFastMode(conversationId)
    const codexRequestedEffort = useCodexSubscription ? turnChatReasoning(conversationId) : undefined
    const frozenCodexChain = useCodexSubscription ? freezeFailoverChain(storedProviderId) : null
    try {
      parts.push(
        ...(await admitChatAttachments({
          conversationId,
          attachments: atts,
          signal: operation.controller.signal,
          onArtifactCreated: (artifactId) => createdArtifactIds.push(artifactId),
        }))
      )
    } catch (error) {
      return {
        ok: false,
        error:
          error instanceof AttachmentAdmissionError && error.code === 'pdf-unreadable'
            ? 'pdf-unreadable'
            : 'invalid-attachment',
      }
    }
    for (const part of hiddenParts) parts.push(part)
    // A code review the person sent to the agent reaches the model with their message, once, whatever runs it.
    const reviewDeliveries =
      !opts?.internal && !opts?.dispatchSeed && !opts?.peerMessage && !opts?.routineRun
        ? listUndeliveredReviewReports(conversationId)
        : []
    for (const message of reviewDeliveries) if (message.review) parts.push(reviewReportPart(message.review))
    const turnMemory =
      opts?.internal || opts?.dispatchSeed || opts?.peerMessage || opts?.routineRun || opts?.skipMemory
        ? null
        : await prepareTurnMemory({
            conversationId,
            text: opts?.memoryQuery ?? text,
            signal: operation.controller.signal,
          })
    if (turnMemory) for (const p of turnMemory.hiddenParts) parts.push(p)
    // Only the returns of this swarm's workers are backstage; any other message still talks to the person.
    const turnSpace: MaestroTurnSpace =
      turnBehavior !== 'maestro'
        ? 'conversation'
        : (opts?.maestroTurn?.space ?? (opts?.peerMessage?.maestroReturns?.length ? 'backstage' : 'conversation'))
    const spaceMeta = turnSpace === 'backstage' ? { space: 'backstage' as const } : {}
    const turnMessageMeta = turnSpace === 'backstage' ? { messageMeta: spaceMeta } : {}
    // Answers to pinned decisions travel with the person's next message, whatever it is, and only once.
    const carriedAnswers: ChatDecisionAnswer[] =
      turnBehavior === 'maestro' && isHumanTurnAdmission(opts)
        ? listUndeliveredMaestroAnswers(conversationId).map(({ id, key, question, answer }) => ({
            decisionId: id,
            key,
            question,
            answer: answer!,
          }))
        : []
    // The answers went with a message the person sent meanwhile: there is nothing left to start a turn for.
    if (opts?.decisionAnswersOnly && !carriedAnswers.length) return { ok: false, error: 'answers-delivered' }
    if (carriedAnswers.length)
      parts.push(hiddenTextPart('maestro-decisions.md', renderMaestroDecisionAnswers(carriedAnswers)))
    const swarmPart = maestroSwarmStatePart(
      conversationId,
      turnBehavior,
      carriedAnswers.map((answer) => answer.decisionId)
    )
    if (swarmPart) parts.push(swarmPart)

    // Plugin hooks on the session's start and on each prompt, run by Maestrly for every model before the prompt is
    // stored: their context reaches the model as hidden parts of this message (never the cached project context).
    const hookSend = makeSafeSend(wc)
    const hookContext = (signal: AbortSignal) =>
      runnerHookContext({
        conversationId,
        cwd: conv.cwd,
        mode: turnBehavior,
        signal,
        emit: (event) => hookSend(`chat:delta:${conversationId}`, event),
      })
    const hookTurn = hooksActive({ conversationId, mode: turnBehavior })
    let hookSessionToRecord: string | null = null
    if (hookTurn) {
      const ctx = hookContext(operation.controller.signal)
      const history = listConversationContextMessages(conversationId)
      const source = sessionStartSource(
        getConvUiPrefs(conversationId).hookSession,
        hookSessionBoundary(history),
        history.length > 0
      )
      if (source) {
        const started = await runSessionStart(ctx, source)
        if (started.context.length) parts.push(hookContextPart('SessionStart', started.context))
        hookSessionToRecord = hookSessionBoundary(history)
      }
      if (!opts?.internal) {
        const prompt = await runUserPromptSubmit(ctx, text)
        if (prompt.block) {
          releaseCwdActivityOnce()
          removeHookTranscript(conversationId)
          return { ok: false, error: `blocked-by-hook: ${prompt.block}` }
        }
        if (prompt.context.length) parts.push(hookContextPart('UserPromptSubmit', prompt.context))
      }
      if (operation.controller.signal.aborted) {
        releaseCwdActivityOnce()
        removeHookTranscript(conversationId)
        return { ok: false, error: 'cancelled' }
      }
    }

    if (operation.pendingMessage) operation.pendingMessage.parts = parts
    const preflightParts: MessagePart[] = parts

    const behaviorRequestedModelId = selection.modelId
    // Flags captured once per admission; no execution helper rereads live preferences afterwards.
    const harnessFlagsAtAdmission = captureHarnessFlags()
    const admittedHarnessFor = (providerKind: ChatProviderKind, resolvedModelId?: string | null): ResolvedHarness => {
      const resolution = resolveHarnessContract(providerKind, behaviorRequestedModelId, {
        // BYOK and Codex resolve their actual transport in the runner.
        metadataOnly: providerKind === 'openai',
        resolvedModelId,
        flags: harnessFlagsAtAdmission,
      })
      if (!resolution.ok) throw new Error('executor-unavailable')
      return resolution.harness
    }

    // IMAGE INTERPRETER: model without vision + configured interpreter → a vision model describes
    // attachments NOW and caches the description on the part (once per image). Deliberately precedes
    // preflight: the description becomes text that counts toward turn context.
    let imagesDescribed = 0
    const imagesGate = !!getImageInterpreter() && hasImagesToDescribe(conversationId, parts)
    if (imagesGate) {
      const { meta: visionMeta } = await effectiveModelMeta(selection.modelId, selection.providerId).catch(() => ({
        meta: null,
      }))
      const modelSeesImages = supportsChatToolImages({
        modelVision: useCursorSubscription ? undefined : visionMeta?.vision,
        ...(useCursorSubscription
          ? {
              unknownVision: 'unsupported' as const,
              imageInterpreterConfigured: !!getImageInterpreter(),
            }
          : {}),
        runtimeImageUnsupported: getConvUiPrefs(conversationId).chat?.imagesUnsupported === true,
      })
      if (!modelSeesImages) {
        const described = await describeConversationImages({
          conversationId,
          cwd: conv.cwd,
          pendingParts: parts,
          signal: operation.controller.signal,
        })
        imagesDescribed = described.described
        if (!conversationOperationIsCurrent(conversationId, operation)) return { ok: false, error: 'busy' }
        if (described.historyChanged) {
          // ALREADY-persisted messages were rewritten with descriptions → native thread/session resume
          // would reuse remote context WITHOUT them (upsert does not change lastMessageId, so the binding would remain
          // "valid"). Retire bindings: the next turn reseeds the full transcript, including descriptions.
          await deleteSubscriptionStateForConversation(conversationId, operation.controller.signal)
          if (!conversationOperationIsCurrent(conversationId, operation)) return { ok: false, error: 'busy' }
        }
      }
    }

    // MEDIA INTERPRETER: when the selected model/runtime lacks native audio or video support (or cannot
    // ingest a specific audio container like FLAC on Codex), describe attachments once and cache on the part.
    if (getImageInterpreter()) {
      let modelSeesAudio = false
      let modelSeesVideo = false
      let codexAudioOnly = false
      let codexVideo = false
      if (useAntigravitySubscription) {
        const agyManager = getAntigravitySubscriptionManager(selectionAccountId)
        let caps = agyManager.promptCapabilities()
        if (!caps && hasMediaToDescribe(conversationId, parts, { describeAudio: true, describeVideo: true })) {
          const conn = await agyManager.connection(operation.controller.signal).catch(() => null)
          if (conn) {
            caps = conn.promptCapabilities
            conn.release()
          }
        }
        modelSeesAudio = antigravitySupportsNativeAudio(caps ?? undefined)
        modelSeesVideo = antigravitySupportsNativeVideo(caps ?? undefined)
      } else if (useCodexSubscription) {
        const codexManager = getCodexSubscriptionManager(selectionAccountId)
        const codexModels = await codexManager.listModels().catch(() => [])
        const codexModel = codexModels.find(
          (model) => model.id === selection!.modelId || model.model === selection!.modelId
        )
        modelSeesAudio = codexModelSupportsAudio(codexModel)
        codexAudioOnly = modelSeesAudio
        codexVideo = codexVideoCandidate(codexModel) && codexManager.getStatusSnapshot()?.account?.type === 'chatgpt'
      }
      const needs = {
        describeAudio: !modelSeesAudio,
        describeVideo: !modelSeesVideo,
        codexAudioOnly,
        codexVideo,
      }
      if (hasMediaToDescribe(conversationId, parts, needs)) {
        const described = await describeConversationMedia({
          conversationId,
          cwd: conv.cwd,
          pendingParts: parts,
          needs,
          signal: operation.controller.signal,
        })
        if (!conversationOperationIsCurrent(conversationId, operation)) return { ok: false, error: 'busy' }
        if (described.historyChanged) {
          await deleteSubscriptionStateForConversation(conversationId, operation.controller.signal)
          if (!conversationOperationIsCurrent(conversationId, operation)) return { ok: false, error: 'busy' }
        }
      }
    }

    const initialClaudeAxes = claudeModelAtAdmission
      ? claudeRuntimeAxes(conversationId, claudeModelAtAdmission, claudeRequestedEffort, claudeRequestedFast)
      : undefined
    const preflightClaudeTurn: PreflightClaudeTurn = {
      mode: turnBehavior,
      ...(maestroTurn ? { maestro: maestroTurn } : { poolRouting }),
    }
    const claudeRuntimeContract =
      claudeRuntimeTarget?.runtimeModelId ?? claudeModelAtAdmission?.resolvedModel ?? claudeModelAtAdmission?.value
    const resolveClaudeTargetForStart = async (admit: boolean) => {
      const resolved = await resolveClaudeRuntimeTarget({
        logicalProviderId: selection!.providerId,
        modelId: selection!.modelId,
        runtimeModelId: claudeRuntimeContract,
        reasoningEffort:
          claudeFailoverChain.length === 1 && !claudeModelAtAdmission?.supportedEffortLevels?.length
            ? undefined
            : initialClaudeAxes?.reasoningEffort,
        fastMode: initialClaudeAxes?.fastMode,
        chain: claudeFailoverChain,
        attemptedProviderIds: new Set(claudeFailoverChain.filter(claudePhysicalIdentityIsChanging)),
        admit,
        signal: operation.controller.signal,
      })
      if (!resolved.ok) return { ok: false as const, error: claudeAdmissionError(resolved) }
      settleClaudeRuntimeLeaseIfUnowned()
      claudeRuntimeTarget = {
        ...resolved.target,
        ...(claudeFailoverChain.length === 1 ? { reasoningEffort: initialClaudeAxes?.reasoningEffort } : {}),
        maestrlyUltra: initialClaudeAxes?.maestrlyUltra ?? resolved.target.maestrlyUltra,
      }
      claudeRuntimeLeaseTransferred = false
      if (!admit) settleClaudeRuntimeLeaseIfUnowned()
      operation.effectiveProviderId = resolved.target.providerId
      if (
        !conversationOperationIsCurrent(conversationId, operation) ||
        claudePhysicalIdentityIsChanging(resolved.target.providerId)
      )
        return { ok: false as const, error: 'busy' }
      return { ok: true as const, target: claudeRuntimeTarget }
    }
    let smallestClaudeWindow: number | null | undefined
    let preflightedClaudeProviderId: string | undefined
    if (useClaudeSubscription) {
      const capability = await resolveClaudeTargetForStart(false)
      if (!capability.ok) return capability
      smallestClaudeWindow = capability.target.contextWindow
      preflightedClaudeProviderId = capability.target.providerId
    }

    const resolveCodexTargetForStart = async (
      admit: boolean
    ): Promise<{ ok: true; target?: CodexRuntimeTarget } | { ok: false; error: string }> => {
      if (!useCodexSubscription) return { ok: true }

      const codexSelection = selection
      if (!codexSelection?.providerId || !codexSelection.modelId) return { ok: false, error: 'no-model' }

      const chain = codexFailoverChain ?? frozenCodexChain ?? freezeFailoverChain(storedProviderId)
      const resolved = await resolveCodexRuntimeTarget({
        logicalProviderId: codexSelection.providerId,
        modelId: codexSelection.modelId,
        reasoningEffort: codexRequestedEffort && codexRequestedEffort !== 'off' ? codexRequestedEffort : undefined,
        harnessFlags: captureHarnessFlags(),
        fastMode: codexFastMode,
        configureContextWindow: true,
        chain,
        attemptedProviderIds: new Set(),
        ...(admit ? {} : { admit: false }),
        signal: operation.controller.signal,
      })
      if (!resolved.ok) {
        if (resolved.error === 'aborted') return { ok: false, error: 'busy' }
        if (resolved.reason === 'quota-exhausted') return { ok: false, error: 'codex-accounts-exhausted' }
        if (resolved.reason === 'not-authenticated') return { ok: false, error: 'no-key' }
        if (resolved.reason === 'incompatible') return { ok: false, error: 'no-model' }
        return { ok: false, error: 'unavailable' }
      }

      // Context-only resolution never owns a lease in production. Keep this defensive cleanup for adapters/tests
      // that return one anyway, so replacing an advisory target cannot strand a half-open probe.
      const previous = codexRuntimeTarget
      const sameLease =
        previous?.availabilityLease &&
        resolved.target.availabilityLease &&
        previous.providerId === resolved.target.providerId &&
        previous.availabilityLease.leaseId === resolved.target.availabilityLease.leaseId
      if (previous?.availabilityLease && !sameLease) {
        settleCodexRuntimeLeaseIfUnowned()
      }
      codexRuntimeTarget = resolved.target
      // A lease returned after a different target is a new ownership obligation. Do not reset this flag for a
      // lease-free re-resolution after we already settled the previous lease, or it would be settled twice.
      if (resolved.target.availabilityLease && !sameLease) codexRuntimeLeaseTransferred = false
      if (!admit && resolved.target.availabilityLease) settleCodexRuntimeLeaseIfUnowned()
      codexFailoverChain = chain
      if (
        !conversationOperationIsCurrent(conversationId, operation) ||
        (!selectionAccountId && (codexIdentityTransitionPending || accountEpochAtAdmission !== codexAccountUpdateEpoch))
      ) {
        return { ok: false, error: 'busy' }
      }
      // Mark the physical account early so concurrent reset/logout aborts the correct probe.
      operation.effectiveProviderId = resolved.target.providerId
      return { ok: true, target: resolved.target }
    }

    // Resolve only the physical capability before preflight. It must not hold a half-open lease because the
    // portable summarizer may itself use the same failover admission.
    const capabilityResolution = await resolveCodexTargetForStart(false)
    if (!capabilityResolution.ok) return capabilityResolution
    const contextWindowForCodexTarget = (target?: CodexRuntimeTarget): number | undefined => {
      const window = target?.effectiveContextWindow ?? target?.contextWindow ?? target?.model.contextWindow
      const normalized = Math.floor(Number(window) || 0)
      return normalized > 0 ? normalized : undefined
    }
    let smallestPreflightedCodexWindow = useCodexSubscription
      ? contextWindowForCodexTarget(capabilityResolution.target)
      : undefined
    const codexPreflightContextWindow = smallestPreflightedCodexWindow
    let preflight = await preflightContext(
      conversationId,
      selection,
      preflightParts,
      operation,
      operation.controller.signal,
      useClaudeSubscription ? smallestClaudeWindow : codexPreflightContextWindow,
      useClaudeSubscription ? claudeFailoverChain : undefined,
      preflightedClaudeProviderId,
      initialClaudeAxes,
      preflightClaudeTurn
    )
    if (!preflight.ok) return { ok: false, error: preflight.error }

    const preflightAtNarrowerCodexWindow = async (contextWindow: number): Promise<ContextPreflightResult> => {
      const narrowerPreflight = await preflightContext(
        conversationId,
        selection!,
        preflightParts,
        operation,
        operation.controller.signal,
        contextWindow
      )
      if (!narrowerPreflight.ok) return narrowerPreflight
      smallestPreflightedCodexWindow =
        smallestPreflightedCodexWindow == null ? contextWindow : Math.min(smallestPreflightedCodexWindow, contextWindow)
      preflight = { ...narrowerPreflight, compacted: preflight.compacted || narrowerPreflight.compacted }
      return narrowerPreflight
    }

    // Recheck the lease-free capability immediately before admission. If another account became the eligible
    // target while compaction ran and its known window is smaller, repeat the guard with that smaller ceiling.
    if (useCodexSubscription) {
      const refreshedCapability = await resolveCodexTargetForStart(false)
      if (!refreshedCapability.ok) return refreshedCapability
      const refreshedWindow = contextWindowForCodexTarget(refreshedCapability.target)
      if (
        refreshedWindow != null &&
        (smallestPreflightedCodexWindow == null || refreshedWindow < smallestPreflightedCodexWindow)
      ) {
        const narrowerPreflight = await preflightAtNarrowerCodexWindow(refreshedWindow)
        if (!narrowerPreflight.ok) return { ok: false, error: narrowerPreflight.error }
      }
    }
    await retireIncompatibleSubscriptionState(conversationId, selection.providerId, operation.controller.signal)
    if (!conversationOperationIsCurrent(conversationId, operation)) return { ok: false, error: 'busy' }

    // Codex: acquire the physical account only after preflight/portable compaction (logical selection remains).
    // The final admission is itself a TOCTOU boundary: another operation may consume the target observed by the
    // lease-free resolution and make admission fall through to a smaller physical window. In that case, return
    // the lease before compacting, lower the validated ceiling monotonically, and admit again. The frozen chain
    // bounds churn; no half-open lease is held while compactReserved/preflightContext runs.
    let admittedCodexTarget: CodexRuntimeTarget | undefined
    if (useCodexSubscription) {
      const maxAdmissionAttempts = Math.max(2, (frozenCodexChain?.length ?? 1) + 1)
      for (let attempt = 0; attempt < maxAdmissionAttempts; attempt += 1) {
        const admissionResolution = await resolveCodexTargetForStart(true)
        if (!admissionResolution.ok) return admissionResolution

        const admittedWindow = contextWindowForCodexTarget(admissionResolution.target)
        if (
          admittedWindow == null ||
          smallestPreflightedCodexWindow == null ||
          admittedWindow >= smallestPreflightedCodexWindow
        ) {
          admittedCodexTarget = admissionResolution.target
          break
        }

        // The target's lease belongs to this service operation until the runner starts. Give it back before
        // compaction so a helper can use the same frozen chain without being blocked by our own probe.
        settleCodexRuntimeLeaseIfUnowned()
        if (attempt === maxAdmissionAttempts - 1) break
        const narrowerPreflight = await preflightAtNarrowerCodexWindow(admittedWindow)
        if (!narrowerPreflight.ok) return { ok: false, error: narrowerPreflight.error }
      }

      // Failing closed is safer than starting with a target whose context ceiling was never validated.
      if (!admittedCodexTarget) return { ok: false, error: 'unavailable' }
    }
    if (useCodexSubscription && !admittedCodexTarget) {
      throw new Error('Codex runtime target was not resolved before start')
    }

    if (useClaudeSubscription) {
      let admitted = false
      for (let attempt = 0; attempt < Math.max(2, claudeFailoverChain.length + 1); attempt++) {
        const result = await resolveClaudeTargetForStart(true)
        if (!result.ok) return result
        const window = result.target.contextWindow
        if (
          window == null ||
          (smallestClaudeWindow != null &&
            window >= smallestClaudeWindow &&
            result.target.providerId === preflightedClaudeProviderId)
        ) {
          admitted = true
          break
        }
        settleClaudeRuntimeLeaseIfUnowned()
        const checked = await preflightContext(
          conversationId,
          selection,
          preflightParts,
          operation,
          operation.controller.signal,
          smallestClaudeWindow != null ? Math.min(smallestClaudeWindow, window) : window,
          claudeFailoverChain,
          result.target.providerId,
          initialClaudeAxes,
          preflightClaudeTurn
        )
        if (!checked.ok) return { ok: false, error: checked.error }
        smallestClaudeWindow = smallestClaudeWindow != null ? Math.min(smallestClaudeWindow, window) : window
        preflightedClaudeProviderId = result.target.providerId
        preflight = {
          ok: true,
          compacted: preflight.compacted || checked.compacted,
        }
      }
      if (!admitted) return { ok: false, error: 'unavailable' }
      claudeIdentityAtAdmission = claudeRuntimeTarget!.accountIdentity
      claudeModelAtAdmission = claudeRuntimeTarget!.model
    }

    if (opts?.voice) {
      if (opts.voice.signal.aborted || !conversationOperationIsCurrent(conversationId, operation))
        return { ok: false, error: 'cancelled' }
      const denied = deliveryDenied(conversationId)
      if (denied) return { ok: false, error: denied }
      if (getMessageSeq(opts.voice.id) != null) return { ok: false, error: 'duplicate-id' }
    }
    const send = makeSafeSend(wc)
    const controller = new AbortController()
    const assistantMessageId = useOfficialSubscription ? '' : randomUUID()
    const assistantCreatedAt = Date.now()
    let settleDone!: () => void
    const done = new Promise<void>((resolve) => {
      settleDone = resolve
    })
    let settleOutcome!: (outcome: InternalTurnOutcome) => void
    const outcome = new Promise<InternalTurnOutcome>((resolve) => {
      settleOutcome = resolve
    })
    const run: ActiveRun = {
      controller,
      send,
      ...(opts?.botAdmission ? { botTurn: true } : {}),
      messageId: assistantMessageId,
      providerId: selection.providerId,
      ...(turnAccountPoolProviderId ? { accountPoolProviderId: turnAccountPoolProviderId } : {}),
      ...(admittedCodexTarget ? { effectiveProviderId: admittedCodexTarget.providerId } : {}),
      ...(useClaudeSubscription
        ? {
            effectiveProviderId: claudeRuntimeTarget?.providerId ?? selection.providerId,
            claudeSessionProviderId: claudeRuntimeTarget?.providerId ?? selection.providerId,
            claudeSessionAccountId: claudeRuntimeTarget ? claudeRuntimeTarget.accountId : selectionAccountId,
          }
        : {}),
      activeSubscriptionProviders: new Map(),
      ...(useCodexSubscription ? { codexAccountEpoch: accountEpochAtAdmission } : {}),
      ...(githubCopilotIdentityAtAdmission ? { githubCopilotIdentity: githubCopilotIdentityAtAdmission } : {}),
      ...(claudeIdentityAtAdmission ? { claudeIdentity: claudeIdentityAtAdmission } : {}),
      ...(cursorIdentityAtAdmission ? { cursorIdentity: cursorIdentityAtAdmission } : {}),
      allowCursorPersistence: true,
      ...(antigravityIdentityAtAdmission ? { antigravityIdentity: antigravityIdentityAtAdmission } : {}),
      allowAntigravityPersistence: true,
      ...(grokIdentityAtAdmission ? { grokIdentity: grokIdentityAtAdmission } : {}),
      allowCodexThreadLifecycle: true,
      allowCodexPersistence: true,
      allowGitHubCopilotPersistence: true,
      allowClaudePersistence: true,
      done,
      settleDone,
      outcome,
      settleOutcome,
      activeHarnessProfile: null,
      midTurnSteering: false,
      ...(isHumanTurnAdmission(opts) &&
      !hookTurn &&
      !isRemoteUiTarget(wc) &&
      (useCodexSubscription || useClaudeSubscription || useAntigravitySubscription)
        ? { steeringMode: turnBehavior, steeringPermission: permModeFor(conversationId) }
        : {}),
      liveReasoningUpdate: false,
      liveReasoningEfforts: [],
      liveReasoningReset: false,
      acceptedSteering: new Map(),
      consumedSteeringIds: new Set(),
      consumedSteeringAnchors: new Map(),
      failedSteeringMessageIds: new Set(),
    }
    if (admittedCodexTarget) acquireActiveProvider(run, admittedCodexTarget.providerId)
    admittedRun = run
    active.set(conversationId, run)
    if (opts?.botAdmission) {
      assertBotTurnAdmission(conversationId, opts.botAdmission)
      if (storedProviderId !== opts.botAdmission.providerId || selection.modelId !== opts.botAdmission.modelId)
        throw new Error('The requested bot account or model is no longer available.')
    } else if (!opts?.internal && botBlocksManualSend(conversationId)) {
      // The release was withdrawn while this message was still in preflight; it never starts.
      throw new Error('This chat is no longer released for your own messages.')
    }
    opts?.runnerAdmission?.(run)
    if (opts?.onOutcome) {
      const onOutcome = opts.onOutcome
      void run.outcome.then(
        (outcome) => {
          try {
            onOutcome(outcome)
          } catch {
            // Observers never alter the turn.
          }
        },
        () => undefined
      )
    }
    // The BYOK runner received a preallocated response ID from main; signal early so compaction
    // counts toward duration too. The Codex adapter still governs its own message.
    if (!useOfficialSubscription) {
      send(`chat:delta:${conversationId}`, {
        kind: 'message-start',
        messageId: assistantMessageId,
        model: selection,
        createdAt: assistantCreatedAt,
        responseStartedAt,
        ...spaceMeta,
      } satisfies ChatStreamEvent)
    }
    // Persist the user message BEFORE running (include it in the next turn's history).
    const userMessageId = operation.pendingMessage?.id ?? randomUUID()
    const admittedMessage: StoredChatMessage = {
      id: userMessageId,
      conversationId,
      role: 'user',
      parts,
      ...(opts?.botAdmission ? { botName: opts.botAdmission.botName } : {}),
      ...(opts?.internal ? { internal: true } : {}),
      ...spaceMeta,
      ...(opts?.dispatchSeed ? { source: 'conversation-dispatch' as const } : {}),
      ...(opts?.routineRun ? { source: 'routine-run' as const, routineRun: opts.routineRun } : {}),
      ...(opts?.peerMessage
        ? {
            source: 'conversation-message' as const,
            peer: {
              messageId: opts.peerMessage.messageId,
              fromConversationId: opts.peerMessage.fromConversationId,
              fromConversationName: opts.peerMessage.fromConversationName,
              kind: opts.peerMessage.kind,
              ...(opts.peerMessage.maestroReturns && opts.peerMessage.maestroReturns.length > 1
                ? { batch: opts.peerMessage.maestroReturns }
                : {}),
            },
          }
        : {}),
      ...(opts?.decisionAnswersOnly ? { source: 'maestro-decision' as const } : {}),
      ...(carriedAnswers.length ? { decisionAnswers: carriedAnswers } : {}),
      ...(turnMemory?.memoryContext ? { memoryContext: turnMemory.memoryContext } : {}),
      createdAt: Date.now(),
    }
    const returns = opts?.peerMessage?.maestroReturns
    if (carriedAnswers.length) {
      transaction(() => {
        upsertChatMessage(admittedMessage)
        markMaestroAnswersDelivered(
          carriedAnswers.map((answer) => answer.decisionId),
          userMessageId
        )
      })
      heldDecisionAnswers.delete(conversationId)
      notifyMaestroDecisionsChanged(conversationId)
    } else if (returns?.length) {
      transaction(() => {
        upsertChatMessage(admittedMessage)
        admitMaestroReturns(
          returns.map((item) => item.messageId),
          userMessageId
        )
      })
    } else {
      upsertChatMessage(admittedMessage)
    }
    opts?.voice?.admitted()
    turnMemory?.commit()
    // Sidecars now have an owner row — finally no longer touches them.
    messageDurable = true
    await turnSnapshot?.attach(userMessageId)
    // The session's start hooks ran for this boundary only once their context is part of a stored message.
    if (hookSessionToRecord !== null)
      patchConvUiPrefs(conversationId, { hookSession: { boundary: hookSessionToRecord } })
    operation.pendingMessage = undefined
    markReviewReportsDelivered(conversationId, reviewDeliveries)
    // Provenance is decided here, at admission, from how the turn entered — never from transcript roles.
    let maestroWorkerOrchestratorId: string | null = null
    const orchestratorTurn: MaestroOrchestratorTurn | null =
      turnBehavior === 'maestro'
        ? {
            token: run,
            conversationId,
            askedPerson: false,
            toldPerson: false,
            ...opts?.maestroTurn,
            space: turnSpace,
            signal: controller.signal,
          }
        : null
    if (orchestratorTurn) recordMaestroOrchestratorTurn(orchestratorTurn)
    let backstageNews: boolean | null = null
    /**
     * Gives the conversation what this backstage turn owes it, once, and tells whether the person has something new to
     * read. Null for a turn of the conversation.
     */
    const settleBackstage = (outcome: 'success' | 'error' | 'cancelled', error?: string): boolean | null => {
      if (orchestratorTurn?.space !== 'backstage' || backstageNews !== null) return backstageNews
      const { toldPerson } = orchestratorTurn
      backstageNews = toldPerson
      try {
        const delivery = backstageDeliveryFor(conversationId, { outcome, toldPerson }, isChatConversationRunning)
        if (delivery === 'nothing') return backstageNews
        const message = run.messageId ? getChatMessage(conversationId, run.messageId) : null
        const t = tFor(getLocale(), 'prompts')
        backstageNews = true
        postPersonNote(conversationId, {
          turnMessageId: run.messageId,
          ...(delivery === 'error'
            ? {
                text: t('maestroBackstage.turnFailed'),
                error: message?.error || error || t('maestroBackstage.interrupted'),
                ...(message?.errorCode ? { errorCode: message.errorCode } : {}),
              }
            : { text: finalTurnText(message?.parts ?? []) || t('maestroBackstage.stalled') }),
        })
      } catch (cause) {
        // How the turn ends does not depend on this, but the person must still hear of it.
        backstageNews = true
        console.warn('[maestro-backstage] could not post to the conversation:', cause)
      }
      return backstageNews
    }
    if (isHumanTurnAdmission(opts)) {
      recordHumanTurnOrigin({
        token: run,
        conversationId,
        messageId: userMessageId,
        text: typeof text === 'string' ? text : '',
        signal: controller.signal,
      })
    } else {
      if (opts?.peerMessage || opts?.dispatchSeed) {
        // Started by another conversation: it may answer and follow up with linked conversations.
        recordLinkedTurnOrigin({
          token: run,
          conversationId,
          messageId: userMessageId,
          peerConversationId: admittedMessage.peer?.batch
            ? null
            : (opts.peerMessage?.fromConversationId ?? opts.dispatchSeed!.sourceConversationId),
          ...(admittedMessage.peer?.batch
            ? { peerConversationIds: admittedMessage.peer.batch.map((item) => item.fromConversationId) }
            : {}),
          hop: opts.peerMessage?.hop ?? 1,
          reportBack: opts.peerMessage?.reportBack ?? opts.dispatchSeed?.reportBack ?? false,
          signal: controller.signal,
        })
      } else if (opts?.maestroWorker?.orchestratorConversationId) {
        // Maestro plan approve/revise turns also report back automatically to their orchestrator.
        recordLinkedTurnOrigin({
          token: run,
          conversationId,
          messageId: userMessageId,
          peerConversationId: opts.maestroWorker.orchestratorConversationId,
          hop: 1,
          reportBack: true,
          signal: controller.signal,
        })
      }
      if (opts?.maestroWorker?.orchestratorConversationId) {
        maestroWorkerOrchestratorId = opts.maestroWorker.orchestratorConversationId
      } else if (
        opts?.dispatchSeed &&
        getConversation(opts.dispatchSeed.sourceConversationId)?.experience === 'maestro'
      ) {
        maestroWorkerOrchestratorId = opts.dispatchSeed.sourceConversationId
      } else if (opts?.peerMessage && getConversation(opts.peerMessage.fromConversationId)?.experience === 'maestro') {
        maestroWorkerOrchestratorId = opts.peerMessage.fromConversationId
      }
      if (maestroWorkerOrchestratorId) {
        recordMaestroWorkerTurn({
          token: run,
          conversationId,
          orchestratorConversationId: maestroWorkerOrchestratorId,
          signal: controller.signal,
        })
      }
    }
    // Run by the app in the person's conversation (plan implementation, continuations, messages from other
    // conversations): may start conversations only if the owner turned the confirmation off.
    if (isHostTurnAdmission(opts)) {
      recordHostTurnOrigin({ token: run, conversationId, messageId: userMessageId, signal: controller.signal })
    }
    if (
      conv.scope === 'standalone' &&
      !opts?.internal &&
      !opts?.peerMessage &&
      !opts?.routineRun &&
      nameStandaloneConversationFromText(conversationId, text)
    ) {
      send('conversation:open', { conversation: getConversation(conversationId), focus: false })
    }
    if (!useOfficialSubscription) {
      upsertChatMessage({
        id: assistantMessageId,
        conversationId,
        role: 'assistant',
        parts: [],
        model: selection,
        mode: turnBehavior,
        ...spaceMeta,
        createdAt: assistantCreatedAt,
      })
    }
    send(`chat:delta:${conversationId}`, {
      kind: 'user-saved',
      // The view shows a sent message under its own id until now; an edit names the message by this one.
      messageId: userMessageId,
      ...spaceMeta,
      ...(turnMemory?.memoryContext ? { memoryRecalled: true } : {}),
      compacted: preflight.compacted,
      // New descriptions changed ALREADY-rendered parts (optimistic bubble/history) → UI reloads the page.
      ...(imagesDescribed ? { imagesDescribed } : {}),
    })

    updateConversationStatus(conversationId, 'working')
    deps.emitStatus(conversationId, 'working', maestroWorkerOrchestratorId ? { maestroWorker: true } : undefined)

    // Inherit default effort on the conversation's first run: the runner reads reasoning directly from ui_prefs, so
    // pin it here (undefined → default) to honor Settings. Do not pin default 'off'
    // (keeps ui_prefs clean; no runner reasoning has the same effect). User picker overrides always win.
    const dr = defaultReasoningEffort()
    if (!fallbackOverride && dr !== 'off' && getConvUiPrefs(conversationId).chat?.reasoning === undefined) {
      patchConvChat(conversationId, { reasoning: dr })
    }

    // The runner does NOT rethrow turn errors (emits a stream 'error' event and resolves) → capture here so
    // final status becomes 'error' (sound + error icon), not 'ready'.
    let hadError = false
    // What the last error event told the user; the turn's outcome carries it to callers such as bots and peers.
    let turnErrorMessage: string | undefined
    // CUT turn (CUT_FINISH_REASONS): 'interrupted' (continuation exhausted), 'other'/'unknown' (abnormal provider
    // termination, e.g. codex-proxy with dead upstream), 'tool-calls' (MAX_STEPS), 'length' (max_tokens).
    // None indicates completion: work may be unfinished. Treat as 'error' rather than green/ready. The runner
    // only lets a cut finish reach here after exhausting transparent retries.
    let wasInterrupted = false
    if (modelFallbackIsStrict(opts)) releaseStrictSelection = holdStrictModelSelection(conversationId)
    // Model fallback: the raw failure that ended this attempt, else the error the runner showed for it.
    const modelFallbackTurn = opts?.modelFallback
    const fallbackTurnAxes = fallbackAxes(modelFallbackTurn)
    let modelFallbackFailure: unknown
    let modelFallbackErrorEvent: { message: string; code?: string } | undefined
    let modelFallbackContinuation: FallbackContinuation | null = null
    const modelFallbackFailureHook = modelFallbackTurn
      ? { onTerminalFailure: (error: unknown) => void (modelFallbackFailure = error) }
      : {}
    const modelFallbackRunnerHooks = modelFallbackTurn
      ? {
          ...modelFallbackFailureHook,
          shouldRetryInPlace: (error: unknown) => shouldRetryInPlaceFor(modelFallbackTurn, error, modelFallbackDeps),
        }
      : {}
    const emit = (ev: ChatStreamEvent) => {
      if (ev.kind === 'message-start') {
        run.messageId = ev.messageId
      }
      if (ev.kind === 'error') {
        hadError = true
        turnErrorMessage = ev.message.trim() || turnErrorMessage
        modelFallbackErrorEvent = { message: ev.message, ...(ev.code ? { code: ev.code } : {}) }
        // A limit the provider names in an overflow error tunes the next preflight of this BYOK model.
        if (!isSubscriptionProvider(selection!.providerId)) {
          learnContextLimitFromFailureText(selection!.providerId, selection!.modelId, ev.message)
        }
      }
      if (ev.kind === 'finish' && CUT_FINISH_REASONS.has(ev.finishReason)) wasInterrupted = true
      send(`chat:delta:${conversationId}`, ev)
    }
    /** Where the same turn continues after it failed, or null. */
    const decideModelFallback = async (failure: unknown, planSubmitted: boolean) => {
      if (!modelFallbackTurn) return null
      return continuationAfterFailure(
        modelFallbackTurn,
        failure,
        { aborted: controller.signal.aborted, planSubmitted, failedWindow: turnContextWindow },
        modelFallbackDeps
      ).catch(() => null)
    }
    const applySteering = (port: ActiveSteering | null): void => {
      if (active.get(conversationId) !== run) return
      run.steering = run.steeringMode ? (port ?? undefined) : undefined
      run.midTurnSteering = !!run.steering
      send(`chat:delta:${conversationId}`, {
        kind: 'runtime-capabilities',
        midTurnSteering: run.midTurnSteering,
        liveReasoningUpdate: run.liveReasoningUpdate,
        liveReasoningEfforts: run.liveReasoningEfforts,
        liveReasoningReset: run.liveReasoningReset,
        activeHarnessProfile: run.activeHarnessProfile,
      } satisfies ChatStreamEvent)
    }
    const applyCodexTurnControl = (control: CodexActiveTurnControlPort | null): void => {
      if (active.get(conversationId) !== run) return
      run.codexTurnControl = control ?? undefined
      run.activeHarnessProfile = control?.harnessProfile ?? null
      run.liveReasoningUpdate = control?.liveReasoningUpdate === true
      run.liveReasoningEfforts = control?.liveReasoningEfforts ?? []
      run.liveReasoningReset = control?.liveReasoningReset === true
      applySteering(control?.midTurnSteering ? control : null)
    }
    const consumeSteering = (id: string, anchor: SteeringAnchor): void => {
      if (active.get(conversationId) !== run) return
      if (!anchor || typeof anchor.assistantMessageId !== 'string' || !anchor.assistantMessageId) return
      if (run.consumedSteeringIds.has(id)) return
      run.consumedSteeringIds.add(id)
      // The runtime can consume the instruction before steer() resolves and persists the row.
      if (run.steeringInFlight === id) {
        run.consumedSteeringAnchors.set(id, anchor)
        return
      }
      try {
        const message = getChatMessage(conversationId, id)
        if (message?.steering?.status !== 'queued') return
        const consumed: ChatMessage = {
          ...message,
          steering: {
            status: 'consumed',
            assistantMessageId: anchor.assistantMessageId,
            afterPartId: anchor.afterPartId,
          },
        }
        upsertChatMessage(consumed)
        send(`chat:delta:${conversationId}`, { kind: 'steering-accepted', message: consumed } satisfies ChatStreamEvent)
      } catch {
        chatDiag({ kind: 'steering-service', conv: conversationId, result: 'consumed-persistence-failed' })
      }
    }
    const failSteering = (id: string): void => {
      if (active.get(conversationId) !== run) return
      if (run.consumedSteeringIds.has(id)) return
      // The provider can close before its acceptance microtask reaches the host.
      if (run.steeringInFlight === id) run.failedSteeringMessageIds.add(id)
      const voice = run.acceptedSteering.get(id)
      if (!run.acceptedSteering.delete(id)) return
      try {
        const message = getChatMessage(conversationId, id)
        if (message?.steering?.status !== 'queued') return
        const failed: ChatMessage = { ...message, steering: { status: 'failed' } }
        upsertChatMessage(failed)
        send(`chat:delta:${conversationId}`, { kind: 'steering-accepted', message: failed } satisfies ChatStreamEvent)
      } catch {
        chatDiag({ kind: 'steering-service', conv: conversationId, result: 'failure-persistence-failed' })
      }
      if (voice && !controller.signal.aborted) voiceSteeringUnconsumed(voice)
    }
    const steeringCallbacks: SteeringCallbacks = {
      onSteering: applySteering,
      onSteeringConsumed: consumeSteering,
      onSteeringFailed: failSteering,
    }
    const markAcceptedSteeringFailed = (): void => {
      if (run.steeringInFlight && !run.consumedSteeringIds.has(run.steeringInFlight)) failSteering(run.steeringInFlight)
      for (const messageId of run.acceptedSteering.keys()) {
        if (!run.consumedSteeringIds.has(messageId)) failSteering(messageId)
      }
    }

    // A target that became larger after the lease-free preflight must not reopen room within this admission.
    // The next turn resolves fresh; this turn remains bounded by the smallest physical estimate already validated.
    const admittedCodexContextWindow = contextWindowForCodexTarget(admittedCodexTarget)
    let turnContextWindow = limitConversationContextWindow(
      conversationId,
      useCodexSubscription
        ? admittedCodexContextWindow != null && smallestPreflightedCodexWindow != null
          ? Math.min(admittedCodexContextWindow, smallestPreflightedCodexWindow)
          : (admittedCodexContextWindow ?? smallestPreflightedCodexWindow)
        : useClaudeSubscription
          ? (claudeWindowWithManualLimit(selection, smallestClaudeWindow ?? claudeRuntimeTarget?.contextWindow) ??
            undefined)
          : (await effectiveModelMeta(selection.modelId, selection.providerId).catch(() => null))?.meta?.contextWindow
    )
    const observeTurnContextWindow = (value: unknown): void => {
      const next = Math.floor(Number(value) || 0)
      if (next <= 0) return
      turnContextWindow = turnContextWindow && turnContextWindow > 0 ? Math.min(turnContextWindow, next) : next
    }
    const admittedBehaviorResolvedModelId = useClaudeSubscription
      ? (claudeModelAtAdmission?.resolvedModel ?? claudeModelAtAdmission?.value)
      : useGitHubCopilot
        ? githubCopilotModelAtAdmission?.id
        : undefined
    const admittedHarness = admittedHarnessFor(
      useCursorSubscription
        ? 'cursor-subscription'
        : useAntigravitySubscription
          ? 'antigravity-subscription'
          : useClaudeSubscription
            ? 'claude-subscription'
            : useGitHubCopilot
              ? 'github-copilot-subscription'
              : 'openai',
      admittedBehaviorResolvedModelId
    )
    const compactActiveHistory = async (
      claudeTarget?: ClaudeRuntimeTarget,
      onProgress?: (progress: PortableSummaryProgress) => void,
      liveSummary?: LiveSummarizer,
      handoffSummarizer?: ChatModelRef
    ): Promise<{
      summary: string
      usage?: NormalizedAiUsage
      runtimeEstimatedCostUsd?: number
      prepared?: PreparedMarker
    } | null> => {
      const window = claudeTarget?.contextWindow
        ? Math.min(turnContextWindow ?? claudeTarget.contextWindow, claudeTarget.contextWindow)
        : turnContextWindow
      if (selection && window && !controller.signal.aborted) {
        try {
          const prepared = await activateBackgroundCompactionCandidate(conversationId, selection, [], window)
          if (prepared) return prepared
        } catch {
          // An unusable speculative candidate falls through to the existing required compactor.
        }
      }
      const summarizeWith = (handoff?: ChatModelRef): Promise<CompactResult> =>
        compact(conversationId, {
          allowActive: true,
          signal: controller.signal,
          persist: false,
          mode: turnBehavior,
          // The runners reload a committed boundary like a prepared one, keeping recent steps verbatim.
          positional: true,
          // Ending the turn because the summarizer failed loses more than continuing on a mechanical digest.
          fallback: true,
          onProgress,
          ...(liveSummary ? { liveSummary } : {}),
          contextWindow: claudeTarget?.contextWindow
            ? turnContextWindow
              ? Math.min(turnContextWindow, claudeTarget.contextWindow)
              : claudeTarget.contextWindow
            : turnContextWindow,
          ...(useClaudeSubscription ? { claudeFailoverChain, claudeExecutionAxes: initialClaudeAxes } : {}),
          harness: admittedHarness,
          ...(admittedBehaviorResolvedModelId ? { resolvedModelId: admittedBehaviorResolvedModelId } : {}),
          ...(handoff ? { handoffSummarizer: handoff } : {}),
        }).then((result) => {
          if (result.billedModel && (result.usage || result.runtimeEstimatedCostUsd != null)) {
            recordChatUsageAttempt({
              id: randomUUID(),
              conversationId,
              model: result.billedModel,
              mode: turnBehavior,
              usage: result.usage ?? { input: 0, output: 0, cacheRead: 0, cacheCreate: 0 },
              runtimeEstimatedCostUsd: result.runtimeEstimatedCostUsd,
            })
          }
          return result
        })
      let result: CompactResult | undefined
      if (handoffSummarizer && !controller.signal.aborted) {
        const attempt = await summarizeWith(handoffSummarizer)
        if (attempt.ok || controller.signal.aborted) result = attempt
        else {
          // The previous model being unavailable must not end the turn: the destination summarizes as before.
          chatDiag({
            kind: 'antigravity-handoff-summary-failed',
            conv: conversationId,
            providerId: handoffSummarizer.providerId,
            modelId: handoffSummarizer.modelId,
            error: attempt.error,
          })
        }
      }
      result ??= await summarizeWith()
      if (!result.ok) {
        throw Object.assign(new Error(result.error ?? 'Portable compaction failed.'), {
          partialUsage: result.billedModel ? undefined : result.usage,
          runtimeEstimatedCostUsd: result.billedModel ? undefined : result.runtimeEstimatedCostUsd,
        })
      }
      if (result.summary) backgroundCoordinator?.manualCompaction(conversationId)
      return result.summary
        ? {
            summary: result.summary,
            usage: result.billedModel ? undefined : result.usage,
            // Native helper-call cost estimate → runner adds it to turn cost.
            ...(!result.billedModel && result.runtimeEstimatedCostUsd != null
              ? { runtimeEstimatedCostUsd: result.runtimeEstimatedCostUsd }
              : {}),
            ...(result.marker ? { prepared: result.marker } : {}),
          }
        : null
    }

    const backgroundPrefixHook = {
      onBackgroundCompactionPrefix: (boundary: { messageId: string; partId: string }) => {
        if (controller.signal.aborted) return
        void maybeScheduleBackgroundCompaction(conversationId, boundary, turnContextWindow)
      },
    }
    let turnPromise: Promise<{ planSubmitted: boolean }>
    let stopHookContinuation: { prompt: string; count: number } | null = null
    let planGuardContinuation: { prompt: string } | null = null
    if (useCodexSubscription && admittedCodexTarget && codexFailoverChain) {
      const target = admittedCodexTarget
      const chain = codexFailoverChain
      const selectedModelId = selection.modelId
      const fastMode = codexFastMode
      const requestedEffort = turnChatReasoning(conversationId)
      const supportedEfforts = codexSerializableReasoningEfforts(
        target.runtimeModelId,
        target.model.supportedReasoningEfforts.map((option) => option.reasoningEffort)
      )
      const resolved = resolveNativeReasoningEffort({
        requestedEffort,
        supportedEfforts,
        defaultEffort: target.model.defaultReasoningEffort || undefined,
        strict: false,
      })
      if (!resolved.ok) throw new Error('executor-unavailable')
      const liveServiceTier = target.serviceTier ?? 'default'
      const effectiveFastMode = fastMode && liveServiceTier !== 'default'
      const serviceTier = liveServiceTier
      const reasoningEffort = target.reasoningEffort ?? resolved.reasoningEffort
      const maestrlyUltra = resolved.maestrlyUltra
      try {
        turnPromise = runCodexSubscriptionChat({
          ...turnMessageMeta,
          ...modelFallbackFailureHook,
          conversationId,
          projectId: executionContext.workspaceId,
          permissionScope: executionContext.permissionScope,
          cwd: executionContext.cwd,
          selection,
          mode: turnBehavior,
          maestro: maestroTurn,
          poolRouting,
          permMode: permModeFor(conversationId),
          reasoningEffort,
          maestrlyUltra,
          fastMode: effectiveFastMode,
          serviceTier,
          dropImages: target.dropImages,
          client: target.client,
          runtimeModel: target.model,
          eligibleChatGptSession: target.manager.getStatusSnapshot()?.account?.type === 'chatgpt',
          broker: getBroker(),
          questionBroker: getQuestionBroker(),
          emit,
          ...backgroundPrefixHook,
          signal: controller.signal,
          responseStartedAt,
          contextWindow: turnContextWindow,
          preflightedResume: preflight.codexResume,
          ...(target.requestedContextWindow != null ? { requestedContextWindow: target.requestedContextWindow } : {}),
          compactHistory: (onProgress) => compactActiveHistory(undefined, onProgress),
          initialAccountId: target.accountId,
          effectiveProviderId: target.providerId,
          failoverChain: chain,
          availabilityLease: target.availabilityLease,
          resolveNextTarget: async (_failure, attempted) => {
            // The runner already marked the current account exhausted; only resolve the next physical target.
            const next = await resolveCodexRuntimeTarget({
              logicalProviderId: selection!.providerId,
              modelId: selectedModelId,
              reasoningEffort: requestedEffort && requestedEffort !== 'off' ? requestedEffort : undefined,
              harnessFlags: harnessFlagsAtAdmission,
              fastMode,
              configureContextWindow: true,
              chain,
              attemptedProviderIds: attempted,
              signal: controller.signal,
            })
            if (next.ok) return next.target
            if (next.error === 'aborted') return null
            return {
              reason: next.reason,
              message: next.message,
              ...(next.resetsAt !== undefined ? { resetsAt: next.resetsAt } : {}),
            }
          },
          onEffectiveTargetChanged: ({ providerId, accountId, contextWindow }) => {
            const previous = run.effectiveProviderId
            if (previous && previous !== providerId) releaseActiveProvider(run, previous)
            acquireActiveProvider(run, providerId)
            run.effectiveProviderId = providerId
            run.codexThreadProviderId = providerId
            run.codexThreadAccountId = accountId
            observeTurnContextWindow(contextWindow)
          },
          acquirePhysicalProvider: (providerId) => {
            acquireActiveProvider(run, providerId)
          },
          releasePhysicalProvider: (providerId) => {
            releaseActiveProvider(run, providerId)
          },
          onTurnControl: applyCodexTurnControl,
          onSteeringConsumed: consumeSteering,
          onFailoverTransition: (info) => {
            chatDiag({
              type: 'subscription-failover',
              conversationId,
              fromProviderId: info.fromProviderId,
              toProviderId: info.toProviderId,
              reason: info.reason,
              scope: info.scope ?? 'root',
              ...(info.resetsAt != null ? { resetsAt: info.resetsAt } : {}),
            })
            send(`chat:subscription-failover:${conversationId}`, {
              scope: info.scope ?? 'root',
              fromProviderId: info.fromProviderId,
              toProviderId: info.toProviderId,
              reason: info.reason,
              ...(info.resetsAt != null ? { resetsAt: info.resetsAt } : {}),
            })
          },
          onModelContextWindow: (contextWindow, requestedNominal) => {
            observeTurnContextWindow(contextWindow)
            const providerId = run.effectiveProviderId ?? target.providerId
            getCodexSubscriptionManager(subscriptionAccountId(providerId)).observeModelContextWindow(
              selectedModelId,
              contextWindow,
              requestedNominal === undefined ? target.requestedContextWindow : requestedNominal
            )
          },
          onThreadReady: (threadId, meta) => {
            const physicalProviderId = meta?.providerId ?? run.effectiveProviderId ?? target.providerId
            const accountId =
              meta && 'accountId' in meta ? meta.accountId : (run.codexThreadAccountId ?? target.accountId)
            if (
              !run.allowCodexThreadLifecycle ||
              (accountId == null &&
                (codexIdentityTransitionPending || run.codexAccountEpoch !== codexAccountUpdateEpoch))
            )
              return false
            run.codexThreadId = threadId
            run.codexThreadProviderId = physicalProviderId
            run.codexThreadAccountId = accountId ?? null
            return true
          },
          canPersistThread: () => {
            const accountId =
              run.codexThreadAccountId !== undefined
                ? run.codexThreadAccountId
                : subscriptionAccountId(run.effectiveProviderId ?? run.providerId)
            return (
              run.allowCodexPersistence &&
              (accountId != null ||
                (!codexIdentityTransitionPending && run.codexAccountEpoch === codexAccountUpdateEpoch))
            )
          },
        })
        codexRuntimeLeaseTransferred = true
      } catch (error) {
        settleCodexRuntimeLeaseIfUnowned()
        throw error
      }
    } else if (useCodexSubscription) {
      throw new Error('Codex runtime target was not resolved before start')
    } else if (useGitHubCopilot && githubCopilotIdentityAtAdmission && githubCopilotModelAtAdmission) {
      const admittedIdentity = githubCopilotIdentityAtAdmission
      const copilotModel = githubCopilotModelAtAdmission
      turnPromise = (async () => {
        const manager = getGitHubCopilotSubscriptionManager(selectionAccountId)
        manager.assertAccountIdentity(admittedIdentity)
        const supportedEfforts = copilotModel?.supportedReasoningEfforts ?? []
        const supportedEffortNames = supportedEfforts as readonly string[]
        const requestedEffort = turnChatReasoning(conversationId)
        const resolved = resolveNativeReasoningEffort({
          requestedEffort,
          supportedEfforts: supportedEffortNames,
          defaultEffort: copilotModel?.defaultReasoningEffort,
          strict: false,
        })
        if (!resolved.ok) throw new Error('executor-unavailable')
        const reasoningEffort = resolved.reasoningEffort
        const maestrlyUltra = resolved.maestrlyUltra
        return runGitHubCopilotChat({
          ...turnMessageMeta,
          conversationId,
          projectId: executionContext.workspaceId,
          permissionScope: executionContext.permissionScope,
          cwd: executionContext.cwd,
          selection,
          harness: admittedHarness,
          mode: turnBehavior,
          maestro: maestroTurn,
          poolRouting,
          permMode: permModeFor(conversationId),
          reasoningEffort,
          maestrlyUltra,
          // The official catalog declares model vision; only EXPLICIT `false` downgrades the attachment to text.
          dropImages: !supportsChatToolImages({
            modelVision: copilotModel?.capabilities?.supports?.vision,
            runtimeImageUnsupported: getConvUiPrefs(conversationId).chat?.imagesUnsupported === true,
          }),
          manager,
          accountIdentity: admittedIdentity,
          broker: getBroker(),
          questionBroker: getQuestionBroker(),
          emit,
          ...backgroundPrefixHook,
          signal: controller.signal,
          responseStartedAt,
          contextWindow: turnContextWindow,
          compactHistory: compactActiveHistory,
          onSessionReady: (sessionId) => {
            if (!run.allowGitHubCopilotPersistence || (!selectionAccountId && githubCopilotIdentityTransitionPromise))
              return false
            try {
              manager.assertAccountIdentity(admittedIdentity)
            } catch {
              return false
            }
            run.githubCopilotSessionId = sessionId
            return true
          },
          canPersistSession: () => {
            if (!run.allowGitHubCopilotPersistence || (!selectionAccountId && githubCopilotIdentityTransitionPromise))
              return false
            try {
              manager.assertAccountIdentity(admittedIdentity)
              return true
            } catch {
              return false
            }
          },
        })
      })()
    } else if (useClaudeSubscription && claudeIdentityAtAdmission && claudeModelAtAdmission) {
      const admittedIdentity = claudeIdentityAtAdmission
      const claudeModel = claudeModelAtAdmission
      const selectedClaudeProviderId = selection.providerId
      const selectedClaudeModelId = selection.modelId
      turnPromise = (async () => {
        const manager = claudeRuntimeTarget?.manager ?? getClaudeSubscriptionManager(selectionAccountId)
        manager.assertAccountIdentity(admittedIdentity)
        const claudeAxes =
          initialClaudeAxes ?? claudeRuntimeAxes(conversationId, claudeModel, turnChatReasoning(conversationId))
        const { reasoningEffort, fastMode, maestrlyUltra } = claudeAxes
        const resolvedClaudeModelId = claudeModel.resolvedModel ?? claudeModel.value
        let effectiveTarget = claudeRuntimeTarget
        const hasCurrentSessionIdentity = (target = effectiveTarget): boolean => {
          if (claudePhysicalIdentityIsChanging(target?.providerId ?? selectedClaudeProviderId)) return false
          if (
            target &&
            (target.providerId !== run.effectiveProviderId ||
              target.accountIdentity.fingerprint !== run.claudeIdentity?.fingerprint ||
              target.accountIdentity.epoch !== run.claudeIdentity?.epoch)
          )
            return false
          try {
            const owner = target?.manager ?? manager
            if (getClaudeSubscriptionManager(target ? target.accountId : selectionAccountId) !== owner) return false
            owner.assertAccountIdentity(target?.accountIdentity ?? admittedIdentity)
            return true
          } catch {
            return false
          }
        }
        const canPersist = (target = effectiveTarget): boolean =>
          run.allowClaudePersistence && hasCurrentSessionIdentity(target)
        const initialTarget = claudeRuntimeTarget
        const promise = runClaudeChat({
          ...turnMessageMeta,
          ...steeringCallbacks,
          ...modelFallbackFailureHook,
          ...(claudeRuntimeTarget ? { initialTarget: claudeRuntimeTarget } : {}),
          failoverChain: claudeFailoverChain,
          resolveNextTarget: async (input: { attemptedProviderIds: ReadonlySet<string>; admit?: boolean }) => {
            const resolved = await resolveClaudeRuntimeTarget({
              logicalProviderId: selectedClaudeProviderId,
              modelId: selectedClaudeModelId,
              runtimeModelId: resolvedClaudeModelId,
              reasoningEffort,
              fastMode,
              chain: claudeFailoverChain,
              ...input,
              attemptedProviderIds: new Set([
                ...input.attemptedProviderIds,
                ...claudeFailoverChain.filter(claudePhysicalIdentityIsChanging),
              ]),
              signal: controller.signal,
            })
            return resolved.ok ? { ...resolved, target: { ...resolved.target, maestrlyUltra } } : resolved
          },
          onEffectiveTargetChanged: (target) => {
            if (controller.signal.aborted || !run.allowClaudePersistence) return
            effectiveTarget = target
            run.effectiveProviderId = target.providerId
            run.claudeSessionProviderId = target.providerId
            run.claudeSessionAccountId = target.accountId
            run.claudeIdentity = target.accountIdentity
            run.claudeSessionId = undefined
            observeTurnContextWindow(target.contextWindow)
          },
          onFailoverTransition: (event) => {
            chatDiag({
              type: 'subscription-failover',
              conversationId,
              ...event,
            })
            send(`chat:subscription-failover:${conversationId}`, event)
          },
          conversationId,
          projectId: executionContext.workspaceId,
          permissionScope: executionContext.permissionScope,
          cwd: executionContext.cwd,
          selection,
          resolvedModelId: resolvedClaudeModelId,
          harness: admittedHarness,
          mode: turnBehavior,
          maestro: maestroTurn,
          poolRouting,
          permMode: permModeFor(conversationId),
          reasoningEffort,
          fastMode,
          maestrlyUltra,
          dropImages: !supportsChatToolImages({
            modelVision: true,
            runtimeImageUnsupported: getConvUiPrefs(conversationId).chat?.imagesUnsupported === true,
          }),
          manager,
          accountIdentity: admittedIdentity,
          broker: getBroker(),
          questionBroker: getQuestionBroker(),
          emit,
          ...backgroundPrefixHook,
          signal: controller.signal,
          responseStartedAt,
          contextWindow: turnContextWindow,
          compactHistory: compactActiveHistory,
          onModelContextWindow: (contextWindow, target = effectiveTarget) => {
            if (target && !canPersist(target)) return
            observeTurnContextWindow(contextWindow)
            const owner = target?.manager ?? manager
            owner.observeModelContextWindow(selectedClaudeModelId, contextWindow)
            owner.observeModelContextWindow(target?.runtimeModelId ?? resolvedClaudeModelId, contextWindow)
          },
          onSessionReady: (sessionId, target = effectiveTarget) => {
            if (controller.signal.aborted || !run.allowClaudePersistence || !hasCurrentSessionIdentity(target))
              return false
            run.claudeSessionId = sessionId
            run.claudeSessionProviderId = target?.providerId ?? selectedClaudeProviderId
            run.claudeSessionAccountId = target ? target.accountId : selectionAccountId
            return true
          },
          canPersistSession: canPersist,
        })
        claudeRuntimeLeaseTransferred = true
        return promise.finally(() => {
          // A runner that rejects before registering its attempt still returns the service-owned probe.
          if (
            initialTarget?.availabilityLease &&
            getSubscriptionFailoverRouter().getHealth(initialTarget.providerId).halfOpenLeaseId ===
              initialTarget.availabilityLease.leaseId
          ) {
            getSubscriptionFailoverRouter().confirmAttemptOther(
              initialTarget.providerId,
              initialTarget.availabilityLease
            )
          }
        })
      })()
    } else if (useCursorSubscription && cursorIdentityAtAdmission) {
      const admittedIdentity = cursorIdentityAtAdmission
      const selectedCursorModelId = selection.modelId
      turnPromise = (async () => {
        const manager = getCursorSubscriptionManager(selectionAccountId)
        manager.assertAccountIdentity(admittedIdentity)
        const fastMode = turnChatFastMode(conversationId)
        const cursorModel = (await manager.listModels()).find((model) => model.id === selectedCursorModelId)
        if (!cursorModel) throw new Error('no-model')
        const resolved = resolveNativeReasoningEffort({
          requestedEffort: turnChatReasoning(conversationId),
          supportedEfforts: cursorReasoningEfforts(cursorModel),
          defaultEffort: undefined,
          strict: false,
        })
        if (!resolved.ok) throw new Error('executor-unavailable')
        return runCursorSubscriptionChat({
          ...turnMessageMeta,
          conversationId,
          projectId: executionContext.workspaceId,
          permissionScope: executionContext.permissionScope,
          cwd: executionContext.cwd,
          selection,
          mode: turnBehavior,
          harness: admittedHarness,
          permMode: permModeFor(conversationId),
          maestro: maestroTurn,
          poolRouting,
          fastMode,
          reasoningEffort: resolved.reasoningEffort,
          maestrlyUltra: resolved.maestrlyUltra,
          dropImages: !supportsChatToolImages({
            unknownVision: 'unsupported',
            imageInterpreterConfigured: !!getImageInterpreter(),
            runtimeImageUnsupported: getConvUiPrefs(conversationId).chat?.imagesUnsupported === true,
          }),
          manager,
          accountIdentity: admittedIdentity,
          broker: getBroker(),
          questionBroker: getQuestionBroker(),
          emit,
          ...backgroundPrefixHook,
          signal: controller.signal,
          responseStartedAt,
          contextWindow: turnContextWindow,
          canPersistSession: () => {
            if (!run.allowCursorPersistence || cursorAuth.busy(selectionAccountId)) return false
            try {
              manager.assertAccountIdentity(admittedIdentity)
              return true
            } catch {
              return false
            }
          },
        })
      })()
    } else if (useAntigravitySubscription && antigravityIdentityAtAdmission) {
      const admittedIdentity = antigravityIdentityAtAdmission
      const selectedModelId = selection.modelId
      // Read now: the runner persists this turn's own bubble before it may need a summary.
      const handoffSummarizer = handoffSummarizerFor(conversationId, isAntigravitySubscriptionProvider)
      turnPromise = (async () => {
        const manager = getAntigravitySubscriptionManager(selectionAccountId)
        manager.assertAccountIdentity(admittedIdentity)
        const entry = (await manager.listModels()).find((model) => model.id === selectedModelId)
        if (!entry) throw new Error('no-model')
        const resolved = resolveNativeReasoningEffort({
          requestedEffort: turnChatReasoning(conversationId),
          supportedEfforts: antigravityModelEfforts(entry),
          defaultEffort: entry.defaultEffort,
          strict: false,
        })
        if (!resolved.ok) throw new Error('executor-unavailable')
        return runAntigravitySubscriptionChat({
          ...turnMessageMeta,
          ...steeringCallbacks,
          conversationId,
          projectId: executionContext.workspaceId,
          permissionScope: executionContext.permissionScope,
          cwd: executionContext.cwd,
          selection,
          mode: turnBehavior,
          harness: admittedHarness,
          permMode: permModeFor(conversationId),
          maestro: maestroTurn,
          poolRouting,
          reasoningEffort: resolved.reasoningEffort,
          maestrlyUltra: resolved.maestrlyUltra,
          dropImages: !supportsChatToolImages({
            modelVision: true,
            runtimeImageUnsupported: getConvUiPrefs(conversationId).chat?.imagesUnsupported === true,
          }),
          manager,
          accountIdentity: admittedIdentity,
          broker: getBroker(),
          questionBroker: getQuestionBroker(),
          emit,
          ...backgroundPrefixHook,
          signal: controller.signal,
          responseStartedAt,
          contextWindow: turnContextWindow,
          compactHistory: (onProgress) => compactActiveHistory(undefined, onProgress, undefined, handoffSummarizer),
          canPersistSession: () => {
            if (!run.allowAntigravityPersistence || antigravityAuth.busy(selectionAccountId)) return false
            try {
              manager.assertAccountIdentity(admittedIdentity)
              return true
            } catch {
              return false
            }
          },
        })
      })()
    } else {
      if (useGrokSubscription && grokIdentityAtAdmission) {
        getGrokSubscriptionManager(selectionAccountId).assertAccountIdentity(grokIdentityAtAdmission)
      }
      turnPromise = runChat({
        ...turnMessageMeta,
        conversationId,
        projectId: executionContext.workspaceId,
        permissionScope: executionContext.permissionScope,
        cwd: executionContext.cwd,
        selection,
        harnessFlags: harnessFlagsAtAdmission,
        broker: getBroker(),
        questionBroker: getQuestionBroker(),
        emit,
        ...backgroundPrefixHook,
        signal: controller.signal,
        behaviorOverride: turnBehavior,
        assistantMessageId,
        assistantCreatedAt,
        responseStartedAt,
        contextWindow: turnContextWindow,
        // Mid-turn compaction produces only summary+usage; the runner persists the milestone inside the live bubble.
        compactHistory: (liveSummary) => compactActiveHistory(undefined, undefined, liveSummary),
        ...(fallbackTurnAxes
          ? { reasoningOverride: fallbackTurnAxes.reasoning ?? 'off', fastModeOverride: fallbackTurnAxes.fastMode }
          : {}),
        ...modelFallbackRunnerHooks,
        ...(maestroTurn ? { maestro: maestroTurn } : { poolRouting }),
      })
    }

    turnPromise
      .then(async ({ planSubmitted }) => {
        // A failure another model can fix continues the same turn there; the failed bubble keeps its output.
        if (modelFallbackTurn && hadError && !controller.signal.aborted) {
          modelFallbackContinuation = await decideModelFallback(
            modelFallbackFailure ?? modelFallbackErrorEvent,
            planSubmitted
          )
          if (modelFallbackContinuation) return
        }
        // Plan mode: a turn that ends well without `review_plan` leaves nothing to approve in the Plan tab. Ask
        // once, for the plan the model just wrote; the continuation never chains another guard.
        if (
          shouldGuardPlanSubmission({
            behavior: turnBehavior,
            planSubmitted,
            aborted: controller.signal.aborted,
            hadError,
            interrupted: wasInterrupted,
            alreadyGuarded: opts?.planGuardContinued === true,
            planReviewAvailable: !isBotMode() && !opts?.botAdmission && !autonomousPolicy(conversationId),
          })
        ) {
          planGuardContinuation = {
            prompt: maestroWorkerOrchestratorId ? MAESTRO_PLAN_GUARD_PROMPT : PLAN_GUARD_PROMPT,
          }
          return
        }
        // A plugin Stop hook may keep the agent going: its reason becomes an internal prompt, at most
        // MAX_STOP_HOOK_CONTINUATIONS turns in a row.
        if (hookTurn && !planSubmitted && !controller.signal.aborted && !hadError && !wasInterrupted) {
          const continuations = opts?.stopHookContinuations ?? 0
          const stop = await runStop(hookContext(controller.signal), continuations > 0)
          if (stop.continueWith && stop.plugin && !controller.signal.aborted) {
            const keepGoing = shouldContinueAfterStop(continuations)
            send(`chat:delta:${conversationId}`, {
              kind: 'hook-notice',
              plugin: stop.plugin,
              event: 'Stop',
              text: keepGoing
                ? stop.continueWith
                : `Stop hooks kept the agent going ${MAX_STOP_HOOK_CONTINUATIONS} times in a row, so the turn ends here.`,
              level: keepGoing ? 'info' : 'error',
            } satisfies ChatStreamEvent)
            if (keepGoing) {
              stopHookContinuation = {
                prompt: stopHookPrompt(stop.plugin, stop.continueWith),
                count: continuations + 1,
              }
              return
            }
          }
        }
        // Pure, tested decision (turn-status): abort→'idle'; error OR mid-stream cut→'error' (red);
        // otherwise→'ready'. `review_plan` retains ready behavior, but
        // emits it silently because the broker already played the dedicated plan alert.
        const { status, silentReady } = finalTurnCompletion({
          aborted: controller.signal.aborted,
          hadError,
          interrupted: wasInterrupted,
          planSubmitted,
        })
        const outcome = controller.signal.aborted
          ? ('cancelled' as const)
          : hadError || wasInterrupted
            ? ('error' as const)
            : ('success' as const)
        if (outcome === 'error') markAcceptedSteeringFailed()
        try {
          opts?.onComplete?.({ planSubmitted, outcome })
        } catch {
          // The lifecycle callback must not alter the turn outcome.
        }
        updateConversationStatus(conversationId, status)
        const statusOpts: { silent?: boolean; maestroWorker?: boolean; quiet?: boolean } = {}
        if (silentReady) statusOpts.silent = true
        const news = settleBackstage(outcome, turnErrorMessage)
        // Backstage is routine work: only what reached the conversation alerts. A decision pinned in this turn already
        // alerted the person, and stays pending in the inbox.
        if (status === 'ready' && orchestratorTurn && (news === null ? orchestratorTurn.askedPerson : !news))
          statusOpts.quiet = true
        if (maestroWorkerOrchestratorId) statusOpts.maestroWorker = true
        deps.emitStatus(conversationId, status, Object.keys(statusOpts).length > 0 ? statusOpts : undefined)
        if (controller.signal.aborted) {
          run.settleOutcome({ status: 'cancelled', assistantMessageId: run.messageId || null })
        } else if (hadError || wasInterrupted) {
          run.settleOutcome({
            status: 'error',
            error: (hadError && turnErrorMessage) || (wasInterrupted ? 'turn-interrupted' : 'turn-failed'),
            assistantMessageId: run.messageId || null,
          })
        } else {
          const assistantId = run.messageId
          const summaryText = assistantId
            ? getChatMessage(conversationId, assistantId)
                ?.parts.filter((p): p is Extract<MessagePart, { type: 'text' }> => p.type === 'text')
                .map((p) => p.text)
                .join('\n')
                .trim() || undefined
            : undefined
          const pendingPlan = planSubmitted ? getPendingPlan(conversationId) : null
          const submittedPlan = pendingPlan
            ? {
                version: pendingPlan.version,
                ...(pendingPlan.title ? { title: pendingPlan.title } : {}),
                content: pendingPlan.plan,
              }
            : undefined
          run.settleOutcome({
            status: 'success',
            assistantMessageId: run.messageId || null,
            ...(summaryText ? { summaryText } : {}),
            ...(submittedPlan ? { submittedPlan } : {}),
          })
        }
      })
      .catch(async (e) => {
        modelFallbackContinuation =
          modelFallbackTurn && !controller.signal.aborted ? await decideModelFallback(e, false) : null
        const continuing = modelFallbackContinuation != null
        if (!controller.signal.aborted && !continuing) markAcceptedSteeringFailed()
        if (!continuing) {
          try {
            opts?.onComplete?.({ planSubmitted: false, outcome: controller.signal.aborted ? 'cancelled' : 'error' })
          } catch {
            // The lifecycle callback must not mask the turn error.
          }
        }
        const message = useGitHubCopilot
          ? githubCopilotErrorMessage(e)
          : useClaudeSubscription
            ? claudeSubscriptionErrorMessage(e)
            : useCursorSubscription
              ? cursorSdkErrorMessage(e)
              : useAntigravitySubscription
                ? antigravityErrorMessage(e).message
                : useGrokSubscription
                  ? grokSubscriptionErrorMessage(e)
                  : e instanceof ChatConfigError
                    ? e.message
                    : e instanceof Error
                      ? e.message
                      : String(e)
        const ev: ChatStreamEvent = {
          kind: 'error',
          messageId: run.messageId || undefined,
          message,
          responseDurationMs: responseDurationMs(responseStartedAt),
        }
        if (run.messageId) {
          const persisted = getChatMessage(conversationId, run.messageId) ?? {
            id: run.messageId,
            conversationId,
            role: 'assistant' as const,
            parts: [],
            model: selection ?? undefined,
            mode: turnBehavior,
            ...spaceMeta,
            createdAt: assistantCreatedAt,
          }
          upsertChatMessage(applyChatEvent([persisted], ev)[0])
        }
        send(`chat:delta:${conversationId}`, ev)
        // The failed bubble keeps its record; the same turn continues on the next model.
        if (continuing) return
        hadError = true
        settleBackstage('error', message)
        updateConversationStatus(conversationId, 'error')
        deps.emitStatus(conversationId, 'error', maestroWorkerOrchestratorId ? { maestroWorker: true } : undefined)
        run.settleOutcome({ status: 'error', error: message, assistantMessageId: run.messageId || null })
      })
      .finally(async () => {
        // Release the slot BEFORE 'done' so the next queued turn does not get "busy"; 'done' is the ONLY
        // turn-end signal (the renderer advances the queue only here) — avoids double triggering (finish + done).
        applyCodexTurnControl(null)
        if (controller.signal.aborted) markAcceptedSteeringFailed()
        if (turnBehavior === 'maestro' && conv.cwd) {
          void reconcileSwarmMerges(conversationId, createMaestroSwarmGit(conv.cwd))
            .then((merged) => {
              // The summary line of this stretch counts what it merged, which git tells only now.
              if (!merged.length || turnSpace !== 'backstage' || !run.messageId) return
              setMergedTasks(run.messageId, merged)
              notifyMaestroSwarmChanged(conversationId)
            })
            .catch((error) => {
              console.warn('[maestro-swarm] merge reconciliation failed:', error)
            })
        }
        if (active.get(conversationId) === run) active.delete(conversationId)
        clearHumanTurnOrigin(conversationId, run)
        clearLinkedTurnOrigin(conversationId, run)
        clearMaestroWorkerTurn(conversationId, run)
        clearMaestroOrchestratorTurn(conversationId, run)
        assistantActionBudget.clear(`message:${userMessageId}`)
        turnSnapshot?.end(run.messageId || null)
        releaseCwdActivityOnce()
        if (!controller.signal.aborted) {
          scheduleMemoryExtraction(conversationId)
          void maybeScheduleBackgroundCompaction(conversationId)
        }
        if (hookTurn) removeHookTranscript(conversationId)
        // Host continuations (the Plan guard, a Stop hook asking for more) run as an internal turn that settles this
        // one when it ends; they keep the authority this turn was admitted with and the Plan guard's "already
        // continued" mark, so a user turn gets at most one Plan guard.
        const keptAdmission = {
          ...(opts?.botAdmission ? { botAdmission: opts.botAdmission } : {}),
          ...(opts?.remoteAdmission ? { remoteAdmission: true } : {}),
          ...(opts?.runnerSignal ? { runnerSignal: opts.runnerSignal } : {}),
          ...(maestroWorkerOrchestratorId
            ? { maestroWorker: { orchestratorConversationId: maestroWorkerOrchestratorId } }
            : {}),
          ...(orchestratorTurn ? { maestroTurn: maestroTurnCarry(orchestratorTurn) } : {}),
        }
        releaseStrictSelection?.()
        // Model fallback: a continuation carries the frozen chain on; otherwise this attempt settles its circuits.
        const fallbackNext = modelFallbackContinuation
        clearActiveModelFallback(conversationId, modelFallbackTurn)
        if (modelFallbackTurn && !fallbackNext) {
          settleRootModelFallback(
            modelFallbackTurn,
            controller.signal.aborted ? 'cancelled' : hadError || wasInterrupted ? 'error' : 'success',
            modelFallbackDeps
          )
        }
        if (fallbackNext) {
          chatDiag({
            kind: 'model-fallback-continue',
            conv: conversationId,
            reason: fallbackNext.classification.reason,
            from: `${fallbackNext.event.fromProviderId}/${fallbackNext.event.fromModelId}`,
            to: `${fallbackNext.event.toProviderId}/${fallbackNext.event.toModelId}`,
            switches: fallbackNext.state.switches,
          })
          emitModelFallbackEvent(wc, conversationId, fallbackNext.event)
        }
        const guard = fallbackNext
          ? {
              prompt: MODEL_FALLBACK_CONTINUE_PROMPT,
              failure: 'model-fallback',
              opts: {
                modelFallback: fallbackNext.state,
                skipMemory: true,
                ...(opts?.planGuardContinued ? { planGuardContinued: true } : {}),
                ...(opts?.stopHookContinuations ? { stopHookContinuations: opts.stopHookContinuations } : {}),
                ...keptAdmission,
              },
            }
          : planGuardContinuation
            ? {
                prompt: planGuardContinuation.prompt,
                failure: 'plan-guard',
                opts: {
                  planGuardContinued: true,
                  ...(opts?.stopHookContinuations ? { stopHookContinuations: opts.stopHookContinuations } : {}),
                  ...keptAdmission,
                },
              }
            : stopHookContinuation
              ? {
                  prompt: stopHookContinuation.prompt,
                  failure: 'stop-hook',
                  opts: {
                    stopHookContinuations: stopHookContinuation.count,
                    ...(opts?.planGuardContinued ? { planGuardContinued: true } : {}),
                    ...keptAdmission,
                  },
                }
              : null
        // Every host continuation of this turn stays on the model chain (and the model) it ran on.
        const keptModelFallback = modelFallbackTurn ? { modelFallback: modelFallbackTurn } : {}
        if (guard) {
          const continuation = await startSend(deps, wc, conversationId, guard.prompt, undefined, {
            ...keptModelFallback,
            ...guard.opts,
            internal: true,
            onOutcome: (continuationOutcome) => {
              run.settleOutcome(continuationOutcome)
            },
            onComplete: (result) => {
              try {
                opts?.onComplete?.(result)
              } catch {
                // The external callback does not govern the guard lifecycle.
              }
            },
          })
          if (!continuation.ok) {
            try {
              opts?.onComplete?.({ planSubmitted: false, outcome: 'error' })
            } catch {
              // The guard admission failure is already reflected below.
            }
            settleBackstage('error', continuation.error)
            updateConversationStatus(conversationId, 'error')
            deps.emitStatus(conversationId, 'error', maestroWorkerOrchestratorId ? { maestroWorker: true } : undefined)
            run.settleOutcome({
              status: 'error',
              error: continuation.error ?? `${guard.failure}-admission-failed`,
              assistantMessageId: null,
            })
            send(`chat:delta:${conversationId}`, { kind: 'done' })
          }
          run.settleDone()
          return
        }
        send(`chat:delta:${conversationId}`, { kind: 'done' })
        run.settleDone()
        if (!controller.signal.aborted) queueMicrotask(() => void drainChatQueue(conversationId))
      })

    return { ok: true }
  } catch (error) {
    releaseStrictSelection?.()
    if (admittedRun && active.get(conversationId) === admittedRun) active.delete(conversationId)
    if (admittedRun) clearHumanTurnOrigin(conversationId, admittedRun)
    if (admittedRun) clearLinkedTurnOrigin(conversationId, admittedRun)
    if (admittedRun) clearMaestroWorkerTurn(conversationId, admittedRun)
    if (admittedRun) clearMaestroOrchestratorTurn(conversationId, admittedRun)
    turnSnapshot?.end(admittedRun?.messageId || null)
    releaseCwdActivityOnce()
    if (admittedRun) {
      // Failure before producing a message: the internal handle needs an outcome (never leave it pending).
      const message = error instanceof Error ? error.message : String(error)
      admittedRun.settleOutcome({ status: 'error', error: message, assistantMessageId: admittedRun.messageId || null })
    }
    admittedRun?.settleDone()
    if (isGitHubCopilotSubscriptionProvider(selection?.providerId)) {
      throw new Error(githubCopilotErrorMessage(error))
    }
    if (isClaudeSubscriptionProvider(selection?.providerId)) {
      throw new Error(claudeSubscriptionErrorMessage(error))
    }
    if (isGrokSubscriptionProvider(selection?.providerId)) {
      throw new Error(grokSubscriptionErrorMessage(error))
    }
    throw error
  } finally {
    settleCodexRuntimeLeaseIfUnowned()
    settleClaudeRuntimeLeaseIfUnowned()
    turnSnapshot?.abandon()
    releaseConversationOperation(conversationId, operation)
    // Exit without a durable message → sidecars created during this admission would be orphaned (no owner row).
    if (!messageDurable && createdArtifactIds.length) {
      await deleteAttachmentImages(conversationId, createdArtifactIds)
    }
  }
}

/**
 * IMPLEMENTATION turn for an approved plan (triggered by plan-ipc on approve). Uses the CURRENT model/mode
 * (the conversation is already in Agent mode). Instructions and final plan go INLINE in an INTERNAL message
 * (hidden bubble), explicitly identifying the content as not a worktree file. The user sees only implementation.
 */
export async function runApprovedPlan(conversationId: string, plan: string, title?: string): Promise<void> {
  if (!savedDeps) return
  const wc = getMainWebContents()
  if (!wc) return
  // A plan approved in another conversation (a Maestro sibling) becomes this one's plan. The record serves later
  // compactions only, so failing to write it never holds back the implementation.
  try {
    recordApprovedPlan(conversationId, plan, title)
  } catch {
    // The transcript still holds the plan; the store rebuilds it from there.
  }
  const prompt = tFor(getLocale(), 'prompts')('planBroker.implementApprovedPlan', { plan })
  const sendApproved = () => startSend(savedDeps!, wc, conversationId, prompt, undefined, { internal: true })
  let r = await sendApproved()
  if (!r.ok && r.error === 'busy') {
    await waitForConversationSlot(conversationId)
    r = await sendApproved()
  }
  // The pending action was consumed and mode changed to Agent; if the turn could not start (e.g. 'busy', 'no-key'),
  // notify the UI instead of failing silently (the plan stays in history for the user to request again).
  reportDecisionTurnFailure(conversationId, r)
}

/**
 * Plan REVISION turn (triggered by plan-ipc on revise). Structured feedback remains persisted and
 * reaches the model as an INTERNAL message; the user sees the resulting revision, not operational instructions.
 */
export async function runPlanRevision(
  conversationId: string,
  feedbackText: string,
  expectedRevisionVersion?: number
): Promise<void> {
  const releaseFailedRevision = () => releasePlanRevision(conversationId, expectedRevisionVersion)
  if (!savedDeps) {
    releaseFailedRevision()
    return
  }
  const wc = getMainWebContents()
  if (!wc) {
    releaseFailedRevision()
    return
  }
  const sendRevision = () =>
    startSend(savedDeps!, wc, conversationId, feedbackText, undefined, {
      internal: true,
      onComplete: ({ planSubmitted, outcome }) => {
        if (outcome !== 'success' || !planSubmitted) releaseFailedRevision()
      },
    })
  let r: { ok: boolean; error?: string }
  try {
    r = await sendRevision()
  } catch (error) {
    releaseFailedRevision()
    r = { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
  if (!r.ok && r.error === 'busy') {
    try {
      await waitForConversationSlot(conversationId)
    } catch (error) {
      releaseFailedRevision()
      r = { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
    if (r.ok || r.error === 'busy') {
      try {
        r = await sendRevision()
      } catch (error) {
        releaseFailedRevision()
        r = { ok: false, error: error instanceof Error ? error.message : String(error) }
      }
    }
  }
  if (!r.ok) releaseFailedRevision()
  reportDecisionTurnFailure(conversationId, r)
}

/**
 * Maestro orchestrator approval turn: switches the worker from Plan to its target implementation mode
 * (`agent` or `design`), records the approved plan, and starts implementation with `reportBack: true`.
 */
export async function startMaestroWorkerPlanImplementationTurn(input: {
  orchestratorConversationId: string
  workerConversationId: string
  decisionId: string
  targetMode: 'agent' | 'design'
  approvedPlan: string
  title?: string
  feedback?: string
}): Promise<{ ok: true } | { ok: false; error: string }> {
  if (!savedDeps) return { ok: false, error: 'chat-unavailable' }
  const wc = getMainWebContents()
  if (!wc) return { ok: false, error: 'desktop-window-unavailable' }
  try {
    recordApprovedPlan(input.workerConversationId, input.approvedPlan, input.title)
  } catch {
    // Non-fatal: the approved plan travels inline in the prompt as well.
  }
  setChatMode(input.workerConversationId, input.targetMode)
  sendChatEvent(wc, `chat:mode:${input.workerConversationId}`, input.targetMode)

  const basePrompt = tFor(getLocale(), 'prompts')('planBroker.implementApprovedPlan', { plan: input.approvedPlan })
  const guidance = input.feedback?.trim()
  const prompt = guidance ? `${basePrompt}\n\n# Orchestrator guidance\n${guidance}` : basePrompt
  const sendImpl = () =>
    startSend(savedDeps!, wc, input.workerConversationId, prompt, undefined, {
      internal: true,
      hiddenParts: [conversationLinkFramingPart(tFor(getLocale(), 'prompts')('conversationLink.seedReportBack'))],
      maestroWorker: { orchestratorConversationId: input.orchestratorConversationId },
      onOutcome: (outcome: InternalTurnOutcome) =>
        void import('../conversation-link-service')
          .then(({ getConversationLinkService }) => getConversationLinkService())
          .then((service) =>
            service.relayWorkerPlanTurnResult({
              decisionId: input.decisionId,
              orchestratorId: input.orchestratorConversationId,
              workerConversationId: input.workerConversationId,
              outcome,
            })
          )
          .catch(() => undefined),
    })

  let r = await sendImpl()
  if (!r.ok && r.error === 'busy') {
    await waitForConversationSlot(input.workerConversationId)
    r = await sendImpl()
  }
  return r.ok ? { ok: true } : { ok: false, error: r.error ?? 'unavailable' }
}

/**
 * Maestro orchestrator revision turn: keeps the worker in Plan mode and delivers structured revision
 * feedback with `reportBack: true` so the resubmitted plan relays back to the orchestrator.
 */
export async function startMaestroWorkerPlanRevisionTurn(input: {
  orchestratorConversationId: string
  workerConversationId: string
  decisionId: string
  feedbackText: string
  expectedRevisionVersion?: number
}): Promise<{ ok: true } | { ok: false; error: string }> {
  const releaseFailedRevision = () => releasePlanRevision(input.workerConversationId, input.expectedRevisionVersion)
  if (!savedDeps) {
    releaseFailedRevision()
    return { ok: false, error: 'chat-unavailable' }
  }
  const wc = getMainWebContents()
  if (!wc) {
    releaseFailedRevision()
    return { ok: false, error: 'desktop-window-unavailable' }
  }
  const sendRevision = () =>
    startSend(savedDeps!, wc, input.workerConversationId, input.feedbackText, undefined, {
      internal: true,
      hiddenParts: [conversationLinkFramingPart(tFor(getLocale(), 'prompts')('conversationLink.seedReportBack'))],
      maestroWorker: { orchestratorConversationId: input.orchestratorConversationId },
      onComplete: ({ planSubmitted, outcome }) => {
        if (outcome !== 'success' || !planSubmitted) releaseFailedRevision()
      },
      onOutcome: (outcome: InternalTurnOutcome) =>
        void import('../conversation-link-service')
          .then(({ getConversationLinkService }) => getConversationLinkService())
          .then((service) =>
            service.relayWorkerPlanTurnResult({
              decisionId: input.decisionId,
              orchestratorId: input.orchestratorConversationId,
              workerConversationId: input.workerConversationId,
              outcome,
            })
          )
          .catch(() => undefined),
    })

  let r: { ok: boolean; error?: string }
  try {
    r = await sendRevision()
  } catch (error) {
    releaseFailedRevision()
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
  if (!r.ok && r.error === 'busy') {
    try {
      await waitForConversationSlot(input.workerConversationId)
      r = await sendRevision()
    } catch (error) {
      releaseFailedRevision()
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
  }
  if (!r.ok) releaseFailedRevision()
  return r.ok ? { ok: true } : { ok: false, error: r.error ?? 'unavailable' }
}

async function waitForConversationSlot(conversationId: string): Promise<void> {
  const run = active.get(conversationId)
  const operation = pendingConversationOperations.get(conversationId)
  const review = reviewService?.lockFor(conversationId)
  await Promise.all([
    run?.done ?? Promise.resolve(),
    operation?.done ?? Promise.resolve(),
    review?.released ?? Promise.resolve(),
  ])
}

/** Emits a conversation error when a plan decision turn (implement/revise) could not start. */
function reportDecisionTurnFailure(conversationId: string, r: { ok: boolean; error?: string }): void {
  if (r.ok || r.error === 'busy') return // 'busy' = a turn is already running; do not overwrite with an error.
  const wc = getMainWebContents()
  const message = tFor(getLocale(), 'prompts')('planBroker.decisionTurnFailed', { reason: r.error ?? 'unknown-error' })
  if (wc) sendChatEvent(wc, `chat:delta:${conversationId}`, { kind: 'error', message })
  updateConversationStatus(conversationId, 'error')
  savedDeps?.emitStatus(conversationId, 'error')
}

/** Visible error on a conversation whose dispatched first turn could not start; the journal keeps it retryable. */
export function reportConversationDispatchStartFailure(
  conversationId: string,
  reason: string,
  options?: { maestroWorker?: boolean }
): void {
  if (reason === 'busy') return
  const wc = getMainWebContents()
  const message = tFor(getLocale(), 'prompts')('conversationDispatch.startFailed', { reason })
  if (wc) sendChatEvent(wc, `chat:delta:${conversationId}`, { kind: 'error', message })
  updateConversationStatus(conversationId, 'error')
  savedDeps?.emitStatus(conversationId, 'error', options?.maestroWorker ? { maestroWorker: true } : undefined)
}

function stop(conversationId: string): void {
  routingVoice.get(conversationId)?.abort()
  releasePlanRevision(conversationId)
  cancelBackgroundJob(conversationId, true)
  if (chatMessageQueue.clear(conversationId)) publishChatQueue(conversationId)
  const run = active.get(conversationId)
  if (run) {
    run.controller.abort()
  }
  pendingConversationOperations.get(conversationId)?.controller.abort()
  getBroker().rejectConversation(conversationId)
  getQuestionBroker().rejectConversation(conversationId)
}

async function waitForRuns(runs: ActiveRun[], timeoutMs = 5_000): Promise<void> {
  if (!runs.length) return
  let timeout: NodeJS.Timeout | undefined
  await Promise.race([
    Promise.allSettled(runs.map((run) => run.done)),
    new Promise<void>((resolve) => {
      timeout = setTimeout(resolve, timeoutMs)
    }),
  ])
  if (timeout) clearTimeout(timeout)
}

async function waitForChatShutdown(
  conversationId: string,
  run: ActiveRun | undefined,
  operation: PendingConversationOperation | undefined,
  timeoutMs: number
): Promise<boolean> {
  const pending = [run?.done, operation?.done].filter((value): value is Promise<void> => !!value)
  if (pending.length > 0) {
    let timer: NodeJS.Timeout | undefined
    await Promise.race([
      Promise.allSettled(pending),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs)
      }),
    ])
    if (timer) clearTimeout(timer)
  }
  return !active.has(conversationId) && !pendingConversationOperations.has(conversationId)
}

async function invalidateActiveCodexRun(conversationId: string, run: ActiveRun, deleteThread = true): Promise<void> {
  run.allowCodexThreadLifecycle = false
  run.allowCodexPersistence = false
  stop(conversationId)
  await waitForRuns([run])
  const threadId = run.codexThreadId
  if (!deleteThread || !threadId) return // If created after timeout, `onThreadReady(false)` hard-deletes it in the runner itself.
  // Hard-delete must run in the physical OWNER account's CODEX_HOME, not the logical selection.
  // Explicit null = default account; only fall back if the owner has not yet been recorded.
  const accountId =
    run.codexThreadAccountId !== undefined
      ? run.codexThreadAccountId
      : subscriptionAccountId(run.effectiveProviderId ?? run.providerId)
  await deleteManagedCodexThread(conversationId, threadId, { accountId })
}

async function invalidateActiveRunUsingCodex(
  conversationId: string,
  run: ActiveRun,
  deleteCodexThread = true
): Promise<void> {
  if (isCodexSubscriptionProvider(run.providerId)) {
    await invalidateActiveCodexRun(conversationId, run, deleteCodexThread)
    return
  }
  // A helper can borrow Codex while the root belongs to Claude/Copilot/BYOK. Abort the root so its helper
  // signal stops too, but do not apply Codex-thread persistence cleanup to a non-Codex conversation.
  stop(conversationId)
  await waitForRuns([run])
}

async function invalidateActiveGitHubCopilotRun(conversationId: string, run: ActiveRun): Promise<void> {
  run.allowGitHubCopilotPersistence = false
  stop(conversationId)
  await waitForRuns([run])
  // The runner deletes sessions not yet persisted; this path covers bindings from previous/resumed turns.
  await deleteGitHubCopilotSessionForConversation(conversationId)
}

async function invalidateActiveCursorRun(conversationId: string, run: ActiveRun): Promise<void> {
  run.allowCursorPersistence = false
  stop(conversationId)
  await waitForRuns([run])
  await deleteCursorAgentForConversation(conversationId)
}

async function invalidateActiveAntigravityRun(conversationId: string, run: ActiveRun): Promise<void> {
  run.allowAntigravityPersistence = false
  stop(conversationId)
  await waitForRuns([run])
  await deleteAntigravitySessionForConversation(conversationId)
}

async function invalidateActiveClaudeRun(conversationId: string, run: ActiveRun): Promise<void> {
  run.allowClaudePersistence = false
  stop(conversationId)
  await run.done
  await deleteClaudeSessionForConversation(conversationId)
}

/**
 * External conversation teardown (archive/delete/CLI switch): first revoke official thread persistence,
 * then abort and await the run. User `chat:stop` still uses `stop()` and may preserve the interrupted thread.
 */
export async function stopChat(conversationId: string): Promise<void> {
  if (typeof conversationId !== 'string') return
  await cancelPendingConversationOperation(conversationId)
  const run = active.get(conversationId)
  if (run && isCodexSubscriptionProvider(run.providerId)) {
    await invalidateActiveCodexRun(conversationId, run)
  } else if (run && isGitHubCopilotSubscriptionProvider(run.providerId)) {
    await invalidateActiveGitHubCopilotRun(conversationId, run)
  } else if (run && isCursorSubscriptionProvider(run.providerId)) {
    await invalidateActiveCursorRun(conversationId, run)
  } else if (run && isAntigravitySubscriptionProvider(run.providerId)) {
    await invalidateActiveAntigravityRun(conversationId, run)
  } else if (run && isClaudeSubscriptionProvider(run.providerId)) {
    await invalidateActiveClaudeRun(conversationId, run)
  } else {
    stop(conversationId)
    if (run) await waitForRuns([run])
  }
  // An open review or a running check ends with the conversation; nothing is handed off.
  await reviewService?.close(conversationId)
}

/** Runtime barrier: confirms only after `active` and the admission operation exit through the actual finally. */
export async function stopChatAndWait(conversationId: string, timeoutMs = 10_000): Promise<boolean> {
  if (typeof conversationId !== 'string') return true
  const run = active.get(conversationId)
  const operation = pendingConversationOperations.get(conversationId)
  stop(conversationId)
  operation?.controller.abort(new Error('Conversation is being migrated'))
  return waitForChatShutdown(conversationId, run, operation, timeoutMs)
}

/** Account changes never abort BYOK providers; stop and await only official-runtime turns.
 * Scope = physical DEFAULT account: default logout preserves runs already failed over to a slot,
 * unless work remains active on the default account itself (e.g. a subagent). */
async function stopActiveCodexRuns(
  excludeOperations: ReadonlySet<PendingConversationOperation> = new Set()
): Promise<void> {
  cancelPendingCodexOperations(excludeOperations)
  const helperOperations = abortPendingCodexHelperOperations(CODEX_SUBSCRIPTION_PROVIDER_ID, excludeOperations)
  const codexRuns = [...active.entries()].filter(([, run]) =>
    runUsesPhysicalProvider(run, CODEX_SUBSCRIPTION_PROVIDER_ID)
  )
  // A per-thread hard-delete is deferred until the helper barrier below; the account-wide delete must never race
  // an ephemeral operation that still owns the same CODEX_HOME.
  await Promise.all(codexRuns.map(([conversationId, run]) => invalidateActiveRunUsingCodex(conversationId, run, false)))
  await waitForCodexEphemeralAttempts(
    CODEX_SUBSCRIPTION_PROVIDER_ID,
    helperOperations.map((operation) => operation.done)
  )
}

async function resetCodexAccountThreads(
  excludeOperations: ReadonlySet<PendingConversationOperation> = new Set()
): Promise<void> {
  await stopActiveCodexRuns(excludeOperations)
  await deleteAllManagedCodexThreads({ accountId: null })
  resetCodexRateLimitBinding(getCodexSubscriptionManager(), CODEX_SUBSCRIPTION_PROVIDER_ID)
  getSubscriptionFailoverRouter().resetProvider(CODEX_SUBSCRIPTION_PROVIDER_ID)
}

async function resetGitHubCopilotAccountSessions(): Promise<void> {
  cancelPendingGitHubCopilotOperations()
  const runs = [...active.entries()].filter(
    ([, run]) => isGitHubCopilotSubscriptionProvider(run.providerId) && subscriptionAccountId(run.providerId) === null
  )
  await Promise.all(runs.map(([conversationId, run]) => invalidateActiveGitHubCopilotRun(conversationId, run)))
  await deleteAllManagedGitHubCopilotSessions(undefined, { accountId: null })
}

async function resetPhysicalClaudeAccount(providerId: string, accountId: string | null): Promise<void> {
  const operations = new Set(
    [...pendingConversationOperations.values()].filter(
      (operation) => pendingPhysicalProviderId(operation) === providerId
    )
  )
  const attempts = listClaudeAttempts().filter((attempt) => attempt.providerId === providerId)
  for (const attempt of attempts) {
    const operation = attempt.conversationId ? pendingConversationOperations.get(attempt.conversationId) : undefined
    if (operation) operations.add(operation)
    attempt.abort(new Error('Claude account changed'))
  }
  for (const operation of operations) operation.controller.abort(new Error('Claude account changed'))
  getClaudeSubscriptionManager(accountId).abortAllQueries()
  const runs = [...active.entries()].filter(([, run]) => runUsesPhysicalProvider(run, providerId))
  for (const [conversationId, run] of runs) {
    run.allowClaudePersistence = false
    stop(conversationId)
  }
  // Identity mutation must wait for actual finally/release, including helpers before root admission.
  await Promise.all([
    ...[...operations].map((operation) => operation.done),
    ...attempts.map((attempt) => attempt.done),
    ...runs.map(([, run]) => run.done),
  ])
  await deleteAllManagedClaudeSessions(undefined, { accountId })
  getSubscriptionFailoverRouter().resetProvider(providerId)
}

async function resetClaudeAccountSessions(): Promise<void> {
  cancelPendingClaudeOperations()
  await resetPhysicalClaudeAccount(subscriptionProviderIdFor('claude-subscription', null), null)
}

async function resetCursorAccountSessions(accountId: string | null = null): Promise<void> {
  const manager = listCursorSubscriptionManagers().find((candidate) => candidate.accountId === accountId)
  if (manager) abortCursorAccountRuns(manager)
  const providerId = subscriptionProviderIdFor('cursor-subscription', accountId)
  for (const operation of pendingConversationOperations.values()) {
    if (operation.providerId === providerId) operation.controller.abort(new Error('Cursor account changed'))
  }
  const runs = [...active.entries()].filter(([, run]) => run.providerId === providerId)
  await Promise.all(runs.map(([id, run]) => invalidateActiveCursorRun(id, run)))
  await deleteAllManagedCursorAgents({ accountId })
}

/** Identity boundary for one Google AI account: abort its turns and forget its ACP sessions. */
async function resetAntigravityAccountSessions(accountId: string | null = null): Promise<void> {
  const providerId = subscriptionProviderIdFor('antigravity-subscription', accountId)
  for (const operation of pendingConversationOperations.values()) {
    if (operation.providerId === providerId) operation.controller.abort(new Error('Google AI account changed'))
  }
  const runs = [...active.entries()].filter(([, run]) => run.providerId === providerId)
  await Promise.all(runs.map(([id, run]) => invalidateActiveAntigravityRun(id, run)))
  clearAntigravitySessionBindings(accountId)
  for (const manager of listAntigravitySubscriptionManagers()) {
    if (manager.accountId === accountId) await manager.closeSessions().catch(() => undefined)
  }
}

async function resetGrokAccountSessions(): Promise<void> {
  cancelPendingGrokOperations()
  const runs = [...active.entries()].filter(
    ([, run]) => isGrokSubscriptionProvider(run.providerId) && subscriptionAccountId(run.providerId) === null
  )
  await Promise.all(
    runs.map(async ([conversationId, run]) => {
      stop(conversationId)
      await waitForRuns([run])
    })
  )
  invalidateProvider(subscriptionProviderIdFor('grok-subscription', null))
}

/** Identity boundary for an additional SLOT: abort turns PHYSICALLY using the account and delete only its threads/sessions. */
async function resetSubscriptionAccountState(providerId: string, accountId: string): Promise<void> {
  if (isClaudeSubscriptionProvider(providerId)) {
    await resetPhysicalClaudeAccount(providerId, accountId)
    return
  }
  const matchesLogical = (candidate: string | null | undefined) =>
    !!candidate && subscriptionAccountId(candidate) === accountId
  const helperOperations = isCodexSubscriptionProvider(providerId) ? abortPendingCodexHelperOperations(providerId) : []
  for (const [, operation] of pendingConversationOperations) {
    const physical = pendingPhysicalProviderId(operation)
    if (matchesLogical(physical)) operation.controller.abort(new Error('Subscription account changed'))
  }
  const runs = [...active.entries()].filter(([, run]) => {
    if (isCodexSubscriptionProvider(providerId)) {
      return physicalAccountId(run) === accountId || runUsesPhysicalProvider(run, providerId)
    }
    return matchesLogical(run.providerId)
  })
  if (isCodexSubscriptionProvider(providerId)) {
    // The account-wide delete below is the deferred physical cleanup. Do not hard-delete an individual thread
    // before the helper barrier has confirmed that this account's CODEX_HOME is quiescent.
    await Promise.all(runs.map(([conversationId, run]) => invalidateActiveRunUsingCodex(conversationId, run, false)))
    await waitForCodexEphemeralAttempts(
      providerId,
      helperOperations.map((operation) => operation.done)
    )
    await deleteAllManagedCodexThreads({ accountId })
    resetCodexRateLimitBinding(getCodexSubscriptionManager(accountId), providerId)
    getSubscriptionFailoverRouter().resetProvider(providerId)
    return
  }
  if (isCursorSubscriptionProvider(providerId)) {
    await resetCursorAccountSessions(accountId)
    return
  }
  if (isAntigravitySubscriptionProvider(providerId)) {
    await resetAntigravityAccountSessions(accountId)
    return
  }
  if (isGitHubCopilotSubscriptionProvider(providerId)) {
    await Promise.all(runs.map(([conversationId, run]) => invalidateActiveGitHubCopilotRun(conversationId, run)))
    await deleteAllManagedGitHubCopilotSessions(undefined, { accountId })
    return
  }
  if (isGrokSubscriptionProvider(providerId)) {
    await Promise.all(
      runs.map(async ([conversationId, run]) => {
        stop(conversationId)
        await waitForRuns([run])
      })
    )
    invalidateProvider(providerId)
    return
  }
}

// ----------------------------------------------------------------------------
// Login/logout for additional SLOTS (multiple accounts). Deliberately simpler than default-account flows:
// each slot has its own home/credentials and does not share global state machines
// (loginPending/transition) — explicit slot reset is the identity boundary.
// ----------------------------------------------------------------------------

function broadcastCodexAccountAuth(accountId: string, status: CodexSubscriptionAuthStatus): void {
  broadcastCodexAuth({ ...status, accountId })
}

async function loginCodexSubscriptionAccount(
  accountId: string
): Promise<{ ok: boolean; authUrl?: string; status?: CodexSubscriptionAuthStatus; error?: string }> {
  if (!getSubscriptionAccount(accountId)) return { ok: false, error: 'unknown-account' }
  const providerId = subscriptionProviderIdFor('codex-subscription', accountId)
  const signingIn: CodexSubscriptionAuthStatus = { state: 'signing-in', authenticated: false, accountId }
  try {
    await ensurePackagedProviderAsset('codex-runtime')
    const recovered = await codexAuthStatus({ force: true, refreshToken: false }, undefined, accountId)
    const recoveredWithAccount = { ...recovered, accountId }
    if (recovered.authenticated || recovered.state === 'signed-in') {
      broadcastCodexAccountAuth(accountId, recoveredWithAccount)
      return { ok: true, status: recoveredWithAccount }
    }
    if (recovered.state !== 'signed-out') {
      broadcastCodexAccountAuth(accountId, recoveredWithAccount)
      return {
        ok: false,
        error: recovered.error || 'ChatGPT account is unavailable.',
        status: recoveredWithAccount,
      }
    }
    broadcastCodexAccountAuth(accountId, signingIn)
    await resetSubscriptionAccountState(providerId, accountId)
    const manager = getCodexSubscriptionManager(accountId)
    const attempt = await manager.startLogin()
    void manager
      .waitForLogin(attempt.loginId)
      .then(async (completion) => {
        if (!completion.success) {
          broadcastCodexAccountAuth(accountId, {
            state: 'error',
            authenticated: false,
            error: completion.error || 'ChatGPT login failed.',
          })
          return
        }
        const status = await codexAuthStatus({ force: true, refreshToken: false }, undefined, accountId)
        broadcastCodexAccountAuth(accountId, status)
      })
      .catch((error) => {
        broadcastCodexAccountAuth(accountId, {
          state: 'error',
          authenticated: false,
          error: error instanceof Error ? error.message : String(error),
        })
      })
    return { ok: true, authUrl: attempt.authUrl ?? undefined, status: signingIn }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    const failed: CodexSubscriptionAuthStatus = { state: 'error', authenticated: false, error: message, accountId }
    broadcastCodexAccountAuth(accountId, failed)
    return { ok: false, error: message, status: failed }
  }
}

async function logoutCodexSubscriptionAccount(
  accountId: string
): Promise<{ ok: boolean; status?: CodexSubscriptionAuthStatus; error?: string }> {
  const providerId = subscriptionProviderIdFor('codex-subscription', accountId)
  try {
    await resetSubscriptionAccountState(providerId, accountId)
    try {
      await getCodexSubscriptionManager(accountId).logout()
    } finally {
      await deleteAllManagedCodexThreads({ accountId })
    }
    const status = await codexAuthStatus({ force: true, refreshToken: false }, undefined, accountId)
    broadcastCodexAccountAuth(accountId, status)
    return { ok: true, status: { ...status, accountId } }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

function broadcastGitHubCopilotAccountAuth(accountId: string, status: ChatSubscriptionAuthStatus): void {
  broadcastGitHubCopilotAuth({ ...status, accountId })
}

async function loginGitHubCopilotSubscriptionAccount(accountId: string): Promise<{
  ok: boolean
  verificationUrl?: string
  userCode?: string
  status?: ChatSubscriptionAuthStatus
  error?: string
}> {
  if (!getSubscriptionAccount(accountId)) return { ok: false, error: 'unknown-account' }
  const providerId = subscriptionProviderIdFor('github-copilot-subscription', accountId)
  const signingIn: ChatSubscriptionAuthStatus = { state: 'signing-in', authenticated: false, accountId }
  const manager = getGitHubCopilotSubscriptionManager(accountId)
  const blocked = githubCopilotLoginBlocked(manager, accountId)
  if (blocked) return blocked
  try {
    await ensurePackagedProviderAsset('github-copilot-runtime')
    const recovered = await githubCopilotAuthStatus(true, accountId)
    const recoveredWithAccount = { ...recovered, accountId }
    if (recovered.authenticated || recovered.state === 'signed-in') {
      broadcastGitHubCopilotAccountAuth(accountId, recoveredWithAccount)
      return { ok: true, status: recoveredWithAccount }
    }
    if (recovered.state !== 'signed-out') {
      broadcastGitHubCopilotAccountAuth(accountId, recoveredWithAccount)
      return {
        ok: false,
        error: recovered.error || 'GitHub Copilot account is unavailable.',
        status: recoveredWithAccount,
      }
    }
    broadcastGitHubCopilotAccountAuth(accountId, signingIn)
    await resetSubscriptionAccountState(providerId, accountId)
    await manager.resetLocalData()
    const attempt = await manager.startLogin()
    void manager
      .waitForLogin(attempt.loginId)
      .then(async (completion) => {
        if (!completion.success) {
          broadcastGitHubCopilotAccountAuth(accountId, {
            state: 'error',
            authenticated: false,
            error: completion.error?.message ?? 'GitHub Copilot login failed.',
          })
          return
        }
        broadcastGitHubCopilotAccountAuth(accountId, await githubCopilotAuthStatus(true, accountId))
      })
      .catch((error) => {
        broadcastGitHubCopilotAccountAuth(accountId, {
          state: 'error',
          authenticated: false,
          error: githubCopilotErrorMessage(error),
        })
      })
    return {
      ok: true,
      verificationUrl: attempt.verificationUriComplete ?? attempt.verificationUri,
      userCode: attempt.userCode,
      status: signingIn,
    }
  } catch (error) {
    const failed: ChatSubscriptionAuthStatus = {
      state: 'error',
      authenticated: false,
      error: githubCopilotErrorMessage(error),
      accountId,
    }
    broadcastGitHubCopilotAccountAuth(accountId, failed)
    return { ok: false, error: failed.error, status: failed }
  }
}

async function logoutGitHubCopilotSubscriptionAccount(
  accountId: string
): Promise<{ ok: boolean; status?: ChatSubscriptionAuthStatus; error?: string }> {
  const providerId = subscriptionProviderIdFor('github-copilot-subscription', accountId)
  const manager = getGitHubCopilotSubscriptionManager(accountId)
  try {
    // Session hard-delete must happen while the slot token still exists.
    await resetSubscriptionAccountState(providerId, accountId)
    await manager.resetLocalData()
    const status = await githubCopilotAuthStatus(true, accountId)
    broadcastGitHubCopilotAccountAuth(accountId, status)
    return { ok: true, status: { ...status, accountId } }
  } catch (error) {
    return { ok: false, error: githubCopilotErrorMessage(error) }
  }
}

function broadcastClaudeAccountAuth(accountId: string, status: ChatSubscriptionAuthStatus): void {
  broadcastClaudeAuth({ ...status, accountId })
}

async function loginClaudeSubscriptionAccount(
  accountId: string
): Promise<{ ok: boolean; status?: ChatSubscriptionAuthStatus; authUrl?: string; manualUrl?: string; error?: string }> {
  if (!getSubscriptionAccount(accountId)) return { ok: false, error: 'unknown-account' }
  const providerId = subscriptionProviderIdFor('claude-subscription', accountId)
  if (claudeSlotTransitions.has(providerId)) return { ok: false, error: 'busy' }
  claudeSlotTransitions.add(providerId)
  const signingIn: ChatSubscriptionAuthStatus = { state: 'signing-in', authenticated: false, accountId }
  broadcastClaudeAccountAuth(accountId, signingIn)
  const { started, transition } = runClaudeDesktopLogin(
    providerId,
    getClaudeSubscriptionManager(accountId),
    () => resetSubscriptionAccountState(providerId, accountId),
    async (completion) => {
      if (!completion.ok || !completion.status.authenticated) {
        broadcastClaudeAccountAuth(accountId, {
          state: completion.status.available ? 'error' : 'unavailable',
          authenticated: false,
          error: completion.error ?? completion.status.error ?? 'Claude login did not complete.',
        })
        return
      }
      await deleteAllManagedClaudeSessions(undefined, { accountId })
      broadcastClaudeAccountAuth(accountId, toClaudeAuthStatus(completion.status, accountId))
    }
  )
  void transition
    .catch((error) => {
      broadcastClaudeAccountAuth(accountId, {
        state: 'error',
        authenticated: false,
        error: claudeSubscriptionErrorMessage(error),
      })
    })
    .finally(() => claudeSlotTransitions.delete(providerId))
  const start = await started
  return start.ok ? claudeLoginStartResult(start.login, signingIn) : { ok: false, error: start.error }
}

type ClaudeLoginStart = { ok: true; login: ClaudeDesktopLogin } | { ok: false; error: string }

/**
 * One Claude sign-in of an account slot: `prepare` runs at its identity boundary, then the sign-in starts and `finish`
 * handles its outcome. `started` settles once the sign-in pages are known or the start failed; `transition` lasts
 * until the sign-in ends. While it waits, the sign-in accepts a pasted code through the submit-code channel.
 */
function runClaudeDesktopLogin(
  providerId: string,
  manager: Parameters<typeof startClaudeDesktopLogin>[0],
  prepare: () => Promise<void>,
  finish: (completion: Awaited<ClaudeDesktopLogin['done']>) => Promise<void>
): { started: Promise<ClaudeLoginStart>; transition: Promise<void> } {
  let announce!: (login: ClaudeDesktopLogin) => void
  const announced = new Promise<ClaudeDesktopLogin>((resolve) => {
    announce = resolve
  })
  const transition = (async () => {
    await prepare()
    // Quitting cancels the sign-ins already started and then awaits this transition: none may start after it.
    if (chatDisposePromise) throw new Error('Chat service is shutting down')
    const login = await startClaudeDesktopLogin(manager)
    claudeDesktopLogins.set(providerId, login)
    announce(login)
    let completion: Awaited<ClaudeDesktopLogin['done']>
    try {
      completion = await login.done
    } finally {
      if (claudeDesktopLogins.get(providerId) === login) claudeDesktopLogins.delete(providerId)
    }
    await finish(completion)
  })()
  const started = Promise.race([
    announced.then((login): ClaudeLoginStart => ({ ok: true, login })),
    transition.then(
      (): ClaudeLoginStart => ({ ok: false, error: 'Claude login did not complete.' }),
      (error: unknown): ClaudeLoginStart => ({ ok: false, error: claudeSubscriptionErrorMessage(error) })
    ),
  ])
  return { started, transition }
}

function claudeLoginStartResult(
  login: ClaudeDesktopLogin,
  status: ChatSubscriptionAuthStatus
): { ok: true; status: ChatSubscriptionAuthStatus; authUrl?: string; manualUrl?: string } {
  return {
    ok: true,
    status,
    ...(login.authUrl ? { authUrl: login.authUrl } : {}),
    ...(login.manualUrl ? { manualUrl: login.manualUrl } : {}),
  }
}

async function logoutClaudeSubscriptionAccount(
  accountId: string
): Promise<{ ok: boolean; status?: ChatSubscriptionAuthStatus; error?: string }> {
  const providerId = subscriptionProviderIdFor('claude-subscription', accountId)
  if (claudeSlotTransitions.has(providerId)) return { ok: false, error: 'busy' }
  claudeSlotTransitions.add(providerId)
  const manager = getClaudeSubscriptionManager(accountId)
  manager.cancelLogin()
  try {
    await resetSubscriptionAccountState(providerId, accountId)
    const completion = await manager.logout()
    const status: ChatSubscriptionAuthStatus = { ...toClaudeAuthStatus(completion.status, accountId), accountId }
    broadcastClaudeAccountAuth(accountId, status)
    return { ok: completion.ok, status, ...(completion.error ? { error: completion.error } : {}) }
  } catch (error) {
    return { ok: false, error: claudeSubscriptionErrorMessage(error) }
  } finally {
    claudeSlotTransitions.delete(providerId)
  }
}

function broadcastGrokAccountAuth(accountId: string, status: ChatSubscriptionAuthStatus): void {
  broadcastGrokAuth({ ...status, accountId })
}

async function loginGrokSubscriptionAccount(
  accountId: string,
  method: GrokLoginMethod = 'browser'
): Promise<{
  ok: boolean
  authUrl?: string
  verificationUrl?: string
  userCode?: string
  status?: ChatSubscriptionAuthStatus
  error?: string
}> {
  if (!getSubscriptionAccount(accountId)) return { ok: false, error: 'unknown-account' }
  const providerId = subscriptionProviderIdFor('grok-subscription', accountId)
  const signingIn: ChatSubscriptionAuthStatus = { state: 'signing-in', authenticated: false, accountId }
  broadcastGrokAccountAuth(accountId, signingIn)
  const manager = getGrokSubscriptionManager(accountId)
  try {
    await resetSubscriptionAccountState(providerId, accountId)
    await manager.resetLocalData()
    invalidateProvider(providerId)
    const attempt = await manager.startLogin(method)
    void manager
      .waitForLogin(attempt.loginId)
      .then(async (completion) => {
        if (!completion.success) {
          broadcastGrokAccountAuth(accountId, {
            state: 'error',
            authenticated: false,
            error: completion.error?.message ?? 'Grok login failed.',
          })
          return
        }
        invalidateProvider(providerId)
        broadcastGrokAccountAuth(accountId, await grokAuthStatus(true, accountId))
      })
      .catch((error) => {
        broadcastGrokAccountAuth(accountId, {
          state: 'error',
          authenticated: false,
          error: grokSubscriptionErrorMessage(error),
        })
      })
    return {
      ok: true,
      ...(attempt.authUrl ? { authUrl: attempt.authUrl } : {}),
      ...(attempt.verificationUriComplete || attempt.verificationUri
        ? { verificationUrl: attempt.verificationUriComplete ?? attempt.verificationUri ?? undefined }
        : {}),
      ...(attempt.userCode ? { userCode: attempt.userCode } : {}),
      status: signingIn,
    }
  } catch (error) {
    const failed: ChatSubscriptionAuthStatus = {
      state: 'error',
      authenticated: false,
      error: grokSubscriptionErrorMessage(error),
      accountId,
    }
    broadcastGrokAccountAuth(accountId, failed)
    return { ok: false, error: failed.error, status: failed }
  }
}

async function logoutGrokSubscriptionAccount(
  accountId: string
): Promise<{ ok: boolean; status?: ChatSubscriptionAuthStatus; error?: string }> {
  const providerId = subscriptionProviderIdFor('grok-subscription', accountId)
  const manager = getGrokSubscriptionManager(accountId)
  try {
    await resetSubscriptionAccountState(providerId, accountId)
    await manager.resetLocalData()
    invalidateProvider(providerId)
    const status = await grokAuthStatus(true, accountId)
    broadcastGrokAccountAuth(accountId, status)
    return { ok: true, status: { ...status, accountId } }
  } catch (error) {
    return { ok: false, error: grokSubscriptionErrorMessage(error) }
  }
}

/** Completely removes an additional SLOT: logout/home cleanup + threads/sessions + defaults + slot. */
export async function removeSubscriptionAccountSlot(accountId: string): Promise<{ ok: boolean; error?: string }> {
  const account = getSubscriptionAccount(accountId)
  if (!account) return { ok: false, error: 'unknown-account' }
  const providerId = subscriptionProviderIdFor(account.kind, accountId)
  if (account.kind === 'claude-subscription') {
    if (claudeSlotTransitions.has(providerId)) return { ok: false, error: 'busy' }
    claudeSlotTransitions.add(providerId)
  }
  try {
    await resetSubscriptionAccountState(providerId, accountId)
    if (account.kind === 'codex-subscription') {
      await getCodexSubscriptionManager(accountId)
        .resetLocalData()
        .catch(() => undefined)
    } else if (account.kind === 'github-copilot-subscription') {
      await getGitHubCopilotSubscriptionManager(accountId)
        .resetLocalData()
        .catch(() => undefined)
    } else if (account.kind === 'cursor-subscription') {
      const logout = await cursorAuth.logout(accountId)
      if (!logout.ok) throw new Error(logout.error ?? 'Cursor logout failed')
      await resetCursorSubscriptionAccount(accountId)
    } else if (account.kind === 'antigravity-subscription') {
      const logout = await antigravityAuth.logout(accountId)
      if (!logout.ok) throw new Error(logout.error ?? 'Google AI logout failed')
      await disposeAntigravitySubscriptionManager(accountId)
    } else if (account.kind === 'grok-subscription') {
      await getGrokSubscriptionManager(accountId)
        .resetLocalData()
        .catch(() => undefined)
      invalidateProvider(providerId)
    } else {
      await getClaudeSubscriptionManager(accountId)
        .wipe()
        .catch(() => undefined)
    }
    // Remove references only after physical teardown finishes; on failure, the slot and its pool
    // membership remain consistent for retry.
    removeAccountFromAccountPools(providerId)
    removeProviderFromModelFallback(providerId)
    removeSubscriptionAccount(accountId)
    // Clear the global default if it points to the removed provider (same policy as BYOK provider-remove).
    if (getAppSetting(CHAT_DEFAULT_PROVIDER_KEY) === providerId) {
      setAppSetting(CHAT_DEFAULT_PROVIDER_KEY, '')
      setAppSetting(CHAT_DEFAULT_MODEL_KEY, '')
      setAppSetting(CHAT_DEFAULT_REASONING_KEY, 'off')
    }
    notifyChatRunnerCapabilityChanges(true)
    return { ok: true }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  } finally {
    claudeSlotTransitions.delete(providerId)
  }
}

async function deleteSubscriptionStateForConversation(
  conversationId: string,
  signal?: AbortSignal,
  options: { preserveClaude?: boolean } = {}
): Promise<void> {
  await Promise.all([
    deleteCodexThreadForConversation(conversationId, { signal }),
    deleteGitHubCopilotSessionForConversation(conversationId),
    deleteCursorAgentForConversation(conversationId),
    deleteAntigravitySessionForConversation(conversationId),
    ...(options.preserveClaude ? [] : [deleteClaudeSessionForConversation(conversationId)]),
  ])
}

/** Selection alone is reversible; only a committed turn retires cursors owned by a different runtime. */
async function retireIncompatibleSubscriptionState(
  conversationId: string,
  targetProviderId: string,
  signal?: AbortSignal
): Promise<void> {
  if (isCodexSubscriptionProvider(targetProviderId)) {
    await Promise.all([
      deleteCursorAgentForConversation(conversationId),
      deleteAntigravitySessionForConversation(conversationId),
      deleteGitHubCopilotSessionForConversation(conversationId),
      deleteClaudeSessionForConversation(conversationId),
    ])
    return
  }
  if (isGitHubCopilotSubscriptionProvider(targetProviderId)) {
    await Promise.all([
      deleteCursorAgentForConversation(conversationId),
      deleteAntigravitySessionForConversation(conversationId),
      deleteCodexThreadForConversation(conversationId, { signal }),
      deleteClaudeSessionForConversation(conversationId),
    ])
    return
  }
  if (isClaudeSubscriptionProvider(targetProviderId)) {
    await Promise.all([
      deleteCursorAgentForConversation(conversationId),
      deleteAntigravitySessionForConversation(conversationId),
      deleteCodexThreadForConversation(conversationId, { signal }),
      deleteGitHubCopilotSessionForConversation(conversationId),
    ])
    return
  }
  if (isCursorSubscriptionProvider(targetProviderId)) {
    await Promise.all([
      deleteCodexThreadForConversation(conversationId, { signal }),
      deleteGitHubCopilotSessionForConversation(conversationId),
      deleteClaudeSessionForConversation(conversationId),
      deleteAntigravitySessionForConversation(conversationId),
    ])
    return
  }
  if (isAntigravitySubscriptionProvider(targetProviderId)) {
    await Promise.all([
      deleteCursorAgentForConversation(conversationId),
      deleteCodexThreadForConversation(conversationId, { signal }),
      deleteGitHubCopilotSessionForConversation(conversationId),
      deleteClaudeSessionForConversation(conversationId),
    ])
    return
  }
  await deleteSubscriptionStateForConversation(conversationId, signal)
}

const COMPACT_SYSTEM = COMPACTION_SYSTEM_PROMPT

/**
 * Summarizes active context. Manual/pre-send persists a milestone message; mid-turn returns a summary for the
 * runner to insert the boundary at the exact live-bubble position. Original history remains visible in the UI.
 */
interface CompactOpts {
  allowActive?: boolean
  signal?: AbortSignal
  persist?: boolean
  /** Effective turn/conversation mode frozen when compaction started. */
  mode?: ChatBehavior
  contextWindow?: number
  onProgress?: (progress: PortableSummaryProgress) => void
  claudeFailoverChain?: readonly string[]
  claudeExecutionAxes?: Pick<ClaudeRuntimeTarget, 'reasoningEffort' | 'fastMode'>
  operation?: PendingConversationOperation
  /** Mid-turn compaction of an isolated execution: reads only the execution transcript. */
  executionId?: string
  /** Frozen profile (never selectionFor/live prefs). */
  selectionOverride?: FrozenChatSelection
  /** Frozen billing and summary model; the conversation selection still owns progress and native cleanup. */
  summarizerOverride?: FrozenChatSelection
  /**
   * The model of the conversation's last answer, from another provider, summarizes for the destination that cannot
   * hold the history; it saw the conversation whole. A bot's compaction model still wins.
   */
  handoffSummarizer?: ChatModelRef
  /** Added to the summary instructions after the conversation's own focus. */
  summaryFocus?: string
  origin?: 'manual'
  /** Behavior and canonical identity already frozen by an active turn admission. */
  harness?: ResolvedHarness
  resolvedModelId?: string
  /** Never retires the main conversation's native binding. */
  skipRetireBinding?: boolean
  /** Service metadata ownership must still match before committing the summary. */
  assertCurrent?: () => void
  /** Immutable completed prefix selected by background preparation. */
  historyOverride?: readonly StoredChatMessage[]
  /**
   * A live turn (persist: false) that reloads its history accepts a positional marker: recent messages then stay
   * verbatim and the result carries `marker` instead of leaving the runner to append the boundary.
   */
  positional?: boolean
  /** `false` summarizes everything, without a verbatim tail. */
  tail?: boolean
  /** Pending input the destination must still admit after compaction; it bounds the verbatim tail. */
  pendingTokens?: number
  /**
   * A live API turn offers to summarize by repeating its cached last request. Tried first when recent steps stay
   * verbatim (the request does not hold the last step, which the tail keeps); any failure falls back to map-reduce.
   */
  liveSummary?: LiveSummarizer
  /**
   * When the model summary fails for any reason but cancellation, commit a mechanical digest instead of failing, so
   * the conversation is not blocked. Manual compaction never sets it: the person sees the failure.
   */
  fallback?: boolean
  summaryMaxTokens?: number
  summaryStepTimeoutMs?: number
  summaryRetryDelayMs?: number
  summaryMaxRetries?: number
  summaryAttemptId?: () => string
  summaryResume?: PortableSummaryCheckpoint
  onSummaryCheckpoint?: (checkpoint: PortableSummaryCheckpoint) => void
  beforeSummaryDispatch?: (signal?: AbortSignal) => Promise<void>
  onSummaryAttempt?: (attempt: {
    id: string
    usage?: NormalizedAiUsage
    runtimeEstimatedCostUsd?: number
    error?: unknown
  }) => void
}

interface CompactResult {
  ok: boolean
  error?: string
  summary?: string
  usage?: NormalizedAiUsage
  runtimeEstimatedCostUsd?: number
  billedModel?: ChatModelRef
  /** Committed positional boundary: the summary covers history through it and later messages stay verbatim. */
  marker?: PreparedMarker
  /** The model summary failed and `summary` is the mechanical fallback (`fallback` callers only). */
  degraded?: boolean
}

function compactionDiagnostic(error: unknown): string {
  return redactTokens(redactClaudeCredentials(error instanceof Error ? error.message : String(error)))
}

function addCompactionUsage(total: NormalizedAiUsage | undefined, next: NormalizedAiUsage | undefined) {
  if (!total || !next) return next ?? total
  return {
    input: total.input + next.input,
    output: total.output + next.output,
    cacheRead: total.cacheRead + next.cacheRead,
    cacheCreate: total.cacheCreate + next.cacheCreate,
    totalInput: total.totalInput + next.totalInput,
  }
}

/**
 * A textual boundary makes all previous native context obsolete. Invalidate the binding immediately
 * after persisting the milestone so no reconnect can skip the portable summary. Failed remote hard-deletes
 * remain in tombstones; local invalidation has already happened and does not undo successful compaction.
 */
async function retireNativeBindingAfterPortableCompaction(
  conversationId: string,
  providerId: string,
  signal?: AbortSignal
): Promise<void> {
  if (isCodexSubscriptionProvider(providerId)) {
    await deleteCodexThreadForConversation(conversationId, { signal }).catch(() => undefined)
  } else if (isGitHubCopilotSubscriptionProvider(providerId)) {
    await deleteGitHubCopilotSessionForConversation(conversationId)
  } else if (isCursorSubscriptionProvider(providerId)) {
    await deleteCursorAgentForConversation(conversationId)
  } else if (isAntigravitySubscriptionProvider(providerId)) {
    await deleteAntigravitySessionForConversation(conversationId)
  } else if (isClaudeSubscriptionProvider(providerId)) {
    await deleteClaudeSessionForConversation(conversationId)
  }
}

const HANDOFF_SUMMARY_FOCUS =
  'This summary is handed to a different model that never saw the original conversation and will continue the work from it. List every decision, constraint and preference the user stated, quoting the user’s own words when they are short, and mark each one that was later revised or reversed together with its current form.'

/**
 * The model of the last answer when it belongs to another provider than the destination's: it summarizes for a
 * destination that cannot hold the history. Read before the destination's turn persists its own bubble.
 */
export function handoffSummarizerFor(
  conversationId: string,
  isDestinationProvider: (providerId: string) => boolean
): ChatModelRef | undefined {
  if (getCompactionSummarizer(conversationId)) return undefined
  const last = [...listConversationContextMessages(conversationId)]
    .reverse()
    .find((message) => message.role === 'assistant' && message.model?.providerId && message.model.modelId)
  const model = last?.model
  if (!model || isDestinationProvider(model.providerId)) return undefined
  return { providerId: model.providerId, modelId: model.modelId }
}

async function compact(conversationId: string, opts: CompactOpts = {}): Promise<CompactResult> {
  if (opts.allowActive) return compactReserved(conversationId, opts)
  const providerId = selectionFor(conversationId)?.providerId ?? null
  const operation = reserveConversationOperation(conversationId, providerId, opts.operation)
  if (!operation) return { ok: false, error: 'busy' }
  const signal = opts.signal ? AbortSignal.any([opts.signal, operation.controller.signal]) : operation.controller.signal
  let result: CompactResult | undefined
  try {
    result = await compactReserved(conversationId, { ...opts, signal, operation })
    return result
  } finally {
    releaseConversationOperation(conversationId, operation, !opts.operation)
    // Manual compaction has no runner to publish a terminal event. Never advance a queue
    // from progress completion: native binding cleanup still owns the reservation then.
    if (!opts.operation) {
      const event: ChatStreamEvent = {
        kind: 'compaction-finished',
        status: signal.aborted ? 'cancelled' : result?.ok || result?.error === 'too-short' ? 'completed' : 'failed',
      }
      const channel = `chat:delta:${conversationId}`
      const wc = getMainWebContents()
      if (wc) sendChatEvent(wc, channel, event)
      else emitChatHost(conversationId, channel, event)
      if (event.status === 'completed') queueMicrotask(() => void drainChatQueue(conversationId))
      else if (chatMessageQueue.hasVoice(conversationId)) {
        chatMessageQueue.failVoice(conversationId)
        publishChatQueue(conversationId)
      }
    }
  }
}

export function startManualCompaction(
  conversationId: string,
  onFinished: (result: CompactResult) => void
): { ok: boolean; error?: string } {
  if (!getConversation(conversationId)) return { ok: false, error: 'invalid-conversation' }
  if (active.has(conversationId) || pendingConversationOperations.has(conversationId))
    return { ok: false, error: 'busy' }
  if (activeChatContext(listConversationContextMessages(conversationId)).messages.length < 2)
    return { ok: false, error: 'too-short' }
  void compact(conversationId, { origin: 'manual' }).then(onFinished, (error) =>
    onFinished({ ok: false, error: compactionDiagnostic(error) })
  )
  return { ok: true }
}

/** Exported for isolated compaction frozen-profile tests. */
export async function compactReserved(conversationId: string, opts: CompactOpts = {}): Promise<CompactResult> {
  const previousStatus = opts.operation ? getConversation(conversationId)?.status : undefined
  const foreground = !opts.historyOverride && !opts.executionId && !foregroundCompactions.has(conversationId)
  if (opts.operation) {
    opts.operation.compacting = true
    savedDeps?.emitStatus(conversationId, 'working', { silent: true })
  }
  try {
    if (foreground) {
      foregroundCompactions.add(conversationId)
      if (backgroundCoordinator || effectiveBackgroundCompactionConfig(conversationId)?.enabled) {
        backgroundNotificationEpochs.set(conversationId, (backgroundNotificationEpochs.get(conversationId) ?? 0) + 1)
        backgroundCoordinator?.pauseForForeground(conversationId)
      }
    }
    const resolver = !opts.executionId && !opts.historyOverride ? getCompactionSummarizer(conversationId) : undefined
    if (resolver) {
      try {
        const profile = resolver()
        if (!profile) return { ok: false, error: 'compaction-model-unavailable' }
        const resolved = await resolveFrozenChatSelection(conversationId, {
          providerId: profile.providerId,
          modelId: profile.modelId,
          effort: profile.effort,
          fastMode: profile.fastMode,
        })
        if (!resolved.ok) return { ok: false, error: 'compaction-model-unavailable' }
        opts = { ...opts, summarizerOverride: resolved.selection, harness: undefined, resolvedModelId: undefined }
      } catch {
        return { ok: false, error: 'compaction-model-unavailable' }
      }
    } else if (opts.handoffSummarizer) {
      const handoff = opts.handoffSummarizer
      // The background profile's effort when it names the same model; otherwise the model's default.
      const profile = effectiveBackgroundCompactionConfig(conversationId)?.selection
      const effort =
        profile && profile.providerId === handoff.providerId && profile.modelId === handoff.modelId
          ? profile.effort
          : ''
      try {
        const resolved = await resolveFrozenChatSelection(conversationId, {
          providerId: handoff.providerId,
          modelId: handoff.modelId,
          effort,
          fastMode: false,
        })
        if (!resolved.ok) return { ok: false, error: 'compaction-model-unavailable' }
        opts = {
          ...opts,
          handoffSummarizer: undefined,
          summarizerOverride: resolved.selection,
          harness: undefined,
          resolvedModelId: undefined,
          // The caller retries with the destination's own summarizer, which keeps the mechanical fallback.
          fallback: false,
          summaryFocus: HANDOFF_SUMMARY_FOCUS,
        }
      } catch {
        return { ok: false, error: 'compaction-model-unavailable' }
      }
    }
    return await compactReservedWithProgress(conversationId, opts)
  } finally {
    if (foreground) foregroundCompactions.delete(conversationId)
    if (opts.operation) {
      opts.operation.compacting = false
      if (previousStatus && !active.has(conversationId)) {
        savedDeps?.emitStatus(conversationId, previousStatus, { silent: true })
      }
    }
  }
}

async function compactReservedWithProgress(conversationId: string, opts: CompactOpts): Promise<CompactResult> {
  // Live runners own their bubble and progress publisher. Only manual/preflight work may
  // attach observations to an existing assistant, always rereading it before a metadata write.
  const ownsProgress = opts.persist !== false && !opts.executionId && !opts.onProgress && !active.has(conversationId)
  const selection = opts.selectionOverride ?? selectionFor(conversationId)
  const billedSelection = opts.summarizerOverride
    ? {
        providerId: opts.summarizerOverride.providerId,
        modelId: opts.summarizerOverride.resolvedModelId ?? opts.summarizerOverride.modelId,
      }
    : selection
  const history = ownsProgress ? listConversationContextMessages(conversationId) : []
  const anchor = [...history].reverse().find((message) => message.role === 'assistant' && message.model)
  const stillOwnsOperation = () =>
    !active.has(conversationId) &&
    (!opts.operation || pendingConversationOperations.get(conversationId) === opts.operation)
  const send = (event: ChatStreamEvent) => {
    const channel = `chat:delta:${conversationId}`
    const wc = getMainWebContents()
    if (wc) sendChatEvent(wc, channel, event)
    else emitChatHost(conversationId, channel, event)
  }
  let progressId: string | undefined
  const sequenceBase = anchor?.contextSnapshot?.sequence ?? 0
  const previousSnapshot =
    anchor?.contextSnapshot?.model.providerId === selection?.providerId &&
    anchor?.contextSnapshot?.model.modelId === selection?.modelId
      ? anchor?.contextSnapshot
      : undefined
  let initializingObservation = true
  const publisher =
    anchor && selection?.modelId && (opts.allowActive || activeChatContext(history).messages.length >= 2)
      ? createContextProgressPublisher({
          messageId: anchor.id,
          // The anchor can belong to a different model; observations describe the selected logical model.
          model: { providerId: selection.providerId, modelId: selection.modelId },
          apply: (event) => {
            if (!stillOwnsOperation()) return
            const latest = getChatMessage(conversationId, anchor.id)
            if (!latest || (progressId && latest.compactionProgress?.id !== progressId)) return
            if (event.kind === 'compaction-progress') {
              progressId = event.progress.id
              const progress = {
                ...event.progress,
                scope: 'conversation' as const,
                model: { providerId: selection.providerId, modelId: selection.modelId },
              }
              upsertChatMessage({ ...latest, compactionProgress: progress })
              send({ ...event, progress })
            } else if (event.kind === 'context-usage') {
              if (initializingObservation && previousSnapshot) return
              const snapshot = { ...event.snapshot, sequence: sequenceBase + event.snapshot.sequence }
              upsertChatMessage({ ...latest, contextSnapshot: snapshot })
              send({ ...event, snapshot })
            }
          },
          sanitizeError: compactionDiagnostic,
          onCompactionError: () => {},
        })
      : undefined
  let result: CompactResult | undefined
  try {
    if (publisher) {
      publisher.observeAttempt()({
        usedTokens: previousSnapshot?.usedTokens ?? estimatePortableContextTokens(history),
        modelContextWindow: previousSnapshot?.modelContextWindow ?? opts.contextWindow,
        quality: previousSnapshot?.quality ?? 'estimated',
      })
      initializingObservation = false
      await publisher.compact(
        async (onProgress) => {
          result = await compactReservedWork(conversationId, {
            ...opts,
            onProgress,
            assertCurrent: () => {
              opts.assertCurrent?.()
              if (
                !stillOwnsOperation() ||
                getChatMessage(conversationId, anchor!.id)?.compactionProgress?.id !== progressId
              ) {
                throw new Error('Conversation operation changed while context was being compacted.')
              }
            },
          })
          if (!result.ok) throw new Error(result.error ?? 'Portable compaction failed.')
          return result
        },
        {
          signal: opts.signal ?? new AbortController().signal,
          failureMessage: 'Portable compaction failed.',
          afterSample: () => ({
            usedTokens: estimatePortableContextTokens(listConversationContextMessages(conversationId)),
            ...(opts.contextWindow ? { modelContextWindow: opts.contextWindow } : {}),
            quality: 'estimated',
          }),
        }
      )
    } else {
      result = await compactReservedWork(conversationId, opts)
    }
  } catch (error) {
    result ??= { ok: false, error: compactionDiagnostic(error) }
  } finally {
    publisher?.dispose()
  }
  result ??= { ok: false, error: 'Portable compaction failed.' }
  if (opts.summarizerOverride)
    result.billedModel = {
      providerId: opts.summarizerOverride.providerId,
      modelId: opts.summarizerOverride.resolvedModelId ?? opts.summarizerOverride.modelId,
    }
  if (result.error) result.error = compactionDiagnostic(result.error)
  // The successful boundary is the newest visible message on reload; carry the finished
  // operation there so the renderer does not need to cross an older context boundary.
  // A positional boundary lies before the anchor (or inside it), which therefore keeps the operation.
  if (result.ok && !result.marker && anchor && progressId && stillOwnsOperation()) {
    const observed = getChatMessage(conversationId, anchor.id)
    const marker = lastConversationContextMessage(conversationId)
    if (
      observed?.compactionProgress?.id === progressId &&
      marker?.parts.some(
        (part) => part.type === 'compaction' && part.strategy === 'summary' && part.text === result?.summary
      )
    ) {
      upsertChatMessage({
        ...marker,
        contextSnapshot: observed.contextSnapshot,
        compactionProgress: observed.compactionProgress,
      })
    }
  }
  // Failed helper calls are billable, but never form a context boundary. Active runners
  // consume the returned usage themselves; manual/preflight operations need a durable ledger row.
  if (
    !result.ok &&
    opts.persist !== false &&
    !opts.executionId &&
    billedSelection &&
    stillOwnsOperation() &&
    (!progressId || getChatMessage(conversationId, anchor!.id)?.compactionProgress?.id === progressId) &&
    getConversation(conversationId)
  ) {
    const usage = result.usage
    if ((usage && (usage.totalInput || usage.output)) || result.runtimeEstimatedCostUsd != null) {
      upsertChatMessage({
        id: randomUUID(),
        conversationId,
        role: 'assistant',
        parts: [],
        createdAt: Date.now(),
        model: { providerId: billedSelection.providerId, modelId: billedSelection.modelId },
        mode: opts.mode ?? behaviorFor(conversationId),
        error: result.error,
        usage: {
          usageVersion: 2,
          input: usage?.input ?? 0,
          output: usage?.output ?? 0,
          ...(usage?.cacheRead ? { cachedInput: usage.cacheRead } : {}),
          ...(usage?.cacheCreate ? { cacheCreate: usage.cacheCreate } : {}),
          ...(result.runtimeEstimatedCostUsd != null
            ? { runtimeEstimatedCostUsd: result.runtimeEstimatedCostUsd }
            : {}),
          billingOnly: true,
        },
      })
    }
  }
  // Completion follows the durable summary commit. Native cleanup can continue under the
  // reservation, but a late cancellation or remote failure cannot undo that boundary or bill it twice.
  if (result.ok && selection && opts.persist !== false && !opts.skipRetireBinding && !opts.executionId) {
    await retireNativeBindingAfterPortableCompaction(conversationId, selection.providerId, opts.signal).catch(
      (error) => {
        chatDiag({
          kind: 'portable-compaction-cleanup-failed',
          conv: conversationId,
          error: compactionDiagnostic(error),
        })
      }
    )
  }
  return result
}

type PortableSummarize = Parameters<typeof summarizePortableTranscript>[2]

/** Wraps a compaction summarizer with the model fallback list; fallbacks summarize through the one-shot runtimes. */
function withSummaryModelFallback(
  summarize: PortableSummarize,
  context: { selection: ChatModelRef; conversationId: string; cwd: string; system: string }
): PortableSummarize {
  const primary = { providerId: context.selection.providerId, modelId: context.selection.modelId }
  return (prompt, phase, stageSignal) =>
    runHelperWithModelFallback({
      selection: primary,
      agent: 'portable-compaction',
      conversationId: context.conversationId,
      signal: stageSignal,
      // An overflow is the compaction ladder's: it shrinks the chunks and keeps the chosen model.
      canFallback: (error, classification) =>
        classification.reason !== 'context_overflow' && !isContextOverflowError(error),
      run: async (chosen) => {
        if (chosen === primary) return summarize(prompt, phase, stageSignal)
        const result = await runOneShotTextOn({
          selection: chosen,
          system: context.system,
          prompt,
          signal: stageSignal ?? new AbortController().signal,
          conversationId: context.conversationId,
          cwd: context.cwd,
          agent: 'portable-compaction',
        })
        const { input, output, cacheRead, cacheCreate } = result.usage
        return {
          text: result.text,
          usage: { input, output, cacheRead, cacheCreate, totalInput: input + cacheRead + cacheCreate },
        }
      },
    })
}

async function compactReservedWork(conversationId: string, opts: CompactOpts): Promise<CompactResult> {
  const conv = getConversation(conversationId)
  if (!conv) return { ok: false, error: 'invalid-conversation' }
  if (!opts.allowActive && active.has(conversationId)) return { ok: false, error: 'busy' }
  // Mid-turn round compaction carries the full FROZEN profile (reasoning/fastMode/identity);
  // the normal path rereads the live selection.
  const frozen = opts.summarizerOverride ?? opts.selectionOverride ?? null
  const selection = frozen
    ? {
        providerId: frozen.providerId,
        modelId: frozen.modelId,
      }
    : selectionFor(conversationId)
  if (!selection?.providerId || !selection.modelId) return { ok: false, error: 'no-model' }
  // A frozen profile (loop round, background compaction, a bot's compaction model) carries the fallback route its
  // account had at freeze; the summary rotates across that route like any helper, with the frozen axes.
  const frozenRouteChain =
    frozen != null &&
    (isClaudeSubscriptionProvider(selection.providerId) || isCodexSubscriptionProvider(selection.providerId)) &&
    frozenFailoverChain(frozen).length > 1
      ? frozenFailoverChain(frozen)
      : null
  const pinnedToFrozenAccount = frozen != null && !frozenRouteChain
  const compactClaudeChain = isClaudeSubscriptionProvider(selection.providerId)
    ? (frozenRouteChain ??
      (frozen ? [selection.providerId] : (opts.claudeFailoverChain ?? freezeFailoverChain(selection.providerId))))
    : []
  let compactResolvedModelId = opts.resolvedModelId ?? frozen?.resolvedModelId
  let compactClaudeTarget: ClaudeRuntimeTarget | undefined
  if (isClaudeSubscriptionProvider(selection.providerId) && !pinnedToFrozenAccount) {
    const prefs = getConvUiPrefs(conversationId).chat
    const resolved = await resolveClaudeRuntimeTarget({
      logicalProviderId: selection.providerId,
      modelId: selection.modelId,
      runtimeModelId: compactResolvedModelId,
      reasoningEffort: frozen
        ? frozen.reasoningEffort
        : opts.claudeExecutionAxes
          ? opts.claudeExecutionAxes.reasoningEffort
          : prefs?.reasoning,
      fastMode: frozen
        ? frozen.fastMode
        : opts.claudeExecutionAxes
          ? opts.claudeExecutionAxes.fastMode
          : prefs?.fastMode === true,
      chain: compactClaudeChain,
      attemptedProviderIds: new Set(),
      admit: false,
      signal: opts.signal ?? new AbortController().signal,
    })
    if (!resolved.ok) return { ok: false, error: resolved.message }
    compactClaudeTarget = resolved.target
    if (opts.operation) opts.operation.effectiveProviderId = resolved.target.providerId
    if (resolved.target.availabilityLease)
      getSubscriptionFailoverRouter().confirmAttemptOther(resolved.target.providerId, resolved.target.availabilityLease)
    compactResolvedModelId = resolved.target.runtimeModelId
  }
  let compactHarness = opts.harness
  if (compactHarness === undefined) {
    const resolution = resolveHarnessContract(providerKindOf(selection.providerId), selection.modelId, {
      resolvedModelId: compactResolvedModelId,
      flags: captureHarnessFlags(),
      ...(frozen != null ? { frozen: true, frozenBehaviorProfileId: frozen.behaviorProfileId ?? null } : {}),
    })
    if (!resolution.ok) return { ok: false, error: 'executor-unavailable' }
    compactHarness = resolution.harness
  }
  const compactFocus = opts.executionId ? null : getCompactionFocus(conversationId)
  const compactBaseSystem =
    (conv.scope === 'standalone'
      ? `${COMPACT_SYSTEM}\nThis is a standalone general conversation. Preserve its goals and facts without assuming a project or repository.`
      : harnessCompactionSystem(COMPACT_SYSTEM, compactHarness)) +
    (compactFocus ? `\n\n${compactFocus}` : '') +
    (opts.summaryFocus ? `\n\n${opts.summaryFocus}` : '')
  const history = opts.historyOverride
    ? [...opts.historyOverride]
    : opts.executionId
      ? listExecutionContextMessages(conversationId, opts.executionId)
      : listConversationContextMessages(conversationId)
  // Meter/progress observations do not change the transcript being summarized. All other
  // message fields still participate so edits, new turns, and model changes reject the commit.
  const historyIdentity = (messages: typeof history) =>
    JSON.stringify(messages.map(({ contextSnapshot: _snapshot, compactionProgress: _progress, ...message }) => message))
  const historySnapshot = historyIdentity(history)
  const assertHistoryUnchanged = () => {
    const latest = opts.executionId
      ? listExecutionContextMessages(conversationId, opts.executionId)
      : listConversationContextMessages(conversationId)
    if (historyIdentity(latest) !== historySnapshot) {
      throw new Error('Conversation changed while context was being compacted; compact again on the latest history.')
    }
  }
  const activeContext = activeChatContext(history)
  // Manual/pre-send retains the old two-message gate; mid-turn allows a suffix of the active bubble.
  if (opts.persist !== false && !opts.allowActive && activeContext.messages.length < 2) {
    return { ok: false, error: 'too-short' }
  }
  // Background rounds (historyOverride) and isolated executions never fold a prepared base.
  const preparedBase = opts.historyOverride || opts.executionId ? null : preparedCompactionBase(conversationId, history)
  if (preparedBase) {
    chatDiag({
      kind: 'compaction-prepared-base',
      conv: conversationId,
      coveredTokens: preparedBase.candidate.coveredTokens,
      deltaEmpty: preparedBase.deltaEmpty,
      persist: opts.persist !== false,
    })
  }
  let observedClaudeUsage: NormalizedAiUsage | undefined
  let observedClaudeCost = 0
  let observedClaudeCostKnown = false
  let observedClaudeCostComplete = true
  let completedUsage: NormalizedAiUsage | undefined
  let completedCost: number | undefined
  try {
    // The staged compactor owns per-call deadlines and a bounded budget sized to the transcript.
    const compactSignal = opts.signal ?? new AbortController().signal
    const contextWindow =
      opts.contextWindow ??
      (compactClaudeTarget
        ? (compactClaudeTarget.contextWindow ?? undefined)
        : (await effectiveModelMeta(selection.modelId, selection.providerId, compactSignal)).meta?.contextWindow)
    const compactAccountId = subscriptionAccountId(resolveAccountPoolProviderId(selection.providerId))
    // Frozen profile: revalidate identity/availability IMMEDIATELY before any summary
    // call. Account/credential changes during the round ABORT compaction (the turn ends) — never
    // fall back to live credentials. Same semantics as revalidateFrozenChatSelection between rounds.
    if (frozen) {
      const revalidated = await revalidateFrozenChatSelection(frozen)
      if (!revalidated.ok) return { ok: false, error: revalidated.error }
    }
    // Recent messages stay verbatim after the summary when a positional marker can be committed: the main
    // conversation's manual/pre-send compaction, or a live turn that reloads its history (`positional`).
    const sourceHistory = preparedBase?.history ?? history
    const sourceActive = activeChatContext(sourceHistory).messages
    const cut =
      opts.tail !== false && !opts.executionId && !opts.historyOverride && (opts.persist !== false || opts.positional)
        ? selectCompactionCut(sourceActive, {
            tailTokens: compactionTailBudget(
              opts.contextWindow ?? (opts.summarizerOverride ? undefined : contextWindow),
              opts.pendingTokens
            ),
          })
        : null
    const summarizedHistory = (cut && historyThroughCut(sourceHistory, cut)) || sourceHistory
    // One long Codex turn can contain millions of tokens of command output. Protect the newest full
    // chunk of results in automatic summaries, without changing stored parts or the verbatim tail.
    const budgetRecentOutputs = opts.fallback && isCodexSubscriptionProvider(selection.providerId)
    const summaryParts = budgetRecentOutputs && cut ? activeChatContext(summarizedHistory).messages : sourceActive
    const clips = planToolPruning(summaryParts, {
      protectedIds: protectedRecentMessageIds(sourceActive),
      mode: 'clip',
      recentOutputBytes: budgetRecentOutputs ? MAX_SUMMARY_CHUNK_BYTES : undefined,
    })
    const summaryInput = applyToolPruning(summarizedHistory, clips)
    const transcript = renderTranscript(summaryInput, {
      maxToolOutputChars: Number.POSITIVE_INFINITY,
      includeSkillBodies: true,
    })
    if (!transcript) return { ok: false, error: 'too-short' }
    if (budgetRecentOutputs && clips.length) {
      chatDiag({
        kind: 'compaction-tool-output-clipping',
        conv: conversationId,
        clippedOutputs: clips.length,
        savedChars: clips.reduce((sum, clip) => sum + clip.savedChars, 0),
        transcriptBytes: Buffer.byteLength(transcript, 'utf8'),
      })
    }
    // A prepared base that already covers everything summarized needs no model call.
    const baseOnly =
      preparedBase != null &&
      !renderTranscript(activeChatContext(summaryInput).messages, {
        maxToolOutputChars: Number.POSITIVE_INFINITY,
        includeSkillBodies: true,
      })
    // A hard limit is measured with the conservative bytes/3 estimate, above the model's own token count: aiming at
    // the limit itself would reject a summary that followed the instruction.
    const summaryTargetTokens = Math.min(
      compactionSummaryTargetTokens(estimateTextTokens(transcript), contextWindow),
      opts.summaryMaxTokens ? Math.max(1, Math.floor(opts.summaryMaxTokens / 3)) : Number.POSITIVE_INFINITY
    )
    const compactSystem = `${compactBaseSystem}\n\n${compactionTargetInstruction(summaryTargetTokens)}`
    if (opts.summaryMaxTokens && !contextWindow) throw new Error('summarizer-context-window-unknown')
    const backgroundInputBudget = contextWindow
      ? contextWindow -
        portableContextReserveTokens(contextWindow) -
        estimateTextTokens(compactSystem) -
        (opts.summaryMaxTokens ?? 0) -
        512
      : 0
    if (opts.summaryMaxTokens && backgroundInputBudget < 1_000) {
      throw new Error('summarizer-context-window-too-small')
    }
    // The chunker enforces UTF-8 bytes, matching the portable bytes/3 estimator.
    // The budget above also reserves the system prompt, labels and the maximum output.
    const windowChunkChars = opts.summaryMaxTokens
      ? Math.min(MAX_SUMMARY_CHUNK_BYTES, Math.floor(backgroundInputBudget * 3))
      : contextWindow
        ? Math.max(
            24_000,
            Math.min(
              MAX_SUMMARY_CHUNK_BYTES,
              Math.floor((contextWindow - portableContextReserveTokens(contextWindow)) * 2)
            )
          )
        : 240_000
    // Antigravity drops prompt text past a fixed byte limit regardless of the model window.
    const maxChunkChars = isAntigravitySubscriptionProvider(selection.providerId)
      ? Math.min(windowChunkChars, antigravitySummaryChunkBytes(compactSystem))
      : windowChunkChars

    let summarize: Parameters<typeof summarizePortableTranscript>[2]
    if (isCodexSubscriptionProvider(selection.providerId)) {
      if (!compactAccountId && codexIdentityTransitionPending) return { ok: false, error: 'no-key' }
      summarize = (prompt, _phase, stageSignal = compactSignal) =>
        runCodexEphemeralWithFailover({
          logicalProviderId: selection.providerId,
          ...(frozenRouteChain
            ? {
                chain: frozenRouteChain,
                ...(frozen?.reasoningEffort ? { reasoningEffort: frozen.reasoningEffort } : {}),
              }
            : pinnedToFrozenAccount
              ? { chain: [selection.providerId] }
              : {}),
          modelId: selection.modelId,
          signal: stageSignal,
          scope: 'helper',
          conversationId,
          extractAttemptUsage: extractIsolatedSummaryAttemptUsage,
          mergeAttemptUsage: mergeIsolatedSummaryAttemptUsage,
          operation: async (target, operationSignal) =>
            summarizeWithCodexRuntime({
              conversationScope: conv.scope,
              client: target.client,
              cwd: conv.cwd,
              modelId: target.runtimeModelId,
              requestedContextWindow: target.requestedContextWindow,
              runtimeModel: target.model,
              system: compactSystem,
              prompt,
              signal: operationSignal,
              conversationId,
              accountId: target.accountId !== undefined ? target.accountId : (compactAccountId ?? null),
              ...(frozen?.reasoningEffort
                ? { effort: frozen.reasoningEffort }
                : target.reasoningEffort
                  ? { effort: target.reasoningEffort }
                  : {}),
              ...(frozen?.serviceTier !== undefined
                ? { serviceTier: frozen.serviceTier }
                : target.serviceTier !== undefined
                  ? { serviceTier: target.serviceTier }
                  : {}),
            }),
        })
    } else if (isGitHubCopilotSubscriptionProvider(selection.providerId)) {
      const status = await githubCopilotAuthStatus(true, compactAccountId)
      if (!status.authenticated) return { ok: false, error: 'no-key' }
      const manager = getGitHubCopilotSubscriptionManager(compactAccountId)
      const identity = manager.getAccountIdentity()
      if (!identity.fingerprint) return { ok: false, error: 'no-key' }
      summarize = (prompt, _phase, stageSignal = compactSignal) =>
        summarizeWithGitHubCopilotRuntime({
          conversationScope: conv.scope,
          manager,
          // Frozen profile: OPAQUE identity from freeze (summarizer aborts on account change) + round reasoning.
          accountIdentity: frozen
            ? {
                fingerprint: frozen.identityFingerprint ?? identity.fingerprint,
                epoch: frozen.identityEpoch ?? identity.epoch,
              }
            : identity,
          conversationId,
          cwd: conv.cwd,
          modelId: selection.modelId,
          system: compactSystem,
          prompt,
          signal: stageSignal,
          // Frozen profile: round's EFFECTIVE EFFORT (after resolving Ultra; never raw or live prefs).
          ...(frozen?.reasoningEffort ? { effort: frozen.reasoningEffort } : {}),
        })
    } else if (isClaudeSubscriptionProvider(selection.providerId)) {
      if (!pinnedToFrozenAccount) {
        const chain = compactClaudeChain
        summarize = (prompt, _phase, stageSignal = compactSignal) =>
          runClaudeEphemeralWithFailover({
            logicalProviderId: selection.providerId,
            modelId: selection.modelId,
            runtimeModelId: compactResolvedModelId,
            reasoningEffort: compactClaudeTarget?.reasoningEffort,
            fastMode: compactClaudeTarget?.fastMode === true,
            chain,
            signal: stageSignal,
            conversationId,
            extractAttemptUsage: extractIsolatedSummaryAttemptUsage,
            mergeAttemptUsage: mergeIsolatedSummaryAttemptUsage,
            onAttemptUsage: ({ target, attempt, usage, runtimeEstimatedCostUsd }) => {
              observedClaudeUsage ??= { input: 0, output: 0, cacheRead: 0, cacheCreate: 0, totalInput: 0 }
              for (const key of ['input', 'output', 'cacheRead', 'cacheCreate', 'totalInput'] as const)
                observedClaudeUsage[key] += usage[key]
              if (runtimeEstimatedCostUsd != null) {
                observedClaudeCost += runtimeEstimatedCostUsd
                observedClaudeCostKnown = true
              } else if (usage.totalInput || usage.output) observedClaudeCostComplete = false
              recordModelCallUsage({
                runtime: 'claude-subscription',
                providerId: target.providerId,
                modelId: target.runtimeModelId,
                conversationId,
                agent: 'portable-compaction',
                attempt,
                usage,
              })
            },
            operation: (target, signal) =>
              summarizeWithClaudeRuntime({
                conversationScope: conv.scope,
                manager: target.manager,
                accountIdentity: target.accountIdentity,
                cwd: conv.cwd,
                modelId: target.runtimeModelId,
                system: compactSystem,
                prompt,
                signal,
                effort: target.reasoningEffort,
                fastMode: target.fastMode,
              }),
          })
      } else {
        if (!compactAccountId && (claudeLoginPending || claudeIdentityTransitionPromise))
          return { ok: false, error: 'no-key' }
        const manager = getClaudeSubscriptionManager(compactAccountId)
        const status = await manager.status({ refresh: true })
        if (!status.authenticated || !status.accountFingerprint) return { ok: false, error: 'no-key' }
        const identity = frozen
          ? {
              // Frozen profile: identity from freeze (summarizer assertAccountIdentity aborts if changed).
              fingerprint: frozen.identityFingerprint ?? status.accountFingerprint,
              epoch: frozen.identityEpoch ?? status.accountEpoch,
            }
          : {
              fingerprint: status.accountFingerprint,
              epoch: status.accountEpoch,
            }
        summarize = (prompt, _phase, stageSignal = compactSignal) =>
          summarizeWithClaudeRuntime({
            conversationScope: conv.scope,
            manager,
            accountIdentity: identity,
            cwd: conv.cwd,
            // Frozen profile: use the effective ID resolved at freeze, never the mutable conversation alias.
            modelId: frozen?.resolvedModelId ?? selection.modelId,
            system: compactSystem,
            prompt,
            signal: stageSignal,
            // Frozen profile: round's EFFECTIVE EFFORT (after resolving Ultra; never raw or live prefs);
            // normal path rereads prefs (current behavior).
            effort: frozen ? frozen.reasoningEffort : getConvUiPrefs(conversationId).chat?.reasoning,
            // Frozen profile: carry effective Fast Mode; manual path keeps current options.
            ...(frozen ? { fastMode: frozen.fastMode } : {}),
          })
      }
    } else if (isCursorSubscriptionProvider(selection.providerId)) {
      if (cursorAuth.busy(compactAccountId)) return { ok: false, error: 'no-key' }
      if (!isCursorSdkPlatformSupported()) return { ok: false, error: 'unavailable' }
      const manager = getCursorSubscriptionManager(compactAccountId)
      const status = await cursorAuthStatus(true, compactAccountId)
      if (!status.authenticated) return { ok: false, error: 'no-key' }
      const identity = manager.getAccountIdentity()
      if (!identity.fingerprint) return { ok: false, error: 'no-key' }
      const compactFastMode = frozen ? frozen.fastMode : getConvUiPrefs(conversationId).chat?.fastMode === true
      let compactReasoningEffort = frozen?.reasoningEffort
      if (!frozen) {
        const cursorModel = (await manager.listModels()).find((model) => model.id === selection.modelId)
        const resolved = resolveNativeReasoningEffort({
          requestedEffort: getConvUiPrefs(conversationId).chat?.reasoning,
          supportedEfforts: cursorModel ? cursorReasoningEfforts(cursorModel) : [],
          defaultEffort: undefined,
          strict: false,
        })
        if (resolved.ok) compactReasoningEffort = resolved.reasoningEffort
      }
      summarize = (prompt, _phase, stageSignal = compactSignal) =>
        summarizeWithCursorRuntime({
          manager,
          accountIdentity: frozen
            ? {
                fingerprint: frozen.identityFingerprint ?? identity.fingerprint,
                epoch: frozen.identityEpoch ?? identity.epoch,
              }
            : identity,
          cwd: conv.cwd,
          modelId: selection.modelId,
          system: compactSystem,
          prompt,
          signal: stageSignal,
          fastMode: compactFastMode,
          ...(compactReasoningEffort ? { reasoningEffort: compactReasoningEffort } : {}),
          ...(frozen?.cursorModelSelection ? { frozenModelSelection: frozen.cursorModelSelection } : {}),
        })
    } else if (isAntigravitySubscriptionProvider(selection.providerId)) {
      if (antigravityAuth.busy(compactAccountId)) return { ok: false, error: 'no-key' }
      const manager = getAntigravitySubscriptionManager(compactAccountId)
      if (!manager.getStatus().authenticated) return { ok: false, error: 'no-key' }
      const identity = manager.getAccountIdentity()
      if (!identity.fingerprint) return { ok: false, error: 'no-key' }
      let compactReasoningEffort = frozen?.reasoningEffort
      if (!frozen) {
        const entry = (await manager.listModels()).find((model) => model.id === selection.modelId)
        const resolved = resolveNativeReasoningEffort({
          requestedEffort: getConvUiPrefs(conversationId).chat?.reasoning,
          supportedEfforts: entry ? antigravityModelEfforts(entry) : [],
          defaultEffort: entry?.defaultEffort,
          strict: false,
        })
        if (resolved.ok) compactReasoningEffort = resolved.reasoningEffort
      }
      summarize = (prompt, _phase, stageSignal = compactSignal) =>
        summarizeWithAntigravityRuntime({
          manager,
          accountIdentity: frozen
            ? {
                fingerprint: frozen.identityFingerprint ?? identity.fingerprint,
                epoch: frozen.identityEpoch ?? identity.epoch,
              }
            : identity,
          modelId: selection.modelId,
          system: compactSystem,
          prompt,
          signal: stageSignal,
          ...(compactReasoningEffort ? { reasoningEffort: compactReasoningEffort } : {}),
        })
    } else {
      if (isGrokSubscriptionProvider(selection.providerId)) {
        if (!compactAccountId && (grokLoginPending || grokIdentityTransitionPromise))
          return { ok: false, error: 'no-key' }
        const status = await grokAuthStatus(true, compactAccountId)
        if (!status.authenticated) return { ok: false, error: 'no-key' }
        const identity = getGrokSubscriptionManager(compactAccountId).getAccountIdentity()
        if (!identity.fingerprint) return { ok: false, error: 'no-key' }
      } else if (!hasApiKey(selection.providerId)) {
        return { ok: false, error: 'no-model' }
      }
      const model = await resolveLanguageModel(selection.providerId, selection.modelId)
      // Frozen profile: serialize EFFECTIVE EFFORT already validated at freeze (buildProviderOptionsForSentEffort),
      // without revalidating against mutable/null metadata — the SAME value sent by the main turn. 'off'/absent
      // → no effort. Normal (manual) path: no override (current behavior).
      const compactProviderOptions = frozen
        ? buildProviderOptionsForSentEffort(
            getProviderKind(getProvider(selection.providerId)),
            frozen.reasoningEffort ?? null
          )
        : buildProviderOptions(getProviderKind(getProvider(selection.providerId)), undefined, null)
      // Frozen profile (Grok): round fastMode → priority service_tier (same runner contract).
      const frozenFastModeOptions = frozen
        ? applyFastModeServiceTier(compactProviderOptions, frozen.fastMode, selection.providerId)
        : compactProviderOptions
      summarize = async (prompt, _phase, stageSignal = compactSignal) => {
        const result = await generateText({
          model,
          system: compactSystem,
          prompt,
          abortSignal: stageSignal,
          ...(opts.summaryMaxTokens ? { maxOutputTokens: opts.summaryMaxTokens } : {}),
          ...(frozenFastModeOptions ? { providerOptions: frozenFastModeOptions } : {}),
        })
        return { text: result.text ?? '', usage: normalizeAiUsage(result.totalUsage) }
      }
    }

    // Extension point: a summary call that fails for capacity or auth moves to the model fallback list. A frozen
    // profile keeps its summarizer (fail-closed); every attempt below still reports through onSummaryAttempt.
    if (!frozen)
      summarize = withSummaryModelFallback(summarize, {
        selection,
        conversationId,
        cwd: conv.cwd,
        system: compactSystem,
      })

    if (opts.onSummaryAttempt) {
      const rawSummarize = summarize
      summarize = async (prompt, phase, stageSignal) => {
        await opts.beforeSummaryDispatch?.(stageSignal)
        const attemptId = opts.summaryAttemptId?.() ?? randomUUID()
        try {
          if (frozen) {
            const checked = await revalidateFrozenChatSelection(frozen)
            if (!checked.ok) throw new Error(checked.error)
          }
          const result = await rawSummarize(prompt, phase, stageSignal)
          opts.onSummaryAttempt?.({
            id: attemptId,
            usage: result.usage,
            runtimeEstimatedCostUsd: result.runtimeEstimatedCostUsd,
          })
          if (frozen) {
            const checked = await revalidateFrozenChatSelection(frozen)
            if (!checked.ok) throw new Error(checked.error)
          }
          return result
        } catch (error) {
          opts.onSummaryAttempt?.({
            id: attemptId,
            error,
            usage: extractIsolatedSummaryAttemptUsage(error),
            runtimeEstimatedCostUsd: (error as { runtimeEstimatedCostUsd?: number } | null)?.runtimeEstimatedCostUsd,
          })
          throw error
        }
      }
    }
    const summaryStartedAt = Date.now()
    // Failed attempts of rungs that did not produce the summary; they are billed with the outcome.
    const failed = { usage: undefined as NormalizedAiUsage | undefined, cost: 0, costComplete: true }
    const absorbFailure = (error: unknown): void => {
      const detail = error as { partialUsage?: NormalizedAiUsage; runtimeEstimatedCostUsd?: number } | null
      const partial = extractIsolatedSummaryAttemptUsage(error) ?? detail?.partialUsage
      if (partial) failed.usage = addCompactionUsage(failed.usage, partial)
      const cost = detail?.runtimeEstimatedCostUsd
      if (typeof cost === 'number' && Number.isFinite(cost) && cost >= 0) failed.cost += cost
      else if (partial) failed.costComplete = false
    }
    const withFailed = (result: PortableSummaryResult): PortableSummaryResult => {
      if (!failed.usage) return result
      const cost =
        failed.costComplete && (result.runtimeEstimatedCostUsd != null || !result.usage)
          ? failed.cost + (result.runtimeEstimatedCostUsd ?? 0)
          : undefined
      const { runtimeEstimatedCostUsd: _cost, ...rest } = result
      return {
        ...rest,
        usage: addCompactionUsage(failed.usage, result.usage),
        ...(cost != null ? { runtimeEstimatedCostUsd: cost } : {}),
      }
    }
    let live: PortableSummaryResult | null = null
    if (opts.liveSummary && cut && !baseOnly) {
      try {
        const attempt = await opts.liveSummary(compactSystem)
        if (attempt) {
          const issues = attempt.text ? auditCompactionSummary(attempt.text) : ['empty summary']
          if (issues.length === 0) live = { summary: attempt.text, usage: attempt.usage, calls: 1 }
          else if (attempt.usage) {
            failed.usage = addCompactionUsage(failed.usage, attempt.usage)
            failed.costComplete = false
          }
          chatDiag({ kind: 'compaction-live-summary', conv: conversationId, accepted: live != null, issues })
        }
      } catch (error) {
        if (compactSignal.aborted) throw error
        absorbFailure(error)
        chatDiag({
          kind: 'compaction-live-summary',
          conv: conversationId,
          accepted: false,
          error: compactionDiagnostic(error),
        })
      }
    }
    let degraded = false
    let compacted: PortableSummaryResult
    if (baseOnly) compacted = { summary: preparedBase.candidate.summary, calls: 0 }
    else if (live) compacted = withFailed(live)
    else {
      // A background checkpoint is tied to its chunk size, so only foreground work shrinks the chunks.
      const ladder = opts.historyOverride || opts.summaryResume ? [1] : [1, ...COMPACTION_OVERFLOW_LADDER]
      let result: PortableSummaryResult | null = null
      for (let rung = 0; !result; rung += 1) {
        try {
          result = await summarizePortableTranscript(
            transcript,
            Math.max(1_000, Math.floor(maxChunkChars * ladder[rung])),
            summarize,
            {
              signal: compactSignal,
              onProgress: opts.onProgress,
              ...(opts.summaryResume ? { resume: opts.summaryResume } : {}),
              ...(opts.onSummaryCheckpoint ? { onCheckpoint: opts.onSummaryCheckpoint } : {}),
              ...(opts.summaryMaxTokens ? { maxSummaryTokens: opts.summaryMaxTokens } : {}),
              ...(opts.summaryStepTimeoutMs != null ? { stepTimeoutMs: opts.summaryStepTimeoutMs } : {}),
              ...(opts.summaryRetryDelayMs != null ? { retryDelayMs: opts.summaryRetryDelayMs } : {}),
              ...(opts.summaryMaxRetries != null ? { maxRetries: opts.summaryMaxRetries } : {}),
              auditFinal: auditCompactionSummary,
            }
          )
        } catch (error) {
          absorbFailure(error)
          const shrink = !compactSignal.aborted && rung + 1 < ladder.length && isContextOverflowError(error)
          if (shrink) {
            chatDiag({ kind: 'compaction-overflow-retry', conv: conversationId, chunkFactor: ladder[rung + 1] })
            continue
          }
          // Cancellation and callers that must see the failure (manual compaction) never degrade.
          if (compactSignal.aborted || !opts.fallback) {
            if (rung > 0) {
              // Earlier shrunk rungs were billed too; a single failure keeps reporting its own usage.
              completedUsage = failed.usage
              completedCost = failed.costComplete && failed.usage ? failed.cost : undefined
            }
            throw error
          }
          degraded = true
          chatDiag({
            kind: 'compaction-fallback',
            conv: conversationId,
            durationMs: Date.now() - summaryStartedAt,
            ...(failed.usage
              ? { input: failed.usage.input, cacheRead: failed.usage.cacheRead, output: failed.usage.output }
              : {}),
            error: compactionDiagnostic(error),
          })
          result = { summary: fallbackCompactionSummary(summarizedHistory), calls: 0 }
        }
      }
      compacted = withFailed(result)
    }
    if (compacted.qualityDegraded) {
      chatDiag({
        kind: 'compaction-quality-degraded',
        conv: conversationId,
        issues: auditCompactionSummary(compacted.summary),
        background: Boolean(opts.historyOverride),
      })
    }
    // A plan or request still in the verbatim tail is not repeated in the summary.
    const planInTail = cut != null && latestApprovedPlan(historyAfterCut(history, cut)) != null
    // Plans come from the plan store, outside the model's text. Background preparation keeps only that text (they
    // join when it is activated); isolated rounds carry the approved plan of their own history, as before.
    const withPlans = opts.historyOverride
      ? summaryWithoutPlans(compacted.summary)
      : opts.executionId
        ? planInTail
          ? summaryWithoutApprovedPlan(compacted.summary)
          : summaryWithApprovedPlan(compacted.summary, history)
        : summaryWithPlans(compacted.summary, listConversationPlans(conversationId), { activeInContext: planInTail })
    // Skills loaded in the verbatim tail are still in context; only those the summary replaced need loading again.
    const summary = summaryWithTurnRequest(
      summaryWithLoadedSkills(withPlans, summarizedHistory),
      cut?.splitTurn ? turnRequestBeforeCut(history, cut) : null
    )
    const usage = compacted.usage
    completedUsage = usage
    completedCost = compacted.runtimeEstimatedCostUsd
    // A live turn appends a model summary itself, but only the service can mark one as degraded.
    const commitCut =
      cut ??
      (degraded && opts.positional && opts.persist === false
        ? historyEndCut(activeChatContext(sourceHistory).messages)
        : null)
    if (commitCut) {
      const part: Extract<MessagePart, { type: 'compaction' }> = {
        type: 'compaction',
        id: randomUUID(),
        text: summary,
        strategy: 'summary',
        ...(opts.origin ? { origin: opts.origin } : {}),
        ...(degraded ? { degraded: true } : {}),
      }
      const marker: PreparedMarker = {
        messageId: commitCut.messageId,
        afterPartId: commitCut.afterPartId,
        partId: part.id,
      }
      const destinationWindow = opts.contextWindow ?? (opts.summarizerOverride ? undefined : contextWindow)
      let observation: ReturnType<typeof commitPositionalCompaction> = null
      transaction(() => {
        compactSignal.throwIfAborted()
        opts.assertCurrent?.()
        if (opts.operation && !conversationOperationIsCurrent(conversationId, opts.operation)) {
          throw new Error('Conversation operation changed while context was being compacted.')
        }
        assertHistoryUnchanged()
        const projected = previewPositionalCompaction(listConversationContextMessages(conversationId), marker, part)
        if (!projected) throw new Error('The compaction boundary disappeared; compact again on the latest history.')
        observation = commitPositionalCompaction({
          conversationId,
          history: projected,
          marker,
          destination: selectionFor(conversationId) ?? selection,
          contextWindow: destinationWindow,
        })
        // No marker message carries the bill: a live turn accounts the returned usage, the others record it here.
        if (opts.persist !== false && (usage || compacted.runtimeEstimatedCostUsd != null)) {
          recordChatUsageAttempt({
            id: randomUUID(),
            conversationId,
            model: opts.summarizerOverride
              ? {
                  providerId: opts.summarizerOverride.providerId,
                  modelId: opts.summarizerOverride.resolvedModelId ?? opts.summarizerOverride.modelId,
                }
              : selection,
            mode: opts.mode ?? behaviorFor(conversationId),
            usage: usage ?? { input: 0, output: 0, cacheRead: 0, cacheCreate: 0 },
            runtimeEstimatedCostUsd: compacted.runtimeEstimatedCostUsd,
          })
        }
      })
      chatDiag({
        kind: 'compaction-verbatim-tail',
        conv: conversationId,
        tailTokens: commitCut.tailTokens,
        prefixTokens: commitCut.prefixTokens,
        splitTurn: commitCut.splitTurn,
        live: opts.persist === false,
        degraded,
      })
      if (opts.persist !== false) {
        backgroundCoordinator?.manualCompaction(conversationId)
        if (opts.origin === 'manual') resetCompactionBreaker(conversationId)
        const channel = `chat:delta:${conversationId}`
        const wc = getMainWebContents()
        const events: ChatStreamEvent[] = [
          {
            kind: 'compaction',
            ...marker,
            text: summary,
            strategy: 'summary',
            ...(opts.origin ? { origin: opts.origin } : {}),
            ...(degraded ? { degraded: true } : {}),
          },
        ]
        const committed = observation as ReturnType<typeof commitPositionalCompaction>
        if (committed && !active.has(conversationId)) events.push({ kind: 'context-usage', ...committed })
        for (const event of events) {
          if (wc) sendChatEvent(wc, channel, event)
          else emitChatHost(conversationId, channel, event)
        }
      }
      return {
        ok: true,
        summary,
        usage,
        marker,
        ...(degraded ? { degraded: true } : {}),
        ...(compacted.runtimeEstimatedCostUsd != null
          ? { runtimeEstimatedCostUsd: compacted.runtimeEstimatedCostUsd }
          : {}),
      }
    }
    if (opts.persist !== false) {
      const marker: ChatMessage = {
        id: randomUUID(),
        conversationId,
        role: 'assistant',
        parts: [
          {
            type: 'compaction',
            id: randomUUID(),
            text: summary,
            strategy: 'summary',
            ...(opts.origin ? { origin: opts.origin } : {}),
            ...(degraded ? { degraded: true } : {}),
          },
        ],
        model: opts.summarizerOverride ? (selectionFor(conversationId) ?? selection) : selection,
        mode: opts.mode ?? behaviorFor(conversationId),
        usage: {
          usageVersion: 2,
          input: opts.summarizerOverride ? 0 : (usage?.input ?? 0),
          output: opts.summarizerOverride ? 0 : (usage?.output ?? 0),
          ...(!opts.summarizerOverride && usage?.cacheRead ? { cachedInput: usage.cacheRead } : {}),
          ...(!opts.summarizerOverride && usage?.cacheCreate ? { cacheCreate: usage.cacheCreate } : {}),
          ...(opts.summarizerOverride
            ? {
                subInput: usage?.input ?? 0,
                subOutput: usage?.output ?? 0,
                subCachedInput: usage?.cacheRead ?? 0,
                subCacheCreate: usage?.cacheCreate ?? 0,
                subagentUsage: [
                  {
                    providerId: opts.summarizerOverride.providerId,
                    modelId: opts.summarizerOverride.resolvedModelId ?? opts.summarizerOverride.modelId,
                    input: usage?.input ?? 0,
                    output: usage?.output ?? 0,
                    cachedInput: usage?.cacheRead ?? 0,
                    cacheCreate: usage?.cacheCreate ?? 0,
                    ...(compacted.runtimeEstimatedCostUsd != null
                      ? { runtimeEstimatedCostUsd: compacted.runtimeEstimatedCostUsd }
                      : {}),
                  },
                ],
              }
            : {}),
          contextInput: estimateTextTokens(summary),
          contextOutput: 0,
          ...(contextWindow ? { modelContextWindow: contextWindow } : {}),
          ...(!opts.summarizerOverride && compacted.runtimeEstimatedCostUsd != null
            ? { runtimeEstimatedCostUsd: compacted.runtimeEstimatedCostUsd }
            : {}),
          billingOnly: true,
        },
        createdAt: Date.now(),
      }
      transaction(() => {
        compactSignal.throwIfAborted()
        opts.assertCurrent?.()
        if (opts.operation && !conversationOperationIsCurrent(conversationId, opts.operation)) {
          throw new Error('Conversation operation changed while context was being compacted.')
        }
        assertHistoryUnchanged()
        upsertChatMessage(marker)
      })
      backgroundCoordinator?.manualCompaction(conversationId)
      if (opts.origin === 'manual') resetCompactionBreaker(conversationId)
    }
    return {
      ok: true,
      summary,
      usage,
      ...(degraded ? { degraded: true } : {}),
      // AGGREGATED native helper-call estimate (only when complete) — the runner adds it to
      // turn cost; without it, compactor token pricing still depends on the catalog.
      ...(compacted.runtimeEstimatedCostUsd != null
        ? { runtimeEstimatedCostUsd: compacted.runtimeEstimatedCostUsd }
        : {}),
    }
  } catch (e) {
    const usage = observedClaudeUsage ?? completedUsage ?? extractIsolatedSummaryAttemptUsage(e)
    const partialCost = observedClaudeCostKnown
      ? observedClaudeCostComplete
        ? observedClaudeCost
        : undefined
      : (completedCost ?? (e as { runtimeEstimatedCostUsd?: number } | null)?.runtimeEstimatedCostUsd)
    return {
      ok: false,
      error: compactionDiagnostic(e),
      ...(usage ? { usage } : {}),
      ...(typeof partialCost === 'number' && Number.isFinite(partialCost) && partialCost >= 0
        ? { runtimeEstimatedCostUsd: partialCost }
        : {}),
    }
  }
}

let backgroundCoordinator: ChatBackgroundCompactionCoordinator | null = null
const foregroundCompactions = new Set<string>()
const backgroundAttemptOwners = new Map<string, { conversationId: string; mode: ChatBehavior }>()
const backgroundProviderCooldown = new Map<string, number>()
const backgroundNotificationEpochs = new Map<string, number>()

function publishBackgroundCompactionStatus(conversationId: string, state: BackgroundCompactionStatus): void {
  const event: ChatStreamEvent = { kind: 'background-compaction', state }
  const channel = `chat:delta:${conversationId}`
  const wc = getMainWebContents()
  if (wc) sendChatEvent(wc, channel, event)
  else emitChatHost(conversationId, channel, event)
}

/** Snapshot-only identity of a route account: null when signed out or not yet read. */
function routeAccountIdentitySnapshot(providerId: string): { fingerprint: string; epoch?: number } | null {
  const account = subscriptionAccountId(providerId)
  if (isCodexSubscriptionProvider(providerId)) {
    const status = getCodexSubscriptionManager(account).getStatusSnapshot()
    if (!status?.authenticated) return null
    return {
      fingerprint: codexAccountFingerprint(toCodexAuthStatus(status, account)),
      ...(account ? {} : { epoch: codexAccountUpdateEpoch }),
    }
  }
  const status = getClaudeSubscriptionManager(account).getStatusSnapshot()
  return status?.authenticated && status.accountFingerprint
    ? { fingerprint: status.accountFingerprint, epoch: status.accountEpoch }
    : null
}

function backgroundIdentityCurrent(frozen: FrozenChatSelection): boolean {
  if (frozen.failoverRoute && frozen.failoverRoute.length > 1) {
    try {
      // Same rule as revalidation: any re-logged account invalidates the selection, signed-out ones are skipped.
      let usable = false
      for (const account of frozen.failoverRoute) {
        const live = routeAccountIdentitySnapshot(account.providerId)
        if (!live) continue
        if (routeAccountIdentityChanged(account, live)) return false
        usable = true
      }
      return usable
    } catch {
      return false
    }
  }
  try {
    const account = subscriptionAccountId(frozen.providerId)
    if (isCodexSubscriptionProvider(frozen.providerId)) {
      const status = getCodexSubscriptionManager(account).getStatusSnapshot()
      return Boolean(
        status?.authenticated &&
          codexAccountFingerprint(toCodexAuthStatus(status, account)) === frozen.identityFingerprint &&
          (account || frozen.identityEpoch == null || frozen.identityEpoch === codexAccountUpdateEpoch)
      )
    }
    if (isClaudeSubscriptionProvider(frozen.providerId)) {
      const status = getClaudeSubscriptionManager(account).getStatusSnapshot()
      return Boolean(
        status?.authenticated &&
          status.accountFingerprint === frozen.identityFingerprint &&
          (frozen.identityEpoch == null || status.accountEpoch === frozen.identityEpoch)
      )
    }
    const manager = isGitHubCopilotSubscriptionProvider(frozen.providerId)
      ? getGitHubCopilotSubscriptionManager(account)
      : isCursorSubscriptionProvider(frozen.providerId)
        ? getCursorSubscriptionManager(account)
        : isGrokSubscriptionProvider(frozen.providerId)
          ? getGrokSubscriptionManager(account)
          : isAntigravitySubscriptionProvider(frozen.providerId)
            ? getAntigravitySubscriptionManager(account)
            : null
    if (manager) {
      const identity = manager.getAccountIdentity()
      return Boolean(
        identity.fingerprint &&
          identity.fingerprint === frozen.identityFingerprint &&
          (frozen.identityEpoch == null || identity.epoch === frozen.identityEpoch)
      )
    }
    return (
      hasApiKey(frozen.providerId) &&
      resolveChatModel(frozen.providerId, frozen.modelId, { metadataOnly: true }).providerFingerprint ===
        frozen.providerFingerprint
    )
  } catch {
    return false
  }
}

async function waitForBackgroundDispatch(providerId: string, signal?: AbortSignal): Promise<void> {
  while (pendingConversationOperations.size > 0 || (backgroundProviderCooldown.get(providerId) ?? 0) > Date.now()) {
    signal?.throwIfAborted()
    await new Promise<void>((resolve, reject) => {
      const abort = () => {
        clearTimeout(timer)
        reject(signal?.reason)
      }
      const timer = setTimeout(() => {
        signal?.removeEventListener('abort', abort)
        resolve()
      }, 100)
      signal?.addEventListener('abort', abort, { once: true })
      if (signal?.aborted) {
        signal.removeEventListener('abort', abort)
        abort()
      }
    })
  }
  backgroundProviderCooldown.delete(providerId)
  signal?.throwIfAborted()
}

function getBackgroundCoordinator(): ChatBackgroundCompactionCoordinator {
  return (backgroundCoordinator ??= new ChatBackgroundCompactionCoordinator({
    getConfig: (conversationId) =>
      effectiveBackgroundCompactionConfig(conversationId) ?? BACKGROUND_COMPACTION_DISABLED,
    hasConfigOverride: (conversationId) => backgroundCompactionOverrides.has(conversationId),
    getConversation: (id) => {
      const conv = getConversation(id)
      return conv ? { id, archived: Boolean(conv.archived) } : null
    },
    // Candidates hash and summarize only what follows the last portable marker.
    getMessages: listActiveConversationContextMessages,
    resolveSelection: async (id, profile, signal) => {
      const result = await resolveFrozenChatSelection(id, profile)
      signal.throwIfAborted()
      if (!result.ok) return null
      const { meta } = await effectiveModelMeta(profile.modelId, profile.providerId, signal)
      signal.throwIfAborted()
      return meta?.contextWindow ? { selection: result.selection, contextWindow: meta.contextWindow } : null
    },
    revalidate: backgroundIdentityCurrent,
    summarize: async (input) => {
      const attempts = new Map<string, BackgroundCompactionAttemptHandle>()
      const result = await compactReservedWork(input.conversationId, {
        allowActive: true,
        persist: false,
        skipRetireBinding: true,
        selectionOverride: input.selection,
        historyOverride: input.history,
        contextWindow: input.contextWindow,
        signal: input.signal,
        summaryMaxTokens: input.maxSummaryTokens,
        summaryStepTimeoutMs: input.stepTimeoutMs,
        summaryRetryDelayMs: input.retryDelayMs,
        summaryMaxRetries: input.maxRetries,
        summaryResume: input.resume,
        onSummaryCheckpoint: input.onCheckpoint,
        beforeSummaryDispatch: (signal) => waitForBackgroundDispatch(input.selection.providerId, signal),
        summaryAttemptId: () => {
          const attempt = input.onAttempt()
          attempts.set(attempt.id, attempt)
          backgroundAttemptOwners.set(attempt.id, {
            conversationId: input.conversationId,
            mode: behaviorFor(input.conversationId),
          })
          return attempt.id
        },
        onSummaryAttempt: (attempt) => {
          const handle = attempts.get(attempt.id)
          attempts.delete(attempt.id)
          handle?.settle({
            outcome: attempt.error ? 'error' : 'success',
            usage: attempt.usage,
            runtimeEstimatedCostUsd: attempt.runtimeEstimatedCostUsd,
            error: attempt.error,
          })
        },
      })
      if (!result.ok || !result.summary) throw new Error(result.error ?? 'Background summarizer returned no summary')
      return { summary: result.summary }
    },
    recordAttempt: (id, model, attempt) => {
      const owner = backgroundAttemptOwners.get(id)
      backgroundAttemptOwners.delete(id)
      const error = attempt.error as { status?: number; statusCode?: number; message?: string } | undefined
      if (
        error &&
        (Number(error.statusCode ?? error.status) === 429 || /quota|rate.?limit|overloaded/i.test(error.message ?? ''))
      ) {
        backgroundProviderCooldown.set(model.providerId, Date.now() + 30_000)
      }
      if (!owner || (!attempt.usage && attempt.runtimeEstimatedCostUsd == null)) return
      const { conversationId, mode } = owner
      const billedModel = { providerId: model.providerId, modelId: model.resolvedModelId ?? model.modelId }
      recordChatUsageAttempt({
        id,
        conversationId,
        model: billedModel,
        mode,
        usage: attempt.usage ?? { input: 0, output: 0, cacheRead: 0, cacheCreate: 0 },
        runtimeEstimatedCostUsd: attempt.runtimeEstimatedCostUsd,
      })
      chatDiag({
        kind: 'background-compaction-attempt',
        conv: conversationId,
        ...billedModel,
        usage: attempt.usage,
        runtimeEstimatedCostUsd: attempt.runtimeEstimatedCostUsd,
      })
      invalidateUnifiedUsageCache()
    },
    publish: publishBackgroundCompactionStatus,
    diagnostic: (entry) => chatDiag({ ...entry, kind: `background-compaction-${entry.kind}` }),
  }))
}

export function backgroundCompactionStatus(conversationId: string): BackgroundCompactionStatus {
  try {
    return getBackgroundCoordinator().status(conversationId)
  } catch {
    return { revision: 0, status: 'idle' }
  }
}

function cancelBackgroundJob(conversationId: string, pause: boolean): void {
  backgroundNotificationEpochs.set(conversationId, (backgroundNotificationEpochs.get(conversationId) ?? 0) + 1)
  if (!backgroundCoordinator) return
  if (pause) backgroundCoordinator.stop(conversationId)
  else backgroundCoordinator.invalidate(conversationId)
}

async function maybeScheduleBackgroundCompaction(
  conversationId: string,
  boundary?: { messageId: string; partId: string },
  contextWindow?: number
): Promise<void> {
  if (chatDisposePromise || !effectiveBackgroundCompactionConfig(conversationId)?.enabled) return
  if (foregroundCompactions.has(conversationId)) return
  if (active.has(conversationId) && !boundary) return
  const epoch = backgroundNotificationEpochs.get(conversationId) ?? 0
  try {
    const selection = selectionFor(conversationId)
    const knownWindow = limitConversationContextWindow(
      conversationId,
      contextWindow ??
        (selection
          ? (await effectiveModelMeta(selection.modelId, selection.providerId)).meta?.contextWindow
          : undefined)
    )
    // Unknown conversation metadata does not prevent preparation; admission still uses its own real limit.
    const window =
      knownWindow ??
      Math.min(effectiveBackgroundCompactionConfig(conversationId)?.intervalTokens ?? 100_000, 1_000_000_000) * 2
    if (
      !window ||
      !getConversation(conversationId) ||
      epoch !== (backgroundNotificationEpochs.get(conversationId) ?? 0)
    )
      return
    getBackgroundCoordinator().notify(conversationId, { conversationWindow: window, ...(boundary ? { boundary } : {}) })
  } catch {
    // Missing provider metadata never makes a foreground send fail.
  }
}

interface PreparedCompactionBase {
  candidate: BackgroundCompactionCandidate
  /** Source history with the prepared summary inserted at its boundary: renders as "Previous summary" + suffix. */
  history: StoredChatMessage[]
  /** Nothing portable follows the boundary, so the prepared summary already covers the whole active context. */
  deltaEmpty: boolean
}

/**
 * Foreground compaction folds the prepared summary with only the suffix after its boundary instead of
 * re-summarizing source the background already covered. Synchronous on purpose: the candidate is validated
 * against the same history snapshot that assertHistoryUnchanged protects at commit.
 */
function preparedCompactionBase(
  conversationId: string,
  history: readonly StoredChatMessage[]
): PreparedCompactionBase | null {
  if (!effectiveBackgroundCompactionConfig(conversationId)?.enabled) return null
  const candidate = getBackgroundCoordinator().getCandidate(conversationId)
  if (!candidate) return null
  const projected = previewPreparedActivation(
    history,
    {
      messageId: candidate.boundary.messageId,
      afterPartId: candidate.boundary.partId,
      partId: `prepared-base:${candidate.id}`,
    },
    candidate.summary
  )
  if (!projected) return null
  const suffix = activeChatContext(projected).messages
  return {
    candidate,
    history: projected,
    deltaEmpty: !renderTranscript(suffix, { maxToolOutputChars: Number.POSITIVE_INFINITY, includeSkillBodies: true }),
  }
}

async function activateBackgroundCompactionCandidate(
  conversationId: string,
  destination: ChatModelRef,
  pendingParts: readonly MessagePart[],
  contextWindow: number
): Promise<{ summary: string; prepared: PreparedMarker } | null> {
  const startedAt = Date.now()
  if (!effectiveBackgroundCompactionConfig(conversationId)?.enabled) return null
  const coordinator = getBackgroundCoordinator()
  const candidate = coordinator.getCandidate(conversationId)
  if (!candidate) return null
  const history = listConversationContextMessages(conversationId)
  const prepared: PreparedMarker = {
    messageId: candidate.boundary.messageId,
    afterPartId: candidate.boundary.partId,
    partId: randomUUID(),
  }
  // The candidate holds only the summarizer's text: plans join it now, from the store, as of this activation.
  const planInSuffix = latestApprovedPlan(historyAfterCut(history, prepared)) != null
  const summary = summaryWithPlans(candidate.summary, listConversationPlans(conversationId), {
    activeInContext: planInSuffix,
  })
  const projected = previewPreparedActivation(history, prepared, summary)
  if (!projected) return null
  const nativeTransfer =
    isCodexSubscriptionProvider(destination.providerId) ||
    isClaudeSubscriptionProvider(destination.providerId) ||
    isGitHubCopilotSubscriptionProvider(destination.providerId) ||
    isCursorSubscriptionProvider(destination.providerId) ||
    isAntigravitySubscriptionProvider(destination.providerId)
  const tokens = nativeTransfer ? estimateNativeSeedContextTokens(projected) : estimatePortableContextTokens(projected)
  const load = preflightContextLoad(
    contextWindow,
    tokens,
    estimatePortablePartsTokens(pendingParts) + 16,
    'portable-transcript'
  )
  // A candidate that lags behind a long turn keeps that whole suffix verbatim. The full compaction folds it as a base
  // and keeps only a short tail instead.
  if (load.requiredTokens > contextWindow * SHORTCUT_COMPACTION_MAX_LOAD) {
    chatDiag({
      kind: 'background-compaction-candidate-insufficient',
      conv: conversationId,
      coveredTokens: candidate.coveredTokens,
      usedTokens: tokens,
      requiredTokens: load.requiredTokens,
      contextWindow,
    })
    return null
  }
  if (
    isCodexSubscriptionProvider(destination.providerId) &&
    codexTransferCharacters(projected, pendingParts) > CODEX_TRANSFER_MAX_CHARACTERS
  )
    return null

  const consumed = coordinator.consume(conversationId, candidate.id, () =>
    commitPreparedActivation({ conversationId, history: projected, marker: prepared, destination, contextWindow })
  )
  if (!consumed) return null
  const observation = consumed.value
  chatDiag({
    kind: 'background-compaction-activated',
    conv: conversationId,
    coveredTokens: candidate.coveredTokens,
    usedTokens: tokens,
    waitMs: Date.now() - startedAt,
  })
  const channel = `chat:delta:${conversationId}`
  const wc = getMainWebContents()
  // The runner emits the positional marker after synchronizing its in-memory history.
  const committedObservation = observation as ReturnType<typeof commitPreparedActivation>
  if (!active.has(conversationId) && committedObservation) {
    const event: ChatStreamEvent = { kind: 'context-usage', ...committedObservation }
    if (wc) sendChatEvent(wc, channel, event)
    else emitChatHost(conversationId, channel, event)
  }
  // Local bindings and retryable cleanup tombstones were committed atomically above.
  void deleteSubscriptionStateForConversation(conversationId).catch(() => undefined)
  return { summary, prepared }
}

export async function setMemorySettings(value: unknown): Promise<{ ok: boolean; error?: string }> {
  const settings = parseMemorySettings(value)
  if (!settings) return { ok: false, error: 'invalid-input' }
  const selection = settings.extraction.selection
  if (selection) {
    const { meta } = await effectiveModelMeta(selection.modelId, selection.providerId)
    const metadata = { status: meta ? ('available' as const) : ('unavailable' as const), meta }
    const effort = validateSubagentProfileEffort(selection, metadata)
    const fast = validateSubagentProfileFastMode(selection, metadata)
    if (!effort.valid || !fast.valid)
      return {
        ok: false,
        error:
          (
            effort.diagnostics.find((item) => item.severity === 'error') ??
            fast.diagnostics.find((item) => item.severity === 'error')
          )?.message ?? 'invalid-memory-model',
      }
  }
  if (settings.extraction.enabled && !selection) return { ok: false, error: 'memory-model-required' }
  setAppSetting(MEMORY_SETTINGS_KEY, JSON.stringify(settings))
  return { ok: true }
}

export async function setBackgroundCompactionConfig(value: unknown): Promise<{ ok: boolean; error?: string }> {
  const config = parseBackgroundCompactionConfig(value)
  if (!config) return { ok: false, error: 'invalid-input' }
  if (config.selection) {
    const { meta } = await effectiveModelMeta(config.selection.modelId, config.selection.providerId)
    const metadata = { status: meta ? ('available' as const) : ('unavailable' as const), meta }
    const effort = validateSubagentProfileEffort(config.selection, metadata)
    const fast = validateSubagentProfileFastMode(config.selection, metadata)
    if (!effort.valid || !fast.valid) {
      return {
        ok: false,
        error:
          (
            effort.diagnostics.find((item) => item.severity === 'error') ??
            fast.diagnostics.find((item) => item.severity === 'error')
          )?.message ?? 'invalid-summarizer-parameters',
      }
    }
  }
  setAppSetting(CHAT_BACKGROUND_COMPACTION_KEY, JSON.stringify(config))
  getBackgroundCoordinator().configureChanged()
  return { ok: true }
}

/**
 * Gives one conversation its own background-compaction settings (a fleet bot sets them for its conversation
 * instead of writing the global setting), or with `null` returns it to the global setting. Only that
 * conversation's prepared work is reset, and only when its effective settings actually change. Validation is
 * structural; the owner validates the provider-specific effort and Fast mode before calling this.
 */
export function setConversationCompactionOverride(
  conversationId: string,
  config: BackgroundCompactionConfig | null
): void {
  const next = config === null ? null : parseBackgroundCompactionConfig(config)
  if (config !== null && !next) throw new Error('invalid-input')
  const identity = (value: BackgroundCompactionConfig | undefined): string =>
    backgroundCompactionConfigIdentity(value ?? BACKGROUND_COMPACTION_DISABLED)
  const previous = identity(effectiveBackgroundCompactionConfig(conversationId))
  if (next) backgroundCompactionOverrides.set(conversationId, next)
  else backgroundCompactionOverrides.delete(conversationId)
  if (identity(effectiveBackgroundCompactionConfig(conversationId)) === previous) return
  getBackgroundCoordinator().configureChanged(conversationId)
}

/**
 * Suspends one conversation's background compaction until `resumeConversationBackgroundCompaction`, whatever its
 * settings, and waits at most `timeoutMs` for a running round to return; a result that arrives later is discarded.
 * The suspension is stored with the conversation. A fleet bot suspends its conversation when it is uninstalled.
 */
export async function suspendConversationBackgroundCompaction(
  conversationId: string,
  timeoutMs = 3_000
): Promise<void> {
  // A notification still waiting for model metadata must not schedule a round afterwards.
  backgroundNotificationEpochs.set(conversationId, (backgroundNotificationEpochs.get(conversationId) ?? 0) + 1)
  const coordinator = getBackgroundCoordinator()
  coordinator.suspend(conversationId)
  let timer: NodeJS.Timeout | undefined
  await Promise.race([
    coordinator.roundSettled(conversationId),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, timeoutMs)
    }),
  ])
  if (timer) clearTimeout(timer)
}

/** Lifts `suspendConversationBackgroundCompaction`; the conversation's next turn schedules work again. */
export function resumeConversationBackgroundCompaction(conversationId: string): void {
  getBackgroundCoordinator().resume(conversationId)
}

export async function retryBackgroundCompaction(conversationId: string): Promise<{ ok: boolean; error?: string }> {
  if (!getConversation(conversationId)) return { ok: false, error: 'invalid-conversation' }
  if (foregroundCompactions.has(conversationId)) return { ok: false, error: 'busy' }
  if (getBackgroundCoordinator().isSuspended(conversationId)) return { ok: false, error: 'suspended' }
  if (!effectiveBackgroundCompactionConfig(conversationId)?.enabled) return { ok: false, error: 'not-configured' }
  const selection = selectionFor(conversationId)
  const epoch = backgroundNotificationEpochs.get(conversationId)
  const window = selection
    ? (await effectiveModelMeta(selection.modelId, selection.providerId)).meta?.contextWindow
    : undefined
  if (epoch !== backgroundNotificationEpochs.get(conversationId)) return { ok: false, error: 'busy' }
  return getBackgroundCoordinator().retry(conversationId, window ? { conversationWindow: window } : undefined)
    ? { ok: true }
    : { ok: false, error: 'context-window-unknown' }
}

export function resumeBackgroundCompaction(conversationId: string): void {
  void maybeScheduleBackgroundCompaction(conversationId)
}

// Dependencies captured at registration for turns started outside the normal IPC flow.
let savedDeps: ChatIpcDeps | null = null

// ----------------------------------------------------------------------------
// Frozen selections.
// ----------------------------------------------------------------------------

type LiveRouteAccountIdentity = { authenticated: false } | { authenticated: true; fingerprint: string; epoch?: number }

/** Identity a frozen route compares against; only the default Codex account also carries the global epoch. */
async function liveRouteAccountIdentity(providerId: string): Promise<LiveRouteAccountIdentity> {
  const accountId = subscriptionAccountId(providerId)
  if (isCodexSubscriptionProvider(providerId)) {
    const status = await codexAuthStatus(false, undefined, accountId)
    if (!status.authenticated) return { authenticated: false }
    return {
      authenticated: true,
      fingerprint: codexAccountFingerprint(status),
      ...(accountId ? {} : { epoch: codexAccountUpdateEpoch }),
    }
  }
  const status = await getClaudeSubscriptionManager(accountId).status({ refresh: false })
  if (!status.authenticated || !status.accountFingerprint) return { authenticated: false }
  return { authenticated: true, fingerprint: status.accountFingerprint, epoch: status.accountEpoch }
}

function routeAccountIdentityChanged(
  account: FrozenFailoverAccount,
  live: { fingerprint: string; epoch?: number }
): boolean {
  return (
    (account.identityFingerprint != null && live.fingerprint !== account.identityFingerprint) ||
    (typeof account.identityEpoch === 'number' && live.epoch !== account.identityEpoch)
  )
}

/**
 * The enabled fallback route of a Claude/Codex account, with each account's identity at freeze. An account signed
 * out right now has no identity to hold it to, so it stays out: a later sign-in must not join a frozen execution.
 */
async function freezeFailoverRoute(
  primary: FrozenFailoverAccount,
  logicalProviderId = primary.providerId
): Promise<FrozenFailoverAccount[] | undefined> {
  if (!isClaudeSubscriptionProvider(primary.providerId) && !isCodexSubscriptionProvider(primary.providerId)) {
    return undefined
  }
  const chain = freezeFailoverChain(logicalProviderId)
  if (chain.length <= 1 || chain[0] !== primary.providerId) return undefined
  const route: FrozenFailoverAccount[] = [primary]
  for (const providerId of chain.slice(1)) {
    if (!getProvider(providerId)) continue
    try {
      const live = await liveRouteAccountIdentity(providerId)
      if (!live.authenticated) continue
      route.push({
        providerId,
        identityFingerprint: live.fingerprint,
        ...(live.epoch !== undefined ? { identityEpoch: live.epoch } : {}),
      })
    } catch {
      // An account whose status cannot be read stays out of the frozen route.
    }
  }
  return route.length > 1 ? route : undefined
}

/** Physical accounts a frozen selection may run on: its frozen fallback route, or only its own account. */
export function frozenFailoverChain(frozen: FrozenChatSelection): string[] {
  const route =
    frozen.failoverRoute && frozen.failoverRoute.length > 1
      ? frozen.failoverRoute.map((account) => account.providerId)
      : [frozen.providerId]
  // An active-account profile starts where its pool points now; its accounts and identities stay frozen.
  return frozen.accountPoolProviderId && route.length > 1
    ? rotateToActive(route, resolveAccountPoolProviderId(frozen.accountPoolProviderId))
    : route
}

/** Resolves the CURRENT profile (provider+model+reasoning+fastMode+identity) to FREEZE for the loop. No silent fallback. */
export async function resolveFrozenChatSelection(
  conversationId: string,
  profileOverride?: BackgroundCompactionConfig['selection']
): Promise<{ ok: true; selection: FrozenChatSelection } | { ok: false; error: string }> {
  const requested = profileOverride
    ? { providerId: profileOverride.providerId, modelId: profileOverride.modelId }
    : selectionFor(conversationId)
  if (!requested?.providerId) return { ok: false, error: 'no-provider' }
  // Freeze physical accounts and identities, remembering the pool so later rounds follow its current pointer.
  const accountPoolProviderId = isActiveAccountProviderId(requested.providerId) ? requested.providerId : undefined
  const selection = accountPoolProviderId
    ? { ...requested, providerId: resolveAccountPoolProviderId(accountPoolProviderId) }
    : requested
  const accountId = subscriptionAccountId(selection.providerId)
  let modelId = selection.modelId
  if (!modelId) {
    if (isCodexSubscriptionProvider(selection.providerId)) {
      const models = await getCodexSubscriptionManager(accountId).listModels()
      modelId = (models.find((model) => model.isDefault) ?? models[0])?.id ?? ''
    } else if (isClaudeSubscriptionProvider(selection.providerId)) {
      const models = await getClaudeSubscriptionManager(accountId).listModels()
      modelId = models[0]?.value ?? ''
    } else if (isGitHubCopilotSubscriptionProvider(selection.providerId)) {
      const models = await getGitHubCopilotSubscriptionManager(accountId).listModels(true)
      modelId = models.find((model) => model.policy?.state !== 'disabled')?.id ?? ''
    } else if (isCursorSubscriptionProvider(selection.providerId)) {
      return { ok: false, error: 'no-model' }
    } else if (isAntigravitySubscriptionProvider(selection.providerId)) {
      const models = await getAntigravitySubscriptionManager(accountId).listModels(true)
      modelId = models[0]?.id ?? ''
    } else if (isGrokSubscriptionProvider(selection.providerId)) {
      const models = await getGrokSubscriptionManager(accountId).listModels(true)
      modelId = models[0]?.id ?? ''
    } else {
      const models = await fetchModels(selection.providerId)
      modelId = models[0] ?? ''
    }
    if (!modelId) return { ok: false, error: 'no-model' }
  }
  // Availability + opaque identity: revalidate NOW; if changed later, end the loop with executor_unavailable
  // instead of silently switching model/account.
  let identityFingerprint: string | undefined
  let identityEpoch: number | undefined
  let providerFingerprint: string | undefined
  let serviceTier: string | undefined
  let resolvedModelId: string | undefined
  let cursorModelSelection: FrozenChatSelection['cursorModelSelection']
  let claudeModelForFreeze: ClaudeModelInfo | undefined
  if (isCodexSubscriptionProvider(selection.providerId)) {
    const status = await codexAuthStatus(false, undefined, accountId)
    if (!status.authenticated) return { ok: false, error: 'no-key' }
    identityFingerprint = codexAccountFingerprint(status)
    // ADDITIONAL slots bypass the default-account epoch machine (codexAuthStatus): the global epoch
    // is NOT their boundary — only the slot fingerprint (and explicit slot login/removal flows) is.
    if (!accountId) identityEpoch = codexAccountUpdateEpoch
  } else if (isGitHubCopilotSubscriptionProvider(selection.providerId)) {
    const status = await githubCopilotAuthStatus(false, accountId)
    if (!status.authenticated) return { ok: false, error: 'no-key' }
    const identity = getGitHubCopilotSubscriptionManager(accountId).getAccountIdentity()
    if (!identity.fingerprint) return { ok: false, error: 'no-key' }
    identityFingerprint = identity.fingerprint
    identityEpoch = identity.epoch
  } else if (isClaudeSubscriptionProvider(selection.providerId)) {
    const manager = getClaudeSubscriptionManager(accountId)
    const status = await manager.status({ refresh: false })
    if (!status.authenticated || !status.accountFingerprint) return { ok: false, error: 'no-key' }
    identityFingerprint = status.accountFingerprint
    identityEpoch = status.accountEpoch
    const models = await manager.listModels(undefined, true)
    claudeModelForFreeze = models.find((model) => model.value === modelId || model.resolvedModel === modelId)
    if (!claudeModelForFreeze) return { ok: false, error: 'no-model' }
    resolvedModelId = claudeModelForFreeze.resolvedModel ?? claudeModelForFreeze.value
  } else if (isCursorSubscriptionProvider(selection.providerId)) {
    const status = await cursorAuthStatus(true, accountId)
    if (!status.authenticated) return { ok: false, error: 'no-key' }
    const identity = getCursorSubscriptionManager(accountId).getAccountIdentity()
    if (!identity.fingerprint) return { ok: false, error: 'no-key' }
    identityFingerprint = identity.fingerprint
    identityEpoch = identity.epoch
  } else if (isAntigravitySubscriptionProvider(selection.providerId)) {
    if (antigravityAuth.busy(accountId)) return { ok: false, error: 'no-key' }
    const identity = getAntigravitySubscriptionManager(accountId).getAccountIdentity()
    if (!identity.fingerprint) return { ok: false, error: 'no-key' }
    identityFingerprint = identity.fingerprint
    identityEpoch = identity.epoch
  } else if (isGrokSubscriptionProvider(selection.providerId)) {
    const manager = getGrokSubscriptionManager(accountId)
    const identity = manager.getAccountIdentity()
    if (!identity.fingerprint) return { ok: false, error: 'no-key' }
    identityFingerprint = identity.fingerprint
    identityEpoch = identity.epoch
    try {
      providerFingerprint = manager.resolveRuntimeCredential().fingerprint
    } catch {
      return { ok: false, error: 'no-key' }
    }
  } else if (!hasApiKey(selection.providerId)) {
    return { ok: false, error: 'no-key' }
  } else {
    try {
      providerFingerprint = resolveChatModel(selection.providerId, modelId, { metadataOnly: true }).providerFingerprint
    } catch {
      /* BYOK without a resolvable fingerprint: proceed with only provider/model frozen. */
    }
  }
  const chatPrefs = getConvUiPrefs(conversationId).chat
  const reasoning = profileOverride ? profileOverride.effort : chatPrefs?.reasoning
  const fastMode = profileOverride ? profileOverride.fastMode : chatPrefs?.fastMode === true
  if (isCodexSubscriptionProvider(selection.providerId)) {
    const manager = getCodexSubscriptionManager(accountId)
    const preferred = await manager.preferredServiceTier(modelId, true)
    // Freeze the exact value sent to the app-server, including the explicit Standard sentinel.
    serviceTier = fastMode && preferred ? preferred : 'default'
  }
  // Freeze the reasoning axis EFFECT: effort that WILL be sent (after translating Ultra + validating against
  // CURRENT capabilities). Rounds require LIVE resolution to produce the SAME value — effort lists
  // may change and raw sentinels (e.g. Ultra) do not capture effective values. Without evidence of support
  // (empty list/missing metadata) for non-off, the loop does NOT start (fail-closed, executor_unavailable).
  let reasoningEffort: string | undefined
  if (reasoning && reasoning !== 'off') {
    let frozenEffort: string | null = null
    if (isCodexSubscriptionProvider(selection.providerId)) {
      const manager = getCodexSubscriptionManager(accountId)
      const models = await manager.listModels(true)
      const codexModel = models.find((model) => model.id === modelId || model.model === modelId)
      frozenEffort = resolveFrozenSentEffort({
        reasoning,
        supportedEfforts: codexModel?.supportedReasoningEfforts.map((option) => option.reasoningEffort) ?? [],
      })
    } else if (isGitHubCopilotSubscriptionProvider(selection.providerId)) {
      const manager = getGitHubCopilotSubscriptionManager(accountId)
      const models = await manager.listModels(true)
      const copilotModel = models.find((model) => model.id === modelId)
      frozenEffort = resolveFrozenSentEffort({
        reasoning,
        supportedEfforts: copilotModel?.supportedReasoningEfforts ?? [],
        // The official runner serializes only low|medium|high|xhigh — never freeze an effort it would omit.
        serializableEfforts: GITHUB_COPILOT_SERIALIZABLE_EFFORTS,
      })
    } else if (isClaudeSubscriptionProvider(selection.providerId)) {
      const claudeModel = claudeModelForFreeze
      frozenEffort =
        claudeModel?.supportsEffort === true
          ? resolveFrozenSentEffort({ reasoning, supportedEfforts: claudeModel.supportedEffortLevels ?? [] })
          : null
    } else if (isCursorSubscriptionProvider(selection.providerId)) {
      const models = await getCursorSubscriptionManager(accountId).listModels(true)
      const cursorModel = models.find((model) => model.id === modelId)
      frozenEffort = resolveFrozenSentEffort({
        reasoning,
        supportedEfforts: cursorModel ? cursorReasoningEfforts(cursorModel) : [],
      })
    } else if (isAntigravitySubscriptionProvider(selection.providerId)) {
      const entry = (await getAntigravitySubscriptionManager(accountId).listModels(true)).find(
        (model) => model.id === modelId
      )
      frozenEffort = resolveFrozenSentEffort({
        reasoning,
        supportedEfforts: entry ? antigravityModelEfforts(entry) : [],
      })
    } else {
      // BYOK/Grok: the runner validates against catalog metadata (same source as the turn).
      const selectedProvider = getProvider(selection.providerId)
      const catalogProviderId = selectedProvider ? catalogProviderForBaseURL(selectedProvider.baseURL) : null
      const meta = await getProviderModelMeta(modelId, catalogProviderId)
      frozenEffort =
        meta?.reasoning === true
          ? resolveFrozenSentEffort({ reasoning, supportedEfforts: meta.reasoningEfforts ?? [] })
          : null
    }
    if (frozenEffort === null) return { ok: false, error: 'no-model' }
    reasoningEffort = frozenEffort
  }
  if (isCursorSubscriptionProvider(selection.providerId)) {
    try {
      const resolved = await getCursorSubscriptionManager(accountId).resolveModelSelection(
        modelId,
        fastMode,
        true,
        reasoningEffort
      )
      getCursorSubscriptionManager(accountId).assertAccountIdentity({
        fingerprint: identityFingerprint ?? null,
        epoch: identityEpoch ?? 0,
      })
      cursorModelSelection = {
        modelId: resolved.modelId,
        params: resolved.params.map((param) => ({
          id: param.id,
          value: param.value,
        })),
      }
    } catch {
      return { ok: false, error: 'no-model' }
    }
  }
  const frozenHarness = harnessFor(providerKindOf(selection.providerId), modelId, {
    ...harnessMetadataOptions(),
    resolvedModelId,
  })
  const failoverRoute = await freezeFailoverRoute(
    {
      providerId: selection.providerId,
      ...(identityFingerprint ? { identityFingerprint } : {}),
      ...(typeof identityEpoch === 'number' ? { identityEpoch } : {}),
    },
    accountPoolProviderId ?? selection.providerId
  )
  return {
    ok: true,
    selection: {
      providerId: selection.providerId,
      modelId,
      // ALWAYS materialize the reasoning axis (including 'off'/default): the loop never rereads live ui_prefs.
      reasoning: reasoning && reasoning !== 'off' ? reasoning : 'off',
      ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
      fastMode,
      ...(cursorModelSelection ? { cursorModelSelection } : {}),
      ...(serviceTier ? { serviceTier } : {}),
      ...(resolvedModelId ? { resolvedModelId } : {}),
      behaviorProfileId: frozenHarness.identity.behaviorProfileId,
      ...(identityFingerprint ? { identityFingerprint } : {}),
      ...(typeof identityEpoch === 'number' ? { identityEpoch } : {}),
      ...(providerFingerprint ? { providerFingerprint } : {}),
      ...(failoverRoute ? { failoverRoute } : {}),
      ...(accountPoolProviderId && failoverRoute ? { accountPoolProviderId } : {}),
    },
  }
}

/**
 * Resolves effective native-runtime effort (Codex/Copilot) with the SAME semantics as the turn.
 * `strict` (frozen selection): reproduce the frozen profile EXACTLY —
 * ok:false for unsupported levels / ultra without known levels, instead of substituting
 * `defaultEffort` (fail-closed). Manual turns remain permissive (default fallback).
 */
export function resolveNativeReasoningEffort(input: {
  requestedEffort: string | undefined
  supportedEfforts: readonly string[]
  defaultEffort: string | undefined
  strict: boolean
}): { ok: true; reasoningEffort?: string; maestrlyUltra: boolean } | { ok: false } {
  const { requestedEffort, supportedEfforts, defaultEffort, strict } = input
  if (!requestedEffort || requestedEffort === 'off') return { ok: true, maestrlyUltra: false }
  if (strict) {
    // Fail-closed: empty list = no evidence (NEVER pass through); unlisted levels and Ultra without levels
    // also fail — reproduce the frozen value exactly (resolveFrozenSentEffort).
    const sent = resolveFrozenSentEffort({ reasoning: requestedEffort, supportedEfforts })
    return sent !== null
      ? { ok: true, reasoningEffort: sent, maestrlyUltra: isMaestrlyUltraEffort(requestedEffort, supportedEfforts) }
      : { ok: false }
  }
  const maestrlyUltra = isMaestrlyUltraEffort(requestedEffort, supportedEfforts)
  if (maestrlyUltra) {
    if (supportedEfforts.length) {
      return { ok: true, reasoningEffort: resolveUltraEffort([...supportedEfforts]), maestrlyUltra }
    }
    return { ok: true, reasoningEffort: defaultEffort, maestrlyUltra }
  }
  if (supportedEfforts.length === 0 || supportedEfforts.includes(requestedEffort)) {
    return { ok: true, reasoningEffort: requestedEffort, maestrlyUltra: false }
  }
  return { ok: true, reasoningEffort: defaultEffort, maestrlyUltra: false }
}

function frozenReasoningIsActive(frozen: FrozenChatSelection): boolean {
  return Boolean(frozen.reasoning && frozen.reasoning !== 'off')
}

/** Compares the frozen effective EFFECT with current capabilities without implicit defaults. */
function frozenEffortMatchesLiveCapabilities(
  frozen: FrozenChatSelection,
  supportedEfforts: readonly string[],
  serializableEfforts?: readonly string[]
): boolean {
  // 'off'/absent sends no override and is reproducible even without metadata.
  if (!frozenReasoningIsActive(frozen)) return true
  if (!frozen.reasoningEffort) return false
  return (
    resolveFrozenSentEffort({
      reasoning: frozen.reasoning!,
      supportedEfforts,
      ...(serializableEfforts ? { serializableEfforts } : {}),
    }) === frozen.reasoningEffort
  )
}

/** Same source as freeze/main for BYOK and Grok: catalog capability metadata. */
async function revalidateGenericFrozenEffort(frozen: FrozenChatSelection): Promise<boolean> {
  if (!frozenReasoningIsActive(frozen)) return true
  try {
    const provider = getProvider(frozen.providerId)
    const catalogProviderId = provider ? catalogProviderForBaseURL(provider.baseURL) : null
    const meta = await getProviderModelMeta(frozen.modelId, catalogProviderId)
    const advertised = meta?.reasoningEfforts ?? []
    const reasoning = resolveChatHarnessMetadata(frozen.providerId, frozen.modelId, {
      ...harnessMetadataOptions(),
      runtimeReasoningEfforts: advertised,
    }).harness.reasoning
    const efforts = reasoning.manifestEfforts ? [...reasoning.effectiveEfforts] : advertised
    return meta?.reasoning === true && frozenEffortMatchesLiveCapabilities(frozen, efforts)
  } catch {
    return false
  }
}

/**
 * Revalidates FROZEN profile identity/availability between rounds.
 * Any fingerprint/epoch change → executor_unavailable (never silently switch model/account).
 * A frozen fallback route applies the same rule to every account in it: one re-logged as another identity ends
 * the execution, while a signed-out account is only skipped. At least one account must still reproduce the frozen
 * profile; the turn's resolver then picks among them by quota.
 */
export async function revalidateFrozenChatSelection(
  frozen: FrozenChatSelection
): Promise<{ ok: true } | { ok: false; error: string }> {
  if (!frozen.failoverRoute || frozen.failoverRoute.length <= 1) return revalidateFrozenAccount(frozen)
  const signedIn: FrozenFailoverAccount[] = []
  for (const account of frozen.failoverRoute) {
    let live: LiveRouteAccountIdentity
    try {
      live = await liveRouteAccountIdentity(account.providerId)
    } catch {
      continue
    }
    if (!live.authenticated) continue
    if (routeAccountIdentityChanged(account, live)) return { ok: false, error: 'executor-unavailable' }
    signedIn.push(account)
  }
  if (signedIn.length === 0) return { ok: false, error: 'no-key' }
  let firstFailure: { ok: false; error: string } | undefined
  for (const account of signedIn) {
    const result = await revalidateFrozenAccount({
      ...frozen,
      providerId: account.providerId,
      identityFingerprint: account.identityFingerprint,
      identityEpoch: account.identityEpoch,
      failoverRoute: undefined,
    })
    if (result.ok) return result
    firstFailure ??= result
  }
  return firstFailure!
}

async function revalidateFrozenAccount(
  frozen: FrozenChatSelection
): Promise<{ ok: true } | { ok: false; error: string }> {
  const behaviorResolution = resolveHarnessContract(providerKindOf(frozen.providerId), frozen.modelId, {
    ...harnessMetadataOptions(),
    resolvedModelId: frozen.resolvedModelId,
    frozen: true,
    frozenBehaviorProfileId: frozen.behaviorProfileId ?? null,
  })
  if (!behaviorResolution.ok) return { ok: false, error: 'executor-unavailable' }
  const accountId = subscriptionAccountId(frozen.providerId)
  if (isCodexSubscriptionProvider(frozen.providerId)) {
    const status = await codexAuthStatus(false, undefined, accountId)
    if (!status.authenticated) return { ok: false, error: 'no-key' }
    if (frozen.identityFingerprint && codexAccountFingerprint(status) !== frozen.identityFingerprint) {
      return { ok: false, error: 'executor-unavailable' }
    }
    // Global epoch applies only to the DEFAULT account; additional slots are not invalidated by default-account
    // login/logout (also guards older freezes that carried the epoch).
    if (!accountId && typeof frozen.identityEpoch === 'number' && frozen.identityEpoch !== codexAccountUpdateEpoch) {
      return { ok: false, error: 'executor-unavailable' }
    }
    if (frozen.serviceTier) {
      try {
        const preferred = await getCodexSubscriptionManager(accountId).preferredServiceTier(frozen.modelId, true)
        const liveServiceTier = frozen.fastMode && preferred ? preferred : 'default'
        if (liveServiceTier !== frozen.serviceTier) return { ok: false, error: 'executor-unavailable' }
      } catch {
        return { ok: false, error: 'executor-unavailable' }
      }
    }
    if (frozenReasoningIsActive(frozen)) {
      try {
        const models = await getCodexSubscriptionManager(accountId).listModels(true)
        const model = models.find((entry) => entry.id === frozen.modelId || entry.model === frozen.modelId)
        if (
          !model ||
          !frozenEffortMatchesLiveCapabilities(
            frozen,
            model.supportedReasoningEfforts.map((option) => option.reasoningEffort)
          )
        ) {
          return { ok: false, error: 'executor-unavailable' }
        }
      } catch {
        return { ok: false, error: 'executor-unavailable' }
      }
    }
    return { ok: true }
  }
  if (isGitHubCopilotSubscriptionProvider(frozen.providerId)) {
    const status = await githubCopilotAuthStatus(false, accountId)
    if (!status.authenticated) return { ok: false, error: 'no-key' }
    const identity = getGitHubCopilotSubscriptionManager(accountId).getAccountIdentity()
    if (!identity.fingerprint) return { ok: false, error: 'no-key' }
    if (frozen.identityFingerprint && identity.fingerprint !== frozen.identityFingerprint) {
      return { ok: false, error: 'executor-unavailable' }
    }
    if (typeof frozen.identityEpoch === 'number' && identity.epoch !== frozen.identityEpoch) {
      return { ok: false, error: 'executor-unavailable' }
    }
    if (frozenReasoningIsActive(frozen)) {
      try {
        const models = await getGitHubCopilotSubscriptionManager(accountId).listModels(true)
        const model = models.find((entry) => entry.id === frozen.modelId)
        if (
          !model ||
          !frozenEffortMatchesLiveCapabilities(
            frozen,
            model.supportedReasoningEfforts ?? [],
            GITHUB_COPILOT_SERIALIZABLE_EFFORTS
          )
        ) {
          return { ok: false, error: 'executor-unavailable' }
        }
      } catch {
        return { ok: false, error: 'executor-unavailable' }
      }
    }
    return { ok: true }
  }
  if (isClaudeSubscriptionProvider(frozen.providerId)) {
    const manager = getClaudeSubscriptionManager(accountId)
    const status = await manager.status({ refresh: false })
    if (!status.authenticated || !status.accountFingerprint) return { ok: false, error: 'no-key' }
    if (frozen.identityFingerprint && status.accountFingerprint !== frozen.identityFingerprint) {
      return { ok: false, error: 'executor-unavailable' }
    }
    if (typeof frozen.identityEpoch === 'number' && status.accountEpoch !== frozen.identityEpoch) {
      return { ok: false, error: 'executor-unavailable' }
    }
    if (frozen.resolvedModelId) {
      try {
        const liveResolvedModelId = await manager.resolveModelId(frozen.modelId, undefined, true)
        if (liveResolvedModelId !== frozen.resolvedModelId) return { ok: false, error: 'executor-unavailable' }
      } catch {
        return { ok: false, error: 'executor-unavailable' }
      }
    }
    if (frozenReasoningIsActive(frozen) || frozen.fastMode) {
      try {
        const models = await manager.listModels(undefined, true)
        const model = models.find((entry) => entry.value === frozen.modelId || entry.resolvedModel === frozen.modelId)
        if (!model) return { ok: false, error: 'executor-unavailable' }
        const axes = claudeRuntimeAxes(
          'review-loop-revalidation',
          model,
          frozen.reasoning ?? 'off',
          frozen.fastMode,
          true
        )
        if (!axes.frozenReproducible || axes.reasoningEffort !== frozen.reasoningEffort) {
          return { ok: false, error: 'executor-unavailable' }
        }
      } catch {
        return { ok: false, error: 'executor-unavailable' }
      }
    }
    return { ok: true }
  }
  if (isCursorSubscriptionProvider(frozen.providerId)) {
    if (cursorAuth.busy(accountId)) return { ok: false, error: 'executor-unavailable' }
    const status = await cursorAuthStatus(true, accountId)
    if (!status.authenticated) return { ok: false, error: 'no-key' }
    const manager = getCursorSubscriptionManager(accountId)
    const identity = manager.getAccountIdentity()
    if (!identity.fingerprint) return { ok: false, error: 'no-key' }
    if (frozen.identityFingerprint && identity.fingerprint !== frozen.identityFingerprint) {
      return { ok: false, error: 'executor-unavailable' }
    }
    if (typeof frozen.identityEpoch === 'number' && identity.epoch !== frozen.identityEpoch) {
      return { ok: false, error: 'executor-unavailable' }
    }
    if (!frozen.cursorModelSelection) return { ok: false, error: 'executor-unavailable' }
    if (frozen.cursorModelSelection) {
      try {
        const liveSelection = await manager.resolveModelSelection(
          frozen.modelId,
          frozen.fastMode,
          true,
          frozen.reasoningEffort
        )
        manager.assertAccountIdentity(identity)
        if (!cursorModelSelectionsEqual(liveSelection, frozen.cursorModelSelection)) {
          return { ok: false, error: 'executor-unavailable' }
        }
      } catch {
        return { ok: false, error: 'executor-unavailable' }
      }
    }
    return { ok: true }
  }
  if (isAntigravitySubscriptionProvider(frozen.providerId)) {
    if (antigravityAuth.busy(accountId)) return { ok: false, error: 'executor-unavailable' }
    const manager = getAntigravitySubscriptionManager(accountId)
    const identity = manager.getAccountIdentity()
    if (!identity.fingerprint) return { ok: false, error: 'no-key' }
    if (frozen.identityFingerprint && identity.fingerprint !== frozen.identityFingerprint) {
      return { ok: false, error: 'executor-unavailable' }
    }
    if (typeof frozen.identityEpoch === 'number' && identity.epoch !== frozen.identityEpoch) {
      return { ok: false, error: 'executor-unavailable' }
    }
    try {
      const entry = (await manager.listModels(true)).find((model) => model.id === frozen.modelId)
      if (!entry) return { ok: false, error: 'executor-unavailable' }
      if (
        frozenReasoningIsActive(frozen) &&
        !frozenEffortMatchesLiveCapabilities(frozen, antigravityModelEfforts(entry))
      ) {
        return { ok: false, error: 'executor-unavailable' }
      }
    } catch {
      return { ok: false, error: 'executor-unavailable' }
    }
    return { ok: true }
  }
  if (isGrokSubscriptionProvider(frozen.providerId)) {
    const manager = getGrokSubscriptionManager(accountId)
    const identity = manager.getAccountIdentity()
    if (!identity.fingerprint) return { ok: false, error: 'no-key' }
    if (frozen.identityFingerprint && identity.fingerprint !== frozen.identityFingerprint) {
      return { ok: false, error: 'executor-unavailable' }
    }
    if (typeof frozen.identityEpoch === 'number' && identity.epoch !== frozen.identityEpoch) {
      return { ok: false, error: 'executor-unavailable' }
    }
    if (frozen.providerFingerprint) {
      try {
        if (manager.resolveRuntimeCredential().fingerprint !== frozen.providerFingerprint) {
          return { ok: false, error: 'executor-unavailable' }
        }
      } catch {
        return { ok: false, error: 'no-key' }
      }
    }
    if (!(await revalidateGenericFrozenEffort(frozen))) {
      return { ok: false, error: 'executor-unavailable' }
    }
    return { ok: true }
  }
  if (!hasApiKey(frozen.providerId)) return { ok: false, error: 'no-key' }
  if (frozen.providerFingerprint) {
    try {
      const current = resolveChatModel(frozen.providerId, frozen.modelId, { metadataOnly: true })
      if (current.providerFingerprint !== frozen.providerFingerprint) {
        return { ok: false, error: 'executor-unavailable' }
      }
    } catch {
      return { ok: false, error: 'executor-unavailable' }
    }
  }
  if (!(await revalidateGenericFrozenEffort(frozen))) {
    return { ok: false, error: 'executor-unavailable' }
  }
  return { ok: true }
}

// ----------------------------------------------------------------------------
// Code and plan reviews: parallel read-only reviewers and a verifier, followed live (see ./review).
// ----------------------------------------------------------------------------

/** Reviewers read and search the checkout; everything else, including paths outside it, is denied. */
const REVIEWER_RULESET: Ruleset = [
  { action: '*', resource: '*', effect: 'deny' },
  { action: 'read', resource: '*', effect: 'allow' },
  { action: 'grep', resource: '*', effect: 'allow' },
  { action: 'glob', resource: '*', effect: 'allow' },
  { action: 'read', resource: '*.env', effect: 'deny' },
  { action: 'read', resource: '*.env.*', effect: 'deny' },
  { action: 'read', resource: '*.env.example', effect: 'allow' },
]

let reviewService: ReviewService | null = null
let reviewerBroker: PermissionBroker | null = null

/** The conversation's own model, effort and Fast setting; without a usable one, the default. */
function conversationReviewSelection(conversationId: string): ReviewModelChoice | null {
  const prefs = getConvUiPrefs(conversationId).chat
  const chosen =
    prefs?.providerId && getProvider(prefs.providerId)
      ? { providerId: prefs.providerId, modelId: prefs.modelId ?? '' }
      : inheritedSelection()
  if (!chosen?.providerId || !chosen.modelId) return null
  return { ...chosen, reasoning: prefs?.reasoning || 'off', fastMode: prefs?.fastMode === true }
}

const REVIEWER_PREFERENCE_KEY = 'chat.review.reviewer'

function readReviewerPreference(): ReviewerPreference | null {
  try {
    return parseReviewerPreference(JSON.parse(getAppSetting(REVIEWER_PREFERENCE_KEY) ?? 'null'))
  } catch {
    return null
  }
}

function reviewerOptions(conversationId: string): ReviewReviewerOptions {
  const conversation = conversationReviewSelection(conversationId)
  const providerName = conversation ? getProvider(conversation.providerId)?.name : undefined
  return {
    conversation: conversation ? { ...conversation, ...(providerName ? { providerName } : {}) } : null,
    last: readReviewerPreference(),
  }
}

/** A started review remembers its reviewer, so the next review offers the same one first. */
async function startReview(conversationId: unknown, input: unknown) {
  const result = await reviews().start(conversationId, input)
  if (result.ok) {
    // start() only succeeds with a valid reviewer, or without one.
    const reviewer = parseReviewModelChoice((input as { reviewer?: unknown }).reviewer)
    const preference: ReviewerPreference = reviewer ? { kind: 'model', ...reviewer } : { kind: 'conversation' }
    try {
      setAppSetting(REVIEWER_PREFERENCE_KEY, JSON.stringify(preference))
    } catch {
      // The review already runs; failing to remember the choice only affects the next review.
    }
  }
  return result
}

/** A review or a check of its fixes holds the conversation: no turn starts and no plan is decided there. */
export function isConversationUnderReview(conversationId: string): boolean {
  return !!reviewService?.lockFor(conversationId)
}

function reviews(): ReviewService {
  if (reviewService) return reviewService
  reviewService = createReviewService({
    getConversation: (conversationId) => {
      const conversation = getConversation(conversationId)
      return conversation
        ? {
            id: conversation.id,
            cwd: conversation.cwd,
            projectId: conversation.scope === 'standalone' ? null : conversation.workspaceId,
            archived: conversation.archived !== 0,
          }
        : null
    },
    isBusy: (conversationId) => active.has(conversationId) || pendingConversationOperations.has(conversationId),
    pendingPlan: (conversationId) => {
      const pending = getPendingPlan(conversationId)
      return pending ? { plan: pending.plan, version: pending.version } : null
    },
    selection: conversationReviewSelection,
    reviewerOptions,
    resolveProfile: (selection, { chosen }) =>
      resolveParentSubagentExecutionProfile({
        agent: REVIEWER_AGENT,
        parent: {
          providerId: selection.providerId,
          modelId: selection.modelId,
          effort: selection.reasoning ?? 'off',
          ...(chosen ? { fastMode: selection.fastMode } : {}),
        },
        parentFastMode: selection.fastMode,
      }),
    conversationContext: (conversationId) => JSON.stringify(conversationBrief(conversationId)),
    locale: () => getLocale(),
    runReviewer: async ({ conversation, profile, task, tools, signal, recorder }) => {
      reviewerBroker ??= new PermissionBroker({ rulesetFor: () => REVIEWER_RULESET })
      const run = await executeSubagent({
        conversationId: conversation.id,
        projectId: conversation.projectId,
        cwd: conversation.cwd,
        parentMessageId: randomUUID(),
        parentMessageOwnership: { kind: 'host-managed', cleanup: 'delete' },
        mode: 'ask',
        permMode: 'full',
        profile,
        definition: REVIEWER_AGENT,
        agentName: REVIEWER_AGENT.name,
        task,
        readOnly: true,
        tools,
        broker: reviewerBroker,
        questionBroker: getQuestionBroker(),
        signal,
        sessionRecorder: recorder,
      })
      return {
        text: run.text,
        ...(run.error ? { error: run.error } : {}),
        ...(run.usage ? { usage: run.usage } : {}),
        ...(run.runtimeEstimatedCostUsd !== undefined ? { runtimeEstimatedCostUsd: run.runtimeEstimatedCostUsd } : {}),
      }
    },
    persistReport: ({ conversationId, report, spend }) => persistReviewReport(conversationId, report, spend),
    getReport: (conversationId, messageId) => getChatMessage(conversationId, messageId)?.review ?? null,
    updateReport: updateReviewReport,
    persistSpend: ({ conversationId, spend, model }) => persistReviewSpend(conversationId, spend, model),
    // The chat view lives in the main renderer; the Plan tab is a separate one (a drawer panel or floating window).
    onChange: (info: ReviewJobInfo) =>
      sendToConversation(info.conversationId, 'chat:review:changed', info, { panel: 'plan' }),
  })
  return reviewService
}

function reviewUsage(spend: ReviewSpend) {
  const { usage, runtimeEstimatedCostUsd } = spend
  const hasUsage = usage.input > 0 || usage.output > 0 || usage.cacheRead > 0 || usage.cacheCreate > 0
  if (!hasUsage && runtimeEstimatedCostUsd <= 0) return undefined
  return {
    usageVersion: 2 as const,
    input: usage.input,
    output: usage.output,
    ...(usage.cacheRead ? { cachedInput: usage.cacheRead } : {}),
    ...(usage.cacheCreate ? { cacheCreate: usage.cacheCreate } : {}),
    billingOnly: true,
    ...(runtimeEstimatedCostUsd > 0 ? { runtimeEstimatedCostUsd } : {}),
  }
}

function reviewReportParts(messageId: string, report: ChatReviewReport): MessagePart[] {
  return [{ type: 'text', id: `${messageId}:text`, text: reviewReportMarkdown(report, tFor(getLocale(), 'prompts')) }]
}

/** Stores a review receipt as its own message, outside the model's context. */
function persistReviewReport(conversationId: string, report: ChatReviewReport, spend: ReviewSpend): string {
  const messageId = `review:${report.reviewId}`
  const usage = reviewUsage(spend)
  upsertChatMessage({
    id: messageId,
    conversationId,
    role: 'assistant',
    parts: reviewReportParts(messageId, report),
    source: 'maestrly-review',
    executionScope: { kind: 'review-report', reviewId: report.reviewId },
    review: report,
    mode: 'ask',
    ...(report.model ? { model: { providerId: report.model.providerId, modelId: report.model.modelId } } : {}),
    ...(usage ? { usage } : {}),
    createdAt: Date.now(),
  })
  invalidateUnifiedUsageCache()
  return messageId
}

/** Rewrites a stored receipt in place: its usage, position and creation time stay. */
function updateReviewReport(conversationId: string, messageId: string, report: ChatReviewReport): void {
  const message = getChatMessage(conversationId, messageId)
  if (!message?.review) return
  upsertChatMessage({ ...message, parts: reviewReportParts(messageId, report), review: report })
}

/** Receipts whose report just reached the model with the person's message. */
function markReviewReportsDelivered(conversationId: string, messages: readonly StoredChatMessage[]): void {
  const deliveredAt = Date.now()
  for (const message of messages) {
    if (!message.review?.handoff) continue
    try {
      updateReviewReport(conversationId, message.id, {
        ...message.review,
        handoff: { ...message.review.handoff, deliveredAt },
      })
    } catch {
      // A receipt that cannot be marked would be attached once more, never lost.
    }
  }
}

/** Bills a review that ended without a receipt, or a check of its fixes, on a hidden message. */
function persistReviewSpend(conversationId: string, spend: ReviewSpend, model?: ReviewModelInfo): void {
  const usage = reviewUsage(spend)
  if (!usage || !getConversation(conversationId)) return
  const messageId = `review-usage:${randomUUID()}`
  upsertChatMessage({
    id: messageId,
    conversationId,
    role: 'assistant',
    parts: [],
    mode: 'ask',
    ...(model ? { model: { providerId: model.providerId, modelId: model.modelId } } : {}),
    usage,
    internal: true,
    executionScope: { kind: 'host', executionId: messageId },
    createdAt: Date.now(),
  })
  invalidateUnifiedUsageCache()
}

/** Registers all `chat:*` channels. Called from `registerIpc()` in index.ts. */
let cursorCleanupPromise: Promise<void> | null = null

/** Whether a pool account is signed in by its cached status; null when this session has not read it yet. */
function cachedPoolAccountSignIn(providerId: string): boolean | null {
  const accountId = subscriptionAccountId(providerId)
  if (isClaudeSubscriptionProvider(providerId)) {
    const status = getClaudeSubscriptionManager(accountId).getStatusSnapshot()
    return status ? toClaudeAuthStatus(status, accountId).authenticated : null
  }
  const status = getCodexSubscriptionManager(accountId).getStatusSnapshot()
  return status ? toCodexAuthStatus(status, accountId).authenticated : null
}

async function readPoolAccountSignIn(providerId: string): Promise<boolean> {
  const accountId = subscriptionAccountId(providerId)
  return isClaudeSubscriptionProvider(providerId)
    ? toClaudeAuthStatus(await getClaudeSubscriptionManager(accountId).status(), accountId).authenticated
    : toCodexAuthStatus(await getCodexSubscriptionManager(accountId).getStatus(), accountId).authenticated
}

function advanceAccountPool(providerId: string, read: ReadonlyMap<string, boolean>): void {
  const router = getSubscriptionFailoverRouter()
  const moved = advanceAccountPoolsAfterExhaustion(providerId, {
    isAdmissible: (id) => router.isAdmissible(id),
    nextProbeAt: (id) => router.getHealth(id).exhaustion?.nextProbeAt ?? 0,
    isSignedIn: (id) => read.get(id) ?? cachedPoolAccountSignIn(id) ?? false,
  })
  if (moved) sendToMainRenderers('models:catalog-changed')
}

let accountPoolAdvanceInstalled = false
/**
 * Drain: when the active account runs out, its pool moves on and stays there; the pickers relabel. Any member
 * running out also changes what the pool settings show.
 */
function installAccountPoolAdvance(): void {
  if (accountPoolAdvanceInstalled) return
  accountPoolAdvanceInstalled = true
  try {
    migrateFailoverRoutesToAccountPools()
  } catch (error) {
    console.warn('[subscription-failover] moving failover routes into account pools failed:', error)
  }
  onSubscriptionAccountExhausted((providerId) => {
    if (isAccountPoolMember(providerId)) sendToMainRenderers('models:catalog-changed')
    // An account not read yet this session would count as signed out and be passed over: read it first.
    const unread = accountPoolSuccessors(providerId).filter((id) => cachedPoolAccountSignIn(id) === null)
    if (unread.length === 0) return advanceAccountPool(providerId, new Map())
    void Promise.all(unread.map(async (id) => [id, await readPoolAccountSignIn(id).catch(() => false)] as const)).then(
      (entries) => advanceAccountPool(providerId, new Map(entries))
    )
  })
}

export function registerChatIpc(deps: ChatIpcDeps): void {
  installAccountPoolAdvance()
  if (!cursorCleanupPromise) {
    const cleanup = drainCursorAgentCleanup().catch((error) => {
      console.warn('[cursor-subscription] pending cleanup failed:', cursorSdkErrorMessage(error))
    })
    cursorCleanupPromise = cleanup
    void cleanup.finally(() => {
      if (cursorCleanupPromise === cleanup) cursorCleanupPromise = null
    })
  }
  savedDeps = deps
  markInterruptedSubagentSessions()
  if (!subagentSessionUnsubscribe) {
    subagentSessionUnsubscribe = onSubagentSessionChanged((event) => {
      for (const wc of chatSubscribersOf(event.conversationId)) {
        if (!wc.isDestroyed()) wc.send(`chat:subagent-session:${event.conversationId}`, event)
      }
    })
  }
  registerPerformanceCache('tool-images', () => ({
    id: 'tool-images',
    kind: 'binary-image-lru',
    oldestAgeMs: null,
    entries: getEphemeralToolImageCacheSnapshot().entries,
    // Payloads live on disk under `chat-tool-images`, not in RAM.
    bytes: 0,
  }))
  registerPerformanceCache('tool-media', () => ({
    id: 'tool-media',
    kind: 'binary-media-lru',
    oldestAgeMs: null,
    ...getEphemeralToolMediaCacheSnapshot(),
  }))
  getBroker() // Ensure broker + wiring.
  registerSubagentProfileIpc(deps)
  registerPoolRoutingIpc({ handle: deps.handle ?? deps.mhandle, mhandle: deps.mhandle })
  registerMaestroIpc(deps, { getGlobalOrchestratorProfile: getGlobalMaestroOrchestratorProfile })
  deps.mhandle('chat:maestro:convert-to-standard', (_event, conversationId: unknown) =>
    typeof conversationId === 'string'
      ? convertMaestroConversationToStandard(conversationId)
      : ({ ok: false, error: 'invalid-conversation' } satisfies MaestroToStandardResult)
  )
  deps.mhandle('chat:standard:convert-to-maestro', (_event, conversationId: unknown) =>
    typeof conversationId === 'string'
      ? convertStandardConversationToMaestro(conversationId)
      : ({ ok: false, error: 'invalid-conversation' } satisfies StandardToMaestroResult)
  )
  registerMaestroConfiguratorIpc(deps)
  registerSubscriptionUsageIpc(deps)
  if (!codexAccountUpdatedUnsubscribe) {
    const manager = getCodexSubscriptionManager()
    const subscribe = (manager as Partial<Pick<typeof manager, 'onAccountUpdated'>>).onAccountUpdated
    if (typeof subscribe === 'function') {
      codexAccountUpdatedUnsubscribe = subscribe.call(manager, handleExternalCodexAccountUpdated)
    }
  }
  if (!githubCopilotAuthUpdatedUnsubscribe) {
    githubCopilotAuthUpdatedUnsubscribe =
      getGitHubCopilotSubscriptionManager().onAuthUpdated(handleGitHubCopilotAuthUpdated)
  }
  if (!claudeAuthenticationRequiredUnsubscribe) {
    const manager = getClaudeSubscriptionManager()
    const subscribe = (manager as Partial<Pick<typeof manager, 'onAuthenticationRequired'>>).onAuthenticationRequired
    if (typeof subscribe === 'function') {
      claudeAuthenticationRequiredUnsubscribe = subscribe.call(manager, handleClaudeAuthenticationRequired)
    }
  }
  if (!grokAuthUpdatedUnsubscribe) {
    grokAuthUpdatedUnsubscribe = getGrokSubscriptionManager().onAuthUpdated(handleGrokAuthUpdated)
  }
  // Boot: isolated internal executions without a terminal outcome → interrupted (crash/restart).
  // Do not resume loops automatically; preserve usage; leave main bindings untouched.
  try {
    reconcileInterruptedExecutionMessages()
  } catch {
    // Best-effort: an old DB / partial schema must not prevent chat startup.
  }
  // Boot: ordinary turns the process died in the middle of → their open tools (subagent cards included) end aborted.
  try {
    const interrupted = listInterruptedTurnAssistantMessages()
    reconcileInterruptedTurnMessages()
    // One that died backstage would otherwise only show its error there.
    for (const message of interrupted) {
      if (!isBackstageMessage(message)) continue
      postPersonNote(message.conversationId, {
        turnMessageId: message.id,
        text: tFor(getLocale(), 'prompts')('maestroBackstage.turnFailed'),
        error: 'process-interrupted',
        errorCode: 'process-interrupted',
      })
    }
  } catch {
    // Best-effort, as above.
  }

  // The live stream is opt-in per renderer and conversation. Counts stay in MAIN to support multiple
  // consumers in one WebContents; cleanup on `destroyed` prevents orphan subscriptions.
  deps.mon('chat:subscribe', (event, conversationId: string) => {
    if (typeof conversationId !== 'string' || !conversationId) return
    subscribeChatStream(event.sender, conversationId)
  })
  deps.mon('chat:unsubscribe', (event, conversationId: string) => {
    if (typeof conversationId !== 'string' || !conversationId) return
    unsubscribeChatStream(event.sender, conversationId)
  })

  deps.mhandle('chat:config', () => buildConfig())
  deps.mhandle('chat:memory:set', (_event, value: unknown) => setMemorySettings(value))
  deps.mhandle('chat:background-compaction:set', (_event, config: BackgroundCompactionConfig) =>
    isBotMode() ? Promise.resolve({ ok: false, error: 'managed-by-owner' }) : setBackgroundCompactionConfig(config)
  )
  deps.mhandle('chat:background-compaction:retry', (_event, conversationId: string) =>
    typeof conversationId === 'string' && conversationId
      ? retryBackgroundCompaction(conversationId)
      : Promise.resolve({ ok: false, error: 'invalid-input' })
  )
  deps.mhandle(
    'chat:codex-subscription:status',
    async (_event, payload?: { refresh?: boolean; accountId?: string | null }) => {
      const accountId = normalizeAccountId(payload?.accountId)
      if (!validSubscriptionAccountId('codex-subscription', accountId)) {
        return { state: 'unavailable', authenticated: false, accountId } satisfies CodexSubscriptionAuthStatus
      }
      const status = await codexAuthStatus(
        { force: payload?.refresh === true, refreshToken: false },
        undefined,
        accountId
      )
      return accountId ? { ...status, accountId } : status
    }
  )
  deps.mhandle('chat:codex-subscription:login', async (_event, payload?: { accountId?: string | null }) => {
    const accountId = normalizeAccountId(payload?.accountId)
    if (accountId && !validSubscriptionAccountId('codex-subscription', accountId)) {
      return { ok: false, error: 'unknown-account' }
    }
    if (accountId) return loginCodexSubscriptionAccount(accountId)
    try {
      await ensurePackagedProviderAsset('codex-runtime')
      // Do not run identity reconciliation from this preflight: it is a read-only guard against resetting an
      // already-authenticated account, not a new authoritative admission/status cycle.
      const recovered = toCodexAuthStatus(
        await getCodexSubscriptionManager().getStatus({ force: true, refreshToken: false })
      )
      if (recovered.authenticated || recovered.state === 'signed-in') {
        broadcastCodexAuth(recovered)
        return { ok: true, status: recovered }
      }
      if (recovered.state !== 'signed-out') {
        broadcastCodexAuth(recovered)
        return { ok: false, error: recovered.error || 'ChatGPT account is unavailable.', status: recovered }
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const failedStatus: CodexSubscriptionAuthStatus = { state: 'error', authenticated: false, error: message }
      broadcastCodexAuth(failedStatus)
      return { ok: false, error: message, status: failedStatus }
    }
    codexAccountUpdateEpoch += 1
    const loginGeneration = ++codexLoginGeneration
    codexLoginPending = true
    codexIdentityTransitionPending = true
    const status: CodexSubscriptionAuthStatus = { state: 'signing-in', authenticated: false }
    broadcastCodexAuth(status)
    try {
      // Identity boundary: stop old turns and delete threads/bindings BEFORE starting another OAuth flow.
      await resetCodexAccountThreads()
      const manager = getCodexSubscriptionManager()
      const attempt = await manager.startLogin()
      codexIdentityTransitionPending = false
      void manager
        .waitForLogin(attempt.loginId)
        .then(async (completion) => {
          if (loginGeneration !== codexLoginGeneration) return
          codexIdentityTransitionPending = true
          if (!completion.success) {
            // DEFAULT ACCOUNT boundary: without this scope, additional slots' threads would also be deleted.
            await deleteAllManagedCodexThreads({ accountId: null })
            codexLoginPending = false
            codexIdentityTransitionPending = false
            broadcastCodexAuth({
              state: 'error',
              authenticated: false,
              error: completion.error || 'ChatGPT login failed.',
            })
            return
          }
          // Guard against an old turn completing at the shutdown timeout boundary.
          await resetCodexAccountThreads()
          codexLoginPending = false
          const authenticatedStatus = await codexAuthStatus({ force: true, refreshToken: false })
          codexIdentityTransitionPending = false
          broadcastCodexAuth(authenticatedStatus)
        })
        .catch(async (error) => {
          if (loginGeneration !== codexLoginGeneration) return
          codexIdentityTransitionPending = true
          await deleteAllManagedCodexThreads({ accountId: null })
          codexLoginPending = false
          codexIdentityTransitionPending = false
          broadcastCodexAuth({
            state: 'error',
            authenticated: false,
            error: error instanceof Error ? error.message : String(error),
          })
        })
      return { ok: true, authUrl: attempt.authUrl ?? undefined, status }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const failedStatus: CodexSubscriptionAuthStatus = {
        state: 'error',
        authenticated: false,
        error: message,
      }
      if (loginGeneration === codexLoginGeneration) {
        codexLoginPending = false
        codexIdentityTransitionPending = false
        broadcastCodexAuth(failedStatus)
      }
      return { ok: false, error: message, status: failedStatus }
    }
  })
  deps.mhandle('chat:codex-subscription:logout', async (_event, payload?: { accountId?: string | null }) => {
    const accountId = normalizeAccountId(payload?.accountId)
    if (accountId && !validSubscriptionAccountId('codex-subscription', accountId)) {
      return { ok: false, error: 'unknown-account' }
    }
    if (accountId) return logoutCodexSubscriptionAccount(accountId)
    codexAccountUpdateEpoch += 1
    codexLoginGeneration += 1
    codexLoginPending = false
    codexIdentityTransitionPending = true
    try {
      await resetCodexAccountThreads()
      try {
        await getCodexSubscriptionManager().logout()
      } finally {
        // Even if the logout RPC fails, no local binding for the previous identity may survive.
        // Scope = default account: its logout must not delete additional slots' context.
        await deleteAllManagedCodexThreads({ accountId: null })
      }
      const status = await codexAuthStatus({ force: true, refreshToken: false })
      codexIdentityTransitionPending = false
      broadcastCodexAuth(status)
      return { ok: true, status }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    } finally {
      codexIdentityTransitionPending = false
    }
  })
  deps.mhandle(
    'chat:github-copilot-subscription:status',
    async (_event, payload?: { refresh?: boolean; accountId?: string | null }) => {
      const accountId = normalizeAccountId(payload?.accountId)
      if (!validSubscriptionAccountId('github-copilot-subscription', accountId)) {
        return { state: 'unavailable', authenticated: false, accountId } satisfies ChatSubscriptionAuthStatus
      }
      const status = await githubCopilotAuthStatus(payload?.refresh === true, accountId)
      if (!accountId && status.authenticated) await retryManagedGitHubCopilotSessionCleanup().catch(() => undefined)
      return accountId ? { ...status, accountId } : status
    }
  )
  deps.mhandle('chat:github-copilot-subscription:login', async (_event, payload?: { accountId?: string | null }) => {
    const accountId = normalizeAccountId(payload?.accountId)
    if (accountId && !validSubscriptionAccountId('github-copilot-subscription', accountId)) {
      return { ok: false, error: 'unknown-account' }
    }
    if (accountId) return loginGitHubCopilotSubscriptionAccount(accountId)
    if (githubCopilotLoginPending || githubCopilotIdentityTransitionPromise)
      return { ok: false, error: 'GitHub Copilot account transition is still in progress.' }
    const blocked = githubCopilotLoginBlocked(getGitHubCopilotSubscriptionManager(), null)
    if (blocked) return blocked
    try {
      await ensurePackagedProviderAsset('github-copilot-runtime')
      const recovered = await githubCopilotAuthStatus(true)
      if (recovered.authenticated || recovered.state === 'signed-in') {
        broadcastGitHubCopilotAuth(recovered)
        return { ok: true, status: recovered }
      }
      if (recovered.state !== 'signed-out') {
        broadcastGitHubCopilotAuth(recovered)
        return { ok: false, error: recovered.error || 'GitHub Copilot account is unavailable.', status: recovered }
      }
    } catch (error) {
      const failedStatus: ChatSubscriptionAuthStatus = {
        state: 'error',
        authenticated: false,
        error: githubCopilotErrorMessage(error),
      }
      broadcastGitHubCopilotAuth(failedStatus)
      return { ok: false, error: failedStatus.error, status: failedStatus }
    }
    const generation = ++githubCopilotAuthGeneration
    githubCopilotLoginPending = true
    const signingIn: ChatSubscriptionAuthStatus = { state: 'signing-in', authenticated: false }
    broadcastGitHubCopilotAuth(signingIn)
    const manager = getGitHubCopilotSubscriptionManager()
    let attempt: Awaited<ReturnType<typeof manager.startLogin>> | undefined
    // Assign the barrier before the first await so no send/compact/second login can enter on the old identity.
    const transition = Promise.resolve().then(async () => {
      await resetGitHubCopilotAccountSessions()
      // API deletion is best-effort and bounded; the app-owned home is the local privacy boundary.
      await manager.resetLocalData()
      if (generation !== githubCopilotAuthGeneration) throw new Error('GitHub Copilot login was superseded')
      attempt = await manager.startLogin()
    })
    githubCopilotIdentityTransitionPromise = transition
    try {
      await transition
      if (!attempt || generation !== githubCopilotAuthGeneration) {
        throw new Error('GitHub Copilot login was superseded')
      }
      const loginAttempt = attempt
      void manager
        .waitForLogin(loginAttempt.loginId)
        .then(async (completion) => {
          if (generation !== githubCopilotAuthGeneration) return
          if (!completion.success) {
            githubCopilotLoginPending = false
            broadcastGitHubCopilotAuth({
              state: 'error',
              authenticated: false,
              error: completion.error?.message ?? 'GitHub Copilot login failed.',
            })
            return
          }
          // The OAuth completion changed the manager identity. Keep a fresh barrier while the status snapshot is
          // reconciled; `loginPending` can drop only after that barrier is already visible to admission paths.
          const finalization = Promise.resolve().then(async () => {
            if (generation !== githubCopilotAuthGeneration) return
            githubCopilotLoginPending = false
            const status = await githubCopilotAuthStatus(true)
            if (generation === githubCopilotAuthGeneration) broadcastGitHubCopilotAuth(status)
          })
          githubCopilotIdentityTransitionPromise = finalization
          try {
            await finalization
          } finally {
            if (githubCopilotIdentityTransitionPromise === finalization) {
              githubCopilotIdentityTransitionPromise = null
            }
          }
        })
        .catch((error) => {
          if (generation !== githubCopilotAuthGeneration) return
          githubCopilotLoginPending = false
          broadcastGitHubCopilotAuth({
            state: 'error',
            authenticated: false,
            error: githubCopilotErrorMessage(error),
          })
        })
      return {
        ok: true,
        verificationUrl: loginAttempt.verificationUriComplete ?? loginAttempt.verificationUri,
        userCode: loginAttempt.userCode,
        status: signingIn,
      }
    } catch (error) {
      if (generation === githubCopilotAuthGeneration) githubCopilotLoginPending = false
      const failedStatus: ChatSubscriptionAuthStatus = {
        state: 'error',
        authenticated: false,
        error: githubCopilotErrorMessage(error),
      }
      if (generation === githubCopilotAuthGeneration) broadcastGitHubCopilotAuth(failedStatus)
      return { ok: false, error: failedStatus.error, status: failedStatus }
    } finally {
      if (githubCopilotIdentityTransitionPromise === transition) githubCopilotIdentityTransitionPromise = null
    }
  })
  deps.mhandle('chat:github-copilot-subscription:logout', async (_event, payload?: { accountId?: string | null }) => {
    const accountId = normalizeAccountId(payload?.accountId)
    if (accountId && !validSubscriptionAccountId('github-copilot-subscription', accountId)) {
      return { ok: false, error: 'unknown-account' }
    }
    if (accountId) return logoutGitHubCopilotSubscriptionAccount(accountId)
    if (githubCopilotIdentityTransitionPromise) {
      return { ok: false, error: 'GitHub Copilot account transition is still in progress.' }
    }
    const generation = ++githubCopilotAuthGeneration
    githubCopilotLoginPending = false
    const manager = getGitHubCopilotSubscriptionManager()
    let status: ChatSubscriptionAuthStatus | undefined
    // Also cancels a pending Device Flow: its older generation can no longer mutate the service state.
    const transition = Promise.resolve().then(async () => {
      // Hard-delete must happen while the old token still exists.
      await resetGitHubCopilotAccountSessions()
      await manager.resetLocalData()
      status = await githubCopilotAuthStatus(true)
      if (generation === githubCopilotAuthGeneration) broadcastGitHubCopilotAuth(status)
    })
    githubCopilotIdentityTransitionPromise = transition
    try {
      await transition
      if (!status) throw new Error('GitHub Copilot logout did not produce an authentication status')
      return { ok: true, status }
    } catch (error) {
      return { ok: false, error: githubCopilotErrorMessage(error) }
    } finally {
      if (githubCopilotIdentityTransitionPromise === transition) githubCopilotIdentityTransitionPromise = null
    }
  })
  deps.mhandle(
    'chat:claude-subscription:status',
    async (_event, payload?: { refresh?: boolean; accountId?: string | null }) => {
      const accountId = normalizeAccountId(payload?.accountId)
      if (!validSubscriptionAccountId('claude-subscription', accountId)) {
        return { state: 'unavailable', authenticated: false, accountId } satisfies ChatSubscriptionAuthStatus
      }
      const refresh = payload?.refresh === true
      const previous = refresh ? claudeAuthSnapshot(accountId) : null
      const status = await claudeAuthStatus(refresh, accountId)
      if (!accountId && status.authenticated) await retryManagedClaudeSessionCleanupOnce().catch(() => undefined)
      const answer = accountId ? { ...status, accountId } : status
      // "Check again" found Claude Code installed (or gone): every window's model lists follow, without a restart.
      if (previous && !sameSubscriptionAuthStatus(previous, status)) broadcastClaudeAuth(answer)
      return answer
    }
  )
  deps.mhandle('chat:claude-subscription:login', async (_event, payload?: { accountId?: string | null }) => {
    const accountId = normalizeAccountId(payload?.accountId)
    if (accountId && !validSubscriptionAccountId('claude-subscription', accountId)) {
      return { ok: false, error: 'unknown-account' }
    }
    if (accountId) return loginClaudeSubscriptionAccount(accountId)
    if (claudeLoginPending || claudeIdentityTransitionPromise) {
      return { ok: false, error: 'Claude account transition is still in progress.' }
    }
    const generation = ++claudeAuthGeneration
    claudeLoginPending = true
    const signingIn: ChatSubscriptionAuthStatus = { state: 'signing-in', authenticated: false }
    broadcastClaudeAuth(signingIn)
    const { started, transition } = runClaudeDesktopLogin(
      subscriptionProviderIdFor('claude-subscription', null),
      getClaudeSubscriptionManager(),
      () => resetClaudeAccountSessions(),
      async (completion) => {
        if (generation !== claudeAuthGeneration) return
        if (!completion.ok || !completion.status.authenticated) {
          claudeLoginPending = false
          const failed: ChatSubscriptionAuthStatus = {
            state: completion.status.available ? 'error' : 'unavailable',
            authenticated: false,
            error: completion.error ?? completion.status.error ?? 'Claude login did not complete.',
          }
          broadcastClaudeAuth(failed)
          return
        }
        // Scope = default account: its login must not delete additional slots' sessions.
        await deleteAllManagedClaudeSessions(undefined, { accountId: null })
        lastClaudeAccountFingerprint = completion.status.accountFingerprint
        claudeLoginPending = false
        broadcastClaudeAuth(toClaudeAuthStatus(completion.status))
      }
    )
    claudeIdentityTransitionPromise = transition
    void transition
      .catch((error) => {
        if (generation !== claudeAuthGeneration) return
        claudeLoginPending = false
        broadcastClaudeAuth({
          state: 'error',
          authenticated: false,
          error: claudeSubscriptionErrorMessage(error),
        })
      })
      .finally(() => {
        if (claudeIdentityTransitionPromise === transition) claudeIdentityTransitionPromise = null
      })
    const start = await started
    return start.ok ? claudeLoginStartResult(start.login, signingIn) : { ok: false, error: start.error }
  })
  deps.mhandle(
    'chat:claude-subscription:submit-code',
    async (_event, payload?: { accountId?: string | null; code?: unknown }) => {
      const accountId = normalizeAccountId(payload?.accountId)
      if (accountId && !validSubscriptionAccountId('claude-subscription', accountId)) {
        return { ok: false, error: 'unknown-account' }
      }
      const login = claudeDesktopLogins.get(subscriptionProviderIdFor('claude-subscription', accountId))
      if (!login) return { ok: false, error: 'not-waiting' }
      return login.submitCode(typeof payload?.code === 'string' ? payload.code : '')
        ? { ok: true }
        : { ok: false, error: 'invalid-code' }
    }
  )
  deps.mhandle('chat:claude-subscription:logout', async (_event, payload?: { accountId?: string | null }) => {
    const accountId = normalizeAccountId(payload?.accountId)
    if (accountId && !validSubscriptionAccountId('claude-subscription', accountId)) {
      return { ok: false, error: 'unknown-account' }
    }
    if (accountId) return logoutClaudeSubscriptionAccount(accountId)
    const generation = ++claudeAuthGeneration
    claudeLoginPending = false
    const manager = getClaudeSubscriptionManager()
    manager.cancelLogin()
    const previous = claudeIdentityTransitionPromise
    if (previous) await previous.catch(() => undefined)
    let completion: Awaited<ReturnType<typeof manager.logout>> | undefined
    const transition = (async () => {
      await resetClaudeAccountSessions()
      completion = await manager.logout()
      lastClaudeAccountFingerprint = null
      if (generation === claudeAuthGeneration) {
        broadcastClaudeAuth(toClaudeAuthStatus(completion.status))
      }
    })()
    claudeIdentityTransitionPromise = transition
    try {
      await transition
      if (!completion) throw new Error('Claude logout did not produce an authentication status.')
      return {
        ok: completion.ok,
        status: toClaudeAuthStatus(completion.status),
        ...(completion.error ? { error: completion.error } : {}),
      }
    } catch (error) {
      return { ok: false, error: claudeSubscriptionErrorMessage(error) }
    } finally {
      if (claudeIdentityTransitionPromise === transition) claudeIdentityTransitionPromise = null
    }
  })

  deps.mhandle(
    'chat:grok-subscription:status',
    async (_event, payload?: { refresh?: boolean; accountId?: string | null }) => {
      const accountId = normalizeAccountId(payload?.accountId)
      if (!validSubscriptionAccountId('grok-subscription', accountId)) {
        return { state: 'unavailable', authenticated: false, accountId } satisfies ChatSubscriptionAuthStatus
      }
      const status = await grokAuthStatus(payload?.refresh === true, accountId)
      return accountId ? { ...status, accountId } : status
    }
  )
  deps.mhandle(
    'chat:grok-subscription:login',
    async (_event, payload?: { accountId?: string | null; method?: string }) => {
      const accountId = normalizeAccountId(payload?.accountId)
      if (accountId && !validSubscriptionAccountId('grok-subscription', accountId)) {
        return { ok: false, error: 'unknown-account' }
      }
      const method: GrokLoginMethod = payload?.method === 'device' ? 'device' : 'browser'
      if (accountId) return loginGrokSubscriptionAccount(accountId, method)
      if (grokLoginPending || grokIdentityTransitionPromise)
        return { ok: false, error: 'Grok account transition is still in progress.' }
      const generation = ++grokAuthGeneration
      grokLoginPending = true
      const signingIn: ChatSubscriptionAuthStatus = { state: 'signing-in', authenticated: false }
      broadcastGrokAuth(signingIn)
      const manager = getGrokSubscriptionManager()
      let attempt: Awaited<ReturnType<typeof manager.startLogin>> | undefined
      const transition = Promise.resolve().then(async () => {
        await resetGrokAccountSessions()
        await manager.resetLocalData()
        invalidateProvider(subscriptionProviderIdFor('grok-subscription', null))
        if (generation !== grokAuthGeneration) throw new Error('Grok login was superseded')
        attempt = await manager.startLogin(method)
      })
      grokIdentityTransitionPromise = transition
      try {
        await transition
        if (!attempt || generation !== grokAuthGeneration) {
          throw new Error('Grok login was superseded')
        }
        const loginAttempt = attempt
        void manager
          .waitForLogin(loginAttempt.loginId)
          .then(async (completion) => {
            if (generation !== grokAuthGeneration) return
            if (!completion.success) {
              grokLoginPending = false
              broadcastGrokAuth({
                state: 'error',
                authenticated: false,
                error: completion.error?.message ?? 'Grok login failed.',
              })
              return
            }
            const finalization = Promise.resolve().then(async () => {
              if (generation !== grokAuthGeneration) return
              grokLoginPending = false
              invalidateProvider(subscriptionProviderIdFor('grok-subscription', null))
              const status = await grokAuthStatus(true)
              if (generation === grokAuthGeneration) broadcastGrokAuth(status)
            })
            grokIdentityTransitionPromise = finalization
            try {
              await finalization
            } finally {
              if (grokIdentityTransitionPromise === finalization) {
                grokIdentityTransitionPromise = null
              }
            }
          })
          .catch((error) => {
            if (generation !== grokAuthGeneration) return
            grokLoginPending = false
            broadcastGrokAuth({
              state: 'error',
              authenticated: false,
              error: grokSubscriptionErrorMessage(error),
            })
          })
        return {
          ok: true,
          ...(loginAttempt.authUrl ? { authUrl: loginAttempt.authUrl } : {}),
          ...(loginAttempt.verificationUriComplete || loginAttempt.verificationUri
            ? {
                verificationUrl: loginAttempt.verificationUriComplete ?? loginAttempt.verificationUri ?? undefined,
              }
            : {}),
          ...(loginAttempt.userCode ? { userCode: loginAttempt.userCode } : {}),
          status: signingIn,
        }
      } catch (error) {
        if (generation === grokAuthGeneration) grokLoginPending = false
        const failedStatus: ChatSubscriptionAuthStatus = {
          state: 'error',
          authenticated: false,
          error: grokSubscriptionErrorMessage(error),
        }
        if (generation === grokAuthGeneration) broadcastGrokAuth(failedStatus)
        return { ok: false, error: failedStatus.error, status: failedStatus }
      } finally {
        if (grokIdentityTransitionPromise === transition) grokIdentityTransitionPromise = null
      }
    }
  )
  deps.mhandle(
    'chat:cursor-subscription:status',
    async (_event, payload?: { refresh?: boolean; accountId?: string | null }) => {
      const accountId = payload?.accountId ?? null
      if (!validSubscriptionAccountId('cursor-subscription', accountId))
        return { state: 'unavailable', authenticated: false }
      const status = await cursorAuthStatus(payload?.refresh === true, accountId)
      return accountId ? { ...status, accountId } : status
    }
  )
  deps.mhandle('chat:cursor-subscription:login', async (_event, payload?: { accountId?: string | null }) => {
    const accountId = payload?.accountId ?? null
    if (!validSubscriptionAccountId('cursor-subscription', accountId)) return { ok: false, error: 'invalid-account' }
    return cursorAuth.login(accountId)
  })
  deps.mhandle('chat:cursor-subscription:logout', async (_event, payload?: { accountId?: string | null }) => {
    const accountId = payload?.accountId ?? null
    if (!validSubscriptionAccountId('cursor-subscription', accountId)) return { ok: false, error: 'invalid-account' }
    return cursorAuth.logout(accountId)
  })
  deps.mhandle(
    'chat:antigravity-subscription:status',
    async (_event, payload?: { refresh?: boolean; accountId?: string | null }) => {
      const accountId = payload?.accountId ?? null
      if (!validSubscriptionAccountId('antigravity-subscription', accountId)) {
        return { state: 'unavailable', authenticated: false }
      }
      const status = antigravityAuth.status(accountId)
      return accountId ? { ...status, accountId } : status
    }
  )
  deps.mhandle('chat:antigravity-subscription:login', async (event, payload?: { accountId?: string | null }) => {
    const accountId = payload?.accountId ?? null
    if (!validSubscriptionAccountId('antigravity-subscription', accountId)) {
      return { ok: false, error: 'invalid-account' }
    }
    return antigravityAuth.login(accountId, isRemoteUiTarget(event.sender))
  })
  deps.mhandle(
    'chat:antigravity-subscription:submit-code',
    async (_event, payload?: { accountId?: string | null; code?: unknown }) => {
      const accountId = payload?.accountId ?? null
      if (!validSubscriptionAccountId('antigravity-subscription', accountId)) {
        return { ok: false, error: 'unknown-account' }
      }
      return antigravityAuth.submitCode(accountId, payload?.code)
    }
  )
  deps.mhandle('chat:antigravity-subscription:logout', async (_event, payload?: { accountId?: string | null }) => {
    const accountId = payload?.accountId ?? null
    if (!validSubscriptionAccountId('antigravity-subscription', accountId)) {
      return { ok: false, error: 'invalid-account' }
    }
    return antigravityAuth.logout(accountId)
  })

  deps.mhandle('chat:grok-subscription:logout', async (_event, payload?: { accountId?: string | null }) => {
    const accountId = normalizeAccountId(payload?.accountId)
    if (accountId && !validSubscriptionAccountId('grok-subscription', accountId)) {
      return { ok: false, error: 'unknown-account' }
    }
    if (accountId) return logoutGrokSubscriptionAccount(accountId)
    if (grokIdentityTransitionPromise) {
      return { ok: false, error: 'Grok account transition is still in progress.' }
    }
    const generation = ++grokAuthGeneration
    grokLoginPending = false
    const manager = getGrokSubscriptionManager()
    let status: ChatSubscriptionAuthStatus | undefined
    const transition = Promise.resolve().then(async () => {
      await resetGrokAccountSessions()
      await manager.resetLocalData()
      invalidateProvider(subscriptionProviderIdFor('grok-subscription', null))
      status = await grokAuthStatus(true)
      if (generation === grokAuthGeneration) broadcastGrokAuth(status)
    })
    grokIdentityTransitionPromise = transition
    try {
      await transition
      if (!status) throw new Error('Grok logout did not produce an authentication status')
      return { ok: true, status }
    } catch (error) {
      return { ok: false, error: grokSubscriptionErrorMessage(error) }
    } finally {
      if (grokIdentityTransitionPromise === transition) grokIdentityTransitionPromise = null
    }
  })
  // Public boundary: the renderer uses only `chat:history:page`. MODEL context comes from
  // runnerContextHistory (main-only).
  deps.mhandle('chat:runtime', (_e, conversationId: string) =>
    typeof conversationId === 'string'
      ? chatRuntimeState(conversationId)
      : {
          streaming: false,
          pendingPermissions: [],
          pendingQuestions: [],
          queuedMessages: [],
          midTurnSteering: false,
          liveReasoningUpdate: false,
          liveReasoningEfforts: [],
          liveReasoningReset: false,
          activeHarnessProfile: null,
        }
  )
  deps.mhandle(
    'chat:steer',
    async (_e, rawConversationId: unknown, rawText: unknown, rawClientUserMessageId: unknown) => {
      const conversationId = typeof rawConversationId === 'string' ? rawConversationId : ''
      if (botBlocksManualSend(conversationId))
        return { ok: false, error: 'Release this chat for your own messages before sending here.' }
      // Steering edits the turn under way. In a released chat the person may steer their own message,
      // never the bot's: a manual send is a new turn, not an instruction slipped into the bot's.
      if (activeTurnIsBotOwned(conversationId))
        return { ok: false, error: 'The bot is running this turn; wait for it to finish.' }
      const text = typeof rawText === 'string' ? rawText : ''
      const clientUserMessageId = typeof rawClientUserMessageId === 'string' ? rawClientUserMessageId : ''
      const instruction = { conversationId, text, id: clientUserMessageId }
      if (!validInstruction(instruction)) return { ok: false, error: 'invalid-input' }
      if (voicePending(clientUserMessageId) || active.get(conversationId)?.acceptedSteering.get(clientUserMessageId))
        return { ok: false, error: 'duplicate-id' }
      const result = await steerInstruction(instruction, 'typed')
      return result === 'accepted' ? { ok: true, accepted: true } : { ok: false, error: result }
    }
  )
  deps.mhandle('chat:update-live-reasoning', async (_e, rawConversationId: unknown, rawEffort: unknown) => {
    const conversationId = typeof rawConversationId === 'string' ? rawConversationId : ''
    const effort = typeof rawEffort === 'string' ? sanitizeEffort(rawEffort) || 'off' : ''
    const run = active.get(conversationId)
    const control = run?.codexTurnControl
    if (
      !conversationId ||
      !effort ||
      !run ||
      !control ||
      !run.liveReasoningUpdate ||
      (isHarnessReasoningReset(effort) ? !run.liveReasoningReset : !run.liveReasoningEfforts.includes(effort))
    ) {
      return { ok: false as const, error: 'target-unavailable' as const }
    }
    try {
      const result = await control.updateReasoning(effort)
      return result === 'applied'
        ? { ok: true as const, applied: true as const }
        : { ok: false as const, error: result as 'target-unavailable' | 'invalid-effort' }
    } catch {
      return { ok: false as const, error: 'target-unavailable' as const }
    }
  })
  deps.mhandle(
    'chat:subagents:list',
    (
      _e,
      conversationId: string,
      options?: { parentMessageId?: string; origin?: 'task' | 'delegate'; limit?: number }
    ) => (typeof conversationId === 'string' ? listSubagentSessions(conversationId, options ?? {}) : [])
  )
  deps.mhandle(
    'chat:subagent:resolve',
    (_e, payload?: { conversationId?: string; parentMessageId?: string; toolCallId?: string }) => {
      const conversationId = typeof payload?.conversationId === 'string' ? payload.conversationId : ''
      const parentMessageId = typeof payload?.parentMessageId === 'string' ? payload.parentMessageId : ''
      const toolCallId = typeof payload?.toolCallId === 'string' ? payload.toolCallId : ''
      return conversationId && parentMessageId && toolCallId
        ? findSubagentSession({ conversationId, parentMessageId, toolCallId })
        : null
    }
  )
  deps.mhandle(
    'chat:subagent:transcript',
    (_e, conversationId: string, sessionId: string, options?: { limit?: number }) => {
      if (typeof conversationId !== 'string' || typeof sessionId !== 'string') return null
      const session = getSubagentSession(sessionId)
      return session?.conversationId === conversationId ? getSubagentTranscriptPage(sessionId, options ?? {}) : null
    }
  )
  // UI pagination (#559, RENDER-ONLY): last N (or before beforeSeq) to avoid overloading the DOM
  // in huge conversations. Does NOT affect model context (from runnerContextHistory in the runner).
  deps.mhandle(
    'chat:history:page',
    (_e, conversationId: string, opts?: { beforeSeq?: number; aroundSeq?: number; limit?: number }) => {
      if (typeof conversationId !== 'string') return { messages: [], hasMore: false, earliestSeq: null }
      const page = listPublicChatMessagesPage(conversationId, opts ?? {})
      const pending = pendingConversationOperations.get(conversationId)?.pendingMessage
      // Only the latest page includes the render-only input. Its stable ID becomes the durable
      // user message ID on admission, so reloading across that boundary cannot duplicate it.
      if (pending && opts?.beforeSeq == null && opts?.aroundSeq == null) page.messages.push(pending)
      return page
    }
  )
  // FULL history summary (cost/context) — cheap (meta_json only): the meter still represents
  // all history despite the paginated list (addresses gap #3 from the refinement review).
  deps.mhandle('chat:history:stats', async (_e, conversationId: string) =>
    typeof conversationId === 'string'
      ? toPublicChatHistoryStats(await currentChatHistoryStats(conversationId))
      : { lastUsage: null, perModel: [], modelIds: [], bytesSaved: 0 }
  )
  // (Former 'chat:usage-stats' became the UNIFIED panel — 'usage:stats' channel in usage/usage-service.ts,
  // which consumes aggregateChatUsage as the 'chat' source.)
  // Chat search (Cmd/Ctrl+F, #559): scans the ENTIRE SQLite conversation (not just the paginated window)
  // and returns matches with `seq` so the UI can paginate/scroll to the message.
  deps.mhandle('chat:search', (_e, conversationId: string, query: string) =>
    typeof conversationId === 'string' && typeof query === 'string' ? searchChatMessages(conversationId, query) : []
  )
  // Generated image (Codex imagegen): renderer identifies the artifact by conversation+message+part — NEVER by
  // path. Main resolves the persisted part, revalidates disk bytes, and returns a data URL for preview/download.
  deps.mhandle(
    'chat:generated-image',
    async (_e, payload?: { conversationId?: string; messageId?: string; partId?: string }) => {
      const conversationId = typeof payload?.conversationId === 'string' ? payload.conversationId : ''
      const messageId = typeof payload?.messageId === 'string' ? payload.messageId : ''
      const partId = typeof payload?.partId === 'string' ? payload.partId : ''
      if (!conversationId || !messageId || !partId) return { ok: false as const, error: 'not-found' as const }
      const part = findGeneratedImagePart(conversationId, messageId, partId)
      if (!part) return { ok: false as const, error: 'not-found' as const }
      return readGeneratedImage(conversationId, part.artifactId, part.byteSize)
    }
  )
  // Tool image: the content-addressed handle may be shared, so authorization comes from the persisted
  // owner (conversation+message+part), never the global handle. Running/completed are valid while the
  // corresponding checkpoint exists; call the resolver only after validation.
  deps.mhandle(
    'chat:tool-image',
    async (_e, payload?: { conversationId?: string; messageId?: string; toolPartId?: string; imageId?: string }) => {
      const conversationId = typeof payload?.conversationId === 'string' ? payload.conversationId : ''
      const messageId = typeof payload?.messageId === 'string' ? payload.messageId : ''
      const toolPartId = typeof payload?.toolPartId === 'string' ? payload.toolPartId : ''
      const imageId = typeof payload?.imageId === 'string' ? payload.imageId : ''
      if (
        !conversationId ||
        !messageId ||
        !toolPartId ||
        !imageId.startsWith('tool-image:') ||
        !hasChatToolImageOwner(conversationId, messageId, toolPartId, imageId)
      ) {
        return { ok: false as const, error: 'not-found' as const }
      }
      const image = getEphemeralToolImage({ id: imageId })
      if (!image) return { ok: false as const, error: 'not-found' as const }
      return {
        ok: true as const,
        bytes: image.bytes,
        mediaType: image.mediaType,
        byteSize: image.byteSize,
      }
    }
  )
  deps.mhandle(
    'chat:attachment-image',
    async (_e, payload?: { conversationId?: string; messageId?: string; partId?: string }) => {
      const conversationId = typeof payload?.conversationId === 'string' ? payload.conversationId : ''
      const messageId = typeof payload?.messageId === 'string' ? payload.messageId : ''
      const partId = typeof payload?.partId === 'string' ? payload.partId : ''
      if (!conversationId || !messageId || !partId) return { ok: false as const, error: 'not-found' as const }
      const part = findAttachmentImagePart(conversationId, messageId, partId)
      if (!part) return { ok: false as const, error: 'not-found' as const }
      if (part.artifactId) return readAttachmentImage(conversationId, part.artifactId, part.byteSize)
      if (typeof part.data === 'string' && part.data.startsWith('data:')) {
        const legacy = decodeLegacyAttachmentData(part.data)
        if (!legacy) return { ok: false as const, error: 'invalid' as const }
        return {
          ok: true as const,
          bytes: legacy.bytes,
          mediaType: legacy.mediaType,
          byteSize: legacy.bytes.length,
        }
      }
      return { ok: false as const, error: 'not-found' as const }
    }
  )
  /** A read-only copy of a message's PDF attachment (never the artifact), checked to belong to the conversation. */
  const attachmentPdfCopy = async (payload?: { conversationId?: string; messageId?: string; partId?: string }) => {
    const conversationId = typeof payload?.conversationId === 'string' ? payload.conversationId : ''
    const messageId = typeof payload?.messageId === 'string' ? payload.messageId : ''
    const partId = typeof payload?.partId === 'string' ? payload.partId : ''
    if (!conversationId || !messageId || !partId) return { ok: false as const, error: 'not-found' as const }
    const part = findAttachmentPdfPart(conversationId, messageId, partId)
    if (!part) return { ok: false as const, error: 'not-found' as const }
    return materializePdfPreview(conversationId, part)
  }
  // Opens a PDF attachment in the operating system's default viewer, from a read-only copy.
  deps.mhandle(
    'chat:open-attachment-pdf',
    async (
      _e,
      payload?: { conversationId?: string; messageId?: string; partId?: string }
    ): Promise<ChatOpenAttachmentResult> => {
      const preview = await attachmentPdfCopy(payload)
      if (!preview.ok) return preview
      const error = await shell.openPath(preview.path)
      if (error) console.warn('[chat] Could not open PDF attachment:', error)
      return error ? { ok: false, error: 'open-failed' } : { ok: true }
    }
  )
  // The same copy, for a computer that downloads it from a host to open it there: nothing opens on the host.
  deps.mhandle(
    'chat:attachment-pdf-file',
    (
      _e,
      payload?: { conversationId?: string; messageId?: string; partId?: string }
    ): Promise<ChatAttachmentPdfFileResult> => attachmentPdfCopy(payload)
  )
  /** A read-only copy of a message's audio or video attachment, checked to belong to the conversation. */
  const attachmentMediaCopy = async (payload?: { conversationId?: string; messageId?: string; partId?: string }) => {
    const conversationId = typeof payload?.conversationId === 'string' ? payload.conversationId : ''
    const messageId = typeof payload?.messageId === 'string' ? payload.messageId : ''
    const partId = typeof payload?.partId === 'string' ? payload.partId : ''
    if (!conversationId || !messageId || !partId) return { ok: false as const, error: 'not-found' as const }
    const part = findAttachmentMediaPart(conversationId, messageId, partId)
    if (!part) return { ok: false as const, error: 'not-found' as const }
    return materializeMediaPreview(conversationId, part)
  }
  deps.mhandle(
    'chat:open-attachment-media',
    async (
      _e,
      payload?: { conversationId?: string; messageId?: string; partId?: string }
    ): Promise<ChatOpenAttachmentResult> => {
      const preview = await attachmentMediaCopy(payload)
      if (!preview.ok) return preview
      const error = await shell.openPath(preview.path)
      if (error) console.warn('[chat] Could not open media attachment:', error)
      return error ? { ok: false, error: 'open-failed' } : { ok: true }
    }
  )
  deps.mhandle(
    'chat:attachment-media-file',
    (
      _e,
      payload?: { conversationId?: string; messageId?: string; partId?: string }
    ): Promise<ChatAttachmentMediaFileResult> => attachmentMediaCopy(payload)
  )
  deps.mhandle(
    'chat:send',
    (
      event,
      payload: {
        conversationId: string
        text: string
        attachments?: ChatAttachmentInput[]
        agentMentions?: StructuredAgentMentionDraft[]
      }
    ) =>
      startSend(
        deps,
        event.sender,
        payload?.conversationId,
        payload?.text,
        payload?.attachments,
        undefined,
        Array.isArray(payload?.agentMentions) ? payload.agentMentions : undefined
      )
  )
  deps.mhandle(
    'chat:queue:enqueue',
    async (
      event,
      payload: {
        conversationId: string
        text: string
        attachments?: ChatAttachmentInput[]
        agentMentions?: StructuredAgentMentionDraft[]
        clientId?: string
        id?: string
        sendIfIdle?: boolean
      }
    ) => {
      const conversationId = typeof payload?.conversationId === 'string' ? payload.conversationId : ''
      const text = typeof payload?.text === 'string' ? payload.text : ''
      const attachments = Array.isArray(payload?.attachments) ? payload.attachments : []
      const agentMentions = Array.isArray(payload?.agentMentions) ? payload.agentMentions : []
      if (!conversationId || text.length > 200_000 || (!text.trim() && attachments.length === 0)) {
        return { ok: false, error: 'invalid-input' }
      }
      if (!getConversation(conversationId)) return { ok: false, error: 'invalid-conversation' }
      if (botBlocksManualSend(conversationId)) {
        return { ok: false, error: 'bot-locked' }
      }
      const clientId = typeof payload?.clientId === 'string' && payload.clientId.trim() ? payload.clientId : undefined
      const itemId = typeof payload?.id === 'string' && payload.id.trim() ? payload.id : undefined
      // The composer automatically falls back on every negative IPC result, including a lost receipt.
      if (itemId && (steeringReservations.has(itemId) || voicePending(itemId) || getMessageSeq(itemId) != null))
        return { ok: false, error: 'duplicate-id' }
      if (
        payload?.sendIfIdle &&
        !routingVoice.has(conversationId) &&
        !drainingMessageQueue.has(conversationId) &&
        !active.has(conversationId) &&
        !pendingConversationOperations.has(conversationId) &&
        !chatMessageQueue.has(conversationId)
      ) {
        const started = await startSend(
          deps,
          event.sender,
          conversationId,
          text,
          attachments.length ? attachments : undefined,
          undefined,
          agentMentions.length ? agentMentions : undefined
        )
        if (started.ok) return { ok: true, id: itemId ?? clientId ?? randomUUID(), status: 'started' as const }
        if (started.error !== 'busy') return started
      }
      const queued = chatMessageQueue.enqueue(conversationId, {
        ...(itemId ? { id: itemId } : {}),
        ...(clientId ? { clientId } : {}),
        text,
        attachments,
        agentMentions,
      })
      if (!queued.ok) return queued
      if (!queued.duplicate) publishChatQueue(conversationId)
      if (!active.has(conversationId) && !pendingConversationOperations.has(conversationId)) {
        queueMicrotask(() => void drainChatQueue(conversationId))
      }
      return {
        ok: true,
        id: queued.entry.id,
        status: queued.duplicate ? ('duplicate' as const) : ('queued' as const),
        entry: queued.entry,
      }
    }
  )
  deps.mhandle('chat:queue:edit', (_e, conversationId: unknown, itemId: unknown, text: unknown) => {
    if (typeof conversationId !== 'string' || typeof itemId !== 'string' || typeof text !== 'string') {
      return { ok: false, error: 'invalid-input' }
    }
    if (!conversationId || !itemId || text.length > 200_000) return { ok: false, error: 'invalid-input' }
    if (botBlocksManualSend(conversationId)) return { ok: false, error: 'bot-locked' }
    const result = chatMessageQueue.edit(conversationId, itemId, text)
    if (!result.ok) return result
    publishChatQueue(conversationId)
    return { ok: true, entry: result.entry }
  })
  deps.mhandle('chat:queue:move', (_e, conversationId: unknown, itemId: unknown, direction: unknown) => {
    if (
      typeof conversationId !== 'string' ||
      typeof itemId !== 'string' ||
      (direction !== 'up' && direction !== 'down')
    ) {
      return { ok: false, error: 'invalid-input' }
    }
    if (!conversationId || !itemId) return { ok: false, error: 'invalid-input' }
    if (botBlocksManualSend(conversationId)) return { ok: false, error: 'bot-locked' }
    const result = chatMessageQueue.move(conversationId, itemId, direction)
    if (!result.ok) return result
    if (result.moved) publishChatQueue(conversationId)
    return { ok: true }
  })
  deps.mhandle('chat:queue:remove', (_e, conversationId: unknown, itemId: unknown) => {
    if (typeof conversationId !== 'string' || typeof itemId !== 'string' || !conversationId || !itemId) {
      return { ok: false, error: 'invalid-input' }
    }
    if (botBlocksManualSend(conversationId)) return { ok: false, error: 'bot-locked' }
    const result = chatMessageQueue.remove(conversationId, itemId)
    if (!result.ok) return result
    publishChatQueue(conversationId)
    return { ok: true, item: result.item }
  })
  // '@' autocomplete: searches files AND folders in the conversation cwd.
  deps.mhandle('chat:search-files', (_e, conversationId: string, query: string) => {
    const conv = typeof conversationId === 'string' ? getConversation(conversationId) : undefined
    if (!conv) return Promise.resolve([])
    return searchFiles(conv.cwd, typeof query === 'string' ? query : '')
  })
  // '/' palette: user prompts (app_settings) + project commands (.md in cwd). Built-in ACTIONS
  // (/clear etc.) are defined in the renderer.
  deps.mhandle('chat:commands', (_e, conversationId: string) => fleetChatCommands(conversationId))
  // ---- Skill management (Settings + conversation popover) ----
  // `conversationId` is optional: without it, show only GLOBAL skills (~/.agents|.claude/skills) — as in
  // Settings, which has no cwd.
  deps.mhandle('chat:skills:list', (_e, conversationId?: string) =>
    listSkillInfos(typeof conversationId === 'string' && conversationId ? conversationId : undefined)
  )
  deps.mhandle('chat:skills:state', (_e, conversationId?: string) =>
    listSkillsState(typeof conversationId === 'string' && conversationId ? conversationId : undefined)
  )
  deps.mhandle('chat:skills:read', (_e, name: string, conversationId?: string) =>
    typeof name === 'string'
      ? readSkillDetail(name, typeof conversationId === 'string' && conversationId ? conversationId : undefined)
      : Promise.resolve(null)
  )
  deps.mhandle('chat:skills:set-enabled-global', (_e, name: string, enabled: boolean) => {
    if (typeof name === 'string') setSkillEnabledGlobal(name, enabled !== false)
    return { ok: true }
  })
  deps.mhandle(
    'chat:skills:set-override',
    (_e, conversationId: string, name: string, state: 'inherit' | 'on' | 'off') => {
      if (typeof conversationId !== 'string' || typeof name !== 'string') return { ok: false }
      if (state !== 'inherit' && state !== 'on' && state !== 'off') return { ok: false }
      setConversationSkillOverride(conversationId, name, state)
      return { ok: true }
    }
  )
  deps.mhandle('chat:skills:reset-overrides', (_e, conversationId: string) =>
    resetConversationSkillOverrides(typeof conversationId === 'string' ? conversationId : '')
  )
  deps.mhandle('chat:skills:set-selection', (_e, conversationId: string, selection: ChatSkillSelection) =>
    setConversationSkillSelection(typeof conversationId === 'string' ? conversationId : '', selection)
  )
  deps.mhandle('chat:skills:groups:list', () => listSkillGroups())
  deps.mhandle('chat:skills:groups:create', (_e, input: { name?: string; description?: string; skills?: string[] }) =>
    createSkillGroup({
      name: typeof input?.name === 'string' ? input.name : '',
      ...(typeof input?.description === 'string' ? { description: input.description } : {}),
      ...(Array.isArray(input?.skills)
        ? { skills: input.skills.filter((item): item is string => typeof item === 'string') }
        : {}),
    })
  )
  deps.mhandle(
    'chat:skills:groups:update',
    (_e, id: string, patch: { name?: string; description?: string; skills?: string[] }) =>
      updateSkillGroup(typeof id === 'string' ? id : '', {
        ...(typeof patch?.name === 'string' ? { name: patch.name } : {}),
        ...(typeof patch?.description === 'string' ? { description: patch.description } : {}),
        ...(Array.isArray(patch?.skills)
          ? { skills: patch.skills.filter((item): item is string => typeof item === 'string') }
          : {}),
      })
  )
  deps.mhandle('chat:skills:groups:remove', (_e, id: string) => removeSkillGroup(typeof id === 'string' ? id : ''))
  deps.mhandle(
    'chat:skills:create',
    async (_e, input: { name: string; description?: string; scope?: ChatSkillScope; conversationId?: string }) => {
      const scope: ChatSkillScope = input?.scope === 'project' ? 'project' : 'global'
      const result = await createSkill({
        name: input?.name ?? '',
        description: input?.description,
        scope,
        cwd: conversationCwd(input?.conversationId),
      })
      if (result.ok && scope === 'global' && result.name) authorizeEnvironmentSkill(result.name)
      return result
    }
  )
  deps.mhandle('chat:skills:remove', async (_e, name: string, conversationId?: string) => {
    const cwd = conversationCwd(typeof conversationId === 'string' ? conversationId : undefined)
    const detail = await readSkillDetail(
      typeof name === 'string' ? name : '',
      typeof conversationId === 'string' && conversationId ? conversationId : undefined
    )
    if (!detail) return { ok: false, error: 'not-found' }
    const result = await removeSkillDir(detail.dir, cwd)
    if (result.ok) {
      forgetInstalledSkill(detail.name)
      if (detail.scope === 'global') revokeEnvironmentSkill(detail.name)
    }
    return result
  })
  // "Convert to skill": the saved prompt becomes an actual folder (and leaves the prompt list).
  deps.mhandle(
    'chat:skills:convert-prompt',
    async (_e, promptId: string, input?: { scope?: ChatSkillScope; conversationId?: string }) => {
      const prompt = listUserPrompts().find((p) => p.id === promptId)
      if (!prompt) return { ok: false, error: 'not-found' }
      const scope: ChatSkillScope = input?.scope === 'project' ? 'project' : 'global'
      const result = await writeSkillFromPrompt({
        name: prompt.name,
        description: prompt.description,
        content: prompt.content,
        scope,
        cwd: conversationCwd(input?.conversationId),
      })
      if (result.ok) {
        if (scope === 'global' && result.name) authorizeEnvironmentSkill(result.name)
        removeUserPrompt(prompt.id)
      }
      return result
    }
  )
  deps.mhandle('chat:skills:reveal', async (_e, name: string, conversationId?: string) => {
    const detail = await readSkillDetail(
      typeof name === 'string' ? name : '',
      typeof conversationId === 'string' && conversationId ? conversationId : undefined
    )
    if (!detail) return { ok: false, error: 'not-found' }
    const error = await shell.openPath(detail.dir)
    return error ? { ok: false, error } : { ok: true }
  })
  // ---- Public library (skills.sh) ----
  deps.mhandle('chat:skills:search', async (_e, query: string, conversationId?: string) => {
    const installed = new Set(
      (await listSkillInfos(typeof conversationId === 'string' && conversationId ? conversationId : undefined)).map(
        (s) => s.name
      )
    )
    return searchSkillLibrary(typeof query === 'string' ? query : '', installed)
  })
  deps.mhandle(
    'chat:skills:install',
    (_e, input: { slug: string; scope?: ChatSkillScope; conversationId?: string; overwrite?: boolean }) => {
      const scope: ChatSkillScope = input?.scope === 'project' ? 'project' : 'global'
      return installSkillFromSlug({
        slug: input?.slug ?? '',
        scope,
        cwd: conversationCwd(input?.conversationId),
        overwrite: input?.overwrite === true,
      })
    }
  )
  // Model metadata (window/pricing via models.dev) for the context/cost meter.
  // Model metadata (window/pricing). With providerId, WINDOW precedence: user limit (clamp) →
  // provider window (/models) → models.dev. Without providerId → raw catalog metadata (compat).
  deps.mhandle('chat:model-meta', async (_e, modelId: string, providerId?: string) => {
    if (typeof modelId !== 'string' || !modelId) return null
    const { meta } = await effectiveModelMeta(modelId, typeof providerId === 'string' ? providerId : undefined)
    return meta
  })
  // Manual context limit: get returns the limit + raw sources (provider/catalog ceilings) so the UI
  // can show "limit X of actual Y"; set writes/clears it (null = no limit).
  deps.mhandle('chat:context-limit:get', async (_e, providerId: string, modelId: string) => {
    if (typeof providerId !== 'string' || typeof modelId !== 'string' || !providerId || !modelId)
      return { limit: null, providerWindow: null, catalogWindow: null, effective: null }
    const { meta, providerWindow, catalogWindow, limit } = await effectiveModelMeta(modelId, providerId)
    return {
      limit: limit ?? null,
      providerWindow: providerWindow ?? null,
      catalogWindow: catalogWindow ?? null,
      effective: meta?.contextWindow ?? null,
    }
  })
  deps.mhandle('chat:context-limit:set', (_e, providerId: string, modelId: string, value: number | null) => {
    if (typeof providerId !== 'string' || typeof modelId !== 'string' || !providerId || !modelId) return { ok: false }
    setContextLimit(providerId, modelId, typeof value === 'number' ? value : null)
    // The person's limit prevails over one an overflow error taught: it no longer caps this model.
    forgetLearnedContextWindow(providerId, modelId)
    return { ok: true }
  })
  // macOS: ensure microphone permission (TCC) BEFORE recording — otherwise getUserMedia returns SILENCE.
  deps.mhandle('chat:ensure-mic-access', async () => {
    if (process.platform !== 'darwin') return { ok: true, status: 'granted' }
    try {
      let status = systemPreferences.getMediaAccessStatus('microphone')
      console.log('[asr] mic access status (before request):', status)
      if (status === 'granted') return { ok: true, status }
      // Actually denied/restricted: macOS does not ask again → take the user to Microphone settings.
      if (status === 'denied' || status === 'restricted') {
        void shell
          .openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone')
          .catch(() => {})
        return { ok: false, status }
      }
      // not-determined → trigger the prompt (works in packaged app). In dev, getUserMedia triggers the actual prompt
      // (request handler), so do NOT open Settings here: ok:true and the renderer proceeds to capture.
      await systemPreferences.askForMediaAccess('microphone').catch(() => {})
      status = systemPreferences.getMediaAccessStatus('microphone')
      console.log('[asr] mic access status (after):', status)
      return { ok: true, status }
    } catch (e) {
      console.error('[asr] failed to check mic access:', (e as Error)?.message ?? e)
      return { ok: true, status: 'unknown' } // API unavailable → let getUserMedia try.
    }
  })
  // Voice dictation: 16 kHz mono PCM (Float32 bytes) → text, through the engine chosen in Settings.
  deps.mhandle('chat:transcribe', async (_e, buf: ArrayBuffer, options?: { language?: unknown }) => {
    const audio = buf instanceof ArrayBuffer ? new Float32Array(buf) : new Float32Array(0)
    return transcribeDictation(audio, asrLanguage(options?.language))
  })
  // Loads the engine ahead of a dictation so the first result is not delayed by model loading.
  deps.mhandle('chat:asr-warm', () => warmAsr())
  // An API engine dictates on any system; local Whisper needs a supported one.
  deps.mhandle('chat:asr-support', () => (getDictationEngine() !== 'local' ? { supported: true } : currentAsrSupport()))
  deps.mhandle('chat:dictation-config', () => dictationConfig())
  deps.mhandle('chat:set-dictation-engine', (_e, engine: unknown) => {
    if (!isDictationEngine(engine)) throw new Error('Invalid dictation engine')
    setDictationEngine(engine)
    return { ok: true }
  })
  deps.mhandle('chat:set-dictation-key', async (_e, provider: unknown, key: unknown) => {
    if (!isDictationApiProvider(provider)) throw new Error('Invalid dictation provider')
    if (typeof key !== 'string' || !key.trim() || key.trim().length > 512) throw new Error('Invalid dictation key')
    const checked = await checkDictationKey({
      provider,
      key: key.trim(),
      fetch: net.fetch as unknown as typeof fetch,
    })
    if (checked !== 'ok') return { ok: false, error: checked }
    return { ok: true, storage: setDictationKey(provider, key) }
  })
  deps.mhandle('chat:clear-dictation-key', (_e, provider: unknown) => {
    if (!isDictationApiProvider(provider)) throw new Error('Invalid dictation provider')
    clearDictationKey(provider)
    return { ok: true }
  })
  deps.mhandle('chat:prompts', () => listUserPrompts()) // List only user prompts (Settings screen).
  deps.mhandle('chat:prompt-add', (_e, input: { name: string; description?: string; content: string }) => {
    try {
      const prompt = addUserPrompt(input)
      return { ok: true, id: prompt.id }
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) }
    }
  })
  deps.mhandle(
    'chat:prompt-update',
    (_e, id: string, patch: { name?: string; description?: string; content?: string }) => {
      if (typeof id === 'string') updateUserPrompt(id, patch ?? {})
      return { ok: true }
    }
  )
  deps.mhandle('chat:prompt-remove', (_e, id: string) => {
    if (typeof id === 'string') removeUserPrompt(id)
    return { ok: true }
  })
  deps.mon('chat:stop', (_e, conversationId: string) => {
    if (typeof conversationId !== 'string') return
    // Stopping a chat the person never released takes it back from the bot, as it always has. In a
    // released chat they already write freely, so Stop is only Stop and the bot keeps the chat.
    if (!botSharesConversation(conversationId)) pauseBotForHuman(conversationId)
    stop(conversationId)
  })
  // Code and plan reviews (renderer and remote hosts): the review's stages, its hand-off, and checking the fixes.
  deps.mhandle('chat:review:prepare', (_e, conversationId: unknown, target: unknown) =>
    reviews().prepare(conversationId, target)
  )
  deps.mhandle('chat:review:start', (_e, conversationId: unknown, input: unknown) => startReview(conversationId, input))
  deps.mhandle('chat:review:cancel', (_e, conversationId: unknown) => reviews().cancel(conversationId))
  deps.mhandle('chat:review:discard', (_e, conversationId: unknown, reviewId: unknown) =>
    reviews().discard(conversationId, reviewId)
  )
  deps.mhandle('chat:review:status', (_e, conversationId: unknown) => reviews().status(conversationId))
  deps.mhandle('chat:review:draft', (_e, conversationId: unknown, input: unknown) =>
    reviews().updateDraft(conversationId, input)
  )
  deps.mhandle('chat:review:handoff', (_e, conversationId: unknown, input: unknown) =>
    reviews().handoff(conversationId, input)
  )
  deps.mhandle('chat:review:send-report', (_e, conversationId: unknown, messageId: unknown, message: unknown) =>
    reviews().sendReport(conversationId, messageId, message)
  )
  deps.mhandle('chat:review:check', (_e, conversationId: unknown, messageId: unknown) =>
    reviews().check(conversationId, messageId)
  )
  deps.mhandle('chat:review:dismiss', (_e, conversationId: unknown) => {
    if (typeof conversationId === 'string') reviews().forget(conversationId)
    return { ok: true }
  })
  // The Plan tab is a separate renderer: it asks the conversation's chat view to open the review there.
  deps.mhandle('chat:review:open', (_e, conversationId: unknown, target: unknown) => {
    if (typeof conversationId !== 'string' || !conversationId || (target !== 'code' && target !== 'plan')) {
      return { ok: false }
    }
    sendToConversation(conversationId, 'chat:review:open', { conversationId, target })
    return { ok: true }
  })
  deps.mhandle('chat:clear', async (_e, conversationId: string) => {
    if (typeof conversationId !== 'string' || !conversationId) return { ok: false, error: 'invalid-input' }
    cancelBackgroundJob(conversationId, false)
    const operation = reserveConversationOperation(conversationId, selectionFor(conversationId)?.providerId ?? null)
    if (!operation) return { ok: false, error: 'busy' }
    routingVoice.get(conversationId)?.abort()
    if (chatMessageQueue.clear(conversationId)) publishChatQueue(conversationId)
    try {
      await deleteSubscriptionStateForConversation(conversationId, operation.controller.signal)
      if (!conversationOperationIsCurrent(conversationId, operation)) return { ok: false, error: 'busy' }
      // Await artifact rm INSIDE the reservation: releasing early would let an in-flight rm delete an image
      // just written by the next turn.
      await clearChatMessages(conversationId)
      withdrawMaestroDecisions(conversationId, 'conversation-cleared')
      // The next turn starts a new plugin hook session from a clear.
      if (getConvUiPrefs(conversationId).hookSession)
        patchConvUiPrefs(conversationId, { hookSession: { cleared: true } })
      publishBackgroundCompactionStatus(conversationId, backgroundCompactionStatus(conversationId))
      return { ok: true }
    } finally {
      releaseConversationOperation(conversationId, operation)
    }
  })
  // Compact history (summarize through the model and replace with a recap) — /compact.
  deps.mhandle('chat:compact', (_e, conversationId: string) =>
    typeof conversationId === 'string'
      ? compact(conversationId, { origin: 'manual' })
      : Promise.resolve({ ok: false, error: 'invalid-input' })
  )

  // User-defined providers (CRUD).
  deps.mhandle(
    'chat:provider-add',
    (_e, input: { name: string; baseURL: string; key?: string; kind?: ChatProviderKind }) => {
      try {
        const provider = addProvider({ name: input?.name, baseURL: input?.baseURL, kind: input?.kind })
        if (typeof input?.key === 'string' && input.key.trim()) setApiKey(provider.id, input.key)
        notifyChatRunnerCapabilityChanges(false)
        return { ok: true, id: provider.id }
      } catch (e) {
        return { ok: false, error: e instanceof Error ? e.message : String(e) }
      }
    }
  )
  deps.mhandle(
    'chat:provider-update',
    (_e, id: string, patch: { name?: string; baseURL?: string; kind?: ChatProviderKind }) => {
      if (isManagedProvider(id)) return { ok: false }
      if (typeof id === 'string') {
        updateProvider(id, patch ?? {})
        invalidateProvider(id)
        invalidateModels(id)
        notifyChatRunnerCapabilityChanges(true)
      }
      return { ok: true }
    }
  )
  deps.mhandle('chat:provider-remove', (_e, id: string) => {
    if (isManagedProvider(id)) return { ok: false }
    if (typeof id === 'string') {
      removeProvider(id)
      removeProviderFromModelFallback(id)
      forgetLearnedContextWindow(id)
      clearApiKey(id)
      invalidateProvider(id)
      invalidateModels(id)
      setHiddenChatModels(id, []) // Model filters do not outlive their provider.
      // Clear the global default if it pointed to this provider.
      if (getAppSetting(CHAT_DEFAULT_PROVIDER_KEY) === id) {
        setAppSetting(CHAT_DEFAULT_PROVIDER_KEY, '')
        setAppSetting(CHAT_DEFAULT_MODEL_KEY, '')
        setAppSetting(CHAT_DEFAULT_REASONING_KEY, 'off')
      }
      notifyChatRunnerCapabilityChanges(true)
    }
    return { ok: true }
  })
  // DYNAMIC provider models (GET {baseURL}/models), filtered for chat usability (no TTS/ASR/image)
  // and finally by the USER filter (models hidden in Settings). `includeHidden` returns the full
  // list — consumed by the filter management screen itself.

  // Usable accounts and models per provider; bots offer them as the providers a desktop grant may use.
  deps.mhandle('chat:execution-providers', () =>
    listChatExecutionModels({ refreshSubscriptionAuth: true, subscriptionProviderTimeoutMs: 8000 })
  )

  deps.mhandle('chat:models', (_e, providerId: string, force?: boolean, includeHidden?: boolean) =>
    typeof providerId === 'string'
      ? listChatProviderModels(providerId, { force: force === true, includeHidden: includeHidden === true })
      : []
  )

  // DISPLAYED model filter per provider (Settings › Chat). Store the HIDDEN models.
  deps.mhandle('chat:hidden-models:get', () => getHiddenChatModels())
  deps.mhandle('chat:hidden-models:set', (_e, providerId: string, hidden: string[]) => {
    if (
      typeof providerId !== 'string' ||
      !providerId ||
      !Array.isArray(hidden) ||
      !hidden.every((modelId) => typeof modelId === 'string') ||
      !listAvailableChatProviders().some((provider) => provider.id === providerId)
    ) {
      return { ok: false, error: 'invalid-input' }
    }
    setHiddenChatModels(providerId, hidden)
    return { ok: true }
  })

  // Additional subscription-provider ACCOUNT management (multiple accounts).
  deps.mhandle('chat:subscription-account:add', (_e, input: { kind: string; label: string }) => {
    try {
      const kind = input?.kind
      if (!isChatSubscriptionProviderKind(kind as ChatProviderKind)) {
        return { ok: false, error: 'unknown-kind' }
      }
      const subscriptionKind = kind as ChatSubscriptionProviderKind
      const account = addSubscriptionAccount(subscriptionKind, typeof input?.label === 'string' ? input.label : '')
      notifyChatRunnerCapabilityChanges(false)
      return {
        ok: true,
        accountId: account.id,
        providerId: subscriptionProviderIdFor(subscriptionKind, account.id),
      }
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) }
    }
  })
  deps.mhandle('chat:subscription-account:rename', (_e, accountId: string, label: string) => {
    if (typeof accountId !== 'string' || !accountId || typeof label !== 'string' || !label.trim()) {
      return { ok: false, error: 'invalid-input' }
    }
    return renameSubscriptionAccount(accountId, label) ? { ok: true } : { ok: false, error: 'unknown-account' }
  })
  deps.mhandle('chat:subscription-account:remove', (_e, accountId: string) => {
    if (typeof accountId !== 'string' || !accountId) return { ok: false, error: 'invalid-input' }
    return removeSubscriptionAccountSlot(accountId)
  })
  deps.mhandle('chat:model-fallback:set', (_e, input: unknown) => {
    try {
      return { ok: true, config: setModelFallbackConfig(input) }
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) }
    }
  })
  deps.mhandle(
    'chat:get-model-fallback-pinned',
    (_e, conversationId: string) =>
      typeof conversationId === 'string' && getConvUiPrefs(conversationId).chat?.modelFallbackPinned === true
  )
  deps.mhandle('chat:set-model-fallback-pinned', (_e, conversationId: string, pinned: boolean) => {
    if (typeof conversationId === 'string' && conversationId && typeof pinned === 'boolean') {
      patchConvChat(conversationId, { modelFallbackPinned: pinned || undefined })
    }
    return { ok: true }
  })

  deps.mhandle('chat:subscription-account-pool:set', (_e, patch: ChatSubscriptionAccountPoolPatch) => {
    try {
      const pool = setAccountPool(patch)
      sendToMainRenderers('models:catalog-changed')
      return { ok: true, pool }
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) }
    }
  })

  // MCP servers (their tools enter chat).
  deps.mhandle('chat:mcp-add', (_e, input: Omit<UserMcpServer, 'id' | 'enabled'> & { enabled?: boolean }) => {
    try {
      const s = addMcpServer(input)
      return { ok: true, id: s.id }
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) }
    }
  })
  deps.mhandle('chat:mcp-update', async (_e, id: string, patch: Partial<UserMcpServer>) => {
    try {
      if (typeof id === 'string') updateMcpServer(id, patch ?? {})
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) }
    }
    return { ok: true }
  })
  deps.mhandle('chat:mcp-remove', async (_e, id: string) => {
    try {
      if (typeof id === 'string') removeMcpServer(id)
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) }
    }
    return { ok: true }
  })
  // Native app tools (drawer) — toggle (in-process, no HTTP/token).
  deps.mhandle('chat:set-app-tools', (_e, enabled: boolean) => {
    setGlobalAppToolsEnabled(enabled === true)
    return { ok: true }
  })
  // One app-tool group (terminal, browser, …) — global default; conversations may override it per group.
  deps.mhandle('chat:set-app-tool-group', (_e, group: unknown, enabled: unknown) => {
    if (!isAppToolGroup(group) || typeof enabled !== 'boolean') return { ok: false }
    setGlobalAppToolGroup(group, enabled)
    return { ok: true }
  })
  // Image generation (native Codex imagegen + generate_image for other models) — GLOBAL
  // toggle. Default ON; conversations with explicit overrides keep their own values.
  deps.mhandle('chat:set-image-gen', (_e, enabled: boolean) => {
    setAppFlag(IMAGE_GEN_FLAG, enabled === true)
    return { ok: true }
  })
  // Who draws images (Automatic, ChatGPT or Google AI) — GLOBAL, applies from the next turn.
  deps.mhandle('chat:set-image-gen-provider', (_e, provider: unknown) => {
    if (!isImageGenProvider(provider)) return { ok: false }
    setImageGenProvider(provider)
    return { ok: true }
  })
  // Generated interfaces (prompt section + preview_interface) — GLOBAL toggle, default ON. Applies from the next turn.
  deps.mhandle('chat:set-generated-interfaces', (_e, enabled: boolean) => {
    setAppFlag(GENERATED_INTERFACES_FLAG, enabled === true)
    return { ok: true }
  })
  // Web search provider and keys. The renderer only learns whether each key is set.
  deps.mhandle('chat:set-web-search-provider', (_e, provider: unknown) => {
    if (!isWebSearchProvider(provider)) return { ok: false }
    setWebSearchProvider(provider)
    notifyChatRunnerCapabilityChanges(false)
    return { ok: true }
  })
  deps.mhandle('chat:set-web-search-key', (_e, provider: unknown, key: unknown) => {
    if (!isWebSearchKeyProvider(provider) || typeof key !== 'string' || !key.trim()) return { ok: false }
    return { ok: true, mode: setWebSearchKey(provider, key) }
  })
  deps.mhandle('chat:clear-web-search-key', (_e, provider: unknown) => {
    if (!isWebSearchKeyProvider(provider)) return { ok: false }
    clearWebSearchKey(provider)
    return { ok: true }
  })
  // Bash output filters (token savings, experimental) — toggle.
  deps.mhandle('chat:set-bash-filters', (_e, enabled: boolean) => {
    setAppFlag('chat.bashFilters', enabled === true)
    return { ok: true }
  })
  // Model describing images for models WITHOUT vision (null/invalid = disabled).
  deps.mhandle('chat:image-interpreter:set', (_e, value: unknown) => setImageInterpreter(value))
  // Optimized OpenAI Responses harness. Global kill switch, default ON; other providers are unaffected.
  deps.mhandle('chat:set-openai-harness', (_e, enabled: boolean) => {
    setAppFlag('chat.openAIHarness', enabled === true)
    return { ok: true }
  })
  // Dedicated Astra profile kill switch. The selected model is unchanged; the next admitted turn resolves default.
  deps.mhandle('chat:set-astra-harness', (_e, enabled: boolean) => {
    setAppFlag('chat.astraHarness', enabled === true)
    return { ok: true }
  })

  // API key (write-only; renderer never receives the value).
  deps.mhandle('chat:key-set', (_e, providerId: string, key: string) => {
    if (typeof providerId !== 'string' || typeof key !== 'string') return { ok: false }
    if (isManagedProvider(providerId)) return { ok: false }
    const mode = setApiKey(providerId, key)
    invalidateProvider(providerId)
    invalidateModels(providerId)
    notifyChatRunnerCapabilityChanges(false)
    return { ok: true, mode, present: hasApiKey(providerId) }
  })
  // Checks the saved key against the provider's model listing; the result also reaches the config's `keyCheck`.
  deps.mhandle('chat:key-check', async (_e, providerId: string) => {
    if (typeof providerId !== 'string' || isManagedProvider(providerId) || !hasApiKey(providerId)) return { ok: false }
    if (
      !listAvailableChatProviders().some(
        (provider) => provider.id === providerId && !isChatSubscriptionProviderKind(provider.kind)
      )
    )
      return { ok: false }
    await fetchModels(providerId, true)
    const keyCheck = currentApiKeyCheck(providerId)
    return keyCheck ? { ok: true, keyCheck } : { ok: false }
  })
  deps.mhandle('chat:key-clear', (_e, providerId: string) => {
    if (isManagedProvider(providerId)) return { ok: false }
    if (typeof providerId === 'string') {
      clearApiKey(providerId)
      invalidateProvider(providerId)
      invalidateModels(providerId)
      notifyChatRunnerCapabilityChanges(true)
    }
    return { ok: true }
  })

  // Selection (provider/model): global and conversation defaults.
  deps.mhandle('chat:set-default', async (_e, sel: ChatModelRef & { reasoning?: string; fastMode?: boolean }) => {
    if (isGitHubCopilotSubscriptionProvider(sel?.providerId) && sel?.modelId) {
      const validated = await validateGitHubCopilotModelSelection(
        sel.modelId,
        subscriptionAccountId(resolveAccountPoolProviderId(sel.providerId))
      )
      if (!validated.ok) return validated
    }
    if (isClaudeSubscriptionProvider(sel?.providerId) && sel?.modelId) {
      const validated = await validateClaudeModelSelection(
        sel.modelId,
        subscriptionAccountId(resolveAccountPoolProviderId(sel.providerId))
      )
      if (!validated.ok) return validated
    }
    if (isCursorSubscriptionProvider(sel?.providerId)) {
      const validated = await validateCursorModelSelection(
        sel.modelId,
        subscriptionAccountId(resolveAccountPoolProviderId(sel.providerId))
      )
      if (!validated.ok) return validated
    }
    if (isAntigravitySubscriptionProvider(sel?.providerId) && sel?.modelId) {
      const validated = await validateAntigravityModelSelection(
        sel.modelId,
        subscriptionAccountId(resolveAccountPoolProviderId(sel.providerId))
      )
      if (!validated.ok) return validated
    }
    if (isGrokSubscriptionProvider(sel?.providerId) && sel?.modelId) {
      const validated = await validateGrokModelSelection(
        sel.modelId,
        subscriptionAccountId(resolveAccountPoolProviderId(sel.providerId))
      )
      if (!validated.ok) return validated
    }
    if (sel?.providerId) setAppSetting(CHAT_DEFAULT_PROVIDER_KEY, sel.providerId)
    if (sel?.modelId) setAppSetting(CHAT_DEFAULT_MODEL_KEY, sel.modelId)
    // reasoning is OPTIONAL in the payload; when present, persist the default for new conversations ('off' = none).
    if (typeof sel?.reasoning === 'string') {
      setAppSetting(CHAT_DEFAULT_REASONING_KEY, sanitizeEffort(sel.reasoning) || 'off')
    }
    if (typeof sel?.fastMode === 'boolean') setAppFlag(CHAT_DEFAULT_FAST_MODE_KEY, sel.fastMode)
    return { ok: true }
  })
  deps.mhandle('chat:set-selection', async (_e, conversationId: string, sel: ChatModelRef) => {
    if (typeof conversationId === 'string' && sel?.providerId && sel?.modelId) {
      if (isGitHubCopilotSubscriptionProvider(sel.providerId)) {
        const validated = await validateGitHubCopilotModelSelection(
          sel.modelId,
          subscriptionAccountId(resolveAccountPoolProviderId(sel.providerId))
        )
        if (!validated.ok) return validated
      }
      if (isClaudeSubscriptionProvider(sel.providerId)) {
        const validated = await validateClaudeModelSelection(
          sel.modelId,
          subscriptionAccountId(resolveAccountPoolProviderId(sel.providerId))
        )
        if (!validated.ok) return validated
      }
      if (isCursorSubscriptionProvider(sel.providerId)) {
        const validated = await validateCursorModelSelection(
          sel.modelId,
          subscriptionAccountId(resolveAccountPoolProviderId(sel.providerId))
        )
        if (!validated.ok) return validated
      }
      if (isAntigravitySubscriptionProvider(sel.providerId)) {
        const validated = await validateAntigravityModelSelection(
          sel.modelId,
          subscriptionAccountId(resolveAccountPoolProviderId(sel.providerId))
        )
        if (!validated.ok) return validated
      }
      if (isGrokSubscriptionProvider(sel.providerId)) {
        const validated = await validateGrokModelSelection(
          sel.modelId,
          subscriptionAccountId(resolveAccountPoolProviderId(sel.providerId))
        )
        if (!validated.ok) return validated
      }
      const previous = getConvUiPrefs(conversationId).chat
      const changed = previous?.providerId !== sel.providerId || previous?.modelId !== sel.modelId
      // The active account and the account it points to share one session: switching between them keeps it.
      const sameAccount =
        !!previous?.providerId &&
        resolveAccountPoolProviderId(previous.providerId) === resolveAccountPoolProviderId(sel.providerId)
      const sessionChanged = !sameAccount || previous?.modelId !== sel.modelId
      const operation = reserveConversationOperation(conversationId, previous?.providerId ?? sel.providerId)
      if (!operation) return { ok: false, error: 'busy' }
      try {
        if (!conversationOperationIsCurrent(conversationId, operation)) return { ok: false, error: 'busy' }
        if (sessionChanged && isClaudeSubscriptionProvider(previous?.providerId)) {
          await deleteClaudeSessionForConversation(conversationId)
        }
        // Model changes retest image capability → clear the learned flag (imagesUnsupported).
        patchConvChat(conversationId, {
          providerId: sel.providerId,
          modelId: sel.modelId,
          ...(changed ? { imagesUnsupported: false } : {}),
        })
        if (choicesCarryToNewChats(conversationId)) rememberChatSelection(sel)
      } finally {
        releaseConversationOperation(conversationId, operation)
      }
    }
    return { ok: true }
  })
  deps.mhandle('chat:get-selection', (_e, conversationId: string) =>
    typeof conversationId === 'string' ? selectionFor(conversationId) : defaultSelection()
  )

  // Permission mode per conversation (full | ask | auto).
  deps.mhandle('chat:get-perm-mode', (_e, conversationId: string) =>
    typeof conversationId === 'string' ? permModeFor(conversationId) : 'ask'
  )
  deps.mhandle('chat:set-perm-mode', (_e, conversationId: string, mode: 'full' | 'ask' | 'auto') => {
    if (typeof conversationId === 'string' && (mode === 'full' || mode === 'ask' || mode === 'auto')) {
      patchConvChat(conversationId, { permMode: mode })
    }
    return { ok: true }
  })

  // Standard behavior mode per conversation.
  deps.mhandle('chat:get-mode', (_e, conversationId: string) =>
    typeof conversationId === 'string' ? modeFor(conversationId) : 'agent'
  )
  deps.mhandle('chat:set-mode', (_e, conversationId: string, mode: unknown) => {
    if (typeof conversationId !== 'string' || !conversationId || !getConversation(conversationId)) {
      return { ok: false, error: 'invalid-conversation' }
    }
    if (getConversation(conversationId)?.experience === 'maestro') {
      return { ok: false, error: 'maestro-experience' }
    }
    if (!isChatMode(mode)) return { ok: false, error: 'invalid-mode' }
    patchConvChat(conversationId, { mode })
    // Project conversations keep starting in Agent; only standalone chats carry the mode over.
    if (getConversation(conversationId)?.scope === 'standalone' && choicesCarryToNewChats(conversationId)) {
      rememberStandaloneChatMode(mode)
    }
    return { ok: true }
  })

  // Reasoning per conversation: raw provider effort or Maestrly namespaced sentinel. 'off'/empty = none.
  deps.mhandle('chat:get-reasoning', (_e, conversationId: string) => {
    const r = typeof conversationId === 'string' ? getConvUiPrefs(conversationId).chat?.reasoning : undefined
    // Picker never touched in this conversation (undefined) → inherit global default; otherwise honor its own value.
    return typeof r === 'string' && r.trim() ? r : defaultReasoningEffort()
  })
  deps.mhandle('chat:set-reasoning', async (_e, conversationId: string, effort: string) => {
    if (typeof conversationId === 'string' && typeof effort === 'string') {
      patchConvChat(conversationId, { reasoning: sanitizeEffort(effort) || 'off' })
    }
    return { ok: true }
  })

  // Fast/Priority per conversation for Codex. Default OFF; BYOK providers simply ignore the flag.
  deps.mhandle(
    'chat:get-fast-mode',
    (_e, conversationId: string) =>
      typeof conversationId === 'string' && getConvUiPrefs(conversationId).chat?.fastMode === true
  )
  deps.mhandle('chat:set-fast-mode', (_e, conversationId: string, enabled: boolean) => {
    if (typeof conversationId === 'string' && typeof enabled === 'boolean') {
      patchConvChat(conversationId, { fastMode: enabled })
    }
    return { ok: true }
  })

  // Tools PER CONVERSATION (app-tools + disabled MCP servers + image generation).
  deps.mhandle('chat:get-conv-tools', (_e, conversationId: string) => fleetChatGetConvTools(conversationId))
  deps.mhandle('chat:set-conv-tools', (_e, conversationId: string, patch: ChatConvToolsPatch) =>
    fleetChatSetConvTools(conversationId, patch)
  )

  // Edit last message + resend: truncate from the edited message seq and run a new turn.
  deps.mhandle(
    'chat:resend',
    async (
      event,
      payload: {
        conversationId: string
        fromMessageId: string
        text: string
        agentMentions?: StructuredAgentMentionDraft[]
      }
    ) => {
      const { conversationId, fromMessageId, text } = payload ?? {}
      // A released chat may be edited while it is idle; the reservation below keeps a running turn safe.
      if (botBlocksManualSend(conversationId))
        return { ok: false, error: 'Release this chat for your own messages before editing here.' }
      if (typeof conversationId !== 'string' || typeof fromMessageId !== 'string')
        return { ok: false, error: 'invalid-input' }
      if (chatMessageQueue.has(conversationId)) return { ok: false, error: 'busy' }
      const operation = reserveConversationOperation(conversationId, selectionFor(conversationId)?.providerId ?? null)
      if (!operation) return { ok: false, error: 'busy' }
      try {
        const cut = await truncateConversationForResend(conversationId, fromMessageId, operation)
        if (!cut.ok) return { ok: false, error: cut.error }
        // The EDITOR's `#agent` selection (occurrences with id/range) goes to startSend — SAME host-side
        // validation as chat:send (buildAgentMentionParts). Old agent-mention parts from the original
        // message are NOT automatically preserved: the user may have removed the chip in the editor.
        const agentMentions = Array.isArray(payload?.agentMentions) ? payload.agentMentions : undefined
        return await startSend(deps, event.sender, conversationId, text, cut.attachments, { operation }, agentMentions)
      } finally {
        releaseConversationOperation(conversationId, operation)
      }
    }
  )

  // Permissions.
  deps.mon(
    'chat:permission-respond',
    (_e, requestId: string, reply: 'once' | 'always' | 'reject', message?: string) => {
      if (typeof requestId !== 'string' || !['once', 'always', 'reject'].includes(reply)) return
      try {
        getBroker().reply({ requestId, reply, message })
      } catch (error) {
        // A stale prompt may offer an unsupported reply. Keep its gate pending without letting a
        // rejected decision escape this fire-and-forget IPC listener as an uncaught main-process error.
        console.warn('[chat] Permission reply failed:', error)
      }
    }
  )
  // ask_question (mark X): user answers (string[][]) → resolve the tool's blocked execute.
  deps.mon('chat:question-respond', (_e, toolCallId: string, answers: string[][]) => {
    if (typeof toolCallId === 'string') replyChatQuestion(toolCallId, Array.isArray(answers) ? answers : [])
  })
}

/** Aborts everything and completes only after the official app-server closes (idempotent quit/teardown). */
export function disposeChat(): Promise<void> {
  if (chatDisposePromise) return chatDisposePromise
  chatDisposePromise = (async () => {
    const coordinator = backgroundCoordinator
    coordinator?.dispose()
    backgroundCoordinator = null
    for (const controller of routingVoice.values()) controller.abort()
    chatMessageQueue.resetAll()
    const pendingSnapshot = [...pendingConversationOperations.values()]
    const reviewsDisposed = reviewService?.dispose() ?? Promise.resolve()
    for (const operation of pendingSnapshot) operation.controller.abort(new Error('Chat service is shutting down'))
    abortAllCodexEphemeralAttempts()
    const claudeAttempts = listClaudeAttempts()
    for (const attempt of claudeAttempts) attempt.abort(new Error('Chat service is shutting down'))
    // A sign-in ends only when its CLI exits; the identity transition awaited below waits for it.
    for (const manager of listClaudeSubscriptionManagers()) manager.cancelLogin()
    const snapshot = [...active.entries()]
    const ids = new Set(snapshot.map(([id]) => id))
    for (const [, run] of snapshot) run.controller.abort()
    if (broker) for (const id of ids) broker.rejectConversation(id)
    if (questionBroker) for (const id of ids) questionBroker.rejectConversation(id)
    await Promise.all([
      waitForRuns(snapshot.map(([, run]) => run)),
      waitForAllCodexEphemeralAttemptsBestEffort(pendingSnapshot.map((operation) => operation.done)),
      Promise.all([
        ...claudeAttempts.map((attempt) => attempt.done),
        ...snapshot.filter(([, run]) => isClaudeSubscriptionProvider(run.providerId)).map(([, run]) => run.done),
      ]),
      reviewsDisposed,
      maestroConfiguratorService.stop(),
      coordinator?.settled(),
    ])
    active.clear()
    pendingConversationOperations.clear()
    chatMessageQueue.resetAll()
    drainingMessageQueue.clear()
    clearAllChatSubscriptions()
    codexAccountUpdatedUnsubscribe?.()
    codexAccountUpdatedUnsubscribe = null
    githubCopilotAuthUpdatedUnsubscribe?.()
    githubCopilotAuthUpdatedUnsubscribe = null
    claudeAuthenticationRequiredUnsubscribe?.()
    claudeAuthenticationRequiredUnsubscribe = null
    grokAuthUpdatedUnsubscribe?.()
    grokAuthUpdatedUnsubscribe = null
    subagentSessionUnsubscribe?.()
    subagentSessionUnsubscribe = null
    reviewService = null
    await codexExternalAccountRefreshPromise
    await githubCopilotIdentityTransitionPromise
    await claudeIdentityTransitionPromise
    await cursorAuth.dispose()
    await cursorCleanupPromise
    antigravityAuth.dispose()
    await grokIdentityTransitionPromise
    const grokProviderIds = listGrokSubscriptionManagers().map((manager) =>
      subscriptionProviderIdFor('grok-subscription', manager.accountId)
    )
    await Promise.all([
      ...listCodexSubscriptionManagers().map((manager) => manager.dispose()),
      ...listGitHubCopilotSubscriptionManagers().map((manager) => manager.dispose()),
      ...listClaudeSubscriptionManagers().map((manager) => Promise.resolve(manager.dispose())),
      disposeCursorSubscriptionManagers(),
      disposeAllAntigravitySubscriptionManagers(),
      closeAntigravityHostMcpServer(),
      disposeGrokSubscriptionManager(),
      disposeMcpRuntime(),
    ])
    disposeEphemeralToolImages()
    clearEphemeralToolMedia()
    for (const providerId of grokProviderIds) invalidateProvider(providerId)
  })()
  return chatDisposePromise
}

/**
 * Usable models of one provider/account slot, honoring authentication and the user's hidden-model filter unless
 * `includeHidden`. Shared by the model picker IPC and conversation dispatch validation. Claude aliases (`opus`) and
 * the ids they resolve to (`claude-opus-5-5`) are separate rows: an alias follows the runtime, an id stays pinned, and
 * the hidden-model filter names each one.
 */
export async function listChatProviderModels(
  providerId: string,
  options: { force?: boolean; includeHidden?: boolean } = {}
): Promise<string[]> {
  const accountProviderId = resolveAccountPoolProviderId(providerId)
  const force = options.force === true
  const includeHidden = options.includeHidden === true
  const visible = (models: string[]) => {
    if (includeHidden === true) return models
    const hidden = new Set(getHiddenChatModels()[accountProviderId] ?? [])
    return hidden.size === 0 ? models : models.filter((model) => !hidden.has(model))
  }
  const accountId = subscriptionAccountId(accountProviderId)
  if (isCodexSubscriptionProvider(providerId)) {
    const status = await codexAuthStatus({ force, refreshToken: false }, undefined, accountId)
    if (!status.authenticated) return []
    const models = await getCodexSubscriptionManager(accountId).listModels(force)
    return visible(
      models.filter((model) => !model.hidden && model.inputModalities.includes('text')).map((model) => model.id)
    )
  }
  if (isGitHubCopilotSubscriptionProvider(providerId)) {
    const status = await githubCopilotAuthStatus(force, accountId)
    if (!status.authenticated) return []
    try {
      const models = await getGitHubCopilotSubscriptionManager(accountId).listModels(force)
      return visible(models.filter((model) => model.policy?.state !== 'disabled').map((model) => model.id))
    } catch (error) {
      throw new Error(githubCopilotErrorMessage(error))
    }
  }
  if (isClaudeSubscriptionProvider(providerId)) {
    const status = await claudeAuthStatus(force, accountId)
    if (!status.authenticated) return []
    try {
      const models = await getClaudeSubscriptionManager(accountId).listModels(undefined, force)
      return visible(models.map((model) => model.value))
    } catch (error) {
      throw new Error(claudeSubscriptionErrorMessage(error))
    }
  }
  if (isCursorSubscriptionProvider(providerId)) {
    if (!validSubscriptionAccountId('cursor-subscription', accountId)) return []
    const status = await cursorAuthStatus(force, accountId)
    if (!status.authenticated) return []
    try {
      return visible((await getCursorSubscriptionManager(accountId).listModels(force)).map((model) => model.id))
    } catch (error) {
      throw new Error(cursorSdkErrorMessage(error))
    }
  }
  if (isAntigravitySubscriptionProvider(providerId)) {
    if (!validSubscriptionAccountId('antigravity-subscription', accountId)) return []
    if (!antigravityAuth.status(accountId).authenticated) return []
    try {
      return visible((await getAntigravitySubscriptionManager(accountId).listModels(force)).map((model) => model.id))
    } catch (error) {
      throw new Error(antigravityErrorMessage(error).message)
    }
  }
  if (isGrokSubscriptionProvider(providerId)) {
    const status = await grokAuthStatus(force, accountId)
    if (!status.authenticated) return []
    try {
      return visible((await getGrokSubscriptionManager(accountId).listModels(force)).map((model) => model.id))
    } catch (error) {
      throw new Error(grokSubscriptionErrorMessage(error))
    }
  }
  return visible(await filterChatModels(await fetchModels(providerId, force)))
}

/**
 * Settings the next turn of `conversationId` would use (selection, effective effort and Fast). Inheritance source
 * for conversations started from it; null when no provider/model is configured.
 */
export function conversationExecutionSettings(conversationId: string): ConversationDispatchSettings | null {
  const selection = selectionFor(conversationId)
  if (!selection?.providerId || !selection.modelId) return null
  const prefs = getConvUiPrefs(conversationId).chat
  const reasoning =
    typeof prefs?.reasoning === 'string' && prefs.reasoning.trim() ? prefs.reasoning : defaultReasoningEffort()
  return {
    providerId: selection.providerId,
    modelId: selection.modelId,
    reasoning: reasoning || 'off',
    fastMode: prefs?.fastMode === true,
  }
}

/** Settings persisted on a conversation, without defaults; used to verify what a destination will really run. */
export function persistedConversationSettings(conversationId: string): ConversationDispatchSettings | null {
  const prefs = getConvUiPrefs(conversationId).chat
  if (!prefs?.providerId || !prefs.modelId) return null
  return {
    providerId: prefs.providerId,
    modelId: prefs.modelId,
    reasoning: typeof prefs.reasoning === 'string' && prefs.reasoning ? prefs.reasoning : 'off',
    fastMode: prefs.fastMode === true,
  }
}

/** Capability snapshot of one provider/model pair, from the same sources as the pickers. */
export interface DispatchModelCapability {
  /** The provider lists the model for an authenticated account. */
  available: boolean
  reasoning: boolean
  /** Advertised efforts; empty when the model has no known effort axis. */
  reasoningEfforts: string[]
  nativeUltraMode: boolean
  /** True only when the model advertises Fast/Priority; unknown is false. */
  fastMode: boolean
}

export async function describeChatModelForDispatch(
  providerId: string,
  modelId: string
): Promise<DispatchModelCapability> {
  if (!selectableProviderExists(listAvailableChatProviders(), providerId)) {
    return { available: false, reasoning: false, reasoningEfforts: [], nativeUltraMode: false, fastMode: false }
  }
  const models = await bestEffortWithin(
    listChatProviderModels(providerId, { includeHidden: true }).catch(() => [] as string[]),
    10_000,
    [] as string[]
  )
  const [primary, fallback] = await Promise.all([
    bestEffortWithin(
      effectiveModelMeta(modelId, providerId)
        .then((result) => result.meta)
        .catch(() => null),
      5_000,
      null
    ),
    bestEffortWithin(
      runnerCapabilityMetaFallback(providerId, modelId).catch(() => null),
      5_000,
      null
    ),
  ])
  const advertised = primary?.reasoningEfforts?.length ? primary.reasoningEfforts : (fallback?.reasoningEfforts ?? [])
  const reasoningEfforts = [...new Set(advertised.map((effort) => effort.trim()).filter(Boolean))]
  return {
    available: models.includes(modelId),
    reasoning: primary?.reasoning === true || fallback?.reasoning === true || reasoningEfforts.length > 0,
    reasoningEfforts,
    nativeUltraMode: (primary?.nativeUltraMode ?? fallback?.nativeUltraMode) === true,
    fastMode: (primary?.fastModeCapability ?? fallback?.fastModeCapability) === true,
  }
}

/**
 * First turn of a conversation started from another one. The seed is host-generated input: it never registers a
 * human origin, so it cannot authorize further dispatch. `visible` keeps the task statement as an attributed user
 * bubble; plan handoffs stay internal like same-conversation plan execution.
 */
export async function startConversationDispatchTurn(input: {
  conversationId: string
  prompt: string
  dispatchId: string
  sourceConversationId: string
  visible: boolean
  /** Deliver this first turn's final answer back to the source when it ends. */
  reportBack?: boolean
}): Promise<{ ok: true } | { ok: false; error: string }> {
  if (!savedDeps) return { ok: false, error: 'chat-unavailable' }
  const wc = getMainWebContents()
  if (!wc) return { ok: false, error: 'desktop-window-unavailable' }
  const reportBack = input.reportBack === true
  try {
    const result = await startSend(savedDeps, wc, input.conversationId, input.prompt, undefined, {
      ...(input.visible ? {} : { internal: true }),
      ...(reportBack
        ? {
            hiddenParts: [conversationLinkFramingPart(tFor(getLocale(), 'prompts')('conversationLink.seedReportBack'))],
            // Lazy: the link service depends on this module.
            onOutcome: (outcome: InternalTurnOutcome) =>
              void import('../conversation-link-service')
                .then(({ getConversationLinkService }) => getConversationLinkService())
                .then((service) =>
                  service.relayDispatchResult({
                    dispatchId: input.dispatchId,
                    sourceConversationId: input.sourceConversationId,
                    conversationId: input.conversationId,
                    outcome,
                  })
                )
                .catch(() => undefined),
          }
        : {}),
      dispatchSeed: { dispatchId: input.dispatchId, sourceConversationId: input.sourceConversationId, reportBack },
    })
    return result.ok ? { ok: true } : { ok: false, error: result.error ?? 'unavailable' }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

/** Model-only framing for a turn started by another conversation; the bubble shows only what the agent wrote. */
function conversationLinkFramingPart(text: string): MessagePart {
  return hiddenTextPart('conversation-message.md', text)
}

/**
 * Adds a message to the conversation from outside its turn: what a backstage turn tells the person, or what the app
 * tells on its behalf. The model already has it in the turn that wrote it, so it stays out of its context.
 */
export function postPersonNote(
  conversationId: string,
  note: { turnMessageId?: string | null; text: string; error?: string; errorCode?: ChatMessage['errorCode'] }
): void {
  const [last] = listChatMessagesPage(conversationId, { limit: 1, space: 'conversation' }).messages
  // A failure that repeats for each return in the queue is one piece of news.
  if (note.error && last && isPersonNote(last) && last.error === note.error) return
  const message: StoredChatMessage = {
    id: randomUUID(),
    conversationId,
    role: 'assistant',
    parts: [{ type: 'text', id: randomUUID(), text: note.text }],
    mode: 'maestro',
    finishReason: 'stop',
    executionScope: { kind: 'person-note', turnMessageId: note.turnMessageId ?? '' },
    ...(note.error ? { error: note.error } : {}),
    ...(note.errorCode ? { errorCode: note.errorCode } : {}),
    createdAt: Date.now(),
  }
  upsertChatMessage(message)
  const event = { kind: 'message-added', message: toPublicChatMessage(message) } satisfies ChatStreamEvent
  sendChatEvent(queueDrainWebContents(conversationId), `chat:delta:${conversationId}`, event)
}

/** A worker's return could not start its turn and will not be tried again: without a word, the swarm would just stop. */
export function reportMaestroReturnFailure(conversationId: string, reason: string): void {
  if (!getConversation(conversationId)) return
  postPersonNote(conversationId, {
    text: tFor(getLocale(), 'prompts')('maestroBackstage.returnFailed'),
    error: reason,
  })
  // An idle conversation has no status change to tell it: go through one.
  savedDeps?.emitStatus(conversationId, 'working', { silent: true, quiet: true })
  updateConversationStatus(conversationId, 'error')
  savedDeps?.emitStatus(conversationId, 'error')
}

/** Text the model reads with a message and the transcript never shows. */
function hiddenTextPart(name: string, text: string): MessagePart {
  return { type: 'file', id: randomUUID(), name, mediaType: 'text/markdown', kind: 'text', data: text, hidden: true }
}

export interface ConversationPeerTurnInput {
  maestroManifest?: string
  maestroReturns?: MaestroReturnOrigin[]
  conversationId: string
  /** Journal id of the message being delivered. */
  messageId: string
  fromConversationId: string
  fromConversationName: string
  kind: ConversationPeerMessageKind
  body: string
  hop: number
  /** The sender wants this turn's final answer (messages only). */
  reportBack: boolean
  resultStatus?: ConversationTurnResultStatus
  onOutcome?: (outcome: InternalTurnOutcome) => void
}

/**
 * Deliver a message from another conversation as a turn here. It is a visible user bubble attributed to the sender,
 * not `internal`, so every guard of a manual send still applies (bot chats, Kanban web chats, executors, busy). The
 * turn is linked, never human: it cannot start conversations and talks only to linked conversations.
 */
export async function startConversationPeerTurn(
  input: ConversationPeerTurnInput
): Promise<{ ok: true } | { ok: false; error: string }> {
  if (!savedDeps) return { ok: false, error: 'chat-unavailable' }
  const wc = getMainWebContents()
  if (!wc) return { ok: false, error: 'desktop-window-unavailable' }
  const t = tFor(getLocale(), 'prompts')
  const params = { from: input.fromConversationName, fromId: input.fromConversationId }
  const framing =
    input.maestroReturns && input.maestroReturns.length > 1
      ? t('conversationLink.batch') + '\n' + input.maestroManifest
      : input.kind === 'message'
        ? t('conversationLink.message', {
            ...params,
            reply: t(input.reportBack ? 'conversationLink.replyAutomatic' : 'conversationLink.replyManual'),
          })
        : input.kind === 'report'
          ? t('conversationLink.report', params)
          : t('conversationLink.result', { ...params, status: input.resultStatus ?? 'success' })
  try {
    const result = await startSend(savedDeps, wc, input.conversationId, input.body, undefined, {
      hiddenParts: [conversationLinkFramingPart(framing)],
      peerMessage: {
        maestroReturns: input.maestroReturns,
        messageId: input.messageId,
        fromConversationId: input.fromConversationId,
        fromConversationName: input.fromConversationName,
        kind: input.kind,
        hop: input.hop,
        reportBack: input.kind === 'message' && input.reportBack,
      },
      ...(input.onOutcome ? { onOutcome: input.onOutcome } : {}),
    })
    return result.ok ? { ok: true } : { ok: false, error: result.error ?? 'unavailable' }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

type SteeringResult = Awaited<ReturnType<ActiveSteering['steer']>>
type AssistantPeer = { fromConversationId: string; fromConversationName: string }

// chat_messages.id is global. Also reserve ids across the transport await and keep
// ambiguous receipts fenced for this process even if no row could be written.
const steeringReservations = new Set<string>()

function validInstruction(input: VoiceInstruction): boolean {
  return (
    typeof input?.conversationId === 'string' &&
    !!input.conversationId.trim() &&
    typeof input.id === 'string' &&
    /^[a-zA-Z0-9_-]{8,128}$/.test(input.id) &&
    typeof input.text === 'string' &&
    !!input.text.trim() &&
    input.text.length <= 200_000
  )
}

function deliveryDenied(conversationId: string): string | undefined {
  if (!savedDeps || chatDisposePromise) return 'chat-unavailable'
  // Stop clears the queue synchronously and its aborted execution never drains it.
  if (
    active.get(conversationId)?.controller.signal.aborted ||
    pendingConversationOperations.get(conversationId)?.controller.signal.aborted ||
    routingVoice.get(conversationId)?.signal.aborted
  )
    return 'cancelled'
  const conv = getConversation(conversationId)
  if (!conv || conv.archived) return 'invalid-conversation'
  if (isBotMode() || botBlocksManualSend(conversationId)) return 'bot-locked'
  if (remoteChatPolicy(conversationId) || autonomousPolicy(conversationId)) return 'executor-active'
  if (reviewService?.lockFor(conversationId)) return 'review-active'
  if (cwdLeaseOwner(conv.cwd)) return 'cwd-locked'
}

function matchesInstruction(message: StoredChatMessage | null, text: string, peer?: AssistantPeer): boolean {
  return (
    !!message &&
    message.role === 'user' &&
    !message.botName &&
    !message.internal &&
    (peer
      ? message.source === 'conversation-message' &&
        message.peer?.fromConversationId === peer.fromConversationId &&
        message.peer.kind === 'message' &&
        message.peer.messageId === message.id
      : !message.source) &&
    message.parts.some((part) => part.type === 'text' && part.text === text)
  )
}

/** Shared by typed prompts, direct speech and an already authorized local assistant relay. */
async function steerInstruction(
  input: VoiceInstruction,
  source: 'typed' | 'voice' | AssistantPeer
): Promise<SteeringResult> {
  const peer = typeof source === 'object' ? source : undefined
  const { conversationId, id, text } = input
  if (steeringReservations.has(id)) return 'uncertain'
  if (getMessageSeq(id) != null) {
    const existing = getChatMessage(conversationId, id)
    return matchesInstruction(existing, text, peer) &&
      (existing?.steering?.status === 'queued' || existing?.steering?.status === 'consumed')
      ? 'accepted'
      : 'uncertain'
  }
  const run = active.get(conversationId)
  const control = run?.steering
  if (
    !run ||
    !control ||
    run.steeringInFlight ||
    run.controller.signal.aborted ||
    !run.steeringMode ||
    // Maestro must keep its human dispatch grant. Leave relays in the durable peer queue.
    (peer && run.steeringMode === 'maestro') ||
    run.steeringMode !== behaviorFor(conversationId) ||
    run.steeringPermission !== permModeFor(conversationId) ||
    run.botTurn ||
    currentMaestroWorkerTurn(conversationId) ||
    deliveryDenied(conversationId) ||
    chatMessageQueue.has(conversationId) ||
    pendingConversationOperations.get(conversationId)?.compacting ||
    getPendingPlan(conversationId) ||
    getBroker().pendingFor(conversationId).length ||
    getQuestionBroker().pendingQuestionsFor(conversationId).length ||
    hasHookEvent(conversationId, behaviorFor(conversationId), 'UserPromptSubmit') ||
    hooksActive({ conversationId, mode: run.steeringMode }) ||
    parseSkillInvocation(text) ||
    findAgentMentions(text).length
  )
    return 'target-unavailable'

  const origin = currentHumanTurnOrigin(conversationId)
  if (origin?.token !== run) return 'target-unavailable'
  const framing = peer
    ? tFor(getLocale(), 'prompts')('conversationLink.message', {
        from: peer.fromConversationName,
        fromId: peer.fromConversationId,
        reply: '',
      }) + '\n'
    : ''
  const message: ChatMessage = {
    id,
    conversationId,
    role: 'user',
    parts: [...(peer ? [conversationLinkFramingPart(framing)] : []), { type: 'text', id: randomUUID(), text }],
    ...(peer
      ? {
          source: 'conversation-message' as const,
          peer: { ...peer, messageId: id, kind: 'message' as const },
        }
      : {}),
    steering: { status: 'queued' },
    createdAt: Date.now(),
  }

  steeringReservations.add(id)
  run.steeringInFlight = id
  // A relay must not exercise the original human turn's grant. Revoke before the
  // transport can see it, restoring only on an explicit rejection of this same run.
  if (peer) clearHumanTurnOrigin(conversationId, run)
  try {
    let result: SteeringResult
    try {
      result = await bestEffortWithin(control.steer(framing + text, id), 30_000, 'uncertain')
    } catch {
      result = 'uncertain'
    }
    if (result === 'target-unavailable' && !run.failedSteeringMessageIds.has(id)) {
      steeringReservations.delete(id)
      run.consumedSteeringIds.delete(id)
      run.consumedSteeringAnchors.delete(id)
      if (peer && active.get(conversationId) === run && !origin.signal.aborted) recordHumanTurnOrigin(origin)
      return result
    }
    // Never resurrect history after a late reply to a stopped, cleared or replaced turn.
    if (active.get(conversationId) !== run || run.controller.signal.aborted) return 'uncertain'
    if (run.failedSteeringMessageIds.has(id)) {
      message.steering = { status: 'failed', unconfirmed: true }
    } else {
      const consumedAnchor = run.consumedSteeringAnchors.get(id)
      if (consumedAnchor) {
        message.steering = {
          status: 'consumed',
          assistantMessageId: consumedAnchor.assistantMessageId,
          afterPartId: consumedAnchor.afterPartId,
        }
      }
    }
    if (result === 'accepted' && getMessageSeq(id) == null) {
      try {
        upsertChatMessage(message)
        steeringReservations.delete(id)
        if (message.steering?.status === 'queued' || message.steering?.status === 'consumed')
          run.acceptedSteering.set(id, source === 'voice' ? input : null)
      } catch {
        chatDiag({ kind: 'steering-service', conv: conversationId, result: 'accepted-persistence-failed' })
        result = 'uncertain'
      }
    } else {
      // A timeout is visible but never added to model history for implicit replay.
      message.steering = { status: 'failed', unconfirmed: true }
      result = 'uncertain'
    }
    run.send(`chat:delta:${conversationId}`, { kind: 'steering-accepted', message } satisfies ChatStreamEvent)
    return run.failedSteeringMessageIds.has(id) ? 'uncertain' : result
  } catch {
    return 'uncertain'
  } finally {
    run.steeringInFlight = undefined
    run.consumedSteeringAnchors.delete(id)
    run.failedSteeringMessageIds.delete(id)
  }
}

/** Main-process only. The local link service authorizes and journals the send first. */
export async function trySteerAssistantMessage(
  input: AssistantPeer & {
    conversationId: string
    messageId: string
    text: string
  }
): Promise<SteeringResult> {
  const instruction = { conversationId: input?.conversationId, text: input?.text, id: input?.messageId }
  if (
    !validInstruction(instruction) ||
    voicePending(input.messageId) ||
    typeof input.fromConversationId !== 'string' ||
    !isAssistantRoleConversation(input.fromConversationId) ||
    input.fromConversationId === input.conversationId ||
    typeof input.fromConversationName !== 'string' ||
    !input.fromConversationName.trim() ||
    input.fromConversationName.length > 200
  )
    return 'target-unavailable'
  return steerInstruction(instruction, {
    fromConversationId: input.fromConversationId,
    fromConversationName: input.fromConversationName,
  })
}

async function startVoice(
  wc: WebContents,
  input: VoiceInstruction,
  signal: AbortSignal,
  admitted: () => void
): Promise<{ ok: boolean; error?: string }> {
  const { conversationId, id, text } = input
  const denied = deliveryDenied(conversationId)
  if (!savedDeps || denied || signal.aborted) return { ok: false, error: denied ?? 'cancelled' }
  // Reserve before the first await (model fallback and standalone directory preflight).
  const operation = reserveConversationOperation(conversationId, selectionFor(conversationId)?.providerId ?? null)
  if (!operation) return { ok: false, error: 'busy' }
  try {
    return await startSend(savedDeps, wc, conversationId, text, undefined, {
      operation,
      voice: { id, signal, admitted },
    })
  } finally {
    releaseConversationOperation(conversationId, operation)
  }
}

function queueVoice(input: VoiceInstruction, first = false): VoiceReceipt {
  const { conversationId, text, id } = input
  const denied = deliveryDenied(conversationId)
  if (denied) return { status: 'failed', error: denied }
  const result = chatMessageQueue.enqueue(conversationId, { id, text, voice: true, first })
  if (!result.ok) return { status: 'failed', error: result.error }
  if (result.duplicate) return { status: 'failed', error: 'duplicate-id' }
  publishChatQueue(conversationId)
  return { status: 'queued', messageId: id }
}

async function routeVoice(wc: WebContents, input: VoiceInstruction, admitted: () => void): Promise<VoiceReceipt> {
  const { conversationId, id, text } = input
  const denied = deliveryDenied(conversationId)
  if (denied) return { status: 'failed', error: denied }
  if (steeringReservations.has(id)) return { status: 'uncertain', error: 'steering-uncertain' }
  if (getMessageSeq(id) != null) {
    if (active.get(conversationId)?.acceptedSteering.get(id) === null)
      return { status: 'failed', error: 'duplicate-id' }
    const saved = getChatMessage(conversationId, id)
    if (!matchesInstruction(saved, text)) return { status: 'failed', error: 'duplicate-id' }
    if (saved?.steering?.unconfirmed) return { status: 'uncertain', error: 'steering-uncertain' }
    if (saved?.steering?.status === 'failed') return { status: 'failed', error: 'steering-failed' }
    return { status: saved?.steering ? 'steered' : 'started', messageId: id }
  }
  if (
    chatMessageQueue.has(conversationId) ||
    routingVoice.has(conversationId) ||
    drainingMessageQueue.has(conversationId)
  ) {
    const receipt = queueVoice(input)
    if (!isChatConversationRunning(conversationId)) setImmediate(() => void drainChatQueue(conversationId))
    return receipt
  }
  const routing = new AbortController()
  routingVoice.set(conversationId, routing)
  try {
    if (!isRemoteUiTarget(wc) && active.has(conversationId)) {
      const result = await steerInstruction(input, 'voice')
      if (result === 'accepted') return { status: 'steered', messageId: id }
      if (result !== 'target-unavailable') return { status: 'uncertain', error: 'steering-uncertain' }
    }
    if (routing.signal.aborted) return { status: 'failed', error: 'cancelled' }
    if (!isChatConversationRunning(conversationId)) {
      // The assistant window is not necessarily the renderer subscribed to a transferred chat.
      const target = isRemoteUiTarget(wc)
        ? wc
        : (chatSubscribersOf(conversationId).find((sub) => !isRemoteUiTarget(sub) && !sub.isDestroyed()) ?? wc)
      const result = await startVoice(target, input, routing.signal, admitted)
      if (result.ok) return { status: 'started', messageId: id }
      if (routing.signal.aborted) return { status: 'failed', error: 'cancelled' }
      if (result.error !== 'busy' || !isChatConversationRunning(conversationId))
        return { status: 'failed', error: result.error ?? 'send-failed' }
    }
    // No earlier item existed when this attempt started. Later arrivals may already be queued.
    return queueVoice(input, true)
  } finally {
    routingVoice.delete(conversationId)
    if (chatMessageQueue.has(conversationId) && !isChatConversationRunning(conversationId))
      setImmediate(() => void drainChatQueue(conversationId))
  }
}

// The authenticated desktop bridge can start a turn or queue it. Never steer a running host turn.
export async function deliverRemoteVoiceInstruction(wc: WebContents, input: VoiceInstruction): Promise<VoiceReceipt> {
  if (!validInstruction(input) || !isRemoteMain(wc) || wc.isDestroyed())
    return { status: 'failed', error: 'remote-unavailable' }
  return deliverOnce(input, (admitted) => routeVoice(wc, input, admitted))
}

export async function deliverVoiceInstruction(wc: WebContents, input: VoiceInstruction): Promise<VoiceReceipt> {
  if (!validInstruction(input)) return { status: 'failed', error: 'invalid-input' }
  if (!wc || wc.isDestroyed() || isRemoteUiTarget(wc)) return { status: 'failed', error: 'desktop-window-unavailable' }
  const instruction = { id: input.id, conversationId: input.conversationId, text: input.text }
  return deliverOnce(instruction, (admitted) => routeVoice(wc, instruction, admitted))
}

/**
 * Sends `text` in a conversation as the person, from the window that shows it: a human turn, admitted as a message
 * typed in that window's composer would be (the assistant's Realtime voice passes on what the person said).
 */
export function sendChatAsPerson(
  wc: WebContents,
  conversationId: string,
  text: string
): Promise<{ ok: boolean; error?: string }> {
  if (!savedDeps) return Promise.resolve({ ok: false, error: 'unavailable' })
  return startSend(savedDeps, wc, conversationId, text)
}

/** Resolves once the conversation's current turn and pending operation (if any) have settled. */
export function waitForChatConversationSlot(conversationId: string): Promise<void> {
  return waitForConversationSlot(conversationId)
}

export function isChatConversationRunning(conversationId: string): boolean {
  return active.has(conversationId) || pendingConversationOperations.has(conversationId)
}

/**
 * Cuts a conversation for an edit of one of its messages (edit + resend): keeps that message's attachments (an edit
 * changes its text only), retires the runtimes' resumable state and removes the message and everything after it.
 *
 * Attachments are copied as BYTES before the cut, which deletes the old message's sidecars: reusing an `artifactId`
 * would point the new message to deleted files, so `startSend` writes new artifacts from the copies. `hidden` parts
 * from legacy @file mentions are excluded. The reference stays in the edited text. The caller holds the slot
 * `operation`. Nothing is removed when the slot was lost meanwhile (`busy`) or when the message is not in this
 * conversation (`message-not-found`): resending past a message that was never cut would save the edit beside it.
 */
export async function truncateConversationForResend(
  conversationId: string,
  fromMessageId: string,
  operation: PendingConversationOperation
): Promise<
  | { ok: true; attachments: ChatAttachmentInput[] }
  | { ok: false; error: 'busy' | 'message-not-found' | 'backstage-after' }
> {
  const [original] = getChatMessagesWithSeq(conversationId, [fromMessageId])
  if (!original) return { ok: false, error: 'message-not-found' }
  // The cut would remove reviews of work that stays merged in the branch, so neither side would know about it.
  if (hasBackstageAfter(conversationId, original.seq)) return { ok: false, error: 'backstage-after' }
  const attachments = await preserveResendAttachments(
    conversationId,
    original.message.parts.filter((p): p is Extract<MessagePart, { type: 'file' }> => p.type === 'file' && !p.hidden)
  )
  await deleteSubscriptionStateForConversation(conversationId, operation.controller.signal, {
    preserveClaude: isClaudeSubscriptionProvider(selectionFor(conversationId)?.providerId),
  })
  if (!conversationOperationIsCurrent(conversationId, operation)) return { ok: false, error: 'busy' }
  cancelBackgroundJob(conversationId, false)
  settleMaestroDecisionsBeforeCut(conversationId, original.seq)
  deleteChatMessagesFrom(conversationId, original.seq)
  // Editing a consumed mid-turn instruction also trims the assistant parts produced after it.
  if (
    original.message.steering?.status === 'consumed' &&
    typeof original.message.steering.assistantMessageId === 'string'
  ) {
    const assistant = getChatMessage(conversationId, original.message.steering.assistantMessageId)
    if (assistant?.role === 'assistant') {
      const cutIndex = resolveSteeringCutIndex(assistant.parts, original.message.steering.afterPartId)
      if (cutIndex === 0) deleteChatMessage(assistant.id)
      else if (cutIndex != null && cutIndex < assistant.parts.length) {
        updateChatMessageParts(conversationId, assistant.id, assistant.parts.slice(0, cutIndex))
      }
    }
  }
  publishBackgroundCompactionStatus(conversationId, backgroundCompactionStatus(conversationId))
  return { ok: true, attachments }
}

/** Host-only execution entry point: full chat engine and persistence, with an admission-safe handle. */
export async function startExecutorChatTurn(input: {
  conversationId: string
  prompt: string
  skipMemory?: boolean
  memoryQuery?: string
  attachments?: ChatAttachmentInput[]
  signal: AbortSignal
  remoteAdmission?: boolean
  botAdmission?: BotTurnAdmission
  routineRun?: ChatRoutineRunMeta
  /** Slot already held by the caller (a bot command reserves it before configuring the turn). */
  slot?: ChatConversationSlot
}): Promise<InternalTurnHandle> {
  if (!savedDeps) throw new Error('Chat service not initialized')
  const wc = getMainWebContents()
  if (!wc) throw new Error('Desktop window unavailable')
  let handle: InternalTurnHandle | undefined
  let admitted: ActiveRun | undefined
  const cancel = () => {
    admitted?.controller.abort()
    getBroker().rejectConversation(input.conversationId)
    getQuestionBroker().rejectConversation(input.conversationId)
  }
  input.signal.addEventListener('abort', cancel, { once: true })
  try {
    if (input.remoteAdmission && !remoteChatPolicy(input.conversationId))
      throw new Error('Remote chat policy is missing')
    const result = await startSend(savedDeps, wc, input.conversationId, input.prompt, input.attachments, {
      skipMemory: input.skipMemory,
      memoryQuery: input.memoryQuery,
      remoteAdmission: input.remoteAdmission,
      botAdmission: input.botAdmission,
      routineRun: input.routineRun,
      ...(input.slot ? { operation: input.slot.operation } : {}),
      runnerSignal: input.signal,
      runnerAdmission: (run) => {
        admitted = run
        if (input.signal.aborted) cancel()
        handle = {
          executionId: input.conversationId,
          conversationId: input.conversationId,
          assistantMessageId: () => run.messageId || null,
          done: run.outcome,
          cancel,
        }
      },
    })
    if (!result.ok || !handle)
      throw new Error(!result.ok ? (result.error ?? 'Execution unavailable') : 'Execution was not admitted')
    void handle.done.finally(() => input.signal.removeEventListener('abort', cancel))
    return handle
  } catch (error) {
    input.signal.removeEventListener('abort', cancel)
    throw error
  }
}
