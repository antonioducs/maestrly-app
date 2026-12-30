import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { AssistantOverview } from '../../../shared/assistant-overview'
import type { PendingChatQuestion } from '../../../shared/chat'
import type { MaestroSwarmTask } from '../../../shared/maestro-swarm'
import type { SupportedLocale } from '../../../shared/locale'
import { tFor } from '../../../shared/i18n'
import type {
  VoiceInstruction,
  VoiceNotice,
  VoiceReceipt,
  VoiceRoute,
  VoiceTarget,
  VoiceToolInput,
  VoiceTranscript,
} from '../../../shared/voice-chat'
import { VoiceObserver } from './voice-observer'
import { watchRemoteVoice } from './voice-remote'
import { createRealtimeToolBridge, realtimeQuestion } from './tool-bridge'
import type { VoiceDrafts } from './voice-drafts'
import { voiceRouteConfig } from './session'

export interface VoiceCallDeps {
  assistantId: string
  assistantName: string
  locale: SupportedLocale
  drafts: VoiceDrafts
  overview(): Promise<AssistantOverview>
  resolve(input: {
    query?: string
    conversationId?: string
  }): Promise<{ target: VoiceTarget } | { error: string; options?: string[]; unmatched?: true }>
  excerpt(value: string, limit: number): string
  status(target: VoiceTarget | null, routeId: string): Promise<string>
  deliver(input: VoiceInstruction): Promise<VoiceReceipt>
  notice(notice: VoiceNotice): void
  tasks(conversationId: string): Pick<MaestroSwarmTask, 'key' | 'phase' | 'title'>[]
  pending(): PendingChatQuestion[]
  answer(toolCallId: string, label: string): void
}

const json = JSON.stringify
const changed = () => json({ error: 'The voice destination changed. Do not retry.' })
const transferInput = z.object({ query: z.string().trim().min(1).max(300) }).strict()

/** Main owns the destination. Only transcripts recorded against that route can authorize a send. */
export class VoiceCall {
  private route: VoiceRoute
  private proposal?: { route: VoiceRoute; expires: number }
  private readonly heard = new Map<string, string>()
  private readonly requests = new Map<string, Promise<string>>()
  private closed = false
  private unsubscribe?: () => void
  private bridge: ReturnType<typeof createRealtimeToolBridge>
  // Ephemeral, bounded and scoped to this leg of the call. Receipts are not completion claims.
  private recent: { id?: string; request: string; status: VoiceReceipt['status'] | 'cancelled' }[] = []
  private readonly seen = new Set<string>()
  private readonly beforeQuestion = new Set<string>()

  constructor(
    private readonly deps: VoiceCallDeps,
    target: VoiceTarget | null
  ) {
    this.route = { routeId: randomUUID(), target }
    this.bridge = this.newBridge()
    if (!target?.hostName) this.unsubscribe = this.observe(this.route)
  }

  async attachRemote() {
    if (this.route.target?.hostName) this.unsubscribe = await this.watch(this.route)
  }

  private watch(route: VoiceRoute) {
    return watchRemoteVoice(route, this.deps.locale, (notice) => {
      if (!this.closed && this.route === route) this.deps.notice(notice)
    })
  }

  private newBridge() {
    const deps = this.deps
    return createRealtimeToolBridge({
      overview: deps.overview,
      locale: () => deps.locale,
      answerQuestion: (toolCallId, index) => {
        const current = deps.pending().find((q) => q.toolCallId === toolCallId)
        if (!current || realtimeQuestion(current, deps.locale).clickOnly) throw new Error('Confirmation unavailable')
        const label = current.questions[0]?.options[index]?.label
        if (!label) throw new Error('Option unavailable')
        deps.answer(toolCallId, label)
      },
    })
  }

  get current() {
    return this.route
  }

  updateReceipt(id: string, status: 'started' | 'failed' | 'cancelled' | 'unconsumed') {
    const request = this.recent.find((item) => item.id === id)
    if (!request || this.closed) return
    request.status = status === 'unconsumed' ? 'uncertain' : status
    const t = tFor(this.deps.locale, 'main')
    if (status === 'failed' || status === 'unconsumed') {
      this.deps.notice({ routeId: this.route.routeId, kind: 'error', text: t('assistant.voiceCheckDelivery') })
    } else if (status === 'started') {
      this.deps.notice({ routeId: this.route.routeId, kind: 'progress', text: t('assistant.voiceQueueStarted') })
    }
  }

