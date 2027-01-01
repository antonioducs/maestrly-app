import { type HostId, hostKey } from '../../shared/host-key'

/**
 * Window events that let any part of the shell (sidebar menus, chat header, panels) drive the Orchestra UI mounted in
 * DesktopApp without prop drilling. Conversation ids are the ids on their own host, not host keys.
 */

export interface OrchestraEventDetail {
  hostId: HostId
  rootConversationId: string
}

export type OrchestraView = 'agents' | 'backstage'

export interface OrchestraViewRequest {
  view: OrchestraView
  /** A message to bring into view, by its position in the conversation. */
  focus?: { messageId: string; seq: number; query?: string }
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

/** `view`: what the tab shows when it opens; absent keeps what it showed last. */
export function openOrchestraPanel(hostId: HostId, rootConversationId: string, view?: OrchestraViewRequest): void {
  if (view) requestOrchestraView(hostKey(hostId, rootConversationId), view)
  window.dispatchEvent(
    new CustomEvent<OrchestraEventDetail>(ORCHESTRA_OPEN_EVENT, { detail: { hostId, rootConversationId } })
  )
}

/** Each request is its own object, so asking for the same message twice brings it into view twice. */
const views = new Map<string, OrchestraViewRequest>()
const viewListeners = new Set<() => void>()

/** What the Orchestra tab of a conversation shows, by its host key. It outlives the tab, which unmounts when left. */
export function requestOrchestraView(key: string, request: OrchestraViewRequest): void {
  views.set(key, { ...request })
  for (const listener of [...viewListeners]) listener()
}

export const orchestraViewOf = (key: string): OrchestraViewRequest | undefined => views.get(key)

export function onOrchestraViewChange(listener: () => void): () => void {
  viewListeners.add(listener)
  return () => viewListeners.delete(listener)
}
