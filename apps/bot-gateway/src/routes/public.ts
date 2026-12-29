import { environmentSettingsRoute } from './environment-settings.js'
import {
  FLEET_ACCOUNT_POOLS_FEATURE,
  FLEET_ATTENTION_FEATURE,
  FLEET_BOT_MOVE_FEATURE,
  FLEET_BOT_RESTART_FEATURE,
  FLEET_ENVIRONMENT_PLUGINS_FEATURE,
  FLEET_ENVIRONMENT_SETTINGS_FEATURE,
  FLEET_HOST_DESKTOP_CALLS_FEATURE,
  FLEET_MCP_TEST_DETAIL_FEATURE,
  FLEET_ROUTINE_CONVERSATIONS_FEATURE,
  FLEET_ROUTINE_SCHEDULES_V2_FEATURE,
  FLEET_PARALLEL_TURNS_FEATURE,
  FLEET_BOT_DELEGATION_FEATURE,
  FLEET_PEER_CONVERSATIONS_FEATURE,
  FLEET_OWNER_SEEN_FEATURE,
  FLEET_RUNNERS_FEATURE,
  FLEET_RUNNER_LIMITS,
  FLEET_BOT_OWN_SKILLS_FEATURE,
  FLEET_BOT_OWN_SKILL_PROMOTE_FEATURE,
  fleetBotOwnSkillNameSchema,
  type FleetBotOwnSkillAction,
  type FleetBotOwnSkillsSettings,
  FLEET_CANCEL_CONVERSATION_QUERY,
  fleetReaderWantsPeerThreads,
  fleetReaderWantsRunners,
  type FleetRunnerJobFinishRequest,
  type FleetRunnerJobUsageRequest,
  type FleetRunnerLinkRequest,
  type FleetRunnerStateRequest,
  type FleetPeerThreadPatchRequest,
  type FleetPeerThreadSettings,
  FLEET_DICTATION_FEATURE,
  type FleetDictationKeyRequest,
  type FleetDictationTranscribeRequest,
  type FleetRoutineRunPatchRequest,
  type FleetRoutineRunSettings,
  FLEET_BACKUPS_FEATURE,
  fleetEnvironmentIdSchema,
  fleetReaderWantsBackups,
  type FleetBackupConnectRequest,
  type FleetBackupProbeRequest,
  type FleetBackupRestoreRequest,
  type FleetBackupRunRequest,
  type FleetBackupUpdateRequest,
  FLEET_BOT_AVATARS_FEATURE,
  FLEET_BOT_AVATAR_LIMITS,
  FLEET_ORDER_FEATURE,
  fleetReaderAttentionMode,
  type FleetAttentionSeenRequest,
  type FleetBotAvatarRequest,
  type FleetBotsReorderRequest,
  type FleetEnvironmentsReorderRequest,
} from '@maestrly/bot-fleet-protocol'
import { ownerMemoryRequestHash } from '../owner-memory.js'
import { once } from 'node:events'
import { createHash } from 'node:crypto'
import {
  FLEET_CONTEXT_LIMIT_FEATURE,
  FLEET_PHONES_FEATURE,
  FLEET_PHONE_SCREENS_FEATURE,
  FLEET_DEVICES_FEATURE,
  FLEET_ARTIFACTS_FEATURE,
  FLEET_ARTIFACTS_GATEWAY_VIEWER_FEATURE,
  FLEET_ARTIFACTS_TRANSFER_FEATURE,
  FLEET_ARTIFACTS_DESIGN_FEATURE,
  FLEET_ARTIFACTS_ORGANIZATION_FEATURE,
  FLEET_WORKSPACES_HOST_FEATURE,
  FLEET_WORKSPACES_ENVIRONMENTS_FEATURE,
  FLEET_HOST_FILES_FEATURE,
  FLEET_HOST_FILES_FOLDERS_FEATURE,
  FLEET_HOST_EDITOR_FEATURE,
  FLEET_ENVIRONMENT_COMPACTION_FEATURE,
  FLEET_ENVIRONMENT_UPDATES_FEATURE,
  FLEET_ENVIRONMENTS_FEATURE,
  FLEET_PROTOCOL_VERSION,
  FLEET_PROVISIONING_FEATURE,
  FLEET_RUNTIME_UPDATES_FEATURE,
  FLEET_IMAGE_LIMITS,
  FLEET_FILES_FEATURE,
  FLEET_FILES_MANAGE_FEATURE,
  FLEET_MEDIA_ATTACHMENTS_FEATURE,
  FLEET_FILE_LIMITS,
  FLEET_MESSAGE_EDIT_FEATURE,
  FLEET_QUEUE_MANAGE_FEATURE,
  FLEET_VIDEO_SCREENS_FEATURE,
  fleetFileIdSchema,
  type FleetFileSettings,
  type FleetFilesDeleteRequest,
  fleetHostConversationIdSchema,
  FLEET_TRANSCRIPT_REASONING_FEATURE,
  fleetReaderWantsReasoning,
  fleetReaderWantsRoutineRuns,
  normalizePairingCode,
  type FleetBotMoveRequest,
  type FleetCreateBotRequest,
  type FleetCreateEnvironmentRequest,
  type FleetEnvironmentUpdateRequest,
  type FleetPatchBotRequest,
  type FleetPatchEnvironmentRequest,
  type FleetSendMessageRequest,
  type FleetEditMessageRequest,
  type FleetPatchQueuedMessageRequest,
  type FleetAddApiKeyAccountRequest,
  type FleetConversationCallRequest,
  type FleetDesktopCallResult,
  type FleetDesktopLinkRequest,
  FLEET_DESKTOP_BRIDGE_FEATURE,
  FLEET_DESKTOP_BRIDGE_QUERY,
} from '@maestrly/bot-fleet-protocol'
import type { ServerResponse } from 'node:http'
import type { GatewayContext } from '../context.js'
import { GatewayError } from '../errors.js'
import type { InstanceClient } from '../instance.js'

type Result = { body?: unknown; status?: number; stream?: boolean }
const pendingMessages = new Map<string, { hash: string; promise: Promise<unknown> }>()
/**
 * Delivers an owner message to the bot once per idempotency key: a retry gets the saved receipt, and one that arrives
 * while the first is still on its way waits for it. A key used with another request is a conflict.
 */
