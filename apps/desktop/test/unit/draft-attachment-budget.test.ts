import { describe, expect, it } from 'vitest'
import { boundDraftAttachments, type BudgetedAttachment } from '../../src/renderer/lib/draft-attachment-budget'
import {
  MAX_ATTACHMENT_AUDIO_BYTES,
  MAX_ATTACHMENT_AUDIO_PER_MESSAGE,
  MAX_ATTACHMENT_BINARY_BYTES_PER_MESSAGE,
  MAX_ATTACHMENT_IMAGE_BYTES,
  MAX_ATTACHMENT_IMAGES_PER_MESSAGE,
  MAX_ATTACHMENT_IMAGE_BYTES_PER_MESSAGE,
  MAX_ATTACHMENT_TEXT_BYTES,
  MAX_ATTACHMENT_PDF_BYTES,
  MAX_ATTACHMENT_PDFS_PER_MESSAGE,
  MAX_ATTACHMENT_VIDEO_BYTES,
  MAX_ATTACHMENT_VIDEO_PER_MESSAGE,
} from '../../src/shared/memory-policy'

/**
 * Draft image count and bytes accumulate across successive addFiles batches (memory review round 8).
 * A new selection cannot reset the budget, and text does not consume the image quota.
 */

const MiB = 1024 * 1024

const image = (id: string, bytes: number, previewUrl?: string): BudgetedAttachment => ({
  id,
  kind: 'image',
  byteSize: bytes,
  ...(previewUrl ? { previewUrl } : {}),
})
const text = (id: string, bytes: number): BudgetedAttachment => ({ id, kind: 'text', byteSize: bytes })
const pdf = (id: string, bytes: number): BudgetedAttachment => ({ id, kind: 'pdf', byteSize: bytes })

const imageBytesOf = (kept: readonly BudgetedAttachment[]): number =>
  kept.reduce((sum, a) => sum + (a.kind === 'image' ? (a.byteSize ?? 0) : 0), 0)

describe('boundDraftAttachments preserves the budget across batches', () => {
  it('rejects a whole second batch that exceeds the aggregate byte budget', () => {
    // First selection: five 4 MiB images exactly fill the 20 MiB limit.
    const batch1 = Array.from({ length: 5 }, (_, i) => image(`a${i}`, 4 * MiB))
    const first = boundDraftAttachments([], batch1)
    expect(first.kept).toHaveLength(5)
    expect(first.rejected).toHaveLength(0)

    // Second selection: two 4 MiB images must both be rejected against the accumulated budget.
    const batch2 = Array.from({ length: 2 }, (_, i) => image(`b${i}`, 4 * MiB))
    const second = boundDraftAttachments(first.kept, batch2)

    expect(second.kept).toHaveLength(5)
    expect(second.rejected.map((a) => a.id)).toEqual(['b0', 'b1'])
    expect(imageBytesOf(second.kept)).toBeLessThanOrEqual(MAX_ATTACHMENT_IMAGE_BYTES_PER_MESSAGE)
  })

  it('counts images across the draft and incoming batch up to the limit', () => {
    const batch1 = Array.from({ length: MAX_ATTACHMENT_IMAGES_PER_MESSAGE - 2 }, (_, i) => image(`a${i}`, MiB))
    const batch2 = Array.from({ length: 4 }, (_, i) => image(`b${i}`, MiB))

    const result = boundDraftAttachments(boundDraftAttachments([], batch1).kept, batch2)

    expect(result.kept.filter((a) => a.kind === 'image')).toHaveLength(MAX_ATTACHMENT_IMAGES_PER_MESSAGE)
    expect(result.rejected.map((a) => a.id)).toEqual(['b2', 'b3']) // Two fit up to the limit and two are rejected.
  })

  it('text does not consume the image count or byte budget', () => {
    const draft = Array.from({ length: 4 }, (_, i) => text(`t${i}`, 1024))
    const images = Array.from({ length: MAX_ATTACHMENT_IMAGES_PER_MESSAGE }, (_, i) => image(`i${i}`, MiB))

    const result = boundDraftAttachments(draft, images)

    // All eight images fit despite four existing text files; text cannot consume image slots.
    expect(result.kept).toHaveLength(4 + MAX_ATTACHMENT_IMAGES_PER_MESSAGE)
    expect(result.rejected).toHaveLength(0)
    expect(result.kept.filter((a) => a.kind === 'image')).toHaveLength(MAX_ATTACHMENT_IMAGES_PER_MESSAGE)
  })

  it('never drops the existing draft for a new batch', () => {
    const draft = Array.from({ length: 8 }, (_, i) => image(`d${i}`, 2.5 * MiB)) // 20 MiB
    const incoming = [image('x', MiB)]

    const result = boundDraftAttachments(draft, incoming)

    expect(result.kept).toHaveLength(8)
    expect(result.rejected.map((a) => a.id)).toEqual(['x'])
  })
})

describe('boundDraftAttachments per-file limits', () => {
  it('rejects images above 5 MiB before reading later batch entries', () => {
    const result = boundDraftAttachments([], [image('big', MAX_ATTACHMENT_IMAGE_BYTES + 1), image('ok', 1024)])

    expect(result.rejected.map((a) => a.id)).toEqual(['big'])
    expect(result.kept.map((a) => a.id)).toEqual(['ok'])
  })

  it('rejects text above 256 KiB', () => {
    const result = boundDraftAttachments([], [text('big', MAX_ATTACHMENT_TEXT_BYTES + 1), text('ok', 1024)])

    expect(result.rejected.map((a) => a.id)).toEqual(['big'])
    expect(result.kept.map((a) => a.id)).toEqual(['ok'])
  })
})

