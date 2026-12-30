import { useEffect, useId, useMemo, useRef, useSyncExternalStore } from 'react'
import { useTranslation } from 'react-i18next'
import { Loader2, TriangleAlert, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import {
  createVoiceDrafts,
  needsAttention,
  type VoiceDraftDestination,
  type VoiceDraftsState,
  type VoiceDraftsStore,
  type VoiceDraftView,
} from './voice-drafts'

/** The voice messages that were not confirmed, kept up to date while the assistant window is open. */
export function useVoiceDrafts(): { store: VoiceDraftsStore; state: VoiceDraftsState } {
  const store = useMemo(
    () =>
      createVoiceDrafts({
        assistantVoiceDrafts: () => window.api.assistantVoiceDrafts(),
        assistantVoiceRetry: (...args) => window.api.assistantVoiceRetry(...args),
        assistantVoiceDiscard: (id) => window.api.assistantVoiceDiscard(id),
      }),
    []
  )
  const state = useSyncExternalStore(store.subscribe, store.snapshot)
  useEffect(() => {
    const load = () => void store.load()
    load()
    window.addEventListener('focus', load)
    const off = window.api.onAssistantVoiceDrafts(load)
    return () => {
      window.removeEventListener('focus', load)
      off()
    }
  }, [store])
  return { store, state }
}

/** One line under the header: how many voice messages wait for the person, or are still on their way. */
export function VoiceDraftsBar({
  drafts,
  showPending,
  onOpen,
}: {
  drafts: readonly VoiceDraftView[]
  /** Messages on their way are news during a call; in the chat only the ones that need the person are. */
  showPending: boolean
  onOpen(): void
}) {
  const { t } = useTranslation('ui')
  const waiting = drafts.filter(needsAttention).length
  const pending = drafts.length - waiting
  if (!waiting && !(showPending && pending)) return null
  return (
    <div
      data-voice-drafts-bar={waiting ? 'attention' : 'pending'}
      className={cn(
        'hairline-b flex min-h-9 shrink-0 items-center gap-2 py-1 pl-3 pr-1.5 text-xs',
        waiting ? 'bg-[var(--voice-you)]/[0.08] text-foreground' : 'text-muted-foreground'
      )}
    >
      {waiting ? (
        <TriangleAlert aria-hidden="true" className="size-3.5 shrink-0 text-[var(--voice-you)]" />
      ) : (
        <Loader2 aria-hidden="true" className="size-3.5 shrink-0 animate-spin motion-reduce:animate-none" />
      )}
      <span role="status" className="min-w-0 flex-1">
        {waiting
          ? t('assistant.voice.drafts.waiting', { count: waiting })
          : t('assistant.voice.drafts.pending', { count: pending })}
      </span>
      <Button variant="ghost" size="sm" data-voice-drafts-open className="h-7 shrink-0 px-2" onClick={onOpen}>
        {t('assistant.voice.drafts.open')}
      </Button>
    </div>
  )
}

function when(createdAt: number, locale: string): string {
  const date = new Date(createdAt)
  const today = date.toDateString() === new Date().toDateString()
  return new Intl.DateTimeFormat(locale, {
    ...(today ? {} : { day: 'numeric', month: 'short' }),
    hour: '2-digit',
    minute: '2-digit',
  }).format(date)
}

function DraftCard({
  draft,
  current,
  onEdit,
  onSend,
  onDiscard,
}: {
  draft: VoiceDraftView
  current: VoiceDraftDestination | null
  onEdit(text: string): void
  onSend(destination?: VoiceDraftDestination): void
  onDiscard(): void
}) {
  const { t, i18n } = useTranslation('ui')
  const id = useId()
  const waiting = needsAttention(draft)
  const uncertain = draft.status === 'uncertain'
  const reroute = current && current.conversationId !== draft.conversationId ? current : null
  const empty = !draft.text.trim()
  return (
    <li
      data-voice-draft={draft.id}
      data-status={draft.status}
      aria-busy={draft.busy}
      className="rounded-xl border border-border bg-white/[0.02] p-3"
    >
      <div className="flex items-baseline gap-2">
        <h3 id={`${id}-to`} className="min-w-0 flex-1 truncate text-[13px] font-medium" title={draft.targetName}>
          {t('assistant.voice.drafts.to', { name: draft.targetName })}
        </h3>
        <span
          className={cn(
            'shrink-0 text-[11px]',
            draft.status === 'failed' && 'text-destructive',
            uncertain && 'text-[var(--voice-you)]',
            !waiting && 'text-muted-foreground'
          )}
        >
          {t(`assistant.voice.drafts.status.${draft.status}`)}
        </span>
        <time
          dateTime={new Date(draft.createdAt).toISOString()}
          className="shrink-0 text-[11px] tabular-nums text-muted-foreground"
        >
          {when(draft.createdAt, i18n.language)}
        </time>
      </div>
      {waiting ? (
        <>
          <textarea
            aria-labelledby={`${id}-to`}
            aria-describedby={uncertain ? `${id}-warning` : undefined}
            value={draft.text}
            disabled={draft.busy}
            rows={2}
            onChange={(event) => onEdit(event.target.value)}
            className="mt-2 block max-h-40 w-full resize-none rounded-md border border-input bg-transparent px-2.5 py-2 text-[13px] leading-snug [field-sizing:content] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:opacity-60"
          />
          {uncertain && (
            <p id={`${id}-warning`} className="mt-2 flex gap-2 text-[12px] leading-snug text-[var(--voice-you-ink)]">
              <TriangleAlert aria-hidden="true" className="mt-px size-3.5 shrink-0 text-[var(--voice-you)]" />
              {t('assistant.voice.drafts.uncertainWarning', { name: draft.targetName })}
            </p>
          )}
          <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
            <Button
              size="sm"
              variant={uncertain ? 'outline' : 'default'}
              className="max-w-full"
              title={draft.targetName}
              disabled={draft.busy || empty}
              onClick={() => onSend()}
            >
              {draft.busy && <Loader2 aria-hidden="true" className="animate-spin motion-reduce:animate-none" />}
              <span className="truncate">
                {t(uncertain ? 'assistant.voice.drafts.sendAnyway' : 'assistant.voice.drafts.send', {
                  name: draft.targetName,
                })}
              </span>
            </Button>
            {reroute && (
              <Button
                size="sm"
                variant="outline"
                className="max-w-full"
                title={reroute.name}
                disabled={draft.busy || empty}
                onClick={() => onSend(reroute)}
              >
                <span className="truncate">{t('assistant.voice.drafts.sendHere', { name: reroute.name })}</span>
              </Button>
            )}
            <Button size="sm" variant="ghost" disabled={draft.busy} onClick={onDiscard}>
              {t('assistant.voice.drafts.discard')}
            </Button>
          </div>
        </>
      ) : (
        <p className="mt-1.5 line-clamp-3 whitespace-pre-wrap break-words text-[13px] leading-snug text-foreground/75">
          {draft.text}
        </p>
      )}
    </li>
  )
}

/** The voice messages nobody confirmed, to edit, send again, send elsewhere or drop. Open during a call and after it. */
export function VoiceDraftsPanel({
  state,
  store,
  current,
  onClose,
}: {
  state: VoiceDraftsState
  store: VoiceDraftsStore
  /** The conversation of the call, or of the last one: messages may go there instead. */
  current: VoiceDraftDestination | null
  onClose(): void
}) {
  const { t } = useTranslation('ui')
  const id = useId()
  const heading = useRef<HTMLHeadingElement>(null)
  const { drafts, outcome } = state
  useEffect(() => {
    heading.current?.focus()
  }, [])
  useEffect(() => () => store.clearOutcome(), [store])
  /** The card goes away with its buttons: the focus stays in the list. */
  const settle = (done: Promise<boolean>) => {
    void done.then((gone) => {
      if (gone) heading.current?.focus()
    })
  }
  const failed = outcome && ['failed', 'uncertain', 'discard-failed'].includes(outcome.status)
  return (
    <section aria-labelledby={id} data-voice-drafts className="flex h-full flex-col bg-[var(--voice-canvas)]">
      <div className="flex shrink-0 items-start gap-2 px-4 pb-2 pt-3.5">
        <div className="min-w-0 flex-1">
          <h2 id={id} ref={heading} tabIndex={-1} className="text-sm font-semibold focus-visible:outline-none">
            {t('assistant.voice.drafts.title')}
          </h2>
          <p className="mt-0.5 text-xs leading-snug text-muted-foreground">{t('assistant.voice.drafts.desc')}</p>
        </div>
        <Button
          variant="ghost"
          size="icon"
          className="size-8 shrink-0"
          title={t('assistant.voice.drafts.close')}
          aria-label={t('assistant.voice.drafts.close')}
          onClick={onClose}
        >
          <X />
        </Button>
      </div>
      <p
        role="status"
        className={cn('px-4 text-xs leading-snug', outcome && 'pb-2', failed ? 'text-foreground' : 'text-status-ready')}
      >
        {outcome && t(`assistant.voice.drafts.outcome.${outcome.status}`, { name: outcome.name })}
      </p>
      <div className="min-h-0 flex-1 overflow-y-auto px-4 pb-4">
        {drafts.length ? (
          <ul className="flex flex-col gap-2.5 pt-1">
            {drafts.map((draft) => (
              <DraftCard
                key={draft.id}
                draft={draft}
                current={current}
                onEdit={(text) => store.edit(draft.id, text)}
                onSend={(destination) => settle(store.retry(draft.id, destination))}
                onDiscard={() => settle(store.discard(draft.id))}
              />
            ))}
          </ul>
        ) : (
          <p className="grid h-full place-items-center px-6 text-center text-[13px] text-muted-foreground">
            {t('assistant.voice.drafts.empty')}
          </p>
        )}
      </div>
    </section>
  )
}
