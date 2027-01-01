import {
  compareFleetTranscriptItems,
  deriveBotId,
  FLEET_ATTENTION_FEATURE,
  FLEET_DEVICES_FEATURE,
  FLEET_PHONES_FEATURE,
  FLEET_ENVIRONMENTS_FEATURE,
  FLEET_FILE_LIMITS,
  FLEET_FILE_SETTINGS_DEFAULT,
  FLEET_FILES_FEATURE,
  FLEET_FILES_MANAGE_FEATURE,
  FLEET_GATEWAY_ROUTES,
  FLEET_PHONE_SCREENS_FEATURE,
  FLEET_PEER_CONVERSATIONS_FEATURE,
  FLEET_QUEUE_MANAGE_FEATURE,
  FLEET_ROUTINE_CONVERSATIONS_FEATURE,
  FLEET_TRANSCRIPT_REASONING_FEATURE,
  fleetAttentionKey,
  fleetFileQuotaBytes,
  summarizeText,
  type FleetAttentionEntry,
  type FleetAttentionSeenRequest,
  type FleetAttentionUpdatedEvent,
  type FleetBot,
  type FleetCreateBotRequest,
  type FleetDevice,
  type FleetFileSettings,
  type FleetFilesDeleteRequest,
  type FleetFilesUsage,
  type FleetGatewayEvent,
  type FleetInboxItem,
  type FleetInteractionResolution,
  type FleetPatchBotRequest,
  type FleetPatchQueuedMessageRequest,
  type FleetPublishedFile,
  type FleetSendMessageRequest,
  type FleetTakeoverReleaseRequest,
  type FleetTakeoverState,
  type FleetTranscriptItem,
} from '@maestrly/bot-fleet-protocol'
import { botRequestKind, isWaitingKind, type InboxLedger } from '@maestrly/bot-fleet-protocol/inbox'
import { GatewayError, type CallOptions, type GatewayClient, type RouteKey } from '../gateway/client'
import { joinAvailability } from '../fleet/create-bot'
import { botRecord } from '../fleet/factories'
import type { EventHandlers, FleetSource } from '../fleet/source'
import type { PairedServer } from '../servers/registry'
import { DEMO_FILES_BOT, demoFilesWorld } from './demo-files'
import { createDemoLanes, DEMO_LANES_BOT, demoLaneWorld } from './demo-lanes'
import { demoScreens } from './demo-screen'
import { DEMO_OPTIONS, DEMO_SCRIPTS, demoWorld, pixelAnswered, REPLY_SCRIPT, type AskSpec, type Step } from './fixtures'

export const DEMO_FEATURES = [
  FLEET_FILES_FEATURE,
  FLEET_ENVIRONMENTS_FEATURE,
  FLEET_TRANSCRIPT_REASONING_FEATURE,
  FLEET_PHONES_FEATURE,
  FLEET_DEVICES_FEATURE,
  FLEET_ROUTINE_CONVERSATIONS_FEATURE,
  FLEET_PEER_CONVERSATIONS_FEATURE,
  FLEET_FILES_MANAGE_FEATURE,
  FLEET_PHONE_SCREENS_FEATURE,
  FLEET_ATTENTION_FEATURE,
  FLEET_QUEUE_MANAGE_FEATURE,
]

/** The demo server as a paired server: it never leaves the phone. */
export const DEMO_SERVER: PairedServer = {
  id: 'demo',
  origin: 'https://demo.maestrly.invalid',
  name: 'demo',
  deviceName: 'Phone',
  features: DEMO_FEATURES,
  pairedAt: '2026-10-12T12:00:00.000Z',
}

/** One already-read demo item seeded into a fresh ledger so the notifications center shows all three groups immediately. */
export function demoInitialReadEntries(now: number): InboxLedger<string> {
  const minute = 60_000
  const key = `${DEMO_SERVER.id}|${fleetAttentionKey.chat('company', 'k-roles')}`
  return {
    [key]: {
      kind: 'finished',
      at: now - 35 * minute,
      readAt: now - 25 * minute,
      dismissedAt: null,
      view: {
        source: 'chat',
        title: 'Read-only role for auditors',
        summary: null,
        place: { key: `${DEMO_SERVER.id}/company`, label: `${DEMO_SERVER.name} · Company` },
        target: { kind: 'conversation', conversationId: 'k-roles' },
      },
    },
  }
}

const PLACEHOLDER_IMAGE =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mN89+7dfwAJYAPdTr4y2gAAAABJRU5ErkJggg=='

type Pending = { botId: string; spec: AskSpec }

/**
 * A bot server that lives in memory, with the prototype's bots and scripted replies. It answers the same routes and
 * sends the same events as a gateway, so every screen can be used without one: in development, in the web preview
 * (whose browser requests the gateway would refuse for their Origin header), and later for App Store review.
 */
