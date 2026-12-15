import {
  CONVERSATION_RESULT_MAX_BODY,
  type MaestroReturnOrigin,
  type ConversationTurnResultStatus,
} from '../../shared/conversation-link'

import { estimateTextTokens } from './portable-context'

interface Result extends MaestroReturnOrigin {
  resultStatus: ConversationTurnResultStatus | null
  body: string
}

/** Only consecutive automatic results for the same orchestrator reach this boundary. */
export function selectMaestroResultBatch<T extends Result>(
  records: T[],
  budget = CONVERSATION_RESULT_MAX_BODY,
  tokenBudget = Infinity
) {
  const items: T[] = []
  const limit = Math.min(budget, CONVERSATION_RESULT_MAX_BODY)
  let body = ''
  let manifest = ''
  for (const item of records.slice(0, 20)) {
    const index = items.length + 1
    const header =
      JSON.stringify({
        index,
        task: item.taskKey,
        agent: item.fromConversationName,
        conversationId: item.fromConversationId,
        status: item.resultStatus,
        messageId: item.messageId,
      }) + '\n'
    const status = item.resultStatus === 'error' ? '⚠' : item.resultStatus === 'cancelled' ? '⊘' : '✓'
    const title = item.fromConversationName.replace(/\s+/g, ' ').trim()
    const block = (items.length ? '\n\n' : '') + `[${index}] ${title} · ${item.taskKey} ${status}\n` + item.body
    if (
      body.length + manifest.length + header.length + block.length > limit ||
      (Number.isFinite(tokenBudget) && estimateTextTokens(manifest + header + body + block) > tokenBudget)
    ) {
      if (!items.length) items.push(item)
      break
    }
    manifest += header
    body += block
    items.push(item)
  }
  return { items, body: items.length === 1 ? items[0]!.body : body, manifest: items.length > 1 ? manifest : '' }
}
