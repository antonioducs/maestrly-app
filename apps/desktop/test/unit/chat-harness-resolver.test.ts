import { describe, expect, it, vi } from 'vitest'
import { chatDiag } from '../../src/main/chat/diag-log'
import { buildCodexThreadHarness } from '../../src/main/chat/harness/adapters/codex'
import { harnessRegistry } from '../../src/main/chat/harness/catalog'
import { resolveChatHarness, resolveChatHarnessExecution } from '../../src/main/chat/harness/execution'
import { resolveGitHubCopilotHarness } from '../../src/main/chat/harness/adapters/copilot'
import { offeredReasoningEfforts, serializableReasoningEffort } from '../../src/main/chat/harness/policies'
import { resolveHarness } from '../../src/main/chat/harness/resolver'
import type { ChatProviderKind } from '../../src/shared/chat'
import type { HarnessCapabilityClaims } from '../../src/shared/harness'

vi.mock('../../src/main/chat/diag-log', () => ({ chatDiag: vi.fn() }))

const OFFICIAL = 'https://api.openai.com/v1'
const registry = harnessRegistry()

const codexAdapter: HarnessCapabilityClaims = {
  responsesTools: true,
  persistedReasoning: true,
  encryptedReasoning: true,
  reasoningContext: true,
  compaction: true,
  parallelTools: true,
  steering: true,
  asyncTools: true,
  configurationUpdates: true,
  experimentalContext: true,
}

const behavior = (
  requestedModelId: string,
  extra: {
    resolvedModelId?: string | null
    flags?: Record<string, boolean>
    frozen?: boolean
    frozenBehaviorProfileId?: string | null
  } = {}
) => resolveHarness({ providerKind: 'claude-subscription', requestedModelId, ...extra }, registry)

describe('harness resolver: identity matching', () => {
  it('activates a specialized profile only for the exact official BYOK model id', () => {
    const execution = resolveChatHarness('openai-responses', 'gpt-6-astra', OFFICIAL, {
      adapterCapabilities: codexAdapter,
    })
    expect(execution.modelHarnessProfileId).toBe('openai-gpt-6-astra-v1')
    expect(execution.promptProfile).toBe('maestrly-openai-gpt-6-astra@v1')
    expect(execution.harness.capabilities).toMatchObject({
      encryptedReasoning: true,
      compaction: false,
      experimentalContext: false,
      steering: true,
    })
  })

  it('honors the case-insensitivity a profile declares, and nothing more', () => {
    expect(
      resolveChatHarness('codex-subscription', 'GPT-6-ASTRA', undefined, { adapterCapabilities: codexAdapter })
        .modelHarnessProfileId
    ).toBe('openai-gpt-6-astra-v1')
    for (const modelId of ['opus', 'claude-opus-5-latest', 'gateway/claude-opus-5', 'CLAUDE-OPUS-5']) {
      const resolution = behavior(modelId)
      expect(resolution.ok && resolution.harness.identity.behaviorProfileId, modelId).toBeNull()
    }
  })

  it('keeps the exact Sol prompt identity without splitting Codex Sol/Luna continuity', () => {
    expect(resolveChatHarness('openai-responses', 'gpt-5.6-sol', OFFICIAL).modelHarnessProfileId).toBe(
      'openai-gpt-5.6-sol-v1'
    )
    expect(resolveChatHarness('codex-subscription', 'gpt-5.6-sol').modelHarnessProfileId).toBe('openai-default-v1')
    expect(resolveChatHarness('codex-subscription', 'gpt-5.6-luna').modelHarnessProfileId).toBe('openai-default-v1')
    expect(resolveChatHarness('codex-subscription', 'gpt-5.6-sol').harness.contractId).toBe(
      resolveChatHarness('codex-subscription', 'gpt-5.6-luna').harness.contractId
    )
  })

  it.each([
    ['openai-responses', 'gpt-6-astra-latest', OFFICIAL],
    ['openai-responses', 'Astra', OFFICIAL],
    ['openai-responses', 'gpt-6-astra-mini', OFFICIAL],
    ['openai-responses', 'gpt-6-future', OFFICIAL],
    ['openai-responses', 'gpt-6-astra', 'https://gateway.example/v1'],
    ['openai', 'gpt-6-astra', OFFICIAL],
  ] as const)('fails closed for provider=%s model=%s base=%s', (providerKind, modelId, baseURL) => {
    expect(
      resolveChatHarness(providerKind as ChatProviderKind, modelId, baseURL, { adapterCapabilities: codexAdapter })
        .modelHarnessProfileId
    ).toBe('openai-default-v1')
  })

  it('prefers the canonical identity confirmed by the transport over the requested alias', () => {
    const aliased = behavior('opus', { resolvedModelId: 'claude-opus-5' })
    expect(aliased.ok && aliased.harness.identity.behaviorProfileId).toBe('maestrly-opus-5-v1')
    expect(aliased.ok && aliased.harness.reason).toBe('matched-resolved-model')
    const mismatched = behavior('claude-opus-5', { resolvedModelId: 'claude-fable-5-1' })
    expect(mismatched.ok && mismatched.harness.identity.behaviorProfileId).toBe('maestrly-fable-5.1-v1')
    const unknownCanonical = behavior('claude-opus-5', { resolvedModelId: 'claude-sonnet-5' })
    expect(unknownCanonical.ok && unknownCanonical.harness.identity.behaviorProfileId).toBeNull()
  })
})

