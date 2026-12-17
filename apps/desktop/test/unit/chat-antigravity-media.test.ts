import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { tool, type ToolSet } from 'ai'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'

const h = vi.hoisted(() => ({ userData: '' }))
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

import type { ChatMessage } from '../../src/shared/chat'
import { AcpRpcError } from '../../src/main/chat/acp/client'
import { ACP_INVALID_PARAMS_CODE } from '../../src/main/chat/acp/protocol'
import {
  antigravityErrorMessage,
  AntigravityMediaUnsupportedError,
} from '../../src/main/chat/antigravity-subscription/errors'
import {
  closeAntigravityHostMcpServer,
  registerAntigravityHostToolset,
} from '../../src/main/chat/antigravity-subscription/host-mcp'
import { runAntigravityIsolatedPrompt } from '../../src/main/chat/antigravity-subscription/isolated-prompt'
import {
  antigravitySupportsNativeAudio,
  antigravitySupportsNativePdf,
  antigravitySupportsNativeVideo,
  parseAntigravityPromptCapabilities,
} from '../../src/main/chat/antigravity-subscription/models'
import {
  antigravityMediaResourceUri,
  buildAntigravityPromptBlocks,
} from '../../src/main/chat/antigravity-subscription/session'
import {
  buildAntigravityToolMediaSteerPrompt,
  type AntigravityToolMediaPayload,
} from '../../src/main/chat/antigravity-subscription/turn-prompt'
import { saveAudioAttachment, savePdfAttachment, saveVideoAttachment } from '../../src/main/chat/attachment-artifacts'
import { cacheEphemeralToolMedia, clearEphemeralToolMedia } from '../../src/main/chat/tool-output'
import { createFakeAntigravity, type FakeAntigravity } from '../helpers/antigravity-fake'

const WAV_BYTES = Buffer.concat([
  Buffer.from('RIFF', 'ascii'),
  Buffer.from([0x24, 0x00, 0x00, 0x00]),
  Buffer.from('WAVEfmt ', 'ascii'),
  Buffer.alloc(16),
])
const LARGE_WAV_BYTES = Buffer.concat([WAV_BYTES, Buffer.alloc(14_000, 0x11)])
const MP4_BYTES = Buffer.concat([
  Buffer.from([0x00, 0x00, 0x00, 0x18]),
  Buffer.from('ftypisom', 'ascii'),
  Buffer.alloc(16),
])
const PDF_BYTES = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n', 'ascii')

let fake: FakeAntigravity

beforeEach(() => {
  fake = createFakeAntigravity()
  h.userData = mkdtempSync(path.join(os.tmpdir(), 'agy-media-artifacts-'))
})

afterEach(async () => {
  clearEphemeralToolMedia()
  rmSync(h.userData, { recursive: true, force: true })
  await fake.cleanup()
})

afterAll(() => closeAntigravityHostMcpServer())

