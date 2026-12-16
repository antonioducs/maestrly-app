import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  ANTIGRAVITY_CHAT_AGENT,
  ANTIGRAVITY_IMAGE_AGENT,
  antigravityAccountRoot,
  antigravityAgentsDir,
  ensureAntigravityAgentProfiles,
  antigravityFingerprint,
  antigravityLaunchArgs,
  antigravityTokenPath,
  antigravityUnifiedTokenPath,
  buildAntigravityProcessEnv,
  isStrictlyInside,
  readAntigravityProjectId,
} from '../../src/main/chat/antigravity-subscription/paths'
import { antigravityRuntimeOverrideDir } from '../../src/main/chat/antigravity-subscription/runtime'

let temporary: string
beforeEach(() => {
  temporary = mkdtempSync(path.join(tmpdir(), 'agy-paths-'))
})
afterEach(() => rmSync(temporary, { recursive: true, force: true }))

describe('Antigravity account paths', () => {
  it('keeps each account under userData and rejects traversal', () => {
    expect(antigravityAccountRoot(null, temporary)).toBe(path.join(temporary, 'antigravity', 'accounts', 'default'))
    expect(antigravityAccountRoot('acc_1', temporary)).toBe(path.join(temporary, 'antigravity', 'accounts', 'acc_1'))
    expect(() => antigravityAccountRoot('../x', temporary)).toThrow(/invalid/i)
    expect(() => antigravityAccountRoot('a/b', temporary)).toThrow(/invalid/i)
  })

  it('disables every built-in tool in the shared chat agent profile', async () => {
    await ensureAntigravityAgentProfiles(temporary)
    const profile = path.join(antigravityAgentsDir(temporary), `${ANTIGRAVITY_CHAT_AGENT}.md`)
    expect(readFileSync(profile, 'utf8')).toMatch(/^tools: \[\]$/m)
  })

  it('builds a closed process environment isolated in the account home', () => {
    const root = antigravityAccountRoot(null, temporary)
    const env = buildAntigravityProcessEnv(root, {
      PATH: '/usr/bin',
      LANG: 'en_US.UTF-8',
      DISPLAY: ':0',
      OPENAI_API_KEY: 'sk-secret',
      NODE_OPTIONS: '--inspect',
      HOME: '/Users/real',
      GEMINI_API_KEY: 'g-secret',
    })
    expect(env).toEqual({
      PATH: '/usr/bin',
      LANG: 'en_US.UTF-8',
      DISPLAY: ':0',
      HOME: root,
      USERPROFILE: root,
      GEMINI_HOME: path.join(root, '.gemini'),
      AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1',
      AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
    })
  })

  it('reads id_token_email or project_id from the CLI token file', () => {
    const root = antigravityAccountRoot(null, temporary)
    expect(readAntigravityProjectId(root)).toBeNull()
    mkdirSync(path.dirname(antigravityTokenPath(root)), { recursive: true })
    writeFileSync(
      antigravityTokenPath(root),
      JSON.stringify({ refresh_token: 's', id_token_email: 'user@example.test', project_id: 'p' })
    )
    expect(readAntigravityProjectId(root)).toBe('user@example.test')
    writeFileSync(antigravityTokenPath(root), JSON.stringify({ refresh_token: 's', project_id: 'p' }))
    expect(readAntigravityProjectId(root)).toBe('p')
    writeFileSync(antigravityTokenPath(root), '{not json')
    expect(readAntigravityProjectId(root)).toBeNull()
    writeFileSync(antigravityTokenPath(root), JSON.stringify({ refresh_token: 's', project_id: '' }))
    expect(readAntigravityProjectId(root)).toBeNull()
  })

  it('prefers the unified token file of Antigravity 1.5.32+ over the legacy one', () => {
    const root = antigravityAccountRoot(null, temporary)
    mkdirSync(path.dirname(antigravityUnifiedTokenPath(root)), { recursive: true })
    // 1.5.32 writes only the unified file for a new sign-in, with the token nested under `token`.
    writeFileSync(
      antigravityUnifiedTokenPath(root),
      JSON.stringify({ token: { refresh_token: 's' }, unified: true, id_token_email: 'new@example.test' })
    )
    expect(readAntigravityProjectId(root)).toBe('new@example.test')
    writeFileSync(
      antigravityTokenPath(root),
      JSON.stringify({ refresh_token: 's', id_token_email: 'old@example.test' })
    )
    expect(readAntigravityProjectId(root)).toBe('new@example.test')
    writeFileSync(antigravityUnifiedTokenPath(root), '{not json')
    expect(readAntigravityProjectId(root)).toBe('old@example.test')
    writeFileSync(antigravityUnifiedTokenPath(root), JSON.stringify({ token: { refresh_token: 's' }, unified: true }))
    expect(readAntigravityProjectId(root)).toBe('old@example.test')
  })

  it('derives a stable fingerprint that does not reveal the account identity', () => {
    expect(antigravityFingerprint('user@example.test')).toMatch(/^account:[0-9a-f]{32}$/)
    expect(antigravityFingerprint('p')).toBe(antigravityFingerprint('p'))
    expect(antigravityFingerprint('p')).not.toContain('p:')
    expect(antigravityFingerprint('p')).not.toBe(antigravityFingerprint('q'))
  })

  it('builds Antigravity CLI ACP launch arguments with the managed agent profile', () => {
    expect(antigravityLaunchArgs()).toEqual([
      'acp',
      '--process-per-session',
      '--disable-telemetry',
      '--include-default-customizations=false',
      '--agent',
      ANTIGRAVITY_CHAT_AGENT,
    ])
    expect(antigravityLaunchArgs(ANTIGRAVITY_IMAGE_AGENT)).toEqual([
      'acp',
      '--process-per-session',
      '--disable-telemetry',
      '--include-default-customizations=false',
      '--agent',
      ANTIGRAVITY_IMAGE_AGENT,
    ])
  })

  it('guards destructive paths and reads the development override', () => {
    expect(isStrictlyInside('/a/b', '/a/b/c')).toBe(true)
    expect(isStrictlyInside('/a/b', '/a/b')).toBe(false)
    expect(isStrictlyInside('/a/b', '/a/bc')).toBe(false)
    expect(isStrictlyInside('/a/b', '/a/b/../c')).toBe(false)
    expect(antigravityRuntimeOverrideDir({ MAESTRLY_ANTIGRAVITY_ACP_DIR: ' /x ' })).toBe('/x')
    expect(antigravityRuntimeOverrideDir({})).toBeNull()
  })
})
