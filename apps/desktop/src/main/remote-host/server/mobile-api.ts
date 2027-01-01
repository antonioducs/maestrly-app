import { createHash, randomUUID } from 'node:crypto'
import {
  compareFleetTranscriptItems,
  FLEET_MESSAGE_TEXT_MAX,
  FLEET_TOOL_OUTPUT_MAX,
  MOBILE_BRIDGE_LIMITS,
  MOBILE_CHANNEL_KEYS,
  MOBILE_CHANNELS,
  MOBILE_EVENTS,
  type FleetImageRef,
  type FleetSelectionOption,
  type FleetTranscriptItem,
  type MobileArgs,
  type MobileAttachment,
  type MobileChannelKey,
  type MobileChatItem,
  type MobileChatPage,
  type MobileChatSetup,
  type MobileConversation,
  type MobileConversationBot,
  type MobileConversationDispatchOrigin,
  type MobileDispatchItem,
  type MobileEventKey,
  type MobileEventPayload,
  type MobileLists,
  type MobilePlan,
  type MobileQueuedMessage,
  type MobileResult,
  type MobileRuntime,
  type MobileSubscriptionProviderKind,
  type MobileSubscriptionUsageEntry,
  type MobileSubscriptionUsageWindow,
} from '@maestrly/bot-fleet-protocol'
import {
  applyChatEvent,
  CHAT_SUBSCRIPTION_USAGE_PROVIDER_KINDS,
  mergePendingChatQuestions,
  toolOutputImages,
  toolOutputText,
  type ChatAttachmentInput,
  type ChatConfig,
  type ChatConvTools,
  type ChatHistoryPage,
  type ChatMessage,
  type ChatModelMeta,
  type ChatPermissionEvent,
  type ChatPermissionRequest,
  type ChatQueuedMessage,
  type ChatRuntimeState,
  type ChatSkillsState,
  type ChatStreamEvent,
  type ChatSubscriptionUsage,
  type ChatSubscriptionUsageProviderKind,
  type ChatSubscriptionUsageWindow,
  type MessagePart,
} from '../../../shared/chat'
import type { Conversation, ConversationStatus } from '../../../shared/conversation'
import { interleaveConsumedSteering } from '../../../shared/steering-timeline'
import { tFor } from '../../../shared/i18n'
import { followBackstageTail, withBackstageTail } from '../../../shared/maestro-backstage'
import type { MaestroStrategyProfileCatalog } from '../../../shared/maestro'
import {
  describeMaestroDecisionAnswer,
  maestroDecisionCallId,
  maestroDecisionQuestion,
  type MaestroDecision,
} from '../../../shared/maestro-decisions'
import { reviewLocksConversation, type ReviewJobInfo } from '../../../shared/review'
import { permissionExtraResources } from '../../../shared/permission-preview'
import {
  conversationDispatchBranchSlug,
  parseConversationDispatchBatchResult,
} from '../../../shared/conversation-dispatch'
import { imageId } from '../../fleet/instance/images'
import { fleetQuestions, permissionTool, projectChatMessages } from '../../fleet/instance/transcript'
import { registerRemoteUiTarget } from '../../remote-ui-targets'
import { getLocale } from '../../store'
import type { IpcHandlerTable } from '../ipc-handler-table'
import { VirtualSender } from './virtual-sender'

/** A mobile call that cannot be answered; `code` reaches the phone with the message. */
export class MobileApiError extends Error {
  constructor(
    readonly code: string,
    message: string
  ) {
    super(message)
    this.name = 'MobileApiError'
  }
}

export interface MobileApiDeps {
  table: IpcHandlerTable
  /** Sends an event to the phone. */
  emit: (channel: string, payload: unknown) => void
  /** The models the host's accounts offer; by default those server mode registered (`setHostModelOptions`). */
  selections?: (() => Promise<FleetSelectionOption[]>) | null
  log: (level: 'info' | 'warn' | 'error', message: string) => void
  now?: () => number
  /** How long updates of an open conversation gather before they go out. */
  flushMs?: number
  /** How long a burst of list changes waits before the phone is told. */
  listsMs?: number
}

/**
 * The send requests each conversation admitted lately, by the phone's id for them. Kept by the host rather than by a
 * bridge session: a phone that lost its connection while sending resends on a new one, and must not send twice.
 */
const recentSends = new Map<string, string[]>()
const wasSent = (conversationId: string, clientId: string): boolean =>
  recentSends.get(conversationId)?.includes(clientId) === true
function noteSent(conversationId: string, clientId: string): void {
  const keys = recentSends.get(conversationId) ?? []
  keys.push(clientId)
  if (keys.length > MOBILE_BRIDGE_LIMITS.sendKeysKept) keys.shift()
  recentSends.delete(conversationId)
  recentSends.set(conversationId, keys)
  // Conversations least recently sent to are forgotten first.
  if (recentSends.size > 500) recentSends.delete(recentSends.keys().next().value as string)
}

let hostModelOptions: (() => Promise<FleetSelectionOption[]>) | null = null
/**
 * Server mode registers how its accounts list models (its environment runtime, as for bots), which phones choose
 * from. Without it the API lists the connected providers' models with no effort levels.
 */
export function setHostModelOptions(options: (() => Promise<FleetSelectionOption[]>) | null): void {
  hostModelOptions = options
}

/** The workspaces a host lists, with their conversations (the `workspace:list` answer). */
type HostWorkspace = { id: string; name: string; conversations: Conversation[] }
type ImageSource =
  | { kind: 'attachment' | 'generated'; conversationId: string; messageId: string; partId: string }
  | { kind: 'tool'; conversationId: string; messageId: string; toolPartId: string; imageId: string }

const iso = (time: number): string => new Date(Number.isFinite(time) && time > 0 ? time : 0).toISOString()
const STRUCTURAL = new Set<ChatStreamEvent['kind']>([
  'message-start',
  'finish',
  'aborted',
  'error',
  'steering-accepted',
  'compaction',
  'compaction-finished',
  'message-added',
  // A question asked from inside another tool, such as confirming new conversations, has no part of its own: the
  // reload merges the runtime's pending questions in as cards.
  'questions-pending',
])
const STATUSES = new Set<ConversationStatus>(['idle', 'working', 'ready', 'waiting', 'asking', 'error'])

/** The bot that started a conversation, as a phone shows it; null for any other conversation. */
function mobileBot(conversation: Conversation): MobileConversationBot | null {
  if (!conversation.botOrigin) return null
  const state = conversation.botManagementState ?? 'revoked'
  return {
    name: conversation.botOrigin.botName.slice(0, 400),
    state,
    shared: state === 'active' && !!conversation.botManualChatEnabled,
  }
}

/** The conversation an agent started this one from, and the first of that chain, as the sidebar groups them. */
function mobileDispatchOrigin(conversation: Conversation): MobileConversationDispatchOrigin | null {
  const origin = conversation.dispatchOrigin
  if (!origin) return null
  return {
    sourceConversationId: origin.sourceConversationId,
    sourceName: origin.sourceName.slice(0, 400),
    rootConversationId: origin.rootConversationId,
    rootName: origin.rootName.slice(0, 400),
  }
}

function mobileConversation(conversation: Conversation, workspaceName: string | null): MobileConversation {
  const bot = mobileBot(conversation)
  const dispatchOrigin = mobileDispatchOrigin(conversation)
  return {
    id: conversation.id,
    name: conversation.name,
    workspaceId: conversation.scope === 'project' ? conversation.workspaceId : null,
    workspaceName: conversation.scope === 'project' ? workspaceName : null,
    branch: conversation.scope === 'project' ? conversation.branch : null,
    status: STATUSES.has(conversation.status) ? conversation.status : 'idle',
    lastActivityAt: iso(conversation.lastActivityAt || conversation.createdAt),
    pinned: conversation.pinnedAt !== null && conversation.pinnedAt !== undefined,
    experience: conversation.scope === 'project' && conversation.experience === 'maestro' ? 'maestro' : 'standard',
    ...(bot ? { bot } : {}),
    ...(dispatchOrigin ? { dispatchOrigin } : {}),
  }
}

/** How a phone names each subscription that reports quota usage, as the host's Accounts settings do. */
const USAGE_PROVIDERS: Record<
  ChatSubscriptionUsageProviderKind,
  { kind: MobileSubscriptionProviderKind; label: string }
