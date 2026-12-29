import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  userData: '',
  interpreter: null as { providerId: string; modelId: string; effort?: string } | null,
  antigravityResult: { text: '00:00 User opens Settings and clicks Save.' } as { text: string },
  antigravityError: null as Error | null,
  antigravityCalls: [] as Array<Record<string, unknown>>,
  codexModels: [{ id: 'gpt-6.3-astra', model: 'gpt-6.3-astra', inputModalities: ['text', 'image', 'audio'] }],
  codexResult: { text: '00:00 Speaker says hello world.' } as { text: string },
  codexCalls: [] as Array<Record<string, unknown>>,
}))

vi.mock('electron', () => ({
  app: {
    getPath: () => h.userData,
    getName: () => 'agents-test',
    getVersion: () => '0.0.0-test',
    getLocale: () => 'en-US',
    getAppPath: () => h.userData,
    isPackaged: false,
    on: () => {},
    once: () => {},
  },
}))

vi.mock('../../src/main/store', () => ({
  getAppSetting: (key: string) =>
    key === 'chat.imageInterpreter' && h.interpreter ? JSON.stringify(h.interpreter) : null,
  setAppSetting: (_key: string, val: string) => {
    h.interpreter = val ? JSON.parse(val) : null
  },
  getConversation: () => ({ id: 'conv-1', scope: 'project', cwd: '/tmp' }),
}))

vi.mock('../../src/main/chat/chat-store', () => ({
  getChatMessage: () => null,
  listActiveConversationContextMessages: () => [],
  updateChatMessageParts: vi.fn(),
}))

vi.mock('../../src/main/chat/antigravity-subscription/manager', () => ({
  getAntigravitySubscriptionManager: () => ({
    getAccountIdentity: () => ({ fingerprint: 'agy-fp', epoch: 1 }),
    promptCapabilities: () => ({ image: true, audio: true, embeddedContext: true }),
  }),
}))

vi.mock('../../src/main/chat/antigravity-subscription/isolated-prompt', () => ({
  runAntigravityIsolatedPrompt: vi.fn(async (args: Record<string, unknown>) => {
    h.antigravityCalls.push(args)
    if (h.antigravityError) throw h.antigravityError
    return h.antigravityResult
  }),
}))

vi.mock('../../src/main/chat/codex-subscription/manager', () => ({
  getCodexSubscriptionManager: () => ({
    getStatusSnapshot: () => ({ authenticated: true, account: { type: 'chatgpt', email: 'a@example.com' } }),
    listModels: async () => h.codexModels,
  }),
  codexModelSupportsAudio: (model: { inputModalities?: readonly string[] } | null | undefined) =>
    Array.isArray(model?.inputModalities) && model.inputModalities.includes('audio'),
}))

vi.mock('../../src/main/chat/subscription-failover', () => ({
  runCodexEphemeralWithFailover: vi.fn(
    async (args: {
      modelId: string
      operation: (target: Record<string, unknown>, signal: AbortSignal) => Promise<unknown>
      signal: AbortSignal
    }) => {
      return args.operation(
        {
          providerId: 'builtin_codex_subscription',
          runtimeModelId: args.modelId,
          client: {},
          accountId: null,
        },
        args.signal
      )
    }
  ),
}))

vi.mock('../../src/main/chat/portable-summarizer', () => ({
  summarizeWithCodexRuntime: vi.fn(async (args: Record<string, unknown>) => {
    h.codexCalls.push(args)
    return h.codexResult
  }),
  isolatedSummaryAttemptUsage: () => undefined,
  mergeIsolatedSummaryUsage: (result: unknown) => result,
}))

vi.mock('../../src/main/chat/claude-agent-sdk/manager', () => ({
  getClaudeSubscriptionManager: () => ({
    getStatusSnapshot: () => ({ authenticated: true, accountFingerprint: 'cl-fp', accountEpoch: 1 }),
  }),
}))

vi.mock('../../src/main/chat/catalog', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/chat/catalog')>()
  return {
    ...actual,
    getProvider: (id: string) => ({ id, name: id, baseURL: '' }),
  }
})

vi.mock('../../src/main/chat/model-fallback/config', () => ({
  getModelFallbackConfig: () => ({ enabled: false, entries: [] }),
}))

import type { MessagePart } from '../../src/shared/chat'
import { saveAudioAttachment, saveVideoAttachment } from '../../src/main/chat/attachment-artifacts'
import { setImageInterpreter } from '../../src/main/chat/image-interpreter'
import {
  describeConversationMedia,
  describeEphemeralToolMedia,
  hasMediaToDescribe,
  resetMediaInterpreterCaches,
} from '../../src/main/chat/media-interpreter'
import { cacheEphemeralToolMedia, clearEphemeralToolMedia } from '../../src/main/chat/tool-output'

