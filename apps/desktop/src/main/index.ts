import { disposeMemoryExtraction } from './memory/extraction/scheduler'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { validateStandaloneConversationDirectory } from './standalone-conversation-service'
import { ensureAppOwnedExcludes } from './git-service'
import { isBotMode } from './fleet/instance/config'
import { startBotInstanceMode } from './fleet/instance'
import {
  applyRoutineLoginItem,
  isLoginItemSupported,
  shouldRunLocalRoutines,
  wasOpenedAtLoginForRoutines,
} from './routines/lifecycle'
import { registerRoutinesIpc } from './routines/ipc'
import { createRoutineRunner, type RoutineRunner } from './routines/runner'
import { createRoutineScheduler, type RoutineScheduler } from './routines/scheduler'
import {
  getRoutine,
  getRoutineSettings,
  getRun,
  listActiveRuns,
  listRoutines,
  setRoutineOwnerTimeZone,
  subscribeRoutinesChanged,
} from './routines/store'
import { hostGatewayAccess, isHeadlessInstance, isServerMode } from './remote-host/server/config'
import {
  ENVIRONMENT_BOT_ACCESS_CHANGED,
  HostBotAccess,
  registerEnvironmentBotAccessIpc,
} from './remote-host/server/bot-access'
import { createHostSources } from './remote-host/server/host-artifacts'
import { ARTIFACT_OPEN_REQUEST_CHANNEL } from '../shared/artifacts'
import { applyHeadlessDownloadsFolder, saveHeadlessDownloads } from './headless-downloads'
import { RemoteUiHub } from './remote-host/server/remote-ui-hub'
import { startServerHostMode } from './remote-host/server/start'
import { isSupportedLocale } from '../shared/locale'
import { environmentScreenBounds } from './fleet/instance/window-bounds'
import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  Menu,
  Tray,
  nativeImage,
  nativeTheme,
  powerMonitor,
  screen,
  session,
  shell,
  type MenuItemConstructorOptions,
  type IpcMainEvent,
  type IpcMainInvokeEvent,
} from 'electron'
import { resolvePreload } from './resolve-preload'
import { ChatWindowManager, registerChatWindowIpc } from './chat-window-manager'
import { killAllPtys } from './pty-manager'
import { stopAllConversationProcesses, stopConversationProcesses } from './process-ownership/conversation-processes'
import { conversationTempEntryName, initConversationTemp, sweepConversationTempDirs } from './chat/conversation-temp'
import {
  hasRunningTerminalCommand,
  initTerminalManager,
  setTerminalFloatFocuser,
  setTerminalPopupFocuser,
} from './terminal-manager'
import { hasAnyOwnedGroups } from './process-ownership/owned-groups'
import { installSystemQuitHandlers } from './system-quit'
import { settleLoad } from './web-contents-load'
import {
  safeWindowSend,
  setBroadcastMainWindow,
  broadcast,
  guardHandle,
  guardOn,
  focusMainWindow,
  sendToConversation,
  sendToMainTargets,
} from './window-ipc'
import { isRemoteUiTarget, sendToRemoteMains } from './remote-ui-targets'
import { ipcHandlerTable } from './remote-host/ipc-handler-table'
import { hostFsRoots, registerHostFsIpc } from './remote-host/host-fs'
import { hostRegistry, onHostEvent, onHostsChanged, originRole, registerHostsIpc } from './remote-host/client/ipc'
import { RemoteEditors } from './remote-host/client/editor'
import { loadRemoteVSCode, remoteVSCodeHandlers, restartRemoteVSCode } from './drawer/remote-vscode'
import { noteRemoteEditorActivity, setRemoteVSCodeHandlers, stopVSCodeServerIfIdle } from './drawer/vscode'
import { hostTransferEngine, registerHostTransfersIpc } from './host-transfers/ipc'
import { createLocalMoveEndpoint, type MoveEndpoint } from './conversation-move/endpoint'
import { registerConversationMoveEndpointIpc } from './conversation-move/endpoint-ipc'
import { MoveError } from './conversation-move/errors'
import { registerConversationMoveIpc } from './conversation-move/ipc'
import { restoreMoveEndpointLeases } from './conversation-move/leases'
import { createPackageRelay } from './conversation-move/relay'
import { createRemoteMoveEndpoint } from './conversation-move/remote-endpoint'
import { ConversationMoveService } from './conversation-move/service'
import { moveStagingDirectory, removeMoveStaging, sweepMoveStaging } from './conversation-move/staging'
import { LOCAL_HOST_ID, type HostId } from '../shared/host-key'
import { conversationTabAllowed, isRemoteConversation, setRemoteToolHosts } from './drawer-scope'
import { registerPerformanceWebContents } from './performance/metrics'
import { disposeMemoryReclaimer } from './performance/memory-reclaimer'
import { disposeOwnedProcesses } from './performance/owned-processes'
import { getMainLocale, setMainLocale, tMain } from './i18n'
import * as floatingManager from './floating-manager'
import * as popupManager from './popup-manager'
import { setHotkeyHandler, attachHotkeyCapture, attachConversationOpenFolderCapture } from './hotkeys'
import { attachMainWindowBrowserHotkeys, setBrowserShortcutHandlers } from './browser-hotkeys'
import { AgentRegistry } from './agent-registry'

import { initMemoryService, disposeMemory, migrateAllLegacyMemories } from './memory-service'
import { disposeMemoryIndexService, initMemoryIndexService } from './memory/index'
import { startHistoryIndexer, stopHistoryIndexer } from './chat/history-index/indexer'
import {
  runMlWorkerNativeSmoke,
  stopEmbeddingWorker as stopMlWorker,
  flushPendingEmbeddingWrites as flushPendingMemoryWrites,
  hasPendingEmbeddingWrites as hasPendingMemoryWrites,
} from './local-ml/embedding-service'
import { currentAsrSupport, stopAsrWorker } from './asr-service'
import { createWakeService } from './wake-service'
import { startWakeWorker, wakeAssetsReady } from './wake-worker-host'
import { fixPathForGuiApp } from './fix-path'
import { applyChannelIdentity, getChannelInfo, getInstanceId } from './channel'
import { captureProcessExit } from './crash-reporter'

import { registerPtyIpc } from './pty-ipc'
import { conversationMigrationService } from './conversation-migration/service'
import { isE2E } from './test-mode'

import { initAppImageIntegration } from './appimage-integration'
import { releaseInstanceLock, writeInstanceLock } from './instance-lock'
import {
  initPowerManager,
  onAgentStatus,
  isPreventSleepEnabled,
  setPreventSleepEnabled,
  releasePowerBlocker,
} from './power-manager'
import { initSelectionBridge, watchConversation, stopSelectionBridge } from './selection-bridge'
import { unwatchNotes, disposeNotes } from './notes/notes-service'
import { registerNotesIpc } from './notes/notes-ipc'
import { initPlanBroker, clearPlan, getPending as getPendingPlan, observePlanEvents, setPlanRecorder } from './plan-broker'
import { recordPlanDecision, recordStagedPlan } from './chat/plans/store'
import {
  initDrawer,
  flushPendingBrowserPersists,
  flushBrowserHistory,
  openBrowserTabFromShortcut,
  closeActiveBrowserTabFromShortcut,
  hardenBrowserSession,
  loadVSCode,
  navigateFocusedBrowser,
  navigateFocusedVSCode,
  reloadAllVSCode,
  showVSCodeLoading,
  showVSCodeLoadingAll,
  showVSCodeError,
  isVSCodeShowing,
  isVSCodePending,
  disposeDrawer,
  disposeConversation,
  setFloatFocuser,
  ensureViewFor,
  focusBrowserPopup,
  getPlacement,
  onPlacementChange,
  outOfSlotTabsOf,
} from './drawer-manager'
import { placeConversationBrowser } from './drawer/conversation-tile'
import { serverComputers } from './remote-host/server/computers-registry'
import {
  startVSCodeServer,
  restartVSCodeServer,
  getVSCodeUrl,
  getMergedSettingsJson,
  probeVSCode,
  waitForEditorReady,
  stopVSCodeServer,
  isVSCodeServerRunning,
  vscodeServerEndpoint,
  servedVSCodeCommit,
} from './vscode/vscode-server'
import { VSCodeWarmup } from './vscode/vscode-warmup'
import { loadFleetAccountOptions } from './fleet/instance/runtime'
import { setHostModelOptions } from './remote-host/server/mobile-api'
import { registerHostEditorIpc } from './remote-host/server/host-editor-ipc'
import { HostEditor } from './remote-host/server/host-editor'
import { HostFiles } from './remote-host/server/host-files'
import { registerPeerIpc } from './peer/ipc'
import { localPeerOs, startPeerHosting } from './peer/service'
import { requestVSCodeNavigation } from './vscode/vscode-navigation'
import { hasVSCodeBridgeInFlight, requestVSCodeMemorySnapshot } from './vscode/vscode-memory'
import { isVSCodeCliReady, hasStagedCliUpdate, fetchLatestServerCommit } from './vscode/vscode-cli-download'
import {
  initStore,
  listAllConversations,
  listAllConversationIds,
  listConversationsForAttention,
  updateConversationStatus,
  markConversationAttention,
  clearConversationAttention,
  getConversation,
  getConversationAttentionState,
  withDispatchOrigin,
  getWorkspace,
  getSoundSettings,
  getMaestroWorkerAlerts,
  getShortcutOpenMode,
  getLocale,
  setLocaleSetting,
  initLocaleOnFirstRun,
  initOnboardingFlag,
  getAppSetting,
  setAppSetting,
  type ConversationStatus,
  type FloatTab,
} from './store'
import {
  activeChatRunCount,
  disposeChat,
  getChatPermissionBroker,
  getChatQuestionBroker,
  getGlobalMaestroOrchestratorProfile,
  isChatConversationRunning,
  primeChatTurnSelection,
  registerChatIpc,
  resolveFrozenChatSelection,
  resumeBackgroundCompaction,
  stopChat,
} from './chat/service'
import { setConversationMaestroConfig } from './chat/maestro-config'
import { setMaestroSwarmListener } from './chat/maestro-swarm'
import { hasOpenMaestroDecision, maestroDecisionEvents, type MaestroDecisionEvent } from './chat/maestro-decisions'
import { emitChatHost } from './chat/host-events'
import { registerMaestroSwarmIpc } from './chat/maestro-swarm-ipc'
import { resolveMaestroStrategyProfile, setLastUsedMaestroStrategyProfile } from './chat/maestro-strategy-profiles'
import { registerUsageIpc } from './usage/usage-service'
import type { IpcRegistrar } from './ipc-registrar'

import { registerSettingsIpc, reloadShortcuts } from './settings-ipc'
import { registerWorkspaceIpc } from './workspace-ipc'
import { registerProjectSetupIpc } from './project-setup/ipc'
import { registerPluginIpc } from './plugins/ipc'
import { allRuntimeMcpServerIds } from './chat/mcp'
import {
  type McpOAuthBundle,
  type McpOAuthDescriptor,
  type McpOAuthTarget,
  sweepOrphanMcpOAuth,
} from './chat/mcp-oauth'
import { type McpOAuthStoreResult, registerMcpOAuthIpc } from './chat/mcp-oauth-ipc'
import { reconcilePluginsOnStartup } from './plugins/service'

