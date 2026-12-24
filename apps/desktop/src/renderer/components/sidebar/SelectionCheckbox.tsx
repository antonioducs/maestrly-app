import { Check, Minus } from 'lucide-react'
import { cn } from '@/lib/utils'
import type { GroupSelectionState } from './conversation-selection'

export function SelectionCheckbox({
  state,
  label,
  onToggle,
  testId,
  className,
}: {
  state: GroupSelectionState
  label: string
  onToggle: (range: boolean) => void
  testId?: string
  className?: string
}) {
  const checked = state === 'all'
  const mixed = state === 'some'
  return (
    <button
      type="button"
      role="checkbox"
      aria-checked={checked ? true : mixed ? 'mixed' : false}
      aria-label={label}
      data-no-drag
      data-testid={testId}
      onPointerDown={(e) => e.stopPropagation()}
      onMouseDown={(e) => {
        if (e.shiftKey) e.preventDefault()
      }}
      onClick={(e) => {
        e.stopPropagation()
        onToggle(e.shiftKey)
      }}
      onDoubleClick={(e) => e.stopPropagation()}
      className={cn(
        'grid size-4 shrink-0 place-items-center rounded-[4px] border transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring',
        checked || mixed
          ? 'border-primary bg-primary text-primary-foreground'
          : 'border-white/30 bg-black/25 text-transparent hover:border-white/60',
        className
      )}
    >
      {checked ? (
        <Check aria-hidden="true" className="size-3 stroke-[2.5]" />
      ) : mixed ? (
        <Minus aria-hidden="true" className="size-3 stroke-[2.5]" />
      ) : null}
    </button>
  )
}
