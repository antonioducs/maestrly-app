import type { UpdatableRuntimeAssetId } from '../../shared/runtime-assets'
import type { RuntimeAssetTarget, RuntimeTargetId } from './registry'

/** Publisher integrity and bounded artifact sizes. */
export interface RuntimeArtifactMetadata {
  readonly url?: string
  readonly sha512Base64?: string
  readonly downloadBytes: number
  readonly maxDownloadBytes: number
  readonly unpackedBytes: number
}

/**
 * What differs between independently updated runtimes. Release stores and update controllers take every
 * runtime-specific rule from here: which targets exist, the accepted artifact URL, the target layout, and the
 * size limits applied to published metadata.
 */
export interface RuntimeReleaseProfile {
  readonly id: UpdatableRuntimeAssetId
  /** Diagnostics only. */
  readonly label: string
  readonly maxDownloadBytes: number
  readonly maxUnpackedBytes: number
  supportsTarget(target: RuntimeTargetId): boolean
  artifactUrl(version: string, target: RuntimeTargetId): string
  /** Optional validator when official artifact URLs include a build identifier in addition to `version`. */
  isValidArtifactUrl?(url: string, version: string, target: RuntimeTargetId): boolean
  createTarget(target: RuntimeTargetId, version: string, metadata: RuntimeArtifactMetadata): RuntimeAssetTarget
}
