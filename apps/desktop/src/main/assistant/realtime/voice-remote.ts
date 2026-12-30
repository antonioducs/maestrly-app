import { z } from 'zod'
import { hostRef, parseOverviewRef } from '../../../shared/assistant-overview'
import { isRemoteHostId, isValidHostId } from '../../../shared/host-key'
import { tFor } from '../../../shared/i18n'
import type { SupportedLocale } from '../../../shared/locale'
import type { VoiceInstruction, VoiceNotice, VoiceReceipt, VoiceRoute, VoiceTarget } from '../../../shared/voice-chat'
import { assistantHostAccess, type AssistantHostAccess } from '../assistant-context'
import { voiceExcerpt } from './voice-excerpt'

type Host = ReturnType<AssistantHostAccess['hosts']>[number]
// Leave room for a host prefix and the surrounding option within the 300 character tool limit.
export const hostConversationId = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,159}$/)
const targetSchema = z.object({
  conversationId: hostConversationId,
  name: z
    .string()
    .max(120)
    .transform((value) => voiceExcerpt(value, 120)),
  workspaceName: z
    .string()
    .max(100)
    .transform((value) => voiceExcerpt(value, 100))
    .nullable(),
  maestro: z.boolean(),
  branch: z.string().max(100).nullable().optional(),
})
const noticeSchema = z.object({
  routeId: z.string(),
  kind: z.enum(['result', 'progress', 'question', 'error']),
  text: z.string().max(2000),
})
// Accept only the public status fields understood by voice. Never copy arbitrary host response fields into Realtime.
const safeText = z.string().transform((value) => voiceExcerpt(value, 600))
const pending = z.object({
  questions: z.number(),
  permissions: z.number(),
  planReview: z.enum(['person', 'maestro']).nullable(),
  onCard: safeText.array().max(2).optional(),
})
const worker = z.object({ name: safeText, status: safeText, running: z.boolean(), pending })
const task = z.object({
  key: safeText,
  title: safeText,
  phase: safeText,
  agent: safeText.nullable(),
  worker: worker.nullable(),
  note: safeText.nullable(),
  dependsOn: safeText.array().max(6),
  dependencyCount: z.number().optional(),
})
const statusSchema = worker.extend({
  workspace: safeText.nullable(),
  mode: safeText,
  queued: z.number(),
  recent: z.array(z.object({ role: z.enum(['user', 'assistant']), text: safeText })).max(3),
  lastAnswer: safeText.nullable(),
  maestro: z
    .object({
      total: z.number(),
      tasks: task.array().max(12),
      queue: z.object({ paused: z.boolean(), pending: z.number(), mergedPending: z.number() }),
    })
    .optional(),
  truncated: z.boolean().optional(),
})
const receiptSchema = z.object({ id: z.string(), status: z.enum(['started', 'failed', 'cancelled']) })

function validHost(host: Host) {
  return isRemoteHostId(host.id) && isValidHostId(host.id)
}

const hostLabel = (host: Host) => voiceExcerpt(host.label || host.id, 80) || host.id

function scoped(host: Host, target: VoiceTarget) {
  return { ...target, conversationId: hostRef(host.id, target.conversationId), hostName: hostLabel(host) }
}

function connection(key: string) {
  const ref = parseOverviewRef(key)
  const access = assistantHostAccess()
  if (!access || ref?.kind !== 'host') return
  const host = access.hosts().find((h) => h.id === ref.hostId && validHost(h) && h.state === 'online')
  if (!host) return
  const invoke = async (input: object, timeoutMs = 3000) =>
    access.invoker.invoke<unknown>(host.id, 'chat:voice', [input], { timeoutMs })
  return { access, host, invoke, conversationId: ref.conversationId }
}

export async function remoteVoiceCatalog() {
  const access = assistantHostAccess()
  if (!access) return []
  return Promise.all(
    access
      .hosts()
      .filter(validHost)
      .map(async (host) => {
        const label = hostLabel(host)
        if (host.state === 'online') {
          try {
            const result = await access.invoker.invoke(host.id, 'chat:voice', [{ op: 'list' }], { timeoutMs: 3000 })
            const rows = targetSchema.array().parse(result)
            return { label, targets: rows.map(({ branch, ...target }) => ({ target: scoped(host, target), branch })) }
          } catch {
            // An older host cannot confirm admission. Never emulate a call with a relay.
          }
        }
        return { label, targets: null }
      })
  )
}