describe('harness resolver: flags', () => {
  it('keeps each profile flag independent', () => {
    expect(behavior('claude-opus-5', { flags: { 'chat.opus5Profile': false } })).toMatchObject({
      ok: true,
      harness: { reason: 'disabled', identity: { behaviorProfileId: null } },
    })
    const opus = behavior('claude-opus-5', { flags: { 'chat.fable51Profile': false } })
    expect(opus.ok && opus.harness.identity.behaviorProfileId).toBe('maestrly-opus-5-v1')
    const fable = behavior('claude-fable-5-1', { flags: { 'chat.opus5Profile': false } })
    expect(fable.ok && fable.harness.identity.behaviorProfileId).toBe('maestrly-fable-5.1-v1')
  })

  it('does not mutate an already resolved contract when a later execution flips a flag', () => {
    const first = behavior('claude-fable-5-1')
    expect(first.ok).toBe(true)
    if (!first.ok) return
    const second = behavior('claude-fable-5-1', { flags: { 'chat.fable51Profile': false } })
    expect(second.ok && second.harness.identity.behaviorProfileId).toBeNull()
    expect(first.harness.identity.behaviorProfileId).toBe('maestrly-fable-5.1-v1')
  })

  it('resolves concurrent executions of different profiles independently', () => {
    const [fable, opus, plain] = [
      behavior('claude-fable-5-1'),
      behavior('claude-opus-5'),
      behavior('claude-sonnet-4'),
    ]
    expect([
      fable.ok && fable.harness.profileId,
      opus.ok && opus.harness.profileId,
      plain.ok && plain.harness.profileId,
    ]).toEqual(['claude-fable-5-1', 'claude-opus-5', 'default'])
  })
})

