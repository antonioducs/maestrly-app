import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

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
import { saveAudioAttachment, saveVideoAttachment } from '../../src/main/chat/attachment-artifacts'
import {
  CODEX_HOST_MCP_TOOL_NAMES,
  codexContentItemsToHostMcpContent,
} from '../../src/main/chat/codex-subscription/host-mcp'
import { codexModelSupportsAudio } from '../../src/main/chat/codex-subscription/manager'
import { currentUserInputs } from '../../src/main/chat/codex-subscription/runner'

const WAV_BYTES = Buffer.concat([
  Buffer.from('RIFF', 'ascii'),
  Buffer.from([0x24, 0x00, 0x00, 0x00]),
  Buffer.from('WAVEfmt ', 'ascii'),
  Buffer.alloc(16),
])
const MP3_BYTES = Buffer.concat([
  Buffer.from('ID3', 'ascii'),
  Buffer.from([0x03, 0x00, 0x00, 0, 0, 0, 0x0a]),
  Buffer.alloc(16),
])
const M4A_BYTES = Buffer.concat([
  Buffer.from([0x00, 0x00, 0x00, 0x18]),
  Buffer.from('ftypM4A ', 'ascii'),
  Buffer.alloc(16),
])
const WEBM_BYTES = Buffer.concat([
  Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x82, 0x84]),
  Buffer.from('webm', 'ascii'),
  Buffer.alloc(16),
])
const OGG_BYTES = Buffer.concat([Buffer.from('OggS', 'ascii'), Buffer.alloc(16)])
const FLAC_BYTES = Buffer.concat([Buffer.from('fLaC', 'ascii'), Buffer.alloc(16)])
const MP4_BYTES = Buffer.concat([
  Buffer.from([0x00, 0x00, 0x00, 0x18]),
  Buffer.from('ftypisom', 'ascii'),
  Buffer.alloc(16),
])

beforeEach(() => {
  h.userData = mkdtempSync(path.join(os.tmpdir(), 'codex-media-artifacts-'))
})

afterEach(() => {
  rmSync(h.userData, { recursive: true, force: true })
})