> = {
  'codex-subscription': { kind: 'codex', label: 'ChatGPT' },
  'claude-subscription': { kind: 'claude', label: 'Claude' },
  'antigravity-subscription': { kind: 'google', label: 'Google AI' },
}

const usageTime = (value: number | null): number | null =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null

function mobileUsageWindow(window: ChatSubscriptionUsageWindow): MobileSubscriptionUsageWindow {
  const used = Number.isFinite(window.usedPercent) ? window.usedPercent : 0
  return {
    id: window.id.slice(0, 200),
    kind: window.kind,
    usedPercent: Math.min(100, Math.max(0, used)),
    resetsAt: usageTime(window.resetsAt),
    durationMins: usageTime(window.durationMins),
    ...(window.label ? { label: window.label.slice(0, 200) } : {}),
  }
}

/** The conversations a phone may see: active ones, those bots started included. */
const visible = (conversation: Conversation): boolean => !conversation.archived

/** A plan as the broker hands it out (`plan:get`, `plan:received`). */
type HostPlan = {
  plan?: string
  title?: string
  version?: number
  previousPlan?: string | null
  managedByMaestro?: unknown
}

export function mobilePlan(plan: HostPlan | null | undefined): MobilePlan | null {
  if (!plan?.plan || plan.managedByMaestro) return null
  const version = plan.version ?? 1
  return {
    version,
    title: plan.title ?? null,
    text: plan.plan,
    // As the Plan tab shows it: a revision shows what changed since the version it revises.
    previousText: version > 1 && plan.previousPlan ? plan.previousPlan : null,
  }
}

function mobileQueue(entries: readonly ChatQueuedMessage[] | null | undefined): MobileQueuedMessage[] {
  if (!entries?.length) return []
  return entries.slice(0, 200).map((entry: ChatQueuedMessage) => ({
    id: entry.id,
    text: entry.text.slice(0, 100_000),
    ...(entry.attachments?.length
      ? {
          attachments: entry.attachments.slice(0, 20).map((attachment) => ({
            name: attachment.name.slice(0, 200),
            kind: attachment.kind,
          })),
        }
      : {}),
    createdAt: iso(entry.createdAt),
  }))
}

/** One conversation a phone has open: its latest messages, live, and what it was last sent of them. */
class OpenConversation {
  messages: ChatMessage[] = []
  /** The newest backstage answer of a Maestro, without its content: it fills the context the phone shows. */
  backstageTail: ChatMessage | null = null
  before: string | null = null
  permissions = new Map<string, FleetTranscriptItem>()
  /** Pinned Maestro decisions shown since the phone opened it, settled ones included: an item never just vanishes. */
  decisions = new Map<string, MaestroDecision>()
  streaming = false
  compacting = false
  plan: MobileRuntime['plan'] = null
  queue: MobileQueuedMessage[] = []
  /** The JSON of each item last sent, to send only what changed. */
  sent = new Map<string, string>()
  lastRuntime = ''
  dirty = false
  flushTimer: ReturnType<typeof setTimeout> | null = null
  refetchTimer: ReturnType<typeof setTimeout> | null = null
  /** The time each message's items carry, kept while the conversation is open. */
  order = new Map<string, number>()
  constructor(readonly id: string) {}
}

/**
 * The mobile API of one phone's bridge session (see `MOBILE_CHANNELS`). It runs this host's own IPC handlers, as a
 * computer's bridge does, but through a virtual window of its own that the phone never addresses: the phone calls
 * versioned channels, and what the handlers and the rest of the main process push to that window becomes versioned
 * events. Chat messages go out as transcript items, projected as a bot's are.
 */
export class MobileApi {
  private readonly sender: VirtualSender
  private readonly unregister: () => void
  private readonly event: object
  private readonly open = new Map<string, OpenConversation>()
  private readonly images = new Map<string, ImageSource>()
  private listsTimer: ReturnType<typeof setTimeout> | null = null
  private disposed = false
  private readonly now: () => number
  private readonly flushMs: number
  private readonly listsMs: number

  constructor(private readonly deps: MobileApiDeps) {
    this.now = deps.now ?? Date.now
    this.flushMs = deps.flushMs ?? 120
    this.listsMs = deps.listsMs ?? 300
    this.sender = new VirtualSender((channel, args) => this.internal(channel, args[0]))
    // A main window of this host receives what the phone needs to hear about: statuses, lists, plans, settings.
    this.unregister = registerRemoteUiTarget(this.sender, { role: 'main' })
    const sender = this.sender
    this.event = {
      sender,
      senderFrame: null,
      processId: -1,
      frameId: -1,
      reply: (channel: string, ...args: unknown[]) => sender.send(channel, ...args),
    }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    for (const conversation of this.open.values()) this.forget(conversation)
    this.open.clear()
    if (this.listsTimer) clearTimeout(this.listsTimer)
    this.unregister()
    // Ends the chat subscriptions of the virtual window too.
    this.sender.destroy()
  }

  /** Answers one call of the phone; throws a `MobileApiError` (or the handler's error) when it cannot. */
  async invoke(channel: string, rawArgs: unknown[]): Promise<unknown> {
    const key = MOBILE_CHANNEL_KEYS.get(channel)
    if (!key) throw new MobileApiError('unknown-channel', 'Unknown channel')
    const parsed = MOBILE_CHANNELS[key].args.safeParse(rawArgs[0])
    if (!parsed.success) throw new MobileApiError('invalid', 'Invalid arguments')
    const result = await this.run(key, parsed.data as never)
    return result === undefined ? null : result
  }

  private run<K extends MobileChannelKey>(key: K, args: MobileArgs<K>): Promise<MobileResult<K>> {
    const handlers: { [P in MobileChannelKey]: (args: MobileArgs<P>) => Promise<MobileResult<P>> } = {
      lists: () => this.lists(),
      create: (value) => this.create(value),
      branches: (value) => this.branches(value.workspaceId),
      open: (value) => this.openConversation(value.conversationId),
      close: async (value) => {
        this.closeConversation(value.conversationId)
        return null
      },
      page: (value) => this.page(value.conversationId, value.before),
      send: (value) => this.send(value),
      queueAdd: (value) => this.queueAdd(value),
      queueEdit: (value) => this.queueEdit(value),
      queueMove: (value) => this.queueMove(value),
      queueRemove: (value) => this.queueRemove(value),
      edit: (value) => this.edit(value),
      stop: async (value) => {
        await this.call('chat:stop', value.conversationId)
        return null
      },
      rename: async (value) => {
        await this.call('conversation:rename', value.conversationId, value.name)
        this.listsChanged()
        return null
      },
      archive: async (value) => {
        await this.call('conversation:archive', value.conversationId, value.archived)
        this.listsChanged()
        return null
      },
      botManualChat: (value) => this.botControl(value.conversationId, 'bot:manual-chat', value.enabled),
      botManagement: (value) => this.botControl(value.conversationId, 'bot:management', value.state),
      permission: async (value) => {
        await this.call('chat:permission-respond', value.requestId, value.reply)
        return null
      },
      question: async (value) => {
        await this.call('chat:question-respond', value.toolCallId, value.answers)
        return null
      },
      plan: (value) => this.decidePlan(value),
      planOptions: (value) => this.planOptions(value.conversationId),
      setup: (value) => this.setup(value.conversationId),
      setSetup: (value) => this.setSetup(value),
      models: () => this.models(),
      defaults: () => this.defaults(),
      setDefaults: (value) => this.setDefaults(value),
      subscriptionUsage: (value) => this.subscriptionUsage(value.force === true),
      compact: async (value) => {
        const result = (await this.call('chat:compact', value.conversationId)) as {
          ok?: boolean
          error?: string
        } | null
        return { ok: result?.ok === true, ...(result?.error ? { error: String(result.error) } : {}) }
      },
      image: (value) => this.image(value.conversationId, value.imageId),
    }
    return (handlers[key] as (value: MobileArgs<K>) => Promise<MobileResult<K>>)(args)
  }

  private call(channel: string, ...args: unknown[]): Promise<unknown> {
    const handler = this.deps.table.get(channel)
    if (!handler) return Promise.reject(new MobileApiError('unavailable', `${channel} is not available on this host`))
    return Promise.resolve().then(() => handler.fn(this.event, ...args))
  }

