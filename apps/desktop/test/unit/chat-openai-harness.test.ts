import { openaiModelCatalog } from '@ai-sdk/openai/internal'
import { describe, expect, it } from 'vitest'
import { effectiveProviderKind } from '../../src/shared/chat'
import {
  bypassLegacyAutoCompaction,
  isOpenAIHarnessActive,
  isOpenAIResponsesHarness,
  isValidOpenAIPromptCacheKey,
  OPENAI_PROMPT_CACHE_KEY_MAX_LENGTH,
  openAIHarnessProviderOptions,
  openAIPromptCacheKey,
  resolveTransportHarness,
} from '../../src/main/chat/harness/adapters/responses'
import { resolveChatHarness as resolveExecution } from '../../src/main/chat/harness/execution'
import type { ChatProviderKind } from '../../src/shared/chat'

/** Legacy-shaped view of the execution contract, so this suite keeps asserting the same facts. */
const resolveChatHarness = (
  kind: ChatProviderKind,
  modelId: string,
  baseURL?: string,
  options: { flags?: Readonly<Record<string, boolean>> } = {}
) => {
  const execution = resolveExecution(kind, modelId, baseURL, options)
  return {
    profile: execution.transport,
    modelHarnessProfileId: execution.modelHarnessProfileId,
    promptProfile: execution.promptProfile,
    capabilities: execution.capabilities,
  }
}

