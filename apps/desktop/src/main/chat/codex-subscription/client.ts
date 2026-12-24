import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import readline from 'node:readline'
import { chatDiag } from '../diag-log'
import {
  CODEX_LIVE_SETTINGS_CONFIG,
  CODEX_NATIVE_INTEGRATIONS_OFF,
  CODEX_TURN_CONTROL_PROBE_TIMEOUT_MS,
  redactCodexSecrets,
} from './app-server-contract'
import { CodexProcessTree } from './process-tree'
import { codexTextInput } from './protocol'
import type {
  CodexAccountLoginStartParams,
  CodexAccountLoginStartResponse,
  CodexAccountReadParams,
  CodexAccountReadResponse,
  CodexClientInfo,
  CodexEmptyResponse,
  CodexInitializeCapabilities,
  CodexInitializeResponse,
  CodexNotification,
  CodexRequestId,
  CodexRpcErrorBody,
  CodexServerRequest,
  CodexThreadResumeParams,
  CodexThreadResumeResponse,
  CodexThreadDeleteParams,
  CodexThreadDeleteResponse,
  CodexThreadStartParams,
  CodexThreadStartResponse,
  CodexTurnInterruptParams,
  CodexTurnSteerParams,
  CodexTurnSteerResponse,
  CodexTurnSettingsUpdateParams,
  CodexTurnSettingsUpdateResponse,
  CodexTurnStartParams,
  CodexTurnStartResponse,
} from './protocol'

export type CodexAppServerState = 'starting' | 'initializing' | 'ready' | 'closing' | 'closed' | 'failed'

export interface CodexAppServerConnectOptions {
  binaryPath: string
  /** Defaults to `["app-server"]`. An override is useful for a platform-specific launcher. */
  binaryArgs?: readonly string[]
  clientInfo: CodexClientInfo
  capabilities?: CodexInitializeCapabilities | null
  cwd?: string
  env?: Readonly<NodeJS.ProcessEnv>
  /** Variables removed from the inherited environment, compared case-insensitively for Windows. */
  unsetEnv?: readonly string[]
  /** Prefixes removed from the inherited environment. Explicit `env` is applied afterward and always wins. */
  unsetEnvPrefixes?: readonly string[]
  signal?: AbortSignal
  /** Probe the long-lived server in an app-owned directory, independently of login and model listing. */
  turnControlProbe?: TurnControlProbeOptions
  defaultRequestTimeoutMs?: number
  stderrBufferLimit?: number
  serverRequestHandler?: CodexServerRequestHandler
}

export interface CodexRequestOptions {
  signal?: AbortSignal
  timeoutMs?: number
}

export interface CodexCloseOptions {
  gracePeriodMs?: number
}

export interface CodexProcessExit {
  code: number | null
  signal: NodeJS.Signals | null
}

export type CodexServerRequestHandler = (request: CodexServerRequest, signal: AbortSignal) => unknown | Promise<unknown>

type NotificationListener = (notification: CodexNotification) => void
type StderrListener = (chunk: string) => void
type ProtocolErrorListener = (error: CodexAppServerProtocolError) => void

interface PendingRequest {
  method: string
  resolve: (result: unknown) => void
  reject: (error: Error) => void
  cleanup: () => void
}

interface RpcResponse {
  id: CodexRequestId
  result?: unknown
  error?: CodexRpcErrorBody
}

interface RpcRequest {
  id: CodexRequestId
  method: string
  params?: unknown
}

interface RpcNotification {
  method: string
  params?: unknown
}

const hasOwn = (value: object, key: PropertyKey): boolean => Object.hasOwn(value, key)

function asError(value: unknown, fallback: string): Error {
  if (value instanceof Error) return value
  if (typeof value === 'string' && value) return new Error(value)
  return new Error(fallback)
}

export class CodexAppServerRpcError extends Error {
  readonly name = 'CodexAppServerRpcError'

  constructor(
    message: string,
    readonly code: number,
    readonly method: string,
    readonly requestId: CodexRequestId,
    readonly data?: unknown
  ) {
    super(message)
  }
}

export class CodexAppServerProcessError extends Error {
  readonly name = 'CodexAppServerProcessError'

  constructor(
    message: string,
    readonly exit: CodexProcessExit | null,
    readonly stderr: string,
    options?: ErrorOptions
  ) {
    super(message, options)
  }
}

export class CodexAppServerProtocolError extends Error {
  readonly name = 'CodexAppServerProtocolError'

