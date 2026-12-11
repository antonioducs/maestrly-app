import fs from 'node:fs/promises'
import path from 'node:path'
import { z } from 'zod'
import type { ChatToolOutput } from '../../../shared/chat'
import { MAX_ATTACHMENT_AUDIO_BYTES, MAX_ATTACHMENT_VIDEO_BYTES } from '../../../shared/memory-policy'
import { sniffImageFormat } from '../image-magic'
import { sniffMediaFormat } from '../media-magic'
import {
  cacheEphemeralToolImage,
  cacheEphemeralToolMedia,
  MAX_EPHEMERAL_IMAGE_BYTES,
  MAX_EPHEMERAL_MEDIA_BYTES,
} from '../tool-output'
import { defineTool, isProbablyBinary, resolveInside, type ToolContext } from './util'

const params = z.object({
  path: z
    .string()
    .min(1)
    .describe('Path to an audio, video, or image file (relative to the conversation cwd, or absolute).'),
})

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`
}

async function run(args: z.infer<typeof params>, ctx: ToolContext): Promise<ChatToolOutput> {
  const { abs, external } = resolveInside(ctx.cwd, args.path)
  if (external) await ctx.ask('external_directory', [abs], [abs])
  const rel = path.relative(ctx.cwd, abs) || path.basename(abs)
  await ctx.ask('read', [rel])

  const stat = await fs.lstat(abs)
  if (stat.isSymbolicLink()) throw new Error(`Refusing to read symbolic link: ${rel}`)
  if (!stat.isFile()) throw new Error(`Not a regular file: ${rel}`)
  if (stat.size === 0) throw new Error(`Media file is empty: ${rel}`)
  if (stat.size > MAX_EPHEMERAL_MEDIA_BYTES) {
    throw new Error(`Media file exceeds the 20 MiB limit (${rel}, ${formatBytes(stat.size)}).`)
  }

  const buf = await fs.readFile(abs)
  const name = path.basename(abs)

  const imageFormat = sniffImageFormat(buf)
  if (imageFormat) {
    if (buf.byteLength > MAX_EPHEMERAL_IMAGE_BYTES) {
      throw new Error(`Image file exceeds the 16 MiB limit (${rel}, ${formatBytes(buf.byteLength)}).`)
    }
    const image = cacheEphemeralToolImage(buf, imageFormat.mime, { name })
    if (!image) throw new Error(`Unable to cache image file: ${rel}`)
    return {
      text: `Read image "${rel}" (${imageFormat.mime}, ${formatBytes(buf.byteLength)}).`,
      images: [image],
    }
  }

  const mediaFormat = sniffMediaFormat(buf, { name })
  if (mediaFormat) {
    const cap = mediaFormat.kind === 'audio' ? MAX_ATTACHMENT_AUDIO_BYTES : MAX_ATTACHMENT_VIDEO_BYTES
    if (buf.byteLength > cap) {
      throw new Error(`Media file exceeds the 20 MiB limit (${rel}, ${formatBytes(buf.byteLength)}).`)
    }
    const media = cacheEphemeralToolMedia(buf, mediaFormat.kind, mediaFormat.mime, { name })
    if (!media) throw new Error(`Unable to cache ${mediaFormat.kind} file: ${rel}`)
    return {
      text: `Read ${mediaFormat.kind} "${rel}" (${mediaFormat.mime}, ${formatBytes(buf.byteLength)}).`,
      media: [media],
    }
  }

  if (!isProbablyBinary(buf)) {
    throw new Error(`File appears to be text, not media (${rel}); use the read tool instead.`)
  }
  throw new Error(
    `Unsupported media format (${rel}). Supported formats: PNG, JPEG, WebP, GIF, WAV, MP3, M4A, OGG, WebM, FLAC, MP4, MOV, MKV, AVI.`
  )
}

export const readMediaTool = defineTool<typeof params, ChatToolOutput>({
  name: 'read_media',
  description:
    'Reads an audio, video, or image file from disk so the model can inspect it directly (or via a multimodal interpreter when the active model cannot process it natively). Supports PNG, JPEG, WebP, GIF, WAV, MP3, M4A, OGG, WebM, FLAC, MP4, MOV, MKV, and AVI up to 20 MiB (16 MiB for images).',
  parameters: params,
  metadata: { parallelSafe: true, readOnly: true },
  execute: run,
  toModelText: (_args, result) => result.text,
  toToolOutput: (_args, result) => result,
})