  private emit<K extends MobileEventKey>(key: K, payload: MobileEventPayload<K>): void {
    if (!this.disposed) this.deps.emit(MOBILE_EVENTS[key].channel, payload)
  }

  // ---- Lists ----

  private async hostLists(): Promise<{ workspaces: HostWorkspace[]; chats: Conversation[] }> {
    const [workspaces, chats] = await Promise.all([
      this.call('workspace:list') as Promise<HostWorkspace[] | null>,
      this.call('conversation:list-standalone') as Promise<Conversation[] | null>,
    ])
    return { workspaces: workspaces ?? [], chats: chats ?? [] }
  }

  private async lists(): Promise<MobileLists> {
    const { workspaces, chats } = await this.hostLists()
    return {
      workspaces: workspaces.map((workspace) => ({
        id: workspace.id,
        name: workspace.name,
        defaultBranch: (workspace as { defaultBranch?: string | null }).defaultBranch ?? null,
        conversations: (workspace.conversations ?? [])
          .filter(visible)
          .map((conversation) => mobileConversation(conversation, workspace.name)),
      })),
      chats: chats.filter(visible).map((conversation) => mobileConversation(conversation, null)),
    }
  }

  private async findConversation(id: string): Promise<MobileConversation> {
    const { workspaces, chats } = await this.hostLists()
    const chat = chats.find((item) => item.id === id && visible(item))
    if (chat) return mobileConversation(chat, null)
    for (const workspace of workspaces) {
      const found = (workspace.conversations ?? []).find((item) => item.id === id && visible(item))
      if (found) return mobileConversation(found, workspace.name)
    }
    throw new MobileApiError('not-found', 'Unknown conversation')
  }

  private listsChanged(): void {
    if (this.listsTimer || this.disposed) return
    this.listsTimer = setTimeout(() => {
      this.listsTimer = null
      this.emit('lists', {})
    }, this.listsMs)
  }

  private async create(args: MobileArgs<'create'>): Promise<MobileConversation> {
    if (args.workspaceId === null) {
      if (args.experience === 'maestro') throw new MobileApiError('invalid', 'Maestro needs a workspace')
      const created = (await this.call(
        'conversation:create-standalone',
        args.name ? { name: args.name } : {}
      )) as Conversation
      this.listsChanged()
      return mobileConversation(created, null)
    }
    const { workspaces } = await this.hostLists()
    const workspace = workspaces.find((item) => item.id === args.workspaceId)
    if (!workspace) throw new MobileApiError('not-found', 'Unknown workspace')
    // As the desktop's new conversation does: a new branch from a base (the default branch unless chosen), or an
    // existing branch. Without a choice, the chat works on a new branch of its own.
    const choice = args.branch
    let target: { branch: string; isNewBranch: boolean; base?: string }
    if (choice?.kind === 'existing') target = { branch: choice.name, isNewBranch: false }
    else {
      const base =
        choice?.base ??
        ((await this.call('workspace:branches', workspace.id)) as { defaultBranch?: string } | null)?.defaultBranch
      target = {
        branch:
          choice?.name ?? `chat/${conversationDispatchBranchSlug(args.name ?? 'chat')}-${randomUUID().slice(0, 8)}`,
        isNewBranch: true,
        ...(base ? { base } : {}),
      }
    }
    const created = (await this.call('conversation:create', {
      workspaceId: workspace.id,
      ...target,
      mode: 'worktree',
      experience: args.experience ?? 'standard',
      ...(args.name ? { name: args.name } : {}),
    })) as Conversation
    this.listsChanged()
    return mobileConversation(created, workspace.name)
  }

  private async branches(workspaceId: string): Promise<MobileResult<'branches'>> {
    const { workspaces } = await this.hostLists()
    if (!workspaces.some((item) => item.id === workspaceId)) throw new MobileApiError('not-found', 'Unknown workspace')
    const info = (await this.call('workspace:branches', workspaceId)) as {
      local?: string[]
      remoteRefs?: Array<{ remote: string; name: string }>
      defaultBranch?: string
    } | null
    const local = (info?.local ?? []).slice(0, 2000)
    const seen = new Set(local)
    const remote: MobileResult<'branches'>['remote'] = []
    for (const ref of info?.remoteRefs ?? []) {
      // A remote branch that is also local is offered once, as the local one; HEAD is no branch to work on.
      if (seen.has(ref.name) || ref.name === 'HEAD' || remote.length >= 2000) continue
      seen.add(ref.name)
      remote.push({ name: ref.name, remote: ref.remote })
    }
    return { defaultBranch: info?.defaultBranch || null, local, remote }
  }

  // ---- Conversations ----

  private async openConversation(id: string): Promise<MobileResult<'open'>> {
    const conversation = await this.findConversation(id)
    let open = this.open.get(id)
    if (!open) {
      open = new OpenConversation(id)
      this.open.set(id, open)
      // A send handler: it answers nothing. Events of the conversation reach the virtual window from now on.
      await this.call('chat:subscribe', id)
    }
    const [page, runtime, plan, dispatch] = await Promise.all([
      this.conversationPage(id),
      this.call('chat:runtime', id) as Promise<ChatRuntimeState>,
      this.call('plan:get', id).catch(() => null) as Promise<HostPlan | null>,
      this.call('conversation-dispatch:status', id).catch(() => null) as Promise<{
        sourceConversationId?: string | null
      } | null>,
    ])
    // The phone shows it now: as on a computer, seeing a conversation clears its attention mark everywhere.
    this.clearAttention(id)
    open.messages = mergePendingChatQuestions(page?.messages ?? [], id, runtime?.pendingQuestions ?? [])
    open.backstageTail = page?.backstageTail ?? null
    open.before = page?.hasMore && page.earliestSeq !== null ? `seq-${page.earliestSeq}` : null
    open.streaming = runtime?.streaming === true
    open.compacting = runtime?.compacting === true
    open.plan = mobilePlan(plan)
    open.queue = mobileQueue(runtime?.queuedMessages)
    open.permissions.clear()
    for (const request of runtime?.pendingPermissions ?? []) this.addPermission(open, request)
    open.decisions.clear()
    await this.loadDecisions(open)
    const items = this.items(open)
    open.sent = new Map(items.map((item) => [item.id, JSON.stringify(item)]))
    const current = this.runtime(open)
    open.lastRuntime = JSON.stringify(current)
    return {
      conversation,
      sourceConversationId: dispatch?.sourceConversationId ?? null,
      page: { items, before: open.before },
      runtime: current,
    }
  }

  /** The latest messages between the person and the agent: a Maestro's backstage stays on the computer. */
  private conversationPage(id: string, before?: number): Promise<ChatHistoryPage> {
    return this.call('chat:history:page', id, {
      ...(before !== undefined ? { beforeSeq: before } : {}),
      limit: MOBILE_BRIDGE_LIMITS.pageSize,
      space: 'conversation',
    }) as Promise<ChatHistoryPage>
  }

  private async loadDecisions(open: OpenConversation): Promise<void> {
    try {
      const decisions = (await this.call('chat:maestro:decisions:list', open.id, [...open.decisions.keys()])) as
        MaestroDecision[] | null
      for (const decision of decisions ?? []) open.decisions.set(decision.id, decision)
    } catch (error) {
      this.deps.log('warn', `Mobile mirror could not read the decisions of ${open.id}: ${(error as Error).message}`)
    }
  }

  private clearAttention(id: string): void {
    void (this.call('conversation:attention-clear', id) as Promise<unknown>).catch(() => {})
  }

  private closeConversation(id: string): void {
    const open = this.open.get(id)
    if (!open) return
    this.open.delete(id)
    this.forget(open)
  }

  private forget(open: OpenConversation): void {
    if (open.flushTimer) clearTimeout(open.flushTimer)
    if (open.refetchTimer) clearTimeout(open.refetchTimer)
    open.flushTimer = open.refetchTimer = null
    void this.call('chat:unsubscribe', open.id).catch(() => undefined)
  }

  private async page(id: string, before: string): Promise<MobileChatPage> {
    const match = /^seq-(\d+)$/.exec(before)
    if (!match) throw new MobileApiError('invalid', 'Invalid page cursor')
    const page = await this.conversationPage(id, Number(match[1]))
    return {
      items: this.project(id, page?.messages ?? []),
      before: page?.hasMore && page.earliestSeq !== null ? `seq-${page.earliestSeq}` : null,
    }
  }

