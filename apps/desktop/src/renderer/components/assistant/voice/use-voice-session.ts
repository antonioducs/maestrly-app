/**
 * Runs the assistant's voice in its window: the microphone with end-of-speech, transcription with the dictation
 * engine, the message sent through the composer, and the answer read aloud as it streams.
 */
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { AssistantVoiceSettings } from '../../../../shared/assistant'
import { dictationLanguage } from '../../../../shared/asr'
import type { ChatStreamEvent, PendingChatQuestion } from '../../../../shared/chat'
import { LOCAL_HOST_ID } from '../../../../shared/host-key'
import type { SupportedLocale } from '../../../../shared/locale'
import { REPLY_GUARD_MS, type PendingCommand, type VoiceNotice } from '../../../../shared/voice-chat'
import { MIC_DEVICE_KEY, readLanguageMode } from '@/lib/dictation'
import { createEndOfSpeechDetector } from '@/lib/end-of-speech'
import { hostApi } from '@/lib/hosts/host-context'
import { type MicRecording, startMicRecording } from '@/lib/mic-recorder'
import {
  type RealtimeLevels,
  type RealtimeState,
  type RealtimeTranscript,
  startRealtimeClient,
} from './realtime-client'
import { createSpeaker, type Speaker } from './speaker'
import {
  EMPTY_VOICE_ACTIVITY,
  endVoiceCall,
  newVoiceTurn,
  questionsSettled,
  startVoiceCall,
  type VoiceActivity,
  voiceActivityForCall,
  voiceActivityFromCall,
  voiceActivityFromChat,
} from './voice-activity'
import { createVoiceCalls, type VoiceCallEnd, type VoiceCalls, type VoiceDestination } from './voice-call'
import type { VoiceCaption } from './voice-caption'
import {
  createVoiceMachine,
  missingQuestion,
  requestsPending,
  shouldPollPending,
  VOICE_MARKER,
  type VoiceEffect,
  type VoiceEvent,
  type VoiceState,
  voiceReducer,
} from './voice-machine'

const NOTICE_MS = 6000

/** The voice's state as the window shows it; `muted` only happens during a Realtime call. */
export type VoiceSessionState = VoiceState | 'muted'

export interface VoiceSession {
  state: VoiceSessionState
  /**
   * How the voice works now: tap to talk with the assistant's agent, or a Realtime call. It follows Settings, except
   * that calling a conversation always takes a Realtime call, until its end is dismissed.
   */
  mode: 'agent' | 'realtime'
  /** The Realtime call's own state while one is open, connecting included; null without one. */
  call: RealtimeState | null
  /** The microphone of the call is off. */
  muted: boolean
  /** The server hears the person during a call. */
  personSpeaking: boolean
  /** The microphone's loudness while listening (RMS, 0–1). */
  level: number
  /** Both loudnesses now, read on each frame by the voice screen without rendering. */
  levels(): RealtimeLevels
  /** When the open Realtime call started; null without one. */
  realtimeStartedAt: number | null
  /** What the person said last, or what the assistant is saying. */
  caption: VoiceCaption | null
  /** The tools that run for the person's request. */
  activity: VoiceActivity
  /** The first card in the conversation waiting for the person. */
  question: PendingChatQuestion | null
  /** How the last call ended, until another starts. */
  callEnd: VoiceCallEnd | null
  /** The conversation the call goes to, or went to once it ended; null when it is the assistant. */
  destination: VoiceDestination | null
  /** The call is on its way back to the assistant, not there yet. */
  returning: boolean
  /** What the conversation on the call said on its own, oldest first. */
  callNotices: VoiceNotice[]
  /** When the call closes for silence, during its last seconds; null otherwise. */
  idleClosesAt: number | null
  /** Answers are read aloud (agent mode). */
  reads: boolean
  /** A notice code for `assistant.voice.notice.*`, shown until dismissed or for a few seconds. */
  notice: string | null
  /** Starts or stops the voice; during a Realtime call, mutes or unmutes it, or interrupts it while it talks. */
  tap(): void
  setMuted(muted: boolean): void
  /** Stops the voice while it talks; the turn goes on. */
  interrupt(): void
  /** Calls a conversation, whatever the mode in Settings; a call that goes elsewhere ends first. */
  callConversation(conversationId: string): void
  /** Sends the call back to the assistant. */
  returnToAssistant(): void
  /** Calls again where the last call went. */
  redial(): void
  /** Leaves the end of the last call: the voice goes back to the mode in Settings. */
  dismissCall(): void
  /** Keeps the call open: the silence starts over. */
  keepCall(): void
  /** Ends the Realtime call. */
  hangUp(): void
  /** Stops listening and reading; false when there was nothing to stop. */
  escape(): boolean
  dismissNotice(): void
  /** The composer's way to send a message; it returns false when the message could not be sent. */
  setSubmit(submit: ((text: string) => boolean) | null): void
}

