import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ChevronRight, FolderPlus } from 'lucide-react'
import type { ArtifactFolderView } from '../../../shared/artifacts'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'

/** Drive-style breadcrumb trail with drop-target support on root and every ancestor segment. */
export function FolderBreadcrumbs({
  trail,
  canCreate,
  canDropOn,
  onNavigate,
  onDropOn,
  onCreateFolder,
}: {
  trail: readonly ArtifactFolderView[]
  canCreate: boolean
  canDropOn: (folderId: string | null) => boolean
  onNavigate: (folderId: string | null) => void
  onDropOn: (folderId: string | null) => void
  onCreateFolder: () => void
}) {
  const { t } = useTranslation('ui')
  const [overId, setOverId] = useState<string | '__root__' | null>(null)
  const atRoot = trail.length === 0

  const dropHandlers = (targetId: string | null) => {
    const key = targetId ?? '__root__'
    return {
      onDragOver: (event: React.DragEvent) => {
        if (!canDropOn(targetId)) return
        event.preventDefault()
        event.dataTransfer.dropEffect = 'move'
        if (overId !== key) setOverId(key)
      },
      onDragLeave: () => {
        if (overId === key) setOverId(null)
      },
      onDrop: (event: React.DragEvent) => {
        event.preventDefault()
        setOverId(null)
        if (canDropOn(targetId)) onDropOn(targetId)
      },
    }
  }

  return (
    <div className="mb-4 flex flex-wrap items-center justify-between gap-2" data-testid="artifact-breadcrumbs">
      <nav aria-label={t('artifacts.folders.breadcrumbLabel')} className="flex min-w-0 flex-wrap items-center gap-1">
        <button
          type="button"
          data-testid="artifact-breadcrumb-root"
          onClick={() => onNavigate(null)}
          {...dropHandlers(null)}
          className={cn(
            'rounded-md px-2 py-1 text-[13px] transition-colors',
            atRoot
              ? 'font-semibold text-foreground'
              : 'text-muted-foreground hover:bg-white/[0.06] hover:text-foreground',
            overId === '__root__' && 'bg-primary/20 text-foreground ring-1 ring-primary'
          )}
        >
          {t('artifacts.folders.root')}
        </button>
        {trail.map((folder, index) => {
          const current = index === trail.length - 1
          return (
            <span key={folder.id} className="flex min-w-0 items-center gap-1">
              <ChevronRight className="size-3.5 shrink-0 text-muted-foreground/60" aria-hidden="true" />
              <button
                type="button"
                data-testid={`artifact-breadcrumb-${folder.id}`}
                aria-current={current ? 'page' : undefined}
                onClick={() => onNavigate(folder.id)}
                {...dropHandlers(folder.id)}
                className={cn(
                  'max-w-[200px] truncate rounded-md px-2 py-1 text-[13px] transition-colors',
                  current
                    ? 'font-semibold text-foreground'
                    : 'text-muted-foreground hover:bg-white/[0.06] hover:text-foreground',
                  overId === folder.id && 'bg-primary/20 text-foreground ring-1 ring-primary'
                )}
              >
                {folder.name}
              </button>
            </span>
          )
        })}
      </nav>
      {canCreate && (
        <Button
          type="button"
          size="sm"
          variant="outline"
          data-testid="artifact-new-folder"
          className="h-8 gap-1.5 border-border-strong bg-black/[0.18] px-2.5 text-[12.5px]"
          onClick={onCreateFolder}
        >
          <FolderPlus className="size-3.5" aria-hidden="true" />
          {atRoot ? t('artifacts.folders.newFolder') : t('artifacts.folders.newSubfolder')}
        </Button>
      )}
    </div>
  )
}