import { registerPendingIpc } from './assistant/pending-host'
import { registerPlanIpc } from './plan-ipc'
import { getConversationDispatchService } from './conversation-dispatch-service'
import { registerDrawerIpc } from './drawer-ipc'
import { registerOrchestraIpc } from './orchestra-ipc'
import { setOrchestraListener } from './store/orchestra-events'
import { archiveConversation, type ConversationIpcDeps, registerConversationIpc } from './conversation-ipc'
import { isAssistantConversation, setAssistantConversationArchiver } from './assistant/assistant-conversation'
import { setAssistantRoleResolver } from './chat/harness/assistant-role'
import type { AssistantWindow } from './assistant/assistant-window'
import { createDesktopAssistantWindow } from './assistant/assistant-runtime'
import { registerAssistantIpc } from './assistant/assistant-ipc'
import { getAssistantSettings } from './assistant/assistant-settings'
import {
  parseAssistantArgv,
  registerAssistantShortcut,
  unregisterAssistantShortcut,
} from './assistant/assistant-shortcut'
import { type AssistantSettings, effectiveAssistantShortcut } from '../shared/assistant'
import { osFromPlatform } from '../shared/shortcuts'
import { createHostInvoker, HostUnavailableError } from './remote-host/host-invoker'
import { registerVoiceEndpoint } from './assistant/realtime/voice-endpoint'
import { setAssistantHostAccess } from './assistant/assistant-context'
import { createMaestroWorktreeConversation, deleteConversation, observeConversationChanges } from './workspace-service'
import { registerLocalConversationIpc } from './local-conversation/ipc'
import { registerTurnSnapshotIpc } from './turn-snapshots/ipc'
import { initTurnSnapshots } from './turn-snapshots/maintenance'
import { turnSnapshotsChangedChannel } from '../shared/turn-snapshots'
import { registerConversationMigrationIpc } from './conversation-migration/ipc'
import { registerMemoryIpc } from './memory-ipc'
import { registerReviewIpc } from './review-ipc'
import { openExternalTarget, registerAppIpc } from './app-ipc'
import { registerUpdateIpc } from './update-ipc'
import { configureUpdateService, disposeUpdateService, finishInstall, isInstalling } from './update-service'
import { registerLocalDataIpc } from './local-data/local-data-ipc'
import { maestroConfiguratorService } from './chat/maestro-configurator'
import { registerPerformanceIpc } from './performance/ipc'
import { registerSoundIpc } from './sound/ipc'
import { soundService } from './sound/service'
import { attachWindowNavigation } from './mouse-navigation'
import {
  cleanupOrphanRuntimeAssetTemps,
  disposeRuntimeAssetUpdates,
  startRuntimeAssetUpdates,
} from './runtime-assets/app-service'
import { cleanupToolOutputs } from './chat/tool-output-store'
import { cleanupToolImages } from './chat/tool-output'
import { attachmentPreviewRoot, clearAttachmentPreviews } from './chat/attachment-artifacts'
import { registerRuntimeAssetIpc } from './runtime-assets/ipc'
import { releaseAntigravityRuntimes } from './chat/antigravity-subscription/manager'
import { registerBotIpc } from './bot/ipc'
import { FLEET_OWNER_SEEN_FEATURE } from '@maestrly/bot-fleet-protocol'
import { fleetScopedRegistrar, registerFleetClientIpc } from './fleet/client/ipc'
import { registerFleetDesktopBridgeIpc } from './fleet/client/desktop-bridge-ipc'
import type { RunnerHost } from './fleet/client/runner-host'
import { registerAppRunner } from './fleet/client/runner-app'
import { registerFleetInstallerIpc } from './fleet/installer/ipc'
import { fleetInstallerService } from './fleet/installer/service'
import { ArtifactServers } from './artifacts/servers'
import { createDesktopSources } from './artifacts/sources'
import { botArtifactSource, createBotSources } from './fleet/instance/artifacts'
import { botRuntimeForConversation, getEnvironmentRuntime } from './fleet/instance'
import { fleetServers } from './fleet/client/servers'
import { fleetKey, isFleetServerId } from '../shared/fleet-servers'
import { handleFleetMediaProtocol } from './fleet/client/media-scheme'
import { appPolicyHeaders } from './content-security-policy'
import { isGenUiWidgetUrl } from '../shared/genui-widget'
import { handleGenUiWidgetProtocol } from './genui-widget-scheme'
import { registerPrivilegedSchemes } from './privileged-schemes'
import { noticeFleetDownload } from './fleet/client/download-notices'
import { AppNotifications } from './notifications/app-notifications'
import { notifyBotSeenOnGateway } from './notifications/bot-notices'
import { registerNotificationsIpc } from './notifications/ipc'
import {
  MaestroWaitingAttentionTracker,
  shouldSuppressMaestroWorkerStatus,
} from './notifications/maestro-worker-alerts'
import { remoteConversationLabel } from './remote-conversation-labels'
import type { SoundSettings } from '../shared/sound'
import { artifactsDataDir, getArtifactsService, setArtifactsService } from './artifacts'
import { createArtifactEventHandler } from './artifacts/activity'
import { playSound } from './platform'
import { ArtifactHostProcess, forkArtifactHostWorker } from './artifacts/host-process'
import { InviteVault } from './artifacts/invite-vault'
import { registerArtifactsIpc } from './artifacts/ipc'
import { ArtifactsService } from './artifacts/service'
import { captureArtifactThumbnail } from './artifacts/thumbnail-capture'
import { ThumbnailQueue } from './artifacts/thumbnail-queue'
import { LegacyArtifacts } from './artifacts/legacy'
import { createConversationFileScope } from './conversation-file-scope'
import { createBrowserTab, focusBrowserDrawer } from './drawer/browser'
import { registerFleetInstanceIpc } from './fleet/instance/ipc'
import { botHost } from './bot/host'

// Not __dirname: electron-vite adds its own to the bundle, which Rolldown does not rename this one around.
const moduleDir = import.meta.dirname
const isDev = !!process.env.ELECTRON_RENDERER_URL

// Isolate the application profile before acquiring locks or opening persistent stores.
applyChannelIdentity()
// Privileged schemes can only be declared before the app is ready.
registerPrivilegedSchemes()

// Disable hardware acceleration for the Linux configurations affected by Chromium GPU startup loops.
const isWaylandSession = !!process.env.WAYLAND_DISPLAY || process.env.XDG_SESSION_TYPE === 'wayland'
if (process.platform === 'linux' && (getChannelInfo().channel === 'dev' || isWaylandSession)) {
  app.disableHardwareAcceleration()
}

if (process.platform === 'linux') {
  const desktopToken = getChannelInfo().userDataDirName
  const linuxApp = app as typeof app & { setDesktopName?: (name: string) => void }
  linuxApp.setDesktopName?.(`${desktopToken}.desktop`)
  app.commandLine.appendSwitch('class', desktopToken)
  // The assistant's free voice: Chromium reads system voices on Linux only through speech-dispatcher, when asked to.
  app.commandLine.appendSwitch('enable-speech-dispatcher')
}

const registry = new AgentRegistry()

let mainWindow: BrowserWindow | null = null
let chatWindowManager: ChatWindowManager | null = null
/** System notifications and the app badge; none on a headless instance (a bot, or a server). */
let appNotifications: AppNotifications | null = null
/** The bots marked for the owner on this computer (see notifications/bot-attention). */
const BOT_ATTENTION_KEY = 'notifications.botAttention.v1'
let routineRunner: RoutineRunner | null = null
let routineScheduler: RoutineScheduler | null = null
let disposeRoutinesChanged: (() => void) | null = null
let initialLoginHideConsumed = false
let cancelProjectSetupsAndWait: (() => Promise<void>) | null = null
let disposeConversationMigrationIpc: (() => void) | null = null
let conversationMoveService: ConversationMoveService | null = null
let disposeConversationMoveIpc: (() => void) | null = null

/** The floating assistant window of this computer, created on first use; never on a headless instance. */
let assistantWindow: AssistantWindow | null = null
function assistant(): AssistantWindow | null {
  if (isHeadlessInstance()) return null
  assistantWindow ??= createDesktopAssistantWindow()
  return assistantWindow
}
let wakeService: ReturnType<typeof createWakeService> | null = null
function wake(): ReturnType<typeof createWakeService> | null {
  if (isHeadlessInstance()) return null
  wakeService ??= createWakeService({
    settings: getAssistantSettings,
    locale: getMainLocale,
    supported: () => currentAsrSupport().supported,
    modelReady: wakeAssetsReady,
    startWorker: startWakeWorker,
    onWake: () => {
      playSound('tink')
      void assistant()?.show({ listen: true })
    },
    sendState: (state) => {
      if (state.listening) void assistant()?.warm()
      assistantWindow?.send('assistant:wake-state', state)
    },
    logTranscripts: !app.isPackaged,
  })
  return wakeService
}
/** Reaches a remote host's handlers from this process, under the main window's origin. */
const hostInvoker = createHostInvoker({
  registry: () => hostRegistry(),
  mainWebContentsId: () => (mainWindow && !mainWindow.isDestroyed() ? mainWindow.webContents.id : null),
})
/** Why the assistant's global shortcut is not registered, when it is not. */
let assistantShortcutError: 'conflict' | 'unsupported' | null = null

function revealMainWindow(): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    if (mainWindow.isMinimized()) mainWindow.restore()
    mainWindow.show()
    mainWindow.focus()
  } else void createWindow()
}

function rebuildTrayMenu(): void {
  if (!appTray) return
  const t = tMain('main')
  const assistantOn = !isHeadlessInstance() && getAssistantSettings().enabled
  appTray.setContextMenu(
    Menu.buildFromTemplate([
      { label: 'Maestrly', click: revealMainWindow },
      ...(assistantOn ? [{ label: t('assistant.trayOpen'), click: () => void assistant()?.show() }] : []),
      { type: 'separator' },
      { label: t('assistant.trayQuit'), click: () => app.quit() },
    ])
  )
}

/** The global shortcut (or the toggle flag): it opens the window listening when the voice settings ask for it. */
function toggleAssistantFromShortcut(): Promise<void> | undefined {
  return assistant()?.toggle({ listen: getAssistantSettings().voice.shortcutListens })
}

/** Register the global shortcut and the tray entry the settings ask for; returns why the shortcut failed, if it did. */
function applyAssistantSettings(settings: AssistantSettings): 'conflict' | 'unsupported' | null {
  if (isHeadlessInstance()) return null
  const binding = settings.enabled ? effectiveAssistantShortcut(settings, osFromPlatform(process.platform)) : null
  const result = registerAssistantShortcut(binding, () => void toggleAssistantFromShortcut())
  assistantShortcutError = result.ok ? null : result.reason
  if (!settings.enabled) assistantWindow?.hide()
  rebuildTrayMenu()
  void wake()?.apply()
  return assistantShortcutError
}

/** Closing the main window only hides it while the assistant or local routines keep the app running in the background. */
function keepsRunningInBackgroundForRoutines(): boolean {
  if (isHeadlessInstance()) return false
  const settings = getRoutineSettings()
  return settings.keepRunning && listRoutines().some((routine) => routine.enabled)
}

function keepsRunningInBackground(): boolean {
  if (isHeadlessInstance()) return false
  const settings = getAssistantSettings()
  if (settings.enabled && settings.keepRunning) return true
  return keepsRunningInBackgroundForRoutines()
}

/** Events the main window shows about the profile; on a host, the main renderer of each connected computer too. */
const sendToWindow = (channel: string, payload?: unknown): void => {
  safeWindowSend(mainWindow, channel, payload)
  sendToRemoteMains(channel, payload)
}

const attentionChangeListeners = new Set<(conversationId: string) => void>()
const notifyAttentionChange = (conversationId: string): void => {
  for (const listener of [...attentionChangeListeners]) listener(conversationId)
}
const attentionSeenListeners = new Set<(conversationId: string) => void>()
const notifyAttentionSeen = (conversationId: string): void => {
  for (const listener of [...attentionSeenListeners]) listener(conversationId)
}
const emitConversationAttention = (conversationId: string, attention: boolean): void => {
  sendToWindow('conversation:attention', { conversationId, attention })
  if (!attention) {
    appNotifications?.conversations.seen(conversationId)
    notifyAttentionChange(conversationId)
  }
}

