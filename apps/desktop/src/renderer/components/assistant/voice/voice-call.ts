/**
 * The assistant window's Realtime call: one at a time, with one destination. It opens calls with the assistant or
 * straight with a conversation, follows the route the main process confirms, and never lets a call that was
 * replaced or cancelled go on. Without React: the session hook subscribes to it.
 */
import type { VoiceNotice, VoiceRoute, VoiceTarget } from '../../../../shared/voice-chat'
import {
  type RealtimeClient,
  type RealtimeCloseReason,
  type RealtimeLevels,
  RealtimeStartError,
  type RealtimeState,
  type startRealtimeClient,
} from './realtime-client'

type StartOptions = Parameters<typeof startRealtimeClient>[0]

/** The Realtime client, with the parts that follow a route: optional, so a client without them still fits. */
export type RoutedRealtimeClient = RealtimeClient & { returnToAssistant?(): void }
export type StartRoutedRealtime = (
  opts: StartOptions & {
    conversationId?: string
    onRoute?(route: VoiceRoute): void
    onNotice?(notice: VoiceNotice): void
  }
) => Promise<RoutedRealtimeClient>

/** How the last call ended, or the code of the error that kept it from starting. */
export interface VoiceCallEnd {
  reason: RealtimeCloseReason | 'mic' | 'key-missing' | 'key-rejected' | 'bad-offer' | 'target'
  /** Null when it never connected. */
  startedAt: number | null
  endedAt: number
  /** Where it went, to call again: null for the assistant. */
  destination: VoiceDestination | null
}

/** A conversation the call goes to; `target` is null until the main process confirms it. */
export interface VoiceDestination {
  conversationId: string
  target: VoiceTarget | null
}

export interface VoiceCall {
  /** Null without a call. */
  state: RealtimeState | null
  startedAt: number | null
  muted: boolean
  /** The server hears the person. */
  personSpeaking: boolean
  /** When the call closes for silence, during its last seconds; null otherwise. */
  idleClosesAt: number | null
  /** The conversation the call goes to, or was asked to go to; null for the assistant. */
  destination: VoiceDestination | null
  /** The person asked to go back to the assistant and the main process has not confirmed it yet. */
  returning: boolean
  /** What the destination said while the call goes on, oldest first. */
  notices: VoiceNotice[]
  /** How the last call ended, until another starts or it is dismissed. */
  end: VoiceCallEnd | null
}

export const NO_VOICE_CALL: VoiceCall = {
  state: null,
  startedAt: null,
  muted: false,
  personSpeaking: false,
  idleClosesAt: null,
  destination: null,
  returning: false,
  notices: [],
  end: null,
}

/** A return to the assistant that nobody confirmed by then failed: the call is still where it was. */
export const RETURN_TIMEOUT_MS = 10_000
const MAX_NOTICES = 2

const START_ERRORS: ReadonlySet<string> = new Set(['mic', 'key-missing', 'key-rejected', 'bad-offer', 'network'])

export interface VoiceCallsDeps {
  start: StartRoutedRealtime
  deviceId(): string | null
  /** A call is about to open. */
  onStart(): void
  /** The open call changed destination: what the screen shows of the previous one is over. */
  onRouteChange(): void
  onTranscript: NonNullable<StartOptions['onTranscript']>
  onTool: NonNullable<StartOptions['onTool']>
  /** The call ended, by itself or not. */
  onEnd(): void
  /** A code of `assistant.voice.notice.*`. */
  onNotice(code: string): void
}

export interface VoiceCalls {
  snapshot(): VoiceCall
  subscribe(listener: () => void): () => void
  /** A call is open or opening. */
  active(): boolean
  /**
   * Calls a conversation, or the assistant with null. A connected client can move without reopening the microphone.
   */
  call(conversationId: string | null): void
  /** Sends the open call back to the assistant; the destination changes once the main process confirms it. */
  returnToAssistant(): void
  /** Mutes, unmutes or interrupts the open call; false without one. */
  tap(): boolean
  setMuted(muted: boolean): void
  interrupt(): void
  keepAlive(): void
  /** Ends the call, also while it still connects; false without one. */
  hangUp(): boolean
  /** Forgets how the last call ended. */
  dismissEnd(): void
  /** Both loudnesses now; null without an open call. */
  levels(): RealtimeLevels | null
}

interface Attempt {
  controller: AbortController
  requested: string | null
  route: VoiceRoute | null
  client: RoutedRealtimeClient | null
  /** It closed before the client was handed over. */
  closed: RealtimeCloseReason | null
  over: boolean
}