export function createDemoSource(options: { stepMs?: number; autoplay?: boolean } = {}): FleetSource {
  const scale = (options.stepMs ?? 1000) / 1000
  const world = demoWorld(Date.now())
  const order = world.bots.map((bot) => bot.id)
  // Made-up devices paired with the demo server; this phone is the one it knows as `DEMO_SERVER.id`.
  let devices: FleetDevice[] = [
    {
      id: 'demo-mac',
      name: 'MacBook Pro',
      kind: 'computer',
      platform: 'macos',
      pairedAt: '2026-09-02T14:10:00.000Z',
      lastSeenAt: new Date(Date.now() - 4 * 60_000).toISOString(),
      current: false,
      notifications: false,
    },
    {
      id: DEMO_SERVER.id,
      name: 'Phone',
      kind: 'phone',
      platform: 'ios',
      pairedAt: '2026-10-12T12:00:00.000Z',
      lastSeenAt: new Date().toISOString(),
      current: true,
      notifications: true,
    },
    {
      id: 'demo-pixel',
      name: 'Pixel 9',
      kind: 'phone',
      platform: 'android',
      pairedAt: '2026-09-20T09:30:00.000Z',
      lastSeenAt: '2026-10-01T18:45:00.000Z',
      current: false,
      notifications: true,
    },
  ]
  // Atlas keeps its routine runs and its conversations with other bots apart, as current bots do.
  const laneWorld = demoLaneWorld(Date.now())
  for (const bot of world.bots)
    if (bot.id === DEMO_LANES_BOT)
      bot.capabilities = [...bot.capabilities, FLEET_ROUTINE_CONVERSATIONS_FEATURE, FLEET_PEER_CONVERSATIONS_FEATURE]
  world.transcripts[DEMO_LANES_BOT] = [...laneWorld.conversation, ...world.transcripts[DEMO_LANES_BOT]].sort(
    compareFleetTranscriptItems
  )
  const bots = new Map(world.bots.map((bot) => [bot.id, bot]))
  const transcripts = world.transcripts
  const routines = world.routines
  const listeners = new Set<EventHandlers>()
  const pending = new Map<string, Pending>()
  const receipts = new Map<string, { hash: string; receipt: { inputId: string; itemId: string; queued: boolean } }>()
  const createdBots = new Map<string, string>()
  const runs = new Map<string, number>()
  const queue = new Map<string, string[]>()
  let inbox: FleetInboxItem[] = []
  let seq = 0
  let clock = Date.now()
  let autoplayed = false

  const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms * scale))
  const stamp = () => {
    clock = Math.max(clock + 1, Date.now())
    return new Date(clock).toISOString()
  }
  const nextId = (botId: string) => `${botId}-x${++seq}`
  const emit = (event: FleetGatewayEvent) => {
    for (const listener of listeners) listener.onEvent(event)
  }
  const emitAttention = (event: FleetAttentionUpdatedEvent) => {
    for (const listener of listeners) listener.onAttention?.(event)
  }
  const attentionEntries = new Map<string, FleetAttentionEntry>()
  const requestAttentionEntry = (item: FleetInboxItem): FleetAttentionEntry => {
    const bot = bots.get(item.botId)
    return {
      key: fleetAttentionKey.request(item.botId, item.interaction.id),
      source: 'request',
      kind: botRequestKind(item),
      at: item.interaction.at,
      title: bot?.name ?? item.botId,
      environmentId: bot?.environmentId ?? null,
      botId: item.botId,
      requestId: item.interaction.id,
      ...(item.interaction.runId ? { runId: item.interaction.runId } : {}),
    }
  }
  const syncRequestAttention = (items: FleetInboxItem[], broadcast: boolean) => {
    const nextRequestKeys = new Set<string>()
    const upsertEntries: FleetAttentionEntry[] = []
    for (const item of items) {
      const entry = requestAttentionEntry(item)
      nextRequestKeys.add(entry.key)
      const previous = attentionEntries.get(entry.key)
      if (!previous || previous.at !== entry.at || previous.kind !== entry.kind) {
        attentionEntries.set(entry.key, entry)
        upsertEntries.push(entry)
      }
    }
    const removedKeys: string[] = []
    for (const [key, entry] of attentionEntries) {
      if (entry.source === 'request' && !nextRequestKeys.has(key)) {
        attentionEntries.delete(key)
        removedKeys.push(key)
      }
    }
    if (broadcast && (upsertEntries.length > 0 || removedKeys.length > 0)) {
      emitAttention({ type: 'attention.updated', upsert: upsertEntries, remove: removedKeys })
    }
  }
  const requireBot = (id: string): FleetBot => {
    const bot = bots.get(id)
    if (!bot) throw new GatewayError('NOT_FOUND', 404, 'Bot not found')
    return bot
  }
  const updateBot = (id: string, patch: Partial<FleetBot>): FleetBot => {
    const at = stamp()
    const next = { ...requireBot(id), ...patch, updatedAt: at }
    bots.set(id, next)
    emit({ type: 'bot.updated', at, bot: next })
    return next
  }
  const upsert = (botId: string, item: FleetTranscriptItem) => {
    const list = transcripts[botId]
    const at = list.findIndex((existing) => existing.id === item.id)
    if (at < 0) list.push(item)
    else list[at] = item
    list.sort(compareFleetTranscriptItems)
    emit({ type: 'transcript.upsert', at: stamp(), botId, item })
  }
  const system = (botId: string, code: Extract<FleetTranscriptItem, { kind: 'system' }>['code']) =>
    upsert(botId, { id: nextId(botId), at: stamp(), kind: 'system', code, text: null, durationMs: null })
  const setInbox = (items: FleetInboxItem[]) => {
    inbox = items
    emit({ type: 'inbox.updated', at: stamp(), items })
    syncRequestAttention(items, true)
  }
  // The files the bots shared: Pixel's fill its space, the others have none yet.
  const fileWorld = demoFilesWorld(Date.now())
  const files = new Map<string, FleetPublishedFile[]>([[DEMO_FILES_BOT, fileWorld.pixel]])
  const removedFiles = new Map<string, Array<{ id: string; removedAt: string }>>()
  const fileSettings = new Map<string, FleetFileSettings>()
  // When each bot last shared or deleted a file or had its space changed, as a bot reports it; null before any.
  const filesChangedAt = new Map<string, string>(
    [...files].map(([botId, list]) => [
      botId,
      list
        .map((item) => item.sharedAt)
        .sort()
        .at(-1) ?? stamp(),
    ])
  )
  const filesUsage = (botId: string): FleetFilesUsage => {
    const list = files.get(botId) ?? []
    const settings = fileSettings.get(botId) ?? FLEET_FILE_SETTINGS_DEFAULT
    return {
      usedBytes: list.reduce((sum, item) => sum + item.byteSize, 0),
      count: list.length,
      quotaBytes: fleetFileQuotaBytes(settings.quotaGb),
      countMax: FLEET_FILE_LIMITS.publishedCountMax,
      deleteWithConversations: settings.deleteWithConversations,
      retentionDays: settings.retentionDays ?? null,
      updatedAt: filesChangedAt.get(botId) ?? null,
    }
  }
  for (const bot of bots.values()) bot.sharedFiles = filesUsage(bot.id)

  // Atlas's routine runs and conversations with other bots, apart from its own conversation.
  const lanes = createDemoLanes(laneWorld, { emit, stamp, nextId, sleep, requireBot, updateBot })

  // The prototype's two waiting bots start with their requests open.
  for (const item of [...transcripts.atlas, ...transcripts.pixel]) {
    if (item.kind === 'permission' && item.state === 'pending') {
      pending.set(item.requestId, {
        botId: 'atlas',
        spec: {
          kind: 'permission',
          title: item.title,
          detail: item.detail,
          tool: { name: 'bash', target: item.tool?.target ?? '' },
          next: { allow: 'atlasDeploy', deny: 'atlasDenied' },
        },
      })
      inbox.push({
        botId: 'atlas',
        interaction: {
          kind: 'permission',
          id: item.requestId,
          at: item.at,
          title: item.title,
          detail: item.detail,
          tool: item.tool,
          itemId: item.id,
        },
      })
    }
    if (item.kind === 'question' && item.state === 'pending') {
      pending.set(item.toolCallId, {
        botId: 'pixel',
        spec: { kind: 'question', questions: item.questions, next: pixelAnswered },
      })
      inbox.push({
        botId: 'pixel',
        interaction: { kind: 'question', id: item.toolCallId, at: item.at, questions: item.questions, itemId: item.id },
      })
    }
  }

  // Seed initial attention entries covering waiting (approval, question, plan) and unread news (finished, error)
  // across all four demo environments (studio, research, personal, company).
  syncRequestAttention(inbox, false)
  const minutesAgo = (minutes: number) => new Date(clock - minutes * 60_000).toISOString()
  for (const entry of [
    {
      key: fleetAttentionKey.chat('personal', 'c-push'),
      source: 'chat',
      kind: 'plan',
      at: minutesAgo(6),
      title: 'Expo push sender interface',
      environmentId: 'personal',
      conversationId: 'c-push',
    },
    {
      key: fleetAttentionKey.bot('atlas'),
      source: 'bot',
      kind: 'finished',
      at: minutesAgo(8),
      title: 'Atlas',
      environmentId: 'studio',
      botId: 'atlas',
      threadId: 'thread-pixel',
    },
    {
      key: fleetAttentionKey.chat('company', 'k-invoices'),
      source: 'chat',
      kind: 'error',
      at: minutesAgo(12),
      title: 'Invoice export timeouts',
      environmentId: 'company',
      conversationId: 'k-invoices',
    },
    {
      key: fleetAttentionKey.chat('personal', 'c-flaky'),
      source: 'chat',
      kind: 'finished',
      at: minutesAgo(18),
      title: 'Fix flaky gateway reconnect test',
      environmentId: 'personal',
      conversationId: 'c-flaky',
    },
    {
      key: fleetAttentionKey.bot('ledger'),
      source: 'bot',
      kind: 'finished',
      at: minutesAgo(30),
      title: 'Ledger',
      environmentId: 'research',
      botId: 'ledger',
    },
  ] satisfies FleetAttentionEntry[]) {
    attentionEntries.set(entry.key, entry)
  }

  const isRunning = (botId: string) => bots.get(botId)?.status === 'working'
  const busy = (botId: string) => ['working', 'waiting', 'paused'].includes(requireBot(botId).status)

  function finish(botId: string, summary: string | null) {
    updateBot(botId, {
      status: 'idle',
      pendingCount: 0,
      activity: { kind: 'idle', lastTurnSummary: summary, lastTurnAt: stamp() },
    })
    drain(botId)
  }

  /** The next queued message reaches the bot once it is free: it moves to the end of the conversation. */
  function drain(botId: string) {
    const waiting = queue.get(botId) ?? []
    const next = waiting.shift()
    if (!next || busy(botId)) {
      if (next) waiting.unshift(next)
      return
    }
    const item = transcripts[botId].find((existing) => existing.id === next)
    if (item?.kind !== 'user') return
    upsert(botId, { ...item, at: stamp(), queued: false })
    void run(botId, DEMO_SCRIPTS[item.source === 'routine' ? 'routine' : (REPLY_SCRIPT[botId] ?? 'scoutReply')])
  }

  async function stream(botId: string, text: string, alive: () => boolean) {
    const item = { id: nextId(botId), at: stamp(), kind: 'assistant' as const, text: '', streaming: true }
    const words = text.match(/\s*\S+/g) ?? []
    for (let at = 0; at < words.length && alive(); at += 3) {
      item.text += words.slice(at, at + 3).join('')
      upsert(botId, { ...item })
      await sleep(45)
    }
    // A cancelled turn keeps only what it had said.
    upsert(botId, { ...item, text: alive() ? text : item.text, streaming: false })
  }

  function ask(botId: string, spec: AskSpec) {
    const id = nextId(botId)
    const itemId = nextId(botId)
    const at = stamp()
    pending.set(id, { botId, spec })
    if (spec.kind === 'permission') {
      upsert(botId, {
        id: itemId,
        at,
        kind: 'permission',
        requestId: id,
        title: spec.title,
        detail: spec.detail,
        tool: spec.tool,
        state: 'pending',
        resolvedAt: null,
      })
      setInbox([
        ...inbox,
        {
          botId,
          interaction: { kind: 'permission', id, at, title: spec.title, detail: spec.detail, tool: spec.tool, itemId },
        },
      ])
      updateBot(botId, { status: 'waiting', pendingCount: 1, activity: { kind: 'permission', title: spec.title } })
    } else if (spec.kind === 'question') {
      upsert(botId, {
        id: itemId,
        at,
        kind: 'question',
        toolCallId: id,
        questions: spec.questions,
        state: 'pending',
        answers: null,
      })
      setInbox([...inbox, { botId, interaction: { kind: 'question', id, at, questions: spec.questions, itemId } }])
      updateBot(botId, { status: 'waiting', pendingCount: 1, activity: { kind: 'question' } })
    } else {
      upsert(botId, {
        id: itemId,
        at,
        kind: 'help',
        helpId: id,
        reason: spec.reason,
        state: 'pending',
        resolvedAt: null,
        note: null,
      })
      setInbox([...inbox, { botId, interaction: { kind: 'help', id, at, reason: spec.reason, itemId } }])
      updateBot(botId, { status: 'waiting', pendingCount: 1, activity: { kind: 'help', reason: spec.reason } })
    }
  }

  async function run(botId: string, steps: Step[]) {
    const token = (runs.get(botId) ?? 0) + 1
    runs.set(botId, token)
    const alive = () => runs.get(botId) === token
    let summary: string | null = null
    let said = ''
    updateBot(botId, { status: 'working', activity: { kind: 'thinking' } })
    for (const step of steps) {
      if (!alive()) return
      if ('think' in step) {
        updateBot(botId, { activity: { kind: 'thinking' } })
        await sleep(step.think)
      } else if ('complete' in step) {
        const tool = [...transcripts[botId]].reverse().find((item) => item.kind === 'tool' && item.state === 'running')
        if (tool?.kind !== 'tool') continue
        updateBot(botId, { activity: { kind: 'tool', tool: tool.name, target: tool.target } })
        await sleep(step.ms ?? 1000)
        if (!alive()) return
        upsert(botId, { ...tool, state: step.fail ? 'error' : 'done', output: step.complete.output })
      } else if ('tool' in step) {
        const tool = {
          id: nextId(botId),
          at: stamp(),
          kind: 'tool' as const,
          name: step.tool.name,
          target: step.tool.target,
          state: 'running' as const,
          output: null,
          images: [],
        }
        upsert(botId, tool)
        updateBot(botId, { activity: { kind: 'tool', tool: tool.name, target: tool.target } })
        await sleep(step.ms ?? 1200)
        if (!alive()) return
        upsert(botId, { ...tool, state: step.fail ? 'error' : 'done', output: step.tool.output ?? null })
      } else if ('todos' in step) {
        const list = transcripts[botId]
        const lastUser = list.map((item) => item.kind === 'user' && !item.queued).lastIndexOf(true)
        const existing = list.slice(lastUser + 1).find((item) => item.kind === 'tool' && item.name === 'todo_write')
        const base = existing?.kind === 'tool' ? existing : null
        upsert(botId, {
          ...(base ?? {
            id: nextId(botId),
            at: stamp(),
            kind: 'tool' as const,
            name: 'todo_write',
            target: null,
            state: 'done' as const,
            output: null,
            images: [],
          }),
          todos: step.todos,
        })
      } else if ('say' in step) {
        await stream(botId, step.say, alive)
        said = step.say
      } else if ('summary' in step) {
        summary = step.summary
      } else if ('ask' in step) {
        ask(botId, step.ask)
        return
      }
    }
    if (alive()) finish(botId, summary ?? (said ? summarizeText(said.replace(/[*`]/g, ''), 120) : null))
  }

  function cancel(botId: string, code: 'turn_cancelled' | null) {
    runs.set(botId, (runs.get(botId) ?? 0) + 1)
    for (const item of transcripts[botId]) {
      if (item.kind === 'tool' && item.state === 'running') upsert(botId, { ...item, state: 'interrupted' })
      if (item.kind === 'assistant' && item.streaming) upsert(botId, { ...item, streaming: false })
    }
    if (code) system(botId, code)
  }

  function resolve(botId: string, interactionId: string, resolution: FleetInteractionResolution) {
    const request = pending.get(interactionId)
    const open = inbox.find((item) => item.botId === botId && item.interaction.id === interactionId)
    if (!request || !open) throw new GatewayError('NOT_FOUND', 404, 'Request not found')
    pending.delete(interactionId)
    const item = transcripts[botId].find((existing) => existing.id === open.interaction.itemId)
    const resolvedAt = stamp()
    let next: Step[] = DEMO_SCRIPTS.scoutReply
    if (item?.kind === 'permission' && request.spec.kind === 'permission' && resolution.kind === 'permission') {
      const allowed = resolution.reply !== 'reject'
      upsert(botId, { ...item, state: allowed ? 'approved' : 'denied', resolvedAt })
      next = DEMO_SCRIPTS[allowed ? request.spec.next.allow : request.spec.next.deny]
    } else if (item?.kind === 'question' && request.spec.kind === 'question') {
      if (resolution.kind === 'question') {
        upsert(botId, { ...item, state: 'answered', answers: resolution.answers })
        next = request.spec.next(resolution.answers.flat().join(', '))
      } else {
        upsert(botId, { ...item, state: 'dismissed' })
        next = DEMO_SCRIPTS.questionDismissed
      }
    } else if (item?.kind === 'help' && request.spec.kind === 'help' && resolution.kind === 'help') {
      upsert(botId, { ...item, state: 'resolved', resolvedAt, note: resolution.note })
      next = DEMO_SCRIPTS[request.spec.next]
    }
    setInbox(inbox.filter((entry) => entry !== open))
    void run(botId, next)
  }

  // The bots' screens: Juno waits on the staging admin's sign-in once it asks for help.
  const screens = demoScreens({
    controls: (botId) => {
      const takeover = bots.get(botId)?.takeover
      return takeover?.state === 'human' && takeover.deviceId === DEMO_SERVER.id
    },
    signedOut: (botId) => botId === 'juno',
    scale,
  })
  /** What a bot was doing when this phone took its screen, which it goes back to when given the screen back. */
  const held = new Map<string, Pick<FleetBot, 'status' | 'activity'>>()
  const noTakeover: FleetTakeoverState = { state: 'none', deviceId: null, deviceName: null, since: null }

  function takeover(botId: string): FleetTakeoverState {
    const bot = requireBot(botId)
    if (bot.lifecycle !== 'running') throw new GatewayError('BOT_NOT_RUNNING', 409, 'Bot not running')
    if (bot.takeover.state !== 'none') {
      if (bot.takeover.deviceId !== DEMO_SERVER.id)
        throw new GatewayError('CONFLICT', 409, 'Bot controlled by another device')
      return bot.takeover
    }
    held.set(botId, { status: bot.status, activity: bot.activity })
    const human: FleetTakeoverState = {
      state: 'human',
      deviceId: DEMO_SERVER.id,
      deviceName: DEMO_SERVER.deviceName,
      since: stamp(),
    }
    updateBot(botId, { takeover: human, status: 'human' })
    return human
  }

  /** As a bot does: the note answers the requests for help it waited on, and it carries on when asked to. */
  function release(botId: string, request: FleetTakeoverReleaseRequest): FleetTakeoverState {
    const bot = requireBot(botId)
    if (bot.takeover.state !== 'human' || bot.takeover.deviceId !== DEMO_SERVER.id)
      throw new GatewayError('CONFLICT', 409, 'Device does not hold this takeover')
    screens.released(botId)
    const durationMs = Math.max(0, Date.now() - Date.parse(bot.takeover.since ?? stamp()))
    upsert(botId, { id: nextId(botId), at: stamp(), kind: 'system', code: 'takeover', text: request.note, durationMs })
    const before = held.get(botId)
    held.delete(botId)
    updateBot(botId, { takeover: noTakeover, status: before?.status ?? 'idle', activity: before?.activity ?? null })
    const helps = inbox.filter((entry) => entry.botId === botId && entry.interaction.kind === 'help')
    let next: Step[] | null = null
    for (const open of helps) {
      const asked = pending.get(open.interaction.id)
      pending.delete(open.interaction.id)
      const item = transcripts[botId].find((existing) => existing.id === open.interaction.itemId)
      if (item?.kind === 'help') upsert(botId, { ...item, state: 'resolved', resolvedAt: stamp(), note: request.note })
      if (!next && asked?.spec.kind === 'help') next = DEMO_SCRIPTS[asked.spec.next]
    }
    if (helps.length) setInbox(inbox.filter((entry) => !helps.includes(entry)))
    if (next && request.continue) void run(botId, next)
    else if (helps.length) finish(botId, null)
    return noTakeover
  }

  function send(botId: string, body: FleetSendMessageRequest) {
    const bot = requireBot(botId)
    if (['offline', 'starting', 'setup'].includes(bot.status))
      throw new GatewayError('BOT_NOT_RUNNING', 409, 'Bot not running')
    const hash = JSON.stringify(body)
    const previous = receipts.get(body.idempotencyKey)
    if (previous) {
      if (previous.hash !== hash) throw new GatewayError('CONFLICT', 409, 'Idempotency key used with different request')
      return previous.receipt
    }
    const queued = busy(botId)
    const itemId = nextId(botId)
    const images = body.attachments
      .filter((attachment) => attachment.kind === 'image')
      .map((attachment, index) => ({
        id: `${itemId}-img${index}`,
        mediaType: attachment.mediaType as 'image/png',
        byteSize: null,
        name: attachment.name,
      }))
    const files = body.attachments
      .filter((attachment) => attachment.kind !== 'image')
      .map((attachment, index) => ({
        id: `${itemId}-file${index}`,
        name: attachment.name,
        mediaType: attachment.mediaType,
        byteSize: Math.floor((attachment.dataBase64.length * 3) / 4),
      }))
    const citation = body.citation ? lanes.citation(body.citation.runId) : null
    upsert(botId, {
      id: itemId,
      at: stamp(),
      kind: 'user',
      text: body.text,
      source: 'owner',
      queued,
      memories: [],
      images,
      ...(files.length ? { files } : {}),
      ...(citation ? { citation } : {}),
    })
    const receipt = { inputId: `in-${itemId}`, itemId, queued }
    receipts.set(body.idempotencyKey, { hash, receipt })
    if (queued) queue.set(botId, [...(queue.get(botId) ?? []), itemId])
    else void run(botId, DEMO_SCRIPTS[REPLY_SCRIPT[botId] ?? 'scoutReply'])
    return receipt
  }

  async function lifecycle(botId: string, action: 'start' | 'stop' | 'restart' | 'pause' | 'resume') {
    requireBot(botId)
    if (action === 'stop') {
      cancel(botId, null)
      return updateBot(botId, { lifecycle: 'stopped', status: 'offline', activity: null })
    }
    if (action === 'pause') {
      if (isRunning(botId)) cancel(botId, 'turn_cancelled')
      system(botId, 'paused')
      return updateBot(botId, { paused: true, status: 'paused' })
    }
    if (action === 'resume') {
      system(botId, 'resumed')
      const bot = updateBot(botId, { paused: false, status: 'idle' })
      drain(botId)
      return bot
    }
    if (action === 'restart') cancel(botId, null)
    const starting = updateBot(botId, { lifecycle: 'starting', status: 'starting', activity: null, paused: false })
    setTimeout(() => {
      updateBot(botId, { lifecycle: 'running', status: 'idle' })
      if (action === 'restart') system(botId, 'restarted')
      drain(botId)
    }, 2400 * scale)
    return starting
  }

  /** A bot joins an existing environment, as the phone asks: it sets up its profile, then is ready. */
  function createBot(request: FleetCreateBotRequest): FleetBot {
    const existing = createdBots.get(request.idempotencyKey)
    if (existing) return requireBot(existing)
    const index = world.environments.findIndex((item) => item.id === request.environmentId && item.kind === 'bots')
    if (index < 0) throw new GatewayError('NOT_FOUND', 404, 'Environment not found')
    const environment = world.environments[index]
    if (joinAvailability(environment) === 'full')
      throw new GatewayError('CONFLICT', 409, 'This environment already has its most bots.')
    if (request.talksTo.some((peer) => !bots.has(peer))) throw new GatewayError('NOT_FOUND', 404, 'Peer bot not found')
    const at = stamp()
    const bot = botRecord({
      id: deriveBotId(request.name, bots.keys()),
      name: request.name,
      instructions: request.instructions,
      ceiling: request.ceiling,
      talksTo: request.talksTo,
      tint: ['#4978c6', '#9b65b6', '#d47754', '#4c9a87', '#c29a43', '#6379a5'][bots.size % 6],
      lifecycle: 'creating',
      setup: { step: 'profile', error: null, errorMessage: null },
      status: 'starting',
      environmentId: environment.id,
      createdAt: at,
      updatedAt: at,
    })
    bots.set(bot.id, bot)
    order.push(bot.id)
    transcripts[bot.id] = []
    createdBots.set(request.idempotencyKey, bot.id)
    world.environments[index] = { ...environment, botIds: [...environment.botIds, bot.id], updatedAt: at }
    emit({ type: 'environment.updated', at, environment: world.environments[index] })
    emit({ type: 'bot.updated', at, bot })
    setTimeout(
      () =>
        updateBot(bot.id, {
          lifecycle: 'running',
          setup: { step: 'ready', error: null, errorMessage: null },
          status: 'idle',
        }),
      2400 * scale
    )
    return bot
  }

  const call = (async (key: RouteKey, o: CallOptions<RouteKey> = {}) => {
    const route = FLEET_GATEWAY_ROUTES[key]
    // Bodies are checked as the gateway would, so a mistake in the app shows here too.
    const body = route.body ? route.body.parse(o.body) : undefined
    const id = String(o.params?.id ?? '')
    const lane = lanes.call(key, o, body)
    if (lane !== undefined) return lane
    switch (key) {
      case 'meta':
        return {
          protocol: 1,
          gatewayVersion: 'demo',
          botImage: 'demo',
          botImageVersion: null,
          features: DEMO_FEATURES.filter((feature) => feature !== FLEET_ATTENTION_FEATURE),
          moreFeatures: [FLEET_ATTENTION_FEATURE],
        }
      case 'botsList':
        return { bots: order.map((botId) => bots.get(botId)).filter(Boolean) }
      case 'botGet':
        return requireBot(id)
      case 'botsCreate':
        return createBot(body as FleetCreateBotRequest)
      case 'environmentsList':
        return { environments: world.environments }
      case 'inbox':
        return { items: inbox }
      case 'attention':
        return { entries: [...attentionEntries.values()], at: stamp() }
      case 'attentionSeen': {
        const { keys } = body as FleetAttentionSeenRequest
        const cleared: string[] = []
        for (const entryKey of keys) {
          const existing = attentionEntries.get(entryKey)
          if (!existing || isWaitingKind(existing.kind)) continue
          attentionEntries.delete(entryKey)
          cleared.push(entryKey)
        }
        if (cleared.length > 0) emitAttention({ type: 'attention.updated', upsert: [], remove: cleared })
        return { cleared }
      }
      case 'botTranscript': {
        requireBot(id)
        const all = transcripts[id]
        const before = typeof o.query?.before === 'string' ? all.findIndex((item) => item.id === o.query?.before) : -1
        const earlier = before >= 0 ? all.slice(0, before) : all
        const limit = Number(o.query?.limit ?? 200)
        const items = earlier.slice(Math.max(0, earlier.length - limit))
        return { items, before: items.length < earlier.length ? items[0].id : null }
      }
      case 'botMessageSend':
        return send(id, body as FleetSendMessageRequest)
      case 'botMessageDelete': {
        requireBot(id)
        const inputId = String(o.params?.inputId ?? '')
        const waiting = queue.get(id) ?? []
        const itemId = waiting.find((candidate) => candidate === inputId || candidate === `input:${inputId}` || `in-${candidate}` === inputId)
        if (!itemId) throw new GatewayError('NOT_FOUND', 404, 'Queued message not found')
        queue.set(
          id,
          waiting.filter((candidate) => candidate !== itemId)
        )
        transcripts[id] = transcripts[id].filter((item) => item.id !== itemId)
        emit({ type: 'transcript.reset', botId: id, at: stamp() })
        return undefined
      }
      case 'botMessagePatch': {
        requireBot(id)
        const inputId = String(o.params?.inputId ?? '')
        const patch = body as FleetPatchQueuedMessageRequest
        const waiting = [...(queue.get(id) ?? [])]
        const qIndex = waiting.findIndex((candidate) => candidate === inputId || candidate === `input:${inputId}` || `in-${candidate}` === inputId)
        if (qIndex < 0) throw new GatewayError('NOT_FOUND', 404, 'Queued message not found')
        const itemId = waiting[qIndex]
        const item = transcripts[id].find((entry) => entry.id === itemId)
        if (item?.kind !== 'user' || !item.queued) throw new GatewayError('CONFLICT', 409, 'Input already started')
        if (patch.text !== undefined) {
          if (item.source !== 'owner') throw new GatewayError('CONFLICT', 409, 'Only owner messages can be edited')
          transcripts[id] = transcripts[id].map((entry) =>
            entry.id === itemId && entry.kind === 'user' ? { ...entry, text: patch.text! } : entry
          )
        }
        if (patch.move !== undefined) {
          const target = qIndex + (patch.move === 'up' ? -1 : 1)
          if (target >= 0 && target < waiting.length) {
            ;[waiting[qIndex], waiting[target]] = [waiting[target], waiting[qIndex]]
            queue.set(id, waiting)
            const queuedEntries = waiting
              .map((qid) => transcripts[id].find((entry) => entry.id === qid))
              .filter((entry): entry is FleetTranscriptItem => !!entry)
            const times = queuedEntries
              .map((entry) => Date.parse(entry.at))
              .sort((a, b) => a - b)
            for (let i = 1; i < times.length; i++) if (times[i] <= times[i - 1]) times[i] = times[i - 1] + 1
            const newAt = new Map(queuedEntries.map((entry, idx) => [entry.id, new Date(times[idx]).toISOString()]))
            transcripts[id] = transcripts[id]
              .map((entry) => (newAt.has(entry.id) ? { ...entry, at: newAt.get(entry.id)! } : entry))
              .sort(compareFleetTranscriptItems)
          }
        }
        emit({ type: 'transcript.reset', botId: id, at: stamp() })
        return undefined
      }
      case 'botInteractionResolve':
        resolve(id, String(o.params?.interactionId), body as FleetInteractionResolution)
        return undefined
      case 'botTakeover':
        return takeover(id)
      case 'botTakeoverRelease':
        return release(id, body as FleetTakeoverReleaseRequest)
      case 'botPatch': {
        requireBot(id)
        const patch = body as FleetPatchBotRequest
        return updateBot(id, {
          ...(patch.selection !== undefined ? { selection: patch.selection } : {}),
          ...(patch.ceiling ? { ceiling: patch.ceiling } : {}),
        })
      }
      case 'botSelections':
        return { options: DEMO_OPTIONS, current: requireBot(id).selection }
      case 'botRoutinesList':
        requireBot(id)
        return { routines: routines[id] ?? [] }
      case 'botRoutineRun': {
        const routine = (routines[id] ?? []).find((item) => item.id === o.params?.rid)
        if (!routine) throw new GatewayError('NOT_FOUND', 404, 'Routine not found')
        const queued = busy(id)
        const itemId = nextId(id)
        upsert(id, {
          id: itemId,
          at: stamp(),
          kind: 'user',
          text: routine.prompt,
          source: 'routine',
          routine: { id: routine.id, title: routine.title },
          queued,
          memories: [],
          images: [],
        })
        if (queued) queue.set(id, [...(queue.get(id) ?? []), itemId])
        else void run(id, DEMO_SCRIPTS.routine)
        const updated = { ...routine, lastRunAt: stamp(), lastOutcome: 'sent' as const }
        routines[id] = (routines[id] ?? []).map((item) => (item.id === routine.id ? updated : item))
        return updated
      }
      case 'botStart':
        return lifecycle(id, 'start')
      case 'botStop':
        return lifecycle(id, 'stop')
      case 'botRestart':
        return lifecycle(id, 'restart')
      case 'botPause':
        return lifecycle(id, 'pause')
      case 'botResume':
        return lifecycle(id, 'resume')
      case 'botCancel':
        requireBot(id)
        if (isRunning(id)) {
          cancel(id, 'turn_cancelled')
          finish(id, null)
        }
        return undefined
      case 'botConversationCall': {
        const bot = requireBot(id)
        const { op } = body as { op: string }
        if (op === 'chatBackgroundCompactionRetry') return { result: { ok: true } }
        if (op !== 'chatCompact') throw new GatewayError('NOT_FOUND', 404, 'The demo server does not offer this')
        if (bot.status !== 'idle' || bot.activity?.kind === 'compacting')
          return { result: { ok: false, error: 'busy' } }
        const before = bot.activity
        updateBot(id, { activity: { kind: 'compacting' } })
        void sleep(2600).then(() => {
          upsert(id, {
            id: nextId(id),
            at: stamp(),
            kind: 'compaction',
            origin: 'manual',
            summary: 'Earlier in this conversation: the work so far, the decisions made and what is still open.',
            truncated: false,
          })
          const current = requireBot(id)
          const used = current.usage?.contextUsedTokens ?? 0
          updateBot(id, {
            activity: before,
            usage: current.usage
              ? { ...current.usage, contextUsedTokens: Math.min(used, 9_000), updatedAt: stamp() }
              : null,
          })
        })
        return { result: { ok: true } }
      }
      case 'devicesSelfDelete':
        return undefined
      case 'devicesList':
        return { devices }
      case 'deviceRevoke': {
        const deviceId = String(o.params?.deviceId ?? '')
        if (deviceId === DEMO_SERVER.id)
          throw new GatewayError('INVALID_REQUEST', 400, 'A device removes itself with DELETE /v1/devices/self')
        if (!devices.some((device) => device.id === deviceId))
          throw new GatewayError('NOT_FOUND', 404, 'Device not found')
        devices = devices.filter((device) => device.id !== deviceId)
        return undefined
      }
      case 'botFilesList':
        requireBot(id)
        return {
          files: files.get(id) ?? [],
          removed: removedFiles.get(id) ?? [],
          usage: filesUsage(id),
          diskFreeBytes: 38 * 1024 ** 3,
        }
      case 'botFilesDelete': {
        requireBot(id)
        const ids = new Set((body as FleetFilesDeleteRequest).ids)
        const list = files.get(id) ?? []
        const gone = list.filter((item) => ids.has(item.id))
        const removedAt = stamp()
        files.set(
          id,
          list.filter((item) => !ids.has(item.id))
        )
        removedFiles.set(id, [...(removedFiles.get(id) ?? []), ...gone.map((item) => ({ id: item.id, removedAt }))])
        if (gone.length) filesChangedAt.set(id, removedAt)
        const usage = filesUsage(id)
        updateBot(id, { sharedFiles: usage })
        return {
          deleted: gone.map((item) => item.id),
          freedBytes: gone.reduce((sum, item) => sum + item.byteSize, 0),
          usage,
        }
      }
      case 'botFileSettings': {
        requireBot(id)
        const prev = fileSettings.get(id) ?? FLEET_FILE_SETTINGS_DEFAULT
        const input = body as FleetFileSettings
        const next: FleetFileSettings = {
          quotaGb: input.quotaGb,
          deleteWithConversations: input.deleteWithConversations,
          retentionDays: input.retentionDays === undefined ? (prev.retentionDays ?? null) : input.retentionDays,
        }
        fileSettings.set(id, next)
        const at = stamp()
        if (next.retentionDays != null) {
          const cutoff = Date.parse(at) - next.retentionDays * 86_400_000
          const list = files.get(id) ?? []
          const kept: FleetPublishedFile[] = []
          const gone: FleetPublishedFile[] = []
          for (const item of list) {
            if (Date.parse(item.sharedAt) <= cutoff) gone.push(item)
            else kept.push(item)
          }
          if (gone.length) {
            files.set(id, kept)
            removedFiles.set(id, [...(removedFiles.get(id) ?? []), ...gone.map((item) => ({ id: item.id, removedAt: at }))])
          }
        }
        filesChangedAt.set(id, at)
        const usage = filesUsage(id)
        updateBot(id, { sharedFiles: usage })
        return usage
      }
      default:
        throw new GatewayError('NOT_FOUND', 404, 'The demo server does not offer this')
    }
  }) as GatewayClient['call']

  return {
    serverId: DEMO_SERVER.id,
    features: DEMO_FEATURES,
    call,
    openEvents(handlers) {
      listeners.add(handlers)
      const hello = () => handlers.onEvent({ type: 'hello', at: stamp(), lastActivitySeq: 0 })
      setTimeout(() => {
        if (!listeners.has(handlers)) return
        handlers.onState('open')
        hello()
        // Juno's nightly run carries on once someone is watching, as in the prototype.
        if (options.autoplay !== false && !autoplayed) {
          autoplayed = true
          void run('juno', DEMO_SCRIPTS.junoNightly)
        }
      }, 0)
      return {
        close() {
          listeners.delete(handlers)
          handlers.onState('closed')
        },
        reconnectNow: hello,
      }
    },
    imageSource: () => ({ uri: PLACEHOLDER_IMAGE }),
    // The demo keeps no files: the phone says so before asking for one.
    fileSource: () => ({ uri: '', headers: {} }),
    // The demo keeps nothing it is sent: any file reads as the placeholder image, which every kind accepts.
    readAttachment: async () => PLACEHOLDER_IMAGE.slice(PLACEHOLDER_IMAGE.indexOf(',') + 1),
    openScreen: screens.open,
  }
}