  constructor(
    message: string,
    readonly line?: string,
    options?: ErrorOptions
  ) {
    super(message, options)
  }
}

export class CodexAppServerTimeoutError extends Error {
  readonly name = 'CodexAppServerTimeoutError'

  constructor(
    readonly method: string,
    readonly timeoutMs: number
  ) {
    super(`Codex app-server request "${method}" timed out after ${timeoutMs}ms`)
  }
}

export class CodexAppServerAbortError extends Error {
  readonly name = 'AbortError'

  constructor(message = 'Codex app-server operation was aborted', options?: ErrorOptions) {
    super(message, options)
  }
}

export class CodexAppServerClosedError extends Error {
  readonly name = 'CodexAppServerClosedError'

  constructor(message = 'Codex app-server client is closed') {
    super(message)
  }
}

export class CodexAppServerClient {
  private readonly child: ChildProcessWithoutNullStreams
  private readonly processTree: CodexProcessTree
  private closePromise: Promise<void> | undefined
  private readonly lines: readline.Interface
  private readonly pending = new Map<CodexRequestId, PendingRequest>()
  private readonly notificationListeners = new Set<NotificationListener>()
  private readonly stderrListeners = new Set<StderrListener>()
  private readonly protocolErrorListeners = new Set<ProtocolErrorListener>()
  private readonly serverRequestAbort = new AbortController()
  private readonly defaultRequestTimeoutMs: number
  private readonly stderrBufferLimit: number
  readonly startedAt = Date.now()
  private readonly spawned: Promise<void>
  private readonly exited: Promise<CodexProcessExit>
  private resolveExited!: (exit: CodexProcessExit) => void
  private outerAbortCleanup: (() => void) | undefined
  private requestId = 0
  private _threadsStarted = 0
  private stderrTail = ''
  private didExit = false
  private terminalError: Error | null = null
  private readonly turnControlProbe?: TurnControlProbeOptions
  private pendingProbe?: Promise<void>
  private probeAttempts = 0
  private readonly turnControlCache: CodexTurnControlCacheEntry
  private _initializeResult: CodexInitializeResponse | null = null
  private serverRequestHandler: CodexServerRequestHandler | undefined
  private _state: CodexAppServerState = 'starting'
  private activeServerRequests = 0
  private retainedCount = 0

  private constructor(options: CodexAppServerConnectOptions) {
    this.turnControlProbe = options.turnControlProbe
    this.turnControlCache = options.turnControlProbe?.cache ?? {}
    this.defaultRequestTimeoutMs = options.defaultRequestTimeoutMs ?? 30_000
    this.stderrBufferLimit = options.stderrBufferLimit ?? 16_384
    this.serverRequestHandler = options.serverRequestHandler
    const childEnv = { ...process.env }
    const unset = new Set((options.unsetEnv ?? []).map((name) => name.toUpperCase()))
    const unsetPrefixes = (options.unsetEnvPrefixes ?? []).map((prefix) => prefix.toUpperCase())
    for (const name of Object.keys(childEnv)) {
      const normalized = name.toUpperCase()
      if (unset.has(normalized) || unsetPrefixes.some((prefix) => normalized.startsWith(prefix))) {
        delete childEnv[name]
      }
    }
    Object.assign(childEnv, options.env)
    this.child = spawn(options.binaryPath, [...(options.binaryArgs ?? ['app-server'])], {
      cwd: options.cwd,
      env: childEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      detached: process.platform !== 'win32',
    })

    this.processTree = new CodexProcessTree(this.child)

    this.exited = new Promise((resolve) => {
      this.resolveExited = resolve
    })

    let spawnSettled = false
    this.spawned = new Promise((resolve, reject) => {
      this.child.once('spawn', () => {
        spawnSettled = true
        resolve()
      })
      this.child.once('error', (cause) => {
        const error = new CodexAppServerProcessError(
          `Failed to start Codex app-server: ${cause.message}`,
          null,
          this.stderrTail,
          { cause }
        )
        if (!spawnSettled) {
          spawnSettled = true
          reject(error)
        }
        this.fail(error)
      })
    })

    this.lines = readline.createInterface({ input: this.child.stdout, crlfDelay: Number.POSITIVE_INFINITY })
    this.lines.on('line', (line) => this.handleLine(line))
    this.child.stderr.setEncoding('utf8')
    this.child.stderr.on('data', (chunk: string) => this.handleStderr(chunk))
    this.child.stdin.on('error', (cause) => {
      if (this._state === 'closing' || this._state === 'closed') return
      this.fail(
        new CodexAppServerProcessError(
          `Lost the Codex app-server stdin stream: ${cause.message}`,
          null,
          this.stderrTail,
          { cause }
        )
      )
    })
    this.child.once('close', (code, signal) => this.handleProcessClose({ code, signal }))

    if (options.signal) {
      const onAbort = (): void => this.abort(options.signal?.reason)
      options.signal.addEventListener('abort', onAbort, { once: true })
      this.outerAbortCleanup = () => options.signal?.removeEventListener('abort', onAbort)
    }
  }

