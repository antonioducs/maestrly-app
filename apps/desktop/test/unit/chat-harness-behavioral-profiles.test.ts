import { describe, expect, it } from 'vitest'
import { codexAdapterCapabilities, resolveCodexThreadPolicy } from '../../src/main/chat/harness/adapters/codex'
import { adapterCapabilitiesFor } from '../../src/main/chat/harness/adapters/generic'
import { resolveTransportHarness } from '../../src/main/chat/harness/adapters/responses'
import { harnessCatalogSources } from '../../src/main/chat/harness/catalog'
import { createHarnessSnapshot, snapshotAllowsResume } from '../../src/main/chat/harness/compatibility'
import { resolveChatHarness } from '../../src/main/chat/harness/execution'
import { offeredReasoningEfforts, serializableReasoningEffort } from '../../src/main/chat/harness/policies'
import { createHarnessRegistry } from '../../src/main/chat/harness/registry'
import { resolveHarness } from '../../src/main/chat/harness/resolver'
import { CHAT_SUBSCRIPTION_PROVIDER_KINDS, type ChatProviderKind } from '../../src/shared/chat'

const official = 'https://api.openai.com/v1'
const all: ChatProviderKind[] = ['anthropic', 'openai', 'openai-responses', ...CHAT_SUBSCRIPTION_PROVIDER_KINDS]
const astra: ChatProviderKind[] = ['codex-subscription', 'openai-responses', 'cursor-subscription']
const profiles = [
  { folder: 'claude-opus-5-5', aliases: ['anthropic/claude-opus-5.5'], kinds: all },
  { folder: 'claude-opus-5-6', aliases: ['anthropic/claude-opus-5.6'], kinds: all },
  { folder: 'claude-sonnet-5-5', aliases: ['anthropic/claude-sonnet-5.5'], kinds: all },
  { folder: 'claude-sonnet-5-6', aliases: ['anthropic/claude-sonnet-5.6'], kinds: all },
  { folder: 'claude-fable-5-2', aliases: ['anthropic/claude-fable-5.2'], kinds: all },
  { folder: 'gemini-4-carbon', aliases: ['google/gemini-4-carbon', 'models/gemini-4-carbon'], kinds: all },
  { folder: 'gpt-6.3-astra', aliases: ['gpt-6.2-astra', 'gpt-6.2-sol'], kinds: astra },
]

// Compare with the same model on a default-only catalog, even for profiles without a feature flag.
const baseline = createHarnessRegistry(
  Object.fromEntries(Object.entries(harnessCatalogSources()).filter(([path]) => path.startsWith('profiles/default/')))
)
const facts = {
  requestUserInputAsyncAvailable: true,
  turnSteerAvailable: true,
  turnSettingsUpdateAvailable: true,
  eligibleChatGptSession: true,
  ephemeral: false,
}

it('keeps context management in Maestrly across every catalog binding', () => {
  for (const profile of createHarnessRegistry(harnessCatalogSources()).list()) {
    for (const { overrides } of profile.definition.bindings) {
      expect(overrides.capabilities?.compaction, profile.folderId).not.toBe(true)
      expect(overrides.capabilities?.experimentalContext, profile.folderId).not.toBe(true)
      expect(overrides.runtime?.nativeCompactionFirst, profile.folderId).not.toBe(true)
      expect(overrides.runtime?.experimentalContext, profile.folderId).not.toBe(true)
    }
  }
})

