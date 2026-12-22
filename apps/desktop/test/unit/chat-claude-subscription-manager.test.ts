import path from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  ClaudeSubscriptionManager,
  isCompatibleClaudeCodeVersion,
  parseClaudeAuthStatus,
  type ClaudeSubscriptionManagerDependencies,
} from '../../src/main/chat/claude-agent-sdk/manager'
import { claudeSubscriptionRuntimeEnvironment } from '../../src/main/chat/claude-agent-sdk/runtime-env'

vi.mock('../../src/main/chat/model-meta', () => ({
  listCatalogProviderModelIds: vi.fn(async () => []),
}))
vi.mock('../../src/main/store', () => ({
  getAppSetting: vi.fn(() => null),
  setAppSetting: vi.fn(),
}))
import { listCatalogProviderModelIds } from '../../src/main/chat/model-meta'
import { resetClaudeRemoteCatalogForTests } from '../../src/main/chat/claude-agent-sdk/model-catalog'

const bundledIds = ['claude-fable-5-2', 'claude-haiku-5-5', 'claude-opus-5-6', 'claude-sonnet-5-6']
beforeEach(() => {
  resetClaudeRemoteCatalogForTests()
  vi.mocked(listCatalogProviderModelIds).mockReset().mockResolvedValue([])
})

function fixture(overrides: Partial<ClaudeSubscriptionManagerDependencies> = {}) {
  const files = new Map<string, string>([
    [
      path.join('/home/test', '.claude', '.claude.json'),
      JSON.stringify({
        userID: 'keychain-selector-only',
        oauthAccount: { accessToken: 'must-not-copy' },
        apiKey: 'must-not-copy',
        theme: 'dark',
      }),
    ],
  ])
  const processCalls: string[][] = []
  let authenticated = true
  let authAccount: Record<string, unknown> = {
    email: 'dev@example.com',
    orgId: 'org-1',
    orgName: 'Engineering',
    subscriptionType: 'max',
    authMethod: 'claude.ai',
    apiProvider: 'firstParty',
  }
  const dependencies: ClaudeSubscriptionManagerDependencies = {
    getUserDataPath: () => '/tmp/maestrly',
    getHomeDirectory: () => '/home/test',
    getProcessEnvironment: () => ({
      PATH: '/safe/bin',
      HOME: '/home/test',
      HTTPS_PROXY: 'https://proxy.example',
      SSL_CERT_FILE: '/safe/ca.pem',
      ANTHROPIC_API_KEY: 'must-not-reach-claude',
      ANTHROPIC_BASE_URL: 'https://billing.example',
      CLAUDE_CODE_OAUTH_TOKEN: 'must-not-reach-claude',
      AWS_SECRET_ACCESS_KEY: 'must-not-reach-claude',
    }),
    resolveExecutable: () => '/safe/bin/claude',
    forgetExecutable: vi.fn(),
    retainExecutable: () => null,
    ensureDirectory: vi.fn(async () => {}),
    removeDirectory: vi.fn(async (directory) => {
      for (const file of [...files.keys()]) {
        if (file === directory || file.startsWith(`${directory}${path.sep}`)) files.delete(file)
      }
    }),
    readTextFile: vi.fn(async (file) => {
      const value = files.get(file)
      if (value === undefined) throw Object.assign(new Error('missing'), { code: 'ENOENT' })
      return value
    }),
    writePrivateFile: vi.fn(async (file, contents) => {
      if (files.has(file)) throw Object.assign(new Error('exists'), { code: 'EEXIST' })
      files.set(file, contents)
    }),
    runProcess: vi.fn(async (_executable, args, options) => {
      processCalls.push(args)
      expect(options.env).not.toHaveProperty('ANTHROPIC_API_KEY')
      expect(options.env).not.toHaveProperty('ANTHROPIC_BASE_URL')
      expect(options.env).not.toHaveProperty('CLAUDE_CODE_OAUTH_TOKEN')
      if (args[0] === '--version') return { exitCode: 0, stdout: '2.1.263 (Claude Code)', stderr: '' }
      if (args.join(' ') === 'auth status --json') {
        return {
          exitCode: 0,
          stdout: authenticated
            ? JSON.stringify({ loggedIn: true, ...authAccount })
            : JSON.stringify({ loggedIn: false }),
          stderr: '',
        }
      }
      if (args.join(' ') === 'auth login --claudeai') {
        authenticated = true
        return { exitCode: 0, stdout: '', stderr: '' }
      }
      throw new Error(`Unexpected subprocess: ${args.join(' ')}`)
    }),
    spawnLogin: vi.fn(() => {
      throw new Error('interactive login not expected')
    }),
    queryFactory: vi.fn(() => {
      throw new Error('query not expected')
    }),
    deleteSession: vi.fn(async () => {}),
    pause: vi.fn(async () => {}),
    ...overrides,
  }
  return {
    manager: new ClaudeSubscriptionManager(dependencies),
    dependencies,
    files,
    processCalls,
    setAuthenticated(value: boolean) {
      authenticated = value
    },
    setAuthAccount(patch: Record<string, unknown>) {
      authAccount = { ...authAccount, ...patch }
    },
  }
}

