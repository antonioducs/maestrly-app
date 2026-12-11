import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { jsonSchema } from 'ai'
import { toolOutputMedia, type ChatToolMedia, type ToolOutput } from '../../src/shared/chat'
import { TOOL_MEDIA_CACHE_HARD_TRIM_BYTES, TOOL_MEDIA_CACHE_TTL_MS } from '../../src/shared/memory-policy'

const reclaimH = vi.hoisted(() => {
  const registered: Array<Record<string, unknown>> = []
  return {
    registered,
    registerReclaimable: vi.fn((resource: unknown) => {
      registered.push(resource as Record<string, unknown>)
    }),
    unregisterReclaimable: vi.fn(),
  }
})

vi.mock('../../src/main/performance/memory-reclaimer', () => ({
  registerReclaimable: reclaimH.registerReclaimable,
  unregisterReclaimable: reclaimH.unregisterReclaimable,
}))

import {
  cacheEphemeralToolMedia,
  clearEphemeralToolMedia,
  describeToolOutputMedia,
  getEphemeralToolMedia,
  getEphemeralToolMediaCacheSnapshot,
  hasEphemeralToolMedia,
  mcpResultToChatToolOutput,
  modelOutputToChatToolOutput,
  releaseUnreferencedEphemeralToolMedia,
  resolveEphemeralToolMedia,
  sanitizeToolOutputForPersistence,
  toolMediaTextForModel,
  toolOutputToCodexContentItems,
  toolOutputToMcpCallResult,
} from '../../src/main/chat/tool-output'
import { adaptToolSetForModel } from '../../src/main/chat/tool-capabilities'

const WAV_BYTES = Buffer.concat([
  Buffer.from('RIFF', 'ascii'),
  Buffer.from([0x24, 0x00, 0x00, 0x00]),
  Buffer.from('WAVEfmt ', 'ascii'),
  Buffer.alloc(16),
])
const FLAC_BYTES = Buffer.concat([Buffer.from('fLaC', 'ascii'), Buffer.alloc(16)])
const MP4_BYTES = Buffer.concat([
  Buffer.from([0x00, 0x00, 0x00, 0x18]),
  Buffer.from('ftypisom', 'ascii'),
  Buffer.alloc(16),
])

afterEach(() => clearEphemeralToolMedia())

describe('ephemeral tool media cache & reclamation', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    reclaimH.registered.length = 0
    reclaimH.unregisterReclaimable.mockClear()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('caches, deduplicates, resolves, and releases unreferenced media handles', () => {
    const first = cacheEphemeralToolMedia(WAV_BYTES, 'audio', 'audio/wav', { name: 'a.wav' })!
    const dup = cacheEphemeralToolMedia(WAV_BYTES, 'audio', 'audio/wav', { name: 'b.wav' })!
    expect(first.id).toMatch(/^tool-media:/)
    expect(dup.id).toBe(first.id)
    expect(hasEphemeralToolMedia(first.id)).toBe(true)
    expect(Buffer.from(getEphemeralToolMedia(first)!.bytes)).toEqual(WAV_BYTES)
    expect(resolveEphemeralToolMedia(first)?.data).toBe(WAV_BYTES.toString('base64'))

    releaseUnreferencedEphemeralToolMedia([first.id], new Set([first.id]))
    expect(hasEphemeralToolMedia(first.id)).toBe(true)

    releaseUnreferencedEphemeralToolMedia([first.id], new Set())
    expect(hasEphemeralToolMedia(first.id)).toBe(false)
    expect(reclaimH.unregisterReclaimable).toHaveBeenCalledWith('tool-media-cache')
  })

  it('registers reclaimable resource, evicts expired entries, and trims hard to budget', () => {
    cacheEphemeralToolMedia(WAV_BYTES, 'audio', 'audio/wav')
    expect(reclaimH.registered).toHaveLength(1)
    const resource = reclaimH.registered[0]!
    expect(resource).toMatchObject({ key: 'tool-media-cache', kind: 'cache', coldTtlMs: TOOL_MEDIA_CACHE_TTL_MS })

    vi.advanceTimersByTime(TOOL_MEDIA_CACHE_TTL_MS + 1)
    ;(resource.evict as (mode?: string) => void)()
    expect(getEphemeralToolMediaCacheSnapshot()).toEqual({ entries: 0, bytes: 0 })

    // Fill past hard trim threshold (32 MiB) using distinct 2 MiB chunks
    const chunk = Buffer.alloc(2 * 1024 * 1024)
    WAV_BYTES.copy(chunk)
    for (let i = 0; i < 20; i++) {
      chunk[32] = i
      cacheEphemeralToolMedia(chunk, 'audio', 'audio/wav')
    }
    const before = getEphemeralToolMediaCacheSnapshot()
    expect(before.bytes).toBeGreaterThan(TOOL_MEDIA_CACHE_HARD_TRIM_BYTES)
    ;(reclaimH.registered.at(-1)!.evict as (mode?: string) => void)('hard')
    const after = getEphemeralToolMediaCacheSnapshot()
    expect(after.bytes).toBeLessThanOrEqual(TOOL_MEDIA_CACHE_HARD_TRIM_BYTES)
  })
})

