import { describe, expect, it } from 'vitest'
import { draftAttachmentKind, hasArtifactAttachment, hasDraggedFiles } from '../../src/renderer/lib/attachment-kind'

/** Classifies files dropped, pasted or picked in the chat composer. */
describe('draftAttachmentKind', () => {
  it.each([
    [{ name: 'shot.png', type: 'image/png' }, 'image'],
    [{ name: 'spec.pdf', type: 'application/pdf' }, 'pdf'],
    [{ name: 'A.PDF', type: '' }, 'pdf'],
    [{ name: 'voice.mp3', type: 'audio/mpeg' }, 'audio'],
    [{ name: 'call.wav', type: '' }, 'audio'],
    [{ name: 'memo.m4a', type: 'audio/mp4' }, 'audio'],
    [{ name: 'clip.ogg', type: '' }, 'audio'],
    [{ name: 'lossless.flac', type: '' }, 'audio'],
    [{ name: 'demo.mp4', type: 'video/mp4' }, 'video'],
    [{ name: 'screen.mov', type: '' }, 'video'],
    [{ name: 'capture.webm', type: 'video/webm' }, 'video'],
    [{ name: 'recording.mkv', type: '' }, 'video'],
    [{ name: 'legacy.avi', type: '' }, 'video'],
    [{ name: 'notes.md', type: 'text/markdown' }, 'text'],
  ] as const)('%o → %s', (file, kind) => {
    expect(draftAttachmentKind(file)).toBe(kind)
  })
})

describe('hasArtifactAttachment', () => {
  it('reloads the saved message for images, PDFs, audio, and video, not for text files', () => {
    expect(hasArtifactAttachment([{ kind: 'text' }, { kind: 'pdf' }])).toBe(true)
    expect(hasArtifactAttachment([{ kind: 'image' }])).toBe(true)
    expect(hasArtifactAttachment([{ kind: 'audio' }])).toBe(true)
    expect(hasArtifactAttachment([{ kind: 'video' }])).toBe(true)
    expect(hasArtifactAttachment([{ kind: 'text' }])).toBe(false)
    expect(hasArtifactAttachment([])).toBe(false)
  })
})

describe('hasDraggedFiles', () => {
  it('accepts operating-system file drags only', () => {
    expect(hasDraggedFiles(['Files'])).toBe(true)
    expect(hasDraggedFiles(['text/plain', 'Files'])).toBe(true)
    expect(hasDraggedFiles(['text/plain', 'text/html'])).toBe(false)
    expect(hasDraggedFiles([])).toBe(false)
  })
})