const MP3_BYTES = Buffer.concat([
  Buffer.from('ID3', 'ascii'),
  Buffer.from([0x03, 0x00, 0x00, 0, 0, 0, 0x0a]),
  Buffer.alloc(16),
])
const FLAC_BYTES = Buffer.concat([Buffer.from('fLaC', 'ascii'), Buffer.alloc(16)])
const MP4_BYTES = Buffer.concat([
  Buffer.from([0x00, 0x00, 0x00, 0x18]),
  Buffer.from('ftypisom', 'ascii'),
  Buffer.alloc(16),
])

beforeEach(() => {
  h.userData = mkdtempSync(path.join(os.tmpdir(), 'media-interp-'))
  h.interpreter = null
  h.antigravityError = null
  h.antigravityCalls.length = 0
  h.codexCalls.length = 0
  h.codexModels = [{ id: 'gpt-6.3-astra', model: 'gpt-6.3-astra', inputModalities: ['text', 'image', 'audio'] }]
  resetMediaInterpreterCaches()
})

afterEach(() => {
  clearEphemeralToolMedia()
  rmSync(h.userData, { recursive: true, force: true })
})

describe('multimodal media-interpreter', () => {
  it('describes video attachments via Antigravity and writes description + descriptionModel onto the part', async () => {
    h.interpreter = { providerId: 'builtin_antigravity_subscription', modelId: 'gemini-3.1-pro' }
    const saved = await saveVideoAttachment({
      conversationId: 'conv-1',
      bytes: MP4_BYTES,
      mediaType: 'video/mp4',
      label: 'demo.mp4',
    })
    const pendingParts: MessagePart[] = [
      {
        id: 'part-vid-1',
        type: 'file',
        kind: 'video',
        name: 'demo.mp4',
        mediaType: saved.mediaType,
        artifactId: saved.artifactId,
        byteSize: saved.byteSize,
      },
    ]

    expect(hasMediaToDescribe('conv-1', pendingParts, { describeAudio: false, describeVideo: true })).toBe(true)
    expect(hasMediaToDescribe('conv-1', pendingParts, { describeAudio: true, describeVideo: false })).toBe(false)
    const codex = { describeAudio: false, describeVideo: true, codexVideo: true }
    expect(hasMediaToDescribe('conv-1', pendingParts, codex)).toBe(false)
    expect(
      hasMediaToDescribe('conv-1', [{ ...pendingParts[0], mediaType: 'video/quicktime' } as MessagePart], codex)
    ).toBe(true)

    const result = await describeConversationMedia({
      conversationId: 'conv-1',
      cwd: '/tmp',
      pendingParts,
      needs: { describeAudio: false, describeVideo: true },
      signal: new AbortController().signal,
    })

    expect(result).toEqual({ described: 1, historyChanged: false })
    expect(h.antigravityCalls).toHaveLength(1)
    expect(h.antigravityCalls[0]?.videos).toEqual([
      { data: MP4_BYTES.toString('base64'), mimeType: 'video/mp4', name: 'demo.mp4' },
    ])
    const filePart = pendingParts[0] as Extract<MessagePart, { type: 'file' }>
    expect(filePart.description).toBe('00:00 User opens Settings and clicks Save.')
    expect(filePart.descriptionModel).toContain('gemini-3.1-pro')
  })

  it('describes audio/mpeg via Codex audio-capable model and skips video/FLAC as unsuitable', async () => {
    h.interpreter = { providerId: 'builtin_codex_subscription', modelId: 'gpt-6.3-astra' }
    const mp3 = await saveAudioAttachment({
      conversationId: 'conv-1',
      bytes: MP3_BYTES,
      mediaType: 'audio/mpeg',
      label: 'voice.mp3',
    })
    const flac = await saveAudioAttachment({
      conversationId: 'conv-1',
      bytes: FLAC_BYTES,
      mediaType: 'audio/flac',
      label: 'hi.flac',
    })
    const mp4 = await saveVideoAttachment({
      conversationId: 'conv-1',
      bytes: MP4_BYTES,
      mediaType: 'video/mp4',
      label: 'clip.mp4',
    })
    const pendingParts: MessagePart[] = [
      {
        id: 'p-mp3',
        type: 'file',
        kind: 'audio',
        name: 'voice.mp3',
        mediaType: mp3.mediaType,
        artifactId: mp3.artifactId,
        byteSize: mp3.byteSize,
      },
      {
        id: 'p-flac',
        type: 'file',
        kind: 'audio',
        name: 'hi.flac',
        mediaType: flac.mediaType,
        artifactId: flac.artifactId,
        byteSize: flac.byteSize,
      },
      {
        id: 'p-mp4',
        type: 'file',
        kind: 'video',
        name: 'clip.mp4',
        mediaType: mp4.mediaType,
        artifactId: mp4.artifactId,
        byteSize: mp4.byteSize,
      },
    ]

    const result = await describeConversationMedia({
      conversationId: 'conv-1',
      cwd: '/tmp',
      pendingParts,
      needs: { describeAudio: true, describeVideo: true },
      signal: new AbortController().signal,
    })

    expect(result).toEqual({ described: 1, historyChanged: false })
    expect(h.codexCalls).toHaveLength(1)
    expect((h.codexCalls[0]?.audios as Array<{ mediaType: string }>)?.[0]?.mediaType).toBe('audio/mpeg')
    expect((pendingParts[0] as Extract<MessagePart, { type: 'file' }>).description).toBe(
      '00:00 Speaker says hello world.'
    )
    expect((pendingParts[1] as Extract<MessagePart, { type: 'file' }>).description).toBeUndefined()
    expect((pendingParts[2] as Extract<MessagePart, { type: 'file' }>).description).toBeUndefined()
  })

  it('caches failures for incapable interpreters and clears caches on setImageInterpreter', async () => {
    h.interpreter = { providerId: 'builtin_antigravity_subscription', modelId: 'gemini-3.1-pro' }
    h.antigravityError = new Error('transient failure')
    const media = cacheEphemeralToolMedia(MP4_BYTES, 'video', 'video/mp4', { name: 'fail.mp4' })!

    expect(
      await describeEphemeralToolMedia({
        media,
        conversationId: 'conv-1',
        cwd: '/tmp',
        signal: new AbortController().signal,
      })
    ).toBeNull()
    expect(
      await describeEphemeralToolMedia({
        media,
        conversationId: 'conv-1',
        cwd: '/tmp',
        signal: new AbortController().signal,
      })
    ).toBeNull()
    // 3rd call hits the negative cache — no extra interpreter invocation
    expect(
      await describeEphemeralToolMedia({
        media,
        conversationId: 'conv-1',
        cwd: '/tmp',
        signal: new AbortController().signal,
      })
    ).toBeNull()
    expect(h.antigravityCalls).toHaveLength(2)

    // Updating interpreter setting clears media interpreter caches and rearms attempts
    h.antigravityError = null
    setImageInterpreter({ providerId: 'builtin_antigravity_subscription', modelId: 'gemini-3.1-pro' })
    const recovered = await describeEphemeralToolMedia({
      media,
      conversationId: 'conv-1',
      cwd: '/tmp',
      signal: new AbortController().signal,
    })
    expect(recovered?.text).toBe('00:00 User opens Settings and clicks Save.')
    expect(h.antigravityCalls).toHaveLength(3)
  })

  it('deduplicates concurrent in-flight describeEphemeralToolMedia calls', async () => {
    h.interpreter = { providerId: 'builtin_antigravity_subscription', modelId: 'gemini-3.1-pro' }
    const media = cacheEphemeralToolMedia(MP4_BYTES, 'video', 'video/mp4', { name: 'shared.mp4' })!

    const [a, b] = await Promise.all([
      describeEphemeralToolMedia({
        media,
        conversationId: 'conv-1',
        cwd: '/tmp',
        signal: new AbortController().signal,
      }),
      describeEphemeralToolMedia({
        media,
        conversationId: 'conv-1',
        cwd: '/tmp',
        signal: new AbortController().signal,
      }),
    ])

    expect(h.antigravityCalls).toHaveLength(1)
    expect(a).toEqual(b)
    expect(a?.text).toBe('00:00 User opens Settings and clicks Save.')
  })

  it('fails cleanly when interpreter is configured on a provider without audio/video support (e.g. Claude)', async () => {
    h.interpreter = { providerId: 'builtin_claude_subscription', modelId: 'claude-sonnet-4-6' }
    const media = cacheEphemeralToolMedia(MP3_BYTES, 'audio', 'audio/mpeg', { name: 'clip.mp3' })!

    const result = await describeEphemeralToolMedia({
      media,
      conversationId: 'conv-1',
      cwd: '/tmp',
      signal: new AbortController().signal,
    })
    expect(result).toBeNull()
    expect(h.antigravityCalls).toHaveLength(0)
    expect(h.codexCalls).toHaveLength(0)
  })
})