  static async connect(options: CodexAppServerConnectOptions): Promise<CodexAppServerClient> {
    if (options.signal?.aborted) throw CodexAppServerClient.abortError(options.signal.reason)

    const client = new CodexAppServerClient(options)
    try {
      await client.spawned
      client._state = 'initializing'
      const params = {
        clientInfo: options.clientInfo,
        ...(options.capabilities !== undefined ? { capabilities: options.capabilities } : {}),
      }
      const result = await client.sendRequest<CodexInitializeResponse>('initialize', params, {
        signal: options.signal,
      })
      client._initializeResult = result
      await client.writeMessage({ method: 'initialized', params: {} })
      client._state = 'ready'
      return client
    } catch (error) {
      client.abort(error)
      await client.close({ gracePeriodMs: 100 })
      throw error
    }
  }

  get state(): CodexAppServerState {
    return this._state
  }

  /** One attempt per admission, shared across callers. Retry only while evidence is incomplete. */
  ensureTurnControls(): Promise<void> {
    if (this.pendingProbe) return this.pendingProbe
    const previous = this.turnControlCapabilities
    if (
      !this.turnControlProbe ||
      this.state !== 'ready' ||
      this.probeAttempts >= MAX_TURN_CONTROL_PROBES ||
      (previous?.turnSteer !== undefined && previous.turnSettingsUpdate !== undefined)
    ) {
      return Promise.resolve()
    }

    const { version } = this.turnControlProbe
    const signal = AbortSignal.timeout(CODEX_TURN_CONTROL_PROBE_TIMEOUT_MS)
    this.probeAttempts++
    this.pendingProbe = probeCodexTurnControls(this, this.turnControlProbe, { signal })
      .then((result) => {
        // A reconnect may overlap shutdown of the previous connection. Only add decisive evidence.
        const { settled } = this.turnControlCache
        this.turnControlCache.settled = {
          turnSteer: settled?.turnSteer ?? result.turnSteer,
          turnSettingsUpdate: settled?.turnSettingsUpdate ?? result.turnSettingsUpdate,
        }
      })
      .catch(() => {
        // A failed thread/start is not evidence about either RPC. The probe already logged the failure.
      })
      .finally(() => {
        this.pendingProbe = undefined
        if (this.probeAttempts < MAX_TURN_CONTROL_PROBES) return
        const controls = this.turnControlCapabilities
        const unavailable = (['turnSteer', 'turnSettingsUpdate'] as const).filter((key) => controls?.[key] === undefined)
        if (!unavailable.length) return
        // Stop attempts on this connection. Unknown stays disabled by the adapter without inventing a rejection.
        chatDiag({ kind: 'codex-subscription-turn-controls-probe-limit', runtimeVersion: version, unavailable })
      })
    return this.pendingProbe
  }

  get turnControlCapabilities(): CodexTurnControlCapabilities | undefined {
    return this.turnControlCache.settled
  }

  get initializeResult(): CodexInitializeResponse {
    if (!this._initializeResult) throw new CodexAppServerClosedError('Codex app-server did not finish initialization')
    return this._initializeResult
  }

  get stderr(): string {
    return this.stderrTail
  }

  get failure(): Error | null {
    return this.terminalError
  }

  get pid(): number | null {
    return this.child.pid ?? null
  }

  /** Total threads started or resumed over this app-server connection (used for idle recycling). */
  get threadsStarted(): number {
    return this._threadsStarted
  }

  /** Whether this client is establishing a connection, running a turn/RPC, or serving a server request. */
  get isBusy(): boolean {
    return (
      this._state === 'starting' ||
      this._state === 'initializing' ||
      this.pending.size > 0 ||
      this.activeServerRequests > 0 ||
      this.retainedCount > 0
    )
  }

  get notificationListenerCount(): number {
    return this.notificationListeners.size
  }

