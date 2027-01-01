/**
 * What the conversation is owed by the backstage turns of a Maestro orchestrator. The chat service runs the turns and
 * posts the messages; this reads the swarm to tell whether anything can still wake the orchestrator.
 */
import { backstageTurnDelivery, type BackstageTurnFacts } from '../../shared/maestro-backstage'
import { isMaestroSwarmTaskRunning } from '../../shared/maestro-swarm'
import { getConversationDispatchByDestination } from '../conversation-dispatch-store'
import { awaitsPeerResult } from '../conversation-link-store'
import { listPendingMaestroDecisions } from '../store/maestro-decisions'
import { listMaestroQueue } from '../store/maestro-queue'
import { listMaestroSwarmTasks } from '../store/maestro-swarm'

const STARTING_DISPATCH = new Set(['reserved', 'allocating', 'prepared', 'starting', 'recovery'])

/**
 * Workers whose result is still to come. A phase alone is not proof: one left "implementing" by a run that died would
 * hide that the work stopped.
 */
function activeWorkers(conversationId: string, isRunning: (conversationId: string) => boolean): number {
  return listMaestroSwarmTasks(conversationId).filter((task) => {
    if (!task.conversationId) return false
    if (awaitsPeerResult(conversationId, task.conversationId)) return true
    if (!isMaestroSwarmTaskRunning(task)) return false
    const dispatch = getConversationDispatchByDestination(task.conversationId)
    return isRunning(task.conversationId) || (!!dispatch && STARTING_DISPATCH.has(dispatch.phase))
  }).length
}

/** What a backstage turn that just ended owes the conversation (see backstageTurnDelivery). */
export function backstageDeliveryFor(
  conversationId: string,
  turn: Pick<BackstageTurnFacts, 'outcome' | 'toldPerson'>,
  isRunning: (conversationId: string) => boolean
): ReturnType<typeof backstageTurnDelivery> {
  const decisions = listPendingMaestroDecisions(conversationId)
  const open = decisions.filter((decision) => decision.state === 'open').length
  return backstageTurnDelivery({
    ...turn,
    openDecisions: open,
    answersOnTheWay: decisions.length - open,
    returnsWaiting: listMaestroQueue(conversationId, 'summary').pending,
    workersActive: activeWorkers(conversationId, isRunning),
  })
}
