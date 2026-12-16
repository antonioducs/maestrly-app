import { constants } from 'node:fs'
import { access, mkdir, mkdtemp, readdir, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { AcpClient, type AcpClientOptions } from '../chat/acp/client'
import type { AcpInitializeResult } from '../chat/acp/protocol'
import { runAntigravityManualLogin } from '../chat/antigravity-subscription/manual-login'
import { compareStableVersions, isRecord } from './npm-registry'
import { hostRuntimeTarget, type RuntimeAssetDefinition, type RuntimeTargetId } from './registry'

export const ANTIGRAVITY_COMPATIBILITY_REVISION = 3

/** Explicit allowlist: no inherited Google tokens, proxy settings, application credentials or personal config. */
export function antigravityValidationEnvironment(
  home: string,
  inherited: NodeJS.ProcessEnv = process.env
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    HOME: home,
    GEMINI_HOME: path.join(home, '.gemini'),
    AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1',
    AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
    USERPROFILE: home,
    XDG_CONFIG_HOME: path.join(home, 'config'),
    XDG_CACHE_HOME: path.join(home, 'cache'),
    XDG_DATA_HOME: path.join(home, 'data'),
    APPDATA: path.join(home, 'config'),
    LOCALAPPDATA: path.join(home, 'data'),
    TMPDIR: path.join(home, 'tmp'),
    TMP: path.join(home, 'tmp'),
    TEMP: path.join(home, 'tmp'),
    PATH: process.platform === 'win32' ? `${inherited.SystemRoot ?? 'C:\\Windows'}\\System32` : '/usr/bin:/bin',
    LANG: 'en_US.UTF-8',
  }
  if (inherited.SystemRoot) env.SystemRoot = inherited.SystemRoot
  if (inherited.WINDIR) env.WINDIR = inherited.WINDIR
  return env
}

/** The CLI's own updater keeps the binary it replaced next to the new one as `antigravity.<timestamp>.old`. */
const SELF_UPDATE_LEFTOVER = /^antigravity(?:\.exe)?\.\d+\.old$/

export const ANTIGRAVITY_SELF_UPDATE_ERROR =
  'The Antigravity CLI updated itself outside Maestrly. Repair the component to restore the verified version.'

/** Whether a damaged installation was rewritten by the CLI's self-update rather than corrupted otherwise. */
export async function antigravitySelfUpdated(installationPath: string): Promise<boolean> {
  try {
    return (await readdir(installationPath)).some((entry) => SELF_UPDATE_LEFTOVER.test(entry))
  } catch {
    return false
  }
}

/**
 * Credential-free initialize checks wire version, agent identity/version, Google login, resume, close, image prompts
 * and HTTP MCP support as advertised by the Antigravity CLI ACP server.
 * Session creation/resume, config/model selection, tool events and actual inference need authentication and
 * cannot be verified by this gate; initialize is not a claim that those authenticated contracts were exercised.
 */
export async function validateAntigravityRuntime(
  installationPath: string,
  definition: RuntimeAssetDefinition,
  signal: AbortSignal,
  dependencies: {
    readonly target?: RuntimeTargetId
    readonly timeoutMs?: number
    readonly inheritedEnv?: NodeJS.ProcessEnv
    readonly start?: (
      options: AcpClientOptions,
      signal: AbortSignal
    ) => Promise<{ client: Pick<AcpClient, 'close'>; initialize: AcpInitializeResult }>
  } = {}
): Promise<void> {
  signal.throwIfAborted()
  const target = dependencies.target ?? hostRuntimeTarget()
  const entry = definition.targets[target]
  const expectedExecutable = target.startsWith('win-') ? 'antigravity.exe' : 'antigravity'
  if (definition.id !== 'antigravity-acp-runtime' || entry?.executablePath !== expectedExecutable)
    throw new Error('Invalid Antigravity runtime layout')
  const temporary = await mkdtemp(path.join(os.tmpdir(), 'maestrly-antigravity-validation-'))
  let client: Pick<AcpClient, 'close'> | undefined
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(dependencies.timeoutMs ?? 30_000)])
  try {
    const home = path.join(temporary, 'home')
    const cwd = path.join(temporary, 'scratch')
    await Promise.all(
      ['', 'tmp', 'config', 'cache', 'data'].map((part) =>
        mkdir(path.join(home, part), { recursive: true, mode: 0o700 })
      )
    )
    await mkdir(cwd, { mode: 0o700 })
    await access(path.join(installationPath, entry.executablePath), constants.X_OK)
    deadline.throwIfAborted()
    const command = path.join(installationPath, entry.executablePath)
    const env = antigravityValidationEnvironment(home, dependencies.inheritedEnv)
    const started = await (dependencies.start ?? AcpClient.start)(
      {
        command,
        args: ['acp', '--process-per-session', '--disable-telemetry', '--include-default-customizations=false'],
        cwd,
        env,
        clientInfo: { name: 'maestrly', version: 'runtime-validation' },
      },
      deadline
    )
    client = started.client
    const result = started.initialize
    const capabilities = result.agentCapabilities
    if (
      result.protocolVersion !== 1 ||
      result.agentInfo?.version !== definition.version ||
      result.agentInfo?.name !== 'Antigravity ACP Server' ||
      !isRecord(capabilities) ||
      !isRecord(capabilities.promptCapabilities) ||
      capabilities.promptCapabilities.image !== true ||
      !isRecord(capabilities.mcpCapabilities) ||
      capabilities.mcpCapabilities.http !== true ||
      !isRecord(capabilities.sessionCapabilities) ||
      !isRecord(capabilities.sessionCapabilities.resume) ||
      !isRecord(capabilities.sessionCapabilities.close) ||
      !Array.isArray(result.authMethods) ||
      !result.authMethods.some((method) => method?.id === 'oauth-personal')
    )
      throw new Error('Incompatible Antigravity ACP initialize response')
    deadline.throwIfAborted()
    // ACP still advertises oauth-personal when it only opens a host-local onboarding page.
    // Test the actual URL and code prompt on newer releases, without a browser or credentials.
    if ((compareStableVersions(definition.version, '1.5.29') ?? 0) > 0) {
      await runAntigravityManualLogin({ command, args: [], cwd, env }, deadline, 'probe')
    }
  } finally {
    await client?.close(1_000).catch(() => undefined)
    await rm(temporary, { recursive: true, force: true, maxRetries: 12, retryDelay: 150 })
  }
}
