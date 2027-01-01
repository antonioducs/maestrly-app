import { StandaloneChatList } from './sidebar/StandaloneChatList'
import { filterStandaloneConversations } from '@/lib/standalone-conversations'
import { mergeSectionOrder, orchestraMembersByRoot, partitionStandaloneChats } from '@/lib/orchestra-roots'
import type { StandaloneConversation } from '../../shared/conversation'
/** Local workspaces, virtual groups, and pinned conversations.
 * Apply drag sorting only to the complete list so filtered searches cannot corrupt persisted order. */
import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  useRef,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react'
import { useTranslation } from 'react-i18next'
import { requestChatWindow } from '@/lib/chat-windows'
import {
  Plus,
  Archive,
  ChevronRight,
  ChevronDown,
  Folder,
  FolderOpen,
  MoreHorizontal,
  StickyNote,
  Layers,
  Pin,
  Play,
  RefreshCw,
  SquareArrowOutUpRight,
  Clock,
  CheckCheck,
  AudioLines,
  History,
  ListChecks,
  Trash2,
  X,
} from 'lucide-react'
import { DndContext } from '@dnd-kit/core'
import { SortableContext, type useSortable, verticalListSortingStrategy } from '@dnd-kit/sortable'
import { CSS } from '@dnd-kit/utilities'
import type { Conversation, WorkspaceGroup, WorkspaceWithConversations } from '../../preload'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
} from '@/components/ui/dropdown-menu'
import { ContextMenu, ContextMenuTrigger, ContextMenuContent } from '@/components/ui/context-menu'
import type { AgentStatus } from '@/components/sidebar/StatusIcon'
import { buildConvTopNodes } from '@/components/sidebar/conv-top-nodes'
import { buildPinnedWorkspaceLabels, collectPinnedConversations } from '@/components/sidebar/pinned-conversations'
import { WorkspaceConvList, type DragHandle } from '@/components/sidebar/WorkspaceConvList'
import { Sortable } from '@/components/sidebar/Sortable'
import { Droppable } from '@/components/sidebar/Droppable'
import { dropdownKit, contextKit } from '@/components/sidebar/menu-kit'
import { useQuickTooltip } from '@/components/sidebar/use-quick-tooltip'
import { useWorkspaceDnd } from '@/components/sidebar/use-workspace-dnd'
import { useSidebarMenus, type OpenTargets, type OpenExternalTarget } from '@/components/sidebar/use-sidebar-menus'
import { useConvRows } from '@/components/sidebar/conv-rows'
import { SelectionCheckbox } from '@/components/sidebar/SelectionCheckbox'
import { BulkDeleteConversationsDialog } from '@/components/sidebar/BulkDeleteConversationsDialog'
import {
  collectVisibleConversationEntries,
  groupSelectionState,
  pruneConversationSelection,
  toggleConversationSelection,
  toggleGroupSelection,
  toggleSelectAllVisible,
  uniqueVisibleIds,
  type BulkDeleteProgress,
  type BulkDeleteResult,
} from '@/components/sidebar/conversation-selection'
import { toast } from '@/components/ui/toaster'
import { SidebarPanelHeader, type SidebarCreateAction } from '@/components/sidebar/SidebarHeader'
import { SidebarRail } from '@/components/sidebar/SidebarRail'
import { UpdateCard } from '@/components/sidebar/UpdateCard'
import { InboxPanel } from '@/components/inbox/InboxPanel'
import { type InboxActions, useInboxView } from '@/components/inbox/use-inbox-view'
import type { InboxItem } from '@/lib/inbox/inbox-model'
import { FleetSidebarPanel } from '@/components/fleet/FleetSidebarPanel'
import { FleetServerSwitcher } from '@/components/fleet/FleetServerSwitcher'
import { HostSectionNotice, HostSwitcher, HostTile, hostName } from '@/components/sidebar/HostSection'
import { hostActivity, resolveSidebarHost, type HostActivity } from '@/components/sidebar/sidebar-hosts'
import type { RemoteHostShell } from '@/lib/hosts/remote-host-runtime'
import { hostRetryable, hostSectionStatus } from '@/lib/hosts/host-status'
import { PeerInUseChip } from '@/components/peer/PeerInUseChip'
import { hostOfKey } from '@/lib/hosts/shell-keys'
import type { MoveTarget } from '@/lib/conversation-move/flow'
import type { HostView } from '../../shared/hosts'
import type { FleetServerId, FleetServerView } from '../../shared/fleet-servers'
import { type HostId, LOCAL_HOST_ID } from '../../shared/host-key'
import type { FleetController } from '@/lib/fleet/use-fleet'
import { fleetSearchCount } from '@/lib/fleet/environments'
import { RoutinesSidebarPanel } from '@/components/routines/RoutinesSidebarPanel'
import { scheduleSummary } from '@/lib/routines/schedule-text'
import { shouldShowChatsRoutineHint } from '@/lib/routines/use-routines'
import type { RoutinesMainView } from '@/lib/use-main-panels'
import type { LocalRoutine, LocalRoutineRun } from '../../shared/routines'
import {
  conversationSidebarTab,
  crossTabMatches,
  readSidebarTab,
  workspaceFilterCount,
  type SidebarTab,
} from '@/components/sidebar/sidebar-tabs'

export type { OpenTargets, OpenExternalTarget }

export interface SidebarRoutinesProps {
  routines: readonly LocalRoutine[]
  runsByRoutine: Record<string, readonly LocalRoutineRun[]>
  hosts: readonly HostView[]
  attentionCount: number
  railDot: boolean
  view: RoutinesMainView | null
  backgroundEnabled: boolean
  expandedIds: ReadonlySet<string>
  flashRoutineId: string | null
  onToggleExpanded: (routineId: string) => void
  onOpenAgenda: () => void
  onOpenRoutine: (routineId: string) => void
  onOpenRun: (routineId: string, runId: string) => void
  onEnableBackground: () => void
  onNewRoutine: () => void
}

/** A remote host in the sidebar: what it lists, in shell form, and what its heading does. */
export interface SidebarHostSection {
  host: HostView
  /** Null until the host listed its chats and workspaces once. */
  shell: RemoteHostShell | null
  creatingChat: boolean
  onNewChat: () => void
  onAddWorkspace: () => void
  onRetry: () => void
  onStart: () => void
  onManage: () => void
  /** A paired computer's: pair with it again, or forget it here once it removed this computer. */
  onPair?: () => void
  onForget?: () => void
}

/** The notifications center: every host's and server's items, and what acting on them does there. */
export interface SidebarInbox {
  items: InboxItem[]
  counts: { waiting: number; unread: number }
  actions: InboxActions
  /** The item open in the main area. */
  activeKey: string | null
}

const NO_INBOX_ITEMS: InboxItem[] = []
const NO_INBOX_ACTIONS: InboxActions = {
  open: () => undefined,
  reveal: () => undefined,
  markRead: () => undefined,
  dismiss: () => undefined,
  restore: () => undefined,
  resolveBotRequest: async () => undefined,
}

function filterWorkspaces(workspaces: WorkspaceWithConversations[], q: string): WorkspaceWithConversations[] {
  if (!q) return workspaces
  return workspaces
    .map((ws) => ({
      ...ws,
      conversations: ws.conversations.filter(
        (c) => c.name.toLowerCase().includes(q) || (c.branch ?? '').toLowerCase().includes(q)
      ),
    }))
    .filter((ws) => ws.conversations.length > 0 || ws.name.toLowerCase().includes(q))
}

interface Props {
  standaloneConversations: StandaloneConversation[]
  standaloneArchivedCount: number
  onNewChat: () => Promise<void>
  creatingChat: boolean
  onReorderStandaloneConversations: (ids: string[]) => void
  workspaces: WorkspaceWithConversations[]
  statuses: Record<string, AgentStatus>

  attention: Set<string>
  activeId: string | null
  selectedConversation: Conversation | null
  requestedTab?: { tab: SidebarTab; requestId: number } | null
  fleet: FleetController
  selectedFleet: string | null
  /** The ids of the shown server's bots with something new for the owner. */
  markedBots?: ReadonlySet<string>
  onOpenFleetBot: (id: string) => void
  onOpenFleetEnvironment: (id: string) => void
  onOpenFleetServer: () => void
  onOpenFleetInbox: () => void
  onOpenFleetOwnerMemory: () => void
  botServerConnected?: boolean
  botPendingCount?: number
  /** With more than one paired server, which one the Bots tab shows, chosen at its top. */
  fleetServers?: {
    servers: FleetServerView[]
    selectedId: FleetServerId
    pending: Record<string, number>
    onSelect: (id: FleetServerId) => void
    onAdd: () => void
  }
  /** Bots can be updated, or an update of theirs runs or waits. */
  botUpdate?: 'available' | 'pending' | null
  onCreateBot?: () => void
  onOpenBotSettings: () => void

  focusedWorkspaceId: string | null
  pendingPlanIds: Set<string>
  openDecisionIds: ReadonlySet<string>

  showArchived: boolean
  onToggleArchived: () => void
  onSelect: (conv: Conversation) => void
  onAddWorkspace: () => void
  onRemoveWorkspace: (workspaceId: string) => void
  onNewConversation: (workspaceId: string) => void

  onNewSiblingConversation: (sourceConvId: string) => Promise<void> | void

  onArchiveSiblings: (members: Conversation[], archived: boolean) => void
  onDeleteSiblings: (members: Conversation[]) => void
  onOpenProjectNotes: (workspaceId: string) => void
  onOpenProjectMemory: (workspaceId: string) => void

