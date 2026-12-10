import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
  AlertTriangle,
  AppWindow,
  Check,
  FolderInput,
  HardDrive,
  Info,
  ListChecks,
  Search,
  Tag,
  Trash2,
  X,
} from 'lucide-react'
import {
  type ArtifactFolderView,
  type ArtifactListItem,
  type ArtifactTagColor,
  type ArtifactTagView,
  MAX_ARTIFACT_BATCH_DELETE,
} from '../../../shared/artifacts'
import { Button } from '@/components/ui/button'
import { ConfirmDialog } from '@/components/ui/confirm-dialog'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { formatBytes } from '@/components/chat/runtime-asset-presentation'
import { useLocale } from '@/lib/i18n'
import { cn } from '@/lib/utils'
import { ArtifactDetailSheet } from './ArtifactDetailSheet'
import { ArtifactGridCard } from './ArtifactGridCard'
import {
  EmptyFolderState,
  EmptyState,
  LoadingGrid,
  NoMatchState,
  type SuggestionKey,
  UnavailableState,
} from './ArtifactsStates'
import {
  canDropArtifacts,
  canDropFolder,
  folderBreadcrumb,
  folderDescendantIds,
  isBrowsingMode,
  nearestSurvivingFolderId,
  pruneSelectedTags,
  visibleFolders,
} from './artifacts-organization-view'
import {
  ALL_PROJECTS,
  ARTIFACT_SORTS,
  type Arrival,
  type ArtifactSort,
  arrivals,
  centerBody,
  deletionSummary,
  hasNews,
  nearQuota,
  nextFocusAfterDelete,
  type ProjectFilter,
  type ProjectOption,
  projectOptions,
  pruneSelection,
  showToolbar,
  toggleSelectAllVisible,
  toggleSelection,
  visibleArtifacts,
} from './artifacts-view'
import { ArtifactTagsPopover } from './ArtifactTagsPopover'
import { FolderBreadcrumbs } from './FolderBreadcrumbs'
import { FolderFormDialog, type FolderFormMode } from './FolderFormDialog'
import { FolderGridCard } from './FolderGridCard'
import { LegacyArtifactsBanner } from './LegacyArtifactsNotice'
import { MoveToFolderDialog, type MoveTarget } from './MoveToFolderDialog'
import { ServerStatusChip } from './ServerStatusChip'
import { ShareDialog } from './ShareDialog'
import { TagFilterPopover } from './TagFilterPopover'
import { TagPill } from './TagPill'
import { useArtifacts, useLegacyArtifacts } from './use-artifacts'

/** How long a new artifact or version stays marked as new. */
const ARRIVAL_MS = 9_000

function openConversation(conversationId: string): void {
  window.dispatchEvent(new CustomEvent('maestrly:open-conversation', { detail: { conversationId } }))
}

const message = (reason: unknown) => (reason instanceof Error ? reason.message : String(reason))

interface Notice {
  id: number
  tone: 'ok' | 'bad' | 'info'
  text: string
  action?: { label: string; run: () => void }
}

/** Short confirmations of what just happened in the center, announced to assistive technology. */
function useNotices() {
  const [notices, setNotices] = useState<Notice[]>([])
  const sequence = useRef(0)
  const dismiss = useCallback((id: number) => setNotices((list) => list.filter((notice) => notice.id !== id)), [])
  const push = useCallback(
    (notice: Omit<Notice, 'id'>) => {
      const id = ++sequence.current
      setNotices((list) => [...list.slice(-2), { ...notice, id }])
      setTimeout(() => dismiss(id), notice.action ? 6_500 : 4_200)
    },
    [dismiss]
  )
  return { notices, push, dismiss }
}

function Notices({
  notices,
  raised,
  onDismiss,
}: {
  notices: Notice[]
  raised?: boolean
  onDismiss: (id: number) => void
}) {
  return (
    <div
      role="status"
      aria-live="polite"
      className={cn(
        'pointer-events-none absolute left-1/2 z-40 grid -translate-x-1/2 justify-items-center gap-2 transition-[bottom] duration-150',
        raised ? 'bottom-[76px]' : 'bottom-6'
      )}
    >
      {notices.map((notice) => (
        <div
          key={notice.id}
          data-testid="artifacts-notice"
          className="pointer-events-auto flex min-w-[260px] max-w-[440px] items-center gap-2.5 rounded-[10px] border border-border-strong bg-[#34353a] px-3 py-2 text-[12.5px] text-foreground shadow-2xl animate-in fade-in-0 slide-in-from-bottom-1"
        >
          {notice.tone === 'bad' ? (
            <AlertTriangle className="size-3.5 shrink-0 text-destructive" aria-hidden="true" />
          ) : notice.tone === 'info' ? (
            <Info className="size-3.5 shrink-0 text-foreground/75" aria-hidden="true" />
          ) : (
            <Check className="size-3.5 shrink-0 text-status-ready" aria-hidden="true" />
          )}
          <span className="min-w-0 flex-1">{notice.text}</span>
          {notice.action && (
            <button
              type="button"
              className="rounded px-1.5 py-0.5 font-medium text-primary hover:bg-white/[0.08]"
              onClick={() => {
                onDismiss(notice.id)
                notice.action?.run()
              }}
            >
              {notice.action.label}
            </button>
          )}
        </div>
      ))}
    </div>
  )
}

