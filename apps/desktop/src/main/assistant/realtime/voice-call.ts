import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { AssistantOverview } from '../../../shared/assistant-overview'
import type { ChatStreamEvent, PendingChatQuestion } from '../../../shared/chat'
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
import { observeChatHost, type ChatHostEvent } from '../../chat/host-events'
import { createRealtimeToolBridge, realtimeQuestion, spokenReply } from './tool-bridge'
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
  }): Promise<{ target: VoiceTarget } | { error: string; options?: string[] }>
  excerpt(value: string, limit: number): string
  status(target: VoiceTarget | null): Promise<string>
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
  private readonly heard = new Map<string, string>()
  private readonly requests = new Map<string, Promise<string>>()
  private closed = false
  private unsubscribe?: () => void
  private bridge: ReturnType<typeof createRealtimeToolBridge>
  // Ephemeral, bounded and scoped to this leg of the call. Receipts are not completion claims.
  private recent: { id?: string; request: string; status: VoiceReceipt['status'] | 'cancelled' }[] = []
  private readonly seen = new Set<string>()
  private readonly beforeQuestion = new Set<string>()
  private reply = ''
  private replyId?: string
  private phases = new Map<string, string>()
  private progressTimer?: ReturnType<typeof setTimeout>

  constructor(
    private readonly deps: VoiceCallDeps,
    target: VoiceTarget | null
  ) {
    this.route = { routeId: randomUUID(), target }
    this.bridge = this.newBridge()
    this.observe()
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
      targetName: target?.name ?? this.deps.assistantName,
    }
  }

  private observe() {
    const id = this.destination().conversationId
    if (this.route.target?.maestro) {
      this.phases = new Map(this.deps.tasks(id).map((task) => [task.key, task.phase]))
    }
    this.unsubscribe = observeChatHost(id, (event) => {
      try {
        this.onEvent(id, event)
      } catch {
        // A disconnected voice renderer must never break an agent's own stream.
      }
    })
  }

  private onEvent(id: string, event: ChatHostEvent) {
    if (this.closed) return
    const routeId = this.route.routeId
    const notify = (kind: VoiceNotice['kind'], text: string) => this.deps.notice({ routeId, kind, text })
    const t = tFor(this.deps.locale, 'main')
    if (event.channel === `chat:permission:${id}` && (event.payload as { kind: string })?.kind === 'request') {
      notify('question', t('assistant.voiceCard'))
      return
    }
    if (event.channel === 'maestro:swarm-changed' && this.route.target?.maestro) {
      // Coalesce a batch of worker results into a single spoken update.
      if (!this.progressTimer)
        this.progressTimer = setTimeout(() => {
          this.progressTimer = undefined
          if (this.closed || routeId !== this.route.routeId) return
          let tasks: ReturnType<VoiceCallDeps['tasks']>
          try {
            tasks = this.deps.tasks(id)
          } catch {
            // The profile may already be closing.
            return
          }
          const updates = tasks.filter(
            (task) =>
              task.phase !== this.phases.get(task.key) &&
              ['blocked', 'failed', 'merged', 'plan_review', 'delivered'].includes(task.phase)
          )
          this.phases = new Map(tasks.map((task) => [task.key, task.phase]))
          if (updates.length) {
            const chat = tFor(this.deps.locale, 'chat')
            const labels = updates.slice(0, 5).map((task) => {
              const title = this.deps.excerpt(task.title, 75)
              return `${title} — ${chat(`maestro.swarm.phase.${task.phase}`)}`
            })
            notify('progress', labels.join(' · '))
          }
        }, 750)
      return
    }
    if (event.channel !== `chat:delta:${id}`) return
    const delta = event.payload as ChatStreamEvent
    switch (delta.kind) {
      case 'questions-pending': {
        const [first] = delta.questions
        if (!first) {
          this.bridge.question(null)
          return
        }
        if (this.route.target || first.questions.some((q) => q.isSecret || q.clickOnly)) {
          this.bridge.question(null)
          notify('question', t('assistant.voiceCard'))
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
          notify('question', t('assistant.voiceCard'))
          return
        }
        const question = this.bridge.question(card)
        if (question) {
          this.beforeQuestion.clear()
          for (const id of this.heard.keys()) this.beforeQuestion.add(id)
          notify('question', question)
        }
        return
      }
      case 'message-start':
        this.replyId = delta.messageId
        this.reply = ''
        return
      case 'text-delta':
        if (this.replyId !== delta.messageId) {
          this.replyId = delta.messageId
          this.reply = ''
        }
        this.reply = (this.reply + delta.delta).slice(-8000)
        return
      case 'finish': {
        if (delta.messageId !== this.replyId) return
        const text = spokenReply(this.reply, this.deps.locale)
        this.reply = ''
        this.replyId = undefined
        if (text) notify('result', this.deps.excerpt(text, 2000))
        return
      }
      case 'error':
      case 'aborted':
        this.reply = ''
        this.replyId = undefined
        notify('error', t('assistant.voiceInterrupted'))
    }
  }

  remember(input: VoiceTranscript) {
    if (this.closed || input.routeId !== this.route.routeId) throw new Error('Voice route is no longer active')
    if (this.seen.has(input.id)) return
    this.heard.set(input.id, this.deps.drafts.hear(this.destination(), input.text))
    this.seen.add(input.id)
  }

  private leave() {
    clearTimeout(this.progressTimer)
    this.progressTimer = undefined
    this.phases.clear()
    this.unsubscribe?.()
    this.replyId = undefined
    this.reply = ''
    this.deps.drafts.release([...this.heard.values()], true)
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
    const name = input.name
    const heard = speech.join(' ').trim()
    if (name === 'transfer_call' || name === 'return_to_assistant') {
      let target: VoiceTarget | null = null
      if (name === 'transfer_call') {
        const parsed = transferInput.safeParse(args)
        if (!heard || !parsed.success) return json({ error: 'Ask the person which conversation to connect.' })
        const resolved = await deps.resolve(parsed.data)
        if (!live()) return changed()
        if ('error' in resolved) {
          consume()
          return json(resolved)
        }
        target = resolved.target
      }
      const config = voiceRouteConfig(target, deps.locale)
      consume()
      this.leave()
      this.route = { routeId: randomUUID(), target }
      this.bridge = this.newBridge()
      this.observe()
      return json({ route: this.route, ...config })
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
      const status = JSON.parse(await deps.status(route.target))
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
