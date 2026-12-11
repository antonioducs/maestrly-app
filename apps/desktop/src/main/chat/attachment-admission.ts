/**
 * Admission of renderer-supplied chat attachments into persisted message parts (startSend). Text is inlined,
 * images and PDFs become conversation artifacts. PDF text is extracted in the isolated worker BEFORE the
 * document is written, so an unreadable PDF never leaves a sidecar behind. Images and PDFs share the
 * per-message binary budget.
 */
import { randomUUID } from 'node:crypto'
import type { ChatAttachmentInput, MessagePart } from '../../shared/chat'
import {
  decodeAttachmentPdf,
  MAX_ATTACHMENT_AUDIO_BYTES,
  MAX_ATTACHMENT_AUDIO_PER_MESSAGE,
  MAX_ATTACHMENT_BINARY_BYTES_PER_MESSAGE,
  MAX_ATTACHMENT_IMAGE_BYTES,
  MAX_ATTACHMENT_IMAGE_BYTES_PER_MESSAGE,
  MAX_ATTACHMENT_IMAGES_PER_MESSAGE,
  MAX_ATTACHMENT_PDF_BYTES,
  MAX_ATTACHMENT_TEXT_BYTES,
  MAX_ATTACHMENT_VIDEO_BYTES,
  MAX_ATTACHMENT_VIDEO_PER_MESSAGE,
  saveAttachmentImage,
  saveAudioAttachment,
  savePdfAttachment,
  saveVideoAttachment,
} from './attachment-artifacts'
import { MAX_ATTACHMENT_PDFS_PER_MESSAGE } from '../../shared/memory-policy'
import { extractPdfTextIsolated } from './pdf-text'

type FilePart = Extract<MessagePart, { type: 'file' }>

export type AttachmentAdmissionErrorCode = 'invalid-attachment' | 'pdf-unreadable'

export class AttachmentAdmissionError extends Error {
  readonly name = 'AttachmentAdmissionError'
  constructor(
    readonly code: AttachmentAdmissionErrorCode,
    message: string
  ) {
    super(message)
  }
}

function descriptionFields(a: ChatAttachmentInput): Pick<FilePart, 'description' | 'descriptionModel'> {
  return {
    ...(typeof a.description === 'string' && a.description ? { description: a.description } : {}),
    ...(typeof a.descriptionModel === 'string' && a.descriptionModel ? { descriptionModel: a.descriptionModel } : {}),
  }
}

/**
 * Builds file parts for `attachments`. `onArtifactCreated` is called right after each artifact is written so
 * the caller can delete it if admission (or anything before the message is persisted) fails later.
 */