const maestroWaitingAttention = new MaestroWaitingAttentionTracker()

/** Stop live resources before a local reset without deleting repositories or conversation data. */
async function stopConversationLive(convId: string): Promise<void> {
  maestroWaitingAttention.forget(convId)
  clearPlan(convId)
  const stoppingChat = stopChat(convId)
  // After the chat: a command it started late would otherwise be missed.
  const stoppingProcesses = stoppingChat.catch(() => undefined).then(() => stopConversationProcesses(convId))
  floatingManager.disposeConversation(convId)
  popupManager.disposeConversation(convId)
  disposeConversation(convId)
  await Promise.all([stoppingChat, stoppingProcesses, unwatchNotes(convId)])
}

/**
 * In bot mode the main window is the environment screen: Maestrly's settings, kept in tile 0 of the environment
 * display (the other tiles hold the bots' browsers). On a smaller display it keeps inside the display.
 */
function placeEnvironmentScreen(window: BrowserWindow): void {
  if (window.isDestroyed()) return
  window.setBounds(environmentScreenBounds(screen.getPrimaryDisplay().bounds))
}

/** On a workspaces host, what it gives the bots of its server: created the first time it is asked for. */
let hostBots: HostBotAccess | null = null
function hostBotAccess(): HostBotAccess | null {
  if (!isServerMode()) return null
  hostBots ??= new HostBotAccess(hostGatewayAccess(), botHost, (botId) =>
    broadcast(ENVIRONMENT_BOT_ACCESS_CHANGED, { botId })
  )
  return hostBots
}

/** The server conversations of this computer publish artifacts to, as chosen in Settings → Artifacts. */
const ARTIFACTS_PUBLISH_SERVER_KEY = 'artifacts.publishServer'

// The artifact host on this computer, opened only for what earlier versions published here; created with the store.
let artifactHost: ArtifactHostProcess | null = null
let legacyArtifacts: LegacyArtifacts | null = null

function initArtifacts(): void {
  let thumbnails: ThumbnailQueue | null = null
  const vault = new InviteVault()
  // Each paired server hosts its own artifacts. Conversations of this computer publish to the one chosen in Settings →
  // Artifacts, by default the installed one, else the first paired.
  const servers = new ArtifactServers({
    servers: () => fleetServers.list().map(({ id, installed }) => ({ id, installed })),
    client: (id) => fleetServers.get(id),
    viewerPort: () => fleetInstallerService.artifactsViewerPort(),
    chosen: () => {
      const chosen = getAppSetting(ARTIFACTS_PUBLISH_SERVER_KEY)
      return isFleetServerId(chosen) ? chosen : null
    },
    name: (id) => {
      const connection = fleetServers.get(id)?.getConnection()
      if (!connection) return ''
      if (connection.hostname) return connection.hostname
      try {
        return connection.url ? new URL(connection.url).host : ''
      } catch {
        return connection.url ?? ''
      }
    },
  })
  if (!isBotMode()) {
    artifactHost = new ArtifactHostProcess({ fork: forkArtifactHostWorker, dataDir: artifactsDataDir })
    legacyArtifacts = new LegacyArtifacts({
      dataDir: artifactsDataDir,
      host: artifactHost,
      forgetPeople: (ids) => {
        for (const id of ids) vault.remove(id)
      },
      onState: (state) => broadcast('artifacts:legacy-state', state),
      onChanged: () => broadcast('artifacts:changed'),
    })
  }
  // A workspaces host is not paired with the server it runs on: it publishes there with the token the gateway gave it.
  const hostAccess = hostGatewayAccess()
  const sources = isBotMode()
    ? createBotSources((id) => {
        const bot = botRuntimeForConversation(id)
        return bot?.artifactsEnabled ? botArtifactSource(bot) : null
      })
    : isServerMode()
      ? createHostSources(hostAccess)
      : createDesktopSources({ servers: () => servers.entries(), publishing: () => servers.publishingId() })
  const onArtifactEvent = createArtifactEventHandler({ broadcast, soundSettings: getSoundSettings, playSound })
  if (!isBotMode())
    fleetServers.setupClients((client) => {
      client.onArtifactEvent = (event) => {
        void (servers.get(client.serverId)?.refresh() ?? Promise.resolve()).then(() => broadcast('artifacts:changed'))
        if ('artifactId' in event) onArtifactEvent(event)
        else broadcast('artifacts:changed')
      }
    })
  const service = new ArtifactsService({
    sources,
    emitChanged: () => broadcast('artifacts:changed'),
    servers: isHeadlessInstance() ? undefined : servers,
    choosePublishing: (id) => setAppSetting(ARTIFACTS_PUBLISH_SERVER_KEY, id),
    legacy: legacyArtifacts ?? undefined,
    botName: (id, serverId) => {
      const client = serverId ? fleetServers.get(serverId) : fleetServers.default()
      return client?.getSnapshot().bots.find((bot) => bot.id === id)?.name
    },
    vault,
    getConversation,
    workspaceName: (id) => getWorkspace(id)?.name,
    requestThumbnail: (id, version, options) => thumbnails?.request(id, version, options),
    captureSnapshot: captureArtifactThumbnail,
    resolveDirectory: async (conversation, relative) =>
      (await (await createConversationFileScope(conversation)).resolveBridgePath(relative)).target,
    openExternal: (url) => shell.openExternal(url),
    openInDrawer: (convId, url, activate) => {
      createBrowserTab(convId, url, { activate })
      if (activate) focusBrowserDrawer(convId)
    },
    // Only the main window of a computer showing the conversation acts on it; panels do not listen.
    openOnViewer: isServerMode()
      ? (convId, request) => sendToConversation(convId, ARTIFACT_OPEN_REQUEST_CHANNEL, request)
      : undefined,
  })
  setArtifactsService(service)
  thumbnails = new ThumbnailQueue({
    sourceUrl: (id, version) => service.thumbnailSourceUrl(id, version),
    capture: captureArtifactThumbnail,
    save: (id, version, image) => service.saveThumbnail(id, version, image),
    // Only a code: capture errors can carry the owner link, whose fragment holds a ticket.
    onError: (error) =>
      console.warn('[artifacts] thumbnail capture failed:', (error as { code?: unknown })?.code ?? 'unknown'),
  })
}

async function stopAllLiveWork(): Promise<void> {
  await botHost.stop()
  await legacyArtifacts?.dispose()
  await cancelProjectSetupsAndWait?.()
  for (const active of listActiveRuns()) {
    routineRunner?.stop(active.id)
    await routineRunner?.waitForRun(active.id)
  }
  if (!isE2E()) applyRoutineLoginItem(false)
  await Promise.all([
    ...listAllConversations().map((conversation) => stopConversationLive(conversation.id)),
    maestroConfiguratorService.stop(),
  ])
}

function openPopupGuarded(convId: string, tab: FloatTab): boolean {
  // A shortcut never opens a tool the conversation does not have.
  if (popupManager.isSuppressed() || !conversationTabAllowed(convId, tab)) return false
  popupManager.openPopup(convId, tab)
  return true
}

function openFloatingGuarded(convId: string, tab: FloatTab): boolean {
  if (popupManager.isSuppressed() || !conversationTabAllowed(convId, tab)) return false
  if (ensureViewFor(convId, tab) === false) return false
  if (tab === 'vscode') void loadVSCodeForConv(convId)
  floatingManager.detach(convId, tab)
  return true
}

function openByShortcutMode(convId: string, tab: FloatTab): boolean {
  if (floatingManager.focusFloatIfAny(convId, tab)) return true
  return getShortcutOpenMode() === 'floating' ? openFloatingGuarded(convId, tab) : openPopupGuarded(convId, tab)
}

function detachByShortcut(convId: string, tab: FloatTab): boolean {
  if (floatingManager.focusFloatIfAny(convId, tab)) return true
  popupManager.releasePopupForFloating(convId, tab)
  return openFloatingGuarded(convId, tab)
}

function openConversationFolderByShortcut(convId: string): boolean {
  if (isRemoteConversation(convId) || !getConversation(convId)) return false
  void openExternalTarget('conv', convId, 'finder').catch((error) => {
    console.error('[open-external]', 'finder', error)
  })
  return true
}

// Resolve the conversation directory when opening a cold editor popup.
// The editors of remote hosts' conversations, shown in this window's drawer (drawer/remote-vscode).
let remoteEditors: RemoteEditors | null = null
const remoteVSCodeDeps = () => ({ editors: remoteEditors!, settingsJson: getMergedSettingsJson })

// Downloads each new VS Code server in the background for whoever opens this computer's editor.
const vscodeWarmup = new VSCodeWarmup({
  stateFile: () => path.join(app.getPath('userData'), 'vscode-warmup.json'),
  now: Date.now,
  cliReady: isVSCodeCliReady,
  latestCommit: fetchLatestServerCommit,
  running: isVSCodeServerRunning,
  start: startVSCodeServer,
  waitReady: (timeoutMs) => waitForEditorReady(timeoutMs),
  servedCommit: () => servedVSCodeCommit(),
  stopIfIdle: () => void stopVSCodeServerIfIdle(),
  log: (message) => console.log('[vscode]', message),
})

/** This computer's editor server, started for someone who opens the editor here or from another computer. */
function startVSCodeServerForUse(): Promise<void> {
  vscodeWarmup.noteUse()
  return startVSCodeServer()
}

async function loadVSCodeFolder(convId: string, folder: string): Promise<void> {
  // A remote host's conversation opens the host's editor in its own folder there; the renderer's folder is ignored.
  if (isRemoteConversation(convId)) {
    if (remoteEditors && conversationTabAllowed(convId, 'vscode')) await loadRemoteVSCode(convId, remoteVSCodeDeps())
    return
  }
  const conversation = getConversation(convId)
  if (conversation?.scope === 'standalone') {
    const managed = await validateStandaloneConversationDirectory(conversation)
    if (folder !== managed) throw new Error('Unsafe standalone chat directory.')
  } else {
    // The bridge extension writes .maestrly sidecars into main checkouts too, not only app worktrees.
    void ensureAppOwnedExcludes(folder)
  }
  void watchConversation(convId, folder)

  // Without the CLI the editor was never set up here; otherwise a download can only be a new VS Code version.
  const firstSetup = !isVSCodeCliReady()
  if (firstSetup) showVSCodeLoading(convId, '', 'downloading')
  try {
    await startVSCodeServerForUse()
  } catch {
    showVSCodeError(convId)
    return
  }

  const settingsJson = await getMergedSettingsJson()
  const url = getVSCodeUrl(folder)
  if (isVSCodeShowing(convId, url)) {
    loadVSCode(convId, url, settingsJson)
    return
  }
  if (isVSCodePending(convId, url)) return

  const phase = await probeVSCode(800)
  if (phase === 'ready') {
    loadVSCode(convId, url, settingsJson)
    return
  }
  showVSCodeLoading(convId, url, phase === 'downloading' ? (firstSetup ? 'downloading' : 'updating') : 'starting')
  void waitForEditorReady().finally(() => loadVSCode(convId, url, settingsJson))
}

async function loadVSCodeForConv(convId: string): Promise<void> {
  // A remote host's conversation is not stored here: its editor opens the folder the host knows.
  if (isRemoteConversation(convId)) return loadVSCodeFolder(convId, '')
  const conv = getConversation(convId)
  if (conv) await loadVSCodeFolder(convId, conv.cwd)
}

