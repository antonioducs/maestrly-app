import { VoicePending } from '../voice-pending'
import type { IpcMainEvent, IpcMainInvokeEvent, WebContents } from 'electron'
import { z } from 'zod'
import type { VoiceInstruction, VoiceTarget } from '../../../shared/voice-chat'
import type { IpcRegistrar } from '../../ipc-registrar'
import { getMainWebContents } from '../../window-ipc'
import { isRemoteUiTarget } from '../../remote-ui-targets'
import type { AssistantIpcDeps } from '../assistant-ipc'
import { getAssistantSettings } from '../assistant-settings'
import { ensureAssistantConversation } from '../assistant-conversation'
import { collectAssistantOverview, setPendingVoiceResolver } from '../assistant-context'
import { hangUpRealtimeCall, startRealtimeCall } from './session'
import { deliverRemoteVoice, remoteVoiceStatus } from './voice-remote'
import { VoiceCall } from './voice-call'
import { VoiceDrafts } from './voice-drafts'

const id = z.string().trim().min(1).max(300)
const text = z.string().trim().min(1).max(200_000)
const start = z
  .object({
    sdp: z
      .string()
      .min(1)
      .max(64 * 1024),
    conversationId: id.optional(),
  })
  .strict()
const transcript = z.object({ routeId: id, id, text }).strict()
const retry = z.object({ id, text, conversationId: id.optional() }).strict()
const tool = z
  .object({
    name: z.enum([
      'maestrly_overview',
      'ask_assistant',
      'answer_confirmation',
      'conversation_status',
      'transfer_call',
      'return_to_assistant',
    ]),
    fallback: z.enum(['ask_assistant', 'maestrly_overview']).optional(),
    arguments: z.string().max(20_000),
    heard: z.array(z.string().max(200_000)).max(50),
    routeId: id.optional(),
    requestId: id.optional(),
    promptId: id.optional(),
    transcriptIds: z.array(id).max(50).optional(),
  })
  .strict()

