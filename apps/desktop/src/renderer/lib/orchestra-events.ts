import type { HostId } from '../../shared/host-key'

/**
 * Window events that let any part of the shell (sidebar menus, chat header, panels) drive the Orchestra UI mounted in
 * DesktopApp without prop drilling. Conversation ids are the ids on their own host, not host keys.
 */

export interface OrchestraEventDetail {
  hostId: HostId
  rootConversationId: string
}

/** Open the close dialog ("Close group…") for an orchestra. */
export const ORCHESTRA_CLOSE_EVENT = 'maestrly:orchestra-close'
/** Focus the root conversation and show its Orchestra drawer tab. */
export const ORCHESTRA_OPEN_EVENT = 'maestrly:orchestra-open'

export function openOrchestraClose(hostId: HostId, rootConversationId: string): void {
  window.dispatchEvent(
    new CustomEvent<OrchestraEventDetail>(ORCHESTRA_CLOSE_EVENT, { detail: { hostId, rootConversationId } })
  )
}

export function openOrchestraPanel(hostId: HostId, rootConversationId: string): void {
  window.dispatchEvent(
    new CustomEvent<OrchestraEventDetail>(ORCHESTRA_OPEN_EVENT, { detail: { hostId, rootConversationId } })
  )
}