  onEditDefaultBranch: (workspaceId: string) => void
  onOpenAbout: () => void
  onRenameConversation: (conv: Conversation, name: string) => void
  onArchiveConversation: (conv: Conversation, archived: boolean) => void

  onPinConversation: (conv: Conversation, pinned: boolean) => Promise<void> | void
  onDeleteConversation: (conv: Conversation) => void
  onDeleteConversations: (
    conversations: Conversation[],
    onProgress?: (progress: BulkDeleteProgress) => void
  ) => Promise<BulkDeleteResult>

  onMigrateConversation: (conv: Conversation) => void
  /** The hosts a conversation can move to now. */
  moveTargetsOf: (conv: Conversation) => MoveTarget[]
  onMoveConversation: (conv: Conversation, targetHostId: HostId) => void

  onReorderWorkspaces: (ids: string[]) => void

  onReorderConversations: (workspaceId: string, ids: string[]) => void
  // Virtual workspace groups in the sidebar: this computer's here, a remote host's in its section's shell.

  groups: WorkspaceGroup[]

  /** Creates a group on a machine; null when that host is gone. */
  onCreateGroup: (name: string, hostId: HostId) => Promise<WorkspaceGroup | null>
  onRenameGroup: (id: string, name: string) => void

  onDeleteGroup: (id: string) => void
  onReorderGroups: (ids: string[]) => void
  onToggleGroupCollapsed: (id: string) => void

  onMoveWorkspaceToGroup: (wsId: string, groupId: string | null, flatIds: string[]) => void

  onToggleWorkspaceCollapsed: (id: string) => void
  /** Only the icon rail is shown: the list panel is collapsed. */
  collapsed?: boolean
  onCollapsedChange: (collapsed: boolean) => void

  openTargets: OpenTargets
  openFolderShortcutLabel?: string | null

  onOpenExternal: (scope: 'conv' | 'workspace', id: string, target: OpenExternalTarget) => void

  /**
   * Remote hosts. With any, the Chats and Workspaces tabs list one machine at a time, chosen in a host switcher. The
   * props above are this computer's; their handlers also take the conversations and workspaces of these hosts.
   */
  hostSections?: SidebarHostSection[]
  /** This computer's view, for its entry in the host switcher. */
  localHost?: HostView
  appVersion?: string | null
  /** Shows a machine's lists, as when Settings opens a paired computer; `requestId` changes on each request. */
  requestedHost?: { hostId: HostId; requestId: number } | null
  /** Opens the dialog that pairs this computer with another of the owner's. */
  onConnectComputer?: () => void
  /** Opens Settings → Computers. */
  onOpenComputers?: () => void
  inbox?: SidebarInbox
  routines?: SidebarRoutinesProps
  onTabChange?: (tab: SidebarTab) => void
}

