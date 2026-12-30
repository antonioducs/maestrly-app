import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ExternalLink, MessageSquareText, RotateCcw, SquarePen, X } from 'lucide-react'
import type { AssistantInfo, AssistantVoiceSettings } from '../../../shared/assistant'
import { ChatView } from '@/components/chat/ChatView'
import { Button } from '@/components/ui/button'
import { SettingsProvider, type OpenSettings } from '@/lib/use-settings'
import { hostApi } from '@/lib/hosts/host-context'
import { LOCAL_HOST_ID } from '../../../shared/host-key'
import { createShownInbox } from './shown-inbox'
import { useVoiceSession } from './voice/use-voice-session'
import { VoiceButton } from './voice/VoiceButton'
import { useVoiceDrafts, VoiceDraftsBar, VoiceDraftsPanel } from './voice/VoiceDrafts'
import type { VoiceDraftDestination } from './voice/voice-drafts'
import { destinationName, mainAction, VoiceCallChip, VoiceStage, VoiceStrip } from './voice/VoiceStage'
import { shouldListen, startWakeListener } from './voice/wake-listener'
import { MIC_DEVICE_KEY } from '@/lib/dictation'
import { cn } from '@/lib/utils'

// While this module loads, not when the screen mounts: the first request comes in between.
const shown = createShownInbox<{ listen: boolean; conversationId?: string }>((listener) =>
  window.api.onAssistantShown(listener)
)

/** Statuses that wait for the person: the window stays up while it loses focus, so the card can be answered. */
const NEEDS_PERSON = new Set(['asking', 'waiting'])

/** Keys the voice screen takes only when the person is not typing or on a control that uses them. */
const typingTarget = (target: EventTarget | null) =>
  target instanceof HTMLElement && !!target.closest('input, textarea, select, [contenteditable="true"]')
const controlTarget = (target: EventTarget | null) =>
  target instanceof HTMLElement && !!target.closest('button, a, summary, [role="switch"], [role="option"]')

const focusComposer = () =>
  document.querySelector<HTMLElement>('[data-assistant-chat] .chat-input[contenteditable="true"]')?.focus()

