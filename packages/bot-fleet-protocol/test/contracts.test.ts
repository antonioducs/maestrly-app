import * as provisioning from '../src/index.js'
import { randomUUID } from 'node:crypto'
import {
  fleetOwnerMemorySchema,
  fleetOwnerMemoryEntrySchema,
  fleetOwnerMemoryPatchRequestSchema,
  fleetInternalOwnerMemorySaveRequestSchema,
  fleetRoutineRunReportSchema,
  fleetActivityKindSchema,
} from '../src/index.js'
import {
  FLEET_BOT_BROWSERS,
  FLEET_BOT_ENV,
  FLEET_BOT_EGRESS_MODES,
  FLEET_BOT_RUNTIME_UPDATE_MODES,
  FLEET_GATEWAY_ENV,
  FLEET_CONTEXT_LIMIT_FEATURE,
  FLEET_ENVIRONMENT_COMPACTION_FEATURE,
  FLEET_ENVIRONMENT_DISPLAY,
  FLEET_ENVIRONMENT_LIMITS,
  FLEET_ENVIRONMENTS_FEATURE,
  FLEET_ENVIRONMENT_UPDATES_FEATURE,
  FLEET_RUNTIME_IDS,
  FLEET_RUNTIME_UPDATES_FEATURE,
  FLEET_UNIFIED_DESKTOP_FEATURE,
  type FleetRoute,
  fleetRuntimeInfoSchema,
  fleetRuntimesCheckResponseSchema,
  fleetBotBlocksUpdate,
  fleetEnvironmentUpdateRequestSchema,
  fleetArchivedBotSchema,
  fleetArchivedEnvironmentsResponseSchema,
  fleetCreateEnvironmentRequestSchema,
  fleetEnvironmentScreenTicketRequestSchema,
  fleetEnvironmentSchema,
  fleetEnvironmentsResponseSchema,
  fleetEnvironmentTile,
  fleetInstanceBotInstallSchema,
  fleetInstanceEnvironmentStatusSchema,
  fleetMemoryLimitSchema,
  fleetOwnerMemoryCreateRequestSchema,
  fleetPatchEnvironmentRequestSchema,
  fleetResourcesSchema,
  fleetScreenSurfaceSchema,
  fleetScreenTicketRequestSchema,
  fleetScreenTicketResponseSchema,
  fleetUiOpenRequestSchema,
} from '../src/index.js'
import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import {
  FLEET_ERROR_STATUS,
  FLEET_GATEWAY_ROUTES,
  FLEET_INSTANCE_ROUTES,
  FLEET_SCREEN_UPGRADE,
  FLEET_VIDEO_SCREENS_FEATURE,
  FLEET_INTERNAL_ROUTES,
  FLEET_ROUTINE_LIMITS,
  FLEET_COMPACTION_LIMITS,
  FLEET_COMPACTION_SUMMARY_MAX,
  FLEET_CONVERSATION_OPS,
  FLEET_REASONING_TEXT_MAX,
  fleetReaderWantsReasoning,
  fleetTranscriptItemReadable,
  fleetActivitySchema,
  fleetCompactionConfigSchema,
  fleetCompactionStateSchema,
  fleetPatchBotRequestSchema,
  buildPath,
  compareFleetTranscriptItems,
  fleetRoutineScheduleSchema,
  deriveBotId,
  fleetActivityEntrySchema,
  fleetAddApiKeyAccountRequestSchema,
  fleetArchivedBotsResponseSchema,
  fleetBotSchema,
  fleetCreateBotRequestSchema,
  fleetCreateRoutineRequestSchema,
  fleetErrorEnvelopeSchema,
  fleetGatewayEventSchema,
  fleetHostInfoSchema,
  fleetInboxItemSchema,
  fleetInstanceEventSchema,
  fleetInstanceHealthSchema,
  fleetInstanceInputSchema,
  fleetInstanceProfileSchema,
  fleetInstanceStatusSchema,
  fleetInteractionResolutionSchema,
  fleetInternalPeerMessageRequestSchema,
  fleetInternalPeersResponseSchema,
  fleetPairRequestSchema,
  fleetPeerMessageSchema,
  fleetPendingInteractionSchema,
  fleetQuestionSchema,
  fleetRoutineSchema,
  fleetSelectionOptionSchema,
  fleetSelectionSchema,
  fleetSelectionsResponseSchema,
  fleetTranscriptItemSchema,
  fleetTranscriptPageSchema,
  formatPairingCode,
  isAllowedFleetUrl,
  isValidTimeZone,
  normalizePairingCode,
  summarizeText,
} from '../src/index.js'

const at = '2026-09-23T12:34:56Z'
const key = '11111111-1111-4111-8111-111111111111'
const schedule = { kind: 'weekly', time: '09:30', days: [1, 3, 5], timezone: 'America/Sao_Paulo' }
const bot = {
  id: 'scout',
  name: 'Scout',
  role: 'Research assistant',
  instructions: 'Find useful links.',
  tint: '#336699',
  ceiling: 'ask',
  selection: null,
  talksTo: ['dev'],
  paused: false,
  lifecycle: 'running',
  setup: { step: 'ready', error: null, errorMessage: null },
  status: 'working',
  activity: { kind: 'tool', tool: 'browser_open', target: 'example.com' },
  pendingCount: 0,
  accounts: { connected: true, providers: [{ id: 'prov_test', label: 'Test' }] },
  takeover: { state: 'none', deviceId: null, deviceName: null, since: null },
  resources: { memoryBytes: 256, memoryLimitBytes: 1024, cpuPercent: 8.5, startedAt: at },
  screen: { width: 1280, height: 800, display: ':0' },
  appVersion: '0.9.2',
  createdAt: at,
  updatedAt: at,
}
const transcript = { kind: 'user', id: 'msg:0', at, text: 'Find a source', source: 'owner', queued: false }
const host = {
  hostname: 'fleet',
  os: 'Ubuntu 24.04',
  kernel: '6.8',
  arch: 'x64',
  cpus: 4,
  cpuPercent: 10,
  memory: { totalBytes: 8_000, usedBytes: 3_000, botsBytes: 2_000 },
  disk: { totalBytes: 100_000, usedBytes: 20_000 },
  uptimeSeconds: 200,
  gatewayVersion: '0.1.0',
  botImage: 'maestrly/bot-instance:local',
  botImageVersion: '0.9.2',
  dockerVersion: '28',
}
const status = {
  appVersion: '0.9.2',
  protocol: 1,
  ready: true,
  accounts: { connected: true, providers: [{ id: 'openai', label: 'OpenAI Plus' }] },
  selection: null,
  ceiling: 'ask',
  profile: { botId: 'scout', name: 'Scout' },
  conversationId: 'conv-1',
  turn: { state: 'running', startedAt: at },
  hold: { state: 'none', reason: null, since: null, interruptedTurn: false },
  queue: [{ inputId: 'input-1', source: 'owner', preview: 'Find a source' }],
  activity: { kind: 'thinking' },
  pending: [],
  lastEventSeq: 3,
}

