import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { CircleAlert, GitBranch, Loader2, Square } from 'lucide-react'
import type { HostId } from '../../../shared/host-key'
import type {
  OrchestraCloseAction,
  OrchestraClosePreview,
  OrchestraCloseRequest,
  OrchestraCloseResult,
} from '../../../shared/orchestra'
import { cn } from '@/lib/utils'
import { hostApi } from '@/lib/hosts/host-context'
import { orchestraErrorMessage } from '@/lib/use-orchestra'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { toast } from '@/components/ui/toaster'
import {
  buildCloseModel,
  type CloseModel,
  type CloseSelection,
  type CloseWarning,
  closeResultToast,
  defaultCloseSelection,
  toggleCloseEntry,
} from './close-model'

export interface OrchestraCloseTarget {
  hostId: HostId
  /** The root's id on its own host. */
  rootConversationId: string
}

/** Closes on the host, refreshes the window's lists and leaves a conversation that closed; resolves with the result. */
export type CloseOrchestraGroup = (
  hostId: HostId,
  request: OrchestraCloseRequest,
  expectedClosedIds: string[]
) => Promise<OrchestraCloseResult>

const WARNING_TONE: Record<CloseWarning['tone'], string> = {
  warn: 'text-artifact-warn',
  danger: 'text-destructive',
  muted: 'text-muted-foreground',
}

function WarningIcon({ warning }: { warning: CloseWarning }) {
  if (warning.kind === 'running') return <Square aria-hidden="true" className="size-3 shrink-0" />
  if (warning.kind === 'unpublished') return <GitBranch aria-hidden="true" className="size-3 shrink-0" />
  return <CircleAlert aria-hidden="true" className="size-3 shrink-0" />
}

export interface OrchestraCloseFormProps {
  model: CloseModel
  selection: CloseSelection
  onToggle: (conversationId: string) => void
  onAction: (action: OrchestraCloseAction) => void
  onDiscard: (discard: boolean) => void
  busy: boolean
}

/** The choices of the close dialog: what closes, how, and the explicit consent to lose uncommitted changes. */
export function OrchestraCloseForm({ model, selection, onToggle, onAction, onDiscard, busy }: OrchestraCloseFormProps) {
  const { t } = useTranslation('ui')
  const deleting = selection.action === 'delete'
  return (
    <div data-testid="orchestra-close-form">
      <ul className="divide-y divide-border overflow-hidden rounded-lg border border-border bg-white/[0.02]">
        {model.entries.map(({ entry, isRoot, selected, warnings }) => (
          <li key={entry.conversationId}>
            <label
              data-testid="orchestra-close-entry"
              className={cn(
                'flex cursor-pointer items-start gap-3 px-3 py-2.5 transition-colors duration-150 hover:bg-white/[0.03]',
                busy && 'pointer-events-none'
              )}
            >
              <input
                type="checkbox"
                className="mt-0.5"
                checked={selected}
                disabled={busy}
                onChange={() => onToggle(entry.conversationId)}
              />
              <span className="min-w-0 flex-1">
                <span className="flex min-w-0 items-center gap-2">
                  <span className="min-w-0 truncate text-[13px] font-medium text-foreground">
                    {isRoot ? t('orchestra.close.thisChat') : entry.name}
                  </span>
                  {entry.archived && (
                    <span className="shrink-0 rounded bg-white/[0.06] px-1.5 py-px text-[10px] font-medium text-muted-foreground">
                      {t('orchestra.close.archivedTag')}
                    </span>
                  )}
                </span>
                <span className="mt-0.5 block truncate text-[11px] text-muted-foreground">
                  {isRoot ? entry.name : (entry.workspaceName ?? t('orchestra.noWorkspace'))}
                  {entry.branch ? ` · ${entry.branch}` : ''}
                </span>
                {warnings.map((warning) => (
                  <span
                    key={warning.kind}
                    data-warning={warning.kind}
                    className={cn('mt-1 flex items-center gap-1.5 text-[11px]', WARNING_TONE[warning.tone])}
                  >
                    <WarningIcon warning={warning} />
                    {t(`orchestra.close.warning.${warning.kind}`)}
                  </span>
                ))}
              </span>
            </label>
          </li>
        ))}
      </ul>

      <fieldset className="mt-4 flex flex-col gap-0.5" disabled={busy}>
        <legend className="sr-only">{t('orchestra.close.actionLabel')}</legend>
        {(['archive', 'delete'] as const).map((action) => (
          <label
            key={action}
            className="flex cursor-pointer items-start gap-3 rounded-md px-3 py-2 transition-colors duration-150 hover:bg-white/[0.03]"
          >
            <input
              type="radio"
              name="orchestra-close-action"
              value={action}
              className="mt-1 accent-primary"
              checked={selection.action === action}
              onChange={() => onAction(action)}
            />
            <span className="min-w-0">
              <span className="block text-[13px] font-medium text-foreground">{t(`orchestra.close.${action}`)}</span>
              <span className="block text-[11px] leading-4 text-muted-foreground">
                {t(`orchestra.close.${action}Hint`)}
              </span>
            </span>
          </label>
        ))}
      </fieldset>

      {deleting && model.showDiscard && (
        <label
          data-testid="orchestra-close-discard"
          className="mt-3 flex cursor-pointer items-start gap-3 rounded-md border border-destructive/30 bg-destructive/[0.06] px-3 py-2.5"
        >
          <input
            type="checkbox"
            className="accent-destructive mt-0.5"
            checked={selection.discard}
            disabled={busy}
            onChange={(event) => onDiscard(event.target.checked)}
          />
          <span className="min-w-0">
            <span className="block text-[13px] font-medium text-foreground">{t('orchestra.close.discard')}</span>
            <span className="block text-[11px] leading-4 text-muted-foreground">
              {selection.discard
                ? t('orchestra.close.discardOn', { count: model.uncommitted.length })
                : t('orchestra.close.discardOff', { count: model.uncommitted.length })}
            </span>
          </span>
        </label>
      )}
    </div>
  )
}

