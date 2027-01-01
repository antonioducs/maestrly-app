import {
  shouldOpenRoutinesAgendaOnTab,
  useRoutineRunDetails,
  useRoutines,
  type RemoteRoutineFolderTarget,
} from '@/lib/routines/use-routines'
import { isRoutineHostCapable, routineHostDisplay } from '@/lib/routines/host-routines'
import { RoutinesAgendaView } from '@/components/routines/RoutinesAgendaView'
import { RoutineDetailView } from '@/components/routines/RoutineDetailView'
import { RoutineEditorDialog, type RoutineEditorTarget } from '@/components/routines/RoutineEditorDialog'
import { RoutineFolderDialog } from '@/components/routines/RoutineFolderDialog'
import { RoutineRunGoneView } from '@/components/routines/RoutineRunGoneView'
import { RoutineRunHeader } from '@/components/routines/RoutineRunHeader'
import type { SidebarTab } from '@/components/sidebar/sidebar-tabs'
import { PersonalMemoryView } from '@/components/PersonalMemoryView'
import { requestMainNavigation } from '@/lib/main-navigation'
/** Local desktop shell. Keep live conversations mounted while project panels replace the main view.
 * Native drawer and popup surfaces are suppressed whenever a DOM overlay needs to cover them. */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { PanelRight, MessagesSquare, Clock } from 'lucide-react'
import { i18n } from '@/lib/i18n'
import { setComposerPrefill } from '@/lib/composer-prefill'
import type { Conversation, Workspace } from '../preload'
import { cn } from '@/lib/utils'
import { Sidebar, type SidebarHostSection } from '@/components/Sidebar'
import { ChatView } from '@/components/chat/ChatView'
import { ChatWindowButton, ChatWindowHost } from '@/components/chat/ChatWindowHost'
import { useDetachedChatKeys } from '@/lib/chat-windows'
import { ConversationBranchChip } from '@/components/ConversationBranchChip'
import { BotConversationBadge, BotManagementControls } from '@/components/bot/BotConversationBadge'
import { NewConversationDialog } from '@/components/NewConversationDialog'
import { WorkspaceDefaultBranchDialog } from '@/components/WorkspaceDefaultBranchDialog'
import { Drawer } from '@/components/Drawer'
import { sanitizeMainOrder } from '@/lib/drawer-tabs'
import { ProjectNotesView } from '@/components/ProjectNotesView'
import { ProjectMemoryView } from '@/components/ProjectMemoryView'
import { PopupOverlay } from '@/components/PopupOverlay'
import { Button } from '@/components/ui/button'
import { Toaster, toast } from '@/components/ui/toaster'
import { SettingsProvider } from '@/lib/use-settings'
import { OnboardingProvider } from '@/lib/use-onboarding'
import { UpdateProvider } from '@/lib/use-update'
import { SettingsView } from '@/components/SettingsView'
import { ArtifactsCenter } from '@/components/artifacts/ArtifactsCenter'
import { OnboardingFlow } from '@/components/OnboardingFlow'
import { AboutModal } from '@/components/AboutModal'
import { useDrawerState } from '@/lib/use-drawer-state'
import { useWorkspaces } from '@/lib/use-workspaces'
import { useMainPanels, type FleetView } from '@/lib/use-main-panels'
import { useFleets, type FleetServers } from '@/lib/fleet/use-fleet'
import { FleetServerProvider } from '@/lib/fleet/server-context'
import { defaultFleetServer, type FleetServerId, isFleetServerId, NO_FLEET_SERVER } from '../shared/fleet-servers'
import { useBotUpdates } from '@/lib/fleet/use-bot-updates'
import { botsTabCounts, markedBots, notificationFleetView, useBotAttention } from '@/lib/fleet/bot-attention'
import { useInbox } from '@/lib/inbox/use-inbox'
import { useInboxObservations } from '@/lib/inbox/use-inbox-observations'
import { botInboxKey, conversationInboxKey, routineRunInboxKey } from '@/lib/inbox/inbox-sources'
import type { InboxItem } from '@/lib/inbox/inbox-model'
import type { InboxActions } from '@/components/inbox/use-inbox-view'
import { PersistentBotViews } from '@/components/fleet/PersistentBotViews'
import { EnvironmentView } from '@/components/fleet/EnvironmentView'
import { ServerView } from '@/components/fleet/ServerView'
import { InboxView } from '@/components/fleet/InboxView'
import { OwnerMemoryView } from '@/components/fleet/OwnerMemoryView'
import { CreateBotDialog } from '@/components/fleet/CreateBotDialog'
import { useAgentStatuses } from '@/lib/use-agent-statuses'
import { usePlans } from '@/lib/use-plans'
import { useOpenMaestroDecisionIds } from '@/lib/use-maestro-decisions'
import { ProjectSetupDialog } from '@/project-setup/ProjectSetupDialog'
import { useProjectSetup, type ProjectSetupOptions } from '@/project-setup/use-project-setup'
import { useConversationMigration } from '@/lib/use-conversation-migration'
import { ConversationMigrationDialog } from '@/components/conversation-migration/ConversationMigrationDialog'
import { MigrationRecoveryGate } from '@/components/conversation-migration/MigrationRecoveryGate'
import { useConversationMove } from '@/lib/use-conversation-move'
import { moveTargetsFor } from '@/lib/conversation-move/flow'
import { ConversationMoveDialog } from '@/components/conversation-move/ConversationMoveDialog'
import { ConversationMoveRecoveryGate } from '@/components/conversation-move/ConversationMoveRecoveryGate'
import { hostName } from '@/components/sidebar/HostSection'
import { CHAT_VIEW_COLD_TTL_MS, pruneMountedChatViews } from '@/lib/conversation-mount-lru'
import { useMemoryAutoReclaim } from '@/lib/use-memory-auto-reclaim'
import { useKeyedCallbacks } from '@/lib/keyed-callbacks'
import { hostApi, HostProvider } from '@/lib/hosts/host-context'
import { ReviewHeaderButton } from '@/components/chat/review/ReviewHeaderButton'
import { openConversationById } from '@/components/chat/ConversationDispatchCard'
import { OrchestraPanel } from '@/components/orchestra/OrchestraPanel'
import { OrchestraHeaderButton, showOrchestraHeaderButton } from '@/components/orchestra/OrchestraHeaderButton'
import { type CloseOrchestraGroup, OrchestraCloseDialog } from '@/components/orchestra/OrchestraCloseDialog'
import { countLiveOrchestraMembers, useOrchestraCloseTarget, useOrchestraOpenRequests } from '@/lib/use-orchestra'
import { useHosts } from '@/lib/hosts/use-hosts'
import { type RemoteHostShell, RemoteHostRuntime, remoteConversationLabels } from '@/lib/hosts/remote-host-runtime'
import {
  hostConversation,
  hostOfKey,
  hostTarget,
  hostWorkspace,
  isRemoteKey,
  rawId,
  shellConversation,
} from '@/lib/hosts/shell-keys'
import { HostUnavailableOverlay } from '@/components/HostUnavailableOverlay'
import { PeerPairingPrompt } from '@/components/peer/PeerPairingPrompt'
import { hostSectionStatus } from '@/lib/hosts/host-status'
import { type HostId, hostKey, LOCAL_HOST_ID } from '../shared/host-key'
import type { HostView } from '../shared/hosts'

/** The server the Bots tab shows, as this computer last chose it. */
const BOTS_SERVER_KEY = 'fleet.server'

const hostConversations = new WeakMap<Conversation, Conversation>()

/** A remote host's conversation under its own ids, one object per listed conversation, so its chat can skip renders. */
function listedHostConversation(conversation: Conversation): Conversation {
  let mapped = hostConversations.get(conversation)
  if (!mapped) {
    mapped = hostConversation(conversation)
    hostConversations.set(conversation, mapped)
  }
  return mapped
}

export function DesktopApp() {
  const fleets = useFleets()
  // The Bots tab shows one server: the one chosen while it is paired, else the default one. The choice outlives the
  // window, as this computer's own setting.
  const [chosenServer, setChosenServer] = useState<FleetServerId | null>(() => {
    const stored = localStorage.getItem(BOTS_SERVER_KEY)
    return isFleetServerId(stored) ? stored : null
  })
  const chooseServer = useCallback((serverId: FleetServerId) => {
    localStorage.setItem(BOTS_SERVER_KEY, serverId)
    setChosenServer(serverId)
  }, [])
  const botsServer =
    chosenServer && fleets.servers.some((server) => server.id === chosenServer)
      ? chosenServer
      : (defaultFleetServer(fleets.servers)?.id ?? NO_FLEET_SERVER)
  return (
    <FleetServerProvider serverId={botsServer}>
      <DesktopShell fleets={fleets} botsServer={botsServer} onBotsServer={chooseServer} />
    </FleetServerProvider>
  )
}

