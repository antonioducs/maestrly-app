/**
 * The assistant's voice, tap to talk: listen until the person stops, transcribe, send, then read the answer aloud
 * sentence by sentence while it streams. A tap stops the reading (the turn goes on in writing) and Esc stops it all.
 * Pure: the session hook runs the effects.
 */
import type { SupportedLocale } from '../../../../shared/locale'
import { SentenceChunker, toSpeakable } from '../../../../shared/speakable'
import { isPendingReply, pendingLookup, type PendingUpdate } from '../../../../shared/voice-chat'

/** Marks a message the person spoke, as dictation does. */
export const VOICE_MARKER = '🎙 '

export type VoiceState = 'idle' | 'listening' | 'transcribing' | 'thinking' | 'speaking' | 'error'

export type VoiceEvent =
  | {
      type: 'pending'
      id?: string
      speech: string
      standalone: boolean
      localQuestion?: PendingUpdate['localQuestion']
      options?: string[]
    }
  | { type: 'tap' }
  | { type: 'speech-end' }
  | { type: 'no-speech' }
  | { type: 'mic-failed' }
  | { type: 'transcribed'; text: string }
  | { type: 'transcribe-failed'; error: string }
  | { type: 'reply-delta'; text: string }
  | { type: 'turn-ended' }
  | { type: 'speech-queue-empty' }
  | { type: 'speech-failed'; error: string }
  | { type: 'question-gone'; id: string }
  | { type: 'escape' }

export type VoiceEffect =
  | 'start-mic'
  | 'stop-mic'
  | 'cancel-mic'
  | 'stop-speaking'
  | { pendingId: string; text: string }
  | { submit: string }
  | { speak: string }
  | { notice: string }
  | 'stop-prompt'

export interface VoiceMachine {
  state: VoiceState
  locale: SupportedLocale
  autoSpeak: boolean
  /** The answer's Markdown after the last block already read, and how many of its sentences were read. */
  pending: string
  pendingSpoken: number
  lastSpoken: string | null
  /** The turn ended while its last sentences are still being read. */
  turnEnded: boolean
  /** Reading failed this turn: the rest of the answer stays in the chat. */
  muted: boolean
  /** Only a prompt issued by main can start an answer recording. */
  question: {
    pendingId: string
    localQuestion?: PendingUpdate['localQuestion']
    options: string[]
  } | null
}

export function shouldPollPending(m: VoiceMachine, following: boolean, until: number, now: number) {
  // A stopped session has no deadline, even if the agent continues the turn in writing.
  if (!m.autoSpeak || m.muted || !until) return false
  if (m.question) return true // Revalidate even during recording and transcription.
  return (following || now < until) && (m.state === 'thinking' || m.state === 'speaking' || m.state === 'idle')
}

export function requestsPending(text: string, recent: { until: number; options: string[] } | undefined, now: number) {
  return pendingLookup(text) || (!!recent && now < recent.until && isPendingReply(text, recent.options))
}

export function missingQuestion(m: VoiceMachine, conversationId: string, questions: { toolCallId: string }[]) {
  const local = m.question?.localQuestion
  return local?.conversationId === conversationId && !questions.some((q) => q.toolCallId === local.toolCallId)
}

export function createVoiceMachine(opts: { locale: SupportedLocale; autoSpeak: boolean }): VoiceMachine {
  return {
    state: 'idle',
    ...opts,
    pending: '',
    pendingSpoken: 0,
    lastSpoken: null,
    turnEnded: false,
    muted: false,
    question: null,
  }
}

