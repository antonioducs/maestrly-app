import { mkdtempSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { toolOutputImages, toolOutputMedia, type ToolOutput } from '../../src/shared/chat'
import { MAX_ATTACHMENT_VIDEO_BYTES } from '../../src/shared/memory-policy'
import {
  clearEphemeralToolImages,
  clearEphemeralToolMedia,
  resolveEphemeralToolImage,
  resolveEphemeralToolMedia,
} from '../../src/main/chat/tool-output'
import { readMediaTool } from '../../src/main/chat/tools/read-media'
import { readTool } from '../../src/main/chat/tools/read'
import {
  ALL_TOOL_NAMES,
  buildTools,
  builtinToolNamesForMode,
  READ_ONLY_TOOL_NAMES,
} from '../../src/main/chat/tools'
import type { ToolContext } from '../../src/main/chat/tools/util'

const WAV_BYTES = Buffer.concat([
  Buffer.from('RIFF', 'ascii'),
  Buffer.from([0x24, 0x00, 0x00, 0x00]),
  Buffer.from('WAVEfmt ', 'ascii'),
  Buffer.alloc(16),
])
const MP3_BYTES = Buffer.concat([Buffer.from('ID3', 'ascii'), Buffer.from([0x03, 0x00, 0x00, 0, 0, 0, 0x0a]), Buffer.alloc(16)])
const MP4_BYTES = Buffer.concat([
  Buffer.from([0x00, 0x00, 0x00, 0x18]),
  Buffer.from('ftypisom', 'ascii'),
  Buffer.alloc(16),
])
const WEBM_BYTES = Buffer.concat([
  Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x82, 0x84]),
  Buffer.from('webm', 'ascii'),
  Buffer.alloc(16),
])
const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 73, 72, 68, 82])

function makeCtx(cwd: string, ask = vi.fn(async () => {})): ToolContext {
  return {
    conversationId: 'c-media',
    projectId: 'p1',
    messageId: 'm1',
    toolCallId: 'tc1',
    cwd,
    signal: new AbortController().signal,
    ask,
    askQuestion: async () => [],
  }
}