let applyingCliUpdate = false
async function applyVSCodeUpdateOnIdle(): Promise<void> {
  if (applyingCliUpdate || !hasStagedCliUpdate() || !isVSCodeServerRunning()) return
  applyingCliUpdate = true
  try {
    showVSCodeLoadingAll('restarting')
    await restartVSCodeServer()
    const settingsJson = await getMergedSettingsJson()
    await waitForEditorReady().catch(() => {})
    reloadAllVSCode(getVSCodeUrl, settingsJson)
  } catch {
    /* Best effort: retry on the next blur event. */
  } finally {
    applyingCliUpdate = false
  }
}

function broadcastStatus(payload: {
  agentId: string
  status: string
  alert?: boolean
  maestroWorker?: boolean
  suppressAttention?: boolean
}): void {
  const isRoutineRun = routineRunner?.handlesConversation(payload.agentId) === true
  const suppressAttention = payload.suppressAttention === true
  // The registry emits ready/error only when a turn ends, asking once per question, and waiting once per approval the
  // turn needs: each needs the person. The host keeps the mark so that seeing it on one computer clears it on every
  // other. Routine runs are notified through `routines:toast`, not generic conversation alerts. Quiet Maestro worker
  // turns stay silent on completion/failure while still alerting on permission prompts and clearing once resolved.
  let attention = false
  let clearMaestroWaiting = false
  if (
    !isRoutineRun &&
    !suppressAttention &&
    (payload.status === 'ready' ||
      payload.status === 'error' ||
      payload.status === 'asking' ||
      payload.status === 'waiting')
  ) {
    try {
      attention = markConversationAttention(payload.agentId)
      if (attention) {
        maestroWaitingAttention.recordPromptMark(
          payload.agentId,
          payload.status,
          payload.maestroWorker === true,
          getMaestroWorkerAlerts()
        )
      }
    } catch {
      /* The conversation may no longer exist in the store. */
    }
  } else {
    clearMaestroWaiting = maestroWaitingAttention.consumeClear(payload.agentId, payload.status, suppressAttention)
  }
  const outgoing = {
    agentId: payload.agentId,
    status: payload.status,
    ...(payload.alert !== undefined || isRoutineRun || suppressAttention
      ? { alert: isRoutineRun || suppressAttention ? false : payload.alert }
      : {}),
    // Windows mark an ended turn as unread on their own: this one is not news.
    ...(suppressAttention ? { quiet: true } : {}),
  }
  sendToWindow('agent:status', outgoing)
  if (assistantWindow?.conversationId() === payload.agentId) assistantWindow.send('agent:status', outgoing)
  if (attention) sendToWindow('conversation:attention', { conversationId: payload.agentId, attention: true })

  onAgentStatus(payload.agentId, payload.status)

  try {
    updateConversationStatus(payload.agentId, payload.status as ConversationStatus)
  } catch {
    /* The conversation may no longer exist in the store. */
  }

  if (clearMaestroWaiting) {
    try {
      if (clearConversationAttention(payload.agentId)) emitConversationAttention(payload.agentId, false)
    } catch {
      /* The conversation may no longer exist in the store. */
    }
    notifyAttentionSeen(payload.agentId)
  }
}

/** A conversation's name and project for a notification; a remote host's is named as the window lists it. */
function notificationLabel(convId: string): { name: string; projectName?: string } | null {
  if (isRemoteConversation(convId)) {
    const label = remoteConversationLabel(convId)
    return label ? { name: label.name, ...(label.projectName ? { projectName: label.projectName } : {}) } : null
  }
  const conv = getConversation(convId)
  if (!conv) return null
  const project = conv.scope === 'project' ? getWorkspace(conv.workspaceId)?.name : undefined
  return { name: conv.name, ...(project ? { projectName: project } : {}) }
}

/**
 * Bots' marks go with their server when it is unpaired. Called once the paired servers have started: while they
 * start, the list lacks those not added yet.
 */
function dropMarksOfUnpairedServers(): void {
  const notifications = appNotifications
  if (!notifications) return
  let paired: string | null = null
  const retain = () => {
    const ids = fleetServers.list().map(({ id }) => id)
    const key = ids.join('\n')
    if (key === paired) return
    paired = key
    notifications.botAttention.retain(new Set(ids))
  }
  retain()
  fleetServers.onChange(retain)
}

/** Sound settings also hold whether system notifications show; tests never raise them. */
function applyAlertSettings(settings: SoundSettings): void {
  registry.setSoundSettings(settings)
  appNotifications?.notices.setEnabled(settings.notifications && !isE2E())
}

function setupSessionPermissions(): void {
  // Inline HTML answers get no permission at all, whatever their frame asks.
  session.defaultSession.setPermissionRequestHandler((_wc, permission, cb, details) =>
    cb(
      !isGenUiWidgetUrl(details.requestingUrl ?? '') &&
        (permission === 'media' || permission === 'clipboard-sanitized-write')
    )
  )
}

function applyProdCsp(): void {
  if (isDev) return
  session.defaultSession.webRequest.onHeadersReceived((details, cb) => {
    const responseHeaders = appPolicyHeaders(details.url, details.responseHeaders)
    cb(responseHeaders ? { responseHeaders } : {})
  })
}

function setupApplicationMenu(): void {
  const isMac = process.platform === 'darwin'
  const template: MenuItemConstructorOptions[] = [
    ...(isMac ? [{ role: 'appMenu' as const }] : []),
    { role: 'fileMenu' },
    { role: 'editMenu' },
    {
      label: 'View',
      submenu: [
        { role: 'toggleDevTools' },
        { type: 'separator' },
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' },
      ],
    },
    { role: 'windowMenu' },
    { role: 'help' },
  ]
  Menu.setApplicationMenu(Menu.buildFromTemplate(template))
}

