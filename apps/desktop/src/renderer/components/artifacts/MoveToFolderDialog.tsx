import { useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Check, Folder, FolderPlus, Home, Search } from 'lucide-react'
import type { ArtifactFolderView, ArtifactListItem } from '../../../shared/artifacts'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { useLocale } from '@/lib/i18n'
import { cn } from '@/lib/utils'
import { canDropArtifacts, canDropFolder, folderTreeOptions } from './artifacts-organization-view'

export type MoveTarget =
  | { kind: 'artifacts'; items: ArtifactListItem[] }
  | { kind: 'folder'; folder: ArtifactFolderView }

/** Tree-indented folder picker shared by single-artifact, batch-artifact, and folder moves. */
export function MoveToFolderDialog({
  target,
  allItems,
  folders,
  severalServers,
  onClose,
  onMove,
  onCreateFolder,
}: {
  target: MoveTarget | null
  allItems: readonly ArtifactListItem[]
  folders: readonly ArtifactFolderView[]
  severalServers: boolean
  onClose: () => void
  onMove: (targetFolderId: string | null) => Promise<void>
  onCreateFolder: (name: string, parentId: string | null) => Promise<ArtifactFolderView>
}) {
  const { t } = useTranslation('ui')
  const [locale] = useLocale()
  const [search, setSearch] = useState('')
  const [chosen, setChosen] = useState<string | null>(null)
  const [creating, setCreating] = useState(false)
  const [newName, setNewName] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const sessionKey = !target
    ? ''
    : target.kind === 'folder'
      ? `folder:${target.folder.id}`
      : `artifacts:${target.items.map((item) => item.id).join(',')}`
  const initialChosen = !target
    ? null
    : target.kind === 'folder'
      ? target.folder.parentId
      : (target.items[0]?.folderId ?? null)
  const initialChosenRef = useRef(initialChosen)
  initialChosenRef.current = initialChosen

  // Reset only when opening for a new target identity so background artifact/preview refreshes never wipe the chosen folder.
  useEffect(() => {
    if (!sessionKey) return
    setSearch('')
    setChosen(initialChosenRef.current)
    setCreating(false)
    setNewName('')
    setBusy(false)
    setError(null)
  }, [sessionKey])

  const tree = useMemo(() => folderTreeOptions(folders, locale), [folders, locale])
  const needle = search.trim().toLocaleLowerCase(locale)
  const filteredTree = useMemo(
    () => (needle ? tree.filter(({ folder }) => folder.path.toLocaleLowerCase(locale).includes(needle)) : tree),
    [tree, needle, locale]
  )

  const targetIds = useMemo(
    () => (target?.kind === 'artifacts' ? target.items.map((item) => item.id) : []),
    [target]
  )

  const canPick = (folderId: string | null): boolean => {
    if (!target) return false
    return target.kind === 'folder'
      ? canDropFolder(folders, target.folder.id, folderId)
      : canDropArtifacts(allItems, folders, targetIds, folderId)
  }

  // Allow highlighting current folder as reference, but only enable Move when destination is a valid change.
  const canConfirm = target !== null && !busy && canPick(chosen)

  const title = !target
    ? ''
    : target.kind === 'folder'
      ? t('artifacts.folders.moveFolderTitle', { name: target.folder.name })
      : target.items.length === 1
        ? t('artifacts.folders.moveOneTitle', { title: target.items[0]!.title })
        : t('artifacts.folders.moveManyTitle', { count: target.items.length })

  const handleCreateInline = async (event: React.FormEvent) => {
    event.preventDefault()
    const trimmed = newName.trim()
    if (!trimmed || trimmed.includes('/') || busy) return
    setBusy(true)
    setError(null)
    try {
      const parentId = chosen && folders.some((f) => f.id === chosen) ? chosen : null
      const created = await onCreateFolder(trimmed, parentId)
      setChosen(created.id)
      setNewName('')
      setCreating(false)
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setBusy(false)
    }
  }

  const handleConfirm = async () => {
    if (!canConfirm) return
    setBusy(true)
    setError(null)
    try {
      await onMove(chosen)
      onClose()
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog open={target !== null} onOpenChange={(open) => !open && !busy && onClose()}>
      <DialogContent className="sm:max-w-[440px]" data-testid="artifact-move-dialog">
        <DialogHeader>
          <DialogTitle className="truncate pr-6">{title}</DialogTitle>
        </DialogHeader>
        <div className="grid gap-3">
          <div className="flex items-center gap-2">
            <label className="flex h-8 flex-1 items-center gap-2 rounded-md border border-border-strong bg-black/[0.18] px-2.5 text-muted-foreground focus-within:border-ring">
              <Search className="size-3.5 shrink-0" aria-hidden="true" />
              <input
                type="search"
                value={search}
                onChange={(event) => setSearch(event.target.value)}
                placeholder={t('artifacts.folders.moveSearchPlaceholder')}
                className="min-w-0 flex-1 bg-transparent text-[12.5px] text-foreground outline-none placeholder:text-muted-foreground"
              />
            </label>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="h-8 gap-1 border-border-strong bg-black/[0.18] px-2.5 text-xs"
              onClick={() => setCreating((v) => !v)}
            >
              <FolderPlus className="size-3.5" aria-hidden="true" />
              {t('artifacts.folders.newFolder')}
            </Button>
          </div>

          {creating && (
            <form onSubmit={(event) => void handleCreateInline(event)} className="flex items-center gap-1.5">
              <input
                type="text"
                autoFocus
                value={newName}
                onChange={(event) => {
                  setNewName(event.target.value)
                  setError(null)
                }}
                placeholder={t('artifacts.folders.namePlaceholder')}
                className="h-8 min-w-0 flex-1 rounded-md border border-border-strong bg-black/25 px-2.5 text-[12.5px] text-foreground outline-none focus:border-ring"
              />
              <Button type="submit" size="sm" className="h-8 text-xs" disabled={!newName.trim() || newName.includes('/') || busy}>
                {t('artifacts.tags.createAction')}
              </Button>
            </form>
          )}

          <div
            role="listbox"
            aria-label={t('artifacts.folders.moveTitle')}
            className="max-h-[260px] overflow-y-auto rounded-lg border border-border-strong bg-black/[0.18] p-1"
          >
            <button
              type="button"
              role="option"
              data-testid="artifact-move-option-root"
              aria-selected={chosen === null}
              onClick={() => setChosen(null)}
              className={cn(
                'flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-[13px] transition-colors',
                chosen === null ? 'bg-primary/[0.18] text-foreground' : 'text-foreground/85 hover:bg-white/[0.06]'
              )}
            >
              <Home className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
              <span className="min-w-0 flex-1 truncate">{t('artifacts.folders.moveRootLabel')}</span>
              {chosen === null && <Check className="size-3.5 shrink-0 text-primary" aria-hidden="true" />}
            </button>
            {filteredTree.map(({ folder, depth }) => {
              const valid = canPick(folder.id)
              const isCurrent =
                target?.kind === 'folder'
                  ? target.folder.parentId === folder.id
                  : target?.kind === 'artifacts' && target.items.every((item) => item.folderId === folder.id)
              const disabled = !valid && !isCurrent
              return (
                <button
                  key={folder.id}
                  type="button"
                  role="option"
                  data-testid={`artifact-move-option-${folder.id}`}
                  aria-selected={chosen === folder.id}
                  disabled={disabled}
                  onClick={() => setChosen(folder.id)}
                  style={{ paddingLeft: `${10 + (needle ? 0 : depth * 16)}px` }}
                  className={cn(
                    'flex w-full items-center gap-2 rounded-md py-1.5 pr-2.5 text-left text-[13px] transition-colors disabled:cursor-not-allowed disabled:opacity-40',
                    chosen === folder.id
                      ? 'bg-primary/[0.18] text-foreground'
                      : 'text-foreground/85 hover:bg-white/[0.06]'
                  )}
                >
                  <Folder className="size-3.5 shrink-0 text-primary/80" aria-hidden="true" />
                  <span className="min-w-0 flex-1 truncate">{needle ? folder.path : folder.name}</span>
                  {severalServers && folder.server && (
                    <span className="shrink-0 font-mono text-[10px] text-muted-foreground">{folder.server.name}</span>
                  )}
                  {chosen === folder.id && <Check className="size-3.5 shrink-0 text-primary" aria-hidden="true" />}
                </button>
              )
            })}
          </div>

          {error && <p className="text-xs text-destructive">{error}</p>}
        </div>
        <DialogFooter>
          <Button type="button" variant="ghost" disabled={busy} onClick={onClose}>
            {t('common.cancel')}
          </Button>
          <Button type="button" data-testid="artifact-move-confirm" disabled={!canConfirm} onClick={() => void handleConfirm()}>
            {busy ? t('artifacts.folders.moving') : t('artifacts.folders.moveAction')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