function DesktopShell({
  fleets,
  botsServer,
  onBotsServer,
}: {
  fleets: FleetServers
  botsServer: FleetServerId
  onBotsServer: (serverId: FleetServerId) => void
}) {
  const api = hostApi(LOCAL_HOST_ID)
  const { t } = useTranslation('ui')
  const { t: tRoutines } = useTranslation('routines')
  const [active, setActive] = useState<Conversation | null>(null)
  const mainRef = useRef<HTMLElement>(null)

  const [mountedConvs, setMountedConvs] = useState<Conversation[]>([])
  const detachedChatKeys = useDetachedChatKeys()
  const [unsafeChatIds, setUnsafeChatIds] = useState<ReadonlySet<string>>(new Set())
  const lastVisibleAtRef = useRef<Record<string, number>>({})
  const [hardPressure, setHardPressure] = useState(false)
  const autoReclaimEnabled = useMemoryAutoReclaim()
  const drawer = useDrawerState({ active, mainRef, setMountedConvs })
  const {
    drawerOpen,
    setDrawerOpen,
    drawerTab,
    setDrawerTabByConv,
    setActiveDrawerTab,
    openTabs,
    setOpenTabsByConv,
    openDrawerTab,
    closeDrawerTab,
    reorderOpenTabs,
    hydrateOpenTabs,
    setDrawerOpenByConv,
    setMainTabOrderByConv,
    setDrawerWidthByConv,
    setDrawerFullByConv,
    mainTabOrder,
    forgetConvDrawerState,
    drawerWidth,
    toggleDrawerFull,
    fullActive,
    dragging,
    drawerShortcutLabel,
    openFolderShortcutLabel,
  } = drawer
  // A conversation of the window carries its host in its id (see lib/hosts/shell-keys). What this computer's own
  // hooks and dialogs take is its conversation only: a remote host's is handled by that host's runtime below.
  const activeRemote = active !== null && isRemoteKey(active.id)
  const activeLocal = activeRemote ? null : active
  const ws = useWorkspaces({ active: activeLocal, setActive, forgetConvDrawerState })
  const {
    workspaces,
    standaloneConversations,
    standaloneArchivedCount,
    handleReorderStandaloneConversations,
    groups,
    showArchived,
    setShowArchived,
    refreshWorkspaces,
    reconcileWorkspace,
    handleRemoveWorkspace,
    handleRename,
    handleArchive,
    handlePinConversation,
    handleDelete,
    handleArchiveSiblings,
    handleDeleteSiblings,
    handleDeleteConversations,
    handleReorderWorkspaces,
    handleReorderConversations,
    handleCreateGroup,
    handleRenameGroup,
    handleDeleteGroup,
    handleReorderGroups,
    handleToggleGroupCollapsed,
    handleMoveWorkspaceToGroup,
    handleToggleWorkspaceCollapsed,
  } = ws
  // Remote hosts: what each one lists arrives from its runtime (rendered below), already keyed for the window.
  const hosts = useHosts()
  const remoteHosts = useMemo(() => hosts.filter((host) => host.remote), [hosts])
  const hostViews = useMemo(() => new Map<HostId, HostView>(hosts.map((host) => [host.id, host])), [hosts])
  const [remote, setRemote] = useState<Record<HostId, RemoteHostShell>>({})
  // This app's version, to say which of the two to update when a host runs another one.
  const [appVersion, setAppVersion] = useState<string | null>(null)
  useEffect(() => {
    if (remoteHosts.length === 0 || appVersion !== null) return
    void window.api
      .getAppInfo()
      .then((info) => setAppVersion(info.version))
      .catch(() => undefined)
  }, [remoteHosts.length, appVersion])
  const remoteRef = useRef(remote)
  remoteRef.current = remote
  const onRemoteChange = useCallback((shell: RemoteHostShell) => {
    setRemote((previous) => {
      const known = previous[shell.hostId]
      // A host that answers again lists from scratch: until it has, what it listed before stays on screen.
      const next = shell.loaded || !known?.loaded ? shell : { ...known, actions: shell.actions }
      return { ...previous, [shell.hostId]: next }
    })
  }, [])
  useEffect(() => {
    const present = new Set(remoteHosts.map((host) => host.id))
    setRemote((previous) =>
      Object.keys(previous).every((id) => present.has(id))
        ? previous
        : Object.fromEntries(Object.entries(previous).filter(([id]) => present.has(id)))
    )
    // A conversation of a host that left (its server was disconnected) is no longer shown.
    setActive((current) => (current && isRemoteKey(current.id) && !present.has(hostOfKey(current.id)) ? null : current))
  }, [remoteHosts])
  const remoteLists = useRef<{ sources: unknown[]; conversations: Conversation[] }>({ sources: [], conversations: [] })
  const remoteConversations = useMemo(() => {
    // Statuses of a remote host change far more often than its lists: the list of conversations keeps its identity.
    const shells = Object.values(remote)
    const sources = shells.flatMap((shell) => [shell.standaloneConversations, shell.workspaces])
    const cached = remoteLists.current
    if (sources.length === cached.sources.length && sources.every((item, index) => item === cached.sources[index]))
      return cached.conversations
    const conversations: Conversation[] = shells.flatMap((shell) => [
      ...shell.standaloneConversations,
      ...shell.workspaces.flatMap((workspace) => workspace.conversations),
    ])
    remoteLists.current = { sources, conversations }
    return conversations
  }, [remote])
  // The remote conversations the window listed last, whose windows and views close once they leave the lists.
  const remoteListedRef = useRef(new Set<string>())
  // Floating windows of a remote host's conversation are named after it; the lists change only as the hosts list again.
  useEffect(() => {
    window.api.drawerSetRemoteConversations(remoteConversationLabels(Object.values(remoteRef.current)))
  }, [remoteConversations])
  const handleConversationExperienceChange = useCallback(
    (conversationId: string, experience: Conversation['experience']) => {
      setActive((current) =>
        current?.id === conversationId && current.scope !== 'standalone' ? { ...current, experience } : current
      )
      setMountedConvs((current) =>
        current.map((conversation) =>
          conversation.id === conversationId && conversation.scope !== 'standalone'
            ? { ...conversation, experience }
            : conversation
        )
      )
      if (isRemoteKey(conversationId)) void remoteRef.current[hostOfKey(conversationId)]?.actions.refresh()
      else void refreshWorkspaces()
    },
    [refreshWorkspaces]
  )
  const allConversations = useMemo(
    () => [
      ...standaloneConversations,
      ...workspaces.flatMap((workspace) => workspace.conversations),
      ...remoteConversations,
    ],
    [workspaces, standaloneConversations, remoteConversations]
  )
  useEffect(() => {
    setActive((current) => {
      if (current?.scope !== 'standalone') return current
      const refreshed = standaloneConversations.find((conversation) => conversation.id === current.id)
      return refreshed && refreshed.name !== current.name ? { ...current, name: refreshed.name } : current
    })
  }, [standaloneConversations])
  const protectedChatIds = useMemo(() => {
    const ids = new Set<string>()
    for (const key of detachedChatKeys) {
      if (key.startsWith('conversation:')) ids.add(key.slice('conversation:'.length))
    }
    return ids
  }, [detachedChatKeys])

  // One project setup at a time, on the host it was asked for; its workspaces keep that host's own ids.
  const [projectHost, setProjectHost] = useState<HostId>(LOCAL_HOST_ID)
  const projectHostRef = useRef<HostId>(LOCAL_HOST_ID)
  const reconcileProjectWorkspace = useCallback(
    async (workspaceId: string) => {
      const host = projectHostRef.current
      if (host === LOCAL_HOST_ID) return reconcileWorkspace(workspaceId)
      const listed = await remoteRef.current[host]?.actions.reconcileWorkspace(hostKey(host, workspaceId))
      return listed ? hostWorkspace(listed) : null
    },
    [reconcileWorkspace]
  )
  const projectSetup = useProjectSetup(reconcileProjectWorkspace, projectHost)
  const [focusedWorkspaceId, setFocusedWorkspaceId] = useState<string | null>(null)
  // Projects a chat created or cloned appear in the sidebar without a manual refresh; the chat card can focus them.
  useEffect(() => api.onWorkspacesChanged(() => void refreshWorkspaces()), [api, refreshWorkspaces])
  useEffect(() => {
    const focus = (event: Event) => {
      // A shell key: the card may sit in a conversation of a workspaces host, which lists its own workspaces.
      const workspaceKey = (event as CustomEvent<{ workspaceId?: string }>).detail?.workspaceId
      if (!workspaceKey) return
      const host = hostOfKey(workspaceKey)
      const listed =
        host === LOCAL_HOST_ID ? refreshWorkspaces() : (remoteRef.current[host]?.actions.refresh() ?? Promise.resolve())
      void listed.then(() => {
        setFocusedWorkspaceId(null)
        requestAnimationFrame(() => setFocusedWorkspaceId(workspaceKey))
      })
    }
    window.addEventListener('maestrly:focus-workspace', focus)
    return () => window.removeEventListener('maestrly:focus-workspace', focus)
  }, [refreshWorkspaces])
  const requestProjectOn = useCallback(
    async (hostId: HostId, options?: ProjectSetupOptions): Promise<Workspace | null> => {
      setFocusedWorkspaceId(null)
      projectHostRef.current = hostId
      setProjectHost(hostId)
      const workspace = await projectSetup.requestProject(options)
      if (workspace) setFocusedWorkspaceId(hostKey(hostId, workspace.id))
      return workspace
    },
    [projectSetup.requestProject]
  )
  const requestProject = useCallback(
    (options?: ProjectSetupOptions) => requestProjectOn(LOCAL_HOST_ID, options),
    [requestProjectOn]
  )
  // Links to a conversation or its memory find it among the conversations of every host, keyed for the window.
  const everyHostWorkspaces = useMemo(
    () => [...workspaces, ...Object.values(remote).flatMap((shell) => shell.workspaces)],
    [workspaces, remote]
  )
  const everyHostChats = useMemo(
    () => [...standaloneConversations, ...Object.values(remote).flatMap((shell) => shell.standaloneConversations)],
    [standaloneConversations, remote]
  )
  const refreshHostWorkspaces = useCallback(
    async (hostId: HostId) =>
      hostId === LOCAL_HOST_ID ? refreshWorkspaces() : ((await remoteRef.current[hostId]?.actions.refresh()) ?? []),
    [refreshWorkspaces]
  )
  const nav = useMainPanels({
    workspaces: everyHostWorkspaces,
    standaloneConversations: everyHostChats,
    setActive,
    refreshWorkspaces,
    refreshHostWorkspaces,
  })
  const fleet = fleets.controller(botsServer)
  const botUpdates = useBotUpdates(fleet)
  const botAttention = useBotAttention()
  const botMarks = botAttention.marks
  // The Bots tab's badge counts what waits for the owner on every server, and the bots with something new; the
  // switcher, on each.
  const pendingByServer = botsTabCounts(
    botMarks,
    fleets.servers.map((server) => {
      const { snapshot } = fleets.controller(server.id).state
      return { serverId: server.id, inbox: snapshot.inbox.length, bots: snapshot.bots }
    })
  )
  const shownMarkedBots = useMemo(
    () => markedBots(botMarks, botsServer, fleet.state.snapshot.bots),
    [botMarks, botsServer, fleet.state.snapshot.bots]
  )
  const [tabRequest, setTabRequest] = useState<{ tab: SidebarTab; requestId: number } | null>(null)
  const tabRequestSeqRef = useRef(0)
  const requestSidebarTab = useCallback((tab: SidebarTab) => {
    setTabRequest({ tab, requestId: ++tabRequestSeqRef.current })
  }, [])
  // A machine Settings asks the sidebar to show, such as a computer just paired.
  const [hostRequest, setHostRequest] = useState<{ hostId: HostId; requestId: number } | null>(null)
  const openFleetView = useCallback(
    (view: FleetView) => {
      nav.openFleetView(view)
      requestSidebarTab('bots')
    },
    [nav.openFleetView, requestSidebarTab]
  )
  const openFleetBot = useCallback(
    (botId: string, screen = false) => {
      openFleetView({ kind: 'bot', botId, tab: screen ? 'screen' : 'conversation' })
    },
    [openFleetView]
  )
  const openFleetEnvironment = useCallback(
    (environmentId: string) => openFleetView({ kind: 'environment', environmentId, tab: 'overview' }),
    [openFleetView]
  )
  const {
    projectNotesWs,
    setProjectNotesWs,
    memoryTarget,
    showPersonalMemoryOf,
    focusMemoryId,
    focusMemoryRequest,
    setProjectMemoryWs,
    settingsOpen,
    setSettingsOpen,
    artifactsOpen,
    setArtifactsOpen,
    settingsSection,
    settingsRequest,
    onboardingOpen,
    setOnboardingOpen,
    onboardingChecked,
    mainOverride,
    fleetView,
    createBot,
    setCreateBot,
    createBotEnvironmentId,
    openCreateBot,
    openSettings,
    openOnboarding,
    handleSelect,
    handleCreated,
    completeOnboarding,
  } = nav

  const [remoteRoutineFolder, setRemoteRoutineFolder] = useState<RemoteRoutineFolderTarget | null>(null)
  const routinesCtrl = useRoutines({
    hosts,
    detailRoutineId: nav.routinesView?.kind === 'routine' ? nav.routinesView.id : null,
    onNavigateAgenda: () => {
      nav.openRoutinesView({ kind: 'agenda' })
      requestSidebarTab('routines')
    },
    onNavigateRoutine: (routineId) => {
      nav.openRoutinesView({ kind: 'routine', id: routineId })
      requestSidebarTab('routines')
    },
    onOpenRemoteFolder: setRemoteRoutineFolder,
  })

  useEffect(() => {
    const switchTab = () => requestSidebarTab('routines')
    window.addEventListener('maestrly:open-agenda', switchTab)
    window.addEventListener('maestrly:open-routine', switchTab)
    return () => {
      window.removeEventListener('maestrly:open-agenda', switchTab)
      window.removeEventListener('maestrly:open-routine', switchTab)
    }
  }, [requestSidebarTab])

  const openRoutineRun = useCallback((routineId: string, runId: string) => {
    window.dispatchEvent(new CustomEvent('maestrly:open-routine-run', { detail: { routineId, runId } }))
  }, [])
  const activeRoutineRunId =
    active && active.scope === 'standalone' && active.routineRunId
      ? hostKey(hostOfKey(active.id), active.routineRunId)
      : null
  const activeRoutineRunDetails = useRoutineRunDetails(activeRoutineRunId)
  const goneRoutineRunDetails = useRoutineRunDetails(
    nav.routinesView?.kind === 'run-gone' ? nav.routinesView.runId : null
  )
  const [routineEditorTarget, setRoutineEditorTarget] = useState<RoutineEditorTarget | null>(null)

  useEffect(() => {
    const onScheduleFromChat = (event: Event) => {
      const detail = (
        event as CustomEvent<{
          sourceHostId?: HostId
          sourceConversationId: string
          originTitle?: string
          initialInstruction?: string
          initialPermMode?: 'ask' | 'auto' | 'full'
          initialModel?: { providerId: string; modelId: string; reasoning: string; fastMode: boolean }
          onCreated?: () => void
        }>
      ).detail
      if (!detail?.sourceConversationId) return
      setRoutineEditorTarget({
        kind: 'new',
        initialHostId: detail.sourceHostId ?? hostOfKey(detail.sourceConversationId),
        sourceConversationId: detail.sourceConversationId,
        originTitle: detail.originTitle,
        initialInstruction: detail.initialInstruction,
        initialPermMode: detail.initialPermMode,
        initialModel: detail.initialModel as RoutineEditorTarget extends { initialModel?: infer M } ? M : never,
        onCreated: detail.onCreated,
      })
    }
    const onAdjustProposal = (event: Event) => {
      const detail = (
        event as CustomEvent<{
          proposalId: string
          proposalHostId?: HostId
          targetHostId?: HostId
          conversationId?: string
          draft: import('../shared/routines').RoutineDraft
          originTitle?: string
        }>
      ).detail
      if (!detail?.proposalId || !detail.draft) return
      const proposalHostId = detail.proposalHostId ?? LOCAL_HOST_ID
      setRoutineEditorTarget({
        kind: 'proposal',
        initialHostId: detail.targetHostId ?? proposalHostId,
        draft: detail.draft,
        originTitle: detail.originTitle,
        onConfirmDraft: async (editedDraft, targetHostId) => {
          await routinesCtrl.createFromProposal({
            proposalHostId,
            targetHostId,
            proposalId: detail.proposalId,
            draft: editedDraft,
            originConversationId: detail.conversationId,
            originTitle: detail.originTitle,
          })
        },
      })
    }
    window.addEventListener('maestrly:schedule-from-chat', onScheduleFromChat)
    window.addEventListener('maestrly:adjust-routine-proposal', onAdjustProposal)
    return () => {
      window.removeEventListener('maestrly:schedule-from-chat', onScheduleFromChat)
      window.removeEventListener('maestrly:adjust-routine-proposal', onAdjustProposal)
    }
  }, [routinesCtrl])

  const creatingChatRef = useRef(false)
  const [creatingChat, setCreatingChat] = useState(false)
  const handleNewChat = useCallback(async () => {
    if (creatingChatRef.current) return
    creatingChatRef.current = true
    setCreatingChat(true)
    try {
      const conversation = await api.createStandaloneConversation()
      await handleCreated(conversation)
      handleSelect(conversation)
    } catch (error) {
      alert(i18n.t('ui:app.createChatFailed', { error: String(error) }))
    } finally {
      creatingChatRef.current = false
      setCreatingChat(false)
    }
  }, [handleCreated, handleSelect, api])

  const [creatingRemoteChat, setCreatingRemoteChat] = useState<HostId | null>(null)
  const creatingRemoteChatRef = useRef(false)
  const handleNewRemoteChat = useCallback(
    async (hostId: HostId) => {
      const actions = remoteRef.current[hostId]?.actions
      if (!actions || creatingRemoteChatRef.current) return
      creatingRemoteChatRef.current = true
      setCreatingRemoteChat(hostId)
      try {
        handleSelect(await actions.newChat())
      } catch (error) {
        alert(i18n.t('ui:app.createChatFailed', { error: String(error) }))
      } finally {
        creatingRemoteChatRef.current = false
        setCreatingRemoteChat(null)
      }
    },
    [handleSelect]
  )
  const handleRemoteCreated = useCallback(
    async (hostId: HostId, conversation: Conversation) => {
      await remoteRef.current[hostId]?.actions.refresh()
      handleSelect(shellConversation(hostId, conversation))
    },
    [handleSelect]
  )

  // A new conversation for a given request, such as a suggestion in the Artifacts center: it opens with the request
  // in its composer, ready to edit and send, and with Maestrly tools on when the request needs them.
  useEffect(() => {
    const onRequest = (event: Event) => {
      const detail = (event as CustomEvent<{ prompt?: unknown; appTools?: unknown; settle?: () => void }>).detail
      const prompt = typeof detail?.prompt === 'string' ? detail.prompt.trim() : ''
      if (!prompt) return
      if (creatingChatRef.current) return detail.settle?.()
      creatingChatRef.current = true
      setCreatingChat(true)
      void (async () => {
        try {
          const conversation = await api.createStandaloneConversation()
          if (detail.appTools === true)
            await api.chatSetConvTools(conversation.id, { app: true }).catch(() => undefined)
          setComposerPrefill(conversation.id, prompt)
          await handleCreated(conversation)
          handleSelect(conversation)
        } catch (error) {
          alert(i18n.t('ui:app.createChatFailed', { error: String(error) }))
        } finally {
          creatingChatRef.current = false
          setCreatingChat(false)
          detail.settle?.()
        }
      })()
    }
    window.addEventListener('maestrly:new-chat-with-prompt', onRequest)
    return () => window.removeEventListener('maestrly:new-chat-with-prompt', onRequest)
  }, [handleCreated, handleSelect])

  const agents = useAgentStatuses({
    refreshWorkspaces,
    activeId: activeLocal?.id ?? null,
    mainOverride,
  })
  const { acknowledgeConversation } = agents
  // What the window shows of every host together: this computer's, and each remote host's under its keys.
  const statuses = useMemo(
    () => Object.assign({}, agents.statuses, ...Object.values(remote).map((shell) => shell.statuses)),
    [agents.statuses, remote]
  ) as typeof agents.statuses
  const remoteAttention = useMemo(() => Object.values(remote).flatMap((shell) => [...shell.attention]), [remote])
  const attention = useMemo(
    () => (remoteAttention.length ? new Set([...agents.attention, ...remoteAttention]) : agents.attention),
    [agents.attention, remoteAttention]
  )
  const handleSidebarConversationSelect = useCallback(
    (conv: Conversation) => {
      if (isRemoteKey(conv.id)) remoteRef.current[hostOfKey(conv.id)]?.actions.acknowledgeConversation(conv.id)
      else acknowledgeConversation(conv.id)
      handleSelect(conv)
    },
    [acknowledgeConversation, handleSelect]
  )
  const onChatEvictionSafetyChange = useCallback((conversationId: string, safeToEvict: boolean) => {
    setUnsafeChatIds((previous) => {
      const isUnsafe = previous.has(conversationId)
      if (isUnsafe === !safeToEvict) return previous
      const next = new Set(previous)
      if (safeToEvict) next.delete(conversationId)
      else next.add(conversationId)
      return next
    })
  }, [])
  const plan = usePlans({ openDrawerTab, setDrawerOpenByConv })
  const plans = useMemo(
    () => Object.assign({}, plan.plans, ...Object.values(remote).map((shell) => shell.plans)) as typeof plan.plans,
    [plan.plans, remote]
  )
  const pendingPlanIds = useMemo(
    () => new Set([...plan.pendingPlanIds, ...Object.values(remote).flatMap((shell) => [...shell.pendingPlanIds])]),
    [plan.pendingPlanIds, remote]
  )
  const localOpenDecisionIds = useOpenMaestroDecisionIds()
  const openDecisionIds = useMemo(
    () => new Set([...localOpenDecisionIds, ...Object.values(remote).flatMap((shell) => [...shell.openDecisionIds])]),
    [localOpenDecisionIds, remote]
  )

  // The notifications center: what every host and server has for the owner, opened without leaving it.
  const inboxObservations = useInboxObservations({
    workspaces,
    standaloneConversations,
    remote,
    hosts,
    statuses,
    attention,
    pendingPlanIds,
    openDecisionIds,
    fleetServers: fleets.servers,
    fleetSnapshots: fleets.servers.map((server) => fleets.controller(server.id).state.snapshot),
    botMarks,
    botEvents: botAttention.events,
    routines: routinesCtrl.routines,
    runsByRoutine: routinesCtrl.runsByRoutine,
    t,
    tRoutines,
  })
  const {
    markRead: markInboxRead,
    dismiss: dismissInboxItem,
    restore: restoreInboxItem,
    ...inbox
  } = useInbox(inboxObservations)
  // The item opened last from the center, to show it selected there while it is on screen.
  const [inboxOpened, setInboxOpened] = useState<InboxItem | null>(null)
  const allConversationsRef = useRef(allConversations)
  allConversationsRef.current = allConversations
  const inboxActions = useMemo((): InboxActions => {
    /** Clears what marks the item where it lives: on its host, or on this computer for a bot. */
    const clearMark = (item: InboxItem): void => {
      const { target } = item
      if (target.kind === 'conversation') {
        if (!isRemoteKey(target.conversationId)) acknowledgeConversation(target.conversationId)
        else remoteRef.current[hostOfKey(target.conversationId)]?.actions.acknowledgeConversation(target.conversationId)
      } else if (target.kind === 'routine-run') {
        const { id, api } = hostTarget(target.runId)
        void api.routinesMarkRunSeen(id)
      } else if (!item.ownRead) window.api.fleetSeeBotAttention({ serverId: target.serverId, botId: target.botId })
    }
    const open = (item: InboxItem): void => {
      setInboxOpened(item)
      const { target } = item
      if (target.kind === 'routine-run') {
        if (item.group !== 'waiting') markInboxRead([item.key])
        openRoutineRun(target.routineId, target.runId)
        return
      }
      markInboxRead([item.key])
      if (target.kind === 'conversation') {
        const conversation = allConversationsRef.current.find(({ id }) => id === target.conversationId)
        if (conversation) handleSidebarConversationSelect(conversation)
        return
      }
      if (!fleets.servers.some((server) => server.id === target.serverId)) return
      // The owner chose to see it, as a conversation opened from a list: its mark goes even in a window not focused.
      clearMark(item)
      // The sidebar stays on the center.
      onBotsServer(target.serverId)
      nav.openFleetView(notificationFleetView(target))
    }
    return {
      open,
      reveal: open,
      markRead: (items) => {
        markInboxRead(items.map(({ key }) => key))
        for (const item of items) clearMark(item)
      },
      dismiss: (item) => dismissInboxItem(item.key),
      restore: restoreInboxItem,
      resolveBotRequest: async (item, reply) => {
        const { target } = item
        if (target.kind !== 'bot' || !target.requestId) return
        await fleets.controller(target.serverId).resolve(target.botId, target.requestId, { kind: 'permission', reply })
      },
    }
  }, [
    acknowledgeConversation,
    dismissInboxItem,
    fleets,
    handleSidebarConversationSelect,
    markInboxRead,
    nav.openFleetView,
    onBotsServer,
    openRoutineRun,
    restoreInboxItem,
  ])
  const inboxActiveKey = ((): string | null => {
    if (nav.routinesView?.kind === 'run-gone') return routineRunInboxKey(nav.routinesView.runId)
    if (mainOverride === 'fleet' && fleetView?.kind === 'bot') {
      const opened = inboxOpened?.target
      return opened?.kind === 'bot' && opened.serverId === botsServer && opened.botId === fleetView.botId
        ? inboxOpened!.key
        : botInboxKey(botsServer, fleetView.botId)
    }
    if (!mainOverride && active?.scope === 'standalone' && active.routineRunId) {
      return routineRunInboxKey(hostKey(hostOfKey(active.id), active.routineRunId))
    }
    return !mainOverride && active ? conversationInboxKey(active.id) : null
  })()
  const [dialogWs, setDialogWs] = useState<string | null>(null)

  const [branchDialogWs, setBranchDialogWs] = useState<string | null>(null)
  // Whether the sidebar's list panel is open; its icon rail always stays. Remembered across launches.
  const [sidebarOpen, setSidebarOpen] = useState(() => localStorage.getItem('sidebar.collapsed') !== '1')
  const setSidebarCollapsed = useCallback((collapsed: boolean) => {
    setSidebarOpen(!collapsed)
    localStorage.setItem('sidebar.collapsed', collapsed ? '1' : '0')
  }, [])
  // Settings take the whole window beside the rail; the remembered preference returns when they close.
  const sidebarPanelOpen = sidebarOpen && !settingsOpen
  const handleSidebarCollapsedChange = useCallback(
    (collapsed: boolean) => {
      if (settingsOpen && !collapsed) {
        requestMainNavigation(() => {
          setSettingsOpen(false)
          setSidebarCollapsed(false)
        })
        return
      }
      setSidebarCollapsed(collapsed)
    },
    [settingsOpen, setSettingsOpen, setSidebarCollapsed]
  )

  const [openTargets, setOpenTargets] = useState<{ vscode: boolean }>({ vscode: false })
  const migration = useConversationMigration({
    active: activeLocal,
    refreshWorkspaces,
    focusConversation: handleSelect,
  })
  // A moved conversation is shown once its new host lists it, which a remote host does a render after it answers.
  const [pendingFocusKey, setPendingFocusKey] = useState<string | null>(null)
  useEffect(() => {
    if (!pendingFocusKey) return
    const moved = everyHostWorkspaces
      .flatMap((workspace) => workspace.conversations)
      .find((conversation) => conversation.id === pendingFocusKey)
    if (!moved) return
    setPendingFocusKey(null)
    handleSelect(moved)
  }, [pendingFocusKey, everyHostWorkspaces, handleSelect])
  const refreshHost = useCallback(
    (hostId: HostId): Promise<unknown> =>
      hostId === LOCAL_HOST_ID
        ? refreshWorkspaces()
        : (remoteRef.current[hostId]?.actions.refresh() ?? Promise.resolve()),
    [refreshWorkspaces]
  )
  const move = useConversationMove({ refreshHost, focusConversationKey: setPendingFocusKey })
  const hostLabel = useCallback(
    (hostId: HostId): string => {
      const view = hostViews.get(hostId)
      return view ? hostName(view, t) : hostId
    },
    [hostViews, t]
  )
  useEffect(() => {
    api.getOpenTargets().then((t) => setOpenTargets({ vscode: t.vscode }))
  }, [api])

  useEffect(() => {
    if (!active) return
    setMountedConvs((prev) => {
      const i = prev.findIndex((c) => c.id === active.id)
      const next =
        i === -1 ? [...prev, active] : prev.map((conversation, index) => (index === i ? active : conversation))

      if (i !== -1) {
        next.splice(i, 1)
        next.push(active)
      }
      return next
    })
  }, [active])

  useEffect(() => {
    if (!active) return
    lastVisibleAtRef.current[active.id] = Date.now()
  }, [active?.id])

  // Conversation state the main process moved — a bot paused, a chat released — reaches the open chat
  // itself, not only the sidebar: the composer and its notices read this object.
  useEffect(
    () =>
      api.onConversationOpen(({ conversation }) => {
        if (!conversation?.id) return
        setActive((current) => (current?.id === conversation.id ? conversation : current))
        setMountedConvs((current) => current.map((item) => (item.id === conversation.id ? conversation : item)))
      }),
    [api]
  )

  useEffect(() => {
    return (
      window.api.onMemoryPressure?.((event) => {
        setHardPressure(autoReclaimEnabled === true && event.level === 'hard')
      }) ?? (() => {})
    )
  }, [autoReclaimEnabled])

  useEffect(() => {
    if (autoReclaimEnabled !== true) setHardPressure(false)
  }, [autoReclaimEnabled])

  useEffect(() => {
    if (autoReclaimEnabled !== true) return
    setMountedConvs((prev) =>
      pruneMountedChatViews(prev, statuses, active?.id ?? null, unsafeChatIds, undefined, undefined, {
        autoReclaimEnabled,
        lastVisibleAt: lastVisibleAtRef.current,
        hardPressure,
        protectedIds: protectedChatIds,
      })
    )
  }, [active?.id, autoReclaimEnabled, hardPressure, protectedChatIds, statuses, mountedConvs.length, unsafeChatIds])

  useEffect(() => {
    if (autoReclaimEnabled !== true) return
    const timer = window.setInterval(
      () => {
        setMountedConvs((prev) =>
          pruneMountedChatViews(prev, statuses, active?.id ?? null, unsafeChatIds, undefined, undefined, {
            autoReclaimEnabled,
            lastVisibleAt: lastVisibleAtRef.current,
            hardPressure,
            protectedIds: protectedChatIds,
          })
        )
      },
      Math.min(30_000, CHAT_VIEW_COLD_TTL_MS)
    )
    return () => window.clearInterval(timer)
  }, [active?.id, autoReclaimEnabled, hardPressure, protectedChatIds, statuses, unsafeChatIds])

  useEffect(() => {
    const live = new Set(allConversations.map((c) => c.id))
    // A remote host's list reaches the window a render after the host answered: a conversation just created or
    // opened there stays mounted meanwhile.
    if (active && isRemoteKey(active.id)) live.add(active.id)
    // Routine run conversations are filtered out of normal chat lists; keep open ones live until deleted.
    const existingRoutineIds = new Set(routinesCtrl.routines.map((r) => r.id))
    const deletedRunIds = new Set<string>()
    for (const runs of Object.values(routinesCtrl.runsByRoutine)) {
      for (const run of runs) if (run.conversationDeleted) deletedRunIds.add(run.id)
    }
    for (const run of routinesCtrl.detailRuns) {
      if (run.conversationDeleted) deletedRunIds.add(run.id)
    }
    const isLiveRoutineConv = (conv: Conversation) =>
      conv.scope === 'standalone' &&
      Boolean(conv.routineRunId) &&
      (!conv.routineId || existingRoutineIds.has(conv.routineId) || routinesCtrl.routines.length === 0) &&
      !deletedRunIds.has(conv.routineRunId!)
    if (active && isLiveRoutineConv(active)) live.add(active.id)
    for (const conv of mountedConvs) {
      if (isLiveRoutineConv(conv)) live.add(conv.id)
    }
    setMountedConvs((prev) => (prev.some((c) => !live.has(c.id)) ? prev.filter((c) => live.has(c.id)) : prev))
    // This computer does not store a remote host's conversations: one that left the window's lists (deleted, archived
    // or moved there, or its host disconnected) has its popups, floating windows and views closed here.
    for (const id of remoteListedRef.current) if (!live.has(id)) window.api.drawerDisposeConversation(id)
    remoteListedRef.current = new Set([...live].filter(isRemoteKey))
    const pruneDead = <T,>(prev: Record<string, T>): Record<string, T> => {
      const dead = Object.keys(prev).filter((id) => !live.has(id))
      if (dead.length === 0) return prev
      const next = { ...prev }
      for (const id of dead) delete next[id]
      return next
    }
    setDrawerOpenByConv(pruneDead)
    setDrawerTabByConv(pruneDead)
    setOpenTabsByConv(pruneDead)
    setDrawerWidthByConv(pruneDead)
    setDrawerFullByConv(pruneDead)

    hydrateOpenTabs(
      allConversations.map((conv) => ({
        conv,
        openTabs: conv.uiPrefs?.openTabs,
        activeTab: conv.uiPrefs?.activeTab,
      }))
    )

    setMainTabOrderByConv((prev) => {
      let next = prev
      for (const conv of allConversations) {
        if (next[conv.id]) continue
        const saved = conv.uiPrefs?.mainTabOrder
        if (saved?.length) {
          if (next === prev) next = { ...prev }
          next[conv.id] = sanitizeMainOrder(saved, conv)
        }
      }
      return pruneDead(next)
    })
  }, [allConversations, active?.id, routinesCtrl.routines, routinesCtrl.runsByRoutine, routinesCtrl.detailRuns])

  useEffect(
    () => window.api.onWindowFullscreen((full) => document.documentElement.classList.toggle('is-fullscreen', full)),
    []
  )

  // A clicked notification shows what it is about: a conversation of any host, or a bot of any server at the run or
  // thread it names.
  useEffect(
    () =>
      window.api.onNotificationOpen((target) => {
        if (target.kind === 'conversation') {
          window.dispatchEvent(
            new CustomEvent('maestrly:open-conversation', { detail: { conversationId: target.conversationId } })
          )
          return
        }
        if (target.kind === 'backups') {
          openSettings('fleet', { fleetServer: target.serverId })
          return
        }
        if (target.kind === 'routine-run') {
          window.dispatchEvent(
            new CustomEvent('maestrly:open-routine-run', {
              detail: { routineId: target.routineId, runId: target.runId },
            })
          )
          return
        }
        if (!fleets.servers.some((server) => server.id === target.serverId)) return
        onBotsServer(target.serverId)
        openFleetView(notificationFleetView(target))
      }),
    [fleets.servers, onBotsServer, openFleetView, openSettings]
  )

  // The app icon counts the conversations of every host that wait for the owner, and what the Bots tab counts.
  const badgeCount = attention.size + Object.values(pendingByServer).reduce((sum, count) => sum + count, 0)
  useEffect(() => {
    window.api.setAppBadgeCount(badgeCount)
  }, [badgeCount])

  const routineToastHostsKey = hosts
    .filter((host) => isRoutineHostCapable(host) && (!host.remote || host.state === 'online'))
    .map((host) => `${host.id}@${host.epoch}`)
    .join('|')

  useEffect(() => {
    const onlineHosts = hosts.filter((host) => isRoutineHostCapable(host) && (!host.remote || host.state === 'online'))
    const tr = (key: string, opts?: Record<string, unknown>): string => String(i18n.t(`routines:${key}` as never, opts as never))
    const unsubs = onlineHosts.map((host) =>
      hostApi(host.id).onRoutinesToast?.((payload) => {
        const keyedRoutineId = hostKey(host.id, payload.routine.id)
        const keyedRunId = hostKey(host.id, payload.run.id)
        const hostSuffix = host.remote ? ` · ${routineHostDisplay(host, host.id, tr).label}` : ''
        const titleWithHost = `${payload.routine.title}${hostSuffix}`
        const openRun = () =>
          window.dispatchEvent(
            new CustomEvent('maestrly:open-routine-run', {
              detail: { routineId: keyedRoutineId, runId: keyedRunId },
            })
          )
        if (payload.kind === 'started') {
          toast({
            id: `routine-started:${keyedRunId}`,
            tone: 'run',
            icon: 'clock',
            title: i18n.t('routines:toasts.startedTitle', { title: titleWithHost }),
            description: i18n.t('routines:toasts.startedDesc'),
            durationMs: 4000,
            action: { label: i18n.t('routines:toasts.followAction'), onClick: openRun },
          })
          return
        }
        if (payload.kind === 'skipped-busy') {
          toast({
            id: `routine-skipped:${keyedRunId}`,
            tone: 'skip',
            icon: 'skip',
            title: i18n.t('routines:toasts.skippedBusyTitle'),
            description: titleWithHost,
            durationMs: 4000,
          })
          return
        }
        if (payload.run.unread) {
          const tone =
            payload.run.status === 'failed'
              ? 'error'
              : payload.run.status === 'waiting'
                ? 'warn'
                : payload.run.status === 'notable'
                  ? 'notable'
                  : payload.run.status === 'done'
                    ? 'ok'
                    : 'quiet'
          const icon =
            payload.run.status === 'failed'
              ? 'alert'
              : payload.run.status === 'waiting'
                ? 'user'
                : payload.run.status === 'notable'
                  ? 'sparkle'
                  : payload.run.status === 'done'
                    ? 'circleCheck'
                    : 'check'
          const outcomeKey =
            payload.run.status === 'waiting' && payload.run.waiting?.kind === 'question'
              ? 'waitingQuestion'
              : payload.run.status
          const short = i18n.t(`routines:outcome.${outcomeKey}.short` as never).toLowerCase()
          toast({
            id: `routine-result:${keyedRunId}`,
            tone,
            icon,
            title: i18n.t('routines:toasts.resultTitle', { title: titleWithHost, outcome: short }),
            description: payload.run.summary ?? i18n.t(`routines:outcome.${outcomeKey}.label` as never),
            action: { label: i18n.t('routines:toasts.openRunAction'), onClick: openRun },
          })
        }
      })
    )
    return () => {
      for (const off of unsubs) off?.()
    }
  }, [routineToastHostsKey])

  // The bot on screen notifies nothing and gets no mark; opening it clears its mark.
  const visibleBotId = mainOverride === 'fleet' && fleetView?.kind === 'bot' ? fleetView.botId : null
  useEffect(() => {
    window.api.fleetSetVisibleBot(
      visibleBotId && botsServer !== NO_FLEET_SERVER ? { serverId: botsServer, botId: visibleBotId } : null
    )
  }, [botsServer, visibleBotId])

  useEffect(() => {
    window.api.setVisibleConversation(mainOverride ? null : (active?.id ?? null))
  }, [active?.id, mainOverride])

  // Example: window.__sendToActive('\x1b[I')  |  window.__sendToActive('\x1b[200~hello\x1b[201~\r')
  useEffect(() => {
    ;(window as unknown as { __sendToActive?: (d: string) => void }).__sendToActive = (d) => {
      if (!active) return
      const target = hostTarget(active.id)
      target.api.writePty(target.id, d)
    }
  }, [active])

  // Orchestra: what the conversation on screen started, shown in the drawer, and closed as a group from anywhere.
  const orchestraClose = useOrchestraCloseTarget()
  const { handleCloseOrchestra } = ws
  const closeOrchestraGroup = useCallback<CloseOrchestraGroup>(
    (hostId, request, expectedClosedIds) => {
      if (hostId === LOCAL_HOST_ID) return handleCloseOrchestra(request, expectedClosedIds)
      const shell = remoteRef.current[hostId]
      return shell
        ? shell.actions.closeOrchestra(request, expectedClosedIds)
        : Promise.reject(new Error(t('orchestra.close.hostAway')))
    },
    [handleCloseOrchestra, t]
  )
  useOrchestraOpenRequests(({ hostId, rootConversationId }) => {
    const key = hostKey(hostId, rootConversationId)
    openConversationById(hostId, rootConversationId)
    setDrawerOpenByConv((previous) => (previous[key] ? previous : { ...previous, [key]: true }))
    openDrawerTab(key, 'orchestra')
  })
  const orchestraCount = useMemo(
    () => (active ? countLiveOrchestraMembers(allConversations, active.id) : 0),
    [allConversations, active?.id]
  )
  const orchestraTabOpen = drawerOpen && drawerTab === 'orchestra'
  const orchestraButton =
    active && showOrchestraHeaderButton(orchestraCount, orchestraTabOpen) ? (
      <OrchestraHeaderButton
        count={orchestraCount}
        open={orchestraTabOpen}
        onToggle={() => {
          if (orchestraTabOpen) return setDrawerOpen(false)
          openDrawerTab(active.id, 'orchestra')
          setDrawerOpen(true)
        }}
      />
    ) : null

  const [aboutOpen, setAboutOpen] = useState(false)

  const overlaysSuspendNativeViews =
    orchestraClose.target !== null ||
    dialogWs !== null ||
    projectSetup.state.open ||
    aboutOpen ||
    migration.dialog.open ||
    migration.recoveriesChecking ||
    migration.blockingRecoveries.length > 0 ||
    migration.recoveryError !== null ||
    move.state.kind !== 'idle' ||
    move.recoveries.length > 0
  useEffect(() => {
    window.api.popupSetSuppressed(overlaysSuspendNativeViews)
  }, [overlaysSuspendNativeViews])

  const handleNewSiblingConversation = useCallback(
    async (sourceConvId: string) => {
      try {
        if (isRemoteKey(sourceConvId)) {
          const created = await remoteRef.current[hostOfKey(sourceConvId)]?.actions.newSiblingConversation(sourceConvId)
          if (created) handleSelect(created)
          return
        }
        const conv = await api.createSiblingConversation({ sourceConversationId: sourceConvId })
        await refreshWorkspaces()
        handleSelect(conv)
      } catch (e: any) {
        const error = String(e?.message ?? e).replace(/^Error invoking remote method '[^']*':\s*(Error:\s*)?/, '')
        alert(i18n.t('ui:app.alertNewSibling', { error }))
      }
    },
    [refreshWorkspaces, handleSelect, api]
  )

  const retryHost = useCallback((hostId: HostId) => void window.api.hostsRetry(hostId), [])
  // A host's environment is its own server's, whichever server the Bots tab shows.
  const startHost = useCallback(
    (host: HostView) => {
      if (host.environment && host.serverId)
        void fleets.controller(host.serverId).environmentAction(host.environment.id, 'start')
    },
    [fleets]
  )
  const openServerPage = useCallback(() => openFleetView({ kind: 'server' }), [openFleetView])
  // Another server's bots and environments have their own ids: a bot or environment open from the last one closes, and
  // the new server's page shows instead.
  const selectBotsServer = useCallback(
    (serverId: FleetServerId) => {
      if (serverId === botsServer) return
      onBotsServer(serverId)
      if (fleetView?.kind === 'bot' || fleetView?.kind === 'environment') openFleetView({ kind: 'server' })
    },
    [botsServer, fleetView?.kind, onBotsServer, openFleetView]
  )
  // A host's environment page has its lifecycle, settings and isolation; a host reached without a server has none.
  // A paired computer is managed in Settings → Computers, and updated in Settings → Updates.
  const manageHost = useCallback(
    (host: HostView) => {
      if (host.peer) return openSettings(hostSectionStatus(host) === 'incompatible' ? 'updates' : 'computers')
      if (host.serverId) onBotsServer(host.serverId)
      if (host.environment) openFleetView({ kind: 'environment', environmentId: host.environment.id, tab: 'overview' })
      else openServerPage()
    },
    [onBotsServer, openFleetView, openServerPage, openSettings]
  )
  const openHost = useCallback(
    (hostId: HostId) => {
      setSettingsOpen(false)
      setHostRequest((current) => ({ hostId, requestId: (current?.requestId ?? 0) + 1 }))
    },
    [setSettingsOpen]
  )
  const hostSections: SidebarHostSection[] = remoteHosts.map((host) => ({
    host,
    shell: remote[host.id] ?? null,
    creatingChat: creatingRemoteChat === host.id,
    onNewChat: () => void handleNewRemoteChat(host.id),
    onAddWorkspace: () => void requestProjectOn(host.id),
    onRetry: () => retryHost(host.id),
    onStart: () => startHost(host),
    onManage: () => manageHost(host),
    ...(host.peer
      ? {
          onPair: () => openSettings('computers', { connectComputer: host.peer?.deviceId ?? true }),
          onForget: () => void window.api.peerRemove(host.peer?.deviceId ?? ''),
        }
      : {}),
  }))
  /** Runs an action of the sidebar on the host its conversation or workspace belongs to. */
  const onHost = (key: string, local: () => unknown, act: (actions: RemoteHostShell['actions']) => unknown): void => {
    if (!isRemoteKey(key)) void local()
    else if (remote[hostOfKey(key)]) void act(remote[hostOfKey(key)].actions)
  }
  const activeHostId = active ? hostOfKey(active.id) : LOCAL_HOST_ID
  const activeHost = activeRemote ? (hostViews.get(activeHostId) ?? null) : null
  const allWorkspaces = everyHostWorkspaces
  // The host whose personal memory is shown; this computer's once a server is no longer paired.
  const personalMemoryHost =
    memoryTarget?.kind === 'personal' ? (hostViews.get(memoryTarget.hostId) ?? hostViews.get(LOCAL_HOST_ID)) : undefined
  const dialogHostId = dialogWs ? hostOfKey(dialogWs) : LOCAL_HOST_ID
  const branchDialogWorkspace = allWorkspaces.find((w) => w.id === branchDialogWs)

  // Every mounted conversation gets the same handlers on every render of the shell, so its memoized chat renders only
  // for its own changes: inline arrows here rendered every mounted chat, hidden ones included, on each status change.
  // Each mounted conversation asks for at most one key of each (its own, its routine's, its host's).
  const mountedChats = mountedConvs.length
  const chatOpenPlan = useKeyedCallbacks((conversationKey) => {
    openDrawerTab(conversationKey, 'plan')
    setDrawerOpenByConv((current) => ({ ...current, [conversationKey]: true }))
  }, mountedChats)
  const chatEditRoutineModel = useKeyedCallbacks((routineId) => {
    const routine = routinesCtrl.routines.find((r) => r.id === routineId)
    if (routine) setRoutineEditorTarget({ kind: 'edit', routine, originTitle: routine.origin?.title })
  }, mountedChats)
  const chatRunRoutineAgain = useKeyedCallbacks((routineId) => {
    void routinesCtrl.runNow(routineId).then((started) => {
      if (started) openRoutineRun(routineId, started.id)
    })
  }, mountedChats)
  // A remote host's chat names conversations by that host's own ids; the window keys them by host.
  const remoteChatExperienceChange = useKeyedCallbacks(
    (chatHostId, id: string, experience: Conversation['experience']) =>
      handleConversationExperienceChange(hostKey(chatHostId, id), experience),
    mountedChats
  )
  const remoteChatEvictionSafetyChange = useKeyedCallbacks(
    (chatHostId, id: string, safe: boolean) => onChatEvictionSafetyChange(hostKey(chatHostId, id), safe),
    mountedChats
  )

  return (
    <SettingsProvider openSettings={openSettings}>
      <UpdateProvider>
        <OnboardingProvider isOpen={onboardingOpen} openOnboarding={openOnboarding}>
          <div
            className={cn(
              'relative flex h-full bg-background text-foreground',
              !sidebarPanelOpen && 'sidebar-collapsed'
            )}
          >
            {remoteHosts
              .filter((host) => host.state === 'online')
              .map((host) => (
                // One runtime per connection: a host that answers again is listed again from scratch.
                <RemoteHostRuntime
                  key={`${host.id}:${host.epoch}`}
                  hostId={host.id}
                  active={active}
                  setActive={setActive}
                  setMountedConvs={setMountedConvs}
                  mainOverride={mainOverride}
                  forgetConvDrawerState={forgetConvDrawerState}
                  openDrawerTab={openDrawerTab}
                  setDrawerOpenByConv={setDrawerOpenByConv}
                  onFocus={handleSelect}
                  onChange={onRemoteChange}
                />
              ))}
            <Sidebar
              workspaces={workspaces}
              standaloneConversations={standaloneConversations}
              standaloneArchivedCount={standaloneArchivedCount}
              onNewChat={handleNewChat}
              creatingChat={creatingChat}
              onReorderStandaloneConversations={handleReorderStandaloneConversations}
              statuses={statuses}
              attention={attention}
              activeId={active?.id ?? null}
              selectedConversation={active}
              requestedTab={tabRequest}
              onTabChange={(nextTab) => {
                routinesCtrl.notifySidebarTab(nextTab)
                if (shouldOpenRoutinesAgendaOnTab(nextTab, nav.routinesView, activeRoutineRunId)) {
                  nav.openRoutinesView({ kind: 'agenda' })
                }
              }}
              fleet={fleet}
              selectedFleet={
                fleetView?.kind === 'bot'
                  ? fleetView.botId
                  : fleetView?.kind === 'environment'
                    ? `environment:${fleetView.environmentId}`
                    : (fleetView?.kind ?? null)
              }
              markedBots={shownMarkedBots}
              onOpenFleetBot={openFleetBot}
              onOpenFleetEnvironment={openFleetEnvironment}
              onOpenFleetServer={() => openFleetView({ kind: 'server' })}
              onOpenFleetInbox={() => openFleetView({ kind: 'inbox' })}
              onOpenFleetOwnerMemory={() => openFleetView({ kind: 'memory' })}
              botServerConnected={fleet.state.connection.state === 'connected'}
              botPendingCount={Object.values(pendingByServer).reduce((sum, count) => sum + count, 0)}
              fleetServers={{
                servers: fleets.servers,
                selectedId: botsServer,
                pending: pendingByServer,
                onSelect: selectBotsServer,
                onAdd: () => openSettings('fleet', { fleetServer: 'add' }),
              }}
              botUpdate={botUpdates.summary.pending ? 'pending' : botUpdates.summary.available ? 'available' : null}
              onCreateBot={() => {
                openCreateBot(null)
                requestSidebarTab('bots')
              }}
              onOpenBotSettings={() => openSettings('fleet')}
              focusedWorkspaceId={focusedWorkspaceId}
              pendingPlanIds={pendingPlanIds}
              openDecisionIds={openDecisionIds}
              showArchived={showArchived}
              onToggleArchived={() => setShowArchived((v) => !v)}
              onSelect={handleSidebarConversationSelect}
              onAddWorkspace={() => void requestProject()}
              hostSections={hostSections}
              localHost={hosts[0]}
              appVersion={appVersion}
              requestedHost={hostRequest}
              onConnectComputer={() => openSettings('computers', { connectComputer: true })}
              onOpenComputers={() => openSettings('computers')}
              inbox={{ items: inbox.items, counts: inbox.counts, actions: inboxActions, activeKey: inboxActiveKey }}
              routines={{
                routines: routinesCtrl.routines,
                runsByRoutine: routinesCtrl.runsByRoutine,
                hosts,
                attentionCount: routinesCtrl.attentionRuns.length,
                railDot: routinesCtrl.railDot,
                view: nav.routinesView,
                backgroundEnabled: routinesCtrl.settings.keepRunning,
                expandedIds: routinesCtrl.expandedIds,
                flashRoutineId: routinesCtrl.flashRoutineId,
                onToggleExpanded: routinesCtrl.toggleExpanded,
                onOpenAgenda: () => nav.openRoutinesView({ kind: 'agenda' }),
                onOpenRoutine: (routineId) => nav.openRoutinesView({ kind: 'routine', id: routineId }),
                onOpenRun: openRoutineRun,
                onEnableBackground: () => void routinesCtrl.enableKeepRunning(),
                onNewRoutine: () => setRoutineEditorTarget({ kind: 'new' }),
              }}
              onRemoveWorkspace={(id) =>
                onHost(
                  id,
                  () => handleRemoveWorkspace(id),
                  (actions) => actions.removeWorkspace(id)
                )
              }
              onNewConversation={(wsId) => setDialogWs(wsId)}
              onOpenProjectNotes={(wsId) => {
                requestMainNavigation(() => {
                  setProjectNotesWs(wsId)
                  nav.setFleetView(null)
                  nav.setRoutinesView(null)
                  setCreateBot(false)
                  setProjectMemoryWs(null)
                  setSettingsOpen(false)
                  setArtifactsOpen(false)
                  setOnboardingOpen(false)
                })
              }}
              onOpenProjectMemory={(wsId) => {
                requestMainNavigation(() => {
                  setProjectMemoryWs(wsId)
                  nav.setFleetView(null)
                  nav.setRoutinesView(null)
                  setCreateBot(false)
                  setProjectNotesWs(null)
                  setSettingsOpen(false)
                  setArtifactsOpen(false)
                  setOnboardingOpen(false)
                })
              }}
              onEditDefaultBranch={(wsId) => setBranchDialogWs(wsId)}
              onOpenAbout={() => setAboutOpen(true)}
              onRenameConversation={(conv, name) =>
                onHost(
                  conv.id,
                  () => handleRename(conv, name),
                  (actions) => actions.renameConversation(conv, name)
                )
              }
              onArchiveConversation={(conv, archived) =>
                onHost(
                  conv.id,
                  () => handleArchive(conv, archived),
                  (actions) => actions.archiveConversation(conv, archived)
                )
              }
              onPinConversation={(conv, pinned) =>
                isRemoteKey(conv.id)
                  ? remote[hostOfKey(conv.id)]?.actions.pinConversation(conv, pinned)
                  : handlePinConversation(conv, pinned)
              }
              onDeleteConversation={(conv) =>
                onHost(
                  conv.id,
                  () => handleDelete(conv),
                  (actions) => actions.deleteConversation(conv)
                )
              }
              onDeleteConversations={async (conversations, onProgress) => {
                if (conversations.length === 0) return { deletedIds: [], failed: [] }
                const targetHostId = hostOfKey(conversations[0]!.id)
                if (targetHostId === LOCAL_HOST_ID) return handleDeleteConversations(conversations, onProgress)
                const shell = remoteRef.current[targetHostId]
                if (!shell) {
                  const message = t('orchestra.close.hostAway')
                  return {
                    deletedIds: [],
                    failed: conversations.map((conv) => ({ id: conv.id, name: conv.name, error: message })),
                  }
                }
                return shell.actions.deleteConversations(conversations, onProgress)
              }}
              onMigrateConversation={migration.openMigration}
              moveTargetsOf={(conv) => moveTargetsFor(conv.id, hosts)}
              onMoveConversation={move.open}
              onNewSiblingConversation={handleNewSiblingConversation}
              onArchiveSiblings={(members, archived) =>
                onHost(
                  members[0]?.id ?? '',
                  () => handleArchiveSiblings(members, archived),
                  (actions) => actions.archiveSiblings(members, archived)
                )
              }
              onDeleteSiblings={(members) =>
                onHost(
                  members[0]?.id ?? '',
                  () => handleDeleteSiblings(members),
                  (actions) => actions.deleteSiblings(members)
                )
              }
              onReorderWorkspaces={(ids) =>
                onHost(
                  ids[0] ?? '',
                  () => handleReorderWorkspaces(ids),
                  (actions) => actions.reorderWorkspaces(ids)
                )
              }
              onReorderConversations={(workspaceId, ids) =>
                onHost(
                  workspaceId,
                  () => handleReorderConversations(workspaceId, ids),
                  (actions) => actions.reorderConversations(workspaceId, ids)
                )
              }
              groups={groups}
              onCreateGroup={(name, hostId) =>
                hostId === LOCAL_HOST_ID
                  ? handleCreateGroup(name)
                  : (remote[hostId]?.actions.createGroup(name) ?? Promise.resolve(null))
              }
              onRenameGroup={(id, name) =>
                onHost(
                  id,
                  () => handleRenameGroup(id, name),
                  (actions) => actions.renameGroup(id, name)
                )
              }
              onDeleteGroup={(id) =>
                onHost(
                  id,
                  () => handleDeleteGroup(id),
                  (actions) => actions.deleteGroup(id)
                )
              }
              onReorderGroups={(ids) =>
                onHost(
                  ids[0] ?? '',
                  () => handleReorderGroups(ids),
                  (actions) => actions.reorderGroups(ids)
                )
              }
              onToggleGroupCollapsed={(id) =>
                onHost(
                  id,
                  () => handleToggleGroupCollapsed(id),
                  (actions) => actions.toggleGroupCollapsed(id)
                )
              }
              onMoveWorkspaceToGroup={(wsId, groupId, flatIds) =>
                onHost(
                  wsId,
                  () => handleMoveWorkspaceToGroup(wsId, groupId, flatIds),
                  (actions) => actions.moveWorkspaceToGroup(wsId, groupId, flatIds)
                )
              }
              onToggleWorkspaceCollapsed={(id) =>
                onHost(
                  id,
                  () => handleToggleWorkspaceCollapsed(id),
                  (actions) => actions.toggleWorkspaceCollapsed(id)
                )
              }
              collapsed={!sidebarPanelOpen}
              onCollapsedChange={handleSidebarCollapsedChange}
              openTargets={openTargets}
              openFolderShortcutLabel={openFolderShortcutLabel}
              onOpenExternal={(scope, id, target) =>
                void api.openExternal(scope, id, target).then((r) => {
                  if (!r.ok) console.error('[open-external]', target, r.error)
                })
              }
            />

            <main
              ref={mainRef}
              className="flex min-w-0 flex-1 flex-col"
              style={fullActive && !mainOverride ? { display: 'none' } : undefined}
            >
              {projectNotesWs && (
                <HostProvider hostId={hostOfKey(projectNotesWs)}>
                  <ProjectNotesView
                    workspaceId={rawId(projectNotesWs)}
                    workspaceName={allWorkspaces.find((w) => w.id === projectNotesWs)?.name ?? ''}
                    onClose={() => setProjectNotesWs(null)}
                  />
                </HostProvider>
              )}
              {personalMemoryHost && (
                // Mounted again for another host, and for a host that answers again.
                <HostProvider
                  key={`${personalMemoryHost.id}:${personalMemoryHost.epoch}`}
                  hostId={personalMemoryHost.id}
                >
                  <PersonalMemoryView
                    focusMemoryId={focusMemoryId}
                    focusMemoryRequest={focusMemoryRequest}
                    onHostChange={showPersonalMemoryOf}
                    onClose={() => setProjectMemoryWs(null)}
                  />
                </HostProvider>
              )}
              {memoryTarget?.kind === 'workspace' && (
                <HostProvider hostId={hostOfKey(memoryTarget.workspaceId)}>
                  <ProjectMemoryView
                    workspaceId={rawId(memoryTarget.workspaceId)}
                    focusMemoryId={focusMemoryId}
                    focusMemoryRequest={focusMemoryRequest}
                    workspaceName={allWorkspaces.find((w) => w.id === memoryTarget.workspaceId)?.name ?? ''}
                    onClose={() => setProjectMemoryWs(null)}
                  />
                </HostProvider>
              )}
              {settingsOpen && (
                <SettingsView
                  fleets={fleets}
                  botsServer={botsServer}
                  initialSection={settingsSection}
                  request={settingsRequest}
                  onOpenHost={openHost}
                  onClose={() => setSettingsOpen(false)}
                />
              )}
              {artifactsOpen && (
                <ArtifactsCenter
                  onOpenBot={openFleetBot}
                  onClose={() => setArtifactsOpen(false)}
                  onOpenSettings={() => openSettings('artifacts')}
                />
              )}
              <PersistentBotViews
                fleets={fleets}
                view={fleetView}
                fleet={fleet}
                onView={openFleetView}
                onOpenBot={openFleetBot}
              />
              {fleetView?.kind === 'environment' &&
                fleet.state.snapshot.environments.some((environment) => environment.id === fleetView.environmentId) && (
                  <EnvironmentView
                    environment={
                      fleet.state.snapshot.environments.find(
                        (environment) => environment.id === fleetView.environmentId
                      )!
                    }
                    view={fleetView}
                    fleet={fleet}
                    onView={openFleetView}
                    onOpenBot={openFleetBot}
                    onCreateBot={(environmentId) => openCreateBot(environmentId)}
                  />
                )}
              {fleetView?.kind === 'server' && (
                <ServerView fleet={fleet} onOpenBot={openFleetBot} onOpenEnvironment={openFleetEnvironment} />
              )}
              {fleetView?.kind === 'inbox' && <InboxView fleet={fleet} onOpenBot={openFleetBot} />}
              {fleetView?.kind === 'memory' && <OwnerMemoryView fleet={fleet} onOpenBot={openFleetBot} />}
              <CreateBotDialog
                open={createBot}
                onClose={() => setCreateBot(false)}
                fleet={fleet}
                initialEnvironmentId={createBotEnvironmentId}
                onCreated={(id) => {
                  setCreateBot(false)
                  openFleetBot(id)
                }}
              />
              {nav.routinesView?.kind === 'agenda' && (
                <RoutinesAgendaView
                  routines={routinesCtrl.routines}
                  runsByRoutine={routinesCtrl.runsByRoutine}
                  attentionRuns={routinesCtrl.attentionRuns}
                  hosts={hosts}
                  startingHostIds={routinesCtrl.startingHostIds}
                  settings={routinesCtrl.settings}
                  preventSleepEnabled={routinesCtrl.preventSleepEnabled}
                  isLinux={window.api.platformInfo.os === 'linux'}
                  onNewRoutine={() => setRoutineEditorTarget({ kind: 'new' })}
                  onAskInChat={() => {
                    if (standaloneConversations[0]) handleSelect(standaloneConversations[0])
                    else void handleNewChat()
                  }}
                  onOpenRoutine={(routineId) => nav.openRoutinesView({ kind: 'routine', id: routineId })}
                  onOpenRun={openRoutineRun}
                  onViewBots={() => openFleetView({ kind: 'server' })}
                  onStartHostEnvironment={(hostId) => void routinesCtrl.startHostEnvironment(hostId)}
                  onToggleKeepRunning={() => void routinesCtrl.toggleKeepRunning()}
                  onToggleOpenAtLogin={() => void routinesCtrl.toggleOpenAtLogin()}
                />
              )}
              {nav.routinesView?.kind === 'routine' && (() => {
                const routineViewId = nav.routinesView.id
                const detailRoutine = routinesCtrl.routines.find((r) => r.id === routineViewId) ?? null
                if (!detailRoutine) {
                  return (
                    <RoutinesAgendaView
                      routines={routinesCtrl.routines}
                      runsByRoutine={routinesCtrl.runsByRoutine}
                      attentionRuns={routinesCtrl.attentionRuns}
                      hosts={hosts}
                      startingHostIds={routinesCtrl.startingHostIds}
                      settings={routinesCtrl.settings}
                      preventSleepEnabled={routinesCtrl.preventSleepEnabled}
                      isLinux={window.api.platformInfo.os === 'linux'}
                      onNewRoutine={() => setRoutineEditorTarget({ kind: 'new' })}
                      onAskInChat={() => {
                        if (standaloneConversations[0]) handleSelect(standaloneConversations[0])
                        else void handleNewChat()
                      }}
                      onOpenRoutine={(routineId) => nav.openRoutinesView({ kind: 'routine', id: routineId })}
                      onOpenRun={openRoutineRun}
                      onViewBots={() => openFleetView({ kind: 'server' })}
                      onStartHostEnvironment={(hostId) => void routinesCtrl.startHostEnvironment(hostId)}
                      onToggleKeepRunning={() => void routinesCtrl.toggleKeepRunning()}
                      onToggleOpenAtLogin={() => void routinesCtrl.toggleOpenAtLogin()}
                    />
                  )
                }
                return (
                  <RoutineDetailView
                    routine={detailRoutine}
                    hosts={hosts}
                    startingHostIds={routinesCtrl.startingHostIds}
                    runs={routinesCtrl.detailRuns}
                    totalRuns={routinesCtrl.detailTotal}
                    hasMoreRuns={routinesCtrl.detailHasMore}
                    timelineRuns={routinesCtrl.timelineRunsByRoutine[detailRoutine.id] ?? []}
                    savedPermissions={routinesCtrl.savedPermissions}
                    filter={routinesCtrl.detailFilter}
                    modelInfo={routinesCtrl.resolveModelInfo(detailRoutine.model, hostOfKey(detailRoutine.id))}
                    onStartHostEnvironment={(hostId) => void routinesCtrl.startHostEnvironment(hostId)}
                    onFilterChange={routinesCtrl.setDetailFilter}
                    onShowMore={routinesCtrl.showMoreDetailRuns}
                    onBackAgenda={() => nav.openRoutinesView({ kind: 'agenda' })}
                    onToggleEnabled={() => void routinesCtrl.toggleRoutineEnabled(detailRoutine.id)}
                    onRunNow={() => void routinesCtrl.runNow(detailRoutine.id)}
                    onStopRun={(runId) => void routinesCtrl.stopRun(runId)}
                    onEdit={() =>
                      setRoutineEditorTarget({
                        kind: 'edit',
                        routine: detailRoutine,
                        originTitle: detailRoutine.origin?.title,
                      })
                    }
                    onDuplicate={() => void routinesCtrl.duplicateRoutine(detailRoutine.id)}
                    onDelete={() => routinesCtrl.deleteRoutine(detailRoutine.id)}
                    onOpenRun={openRoutineRun}
                    onRemoveSavedPermission={(permId) =>
                      void routinesCtrl.removeSavedPermission(detailRoutine.id, permId)
                    }
                    onOpenFolder={() => void routinesCtrl.openFolder(detailRoutine.id)}
                    onOpenOriginChat={(conversationId) => {
                      const origin = allConversations.find((c) => c.id === conversationId)
                      if (origin) handleSelect(origin)
                    }}
                  />
                )
              })()}
              {nav.routinesView?.kind === 'run-gone' && (() => {
                const goneView = nav.routinesView
                const goneRoutine = routinesCtrl.routines.find((r) => r.id === goneView.routineId) ?? null
                const goneRun =
                  goneRoutineRunDetails?.run ??
                  (routinesCtrl.runsByRoutine[goneView.routineId] ?? []).find((r) => r.id === goneView.runId) ??
                  null
                return (
                  <RoutineRunGoneView
                    routine={goneRoutine}
                    run={goneRun}
                    onOpenAgenda={() => {
                      nav.openRoutinesView({ kind: 'agenda' })
                      requestSidebarTab('routines')
                    }}
                    onOpenRoutine={(routineId) => {
                      nav.openRoutinesView({ kind: 'routine', id: routineId })
                      requestSidebarTab('routines')
                    }}
                  />
                )
              })()}
              {onboardingOpen && (
                <OnboardingFlow
                  workspaces={workspaces}
                  onNewChat={handleNewChat}
                  creatingChat={creatingChat}
                  onAddWorkspace={requestProject}
                  onCreateConversation={(wsId) => setDialogWs(wsId)}
                  onClose={completeOnboarding}
                />
              )}

              <div className="flex min-h-0 flex-1 flex-col" style={mainOverride ? { display: 'none' } : undefined}>
                {active && active.scope === 'standalone' && active.routineRunId ? (() => {
                  const activeRunHost = hostOfKey(active.id)
                  const activeRunId = hostKey(activeRunHost, active.routineRunId)
                  const activeRoutineKey = active.routineId ? hostKey(activeRunHost, active.routineId) : undefined
                  const headerRoutine =
                    (activeRoutineKey
                      ? routinesCtrl.routines.find((r) => r.id === activeRoutineKey)
                      : undefined) ?? null
                  const headerRun =
                    activeRoutineRunDetails?.run ??
                    (activeRoutineKey
                      ? (routinesCtrl.runsByRoutine[activeRoutineKey] ?? []).find((r) => r.id === activeRunId)
                      : undefined) ??
                    null
                  return (
                    <RoutineRunHeader
                      routine={headerRoutine}
                      run={headerRun}
                      hosts={hosts}
                      titleFallback={active.name}
                      onOpenAgenda={() => {
                        nav.openRoutinesView({ kind: 'agenda' })
                        requestSidebarTab('routines')
                      }}
                      onOpenRoutine={(routineId) => {
                        nav.openRoutinesView({ kind: 'routine', id: routineId })
                        requestSidebarTab('routines')
                      }}
                      onStop={() => void routinesCtrl.stopRun(activeRunId)}
                      onTogglePin={() => {
                        if (headerRun) void routinesCtrl.pinRun(headerRun.id, !headerRun.pinned)
                      }}
                      onDeleteConversation={async () => {
                        const targetRoutineId = headerRoutine?.id ?? activeRoutineKey ?? headerRun?.routineId
                        await routinesCtrl.deleteRunConversation(activeRunId)
                        if (targetRoutineId) {
                          nav.openRoutinesView({ kind: 'run-gone', routineId: targetRoutineId, runId: activeRunId })
                          requestSidebarTab('routines')
                        } else {
                          nav.openRoutinesView({ kind: 'agenda' })
                          requestSidebarTab('routines')
                        }
                      }}
                      rightExtra={
                        <>
                          {orchestraButton}
                          {!activeRemote && <ChatWindowButton target={{ kind: 'conversation', id: active.id }} />}
                          <Button
                            variant={drawerOpen ? 'secondary' : 'ghost'}
                            size="icon"
                            className="size-7 shrink-0"
                            onClick={() => setDrawerOpen((v) => !v)}
                            title={t('app.toggleDrawer', { shortcut: drawerShortcutLabel })}
                          >
                            <PanelRight className="size-4" />
                          </Button>
                        </>
                      }
                    />
                  )
                })() : (
                <header className="drag flex h-10 shrink-0 items-center justify-between gap-2 hairline-b pl-[var(--view-header-inset)] pr-2">
                  <div className="no-drag flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden">
                    <span className="truncate text-[13px] font-medium text-foreground/90">{active?.name ?? ''}</span>
                    {active?.botOrigin && <BotConversationBadge conversation={active} />}
                    {active?.scope === 'project' && (
                      <HostProvider hostId={activeHostId}>
                        <ConversationBranchChip conversationId={rawId(active.id)} status={statuses[active.id]} />
                      </HostProvider>
                    )}
                    {active && (() => {
                      const originRoutines = routinesCtrl.routines.filter(
                        (r) => r.origin?.conversationId === active.id
                      )
                      if (originRoutines.length === 0) return null
                      const count = originRoutines.length
                      return (
                        <button
                          type="button"
                          onClick={() => {
                            if (count === 1) nav.openRoutinesView({ kind: 'routine', id: originRoutines[0].id })
                            else nav.openRoutinesView({ kind: 'agenda' })
                            requestSidebarTab('routines')
                          }}
                          title={i18n.t('routines:list.headerChipTitle')}
                          className="routine-header-chip"
                        >
                          <Clock aria-hidden="true" className="size-3 shrink-0" />
                          <span>
                            {i18n.t(
                              count === 1 ? 'routines:list.headerChipSingle' : 'routines:list.headerChipPlural',
                              { count }
                            )}
                          </span>
                        </button>
                      )
                    })()}
                  </div>
                  <div className="no-drag flex min-w-0 items-center gap-2">
                    {orchestraButton}
                    {active && !activeRemote && <ChatWindowButton target={{ kind: 'conversation', id: active.id }} />}
                    {active?.botOrigin && (
                      <HostProvider hostId={activeHostId}>
                        <BotManagementControls conversation={hostConversation(active)} />
                      </HostProvider>
                    )}
                    {active?.scope === 'project' && active.archived === 0 && !active.isMulti && !active.botOrigin && (
                      <HostProvider hostId={activeHostId}>
                        <ReviewHeaderButton conversationId={rawId(active.id)} hostId={activeHostId} />
                      </HostProvider>
                    )}
                    <Button
                      variant={drawerOpen ? 'secondary' : 'ghost'}
                      size="icon"
                      className="size-7 shrink-0"
                      onClick={() => setDrawerOpen((v) => !v)}
                      title={t('app.toggleDrawer', { shortcut: drawerShortcutLabel })}
                    >
                      <PanelRight className="size-4" />
                    </Button>
                  </div>
                </header>
                )}

                <div className="relative min-h-0 flex-1">
                  {mountedConvs.map((c) => {
                    const currentConversation = allConversations.find((conversation) => conversation.id === c.id) ?? c
                    const chatHostId = hostOfKey(c.id)
                    const chatHost = chatHostId === LOCAL_HOST_ID ? null : (hostViews.get(chatHostId) ?? null)
                    const remoteConvRunId =
                      chatHost && currentConversation.scope === 'standalone' && currentConversation.routineRunId
                        ? hostKey(chatHostId, currentConversation.routineRunId)
                        : undefined
                    const remoteConvRoutineId =
                      chatHost && currentConversation.scope === 'standalone' && currentConversation.routineId
                        ? hostKey(chatHostId, currentConversation.routineId)
                        : undefined
                    const remoteConvRoutine = remoteConvRoutineId
                      ? routinesCtrl.routines.find((r) => r.id === remoteConvRoutineId) ?? null
                      : null
                    const remoteConvRun = remoteConvRunId
                      ? (activeRoutineRunDetails?.run.id === remoteConvRunId
                          ? activeRoutineRunDetails.run
                          : remoteConvRoutineId
                            ? (routinesCtrl.runsByRoutine[remoteConvRoutineId] ?? []).find(
                                (r) => r.id === remoteConvRunId
                              ) ?? null
                            : null)
                      : null
                    return (
                      // Inactive conversations use display:none; terminal views must refit when shown.

                      <div
                        key={c.id}
                        className="absolute inset-0"
                        style={{ display: active?.id === c.id ? undefined : 'none' }}
                      >
                        {chatHost ? (
                          // Only this computer's conversations open in windows of their own.
                          <>
                            <HostProvider hostId={chatHostId}>
                              <ChatView
                                // A remote host's conversation is loaded again each time the host answers again.
                                key={`${c.id}@${chatHost.epoch}`}
                                conversationId={rawId(c.id)}
                                conversationName={currentConversation.name}
                                isRoutineRun={
                                  currentConversation.scope === 'standalone' &&
                                  Boolean(currentConversation.routineRunId)
                                }
                                routineRun={remoteConvRun}
                                onEditRoutineModel={
                                  remoteConvRoutine ? chatEditRoutineModel(remoteConvRoutine.id) : undefined
                                }
                                onRunRoutineAgain={
                                  remoteConvRoutineId ? chatRunRoutineAgain(remoteConvRoutineId) : undefined
                                }
                                onOpenPlan={chatOpenPlan(c.id)}
                                workspaceId={c.workspaceId === null ? null : rawId(c.workspaceId)}
                                cwd={c.cwd}
                                experience={c.experience}
                                botManaged={
                                  !!currentConversation.botOrigin &&
                                  currentConversation.botManagementState === 'active'
                                }
                                botConversation={
                                  currentConversation.botOrigin ? listedHostConversation(currentConversation) : undefined
                                }
                                botName={currentConversation.botOrigin?.botName}
                                onExperienceChange={remoteChatExperienceChange(chatHostId)}
                                visible={active?.id === c.id && !mainOverride}
                                status={statuses[c.id] ?? c.status}
                                onEvictionSafetyChange={remoteChatEvictionSafetyChange(chatHostId)}
                              />
                            </HostProvider>
                            <HostUnavailableOverlay
                              host={chatHost}
                              onRetry={() => retryHost(chatHost.id)}
                              onStart={() => startHost(chatHost)}
                              onManage={() => manageHost(chatHost)}
                            />
                          </>
                        ) : (
                          <ChatWindowHost
                            target={{ kind: 'conversation', id: c.id }}
                            title={[
                              workspaces.find((workspace) => workspace.id === c.workspaceId)?.name,
                              currentConversation.name,
                            ]
                              .filter(Boolean)
                              .join(' · ')}
                            onReattach={() => handleSidebarConversationSelect(currentConversation)}
                            onShowSource={() => handleSidebarConversationSelect(currentConversation)}
                            actions={
                              <Button
                                variant="ghost"
                                size={pendingPlanIds.has(c.id) ? 'sm' : 'icon'}
                                className={pendingPlanIds.has(c.id) ? 'h-7 gap-1.5 px-2 text-xs' : 'size-7'}
                                title={t(pendingPlanIds.has(c.id) ? 'chatWindow.plan' : 'chatWindow.tools')}
                                onClick={() => {
                                  handleSidebarConversationSelect(currentConversation)
                                  if (pendingPlanIds.has(c.id)) openDrawerTab(c.id, 'plan')
                                  setDrawerOpenByConv((current) => ({ ...current, [c.id]: true }))
                                  void window.api.chatWindowShowSource(`conversation:${c.id}`)
                                }}
                              >
                                <PanelRight className="size-4" />
                                {pendingPlanIds.has(c.id) && t('chatWindow.plan')}
                              </Button>
                            }
                          >
                            {(detached) => {
                              const convRunId =
                                currentConversation.scope === 'standalone'
                                  ? currentConversation.routineRunId
                                  : undefined
                              const convRoutineId =
                                currentConversation.scope === 'standalone'
                                  ? currentConversation.routineId
                                  : undefined
                              const convRoutine = convRoutineId
                                ? routinesCtrl.routines.find((r) => r.id === convRoutineId) ?? null
                                : null
                              const convRun = convRunId
                                ? (activeRoutineRunDetails?.run.id === convRunId
                                    ? activeRoutineRunDetails.run
                                    : convRoutineId
                                      ? (routinesCtrl.runsByRoutine[convRoutineId] ?? []).find(
                                          (r) => r.id === convRunId
                                        ) ?? null
                                      : null)
                                : null
                              return (
                                <ChatView
                                  key={c.id}
                                  conversationId={c.id}
                                  conversationName={currentConversation.name}
                                  isRoutineRun={
                                    currentConversation.scope === 'standalone' &&
                                    Boolean(currentConversation.routineRunId)
                                  }
                                  routineRun={convRun}
                                  onEditRoutineModel={convRoutine ? chatEditRoutineModel(convRoutine.id) : undefined}
                                  onRunRoutineAgain={convRoutineId ? chatRunRoutineAgain(convRoutineId) : undefined}
                                  onOpenPlan={chatOpenPlan(c.id)}
                                  workspaceId={c.workspaceId}
                                  cwd={c.cwd}
                                  experience={c.experience}
                                  botManaged={
                                    !!currentConversation.botOrigin && currentConversation.botManagementState === 'active'
                                  }
                                  botConversation={currentConversation.botOrigin ? currentConversation : undefined}
                                  botName={currentConversation.botOrigin?.botName}
                                  onExperienceChange={handleConversationExperienceChange}
                                  visible={detached || (active?.id === c.id && !mainOverride)}
                                  status={statuses[c.id] ?? c.status}
                                  onEvictionSafetyChange={onChatEvictionSafetyChange}
                                />
                              )
                            }}
                          </ChatWindowHost>
                        )}
                      </div>
                    )
                  })}
                  {!active && onboardingChecked && (
                    <div className="flex h-full flex-col items-center justify-center gap-3.5 text-muted-foreground">
                      <div className="flex size-14 items-center justify-center rounded-2xl bg-white/[0.04] ring-1 ring-white/[0.06]">
                        <MessagesSquare className="size-7 opacity-60" />
                      </div>
                      <p className="text-sm">{t('app.emptyState')}</p>
                      <Button disabled={creatingChat} onClick={() => void handleNewChat()}>
                        {t('sidebar.newChat')}
                      </Button>
                    </div>
                  )}
                </div>
              </div>
            </main>

            {active && (
              <>
                {drawerOpen && !fullActive && !mainOverride && (
                  <div
                    onMouseDown={() => {
                      dragging.current = true
                      document.body.style.cursor = 'col-resize'
                      document.body.style.userSelect = 'none'
                    }}
                    className="w-1 shrink-0 cursor-col-resize bg-border/50 transition-colors hover:bg-primary/60"
                    title={t('app.dragToResize')}
                  />
                )}
                <div
                  className={cn('flex flex-col', fullActive ? 'min-w-0 flex-1' : 'shrink-0')}
                  style={{
                    width: fullActive ? undefined : drawerWidth,
                    display: drawerOpen && !mainOverride ? undefined : 'none',
                  }}
                >
                  <HostProvider hostId={activeHostId}>
                    <Drawer
                      activeConv={active}
                      visible={drawerOpen && !mainOverride}
                      // The panels of a host that is away show nothing useful: the overlay of its chat says why.
                      suspended={overlaysSuspendNativeViews || (activeHost !== null && activeHost.state !== 'online')}
                      onClose={() => setDrawerOpen(false)}
                      isFull={fullActive}
                      onToggleFull={toggleDrawerFull}
                      activePlan={plans[active.id] ?? null}
                      tab={drawerTab}
                      onTabChange={setActiveDrawerTab}
                      openTabs={openTabs}
                      onCloseTab={closeDrawerTab}
                      onReorderOpenTabs={reorderOpenTabs}
                      catalogOrder={mainTabOrder}
                      orchestra={
                        <OrchestraPanel
                          key={active.id}
                          hostId={activeHostId}
                          rootConversationId={rawId(active.id)}
                          maestro={active.experience === 'maestro'}
                          statuses={statuses}
                          pendingPlanIds={pendingPlanIds}
                        />
                      }
                    />
                  </HostProvider>
                </div>
              </>
            )}

            <ConversationMigrationDialog
              state={migration.dialog}
              onDestinationBranchChange={migration.setDestinationBranch}
              onPrepare={() => void migration.prepare()}
              onClose={() => void migration.closeMigration()}
              onEditBranch={() => void migration.editDestinationBranch()}
              onIgnoredChange={migration.toggleIgnored}
              onSensitiveConfirmationChange={migration.confirmSensitive}
              onExecute={() => void migration.execute()}
            />

            <OrchestraCloseDialog
              target={orchestraClose.target}
              onDismiss={orchestraClose.dismiss}
              onClose={closeOrchestraGroup}
            />

            <ConversationMoveDialog
              state={move.state}
              hostLabel={hostLabel}
              onClose={move.close}
              onExecute={move.execute}
              onBranchChange={move.editBranch}
              onApplyBranch={move.applyBranch}
              onToggleIgnored={move.toggleIgnored}
              onConfirmSensitive={move.confirmSensitive}
              onResolve={move.resolveInDialog}
            />

            <HostProvider hostId={dialogHostId}>
              {/* The dialog works with its host's own ids; the window's are turned into them and back. */}
              <NewConversationDialog
                workspaceId={dialogWs === null ? null : rawId(dialogWs)}
                workspaces={
                  dialogHostId === LOCAL_HOST_ID
                    ? workspaces
                    : (remote[dialogHostId]?.workspaces ?? []).map(hostWorkspace)
                }
                requestProject={() => requestProjectOn(dialogHostId)}
                open={dialogWs !== null}
                onOpenChange={(o) => !o && setDialogWs(null)}
                onCreated={
                  dialogHostId === LOCAL_HOST_ID
                    ? handleCreated
                    : (conversation) => void handleRemoteCreated(dialogHostId, conversation)
                }
              />
            </HostProvider>

            <HostProvider hostId={projectHost}>
              <ProjectSetupDialog
                state={projectSetup.state}
                onModeChange={projectSetup.setMode}
                onStart={projectSetup.start}
                onResolveEmptyRemote={projectSetup.resolveEmptyRemote}
                onClose={projectSetup.close}
              />
            </HostProvider>

            <HostProvider hostId={branchDialogWs ? hostOfKey(branchDialogWs) : LOCAL_HOST_ID}>
              <WorkspaceDefaultBranchDialog
                workspaceId={branchDialogWs === null ? null : rawId(branchDialogWs)}
                workspaceName={branchDialogWorkspace?.name}
                currentDefault={branchDialogWorkspace?.defaultBranch ?? ''}
                open={branchDialogWs !== null}
                onOpenChange={(o) => !o && setBranchDialogWs(null)}
                onSaved={() =>
                  onHost(
                    branchDialogWs ?? '',
                    () => refreshWorkspaces(),
                    (actions) => actions.refresh()
                  )
                }
              />
            </HostProvider>

            <AboutModal open={aboutOpen} onClose={() => setAboutOpen(false)} />
            <RoutineEditorDialog
              target={routineEditorTarget}
              hosts={hosts}
              startingHostIds={routinesCtrl.startingHostIds}
              savedPermissions={routineEditorTarget?.kind === 'edit' ? routinesCtrl.savedPermissions : []}
              onClose={() => setRoutineEditorTarget(null)}
              onStartHostEnvironment={(hostId) => void routinesCtrl.startHostEnvironment(hostId)}
              onSaveNew={async (draft, sourceConversationId, targetHostId) => {
                const originTitle = sourceConversationId
                  ? (allConversations.find((c) => c.id === sourceConversationId)?.name ?? '')
                  : ''
                await routinesCtrl.createRoutine({
                  hostId: targetHostId ?? LOCAL_HOST_ID,
                  draft,
                  origin: sourceConversationId
                    ? { conversationId: sourceConversationId, title: originTitle, via: 'menu' }
                    : null,
                  stayInChat: Boolean(sourceConversationId),
                })
              }}
              onSaveEdit={async (routineId, patch) => {
                await routinesCtrl.updateRoutine(routineId, patch)
              }}
              onRemoveSavedPermission={(routineId, permId) =>
                routinesCtrl.removeSavedPermission(routineId, permId)
              }
            />
            <RoutineFolderDialog
              target={remoteRoutineFolder}
              hosts={hosts}
              onClose={() => setRemoteRoutineFolder(null)}
            />
            {/* Another of the owner's computers asking to use this one shows its code here, whatever is open. */}
            <PeerPairingPrompt />

            <MigrationRecoveryGate
              checking={migration.recoveriesChecking}
              recoveries={migration.blockingRecoveries}
              error={migration.recoveryError}
              resolving={migration.resolvingRecovery}
              onResolve={(recovery, action) => void migration.resolveRecovery(recovery, action)}
              onRetry={() => void migration.retryRecoveries()}
            />

            <ConversationMoveRecoveryGate
              recoveries={move.recoveries}
              error={move.recoveryError}
              resolving={move.resolving}
              hostLabel={hostLabel}
              onResolve={move.resolveRecovery}
              onRetry={move.retryRecoveries}
            />

            <PopupOverlay convId={mainOverride ? null : (active?.id ?? null)} />
            <Toaster />
          </div>
        </OnboardingProvider>
      </UpdateProvider>
    </SettingsProvider>
  )
}
