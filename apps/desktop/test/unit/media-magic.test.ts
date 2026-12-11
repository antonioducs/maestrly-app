import { describe, expect, it } from 'vitest'
import {
  AUDIO_ARTIFACT_EXTS,
  CODEX_AUDIO_MEDIA_TYPES,
  isMediaExtension,
  sniffAudioFormat,
  sniffMediaFormat,
  sniffVideoFormat,
  VIDEO_ARTIFACT_EXTS,
} from '../../src/main/chat/media-magic'
import { toolOutputMedia } from '../../src/shared/chat'

function ftyp(brand: string): Buffer {
  const buf = Buffer.alloc(16)
  buf.writeUInt32BE(16, 0)
  buf.write('ftyp', 4, 'latin1')
  buf.write(brand.padEnd(4, ' ').slice(0, 4), 8, 'latin1')
  return buf
}

function ebml(docType: 'webm' | 'matroska'): Buffer {
  const doc = Buffer.from(docType, 'ascii')
  return Buffer.concat([
    Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x82, 0x80 + doc.length]),
    doc,
    Buffer.alloc(8),
  ])
}

function riff(fourcc: string): Buffer {
  const buf = Buffer.alloc(16)
  buf.write('RIFF', 0, 'latin1')
  buf.writeUInt32LE(8, 4)
  buf.write(fourcc, 8, 'latin1')
  return buf
}