async function createWindow(): Promise<void> {
  const isMac = process.platform === 'darwin'
  const hideAtBoot =
    !initialLoginHideConsumed &&
    wasOpenedAtLoginForRoutines({
      platform: process.platform,
      argv: process.argv,
      loginItemSettings: isLoginItemSupported(process.platform) ? app.getLoginItemSettings() : undefined,
    })
  initialLoginHideConsumed = true
  mainWindow = new BrowserWindow({
    show: !isHeadlessInstance() && !hideAtBoot,
    width: 1400,
    height: 900,
    minWidth: 940,
    minHeight: 600,

    backgroundColor: isMac ? '#00000000' : '#0A0A0B',
    ...(isMac
      ? {
          vibrancy: 'under-window' as const,
          visualEffectState: 'active' as const,
          titleBarStyle: 'hiddenInset' as const,
          trafficLightPosition: { x: 16, y: 14 },
        }
      : {}),
    webPreferences: {
      preload: resolvePreload(),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  })
  // A bot's window only offers its settings; the app menu's Quit would restart the bot's app mid-turn. A workspaces
  // host's window is never shown.
  if (isHeadlessInstance()) mainWindow.removeMenu()

  const wc = mainWindow.webContents
  wc.on('console-message', (_e, level, message, line, sourceId) => {
    if (level >= 2) console.error(`[renderer] ${message} (${sourceId}:${line})`)
  })
  wc.on('did-fail-load', (_e, code, desc, url) => console.error(`[did-fail-load] ${code} ${desc} ${url}`))
  wc.on('preload-error', (_e, p, err) => console.error(`[preload-error] ${p}`, err))

  chatWindowManager?.dispose()
  chatWindowManager = new ChatWindowManager(wc, {
    targetExists: (target) =>
      target.kind === 'bot'
        ? (fleetServers
            .get(target.serverId)
            ?.getSnapshot()
            .bots.some((bot) => bot.id === target.id && bot.lifecycle !== 'archived') ?? false)
        : !!getConversation(target.id),
    focusSource: focusMainWindow,
    onFocus: (key) => appNotifications?.chatWindowFocused(key),
    onCreated: (window, target) => {
      if (target.kind === 'conversation') attachConversationOpenFolderCapture(window.webContents, target.id)
    },
    workArea: (bounds) =>
      (bounds ? screen.getDisplayMatching(bounds) : screen.getDisplayNearestPoint(screen.getCursorScreenPoint()))
        .workArea,
  })
  wc.on('will-navigate', (e) => e.preventDefault())

  const sendFullscreen = () => wc.send('window:fullscreen', mainWindow?.isFullScreen() ?? false)
  mainWindow.on('enter-full-screen', sendFullscreen)
  mainWindow.on('leave-full-screen', sendFullscreen)
  wc.on('did-finish-load', sendFullscreen)

  mainWindow.on('blur', () => void applyVSCodeUpdateOnIdle())
  mainWindow.on('focus', () => appNotifications?.mainWindowFocused())
  // On Windows the badge marks the window's taskbar button: a new main window needs it again.
  appNotifications?.badge.apply()

  // Keep renderer zoom aligned with native view bounds, which use device-independent pixels.

  wc.on('did-finish-load', () => {
    if (wc.getZoomFactor() !== 1) wc.setZoomFactor(1)
  })
  wc.setVisualZoomLevelLimits(1, 1).catch(() => {})

  initDrawer(mainWindow)
  // The drawer keeps a remote host's streamed browser only while the browser is in its slot.
  onPlacementChange((convId) =>
    safeWindowSend(mainWindow, 'drawer:placement', { convId, outOfSlot: outOfSlotTabsOf(convId) })
  )
  if (isE2E()) {
    const { installE2EAppToolsBridge } = await import('./e2e-app-tools')
    installE2EAppToolsBridge()
  }
  floatingManager.initFloatingManager(mainWindow)
  popupManager.initPopupManager(mainWindow)
  popupManager.setPopupVscodeLoader((convId) => void loadVSCodeForConv(convId)) // Open a cold VS Code view in the popup.

  setFloatFocuser(floatingManager.focusFloatIfAny)

  setTerminalFloatFocuser(floatingManager.focusFloatIfAny)

  setTerminalPopupFocuser(popupManager.bringTabToTopIfPopup)
  setBroadcastMainWindow(mainWindow)
  // The updater starts only once broadcasts can reach the window, so the first state lands in the UI.
  if (!isHeadlessInstance()) configureUpdateService()
  registerPerformanceWebContents(wc, { kind: 'app' })
  soundService.setTarget(wc)
  wc.on('did-start-loading', () => soundService.invalidateRenderer(wc))
  wc.on('render-process-gone', () => soundService.invalidateRenderer(wc))
  wc.once('destroyed', () => soundService.setTarget(null))

  reloadShortcuts()
  setHotkeyHandler({
    visibleConvId: popupManager.getVisibleConvId,
    isSuppressed: popupManager.isSuppressed,
    openPopup: openByShortcutMode,
    openFloating: detachByShortcut,
    toggleDrawer: (convId) => {
      safeWindowSend(mainWindow, 'drawer:toggle-shortcut', convId)
      return true
    },
    openFolder: openConversationFolderByShortcut,
    closeTop: (convId) => {
      const focused = BrowserWindow.getFocusedWindow()
      if (focused) {
        const f = floatingManager.findByWin(focused)
        if (f) {
          floatingManager.reattach(f.convId, f.tab)
          return true
        }
      }
      return convId ? popupManager.closeTopPopup(convId) : false
    },
  })
  attachHotkeyCapture(mainWindow.webContents)
  setBrowserShortcutHandlers({ newTab: openBrowserTabFromShortcut, closeTab: closeActiveBrowserTabFromShortcut })
  attachMainWindowBrowserHotkeys(mainWindow.webContents)
  attachWindowNavigation(mainWindow, (direction) => {
    const convId = popupManager.getVisibleConvId()
    return !!convId && (navigateFocusedVSCode(convId, direction) || navigateFocusedBrowser(convId, direction))
  })
  initTerminalManager(mainWindow)

  // Windows ends the session by closing the windows; nobody is left to answer a confirmation.
  mainWindow.on('session-end', quitForSystem)
  mainWindow.on('close', (e) => {
    if ((isHeadlessInstance() || keepsRunningInBackground()) && !backgroundQuit && !systemQuit) {
      e.preventDefault()
      mainWindow?.hide()
      if (!isHeadlessInstance()) {
        const assistantSettings = getAssistantSettings()
        const assistantActive = assistantSettings.enabled && assistantSettings.keepRunning
        if (
          !assistantActive &&
          keepsRunningInBackgroundForRoutines() &&
          getAppSetting('routines.trayNoticeShown') !== '1'
        ) {
          setAppSetting('routines.trayNoticeShown', '1')
          appNotifications?.notices.show({
            key: 'routines:tray-kept',
            title: 'Maestrly',
            body: tMain('main')('notices.routinesTray'),
            onClick: revealMainWindow,
          })
        }
      }
      return
    }
    if (!confirmQuitOnce(() => e.preventDefault())) return

    chatWindowManager?.dispose()
    // The assistant only hides when closed: release it so that closing the last window still quits.
    assistantWindow?.dispose()
    assistantWindow = null
    floatingManager.flushPendingFloatPersists()
    floatingManager.disposeAll()
    popupManager.disposeAll()
  })

  // A window closed or a quit started before the page finished loading rejects the load; startup goes on without it.
  if (process.env.ELECTRON_RENDERER_URL) {
    const loaded = await settleLoad('main-window', mainWindow.loadURL(process.env.ELECTRON_RENDERER_URL))
    if (loaded && !isHeadlessInstance() && !wc.isDestroyed()) wc.openDevTools({ mode: 'detach' })
  } else {
    await settleLoad('main-window', mainWindow.loadFile(path.join(moduleDir, '../renderer/index.html')))
  }
}

function registerIpc(): void {
  registerChatWindowIpc(ipcMain, () => chatWindowManager)
  // Every handler is also recorded, unguarded: on a host, the bridge runs it for another computer's renderer.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const mhandle = (channel: string, fn: (event: IpcMainInvokeEvent, ...args: any[]) => unknown): void => {
    ipcHandlerTable.record(channel, 'invoke', fn)
    ipcMain.handle(channel, guardHandle(fn))
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const mon = (channel: string, fn: (event: IpcMainEvent, ...args: any[]) => void): void => {
    ipcHandlerTable.record(channel, 'send', fn)
    ipcMain.on(channel, guardOn(fn))
  }
  const reg: IpcRegistrar = {
    handle: (channel, fn) => {
      ipcHandlerTable.record(channel, 'invoke', fn)
      ipcMain.handle(channel, fn)
    },
    mhandle,
    on: (channel, fn) => {
      ipcHandlerTable.record(channel, 'send', fn)
      ipcMain.on(channel, fn)
    },
    mon,
  }

  registerPtyIpc(reg)
  const decidePlan = registerPlanIpc(reg, {
    sendToWindow,
    createMaestroOrchestrator: (sourceConversationId, options) =>
      createMaestroWorktreeConversation(sourceConversationId, options),
    deleteConversation,
    applyMaestroStrategyProfile: async (conversationId, profileId) => {
      const profile = resolveMaestroStrategyProfile(profileId, getGlobalMaestroOrchestratorProfile())
      if (!profile) return { ok: false, error: 'maestro-strategy-profile-not-found' }
      if (!profile.orchestrator) return { ok: false, error: 'maestro-strategy-profile-orchestrator-invalid' }
      const applied = setConversationMaestroConfig(conversationId, profile.config)
      if (!applied.ok) return { ok: false, error: 'maestro-strategy-profile-config-invalid' }
      primeChatTurnSelection(conversationId, profile.orchestrator)
      const available = await resolveFrozenChatSelection(conversationId)
      return available.ok ? { ok: true } : { ok: false, error: available.error }
    },
    markMaestroStrategyProfileUsed: setLastUsedMaestroStrategyProfile,
    prepareStandardPlanHandoff: async (input) => {
      try {
        const service = await getConversationDispatchService()
        const prepared = await service.prepare({
          sourceConversationId: input.sourceConversationId,
          originKey: input.planKey,
          requestKey: 'plan',
          kind: 'plan',
          title: input.title,
          prompt: input.plan,
          placement: input.handoff.placement,
          settings: input.handoff.settings,
        })
        return { ok: true, dispatchId: prepared.record.dispatchId, conversationId: prepared.conversation.id }
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) }
      }
    },
    discardStandardPlanHandoff: async (dispatchId) => (await getConversationDispatchService()).discard(dispatchId),
    startStandardPlanHandoff: async (dispatchId) =>
      (await getConversationDispatchService()).start(dispatchId, { focus: true }).catch((error) => {
        console.warn('[plan] standard handoff did not start:', error)
      }),
  })

  registerPendingIpc(reg, decidePlan)
  registerWorkspaceIpc(reg, {
    getMainWindow: () => mainWindow,
    stopChat,
    notifyWorkspacesChanged: () => sendToMainTargets('workspace:changed'),
  })
  cancelProjectSetupsAndWait = registerProjectSetupIpc(reg).cancelAndWait
  const conversationIpcDeps: ConversationIpcDeps = {
    stopChat,
    resumeBackgroundCompaction,
    emitAttention: emitConversationAttention,
    onAttentionSeen: notifyAttentionSeen,
  }
  registerConversationIpc(reg, conversationIpcDeps)
  registerOrchestraIpc(reg, conversationIpcDeps, isChatConversationRunning)
  setOrchestraListener((event) => broadcast('orchestra:changed', event))
  setAssistantConversationArchiver((id) => archiveConversation(conversationIpcDeps, id, true))
  setAssistantRoleResolver(isAssistantConversation)
  registerVoiceEndpoint(reg)
  if (!isHeadlessInstance()) {
    setAssistantHostAccess({
      onEvent: onHostEvent,
      onChanged: onHostsChanged,
      invoker: hostInvoker,
      hosts: () =>
        (hostRegistry()?.list() ?? [])
          .filter((host) => host.remote)
          .map((host) => ({ id: host.id, label: host.label, state: host.state })),
    })
    const revealMain = () => {
      if (mainWindow && !mainWindow.isDestroyed()) focusMainWindow()
      else void createWindow()
    }
    registerAssistantIpc(reg, {
      window: assistant,
      locale: getMainLocale,
      openConversationInApp: (conversationId) => {
        const conversation = getConversation(conversationId)
        if (!conversation) return
        revealMain()
        safeWindowSend(mainWindow, 'conversation:open', {
          conversation: withDispatchOrigin(conversation),
          focus: true,
        })
      },
      openSettingsInApp: (section) => {
        revealMain()
        safeWindowSend(mainWindow, 'assistant:open-settings', section)
      },
      applySettings: applyAssistantSettings,
      shortcutError: () => assistantShortcutError,
      wayland: process.platform === 'linux' && process.env.XDG_SESSION_TYPE === 'wayland',
      wake: wake()!,
    })
  }
  registerLocalConversationIpc(reg)
  registerTurnSnapshotIpc(reg, { isRunning: isChatConversationRunning })
  disposeConversationMigrationIpc?.()
  disposeConversationMigrationIpc = registerConversationMigrationIpc(reg, {
    emitChanged: (event) => broadcast('conversation:migration-changed', event),
  })

  // Stream updates by conversation ID.
  registerChatIpc({
    handle: reg.handle,
    mhandle,
    mon,

    emitStatus: (conversationId, status, opts) => {
      const maestroWorker = opts?.maestroWorker === true
      const suppressAttention =
        opts?.quiet === true || shouldSuppressMaestroWorkerStatus(status, maestroWorker, getMaestroWorkerAlerts())
      const silent = opts?.silent === true || suppressAttention
      const transitionOpts =
        maestroWorker || suppressAttention
          ? { ...(maestroWorker ? { maestroWorker: true } : {}), ...(suppressAttention ? { suppressAttention: true } : {}) }
          : undefined
      if (status === 'working') registry.markWorking(conversationId, transitionOpts)
      else if (status === 'ready') registry.markReady(conversationId, silent, transitionOpts)
      else if (status === 'error') registry.markError(conversationId, silent, transitionOpts)
      else if (status === 'asking')
        registry.markAsking(conversationId, transitionOpts) // A pending question uses the permission alert.
      else if (status === 'waiting') registry.markWaiting(conversationId, transitionOpts)
      else if (status === 'idle') registry.markIdle(conversationId, transitionOpts)
      else broadcastStatus({ agentId: conversationId, status, ...transitionOpts })
    },
  })
  registerMaestroSwarmIpc(reg, { stopChat })
  setMaestroSwarmListener((conversationId) => {
    broadcast('maestro:swarm-changed', { conversationId })
    emitChatHost(conversationId, 'maestro:swarm-changed', { conversationId })
  })
  maestroDecisionEvents.on('changed', ({ conversationId }: MaestroDecisionEvent) => {
    const payload = { conversationId, open: hasOpenMaestroDecision(conversationId) }
    broadcast('maestro:decisions-changed', payload)
    emitChatHost(conversationId, 'maestro:decisions-changed', payload)
    // Phones and connected computers follow what waits for the owner, not only status changes.
    notifyAttentionChange(conversationId)
  })
  maestroDecisionEvents.on('asked', ({ conversationId, decisionId }: MaestroDecisionEvent) => {
    registry.playQuestionSound(conversationId)
    if (markConversationAttention(conversationId))
      sendToWindow('conversation:attention', { conversationId, attention: true })
    appNotifications?.conversations.question(conversationId)
    broadcast('maestro:decision-asked', { conversationId, decisionId })
  })
  registerPluginIpc(reg)
  registerMcpOAuthIpc(reg, {
    // Sign-in for a remote host's server: this computer runs the browser part and the host keeps the result.
    remoteHostCalls: (sender, hostId) => {
      const registry = hostRegistry()
      if (!registry || !registry.list().some((host) => host.id === hostId)) return null
      const connection = registry.use(hostId, sender.id, () => originRole(sender))
      return {
        descriptor: async (id, accountId) =>
          (await connection.invoke(sender.id, 'chat:mcp-oauth:descriptor', [
            id,
            accountId,
          ])) as McpOAuthDescriptor | null,
        store: async (id: string, bundle: McpOAuthBundle, target: McpOAuthTarget) =>
          (await connection.invoke(sender.id, 'chat:mcp-oauth:store', [id, bundle, target])) as McpOAuthStoreResult,
      }
    },
  })
  // Finish or roll back plugin installs, updates and removals a previous run left in flight.
  // Then drop MCP sign-ins whose server is gone (a removal interrupted before its cleanup).
  void reconcilePluginsOnStartup()
    .catch(() => undefined)
    .then(() => sweepOrphanMcpOAuth(new Set(allRuntimeMcpServerIds())))
    .catch(() => undefined)
  // Nothing in flight survives a restart: settle dispatches left mid-allocation/start from durable state.
  void getConversationDispatchService()
    .then((service) => service.reconcile())
    .catch((error) => console.warn('[conversation-dispatch] reconciliation failed:', error))
  // Messages queued for busy conversations are delivered again; results lost with the previous run are not.
  void import('./conversation-link-service')
    .then(({ getConversationLinkService }) => getConversationLinkService())
    .then((service) => service.reconcile())
    .catch((error) => console.warn('[conversation-link] reconciliation failed:', error))

  registerUsageIpc({ mhandle })
  registerMemoryIpc(reg)

  registerNotesIpc(reg)

  registerDrawerIpc(reg, {
    loadVSCodeFolder,
    openPopup: openPopupGuarded,
    openConversation: (convId) => {
      const conversation = getConversation(convId)
      if (!conversation) return
      focusMainWindow()
      safeWindowSend(mainWindow, 'conversation:open', {
        conversation: withDispatchOrigin(conversation),
        focus: true,
      })
    },
    restartRemoteVSCode: (convId) =>
      remoteEditors ? restartRemoteVSCode(convId, remoteVSCodeDeps()) : Promise.resolve(),
  })

  registerReviewIpc(reg)
  registerAppIpc(reg)
  registerUpdateIpc(reg)
  registerLocalDataIpc(reg, {
    getMainWindow: () => mainWindow,
    stopAllLiveWork,
    stopConversationLive,
  })
  registerPerformanceIpc(reg)
  registerSoundIpc(reg)
  registerRuntimeAssetIpc(reg, {
    emitChanged: (info) => {
      broadcast('runtime-assets:changed', info)
      if (info.id === 'wake-model' || info.id === 'local-ml-runtime') void wake()?.apply()
    },
    releaseRuntime: async (id) => {
      if (id === 'antigravity-acp-runtime') await releaseAntigravityRuntimes()
    },
  })
  registerBotIpc(reg)
  // Set before the client starts, so that the first live event already sounds.
  fleetServers.setupClients((client) => {
    client.onAlert = (botId, alert) => registry.playBotAlert(fleetKey(client.serverId, botId), alert)
    client.onLiveEvent = (entry) => appNotifications?.bots.live(client.serverId, entry)
    client.onSideConversation = (event) => appNotifications?.bots.sideConversation(client.serverId, event)
    client.onBackupRun = (run) => appNotifications?.backups.run(client.serverId, run)
    // Runs and threads seen on another device while this computer was away or off no longer mark their bots.
    client.onResynced = () => {
      if (!client.hasFeature(FLEET_OWNER_SEEN_FEATURE)) return
      const at = () => new Date().toISOString()
      void appNotifications?.bots.reconcile(client.serverId, async (botId, side) =>
        side.kind === 'run'
          ? {
              type: 'routine_run.updated',
              at: at(),
              botId,
              run: await client.call('botRunGet', { params: { id: botId, runId: side.id } }),
            }
          : {
              type: 'peer_thread.updated',
              at: at(),
              botId,
              thread: await client.call('botPeerThreadGet', { params: { id: botId, threadId: side.id } }),
            }
      )
    }
    client.onDownloadSettled = noticeFleetDownload
  })
  registerNotificationsIpc(reg, () => appNotifications)
  registerFleetInstallerIpc(reg)
  // Set before the client starts, so that its first stream already answers bots' desktop calls.
  registerFleetDesktopBridgeIpc(fleetScopedRegistrar(reg), fleetServers)
  // Likewise the runner: a server's first stream already asks for jobs when the owner lets this computer run them.
  runnerHost = registerAppRunner(reg, fleetScopedRegistrar(reg), fleetServers)
  // On a workspaces host, the owner's computers give the bots of its server access to its projects.
  registerEnvironmentBotAccessIpc(reg, hostBotAccess)
  registerFleetClientIpc(reg)
  // The servers are open: jobs a previous run left are reported ended, then this computer takes new ones.
  if (!isHeadlessInstance())
    void runnerHost?.start().catch((error) => console.warn('[runner] Start failed:', (error as Error).message))
  registerFleetInstanceIpc(reg)
  registerArtifactsIpc(reg, { service: getArtifactsService })

  registerHostFsIpc(reg, { roots: hostFsRoots, conversationFolder: (id) => getConversation(id)?.cwd ?? null })
  // Another computer opens this host's editor (VS Code's serve-web) in its drawer: see remote-host/server/host-editor.
  registerHostEditorIpc(reg, {
    isRemoteViewer: (sender) => isRemoteUiTarget(sender),
    conversation: (id) => getConversation(id) ?? null,
    standaloneFolder: validateStandaloneConversationDirectory,
    ignoreSidecars: ensureAppOwnedExcludes,
    watch: watchConversation,
    start: startVSCodeServerForUse,
    running: isVSCodeServerRunning,
    cliReady: isVSCodeCliReady,
    probe: probeVSCode,
    restart: restartVSCodeServer,
    waitReady: () => waitForEditorReady(),
    navigate: requestVSCodeNavigation,
    snapshot: (folder) => requestVSCodeMemorySnapshot(folder),
    bridgeInFlight: hasVSCodeBridgeInFlight,
  })
  registerHostsIpc(reg)
  registerPeerIpc(reg)
  remoteEditors = new RemoteEditors({
    registry: hostRegistry,
    fleet: (serverId) => fleetServers.get(serverId),
    portsFile: path.join(app.getPath('userData'), 'remote-editor-ports.json'),
    origin: () => (mainWindow && !mainWindow.isDestroyed() ? mainWindow.webContents.id : null),
  })
  setRemoteVSCodeHandlers(remoteVSCodeHandlers({ editors: remoteEditors }))
  // A remote host's conversation shows a Browser, a Code and a Computer tab once the host says it serves them.
  setRemoteToolHosts(
    (hostId, tool) =>
      hostRegistry()
        ?.list()
        .some(
          (host) =>
            host.id === hostId &&
            (tool === 'browser' ? host.browser : tool === 'computer' ? host.computer : host.editor)
        ) ?? false
  )
  app.once('before-quit', () => remoteEditors?.close())
  registerHostTransfersIpc(reg, { getMainWindow: () => mainWindow })
  registerConversationMove(reg)

  registerSettingsIpc(reg, {
    applySoundSettings: (s) => applyAlertSettings(s),
    isPreventSleepEnabled,
    setPreventSleepEnabled,
  })
  registerRoutinesIpc(reg, {
    getRunner: () => routineRunner,
    applyLoginItem: (openAtLogin) => {
      if (!isServerMode() && !isE2E()) applyRoutineLoginItem(openAtLogin)
    },
    onEnabledChanged: () => {
      if (!isServerMode()) rebuildTrayMenu()
    },
    onRunSeen: (runId) => {
      appNotifications?.routines.seen(runId)
      // Computers connected to this host dismiss their notices of the run too.
      broadcast('routines:seen', { runId })
    },
  })
}

