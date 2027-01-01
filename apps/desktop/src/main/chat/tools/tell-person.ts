/**
 * Host tool for Maestro orchestrator conversations to send the person a message from a backstage turn. Everything else
 * such a turn writes stays backstage, so this is the only thing of it the person sees in the conversation.
 */
import { z } from 'zod'
import { getConversation } from '../../store'
import { currentMaestroOrchestratorTurn } from '../maestro-orchestrator-turn'
import { defineTool } from './util'

const parameters = z
  .object({
    message: z
      .string()
      .trim()
      .min(1)
      .max(8_000)
      .describe(
        'Markdown in the person’s language, understandable on its own: they do not see the worker returns, your ' +
          'reviews or task keys.'
      ),
  })
  .strict()

export type TellPersonResult = { ok: true } | { ok: false; error: string }

export const tellPersonTool = defineTool<typeof parameters, TellPersonResult>({
  name: 'tell_person',
  description:
    'Send the person a message from a turn that a worker’s return started. They do not see anything else of such a ' +
    'turn. Use it at most once per turn, only for a usable milestone, a change of scope or risk, a problem you cannot ' +
    'solve, or the final delivery. Questions go through person_decision.',
  parameters,
  execute: async ({ message }, ctx) => {
    if (getConversation(ctx.conversationId)?.experience !== 'maestro')
      return { ok: false, error: 'tell_person is only available in Maestro conversations' }
    const turn = currentMaestroOrchestratorTurn(ctx.conversationId)
    if (turn?.space !== 'backstage')
      return {
        ok: false,
        error: 'The person started this turn and reads your answer in the conversation. Write it there instead.',
      }
    if (turn.toldPerson)
      return {
        ok: false,
        error: 'You already sent the person a message in this turn. Leave the rest for the next one or the delivery.',
      }
    // Claimed before the first await, so parallel calls send one message.
    turn.toldPerson = true
    try {
      const { postPersonNote } = await import('../service')
      postPersonNote(ctx.conversationId, { turnMessageId: ctx.messageId, text: message })
    } catch (error) {
      turn.toldPerson = false
      throw error
    }
    return { ok: true }
  },
  toModelText: (_args, result) =>
    result.ok ? 'Sent to the person. Do not repeat it in this turn; finish the remaining work.' : result.error,
})
