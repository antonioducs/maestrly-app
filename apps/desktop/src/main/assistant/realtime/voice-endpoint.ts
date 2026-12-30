import { randomUUID } from 'node:crypto'
import type { WebContents } from 'electron'
import { z } from 'zod'
import type { IpcRegistrar } from '../../ipc-registrar'
import { isRemoteMain } from '../../remote-ui-targets'
import { VoiceObserver } from './voice-observer'
import { localVoiceCatalog, localVoiceTarget, voiceConversationStatus, voiceExcerpt } from './voice-routing'
import { hostConversationId } from './voice-remote'

const routeId = z.string().uuid()
const request = z.discriminatedUnion('op', [
  z.object({ op: z.literal('list') }).strict(),
  z.object({ op: z.literal('target'), conversationId: hostConversationId }).strict(),
  z
    .object({ op: z.literal('watch'), conversationId: hostConversationId, routeId, locale: z.enum(['en', 'pt-BR']) })
    .strict(),
  z.object({ op: z.literal('leave'), routeId }).strict(),
  z.object({ op: z.literal('status'), conversationId: hostConversationId, routeId }).strict(),
  z
    .object({
      op: z.literal('send'),
      conversationId: hostConversationId,
      routeId: routeId.nullable(),
      id: z.string().uuid(),
      text: z.string().trim().min(1).max(200_000),
    })
    .strict(),
])

/** A paired desktop can attach to local chats only. No microphone, key, global assistant or second hop. */
export function registerVoiceEndpoint(reg: IpcRegistrar) {
  type Watch = { conversationId: string; stop(): void }
  const watches = new WeakMap<WebContents, Map<string, Watch>>()
  reg.mhandle('chat:voice', async ({ sender }, raw: unknown) => {
    if (!isRemoteMain(sender) || sender.isDestroyed()) throw new Error('Remote desktop required')
    const input = request.parse(raw)
    if (input.op === 'list')
      return (await localVoiceCatalog()).filter((row) => hostConversationId.safeParse(row.conversationId).success)
    if (input.op === 'leave') {
      watches.get(sender)?.get(input.routeId)?.stop()
      return true
    }
    const { conversationId } = input
    if (input.op === 'watch') {
      const active = watches.get(sender) ?? new Map<string, Watch>()
      // Reserve before any await. A late watch must not survive a timeout and leave.
      if (active.size >= 2 || active.has(input.routeId)) return null
      let observer: VoiceObserver | undefined
      const stop = () => {
        active.delete(input.routeId)
        observer?.close()
        sender.removeListener('destroyed', stop)
      }
      active.set(input.routeId, { conversationId, stop })
      watches.set(sender, active)
      sender.once('destroyed', stop)
      try {
        const { listSwarm } = await import('../../chat/maestro-swarm')
        const target = await localVoiceTarget(conversationId)
        if (!target || !isRemoteMain(sender) || active.get(input.routeId)?.stop !== stop) return null
        observer = new VoiceObserver(
          {
            locale: input.locale,
            tasks: listSwarm,
            excerpt: voiceExcerpt,
            notice: (notice) => sender.send('chat:voice-notice', notice),
          },
          { routeId: input.routeId, target },
          conversationId
        )
        return target
      } finally {
        if (!observer && active.get(input.routeId)?.stop === stop) stop()
      }
    }
    const chat = await import('../../chat/service')
    const target = await localVoiceTarget(conversationId)
    const unavailable = input.op === 'send' ? { status: 'failed', error: 'unavailable' } : null
    if (!target || sender.isDestroyed() || !isRemoteMain(sender)) return unavailable
    if (input.op === 'target') return target
    // A live request needs the same subscribed origin. Only an explicit draft retry has no leg.
    if (input.routeId && watches.get(sender)?.get(input.routeId)?.conversationId !== conversationId) return unavailable
    if (input.op === 'status') return voiceConversationStatus(target)
    // A queued instruction belongs to the chat even after hang-up. Follow it independently of the watch.
    const { id, text } = input
    // A caller-supplied correlation ID must never become a host chat row ID.
    const messageId = randomUUID()
    const off = chat.observeVoiceQueue((key, status) => {
      if (messageId !== key) return
      stop()
      sender.send('chat:voice-receipt', { id, status })
    })
    function stop() {
      off()
      sender.removeListener('destroyed', stop)
    }
    sender.once('destroyed', stop)
    let queued = false
    try {
      const result = await chat.deliverRemoteVoiceInstruction(sender, { conversationId, id: messageId, text })
      queued = result.status === 'queued'
      return 'messageId' in result ? { ...result, messageId: id } : result
    } finally {
      if (!queued) stop()
    }
  })
}