describe('Claude subscription manager', () => {
  it('allows only operational environment and pins the isolated runtime flags', () => {
    expect(
      claudeSubscriptionRuntimeEnvironment('/private/claude-profile', {
        PATH: '/safe/bin',
        HOME: '/home/test',
        HTTPS_PROXY: 'https://proxy.example',
        NODE_EXTRA_CA_CERTS: '/safe/ca.pem',
        ANTHROPIC_API_KEY: 'private-api-key',
        ANTHROPIC_BASE_URL: 'https://billing.example',
        CLAUDE_CODE_OAUTH_TOKEN: 'private-oauth',
        AWS_ACCESS_KEY_ID: 'private-aws',
      })
    ).toEqual({
      PATH: '/safe/bin',
      HOME: '/home/test',
      HTTPS_PROXY: 'https://proxy.example',
      NODE_EXTRA_CA_CERTS: '/safe/ca.pem',
      CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
      ENABLE_CLAUDEAI_MCP_SERVERS: 'false',
      DISABLE_AUTOUPDATER: '1',
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION: 'false',
      CLAUDE_AGENT_SDK_CLIENT_APP: 'maestrly/0.0.1',
      CLAUDE_CONFIG_DIR: '/private/claude-profile',
    })
  })

  it('copies only the non-secret Keychain selector and normalizes account identity', async () => {
    const { manager, files } = fixture()

    const status = await manager.status({ refresh: true })

    const isolated = files.get(path.join('/tmp/maestrly', 'claude-agent-sdk', '.claude.json')) ?? ''
    expect(JSON.parse(isolated)).toEqual({ userID: 'keychain-selector-only' })
    expect(isolated).not.toContain('must-not-copy')
    expect(status).toMatchObject({
      state: 'ready',
      available: true,
      authenticated: true,
      account: {
        email: 'dev@example.com',
        organizationId: 'org-1',
        organizationName: 'Engineering',
        subscriptionType: 'max',
      },
      accountEpoch: 1,
      cliVersion: '2.1.263',
      sdkVersion: '0.3.354',
    })
    expect(status.accountFingerprint).toMatch(/^sha256:[a-f0-9]{64}$/)
    expect(JSON.stringify(status)).not.toContain('keychain-selector-only')
  })

  it('logs out locally without invoking the shared Claude CLI logout', async () => {
    const { manager, processCalls, files, setAuthenticated } = fixture()
    await manager.status({ refresh: true })
    setAuthenticated(false)

    const result = await manager.logout()

    expect(result.ok).toBe(true)
    expect(result.status.authenticated).toBe(false)
    expect(processCalls).not.toContainEqual(['auth', 'logout'])
    expect(files.has(path.join('/tmp/maestrly', 'claude-agent-sdk', '.maestrly-signed-out'))).toBe(true)
    expect(files.has(path.join('/tmp/maestrly', 'claude-agent-sdk', '.claude.json'))).toBe(false)
  })

  it('rejects incompatible CLI releases and parses signed-out status', async () => {
    expect(isCompatibleClaudeCodeVersion('2.1.258')).toBe(false)
    expect(isCompatibleClaudeCodeVersion('2.1.263')).toBe(true)
    expect(isCompatibleClaudeCodeVersion('2.2.0')).toBe(true)
    expect(isCompatibleClaudeCodeVersion('2.1.257')).toBe(false)
    expect(isCompatibleClaudeCodeVersion('3.0.0')).toBe(false)
    expect(parseClaudeAuthStatus('{"loggedIn":false}')).toEqual({
      authenticated: false,
      account: null,
    })

    const { manager } = fixture({
      runProcess: vi.fn(async (_executable, args) =>
        args[0] === '--version'
          ? { exitCode: 0, stdout: '2.1.100', stderr: '' }
          : { exitCode: 0, stdout: '{"loggedIn":true}', stderr: '' }
      ),
    })
    await expect(manager.status({ refresh: true })).resolves.toMatchObject({
      state: 'unavailable',
      authenticated: false,
      cliVersion: '2.1.100',
      error: expect.stringContaining('2.1.263'),
      errorCode: 'claude-code-incompatible',
    })
  })

  it('tells a missing Claude Code apart from other unavailable states', async () => {
    const missing = fixture({
      runProcess: vi.fn(async () => {
        throw Object.assign(new Error('spawn claude ENOENT'), { code: 'ENOENT' })
      }),
    })
    await expect(missing.manager.status({ refresh: true })).resolves.toMatchObject({
      state: 'unavailable',
      error: 'Claude Code is not installed.',
      errorCode: 'claude-code-not-installed',
    })

    const unreadable = fixture({
      runProcess: vi.fn(async () => ({ exitCode: 127, stdout: '', stderr: 'claude: command not found' })),
    })
    await expect(unreadable.manager.status({ refresh: true })).resolves.toMatchObject({
      state: 'unavailable',
      errorCode: 'claude-code-not-installed',
    })

    const failing = fixture({
      runProcess: vi.fn(async () => {
        throw Object.assign(new Error('permission denied'), { code: 'EACCES' })
      }),
    })
    const status = await failing.manager.status({ refresh: true })
    expect(status.state).toBe('unavailable')
    expect(status.errorCode).toBeUndefined()
  })

  it('fails closed for API/cloud backends and runtime API-key sources', () => {
    expect(() =>
      parseClaudeAuthStatus(
        JSON.stringify({
          loggedIn: true,
          email: 'dev@example.com',
          subscriptionType: 'api',
          authMethod: 'api_key',
          apiProvider: 'firstParty',
        })
      )
    ).toThrow('not a verifiable Claude.ai subscription')
    expect(() =>
      parseClaudeAuthStatus(
        JSON.stringify({
          loggedIn: true,
          orgId: 'cloud-org',
          subscriptionType: 'enterprise',
          authMethod: 'external',
          apiProvider: 'bedrock',
        })
      )
    ).toThrow('not a verifiable Claude.ai subscription')

    const { manager } = fixture()
    expect(() =>
      manager.assertSubscriptionRuntimeAccount({
        apiProvider: 'firstParty',
        apiKeySource: 'ANTHROPIC_API_KEY',
      })
    ).toThrow('non-subscription backend')
    expect(() => manager.assertSubscriptionRuntimeAccount({ apiProvider: 'gateway' })).toThrow(
      'non-subscription backend'
    )
    expect(() => manager.assertSubscriptionRuntimeAccount({ apiProvider: 'firstParty', apiKeySource: 'user' })).toThrow(
      'non-subscription backend'
    )
    // The SDK's own names for "no API key" are not a key.
    for (const apiKeySource of ['none', 'oauth']) {
      expect(() => manager.assertSubscriptionRuntimeAccount({ apiProvider: 'firstParty', apiKeySource })).not.toThrow()
    }
  })

  it('admits a Claude.ai login whose plan Claude Code does not report', () => {
    expect(
      parseClaudeAuthStatus(
        JSON.stringify({ loggedIn: true, email: 'dev@example.com', authMethod: 'claude.ai', apiProvider: 'firstParty' })
      )
    ).toMatchObject({ authenticated: true, account: { email: 'dev@example.com', subscriptionType: null } })
  })

  it('keeps the account identity when only its plan or organization name changes', async () => {
    const { manager, setAuthAccount } = fixture()
    const before = await manager.status({ refresh: true })

    setAuthAccount({ subscriptionType: 'ultra', orgName: 'Renamed' })
    const relabelled = await manager.status({ refresh: true })
    expect(relabelled.account).toMatchObject({ subscriptionType: 'ultra', organizationName: 'Renamed' })
    expect(relabelled.accountFingerprint).toBe(before.accountFingerprint)
    expect(relabelled.accountEpoch).toBe(before.accountEpoch)

    setAuthAccount({ orgId: 'org-2' })
    const otherOrganization = await manager.status({ refresh: true })
    expect(otherOrganization.accountFingerprint).not.toBe(before.accountFingerprint)
    expect(otherOrganization.accountEpoch).toBe(before.accountEpoch + 1)
  })

  it('proves the initialized runtime account matches the admitted subscription identity', async () => {
    const { manager } = fixture()
    const status = await manager.status({ refresh: true })
    const identity = {
      fingerprint: status.accountFingerprint,
      epoch: status.accountEpoch,
    }

    expect(() =>
      manager.assertSubscriptionRuntimeAccount(
        {
          apiProvider: 'firstParty',
          email: 'dev@example.com',
          organization: 'org-1',
          subscriptionType: 'Claude Max',
        },
        identity
      )
    ).not.toThrow()
    expect(() =>
      manager.assertSubscriptionRuntimeAccount(
        {
          apiProvider: 'firstParty',
          email: 'other@example.com',
          organization: 'org-1',
          subscriptionType: 'Claude Max',
        },
        identity
      )
    ).toThrow('does not match')
  })

  it('proves an account without an email by its organization', async () => {
    const { manager, setAuthAccount } = fixture()
    setAuthAccount({ email: undefined })
    const status = await manager.status({ refresh: true })
    const identity = { fingerprint: status.accountFingerprint, epoch: status.accountEpoch }

    expect(() =>
      manager.assertSubscriptionRuntimeAccount({ apiProvider: 'firstParty', organization: 'Engineering' }, identity)
    ).not.toThrow()
    expect(() =>
      manager.assertSubscriptionRuntimeAccount({ apiProvider: 'firstParty', organization: 'Other' }, identity)
    ).toThrow('does not match')
    expect(() => manager.assertSubscriptionRuntimeAccount({ apiProvider: 'firstParty' }, identity)).toThrow(
      'does not match'
    )
  })

  it('does not treat the plan or the organization name as identity', async () => {
    const { manager } = fixture()
    const status = await manager.status({ refresh: true })
    const identity = { fingerprint: status.accountFingerprint, epoch: status.accountEpoch }

    // Observed live: `auth status` still said `max` while the runtime initialized as `Claude Ultra`.
    expect(() =>
      manager.assertSubscriptionRuntimeAccount(
        {
          apiProvider: 'firstParty',
          email: 'dev@example.com',
          organization: 'org-1',
          subscriptionType: 'Claude Ultra',
        },
        identity
      )
    ).not.toThrow()
    expect(() =>
      manager.assertSubscriptionRuntimeAccount(
        { apiProvider: 'firstParty', email: 'dev@example.com', organization: 'org-1' },
        identity
      )
    ).not.toThrow()
    expect(() =>
      manager.assertSubscriptionRuntimeAccount(
        { apiProvider: 'firstParty', email: 'dev@example.com', organization: 'Engineering (renamed)' },
        identity
      )
    ).not.toThrow()
  })

  it('invalidates the previous identity when a refresh can no longer prove subscription auth', async () => {
    const { manager, dependencies } = fixture()
    const ready = await manager.status({ refresh: true })
    const admitted = {
      fingerprint: ready.accountFingerprint,
      epoch: ready.accountEpoch,
    }
    vi.mocked(dependencies.runProcess).mockImplementation(async (_executable, args) =>
      args[0] === '--version'
        ? { exitCode: 0, stdout: '2.1.263 (Claude Code)', stderr: '' }
        : {
            exitCode: 0,
            stdout: JSON.stringify({
              loggedIn: true,
              orgId: 'cloud-org',
              subscriptionType: 'enterprise',
              authMethod: 'external',
              apiProvider: 'bedrock',
            }),
            stderr: '',
          }
    )

    const invalid = await manager.status({ refresh: true })

    expect(invalid).toMatchObject({
      state: 'error',
      authenticated: false,
      accountFingerprint: null,
      accountEpoch: ready.accountEpoch + 1,
    })
    expect(() => manager.assertAccountIdentity(admitted)).toThrow('account changed')
  })

  it('cancels a queued login before it can remove the isolated profile or start auth login', async () => {
    let releaseVersion!: () => void
    let versionStarted!: () => void
    const versionGate = new Promise<void>((resolve) => {
      releaseVersion = resolve
    })
    const started = new Promise<void>((resolve) => {
      versionStarted = resolve
    })
    const { manager, dependencies, processCalls } = fixture()
    let firstVersion = true
    vi.mocked(dependencies.runProcess).mockImplementation(async (_executable, args) => {
      processCalls.push(args)
      if (args[0] === '--version') {
        if (firstVersion) {
          firstVersion = false
          versionStarted()
          await versionGate
        }
        return { exitCode: 0, stdout: '2.1.263 (Claude Code)', stderr: '' }
      }
      if (args.join(' ') === 'auth status --json') {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            loggedIn: true,
            email: 'dev@example.com',
            subscriptionType: 'max',
            authMethod: 'claude.ai',
            apiProvider: 'firstParty',
          }),
          stderr: '',
        }
      }
      if (args.join(' ') === 'auth login --claudeai') {
        return { exitCode: 0, stdout: '', stderr: '' }
      }
      throw new Error(`Unexpected subprocess: ${args.join(' ')}`)
    })

    const statusPending = manager.status({ refresh: true })
    await started
    const loginPending = manager.login()
    expect(() =>
      manager.createQuery({
        prompt: '',
      })
    ).toThrow('authentication is changing')
    manager.cancelLogin()
    releaseVersion()
    await statusPending
    const result = await loginPending

    expect(result).toMatchObject({ ok: false, error: 'Claude login was cancelled.' })
    expect(processCalls).not.toContainEqual(['auth', 'login', '--claudeai'])
  })

  it('gives up a sign-in whose browser callback never arrives and frees the profile', async () => {
    const { manager, dependencies } = fixture()
    const runProcess = vi.mocked(dependencies.runProcess).getMockImplementation()!
    let loginSignal: AbortSignal | undefined
    vi.mocked(dependencies.runProcess).mockImplementation(async (executable, args, options) => {
      if (args.join(' ') !== 'auth login --claudeai') return runProcess(executable, args, options)
      loginSignal = options.signal
      return new Promise((_resolve, reject) => {
        options.signal?.addEventListener('abort', () =>
          reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
        )
      })
    })

    await expect(manager.login(undefined, { totalTimeoutMs: 20 })).resolves.toMatchObject({
      ok: false,
      error: 'Claude login did not complete.',
    })
    expect(loginSignal?.aborted).toBe(true)
    await expect(manager.status({ refresh: true })).resolves.toMatchObject({ state: 'ready' })
  })

  it('deletes sessions with an explicit isolated environment without mutating process.env', async () => {
    const ambient = process.env.CLAUDE_CONFIG_DIR
    const deleteSession = vi.fn(async (_sessionId, options) => {
      expect(process.env.CLAUDE_CONFIG_DIR).toBe(ambient)
      expect(options).toMatchObject({
        dir: '/repo',
        configDirectory: path.join('/tmp/maestrly', 'claude-agent-sdk'),
        environment: {
          CLAUDE_CONFIG_DIR: path.join('/tmp/maestrly', 'claude-agent-sdk'),
        },
      })
    })
    const { manager } = fixture({ deleteSession })

    await manager.deleteManagedSession('session-1', '/repo')

    expect(deleteSession).toHaveBeenCalledOnce()
    expect(process.env.CLAUDE_CONFIG_DIR).toBe(ambient)
  })

  it('wipes into an explicit signed-out profile so status cannot bootstrap Keychain again', async () => {
    const { manager, files } = fixture()
    await manager.status({ refresh: true })

    await manager.wipe()

    expect(files.has(path.join('/tmp/maestrly', 'claude-agent-sdk', '.maestrly-signed-out'))).toBe(true)
    expect(files.has(path.join('/tmp/maestrly', 'claude-agent-sdk', '.claude.json'))).toBe(false)
  })
  it('unions SDK seeds with public discovery while preserving account-aware rows on collisions', async () => {
    vi.mocked(listCatalogProviderModelIds).mockResolvedValue(['claude-opus-4-8', 'claude-sonnet-4-8'])
    const accountModel = {
      value: 'claude-opus-4-8',
      displayName: 'Account-specific Opus',
      supportsEffort: true,
      supportedEffortLevels: ['low', 'high'],
    }
    // Measured against the live runtime: the harness answers with its default list plus the session's own
    // model. A single seedless probe therefore hides Fable and the non-1M Opus entirely.
    const BASE = [
      { value: 'default', displayName: 'Default (recommended)' },
      { value: 'opus[1m]', displayName: 'Opus (1M context)' },
      { value: 'sonnet', displayName: 'Sonnet' },
      { value: 'haiku', displayName: 'Haiku' },
      accountModel,
    ]
    const seeds: (string | undefined)[] = []
    let activeProbes = 0
    let maxActiveProbes = 0
    const queryFactory = vi.fn((params: { options?: { model?: string } }) => {
      const seed = params.options?.model
      seeds.push(seed)
      activeProbes += 1
      maxActiveProbes = Math.max(maxActiveProbes, activeProbes)
      return {
        initializationResult: async () => ({
          account: {
            apiProvider: 'firstParty',
            email: 'dev@example.com',
            organization: 'org-1',
            subscriptionType: 'max',
          },
        }),
        supportedModels: async () => (seed ? [...BASE, { value: seed, displayName: seed }] : [...BASE]),
        close: vi.fn(() => {
          activeProbes -= 1
        }),
      }
    })
    const { manager } = fixture({ queryFactory: queryFactory as never })

    const [models, concurrentModels] = await Promise.all([manager.listModels(), manager.listModels()])

    expect(seeds).toEqual([undefined, 'fable', 'opus'])
    expect(maxActiveProbes).toBe(1)
    expect(models.map((model) => model.value)).toEqual([
      'default',
      'opus[1m]',
      'sonnet',
      'haiku',
      'claude-opus-4-8',
      'fable',
      'opus',
      'claude-sonnet-4-8',
    ])
    expect(models.find((model) => model.value === 'claude-opus-4-8')).toEqual(accountModel)
    expect(models.filter((model) => model.value === 'claude-opus-4-8')).toHaveLength(1)
    expect(models.find((model) => model.value === 'claude-sonnet-4-8')).toMatchObject({
      resolvedModel: 'claude-sonnet-4-8',
      displayName: 'Sonnet 4 8',
    })
    expect(concurrentModels).toEqual(models)
    // Second call is served from cache: three subprocesses per model list would be paid on every render.
    await manager.listModels()
    expect(queryFactory).toHaveBeenCalledTimes(3)

    // A status refresh validates auth, but does not throw away the capability catalog.
    await manager.status({ refresh: true })
    await manager.listModels()
    expect(queryFactory).toHaveBeenCalledTimes(3)

    // Forced refresh bypasses completed caches and reruns three probes without identity changes.
    await manager.listModels(undefined, true)
    expect(queryFactory).toHaveBeenCalledTimes(6)
  })

  it('reads official usage with cache and single-flight, then invalidates it on identity teardown', async () => {
    const response = {
      rate_limits_available: true,
      rate_limits: {
        five_hour: { utilization: 34, resets_at: '2026-08-29T18:00:00Z' },
        seven_day: { utilization: 12, resets_at: '2026-09-03T08:00:00Z' },
      },
    }
    const usage = vi.fn(async () => response)
    const close = vi.fn()
    const promptStates: Array<{ completed: boolean; done: Promise<void> }> = []
    const queryFactory = vi.fn(
      (params: { prompt: AsyncIterable<unknown>; options?: { env?: Record<string, string> } }) => {
        expect(params.options?.env).not.toHaveProperty('CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC')
        const state = { completed: false, done: Promise.resolve() }
        state.done = (async () => {
          for await (const _message of params.prompt) {
            // The control probe intentionally yields no model messages.
          }
          state.completed = true
        })()
        promptStates.push(state)
        return {
          initializationResult: async () => ({
            account: {
              apiProvider: 'firstParty',
              email: 'dev@example.com',
              organization: 'org-1',
              subscriptionType: 'max',
            },
          }),
          usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: async () => {
            expect(state.completed).toBe(false)
            return usage()
          },
          close,
        }
      }
    )
    const { manager, setAuthenticated } = fixture({ queryFactory: queryFactory as never })

    const [first, concurrent] = await Promise.all([manager.getUsage(), manager.getUsage()])

    expect(first).toBe(response)
    expect(concurrent).toBe(response)
    expect(manager.getUsageSnapshot()).toBe(response)
    expect(queryFactory).toHaveBeenCalledOnce()
    expect(usage).toHaveBeenCalledOnce()
    expect(close).toHaveBeenCalledOnce()
    await Promise.all(promptStates.map((state) => state.done))
    expect(promptStates.every((state) => state.completed)).toBe(true)

    await manager.getUsage()
    expect(queryFactory).toHaveBeenCalledOnce()

    await manager.getUsage(true)
    expect(queryFactory).toHaveBeenCalledTimes(2)
    expect(usage).toHaveBeenCalledTimes(2)
    expect(close).toHaveBeenCalledTimes(2)
    await Promise.all(promptStates.map((state) => state.done))
    expect(promptStates.every((state) => state.completed)).toBe(true)

    setAuthenticated(false)
    await manager.logout()
    expect(manager.getUsageSnapshot()).toBeNull()
  })

  it('closes a failed usage probe and rejects a runtime account that does not match the admitted identity', async () => {
    const close = vi.fn()
    const usage = vi.fn(async () => ({ rate_limits_available: true, rate_limits: {} }))
    const queryFactory = vi.fn(() => ({
      initializationResult: async () => ({
        account: {
          apiProvider: 'firstParty',
          email: 'other@example.com',
          organization: 'org-1',
          subscriptionType: 'max',
        },
      }),
      usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: usage,
      close,
    }))
    const { manager } = fixture({ queryFactory: queryFactory as never })

    await expect(manager.getUsage()).rejects.toThrow('does not match')
    expect(usage).not.toHaveBeenCalled()
    expect(close).toHaveBeenCalledOnce()
    expect(manager.getUsageSnapshot()).toBeNull()
  })

  it('keeps listing models when a seed the account cannot reach fails', async () => {
    const queryFactory = vi.fn((params: { options?: { model?: string } }) => ({
      initializationResult: async () => {
        if (params.options?.model === 'fable') throw new Error('model not available for this account')
        return {
          account: {
            apiProvider: 'firstParty',
            email: 'dev@example.com',
            organization: 'org-1',
            subscriptionType: 'max',
          },
        }
      },
      supportedModels: async () => [{ value: params.options?.model ?? 'default', displayName: 'x' }],
      close: vi.fn(),
    }))
    const { manager } = fixture({ queryFactory: queryFactory as never })

    const models = await manager.listModels()

    // One unreachable seed costs that entry, not the whole selector.
    expect(models.map((model) => model.value)).toEqual(['default', 'opus', ...bundledIds])
  })

  it('retains bundled model discovery when every SDK probe fails', async () => {
    const queryFactory = vi.fn(() => ({
      initializationResult: async () => {
        throw new Error('claude runtime unavailable')
      },
      supportedModels: async () => [],
      close: vi.fn(),
    }))
    const { manager } = fixture({ queryFactory: queryFactory as never })

    expect((await manager.listModels()).map((model) => model.value)).toEqual(bundledIds)
    expect(queryFactory).toHaveBeenCalledTimes(3)
  })

  const refreshContention =
    'Failed to refresh OAuth token: another Claude Code process is refreshing it or exited mid-refresh. This is usually transient; retry in a minute, and if it persists close other Claude Code processes or sign in again'
  const runtimeAccount = {
    apiProvider: 'firstParty',
    email: 'dev@example.com',
    organization: 'org-1',
    subscriptionType: 'max',
  }

  it('probes a model seed again after an OAuth refresh contention without requiring a sign-in', async () => {
    let contended = 1
    const queryFactory = vi.fn((params: { options?: { model?: string } }) => ({
      initializationResult: async () => {
        if (params.options?.model === 'opus' && contended-- > 0) throw new Error(refreshContention)
        return { account: runtimeAccount }
      },
      supportedModels: async () => [{ value: params.options?.model ?? 'default', displayName: 'x' }],
      close: vi.fn(),
    }))
    const pause = vi.fn(async (_ms: number) => {})
    const { manager } = fixture({ queryFactory: queryFactory as never, pause })
    const authenticationRequired = vi.fn()
    manager.onAuthenticationRequired(authenticationRequired)

    expect((await manager.listModels()).map((model) => model.value)).toEqual([
      'default',
      'fable',
      'opus',
      ...bundledIds,
    ])
    expect(queryFactory).toHaveBeenCalledTimes(4)
    expect(pause).toHaveBeenCalledOnce()
    expect(pause.mock.calls[0][0]).toBeGreaterThanOrEqual(5_000)
    expect(authenticationRequired).not.toHaveBeenCalled()
    await manager.listModels()
    expect(queryFactory).toHaveBeenCalledTimes(4)
  })

  it('does not cache a model list that a lasting refresh contention cut short', async () => {
    const queryFactory = vi.fn((params: { options?: { model?: string } }) => ({
      initializationResult: async () => {
        if (params.options?.model === 'opus') throw new Error(refreshContention)
        return { account: runtimeAccount }
      },
      supportedModels: async () => [{ value: params.options?.model ?? 'default', displayName: 'x' }],
      close: vi.fn(),
    }))
    const pause = vi.fn(async () => {})
    const { manager } = fixture({ queryFactory: queryFactory as never, pause })
    const authenticationRequired = vi.fn()
    manager.onAuthenticationRequired(authenticationRequired)

    expect((await manager.listModels()).map((model) => model.value)).toEqual(['default', 'fable', ...bundledIds])
    // Default and fable once, opus on its first attempt and on each of the three retries.
    expect(queryFactory).toHaveBeenCalledTimes(6)
    expect(pause).toHaveBeenCalledTimes(3)
    await manager.listModels()
    expect(queryFactory).toHaveBeenCalledTimes(12)
    expect(authenticationRequired).not.toHaveBeenCalled()
    expect((await manager.status()).authenticated).toBe(true)
  })

  it('reads usage again after an OAuth refresh contention', async () => {
    const response = { rate_limits_available: true, rate_limits: {} }
    let contended = 1
    const close = vi.fn()
    const queryFactory = vi.fn(() => ({
      initializationResult: async () => ({ account: runtimeAccount }),
      usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: async () => {
        if (contended-- > 0) throw new Error(refreshContention)
        return response
      },
      close,
    }))
    const pause = vi.fn(async () => {})
    const { manager } = fixture({ queryFactory: queryFactory as never, pause })
    const authenticationRequired = vi.fn()
    manager.onAuthenticationRequired(authenticationRequired)

    await expect(manager.getUsage()).resolves.toBe(response)
    expect(queryFactory).toHaveBeenCalledTimes(2)
    expect(close).toHaveBeenCalledTimes(2)
    expect(pause).toHaveBeenCalledOnce()
    expect(authenticationRequired).not.toHaveBeenCalled()
  })

  it('closes a half-open failover probe on the first model output of any query', async () => {
    const { getSubscriptionFailoverRouter, resetSubscriptionFailoverRouterForTests } = await import(
      '../../src/main/chat/subscription-failover/router'
    )
    resetSubscriptionFailoverRouterForTests()
    const router = getSubscriptionFailoverRouter()
    const providerId = 'builtin_claude_subscription@acc_slot'
    const observed: string[] = []
    const queryFactory = vi.fn(() => ({
      close: vi.fn(),
      async *[Symbol.asyncIterator]() {
        yield { type: 'system', subtype: 'init' }
        observed.push(router.getHealth(providerId).state)
        yield { type: 'assistant', error: 'rate_limit', message: { content: [] } }
        observed.push(router.getHealth(providerId).state)
        yield { type: 'stream_event', event: { type: 'message_start' } }
        observed.push(router.getHealth(providerId).state)
      },
    }))
    const { manager } = fixture({ queryFactory: queryFactory as never, accountId: 'acc_slot' })
    const now = Date.now()
    router.markExhausted(providerId, { reason: 'quota', source: 'structured-error', resetsAt: now - 1, now: now - 2 })
    expect(router.tryAdmit(providerId, now).ok).toBe(true)

    const types: string[] = []
    for await (const message of manager.createQuery({ prompt: '' })) types.push(message.type)

    expect(types).toEqual(['system', 'assistant', 'stream_event'])
    expect(observed).toEqual(['half-open', 'half-open', 'available'])
    expect(router.getHealth('builtin_claude_subscription').state).toBe('unknown')
    resetSubscriptionFailoverRouterForTests()
  })

  it('merges only the allowed conversation shell variables over the runtime environment of one query', () => {
    const queryFactory = vi.fn((_params: { options?: { env?: Record<string, string> } }) => ({ close: vi.fn() }))
    const { manager } = fixture({ queryFactory: queryFactory as never })
    const configDirectory = path.join('/tmp/maestrly', 'claude-agent-sdk')

    manager.createQuery(
      { prompt: '' },
      { shellEnvironment: { DISPLAY: ':3', BROWSER: '/tmp/synthetic-bot-a/browser' } }
    )
    manager.createQuery({ prompt: '' })
    manager.createQuery(
      { prompt: '' },
      {
        shellEnvironment: {
          DISPLAY: ':4',
          PATH: '/tmp/synthetic-evil/bin',
          ANTHROPIC_API_KEY: 'must-not-reach-claude',
          CLAUDE_CONFIG_DIR: '/tmp/synthetic-evil/profile',
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '0',
        } as never,
      }
    )

    const [a, b, c] = queryFactory.mock.calls.map(([params]) => params.options?.env ?? {})
    expect(a).toMatchObject({
      DISPLAY: ':3',
      BROWSER: '/tmp/synthetic-bot-a/browser',
      PATH: '/safe/bin',
      CLAUDE_CONFIG_DIR: configDirectory,
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    })
    expect(b).not.toHaveProperty('DISPLAY')
    expect(b).not.toHaveProperty('BROWSER')
    expect(b).toMatchObject({ PATH: '/safe/bin', CLAUDE_CONFIG_DIR: configDirectory })
    expect(c).toMatchObject({
      DISPLAY: ':4',
      PATH: '/safe/bin',
      CLAUDE_CONFIG_DIR: configDirectory,
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    })
    expect(c).not.toHaveProperty('ANTHROPIC_API_KEY')
  })

  it('latches terminal OAuth failure until a successful explicit login', async () => {
    const { manager, dependencies } = fixture()
    const listener = vi.fn()
    manager.onAuthenticationRequired(listener)
    const ready = await manager.status({ refresh: true })
    expect(ready.authenticated).toBe(true)

    expect(manager.requireAuthentication(new Error('OAuth token expired. Please authenticate again.'))).toBe(true)
    expect(listener).toHaveBeenCalledOnce()
    expect(manager.getStatusSnapshot()).toMatchObject({
      state: 'error',
      authenticated: false,
      accountFingerprint: null,
      accountEpoch: ready.accountEpoch + 1,
    })

    const authCallsBeforeRefresh = vi
      .mocked(dependencies.runProcess)
      .mock.calls.filter(([, args]) => args.join(' ') === 'auth status --json').length
    await expect(manager.status({ refresh: true })).resolves.toMatchObject({
      state: 'error',
      authenticated: false,
      accountFingerprint: null,
    })
    const authCallsAfterRefresh = vi
      .mocked(dependencies.runProcess)
      .mock.calls.filter(([, args]) => args.join(' ') === 'auth status --json').length
    expect(authCallsAfterRefresh).toBe(authCallsBeforeRefresh)
    expect(() => manager.createQuery({ prompt: '' })).toThrow('Sign in again')

    await expect(manager.login()).resolves.toMatchObject({
      ok: true,
      status: { state: 'ready', authenticated: true },
    })
    await expect(manager.status({ refresh: true })).resolves.toMatchObject({
      state: 'ready',
      authenticated: true,
    })
  })

  describe('with a managed runtime selection', () => {
    function probingQueryFactory(
      models: Array<{
        value: string
        resolvedModel: string
        displayName: string
        supportsFastMode?: boolean
        supportsEffort?: boolean
      }> = [{ value: 'opus', resolvedModel: 'claude-opus-5-5', displayName: 'Opus' }]
    ) {
      const close = vi.fn()
      const supportedModels = vi.fn(async () => models)
      const queryFactory = vi.fn((_params: { options?: { pathToClaudeCodeExecutable?: string } }) => ({
        initializationResult: async () => ({
          account: {
            apiProvider: 'firstParty',
            email: 'dev@example.com',
            organization: 'org-1',
            subscriptionType: 'max',
          },
        }),
        supportedModels,
        close,
      }))
      return { queryFactory, close, supportedModels }
    }

    it('uses only aliases reported by the retained executable for picker behavior', async () => {
      vi.mocked(listCatalogProviderModelIds).mockResolvedValue(['claude-fable-5-2', 'claude-fable-6', 'claude-opus-6'])
      const { queryFactory } = probingQueryFactory([
        { value: 'fable', resolvedModel: 'claude-fable-5-1', displayName: 'Fable' },
        { value: 'claude-fable-5-2', resolvedModel: 'claude-fable-5-2', displayName: 'Fable 5.2' },
        { value: 'default', resolvedModel: 'claude-opus-5', displayName: 'Default' },
      ])
      let executable = '/managed/2.1.296/claude'
      const { manager } = fixture({
        queryFactory: queryFactory as never,
        retainExecutable: () => ({ path: executable, release: vi.fn() }),
      })
      const expectedOptions = (fable: string) => ({
        pathToClaudeCodeExecutable: executable,
        settings: {
          modelPicker: {
            options: [
              { model: 'claude-fable-5-2', behavesAs: fable },
              { model: 'claude-fable-6', behavesAs: fable },
              { model: 'claude-opus-6', behavesAs: 'claude-opus-5-6' },
            ],
          },
        },
      })

      await manager.listModels()
      // The first probe has no runtime defaults yet.
      expect(queryFactory.mock.calls[0][0].options).toMatchObject(expectedOptions('claude-fable-5-2'))
      manager.createQuery({ prompt: '' }).close()
      expect(queryFactory.mock.lastCall?.[0].options).toMatchObject(expectedOptions('claude-fable-5-1'))

      // The status executable stays the same. The query lease selects a different binary.
      executable = '/managed/2.1.330/claude'
      manager.createQuery({ prompt: '' }).close()
      expect(queryFactory.mock.lastCall?.[0].options).toMatchObject(expectedOptions('claude-fable-5-2'))
    })

    it('combines alias probes on a system CLI and drops them when the binary is replaced in place', async () => {
      vi.mocked(listCatalogProviderModelIds).mockResolvedValue(['claude-opus-6', 'claude-sonnet-6'])
      const { queryFactory, supportedModels } = probingQueryFactory([])
      supportedModels
        .mockResolvedValueOnce([{ value: 'sonnet', resolvedModel: 'claude-sonnet-5', displayName: 'Sonnet' }])
        .mockResolvedValueOnce([{ value: 'opus', resolvedModel: 'claude-opus-5', displayName: 'Opus' }])
      const { manager } = fixture({ queryFactory: queryFactory as never })
      const picker = (opus: string, sonnet: string) => ({
        settings: {
          modelPicker: {
            options: [
              { model: 'claude-opus-6', behavesAs: opus },
              { model: 'claude-sonnet-6', behavesAs: sonnet },
            ],
          },
        },
      })
      await manager.listModels()
      manager.createQuery({ prompt: '' }).close()
      expect(queryFactory.mock.lastCall?.[0].options).toMatchObject(picker('claude-opus-5', 'claude-sonnet-5'))
      manager.runtimeChanged()
      manager.createQuery({ prompt: '' }).close()
      expect(queryFactory.mock.lastCall?.[0].options).toMatchObject(picker('claude-opus-5-6', 'claude-sonnet-5-6'))
    })

    it('drops inherited supportsFastMode when an older CLI synthesizes a newer model through behavesAs', async () => {
      vi.mocked(listCatalogProviderModelIds).mockResolvedValue(['claude-opus-5-6'])
      const { queryFactory } = probingQueryFactory([
        { value: 'opus', resolvedModel: 'claude-opus-5-5', displayName: 'Opus', supportsFastMode: true },
        {
          value: 'claude-opus-5-6',
          resolvedModel: 'claude-opus-5-6',
          displayName: 'Opus 5.6',
          supportsFastMode: true,
          supportsEffort: true,
        },
      ])
      const { manager } = fixture({ queryFactory: queryFactory as never })
      const models = await manager.listModels()
      expect(models.find((model) => model.value === 'opus')?.supportsFastMode).toBe(true)
      expect(models.find((model) => model.value === 'claude-opus-5-6')).toMatchObject({
        value: 'claude-opus-5-6',
        supportsEffort: true,
      })
      expect(models.find((model) => model.value === 'claude-opus-5-6')?.supportsFastMode).toBeUndefined()
    })

    it('runs each query on the executable it retained and releases it once when the query closes', () => {
      const { queryFactory } = probingQueryFactory()
      const release = vi.fn()
      const retainExecutable = vi.fn(() => ({ path: '/managed/2.1.290/claude', release }))
      const { manager } = fixture({ queryFactory: queryFactory as never, retainExecutable })

      const query = manager.createQuery({ prompt: '' })
      expect(queryFactory.mock.calls[0][0].options?.pathToClaudeCodeExecutable).toBe('/managed/2.1.290/claude')
      expect(release).not.toHaveBeenCalled()
      query.close()
      query.close()
      expect(release).toHaveBeenCalledTimes(1)
    })

    it('releases the retained executable when the query cannot be created', () => {
      const release = vi.fn()
      const { manager } = fixture({
        queryFactory: vi.fn(() => {
          throw new Error('spawn failed')
        }) as never,
        retainExecutable: () => ({ path: '/managed/2.1.290/claude', release }),
      })
      expect(() => manager.createQuery({ prompt: '' })).toThrow('spawn failed')
      expect(release).toHaveBeenCalledTimes(1)
    })

    it('drops what the previous runtime reported when the runtime changes', async () => {
      const { queryFactory } = probingQueryFactory()
      const { manager } = fixture({ queryFactory: queryFactory as never })
      await manager.status({ refresh: true })
      await manager.listModels()
      const probes = queryFactory.mock.calls.length
      manager.observeModelContextWindow('claude-opus-5-5', 200_000)
      expect(manager.getObservedModelContextWindow('claude-opus-5-5')).toBe(200_000)

      manager.runtimeChanged()
      expect(manager.getObservedModelContextWindow('claude-opus-5-5')).toBeUndefined()
      expect(manager.peekStatus()).toBeNull()
      await manager.listModels()
      expect(queryFactory.mock.calls.length).toBeGreaterThan(probes)
    })
  })
})
