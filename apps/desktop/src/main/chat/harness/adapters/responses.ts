import { createHash } from 'node:crypto'
import type { JSONObject } from '@ai-sdk/provider'
import type { ChatProviderKind } from '../../../../shared/chat'
import type { HarnessCapabilityClaims } from '../../../../shared/harness'
import type { ResolvedHarness } from '../types'

/**
 * Provider HTTP format and agent behavior are separate axes. A GPT served only through Chat
 * Completions stays on the legacy transport; only Responses endpoints receive the item-oriented
 * protocol. A profile folder never converts a transport.
 */
export type ChatHarnessProfile = 'legacy' | 'openai-responses-v1'

export interface ChatHarnessCapabilities {
  responseItems: boolean
  encryptedReasoning: boolean
  messagePhase: boolean
  strictTools: boolean
  parallelTools: boolean
  promptCacheKey: boolean
  reasoningContext: boolean
  nativeCompaction: boolean
  toolSearch: boolean
  nativeShell: boolean
  nativeApplyPatch: boolean
  websocket: boolean
  midTurnSteering?: boolean
  asyncTools?: boolean
  liveReasoningUpdate?: boolean
  experimentalContext?: boolean
  serializableReasoningEfforts?: readonly string[]
}

const LEGACY_CAPABILITIES: ChatHarnessCapabilities = Object.freeze({
  responseItems: false,
  encryptedReasoning: false,
  messagePhase: false,
  strictTools: false,
  parallelTools: false,
  promptCacheKey: false,
  reasoningContext: false,
  nativeCompaction: false,
  toolSearch: false,
  nativeShell: false,
  nativeApplyPatch: false,
  websocket: false,
  midTurnSteering: false,
  asyncTools: false,
  liveReasoningUpdate: false,
  experimentalContext: false,
  serializableReasoningEfforts: [],
})

export function officialOpenAIEndpoint(baseURL: string | undefined): boolean {
  if (!baseURL) return false
  try {
    const parsed = new URL(baseURL)
    return parsed.protocol === 'https:' && parsed.host.toLowerCase() === 'api.openai.com'
  } catch {
    return false
  }
}

const O_SERIES = /^o\d+(?:-|$)/i

export function isOpenAIModelId(modelId: string): boolean {
  const id = modelId.toLowerCase()
  const base = id.startsWith('ft:') ? id.slice(3) : id
  return O_SERIES.test(base) || /^(?:gpt-|chatgpt-|codex(?:-|$))/.test(base)
}

/** Parse the transport version only. A variant or dated snapshot never selects a behavioral profile. */
function gptVersion(modelId: string): { major: number; minor: number } | null {
  const match = /^gpt-([1-9]\d*)(?:\.(\d+)(?:\.\d+)*)?(?:-[a-z0-9][a-z0-9._-]*)?$/i.exec(modelId)
  if (!match) return null
  const major = Number(match[1])
  const minor = Number(match[2] ?? 0)
  return Number.isSafeInteger(major) && Number.isSafeInteger(minor) ? { major, minor } : null
}

/**
 * Provider-defined tools are not part of the minimum Responses-compatible contract. In particular,
 * the ChatGPT subscription Codex endpoint rejects `{ type: "apply_patch" }` even though it accepts
 * the rest of the Responses harness. Keep the native tool first-party-only until a provider can
 * declare capabilities explicitly; compatible gateways retain the Maestrly edit/write function tools
 * instead of failing the whole request before inference starts.
 */
function supportsOpenAINativeApplyPatch(baseURL?: string): boolean {
  if (!baseURL) return false
  try {
    return new URL(baseURL).hostname.toLowerCase() === 'api.openai.com'
  } catch {
    return false
  }
}

/** What a BYOK Responses run can actually execute today. HTTP/SSE has no steering or live updates. */
export function responsesAdapterCapabilities(): HarnessCapabilityClaims {
  return {
    responsesTools: true,
    persistedReasoning: true,
    encryptedReasoning: true,
    reasoningContext: true,
    compaction: true,
    parallelTools: true,
    steering: false,
    asyncTools: false,
    configurationUpdates: false,
    experimentalContext: false,
  }
}

export interface TransportHarnessResolution {
  profile: ChatHarnessProfile
  capabilities: ChatHarnessCapabilities
}

/**
 * Conservative transport matrix versioned with the app. Advanced features are enabled only for known
 * endpoints and models; unknown IDs still receive the basic Responses ledger without experimental
 * parameters. It consumes the resolved harness contract instead of model-name branches.
 */
