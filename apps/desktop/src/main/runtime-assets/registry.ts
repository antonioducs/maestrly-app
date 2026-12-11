import type { RuntimeAssetId } from '../../shared/runtime-assets'
import localMlManifest from '../../../runtime-assets/local-ml/manifest.json'
import { NPM_REGISTRY_ORIGIN } from './npm-registry'
import type { RuntimeArtifactMetadata } from './release-profile'

export type RuntimeTargetId = 'mac-arm64' | 'mac-x64' | 'linux-arm64' | 'linux-x64' | 'win-arm64' | 'win-x64'
export type ArchiveFormat = 'tar.gz' | 'zip' | 'file'

export type RuntimeArtifactHash = Readonly<{
  algorithm: 'sha256' | 'sha512'
  digest: string
  encoding: 'hex' | 'base64'
}>

export interface RuntimeAssetTarget {
  readonly id: RuntimeTargetId
  readonly url: string
  readonly archive: ArchiveFormat
  readonly hash: RuntimeArtifactHash
  /** Estimated compressed archive size, used for download progress when Content-Length is unavailable. */
  readonly downloadBytes: number
  /** Maximum compressed archive size accepted by the downloader and reserved by the disk preflight. */
  readonly maxDownloadBytes: number
  /** Expected size of the extracted installation tree. */
  readonly unpackedBytes: number
  readonly stripPrefix?: string
  /** Installed name of a single-file download; required for, and only used by, archive 'file'. */
  readonly fileName?: string
  readonly criticalPaths: readonly string[]
  /** Executable used by the release smoke after the service verifies the extracted layout. */
  readonly executablePath?: string
}

export interface RuntimeAssetDefinition {
  readonly id: RuntimeAssetId
  readonly version: string
  readonly targets: Readonly<Partial<Record<RuntimeTargetId, RuntimeAssetTarget>>>
}

const TARGET_IDS = ['mac-arm64', 'mac-x64', 'linux-arm64', 'linux-x64', 'win-arm64', 'win-x64'] as const
const codex = [
  [
    'mac-arm64',
    'darwin-arm64',
    'aarch64-apple-darwin',
    'cYxzGcRRoBrncyHlR8ed4yXwcoVJZC1pipGULSyJkGFKXJw/Uu57BklvzayuAptjJIipamnOk32CfUkk1F0bLw==',
  ],
  [
    'mac-x64',
    'darwin-x64',
    'x86_64-apple-darwin',
    'FDpc+PdELYlyDnhd76Ckm6jNLF+1n3x34Ygd4QLQger810Vkxx/InQ5LY5jwkecJYKcbvyhMmuxTspaj1dLZrA==',
  ],
  [
    'linux-arm64',
    'linux-arm64',
    'aarch64-unknown-linux-musl',
    'X3fRXm2orhJ3KeB8LgKym4XDUiQaqaOGuaa181bcHTsQI7C8m6tcQQbQsKDzT/2IibikzgYL82jvsgMbq43jww==',
  ],
  [
    'linux-x64',
    'linux-x64',
    'x86_64-unknown-linux-musl',
    'atv3HF0mubqB0J/XkQ2JopqKzXJ+/7aQtTB2MkJ9MrraujMIz8zbCCLylLkN3PzpVGTJzzQFN/wD1oq8oJPJKg==',
  ],
  [
    'win-arm64',
    'win32-arm64',
    'aarch64-pc-windows-msvc',
    'k5x8VO1aF8Xx/nuh1P31TeBgs11WA6i2GJiHqx5YCndFbWzOzUz6aeBaq9+PO6Qfe/Ivennh3I1FKJBU6Q8mpg==',
  ],
  [
    'win-x64',
    'win32-x64',
    'x86_64-pc-windows-msvc',
    'MO+cCZrgU0Ec7lJP/5NsTe5obJ9/qtRMkQUK0jYWTY1omxLA3lp5IOD2IAmsejlEJB931XRo51LZ7hl178CDjA==',
  ],
] as const
const copilot = [
  [
    'mac-arm64',
    'darwin-arm64',
    'mEWzyqbqRAWgyU7i2uuSRoVPx/TwaFQX0nZmw0bc30aJ0BnO7cy2kYQyCHw8ykmf/tfxT0xauZ6k0BOFmWizzQ==',
  ],
  ['mac-x64', 'darwin-x64', 'Md9yEg406OBVBx3w4PeEj62TubulVLBcHleqmCoOoUmPgUxPZotUbrqz3rtbzADbXfrrD7JWvVsbd2UiNL194w=='],
  [
    'linux-arm64',
    'linux-arm64',
    'ykLJYOqBj3jRB5IJCDugLClAqbr7DmtTbUjlNY7+Jdq/n6i+d7xUQGclf1IWL5gnxbGQVAf+zkToD+sRM389Kg==',
  ],
  [
    'linux-x64',
    'linux-x64',
    'pC0FNHG+BBwZd6yZlM85kkAGN+uJhM6o+THi76N2GnnSxmw7+remb1mvYxdgRVbdCm+LBUIbCKRWJLuMwrfb6A==',
  ],
  [
    'win-arm64',
    'win32-arm64',
    '+HI1DokixXhHUahj06Fw67ZAigBuXKC58BFma4UJOGrQsDgwOSbqeTQHCw6vuymzjKlg3sactfsCUTaefkjscQ==',
  ],
  ['win-x64', 'win32-x64', '02kXOBd9CwBbCaztuf71WYWn+uGapCuiaasomN4tcMH3HBVZ4gi3J0ZUoRcgcS80xh81uQyeBHbnUKzb/RE/9A=='],
] as const