describe('domain contracts', () => {
  it('defaults artifact permissions for old bots and instance profiles', () => {
    expect(fleetBotSchema.parse(bot).publishArtifacts).toBe(false)
    expect(fleetBotSchema.parse({ ...bot, publishArtifacts: true }).publishArtifacts).toBe(true)
    const profile = {
      botId: 'scout',
      name: 'Scout',
      instructions: '',
      ceiling: 'ask',
      selection: null,
      gateway: { peersEnabled: true },
    }
    expect(fleetInstanceProfileSchema.parse(profile).gateway).toEqual({
      peersEnabled: true,
      artifactsEnabled: false,
      desktopBridgeEnabled: false,
    })
    expect(
      fleetInstanceProfileSchema.parse({
        ...profile,
        gateway: { peersEnabled: true, artifactsEnabled: true },
      }).gateway.artifactsEnabled
    ).toBe(true)
    const request = { name: 'Scout', instructions: '', ceiling: 'ask', talksTo: [], idempotencyKey: key }
    expect(fleetCreateBotRequestSchema.parse(request)).toEqual(request)
    expect(fleetPatchBotRequestSchema.parse({})).toEqual({})
    for (const publishArtifacts of [true, false]) {
      expect(fleetCreateBotRequestSchema.parse({ ...request, publishArtifacts }).publishArtifacts).toBe(
        publishArtifacts
      )
      expect(fleetPatchBotRequestSchema.parse({ publishArtifacts })).toEqual({ publishArtifacts })
    }
    expect(fleetCreateBotRequestSchema.safeParse({ ...request, publishArtifacts: 'true' }).success).toBe(false)
    expect(fleetPatchBotRequestSchema.safeParse({ publishArtifacts: 'false' }).success).toBe(false)
    expect(fleetBotSchema.safeParse({ ...bot, publishArtifacts: 'true' }).success).toBe(false)
    expect(
      fleetInstanceProfileSchema.safeParse({
        ...profile,
        gateway: { peersEnabled: true, artifactsEnabled: 'true' },
      }).success
    ).toBe(false)
  })

  it('names the unified desktop capability and accepts an optional bot tint', () => {
    const profile = {
      botId: 'scout',
      name: 'Scout',
      instructions: '',
      ceiling: 'ask',
      selection: null,
      gateway: { peersEnabled: true },
    }
    expect(FLEET_UNIFIED_DESKTOP_FEATURE).toBe('unified-desktop')
    expect(fleetInstanceProfileSchema.parse(profile).tint).toBeUndefined()
    expect(fleetInstanceProfileSchema.parse({ ...profile, tint: '#8b6cf0' }).tint).toBe('#8b6cf0')
    expect(() => fleetInstanceProfileSchema.parse({ ...profile, tint: 'purple' })).toThrow()
  })

  it('exports the fleet egress modes and environment keys', () => {
    expect(FLEET_BOT_EGRESS_MODES).toEqual(['open', 'public'])
    expect(FLEET_GATEWAY_ENV.botEgress).toBe('MAESTRLY_GATEWAY_BOT_EGRESS')
    expect(FLEET_BOT_ENV.egress).toBe('MAESTRLY_BOT_EGRESS')
    expect(FLEET_BOT_RUNTIME_UPDATE_MODES).toEqual(['auto', 'off'])
    expect(FLEET_GATEWAY_ENV.botRuntimeUpdates).toBe('MAESTRLY_GATEWAY_BOT_RUNTIME_UPDATES')
    expect(FLEET_BOT_ENV.runtimeUpdates).toBe('MAESTRLY_BOT_RUNTIME_UPDATES')
    expect(FLEET_GATEWAY_ENV.botBrowser).toBe('MAESTRLY_GATEWAY_BOT_BROWSER')
    expect(FLEET_BOT_ENV.browser).toBe('MAESTRLY_BOT_BROWSER')
    expect(FLEET_BOT_BROWSERS).toEqual(['chromium', 'electron'])
  })
  it('preserves structured permission tools in transcript, pending inbox, and events', () => {
    const tool = { name: 'computer_click', target: '(10, 20)' }
    const permission = {
      kind: 'permission' as const,
      id: 'perm:1',
      at,
      requestId: 'p1',
      title: 'Use MCP tool',
      detail: null,
      state: 'pending' as const,
      resolvedAt: null,
    }
    const pending = { kind: 'permission' as const, id: 'p1', at, title: 'Use MCP tool', detail: null, itemId: 'perm:1' }
    expect(fleetTranscriptItemSchema.parse({ ...permission, tool })).toMatchObject({ tool })
    expect(fleetPendingInteractionSchema.parse({ ...pending, tool })).toMatchObject({ tool })
    expect(fleetInboxItemSchema.parse({ botId: 'scout', interaction: { ...pending, tool } }).interaction).toMatchObject(
      { tool }
    )
    expect(fleetTranscriptItemSchema.parse(permission)).toMatchObject({ tool: null })
    expect(fleetPendingInteractionSchema.parse(pending)).toMatchObject({ tool: null })
    expect(fleetTranscriptItemSchema.safeParse({ ...permission, tool: { name: '', target: null } }).success).toBe(false)
  })
  it('accepts only supported API key accounts and HTTP(S) base URLs', () => {
    const account = { kind: 'openai', name: 'Fake model', key: 'test-key', baseURL: 'http://fake-model:8080/v1' }
    expect(fleetAddApiKeyAccountRequestSchema.parse(account)).toEqual(account)
    expect(fleetAddApiKeyAccountRequestSchema.safeParse({ ...account, kind: 'codex' }).success).toBe(false)
    expect(fleetAddApiKeyAccountRequestSchema.safeParse({ ...account, baseURL: 'ftp://fake-model/v1' }).success).toBe(
      false
    )
    expect(fleetAddApiKeyAccountRequestSchema.safeParse({ ...account, key: '' }).success).toBe(false)
    expect(FLEET_GATEWAY_ROUTES.botApiKeyAccountAdd.path).toBe('/v1/bots/:id/accounts/api-key')
    expect(FLEET_INSTANCE_ROUTES.accountRemove.method).toBe('DELETE')
  })
  it('accepts model options, pending questions, peer messages and transcript pages', () => {
    const selection = { providerId: 'openai', modelId: 'gpt', reasoning: 'medium', fastMode: false }
    const option = {
      id: 'openai::gpt',
      providerId: 'openai',
      providerLabel: 'OpenAI Plus',
      modelId: 'gpt',
      modelLabel: 'GPT',
      efforts: ['medium'],
      fastMode: true,
    }
    const question = {
      question: 'Which site?',
      header: 'Source',
      options: [{ label: 'Official', description: null }],
      multiSelect: false,
    }
    const pending = { kind: 'question', id: 'tool-1', at, questions: [question], itemId: 'item-1' }
    const peerMessage = { id: 'peer-1', at, from: 'scout', to: 'dev', text: 'Please review this.', delivered: true }
    expect(fleetSelectionSchema.parse(selection).reasoning).toBe('medium')
    expect(fleetSelectionOptionSchema.parse(option).id).toBe('openai::gpt')
    expect(fleetSelectionOptionSchema.safeParse({ ...option, id: 'wrong' }).success).toBe(false)
    expect(fleetSelectionsResponseSchema.parse({ options: [option], current: selection }).options).toHaveLength(1)
    expect(fleetQuestionSchema.parse(question).options).toHaveLength(1)
    expect(fleetPendingInteractionSchema.parse(pending).kind).toBe('question')
    expect(fleetInboxItemSchema.parse({ botId: 'scout', interaction: pending }).botId).toBe('scout')
    expect(fleetPeerMessageSchema.parse(peerMessage).delivered).toBe(true)
    expect(fleetTranscriptPageSchema.parse({ items: [transcript], before: null }).items).toHaveLength(1)
    expect(
      fleetInternalPeersResponseSchema.parse({ peers: [{ botId: 'dev', name: 'Dev', role: 'Code', status: 'idle' }] })
        .peers
    ).toHaveLength(1)
  })

  it('accepts realistic bot, host, activity and event snapshots', () => {
    expect(fleetBotSchema.parse(bot).id).toBe('scout')
    expect(fleetHostInfoSchema.parse(host).hostname).toBe('fleet')
    const entry = { seq: 4, at, botId: 'scout', kind: 'turn_completed', summary: 'Found links', data: { count: 3 } }
    expect(fleetActivityEntrySchema.parse(entry).seq).toBe(4)
    expect(fleetGatewayEventSchema.parse({ type: 'bot.updated', at, bot }).type).toBe('bot.updated')
    expect(fleetGatewayEventSchema.parse({ type: 'activity', at, entry }).type).toBe('activity')
    expect(fleetErrorEnvelopeSchema.parse({ code: 'BOT_NOT_RUNNING', message: 'Bot is stopped' }).code).toBe(
      'BOT_NOT_RUNNING'
    )
    expect(FLEET_ERROR_STATUS.PROTOCOL_INCOMPATIBLE).toBe(426)
  })

  it('carries swap and out-of-memory kills, and reads gateways that predate them as unmeasured', () => {
    // An older gateway sends neither the server's swap nor a container's.
    expect(fleetHostInfoSchema.parse(host).memory.swap).toBeNull()
    expect(fleetResourcesSchema.parse(bot.resources)).toMatchObject({
      swapBytes: null,
      oomKills: null,
      limitOoms: null,
    })
    const swap = { totalBytes: 13_000, usedBytes: 7_700, compressedBytes: 3_500 }
    expect(fleetHostInfoSchema.parse({ ...host, memory: { ...host.memory, swap } }).memory.swap).toEqual(swap)
    const measured = { ...bot.resources, swapBytes: 2_500, oomKills: 17, limitOoms: 0 }
    expect(fleetResourcesSchema.parse(measured)).toEqual(measured)
    expect(fleetResourcesSchema.safeParse({ ...measured, oomKills: 1.5 }).success).toBe(false)
    expect(fleetResourcesSchema.safeParse({ ...measured, swapBytes: -1 }).success).toBe(false)
  })

  it('accepts transcript variants and rejects wrong discriminants or oversized output', () => {
    expect(fleetTranscriptItemSchema.parse(transcript).kind).toBe('user')
    expect(
      fleetTranscriptItemSchema.parse({
        kind: 'question',
        id: 'q:0',
        at,
        toolCallId: 'q',
        questions: [],
        state: 'dismissed',
        answers: null,
      }).kind
    ).toBe('question')
    expect(fleetTranscriptItemSchema.safeParse({ ...transcript, kind: 'unknown' }).success).toBe(false)
    expect(
      fleetTranscriptItemSchema.safeParse({
        kind: 'tool',
        id: 't:0',
        at,
        name: 'browser_open',
        target: null,
        state: 'done',
        output: 'x'.repeat(401),
      }).success
    ).toBe(false)
    expect(fleetInteractionResolutionSchema.parse({ kind: 'question_dismiss' }).kind).toBe('question_dismiss')
    expect(fleetInteractionResolutionSchema.safeParse({ kind: 'permission', reply: 'maybe' }).success).toBe(false)
  })

  it('carries a todo_write checklist on tool items and keeps items without one valid', () => {
    const tool = { kind: 'tool', id: 't:0', at, name: 'todo_write', target: null, state: 'done', output: null }
    const todos = [
      { content: 'Inspect files', status: 'completed' },
      { content: 'Fix rendering', status: 'in_progress' },
      { content: 'Run tests', status: 'pending' },
    ]
    expect(fleetTranscriptItemSchema.parse({ ...tool, todos })).toMatchObject({ todos })
    // Instances that predate the checklist send no todos: the item stays valid and carries none.
    expect(fleetTranscriptItemSchema.parse(tool)).not.toHaveProperty('todos')
    expect(fleetTranscriptItemSchema.parse({ ...tool, todos: [] })).toMatchObject({ todos: [] })
    const invalid = [
      [{ content: '', status: 'pending' }],
      [{ content: 'x'.repeat(provisioning.FLEET_TODO_LIMITS.contentMax + 1), status: 'pending' }],
      [{ content: 'Unknown status', status: 'blocked' }],
      Array.from({ length: provisioning.FLEET_TODO_LIMITS.itemsMax + 1 }, () => todos[2]),
    ]
    for (const entries of invalid)
      expect(fleetTranscriptItemSchema.safeParse({ ...tool, todos: entries }).success).toBe(false)
  })

  it('says whether the images of a tool item are shared, and keeps items without the flag valid', () => {
    const tool = { kind: 'tool', id: 't:0', at, name: 'browser_screenshot', target: null, state: 'done', output: null }
    expect(fleetTranscriptItemSchema.parse({ ...tool, shared: true })).toMatchObject({ shared: true })
    expect(fleetTranscriptItemSchema.parse({ ...tool, shared: false })).toMatchObject({ shared: false })
    // Instances that predate the flag send none: the owner always saw their tool images.
    expect(fleetTranscriptItemSchema.parse(tool)).not.toHaveProperty('shared')
    expect(fleetTranscriptItemSchema.safeParse({ ...tool, shared: 'yes' }).success).toBe(false)
  })

  it('validates routines and schedule shape without imposing an IANA check in the schema', () => {
    const routine = {
      id: 'r1',
      botId: 'scout',
      title: 'Morning brief',
      prompt: 'Summarize news',
      schedule,
      enabled: true,
      nextRunAt: at,
      lastRunAt: null,
      lastOutcome: null,
      createdAt: at,
      updatedAt: at,
    }
    expect(fleetRoutineSchema.parse(routine).title).toBe('Morning brief')
    expect(
      fleetCreateRoutineRequestSchema.parse({
        title: 'Brief',
        prompt: 'Do it',
        schedule,
        enabled: true,
        idempotencyKey: key,
      }).enabled
    ).toBe(true)
    expect(fleetRoutineSchema.safeParse({ ...routine, schedule: { ...schedule, time: '24:00' } }).success).toBe(false)
    expect(fleetRoutineSchema.safeParse({ ...routine, schedule: { ...schedule, days: [1, 1] } }).success).toBe(false)
    expect(fleetRoutineSchema.safeParse({ ...routine, schedule: { ...schedule, timezone: '' } }).success).toBe(false)
    expect(
      fleetRoutineSchema.safeParse({ ...routine, schedule: { ...schedule, timezone: 'x'.repeat(65) } }).success
    ).toBe(false)
    expect(fleetRoutineSchema.safeParse({ ...routine, schedule: { ...schedule, timezone: 'Made/Up' } }).success).toBe(
      true
    )
    expect(isValidTimeZone('America/Sao_Paulo')).toBe(true)
    expect(isValidTimeZone('Made/Up')).toBe(false)
  })

  it('validates gateway, internal, and instance bodies at their limits', () => {
    expect(
      fleetCreateBotRequestSchema.safeParse({
        name: 'A',
        instructions: 'x'.repeat(8000),
        ceiling: 'ask',
        talksTo: [],
        idempotencyKey: key,
      }).success
    ).toBe(true)
    expect(
      fleetCreateBotRequestSchema.safeParse({
        name: 'x'.repeat(41),
        instructions: '',
        ceiling: 'ask',
        talksTo: [],
        idempotencyKey: key,
      }).success
    ).toBe(false)
    expect(fleetPairRequestSchema.parse({ code: '0123ABCD', deviceName: 'MacBook' }).code).toBe('0123ABCD')
    // A device says what it is when it pairs; devices that predate it say nothing.
    expect(fleetPairRequestSchema.parse({ code: '0123ABCD', deviceName: 'MacBook' }).client).toBeUndefined()
    expect(
      fleetPairRequestSchema.parse({
        code: '0123ABCD',
        deviceName: 'Pixel',
        client: { kind: 'phone', platform: 'android' },
      }).client
    ).toEqual({ kind: 'phone', platform: 'android' })
    expect(
      fleetPairRequestSchema.safeParse({
        code: '0123ABCD',
        deviceName: 'Fridge',
        client: { kind: 'fridge', platform: 'android' },
      }).success
    ).toBe(false)
    expect(
      fleetInternalPeerMessageRequestSchema.parse({ to: 'dev', text: 'x'.repeat(4000), idempotencyKey: key }).to
    ).toBe('dev')
    expect(
      fleetInternalPeerMessageRequestSchema.safeParse({ to: 'dev', text: 'x'.repeat(4001), idempotencyKey: key })
        .success
    ).toBe(false)
    expect(
      fleetInstanceInputSchema.parse({ idempotencyKey: key, text: 'x'.repeat(16000), source: 'owner' }).source
    ).toBe('owner')
    expect(
      fleetInstanceInputSchema.safeParse({ idempotencyKey: key, text: 'x'.repeat(16001), source: 'owner' }).success
    ).toBe(false)
    expect(fleetInstanceStatusSchema.parse(status).lastEventSeq).toBe(3)
    expect(
      fleetInstanceProfileSchema.parse({
        botId: 'scout',
        name: 'Scout',
        instructions: 'Find links',
        ceiling: 'ask',
        selection: null,
        gateway: { peersEnabled: true },
      }).botId
    ).toBe('scout')
    expect(fleetInstanceHealthSchema.parse({ ok: true, appVersion: '0.9.2', protocol: 1, ready: true }).ready).toBe(
      true
    )
    expect(fleetInstanceEventSchema.parse({ seq: 4, at, type: 'status', status }).type).toBe('status')
    expect(fleetInstanceEventSchema.safeParse({ seq: 4, at, type: 'reset' }).success).toBe(true)
    expect(
      fleetInstanceEventSchema.safeParse({ seq: 4, at, type: 'turn.finished', outcome: 'unknown', summary: null })
        .success
    ).toBe(false)
  })
})

