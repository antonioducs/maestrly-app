/**
 * Turn-scoped provenance for Maestro worker turns.
 *
 * A worker conversation stays an ordinary Maestrly conversation when the person types in it directly;
 * restrictions (no `ask_question`, `review_plan` only in Plan mode, Maestro-managed plan ownership)
 * apply strictly to turns admitted on behalf of a Maestro orchestrator (initial dispatch, Maestro peer
 * messages, orchestrator plan approve/revise turns, and host continuations of those turns).
 */
import { stagePlan } from '../plan-broker'

export interface MaestroWorkerTurnOrigin {
  /** Identity of the admitted run; a later turn in the same conversation carries a different token. */
  token: object
  conversationId: string
  orchestratorConversationId: string
  signal: AbortSignal
}

const workerTurns = new Map<string, MaestroWorkerTurnOrigin>()

export function recordMaestroWorkerTurn(origin: MaestroWorkerTurnOrigin): void {
  workerTurns.set(origin.conversationId, origin)
}

export function clearMaestroWorkerTurn(conversationId: string, token: object): void {
  if (workerTurns.get(conversationId)?.token === token) workerTurns.delete(conversationId)
}

export function currentMaestroWorkerTurn(conversationId: string): MaestroWorkerTurnOrigin | null {
  const origin = workerTurns.get(conversationId)
  return origin && !origin.signal.aborted ? origin : null
}

/** True while a Maestro-orchestrated turn is still unwinding, even after its AbortSignal fires. */
export function hasActiveMaestroWorkerTurn(conversationId: string): boolean {
  return workerTurns.has(conversationId)
}

/**
 * Shared plan-staging entry point for all chat runners: tags the staged plan as Maestro-managed when
 * called inside a live Maestro worker turn, and as a normal human plan otherwise.
 */
export function stageChatPlan(input: {
  conversationId: string
  cwd: string
  plan: string
  title?: string
}): 'maestro' | 'user' {
  const worker = currentMaestroWorkerTurn(input.conversationId)
  stagePlan({
    agentId: input.conversationId,
    cwd: input.cwd,
    plan: input.plan,
    title: input.title,
    ...(worker ? { managedByMaestro: { orchestratorConversationId: worker.orchestratorConversationId } } : {}),
  })
  return worker ? 'maestro' : 'user'
}
