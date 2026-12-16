/**
 * Per-account owner of Google's Antigravity CLI (`antigravity acp --process-per-session`).
 *
 * Every account gets an isolated home (`HOME`/`GEMINI_HOME` under userData) with the OAuth token kept in a file
 * (`AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1`), so accounts never share credentials, conversations, or the user's own
 * `~/.gemini`. Managed agent profiles under `.gemini/antigravity-cli/agents/` strip built-in tools for chat sessions
 * (`maestrly-chat`) while preserving Maestrly's HTTP MCP tools, and expose only `generate_image` / `search_web` for
 * short-lived helper processes (`maestrly-image`, `maestrly-search`).
 *
 * Each session runs in its own worker process and is explicitly torn down with `session/close` when a disposable
 * session ends or a live session is dropped. Account quota (`/usage`) is fetched directly through the CLI
 * (`antigravity -p "/usage" --output-format json`) without opening an ACP session or consuming a model turn.
 */
import { spawn } from 'node:child_process'
import { mkdir, rm, chmod } from 'node:fs/promises'
import path from 'node:path'
import { app } from 'electron'
import type {
  ChatPermMode,
  ChatSubscriptionAuthStatus,
  ChatSubscriptionLoginResult,
  ChatSubscriptionUsageWindow,
} from '../../../shared/chat'
import { compareStableVersions } from '../../runtime-assets/npm-registry'
import { AcpClient, AcpRpcError } from '../acp/client'
import {
  ACP_AUTH_REQUIRED_CODE,
  type AcpPermissionOutcome,
  type AcpSessionNotification,
  type AcpSessionSetupResult,
  type AcpSessionUpdate,
} from '../acp/protocol'
import { chatDiag } from '../diag-log'
import {
  ANTIGRAVITY_USAGE_COMMAND,
  type AntigravityTier,
  parseAntigravityTier,
  parseAntigravityUsageReport,
  readAntigravityAccountTier,
  sameAntigravityTier,
  writeAntigravityAccountTier,
} from './account-info'
import {
  AntigravityAccountChangedError,
  AntigravityAuthRequiredError,
  antigravityErrorMessage,
  isAntigravityAuthRequired,
} from './errors'
import type { AntigravityHostToolset } from './host-mcp'
import {
  type AntigravityModelEntry,
  type AntigravityPromptCapabilities,
  antigravityModelEntriesFromSession,
  parseAntigravityPromptCapabilities,
} from './models'
import {
  ANTIGRAVITY_CHAT_AGENT,
  antigravityAccountRoot,
  antigravityAccountsRoot,
  antigravityAcpHome,
  antigravityFingerprint,
  antigravityWorkDir,
  buildAntigravityProcessEnv,
  ensureAntigravityAgentProfiles,
  isStrictlyInside,
  readAntigravityProjectId,
} from './paths'
import { type AntigravityManualLogin, runAntigravityManualLogin } from './manual-login'
import { captureAntigravityBrowser } from './remote-login'
import { decideAntigravityPermission } from './permissions'
import { type AntigravityRuntimeCommand, resolveAntigravityRuntime } from './runtime'

/** Base `_meta` for Antigravity ACP sessions; built-in tools are controlled via the managed `--agent` profile. */
export const ANTIGRAVITY_SESSION_META: Readonly<Record<string, unknown>> = Object.freeze({})

/** Builds `session/new` / `session/resume` `_meta` carrying Maestrly's system prompt append text. */
export function antigravitySessionMeta(systemPromptAppend?: string): Record<string, unknown> {
  if (!systemPromptAppend) return {}
  return { antigravity: { systemPrompt: { append: systemPromptAppend } } }
}

const SESSION_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const DEFAULT_IDLE_CLOSE_MS = 10 * 60_000
/** Bounds concurrent live session workers on one front process before rotating to a fresh process. */
const DEFAULT_MAX_SESSIONS_PER_PROCESS = 24
/**
 * Catalog lifetime once its server process is gone, and for forced refreshes.
 */
const MODEL_CACHE_MS = 10 * 60_000
const USAGE_CACHE_MS = 60_000
const USAGE_TIMEOUT_MS = 20_000
const SESSION_CLOSE_TIMEOUT_MS = 5_000
/** Sessions whose advertised commands each connection remembers. */
const COMMANDS_MEMORY = 64
const CLIENT_INFO = { name: 'maestrly', version: app.getVersion?.() || '0.0.0' }

export interface AntigravityAccountIdentity {
  fingerprint: string | null
  epoch: number
}

export interface AntigravityConnection {
  readonly client: AcpClient
  readonly generation: number
  readonly promptCapabilities: AntigravityPromptCapabilities
  subscribe(sessionId: string, listener: (update: AcpSessionUpdate) => void): () => void
  /** Slash commands the server advertised for a session; empty when none arrived within `timeoutMs`. */
  availableCommands(sessionId: string, timeoutMs: number): Promise<readonly string[]>
  /** `session/new`, tracked against this process's live session budget. */
  newSession(params: unknown, options?: { signal?: AbortSignal }): Promise<AcpSessionSetupResult>
  /** `session/resume`, tracked like a new session. */
  resumeSession(params: unknown, options?: { signal?: AbortSignal }): Promise<unknown>
  /** `session/close`, tearing down the session's worker process immediately. */
  closeSession(sessionId: string): Promise<void>
  /**
   * Ends this caller's use of the process. A replaced process exits once every caller released it, so callers must
   * release in `finally`; an unreleased handle only delays that exit until the idle close or shutdown.
   */
  release(): void
}

