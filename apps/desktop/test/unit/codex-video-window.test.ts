import { describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import type { CodexAppServerClient, CodexRequestOptions } from '../../src/main/chat/codex-subscription/client'
import { codexContentItemsToHostMcpContent } from '../../src/main/chat/codex-subscription/host-mcp'
import {
  CODEX_VIDEO_MAX_AUDIO_ITEMS,
  CODEX_VIDEO_MAX_FRAMES_PER_CALL,
  CODEX_VIDEO_MAX_IMAGE_BYTES,
  CODEX_VIDEO_MAX_RESPONSE_ITEMS,
  CODEX_VIDEO_MAX_TEXT_ITEM_CHARS,
  CODEX_VIDEO_MAX_TOTAL_MEDIA_BYTES,
  CODEX_VIDEO_MAX_TOTAL_TEXT_CHARS,
  CODEX_VIDEO_VIEW_SERVER,
  CODEX_VIDEO_VIEW_TIMEOUT_MS,
  CODEX_VIDEO_VIEW_TOOL,
  codexVideoWindowSchema,
  viewCodexVideoWindow,
} from '../../src/main/chat/codex-subscription/video-window'
import type { CodexToolContentItem } from '../../src/main/chat/tool-output'

const PNG_BYTES = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(16, 1)])
const JPEG_BYTES = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(16, 2)])
const WEBP_BYTES = Buffer.concat([
  Buffer.from('RIFF', 'ascii'),
  Buffer.from([0x14, 0x00, 0x00, 0x00]),
  Buffer.from('WEBP', 'ascii'),
  Buffer.alloc(12, 3),
])
const GIF_BYTES = Buffer.concat([Buffer.from('GIF89a', 'ascii'), Buffer.alloc(10, 4)])
const WAV_BYTES = Buffer.concat([
  Buffer.from('RIFF', 'ascii'),
  Buffer.from([0x24, 0x00, 0x00, 0x00]),
  Buffer.from('WAVEfmt ', 'ascii'),
  Buffer.alloc(16, 5),
])
const MP3_BYTES = Buffer.concat([
  Buffer.from('ID3', 'ascii'),
  Buffer.from([0x03, 0x00, 0x00, 0, 0, 0, 0x0a]),
  Buffer.alloc(16, 6),
])
const FLAC_BYTES = Buffer.concat([Buffer.from('fLaC', 'ascii'), Buffer.alloc(16, 7)])

const PNG_B64 = PNG_BYTES.toString('base64')
const JPEG_B64 = JPEG_BYTES.toString('base64')
const WEBP_B64 = WEBP_BYTES.toString('base64')
const GIF_B64 = GIF_BYTES.toString('base64')
const WAV_B64 = WAV_BYTES.toString('base64')
const MP3_B64 = MP3_BYTES.toString('base64')
const FLAC_B64 = FLAC_BYTES.toString('base64')

function makeMockClient(impl: (method: string, params?: unknown, options?: CodexRequestOptions) => Promise<unknown>) {
  const request = vi.fn(impl)
  return { request }
}

function makeAbortSignal(): AbortSignal {
  return new AbortController().signal
}

