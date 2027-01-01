import { dispatchReceipt, type DispatchReceipt } from '../chat/dispatch-confirmation'
import { permissionExtraResources } from '../../shared/permission-preview'
import { acceptsAnswer, pendingDecision, type PendingItem } from '../../shared/assistant-pending'
import {
  maestroDecisionAnswerFrom,
  maestroDecisionCallId,
  maestroDecisionQuestion,
  parseMaestroDecisionCallId,
} from '../../shared/maestro-decisions'
import { getConversation, getWorkspace } from '../store'
import {
  conversationsWithOpenMaestroDecisions,
  getMaestroDecision,
  listPendingMaestroDecisions,
} from '../store/maestro-decisions'
import * as chat from '../chat/service'
import * as plans from '../plan-broker'
import type { IpcRegistrar } from '../ipc-registrar'
import type { registerPlanIpc } from '../plan-ipc'
import { pendingItem } from './pending-data'

let decidePlan: ReturnType<typeof registerPlanIpc> | undefined

export function localItems(conversationId: string): PendingItem[] {
  const c = getConversation(conversationId)
  if (!c || c.archived) return []
  const scope = {
    conversationId,
    name: c.name,
    workspace: c.scope === 'project' ? (getWorkspace(c.workspaceId)?.name ?? null) : null,
  }
  const { questions, permissions } = chat.chatPendingInteractions(conversationId)
  const items = questions.map((q) =>
    pendingItem(
      scope,
      'question:' + q.toolCallId,
      [q.messageId, chat.getChatQuestionBroker().revision(q.toolCallId)],
      q.questions.some((field) => field.isSecret || field.clickOnly)
        ? { kind: 'protected' }
        : {
            kind: 'question',
            confirmation: q.questions.some((field) => field.ownerApproval)
              ? 'approval'
              : q.questions[0] && dispatchReceipt(q.questions[0])
                ? 'dispatch'
                : undefined,
            fields: q.questions.map(({ header, question, options, multiSelect }) => ({
              header,
              question,
              options,
              multiSelect,
            })),
          }
    )
  )
  for (const decision of listPendingMaestroDecisions(conversationId)) {
    if (decision.state !== 'open') continue
    const field = maestroDecisionQuestion(decision)
    items.push(
      pendingItem(scope, 'question:' + maestroDecisionCallId(decision), [decision.id, decision.revision], {
        kind: 'question',
        fields: [{ question: field.question, options: field.options }],
      })
    )
  }
  for (const p of permissions)
    items.push(
      pendingItem(scope, 'permission:' + p.id, p, {
        kind: 'permission',
        title: p.title,
        tool: p.toolName,
        preview: [p.preview, ...permissionExtraResources(p)].filter(Boolean).join('\n'),
      })
    )
  const plan = plans.getPending(conversationId)
  if (plan && !plan.managedByMaestro && !chat.isConversationUnderReview(conversationId)) {
    items.push(
      pendingItem(scope, 'plan:' + plan.version, plans.pendingPlanRevision(conversationId), {
        kind: 'plan',
        title: plan.title ?? '',
        version: plan.version,
        plan: plan.plan,
      })
    )
  }
  return items
}

export function localSnapshot() {
  const ids = new Set([
    ...chat.getChatQuestionBroker().pendingConversationIds(),
    ...conversationsWithOpenMaestroDecisions(),
    ...chat.getChatPermissionBroker().pendingConversationIds(),
    ...plans.pendingPlanIds(),
  ])
  return [...ids].flatMap(localItems)
}

/** Compare and reply in the same event-loop turn. The plan handler also checks after stopping a bot. */
export async function decidePending(raw: unknown) {
  const { conversationId, itemId, revision, answer } = pendingDecision.parse(raw)
  const current = localItems(conversationId).find((item) => item.itemId === itemId && item.revision === revision)
  if (!current || !acceptsAnswer(current.detail, answer)) return { version: 1, ok: false }
  const id = itemId.slice(itemId.indexOf(':') + 1)
  switch (answer.kind) {
    case 'permission':
      chat.replyChatPermission(id, answer.decision === 'allow' ? 'once' : 'reject')
      break
    case 'dismiss':
    case 'question': {
      const pinned = parseMaestroDecisionCallId(id)
      if (pinned) {
        const decision = getMaestroDecision(pinned.decisionId)
        const answers = answer.kind === 'dismiss' ? [] : answer.answers
        const result =
          decision && chat.answerMaestroDecision({ ...pinned, answer: maestroDecisionAnswerFrom(decision, answers) })
        return result?.ok ? { version: 1, ok: true, revision } : { version: 1, ok: false }
      }
      const field = chat.chatPendingInteractions(conversationId).questions.find((q) => q.toolCallId === id)
        ?.questions[0]
      const receipt = field && dispatchReceipt(field)
      chat.replyChatQuestion(id, answer.kind === 'dismiss' ? [] : answer.answers)
      if (receipt) {
        let timer: ReturnType<typeof setTimeout> | undefined
        const timeout = new Promise<DispatchReceipt>((resolve) => {
          timer = setTimeout(() => resolve('unconfirmed'), 6000)
        })
        try {
          return { version: 1, ok: true, revision, dispatch: await Promise.race([receipt, timeout]) }
        } finally {
          clearTimeout(timer)
        }
      }
      break
    }
    case 'plan':
    case 'revision': {
      const instance = plans.pendingPlanRevision(conversationId)
      if (!instance || !decidePlan) return { version: 1, ok: false }
      const result = await decidePlan(
        conversationId,
        answer.kind === 'plan' ? { action: answer.action } : { action: 'revise', feedback: answer.feedback },
        instance
      )
      if (!result?.ok) return { version: 1, ok: false }
      break
    }
    default:
      return { version: 1, ok: false }
  }
  return { version: 1, ok: true, revision }
}

export function registerPendingIpc(reg: IpcRegistrar, decide: ReturnType<typeof registerPlanIpc>) {
  decidePlan = decide
  reg.mhandle('chat:pending-snapshot', (_event, version: unknown) => {
    if (version !== 1) throw new Error('Unsupported pending interaction protocol')
    return { version: 1, items: localSnapshot() }
  })
  reg.mhandle('chat:pending-decide', (_event, raw: unknown) => decidePending(raw))
}