  /** Whether the bot that started a conversation holds it and the person has not released it. */
  private heldByBot(id: string): Promise<boolean> {
    return this.findConversation(id).then(
      (conversation) => conversation.bot?.state === 'active' && !conversation.bot.shared,
      () => false
    )
  }

  private async send(args: MobileArgs<'send'>): Promise<MobileResult<'send'>> {
    const open = this.open.get(args.conversationId)
    if (wasSent(args.conversationId, args.clientId)) return { status: 'duplicate' }
    let result: { ok?: boolean; error?: string } | null
    try {
      result = (await this.call('chat:send', {
        conversationId: args.conversationId,
        text: args.text,
        attachments: args.attachments.map(chatAttachment),
      })) as { ok?: boolean; error?: string } | null
    } catch (error) {
      throw new MobileApiError(
        (error as { code?: unknown }).code === 'invalid-attachment' ? 'invalid-attachment' : 'send-failed',
        error instanceof Error ? error.message : String(error)
      )
    }
    // A plugin hook refused the message: the phone learns why, under a code of its own.
    if (result?.error?.startsWith(BLOCKED_BY_HOOK))
      throw new MobileApiError('blocked-by-hook', result.error.slice(BLOCKED_BY_HOOK.length))
    if (!result?.ok) {
      // A chat its bot holds refuses what the person writes until they release it.
      if (await this.heldByBot(args.conversationId))
        throw new MobileApiError('bot-locked', result?.error ?? 'The bot holds this chat')
      throw new MobileApiError(result?.error ?? 'send-failed', result?.error ?? 'The message was not sent')
    }
    noteSent(args.conversationId, args.clientId)
    // The message the host admitted is in the latest page; the stream carries the answer.
    if (open) this.refetch(open)
    return { status: 'started' }
  }

  private async queueAdd(args: MobileArgs<'queueAdd'>): Promise<MobileResult<'queueAdd'>> {
    const open = this.open.get(args.conversationId)
    if (wasSent(args.conversationId, args.clientId)) return { id: args.clientId, status: 'duplicate' }
    let result: { ok?: boolean; id?: string; status?: 'started' | 'queued' | 'duplicate'; error?: string } | null
    try {
      result = (await this.call('chat:queue:enqueue', {
        conversationId: args.conversationId,
        text: args.text,
        attachments: args.attachments.map(chatAttachment),
        clientId: args.clientId,
        sendIfIdle: true,
      })) as { ok?: boolean; id?: string; status?: 'started' | 'queued' | 'duplicate'; error?: string } | null
    } catch (error) {
      throw new MobileApiError(
        (error as { code?: unknown }).code === 'invalid-attachment' ? 'invalid-attachment' : 'send-failed',
        error instanceof Error ? error.message : String(error)
      )
    }
    if (result?.error?.startsWith(BLOCKED_BY_HOOK))
      throw new MobileApiError('blocked-by-hook', result.error.slice(BLOCKED_BY_HOOK.length))
    if (!result?.ok) {
      if (result?.error === 'bot-locked' || (await this.heldByBot(args.conversationId)))
        throw new MobileApiError('bot-locked', result?.error ?? 'The bot holds this chat')
      throw new MobileApiError(result?.error ?? 'send-failed', result?.error ?? 'The message was not sent')
    }
    noteSent(args.conversationId, args.clientId)
    const status = result.status ?? 'queued'
    if (open && status === 'started') this.refetch(open)
    return { id: result.id ?? args.clientId, status }
  }

  private async queueEdit(args: MobileArgs<'queueEdit'>): Promise<MobileResult<'queueEdit'>> {
    const result = (await this.call('chat:queue:edit', args.conversationId, args.itemId, args.text)) as {
      ok?: boolean
      error?: string
    } | null
    if (!result?.ok) {
      if (result?.error === 'bot-locked' || (await this.heldByBot(args.conversationId)))
        throw new MobileApiError('bot-locked', 'The bot holds this chat')
      throw new MobileApiError(result?.error ?? 'queue-edit-failed', result?.error ?? 'Could not edit queued message')
    }
    return null
  }

  private async queueMove(args: MobileArgs<'queueMove'>): Promise<MobileResult<'queueMove'>> {
    const result = (await this.call('chat:queue:move', args.conversationId, args.itemId, args.direction)) as {
      ok?: boolean
      error?: string
    } | null
    if (!result?.ok) {
      if (result?.error === 'bot-locked' || (await this.heldByBot(args.conversationId)))
        throw new MobileApiError('bot-locked', 'The bot holds this chat')
      throw new MobileApiError(result?.error ?? 'queue-move-failed', result?.error ?? 'Could not move queued message')
    }
    return null
  }

  private async queueRemove(args: MobileArgs<'queueRemove'>): Promise<MobileResult<'queueRemove'>> {
    const result = (await this.call('chat:queue:remove', args.conversationId, args.itemId)) as {
      ok?: boolean
      error?: string
    } | null
    if (!result?.ok) {
      if (result?.error === 'bot-locked' || (await this.heldByBot(args.conversationId)))
        throw new MobileApiError('bot-locked', 'The bot holds this chat')
      throw new MobileApiError(
        result?.error ?? 'queue-remove-failed',
        result?.error ?? 'Could not remove queued message'
      )
    }
    return null
  }

  /** As on a computer: only the person's last message, while no turn runs; the host keeps its attachments. */
  private async edit(args: MobileArgs<'edit'>): Promise<MobileResult<'edit'>> {
    const messageId = args.itemId.slice(0, args.itemId.lastIndexOf(':'))
    const [page, runtime] = await Promise.all([
      this.conversationPage(args.conversationId),
      this.call('chat:runtime', args.conversationId) as Promise<ChatRuntimeState>,
    ])
    if (runtime?.streaming || runtime?.compacting || (runtime?.queuedMessages?.length ?? 0) > 0)
      throw new MobileApiError('busy', 'A turn is running')
    const messages = page?.messages ?? []
    let last: ChatMessage | undefined
    for (let index = messages.length - 1; index >= 0 && !last; index--)
      if (messages[index].role === 'user' && !messages[index].internal) last = messages[index]
    if (!messageId || last?.id !== messageId)
      throw new MobileApiError('not-editable', 'Only the last message can be edited')
    let result: { ok?: boolean; error?: string } | null
    try {
      result = (await this.call('chat:resend', {
        conversationId: args.conversationId,
        fromMessageId: messageId,
        text: args.text,
      })) as { ok?: boolean; error?: string } | null
    } catch (error) {
      throw new MobileApiError('edit-failed', error instanceof Error ? error.message : String(error))
    }
    if (result?.error?.startsWith(BLOCKED_BY_HOOK))
      throw new MobileApiError('blocked-by-hook', result.error.slice(BLOCKED_BY_HOOK.length))
    if (!result?.ok) {
      if (await this.heldByBot(args.conversationId))
        throw new MobileApiError('bot-locked', result?.error ?? 'The bot holds this chat')
      if (result?.error === 'backstage-after')
        throw new MobileApiError('not-editable', 'The agent already worked on results that came after this message')
      throw new MobileApiError(result?.error ?? 'edit-failed', result?.error ?? 'The edit failed')
    }
    // The cut removed whole messages, which updates cannot describe: the phone loads the conversation again.
    const open = this.open.get(args.conversationId)
    if (open) {
      open.sent.clear()
      this.emit('reset', { conversationId: open.id })
      this.refetch(open)
    }
    return null
  }

  /** Decides the plan as the desktop's Plan tab does, through the same handler and its checks. */
  private async decidePlan(args: MobileArgs<'plan'>): Promise<MobileResult<'plan'>> {
    const implementation = args.implementation
    const result = (await this.call('plan:decide', args.conversationId, {
      action: args.action,
      ...(args.feedback ? { feedback: args.feedback } : {}),
      ...(args.editedPlan ? { editedPlan: args.editedPlan } : {}),
      ...(args.lineComments?.length ? { lineComments: args.lineComments } : {}),
      ...(implementation?.target === 'maestro'
        ? { implementationTarget: 'maestro', maestroStrategyProfileId: implementation.profileId }
        : implementation?.target === 'standard'
          ? {
              implementationTarget: 'standard',
              standardHandoff: { settings: implementation.settings, placement: implementation.placement },
            }
          : {}),
    })) as { ok?: boolean; error?: string; conversationId?: unknown } | null | undefined
    // The broker answers nothing when there was no plan left to decide.
    if (result && result.ok === false) return { ok: false, error: String(result.error ?? 'plan-failed').slice(0, 500) }
    const conversationId = typeof result?.conversationId === 'string' ? result.conversationId : undefined
    if (conversationId) this.listsChanged()
    return { ok: true, ...(conversationId ? { conversationId } : {}) }
  }

