import type { IpcMainInvokeEvent } from 'electron'
import type { MaestroSwarmTask } from '../../shared/maestro-swarm'
import { z } from 'zod'
import { getConversation } from '../store/conversations'
import type { MaestroDecision, MaestroDecisionAnswerResult } from '../../shared/maestro-decisions'
import {
  conversationsWithOpenMaestroDecisions,
  getMaestroDecision,
  listPendingMaestroDecisions,
} from '../store/maestro-decisions'
import { listMaestroQueue } from '../store/maestro-queue'
import { getConversationLinkService } from '../conversation-link-service'
import { listSwarm, stopSwarm } from './maestro-swarm'

export interface MaestroSwarmIpcRegistrar {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  mhandle: (channel: string, fn: (event: IpcMainInvokeEvent, ...args: any[]) => unknown) => void
}

export interface MaestroSwarmIpcDeps {
  stopChat?: (conversationId: string) => Promise<void> | void
  answerDecision?: (input: {
    conversationId: string
    decisionId: string
    revision: number
    answer: unknown
  }) => MaestroDecisionAnswerResult | Promise<MaestroDecisionAnswerResult>
}

export type MaestroSwarmStopResult =
  { ok: true; stopped: number } | { ok: false; stopped: 0; error: 'invalid-conversation' }

async function defaultStopChat(conversationId: string): Promise<void> {
  const { stopChat } = await import('./service')
  await stopChat(conversationId)
}

function validConversationId(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

const rootId = z
  .string()
  .min(1)
  .max(300)
  .refine((id) => getConversation(id)?.experience === 'maestro', 'Invalid Maestro conversation')
const queueQuery = z.tuple([
  rootId,
  z.enum(['summary', 'queue', 'history']),
  z.string().max(512).nullish(),
  z.number().int().min(1).max(50).optional(),
])
const resolveRequest = z.tuple([
  rootId,
  z.array(z.string().trim().min(1).max(300)).min(1).max(1000),
  z.enum(['cancel', 'dismiss']),
])

const decisionAnswer = z
  .object({
    conversationId: z.string().min(1).max(300),
    decisionId: z.string().min(1).max(100),
    revision: z.number().int().min(1),
    answer: z.unknown(),
  })
  .strict()

async function defaultAnswerDecision(input: Parameters<NonNullable<MaestroSwarmIpcDeps['answerDecision']>>[0]) {
  const { answerMaestroDecision } = await import('./service')
  return answerMaestroDecision(input)
}

export function registerMaestroSwarmIpc(reg: MaestroSwarmIpcRegistrar, deps?: MaestroSwarmIpcDeps): void {
  const stopChat = deps?.stopChat ?? defaultStopChat
  const answerDecision = deps?.answerDecision ?? defaultAnswerDecision

  reg.mhandle('chat:maestro:queue:get', (_event, id: unknown, view: unknown, cursor: unknown, limit: unknown) =>
    listMaestroQueue(...queueQuery.parse([id, view, cursor, limit]))
  )
  reg.mhandle('chat:maestro:queue:pause', async (_event, id: unknown, paused: unknown) => {
    const service = await getConversationLinkService()
    service.setMaestroQueuePaused(rootId.parse(id), z.boolean().parse(paused))
  })
  reg.mhandle('chat:maestro:queue:resolve', async (_event, id: unknown, ids: unknown, action: unknown) => {
    const service = await getConversationLinkService()
    return service.resolveMaestroReturns(...resolveRequest.parse([id, ids, action]))
  })

  // `also`: decisions a client showed before, to tell it how each one ended.
  reg.mhandle('chat:maestro:decisions:list', (_event, conversationId: unknown, also: unknown): MaestroDecision[] => {
    if (!validConversationId(conversationId)) return []
    const pending = listPendingMaestroDecisions(conversationId)
    const settled = (Array.isArray(also) ? also.slice(0, 200) : []).flatMap((id): MaestroDecision[] => {
      if (typeof id !== 'string' || pending.some((decision) => decision.id === id)) return []
      const decision = getMaestroDecision(id)
      return decision?.conversationId === conversationId ? [decision] : []
    })
    return [...pending, ...settled]
  })
  reg.mhandle('chat:maestro:decisions:open', (): string[] => conversationsWithOpenMaestroDecisions())
  reg.mhandle('chat:maestro:decision:answer', (_event, input: unknown) => {
    const { answer, ...target } = decisionAnswer.parse(input)
    return answerDecision({ ...target, answer })
  })

  reg.mhandle('chat:maestro:swarm:get', (_event, conversationId: unknown): MaestroSwarmTask[] =>
    validConversationId(conversationId) ? listSwarm(conversationId) : []
  )

  reg.mhandle('chat:maestro:swarm:stop', async (_event, conversationId: unknown): Promise<MaestroSwarmStopResult> => {
    if (!validConversationId(conversationId)) {
      return { ok: false, stopped: 0, error: 'invalid-conversation' }
    }
    const { workerConversationIds } = stopSwarm(conversationId)
    const targets = [conversationId, ...new Set(workerConversationIds.filter((id) => id !== conversationId))]
    await Promise.allSettled(targets.map((id) => Promise.resolve().then(() => stopChat(id))))
    return { ok: true, stopped: workerConversationIds.length }
  })
}