describe('harness resolver: frozen executions', () => {
  it('reproduces the frozen behavioral identity and refuses everything else', () => {
    for (const [modelId, profileId] of [
      ['claude-opus-5', 'maestrly-opus-5-v1'],
      ['claude-fable-5-1', 'maestrly-fable-5.1-v1'],
    ] as const) {
      const legacy = behavior(modelId, { frozen: true, frozenBehaviorProfileId: null })
      expect(legacy.ok && legacy.harness.reason).toBe('frozen-legacy')
      expect(legacy.ok && legacy.harness.identity.behaviorProfileId).toBeNull()

      const frozen = behavior(modelId, { frozen: true, frozenBehaviorProfileId: profileId })
      expect(frozen.ok && frozen.harness.identity.behaviorProfileId).toBe(profileId)

      expect(behavior(modelId, { frozen: true, frozenBehaviorProfileId: 'unknown-v2' })).toEqual({
        ok: false,
        reason: 'frozen-profile-mismatch',
      })
      expect(
        behavior(modelId, {
          frozen: true,
          frozenBehaviorProfileId: profileId,
          resolvedModelId: 'claude-sonnet-5',
        })
      ).toEqual({ ok: false, reason: 'frozen-profile-mismatch' })
    }
  })

  it('applies a frozen profile even when its live flag would disable it', () => {
    const frozen = behavior('claude-opus-5', {
      frozen: true,
      frozenBehaviorProfileId: 'maestrly-opus-5-v1',
      flags: { 'chat.opus5Profile': false },
    })
    expect(frozen.ok && frozen.harness.identity.behaviorProfileId).toBe('maestrly-opus-5-v1')
  })
})