const FENCE_LINE = /^\s*(`{3,}|~{3,})/

/**
 * Where the complete blocks of streamed Markdown end: after its last blank line or closing fence outside a code
 * block (0 when none), and whether the text after it is inside an open fence.
 */
function completeBlocks(text: string): { end: number; openFence: boolean } {
  let fence: string | null = null
  let end = 0
  let offset = 0
  const lines = text.split('\n')
  // The last line has no newline yet: it may still grow.
  for (let i = 0; i < lines.length - 1; i++) {
    const line = lines[i]
    offset += line.length + 1
    if (fence) {
      if (line.trim().startsWith(fence)) {
        fence = null
        end = offset
      }
      continue
    }
    const open = FENCE_LINE.exec(line)
    if (open) fence = open[1]
    else if (!line.trim()) end = offset
  }
  if (!fence && FENCE_LINE.test(lines[lines.length - 1])) return { end, openFence: true }
  return { end, openFence: fence !== null }
}

function sentencesOf(markdown: string, locale: SupportedLocale, complete: boolean): string[] {
  const chunker = new SentenceChunker()
  if (complete) return [...chunker.push(toSpeakable(markdown, locale)), ...chunker.flush()]
  // toSpeakable trims; the space after a period that streamed already closes its sentence.
  return chunker.push(toSpeakable(markdown, locale) + (/\s$/.test(markdown) ? ' ' : ''))
}

/** The sentences of the answer ready to be read after `delta`; `final` reads all that is left. */
function takeSentences(m: VoiceMachine, delta: string, final: boolean): { next: VoiceMachine; sentences: string[] } {
  let pending = m.pending + delta
  let spoken = m.pendingSpoken
  const ready: string[] = []
  const { end, openFence } = final ? { end: pending.length, openFence: false } : completeBlocks(pending)
  if (end > 0) {
    ready.push(...sentencesOf(pending.slice(0, end), m.locale, true).slice(spoken))
    pending = pending.slice(end)
    spoken = 0
  }
  // A paragraph still streaming is read sentence by sentence; code and tables wait until they are whole.
  if (!final && pending.trim() && !openFence && !pending.includes('|')) {
    const tail = sentencesOf(pending, m.locale, false)
    ready.push(...tail.slice(spoken))
    spoken = Math.max(spoken, tail.length)
  }
  const sentences: string[] = []
  let last = m.lastSpoken
  for (const sentence of ready) {
    if (sentence !== last) sentences.push(sentence)
    last = sentence
  }
  return { next: { ...m, pending, pendingSpoken: spoken, lastSpoken: last }, sentences }
}

function reset(m: VoiceMachine, state: VoiceState): VoiceMachine {
  return {
    ...m,
    state,
    pending: '',
    pendingSpoken: 0,
    lastSpoken: null,
    turnEnded: false,
    muted: false,
    question: null,
  }
}

const speakAll = (sentences: string[]): VoiceEffect[] => sentences.map((sentence) => ({ speak: sentence }))

export function voiceReducer(m: VoiceMachine, event: VoiceEvent): { next: VoiceMachine; effects: VoiceEffect[] } {
  const stay = { next: m, effects: [] as VoiceEffect[] }
  const following = m.state === 'thinking' || m.state === 'speaking'
  // Hearing the answer to a card: the turn waits on it, and the voice goes back to following it after.
  const backToTurn = (effects: VoiceEffect[]) => ({
    next: { ...m, state: 'thinking' as const, question: null },
    effects,
  })
  switch (event.type) {
    case 'pending':
      if (m.question || (!following && m.state !== 'idle') || m.muted || !m.autoSpeak) return stay
      return {
        next: {
          ...m,
          state: 'speaking',
          turnEnded: m.turnEnded || event.standalone,
          question: event.id
            ? { pendingId: event.id, localQuestion: event.localQuestion, options: event.options ?? [] }
            : null,
        },
        effects: [{ speak: event.speech }],
      }
    case 'escape':
      return m.state === 'idle' ? stay : { next: reset(m, 'idle'), effects: ['cancel-mic', 'stop-speaking'] }
    case 'tap':
      if (m.state === 'idle' || m.state === 'error') return { next: reset(m, 'listening'), effects: ['start-mic'] }
      if (m.state === 'listening') return { next: { ...m, state: 'transcribing' }, effects: ['stop-mic'] }
      if (following) return { next: reset(m, 'idle'), effects: ['stop-speaking'] }
      return stay
    case 'speech-end':
      return m.state === 'listening' ? { next: { ...m, state: 'transcribing' }, effects: ['stop-mic'] } : stay
    case 'no-speech':
    case 'mic-failed':
      if (m.state !== 'listening') return stay
      if (m.question && !m.turnEnded)
        return backToTurn(['cancel-mic', { notice: event.type === 'mic-failed' ? 'mic' : 'no-speech' }])
      return event.type === 'mic-failed'
        ? { next: reset(m, 'error'), effects: ['cancel-mic', { notice: 'mic' }] }
        : { next: reset(m, 'idle'), effects: ['cancel-mic', { notice: 'no-speech' }] }
    case 'transcribed': {
      if (m.state !== 'transcribing') return stay
      const text = event.text.trim()
      if (m.question && text) return backToTurn([{ pendingId: m.question.pendingId, text }])
      if (!text) return { next: reset(m, 'idle'), effects: [{ notice: 'no-speech' }] }
      return { next: reset(m, 'thinking'), effects: [{ submit: VOICE_MARKER + text }] }
    }
    case 'transcribe-failed':
      if (m.state !== 'transcribing') return stay
      if (m.question && m.turnEnded) return { next: reset(m, 'idle'), effects: [{ notice: 'no-speech' }] }
      if (m.question)
        return backToTurn([{ notice: event.error === 'silent' ? 'no-speech' : `transcribe-${event.error}` }])
      if (event.error === 'silent') return { next: reset(m, 'idle'), effects: [{ notice: 'no-speech' }] }
      return { next: reset(m, 'error'), effects: [{ notice: `transcribe-${event.error}` }] }
    case 'reply-delta': {
      if (!following || !m.autoSpeak || m.muted) return stay
      const { next, sentences } = takeSentences(m, event.text, false)
      if (!sentences.length) return { next, effects: [] }
      return { next: { ...next, state: 'speaking' }, effects: speakAll(sentences) }
    }
    case 'turn-ended': {
      if (m.question?.pendingId) return { next: { ...m, turnEnded: true }, effects: [] }
      if (!following) return stay
      const { next, sentences } = m.autoSpeak && !m.muted ? takeSentences(m, '', true) : { next: m, sentences: [] }
      if (!sentences.length && m.state === 'thinking') return { next: reset(m, 'idle'), effects: [] }
      return {
        next: { ...next, state: 'speaking', turnEnded: true, pending: '', pendingSpoken: 0, question: null },
        effects: speakAll(sentences),
      }
    }
    case 'speech-queue-empty':
      if (m.state !== 'speaking') return stay
      if (m.question)
        return {
          next: { ...m, state: 'listening' },
          effects: ['start-mic'],
        }
      return m.turnEnded ? { next: reset(m, 'idle'), effects: [] } : { next: { ...m, state: 'thinking' }, effects: [] }
    case 'speech-failed': {
      if (!following) return stay
      const next = m.turnEnded ? reset(m, 'idle') : { ...m, state: 'thinking' as const, muted: true, question: null }
      return { next, effects: ['stop-speaking', { notice: `speech-${event.error}` }] }
    }
    case 'question-gone':
      if (m.question?.pendingId !== event.id) return stay
      return {
        next: m.turnEnded ? reset(m, 'idle') : { ...m, state: 'thinking', question: null },
        effects: [m.state === 'speaking' ? 'stop-prompt' : 'cancel-mic'],
      }
  }
}
