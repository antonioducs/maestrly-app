/** A call has one destination. Null means the global assistant. */
export interface VoiceTarget {
  conversationId: string
  name: string
  workspaceName: string | null
  maestro: boolean
}

export interface VoiceRoute {
  /** Changes on every successful transfer, including a return to the assistant. */
  routeId: string
  target: VoiceTarget | null
}

export interface VoiceInstruction {
  id: string
  conversationId: string
  text: string
}

/** Acceptance is distinct from the eventual outcome of the agent's work. */
export type VoiceReceipt =
  | { status: 'started' | 'steered' | 'queued'; messageId: string }
  | { status: 'failed' | 'uncertain'; error: string }

export interface VoiceDraft extends VoiceInstruction {
  targetName: string
  createdAt: number
  status: 'pending' | 'failed' | 'uncertain'
}

export interface VoiceTranscript {
  routeId: string
  id: string
  text: string
}

export interface VoiceToolInput {
  name: string
  arguments: string
  heard: string[]
  routeId?: string
  requestId?: string
  transcriptIds?: string[]
}

/** Sent only to the assistant window while a call is active. */
export interface VoiceNotice {
  routeId: string
  text: string
  kind: 'question' | 'result' | 'error' | 'progress'
}