describe('routes and helpers', () => {
  it('covers the three route families with precise paths', () => {
    expect(FLEET_GATEWAY_ROUTES.botRoutineRun.path).toBe('/v1/bots/:id/routines/:rid/run')
    expect(FLEET_GATEWAY_ROUTES.botRoutineRun.method).toBe('POST')
    expect(FLEET_GATEWAY_ROUTES.botMessageDelete.response).toBeNull()
    expect(FLEET_INTERNAL_ROUTES.peerMessageSend.path).toBe('/internal/v1/peers/messages')
    expect(FLEET_INSTANCE_ROUTES.interactionResolve.path).toBe('/v1/interactions/:id/resolve')
    expect(FLEET_SCREEN_UPGRADE).toBe('maestrly-video')
    expect(FLEET_VIDEO_SCREENS_FEATURE).toBe('video-screens')
    expect(
      buildPath(FLEET_GATEWAY_ROUTES.botRoutineRun.path, { id: 'bot one', rid: 'r/1' }, { limit: 20, before: null })
    ).toBe('/v1/bots/bot%20one/routines/r%2F1/run?limit=20')
    expect(() => buildPath('/v1/bots/:id')).toThrow('Missing path parameter')
  })

  it('keeps archived bots in their own collection, so no bot id can shadow them', () => {
    expect(FLEET_GATEWAY_ROUTES.archivedBotsList).toMatchObject({ method: 'GET', path: '/v1/archived-bots' })
    expect(FLEET_GATEWAY_ROUTES.archivedBotRestore).toMatchObject({
      method: 'POST',
      path: '/v1/archived-bots/:id/restore',
    })
    expect(FLEET_GATEWAY_ROUTES.archivedBotDelete).toMatchObject({
      method: 'DELETE',
      path: '/v1/archived-bots/:id',
      response: null,
    })
    // Every concrete path, with any value in its parameters, reaches exactly one route of its method.
    const routes = Object.entries(FLEET_GATEWAY_ROUTES)
    const pattern = (path: string) => new RegExp('^' + path.replace(/:[A-Za-z][A-Za-z0-9_]*/g, '[^/]+') + '$')
    for (const [key, route] of routes)
      for (const value of ['archived', 'archived-bots', 'restore', 'x']) {
        const concrete = route.path.replace(/:[A-Za-z][A-Za-z0-9_]*/g, value)
        const matches = routes.filter(
          ([, other]) => other.method === route.method && pattern(other.path).test(concrete)
        )
        expect(
          matches.map(([name]) => name),
          `${key} ${concrete}`
        ).toEqual([key])
      }
    const archived = {
      id: 'scout',
      name: 'Scout',
      role: '',
      tint: '#4978c6',
      createdAt: '2026-09-24T10:00:00.000Z',
      archivedAt: '2026-09-24T11:00:00.000Z',
      files: 'kept',
    }
    expect(fleetArchivedBotsResponseSchema.parse({ bots: [archived] }).bots[0].files).toBe('kept')
    expect(fleetArchivedBotsResponseSchema.safeParse({ bots: [{ ...archived, files: 'gone' }] }).success).toBe(false)
    for (const kind of ['bot_restored', 'bot_deleted'])
      expect(
        fleetActivityEntrySchema.safeParse({
          seq: 1,
          at: archived.archivedAt,
          botId: null,
          kind,
          summary: 'Scout',
          data: {},
        }).success
      ).toBe(true)
  })

  it('carries the bot compaction model, its state, the compaction transcript item and the setup need', () => {
    const config = {
      providerId: 'prov_a',
      modelId: 'small',
      reasoning: null,
      fastMode: false,
      intervalTokens: FLEET_COMPACTION_LIMITS.intervalTokensDefault,
    }
    expect(fleetCompactionConfigSchema.parse(config)).toEqual(config)
    for (const intervalTokens of [9_999, 1_000_001, 50_000.5])
      expect(fleetCompactionConfigSchema.safeParse({ ...config, intervalTokens }).success).toBe(false)
    expect(fleetPatchBotRequestSchema.parse({ compaction: null })).toEqual({ compaction: null })
    expect(fleetPatchBotRequestSchema.parse({ compaction: config }).compaction).toEqual(config)
    const at = '2026-09-25T10:00:00.000Z'
    const state = {
      configured: false,
      problem: 'unavailable',
      background: { status: 'failed', error: 'summarizer-context-window-unknown' },
      progress: {
        id: 'p1',
        status: 'running',
        phase: 'chunk',
        completed: 1,
        total: 3,
        attempt: null,
        beforeTokens: 180_000,
        afterTokens: null,
        afterQuality: null,
        error: null,
        updatedAt: at,
      },
    }
    expect(fleetCompactionStateSchema.parse(state)).toEqual(state)
    expect(fleetCompactionStateSchema.safeParse({ ...state, problem: 'other' }).success).toBe(false)
    // Older bots and older gateways leave these out.
    expect(
      fleetInstanceProfileSchema.parse({
        botId: 'b',
        name: 'B',
        instructions: '',
        ceiling: 'ask',
        selection: null,
        gateway: { peersEnabled: false },
      }).compaction
    ).toBeNull()
    expect(fleetActivitySchema.parse({ kind: 'setup' })).toEqual({ kind: 'setup', need: 'account' })
    expect(fleetActivitySchema.parse({ kind: 'setup', need: 'compaction' })).toEqual({
      kind: 'setup',
      need: 'compaction',
    })
    expect(fleetActivitySchema.parse({ kind: 'compacting' })).toEqual({ kind: 'compacting' })
    const item = { id: 'm:3', at, kind: 'compaction', origin: 'immediate', summary: 'Goal: ship it', truncated: false }
    expect(fleetTranscriptItemSchema.parse(item)).toEqual(item)
    expect(
      fleetTranscriptItemSchema.safeParse({ ...item, summary: 'x'.repeat(FLEET_COMPACTION_SUMMARY_MAX + 1) }).success
    ).toBe(false)
    expect(fleetTranscriptItemSchema.safeParse({ ...item, origin: 'other' }).success).toBe(false)
    expect(FLEET_CONVERSATION_OPS).toEqual(expect.arrayContaining(['chatCompact', 'chatBackgroundCompactionRetry']))
  })

  it('carries reasoning only to readers that ask for it, cut for display', () => {
    const at = '2026-09-29T10:00:00.000Z'
    const item = { id: 'm:1', at, kind: 'reasoning', text: 'Checking the tests', truncated: false, streaming: true }
    expect(fleetTranscriptItemSchema.parse(item)).toEqual(item)
    expect(fleetGatewayEventSchema.parse({ type: 'transcript.upsert', at, botId: 'alpha', item }).type).toBe(
      'transcript.upsert'
    )
    expect(
      fleetTranscriptItemSchema.safeParse({ ...item, text: 'x'.repeat(FLEET_REASONING_TEXT_MAX + 1) }).success
    ).toBe(false)
    expect(fleetTranscriptItemSchema.safeParse({ ...item, truncated: undefined }).success).toBe(false)
    expect(fleetReaderWantsReasoning(new URLSearchParams('since=0&reasoning=1'))).toBe(true)
    for (const query of ['', 'reasoning=0', 'reasoning=true', 'reasoning'])
      expect(fleetReaderWantsReasoning(new URLSearchParams(query)), query).toBe(false)
    expect(fleetTranscriptItemReadable(item as { kind: 'reasoning' }, false)).toBe(false)
    expect(fleetTranscriptItemReadable(item as { kind: 'reasoning' }, true)).toBe(true)
    expect(fleetTranscriptItemReadable({ kind: 'assistant' }, false)).toBe(true)
  })

  it('schedules routines weekly or every N minutes within the limits, and says who created them', () => {
    const weekly = { kind: 'weekly', time: '09:00', days: [1], timezone: 'UTC' }
    expect(fleetRoutineScheduleSchema.parse(weekly)).toEqual(weekly)
    expect(fleetRoutineScheduleSchema.parse({ kind: 'interval', everyMinutes: 15 })).toEqual({
      kind: 'interval',
      everyMinutes: 15,
    })
    for (const everyMinutes of [1, 14, 1441, 30.5])
      expect(fleetRoutineScheduleSchema.safeParse({ kind: 'interval', everyMinutes }).success).toBe(false)
    expect(FLEET_ROUTINE_LIMITS).toEqual({
      intervalMinMinutes: 15,
      intervalMaxMinutes: 1440,
      botCreatedMax: 10,
      fixedTimesMax: 24,
      everyDaysMin: 1,
      everyDaysMax: 365,
      cronMaxLength: 120,
    })
    const at = '2026-09-25T10:00:00.000Z'
    const routine = {
      id: 'r1',
      botId: 'scout',
      title: 'Check',
      prompt: 'Check now',
      schedule: { kind: 'interval', everyMinutes: 30 },
      enabled: true,
      nextRunAt: at,
      lastRunAt: at,
      lastOutcome: 'skipped_busy',
      createdAt: at,
      updatedAt: at,
    }
    // Routines saved before authorship existed were all the owner's.
    expect(fleetRoutineSchema.parse(routine).createdBy).toBe('owner')
    expect(fleetRoutineSchema.parse({ ...routine, createdBy: 'bot' }).createdBy).toBe('bot')
    expect(fleetRoutineSchema.safeParse({ ...routine, createdBy: 'peer' }).success).toBe(false)
    expect(FLEET_INTERNAL_ROUTES.routinesList).toMatchObject({ method: 'GET', path: '/internal/v1/routines' })
    expect(FLEET_INTERNAL_ROUTES.routinePatch).toMatchObject({ method: 'PATCH', path: '/internal/v1/routines/:rid' })
    expect(FLEET_INTERNAL_ROUTES.routineDelete).toMatchObject({ method: 'DELETE', response: null })
    for (const kind of ['routine_created', 'routine_updated', 'routine_deleted'])
      expect(
        fleetActivityEntrySchema.safeParse({ seq: 1, at, botId: 'scout', kind, summary: 'Check', data: {} }).success
      ).toBe(true)
  })

  it('orders transcript items by time, then by their position in the message they share', () => {
    const at = '2026-09-24T21:29:45.794Z'
    const item = (id: string, time = at) => ({ id, at: time })
    // One assistant message's parts share its time; `:10` must not come before `:2`.
    const ids = ['m:1', 'm:10', 'm:18', 'm:4', 'm:6', 'm:7', 'm:8', 'm:2']
    expect(
      ids
        .map((id) => item(id))
        .sort(compareFleetTranscriptItems)
        .map((entry) => entry.id)
    ).toEqual(['m:1', 'm:2', 'm:4', 'm:6', 'm:7', 'm:8', 'm:10', 'm:18'])
    expect(compareFleetTranscriptItems(item('m:9', '2026-09-24T21:29:46.000Z'), item('m:10'))).toBeGreaterThan(0)
    // Different messages (or other ids) with the same time still get one stable order.
    expect(compareFleetTranscriptItems(item('input:b'), item('input:a'))).toBeGreaterThan(0)
    expect(compareFleetTranscriptItems(item('a:2'), item('b:10'))).toBeLessThan(0)
    expect(compareFleetTranscriptItems(item('m:3'), item('m:3'))).toBe(0)
  })

  it('derives valid and deduplicated bot slugs', () => {
    expect(deriveBotId('  São Paulo — Scout  ', [])).toBe('sao-paulo-scout')
    expect(deriveBotId('!?', ['bot'])).toBe('bot-2')
    const long = 'abcdefghijklmnopqrstuvwxyz1234567890'
    expect(deriveBotId(long, [long.slice(0, 32)])).toBe('abcdefghijklmnopqrstuvwxyz1234-2')
    expect(deriveBotId('A', ['a', 'a-2'])).toBe('a-3')
  })

  it('allows only safe fleet origins', () => {
    for (const url of [
      'https://example.com',
      'http://127.250.0.1:7443/',
      'http://[::1]',
      'http://localhost',
      'http://100.127.255.255',
      'http://bot.tail.ts.net',
    ]) {
      expect(isAllowedFleetUrl(url).ok).toBe(true)
    }
    for (const url of [
      'http://100.128.0.1',
      'http://192.168.1.2',
      'http://ts.net',
      'https://user:pass@example.com',
      'https://@example.com',
      'https://example.com/path',
      'https://example.com?',
      'https://example.com/#x',
    ]) {
      expect(isAllowedFleetUrl(url).ok).toBe(false)
    }
    expect(isAllowedFleetUrl('https://example.com/')).toEqual({ ok: true, origin: 'https://example.com' })
  })

  it('normalizes Crockford codes and makes single-line previews', () => {
    expect(normalizePairingCode('oill-abcd')).toBe('0111ABCD')
    expect(formatPairingCode('oill abcd')).toBe('0111-ABCD')
    expect(normalizePairingCode('U123-ABCD')).toBeNull()
    expect(summarizeText(' one\n two   three ', 9)).toBe('one two…')
    expect(summarizeText('hello', 1)).toBe('…')
  })
})

