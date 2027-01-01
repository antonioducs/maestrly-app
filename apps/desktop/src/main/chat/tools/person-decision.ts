/**
 * Host tool for Maestro orchestrator conversations to ask the person for a decision without blocking the turn. The
 * decision stays pinned above the composer until the person answers or the orchestrator closes it; the answer arrives
 * as the person's next message.
 */
import { z } from 'zod'
import { CONVERSATION_DISPATCH_MAX_REQUEST_KEY } from '../../../shared/conversation-dispatch'
import {
  describeMaestroDecisionAnswer,
  MAESTRO_DECISION_LIMITS,
  renderMaestroDecisions,
  type MaestroDecision,
} from '../../../shared/maestro-decisions'
import { getConversation } from '../../store'
import { listPendingMaestroDecisions } from '../../store/maestro-decisions'
import {
  closeMaestroDecision,
  openMaestroDecision,
  updateMaestroDecision,
  type MaestroDecisionChange,
} from '../maestro-decisions'
import { defineTool } from './util'

const limits = MAESTRO_DECISION_LIMITS

const parameters = z
  .object({
    action: z
      .enum(['open', 'update', 'resolve', 'withdraw'])
      .describe(
        '"open": pin a new decision for the person; "update": change an open one; "resolve": the person already ' +
          'answered it in the chat; "withdraw": it is no longer needed.'
      ),
    key: z
      .string()
      .trim()
      .min(1)
      .max(CONVERSATION_DISPATCH_MAX_REQUEST_KEY)
      .regex(/^[\w.:/#@-]+$/, 'Use letters, digits and . : / # @ - _ only.')
      .describe('Stable key of the decision, such as "legacy-currency".'),
    question: z
      .string()
      .max(limits.question)
      .optional()
      .describe('The complete question, in the person’s language, understandable on its own. Required for "open".'),
    reason: z
      .string()
      .max(limits.reason)
      .optional()
      .describe('One or two sentences: why it matters and what each choice changes.'),
    options: z
      .array(
        z
          .object({
            label: z.string().trim().min(1).max(limits.optionLabel).describe('Option text (1-6 words).'),
            description: z
              .string()
              .max(limits.optionDescription)
              .optional()
              .describe('Short consequence of the option.'),
          })
          .strict()
      )
      .max(limits.optionsMax)
      .optional()
      .describe(
        '2-4 distinct options; omit for a free-text answer. The card always offers free text and "You decide", so do ' +
          'not include them.'
      ),
    recommended: z.string().max(limits.optionLabel).optional().describe('Label of the option you recommend.'),
    blocks: z
      .array(z.string().trim().min(1).max(CONVERSATION_DISPATCH_MAX_REQUEST_KEY))
      .max(limits.blocksMax)
      .optional()
      .describe('Keys of the swarm tasks that cannot go on without the answer.'),
    note: z
      .string()
      .max(limits.note)
      .optional()
      .describe('For "resolve": what the person decided. For "withdraw": why it is no longer needed.'),
  })
  .strict()

export type PersonDecisionResult = MaestroDecisionChange & { pending: MaestroDecision[] }

const DONE = {
  open: 'Pinned for the person, who was alerted. Their answer arrives as their next message. Do not repeat the question in text and do not wait: go on with everything that does not depend on it.',
  update: 'Updated on the person’s screen.',
  resolve: 'Closed as answered in the chat.',
  withdraw: 'Withdrawn from the person’s screen.',
} as const

export const personDecisionTool = defineTool<typeof parameters, PersonDecisionResult>({
  name: 'person_decision',
  description:
    'Ask the person for a decision without stopping the swarm. The question stays pinned on their screen until they ' +
    'answer, so ask once, only when the answer changes the work and you cannot settle it with sound judgment, and ' +
    'never repeat it in text. Also use it to update, resolve (the person answered in the chat) or withdraw a pinned ' +
    'decision.',
  parameters,
  execute: async (args, ctx) => {
    const id = ctx.conversationId
    const done = (change: MaestroDecisionChange): PersonDecisionResult => ({
      ...change,
      pending: listPendingMaestroDecisions(id),
    })
    if (getConversation(id)?.experience !== 'maestro')
      return { ok: false, error: 'person_decision is only available in Maestro conversations', pending: [] }
    const { action, key, note, ...content } = args
    if (action === 'open') return done(openMaestroDecision(id, { key, ...content }, ctx.messageId))
    if (action === 'update') return done(updateMaestroDecision(id, { key, ...content }))
    return done(closeMaestroDecision(id, key, action === 'resolve' ? 'resolved' : 'withdrawn', note?.trim() || null))
  },
  toModelText: (args, result) => {
    const board = renderMaestroDecisions(result.pending)
    const text = result.ok
      ? result.unchanged
        ? `"${args.key}" is already pinned exactly like that.`
        : `${DONE[args.action]} (${args.key})`
      : result.answered
        ? `The person already answered "${args.key}": ${describeMaestroDecisionAnswer(result.answered.answer!)}.` +
          (result.answered.deliveredMessageId ? '' : ' The answer arrives as their next message.')
        : result.error
    return board ? `${text}\n\n${board}` : text
  },
})