describe('Antigravity ACP promptCapabilities negotiation & prompt blocks', () => {
  it('parses promptCapabilities and gates native audio, video, and PDF on audio + embeddedContext', () => {
    const modern = parseAntigravityPromptCapabilities({ image: true, audio: true, embeddedContext: true })
    expect(antigravitySupportsNativeAudio(modern)).toBe(true)
    expect(antigravitySupportsNativeVideo(modern)).toBe(true)
    expect(antigravitySupportsNativePdf(modern)).toBe(true)

    const legacy = parseAntigravityPromptCapabilities({ image: true, embeddedContext: true })
    expect(antigravitySupportsNativeAudio(legacy)).toBe(false)
    expect(antigravitySupportsNativeVideo(legacy)).toBe(false)
    expect(antigravitySupportsNativePdf(legacy)).toBe(false)
  })

  it('sanitizes media resource URIs so userData or local directory paths never leak', () => {
    expect(antigravityMediaResourceUri('/Users/alice/Library/Application Support/demo clip.mp4', 'video.mp4')).toBe(
      'file:///demo_clip.mp4'
    )
    expect(antigravityMediaResourceUri('../../secret/../../voice.wav', 'audio.wav')).toBe('file:///voice.wav')
    expect(antigravityMediaResourceUri('...', 'video.mp4')).toBe('file:///video.mp4')
  })

  it('emits native audio, video resource, and PDF resource blocks when supported, and falls back when unsupported', async () => {
    const conversationId = 'conv-agy-blocks'
    const audioSaved = await saveAudioAttachment({
      conversationId,
      bytes: WAV_BYTES,
      mediaType: 'audio/wav',
      label: 'call.wav',
    })
    const videoSaved = await saveVideoAttachment({
      conversationId,
      bytes: MP4_BYTES,
      mediaType: 'video/mp4',
      label: 'demo.mp4',
    })
    const pdfSaved = await savePdfAttachment({ conversationId, bytes: PDF_BYTES, label: 'spec.pdf' })

    const message: ChatMessage = {
      id: 'm1',
      conversationId,
      role: 'user',
      createdAt: 1,
      parts: [
        { id: 'p0', type: 'text', text: 'Inspect all attachments.' },
        {
          id: 'p1',
          type: 'file',
          kind: 'audio',
          name: 'call.wav',
          mediaType: audioSaved.mediaType,
          artifactId: audioSaved.artifactId,
          byteSize: audioSaved.byteSize,
          description: 'Speaker asks about Q4 metrics.',
          descriptionModel: 'gemini-3-pro',
        },
        {
          id: 'p2',
          type: 'file',
          kind: 'video',
          name: '/tmp/userData/demo.mp4',
          mediaType: videoSaved.mediaType,
          artifactId: videoSaved.artifactId,
          byteSize: videoSaved.byteSize,
        },
        {
          id: 'p3',
          type: 'file',
          kind: 'pdf',
          name: 'spec.pdf',
          mediaType: 'application/pdf',
          artifactId: pdfSaved.artifactId,
          byteSize: pdfSaved.byteSize,
          pageCount: 2,
          data: 'Extracted PDF text',
        },
      ],
    }

    const nativeBlocks = buildAntigravityPromptBlocks({
      conversationId,
      message,
      newSession: false,
      instructions: '',
      toolCatalog: '',
      seedTranscript: '',
      dropImages: false,
      supportsAudio: true,
      supportsVideo: true,
      supportsPdf: true,
    })

    expect(nativeBlocks).toContainEqual({
      type: 'audio',
      mimeType: 'audio/wav',
      data: WAV_BYTES.toString('base64'),
    })
    expect(nativeBlocks).toContainEqual({
      type: 'resource',
      resource: {
        uri: 'file:///demo.mp4',
        mimeType: 'video/mp4',
        blob: MP4_BYTES.toString('base64'),
      },
    })
    expect(nativeBlocks).toContainEqual({
      type: 'resource',
      resource: {
        uri: 'file:///spec.pdf',
        mimeType: 'application/pdf',
        blob: PDF_BYTES.toString('base64'),
      },
    })
    // Ensure real path was never leaked into URI
    expect(JSON.stringify(nativeBlocks)).not.toContain('file:///tmp/userData')

    // Legacy server (supportsAudio/Video/Pdf = false): audio uses cached description, video omitted, PDF uses text fallback
    const legacyBlocks = buildAntigravityPromptBlocks({
      conversationId,
      message,
      newSession: false,
      instructions: '',
      toolCatalog: '',
      seedTranscript: '',
      dropImages: false,
      supportsAudio: false,
      supportsVideo: false,
      supportsPdf: false,
    })
    expect(legacyBlocks).toHaveLength(1)
    const text = (legacyBlocks[0] as { type: 'text'; text: string }).text
    expect(text).toContain('Speaker asks about Q4 metrics.')
    expect(text).toContain('cannot process video directly')
    expect(text).toContain('Extracted PDF text')
  })
})