describe('memory and routine history contracts', () => {
  it('accepts owner memory entries and rejects oversized content', () => {
    const entry = {
      id: 'om-1',
      content: 'Prefer short answers.',
      status: 'active',
      author: { kind: 'bot', botId: 'scout', name: 'Scout' },
      origin: 'owner',
      replacesId: null,
      replacedById: null,
      createdAt: '2026-09-25T10:00:00.000Z',
      updatedAt: '2026-09-25T10:00:00.000Z',
    }
    expect(fleetOwnerMemorySchema.parse({ revision: 3, activeChars: 21, entries: [entry] }).entries[0].author).toEqual({
      kind: 'bot',
      botId: 'scout',
      name: 'Scout',
    })
    expect(fleetOwnerMemoryEntrySchema.safeParse({ ...entry, content: 'x'.repeat(501) }).success).toBe(false)
    expect(fleetOwnerMemoryPatchRequestSchema.safeParse({}).success).toBe(false)
    expect(
      fleetInternalOwnerMemorySaveRequestSchema.parse({
        content: 'Lives in São Paulo.',
        origin: 'auto',
        idempotencyKey: randomUUID(),
      }).origin
    ).toBe('auto')
  })
  it('carries routine runs and keeps older instance events valid', () => {
    const input = fleetInstanceInputSchema.parse({
      idempotencyKey: randomUUID(),
      text: 'Check prices',
      source: 'routine',
      attachments: [],
      routine: {
        id: 'r1',
        title: 'Prices',
        runId: 'run-1',
        previousRuns: [
          {
            at: '2026-09-24T09:00:00.000Z',
            status: 'completed',
            summary: 'Checked 3 stores',
            pending: null,
            notes: 'Amazon was down',
          },
        ],
      },
    })
    expect(input.routine?.previousRuns?.[0].notes).toBe('Amazon was down')
    const old = fleetInstanceEventSchema.parse({
      seq: 1,
      at: '2026-09-25T10:00:00.000Z',
      type: 'turn.finished',
      outcome: 'completed',
      summary: 'ok',
    })
    expect(old).toMatchObject({ inputId: null, text: null, source: null })
    expect(
      fleetInstanceEventSchema.parse({
        seq: 2,
        at: old.at,
        type: 'turn.finished',
        source: 'routine',
        outcome: 'failed',
        summary: null,
      })
    ).toMatchObject({ source: 'routine' })
    expect(
      fleetInstanceEventSchema.safeParse({
        seq: 2,
        at: old.at,
        type: 'turn.finished',
        source: 'cron',
        outcome: 'failed',
        summary: null,
      }).success
    ).toBe(false)
    expect(fleetRoutineRunReportSchema.safeParse({ summary: '', pending: null, notes: null }).success).toBe(false)
  })
  it('declares the new routes and events', () => {
    expect(FLEET_GATEWAY_ROUTES.ownerMemoryList.path).toBe('/v1/owner-memory')
    expect(FLEET_GATEWAY_ROUTES.botRoutineRuns.path).toBe('/v1/bots/:id/routines/:rid/runs')
    expect(FLEET_GATEWAY_ROUTES.botMemoryPatch.method).toBe('PATCH')
    expect(FLEET_GATEWAY_ROUTES.botMessagePatch.method).toBe('PATCH')
    expect(FLEET_GATEWAY_ROUTES.botMessagePatch.path).toBe('/v1/bots/:id/messages/:inputId')
    expect(FLEET_INSTANCE_ROUTES.botInputPatch.method).toBe('PATCH')
    expect(FLEET_GATEWAY_ROUTES.botMessagePatch.body.safeParse({ text: 'Edited' }).success).toBe(true)
    expect(FLEET_GATEWAY_ROUTES.botMessagePatch.body.safeParse({ move: 'up' }).success).toBe(true)
    expect(FLEET_GATEWAY_ROUTES.botMessagePatch.body.safeParse({}).success).toBe(false)
    expect(FLEET_GATEWAY_ROUTES.botMessagePatch.body.safeParse({ move: 'left' }).success).toBe(false)
    expect(FLEET_INTERNAL_ROUTES.routineRunReport.path).toBe('/internal/v1/routines/:rid/runs/:runId/report')
    expect(FLEET_INSTANCE_ROUTES.memoriesList.path).toBe('/v1/memories')
    expect(
      fleetGatewayEventSchema.parse({ type: 'owner_memory.updated', at: '2026-09-25T10:00:00.000Z', revision: 4 }).type
    ).toBe('owner_memory.updated')
    expect(fleetActivityKindSchema.options).toEqual(
      expect.arrayContaining(['owner_memory_saved', 'owner_memory_forgotten'])
    )
  })
})

describe('bot provisioning contracts', () => {
  const apiKey = { type: 'api-key', kind: 'openai', name: 'Test', key: 'synthetic', baseURL: null }
  it('accepts transferable accounts and rejects extra fields, excess items and missing expiry', () => {
    const items = [
      apiKey,
      { type: 'github-copilot', label: 'Test', token: 'synthetic' },
      { type: 'cursor', label: 'Test', apiKey: 'synthetic', expiresAt: null },
    ]
    expect(provisioning.fleetAccountImportRequestSchema.parse({ items })).toEqual({ items })
    for (const items of [
      [{ ...apiKey, extra: 1 }],
      Array(51).fill(apiKey),
      [{ type: 'cursor', label: 'Test', apiKey: 'synthetic' }],
    ]) {
      expect(provisioning.fleetAccountImportRequestSchema.safeParse({ items }).success).toBe(false)
    }
  })
  it('validates login methods, slots and callback endpoints', () => {
    expect(provisioning.fleetLoginStartRequestSchema.parse({ kind: 'codex', method: 'device' }).slot).toBe('auto')
    expect(provisioning.fleetLoginStartRequestSchema.safeParse({ kind: 'grok', method: 'browser' }).success).toBe(false)
    expect(
      provisioning.fleetLoginStartRequestSchema.safeParse({ kind: 'codex', method: 'browser', slot: 'acc_x1' }).success
    ).toBe(true)
    expect(
      provisioning.fleetLoginStartRequestSchema.safeParse({ kind: 'codex', method: 'browser', slot: '../x' }).success
    ).toBe(false)
    const attempt = {
      loginId: 'l1',
      kind: 'codex',
      accountId: null,
      method: 'browser',
      state: 'pending',
      expiresAt: at,
      browser: { authUrl: 'https://auth.openai.com/oauth/authorize', callback: { port: 1455, path: '/auth/callback' } },
      device: null,
      manual: null,
      account: null,
      error: null,
    }
    expect(provisioning.fleetLoginAttemptSchema.parse(attempt)).toEqual(attempt)
    for (const callback of [
      { port: 80, path: '/auth/callback' },
      { port: 1455, path: '/a?b' },
    ]) {
      expect(
        provisioning.fleetLoginAttemptSchema.safeParse({ ...attempt, browser: { ...attempt.browser, callback } })
          .success
      ).toBe(false)
    }
  })
  it('bounds skill installs and requires MCP connection details', () => {
    const file = { path: 'SKILL.md', data: 'eA==', executable: false }
    expect(provisioning.fleetSkillInstallRequestSchema.parse({ name: 'test', files: [file] }).name).toBe('test')
    for (const input of [
      { name: 'My Skill', files: [file] },
      { name: 'test', files: Array(401).fill(file) },
      { name: 'test', files: [{ ...file, path: 'x'.repeat(241) }] },
    ]) {
      expect(provisioning.fleetSkillInstallRequestSchema.safeParse(input).success).toBe(false)
    }
    for (const transport of ['http', 'stdio'])
      expect(provisioning.fleetMcpServerImportSchema.safeParse({ name: 'x', transport, enabled: true }).success).toBe(
        false
      )
    const server = {
      name: 'x',
      transport: 'stdio',
      enabled: true,
      command: 'npx',
      args: ['-y', 'pkg'],
      env: { K: 'v' },
    }
    expect(provisioning.fleetMcpServerImportSchema.parse(server)).toEqual(server)
  })
  it('defaults feature flags for older peers and includes configuration activity', () => {
    expect(
      provisioning.fleetMetaResponseSchema.parse({
        protocol: 1,
        gatewayVersion: '1',
        botImage: 'i',
        botImageVersion: null,
      }).features
    ).toEqual([])
    expect(fleetBotSchema.parse(bot).capabilities).toEqual([])
    expect(fleetInstanceStatusSchema.parse(status).capabilities).toEqual([])
    expect(fleetActivityKindSchema.options).toContain('bot_configured')
  })
  it('announces features past those installed desktops read in a list they drop', () => {
    const features = Array.from({ length: provisioning.FLEET_META_FEATURES_LEGACY_MAX }, (_, index) => `f${index}`)
    const meta = { protocol: 1, gatewayVersion: '1', botImage: 'i', botImageVersion: null, features }
    const answer = { ...meta, moreFeatures: ['phones', 'f0'] }
    // What a desktop up to 0.18 parses: at most 20 features, and no field it does not know.
    const legacy = provisioning.fleetMetaResponseSchema.omit({ moreFeatures: true }).extend({
      features: z.array(z.string()).max(provisioning.FLEET_META_FEATURES_LEGACY_MAX),
    })
    expect(legacy.parse(answer)).toEqual(meta)
    const parsed = provisioning.fleetMetaResponseSchema.parse(answer)
    expect(provisioning.fleetMetaFeatures(parsed)).toEqual([...features, 'phones'])
    expect(provisioning.fleetMetaResponseSchema.parse(meta).moreFeatures).toEqual([])
  })
  it('names the installation in an id older peers drop and newer ones check', () => {
    const meta = { protocol: 1, gatewayVersion: '1', botImage: 'i', botImageVersion: null }
    const serverId = '11111111-2222-4333-8444-555555555555'
    expect(provisioning.fleetMetaResponseSchema.parse({ ...meta, serverId }).serverId).toBe(serverId)
    expect(provisioning.fleetMetaResponseSchema.parse(meta).serverId).toBeUndefined()
    expect(() => provisioning.fleetMetaResponseSchema.parse({ ...meta, serverId: 'not-an-id' })).toThrow()
    // What a desktop before it parses: the answer, without the field.
    const legacy = provisioning.fleetMetaResponseSchema.omit({ serverId: true })
    expect(legacy.parse({ ...meta, serverId })).not.toHaveProperty('serverId')
  })
  it('allows only provider sign-in URLs and extracts loopback redirects', () => {
    for (const [kind, url] of [
      ['codex', 'https://auth.openai.com/oauth/authorize?x=1'],
      ['codex', 'https://auth.openai.com/codex/device'],
      ['claude', 'https://claude.com/cai/oauth/authorize?code=true'],
      ['grok', 'https://accounts.x.ai/device?code=1'],
    ] as const)
      expect(provisioning.fleetLoginUrlAllowed(kind, url)).toBe(true)
    for (const [kind, url] of [
      ['codex', 'https://auth.openai.com.evil.io/'],
      ['claude', 'http://claude.com/'],
      ['grok', 'https://x.ai.evil.io/'],
      ['codex', 'https://user:pw@auth.openai.com/'],
    ] as const)
      expect(provisioning.fleetLoginUrlAllowed(kind, url)).toBe(false)
    expect(
      provisioning.fleetLoginCallbackFromAuthUrl(
        'https://claude.com/cai/oauth/authorize?redirect_uri=http%3A%2F%2Flocalhost%3A33749%2Fcallback'
      )
    ).toEqual({ port: 33749, path: '/callback' })
    expect(
      provisioning.fleetLoginCallbackFromAuthUrl(
        'https://claude.com/cai/oauth/authorize?redirect_uri=https://platform.claude.com/oauth/code/callback'
      )
    ).toBeNull()
  })
  it('declares matching gateway and instance provisioning routes', () => {
    const routes = [
      ['botAccountsList', 'accountsList', 'GET', '/accounts'],
      ['botAccountsImport', 'accountsImport', 'POST', '/accounts/import'],
      ['botSubscriptionRemove', 'subscriptionRemove', 'DELETE', '/subscriptions/:kind/:slot'],
      ['botLoginStart', 'loginStart', 'POST', '/logins'],
      ['botLoginGet', 'loginGet', 'GET', '/logins/:lid'],
      ['botLoginCallback', 'loginCallback', 'POST', '/logins/:lid/callback'],
      ['botLoginCode', 'loginCode', 'POST', '/logins/:lid/code'],
      ['botLoginCancel', 'loginCancel', 'DELETE', '/logins/:lid'],
      ['botSkillsList', 'skillsList', 'GET', '/skills'],
      ['botSkillInstall', 'skillInstall', 'POST', '/skills'],
      ['botSkillRemove', 'skillRemove', 'DELETE', '/skills/:name'],
      ['botMcpServersList', 'mcpServersList', 'GET', '/mcp-servers'],
      ['botMcpServersImport', 'mcpServersImport', 'POST', '/mcp-servers/import'],
      ['botMcpServerRemove', 'mcpServerRemove', 'DELETE', '/mcp-servers/:sid'],
    ] as const
    for (const [gateway, instance, method, path] of routes) {
      expect(FLEET_GATEWAY_ROUTES[gateway]).toMatchObject({ method, path: '/v1/bots/:id' + path })
      expect(FLEET_INSTANCE_ROUTES[instance]).toMatchObject({
        method,
        path: '/v1' + path,
        body: FLEET_GATEWAY_ROUTES[gateway].body,
        response: FLEET_GATEWAY_ROUTES[gateway].response,
      })
    }
  })
})