function targetRecord(rows: readonly (readonly string[])[], make: (row: readonly string[]) => RuntimeAssetTarget) {
  return Object.freeze(Object.fromEntries(rows.map((row) => [row[0], Object.freeze(make(row))])))
}

/** Measured size of each pinned tarball; the archives are immutable, so these are exact. */
const codexArchiveBytes: Readonly<Record<RuntimeTargetId, number>> = {
  'mac-arm64': 127_465_533,
  'mac-x64': 135_811_357,
  'linux-arm64': 135_126_766,
  'linux-x64': 142_140_011,
  'win-arm64': 135_509_012,
  'win-x64': 145_165_338,
}
/** npm dist.unpackedSize; includes the tiny package envelope, so disk preflight remains conservative. */
const codexUnpackedBytes: Readonly<Record<RuntimeTargetId, number>> = {
  'mac-arm64': 317_014_114,
  'mac-x64': 337_809_946,
  'linux-arm64': 327_523_648,
  'linux-x64': 370_485_590,
  'win-arm64': 351_334_049,
  'win-x64': 407_521_436,
}
const copilotArchiveBytes: Readonly<Record<RuntimeTargetId, number>> = {
  'mac-arm64': 130_336_069,
  'mac-x64': 146_101_321,
  'linux-arm64': 147_266_596,
  'linux-x64': 142_982_140,
  'win-arm64': 131_060_040,
  'win-x64': 130_154_451,
}
/** Small headroom over the measured size so a byte-exact archive never trips the guard. */
function downloadCap(bytes: number): number {
  return Math.ceil((bytes * 1.05) / 1_000_000) * 1_000_000
}

/** Official npm platform alias suffix and native target triple of each Codex runtime target. */
export const CODEX_TARGET_LAYOUT: Readonly<
  Record<RuntimeTargetId, { readonly suffix: string; readonly triple: string }>
> = Object.freeze(
  Object.fromEntries(codex.map(([id, suffix, triple]) => [id, Object.freeze({ suffix, triple })])) as Record<
    RuntimeTargetId,
    { suffix: string; triple: string }
  >
)

export const CODEX_NPM_REGISTRY_ORIGIN = NPM_REGISTRY_ORIGIN

