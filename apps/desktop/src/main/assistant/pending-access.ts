import { z } from 'zod'
import { botRef, hostRef, localRef, parseOverviewRef } from '../../shared/assistant-overview'
import { acceptsAnswer, pendingDecision, type PendingAnswer, type PendingTarget } from '../../shared/assistant-pending'
import { assistantBotServer, assistantHostAccess } from './assistant-context'
import { DECIDE, fleetItem, remoteSnapshot } from './pending-data'
import { voiceExcerpt } from './realtime/voice-excerpt'

export interface PendingList {
  items: PendingTarget[]
  unavailable: string[]
}

/** Poll only the live brokers and paired inboxes. No chat history, workspace scans or side effects. */
export async function readPending(): Promise<PendingList> {
  const [{ localSnapshot }, { fleetServers }] = await Promise.all([
    import('./pending-host'),
    import('../fleet/client/servers'),
  ])
  const access = assistantHostAccess()
  const unavailable: string[] = []
  const items: PendingTarget[] = []
  for (const client of fleetServers.clients()) {
    const server = await assistantBotServer(client.serverId)
    if (!server?.connected) continue
    const snapshot = server.snapshot()
    for (const entry of snapshot.inbox) {
      const bot = snapshot.bots.find((b) => b.id === entry.botId && b.lifecycle !== 'archived')
      if (bot)
        items.push({
          ...fleetItem(entry, bot.name),
          ref: botRef(client.serverId, bot.id),
          place: voiceExcerpt(server.name, 120),
        })
    }
  }
  const hosts = access?.hosts() ?? []
  if (access)
    await Promise.all(
      hosts.map(async (host) => {
        const place = voiceExcerpt(host.label || host.id, 120)
        if (host.state !== 'online') {
          unavailable.push(place)
          return
        }
        try {
          const rows = await remoteSnapshot(access.invoker.invoke, host.id)
          for (const row of rows) items.push({ ...row, ref: hostRef(host.id, row.conversationId), place })
        } catch {
          unavailable.push(place)
        }
      })
    )
  // A click can remove a local question while a remote host is still reporting its snapshot.
  const local = localSnapshot().map((p) => ({ ...p, ref: localRef(p.conversationId), place: '' }))
  return { items: [...local, ...items], unavailable }
}

const dispatch = z.union([
  z.literal('declined'),
  z.literal('unconfirmed'),
  z
    .object({ started: z.number().int().nonnegative(), total: z.number().int().positive() })
    .refine((d) => d.started <= d.total),
])
export type Delivery = 'accepted' | 'stale' | 'unknown' | z.infer<typeof dispatch>
function delivery(raw: unknown, revision: string): Delivery {
  const parsed = z
    .object({ version: z.literal(1), ok: z.boolean(), revision: z.string().optional(), dispatch: dispatch.optional() })
    .safeParse(raw)
  if (!parsed.success) return 'unknown'
  if (!parsed.data.ok) return 'stale'
  return parsed.data.revision === revision ? (parsed.data.dispatch ?? 'accepted') : 'unknown'
}

/** Every write has exactly one destination. Never retry a write, even on timeout. */
export async function applyPending(
  target: PendingTarget,
  answer: PendingAnswer,
  live: () => boolean
): Promise<Delivery> {
  const { conversationId, itemId, revision, detail } = target
  const ref = parseOverviewRef(target.ref)
  const parsed = pendingDecision.safeParse({ version: 1, conversationId, itemId, revision, answer })
  if (!parsed.success || !ref || !acceptsAnswer(detail, parsed.data.answer) || !live()) return 'stale'
  try {
    if (ref.kind === 'bot') {
      const [{ resolveBotInteraction }, server] = await Promise.all([
        import('../fleet/client/bot-actions'),
        assistantBotServer(ref.serverId),
      ])
      if (!server?.connected || ref.botId !== conversationId) return 'stale'
      const snapshot = server.snapshot()
      const bot = snapshot.bots.find((b) => b.id === ref.botId && b.lifecycle !== 'archived')
      const entry =
        bot && snapshot.inbox.find((i) => i.botId === bot.id && fleetItem(i, bot.name).revision === revision)
      if (!entry || !live() || answer.kind === 'plan' || answer.kind === 'revision') return 'stale'
      await resolveBotInteraction(
        server.fleet,
        ref.botId,
        entry.interaction.id,
        answer.kind === 'dismiss'
          ? { kind: 'question_dismiss' }
          : answer.kind === 'permission'
            ? { kind: 'permission', reply: answer.decision === 'allow' ? 'once' : 'reject' }
            : answer
      )
      return 'accepted'
    }
    if (ref.conversationId !== conversationId) return 'stale'
    if (ref.kind === 'local') {
      const { decidePending } = await import('./pending-host')
      if (!live()) return 'stale'
      return delivery(await decidePending(parsed.data), revision)
    }
    const access = assistantHostAccess()
    if (!access?.invoker.online(ref.hostId)) return 'stale'
    return delivery(await access.invoker.invoke(ref.hostId, DECIDE, [parsed.data], { timeoutMs: 10000 }), revision)
  } catch {
    return 'unknown'
  }
}
