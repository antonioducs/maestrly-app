import {
  MAX_ATTACHMENT_AUDIO_BYTES,
  MAX_ATTACHMENT_AUDIO_PER_MESSAGE,
  MAX_ATTACHMENT_BINARY_BYTES_PER_MESSAGE,
  MAX_ATTACHMENT_IMAGE_BYTES,
  MAX_ATTACHMENT_IMAGES_PER_MESSAGE,
  MAX_ATTACHMENT_IMAGE_BYTES_PER_MESSAGE,
  MAX_ATTACHMENT_PDF_BYTES,
  MAX_ATTACHMENT_PDFS_PER_MESSAGE,
  MAX_ATTACHMENT_TEXT_BYTES,
  MAX_ATTACHMENT_VIDEO_BYTES,
  MAX_ATTACHMENT_VIDEO_PER_MESSAGE,
} from '../../shared/memory-policy'
import type { ChatAttachmentKind } from '../../shared/chat'

export interface BudgetedAttachment {
  id: string
  kind: ChatAttachmentKind
  bytes?: Uint8Array
  byteSize?: number
  previewUrl?: string
}

export interface DraftAttachmentBudgetResult<T extends BudgetedAttachment> {
  kept: T[]

  rejected: T[]
}

function bytesOf(attachment: BudgetedAttachment): number {
  return attachment.byteSize ?? attachment.bytes?.byteLength ?? 0
}

/** Images and PDFs share the 20 MiB subtotal; all binary attachments share the 32 MiB aggregate cap. */
const isImageOrPdf = (attachment: BudgetedAttachment): boolean =>
  attachment.kind === 'image' || attachment.kind === 'pdf'
const isBinary = (attachment: BudgetedAttachment): boolean =>
  attachment.kind === 'image' ||
  attachment.kind === 'pdf' ||
  attachment.kind === 'audio' ||
  attachment.kind === 'video'

export function boundDraftAttachments<T extends BudgetedAttachment>(
  current: readonly T[],
  incoming: readonly T[]
): DraftAttachmentBudgetResult<T> {
  const kept: T[] = [...current]
  const rejected: T[] = []
  let imagePdfBytes = kept.reduce((sum, attachment) => sum + (isImageOrPdf(attachment) ? bytesOf(attachment) : 0), 0)
  let totalBinaryBytes = kept.reduce((sum, attachment) => sum + (isBinary(attachment) ? bytesOf(attachment) : 0), 0)
  for (const item of incoming) {
    if (isBinary(item)) {
      const bytes = bytesOf(item)
      const [maxBytes, maxCount] =
        item.kind === 'image'
          ? [MAX_ATTACHMENT_IMAGE_BYTES, MAX_ATTACHMENT_IMAGES_PER_MESSAGE]
          : item.kind === 'pdf'
            ? [MAX_ATTACHMENT_PDF_BYTES, MAX_ATTACHMENT_PDFS_PER_MESSAGE]
            : item.kind === 'audio'
              ? [MAX_ATTACHMENT_AUDIO_BYTES, MAX_ATTACHMENT_AUDIO_PER_MESSAGE]
              : [MAX_ATTACHMENT_VIDEO_BYTES, MAX_ATTACHMENT_VIDEO_PER_MESSAGE]
      if (bytes > maxBytes) {
        rejected.push(item)
        continue
      }
      if (kept.filter((k) => k.kind === item.kind).length >= maxCount) {
        rejected.push(item)
        continue
      }
      if (isImageOrPdf(item) && imagePdfBytes + bytes > MAX_ATTACHMENT_IMAGE_BYTES_PER_MESSAGE) {
        rejected.push(item)
        continue
      }
      if (totalBinaryBytes + bytes > MAX_ATTACHMENT_BINARY_BYTES_PER_MESSAGE) {
        rejected.push(item)
        continue
      }
      if (isImageOrPdf(item)) imagePdfBytes += bytes
      totalBinaryBytes += bytes
      kept.push(item)
    } else {
      if (bytesOf(item) > MAX_ATTACHMENT_TEXT_BYTES) {
        rejected.push(item)
        continue
      }
      kept.push(item)
    }
  }
  return { kept, rejected }
}