describe('environment contracts', () => {
  const GiB = 1024 ** 3
  const environment = {
    id: 'acme',
    name: 'Acme',
    lifecycle: 'running',
    setup: { step: 'ready', error: null, errorMessage: null },
    resources: { memoryBytes: 512, memoryLimitBytes: 4 * GiB, cpuPercent: 3, startedAt: at },
    memoryLimitBytes: 4 * GiB,
    appVersion: '0.9.3',
    botIds: ['scout', 'dev'],
    createdAt: at,
    updatedAt: at,
  }
  const expectRoute = (
    route: FleetRoute,
    method: FleetRoute['method'],
    path: string,
    body: FleetRoute['body'],
    response: FleetRoute['response']
  ) => {
    expect({ method: route.method, path: route.path }).toEqual({ method, path })
    expect(route.body).toBe(body)
    expect(route.response).toBe(response)
  }

  it('declares the feature, the limits, the environment display and the container variable', () => {
    expect(FLEET_ENVIRONMENTS_FEATURE).toBe('environments')
    expect(FLEET_ENVIRONMENT_LIMITS).toEqual({
      botsMax: 8,
      workspacesMax: 8,
      memoryLimitMinBytes: 2 * GiB,
      memoryLimitMaxBytes: 64 * GiB,
      cpuLimitMin: 0.5,
      cpuLimitMax: 64,
      idleStopMinutesMin: 15,
      idleStopMinutesMax: 10080,
    })
    expect(FLEET_ENVIRONMENT_DISPLAY).toEqual({ columns: 3, rows: 3, width: 3840, height: 2400 })
    expect(FLEET_BOT_ENV.environmentId).toBe('MAESTRLY_ENVIRONMENT_ID')
  })

  it('places the environment screen and the eight bot browsers on tiles of the environment display', () => {
    expect(fleetEnvironmentTile(0)).toEqual({ x: 0, y: 0, width: 1280, height: 800 })
    expect(fleetEnvironmentTile(4)).toEqual({ x: 1280, y: 800, width: 1280, height: 800 })
    expect(fleetEnvironmentTile(8)).toEqual({ x: 2560, y: 1600, width: 1280, height: 800 })
    for (const index of [9, -1, 1.5, Number.NaN]) expect(() => fleetEnvironmentTile(index)).toThrow(RangeError)
  })

  it('accepts environments with defaults for older peers and at most eight bots', () => {
    const parsed = fleetEnvironmentSchema.parse(environment)
    expect(parsed.capabilities).toEqual([])
    expect(parsed.resources).toEqual({ ...environment.resources, swapBytes: null, oomKills: null, limitOoms: null })
    expect(fleetBotSchema.shape.resources).toBe(fleetResourcesSchema)
    expect(fleetEnvironmentsResponseSchema.parse({ environments: [environment] }).environments).toHaveLength(1)
    const ids = Array.from({ length: 9 }, (_, index) => 'bot-' + index)
    expect(fleetEnvironmentSchema.safeParse({ ...environment, botIds: ids.slice(0, 8) }).success).toBe(true)
    expect(fleetEnvironmentSchema.safeParse({ ...environment, botIds: ids }).success).toBe(false)
    expect(fleetEnvironmentSchema.safeParse({ ...environment, id: 'Acme Corp' }).success).toBe(false)
    expect(fleetEnvironmentSchema.safeParse({ ...environment, memoryLimitBytes: null, appVersion: null }).success).toBe(
      true
    )
    for (const step of ['container', 'desktop', 'ready', 'failed'])
      expect(fleetEnvironmentSchema.safeParse({ ...environment, setup: { ...environment.setup, step } }).success).toBe(
        true
      )
    // Profiles belong to bots: an environment is set up once its desktop answers.
    expect(
      fleetEnvironmentSchema.safeParse({ ...environment, setup: { ...environment.setup, step: 'profile' } }).success
    ).toBe(false)
  })

  it('keeps archived environments and their bots in their own collection', () => {
    const archived = {
      id: 'acme',
      name: 'Acme',
      createdAt: at,
      archivedAt: at,
      files: 'kept',
      bots: [{ id: 'scout', name: 'Scout', role: 'Research', tint: '#336699' }],
    }
    expect(fleetArchivedEnvironmentsResponseSchema.parse({ environments: [archived] }).environments).toEqual([archived])
    expect(
      fleetArchivedEnvironmentsResponseSchema.safeParse({ environments: [{ ...archived, files: 'gone' }] }).success
    ).toBe(false)
    expect(
      fleetArchivedEnvironmentsResponseSchema.safeParse({
        environments: [{ ...archived, bots: [{ id: 'Bad Id', name: 'Scout', role: '', tint: '#336699' }] }],
      }).success
    ).toBe(false)
  })

  it('defaults the environment of bots, archived bots, owner memories and activity to null for older gateways', () => {
    const archivedBot = {
      id: 'scout',
      name: 'Scout',
      role: '',
      tint: '#336699',
      createdAt: at,
      archivedAt: at,
      files: 'kept',
    }
    const entry = {
      id: 'om-1',
      content: 'Prefers short answers.',
      status: 'active',
      author: { kind: 'owner' },
      origin: null,
      replacesId: null,
      replacedById: null,
      createdAt: at,
      updatedAt: at,
    }
    const activity = { seq: 1, at, botId: 'scout', kind: 'bot_started', summary: null, data: {} }
    const cases = [
      [fleetBotSchema, bot],
      [fleetArchivedBotSchema, archivedBot],
      [fleetOwnerMemoryEntrySchema, entry],
      [fleetActivityEntrySchema, activity],
    ] as const
    for (const [schema, value] of cases) {
      expect(schema.parse(value).environmentId).toBeNull()
      expect(schema.parse({ ...value, environmentId: 'acme' }).environmentId).toBe('acme')
      expect(schema.safeParse({ ...value, environmentId: 'Acme Corp' }).success).toBe(false)
    }
  })

  it('records environment activity and announces environment changes', () => {
    const kinds = [
      'environment_created',
      'environment_started',
      'environment_stopped',
      'environment_restarted',
      'environment_archived',
      'environment_restored',
      'environment_deleted',
    ]
    expect(fleetActivityKindSchema.options).toEqual(expect.arrayContaining(kinds))
    for (const kind of kinds)
      expect(
        fleetActivityEntrySchema.parse({
          seq: 2,
          at,
          botId: null,
          environmentId: 'acme',
          kind,
          summary: 'Acme',
          data: {},
        })
      ).toMatchObject({ kind, botId: null, environmentId: 'acme' })
    expect(fleetGatewayEventSchema.parse({ type: 'environment.updated', at, environment })).toMatchObject({
      type: 'environment.updated',
      environment: { id: 'acme', capabilities: [] },
    })
    expect(fleetGatewayEventSchema.parse({ type: 'environment.removed', at, environmentId: 'acme' })).toEqual({
      type: 'environment.removed',
      at,
      environmentId: 'acme',
    })
    expect(
      fleetGatewayEventSchema.safeParse({ type: 'environment.removed', at, environmentId: 'Acme Corp' }).success
    ).toBe(false)
  })

  it('bounds environment memory limits to whole bytes from 2 to 64 GiB', () => {
    for (const bytes of [1 * GiB, 65 * GiB, 2 * GiB - 1, 64 * GiB + 1, 4 * GiB + 0.5, -GiB])
      expect(fleetMemoryLimitSchema.safeParse(bytes).success, String(bytes)).toBe(false)
    for (const bytes of [2 * GiB, 4 * GiB, 64 * GiB]) expect(fleetMemoryLimitSchema.parse(bytes)).toBe(bytes)
    const request = { name: 'Acme', idempotencyKey: key }
    expect(fleetCreateEnvironmentRequestSchema.parse(request)).toEqual({
      ...request,
      memoryLimitBytes: null,
      kind: 'bots',
      cpuLimit: null,
      idleStopMinutes: null,
      tint: null,
    })
    expect(fleetCreateEnvironmentRequestSchema.parse({ ...request, memoryLimitBytes: 4 * GiB }).memoryLimitBytes).toBe(
      4 * GiB
    )
    for (const memoryLimitBytes of [1 * GiB, 65 * GiB])
      expect(fleetCreateEnvironmentRequestSchema.safeParse({ ...request, memoryLimitBytes }).success).toBe(false)
    expect(fleetCreateEnvironmentRequestSchema.safeParse({ ...request, name: '' }).success).toBe(false)
    expect(fleetCreateEnvironmentRequestSchema.safeParse({ name: 'Acme' }).success).toBe(false)
  })

  it('patches the name or the memory limit of an environment, and refuses an empty patch', () => {
    expect(fleetPatchEnvironmentRequestSchema.safeParse({}).success).toBe(false)
    expect(fleetPatchEnvironmentRequestSchema.parse({ name: 'Acme 2' })).toEqual({ name: 'Acme 2' })
    expect(fleetPatchEnvironmentRequestSchema.parse({ memoryLimitBytes: null })).toEqual({ memoryLimitBytes: null })
    expect(fleetPatchEnvironmentRequestSchema.parse({ memoryLimitBytes: 8 * GiB })).toEqual({
      memoryLimitBytes: 8 * GiB,
    })
    for (const patch of [{ memoryLimitBytes: 1 * GiB }, { memoryLimitBytes: 65 * GiB }, { name: '' }])
      expect(fleetPatchEnvironmentRequestSchema.safeParse(patch).success).toBe(false)
  })

  it('gives environments a default compaction model and tells where a bot takes its model from', () => {
    const compaction = {
      providerId: 'prov_test',
      modelId: 'model-a',
      reasoning: null,
      fastMode: false,
      intervalTokens: 100_000,
    }
    expect(FLEET_ENVIRONMENT_COMPACTION_FEATURE).toBe('environment-compaction')
    expect(fleetEnvironmentSchema.parse(environment).compaction).toBeNull()
    expect(fleetEnvironmentSchema.parse({ ...environment, compaction }).compaction).toEqual(compaction)
    expect(
      fleetEnvironmentSchema.safeParse({ ...environment, compaction: { ...compaction, intervalTokens: 1 } }).success
    ).toBe(false)
    expect(fleetBotSchema.parse(bot).compactionSource).toBeNull()
    for (const compactionSource of ['bot', 'environment'] as const)
      expect(fleetBotSchema.parse({ ...bot, compaction, compactionSource }).compactionSource).toBe(compactionSource)
    expect(fleetBotSchema.safeParse({ ...bot, compactionSource: 'global' }).success).toBe(false)
    expect(fleetPatchEnvironmentRequestSchema.parse({ compaction: null })).toEqual({ compaction: null })
    expect(fleetPatchEnvironmentRequestSchema.parse({ compaction })).toEqual({ compaction })
    expect(fleetPatchEnvironmentRequestSchema.safeParse({}).success).toBe(false)
    expect(
      fleetPatchEnvironmentRequestSchema.safeParse({ compaction: { ...compaction, intervalTokens: 1 } }).success
    ).toBe(false)
    expect(fleetPatchBotRequestSchema.parse({ compaction: null })).toEqual({ compaction: null })
    expectRoute(
      FLEET_GATEWAY_ROUTES.environmentSelections,
      'GET',
      '/v1/environments/:eid/selections',
      null,
      fleetSelectionsResponseSchema
    )
    expectRoute(
      FLEET_INSTANCE_ROUTES.environmentSelections,
      'GET',
      '/v1/environment/selections',
      null,
      fleetSelectionsResponseSchema
    )
  })

  it('lets a compaction config cap the conversation context window, absent meaning the model window', () => {
    const compaction = {
      providerId: 'prov_test',
      modelId: 'model-a',
      reasoning: null,
      fastMode: false,
      intervalTokens: 100_000,
    }
    expect(FLEET_CONTEXT_LIMIT_FEATURE).toBe('context-limit')
    // Configs stored and sent before the limit parse unchanged.
    expect(fleetCompactionConfigSchema.parse(compaction)).toEqual(compaction)
    for (const contextLimitTokens of [
      null,
      FLEET_COMPACTION_LIMITS.contextLimitTokensMin,
      300_000,
      FLEET_COMPACTION_LIMITS.contextLimitTokensMax,
    ])
      expect(fleetCompactionConfigSchema.parse({ ...compaction, contextLimitTokens }).contextLimitTokens).toBe(
        contextLimitTokens
      )
    for (const contextLimitTokens of [
      FLEET_COMPACTION_LIMITS.contextLimitTokensMin - 1,
      FLEET_COMPACTION_LIMITS.contextLimitTokensMax + 1,
      150_000.5,
      0,
    ])
      expect(
        fleetCompactionConfigSchema.safeParse({ ...compaction, contextLimitTokens }).success,
        String(contextLimitTokens)
      ).toBe(false)
    const limited = { ...compaction, contextLimitTokens: 300_000 }
    expect(fleetPatchBotRequestSchema.parse({ compaction: limited })).toEqual({ compaction: limited })
    expect(fleetPatchEnvironmentRequestSchema.parse({ compaction: limited })).toEqual({ compaction: limited })
    expect(
      fleetInstanceProfileSchema.parse({
        botId: 'scout',
        name: 'Scout',
        instructions: '',
        ceiling: 'ask',
        selection: null,
        compaction: limited,
        gateway: { peersEnabled: false },
      }).compaction
    ).toEqual(limited)
  })

  it('creates a bot in an existing or a new environment, never both, and accepts older requests', () => {
    const request = { name: 'Scout', instructions: '', ceiling: 'ask', talksTo: [], idempotencyKey: key }
    expect(fleetCreateBotRequestSchema.parse(request)).toStrictEqual(request)
    expect(fleetCreateBotRequestSchema.parse({ ...request, environmentId: 'acme' }).environmentId).toBe('acme')
    expect(fleetCreateBotRequestSchema.parse({ ...request, environment: { name: 'Acme' } }).environment).toEqual({
      name: 'Acme',
      memoryLimitBytes: null,
    })
    expect(
      fleetCreateBotRequestSchema.parse({ ...request, environment: { name: 'Acme', memoryLimitBytes: 4 * GiB } })
        .environment
    ).toEqual({ name: 'Acme', memoryLimitBytes: 4 * GiB })
    for (const change of [
      { environmentId: 'acme', environment: { name: 'Acme' } },
      { environmentId: 'Acme Corp' },
      { environment: { name: '' } },
      { environment: { name: 'Acme', memoryLimitBytes: 1 * GiB } },
      { environment: { name: 'Acme', memoryLimitBytes: 65 * GiB } },
    ])
      expect(fleetCreateBotRequestSchema.safeParse({ ...request, ...change }).success, JSON.stringify(change)).toBe(
        false
      )
  })

  it('names the screen surface of a bot ticket, the browser by default', () => {
    expect(fleetScreenSurfaceSchema.options).toEqual(['browser', 'apps'])
    expect(fleetScreenTicketRequestSchema.parse({ mode: 'view' })).toEqual({ mode: 'view', surface: 'browser' })
    expect(fleetScreenTicketRequestSchema.parse({ mode: 'control', surface: 'apps' })).toEqual({
      mode: 'control',
      surface: 'apps',
    })
    expect(fleetScreenTicketRequestSchema.safeParse({ mode: 'view', surface: 'environment' }).success).toBe(false)
    // A phone names the Origin its WebSocket sends, written as WebSockets write it.
    expect(fleetScreenTicketRequestSchema.parse({ mode: 'view', origin: 'https://bots.example.dev' })).toEqual({
      mode: 'view',
      surface: 'browser',
      origin: 'https://bots.example.dev',
    })
    for (const origin of ['https://bots.example.dev/', 'https://Bots.example.dev', 'https://bots.example.dev/a', 'x'])
      expect(fleetScreenTicketRequestSchema.safeParse({ mode: 'view', origin }).success).toBe(false)
    expect(fleetEnvironmentScreenTicketRequestSchema.parse({ mode: 'control' })).toEqual({ mode: 'control' })
    expect(fleetEnvironmentScreenTicketRequestSchema.safeParse({ mode: 'drive' }).success).toBe(false)
  })

  it('scopes owner memory: global by default, per environment on request, from the token for bots', () => {
    const create = { content: 'Uses the Acme VPN.', idempotencyKey: key }
    expect(fleetOwnerMemoryCreateRequestSchema.parse(create)).toEqual({ ...create, environmentId: null })
    expect(fleetOwnerMemoryCreateRequestSchema.parse({ ...create, environmentId: 'acme' }).environmentId).toBe('acme')
    expect(fleetOwnerMemoryCreateRequestSchema.safeParse({ ...create, environmentId: 'Acme Corp' }).success).toBe(false)
    // A bot's entries belong to its environment: the gateway derives it from the bot's token, never from the body.
    expect(Object.keys(fleetInternalOwnerMemorySaveRequestSchema.shape)).not.toContain('environmentId')
    expect(
      fleetInternalOwnerMemorySaveRequestSchema.parse({ ...create, environmentId: 'other', origin: 'auto' })
    ).toStrictEqual({ ...create, origin: 'auto' })
    expect(fleetInternalOwnerMemorySaveRequestSchema.safeParse(create).success).toBe(false)
    // Making an entry global, or moving it to an environment, is a change of its own.
    expect(fleetOwnerMemoryPatchRequestSchema.parse({ environmentId: null })).toEqual({ environmentId: null })
    expect(fleetOwnerMemoryPatchRequestSchema.parse({ environmentId: 'acme' })).toEqual({ environmentId: 'acme' })
    expect(fleetOwnerMemoryPatchRequestSchema.safeParse({}).success).toBe(false)
    expect(fleetOwnerMemoryPatchRequestSchema.safeParse({ environmentId: 'Acme Corp' }).success).toBe(false)
  })

  it('installs bots into an environment instance and reports every bot of it', () => {
    const profile = {
      botId: 'scout',
      name: 'Scout',
      instructions: '',
      ceiling: 'ask',
      selection: null,
      gateway: { peersEnabled: true },
    }
    const install = { profile, slot: 1, gatewayToken: 'g'.repeat(16) }
    expect(fleetInstanceBotInstallSchema.parse(install)).toEqual({
      ...install,
      profile: {
        ...profile,
        compaction: null,
        gateway: { ...profile.gateway, artifactsEnabled: false, desktopBridgeEnabled: false },
      },
    })
    expect(fleetInstanceBotInstallSchema.parse({ ...install, slot: 8, gatewayToken: 'g'.repeat(200) }).slot).toBe(8)
    expect(fleetInstanceBotInstallSchema.parse(install).paused).toBeUndefined()
    expect(fleetInstanceBotInstallSchema.parse({ ...install, paused: true }).paused).toBe(true)
    expect(fleetInstanceBotInstallSchema.parse({ ...install, paused: false }).paused).toBe(false)
    expect(fleetInstanceBotInstallSchema.parse(install).takeover).toBeUndefined()
    expect(fleetInstanceBotInstallSchema.parse({ ...install, takeover: true }).takeover).toBe(true)
    for (const change of [
      { slot: 0 },
      { slot: 9 },
      { slot: 1.5 },
      { gatewayToken: 'g'.repeat(15) },
      { gatewayToken: 'g'.repeat(201) },
      { paused: 'true' },
      { takeover: 'true' },
    ])
      expect(fleetInstanceBotInstallSchema.safeParse({ ...install, ...change }).success, JSON.stringify(change)).toBe(
        false
      )
    const environmentStatus = {
      environmentId: 'acme',
      appVersion: '0.9.3',
      protocol: 1,
      ready: true,
      bots: [{ botId: 'scout', slot: 1, status }],
    }
    const parsed = fleetInstanceEnvironmentStatusSchema.parse(environmentStatus)
    expect(parsed.capabilities).toEqual([])
    expect(parsed.bots[0]).toMatchObject({ botId: 'scout', slot: 1, status: { capabilities: [], lastEventSeq: 3 } })
    expect(
      fleetInstanceEnvironmentStatusSchema.parse({
        ...environmentStatus,
        environmentId: null,
        capabilities: [FLEET_ENVIRONMENTS_FEATURE],
      }).capabilities
    ).toEqual(['environments'])
    for (const change of [
      { bots: [{ botId: 'scout', slot: 0, status }] },
      { protocol: 2 },
      { environmentId: 'Bad Id' },
    ])
      expect(fleetInstanceEnvironmentStatusSchema.safeParse({ ...environmentStatus, ...change }).success).toBe(false)
    const health = { ok: true, appVersion: '0.9.3', protocol: 1, ready: true }
    expect(fleetInstanceHealthSchema.parse(health).capabilities).toEqual([])
    expect(fleetInstanceHealthSchema.parse({ ...health, capabilities: ['environments'] }).capabilities).toEqual([
      'environments',
    ])
  })

  it('tags every instance event with its bot, null from older instances', () => {
    const events = [
      { seq: 1, at, type: 'status', status },
      { seq: 2, at, type: 'transcript.upsert', item: transcript },
      { seq: 3, at, type: 'turn.finished', outcome: 'completed', summary: null },
      { seq: 4, at, type: 'reset' },
    ]
    for (const event of events) {
      expect(fleetInstanceEventSchema.parse(event).botId, event.type).toBeNull()
      expect(fleetInstanceEventSchema.parse({ ...event, botId: 'scout' }).botId).toBe('scout')
      expect(fleetInstanceEventSchema.safeParse({ ...event, botId: 'Bad Id' }).success).toBe(false)
    }
  })

  it('declares the environment routes of the gateway', () => {
    const environmentPath = '/v1/environments/:eid'
    const routes = FLEET_GATEWAY_ROUTES
    expectRoute(routes.environmentsList, 'GET', '/v1/environments', null, fleetEnvironmentsResponseSchema)
    expectRoute(
      routes.environmentsCreate,
      'POST',
      '/v1/environments',
      fleetCreateEnvironmentRequestSchema,
      fleetEnvironmentSchema
    )
    expectRoute(routes.environmentGet, 'GET', environmentPath, null, fleetEnvironmentSchema)
    expectRoute(
      routes.environmentPatch,
      'PATCH',
      environmentPath,
      fleetPatchEnvironmentRequestSchema,
      fleetEnvironmentSchema
    )
    for (const [key, action] of [
      ['environmentStart', 'start'],
      ['environmentStop', 'stop'],
      ['environmentRestart', 'restart'],
      ['environmentArchive', 'archive'],
    ] as const)
      expectRoute(routes[key], 'POST', environmentPath + '/' + action, null, fleetEnvironmentSchema)
    expectRoute(
      routes.archivedEnvironmentsList,
      'GET',
      '/v1/archived-environments',
      null,
      fleetArchivedEnvironmentsResponseSchema
    )
    expectRoute(
      routes.archivedEnvironmentRestore,
      'POST',
      '/v1/archived-environments/:eid/restore',
      null,
      fleetEnvironmentSchema
    )
    expectRoute(routes.archivedEnvironmentDelete, 'DELETE', '/v1/archived-environments/:eid', null, null)
    expectRoute(
      routes.environmentScreenTicket,
      'POST',
      environmentPath + '/screen-tickets',
      fleetEnvironmentScreenTicketRequestSchema,
      fleetScreenTicketResponseSchema
    )
    expectRoute(routes.environmentUiOpen, 'POST', environmentPath + '/ui/open', fleetUiOpenRequestSchema, null)
    expect(routes.botScreenTicket.body).toBe(fleetScreenTicketRequestSchema)
  })

  it('reports environment updates, who blocks them, and the routes that schedule or cancel them', () => {
    expect(FLEET_ENVIRONMENT_UPDATES_FEATURE).toBe('environment-updates')
    expect(fleetEnvironmentSchema.parse(environment).update).toBeNull()
    const update = { available: true, pendingSince: '2026-09-29T10:00:00.000Z' }
    expect(fleetEnvironmentSchema.parse({ ...environment, update }).update).toEqual(update)
    expect(
      fleetEnvironmentSchema.parse({ ...environment, update: { available: false, pendingSince: null } }).update
    ).toEqual({ available: false, pendingSince: null })
    expect(fleetEnvironmentSchema.safeParse({ ...environment, update: { available: 'yes' } }).success).toBe(false)
    for (const status of ['working', 'waiting', 'human'] as const) expect(fleetBotBlocksUpdate({ status })).toBe(true)
    for (const status of ['idle', 'paused', 'setup', 'starting', 'offline'] as const)
      expect(fleetBotBlocksUpdate({ status })).toBe(false)
    const routes = FLEET_GATEWAY_ROUTES
    expectRoute(
      routes.environmentUpdate,
      'POST',
      '/v1/environments/:eid/update',
      fleetEnvironmentUpdateRequestSchema,
      fleetEnvironmentSchema
    )
    expectRoute(routes.environmentUpdateCancel, 'DELETE', '/v1/environments/:eid/update', null, fleetEnvironmentSchema)
    for (const when of ['idle', 'now'] as const)
      expect(fleetEnvironmentUpdateRequestSchema.parse({ when })).toEqual({ when })
    expect(() => routes.environmentUpdate.body.parse({ when: 'later' })).toThrow()
    expect(fleetEnvironmentUpdateRequestSchema.safeParse({}).success).toBe(false)
  })

  it('reports the runtime versions of an environment and the routes that check them', () => {
    expect(FLEET_RUNTIME_UPDATES_FEATURE).toBe('runtime-updates')
    expect(FLEET_RUNTIME_IDS).toEqual(['claude-code', 'codex', 'antigravity-acp'])
    expect(fleetEnvironmentSchema.parse(environment).runtimes).toBeNull()
    expect(fleetInstanceStatusSchema.parse(status).runtimes).toBeNull()
    const claude = {
      id: 'claude-code',
      version: '2.1.285',
      source: 'image',
      automatic: true,
      state: 'available',
      availableVersion: '2.1.290',
      lastCheckedAt: '2026-09-29T10:00:00.000Z',
      error: null,
    } as const
    // An image that predates the pending version reports none.
    const reported = { ...claude, pendingVersion: null }
    expect(fleetRuntimeInfoSchema.parse(claude)).toEqual(reported)
    expect(fleetEnvironmentSchema.parse({ ...environment, runtimes: [claude] }).runtimes).toEqual([reported])
    expect(fleetInstanceStatusSchema.parse({ ...status, runtimes: [claude] }).runtimes).toEqual([reported])
    const switching = { ...claude, id: 'codex', version: '0.155.1', pendingVersion: '0.160.0' } as const
    expect(fleetRuntimeInfoSchema.parse(switching)).toEqual(switching)
    expect(fleetRuntimeInfoSchema.safeParse({ ...claude, pendingVersion: 'x'.repeat(41) }).success).toBe(false)
    expect(fleetRuntimeInfoSchema.safeParse({ ...claude, state: 'unknown' }).success).toBe(false)
    expect(fleetRuntimeInfoSchema.safeParse({ ...claude, id: 'copilot' }).success).toBe(false)
    expect(fleetRuntimeInfoSchema.safeParse({ ...claude, source: 'system' }).success).toBe(false)
    expectRoute(
      FLEET_INSTANCE_ROUTES.runtimesCheck,
      'POST',
      '/v1/runtimes/check',
      null,
      fleetRuntimesCheckResponseSchema
    )
    expect(fleetRuntimesCheckResponseSchema.parse({ ok: true })).toEqual({ ok: true })
    expectRoute(
      FLEET_GATEWAY_ROUTES.environmentRuntimesCheck,
      'POST',
      '/v1/environments/:eid/runtimes/check',
      null,
      fleetEnvironmentSchema
    )
  })

  it('mirrors every bot provisioning route on the environment', () => {
    const pairs = [
      ['botApiKeyAccountAdd', 'environmentApiKeyAccountAdd'],
      ['botAccountRemove', 'environmentAccountRemove'],
      ['botAccountsList', 'environmentAccountsList'],
      ['botAccountsImport', 'environmentAccountsImport'],
      ['botSubscriptionRemove', 'environmentSubscriptionRemove'],
      ['botLoginStart', 'environmentLoginStart'],
      ['botLoginGet', 'environmentLoginGet'],
      ['botLoginCallback', 'environmentLoginCallback'],
      ['botLoginCode', 'environmentLoginCode'],
      ['botLoginCancel', 'environmentLoginCancel'],
      ['botSkillsList', 'environmentSkillsList'],
      ['botSkillInstall', 'environmentSkillInstall'],
      ['botSkillRemove', 'environmentSkillRemove'],
      ['botMcpServersList', 'environmentMcpServersList'],
      ['botMcpServersImport', 'environmentMcpServersImport'],
      ['botMcpServerRemove', 'environmentMcpServerRemove'],
    ] as const
    expect(pairs).toHaveLength(16)
    for (const [botKey, environmentKey] of pairs) {
      const botRoute: FleetRoute = FLEET_GATEWAY_ROUTES[botKey]
      expect(botRoute.path.startsWith('/v1/bots/:id/'), botKey).toBe(true)
      expectRoute(
        FLEET_GATEWAY_ROUTES[environmentKey],
        botRoute.method,
        botRoute.path.replace('/v1/bots/:id/', '/v1/environments/:eid/'),
        botRoute.body,
        botRoute.response
      )
    }
  })

  it('scopes instance bot routes under the bot and keeps the legacy single-bot routes', () => {
    const legacy = [
      'selections',
      'memoriesList',
      'memoryPatch',
      'memoryDelete',
      'transcript',
      'image',
      'inputSend',
      'inputDelete',
      'inputEdit',
      'turnCancel',
      'interactionResolve',
      'hold',
      'holdRelease',
      'conversationCall',
    ] as const
    const routes: Record<string, FleetRoute> = FLEET_INSTANCE_ROUTES
    for (const key of legacy) {
      const botKey = 'bot' + key[0].toUpperCase() + key.slice(1)
      expect(routes[botKey], botKey).toBeDefined()
      expectRoute(
        routes[botKey],
        routes[key].method,
        '/v1/bots/:botId' + routes[key].path.slice('/v1'.length),
        routes[key].body,
        routes[key].response
      )
    }
    expectRoute(
      FLEET_INSTANCE_ROUTES.environmentStatus,
      'GET',
      '/v1/environment/status',
      null,
      fleetInstanceEnvironmentStatusSchema
    )
    expectRoute(
      FLEET_INSTANCE_ROUTES.botInstall,
      'PUT',
      '/v1/bots/:botId',
      fleetInstanceBotInstallSchema,
      fleetInstanceStatusSchema
    )
    expectRoute(FLEET_INSTANCE_ROUTES.botUninstall, 'DELETE', '/v1/bots/:botId', null, null)
    expectRoute(FLEET_INSTANCE_ROUTES.botStatus, 'GET', '/v1/bots/:botId/status', null, fleetInstanceStatusSchema)
    expectRoute(FLEET_INSTANCE_ROUTES.botScreenView, 'GET', '/v1/bots/:botId/screen/:surface/view', null, null)
    expectRoute(FLEET_INSTANCE_ROUTES.botScreenControl, 'GET', '/v1/bots/:botId/screen/:surface/control', null, null)
    expectRoute(FLEET_INSTANCE_ROUTES.environmentScreenView, 'GET', '/v1/screen/environment/view', null, null)
    expectRoute(FLEET_INSTANCE_ROUTES.environmentScreenControl, 'GET', '/v1/screen/environment/control', null, null)
    // Gateways keep calling instances without the capability on their legacy routes.
    expectRoute(
      FLEET_INSTANCE_ROUTES.profile,
      'PUT',
      '/v1/profile',
      fleetInstanceProfileSchema,
      fleetInstanceStatusSchema
    )
    expectRoute(FLEET_INSTANCE_ROUTES.status, 'GET', '/v1/status', null, fleetInstanceStatusSchema)
    // Screens stream as video only from environment images: the single-bot screen routes are gone.
    expect('screenView' in FLEET_INSTANCE_ROUTES).toBe(false)
    expect('screenControl' in FLEET_INSTANCE_ROUTES).toBe(false)
  })

  it('reaches exactly one route of its method from every concrete path, in every route family', () => {
    const values = [
      'archived',
      'archived-bots',
      'archived-environments',
      'environments',
      'environment',
      'bots',
      'restore',
      'status',
      'screen',
      'browser',
      'apps',
      'view',
      'control',
      'x',
    ]
    const pattern = (path: string) => new RegExp('^' + path.replace(/:[A-Za-z][A-Za-z0-9_]*/g, '[^/]+') + '$')
    const families: Record<string, FleetRoute>[] = [FLEET_GATEWAY_ROUTES, FLEET_INSTANCE_ROUTES, FLEET_INTERNAL_ROUTES]
    for (const family of families) {
      const routes = Object.entries(family)
      for (const [name, route] of routes)
        for (const value of values) {
          const concrete = route.path.replace(/:[A-Za-z][A-Za-z0-9_]*/g, value)
          const matches = routes.filter(
            ([, other]) => other.method === route.method && pattern(other.path).test(concrete)
          )
          expect(
            matches.map(([match]) => match),
            `${name} ${concrete}`
          ).toEqual([name])
        }
    }
  })
})

