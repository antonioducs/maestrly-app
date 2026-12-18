import { normalizeChatMode } from '../../shared/chat-mode'
import type { Conversation } from '../../shared/conversation'
import type { ChatBehavior } from '../../shared/conversation-experience'
import type { MaestroResourceV1 } from '../../shared/maestro'
import { defaultPoolRouting, type PoolRoutingState } from '../../shared/pool-routing'
import { incompleteMigrationForConversation } from '../conversation-migration/store'
import { isBotMode } from '../fleet/instance/config'
import type { IpcRegistrar } from '../ipc-registrar'
import { getConversation, getConvUiPrefs, patchConvUiPrefs } from '../store'
import { autonomousPolicy } from './autonomous'
import { freezeMaestroTurn } from './maestro-config'
import { currentMaestroWorkerTurn } from './maestro-worker-turn'
import { getModelMeta } from './model-meta'
import { remoteChatPolicy } from './remote-policy'
import { conversationDispatchToolsAllowed } from './tool-policy'

function routingFlags(conversation: Conversation, mode?: ChatBehavior) {
  const chat = getConvUiPrefs(conversation.id).chat
  const available =
    conversation.experience === 'standard' &&
    !conversation.botOrigin &&
    !conversation.archived &&
    !conversation.isMulti &&
    !isBotMode() &&
    !(conversation.scope === 'standalone' && (conversation.routineId || conversation.routineRunId)) &&
    conversationDispatchToolsAllowed(mode ?? normalizeChatMode(chat?.mode)) &&
    !currentMaestroWorkerTurn(conversation.id) &&
    !autonomousPolicy(conversation.id) &&
    !remoteChatPolicy(conversation.id) &&
    !incompleteMigrationForConversation(conversation.id)
  const preference = chat?.poolRouting
  const explicit = typeof preference === 'boolean'
  return {
    conversationId: conversation.id,
    available,
    explicit,
    enabled: available && (explicit ? preference : defaultPoolRouting(conversation.scope)),
  }
}

function enabledPool(conversationId: string): MaestroResourceV1[] {
  return freezeMaestroTurn(conversationId).pool.filter((resource) => resource.enabled)
}

/** Admission owns this copy. Both the prompt and dispatch runtime use it even after a settings change. */
export function freezePoolRoutingTurn(conversation: Conversation, mode: ChatBehavior): MaestroResourceV1[] | undefined {
  return routingFlags(conversation, mode).enabled ? enabledPool(conversation.id) : undefined
}

export async function getPoolRoutingState(conversation: Conversation): Promise<PoolRoutingState> {
  const flags = routingFlags(conversation)
  const resources = await Promise.all(
    enabledPool(conversation.id).map(async ({ id, label, description, mode, candidates }) => {
      const first = candidates[0]
      const modelLabel = first ? ((await getModelMeta(first.modelId))?.catalogName ?? first.modelId) : null
      return { id, label, description, mode, modelLabel }
    })
  )
  return { ...flags, resources }
}

function requireConversation(id: unknown): Conversation {
  const conversation = typeof id === 'string' && id.trim() ? getConversation(id) : undefined
  if (!conversation) throw new Error('Invalid conversation.')
  return conversation
}

export function registerPoolRoutingIpc(reg: Pick<IpcRegistrar, 'handle' | 'mhandle'>): void {
  reg.handle('chat:pool-routing:get', (_event, id: unknown) => getPoolRoutingState(requireConversation(id)))
  reg.mhandle('chat:pool-routing:set', (_event, id: unknown, enabled: unknown) => {
    const conversation = requireConversation(id)
    if (typeof enabled !== 'boolean') throw new Error('Expected a boolean for Agent Pool routing.')
    if (conversation.experience === 'maestro') throw new Error('Maestro always uses its Agent Pool.')
    if (!routingFlags(conversation).available)
      throw new Error('Agent Pool routing is unavailable in this conversation.')
    const chat = getConvUiPrefs(conversation.id).chat
    patchConvUiPrefs(conversation.id, { chat: { ...chat, poolRouting: enabled } })
    return getPoolRoutingState(conversation)
  })
}
