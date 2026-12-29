import {
  FLEET_SETTINGS_OPERATIONS,
  type FleetPluginSettingsOperation,
  type FleetSettingsInput,
  type FleetSettingsOutput,
  fleetPluginSettingsTimeoutMs,
  fleetSettingsRouteKey,
} from '@maestrly/bot-fleet-protocol'
import {
  FLEET_BOT_MOVE_LIMITS,
  FLEET_BOT_MOVE_SHA256_HEADER,
  FLEET_INSTANCE_ROUTES,
  FLEET_FILE_LIMITS,
  type FleetInstanceBotFreeze,
  type FleetInstanceBotImport,
  fleetFileIdSchema,
  type FleetFileRef,
  type FleetFileSettings,
  type FleetBotOwnSkillAction,
  type FleetBotOwnSkillsSettings,
  type FleetFilesDeleteRequest,
  FLEET_PROTOCOL_HEADER,
  FLEET_CANCEL_CONVERSATION_QUERY,
  FLEET_PROTOCOL_VERSION,
  FLEET_IMAGE_LIMITS,
  FLEET_CHAT_ATTENTION_QUERY,
  FLEET_ROUTINE_RUNS_QUERY,
  FLEET_REASONING_QUERY,
  fleetImageMediaTypeSchema,
  buildPath,
  fleetInstanceEventSchema,
  type FleetBotMemoryPatchRequest,
  type FleetEditMessageRequest,
  type FleetPatchQueuedMessageRequest,
  type FleetInstanceBotInstall,
  type FleetInstanceEnvironmentStatus,
  type FleetInstanceInput,
  type FleetInstanceStatus,
  type FleetInstanceStorage,
  type FleetInstanceBackupSnapshot,
  type FleetInstanceProfile,
  type FleetInteractionResolution,
  type FleetAddApiKeyAccountRequest,
  type FleetConversationCallRequest,
  type FleetUiOpenRequest,
  type FleetAccountImportRequest,
  type FleetChatAttentionClearRequest,
  type FleetChatAttentionClearResponse,
  type FleetImportResults,
  type FleetLoginStartRequest,
  type FleetLoginCallbackRequest,
  type FleetSkillInstallRequest,
  type FleetSkillInstallResponse,
  type FleetMcpImportRequest,
  type FleetDesktopCallResult,
  type FleetHostDesktopCallRequest,
  type FleetInstanceRunnerJobState,
  type FleetRunnerJobLogPage,
} from '@maestrly/bot-fleet-protocol'
import { createHash } from 'node:crypto'
import http from 'node:http'
import { type Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { GatewayError } from './errors.js'

type Routes = typeof FLEET_INSTANCE_ROUTES
/** How long reading a piece of a runner job's log may take. */
const RUNNER_LOG_READ_MS = 10_000
/** How long freezing a bot, or packing it before its first byte streams, may take. */
const BOT_MOVE_STEP_MS = 10 * 60_000
/** How long an environment may take to copy its database for a backup. */
const BACKUP_PREPARE_MS = 10 * 60_000
/**
 * Node's `fetch` gives up on an answer whose headers take longer than this, whatever its signal allows: a call that may
 * wait longer (freezing a bot hashes all its files) goes through `node:http`, which waits as long as the signal does.
 */
const FETCH_HEADERS_TIMEOUT_MS = 300_000
interface TextRequest {
  url: string
  method: string
  headers: Record<string, string>
  body: string | undefined
  signal: AbortSignal
}
async function fetchText(request: TextRequest): Promise<{ status: number; text: string }> {
  const response = await fetch(request.url, { ...request, redirect: 'error' })
  return { status: response.status, text: await response.text() }
}
function httpText(request: TextRequest): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const outgoing = http.request(
      request.url,
      {
        method: request.method,
        signal: request.signal,
        headers:
          request.body === undefined
            ? request.headers
            : { ...request.headers, 'Content-Length': String(Buffer.byteLength(request.body)) },
      },
      (response) => {
        const chunks: Buffer[] = []
        response.on('data', (chunk: Buffer) => chunks.push(chunk))
        response.on('end', () =>
          resolve({ status: response.statusCode ?? 500, text: Buffer.concat(chunks).toString('utf8') })
        )
        response.on('error', reject)
      }
    )
    outgoing.on('error', reject)
    outgoing.end(request.body)
  })
}

/**
 * Streams a frozen bot's package from the environment it leaves to the one it joins, through the gateway and never
 * whole in its memory. The gateway counts and hashes the bytes on their way: a package larger than its environment
 * announced is cut, and one that ends short or hashes otherwise fails the upload, which the receiving environment
 * then discards. `onImporting` runs once the first leg answered and the second starts.
 */
export async function relayBotPackage(
  source: InstanceClient,
  target: InstanceClient,
  botId: string,
  onImporting: () => void
): Promise<FleetInstanceBotImport> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), FLEET_BOT_MOVE_LIMITS.transferTimeoutMs)
  try {
    const exported = await source.botExport(botId, controller.signal)
    onImporting()
    const hash = createHash('sha256')
    let size = 0
    const checking = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        size += chunk.length
        if (size > exported.size)
          return callback(new GatewayError('INSTANCE_UNAVAILABLE', 'The bot package is larger than announced'))
        hash.update(chunk)
        callback(null, chunk)
      },
      flush(callback) {
        callback(
          size === exported.size && hash.digest('hex') === exported.sha256
            ? null
            : new GatewayError('INSTANCE_UNAVAILABLE', 'The bot package did not arrive whole')
        )
      },
    })
    exported.body.on('error', (error) => checking.destroy(error))
    return await target.botImport(
      botId,
      exported.body.pipe(checking),
      { size: exported.size, sha256: exported.sha256 },
      controller.signal
    )
  } finally {
    clearTimeout(timer)
    controller.abort()
  }
}
/**
 * An instance that could not be reached, or did not answer in time: its whole environment is unavailable. An instance
 * that answers, even with an error or an unusable answer about one bot, is reachable.
 */
