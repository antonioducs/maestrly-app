import { ASSISTANT_CONVERSATION_SETTING } from '../../../shared/assistant'
import { parseOverviewRef } from '../../../shared/assistant-overview'
import { normalizeChatMode } from '../../../shared/chat-mode'
import type { Conversation } from '../../../shared/conversation'
import { resolveChatBehavior } from '../../../shared/conversation-experience'
import type { MaestroSwarmTask } from '../../../shared/maestro-swarm'
import { toSpeakable } from '../../../shared/speakable'
import { voiceOptionRef, type VoiceTarget } from '../../../shared/voice-chat'
import { getMainLocale } from '../../i18n'
import { voiceExcerpt } from './voice-excerpt'
import { remoteVoiceCatalog, remoteVoiceTarget } from './voice-remote'
import { Match, spokenMatcher } from './voice-match'

export { voiceExcerpt }

const UNAVAILABLE =
  'Call unchanged. No available conversation matches. Check the computer connection and voice support.'
const MAX_OPTIONS = 6
const MAX_STATUS = 6000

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

export async function localVoiceTarget(id: string, assistantId?: string) {
  const { store, allowed } = await localAccess()
  const c = store.getConversation(id)
  if (!allowed(c) || c.id === assistantId) return
  const workspace = c.scope === 'project' ? store.getWorkspace(c.workspaceId) : null
  if (workspace !== undefined) return targetFor(c, workspace?.name ?? null)
}

/** A host exposes only callable chats and clipped titles. The spoken query stays on the calling computer. */
export async function localVoiceCatalog() {
  const { store, allowed } = await localAccess()
  const rows: (VoiceTarget & { branch: string | null })[] = []
  function add(c: Conversation, workspace: string | null) {
    if (allowed(c)) rows.push({ ...targetFor(c, workspace), branch: c.branch ? voiceExcerpt(c.branch, 100) : null })
  }
  for (const workspace of store.listWorkspaces()) {
    for (const c of store.listConversations(workspace.id)) add(c, workspace.name)
  }
  for (const c of store.listStandaloneConversations()) add(c, null)
  return rows
}