export async function remoteVoiceTarget(key: string) {
  const remote = connection(key)
  if (!remote) return
  try {
    const target = targetSchema.parse(await remote.invoke({ op: 'target', conversationId: remote.conversationId }))
    if (target.conversationId === remote.conversationId) return scoped(remote.host, target)
  } catch {
    // A disconnected, incompatible or malformed host cannot be a destination.
  }
}

export async function remoteVoiceStatus(target: VoiceTarget, routeId: string) {
  const remote = connection(target.conversationId)
  if (remote) {
    const value = await remote.invoke({ op: 'status', routeId, conversationId: remote.conversationId })
    if (typeof value === 'string' && value.length <= 16000) {
      const status = statusSchema.safeParse(JSON.parse(value))
      if (status.success && status.data.name === target.name && status.data.workspace === target.workspaceName)
        return JSON.stringify({ ...status.data, computer: target.hostName })
    }
  }
  return JSON.stringify({ error: 'Remote status unavailable.' })
}

export async function watchRemoteVoice(
  route: VoiceRoute,
  locale: SupportedLocale,
  notice: (notice: VoiceNotice) => void
) {
  const target = route.target
  const remote = target && connection(target.conversationId)
  if (!remote?.access.onEvent || !target) throw new Error('Remote voice unavailable')
  const { access, host, invoke, conversationId } = remote
  const { routeId } = route
  let disconnected = false
  const off = remote.access.onEvent((id, channel, args) => {
    if (disconnected || id !== host.id || channel !== 'chat:voice-notice') return
    const parsed = noticeSchema.safeParse(args[0])
    if (parsed.success && parsed.data.routeId === routeId)
      notice({ ...parsed.data, text: voiceExcerpt(parsed.data.text, 2000) })
  })
  const changed = access.onChanged?.(() => {
    if (disconnected || access.invoker.online(host.id)) return
    disconnected = true
    notice({ routeId, kind: 'error', text: tFor(locale, 'main')('assistant.voiceHostDisconnected') })
  })
  const stop = () => {
    off()
    changed?.()
    void invoke({ op: 'leave', routeId }).catch(() => {})
  }
  try {
    const result = targetSchema.parse(await invoke({ op: 'watch', conversationId, routeId, locale }))
    if (
      disconnected ||
      !access.invoker.online(host.id) ||
      result.conversationId !== conversationId ||
      result.name !== target.name ||
      result.workspaceName !== target.workspaceName ||
      result.maestro !== target.maestro ||
      hostLabel(host) !== target.hostName
    )
      throw new Error('Voice destination changed')
    return stop
  } catch (error) {
    stop()
    throw error
  }
}

export async function deliverRemoteVoice(
  input: VoiceInstruction,
  routeId: string | null,
  settle: (id: string, status: 'started' | 'cancelled' | 'failed' | 'uncertain') => void
): Promise<VoiceReceipt> {
  const remote = connection(input.conversationId)
  if (!remote?.access.onEvent) return { status: 'failed', error: 'remote-unavailable' }
  const { access, host, conversationId, invoke } = remote
  const { id, text } = input
  let queued = false
  const off = remote.access.onEvent((source, channel, args) => {
    if (source !== host.id || channel !== 'chat:voice-receipt') return
    const result = receiptSchema.safeParse(args[0])
    if (!result.success || result.data.id !== id) return
    stop()
    settle(id, result.data.status)
  })
  const changed = access.onChanged?.(() => {
    if (!access.invoker.online(host.id)) {
      stop()
      settle(id, 'uncertain')
    }
  })
  function stop() {
    off()
    changed?.()
  }
  try {
    const value = (await invoke(
      { op: 'send', conversationId, id, text, routeId },
      10000
    )) as Partial<VoiceReceipt> | null
    if (value?.status === 'failed') return { status: 'failed', error: 'remote-refused' }
    if ((value?.status === 'started' || value?.status === 'queued') && value.messageId === id) {
      queued = value.status === 'queued'
      return { status: value.status, messageId: id }
    }
  } catch {
    // The host may have written the message already. Never retry a lost receipt.
  } finally {
    if (!queued) stop()
  }
  return { status: 'uncertain', error: 'remote-unconfirmed' }
}