/** Short-lived ACP process running a dedicated managed agent profile (e.g. `maestrly-image`, `maestrly-search`). */
export interface AntigravityAgentConnection {
  readonly client: AcpClient
  subscribe(sessionId: string, listener: (update: AcpSessionUpdate) => void): () => void
  newSession(params: unknown, options?: { signal?: AbortSignal }): Promise<AcpSessionSetupResult>
  closeSession(sessionId: string): Promise<void>
  close(): Promise<void>
}

interface AntigravityProbe {
  sessionId: string | null
  generation: number
  epoch: number
  entries: readonly AntigravityModelEntry[]
}

export interface AntigravityLiveSession {
  sessionId: string
  generation: number
  toolset: AntigravityHostToolset
  toolSignature: string
  instructionHash: string
  modelValue: string | null
  /** Prompt deduplication for this live session only. Never a source of execution authority. */
  turnSections?: import('./session').AntigravityInstructions['turnSections'] & {
    guidance: string
    permMode: ChatPermMode
  }
}

export interface AntigravityManagerOptions {
  accountId: string | null
  userDataPath?: () => string
  resolveRuntime?: (options?: { readonly agent?: string }) => Promise<AntigravityRuntimeCommand>
  processEnv?: (root: string) => NodeJS.ProcessEnv
  idleCloseMs?: number
  maxSessionsPerProcess?: number
  now?: () => number
}

interface ConnectionState {
  readonly client: AcpClient
  readonly generation: number
  readonly runtime: AntigravityRuntimeCommand
  readonly subscribers: Map<string, Set<(update: AcpSessionUpdate) => void>>
  readonly commands: Map<string, readonly string[]>
  readonly handle: Omit<AntigravityConnection, 'release'>
  /** Sessions opened or resumed on this process, each with a harness that lives until the process exits. */
  sessions: number
  /** Unreleased handles returned by `connection()`. */
  holds: number
  /** Over its session budget: the next request starts a new process and this one exits once released. */
  retiring: boolean
}

function commandNames(update: AcpSessionUpdate): readonly string[] {
  const commands = (update as { availableCommands?: unknown }).availableCommands
  if (!Array.isArray(commands)) return []
  return commands
    .map((command) => (command && typeof command === 'object' ? (command as { name?: unknown }).name : undefined))
    .filter((name): name is string => typeof name === 'string')
}

async function ensurePrivateDirectory(directory: string): Promise<void> {
  await mkdir(directory, { recursive: true, mode: 0o700 })
  if (process.platform === 'win32') return
  try {
    await chmod(directory, 0o700)
  } catch {
    // Creation with 0700 is the primary protection; some mounted filesystems do not support chmod.
  }
}

function abortError(signal: AbortSignal): unknown {
  return signal.reason ?? Object.assign(new Error('The operation was aborted.'), { name: 'AbortError' })
}

function raceAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise
  if (signal.aborted) return Promise.reject(abortError(signal))
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortError(signal))
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (error) => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      }
    )
  })
}

export class AntigravitySubscriptionManager {
  readonly accountId: string | null
  readonly root: string
  private readonly userData: string
  private readonly resolveRuntime: (options?: { readonly agent?: string }) => Promise<AntigravityRuntimeCommand>
  private readonly processEnv: (root: string) => NodeJS.ProcessEnv
  private readonly idleCloseMs: number
  private readonly maxSessionsPerProcess: number
  private readonly now: () => number
  private readonly authListeners = new Set<() => void>()
  private readonly liveSessions = new Map<string, AntigravityLiveSession>()
  private readonly permissionPolicies = new Map<string, (request: unknown) => AcpPermissionOutcome>()
  private projectId: string | null | undefined
  /** Undefined until read from the account home. */
  private tier: AntigravityTier | null | undefined
  private authenticationRequired = false
  private epoch = 0
  private generation = 0
  private conn: ConnectionState | null = null
  private lastPromptCapabilities: AntigravityPromptCapabilities | null = null
  /** Replaced processes still serving requests that started on them. */
  private readonly retired = new Set<ConnectionState>()
  /** Closes of replaced processes that are still running, so shutdown can wait for them. */
  private readonly retiredClosing = new Set<Promise<void>>()
  private connecting: Promise<ConnectionState> | null = null
  private closing: Promise<void> | null = null
  private runtimeUses = 0
  private loginController: AbortController | null = null
  private uses = 0
  private idleTimer: NodeJS.Timeout | null = null
  private models: {
    at: number
    epoch: number
    generation: number
    entries: readonly AntigravityModelEntry[]
  } | null = null
  private probe: AntigravityProbe | null = null
  private probing: { generation: number; promise: Promise<AntigravityProbe> } | null = null
  private usage: { at: number; epoch: number; windows: ChatSubscriptionUsageWindow[] | null } | null = null
  private usageLoading: { epoch: number; promise: Promise<ChatSubscriptionUsageWindow[] | null> } | null = null
  private disposed = false

  constructor(options: AntigravityManagerOptions) {
    this.accountId = options.accountId
    this.userData = options.userDataPath?.() ?? app.getPath('userData')
    this.root = antigravityAccountRoot(options.accountId, this.userData)
    this.resolveRuntime = options.resolveRuntime ?? resolveAntigravityRuntime
    this.processEnv = options.processEnv ?? ((root) => buildAntigravityProcessEnv(root))
    this.idleCloseMs = options.idleCloseMs ?? DEFAULT_IDLE_CLOSE_MS
    this.maxSessionsPerProcess = Math.max(1, options.maxSessionsPerProcess ?? DEFAULT_MAX_SESSIONS_PER_PROCESS)
    this.now = options.now ?? Date.now
  }

