import { EventEmitter } from 'node:events'
import { playSound } from './platform'
import { DEFAULT_SOUND_SETTINGS, effectiveVolume, type SoundEvent, type SoundSettings } from '../shared/sound'

/**
 * Per-agent status machine driven by Claude Code hooks: UserPromptSubmit moves idle/ready to working;
 * Stop or Notification(idle_prompt) moves working to ready with an alert; StopFailure moves to error
 * with an alert. Stop fires per turn, not on interruption. Stop/UserPromptSubmit do not accept
 * matchers; Notification uses notification_type. With --dangerously-skip-permissions,
 * permission_prompt rarely occurs, so idle_prompt supplies the signal.
 */

export type AgentStatus = 'idle' | 'working' | 'ready' | 'waiting' | 'asking' | 'error'

export interface AgentStatusTransitionOptions {
  /** True when the turn belongs to a Maestro-orchestrated worker. */
  maestroWorker?: boolean
  /** True when this status should not produce sound, system/mobile notifications, or attention marks. */
  suppressAttention?: boolean
}

interface AgentState {
  id: string
  status: AgentStatus
  lastSoundAt: number
  lastPlanSoundAt: number
}

const SOUND_DEDUPE_MS = 2000
// platform.playSound(voice, volume) uses Maestrly WAV assets with native fallback. Settings select voice,
// mute, and volume per event plus global mute/volume (#315).

export class AgentRegistry extends EventEmitter {
  private agents = new Map<string, AgentState>()
  // Main loads persisted alert settings at boot and applies Settings changes immediately through
  // setSoundSettings, without restart (#315).
  private soundSettings: SoundSettings = DEFAULT_SOUND_SETTINGS

  /** Update sound configuration at boot and when Settings change. */
  setSoundSettings(s: SoundSettings): void {
    this.soundSettings = s
  }

  /**
   * Play the event voice at effective master-times-event volume, respecting global/event mute and key
   * deduplication. Zero effective volume is silent and does not consume the dedupe window.
   */
  private maybePlay(a: AgentState, event: SoundEvent, key: 'lastSoundAt' | 'lastPlanSoundAt'): void {
    const vol = effectiveVolume(this.soundSettings, event)
    if (vol <= 0) return
    if (Date.now() - a[key] <= SOUND_DEDUPE_MS) return
    a[key] = Date.now()
    playSound(this.soundSettings.events[event], vol)
  }

  private ensure(id: string): AgentState {
    let a = this.agents.get(id)
    if (!a) {
      a = { id, status: 'idle', lastSoundAt: 0, lastPlanSoundAt: 0 }
      this.agents.set(id, a)
    }
    return a
  }

  getStatus(id: string): AgentStatus {
    return this.agents.get(id)?.status ?? 'idle'
  }

  /** Chat started a turn. */
  markWorking(id: string, opts?: AgentStatusTransitionOptions): void {
    this.transition(this.ensure(id), 'working', false, opts)
  }

  /** Chat completed a turn; one that ends while it waits for an approval ends too. */
  markReady(id: string, silent = false, opts?: AgentStatusTransitionOptions): void {
    const a = this.ensure(id)
    if (a.status !== 'working' && a.status !== 'waiting') return
    this.transition(a, 'ready', !silent, opts)
  }

  /** Chat failed during a turn. */
  markError(id: string, silent = false, opts?: AgentStatusTransitionOptions): void {
    const a = this.ensure(id)
    if (a.status !== 'working' && a.status !== 'waiting') return
    this.transition(a, 'error', !silent, opts)
  }

  /** Chat turn ended without producing a final result (for example, stopped/aborted). */
  markIdle(id: string, opts?: AgentStatusTransitionOptions): void {
    this.transition(this.ensure(id), 'idle', false, opts)
  }

  /**
   * A Chat turn waits for the person to approve a tool. Enter waiting with the permission alert; further requests of
   * the same turn are silent until it works again.
   */
  markWaiting(id: string, opts?: AgentStatusTransitionOptions): void {
    const a = this.ensure(id)
    if (a.status === 'waiting') return
    this.transition(a, 'waiting', true, opts)
  }

  /**
   * A pending ask_question pauses a BYOK Chat turn for the user. Enter asking, play the permission
   * alert, and show the sidebar question mark. Repeated asking updates are silent; answering returns to
   * working.
   */
  markAsking(id: string, opts?: AgentStatusTransitionOptions): void {
    const a = this.ensure(id)
    if (a.status === 'asking') return
    this.transition(a, 'asking', true, opts)
  }

  /**
   * Alert when review_plan arrives without changing turn status. A separate lastPlanSoundAt dedupe
   * window prevents interference with other event sounds; sound settings still apply.
   */
  playPlanSound(id: string): void {
    this.maybePlay(this.ensure(id), 'plan', 'lastPlanSoundAt')
  }

  /** Alert of a decision pinned for the person: the turn goes on, so no status tells it. */
  playQuestionSound(id: string): void {
    this.maybePlay(this.ensure(id), 'permission', 'lastSoundAt')
  }

  /**
   * Play a remote bot's alert without a status: the fleet reports bots' state itself. Bots share the event voices
   * and volumes, can be silenced on their own, and each has its own dedupe window, apart from the conversations.
   */
  playBotAlert(botKey: string, event: SoundEvent): void {
    if (!this.soundSettings.bots) return
    this.maybePlay(this.ensure('fleet-bot:' + botKey), event, 'lastSoundAt')
  }

  /**
   * Play an alert of a remote host's conversation, by its host key: the host reports its status, and plays nothing
   * on this computer. Plans keep their own dedupe window, as this computer's conversations do.
   */
  playHostAlert(conversationKey: string, event: SoundEvent): void {
    this.maybePlay(this.ensure(conversationKey), event, event === 'plan' ? 'lastPlanSoundAt' : 'lastSoundAt')
  }

  private transition(
    a: AgentState,
    status: AgentStatus,
    sound = false,
    opts?: AgentStatusTransitionOptions
  ): void {
    a.status = status
    if (sound) {
      // Derive the sound event from the target status (ready/error/permission). These mutually exclusive
      // transitions share lastSoundAt deduplication, preserving the pre-#315 behavior.
      const event: SoundEvent =
        status === 'error' ? 'error' : status === 'waiting' || status === 'asking' ? 'permission' : 'ready'
      this.maybePlay(a, event, 'lastSoundAt')
    }
    // `alert` tells a status that needs the owner (a turn ended, a question) from one that does not, such as the end
    // of a compaction, a turn whose plan already alerted, or a quiet Maestro worker turn.
    this.emit('status', {
      agentId: a.id,
      status,
      alert: sound,
      ...(opts?.maestroWorker ? { maestroWorker: true } : {}),
      ...(opts?.suppressAttention ? { suppressAttention: true } : {}),
    })
  }
}