export function Sidebar({
  standaloneConversations,
  standaloneArchivedCount,
  onNewChat,
  creatingChat,
  onReorderStandaloneConversations,
  workspaces,
  statuses,
  attention,
  activeId,
  selectedConversation,
  requestedTab,
  fleet,
  selectedFleet,
  markedBots,
  onOpenFleetBot,
  onOpenFleetEnvironment,
  onOpenFleetServer,
  onOpenFleetInbox,
  onOpenFleetOwnerMemory,
  botServerConnected = false,
  botPendingCount = 0,
  fleetServers,
  botUpdate = null,
  onCreateBot,
  onOpenBotSettings,
  focusedWorkspaceId,
  pendingPlanIds,
  openDecisionIds,
  showArchived,
  onToggleArchived,
  onSelect,
  onAddWorkspace,
  onRemoveWorkspace,
  onNewConversation,
  onNewSiblingConversation,
  onArchiveSiblings,
  onDeleteSiblings,
  onOpenProjectNotes,
  onOpenProjectMemory,
  onEditDefaultBranch,
  onOpenAbout,
  onRenameConversation,
  onArchiveConversation,
  onPinConversation,
  onDeleteConversation,
  onDeleteConversations,
  onMigrateConversation,
  moveTargetsOf,
  onMoveConversation,
  onReorderWorkspaces,
  onReorderConversations,
  groups,
  onCreateGroup,
  onRenameGroup,
  onDeleteGroup,
  onReorderGroups,
  onToggleGroupCollapsed,
  onMoveWorkspaceToGroup,
  onToggleWorkspaceCollapsed,
  collapsed = false,
  onCollapsedChange,
  openTargets,
  openFolderShortcutLabel,
  onOpenExternal,
  hostSections = [],
  localHost,
  appVersion = null,
  requestedHost = null,
  onConnectComputer,
  onOpenComputers,
  inbox,
  routines,
  onTabChange,
}: Props) {
  const { t } = useTranslation('ui')
  const { t: tRoutines } = useTranslation('routines')
  const [query, setQuery] = useState('')
  const [tab, setTab] = useState<SidebarTab>(() => readSidebarTab(localStorage.getItem('sidebar.tab')))
  const selectTab = (next: SidebarTab) => {
    setTab(next)
    localStorage.setItem('sidebar.tab', next)
    onTabChange?.(next)
  }

  // The machine whose chats and workspaces are listed; one at a time once the window reaches more than this computer.
  const [storedHost, setStoredHost] = useState<string | null>(() => localStorage.getItem('sidebar.host'))
  const selectHost = (next: HostId) => {
    setStoredHost(next)
    localStorage.setItem('sidebar.host', next)
  }
  const multiHost = hostSections.length > 0
  const selectedHostId = resolveSidebarHost(storedHost, [
    LOCAL_HOST_ID,
    ...hostSections.map((section) => section.host.id),
  ])
  const selectedSection = hostSections.find((section) => section.host.id === selectedHostId) ?? null

  useEffect(() => {
    if (!selectedConversation) return
    // The notifications center opens what it lists without leaving it, to go through one item after another.
    if (tab !== 'inbox') selectTab(conversationSidebarTab(selectedConversation))
    selectHost(hostOfKey(selectedConversation.id))
  }, [selectedConversation?.id, selectedConversation?.scope])

  useEffect(() => {
    if (requestedTab) selectTab(requestedTab.tab)
  }, [requestedTab?.requestId])

  useEffect(() => {
    if (!requestedHost) return
    selectHost(requestedHost.hostId)
    if (tab === 'bots' || tab === 'inbox' || tab === 'routines') selectTab('workspaces')
    if (collapsed) onCollapsedChange(false)
  }, [requestedHost?.requestId])

  const [renaming, setRenaming] = useState<{ convId: string; instanceKey: string } | null>(null)
  const [renameValue, setRenameValue] = useState('')

  const [renamingGroup, setRenamingGroup] = useState<string | null>(null)
  const [groupRenameValue, setGroupRenameValue] = useState('')
  // Rename group, chosen in the group's menu, opens the name field while the menu still holds the focus: the field takes
  // it once the menu closes, instead of the menu's button.
  const groupRenameField = useRef<HTMLInputElement | null>(null)
  const focusGroupRename = (event: Event) => {
    if (!groupRenameField.current) return
    event.preventDefault()
    groupRenameField.current.focus()
  }
  const creatingSiblingsRef = useRef(new Set<string>())
  const [creatingSiblings, setCreatingSiblings] = useState<Set<string>>(new Set())
  const [highlightedWorkspaceId, setHighlightedWorkspaceId] = useState<string | null>(null)
  const { showQuickTooltip, hideQuickTooltip, quickTooltipNode } = useQuickTooltip()

  useEffect(() => {
    if (!focusedWorkspaceId) return
    const workspace = [...workspaces, ...hostSections.flatMap((section) => section.shell?.workspaces ?? [])].find(
      (item) => item.id === focusedWorkspaceId
    )
    if (!workspace) return
    selectTab('workspaces')
    selectHost(hostOfKey(workspace.id))
    setQuery('')
    if (workspace.collapsed) onToggleWorkspaceCollapsed(focusedWorkspaceId)
    // Showing a workspace in the sidebar opens its panel; the workspace is scrolled to once the panel is laid out.
    if (collapsed) onCollapsedChange(false)
    const scroll = () =>
      document
        .querySelector(`[data-workspace-id="${focusedWorkspaceId}"]`)
        ?.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
    requestAnimationFrame(() => (collapsed ? requestAnimationFrame(scroll) : scroll()))
    setHighlightedWorkspaceId(focusedWorkspaceId)
    const timer = window.setTimeout(() => setHighlightedWorkspaceId(null), 1_800)
    return () => window.clearTimeout(timer)
  }, [focusedWorkspaceId])

  const q = query.trim().toLowerCase()
  const filtered = useMemo(() => filterWorkspaces(workspaces, q), [workspaces, q])
  const remoteChats = hostSections.flatMap((section) => section.shell?.standaloneConversations ?? [])
  const remoteWorkspaces = hostSections.flatMap((section) => section.shell?.workspaces ?? [])

  const filteredChats = useMemo(
    () => filterStandaloneConversations(standaloneConversations, q).filter((chat) => q || chat.pinnedAt === null),
    [standaloneConversations, q]
  )
  const routineMatchCount = useMemo(() => {
    if (!q || !routines) return 0
    const tr = (key: string, opts?: Record<string, unknown>): string => String(tRoutines(key as never, opts as never))
    return routines.routines.filter(
      (r) =>
        r.title.toLowerCase().includes(q) ||
        r.instruction.toLowerCase().includes(q) ||
        scheduleSummary(r.schedule, tr).toLowerCase().includes(q)
    ).length
  }, [q, routines, tRoutines])
  const filterCounts = {
    chats: q ? filterStandaloneConversations([...standaloneConversations, ...remoteChats], q).length : 0,
    workspaces: workspaceFilterCount([...workspaces, ...remoteWorkspaces], q),
    bots: q ? fleetSearchCount(fleet.state.connection, fleet.state.snapshot, q) : 0,
    routines: routineMatchCount,
  }
  const crossMatches = q && tab !== 'inbox' && filterCounts[tab] === 0 ? crossTabMatches(tab, filterCounts) : []
  const inboxView = useInboxView(inbox?.items ?? NO_INBOX_ITEMS, query, inbox?.actions ?? NO_INBOX_ACTIONS)
  /** Opens an item where it lives: its tab, its machine, and its workspace unfolded, scrolled to. */
  const showInboxItemIn = (item: InboxItem, homeTab: 'workspaces' | 'chats' | 'bots' | 'routines') => {
    selectTab(homeTab)
    setQuery('')
    if (item.target.kind === 'conversation') {
      const { conversationId } = item.target
      selectHost(hostOfKey(conversationId))
      const workspace = [...workspaces, ...remoteWorkspaces].find((ws) =>
        ws.conversations.some((conversation) => conversation.id === conversationId)
      )
      if (workspace?.collapsed) onToggleWorkspaceCollapsed(workspace.id)
    } else if (item.target.kind === 'routine-run') {
      inbox?.actions.reveal(item)
      return
    }
    inbox?.actions.reveal(item)
    requestAnimationFrame(() =>
      requestAnimationFrame(() =>
        document
          .querySelector(`#sidebar-panel-${homeTab} .conv-selected, #sidebar-panel-${homeTab} [aria-current="true"]`)
          ?.scrollIntoView({ block: 'nearest' })
      )
    )
  }

  // What each machine's conversations do, for the switcher, and which sections hold one waiting for the person.
  const workspaceConversations = (list: WorkspaceWithConversations[]) => list.flatMap((ws) => ws.conversations)
  const activityByHost: Record<HostId, HostActivity> = {
    [LOCAL_HOST_ID]: hostActivity(
      [...standaloneConversations, ...workspaceConversations(workspaces)],
      statuses,
      attention
    ),
  }
  for (const section of hostSections)
    activityByHost[section.host.id] = hostActivity(
      section.shell
        ? [...section.shell.standaloneConversations, ...workspaceConversations(section.shell.workspaces)]
        : [],
      statuses,
      attention
    )
  const waiting = (list: Conversation[]) => list.some((conv) => conv.archived !== 1 && attention.has(conv.id))
  const railAttention = {
    chats: waiting([...standaloneConversations, ...remoteChats]),
    workspaces: waiting(workspaceConversations([...workspaces, ...remoteWorkspaces])),
  }
  /** Matches of the filter among one machine's chats or workspaces; the sidebar lists one machine at a time. */
  const hostMatches = (hostId: HostId, kind: 'chats' | 'workspaces'): number => {
    if (!q) return 0
    const remote = hostId !== LOCAL_HOST_ID
    const shell = remote ? hostSections.find((section) => section.host.id === hostId)?.shell : null
    if (remote && !shell) return 0
    return kind === 'chats'
      ? filterStandaloneConversations(shell ? shell.standaloneConversations : standaloneConversations, q).length
      : workspaceFilterCount(shell ? shell.workspaces : workspaces, q)
  }
  const pinnedChats = standaloneConversations
    .filter((chat) => chat.pinnedAt !== null && chat.archived !== 1)
    .sort((a, b) => (b.pinnedAt ?? 0) - (a.pinnedAt ?? 0))
  const pinned = useMemo(() => collectPinnedConversations(workspaces), [workspaces])
  const pinnedWorkspaceLabels = useMemo(() => buildPinnedWorkspaceLabels(workspaces), [workspaces])

  // The machine the sidebar lists sorts and groups its own workspaces, with the groups kept on it. A host that does not
  // answer keeps its last lists, which cannot change until it does.
  const listedChats = selectedSection ? (selectedSection.shell?.standaloneConversations ?? []) : standaloneConversations
  const listedWorkspaces = selectedSection ? (selectedSection.shell?.workspaces ?? []) : workspaces
  const listedGroups = selectedSection ? (selectedSection.shell?.groups ?? []) : groups
  const listedEditable =
    !selectedSection || (selectedSection.host.state === 'online' && Boolean(selectedSection.shell?.loaded))

  const navRef = useRef<HTMLElement | null>(null)
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({})
  const [selectionMode, setSelectionMode] = useState(false)
  const [selectedIds, setSelectedIds] = useState<ReadonlySet<string>>(() => new Set())
  const selectionAnchorRef = useRef<string | null>(null)
  const [bulkDeleteTargets, setBulkDeleteTargets] = useState<Conversation[]>([])
  const [bulkDeleting, setBulkDeleting] = useState(false)
  const bulkDeletingRef = useRef(false)
  bulkDeletingRef.current = bulkDeleting
  const [bulkDeleteProgress, setBulkDeleteProgress] = useState<BulkDeleteProgress | null>(null)
  const [bulkDeleteError, setBulkDeleteError] = useState<string | null>(null)

  const { sensors, draggingWs, loose, byGroup, buildFlatIds, onDragStart, onDragCancel, onDragEnd } = useWorkspaceDnd({
    workspaces: listedWorkspaces,
    groups: listedGroups,
    onReorderWorkspaces,
    onReorderGroups,
    onMoveWorkspaceToGroup,
  })
  const dndOff = renaming !== null || renamingGroup !== null || !listedEditable || selectionMode

  const startRenameGroup = (group: WorkspaceGroup) => {
    setRenamingGroup(group.id)
    setGroupRenameValue(group.name)
  }
  const commitRenameGroup = (group: WorkspaceGroup) => {
    const v = groupRenameValue.trim()
    if (v && v !== group.name) onRenameGroup(group.id, v)
    setRenamingGroup(null)
  }
  const handleNewGroup = async () => {
    const g = await onCreateGroup(t('sidebar.newGroupName'), selectedHostId)
    if (g) startRenameGroup(g)
  }

  const moveWsToGroupMenu = (ws: WorkspaceWithConversations, targetGroup: string | null) => {
    onMoveWorkspaceToGroup(ws.id, targetGroup, buildFlatIds(ws.id, targetGroup, null))
  }

  const stopPointer = (e: ReactPointerEvent) => e.stopPropagation()

  const exitSelection = useCallback(() => {
    setSelectionMode(false)
    setSelectedIds(new Set())
    selectionAnchorRef.current = null
  }, [])

  const enterSelection = useCallback(() => {
    setRenaming(null)
    setRenamingGroup(null)
    setSelectionMode(true)
  }, [])

  function startRename(conv: Conversation, instanceKey: string) {
    if (selectionMode) exitSelection()
    setRenaming({ convId: conv.id, instanceKey })
    setRenameValue(conv.name)
  }
  function commitRename(conv: Conversation, instanceKey: string) {
    if (renaming?.instanceKey !== instanceKey) return
    const v = renameValue.trim()
    if (v && v !== conv.name) onRenameConversation(conv, v)
    setRenaming(null)
  }

  async function newSiblingConversation(sourceConvId: string) {
    if (creatingSiblingsRef.current.has(sourceConvId)) return
    creatingSiblingsRef.current.add(sourceConvId)
    setCreatingSiblings(new Set(creatingSiblingsRef.current))
    try {
      await onNewSiblingConversation(sourceConvId)
    } finally {
      creatingSiblingsRef.current.delete(sourceConvId)
      setCreatingSiblings(new Set(creatingSiblingsRef.current))
    }
  }

  // The conversations each root started that are still listed, across every machine's workspaces (shell keys).
  const orchestraMembers = useMemo(
    () =>
      orchestraMembersByRoot(
        [...workspaces, ...hostSections.flatMap((section) => section.shell?.workspaces ?? [])].flatMap(
          (ws) => ws.conversations
        )
      ),
    [workspaces, hostSections]
  )

  const listedConversations = useMemo<Conversation[]>(
    () => (tab === 'chats' ? listedChats : tab === 'workspaces' ? listedWorkspaces.flatMap((ws) => ws.conversations) : []),
    [tab, listedChats, listedWorkspaces]
  )
  const listedConversationIds = useMemo(() => new Set(listedConversations.map((c) => c.id)), [listedConversations])
  const canSelectConversations =
    (tab === 'chats' || tab === 'workspaces') && listedEditable && (listedConversations.length > 0 || selectionMode)
  const visibleEntries = useMemo(
    () =>
      tab === 'chats' || tab === 'workspaces'
        ? collectVisibleConversationEntries({
            tab,
            query,
            chats: listedChats,
            workspaces: listedWorkspaces,
            groups: listedGroups,
            collapsedFolders: collapsedGroups,
            orchestraMembers,
          })
        : [],
    [tab, query, listedChats, listedWorkspaces, listedGroups, collapsedGroups, orchestraMembers]
  )
  const visibleUniqueIds = useMemo(() => uniqueVisibleIds(visibleEntries), [visibleEntries])
  const visibleIdSet = useMemo(() => new Set(visibleUniqueIds), [visibleUniqueIds])
  const selectedConversations = useMemo(
    () => listedConversations.filter((c) => selectedIds.has(c.id)),
    [listedConversations, selectedIds]
  )
  const hiddenSelectedCount = useMemo(
    () => selectedConversations.reduce((count, conv) => count + (visibleIdSet.has(conv.id) ? 0 : 1), 0),
    [selectedConversations, visibleIdSet]
  )
  const allVisibleSelected = visibleUniqueIds.length > 0 && visibleUniqueIds.every((id) => selectedIds.has(id))
  const listedWorkspaceNames = useMemo(
    () => new Map(listedWorkspaces.map((ws) => [ws.id, ws.name])),
    [listedWorkspaces]
  )

  useEffect(() => {
    if (!bulkDeletingRef.current) exitSelection()
  }, [tab, selectedHostId, exitSelection])

  useEffect(() => {
    if (!listedEditable && !bulkDeleting && selectionMode) exitSelection()
  }, [listedEditable, bulkDeleting, selectionMode, exitSelection])

  useEffect(() => {
    setSelectedIds((current) => pruneConversationSelection(current, listedConversationIds))
  }, [listedConversationIds])

  const toggleConvSelection = useCallback(
    (conv: Conversation, instanceKey: string, range = false) => {
      setRenaming(null)
      setRenamingGroup(null)
      setSelectionMode(true)
      setSelectedIds((current) => {
        const result = toggleConversationSelection(current, conv.id, {
          instanceKey,
          visibleEntries,
          anchorKey: selectionAnchorRef.current,
          range,
        })
        selectionAnchorRef.current = result.selected.size > 0 ? result.anchorKey : null
        return result.selected
      })
    },
    [visibleEntries]
  )

  const toggleGroupConvSelection = useCallback((members: Conversation[]) => {
    if (members.length === 0) return
    setSelectionMode(true)
    setSelectedIds((current) =>
      toggleGroupSelection(
        current,
        members.map((member) => member.id)
      )
    )
  }, [])

  const toggleSelectAll = useCallback(() => {
    setSelectedIds((current) => toggleSelectAllVisible(current, visibleUniqueIds))
  }, [visibleUniqueIds])

  const openBulkDelete = useCallback(() => {
    if (selectedConversations.length === 0 || bulkDeleting) return
    setBulkDeleteError(null)
    setBulkDeleteProgress(null)
    setBulkDeleteTargets(selectedConversations)
  }, [selectedConversations, bulkDeleting])

  const cancelBulkDelete = useCallback(() => {
    if (bulkDeleting) return
    setBulkDeleteTargets([])
    setBulkDeleteError(null)
    setBulkDeleteProgress(null)
  }, [bulkDeleting])

  const confirmBulkDelete = useCallback(async () => {
    if (bulkDeleteTargets.length === 0 || bulkDeleting) return
    const targets = bulkDeleteTargets
    setBulkDeleting(true)
    setBulkDeleteError(null)
    setBulkDeleteProgress({ completed: 0, total: targets.length })
    try {
      const result = await onDeleteConversations(targets, setBulkDeleteProgress)
      if (result.failed.length > 0 && result.deletedIds.length === 0) {
        setBulkDeleteError(t('sidebar.select.deleteFailed', { error: result.failed[0]!.error }))
        return
      }
      setBulkDeleteTargets([])
      setBulkDeleteProgress(null)
      if (result.failed.length > 0) {
        setSelectedIds(new Set(result.failed.map((entry) => entry.id)))
        setSelectionMode(true)
        toast({
          id: 'sidebar-bulk-delete',
          tone: 'warn',
          icon: 'alert',
          title: t('sidebar.select.deletedPartial', {
            deleted: result.deletedIds.length,
            total: targets.length,
          }),
          description: result.failed.map((entry) => `${entry.name}: ${entry.error}`).join(' · '),
        })
      } else {
        exitSelection()
        if (result.deletedIds.length > 0) {
          toast({
            id: 'sidebar-bulk-delete',
            tone: 'ok',
            icon: 'trash',
            title: t('sidebar.select.deletedCount', { count: result.deletedIds.length }),
          })
        }
      }
    } catch (error) {
      setBulkDeleteError(
        t('sidebar.select.deleteFailed', { error: error instanceof Error ? error.message : String(error) })
      )
    } finally {
      setBulkDeleting(false)
    }
  }, [bulkDeleteTargets, bulkDeleting, onDeleteConversations, exitSelection, t])

  useEffect(() => {
    if (!selectionMode || collapsed || bulkDeleteTargets.length > 0) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return
      const target = event.target as HTMLElement | null
      if (target?.closest('input, textarea, select, [contenteditable="true"], [role="dialog"], [role="menu"]')) return
      const insideSidebar = target === document.body || Boolean(target && navRef.current?.contains(target))
      if (event.key === 'Escape') {
        event.preventDefault()
        exitSelection()
      } else if (insideSidebar && (event.metaKey || event.ctrlKey) && !event.altKey && event.key.toLowerCase() === 'a') {
        if (visibleUniqueIds.length === 0) return
        event.preventDefault()
        setSelectedIds((current) => {
          const next = new Set(current)
          for (const id of visibleUniqueIds) next.add(id)
          return next
        })
      } else if (
        insideSidebar &&
        (event.key === 'Delete' || event.key === 'Backspace') &&
        selectedConversations.length > 0
      ) {
        event.preventDefault()
        openBulkDelete()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [
    selectionMode,
    collapsed,
    bulkDeleteTargets.length,
    visibleUniqueIds,
    selectedConversations.length,
    exitSelection,
    openBulkDelete,
  ])

  const menus = useSidebarMenus({
    orchestraMembers,
    canSelectConversations,
    selectedConversationIds: selectedIds,
    onToggleSelectConversation: (conv, instanceKey) => toggleConvSelection(conv, instanceKey, false),
    onOpenChatWindow: (conversation) => {
      onSelect(conversation)
      requestChatWindow({ kind: 'conversation', id: conversation.id })
    },
    openTargets,
    activeConvId: activeId,
    openFolderShortcutLabel,
    onOpenExternal,
    groups: listedGroups,
    groupsEditable: listedEditable,
    startRename,
    onPinConversation,
    onArchiveConversation,
    onDeleteConversation,
    onMigrateConversation,
    moveTargetsOf,
    onMoveConversation,
    onArchiveSiblings,
    onDeleteSiblings,
    onNewConversation,
    onOpenProjectNotes,
    onOpenProjectMemory,
    onEditDefaultBranch,
    onRemoveWorkspace,
    moveWsToGroupMenu,
    startRenameGroup,
    onDeleteGroup,
    newSiblingConversation,
  })
  const { workspaceMenuItems, groupMenuItems } = menus
  const routineOriginCounts = useMemo(() => {
    const counts = new Map<string, number>()
    for (const r of routines?.routines ?? []) {
      if (!r.origin?.conversationId) continue
      counts.set(r.origin.conversationId, (counts.get(r.origin.conversationId) ?? 0) + 1)
    }
    return counts
  }, [routines?.routines])
  const conversationsById = useMemo(() => {
    const map = new Map<string, Conversation>()
    for (const c of standaloneConversations) map.set(c.id, c)
    for (const ws of workspaces) for (const c of ws.conversations) map.set(c.id, c)
    for (const section of hostSections) {
      if (!section.shell) continue
      for (const c of section.shell.standaloneConversations) map.set(c.id, c)
      for (const ws of section.shell.workspaces) for (const c of ws.conversations) map.set(c.id, c)
    }
    return map
  }, [standaloneConversations, workspaces, hostSections])
  const findConversation = useCallback((id: string) => conversationsById.get(id), [conversationsById])
  const { convItem, sharedFolder, dispatchFolder } = useConvRows({
    statuses,
    attention,
    activeId,
    pendingPlanIds,
    openDecisionIds,
    onSelect,
    findConversation,
    renaming,
    setRenaming,
    renameValue,
    setRenameValue,
    startRename,
    commitRename,
    creatingSiblings,
    newSiblingConversation,
    showQuickTooltip,
    hideQuickTooltip,
    menus,
    routineOriginCounts,
    orchestraMembers,
    collapsedGroups,
    setCollapsedGroups,
    selection: {
      active: selectionMode,
      canSelect: canSelectConversations,
      selectedIds,
      onToggle: toggleConvSelection,
      onToggleGroup: toggleGroupConvSelection,
    },
  })

  const renderConvFlat = (convs: Conversation[]) =>
    convs.map((c) => convItem(c, { pl: 'pl-6', instanceKey: `tree:${c.id}` }))

  // Attach the sortable node to the container and drag listeners only to its header.

  const renderWorkspace = (ws: WorkspaceWithConversations, s?: ReturnType<typeof useSortable>) => {
    const isCollapsed = ws.collapsed && !q
    const wsSelectionState =
      selectionMode && ws.conversations.length > 0
        ? groupSelectionState(
            selectedIds,
            ws.conversations.map((c) => c.id)
          )
        : 'none'
    const style: CSSProperties | undefined = s
      ? { transform: CSS.Transform.toString(s.transform), transition: s.transition }
      : undefined
    return (
      <div
        key={ws.id}
        ref={s?.setNodeRef}
        data-workspace-id={ws.id}
        style={style}
        className={cn(
          'mb-0.5 rounded-md transition-colors duration-500',
          s?.isDragging && 'opacity-50',
          highlightedWorkspaceId === ws.id && 'bg-primary/10 ring-1 ring-inset ring-primary/30'
        )}
      >
        <ContextMenu>
          <ContextMenuTrigger asChild>
            <div
              {...(!dndOff && s ? s.attributes : {})}
              {...(!dndOff && s ? s.listeners : {})}
              data-workspace-header={ws.id}
              className={cn(
                'group flex items-center gap-1.5 px-2 py-1',
                !dndOff && s && 'touch-none',
                selectionMode && 'select-none'
              )}
            >
              {selectionMode && ws.conversations.length > 0 && (
                <SelectionCheckbox
                  state={wsSelectionState}
                  label={
                    wsSelectionState === 'all'
                      ? t('sidebar.select.deselectWorkspace', { name: ws.name })
                      : t('sidebar.select.selectWorkspace', { name: ws.name })
                  }
                  testId="sidebar-workspace-checkbox"
                  onToggle={() => toggleGroupConvSelection(ws.conversations)}
                />
              )}
              <button
                className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
                onClick={() => onToggleWorkspaceCollapsed(ws.id)}
                title={ws.path}
              >
                {isCollapsed ? (
                  <ChevronRight className="size-3 shrink-0 text-muted-foreground" />
                ) : (
                  <ChevronDown className="size-3 shrink-0 text-muted-foreground" />
                )}
                {isCollapsed ? (
                  <Folder className="size-3.5 shrink-0 text-muted-foreground" />
                ) : (
                  <FolderOpen className="size-3.5 shrink-0 text-muted-foreground" />
                )}
                <span
                  className="truncate text-[13px] font-medium text-foreground/90"
                  onMouseEnter={(e) => showQuickTooltip(e, ws.name)}
                  onMouseLeave={hideQuickTooltip}
                >
                  {ws.name}
                </span>
                {isCollapsed && ws.conversations.length > 0 && (
                  <span className="ml-1 shrink-0 text-[10.5px] tabular-nums text-muted-foreground/80">
                    {ws.conversations.length}
                  </span>
                )}
              </button>
              {!selectionMode && (
                <div className="pointer-events-none max-w-0 shrink-0 overflow-hidden opacity-0 transition-[max-width,opacity] duration-150 group-focus-within:max-w-[9rem] group-focus-within:pointer-events-auto group-focus-within:opacity-100 group-hover:max-w-[9rem] group-hover:pointer-events-auto group-hover:opacity-100 has-[[data-state=open]]:max-w-[9rem] has-[[data-state=open]]:pointer-events-auto has-[[data-state=open]]:opacity-100">
                  <div className="ml-1 flex w-max items-center gap-1">
                    <Button
                      variant="ghost"
                      size="icon"
                      onPointerDown={stopPointer}
                      className="size-6 shrink-0"
                      onClick={() => onOpenProjectNotes(ws.id)}
                      title={t('sidebar.projectNotes')}
                    >
                      <StickyNote className="size-3.5" />
                    </Button>
                    <Button
                      variant="ghost"
                      size="icon"
                      onPointerDown={stopPointer}
                      className="size-6 shrink-0"
                      onClick={() => onNewConversation(ws.id)}
                      title={t('sidebar.newConversation')}
                    >
                      <Plus className="size-3.5" />
                    </Button>
                    <DropdownMenu>
                      <DropdownMenuTrigger asChild>
                        <Button
                          variant="ghost"
                          size="icon"
                          onPointerDown={stopPointer}
                          className="size-6 shrink-0"
                          title={t('sidebar.more')}
                        >
                          <MoreHorizontal className="size-3.5" />
                        </Button>
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="end">{workspaceMenuItems(ws, dropdownKit)}</DropdownMenuContent>
                    </DropdownMenu>
                  </div>
                </div>
              )}
            </div>
          </ContextMenuTrigger>
          <ContextMenuContent>{workspaceMenuItems(ws, contextKit)}</ContextMenuContent>
        </ContextMenu>

        {!isCollapsed && (
          // The guide under the workspace's chevron ties its conversations to it.
          <ul className="relative before:pointer-events-none before:absolute before:bottom-1 before:left-[13.5px] before:top-0 before:w-px before:bg-border">
            {q ? (
              renderConvFlat(ws.conversations)
            ) : (
              <WorkspaceConvList
                workspaceId={ws.id}
                nodes={buildConvTopNodes(ws.conversations)}
                dndEnabled={renaming === null && !selectionMode}
                findConversation={findConversation}
                onReorder={onReorderConversations}
                renderConv={(conv, dnd, isOver) =>
                  convItem(conv, { pl: 'pl-6', dnd, isOver, instanceKey: `tree:${conv.id}` })
                }
                renderGroup={(info, members, dnd, isOver) => sharedFolder(info, members, { dnd, isOver })}
                renderDispatch={(info, members, dnd, isOver, swarmTasks) =>
                  dispatchFolder(info, members, { dnd, isOver, swarmTasks })
                }
              />
            )}
            {ws.conversations.length === 0 && (
              <li className="py-1 pl-7 pr-3 text-xs text-muted-foreground/60">{t('sidebar.noConversations')}</li>
            )}
          </ul>
        )}
      </div>
    )
  }

  const renderGroupHeader = (
    group: WorkspaceGroup,
    members: WorkspaceWithConversations[],
    dragListeners: ReturnType<typeof useSortable>['listeners']
  ) => {
    const open = !group.collapsed
    const isRenaming = renamingGroup === group.id
    return (
      <ContextMenu>
        <ContextMenuTrigger asChild>
          <div
            {...(dragListeners ?? {})}
            data-group-id={group.id}
            // Sticky inside its group: while its workspaces scroll by, the group they belong to stays in sight.
            className="group/grp sticky top-0 z-10 flex touch-none items-center gap-1.5 bg-sidebar px-2 py-1.5 backdrop-blur-xl"
          >
            <button
              className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
              onClick={() => onToggleGroupCollapsed(group.id)}
              title={open ? t('sidebar.collapseGroup') : t('sidebar.expandGroup')}
            >
              {open ? (
                <ChevronDown className="size-3 shrink-0 text-muted-foreground" />
              ) : (
                <ChevronRight className="size-3 shrink-0 text-muted-foreground" />
              )}
              {isRenaming ? (
                <input
                  ref={groupRenameField}
                  autoFocus
                  onFocus={(e) => e.currentTarget.select()}
                  value={groupRenameValue}
                  onChange={(e) => setGroupRenameValue(e.target.value)}
                  onBlur={() => commitRenameGroup(group)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') commitRenameGroup(group)
                    if (e.key === 'Escape') setRenamingGroup(null)
                  }}
                  onClick={(e) => e.stopPropagation()}
                  onPointerDown={stopPointer}
                  className="min-w-0 flex-1 rounded border border-input bg-transparent px-1 text-xs outline-none focus:ring-1 focus:ring-ring"
                />
              ) : (
                <span
                  className="truncate text-xs font-semibold text-sidebar-foreground/85"
                  onDoubleClick={(e) => {
                    e.stopPropagation()
                    if (listedEditable) startRenameGroup(group)
                  }}
                  onMouseEnter={(e) => showQuickTooltip(e, group.name)}
                  onMouseLeave={hideQuickTooltip}
                >
                  {group.name}
                </span>
              )}
              <span className="shrink-0 rounded bg-white/[0.05] px-1 text-[10px] text-muted-foreground">
                {members.length}
              </span>
            </button>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  variant="ghost"
                  size="icon"
                  onPointerDown={stopPointer}
                  className="size-6 opacity-0 group-hover/grp:opacity-100 data-[state=open]:opacity-100"
                  title={t('sidebar.groupActions')}
                >
                  <MoreHorizontal className="size-3.5" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" onCloseAutoFocus={focusGroupRename}>
                {groupMenuItems(group, dropdownKit)}
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        </ContextMenuTrigger>
        <ContextMenuContent onCloseAutoFocus={focusGroupRename}>{groupMenuItems(group, contextKit)}</ContextMenuContent>
      </ContextMenu>
    )
  }

  /** What the `+` of the open section creates, on the machine the sidebar shows. */
  const createAction = ((): SidebarCreateAction | null => {
    if (tab === 'inbox') return null
    if (tab === 'routines') return routines ? { label: tRoutines('list.newRoutine'), onClick: routines.onNewRoutine } : null
    if (tab === 'bots')
      return {
        label: t('sidebar.createBot'),
        onClick: () => onCreateBot?.(),
        disabled: !botServerConnected || !onCreateBot,
        disabledReason: t('sidebar.noServerConnected'),
      }
    if (selectedSection) {
      const host = hostName(selectedSection.host, t)
      const online = selectedSection.host.state === 'online'
      return tab === 'chats'
        ? {
            label: t('sidebar.hostNewChat', { host }),
            onClick: selectedSection.onNewChat,
            busy: selectedSection.creatingChat,
            disabled: !online,
          }
        : { label: t('sidebar.hostAddWorkspace', { host }), onClick: selectedSection.onAddWorkspace, disabled: !online }
    }
    return tab === 'chats'
      ? { label: t('sidebar.newChat'), onClick: () => void onNewChat(), busy: creatingChat }
      : { label: t('sidebar.addWorkspace'), onClick: onAddWorkspace }
  })()

  /** The `⋯` of the open section: how the chosen machine's lists are shown, and what can be done to that machine. */
  const viewMenu = ((): ReactNode => {
    if (tab === 'bots' || tab === 'inbox' || tab === 'routines') return null
    const items: ReactNode[] = []
    if (tab === 'workspaces' && listedEditable)
      items.push(
        <DropdownMenuItem key="group" onClick={() => void handleNewGroup()}>
          <Layers /> {t('sidebar.newGroup')}
        </DropdownMenuItem>
      )
    if (canSelectConversations)
      items.push(
        <DropdownMenuItem key="select" onClick={selectionMode ? exitSelection : enterSelection}>
          <ListChecks /> {selectionMode ? t('sidebar.select.done') : t('sidebar.select.start')}
        </DropdownMenuItem>
      )
    const lists = selectedSection ? selectedSection.shell : { standaloneArchivedCount, workspaces, showArchived }
    const toggleArchived = selectedSection ? selectedSection.shell?.actions.toggleArchived : onToggleArchived
    if (lists && toggleArchived) {
      const archived =
        lists.standaloneArchivedCount + lists.workspaces.reduce((n, ws) => n + (ws.archivedCount ?? 0), 0)
      if (archived > 0 || lists.showArchived)
        items.push(
          <DropdownMenuItem key="archived" onClick={toggleArchived}>
            <Archive />
            {lists.showArchived ? t('sidebar.hideArchived') : t('sidebar.showArchived', { count: archived })}
          </DropdownMenuItem>
        )
    }
    if (selectedSection) {
      const status = hostSectionStatus(selectedSection.host)
      if (items.length) items.push(<DropdownMenuSeparator key="host" />)
      if (hostRetryable(status))
        items.push(
          <DropdownMenuItem key="retry" onClick={selectedSection.onRetry}>
            <RefreshCw /> {t(status === 'disconnected' ? 'sidebar.peerReconnect' : 'sidebar.hostRetry')}
          </DropdownMenuItem>
        )
      if (status === 'stopped' || status === 'failed')
        items.push(
          <DropdownMenuItem key="start" onClick={selectedSection.onStart}>
            <Play /> {t('sidebar.hostStart')}
          </DropdownMenuItem>
        )
      items.push(
        <DropdownMenuItem key="manage" onClick={selectedSection.onManage}>
          <SquareArrowOutUpRight />{' '}
          {t(
            !selectedSection.host.peer
              ? 'sidebar.hostManage'
              : status === 'incompatible'
                ? 'sidebar.peerUpdates'
                : 'sidebar.peerManage'
          )}
        </DropdownMenuItem>
      )
    }
    return items.length ? items : null
  })()

  const switcherHosts = [...(localHost ? [localHost] : []), ...hostSections.map((section) => section.host)]

  /** With a filter typed, a way to each other machine with matches: the sidebar lists one machine at a time. */
  const otherHostResults = (kind: 'chats' | 'workspaces') =>
    q && multiHost
      ? switcherHosts
          .filter((host) => host.id !== selectedHostId)
          .map((host) => ({ host, count: hostMatches(host.id, kind) }))
          .filter(({ count }) => count > 0)
          .map(({ host, count }) => (
            <button
              key={host.id}
              type="button"
              data-host-results={host.id}
              onClick={() => selectHost(host.id)}
              className="mx-2 mt-2 flex w-[calc(100%-1rem)] items-center gap-2 rounded-md border border-dashed border-border px-2 py-1.5 text-left text-xs text-muted-foreground hover:bg-accent hover:text-foreground"
            >
              <HostTile host={host} size="sm" />
              <span className="min-w-0 flex-1 truncate">
                {host.remote
                  ? t('sidebar.hostResults', { count, host: hostName(host, t) })
                  : t('sidebar.hostResultsHere', { count })}
              </span>
              <ChevronRight className="size-3.5 shrink-0" />
            </button>
          ))
      : null

  /** This computer's lists, marked as its section once the sidebar can show another machine's instead. */
  const localSection = (children: ReactNode) =>
    multiHost ? <section data-host-section={LOCAL_HOST_ID}>{children}</section> : children

  const pinnedHeading = (count: number) => (
    <div className="flex items-center gap-1.5 px-2 py-1">
      <Pin className="size-3.5 shrink-0 text-muted-foreground" />
      <span className="truncate text-[11px] font-medium text-muted-foreground">{t('sidebar.pinnedConversations')}</span>
      <span className="shrink-0 rounded bg-white/[0.05] px-1 text-[10px] text-muted-foreground">{count}</span>
    </div>
  )

  const chatSectionHeading = (kind: 'in-progress' | 'recent', count: number, id: string) => (
    <div className="flex items-center gap-1.5 px-2 py-1">
      {kind === 'in-progress' ? (
        <AudioLines className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
      ) : (
        <History className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
      )}
      <span id={id} className="truncate text-[11px] font-medium text-muted-foreground">
        {t(kind === 'in-progress' ? 'sidebar.chatsInProgress' : 'sidebar.chatsRecent')}
      </span>
      <span className="shrink-0 rounded bg-white/[0.05] px-1 text-[10px] text-muted-foreground">{count}</span>
    </div>
  )

  /**
   * One machine's unpinned chats. Outside a search, the chats running conversations they started come first under
   * "In progress", the rest under "Recent", each sorted by dragging inside its section; the whole stored order is sent
   * so that the other chats keep their places. A search lists every match in one list, without sorting.
   */
  const renderChatSections = ({
    hostId,
    chats,
    allChats,
    pinnedShown,
    enabled,
    onReorder,
  }: {
    hostId: HostId
    chats: StandaloneConversation[]
    allChats: readonly StandaloneConversation[]
    pinnedShown: boolean
    enabled: boolean
    onReorder: (ids: string[]) => void
  }) => {
    const renderConv = (conv: StandaloneConversation, dnd: DragHandle | undefined, isOver: boolean) =>
      convItem(conv, { pl: 'pl-3', dnd, isOver, instanceKey: `chat:${conv.id}` })
    if (q)
      return <StandaloneChatList conversations={chats} enabled={false} onReorder={onReorder} renderConv={renderConv} />
    const { inProgress, recent } = partitionStandaloneChats(chats, orchestraMembers)
    const reorder = (ids: string[]) => onReorder(mergeSectionOrder(allChats.map((chat) => chat.id), ids))
    const headingId = (kind: string) => `sidebar-chats-${kind}-${hostId.replace(/[^a-zA-Z0-9-]/g, '-')}`
    return (
      <>
        {inProgress.length > 0 && (
          <div className={cn(recent.length > 0 && 'mb-1 border-b border-border/40 pb-1')}>
            {chatSectionHeading('in-progress', inProgress.length, headingId('in-progress'))}
            <StandaloneChatList
              section="in-progress"
              labelledBy={headingId('in-progress')}
              conversations={inProgress}
              enabled={enabled}
              onReorder={reorder}
              renderConv={renderConv}
            />
          </div>
        )}
        {recent.length > 0 && (
          <>
            {/* A lone list needs no label; under other sections, "Recent" says what the rest is. */}
            {(pinnedShown || inProgress.length > 0) && chatSectionHeading('recent', recent.length, headingId('recent'))}
            <StandaloneChatList
              section="recent"
              labelledBy={pinnedShown || inProgress.length > 0 ? headingId('recent') : undefined}
              conversations={recent}
              enabled={enabled}
              onReorder={reorder}
              renderConv={renderConv}
            />
          </>
        )}
      </>
    )
  }

  /**
   * The listed machine's workspaces in its groups, outside a search: dragged to sort them, to move them into or out of a
   * group, and to sort the groups themselves.
   */
  const renderWorkspaceTree = () => (
    <DndContext sensors={sensors} onDragStart={onDragStart} onDragEnd={onDragEnd} onDragCancel={onDragCancel}>
      <Droppable id="rootdrop">
        {(d) => (
          <div
            ref={d.setNodeRef}
            className={cn(
              'rounded-md',
              d.isOver && 'ring-1 ring-inset ring-primary/50',
              draggingWs && loose.length === 0 && 'mx-1 min-h-[26px] border border-dashed border-border/60'
            )}
          >
            <SortableContext items={loose.map((w) => `ws-${w.id}`)} strategy={verticalListSortingStrategy}>
              {loose.map((ws) => (
                <Sortable key={ws.id} id={`ws-${ws.id}`} disabled={dndOff}>
                  {(s) => renderWorkspace(ws, s)}
                </Sortable>
              ))}
            </SortableContext>
            {draggingWs && loose.length === 0 && (
              <p className="px-3 py-1 text-center text-[10px] text-muted-foreground/50">
                {t('sidebar.dropOutsideGroups')}
              </p>
            )}
          </div>
        )}
      </Droppable>

      <SortableContext items={listedGroups.map((g) => `group-${g.id}`)} strategy={verticalListSortingStrategy}>
        {listedGroups.map((g) => {
          const members = byGroup.get(g.id) ?? []
          return (
            <Sortable key={g.id} id={`group-${g.id}`} disabled={dndOff}>
              {(s) => (
                <div
                  ref={s.setNodeRef}
                  style={{
                    transform: CSS.Transform.toString(s.transform),
                    transition: s.transition,
                  }}
                  {...(!dndOff ? s.attributes : {})}
                  className={cn('mb-0.5', s.isDragging && 'opacity-60')}
                >
                  {renderGroupHeader(g, members, dndOff ? undefined : s.listeners)}
                  {!g.collapsed && (
                    <Droppable id={`groupdrop-${g.id}`}>
                      {(d) => (
                        <div
                          ref={d.setNodeRef}
                          className={cn(
                            // Indented under the group, with a guide under its chevron.
                            'relative mx-1 rounded-md pl-3 before:pointer-events-none before:absolute before:bottom-1 before:left-2.5 before:top-0 before:w-px before:bg-border',
                            d.isOver && 'ring-1 ring-inset ring-primary/40'
                          )}
                        >
                          <SortableContext
                            items={members.map((w) => `ws-${w.id}`)}
                            strategy={verticalListSortingStrategy}
                          >
                            {members.map((ws) => (
                              <Sortable key={ws.id} id={`ws-${ws.id}`} disabled={dndOff}>
                                {(sw) => renderWorkspace(ws, sw)}
                              </Sortable>
                            ))}
                          </SortableContext>
                          {members.length === 0 && (
                            <p className="py-1.5 pl-9 pr-3 text-xs text-muted-foreground/50">
                              {draggingWs ? t('sidebar.dropWorkspaceHere') : t('sidebar.emptyGroup')}
                            </p>
                          )}
                        </div>
                      )}
                    </Droppable>
                  )}
                </div>
              )}
            </Sortable>
          )
        })}
      </SortableContext>
    </DndContext>
  )

  /**
   * A remote host's chats or workspaces, when the switcher shows that host. Its rows are the rows of this computer's
   * lists: their ids carry the host, and the handlers above act on the host they belong to. Its workspaces are sorted
   * into the host's own groups. While the host is unreachable its last lists stay, dimmed, under what is wrong.
   */
  const renderHostSection = (section: SidebarHostSection, kind: 'chats' | 'workspaces') => {
    const { host, shell } = section
    const online = host.state === 'online'
    const chats = kind === 'chats' && shell ? filterStandaloneConversations(shell.standaloneConversations, q) : []
    const trees = kind === 'workspaces' && shell ? filterWorkspaces(shell.workspaces, q) : []
    const nothingFound = Boolean(q) && shell?.loaded && chats.length === 0 && trees.length === 0
    const hostPinnedChats = q
      ? []
      : chats
          .filter((chat) => chat.pinnedAt !== null && chat.archived !== 1)
          .sort((a, b) => (b.pinnedAt ?? 0) - (a.pinnedAt ?? 0))
    const hostPinned = kind === 'workspaces' && shell && !q ? collectPinnedConversations(shell.workspaces) : []
    const hostPinnedLabels = hostPinned.length && shell ? buildPinnedWorkspaceLabels(shell.workspaces) : null
    const empty = shell?.loaded && (kind === 'chats' ? shell.standaloneConversations : shell.workspaces).length === 0
    return (
      <section key={host.id} data-host-section={host.id}>
        {(!online || !shell?.loaded) && <HostSectionNotice host={host} appVersion={appVersion} actions={section} />}
        {nothingFound && (
          <p className="px-4 py-6 text-center text-xs text-muted-foreground">{t('sidebar.nothingFound')}</p>
        )}
        {shell && !nothingFound && (
          <div className={cn(!online && 'opacity-60')}>
            {hostPinnedChats.length > 0 && (
              <div className="mb-1 border-b border-border/40 pb-1">
                {pinnedHeading(hostPinnedChats.length)}
                <ul>
                  {hostPinnedChats.map((conv) => convItem(conv, { pl: 'pl-6', instanceKey: `pinned:${conv.id}` }))}
                </ul>
              </div>
            )}
            {hostPinned.length > 0 && (
              <div className="mb-1 border-b border-border/40 pb-1">
                {pinnedHeading(hostPinned.length)}
                <ul>
                  {hostPinned.map((entry) =>
                    convItem(entry.conversation, {
                      pl: 'pl-6',
                      instanceKey: `pinned:${entry.conversation.id}`,
                      contextLabel: hostPinnedLabels?.get(entry.workspace.id) ?? entry.workspace.name,
                      contextTooltip: entry.workspace.path,
                    })
                  )}
                </ul>
              </div>
            )}
            {kind === 'chats' ? (
              renderChatSections({
                hostId: host.id,
                chats: chats.filter((chat) => q || chat.pinnedAt === null),
                allChats: shell.standaloneConversations,
                pinnedShown: hostPinnedChats.length > 0,
                enabled: !q && renaming === null && online && !selectionMode,
                onReorder: shell.actions.reorderStandaloneConversations,
              })
            ) : q ? (
              trees.map((ws) => renderWorkspace(ws))
            ) : (
              renderWorkspaceTree()
            )}
            {empty && !q && (
              <p className="px-3 pb-1 text-xs text-muted-foreground">
                {t(
                  kind === 'chats'
                    ? 'sidebar.noChats'
                    : host.peer
                      ? 'sidebar.peerNoWorkspaces'
                      : 'sidebar.hostNoWorkspaces'
                )}
              </p>
            )}
          </div>
        )}
      </section>
    )
  }
  return (
    <nav
      ref={navRef}
      data-sidebar-collapsed={collapsed || undefined}
      data-selection-mode={selectionMode || undefined}
      className={cn(
        'flex shrink-0',
        // Collapsed, only the rail is left, and the strip over it joins the title bar of the views beside it.
        collapsed ? 'w-[var(--rail-width)]' : 'glass hairline-r w-[296px] bg-sidebar'
      )}
    >
      <SidebarRail
        tab={tab}
        collapsed={collapsed}
        onToggleCollapsed={() => onCollapsedChange(!collapsed)}
        onTabChange={selectTab}
        onTabActivate={(next) => {
          selectTab(next)
          if (collapsed) onCollapsedChange(false)
        }}
        attention={railAttention}
        inbox={inbox?.counts}
        botPendingCount={botPendingCount}
        botUpdate={botUpdate}
        routineAttentionCount={routines?.attentionCount ?? 0}
        routineRailDot={routines?.railDot ?? false}
        onOpenAbout={onOpenAbout}
        showQuickTooltip={showQuickTooltip}
        hideQuickTooltip={hideQuickTooltip}
      />

      {/* Hidden rather than unmounted, so the filter and what is being renamed survive a collapse. */}
      <div id="sidebar-panel" className={cn('min-w-0 flex-1 flex-col', collapsed ? 'hidden' : 'flex')}>
        <SidebarPanelHeader
          tab={tab}
          create={createAction}
          actions={
            tab === 'inbox' ? (
              <Button
                variant="ghost"
                size="icon"
                className="size-[26px] text-muted-foreground hover:text-foreground"
                disabled={inboxView.unreadCount === 0}
                onClick={inboxView.markAllRead}
                title={t('inbox.markAllRead')}
                aria-label={t('inbox.markAllRead')}
              >
                <CheckCheck className="size-[15px]" />
              </Button>
            ) : canSelectConversations ? (
              <Button
                variant="ghost"
                size="icon"
                data-testid="sidebar-select-mode"
                aria-pressed={selectionMode}
                className={cn(
                  'size-[26px]',
                  selectionMode
                    ? 'bg-primary/15 text-foreground hover:bg-primary/20'
                    : 'text-muted-foreground hover:text-foreground'
                )}
                onClick={selectionMode ? exitSelection : enterSelection}
                title={selectionMode ? t('sidebar.select.done') : t('sidebar.select.start')}
                aria-label={selectionMode ? t('sidebar.select.done') : t('sidebar.select.start')}
              >
                <ListChecks className="size-[15px]" />
              </Button>
            ) : undefined
          }
          viewMenu={viewMenu}
          query={query}
          onQueryChange={setQuery}
        >
          {/* The center, Bots and Routines do not switch hosts. */}
          {multiHost && tab !== 'bots' && tab !== 'inbox' && tab !== 'routines' && (
            <HostSwitcher
              hosts={switcherHosts}
              selectedId={selectedHostId}
              activity={activityByHost}
              onSelect={selectHost}
              onConnectComputer={onConnectComputer}
              showQuickTooltip={showQuickTooltip}
              hideQuickTooltip={hideQuickTooltip}
            />
          )}
          {tab === 'bots' && fleetServers && fleetServers.servers.length > 1 && (
            <FleetServerSwitcher {...fleetServers} />
          )}
        </SidebarPanelHeader>

        <div className="flex min-h-0 flex-1 flex-col border-t border-border">
          <div
            id="sidebar-panel-inbox"
            role="tabpanel"
            aria-labelledby="sidebar-tab-inbox"
            hidden={tab !== 'inbox'}
            className="flex min-h-0 flex-1 flex-col pt-2 [&[hidden]]:hidden"
          >
            <InboxPanel
              view={inboxView}
              activeKey={inbox?.activeKey ?? null}
              showPlaces={inboxView.places.length > 1}
              onShowIn={showInboxItemIn}
              showQuickTooltip={showQuickTooltip}
              hideQuickTooltip={hideQuickTooltip}
            />
          </div>

          <div
            id="sidebar-panel-chats"
            role="tabpanel"
            aria-labelledby="sidebar-tab-chats"
            hidden={tab !== 'chats'}
            className="min-h-0 flex-1 overflow-y-auto py-1"
          >
            {selectedSection
              ? renderHostSection(selectedSection, 'chats')
              : localSection(
                  <>
                    {!q && pinnedChats.length > 0 && (
                      <div className="mb-1 border-b border-border/40 pb-1">
                        <div className="flex items-center gap-1.5 px-2 py-1">
                          <Pin className="size-3.5 shrink-0 text-muted-foreground" />
                          <span className="text-[11px] font-medium text-muted-foreground">
                            {t('sidebar.pinnedConversations')}
                          </span>
                          <span className="rounded bg-white/[0.05] px-1 text-[10px] text-muted-foreground">
                            {pinnedChats.length}
                          </span>
                        </div>
                        <ul>
                          {pinnedChats.map((conv) => convItem(conv, { pl: 'pl-6', instanceKey: `pinned:${conv.id}` }))}
                        </ul>
                      </div>
                    )}
                    {renderChatSections({
                      hostId: LOCAL_HOST_ID,
                      chats: filteredChats,
                      allChats: standaloneConversations,
                      pinnedShown: !q && pinnedChats.length > 0,
                      enabled: !q && renaming === null && !selectionMode,
                      onReorder: onReorderStandaloneConversations,
                    })}
                    {standaloneConversations.length === 0 && !q && (
                      <p className="px-3 pb-1 text-xs text-muted-foreground">{t('sidebar.noChats')}</p>
                    )}
                    {q && filteredChats.length === 0 && (
                      <p className="px-4 py-6 text-center text-xs text-muted-foreground">{t('sidebar.nothingFound')}</p>
                    )}
                    {shouldShowChatsRoutineHint(q, routines?.routines.length ?? 0) && (
                      <p className="flex items-center gap-1.5 px-3 pb-1 pt-3 text-[11px] font-medium text-muted-foreground/60">
                        <Clock aria-hidden="true" className="size-3 shrink-0" />
                        <span>{tRoutines('list.chatsHint')}</span>
                      </p>
                    )}
                  </>
                )}
            {otherHostResults('chats')}
            {tab === 'chats' &&
              crossMatches.map(({ tab: matchTab, count }) => (
                <button
                  key={matchTab}
                  type="button"
                  onClick={() => selectTab(matchTab)}
                  className="mx-2 mt-2 flex w-[calc(100%-1rem)] items-center justify-between rounded-md border border-dashed border-border px-2 py-2 text-left text-xs text-muted-foreground hover:bg-accent hover:text-foreground"
                >
                  {t('sidebar.crossTabResults', { count, tab: t(`sidebar.${matchTab}`) })}
                  <ChevronRight className="size-3.5" />
                </button>
              ))}
          </div>

          <div
            id="sidebar-panel-workspaces"
            role="tabpanel"
            aria-labelledby="sidebar-tab-workspaces"
            hidden={tab !== 'workspaces'}
            className="min-h-0 flex-1 overflow-y-auto py-1"
          >
            {selectedSection
              ? renderHostSection(selectedSection, 'workspaces')
              : localSection(
                  <>
                    {filtered.length === 0 && (
                      <p className="px-4 py-6 text-center text-xs text-muted-foreground">
                        {q ? t('sidebar.nothingFound') : t('sidebar.noWorkspaces')}
                      </p>
                    )}

                    {!q && pinned.length > 0 && (
                      <div className="mb-1 border-b border-border/40 pb-1">
                        <div className="flex items-center gap-1.5 px-2 py-1">
                          <Pin className="size-3.5 shrink-0 text-muted-foreground" />
                          <span className="truncate text-[11px] font-medium text-muted-foreground">
                            {t('sidebar.pinnedConversations')}
                          </span>
                          <span className="shrink-0 rounded bg-white/[0.05] px-1 text-[10px] text-muted-foreground">
                            {pinned.length}
                          </span>
                        </div>

                        <ul>
                          {pinned.map((item) =>
                            convItem(item.conversation, {
                              pl: 'pl-6',
                              instanceKey: `pinned:${item.conversation.id}`,
                              contextLabel: pinnedWorkspaceLabels.get(item.workspace.id) ?? item.workspace.name,
                              contextTooltip: item.workspace.path,
                            })
                          )}
                        </ul>
                      </div>
                    )}

                    {q ? filtered.map((ws) => renderWorkspace(ws)) : renderWorkspaceTree()}
                  </>
                )}
            {otherHostResults('workspaces')}
            {tab === 'workspaces' &&
              crossMatches.map(({ tab: matchTab, count }) => (
                <button
                  key={matchTab}
                  type="button"
                  onClick={() => selectTab(matchTab)}
                  className="mx-2 mt-2 flex w-[calc(100%-1rem)] items-center justify-between rounded-md border border-dashed border-border px-2 py-2 text-left text-xs text-muted-foreground hover:bg-accent hover:text-foreground"
                >
                  {t('sidebar.crossTabResults', { count, tab: t(`sidebar.${matchTab}`) })}
                  <ChevronRight className="size-3.5" />
                </button>
              ))}
          </div>

          <div
            id="sidebar-panel-bots"
            role="tabpanel"
            aria-labelledby="sidebar-tab-bots"
            hidden={tab !== 'bots'}
            className="min-h-0 flex-1 overflow-y-auto py-1"
          >
            <FleetSidebarPanel
              fleet={fleet}
              query={q}
              selected={selectedFleet}
              marked={markedBots}
              onOpenBotSettings={onOpenBotSettings}
              onOpenBot={onOpenFleetBot}
              onOpenEnvironment={onOpenFleetEnvironment}
              onOpenServer={onOpenFleetServer}
              onOpenInbox={onOpenFleetInbox}
              onOpenOwnerMemory={onOpenFleetOwnerMemory}
            />
            {tab === 'bots' &&
              crossMatches.map(({ tab: matchTab, count }) => (
                <button
                  key={matchTab}
                  type="button"
                  onClick={() => selectTab(matchTab)}
                  className="mx-2 mt-2 flex w-[calc(100%-1rem)] items-center justify-between rounded-md border border-dashed border-border px-2 py-2 text-left text-xs text-muted-foreground hover:bg-accent hover:text-foreground"
                >
                  {t('sidebar.crossTabResults', { count, tab: t(`sidebar.${matchTab}`) })}
                  <ChevronRight className="size-3.5" />
                </button>
              ))}
          </div>

          <div
            id="sidebar-panel-routines"
            role="tabpanel"
            aria-labelledby="sidebar-tab-routines"
            hidden={tab !== 'routines'}
            className="flex min-h-0 flex-1 flex-col pt-2 [&[hidden]]:hidden"
          >
            {routines && (
              <RoutinesSidebarPanel
                routines={routines.routines}
                runsByRoutine={routines.runsByRoutine}
                hosts={routines.hosts}
                query={query}
                view={routines.view}
                activeConversationId={activeId}
                backgroundEnabled={routines.backgroundEnabled}
                expandedIds={routines.expandedIds}
                flashRoutineId={routines.flashRoutineId}
                onToggleExpanded={routines.onToggleExpanded}
                onOpenAgenda={routines.onOpenAgenda}
                onOpenRoutine={routines.onOpenRoutine}
                onOpenRun={routines.onOpenRun}
                onEnableBackground={routines.onEnableBackground}
              />
            )}
            {tab === 'routines' &&
              crossMatches.map(({ tab: matchTab, count }) => (
                <button
                  key={matchTab}
                  type="button"
                  onClick={() => selectTab(matchTab)}
                  className="mx-2 mt-2 flex w-[calc(100%-1rem)] items-center justify-between rounded-md border border-dashed border-border px-2 py-2 text-left text-xs text-muted-foreground hover:bg-accent hover:text-foreground"
                >
                  {t('sidebar.crossTabResults', { count, tab: t(`sidebar.${matchTab}`) })}
                  <ChevronRight className="size-3.5" />
                </button>
              ))}
          </div>
        </div>

        {selectionMode && (
          <div
            role="region"
            aria-label={t('sidebar.select.barLabel')}
            data-testid="sidebar-selection-bar"
            className="shrink-0 border-t border-border bg-black/25 px-2.5 py-2"
          >
            <div className="flex items-center justify-between gap-1.5">
              <div className="min-w-0 flex-1">
                {selectedConversations.length > 0 ? (
                  <div className="flex items-baseline gap-1.5">
                    <span
                      data-testid="sidebar-selection-count"
                      className="truncate text-[12px] font-medium tabular-nums text-foreground"
                    >
                      {t('sidebar.select.count', { count: selectedConversations.length })}
                    </span>
                    {hiddenSelectedCount > 0 && (
                      <span
                        data-testid="sidebar-selection-hidden"
                        className="truncate text-[10.5px] text-muted-foreground"
                      >
                        · {t('sidebar.select.hidden', { count: hiddenSelectedCount })}
                      </span>
                    )}
                  </div>
                ) : (
                  <span className="block truncate text-[11.5px] text-muted-foreground">{t('sidebar.select.hint')}</span>
                )}
              </div>
              {visibleUniqueIds.length > 0 && (
                <button
                  type="button"
                  data-testid="sidebar-select-all"
                  onClick={toggleSelectAll}
                  className="shrink-0 rounded px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-white/[0.06] hover:text-foreground"
                >
                  {allVisibleSelected
                    ? q
                      ? t('sidebar.select.deselectVisible')
                      : t('sidebar.select.deselectAll')
                    : q
                      ? t('sidebar.select.selectVisible', { count: visibleUniqueIds.length })
                      : t('sidebar.select.selectAll', { count: visibleUniqueIds.length })}
                </button>
              )}
              <Button
                type="button"
                variant="ghost"
                size="icon"
                data-testid="sidebar-select-cancel"
                className="size-6 shrink-0 text-muted-foreground hover:text-foreground"
                aria-label={t('sidebar.select.cancel')}
                title={t('sidebar.select.cancel')}
                onClick={exitSelection}
              >
                <X aria-hidden="true" className="size-3.5" />
              </Button>
            </div>
            <div className="mt-2 flex items-center gap-1.5">
              <Button
                type="button"
                variant="destructive"
                size="sm"
                data-testid="sidebar-delete-selected"
                disabled={selectedConversations.length === 0 || bulkDeleting}
                onClick={openBulkDelete}
                className="h-7 flex-1 gap-1.5 text-xs"
              >
                <Trash2 aria-hidden="true" className="size-3.5" />
                {selectedConversations.length > 0
                  ? t('sidebar.select.deleteCount', { count: selectedConversations.length })
                  : t('sidebar.select.delete')}
              </Button>
            </div>
          </div>
        )}

        {onOpenComputers && <PeerInUseChip onOpenSettings={onOpenComputers} />}
        <UpdateCard />
      </div>

      <BulkDeleteConversationsDialog
        conversations={bulkDeleteTargets}
        statuses={statuses}
        workspaceNames={listedWorkspaceNames}
        busy={bulkDeleting}
        progress={bulkDeleteProgress}
        error={bulkDeleteError}
        onCancel={cancelBulkDelete}
        onConfirm={() => void confirmBulkDelete()}
      />

      {quickTooltipNode}
    </nav>
  )
}
