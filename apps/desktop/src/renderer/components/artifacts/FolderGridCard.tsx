import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Folder, FolderInput, FolderOpen, FolderPlus, MoreHorizontal, Pencil, Trash2 } from 'lucide-react'
import type { ArtifactFolderView } from '../../../shared/artifacts'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { cn } from '@/lib/utils'

/** Compact Drive-style folder card shown above artifacts; supports opening, context menu, and drag-and-drop. */
export function FolderGridCard({
  folder,
  showServer,
  canDrop,
  onOpen,
  onNewSubfolder,
  onRename,
  onMove,
  onDelete,
  onDragStart,
  onDragEnd,
  onDrop,
}: {
  folder: ArtifactFolderView
  showServer: boolean
  canDrop: boolean
  onOpen: () => void
  onNewSubfolder: () => void
  onRename: () => void
  onMove: () => void
  onDelete: () => void
  onDragStart: () => void
  onDragEnd: () => void
  onDrop: () => void
}) {
  const { t } = useTranslation('ui')
  const [dragOver, setDragOver] = useState(false)

  const parts: string[] = []
  if (folder.directSubfolderCount > 0)
    parts.push(t('artifacts.folders.subfolderCount', { count: folder.directSubfolderCount }))
  if (folder.totalArtifactCount > 0)
    parts.push(t('artifacts.folders.artifactCount', { count: folder.totalArtifactCount }))
  const meta = parts.length > 0 ? parts.join(' · ') : t('artifacts.folders.empty')

  return (
    <li
      data-testid="artifact-folder-card"
      data-folder-id={folder.id}
      draggable
      onDragStart={(event) => {
        event.dataTransfer.effectAllowed = 'move'
        event.dataTransfer.setData('application/x-maestrly-folder', folder.id)
        onDragStart()
      }}
      onDragEnd={() => {
        setDragOver(false)
        onDragEnd()
      }}
      onDragOver={(event) => {
        if (!canDrop) return
        event.preventDefault()
        event.dataTransfer.dropEffect = 'move'
        if (!dragOver) setDragOver(true)
      }}
      onDragLeave={() => {
        if (dragOver) setDragOver(false)
      }}
      onDrop={(event) => {
        event.preventDefault()
        setDragOver(false)
        if (canDrop) onDrop()
      }}
      className={cn(
        'group relative flex items-center gap-2.5 rounded-[10px] border border-border-strong bg-black/[0.18] px-3 py-2.5 transition-colors hover:border-primary/35 hover:bg-black/30',
        dragOver && 'border-primary bg-primary/[0.14] ring-1 ring-primary'
      )}
    >
      <button
        type="button"
        data-testid="artifact-folder-open"
        onClick={onOpen}
        className="absolute inset-0 z-[1] rounded-[10px] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
        aria-label={folder.name}
      />
      <span className="grid size-8 shrink-0 place-items-center rounded-lg bg-primary/[0.10] text-primary">
        <Folder className="size-4" aria-hidden="true" />
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-1.5">
          <p className="truncate text-[13px] font-semibold text-foreground" title={folder.name}>
            {folder.name}
          </p>
          {showServer && folder.server && (
            <span className="shrink-0 rounded bg-white/[0.06] px-1.5 font-mono text-[10px] text-muted-foreground">
              {folder.server.name}
            </span>
          )}
        </div>
        <p className="truncate text-[11.5px] text-muted-foreground">{meta}</p>
      </div>
      <DropdownMenu modal={false}>
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            data-testid="artifact-folder-menu"
            aria-label={t('artifacts.folders.more', { name: folder.name })}
            onClick={(event) => event.stopPropagation()}
            className="relative z-[2] grid size-6 shrink-0 place-items-center rounded-md text-muted-foreground opacity-80 hover:bg-accent hover:text-foreground hover:opacity-100 data-[state=open]:bg-accent data-[state=open]:text-foreground data-[state=open]:opacity-100"
          >
            <MoreHorizontal className="size-4" aria-hidden="true" />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="min-w-[12rem]">
          <DropdownMenuItem onSelect={onOpen}>
            <FolderOpen /> {t('artifacts.folders.open')}
          </DropdownMenuItem>
          <DropdownMenuItem data-testid="artifact-folder-new-sub" onSelect={onNewSubfolder}>
            <FolderPlus /> {t('artifacts.folders.newSubfolder')}
          </DropdownMenuItem>
          <DropdownMenuItem data-testid="artifact-folder-rename" onSelect={onRename}>
            <Pencil /> {t('artifacts.folders.rename')}
          </DropdownMenuItem>
          <DropdownMenuItem data-testid="artifact-folder-move" onSelect={onMove}>
            <FolderInput /> {t('artifacts.folders.move')}
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem destructive data-testid="artifact-folder-delete" onSelect={onDelete}>
            <Trash2 /> {t('artifacts.folders.delete')}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </li>
  )
}