if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  app.on('second-instance', (_event, argv) => {
    if (!isHeadlessInstance() && parseAssistantArgv(argv).toggleAssistant && getAssistantSettings().enabled) {
      void toggleAssistantFromShortcut()
      return
    }
    const win = mainWindow && !mainWindow.isDestroyed() ? mainWindow : BrowserWindow.getAllWindows()[0]
    if (win) {
      if (win.isMinimized()) win.restore()
      if (!win.isVisible()) win.show()
      win.focus()
    }
  })
}

app.on('render-process-gone', (_e, _wc, details) => {
  if (details.reason === 'clean-exit' || details.reason === 'killed') return
  captureProcessExit('render-process-gone', { reason: details.reason, exitCode: details.exitCode })
})
app.on('child-process-gone', (_e, details) => {
  if (details.reason === 'clean-exit' || details.reason === 'killed') return
  const svc = details.serviceName || details.name
  captureProcessExit('child-process-gone', {
    reason: svc ? `${details.type}:${svc} ${details.reason}` : `${details.type} ${details.reason}`,
    exitCode: details.exitCode,
  })
})

app.whenReady().then(async () => {
  installSystemQuitHandlers({ platform: process.platform, signals: process, powerMonitor, quit: quitForSystem })
  // Before any session exists, so that every session of a headless instance saves its downloads without a dialog.
  if (isHeadlessInstance()) saveHeadlessDownloads(applyHeadlessDownloadsFolder())
  fixPathForGuiApp()
  if (process.env.MAESTRLY_PACKAGED_LOCAL_ML_SMOKE === '1') {
    try {
      const runtimePath = process.env.MAESTRLY_LOCAL_ML_RUNTIME_PATH?.trim()
      if (!runtimePath) throw new Error('MAESTRLY_LOCAL_ML_RUNTIME_PATH is required for packaged local-ML smoke')
      const result = await runMlWorkerNativeSmoke(runtimePath)
      console.log(
        `[packaged-local-ml-smoke] ok: onnx=${result.onnxValue} sharpBytes=${result.sharpBytes} vadSegments=${result.vadSegments}`
      )
      process.exitCode = 0
    } catch (error) {
      console.error(
        '[packaged-local-ml-smoke] failed:',
        error instanceof Error ? (error.stack ?? error.message) : error
      )
      process.exitCode = 1
    } finally {
      app.quit()
    }
    return
  }
  await cleanupOrphanRuntimeAssetTemps()
  // PDF copies opened by a previous session's viewer are no longer needed.
  await clearAttachmentPreviews()
  await cleanupToolOutputs().catch((error) => console.warn('[tool-output] Cleanup failed', error))
  await cleanupToolImages().catch((error) => console.warn('[tool-images] Cleanup failed', error))
  const toolOutputCleanupTimer = setInterval(
    () => {
      void cleanupToolOutputs().catch((error) => console.warn('[tool-output] Cleanup failed', error))
      void cleanupToolImages().catch((error) => console.warn('[tool-images] Cleanup failed', error))
    },
    60 * 60 * 1000
  )
  toolOutputCleanupTimer.unref()
  app.once('will-quit', () => clearInterval(toolOutputCleanupTimer))
  // An E2E run never reaches Microsoft's update service: its editor is a server the test runs.
  if (!isE2E()) app.once('will-quit', vscodeWarmup.schedule())

  const instanceId = getInstanceId()
  if (instanceId) writeInstanceLock(instanceId)

  if (isDev && process.platform === 'darwin' && app.dock) {
    const base = getChannelInfo().iconBase
    let icon = nativeImage.createFromPath(path.join(moduleDir, `../../resources/${base}.png`))
    if (icon.isEmpty()) icon = nativeImage.createFromPath(path.join(moduleDir, '../../resources/icon.png'))
    if (!icon.isEmpty()) app.dock.setIcon(icon)
  }

  // Match native web views to the editor dark theme.

  nativeTheme.themeSource = 'dark'

  // Startup reads the local profile directly; it does not depend on an account or a hosted service.
  initStore()
  // The retired ChatGPT Web companion kept the chatgpt.com sign-in in its own browser partition.
  void fs
    .rm(path.join(app.getPath('userData'), 'Partitions', 'chatgpt-web'), { recursive: true, force: true })
    .catch(() => undefined)
  // Each conversation's temporary directory, and the removal of those whose conversation is gone. An E2E run keeps the
  // system temporary folder: its throwaway profile would leave a root behind on every run.
  if (!isE2E()) {
    initConversationTemp(app.getPath('userData'))
    void sweepConversationTempDirs(
      () => new Set(listAllConversationIds().flatMap((id) => conversationTempEntryName(id) ?? []))
    ).catch((error) => console.warn('[conversation-temp] Sweep failed:', (error as Error).message))
  }
  // Snapshots of each turn's files, for undo; collected an hour apart and soon after a conversation is deleted.
  app.once(
    'will-quit',
    initTurnSnapshots({
      userData: app.getPath('userData'),
      notify: (id) => sendToConversation(id, turnSnapshotsChangedChannel(id)),
    })
  )
  initArtifacts()
  await migrateAllLegacyMemories()
  initMemoryIndexService()

  const { migrateLegacyConversationsToChat } = await import('./store/legacy-conversation-import')
  const { readTranscript } = await import('./transcript-reader')
  await migrateLegacyConversationsToChat(readTranscript)
  startHistoryIndexer()

  initLocaleOnFirstRun(process.env.AGENTS_LOCALE || app.getLocale())
  setMainLocale(getLocale())
  initOnboardingFlag()
  initPowerManager()

  setupSessionPermissions()
  hardenBrowserSession()
  applyProdCsp()
  handleFleetMediaProtocol((serverId) => fleetServers.get(serverId))
  handleGenUiWidgetProtocol()
  if (!isHeadlessInstance())
    appNotifications = new AppNotifications({
      mainWindow: () => mainWindow,
      chatWindows: () => chatWindowManager,
      visibleConversation: popupManager.getVisibleConvId,
      conversationLabel: notificationLabel,
      focusMainWindow,
      sendToMainWindow: (channel, target) => safeWindowSend(mainWindow, channel, target),
      playHostAlert: (key, event) => registry.playHostAlert(key, event),
      botName: (serverId, botId) =>
        fleetServers
          .get(serverId)
          ?.getSnapshot()
          .bots.find((bot) => bot.id === botId)?.name ?? null,
      serverName: (serverId) =>
        fleetServers.list().length > 1 ? (fleetServers.get(serverId)?.getConnection().hostname ?? null) : null,
      hostLabel: (hostId) => {
        const host = hostRegistry()
          ?.list()
          .find((item) => item.id === hostId)
        if (!host?.remote) return null
        return host.server ? `${host.label} · ${host.server}` : host.label || null
      },
      botAttention: {
        load: () => getAppSetting(BOT_ATTENTION_KEY),
        save: (value) => setAppSetting(BOT_ATTENTION_KEY, value),
        emit: (change) => broadcast('fleet:botAttention', change),
      },
      badge: {
        platform: process.platform,
        setBadgeCount: (count) => void app.setBadgeCount(count),
        description: (count) => tMain('main')('notices.badge', { count }),
      },
      onBotSeen: (serverId, botId) => notifyBotSeenOnGateway(fleetServers.get(serverId), botId),
    })
  registry.on('status', broadcastStatus)
  registry.on('status', ({ agentId, status, alert, suppressAttention }) => {
    routineRunner?.onConversationStatus(agentId, status)
    if (!routineRunner?.handlesConversation(agentId)) {
      appNotifications?.conversations.status(agentId, status, alert && !suppressAttention)
    }
  })
  onHostEvent((hostId, channel, args) => appNotifications?.hosts.event(hostId, channel, args))
  applyAlertSettings(getSoundSettings())

  registerIpc()
  dropMarksOfUnpairedServers()
  // Before anything resumes a turn: a conversation an unfinished move holds stays leased.
  restoreMoveEndpointLeases()
  conversationMoveService?.markInterrupted()
  void sweepMoveStaging().catch((error) => console.warn('[conversation-move] staging sweep failed:', error))
  const migrationRecoveries = await conversationMigrationService.recoverIncomplete()
  if (migrationRecoveries.length > 0) {
    console.warn(`[conversation-migration] ${migrationRecoveries.length} incomplete operation(s) recovered.`)
  }
  setupApplicationMenu()
  await createWindow()

  if (shouldRunLocalRoutines()) {
    const serverMode = isServerMode()
    if (!serverMode && !isE2E()) applyRoutineLoginItem(getRoutineSettings().openAtLogin)
    routineRunner = createRoutineRunner({
      ...(serverMode ? { holdAwake: () => () => {} } : {}),
      onAlert: (run, routine) => {
        if (!serverMode) appNotifications?.routines.notifyRun(run, routine)
      },
      onToast: (event) => {
        broadcast('routines:toast', event)
      },
    })
    routineScheduler = createRoutineScheduler({
      runner: routineRunner,
      ...(serverMode ? { subscribePower: () => () => {} } : {}),
      onRoutineDisabled: () => {
        if (!serverMode) rebuildTrayMenu()
      },
    })
    routineScheduler.start()
    disposeRoutinesChanged = subscribeRoutinesChanged(() => broadcast('routines:changed'))
  }

  conversationMigrationService.replayIncomplete()
  // Runtime release checks: delayed, packaged builds and bots only, never for a component that is not installed.
  // Bots also update Claude Code, with the runtime of their image as the floor.
  startRuntimeAssetUpdates()
  app.once('will-quit', disposeRuntimeAssetUpdates)
  if (mainWindow) initSelectionBridge(mainWindow)

  if (mainWindow)
    initPlanBroker((agentId) => {
      registry.playPlanSound(agentId)
      appNotifications?.conversations.plan(agentId)
    })
  setPlanRecorder({
    staged: (conversationId, plan) => recordStagedPlan(conversationId, plan),
    decided: (conversationId, decision) => recordPlanDecision(conversationId, decision),
  })
  if (mainWindow) initMemoryService(mainWindow)

  if (mainWindow) void initAppImageIntegration(mainWindow)

  // macOS: template image (alpha-only glyph, auto-adapts to light/dark menu bar; @2x picked up by name).
  // Elsewhere: the coloured app icon — template images would render as a solid square.
  const trayIcon =
    process.platform === 'darwin'
      ? nativeImage.createFromPath(path.join(moduleDir, '../../resources/trayTemplate.png'))
      : nativeImage
          .createFromPath(path.join(moduleDir, '../../resources/icon.png'))
          .resize({ width: process.platform === 'win32' ? 16 : 22, height: process.platform === 'win32' ? 16 : 22 })
  if (!trayIcon.isEmpty()) {
    if (process.platform === 'darwin') trayIcon.setTemplateImage(true)
    appTray = new Tray(trayIcon)
    appTray.setToolTip('Maestrly')
    appTray.on('click', revealMainWindow)
    rebuildTrayMenu()
  }
  if (!isHeadlessInstance()) {
    powerMonitor.on('lock-screen', () => wake()?.setPause('locked', true))
    powerMonitor.on('unlock-screen', () => wake()?.setPause('locked', false))
    powerMonitor.on('suspend', () => wake()?.setPause('suspended', true))
    powerMonitor.on('resume', () => wake()?.setPause('suspended', false))
    applyAssistantSettings(getAssistantSettings())
    if (parseAssistantArgv(process.argv).toggleAssistant && getAssistantSettings().enabled) void assistant()?.show()
  }
  if (isBotMode() && mainWindow) {
    const environmentScreen = mainWindow
    try {
      placeEnvironmentScreen(environmentScreen)
      await startBotInstanceMode(environmentScreen, {
        floatBrowser: (id) => {
          floatingManager.detach(id, 'browser', { focus: false })
          floatingManager.setPinned(id, 'browser', true)
        },
        closeConversation: (id) => stopConversationLive(id),
        purgeConversation: (id) => deleteConversation(id),
        placeSettingsWindow: () => placeEnvironmentScreen(environmentScreen),
        focusBrowser: (id) => {
          if (!focusBrowserPopup(id)) floatingManager.focusFloatIfAny(id, 'browser')
        },
      })
    } catch (error) {
      console.error(
        JSON.stringify({
          component: 'bot-instance',
          level: 'error',
          message: error instanceof Error ? error.message : 'Startup failed',
        })
      )
      app.exit(1)
      return
    }
  }
  if (isServerMode() && mainWindow) {
    const hub = new RemoteUiHub({
      table: ipcHandlerTable,
      appVersion: app.getVersion(),
      hostInfo: () => ({
        os: 'linux',
        hostName: os.hostname(),
        homeDir: os.homedir(),
        roots: hostFsRoots().map((root) => root.path),
        // Nobody sees this host's desktop. Its browser is streamed to the computer that shows it (drawer/browser-stream),
        // and that computer opens its editor through the control server (remote-host/server/host-editor) and its
        // conversations' computers through the gateway (remote-host/server/computers).
        desktopEffects: false,
        editor: true,
        browser: true,
        computer: serverComputers() !== null,
        folderTransfers: true,
        routines: true,
      }),
      // Prompts and tool descriptions follow the stored locale, native strings the main locale: both take the
      // language of the computer that connected last.
      applyLocale: (locale) => {
        if (!isSupportedLocale(locale) || locale === getLocale()) return
        setMainLocale(setLocaleSetting(locale))
      },
      applyTimeZone: (timeZone) => setRoutineOwnerTimeZone(timeZone),
      log: (level, message) => console.error(JSON.stringify({ component: 'remote-host', level, message })),
    })
    try {
      await startServerHostMode(mainWindow, {
        hub,
        busy: () => activeChatRunCount() > 0,
        bots: hostBotAccess()!,
        closeConversation: (id) => stopConversationLive(id),
        purgeConversation: (id) => deleteConversation(id),
        watchStatuses: (listener) => {
          const onStatus = ({
            agentId,
            status,
            suppressAttention,
          }: {
            agentId: string
            status: string
            suppressAttention?: boolean
          }) => listener(agentId, status, suppressAttention ? { suppressAttention: true } : undefined)
          registry.on('status', onStatus)
          return () => registry.off('status', onStatus)
        },
        emitAttention: emitConversationAttention,
        watchConversationChanges: (listener) => {
          attentionChangeListeners.add(listener)
          return () => attentionChangeListeners.delete(listener)
        },
        watchAttentionSeen: (listener) => {
          attentionSeenListeners.add(listener)
          return () => attentionSeenListeners.delete(listener)
        },
        placeBrowser: (id, placement) =>
          placeConversationBrowser(id, placement, {
            detach: (convId) => floatingManager.detach(convId, 'browser', { focus: false }),
            setPinned: (convId) => floatingManager.setPinned(convId, 'browser', true),
            reattach: (convId) => floatingManager.reattach(convId, 'browser'),
            floatWindow: (convId) => floatingManager.getFloatWin(convId, 'browser'),
            placement: (convId) => getPlacement(convId, 'browser'),
          }),
      })
    } catch (error) {
      console.error(
        JSON.stringify({
          component: 'remote-host',
          level: 'error',
          message: error instanceof Error ? error.message : 'Startup failed',
        })
      )
      app.exit(1)
      return
    }
  }
  if (!isHeadlessInstance() && mainWindow) {
    // Phones choose a chat's model from this computer's full model catalog, including effort levels and Fast mode.
    setHostModelOptions(() => loadFleetAccountOptions())
    // The owner's other computers and phones use this one through the peer server while hosting is on (Settings → Computers).
    const hostFiles = new HostFiles({
      roots: () => hostFsRoots().map((root) => root.path),
      readRoots: () => [attachmentPreviewRoot()],
      uploadsDir: path.join(app.getPath('userData'), 'host-file-uploads'),
      archivesDir: path.join(app.getPath('userData'), 'host-file-archives'),
    })
    const editor = new HostEditor({
      ensureServer: async () => {
        await startVSCodeServerForUse()
        return vscodeServerEndpoint()
      },
      onActivity: noteRemoteEditorActivity,
    })
    const hosting = startPeerHosting({
      table: ipcHandlerTable,
      hostFiles,
      editor,
      attention: {
        permissions: getChatPermissionBroker(),
        questions: getChatQuestionBroker(),
        decisions: maestroDecisionEvents,
        hasOpenDecision: hasOpenMaestroDecision,
        watchStatuses: (listener) => {
          const onStatus = ({
            agentId,
            status,
            suppressAttention,
          }: {
            agentId: string
            status: string
            suppressAttention?: boolean
          }) => listener(agentId, status, suppressAttention ? { suppressAttention: true } : undefined)
          registry.on('status', onStatus)
          return () => registry.off('status', onStatus)
        },
        conversation: (id) => getConversation(id),
        listConversationsForAttention: () => listConversationsForAttention(),
        conversationState: (id) => {
          const state = getConversationAttentionState(id)
          if (!state) return null
          const plan = getPendingPlan(id)
          return {
            status: state.status,
            marked: state.marked,
            hasPendingPlan: plan !== null && !plan.managedByMaestro,
            hasOpenDecision: hasOpenMaestroDecision(id),
            eligible: !state.archived && !state.routine,
            routine: !state.archived && state.routine,
          }
        },
        hasPendingPlan: (id) => {
          const plan = getPendingPlan(id)
          return plan !== null && !plan.managedByMaestro
        },
        routineRun: (id) => {
          const conv = getConversation(id)
          if (conv?.scope !== 'standalone' || !conv.routineRunId) return null
          const run = getRun(conv.routineRunId)
          if (!run) return null
          const routine = getRoutine(run.routineId)
          if (!routine) return null
          const outcome =
            run.report?.outcome ?? (run.status === 'notable' || run.status === 'nothing_new' ? run.status : 'done')
          return { notify: routine.notify, outcome, active: run.status === 'running' || run.status === 'waiting' }
        },
        watchChanges: (listener) => {
          const stopPlans = observePlanEvents((conversationId) => listener(conversationId))
          const stopWorkspace = observeConversationChanges(listener)
          attentionChangeListeners.add(listener)
          return () => {
            stopPlans()
            stopWorkspace()
            attentionChangeListeners.delete(listener)
          }
        },
        watchSeen: (listener) => {
          attentionSeenListeners.add(listener)
          return () => attentionSeenListeners.delete(listener)
        },
        clearMark: clearConversationAttention,
        emitAttention: emitConversationAttention,
      },
      hostInfo: () => ({
        os: localPeerOs(),
        hostName: os.hostname(),
        homeDir: os.homedir(),
        roots: hostFsRoots().map((root) => root.path),
        // The owner sits at this computer: nothing opens on its screen for another one.
        desktopEffects: false,
        editor: true,
        // Linux desktops cannot hide the stream window yet (spec section 6, plan 3).
        browser: process.platform !== 'linux',
        computer: false,
        folderTransfers: true,
        // Its routines are its owner's to manage at it: another computer neither lists nor creates them.
        routines: false,
      }),
    })
    void hosting.start().catch((error) => console.error('[peer] hosting failed to start:', error))
    app.once('before-quit', () => void hosting.stop())
  }
  void botHost.restore()
  app.on('activate', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.show()
      mainWindow.focus()
    } else void createWindow()
  })
})

