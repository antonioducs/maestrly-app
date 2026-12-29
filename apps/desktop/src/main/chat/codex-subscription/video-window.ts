import { z } from 'zod'
import { MAX_ATTACHMENT_AUDIO_BYTES } from '../../../shared/memory-policy'
import { sniffImageFormat } from '../image-magic'
import { CODEX_AUDIO_MEDIA_TYPES, sniffAudioFormat } from '../media-magic'
import type { CodexToolContentItem } from '../tool-output'
import { redactCodexSecrets } from './app-server-contract'
import type { CodexRequestOptions } from './client'

export const CODEX_VIDEO_VIEW_SERVER = 'codex_apps'
export const CODEX_VIDEO_VIEW_TOOL = 'video_understanding.video_view'
export const CODEX_VIDEO_VIEW_TIMEOUT_MS = 60_000

export const CODEX_VIDEO_MAX_FRAMES_PER_CALL = 12
export const CODEX_VIDEO_MAX_WINDOW_SECONDS = 30
export const CODEX_VIDEO_MAX_TIMESTAMP_SECONDS = 86_400

/**
 * Response bounds. `CodexAppServerClient` reads newline-delimited JSON via `readline` with no fixed frame cap,
 * and `host-mcp.ts` only caps incoming requests (`MAX_BODY_BYTES = 4 MiB`), so this module bounds decoded image,
 * audio, and aggregate payloads well within `MAX_EPHEMERAL_IMAGE_BYTES` (16 MiB), `MAX_ATTACHMENT_AUDIO_BYTES`
 * (20 MiB), `MAX_ATTACHMENT_BINARY_BYTES_PER_MESSAGE` (32 MiB), and `REMOTE_BRIDGE_LIMITS.maxFrameBytes` (64 MiB).
 */
export const CODEX_VIDEO_MAX_IMAGE_BYTES = 8 * 1024 * 1024
export const CODEX_VIDEO_MAX_AUDIO_BYTES = MAX_ATTACHMENT_AUDIO_BYTES
export const CODEX_VIDEO_MAX_TOTAL_MEDIA_BYTES = 24 * 1024 * 1024
export const CODEX_VIDEO_MAX_AUDIO_ITEMS = 4
export const CODEX_VIDEO_MAX_RESPONSE_ITEMS = 64
export const CODEX_VIDEO_MAX_TEXT_ITEM_CHARS = 4_000
export const CODEX_VIDEO_MAX_TOTAL_TEXT_CHARS = 16_000

const MAX_THREAD_ID_CHARS = 256
const MAX_SOURCE_REF_CHARS = 2_048
const MAX_ERROR_DETAIL_CHARS = 240
const FLOAT_EPSILON = 1e-9
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/

const ALLOWED_IMAGE_MIMES: ReadonlySet<string> = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])

// The model selects a time range. Only the host can supply the thread and uploaded file reference.
export const codexVideoWindowSchema = z
  .strictObject({
    start: z.number().min(0).max(CODEX_VIDEO_MAX_TIMESTAMP_SECONDS).optional().describe('Start in seconds, inclusive.'),
    end: z.number().positive().max(CODEX_VIDEO_MAX_TIMESTAMP_SECONDS).optional().describe('End in seconds, exclusive.'),
    fps: z
      .number()
      .min(0.01)
      .max(60)
      .optional()
      .describe('Frame samples per second. Use higher values to inspect a short interval.'),
    resolution: z.number().int().min(64).max(720).optional().describe('Short side in pixels. Default 360.'),
    modalities: z
      .array(z.enum(['frames', 'audio']))
      .min(1)
      .max(2)
      .optional()
      .describe('Default is both frames and audio.'),
  })
  .refine((v) => v.end === undefined || v.end > (v.start ?? 0), 'End must be greater than start.')
  .refine((v) => !v.modalities || new Set(v.modalities).size === v.modalities.length, 'Duplicate modalities.')
  .describe('Inspect up to 30 seconds and 12 frames per call.')
  .optional()

