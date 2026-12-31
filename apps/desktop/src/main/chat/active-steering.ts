/** One port per live execution. A lost receipt must never become an automatic second send. */
export interface ActiveSteering {
  steer(text: string, messageId: string): Promise<'accepted' | 'target-unavailable' | 'uncertain'>
}

export interface SteeringAnchor {
  assistantMessageId: string
  /** Last part ID in the assistant message before the agent read this instruction; null = before part 0. */
  afterPartId: string | null
}

export interface SteeringCallbacks {
  onSteering?: (port: ActiveSteering | null) => void
  /** The active turn read an accepted instruction and is continuing from `anchor`. */
  onSteeringConsumed?: (messageId: string, anchor: SteeringAnchor) => void
  /** Resolve accepted instructions that were not consumed when the session ended. */
  onSteeringFailed?: (messageId: string) => void
}