describe('desktop bridge contracts', () => {
  const expectRoute = (
    route: FleetRoute,
    method: FleetRoute['method'],
    path: string,
    body: FleetRoute['body'],
    response: FleetRoute['response']
  ) => {
    expect({ method: route.method, path: route.path }).toEqual({ method, path })
    expect(route.body).toBe(body)
    expect(route.response).toBe(response)
  }
  const at = '2026-10-05T10:00:00.000Z'
  const link = { desktopId: 'dsk_0123456789abcdefABCD', name: 'MacBook', online: true, lastSeenAt: null, linkedAt: at }

  it('names the feature, the stream parameter and the limits', () => {
    expect(provisioning.FLEET_DESKTOP_BRIDGE_FEATURE).toBe('desktop-bridge')
    expect(provisioning.FLEET_DESKTOP_BRIDGE_QUERY).toBe('desktopBridge')
    // A wait for conversation events takes up to 20 seconds on the Mac; the gateway waits a little longer.
    expect(provisioning.FLEET_DESKTOP_BRIDGE_LIMITS.callTimeoutMs).toBeGreaterThan(20_000)
    expect(provisioning.FLEET_DESKTOP_BRIDGE_LIMITS.inputBytesMax).toBeLessThan(
      provisioning.FLEET_DESKTOP_BRIDGE_LIMITS.resultBytesMax
    )
  })

  it('keeps the desktop id opaque and the name short', () => {
    expect(provisioning.fleetDesktopLinkSchema.parse(link)).toEqual(link)
    for (const desktopId of ['dsk_short', '7c9e6679-7425-40de-944b-e07fc1f90ae7', 'dsk_has spaces in it here', ''])
      expect(provisioning.fleetDesktopLinkSchema.safeParse({ ...link, desktopId }).success).toBe(false)
    expect(provisioning.fleetDesktopLinkRequestSchema.parse({ name: '  iMac  ' })).toEqual({ name: 'iMac' })
    expect(provisioning.fleetDesktopLinkRequestSchema.safeParse({ name: ' ' }).success).toBe(false)
    expect(provisioning.fleetDesktopLinkRequestSchema.safeParse({ name: 'x'.repeat(61) }).success).toBe(false)
    expect(provisioning.fleetDesktopLinkRequestSchema.safeParse({ name: 'iMac', deviceId: 'x' }).success).toBe(false)
    expect(provisioning.fleetDesktopLinkViewSchema.parse({ ...link, self: true }).self).toBe(true)
  })

  it('carries a call to one Mac with a known op and a bounded input, and its answer or failure back', () => {
    const request = { desktopId: link.desktopId, op: 'createChat', input: { workspaceId: 'w-1' } }
    expect(provisioning.fleetInternalDesktopCallRequestSchema.parse(request)).toEqual(request)
    expect(
      provisioning.fleetInternalDesktopCallRequestSchema.parse({ desktopId: link.desktopId, op: 'listWorkspaces' })
        .input
    ).toEqual({})
    expect(
      provisioning.fleetInternalDesktopCallRequestSchema.safeParse({ ...request, op: 'approvePlan' }).success
    ).toBe(false)
    expect(
      provisioning.fleetInternalDesktopCallRequestSchema.safeParse({
        ...request,
        input: { text: 'x'.repeat(provisioning.FLEET_DESKTOP_BRIDGE_LIMITS.inputBytesMax) },
      }).success
    ).toBe(false)
    // Nothing a bot may ask approves a permission or a plan.
    expect(provisioning.FLEET_DESKTOP_OPS.some((op) => /permission|plan|approve/i.test(op))).toBe(false)
    expect(provisioning.FLEET_DESKTOP_WRITE_OPS).toEqual([
      'createChat',
      'sendMessage',
      'configureChat',
      'cancelTurn',
      'answerQuestion',
    ])
    expect(provisioning.fleetDesktopCallResultSchema.parse({ ok: true, value: { chats: [] } })).toEqual({
      ok: true,
      value: { chats: [] },
    })
    const failure = { ok: false, error: { code: 'desktop_offline', message: 'MacBook is offline' } }
    expect(provisioning.fleetDesktopCallResultSchema.parse(failure)).toEqual(failure)
    expect(
      provisioning.fleetDesktopCallResultSchema.safeParse({ ok: false, error: { code: 'nope', message: '' } }).success
    ).toBe(false)
  })

  it('announces calls and link changes as gateway events', () => {
    const call = {
      type: 'desktop.call',
      at,
      callId: '7c9e6679-7425-40de-944b-e07fc1f90ae7',
      botId: 'scout',
      desktopId: link.desktopId,
      op: 'readChat',
      input: { conversationId: 'c' },
      expiresAt: at,
    }
    expect(fleetGatewayEventSchema.parse(call)).toEqual(call)
    expect(fleetGatewayEventSchema.safeParse({ ...call, op: 'resolvePermission' }).success).toBe(false)
    const updated = { type: 'desktop_link.updated', at, botId: 'scout', links: [{ ...link, self: false }] }
    expect(fleetGatewayEventSchema.parse(updated)).toEqual(updated)
    expect(fleetGatewayEventSchema.parse({ ...updated, links: [] }).type).toBe('desktop_link.updated')
  })

  it('tells a bot whether its gateway routes desktop calls, never by default', () => {
    const profile = {
      botId: 'scout',
      name: 'Scout',
      instructions: '',
      ceiling: 'ask',
      selection: null,
      gateway: { peersEnabled: false, desktopBridgeEnabled: true },
    }
    expect(fleetInstanceProfileSchema.parse(profile).gateway.desktopBridgeEnabled).toBe(true)
    expect(
      fleetInstanceProfileSchema.parse({ ...profile, gateway: { peersEnabled: false } }).gateway.desktopBridgeEnabled
    ).toBe(false)
  })

  it('declares the bridge routes of the gateway and of its internal API', () => {
    expectRoute(
      FLEET_GATEWAY_ROUTES.botDesktopLinkPut,
      'PUT',
      '/v1/bots/:id/desktop-link',
      provisioning.fleetDesktopLinkRequestSchema,
      provisioning.fleetDesktopLinkViewSchema
    )
    expectRoute(FLEET_GATEWAY_ROUTES.botDesktopLinkDelete, 'DELETE', '/v1/bots/:id/desktop-link', null, null)
    expectRoute(
      FLEET_GATEWAY_ROUTES.botDesktopLinks,
      'GET',
      '/v1/bots/:id/desktop-links',
      null,
      provisioning.fleetDesktopLinksResponseSchema
    )
    expectRoute(
      FLEET_GATEWAY_ROUTES.botDesktopLinkRemove,
      'DELETE',
      '/v1/bots/:id/desktop-links/:desktopId',
      null,
      null
    )
    expectRoute(
      FLEET_GATEWAY_ROUTES.desktopCallResult,
      'POST',
      '/v1/desktop-calls/:callId/result',
      provisioning.fleetDesktopCallResultSchema,
      null
    )
    expectRoute(
      FLEET_INTERNAL_ROUTES.desktops,
      'GET',
      '/internal/v1/desktops',
      null,
      provisioning.fleetInternalDesktopsResponseSchema
    )
    expectRoute(
      FLEET_INTERNAL_ROUTES.desktopCall,
      'POST',
      '/internal/v1/desktop/calls',
      provisioning.fleetInternalDesktopCallRequestSchema,
      provisioning.fleetDesktopCallResultSchema
    )
  })

  it('names a workspaces environment among the links, and only the owner reads which one', () => {
    expect(provisioning.FLEET_HOST_DESKTOP_CALLS_FEATURE).toBe('host-desktop-calls')
    const environment = { ...link, kind: 'environment' }
    expect(provisioning.fleetDesktopLinkSchema.parse(environment)).toEqual(environment)
    // A link from an older gateway names no kind: it is a computer.
    expect(provisioning.fleetDesktopLinkSchema.parse(link).kind).toBeUndefined()
    expect(provisioning.fleetDesktopLinkSchema.safeParse({ ...link, kind: 'phone' }).success).toBe(false)
    // What a bot reads never carries the environment's id.
    expect(provisioning.fleetDesktopLinkSchema.parse({ ...environment, environmentId: 'work' })).toEqual(environment)
    const view = { ...environment, self: false, environmentId: 'work' }
    expect(provisioning.fleetDesktopLinkViewSchema.parse(view)).toEqual(view)
    expect(provisioning.fleetDesktopLinkViewSchema.safeParse({ ...view, environmentId: 'Not An Id' }).success).toBe(
      false
    )
    // A desktop from before environments reads the view it knows.
    const legacy = provisioning.fleetDesktopLinkSchema.omit({ kind: true }).extend({ self: z.boolean() })
    expect(legacy.parse(view)).toEqual({ ...link, self: false })
    expect(provisioning.fleetHostDesktopLinksResponseSchema.parse({ links: [{ ...view, botId: 'scout' }] })).toEqual({
      links: [{ ...view, botId: 'scout' }],
    })
  })

  it('posts a call to a workspaces host as a Mac reads it, and tells the host its links changed', () => {
    const call = {
      callId: '7c9e6679-7425-40de-944b-e07fc1f90ae7',
      botId: 'scout',
      desktopId: link.desktopId,
      op: 'createChat',
      input: { workspaceId: 'w-1' },
      expiresAt: at,
    }
    expect(provisioning.fleetHostDesktopCallRequestSchema.parse(call)).toEqual(call)
    expect(provisioning.fleetHostDesktopCallRequestSchema.safeParse({ ...call, op: 'approvePlan' }).success).toBe(false)
    expect(provisioning.fleetHostDesktopCallRequestSchema.safeParse({ ...call, environmentId: 'work' }).success).toBe(
      false
    )
    expect(provisioning.fleetHostDesktopLinksChangedSchema.parse({ botId: 'scout' })).toEqual({ botId: 'scout' })
    expect(provisioning.fleetHostDesktopLinksChangedSchema.safeParse({ botId: 'scout', x: 1 }).success).toBe(false)
  })

  it('declares the routes a workspaces host links itself by, and those the gateway reaches it by', () => {
    expectRoute(
      FLEET_INTERNAL_ROUTES.hostDesktopLinks,
      'GET',
      '/internal/v1/host/desktop-links',
      null,
      provisioning.fleetHostDesktopLinksResponseSchema
    )
    expectRoute(
      FLEET_INTERNAL_ROUTES.hostDesktopLinkPut,
      'PUT',
      '/internal/v1/host/bots/:id/desktop-link',
      provisioning.fleetDesktopLinkRequestSchema,
      provisioning.fleetHostDesktopLinkSchema
    )
    expectRoute(
      FLEET_INTERNAL_ROUTES.hostDesktopLinkDelete,
      'DELETE',
      '/internal/v1/host/bots/:id/desktop-link',
      null,
      null
    )
    expectRoute(
      FLEET_INSTANCE_ROUTES.hostDesktopCall,
      'POST',
      '/v1/host/desktop-calls',
      provisioning.fleetHostDesktopCallRequestSchema,
      provisioning.fleetDesktopCallResultSchema
    )
    expectRoute(
      FLEET_INSTANCE_ROUTES.hostDesktopLinksChanged,
      'POST',
      '/v1/host/desktop-links/changed',
      provisioning.fleetHostDesktopLinksChangedSchema,
      null
    )
  })
})