export class InstanceUnreachableError extends GatewayError {
  constructor() {
    super('INSTANCE_UNAVAILABLE', 'Bot instance unavailable')
  }
}
const invalidResponse = () => new GatewayError('INSTANCE_UNAVAILABLE', 'Invalid bot instance response')
/** What an instance answered with an error, as the gateway passes it on: its own code when the gateway knows it. */
function instanceError(text: string): GatewayError {
  let code = 'INSTANCE_UNAVAILABLE'
  let message = 'Bot instance request failed'
  try {
    const value = JSON.parse(text) as { code?: string; message?: string }
    if (value.code) code = value.code
    if (typeof value.message === 'string') message = value.message
  } catch {}
  return new GatewayError(
    code === 'CONFLICT'
      ? 'CONFLICT'
      : code === 'INVALID_REQUEST'
        ? 'INVALID_REQUEST'
        : code === 'NOT_FOUND'
          ? 'NOT_FOUND'
          : 'INSTANCE_UNAVAILABLE',
    message
  )
}
/**
 * The bot a client speaks for. An instance with the `environments` capability serves each bot under
 * `/v1/bots/:botId`; an older one runs a single bot on the unprefixed routes.
 */
export type InstanceBotScope = { botId: string; environments: boolean }
/**
 * The control API of an environment's Maestrly. Accounts, subscriptions, sign-ins, skills, MCP servers, the settings
 * window and the event stream belong to the environment; `forBot` gives a client whose conversation, queue, hold and
 * memory calls address one of its bots.
 */