/**
 * "Close group…": archives or deletes a root and the conversations it started, on their host, with a keep choice per
 * conversation. Mounted once in the shell and opened by ORCHESTRA_CLOSE_EVENT.
 */
export function OrchestraCloseDialog({
  target,
  onDismiss,
  onClose,
}: {
  target: OrchestraCloseTarget | null
  onDismiss: () => void
  onClose: CloseOrchestraGroup
}) {
  const { t } = useTranslation('ui')
  const [busy, setBusy] = useState(false)
  const contentRef = useRef<HTMLDivElement>(null)
  // The content stays on screen while the dialog fades out: it keeps showing the group it was opened for.
  const lastTarget = useRef<OrchestraCloseTarget | null>(null)
  if (target) lastTarget.current = target
  const shown = target ?? lastTarget.current
  const dismiss = useCallback(() => {
    if (!busy) onDismiss()
  }, [busy, onDismiss])
  return (
    <Dialog open={target !== null} onOpenChange={(open) => !open && dismiss()}>
      <DialogContent
        ref={contentRef}
        data-testid="orchestra-close-dialog"
        closeLabel={t('common.close')}
        className="flex max-h-[min(85vh,720px)] w-[calc(100vw-2rem)] max-w-lg flex-col gap-0 p-0"
        onOpenAutoFocus={(event) => {
          event.preventDefault()
          contentRef.current?.focus({ preventScroll: true })
        }}
        onEscapeKeyDown={(event) => busy && event.preventDefault()}
        onPointerDownOutside={(event) => busy && event.preventDefault()}
        onInteractOutside={(event) => busy && event.preventDefault()}
      >
        {shown && (
          <CloseDialogBody
            key={`${shown.hostId}:${shown.rootConversationId}`}
            target={shown}
            busy={busy}
            onBusy={setBusy}
            onDismiss={dismiss}
            onDone={onDismiss}
            onClose={onClose}
          />
        )}
      </DialogContent>
    </Dialog>
  )
}

