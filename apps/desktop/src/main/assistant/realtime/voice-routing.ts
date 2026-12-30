import { ASSISTANT_CONVERSATION_SETTING } from '../../../shared/assistant'
import { parseOverviewRef } from '../../../shared/assistant-overview'
import { normalizeChatMode } from '../../../shared/chat-mode'
import type { Conversation } from '../../../shared/conversation'
import { resolveChatBehavior } from '../../../shared/conversation-experience'
import type { MaestroSwarmTask } from '../../../shared/maestro-swarm'
import { toSpeakable } from '../../../shared/speakable'
import type { VoiceTarget } from '../../../shared/voice-chat'
import { normalizeSpeech } from '../../../shared/wake-phrase'
import { botPublicText } from '../../bot/projection'
import { getMainLocale } from '../../i18n'
import { redactTokens } from '../../pii-scrub'

const UNAVAILABLE = 'No available local conversation matches that destination.'
const MAX_OPTIONS = 6
const MAX_STATUS = 6000

/** Redact before clipping, including free text in titles, questions and Maestro notes. */
export function voiceExcerpt(value: string, limit: number): string {
  if (!(limit >= 1)) return ''
  const safe = redactTokens(botPublicText(value.slice(0, 4096)))
    .replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*/gi, '[redacted]')
    .replace(
      /(?:password|passwd|pwd|senha|secret|token|api[ _-]?key|authorization|credential|cookie)["']?\s*(?:[:=]|is\b|é(?=\s))[\s\S]*/i,
      '[redacted]'
    )
    .replace(/\b(?:gh[pousr]_|github_pat_|xox[baprs]-|AKIA|eyJ)[\w.=-]+/g, '[redacted]')
    .replace(/\b[A-Za-z0-9_+/-]{40,}={0,2}/g, '[redacted]')
    .replace(/[\s\p{Cc}\p{Cf}\p{Cs}]+/gu, ' ')
    .trim()
  return safe.length > limit ? safe.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/, '') + '…' : safe
}

function prose(value: string, limit: number): string {
  return voiceExcerpt(toSpeakable(value.slice(0, 4096), getMainLocale()), limit)
}

// Load the chat engine only at call time. Recheck ownership for every lookup, including status reads.
async function localAccess() {
  const [store, chat, bot, fleet, autonomous, remote, migration, move] = await Promise.all([
    import('../../store'),
    import('../../chat/service'),
    import('../../bot/control'),
    import('../../fleet/instance/config'),
    import('../../chat/autonomous'),
    import('../../chat/remote-policy'),
    import('../../conversation-migration/store'),
    import('../../conversation-move/endpoint-store'),
  ])
  function available(c: Conversation | undefined): c is Conversation {
    return (
      !!c &&
      !fleet.isBotMode() &&
      !c.archived &&
      !(c.scope === 'standalone' && (c.routineId || c.routineRunId)) &&
      !(c.botOrigin && bot.botBlocksManualSend(c.id)) &&
      !autonomous.autonomousPolicy(c.id) &&
      !remote.remoteChatPolicy(c.id) &&
      !chat.isConversationUnderReview(c.id) &&
      !migration.incompleteMigrationForConversation(c.id) &&
      !move.activeMoveEndpointForConversation(c.id)
    )
  }
  const assistantId = store.getAppSetting(ASSISTANT_CONVERSATION_SETTING)
  function allowed(c: Conversation | undefined): c is Conversation {
    return available(c) && c.id !== assistantId
  }
  return { store, chat, available, allowed }
}

const fold = (value: string) => value.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().trim().replace(/\s+/g, ' ')

function targetFor(conversation: Conversation, workspaceName: string | null): VoiceTarget {
  return {
    conversationId: conversation.id,
    name: voiceExcerpt(conversation.name, 120),
    workspaceName: workspaceName === null ? null : voiceExcerpt(workspaceName, 100),
    maestro: conversation.experience === 'maestro',
  }
}