describe('codexVideoWindowSchema', () => {
  it('accepts undefined, empty object, and valid window fields within safe bounds', () => {
    expect(codexVideoWindowSchema.parse(undefined)).toBeUndefined()
    expect(codexVideoWindowSchema.parse({})).toEqual({})
    expect(
      codexVideoWindowSchema.parse({
        start: 0,
        end: 12.5,
        fps: 2,
        resolution: 720,
        modalities: ['frames', 'audio'],
      })
    ).toEqual({
      start: 0,
      end: 12.5,
      fps: 2,
      resolution: 720,
      modalities: ['frames', 'audio'],
    })
    expect(codexVideoWindowSchema.parse({ fps: 0.01, resolution: 64, modalities: ['audio'] })).toEqual({
      fps: 0.01,
      resolution: 64,
      modalities: ['audio'],
    })
    expect(codexVideoWindowSchema.parse({ fps: 60, modalities: ['audio', 'frames'] })).toEqual({
      fps: 60,
      modalities: ['audio', 'frames'],
    })
  })

  it('rejects user reference, path, cursor, extra keys, and prototype-pollution keys', () => {
    const disallowed = [
      { source_ref: 'file_evil' },
      { sourceRef: 'file_evil' },
      { reference: 'file_evil' },
      { path: '/etc/passwd' },
      { cursor: 'next-page' },
      { server: 'other_mcp' },
      { tool: 'other_tool' },
      { threadId: 'thread_other' },
      { start: 0, extra: true },
      JSON.parse('{"__proto__":{"polluted":true}}'),
    ]
    for (const candidate of disallowed) {
      expect(codexVideoWindowSchema.safeParse(candidate).success).toBe(false)
    }
  })

  it('rejects invalid bounds, inverted ranges, duplicate modalities, and non-objects', () => {
    const invalid: unknown[] = [
      null,
      '0-10',
      42,
      [],
      { start: -1 },
      { start: Number.NaN },
      { start: Number.POSITIVE_INFINITY },
      { start: 100_000 },
      { end: 0 },
      { end: -5 },
      { end: Number.NaN },
      { start: 10, end: 10 },
      { start: 10, end: 5 },
      { fps: 0 },
      { fps: -1 },
      { fps: 0.001 },
      { fps: 60.1 },
      { fps: Number.POSITIVE_INFINITY },
      { resolution: 0 },
      { resolution: 32 },
      { resolution: 721 },
      { resolution: 360.5 },
      { resolution: '360p' },
      { modalities: [] },
      { modalities: ['frames', 'frames'] },
      { modalities: ['audio', 'audio'] },
      { modalities: ['video'] },
      { modalities: ['frames', 'audio', 'frames'] },
    ]
    for (const candidate of invalid) {
      expect(codexVideoWindowSchema.safeParse(candidate).success).toBe(false)
    }
  })

  it('serializes cleanly with z.toJSONSchema standalone and nested on a read_media tool schema', () => {
    const standalone = z.toJSONSchema(codexVideoWindowSchema) as {
      type?: string
      additionalProperties?: boolean
      properties?: Record<string, Record<string, unknown>>
    }
    expect(standalone.type).toBe('object')
    expect(standalone.additionalProperties).toBe(false)
    expect(Object.keys(standalone.properties ?? {}).sort()).toEqual(['end', 'fps', 'modalities', 'resolution', 'start'])
    expect(standalone.properties?.fps).toMatchObject({ type: 'number', maximum: 60 })
    expect(standalone.properties?.resolution).toMatchObject({ type: 'integer', minimum: 64, maximum: 720 })
    expect(standalone.properties?.modalities).toMatchObject({
      type: 'array',
      minItems: 1,
      maxItems: 2,
      items: { type: 'string', enum: ['frames', 'audio'] },
    })

    const readMediaParams = z.object({
      path: z.string().min(1),
      video: codexVideoWindowSchema,
    })
    const parentSchema = z.toJSONSchema(readMediaParams) as {
      required?: string[]
      properties?: Record<string, Record<string, unknown>>
    }
    expect(parentSchema.required).toEqual(['path'])
    expect(parentSchema.properties?.video).toMatchObject({
      type: 'object',
      additionalProperties: false,
    })
  })
})

