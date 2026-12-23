import { useEffect, useState } from 'react'
import { NO_FLEET_SERVER, type FleetServerId } from '../../../shared/fleet-servers'
import { useFleetServerId } from './server-context'

/**
 * Object URLs of bots' pictures, by server, bot and version, for the app's lifetime: a picture is small and changes
 * only when the owner picks another, whose new version is a new entry. A failed load is forgotten, so a later view
 * tries again.
 */
const urls = new Map<string, Promise<string | null>>()
const resolved = new Map<string, string | null>()

function avatarKey(serverId: FleetServerId, botId: string, version: string): string {
  return `${serverId}\u0000${botId}\u0000${version}`
}

/** The already-loaded object URL of a bot's picture, or null before it loads or when it has none. */
export function cachedBotAvatarUrl(
  serverId: FleetServerId,
  botId: string | undefined,
  version: string | null | undefined
): string | null {
  if (!botId || !version) return null
  return resolved.get(avatarKey(serverId, botId, version)) ?? null
}

export function loadBotAvatar(serverId: FleetServerId, botId: string, version: string): Promise<string | null> {
  if (serverId === NO_FLEET_SERVER || !window.api?.fleetGetBotAvatar) return Promise.resolve(null)
  const key = avatarKey(serverId, botId, version)
  let task = urls.get(key)
  if (!task) {
    task = window.api.fleetGetBotAvatar(serverId, botId).then((image) => {
      const url = image ? URL.createObjectURL(new Blob([new Uint8Array(image.data)], { type: image.mediaType })) : null
      resolved.set(key, url)
      return url
    })
    task.catch(() => {
      urls.delete(key)
      resolved.delete(key)
    })
    urls.set(key, task)
  }
  return task
}

/** The URL of a bot's picture once loaded; null while it loads, when it has none, or when it cannot be read. */
export function useBotAvatarUrl(botId: string | undefined, version: string | null | undefined): string | null {
  const serverId = useFleetServerId()
  const key = botId && version ? avatarKey(serverId, botId, version) : null
  const cached = key ? (resolved.get(key) ?? null) : null
  const [state, setState] = useState<{ key: string | null; url: string | null }>(() => ({ key, url: cached }))
  useEffect(() => {
    if (!botId || !version || !key) {
      setState({ key: null, url: null })
      return
    }
    if (resolved.has(key)) {
      setState({ key, url: resolved.get(key) ?? null })
      return
    }
    let live = true
    loadBotAvatar(serverId, botId, version)
      .then((loaded) => {
        if (live) setState({ key, url: loaded })
      })
      .catch(() => {})
    return () => {
      live = false
    }
  }, [serverId, botId, version, key])
  if (!key) return null
  if (cached !== null) return cached
  return state.key === key ? state.url : null
}