  get workDir(): string {
    return antigravityWorkDir(this.root)
  }

  get connectedRuntime(): Pick<AntigravityRuntimeCommand, 'command' | 'version' | 'source'> | null {
    return this.conn?.runtime ?? null
  }

  get runtimeConnecting(): boolean {
    return this.connecting !== null || this.closing !== null
  }

  /** A monotonic admission counter, unlike the number of currently retained requests. */
  get runtimeUseCount(): number {
    return this.runtimeUses
  }

  /** Called only after the environment is idle; a request admitted since that check keeps its process. */
  async recycleRuntime(selectedCommand: string, unusedSince: number | undefined): Promise<boolean> {
    if (this.connecting || this.closing || this.loginController || this.uses > 0) return false
    if (!this.conn || this.conn.runtime.command === selectedCommand) return true
    if (this.runtimeUses !== unusedSince) return false
    this.models = null
    await this.closeConnection()
    return true
  }

  /**
   * Lets a repair replace the installation this process runs from. Only an idle process closes: live sessions resume
   * on the next one, while a running request or sign-in keeps it and the repair reports the runtime as in use.
   */
  async releaseRuntime(): Promise<boolean> {
    if (this.loginController || this.uses > 0) return false
    this.models = null
    await this.closeConnection()
    return true
  }

  getStatus(): ChatSubscriptionAuthStatus {
    if (this.loginController) return { state: 'signing-in', authenticated: false }
    return this.statusAfterLogin()
  }

  getAccountIdentity(): AntigravityAccountIdentity {
    const projectId = this.authenticationRequired ? null : this.currentProjectId()
    return { fingerprint: projectId ? antigravityFingerprint(projectId) : null, epoch: this.epoch }
  }

  assertAccountIdentity(expected: AntigravityAccountIdentity): void {
    const current = this.getAccountIdentity()
    if (!current.fingerprint) throw new AntigravityAuthRequiredError()
    if (current.fingerprint !== expected.fingerprint || current.epoch !== expected.epoch) {
      throw new AntigravityAccountChangedError()
    }
  }

  onAuthChanged(listener: () => void): () => void {
    this.authListeners.add(listener)
    return () => this.authListeners.delete(listener)
  }

  /** Marks the stored sign-in as unusable (the server answered "Authentication required"). */
  markAuthenticationRequired(): void {
    if (this.authenticationRequired) return
    this.authenticationRequired = true
    this.models = null
    this.usage = null
    this.emitAuthChanged()
  }

  /** Desktop can use the code prompt even on 1.5.29. Fleet keeps its automatic relay on that release. */
  async login(
    signal?: AbortSignal,
    onBrowserUrl?: (url: string) => void,
    onManual?: AntigravityManualLogin,
    preferManual = false
  ): Promise<ChatSubscriptionLoginResult> {
    if (this.disposed) return { ok: false, error: 'Google AI is shutting down.', status: this.getStatus() }
    if (this.loginController) {
      return { ok: false, error: 'A Google sign-in is already in progress.', status: this.getStatus() }
    }
    const controller = new AbortController()
    const forward = () => controller.abort(signal?.reason)
    if (signal?.aborted) controller.abort(signal.reason)
    signal?.addEventListener('abort', forward, { once: true })
    this.loginController = controller
    this.emitAuthChanged()
    let runtime: AntigravityRuntimeCommand | null = null
    try {
      runtime = await this.resolveRuntime({ agent: ANTIGRAVITY_CHAT_AGENT })
      await ensurePrivateDirectory(this.root)
      await ensurePrivateDirectory(this.workDir)
      await ensureAntigravityAgentProfiles(this.root)
      controller.signal.throwIfAborted()
      const options = this.startOptions(runtime)
      // Only try ACP on legacy releases. Even 1.5.29 can open a host-local onboarding SPA
      // instead of a relayable OAuth link. Close that server before starting the code flow.
      const version = compareStableVersions(runtime.version ?? '', '1.5.29')
      const manual =
        runtime.source === 'override' || (version !== null && (version > 0 || (version === 0 && preferManual)))
      const authenticated = manual ? 'manual' : await this.authenticateAcp(options, controller.signal, onBrowserUrl)
      if (authenticated === 'manual') {
        if (!onManual) throw new Error('Google sign-in requires a code prompt.')
        await runAntigravityManualLogin(options, controller.signal, onManual)
      }
      controller.signal.throwIfAborted()
      this.projectId = readAntigravityProjectId(this.root)
      if (!this.projectId) throw new Error('Google sign-in finished without an Antigravity account.')
      // Replaces the previous account's tier even when this runtime reports none.
      this.tier = authenticated === 'manual' ? null : parseAntigravityTier(authenticated?._meta)
      await writeAntigravityAccountTier(this.root, this.tier).catch(() => undefined)
      this.authenticationRequired = false
      this.epoch++
      this.models = null
      this.usage = null
      // The shared process authenticated with the previous state; the next request starts a fresh one.
      await this.closeConnection()
      return { ok: true, status: this.statusAfterLogin() }
    } catch (error) {
      this.projectId = undefined
      const message = controller.signal.aborted
        ? 'Google sign-in was cancelled.'
        : antigravityErrorMessage(error).message
      return { ok: false, error: message, status: this.statusAfterLogin() }
    } finally {
      signal?.removeEventListener('abort', forward)
      runtime?.release()
      this.loginController = null
      this.emitAuthChanged()
    }
  }

