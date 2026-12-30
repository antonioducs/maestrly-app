import { NO_HARNESS_CAPABILITIES, type HarnessCapabilityClaims } from '../../../../shared/harness'
import { resolveHarness } from '../resolver'
import { harnessRegistry } from '../catalog'
import { captureHarnessFlags } from '../flags'
import type { ResolveChatHarnessOptions } from '../execution'
import type { ResolvedHarness } from '../types'

/**
 * The Antigravity ACP server keeps its native system prompt and appends Maestrly's instructions via session metadata.
 * The static profile has no turn controls. The runner publishes a live steering port only while its
 * ACP prompt is active, independently of Responses or Codex capabilities.
 */
export function antigravityAdapterCapabilities(): HarnessCapabilityClaims {
  return { ...NO_HARNESS_CAPABILITIES }
}

export function resolveAntigravityHarness(modelId: string, options: ResolveChatHarnessOptions = {}): ResolvedHarness {
  const result = resolveHarness(
    {
      ...options,
      providerKind: 'antigravity-subscription',
      requestedModelId: modelId,
      flags: options.flags ?? captureHarnessFlags(),
      adapterCapabilities: antigravityAdapterCapabilities(),
    },
    harnessRegistry()
  )
  if (!result.ok) throw new Error(result.reason)
  return result.harness
}
