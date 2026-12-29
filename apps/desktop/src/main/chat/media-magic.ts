/**
 * Audio and video container formats Maestrly accepts, recognized by their container magic bytes
 * (never by a file name or declared MIME alone). `image-magic.ts` stays strictly image-only so image
 * readers and preview IPCs can never serve audio, video, or PDF artifacts.
 */

export interface SniffedAudioFormat {
  readonly kind: 'audio'
  readonly mime: string
  readonly ext: string
}

export interface SniffedVideoFormat {
  readonly kind: 'video'
  readonly mime: string
  readonly ext: string
}

export type SniffedMediaFormat = SniffedAudioFormat | SniffedVideoFormat

export interface MediaSniffHint {
  readonly mediaType?: string
  readonly name?: string
}

export const AUDIO_ARTIFACT_EXTS = ['wav', 'mp3', 'm4a', 'ogg', 'weba', 'flac'] as const
export const VIDEO_ARTIFACT_EXTS = ['mp4', 'mov', 'webm', 'mkv', 'avi'] as const

export const CODEX_VIDEO_MEDIA_TYPES: ReadonlySet<string> = new Set(['video/mp4', 'video/webm'])

/** Audio MIME types accepted natively by Codex app-server (`codex-rs/protocol/src/local_media.rs`). */
export const CODEX_AUDIO_MEDIA_TYPES: ReadonlySet<string> = new Set([
  'audio/wav',
  'audio/mpeg',
  'audio/mp4',
  'audio/webm',
  'audio/ogg',
])

const MEDIA_EXTENSION_RE = /\.(png|jpe?g|webp|gif|wav|mp3|m4a|ogg|weba|flac|mp4|mov|webm|mkv|avi)$/i
const AUDIO_EXT_HINT_RE = /\.(m4a|m4b)$/i
const WEBM_AUDIO_EXT_HINT_RE = /\.weba$/i
const MOV_EXT_HINT_RE = /\.mov$/i

const ISO_AUDIO_BRANDS = new Set(['M4A ', 'M4B '])
const ISO_MOV_BRANDS = new Set(['qt  '])
const ISO_MP4_BRANDS = new Set([
  'isom',
  'iso2',
  'iso3',
  'iso4',
  'iso5',
  'iso6',
  'mp41',
  'mp42',
  'avc1',
  'mp4v',
  'hev1',
  'hvc1',
  'M4V ',
  'dash',
  'msnv',
  'av01',
])

const QUICKTIME_TOP_ATOMS = new Set(['moov', 'mdat', 'wide', 'free'])

function baseMime(mediaType?: string): string {
  return (mediaType ?? '').split(';')[0]?.trim().toLowerCase() ?? ''
}

function hasAudioHint(hint?: MediaSniffHint): boolean {
  const mime = baseMime(hint?.mediaType)
  if (mime.startsWith('audio/')) return true
  const name = hint?.name?.trim() ?? ''
  return AUDIO_EXT_HINT_RE.test(name) || WEBM_AUDIO_EXT_HINT_RE.test(name)
}

function hasQuickTimeHint(hint?: MediaSniffHint): boolean {
  const mime = baseMime(hint?.mediaType)
  if (mime === 'video/quicktime') return true
  const name = hint?.name?.trim() ?? ''
  return MOV_EXT_HINT_RE.test(name)
}

function isMpegAudioFrameSync(buf: Buffer): boolean {
  if (buf.length < 4) return false
  if (buf[0] !== 0xff || (buf[1] & 0xe0) !== 0xe0) return false
  const versionBits = (buf[1] >> 3) & 0x03
  const layerBits = (buf[1] >> 1) & 0x03
  const bitrateIndex = (buf[2] >> 4) & 0x0f
  const sampleRateIndex = (buf[2] >> 2) & 0x03
  return versionBits !== 0x01 && layerBits !== 0x00 && bitrateIndex !== 0x0f && sampleRateIndex !== 0x03
}