describe('media-magic', () => {
  it('sniffs supported audio containers by magic bytes', () => {
    expect(sniffAudioFormat(riff('WAVE'))).toEqual({ kind: 'audio', mime: 'audio/wav', ext: 'wav' })
    expect(sniffAudioFormat(Buffer.from('ID3\x04\x00\x00\x00\x00\x00\x00', 'latin1'))).toEqual({
      kind: 'audio',
      mime: 'audio/mpeg',
      ext: 'mp3',
    })
    expect(sniffAudioFormat(Buffer.from([0xff, 0xfb, 0x90, 0x64, 0x00, 0x00]))).toEqual({
      kind: 'audio',
      mime: 'audio/mpeg',
      ext: 'mp3',
    })
    expect(sniffAudioFormat(ftyp('M4A '))).toEqual({ kind: 'audio', mime: 'audio/mp4', ext: 'm4a' })
    expect(sniffAudioFormat(ftyp('isom'), { mediaType: 'audio/mp4' })).toEqual({
      kind: 'audio',
      mime: 'audio/mp4',
      ext: 'm4a',
    })
    expect(sniffAudioFormat(ftyp('mp42'), { name: 'voice-note.m4a' })).toEqual({
      kind: 'audio',
      mime: 'audio/mp4',
      ext: 'm4a',
    })
    expect(sniffAudioFormat(Buffer.from('OggS\x00\x02\x00\x00', 'latin1'))).toEqual({
      kind: 'audio',
      mime: 'audio/ogg',
      ext: 'ogg',
    })
    expect(sniffAudioFormat(Buffer.from('fLaC\x00\x00\x00\x22', 'latin1'))).toEqual({
      kind: 'audio',
      mime: 'audio/flac',
      ext: 'flac',
    })
    expect(sniffAudioFormat(ebml('webm'), { mediaType: 'audio/webm' })).toEqual({
      kind: 'audio',
      mime: 'audio/webm',
      ext: 'weba',
    })
    expect(sniffAudioFormat(ebml('webm'), { mediaType: 'audio/webm; codecs=opus' })).toEqual({
      kind: 'audio',
      mime: 'audio/webm',
      ext: 'weba',
    })
    expect(sniffAudioFormat(ebml('webm'), { name: 'clip.weba' })).toEqual({
      kind: 'audio',
      mime: 'audio/webm',
      ext: 'weba',
    })
  })

  it('sniffs supported video containers by magic bytes', () => {
    expect(sniffVideoFormat(ftyp('isom'))).toEqual({ kind: 'video', mime: 'video/mp4', ext: 'mp4' })
    expect(sniffVideoFormat(ftyp('mp42'))).toEqual({ kind: 'video', mime: 'video/mp4', ext: 'mp4' })
    expect(sniffVideoFormat(ftyp('qt  '))).toEqual({ kind: 'video', mime: 'video/quicktime', ext: 'mov' })
    expect(sniffVideoFormat(ebml('webm'))).toEqual({ kind: 'video', mime: 'video/webm', ext: 'webm' })
    expect(sniffVideoFormat(ebml('matroska'))).toEqual({ kind: 'video', mime: 'video/x-matroska', ext: 'mkv' })
    expect(sniffVideoFormat(riff('AVI '))).toEqual({ kind: 'video', mime: 'video/x-msvideo', ext: 'avi' })
  })

  it('disambiguates shared containers between audio and video', () => {
    expect(sniffMediaFormat(ftyp('M4A '))).toEqual({ kind: 'audio', mime: 'audio/mp4', ext: 'm4a' })
    expect(sniffMediaFormat(ftyp('isom'))).toEqual({ kind: 'video', mime: 'video/mp4', ext: 'mp4' })
    expect(sniffMediaFormat(ftyp('isom'), { name: 'call.m4a' })).toEqual({
      kind: 'audio',
      mime: 'audio/mp4',
      ext: 'm4a',
    })
    expect(sniffMediaFormat(ebml('webm'))).toEqual({ kind: 'video', mime: 'video/webm', ext: 'webm' })
    expect(sniffMediaFormat(ebml('webm'), { mediaType: 'audio/webm' })).toEqual({
      kind: 'audio',
      mime: 'audio/webm',
      ext: 'weba',
    })
  })

  it('rejects non-media bytes even when spoofed by MIME or file name', () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00])
    const pdf = Buffer.from('%PDF-1.7\n1 0 obj\n', 'latin1')
    const webp = riff('WEBP')
    const text = Buffer.from('not actually a video file', 'utf8')

    for (const payload of [png, pdf, webp, text, Buffer.alloc(0)]) {
      expect(sniffAudioFormat(payload, { mediaType: 'audio/mpeg', name: 'fake.mp3' })).toBeNull()
      expect(sniffVideoFormat(payload, { mediaType: 'video/mp4', name: 'fake.mp4' })).toBeNull()
      expect(sniffMediaFormat(payload, { mediaType: 'video/mp4', name: 'fake.mp4' })).toBeNull()
    }
  })

  it('matches Codex audio MIME subset and artifact extensions', () => {
    expect(CODEX_AUDIO_MEDIA_TYPES.has('audio/wav')).toBe(true)
    expect(CODEX_AUDIO_MEDIA_TYPES.has('audio/mpeg')).toBe(true)
    expect(CODEX_AUDIO_MEDIA_TYPES.has('audio/mp4')).toBe(true)
    expect(CODEX_AUDIO_MEDIA_TYPES.has('audio/webm')).toBe(true)
    expect(CODEX_AUDIO_MEDIA_TYPES.has('audio/ogg')).toBe(true)
    expect(CODEX_AUDIO_MEDIA_TYPES.has('audio/flac')).toBe(false)

    expect(AUDIO_ARTIFACT_EXTS).toEqual(['wav', 'mp3', 'm4a', 'ogg', 'weba', 'flac'])
    expect(VIDEO_ARTIFACT_EXTS).toEqual(['mp4', 'mov', 'webm', 'mkv', 'avi'])
    expect(isMediaExtension('demo.mp4')).toBe(true)
    expect(isMediaExtension('recording.MP3')).toBe(true)
    expect(isMediaExtension('shot.png')).toBe(true)
    expect(isMediaExtension('src/index.ts')).toBe(false)
  })

  it('extracts toolOutputMedia safely', () => {
    expect(toolOutputMedia(undefined)).toEqual([])
    expect(toolOutputMedia('plain')).toEqual([])
    const item = { id: 'tool-media:1', kind: 'video' as const, mediaType: 'video/mp4', name: 'demo.mp4' }
    expect(toolOutputMedia({ text: 'ok', media: [item] })).toEqual([item])
  })
})
