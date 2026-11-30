import { isRecord, isStableRuntimeVersion, RuntimeReleaseDiscoveryError } from './npm-registry'
import {
  ANTIGRAVITY_CLI_BUILD_ID,
  RUNTIME_ASSET_REGISTRY,
  type RuntimeAssetDefinition,
  type RuntimeAssetTarget,
  type RuntimeTargetId,
} from './registry'
import type { RuntimeArtifactMetadata, RuntimeReleaseProfile } from './release-profile'

export const ANTIGRAVITY_RELEASE_MANIFEST_ORIGIN =
  'https://antigravity-cli-auto-updater-974169037036.us-central1.run.app'
export const ANTIGRAVITY_ARTIFACT_PREFIX = 'https://storage.googleapis.com/antigravity-public/antigravity-cli/'
export const ANTIGRAVITY_MAX_DOWNLOAD_BYTES = 512 * 1024 * 1024
export const ANTIGRAVITY_MAX_UNPACKED_BYTES = 1024 * 1024 * 1024
export const ANTIGRAVITY_TARGETS = {
  'mac-arm64': ['darwin_arm64', 'darwin-arm', 'cli_mac_arm64.tar.gz'],
  'mac-x64': ['darwin_amd64', 'darwin-x64', 'cli_mac_x64.tar.gz'],
  'linux-arm64': ['linux_arm64', 'linux-arm', 'cli_linux_arm64.tar.gz'],
  'linux-x64': ['linux_amd64', 'linux-x64', 'cli_linux_x64.tar.gz'],
  'win-arm64': ['windows_arm64', 'windows-arm', 'cli_windows_arm64.exe'],
  'win-x64': ['windows_amd64', 'windows-x64', 'cli_windows_x64.exe'],
} as const

const SHA512_HEX = /^[a-f0-9]{128}$/i

export function antigravityManifestUrl(target: RuntimeTargetId): string {
  const [manifestKey] = ANTIGRAVITY_TARGETS[target]
  return `${ANTIGRAVITY_RELEASE_MANIFEST_ORIGIN}/manifests/${manifestKey}.json`
}

export function antigravityArtifactUrl(
  version: string,
  target: RuntimeTargetId,
  buildId: string = ANTIGRAVITY_CLI_BUILD_ID
): string {
  const [, dir, file] = ANTIGRAVITY_TARGETS[target]
  return `${ANTIGRAVITY_ARTIFACT_PREFIX}${version}-${buildId}/${dir}/${file}`
}

export function isValidAntigravityArtifactUrl(url: string, version: string, target: RuntimeTargetId): boolean {
  if (!Object.hasOwn(ANTIGRAVITY_TARGETS, target) || !isStableRuntimeVersion(version)) return false
  const [, dir, file] = ANTIGRAVITY_TARGETS[target]
  const escapedVersion = version.replaceAll('.', '\\.')
  const escapedFile = file.replaceAll('.', '\\.')
  return new RegExp(
    `^https://storage\\.googleapis\\.com/antigravity-public/antigravity-cli/${escapedVersion}-[0-9]+/${dir}/${escapedFile}$`
  ).test(url)
}

export function createAntigravityTarget(
  target: RuntimeTargetId,
  version: string,
  metadata: RuntimeArtifactMetadata
): RuntimeAssetTarget {
  if (!metadata.sha512Base64) throw new Error('Missing Antigravity SHA-512 digest')
  const url = metadata.url ?? antigravityArtifactUrl(version, target)
  if (!isValidAntigravityArtifactUrl(url, version, target)) {
    throw new Error(`Invalid Antigravity artifact URL: ${url}`)
  }
  const windows = target.startsWith('win-')
  const executable = windows ? 'antigravity.exe' : 'antigravity'
  return Object.freeze({
    id: target,
    url,
    archive: windows ? 'file' : 'tar.gz',
    ...(windows ? { fileName: executable } : {}),
    hash: { algorithm: 'sha512' as const, encoding: 'base64' as const, digest: metadata.sha512Base64 },
    downloadBytes: metadata.downloadBytes,
    maxDownloadBytes: metadata.maxDownloadBytes,
    unpackedBytes: metadata.unpackedBytes,
    criticalPaths: [executable],
    executablePath: executable,
  })
}