export class InstanceClient {
  constructor(
    readonly environmentId: string,
    readonly controlToken: string,
    readonly origin = 'http://maestrly-env-' + environmentId + ':7680',
    readonly timeoutMs = 15000,
    readonly scope: InstanceBotScope | null = null
  ) {}
  /** The same instance, addressing one bot: through its own routes when the instance has environments. */
  forBot(botId: string, environments: boolean): InstanceClient {
    return new InstanceClient(this.environmentId, this.controlToken, this.origin, this.timeoutMs, {
      botId,
      environments,
    })
  }
  /**
   * A bot call: the prefixed route of an environment instance, or the route an older instance (whose one bot needs no
   * name) has always had.
   */
  private botCall<L extends keyof Routes, P extends keyof Routes>(
    legacy: L,
    prefixed: P,
    params: Record<string, string> = {},
    query?: Record<string, string | number | undefined>,
    body?: unknown,
    timeoutMs?: number
  ): Promise<any> {
    return this.scope?.environments
      ? this.call(prefixed, { ...params, botId: this.scope.botId }, query, body, timeoutMs)
      : this.call(legacy, params, query, body, timeoutMs)
  }
  private async call<K extends keyof Routes>(
    key: K,
    params: Record<string, string> = {},
    query?: Record<string, string | number | undefined>,
    body?: unknown,
    timeoutMs = this.timeoutMs,
    signal?: AbortSignal
  ): Promise<any> {
    const route = FLEET_INSTANCE_ROUTES[key]
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    const request = {
      url: this.origin + buildPath(route.path, params, query),
      method: route.method,
      headers: {
        [FLEET_PROTOCOL_HEADER]: String(FLEET_PROTOCOL_VERSION),
        Authorization: 'Bearer ' + this.controlToken,
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: signal ? AbortSignal.any([signal, controller.signal]) : controller.signal,
    }
    let status: number, text: string
    try {
      ;({ status, text } = await (timeoutMs > FETCH_HEADERS_TIMEOUT_MS ? httpText(request) : fetchText(request)))
    } catch {
      throw new InstanceUnreachableError()
    } finally {
      clearTimeout(timer)
    }
    if (status < 200 || status > 299) throw instanceError(text)
    // A route that answers with a body is never taken to have succeeded without one.
    if (status === 204) {
      if (route.response) throw invalidResponse()
      return undefined
    }
    let value: unknown
    try {
      value = JSON.parse(text)
    } catch {
      throw invalidResponse()
    }
    if (!route.response) return value
    const parsed = route.response.safeParse(value)
    if (!parsed.success) throw invalidResponse()
    return parsed.data
  }
  async settingsAccounts(input: FleetSettingsInput<'accounts'>): Promise<FleetSettingsOutput<'accounts'>> {
    FLEET_SETTINGS_OPERATIONS.accounts.input.parse(input)
    return FLEET_SETTINGS_OPERATIONS.accounts.response.parse(
      await this.call('settingsAccounts', {}, undefined, undefined, 30000)
    )
  }
  async settingsPatchAccount(input: FleetSettingsInput<'patchAccount'>): Promise<FleetSettingsOutput<'patchAccount'>> {
    FLEET_SETTINGS_OPERATIONS.patchAccount.input.parse(input)
    return FLEET_SETTINGS_OPERATIONS.patchAccount.response.parse(
      await this.call('settingsPatchAccount', { providerId: input.providerId }, undefined, input, 30000)
    )
  }
  async settingsRenameSubscription(
    input: FleetSettingsInput<'renameSubscription'>
  ): Promise<FleetSettingsOutput<'renameSubscription'>> {
    return FLEET_SETTINGS_OPERATIONS.renameSubscription.response.parse(
      await this.call(
        'settingsRenameSubscription',
        { kind: input.kind, slot: input.slot ?? 'default' },
        undefined,
        input,
        30000
      )
    )
  }
  async settingsRemoveAccount(
    input: FleetSettingsInput<'removeAccount'>
  ): Promise<FleetSettingsOutput<'removeAccount'>> {
    return FLEET_SETTINGS_OPERATIONS.removeAccount.response.parse(
      await this.call('settingsRemoveAccount', { providerId: input.providerId }, undefined, input, 30000)
    )
  }
  async settingsRemoveSubscription(
    input: FleetSettingsInput<'removeSubscription'>
  ): Promise<FleetSettingsOutput<'removeSubscription'>> {
    return FLEET_SETTINGS_OPERATIONS.removeSubscription.response.parse(
      await this.call(
        'settingsRemoveSubscription',
        { kind: input.kind, slot: input.slot ?? 'default' },
        undefined,
        input,
        30000
      )
    )
  }
  async settingsModels(input: FleetSettingsInput<'models'>): Promise<FleetSettingsOutput<'models'>> {
    FLEET_SETTINGS_OPERATIONS.models.input.parse(input)
    return FLEET_SETTINGS_OPERATIONS.models.response.parse(
      await this.call('settingsModels', {}, undefined, undefined, 30000)
    )
  }
  async settingsSetModelFilter(
    input: FleetSettingsInput<'setModelFilter'>
  ): Promise<FleetSettingsOutput<'setModelFilter'>> {
    return FLEET_SETTINGS_OPERATIONS.setModelFilter.response.parse(
      await this.call('settingsSetModelFilter', { providerId: input.providerId }, undefined, input, 30000)
    )
  }
  async settingsSkills(input: FleetSettingsInput<'skills'>): Promise<FleetSettingsOutput<'skills'>> {
    FLEET_SETTINGS_OPERATIONS.skills.input.parse(input)
    return FLEET_SETTINGS_OPERATIONS.skills.response.parse(
      await this.call('settingsSkills', {}, undefined, undefined, 30000)
    )
  }
  async settingsSkill(input: FleetSettingsInput<'skill'>): Promise<FleetSettingsOutput<'skill'>> {
    FLEET_SETTINGS_OPERATIONS.skill.input.parse(input)
    return FLEET_SETTINGS_OPERATIONS.skill.response.parse(
      await this.call('settingsSkill', { name: input.name }, undefined, undefined, 30000)
    )
  }
  async settingsCreateSkill(input: FleetSettingsInput<'createSkill'>): Promise<FleetSettingsOutput<'createSkill'>> {
    FLEET_SETTINGS_OPERATIONS.createSkill.input.parse(input)
    return FLEET_SETTINGS_OPERATIONS.createSkill.response.parse(
      await this.call('settingsCreateSkill', {}, undefined, input, 30000)
    )
  }
  async settingsWriteSkill(input: FleetSettingsInput<'writeSkill'>): Promise<FleetSettingsOutput<'writeSkill'>> {
    FLEET_SETTINGS_OPERATIONS.writeSkill.input.parse(input)
    return FLEET_SETTINGS_OPERATIONS.writeSkill.response.parse(
      await this.call('settingsWriteSkill', { name: input.name }, undefined, input, 30000)
    )
  }
  async settingsSetSkillEnabled(
    input: FleetSettingsInput<'setSkillEnabled'>
  ): Promise<FleetSettingsOutput<'setSkillEnabled'>> {
    return FLEET_SETTINGS_OPERATIONS.setSkillEnabled.response.parse(
      await this.call('settingsSetSkillEnabled', { name: input.name }, undefined, input, 30000)
    )
  }
  async settingsRemoveSkill(input: FleetSettingsInput<'removeSkill'>): Promise<FleetSettingsOutput<'removeSkill'>> {
    FLEET_SETTINGS_OPERATIONS.removeSkill.input.parse(input)
    return FLEET_SETTINGS_OPERATIONS.removeSkill.response.parse(
      await this.call('settingsRemoveSkill', { name: input.name }, undefined, input, 30000)
    )
  }
  async settingsSearchSkills(input: FleetSettingsInput<'searchSkills'>): Promise<FleetSettingsOutput<'searchSkills'>> {
    FLEET_SETTINGS_OPERATIONS.searchSkills.input.parse(input)
    return FLEET_SETTINGS_OPERATIONS.searchSkills.response.parse(
      await this.call('settingsSearchSkills', {}, undefined, input, 30000)
    )
  }
  async settingsInstallSkill(input: FleetSettingsInput<'installSkill'>): Promise<FleetSettingsOutput<'installSkill'>> {
    FLEET_SETTINGS_OPERATIONS.installSkill.input.parse(input)
    return FLEET_SETTINGS_OPERATIONS.installSkill.response.parse(
      await this.call('settingsInstallSkill', {}, undefined, input, 120000)
    )
  }
  async settingsSkillGroups(input: FleetSettingsInput<'skillGroups'>): Promise<FleetSettingsOutput<'skillGroups'>> {
    FLEET_SETTINGS_OPERATIONS.skillGroups.input.parse(input)
    return FLEET_SETTINGS_OPERATIONS.skillGroups.response.parse(
      await this.call('settingsSkillGroups', {}, undefined, undefined, 30000)
    )
  }
  async settingsCreateSkillGroup(
    input: FleetSettingsInput<'createSkillGroup'>
  ): Promise<FleetSettingsOutput<'createSkillGroup'>> {
    return FLEET_SETTINGS_OPERATIONS.createSkillGroup.response.parse(
      await this.call('settingsCreateSkillGroup', {}, undefined, input, 30000)
    )
  }
  async settingsUpdateSkillGroup(
    input: FleetSettingsInput<'updateSkillGroup'>
  ): Promise<FleetSettingsOutput<'updateSkillGroup'>> {
    return FLEET_SETTINGS_OPERATIONS.updateSkillGroup.response.parse(
      await this.call('settingsUpdateSkillGroup', { id: input.id }, undefined, input, 30000)
    )
  }
  async settingsRemoveSkillGroup(
    input: FleetSettingsInput<'removeSkillGroup'>
  ): Promise<FleetSettingsOutput<'removeSkillGroup'>> {
    return FLEET_SETTINGS_OPERATIONS.removeSkillGroup.response.parse(
      await this.call('settingsRemoveSkillGroup', { id: input.id }, undefined, input, 30000)
    )
  }
  async settingsMcpServers(input: FleetSettingsInput<'mcpServers'>): Promise<FleetSettingsOutput<'mcpServers'>> {
    FLEET_SETTINGS_OPERATIONS.mcpServers.input.parse(input)
    return FLEET_SETTINGS_OPERATIONS.mcpServers.response.parse(
      await this.call('settingsMcpServers', {}, undefined, undefined, 30000)
    )
  }
  async settingsMcpServer(input: FleetSettingsInput<'mcpServer'>): Promise<FleetSettingsOutput<'mcpServer'>> {
    FLEET_SETTINGS_OPERATIONS.mcpServer.input.parse(input)
    return FLEET_SETTINGS_OPERATIONS.mcpServer.response.parse(
      await this.call('settingsMcpServer', { id: input.id }, undefined, undefined, 30000)
    )
  }
  async settingsCreateMcpServer(
    input: FleetSettingsInput<'createMcpServer'>
  ): Promise<FleetSettingsOutput<'createMcpServer'>> {
    return FLEET_SETTINGS_OPERATIONS.createMcpServer.response.parse(
      await this.call('settingsCreateMcpServer', {}, undefined, input, 30000)
    )
  }
  async settingsPatchMcpServer(
    input: FleetSettingsInput<'patchMcpServer'>
  ): Promise<FleetSettingsOutput<'patchMcpServer'>> {
    return FLEET_SETTINGS_OPERATIONS.patchMcpServer.response.parse(
      await this.call('settingsPatchMcpServer', { id: input.id }, undefined, input, 30000)
    )
  }
  async settingsRemoveMcpServer(
    input: FleetSettingsInput<'removeMcpServer'>
  ): Promise<FleetSettingsOutput<'removeMcpServer'>> {
    return FLEET_SETTINGS_OPERATIONS.removeMcpServer.response.parse(
      await this.call('settingsRemoveMcpServer', { id: input.id }, undefined, input, 30000)
    )
  }
  async settingsTestMcpServer(
    input: FleetSettingsInput<'testMcpServer'>
  ): Promise<FleetSettingsOutput<'testMcpServer'>> {
    return FLEET_SETTINGS_OPERATIONS.testMcpServer.response.parse(
      await this.call('settingsTestMcpServer', { id: input.id }, undefined, input, 30000)
    )
  }
  async settingsRuntimes(input: FleetSettingsInput<'runtimes'>): Promise<FleetSettingsOutput<'runtimes'>> {
    FLEET_SETTINGS_OPERATIONS.runtimes.input.parse(input)
    return FLEET_SETTINGS_OPERATIONS.runtimes.response.parse(
      await this.call('settingsRuntimes', {}, undefined, undefined, 30000)
    )
  }
  async settingsRuntimeAction(
    input: FleetSettingsInput<'runtimeAction'>
  ): Promise<FleetSettingsOutput<'runtimeAction'>> {
    return FLEET_SETTINGS_OPERATIONS.runtimeAction.response.parse(
      await this.call('settingsRuntimeAction', { id: input.id }, undefined, input, 30000)
    )
  }
  async settingsSetRuntimeAutomatic(
    input: FleetSettingsInput<'setRuntimeAutomatic'>
  ): Promise<FleetSettingsOutput<'setRuntimeAutomatic'>> {
    return FLEET_SETTINGS_OPERATIONS.setRuntimeAutomatic.response.parse(
      await this.call('settingsSetRuntimeAutomatic', { id: input.id }, undefined, input, 30000)
    )
  }
  async settingsPreferences(input: FleetSettingsInput<'preferences'>): Promise<FleetSettingsOutput<'preferences'>> {
    FLEET_SETTINGS_OPERATIONS.preferences.input.parse(input)
    return FLEET_SETTINGS_OPERATIONS.preferences.response.parse(
      await this.call('settingsPreferences', {}, undefined, undefined, 30000)
    )
  }
  async settingsSetPreferences(
    input: FleetSettingsInput<'setPreferences'>
  ): Promise<FleetSettingsOutput<'setPreferences'>> {
    return FLEET_SETTINGS_OPERATIONS.setPreferences.response.parse(
      await this.call('settingsSetPreferences', {}, undefined, input, 30000)
    )
  }
  /** One plugin operation of the environment: path identifiers come from the validated input, reads send no body. */
  async settingsPluginOperation<K extends FleetPluginSettingsOperation>(
    operation: K,
    input: FleetSettingsInput<K>
  ): Promise<FleetSettingsOutput<K>> {
    const { method, path, input: inputSchema, response } = FLEET_SETTINGS_OPERATIONS[operation]
    const valid = inputSchema.parse(input) as Record<string, unknown>
    const params = Object.fromEntries(
      [...path.matchAll(/:([A-Za-z][A-Za-z0-9_]*)/g)].map(([, name]) => [name, String(valid[name])])
    )
    return response.parse(
      await this.call(
        fleetSettingsRouteKey(operation),
        params,
        undefined,
        method === 'GET' ? undefined : valid,
        fleetPluginSettingsTimeoutMs(operation)
      )
    ) as FleetSettingsOutput<K>
  }
  async settingsAccountPools(input: FleetSettingsInput<'accountPools'>): Promise<FleetSettingsOutput<'accountPools'>> {
    FLEET_SETTINGS_OPERATIONS.accountPools.input.parse(input)
    return FLEET_SETTINGS_OPERATIONS.accountPools.response.parse(
      await this.call('settingsAccountPools', {}, undefined, undefined, 30000)
    )
  }
  async settingsSetAccountPool(
    input: FleetSettingsInput<'setAccountPool'>
  ): Promise<FleetSettingsOutput<'setAccountPool'>> {
    return FLEET_SETTINGS_OPERATIONS.setAccountPool.response.parse(
      await this.call('settingsSetAccountPool', { kind: input.kind }, undefined, input, 30000)
    )
  }
  // instance.ts
  memoriesList(status: 'active' | 'archived' | 'superseded' | 'all' = 'active') {
    return this.botCall('memoriesList', 'botMemoriesList', {}, { status })
  }
  memoryPatch(id: string, body: FleetBotMemoryPatchRequest) {
    return this.botCall('memoryPatch', 'botMemoryPatch', { id }, undefined, body)
  }
  memoryDelete(id: string) {
    return this.botCall('memoryDelete', 'botMemoryDelete', { id })
  }

  health() {
    return this.call('health')
  }
  status(): Promise<FleetInstanceStatus> {
    return this.botCall('status', 'botStatus')
  }
  /** Installs a bot on an instance that predates environments, which runs a single bot. */
  putProfile(body: FleetInstanceProfile): Promise<FleetInstanceStatus> {
    return this.call('profile', {}, undefined, body)
  }
  environmentStatus(): Promise<FleetInstanceEnvironmentStatus> {
    return this.call('environmentStatus')
  }
  /** Capability `environment-storage`: its latest disk figures; `folder` also measures a workspaces host's own folder. */
  environmentStorage(folder: boolean): Promise<FleetInstanceStorage> {
    return this.call('environmentStorage', {}, folder ? { folder: 1 } : undefined)
  }
  /**
   * Capability `environment-backup`: the environment writes a consistent copy of its database for a backup. A large
   * database takes minutes to copy while the environment goes on running.
   */
  environmentBackupPrepare(): Promise<FleetInstanceBackupSnapshot> {
    return this.call('environmentBackupPrepare', {}, undefined, undefined, BACKUP_PREPARE_MS)
  }
  /** Capability `environment-backup`: removes the copy once the backup read it. */
  environmentBackupRelease(): Promise<void> {
    return this.call('environmentBackupRelease', {}, undefined, undefined, 30_000)
  }
  /** Starts the environment's runtime checks; they run in the background there. */
  runtimesCheck(): Promise<{ ok: true }> {
    return this.call('runtimesCheck')
  }
  /** The model options of the environment's accounts, for its default compaction model (`environment-compaction`). */
  environmentSelections() {
    return this.call('environmentSelections')
  }
  /**
   * One bot's call, run by a workspaces host (`host-desktop-calls`): waits for its answer until `timeoutMs`, or until
   * `signal` gives up first.
   */
  hostDesktopCall(
    body: FleetHostDesktopCallRequest,
    timeoutMs: number,
    signal?: AbortSignal
  ): Promise<FleetDesktopCallResult> {
    return this.call('hostDesktopCall', {}, undefined, body, timeoutMs, signal)
  }
  /** Tells a workspaces host that the gateway changed one of its bots' links, so it checks its own side. */
  hostDesktopLinksChanged(botId: string): Promise<void> {
    return this.call('hostDesktopLinksChanged', {}, undefined, { botId })
  }
  /** Tells a bot's environment where one of its jobs stands (`runner-jobs`). */
  runnerJobState(jobId: string, body: FleetInstanceRunnerJobState): Promise<void> {
    if (!this.scope?.environments)
      throw new GatewayError('BOT_NOT_RUNNING', "This bot's environment cannot take runner jobs")
    return this.call('botRunnerJobState', { botId: this.scope.botId, jobId }, undefined, body)
  }
  /** A piece of a bot's runner job log, from the end of the log or from `offset` on (`runner-jobs`). */
  runnerJobLog(jobId: string, query: { offset?: number; limit?: number }): Promise<FleetRunnerJobLogPage> {
    if (!this.scope?.environments)
      throw new GatewayError('BOT_NOT_RUNNING', "This bot's environment cannot take runner jobs")
    return this.call('botRunnerJobLogRead', { botId: this.scope.botId, jobId }, query, undefined, RUNNER_LOG_READ_MS)
  }
  /** Installs a bot in the environment, or updates it: its profile, display slot and gateway token. */
  botInstall(botId: string, body: FleetInstanceBotInstall): Promise<FleetInstanceStatus> {
    return this.call('botInstall', { botId }, undefined, body)
  }
  /** Uninstalls a bot and keeps its data, or with `purge` deletes its conversation, memory space and folders too. */
  botUninstall(botId: string, purge: boolean, timeoutMs = this.timeoutMs): Promise<void> {
    return this.call('botUninstall', { botId }, purge ? { purge: 1 } : undefined, undefined, timeoutMs)
  }
  /** Freezes a bot for its move (`bot-move`); hashing what it moves with may take a while. */
  botFreeze(botId: string): Promise<FleetInstanceBotFreeze> {
    return this.call('botFreeze', { botId }, undefined, undefined, BOT_MOVE_STEP_MS)
  }
  /**
   * A frozen bot's package as it streams from its environment, with the size and SHA-256 it announced. The
   * environment packs the bot before its first byte, which may take a while; the stream then lasts as long as
   * `signal` allows.
   */
  botExport(botId: string, signal: AbortSignal): Promise<{ body: Readable; size: number; sha256: string }> {
    const url = new URL(this.origin + buildPath(FLEET_INSTANCE_ROUTES.botExport.path, { botId }))
    return new Promise((resolve, reject) => {
      let settled = false
      const fail = (error: unknown) => {
        if (settled) return
        settled = true
        clearTimeout(packing)
        request.destroy()
        reject(error instanceof GatewayError ? error : new InstanceUnreachableError())
      }
      const request = http.get(url, {
        signal,
        headers: {
          [FLEET_PROTOCOL_HEADER]: String(FLEET_PROTOCOL_VERSION),
          Authorization: 'Bearer ' + this.controlToken,
        },
      })
      // Only until the first byte: the stream itself lasts as long as `signal` allows.
      const packing = setTimeout(() => fail(new InstanceUnreachableError()), BOT_MOVE_STEP_MS)
      request.on('error', fail)
      request.on('response', (response) => {
        clearTimeout(packing)
        if ((response.statusCode ?? 500) !== 200) {
          const chunks: Buffer[] = []
          response.on('data', (chunk: Buffer) => {
            if (chunks.length < 64) chunks.push(chunk)
          })
          response.on('end', () => fail(instanceError(Buffer.concat(chunks).toString('utf8'))))
          response.on('error', fail)
          return
        }
        const length = response.headers['content-length']
        const sha256 = response.headers[FLEET_BOT_MOVE_SHA256_HEADER.toLowerCase()]
        if (
          !length ||
          !/^\d+$/.test(length) ||
          Number(length) > FLEET_BOT_MOVE_LIMITS.packageMaxBytes ||
          typeof sha256 !== 'string' ||
          !/^[0-9a-f]{64}$/.test(sha256)
        )
          return fail(invalidResponse())
        settled = true
        resolve({ body: response, size: Number(length), sha256 })
      })
    })
  }
  /**
   * Sends a bot's package to the environment it joins, which imports it without installing it, in place of whatever
   * an earlier move left of it. Answers once the import finished, with the digest of what it holds.
   */
  botImport(
    botId: string,
    body: Readable,
    expected: { size: number; sha256: string },
    signal: AbortSignal
  ): Promise<FleetInstanceBotImport> {
    const url = new URL(this.origin + buildPath(FLEET_INSTANCE_ROUTES.botImport.path, { botId }, { replace: 1 }))
    return new Promise((resolve, reject) => {
      let settled = false
      const fail = (error: unknown) => {
        if (settled) return
        settled = true
        request.destroy()
        reject(error instanceof GatewayError ? error : new InstanceUnreachableError())
      }
      const request = http.request(url, {
        method: 'PUT',
        signal,
        headers: {
          [FLEET_PROTOCOL_HEADER]: String(FLEET_PROTOCOL_VERSION),
          Authorization: 'Bearer ' + this.controlToken,
          'Content-Type': 'application/zstd',
          'Content-Length': String(expected.size),
          [FLEET_BOT_MOVE_SHA256_HEADER]: expected.sha256,
        },
      })
      request.on('error', fail)
      request.on('response', (response) => {
        const chunks: Buffer[] = []
        let size = 0
        response.on('data', (chunk: Buffer) => {
          size += chunk.length
          if (size > 64 * 1024) return fail(invalidResponse())
          chunks.push(chunk)
        })
        response.on('error', fail)
        response.on('end', () => {
          if (settled) return
          const text = Buffer.concat(chunks).toString('utf8')
          if ((response.statusCode ?? 500) >= 400) return fail(instanceError(text))
          let value: unknown
          try {
            value = JSON.parse(text)
          } catch {
            return fail(invalidResponse())
          }
          const parsed = FLEET_INSTANCE_ROUTES.botImport.response.safeParse(value)
          if (!parsed.success) return fail(invalidResponse())
          settled = true
          resolve(parsed.data)
        })
      })
      // A package that fails on its way (it differs from what was announced) aborts the upload: the environment
      // receiving it deletes the part it received.
      pipeline(body, request).catch(fail)
    })
  }
  selections() {
    return this.botCall('selections', 'botSelections')
  }
  addApiKeyAccount(body: FleetAddApiKeyAccountRequest) {
    return this.call('apiKeyAccountAdd', {}, undefined, body)
  }
  accountsList() {
    return this.call('accountsList')
  }
  accountsImport(body: FleetAccountImportRequest): Promise<FleetImportResults> {
    return this.call('accountsImport', {}, undefined, body)
  }
  subscriptionRemove(kind: string, slot: string) {
    return this.call('subscriptionRemove', { kind, slot })
  }
  loginStart(body: FleetLoginStartRequest) {
    return this.call('loginStart', {}, undefined, body, 30000)
  }
  loginGet(lid: string) {
    return this.call('loginGet', { lid })
  }
  loginCallback(lid: string, body: FleetLoginCallbackRequest) {
    return this.call('loginCallback', { lid }, undefined, body)
  }
  loginCode(lid: string, body: { code: string }) {
    return this.call('loginCode', { lid }, undefined, body)
  }
  loginCancel(lid: string) {
    return this.call('loginCancel', { lid })
  }
  skillsList() {
    return this.call('skillsList')
  }
  skillInstall(body: FleetSkillInstallRequest): Promise<FleetSkillInstallResponse> {
    return this.call('skillInstall', {}, undefined, body, 60000)
  }
  skillRemove(name: string) {
    return this.call('skillRemove', { name })
  }
  mcpServersList() {
    return this.call('mcpServersList')
  }
  mcpServersImport(body: FleetMcpImportRequest): Promise<FleetImportResults> {
    return this.call('mcpServersImport', {}, undefined, body)
  }
  mcpServerRemove(sid: string) {
    return this.call('mcpServerRemove', { sid })
  }
  removeAccount(providerId: string) {
    return this.call('accountRemove', { providerId })
  }
  /** A page of the bot's transcript; with `reasoning`, the `reasoning` items too (an older bot sends none). */
  transcript(before?: string, limit = 200, reasoning = false) {
    return this.botCall(
      'transcript',
      'botTranscript',
      {},
      { before, limit, [FLEET_REASONING_QUERY]: reasoning ? 1 : undefined }
    )
  }
  /** A page of a routine run's own conversation (`routine-conversations`). */
  runTranscript(runId: string, before?: string, limit = 200, reasoning = false) {
    if (!this.scope?.environments) throw new GatewayError('PROTOCOL_INCOMPATIBLE', 'Update this bot to read its runs')
    return this.call(
      'botRunTranscript',
      { botId: this.scope.botId, runId },
      { before, limit, [FLEET_REASONING_QUERY]: reasoning ? 1 : undefined }
    )
  }
  /** Deletes a routine run's conversation; the bot keeps its images and attachments in its folder. */
  deleteRun(runId: string) {
    if (!this.scope?.environments) throw new GatewayError('PROTOCOL_INCOMPATIBLE', 'Update this bot to delete runs')
    return this.call('botRunDelete', { botId: this.scope.botId, runId }, undefined, undefined, 60000)
  }
  /** What the bot shared, with its space (`files-manage`). */
  async filesList() {
    if (!this.scope?.environments)
      throw new GatewayError('PROTOCOL_INCOMPATIBLE', 'Update this bot to manage its files')
    return this.call('botFilesList', { botId: this.scope.botId })
  }
  async filesDelete(body: FleetFilesDeleteRequest) {
    if (!this.scope?.environments)
      throw new GatewayError('PROTOCOL_INCOMPATIBLE', 'Update this bot to manage its files')
    return this.call('botFilesDelete', { botId: this.scope.botId }, undefined, body, 60000)
  }
  async fileSettings(body: FleetFileSettings) {
    if (!this.scope?.environments)
      throw new GatewayError('PROTOCOL_INCOMPATIBLE', 'Update this bot to manage its files')
    return this.call('botFileSettings', { botId: this.scope.botId }, undefined, body)
  }
  /** The skills the bot keeps for itself (`bot-own-skills`). */
  private ownSkillsBot(): string {
    if (!this.scope?.environments)
      throw new GatewayError('PROTOCOL_INCOMPATIBLE', 'Update this bot to manage its skills')
    return this.scope.botId
  }
  ownSkillsList() {
    return this.call('botOwnSkillsList', { botId: this.ownSkillsBot() })
  }
  ownSkillsSettings(body: FleetBotOwnSkillsSettings) {
    return this.call('botOwnSkillsSettings', { botId: this.ownSkillsBot() }, undefined, body)
  }
  ownSkillGet(name: string) {
    return this.call('botOwnSkillGet', { botId: this.ownSkillsBot(), name })
  }
  ownSkillVersion(name: string, versionId: string) {
    return this.call('botOwnSkillVersion', { botId: this.ownSkillsBot(), name, versionId })
  }
  ownSkillAction(name: string, body: FleetBotOwnSkillAction) {
    return this.call('botOwnSkillAction', { botId: this.ownSkillsBot(), name }, undefined, body, 60000)
  }
  async fileMeta(fileId: string, signal?: AbortSignal): Promise<FleetFileRef> {
    if (!fleetFileIdSchema.safeParse(fileId).success || !this.scope)
      throw new GatewayError('INVALID_REQUEST', 'Invalid file request')
    const ref: FleetFileRef = await this.call(
      'botFileMeta',
      { botId: this.scope.botId, fileId },
      undefined,
      undefined,
      this.timeoutMs,
      signal
    )
    if (ref.id !== fileId) throw invalidResponse()
    return ref
  }
  async file(fileId: string, signal?: AbortSignal): Promise<Response> {
    if (!fleetFileIdSchema.safeParse(fileId).success || !this.scope)
      throw new GatewayError('INVALID_REQUEST', 'Invalid file request')
    let response: Response | undefined
    try {
      response = await fetch(
        this.origin +
          buildPath(FLEET_INSTANCE_ROUTES.botFile.path, {
            botId: this.scope.botId,
            fileId,
          }),
        {
          headers: {
            [FLEET_PROTOCOL_HEADER]: String(FLEET_PROTOCOL_VERSION),
            Authorization: 'Bearer ' + this.controlToken,
          },
          redirect: 'error',
          signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(300_000)]) : AbortSignal.timeout(300_000),
        }
      )
      if (response.status === 404) throw new GatewayError('NOT_FOUND', 'File not found')
      const length = response.headers.get('content-length')
      const type = response.headers.get('content-type') ?? ''
      if (
        response.status !== 200 ||
        !response.body ||
        length === null ||
        !/^\d+$/.test(length) ||
        !Number.isSafeInteger(Number(length)) ||
        Number(length) > FLEET_FILE_LIMITS.downloadMaxBytes ||
        !/^[a-zA-Z0-9!#$&^_.+-]+\/[a-zA-Z0-9!#$&^_.+-]+$/.test(type) ||
        (response.headers.has('content-encoding') && response.headers.get('content-encoding') !== 'identity')
      )
        throw invalidResponse()
      return response
    } catch (error) {
      await response?.body?.cancel().catch(() => undefined)
      if (error instanceof GatewayError) throw error
      throw new InstanceUnreachableError()
    }
  }
  /** An image of the bot's conversation, or with `runId` of that routine run's (`routine-conversations`). */
  async image(imageId: string, runId?: string | null): Promise<Response> {
    const path = this.scope?.environments
      ? buildPath(
          FLEET_INSTANCE_ROUTES.botImage.path,
          { botId: this.scope.botId, imageId },
          runId ? { run: runId } : undefined
        )
      : buildPath(FLEET_INSTANCE_ROUTES.image.path, { imageId })
    try {
      const response = await fetch(this.origin + path, {
        headers: {
          [FLEET_PROTOCOL_HEADER]: String(FLEET_PROTOCOL_VERSION),
          Authorization: 'Bearer ' + this.controlToken,
        },
        signal: AbortSignal.timeout(this.timeoutMs),
      })
      if (response.status === 404) throw new GatewayError('NOT_FOUND', 'Image not found')
      if (!response.ok || !response.body) throw new GatewayError('INSTANCE_UNAVAILABLE', 'Bot image unavailable')
      const mediaType = response.headers.get('content-type')
      const size = Number(response.headers.get('content-length'))
      if (
        !fleetImageMediaTypeSchema.safeParse(mediaType).success ||
        !Number.isSafeInteger(size) ||
        size < 1 ||
        size > FLEET_IMAGE_LIMITS.imageReadMaxBytes
      )
        throw new GatewayError('INSTANCE_UNAVAILABLE', 'Invalid bot image response')
      return response
    } catch (error) {
      if (error instanceof GatewayError) throw error
      throw new GatewayError('INSTANCE_UNAVAILABLE', 'Bot image unavailable')
    }
  }
  postInput(body: FleetInstanceInput) {
    return this.botCall('inputSend', 'botInputSend', {}, undefined, body)
  }
  deleteInput(inputId: string) {
    return this.botCall('inputDelete', 'botInputDelete', { inputId })
  }
  /** Capability `queue-manage`: edit or reorder a queued input before its turn starts. */
  patchInput(inputId: string, body: FleetPatchQueuedMessageRequest) {
    return this.botCall('inputPatch', 'botInputPatch', { inputId }, undefined, body)
  }
  /** Capability `message-edit`. The cut retires the runtimes' saved sessions, which may take longer than a call. */
  editInput(inputId: string, body: FleetEditMessageRequest) {
    return this.botCall('inputEdit', 'botInputEdit', { inputId }, undefined, body, 30000)
  }
  /** Stops a turn: every one without `conversation`, else `primary` or a side conversation's (`parallel-turns`). */
  cancelTurn(conversation?: string) {
    return this.botCall(
      'turnCancel',
      'botTurnCancel',
      {},
      conversation === undefined ? undefined : { [FLEET_CANCEL_CONVERSATION_QUERY]: conversation }
    )
  }
  resolveInteraction(id: string, body: FleetInteractionResolution) {
    return this.botCall('interactionResolve', 'botInteractionResolve', { id }, undefined, body)
  }
  hold(body: { reason: 'takeover' | 'paused' }) {
    return this.botCall('hold', 'botHold', {}, undefined, body)
  }
  release(body: { note: string | null; durationMs: number | null; continue: boolean }) {
    return this.botCall('holdRelease', 'botHoldRelease', {}, undefined, body)
  }
  conversationCall(body: FleetConversationCallRequest) {
    return this.botCall('conversationCall', 'botConversationCall', {}, undefined, body)
  }
  uiOpen(body: FleetUiOpenRequest) {
    return this.call('uiOpen', {}, undefined, body)
  }
  /** Capability `chat-attention-sync`: clears attention marks for chats the owner saw on a phone. */
  chatAttentionClear(body: FleetChatAttentionClearRequest): Promise<FleetChatAttentionClearResponse> {
    return this.call('chatAttentionClear', {}, undefined, body)
  }
  async *events(since = 0, signal?: AbortSignal, options: { chatAttention?: 1 | 2 } = {}) {
    let response: Response
    try {
      // The gateway reads `reasoning` items and passes them on only to devices that ask for them.
      // And the routine runs' own conversations, which it passes on as runs to devices that ask for them.
      // `chatAttention=2` is sent only to instances advertising `chat-attention-sync`; older hosts compare `=== '1'`.
      const query = {
        since,
        [FLEET_REASONING_QUERY]: 1,
        [FLEET_CHAT_ATTENTION_QUERY]: options.chatAttention ?? 1,
        [FLEET_ROUTINE_RUNS_QUERY]: 1,
      }
      response = await fetch(this.origin + buildPath(FLEET_INSTANCE_ROUTES.events.path, {}, query), {
        headers: {
          [FLEET_PROTOCOL_HEADER]: String(FLEET_PROTOCOL_VERSION),
          Authorization: 'Bearer ' + this.controlToken,
        },
        signal,
      })
    } catch {
      if (signal?.aborted) return
      throw new GatewayError('INSTANCE_UNAVAILABLE', 'Bot instance event stream unavailable')
    }
    if (!response.ok || !response.body)
      throw new GatewayError('INSTANCE_UNAVAILABLE', 'Bot instance event stream unavailable')
    const reader = response.body.getReader(),
      decoder = new TextDecoder()
    let buffer = ''
    try {
      while (true) {
        const part = await reader.read()
        if (part.done) break
        buffer = (buffer + decoder.decode(part.value, { stream: true })).replace(/\r\n/g, '\n')
        let boundary = buffer.indexOf('\n\n')
        while (boundary >= 0) {
          const frame = buffer.slice(0, boundary).replace(/\r/g, '')
          buffer = buffer.slice(boundary + 2)
          const lines = frame.split('\n')
          const data = lines
            .filter((line) => line.startsWith('data:'))
            .map((line) => line.slice(5).trimStart())
            .join('\n')
          const id = lines
            .find((line) => line.startsWith('id:'))
            ?.slice(3)
            .trim()
          if (data) {
            const event = fleetInstanceEventSchema.parse(JSON.parse(data))
            if (id && Number(id) !== event.seq)
              throw new GatewayError('INSTANCE_UNAVAILABLE', 'Invalid instance event sequence')
            yield event
          }
          boundary = buffer.indexOf('\n\n')
        }
      }
    } catch (error) {
      if (!signal?.aborted)
        throw error instanceof GatewayError
          ? error
          : new GatewayError('INSTANCE_UNAVAILABLE', 'Invalid bot instance event stream')
    } finally {
      await reader.cancel().catch(() => {})
    }
  }
}
