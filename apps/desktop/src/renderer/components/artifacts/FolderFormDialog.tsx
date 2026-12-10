import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { MAX_ARTIFACT_FOLDER_NAME_CHARS } from '../../../shared/artifacts'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'

export type FolderFormMode =
  | { kind: 'create'; parentId: string | null; parentName?: string }
  | { kind: 'rename'; id: string; currentName: string }

/** Create or rename a folder with inline slash/duplicate validation. */
export function FolderFormDialog({
  mode,
  onClose,
  onSubmit,
}: {
  mode: FolderFormMode | null
  onClose: () => void
  onSubmit: (name: string) => Promise<void>
}) {
  const { t } = useTranslation('ui')
  const [name, setName] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (!mode) return
    setName(mode.kind === 'rename' ? mode.currentName : '')
    setError(null)
    setBusy(false)
  }, [mode])

  const trimmed = name.trim()
  const hasSlash = trimmed.includes('/')
  const canSave = Boolean(trimmed) && !hasSlash && !busy

  const submit = async (event: React.FormEvent) => {
    event.preventDefault()
    if (!canSave) return
    setBusy(true)
    setError(null)
    try {
      await onSubmit(trimmed)
      onClose()
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setBusy(false)
    }
  }

  const title = !mode
    ? ''
    : mode.kind === 'rename'
      ? t('artifacts.folders.renameTitle')
      : mode.parentName
        ? t('artifacts.folders.createSubfolderTitle', { parent: mode.parentName })
        : t('artifacts.folders.createTitle')

  return (
    <Dialog open={mode !== null} onOpenChange={(open) => !open && !busy && onClose()}>
      <DialogContent className="sm:max-w-[400px]" data-testid="artifact-folder-dialog">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
        </DialogHeader>
        <form onSubmit={(event) => void submit(event)} className="grid gap-4 pt-1">
          <div className="grid gap-1.5">
            <Label htmlFor="artifact-folder-name">{t('artifacts.folders.nameLabel')}</Label>
            <Input
              id="artifact-folder-name"
              data-testid="artifact-folder-name-input"
              autoFocus
              maxLength={MAX_ARTIFACT_FOLDER_NAME_CHARS}
              value={name}
              onChange={(event) => {
                setName(event.target.value)
                setError(null)
              }}
              placeholder={t('artifacts.folders.namePlaceholder')}
            />
            {hasSlash && <p className="text-xs text-destructive">{t('artifacts.folders.nameInvalidSlash')}</p>}
            {error && <p className="text-xs text-destructive">{error}</p>}
          </div>
          <DialogFooter>
            <Button type="button" variant="ghost" disabled={busy} onClick={onClose}>
              {t('common.cancel')}
            </Button>
            <Button type="submit" data-testid="artifact-folder-submit" disabled={!canSave}>
              {busy
                ? t('artifacts.folders.saving')
                : mode?.kind === 'rename'
                  ? t('artifacts.folders.renameAction')
                  : t('artifacts.folders.createAction')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