  // ---- Bot conversations ----

  /**
   * Releases or blocks a bot's chat, or pauses or resumes its bot, through the host's own handlers and their checks
   * (a revoked bot, a project it lost, a turn still stopping); answers the conversation as it is now.
   */
  private async botControl(
    id: string,
    channel: 'bot:manual-chat' | 'bot:management',
    value: boolean | 'active' | 'paused'
  ): Promise<MobileConversation> {
    const conversation = await this.findConversation(id)
    if (!conversation.bot) throw new MobileApiError('not-a-bot-chat', 'No bot started this conversation')
    try {
      await this.call(channel, id, value)
    } catch (error) {
      if (error instanceof MobileApiError) throw error
      throw new MobileApiError('bot-refused', error instanceof Error ? error.message : String(error))
    }
    this.listsChanged()
    return this.findConversation(id)
  }

  private async planOptions(id: string): Promise<MobileResult<'planOptions'>> {
    const conversation = await this.findConversation(id)
    // As on the computer: another conversation builds a plan only in a workspace, and Maestro only from a standard
    // one. A bot's conversation keeps its own worktree, so its plan is built only in itself.
    const elsewhere = conversation.workspaceId !== null && !conversation.bot
    const [catalog, review] = await Promise.all([
      elsewhere && conversation.experience === 'standard'
        ? (this.call('chat:maestro:strategy-profiles:list').catch(
            () => null
          ) as Promise<MaestroStrategyProfileCatalog | null>)
        : null,
      this.call('chat:review:status', id).catch(() => null) as Promise<ReviewJobInfo | null>,
    ])
    return {
      newConversation: elsewhere,
      maestro: catalog
        ? {
            profiles: catalog.items.slice(0, 200).map((item) => ({
              id: item.id,
              source: item.source,
              name: item.name.slice(0, 400),
              strategy: item.config.strategy,
              orchestrator: item.orchestrator
                ? { modelId: item.orchestrator.modelId, reasoning: item.orchestrator.reasoning }
                : null,
              agents: item.config.pool
                .filter((resource) => resource.enabled)
                .slice(0, 100)
                .map((resource) => resource.label.slice(0, 400)),
            })),
            lastUsedId: catalog.lastUsedId || null,
          }
        : null,
      review:
        review && reviewLocksConversation(review)
          ? {
              target: review.target,
              stage: review.kind === 'check' ? 'checking' : review.status === 'ready' ? 'ready' : 'running',
            }
          : null,
    }
  }

  // ---- Setup ----

  private async setup(id: string): Promise<MobileChatSetup> {
    const conversation = await this.findConversation(id)
    const [mode, permMode, selection, reasoning, fastMode, tools, skills, config, subagents] = await Promise.all([
      this.call('chat:get-mode', id),
      this.call('chat:get-perm-mode', id),
      this.call('chat:get-selection', id),
      this.call('chat:get-reasoning', id),
      this.call('chat:get-fast-mode', id),
      this.call('chat:get-conv-tools', id) as Promise<ChatConvTools | null>,
      this.call('chat:skills:state', id) as Promise<ChatSkillsState | null>,
      this.call('chat:config') as Promise<ChatConfig | null>,
      this.call('chat:subagent-profiles:get-conversation', id).catch(() => null) as Promise<{
        subagentsEnabled?: boolean
      } | null>,
    ])
    const ref = selection as { providerId?: string; modelId?: string } | null
    const model = ref?.providerId && ref.modelId ? { providerId: ref.providerId, modelId: ref.modelId } : null
    const [meta, limit] = model
      ? await Promise.all([
          this.call('chat:model-meta', model.modelId, model.providerId).catch(
            () => null
          ) as Promise<ChatModelMeta | null>,
          this.call('chat:context-limit:get', model.providerId, model.modelId).catch(() => null) as Promise<{
            limit?: number | null
            providerWindow?: number | null
            catalogWindow?: number | null
            effective?: number | null
          } | null>,
        ])
      : [null, null]
    const positive = (value: unknown) => (typeof value === 'number' && value > 0 ? Math.round(value) : null)
    const disabled = new Set(tools?.mcpDisabled ?? [])
    return {
      selection: model,
      reasoning: typeof reasoning === 'string' && reasoning ? reasoning : 'off',
      fastMode: fastMode === true,
      mode: mode === 'design' || mode === 'plan' || mode === 'ask' ? mode : 'agent',
      permMode: permMode === 'full' || permMode === 'auto' ? permMode : 'ask',
      experience: conversation.experience,
      ultra: meta?.nativeUltraMode ? 'native' : 'maestrly',
      tools: {
        app: tools?.app !== false,
        imageGen: tools?.imageGen !== false,
        subagents: subagents?.subagentsEnabled !== false,
      },
      contextLimit: model
        ? {
            limit: positive(limit?.limit),
            window: positive(limit?.providerWindow) ?? positive(limit?.catalogWindow) ?? positive(limit?.effective),
            editable: meta?.contextLimitEditable !== false,
          }
        : null,
      mcp: mobileMcpList(config?.mcpServers ?? [], tools, disabled),
      skills: (skills?.skills ?? []).map((skill) => ({
        name: skill.name,
        description: skill.description.slice(0, 2000),
        enabled: skill.enabled,
        override: skill.override === 'on' || skill.override === 'off' ? skill.override : null,
      })),
    }
  }

  private async setSetup({ conversationId: id, patch }: MobileArgs<'setSetup'>): Promise<MobileChatSetup> {
    const answer = (value: unknown) => {
      const result = value as { ok?: boolean; error?: string } | null | undefined
      if (result && result.ok === false)
        throw new MobileApiError(result.error ?? 'setup-failed', result.error ?? 'Not changed')
    }
    if (patch.selection) answer(await this.call('chat:set-selection', id, patch.selection))
    if (patch.reasoning) answer(await this.call('chat:set-reasoning', id, patch.reasoning))
    if (patch.fastMode !== undefined) answer(await this.call('chat:set-fast-mode', id, patch.fastMode))
    if (patch.mode) answer(await this.call('chat:set-mode', id, patch.mode))
    if (patch.permMode) answer(await this.call('chat:set-perm-mode', id, patch.permMode))
    if (patch.mcp) {
      const tools = (await this.call('chat:get-conv-tools', id)) as ChatConvTools | null
      // An account of a server with several (`<serverId>#<accountId>`) switches on and off on its own.
      const account = patch.mcp.id.includes('#')
      const disabled = new Set((account ? tools?.mcpAccountsDisabled : tools?.mcpDisabled) ?? [])
      if (patch.mcp.enabled) disabled.delete(patch.mcp.id)
      else disabled.add(patch.mcp.id)
      answer(
        await this.call(
          'chat:set-conv-tools',
          id,
          account ? { mcpAccountsDisabled: [...disabled] } : { mcpDisabled: [...disabled] }
        )
      )
    }
    if (patch.skill) answer(await this.call('chat:skills:set-override', id, patch.skill.name, patch.skill.state))
    if (patch.skillsReset) answer(await this.call('chat:skills:reset-overrides', id))
    if (patch.tools?.app !== undefined || patch.tools?.imageGen !== undefined)
      answer(
        await this.call('chat:set-conv-tools', id, {
          ...(patch.tools.app !== undefined ? { app: patch.tools.app } : {}),
          ...(patch.tools.imageGen !== undefined ? { imageGen: patch.tools.imageGen } : {}),
        })
      )
    if (patch.tools?.subagents !== undefined)
      answer(await this.call('chat:subagents:set-conversation-enabled', id, patch.tools.subagents))
    if (patch.contextLimit !== undefined) {
      const selection = (await this.call('chat:get-selection', id)) as { providerId?: string; modelId?: string } | null
      if (!selection?.providerId || !selection.modelId)
        throw new MobileApiError('invalid', 'Choose a model before setting its context limit')
      answer(await this.call('chat:context-limit:set', selection.providerId, selection.modelId, patch.contextLimit))
    }
    return this.setup(id)
  }

