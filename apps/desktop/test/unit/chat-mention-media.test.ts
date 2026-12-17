import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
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

vi.mock('../../src/main/chat/credentials', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/chat/credentials')>()),
  hasApiKey: () => true,
}))
vi.mock('../../src/main/chat/runner', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/chat/runner')>()),
  runChat: vi.fn(async () => ({ planSubmitted: false })),
}))

import { type ChatIpcDeps, isChatConversationRunning, registerChatIpc } from '../../src/main/chat/service'
import { addProvider } from '../../src/main/chat/catalog'
import { listChatMessages, upsertChatMessage } from '../../src/main/chat/chat-store'
import { buildAntigravityPromptBlocks } from '../../src/main/chat/antigravity-subscription/session'
import { assertAntigravityPromptFits } from '../../src/main/chat/antigravity-subscription/prompt-limit'
import { renderNativeSeedTranscript, toModelMessages } from '../../src/main/chat/message'
import { disposeMemoryIndexService } from '../../src/main/memory/index/memory-index-service'
import { closeDb, freshDb } from '../helpers/db'
import { makeConversation, makeWorkspace } from '../helpers/factories'
import { HOST_DESKTOP_EFFECT_CHANNELS } from '../../src/shared/host-channels'
import type { ChatAttachmentInput } from '../../src/shared/chat'

const WAV = Buffer.concat([Buffer.from('RIFF\x10\x00\x00\x00WAVE', 'latin1'), Buffer.alloc(48)])
const MP4 = Buffer.concat([Buffer.from('\x00\x00\x00\x10ftypisom', 'latin1'), Buffer.alloc(64)])

let cwd = ''

beforeEach(() => {
  h.userData = mkdtempSync(path.join(os.tmpdir(), 'maestrly-mention-media-data-'))
  cwd = path.join(h.userData, 'workspace')
  freshDb()
  mkdirSync(path.join(cwd, 'src'), { recursive: true })
})

afterEach(() => {
  disposeMemoryIndexService()
  closeDb()
  rmSync(h.userData, { recursive: true, force: true })
})

function setupChat() {
  const provider = addProvider({ name: 'Synthetic', baseURL: 'https://provider.invalid/v1', kind: 'openai' })
  const { id } = makeConversation(makeWorkspace({ path: cwd }).id, {
    cwd,
    uiPrefs: { chat: { providerId: provider.id, modelId: 'test-model' } },
  })
  const handlers = new Map<string, (...args: any[]) => unknown>()
  registerChatIpc({
    mhandle: (channel, handler) => void handlers.set(channel, handler),
    mon: vi.fn(),
    emitStatus: vi.fn(),
  } as ChatIpcDeps)
  return {
    id,
    async send(text: string, options: { fromMessageId?: string; attachments?: ChatAttachmentInput[] } = {}) {
      const { fromMessageId } = options
      const handler = handlers.get(fromMessageId ? 'chat:resend' : 'chat:send')!
      const sender = { isDestroyed: () => false, send: vi.fn() }
      expect(await handler({ sender }, { conversationId: id, text, ...options })).toEqual({ ok: true })
      await vi.waitFor(() => expect(isChatConversationRunning(id)).toBe(false))
      return listChatMessages(id).find((message) => message.role === 'user')!
    },
  }
}

describe('Chat file references', () => {
  it('includes only the HEIC path in the prompt and replay history', async () => {
    const chat = setupChat()
    writeFileSync(
      path.join(cwd, 'photo.HEIC'),
      Buffer.concat([Buffer.from('\x00\x00\x00\x18ftypheic'), Buffer.alloc(300_000, 0xff)])
    )
    const text = 'Convert @photo.HEIC'
    const message = await chat.send(text)
    const blocks = buildAntigravityPromptBlocks({
      conversationId: chat.id,
      message,
      newSession: false,
      instructions: '',
      toolCatalog: '',
      seedTranscript: '',
      dropImages: false,
    })
    assertAntigravityPromptFits(blocks)
    expect(blocks).toEqual([{ type: 'text', text }])
    expect(toModelMessages([message])).toEqual([{ role: 'user', content: text }])
    expect(renderNativeSeedTranscript([message])).toBe(`User: ${text}`)
  })

  it('keeps audio and video as paths without creating hidden media artifacts', async () => {
    const chat = setupChat()
    writeFileSync(path.join(cwd, 'demo.mp4'), MP4)
    writeFileSync(path.join(cwd, 'call.wav'), WAV)
    const text = 'Review @demo.mp4 and @call.wav'
    const message = await chat.send(text)
    expect(message.parts).toEqual([expect.objectContaining({ type: 'text', text })])
  })

  it('keeps source files, ranges, folders and paths outside the workspace as typed', async () => {
    const chat = setupChat()
    writeFileSync(path.join(h.userData, 'outside.mp4'), MP4)
    writeFileSync(path.join(cwd, 'src', 'index.ts'), 'const value = 42\n')
    const text = 'Read @src/index.ts @src/index.ts:L1-2 @src/ @../outside.mp4'
    const message = await chat.send(text)
    expect(message.parts).toEqual([expect.objectContaining({ type: 'text', text })])
  })

  it('stores media only when explicitly attached, even when the same path is mentioned', async () => {
    const chat = setupChat()
    writeFileSync(path.join(cwd, 'demo.mp4'), MP4)
    const text = 'Review @demo.mp4'
    const message = await chat.send(text, {
      attachments: [{ name: 'demo.mp4', kind: 'video', mediaType: 'video/mp4', bytes: MP4 }],
    })
    expect(message.parts).toMatchObject([
      { type: 'text', text },
      { type: 'file', kind: 'video', name: 'demo.mp4', artifactId: expect.any(String), byteSize: MP4.length },
    ])
  })

  it('preserves only explicit attachments when resending a legacy mention', async () => {
    const chat = setupChat()
    writeFileSync(path.join(cwd, 'notes.txt'), 'local content')
    const text = 'Review @notes.txt'
    const attachment = {
      type: 'file',
      kind: 'text',
      mediaType: 'text/plain',
      name: 'notes.txt',
      data: 'attached',
    } as const
    upsertChatMessage({
      id: 'original',
      conversationId: chat.id,
      role: 'user',
      createdAt: 1,
      parts: [
        { type: 'text', id: 'text', text },
        { ...attachment, id: 'explicit' },
        { ...attachment, id: 'legacy', name: '@notes.txt', hidden: true, data: 'old snapshot' },
      ],
    })
    const message = await chat.send(text, { fromMessageId: 'original' })
    expect(message.parts).toMatchObject([{ type: 'text', text }, attachment])
  })

  it('marks chat:open-attachment-media as a host desktop effect channel', () => {
    expect(HOST_DESKTOP_EFFECT_CHANNELS.has('chat:open-attachment-media')).toBe(true)
  })
})