/** Canonical tarball URL of one official Codex platform artifact; dynamic releases must match it exactly. */
export function codexArtifactUrl(version: string, id: RuntimeTargetId): string {
  return `${CODEX_NPM_REGISTRY_ORIGIN}/@openai/codex/-/codex-${version}-${CODEX_TARGET_LAYOUT[id].suffix}.tgz`
}

/**
 * Build one Codex target from verified metadata. The embedded pin and dynamically discovered releases share this
 * layout so both install through the same extraction, critical-path, and executable contract.
 */
export function createCodexTarget(
  id: RuntimeTargetId,
  version: string,
  metadata: RuntimeArtifactMetadata
): RuntimeAssetTarget {
  if (!metadata.sha512Base64) throw new Error('Missing npm SHA-512 integrity')
  const executable = `bin/${id.startsWith('win-') ? 'codex.exe' : 'codex'}`
  return Object.freeze({
    id,
    url: codexArtifactUrl(version, id),
    archive: 'tar.gz' as const,
    hash: Object.freeze({ algorithm: 'sha512' as const, digest: metadata.sha512Base64, encoding: 'base64' as const }),
    downloadBytes: metadata.downloadBytes,
    maxDownloadBytes: metadata.maxDownloadBytes,
    unpackedBytes: metadata.unpackedBytes,
    stripPrefix: `package/vendor/${CODEX_TARGET_LAYOUT[id].triple}`,
    criticalPaths: Object.freeze([executable, 'codex-package.json']),
    executablePath: executable,
  })
}

const CODEX_PINNED_VERSION = '0.155.1'
const codexTargets = targetRecord(codex, ([id, , , digest]) =>
  createCodexTarget(id as RuntimeTargetId, CODEX_PINNED_VERSION, {
    sha512Base64: digest,
    downloadBytes: codexArchiveBytes[id as RuntimeTargetId],
    maxDownloadBytes: downloadCap(codexArchiveBytes[id as RuntimeTargetId]),
    unpackedBytes: codexUnpackedBytes[id as RuntimeTargetId],
  })
)
/**
 * Claude Code the installed Agent SDK bundles (its package.json `claudeCodeVersion`): the version a bot image ships,
 * and the minimum a bot's managed installation may run. Managed only on the Linux targets bots run on.
 */
export const CLAUDE_CODE_PINNED_VERSION = '2.1.330'
export type ClaudeCodeTargetId = 'linux-arm64' | 'linux-x64'
export const CLAUDE_CODE_TARGET_LAYOUT: Readonly<Record<ClaudeCodeTargetId, { readonly suffix: string }>> =
  Object.freeze({
    'linux-arm64': Object.freeze({ suffix: 'linux-arm64' }),
    'linux-x64': Object.freeze({ suffix: 'linux-x64' }),
  })

export function isClaudeCodeTarget(id: RuntimeTargetId): id is ClaudeCodeTargetId {
  return Object.hasOwn(CLAUDE_CODE_TARGET_LAYOUT, id)
}

/** Canonical tarball URL of one official Claude Code platform package; dynamic releases must match it exactly. */
export function claudeCodeArtifactUrl(version: string, id: ClaudeCodeTargetId): string {
  const { suffix } = CLAUDE_CODE_TARGET_LAYOUT[id]
  return `${NPM_REGISTRY_ORIGIN}/@anthropic-ai/claude-code-${suffix}/-/claude-code-${suffix}-${version}.tgz`
}

