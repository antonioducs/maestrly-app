import {
  FLEET_ACCOUNT_POOLS_FEATURE,
  FLEET_ENVIRONMENT_PLUGINS_FEATURE,
  FLEET_ENVIRONMENT_SETTINGS_FEATURE,
  FLEET_MCP_TEST_DETAIL_FEATURE,
  FLEET_PLUGIN_SETTINGS_OPERATIONS,
  FLEET_SETTINGS_OPERATIONS,
  fleetSettingsRouteKey,
  parseFleetInstanceEditorPath,
  type FleetEnvironmentSettingsService,
  type FleetDesktopCallResult,
  type FleetHostDesktopCallRequest,
  type FleetHostDesktopLinksChanged,
} from '@maestrly/bot-fleet-protocol'
import { createHash, timingSafeEqual } from 'node:crypto'
import { createReadStream } from 'node:fs'
import http, { type IncomingMessage, type ServerResponse } from 'node:http'
import { Transform, type Duplex, type Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import {
  FLEET_BOT_MOVE_FEATURE,
  FLEET_BOT_MOVE_LIMITS,
  FLEET_BOT_OWN_SKILLS_FEATURE,
  FLEET_BOT_OWN_SKILL_PROMOTE_FEATURE,
  FLEET_BOT_MOVE_SHA256_HEADER,
  FLEET_CONTEXT_LIMIT_FEATURE,
  FLEET_DESKTOP_BRIDGE_FEATURE,
  FLEET_FILES_FEATURE,
  FLEET_FILES_MANAGE_FEATURE,
  FLEET_MEDIA_ATTACHMENTS_FEATURE,
  FLEET_ENVIRONMENT_COMPACTION_FEATURE,
  FLEET_ENVIRONMENT_STORAGE_FEATURE,
  FLEET_ENVIRONMENT_BACKUP_FEATURE,
  FLEET_ENVIRONMENTS_FEATURE,
  FLEET_INSTANCE_BRIDGE_PATH,
  FLEET_INSTANCE_ROUTES,
  FLEET_MESSAGE_BODY_MAX,
  FLEET_MESSAGE_EDIT_FEATURE,
  FLEET_QUEUE_MANAGE_FEATURE,
  FLEET_PROTOCOL_HEADER,
  FLEET_PROTOCOL_VERSION,
  FLEET_CANCEL_CONVERSATION_QUERY,
  FLEET_PARALLEL_TURNS_FEATURE,
  FLEET_PEER_CONVERSATIONS_FEATURE,
  FLEET_BOT_DELEGATION_FEATURE,
  FLEET_PROVISIONING_FEATURE,
  FLEET_RUNTIME_UPDATES_FEATURE,
  FLEET_ROUTINE_CONVERSATIONS_FEATURE,
  FLEET_RUNNER_JOBS_CAPABILITY,
  FLEET_SCREEN_UPGRADE,
  FLEET_SKILL_BODY_MAX,
  FLEET_TRANSCRIPT_REASONING_FEATURE,
  FLEET_VIDEO_SCREENS_FEATURE,
  fleetAccountSlotIdSchema,
  fleetBotIdSchema,
  fleetBotOwnSkillNameSchema,
  fleetFileIdSchema,
  fleetFileRefSchema,
  fleetInstanceEventSchema,
  fleetReaderChatAttentionVersion,
  fleetReaderWantsReasoning,
  fleetReaderWantsRoutineRuns,
  fleetTranscriptItemReadable,
  fleetHostConversationIdSchema,
  fleetScreenSurfaceSchema,
  type FleetScreenSurface,
  fleetSubscriptionKindSchema,
  type FleetAccountImportRequest,
  type FleetAddApiKeyAccountRequest,
  type FleetAddApiKeyAccountResponse,
  type FleetBotAccounts,
  type FleetBotMcpServers,
  type FleetBotMemory,
  type FleetBotMemoryPatchRequest,
  type FleetBotOwnSkillAction,
  type FleetBotOwnSkillActionResult,
  type FleetBotOwnSkillDetail,
  type FleetBotOwnSkillsList,
  type FleetBotOwnSkillsSettings,
  type FleetBotOwnSkillVersionFiles,
  type FleetBotSkills,
  type FleetChatAttentionClearRequest,
  type FleetChatAttentionClearResponse,
  type FleetChatAttentionSnapshotItem,
  type FleetConversationCallRequest,
  type FleetEditMessageRequest,
  type FleetPatchQueuedMessageRequest,
  type FleetFileRef,
  type FleetFileSettings,
  type FleetFilesDeleteRequest,
  type FleetFilesDeleted,
  type FleetFilesList,
  type FleetFilesUsage,
  type FleetImportResults,
  type FleetInputReceipt,
  type FleetInstanceBotFreeze,
  type FleetInstanceBotImport,
  type FleetInstanceBotInstall,
  type FleetInstanceEnvironmentStatus,
  type FleetInstanceEvent,
  type FleetInstanceHold,
  type FleetInstanceInput,
  type FleetInstanceReleaseRequest,
  type FleetInstanceRunDeleted,
  type FleetInstanceStatus,
  type FleetInstanceStorage,
  type FleetInstanceBackupSnapshot,
  type FleetInteractionResolution,
  type FleetLoginAttempt,
  type FleetLoginCallbackRequest,
  type FleetLoginCallbackResponse,
  type FleetLoginStartRequest,
  type FleetMcpImportRequest,
  type FleetSelection,
  type FleetSelectionOption,
  type FleetSkillInstallRequest,
  type FleetSkillInstallResponse,
  type FleetSubscriptionKind,
  type FleetTranscriptPage,
  type FleetUiOpenRequest,
  type ScreenMode,
} from '@maestrly/bot-fleet-protocol'
import type { z } from 'zod'
import type { BotInstanceConfig } from './config'
import type { DisplaySurface, ScreenLease } from './displays'
import { type HostFilesRoutes, isHostFilesRoute, serveHostFilesRoute } from './host-files-http'
import {
  body,
  DEFAULT_BODY_MAX,
  InstanceHttpError,
  type RouteKey,
  rejectUpgrade,
  routeFor,
  sendInstanceError,
  writeJson,
} from './http'
import type { RunnerJobFiles } from './runner-jobs/files'
import { isRunnerJobsRoute, serveRunnerJobsRoute } from './runner-jobs/http'
import type { ScreenClientHandle } from './screen-session'

export { InstanceHttpError } from './http'
export type { HostFilesRoutes } from './host-files-http'

/**
 * What this instance offers: provisioning of its environment (accounts, skills, MCP servers, sign-ins), several bots,
 * each addressed by id under `/v1/bots/:botId`, the list of its models for the environment's default compaction
 * model, caps each bot's conversation at the context limit of its compaction settings, sends the model's reasoning
 * in transcripts to readers that ask for it, reports the versions of its Claude Code and Codex with checks for
 * newer ones, gives its bots the desktop_* tools that reach the Macs that linked them, lets the owner edit their
 * last message, streams its screens as video, moves its bots to other environments with everything that is theirs,
 * says why an MCP connection test failed, runs routines in conversations of their own when the gateway asks,
 * routes the tasks of a bot that delegates to the models its owner allows, and lets the owner list, delete and size
 * the files its bots shared, keeps the files of the jobs its bots send to runners (their manifests, blobs, logs and
 * outputs), lets the owner review, edit and revert the skills each bot keeps for itself, measures the disk the
 * environment and each of its bots take, and writes a consistent copy of its database for a backup. Its health and
 * every status advertise them.
 */
export const INSTANCE_CAPABILITIES: readonly string[] = [
  FLEET_FILES_FEATURE,
  FLEET_ENVIRONMENT_SETTINGS_FEATURE,
  FLEET_ENVIRONMENT_PLUGINS_FEATURE,
  FLEET_ACCOUNT_POOLS_FEATURE,
  FLEET_PROVISIONING_FEATURE,
  FLEET_ENVIRONMENTS_FEATURE,
  FLEET_ENVIRONMENT_COMPACTION_FEATURE,
  FLEET_CONTEXT_LIMIT_FEATURE,
  FLEET_TRANSCRIPT_REASONING_FEATURE,
  FLEET_RUNTIME_UPDATES_FEATURE,
  FLEET_DESKTOP_BRIDGE_FEATURE,
  FLEET_MESSAGE_EDIT_FEATURE,
  FLEET_QUEUE_MANAGE_FEATURE,
  FLEET_VIDEO_SCREENS_FEATURE,
  FLEET_BOT_MOVE_FEATURE,
  FLEET_MCP_TEST_DETAIL_FEATURE,
  FLEET_ROUTINE_CONVERSATIONS_FEATURE,
  FLEET_PARALLEL_TURNS_FEATURE,
  FLEET_PEER_CONVERSATIONS_FEATURE,
  FLEET_BOT_DELEGATION_FEATURE,
  FLEET_FILES_MANAGE_FEATURE,
  FLEET_RUNNER_JOBS_CAPABILITY,
  FLEET_BOT_OWN_SKILLS_FEATURE,
  FLEET_BOT_OWN_SKILL_PROMOTE_FEATURE,
  FLEET_ENVIRONMENT_STORAGE_FEATURE,
  FLEET_ENVIRONMENT_BACKUP_FEATURE,
  FLEET_MEDIA_ATTACHMENTS_FEATURE,
]

type MemoryStatus = 'active' | 'archived' | 'superseded' | 'all'
const MEMORY_STATUSES: readonly string[] = ['active', 'archived', 'superseded', 'all']

export type InstanceFile = { ref: FleetFileRef; stream: Readable }

/** One bot of the environment, as the control API reaches it. */
export interface InstanceBot {
  readonly botId: string
  /** Its display slot: tile `slot` of the environment display holds its browser, and `:slot` is its apps display. */
  readonly slot: number
  /** Its hold right now, so screen control follows a takeover without waiting for the next status. */
  readonly holdManager: { readonly state: FleetInstanceHold }
  status(): Promise<FleetInstanceStatus>
  selections(): Promise<{ options: FleetSelectionOption[]; current: FleetSelection | null }>
  memories(status: MemoryStatus): Promise<{ memories: FleetBotMemory[] }>
  patchMemory(id: string, patch: FleetBotMemoryPatchRequest): Promise<FleetBotMemory>
  deleteMemory(id: string): Promise<void>
  /** A page of the transcript; `reasoning` items only when the reader asked for them. */
  transcript(before: string | null, limit: number, reasoning: boolean): Promise<FleetTranscriptPage>
  /** A page of a routine run's own conversation (`routine-conversations`). */
  runTranscript(runId: string, before: string | null, limit: number, reasoning: boolean): Promise<FleetTranscriptPage>
  /** Deletes a routine run's conversation, keeping its images and attachments in the bot's folder. */
  deleteRun(runId: string): Promise<FleetInstanceRunDeleted>
  /** An image of the bot's conversation, or with `runId` of that routine run's. */
  image(imageId: string, runId?: string | null): Promise<{ mediaType: string; bytes: Uint8Array }>
  fileMeta(fileId: string): Promise<FleetFileRef>
  file(fileId: string): Promise<InstanceFile>
  listFiles(): Promise<FleetFilesList>
  deleteFiles(ids: string[]): Promise<FleetFilesDeleted>
  setFileSettings(settings: FleetFileSettings): Promise<FleetFilesUsage>
  /** The skills the bot keeps for itself (`bot-own-skills`). */
  ownSkills(): Promise<FleetBotOwnSkillsList>
  setOwnSkillsSettings(settings: FleetBotOwnSkillsSettings): Promise<FleetBotOwnSkillsList>
  ownSkill(name: string): Promise<FleetBotOwnSkillDetail>
  ownSkillVersion(name: string, versionId: string): Promise<FleetBotOwnSkillVersionFiles>
  ownSkillAction(name: string, action: FleetBotOwnSkillAction): Promise<FleetBotOwnSkillActionResult>
  input(value: FleetInstanceInput): Promise<FleetInputReceipt>
  deleteInput(id: string): Promise<void>
  /** Edits or reorders a queued input before its turn starts (`queue-manage`). */
  patchQueuedInput(id: string, value: FleetPatchQueuedMessageRequest): Promise<void>
  /** Edits the owner's last message: the conversation is cut from it and the new text queued (`message-edit`). */
  editInput(id: string, value: FleetEditMessageRequest): Promise<FleetInputReceipt>
  /**
   * The owner stops every turn (no argument), the bot's own conversation's (null) or a side conversation's (its id);
   * what waits in a stopped conversation waits for the owner to write there.
   */
  stop(conversation?: string | null): Promise<void>
  resolve(id: string, value: FleetInteractionResolution): Promise<void>
  hold(reason: 'takeover' | 'paused'): Promise<FleetInstanceHold>
  release(value: FleetInstanceReleaseRequest): Promise<FleetInstanceHold>
  conversationCall(value: FleetConversationCallRequest): Promise<{ result: unknown }>
  /** The files of the jobs this bot sent to runners (`runner-jobs`). */
  runnerJobs(): RunnerJobFiles
}

/** The environment behind the control API: its provisioning, its bots and its screens. */
export interface InstanceEnvironment {
  readonly settings?: FleetEnvironmentSettingsService
  /** The environment's event stream; each bot event names its bot. */
  readonly events: InstanceEvents
  health(): {
    ok: true
    appVersion: string
    protocol: 1
    ready: boolean
    capabilities: readonly string[]
    /** Only a workspaces host reports it: chat turns are running. */
    busy?: boolean
  }
  environmentStatus(): Promise<FleetInstanceEnvironmentStatus>
  /** The latest disk figures (`environment-storage`); `folder`: a workspaces host's own folder too. */
  storage?(folder: boolean): FleetInstanceStorage
  /** A consistent copy of the database for a backup (`environment-backup`), and its removal once read. */
  prepareBackup?(): Promise<FleetInstanceBackupSnapshot>
  releaseBackup?(): Promise<void>
  /** The models of the environment's accounts, freshly read; `current` is null, an environment has no selection. */
  selections(): Promise<{ options: FleetSelectionOption[]; current: null }>
  /** The installed bot, or a NOT_FOUND error. */
  bot(botId: string): InstanceBot
  installBot(value: FleetInstanceBotInstall): Promise<FleetInstanceStatus>
  uninstallBot(botId: string, options: { purge: boolean }): Promise<void>
  /** A bot's move (`bot-move`): an environment without these refuses its routes as unknown. */
  freezeBot?(botId: string): Promise<FleetInstanceBotFreeze>
  exportBot?(botId: string): Promise<{ file: string; size: number; sha256: string; release(): Promise<void> }>
  importBot?(
    botId: string,
    body: Readable,
    expected: { size: number; sha256: string; replace: boolean }
  ): Promise<FleetInstanceBotImport>
  /** The stream of a screen surface; the tunnel gives its lease back when it ends or fails. */
  acquireScreen(surface: InstanceScreenSurface, mode: ScreenMode): Promise<ScreenLease>
  startLogin(request: FleetLoginStartRequest): Promise<FleetLoginAttempt>
  login(loginId: string): FleetLoginAttempt
  loginCallback(loginId: string, request: FleetLoginCallbackRequest): Promise<FleetLoginCallbackResponse>
  submitLoginCode(loginId: string, code: string): Promise<FleetLoginAttempt>
  cancelLogin(loginId: string): Promise<void>
  accounts(): FleetBotAccounts
  importAccounts(request: FleetAccountImportRequest): Promise<FleetImportResults>
  removeSubscription(kind: FleetSubscriptionKind, slot: string): Promise<void>
  skills(): Promise<FleetBotSkills>
  installSkill(request: FleetSkillInstallRequest): Promise<FleetSkillInstallResponse>
  removeSkill(name: string): Promise<void>
  mcpServers(): FleetBotMcpServers
  importMcpServers(request: FleetMcpImportRequest): Promise<FleetImportResults>
  removeMcpServer(id: string): Promise<void>
  addApiKeyAccount(value: FleetAddApiKeyAccountRequest): Promise<FleetAddApiKeyAccountResponse>
  removeAccount(providerId: string): Promise<void>
  open(target: FleetUiOpenRequest['target']): Promise<void>
  /** Starts checks for Claude Code and Codex releases in the background; their results arrive in bot statuses. */
  checkRuntimes(): void
  /** Current chat attention items on a workspaces host (`chat-attention-sync`), for `chatAttention=2` readers. */
  chatAttentionSnapshot?(): FleetChatAttentionSnapshotItem[]
  /** Clears attention marks on a workspaces host (`chat-attention-sync`). */
  clearChatAttention?(
    conversationIds: string[]
  ): Promise<FleetChatAttentionClearResponse> | FleetChatAttentionClearResponse
}

// `botId` defaults to null when the event is parsed: events of the environment itself name no bot. Fields with
// defaults (a routine run's id, for one) may be left out.
type EventInput = z.input<typeof fleetInstanceEventSchema>
type EventPayload = {
  [K in EventInput['type']]: Omit<Extract<EventInput, { type: K }>, 'seq' | 'at' | 'botId'> & {
    botId?: string | null
  }
}[EventInput['type']]
export class InstanceEvents {
  private seq = 0
  private evictedSeq = 0
  private ring: FleetInstanceEvent[] = []
  private subscribers = new Set<(event: FleetInstanceEvent) => void>()
  get lastSeq(): number {
    return this.seq
  }
  /** Allocates a sequence number for a connection-scoped event that is not stored in the replay ring. */
  allocateSeq(): number {
    this.seq += 1
    return this.seq
  }
  publish(event: EventPayload): FleetInstanceEvent {
    const seq = this.seq + 1
    const payload = event.type === 'status' ? { ...event, status: { ...event.status, lastEventSeq: seq } } : event
    const full = fleetInstanceEventSchema.parse({ ...payload, seq, at: new Date().toISOString() })
    this.seq = seq
    this.ring.push(full)
    if (this.ring.length > 2_000) {
      const dropped = this.ring.shift()
      if (dropped) this.evictedSeq = dropped.seq
    }
    for (const send of this.subscribers) send(full)
    return full
  }
  replay(since: number): FleetInstanceEvent[] | null {
    if (since < 0 || !Number.isSafeInteger(since) || since > this.seq) return null
    if (since < this.evictedSeq) return null
    return this.ring.filter((event) => event.seq > since)
  }
  subscribe(send: (event: FleetInstanceEvent) => void): () => void {
    this.subscribers.add(send)
    return () => {
      this.subscribers.delete(send)
    }
  }
}
/** Logs an error the instance did not expect, which its caller only sees as `Instance request failed.` */
function logUnexpected(request: IncomingMessage, error: unknown): void {
  const route = `${request.method ?? ''} ${(request.url ?? '').split('?')[0]}`
  const reason = (error instanceof Error ? error.message : String(error)).slice(0, 500)
  console.error(JSON.stringify({ component: 'bot-instance', level: 'error', message: `${route} failed: ${reason}` }))
}
const hash = (value: string): Buffer => createHash('sha256').update(value).digest()
function authorized(input: string | undefined, expected: string): boolean {
  if (!input?.startsWith('Bearer ')) return false
  return timingSafeEqual(hash(input.slice(7)), hash(expected))
}

/** Routes whose bodies may be larger than 1 MiB: a skill's files, and a message's images. */
const BODY_LIMITS: Partial<Record<RouteKey, number>> = {
  skillInstall: FLEET_SKILL_BODY_MAX,
  botInputSend: FLEET_MESSAGE_BODY_MAX,
  botInputEdit: FLEET_MESSAGE_BODY_MAX,
}
/** Screen routes answer only an upgrade to the screen protocol. */
const SCREEN_ROUTES: ReadonlySet<RouteKey> = new Set<RouteKey>([
  'botScreenView',
  'botScreenControl',
  'environmentScreenView',
  'environmentScreenControl',
  'conversationScreenView',
  'conversationScreenControl',
])
/**
 * Bot routes that also serve a bot that is not installed: installing it and uninstalling it again, and freezing,
 * exporting and importing it for a move.
 */
const WITHOUT_INSTALLED_BOT: ReadonlySet<RouteKey> = new Set<RouteKey>([
  'botInstall',
  'botUninstall',
  'botFreeze',
  'botExport',
  'botImport',
])
const isBotId = (value: string | undefined): value is string =>
  value !== undefined && fleetBotIdSchema.safeParse(value).success
const botNotFound = (): InstanceHttpError => new InstanceHttpError(404, 'NOT_FOUND', 'Bot does not exist.')
const fileIdOf = (value: string): string => {
  const parsed = fleetFileIdSchema.safeParse(value)
  if (!parsed.success) throw new InstanceHttpError(400, 'INVALID_REQUEST', 'Invalid file id.')
  return parsed.data
}
/** No skill of the bot has a name that is not one: it is not found, like a skill that does not exist. */
const ownSkillName = (value: string): string => {
  const parsed = fleetBotOwnSkillNameSchema.safeParse(value)
  if (!parsed.success) throw new InstanceHttpError(404, 'NOT_FOUND', 'Skill not found.')
  return parsed.data
}
const ownSkillVersionId = (value: string): string => {
  if (!/^[A-Za-z0-9-]{1,64}$/.test(value)) throw new InstanceHttpError(404, 'NOT_FOUND', 'Version not found.')
  return value
}
const underTakeover = (bot: InstanceBot): boolean => {
  const hold = bot.holdManager.state
  return hold.state === 'held' && hold.reason === 'takeover'
}
/** The surface and mode a screen upgrade asks for, or null for a path that is not a screen. */
function screenFor(pathname: string): { surface: InstanceScreenSurface; mode: ScreenMode } | null {
  const match = routeFor('GET', pathname)
  if (!match) return null
  if (match.key === 'environmentScreenView' || match.key === 'environmentScreenControl')
    return { surface: { kind: 'environment' }, mode: match.key === 'environmentScreenView' ? 'view' : 'control' }
  if (match.key === 'conversationScreenView' || match.key === 'conversationScreenControl') {
    const surface = fleetScreenSurfaceSchema.safeParse(match.params.surface)
    const conversationId = fleetHostConversationIdSchema.safeParse(match.params.conversationId)
    if (!surface.success || !conversationId.success) return null
    return {
      surface: { kind: 'conversation', conversationId: conversationId.data, surface: surface.data },
      mode: match.key === 'conversationScreenView' ? 'view' : 'control',
    }
  }
  if (match.key !== 'botScreenView' && match.key !== 'botScreenControl') return null
  const kind = fleetScreenSurfaceSchema.safeParse(match.params.surface)
  if (!kind.success || !isBotId(match.params.botId)) return null
  return {
    surface: { kind: kind.data, botId: match.params.botId },
    mode: match.key === 'botScreenView' ? 'view' : 'control',
  }
}
/**
 * The turn a cancel stops (`parallel-turns`): `primary` is the bot's own conversation's, an id a side conversation's,
 * and none every turn, as a caller that predates them means.
 */
export function cancelTarget(search: URLSearchParams): string | null | undefined {
  const raw = search.get(FLEET_CANCEL_CONVERSATION_QUERY)
  if (raw === null) return undefined
  if (raw === 'primary') return null
  if (!/^[A-Za-z0-9-]{1,80}$/.test(raw)) throw new InstanceHttpError(400, 'INVALID_REQUEST', 'Invalid conversation.')
  return raw
}
function parseFlag(url: URL, name: 'purge' | 'replace' | 'folder'): boolean {
  const raw = url.searchParams.get(name)
  if (raw === null || raw === '0' || raw === 'false') return false
  if (raw === '1' || raw === 'true') return true
  throw new InstanceHttpError(400, 'INVALID_REQUEST', `Invalid ${name} flag.`)
}
function sseFrame(event: FleetInstanceEvent): string {
  return `id: ${event.seq}\nevent: fleet\ndata: ${JSON.stringify(event)}\n\n`
}
function streamEvents(
  request: IncomingMessage,
  response: ServerResponse,
  url: URL,
  environment: InstanceEnvironment
): void {
  const { events } = environment
  const raw = url.searchParams.get('since') ?? '0'
  if (!/^\d+$/.test(raw)) throw new InstanceHttpError(400, 'INVALID_REQUEST', 'Invalid event cursor.')
  const since = Number(raw)
  if (!Number.isSafeInteger(since)) throw new InstanceHttpError(400, 'INVALID_REQUEST', 'Invalid event cursor.')
  // A gateway that does not read `reasoning` items never gets them: it would fail on the whole stream.
  const reasoning = fleetReaderWantsReasoning(url.searchParams)
  // `chatAttention=1`: `chat.attention` only; `2`: also `chat.attention.cleared` and `chat.attention.snapshot`.
  const chatAttentionVersion = fleetReaderChatAttentionVersion(url.searchParams)
  // Nor what happens in routine runs' own conversations: an older gateway would take it for the bot's conversation.
  const routineRuns = fleetReaderWantsRoutineRuns(url.searchParams)
  const readable = (event: FleetInstanceEvent) => {
    if ((event.type === 'transcript.upsert' || event.type === 'reset' || event.type === 'turn.finished') && event.runId)
      if (!routineRuns) return false
    if (event.type === 'transcript.upsert') return fleetTranscriptItemReadable(event.item, reasoning)
    if (event.type === 'chat.attention') return chatAttentionVersion >= 1
    if (event.type === 'chat.attention.cleared' || event.type === 'chat.attention.snapshot')
      return chatAttentionVersion === 2
    return true
  }
  const replay = events.replay(since)
  const snapshot = chatAttentionVersion === 2 ? environment.chatAttentionSnapshot?.() : undefined
  response.writeHead(200, {
    'content-type': 'text/event-stream',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
  })
  if (replay === null)
    response.write(
      sseFrame({ seq: events.lastSeq, at: new Date().toISOString(), type: 'reset', botId: null, runId: null })
    )
  else for (const event of replay) if (readable(event)) response.write(sseFrame(event))
  if (snapshot !== undefined) {
    // Allocate a sequence strictly greater than both `since` and any reset/replayed event so the gateway accepts
    // the snapshot without treating it as a reset, and without storing it in the shared replay ring.
    const snapshotEvent = fleetInstanceEventSchema.parse({
      seq: events.allocateSeq(),
      at: new Date().toISOString(),
      botId: null,
      type: 'chat.attention.snapshot',
      conversations: snapshot,
    })
    response.write(sseFrame(snapshotEvent))
  }
  const unsubscribe = events.subscribe((event) => {
    if (readable(event)) response.write(sseFrame(event))
  })
  const heartbeat = setInterval(() => response.write(': ping\n\n'), 15_000)
  request.on('close', () => {
    unsubscribe()
    clearInterval(heartbeat)
  })
}

const VIEWERS_MAX = 4
const CONTROLLERS_MAX = 1

/**
 * A screen the control API serves: a bot's or the environment's, or a workspaces conversation's computer (`apps`) or
 * browser tile (`browser`).
 */
export type InstanceScreenSurface =
  | DisplaySurface
  | { kind: 'conversation'; conversationId: string; surface: FleetScreenSurface }

/** A screen connection: reserved when it is accepted, open once upgraded, and ended at most once. */
interface Tunnel {
  /** What it shows: `environment`, `browser:<botId>` and `apps:<botId>`, or `conversation:<id>:<surface>`. */
  readonly surface: string
  readonly mode: ScreenMode
  readonly botId: string | null
  /** The bot's slot when it was accepted: a bot that moves to another slot moves its screens. */
  readonly slot: number | null
  /** A control of the environment display :0, which the environment screen and every bot's browser share. */
  readonly zero: boolean
  readonly socket: Duplex
  lease: ScreenLease | null
  /** The connection's place in the screen's stream, once upgraded. */
  client: ScreenClientHandle | null
  ended: boolean
}

type Handler = (request: { params: Record<string, string>; url: URL; input: unknown }) => unknown

/**
 * The control API of an environment instance. Environment routes (health, status, provisioning, the environment
 * screen and the event stream) live at `/v1/…`; each bot's routes and screens live under `/v1/bots/:botId/…`.
 *
 * Screens: every surface takes four viewers and one controller. The environment screen and the bots' browser areas
 * share the pointer and keyboard of the environment display, so only one of them is controlled at a time; each bot's
 * apps display is separate. A bot's screens need that bot's takeover for control, and its controls end when its
 * takeover does; the environment screen needs none.
 */
/** Takes over an authenticated upgrade of the bridge path; a workspaces host passes its remote UI hub. */
export interface BridgeUpgrade {
  handleUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer): void
}