it('only accepts bounded printable sign-in answers before trimming', () => {
  for (const code of ['4/fixture', 'https://antigravity.google/oauth-callback?code=4%2Ffixture', 'code#state']) {
    expect(provisioning.fleetLoginCodeRequestSchema.parse({ code })).toEqual({ code })
  }
  for (const code of [' ', 'x'.repeat(2049), 'x\ny', 'x\r', 'x\0']) {
    expect(provisioning.fleetLoginCodeRequestSchema.safeParse({ code }).success).toBe(false)
  }
})

it('supports Google browser sign-in without accepting Google credential imports', () => {
  expect(provisioning.fleetLoginStartRequestSchema.safeParse({ kind: 'antigravity', method: 'browser' }).success).toBe(
    true
  )
  expect(provisioning.fleetLoginStartRequestSchema.safeParse({ kind: 'antigravity', method: 'device' }).success).toBe(
    false
  )
  expect(
    provisioning.fleetAccountImportRequestSchema.safeParse({ items: [{ type: 'antigravity', token: 'synthetic' }] })
      .success
  ).toBe(false)
  const oauth = 'https://accounts.google.com/o/oauth2/auth'
  const redirect = oauth + '?redirect_uri='
  const manual = redirect + encodeURIComponent('https://antigravity.google/oauth-callback')
  const loopback = redirect + encodeURIComponent('http://localhost:32123/auth/callback')
  expect(provisioning.fleetLoginUrlAllowed('antigravity', manual)).toBe(true)
  expect(provisioning.fleetAntigravityManualUrlAllowed(manual)).toBe(true)
  expect(provisioning.fleetLoginCallbackFromAuthUrl(manual)).toBeNull()
  expect(provisioning.fleetLoginUrlAllowed('antigravity', loopback)).toBe(true)
  expect(provisioning.fleetAntigravityManualUrlAllowed(loopback)).toBe(false)
  for (const url of [
    oauth,
    manual + '&redirect_uri=https://example.test',
    manual.replace('/o/oauth2/auth', '/redirect'),
    manual.replace('accounts.google.com', 'user@accounts.google.com'),
    manual.replace('accounts.google.com', 'accounts.google.com.example.test'),
    redirect + 'https://antigravity.google/oauth-callback/other',
    redirect + 'https://antigravity.google.example.test/oauth-callback',
    redirect + 'http://localhost:32123/onboarding',
    redirect + 'http://example.test@127.0.0.1:32123/',
    redirect + 'http://localhost:32123/?next=evil',
    'http://127.0.0.1:32123/onboarding?login&acpOnboarding',
    'https://accounts.google.com.evil.test/',
    'https://evil.accounts.google.com/',
    'https://accounts.google.com:444/',
    'http://accounts.google.com/',
    'https://user@accounts.google.com/',
  ]) {
    expect(provisioning.fleetLoginUrlAllowed('antigravity', url)).toBe(false)
  }
})