export async function admitChatAttachments(args: {
  conversationId: string
  attachments: readonly ChatAttachmentInput[]
  signal?: AbortSignal
  extractPdf?: typeof extractPdfTextIsolated
  onArtifactCreated: (artifactId: string) => void
}): Promise<FilePart[]> {
  const parts: FilePart[] = []
  let imageCount = 0
  let pdfCount = 0
  let audioCount = 0
  let videoCount = 0
  let imagePdfBytes = 0
  let binaryBytes = 0
  for (const a of args.attachments) {
    if (!a || (a.kind !== 'image' && a.kind !== 'text' && a.kind !== 'pdf' && a.kind !== 'audio' && a.kind !== 'video'))
      continue
    if (a.kind === 'text') {
      const data = typeof a.data === 'string' ? a.data : ''
      if (Buffer.byteLength(data, 'utf8') > MAX_ATTACHMENT_TEXT_BYTES) continue
      parts.push({
        type: 'file',
        id: randomUUID(),
        name: a.name || 'file',
        mediaType: a.mediaType || 'text/plain',
        kind: 'text',
        data,
        ...descriptionFields(a),
      })
      continue
    }
    if (a.kind === 'pdf') {
      if (!(a.bytes instanceof Uint8Array)) continue
      if (++pdfCount > MAX_ATTACHMENT_PDFS_PER_MESSAGE) {
        throw new AttachmentAdmissionError('invalid-attachment', 'too-many-pdfs')
      }
      if (a.bytes.byteLength > MAX_ATTACHMENT_PDF_BYTES) {
        throw new AttachmentAdmissionError('invalid-attachment', 'pdf-too-large')
      }
      imagePdfBytes += a.bytes.byteLength
      binaryBytes += a.bytes.byteLength
      if (
        imagePdfBytes > MAX_ATTACHMENT_IMAGE_BYTES_PER_MESSAGE ||
        binaryBytes > MAX_ATTACHMENT_BINARY_BYTES_PER_MESSAGE
      ) {
        throw new AttachmentAdmissionError('invalid-attachment', 'attachments-too-large')
      }
      try {
        decodeAttachmentPdf(a.bytes)
      } catch (error) {
        throw new AttachmentAdmissionError('invalid-attachment', (error as Error).message)
      }
      const extracted = await (args.extractPdf ?? extractPdfTextIsolated)(a.bytes, {
        maxTextBytes: MAX_ATTACHMENT_TEXT_BYTES,
        signal: args.signal,
      })
      if (!extracted.ok) throw new AttachmentAdmissionError('pdf-unreadable', extracted.error)
      const stored = await savePdfAttachment({ conversationId: args.conversationId, bytes: a.bytes, label: a.name })
      args.onArtifactCreated(stored.artifactId)
      parts.push({
        type: 'file',
        id: randomUUID(),
        name: a.name || stored.name,
        mediaType: stored.mediaType,
        kind: 'pdf',
        artifactId: stored.artifactId,
        byteSize: stored.byteSize,
        data: extracted.text,
        pageCount: extracted.pageCount,
        ...(extracted.truncated ? { textTruncated: true } : {}),
      })
      continue
    }
    if (a.kind === 'audio' || a.kind === 'video') {
      if (a.artifactId) {
        parts.push({
          type: 'file',
          id: randomUUID(),
          name: a.name || a.kind,
          mediaType: a.mediaType || (a.kind === 'audio' ? 'audio/mpeg' : 'video/mp4'),
          kind: a.kind,
          artifactId: a.artifactId,
          byteSize: a.byteSize,
          ...descriptionFields(a),
        })
        continue
      }
      if (!(a.bytes instanceof Uint8Array)) continue
      if (a.kind === 'audio') {
        if (++audioCount > MAX_ATTACHMENT_AUDIO_PER_MESSAGE) {
          throw new AttachmentAdmissionError('invalid-attachment', 'too-many-audio')
        }
        if (a.bytes.byteLength > MAX_ATTACHMENT_AUDIO_BYTES) {
          throw new AttachmentAdmissionError('invalid-attachment', 'audio-too-large')
        }
      } else {
        if (++videoCount > MAX_ATTACHMENT_VIDEO_PER_MESSAGE) {
          throw new AttachmentAdmissionError('invalid-attachment', 'too-many-videos')
        }
        if (a.bytes.byteLength > MAX_ATTACHMENT_VIDEO_BYTES) {
          throw new AttachmentAdmissionError('invalid-attachment', 'video-too-large')
        }
      }
      binaryBytes += a.bytes.byteLength
      if (binaryBytes > MAX_ATTACHMENT_BINARY_BYTES_PER_MESSAGE) {
        throw new AttachmentAdmissionError('invalid-attachment', 'attachments-too-large')
      }
      let stored: { artifactId: string; mediaType: string; name: string; byteSize: number }
      try {
        stored =
          a.kind === 'audio'
            ? await saveAudioAttachment({
                conversationId: args.conversationId,
                bytes: a.bytes,
                label: a.name,
                mediaType: a.mediaType,
              })
            : await saveVideoAttachment({
                conversationId: args.conversationId,
                bytes: a.bytes,
                label: a.name,
                mediaType: a.mediaType,
              })
      } catch (error) {
        throw new AttachmentAdmissionError('invalid-attachment', (error as Error).message)
      }
      args.onArtifactCreated(stored.artifactId)
      parts.push({
        type: 'file',
        id: randomUUID(),
        name: a.name || stored.name,
        mediaType: stored.mediaType,
        kind: a.kind,
        artifactId: stored.artifactId,
        byteSize: stored.byteSize,
        ...descriptionFields(a),
      })
      continue
    }
    if (a.artifactId) {
      parts.push({
        type: 'file',
        id: randomUUID(),
        name: a.name || 'file',
        mediaType: a.mediaType || 'image/png',
        kind: 'image',
        artifactId: a.artifactId,
        byteSize: a.byteSize,
        ...descriptionFields(a),
      })
      continue
    }
    const raw = a.bytes ?? a.data
    if (raw == null) continue
    imageCount += 1
    if (imageCount > MAX_ATTACHMENT_IMAGES_PER_MESSAGE) {
      throw new AttachmentAdmissionError('invalid-attachment', 'too-many-images')
    }
    let stored: Awaited<ReturnType<typeof saveAttachmentImage>>
    try {
      stored = await saveAttachmentImage({ conversationId: args.conversationId, bytes: raw, label: a.name })
    } catch (error) {
      throw new AttachmentAdmissionError('invalid-attachment', (error as Error).message)
    }
    args.onArtifactCreated(stored.artifactId)
    if (stored.byteSize > MAX_ATTACHMENT_IMAGE_BYTES) {
      throw new AttachmentAdmissionError('invalid-attachment', 'image-too-large')
    }
    imagePdfBytes += stored.byteSize
    binaryBytes += stored.byteSize
    if (
      imagePdfBytes > MAX_ATTACHMENT_IMAGE_BYTES_PER_MESSAGE ||
      binaryBytes > MAX_ATTACHMENT_BINARY_BYTES_PER_MESSAGE
    ) {
      throw new AttachmentAdmissionError('invalid-attachment', 'attachments-too-large')
    }
    parts.push({
      type: 'file',
      id: randomUUID(),
      name: a.name || stored.name,
      mediaType: stored.mediaType,
      kind: 'image',
      artifactId: stored.artifactId,
      byteSize: stored.byteSize,
      ...descriptionFields(a),
    })
  }
  return parts
}
