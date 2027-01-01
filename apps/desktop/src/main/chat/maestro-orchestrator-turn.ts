/**
 * The live turn of a Maestro orchestrator conversation: which space it writes in, and what it already told the person.
 *
 * The host decides the space at admission, from how the turn entered: a worker's return wakes a backstage turn, and
 * anything the person sends (or the app runs for them) is the conversation. The model never picks it. Bound to the
 * admitted run, like the other turn origins.
 */
export type MaestroTurnSpace = 'conversation' | 'backstage'

export interface MaestroOrchestratorTurn {
  /** Identity of the admitted run; a later turn carries another. */
  token: object
  conversationId: string
  space: MaestroTurnSpace
  /** A pinned decision was opened in this turn: it already alerted the person. */
  askedPerson: boolean
  /** The person was sent a message from this backstage turn. */
  toldPerson: boolean
  signal: AbortSignal
}

/** What a host continuation of the same turn (a model switch, a Stop hook) keeps. */
export type MaestroTurnCarry = Pick<MaestroOrchestratorTurn, 'space' | 'askedPerson' | 'toldPerson'>

const turns = new Map<string, MaestroOrchestratorTurn>()

export function recordMaestroOrchestratorTurn(turn: MaestroOrchestratorTurn): void {
  turns.set(turn.conversationId, turn)
}

export function clearMaestroOrchestratorTurn(conversationId: string, token: object): void {
  if (turns.get(conversationId)?.token === token) turns.delete(conversationId)
}

export function currentMaestroOrchestratorTurn(conversationId: string): MaestroOrchestratorTurn | null {
  const turn = turns.get(conversationId)
  return turn && !turn.signal.aborted ? turn : null
}

export function maestroTurnCarry(turn: MaestroOrchestratorTurn): MaestroTurnCarry {
  return { space: turn.space, askedPerson: turn.askedPerson, toldPerson: turn.toldPerson }
}
