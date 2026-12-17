import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { app } from 'electron'

/** Managed Antigravity CLI agent profiles written inside each account's private home. */
export const ANTIGRAVITY_CHAT_AGENT = 'maestrly-chat'
export const ANTIGRAVITY_IMAGE_AGENT = 'maestrly-image'
export const ANTIGRAVITY_SEARCH_AGENT = 'maestrly-search'

const MANAGED_AGENTS: Readonly<Record<string, string>> = Object.freeze({
  [ANTIGRAVITY_CHAT_AGENT]: [
    '---',
    `name: ${ANTIGRAVITY_CHAT_AGENT}`,
    'description: Maestrly chat agent with built-in tools disabled',
    'tools: []',
    '---',
    '',
  ].join('\n'),
  [ANTIGRAVITY_IMAGE_AGENT]: [
    '---',
    `name: ${ANTIGRAVITY_IMAGE_AGENT}`,
    'description: Maestrly image generation helper',
    'tools: [generate_image]',
    '---',
    '',
  ].join('\n'),
  [ANTIGRAVITY_SEARCH_AGENT]: [
    '---',
    `name: ${ANTIGRAVITY_SEARCH_AGENT}`,
    'description: Maestrly web search helper',
    'tools: [search_web]',
    '---',
    '',
  ].join('\n'),
})

/** accountId becomes a directory name; separators or `..` would allow path traversal during logout. */
const FILESYSTEM_SAFE_ACCOUNT_ID = /^[A-Za-z0-9_-]+$/

/**
 * Variables the Antigravity process may inherit. Everything else in Maestrly's environment (API keys, provider
 * tokens, NODE_OPTIONS, ...) stays out. Display and D-Bus variables let the server open the sign-in page on Linux.
 */
const PASSTHROUGH_ENV = new Set(
  [
    'PATH',
    'SYSTEMROOT',
    'WINDIR',
    'COMSPEC',
    'PATHEXT',
    'TEMP',
    'TMP',
    'TMPDIR',
    'LANG',
    'LC_ALL',
    'SSL_CERT_FILE',
    'HTTP_PROXY',
    'HTTPS_PROXY',
    'NO_PROXY',
    'BROWSER',
    'DISPLAY',
    'WAYLAND_DISPLAY',
    'XAUTHORITY',
    'XDG_RUNTIME_DIR',
    'XDG_CURRENT_DESKTOP',
    'XDG_SESSION_TYPE',
    'DBUS_SESSION_BUS_ADDRESS',
  ].map((name) => name.toUpperCase())
)

export function antigravityDataRoot(userData: string = app.getPath('userData')): string {
  return path.join(userData, 'antigravity')
}

export function antigravityAccountsRoot(userData: string = app.getPath('userData')): string {
  return path.join(antigravityDataRoot(userData), 'accounts')
}

export function antigravityAccountRoot(accountId: string | null, userData: string = app.getPath('userData')): string {
  if (accountId !== null && !FILESYSTEM_SAFE_ACCOUNT_ID.test(accountId)) {
    throw new Error(`Invalid Google AI subscription account id: ${accountId}`)
  }
  return path.join(antigravityAccountsRoot(userData), accountId ?? 'default')
}

export const antigravityGeminiHome = (root: string): string => path.join(root, '.gemini')
/** Scratch cwd of every ACP session: the server loads hooks from its cwd, so it must never be a user project. */
export const antigravityWorkDir = (root: string): string => path.join(root, 'work')
export const antigravityAcpHome = (root: string): string => path.join(antigravityGeminiHome(root), 'antigravity-cli')
export const antigravityAgentsDir = (root: string): string => path.join(antigravityAcpHome(root), 'agents')
export const antigravityTokenPath = (root: string): string =>
  path.join(antigravityAcpHome(root), 'antigravity-oauth-token')
/** Where Antigravity CLI 1.5.32+ writes the token of a new sign-in; earlier releases wrote `antigravityTokenPath`. */
export const antigravityUnifiedTokenPath = (root: string): string =>
  path.join(antigravityAcpHome(root), 'antigravity-oauth-token-unified')

/** Writes Maestrly's managed agent profiles (`maestrly-chat`, `maestrly-image`, `maestrly-search`) into the account home. */
export async function ensureAntigravityAgentProfiles(root: string): Promise<void> {
  const dir = antigravityAgentsDir(root)
  await mkdir(dir, { recursive: true, mode: 0o700 })
  await Promise.all(
    Object.entries(MANAGED_AGENTS).map(([name, content]) =>
      writeFile(path.join(dir, `${name}.md`), content, { mode: 0o600 })
    )
  )
}

/**
 * Reads only the non-secret account identifier (`id_token_email`, or `project_id` fallback) of the CLI token file.
 * The unified file of 1.5.32+ wins: a token left by an older runtime may predate the latest sign-in.
 * The OAuth access/refresh token is never returned, logged, or copied.
 */
export function readAntigravityProjectId(root: string): string | null {
  for (const file of [antigravityUnifiedTokenPath(root), antigravityTokenPath(root)]) {
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8')) as {
        id_token_email?: unknown
        project_id?: unknown
      } | null
      const email = parsed?.id_token_email
      if (typeof email === 'string' && email.trim()) return email.trim()
      const projectId = parsed?.project_id
      if (typeof projectId === 'string' && projectId.trim()) return projectId.trim()
    } catch {
      /* Missing or unreadable: try the next file. */
    }
  }
  return null
}

export function antigravityFingerprint(accountKey: string): string {
  return `account:${createHash('sha256').update(accountKey.toLowerCase()).digest('hex').slice(0, 32)}`
}

export function buildAntigravityProcessEnv(root: string, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const [name, value] of Object.entries(base)) {
    if (value !== undefined && PASSTHROUGH_ENV.has(name.toUpperCase())) env[name] = value
  }
  env.HOME = root
  env.USERPROFILE = root
  env.GEMINI_HOME = antigravityGeminiHome(root)
  // Keeps the OAuth token in the per-account directory instead of the OS Keychain, and disables CLI self-updates.
  env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE = '1'
  // Only the literal `true` disables it (1.5.20 and 1.5.21 ignore `1`). A self-update rewrites the managed binary
  // in place, which fails its verification and leaves the runtime unusable until it is repaired.
  env.AGY_CLI_DISABLE_AUTO_UPDATE = 'true'
  return env
}

/** Launches the official Antigravity CLI in per-session ACP mode with telemetry and default customizations disabled. */
export function antigravityLaunchArgs(agent: string = ANTIGRAVITY_CHAT_AGENT): string[] {
  return [
    'acp',
    '--process-per-session',
    '--disable-telemetry',
    '--include-default-customizations=false',
    ...(agent ? ['--agent', agent] : []),
  ]
}

export function antigravityServerExecutable(platform: NodeJS.Platform = process.platform): string {
  return platform === 'win32' ? 'antigravity.exe' : 'antigravity'
}

/** Guards destructive cleanup: the path must be strictly inside `parent`. */
export function isStrictlyInside(parent: string, candidate: string): boolean {
  const relative = path.relative(path.resolve(parent), path.resolve(candidate))
  return Boolean(relative) && !relative.startsWith('..') && !path.isAbsolute(relative)
}