describe('Codex native audio capability and prompt inputs', () => {
  it('detects audio input capability from model inputModalities', () => {
    expect(codexModelSupportsAudio({ inputModalities: ['text', 'image', 'audio'] })).toBe(true)
    expect(codexModelSupportsAudio({ inputModalities: ['text', 'image'] })).toBe(false)
    expect(codexModelSupportsAudio(null)).toBe(false)
    expect(codexModelSupportsAudio(undefined)).toBe(false)
  })

  it('emits UserInput::Audio for supported audio MIME types and falls back for FLAC and video', async () => {
    const conversationId = 'conv-codex-audio'
    const wav = await saveAudioAttachment({ conversationId, bytes: WAV_BYTES, mediaType: 'audio/wav', label: 'a.wav' })
    const mp3 = await saveAudioAttachment({ conversationId, bytes: MP3_BYTES, mediaType: 'audio/mpeg', label: 'b.mp3' })
    const m4a = await saveAudioAttachment({ conversationId, bytes: M4A_BYTES, mediaType: 'audio/mp4', label: 'c.m4a' })
    const webm = await saveAudioAttachment({
      conversationId,
      bytes: WEBM_BYTES,
      mediaType: 'audio/webm',
      label: 'd.weba',
    })
    const ogg = await saveAudioAttachment({ conversationId, bytes: OGG_BYTES, mediaType: 'audio/ogg', label: 'e.ogg' })
    const flac = await saveAudioAttachment({
      conversationId,
      bytes: FLAC_BYTES,
      mediaType: 'audio/flac',
      label: 'hi.flac',
    })
    const mp4 = await saveVideoAttachment({
      conversationId,
      bytes: MP4_BYTES,
      mediaType: 'video/mp4',
      label: 'demo.mp4',
    })

    const message: ChatMessage = {
      id: 'm1',
      conversationId,
      role: 'user',
      createdAt: 1,
      parts: [
        { id: 'p0', type: 'text', text: 'Listen to these clips.' },
        {
          id: 'p1',
          type: 'file',
          kind: 'audio',
          name: 'a.wav',
          mediaType: wav.mediaType,
          artifactId: wav.artifactId,
          byteSize: wav.byteSize,
        },
        {
          id: 'p2',
          type: 'file',
          kind: 'audio',
          name: 'b.mp3',
          mediaType: mp3.mediaType,
          artifactId: mp3.artifactId,
          byteSize: mp3.byteSize,
        },
        {
          id: 'p3',
          type: 'file',
          kind: 'audio',
          name: 'c.m4a',
          mediaType: m4a.mediaType,
          artifactId: m4a.artifactId,
          byteSize: m4a.byteSize,
        },
        {
          id: 'p4',
          type: 'file',
          kind: 'audio',
          name: 'd.weba',
          mediaType: webm.mediaType,
          artifactId: webm.artifactId,
          byteSize: webm.byteSize,
        },
        {
          id: 'p5',
          type: 'file',
          kind: 'audio',
          name: 'e.ogg',
          mediaType: ogg.mediaType,
          artifactId: ogg.artifactId,
          byteSize: ogg.byteSize,
        },
        {
          id: 'p6',
          type: 'file',
          kind: 'audio',
          name: 'hi.flac',
          mediaType: flac.mediaType,
          artifactId: flac.artifactId,
          byteSize: flac.byteSize,
        },
        {
          id: 'p7',
          type: 'file',
          kind: 'video',
          name: 'demo.mp4',
          mediaType: mp4.mediaType,
          artifactId: mp4.artifactId,
          byteSize: mp4.byteSize,
          description: 'User clicks the Deploy button.',
          descriptionModel: 'gemini-3-pro',
        },
      ],
    }

    const withAudio = currentUserInputs(message, '', false, { supportsAudio: true })
    const audioInputs = withAudio.filter((item) => item.type === 'audio')
    expect(audioInputs).toEqual([
      { type: 'audio', url: `data:audio/wav;base64,${WAV_BYTES.toString('base64')}` },
      { type: 'audio', url: `data:audio/mpeg;base64,${MP3_BYTES.toString('base64')}` },
      { type: 'audio', url: `data:audio/mp4;base64,${M4A_BYTES.toString('base64')}` },
      { type: 'audio', url: `data:audio/webm;base64,${WEBM_BYTES.toString('base64')}` },
      { type: 'audio', url: `data:audio/ogg;base64,${OGG_BYTES.toString('base64')}` },
    ])
    const textBlock = withAudio.find((item) => item.type === 'text') as { type: 'text'; text: string }
    expect(textBlock.text).toContain('hi.flac')
    expect(textBlock.text).toContain('User clicks the Deploy button.')

    const withoutAudio = currentUserInputs(message, '', false, { supportsAudio: false })
    expect(withoutAudio.some((item) => item.type === 'audio')).toBe(false)
    const fallbackText = withoutAudio.find((item) => item.type === 'text') as { type: 'text'; text: string }
    expect(fallbackText.text).toContain('a.wav')
    expect(fallbackText.text).toContain('cannot process audio directly')
  })

  it('hosts read_media on Codex Host MCP and maps inputAudio items to MCP audio content', () => {
    expect(CODEX_HOST_MCP_TOOL_NAMES.has('read_media')).toBe(true)

    const content = codexContentItemsToHostMcpContent([
      { type: 'inputText', text: 'Read audio call.wav' },
      { type: 'inputAudio', audioUrl: `data:audio/wav;base64,${WAV_BYTES.toString('base64')}` },
    ])
    expect(content).toEqual([
      { type: 'text', text: 'Read audio call.wav' },
      { type: 'audio', mimeType: 'audio/wav', data: WAV_BYTES.toString('base64') },
    ])
  })
})
