import {
  FLEET_AUDIO_MEDIA_TYPES,
  FLEET_IMAGE_LIMITS,
  FLEET_FILE_LIMITS,
  FLEET_IMAGE_MEDIA_TYPES,
  FLEET_MEDIA_LIMITS,
  FLEET_VIDEO_MEDIA_TYPES,
  type FleetAudioMediaType,
  type FleetCompactionConfig,
  type FleetImageMediaType,
  type FleetUsage,
  type FleetVideoMediaType,
} from '@maestrly/bot-fleet-protocol'

/** Unsent text per bot; module scope so it survives leaving the bot's chat and coming back. */
const botDrafts = new Map<string, string>()

export function readBotDraft(botId: string): string {
  return botDrafts.get(botId) ?? ''
}

export function writeBotDraft(botId: string, text: string): void {
  if (text) botDrafts.set(botId, text)
  else botDrafts.delete(botId)
}

export type ComposerFile = Pick<File, 'name' | 'size' | 'type'>
export type FleetAttachmentKind = 'image' | 'pdf' | 'text' | 'audio' | 'video'
export type FleetAttachmentMediaType =
  | FleetImageMediaType
  | FleetAudioMediaType
  | FleetVideoMediaType
  | 'application/pdf'
  | 'text/plain'
export type AttachmentError = 'type' | 'size' | 'count' | 'total' | 'pdfCount' | 'audioCount' | 'videoCount'
const textExtensions =
  /\.(txt|md|markdown|json|jsonl|ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|css|html|htm|xml|csv|yml|yaml|toml|sh|bash|sql|c|h|cpp|hpp|rb|php|swift|kt|log|ini|conf)$/i