describe('harness resolver: capabilities and efforts', () => {
  it.each(['codex-subscription', 'openai-responses'] as const)(
    'never grants a behavior-only profile extra capabilities from positive runtime facts on %s',
    (kind) => {
      const options = {
        adapterCapabilities: codexAdapter,
        runtimeCapabilities: { experimentalContext: true, compaction: true, reasoningContext: true },
      }
      const baseline = resolveChatHarness(kind, 'unprofiled', OFFICIAL, { adapterCapabilities: codexAdapter }).harness
      const profile = resolveChatHarness(kind, 'claude-opus-5', OFFICIAL, options).harness
      expect(profile.profileId).toBe('claude-opus-5')
      expect(profile.modelCapabilities).toEqual(baseline.modelCapabilities)
      expect(profile.capabilities).toEqual(baseline.capabilities)
    }
  )

  it.each([
    ['gpt-5.6-sol', 'unsupported-transport'],
    ['gpt-6-astra', 'disabled'],
  ])('uses the complete default Codex contract for %s (%s)', (modelId, reason) => {
    for (const runtimeCapabilities of [{}, { parallelTools: false, experimentalContext: true }]) {
      const options = { flags: { 'chat.astraHarness': false }, adapterCapabilities: codexAdapter, runtimeCapabilities }
      const fallback = resolveChatHarness('codex-subscription', 'gpt-6-luna', undefined, options)
      const actual = resolveChatHarness('codex-subscription', modelId, undefined, options)
      expect(actual).toEqual({ ...fallback, harness: { ...fallback.harness, reason } })
    }
  })

  it.each(['unprofiled', 'gpt-5.6-sol', 'gpt-6.3-astra'])('keeps portable Codex controls for %s', (modelId) => {
    const thread = buildCodexThreadHarness({
      modelId,
      flags: {},
      eligibleChatGptSession: true,
      ephemeral: false,
      requestUserInputAsyncAvailable: true,
      turnSteerAvailable: true,
      turnSettingsUpdateAvailable: true,
      runtimeCapabilities: { experimentalContext: true, compaction: true },
      runtimeReasoningEfforts: ['high', 'persistent'],
      reasoningEffort: 'persistent',
    })
    expect(thread).toMatchObject({
      modelHarnessProfileId: 'openai-default-v1',
      reasoningEffort: 'persistent',
      asyncQuestionGuidance: true,
      nativeCompactionFirst: false,
      experimentalContextEnabled: false,
      declaresExperimentalContext: false,
    })
    expect(thread.capabilities).toEqual({
      steering: true,
      configurationUpdates: true,
      parallelTools: true,
      asyncTools: true,
      responsesTools: false,
      persistedReasoning: false,
      encryptedReasoning: false,
      reasoningContext: false,
      compaction: false,
      experimentalContext: false,
    })
  })

  it('keeps runtime and adapter denials local to each resolution of the same Codex contract', () => {
    const resolve = (runtimeCapabilities: HarnessCapabilityClaims, adapterCapabilities: HarnessCapabilityClaims) =>
      resolveChatHarness('codex-subscription', 'gpt-6.2-sol', undefined, { runtimeCapabilities, adapterCapabilities })
    const denied = resolve(
      { parallelTools: false, asyncTools: false },
      { ...codexAdapter, steering: false, configurationUpdates: false }
    )
    const allowed = resolve({}, codexAdapter)
    expect(Object.values(denied.harness.capabilities)).not.toContain(true)
    expect(allowed.capabilities).toMatchObject({
      midTurnSteering: true,
      liveReasoningUpdate: true,
      asyncTools: true,
      parallelTools: true,
    })
    expect(allowed.harness.capabilities.parallelTools).toBe(true)
    expect(denied.harness.definitionHash).toBe(allowed.harness.definitionHash)
    expect(Object.values(resolve({}, {}).harness.capabilities)).not.toContain(true)
  })

  it.each([
    ['codex-subscription', 'gpt-6.3-astra', 'persistent', 'gpt-6.3-astra'],
    ['antigravity-subscription', 'gemini-4-neon', 'xhigh', 'default'],
  ] as const)('keeps the runtime catalog authoritative for %s / %s', (kind, modelId, effort, profileId) => {
    const catalog = ['low', 'high', effort]
    const { harness } = resolveChatHarness(kind, modelId, undefined, { runtimeReasoningEfforts: catalog })
    expect(harness.profileId).toBe(profileId)
    expect(harness.reasoning.manifestEfforts).toBeNull()
    expect(harness.reasoning.effectiveEfforts).toEqual(catalog)
    expect(offeredReasoningEfforts(harness.reasoning, catalog)).toEqual(catalog)
    expect(serializableReasoningEffort(harness.reasoning, effort)).toBe(effort)
  })

  it('lets an explicit runtime false disable a manifest capability', () => {
    const execution = resolveChatHarness('codex-subscription', 'gpt-6-astra', undefined, {
      runtimeCapabilities: { reasoningContext: false, parallelTools: false },
      adapterCapabilities: codexAdapter,
    })
    expect(execution.harness.modelCapabilities.reasoningContext).toBe(false)
    expect(execution.harness.capabilities.reasoningContext).toBe(false)
    expect(execution.harness.capabilities.parallelTools).toBe(false)
  })

  it('uses the manifest for absent fields but intersects transport support', () => {
    const execution = resolveChatHarness('codex-subscription', 'gpt-6-astra', undefined, {
      adapterCapabilities: { ...codexAdapter, steering: false, asyncTools: false },
    })
    expect(execution.harness.modelCapabilities.steering).toBe(true)
    expect(execution.harness.capabilities.steering).toBe(false)
    expect(execution.harness.capabilities.asyncTools).toBe(false)
  })

  it('intersects published efforts with the profile manifest', () => {
    const execution = resolveChatHarness('codex-subscription', 'gpt-6-astra', undefined, {
      adapterCapabilities: codexAdapter,
      runtimeReasoningEfforts: ['minimal', 'high', 'future-effort'],
    })
    expect(execution.harness.reasoning.effectiveEfforts).toEqual(['high'])
  })

  it('never serializes an interface reset or a non-serializable tier', () => {
    const astra = resolveChatHarness('codex-subscription', 'gpt-6-astra', undefined, {
      adapterCapabilities: codexAdapter,
    }).harness.reasoning
    expect(serializableReasoningEffort(astra, 'none')).toBeNull()
    expect(serializableReasoningEffort(astra, 'minimal')).toBeNull()
    expect(serializableReasoningEffort(astra, 'off')).toBeNull()
    expect(serializableReasoningEffort(astra, 'default')).toBeNull()
    expect(serializableReasoningEffort(astra, 'ultra')).toBe('ultra')
    const plain = resolveChatHarness('codex-subscription', 'gpt-5.6-sol').harness.reasoning
    expect(serializableReasoningEffort(plain, 'anything')).toBe('anything')
    expect(serializableReasoningEffort(plain, 'off')).toBeNull()
  })

  it('does not apply a specialized transport policy when the endpoint is unsupported', () => {
    const gateway = resolveChatHarness('openai-responses', 'gpt-6-astra', 'https://gateway.example/v1')
    expect(gateway.harness.reason).toBe('unsupported-endpoint')
    expect(gateway.harness.runtime.promptCacheTtl).toBeNull()
    expect(gateway.capabilities.responseItems).toBe(true)
  })
})