  /** Marks the client as held by an active turn so background connection recycling skips it until released. */
  retain(): () => void {
    this.retainedCount += 1
    let released = false
    return () => {
      if (released) return
      released = true
      this.retainedCount = Math.max(0, this.retainedCount - 1)
    }
  }

  onNotification(listener: NotificationListener): () => void {
    this.notificationListeners.add(listener)
    return () => this.notificationListeners.delete(listener)
  }

  onStderr(listener: StderrListener): () => void {
    this.stderrListeners.add(listener)
    return () => this.stderrListeners.delete(listener)
  }

  onProtocolError(listener: ProtocolErrorListener): () => void {
    this.protocolErrorListeners.add(listener)
    return () => this.protocolErrorListeners.delete(listener)
  }

  setServerRequestHandler(handler: CodexServerRequestHandler | undefined): void {
    this.serverRequestHandler = handler
  }

  request<TResult>(method: string, params?: unknown, options: CodexRequestOptions = {}): Promise<TResult> {
    if (this._state !== 'ready') {
      return Promise.reject(this.terminalError ?? new CodexAppServerClosedError(`Client is not ready (${this._state})`))
    }
    return this.sendRequest<TResult>(method, params, options)
  }

  readAccount(params: CodexAccountReadParams = {}, options?: CodexRequestOptions): Promise<CodexAccountReadResponse> {
    return this.request('account/read', params, options)
  }

  startAccountLogin(
    params: CodexAccountLoginStartParams,
    options?: CodexRequestOptions
  ): Promise<CodexAccountLoginStartResponse> {
    return this.request('account/login/start', params, options)
  }

  cancelAccountLogin(params: { loginId: string }, options?: CodexRequestOptions): Promise<CodexEmptyResponse> {
    return this.request('account/login/cancel', params, options)
  }

  logoutAccount(options?: CodexRequestOptions): Promise<CodexEmptyResponse> {
    return this.request('account/logout', undefined, options)
  }

  startThread(params: CodexThreadStartParams = {}, options?: CodexRequestOptions): Promise<CodexThreadStartResponse> {
    this._threadsStarted += 1
    return this.request('thread/start', params, options)
  }

  resumeThread(params: CodexThreadResumeParams, options?: CodexRequestOptions): Promise<CodexThreadResumeResponse> {
    this._threadsStarted += 1
    return this.request('thread/resume', params, options)
  }

  deleteThread(params: CodexThreadDeleteParams, options?: CodexRequestOptions): Promise<CodexThreadDeleteResponse> {
    return this.request('thread/delete', params, options)
  }

  unsubscribeThread(
    params: { threadId: string },
    options?: CodexRequestOptions
  ): Promise<{ status: string }> {
    return this.request('thread/unsubscribe', params, options)
  }

  listLoadedThreads(
    params: { cursor?: string | null; limit?: number | null } = {},
    options?: CodexRequestOptions
  ): Promise<{ data: string[]; nextCursor: string | null }> {
    return this.request('thread/loaded/list', params, options)
  }

  startTurn(params: CodexTurnStartParams, options?: CodexRequestOptions): Promise<CodexTurnStartResponse> {
    return this.request('turn/start', params, options)
  }

  interruptTurn(params: CodexTurnInterruptParams, options?: CodexRequestOptions): Promise<CodexEmptyResponse> {
    return this.request('turn/interrupt', params, options)
  }

  steerTurn(params: CodexTurnSteerParams, options?: CodexRequestOptions): Promise<CodexTurnSteerResponse> {
    return this.request('turn/steer', params, options)
  }

  updateTurnSettings(
    params: CodexTurnSettingsUpdateParams,
    options?: CodexRequestOptions
  ): Promise<CodexTurnSettingsUpdateResponse> {
    return this.request('turn/settings/update', params, options)
  }

  waitForExit(): Promise<CodexProcessExit> {
    return this.exited
  }

  abort(reason?: unknown): void {
    if (this._state === 'closed' || this._state === 'closing') return
    const error = CodexAppServerClient.abortError(reason)
    this.beginShutdown(error)
    void this.close({ gracePeriodMs: 0 }).catch((cause: unknown) => {
      this.fail(asError(cause, 'Failed to stop Codex process tree'))
    })
  }

  close(options: CodexCloseOptions = {}): Promise<void> {
    this.closePromise ??= this.closeProcessTree(options)
    return this.closePromise
  }

