import type { SupportedLocale } from './locale'

/** A call has one destination. Null means the global assistant. */
export interface VoiceTarget {
  /** Remote IDs use the overview's host:<hostId>:<conversationId> throughout the call and draft recovery. */
  conversationId: string
  hostName?: string
  name: string
  workspaceName: string | null
  maestro: boolean
}

export interface VoiceRoute {
  /** Changes on every successful transfer, including a return to the assistant. */
  routeId: string
  target: VoiceTarget | null
}

export interface VoiceInstruction {
  id: string
  conversationId: string
  text: string
}

/** Acceptance is distinct from the eventual outcome of the agent's work. */
export type VoiceReceipt =
  { status: 'started' | 'steered' | 'queued'; messageId: string } | { status: 'failed' | 'uncertain'; error: string }

export interface VoiceDraft extends VoiceInstruction {
  targetName: string
  createdAt: number
  status: 'pending' | 'failed' | 'uncertain'
}

export interface VoiceTranscript {
  routeId: string
  id: string
  text: string
}

export function voiceOptionRef(query: string) {
  return query.trim().match(/\(((?:host|local):[^()]+)\)$/)?.[1]
}

export interface VoiceToolInput {
  /** Set only when the client inferred a possible transfer from a different tool's transcript. */
  fallback?: 'ask_assistant' | 'maestrly_overview'
  promptId?: string
  name: string
  arguments: string
  heard: string[]
  routeId?: string
  requestId?: string
  transcriptIds?: string[]
}

/** Sent only to the assistant window while a call is active. */
export interface VoiceNotice {
  promptId?: string
  routeId: string
  text: string
  kind: 'question' | 'result' | 'error' | 'progress'
}

export interface PendingPrompt {
  id: string
  question: string
  options: string[]
}

export type PendingCommand = { action: 'poll' | 'list' | 'close' } | { action: 'answer'; id: string; text: string }
export interface PendingUpdate {
  localQuestion?: { conversationId: string; toolCallId: string }
  prompt?: PendingPrompt
  text?: string
}

export function pendingLookup(text: string) {
  return /^(?:(?:ler|listar|ver|mostrar|quais sao|read|list|show)(?: as| my)? )?(?:minhas |my )?(?:pendencias|pending items|pending requests)\??$/.test(
    text
      .trim()
      .toLowerCase()
      .normalize('NFD')
      .replace(/\p{M}/gu, '')
      .replace(/[.!]+$/, '')
  )
}

const numbers = {
  en: ['one|first', 'two|second', 'three|third', 'four|fourth', 'five|fifth', 'six', 'seven', 'eight', 'nine', 'ten'],
  'pt-BR': [
    'um|uma|primeiro|primeira',
    'dois|duas|segundo|segunda',
    'tres|terceiro|terceira',
    'quatro|quarta',
    'cinco|quinta',
    'seis',
    'sete',
    'oito',
    'nove',
    'dez',
  ],
}

export function optionNumber(s: string, locale: SupportedLocale, explicit = false) {
  const prefix = locale === 'en' ? /^option / : /^opcao /
  if (explicit && !prefix.test(s)) return -1
  const n = s.replace(locale === 'en' ? /^(option|item|number) / : /^(opcao|item|numero) /, '')
  return /^\d+$/.test(n) ? Number(n) - 1 : numbers[locale].findIndex((group) => group.split('|').includes(n))
}

// Only guard short replies while a prompt is active or immediately after it closes.
export const REPLY_GUARD_MS = 8000

export function isPendingReply(text: string, options: string[]) {
  const normalize = (value: string) =>
    value
      .trim()
      .toLowerCase()
      .normalize('NFD')
      .replace(/\p{M}/gu, '')
      .replace(/[.!?…]+$/, '')
      .replace(/\s+/g, ' ')
      .trim()
  const words = normalize(text)
  if (/^(?:my answer is|minha resposta e)\b/.test(words)) return true
  if (
    /^(?:sim,? )?pode iniciar$|^(yes|no|sim|nao|confirmo|confirm|confirmar|start|iniciar|cancel|cancelar)$/.test(words)
  )
    return true
  if (
    /^(don't start|do not start|nao iniciar|go ahead and start|allow once|permitir uma vez|permito uma vez|approve once|aprovar uma vez|deny|negar|recusar)$/.test(
      words
    )
  )
    return true
  if (
    /^(dismiss question|dispensar pergunta|later|leave pending|depois|deixar pendente|continue|continuar)$/.test(words)
  )
    return true
  const labels = options.map(normalize)
  if (labels.includes(words)) return true
  // Reject possible misrouted answers in either language. Only the active locale can select a number.
  return words
    .split(/\s+(?:and|e)\s+|,\s*/)
    .every((word) => labels.includes(word) || optionNumber(word, 'en') >= 0 || optionNumber(word, 'pt-BR') >= 0)
}
