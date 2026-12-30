/**
 * What the Realtime voice's tools do. The voice model never acts by itself: `ask_assistant` sends the person's own
 * words to the assistant conversation as their message, so the turn is the person's and the rules of the assistant
 * apply, and `answer_confirmation` only answers with the option the person just said aloud.
 */
import type { VoiceReceipt } from '../../../shared/voice-chat'
import { z } from 'zod'
import { type AssistantOverview, compactOverview } from '../../../shared/assistant-overview'
import type { PendingChatQuestion } from '../../../shared/chat'
import { tFor } from '../../../shared/i18n'
import type { SupportedLocale } from '../../../shared/locale'
import { toSpeakable } from '../../../shared/speakable'
import { matchSpokenOption } from '../../../shared/spoken-option'

/** Marks the message as spoken, as the voice of the assistant window does. */
const VOICE_MARKER = '🎙 '
export const REALTIME_OVERVIEW_MAX = 3000
export const REALTIME_REPLY_MAX = 2000

export interface RealtimePendingQuestion {
  toolCallId: string
  question: string
  options: string[]
  /** Answered on the card only: an approval, or a question voice cannot answer. */
  clickOnly?: boolean
}

export interface RealtimeToolBridgeDeps {
  overview(): Promise<AssistantOverview>
  answerQuestion(toolCallId: string, optionIndex: number): void
  locale: () => SupportedLocale
  now?: () => number
}

export interface VoiceRequest {
  heard: string[]
  sendAsPerson(text: string): Promise<VoiceReceipt>
}

const json = (value: unknown) => JSON.stringify(value)

/** What needs the person, what runs and the bots, compact, within `max` characters. */
export function realtimeOverviewText(overview: AssistantOverview, now: number, max = REALTIME_OVERVIEW_MAX): string {
  const full = compactOverview(overview, now)
  const lists = {
    needsYou: (full.needsYou as unknown[] | undefined) ?? [],
    running: (full.running as unknown[] | undefined) ?? [],
    bots: (full.bots as unknown[] | undefined) ?? [],
  }
  let cut = false
  for (;;) {
    const text = json(cut ? { ...lists, truncated: true } : lists)
    if (text.length <= max) return text
    // Drop from the longest list's end: the most urgent and recent items come first.
    const longest = (Object.keys(lists) as Array<keyof typeof lists>).reduce((a, b) =>
      lists[a].length >= lists[b].length ? a : b
    )
    if (!lists[longest].length) return text.slice(0, max)
    lists[longest] = lists[longest].slice(0, -1)
    cut = true
  }
}

const askInput = z.object({ request: z.string().max(1000).optional() }).passthrough()
const answerInput = z.object({ option: z.string().max(300) }).passthrough()

/** A card the voice can read: one question's first paragraph and its options. */
export function realtimeQuestion(pending: PendingChatQuestion, locale: SupportedLocale): RealtimePendingQuestion {
  const [only, ...rest] = pending.questions
  return {
    toolCallId: pending.toolCallId,
    question: toSpeakable((only?.question ?? '').split(/\n\s*\n/)[0], locale),
    options: only?.options.map((option) => option.label) ?? [],
    ...(!only || rest.length || only.multiSelect || only.isSecret || only.clickOnly || !only.options.length
      ? { clickOnly: true }
      : {}),
  }
}

/** Completion is independent of admission. Never find a reply by scanning for the next user bubble. */
export function spokenReply(text: string, locale: SupportedLocale): string {
  return toSpeakable(text, locale).slice(0, REALTIME_REPLY_MAX)
}

export function createRealtimeToolBridge(deps: RealtimeToolBridgeDeps) {
  let pending: RealtimePendingQuestion | null = null
  return {
    question(question: RealtimePendingQuestion | null): string | null {
      if (pending?.toolCallId === question?.toolCallId) return null
      pending = question
      if (!question) return null
      if (question.clickOnly) return json({ confirmOnCard: question.question })
      return json({ needsConfirmation: { question: question.question, options: question.options } })
    },

    async call(name: string, args: unknown, request: VoiceRequest): Promise<string> {
      if (name === 'maestrly_overview') return realtimeOverviewText(await deps.overview(), deps.now?.() ?? Date.now())
      if (name === 'ask_assistant') {
        const parsed = askInput.safeParse(args ?? {})
        const summary = parsed.success ? parsed.data.request?.trim() : undefined
        const heard = request.heard
          .map((text) => text.trim())
          .filter(Boolean)
          .join(' ')
        if (!heard) return json({ error: "The person's words did not come through. Ask them to say it again." })
        const context = summary
          ? `\n\n${tFor(deps.locale(), 'main')('assistant.realtimeSummary', { request: summary })}`
          : ''
        return json(await request.sendAsPerson(`${VOICE_MARKER}${heard}${context}`))
      }
      if (name !== 'answer_confirmation') return json({ error: `Unknown tool: ${name}` })
      if (!pending || pending.clickOnly) return json({ error: 'No confirmation is waiting.' })
      const parsed = answerInput.safeParse(args ?? {})
      const heardIndex = matchSpokenOption(request.heard.at(-1) ?? '', pending.options, deps.locale())
      const chosenIndex = parsed.success ? matchSpokenOption(parsed.data.option, pending.options, deps.locale()) : null
      if (heardIndex === null || heardIndex !== chosenIndex) return json({ error: 'Ask the person to say the option' })
      const answered = pending
      deps.answerQuestion(answered.toolCallId, heardIndex)
      // The broker can synchronously publish the next question during the reply.
      if (pending === answered) pending = null
      return json({ status: 'answered' })
    },
  }
}