  private async closeProcessTree(options: CodexCloseOptions): Promise<void> {
    if (this._state !== 'closing') this.beginShutdown(new CodexAppServerClosedError())
    const requestedGrace = options.gracePeriodMs ?? 1_000
    const gracePeriodMs = Number.isFinite(requestedGrace) ? Math.max(0, requestedGrace) : 1_000
    await this.processTree.stop(gracePeriodMs)
    await this.waitForExitWithin(Math.max(100, gracePeriodMs))
    this._state = 'closed'
  }

  private static abortError(reason: unknown): CodexAppServerAbortError {
    if (reason instanceof CodexAppServerAbortError) return reason
    const cause = reason instanceof Error ? reason : undefined
    return new CodexAppServerAbortError(cause?.message ?? 'Codex app-server operation was aborted', { cause })
  }

  private sendRequest<TResult>(method: string, params: unknown, options: CodexRequestOptions): Promise<TResult> {
    if (options.signal?.aborted) return Promise.reject(CodexAppServerClient.abortError(options.signal.reason))
    if (this._state === 'closing' || this._state === 'closed' || this._state === 'failed') {
      return Promise.reject(this.terminalError ?? new CodexAppServerClosedError())
    }

    const id = this.requestId++
    const message = {
      method,
      id,
      ...(params !== undefined ? { params } : {}),
    }
    let serialized: string
    try {
      serialized = `${JSON.stringify(message)}\n`
    } catch (cause) {
      return Promise.reject(asError(cause, `Could not serialize Codex app-server request "${method}"`))
    }

    return new Promise<TResult>((resolve, reject) => {
      let timer: NodeJS.Timeout | undefined
      const onAbort = (): void => {
        const pending = this.pending.get(id)
        if (!pending) return
        this.pending.delete(id)
        pending.cleanup()
        reject(CodexAppServerClient.abortError(options.signal?.reason))
      }
      const timeoutMs = options.timeoutMs ?? this.defaultRequestTimeoutMs
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          const pending = this.pending.get(id)
          if (!pending) return
          this.pending.delete(id)
          pending.cleanup()
          chatDiag({
            kind: 'codex-app-server-rpc-timeout',
            method,
            timeoutMs,
            pid: this.pid,
            uptimeMs: Math.max(0, Date.now() - this.startedAt),
            pendingCount: this.pending.size,
            threadsStarted: this._threadsStarted,
          })
          reject(new CodexAppServerTimeoutError(method, timeoutMs))
        }, timeoutMs)
        timer.unref()
      }
      options.signal?.addEventListener('abort', onAbort, { once: true })

      const cleanup = (): void => {
        if (timer) clearTimeout(timer)
        options.signal?.removeEventListener('abort', onAbort)
      }
      this.pending.set(id, {
        method,
        resolve: (result) => resolve(result as TResult),
        reject,
        cleanup,
      })

