import type { ConversationIpcDeps } from './conversation-ipc'
import type { IpcRegistrar } from './ipc-registrar'
import {
  closeOrchestra,
  getOrchestraClosePreview,
  getOrchestraGroup,
  getOrchestraMemberDetail,
} from './orchestra-service'

export function registerOrchestraIpc(
  reg: IpcRegistrar,
  deps: ConversationIpcDeps,
  isRunning: (id: string) => boolean
): void {
  reg.handle('orchestra:get', (_event, id: unknown) => getOrchestraGroup(id))
  reg.handle('orchestra:member-detail', (_event, id: unknown) => getOrchestraMemberDetail(id))
  reg.handle('orchestra:close-preview', (_event, id: unknown) => getOrchestraClosePreview(id, isRunning))
  reg.mhandle('orchestra:close', (_event, request: unknown) =>
    closeOrchestra(request, {
      ...deps,
      async stopChat(id) {
        await deps.stopChat(id)
        if (isRunning(id)) throw new Error('The conversation is still running.')
      },
    })
  )
}
