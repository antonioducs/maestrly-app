import {
  FLEET_PROTOCOL_HEADER,
  FLEET_PROTOCOL_VERSION,
  fleetBridgeOrigin,
  MobileBridgeClient,
  MobileBridgeError,
  PEER_PHONE_ENV_ID,
  PEER_PHONE_PATHS,
  type MobileBridgeSocket,
} from '@maestrly/bot-fleet-protocol'
import type { BridgeClientInfo } from '../chats/bridge-source'
import type { ChatsSource } from '../chats/source'
import type { PairedServer } from '../servers/registry'
import type { PinnedTransportNativeModule } from './native-types'
import { createPinnedBridgeSocket, type ComputerEndpointResolver } from './transport'

/** React Native's WebSocket accepts headers as a third argument (used when connecting over trusted HTTPS without pin). */
type NativeWebSocketCtor = new (
  url: string,
  protocols: undefined,
  options: { headers: Record<string, string> }
) => unknown

function openTrustedSocket(url: string, headers: Record<string, string>): MobileBridgeSocket {
  return new (WebSocket as unknown as NativeWebSocketCtor)(url, undefined, { headers }) as MobileBridgeSocket
}

/**
 * Connects `MobileBridgeClient` straight to a paired computer's `/v1/bridge` WebSocket, resolving the best reachable
 * LAN/Tailscale/HTTPS endpoint on each attempt and using TLS certificate pinning whenever connecting directly.
 */
export function createComputerChatsSource(
  server: PairedServer,
  token: string,
  resolver: ComputerEndpointResolver,
  info: BridgeClientInfo,
  readFile: (uri: string) => Promise<string>,
  deps: {
    native: PinnedTransportNativeModule | null
    createTrustedSocket?: (url: string, headers: Record<string, string>) => MobileBridgeSocket
  }
): ChatsSource {
  const openTrusted = deps.createTrustedSocket ?? openTrustedSocket
  return {
    serverId: server.id,
    environmentId: PEER_PHONE_ENV_ID,
    connect(handlers) {
      let lastEndpoint: { origin: string; pin: string | null } | null = null
      const bridge = new MobileBridgeClient({
        connect: async () => {
          const endpoint = await resolver.resolve()
          lastEndpoint = endpoint
          const wsUrl = endpoint.origin.replace(/^http/, 'ws') + PEER_PHONE_PATHS.bridge
          const headers: Record<string, string> = {
            [FLEET_PROTOCOL_HEADER]: String(FLEET_PROTOCOL_VERSION),
            Authorization: `Bearer ${token}`,
          }
          if (endpoint.pin !== null) {
            if (!deps.native)
              throw new MobileBridgeError('UNSUPPORTED', 'Direct computer connections require the mobile app.')
            return createPinnedBridgeSocket(deps.native, wsUrl, headers, endpoint.pin)
          }
          const origin = fleetBridgeOrigin(endpoint.origin)
          if (origin) headers.Origin = origin
          return openTrusted(wsUrl, headers)
        },
        appVersion: info.appVersion,
        client: { deviceName: info.deviceName.slice(0, 128), os: info.os, locale: info.locale.slice(0, 16) },
        onEvent: handlers.onEvent,
        onState: (state, detail) => {
          if (state === 'retrying' && lastEndpoint) resolver.invalidate(lastEndpoint)
          handlers.onState(state, detail)
        },
        onReady: handlers.onReady,
      })
      bridge.start()
      return {
        invoke: (key, args) => bridge.invoke(key, args),
        reconnectNow: () => {
          resolver.invalidate()
          bridge.reconnectNow()
        },
        close: () => bridge.stop(),
      }
    },
    readAttachment: readFile,
  }
}