      const onWrite = (cause?: Error | null): void => {
        if (!cause) return
        const error = new CodexAppServerProcessError(
          `Failed to write Codex app-server request "${method}": ${cause.message}`,
          null,
          this.stderrTail,
          { cause }
        )
        this.fail(error)
      }
      try {
        this.child.stdin.write(serialized, onWrite)
      } catch (cause) {
        onWrite(asError(cause, `Failed to write Codex app-server request "${method}"`))
      }
    })
  }

  private writeMessage(message: unknown): Promise<void> {
    if (this._state === 'closing' || this._state === 'closed' || this._state === 'failed') {
      return Promise.reject(this.terminalError ?? new CodexAppServerClosedError())
    }

    let serialized: string
    try {
      serialized = `${JSON.stringify(message)}\n`
    } catch (cause) {
      return Promise.reject(asError(cause, 'Could not serialize Codex app-server message'))
    }

    return new Promise((resolve, reject) => {
      const onWrite = (cause?: Error | null): void => {
        if (!cause) {
          resolve()
          return
        }
        const error = new CodexAppServerProcessError(
          `Failed to write to Codex app-server: ${cause.message}`,
          null,
          this.stderrTail,
          { cause }
        )
        reject(error)
        this.fail(error)
      }
      try {
        this.child.stdin.write(serialized, onWrite)
      } catch (cause) {
        onWrite(asError(cause, 'Failed to write to Codex app-server'))
      }
    })
  }

  private handleLine(line: string): void {
    if (!line.trim()) return

    let value: unknown
    try {
      value = JSON.parse(line)
    } catch (cause) {
      this.reportProtocolError(
        new CodexAppServerProtocolError('Codex app-server emitted invalid JSON', line, { cause })
      )
      return
    }

    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      this.reportProtocolError(new CodexAppServerProtocolError('Codex app-server emitted a non-object message', line))
      return
    }

    const message = value as Record<string, unknown>
    const hasId = hasOwn(message, 'id') && (typeof message.id === 'string' || typeof message.id === 'number')
    const hasMethod = typeof message.method === 'string'

    if (hasMethod && hasId) {
      void this.handleServerRequest(message as unknown as RpcRequest)
      return
    }
    if (hasMethod) {
      this.handleNotification(message as unknown as RpcNotification)
      return
    }
    if (hasId) {
      this.handleResponse(message as unknown as RpcResponse, line)
      return
    }

    this.reportProtocolError(new CodexAppServerProtocolError('Codex app-server emitted an unknown message shape', line))
  }

  private handleResponse(message: RpcResponse, line: string): void {
    const pending = this.pending.get(message.id)
    if (!pending) {
      this.reportProtocolError(
        new CodexAppServerProtocolError(`Codex app-server responded with unknown id ${String(message.id)}`, line)
      )
      return
    }

    this.pending.delete(message.id)
    pending.cleanup()
    if (hasOwn(message, 'error')) {
      if (
        !message.error ||
        typeof message.error !== 'object' ||
        typeof message.error.code !== 'number' ||
        typeof message.error.message !== 'string'
      ) {
        pending.reject(new CodexAppServerProtocolError('Codex app-server response has an invalid error body', line))
        return
      }
      pending.reject(
        new CodexAppServerRpcError(
          message.error.message,
          message.error.code,
          pending.method,
          message.id,
          message.error.data
        )
      )
      return
    }
    if (!hasOwn(message, 'result')) {
      pending.reject(new CodexAppServerProtocolError('Codex app-server response has neither result nor error', line))
      return
    }
    pending.resolve(message.result)
  }

  private handleNotification(message: RpcNotification): void {
    const notification: CodexNotification = {
      method: message.method,
      params: message.params,
    }
    for (const listener of this.notificationListeners) {
      try {
        listener(notification)
      } catch (cause) {
        this.reportProtocolError(
          new CodexAppServerProtocolError(`Notification listener failed for "${message.method}"`, undefined, {
            cause,
          })
        )
      }
    }
  }

  private async handleServerRequest(message: RpcRequest): Promise<void> {
    const request: CodexServerRequest = {
      id: message.id,
      method: message.method,
      params: message.params,
    }
    const handler = this.serverRequestHandler
    if (!handler) {
      await this.replyToServerRequest(message.id, {
        error: { code: -32601, message: `No handler registered for ${message.method}` },
      })
      return
    }

    this.activeServerRequests += 1
    try {
      const result = await handler(request, this.serverRequestAbort.signal)
      await this.replyToServerRequest(message.id, { result: result === undefined ? null : result })
    } catch (cause) {
      const error = asError(cause, `Server request handler failed for ${message.method}`)
      await this.replyToServerRequest(message.id, {
        error: { code: -32603, message: error.message },
      })
    } finally {
      this.activeServerRequests = Math.max(0, this.activeServerRequests - 1)
    }
  }

  private async replyToServerRequest(
    id: CodexRequestId,
    response: { result: unknown } | { error: CodexRpcErrorBody }
  ): Promise<void> {
    if (this._state === 'closing' || this._state === 'closed' || this._state === 'failed') return
    try {
      await this.writeMessage({ id, ...response })
    } catch {
      // writeMessage already promotes transport failures to the client lifecycle.
    }
  }

  private handleStderr(chunk: string): void {
    this.stderrTail = `${this.stderrTail}${chunk}`.slice(-this.stderrBufferLimit)
    for (const listener of this.stderrListeners) {
      try {
        listener(chunk)
      } catch {
        // Diagnostic listeners must not affect the transport.
      }
    }
  }

  private handleProcessClose(exit: CodexProcessExit): void {
    if (this.didExit) return
    this.didExit = true
    this.lines.close()
    this.outerAbortCleanup?.()
    this.outerAbortCleanup = undefined

    if (this._state !== 'closing' && this._state !== 'failed') {
      this.fail(
        new CodexAppServerProcessError(
          `Codex app-server exited unexpectedly (code=${String(exit.code)}, signal=${String(exit.signal)})`,
          exit,
          this.stderrTail
        )
      )
    }
    if (this._state === 'closing') this._state = 'closed'
    this.resolveExited(exit)
  }

  private reportProtocolError(error: CodexAppServerProtocolError): void {
    for (const listener of this.protocolErrorListeners) {
      try {
        listener(error)
      } catch {
        // Protocol diagnostics are observational only.
      }
    }
  }

  private fail(error: Error): void {
    if (this._state === 'closed' || this._state === 'failed') return
    this.terminalError = error
    this._state = 'failed'
    this.serverRequestAbort.abort(error)
    this.rejectPending(error)
    this.outerAbortCleanup?.()
    this.outerAbortCleanup = undefined
  }

  private beginShutdown(error: Error): void {
    this.terminalError ??= error
    this._state = 'closing'
    this.serverRequestAbort.abort(error)
    this.rejectPending(error)
    this.outerAbortCleanup?.()
    this.outerAbortCleanup = undefined
  }

  private rejectPending(error: Error): void {
    for (const [id, pending] of this.pending) {
      this.pending.delete(id)
      pending.cleanup()
      pending.reject(error)
    }
  }

  private async waitForExitWithin(timeoutMs: number): Promise<boolean> {
    if (this.didExit) return true
    if (timeoutMs === 0) return false

    let timer: NodeJS.Timeout | undefined
    const timedOut = new Promise<false>((resolve) => {
      timer = setTimeout(() => resolve(false), timeoutMs)
      timer.unref()
    })
    const exited = this.exited.then(() => true as const)
    const result = await Promise.race([exited, timedOut])
    if (timer) clearTimeout(timer)
    return result
  }
}