  private destination() {
    const target = this.route.target
    return {
      conversationId: target?.conversationId ?? this.deps.assistantId,
      targetName: target?.hostName ? target.name + ' · ' + target.hostName : (target?.name ?? this.deps.assistantName),
    }
  }

  private observe(route: VoiceRoute) {
    const observer = new VoiceObserver(
      this.deps,
      route,
      route.target?.conversationId ?? this.deps.assistantId,
      route.target ? undefined : (questions) => this.onQuestions(questions)
    )
    return () => observer.close()
  }

  private onQuestions(questions: PendingChatQuestion[]) {
    const ask = (text: string) => this.deps.notice({ routeId: this.route.routeId, kind: 'question', text })
    const cardOnly = () => ask(tFor(this.deps.locale, 'main')('assistant.voiceCard'))
    const [first] = questions
    if (!first) {
      this.bridge.question(null)
      return
    }
    if (first.questions.some((q) => q.isSecret || q.clickOnly)) {
      this.bridge.question(null)
      cardOnly()
      return
    }
    const card = realtimeQuestion(first, this.deps.locale)
    const labels = [card.question, ...card.options]
    // A redacted or clipped choice cannot be understood and confirmed reliably by voice.
    if (
      card.clickOnly ||
      labels.some((label) => !label || this.deps.excerpt(label, 300) !== label) ||
      JSON.stringify(labels).length > 430
    ) {
      this.bridge.question(null)
      cardOnly()
      return
    }
    const question = this.bridge.question(card)
    if (question) {
      this.beforeQuestion.clear()
      for (const id of this.heard.keys()) this.beforeQuestion.add(id)
      ask(question)
    }
  }

  remember(input: VoiceTranscript) {
    if (this.closed || input.routeId !== this.route.routeId) throw new Error('Voice route is no longer active')
    if (this.seen.has(input.id)) return
    this.heard.set(input.id, this.deps.drafts.hear(this.destination(), input.text))
    this.seen.add(input.id)
  }

  private prepare(target: VoiceTarget | null) {
    const route = { routeId: randomUUID(), target }
    const config = voiceRouteConfig(target, this.deps.locale)
    const previous = voiceRouteConfig(this.route.target, this.deps.locale)
    this.proposal = { route, expires: Date.now() + 10_000 }
    return json({ route, ...config, previous })
  }

  /** The direct call button supplies an exact ID independently of spoken commands. */
  async connect(routeId: string, conversationId: string) {
    if (this.closed || routeId !== this.route.routeId) return changed()
    const resolved = await this.deps.resolve({ conversationId })
    if (this.closed || routeId !== this.route.routeId) return changed()
    return 'error' in resolved ? json(resolved) : this.prepare(resolved.target)
  }

  /** Only the assistant window can commit, after Realtime has accepted the new session. */
  async commit(routeId: string, nextId: string) {
    const proposal = this.proposal
    if (!proposal || this.closed || this.route.routeId !== routeId || proposal.route.routeId !== nextId) return false
    this.proposal = undefined
    const { target } = proposal.route
    if (target && !target.hostName) {
      const resolved = await this.deps.resolve({ conversationId: target.conversationId })
      if (
        'error' in resolved ||
        resolved.target.conversationId !== target.conversationId ||
        resolved.target.name !== target.name ||
        resolved.target.workspaceName !== target.workspaceName ||
        resolved.target.maestro !== target.maestro
      )
        return false
    }
    // Keep the old observer until the new host has acknowledged this exact subscription.
    let detach: () => void
    if (target?.hostName) {
      try {
        detach = await this.watch(proposal.route)
      } catch {
        return false
      }
    } else detach = this.observe(proposal.route)
    if (this.closed || this.route.routeId !== routeId || this.proposal || Date.now() >= proposal.expires) {
      detach()
      return false
    }
    try {
      this.leave()
    } catch (error) {
      detach()
      throw error
    }
    this.route = proposal.route
    this.bridge = this.newBridge()
    this.unsubscribe = detach
    return true
  }

  private leave() {
    this.deps.drafts.release([...this.heard.values()], true)
    this.proposal = undefined
    this.unsubscribe?.()
    this.recent = []
    this.seen.clear()
    this.beforeQuestion.clear()
    this.heard.clear()
    this.requests.clear()
  }