/** An explicit ID is authoritative. Never fall back to a similarly named conversation if it went away. */
export async function resolveVoiceTarget(
  input: { conversationId?: string; query?: string },
  assistantId: string
): Promise<{ target: VoiceTarget } | { error: string; options?: string[] }> {
  const query = (input.conversationId ?? input.query)?.trim()
  if (!query) return { error: UNAVAILABLE }
  const needle = fold(query)
  if (!needle) return { error: UNAVAILABLE }

  // The overview gives the voice refs such as local:<id>. Never reinterpret a host or bot ref as a name.
  const ref = input.conversationId === undefined && /^(local|host|bot):/i.test(query)
  const parsed = ref ? parseOverviewRef(query) : null
  if (ref && parsed?.kind !== 'local') return { error: UNAVAILABLE }
  const { store, allowed } = await localAccess()
  const exact = store.getConversation(parsed?.kind === 'local' ? parsed.conversationId : query)
  if (input.conversationId !== undefined || ref || exact) {
    if (!allowed(exact) || exact.id === assistantId) return { error: UNAVAILABLE }
    const workspace = exact.scope === 'project' ? store.getWorkspace(exact.workspaceId) : null
    if (workspace === undefined) return { error: UNAVAILABLE }
    return { target: targetFor(exact, workspace?.name ?? null) }
  }

  // A workspace can contain its Maestro and several workers. Keep the spoken role as a constraint.
  const maestroQuery = /^(?:o |the )?maestro (?:do |da |de |for |of )?(.+)$/.exec(needle)?.[1]
  const matches: { target: VoiceTarget; label: string; exact: boolean }[] = []
  let hasExactMatch = false
  function consider(c: Conversation, workspaceName: string | null) {
    const fields = [c.name, workspaceName, c.branch].filter((s): s is string => !!s)
    const label = fields.map((s) => voiceExcerpt(s, 100)).join(' — ')
    // A spoken branch such as "voice chat" may be written as feat/voice-chat.
    const terms = [...fields, fields.join(' ')].map(fold)
    terms.push(normalizeSpeech(fields.join(' ')).join(' '))
    const literal = query === `${label} (${c.id})` || needle === fold(label) || terms.includes(needle)
    if (!literal && maestroQuery && c.experience !== 'maestro') return
    const search = maestroQuery ?? needle
    const exact = literal || terms.includes(search)
    // A locked exact match must not silently redirect the call to a partial match.
    if (exact) hasExactMatch = true
    else if (hasExactMatch || !terms.some((term) => term.includes(search))) return
    if (c.id !== assistantId && allowed(c)) matches.push({ target: targetFor(c, workspaceName), label, exact })
  }
  for (const workspace of store.listWorkspaces()) {
    for (const c of store.listConversations(workspace.id)) consider(c, workspace.name)
  }
  for (const c of store.listStandaloneConversations()) consider(c, null)

  const choices = hasExactMatch ? matches.filter((m) => m.exact) : matches
  if (!choices.length) return { error: UNAVAILABLE }
  if (choices.length === 1) return { target: choices[0].target }
  const options = choices.slice(0, MAX_OPTIONS).map(({ label, target }) => {
    const duplicate = choices.some((m) => m.target !== target && fold(m.label) === fold(label))
    return duplicate ? `${label} (${target.conversationId})` : label
  })
  return { error: 'Several local conversations match. Ask the person to clarify the destination.', options }
}

type Access = Awaited<ReturnType<typeof localAccess>>
type PendingPlan = typeof import('../../plan-broker').getPending

function needs(id: string, questions: number, permissions: number, getPending: PendingPlan) {
  const plan = getPending(id)
  return {
    questions,
    permissions,
    planReview: plan ? (plan.managedByMaestro ? 'maestro' : 'person') : null,
  }
}

function taskPriority(task: MaestroSwarmTask): number {
  if (['blocked', 'failed', 'plan_review', 'changes'].includes(task.phase)) return 0
  if (['merged', 'cancelled'].includes(task.phase)) return 2
  return 1
}

function taskStatus(task: MaestroSwarmTask, access: Access, getPending: PendingPlan) {
  const { store, chat, allowed } = access
  const worker = task.conversationId ? store.getConversation(task.conversationId) : undefined
  let workerStatus = null
  if (allowed(worker)) {
    // A worker's transcript, permission details and question text belong to its own route.
    const { questions, permissions } = chat.chatPendingInteractions(worker.id)
    workerStatus = {
      name: voiceExcerpt(worker.name, 80),
      status: worker.status,
      running: chat.isChatConversationRunning(worker.id),
      pending: needs(worker.id, questions.length, permissions.length, getPending),
    }
  }
  return {
    key: voiceExcerpt(task.key, 64),
    title: voiceExcerpt(task.title, 100),
    phase: task.phase,
    agent: task.resourceId ? voiceExcerpt(task.resourceId, 64) : null,
    worker: workerStatus,
    note: task.note ? prose(task.note, 160) : null,
    changesReason: task.changesReason,
    dependsOn: task.dependsOn.slice(0, 6).map((key) => voiceExcerpt(key, 64)),
    ...(task.dependsOn.length > 6 ? { dependencyCount: task.dependsOn.length } : {}),
  }
}