describe('harness fallback diagnostics', () => {
  it('records one event per successful fallback without exposing endpoint data or logging the pure resolver', () => {
    const diag = vi.mocked(chatDiag).mockClear()
    behavior('claude-sonnet-4')
    resolveChatHarnessExecution('codex-subscription', 'gpt-6-luna', undefined, { metadataOnly: true })
    resolveChatHarnessExecution('openai-responses', 'gpt-6-astra', OFFICIAL)
    resolveChatHarnessExecution('claude-subscription', 'unknown', undefined, {
      frozen: true,
      frozenBehaviorProfileId: 'missing',
    })
    expect(diag).not.toHaveBeenCalled()
    resolveChatHarnessExecution('openai-responses', 'alias', 'https://gateway.example/v1?private=test', {
      resolvedModelId: 'gpt-6.3-astra',
    })
    expect(diag).toHaveBeenCalledExactlyOnceWith({
      kind: 'harness-profile-fallback',
      transport: 'openai-responses',
      model: 'gpt-6.3-astra',
      reason: 'unsupported-endpoint',
    })
    resolveChatHarnessExecution('codex-subscription', 'gpt-5.6-sol')
    expect(diag).toHaveBeenCalledTimes(2)
    expect(diag).toHaveBeenLastCalledWith({
      kind: 'harness-profile-fallback',
      transport: 'codex-subscription',
      model: 'gpt-5.6-sol',
      reason: 'unsupported-transport',
    })
  })
})

describe('harness resolver: Gemini profiles on every transport', () => {
  const GEMINI_API = 'https://generativelanguage.googleapis.com/v1beta/openai'
  const OPENROUTER = 'https://openrouter.ai/api/v1'
  const models = [
    { folder: 'gemini-4-argon', behavior: 'maestrly-gemini-4-argon-v1', flag: 'chat.geminiArgonProfile' },
    { folder: 'gemini-3.8-flash', behavior: 'maestrly-gemini-3.8-flash-v1', flag: 'chat.gemini38FlashProfile' },
  ] as const

  describe.each(models)('$folder', ({ folder, behavior, flag }) => {
    it.each([
      ['antigravity-subscription', folder, undefined],
      ['openai', `models/${folder}`, GEMINI_API],
      ['openai', folder, GEMINI_API],
      ['openai', `google/${folder}`, OPENROUTER],
      ['openai-responses', `google/${folder}`, OPENROUTER],
      ['cursor-subscription', folder, undefined],
      ['openai', folder.toUpperCase(), GEMINI_API],
    ] as const)('applies on provider=%s model=%s', (providerKind, modelId, baseURL) => {
      const { harness } = resolveChatHarness(providerKind, modelId, baseURL)
      expect(harness.profileId).toBe(folder)
      expect(harness.identity.behaviorProfileId).toBe(behavior)
      expect(harness.prompts.styleAndWork).toContain('# Errors and persistence')
      expect(harness.prompts.subagent).toContain('delegated by another agent')
      expect(harness.reasoning.effectiveEfforts).toEqual(['low', 'medium', 'high'])
    })

    it('never serializes or offers an effort Gemini rejects or maps away', () => {
      const { reasoning } = resolveChatHarness('openai', `models/${folder}`, GEMINI_API).harness
      const rejected = ['minimal', 'none', 'xhigh']
      for (const effort of rejected) expect(serializableReasoningEffort(reasoning, effort)).toBeNull()
      expect(serializableReasoningEffort(reasoning, 'high')).toBe('high')
      const catalog = ['minimal', 'low', 'medium', 'high']
      expect(offeredReasoningEfforts(reasoning, catalog)).toEqual(['low', 'medium', 'high'])
      expect(offeredReasoningEfforts(reasoning, undefined)).toEqual(['low', 'medium', 'high'])
      expect(offeredReasoningEfforts(reasoning, ['high'])).toEqual(['high'])
    })

    it('reaches Copilot through its gateway normalization, on the textual axis only', () => {
      const copilot = resolveGitHubCopilotHarness(`google/${folder}`, registry)
      expect(copilot.family).toBe('generic')
      expect(copilot.promptProfile).toBe(`maestrly-${folder}@v1`)
      expect(copilot.harness.prompts.styleAndWork).toContain('# Errors and persistence')
      expect(copilot.harness.identity.behaviorProfileId).toBeNull()
    })

    it.each([`${folder}-latest`, `vertex/${folder}`, `models/google/${folder}`, folder.replace(/-[a-z]+$/, '')])(
      'fails closed for the near miss %s',
      (modelId) => {
        expect(resolveChatHarness('openai', modelId, GEMINI_API).harness.profileId).toBe('default')
      }
    )

    it('closes with its own flag', () => {
      const { harness } = resolveChatHarness('antigravity-subscription', folder, undefined, {
        flags: { [flag]: false },
      })
      expect(harness.reason).toBe('disabled')
      expect(harness.identity.behaviorProfileId).toBeNull()
    })
  })

  it('leaves the effort axis to the catalog for a model without a manifest', () => {
    const { reasoning } = resolveChatHarness('openai', 'models/gemini-3.1-pro', GEMINI_API).harness
    expect(offeredReasoningEfforts(reasoning, ['minimal', 'high'])).toEqual(['minimal', 'high'])
    expect(offeredReasoningEfforts(reasoning, undefined)).toEqual([])
  })

  it('keeps the Cursor prompt identity convention', () => {
    expect(resolveChatHarness('cursor-subscription', 'gemini-4-argon').harness.identity.promptIdentity).toBe(
      'cursor-native-with-host-gemini-4-argon-v1'
    )
  })
})