describe('MCP, Codex, persistence, and capability projections for tool media', () => {
  it('caches MCP audio content as opaque ChatToolMedia handles and projects back to MCP audio', () => {
    const output = mcpResultToChatToolOutput({
      content: [
        { type: 'text', text: 'recorded clip' },
        { type: 'audio', data: WAV_BYTES.toString('base64'), mimeType: 'audio/wav' },
      ],
    })
    const [media] = toolOutputMedia(output)
    expect(media).toMatchObject({ kind: 'audio', mediaType: 'audio/wav', byteSize: WAV_BYTES.length })
    expect(output.text).not.toContain('[audio content returned by tool]')
    expect(JSON.stringify(sanitizeToolOutputForPersistence(output))).not.toContain(WAV_BYTES.toString('base64'))

    const mcpBack = toolOutputToMcpCallResult(output)
    expect(mcpBack.content).toContainEqual({
      type: 'audio',
      data: WAV_BYTES.toString('base64'),
      mimeType: 'audio/wav',
    })
  })

  it('rejects spoofed non-audio bytes in MCP audio blocks', () => {
    const output = mcpResultToChatToolOutput({
      content: [{ type: 'audio', data: Buffer.from('not real audio').toString('base64'), mimeType: 'audio/wav' }],
    })
    expect(toolOutputMedia(output)).toHaveLength(0)
    expect(output.text).toContain('omitted')
  })

  it('projects supported audio to Codex inputAudio and degrades FLAC, video, or unsupported models to text', () => {
    const wav = cacheEphemeralToolMedia(WAV_BYTES, 'audio', 'audio/wav', { name: 'voice.wav' })!
    const flac = cacheEphemeralToolMedia(FLAC_BYTES, 'audio', 'audio/flac', { name: 'hi.flac' })!
    const mp4 = cacheEphemeralToolMedia(MP4_BYTES, 'video', 'video/mp4', {
      name: 'demo.mp4',
      description: 'A login screen appears.',
    })!
    const output: ToolOutput = { text: 'media files', media: [wav, flac, mp4] }

    const codexAudio = toolOutputToCodexContentItems(output, { supportsAudio: true })
    expect(codexAudio).toContainEqual({
      type: 'inputAudio',
      audioUrl: `data:audio/wav;base64,${WAV_BYTES.toString('base64')}`,
    })
    // FLAC is unsupported by Codex native audio -> degraded to text
    expect(codexAudio.some((i) => i.type === 'inputText' && i.text.includes('hi.flac'))).toBe(true)
    // Video is unsupported by Codex -> degraded to text with description
    expect(codexAudio.some((i) => i.type === 'inputText' && i.text.includes('A login screen appears.'))).toBe(true)

    const codexNoAudio = toolOutputToCodexContentItems(output, { supportsAudio: false })
    expect(codexNoAudio.every((i) => i.type === 'inputText')).toBe(true)
  })

  it('adapts tools via adaptToolSetForModel to describe unsupported media and project text in toModelOutput', async () => {
    const wav = cacheEphemeralToolMedia(WAV_BYTES, 'audio', 'audio/wav', { name: 'voice.wav' })!
    const flac = cacheEphemeralToolMedia(FLAC_BYTES, 'audio', 'audio/flac', { name: 'hi.flac' })!
    const mp4 = cacheEphemeralToolMedia(MP4_BYTES, 'video', 'video/mp4', { name: 'demo.mp4' })!

    const describeMedia = vi.fn(async (m: ChatToolMedia) => ({
      text: `Described ${m.kind} ${m.name}`,
      model: 'gemini-3-pro',
    }))

    const rawTools = {
      read_media: {
        description: 'read media',
        inputSchema: jsonSchema({ type: 'object', properties: {} }),
        execute: async () => ({ text: 'Read media', media: [wav, flac, mp4] }),
      },
    }

    // Codex audio-only model: WAV stays undescribed (native), FLAC + MP4 get described!
    const codexAdapted = adaptToolSetForModel({
      tools: rawTools,
      supportsImages: true,
      supportsAudio: true,
      supportsVideo: false,
      codexAudioOnly: true,
      describeMedia,
    })

    const exec = codexAdapted.read_media.execute as (args: unknown, opts: unknown) => Promise<unknown>
    const result = await exec({}, { toolCallId: 'tc-1', messages: [] })
    expect(describeMedia).toHaveBeenCalledTimes(2)
    expect(describeMedia.mock.calls.map(([m]) => m.mediaType)).toEqual(['audio/flac', 'video/mp4'])

    const normalized = modelOutputToChatToolOutput(result)
    const media = toolOutputMedia(normalized)
    expect(media.find((m) => m.mediaType === 'audio/wav')?.description).toBeUndefined()
    expect(media.find((m) => m.mediaType === 'audio/flac')?.description).toBe('Described audio hi.flac')
    expect(media.find((m) => m.mediaType === 'video/mp4')?.description).toBe('Described video demo.mp4')

    const modelOut = await codexAdapted.read_media.toModelOutput!({
      toolCallId: 'tc-1',
      input: {},
      output: result,
    })
    expect(JSON.stringify(modelOut)).toContain('Described video demo.mp4')

    // Helper sanity check
    expect(toolMediaTextForModel(media[2]!)).toContain('gemini-3-pro')
  })

  it('sanitizes arbitrary media ids at the persistence boundary', () => {
    const out = sanitizeToolOutputForPersistence({
      text: 'ok',
      media: [{ id: 'data:audio/wav;base64,AAAA', kind: 'audio', mediaType: 'audio/wav' }],
    })
    expect(typeof out === 'object' && out.media?.[0]?.id).toBe('tool-media:unavailable')
    expect(describeToolOutputMedia).toBeTypeOf('function')
  })
})