export function createVoiceCalls(deps: VoiceCallsDeps): VoiceCalls {
  let call = NO_VOICE_CALL
  let latest: Attempt | null = null
  /** The last attempt's start, settled: the next one waits for it, so its late close cannot end the new call. */
  let settled: Promise<void> = Promise.resolve()
  let returnTimer: ReturnType<typeof setTimeout> | null = null
  const listeners = new Set<() => void>()

  const update = (patch: Partial<VoiceCall>) => {
    call = { ...call, ...patch }
    for (const listener of listeners) listener()
  }
  const stopWaitingForReturn = () => {
    if (returnTimer) clearTimeout(returnTimer)
    returnTimer = null
  }
  const active = () => latest !== null && !latest.over
  const live = (attempt: Attempt) => latest === attempt && !attempt.over

  const end = (attempt: Attempt, reason: VoiceCallEnd['reason']) => {
    if (!live(attempt)) return
    attempt.over = true
    stopWaitingForReturn()
    const { startedAt, destination } = call
    update({ ...NO_VOICE_CALL, end: { reason, startedAt, endedAt: Date.now(), destination } })
    deps.onEnd()
  }

  const connect = async (attempt: Attempt) => {
    if (!live(attempt)) return
    const { requested } = attempt
    try {
      const client = await deps.start({
        signal: attempt.controller.signal,
        deviceId: deps.deviceId(),
        ...(requested === null ? {} : { conversationId: requested }),
        onState: (state) => {
          if (live(attempt)) update({ state })
        },
        onError: (code) => {
          if (!live(attempt)) return
          if (call.returning) {
            stopWaitingForReturn()
            update({ returning: false })
          }
          deps.onNotice(
            code === 'transfer' ? 'realtime-target' : code === 'network' ? 'realtime-network' : 'realtime-error'
          )
        },
        onClosed: (reason) => {
          // Before the client is handed over, the rejected start says more about what went wrong.
          if (attempt.client) end(attempt, reason)
          else attempt.closed = reason
        },
        onTranscript: (transcript) => {
          if (live(attempt)) deps.onTranscript(transcript)
        },
        onTool: (event) => {
          if (live(attempt)) deps.onTool(event)
        },
        onPersonSpeaking: (personSpeaking) => {
          if (live(attempt)) update({ personSpeaking })
        },
        onIdleWarning: (idleClosesAt) => {
          if (live(attempt)) update({ idleClosesAt })
        },
        onRoute: (route) => {
          if (!live(attempt)) return
          const moved = attempt.route !== null
          attempt.route = route
          stopWaitingForReturn()
          const { target } = route
          // A call that opened elsewhere is refused below: until then the screen keeps what was asked for.
          if (moved || (target?.conversationId ?? null) === requested)
            update({
              destination: target && { conversationId: target.conversationId, target },
              returning: false,
              notices: [],
            })
          if (moved) deps.onRouteChange()
        },
        onNotice: (notice) => {
          if (!live(attempt) || !notice.text.trim() || notice.routeId !== attempt.route?.routeId) return
          update({ notices: [...call.notices, notice].slice(-MAX_NOTICES) })
        },
      })
      if (!live(attempt)) {
        client.close()
        return
      }
      if (attempt.closed) {
        end(attempt, attempt.closed)
        return
      }
      // Without a confirmed route to the conversation asked for, the words would go somewhere else.
      if (requested !== null && attempt.route?.target?.conversationId !== requested) {
        end(attempt, 'target')
        client.close()
        deps.onNotice('realtime-target')
        return
      }
      attempt.client = client
      update({ startedAt: client.startedAt, muted: client.muted })
    } catch (error) {
      if (!live(attempt)) return
      const code = error instanceof RealtimeStartError ? error.code : 'network'
      const reason = START_ERRORS.has(code) ? code : requested === null ? 'network' : 'target'
      end(attempt, reason as VoiceCallEnd['reason'])
      deps.onNotice(`realtime-${reason}`)
    }
  }

  const open = (conversationId: string | null) => {
    const attempt: Attempt = {
      controller: new AbortController(),
      requested: conversationId,
      route: null,
      client: null,
      closed: null,
      over: false,
    }
    latest = attempt
    update({
      ...NO_VOICE_CALL,
      state: 'connecting',
      destination: conversationId === null ? null : { conversationId, target: null },
    })
    deps.onStart()
    settled = settled.then(() => connect(attempt))
  }

  // The client owns the microphone before its start promise settles.
  const stop = (attempt: Attempt) => {
    if (attempt.client) attempt.client.close()
    else attempt.controller.abort()
  }

  /** Ends the current attempt without showing how: another one takes its place. */
  const replace = () => {
    const attempt = latest
    if (!attempt || attempt.over) return
    attempt.over = true
    stopWaitingForReturn()
    stop(attempt)
  }

  const startCall = (conversationId: string | null) => {
    if (active()) {
      const going = call.returning ? null : (call.destination?.conversationId ?? null)
      if (going === conversationId) return
      if (latest?.client) {
        if (conversationId === null) return returnToAssistant()
        if (!latest.client.transferTo || call.returning) return deps.onNotice('realtime-target')
        latest.client.transferTo(conversationId)
        return
      }
      replace()
    }
    open(conversationId)
  }

  const client = () => (active() ? (latest?.client ?? null) : null)
  const setMuted = (muted: boolean) => {
    const current = client()
    if (!current) return
    current.setMuted(muted)
    update({ muted: current.muted })
  }

  function returnToAssistant() {
    const current = client()
    if (!current || !call.destination || call.returning) return
    if (!current.returnToAssistant) return deps.onNotice('realtime-return')
    update({ returning: true })
    returnTimer = setTimeout(() => {
      returnTimer = null
      update({ returning: false })
      deps.onNotice('realtime-return')
    }, RETURN_TIMEOUT_MS)
    current.returnToAssistant()
  }

  return {
    snapshot: () => call,
    subscribe(listener) {
      listeners.add(listener)
      return () => void listeners.delete(listener)
    },
    active,
    call: startCall,
    returnToAssistant,
    tap() {
      if (!active()) return false
      if (call.state === 'speaking') client()?.interrupt()
      else setMuted(!call.muted)
      return true
    },
    setMuted,
    interrupt: () => client()?.interrupt(),
    keepAlive: () => client()?.keepAlive(),
    hangUp() {
      const attempt = latest
      if (!attempt || attempt.over) return false
      stop(attempt)
      end(attempt, 'hangup')
      return true
    },
    dismissEnd() {
      if (call.end) update({ end: null })
    },
    levels: () => client()?.levels() ?? null,
  }
}
