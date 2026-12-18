import type { MaestroResourceMode, MaestroStrategy, MaestroStrategyProfileCatalogItem } from './maestro'

/** An enabled Agent Pool resource a routed conversation can name with `agent` in `start_conversations`. */
export interface PoolRoutingResource {
  id: string
  label: string
  description: string
  mode: MaestroResourceMode
  /** Display label of the first model candidate; null when the resource inherits the manager's model. */
  modelLabel: string | null
}

/** Agent Pool routing of one conversation (`uiPrefs.chat.poolRouting` with its default applied). */
export interface PoolRoutingState {
  conversationId: string
  /** False in Maestro conversations, which always route through the pool, and for conversations that cannot dispatch. */
  available: boolean
  enabled: boolean
  /** True when the person chose the value on this conversation; false when the default applies. */
  explicit: boolean
  /** Enabled resources of the pool this conversation uses. Routing has no effect while this is empty. */
  resources: PoolRoutingResource[]
  /** Older hosts only support toggling delegation. */
  profileId?: string
  profiles?: Array<{
    id: string
    name: string
    source: MaestroStrategyProfileCatalogItem['source'] | 'conversation'
    strategy: MaestroStrategy
  }>
}

/** Default when `uiPrefs.chat.poolRouting` is absent: on for standalone chats, off for project conversations. */
export function defaultPoolRouting(scope: 'standalone' | 'project'): boolean {
  return scope === 'standalone'
}