const MAX_TURN_CONTROL_PROBES = 3

export interface CodexTurnControlCacheEntry {
  settled?: CodexTurnControlCapabilities
}

interface TurnControlProbeOptions {
  cwd: string
  version?: string | null
  cache?: CodexTurnControlCacheEntry
}

/** Undefined means indeterminate, and is never evidence of support or rejection. */
export interface CodexTurnControlCapabilities {
  readonly turnSteer?: boolean
  readonly turnSettingsUpdate?: boolean
}

interface ControlEvidence {
  outcome: 'supported' | 'rejected' | 'indeterminate'
  code?: number | string
  message?: string
}

// Codex uses -32600 for both Serde failures and ordinary idle-turn errors.
function probeRejected(error: CodexAppServerRpcError): boolean {
  if (error.code === -32601) return true
  const schemaError = /\b(?:unknown (?:field|variant)|missing field|invalid type)\b/i
  // Only the named gates count. "This feature requires an active turn" reached the handler.
  const missingGate =
    /\b(?:requires?|missing|unsupported|unknown|disabled|gated by)\s+(?:the )?(?:(?:capability|feature)[: ]+)?[`'"]?(?:experimentalApi|step_model_switching)\b/i
  const disabledGate =
    /\b(?:experimentalApi|step_model_switching)\b[`'"]?(?: (?:capability|feature))?(?: is)? (?:required|disabled|missing|not enabled|not supported|must be enabled)\b/i
  return schemaError.test(error.message) || missingGate.test(error.message) || disabledGate.test(error.message)
}

function probeFailure(error: unknown, threadId?: string): ControlEvidence {
  if (!(error instanceof CodexAppServerRpcError)) {
    // Process and transport errors can contain paths, stderr or credentials.
    const timeout =
      error instanceof CodexAppServerTimeoutError ||
      (error instanceof CodexAppServerAbortError && error.cause instanceof Error && error.cause.name === 'TimeoutError')
    return {
      outcome: 'indeterminate',
      code: timeout ? 'timeout' : 'transport',
      message: timeout ? 'Timed out' : 'Probe interrupted',
    }
  }
  const message = threadId ? error.message.replaceAll(threadId, '[thread]') : error.message
  const rejected = probeRejected(error)
  // A non-schema idle rejection from turn/steer is evidence that the handler ran.
  const draining =
    typeof error.data === 'object' &&
    error.data !== null &&
    'reason' in error.data &&
    error.data.reason === 'serverShuttingDown'
  const handled = error.method === 'turn/steer' && error.code === -32600 && !draining
  return {
    outcome: rejected ? 'rejected' : handled ? 'supported' : 'indeterminate',
    code: error.code,
    message: redactCodexSecrets(message).replace(/\s+/g, ' ').slice(0, 160),
  }
}

function capability(outcome: ControlEvidence['outcome']): boolean | undefined {
  return outcome === 'indeterminate' ? undefined : outcome === 'supported'
}

async function probeSteer(
  client: CodexAppServerClient,
  threadId: string,
  options: CodexRequestOptions
): Promise<ControlEvidence> {
  try {
    await client.steerTurn(
      { threadId, expectedTurnId: 'probe', clientUserMessageId: 'probe', input: [codexTextInput('probe')] },
      options
    )
    return { outcome: 'indeterminate' }
  } catch (error) {
    return probeFailure(error, threadId)
  }
}

async function probeSettings(
  client: CodexAppServerClient,
  threadId: string,
  options: CodexRequestOptions
): Promise<ControlEvidence> {
  try {
    const result = await client.updateTurnSettings({ threadId, turnId: 'probe', effort: 'high' }, options)
    if (result?.status === 'targetUnavailable') return { outcome: 'supported' }
    const message = result?.status === 'applied' ? 'Applied on an idle thread' : 'Invalid settings response'
    return { outcome: 'indeterminate', message }
  } catch (error) {
    return probeFailure(error, threadId)
  }
}

/** Only probe a fresh ephemeral thread. Log once, without the thread id or request body. */
export async function probeCodexTurnControls(
  client: CodexAppServerClient,
  { cwd, version }: TurnControlProbeOptions,
  options: CodexRequestOptions,
  dynamicTools?: readonly unknown[]
): Promise<CodexTurnControlCapabilities> {
  const startedAt = performance.now()
  const known = client.turnControlCapabilities ?? {}
  const params = {
    cwd,
    ephemeral: true,
    environments: [],
    sandbox: 'read-only' as const,
    config: CODEX_NATIVE_INTEGRATIONS_OFF,
    ...(dynamicTools ? { dynamicTools } : {}),
  }
  const startProbeThread = async (withSettings: boolean): Promise<string> => {
    const started = await client.startThread(
      withSettings ? { ...params, config: { ...params.config, ...CODEX_LIVE_SETTINGS_CONFIG } } : params,
      options
    )
    if (typeof started?.thread?.id !== 'string' || !started.thread.id.trim()) {
      throw new CodexAppServerProtocolError('thread/start did not return a thread id')
    }
    return started.thread.id
  }
  let threadId: string | undefined
  let overrideStartErrorCode: ControlEvidence['code']
  let threadStartErrorCode: ControlEvidence['code']
  let turnSteer: ControlEvidence | undefined
  let turnSettingsUpdate: ControlEvidence | undefined
  try {
    let checkSettings = known.turnSettingsUpdate === undefined
    try {
      threadId = await startProbeThread(checkSettings)
    } catch (error) {
      if (!checkSettings) throw error
      checkSettings = false
      const failure = probeFailure(error)
      overrideStartErrorCode = failure.code
      if (
        error instanceof CodexAppServerRpcError &&
        failure.outcome === 'rejected' &&
        /\b(?:step_model_switching|config_tools)\b/i.test(error.message)
      ) {
        turnSettingsUpdate = { outcome: 'rejected', code: error.code }
      }
      // An optional feature must never block the steer probe or bypass dynamic tool validation.
      threadId = await startProbeThread(false)
    }
    const [steer, settings] = await Promise.all([
      known.turnSteer === undefined ? probeSteer(client, threadId, options) : undefined,
      checkSettings ? probeSettings(client, threadId, options) : undefined,
    ])
    turnSteer = steer
    turnSettingsUpdate ??= settings
    return {
      turnSteer: turnSteer ? capability(turnSteer.outcome) : known.turnSteer,
      turnSettingsUpdate: turnSettingsUpdate ? capability(turnSettingsUpdate.outcome) : known.turnSettingsUpdate,
    }
  } catch (error) {
    threadStartErrorCode = probeFailure(error).code
    throw error
  } finally {
    if (threadId) {
      // Even after a timeout, release the ephemeral subscription without extending the turn's wait.
      if (options.signal?.aborted) {
        void client.request('thread/unsubscribe', { threadId }, { timeoutMs: 1_000 }).catch(() => undefined)
      } else {
        await client.request('thread/unsubscribe', { threadId }, options).catch(() => undefined)
      }
    }
    chatDiag({
      kind: 'codex-subscription-turn-controls-probe',
      runtimeVersion: version,
      overrideStartErrorCode,
      threadStartErrorCode,
      turnSteer: turnSteer ?? (known.turnSteer === undefined ? { outcome: 'notProbed' } : undefined),
      turnSettingsUpdate:
        turnSettingsUpdate ?? (known.turnSettingsUpdate === undefined ? { outcome: 'notProbed' } : undefined),
      durationMs: Math.round(performance.now() - startedAt),
    })
  }
}