describe('harness resolver: gateway identities of the transport-independent profiles', () => {
  it.each([
    ['anthropic/claude-opus-5', 'maestrly-opus-5-v1'],
    ['anthropic/claude-fable-5.1', 'maestrly-fable-5.1-v1'],
  ])('matches the OpenRouter id %s', (modelId, behaviorProfileId) => {
    const { harness } = resolveChatHarness('openai', modelId, 'https://openrouter.ai/api/v1')
    expect(harness.reason).toBe('matched-alias')
    expect(harness.identity.behaviorProfileId).toBe(behaviorProfileId)
  })
})

describe('harness resolver: immutability', () => {
  it('returns a deeply frozen contract', () => {
    const harness = resolveChatHarness('claude-subscription', 'claude-fable-5-1').harness
    expect(Object.isFrozen(harness)).toBe(true)
    expect(Object.isFrozen(harness.prompts)).toBe(true)
    expect(Object.isFrozen(harness.identity)).toBe(true)
    expect(Object.isFrozen(harness.hooks)).toBe(true)
    expect(Object.isFrozen(harness.reasoning.effectiveEfforts)).toBe(true)
    expect(() => {
      ;(harness.identity as { behaviorProfileId: string | null }).behaviorProfileId = 'x'
    }).toThrow()
  })

  it('exposes a distinct contract hash per applied contract', () => {
    const hashes = new Set(
      [
        resolveChatHarness('claude-subscription', 'claude-fable-5-1'),
        resolveChatHarness('claude-subscription', 'claude-opus-5'),
        resolveChatHarness('claude-subscription', 'claude-sonnet-4'),
        resolveChatHarness('codex-subscription', 'gpt-6-astra'),
      ].map((execution) => execution.harness.definitionHash)
    )
    expect(hashes.size).toBe(4)
  })

  it('never reports a frozen mismatch for a non-frozen selection', () => {
    expect(resolveChatHarnessExecution('anthropic', 'anything-at-all').ok).toBe(true)
  })
})