describe('boundDraftAttachments rejected previews', () => {
  it('returns previewUrl with rejected items so the caller can revoke blobs', () => {
    const draft = Array.from({ length: 8 }, (_, i) => image(`d${i}`, 2.5 * MiB, `blob:draft${i}`))
    const incoming = [image('x', MiB, 'blob:x')]

    const result = boundDraftAttachments(draft, incoming)

    expect(result.rejected[0]?.previewUrl).toBe('blob:x')
    // Existing drafts retain their previews without changes from the new batch.
    expect(result.kept.every((a) => a.previewUrl?.startsWith('blob:draft'))).toBe(true)
  })
})

describe('boundDraftAttachments PDFs', () => {
  it('keeps at most four PDFs per message', () => {
    const result = boundDraftAttachments(
      [],
      Array.from({ length: 5 }, (_, i) => pdf(`p${i}`, MiB))
    )

    expect(result.kept).toHaveLength(MAX_ATTACHMENT_PDFS_PER_MESSAGE)
    expect(result.rejected.map((a) => a.id)).toEqual(['p4'])
  })

  it('rejects PDFs above 10 MiB', () => {
    const result = boundDraftAttachments([], [pdf('big', MAX_ATTACHMENT_PDF_BYTES + 1), pdf('ok', MiB)])

    expect(result.rejected.map((a) => a.id)).toEqual(['big'])
    expect(result.kept.map((a) => a.id)).toEqual(['ok'])
  })

  it('shares the aggregate byte budget with images', () => {
    const draft = Array.from({ length: 4 }, (_, i) => image(`i${i}`, 4 * MiB)) // 16 MiB
    const result = boundDraftAttachments(draft, [pdf('p', 5 * MiB)])

    expect(result.rejected.map((a) => a.id)).toEqual(['p'])
  })

  it('does not consume the image count', () => {
    const draft = [pdf('p0', MiB), pdf('p1', MiB)]
    const images = Array.from({ length: MAX_ATTACHMENT_IMAGES_PER_MESSAGE }, (_, i) => image(`i${i}`, MiB))

    const result = boundDraftAttachments(draft, images)

    expect(result.rejected).toHaveLength(0)
    expect(result.kept.filter((a) => a.kind === 'image')).toHaveLength(MAX_ATTACHMENT_IMAGES_PER_MESSAGE)
  })
})

describe('boundDraftAttachments audio and video', () => {
  const audio = (id: string, bytes: number): BudgetedAttachment => ({ id, kind: 'audio', byteSize: bytes })
  const video = (id: string, bytes: number): BudgetedAttachment => ({ id, kind: 'video', byteSize: bytes })

  it('keeps at most 4 audio files and 2 video files per message', () => {
    const audioRes = boundDraftAttachments(
      [],
      Array.from({ length: 5 }, (_, i) => audio(`a${i}`, MiB))
    )
    expect(audioRes.kept).toHaveLength(MAX_ATTACHMENT_AUDIO_PER_MESSAGE)
    expect(audioRes.rejected.map((a) => a.id)).toEqual(['a4'])

    const videoRes = boundDraftAttachments(
      [],
      Array.from({ length: 3 }, (_, i) => video(`v${i}`, MiB))
    )
    expect(videoRes.kept).toHaveLength(MAX_ATTACHMENT_VIDEO_PER_MESSAGE)
    expect(videoRes.rejected.map((v) => v.id)).toEqual(['v2'])
  })

  it('rejects audio or video files above 20 MiB', () => {
    const res = boundDraftAttachments(
      [],
      [
        audio('big-a', MAX_ATTACHMENT_AUDIO_BYTES + 1),
        video('big-v', MAX_ATTACHMENT_VIDEO_BYTES + 1),
        audio('ok-a', 2 * MiB),
        video('ok-v', 2 * MiB),
      ]
    )
    expect(res.rejected.map((x) => x.id)).toEqual(['big-a', 'big-v'])
    expect(res.kept.map((x) => x.id)).toEqual(['ok-a', 'ok-v'])
  })

  it('enforces the 32 MiB aggregate binary cap while preserving the 20 MiB image+PDF subtotal', () => {
    // 20 MiB video + 12 MiB audio = 32 MiB exact -> both kept
    const ok = boundDraftAttachments([video('v1', 20 * MiB)], [audio('a1', 12 * MiB)])
    expect(ok.kept.map((x) => x.id)).toEqual(['v1', 'a1'])
    expect(ok.rejected).toHaveLength(0)

    // 20 MiB video + 15 MiB video = 35 MiB > 32 MiB -> second rejected
    const overTotal = boundDraftAttachments([video('v1', 20 * MiB)], [video('v2', 15 * MiB)])
    expect(overTotal.kept.map((x) => x.id)).toEqual(['v1'])
    expect(overTotal.rejected.map((x) => x.id)).toEqual(['v2'])
    expect(MAX_ATTACHMENT_BINARY_BYTES_PER_MESSAGE).toBe(32 * MiB)

    // Image+PDF subtotal still capped at 20 MiB even when total binary cap is 32 MiB
    const overImagePdf = boundDraftAttachments([pdf('p1', 10 * MiB), pdf('p2', 8 * MiB)], [image('i1', 3 * MiB)])
    expect(overImagePdf.rejected.map((x) => x.id)).toEqual(['i1'])
  })
})