  private async authenticateAcp(
    options: ReturnType<AntigravitySubscriptionManager['startOptions']>,
    signal: AbortSignal,
    onBrowserUrl?: (url: string) => void
  ): Promise<{ _meta?: unknown } | null | 'manual'> {
    const unsupported = new AbortController()
    const browser = onBrowserUrl
      ? await captureAntigravityBrowser(onBrowserUrl, options.env, () => unsupported.abort())
      : null
    let client: AcpClient | undefined
    try {
      client = (await AcpClient.start({ ...options, env: { ...options.env, ...browser?.env } }, signal)).client
      return await client.request<{ _meta?: unknown } | null>(
        'authenticate',
        { methodId: 'oauth-personal' },
        { signal: AbortSignal.any([signal, unsupported.signal]) }
      )
    } catch (error) {
      if (unsupported.signal.aborted && !signal.aborted) return 'manual'
      throw error
    } finally {
      await client?.close(0).catch(() => undefined)
      await browser?.close().catch(() => undefined)
    }
  }

  cancelLogin(): void {
    this.loginController?.abort(new Error('Google sign-in was cancelled.'))
  }

  /** Signs out by deleting the whole account home: token, settings, and ACP conversations. */
  async logout(): Promise<void> {
    this.cancelLogin()
    this.dropAllLiveSessions()
    await this.closeConnection()
    if (isStrictlyInside(antigravityAccountsRoot(this.userData), this.root)) {
      await rm(this.root, { recursive: true, force: true })
    }
    this.projectId = null
    this.tier = null
    this.authenticationRequired = false
    this.models = null
    this.usage = null
    this.epoch++
    this.emitAuthChanged()
  }

  /**
   * Opens a short-lived ACP process with a dedicated managed agent profile (such as `maestrly-image` or
   * `maestrly-search`) so built-in helper tools are isolated from the shared chat process.
   */
  async openAgentConnection(agent: string, signal?: AbortSignal): Promise<AntigravityAgentConnection> {
    this.runtimeUses++
    signal?.throwIfAborted()
    if (this.disposed) throw new Error('Google AI is shutting down.')
    if (!this.currentProjectId() || this.authenticationRequired) throw new AntigravityAuthRequiredError()
    const runtime = await this.resolveRuntime({ agent })
    let client: AcpClient
    try {
      await ensurePrivateDirectory(this.workDir)
      await ensureAntigravityAgentProfiles(this.root)
      client = (await AcpClient.start(this.startOptions(runtime), signal)).client
    } catch (error) {
      runtime.release()
      throw error
    }
    const subscribers = new Map<string, Set<(update: AcpSessionUpdate) => void>>()
    client.onNotification((method, params) => {
      if (method !== 'session/update') return
      const notification = params as AcpSessionNotification | null
      if (!notification?.update) return
      for (const listener of subscribers.get(notification.sessionId) ?? []) listener(notification.update)
    })
    client.setRequestHandler('session/request_permission', async (params) => this.decidePermission(params))
    let closed = false
    return {
      client,
      newSession: (params, options) => client.request<AcpSessionSetupResult>('session/new', params, options),
      closeSession: async (sessionId) => {
        if (!client.alive) return
        await client
          .request('session/close', { sessionId }, { timeoutMs: SESSION_CLOSE_TIMEOUT_MS })
          .catch(() => undefined)
      },
      subscribe(sessionId, listener) {
        let listeners = subscribers.get(sessionId)
        if (!listeners) {
          listeners = new Set()
          subscribers.set(sessionId, listeners)
        }
        listeners.add(listener)
        return () => {
          listeners.delete(listener)
          if (listeners.size === 0 && subscribers.get(sessionId) === listeners) subscribers.delete(sessionId)
        }
      },
      async close() {
        if (closed) return
        closed = true
        subscribers.clear()
        try {
          await client.close().catch(() => undefined)
        } finally {
          runtime.release()
        }
      },
    }
  }

  /** Negotiated ACP prompt capabilities of the active or most recent server connection. */
  promptCapabilities(): AntigravityPromptCapabilities | null {
    return this.conn?.handle.promptCapabilities ?? this.lastPromptCapabilities
  }

  /** Shared ACP connection, started on demand and replaced (with a new generation) when the process died. */
  async connection(signal?: AbortSignal): Promise<AntigravityConnection> {
    this.runtimeUses++
    this.clearIdleTimer()
    if (this.closing) await raceAbort(this.closing, signal)
    signal?.throwIfAborted()
    if (this.disposed) throw new Error('Google AI is shutting down.')
    if (!this.currentProjectId() || this.authenticationRequired) throw new AntigravityAuthRequiredError()
    if (this.conn?.client.alive && this.conn.retiring) this.retire(this.conn)
    if (this.conn?.client.alive) return this.lease(this.conn)
    this.connecting ??= this.openConnection().finally(() => {
      this.connecting = null
    })
    return this.lease(await raceAbort(this.connecting, signal))
  }

  private lease(state: ConnectionState): AntigravityConnection {
    state.holds++
    let released = false
    return {
      ...state.handle,
      release: () => {
        if (released) return
        released = true
        state.holds--
        this.settleRetiring(state)
      },
    }
  }