describe('message edits', () => {
  it('names the feature and routes an edit to the input it replaces, on the gateway and on a bot', () => {
    expect(provisioning.FLEET_MESSAGE_EDIT_FEATURE).toBe('message-edit')
    const edit = { body: provisioning.fleetEditMessageRequestSchema, response: provisioning.fleetInputReceiptSchema }
    expect(FLEET_GATEWAY_ROUTES.botMessageEdit).toEqual({
      method: 'POST',
      path: '/v1/bots/:id/messages/:inputId/edit',
      ...edit,
    })
    expect(FLEET_INSTANCE_ROUTES.inputEdit).toEqual({ method: 'POST', path: '/v1/inputs/:inputId/edit', ...edit })
    expect(FLEET_INSTANCE_ROUTES.botInputEdit).toEqual({
      method: 'POST',
      path: '/v1/bots/:botId/inputs/:inputId/edit',
      ...edit,
    })
  })

  it('keeps the attachments unless the edit replaces them', () => {
    const schema = provisioning.fleetEditMessageRequestSchema
    expect(schema.parse({ text: 'Edited', idempotencyKey: key })).toEqual({ text: 'Edited', idempotencyKey: key })
    expect(schema.parse({ text: '', idempotencyKey: key, attachments: [] }).attachments).toEqual([])
    const image = { kind: 'image', name: 'pixel.png', mediaType: 'image/png', dataBase64: 'iVBORw0KGgo=' }
    expect(schema.parse({ text: '', idempotencyKey: key, attachments: [image] }).attachments).toEqual([image])
    expect(schema.safeParse({ text: 'Edited' }).success).toBe(false)
    expect(schema.safeParse({ text: 'x'.repeat(16_001), idempotencyKey: key }).success).toBe(false)
    expect(
      schema.safeParse({ text: '', idempotencyKey: key, attachments: Array.from({ length: 9 }, () => image) }).success
    ).toBe(false)
  })
})
