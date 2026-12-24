import { mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { setImmediate as waitImmediate } from 'node:timers/promises'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  CodexAppServerClient,
  CodexAppServerProcessError,
  CodexAppServerRpcError,
  CodexAppServerTimeoutError,
  CodexRuntimeNotFoundError,
  CodexSubscriptionManager,
  type CodexAppServerConnectOptions,
  type CodexNotification,
  type CodexRuntimeResolution,
} from '../../src/main/chat/codex-subscription'
import { chatDiag } from '../../src/main/chat/diag-log'

vi.mock('../../src/main/chat/diag-log', () => ({ chatDiag: vi.fn() }))

const fixtureSource = String.raw`
import readline from 'node:readline'

const lines = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
let initialized = false
let accountReadCount = 0
let rateLimitsReadCount = 0
let loggedIn = true
let modelRound = 0
const deletedThreadIds = []

const send = (message) => process.stdout.write(JSON.stringify(message) + '\n')
const success = (id, result) => send({ id, result })

lines.on('line', (line) => {
  const message = JSON.parse(line)
  if (message.method === 'initialize') {
    success(message.id, {
      userAgent: 'codex-manager-fixture/1.0',
      codexHome: process.env.CODEX_HOME,
      platformFamily: 'unix',
      platformOs: 'linux',
    })
    return
  }
  if (message.method === 'initialized') {
    initialized = true
    return
  }
  if (!initialized) {
    send({ id: message.id, error: { code: -32002, message: 'Not initialized' } })
    return
  }

  switch (message.method) {
    case 'account/read': {
      accountReadCount += 1
      success(message.id, {
        account: loggedIn
          ? {
              type: 'chatgpt',
              email:
                (message.params.refreshToken ? 'refresh-' : 'cached-') + accountReadCount + '@example.com',
              planType: 'pro',
              accessToken: 'fixture-secret-must-not-leak',
            }
          : null,
        requiresOpenaiAuth: true,
        receivedRefreshToken: message.params.refreshToken,
      })
      break
    }
    case 'account/login/start':
      success(message.id, {
        type: 'chatgpt',
        loginId: 'login-' + process.pid,
        authUrl: 'https://chatgpt.com/login?code=oauth-private-value',
      })
      setTimeout(() => {
        loggedIn = true
        send({
          method: 'account/login/completed',
          params: { loginId: 'login-' + process.pid, success: true, error: null },
        })
        send({ method: 'account/updated', params: { authMode: 'chatgpt', planType: 'pro' } })
      }, 15)
      break
    case 'account/logout':
      loggedIn = false
      success(message.id, {})
      send({ method: 'account/updated', params: { authMode: null, planType: null } })
      break
    case 'account/rateLimits/read': {
      rateLimitsReadCount += 1
      success(message.id, {
        rateLimits: {
          primary: {
            usedPercent: 42,
            windowDurationMins: 60,
            resetsAt: 1_700_000_000,
          },
          secondary: {
            usedPercent: 10,
            resetsAt: 1_700_003_600,
          },
          rateLimitReachedType: null,
          readCount: rateLimitsReadCount,
        },
        rateLimitsByLimitId: {
          codex: {
            primary: { usedPercent: 100, resetsAt: 1_700_000_100 },
          },
        },
      })
      break
    }
    case 'test/emitRateLimitsUpdated':
      send({
        method: 'account/rateLimits/updated',
        params: message.params ?? { rateLimits: { primary: { usedPercent: 99 } } },
      })
      success(message.id, {})
      break
    case 'test/emitAccountUpdated':
      send({
        method: 'account/updated',
        params: message.params ?? { authMode: null, planType: null },
      })
      success(message.id, {})
      break
    case 'thread/start':
      if (!message.params.ephemeral || message.params.config?.['features.apps'] !== false) {
        send({ id: message.id, error: { code: -32600, message: 'Missing probe config' } })
      } else {
        success(message.id, { thread: { id: 'probe-thread' } })
      }
      break
    case 'turn/settings/update':
      success(message.id, { status: 'targetUnavailable' })
      break
    case 'turn/steer':
      send({ id: message.id, error: { code: -32600, message: 'no active turn to steer' } })
      break
    case 'thread/unsubscribe':
      success(message.id, { status: 'unsubscribed' })
      break
    case 'thread/delete':
      deletedThreadIds.push(message.params.threadId)
      success(message.id, {})
      break
    case 'model/list':
      if (!message.params.cursor) {
        modelRound += 1
        success(message.id, {
          data: [
            {
              id: 'model-priority',
              model: 'model-priority',
              displayName: 'Priority round ' + modelRound,
              description: 'pid=' + process.pid,
              hidden: false,
              supportedReasoningEfforts: [
                { reasoningEffort: 'medium', description: 'Balanced' },
                { reasoningEffort: 'high', description: 'Deep' },
              ],
              defaultReasoningEffort: 'medium',
              inputModalities: ['text', 'image'],
              supportsPersonality: true,
              serviceTiers: [{ id: 'priority', name: 'Fast', description: '1.5x speed' }],
              defaultServiceTier: null,
              additionalSpeedTiers: ['fast'],
              context_window: 272_000,
              max_context_window: 1_000_000,
              effective_context_window_percent: 95,
              supports_experimental_context: true,
              prefer_websockets: true,
              supports_parallel_tool_calls: true,
              tool_mode: 'code_mode_only',
              multi_agent_version: 2,
              use_responses_lite: true,
              supported_verbosity: ['low', 'medium'],
              default_verbosity: 'medium',
              minimum_client_version: '0.153.4',
              isDefault: true,
            },
          ],
          nextCursor: 'page-2',
        })
      } else {
        success(message.id, {
          data: [
            {
              id: 'model-legacy-fast',
              displayName: 'Legacy Fast',
              supportedReasoningEfforts: [],
              defaultReasoningEffort: 'low',
              additionalSpeedTiers: ['fast'],
              serviceTiers: [],
              defaultServiceTier: null,
            },
            {
              id: 'model-standard',
              displayName: 'Standard',
              supportedReasoningEfforts: [],
              defaultReasoningEffort: 'medium',
              inputModalities: ['text'],
              serviceTiers: [],
              defaultServiceTier: null,
            },
          ],
          nextCursor: null,
        })
      }
      break
    case 'test/pid':
      success(message.id, { pid: process.pid })
      break
    case 'test/deletedThreads':
      success(message.id, { threadIds: deletedThreadIds })
      break
    case 'test/crash':
      process.stderr.write('fixture crash')
      setTimeout(() => process.exit(19), 5)
      break
    default:
      send({ id: message.id, error: { code: -32601, message: 'Method not found' } })
  }
})
`

function runtime(executablePath: string, version: string | null = '0.153.4-fixture'): CodexRuntimeResolution {
  const executableName = process.platform === 'win32' ? 'codex.exe' : 'codex'
  return {
    executablePath,
    source: 'path',
    version,
    target: {
      platform: process.platform,
      arch: process.arch,
      targetTriple: 'fixture-target',
      optionalPackage: '@openai/codex-fixture',
      executableName,
    },
  }
}