describe('Antigravity isolated prompts & host MCP steering for audio/video', () => {
  it('delivers audio and video blocks in runAntigravityIsolatedPrompt when server advertises capabilities', async () => {
    const manager = fake.manager()
    await manager.login()
    const conn = await manager.connection()
    expect(conn.promptCapabilities).toEqual({ image: true, audio: true, embeddedContext: true })
    conn.release()
    expect(manager.promptCapabilities()).toEqual({ image: true, audio: true, embeddedContext: true })

    const res = await runAntigravityIsolatedPrompt({
      manager,
      accountIdentity: manager.getAccountIdentity(),
      modelId: 'gemini-3.1-pro',
      reasoningEffort: 'low',
      system: 'Describe media.',
      prompt: 'ECHO described-media',
      audios: [{ data: WAV_BYTES.toString('base64'), mimeType: 'audio/wav', name: 'call.wav' }],
      videos: [{ data: MP4_BYTES.toString('base64'), mimeType: 'video/mp4', name: 'demo.mp4' }],
      signal: new AbortController().signal,
    })
    expect(res.text).toBe('described-media')

    const sentPrompt = (fake.requests('session/prompt').at(-1)?.params as { prompt?: unknown[] } | undefined)?.prompt
    expect(sentPrompt).toContainEqual({
      type: 'audio',
      mimeType: 'audio/wav',
      dataLength: WAV_BYTES.toString('base64').length,
    })
    expect(sentPrompt).toContainEqual({
      type: 'resource',
      resource: {
        uri: 'file:///demo.mp4',
        mimeType: 'video/mp4',
        blobLength: MP4_BYTES.toString('base64').length,
      },
    })
  })

  it('rejects audio/video in runAntigravityIsolatedPrompt on legacy servers without audio capability', async () => {
    fake.env.FAKE_ACP_PROMPT_CAPABILITIES = 'legacy'
    const manager = fake.manager()
    await manager.login()

    await expect(
      runAntigravityIsolatedPrompt({
        manager,
        accountIdentity: manager.getAccountIdentity(),
        modelId: 'gemini-3.1-pro',
        reasoningEffort: 'low',
        system: 'Describe video.',
        prompt: 'ECHO should-not-run',
        videos: [{ data: MP4_BYTES.toString('base64'), mimeType: 'video/mp4', name: 'demo.mp4' }],
        signal: new AbortController().signal,
      })
    ).rejects.toBeInstanceOf(AntigravityMediaUnsupportedError)
    expect(fake.requests('session/prompt')).toHaveLength(0)
  })

  async function mediaHost(delivered: boolean, description?: string) {
    const largeAudio = cacheEphemeralToolMedia(LARGE_WAV_BYTES, 'audio', 'audio/wav', { name: 'long.wav' })!
    const video = cacheEphemeralToolMedia(MP4_BYTES, 'video', 'video/mp4', { name: 'clip.mp4' })!
    const tools: ToolSet = {
      read_media: tool({
        description: 'Read media',
        inputSchema: z.object({ kind: z.enum(['audio', 'video']) }),
        execute: async ({ kind }) =>
          kind === 'audio'
            ? { text: 'Read audio long.wav', media: [largeAudio] }
            : { text: 'Read video clip.mp4', media: [video] },
      }),
    }

    const toolset = await registerAntigravityHostToolset(tools)
    const steered: AntigravityToolMediaPayload[] = []
    toolset.setActiveTurn({
      tools,
      signal: new AbortController().signal,
      supportsImages: true,
      supportsAudio: true,
      supportsVideo: true,
      deliverToolMedia: async (payload) => {
        steered.push(payload)
        return delivered
      },
      describeMedia: async () => (description ? { text: description } : null),
      onToolStart: () => {},
      onToolResult: () => {},
    })

    const header = toolset.mcpServer.headers[0]!
    const call = async (kind: 'audio' | 'video') => {
      const response = await fetch(toolset.mcpServer.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', [header.name]: header.value },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'read_media', arguments: { kind } },
        }),
      })
      return ((await response.json()) as { result: { content: Array<Record<string, unknown>> } }).result
    }

    return { toolset, call, steered }
  }

  it.each([undefined, 'The clip shows a kite.'])('reports failed delivery with description %s', async (description) => {
    const { toolset, call } = await mediaHost(false, description)
    try {
      const result = JSON.stringify((await call('video')).content)
      expect(result).toContain(description ?? 'Continue with the available information')
      expect(result).not.toMatch(/does not accept|cannot process|attached in the following message/)
    } finally {
      toolset.dispose()
    }
  })

  it('steers oversized audio (> 10 KiB) and video from host MCP tools via deliverToolMedia', async () => {
    const { toolset, call, steered } = await mediaHost(true)
    const audioRes = await call('audio')
    const videoRes = await call('video')
    expect(steered).toHaveLength(2)
    expect(steered[0]?.audios?.[0]).toMatchObject({ mimeType: 'audio/wav', name: 'long.wav' })
    expect(steered[1]?.videos?.[0]).toMatchObject({ mimeType: 'video/mp4', name: 'clip.mp4' })
    expect(audioRes.content.some((c) => c.type === 'audio')).toBe(false)
    expect(JSON.stringify(audioRes.content)).toContain('attached in the following message')
    expect(JSON.stringify(videoRes.content)).toContain('attached in the following message')

    const steerBlocks = buildAntigravityToolMediaSteerPrompt(steered[1]!)
    expect(steerBlocks).toContainEqual({
      type: 'resource',
      resource: {
        uri: 'file:///clip.mp4',
        mimeType: 'video/mp4',
        blob: MP4_BYTES.toString('base64'),
      },
    })
    toolset.dispose()
  })

  it('translates JSON-RPC -32602 media errors into a friendly message', () => {
    const rpcErr = new AcpRpcError('Invalid params: unsupported video mimeType', ACP_INVALID_PARAMS_CODE)
    const translated = antigravityErrorMessage(rpcErr)
    expect(translated.message).toMatch(/rejected an attached media file/i)
    expect(translated.message).toContain('unsupported video mimeType')
  })
})