type CodexVideoWindow = NonNullable<z.infer<typeof codexVideoWindowSchema>>

export interface CodexVideoWindowClient {
  request(method: string, params?: unknown, options?: CodexRequestOptions): Promise<unknown>
}

export interface ViewCodexVideoWindowArgs {
  client: CodexVideoWindowClient
  threadId: string
  sourceRef: string
  duration: number
  window?: unknown
  signal: AbortSignal
}

type PlannedWindow = ReturnType<typeof planWindow>

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

function roundDownToMs(value: number): number {
  return Math.floor(value * 1000 + FLOAT_EPSILON) / 1000
}

function formatNumber(value: number) {
  return String(Number(value.toFixed(6)))
}

function formatSeconds(value: number) {
  return formatNumber(value) + 's'
}

function scrubSourceRef(text: string, sourceRef: string): string {
  const fileId = sourceRef.replace(/^sediment:\/\//, '')
  return redactCodexSecrets(
    text
      .replaceAll(sourceRef, '[redacted]')
      .replaceAll(encodeURIComponent(sourceRef), '[redacted]')
      .replaceAll(fileId, '[redacted]')
  )
}

function sanitizeErrorDetail(detail: string, sourceRef: string): string {
  // Keep a large enough prefix that an occurrence of sourceRef starting before MAX_ERROR_DETAIL_CHARS
  // is never truncated mid-token before redaction.
  const maxRawScan = Math.max(16_384, MAX_ERROR_DETAIL_CHARS + sourceRef.length * 4)
  return scrubSourceRef(detail.slice(0, maxRawScan), sourceRef)
    .replace(/[\x00-\x1f\x7f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_ERROR_DETAIL_CHARS)
}

function abortError(): Error {
  const error = new Error('Codex video_view request was aborted.')
  error.name = 'AbortError'
  return error
}

function isAbortLikeError(error: unknown, signal: AbortSignal): boolean {
  if (signal.aborted) return true
  return error instanceof Error && error.name === 'AbortError'
}

function isTimeoutLikeError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  return error.name === 'CodexAppServerTimeoutError' || error.name === 'TimeoutError'
}

function baseMime(mimeType: string): string {
  return mimeType.split(';')[0]?.trim().toLowerCase() ?? ''
}

function normalizeImageMime(mimeType: string): string | null {
  const base = baseMime(mimeType)
  const normalized = base === 'image/jpg' ? 'image/jpeg' : base
  return ALLOWED_IMAGE_MIMES.has(normalized) ? normalized : null
}

function normalizeAudioMime(mimeType: string): string | null {
  const base = baseMime(mimeType)
  const normalized =
    base === 'audio/x-wav' || base === 'audio/wave'
      ? 'audio/wav'
      : base === 'audio/mp3'
        ? 'audio/mpeg'
        : base === 'audio/m4a' || base === 'audio/x-m4a'
          ? 'audio/mp4'
          : base
  return CODEX_AUDIO_MEDIA_TYPES.has(normalized) ? normalized : null
}

function decodeBoundedBase64(raw: unknown, limit: number, label: string) {
  const invalid = `Codex video_view returned invalid ${label} data.`
  const oversized = `Codex video_view ${label} payload exceeded the size limit.`
  if (typeof raw !== 'string' || !raw) throw new Error(invalid)
  if (raw.length > Math.ceil(limit / 3) * 4 * 1.1 + 64) throw new Error(oversized)
  const compact = raw.replace(/[\r\n\t ]+/g, '')
  const bytes = Buffer.from(compact, 'base64')
  if (bytes.length > limit) throw new Error(oversized)
  // Buffer.from tolerates non-alphabet characters and excess padding. Require an exact round trip.
  const canonicalBase64 = bytes.toString('base64')
  if (!bytes.length || (canonicalBase64 !== compact && canonicalBase64.replace(/=+$/, '') !== compact))
    throw new Error(invalid)
  return { bytes, canonicalBase64 }
}

function validateHostArgs(args: ViewCodexVideoWindowArgs): void {
  if (
    typeof args.threadId !== 'string' ||
    args.threadId.trim().length === 0 ||
    args.threadId.length > MAX_THREAD_ID_CHARS ||
    CONTROL_CHAR_RE.test(args.threadId)
  ) {
    throw new Error('Invalid Codex thread identifier.')
  }
  if (
    typeof args.sourceRef !== 'string' ||
    args.sourceRef.trim().length === 0 ||
    args.sourceRef.length > MAX_SOURCE_REF_CHARS ||
    CONTROL_CHAR_RE.test(args.sourceRef)
  ) {
    throw new Error('Invalid video source reference.')
  }
  if (
    typeof args.duration !== 'number' ||
    !Number.isFinite(args.duration) ||
    args.duration <= 0 ||
    args.duration > CODEX_VIDEO_MAX_TIMESTAMP_SECONDS
  ) {
    throw new Error('Invalid video duration.')
  }
}

function planWindow(raw: unknown, duration: number) {
  const parsed = codexVideoWindowSchema.safeParse(raw)
  if (!parsed.success) throw new Error('Invalid video window.')
  const input = parsed.data ?? {}
  const { start = 0, resolution = 360, modalities = ['frames', 'audio'] } = input
  if (start >= duration) throw new Error('Start is at or past video duration.')
  const wantsFrames = modalities.includes('frames')
  const wantsAudio = modalities.includes('audio')
  const requestedEnd = Math.min(input.end ?? duration, duration)
  const limit = Math.min(
    CODEX_VIDEO_MAX_WINDOW_SECONDS,
    wantsFrames && input.fps ? CODEX_VIDEO_MAX_FRAMES_PER_CALL / input.fps : Infinity
  )
  const capped = requestedEnd - start > limit + FLOAT_EPSILON
  const end = capped ? roundDownToMs(start + limit) : requestedEnd
  const fps = input.fps ?? Math.min(1, roundDownToMs(CODEX_VIDEO_MAX_FRAMES_PER_CALL / (end - start)))
  return { input, start, end, resolution, modalities, fps, wantsFrames, wantsAudio, capped, limit }
}

function formatWindowHeader(plan: PlannedWindow, duration: number, imageCount: number, audioCount: number): string {
  const settings: string[] = []
  if (plan.wantsFrames) {
    settings.push(`fps: ${formatNumber(plan.fps)}`, `resolution: ${plan.resolution}px`)
  }
  settings.push(`modalities: ${plan.modalities.join(', ')}`)

  const counts: string[] = []
  if (imageCount > 0) counts.push(`${imageCount} ${imageCount === 1 ? 'frame' : 'frames'}`)
  if (audioCount > 0) counts.push(`${audioCount} ${audioCount === 1 ? 'audio clip' : 'audio clips'}`)
  else if (plan.wantsAudio) counts.push('no audio track returned')

  return `Video window ${formatSeconds(plan.start)}-${formatSeconds(plan.end)} of ${formatSeconds(duration)} (${settings.join(', ')}; ${counts.join(', ')}).`
}

function formatTruncationNotice(plan: PlannedWindow, duration: number) {
  const { input, end, limit, capped } = plan
  if (end >= duration - FLOAT_EPSILON) return null
  const remaining = formatSeconds(duration - end) + ' remaining'
  const upper = input.end && input.end > end ? Math.min(input.end, duration) : duration
  const next: CodexVideoWindow = {
    start: end,
    end: Math.min(upper, roundDownToMs(end + limit)),
    fps: input.fps,
    resolution: input.resolution,
    modalities: input.modalities,
  }
  const span = `${formatSeconds(end)} of ${formatSeconds(duration)} (${remaining}).`
  let notice = capped ? `Video window truncated at ${span}` : `More video remains after ${span}`
  if (capped && input.end !== undefined) {
    const reason =
      limit < CODEX_VIDEO_MAX_WINDOW_SECONDS
        ? `${CODEX_VIDEO_MAX_FRAMES_PER_CALL} frames per call at ${formatNumber(plan.fps)} fps`
        : `${CODEX_VIDEO_MAX_WINDOW_SECONDS}s per call`
    notice = `Video window truncated: requested end ${formatSeconds(input.end)} was capped to ${formatSeconds(end)} (max ${reason}); ${remaining} after ${formatSeconds(end)}.`
  }
  return `${notice} To inspect more, call read_media again with the "video" parameter, e.g. video: ${JSON.stringify(next)}.`
}

function extractMcpErrorText(content: unknown, sourceRef: string): string {
  if (!Array.isArray(content)) return ''
  const maxCollect = Math.max(16_384, MAX_ERROR_DETAIL_CHARS + sourceRef.length * 4)
  const parts: string[] = []
  let collected = 0
  for (const raw of content) {
    if (parts.length >= 4 || collected >= maxCollect) break
    if (!isRecord(raw) || raw.type !== 'text' || typeof raw.text !== 'string') continue
    const slice = raw.text.slice(0, maxCollect - collected)
    parts.push(slice)
    collected += slice.length
  }
  return sanitizeErrorDetail(parts.join(' '), sourceRef)
}

function parseVideoViewResponse(
  rawResponse: unknown,
  plan: PlannedWindow,
  duration: number,
  sourceRef: string
): CodexToolContentItem[] {
  if (!isRecord(rawResponse)) {
    throw new Error('Codex video_view returned an invalid response.')
  }
  if (rawResponse.isError !== undefined && rawResponse.isError !== null && typeof rawResponse.isError !== 'boolean') {
    throw new Error('Codex video_view returned an invalid error flag.')
  }
  if (rawResponse.isError === true) {
    const detail = extractMcpErrorText(rawResponse.content, sourceRef)
    throw new Error(detail ? `Codex video_view returned an error: ${detail}` : 'Codex video_view returned an error.')
  }
  if (!Array.isArray(rawResponse.content)) {
    throw new Error('Codex video_view response is missing content items.')
  }
  if (rawResponse.content.length === 0) {
    throw new Error('Codex video_view returned no media.')
  }
  if (rawResponse.content.length > CODEX_VIDEO_MAX_RESPONSE_ITEMS) {
    throw new Error(`Codex video_view response exceeded ${CODEX_VIDEO_MAX_RESPONSE_ITEMS} content items.`)
  }

  const bodyItems: CodexToolContentItem[] = []
  let imageCount = 0
  let audioCount = 0
  let totalTextChars = 0
  let totalMediaBytes = 0

  for (const rawItem of rawResponse.content) {
    if (!isRecord(rawItem) || typeof rawItem.type !== 'string') {
      throw new Error('Codex video_view returned an invalid content item.')
    }

    if (rawItem.type === 'text') {
      if (typeof rawItem.text !== 'string') {
        throw new Error('Codex video_view returned an invalid text item.')
      }
      if (rawItem.text.length > CODEX_VIDEO_MAX_TEXT_ITEM_CHARS) {
        throw new Error('Codex video_view text item exceeded the size limit.')
      }
      totalTextChars += rawItem.text.length
      if (totalTextChars > CODEX_VIDEO_MAX_TOTAL_TEXT_CHARS) {
        throw new Error('Codex video_view text output exceeded the size limit.')
      }
      const cleaned = scrubSourceRef(rawItem.text, sourceRef)
      if (cleaned.trim().length > 0) {
        bodyItems.push({ type: 'inputText', text: cleaned })
      }
      continue
    }

    if (rawItem.type !== 'image' && rawItem.type !== 'audio')
      throw new Error('Codex video_view returned an unsupported content item type.')
    const kind = rawItem.type
    const image = kind === 'image'
    if (!(image ? plan.wantsFrames : plan.wantsAudio)) throw new Error('Unexpected ' + kind + ' content.')
    if (image && ++imageCount > CODEX_VIDEO_MAX_FRAMES_PER_CALL)
      throw new Error('Codex video_view exceeded the 12-frame limit.')
    if (!image && ++audioCount > CODEX_VIDEO_MAX_AUDIO_ITEMS)
      throw new Error('Codex video_view exceeded the audio-item limit.')
    const mime =
      typeof rawItem.mimeType === 'string' &&
      (image ? normalizeImageMime(rawItem.mimeType) : normalizeAudioMime(rawItem.mimeType))
    if (!mime) throw new Error('Unsupported ' + kind + ' MIME type.')
    const limit = Math.min(
      image ? CODEX_VIDEO_MAX_IMAGE_BYTES : CODEX_VIDEO_MAX_AUDIO_BYTES,
      CODEX_VIDEO_MAX_TOTAL_MEDIA_BYTES - totalMediaBytes
    )
    const { bytes, canonicalBase64 } = decodeBoundedBase64(rawItem.data, limit, kind)
    const detected = image ? sniffImageFormat(bytes) : sniffAudioFormat(bytes, { mediaType: mime })
    if (detected?.mime !== mime) throw new Error('Invalid ' + kind + ' data.')
    totalMediaBytes += bytes.byteLength
    const url = 'data:' + mime + ';base64,' + canonicalBase64
    bodyItems.push(image ? { type: 'inputImage', imageUrl: url } : { type: 'inputAudio', audioUrl: url })
  }

  if (imageCount === 0 && audioCount === 0) throw new Error('Codex video_view returned no media.')
  const result: CodexToolContentItem[] = [
    { type: 'inputText', text: formatWindowHeader(plan, duration, imageCount, audioCount) },
    ...bodyItems,
  ]
  const notice = formatTruncationNotice(plan, duration)
  if (notice) result.push({ type: 'inputText', text: notice })
  return result
}

/**
 * Invokes Codex's native `video_understanding.video_view` MCP tool for a host-selected video reference and returns
 * validated, bounded `CodexToolContentItem[]` entries preserving the original response order.
 */
export async function viewCodexVideoWindow(args: ViewCodexVideoWindowArgs): Promise<CodexToolContentItem[]> {
  if (args.signal.aborted) throw abortError()
  validateHostArgs(args)
  const plan = planWindow(args.window, args.duration)

  let rawResponse: unknown
  try {
    rawResponse = await args.client.request(
      'mcpServer/tool/call',
      {
        threadId: args.threadId,
        server: CODEX_VIDEO_VIEW_SERVER,
        tool: CODEX_VIDEO_VIEW_TOOL,
        arguments: {
          source_ref: args.sourceRef,
          start: plan.start,
          end: plan.end,
          fps: plan.fps,
          resolution: plan.resolution,
          modalities: plan.modalities,
        },
      },
      { signal: args.signal, timeoutMs: CODEX_VIDEO_VIEW_TIMEOUT_MS }
    )
  } catch (error) {
    if (isAbortLikeError(error, args.signal)) throw abortError()
    if (isTimeoutLikeError(error)) throw new Error('Codex video_view request timed out.')
    const rawMessage = error instanceof Error ? error.message : typeof error === 'string' ? error : ''
    const detail = sanitizeErrorDetail(rawMessage, args.sourceRef)
    throw new Error(detail ? `Codex video_view request failed: ${detail}` : 'Codex video_view request failed.')
  }

  if (args.signal.aborted) throw abortError()
  return parseVideoViewResponse(rawResponse, plan, args.duration, args.sourceRef)
}