/** One Claude Code target: the package holds the native `claude` binary next to its package.json. */
export function createClaudeCodeTarget(
  id: ClaudeCodeTargetId,
  version: string,
  metadata: RuntimeArtifactMetadata
): RuntimeAssetTarget {
  if (!metadata.sha512Base64) throw new Error('Missing npm SHA-512 integrity')
  return Object.freeze({
    id,
    url: claudeCodeArtifactUrl(version, id),
    archive: 'tar.gz' as const,
    hash: Object.freeze({ algorithm: 'sha512' as const, digest: metadata.sha512Base64, encoding: 'base64' as const }),
    downloadBytes: metadata.downloadBytes,
    maxDownloadBytes: metadata.maxDownloadBytes,
    unpackedBytes: metadata.unpackedBytes,
    stripPrefix: 'package',
    criticalPaths: Object.freeze(['claude', 'package.json']),
    executablePath: 'claude',
  })
}

/** npm metadata of the pinned `@anthropic-ai/claude-code-<platform>` packages; archive sizes measured. */
const claudeCodePins: Readonly<Record<ClaudeCodeTargetId, RuntimeArtifactMetadata>> = {
  'linux-arm64': {
    sha512Base64: 'V4yanAY5EA5UpwwRPtjSfqDbNqAlUJeVn3NYZw2AgmRHjdpSsLtHAzbxRXfkAnbjwTXzE0uedjQxUY02ARPcsA==',
    downloadBytes: 176_189_557,
    maxDownloadBytes: downloadCap(176_189_557),
    unpackedBytes: 379_971_594,
  },
  'linux-x64': {
    sha512Base64: '9Gn+V7DtJ8M1nztP9CeDVl9g3RtrepI7rOFTyPRRnZe8D6zebIHKmC7OvBauucuAP0X0k85SDN/LPVZyjsGezQ==',
    downloadBytes: 175_385_311,
    maxDownloadBytes: downloadCap(175_385_311),
    unpackedBytes: 381_121_626,
  },
}
const claudeCodeTargets = Object.freeze(
  Object.fromEntries(
    (Object.keys(claudeCodePins) as ClaudeCodeTargetId[]).map((id) => [
      id,
      createClaudeCodeTarget(id, CLAUDE_CODE_PINNED_VERSION, claudeCodePins[id]),
    ])
  ) as Partial<Record<RuntimeTargetId, RuntimeAssetTarget>>
)

const copilotTargets = targetRecord(copilot, ([id, suffix, digest]) => ({
  id: id as RuntimeTargetId,
  url: `https://registry.npmjs.org/@github/copilot-${suffix}/-/copilot-${suffix}-1.0.71.tgz`,
  archive: 'tar.gz',
  hash: { algorithm: 'sha512', digest, encoding: 'base64' },
  downloadBytes: copilotArchiveBytes[id as RuntimeTargetId],
  maxDownloadBytes: downloadCap(copilotArchiveBytes[id as RuntimeTargetId]),
  // Measured on mac-arm64: 130.3 MB archive -> 277.5 MB extracted (~2.15x).
  unpackedBytes: Math.round(copilotArchiveBytes[id as RuntimeTargetId] * 2.15),
  stripPrefix: 'package',
  criticalPaths: [id.startsWith('win-') ? 'copilot.exe' : 'copilot', 'package.json', 'LICENSE.md'],
  executablePath: id.startsWith('win-') ? 'copilot.exe' : 'copilot',
}))
const localMlTargets = Object.freeze(
  Object.fromEntries(
    Object.entries(localMlManifest.targets).map(([id, target]) => [
      id,
      Object.freeze({
        id: id as RuntimeTargetId,
        url: `bundled:local-ml-runtime-${localMlManifest.version}-${id}.tar.gz`,
        archive: 'tar.gz' as const,
        hash: { algorithm: 'sha256' as const, digest: target.sha256, encoding: 'hex' as const },
        downloadBytes: target.archiveBytes,
        maxDownloadBytes: target.archiveBytes,
        unpackedBytes: target.unpackedBytes,
        criticalPaths: Object.freeze(target.criticalPaths),
      }),
    ])
  ) as Partial<Record<RuntimeTargetId, RuntimeAssetTarget>>
)

