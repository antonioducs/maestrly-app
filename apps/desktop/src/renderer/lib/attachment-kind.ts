import type { ChatAttachmentKind } from '../../shared/chat'

const AUDIO_EXT_RE = /\.(wav|mp3|m4a|m4b|ogg|weba|flac)$/i
const VIDEO_EXT_RE = /\.(mp4|mov|webm|mkv|avi)$/i

/** Classifies a composer file. PDFs, audio, and video are also matched by extension because some sources omit MIME. */
export function draftAttachmentKind(file: { name: string; type: string }): ChatAttachmentKind {
  const mime = file.type.split(';')[0]?.trim().toLowerCase() ?? ''
  if (mime.startsWith('image/')) return 'image'
  if (mime === 'application/pdf' || /\.pdf$/i.test(file.name)) return 'pdf'
  if (mime.startsWith('audio/') || AUDIO_EXT_RE.test(file.name)) return 'audio'
  if (mime.startsWith('video/') || VIDEO_EXT_RE.test(file.name)) return 'video'
  return 'text'
}

/**
 * Images, PDFs, audio, and video become artifacts when the message is saved, so the optimistic bubble must be
 * replaced by the saved message (thumbnails and file opening need the artifact) as soon as it exists.
 */
export function hasArtifactAttachment(attachments: readonly { kind: ChatAttachmentKind }[]): boolean {
  return attachments.some(
    (attachment) =>
      attachment.kind === 'image' ||
      attachment.kind === 'pdf' ||
      attachment.kind === 'audio' ||
      attachment.kind === 'video'
  )
}

/** A drag carries files from the operating system (as opposed to text or elements dragged inside the app). */
export function hasDraggedFiles(types: readonly string[]): boolean {
  return types.includes('Files')
}