const textMediaTypes = new Set([
  'application/json',
  'application/xml',
  'application/javascript',
  'application/x-sh',
  'application/yaml',
  'application/toml',
])
const audioMimeAliases: Record<string, FleetAudioMediaType> = {
  'audio/wav': 'audio/wav',
  'audio/x-wav': 'audio/wav',
  'audio/wave': 'audio/wav',
  'audio/mpeg': 'audio/mpeg',
  'audio/mp3': 'audio/mpeg',
  'audio/mp4': 'audio/mp4',
  'audio/x-m4a': 'audio/mp4',
  'audio/m4a': 'audio/mp4',
  'audio/ogg': 'audio/ogg',
  'application/ogg': 'audio/ogg',
  'audio/webm': 'audio/webm',
  'audio/flac': 'audio/flac',
  'audio/x-flac': 'audio/flac',
}
const videoMimeAliases: Record<string, FleetVideoMediaType> = {
  'video/mp4': 'video/mp4',
  'video/x-m4v': 'video/mp4',
  'video/webm': 'video/webm',
  'video/quicktime': 'video/quicktime',
  'video/x-matroska': 'video/x-matroska',
  'video/x-msvideo': 'video/x-msvideo',
  'video/avi': 'video/x-msvideo',
}
const audioExtToMime: Record<string, FleetAudioMediaType> = {
  wav: 'audio/wav',
  mp3: 'audio/mpeg',
  m4a: 'audio/mp4',
  ogg: 'audio/ogg',
  weba: 'audio/webm',
  flac: 'audio/flac',
}
const videoExtToMime: Record<string, FleetVideoMediaType> = {
  mp4: 'video/mp4',
  m4v: 'video/mp4',
  webm: 'video/webm',
  mov: 'video/quicktime',
  mkv: 'video/x-matroska',
  avi: 'video/x-msvideo',
}
function fileExtension(name: string): string {
  const dot = name.lastIndexOf('.')
  return dot >= 0 ? name.slice(dot + 1).toLowerCase() : ''
}
function baseMime(type: string): string {
  return type.split(';')[0]?.trim().toLowerCase() ?? ''
}
export function attachmentMediaType(file: ComposerFile): FleetAttachmentMediaType | null {
  const mime = baseMime(file.type)
  if (FLEET_IMAGE_MEDIA_TYPES.includes(mime as FleetImageMediaType)) return mime as FleetImageMediaType
  if (mime === 'application/pdf' || (!mime && /\.pdf$/i.test(file.name))) return 'application/pdf'
  if (FLEET_AUDIO_MEDIA_TYPES.includes(mime as FleetAudioMediaType)) return mime as FleetAudioMediaType
  if (mime in audioMimeAliases) return audioMimeAliases[mime]
  if (FLEET_VIDEO_MEDIA_TYPES.includes(mime as FleetVideoMediaType)) return mime as FleetVideoMediaType
  if (mime in videoMimeAliases) return videoMimeAliases[mime]
  const ext = fileExtension(file.name)
  if (!mime || mime === 'application/octet-stream') {
    if (ext in audioExtToMime) return audioExtToMime[ext]
    if (ext in videoExtToMime) return videoExtToMime[ext]
  }
  if (
    mime.startsWith('text/') ||
    textMediaTypes.has(mime) ||
    ((!mime || mime === 'application/octet-stream') && textExtensions.test(file.name))
  )
    return 'text/plain'
  return null
}
export function attachmentKind(file: ComposerFile): FleetAttachmentKind | null {
  const mediaType = attachmentMediaType(file)
  if (!mediaType) return null
  if (mediaType === 'application/pdf') return 'pdf'
  if (mediaType === 'text/plain') return 'text'
  if (mediaType.startsWith('audio/')) return 'audio'
  if (mediaType.startsWith('video/')) return 'video'
  return 'image'
}
export function validateAttachments(existing: ComposerFile[], incoming: ComposerFile[]): AttachmentError | null {
  if (incoming.some((file) => !attachmentKind(file))) return 'type'
  if (
    incoming.some((file) => {
      const kind = attachmentKind(file)
      return (
        file.size >
          (kind === 'pdf'
            ? FLEET_FILE_LIMITS.pdfMaxBytes
            : kind === 'text'
              ? FLEET_FILE_LIMITS.textMaxBytes
              : kind === 'audio'
                ? FLEET_MEDIA_LIMITS.audioMaxBytes
                : kind === 'video'
                  ? FLEET_MEDIA_LIMITS.videoMaxBytes
                  : FLEET_IMAGE_LIMITS.attachmentMaxBytes) ||
        (file.size === 0 && kind !== 'text')
      )
    })
  )
    return 'size'
  const all = [...existing, ...incoming]
  if (all.length > FLEET_FILE_LIMITS.attachmentsMax) return 'count'
  if (all.filter((file) => attachmentKind(file) === 'pdf').length > FLEET_FILE_LIMITS.pdfsMax) return 'pdfCount'
  if (all.filter((file) => attachmentKind(file) === 'audio').length > FLEET_MEDIA_LIMITS.audioMax) return 'audioCount'
  if (all.filter((file) => attachmentKind(file) === 'video').length > FLEET_MEDIA_LIMITS.videoMax) return 'videoCount'
  const nonMediaBytes = all
    .filter((file) => {
      const kind = attachmentKind(file)
      return kind !== 'audio' && kind !== 'video'
    })
    .reduce((sum, file) => sum + file.size, 0)
  if (nonMediaBytes > FLEET_FILE_LIMITS.attachmentsTotalMaxBytes) return 'total'
  if (all.reduce((sum, file) => sum + file.size, 0) > FLEET_MEDIA_LIMITS.attachmentsTotalMaxBytes) return 'total'
  return null
}

export { selectionPatch } from '@maestrly/bot-fleet-protocol'

export const formatFleetTokens = (n: number) =>
  n >= 1e6 ? `${(n / 1e6).toFixed(n >= 1e7 ? 0 : 1)}M` : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n)
const cost = (n: number) => (n >= 1 ? `$${n.toFixed(2)}` : n >= 0.01 ? `$${n.toFixed(3)}` : `$${n.toFixed(4)}`)
export function formatFleetUsage(usage: FleetUsage): string | null {
  const used = usage.contextUsedTokens
  if (used == null) return usage.costUsd == null ? null : `~${cost(usage.costUsd)}`
  const window = usage.contextWindowTokens
  const context = `~${formatFleetTokens(used)}${window ? `/${formatFleetTokens(window)} ${((used / window) * 100).toFixed(1)}%` : ''}`
  return `${context}${usage.costUsd == null ? '' : ` · ~${cost(usage.costUsd)}`}`
}

/** The owner's cap on the bot's window when it is what bounds it, so the meter can show it as a limit. */
export function fleetUsageLimit(usage: FleetUsage, compaction: FleetCompactionConfig | null): number | null {
  const limit = compaction?.contextLimitTokens ?? null
  return limit !== null && usage.contextWindowTokens === limit ? limit : null
}