/**
 * Serves the requests and upgrades under the editor prefix, once authenticated; a workspaces host passes its editor
 * (remote-host/server/host-editor). `editorPath` is the editor's own path and query.
 */
export interface EditorRoutes {
  request(request: IncomingMessage, response: ServerResponse, editorPath: string): Promise<void>
  upgrade(request: IncomingMessage, socket: Duplex, head: Buffer, editorPath: string): void
}

/**
 * Runs the calls the gateway posts a workspaces host for the bots it gave access to (`host-desktop-calls`), and checks
 * a bot's link again when the gateway says it changed; only such a host passes it.
 */
export interface DesktopCallRoutes {
  call(request: FleetHostDesktopCallRequest): Promise<FleetDesktopCallResult>
  linksChanged(botId: string): Promise<void>
}

export function createInstanceControlServer(
  config: BotInstanceConfig,
  environment: InstanceEnvironment,
  options: {
    bridge?: BridgeUpgrade
    hostFiles?: HostFilesRoutes
    editor?: EditorRoutes
    desktopCalls?: DesktopCallRoutes
  } = {}
): http.Server {
  const hostFiles = (): HostFilesRoutes => {
    if (!options.hostFiles) throw new InstanceHttpError(404, 'NOT_FOUND', 'Route not found.')
    return options.hostFiles
  }
  const desktopCalls = (): DesktopCallRoutes => {
    if (!options.desktopCalls) throw new InstanceHttpError(404, 'NOT_FOUND', 'Route not found.')
    return options.desktopCalls
  }
  function settings(): FleetEnvironmentSettingsService {
    if (!environment.settings)
      throw new InstanceHttpError(409, 'CONFLICT', 'Environment settings are unavailable. Restart to update.')
    return environment.settings
  }
  const tunnels = new Set<Tunnel>()
  const end = (tunnel: Tunnel): void => {
    if (tunnel.ended) return
    tunnel.ended = true
    tunnels.delete(tunnel)
    tunnel.client?.detach()
    tunnel.lease?.release()
    tunnel.socket.destroy()
  }
  const endWhere = (test: (tunnel: Tunnel) => boolean): void => {
    for (const tunnel of [...tunnels]) if (test(tunnel)) end(tunnel)
  }
  /** Ends the controls of a bot that is not under takeover any more; viewers and other bots' screens stay. */
  const endControlsWithoutTakeover = (botId: string): void => {
    let bot: InstanceBot | null
    try {
      bot = environment.bot(botId)
    } catch {
      bot = null
    }
    if (bot && underTakeover(bot)) return
    endWhere((tunnel) => tunnel.botId === botId && tunnel.mode === 'control')
  }
  const bot = (params: Record<string, string>): InstanceBot => {
    if (!isBotId(params.botId)) throw botNotFound()
    return environment.bot(params.botId)
  }
  /** A bot's move, which only an environment of bots serves. */
  const moves = () => {
    const { freezeBot, exportBot, importBot } = environment
    if (!freezeBot || !exportBot || !importBot) throw new InstanceHttpError(404, 'NOT_FOUND', 'Route not found.')
    return {
      freezeBot: freezeBot.bind(environment),
      exportBot: exportBot.bind(environment),
      importBot: importBot.bind(environment),
    }
  }
  /** Streams a frozen bot's package, then lets its staging folder go, whether the stream finished or not. */
  const sendBotPackage = async (botId: string, response: ServerResponse): Promise<void> => {
    const exported = await moves().exportBot(botId)
    try {
      response.writeHead(200, {
        'Content-Type': 'application/zstd',
        'Content-Length': exported.size,
        [FLEET_BOT_MOVE_SHA256_HEADER]: exported.sha256,
        'Cache-Control': 'no-store',
      })
      await pipeline(createReadStream(exported.file), response)
    } finally {
      await exported.release()
    }
  }
  const receiveBotPackage = async (
    botId: string,
    request: IncomingMessage,
    response: ServerResponse,
    url: URL
  ): Promise<void> => {
    const length = request.headers['content-length']
    const sha256 = request.headers[FLEET_BOT_MOVE_SHA256_HEADER.toLowerCase()]
    if (!length || !/^\d+$/.test(length) || typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(sha256))
      throw new InstanceHttpError(400, 'INVALID_REQUEST', 'A bot package needs its size and SHA-256.')
    const imported = await moves().importBot(botId, request, {
      size: Number(length),
      sha256,
      replace: parseFlag(url, 'replace'),
    })
    writeJson(response, 200, FLEET_INSTANCE_ROUTES.botImport.response.parse(imported))
  }

  const handlers: Partial<Record<RouteKey, Handler>> = {
    settingsAccounts: () => settings().accounts(FLEET_SETTINGS_OPERATIONS.accounts.input.parse({})),
    settingsPatchAccount: ({ input }) =>
      settings().patchAccount(FLEET_SETTINGS_OPERATIONS.patchAccount.input.parse(input)),
    settingsRenameSubscription: ({ input }) =>
      settings().renameSubscription(FLEET_SETTINGS_OPERATIONS.renameSubscription.input.parse(input)),
    settingsRemoveAccount: ({ input }) =>
      settings().removeAccount(FLEET_SETTINGS_OPERATIONS.removeAccount.input.parse(input)),
    settingsRemoveSubscription: ({ input }) =>
      settings().removeSubscription(FLEET_SETTINGS_OPERATIONS.removeSubscription.input.parse(input)),
    settingsModels: () => settings().models(FLEET_SETTINGS_OPERATIONS.models.input.parse({})),
    settingsSetModelFilter: ({ input }) =>
      settings().setModelFilter(FLEET_SETTINGS_OPERATIONS.setModelFilter.input.parse(input)),
    settingsSkills: () => settings().skills(FLEET_SETTINGS_OPERATIONS.skills.input.parse({})),
    settingsSkill: ({ params }) => settings().skill(FLEET_SETTINGS_OPERATIONS.skill.input.parse({ name: params.name })),
    settingsCreateSkill: ({ input }) =>
      settings().createSkill(FLEET_SETTINGS_OPERATIONS.createSkill.input.parse(input)),
    settingsWriteSkill: ({ input }) => settings().writeSkill(FLEET_SETTINGS_OPERATIONS.writeSkill.input.parse(input)),
    settingsSetSkillEnabled: ({ input }) =>
      settings().setSkillEnabled(FLEET_SETTINGS_OPERATIONS.setSkillEnabled.input.parse(input)),
    settingsRemoveSkill: ({ input }) =>
      settings().removeSkill(FLEET_SETTINGS_OPERATIONS.removeSkill.input.parse(input)),
    settingsSearchSkills: ({ input }) =>
      settings().searchSkills(FLEET_SETTINGS_OPERATIONS.searchSkills.input.parse(input)),
    settingsInstallSkill: ({ input }) =>
      settings().installSkill(FLEET_SETTINGS_OPERATIONS.installSkill.input.parse(input)),
    settingsSkillGroups: () => settings().skillGroups(FLEET_SETTINGS_OPERATIONS.skillGroups.input.parse({})),
    settingsCreateSkillGroup: ({ input }) =>
      settings().createSkillGroup(FLEET_SETTINGS_OPERATIONS.createSkillGroup.input.parse(input)),
    settingsUpdateSkillGroup: ({ input }) =>
      settings().updateSkillGroup(FLEET_SETTINGS_OPERATIONS.updateSkillGroup.input.parse(input)),
    settingsRemoveSkillGroup: ({ input }) =>
      settings().removeSkillGroup(FLEET_SETTINGS_OPERATIONS.removeSkillGroup.input.parse(input)),
    settingsMcpServers: () => settings().mcpServers(FLEET_SETTINGS_OPERATIONS.mcpServers.input.parse({})),
    settingsMcpServer: ({ params }) =>
      settings().mcpServer(FLEET_SETTINGS_OPERATIONS.mcpServer.input.parse({ id: params.id })),
    settingsCreateMcpServer: ({ input }) =>
      settings().createMcpServer(FLEET_SETTINGS_OPERATIONS.createMcpServer.input.parse(input)),
    settingsPatchMcpServer: ({ input }) =>
      settings().patchMcpServer(FLEET_SETTINGS_OPERATIONS.patchMcpServer.input.parse(input)),
    settingsRemoveMcpServer: ({ input }) =>
      settings().removeMcpServer(FLEET_SETTINGS_OPERATIONS.removeMcpServer.input.parse(input)),
    settingsTestMcpServer: ({ input }) =>
      settings().testMcpServer(FLEET_SETTINGS_OPERATIONS.testMcpServer.input.parse(input)),
    settingsRuntimes: () => settings().runtimes(FLEET_SETTINGS_OPERATIONS.runtimes.input.parse({})),
    settingsRuntimeAction: ({ input }) =>
      settings().runtimeAction(FLEET_SETTINGS_OPERATIONS.runtimeAction.input.parse(input)),
    settingsSetRuntimeAutomatic: ({ input }) =>
      settings().setRuntimeAutomatic(FLEET_SETTINGS_OPERATIONS.setRuntimeAutomatic.input.parse(input)),
    settingsPreferences: () => settings().preferences(FLEET_SETTINGS_OPERATIONS.preferences.input.parse({})),
    settingsSetPreferences: ({ input }) =>
      settings().setPreferences(FLEET_SETTINGS_OPERATIONS.setPreferences.input.parse(input)),
    settingsAccountPools: () => settings().accountPools(FLEET_SETTINGS_OPERATIONS.accountPools.input.parse({})),
    settingsSetAccountPool: ({ input }) =>
      settings().setAccountPool(FLEET_SETTINGS_OPERATIONS.setAccountPool.input.parse(input)),
    ...Object.fromEntries(
      FLEET_PLUGIN_SETTINGS_OPERATIONS.map((operation): [RouteKey, Handler] => [
        fleetSettingsRouteKey(operation),
        ({ params, input }) => {
          const { method, input: schema } = FLEET_SETTINGS_OPERATIONS[operation]
          const call = settings()[operation] as (value: unknown) => Promise<unknown>
          return call(schema.parse(method === 'GET' ? params : input))
        },
      ])
    ),
    health: () => environment.health(),
    environmentStatus: () => environment.environmentStatus(),
    environmentStorage: ({ url }) => {
      if (!environment.storage) throw new InstanceHttpError(404, 'NOT_FOUND', 'Route not found.')
      return environment.storage(parseFlag(url, 'folder'))
    },
    environmentBackupPrepare: () => {
      if (!environment.prepareBackup) throw new InstanceHttpError(404, 'NOT_FOUND', 'Route not found.')
      return environment.prepareBackup()
    },
    environmentBackupRelease: () => {
      if (!environment.releaseBackup) throw new InstanceHttpError(404, 'NOT_FOUND', 'Route not found.')
      return environment.releaseBackup()
    },
    runtimesCheck: () => {
      environment.checkRuntimes()
      return { ok: true as const }
    },
    environmentSelections: () => environment.selections(),
    loginStart: ({ input }) => environment.startLogin(input as FleetLoginStartRequest),
    loginGet: ({ params }) => environment.login(params.lid),
    loginCallback: ({ params, input }) => environment.loginCallback(params.lid, input as FleetLoginCallbackRequest),
    loginCode: ({ params, input }) => environment.submitLoginCode(params.lid, (input as { code: string }).code),
    loginCancel: ({ params }) => environment.cancelLogin(params.lid),
    accountsList: () => environment.accounts(),
    accountsImport: ({ input }) => environment.importAccounts(input as FleetAccountImportRequest),
    subscriptionRemove: ({ params }) => {
      const kind = fleetSubscriptionKindSchema.safeParse(params.kind)
      const slot = params.slot === 'default' ? params.slot : fleetAccountSlotIdSchema.safeParse(params.slot).data
      if (!kind.success || !slot) throw new InstanceHttpError(400, 'INVALID_REQUEST', 'Invalid subscription slot.')
      return environment.removeSubscription(kind.data, slot)
    },
    skillsList: () => environment.skills(),
    skillInstall: ({ input }) => environment.installSkill(input as FleetSkillInstallRequest),
    skillRemove: ({ params }) => environment.removeSkill(params.name),
    mcpServersList: () => environment.mcpServers(),
    mcpServersImport: ({ input }) => environment.importMcpServers(input as FleetMcpImportRequest),
    mcpServerRemove: ({ params }) => environment.removeMcpServer(params.sid),
    apiKeyAccountAdd: ({ input }) => environment.addApiKeyAccount(input as FleetAddApiKeyAccountRequest),
    accountRemove: ({ params }) => environment.removeAccount(params.providerId),
    uiOpen: ({ input }) => environment.open((input as FleetUiOpenRequest).target),
    chatAttentionClear: ({ input }) => {
      if (!environment.clearChatAttention) throw new InstanceHttpError(404, 'NOT_FOUND', 'Route not found.')
      return environment.clearChatAttention((input as FleetChatAttentionClearRequest).conversationIds)
    },

    botInstall: async ({ params, input }) => {
      const value = input as FleetInstanceBotInstall
      if (value.profile.botId !== params.botId)
        throw new InstanceHttpError(400, 'INVALID_REQUEST', 'The profile belongs to another bot.')
      const status = await environment.installBot(value)
      // A bot that moved to another slot shows other screens now: the tunnels to its former ones end.
      endWhere((tunnel) => tunnel.botId === params.botId && tunnel.slot !== value.slot)
      return status
    },
    botUninstall: async ({ params, url }) => {
      const purge = parseFlag(url, 'purge')
      try {
        await environment.uninstallBot(params.botId, { purge })
      } finally {
        endWhere((tunnel) => tunnel.botId === params.botId)
      }
    },
    botFreeze: async ({ params }) => {
      try {
        return await moves().freezeBot(params.botId)
      } finally {
        endWhere((tunnel) => tunnel.botId === params.botId)
      }
    },
    botStatus: ({ params }) => bot(params).status(),
    botSelections: ({ params }) => bot(params).selections(),
    botMemoriesList: ({ params, url }) => {
      const status = url.searchParams.get('status') ?? 'active'
      if (!MEMORY_STATUSES.includes(status))
        throw new InstanceHttpError(400, 'INVALID_REQUEST', 'Invalid memory status.')
      return bot(params).memories(status as MemoryStatus)
    },
    botMemoryPatch: ({ params, input }) => bot(params).patchMemory(params.id, input as FleetBotMemoryPatchRequest),
    botMemoryDelete: ({ params }) => bot(params).deleteMemory(params.id),
    botTranscript: ({ params, url }) => {
      const raw = url.searchParams.get('limit')
      const limit = raw === null ? 200 : Number(raw)
      if (!Number.isInteger(limit) || limit < 1 || limit > 500)
        throw new InstanceHttpError(400, 'INVALID_REQUEST', 'Invalid transcript limit.')
      return bot(params).transcript(url.searchParams.get('before'), limit, fleetReaderWantsReasoning(url.searchParams))
    },
    botRunTranscript: ({ params, url }) => {
      const raw = url.searchParams.get('limit')
      const limit = raw === null ? 200 : Number(raw)
      if (!Number.isInteger(limit) || limit < 1 || limit > 500)
        throw new InstanceHttpError(400, 'INVALID_REQUEST', 'Invalid transcript limit.')
      return bot(params).runTranscript(
        params.runId,
        url.searchParams.get('before'),
        limit,
        fleetReaderWantsReasoning(url.searchParams)
      )
    },
    botRunDelete: ({ params }) => bot(params).deleteRun(params.runId),
    botImage: ({ params, url }) => {
      const run = url.searchParams.get('run')
      return run ? bot(params).image(params.imageId, run) : bot(params).image(params.imageId)
    },
    botFileMeta: ({ params }) => bot(params).fileMeta(fileIdOf(params.fileId)),
    botFile: ({ params }) => bot(params).file(fileIdOf(params.fileId)),
    botFilesList: ({ params }) => bot(params).listFiles(),
    botFilesDelete: ({ params, input }) => bot(params).deleteFiles((input as FleetFilesDeleteRequest).ids),
    botFileSettings: ({ params, input }) => bot(params).setFileSettings(input as FleetFileSettings),
    botOwnSkillsList: ({ params }) => bot(params).ownSkills(),
    botOwnSkillsSettings: ({ params, input }) => bot(params).setOwnSkillsSettings(input as FleetBotOwnSkillsSettings),
    botOwnSkillGet: ({ params }) => bot(params).ownSkill(ownSkillName(params.name)),
    botOwnSkillVersion: ({ params }) =>
      bot(params).ownSkillVersion(ownSkillName(params.name), ownSkillVersionId(params.versionId)),
    botOwnSkillAction: ({ params, input }) =>
      bot(params).ownSkillAction(ownSkillName(params.name), input as FleetBotOwnSkillAction),
    botInputSend: ({ params, input }) => bot(params).input(input as FleetInstanceInput),
    botInputDelete: ({ params }) => bot(params).deleteInput(params.inputId),
    botInputPatch: ({ params, input }) =>
      bot(params).patchQueuedInput(params.inputId, input as FleetPatchQueuedMessageRequest),
    botInputEdit: ({ params, input }) => bot(params).editInput(params.inputId, input as FleetEditMessageRequest),
    botTurnCancel: ({ params, url }) => bot(params).stop(cancelTarget(url.searchParams)),
    botInteractionResolve: ({ params, input }) => bot(params).resolve(params.id, input as FleetInteractionResolution),
    botHold: async ({ params, input }) => {
      const hold = await bot(params).hold((input as { reason: 'takeover' | 'paused' }).reason)
      endControlsWithoutTakeover(params.botId)
      return hold
    },
    botHoldRelease: async ({ params, input }) => {
      const hold = await bot(params).release(input as FleetInstanceReleaseRequest)
      endControlsWithoutTakeover(params.botId)
      return hold
    },
    botConversationCall: ({ params, input }) => bot(params).conversationCall(input as FleetConversationCallRequest),
    hostDesktopCall: ({ input }) => desktopCalls().call(input as FleetHostDesktopCallRequest),
    hostDesktopLinksChanged: async ({ input }) => {
      await desktopCalls().linksChanged((input as FleetHostDesktopLinksChanged).botId)
    },
  }

  const server = http.createServer(async (request, response) => {
    try {
      if ('origin' in request.headers) throw new InstanceHttpError(403, 'FORBIDDEN', 'Origin requests are forbidden.')
      if (request.headers[FLEET_PROTOCOL_HEADER.toLowerCase()] !== String(FLEET_PROTOCOL_VERSION))
        throw new InstanceHttpError(426, 'PROTOCOL_INCOMPATIBLE', 'Incompatible fleet protocol.')
      if (!authorized(request.headers.authorization, config.controlToken))
        throw new InstanceHttpError(401, 'UNAUTHORIZED', 'Invalid control credentials.')
      const url = new URL(request.url ?? '/', 'http://localhost')
      // The editor's requests stream both ways, as the editor sends and answers them.
      const editorPath = options.editor ? parseFleetInstanceEditorPath(url.pathname) : null
      if (options.editor && editorPath !== null)
        return await options.editor.request(request, response, editorPath + url.search)
      const match = routeFor(request.method ?? '', url.pathname)
      if (!match) throw new InstanceHttpError(404, 'NOT_FOUND', 'Route not found.')
      if (SCREEN_ROUTES.has(match.key)) throw new InstanceHttpError(400, 'INVALID_REQUEST', 'Screen upgrade required.')
      if (match.key === 'events') return streamEvents(request, response, url, environment)
      // An environment without host files refuses their routes before reading a body, as it does unknown routes; the
      // same for bots' calls on an environment that takes none.
      if (isHostFilesRoute(match.key))
        return await serveHostFilesRoute(hostFiles(), { key: match.key, params: match.params }, request, response, url)
      if (match.key.startsWith('hostDesktop')) desktopCalls()
      // A runner's transfers stream raw bytes both ways, so they never reach the JSON body parsing below.
      if (isRunnerJobsRoute(match.key))
        return await serveRunnerJobsRoute(
          bot(match.params).runnerJobs(),
          { key: match.key, params: match.params },
          request,
          response,
          url
        )
      // A bot's package streams both ways as raw bytes.
      if (match.key === 'botExport' || match.key === 'botImport') {
        if (!isBotId(match.params.botId)) throw botNotFound()
        return match.key === 'botExport'
          ? await sendBotPackage(match.params.botId, response)
          : await receiveBotPackage(match.params.botId, request, response, url)
      }
      // Routes of an instance that hosted a single bot, such as `/v1/status`, are gone: bots are addressed by id.
      const handler = handlers[match.key]
      if (!handler) throw new InstanceHttpError(404, 'NOT_FOUND', 'Route not found.')
      if ('botId' in match.params) {
        if (!isBotId(match.params.botId)) throw botNotFound()
        // An unknown bot is refused before its body is read.
        if (!WITHOUT_INSTALLED_BOT.has(match.key)) environment.bot(match.params.botId)
      }
      const route = FLEET_INSTANCE_ROUTES[match.key]
      const input = await body(request, route.body, BODY_LIMITS[match.key] ?? DEFAULT_BODY_MAX)
      if (match.key.startsWith('settings') && input && typeof input === 'object') {
        for (const [key, value] of Object.entries(match.params)) {
          const supplied = Reflect.get(input, key)
          if ((supplied === null && key === 'slot' ? 'default' : supplied) !== value)
            throw new InstanceHttpError(400, 'INVALID_REQUEST', 'Path and settings identifiers differ.')
        }
      }
      const output = await handler({ params: match.params, url, input })
      if (match.key === 'botFile') {
        const file = output as InstanceFile
        try {
          const ref = fleetFileRefSchema.parse(file.ref)
          response.writeHead(200, {
            'Content-Type': ref.mediaType,
            'Content-Length': ref.byteSize,
            'Content-Disposition':
              "attachment; filename*=UTF-8''" +
              encodeURIComponent(ref.name).replace(/['()*]/g, (char) => '%' + char.charCodeAt(0).toString(16)),
            'Cache-Control': 'private, no-store',
            'X-Content-Type-Options': 'nosniff',
          })
          let size = 0
          const bounded = new Transform({
            transform(chunk: Buffer, _encoding, callback) {
              size += chunk.length
              callback(size > ref.byteSize ? new Error('File exceeds its recorded size') : null, chunk)
            },
            flush(callback) {
              callback(size === ref.byteSize ? null : new Error('Incomplete file'))
            },
          })
          await pipeline(file.stream, bounded, response)
        } finally {
          file.stream.destroy()
        }
        return
      }
      if (match.key === 'botImage') {
        const image = output as { mediaType: string; bytes: Uint8Array }
        response.writeHead(200, {
          'Content-Type': image.mediaType,
          'Content-Length': image.bytes.length,
          'Cache-Control': 'private, max-age=86400',
          'X-Content-Type-Options': 'nosniff',
        })
        response.end(Buffer.from(image.bytes))
        return
      }
      if (route.response) writeJson(response, 200, route.response.parse(output))
      else {
        response.writeHead(204)
        response.end()
      }
    } catch (error) {
      // The caller only learns that the request failed: what failed is told here, or nowhere.
      const answering = !response.headersSent && !response.destroyed
      if (answering && !(error instanceof InstanceHttpError)) logUnexpected(request, error)
      sendInstanceError(response, error)
    }
  })
  // A bot's package arrives in one request, which may take longer than Node's default of five minutes.
  server.requestTimeout = FLEET_BOT_MOVE_LIMITS.transferTimeoutMs

  // A status of a bot whose takeover ended closes that bot's controls, and only its own. The status is only a
  // signal: the bot's current hold decides, so a late status never ends a control that a new takeover allows.
  const stopWatching = environment.events.subscribe((event) => {
    if (event.type === 'status' && event.botId) endControlsWithoutTakeover(event.botId)
  })
  const originalClose = server.close.bind(server)
  server.close = ((callback?: (error?: Error) => void) => {
    stopWatching()
    endWhere(() => true)
    return originalClose(callback)
  }) as typeof server.close

  server.on('upgrade', (request: IncomingMessage, socket: Duplex, head: Buffer) => {
    socket.on('error', () => undefined)
    const reject = (status: number, code: string, message: string): void => rejectUpgrade(socket, status, code, message)
    let tunnel: Tunnel | null = null
    // Gives back what an accepted tunnel holds, then answers; a tunnel that already ended has no one to answer.
    const fail = (status: number, code: string, message: string): void => {
      if (tunnel) {
        if (tunnel.ended) return
        tunnel.ended = true
        tunnels.delete(tunnel)
        tunnel.client?.detach()
        tunnel.lease?.release()
      }
      reject(status, code, message)
    }
    void (async () => {
      if ('origin' in request.headers) return fail(403, 'FORBIDDEN', 'Origin requests are forbidden.')
      if (request.headers[FLEET_PROTOCOL_HEADER.toLowerCase()] !== String(FLEET_PROTOCOL_VERSION))
        return fail(426, 'PROTOCOL_INCOMPATIBLE', 'Incompatible fleet protocol.')
      if (!authorized(request.headers.authorization, config.controlToken))
        return fail(401, 'UNAUTHORIZED', 'Invalid control credentials.')
      const url = new URL(request.url ?? '/', 'http://localhost')
      if (options.bridge && request.method === 'GET' && url.pathname === FLEET_INSTANCE_BRIDGE_PATH) {
        if (request.headers.upgrade?.toLowerCase() !== 'websocket')
          return fail(400, 'INVALID_REQUEST', 'WebSocket upgrade required.')
        return options.bridge.handleUpgrade(request, socket, head)
      }
      const editorPath = options.editor ? parseFleetInstanceEditorPath(url.pathname) : null
      if (options.editor && editorPath !== null && request.method === 'GET')
        return options.editor.upgrade(request, socket, head, editorPath + url.search)
      const screen = request.method === 'GET' ? screenFor(url.pathname) : null
      if (!screen) return fail(404, 'NOT_FOUND', 'Route not found.')
      if (
        !request.headers.connection
          ?.toLowerCase()
          .split(',')
          .map((value) => value.trim())
          .includes('upgrade') ||
        request.headers.upgrade?.toLowerCase() !== FLEET_SCREEN_UPGRADE
      )
        return fail(400, 'INVALID_REQUEST', 'Screen upgrade required.')
      const { surface, mode } = screen
      if (surface.kind === 'conversation' && surface.surface === 'browser' && mode === 'control')
        return fail(400, 'INVALID_REQUEST', "A conversation's browser is view only.")
      // A workspaces conversation's screens need no takeover: the agent keeps working while its owner controls them.
      const owner =
        surface.kind === 'environment' || surface.kind === 'conversation' ? null : environment.bot(surface.botId)
      if (owner && mode === 'control' && !underTakeover(owner)) return fail(409, 'CONFLICT', 'Takeover hold required.')

      // Accepted before anything asynchronous happens, so two requests can never both pass the limits.
      const key =
        surface.kind === 'environment'
          ? 'environment'
          : surface.kind === 'conversation'
            ? `conversation:${surface.conversationId}:${surface.surface}`
            : `${surface.kind}:${surface.botId}`
      // A conversation's computer has a display of its own, and its browser tile is only watched.
      const zero = mode === 'control' && surface.kind !== 'apps' && surface.kind !== 'conversation'
      const open = [...tunnels]
      if (
        open.filter((entry) => entry.surface === key && entry.mode === mode).length >=
        (mode === 'view' ? VIEWERS_MAX : CONTROLLERS_MAX)
      )
        return fail(409, 'CONFLICT', 'Screen tunnel limit reached.')
      if (zero && open.some((entry) => entry.zero))
        return fail(409, 'CONFLICT', 'Another screen of this environment is being controlled.')
      const entry: Tunnel = {
        surface: key,
        mode,
        botId: owner?.botId ?? null,
        slot: owner?.slot ?? null,
        zero,
        socket,
        lease: null,
        client: null,
        ended: false,
      }
      tunnel = entry
      tunnels.add(entry)
      // The server keeps sockets half-open: a client that leaves only ends its side, and it has left all the same.
      socket.once('end', () => end(entry))
      socket.once('close', () => end(entry))

      let lease: ScreenLease
      try {
        lease = await environment.acquireScreen(surface, mode)
      } catch (error) {
        if (error instanceof InstanceHttpError) throw error
        throw new InstanceHttpError(503, 'INSTANCE_UNAVAILABLE', 'Screen unavailable.')
      }
      if (entry.ended) return lease.release()
      entry.lease = lease
      if (socket.destroyed) return end(entry)
      if (owner) {
        // The bot may have been uninstalled, or its takeover released, while its screen connected.
        let current: InstanceBot | null
        try {
          current = environment.bot(owner.botId)
        } catch {
          current = null
        }
        if (current !== owner) return fail(404, 'NOT_FOUND', 'Bot does not exist.')
        if (mode === 'control' && !underTakeover(owner)) return fail(409, 'CONFLICT', 'Takeover hold required.')
      }
      socket.write(
        `HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: ${FLEET_SCREEN_UPGRADE}\r\n\r\n`
      )
      // The session paces what it writes by the frames the client acknowledges, so the socket never queues more than
      // the client's window.
      const client = lease.session.attach(
        {
          send: (bytes) => {
            if (!socket.destroyed) socket.write(bytes)
          },
          close: () => end(entry),
        },
        mode
      )
      entry.client = client
      if (head.length) client.receive(head)
      socket.on('data', (chunk: Buffer) => client.receive(chunk))
    })().catch((error: unknown) => {
      const known =
        error instanceof InstanceHttpError ? error : new InstanceHttpError(500, 'INTERNAL', 'Screen request failed.')
      fail(known.status, known.code, known.message)
    })
  })
  return server
}