export function AssistantApp() {
  const { t, i18n } = useTranslation('ui')
  const [info, setInfo] = useState<AssistantInfo | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [status, setStatus] = useState<string | undefined>(undefined)
  const [voiceSettings, setVoiceSettings] = useState<AssistantVoiceSettings | null>(null)
  const locale = (i18n.resolvedLanguage ?? i18n.language).toLowerCase().startsWith('pt') ? 'pt-BR' : 'en'
  const [voiceMode, setVoiceMode] = useState(false)
  const voice = useVoiceSession({
    voiceMode,
    conversationId: info?.conversationId ?? null,
    voice: voiceSettings,
    locale,
  })
  const { tap: voiceTap, escape: voiceEscape, callConversation, dismissCall } = voice
  const messages = useVoiceDrafts()
  const [wake, setWake] = useState({ listening: false })

  // The voice screen takes the window from the moment the voice starts, however it started, until the person
  // leaves it; the conversation opens over it as a sheet while the voice goes on in a bar, and so do the voice
  // messages that were not delivered, which open over the chat too.
  const [sheet, setSheet] = useState<'chat' | 'messages' | null>(null)
  const voiceActive = voice.state !== 'idle' || voice.call !== null
  useEffect(() => {
    if (voiceActive) setVoiceMode(true)
  }, [voiceActive])
  const covered = voiceMode && !sheet
  // The main button takes no focus while a call connects.
  const connecting = voice.call === 'connecting'
  // A call with another conversation: the chat in this window is still the assistant's, and it is not on the call.
  const { destination } = voice
  const direct = voiceMode && destination !== null
  const [lastTarget, setLastTarget] = useState<VoiceDraftDestination | null>(null)
  const target = destination?.target
  useEffect(() => {
    if (target)
      setLastTarget({
        conversationId: target.conversationId,
        name: [target.name, target.hostName].filter(Boolean).join(' · '),
      })
  }, [target])
  const leaveVoice = useCallback(() => {
    voiceEscape()
    dismissCall()
    setVoiceMode(false)
    setSheet(null)
  }, [voiceEscape, dismissCall])
  const openConversation = useCallback((write?: boolean) => {
    setSheet('chat')
    if (write) requestAnimationFrame(focusComposer)
  }, [])
  const closeSheet = useCallback(() => setSheet(null), [])
  const closeMessages = useCallback(() => {
    setSheet(null)
    // Over the voice screen, its main button takes the focus.
    if (!keys.current.voiceMode)
      requestAnimationFrame(() => {
        const opener = document.querySelector<HTMLElement>('[data-voice-drafts-open]')
        if (opener) opener.focus()
        else focusComposer()
      })
  }, [])
  useEffect(() => {
    if (!covered) return
    requestAnimationFrame(() =>
      document.querySelector<HTMLElement>('[data-voice-stage] [data-voice-main], [data-voice-redial]')?.focus()
    )
  }, [covered])
  // A control that had the focus went away with the change of call: the microphone takes it.
  useEffect(() => {
    if (!covered || connecting) return
    requestAnimationFrame(() => {
      if (document.activeElement === document.body)
        document.querySelector<HTMLElement>('[data-voice-stage] [data-voice-main]')?.focus()
    })
  }, [covered, connecting, direct])
  const keys = useRef({ voice, voiceMode, sheet, covered })
  keys.current = { voice, voiceMode, sheet, covered }

  useEffect(() => {
    void window.api
      .assistantWakeState()
      .then(setWake)
      .catch(() => {})
    return window.api.onAssistantWakeState(setWake)
  }, [])

  const listen = shouldListen(wake, voice.state)
  useEffect(() => {
    if (!listen) return
    let stopped = false
    let listener: { stop(): void } | null = null
    void startWakeListener({
      deviceId: localStorage.getItem(MIC_DEVICE_KEY),
      onBurst: (pcm) => window.api.assistantWakeBurst(pcm),
    })
      .then((started) => {
        if (stopped) started.stop()
        else listener = started
      })
      .catch(() => {
        if (!stopped) window.api.assistantWakeMicFailed()
      })
    return () => {
      stopped = true
      listener?.stop()
    }
  }, [listen])

  // Settings change in the main window: read them again each time the window comes back.
  const loadVoiceSettings = useCallback(() => {
    void window.api
      .assistantSettings()
      .then((state) => setVoiceSettings(state.settings.voice))
      .catch(() => {})
  }, [])
  const settingsLoaded = useRef(false)
  const listenOnceLoaded = useRef(false)
  useEffect(() => {
    if (!voiceSettings) return
    settingsLoaded.current = true
    if (!listenOnceLoaded.current) return
    listenOnceLoaded.current = false
    voiceTap()
  }, [voiceSettings, voiceTap])
  useEffect(() => {
    loadVoiceSettings()
    window.addEventListener('focus', loadVoiceSettings)
    const off = shown.listen(({ listen, conversationId: called }) => {
      loadVoiceSettings()
      // A conversation asked for a call: it takes the window, whatever the voice was doing.
      if (listen && called) {
        listenOnceLoaded.current = false
        setSheet(null)
        setVoiceMode(true)
        callConversation(called)
        return
      }
      // Opened again with the voice quiet: the chat, unless it opens to listen.
      const { voice: current, sheet: open } = keys.current
      if (!listen && current.state === 'idle' && !current.call) {
        dismissCall()
        setVoiceMode(false)
        // Messages being edited stay open.
        if (open !== 'messages') setSheet(null)
      }
      // The mode in Settings says how to listen: the first time, it is still on its way.
      if (listen && settingsLoaded.current) voiceTap()
      else if (listen) listenOnceLoaded.current = true
    })
    return () => {
      window.removeEventListener('focus', loadVoiceSettings)
      off()
    }
  }, [loadVoiceSettings, voiceTap, callConversation, dismissCall])

  const load = useCallback(() => {
    setError(null)
    window.api
      .assistantInfo()
      .then(setInfo)
      .catch((reason: unknown) => setError(reason instanceof Error ? reason.message : String(reason)))
  }, [])

  const showSession = useCallback(
    (next: AssistantInfo) => {
      setStatus(undefined)
      setInfo(next)
      // A call with another conversation has nothing to do with the assistant's session, and goes on.
      const { voice: current } = keys.current
      if (current.call && current.destination) return
      dismissCall()
      setVoiceMode(false)
      setSheet(null)
    },
    [dismissCall]
  )
  useEffect(() => {
    load()
    return window.api.onAssistantConversationChanged(showSession)
  }, [load, showSession])

  const conversationId = info?.conversationId
  useEffect(() => {
    if (!conversationId) return
    return hostApi(LOCAL_HOST_ID).onStatus(({ agentId, status: next }) => {
      if (agentId === conversationId) setStatus(next)
    })
  }, [conversationId])

  useEffect(() => {
    window.api.assistantHold('question', !!status && NEEDS_PERSON.has(status))
  }, [status])

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return
      if (document.querySelector('[role="dialog"], [role="menu"], [role="listbox"]')) return
      const { voice: current, voiceMode: inVoice, sheet: sheetOpen, covered: onStage } = keys.current
      if (event.key === 'Escape') {
        // Esc closes the open sheet, then stops the voice talking, then the voice; once quiet, it hides the window.
        if (sheetOpen === 'messages') {
          event.preventDefault()
          closeMessages()
          return
        }
        if (inVoice && sheetOpen) {
          event.preventDefault()
          setSheet(null)
          return
        }
        if (current.call && current.state === 'speaking') {
          event.preventDefault()
          current.interrupt()
          return
        }
        if (voiceEscape()) {
          event.preventDefault()
          return
        }
        window.api.assistantHide()
        return
      }
      if (!inVoice || event.metaKey || event.ctrlKey || event.altKey || typingTarget(event.target)) return
      if (event.key === ' ' && onStage && !controlTarget(event.target)) {
        if (current.mode === 'realtime' && !current.call) return
        event.preventDefault()
        mainAction(current)
      } else if ((event.key === 'c' || event.key === 'C') && !event.repeat && sheetOpen !== 'messages') {
        event.preventDefault()
        setSheet((open) => (open ? null : 'chat'))
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [voiceEscape, closeMessages])

  const openSettings = useCallback<OpenSettings>((sectionOrEvent) => {
    void window.api.assistantOpenSettings(typeof sectionOrEvent === 'string' ? sectionOrEvent : undefined)
  }, [])

  const newSession = useCallback(() => {
    void window.api
      .assistantNewSession()
      .then(showSession)
      .catch((reason: unknown) => setError(reason instanceof Error ? reason.message : String(reason)))
  }, [showSession])

  return (
    <SettingsProvider openSettings={openSettings}>
      <div className="flex h-screen flex-col overflow-hidden bg-background text-foreground">
        <header className="drag hairline-b flex h-10 shrink-0 items-center gap-1 pl-3 pr-1">
          {voiceMode ? (
            <div className="min-w-0 flex-1">
              <VoiceCallChip session={voice} />
            </div>
          ) : (
            <span className="flex-1 truncate text-sm font-medium">{t('assistant.title')}</span>
          )}
          <div className="no-drag flex items-center">
            {voiceMode && (
              <Button
                variant="ghost"
                size="sm"
                className={cn(
                  'h-7 gap-1.5 px-2 text-[12.5px] font-normal text-foreground/75',
                  sheet === 'chat' && 'bg-accent'
                )}
                title={t(
                  direct ? 'assistant.voice.stage.route.assistantChatKey' : 'assistant.voice.stage.conversationKey'
                )}
                aria-expanded={sheet === 'chat'}
                onClick={() => (sheet === 'chat' ? closeSheet() : openConversation())}
              >
                <MessageSquareText />
                {/* In a narrow window the name of who is on the call matters more. */}
                <span className={cn(direct && 'max-[440px]:sr-only')}>
                  {t(direct ? 'assistant.voice.stage.route.assistantChat' : 'assistant.voice.stage.conversation')}
                </span>
              </Button>
            )}
            {!(direct && voice.call) && (
              <Button
                variant="ghost"
                size="icon"
                className="size-8"
                title={t('assistant.newSession')}
                aria-label={t('assistant.newSession')}
                onClick={newSession}
              >
                <SquarePen />
              </Button>
            )}
            <Button
              variant="ghost"
              size="icon"
              className="size-8"
              title={t('assistant.openInApp')}
              aria-label={t('assistant.openInApp')}
              onClick={() => void window.api.assistantOpenInApp()}
            >
              <ExternalLink />
            </Button>
            <Button
              variant="ghost"
              size="icon"
              className="size-8"
              title={t('assistant.hide')}
              aria-label={t('assistant.hide')}
              onClick={() => window.api.assistantHide()}
            >
              <X />
            </Button>
          </div>
        </header>
        {voiceMode && sheet && <VoiceStrip session={voice} onBack={closeSheet} onExit={leaveVoice} />}
        {direct && sheet === 'chat' && (
          <p
            data-assistant-not-on-call
            className="hairline-b shrink-0 px-3 py-1.5 text-xs leading-snug text-muted-foreground"
          >
            {t('assistant.voice.stage.route.notThisChat', { name: destinationName(destination, t) })}
          </p>
        )}
        {sheet !== 'messages' && (
          <VoiceDraftsBar drafts={messages.state.drafts} showPending={voiceMode} onOpen={() => setSheet('messages')} />
        )}
        {voice.notice && !covered && (
          <div role="status" className="hairline-b flex items-start gap-2 px-3 py-1.5 text-xs text-muted-foreground">
            <span className="flex-1">{t(`assistant.voice.notice.${voice.notice}`)}</span>
            <button
              type="button"
              className="shrink-0 rounded p-0.5 hover:bg-white/[0.06] hover:text-foreground"
              title={t('assistant.voice.dismiss')}
              aria-label={t('assistant.voice.dismiss')}
              onClick={voice.dismissNotice}
            >
              <X className="size-3.5" />
            </button>
          </div>
        )}
        <main className="relative min-h-0 flex-1">
          {info ? (
            // Under the voice screen the chat stays mounted: the voice sends through its composer.
            <div data-assistant-chat className="contents" inert={covered || sheet === 'messages' || undefined}>
              <ChatView
                key={info.conversationId}
                conversationId={info.conversationId}
                workspaceId={null}
                cwd={info.cwd}
                experience="standard"
                visible
                status={status}
                micSlotOverride={({ submitText }) =>
                  // The microphone is on a call with another conversation: this composer has no part in it.
                  direct && voice.call ? null : <VoiceButton session={voice} submitText={submitText} />
                }
              />
            </div>
          ) : (
            <div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center text-sm text-muted-foreground">
              {error ? (
                <>
                  <span>{t('assistant.loadFailed', { error })}</span>
                  <Button variant="outline" size="sm" onClick={load}>
                    <RotateCcw />
                    {t('assistant.retry')}
                  </Button>
                </>
              ) : (
                <span>{t('assistant.loading')}</span>
              )}
            </div>
          )}
          {covered && (
            <div className="absolute inset-0 z-20">
              <VoiceStage
                session={voice}
                onOpenConversation={openConversation}
                onExit={leaveVoice}
                onOpenSettings={() => void window.api.assistantOpenSettings('assistant')}
              />
            </div>
          )}
          {sheet === 'messages' && (
            <div className="absolute inset-0 z-20">
              <VoiceDraftsPanel
                state={messages.state}
                store={messages.store}
                current={lastTarget}
                onClose={closeMessages}
              />
            </div>
          )}
        </main>
      </div>
    </SettingsProvider>
  )
}