  private async defaults(): Promise<MobileResult<'defaults'>> {
    const config = (await this.call('chat:config')) as ChatConfig | null
    return {
      selection: config?.defaultSelection
        ? { providerId: config.defaultSelection.providerId, modelId: config.defaultSelection.modelId }
        : null,
      reasoning: config?.defaultReasoning || 'off',
      fastMode: config?.defaultFastMode === true,
    }
  }

  private async setDefaults(args: MobileArgs<'setDefaults'>): Promise<MobileResult<'setDefaults'>> {
    const current = await this.defaults()
    const selection = args.selection ?? current.selection
    if (!selection) throw new MobileApiError('invalid', 'Choose a model for new chats first')
    const result = (await this.call('chat:set-default', {
      ...selection,
      ...(args.reasoning ? { reasoning: args.reasoning } : {}),
      ...(args.fastMode !== undefined ? { fastMode: args.fastMode } : {}),
    })) as { ok?: boolean; error?: string } | null
    if (result && result.ok === false)
      throw new MobileApiError(result.error ?? 'setup-failed', result.error ?? 'Not changed')
    return this.defaults()
  }

  private async models(): Promise<MobileResult<'models'>> {
    const config = (await this.call('chat:config')) as ChatConfig | null
    const defaultSelection = config?.defaultSelection
      ? { providerId: config.defaultSelection.providerId, modelId: config.defaultSelection.modelId }
      : null
    const selections = this.deps.selections === undefined ? hostModelOptions : this.deps.selections
    if (selections) return { options: await selections(), defaultSelection }
    // Outside server mode (tests, development): the connected providers' models, without effort levels.
    // The active-account selections come first, as the desktop picker lists them.
    const accounts = [
      ...(config?.subscriptionAccountPools ?? [])
        .filter((pool) => pool.connected)
        .map((pool) => ({ id: pool.providerId, name: pool.name })),
      ...(config?.providers ?? [])
        .filter((provider) => provider.connected ?? provider.apiKeyPresent)
        .map((provider) => ({ id: provider.id, name: provider.name })),
    ]
    const lists = await Promise.all(
      accounts.map(async (provider) => {
        const models = ((await this.call('chat:models', provider.id).catch(() => [])) as string[] | null) ?? []
        return models.map((modelId) => ({
          id: `${provider.id}::${modelId}`,
          providerId: provider.id,
          providerLabel: provider.name,
          modelId,
          modelLabel: modelId,
          efforts: [],
          fastMode: false,
        }))
      })
    )
    return { options: lists.flat(), defaultSelection }
  }

  /**
   * The quota usage of each connected subscription account, read only, in the order the host's Accounts settings list
   * them. The phone gets the account's label and an error code, never its email, plan or the provider's error text.
   */
  private async subscriptionUsage(force: boolean): Promise<MobileResult<'subscriptionUsage'>> {
    const config = (await this.call('chat:config')) as ChatConfig | null
    const providers = config?.providers ?? []
    const accounts = CHAT_SUBSCRIPTION_USAGE_PROVIDER_KINDS.flatMap((kind) => {
      const connected = providers.filter((provider) => provider.kind === kind && provider.connected === true)
      // The default account first, then the others in the order they were added.
      const ordered = [...connected.filter((item) => !item.accountId), ...connected.filter((item) => item.accountId)]
      return ordered.map((provider) => ({ kind, provider }))
    })
    const entries = await Promise.all(
      accounts.map(async ({ kind, provider }): Promise<MobileSubscriptionUsageEntry | null> => {
        const base = {
          providerId: provider.id,
          providerKind: USAGE_PROVIDERS[kind].kind,
          providerLabel: USAGE_PROVIDERS[kind].label,
          ...(provider.accountLabel ? { accountLabel: provider.accountLabel.slice(0, 400) } : {}),
        }
        const failed = (error: NonNullable<MobileSubscriptionUsageEntry['error']>): MobileSubscriptionUsageEntry => ({
          ...base,
          state: 'error',
          windows: [],
          error,
        })
        const usage = (await this.call('chat:subscription-usage', {
          providerKind: kind,
          accountId: provider.accountId ?? null,
          force,
        }).catch(() => null)) as ChatSubscriptionUsage | null
        if (!usage) return failed('failed')
        if (usage.state === 'ready')
          return {
            ...base,
            state: 'ready',
            fetchedAt: usage.fetchedAt,
            windows: usage.windows.slice(0, 50).map(mobileUsageWindow),
          }
        // A connected account whose provider reports no limits right now stays listed; another kind has no usage.
        if (usage.state === 'unsupported') return usage.reason === 'unavailable' ? failed('unavailable') : null
        return failed(usage.error === 'unknown-account' ? 'unknown-account' : 'failed')
      })
    )
    return { entries: entries.filter((entry): entry is MobileSubscriptionUsageEntry => entry !== null) }
  }

  private async image(conversationId: string, id: string): Promise<MobileResult<'image'>> {
    const source = this.images.get(id)
    if (!source || source.conversationId !== conversationId) throw new MobileApiError('not-found', 'Unknown image')
    const result = (await (source.kind === 'tool'
      ? this.call('chat:tool-image', {
          conversationId,
          messageId: source.messageId,
          toolPartId: source.toolPartId,
          imageId: source.imageId,
        })
      : this.call(source.kind === 'generated' ? 'chat:generated-image' : 'chat:attachment-image', {
          conversationId,
          messageId: source.messageId,
          partId: source.partId,
        }))) as { ok?: boolean; bytes?: Uint8Array; mediaType?: string; dataUrl?: string } | null
    if (!result?.ok) throw new MobileApiError('not-found', 'The image is no longer available')
    if (result.bytes)
      return { mediaType: result.mediaType ?? 'image/png', dataBase64: Buffer.from(result.bytes).toString('base64') }
    const dataUrl = /^data:([^;,]+);base64,(.*)$/s.exec(result.dataUrl ?? '')
    if (!dataUrl) throw new MobileApiError('not-found', 'The image is no longer available')
    return { mediaType: dataUrl[1], dataBase64: dataUrl[2] }
  }

  // ---- Projection ----

