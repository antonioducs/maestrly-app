import type { ChatStreamEvent } from '../../../shared/chat'
import type { VoiceRoute, VoiceNotice } from '../../../shared/voice-chat'
import { tFor } from '../../../shared/i18n'
import { observeChatHost, type ChatHostEvent } from '../../chat/host-events'
import type { VoiceCallDeps } from './voice-call'
import { spokenReply } from './tool-bridge'

/** Run beside the chat, including on a remote host. Only short public notices cross the bridge. */
export class VoiceObserver {
  private closed = false
  private readonly unsubscribe: () => void
  private reply = ''
  private replyId?: string
  private phases = new Map<string, string>()
  private progressTimer?: ReturnType<typeof setTimeout>

  constructor(
    private readonly deps: Pick<VoiceCallDeps, 'locale' | 'tasks' | 'notice' | 'excerpt'>,
    private readonly route: VoiceRoute,
    id: string,
    /** The global assistant reads pending items aloud. Without it, the person answers on the card. */
    private readonly pending?: () => void
  ) {
    if (route.target?.maestro) this.phases = new Map(deps.tasks(id).map((task) => [task.key, task.phase]))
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
      if (this.pending) this.pending()
      else notify('question', t('assistant.voiceCard'))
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
        if (this.pending) this.pending()
        else if (delta.questions.length) notify('question', t('assistant.voiceCard'))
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

  close() {
    this.closed = true
    clearTimeout(this.progressTimer)
    this.unsubscribe()
  }
}
