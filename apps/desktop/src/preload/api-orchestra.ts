import { ipcRenderer } from 'electron'
import type {
  OrchestraChangedEvent,
  OrchestraClosePreview,
  OrchestraCloseRequest,
  OrchestraCloseResult,
  OrchestraGroup,
  OrchestraMemberDetail,
} from '../shared/orchestra'
import type { IpcTransport } from './ipc-transport'

export function makeOrchestraApi(ipcRenderer: IpcTransport) {
  return {
    orchestraGet: (rootConversationId: string): Promise<OrchestraGroup> =>
      ipcRenderer.invoke('orchestra:get', rootConversationId),
    orchestraMemberDetail: (conversationId: string): Promise<OrchestraMemberDetail> =>
      ipcRenderer.invoke('orchestra:member-detail', conversationId),
    orchestraClosePreview: (rootConversationId: string): Promise<OrchestraClosePreview> =>
      ipcRenderer.invoke('orchestra:close-preview', rootConversationId),
    orchestraClose: (request: OrchestraCloseRequest): Promise<OrchestraCloseResult> =>
      ipcRenderer.invoke('orchestra:close', request),
    onOrchestraChanged: (callback: (event: OrchestraChangedEvent) => void): (() => void) => {
      const listener = (_event: unknown, payload: OrchestraChangedEvent) => callback(payload)
      ipcRenderer.on('orchestra:changed', listener)
      return () => ipcRenderer.removeListener('orchestra:changed', listener)
    },
  }
}
export const orchestraApi = makeOrchestraApi(ipcRenderer)