export const ANTIGRAVITY_RELEASE_PROFILE: RuntimeReleaseProfile = Object.freeze({
  id: 'antigravity-acp-runtime',
  label: 'Google Antigravity CLI',
  maxDownloadBytes: ANTIGRAVITY_MAX_DOWNLOAD_BYTES,
  maxUnpackedBytes: ANTIGRAVITY_MAX_UNPACKED_BYTES,
  supportsTarget: (target: RuntimeTargetId) => Object.hasOwn(ANTIGRAVITY_TARGETS, target),
  artifactUrl: antigravityArtifactUrl,
  isValidArtifactUrl: isValidAntigravityArtifactUrl,
  createTarget: createAntigravityTarget,
})

/** Reads the bounded platform manifest from Google's official Antigravity CLI auto-updater, including its SHA-512 digest. */
export async function discoverAntigravityRelease(
  target: RuntimeTargetId,
  signal?: AbortSignal,
  dependencies: {
    readonly fetch?: typeof fetch
    readonly timeoutMs?: number
    readonly maxResponseBytes?: number
  } = {}
): Promise<RuntimeAssetDefinition> {
  if (!ANTIGRAVITY_RELEASE_PROFILE.supportsTarget(target))
    throw new RuntimeReleaseDiscoveryError('Unsupported Antigravity target')
  const combined = AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(dependencies.timeoutMs ?? 10_000)])
  const maxBytes = dependencies.maxResponseBytes ?? 64 * 1024
  const response = await (dependencies.fetch ?? fetch)(antigravityManifestUrl(target), {
    signal: combined,
    redirect: 'manual',
  })
  if (
    !response.ok ||
    response.redirected ||
    !response.body ||
    Number(response.headers.get('content-length')) > maxBytes
  ) {
    await response.body?.cancel()
    throw new RuntimeReleaseDiscoveryError('Invalid Antigravity release metadata response')
  }
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let bytes = 0
  try {
    while (true) {
      combined.throwIfAborted()
      const { done, value } = await reader.read()
      if (done) break
      bytes += value.byteLength
      if (bytes > maxBytes) throw new RuntimeReleaseDiscoveryError('Antigravity release metadata exceeds size limit')
      chunks.push(value)
    }
  } finally {
    await reader.cancel().catch(() => undefined)
  }
  let metadata: unknown
  try {
    metadata = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch (error) {
    throw new RuntimeReleaseDiscoveryError('Invalid Antigravity release manifest JSON', { cause: error })
  }
  if (
    !isRecord(metadata) ||
    !isStableRuntimeVersion(metadata.version) ||
    typeof metadata.url !== 'string' ||
    !isValidAntigravityArtifactUrl(metadata.url, metadata.version, target) ||
    typeof metadata.sha512 !== 'string' ||
    !SHA512_HEX.test(metadata.sha512)
  ) {
    throw new RuntimeReleaseDiscoveryError('Invalid Antigravity release manifest fields')
  }
  const embedded = RUNTIME_ASSET_REGISTRY['antigravity-acp-runtime']
  if (metadata.version === embedded.version) return embedded
  const sha512Base64 = Buffer.from(metadata.sha512, 'hex').toString('base64')
  return Object.freeze({
    id: 'antigravity-acp-runtime',
    version: metadata.version,
    targets: Object.freeze({
      [target]: createAntigravityTarget(target, metadata.version, {
        url: metadata.url,
        sha512Base64,
        downloadBytes: embedded.targets[target]?.downloadBytes ?? ANTIGRAVITY_MAX_DOWNLOAD_BYTES,
        maxDownloadBytes: ANTIGRAVITY_MAX_DOWNLOAD_BYTES,
        unpackedBytes: ANTIGRAVITY_MAX_UNPACKED_BYTES,
      }),
    }),
  })
}