/** One opening of the dialog: it reads the host's preview when it mounts and keeps the person's choices. */
function CloseDialogBody({
  target,
  busy,
  onBusy,
  onDismiss,
  onDone,
  onClose,
}: {
  target: OrchestraCloseTarget
  busy: boolean
  onBusy: (busy: boolean) => void
  onDismiss: () => void
  onDone: () => void
  onClose: CloseOrchestraGroup
}) {
  const { t } = useTranslation('ui')
  const { hostId, rootConversationId } = target
  const [preview, setPreview] = useState<
    { kind: 'loading' } | { kind: 'ready'; value: OrchestraClosePreview } | { kind: 'error'; message: string }
  >({ kind: 'loading' })
  const [selection, setSelection] = useState<CloseSelection>(defaultCloseSelection)
  const [error, setError] = useState<string | null>(null)
  const [attempt, setAttempt] = useState(0)
  const confirmRef = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    let alive = true
    setPreview({ kind: 'loading' })
    hostApi(hostId)
      .orchestraClosePreview(rootConversationId)
      .then(
        (value) => alive && setPreview({ kind: 'ready', value }),
        (reason: unknown) => alive && setPreview({ kind: 'error', message: orchestraErrorMessage(reason) })
      )
    return () => {
      alive = false
    }
  }, [hostId, rootConversationId, attempt])

  const model = useMemo(
    () => (preview.kind === 'ready' ? buildCloseModel(preview.value, selection) : null),
    [preview, selection]
  )
  // The decision starts focused once there is one to take.
  const ready = model !== null
  useEffect(() => {
    if (ready) confirmRef.current?.focus({ preventScroll: true })
  }, [ready])

  const confirm = async (): Promise<void> => {
    if (!model?.canConfirm || preview.kind !== 'ready' || busy) return
    onBusy(true)
    setError(null)
    const names = new Map(
      [preview.value.root, ...preview.value.members].map((entry) => [entry.conversationId, entry.name])
    )
    try {
      const result = await onClose(hostId, model.request, model.expectedClosedIds)
      toast({
        id: `orchestra-close-${rootConversationId}`,
        ...closeResultToast(result, names, (key, options) => t(key, options)),
      })
      onBusy(false)
      onDone()
    } catch (reason) {
      onBusy(false)
      setError(orchestraErrorMessage(reason))
    }
  }

  const members = preview.kind === 'ready' ? preview.value.members : []
  const workspaces = new Set(members.map((entry) => entry.workspaceId).filter(Boolean)).size
  return (
    <>
      <DialogHeader className="shrink-0 px-6 pb-4 pt-6 pr-12">
        <DialogTitle>{t('orchestra.close.title')}</DialogTitle>
        <DialogDescription className="text-[13px] leading-5">
          {preview.kind !== 'ready'
            ? t('orchestra.close.intro')
            : members.length === 0
              ? t('orchestra.close.descriptionAlone')
              : t('orchestra.close.description', {
                  count: members.length,
                  workspaces: t('orchestra.workspaceCount', { count: workspaces }),
                })}
        </DialogDescription>
      </DialogHeader>
      <div className="min-h-0 flex-1 overflow-y-auto px-6 pb-4">
        {preview.kind === 'loading' && (
          <p role="status" className="flex items-center gap-2 py-6 text-[13px] text-muted-foreground">
            <Loader2 aria-hidden="true" className="size-3.5 animate-spin motion-reduce:animate-none" />
            {t('orchestra.close.loading')}
          </p>
        )}
        {preview.kind === 'error' && (
          <div className="flex flex-col items-start gap-3 py-4">
            <p role="alert" className="text-[13px] text-destructive">
              {t('orchestra.close.loadFailed', { error: preview.message })}
            </p>
            <Button variant="outline" size="sm" onClick={() => setAttempt((value) => value + 1)}>
              {t('orchestra.retry')}
            </Button>
          </div>
        )}
        {model && (
          <OrchestraCloseForm
            model={model}
            selection={selection}
            busy={busy}
            onToggle={(id) => setSelection((current) => toggleCloseEntry(current, id))}
            onAction={(action) => setSelection((current) => ({ ...current, action }))}
            onDiscard={(discard) => setSelection((current) => ({ ...current, discard }))}
          />
        )}
        {error && (
          <p role="alert" className="mt-3 text-[12px] leading-5 text-destructive">
            {t('orchestra.close.failed', { error })}
          </p>
        )}
      </div>
      <DialogFooter className="shrink-0 gap-2 border-t border-border px-6 py-4">
        <Button variant="ghost" size="sm" onClick={onDismiss} disabled={busy}>
          {t('common.cancel')}
        </Button>
        <Button
          ref={confirmRef}
          data-testid="orchestra-close-confirm"
          variant={model?.confirm.destructive ? 'destructive' : 'default'}
          size="sm"
          disabled={!model?.canConfirm || busy}
          onClick={() => void confirm()}
        >
          {busy && <Loader2 aria-hidden="true" className="animate-spin motion-reduce:animate-none" />}
          {busy
            ? t(selection.action === 'delete' ? 'orchestra.close.deleting' : 'orchestra.close.archiving')
            : model
              ? t(model.confirm.key, { count: model.confirm.count })
              : t('orchestra.close.archive')}
        </Button>
      </DialogFooter>
    </>
  )
}