describe('viewCodexVideoWindow', () => {
  it('matches the expected CodexAppServerClient function signature', () => {
    const typed: (args: {
      client: CodexAppServerClient
      threadId: string
      sourceRef: string
      duration: number
      window: unknown
      signal: AbortSignal
    }) => Promise<CodexToolContentItem[]> = viewCodexVideoWindow
    expect(typeof typed).toBe('function')
  })

  it('requests a default first page including sound, preserves response order, and omits truncation when complete', async () => {
    const signal = makeAbortSignal()
    const client = makeMockClient(async () => ({
      content: [
        { type: 'text', text: 'Frame at 0.00s' },
        { type: 'image', mimeType: 'image/png', data: PNG_B64 },
        { type: 'text', text: 'Frame at 1.00s' },
        { type: 'image', mimeType: 'image/jpg; charset=binary', data: `${JPEG_B64.slice(0, 8)}\n${JPEG_B64.slice(8)}` },
        { type: 'image', mimeType: 'image/webp', data: WEBP_B64 },
        { type: 'image', mimeType: 'image/gif', data: GIF_B64 },
        { type: 'text', text: 'Audio 0.00s-10.00s' },
        { type: 'audio', mimeType: 'audio/x-wav', data: WAV_B64.replace(/=+$/, '') },
      ],
    }))

    const items = await viewCodexVideoWindow({
      client,
      threadId: 'thread_1',
      sourceRef: 'file_host_ref_123',
      duration: 10,
      window: undefined,
      signal,
    })

    expect(client.request).toHaveBeenCalledTimes(1)
    expect(client.request).toHaveBeenCalledWith(
      'mcpServer/tool/call',
      {
        threadId: 'thread_1',
        server: CODEX_VIDEO_VIEW_SERVER,
        tool: CODEX_VIDEO_VIEW_TOOL,
        arguments: {
          source_ref: 'file_host_ref_123',
          start: 0,
          end: 10,
          fps: 1,
          resolution: 360,
          modalities: ['frames', 'audio'],
        },
      },
      { signal, timeoutMs: CODEX_VIDEO_VIEW_TIMEOUT_MS }
    )

    expect(items).toEqual([
      {
        type: 'inputText',
        text: 'Video window 0s-10s of 10s (fps: 1, resolution: 360px, modalities: frames, audio; 4 frames, 1 audio clip).',
      },
      { type: 'inputText', text: 'Frame at 0.00s' },
      { type: 'inputImage', imageUrl: `data:image/png;base64,${PNG_B64}` },
      { type: 'inputText', text: 'Frame at 1.00s' },
      { type: 'inputImage', imageUrl: `data:image/jpeg;base64,${JPEG_B64}` },
      { type: 'inputImage', imageUrl: `data:image/webp;base64,${WEBP_B64}` },
      { type: 'inputImage', imageUrl: `data:image/gif;base64,${GIF_B64}` },
      { type: 'inputText', text: 'Audio 0.00s-10.00s' },
      { type: 'inputAudio', audioUrl: `data:audio/wav;base64,${WAV_B64}` },
    ])
  })

  it('paginates long videos on undefined window and instructs the model to use read_media with video param', async () => {
    const client = makeMockClient(async () => ({
      content: [
        { type: 'text', text: 'Frame at 0.00s' },
        { type: 'image', mimeType: 'image/png', data: PNG_B64 },
        { type: 'audio', mimeType: 'audio/mpeg', data: MP3_B64 },
      ],
    }))

    const items = await viewCodexVideoWindow({
      client,
      threadId: 'thread_2',
      sourceRef: 'file_host_long_90s',
      duration: 90,
      window: undefined,
      signal: makeAbortSignal(),
    })

    expect(client.request).toHaveBeenCalledWith(
      'mcpServer/tool/call',
      expect.objectContaining({
        arguments: {
          source_ref: 'file_host_long_90s',
          start: 0,
          end: 30,
          fps: 0.4,
          resolution: 360,
          modalities: ['frames', 'audio'],
        },
      }),
      expect.objectContaining({ timeoutMs: 60_000 })
    )

    expect(items[0]).toEqual({
      type: 'inputText',
      text: 'Video window 0s-30s of 90s (fps: 0.4, resolution: 360px, modalities: frames, audio; 1 frame, 1 audio clip).',
    })
    const trailing = items[items.length - 1]
    expect(trailing).toEqual({
      type: 'inputText',
      text: 'Video window truncated at 30s of 90s (60s remaining). To inspect more, call read_media again with the "video" parameter, e.g. video: {"start":30,"end":60}.',
    })
  })

  it('fits a 30-second video into a single non-truncated default page at 0.4 fps', async () => {
    const client = makeMockClient(async () => ({
      content: [{ type: 'image', mimeType: 'image/png', data: PNG_B64 }],
    }))

    const items = await viewCodexVideoWindow({
      client,
      threadId: 'thread_30s',
      sourceRef: 'file_host_30s',
      duration: 30,
      window: undefined,
      signal: makeAbortSignal(),
    })

    expect(client.request).toHaveBeenCalledWith(
      'mcpServer/tool/call',
      expect.objectContaining({
        arguments: expect.objectContaining({ start: 0, end: 30, fps: 0.4 }),
      }),
      expect.anything()
    )
    expect(items).toHaveLength(2)
    expect(items[0]).toEqual({
      type: 'inputText',
      text: 'Video window 0s-30s of 30s (fps: 0.4, resolution: 360px, modalities: frames, audio; 1 frame, no audio track returned).',
    })
  })

  it('caps explicit windows to max 30 seconds and max 12 frames per call', async () => {
    const client = makeMockClient(async () => ({
      content: [{ type: 'image', mimeType: 'image/png', data: PNG_B64 }],
    }))

    const cappedByTime = await viewCodexVideoWindow({
      client,
      threadId: 'thread_cap',
      sourceRef: 'file_host_cap',
      duration: 120,
      window: { start: 10, end: 80 },
      signal: makeAbortSignal(),
    })
    expect(client.request).toHaveBeenLastCalledWith(
      'mcpServer/tool/call',
      expect.objectContaining({
        arguments: expect.objectContaining({ start: 10, end: 40, fps: 0.4 }),
      }),
      expect.anything()
    )
    expect(cappedByTime[cappedByTime.length - 1]).toEqual({
      type: 'inputText',
      text: 'Video window truncated: requested end 80s was capped to 40s (max 30s per call); 80s remaining after 40s. To inspect more, call read_media again with the "video" parameter, e.g. video: {"start":40,"end":70}.',
    })

    const cappedByFrames = await viewCodexVideoWindow({
      client,
      threadId: 'thread_cap',
      sourceRef: 'file_host_cap',
      duration: 120,
      window: { start: 10, end: 25, fps: 4, resolution: 720, modalities: ['frames'] },
      signal: makeAbortSignal(),
    })
    expect(client.request).toHaveBeenLastCalledWith(
      'mcpServer/tool/call',
      expect.objectContaining({
        arguments: {
          source_ref: 'file_host_cap',
          start: 10,
          end: 13,
          fps: 4,
          resolution: 720,
          modalities: ['frames'],
        },
      }),
      expect.anything()
    )
    expect(cappedByFrames[cappedByFrames.length - 1]).toEqual({
      type: 'inputText',
      text: 'Video window truncated: requested end 25s was capped to 13s (max 12 frames per call at 4 fps); 107s remaining after 13s. To inspect more, call read_media again with the "video" parameter, e.g. video: {"start":13,"end":16,"fps":4,"resolution":720,"modalities":["frames"]}.',
    })
  })

  it('handles 60 fps burst windows cleanly across floating-point boundaries and clamps end to duration', async () => {
    const client = makeMockClient(async () => ({
      content: [{ type: 'image', mimeType: 'image/png', data: PNG_B64 }],
    }))

    const highFps = await viewCodexVideoWindow({
      client,
      threadId: 'thread_60fps',
      sourceRef: 'file_host_60fps',
      duration: 3.3,
      window: { start: 3.1, end: 3.3, fps: 60, resolution: 720, modalities: ['frames'] },
      signal: makeAbortSignal(),
    })
    expect(client.request).toHaveBeenLastCalledWith(
      'mcpServer/tool/call',
      expect.objectContaining({
        arguments: {
          source_ref: 'file_host_60fps',
          start: 3.1,
          end: 3.3,
          fps: 60,
          resolution: 720,
          modalities: ['frames'],
        },
      }),
      expect.anything()
    )
    expect(highFps).toHaveLength(2)

    const clamped = await viewCodexVideoWindow({
      client,
      threadId: 'thread_clamp',
      sourceRef: 'file_host_clamp',
      duration: 45,
      window: { start: 30, end: 90 },
      signal: makeAbortSignal(),
    })
    expect(client.request).toHaveBeenLastCalledWith(
      'mcpServer/tool/call',
      expect.objectContaining({
        arguments: expect.objectContaining({ start: 30, end: 45, fps: 0.8 }),
      }),
      expect.anything()
    )
    expect(clamped).toHaveLength(2)
  })

  it('supports audio-only windows up to 30 seconds without shrinking end for frame caps', async () => {
    const client = makeMockClient(async () => ({
      content: [{ type: 'audio', mimeType: 'audio/wav', data: WAV_B64 }],
    }))

    const items = await viewCodexVideoWindow({
      client,
      threadId: 'thread_audio',
      sourceRef: 'file_host_audio',
      duration: 90,
      window: { start: 0, end: 30, fps: 30, modalities: ['audio'] },
      signal: makeAbortSignal(),
    })

    expect(client.request).toHaveBeenCalledWith(
      'mcpServer/tool/call',
      expect.objectContaining({
        arguments: expect.objectContaining({ start: 0, end: 30, modalities: ['audio'] }),
      }),
      expect.anything()
    )
    expect(items[0]).toEqual({
      type: 'inputText',
      text: 'Video window 0s-30s of 90s (modalities: audio; 1 audio clip).',
    })
    expect(items[1]).toEqual({
      type: 'inputAudio',
      audioUrl: `data:audio/wav;base64,${WAV_B64}`,
    })
    expect(items[2]).toEqual({
      type: 'inputText',
      text: 'More video remains after 30s of 90s (60s remaining). To inspect more, call read_media again with the "video" parameter, e.g. video: {"start":30,"end":60,"fps":30,"modalities":["audio"]}.',
    })
  })

  it('validates host args, window input, and abort signals before making an RPC call', async () => {
    const client = makeMockClient(async () => ({ content: [] }))

    const aborted = new AbortController()
    aborted.abort(new Error('Cancelled for file_secret_abc123'))
    await expect(
      viewCodexVideoWindow({
        client,
        threadId: 'thread_1',
        sourceRef: 'file_secret_abc123',
        duration: 10,
        window: undefined,
        signal: aborted.signal,
      })
    ).rejects.toSatisfy((error: unknown) => {
      expect(error).toBeInstanceOf(Error)
      expect((error as Error).name).toBe('AbortError')
      expect((error as Error).message).not.toContain('file_secret_abc123')
      return true
    })

    await expect(
      viewCodexVideoWindow({
        client,
        threadId: '',
        sourceRef: 'file_secret_abc123',
        duration: 10,
        window: undefined,
        signal: makeAbortSignal(),
      })
    ).rejects.toThrow(/thread/i)

    await expect(
      viewCodexVideoWindow({
        client,
        threadId: 'thread_1',
        sourceRef: 'secret_ref_with_\n_newline',
        duration: 10,
        window: undefined,
        signal: makeAbortSignal(),
      })
    ).rejects.toSatisfy((error: unknown) => {
      expect((error as Error).message).toMatch(/source reference/i)
      expect((error as Error).message).not.toContain('secret_ref_with_')
      return true
    })

    await expect(
      viewCodexVideoWindow({
        client,
        threadId: 'thread_1',
        sourceRef: 'file_ref_1',
        duration: 0,
        window: undefined,
        signal: makeAbortSignal(),
      })
    ).rejects.toThrow(/duration/i)

    await expect(
      viewCodexVideoWindow({
        client,
        threadId: 'thread_1',
        sourceRef: 'file_ref_1',
        duration: 10,
        window: { start: 10 },
        signal: makeAbortSignal(),
      })
    ).rejects.toThrow(/at or past video duration/i)

    await expect(
      viewCodexVideoWindow({
        client,
        threadId: 'thread_1',
        sourceRef: 'file_ref_1',
        duration: 10,
        window: { source_ref: 'attacker_ref' },
        signal: makeAbortSignal(),
      })
    ).rejects.toThrow(/Invalid video window/i)

    expect(client.request).not.toHaveBeenCalled()
  })

  it('rejects invalid, error, empty, text-only, mismatched, or unexpected-modality responses', async () => {
    const cases: Array<{ response: unknown; window?: unknown; pattern: RegExp }> = [
      { response: null, pattern: /invalid response/i },
      { response: 'bad', pattern: /invalid response/i },
      { response: { content: [], isError: 'yes' }, pattern: /invalid error flag/i },
      { response: { content: [] }, pattern: /no media/i },
      { response: { notContent: true }, pattern: /missing content/i },
      { response: { content: [{ type: 'text', text: 'Frame at 0s' }] }, pattern: /no media/i },
      {
        response: { content: [{ type: 'text', text: 'Only text' }] },
        window: { modalities: ['frames'] },
        pattern: /no media/i,
      },
      {
        response: { content: [{ type: 'audio', mimeType: 'audio/wav', data: WAV_B64 }] },
        window: { modalities: ['frames'] },
        pattern: /unexpected audio/i,
      },
      {
        response: { content: [{ type: 'image', mimeType: 'image/png', data: PNG_B64 }] },
        window: { modalities: ['audio'] },
        pattern: /unexpected image/i,
      },
      {
        response: { content: [{ type: 'resource', uri: 'file:///etc/passwd' }] },
        pattern: /unsupported content item/i,
      },
      {
        response: { content: [{ type: 'text', text: 123 }] },
        pattern: /invalid text item/i,
      },
      {
        response: {
          content: [{ type: 'image', mimeType: 'image/svg+xml', data: Buffer.from('<svg/>').toString('base64') }],
        },
        pattern: /unsupported image MIME/i,
      },
      {
        response: { content: [{ type: 'image', mimeType: 'image/png', data: `data:image/png;base64,${PNG_B64}` }] },
        pattern: /invalid image data/i,
      },
      {
        response: { content: [{ type: 'image', mimeType: 'image/png', data: '%%%not-base64%%%' }] },
        pattern: /invalid image data/i,
      },
      {
        response: { content: [{ type: 'image', mimeType: 'image/png', data: JPEG_B64 }] },
        pattern: /invalid image data/i,
      },
      {
        response: {
          content: [{ type: 'image', mimeType: 'image/png', data: Buffer.from('hello world').toString('base64') }],
        },
        pattern: /invalid image data/i,
      },
      {
        response: { content: [{ type: 'audio', mimeType: 'audio/flac', data: FLAC_B64 }] },
        pattern: /unsupported audio MIME/i,
      },
      {
        response: { content: [{ type: 'audio', mimeType: 'audio/wav', data: MP3_B64 }] },
        pattern: /invalid audio data/i,
      },
      {
        response: {
          content: [{ type: 'audio', mimeType: 'audio/wav', data: Buffer.from('not audio').toString('base64') }],
        },
        pattern: /invalid audio data/i,
      },
    ]

    for (const testCase of cases) {
      const client = makeMockClient(async () => testCase.response)
      await expect(
        viewCodexVideoWindow({
          client,
          threadId: 'thread_invalid',
          sourceRef: 'file_host_valid',
          duration: 10,
          window: testCase.window,
          signal: makeAbortSignal(),
        })
      ).rejects.toThrow(testCase.pattern)
    }
  })

  it('protects against huge responses (frames, audio count, item count, text length, and media byte limits)', async () => {
    const tooManyFrames = Array.from({ length: CODEX_VIDEO_MAX_FRAMES_PER_CALL + 1 }, () => ({
      type: 'image',
      mimeType: 'image/png',
      data: PNG_B64,
    }))
    await expect(
      viewCodexVideoWindow({
        client: makeMockClient(async () => ({ content: tooManyFrames })),
        threadId: 'thread_huge',
        sourceRef: 'file_host_huge',
        duration: 10,
        window: undefined,
        signal: makeAbortSignal(),
      })
    ).rejects.toThrow(/12-frame limit/i)

    const tooManyAudio = Array.from({ length: CODEX_VIDEO_MAX_AUDIO_ITEMS + 1 }, () => ({
      type: 'audio',
      mimeType: 'audio/wav',
      data: WAV_B64,
    }))
    await expect(
      viewCodexVideoWindow({
        client: makeMockClient(async () => ({ content: tooManyAudio })),
        threadId: 'thread_huge',
        sourceRef: 'file_host_huge',
        duration: 10,
        window: undefined,
        signal: makeAbortSignal(),
      })
    ).rejects.toThrow(/audio-item limit/i)

    const tooManyItems = Array.from({ length: CODEX_VIDEO_MAX_RESPONSE_ITEMS + 1 }, () => ({
      type: 'text',
      text: 'x',
    }))
    await expect(
      viewCodexVideoWindow({
        client: makeMockClient(async () => ({ content: tooManyItems })),
        threadId: 'thread_huge',
        sourceRef: 'file_host_huge',
        duration: 10,
        window: undefined,
        signal: makeAbortSignal(),
      })
    ).rejects.toThrow(/exceeded 64 content items/i)

    await expect(
      viewCodexVideoWindow({
        client: makeMockClient(async () => ({
          content: [
            { type: 'text', text: 'a'.repeat(CODEX_VIDEO_MAX_TEXT_ITEM_CHARS + 1) },
            { type: 'image', mimeType: 'image/png', data: PNG_B64 },
          ],
        })),
        threadId: 'thread_huge',
        sourceRef: 'file_host_huge',
        duration: 10,
        window: undefined,
        signal: makeAbortSignal(),
      })
    ).rejects.toThrow(/text item exceeded/i)

    const textChunkCount = Math.ceil((CODEX_VIDEO_MAX_TOTAL_TEXT_CHARS + 1) / CODEX_VIDEO_MAX_TEXT_ITEM_CHARS)
    await expect(
      viewCodexVideoWindow({
        client: makeMockClient(async () => ({
          content: [
            ...Array.from({ length: textChunkCount }, () => ({
              type: 'text',
              text: 'b'.repeat(CODEX_VIDEO_MAX_TEXT_ITEM_CHARS),
            })),
            { type: 'image', mimeType: 'image/png', data: PNG_B64 },
          ],
        })),
        threadId: 'thread_huge',
        sourceRef: 'file_host_huge',
        duration: 10,
        window: undefined,
        signal: makeAbortSignal(),
      })
    ).rejects.toThrow(/text output exceeded/i)

    const oversizedSingleImage = Buffer.concat([
      PNG_BYTES,
      Buffer.alloc(CODEX_VIDEO_MAX_IMAGE_BYTES + 32 - PNG_BYTES.length),
    ]).toString('base64')
    await expect(
      viewCodexVideoWindow({
        client: makeMockClient(async () => ({
          content: [{ type: 'image', mimeType: 'image/png', data: oversizedSingleImage }],
        })),
        threadId: 'thread_huge',
        sourceRef: 'file_host_huge',
        duration: 10,
        window: undefined,
        signal: makeAbortSignal(),
      })
    ).rejects.toThrow(/exceeded the size limit/i)

    const sevenMiBPng = Buffer.concat([PNG_BYTES, Buffer.alloc(7 * 1024 * 1024 - PNG_BYTES.length)]).toString('base64')
    const framesOverTotalBudget = Math.floor(CODEX_VIDEO_MAX_TOTAL_MEDIA_BYTES / (7 * 1024 * 1024)) + 1
    await expect(
      viewCodexVideoWindow({
        client: makeMockClient(async () => ({
          content: Array.from({ length: framesOverTotalBudget }, () => ({
            type: 'image',
            mimeType: 'image/png',
            data: sevenMiBPng,
          })),
        })),
        threadId: 'thread_huge',
        sourceRef: 'file_host_huge',
        duration: 10,
        window: undefined,
        signal: makeAbortSignal(),
      })
    ).rejects.toThrow(/size limit/i)
  })

  it('redacts sourceRef and secrets from RPC errors, MCP error payloads, and returned text items', async () => {
    const secretRef = 'file_private/secret+video(1).mp4?token=abc123'
    const encodedRef = encodeURIComponent(secretRef)

    await expect(
      viewCodexVideoWindow({
        client: makeMockClient(async () => {
          throw new Error(`Failed reading ${secretRef} (${encodedRef}) with Bearer super_secret_tok sk-abcdef123456`)
        }),
        threadId: 'thread_leak',
        sourceRef: secretRef,
        duration: 10,
        window: undefined,
        signal: makeAbortSignal(),
      })
    ).rejects.toSatisfy((error: unknown) => {
      const msg = (error as Error).message
      expect(msg).toMatch(/Codex video_view request failed:/i)
      expect(msg).not.toContain('file_private')
      expect(msg).not.toContain(secretRef)
      expect(msg).not.toContain(encodedRef)
      expect(msg).not.toContain('super_secret_tok')
      expect(msg).not.toContain('sk-abcdef123456')
      return true
    })

    const longRef = `file_${'z'.repeat(600)}_end`
    await expect(
      viewCodexVideoWindow({
        client: makeMockClient(async () => ({
          isError: true,
          content: [{ type: 'text', text: `Cannot open ${longRef} because codec failed` }],
        })),
        threadId: 'thread_leak',
        sourceRef: longRef,
        duration: 10,
        window: undefined,
        signal: makeAbortSignal(),
      })
    ).rejects.toSatisfy((error: unknown) => {
      const msg = (error as Error).message
      expect(msg).toMatch(/Codex video_view returned an error:/i)
      expect(msg).toContain('codec failed')
      expect(msg).not.toContain(longRef)
      expect(msg).not.toContain('zzzzzzzz')
      return true
    })

    const timeoutError = new Error(`Timed out reading ${secretRef}`)
    timeoutError.name = 'CodexAppServerTimeoutError'
    await expect(
      viewCodexVideoWindow({
        client: makeMockClient(async () => {
          throw timeoutError
        }),
        threadId: 'thread_timeout',
        sourceRef: secretRef,
        duration: 10,
        window: undefined,
        signal: makeAbortSignal(),
      })
    ).rejects.toSatisfy((error: unknown) => {
      const msg = (error as Error).message
      expect(msg).toBe('Codex video_view request timed out.')
      expect(msg).not.toContain(secretRef)
      return true
    })

    const items = await viewCodexVideoWindow({
      client: makeMockClient(async () => ({
        content: [
          { type: 'text', text: `Frame at 0.00s from ${secretRef}` },
          { type: 'image', mimeType: 'image/png', data: PNG_B64 },
        ],
      })),
      threadId: 'thread_scrub_text',
      sourceRef: secretRef,
      duration: 10,
      window: undefined,
      signal: makeAbortSignal(),
    })
    const serialized = JSON.stringify(items)
    expect(serialized).not.toContain('file_private')
    expect(serialized).not.toContain(secretRef)
    expect(serialized).toContain('Frame at 0.00s from [redacted]')
  })
  it('handles partial windows, nullable isError flags, in-flight aborts, short sourceRef redaction, and Host MCP projection', async () => {
    const partialEnd = await viewCodexVideoWindow({
      client: makeMockClient(async () => ({
        isError: null,
        content: [
          { type: 'text', text: 'Frame at 0.00s' },
          { type: 'image', mimeType: 'image/png', data: PNG_B64 },
          { type: 'audio', mimeType: 'audio/wav', data: WAV_B64 },
        ],
      })),
      threadId: 'thread_partial',
      sourceRef: 'file_partial_ref',
      duration: 90,
      window: { end: 5 },
      signal: makeAbortSignal(),
    })
    expect(codexContentItemsToHostMcpContent(partialEnd)).toEqual([
      {
        type: 'text',
        text: 'Video window 0s-5s of 90s (fps: 1, resolution: 360px, modalities: frames, audio; 1 frame, 1 audio clip).',
      },
      { type: 'text', text: 'Frame at 0.00s' },
      { type: 'image', mimeType: 'image/png', data: PNG_B64 },
      { type: 'audio', mimeType: 'audio/wav', data: WAV_B64 },
      {
        type: 'text',
        text: 'More video remains after 5s of 90s (85s remaining). To inspect more, call read_media again with the "video" parameter, e.g. video: {"start":5,"end":35}.',
      },
    ])

    const startOnlyClient = makeMockClient(async () => ({
      isError: false,
      content: [{ type: 'image', mimeType: 'image/png', data: PNG_B64 }],
    }))
    await viewCodexVideoWindow({
      client: startOnlyClient,
      threadId: 'thread_start_only',
      sourceRef: 'file_start_only',
      duration: 90,
      window: { start: 20 },
      signal: makeAbortSignal(),
    })
    expect(startOnlyClient.request).toHaveBeenCalledWith(
      'mcpServer/tool/call',
      expect.objectContaining({
        arguments: expect.objectContaining({ start: 20, end: 50, fps: 0.4 }),
      }),
      expect.anything()
    )

    const inFlightAbort = new AbortController()
    await expect(
      viewCodexVideoWindow({
        client: makeMockClient(async () => {
          inFlightAbort.abort(new Error('aborted file_inflight_secret'))
          const err = new Error('Request aborted for file_inflight_secret')
          err.name = 'AbortError'
          throw err
        }),
        threadId: 'thread_abort',
        sourceRef: 'file_inflight_secret',
        duration: 10,
        window: undefined,
        signal: inFlightAbort.signal,
      })
    ).rejects.toSatisfy((error: unknown) => {
      expect((error as Error).name).toBe('AbortError')
      expect((error as Error).message).not.toContain('file_inflight_secret')
      return true
    })

    await expect(
      viewCodexVideoWindow({
        client: makeMockClient(async () => {
          throw new Error('Cannot open source_ref=s1 while reading frames')
        }),
        threadId: 'thread_short_ref',
        sourceRef: 's1',
        duration: 10,
        window: undefined,
        signal: makeAbortSignal(),
      })
    ).rejects.toSatisfy((error: unknown) => {
      expect((error as Error).message).toBe(
        'Codex video_view request failed: Cannot open source_ref=[redacted] while reading frames'
      )
      return true
    })
  })
})
