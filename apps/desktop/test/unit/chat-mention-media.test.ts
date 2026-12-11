import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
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
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { handle: () => {}, on: () => {} },
  shell: { openPath: vi.fn(async () => '') },
  net: { fetch: globalThis.fetch },
}))

const { readMentionPart } = await import('../../src/main/chat/service')
const { readAttachmentAudio, readAttachmentVideo } = await import('../../src/main/chat/attachment-artifacts')
const { HOST_DESKTOP_EFFECT_CHANNELS } = await import('../../src/shared/host-channels')

const WAV = Buffer.concat([Buffer.from('RIFF\x10\x00\x00\x00WAVE', 'latin1'), Buffer.alloc(48)])
const MP4 = Buffer.concat([Buffer.from('\x00\x00\x00\x10ftypisom', 'latin1'), Buffer.alloc(64)])

let cwd = ''

beforeEach(() => {
  h.userData = mkdtempSync(path.join(os.tmpdir(), 'maestrly-mention-media-data-'))
  cwd = mkdtempSync(path.join(os.tmpdir(), 'maestrly-mention-media-cwd-'))
  mkdirSync(path.join(cwd, 'clips'), { recursive: true })
  mkdirSync(path.join(cwd, 'audio'), { recursive: true })
  mkdirSync(path.join(cwd, 'src'), { recursive: true })
})

afterEach(() => {
  rmSync(h.userData, { recursive: true, force: true })
  rmSync(cwd, { recursive: true, force: true })
})

describe('readMentionPart: audio and video @file references', () => {
  it('stores referenced audio and video files as hidden media artifacts', async () => {
    writeFileSync(path.join(cwd, 'clips', 'demo.mp4'), MP4)
    writeFileSync(path.join(cwd, 'audio', 'call.wav'), WAV)
    const created: string[] = []
    const budget = {
      conversationId: 'conv-mention',
      onArtifactCreated: (id: string) => created.push(id),
      remainingAudioCount: 4,
      remainingVideoCount: 2,
      remainingBinaryBytes: 32 * 1024 * 1024,
    }

    const videoPart = await readMentionPart(cwd, { raw: '@clips/demo.mp4', path: 'clips/demo.mp4', index: 0 }, budget)
    const audioPart = await readMentionPart(cwd, { raw: '@audio/call.wav', path: 'audio/call.wav', index: 0 }, budget)

    expect(videoPart).toMatchObject({
      type: 'file',
      kind: 'video',
      hidden: true,
      name: '@clips/demo.mp4',
      mediaType: 'video/mp4',
      byteSize: MP4.length,
    })
    expect(audioPart).toMatchObject({
      type: 'file',
      kind: 'audio',
      hidden: true,
      name: '@audio/call.wav',
      mediaType: 'audio/wav',
      byteSize: WAV.length,
    })
    expect(created).toHaveLength(2)
    expect(budget.remainingVideoCount).toBe(1)
    expect(budget.remainingAudioCount).toBe(3)
    expect(budget.remainingBinaryBytes).toBe(32 * 1024 * 1024 - MP4.length - WAV.length)

    if (videoPart?.type === 'file' && videoPart.artifactId) {
      const stored = await readAttachmentVideo('conv-mention', videoPart.artifactId, videoPart.byteSize)
      expect(stored.ok && Buffer.from(stored.bytes).equals(MP4)).toBe(true)
    }
    if (audioPart?.type === 'file' && audioPart.artifactId) {
      const stored = await readAttachmentAudio('conv-mention', audioPart.artifactId, audioPart.byteSize)
      expect(stored.ok && Buffer.from(stored.bytes).equals(WAV)).toBe(true)
    }
  })

  it('emits a clean hidden text note instead of binary UTF-8 garbage when media exceeds budget', async () => {
    writeFileSync(path.join(cwd, 'clips', 'huge.mp4'), MP4)
    const created: string[] = []
    const budget = {
      conversationId: 'conv-mention',
      onArtifactCreated: (id: string) => created.push(id),
      remainingAudioCount: 4,
      remainingVideoCount: 0,
      remainingBinaryBytes: 32 * 1024 * 1024,
    }

    const part = await readMentionPart(cwd, { raw: '@clips/huge.mp4', path: 'clips/huge.mp4', index: 0 }, budget)
    expect(part).toMatchObject({
      type: 'file',
      kind: 'text',
      hidden: true,
      name: '@clips/huge.mp4',
    })
    expect(part?.type === 'file' && part.data).toContain('exceeds')
    expect(part?.type === 'file' && part.data).not.toContain('ftypisom')
    expect(created).toEqual([])
  })

  it('rejects paths escaping cwd and keeps UTF-8 text mentions intact', async () => {
    const outside = path.join(path.dirname(cwd), 'outside-secret.mp4')
    writeFileSync(outside, MP4)
    writeFileSync(path.join(cwd, 'src', 'index.ts'), 'export const ok = true\n', 'utf8')
    try {
      const escaped = await readMentionPart(cwd, {
        raw: '@../outside-secret.mp4',
        path: '../outside-secret.mp4',
        index: 0,
      })
      expect(escaped).toBeNull()

      const textPart = await readMentionPart(cwd, { raw: '@src/index.ts', path: 'src/index.ts', index: 0 })
      expect(textPart).toMatchObject({
        type: 'file',
        kind: 'text',
        hidden: true,
        name: '@src/index.ts',
        data: 'export const ok = true\n',
      })
      expect(existsSync(outside)).toBe(true)
    } finally {
      rmSync(outside, { force: true })
    }
  })

  it('marks chat:open-attachment-media as a host desktop effect channel', () => {
    expect(HOST_DESKTOP_EFFECT_CHANNELS.has('chat:open-attachment-media')).toBe(true)
  })
})