/** An explicit ID is authoritative. Never fall back to a similarly named conversation if it went away. */
export async function resolveVoiceTarget(
  input: { conversationId?: string; query?: string },
  assistantId: string
): Promise<{ target: VoiceTarget } | { error: string; options?: string[]; unmatched?: true }> {
  const query = (input.conversationId ?? input.query)?.trim()
  if (!query) return { error: UNAVAILABLE }
  const needle = fold(query)
  if (!needle) return { error: UNAVAILABLE }

  // Never reinterpret a disconnected computer, a bot or an old option as a local name.
  const option = input.conversationId === undefined && voiceOptionRef(query)
  const ref = option || query
  if (/^(local|host|bot):/i.test(ref)) {
    const parsed = parseOverviewRef(ref)
    if (!parsed || parsed.kind === 'bot') return { error: UNAVAILABLE }
    const target =
      parsed.kind === 'host' ? await remoteVoiceTarget(ref) : await localVoiceTarget(parsed.conversationId, assistantId)
    return target ? { target } : { error: UNAVAILABLE }
  }
  if (input.conversationId !== undefined || /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(query)) {
    const target = await localVoiceTarget(query, assistantId)
    return target ? { target } : { error: UNAVAILABLE }
  }
  const { store, allowed } = await localAccess()
  if (store.getConversation(query)) {
    const target = await localVoiceTarget(query, assistantId)
    return target ? { target } : { error: UNAVAILABLE }
  }
  const hosts = await remoteVoiceCatalog()

  // A workspace can contain its Maestro and several workers. Keep the spoken role as a constraint.
  const maestroQuery = /^(?:o |the )?maestro (?:do |da |de |for |of )?(.+)$/.exec(needle)?.[1]
  const search = maestroQuery ?? needle
  // A spoken computer name constrains the search even when that computer cannot answer.
  const named = hosts.flatMap(({ label }) => {
    const computer = fold(label)
    if (search === computer) return [{ label, rest: '' }]
    if (search.endsWith(' ' + computer))
      return [
        {
          label,
          rest: search
            .slice(0, -computer.length)
            .trim()
            .replace(/ (?:no|na|em|on|in|at)$/, ''),
        },
      ]
    if (search.startsWith(computer + ' ')) return [{ label, rest: search.slice(computer.length).trim() }]
    return []
  })
  const choices: { target: VoiceTarget; label: string }[] = []
  let best: number = Match.None
  function considerFor(term: string) {
    const matchSpeech = spokenMatcher(term)
    return (target: VoiceTarget, branch?: string | null, eligible = () => true) => {
      const fields = [target.name, target.workspaceName, branch].filter((s): s is string => !!s)
      const label = [target.name, target.workspaceName, target.hostName, branch]
        .filter((s): s is string => !!s)
        .map((s) => voiceExcerpt(s, 60))
        .join(' — ')
      const terms = [...fields, fields.join(' ')].map(fold)
      const literal =
        query === `${label} (${target.conversationId})` || needle === fold(label) || terms.includes(needle)
      if (!literal && maestroQuery && !target.maestro) return
      const match =
        literal || terms.includes(term)
          ? Match.Exact
          : !term
            ? Match.Suggest
            : matchSpeech(target.name, target.workspaceName, branch)
      if (!match || match < best) return
      // A locked exact match must not redirect to a partial match.
      if (match > best) {
        best = match
        choices.length = 0
      }
      if (eligible()) choices.push({ target, label })
    }
  }
  const consider = considerFor(search)
  if (!named.length) {
    function local(c: Conversation, workspace: string | null) {
      consider(targetFor(c, workspace), c.branch, () => c.id !== assistantId && allowed(c))
    }
    for (const workspace of store.listWorkspaces()) {
      for (const c of store.listConversations(workspace.id)) local(c, workspace.name)
    }
    for (const c of store.listStandaloneConversations()) local(c, null)
  }
  for (const host of hosts) {
    const name = named.find((n) => n.label === host.label)
    if (!host.targets || (named.length && !name)) continue
    const match = name ? considerFor(name.rest) : consider
    for (const { target, branch } of host.targets) match(target, branch)
  }

  // A named computer or a locked match is a real destination even when unavailable.
  if (!choices.length) {
    if (!named.length && best === Match.None) return { error: UNAVAILABLE, unmatched: true }
    return { error: UNAVAILABLE }
  }
  // An unreachable host may have the same name. Require an explicit choice before using another computer.
  const incomplete = hosts.some(
    (host) => !host.targets && (!named.length || named.some((item) => item.label === host.label))
  )
  if (choices.length === 1 && best !== Match.Suggest) {
    const { target } = choices[0]
    if (!incomplete || (!target.hostName && best === Match.Exact)) return { target }
  }
  const options = choices.slice(0, MAX_OPTIONS).map(({ label, target }) => {
    if (incomplete || choices.some((m) => m.target.hostName)) {
      const id = target.hostName ? target.conversationId : 'local:' + target.conversationId
      const location = target.hostName ? '' : ' — this computer'
      return `${label.slice(0, Math.max(0, 297 - id.length - location.length))}${location} (${id})`
    }
    const duplicate = choices.some((m) => m.target !== target && fold(m.label) === fold(label))
    return duplicate ? `${label} (${target.conversationId})` : label
  })
  return {
    error: incomplete
      ? 'Call unchanged. Some computers are offline or do not support voice. Confirm an available destination or wait for the other computer.'
      : 'Call unchanged. Ask the person to choose or clarify the computer, conversation and workspace before transferring.',
    options,
  }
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
        .filter((question) => !question.isSecret && !question.clickOnly && !question.ownerApproval)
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