async function ownerMessage(
  ctx: GatewayContext,
  id: string,
  scope: string,
  key: string,
  hash: string,
  deliver: () => Promise<unknown>
): Promise<Result> {
  const prior = ctx.store.priorIdempotency(scope, key, hash)
  if (prior) return { body: prior.response, status: prior.status }
  const pendingKey = scope + ':' + key
  const pending = pendingMessages.get(pendingKey)
  if (pending && pending.hash !== hash)
    throw new GatewayError('CONFLICT', 'Idempotency key used with different request')
  if (pending) return { body: await pending.promise, status: 201 }
  const promise = (async () => {
    const response = await deliver()
    ctx.store.saveIdempotency(scope, key, hash, response, 201)
    ctx.store.markOwnerMessage(id)
    return response
  })()
  pendingMessages.set(pendingKey, { hash, promise })
  try {
    return { body: await promise, status: 201 }
  } finally {
    pendingMessages.delete(pendingKey)
  }
}
/** Accounts, subscriptions, sign-ins, skills and MCP servers: an environment's, reached through its bots' routes too. */
const PROVISIONING = new Set([
  'AccountsList',
  'AccountsImport',
  'SubscriptionRemove',
  'LoginStart',
  'LoginGet',
  'LoginCallback',
  'LoginCode',
  'LoginCancel',
  'SkillsList',
  'SkillInstall',
  'SkillRemove',
  'McpServersList',
  'McpServersImport',
  'McpServerRemove',
])
/** The servers build one for every request; only a context made without `createGatewayServers` lacks it. */
function requireDictation(ctx: GatewayContext) {
  if (!ctx.dictation) throw new GatewayError('NOT_FOUND', 'Route not found')
  return ctx.dictation
}
function requireBackups(ctx: GatewayContext) {
  if (!ctx.backups) throw new GatewayError('NOT_FOUND', 'Route not found')
  return ctx.backups
}
/** The environment a list is limited to, when the request names one. */
function optionalEnvironmentId(url: URL): string | undefined {
  const value = url.searchParams.get('environmentId')
  if (value === null) return undefined
  const parsed = fleetEnvironmentIdSchema.safeParse(value)
  if (!parsed.success) throw new GatewayError('INVALID_REQUEST', 'Invalid environment id')
  return parsed.data
}
function requireBot(ctx: GatewayContext, id: string) {
  const bot = ctx.lifecycle.get(id)
  if (!bot || bot.lifecycle === 'archived') throw new GatewayError('NOT_FOUND', 'Bot not found')
  return bot
}
/** The format of a bot's picture from its first bytes, or null when it is none the gateway keeps. */
function avatarMediaType(data: Buffer): 'image/png' | 'image/jpeg' | 'image/webp' | null {
  if (data.length >= 8 && data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])))
    return 'image/png'
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return 'image/jpeg'
  if (data.length >= 12 && data.toString('latin1', 0, 4) === 'RIFF' && data.toString('latin1', 8, 12) === 'WEBP')
    return 'image/webp'
  return null
}
/** A bot that exists, archived or not: only deleting it removes its records. */
function requireBotRecord(ctx: GatewayContext, id: string) {
  const bot = ctx.store.getBot(id)
  if (!bot) throw new GatewayError('NOT_FOUND', 'Bot not found')
  return bot
}
/** Older Macs address an archived environment of one through its bot; shared environments need their own routes. */
function archivedSingleEnvironment(ctx: GatewayContext, id: string): string | null {
  const bot = ctx.store.getBot(id)
  if (bot?.lifecycle !== 'archived' || !bot.environmentId) return null
  const environment = ctx.store.getEnvironment(bot.environmentId)
  return environment?.archivedAt && ctx.store.botsOfEnvironment(environment.id, true).length === 1
    ? environment.id
    : null
}
function requireEnvironment(ctx: GatewayContext, id: string) {
  const environment = ctx.lifecycle.environment(id)
  if (!environment) throw new GatewayError('NOT_FOUND', 'Environment not found')
  return environment
}
function requireProvisioning(ctx: GatewayContext, id: string) {
  const status = ctx.lifecycle.statuses.get(id)
  if (status && !status.capabilities.includes(FLEET_PROVISIONING_FEATURE))
    throw new GatewayError('CONFLICT', 'Restart this bot to update it before configuring it from the Mac.')
}
function requireAttachmentCapabilities(
  ctx: GatewayContext,
  id: string,
  attachments: ReadonlyArray<{ kind?: string }> | undefined
) {
  if (!attachments?.length) return
  const capabilities = ctx.lifecycle.statuses.get(id)?.capabilities
  if (
    attachments.some((attachment) => attachment.kind === 'audio' || attachment.kind === 'video') &&
    !capabilities?.includes(FLEET_MEDIA_ATTACHMENTS_FEATURE)
  )
    throw new GatewayError('PROTOCOL_INCOMPATIBLE', 'Update this bot to send audio or video files')
  if (
    attachments.some((attachment) => attachment.kind === 'pdf' || attachment.kind === 'text') &&
    !capabilities?.includes(FLEET_FILES_FEATURE)
  )
    throw new GatewayError('PROTOCOL_INCOMPATIBLE', 'Update this bot to send documents')
}
/** An environment's Maestrly takes configuration from the Mac once it has provisioning; before environments, its bot tells. */
function requireEnvironmentProvisioning(ctx: GatewayContext, id: string) {
  if (ctx.lifecycle.environmentCapable(id) === true) return
  for (const bot of ctx.store.botsOfEnvironment(id)) {
    const status = ctx.lifecycle.statuses.get(bot.id)
    if (status && !status.capabilities.includes(FLEET_PROVISIONING_FEATURE))
      throw new GatewayError('CONFLICT', 'Restart this environment to update it before configuring it from the Mac.')
  }
}
/**
 * Records a configuration from the Mac on the environment, whose accounts, skills and MCP servers it changed: counts
 * and the device name only, never what was sent.
 */
function recordConfiguration(
  ctx: GatewayContext,
  environmentId: string,
  res: ServerResponse,
  counts: Partial<
    Record<'accounts' | 'skills' | 'mcpServers' | 'removed' | 'models' | 'runtimes' | 'preferences' | 'plugins', number>
  >
) {
  if (!Object.values(counts).some((count) => count > 0)) return
  const device = ctx.auth.device(res.req?.headers.authorization)
  ctx.lifecycle.recordEnvironmentActivity(
    environmentId,
    'bot_configured',
    { accounts: 0, skills: 0, mcpServers: 0, removed: 0, ...counts },
    device.name
  )
}
const changed = (results: { outcome: string }[]) =>
  results.filter((item) => item.outcome === 'added' || item.outcome === 'updated').length
