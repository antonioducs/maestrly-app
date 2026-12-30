/**
 * The Realtime voice of the assistant window: a WebRTC call with OpenAI, set up through the main process (which holds
 * the key). Full duplex: the microphone stays open for the whole call and the server's turn detection takes the
 * turns, so the person talks over the voice to interrupt it. Tool calls go to the main process, which hands the
 * person's words to the assistant conversation.
 */
import { openMicStream } from '@/lib/mic-recorder'
import { voiceOptionRef, type VoiceNotice, type VoiceRoute, type VoiceToolInput } from '../../../../shared/voice-chat'
import { RealtimeHandoff } from './realtime-handoff'
import { spokenTransfer } from './spoken-transfer'
import { RealtimeInput } from './realtime-input'
import {
  allowedTool,
  announcement,
  generation,
  handoffResult,
  parseObject,
  RealtimeHistory,
  serverEvent,
  spokenQuestion,
} from './realtime-protocol'

export type RealtimeState = 'connecting' | 'listening' | 'thinking' | 'speaking' | 'muted'

/** Why the call ended: the person hung up, nobody talked for two minutes, the connection failed, or the voice did not stop. */
export type RealtimeCloseReason = 'hangup' | 'idle' | 'network' | 'error'

/** What was said, as the server transcribes it: the person's turn once it ends, the voice's words as it says them. */
export interface RealtimeTranscript {
  who: 'you' | 'voice'
  id: string
  /** Everything heard of this turn so far. */
  text: string
  final: boolean
  /** When the person's turn ended (`you` only): a voice that started after it already answered it. */
  turnEndedAt?: number
}

/** A tool the voice calls: once when it starts, once with its output. */
export interface RealtimeToolEvent {
  callId: string
  name: string
  args: Record<string, unknown>
  done: boolean
  output?: string
}

export interface RealtimeLevels {
  /** The microphone's loudness (RMS, 0–1); 0 while muted. */
  input: number
  /** The voice's loudness as it plays. */
  output: number
}

export interface RealtimeClient {
  readonly startedAt: number
  readonly muted: boolean
  /** Mutes or unmutes the microphone; the call goes on. */
  setMuted(muted: boolean): void
  /** Stops the voice at once. */
  interrupt(): void
  /** Move the current call to the exact conversation selected in the main window. */
  transferTo?(conversationId: string): void
  /** Switch the live call back to the global assistant without handing it any previous speech. */
  returnToAssistant(): void
  /** Counts as someone talking: the two minutes of silence start over. */
  keepAlive(): void
  levels(): RealtimeLevels
  close(): void
}

export class RealtimeStartError extends Error {
  constructor(readonly code: string) {
    super(code)
  }
}

/** The session closes after two minutes without anyone talking. */
export const REALTIME_IDLE_CLOSE_MS = 120_000
/** How long before that the window says the call is about to end. */
export const REALTIME_IDLE_WARN_MS = 15_000
/** After an interruption, audio still playing past this closes the call: the voice must stop. */
const INTERRUPT_GRACE_MS = 300
/** The voice plays through the speakers while the microphone is open: without echo cancellation it hears itself. */
const CALL_AUDIO: MediaTrackConstraints = { echoCancellation: true, noiseSuppression: true, autoGainControl: true }

/** Loudness meters for the call's two streams; none where Web Audio is missing. */
function createMeters(input: MediaStream) {
  if (typeof AudioContext === 'undefined') return null
  let context: AudioContext
  try {
    context = new AudioContext()
  } catch {
    return null
  }
  const analyser = () => {
    const node = context.createAnalyser()
    node.fftSize = 512
    return node
  }
  const buffer = new Float32Array(512)
  const rms = (node: AnalyserNode | null) => {
    if (!node) return 0
    node.getFloatTimeDomainData(buffer)
    let sum = 0
    for (const value of buffer) sum += value * value
    return Math.sqrt(sum / buffer.length)
  }
  const mic = analyser()
  context.createMediaStreamSource(input).connect(mic)
  let voice: AnalyserNode | null = null
  return {
    attachOutput(stream: MediaStream) {
      if (voice || !stream.getAudioTracks().length) return
      voice = analyser()
      // Only measured: the audio element plays it.
      context.createMediaStreamSource(stream).connect(voice)
    },
    read: (): RealtimeLevels => ({ input: rms(mic), output: rms(voice) }),
    close: () => void context.close().catch(() => {}),
  }
}

