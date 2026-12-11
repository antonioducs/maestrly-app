import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { ChatMessage } from '../../src/shared/chat'

const state = vi.hoisted(() => ({ userData: '' }))
vi.mock('electron', () => ({ app: { getPath: () => state.userData } }))
import { saveAudioAttachment, savePdfAttachment, saveVideoAttachment } from '../../src/main/chat/attachment-artifacts'
import { readConversationFile } from '../../src/main/fleet/instance/attachment-files'
import { validateAttachmentBytes } from '../../src/main/fleet/instance/incoming-attachments'
import { imageId } from '../../src/main/fleet/instance/images'
import { projectChatMessages } from '../../src/main/fleet/instance/transcript'

beforeEach(async () => {
  state.userData = await mkdtemp(path.join(os.tmpdir(), 'fleet-attachment-read-'))
})
afterEach(async () => {
  await rm(state.userData, { recursive: true, force: true })
})

it('downloads original PDF and exact UTF-8 text from this conversation only', async () => {
  const pdf = Buffer.from('%PDF-1.7\nsynthetic bytes')
  const stored = await savePdfAttachment({ conversationId: 'bot-chat', bytes: pdf, label: 'report.pdf' })
  const text = '\uFEFFOlá 世界\r\n'
  const message: ChatMessage = {
    id: 'm',
    conversationId: 'bot-chat',
    role: 'user',
    createdAt: Date.now(),
    parts: [
      {
        type: 'file',
        id: 'pdf',
        name: 'report.pdf',
        mediaType: 'application/pdf',
        kind: 'pdf',
        artifactId: stored.artifactId,
        byteSize: pdf.length,
        data: 'extracted text is not the download',
      },
      { type: 'file', id: 'text', name: 'notes.txt', mediaType: 'text/plain', kind: 'text', data: text },
    ],
  }
  const pdfId = imageId('a', 'm', 'pdf')
  const textId = imageId('a', 'm', 'text')
  expect((await readConversationFile('bot-chat', pdfId, [message]))?.bytes).toEqual(pdf)
  expect((await readConversationFile('bot-chat', textId, [message]))?.bytes).toEqual(Buffer.from(text))
  expect(await readConversationFile('another-bot', pdfId, [message])).toBeNull()
  expect(await readConversationFile('bot-chat', imageId('a', 'm', 'unknown'), [message])).toBeNull()
  expect(await readConversationFile('bot-chat', pdfId, [{ ...message, role: 'assistant' }])).toBeNull()
})

it('does not download hidden memory parts', async () => {
  const message: ChatMessage = {
    id: 'm',
    conversationId: 'bot-chat',
    role: 'user',
    createdAt: Date.now(),
    parts: [
      {
        type: 'file',
        id: 'recall',
        name: 'maestrly-memory-recall',
        mediaType: 'text/markdown',
        kind: 'text',
        data: '<maestrly-memory kind="recall"></maestrly-memory>',
        hidden: true,
      },
    ],
  }
  expect(await readConversationFile('bot-chat', imageId('a', 'm', 'recall'), [message])).toBeNull()
})

it('projects complete published metadata before shortening tool output and excludes unsuccessful publications', () => {
  const file = { id: 'f-result', name: 'a'.repeat(196) + '.pdf', mediaType: 'application/pdf', byteSize: 42 }
  const message: ChatMessage = {
    id: 'm',
    conversationId: 'bot-chat',
    role: 'assistant',
    createdAt: Date.now(),
    parts: [
      {
        type: 'tool',
        id: 'p',
        toolCallId: 'call',
        toolName: 'bot_share_file',
        input: { path: 'report.pdf' },
        state: { status: 'completed', output: JSON.stringify({ file, detail: 'Long result '.repeat(100) }) },
      },
    ],
  }
  expect(projectChatMessages([message])[0]).toMatchObject({ files: [file] })
  const part = message.parts[0]
  if (part.type !== 'tool') throw new Error('Expected tool')
  part.state = { status: 'error', error: JSON.stringify({ file }) }
  expect(projectChatMessages([message])[0]).not.toHaveProperty('files')
  part.state = { status: 'completed', output: JSON.stringify({ file: { ...file, id: '../../secret' } }) }
  expect(projectChatMessages([message])[0]).not.toHaveProperty('files')
})

