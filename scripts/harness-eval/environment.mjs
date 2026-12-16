import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { mkdirSync, readFileSync, realpathSync } from 'node:fs'

export const kit = import.meta.dirname
export const root = resolve(kit, '../..')
export const base = join(homedir(), '.config', 'maestrly-harness-eval')
export const restrict = join(kit, 'restrict.py')
/** Where an unpackaged desktop looks for a materialized Codex runtime (Linux arm64, the only supported target). */
export const materializedCodex = join(root, 'apps/desktop/resources/codex/linux-arm64/aarch64-unknown-linux-musl')
/** userData of the isolated instance (desktop.mjs checks the same path at launch). */
export const maestrlyUserData = join(base, 'maestrly', '.config', 'maestrly-app-dev-harness-eval')

/**
 * The runtimes the isolated Maestrly installed. It takes the latest compatible release, not the registry pin, so the
 * CLI arm must run these exact binaries (sync-runtime.mjs) for both arms to compare the same runtime.
 */
export function installedRuntimes() {
  return { codex: installedRuntime('codex-runtime'), antigravity: installedRuntime('antigravity-acp-runtime') }
}
export function installedRuntime(id) {
  const assets = join(maestrlyUserData, 'runtime-assets', id)
  const dir = join(assets, 'versions', JSON.parse(readFileSync(join(assets, 'current.json'), 'utf8')).directory)
  return { dir, version: JSON.parse(readFileSync(join(dir, '.runtime-asset.json'), 'utf8')).version }
}
export function executables(runtime) {
  return {
    codex: join(runtime, 'bin/codex'),
    claude: join(root, 'node_modules/@anthropic-ai/claude-agent-sdk-linux-arm64/claude'),
    antigravity: join(runtime, 'bin/antigravity'),
  }
}
export function directory(path) {
  mkdirSync(path, { recursive: true, mode: 0o700 })
  if (realpathSync(path) !== path) throw Error('Unexpected symlink in evaluation path')
  return path
}
export function environment(home, tmp) {
  return {
    HOME: directory(home),
    PATH: [
      join(base, 'runtime/bin'),
      join(base, 'runtime/codex-path'),
      join(root, 'node_modules/@anthropic-ai/claude-agent-sdk-linux-arm64'),
      '/usr/local/bin',
      '/usr/bin',
      '/bin',
    ].join(':'),
    LANG: 'C.UTF-8',
    TERM: 'xterm-256color',
    TMPDIR: directory(tmp),
    XDG_CONFIG_HOME: directory(join(home, '.config')),
    XDG_CACHE_HOME: directory(join(home, '.cache')),
    XDG_DATA_HOME: directory(join(home, '.local/share')),
    CODEX_HOME: directory(join(home, '.codex')),
    CLAUDE_CONFIG_DIR: directory(join(home, '.claude')),
    AGENTS_CHANNEL: 'dev',
    AGENTS_INSTANCE: 'harness-eval',
    AGENTS_LOCALE: 'en',
    DISABLE_TELEMETRY: '1',
    DISABLE_AUTOUPDATER: '1',
    DO_NOT_TRACK: '1',
    GIT_CONFIG_NOSYSTEM: '1',
  }
}