/** Which streamed answer the voice reads: the first that starts after the person's spoken message. */
interface Following {
  awaiting: boolean
  messageId: string | null
  partId: string | null
}

export function useVoiceSession(opts: {
  voiceMode: boolean
  conversationId: string | null
  voice: AssistantVoiceSettings | null
  locale: SupportedLocale
}): VoiceSession {
  const { conversationId, voice, locale } = opts
  const [state, setState] = useState<VoiceState>('idle')
  const [level, setLevel] = useState(0)
  const [notice, setNotice] = useState<string | null>(null)
  const machine = useRef(createVoiceMachine({ locale, autoSpeak: voice?.autoSpeak ?? true }))
  const settings = useRef({ voice, locale })
  settings.current = { voice, locale }
  const submitRef = useRef<((text: string) => boolean) | null>(null)
  const recording = useRef<Promise<MicRecording> | null>(null)
  const micGeneration = useRef(0)
  const transcription = useRef(0)
  const speaker = useRef<{ key: string; speaker: Speaker } | null>(null)
  const following = useRef<Following>({ awaiting: false, messageId: null, partId: null })
  const recentPrompt = useRef<{ until: number; options: string[] } | undefined>(undefined)
  const pendingSession = useRef({ generation: 0, until: 0, busy: false })
  const noticeTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const dispatchRef = useRef<(event: VoiceEvent) => void>(() => {})
  const [caption, setCaption] = useState<VoiceCaption | null>(null)
  const [activity, setActivity] = useState<VoiceActivity>(EMPTY_VOICE_ACTIVITY)
  const [question, setQuestion] = useState<PendingChatQuestion | null>(null)
  const micLevel = useRef(0)

  const showNotice = useCallback((code: string | null) => {
    if (noticeTimer.current) clearTimeout(noticeTimer.current)
    noticeTimer.current = code ? setTimeout(() => setNotice(null), NOTICE_MS) : null
    setNotice(code)
  }, [])

  /** The speaker for the current settings; a new one when the engine, voice or speed changed. */
  const currentSpeaker = useCallback((): Speaker => {
    const v = settings.current.voice
    const engine = v?.engine ?? 'system'
    const key = JSON.stringify([engine, v?.systemVoice ?? null, v?.speed ?? 1, settings.current.locale])
    if (speaker.current?.key === key) return speaker.current.speaker
    speaker.current?.speaker.dispose()
    const next = createSpeaker({
      engine,
      locale: settings.current.locale,
      systemVoice: v?.systemVoice ?? null,
      speed: v?.speed ?? 1,
      onIdle: () => dispatchRef.current({ type: 'speech-queue-empty' }),
      onError: (error) => dispatchRef.current({ type: 'speech-failed', error }),
      onSentence: (text, durationMs) =>
        setCaption({ who: 'voice', text, streaming: false, startedAt: Date.now(), durationMs, charIndex: null }),
      onBoundary: (charIndex) =>
        setCaption((current) => (current?.who === 'voice' ? { ...current, charIndex } : current)),
    })
    speaker.current = { key, speaker: next }
    return next
  }, [])

  const transcribe = useCallback(async (pending: Promise<MicRecording>) => {
    const id = ++transcription.current
    const dispatch = (event: VoiceEvent) => {
      if (id === transcription.current) dispatchRef.current(event)
    }
    try {
      const pcm = await (await pending).stop()
      if (!pcm.length) return dispatch({ type: 'transcribe-failed', error: 'silent' })
      const language = dictationLanguage(readLanguageMode(localStorage), settings.current.locale)
      const result = await window.api.chatTranscribe(pcm, { language })
      const text = result.text?.trim()
      if (text && id === transcription.current)
        setCaption({ who: 'you', text, streaming: false, startedAt: Date.now(), durationMs: null, charIndex: null })
      if (text) dispatch({ type: 'transcribed', text })
      else dispatch({ type: 'transcribe-failed', error: result.error ?? 'silent' })
    } catch {
      dispatch({ type: 'transcribe-failed', error: 'unavailable' })
    }
  }, [])

  const stopPending = useCallback(() => {
    pendingSession.current = { generation: pendingSession.current.generation + 1, until: 0, busy: false }
    void window.api.assistantPendingVoice({ action: 'close' }).catch(() => {})
  }, [])
  const pendingVoice = useCallback(
    async (command: PendingCommand) => {
      const session = pendingSession.current
      if (
        command.action === 'poll' &&
        (session.busy ||
          !settings.current.voice?.autoSpeak ||
          !shouldPollPending(
            machine.current,
            following.current.awaiting || !!following.current.messageId,
            session.until,
            Date.now()
          ) ||
          document.hidden)
      )
        return
      const polling = machine.current.question
      session.busy = true
      const generation = ++session.generation
      try {
        const { prompt, text, localQuestion } = await window.api.assistantPendingVoice(command)
        if (pendingSession.current !== session || generation !== session.generation || document.hidden) return
        const current = machine.current.question
        // A click during a poll may already have stopped this recording.
        if (command.action === 'poll' && current !== polling) return
        if (current) {
          if (current.pendingId === prompt?.id) return
          dispatchRef.current({ type: 'question-gone', id: current.pendingId })
        }
        if (prompt || text) {
          const speech = [text, prompt?.question, ...(prompt?.options ?? []).map((label, i) => i + 1 + '. ' + label)]
            .filter(Boolean)
            .join(' ')
          dispatchRef.current({
            type: 'pending',
            id: prompt?.id,
            options: prompt?.options,
            localQuestion,
            speech,
            standalone: !following.current.awaiting && !following.current.messageId,
          })
        }
        if (prompt || command.action === 'answer') session.until = Date.now() + 60000
        if (command.action === 'answer' && recentPrompt.current)
          recentPrompt.current.until = Date.now() + REPLY_GUARD_MS
      } catch {
        if (pendingSession.current === session && command.action !== 'poll') {
          showNotice('unavailable')
          dispatchRef.current({ type: 'turn-ended' })
        }
      } finally {
        if (generation === session.generation) session.busy = false
      }
    },
    [showNotice]
  )

  const run = useCallback(
    (effect: VoiceEffect) => {
      if (effect === 'start-mic') {
        const generation = ++micGeneration.current
        const detector = createEndOfSpeechDetector()
        void window.api
          .chatDictationConfig()
          .then((config) => {
            if (config.engine === 'local') void window.api.chatAsrWarm().catch(() => false)
          })
          .catch(() => {})
        // A new turn of the person: the screen waits for their words.
        setCaption(null)
        const pending = startMicRecording({
          deviceId: localStorage.getItem(MIC_DEVICE_KEY),
          onLevel: (rms, atMs) => {
            if (generation !== micGeneration.current) return
            micLevel.current = rms
            setLevel(rms)
            const verdict = detector.feed(rms, atMs)
            if (verdict === 'end' || verdict === 'max') dispatchRef.current({ type: 'speech-end' })
            else if (verdict === 'no-speech') dispatchRef.current({ type: 'no-speech' })
          },
        })
        recording.current = pending
        pending.catch(() => {
          if (generation === micGeneration.current) dispatchRef.current({ type: 'mic-failed' })
        })
        return
      }
      if (effect === 'stop-mic' || effect === 'cancel-mic') {
        micGeneration.current++
        micLevel.current = 0
        setLevel(0)
        const pending = recording.current
        recording.current = null
        if (effect === 'cancel-mic') transcription.current++
        if (!pending) return
        if (effect === 'stop-mic') void transcribe(pending)
        else void pending.then((rec) => rec.cancel()).catch(() => {})
        return
      }
      if (effect === 'stop-prompt') {
        speaker.current?.speaker.stop()
        return
      }
      if (effect === 'stop-speaking') {
        following.current = { awaiting: false, messageId: null, partId: null }
        speaker.current?.speaker.stop()
        return
      }
      if ('pendingId' in effect) {
        void pendingVoice({ action: 'answer', id: effect.pendingId, text: effect.text })
        return
      }
      if ('submit' in effect) {
        if (machine.current.autoSpeak) {
          pendingSession.current.until = Date.now() + 60000
          const words = effect.submit.slice(VOICE_MARKER.length)
          if (requestsPending(words, recentPrompt.current, Date.now())) {
            void pendingVoice({ action: 'list' })
            return
          }
        }
        following.current = { awaiting: true, messageId: null, partId: null }
        setActivity(newVoiceTurn)
        if (!submitRef.current?.(effect.submit)) {
          following.current.awaiting = false
          dispatchRef.current({ type: 'turn-ended' })
        }
        return
      }
      if ('speak' in effect) {
        currentSpeaker().speak(effect.speak)
        return
      }
      showNotice(effect.notice)
    },
    [currentSpeaker, showNotice, transcribe, pendingVoice]
  )

  const dispatch = useCallback(
    (event: VoiceEvent) => {
      const before = { ...machine.current, ...settingsFor(settings.current) }
      const { next, effects } = voiceReducer(before, event)
      if (before.question && !next.question) {
        const options = before.question.options
        recentPrompt.current = {
          until: Date.now() + REPLY_GUARD_MS,
          options: event.type === 'transcribed' ? [...options, event.text] : options,
        }
      }
      if (
        event.type === 'escape' ||
        (event.type === 'tap' && next.state === 'idle') ||
        event.type === 'speech-failed' ||
        (before.question && ['no-speech', 'mic-failed', 'transcribe-failed'].includes(event.type))
      )
        stopPending()
      machine.current = next
      setState(next.state)
      if (event.type === 'tap' && before.state === 'idle') showNotice(null)
      for (const effect of effects) run(effect)
    },
    [run, showNotice, stopPending]
  )
  dispatchRef.current = dispatch

  // The answer to the spoken message, as it streams.
  useEffect(() => {
    if (!conversationId) return
    return hostApi(LOCAL_HOST_ID).onChatStream(conversationId, (raw) => {
      const event = raw as ChatStreamEvent
      setActivity((current) => voiceActivityFromChat(current, event, Date.now()))
      if (event.kind === 'questions-pending') {
        setQuestion(event.questions[0] ?? null)
        if (!event.questions.length) setActivity((current) => questionsSettled(current, Date.now()))
        const current = machine.current
        if (current.question && missingQuestion(current, conversationId, event.questions)) {
          // Stop immediately, without waiting for a remote snapshot or the next timer tick.
          dispatchRef.current({ type: 'question-gone', id: current.question.pendingId })
        }
        if (event.questions.length || current.question) void pendingVoice({ action: 'poll' })
        return
      }
      const follow = following.current
      if (event.kind === 'message-start') {
        if (follow.awaiting) following.current = { awaiting: false, messageId: event.messageId, partId: null }
        return
      }
      if (!follow.messageId) return
      if (event.kind === 'text-delta' && event.messageId === follow.messageId) {
        const gap = follow.partId && follow.partId !== event.partId ? '\n\n' : ''
        follow.partId = event.partId
        dispatchRef.current({ type: 'reply-delta', text: gap + event.delta })
      } else if (
        (event.kind === 'finish' || event.kind === 'aborted' || event.kind === 'error') &&
        (!event.messageId || event.messageId === follow.messageId)
      ) {
        following.current = { awaiting: false, messageId: null, partId: null }
        dispatchRef.current({ type: 'turn-ended' })
      }
    })
  }, [conversationId, pendingVoice])

  // A new session (or leaving the window) stops the voice and starts the screen over.
  useEffect(
    () => () => {
      // The first session arriving is not a new one: the voice may already listen by then.
      if (!conversationId) return
      dispatchRef.current({ type: 'escape' })
      setCaption(null)
      setActivity(EMPTY_VOICE_ACTIVITY)
      setQuestion(null)
      recentPrompt.current = undefined
    },
    [conversationId]
  )

  // A voice call with OpenAI: with the assistant (Realtime mode), or straight with a conversation from its chat.
  /** The voice's answer on screen: its item, and when its first words came. */
  const voiceTurn = useRef<{ id: string; startedAt: number } | null>(null)
  /** The call's transcripts: the voice's words as it says them, and the person's once their turn is transcribed. */
  const onTranscript = useCallback((said: RealtimeTranscript) => {
    const now = Date.now()
    if (said.who === 'voice') {
      if (voiceTurn.current?.id !== said.id) voiceTurn.current = { id: said.id, startedAt: now }
      const startedAt = voiceTurn.current.startedAt
      setCaption({
        who: 'voice',
        text: said.text,
        streaming: !said.final,
        startedAt,
        durationMs: null,
        charIndex: null,
      })
      return
    }
    if (said.final) setActivity(newVoiceTurn)
    setCaption((current) =>
      // The voice already answers this turn: its words stay on screen, the person's are in the conversation.
      current?.who === 'voice' && current.startedAt > (said.turnEndedAt ?? 0)
        ? current
        : { who: 'you', text: said.text, streaming: !said.final, startedAt: now, durationMs: null, charIndex: null }
    )
  }, [])
  const callsRef = useRef<VoiceCalls | null>(null)
  callsRef.current ??= createVoiceCalls({
    start: startRealtimeClient,
    deviceId: () => localStorage.getItem(MIC_DEVICE_KEY),
    onStart: () => {
      showNotice(null)
      setCaption(null)
      setActivity((current) => startVoiceCall(newVoiceTurn(current)))
    },
    onRouteChange: () => {
      setCaption(null)
      setActivity(newVoiceTurn)
    },
    onTranscript,
    onTool: (event) => {
      const target = callsRef.current?.snapshot().destination?.target ?? null
      setActivity((current) => voiceActivityFromCall(current, event, Date.now(), target?.name ?? null))
    },
    onEnd: () => setActivity((current) => endVoiceCall(current, Date.now())),
    onNotice: showNotice,
  })
  const calls = callsRef.current
  const call = useSyncExternalStore(calls.subscribe, calls.snapshot)
  const realtimeMode = voice?.mode === 'realtime'
  const realtimeModeRef = useRef(realtimeMode)
  realtimeModeRef.current = realtimeMode
  // The call was asked for from a conversation, so the mode in Settings neither starts it nor ends it.
  const [chosen, setChosenState] = useState(false)
  const chosenRef = useRef(false)
  const setChosen = useCallback((next: boolean) => {
    chosenRef.current = next
    setChosenState(next)
  }, [])

  useEffect(() => () => void calls.hangUp(), [calls])
  // A new session of the assistant ends its call; a call with another conversation goes on.
  const assistantConversation = useRef(conversationId)
  useEffect(() => {
    const previous = assistantConversation.current
    assistantConversation.current = conversationId
    if (previous && previous !== conversationId && !calls.snapshot().destination) calls.hangUp()
  }, [calls, conversationId])
  // Leaving Realtime mode in Settings ends the call.
  useEffect(() => {
    if (!realtimeMode && !chosenRef.current) calls.hangUp()
  }, [calls, realtimeMode])

  const inCall = call.state !== null
  useEffect(() => {
    if (!opts.voiceMode || inCall || realtimeMode || !voice?.autoSpeak) return
    const timer = setInterval(() => void pendingVoice({ action: 'poll' }), 2000)
    return () => {
      clearInterval(timer)
      stopPending()
    }
  }, [opts.voiceMode, inCall, realtimeMode, voice?.autoSpeak, pendingVoice, stopPending])
  const shownState: VoiceSessionState = call.state ? (call.state === 'connecting' ? 'thinking' : call.state) : state
  const destination = call.destination ?? call.end?.destination ?? null

  useEffect(
    () => () => {
      speaker.current?.speaker.dispose()
      speaker.current = null
      if (noticeTimer.current) clearTimeout(noticeTimer.current)
    },
    []
  )

  // The window stays up while it listens or reads, even when it loses focus; a call keeps it up until it ends.
  useEffect(() => {
    window.api.assistantHold('listening', inCall || shownState === 'listening' || shownState === 'transcribing')
    window.api.assistantHold('speaking', shownState === 'speaking')
  }, [inCall, shownState])

  return {
    state: shownState,
    mode: realtimeMode || chosen ? 'realtime' : 'agent',
    call: call.state,
    muted: call.muted,
    personSpeaking: call.personSpeaking,
    level,
    levels: useCallback(
      () => calls.levels() ?? { input: micLevel.current, output: speaker.current?.speaker.level() ?? 0 },
      [calls]
    ),
    notice,
    realtimeStartedAt: call.startedAt,
    caption,
    // The assistant's own conversation has no part in a call with another one.
    activity: destination ? voiceActivityForCall(activity) : activity,
    question: destination ? null : question,
    callEnd: call.end,
    destination,
    returning: call.returning,
    callNotices: call.notices,
    idleClosesAt: call.idleClosesAt,
    reads: voice?.autoSpeak ?? true,
    tap: useCallback(() => {
      // An open call takes the tap in any mode: a second microphone would send the same words elsewhere.
      if (calls.tap()) return
      setChosen(false)
      if (realtimeModeRef.current) {
        calls.call(null)
        return
      }
      calls.dismissEnd()
      dispatchRef.current({ type: 'tap' })
    }, [calls, setChosen]),
    setMuted: calls.setMuted,
    interrupt: useCallback(() => {
      if (calls.active()) calls.interrupt()
      else if (machine.current.state === 'speaking') dispatchRef.current({ type: 'tap' })
    }, [calls]),
    callConversation: useCallback(
      (target: string) => {
        // Only the call listens from here on.
        dispatchRef.current({ type: 'escape' })
        setChosen(true)
        calls.call(target)
      },
      [calls, setChosen]
    ),
    returnToAssistant: calls.returnToAssistant,
    redial: useCallback(() => {
      const last = calls.snapshot().end?.destination?.conversationId ?? null
      if (last !== null || !realtimeModeRef.current) setChosen(true)
      calls.call(last)
    }, [calls, setChosen]),
    dismissCall: useCallback(() => {
      if (calls.active()) return
      setChosen(false)
      calls.dismissEnd()
    }, [calls, setChosen]),
    keepCall: calls.keepAlive,
    hangUp: calls.hangUp,
    escape: useCallback(() => {
      if (calls.hangUp()) return true
      if (machine.current.state === 'idle') return false
      dispatchRef.current({ type: 'escape' })
      return true
    }, [calls]),
    dismissNotice: useCallback(() => showNotice(null), [showNotice]),
    setSubmit: useCallback((submit) => {
      submitRef.current = submit
    }, []),
  }
}

function settingsFor(current: { voice: AssistantVoiceSettings | null; locale: SupportedLocale }) {
  return { locale: current.locale, autoSpeak: current.voice?.autoSpeak ?? true }
}