function sniffIsoBmff(buf: Buffer, hint?: MediaSniffHint): SniffedMediaFormat | null {
  if (buf.length >= 12 && buf.subarray(4, 8).toString('latin1') === 'ftyp') {
    const brand = buf.subarray(8, 12).toString('latin1')
    if (ISO_AUDIO_BRANDS.has(brand)) return { kind: 'audio', mime: 'audio/mp4', ext: 'm4a' }
    if (ISO_MOV_BRANDS.has(brand)) return { kind: 'video', mime: 'video/quicktime', ext: 'mov' }
    if (ISO_MP4_BRANDS.has(brand)) {
      if (hasAudioHint(hint)) return { kind: 'audio', mime: 'audio/mp4', ext: 'm4a' }
      return { kind: 'video', mime: 'video/mp4', ext: 'mp4' }
    }
    return null
  }
  if (buf.length >= 8 && hasQuickTimeHint(hint)) {
    const atomSize = buf.readUInt32BE(0)
    const atomType = buf.subarray(4, 8).toString('latin1')
    if (atomSize >= 8 && QUICKTIME_TOP_ATOMS.has(atomType)) {
      return { kind: 'video', mime: 'video/quicktime', ext: 'mov' }
    }
  }
  return null
}

function sniffEbml(buf: Buffer, hint?: MediaSniffHint): SniffedMediaFormat | null {
  if (buf.length < 12) return null
  if (buf[0] !== 0x1a || buf[1] !== 0x45 || buf[2] !== 0xdf || buf[3] !== 0xa3) return null
  const header = buf.subarray(0, Math.min(buf.length, 64)).toString('latin1')
  if (header.includes('matroska')) return { kind: 'video', mime: 'video/x-matroska', ext: 'mkv' }
  if (header.includes('webm')) {
    const mime = baseMime(hint?.mediaType)
    if (mime === 'audio/webm' || WEBM_AUDIO_EXT_HINT_RE.test(hint?.name?.trim() ?? '')) {
      return { kind: 'audio', mime: 'audio/webm', ext: 'weba' }
    }
    return { kind: 'video', mime: 'video/webm', ext: 'webm' }
  }
  return null
}

function sniffRiff(buf: Buffer): SniffedMediaFormat | null {
  if (buf.length < 12 || buf.subarray(0, 4).toString('latin1') !== 'RIFF') return null
  const fourcc = buf.subarray(8, 12).toString('latin1')
  if (fourcc === 'WAVE') return { kind: 'audio', mime: 'audio/wav', ext: 'wav' }
  if (fourcc === 'AVI ') return { kind: 'video', mime: 'video/x-msvideo', ext: 'avi' }
  return null
}

/** Sniffs supported audio or video container formats by magic bytes. */
export function sniffMediaFormat(buffer: Buffer, hint?: MediaSniffHint): SniffedMediaFormat | null {
  if (buffer.length < 4) return null

  const riff = sniffRiff(buffer)
  if (riff) return riff

  if (buffer.subarray(0, 4).toString('latin1') === 'OggS') {
    return { kind: 'audio', mime: 'audio/ogg', ext: 'ogg' }
  }
  if (buffer.subarray(0, 4).toString('latin1') === 'fLaC') {
    return { kind: 'audio', mime: 'audio/flac', ext: 'flac' }
  }
  if (buffer.subarray(0, 3).toString('latin1') === 'ID3' || isMpegAudioFrameSync(buffer)) {
    return { kind: 'audio', mime: 'audio/mpeg', ext: 'mp3' }
  }

  const iso = sniffIsoBmff(buffer, hint)
  if (iso) return iso

  return sniffEbml(buffer, hint)
}

export function sniffAudioFormat(
  buffer: Buffer,
  hint?: MediaSniffHint
): { kind: 'audio'; mime: string; ext: string } | null {
  const detected = sniffMediaFormat(buffer, {
    ...hint,
    ...(hint?.mediaType ? {} : { mediaType: 'audio/*' }),
  })
  if (detected?.kind === 'audio') return detected
  return null
}

export function sniffVideoFormat(
  buffer: Buffer,
  hint?: MediaSniffHint
): { kind: 'video'; mime: string; ext: string } | null {
  const detected = sniffMediaFormat(buffer, hint)
  if (detected?.kind === 'video') return detected
  return null
}

/** True for image, audio, and video file extensions handled by `read_media`. */
export function isMediaExtension(filePath: string): boolean {
  return MEDIA_EXTENSION_RE.test(filePath)
}