function recentChat(history: typeof import('../../chat/chat-store'), id: string) {
  const through = history.latestVisibleConversationSeq(id)
  const messages = history.listVisibleConversationMessagePage(id, through - 20, through, 20)
  const recent = messages.flatMap(({ message }) => {
    const text = prose(
      message.parts
        .filter((part) => part.type === 'text')
        .map((part) => part.text)
        .join('\n'),
      600
    )
    return text ? [{ role: message.role, text }] : []
  })
  const lastAnswer = recent.filter((entry) => entry.role === 'assistant').at(-1)
  return {
    recent: recent
      .filter((entry) => entry !== lastAnswer)
      .slice(-3)
      .map(({ role, text }) => ({ role, text: voiceExcerpt(text, 180) })),
    lastAnswer: lastAnswer?.text ?? null,
  }
}

/** The assistant can recall its own recent exchange without opening another chat or querying memory. */
export async function voiceAssistantStatus(assistantId: string): Promise<string> {
  const [{ store, available }, history] = await Promise.all([localAccess(), import('../../chat/chat-store')])
  if (!assistantId || store.getAppSetting(ASSISTANT_CONVERSATION_SETTING) !== assistantId)
    return JSON.stringify({ error: UNAVAILABLE })
  const c = store.getConversation(assistantId)
  if (!available(c) || c.scope !== 'standalone' || c.botOrigin || c.folderOwnerId)
    return JSON.stringify({ error: UNAVAILABLE })
  return JSON.stringify(recentChat(history, c.id))
}

/** Only the local route's public prose and card summaries, never tool results, queue bodies or plan contents. */
export async function voiceConversationStatus(target: VoiceTarget): Promise<string> {
  const [access, history, plans, queue] = await Promise.all([
    localAccess(),
    import('../../chat/chat-store'),
    import('../../plan-broker'),
    import('../../store/maestro-queue'),
  ])
  const { store, chat, allowed } = access
  const id = target.conversationId
  const c = store.getConversation(id)
  if (!allowed(c)) return JSON.stringify({ error: UNAVAILABLE })
  const workspace = c.scope === 'project' ? store.getWorkspace(c.workspaceId) : null
  if (workspace === undefined) return JSON.stringify({ error: UNAVAILABLE })
  const runtime = chat.chatRuntimeState(id)
  const summary = {
    name: voiceExcerpt(c.name, 120),
    workspace: workspace ? voiceExcerpt(workspace.name, 100) : null,
    mode: resolveChatBehavior(c.experience, normalizeChatMode(c.uiPrefs?.chat?.mode)),
    status: c.status,
    running: runtime.streaming,
    queued: runtime.queuedMessages?.length ?? 0,
    pending: {
      ...needs(id, runtime.pendingQuestions.length, runtime.pendingPermissions.length, plans.getPending),
      onCard: runtime.pendingQuestions
        .flatMap((card) => card.questions)
        .filter((question) => !question.isSecret && !question.clickOnly)
        .slice(0, 2)
        .map((question) => prose(question.question, 160)),
    },
    ...recentChat(history, id),
  }
  if (c.experience !== 'maestro') return JSON.stringify(summary)

  const tasks = store
    .listMaestroSwarmTasks(id)
    .sort((a, b) => taskPriority(a) - taskPriority(b) || b.updatedAt - a.updatedAt)
  const { paused, pending, mergedPending } = queue.listMaestroQueue(id, 'summary')
  const maestro = {
    queue: { paused, pending, mergedPending },
    total: tasks.length,
    tasks: tasks.slice(0, 12).map((task) => taskStatus(task, access, plans.getPending)),
  }
  // Keep blockers and the most recent active tasks first. Trim whole records so the JSON stays valid.
  for (;;) {
    const result = JSON.stringify({ ...summary, maestro, truncated: maestro.tasks.length < tasks.length })
    if (result.length <= MAX_STATUS || !maestro.tasks.length) return result
    maestro.tasks.pop()
  }
}
