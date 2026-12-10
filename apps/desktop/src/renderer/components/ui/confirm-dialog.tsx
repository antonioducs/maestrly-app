import { useChatDocument, useChatOwnerWindow } from '@/lib/chat-window-context'
import { useEffect, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import { AlertTriangle, Loader2 } from 'lucide-react'
import { cn } from '@/lib/utils'

export function ConfirmDialog({
  title,
  message,
  warning,
  confirmLabel,
  cancelLabel,
  busy,
  destructive,
  error,
  onCancel,
  onConfirm,
}: {
  title: string
  message: string
  /** A consequence to weigh before confirming, shown apart from the message. */
  warning?: string | null
  confirmLabel: string
  /** Defaults to "Cancel"; a yes-or-no question answers "No". */
  cancelLabel?: string
  busy?: boolean
  destructive?: boolean
  /** Why the last confirmation failed; the dialog stays open so it can be tried again. */
  error?: string | null
  onCancel: () => void
  onConfirm: () => void
}) {
  const ownerDocument = useChatDocument()
  const ownerWindow = useChatOwnerWindow()
  const { t } = useTranslation('ui')
  const confirmRef = useRef<HTMLButtonElement>(null)
  const cancelRef = useRef(onCancel)
  cancelRef.current = onCancel
  // Escape cancels, the decision starts focused, and whatever opened it gets the focus back without scrolling away.
  useEffect(() => {
    const opener = ownerDocument.activeElement as HTMLElement | null
    confirmRef.current?.focus({ preventScroll: true })
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.stopPropagation()
      cancelRef.current()
    }
    ownerWindow.addEventListener('keydown', onKeyDown, true)
    return () => {
      ownerWindow.removeEventListener('keydown', onKeyDown, true)
      if (opener?.isConnected) opener.focus({ preventScroll: true })
    }
  }, [ownerDocument, ownerWindow])
  return (
    <>
      <div className="fixed inset-0 z-[60] bg-black/50" onClick={onCancel} />
      <div
        role="dialog"
        aria-modal="true"
        aria-label={title}
        className="fixed left-1/2 top-1/2 z-[61] w-[400px] max-w-[92vw] -translate-x-1/2 -translate-y-1/2 rounded-xl border border-border bg-[#1E1E21] p-5 shadow-2xl"
      >
        <h2 className="text-sm font-semibold text-foreground">{title}</h2>
        <p className="mt-1.5 text-xs leading-relaxed text-muted-foreground">{message}</p>
        {warning && (
          <p className="mt-2.5 flex items-start gap-2 rounded-md bg-artifact-warn/[0.08] px-2.5 py-2 text-xs leading-relaxed text-foreground">
            <AlertTriangle aria-hidden="true" className="mt-px size-3.5 shrink-0 text-artifact-warn" />
            <span>{warning}</span>
          </p>
        )}
        {error && (
          <p role="alert" className="mt-2 text-xs leading-relaxed text-destructive">
            {error}
          </p>
        )}
        <div className="mt-4 flex justify-end gap-2">
          <button
            onClick={onCancel}
            disabled={busy}
            className="rounded-md px-3 py-1.5 text-xs text-muted-foreground hover:text-foreground disabled:opacity-50"
          >
            {cancelLabel ?? t('common.cancel')}
          </button>
          <button
            ref={confirmRef}
            onClick={onConfirm}
            disabled={busy}
            className={cn(
              'flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium transition-colors hover:brightness-110 disabled:opacity-50',
              destructive ? 'bg-destructive text-white' : 'bg-primary text-primary-foreground'
            )}
          >
            {busy && <Loader2 className="size-3.5 animate-spin" />} {confirmLabel}
          </button>
        </div>
      </div>
    </>
  )
}