describe('OpenAI harness profile', () => {
  const openAIBaseURL = 'https://api.openai.com/v1'

  it.each(['anthropic', 'openai'] as const)('keeps %s on the legacy harness', (kind) => {
    const resolved = resolveChatHarness(kind, 'gpt-5.6')
    expect(resolved.profile).toBe('legacy')
    expect(resolved.promptProfile).toBe('maestrly-legacy')
    expect(Object.values(resolved.capabilities)).not.toContain(true)
    expect(isOpenAIResponsesHarness(resolved)).toBe(false)
  })

  it('enables basic Responses for OpenAI IDs without capturing third-party models on the same gateway', () => {
    const resolved = resolveChatHarness('openai-responses', 'gpt-future-model')
    expect(resolved).toMatchObject({
      profile: 'openai-responses-v1',
      promptProfile: 'maestrly-openai-generic-v1',
      capabilities: {
        responseItems: true,
        strictTools: true,
        promptCacheKey: true,
        toolSearch: false,
        nativeCompaction: false,
      },
    })
    expect(resolveChatHarness('openai-responses', 'claude-via-responses').profile).toBe('legacy')
    expect(resolveChatHarness('openai-responses', 'future-model').profile).toBe('legacy')
  })

  it.each([
    'gpt-4.1',
    'gpt-5',
    'gpt-5.6-sol',
    'chatgpt-4o-latest',
    'o1',
    'o3-mini',
    'o4-mini',
    'codex-mini-latest',
    'ft:gpt-4.1:acme:custom',
  ])('recognizes OpenAI id %s on Responses transport', (modelId) => {
    expect(resolveChatHarness('openai-responses', modelId).profile).toBe('openai-responses-v1')
  })

  it.each([
    'claude-4-opus',
    'gemini-2.5-pro',
    'deepseek-r1',
    'openai/gpt-5',
  ])('does not capture the third-party or namespaced ID %s', (modelId) => {
    expect(resolveChatHarness('openai-responses', modelId).profile).toBe('legacy')
  })

  it('enables Responses for the official host even when the persisted kind is legacy', () => {
    const kind = effectiveProviderKind(openAIBaseURL, 'openai')
    const resolved = resolveChatHarness(kind, 'gpt-5.6-sol', openAIBaseURL)

    expect(resolved.profile).toBe('openai-responses-v1')
    expect(isOpenAIHarnessActive(true, resolved)).toBe(true)
    expect(isOpenAIHarnessActive(false, resolved)).toBe(false)
  })

  it('applies the kill switch before enabling any Responses profile', () => {
    const responses = resolveChatHarness('openai-responses', 'gpt-5.6-sol')
    expect(isOpenAIHarnessActive(true, responses)).toBe(true)
    expect(isOpenAIHarnessActive(false, responses)).toBe(false)
    expect(isOpenAIHarnessActive(true, resolveChatHarness('openai', 'gpt-5.6-sol'))).toBe(false)
  })

  it('enables modern capabilities only for known models', () => {
    const sol = resolveChatHarness('openai-responses', 'gpt-5.6-sol', openAIBaseURL)
    expect(sol.promptProfile).toBe('codex-gpt-5.6-sol@5bed644')
    expect(sol.capabilities).toMatchObject({
      encryptedReasoning: true,
      messagePhase: true,
      toolSearch: true,
      nativeShell: false,
      nativeApplyPatch: true,
      nativeCompaction: true,
      reasoningContext: true,
      websocket: false,
    })
    expect(resolveChatHarness('openai-responses', 'gpt-5-codex', openAIBaseURL).capabilities).toMatchObject({
      encryptedReasoning: true,
      toolSearch: false,
      nativeShell: true,
      nativeApplyPatch: true,
      nativeCompaction: false,
    })
    expect(resolveChatHarness('openai-responses', 'gpt-5.3-codex', openAIBaseURL).capabilities).toMatchObject({
      toolSearch: false,
      nativeShell: false,
      nativeApplyPatch: true,
      nativeCompaction: false,
    })
    expect(resolveChatHarness('openai-responses', 'gpt-5.1', openAIBaseURL).capabilities).toMatchObject({
      nativeApplyPatch: true,
      nativeShell: false,
      nativeCompaction: false,
      toolSearch: false,
    })
    expect(resolveChatHarness('openai-responses', 'gpt-5.6-sol-2026-07-01').promptProfile).toBe(
      'maestrly-openai-generic-v1'
    )
    expect(resolveChatHarness('openai-responses', 'gpt-5.6-terra').promptProfile).toBe('maestrly-openai-generic-v1')
  })

  it('keeps the existing GPT-5 minor thresholds for dotted patch releases', () => {
    expect(resolveChatHarness('openai-responses', 'gpt-5.4.1', openAIBaseURL).capabilities).toMatchObject({
      encryptedReasoning: true,
      toolSearch: true,
      nativeApplyPatch: true,
      nativeCompaction: true,
      reasoningContext: false,
    })
  })

  it.each([
    'gpt-6',
    'gpt-6.3',
    'gpt-6.3-astra',
    'GPT-6.2-Sol',
    'gpt-6.1-terra',
    'gpt-6-luna',
    'gpt-6-sol',
    'gpt-6.1-sol',
    'gpt-6-2026-10-01',
    'gpt-6.12-astra-2026-12-01',
    'gpt-10-mini',
  ])('uses portable Responses features for %s without changing context or tools', (id) => {
    const resolved = resolveChatHarness('openai-responses', id, openAIBaseURL)
    expect(resolved.modelHarnessProfileId).toBe('openai-default-v1')
    expect(resolved.capabilities).toMatchObject({
      encryptedReasoning: true,
      messagePhase: true,
      toolSearch: true,
      nativeShell: false,
      nativeApplyPatch: false,
      nativeCompaction: false,
      reasoningContext: false,
    })
    expect(bypassLegacyAutoCompaction(true, resolved)).toBe(false)
  })

  it.each([
    undefined,
    'not a URL',
    'http://api.openai.com/v1',
    'https://api.openai.com:8443/v1',
    'https://api.openai.com.gateway.example/v1',
    'https://gateway.example/v1',
  ])('does not infer GPT-6+ tool search from a model id at %s', (baseURL) => {
    for (const model of ['gpt-6-astra', 'gpt-6.3-astra', 'gpt-99-test']) {
      const { capabilities } = resolveChatHarness('openai-responses', model, baseURL)
      expect(capabilities).toMatchObject({ toolSearch: false, encryptedReasoning: true, nativeCompaction: false })
      expect(resolveChatHarness('openai-responses', model, openAIBaseURL).capabilities.toolSearch).toBe(true)
    }
  })

  it('requires a specific effective tool search claim to override the GPT-6+ gateway default', () => {
    const kind = 'openai-responses'
    const model = 'gpt-99-test'
    const gateway = 'https://gateway.example/v1'
    const { harness } = resolveExecution(kind, model, gateway)
    const capabilities = { ...harness.capabilities, responsesTools: true }
    expect(resolveTransportHarness(kind, model, gateway, { ...harness, capabilities }).capabilities.toolSearch).toBe(false)
    const optedIn = { ...harness, capabilities: { ...capabilities, toolSearch: true } }
    expect(resolveTransportHarness(kind, model, gateway, optedIn).capabilities.toolSearch).toBe(true)
    const denied = { ...harness, capabilities: { ...capabilities, toolSearch: false } }
    expect(resolveTransportHarness(kind, model, openAIBaseURL, denied).capabilities.toolSearch).toBe(false)
  })

  it.each(['gpt-6.1-terra', 'gpt-6-luna', 'gpt-6-sol'])('preserves optional reasoning for %s', (id) => {
    const reasoning = openaiModelCatalog[id]?.capabilities.language?.reasoning
    expect(reasoning?.efforts).toContain('none')
    const { harness, capabilities } = resolveExecution('openai-responses', id, openAIBaseURL, {
      runtimeReasoningEfforts: ['none', 'high'],
    })
    expect(capabilities.encryptedReasoning).toBe(reasoning?.support)
    expect(harness.reasoning.effectiveEfforts).toEqual(['none', 'high'])
  })

  it.each(['gpt-4.6', 'gpt-6x', 'gpt-6.3x', 'gpt-6.', 'gpt-6-', 'ft:gpt-6.3-astra:org:id', 'openai/gpt-6'])(
    'does not grant modern transport capabilities to %s',
    (id) => {
      expect(resolveChatHarness('openai-responses', id, openAIBaseURL).capabilities).toMatchObject({
        encryptedReasoning: false,
        toolSearch: false,
        nativeCompaction: false,
        nativeApplyPatch: false,
      })
    }
  )

  it.each(['o1', 'o3-mini', 'o4-mini', 'o5-2026-01-01'])('supports reasoning alone for %s', (id) => {
    expect(resolveChatHarness('openai-responses', id, openAIBaseURL).capabilities).toMatchObject({
      encryptedReasoning: true,
      messagePhase: true,
      toolSearch: false,
      nativeCompaction: false,
    })
  })

  it('does not advertise native apply_patch for Responses gateways that do not declare the extension', () => {
    const proxied = resolveChatHarness('openai-responses', 'gpt-5.6-sol', 'http://localhost:4144/v1')
    expect(proxied.capabilities.nativeApplyPatch).toBe(false)
    expect(proxied.capabilities).toMatchObject({
      responseItems: true,
      toolSearch: true,
      nativeCompaction: true,
    })
    expect(resolveChatHarness('openai-responses', 'gpt-5.6-sol', openAIBaseURL).capabilities.nativeApplyPatch).toBe(
      true
    )
  })

  it('retains legacy automatic compaction only when native compaction is inactive', () => {
    const native = resolveChatHarness('openai-responses', 'gpt-5.6-sol')
    const older = resolveChatHarness('openai-responses', 'gpt-5.3-codex')
    const legacy = resolveChatHarness('openai', 'gpt-5.6-sol')

    expect(bypassLegacyAutoCompaction(true, native)).toBe(true)
    expect(bypassLegacyAutoCompaction(false, native)).toBe(false)
    expect(bypassLegacyAutoCompaction(true, older)).toBe(false)
    expect(bypassLegacyAutoCompaction(true, legacy)).toBe(false)
  })

  it('composes stable options and sends reasoningContext only when supported and active', () => {
    const resolved = resolveChatHarness('openai-responses', 'gpt-5.6')
    expect(
      openAIHarnessProviderOptions(resolved, {
        promptCacheKey: 'maestrly:key',
        reasoningEnabled: true,
        compactionThreshold: 900_000,
      })
    ).toEqual({
      store: false,
      include: ['reasoning.encrypted_content'],
      strictJsonSchema: true,
      parallelToolCalls: true,
      promptCacheKey: 'maestrly:key',
      truncation: 'disabled',
      reasoningContext: 'all_turns',
      contextManagement: [{ type: 'compaction', compactThreshold: 900_000 }],
    })
  })

  it('derives deterministic, scoped prompt cache keys within the OpenAI limit', () => {
    const prefix = 'stable prefix '.repeat(2_000)
    const tools = ['read', 'bash', 'edit']
    const conversation = openAIPromptCacheKey('conversation', prefix, tools)
    const subagent = openAIPromptCacheKey('subagent', prefix, tools)

    expect(OPENAI_PROMPT_CACHE_KEY_MAX_LENGTH).toBe(64)
    for (const key of [conversation, subagent]) {
      expect(key.length).toBeLessThanOrEqual(OPENAI_PROMPT_CACHE_KEY_MAX_LENGTH)
      expect(isValidOpenAIPromptCacheKey(key)).toBe(true)
    }
    expect(conversation).toMatch(/^maestrly:[A-Za-z0-9_-]{43}$/)
    expect(subagent).toMatch(/^maestrly:sub:[A-Za-z0-9_-]{43}$/)
    expect(subagent).not.toBe(conversation)
    expect(openAIPromptCacheKey('conversation', prefix, [...tools].reverse())).toBe(conversation)
    expect(openAIPromptCacheKey('conversation', `${prefix}!`, tools)).not.toBe(conversation)
    expect(openAIPromptCacheKey('conversation', prefix, [...tools, 'write'])).not.toBe(conversation)
  })

  it('omits a prompt cache key that OpenAI would reject', () => {
    const resolved = resolveChatHarness('openai-responses', 'gpt-5.6')
    const tooLong = `maestrly:${'a'.repeat(64)}`
    expect(isValidOpenAIPromptCacheKey(tooLong)).toBe(false)
    expect(
      openAIHarnessProviderOptions(resolved, { promptCacheKey: tooLong, reasoningEnabled: false })
    ).not.toHaveProperty('promptCacheKey')
  })

  it('applies the exact Astra BYOK profile without advertising synchronous-only controls', () => {
    const resolved = resolveChatHarness('openai-responses', 'gpt-6-astra', openAIBaseURL)
    expect(resolved).toMatchObject({
      profile: 'openai-responses-v1',
      modelHarnessProfileId: 'openai-gpt-6-astra-v1',
      promptProfile: 'maestrly-openai-gpt-6-astra@v1',
      capabilities: {
        encryptedReasoning: true,
        reasoningContext: true,
        nativeCompaction: false,
        toolSearch: true,
        parallelTools: true,
        midTurnSteering: false,
        asyncTools: false,
        liveReasoningUpdate: false,
      },
    })
    const options = openAIHarnessProviderOptions(resolved, {
      promptCacheKey: 'maestrly:astra',
      promptCacheTtl: '30m',
      reasoningEnabled: true,
      compactionThreshold: 300_000,
    })
    expect(options).toMatchObject({
      include: ['reasoning.encrypted_content'],
      reasoningContext: 'all_turns',
      parallelToolCalls: true,
      promptCacheOptions: { ttl: '30m' },
    })
    expect(options).not.toHaveProperty('contextManagement')
    expect(bypassLegacyAutoCompaction(true, resolved)).toBe(false)
    expect(options).not.toHaveProperty('temperature')
    expect(options).not.toHaveProperty('topP')
    expect(options).not.toHaveProperty('topLogprobs')
    expect(options).not.toHaveProperty('logprobs')
  })

  it('restores the generic profile when the Astra switch is disabled or endpoint is custom', () => {
    expect(
      resolveChatHarness('openai-responses', 'gpt-6-astra', openAIBaseURL, {
        flags: { 'chat.astraHarness': false },
      }).modelHarnessProfileId
    ).toBe('openai-default-v1')
    expect(
      resolveChatHarness('openai-responses', 'gpt-6-astra', 'https://gateway.example/v1').modelHarnessProfileId
    ).toBe('openai-default-v1')
  })
})