  /**
   * The transcript items of messages, recording where each image they show comes from. Items are ordered by time, and
   * a turn's answer may be stamped a moment before the message it answers was saved: each message is given a time
   * after the one before it in the history's order. A message keeps its time (`order`) while the conversation stays
   * open, unless a message that comes before it shows up later, as the one an answer streamed ahead of.
   */
  private project(
    conversationId: string,
    raw: ChatMessage[],
    order: Map<string, number> | null = null
  ): MobileChatItem[] {
    let previous = -Infinity
    const messageTimes = new Map<string, number>()
    const tailTimes = new Map<string, number>()
    for (const entry of interleaveConsumedSteering(raw)) {
      const key =
        entry.kind === 'assistant-slice' && !entry.isFirst ? `${entry.message.id}#${entry.sliceIndex}` : entry.message.id
      const time = Math.max(order?.get(key) ?? entry.message.createdAt, previous + 1)
      order?.set(key, time)
      previous = time
      if (entry.kind === 'message' || entry.isFirst) messageTimes.set(entry.message.id, time)
      if (entry.kind === 'assistant-slice' && entry.isTail) tailTimes.set(entry.message.id, time)
    }
    const messages = raw.map((message) => {
      const time = messageTimes.get(message.id) ?? message.createdAt
      // A transcript's user item holds at most FLEET_MESSAGE_TEXT_MAX characters; a longer paste would drop the item.
      const parts =
        message.role === 'user' &&
        message.parts.some((part) => part.type === 'text' && part.text.length > FLEET_MESSAGE_TEXT_MAX)
          ? message.parts.map((part) =>
              part.type === 'text' && part.text.length > FLEET_MESSAGE_TEXT_MAX
                ? { ...part, text: part.text.slice(0, FLEET_MESSAGE_TEXT_MAX - 1) + '…' }
                : part
            )
          : message.parts
      return time === message.createdAt && parts === message.parts ? message : { ...message, createdAt: time, parts }
    })
    const owner = new Map<Extract<MessagePart, { type: 'tool' }>, ChatMessage>()
    for (const message of messages) {
      for (const part of message.parts) {
        if (part.type === 'tool') owner.set(part, message)
        else if (part.type === 'file' && part.kind === 'image')
          this.images.set(imageId('a', message.id, part.id), {
            kind: 'attachment',
            conversationId,
            messageId: message.id,
            partId: part.id,
          })
        else if (part.type === 'generated-image')
          this.images.set(imageId('g', message.id, part.id), {
            kind: 'generated',
            conversationId,
            messageId: message.id,
            partId: part.id,
          })
      }
    }
    const projected = projectChatMessages(messages, [], (part) => {
      const message = owner.get(part)
      if (!message || (part.state.status !== 'completed' && part.state.status !== 'running')) return []
      return toolOutputImages(part.state.output)
        .slice(0, 8)
        .flatMap((image): FleetImageRef[] => {
          if (!/^image\/(png|jpeg|webp|gif)$/.test(image.mediaType)) return []
          const id =
            't-' +
            createHash('sha256')
              .update(conversationId + '\0' + image.id)
              .digest('base64url')
              .slice(0, 32)
          this.images.set(id, {
            kind: 'tool',
            conversationId,
            messageId: message.id,
            toolPartId: part.id,
            imageId: image.id,
          })
          return [
            {
              id,
              mediaType: image.mediaType as FleetImageRef['mediaType'],
              byteSize: image.byteSize ?? null,
              name: image.name ?? null,
            },
          ]
        })
    })
    // A message the agent of another conversation sent shows as the person's, named after where it came from.
    const peers = new Map(
      messages.flatMap((message) =>
        message.role === 'user' && message.source === 'conversation-message' && message.peer
          ? [[message.id, message.peer] as const]
          : []
      )
    )
    // A message the bot that holds the conversation sent shows as the person's, named after the bot.
    const botSenders = new Map(
      messages.flatMap((message) =>
        message.role === 'user' && message.botName ? [[message.id, message.botName] as const] : []
      )
    )
    const items: MobileChatItem[] = projected.map((item) => {
      const messageId = item.kind === 'user' ? item.id.slice(0, item.id.lastIndexOf(':')) : ''
      const peer = item.kind === 'user' ? peers.get(messageId) : undefined
      if (item.kind === 'user' && peer)
        return {
          ...item,
          fromConversation: {
            conversationId: peer.fromConversationId,
            name: peer.fromConversationName.slice(0, 400),
            purpose: peer.kind,
          },
        }
      const botName = item.kind === 'user' ? botSenders.get(messageId) : undefined
      if (item.kind === 'user' && botName) return { ...item, sentByBot: { name: botName.slice(0, 400) } }
      return this.dispatchItem(item, messages) ?? item
    })
    // How a turn ended when it did not end well: the desktop shows it under the answer, and so does the phone.
    for (const message of messages) {
      if (message.role !== 'assistant' || message.internal) continue
      const code = message.error ? 'turn_failed' : message.finishReason === 'aborted' ? 'turn_cancelled' : null
      if (code)
        items.push({
          kind: 'system',
          id: `${message.id}:end`,
          at: new Date(tailTimes.get(message.id) ?? message.createdAt).toISOString(),
          code,
          text: message.error ? message.error.slice(0, 500) : null,
          durationMs: message.responseDurationMs ?? null,
        })
    }
    return items.sort(compareFleetTranscriptItems)
  }

  /** A `start_conversations` call as the card of the conversations it started. */
  private dispatchItem(item: FleetTranscriptItem, messages: ChatMessage[]): MobileDispatchItem | null {
    if (item.kind !== 'tool' || item.name !== 'start_conversations') return null
    const at = item.id.lastIndexOf(':')
    const message = messages.find((entry) => entry.id === item.id.slice(0, at))
    const part = message?.parts[Number(item.id.slice(at + 1))]
    const output =
      part?.type === 'tool' && part.state.status === 'completed'
        ? toolOutputText(part.state.output)
        : (item.output ?? '')
    const result = parseConversationDispatchBatchResult(output.slice(0, FLEET_TOOL_OUTPUT_MAX * 20))
    return {
      kind: 'dispatch',
      id: item.id,
      at: item.at,
      state: item.state === 'running' ? 'running' : item.state === 'done' && result ? 'done' : 'error',
      conversations: (result?.items ?? []).slice(0, 50).map((entry) => ({
        conversationId: entry.conversationId ?? null,
        title: entry.conversationName ?? entry.title,
        status: entry.status,
        workspaceName: null,
        error: entry.error ? entry.error.slice(0, 1000) : null,
      })),
    }
  }

  private addPermission(open: OpenConversation, request: ChatPermissionRequest): void {
    open.permissions.set(request.id, {
      kind: 'permission',
      id: 'perm:' + request.id,
      at: new Date(this.now()).toISOString(),
      requestId: request.id,
      title: request.title,
      detail: permissionExtraResources(request).join(', ') || null,
      tool: permissionTool(request, open.messages),
      state: 'pending',
      resolvedAt: null,
    })
  }

  private items(open: OpenConversation): MobileChatItem[] {
    const permissions = [...open.permissions.values()].sort(compareFleetTranscriptItems)
    const items = [...this.project(open.id, open.messages, open.order), ...permissions]
    return [...items, ...this.decisionItems(open, items)]
  }

  /**
   * Pinned decisions as the question cards every phone already answers. One that waits stays below the newest message,
   * as it stays above the composer on a computer; once settled it keeps the place where that happened.
   */
  private decisionItems(open: OpenConversation, items: readonly MobileChatItem[]): MobileChatItem[] {
    if (!open.decisions.size) return []
    const t = tFor(getLocale(), 'prompts')
    let newest = 0
    for (const item of items) newest = Math.max(newest, Date.parse(item.at) || 0)
    return [...open.decisions.values()].map((decision, index): MobileChatItem => {
      const question = maestroDecisionQuestion(decision)
      const waiting = decision.state === 'open'
      const answer =
        decision.answer?.kind === 'delegate'
          ? t('maestroDecision.delegate')
          : decision.answer
            ? describeMaestroDecisionAnswer(decision.answer)
            : decision.state === 'resolved'
              ? decision.note
              : null
      return {
        kind: 'question',
        id: 'decision:' + decision.id,
        at: iso(waiting ? Math.max(newest, decision.createdAt) + 1 + index : decision.updatedAt),
        toolCallId: maestroDecisionCallId(decision),
        questions: fleetQuestions([
          {
            ...question,
            question: decision.reason ? `${decision.question}\n\n${decision.reason}` : decision.question,
            options: question.options.map((option) =>
              option.label === decision.recommended
                ? {
                    ...option,
                    description: [t('maestroDecision.recommended'), option.description].filter(Boolean).join('. '),
                  }
                : option
            ),
          },
        ]),
        state: waiting ? 'pending' : answer ? 'answered' : 'dismissed',
        answers: !waiting && answer ? [[answer]] : null,
      }
    })
  }

  private runtime(open: OpenConversation): MobileRuntime {
    let context: MobileRuntime['context'] = null
    const messages = withBackstageTail(open.messages, open.backstageTail)
    for (let index = messages.length - 1; index >= 0 && !context; index--) {
      const snapshot = messages[index].contextSnapshot
      if (snapshot)
        context = {
          usedTokens: Math.max(0, Math.round(snapshot.usedTokens)),
          windowTokens:
            snapshot.modelContextWindow && snapshot.modelContextWindow > 0
              ? Math.round(snapshot.modelContextWindow)
              : null,
          quality: snapshot.quality,
        }
    }
    return { streaming: open.streaming, compacting: open.compacting, plan: open.plan, context, queue: open.queue }
  }

  // ---- What the host pushes ----