  private noteSessionOpened(state: ConnectionState): void {
    state.sessions++
    if (state.retiring || state.sessions < this.maxSessionsPerProcess) return
    state.retiring = true
    chatDiag({ kind: 'antigravity-runtime-retiring', generation: state.generation, sessions: state.sessions })
  }

  /** Detaches a process over its budget; it keeps serving the requests that already hold it. */
  private retire(state: ConnectionState): void {
    if (this.conn !== state) return
    this.conn = null
    this.retired.add(state)
    this.settleRetiring(state)
  }

  /** Closes a process over its budget once nothing holds it; live sessions resume on the next one. */
  private settleRetiring(state: ConnectionState): void {
    if (!state.retiring || state.holds > 0) return
    if (this.conn === state) this.conn = null
    else if (!this.retired.delete(state)) return
    this.detachConnection(state)
    const closing: Promise<void> = state.client
      .close()
      .catch(() => undefined)
      .finally(() => {
        state.runtime.release()
        this.retiredClosing.delete(closing)
      })
    this.retiredClosing.add(closing)
  }

  /** Keeps the shared process alive while a request that is not yet a live session is running. */
  retain(): () => void {
    this.clearIdleTimer()
    this.runtimeUses++
    this.uses++
    let released = false
    return () => {
      if (released) return
      released = true
      this.uses--
      this.scheduleIdleClose()
    }
  }

  /**
   * The account's model catalog. Concurrent callers share one probe, and a server process answers from its probe
   * for as long as it runs; `force` only skips a catalog older than {@link MODEL_CACHE_MS}.
   */
  async listModels(force = false): Promise<readonly AntigravityModelEntry[]> {
    const cached = this.models
    if (
      cached &&
      cached.epoch === this.epoch &&
      this.now() - cached.at < this.catalogMaxAge(cached.generation, force)
    ) {
      return cached.entries
    }
    const release = this.retain()
    let connection: AntigravityConnection | null = null
    try {
      connection = await this.connection()
      const fresh = this.models
      // Another caller may have probed this process while this one waited for it.
      if (fresh && fresh !== cached && fresh.epoch === this.epoch && fresh.generation === connection.generation) {
        return fresh.entries
      }
      return (await this.openProbe(connection, false)).entries
    } catch (error) {
      throw this.translateError(error)
    } finally {
      connection?.release()
      release()
    }
  }

  /**
   * Quota windows from the server's `/usage` report, which it answers without a model turn. Null when this runtime
   * does not advertise the command, so an older server never receives it as a prompt.
   */
  async readUsage(force = false): Promise<ChatSubscriptionUsageWindow[] | null> {
    const cached = this.usage
    if (!force && cached && cached.epoch === this.epoch && this.now() - cached.at < USAGE_CACHE_MS) {
      return cached.windows
    }
    const loading = this.usageLoading
    if (loading?.epoch === this.epoch) return loading.promise
    const epoch = this.epoch
    const promise: Promise<ChatSubscriptionUsageWindow[] | null> = this.fetchUsage(epoch).finally(() => {
      if (this.usageLoading?.promise === promise) this.usageLoading = null
    })
    this.usageLoading = { epoch, promise }
    return promise
  }

  private catalogMaxAge(generation: number, force: boolean): number {
    const live = !force && this.conn?.client.alive && this.conn.generation === generation
    return live ? Number.POSITIVE_INFINITY : MODEL_CACHE_MS
  }

  /**
   * The probe session of `connection`: the current one when `reuse` allows, otherwise a new one. Concurrent callers
   * on the same process share a single `session/new`.
   */
  private openProbe(connection: AntigravityConnection, reuse: boolean): Promise<AntigravityProbe> {
    const current = this.probe
    if (reuse && current && current.generation === connection.generation && current.epoch === this.epoch) {
      return Promise.resolve(current)
    }
    const pending = this.probing
    if (pending?.generation === connection.generation) return pending.promise
    const epoch = this.epoch
    const promise: Promise<AntigravityProbe> = (async () => {
      const session = await connection.newSession({
        cwd: this.workDir,
        mcpServers: [],
        _meta: ANTIGRAVITY_SESSION_META,
      })
      const probe: AntigravityProbe = {
        sessionId: session.sessionId ?? null,
        generation: connection.generation,
        epoch,
        entries: antigravityModelEntriesFromSession(session),
      }
      if (probe.sessionId) {
        await connection.closeSession(probe.sessionId)
        void this.removeSessionFiles(probe.sessionId)
      }
      if (epoch !== this.epoch) return probe
      this.models = { at: this.now(), epoch, generation: connection.generation, entries: probe.entries }
      this.recordTier(session._meta)
      this.probe = probe
      return probe
    })().finally(() => {
      if (this.probing?.promise === promise) this.probing = null
    })
    this.probing = { generation: connection.generation, promise }
    return promise
  }

  private async fetchUsage(epoch: number): Promise<ChatSubscriptionUsageWindow[] | null> {
    const release = this.retain()
    let runtime: AntigravityRuntimeCommand | null = null
    const remember = (windows: ChatSubscriptionUsageWindow[] | null) => {
      if (epoch === this.epoch) this.usage = { at: this.now(), epoch, windows }
      return windows
    }
    try {
      if (this.disposed) throw new Error('Google AI is shutting down.')
      if (!this.currentProjectId() || this.authenticationRequired) throw new AntigravityAuthRequiredError()
      runtime = await this.resolveRuntime({ agent: ANTIGRAVITY_CHAT_AGENT })
      await ensurePrivateDirectory(this.workDir)
      const acpIndex = runtime.args.indexOf('acp')
      const prefix = acpIndex >= 0 ? runtime.args.slice(0, acpIndex) : runtime.args
      const usageArgs = [...prefix, '-p', `/${ANTIGRAVITY_USAGE_COMMAND}`, '--output-format', 'json']
      const stdout = await this.runUsageCli(runtime.command, usageArgs)
      const report = this.extractUsageReport(stdout)
      if (report === null) return remember(null)
      const parsed = parseAntigravityUsageReport(report)
      if (parsed.error) throw new Error(parsed.error)
      return remember(parsed.windows)
    } catch (error) {
      throw this.translateError(error)
    } finally {
      runtime?.release()
      release()
    }
  }

