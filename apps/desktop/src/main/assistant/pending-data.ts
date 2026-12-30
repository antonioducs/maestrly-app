import { createHash } from 'node:crypto'
import type { FleetInboxItem } from '@maestrly/bot-fleet-protocol'
import { pendingDetail, pendingSnapshot, type PendingDetail, type PendingItem } from '../../shared/assistant-pending'
import { overviewSummary, type OverviewPending } from '../../shared/assistant-overview'
import type { HostInvoker } from '../remote-host/host-invoker'
import { voiceExcerpt } from './realtime/voice-excerpt'

export const SNAPSHOT = 'chat:pending-snapshot'
export const DECIDE = 'chat:pending-decide'

/** Never offer a choice whose wording would change on its way to speech. */
export function safeForVoice(value: string): boolean {
  if (value.length > 64000) return false
  return (
    voiceExcerpt(value, Math.max(4096, value.length)) === value.replace(/\s+/g, ' ').trim() &&
    !value.includes('[redacted]')
  )
}

function publicDetail(detail: PendingDetail): PendingDetail {
  const parsed = pendingDetail.safeParse(detail)
  if (!parsed.success) return { kind: 'protected' }
  let safe = true
  JSON.stringify(parsed.data, (_key, value) => {
    if (typeof value === 'string' && !safeForVoice(value)) safe = false
    return value
  })
  return safe ? parsed.data : { kind: 'protected' }
}

export function pendingItem(
  scope: Pick<PendingItem, 'conversationId' | 'name' | 'workspace'>,
  itemId: string,
  instance: unknown,
  detail: PendingDetail
): PendingItem {
  const revision = createHash('sha256')
    .update(JSON.stringify([scope, itemId, instance, detail]))
    .digest('hex')
  return {
    ...scope,
    name: voiceExcerpt(scope.name, 160),
    workspace: scope.workspace && voiceExcerpt(scope.workspace, 160),
    itemId,
    revision,
    detail: publicDetail(detail),
  }
}

export function fleetItem({ botId, interaction: i }: FleetInboxItem, name: string): PendingItem {
  const detail: PendingDetail =
    i.kind === 'permission'
      ? { kind: 'permission', title: i.title, tool: i.tool?.name ?? '', preview: i.detail ?? i.tool?.target ?? '' }
      : i.kind === 'help'
        ? { kind: 'help', reason: i.reason }
        : {
            kind: 'question',
            fields: i.questions.map((q) => ({
              header: q.header ?? '',
              question: q.question,
              multiSelect: q.multiSelect,
              options: q.options.map((o) => ({ label: o.label, description: o.description ?? '' })),
            })),
          }
  return pendingItem({ conversationId: botId, name, workspace: i.runId ?? null }, i.kind + ':' + i.id, i, detail)
}

export function overviewItem({ itemId, revision, detail }: PendingItem): OverviewPending {
  const need = itemId.startsWith('plan:') ? 'plan' : itemId.startsWith('permission:') ? 'approval' : 'question'
  const summary =
    detail.kind === 'permission'
      ? [detail.title, detail.preview].filter(Boolean).join(': ')
      : detail.kind === 'question'
        ? detail.fields[0].question
        : detail.kind === 'plan'
          ? detail.title || detail.plan
          : detail.kind === 'help'
            ? detail.reason
            : ''
  return { itemId, revision, detail, need, summary: overviewSummary(summary) }
}

export async function remoteSnapshot(invoke: HostInvoker['invoke'], hostId: string) {
  const raw = await invoke(hostId, SNAPSHOT, [1], { timeoutMs: 3000 })
  const parsed = pendingSnapshot.safeParse(raw)
  if (!parsed.success) throw new Error('Incompatible pending interaction protocol')
  return parsed.data.items.map((item) => ({
    ...item,
    name: voiceExcerpt(item.name, 160),
    workspace: item.workspace && voiceExcerpt(item.workspace, 160),
    detail: publicDetail(item.detail),
  }))
}
