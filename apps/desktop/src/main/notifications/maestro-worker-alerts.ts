import type { ConversationStatus } from '../../shared/conversation'

/**
 * Whether alerts (sounds, system/mobile notifications, attention marks/badges) should be suppressed for a status
 * transition. Only Maestro-orchestrated worker turns are suppressed when the setting is off, and permission/question
 * prompts ('waiting' / 'asking') always alert so blocked workers never stall silently.
 */
export function shouldSuppressMaestroWorkerStatus(
  status: ConversationStatus | string,
  maestroWorker: boolean,
  alertsEnabled: boolean
): boolean {
  if (!maestroWorker || alertsEnabled) return false
  return status !== 'waiting' && status !== 'asking'
}

/**
 * Tracks conversations whose persisted attention mark was created specifically because a quiet Maestro worker paused
 * for a permission/question prompt. Once that prompt is resolved (returning to 'working', 'idle', 'ready', or 'error'
 * while quiet mode is active), the transient attention mark is cleared so the worker stays quiet afterwards.
 */
export class MaestroWaitingAttentionTracker {
  private readonly waitingIds = new Set<string>()

  recordPromptMark(conversationId: string, status: string, maestroWorker: boolean, alertsEnabled: boolean): void {
    if ((status === 'waiting' || status === 'asking') && maestroWorker && !alertsEnabled) {
      this.waitingIds.add(conversationId)
    }
  }

  /**
   * Returns true when a previously recorded quiet-Maestro prompt mark should now be cleared because the worker left
   * the prompt state while quiet mode is still active.
   */
  consumeClear(conversationId: string, status: string, suppressAttention: boolean): boolean {
    if (status === 'waiting' || status === 'asking') return false
    if (!this.waitingIds.delete(conversationId)) return false
    return suppressAttention
  }

  forget(conversationId: string): void {
    this.waitingIds.delete(conversationId)
  }
}
