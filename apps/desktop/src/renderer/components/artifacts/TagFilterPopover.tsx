import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Check, Pencil, Plus, Search, Tag, Trash2, X } from 'lucide-react'
import {
  ARTIFACT_TAG_COLORS,
  type ArtifactTagColor,
  type ArtifactTagView,
  MAX_ARTIFACT_TAG_NAME_CHARS,
} from '../../../shared/artifacts'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import { TAG_COLOR_STYLES } from './artifacts-organization-view'

/** Toolbar trigger and popover for multi-tag filtering plus inline tag creation, editing, and deletion. */
export function TagFilterPopover({
  tags,
  selectedTags,
  severalServers,
  onToggleTag,
  onCreateTag,
  onUpdateTag,
  onRequestDeleteTag,
}: {
  tags: readonly ArtifactTagView[]
  selectedTags: readonly string[]
  severalServers: boolean
  onToggleTag: (name: string) => void
  onCreateTag: (name: string, color: ArtifactTagColor) => Promise<void>
  onUpdateTag: (id: string, patch: { name?: string; color?: ArtifactTagColor }) => Promise<void>
  onRequestDeleteTag: (tag: ArtifactTagView) => void
}) {
  const { t } = useTranslation('ui')
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [createColor, setCreateColor] = useState<ArtifactTagColor>('blue')
  const [editing, setEditing] = useState<{ id: string; name: string; color: ArtifactTagColor } | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const rootRef = useRef<HTMLDivElement>(null)
  const panelId = useId()

  useEffect(() => {
    if (!open) return
    const onPointerDown = (event: MouseEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false)
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation()
        if (editing) setEditing(null)
        else setOpen(false)
      }
    }
    window.addEventListener('mousedown', onPointerDown)
    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.removeEventListener('mousedown', onPointerDown)
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [open, editing])

  const selectedLowers = useMemo(() => new Set(selectedTags.map((name) => name.toLowerCase())), [selectedTags])
  const trimmed = query.trim()
  const lower = trimmed.toLowerCase()
  const visible = useMemo(
    () => (lower ? tags.filter((tag) => tag.name.toLowerCase().includes(lower)) : tags),
    [tags, lower]
  )
  const exactExists = Boolean(lower && tags.some((tag) => tag.name.toLowerCase() === lower))

  const handleCreate = async () => {
    if (!trimmed || exactExists || busy) return
    setBusy(true)
    setError(null)
    try {
      await onCreateTag(trimmed, createColor)
      setQuery('')
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setBusy(false)
    }
  }

  const handleSaveEdit = async (event: React.FormEvent) => {
    event.preventDefault()
    if (!editing || !editing.name.trim() || busy) return
    setBusy(true)
    setError(null)
    try {
      await onUpdateTag(editing.id, { name: editing.name.trim(), color: editing.color })
      setEditing(null)
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div ref={rootRef} className="relative">
      <button
        type="button"
        data-testid="artifact-tag-filter"
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => {
          setOpen((v) => !v)
          setError(null)
        }}
        className={cn(
          'flex h-8 items-center gap-1.5 rounded-md border px-2.5 text-[12.5px] transition-colors',
          selectedTags.length > 0
            ? 'border-primary/60 bg-primary/[0.14] text-foreground'
            : 'border-border-strong bg-black/[0.18] text-foreground/85 hover:text-foreground'
        )}
      >
        <Tag className="size-3.5" aria-hidden="true" />
        {selectedTags.length > 0
          ? t('artifacts.tags.buttonCount', { count: selectedTags.length })
          : t('artifacts.tags.button')}
      </button>

      {open && (
        <div
          id={panelId}
          data-testid="artifact-tag-filter-popover"
          className="absolute left-0 top-full z-30 mt-1.5 w-[290px] rounded-xl border border-border-strong bg-[#26262a] p-2.5 shadow-2xl"
        >
          <label className="mb-2 flex h-8 items-center gap-2 rounded-md border border-border-strong bg-black/25 px-2 text-muted-foreground focus-within:border-ring">
            <Search className="size-3.5 shrink-0" aria-hidden="true" />
            <input
              type="text"
              data-testid="artifact-tag-search"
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
                  void handleCreate()
                }
              }}
              placeholder={t('artifacts.tags.searchPlaceholder')}
              className="min-w-0 flex-1 bg-transparent text-[12.5px] text-foreground outline-none placeholder:text-muted-foreground"
            />
            {query && (
              <button type="button" onClick={() => setQuery('')} className="text-muted-foreground hover:text-foreground">
                <X className="size-3" aria-hidden="true" />
              </button>
            )}
          </label>

          {editing && (
            <form
              onSubmit={(event) => void handleSaveEdit(event)}
              data-testid="artifact-tag-edit-form"
              className="mb-2 grid gap-2 rounded-lg border border-border-strong bg-black/25 p-2"
            >
              <input
                type="text"
                data-testid="artifact-tag-edit-input"
                autoFocus
                maxLength={MAX_ARTIFACT_TAG_NAME_CHARS}
                value={editing.name}
                onChange={(event) => setEditing({ ...editing, name: event.target.value })}
                className="h-7 rounded border border-border-strong bg-black/30 px-2 text-xs text-foreground outline-none focus:border-ring"
              />
              <div className="flex items-center gap-1.5" role="radiogroup" aria-label={t('artifacts.tags.colorLabel')}>
                {ARTIFACT_TAG_COLORS.map((color) => (
                  <button
                    key={color}
                    type="button"
                    data-testid={`artifact-tag-edit-color-${color}`}
                    aria-label={t(`artifacts.tags.colors.${color}`)}
                    aria-checked={editing.color === color}
                    role="radio"
                    onClick={() => setEditing({ ...editing, color })}
                    className={cn(
                      'grid size-5 place-items-center rounded-full border transition-transform hover:scale-110',
                      TAG_COLOR_STYLES[color].bg,
                      TAG_COLOR_STYLES[color].border,
                      editing.color === color && 'ring-2 ring-foreground'
                    )}
                  >
                    <span className={cn('size-2.5 rounded-full', TAG_COLOR_STYLES[color].dot)} />
                  </button>
                ))}
              </div>
              <div className="flex justify-end gap-1.5">
                <Button type="button" size="sm" variant="ghost" className="h-6 px-2 text-xs" onClick={() => setEditing(null)}>
                  {t('common.cancel')}
                </Button>
                <Button
                  type="submit"
                  size="sm"
                  data-testid="artifact-tag-edit-save"
                  className="h-6 px-2 text-xs"
                  disabled={!editing.name.trim() || busy}
                >
                  {t('artifacts.tags.saveAction')}
                </Button>
              </div>
            </form>
          )}

          <div className="max-h-[220px] overflow-y-auto">
            {visible.length === 0 && !trimmed && (
              <div className="px-2 py-4 text-center">
                <p className="text-xs font-medium text-foreground/80">{t('artifacts.tags.noTags')}</p>
                <p className="mt-1 text-[11px] text-muted-foreground">{t('artifacts.tags.noTagsHint')}</p>
              </div>
            )}
            {visible.map((tag) => {
              const active = selectedLowers.has(tag.name.toLowerCase())
              const style = TAG_COLOR_STYLES[tag.color]
              return (
                <div
                  key={tag.id}
                  data-testid={`artifact-tag-option-${tag.name}`}
                  className="group flex items-center gap-1.5 rounded-md px-1.5 py-1 hover:bg-white/[0.06]"
                >
                  <button
                    type="button"
                    aria-pressed={active}
                    onClick={() => onToggleTag(tag.name)}
                    className="flex min-w-0 flex-1 items-center gap-2 text-left text-[12.5px]"
                  >
                    <span
                      className={cn(
                        'grid size-4 shrink-0 place-items-center rounded border',
                        active
                          ? 'border-primary bg-primary text-primary-foreground'
                          : 'border-border-strong bg-black/25'
                      )}
                    >
                      {active && <Check className="size-2.5 stroke-[3]" aria-hidden="true" />}
                    </span>
                    <span className={cn('size-2 shrink-0 rounded-full', style.dot)} aria-hidden="true" />
                    <span className="min-w-0 flex-1 truncate text-foreground">{tag.name}</span>
                    {severalServers && tag.server && (
                      <span className="shrink-0 font-mono text-[10px] text-muted-foreground">{tag.server.name}</span>
                    )}
                    <span className="shrink-0 font-mono text-[11px] text-muted-foreground">{tag.artifactCount}</span>
                  </button>
                  <button
                    type="button"
                    data-testid={`artifact-tag-edit-${tag.name}`}
                    aria-label={t('artifacts.tags.editAction')}
                    onClick={() => setEditing({ id: tag.id, name: tag.name, color: tag.color })}
                    className="grid size-6 shrink-0 place-items-center rounded text-muted-foreground opacity-0 hover:bg-white/10 hover:text-foreground group-focus-within:opacity-100 group-hover:opacity-100"
                  >
                    <Pencil className="size-3" aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    data-testid={`artifact-tag-delete-${tag.name}`}
                    aria-label={t('artifacts.tags.deleteAction')}
                    onClick={() => {
                      setOpen(false)
                      onRequestDeleteTag(tag)
                    }}
                    className="grid size-6 shrink-0 place-items-center rounded text-muted-foreground opacity-0 hover:bg-destructive/20 hover:text-destructive group-focus-within:opacity-100 group-hover:opacity-100"
                  >
                    <Trash2 className="size-3" aria-hidden="true" />
                  </button>
                </div>
              )
            })}
          </div>

          {trimmed && !exactExists && (
            <div className="mt-2 grid gap-2 border-t border-border-strong pt-2">
              <div className="flex items-center gap-1.5" role="radiogroup" aria-label={t('artifacts.tags.colorLabel')}>
                {ARTIFACT_TAG_COLORS.map((color) => (
                  <button
                    key={color}
                    type="button"
                    data-testid={`artifact-tag-create-color-${color}`}
                    aria-label={t(`artifacts.tags.colors.${color}`)}
                    aria-checked={createColor === color}
                    role="radio"
                    onClick={() => setCreateColor(color)}
                    className={cn(
                      'grid size-5 place-items-center rounded-full border transition-transform hover:scale-110',
                      TAG_COLOR_STYLES[color].bg,
                      TAG_COLOR_STYLES[color].border,
                      createColor === color && 'ring-2 ring-foreground'
                    )}
                  >
                    <span className={cn('size-2.5 rounded-full', TAG_COLOR_STYLES[color].dot)} />
                  </button>
                ))}
              </div>
              <Button
                type="button"
                size="sm"
                data-testid="artifact-tag-create-submit"
                disabled={busy}
                className="h-7 w-full justify-start gap-1.5 text-xs"
                onClick={() => void handleCreate()}
              >
                <Plus className="size-3.5" aria-hidden="true" />
                {t('artifacts.tags.createInline', { name: trimmed })}
              </Button>
            </div>
          )}

          {error && <p className="mt-2 text-xs text-destructive">{error}</p>}
        </div>
      )}
    </div>
  )
}