export function resolveTransportHarness(
  kind: ChatProviderKind,
  modelId: string,
  baseURL: string | undefined,
  harness: ResolvedHarness & { capabilities: { toolSearch?: boolean } }
): TransportHarnessResolution {
  const efforts = harness.reasoning.effectiveEfforts
  if (kind !== 'openai-responses' || !isOpenAIModelId(modelId)) {
    return {
      profile: 'legacy',
      capabilities: {
        ...LEGACY_CAPABILITIES,
        parallelTools: kind === 'codex-subscription' && harness.capabilities.parallelTools,
        midTurnSteering: harness.capabilities.steering,
        asyncTools: harness.capabilities.asyncTools,
        liveReasoningUpdate: harness.capabilities.configurationUpdates,
        experimentalContext: harness.capabilities.experimentalContext,
        serializableReasoningEfforts: efforts,
      },
    }
  }

  const version = gptVersion(modelId)
  // The SDK's configurable models still support reasoning. The effort catalog decides whether to offer "none".
  const reasoning = O_SERIES.test(modelId) || (version != null && version.major >= 5)
  // Keep existing GPT-5 native tool and context policies scoped to that generation.
  const gpt5Minor = version?.major === 5 ? version.minor : 0
  const gpt5CodexShell = /^gpt-5-codex(?:-|$)/i.test(modelId)
  const structuredPatch = gpt5CodexShell || gpt5Minor >= 1
  // A profile that publishes a manifest owns these axes; otherwise the legacy heuristics remain.
  const manifest = harness.reasoning.manifestEfforts != null

  return {
    profile: 'openai-responses-v1',
    capabilities: {
      responseItems: true,
      encryptedReasoning: reasoning || harness.capabilities.encryptedReasoning,
      messagePhase: reasoning || harness.capabilities.persistedReasoning,
      strictTools: true,
      parallelTools: manifest ? harness.capabilities.parallelTools : true,
      promptCacheKey: true,
      reasoningContext: manifest ? harness.capabilities.reasoningContext : gpt5Minor >= 6,
      nativeCompaction: manifest ? harness.capabilities.compaction : gpt5Minor >= 4,
      // A gateway's model id alone does not establish support for the tool_search extension.
      toolSearch:
        gpt5Minor >= 4 ||
        (version != null && version.major >= 6 && (harness.capabilities.toolSearch ?? officialOpenAIEndpoint(baseURL))),
      // The provider SDK documents local_shell only for the Codex family. Other GPTs keep bash.
      nativeShell: gpt5CodexShell,
      nativeApplyPatch: structuredPatch && supportsOpenAINativeApplyPatch(baseURL),
      // The current runner uses AI SDK HTTP/SSE streaming. Set true only when an actual WS transport exists.
      websocket: false,
      // BYOK currently streams over HTTP/SSE. Model support alone must not advertise these controls.
      midTurnSteering: false,
      asyncTools: false,
      liveReasoningUpdate: false,
      experimentalContext: false,
      serializableReasoningEfforts: efforts,
    },
  }
}

export function isOpenAIResponsesHarness(value: { profile: ChatHarnessProfile } | ChatHarnessProfile): boolean {
  return (typeof value === 'string' ? value : value.profile) === 'openai-responses-v1'
}

/** Single kill-switch boundary used by both main and delegated runs. */
export function isOpenAIHarnessActive(
  enabled: boolean,
  resolution: { profile: ChatHarnessProfile } | ChatHarnessProfile
): boolean {
  return enabled && isOpenAIResponsesHarness(resolution)
}

/**
 * Local automatic compaction is a legacy-transport fallback. When the Responses profile is active and
 * the model supports native compaction, let the API preserve opaque items instead of replacing
 * context with a visual summary.
 */
export function bypassLegacyAutoCompaction(
  openAIHarnessEnabled: boolean,
  resolution: { profile: ChatHarnessProfile; capabilities: Pick<ChatHarnessCapabilities, 'nativeCompaction'> }
): boolean {
  return openAIHarnessEnabled && isOpenAIResponsesHarness(resolution) && resolution.capabilities.nativeCompaction
}

/** OpenAI rejects a `prompt_cache_key` longer than this with HTTP 400. */
export const OPENAI_PROMPT_CACHE_KEY_MAX_LENGTH = 64

const PROMPT_CACHE_KEY_PREFIX = { conversation: 'maestrly:', subagent: 'maestrly:sub:' } as const

/**
 * Deterministic cache-routing key for a stable prompt prefix and tool set. A base64url SHA-256
 * (43 characters) keeps every prefix within OpenAI's limit; a hex digest alone would use 64.
 */
export function openAIPromptCacheKey(
  scope: keyof typeof PROMPT_CACHE_KEY_PREFIX,
  stablePrefix: string,
  toolNames: readonly string[]
): string {
  const digest = createHash('sha256')
    .update(stablePrefix)
    .update('\0')
    .update([...toolNames].sort().join('\0'))
    .digest('base64url')
  return `${PROMPT_CACHE_KEY_PREFIX[scope]}${digest}`
}

/** A key OpenAI accepts; callers omit any other key instead of failing the request. */
export function isValidOpenAIPromptCacheKey(key: string | undefined): key is string {
  return !!key && key.length <= OPENAI_PROMPT_CACHE_KEY_MAX_LENGTH
}

export interface OpenAIHarnessRequestPolicy {
  promptCacheKey: string
  reasoningEnabled: boolean
  /** Rendered-token threshold for server-side compaction. Omit when the effective window is unknown. */
  compactionThreshold?: number
  promptCacheTtl?: '30m'
}

/** Stable Responses profile options. Effort/summary still come from conversation preferences. */
export function openAIHarnessProviderOptions(
  resolution: { profile: ChatHarnessProfile; capabilities: ChatHarnessCapabilities },
  policy: OpenAIHarnessRequestPolicy
): JSONObject {
  if (!isOpenAIResponsesHarness(resolution)) return {}
  const options: JSONObject = {
    store: false,
    include: ['reasoning.encrypted_content'],
    strictJsonSchema: true,
    parallelToolCalls: resolution.capabilities.parallelTools,
    ...(isValidOpenAIPromptCacheKey(policy.promptCacheKey) ? { promptCacheKey: policy.promptCacheKey } : {}),
    // Never silently discard the prefix: the app context guard/compactor controls this boundary.
    truncation: 'disabled',
  }
  if (policy.promptCacheTtl) options.promptCacheOptions = { ttl: policy.promptCacheTtl }
  if (policy.reasoningEnabled && resolution.capabilities.reasoningContext) {
    options.reasoningContext = 'all_turns'
  }
  if (
    resolution.capabilities.nativeCompaction &&
    Number.isSafeInteger(policy.compactionThreshold) &&
    policy.compactionThreshold! > 0
  ) {
    options.contextManagement = [{ type: 'compaction', compactThreshold: policy.compactionThreshold! }]
  }
  return options
}