describe('CodexSubscriptionManager', () => {
  let directory: string
  let fixturePath: string
  let userDataPath: string
  let manager: CodexSubscriptionManager | null
  let connectOptions: CodexAppServerConnectOptions[]
  let connectClient: ReturnType<typeof vi.fn<(options: CodexAppServerConnectOptions) => Promise<CodexAppServerClient>>>

  beforeEach(async () => {
    directory = await mkdtemp(path.join(tmpdir(), 'maestrly-codex-manager-'))
    fixturePath = path.join(directory, 'fixture.mjs')
    userDataPath = path.join(directory, 'user-data')
    await writeFile(fixturePath, fixtureSource, 'utf8')
    connectOptions = []
    connectClient = vi.fn(async (options: CodexAppServerConnectOptions) => {
      connectOptions.push(options)
      return CodexAppServerClient.connect({ ...options, binaryArgs: [fixturePath] })
    })
    manager = new CodexSubscriptionManager({
      resolveRuntime: () => runtime(process.execPath),
      connectClient,
      getUserDataPath: () => userDataPath,
      getAppVersion: () => '9.8.7-test',
    })
  })

  afterEach(async () => {
    await manager?.dispose()
    manager = null
    await rm(directory, { recursive: true, force: true })
  })

  it('probes on demand, shares retries and only caches decisive results', async () => {
    const diag = vi.mocked(chatDiag)
    diag.mockClear()
    const client = await manager!.getClient()
    expect(diag).not.toHaveBeenCalled()
    const updates = vi.spyOn(client, 'updateTurnSettings')
    let timeout!: () => void
    updates.mockImplementationOnce(
      () => new Promise((_, reject) => {
        timeout = () => reject(new CodexAppServerTimeoutError('turn/settings/update', 5_000))
      })
    )
    try {
      const pending = client.ensureTurnControls()
      await vi.waitFor(() => expect(updates).toHaveBeenCalledTimes(1))
      timeout()
      await pending
      expect(client.turnControlCapabilities?.turnSteer).toBe(true)
      expect(client.turnControlCapabilities?.turnSettingsUpdate).toBeUndefined()
      expect(diag).toHaveBeenCalledTimes(1)
      expect(diag).toHaveBeenCalledWith(expect.objectContaining({
        kind: 'codex-subscription-turn-controls-probe',
        runtimeVersion: '0.153.4-fixture',
        durationMs: expect.any(Number),
        turnSteer: expect.objectContaining({ outcome: 'supported', code: -32600 }),
        turnSettingsUpdate: expect.objectContaining({ outcome: 'indeterminate', code: 'timeout' }),
      }))
      await Promise.all([client.ensureTurnControls(), client.ensureTurnControls()])
      await client.ensureTurnControls()
      expect(updates).toHaveBeenCalledTimes(2)
      expect(diag).toHaveBeenCalledTimes(2)
      expect(client.turnControlCapabilities).toEqual({ turnSteer: true, turnSettingsUpdate: true })
    } finally {
      updates.mockRestore()
    }
  })

  it('recovers from a transport failure at thread start and an overloaded steering handler', async () => {
    const client = await manager!.getClient()
    vi.spyOn(client, 'startThread')
      .mockRejectedValueOnce(new Error('Connection unavailable'))
      .mockRejectedValueOnce(new Error('Connection unavailable'))
    vi.spyOn(client, 'steerTurn').mockRejectedValueOnce(new CodexAppServerRpcError('Overloaded', -32001, 'turn/steer', 1))
    await client.ensureTurnControls()
    expect(client.turnControlCapabilities).toBeUndefined()
    await client.ensureTurnControls()
    expect(client.turnControlCapabilities?.turnSteer).toBeUndefined()
    expect(client.turnControlCapabilities?.turnSettingsUpdate).toBe(true)
    await client.ensureTurnControls()
    expect(client.turnControlCapabilities).toEqual({ turnSteer: true, turnSettingsUpdate: true })
  })

  it('sanitizes probe errors without depending on idle wording', async () => {
    const diag = vi.mocked(chatDiag)
    diag.mockClear()
    const message = 'Already idle: probe-thread Bearer fixture-private ' + 'z'.repeat(500)
    await writeFile(fixturePath, fixtureSource.replace('no active turn to steer', message))
    const client = await manager!.getClient()
    await client.ensureTurnControls()
    expect(client.turnControlCapabilities?.turnSteer).toBe(true)
    expect(diag).toHaveBeenCalledTimes(1)
    const entry = diag.mock.calls[0][0]
    expect(JSON.stringify(entry)).not.toMatch(/probe-thread|fixture-private/)
    expect((entry.turnSteer as { message: string }).message.length).toBeLessThanOrEqual(160)
  })

  it.each([
    [-32000, 'temporarily unavailable', undefined],
    [-32603, 'Internal error', undefined],
    [-32602, 'Invalid params', undefined],
    [-32700, 'Parse error', undefined],
    [42, 'no active turn to steer', undefined],
    [-32601, 'Method not found', false],
    [-32600, 'Invalid request: unknown field `input`', false],
    [-32600, 'Invalid request: missing field `expectedTurnId`', false],
    [-32600, 'Invalid request: invalid type: string', false],
    [-32600, 'Invalid request: unknown variant `turn/steer`', false],
    [-32600, 'turn/steer requires experimentalApi capability', false],
    [-32600, 'experimentalApi is not enabled', false],
    [-32600, 'This feature requires an active turn', true],
    [-32600, 'Missing an active turn for this feature', true],
    [-32600, 'Invalid value for an idle turn', true],
  ] as const)('classifies steer RPC %s (%s)', async (code, message, expected) => {
    const client = await manager!.getClient()
    vi.spyOn(client, 'steerTurn').mockRejectedValueOnce(new CodexAppServerRpcError(message, code, 'turn/steer', 1))
    await client.ensureTurnControls()
    expect(client.turnControlCapabilities?.turnSteer).toBe(expected)
    expect(client.turnControlCapabilities?.turnSettingsUpdate).toBe(true)
  })

  it.each([
    ['turn settings updates require the step_model_switching feature', false],
    ['The step_model_switching feature is disabled', false],
    ['The feature is disabled for an idle turn', undefined],
  ] as const)('classifies the live settings gate (%s)', async (message, expected) => {
    const client = await manager!.getClient()
    vi.spyOn(client, 'updateTurnSettings').mockRejectedValueOnce(
      new CodexAppServerRpcError(message, -32600, 'turn/settings/update', 1)
    )
    await client.ensureTurnControls()
    expect(client.turnControlCapabilities?.turnSettingsUpdate).toBe(expected)
    expect(client.turnControlCapabilities?.turnSteer).toBe(true)
  })

  it('does not count a draining server as a steering handler', async () => {
    const client = await manager!.getClient()
    vi.spyOn(client, 'steerTurn').mockRejectedValueOnce(
      new CodexAppServerRpcError('Shutting down', -32600, 'turn/steer', 1, { reason: 'serverShuttingDown' })
    )
    await client.ensureTurnControls()
    expect(client.turnControlCapabilities?.turnSteer).toBeUndefined()
  })

  it('probes steer on a plain thread after an unfamiliar override error, leaving settings unknown', async () => {
    vi.mocked(chatDiag).mockClear()
    await writeFile(fixturePath, fixtureSource.replace("case 'thread/start':", `
    case 'thread/start':
      if (message.params.config?.['features.step_model_switching'] || 'features.config_tools' in message.params.config) {
        send({ id: message.id, error: { code: -32600, message: 'Invalid type for this configuration' } })
        break
      }
    `))
    const client = await manager!.getClient()
    const starts = vi.spyOn(client, 'startThread')
    const steer = vi.spyOn(client, 'steerTurn')
    const settings = vi.spyOn(client, 'updateTurnSettings')
    await Promise.all([client.ensureTurnControls(), client.ensureTurnControls()])
    expect(starts).toHaveBeenCalledTimes(2)
    expect(client.turnControlCapabilities).toEqual({ turnSteer: true, turnSettingsUpdate: undefined })
    expect(chatDiag).toHaveBeenCalledWith(expect.objectContaining({
      kind: 'codex-subscription-turn-controls-probe',
      overrideStartErrorCode: -32600,
      turnSteer: expect.objectContaining({ outcome: 'supported' }),
      turnSettingsUpdate: { outcome: 'notProbed' },
    }))
    for (let i = 0; i < 4; i++) await client.ensureTurnControls()
    expect(starts).toHaveBeenCalledTimes(6)
    expect(steer).toHaveBeenCalledOnce()
    expect(settings).not.toHaveBeenCalled()
    expect(client.turnControlCapabilities).toEqual({ turnSteer: true, turnSettingsUpdate: undefined })
  })

  it('keeps a failed plain start separate from a named settings rejection', async () => {
    vi.mocked(chatDiag).mockClear()
    const client = await manager!.getClient()
    const starts = vi.spyOn(client, 'startThread')
      .mockRejectedValueOnce(new CodexAppServerRpcError('unknown field config_tools', -32600, 'thread/start', 1))
      .mockRejectedValueOnce(new CodexAppServerRpcError('unknown field dynamicTools', -32600, 'thread/start', 2))
    await client.ensureTurnControls()
    expect(starts).toHaveBeenCalledTimes(2)
    expect(client.turnControlCapabilities?.turnSteer).toBeUndefined()
    expect(chatDiag).toHaveBeenCalledWith(expect.objectContaining({
      kind: 'codex-subscription-turn-controls-probe',
      turnSteer: { outcome: 'notProbed' },
      turnSettingsUpdate: { outcome: 'rejected', code: -32600 },
    }))
  })

  it('retries a transport failure without treating its text as a settings rejection', async () => {
    const client = await manager!.getClient()
    const starts = vi.spyOn(client, 'startThread').mockRejectedValueOnce(new Error('unknown field config_tools'))
    await client.ensureTurnControls()
    expect(starts).toHaveBeenCalledTimes(2)
    expect(client.turnControlCapabilities).toEqual({ turnSteer: true, turnSettingsUpdate: undefined })
    await client.ensureTurnControls()
    expect(client.turnControlCapabilities).toEqual({ turnSteer: true, turnSettingsUpdate: true })
  })

  it('also caps interrupted thread starts without recording a runtime rejection', async () => {
    vi.mocked(chatDiag).mockClear()
    const client = await manager!.getClient()
    const starts = vi.spyOn(client, 'startThread').mockRejectedValue(new Error('Interrupted'))
    for (let i = 0; i < 5; i++) await client.ensureTurnControls()
    expect(starts).toHaveBeenCalledTimes(6)
    expect(client.turnControlCapabilities).toBeUndefined()
    expect(chatDiag).toHaveBeenCalledWith(expect.objectContaining({
      kind: 'codex-subscription-turn-controls-probe',
      threadStartErrorCode: 'transport',
      turnSteer: { outcome: 'notProbed' },
      turnSettingsUpdate: { outcome: 'notProbed' },
    }))
    await manager!.request('test/crash').catch(() => undefined)
    await client.waitForExit()
    const next = await manager!.getClient()
    await next.ensureTurnControls()
    expect(next.turnControlCapabilities).toEqual({ turnSteer: true, turnSettingsUpdate: true })
  })

  it('probes steering without the rejected live-settings feature', async () => {
    const client = await manager!.getClient()
    const starts = vi.spyOn(client, 'startThread').mockRejectedValueOnce(
      new CodexAppServerRpcError('unknown field `features.step_model_switching`', -32600, 'thread/start', 1)
    )
    const settings = vi.spyOn(client, 'updateTurnSettings')
    await client.ensureTurnControls()
    expect(starts.mock.calls[1][0]?.config).not.toHaveProperty(['features.step_model_switching'])
    expect(settings).not.toHaveBeenCalled()
    expect(client.turnControlCapabilities).toEqual({ turnSteer: true, turnSettingsUpdate: false })
  })

  it('limits inconclusive probes per connection, retrying only the missing evidence after reconnect', async () => {
    const first = await manager!.getClient()
    const settings = vi.spyOn(first, 'updateTurnSettings').mockResolvedValue({ status: 'applied' })
    const steer = vi.spyOn(first, 'steerTurn')
    for (let i = 0; i < 6; i++) await Promise.all([first.ensureTurnControls(), first.ensureTurnControls()])
    expect(settings).toHaveBeenCalledTimes(3)
    expect(steer).toHaveBeenCalledTimes(1)
    expect(first.turnControlCapabilities).toEqual({ turnSteer: true, turnSettingsUpdate: undefined })
    expect(chatDiag).toHaveBeenCalledWith(expect.objectContaining({
      kind: 'codex-subscription-turn-controls-probe-limit',
      unavailable: ['turnSettingsUpdate'],
    }))
    await manager!.request('test/crash').catch(() => undefined)
    await first.waitForExit()
    const next = await manager!.getClient()
    const nextSteer = vi.spyOn(next, 'steerTurn')
    await next.ensureTurnControls()
    expect(nextSteer).not.toHaveBeenCalled()
    expect(next.turnControlCapabilities).toEqual({ turnSteer: true, turnSettingsUpdate: true })
  })

  it('reuses settled controls only for the same version and binary path', async () => {
    const active = runtime(process.execPath)
    await manager!.dispose()
    manager = new CodexSubscriptionManager({
      resolveRuntime: () => ({ ...active }),
      connectClient: (options) => connectClient({ ...options, binaryPath: process.execPath }),
      getUserDataPath: () => userDataPath,
      getAppVersion: () => '9.8.7-test',
    })
    const first = await manager.getClient()
    vi.spyOn(first, 'steerTurn').mockRejectedValueOnce(new CodexAppServerRpcError('Missing', -32601, 'turn/steer', 1))
    await first.ensureTurnControls()
    const reconnect = async (client: CodexAppServerClient) => {
      await manager!.request('test/crash').catch(() => undefined)
      await client.waitForExit()
      const next = await manager!.getClient()
      const starts = vi.spyOn(next, 'startThread')
      await next.ensureTurnControls()
      return { next, starts }
    }
    const same = await reconnect(first)
    expect(same.starts).not.toHaveBeenCalled()
    expect(same.next.turnControlCapabilities).toEqual({ turnSteer: false, turnSettingsUpdate: true })
    active.version = '0.155.1'
    const updated = await reconnect(same.next)
    expect(updated.starts).toHaveBeenCalledOnce()
    expect(updated.next.turnControlCapabilities?.turnSteer).toBe(true)
    active.executablePath = path.join(directory, 'other-codex')
    expect((await reconnect(updated.next)).starts).toHaveBeenCalledOnce()
  })

  it('keeps steering available if the server rejects live settings', async () => {
    await writeFile(fixturePath, fixtureSource.replace("case 'turn/settings/update':", "case 'unsupported':"))
    const client = await manager!.getClient()
    const probe = vi.spyOn(client, 'startThread')
    await client.ensureTurnControls()
    await client.ensureTurnControls()
    expect(probe).toHaveBeenCalledTimes(1)
    expect(client.turnControlCapabilities).toEqual({ turnSteer: true, turnSettingsUpdate: false })
  })

  it('starts a lazy isolated Codex singleton with sanitized cached status', async () => {
    const codexHome = path.join(userDataPath, 'codex-subscription')
    await mkdir(codexHome, { recursive: true })
    await writeFile(path.join(codexHome, 'auth.json'), '{"kept":true}', 'utf8')
    await writeFile(path.join(codexHome, 'config.toml'), '[projects."/tmp/old"]\ntrust_level="trusted"\n', 'utf8')
    await writeFile(
      path.join(codexHome, 'models_cache.json'),
      JSON.stringify({ models: [{ slug: 'gpt-5.6-sol', multi_agent_version: 'v2' }] }),
      'utf8'
    )
    expect(manager!.getStatusSnapshot()).toBeNull()
    expect(connectClient).not.toHaveBeenCalled()

    const [first, concurrent] = await Promise.all([manager!.getStatus(), manager!.getStatus()])
    const second = await manager!.getStatus()

    expect(connectClient).toHaveBeenCalledTimes(1)
    expect(connectOptions[0]).toMatchObject({
      binaryPath: process.execPath,
      binaryArgs: [
        'app-server',
        '--disable',
        'multi_agent',
        '--disable',
        'multi_agent_v2',
        '--disable',
        'apps',
        '--disable',
        'plugins',
        '--disable',
        'tool_suggest',
        '-c',
        `model_catalog_json=${path.join(codexHome, 'maestrly-model-catalog.json')}`,
      ],
      clientInfo: { name: 'maestrly', title: 'Maestrly', version: '9.8.7-test' },
      capabilities: { experimentalApi: true },
      env: { CODEX_HOME: codexHome },
    })
    expect(connectOptions[0].unsetEnv).toContain('CODEX_SQLITE_HOME')
    expect(connectOptions[0].unsetEnvPrefixes).toEqual(['CODEX_', 'OPENAI_', 'AZURE_OPENAI_'])
    expect(first).toMatchObject({
      state: 'ready',
      available: true,
      connected: true,
      authenticated: true,
      account: { type: 'chatgpt', email: 'cached-1@example.com', planType: 'pro' },
      runtime: { source: 'path', platform: process.platform, arch: process.arch },
    })
    expect(concurrent).toBe(first)
    expect(second).toBe(first)
    expect(manager!.getStatusSnapshot()).toBe(first)
    expect(JSON.stringify(first)).not.toContain('fixture-secret-must-not-leak')
    expect(JSON.stringify(first)).not.toContain('accessToken')

    const refreshed = await manager!.getStatus(true)
    expect(refreshed.account).toMatchObject({ email: 'refresh-2@example.com' })
    expect(await manager!.getClient()).toBe(await manager!.getClient())
    const homeStat = await stat(path.join(userDataPath, 'codex-subscription'))
    expect(homeStat.isDirectory()).toBe(true)
    await expect(stat(path.join(codexHome, 'auth.json'))).resolves.toBeDefined()
    await expect(stat(path.join(codexHome, 'config.toml'))).rejects.toMatchObject({ code: 'ENOENT' })
    if (process.platform !== 'win32') expect(homeStat.mode & 0o777).toBe(0o700)
  })

  it('repeats invalidated account reads', async () => {
    let notify!: (notification: CodexNotification) => void
    let resolveStaleRead!: (value: {
      account: { type: 'chatgpt'; email: string; planType: string }
      requiresOpenaiAuth: boolean
    }) => void
    const staleRead = new Promise<{
      account: { type: 'chatgpt'; email: string; planType: string }
      requiresOpenaiAuth: boolean
    }>((resolve) => {
      resolveStaleRead = resolve
    })
    const readAccount = vi
      .fn()
      .mockImplementationOnce(() => staleRead)
      .mockResolvedValueOnce({ account: null, requiresOpenaiAuth: true })
    const fakeClient = {
      state: 'ready',
      failure: null,
      readAccount,
      onNotification: vi.fn((listener: (notification: CodexNotification) => void) => {
        notify = listener
        return () => {}
      }),
      waitForExit: vi.fn(() => new Promise<never>(() => {})),
      close: vi.fn(async () => {}),
    }
    manager = new CodexSubscriptionManager({
      resolveRuntime: () => runtime(process.execPath),
      connectClient: async () => fakeClient as unknown as CodexAppServerClient,
      getUserDataPath: () => userDataPath,
      getAppVersion: () => '9.8.7-test',
    })

    const pendingStatus = manager.getStatus()
    await vi.waitFor(() => expect(readAccount).toHaveBeenCalledTimes(1))
    notify({ method: 'account/updated', params: { authMode: null, planType: null } })
    resolveStaleRead({
      account: { type: 'chatgpt', email: 'stale@example.com', planType: 'pro' },
      requiresOpenaiAuth: true,
    })

    const status = await pendingStatus
    expect(readAccount).toHaveBeenCalledTimes(2)
    expect(status).toMatchObject({ authenticated: false, account: null })
    expect(manager.getStatusSnapshot()).toBe(status)
  })

  it('supports ChatGPT login polling and logout', async () => {
    const accountUpdated = vi.fn()
    const unsubscribe = manager!.onAccountUpdated(accountUpdated)
    const started = await manager!.startLogin()

    expect(started).toMatchObject({
      authUrl: 'https://chatgpt.com/login?code=oauth-private-value',
      state: 'pending',
    })
    expect(manager!.getLoginStatus(started.loginId)?.loginId).toBe(started.loginId)

    await expect(manager!.waitForLogin(started.loginId, { timeoutMs: 2_000 })).resolves.toEqual({
      loginId: started.loginId,
      success: true,
      error: null,
    })
    expect(manager!.getLoginStatus(started.loginId)?.state).toBe('succeeded')
    await vi.waitFor(() => expect(accountUpdated).toHaveBeenCalledTimes(1))

    await manager!.logout()
    await vi.waitFor(() => expect(accountUpdated).toHaveBeenCalledTimes(2))
    unsubscribe()
    expect(manager!.getLoginStatus(started.loginId)).toBeNull()
    await expect(manager!.getStatus(true)).resolves.toMatchObject({ authenticated: false, account: null })
  })

  it('resets local homes while allowing future login', async () => {
    const client = await manager!.getClient()
    const home = path.join(userDataPath, 'codex-subscription')
    await writeFile(path.join(home, 'auth-fixture.json'), 'secret', 'utf8')

    await manager!.resetLocalData()

    expect(client.state).toBe('closed')
    await expect(stat(home)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(manager!.getStatusSnapshot()).toBeNull()

    await expect(manager!.getStatus()).resolves.toMatchObject({ authenticated: true })
    expect(connectClient).toHaveBeenCalledTimes(2)
    expect((await stat(home)).isDirectory()).toBe(true)
  })

  it('blocks status and client access until reset removal finishes', async () => {
    let markRemovalStarted!: () => void
    const removalStarted = new Promise<void>((resolve) => {
      markRemovalStarted = resolve
    })
    let releaseRemoval!: () => void
    const removalGate = new Promise<void>((resolve) => {
      releaseRemoval = resolve
    })
    const removeDirectory = vi.fn(async (target: string) => {
      markRemovalStarted()
      await removalGate
      await rm(target, { recursive: true, force: true })
    })
    manager = new CodexSubscriptionManager({
      resolveRuntime: () => runtime(process.execPath),
      connectClient,
      getUserDataPath: () => userDataPath,
      getAppVersion: () => '9.8.7-test',
      removeDirectory,
    })

    await expect(manager.getStatus()).resolves.toMatchObject({ state: 'ready', authenticated: true })
    const oldClient = await manager.getClient()
    const reset = manager.resetLocalData()
    let statusSettled = false
    let clientSettled = false
    const waitingStatus = manager.getStatus().then((status) => {
      statusSettled = true
      return status
    })
    const waitingClient = manager.getClient().then((client) => {
      clientSettled = true
      return client
    })
    await removalStarted
    await waitImmediate()

    expect(oldClient.state).toBe('closed')
    expect(statusSettled).toBe(false)
    expect(clientSettled).toBe(false)
    expect(connectClient).toHaveBeenCalledTimes(1)

    releaseRemoval()
    await reset
    const [status, newClient] = await Promise.all([waitingStatus, waitingClient])

    expect(removeDirectory).toHaveBeenCalledWith(path.join(userDataPath, 'codex-subscription'))
    expect(status).toMatchObject({ state: 'ready', connected: true, authenticated: true })
    expect(newClient).not.toBe(oldClient)
    expect(newClient.state).toBe('ready')
    expect(connectClient).toHaveBeenCalledTimes(2)
    await expect(manager.getClient()).resolves.toBe(newClient)
  })

  it('normalizes thread IDs before official deletion RPC', async () => {
    await manager!.deleteThread('  thread-to-delete  ')

    await expect(manager!.request('test/deletedThreads')).resolves.toEqual({
      threadIds: ['thread-to-delete'],
    })
    await expect(manager!.deleteThread('   ')).rejects.toThrow('Codex thread id is required')
  })

  it('does not treat API keys or other auth modes as ChatGPT subscriptions', async () => {
    const fakeClient = {
      state: 'ready',
      failure: null,
      readAccount: vi.fn(async () => ({
        account: { type: 'apiKey' as const },
        requiresOpenaiAuth: true,
      })),
      onNotification: vi.fn(() => () => {}),
      waitForExit: vi.fn(() => new Promise<never>(() => {})),
      close: vi.fn(async () => {}),
    }
    manager = new CodexSubscriptionManager({
      resolveRuntime: () => runtime(process.execPath),
      connectClient: async () => fakeClient as unknown as CodexAppServerClient,
      getUserDataPath: () => userDataPath,
      getAppVersion: () => '9.8.7-test',
    })

    await expect(manager.getStatus()).resolves.toMatchObject({
      state: 'ready',
      connected: true,
      authenticated: false,
      account: { type: 'apiKey' },
    })
  })

  it('accepts runtime model limits independently of disk caches', async () => {
    const [model] = await manager!.listModels()

    expect(model).toMatchObject({
      id: 'model-priority',
      nominalContextWindow: 272_000,
      maxContextWindow: 1_000_000,
      effectiveContextWindowPercent: 95,
      contextWindow: 258_400,
      supportsExperimentalContext: true,
      preferWebsockets: true,
      supportsParallelToolCalls: true,
      toolMode: 'code_mode_only',
      multiAgentVersion: 2,
      useResponsesLite: true,
      supportedVerbosity: ['low', 'medium'],
      defaultVerbosity: 'medium',
      minimumClientVersion: '0.153.4',
    })
  })

  it('fills missing model capabilities by exact slug without replacing model/list denials', async () => {
    const codexHome = path.join(userDataPath, 'codex-subscription')
    await mkdir(codexHome, { recursive: true })
    await writeFile(path.join(codexHome, 'models_cache.json'), JSON.stringify({
      models: [
        { slug: 'model-priority', supports_reasoning_effort_updates: true },
        {
          slug: 'model-legacy-fast',
          supports_reasoning_effort_updates: false,
          supports_experimental_context: true,
          supports_parallel_tool_calls: false,
        },
        { slug: 'model-standard', supports_reasoning_effort_updates: 'false' },
      ],
    }))
    await writeFile(fixturePath, fixtureSource.replace('supportsPersonality: true',
      'supportsPersonality: true, supportsReasoningEffortUpdates: false'))
    const [priority, legacy, standard] = await manager!.listModels()
    expect(priority.supportsReasoningEffortUpdates).toBe(false)
    expect(legacy).toMatchObject({
      supportsReasoningEffortUpdates: false,
      supportsExperimentalContext: true,
      supportsParallelToolCalls: false,
    })
    expect(standard.supportsReasoningEffortUpdates).toBeNull()
  })

  it('paginates and caches normalized models with supported Fast tiers', async () => {
    const codexHome = path.join(userDataPath, 'codex-subscription')
    await mkdir(codexHome, { recursive: true })
    await writeFile(
      path.join(codexHome, 'models_cache.json'),
      JSON.stringify({
        models: [
          {
            slug: 'model-priority',
            context_window: 320_000,
            max_context_window: 1_100_000,
            effective_context_window_percent: 80,
          },
        ],
      }),
      'utf8'
    )
    const first = await manager!.listModels()
    const cached = await manager!.listModels()

    expect(first).toHaveLength(3)
    expect(cached).toBe(first)
    expect(first[0]).toMatchObject({
      id: 'model-priority',
      model: 'model-priority',
      displayName: 'Priority round 1',
      defaultReasoningEffort: 'medium',
      inputModalities: ['text', 'image'],
      serviceTiers: [{ id: 'priority', name: 'Fast', description: '1.5x speed' }],
      nominalContextWindow: 320_000,
      maxContextWindow: 1_100_000,
      effectiveContextWindowPercent: 80,
      contextWindow: 256_000,
      isDefault: true,
    })
    expect(first[0].supportedReasoningEfforts).toEqual([
      { reasoningEffort: 'medium', description: 'Balanced' },
      { reasoningEffort: 'high', description: 'Deep' },
    ])
    expect(first[1].inputModalities).toEqual(['text', 'image'])
    await expect(manager!.preferredServiceTier('model-priority')).resolves.toBe('priority')
    await expect(manager!.preferredServiceTier('model-legacy-fast')).resolves.toBe('fast')
    await expect(manager!.preferredServiceTier('model-standard')).resolves.toBeNull()
    await expect(manager!.preferredServiceTier('missing')).resolves.toBeNull()

    manager!.observeModelContextWindow('model-priority', 250_000)
    expect((await manager!.listModels())[0].contextWindow).toBe(250_000)
    expect(manager!.getObservedModelContextWindow('model-priority')).toBe(250_000)
    expect(manager!.getObservedModelContextWindow('model-priority', 320_000)).toBe(250_000)

    // A nominal 1M observation cannot replace active
    // 320k settings or contaminate other requests.
    manager!.observeModelContextWindow('model-priority', 950_000, 1_000_000)
    expect(manager!.getObservedModelContextWindow('model-priority', 1_000_000)).toBe(950_000)
    expect(manager!.getObservedModelContextWindow('model-priority', 320_000)).toBe(250_000)
    expect(manager!.getObservedModelContextWindowObservation('model-priority', 1_000_000)).toEqual({
      contextWindow: 950_000,
      requestedNominal: 1_000_000,
      maxContextWindow: 1_100_000,
      effectiveContextWindowPercent: 80,
    })
    expect((await manager!.listModels())[0].contextWindow).toBe(250_000)

    const forced = await manager!.listModels(true)
    expect(forced).not.toBe(first)
    expect(forced[0].displayName).toBe('Priority round 2')
    expect(forced[0].contextWindow).toBe(250_000)
  })

  it('discards crashed clients and reconnects on next access', async () => {
    const oldClient = await manager!.getClient()
    const oldModels = await manager!.listModels()
    const oldPid = await manager!.request<{ pid: number }>('test/pid')

    const crash = await manager!.request('test/crash').catch((error: unknown) => error)
    expect(crash).toBeInstanceOf(CodexAppServerProcessError)
    await oldClient.waitForExit()
    await waitImmediate()

    const newClient = await manager!.getClient()
    const newPid = await manager!.request<{ pid: number }>('test/pid')
    const newModels = await manager!.listModels()

    expect(newClient).not.toBe(oldClient)
    expect(connectClient).toHaveBeenCalledTimes(2)
    expect(newPid.pid).not.toBe(oldPid.pid)
    expect(newModels).not.toBe(oldModels)
    expect(newModels[0].description).toBe(`pid=${newPid.pid}`)
  })

  it('returns redacted public errors for unavailable runtimes', async () => {
    const missing = new CodexRuntimeNotFoundError(
      'missing sk-secretvalue Bearer private-token https://x.test/?access_token=topsecret',
      runtime(process.execPath).target,
      []
    )
    manager = new CodexSubscriptionManager({
      resolveRuntime: () => {
        throw missing
      },
      connectClient,
      getUserDataPath: () => userDataPath,
      getAppVersion: () => '9.8.7-test',
    })

    const status = await manager.getStatus()

    expect(status).toMatchObject({
      state: 'error',
      available: false,
      connected: false,
      authenticated: false,
      error: { code: 'CODEX_RUNTIME_NOT_FOUND' },
    })
    expect(status.error?.message).toContain('[REDACTED]')
    expect(status.error?.message).not.toMatch(/secretvalue|private-token|topsecret/)
    expect(connectClient).not.toHaveBeenCalled()
  })

  it('disposes local singletons and blocks new clients', async () => {
    const client = await manager!.getClient()

    await manager!.dispose()

    expect(client.state).toBe('closed')
    expect(manager!.getStatusSnapshot()).toMatchObject({ state: 'disposed', connected: false })
    await expect(manager!.getStatus()).resolves.toMatchObject({ state: 'disposed', connected: false })
    await expect(manager!.getClient()).rejects.toMatchObject({ name: 'CodexAppServerClosedError' })
  })

  it('holds runtime leases until app-server closure', async () => {
    const release = vi.fn()
    const acquireRuntimeLease = vi.fn(async (runtimePath: string) => ({
      id: 'codex-runtime' as const,
      path: runtimePath,
      release,
    }))
    manager = new CodexSubscriptionManager({
      resolveRuntime: () => runtime(process.execPath),
      acquireRuntimeLease,
      connectClient,
      getUserDataPath: () => userDataPath,
      getAppVersion: () => '9.8.7-test',
    })

    await manager.getClient()

    expect(acquireRuntimeLease).toHaveBeenCalledWith(process.execPath)
    expect(release).not.toHaveBeenCalled()
    await manager.dispose()
    expect(release).toHaveBeenCalledTimes(1)
  })

  it('recycles an idle connection onto the runtime selected now, without reporting a failure', async () => {
    const releases = [vi.fn(), vi.fn()]
    const acquireRuntimeLease = vi.fn(async (runtimePath: string) => ({
      id: 'codex-runtime' as const,
      path: runtimePath,
      release: releases[acquireRuntimeLease.mock.calls.length - 1],
    }))
    const resolveRuntime = vi.fn(() => runtime(process.execPath))
    manager = new CodexSubscriptionManager({
      resolveRuntime,
      acquireRuntimeLease,
      connectClient,
      getUserDataPath: () => userDataPath,
      getAppVersion: () => '9.8.7-test',
    })

    const first = await manager.getClient()
    expect(manager.connectedRuntimePath).toBe(process.execPath)
    await expect(manager.recycleConnection()).resolves.toBe(true)
    expect(first.state).toBe('closed')
    expect(releases[0]).toHaveBeenCalledTimes(1)
    expect(manager.connectedRuntimePath).toBeNull()
    expect(manager.getStatusSnapshot()).toBeNull()

    const second = await manager.getClient()
    expect(second).not.toBe(first)
    expect(resolveRuntime).toHaveBeenCalledTimes(2)
    expect(releases[1]).not.toHaveBeenCalled()
    await expect(manager.getStatus()).resolves.toMatchObject({ state: 'ready', error: null })
    // Nothing to recycle is a success.
    await manager.dispose()
    await expect(manager.recycleConnection()).resolves.toBe(true)
  })

  it('keeps a connection handed out after the idle check, and recycles it once unused since', async () => {
    manager = new CodexSubscriptionManager({
      resolveRuntime: () => runtime(process.execPath),
      acquireRuntimeLease: async (runtimePath) => ({ id: 'codex-runtime', path: runtimePath, release: vi.fn() }),
      connectClient,
      getUserDataPath: () => userDataPath,
      getAppVersion: () => '9.8.7-test',
    })
    const idle = await manager.getClient()
    expect(manager.connectedRuntime).toMatchObject({ executablePath: process.execPath })

    // The bots were seen idle with these uses; a turn then takes the connection before the recycle runs.
    const unusedSince = manager.connectionUses
    const turn = await manager.getClient()
    expect(turn).toBe(idle)
    await expect(manager.recycleConnection(unusedSince)).resolves.toBe(false)
    expect(turn.state).toBe('ready')
    expect(manager.connectedRuntimePath).toBe(process.execPath)

    // Waiting for a client being established counts too.
    await expect(manager.recycleConnection(manager.connectionUses)).resolves.toBe(true)
    const connecting = manager.getClient()
    const waiting = manager.getClient()
    const beforeConnected = manager.connectionUses
    await expect(manager.recycleConnection(beforeConnected)).resolves.toBe(false)
    const [first, second] = await Promise.all([connecting, waiting])
    expect(second).toBe(first)
    expect(manager.connectionUses).toBe(beforeConnected + 2)
    await expect(manager.recycleConnection(beforeConnected)).resolves.toBe(false)
    expect(first.state).toBe('ready')

    // Once the turn is over and nothing took the connection since the next idle check, it is recycled.
    await expect(manager.recycleConnection(manager.connectionUses)).resolves.toBe(true)
    expect(first.state).toBe('closed')
    expect(manager.connectedRuntime).toBeNull()
  })

  it('does not tear down a busy connection when recycling without unusedSince', async () => {
    manager = new CodexSubscriptionManager({
      resolveRuntime: () => runtime(process.execPath),
      acquireRuntimeLease: async (runtimePath) => ({ id: 'codex-runtime', path: runtimePath, release: vi.fn() }),
      connectClient,
      getUserDataPath: () => userDataPath,
      getAppVersion: () => '9.8.7-test',
    })
    const client = await manager.getClient()
    expect(client.isBusy).toBe(false)

    // Retained by an active turn (runCodexSubscriptionChat): must not be recycled.
    const releaseTurn = client.retain()
    expect(client.isBusy).toBe(true)
    await expect(manager.recycleConnection()).resolves.toBe(false)
    expect(client.state).toBe('ready')
    expect(manager.connectedRuntimePath).toBe(process.execPath)
    releaseTurn()
    expect(client.isBusy).toBe(false)

    // Active notification listener (turn/subagent/imagegen stream): must not be recycled.
    const offNotification = client.onNotification(() => {})
    await expect(manager.recycleConnection()).resolves.toBe(false)
    expect(client.state).toBe('ready')
    offNotification()

    // In-flight RPC on the client: must not be recycled while pending.
    const inFlight = client.readAccount({ refreshToken: false })
    expect(client.isBusy).toBe(true)
    await expect(manager.recycleConnection()).resolves.toBe(false)
    await inFlight
    expect(client.isBusy).toBe(false)

    // Once idle again, recycleConnection closes it so the next getClient spawns a fresh process.
    await expect(manager.recycleConnection()).resolves.toBe(true)
    expect(client.state).toBe('closed')
    expect(manager.connectedRuntimePath).toBeNull()
  })

  it('releases leases on app-server initialization failure', async () => {
    const release = vi.fn()
    connectClient.mockRejectedValueOnce(new Error('fixture start failed'))
    manager = new CodexSubscriptionManager({
      resolveRuntime: () => runtime(process.execPath),
      acquireRuntimeLease: async (runtimePath) => ({ id: 'codex-runtime', path: runtimePath, release }),
      connectClient,
      getUserDataPath: () => userDataPath,
      getAppVersion: () => '9.8.7-test',
    })

    await expect(manager.getClient()).rejects.toThrow('fixture start failed')
    expect(release).toHaveBeenCalledTimes(1)
  })

  it('fetches missing snapshots before enabling overrides', async () => {
    const codexHome = path.join(userDataPath, 'codex-subscription')
    await mkdir(codexHome, { recursive: true })
    await writeFile(path.join(codexHome, 'auth.json'), '{"authenticated":true}', 'utf8')
    const cachePath = path.join(codexHome, 'models_cache.json')
    connectClient.mockImplementationOnce(async (options: CodexAppServerConnectOptions) => {
      connectOptions.push(options)
      setTimeout(() => {
        void writeFile(
          cachePath,
          JSON.stringify({ models: [{ slug: 'gpt-5.6-sol', multi_agent_version: 'v2' }] }),
          'utf8'
        )
      }, 25)
      return CodexAppServerClient.connect({ ...options, binaryArgs: [fixturePath] })
    })

    await manager!.getStatus()

    expect(connectOptions).toHaveLength(2)
    expect(connectOptions[0].binaryArgs).toEqual([
      'app-server',
      '--disable',
      'multi_agent',
      '--disable',
      'multi_agent_v2',
      '--disable',
      'apps',
      '--disable',
      'plugins',
      '--disable',
      'tool_suggest',
    ])
    const overridePath = path.join(codexHome, 'maestrly-model-catalog.json')
    expect(connectOptions[1].binaryArgs).toEqual([
      'app-server',
      '--disable',
      'multi_agent',
      '--disable',
      'multi_agent_v2',
      '--disable',
      'apps',
      '--disable',
      'plugins',
      '--disable',
      'tool_suggest',
      '-c',
      `model_catalog_json=${overridePath}`,
    ])
    const written = JSON.parse(await readFile(overridePath, 'utf8')) as {
      models: Array<{ slug: string; multi_agent_version: unknown }>
    }
    expect(written.models).toEqual([{ slug: 'gpt-5.6-sol', multi_agent_version: null, max_context_window: 1_050_000 }])
  })

  it('refreshes expired snapshots before enabling catalog overrides', async () => {
    const codexHome = path.join(userDataPath, 'codex-subscription')
    await mkdir(codexHome, { recursive: true })
    const cachePath = path.join(codexHome, 'models_cache.json')
    await writeFile(cachePath, JSON.stringify({ models: [{ slug: 'gpt-5.6-sol', multi_agent_version: 'v2' }] }), 'utf8')
    const stats = await stat(cachePath)
    // Expired 25-hour snapshots require refresh without overrides.
    await utimes(cachePath, stats.atime, new Date(stats.mtimeMs - 25 * 60 * 60_000))
    connectClient.mockImplementationOnce(async (options: CodexAppServerConnectOptions) => {
      connectOptions.push(options)
      setTimeout(() => {
        void writeFile(
          cachePath,
          JSON.stringify({
            models: [
              { slug: 'gpt-5.6-sol', multi_agent_version: 'v2' },
              { slug: 'gpt-5.6-terra', multi_agent_version: 'v2' },
            ],
          }),
          'utf8'
        )
      }, 25)
      return CodexAppServerClient.connect({ ...options, binaryArgs: [fixturePath] })
    })

    await manager!.getStatus()

    expect(connectOptions).toHaveLength(2)
    expect(connectOptions[0].binaryArgs).toEqual([
      'app-server',
      '--disable',
      'multi_agent',
      '--disable',
      'multi_agent_v2',
      '--disable',
      'apps',
      '--disable',
      'plugins',
      '--disable',
      'tool_suggest',
    ])
    expect(connectOptions[1].binaryArgs).toContain('-c')
    expect(connectOptions[1].binaryArgs?.at(-1)).toBe(
      `model_catalog_json=${path.join(codexHome, 'maestrly-model-catalog.json')}`
    )
    const refreshedOverride = JSON.parse(
      await readFile(path.join(codexHome, 'maestrly-model-catalog.json'), 'utf8')
    ) as { models: Array<{ slug: string; multi_agent_version: unknown }> }
    expect(refreshedOverride.models).toEqual([
      { slug: 'gpt-5.6-sol', multi_agent_version: null, max_context_window: 1_050_000 },
      { slug: 'gpt-5.6-terra', multi_agent_version: null, max_context_window: 1_050_000 },
    ])
  })

  it('refreshes snapshots written by older runtime versions', async () => {
    const codexHome = path.join(userDataPath, 'codex-subscription')
    await mkdir(codexHome, { recursive: true })
    const cachePath = path.join(codexHome, 'models_cache.json')
    await writeFile(
      cachePath,
      JSON.stringify({
        client_version: '0.149.1',
        models: [{ slug: 'gpt-5.6-sol', multi_agent_version: 'v2' }],
      }),
      'utf8'
    )
    connectClient.mockImplementationOnce(async (options: CodexAppServerConnectOptions) => {
      connectOptions.push(options)
      setTimeout(() => {
        void writeFile(
          cachePath,
          JSON.stringify({
            client_version: '0.153.4-fixture',
            models: [
              { slug: 'gpt-6-astra', multi_agent_version: 'v2' },
              { slug: 'gpt-5.6-sol', multi_agent_version: 'v2' },
            ],
          }),
          'utf8'
        )
      }, 25)
      return CodexAppServerClient.connect({ ...options, binaryArgs: [fixturePath] })
    })

    await manager!.getStatus()

    expect(connectOptions).toHaveLength(2)
    expect(connectOptions[0].binaryArgs).not.toContain('-c')
    expect(connectOptions[1].binaryArgs).toContain('-c')
    const refreshedOverride = JSON.parse(
      await readFile(path.join(codexHome, 'maestrly-model-catalog.json'), 'utf8')
    ) as { client_version: string; models: Array<{ slug: string; multi_agent_version: unknown }> }
    expect(refreshedOverride.client_version).toBe('0.153.4-fixture')
    expect(refreshedOverride.models).toEqual([
      { slug: 'gpt-6-astra', multi_agent_version: null },
      { slug: 'gpt-5.6-sol', multi_agent_version: null, max_context_window: 1_050_000 },
    ])
  })

  it('uses an independently activated runtime on the next connection and refreshes its catalog', async () => {
    const codexHome = path.join(userDataPath, 'codex-subscription')
    await mkdir(codexHome, { recursive: true })
    const cachePath = path.join(codexHome, 'models_cache.json')
    await writeFile(
      cachePath,
      JSON.stringify({ client_version: '0.155.1', models: [{ slug: 'gpt-5.6-sol', multi_agent_version: 'v2' }] }),
      'utf8'
    )
    const active = { path: path.join(directory, 'versions/0.155.1/bin/codex'), version: '0.155.1' }
    const leases: string[] = []
    // Record the requested managed executable while the Node fixture plays the app-server.
    const connectVersioned = vi.fn(async (options: CodexAppServerConnectOptions) => {
      connectOptions.push(options)
      return CodexAppServerClient.connect({ ...options, binaryPath: process.execPath, binaryArgs: [fixturePath] })
    })
    await manager?.dispose()
    manager = new CodexSubscriptionManager({
      resolveRuntime: () => runtime(active.path, active.version),
      acquireRuntimeLease: async (runtimePath) => {
        leases.push(runtimePath)
        return { id: 'codex-runtime', path: runtimePath, release: () => undefined }
      },
      connectClient: connectVersioned,
      getUserDataPath: () => userDataPath,
      getAppVersion: () => '9.8.7-test',
    })

    await manager.getStatus()
    // Matching snapshot: a single connection with the neutralized catalog, no refresh.
    expect(connectOptions.map((options) => options.binaryPath)).toEqual([active.path])
    expect(connectOptions[0].binaryArgs).toContain('-c')

    // The update activates a new version; the open connection keeps its lease until it ends.
    active.path = path.join(directory, 'versions/0.156.0/bin/codex')
    active.version = '0.156.0'
    const crash = await manager.request('test/crash').catch((error: unknown) => error)
    expect(crash).toBeInstanceOf(CodexAppServerProcessError)
    await waitImmediate()
    connectVersioned.mockImplementationOnce(async (options: CodexAppServerConnectOptions) => {
      connectOptions.push(options)
      // The new runtime rewrites the snapshot during its catalog refresh window.
      setTimeout(() => {
        void writeFile(
          cachePath,
          JSON.stringify({ client_version: '0.156.0', models: [{ slug: 'gpt-6-sol', multi_agent_version: 'v2' }] }),
          'utf8'
        )
      }, 25)
      return CodexAppServerClient.connect({ ...options, binaryPath: process.execPath, binaryArgs: [fixturePath] })
    })

    await manager.getStatus(true)

    expect(leases).toEqual([
      path.join(directory, 'versions/0.155.1/bin/codex'),
      path.join(directory, 'versions/0.156.0/bin/codex'),
    ])
    const [, refresh, reconnect] = connectOptions
    expect(refresh.binaryPath).toBe(active.path)
    expect(refresh.binaryArgs).not.toContain('-c')
    expect(reconnect.binaryPath).toBe(active.path)
    expect(reconnect.binaryArgs).toContain('-c')
    const override = JSON.parse(await readFile(path.join(codexHome, 'maestrly-model-catalog.json'), 'utf8')) as {
      client_version: string
      models: Array<{ slug: string }>
    }
    expect(override.client_version).toBe('0.156.0')
    expect(override.models.map((model) => model.slug)).toEqual(['gpt-6-sol'])
  })

  it('reconnects without rejected catalogs until cache changes', async () => {
    const codexHome = path.join(userDataPath, 'codex-subscription')
    await mkdir(codexHome, { recursive: true })
    const overridePath = path.join(codexHome, 'maestrly-model-catalog.json')
    await writeFile(
      path.join(codexHome, 'models_cache.json'),
      JSON.stringify({
        client_version: '0.153.4-fixture',
        models: [{ slug: 'gpt-5.6-sol', multi_agent_version: 'v2' }],
      }),
      'utf8'
    )
    // Reproduce catalog-only runtime rejection; startup without flags still works.
    connectClient.mockImplementation(async (options: CodexAppServerConnectOptions) => {
      connectOptions.push(options)
      if (options.binaryArgs?.includes('-c')) {
        throw new CodexAppServerProcessError(
          'Codex app-server exited unexpectedly (code=1, signal=null)',
          { code: 1, signal: null },
          'Error: failed to parse model_catalog_json: missing field `supports_reasoning_summaries`\n'
        )
      }
      return CodexAppServerClient.connect({ ...options, binaryArgs: [fixturePath] })
    })

    const status = await manager!.getStatus()

    // Keep the provider usable even when multi-agent suppression is unavailable.
    expect(status).toMatchObject({ state: 'ready', connected: true, authenticated: true, error: null })
    expect(connectOptions).toHaveLength(2)
    expect(connectOptions[0].binaryArgs).toContain('-c')
    expect(connectOptions[1].binaryArgs).toEqual([
      'app-server',
      '--disable',
      'multi_agent',
      '--disable',
      'multi_agent_v2',
      '--disable',
      'apps',
      '--disable',
      'plugins',
      '--disable',
      'tool_suggest',
    ])
    await expect(stat(overridePath)).rejects.toMatchObject({ code: 'ENOENT' })

    const client = await manager!.getClient()
    await manager!.request('test/crash').catch(() => undefined)
    await client.waitForExit()
    await waitImmediate()
    await manager!.getClient()

    // Unchanged caches must not repeat failed process startup.
    expect(connectOptions).toHaveLength(3)
    expect(connectOptions[2].binaryArgs).not.toContain('-c')
    await expect(stat(overridePath)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('includes the stderr line explaining app-server death in the error', async () => {
    manager = new CodexSubscriptionManager({
      resolveRuntime: () => runtime(process.execPath),
      connectClient: async () => {
        throw new CodexAppServerProcessError(
          'Codex app-server exited unexpectedly (code=1, signal=null)',
          { code: 1, signal: null },
          'WARNING: proceeding anyway\nError: failed to load configuration: missing field `supports_reasoning_summaries`\n'
        )
      },
      getUserDataPath: () => userDataPath,
      getAppVersion: () => '9.8.7-test',
    })

    const status = await manager.getStatus()

    expect(status.state).toBe('error')
    expect(status.error?.message).toContain('exited unexpectedly (code=1')
    expect(status.error?.message).toContain('missing field `supports_reasoning_summaries`')
  })

  it('caches and deduplicates account rate-limit reads', async () => {
    expect(manager!.getRateLimitsSnapshot()).toBeNull()

    const [first, concurrent] = await Promise.all([manager!.getRateLimits(), manager!.getRateLimits()])
    const second = await manager!.getRateLimits()

    expect(first).toMatchObject({
      primary: { usedPercent: 42, windowDurationMins: 60, resetsAt: 1_700_000_000_000 },
      secondary: { usedPercent: 10, resetsAt: 1_700_003_600_000 },
      rateLimitReachedType: null,
      readCount: 1,
    })
    expect(concurrent).toBe(first)
    expect(second).toBe(first)
    expect(manager!.getRateLimitsSnapshot()).toBe(first)

    const refreshed = await manager!.getRateLimits(true)
    expect(refreshed).toMatchObject({ readCount: 2 })
    expect(manager!.getRateLimitsSnapshot()).toBe(refreshed)
  })

  it('merges sparse rate-limit updates and notifies listeners', async () => {
    const updates: unknown[] = []
    const off = manager!.onRateLimitsUpdated((limits) => updates.push(limits))

    const initial = await manager!.getRateLimits()
    expect(initial?.primary?.usedPercent).toBe(42)

    await manager!.request('test/emitRateLimitsUpdated', {
      rateLimits: {
        primary: { usedPercent: 99 },
        rateLimitReachedType: 'primary',
      },
    })
    await vi.waitFor(() => expect(updates.length).toBe(1))

    const merged = manager!.getRateLimitsSnapshot()
    expect(merged).toMatchObject({
      primary: { usedPercent: 99, windowDurationMins: 60, resetsAt: 1_700_000_000_000 },
      secondary: { usedPercent: 10, resetsAt: 1_700_003_600_000 },
      rateLimitReachedType: 'primary',
      readCount: 1,
    })
    expect(updates[0]).toBe(merged)
    off()
  })

  it('invalidates rate caches after account updates', async () => {
    const first = await manager!.getRateLimits()
    expect(first).toMatchObject({ readCount: 1 })
    expect(manager!.getRateLimitsSnapshot()).toBe(first)

    await manager!.request('test/emitAccountUpdated', { authMode: null, planType: null })
    await vi.waitFor(() => expect(manager!.getRateLimitsSnapshot()).toBeNull())

    const second = await manager!.getRateLimits()
    expect(second).toMatchObject({ readCount: 2 })
  })

  it('fails open when runtime rate-limit RPC is missing', async () => {
    let resolveExit!: (exit: { code: number | null; signal: NodeJS.Signals | null }) => void
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
      resolveExit = resolve
    })
    const notificationListeners = new Set<(notification: CodexNotification) => void>()
    const fakeClient = {
      state: 'ready' as const,
      failure: null,
      onNotification: (listener: (notification: CodexNotification) => void) => {
        notificationListeners.add(listener)
        return () => notificationListeners.delete(listener)
      },
      waitForExit: () => exited,
      request: async (method: string) => {
        if (method === 'account/rateLimits/read') {
          throw new CodexAppServerRpcError('Method not found', -32601, method, 1)
        }
        throw new CodexAppServerRpcError(`Unexpected method ${method}`, -32601, method, 1)
      },
      close: async () => {
        resolveExit({ code: 0, signal: null })
      },
      abort: () => {
        resolveExit({ code: null, signal: 'SIGTERM' })
      },
    }

    await manager?.dispose()
    manager = new CodexSubscriptionManager({
      resolveRuntime: () => runtime(process.execPath),
      connectClient: async () => fakeClient as unknown as CodexAppServerClient,
      getUserDataPath: () => userDataPath,
      getAppVersion: () => '9.8.7-test',
    })

    await expect(manager.getRateLimits()).resolves.toBeNull()
    await expect(manager.getRateLimits(true)).resolves.toBeNull()
    expect(manager.getRateLimitsSnapshot()).toBeNull()
  })

  it('closes a half-open failover probe on the first model output of its account', async () => {
    const { getSubscriptionFailoverRouter, resetSubscriptionFailoverRouterForTests } = await import(
      '../../src/main/chat/subscription-failover/router'
    )
    resetSubscriptionFailoverRouterForTests()
    const router = getSubscriptionFailoverRouter()
    const providerId = 'builtin_codex_subscription@acc_slot'
    const notificationListeners = new Set<(notification: CodexNotification) => void>()
    const emit = (notification: CodexNotification) => {
      for (const listener of notificationListeners) listener(notification)
    }
    const fakeClient = {
      state: 'ready' as const,
      failure: null,
      onNotification: (listener: (notification: CodexNotification) => void) => {
        notificationListeners.add(listener)
        return () => notificationListeners.delete(listener)
      },
      waitForExit: () => new Promise(() => {}),
      request: async (method: string) => {
        throw new CodexAppServerRpcError(`Unexpected method ${method}`, -32601, method, 1)
      },
      close: async () => {},
      abort: () => {},
    }
    await manager?.dispose()
    manager = new CodexSubscriptionManager({
      accountId: 'acc_slot',
      resolveRuntime: () => runtime(process.execPath),
      connectClient: async () => fakeClient as unknown as CodexAppServerClient,
      getUserDataPath: () => userDataPath,
      getAppVersion: () => '9.8.7-test',
    })
    await manager.getClient()
    const now = Date.now()
    router.markExhausted(providerId, { reason: 'quota', source: 'structured-error', resetsAt: now - 1, now: now - 2 })
    expect(router.tryAdmit(providerId, now).ok).toBe(true)

    emit({ method: 'item/started', params: { threadId: 't', turnId: 'u', item: { type: 'userMessage', id: 'm' } } })
    emit({ method: 'thread/tokenUsage/updated', params: { tokenUsage: { last: { outputTokens: 0 } } } })
    emit({ method: 'error', params: { error: { message: 'usage limit' } } })
    expect(router.getHealth(providerId).state).toBe('half-open')

    emit({ method: 'item/started', params: { threadId: 't', turnId: 'u', item: { type: 'reasoning', id: 'r' } } })
    expect(router.getHealth(providerId).state).toBe('available')
    expect(router.getHealth('builtin_codex_subscription').state).toBe('unknown')
    resetSubscriptionFailoverRouterForTests()
  })

  it('isolates rate caches by account', async () => {
    const connectA = vi.fn(async (options: CodexAppServerConnectOptions) => {
      return CodexAppServerClient.connect({ ...options, binaryArgs: [fixturePath] })
    })
    const connectB = vi.fn(async (options: CodexAppServerConnectOptions) => {
      return CodexAppServerClient.connect({ ...options, binaryArgs: [fixturePath] })
    })

    const managerA = new CodexSubscriptionManager({
      accountId: 'acct-a',
      resolveRuntime: () => runtime(process.execPath),
      connectClient: connectA,
      getUserDataPath: () => userDataPath,
      getAppVersion: () => '9.8.7-test',
    })
    const managerB = new CodexSubscriptionManager({
      accountId: 'acct-b',
      resolveRuntime: () => runtime(process.execPath),
      connectClient: connectB,
      getUserDataPath: () => userDataPath,
      getAppVersion: () => '9.8.7-test',
    })

    try {
      const [limitsA, limitsB] = await Promise.all([managerA.getRateLimits(), managerB.getRateLimits()])
      expect(limitsA).toMatchObject({ readCount: 1 })
      expect(limitsB).toMatchObject({ readCount: 1 })
      expect(limitsA).not.toBe(limitsB)
      expect(managerA.getRateLimitsSnapshot()).toBe(limitsA)
      expect(managerB.getRateLimitsSnapshot()).toBe(limitsB)
      expect(managerA.codexHome).not.toBe(managerB.codexHome)

      await managerA.request('test/emitRateLimitsUpdated', { rateLimits: { primary: { usedPercent: 88 } } })
      await vi.waitFor(() => expect(managerA.getRateLimitsSnapshot()?.primary?.usedPercent).toBe(88))
      expect(managerB.getRateLimitsSnapshot()?.primary?.usedPercent).toBe(42)
    } finally {
      await managerA.dispose()
      await managerB.dispose()
    }
  })

  it('bypasses status cache without forcing OAuth token refresh when refreshToken is false', async () => {
    const readAccountCalls: Array<{ refreshToken?: boolean }> = []
    let readCount = 0
    const fakeClient = {
      state: 'ready' as const,
      failure: null,
      isBusy: false,
      notificationListenerCount: 1,
      readAccount: vi.fn(async (params: { refreshToken?: boolean } = {}) => {
        readAccountCalls.push(params)
        readCount += 1
        return {
          account: {
            type: 'chatgpt' as const,
            email: `${params.refreshToken ? 'refreshed' : 'local'}-${readCount}@example.com`,
            planType: 'pro' as const,
          },
          requiresOpenaiAuth: true,
        }
      }),
      onNotification: vi.fn(() => () => {}),
      waitForExit: vi.fn(() => new Promise<never>(() => {})),
      close: vi.fn(async () => {}),
    }

    await manager?.dispose()
    manager = new CodexSubscriptionManager({
      resolveRuntime: () => runtime(process.execPath),
      connectClient: async () => fakeClient as unknown as CodexAppServerClient,
      getUserDataPath: () => userDataPath,
      getAppVersion: () => '9.8.7-test',
    })

    const initial = await manager.getStatus()
    expect(initial.account).toMatchObject({ email: 'local-1@example.com' })

    const bypassed = await manager.getStatus({ force: true, refreshToken: false })
    expect(bypassed.account).toMatchObject({ email: 'local-2@example.com' })

    const explicitRefresh = await manager.getStatus({ force: true, refreshToken: true })
    expect(explicitRefresh.account).toMatchObject({ email: 'refreshed-3@example.com' })
    expect(readAccountCalls).toEqual([{ refreshToken: false }, { refreshToken: false }, { refreshToken: true }])
  })

  it('recycles an idle degraded app-server and retries once on account/read timeout', async () => {
    const closeFirst = vi.fn(async () => {})
    const firstClient = {
      state: 'ready' as const,
      failure: null,
      isBusy: false,
      pid: 1001,
      startedAt: Date.now() - 5_000,
      threadsStarted: 12,
      notificationListenerCount: 1,
      readAccount: vi.fn(async () => {
        throw new CodexAppServerTimeoutError('account/read', 30_000)
      }),
      onNotification: vi.fn(() => () => {}),
      waitForExit: vi.fn(() => new Promise<never>(() => {})),
      close: closeFirst,
    }
    const secondClient = {
      state: 'ready' as const,
      failure: null,
      isBusy: false,
      pid: 1002,
      startedAt: Date.now(),
      threadsStarted: 0,
      notificationListenerCount: 1,
      readAccount: vi.fn(async () => ({
        account: { type: 'chatgpt' as const, email: 'recovered@example.com', planType: 'pro' as const },
        requiresOpenaiAuth: true,
      })),
      onNotification: vi.fn(() => () => {}),
      waitForExit: vi.fn(() => new Promise<never>(() => {})),
      close: vi.fn(async () => {}),
    }
    const connect = vi
      .fn()
      .mockResolvedValueOnce(firstClient as unknown as CodexAppServerClient)
      .mockResolvedValueOnce(secondClient as unknown as CodexAppServerClient)

    await manager?.dispose()
    manager = new CodexSubscriptionManager({
      resolveRuntime: () => runtime(process.execPath),
      connectClient: connect,
      getUserDataPath: () => userDataPath,
      getAppVersion: () => '9.8.7-test',
    })

    const status = await manager.getStatus({ force: true, refreshToken: false })
    expect(status).toMatchObject({
      state: 'ready',
      authenticated: true,
      account: { type: 'chatgpt', email: 'recovered@example.com', planType: 'pro' },
    })
    expect(closeFirst).toHaveBeenCalledTimes(1)
    expect(connect).toHaveBeenCalledTimes(2)
    expect(chatDiag).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'codex-subscription-client-recycled',
        reason: 'account-read-timeout',
        pid: 1001,
        threadsStarted: 12,
      })
    )
  })

  it('does not kill a busy app-server on account/read timeout and does not poison the status cache', async () => {
    const closeBusy = vi.fn(async () => {})
    const readAccount = vi
      .fn()
      .mockRejectedValueOnce(new CodexAppServerTimeoutError('account/read', 30_000))
      .mockResolvedValueOnce({
        account: { type: 'chatgpt' as const, email: 'healthy@example.com', planType: 'pro' as const },
        requiresOpenaiAuth: true,
      })
    const busyClient = {
      state: 'ready' as const,
      failure: null,
      isBusy: true,
      notificationListenerCount: 2,
      readAccount,
      onNotification: vi.fn(() => () => {}),
      waitForExit: vi.fn(() => new Promise<never>(() => {})),
      close: closeBusy,
    }
    const connect = vi.fn(async () => busyClient as unknown as CodexAppServerClient)

    await manager?.dispose()
    manager = new CodexSubscriptionManager({
      resolveRuntime: () => runtime(process.execPath),
      connectClient: connect,
      getUserDataPath: () => userDataPath,
      getAppVersion: () => '9.8.7-test',
    })

    const failed = await manager.getStatus({ force: true, refreshToken: false })
    expect(failed.state).toBe('error')
    expect(failed.error?.message).toContain('timed out after 30000ms')
    expect(closeBusy).not.toHaveBeenCalled()
    // Error status must not be cached so the next non-forced read recovers cleanly.
    expect(manager.getStatusSnapshot()).toBeNull()

    const recovered = await manager.getStatus()
    expect(recovered).toMatchObject({
      state: 'ready',
      authenticated: true,
      account: { email: 'healthy@example.com' },
    })
    expect(manager.getStatusSnapshot()).toBe(recovered)
  })

  it('recycles an idle app-server and retries once on model/list timeout', async () => {
    const closeFirst = vi.fn(async () => {})
    const firstClient = {
      state: 'ready' as const,
      failure: null,
      isBusy: false,
      notificationListenerCount: 1,
      request: vi.fn(async () => {
        throw new CodexAppServerTimeoutError('model/list', 30_000)
      }),
      onNotification: vi.fn(() => () => {}),
      waitForExit: vi.fn(() => new Promise<never>(() => {})),
      close: closeFirst,
    }
    const secondClient = {
      state: 'ready' as const,
      failure: null,
      isBusy: false,
      notificationListenerCount: 1,
      request: vi.fn(async () => ({
        data: [{ id: 'gpt-6-luna', model: 'gpt-6-luna', displayName: 'Luna', inputModalities: ['text'] }],
        nextCursor: null,
      })),
      onNotification: vi.fn(() => () => {}),
      waitForExit: vi.fn(() => new Promise<never>(() => {})),
      close: vi.fn(async () => {}),
    }
    const connect = vi
      .fn()
      .mockResolvedValueOnce(firstClient as unknown as CodexAppServerClient)
      .mockResolvedValueOnce(secondClient as unknown as CodexAppServerClient)

    await manager?.dispose()
    manager = new CodexSubscriptionManager({
      resolveRuntime: () => runtime(process.execPath),
      connectClient: connect,
      getUserDataPath: () => userDataPath,
      getAppVersion: () => '9.8.7-test',
    })

    const models = await manager.listModels(true)
    expect(models.map((m) => m.id)).toEqual(['gpt-6-luna'])
    expect(closeFirst).toHaveBeenCalledTimes(1)
    expect(connect).toHaveBeenCalledTimes(2)
  })

  it('preventively recycles an idle app-server once thread count or age thresholds are reached', async () => {
    let clock = 1_000_000
    const makeFakeClient = (pid: number) => {
      const client = {
        state: 'ready' as const,
        failure: null,
        isBusy: false,
        pid,
        startedAt: clock,
        threadsStarted: 0,
        notificationListenerCount: 1,
        onNotification: vi.fn(() => () => {}),
        waitForExit: vi.fn(() => new Promise<never>(() => {})),
        close: vi.fn(async () => {}),
      }
      return client
    }
    const c1 = makeFakeClient(2001)
    const c2 = makeFakeClient(2002)
    const c3 = makeFakeClient(2003)
    const connect = vi
      .fn()
      .mockResolvedValueOnce(c1 as unknown as CodexAppServerClient)
      .mockResolvedValueOnce(c2 as unknown as CodexAppServerClient)
      .mockResolvedValueOnce(c3 as unknown as CodexAppServerClient)

    await manager?.dispose()
    manager = new CodexSubscriptionManager({
      resolveRuntime: () => runtime(process.execPath),
      connectClient: connect,
      getUserDataPath: () => userDataPath,
      getAppVersion: () => '9.8.7-test',
      maxClientThreads: 5,
      maxClientAgeMs: 60_000,
      idleRecycleDelayMs: 60_000,
      now: () => clock,
    })

    expect(await manager.getClient()).toBe(c1)
    // Threshold reached while busy -> must not recycle yet.
    c1.threadsStarted = 5
    c1.isBusy = true
    expect(await manager.getClient()).toBe(c1)
    expect(c1.close).not.toHaveBeenCalled()

    // Once idle, next getClient recycles c1 cleanly before handing out c2.
    c1.isBusy = false
    expect(await manager.getClient()).toBe(c2)
    expect(c1.close).toHaveBeenCalledTimes(1)

    // Age threshold also triggers preventive recycle when idle.
    c2.startedAt = clock
    clock += 60_001
    expect(await manager.getClient()).toBe(c3)
    expect(c2.close).toHaveBeenCalledTimes(1)
  })
})