  close() {
    this.closed = true
    this.leave()
  }

  call(input: VoiceToolInput, args: unknown): Promise<string> {
    if (this.closed || input.routeId !== this.route.routeId) return Promise.resolve(changed())
    const key = input.requestId
    const replay = key && this.requests.get(key)
    if (replay) return replay
    const promise = this.invoke(input, args).catch(() =>
      json({ error: 'Voice request failed. Check the conversation before retrying.' })
    )
    if (key) {
      this.requests.set(key, promise)
      if (this.requests.size > 128) this.requests.delete(this.requests.keys().next().value!)
    }
    return promise
  }

  private async invoke(input: VoiceToolInput, args: unknown): Promise<string> {
    const route = this.route
    const live = () => !this.closed && route === this.route
    const deps = this.deps
    const ids = input.transcriptIds ?? []
    if (input.name === 'answer_confirmation' && ids.some((id) => this.beforeQuestion.has(id)))
      return json({ error: 'Ask the person to answer the pending question.' })
    const drafts = ids.map((id) => this.heard.get(id))
    if (drafts.some((id) => !id) || new Set(ids).size !== ids.length)
      return json({ error: 'This speech was already handled or is unavailable. Do not retry.' })
    const draftIds = drafts as string[]
    const speech = draftIds.map((id) => deps.drafts.get(id)?.text ?? '')
    if (speech.some((text) => !text)) return json({ error: 'Transcript unavailable.' })
    const consume = (failed = false) => {
      deps.drafts.release(draftIds, failed)
      for (const id of ids) this.heard.delete(id)
    }
    let name = input.name
    const heard = speech.join(' ').trim()
    if (name === 'return_to_assistant') {
      consume()
      return this.prepare(null)
    }
    if (name === 'transfer_call') {
      const parsed = transferInput.safeParse(args)
      if (!heard || !parsed.success) return json({ error: 'Ask the person which conversation to connect.' })
      const resolved = await deps.resolve(parsed.data)
      if (!live()) return changed()
      if ('target' in resolved) {
        consume()
        return this.prepare(resolved.target)
      }
      // Only a speculative miss can delegate. Never send a clarification or a failed explicit call as work.
      if (!input.fallback || !resolved.unmatched) {
        consume(!!input.fallback && !resolved.options)
        return json({ error: resolved.error, options: resolved.options })
      }
      name = input.fallback
    }

    if (route.target) {
      if (name !== 'ask_assistant' && name !== 'conversation_status')
        return json({ error: 'Tool unavailable in this conversation.' })
      const resolved = await deps.resolve({ conversationId: route.target.conversationId })
      if (!live()) return changed()
      if ('error' in resolved) {
        consume(true)
        return json(resolved)
      }
    }
    if (name === 'conversation_status') {
      const status = JSON.parse(await deps.status(route.target, route.routeId))
      if (!live()) return changed()
      consume()
      if (status.error) return json(status)
      // A spoken exchange can have no tool call at all. Do not pass it to the agent as a new instruction.
      const notForwarded = [...this.heard.values()].slice(-3).flatMap((id) => {
        const row = deps.drafts.get(id)
        return row?.state === 'heard' ? [deps.excerpt(row.text, 160)] : []
      })
      return json({
        ...status,
        recentVoiceRequests: this.recent.map(({ request, status }) => ({ request, status })),
        ...(notForwarded.length ? { notForwarded } : {}),
      })
    }
    if (name === 'ask_assistant' && !heard)
      return json({ error: 'No transcript. Ask the person to repeat the request.' })
    const sendAsPerson = async (text: string) => {
      const receipt = await deps.drafts.submit(draftIds, this.destination(), heard, (instruction) =>
        deps.deliver({ ...instruction, text })
      )
      if (live()) {
        this.recent.push({
          ...('messageId' in receipt ? { id: receipt.messageId } : {}),
          request: deps.excerpt(heard, 240),
          status: receipt.status,
        })
        if (this.recent.length > 4) this.recent.shift()
      }
      return receipt
    }
    const result = route.target
      ? json(await sendAsPerson(heard))
      : await this.bridge.call(name, args, { heard: speech, sendAsPerson })
    if (!live()) return changed()
    consume()
    return result
  }
}