export function registerVoiceIpc(
  reg: IpcRegistrar,
  deps: AssistantIpcDeps,
  isAssistantSender: (deps: AssistantIpcDeps, event: IpcMainEvent | IpcMainInvokeEvent) => boolean
) {
  const drafts = new VoiceDrafts(() => deps.window()?.send('assistant:voice-drafts-changed'))
  let session: { call: VoiceCall; callId: string | null; detach: () => void } | null = null
  let tap: VoicePending | undefined
  setPendingVoiceResolver(
    () => session?.call.pendingActive ?? (!!tap?.active && getAssistantSettings().voice.autoSpeak)
  )
  let detachTap: (() => void) | undefined
  const endTap = () => {
    tap?.close()
    tap = undefined
    detachTap?.()
    detachTap = undefined
  }
  let generation = 0
  let observingQueue = false

  const closeSession = () => {
    endTap()
    const old = session
    session = null
    if (!old) return
    old.detach()
    if (old.callId) void hangUpRealtimeCall(old.callId)
    old.call.close()
  }

  const stop = () => {
    generation++
    closeSession()
  }

  const pendingCommand = z.union([
    z.object({ action: z.enum(['poll', 'list', 'close']) }).strict(),
    z.object({ action: z.literal('answer'), id, text }).strict(),
  ])
  reg.mhandle('assistant:pending-voice', async (event, raw: unknown) => {
    if (!isAssistantSender(deps, event)) throw new Error('Assistant window required')
    const input = pendingCommand.parse(raw)
    const { enabled, voice } = getAssistantSettings()
    if (input.action === 'close' || session || !enabled || !voice.autoSpeak) {
      endTap()
      return {}
    }
    if (!tap) {
      const current = new VoicePending(deps.locale() === 'pt-BR' ? 'pt-BR' : 'en')
      tap = current
      event.sender.once('destroyed', endTap)
      detachTap = () => event.sender.removeListener('destroyed', endTap)
    }
    const current = tap
    const message =
      input.action === 'answer'
        ? (await current.answer(input.id, input.text)).text
        : await current.refresh(input.action === 'list')
    return tap === current ? { prompt: current.prompt, localQuestion: current.localQuestion, text: message } : {}
  })

  async function delivery(sender: WebContents, assistantId: string, retrying = false) {
    const chat = await import('../../chat/service')
    if (!observingQueue) {
      chat.observeVoiceQueue((key, status, instruction) => {
        if (status === 'unconsumed') {
          if (instruction) drafts.unconsumed(instruction)
        } else drafts.settle(key, status)
        session?.call.updateReceipt(key, status)
      })
      observingQueue = true
    }
    const deliver = (input: VoiceInstruction) => {
      if (input.conversationId.startsWith('host:')) {
        const leg = session?.call.current
        const routeId = retrying ? null : leg?.routeId
        if (routeId === undefined || (!retrying && leg?.target?.conversationId !== input.conversationId))
          return Promise.resolve({ status: 'failed' as const, error: 'route-unavailable' })
        return deliverRemoteVoice(input, routeId, (id, status) => {
          drafts.settle(id, status, true)
          session?.call.updateReceipt(id, status === 'uncertain' ? 'unconsumed' : status)
        })
      }
      // The main chat owns its own stream even if the assistant window closes.
      const wc = input.conversationId === assistantId ? sender : (getMainWebContents() ?? sender)
      return chat.deliverVoiceInstruction(wc, input)
    }
    return { deliver }
  }

  reg.mhandle('assistant:call-conversation', async (event, raw: unknown) => {
    if (isRemoteUiTarget(event.sender) || !getAssistantSettings().enabled) return false
    const win = deps.window()
    if (!win) return false
    const { resolveVoiceTarget } = await import('./voice-routing')
    const resolved = await resolveVoiceTarget(
      { conversationId: id.parse(raw) },
      (await ensureAssistantConversation()).id
    )
    if ('error' in resolved) return false
    await win.show({ listen: true, conversationId: resolved.target.conversationId })
    return true
  })

  reg.mhandle('assistant:realtime-start', async (event, raw: unknown) => {
    if (!isAssistantSender(deps, event)) throw new Error('Only the assistant window starts a voice call')
    const { sdp, conversationId } = start.parse(raw)
    // The call takes over from the tap-mode prompt before anything can answer it.
    endTap()
    const current = ++generation
    const { voice, enabled } = getAssistantSettings()
    if (!enabled) throw new Error('Assistant disabled')
    let target: VoiceTarget | null = null
    if (conversationId) {
      const { resolveVoiceTarget } = await import('./voice-routing')
      const resolved = await resolveVoiceTarget({ conversationId }, (await ensureAssistantConversation()).id)
      if ('error' in resolved) throw new Error('Conversation unavailable')
      target = resolved.target
    }
    const locale = deps.locale() === 'pt-BR' ? 'pt-BR' : 'en'
    if (generation !== current) throw new Error('Voice start superseded')
    const result = await startRealtimeCall(sdp, {
      model: voice.realtimeModel,
      voice: voice.realtimeVoice,
      speed: voice.speed,
      locale,
      target,
    })
    if (!result.ok) return result
    try {
      const [
        { resolveVoiceTarget, voiceConversationStatus, voiceAssistantStatus, voiceExcerpt },
        assistant,
        { listSwarm },
      ] = await Promise.all([
        import('./voice-routing'),
        ensureAssistantConversation(),
        import('../../chat/maestro-swarm'),
      ])
      const { deliver } = await delivery(event.sender, assistant.id)
      if (generation !== current || !isAssistantSender(deps, event)) throw new Error('Voice start superseded')
      const call = new VoiceCall(
        {
          assistantId: assistant.id,
          assistantName: assistant.name,
          locale,
          drafts,
          resolve: (input) => resolveVoiceTarget(input, assistant.id),
          status: (target, routeId) =>
            target?.hostName
              ? remoteVoiceStatus(target, routeId)
              : target
                ? voiceConversationStatus(target)
                : voiceAssistantStatus(assistant.id),
          excerpt: voiceExcerpt,
          tasks: listSwarm,
          overview: () => collectAssistantOverview(assistant.id),
          deliver,
          notice: (notice) => deps.window()?.send('assistant:voice-notice', notice),
          pendingDialog: () => new VoicePending(locale),
        },
        target
      )
      if (target?.hostName) {
        await call.attachRemote()
        if (generation !== current || !isAssistantSender(deps, event)) {
          call.close()
          throw new Error('Voice start superseded')
        }
      }
      // Reloads and lost commit replies can leave a session whose route the renderer no longer knows.
      // Replace it only after the new call (including a remote watch) is ready.
      closeSession()
      const destroyed = () => {
        if (session?.call === call) stop()
      }
      event.sender.once('destroyed', destroyed)
      session = { call, callId: result.callId, detach: () => event.sender.removeListener('destroyed', destroyed) }
      return { ...result, route: call.current }
    } catch (error) {
      if (result.callId) void hangUpRealtimeCall(result.callId)
      throw error
    }
  })

  reg.mhandle('assistant:voice-connect', (event, raw: unknown) => {
    if (!isAssistantSender(deps, event) || !session) throw new Error('Voice call unavailable')
    const input = z.object({ routeId: id, conversationId: id }).strict().parse(raw)
    return session.call.connect(input.routeId, input.conversationId)
  })
  reg.mhandle('assistant:voice-commit', (event, raw: unknown) => {
    if (!isAssistantSender(deps, event) || !session) throw new Error('Voice call unavailable')
    const input = z.object({ routeId: id, nextId: id }).strict().parse(raw)
    return session.call.commit(input.routeId, input.nextId)
  })
  reg.mhandle('assistant:voice-transcript', (event, raw: unknown) => {
    if (!isAssistantSender(deps, event) || !session) throw new Error('Voice call unavailable')
    session.call.remember(transcript.parse(raw))
  })
  reg.mhandle('assistant:realtime-tool', async (event, raw: unknown) => {
    if (!isAssistantSender(deps, event)) throw new Error('Only the assistant window calls the voice tools')
    const input = tool.parse(raw)
    let args: unknown
    try {
      args = JSON.parse(input.arguments || '{}')
    } catch {
      return JSON.stringify({ error: 'The arguments are not valid JSON.' })
    }
    if (!session) return JSON.stringify({ error: 'The voice call ended.' })
    return session.call.call(input, args)
  })
  reg.mon('assistant:realtime-stop', (event, routeId: unknown) => {
    if (isAssistantSender(deps, event) && (routeId === session?.call.current.routeId || (!session && !routeId))) stop()
  })
  reg.mhandle('assistant:voice-drafts', (event) => {
    if (!isAssistantSender(deps, event)) throw new Error('Voice drafts unavailable')
    return drafts.list()
  })
  reg.mhandle('assistant:voice-discard', (event, raw: unknown) => {
    if (!isAssistantSender(deps, event)) throw new Error('Voice drafts unavailable')
    drafts.discard(id.parse(raw))
  })
  reg.mhandle('assistant:voice-retry', async (event, raw: unknown) => {
    if (!isAssistantSender(deps, event)) throw new Error('Voice drafts unavailable')
    const input = retry.parse(raw)
    const original = drafts.get(input.id)
    if (!original) return { status: 'failed', error: 'draft-unavailable' }
    const assistant = await ensureAssistantConversation()
    let conversationId = input.conversationId ?? original.conversationId
    let targetName = assistant.name
    if (conversationId !== assistant.id) {
      const { resolveVoiceTarget } = await import('./voice-routing')
      const resolved = await resolveVoiceTarget({ conversationId }, assistant.id)
      if ('error' in resolved) return { status: 'failed', error: 'target-unavailable' }
      conversationId = resolved.target.conversationId
      targetName = resolved.target.hostName
        ? resolved.target.name + ' · ' + resolved.target.hostName
        : resolved.target.name
    }
    const { deliver } = await delivery(event.sender, assistant.id, true)
    return drafts.submit([input.id], { conversationId, targetName }, input.text, deliver, true)
  })
  return stop
}
