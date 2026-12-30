import { ipcRenderer } from 'electron'
import type {
  PendingCommand,
  PendingUpdate,
  VoiceDraft,
  VoiceNotice,
  VoiceReceipt,
  VoiceRoute,
  VoiceToolInput,
  VoiceTranscript,
} from '../shared/voice-chat'
import type {
  AssistantHoldReason,
  AssistantOpenAiVoice,
  AssistantRealtimeStart,
  AssistantVoiceOptions,
  AssistantInfo,
  AssistantSettingsPatch,
  AssistantSettingsState,
  AssistantTtsResult,
} from '../shared/assistant'

export const assistantApi = {
  assistantInfo: (): Promise<AssistantInfo> => ipcRenderer.invoke('assistant:info'),
  assistantSettings: (): Promise<AssistantSettingsState> => ipcRenderer.invoke('assistant:settings-get'),
  setAssistantSettings: (patch: AssistantSettingsPatch): Promise<AssistantSettingsState> =>
    ipcRenderer.invoke('assistant:settings-set', patch),
  assistantNewSession: (): Promise<AssistantInfo> => ipcRenderer.invoke('assistant:new-session'),
  assistantOpenInApp: (): Promise<void> => ipcRenderer.invoke('assistant:open-in-app'),
  assistantOpenSettings: (section?: string): Promise<void> =>
    ipcRenderer.invoke('assistant:open-settings', section ?? null),
  assistantShow: (listen?: boolean): Promise<void> => ipcRenderer.invoke('assistant:show', listen === true),
  assistantCallConversation: (conversationId: string): Promise<boolean> =>
    ipcRenderer.invoke('assistant:call-conversation', conversationId),
  assistantPendingVoice: (input: PendingCommand): Promise<PendingUpdate> =>
    ipcRenderer.invoke('assistant:pending-voice', input),
  assistantVoiceTranscript: (input: VoiceTranscript): Promise<void> =>
    ipcRenderer.invoke('assistant:voice-transcript', input),
  assistantVoiceConnect: (routeId: string, conversationId: string): Promise<string> =>
    ipcRenderer.invoke('assistant:voice-connect', { routeId, conversationId }),
  assistantVoiceCommit: (routeId: string, nextId: string): Promise<boolean> =>
    ipcRenderer.invoke('assistant:voice-commit', { routeId, nextId }),
  assistantVoiceDrafts: (): Promise<VoiceDraft[]> => ipcRenderer.invoke('assistant:voice-drafts'),
  assistantVoiceRetry: (id: string, text: string, conversationId?: string): Promise<VoiceReceipt> =>
    ipcRenderer.invoke('assistant:voice-retry', { id, text, conversationId }),
  assistantVoiceDiscard: (id: string): Promise<void> => ipcRenderer.invoke('assistant:voice-discard', id),
  onAssistantVoiceDrafts: (cb: () => void): (() => void) => {
    const listener = () => cb()
    ipcRenderer.on('assistant:voice-drafts-changed', listener)
    return () => ipcRenderer.removeListener('assistant:voice-drafts-changed', listener)
  },
  onAssistantVoiceNotice: (cb: (notice: VoiceNotice) => void): (() => void) => {
    const listener = (_event: unknown, notice: VoiceNotice) => cb(notice)
    ipcRenderer.on('assistant:voice-notice', listener)
    return () => ipcRenderer.removeListener('assistant:voice-notice', listener)
  },
  assistantHide: (): void => ipcRenderer.send('assistant:hide'),
  assistantHold: (reason: AssistantHoldReason, held: boolean): void => ipcRenderer.send('assistant:hold', reason, held),
  /** Reads one sentence with the OpenAI voice; the audio comes back, the key never does. */
  assistantTts: (text: string): Promise<AssistantTtsResult> => ipcRenderer.invoke('assistant:tts', { text }),
  assistantTtsCancel: (): void => ipcRenderer.send('assistant:tts-cancel'),
  /** Realtime voice: trades the window's SDP offer for OpenAI's answer; the key stays in main. */
  assistantRealtimeStart: (
    sdp: string,
    conversationId?: string
  ): Promise<AssistantRealtimeStart & { route?: VoiceRoute }> =>
    ipcRenderer.invoke('assistant:realtime-start', { sdp, ...(conversationId ? { conversationId } : {}) }),
  assistantRealtimeStop: (routeId?: string): void => {
    if (routeId) ipcRenderer.send('assistant:realtime-stop', routeId)
    else ipcRenderer.send('assistant:realtime-stop')
  },
  /** Runs a Realtime tool call; `heard` is what the person said since the last request, as transcribed. */
  assistantRealtimeTool: (input: VoiceToolInput): Promise<string> =>
    ipcRenderer.invoke('assistant:realtime-tool', input),
  assistantVoices: (): Promise<AssistantVoiceOptions> => ipcRenderer.invoke('assistant:voices'),
  /** Settings: reads `text` once with an OpenAI voice, to try it. */
  assistantTestVoice: (input: {
    text: string
    voice?: AssistantOpenAiVoice
    speed?: number
  }): Promise<AssistantTtsResult> => ipcRenderer.invoke('assistant:test-voice', input),
  onAssistantShown: (cb: (payload: { listen: boolean; conversationId?: string }) => void): (() => void) => {
    const listener = (_event: unknown, payload: { listen: boolean; conversationId?: string }) => cb(payload)
    ipcRenderer.on('assistant:shown', listener)
    return () => ipcRenderer.removeListener('assistant:shown', listener)
  },
  onAssistantConversationChanged: (cb: (info: AssistantInfo) => void): (() => void) => {
    const listener = (_event: unknown, info: AssistantInfo) => cb(info)
    ipcRenderer.on('assistant:conversation-changed', listener)
    return () => ipcRenderer.removeListener('assistant:conversation-changed', listener)
  },
  /** Main window: the assistant asked to open Settings here. */
  onAssistantOpenSettings: (cb: (section: string | null) => void): (() => void) => {
    const listener = (_event: unknown, section: string | null) => cb(section)
    ipcRenderer.on('assistant:open-settings', listener)
    return () => ipcRenderer.removeListener('assistant:open-settings', listener)
  },
  assistantWakeBurst: (pcm: Float32Array): void => ipcRenderer.send('assistant:wake-burst', pcm),
  assistantWakeMicFailed: (): void => ipcRenderer.send('assistant:wake-mic-failed'),
  assistantWakeState: (): Promise<{ listening: boolean }> => ipcRenderer.invoke('assistant:wake-state'),
  onAssistantWakeState: (cb: (state: { listening: boolean }) => void): (() => void) => {
    const listener = (_event: unknown, state: { listening: boolean }) => cb(state)
    ipcRenderer.on('assistant:wake-state', listener)
    return () => ipcRenderer.removeListener('assistant:wake-state', listener)
  },
  assistantWakeStatus: (): Promise<{ listening: boolean; error: 'mic' | 'worker' | null }> =>
    ipcRenderer.invoke('assistant:wake-status'),
}