  private runUsageCli(command: string, args: readonly string[]): Promise<string> {
    return new Promise((resolve, reject) => {
      const child = spawn(command, args, {
        cwd: this.workDir,
        env: this.processEnv(this.root),
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      })
      let stdout = ''
      let stderr = ''
      let settled = false
      const finish = (err: Error | null, output?: string) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        if (err) reject(err)
        else resolve(output ?? '')
      }
      const killChild = () => {
        try {
          child.kill('SIGTERM')
        } catch {
          // Process already exited.
        }
      }
      const checkAuthPrompt = (chunk: string) => {
        if (/authentication required|please visit the url to log in/i.test(chunk)) {
          killChild()
          this.markAuthenticationRequired()
          finish(new AntigravityAuthRequiredError())
        }
      }
      const timer = setTimeout(() => {
        killChild()
        finish(new Error('Google AI quota request timed out.'))
      }, USAGE_TIMEOUT_MS)
      timer.unref?.()
      child.stdout?.on('data', (chunk: Buffer) => {
        const text = chunk.toString('utf8')
        stdout += text
        checkAuthPrompt(text)
      })
      child.stderr?.on('data', (chunk: Buffer) => {
        const text = chunk.toString('utf8')
        stderr += text
        checkAuthPrompt(text)
      })
      child.once('error', (error) => finish(error))
      child.once('close', (code) => {
        if (settled) return
        if (code !== 0 && !stdout.trim()) {
          if (/authentication|unauthorized|unauthenticated/i.test(stderr)) {
            this.markAuthenticationRequired()
            finish(new AntigravityAuthRequiredError())
            return
          }
          finish(new Error(stderr.trim() || `Google Antigravity CLI exited with code ${code ?? 'unknown'}.`))
          return
        }
        finish(null, stdout)
      })
    })
  }

  private extractUsageReport(stdout: string): string | null {
    const trimmed = stdout.trim()
    if (!trimmed) return null
    const lines = trimmed
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
    const candidate = [...lines].reverse().find((line) => line.startsWith('{') && line.endsWith('}')) ?? trimmed
    try {
      const parsed = JSON.parse(candidate) as {
        status?: unknown
        response?: unknown
        error?: unknown
      } | null
      if (!parsed || typeof parsed !== 'object') return null
      if (parsed.status === 'ERROR' || (typeof parsed.error === 'string' && parsed.error.trim())) {
        const msg = typeof parsed.error === 'string' ? parsed.error.trim() : 'Unable to read Google AI quota.'
        if (/authentication|unauthorized|unauthenticated/i.test(msg)) {
          this.markAuthenticationRequired()
          throw new AntigravityAuthRequiredError()
        }
        throw new Error(msg)
      }
      return typeof parsed.response === 'string' && parsed.response.trim() ? parsed.response : null
    } catch (error) {
      if (error instanceof AntigravityAuthRequiredError) throw error
      if (error instanceof Error && !/JSON/i.test(error.message)) throw error
      // Plain TSV or Markdown fallback if the CLI emitted raw text.
      return trimmed
    }
  }

  /** Converts "Authentication required" answers into the typed error and updates the account status. */
  translateError(error: unknown): unknown {
    if (error instanceof AcpRpcError && error.code === ACP_AUTH_REQUIRED_CODE) {
      this.markAuthenticationRequired()
      return new AntigravityAuthRequiredError()
    }
    if (isAntigravityAuthRequired(error)) this.markAuthenticationRequired()
    return error
  }

  getLiveSession(conversationId: string): AntigravityLiveSession | undefined {
    const live = this.liveSessions.get(conversationId)
    if (live && live.generation !== this.conn?.generation) {
      this.dropLiveSession(conversationId)
      return undefined
    }
    return live
  }

  setLiveSession(conversationId: string, live: AntigravityLiveSession): void {
    const previous = this.liveSessions.get(conversationId)
    if (previous && previous.toolset !== live.toolset) previous.toolset.dispose()
    this.liveSessions.set(conversationId, live)
    this.clearIdleTimer()
  }

  dropLiveSession(conversationId: string): AntigravityLiveSession | undefined {
    const live = this.liveSessions.get(conversationId)
    if (!live) return undefined
    this.liveSessions.delete(conversationId)
    live.toolset.dispose()
    if (this.conn?.client.alive && this.conn.generation === live.generation) {
      void this.conn.handle.closeSession(live.sessionId)
    }
    this.scheduleIdleClose()
    return live
  }

  liveSessionCount(): number {
    return this.liveSessions.size
  }

  /**
   * Lets one session answer its own permission requests, such as the image session's single built-in call. Every
   * other session keeps {@link decideAntigravityPermission}. Returns the function that removes the policy.
   */
  setSessionPermissionPolicy(sessionId: string, policy: (request: unknown) => AcpPermissionOutcome): () => void {
    this.permissionPolicies.set(sessionId, policy)
    return () => {
      if (this.permissionPolicies.get(sessionId) === policy) this.permissionPolicies.delete(sessionId)
    }
  }

  private decidePermission(request: unknown): AcpPermissionOutcome {
    const sessionId = (request as { sessionId?: unknown } | null)?.sessionId
    const policy = typeof sessionId === 'string' ? this.permissionPolicies.get(sessionId) : undefined
    if (policy) return policy(request)
    // A kept chat with no active turn cannot grant even a one-shot MCP approval. Disposable sessions
    // (including subagents) have their own toolsets and retain the default host-only policy.
    for (const live of this.liveSessions.values()) {
      if (live.sessionId === sessionId) return decideAntigravityPermission(request, () => false)
    }
    return decideAntigravityPermission(request)
  }

  /**
   * Closes one ACP session's worker via `session/close` when possible, then removes its persisted files in this
   * account's Antigravity CLI home.
   */
  async deleteSession(sessionId: string): Promise<void> {
    if (this.conn?.client.alive) {
      await this.conn.handle.closeSession(sessionId)
    }
    await this.removeSessionFiles(sessionId)
  }

  async removeSessionFiles(sessionId: string): Promise<void> {
    if (!SESSION_ID_PATTERN.test(sessionId)) return
    const acpHome = antigravityAcpHome(this.root)
    const conversations = path.join(acpHome, 'conversations')
    const targets = [
      ...['.db', '.db-wal', '.db-shm', '.meta'].map((suffix) => path.join(conversations, `${sessionId}${suffix}`)),
      path.join(acpHome, 'brain', sessionId),
    ]
    for (const target of targets) {
      if (isStrictlyInside(acpHome, target)) await rm(target, { recursive: true, force: true }).catch(() => undefined)
    }
  }

  /** Forgets every live session and stops the shared process; sign-in state is kept. */
  async closeSessions(): Promise<void> {
    this.dropAllLiveSessions()
    await this.closeConnection()
  }

  async dispose(): Promise<void> {
    this.disposed = true
    this.cancelLogin()
    this.dropAllLiveSessions()
    this.clearIdleTimer()
    await this.closeConnection()
    this.authListeners.clear()
  }

  private currentProjectId(): string | null {
    if (this.projectId === undefined) this.projectId = readAntigravityProjectId(this.root)
    return this.projectId
  }

  private currentTier(): AntigravityTier | null {
    if (this.tier === undefined) this.tier = readAntigravityAccountTier(this.root)
    return this.tier
  }

  /** Keeps the tier a session setup reported; a runtime that reports none leaves the known one in place. */
  private recordTier(meta: unknown): void {
    const tier = parseAntigravityTier(meta)
    if (!tier || sameAntigravityTier(tier, this.currentTier())) return
    this.tier = tier
    void writeAntigravityAccountTier(this.root, tier).catch(() => undefined)
    this.emitAuthChanged()
  }

  private statusAfterLogin(): ChatSubscriptionAuthStatus {
    if (this.authenticationRequired || !this.currentProjectId()) return { state: 'signed-out', authenticated: false }
    const plan = this.currentTier()?.name
    return { state: 'signed-in', authenticated: true, ...(plan ? { planType: plan } : {}) }
  }

  private startOptions(runtime: AntigravityRuntimeCommand) {
    return {
      command: runtime.command,
      args: runtime.args,
      cwd: this.workDir,
      env: this.processEnv(this.root),
      clientInfo: CLIENT_INFO,
    }
  }

  private async openConnection(): Promise<ConnectionState> {
    if (this.conn) this.discardConnection(this.conn)
    const runtime = await this.resolveRuntime({ agent: ANTIGRAVITY_CHAT_AGENT })
    let client: AcpClient
    let promptCapabilities: AntigravityPromptCapabilities
    try {
      await ensurePrivateDirectory(this.workDir)
      await ensureAntigravityAgentProfiles(this.root)
      const started = await AcpClient.start(this.startOptions(runtime))
      client = started.client
      promptCapabilities = parseAntigravityPromptCapabilities(started.initialize.agentCapabilities?.promptCapabilities)
      this.lastPromptCapabilities = promptCapabilities
    } catch (error) {
      runtime.release()
      throw error
    }
    const subscribers = new Map<string, Set<(update: AcpSessionUpdate) => void>>()
    // Recorded here because the advertisement can arrive before the caller that created the session resumes.
    const commands = new Map<string, readonly string[]>()
    client.onNotification((method, params) => {
      if (method !== 'session/update') return
      const notification = params as AcpSessionNotification | null
      if (!notification?.update) return
      if (notification.update.sessionUpdate === 'available_commands_update') {
        commands.delete(notification.sessionId)
        commands.set(notification.sessionId, commandNames(notification.update))
        if (commands.size > COMMANDS_MEMORY) commands.delete(commands.keys().next().value as string)
      }
      for (const listener of subscribers.get(notification.sessionId) ?? []) listener(notification.update)
    })
    client.setRequestHandler('session/request_permission', async (params) => this.decidePermission(params))
    const generation = ++this.generation
    const handle: ConnectionState['handle'] = {
      client,
      generation,
      promptCapabilities,
      newSession: (params, options) => {
        this.noteSessionOpened(state)
        return client.request<AcpSessionSetupResult>('session/new', params, options)
      },
      resumeSession: (params, options) => {
        this.noteSessionOpened(state)
        return client.request('session/resume', params, options)
      },
      closeSession: async (sessionId) => {
        if (!client.alive) return
        try {
          await client.request('session/close', { sessionId }, { timeoutMs: SESSION_CLOSE_TIMEOUT_MS })
        } catch {
          // Session may already be closed or the process exited.
        } finally {
          state.sessions = Math.max(0, state.sessions - 1)
        }
      },
      subscribe(sessionId, listener) {
        let listeners = subscribers.get(sessionId)
        if (!listeners) {
          listeners = new Set()
          subscribers.set(sessionId, listeners)
        }
        listeners.add(listener)
        return () => {
          listeners.delete(listener)
          if (listeners.size === 0 && subscribers.get(sessionId) === listeners) subscribers.delete(sessionId)
        }
      },
      availableCommands(sessionId, timeoutMs) {
        const known = commands.get(sessionId)
        if (known) return Promise.resolve(known)
        return new Promise((resolve) => {
          let done = false
          const finish = () => {
            if (done) return
            done = true
            clearTimeout(timer)
            unsubscribe()
            resolve(commands.get(sessionId) ?? [])
          }
          const unsubscribe = handle.subscribe(sessionId, (update) => {
            if (update.sessionUpdate === 'available_commands_update') finish()
          })
          const timer = setTimeout(finish, timeoutMs)
          void client.exited.then(finish)
        })
      },
    }
    const state: ConnectionState = {
      client,
      generation,
      runtime,
      subscribers,
      commands,
      handle,
      sessions: 0,
      holds: 0,
      retiring: false,
    }
    this.conn = state
    void client.exited.then(() => {
      if (this.conn === state || this.retired.delete(state)) this.discardConnection(state)
    })
    return state
  }

  /** Detach first so no new request can take a process that is closing. */
  private detachConnection(state: ConnectionState): void {
    if (this.conn === state) this.conn = null
    for (const [conversationId, live] of [...this.liveSessions]) {
      if (live.generation === state.generation) this.dropLiveSession(conversationId)
    }
    // The catalog outlives its process by MODEL_CACHE_MS, so an idle close does not respawn the server for metadata.
    if (this.models?.generation === state.generation) this.models = { ...this.models, at: this.now() }
    const probe = this.probe
    if (probe?.generation === state.generation) {
      this.probe = null
    }
    state.subscribers.clear()
    state.commands.clear()
  }

  private discardConnection(state: ConnectionState): void {
    this.detachConnection(state)
    // A failed client may have started terminating before its process has actually exited.
    void state.client.exited.then(() => state.runtime.release())
  }

  private async closeConnection(): Promise<void> {
    if (this.closing) return this.closing
    this.clearIdleTimer()
    const retired = this.closeRetired()
    const pending = this.connecting
    if (pending) await pending.catch(() => undefined)
    if (this.closing) return this.closing
    const state = this.conn
    if (!state) return retired
    this.detachConnection(state)
    this.closing = Promise.all([state.client.close().catch(() => undefined), retired])
      .then(() => undefined)
      .finally(() => {
        state.runtime.release()
        this.closing = null
      })
    await this.closing
  }

  /** Shutdown, sign-in changes and runtime recycling also end the requests still on replaced processes. */
  private closeRetired(): Promise<void> {
    const retired = [...this.retired]
    this.retired.clear()
    return Promise.all([
      ...this.retiredClosing,
      ...retired.map(async (state) => {
        this.detachConnection(state)
        await state.client.close().catch(() => undefined)
        state.runtime.release()
      }),
    ]).then(() => undefined)
  }

  private dropAllLiveSessions(): void {
    for (const conversationId of [...this.liveSessions.keys()]) this.dropLiveSession(conversationId)
  }

  private scheduleIdleClose(): void {
    if (this.idleTimer || !this.conn || this.uses > 0 || this.liveSessions.size > 0) return
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null
      if (this.uses === 0 && this.liveSessions.size === 0) void this.closeConnection()
    }, this.idleCloseMs)
    this.idleTimer.unref?.()
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer)
    this.idleTimer = null
  }

  private emitAuthChanged(): void {
    for (const listener of [...this.authListeners]) {
      try {
        listener()
      } catch {
        // Listener failures must not break account transitions.
      }
    }
  }
}

const instances = new Map<string, AntigravitySubscriptionManager>()

/** Per-account registry: null/absent `accountId` means the default account. Lazy instances. */
export function getAntigravitySubscriptionManager(accountId: string | null = null): AntigravitySubscriptionManager {
  const key = accountId ?? ''
  let manager = instances.get(key)
  if (!manager) {
    manager = new AntigravitySubscriptionManager({ accountId })
    instances.set(key, manager)
  }
  return manager
}

export function listAntigravitySubscriptionManagers(): AntigravitySubscriptionManager[] {
  return [...instances.values()]
}

/** Closes every idle account process before a repair; false when some account is still running a request. */
export async function releaseAntigravityRuntimes(): Promise<boolean> {
  const results = await Promise.all([...instances.values()].map((manager) => manager.releaseRuntime()))
  return results.every(Boolean)
}

export async function disposeAntigravitySubscriptionManager(accountId: string | null): Promise<void> {
  const key = accountId ?? ''
  const manager = instances.get(key)
  instances.delete(key)
  await manager?.dispose()
}

export async function disposeAllAntigravitySubscriptionManagers(): Promise<void> {
  const managers = [...instances.values()]
  instances.clear()
  await Promise.all(managers.map((manager) => manager.dispose()))
}
