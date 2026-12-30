import { z } from 'zod'

const id = z.string().min(1).max(512)
const text = z.string().min(1).max(64_000)
const field = z
  .object({
    question: text,
    header: z.string().optional(),
    multiSelect: z.boolean().optional(),
    options: z.array(z.object({ label: text, description: z.string().optional() }).strict()),
  })
  .strict()

export const pendingDetail = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('question'),
      confirmation: z.enum(['dispatch', 'approval']).optional(),
      fields: z.array(field).min(1),
    })
    .strict(),
  z.object({ kind: z.literal('permission'), title: text, tool: z.string(), preview: z.string() }).strict(),
  z.object({ kind: z.literal('plan'), title: z.string(), version: z.number().int(), plan: text }).strict(),
  z.object({ kind: z.literal('help'), reason: text }).strict(),
  z.object({ kind: z.literal('protected') }).strict(),
])
export type PendingDetail = z.infer<typeof pendingDetail>

export const pendingSnapshot = z
  .object({
    version: z.literal(1),
    items: z.array(
      z
        .object({
          conversationId: id,
          name: z.string(),
          workspace: z.string().nullable(),
          itemId: id,
          revision: id,
          detail: pendingDetail,
        })
        .strict()
    ),
  })
  .strict()
export type PendingItem = z.infer<typeof pendingSnapshot>['items'][number]
export type PendingTarget = PendingItem & { ref: string; place: string }

const answer = z.string().trim().min(1).max(8000)
export const pendingAnswer = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('question'), answers: z.array(z.array(answer).min(1).max(100)).min(1).max(100) }).strict(),
  z.object({ kind: z.literal('permission'), decision: z.enum(['allow', 'deny']) }).strict(),
  z.object({ kind: z.literal('plan'), action: z.enum(['approve', 'discard']) }).strict(),
  z.object({ kind: z.literal('revision'), feedback: answer }).strict(),
  z.object({ kind: z.literal('help'), note: z.string().trim().min(1).max(1000).nullable() }).strict(),
  z.object({ kind: z.literal('dismiss') }).strict(),
])
export type PendingAnswer = z.infer<typeof pendingAnswer>
export const pendingDecision = z
  .object({
    version: z.literal(1),
    conversationId: id,
    itemId: id,
    revision: id,
    answer: pendingAnswer,
  })
  .strict()

export function acceptsAnswer(detail: PendingDetail, answer: PendingAnswer) {
  if (detail.kind === 'question') {
    if (answer.kind === 'dismiss') return true
    return (
      answer.kind === 'question' &&
      answer.answers.length === detail.fields.length &&
      detail.fields.every((field, index) => {
        const values = answer.answers[index]
        if (detail.confirmation)
          return values.length === 1 && field.options.some((option) => option.label === values[0])
        return (
          values.length === 1 ||
          (!!field.multiSelect &&
            new Set(values).size === values.length &&
            values.every((value) => field.options.some((option) => option.label === value)))
        )
      })
    )
  }
  if (detail.kind === 'plan') return answer.kind === 'plan' || answer.kind === 'revision'
  return detail.kind === answer.kind
}