export const ANTIGRAVITY_ACP_VERSION = '1.5.29'
export const ANTIGRAVITY_CLI_BUILD_ID = '4984632496750592'
/**
 * Official Google Antigravity CLI releases from Google's auto-updater manifests (SHA-512 base64).
 */
const antigravityAcp = [
  [
    'mac-arm64',
    'darwin-arm',
    'cli_mac_arm64.tar.gz',
    'Ji8uqt2Xq/J9J6MTJAyDoFF56hkEyFq5RU2MDaE+xP9dxA19Hgzn6hWIBcjBxcasV7VzYRmdEfTs5hiyPaWQtQ==',
  ],
  [
    'mac-x64',
    'darwin-x64',
    'cli_mac_x64.tar.gz',
    'OFIO3CG+0OClgoURzkD4WL61CyPwQt0Ru64D1tkS1Kow3qbrqRAeAq0AXIwtZnANS2sSKc+aESce+HVpR+mnYw==',
  ],
  [
    'linux-arm64',
    'linux-arm',
    'cli_linux_arm64.tar.gz',
    'BA+9yp+LqslXROA9WGEil0WGHWlO9ZxcUtJLn8Qw4x+Z86NV3rrIaS3eip8mDiqFhCyWEdDfTcUs+SFJs+wbOw==',
  ],
  [
    'linux-x64',
    'linux-x64',
    'cli_linux_x64.tar.gz',
    'wajaovuop+A9IoHFJL9I/4922D2Pkbjdok2WOLkT7tPJioO8ey0+RsooXOkIvDY6wNBDMqN7U/+iS6uYn4ksJg==',
  ],
  [
    'win-arm64',
    'windows-arm',
    'cli_windows_arm64.exe',
    '1SxGBIOZ3T+IDsrflme3Fs60UIYFX95sYHnO2s3NdbS37BcWnqchoHlXwpil+2suWejIjTaMWAeonw7LqWLBtg==',
  ],
  [
    'win-x64',
    'windows-x64',
    'cli_windows_x64.exe',
    'Y+78AOZ/jM3ooNJKvLGvSm67J1+BOR/9LWOT9nBI5TaLS8+j/PjutzqyGajKSsA/xW6uEqwRVPJQeAXMmgvUqw==',
  ],
] as const
const antigravityAcpArchiveBytes: Readonly<Record<RuntimeTargetId, number>> = {
  'mac-arm64': 97_139_070,
  'mac-x64': 103_991_761,
  'linux-arm64': 107_400_959,
  'linux-x64': 117_410_993,
  'win-arm64': 279_774_016,
  'win-x64': 297_797_400,
}
/** Single extracted executable size (macOS/Linux tar.gz unpacks one binary; Windows ships the .exe directly). */
const antigravityAcpUnpackedBytes: Readonly<Record<RuntimeTargetId, number>> = {
  'mac-arm64': 300_000_000,
  'mac-x64': 310_000_000,
  'linux-arm64': 315_000_000,
  'linux-x64': 330_000_000,
  'win-arm64': 279_774_016,
  'win-x64': 297_797_400,
}
const antigravityAcpTargets = targetRecord(antigravityAcp, ([id, dir, file, digest]) => {
  const target = id as RuntimeTargetId
  const windows = target.startsWith('win-')
  const executable = windows ? 'antigravity.exe' : 'antigravity'
  return {
    id: target,
    url: `https://storage.googleapis.com/antigravity-public/antigravity-cli/${ANTIGRAVITY_ACP_VERSION}-${ANTIGRAVITY_CLI_BUILD_ID}/${dir}/${file}`,
    archive: windows ? 'file' : 'tar.gz',
    ...(windows ? { fileName: executable } : {}),
    hash: { algorithm: 'sha512', digest, encoding: 'base64' },
    downloadBytes: antigravityAcpArchiveBytes[target],
    maxDownloadBytes: downloadCap(antigravityAcpArchiveBytes[target]),
    unpackedBytes: antigravityAcpUnpackedBytes[target],
    criticalPaths: [executable],
    executablePath: executable,
  }
})