// History writes are debounced; persist the last visits in every mode, bots included.
app.on('will-quit', () => {
  flushBrowserHistory()
  unregisterAssistantShortcut()
})

app.on('window-all-closed', () => {
  if (isHeadlessInstance()) return
  flushPendingBrowserPersists()
  flushBrowserHistory()
  floatingManager.flushPendingFloatPersists()
  floatingManager.disposeAll()
  popupManager.disposeAll()
  disposeNotes()
  disposeMemory()
  disposeMemoryExtraction()
  disposeMemoryIndexService()
  stopHistoryIndexer()
  // Terminals are ended by before-quit, which reads what their shells started before hanging them up.
  disposeDrawer()
  stopVSCodeServer()
  stopSelectionBridge()

  app.quit()
})

/** Agents, terminal commands and what they left in the background: what quitting ends and the prompt warns about. */
function quitInterruptsWork(): boolean {
  return activeChatRunCount() > 0 || hasRunningTerminalCommand() || hasAnyOwnedGroups()
}

async function confirmQuit(): Promise<boolean> {
  const win = mainWindow && !mainWindow.isDestroyed() ? mainWindow : null
  if (!win || !quitInterruptsWork()) return true
  try {
    const { response } = await dialog.showMessageBox(win, {
      type: 'question',
      title: tMain('main')('dialog.quitTitle'),
      message: tMain('main')('dialog.quitTitle'),
      detail: tMain('main')('dialog.quitConfirmDetail'),
      buttons: [tMain('main')('dialog.cancel'), tMain('main')('dialog.close')],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
    })
    return response === 1 // 1 = Close; 0 = Cancel.
  } catch {
    return true
  }
}

