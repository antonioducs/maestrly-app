import { normalizeChatMode } from '../../shared/chat-mode'
import type { Conversation } from '../../shared/conversation'
import type { ChatBehavior } from '../../shared/conversation-experience'
import { GLOBAL_MAESTRO_STRATEGY_PROFILE_ID, type PoolRoutingTurn } from '../../shared/maestro'
import { defaultPoolRouting, type PoolRoutingState } from '../../shared/pool-routing'
import { incompleteMigrationForConversation } from '../conversation-migration/store'
import { isBotMode } from '../fleet/instance/config'
import type { IpcRegistrar } from '../ipc-registrar'
import { getConversation, getConvUiPrefs, patchConvUiPrefs } from '../store'
import { autonomousPolicy } from './autonomous'
import { getConversationMaestroConfig, getGlobalMaestroConfig } from './maestro-config'
import { listMaestroStrategyProfiles } from './maestro-strategy-profiles'
import { currentMaestroWorkerTurn } from './maestro-worker-turn'
import { catalogModelLabel } from './model-meta'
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

function routingProfiles(conversationId: string) {
  // A chat converted from Maestro may already have its own pool. Keep it selectable
  // without overwriting the configuration used when switching back to Maestro.
  const prefs = getConvUiPrefs(conversationId)
  const local = prefs.maestro?.config ? getConversationMaestroConfig(conversationId) : undefined
  const profiles = listMaestroStrategyProfiles(null).items
  const options =
    local?.source === 'conversation' || local?.source === 'project'
      ? [{ id: 'local:conversation', source: 'conversation' as const, name: '', config: local.config }, ...profiles]
      : profiles
  const id = prefs.chat?.poolRoutingProfileId ?? options[0].id
  // A removed profile falls back to global, never to Maestro's last-used choice.
  const selected =
    options.find((profile) => profile.id === id) ??
    profiles.find((profile) => profile.id === GLOBAL_MAESTRO_STRATEGY_PROFILE_ID)!
  return { options, selected }
}

/** Admission owns this copy. Both the prompt and dispatch runtime use it even after a settings change. */
export function freezePoolRoutingTurn(conversation: Conversation, mode: ChatBehavior): PoolRoutingTurn | undefined {
  if (!routingFlags(conversation, mode).enabled) return undefined
  // Avoid loading every custom profile on ordinary turns with the default pool.
  const profileId = getConvUiPrefs(conversation.id).chat?.poolRoutingProfileId
  const { strategy, pool } = !profileId
    ? getConversationMaestroConfig(conversation.id).config
    : profileId === GLOBAL_MAESTRO_STRATEGY_PROFILE_ID
      ? getGlobalMaestroConfig().config
      : routingProfiles(conversation.id).selected.config
  return { strategy, pool: pool.filter((resource) => resource.enabled) }
}

export function getPoolRoutingState(conversation: Conversation): PoolRoutingState {
  const flags = routingFlags(conversation)
  if (!flags.available) return { ...flags, resources: [] }
  const { options, selected } = routingProfiles(conversation.id)
  const profiles = options.map(({ id, name, source, config }) => ({ id, name, source, strategy: config.strategy }))
  const resources = selected.config.pool
    .filter((resource) => resource.enabled)
    .map(({ id, label, description, mode, candidates }) => {
      const first = candidates[0]
      return { id, label, description, mode, modelLabel: first ? catalogModelLabel(first.modelId) : null }
    })
  return { ...flags, resources, profiles, profileId: selected.id }
}

function requireConversation(id: unknown): Conversation {
  const conversation = typeof id === 'string' && id.trim() ? getConversation(id) : undefined
  if (!conversation) throw new Error('Invalid conversation.')
  return conversation
}

export function registerPoolRoutingIpc(reg: Pick<IpcRegistrar, 'handle' | 'mhandle'>): void {
  reg.handle('chat:pool-routing:get', (_event, id: unknown) => getPoolRoutingState(requireConversation(id)))
  reg.mhandle('chat:pool-routing:set', (_event, id: unknown, enabled: unknown, profileId?: unknown) => {
    const conversation = requireConversation(id)
    if (typeof enabled !== 'boolean') throw new Error('Expected a boolean for Agent Pool routing.')
    if (conversation.experience === 'maestro') throw new Error('Maestro always uses its Agent Pool.')
    if (!routingFlags(conversation).available)
      throw new Error('Agent Pool routing is unavailable in this conversation.')
    const chat = { ...getConvUiPrefs(conversation.id).chat, poolRouting: enabled }
    if (profileId !== undefined) {
      if (typeof profileId !== 'string' || !routingProfiles(conversation.id).options.some(({ id }) => id === profileId))
        throw new Error('Unknown delegation profile.')
      chat.poolRoutingProfileId = profileId
    }
    patchConvUiPrefs(conversation.id, { chat })
    return getPoolRoutingState(conversation)
  })
}
