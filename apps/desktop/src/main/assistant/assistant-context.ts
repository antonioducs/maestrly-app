import type { AssistantOverview } from '../../shared/assistant-overview'
import type { FleetServerId } from '../../shared/fleet-servers'
import type { HostId } from '../../shared/host-key'
import type { HostInvoker } from '../remote-host/host-invoker'

/** How the assistant's tools reach remote workspaces hosts: wired by the window process at startup. */
export interface AssistantHostAccess {
  invoker: HostInvoker
  onEvent?(listener: (hostId: HostId, channel: string, args: unknown[]) => void): () => void
  onChanged?(listener: () => void): () => void
  /** The remote hosts this computer knows. */
  hosts(): Array<{ id: HostId; label: string; state: string }>
}

let hostAccess: AssistantHostAccess | null = null

export function setAssistantHostAccess(access: AssistantHostAccess | null): void {
  hostAccess = access
}

export function assistantHostAccess(): AssistantHostAccess | null {
  return hostAccess
}

/** A paired bot server's name: the host name it reports, else its address. */
function serverName(connection: { hostname: string | null; url: string | null }, fallback: string): string {
  if (connection.hostname) return connection.hostname
  if (connection.url) {
    try {
      return new URL(connection.url).host
    } catch {
      return connection.url
    }
  }
  return fallback
}

/** A paired bot server, as the assistant's bot tools reach it; null when none has this id. */
export async function assistantBotServer(serverId: string): Promise<import('./bot-tools').BotToolServer | null> {
  const { fleetServers } = await import('../fleet/client/servers')
  const client = fleetServers.get(serverId as FleetServerId)
  if (!client) return null
  const connection = client.getConnection()
  return {
    fleet: client,
    name: serverName(connection, client.serverId),
    connected: connection.state === 'connected',
    snapshot: () => client.getSnapshot(),
  }
}

/** The overview across this computer, its remote hosts and its bot servers, without `exclude`. */
export async function collectAssistantOverview(
  exclude: string | null,
  opts: { query?: string } = {}
): Promise<AssistantOverview> {
  const [{ createOverviewService }, store, workspaces, chat, plans, { fleetServers }] = await Promise.all([
    import('./overview-service'),
    import('../store'),
    import('../workspace-service'),
    import('../chat/service'),
    import('../plan-broker'),
    import('../fleet/client/servers'),
  ])
  const access = hostAccess
  const service = createOverviewService({
    localWorkspaces: () => workspaces.listWorkspacesWithConversations(false),
    localStandalone: () => store.listStandaloneConversations(false),
    isRunning: (id) => chat.isChatConversationRunning(id),
    pending: (id) => chat.chatPendingInteractions(id),
    hasPendingPlan: (id) => plans.getPending(id) !== null,
    hosts: () => access?.hosts() ?? [],
    invokeHost: (hostId, channel, args, opts) =>
      access ? access.invoker.invoke(hostId, channel, args, opts) : Promise.reject(new Error('No remote hosts here.')),
    fleetClients: () =>
      fleetServers.clients().map((client) => {
        const connection = client.getConnection()
        return {
          serverId: client.serverId,
          serverName: serverName(connection, client.serverId),
          connected: connection.state === 'connected',
          snapshot: () => client.getSnapshot(),
        }
      }),
    now: () => Date.now(),
  })
  return service.collect(exclude, opts)
}
