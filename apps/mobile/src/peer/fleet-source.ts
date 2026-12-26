import type { FleetSource } from '../fleet/source'
import type { PairedServer } from '../servers/registry'

/**
 * Inert `FleetSource` for a direct computer connection: computers host chats and workspaces (no bot fleet), so no
 * fleet HTTP requests or SSE streams are opened while screens that subscribe to `FleetProvider` keep an empty state.
 */
export function createComputerFleetSource(server: PairedServer): FleetSource {
  return {
    serverId: server.id,
    features: server.features,
    call: (async (key: string) => {
      if (key === 'botsList') return { bots: [] }
      if (key === 'inbox') return { items: [] }
      if (key === 'environmentsList') return { environments: [] }
      if (key === 'meta') {
        return {
          protocol: 1,
          gatewayVersion: 'computer',
          botImage: '',
          botImageVersion: null,
          features: server.features,
          moreFeatures: [],
        }
      }
      throw new Error(`Bot fleet route "${key}" is unavailable on a paired computer`)
    }) as FleetSource['call'],
    openEvents(handlers) {
      handlers.onState('open')
      return { close() {}, reconnectNow() {} }
    },
    imageSource: () => ({ uri: '' }),
    fileSource: () => ({ uri: '', headers: {} }),
    readAttachment: async () => '',
  }
}