  private internal(channel: string, payload: unknown): void {
    if (this.disposed) return
    if (channel.startsWith('chat:delta:'))
      return this.delta(channel.slice('chat:delta:'.length), payload as ChatStreamEvent)
    if (channel.startsWith('chat:permission:'))
      return this.permission(channel.slice('chat:permission:'.length), payload as ChatPermissionEvent)
    if (channel.startsWith('chat:queue:')) {
      const open = this.open.get(channel.slice('chat:queue:'.length))
      if (!open) return
      open.queue = mobileQueue(payload as ChatQueuedMessage[])
      return this.schedule(open)
    }
    if (channel === 'conversation:attention') {
      const value = payload as { conversationId?: unknown; attention?: unknown } | null
      // A conversation open on the phone is on its screen: what it asks for is already seen.
      if (value?.attention === true && typeof value.conversationId === 'string' && this.open.has(value.conversationId))
        this.clearAttention(value.conversationId)
      return
    }
    if (channel === 'agent:status') {
      const value = payload as { agentId?: unknown; status?: unknown } | null
      if (typeof value?.agentId === 'string' && STATUSES.has(value.status as ConversationStatus)) {
        this.emit('status', { conversationId: value.agentId, status: value.status as ConversationStatus })
        // Routine runs do not emit `conversation:attention`, so if the phone already has the run open when its
        // turn ends, still clear any in-memory routine notice on the host.
        if ((value.status === 'ready' || value.status === 'error') && this.open.has(value.agentId))
          this.clearAttention(value.agentId)
      }
      return
    }
    if (
      channel === 'workspace:changed' ||
      channel === 'conversation:open' ||
      channel === 'conversation-dispatch:changed'
    )
      return this.listsChanged()
    if (channel === 'maestro:decisions-changed') {
      const value = payload as { conversationId?: unknown } | null
      const open = typeof value?.conversationId === 'string' ? this.open.get(value.conversationId) : undefined
      if (open) void this.loadDecisions(open).then(() => this.open.get(open.id) === open && this.schedule(open))
      return
    }
    if (channel === 'plan:received' || channel === 'plan:cleared') {
      const value = payload as (HostPlan & { agentId?: string }) | null
      const open = value?.agentId ? this.open.get(value.agentId) : undefined
      if (!open) return
      open.plan = channel === 'plan:received' ? mobilePlan(value) : null
      return this.schedule(open)
    }
    for (const prefix of ['chat:settings:', 'chat:mode:'])
      if (channel.startsWith(prefix)) return this.emit('setup', { conversationId: channel.slice(prefix.length) })
  }

  private delta(id: string, event: ChatStreamEvent): void {
    const open = this.open.get(id)
    if (!open || !event || typeof event !== 'object') return
    if (event.kind === 'message-start') open.streaming = true
    if (event.kind === 'finish' || event.kind === 'aborted' || event.kind === 'error') open.streaming = false
    if (event.kind === 'compaction-progress')
      open.compacting = event.progress.status === 'running' || event.progress.status === 'retrying'
    if (event.kind === 'compaction-finished') open.compacting = false
    try {
      // A backstage turn of a Maestro keeps the conversation busy, and its message stays out of it. What follows names
      // a message that is not here, which changes nothing.
      open.backstageTail = followBackstageTail(open.backstageTail, event, open.id)
      if (!(event.kind === 'message-start' && event.space === 'backstage'))
        open.messages = applyChatEvent(open.messages, event)
    } catch (error) {
      this.deps.log('warn', `Mobile mirror could not apply ${event.kind}: ${(error as Error).message}`)
    }
    // A turn's start and end can bring messages the stream does not carry (another computer's, the admitted input).
    if (STRUCTURAL.has(event.kind)) this.refetch(open)
    this.schedule(open)
  }

  private permission(id: string, event: ChatPermissionEvent): void {
    const open = this.open.get(id)
    if (!open || !event) return
    if (event.kind === 'request') this.addPermission(open, event.request)
    else {
      const item = open.permissions.get(event.requestId)
      if (item?.kind === 'permission')
        open.permissions.set(event.requestId, {
          ...item,
          state: event.decision === 'allow' ? 'approved' : 'denied',
          resolvedAt: new Date(this.now()).toISOString(),
        })
    }
    this.schedule(open)
  }

  private refetch(open: OpenConversation): void {
    if (open.refetchTimer) return
    open.refetchTimer = setTimeout(async () => {
      open.refetchTimer = null
      if (this.open.get(open.id) !== open) return
      try {
        const [page, runtime] = await Promise.all([
          this.conversationPage(open.id),
          this.call('chat:runtime', open.id) as Promise<ChatRuntimeState>,
        ])
        if (this.open.get(open.id) !== open) return
        open.messages = mergePendingChatQuestions(page?.messages ?? [], open.id, runtime?.pendingQuestions ?? [])
        if (page?.backstageTail?.id !== open.backstageTail?.id) open.backstageTail = page?.backstageTail ?? null
        open.streaming = runtime?.streaming === true
        open.compacting = runtime?.compacting === true
        open.queue = mobileQueue(runtime?.queuedMessages)
        this.schedule(open)
      } catch (error) {
        this.deps.log('warn', `Mobile mirror could not reload ${open.id}: ${(error as Error).message}`)
      }
    }, this.flushMs * 2)
  }

  private schedule(open: OpenConversation): void {
    open.dirty = true
    if (open.flushTimer) return
    open.flushTimer = setTimeout(() => {
      open.flushTimer = null
      this.flush(open)
    }, this.flushMs)
  }

  private flush(open: OpenConversation): void {
    if (!open.dirty || this.open.get(open.id) !== open) return
    open.dirty = false
    const items = this.items(open)
    const changed: MobileChatItem[] = []
    for (const item of items) {
      const json = JSON.stringify(item)
      if (open.sent.get(item.id) === json) continue
      open.sent.set(item.id, json)
      changed.push(item)
    }
    const present = new Set(items.map((item) => item.id))
    const kept = new Set(open.messages.map((message) => message.id))
    // An item of a message still shown disappeared (an answer withdrawn after an error): the phone reloads.
    const vanished = [...open.sent.keys()].some(
      (itemId) =>
        !present.has(itemId) && !itemId.startsWith('perm:') && kept.has(itemId.slice(0, itemId.lastIndexOf(':')))
    )
    if (vanished) {
      open.sent = new Map(items.map((item) => [item.id, JSON.stringify(item)]))
      this.emit('reset', { conversationId: open.id })
    } else if (changed.length) this.emit('items', { conversationId: open.id, items: changed })
    const runtime = this.runtime(open)
    const runtimeJson = JSON.stringify(runtime)
    if (runtimeJson !== open.lastRuntime) {
      open.lastRuntime = runtimeJson
      this.emit('runtime', { conversationId: open.id, runtime })
    }
  }
}

/** Start of the send error for a message a plugin's UserPromptSubmit hook blocked; the reason follows. */
const BLOCKED_BY_HOOK = 'blocked-by-hook: '

/**
 * The MCP servers a phone can switch in one conversation: a plugin's only where the plugin serves it, and each account
 * of a server with several signed-in accounts as an entry of its own (`<serverId>#<accountId>`) while the server is on.
 */
export function mobileMcpList(
  servers: NonNullable<ChatConfig['mcpServers']>,
  tools: ChatConvTools | null,
  disabled: ReadonlySet<string>
): MobileChatSetup['mcp'] {
  const serving = tools?.pluginMcpServers ? new Set(tools.pluginMcpServers) : null
  return servers
    .filter((server) => server.enabled && !server.unavailable && (!server.plugin || !serving || serving.has(server.id)))
    .flatMap((server) => {
      const enabled = !disabled.has(server.id)
      const accounts = enabled ? tools?.mcpAccounts?.find((item) => item.serverId === server.id)?.accounts : undefined
      return [
        { id: server.id, name: server.name, enabled },
        ...(accounts ?? []).map((account) => ({
          id: `${server.id}#${account.id}`,
          name: `${server.name} · ${account.label}`,
          enabled: account.enabled,
        })),
      ]
    })
}

/** A phone's attachment as `chat:send` admits it: text inline, images and PDFs as bytes. */
function chatAttachment(attachment: MobileAttachment): ChatAttachmentInput {
  const bytes = Buffer.from(attachment.dataBase64, 'base64')
  if (attachment.kind === 'text')
    return { name: attachment.name, mediaType: 'text/plain', kind: 'text', data: bytes.toString('utf8') }
  return {
    name: attachment.name,
    mediaType: attachment.kind === 'pdf' ? 'application/pdf' : attachment.mediaType,
    kind: attachment.kind,
    bytes: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength),
  }
}
