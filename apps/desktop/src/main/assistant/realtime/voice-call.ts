import { pendingLookup } from '../../../shared/voice-chat'
import type { VoicePending } from '../voice-pending'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { AssistantOverview } from '../../../shared/assistant-overview'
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
import { createRealtimeToolBridge } from './tool-bridge'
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
  pendingDialog?(): VoicePending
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
  private dialog?: VoicePending
  private pendingTimer?: ReturnType<typeof setInterval>
  private announced?: string
  private refreshing = false
  /** Destination lookups in flight. */
  private resolving = 0

  constructor(
    private readonly deps: VoiceCallDeps,
    target: VoiceTarget | null
  ) {
    this.route = { routeId: randomUUID(), target }
    this.bridge = this.newBridge()
    if (!target?.hostName) this.unsubscribe = this.observe(this.route)
    this.startPending()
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
      answerQuestion: () => {
        throw new Error('A live voice prompt is required')
      },
    })
  }

  get pendingActive() {
    return this.dialog?.active ?? false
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
      route.target || !this.deps.pendingDialog ? undefined : () => void this.refreshPending()
    )
    return () => observer.close()
  }

  /** Only an active global route owns a dialog. A proposed route must not replace or outlive the current one. */
  private startPending() {
    if (this.route.target || !this.deps.pendingDialog) return
    this.dialog = this.deps.pendingDialog()
    // Start after the renderer has attached the notice listener.
    this.pendingTimer = setInterval(() => void this.refreshPending(), 2500)
  }

  private announce() {
    const prompt = this.dialog?.prompt
    if (!prompt || prompt.id === this.announced) return
    // The renderer drops prompts while the call moves. Wait until it settles on a route.
    if (this.resolving || (this.proposal && Date.now() < this.proposal.expires)) return
    this.announced = prompt.id
    this.beforeQuestion.clear()
    for (const id of this.heard.keys()) this.beforeQuestion.add(id)
    const { id, ...needsConfirmation } = prompt
    this.deps.notice({ routeId: this.route.routeId, kind: 'question', promptId: id, text: json({ needsConfirmation }) })
  }

  private async refreshPending(explicit = false) {
    const dialog = this.dialog
    if (!dialog || (this.refreshing && !explicit)) return
    this.refreshing = true
    try {
      const warning = await dialog.refresh(explicit)
      if (dialog !== this.dialog || this.closed) return
      if (warning) this.deps.notice({ routeId: this.route.routeId, kind: 'error', text: warning })
      this.announce()
    } catch {
      if (dialog === this.dialog && explicit)
        this.deps.notice({
          routeId: this.route.routeId,
          kind: 'error',
          text: tFor(this.deps.locale, 'main')('assistant.pendingStale'),
        })
    } finally {
      this.refreshing = false
    }
  }

  remember(input: VoiceTranscript) {
    if (this.closed || input.routeId !== this.route.routeId) throw new Error('Voice route is no longer active')
    if (this.seen.has(input.id)) return
    this.heard.set(input.id, this.deps.drafts.hear(this.destination(), input.text))
    this.seen.add(input.id)
  }

  private async lookup(input: Parameters<VoiceCallDeps['resolve']>[0]) {
    this.resolving++
    try {
      return await this.deps.resolve(input)
    } finally {
      this.resolving--
    }
  }

  private prepare(target: VoiceTarget | null) {
    const route = { routeId: randomUUID(), target }
    const config = voiceRouteConfig(target, this.deps.locale)
    const previous = voiceRouteConfig(this.route.target, this.deps.locale)
    this.proposal = { route, expires: Date.now() + 10_000 }
    // Moving the call clears the prompt from the renderer. If the move fails, read a live one again.
    this.announced = undefined
    return json({ route, ...config, previous })
  }

  /** The direct call button supplies an exact ID independently of spoken commands. */
  async connect(routeId: string, conversationId: string) {
    if (this.closed || routeId !== this.route.routeId) return changed()
    const resolved = await this.lookup({ conversationId })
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
    this.startPending()
    return true
  }

  private leave() {
    this.deps.drafts.release([...this.heard.values()], true)
    this.proposal = undefined
    this.unsubscribe?.()
    clearInterval(this.pendingTimer)
    this.dialog?.close()
    this.dialog = undefined
    this.announced = undefined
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
      const resolved = await this.lookup(parsed.data)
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
    if (!route.target && name === 'answer_confirmation') {
      const dialog = this.dialog
      if (
        !input.promptId ||
        !dialog ||
        speech.length !== 1 ||
        dialog.prompt?.id !== input.promptId ||
        ids.some((id) => this.beforeQuestion.has(id))
      ) {
        consume(true)
        return json({ error: 'Missing, ambiguous or stale speech. Ask for pending items again.' })
      }
      const option = z.object({ option: z.string() }).strict().safeParse(args)
      const agrees = option.success && dialog.agrees(heard, option.data.option)
      consume(!agrees)
      const result = await dialog.answer(input.promptId, agrees ? heard : '')
      if (!live()) return changed()
      this.announce()
      return json(result)
    }
    if (
      !route.target &&
      this.dialog &&
      (name === 'maestrly_overview' || name === 'ask_assistant') &&
      pendingLookup(heard)
    ) {
      await this.refreshPending(true)
      if (!live()) return changed()
      if (name === 'ask_assistant') {
        consume()
        return json({ status: 'Pending notices follow. Wait for the person.' })
      }
    }
    if (
      !route.target &&
      name === 'ask_assistant' &&
      (this.dialog?.couldBeReply(heard) ||
        (speech.length > 1 && speech.some((part) => this.dialog?.couldBeReply(part))))
    ) {
      consume(true)
      return json({
        error: 'Never send a confirmation as an instruction. Use the current prompt, or ask for pending items again.',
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
