import { useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Check, Minus, Plus, Search } from 'lucide-react'
import {
  ARTIFACT_TAG_COLORS,
  type ArtifactListItem,
  type ArtifactTagColor,
  type ArtifactTagView,
  MAX_ARTIFACT_TAG_NAME_CHARS,
} from '../../../shared/artifacts'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { cn } from '@/lib/utils'
import { batchTagStates, TAG_COLOR_STYLES } from './artifacts-organization-view'

/** Dialog for assigning/removing tags on one or more artifacts, with inline colored-tag creation. */
export function ArtifactTagsPopover({
  targets,
  tags,
  onClose,
  onToggleTag,
  onCreateAndApplyTag,
}: {
  targets: readonly ArtifactListItem[] | null
  tags: readonly ArtifactTagView[]
  onClose: () => void
  onToggleTag: (tag: ArtifactTagView, apply: boolean) => Promise<void>
  onCreateAndApplyTag: (name: string, color: ArtifactTagColor) => Promise<void>
}) {
  const { t } = useTranslation('ui')
  const [query, setQuery] = useState('')
  const [color, setColor] = useState<ArtifactTagColor>('blue')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const sessionKey = targets && targets.length > 0 ? targets.map((item) => item.id).join(',') : ''

  // Reset only when opening for a new target set so background refreshes and tag toggles never wipe input state.
  useEffect(() => {
    if (!sessionKey) return
    setQuery('')
    setColor('blue')
    setBusy(false)
    setError(null)
  }, [sessionKey])

  const targetServers = useMemo(
    () => new Set((targets ?? []).map((item) => item.server?.id ?? null)),
    [targets]
  )
  // Restrict shown tags to the server(s) of the selected artifacts when multi-server is active.
  const scopedTags = useMemo(() => {
    if (targetServers.size !== 1) return tags
    const serverId = [...targetServers][0]!
    return tags.filter((tag) => (tag.server?.id ?? null) === serverId)
  }, [tags, targetServers])

  const trimmed = query.trim()
  const lower = trimmed.toLowerCase()
  const visible = useMemo(
    () => (lower ? scopedTags.filter((tag) => tag.name.toLowerCase().includes(lower)) : scopedTags),
    [scopedTags, lower]
  )
  const exactExists = Boolean(lower && scopedTags.some((tag) => tag.name.toLowerCase() === lower))

  const toggle = async (tag: ArtifactTagView) => {
    if (!targets || busy) return
    const state = batchTagStates(targets, tag.id)
    setBusy(true)
    setError(null)
    try {
      await onToggleTag(tag, state !== 'all')
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setBusy(false)
    }
  }

  const createAndApply = async () => {
    if (!trimmed || exactExists || busy) return
    setBusy(true)
    setError(null)
    try {
      await onCreateAndApplyTag(trimmed, color)
      setQuery('')
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog open={targets !== null && targets.length > 0} onOpenChange={(open) => !open && !busy && onClose()}>
      <DialogContent className="sm:max-w-[380px]" data-testid="artifact-tags-popover">
        <DialogHeader>
          <DialogTitle>
            {targets && targets.length === 1
              ? `${t('artifacts.tags.editArtifactTitle')} · ${targets[0]!.title}`
              : t('artifacts.tags.editArtifactTitle')}
          </DialogTitle>
        </DialogHeader>
        <div className="grid gap-3">
          <label className="flex h-8 items-center gap-2 rounded-md border border-border-strong bg-black/[0.18] px-2.5 text-muted-foreground focus-within:border-ring">
            <Search className="size-3.5 shrink-0" aria-hidden="true" />
            <input
              type="text"
              data-testid="artifact-assign-tag-search"
              autoFocus
              maxLength={MAX_ARTIFACT_TAG_NAME_CHARS}
              value={query}
              onChange={(event) => {
                setQuery(event.target.value)
                setError(null)
              }}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && trimmed && !exactExists) {
                  event.preventDefault()
                  void createAndApply()
                }
              }}
              placeholder={t('artifacts.tags.searchPlaceholder')}
              className="min-w-0 flex-1 bg-transparent text-[12.5px] text-foreground outline-none placeholder:text-muted-foreground"
            />
          </label>

          <div className="max-h-[240px] overflow-y-auto rounded-lg border border-border-strong bg-black/[0.18] p-1">
            {visible.length === 0 && !trimmed && (
              <p className="px-3 py-4 text-center text-xs text-muted-foreground">{t('artifacts.tags.noTagsHint')}</p>
            )}
            {visible.map((tag) => {
              const state = targets ? batchTagStates(targets, tag.id) : 'none'
              const style = TAG_COLOR_STYLES[tag.color]
              return (
                <button
                  key={tag.id}
                  type="button"
                  data-testid={`artifact-assign-tag-${tag.name}`}
                  disabled={busy}
                  aria-pressed={state === 'all'}
                  onClick={() => void toggle(tag)}
                  className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[13px] transition-colors hover:bg-white/[0.06] disabled:opacity-50"
                >
                  <span
                    className={cn(
                      'grid size-4 shrink-0 place-items-center rounded border',
                      state !== 'none'
                        ? 'border-primary bg-primary text-primary-foreground'
                        : 'border-border-strong bg-black/25'
                    )}
                  >
                    {state === 'all' && <Check className="size-2.5 stroke-[3]" aria-hidden="true" />}
                    {state === 'some' && <Minus className="size-2.5 stroke-[3]" aria-hidden="true" />}
                  </span>
                  <span className={cn('size-2 shrink-0 rounded-full', style.dot)} aria-hidden="true" />
                  <span className="min-w-0 flex-1 truncate text-foreground">{tag.name}</span>
                </button>
              )
            })}
          </div>

          {trimmed && !exactExists && (
            <div className="grid gap-2 border-t border-border-strong pt-2">
              <div className="flex items-center gap-1.5" role="radiogroup" aria-label={t('artifacts.tags.colorLabel')}>
                {ARTIFACT_TAG_COLORS.map((swatch) => (
                  <button
                    key={swatch}
                    type="button"
                    data-testid={`artifact-assign-color-${swatch}`}
                    aria-label={t(`artifacts.tags.colors.${swatch}`)}
                    aria-checked={color === swatch}
                    role="radio"
                    onClick={() => setColor(swatch)}
                    className={cn(
                      'grid size-5 place-items-center rounded-full border transition-transform hover:scale-110',
                      TAG_COLOR_STYLES[swatch].bg,
                      TAG_COLOR_STYLES[swatch].border,
                      color === swatch && 'ring-2 ring-foreground'
                    )}
                  >
                    <span className={cn('size-2.5 rounded-full', TAG_COLOR_STYLES[swatch].dot)} />
                  </button>
                ))}
              </div>
              <Button
                type="button"
                size="sm"
                data-testid="artifact-assign-tag-create"
                disabled={busy}
                className="h-7 w-full justify-start gap-1.5 text-xs"
                onClick={() => void createAndApply()}
              >
                <Plus className="size-3.5" aria-hidden="true" />
                {t('artifacts.tags.createInline', { name: trimmed })}
              </Button>
            </div>
          )}

          {error && <p className="text-xs text-destructive">{error}</p>}
        </div>
      </DialogContent>
    </Dialog>
  )
}