export async function startRealtimeClient(opts: {
  signal?: AbortSignal
  deviceId?: string | null
  conversationId?: string
  onRoute?(route: VoiceRoute): void
  onNotice?(notice: VoiceNotice): void
  onState(state: RealtimeState): void
  onError(code: string): void
  onClosed(reason: RealtimeCloseReason): void
  onTranscript?(transcript: RealtimeTranscript): void
  onTool?(event: RealtimeToolEvent): void
  /** The server hears the person (between the start and the end of their speech). */
  onPersonSpeaking?(speaking: boolean): void
  /** When the call will close for silence, from 15 s before; null once someone talks again. */
  onIdleWarning?(closesAt: number | null): void
}): Promise<RealtimeClient> {
  opts.onState('connecting')
  const stream = await openMicStream(opts.deviceId, CALL_AUDIO, opts.signal).catch(() => {
    opts.signal?.throwIfAborted()
    throw new RealtimeStartError('mic')
  })
  // getUserMedia cannot be cancelled while the system permission prompt is open.
  const [track] = stream.getAudioTracks()
  if (!track || opts.signal?.aborted) {
    for (const t of stream.getTracks()) t.stop()
    opts.signal?.throwIfAborted()
    throw new RealtimeStartError('mic')
  }
  const peer = new RTCPeerConnection()
  const audio = new Audio()
  audio.autoplay = true
  const meters = createMeters(stream)
  peer.ontrack = (event) => {
    const remote = event.streams[0] ?? new MediaStream([event.track])
    audio.srcObject = remote
    void audio.play().catch(() => {})
    meters?.attachOutput(remote)
  }
  peer.addTrack(track, stream)
  const channel = peer.createDataChannel('oai-events')

  let closed = false
  let connected = false
  let state: RealtimeState = 'connecting'
  let muted = false
  /** The server hears the person talking (between speech_started and speech_stopped). */
  let personSpeaking = false
  let speakingItem: string | undefined
  let route: VoiceRoute | undefined
  let unsubscribe: (() => void) | undefined
  const input = new RealtimeInput()
  // Order actionable speech by its audio turn. Status queries and agent execution never block the microphone.
  let instructionReady = Promise.resolve()
  const history = new RealtimeHistory()
  const partial = new Map<string, string>()
  const seenCalls = new Set<string>()
  const tools = new Map<
    string,
    { tool: RealtimeToolEvent; pending: ReturnType<typeof generation> | null; silent: boolean }
  >()
  let transferring = false
  let handoff: RealtimeHandoff | undefined
  let confirmation: { after: number; answering: boolean; promptId?: string } | undefined
  let dueId: string | undefined
  let reading:
    | {
        promptId: string
        responseId?: string
        completed: boolean
        played: boolean
        started: boolean
        notice: ReturnType<typeof announcement>
      }
    | undefined
  const finishPrompt = () => {
    if (!reading?.completed || !reading.played || personSpeaking || interrupted) return
    confirmation = { after: input.position, answering: false, promptId: reading.promptId }
    reading = undefined
  }
  // Generation and playback can finish in either order. An empty ID means the event omitted it.
  let response: ReturnType<typeof generation> | null = null
  let playing: string | null = null
  let waiting = false
  let interrupted = false
  let announcing: string | undefined
  let reply = false
  let questionDue: ReturnType<typeof announcement> | undefined
  const announcements: ReturnType<typeof announcement>[] = []
  let lastActivity = Date.now()
  let idleWarning: number | null = null
  let interruptTimer: ReturnType<typeof setTimeout> | null = null

  const current = (): RealtimeState => {
    if (personSpeaking && !muted) return 'listening'
    if (playing !== null) return 'speaking'
    if (muted) return 'muted'
    return tools.size || transferring || waiting || response !== null ? 'thinking' : 'listening'
  }
  const refresh = () => {
    if (closed || !connected) return
    const next = current()
    if (next === state) return
    state = next
    opts.onState(next)
  }
  const send = (event: Record<string, unknown>) => {
    if (channel.readyState === 'open') channel.send(JSON.stringify(event))
  }
  // A rejected deletion/update would leave the old destination in context. Tag those operations so we can fail closed.
  const sendBoundary = (event: Record<string, unknown>) =>
    send({ ...event, event_id: `handoff_${crypto.randomUUID()}` })
  const abort = () => close('hangup')
  const close = (reason: RealtimeCloseReason) => {
    if (closed) return
    closed = true
    handoff?.cancel()
    opts.signal?.removeEventListener('abort', abort)
    peer.ontrack = null
    clearInterval(idleTimer)
    if (interruptTimer) clearTimeout(interruptTimer)
    unsubscribe?.()
    response?.settle()
    input.clear()
    tools.clear()
    try {
      channel.close()
    } catch {
      /* already closed */
    }
    peer.close()
    for (const t of stream.getTracks()) t.stop()
    audio.srcObject = null
    meters?.close()
    if (route) window.api.assistantRealtimeStop(route.routeId)
    else if (connected) window.api.assistantRealtimeStop()
    opts.onClosed(reason)
  }

  const checkIdle = () => {
    if (closed || !connected) return
    const busy = playing !== null || tools.size || transferring || personSpeaking
    const closesAt = lastActivity + REALTIME_IDLE_CLOSE_MS
    if (!busy && Date.now() >= closesAt) return close('idle')
    const warning = !busy && closesAt - Date.now() <= REALTIME_IDLE_WARN_MS ? closesAt : null
    if (warning === idleWarning) return
    idleWarning = warning
    opts.onIdleWarning?.(warning)
  }

  // Reserve the slot before sending. In particular, response.done can precede the last audio by seconds.
  const flush = () => {
    if (closed || channel.readyState !== 'open' || personSpeaking || tools.size || transferring) return
    if (waiting || response || playing !== null || interrupted) return
    // Speak the delivery receipt first. Questions take precedence over other queued notices.
    const next = reply ? undefined : (questionDue ?? announcements.shift())
    if (!reply && !next) return
    if (next && next === questionDue) {
      questionDue = undefined
      if (next.conversation === 'auto') {
        if (dueId) reading = { promptId: dueId, completed: false, started: false, played: false, notice: next }
        else confirmation = { after: input.position, answering: false }
      }
      dueId = undefined
    }
    waiting = true
    announcing = next?.conversation
    send(next ? { type: 'response.create', response: next } : { type: 'response.create' })
    reply = false
  }

  const cancelTools = (bargeIn = false) => {
    for (const work of tools.values()) {
      // A completed request can still be waiting for transcription or its receipt. Only silence its follow-up.
      if (bargeIn && work.tool.name === 'ask_assistant' && (!work.pending || work.pending.completed)) {
        work.silent = true
      } else {
        opts.onTool?.({ ...work.tool, done: true, output: '{"error":"Interrupted"}' })
      }
    }
    tools.clear()
  }

  const interrupt = (manual = true) => {
    if (closed) return
    interrupted = true
    if (reading && !manual) {
      questionDue = reading.notice
      dueId = reading.promptId
    }
    reading = undefined
    history.interrupt()
    response?.settle()
    audio.muted = true
    if (manual && (response !== null || waiting)) send({ type: 'response.cancel' })
    if (!manual) waiting = false
    reply = false
    partial.clear()
    cancelTools(!manual && personSpeaking)
    if (manual) {
      questionDue = undefined
      dueId = undefined
      announcements.length = 0
      input.discard()
      if (playing !== null) {
        send({ type: 'output_audio_buffer.clear' })
        if (interruptTimer) clearTimeout(interruptTimer)
        const cancelled = playing
        interruptTimer = setTimeout(() => {
          if (playing === cancelled) close('error')
        }, INTERRUPT_GRACE_MS)
      }
    }
    refresh()
  }

  const switchRoute = async (next: NonNullable<ReturnType<typeof handoffResult>>, announce: boolean) => {
    if (!route) return false
    transferring = true
    track.enabled = false
    const pending = new RealtimeHandoff(send, next.session)
    handoff = pending
    let committed = false
    try {
      interrupt()
      input.clear()
      instructionReady = Promise.resolve()
      confirmation = undefined
      if (personSpeaking) opts.onPersonSpeaking?.(false)
      personSpeaking = false
      speakingItem = undefined
      if ((await pending.install(history)) && !closed) {
        committed = await window.api.assistantVoiceCommit(route.routeId, next.route.routeId).catch(() => false)
      }
      if (!committed && !closed) pending.restore(next.previous)
    } catch {
      // A disconnected channel must not publish a new destination.
    } finally {
      handoff = undefined
      transferring = false
      if (!closed) track.enabled = !muted
    }
    if (closed) {
      if (committed) window.api.assistantRealtimeStop(next.route.routeId)
      return false
    }
    if (announce) interrupted = false
    if (!committed) {
      opts.onError('transfer')
      if (announce) announcements.push(announcement({ transferFailed: true }))
      return false
    }
    route = next.route
    opts.onRoute?.(route)
    if (announce) {
      announcements.push(
        announcement({
          destination: route.target?.name ?? 'Maestrly assistant',
          workspace: route.target?.workspaceName,
          computer: route.target?.hostName,
        })
      )
    }
    return true
  }

  const runTool = async (name: string, callId: string, json: string, fromButton = false, conversationId?: string) => {
    if (closed || !callId || seenCalls.has(callId)) return
    seenCalls.add(callId)
    if (transferring || !allowedTool(name, route)) return
    if (!fromButton && (interrupted || announcing || personSpeaking || (route && !input.available))) return
    const answer = name === 'answer_confirmation' ? confirmation : undefined
    if (route && name === 'answer_confirmation' && (!answer || answer.answering || !input.freshSince(answer.after)))
      return
    const args = json.length <= 20_000 && parseObject(json)
    if (!args) return
    const source = route
    const requestId = crypto.randomUUID()
    const tool = { name, callId, args, done: false }
    let changingRoute = name === 'transfer_call' || name === 'return_to_assistant'
    const work = { tool, pending: response, silent: false }
    tools.set(callId, work)
    opts.onTool?.(tool)
    refresh()
    const words = fromButton ? Promise.resolve([]) : input.take()
    if (name === 'ask_assistant') {
      instructionReady = Promise.all([instructionReady, words, work.pending?.done]).then(() => undefined)
      await instructionReady
    } else if (work.pending && !fromButton) await work.pending.done
    const batch = await words
    if (closed || (!tools.has(callId) && !work.silent) || source !== route) return
    if (transferring) {
      tools.delete(callId)
      opts.onTool?.({ ...tool, done: true, output: '{"error":"Transfer in progress"}' })
      return
    }
    // Probe a possible transfer and let main run the original tool on a miss, under the same request ID.
    let fallback: VoiceToolInput['fallback']
    if (
      source &&
      batch?.length === 1 &&
      (name === 'ask_assistant' || name === 'maestrly_overview' || name === 'transfer_call')
    ) {
      const query = spokenTransfer(batch[0].text)
      const selected =
        name === 'transfer_call' &&
        typeof args.query === 'string' &&
        (/^(local|host|bot):/i.test(args.query.trim()) || voiceOptionRef(args.query))
      if (query && !selected) {
        if (work.silent) {
          opts.onTool?.({ ...tool, done: true, output: '{"error":"Interrupted"}' })
          return
        }
        if (name !== 'transfer_call') fallback = name
        name = 'transfer_call'
        json = JSON.stringify({ query })
        changingRoute = true
      }
    }
    let output: string
    if (!batch) {
      output = '{"error":"The audio was not saved. Ask the person to repeat."}'
    } else if (answer && (confirmation !== answer || answer.answering)) {
      output = '{"error":"The confirmation changed. Wait for a new spoken answer."}'
    } else {
      if (changingRoute) transferring = true
      if (answer) answer.answering = true
      try {
        output =
          conversationId && source
            ? await window.api.assistantVoiceConnect(source.routeId, conversationId)
            : await window.api.assistantRealtimeTool({
                name,
                arguments: json,
                ...(fallback && { fallback }),
                ...(answer?.promptId && { promptId: answer.promptId }),
                heard: batch.map((item) => item.text),
                ...(source && { routeId: source.routeId, requestId, transcriptIds: batch.map((item) => item.id) }),
              })
      } catch {
        output = '{"error":"The voice tool failed. Do not retry automatically."}'
      }
      if (answer) answer.answering = false
      if (changingRoute) transferring = false
    }
    const result = parseObject(output)
    const next = changingRoute && result && handoffResult(result)
    if (closed || source !== route) return
    if (fallback && !next && (result?.status || result?.needsYou)) {
      name = fallback
      changingRoute = false
    }
    if (
      answer &&
      confirmation === answer &&
      (result?.status === 'answered' || (answer.promptId && result?.status !== 'waiting'))
    )
      confirmation = undefined
    if (work.silent) {
      opts.onTool?.({ ...tool, done: true, output })
      return
    }
    const currentCall = tools.delete(callId)
    const expected =
      next &&
      (name === 'return_to_assistant'
        ? next.route.target === null
        : next.route.target && (!conversationId || next.route.target.conversationId === conversationId))
    if (currentCall && next && expected && next.route.routeId !== source?.routeId) {
      const moved = await switchRoute(next, !interrupted && !personSpeaking)
      if (closed) return
      opts.onTool?.({
        ...tool,
        name,
        done: true,
        output: moved ? '{"transferred":true}' : '{"error":"Transfer failed"}',
      })
    } else if (currentCall) {
      if (changingRoute && !result?.error) output = '{"error":"Invalid transfer. The call has not moved."}'
      if (
        result?.needsConfirmation &&
        !source?.target &&
        !questionDue &&
        (name === 'ask_assistant' || name === 'answer_confirmation')
      ) {
        confirmation = { after: input.position, answering: false }
      }
      opts.onTool?.({ ...tool, name, done: true, output })
      if (fromButton) {
        opts.onError('transfer')
      } else {
        const id = source ? crypto.randomUUID().replaceAll('-', '') : undefined
        if (id) history.remember(id)
        send({ type: 'conversation.item.create', item: { id, type: 'function_call_output', call_id: callId, output } })
        reply = true
      }
    } else if (!changingRoute) return
    lastActivity = Date.now()
    flush()
    refresh()
    checkIdle()
  }

  const transcribe = (who: 'you' | 'voice', id: string, text: string, final: boolean) => {
    if (who === 'voice' && (interrupted || personSpeaking)) return
    const utterance = who === 'you' ? input.add(id) : undefined
    if (who === 'you' && !utterance) return
    if (final) partial.delete(id)
    else partial.set(id, text)
    text = text.trim()
    const routeId = route?.routeId
    if (final && who === 'you') {
      void input
        .complete(id, text, routeId ? (words) => window.api.assistantVoiceTranscript({ routeId, ...words }) : undefined)
        .catch(() => {
          if (!closed && routeId === route?.routeId) opts.onError('error')
        })
    }
    if (!text) return
    opts.onTranscript?.({ who, id, text, final, ...(utterance && { turnEndedAt: utterance.turnEndedAt }) })
  }

  channel.onopen = flush
  channel.addEventListener('message', ({ data }) => {
    if (closed) return
    const event = serverEvent(data)
    if (!event || handoff?.accept(event, history) || !history.accept(event, sendBoundary)) return
    // Do not mix a turn that raced the microphone pause into the proposed destination.
    if (handoff && event.type === 'input_audio_buffer.committed') handoff.cancel()
    const id = event.item_id
    const responseId = event.response_id ?? event.response?.id
    switch (event.type) {
      case 'input_audio_buffer.speech_started':
        // Server VAD cancels the response and clears its audio. Invalidate any pending local follow-up too.
        personSpeaking = true
        speakingItem = id
        interrupt(false)
        lastActivity = Date.now()
        opts.onPersonSpeaking?.(true)
        break
      case 'input_audio_buffer.speech_stopped':
        if (id && speakingItem && id !== speakingItem) return
        personSpeaking = false
        speakingItem = undefined
        interrupted = false
        announcing = undefined
        waiting = true
        lastActivity = Date.now()
        input.stopped(id)
        opts.onPersonSpeaking?.(false)
        break
      case 'input_audio_buffer.committed':
        if (id) input.add(id)
        if (!personSpeaking) interrupted = false
        announcing = undefined
        break
      case 'conversation.item.input_audio_transcription.delta':
        if (id) transcribe('you', id, (partial.get(id) ?? '') + (event.delta ?? ''), false)
        break
      case 'conversation.item.input_audio_transcription.completed':
        if (id) transcribe('you', id, event.transcript ?? '', true)
        break
      case 'conversation.item.input_audio_transcription.failed':
        if (id) transcribe('you', id, '', true)
        break
      case 'response.output_audio_transcript.delta':
      case 'response.audio_transcript.delta':
        if (id) transcribe('voice', id, (partial.get(id) ?? '') + (event.delta ?? ''), false)
        break
      case 'response.output_audio_transcript.done':
      case 'response.audio_transcript.done':
        if (id) transcribe('voice', id, event.transcript ?? partial.get(id) ?? '', true)
        break
      case 'response.created':
        if (response) {
          if (response.id && response.id === responseId) return
          // A replacement generation is not proof the previous one completed successfully.
          response.settle()
          if (!history.stale(response.id)) cancelTools()
        }
        response = generation(responseId)
        if (reading && announcing === 'auto') reading.responseId = responseId
        if (announcing && responseId) history.announce(responseId, announcing)
        if (interrupted) {
          history.interrupt()
          send({ type: 'response.cancel' })
        }
        waiting = false
        break
      case 'response.done':
        if (response?.id && responseId && response.id !== responseId) return
        if (history.stale(responseId) && !response) return
        if (!response) waiting = false
        if (response) {
          response.completed = !event.response?.status || event.response.status === 'completed'
          if (reading && response.completed && responseId && responseId === reading.responseId) {
            reading.completed = true
            finishPrompt()
          }
          response.settle()
        }
        response = null
        if (!history.stale(responseId)) {
          if (event.response?.status && event.response.status !== 'completed') interrupt(false)
          else if (!announcing && !interrupted) input.discard()
        }
        announcing = undefined
        lastActivity = Date.now()
        break
      case 'output_audio_buffer.started':
        if (interrupted || personSpeaking) return
        audio.muted = false
        if (reading && responseId && responseId === reading.responseId) reading.started = true
        playing = responseId ?? ''
        lastActivity = Date.now()
        break
      case 'output_audio_buffer.stopped':
      case 'output_audio_buffer.cleared':
        if (playing && responseId && playing !== responseId) return
        if (playing === null && history.stale(responseId)) return
        if (reading?.started && reading.responseId === responseId && event.type === 'output_audio_buffer.stopped') {
          reading.played = true
          finishPrompt()
        }
        playing = null
        lastActivity = Date.now()
        if (interruptTimer) clearTimeout(interruptTimer)
        interruptTimer = null
        break
      case 'response.function_call_arguments.done':
        if (responseId && response?.id && response.id !== responseId) return
        void runTool(event.name ?? '', event.call_id ?? '', event.arguments ?? '{}')
        break
      case 'error':
        if (event.error?.event_id?.startsWith('handoff_')) return close('error')
        waiting = false
        opts.onError(event.error?.code ?? 'error')
        break
    }
    flush()
    refresh()
    checkIdle()
  })
  peer.addEventListener('connectionstatechange', () => {
    if (closed) return
    if (peer.connectionState === 'failed') {
      opts.onError('network')
      close('network')
    } else if (peer.connectionState === 'closed') close('network')
  })

  // Every second, so the warning counts down and the call closes on time.
  const idleTimer = setInterval(checkIdle, 1000)
  opts.signal?.addEventListener('abort', abort, { once: true })

  try {
    const offer = await peer.createOffer()
    if (closed) throw new RealtimeStartError('network')
    await peer.setLocalDescription(offer)
    if (closed) throw new RealtimeStartError('network')
    const result = await window.api.assistantRealtimeStart(
      peer.localDescription?.sdp ?? offer.sdp ?? '',
      opts.conversationId
    )
    if (!result.ok) throw new RealtimeStartError(result.error)
    route = result.route
    if (closed) {
      if (route) window.api.assistantRealtimeStop(route.routeId)
      throw new RealtimeStartError('network')
    }
    await peer.setRemoteDescription({ type: 'answer', sdp: result.answerSdp })
    if (closed) throw new RealtimeStartError('network')
  } catch (error) {
    close('network')
    throw error instanceof RealtimeStartError ? error : new RealtimeStartError('network')
  }
  connected = true
  lastActivity = Date.now()
  refresh()

  if (route) {
    opts.onRoute?.(route)
    unsubscribe = window.api.onAssistantVoiceNotice((notice) => {
      if (
        closed ||
        transferring ||
        notice?.routeId !== route?.routeId ||
        typeof notice.text !== 'string' ||
        !notice.text.trim()
      )
        return
      opts.onNotice?.(notice)
      if (notice.kind === 'question') {
        confirmation = undefined
        reading = undefined
        dueId = notice.promptId
        const question = !route?.target && spokenQuestion(notice.text)
        questionDue = announcement(question ? { needsConfirmation: question } : { card: notice.text.slice(0, 500) })
      } else {
        if (
          notice.kind === 'progress' &&
          (!route?.target?.maestro ||
            state !== 'listening' ||
            personSpeaking ||
            input.available ||
            interrupted ||
            questionDue ||
            announcements.length)
        )
          return
        announcements.push(announcement({ notice: notice.text.slice(0, 500) }))
      }
      flush()
      refresh()
    })
  }

  return {
    startedAt: Date.now(),
    get muted() {
      return muted
    },
    setMuted(next) {
      if (closed || next === muted) return
      muted = next
      // A muted track sends silence: the server's turn detection ends any turn in progress.
      track.enabled = !next && !handoff
      lastActivity = Date.now()
      refresh()
      checkIdle()
    },
    interrupt,
    transferTo(conversationId) {
      if (closed || !route || transferring) return opts.onError('transfer')
      void runTool('transfer_call', crypto.randomUUID(), '{}', true, conversationId)
    },
    returnToAssistant() {
      if (closed || !route?.target || transferring) return
      void runTool('return_to_assistant', crypto.randomUUID(), '{}', true)
    },
    keepAlive() {
      lastActivity = Date.now()
      checkIdle()
    },
    levels() {
      const levels = meters?.read() ?? { input: 0, output: 0 }
      return muted ? { ...levels, input: 0 } : levels
    },
    close: () => close('hangup'),
  }
}