let projectSetupsFlushed = false
let projectSetupFlushInFlight = false
let mlFlushed = false
let mlFlushInFlight = false
let quitResourcesDisposed = false
let shutdownComplete = false

let chatDisposed = false
let chatDisposing = false
let conversationProcessesStopped = false
let conversationProcessesStopping = false
let backgroundServicesStopped = false
let backgroundServicesStopping = false
/** Runs other bots' jobs on this computer; set while IPC registers. */
let runnerHost: RunnerHost | undefined
let botBrowsersClosed = false
let botBrowsersClosing = false

let appTray: Tray | null = null
let backgroundQuit = false
let quitConfirmed = false
let quitDialogOpen = false
let systemQuit = false

/** The system ends the app (shutdown, logout, a termination signal): quit with the usual cleanup and without asking. */
function quitForSystem(): void {
  systemQuit = true
  app.quit()
}

function shutdownConversationMigration(): void {
  const disposeIpc = disposeConversationMigrationIpc
  disposeConversationMigrationIpc = null
  disposeIpc?.()
  disposeConversationMoveIpc?.()
  disposeConversationMoveIpc = null
}

/**
 * Every instance serves its move endpoint (a host to the computer coordinating a move); a computer with windows also
 * coordinates moves, reaching its hosts' endpoints over their bridges and relaying packages through its transfer queue.
 */
function registerConversationMove(reg: IpcRegistrar): void {
  const local = createLocalMoveEndpoint({ appVersion: () => app.getVersion() })
  registerConversationMoveEndpointIpc(reg, local)
  if (isHeadlessInstance()) return
  const online = (hostId: HostId): boolean =>
    hostId === LOCAL_HOST_ID ||
    !!hostRegistry()
      ?.list()
      .some((host) => host.id === hostId && host.state === 'online')
  const remote = (hostId: HostId): MoveEndpoint =>
    createRemoteMoveEndpoint(hostId, {
      call: (channel, input) =>
        hostInvoker.invoke(hostId, channel, [input]).catch((error: unknown) => {
          if (error instanceof HostUnavailableError) throw new MoveError('host-unavailable', error.message)
          throw error
        }),
      onEvent: onHostEvent,
    })
  conversationMoveService = new ConversationMoveService({
    endpoint: (hostId) => {
      if (hostId === LOCAL_HOST_ID) return local
      if (!online(hostId)) throw new MoveError('host-unavailable', 'The host is not connected.')
      return remote(hostId)
    },
    hostOnline: online,
    relay: createPackageRelay(hostTransferEngine),
    localStagingDirectory: moveStagingDirectory,
    removeLocalStaging: removeMoveStaging,
  })
  disposeConversationMoveIpc?.()
  disposeConversationMoveIpc = registerConversationMoveIpc(reg, {
    service: conversationMoveService,
    emitChanged: (event) => broadcast('conversation-move:changed', event),
  })
}

/** Share one quit confirmation between window close and application quit; cancellation keeps all work alive. */
function confirmQuitOnce(preventDefault: () => void): boolean {
  // Installing an update is already an explicit user decision, so it never reopens the quit prompt.
  if (quitConfirmed || systemQuit || isE2E() || isInstalling()) return true
  preventDefault()
  if (quitDialogOpen) return false
  quitDialogOpen = true
  void confirmQuit()
    .then((ok) => {
      if (!ok) {
        backgroundQuit = false
        return
      }
      quitConfirmed = true
      app.quit()
    })
    .finally(() => {
      quitDialogOpen = false
    })
  return false
}

// Wait for project cleanup, provider runtime teardown, and pending local memory writes before exiting.
app.on('before-quit', (e) => {
  backgroundQuit = true
  if (shutdownComplete) {
    if (!finishInstall(() => e.preventDefault())) disposeUpdateService()
    return
  }
  if (!confirmQuitOnce(() => e.preventDefault())) return

  chatWindowManager?.dispose()
  assistantWindow?.dispose()
  assistantWindow = null

  // First, within the container's stop grace: once this process exits, the bots' displays stop, and a Chromium still
  // closing then loses the cookies it changed last (the session tokens Google rotates), signing the bots out.
  const environment = getEnvironmentRuntime()
  if (!botBrowsersClosed && environment) {
    e.preventDefault()
    if (!botBrowsersClosing) {
      botBrowsersClosing = true
      void environment
        .closeBrowsers()
        .catch((error) => console.warn('[bot-browser] Close on quit failed:', (error as Error).message))
        .finally(() => {
          botBrowsersClosed = true
          botBrowsersClosing = false
          app.quit()
        })
    }
    return
  }

  if (!projectSetupsFlushed && cancelProjectSetupsAndWait) {
    e.preventDefault()
    if (!projectSetupFlushInFlight) {
      projectSetupFlushInFlight = true
      void cancelProjectSetupsAndWait().finally(() => {
        projectSetupsFlushed = true
        projectSetupFlushInFlight = false
        app.quit()
      })
    }
    return
  }

  if (!backgroundServicesStopped) {
    e.preventDefault()
    if (!backgroundServicesStopping) {
      backgroundServicesStopping = true
      void Promise.allSettled([botHost.stop(), artifactHost?.stop(), runnerHost?.stop()]).finally(() => {
        backgroundServicesStopped = true
        backgroundServicesStopping = false
        app.quit()
      })
    }
    return
  }

  if (!chatDisposed) {
    e.preventDefault()
    if (!chatDisposing) {
      chatDisposing = true
      void disposeChat()
        .catch((error) => console.warn('[chat] Codex runtime teardown failed:', (error as Error).message))
        .finally(() => {
          chatDisposed = true
          chatDisposing = false
          app.quit()
        })
    }
    return
  }

  // With no runner left to start commands, end what terminals and commands left running (nohup, `server &`). Only
  // this process knows they belong to a conversation; after a restart they would run unowned for good.
  if (!conversationProcessesStopped) {
    e.preventDefault()
    if (!conversationProcessesStopping) {
      conversationProcessesStopping = true
      void stopAllConversationProcesses()
        .catch((error) => console.warn('[conversation-processes] Stop on quit failed:', (error as Error).message))
        .finally(() => {
          conversationProcessesStopped = true
          conversationProcessesStopping = false
          app.quit()
        })
    }
    return
  }

  if (!quitResourcesDisposed) {
    quitResourcesDisposed = true
    disposeRoutinesChanged?.()
    disposeRoutinesChanged = null
    routineScheduler?.stop()
    routineRunner?.dispose()
    releaseInstanceLock()
    floatingManager.flushPendingFloatPersists()
    floatingManager.disposeAll()
    popupManager.disposeAll()
    releasePowerBlocker() // Release the keep-awake assertion on shutdown.

    shutdownConversationMigration()
    killAllPtys()
    stopVSCodeServer()
    disposeDrawer()
    disposeMemoryReclaimer()
    disposeMemoryExtraction()
    disposeMemoryIndexService()
    disposeOwnedProcesses()
  }

  if (!mlFlushed && hasPendingMemoryWrites() && !isE2E()) {
    e.preventDefault()
    if (mlFlushInFlight) return
    mlFlushInFlight = true

    const flushBudgetMs = 10_000
    void flushPendingMemoryWrites(flushBudgetMs).then((flushed) => {
      if (!flushed && hasPendingMemoryWrites()) {
        console.warn('[local-ml] Shutdown indexing exceeded 10s; pending records will be reindexed on next startup')
      }
      mlFlushed = true
      mlFlushInFlight = false
      app.quit()
    })
    return
  }
  stopMlWorker()
  stopAsrWorker()
  wakeService?.stop()

  // Last step: every runner, chat and memory teardown already ran, so swapping the binary is safe.
  shutdownComplete = true
  if (!finishInstall(() => e.preventDefault())) disposeUpdateService()
})
