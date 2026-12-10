import { X } from 'lucide-react'
import type { ArtifactTagColor } from '../../../shared/artifacts'
import { cn } from '@/lib/utils'
import { TAG_COLOR_STYLES } from './artifacts-organization-view'

/** Colored tag chip shared across artifact cards, active filter chips, popovers, and the detail sheet. */
export function TagPill({
  name,
  color,
  size = 'sm',
  active = false,
  onClick,
  onRemove,
  title,
  removeLabel,
  className,
}: {
  name: string
  color: ArtifactTagColor
  size?: 'xs' | 'sm'
  active?: boolean
  onClick?: () => void
  onRemove?: () => void
  title?: string
  removeLabel?: string
  className?: string
}) {
  const style = TAG_COLOR_STYLES[color] ?? TAG_COLOR_STYLES.slate
  const base = cn(
    'inline-flex max-w-[160px] items-center gap-1 rounded-full border font-medium transition-colors',
    style.bg,
    style.text,
    style.border,
    size === 'xs' ? 'px-1.5 py-0 text-[10.5px] leading-[18px]' : 'px-2 py-0.5 text-[11.5px] leading-4',
    active && 'ring-1 ring-current',
    className
  )

  if (onClick && !onRemove) {
    return (
      <button
        type="button"
        data-testid="artifact-tag-pill"
        data-tag-name={name}
        title={title}
        onClick={(event) => {
          event.stopPropagation()
          onClick()
        }}
        className={cn(base, 'relative z-[2] cursor-pointer hover:brightness-125')}
      >
        <span className={cn('size-1.5 shrink-0 rounded-full', style.dot)} aria-hidden="true" />
        <span className="truncate">{name}</span>
      </button>
    )
  }

  return (
    <span data-testid="artifact-tag-pill" data-tag-name={name} title={title} className={base}>
      <span className={cn('size-1.5 shrink-0 rounded-full', style.dot)} aria-hidden="true" />
      {onClick ? (
        <button
          type="button"
          onClick={(event) => {
            event.stopPropagation()
            onClick()
          }}
          className="min-w-0 truncate hover:underline"
        >
          {name}
        </button>
      ) : (
        <span className="min-w-0 truncate">{name}</span>
      )}
      {onRemove && (
        <button
          type="button"
          aria-label={removeLabel ?? name}
          onClick={(event) => {
            event.stopPropagation()
            onRemove()
          }}
          className="-mr-0.5 grid size-3.5 shrink-0 place-items-center rounded-full hover:bg-white/15"
        >
          <X className="size-2.5" aria-hidden="true" />
        </button>
      )}
    </span>
  )
}
