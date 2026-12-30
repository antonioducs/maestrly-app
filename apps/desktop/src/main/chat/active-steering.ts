/** One port per live execution. A lost receipt must never become an automatic second send. */
export interface ActiveSteering {
  steer(text: string, messageId: string): Promise<'accepted' | 'target-unavailable' | 'uncertain'>
}

export interface SteeringCallbacks {
  onSteering?: (port: ActiveSteering | null) => void
  /** Resolve accepted instructions that were not consumed when the session ended. */
  onSteeringFailed?: (messageId: string) => void
}