describe('read_media tool', () => {
  let dir = ''
  let outsideDir = ''

  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'read-media-'))
    outsideDir = mkdtempSync(path.join(os.tmpdir(), 'read-media-ext-'))
  })

  afterEach(() => {
    clearEphemeralToolImages()
    clearEphemeralToolMedia()
    rmSync(dir, { recursive: true, force: true })
    rmSync(outsideDir, { recursive: true, force: true })
  })

  it('registers read_media as a read-only built-in tool across modes', () => {
    expect(ALL_TOOL_NAMES).toContain('read_media')
    expect(READ_ONLY_TOOL_NAMES).toContain('read_media')
    for (const mode of ['agent', 'plan', 'ask', 'design'] as const) {
      expect(builtinToolNamesForMode(mode).has('read_media')).toBe(true)
    }
    expect(readMediaTool.metadata).toEqual({ parallelSafe: true, readOnly: true })
  })

  it('reads WAV and MP3 files into the ephemeral media cache after asking read permission', async () => {
    writeFileSync(path.join(dir, 'call.wav'), WAV_BYTES)
    writeFileSync(path.join(dir, 'note.mp3'), MP3_BYTES)
    const ask = vi.fn(async () => {})

    const wavOutput = await readMediaTool.execute({ path: 'call.wav' }, makeCtx(dir, ask))
    expect(ask).toHaveBeenCalledWith('read', ['call.wav'])
    const [wav] = toolOutputMedia(wavOutput)
    expect(wav).toMatchObject({ kind: 'audio', mediaType: 'audio/wav', name: 'call.wav', byteSize: WAV_BYTES.length })
    expect(wav?.id).toMatch(/^tool-media:/)
    expect(Buffer.from(resolveEphemeralToolMedia(wav!)!.bytes)).toEqual(WAV_BYTES)

    const mp3Output = await readMediaTool.execute({ path: 'note.mp3' }, makeCtx(dir, ask))
    const [mp3] = toolOutputMedia(mp3Output)
    expect(mp3).toMatchObject({ kind: 'audio', mediaType: 'audio/mpeg', name: 'note.mp3', byteSize: MP3_BYTES.length })
    expect(Buffer.from(resolveEphemeralToolMedia(mp3!)!.bytes)).toEqual(MP3_BYTES)
  })

  it('reads MP4 and WebM files as video media via buildTools AI SDK wrapper', async () => {
    writeFileSync(path.join(dir, 'clip.mp4'), MP4_BYTES)
    writeFileSync(path.join(dir, 'clip.webm'), WEBM_BYTES)
    const tools = buildTools({
      enabled: new Set(['read_media']),
      makeCtx: () => makeCtx(dir),
    })

    const exec = tools.read_media.execute as (args: unknown, opts: unknown) => Promise<unknown>
    const mp4Output = (await exec({ path: 'clip.mp4' }, { toolCallId: 'tc1', messages: [] })) as ToolOutput
    const [mp4] = toolOutputMedia(mp4Output)
    expect(mp4).toMatchObject({ kind: 'video', mediaType: 'video/mp4', name: 'clip.mp4' })
    expect(Buffer.from(resolveEphemeralToolMedia(mp4!)!.bytes)).toEqual(MP4_BYTES)

    const webmOutput = (await exec({ path: 'clip.webm' }, { toolCallId: 'tc2', messages: [] })) as ToolOutput
    const [webm] = toolOutputMedia(webmOutput)
    expect(webm).toMatchObject({ kind: 'video', mediaType: 'video/webm', name: 'clip.webm' })
  })

  it('reads PNG files into the ephemeral image cache', async () => {
    writeFileSync(path.join(dir, 'shot.png'), PNG_BYTES)
    const output = await readMediaTool.execute({ path: 'shot.png' }, makeCtx(dir))
    const [img] = toolOutputImages(output)
    expect(img).toMatchObject({ mediaType: 'image/png', name: 'shot.png', byteSize: PNG_BYTES.length })
    expect(Buffer.from(resolveEphemeralToolImage(img!)!.bytes)).toEqual(PNG_BYTES)
  })

  it('asks external_directory permission when path is outside cwd', async () => {
    const extFile = path.join(outsideDir, 'outside.wav')
    writeFileSync(extFile, WAV_BYTES)
    const ask = vi.fn(async () => {})

    await readMediaTool.execute({ path: extFile }, makeCtx(dir, ask))
    expect(ask).toHaveBeenNthCalledWith(1, 'external_directory', [extFile], [extFile])
    expect(ask).toHaveBeenNthCalledWith(2, 'read', [path.relative(dir, extFile)])
  })

  it('rejects oversized files, plain text, unsupported binaries, and symlinks', async () => {
    const huge = path.join(dir, 'huge.mp4')
    writeFileSync(huge, MP4_BYTES)
    truncateSync(huge, MAX_ATTACHMENT_VIDEO_BYTES + 1)

    const textFile = path.join(dir, 'notes.txt')
    writeFileSync(textFile, 'hello world')

    const binFile = path.join(dir, 'data.bin')
    writeFileSync(binFile, Buffer.from([0x00, 0x01, 0x02, 0x03, 0x04, 0x05]))

    const realAudio = path.join(dir, 'real.wav')
    writeFileSync(realAudio, WAV_BYTES)
    const linkAudio = path.join(dir, 'link.wav')
    symlinkSync(realAudio, linkAudio)

    await expect(readMediaTool.execute({ path: 'huge.mp4' }, makeCtx(dir))).rejects.toThrow(/20 MiB/i)
    await expect(readMediaTool.execute({ path: 'notes.txt' }, makeCtx(dir))).rejects.toThrow(/read/i)
    await expect(readMediaTool.execute({ path: 'data.bin' }, makeCtx(dir))).rejects.toThrow(/Unsupported media/i)
    await expect(readMediaTool.execute({ path: 'link.wav' }, makeCtx(dir))).rejects.toThrow(/symbolic link/i)
  })

  it('guides the read tool toward read_media for media file extensions', async () => {
    writeFileSync(path.join(dir, 'clip.mp4'), MP4_BYTES)
    writeFileSync(path.join(dir, 'voice.mp3'), MP3_BYTES)
    writeFileSync(path.join(dir, 'shot.png'), PNG_BYTES)

    await expect(readTool.execute({ path: 'clip.mp4' }, makeCtx(dir))).rejects.toThrow(/read_media/)
    await expect(readTool.execute({ path: 'voice.mp3' }, makeCtx(dir))).rejects.toThrow(/read_media/)
    await expect(readTool.execute({ path: 'shot.png' }, makeCtx(dir))).rejects.toThrow(/read_media/)
  })
})