it('validates, serves, and projects persisted audio and video owner attachments and tool media outputs', async () => {
  const wav = Buffer.concat([
    Buffer.from('RIFF', 'ascii'),
    Buffer.from([0x24, 0x00, 0x00, 0x00]),
    Buffer.from('WAVEfmt ', 'ascii'),
    Buffer.alloc(16),
  ])
  const mp4 = Buffer.concat([
    Buffer.from([0x00, 0x00, 0x00, 0x18]),
    Buffer.from('ftypisom', 'ascii'),
    Buffer.alloc(16),
  ])

  expect(() => validateAttachmentBytes({ kind: 'audio', mediaType: 'audio/wav' } as never, wav)).not.toThrow()
  expect(() => validateAttachmentBytes({ kind: 'video', mediaType: 'video/mp4' } as never, mp4)).not.toThrow()
  expect(() => validateAttachmentBytes({ kind: 'audio', mediaType: 'audio/wav' } as never, mp4)).toThrow()
  expect(() => validateAttachmentBytes({ kind: 'video', mediaType: 'video/mp4' } as never, wav)).toThrow()

  const storedAudio = await saveAudioAttachment({ conversationId: 'bot-chat', bytes: wav, label: 'voice.wav' })
  const storedVideo = await saveVideoAttachment({ conversationId: 'bot-chat', bytes: mp4, label: 'clip.mp4' })
  const userMessage: ChatMessage = {
    id: 'm-media',
    conversationId: 'bot-chat',
    role: 'user',
    createdAt: Date.now(),
    parts: [
      {
        type: 'file',
        id: 'aud',
        name: 'voice.wav',
        mediaType: 'audio/wav',
        kind: 'audio',
        artifactId: storedAudio.artifactId,
        byteSize: wav.length,
      },
      {
        type: 'file',
        id: 'vid',
        name: 'clip.mp4',
        mediaType: 'video/mp4',
        kind: 'video',
        artifactId: storedVideo.artifactId,
        byteSize: mp4.length,
      },
    ],
  }
  const audId = imageId('a', 'm-media', 'aud')
  const vidId = imageId('a', 'm-media', 'vid')
  expect((await readConversationFile('bot-chat', audId, [userMessage]))?.bytes).toEqual(wav)
  expect((await readConversationFile('bot-chat', vidId, [userMessage]))?.bytes).toEqual(mp4)

  const projected = projectChatMessages([userMessage])
  expect(projected[0]).toMatchObject({
    kind: 'user',
    files: [
      { id: audId, name: 'voice.wav', mediaType: 'audio/wav', byteSize: wav.length },
      { id: vidId, name: 'clip.mp4', mediaType: 'video/mp4', byteSize: mp4.length },
    ],
  })

  // Tool output with `media` key extracts `text` cleanly
  const assistantMessage: ChatMessage = {
    id: 'm-tool',
    conversationId: 'bot-chat',
    role: 'assistant',
    createdAt: Date.now(),
    parts: [
      {
        type: 'tool',
        id: 'p-rm',
        toolCallId: 'call-rm',
        toolName: 'read_media',
        input: { path: 'clip.mp4' },
        state: {
          status: 'completed',
          output: {
            text: 'Read video "clip.mp4" (video/mp4, 24 B).',
            media: [{ id: 'tool-media:abc', kind: 'video', mediaType: 'video/mp4', name: 'clip.mp4', byteSize: 24 }],
          },
        },
      },
    ],
  }
  expect(projectChatMessages([assistantMessage])[0]).toMatchObject({
    kind: 'tool',
    name: 'read_media',
    output: 'Read video "clip.mp4" (video/mp4, 24 B).',
  })
})
