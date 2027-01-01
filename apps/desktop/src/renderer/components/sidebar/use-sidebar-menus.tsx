import type { MouseEvent } from 'react'
import { useTranslation } from 'react-i18next'
import {
  Loader2,
  Plus,
  GitBranch,
  FolderOpen,
  Pencil,
  Archive,
  ArchiveRestore,
  Trash2,
  Trash,
  StickyNote,
  ExternalLink,
  SquareTerminal,
  Code2,
  BrainCircuit,
  MessageSquarePlus,
  Layers,
  Pin,
  PinOff,
  ArrowRightLeft,
  ArrowUpRight,
  AudioLines,
  ListChecks,
  ListX,
} from 'lucide-react'
import type { Conversation, WorkspaceGroup, WorkspaceWithConversations } from '../../../preload'
import type { MenuKit } from '@/components/sidebar/menu-kit'
import { isApparentlyMigrationEligible } from '@/components/conversation-migration/flow'
import { isApparentlyMoveEligible, type MoveTarget } from '@/lib/conversation-move/flow'
import { type HostId, parseHostKey } from '../../../shared/host-key'
import { isRemoteKey } from '@/lib/hosts/shell-keys'
import { openOrchestraClose, openOrchestraPanel } from '@/lib/orchestra-events'

export interface OpenTargets {
  vscode: boolean
}
export type OpenExternalTarget = 'terminal' | 'finder' | 'vscode'

export const activeSiblingSource = (members: Conversation[]): Conversation | null =>
  members.find((conv) => conv.archived !== 1 && !conv.botOrigin) ?? null

