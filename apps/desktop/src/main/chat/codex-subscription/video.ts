import { createHash } from 'node:crypto'
import { tool, type ToolSet } from 'ai'
import { z } from 'zod'
import type { ChatMessage, ChatToolMedia, MessagePart } from '../../../shared/chat'
import { readAttachmentVideo } from '../attachment-artifacts'
import { CODEX_VIDEO_MEDIA_TYPES } from '../media-magic'
import { cacheEphemeralToolMedia, getEphemeralToolMedia } from '../tool-output'
import { releaseVideoThread, uploadCodexVideo, type UploadContext } from './video-upload'
import { codexVideoWindowSchema, viewCodexVideoWindow } from './video-window'

type FilePart = Extract<MessagePart, { type: 'file' }>
type VideoMessage = Pick<ChatMessage, 'id' | 'parts' | 'role' | 'conversationId'>

function attachmentHandle(messageId: string, part: FilePart): string {
  const digest = createHash('sha256')
    .update(JSON.stringify([messageId, part.id, part.artifactId]))
    .digest('hex')
  return 'attachment-video:' + digest.slice(0, 24)
}

export function videoAttachmentPrompt(messageId: string, part: FilePart): string | null {
  if (!part.artifactId || !CODEX_VIDEO_MEDIA_TYPES.has(part.mediaType)) return null
  return `[Video attachment ${JSON.stringify(part.name)}. Inspect it with read_media using path "${attachmentHandle(messageId, part)}". Request additional video windows as needed.]`
}

/** Match only user attachments in the active context, never a model-supplied filesystem path or artifact id. */
async function readAttachment(path: string, history: readonly VideoMessage[], conversationId: string) {
  for (const message of history) {
    if (message.role !== 'user' || message.conversationId !== conversationId) continue
    for (const part of message.parts) {
      if (part.type !== 'file' || part.kind !== 'video' || attachmentHandle(message.id, part) !== path) continue
      if (!part.artifactId) break
      const resolved = await readAttachmentVideo(conversationId, part.artifactId, part.byteSize)
      if (!resolved.ok || !CODEX_VIDEO_MEDIA_TYPES.has(resolved.mediaType)) break
      const media = cacheEphemeralToolMedia(resolved.bytes, 'video', resolved.mediaType, {
        name: part.name,
        description: part.description,
        descriptionModel: part.descriptionModel,
      })
      if (media) return { text: 'Read attached video.', media: [media] }
    }
  }
  throw new Error('Video attachment unavailable in this conversation context.')
}

/** Extend only the root Codex tool, before the usual tool hooks. Disk reads retain the original permission gates. */
export function withVideoReader(
  tools: ToolSet,
  conversationId: string,
  history: () => readonly VideoMessage[]
): ToolSet {
  const reader = tools.read_media
  const execute = reader?.execute
  if (!execute) return tools
  return {
    ...tools,
    read_media: tool({
      description:
        reader.description +
        ' For MP4/WebM, inspect synchronized frames and audio. Use the same path with video.start and video.end in seconds to seek or revisit details.',
      inputSchema: z.object({
        path: z.string().min(1).describe('Local media path or exact attachment-video: handle.'),
        video: codexVideoWindowSchema,
      }),
      execute: async ({ path }, options) =>
        path.startsWith('attachment-video:')
          ? readAttachment(path, history(), conversationId)
          : execute({ path }, options),
    }),
  }
}

type Upload = Awaited<ReturnType<typeof uploadCodexVideo>>

/** Reuse uploads only within a single root turn on a single account. No remote references in chat history. */
export class CodexVideoSession {
  private readonly uploads = new Map<string, Promise<Upload>>()
  private readonly stop = new AbortController()

  constructor(private readonly context: UploadContext) {}

  async view(media: ChatToolMedia, window: unknown, signal: AbortSignal) {
    if (media.kind !== 'video' || !CODEX_VIDEO_MEDIA_TYPES.has(media.mediaType)) return null
    const { client } = this.context
    const source = getEphemeralToolMedia(media)
    if (source?.kind !== 'video') return null
    const active = AbortSignal.any([signal, this.stop.signal])
    active.throwIfAborted()
    let pending = this.uploads.get(media.id)
    if (!pending) {
      // Each distinct clip retains a temporary app-server thread until turn teardown.
      if (this.uploads.size >= 8) return null
      pending = uploadCodexVideo(this.context, source.bytes, AbortSignal.any([active, AbortSignal.timeout(90_000)]))
      this.uploads.set(media.id, pending)
    }
    const upload = await pending.catch(() => null)
    active.throwIfAborted()
    if (!upload) return null
    const selection = codexVideoWindowSchema.parse(window)
    if ((selection?.start ?? 0) >= upload.duration) {
      throw new Error(`Start must be before the end of the video (${upload.duration}s).`)
    }
    try {
      return await viewCodexVideoWindow({ client, ...upload, window: selection, signal: active })
    } catch {
      active.throwIfAborted()
      // Unavailable connectors fall back to the ordinary interpreter/omission path.
      return null
    }
  }

  async close(): Promise<void> {
    this.stop.abort()
    await Promise.allSettled(
      [...this.uploads.values()].map(async (pending) => {
        const { threadId } = await pending
        await releaseVideoThread(this.context.client, threadId)
      })
    )
    this.uploads.clear()
  }
}
