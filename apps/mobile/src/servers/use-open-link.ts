import { router } from 'expo-router'
import { useEffect } from 'react'
import { isComputerServer } from './registry'
import { useServers, type Current } from './ServersProvider'

/**
 * Opens a bot or a chat from a link, on the server or computer it names: that host becomes the active one first, and
 * a chat's workspaces environment the one the phone shows. A host this phone no longer knows opens the home screen of
 * the active one. Returns false when nothing is paired.
 */
export function useOpenLink(
  target: Current | null,
  serverId: string | undefined,
  environmentId?: string | undefined
): boolean {
  const { servers, active, controller, activate, setCurrent, setEnvironment } = useServers()
  const known = serverId ? servers.some((server) => server.id === serverId) : false
  useEffect(() => {
    if (known && serverId && active?.id !== serverId) {
      void activate(serverId)
      return
    }
    // The controllers of the server the link names: those of the server active before are about to stop.
    if (!controller || (known && controller.source.serverId !== serverId)) return
    if (target && (!serverId || known)) {
      if (target.kind === 'chat' && environmentId && !isComputerServer(active)) setEnvironment(environmentId)
      setCurrent(target)
    }
    if (router.canDismiss()) router.dismissTo('/home')
    else router.replace('/home')
  }, [
    known,
    serverId,
    active?.id,
    active?.kind,
    controller,
    target?.kind,
    target && 'id' in target ? target.id : null,
    environmentId,
  ])
  return servers.length > 0
}