describe.each(profiles)('$folder behavioral contract', ({ folder, aliases, kinds }) => {
  it.each(kinds)('preserves the runtime catalog, capabilities and host policies on %s', (kind) => {
    const adapterCapabilities = adapterCapabilitiesFor(kind, facts)
    for (const modelId of [folder, ...aliases]) {
      const catalog = ['low', 'medium', 'high', 'xhigh', 'max']
      if (modelId === 'gpt-6.3-astra' && kind === 'codex-subscription') catalog.push('persistent')
      for (const runtimeCapabilities of [
        {},
        { experimentalContext: true, compaction: true },
        { parallelTools: false, steering: false },
      ]) {
        const options = { adapterCapabilities, runtimeCapabilities, runtimeReasoningEfforts: catalog }
        const previous = resolveHarness(
          { providerKind: kind, requestedModelId: modelId, officialOpenAIEndpoint: true, ...options },
          baseline
        )
        if (!previous.ok) throw new Error(previous.reason)
        const before = previous.harness
        const { harness, capabilities } = resolveChatHarness(kind, modelId, official, options)
        expect(harness.profileId, modelId).toBe(folder)
        expect(harness.reason).toBe(modelId === folder ? 'matched-requested-model' : 'matched-alias')
        expect(harness.reasoning).toEqual(before.reasoning)
        expect(harness.reasoning.effectiveEfforts).toEqual(catalog)
        expect(offeredReasoningEfforts(harness.reasoning, catalog)).toEqual(catalog)
        for (const effort of catalog) expect(serializableReasoningEffort(harness.reasoning, effort)).toBe(effort)
        expect(harness.modelCapabilities).toEqual(before.modelCapabilities)
        expect(harness.capabilities).toEqual(before.capabilities)
        expect(capabilities).toEqual(resolveTransportHarness(kind, modelId, official, before).capabilities)
        expect(harness.runtime).toEqual(before.runtime)
        expect(harness.progress).toBe('default')
        expect(harness.hooks).toEqual([])
        expect(harness.prompts.styleAndWork).toBeTruthy()
        expect(harness.prompts.styleAndWork).not.toBe(before.prompts.styleAndWork)
        expect(harness.prompts).toEqual({ ...before.prompts, styleAndWork: harness.prompts.styleAndWork })
        expect(snapshotAllowsResume(createHarnessSnapshot(before), harness)).toBe(false)
        expect(snapshotAllowsResume(createHarnessSnapshot(harness), harness)).toBe(true)
        if (kind === 'codex-subscription') {
          expect(resolveCodexThreadPolicy(harness, facts, catalog.at(-1))).toEqual(
            resolveCodexThreadPolicy(before, facts, catalog.at(-1))
          )
        }
      }
    }
  })

  it('does not infer a nearby version', () => {
    expect(resolveChatHarness(kinds[0]!, `${folder}-latest`, official).harness.profileId).toBe('default')
  })
})

describe('current models without specialized prompts', () => {
  it.each(['gemini-4-neon', 'gemini-4-hydrogen'])('keeps xhigh for %s', (modelId) => {
    const catalog = ['low', 'medium', 'high', 'xhigh']
    const { harness } = resolveChatHarness('antigravity-subscription', modelId, undefined, {
      runtimeReasoningEfforts: catalog,
    })
    expect(harness.profileId).toBe('default')
    expect(harness.reasoning.effectiveEfforts).toEqual(catalog)
  })

  it.each(['gpt-6-sol', 'gpt-6.1-sol', 'gpt-6.1-terra', 'gpt-6-luna'])('keeps %s on default', (modelId) => {
    const { harness } = resolveChatHarness('codex-subscription', modelId, undefined, {
      adapterCapabilities: codexAdapterCapabilities(facts),
    })
    expect(harness.profileId).toBe('default')
    expect(harness.capabilities.steering).toBe(true)
  })

  it('keeps the OpenAI profile limited to its exact transports and endpoint', () => {
    for (const kind of all.filter((kind) => !astra.includes(kind))) {
      expect(resolveChatHarness(kind, 'gpt-6.3-astra', official).harness.profileId).toBe('default')
    }
    const gateway = resolveChatHarness('openai-responses', 'gpt-6.3-astra', 'https://gateway.example/v1')
    expect(gateway.harness.profileId).toBe('default')
    expect(resolveChatHarness('openai-responses', 'openai/gpt-6.3-astra', official).harness.profileId).toBe('default')
  })
})