const WHISPER_MODELS_REVISION = '5359861c739e955e79d9a303bcbc70fb988958b1'
function whisperFileTargets(file: string, bytes: number, digest: string) {
  return Object.freeze(
    Object.fromEntries(
      Object.keys(localMlManifest.targets).map((id) => [
        id,
        Object.freeze({
          id: id as RuntimeTargetId,
          url: `https://huggingface.co/ggerganov/whisper.cpp/resolve/${WHISPER_MODELS_REVISION}/${file}`,
          archive: 'file' as const,
          fileName: file,
          hash: { algorithm: 'sha256' as const, digest, encoding: 'hex' as const },
          downloadBytes: bytes,
          maxDownloadBytes: bytes,
          unpackedBytes: bytes,
          criticalPaths: Object.freeze([file]),
        }),
      ])
    ) as Partial<Record<RuntimeTargetId, RuntimeAssetTarget>>
  )
}
/** whisper.cpp speech model file, pinned to an immutable Hugging Face revision and installed as one file. */
export const WHISPER_MODEL_FILE = 'ggml-large-v3-turbo-q5_0.bin'
const WHISPER_MODEL_BYTES = 574_041_195
const whisperModelTargets = whisperFileTargets(
  WHISPER_MODEL_FILE,
  WHISPER_MODEL_BYTES,
  '394221709cd5ad1f40c46e6031ca61bce88931e6e088c188294c6d5a55ffa7e2'
)
/**
 * whisper.cpp model that listens for the wake phrase. Measured on short pt-BR clips: base heard "Oi Maestro" as
 * "Oi, vai astro" most of the time and large-v3-turbo did worse than small, which also answers in about 200 ms.
 */
export const WAKE_MODEL_FILE = 'ggml-small-q5_1.bin'
const WAKE_MODEL_BYTES = 190_085_487
const wakeModelTargets = whisperFileTargets(
  WAKE_MODEL_FILE,
  WAKE_MODEL_BYTES,
  'ae85e4a935d7a567bd102fe55afc16bb595bdb618e11b2fc7591bc08120411bb'
)

export const RUNTIME_ASSET_REGISTRY: Readonly<Record<RuntimeAssetId, RuntimeAssetDefinition>> = Object.freeze({
  'codex-runtime': Object.freeze({ id: 'codex-runtime', version: CODEX_PINNED_VERSION, targets: codexTargets }),
  'claude-code-runtime': Object.freeze({
    id: 'claude-code-runtime',
    version: CLAUDE_CODE_PINNED_VERSION,
    targets: claudeCodeTargets,
  }),
  'github-copilot-runtime': Object.freeze({ id: 'github-copilot-runtime', version: '1.0.71', targets: copilotTargets }),
  'local-ml-runtime': Object.freeze({
    id: 'local-ml-runtime',
    version: localMlManifest.version,
    targets: localMlTargets,
  }),
  'whisper-model': Object.freeze({ id: 'whisper-model', version: 'large-v3-turbo-q5', targets: whisperModelTargets }),
  'wake-model': Object.freeze({ id: 'wake-model', version: 'small-q5-1', targets: wakeModelTargets }),
  'antigravity-acp-runtime': Object.freeze({
    id: 'antigravity-acp-runtime',
    version: ANTIGRAVITY_ACP_VERSION,
    targets: antigravityAcpTargets,
  }),
})

export function hostRuntimeTarget(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch
): RuntimeTargetId {
  const os = platform === 'darwin' ? 'mac' : platform === 'win32' ? 'win' : platform === 'linux' ? 'linux' : null
  if (!os || (arch !== 'arm64' && arch !== 'x64')) throw new Error(`Unsupported runtime target: ${platform}-${arch}`)
  return `${os}-${arch}` as RuntimeTargetId
}

export { TARGET_IDS as RUNTIME_TARGET_IDS }