/** One provisioning call on an environment's instance (`action` is the route key without its prefix). */
async function provision(
  ctx: GatewayContext,
  action: string,
  client: InstanceClient,
  environmentId: string,
  params: Record<string, string>,
  body: any,
  res: ServerResponse
): Promise<Result> {
  switch (action) {
    case 'AccountsList':
      return { body: await client.accountsList() }
    case 'AccountsImport': {
      const result = await client.accountsImport(body)
      recordConfiguration(ctx, environmentId, res, { accounts: changed(result.results) })
      return { body: result }
    }
    case 'SubscriptionRemove':
      await client.subscriptionRemove(params.kind, params.slot)
      recordConfiguration(ctx, environmentId, res, { removed: 1 })
      return { status: 204 }
    case 'LoginStart':
      return { body: await client.loginStart(body) }
    case 'LoginGet':
      return { body: await client.loginGet(params.lid) }
    case 'LoginCallback':
      return { body: await client.loginCallback(params.lid, body) }
    case 'LoginCode':
      return { body: await client.loginCode(params.lid, body) }
    case 'LoginCancel':
      await client.loginCancel(params.lid)
      return { status: 204 }
    case 'SkillsList':
      return { body: await client.skillsList() }
    case 'SkillInstall': {
      const result = await client.skillInstall(body)
      recordConfiguration(ctx, environmentId, res, {
        skills: result.outcome === 'added' || result.outcome === 'updated' ? 1 : 0,
      })
      return { body: result }
    }
    case 'SkillRemove':
      await client.skillRemove(params.name)
      recordConfiguration(ctx, environmentId, res, { removed: 1 })
      return { status: 204 }
    case 'McpServersList':
      return { body: await client.mcpServersList() }
    case 'McpServersImport': {
      const result = await client.mcpServersImport(body)
      recordConfiguration(ctx, environmentId, res, { mcpServers: changed(result.results) })
      return { body: result }
    }
    case 'McpServerRemove':
      await client.mcpServerRemove(params.sid)
      recordConfiguration(ctx, environmentId, res, { removed: 1 })
      return { status: 204 }
    default:
      throw new GatewayError('NOT_FOUND', 'Route not found')
  }
}
function number(value: string | null, max: number, defaultValue: number) {
  if (value === null) return defaultValue
  const parsed = Number(value)
  if (!Number.isInteger(parsed) || parsed < 0) throw new GatewayError('INVALID_REQUEST', 'Invalid query parameter')
  return Math.min(max, parsed)
}
/** The piece of a job's log a read asks for: from `offset` (the end of the log without it), at most `limit` bytes. */
function logQuery(url: URL): { offset?: number; limit?: number } {
  const read = (name: string, min: number, max: number): number | undefined => {
    const value = url.searchParams.get(name)
    if (value === null) return undefined
    const parsed = /^\d{1,15}$/.test(value) ? Number(value) : NaN
    if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max)
      throw new GatewayError('INVALID_REQUEST', `Invalid ${name}`)
    return parsed
  }
  const offset = read('offset', 0, Number.MAX_SAFE_INTEGER)
  const limit = read('limit', 1, FLEET_RUNNER_LIMITS.logPageBytesMax)
  return { ...(offset === undefined ? {} : { offset }), ...(limit === undefined ? {} : { limit }) }
}
export async function publicRoute(
  key: string,
  params: Record<string, string>,
  body: any,
  url: URL,
  res: ServerResponse,
  ctx: GatewayContext
): Promise<Result> {
  const id = params.id,
    eid = params.eid
  if (key.startsWith('settings')) {
    ctx.auth.device(res.req?.headers.authorization)
    const result = await environmentSettingsRoute(key, params, body, ctx)
    if (
      ![
        'settingsAccounts',
        'settingsModels',
        'settingsSkills',
        'settingsSkill',
        'settingsSearchSkills',
        'settingsSkillGroups',
        'settingsMcpServers',
        'settingsMcpServer',
        'settingsTestMcpServer',
        'settingsRuntimes',
        'settingsPreferences',
        'settingsPlugins',
        'settingsPluginCatalog',
        'settingsPluginInspect',
        'settingsPluginLogo',
        'settingsPluginSkills',
        'settingsMcpOAuthStatuses',
        'settingsMcpOAuthDescriptor',
        'settingsAccountPools',
      ].includes(key)
    )
      recordConfiguration(ctx, eid, res, {
        accounts: key.includes('Account') || key.includes('Subscription') ? 1 : 0,
        skills: key.includes('Skill') ? 1 : 0,
        mcpServers: key.includes('Mcp') ? 1 : 0,
        models: key.includes('Model') ? 1 : 0,
        runtimes: key.includes('Runtime') ? 1 : 0,
        preferences: key === 'settingsSetPreferences' ? 1 : 0,
        // Switching a plugin's skill is a skill setting; the plugin itself is unchanged.
        plugins: key.includes('Plugin') && !key.includes('PluginSkill') ? 1 : 0,
      })
    return result
  }
  if (key.startsWith('environment') && PROVISIONING.has(key.slice('environment'.length))) {
    requireEnvironment(ctx, eid)
    requireEnvironmentProvisioning(ctx, eid)
    const client = ctx.lifecycle.environmentInstance(eid)
    return provision(ctx, key.slice('environment'.length), client, eid, params, body, res)
  }
  // A bot's provisioning routes configure its environment.
  if (key.startsWith('bot') && PROVISIONING.has(key.slice('bot'.length))) {
    const bot = requireBot(ctx, id)
    requireProvisioning(ctx, id)
    const client = ctx.lifecycle.instanceFor(id)
    return provision(ctx, key.slice('bot'.length), client, bot.environmentId!, params, body, res)
  }
  switch (key) {
    // public.ts
    case 'botMemoriesList': {
      requireBot(ctx, id)
      const status = url.searchParams.get('status')
      return {
        body: await ctx.lifecycle
          .instanceFor(id)
          .memoriesList(status === 'archived' || status === 'superseded' || status === 'all' ? status : 'active'),
      }
    }
    case 'botMemoryPatch':
      requireBot(ctx, id)
      return { body: await ctx.lifecycle.instanceFor(id).memoryPatch(params.mid, body) }
    case 'botMemoryDelete':
      requireBot(ctx, id)
      await ctx.lifecycle.instanceFor(id).memoryDelete(params.mid)
      return { status: 204 }

    case 'botRoutineRuns':
      requireBot(ctx, id)
      return { body: { runs: ctx.routines!.runs(id, params.rid) } }
    // Routine runs with conversations of their own (`routine-conversations`).
    case 'botRuns':
      requireBot(ctx, id)
      return {
        body: ctx.routines!.page(id, {
          before: url.searchParams.get('before'),
          limit: number(url.searchParams.get('limit'), 200, 100),
          routineId: url.searchParams.get('routineId'),
        }),
      }
    case 'botRunGet':
      requireBot(ctx, id)
      return { body: ctx.routines!.get(id, params.runId) }
    case 'botRunPatch':
      requireBot(ctx, id)
      return { body: ctx.routines!.patchRun(id, params.runId, body as FleetRoutineRunPatchRequest) }
    case 'botRunConversationDelete':
      requireBot(ctx, id)
      return { body: await ctx.routines!.deleteConversation(id, params.runId) }
    case 'botRunTranscript':
      requireBot(ctx, id)
      return {
        body: await ctx.routines!.transcript(
          id,
          params.runId,
          url.searchParams.get('before') ?? undefined,
          number(url.searchParams.get('limit'), 500, 200),
          fleetReaderWantsReasoning(url.searchParams)
        ),
      }
    case 'botRunMessageSend': {
      requireBot(ctx, id)
      const input = body as FleetSendMessageRequest
      requireAttachmentCapabilities(ctx, id, input.attachments)
      const hash = createHash('sha256')
        .update(JSON.stringify({ runId: params.runId, ...input }))
        .digest('hex')
      return ownerMessage(ctx, id, 'botRunMessageSend:' + id, input.idempotencyKey, hash, () =>
        ctx.routines!.message(id, params.runId, input)
      )
    }
    case 'botRunSettings':
      requireBot(ctx, id)
      return { body: ctx.routines!.saveSettings(id, body as FleetRoutineRunSettings) }
    // Threads between bots, each in a conversation of its own on both sides (`peer-conversations`).
    case 'botPeerThreads':
      requireBot(ctx, id)
      return { body: { threads: ctx.peerThreads!.list(id) } }
    case 'botPeerThreadGet':
      requireBot(ctx, id)
      return { body: ctx.peerThreads!.get(id, params.threadId) }
    case 'botPeerThreadPatch':
      requireBot(ctx, id)
      return { body: await ctx.peerThreads!.patch(id, params.threadId, body as FleetPeerThreadPatchRequest) }
    case 'botPeerThreadConversationDelete':
      requireBot(ctx, id)
      return { body: await ctx.peerThreads!.deleteConversation(id, params.threadId) }
    case 'botPeerThreadTranscript':
      requireBot(ctx, id)
      return {
        body: await ctx.peerThreads!.transcript(
          id,
          params.threadId,
          url.searchParams.get('before') ?? undefined,
          number(url.searchParams.get('limit'), 500, 200),
          fleetReaderWantsReasoning(url.searchParams)
        ),
      }
    case 'botPeerThreadMessageSend': {
      requireBot(ctx, id)
      const input = body as FleetSendMessageRequest
      requireAttachmentCapabilities(ctx, id, input.attachments)
      const hash = createHash('sha256')
        .update(JSON.stringify({ threadId: params.threadId, ...input }))
        .digest('hex')
      return ownerMessage(ctx, id, 'botPeerThreadMessageSend:' + id, input.idempotencyKey, hash, () =>
        ctx.peerThreads!.message(id, params.threadId, input)
      )
    }
    case 'botPeerThreadSettings':
      requireBot(ctx, id)
      return { body: ctx.peerThreads!.saveSettings(id, body as FleetPeerThreadSettings) }
    case 'ownerMemoryList':
      return { body: ctx.ownerMemory!.list(url.searchParams.get('status') === 'active' ? 'active' : 'all') }
    case 'ownerMemoryCreate': {
      const { response, status } = ctx.store.idempotent(
        'ownerMemoryCreate',
        body.idempotencyKey,
        ownerMemoryRequestHash(body),
        () => ({ response: ctx.ownerMemory!.save({ kind: 'owner' }, body), status: 201 })
      )
      return { body: response, status }
    }
    case 'ownerMemoryPatch':
      return { body: ctx.ownerMemory!.patch(params.mid, body) }
    case 'ownerMemoryDelete':
      ctx.ownerMemory!.delete(params.mid)
      return { status: 204 }

    case 'meta':
      return {
        body: {
          protocol: FLEET_PROTOCOL_VERSION,
          gatewayVersion: ctx.host.gatewayVersion,
          serverId: ctx.store.serverId(),
          features: [
            FLEET_FILES_FEATURE,
            FLEET_ENVIRONMENT_SETTINGS_FEATURE,
            FLEET_ACCOUNT_POOLS_FEATURE,
            FLEET_ARTIFACTS_FEATURE,
            FLEET_ARTIFACTS_GATEWAY_VIEWER_FEATURE,
            FLEET_ARTIFACTS_TRANSFER_FEATURE,
            FLEET_PROVISIONING_FEATURE,
            FLEET_ENVIRONMENTS_FEATURE,
            FLEET_ENVIRONMENT_COMPACTION_FEATURE,
            FLEET_ENVIRONMENT_UPDATES_FEATURE,
            FLEET_CONTEXT_LIMIT_FEATURE,
            FLEET_TRANSCRIPT_REASONING_FEATURE,
            FLEET_RUNTIME_UPDATES_FEATURE,
            FLEET_DESKTOP_BRIDGE_FEATURE,
            FLEET_WORKSPACES_HOST_FEATURE,
            // The 20th feature: desktops from before it accept no more than 20.
            FLEET_WORKSPACES_ENVIRONMENTS_FEATURE,
            FLEET_HOST_FILES_FEATURE,
            FLEET_HOST_EDITOR_FEATURE,
            FLEET_MESSAGE_EDIT_FEATURE,
            FLEET_VIDEO_SCREENS_FEATURE,
          ],
          // Past the 20 features installed desktops read (`FLEET_META_FEATURES_LEGACY_MAX`). `phones` is announced
          // also when push is off: a phone then hears from the push routes that this server sends none.
          moreFeatures: [
            FLEET_PHONES_FEATURE,
            FLEET_DEVICES_FEATURE,
            FLEET_ENVIRONMENT_PLUGINS_FEATURE,
            FLEET_HOST_FILES_FOLDERS_FEATURE,
            FLEET_HOST_DESKTOP_CALLS_FEATURE,
            FLEET_BOT_MOVE_FEATURE,
            FLEET_MCP_TEST_DETAIL_FEATURE,
            FLEET_ROUTINE_CONVERSATIONS_FEATURE,
            FLEET_PARALLEL_TURNS_FEATURE,
            FLEET_PEER_CONVERSATIONS_FEATURE,
            FLEET_DICTATION_FEATURE,
            FLEET_BOT_DELEGATION_FEATURE,
            FLEET_FILES_MANAGE_FEATURE,
            FLEET_BOT_RESTART_FEATURE,
            FLEET_PHONE_SCREENS_FEATURE,
            FLEET_OWNER_SEEN_FEATURE,
            FLEET_RUNNERS_FEATURE,
            FLEET_BOT_OWN_SKILLS_FEATURE,
            FLEET_BOT_OWN_SKILL_PROMOTE_FEATURE,
            FLEET_BACKUPS_FEATURE,
            FLEET_BOT_AVATARS_FEATURE,
            FLEET_ORDER_FEATURE,
            FLEET_ARTIFACTS_DESIGN_FEATURE,
            FLEET_ARTIFACTS_ORGANIZATION_FEATURE,
            FLEET_ATTENTION_FEATURE,
            FLEET_ROUTINE_SCHEDULES_V2_FEATURE,
            FLEET_MEDIA_ATTACHMENTS_FEATURE,
            FLEET_QUEUE_MANAGE_FEATURE,
          ],
          botImage: ctx.config.botImage,
          botImageVersion: await ctx.host.botImageVersion(),
        },
      }
    case 'pair': {
      const normalized = normalizePairingCode(body.code)
      if (!normalized) throw new GatewayError('INVALID_REQUEST', 'Invalid pairing code')
      return {
        body: ctx.auth.pair(normalized, body.deviceName, res.req?.socket.remoteAddress ?? 'unknown', body.client),
      }
    }
    case 'pairingsCreate':
      return { body: ctx.auth.createPairing({ limitActive: true }), status: 201 }
    case 'devicePushGet': {
      const device = ctx.auth.device(res.req?.headers.authorization)
      return { body: { registration: ctx.store.pushRegistration(device.id) } }
    }
    case 'devicePushSet': {
      const device = ctx.auth.device(res.req?.headers.authorization)
      if (ctx.config.push === 'off') throw new GatewayError('CONFLICT', 'This server sends no push notifications.')
      return { body: ctx.store.savePushRegistration(device.id, body) }
    }
    case 'devicePushDelete': {
      const device = ctx.auth.device(res.req?.headers.authorization)
      ctx.store.deletePushRegistration(device.id)
      return { status: 204 }
    }
    case 'devicePushTest': {
      const device = ctx.auth.device(res.req?.headers.authorization)
      if (ctx.config.push === 'off' || !ctx.push)
        throw new GatewayError('CONFLICT', 'This server sends no push notifications.')
      await ctx.push.test(device.id)
      return { body: { sent: true } }
    }
    case 'dictationGet':
      return { body: requireDictation(ctx).status() }
    case 'dictationKeySet': {
      const device = ctx.auth.device(res.req?.headers.authorization)
      const input = body as FleetDictationKeyRequest
      return { body: await requireDictation(ctx).setKey(input.provider, input.key, device.name) }
    }
    case 'dictationKeyDelete': {
      requireDictation(ctx).removeKey(ctx.auth.device(res.req?.headers.authorization).name)
      return { status: 204 }
    }
    case 'dictationTranscribe':
      return { body: await requireDictation(ctx).transcribe(body as FleetDictationTranscribeRequest) }
    case 'backupStatus':
      return { body: requireBackups(ctx).status() }
    case 'backupProbe':
      return { body: await requireBackups(ctx).probe((body as FleetBackupProbeRequest).destination) }
    case 'backupConnect':
      return {
        body: await requireBackups(ctx).connect(
          body as FleetBackupConnectRequest,
          ctx.auth.device(res.req?.headers.authorization).name
        ),
      }
    case 'backupDisconnect':
      return { body: await requireBackups(ctx).disconnect() }
    case 'backupUpdate':
      return { body: requireBackups(ctx).update(body as FleetBackupUpdateRequest) }
    case 'backupRecoveryKey':
      // The one response that carries the key; the log names the device that asked, never the key.
      return {
        body: { recoveryKey: requireBackups(ctx).recoveryKey(ctx.auth.device(res.req?.headers.authorization).name) },
      }
    case 'backupRunsList':
      return { body: { runs: requireBackups(ctx).runs(optionalEnvironmentId(url)) } }
    case 'backupRunsCreate':
      return { body: requireBackups(ctx).runNow(body as FleetBackupRunRequest), status: 201 }
    case 'backupRunCancel':
      return { body: requireBackups(ctx).cancel(id) }
    case 'backupSnapshots':
      return { body: await requireBackups(ctx).snapshots() }
    case 'backupRestorePreview':
      return { body: await requireBackups(ctx).restorePreview((body as { snapshotId: string }).snapshotId) }
    case 'backupRestore':
      return { body: await requireBackups(ctx).restore(body as FleetBackupRestoreRequest), status: 202 }
    case 'devicesSelfDelete': {
      const device = ctx.auth.device(res.req?.headers.authorization)
      ctx.store.revokeDevice(device.id)
      await ctx.revokeDevice?.(device.id)
      return { status: 204 }
    }
    case 'devicesList': {
      // Any paired device sees the others, as the CLI on the server does: pairing already gives it the whole fleet.
      const device = ctx.auth.device(res.req?.headers.authorization)
      const registered = new Set(ctx.store.activePushRegistrations().map((item) => item.deviceId))
      const devices = ctx.store
        .listDevices()
        .filter((item) => !item.revokedAt)
        .sort((left, right) => left.createdAt.localeCompare(right.createdAt))
        .map((item) => ({
          id: item.id,
          name: item.name,
          kind: item.kind,
          platform: item.platform,
          pairedAt: item.createdAt,
          lastSeenAt: item.lastSeenAt,
          current: item.id === device.id,
          notifications: registered.has(item.id),
        }))
      return { body: { devices } }
    }
    case 'deviceRevoke': {
      const device = ctx.auth.device(res.req?.headers.authorization)
      if (params.deviceId === device.id)
        throw new GatewayError('INVALID_REQUEST', 'A device removes itself with DELETE /v1/devices/self')
      if (!ctx.store.revokeDevice(params.deviceId)) throw new GatewayError('NOT_FOUND', 'Device not found')
      await ctx.revokeDevice?.(params.deviceId)
      return { status: 204 }
    }
    case 'host':
      // Measured per environment, so memory its bots share is counted once.
      return {
        body: await ctx.host.read(
          [...ctx.lifecycle.resources.values()].reduce((sum, stats) => sum + stats.memoryBytes, 0)
        ),
      }
    case 'environmentsList':
      return { body: { environments: ctx.lifecycle.environments() } }
    case 'environmentsCreate': {
      const input = body as FleetCreateEnvironmentRequest
      const hash = createHash('sha256').update(JSON.stringify(input)).digest('hex')
      const result = ctx.store.idempotent('environmentsCreate', input.idempotencyKey, hash, () => ({
        response: ctx.lifecycle.createEnvironment({
          name: input.name,
          memoryLimitBytes: input.memoryLimitBytes,
          kind: input.kind,
          cpuLimit: input.cpuLimit,
          idleStopMinutes: input.idleStopMinutes,
          tint: input.tint,
        }),
        status: 201,
      }))
      return { body: result.response, status: result.status }
    }
    case 'environmentGet':
      return { body: requireEnvironment(ctx, eid) }
    case 'environmentPatch': {
      requireEnvironment(ctx, eid)
      const input = body as FleetPatchEnvironmentRequest
      return { body: await ctx.lifecycle.patchEnvironment(eid, input) }
    }
    case 'environmentSelections':
      return { body: await ctx.lifecycle.environmentSelections(eid) }
    case 'environmentStart':
      return { body: await ctx.lifecycle.startEnvironment(eid) }
    case 'environmentStop':
      return { body: await ctx.lifecycle.stopEnvironment(eid) }
    case 'environmentRestart':
      return { body: await ctx.lifecycle.restartEnvironment(eid) }
    case 'environmentUpdate':
      return {
        body:
          (body as FleetEnvironmentUpdateRequest).when === 'now'
            ? await ctx.lifecycle.updateNow(eid)
            : await ctx.lifecycle.scheduleUpdate(eid),
      }
    case 'environmentUpdateCancel':
      return { body: await ctx.lifecycle.cancelUpdate(eid) }
    case 'environmentRuntimesCheck': {
      requireEnvironment(ctx, eid)
      const client = ctx.lifecycle.environmentInstance(eid)
      if (!ctx.lifecycle.environment(eid)?.capabilities.includes(FLEET_RUNTIME_UPDATES_FEATURE))
        throw new GatewayError('CONFLICT', 'Restart this environment to update it before checking its runtimes.')
      await client.runtimesCheck()
      return { body: requireEnvironment(ctx, eid) }
    }
    case 'environmentArchive':
      return { body: await ctx.lifecycle.archiveEnvironment(eid) }
    case 'archivedEnvironmentsList':
      return { body: { environments: await ctx.lifecycle.archivedEnvironments() } }
    case 'archivedEnvironmentRestore': {
      const restored = ctx.lifecycle.restoreEnvironment(eid)
      // Its bots' routines resume from now: runs missed while archived are neither replayed nor recorded.
      for (const botId of restored.botIds) ctx.routines?.reschedule(botId)
      return { body: restored.environment }
    }
    case 'archivedEnvironmentDelete':
      await ctx.lifecycle.purgeEnvironment(eid)
      return { status: 204 }
    case 'conversationScreenTicket': {
      requireEnvironment(ctx, eid)
      const conversationId = fleetHostConversationIdSchema.safeParse(params.cid)
      if (!conversationId.success) throw new GatewayError('INVALID_REQUEST', 'Invalid conversation id')
      const device = ctx.auth.device(res.req?.headers.authorization)
      return {
        body: ctx.screen!.conversationTicket(eid, conversationId.data, device.id, body.mode, body.surface),
        status: 201,
      }
    }
    case 'environmentScreenTicket': {
      requireEnvironment(ctx, eid)
      const device = ctx.auth.device(res.req?.headers.authorization)
      return { body: ctx.screen!.environmentTicket(eid, device.id, body.mode), status: 201 }
    }
    case 'environmentBridgeTicket': {
      const environment = requireEnvironment(ctx, eid)
      const device = ctx.auth.device(res.req?.headers.authorization)
      if (environment.kind !== 'workspaces')
        throw new GatewayError('CONFLICT', 'This environment does not host workspaces.')
      if (environment.lifecycle !== 'running') throw new GatewayError('BOT_NOT_RUNNING', 'Environment not running')
      return { body: ctx.bridge!.ticket(eid, device.id, body.origin ?? null), status: 201 }
    }
    case 'environmentUiOpen':
      requireEnvironment(ctx, eid)
      await ctx.lifecycle.environmentInstance(eid).uiOpen(body)
      return { status: 204 }
    case 'environmentApiKeyAccountAdd':
      requireEnvironment(ctx, eid)
      return {
        body: await ctx.lifecycle.environmentInstance(eid).addApiKeyAccount(body as FleetAddApiKeyAccountRequest),
        status: 201,
      }
    case 'environmentAccountRemove':
      requireEnvironment(ctx, eid)
      await ctx.lifecycle.environmentInstance(eid).removeAccount(params.providerId)
      return { status: 204 }
    case 'botsList':
      return { body: { bots: ctx.lifecycle.list() } }
    case 'botsCreate': {
      const input = body as FleetCreateBotRequest
      const hash = createHash('sha256').update(JSON.stringify(input)).digest('hex')
      const result = ctx.store.idempotent('botsCreate', input.idempotencyKey, hash, () => ({
        response: ctx.lifecycle.create(input),
        status: 201,
      }))
      return { body: result.response, status: result.status }
    }
    case 'botGet':
      return { body: requireBot(ctx, id) }
    case 'botPatch':
      return { body: await ctx.lifecycle.patch(id, body as FleetPatchBotRequest) }
    // A bot's own start and stop act on its environment when it is alone there; its restart too, otherwise it restarts
    // on its own.
    case 'botStart':
      return { body: await ctx.lifecycle.start(id) }
    case 'botStop':
      return { body: await ctx.lifecycle.stop(id) }
    case 'botRestart':
      return { body: await ctx.lifecycle.restart(id) }
    case 'botArchive':
      return { body: await ctx.lifecycle.archive(id) }
    case 'botMove': {
      const input = body as FleetBotMoveRequest
      const hash = createHash('sha256').update(JSON.stringify(input)).digest('hex')
      const result = ctx.store.idempotent('botMove:' + id, input.idempotencyKey, hash, () => ({
        response: ctx.lifecycle.moveBot(id, input),
        status: 202,
      }))
      return { body: result.response, status: result.status }
    }
    case 'botAvatar': {
      requireBot(ctx, id)
      const avatar = ctx.store.botAvatar(id)
      if (!avatar) throw new GatewayError('NOT_FOUND', 'This bot has no picture')
      res.writeHead(200, {
        'Content-Type': avatar.mediaType,
        'Content-Length': avatar.data.length,
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'private, max-age=86400',
        ETag: `"${avatar.version}"`,
      })
      res.end(avatar.data)
      return { stream: true }
    }
    case 'botAvatarPut': {
      requireBot(ctx, id)
      const input = body as FleetBotAvatarRequest
      const data = Buffer.from(input.data, 'base64')
      if (!data.length || data.length > FLEET_BOT_AVATAR_LIMITS.maxBytes)
        throw new GatewayError('INVALID_REQUEST', 'The picture is too large')
      if (avatarMediaType(data) !== input.mediaType)
        throw new GatewayError('INVALID_REQUEST', 'The picture is not a PNG, JPEG or WebP image')
      const version = createHash('sha256').update(data).digest('hex').slice(0, 16)
      return { body: ctx.lifecycle.setAvatar(id, { mediaType: input.mediaType, data, version }) }
    }
    case 'botAvatarDelete':
      requireBot(ctx, id)
      return { body: ctx.lifecycle.setAvatar(id, null) }
    case 'botsReorder':
      return { body: { bots: ctx.lifecycle.reorderBots((body as FleetBotsReorderRequest).botIds) } }
    case 'environmentsReorder':
      return {
        body: {
          environments: ctx.lifecycle.reorderEnvironments((body as FleetEnvironmentsReorderRequest).environmentIds),
        },
      }
    case 'botMoveGet': {
      requireBotRecord(ctx, id)
      const move = ctx.lifecycle.latestMove(id)
      if (!move) throw new GatewayError('NOT_FOUND', 'This bot has not moved')
      return { body: move }
    }
    case 'archivedBotsList': {
      const bots = await ctx.lifecycle.archivedList()
      if (url.searchParams.get('separateEnvironments') !== '1') {
        const records = new Map(ctx.store.archivedBots().map((record) => [record.bot.id, record]))
        for (const environment of await ctx.lifecycle.archivedEnvironments()) {
          if (environment.bots.length !== 1) continue
          const record = records.get(environment.bots[0].id)
          if (!record) continue
          const { bot, archivedAt } = record
          bots.push({
            id: bot.id,
            name: bot.name,
            role: bot.role,
            tint: bot.tint,
            createdAt: bot.createdAt,
            archivedAt,
            files: environment.files,
            environmentId: environment.id,
          })
        }
      }
      return { body: { bots } }
    }
    case 'archivedBotRestore': {
      const environmentId = archivedSingleEnvironment(ctx, id)
      if (environmentId) ctx.lifecycle.restoreEnvironment(environmentId)
      const bot =
        environmentId && ctx.store.getBot(id)?.lifecycle !== 'archived'
          ? ctx.lifecycle.get(id)
          : ctx.lifecycle.restore(id)
      if (!bot) throw new GatewayError('NOT_FOUND', 'Archived bot not found')
      ctx.routines?.reschedule(id)
      return { body: bot }
    }
    case 'archivedBotDelete': {
      const environmentId = archivedSingleEnvironment(ctx, id)
      if (environmentId) await ctx.lifecycle.purgeEnvironment(environmentId)
      else await ctx.lifecycle.purge(id)
      return { status: 204 }
    }
    case 'botPause':
      return { body: await ctx.lifecycle.pause(id) }
    case 'botResume':
      return { body: await ctx.lifecycle.resume(id) }
    case 'botCancel': {
      // One conversation's turn (`parallel-turns`), or every turn as callers that predate them mean.
      const conversation = url.searchParams.get(FLEET_CANCEL_CONVERSATION_QUERY)
      if (conversation !== null && !/^(primary|[A-Za-z0-9-]{1,80})$/.test(conversation))
        throw new GatewayError('INVALID_REQUEST', 'Invalid conversation')
      await ctx.lifecycle.instanceFor(id).cancelTurn(conversation ?? undefined)
      return { status: 204 }
    }
    case 'botSelections':
      return { body: await ctx.lifecycle.instanceFor(id).selections() }
    case 'botApiKeyAccountAdd':
      return {
        body: await ctx.lifecycle.instanceFor(id).addApiKeyAccount(body as FleetAddApiKeyAccountRequest),
        status: 201,
      }
    case 'botAccountRemove':
      await ctx.lifecycle.instanceFor(id).removeAccount(params.providerId)
      return { status: 204 }
    case 'botTranscript':
      return {
        body: await ctx.lifecycle
          .instanceFor(id)
          .transcript(
            url.searchParams.get('before') ?? undefined,
            number(url.searchParams.get('limit'), 500, 200),
            fleetReaderWantsReasoning(url.searchParams)
          ),
      }
    case 'botFilesList':
    case 'botFilesDelete':
    case 'botFileSettings': {
      requireBot(ctx, id)
      // A bot that is not running has no status: its instance says so below.
      const status = ctx.lifecycle.statuses.get(id)
      if (status && !status.capabilities.includes(FLEET_FILES_MANAGE_FEATURE))
        throw new GatewayError('PROTOCOL_INCOMPATIBLE', 'Update this bot to manage its files')
      const client = ctx.lifecycle.instanceFor(id)
      if (key === 'botFilesList') {
        res.setHeader('Cache-Control', 'private, no-store')
        return { body: await client.filesList() }
      }
      if (key === 'botFilesDelete') return { body: await client.filesDelete(body as FleetFilesDeleteRequest) }
      return { body: await client.fileSettings(body as FleetFileSettings) }
    }
    case 'botOwnSkillsList':
    case 'botOwnSkillsSettings':
    case 'botOwnSkillGet':
    case 'botOwnSkillVersion':
    case 'botOwnSkillAction': {
      requireBot(ctx, id)
      if (params.name !== undefined && !fleetBotOwnSkillNameSchema.safeParse(params.name).success)
        throw new GatewayError('NOT_FOUND', 'Skill not found')
      if (params.versionId !== undefined && !/^[A-Za-z0-9-]{1,64}$/.test(params.versionId))
        throw new GatewayError('NOT_FOUND', 'Version not found')
      // A bot that is not running has no status: its instance says so below.
      const status = ctx.lifecycle.statuses.get(id)
      if (status && !status.capabilities.includes(FLEET_BOT_OWN_SKILLS_FEATURE))
        throw new GatewayError('PROTOCOL_INCOMPATIBLE', 'Update this bot to manage its skills')
      if (
        key === 'botOwnSkillAction' &&
        (body as FleetBotOwnSkillAction).action === 'promote' &&
        status &&
        !status.capabilities.includes(FLEET_BOT_OWN_SKILL_PROMOTE_FEATURE)
      )
        throw new GatewayError('PROTOCOL_INCOMPATIBLE', 'Update this bot to promote its skills')
      const client = ctx.lifecycle.instanceFor(id)
      res.setHeader('Cache-Control', 'private, no-store')
      if (key === 'botOwnSkillsList') return { body: await client.ownSkillsList() }
      if (key === 'botOwnSkillsSettings')
        return { body: await client.ownSkillsSettings(body as FleetBotOwnSkillsSettings) }
      if (key === 'botOwnSkillGet') return { body: await client.ownSkillGet(params.name) }
      if (key === 'botOwnSkillVersion') return { body: await client.ownSkillVersion(params.name, params.versionId) }
      return { body: await client.ownSkillAction(params.name, body as FleetBotOwnSkillAction) }
    }
    case 'botFileMeta':
    case 'botFile': {
      if (!fleetFileIdSchema.safeParse(params.fileId).success)
        throw new GatewayError('INVALID_REQUEST', 'Invalid file id')
      requireBot(ctx, id)
      const client = ctx.lifecycle.instanceFor(id)
      const controller = new AbortController()
      const closed = () => controller.abort()
      res.once('close', closed)
      let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
      try {
        const ref = await client.fileMeta(params.fileId, controller.signal)
        controller.signal.throwIfAborted()
        if (key === 'botFileMeta') {
          res.setHeader('Cache-Control', 'private, no-store')
          res.setHeader('X-Content-Type-Options', 'nosniff')
          return { body: ref }
        }
        const response = await client.file(params.fileId, controller.signal)
        reader = response.body!.getReader()
        if (
          Number(response.headers.get('content-length')) !== ref.byteSize ||
          response.headers.get('content-type') !== ref.mediaType
        )
          throw new GatewayError('INSTANCE_UNAVAILABLE', 'Invalid file response')
        res.writeHead(200, {
          'Content-Type': ref.mediaType,
          'Content-Length': ref.byteSize,
          'Content-Disposition':
            "attachment; filename*=UTF-8''" +
            encodeURIComponent(ref.name).replace(/['()*]/g, (char) => '%' + char.charCodeAt(0).toString(16)),
          'X-Content-Type-Options': 'nosniff',
          'Cache-Control': 'private, no-store',
        })
        let size = 0
        for (;;) {
          controller.signal.throwIfAborted()
          const next = await reader.read()
          if (next.done) break
          size += next.value.byteLength
          if (size > ref.byteSize || size > FLEET_FILE_LIMITS.downloadMaxBytes) throw new Error('Oversized file')
          if (!res.write(next.value)) await once(res, 'drain', { signal: controller.signal })
        }
        if (size !== ref.byteSize) throw new Error('Truncated file')
        res.end()
        return { stream: true }
      } catch (error) {
        if (!res.headersSent && !res.destroyed) throw error
        res.destroy()
        return { stream: true }
      } finally {
        controller.abort()
        await reader?.cancel().catch(() => undefined)
        reader?.releaseLock()
        res.off('close', closed)
      }
    }
    case 'botImage': {
      const run = url.searchParams.get('run')
      const response = await ctx.lifecycle.instanceFor(id).image(params.imageId, run)
      const mediaType = response.headers.get('content-type')!
      const expected = Number(response.headers.get('content-length'))
      res.writeHead(200, {
        'Content-Type': mediaType,
        'Content-Length': expected,
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'private, max-age=86400',
      })
      let size = 0
      try {
        for await (const part of response.body!) {
          size += part.length
          if (size > FLEET_IMAGE_LIMITS.imageReadMaxBytes || size > expected)
            throw new Error('Oversized instance image')
          if (!res.write(part)) await new Promise<void>((resolve) => res.once('drain', resolve))
        }
        if (size !== expected) throw new Error('Truncated instance image')
        res.end()
      } catch {
        res.destroy()
      }
      return { stream: true }
    }
    case 'botMessageSend': {
      const input = body as FleetSendMessageRequest,
        scope = 'botMessageSend:' + id
      requireAttachmentCapabilities(ctx, id, input.attachments)
      // Preserve receipts written before image inputs had an explicit kind.
      const fingerprint = {
        ...input,
        attachments: input.attachments.map((attachment) => {
          if (attachment.kind !== 'image') return attachment
          const { kind: _kind, ...legacy } = attachment
          return legacy
        }),
      }
      const hash = createHash('sha256').update(JSON.stringify(fingerprint)).digest('hex')
      // A message that refers to a run tells the bot which one, for it to read.
      if (input.citation && !ctx.lifecycle.statuses.get(id)?.capabilities.includes(FLEET_ROUTINE_CONVERSATIONS_FEATURE))
        throw new GatewayError('PROTOCOL_INCOMPATIBLE', 'Update this bot to refer to its routine runs')
      const citation = input.citation ? ctx.routines!.citation(id, input.citation.runId) : undefined
      return ownerMessage(ctx, id, scope, input.idempotencyKey, hash, () =>
        ctx.lifecycle.instanceFor(id).postInput({
          text: input.text,
          attachments: input.attachments,
          idempotencyKey: input.idempotencyKey,
          source: 'owner',
          ...(citation ? { citation } : {}),
        })
      )
    }
    case 'botMessageDelete':
      await ctx.lifecycle.instanceFor(id).deleteInput(params.inputId)
      return { status: 204 }
    case 'botMessagePatch': {
      if (!ctx.lifecycle.statuses.get(id)?.capabilities.includes(FLEET_QUEUE_MANAGE_FEATURE))
        throw new GatewayError('PROTOCOL_INCOMPATIBLE', 'Update this bot to edit or reorder queued messages')
      await ctx.lifecycle.instanceFor(id).patchInput(params.inputId, body as FleetPatchQueuedMessageRequest)
      return { status: 204 }
    }
    case 'botMessageEdit': {
      const input = body as FleetEditMessageRequest
      if (!ctx.lifecycle.statuses.get(id)?.capabilities.includes(FLEET_MESSAGE_EDIT_FEATURE))
        throw new GatewayError('PROTOCOL_INCOMPATIBLE', 'Update this bot to edit messages')
      requireAttachmentCapabilities(ctx, id, input.attachments)
      const hash = createHash('sha256')
        .update(JSON.stringify({ inputId: params.inputId, ...input }))
        .digest('hex')
      return ownerMessage(ctx, id, 'botMessageEdit:' + id, input.idempotencyKey, hash, () =>
        ctx.lifecycle.instanceFor(id).editInput(params.inputId, input)
      )
    }
    case 'botInteractionResolve':
      await ctx.lifecycle.instanceFor(id).resolveInteraction(params.interactionId, body)
      return { status: 204 }
    case 'botConversationCall':
      return { body: await ctx.lifecycle.instanceFor(id).conversationCall(body as FleetConversationCallRequest) }
    case 'botUiOpen':
      await ctx.lifecycle.instanceFor(id).uiOpen(body)
      return { status: 204 }
    case 'botTakeover': {
      requireBot(ctx, id)
      const device = ctx.auth.device(res.req?.headers.authorization)
      return { body: await ctx.lifecycle.takeover(id, device.id, device.name) }
    }
    case 'botTakeoverRelease': {
      requireBot(ctx, id)
      const device = ctx.auth.device(res.req?.headers.authorization)
      return { body: await ctx.lifecycle.releaseTakeover(id, device.id, body.note, body.continue) }
    }
    case 'botScreenTicket': {
      requireBot(ctx, id)
      const device = ctx.auth.device(res.req?.headers.authorization)
      return { body: ctx.screen!.ticket(id, device.id, body.mode, body.surface, body.origin ?? null), status: 201 }
    }
    case 'screen':
    case 'bridge':
      throw new GatewayError('INVALID_REQUEST', 'WebSocket upgrade required')
    case 'botRoutinesList':
      requireBot(ctx, id)
      return { body: { routines: ctx.routines!.list(id) } }
    case 'botRoutinesCreate':
      requireBot(ctx, id)
      return { body: ctx.routines!.create(id, body), status: 201 }
    case 'botRoutinePatch':
      requireBot(ctx, id)
      return { body: ctx.routines!.patch(id, params.rid, body) }
    case 'botRoutineDelete':
      requireBot(ctx, id)
      ctx.routines!.delete(id, params.rid)
      return { status: 204 }
    case 'botRoutineRun':
      requireBot(ctx, id)
      return { body: await ctx.routines!.run(id, params.rid) }
    // A Mac links only itself; it may list a bot's Macs, and remove another Mac's link, but never act as another Mac.
    case 'botDesktopLinkPut': {
      requireBot(ctx, id)
      const device = ctx.auth.device(res.req?.headers.authorization)
      return { body: ctx.desktops!.linkDevice(id, device, (body as FleetDesktopLinkRequest).name) }
    }
    case 'botDesktopLinkDelete': {
      requireBotRecord(ctx, id)
      ctx.desktops!.unlinkDevice(id, ctx.auth.device(res.req?.headers.authorization).id)
      return { status: 204 }
    }
    case 'botDesktopLinks': {
      // An archived bot keeps its links (restoring it restores its access); a deleted one has none.
      requireBotRecord(ctx, id)
      return { body: { links: ctx.desktops!.views(id, ctx.auth.device(res.req?.headers.authorization).id) } }
    }
    case 'botDesktopLinkRemove':
      requireBotRecord(ctx, id)
      ctx.desktops!.remove(id, params.desktopId)
      return { status: 204 }
    case 'desktopCallResult':
      ctx.desktops!.result(
        params.callId,
        ctx.auth.device(res.req?.headers.authorization).id,
        body as FleetDesktopCallResult
      )
      return { status: 204 }
    case 'inbox':
      return {
        body: {
          items: ctx.lifecycle.inbox(),
        },
      }
    case 'attention':
      return { body: ctx.attention!.snapshot() }
    case 'attentionSeen':
      return { body: await ctx.attention!.seen(body as FleetAttentionSeenRequest) }
    case 'peerMessages':
      return { body: { messages: ctx.store.peerMessages(number(url.searchParams.get('limit'), 200, 200)) } }
    case 'activity':
      return {
        body: {
          // Environment entries only when asked: Macs from before environments cannot read their kinds.
          entries: ctx.store.activity(
            number(url.searchParams.get('after'), Number.MAX_SAFE_INTEGER, 0),
            number(url.searchParams.get('limit'), 500, 200),
            url.searchParams.get('includeEnvironmentActivity') === '1'
          ),
          lastSeq: ctx.store.lastActivitySeq(),
        },
      }
    // A computer links only itself as a runner; it may list a bot's runners and jobs, remove another computer's link,
    // or cancel a job. A runner reports and moves on only the jobs assigned to it: its own token names it.
    case 'botRunnerLinkPut': {
      requireBot(ctx, id)
      const device = ctx.auth.device(res.req?.headers.authorization)
      return { body: ctx.runners!.linkDevice(id, device, (body as FleetRunnerLinkRequest).name) }
    }
    case 'botRunnerLinkDelete':
      requireBotRecord(ctx, id)
      ctx.runners!.unlinkDevice(id, ctx.auth.device(res.req?.headers.authorization).id)
      return { status: 204 }
    case 'botRunnerLinks':
      requireBotRecord(ctx, id)
      return { body: { links: ctx.runners!.views(id, ctx.auth.device(res.req?.headers.authorization).id) } }
    case 'botRunnerLinkRemove':
      requireBotRecord(ctx, id)
      ctx.runners!.remove(id, params.runnerId)
      return { status: 204 }
    case 'botRunnerJobs':
      requireBotRecord(ctx, id)
      return { body: { jobs: ctx.runners!.jobs(id) } }
    case 'botRunnerJobCancel':
      requireBotRecord(ctx, id)
      return { body: ctx.runners!.cancel(id, params.jobId) }
    case 'botRunnerJobLogRead':
      requireBotRecord(ctx, id)
      return { body: await ctx.runners!.readLog(id, params.jobId, logQuery(url)) }
    case 'runnerState':
      return {
        body: ctx.runners!.report(ctx.auth.device(res.req?.headers.authorization).id, body as FleetRunnerStateRequest),
      }
    case 'runnerJobAccept':
      ctx.runners!.accept(params.jobId, ctx.auth.device(res.req?.headers.authorization).id)
      return { status: 204 }
    case 'runnerJobProgress':
      ctx.runners!.progress(params.jobId, ctx.auth.device(res.req?.headers.authorization).id)
      return { status: 204 }
    case 'runnerJobUsage':
      ctx.runners!.usage(
        params.jobId,
        ctx.auth.device(res.req?.headers.authorization).id,
        body as FleetRunnerJobUsageRequest
      )
      return { status: 204 }
    case 'runnerJobFinish':
      ctx.runners!.finish(
        params.jobId,
        ctx.auth.device(res.req?.headers.authorization).id,
        body as FleetRunnerJobFinishRequest
      )
      return { status: 204 }
    case 'events':
      ctx.events.add(res, ctx.store.lastActivitySeq(), ctx.auth.device(res.req?.headers.authorization).id, {
        reasoning: fleetReaderWantsReasoning(url.searchParams),
        // A Mac that answers desktop calls says so; until it does, it is offline for the bots it linked.
        desktopBridge: url.searchParams.get(FLEET_DESKTOP_BRIDGE_QUERY) === '1',
        routineRuns: fleetReaderWantsRoutineRuns(url.searchParams),
        peerThreads: fleetReaderWantsPeerThreads(url.searchParams),
        runners: fleetReaderWantsRunners(url.searchParams),
        backups: fleetReaderWantsBackups(url.searchParams),
        attention: fleetReaderAttentionMode(url.searchParams),
      })
      return { stream: true }
    default:
      throw new GatewayError('NOT_FOUND', 'Route not found')
  }
}