export function useSidebarMenus({
  openTargets,
  activeConvId,
  openFolderShortcutLabel,
  onOpenExternal,
  groups,
  groupsEditable,
  startRename,
  onPinConversation,
  onOpenChatWindow,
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
  orchestraMembers,
  canSelectConversations,
  selectedConversationIds,
  onToggleSelectConversation,
}: {
  openTargets: OpenTargets
  activeConvId?: string | null
  openFolderShortcutLabel?: string | null
  onOpenExternal: (scope: 'conv' | 'workspace', id: string, target: OpenExternalTarget) => void
  /** The groups of the machine whose workspaces are listed: a workspace moves only among its own machine's groups. */
  groups: WorkspaceGroup[]
  /** False while that machine does not answer: its groups cannot change until it does. */
  groupsEditable: boolean
  startRename: (conv: Conversation, instanceKey: string) => void

  onPinConversation: (conv: Conversation, pinned: boolean) => Promise<void> | void
  onOpenChatWindow: (conv: Conversation) => void
  onArchiveConversation: (conv: Conversation, archived: boolean) => void
  onDeleteConversation: (conv: Conversation) => void
  onMigrateConversation: (conv: Conversation) => void
  /** The hosts a conversation can move to now. */
  moveTargetsOf: (conv: Conversation) => MoveTarget[]
  onMoveConversation: (conv: Conversation, targetHostId: HostId) => void
  onArchiveSiblings: (members: Conversation[], archived: boolean) => void
  onDeleteSiblings: (members: Conversation[]) => void
  onNewConversation: (workspaceId: string) => void
  onOpenProjectNotes: (workspaceId: string) => void
  onOpenProjectMemory: (workspaceId: string) => void
  onEditDefaultBranch: (workspaceId: string) => void
  onRemoveWorkspace: (workspaceId: string) => void
  moveWsToGroupMenu: (ws: WorkspaceWithConversations, targetGroup: string | null) => void
  startRenameGroup: (group: WorkspaceGroup) => void
  onDeleteGroup: (id: string) => void

  newSiblingConversation: (sourceConvId: string) => Promise<void>
  /** Live members of every root conversation the window lists, by root id (shell keys). */
  orchestraMembers?: ReadonlyMap<string, readonly Conversation[]>
  canSelectConversations?: boolean
  selectedConversationIds?: ReadonlySet<string>
  onToggleSelectConversation?: (conv: Conversation, instanceKey: string) => void
}) {
  const { t } = useTranslation('ui')

  const openSubmenu = (scope: 'conv' | 'workspace', id: string, m: MenuKit) => {
    // Opening a folder in a desktop app of a server shows it to nobody.
    if (isRemoteKey(id)) return null
    const open = (target: OpenExternalTarget) => (e: MouseEvent) => {
      e.stopPropagation()
      onOpenExternal(scope, id, target)
    }
    return (
      <m.Sub>
        <m.SubTrigger>
          <ExternalLink /> {t('sidebar.openIn')}
        </m.SubTrigger>
        <m.SubContent>
          <m.Item onClick={open('terminal')}>
            <SquareTerminal /> Terminal
          </m.Item>
          <m.Item onClick={open('finder')}>
            <FolderOpen /> {window.api.platformInfo.openLabels.files}
            {scope === 'conv' && openFolderShortcutLabel && id === activeConvId && (
              <span className="ml-auto pl-4 font-mono text-[11px] text-muted-foreground">
                {openFolderShortcutLabel}
              </span>
            )}
          </m.Item>
          {openTargets.vscode && (
            <m.Item onClick={open('vscode')}>
              <Code2 /> VS Code
            </m.Item>
          )}
        </m.SubContent>
      </m.Sub>
    )
  }

  const siblingCliMenuItems = (sourceConvId: string, m: MenuKit, disabled = false) => (
    <>
      <m.Item disabled className="gap-2 whitespace-normal text-[10px] leading-snug text-muted-foreground">
        {t('sidebar.siblingShareWarning')}
      </m.Item>
      <m.Separator />
      <m.Item
        disabled={disabled}
        onClick={(e: MouseEvent) => {
          e.stopPropagation()
          void newSiblingConversation(sourceConvId)
        }}
        className="gap-2 text-xs"
      >
        <MessageSquarePlus /> {t('sidebar.newSiblingConversation')}
      </m.Item>
    </>
  )

  const canCreateSibling = (conv: Conversation, isArchived: boolean): boolean =>
    conv.mode === 'worktree' && !conv.isMulti && !isArchived && !conv.botOrigin

  const pinItem = (conv: Conversation, isArchived: boolean, m: MenuKit) => {
    if (isArchived) return null
    const pinned = conv.pinnedAt !== null
    return (
      <m.Item
        onClick={(e: MouseEvent) => {
          e.stopPropagation()
          Promise.resolve(onPinConversation(conv, !pinned)).catch((error) => {
            console.error('[conversation:pin]', error)
          })
        }}
      >
        {pinned ? <PinOff /> : <Pin />} {pinned ? t('sidebar.unpinConversation') : t('sidebar.pinConversation')}
      </m.Item>
    )
  }

  const moveSubmenu = (conv: Conversation, m: MenuKit) => {
    if (!isApparentlyMoveEligible(conv)) return null
    const targets = moveTargetsOf(conv)
    if (targets.length === 0) return null
    return (
      <m.Sub>
        <m.SubTrigger className="gap-2">
          <ArrowRightLeft /> {t('conversationMove.menuAction')}
        </m.SubTrigger>
        <m.SubContent>
          {targets.map((target) => (
            <m.Item
              key={target.hostId}
              onClick={(e: MouseEvent) => {
                e.stopPropagation()
                onMoveConversation(conv, target.hostId)
              }}
            >
              {target.label === null
                ? t('conversationMove.thisComputer')
                : target.label || t('sidebar.hostUnnamed')}
            </m.Item>
          ))}
        </m.SubContent>
      </m.Sub>
    )
  }

  /** The orchestra events take the root's id on its own host, with that host. */
  const orchestraTarget = (rootKey: string) => {
    const { hostId, id } = parseHostKey(rootKey)
    return [hostId, id] as const
  }
  const closeGroupItem = (rootKey: string, m: MenuKit, className?: string) => (
    <m.Item
      className={className}
      onClick={(e: MouseEvent) => {
        e.stopPropagation()
        openOrchestraClose(...orchestraTarget(rootKey))
      }}
    >
      <ListX className={className ? 'size-3.5' : undefined} /> {t('sidebar.closeGroup')}
    </m.Item>
  )
  const isOrchestraRoot = (conv: Conversation) => (orchestraMembers?.get(conv.id)?.length ?? 0) > 0

  const convMenuItems = (conv: Conversation, isArchived: boolean, instanceKey: string, m: MenuKit) => (
    <>
      {!isArchived && (
        <m.Item
          onClick={(event: MouseEvent) => {
            event.stopPropagation()
            onOpenChatWindow(conv)
          }}
        >
          <ExternalLink /> {t('chatWindow.open')}
        </m.Item>
      )}
      {isOrchestraRoot(conv) && (
        <m.Item
          onClick={(e: MouseEvent) => {
            e.stopPropagation()
            openOrchestraPanel(...orchestraTarget(conv.id))
          }}
        >
          <AudioLines /> {t('sidebar.openOrchestra')}
        </m.Item>
      )}
      <m.Item
        onClick={(e: MouseEvent) => {
          e.stopPropagation()
          startRename(conv, instanceKey)
        }}
      >
        <Pencil /> {t('common.rename')}
      </m.Item>
      {pinItem(conv, isArchived, m)}
      {isApparentlyMigrationEligible(conv) && !isRemoteKey(conv.id) && (
        <m.Item
          onClick={(e: MouseEvent) => {
            e.stopPropagation()
            onMigrateConversation(conv)
          }}
        >
          <GitBranch /> {t('conversationMigration.menuAction')}
        </m.Item>
      )}
      {moveSubmenu(conv, m)}
      {canCreateSibling(conv, isArchived) && (
        <m.Sub>
          <m.SubTrigger className="gap-2">
            <MessageSquarePlus /> {t('sidebar.newSiblingConversation')}
          </m.SubTrigger>
          <m.SubContent>{siblingCliMenuItems(conv.id, m)}</m.SubContent>
        </m.Sub>
      )}
      <m.Item
        onClick={(e: MouseEvent) => {
          e.stopPropagation()
          onArchiveConversation(conv, !isArchived)
        }}
      >
        {isArchived ? (
          <>
            <ArchiveRestore /> {t('sidebar.unarchive')}
          </>
        ) : (
          <>
            <Archive /> {t('sidebar.archive')}
          </>
        )}
      </m.Item>
      {isOrchestraRoot(conv) && closeGroupItem(conv.id, m)}
      {openSubmenu('conv', conv.id, m)}
      {canSelectConversations && onToggleSelectConversation && (
        <m.Item
          onClick={(e: MouseEvent) => {
            e.stopPropagation()
            onToggleSelectConversation(conv, instanceKey)
          }}
        >
          <ListChecks />{' '}
          {selectedConversationIds?.has(conv.id) ? t('sidebar.select.deselectItem') : t('sidebar.select.selectItem')}
        </m.Item>
      )}
      <m.Separator />
      <m.Item
        destructive
        onClick={(e: MouseEvent) => {
          e.stopPropagation()
          onDeleteConversation(conv)
        }}
      >
        <Trash /> {t('sidebar.deletePermanently')}
      </m.Item>
    </>
  )

  const sharedFolderMenuItems = (members: Conversation[], creating: boolean, m: MenuKit) => {
    const source = activeSiblingSource(members)
    const sourceId = source?.id ?? members[0]!.id
    const createDisabled = creating || !source
    return (
      <>
        <m.Sub>
          <m.SubTrigger className="gap-2 text-xs" disabled={createDisabled}>
            {creating ? <Loader2 className="size-3.5 animate-spin" /> : <MessageSquarePlus className="size-3.5" />}
            {t('sidebar.newSiblingConversation')}
          </m.SubTrigger>
          <m.SubContent>{siblingCliMenuItems(sourceId, m, createDisabled)}</m.SubContent>
        </m.Sub>
        <m.Separator />
        <m.Item onClick={() => onArchiveSiblings(members, true)} className="gap-2 text-xs">
          <Archive className="size-3.5" /> {t('sidebar.archiveAll', { count: members.length })}
        </m.Item>
        <m.Separator />
        <m.Item
          onClick={() => onDeleteSiblings(members)}
          className="gap-2 text-xs text-destructive focus:text-destructive"
        >
          <Trash2 className="size-3.5" /> {t('sidebar.deleteAll', { count: members.length })}
        </m.Item>
      </>
    )
  }

  const dispatchFolderMenuItems = (
    members: Conversation[],
    m: MenuKit,
    origin?: { conv: Conversation; onOpen: (conv: Conversation) => void },
    /** The root the folder's conversations were started from, to close its whole group across workspaces. */
    rootId?: string
  ) => (
    <>
      {origin && (
        <>
          <m.Item onClick={() => origin.onOpen(origin.conv)} className="gap-2 text-xs">
            <ArrowUpRight className="size-3.5" /> {t('sidebar.openOrigin', { name: origin.conv.name })}
          </m.Item>
          <m.Separator />
        </>
      )}
      {rootId && closeGroupItem(rootId, m, 'gap-2 text-xs')}
      <m.Item onClick={() => onArchiveSiblings(members, true)} className="gap-2 text-xs">
        <Archive className="size-3.5" /> {t('sidebar.archiveAll', { count: members.length })}
      </m.Item>
      <m.Separator />
      <m.Item
        onClick={() => onDeleteSiblings(members)}
        className="gap-2 text-xs text-destructive focus:text-destructive"
      >
        <Trash2 className="size-3.5" /> {t('sidebar.deleteAll', { count: members.length })}
      </m.Item>
    </>
  )

  const workspaceMenuItems = (ws: WorkspaceWithConversations, m: MenuKit) => (
    <>
      <m.Item onClick={() => onNewConversation(ws.id)}>
        <Plus /> {t('sidebar.newConversation')}
      </m.Item>
      <m.Item onClick={() => onOpenProjectNotes(ws.id)}>
        <StickyNote /> {t('sidebar.projectNotes')}
      </m.Item>
      <m.Item onClick={() => onOpenProjectMemory(ws.id)}>
        <BrainCircuit /> {t('sidebar.projectMemory')}
      </m.Item>
      <m.Item onClick={() => onEditDefaultBranch(ws.id)}>
        <GitBranch /> {t('sidebar.defaultBranch')}
      </m.Item>
      {openSubmenu('workspace', ws.id, m)}
      <m.Separator />

      <m.Sub>
        <m.SubTrigger disabled={!groupsEditable}>
          <Layers /> {t('sidebar.moveToGroup')}
        </m.SubTrigger>
        <m.SubContent>
          {groups.length === 0 && <m.Item disabled>{t('sidebar.noGroups')}</m.Item>}
          {groups.map((g) => (
            <m.Item key={g.id} disabled={ws.groupId === g.id} onClick={() => moveWsToGroupMenu(ws, g.id)}>
              <Layers /> {g.name}
            </m.Item>
          ))}
          {ws.groupId && (
            <>
              <m.Separator />
              <m.Item onClick={() => moveWsToGroupMenu(ws, null)}>{t('sidebar.removeFromGroup')}</m.Item>
            </>
          )}
        </m.SubContent>
      </m.Sub>
      <m.Separator />
      <m.Item destructive onClick={() => onRemoveWorkspace(ws.id)}>
        <Trash2 /> {t('sidebar.removeWorkspace')}
      </m.Item>
    </>
  )

  const groupMenuItems = (group: WorkspaceGroup, m: MenuKit) => (
    <>
      <m.Item disabled={!groupsEditable} onClick={() => startRenameGroup(group)}>
        <Pencil /> {t('sidebar.renameGroup')}
      </m.Item>
      <m.Separator />
      <m.Item destructive disabled={!groupsEditable} onClick={() => onDeleteGroup(group.id)}>
        <Trash2 /> {t('sidebar.deleteGroup')}
      </m.Item>
    </>
  )

  return {
    openSubmenu,
    siblingCliMenuItems,
    convMenuItems,
    sharedFolderMenuItems,
    dispatchFolderMenuItems,
    workspaceMenuItems,
    groupMenuItems,
  }
}