/** Every artifact on the bot server: where it came from, its versions, and the owner's actions. */
export function ArtifactsCenter({
  onClose,
  onOpenSettings,
  onOpenBot,
}: {
  onClose: () => void
  onOpenSettings: () => void
  onOpenBot: (id: string) => void
}) {
  const { t } = useTranslation('ui')
  const [locale] = useLocale()
  const { items, folders, tags, canOrganize, serverStatus, loading, listed, error, refresh } = useArtifacts()
  const legacy = useLegacyArtifacts()
  const { notices, push, dismiss } = useNotices()
  const [query, setQuery] = useState('')
  const [project, setProject] = useState<ProjectFilter>(ALL_PROJECTS)
  const [sort, setSort] = useState<ArtifactSort>('updated')
  const [newsOnly, setNewsOnly] = useState(false)
  const [currentFolderId, setCurrentFolderId] = useState<string | null>(null)
  const [selectedTags, setSelectedTags] = useState<string[]>([])
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [checkedIds, setCheckedIds] = useState<ReadonlySet<string>>(new Set())
  const [selecting, setSelecting] = useState(false)
  const [opening, setOpening] = useState<ReadonlySet<string>>(new Set())
  const [confirm, setConfirm] = useState<ArtifactListItem[] | null>(null)
  const [confirmFolder, setConfirmFolder] = useState<ArtifactFolderView | null>(null)
  const [confirmTag, setConfirmTag] = useState<ArtifactTagView | null>(null)
  const [folderForm, setFolderForm] = useState<FolderFormMode | null>(null)
  const [moveRef, setMoveRef] = useState<{ kind: 'artifacts'; ids: string[] } | { kind: 'folder'; id: string } | null>(
    null
  )
  const [tagTargetIds, setTagTargetIds] = useState<string[] | null>(null)
  const [dragPayload, setDragPayload] = useState<
    { kind: 'artifacts'; ids: string[] } | { kind: 'folder'; id: string } | null
  >(null)
  const [shareId, setShareId] = useState<string | null>(null)
  const [deleting, setDeleting] = useState(false)
  const [deleteError, setDeleteError] = useState<string | null>(null)
  const [orgDeleting, setOrgDeleting] = useState(false)
  const [orgDeleteError, setOrgDeleteError] = useState<string | null>(null)
  const [serverBusy, setServerBusy] = useState(false)
  const [pendingSuggestion, setPendingSuggestion] = useState<SuggestionKey | null>(null)
  const [arrived, setArrived] = useState<ReadonlyMap<string, Arrival>>(new Map())
  const searchRef = useRef<HTMLInputElement>(null)
  const scrollRef = useRef<HTMLElement>(null)
  const previousItems = useRef<ArtifactListItem[] | null>(null)
  const previousTrailIds = useRef<string[]>([])
  const pendingTagRenameRef = useRef<{ from: string; to: string } | null>(null)
  const shown = useRef<ReadonlySet<string>>(new Set())
  const selectionAnchorRef = useRef<string | null>(null)
  const deletingRef = useRef(false)
  deletingRef.current = deleting

  const folderById = useMemo(() => new Map(folders.map((folder) => [folder.id, folder])), [folders])
  const trail = useMemo(
    () => (canOrganize ? folderBreadcrumb(folders, currentFolderId) : []),
    [canOrganize, folders, currentFolderId]
  )
  const currentFolder = currentFolderId ? (folderById.get(currentFolderId) ?? null) : null
  const browsing = useMemo(
    () => isBrowsingMode({ query, selectedTags, project, newsOnly }),
    [query, selectedTags, project, newsOnly]
  )
  const subfolders = useMemo(
    () => (canOrganize && browsing ? visibleFolders(folders, currentFolderId, locale) : []),
    [canOrganize, browsing, folders, currentFolderId, locale]
  )
  const options = useMemo(() => projectOptions(items, locale), [items, locale])
  const newsCount = useMemo(() => items.filter(hasNews).length, [items])
  const visible = useMemo(
    () =>
      visibleArtifacts(items, {
        query,
        project,
        sort,
        locale,
        newsOnly,
        keep: selectedId,
        ...(canOrganize ? { currentFolderId, folders, selectedTags } : {}),
      }),
    [items, query, project, sort, locale, newsOnly, selectedId, canOrganize, currentFolderId, folders, selectedTags]
  )
  const visibleIds = useMemo(() => visible.map((item) => item.id), [visible])
  const visibleIdSet = useMemo(() => new Set(visibleIds), [visibleIds])
  const body = centerBody({
    loading,
    server: serverStatus,
    listed,
    total: items.length,
    visible: visible.length,
    visibleFolders: subfolders.length,
    inFolder: canOrganize && currentFolderId !== null,
    filtering: !browsing,
  })
  const toolbar =
    body.kind !== 'loading' &&
    body.kind !== 'unavailable' &&
    showToolbar(items.length, query, project, newsOnly, {
      foldersCount: canOrganize ? folders.length : 0,
      tagsCount: canOrganize ? tags.length : 0,
      selectedTagsCount: selectedTags.length,
      currentFolderId: canOrganize ? currentFolderId : null,
    })
  const selected = selectedId ? items.find((item) => item.id === selectedId) : undefined
  const sharing = shareId ? items.find((item) => item.id === shareId) : undefined
  const moveTarget: MoveTarget | null = useMemo(() => {
    if (!moveRef) return null
    if (moveRef.kind === 'folder') {
      const folder = folderById.get(moveRef.id)
      return folder ? { kind: 'folder', folder } : null
    }
    const found = items.filter((item) => moveRef.ids.includes(item.id))
    return found.length > 0 ? { kind: 'artifacts', items: found } : null
  }, [moveRef, folderById, items])
  const tagTargets = useMemo(
    () => (tagTargetIds ? items.filter((item) => tagTargetIds.includes(item.id)) : null),
    [tagTargetIds, items]
  )
  const selectionMode = selecting || checkedIds.size > 0
  const selectedItems = useMemo(() => items.filter((item) => checkedIds.has(item.id)), [items, checkedIds])
  const selectedSummary = useMemo(() => deletionSummary(selectedItems), [selectedItems])
  const allVisibleSelected = visibleIds.length > 0 && visibleIds.every((id) => checkedIds.has(id))
  const hiddenSelectedCount = useMemo(
    () => selectedItems.filter((item) => !visibleIdSet.has(item.id)).length,
    [selectedItems, visibleIdSet]
  )
  const selectionBarVisible = selectionMode && (body.kind === 'grid' || body.kind === 'no-match' || body.kind === 'empty-folder')
  const filtered = !browsing || visible.length !== items.length

  // Track the active breadcrumb trail so external deletion of the open folder steps up cleanly.
  useEffect(() => {
    if (trail.length > 0) previousTrailIds.current = trail.map((f) => f.id)
    else if (currentFolderId === null) previousTrailIds.current = []
  }, [trail, currentFolderId])

  useEffect(() => {
    if (!listed || currentFolderId === null) return
    if (folderById.has(currentFolderId)) return
    const fallback = nearestSurvivingFolderId(folders, previousTrailIds.current)
    setCurrentFolderId(fallback)
    push({ tone: 'info', text: t('artifacts.folders.noticeFolderRemovedExternally') })
  }, [listed, currentFolderId, folderById, folders, push, t])

  // Tags deleted elsewhere drop out of the active tag filter automatically; active renames swap atomically on refresh.
  useEffect(() => {
    if (!listed || selectedTags.length === 0) return
    const rename = pendingTagRenameRef.current
    if (rename) {
      if (!tags.some((entry) => entry.name.toLowerCase() === rename.to.toLowerCase())) return
      pendingTagRenameRef.current = null
      setSelectedTags((current) => {
        const mapped = current.map((entry) => (entry.toLowerCase() === rename.from ? rename.to : entry))
        return pruneSelectedTags(mapped, tags)
      })
      return
    }
    const next = pruneSelectedTags(selectedTags, tags)
    if (next.length !== selectedTags.length) setSelectedTags(next)
  }, [listed, selectedTags, tags])

  // A filter for a project that no longer has artifacts falls back to all of them.
  useEffect(() => {
    if (project !== ALL_PROJECTS && !options.some((option) => option.value === project)) setProject(ALL_PROJECTS)
  }, [options, project])

  // Once everything new has been seen and no artifact is open, the filter has nothing left to show.
  useEffect(() => {
    if (newsOnly && newsCount === 0 && !selectedId) setNewsOnly(false)
  }, [newsOnly, newsCount, selectedId])

  // Artifacts removed elsewhere leave the selection automatically.
  useEffect(() => {
    setCheckedIds((current) => pruneSelection(current, items))
  }, [items])

  useEffect(() => {
    if (body.kind !== 'grid' && body.kind !== 'no-match' && body.kind !== 'empty-folder') {
      setSelecting(false)
      setCheckedIds((current) => (current.size ? new Set() : current))
      selectionAnchorRef.current = null
    }
  }, [body.kind])

  // Artifacts and versions that appear while the center is open are marked for a moment.
  useEffect(() => {
    if (!listed) return
    const previous = previousItems.current
    previousItems.current = items
    if (!previous) return
    const found = arrivals(previous, items)
    if (!found.size) return
    setArrived((current) => new Map([...current, ...found]))
    setTimeout(
      () =>
        setArrived((current) => {
          const next = new Map(current)
          for (const id of found.keys()) next.delete(id)
          return next
        }),
      ARRIVAL_MS
    )
  }, [items, listed])

  // Only cards that were not on screen animate in: typing in the search does not replay the grid.
  const entering = new Set(visible.filter((item) => !shown.current.has(item.id)).map((item) => item.id))
  useEffect(() => {
    shown.current = new Set(body.kind === 'grid' ? visible.map((item) => item.id) : [])
  })

  useEffect(() => {
    if (!toolbar) return
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== '/' || event.metaKey || event.ctrlKey || event.altKey) return
      const target = event.target as HTMLElement | null
      if (target?.closest('input, textarea, select, [contenteditable="true"], [role="dialog"], [role="menu"]')) return
      event.preventDefault()
      searchRef.current?.focus()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [toolbar])

  const projectLabel = useCallback(
    (option: Pick<ProjectOption, 'kind' | 'name'>) =>
      option.kind === 'all'
        ? t('artifacts.filter.allProjects')
        : option.kind === 'standalone'
          ? t('artifacts.filter.standalone')
          : (option.name ?? t('artifacts.filter.removedProject')),
    [t]
  )
  const itemProject = (item: ArtifactListItem) =>
    item.project ? (item.project.name ?? t('artifacts.filter.removedProject')) : t('artifacts.card.standalone')
  // With artifacts on more than one bot server, each card says which one it is on.
  const severalServers = new Set(items.flatMap((item) => (item.server ? [item.server.id] : []))).size > 1
  const cardLabel = (item: ArtifactListItem) =>
    [severalServers ? item.server?.name : null, project === ALL_PROJECTS ? itemProject(item) : null]
      .filter(Boolean)
      .join(' · ') || null

  const isOpening = (id: string, version?: number) => opening.has(`${id}:${version ?? 'current'}`)
  const open = async (item: ArtifactListItem, version?: number) => {
    const key = `${item.id}:${version ?? 'current'}`
    if (opening.has(key)) return
    setOpening((current) => new Set(current).add(key))
    try {
      await window.api.artifacts.openExternal(item.id, version)
      push({
        tone: 'ok',
        text:
          version && version !== item.currentVersion
            ? t('artifacts.notice.openedVersion', { title: item.title, version })
            : t('artifacts.notice.opened', { title: item.title }),
      })
    } catch (reason) {
      push({
        tone: 'bad',
        text: t('artifacts.notice.openFailed', { title: item.title, message: message(reason) }),
        action: { label: t('artifacts.unavailable.retry'), run: () => void open(item, version) },
      })
    } finally {
      setOpening((current) => {
        const next = new Set(current)
        next.delete(key)
        return next
      })
    }
  }

  const select = (id: string) => {
    setSelectedId((current) => (current === id ? null : id))
    setArrived((current) => {
      if (!current.has(id)) return current
      const next = new Map(current)
      next.delete(id)
      return next
    })
  }
  const closeSheet = () => {
    const id = selectedId
    setSelectedId(null)
    if (!id) return
    requestAnimationFrame(() =>
      document
        .querySelector<HTMLElement>(`[data-artifact-id="${CSS.escape(id)}"] [data-testid="artifact-card-select"]`)
        ?.focus({ preventScroll: true })
    )
  }

  const enterSelection = useCallback(() => {
    setSelectedId(null)
    setSelecting(true)
  }, [])
  const exitSelection = useCallback(() => {
    setSelecting(false)
    setCheckedIds(new Set())
    selectionAnchorRef.current = null
  }, [])
  const toggleCheck = useCallback(
    (id: string, range = false) => {
      setSelectedId(null)
      setCheckedIds((current) => {
        const result = toggleSelection(current, id, {
          visibleIds,
          anchorId: selectionAnchorRef.current,
          range,
        })
        selectionAnchorRef.current = result.selected.size > 0 ? result.anchorId : null
        return result.selected
      })
    },
    [visibleIds]
  )
  const toggleSelectAll = useCallback(() => {
    setCheckedIds((current) => toggleSelectAllVisible(current, visibleIds))
  }, [visibleIds])

  const askDelete = useCallback((targets: ArtifactListItem[]) => {
    if (targets.length === 0) return
    setDeleteError(null)
    setConfirm(targets)
  }, [])
  const cancelDelete = useCallback(() => {
    if (!deletingRef.current) setConfirm(null)
  }, [])

  useEffect(() => {
    if (!selectionMode || confirm || shareId || selected || folderForm || moveRef || tagTargetIds || confirmFolder || confirmTag)
      return
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return
      const target = event.target as HTMLElement | null
      if (target?.closest('input, textarea, select, [contenteditable="true"], [role="dialog"], [role="menu"]')) return
      if (event.key === 'Escape') {
        event.preventDefault()
        exitSelection()
      } else if ((event.metaKey || event.ctrlKey) && !event.altKey && event.key.toLowerCase() === 'a') {
        if (visibleIds.length === 0) return
        event.preventDefault()
        setCheckedIds((current) => {
          const next = new Set(current)
          for (const id of visibleIds) next.add(id)
          return next
        })
      } else if ((event.key === 'Delete' || event.key === 'Backspace') && selectedItems.length > 0) {
        event.preventDefault()
        askDelete(selectedItems)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [
    selectionMode,
    confirm,
    shareId,
    selected,
    folderForm,
    moveRef,
    tagTargetIds,
    confirmFolder,
    confirmTag,
    visibleIds,
    selectedItems,
    exitSelection,
    askDelete,
  ])

  const remove = async (targets: ArtifactListItem[]) => {
    if (targets.length === 0) return
    const savedScrollTop = scrollRef.current?.scrollTop ?? 0
    const visibleBefore = visible.map((item) => item.id)
    const targetIds = targets.map((item) => item.id)
    const anchor = targets.length === 1 ? targets[0]!.id : (selectionAnchorRef.current ?? targetIds.at(-1) ?? null)

    setDeleting(true)
    setDeleteError(null)
    try {
      let deletedIds: string[]
      let failed: Array<{ id: string; message: string }> = []
      let freedBytes = 0

      if (targets.length === 1) {
        const single = targets[0]!
        const result = await window.api.artifacts.remove(single.id)
        deletedIds = [single.id]
        freedBytes = result.freedBytes
      } else {
        const allDeleted: string[] = []
        const allFailed: Array<{ id: string; message: string }> = []
        for (let start = 0; start < targetIds.length; start += MAX_ARTIFACT_BATCH_DELETE) {
          const chunk = targetIds.slice(start, start + MAX_ARTIFACT_BATCH_DELETE)
          const result = await window.api.artifacts.removeMany(chunk)
          allDeleted.push(...result.deleted)
          allFailed.push(...result.failed)
          freedBytes += result.freedBytes
        }
        deletedIds = allDeleted
        failed = allFailed
      }

      if (failed.length > 0 && deletedIds.length === 0) {
        setDeleteError(t('artifacts.delete.failed', { message: failed[0]!.message }))
        return
      }

      const failedSet = new Set(failed.map((entry) => entry.id))
      const removedSet = new Set(targetIds.filter((id) => !failedSet.has(id)))

      // Refresh before closing the dialog so deleted cards leave the DOM before focus restoration runs.
      await refresh()

      setConfirm(null)
      if (selectedId && removedSet.has(selectedId)) setSelectedId(null)
      if (failed.length > 0) {
        setCheckedIds(new Set(failed.map((entry) => entry.id)))
        setSelecting(true)
        push({
          tone: 'bad',
          text: t('artifacts.notice.deletedPartial', { deleted: deletedIds.length, failed: failed.length }),
        })
      } else {
        setCheckedIds((current) => {
          const next = new Set([...current].filter((id) => !removedSet.has(id)))
          return next.size === current.size ? current : next
        })
        setSelecting(false)
        selectionAnchorRef.current = null
        if (targets.length === 1) {
          const single = targets[0]!
          push({
            tone: 'ok',
            text:
              freedBytes > 0
                ? t('artifacts.notice.deletedFreed', { title: single.title, size: formatBytes(freedBytes) })
                : t('artifacts.notice.deleted', { title: single.title }),
          })
        } else if (deletedIds.length > 0) {
          push({
            tone: 'ok',
            text:
              freedBytes > 0
                ? t('artifacts.notice.deletedManyFreed', { count: deletedIds.length, size: formatBytes(freedBytes) })
                : t('artifacts.notice.deletedMany', { count: deletedIds.length }),
          })
        }
      }

      const focusId = nextFocusAfterDelete(visibleBefore, removedSet, anchor)
      requestAnimationFrame(() => {
        const scroller = scrollRef.current
        if (scroller && focusId !== null) {
          const maxTop = Math.max(0, scroller.scrollHeight - scroller.clientHeight)
          scroller.scrollTop = Math.min(savedScrollTop, maxTop)
        }
        const focusTarget = focusId
          ? document.querySelector<HTMLElement>(
              `[data-artifact-id="${CSS.escape(focusId)}"] [data-testid="artifact-card-select"]`
            )
          : document.querySelector<HTMLElement>('[data-testid="artifact-suggestion"]')
        focusTarget?.focus({ preventScroll: true })
      })
    } catch (reason) {
      setDeleteError(t('artifacts.delete.failed', { message: message(reason) }))
    } finally {
      setDeleting(false)
    }
  }

  const runServer = async (action: () => Promise<unknown>) => {
    setServerBusy(true)
    try {
      await action()
      await refresh()
    } catch (reason) {
      push({ tone: 'bad', text: t('artifacts.error', { message: message(reason) }) })
    } finally {
      setServerBusy(false)
    }
  }
  const enableHosting = () => runServer(() => window.api.artifacts.setServerHost({ enabled: true }))
  const retryServer = () => runServer(async () => {})

  const suggest = (key: SuggestionKey) => {
    setPendingSuggestion(key)
    // The app creates the conversation with Maestrly tools on, puts the request in its composer, and opens it.
    window.dispatchEvent(
      new CustomEvent('maestrly:new-chat-with-prompt', {
        detail: {
          prompt: t(`artifacts.empty.suggestions.${key}.prompt`),
          appTools: true,
          settle: () => setPendingSuggestion(null),
        },
      })
    )
  }

  const showLargest = () => {
    setSort('size')
    setProject(ALL_PROJECTS)
    setNewsOnly(false)
    setSelectedTags([])
    setQuery('')
    setCurrentFolderId(null)
    scrollRef.current?.scrollTo({ top: 0 })
    requestAnimationFrame(() => document.querySelector<HTMLElement>('[data-testid="artifact-card-select"]')?.focus())
  }
  const clearFilters = () => {
    setQuery('')
    setProject(ALL_PROJECTS)
    setNewsOnly(false)
    setSelectedTags([])
    searchRef.current?.focus()
  }

  const toggleTagFilter = useCallback((name: string) => {
    const lower = name.toLowerCase()
    setSelectedTags((current) =>
      current.some((entry) => entry.toLowerCase() === lower)
        ? current.filter((entry) => entry.toLowerCase() !== lower)
        : [...current, name]
    )
  }, [])

  const submitFolderForm = async (name: string) => {
    if (!folderForm) return
    if (folderForm.kind === 'create') {
      const created = await window.api.artifacts.createFolder({ name, parentId: folderForm.parentId })
      await refresh()
      push({ tone: 'ok', text: t('artifacts.folders.noticeCreated', { name: created.name }) })
    } else {
      const renamed = await window.api.artifacts.renameFolder(folderForm.id, name)
      await refresh()
      push({ tone: 'ok', text: t('artifacts.folders.noticeRenamed', { name: renamed.name }) })
    }
  }

  const moveArtifactsTo = async (ids: string[], targetFolderId: string | null) => {
    try {
      const res = await window.api.artifacts.setFolder(ids, targetFolderId)
      await refresh()
      if (res.updated.length > 0) {
        const dest = targetFolderId ? folderById.get(targetFolderId)?.name : null
        push({
          tone: 'ok',
          text: dest
            ? t('artifacts.folders.noticeArtifactsMoved', { count: res.updated.length, target: dest })
            : t('artifacts.folders.noticeArtifactsUnfiled', { count: res.updated.length }),
        })
      }
    } catch (reason) {
      push({ tone: 'bad', text: t('artifacts.folders.failed', { message: message(reason) }) })
      throw reason
    }
  }

  const moveFolderTo = async (folderId: string, targetParentId: string | null) => {
    try {
      const moved = await window.api.artifacts.moveFolder(folderId, targetParentId)
      await refresh()
      push({ tone: 'ok', text: t('artifacts.folders.noticeMoved', { name: moved.name }) })
    } catch (reason) {
      push({ tone: 'bad', text: t('artifacts.folders.failed', { message: message(reason) }) })
      throw reason
    }
  }

  const confirmDeleteFolder = async () => {
    if (!confirmFolder) return
    setOrgDeleting(true)
    setOrgDeleteError(null)
    try {
      const res = await window.api.artifacts.deleteFolder(confirmFolder.id)
      const deletingCurrent =
        currentFolderId !== null && folderDescendantIds(folders, confirmFolder.id).has(currentFolderId)
      if (deletingCurrent) setCurrentFolderId(confirmFolder.parentId)
      await refresh()
      const name = confirmFolder.name
      setConfirmFolder(null)
      push({
        tone: 'ok',
        text:
          res.movedArtifacts > 0
            ? t('artifacts.folders.noticeDeletedMoved', { name, count: res.movedArtifacts })
            : t('artifacts.folders.noticeDeleted', { name }),
      })
    } catch (reason) {
      setOrgDeleteError(t('artifacts.folders.failed', { message: message(reason) }))
    } finally {
      setOrgDeleting(false)
    }
  }

  const createTag = async (name: string, color: ArtifactTagColor) => {
    const created = await window.api.artifacts.createTag({ name, color })
    await refresh()
    push({ tone: 'ok', text: t('artifacts.tags.noticeCreated', { name: created.name }) })
  }

  const updateTag = async (id: string, patch: { name?: string; color?: ArtifactTagColor }) => {
    const before = tags.find((entry) => entry.id === id)
    const renaming = Boolean(before && patch.name && before.name.toLowerCase() !== patch.name.trim().toLowerCase())
    if (renaming && before && patch.name) {
      pendingTagRenameRef.current = { from: before.name.toLowerCase(), to: patch.name.trim() }
    }
    try {
      const updated = await window.api.artifacts.updateTag(id, patch)
      if (renaming && before) {
        pendingTagRenameRef.current = { from: before.name.toLowerCase(), to: updated.name }
      }
      await refresh()
      push({ tone: 'ok', text: t('artifacts.tags.noticeUpdated', { name: updated.name }) })
    } catch (reason) {
      pendingTagRenameRef.current = null
      throw reason
    }
  }

  const confirmDeleteTag = async () => {
    if (!confirmTag) return
    setOrgDeleting(true)
    setOrgDeleteError(null)
    try {
      await window.api.artifacts.deleteTag(confirmTag.id)
      await refresh()
      const name = confirmTag.name
      setConfirmTag(null)
      push({ tone: 'ok', text: t('artifacts.tags.noticeDeleted', { name }) })
    } catch (reason) {
      setOrgDeleteError(t('artifacts.tags.failed', { message: message(reason) }))
    } finally {
      setOrgDeleting(false)
    }
  }

  const canDropOnFolder = (targetFolderId: string | null): boolean => {
    if (!dragPayload || !canOrganize) return false
    return dragPayload.kind === 'folder'
      ? canDropFolder(folders, dragPayload.id, targetFolderId)
      : canDropArtifacts(items, folders, dragPayload.ids, targetFolderId)
  }

  const handleDropOnFolder = (targetFolderId: string | null) => {
    if (!dragPayload || !canDropOnFolder(targetFolderId)) return
    const payload = dragPayload
    setDragPayload(null)
    if (payload.kind === 'folder') void moveFolderTo(payload.id, targetFolderId).catch(() => {})
    else void moveArtifactsTo(payload.ids, targetFolderId).catch(() => {})
  }

  const tagColorFor = (name: string): ArtifactTagColor =>
    tags.find((entry) => entry.name.toLowerCase() === name.toLowerCase())?.color ?? 'slate'

  const trimmed = query.trim()
  const currentProject = options.find((option) => option.value === project)
  const noMatchTitle = trimmed
    ? project !== ALL_PROJECTS && currentProject
      ? t('artifacts.noMatch.queryIn', { query: trimmed, project: projectLabel(currentProject) })
      : t('artifacts.noMatch.query', { query: trimmed })
    : selectedTags.length > 0
      ? t('artifacts.noMatch.query', { query: selectedTags.join(', ') })
      : newsOnly && project === ALL_PROJECTS
        ? t('artifacts.noMatch.news')
        : t('artifacts.noMatch.project', { project: currentProject ? projectLabel(currentProject) : '' })

  return (
    <div className="relative flex h-full flex-col" data-testid="artifacts-center">
      <header className="drag flex h-10 shrink-0 items-center gap-2 hairline-b pl-[var(--view-header-inset)] pr-3">
        <AppWindow className="size-4 text-muted-foreground" />
        <span className="truncate text-[13px] font-medium text-foreground/90">{t('artifacts.title')}</span>
        <Button
          variant="ghost"
          size="icon"
          className="no-drag ml-auto size-7"
          onClick={onClose}
          title={t('common.close')}
        >
          <X className="size-4" />
        </Button>
      </header>
      <section ref={scrollRef} className="min-h-0 flex-1 overflow-y-auto [scrollbar-gutter:stable]">
        <div className={cn('mx-auto max-w-[1080px] px-8 pt-7', selectionBarVisible ? 'pb-24' : 'pb-16')}>
          <header className="mb-[22px] flex items-start justify-between gap-6 max-sm:flex-col max-sm:gap-3">
            <div className="min-w-0">
              <h1 className="mb-1.5 text-2xl font-semibold tracking-tight text-foreground">{t('artifacts.title')}</h1>
              <p className="max-w-[58ch] text-[13.5px] text-muted-foreground">{t('artifacts.description')}</p>
            </div>
            {!loading && <ServerStatusChip status={serverStatus} onOpenSettings={onOpenSettings} />}
          </header>

          <LegacyArtifactsBanner count={legacy.items.length} onOpenSettings={onOpenSettings} />

          {body.kind === 'grid' || body.kind === 'no-match'
            ? nearQuota(serverStatus) &&
              serverStatus?.state === 'ready' && (
                <div
                  role="status"
                  data-testid="artifacts-quota"
                  className="mb-[18px] flex flex-wrap items-start gap-3 rounded-[10px] border border-artifact-warn/30 bg-artifact-warn/[0.08] px-3.5 py-3"
                >
                  <HardDrive className="mt-px size-4 shrink-0 text-artifact-warn" aria-hidden="true" />
                  <div className="min-w-0 flex-1">
                    <b className="block font-semibold text-foreground">{t('artifacts.quota.title')}</b>
                    <span className="text-[12.5px] text-foreground/75">
                      {t('artifacts.quota.text', {
                        used: formatBytes(serverStatus.storageBytes),
                        total: formatBytes(serverStatus.quotaBytes),
                      })}
                    </span>
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    <Button size="sm" variant="outline" onClick={showLargest}>
                      {t('artifacts.quota.largest')}
                    </Button>
                    <Button size="sm" variant="ghost" onClick={onOpenSettings}>
                      {t('artifacts.quota.raise')}
                    </Button>
                  </div>
                </div>
              )
            : null}

          {canOrganize && body.kind !== 'loading' && body.kind !== 'unavailable' && (
            <FolderBreadcrumbs
              trail={trail}
              canCreate
              canDropOn={canDropOnFolder}
              onNavigate={(folderId) => setCurrentFolderId(folderId)}
              onDropOn={handleDropOnFolder}
              onCreateFolder={() =>
                setFolderForm({
                  kind: 'create',
                  parentId: currentFolderId,
                  parentName: currentFolder?.name,
                })
              }
            />
          )}

          {toolbar && (
            <div className="mb-4 flex flex-wrap items-center gap-2" data-testid="artifacts-toolbar">
              <label className="flex h-8 min-w-[220px] flex-[1_1_240px] items-center gap-2 rounded-md border border-border-strong bg-black/[0.18] pl-2.5 pr-2 text-muted-foreground focus-within:border-ring">
                <Search className="size-4 shrink-0" aria-hidden="true" />
                <input
                  ref={searchRef}
                  type="search"
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === 'Escape' && query) {
                      event.stopPropagation()
                      setQuery('')
                    }
                  }}
                  placeholder={
                    currentFolder
                      ? t('artifacts.folders.searchInFolder', { folder: currentFolder.name })
                      : t('artifacts.search')
                  }
                  aria-label={t('artifacts.searchLabel')}
                  className="min-w-0 flex-1 bg-transparent text-[13px] text-foreground outline-none placeholder:text-muted-foreground [&::-webkit-search-cancel-button]:hidden"
                />
                <kbd
                  className="rounded border border-border-strong px-1.5 font-mono text-[10.5px] leading-4"
                  aria-hidden="true"
                >
                  /
                </kbd>
              </label>
              {canOrganize && (
                <TagFilterPopover
                  tags={tags}
                  selectedTags={selectedTags}
                  severalServers={severalServers}
                  onToggleTag={toggleTagFilter}
                  onCreateTag={createTag}
                  onUpdateTag={updateTag}
                  onRequestDeleteTag={(tag) => {
                    setOrgDeleteError(null)
                    setConfirmTag(tag)
                  }}
                />
              )}
              <Select value={project} onValueChange={setProject}>
                <SelectTrigger
                  className="h-8 w-auto max-w-[240px] border-border-strong bg-black/[0.18] text-[12.5px]"
                  aria-label={t('artifacts.filter.project')}
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {options.map((option) => (
                    <SelectItem key={option.value} value={option.value}>
                      {projectLabel(option)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              {(newsCount > 0 || newsOnly) && (
                <button
                  type="button"
                  data-testid="artifacts-filter-news"
                  aria-pressed={newsOnly}
                  onClick={() => setNewsOnly((current) => !current)}
                  className={cn(
                    'flex h-8 items-center gap-1.5 rounded-md border px-2.5 text-[12.5px] transition-colors',
                    newsOnly
                      ? 'border-primary/60 bg-primary/[0.14] text-foreground'
                      : 'border-border-strong bg-black/[0.18] text-foreground/85 hover:text-foreground'
                  )}
                >
                  <span className="size-1.5 rounded-full bg-primary" aria-hidden="true" />
                  {t('artifacts.filter.news')}
                  {newsCount > 0 && (
                    <span className="rounded-full bg-primary px-1.5 text-[11px] font-semibold leading-4 text-primary-foreground">
                      {newsCount}
                    </span>
                  )}
                </button>
              )}
              <Select value={sort} onValueChange={(value) => setSort(value as ArtifactSort)}>
                <SelectTrigger
                  className="h-8 w-auto border-border-strong bg-black/[0.18] text-[12.5px]"
                  aria-label={t('artifacts.filter.sort')}
                >
                  <span className="text-muted-foreground">{t('artifacts.filter.sortPrefix')}</span>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent align="end">
                  {ARTIFACT_SORTS.map((value) => (
                    <SelectItem key={value} value={value}>
                      {t(`artifacts.filter.sorts.${value}`)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              {(body.kind === 'grid' || body.kind === 'no-match') && (
                <button
                  type="button"
                  data-testid="artifacts-select-mode"
                  aria-pressed={selectionMode}
                  onClick={selectionMode ? exitSelection : enterSelection}
                  className={cn(
                    'flex h-8 items-center gap-1.5 rounded-md border px-2.5 text-[12.5px] transition-colors',
                    selectionMode
                      ? 'border-primary/60 bg-primary/[0.14] text-foreground'
                      : 'border-border-strong bg-black/[0.18] text-foreground/85 hover:text-foreground'
                  )}
                >
                  <ListChecks className="size-3.5" aria-hidden="true" />
                  {selectionMode ? t('artifacts.select.done') : t('artifacts.select.start')}
                </button>
              )}
              <span className="ml-auto text-xs text-muted-foreground max-sm:ml-0 max-sm:w-full" aria-live="polite">
                {visible.length === items.length
                  ? t('artifacts.count', { count: items.length })
                  : t('artifacts.countFiltered', {
                      shown: visible.length,
                      total: t('artifacts.count', { count: items.length }),
                    })}
              </span>
            </div>
          )}

          {canOrganize && selectedTags.length > 0 && (
            <div className="mb-4 flex flex-wrap items-center gap-1.5" data-testid="artifacts-active-tags">
              {selectedTags.map((tagName) => (
                <TagPill
                  key={tagName}
                  name={tagName}
                  color={tagColorFor(tagName)}
                  size="sm"
                  active
                  removeLabel={t('artifacts.tags.removeTag', { name: tagName })}
                  onRemove={() => toggleTagFilter(tagName)}
                />
              ))}
              <button
                type="button"
                data-testid="artifacts-clear-tag-filters"
                onClick={() => setSelectedTags([])}
                className="ml-1 text-xs text-muted-foreground hover:text-foreground hover:underline"
              >
                {t('artifacts.tags.clearFilters')}
              </button>
            </div>
          )}

          {error && serverStatus?.state === 'ready' && (
            <p role="alert" className="mb-4 text-xs text-destructive">
              {t('artifacts.error', { message: error })}
            </p>
          )}

          {body.kind === 'loading' && <LoadingGrid />}
          {body.kind === 'unavailable' && (
            <UnavailableState
              reason={body.reason}
              busy={serverBusy}
              onEnable={() => void enableHosting()}
              onRetry={() => void retryServer()}
              onOpenSettings={onOpenSettings}
            />
          )}
          {body.kind === 'empty' && <EmptyState pending={pendingSuggestion} onSuggest={suggest} />}
          {body.kind === 'empty-folder' && (
            <EmptyFolderState
              parentLabel={
                trail.length >= 2 ? trail[trail.length - 2]!.name : t('artifacts.folders.root')
              }
              onBack={() => setCurrentFolderId(currentFolder?.parentId ?? null)}
              onCreateSubfolder={() =>
                setFolderForm({
                  kind: 'create',
                  parentId: currentFolderId,
                  parentName: currentFolder?.name,
                })
              }
            />
          )}
          {body.kind === 'no-match' && <NoMatchState title={noMatchTitle} onClear={clearFilters} />}
          {body.kind === 'grid' && (
            <div className="grid gap-5">
              {subfolders.length > 0 && (
                <section aria-label={t('artifacts.folders.sectionTitle')}>
                  <ul
                    data-testid="artifacts-folders-grid"
                    className="grid grid-cols-[repeat(auto-fill,minmax(220px,1fr))] gap-2.5"
                  >
                    {subfolders.map((folder) => (
                      <FolderGridCard
                        key={folder.id}
                        folder={folder}
                        showServer={severalServers}
                        canDrop={canDropOnFolder(folder.id)}
                        onOpen={() => setCurrentFolderId(folder.id)}
                        onNewSubfolder={() =>
                          setFolderForm({ kind: 'create', parentId: folder.id, parentName: folder.name })
                        }
                        onRename={() =>
                          setFolderForm({ kind: 'rename', id: folder.id, currentName: folder.name })
                        }
                        onMove={() => setMoveRef({ kind: 'folder', id: folder.id })}
                        onDelete={() => {
                          setOrgDeleteError(null)
                          setConfirmFolder(folder)
                        }}
                        onDragStart={() => setDragPayload({ kind: 'folder', id: folder.id })}
                        onDragEnd={() => setDragPayload(null)}
                        onDrop={() => handleDropOnFolder(folder.id)}
                      />
                    ))}
                  </ul>
                </section>
              )}
              {visible.length > 0 && (
                <ul className="artifact-grid" aria-label={t('artifacts.title')} data-testid="artifacts-grid">
                  {visible.map((item) => {
                    const itemFolder = item.folderId ? folderById.get(item.folderId) : undefined
                    return (
                      <ArtifactGridCard
                        key={item.id}
                        item={item}
                        projectLabel={cardLabel(item)}
                        folderPath={!browsing && itemFolder ? itemFolder.path : null}
                        canOrganize={canOrganize}
                        showSize={sort === 'size'}
                        arrival={arrived.get(item.id)}
                        entering={entering.has(item.id)}
                        selected={selectedId === item.id}
                        checked={checkedIds.has(item.id)}
                        selectionMode={selectionMode}
                        opening={isOpening(item.id)}
                        onSelect={() => select(item.id)}
                        onToggleCheck={(range) => toggleCheck(item.id, range)}
                        onOpen={() => void open(item)}
                        onShare={() => setShareId(item.id)}
                        onMove={() => setMoveRef({ kind: 'artifacts', ids: [item.id] })}
                        onEditTags={() => setTagTargetIds([item.id])}
                        onClickTag={toggleTagFilter}
                        onClickFolder={
                          itemFolder
                            ? () => {
                                setCurrentFolderId(itemFolder.id)
                                setQuery('')
                                setSelectedTags([])
                              }
                            : undefined
                        }
                        onDragStart={() => {
                          const ids = checkedIds.has(item.id) ? [...checkedIds] : [item.id]
                          setDragPayload({ kind: 'artifacts', ids })
                        }}
                        onDragEnd={() => setDragPayload(null)}
                        onDelete={() => askDelete([item])}
                        onGoToConversation={() => item.conversation && openConversation(item.conversation.id)}
                      />
                    )
                  })}
                </ul>
              )}
            </div>
          )}
        </div>
      </section>

      {selectionBarVisible && (
        <div
          role="region"
          aria-label={t('artifacts.select.barLabel')}
          data-testid="artifacts-selection-bar"
          className="absolute bottom-5 left-1/2 z-30 flex max-w-[calc(100%-32px)] -translate-x-1/2 flex-wrap items-center justify-center gap-2 rounded-xl border border-border-strong bg-[#26262a]/95 py-1.5 pl-3.5 pr-2 text-[12.5px] text-foreground shadow-2xl backdrop-blur-md animate-in fade-in-0 slide-in-from-bottom-2"
        >
          {selectedItems.length > 0 ? (
            <div className="flex items-center gap-2">
              <span className="font-medium tabular-nums" data-testid="artifacts-selection-count">
                {t('artifacts.select.count', { count: selectedItems.length })}
              </span>
              <span className="font-mono text-[11.5px] tabular-nums text-muted-foreground">
                {formatBytes(selectedSummary.totalBytes)}
              </span>
              {hiddenSelectedCount > 0 && (
                <span className="text-xs text-muted-foreground">
                  · {t('artifacts.select.hidden', { count: hiddenSelectedCount })}
                </span>
              )}
            </div>
          ) : (
            <span className="text-muted-foreground">{t('artifacts.select.hint')}</span>
          )}
          <span className="h-4 w-px bg-border-strong max-sm:hidden" aria-hidden="true" />
          <div className="flex items-center gap-1.5">
            {visibleIds.length > 0 && (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                data-testid="artifacts-select-all"
                className="h-7 px-2.5 text-xs"
                onClick={toggleSelectAll}
              >
                {allVisibleSelected
                  ? filtered
                    ? t('artifacts.select.deselectVisible')
                    : t('artifacts.select.deselectAll')
                  : filtered
                    ? t('artifacts.select.selectVisible', { count: visibleIds.length })
                    : t('artifacts.select.selectAll', { count: visibleIds.length })}
              </Button>
            )}
            {canOrganize && (
              <>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  data-testid="artifacts-move-selected"
                  className="h-7 gap-1.5 border-border-strong px-2.5 text-xs"
                  disabled={selectedItems.length === 0 || deleting}
                  onClick={() => setMoveRef({ kind: 'artifacts', ids: selectedItems.map((entry) => entry.id) })}
                >
                  <FolderInput className="size-3.5" aria-hidden="true" />
                  {t('artifacts.select.move')}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  data-testid="artifacts-tags-selected"
                  className="h-7 gap-1.5 border-border-strong px-2.5 text-xs"
                  disabled={selectedItems.length === 0 || deleting}
                  onClick={() => setTagTargetIds(selectedItems.map((entry) => entry.id))}
                >
                  <Tag className="size-3.5" aria-hidden="true" />
                  {t('artifacts.select.tags')}
                </Button>
              </>
            )}
            <Button
              type="button"
              size="sm"
              variant="destructive"
              data-testid="artifacts-delete-selected"
              className="h-7 gap-1.5 px-2.5 text-xs"
              disabled={selectedItems.length === 0 || deleting}
              onClick={() => askDelete(selectedItems)}
            >
              <Trash2 className="size-3.5" aria-hidden="true" />
              {t('artifacts.select.delete')}
            </Button>
            <Button
              type="button"
              size="icon"
              variant="ghost"
              data-testid="artifacts-select-cancel"
              className="size-7 text-muted-foreground hover:text-foreground"
              aria-label={t('artifacts.select.cancel')}
              title={t('artifacts.select.cancel')}
              onClick={exitSelection}
            >
              <X className="size-3.5" aria-hidden="true" />
            </Button>
          </div>
        </div>
      )}

      {selected && (body.kind === 'grid' || body.kind === 'empty-folder' || body.kind === 'no-match') && (
        <ArtifactDetailSheet
          item={selected}
          projectName={itemProject(selected)}
          folderPath={selected.folderId ? (folderById.get(selected.folderId)?.path ?? null) : null}
          canOrganize={canOrganize}
          isOpening={(version) => isOpening(selected.id, version)}
          onOpenBot={onOpenBot}
          onOpen={(version) => void open(selected, version)}
          onGoToConversation={() => selected.conversation && openConversation(selected.conversation.id)}
          onShare={() => setShareId(selected.id)}
          onMove={() => setMoveRef({ kind: 'artifacts', ids: [selected.id] })}
          onUnfile={() => void moveArtifactsTo([selected.id], null).catch(() => {})}
          onEditTags={() => setTagTargetIds([selected.id])}
          onRemoveTag={(tagId) =>
            void window.api.artifacts
              .setTags([selected.id], { remove: [tagId], by: 'id' })
              .then(() => refresh())
              .catch((reason) => push({ tone: 'bad', text: t('artifacts.tags.failed', { message: message(reason) }) }))
          }
          onDelete={() => askDelete([selected])}
          onClose={closeSheet}
          onError={(text) => push({ tone: 'bad', text: t('artifacts.error', { message: text }) })}
          onNotice={(text) => push({ tone: 'ok', text })}
        />
      )}

      {sharing && <ShareDialog item={sharing} onClose={() => setShareId(null)} onOpenSettings={onOpenSettings} />}

      <FolderFormDialog mode={folderForm} onClose={() => setFolderForm(null)} onSubmit={submitFolderForm} />

      <MoveToFolderDialog
        target={moveTarget}
        allItems={items}
        folders={folders}
        severalServers={severalServers}
        onClose={() => setMoveRef(null)}
        onMove={async (targetFolderId) => {
          if (!moveTarget) return
          if (moveTarget.kind === 'folder') await moveFolderTo(moveTarget.folder.id, targetFolderId)
          else await moveArtifactsTo(moveTarget.items.map((entry) => entry.id), targetFolderId)
        }}
        onCreateFolder={async (name, parentId) => {
          const created = await window.api.artifacts.createFolder({ name, parentId })
          await refresh()
          return created
        }}
      />

      <ArtifactTagsPopover
        targets={tagTargets}
        tags={tags}
        onClose={() => setTagTargetIds(null)}
        onToggleTag={async (tag, apply) => {
          if (!tagTargets || tagTargets.length === 0) return
          const ids = tagTargets.map((entry) => entry.id)
          await window.api.artifacts.setTags(ids, apply ? { add: [tag.id], by: 'id' } : { remove: [tag.id], by: 'id' })
          await refresh()
        }}
        onCreateAndApplyTag={async (name, color) => {
          if (!tagTargets || tagTargets.length === 0) return
          const created = await window.api.artifacts.createTag({ name, color })
          await window.api.artifacts.setTags(
            tagTargets.map((entry) => entry.id),
            { add: [created.id], by: 'id' }
          )
          await refresh()
          push({ tone: 'ok', text: t('artifacts.tags.noticeCreated', { name: created.name }) })
        }}
      />

      {confirmFolder &&
        (() => {
          const parentName = confirmFolder.parentId ? folderById.get(confirmFolder.parentId)?.name : null
          const descendantCount = folderDescendantIds(folders, confirmFolder.id).size - 1
          const baseMessage =
            confirmFolder.totalArtifactCount === 0
              ? t('artifacts.folders.deleteMessageEmpty')
              : parentName
                ? t('artifacts.folders.deleteMessageParent', {
                    count: confirmFolder.totalArtifactCount,
                    parent: parentName,
                  })
                : t('artifacts.folders.deleteMessageRoot', { count: confirmFolder.totalArtifactCount })
          const warning =
            descendantCount > 0 ? t('artifacts.folders.deleteSubfoldersNote', { count: descendantCount }) : null
          return (
            <ConfirmDialog
              title={t('artifacts.folders.deleteTitle', { name: confirmFolder.name })}
              message={baseMessage}
              warning={warning}
              confirmLabel={orgDeleting ? t('artifacts.delete.busy') : t('artifacts.folders.deleteConfirm')}
              destructive
              busy={orgDeleting}
              error={orgDeleteError}
              onCancel={() => !orgDeleting && setConfirmFolder(null)}
              onConfirm={() => void confirmDeleteFolder()}
            />
          )
        })()}

      {confirmTag && (
        <ConfirmDialog
          title={t('artifacts.tags.deleteTitle', { name: confirmTag.name })}
          message={t('artifacts.tags.deleteMessage', { count: confirmTag.artifactCount })}
          confirmLabel={orgDeleting ? t('artifacts.delete.busy') : t('artifacts.tags.deleteConfirm')}
          destructive
          busy={orgDeleting}
          error={orgDeleteError}
          onCancel={() => !orgDeleting && setConfirmTag(null)}
          onConfirm={() => void confirmDeleteTag()}
        />
      )}

      <Notices notices={notices} raised={selectionBarVisible} onDismiss={dismiss} />

      {confirm &&
        confirm.length > 0 &&
        (() => {
          const single = confirm.length === 1 ? confirm[0]! : null
          const summary = single ? null : deletionSummary(confirm)
          const warning =
            summary && summary.shared.length > 0
              ? summary.shared.length === 1
                ? t('artifacts.delete.sharedWarningOne', { title: summary.shared[0]!.title })
                : t('artifacts.delete.sharedWarningMany', { count: summary.shared.length })
              : null
          return (
            <ConfirmDialog
              title={
                single
                  ? t('artifacts.delete.title', { title: single.title })
                  : t('artifacts.delete.manyTitle', { count: confirm.length })
              }
              message={
                single
                  ? t('artifacts.delete.message', { count: single.versionCount })
                  : t('artifacts.delete.manyMessage', { count: summary!.totalVersions })
              }
              warning={warning}
              confirmLabel={
                deleting
                  ? t('artifacts.delete.busy')
                  : single
                    ? t('artifacts.delete.confirm')
                    : t('artifacts.delete.manyConfirm', { count: confirm.length })
              }
              destructive
              busy={deleting}
              error={deleteError}
              onCancel={cancelDelete}
              onConfirm={() => void remove(confirm)}
            />
          )
        })()}
    </div>
  )
}
