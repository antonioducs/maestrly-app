/** Centralized TTLs and memory-pressure thresholds. Not user-tunable in this delivery. */

export const MEMORY_AUTO_RECLAIM_KEY = 'memory.autoReclaim'

export const CHAT_VIEW_COLD_TTL_MS = 5 * 60_000
export const BROWSER_TAB_COLD_TTL_MS = 10 * 60_000
export const PANEL_COLD_TTL_MS = 10 * 60_000
export const VSCODE_VIEW_COLD_TTL_MS = 15 * 60_000
export const VSCODE_SERVER_IDLE_TTL_MS = 15 * 60_000
export const WORKER_IDLE_TTL_MS = 5 * 60_000
export const IMAGE_OBJECT_URL_IDLE_MS = 30_000
export const TOOL_IMAGE_CACHE_TTL_MS = 24 * 60 * 60_000

export const MAX_SAFE_HOT_CHAT_VIEWS = 4
export const MAX_MOUNTED_CHAT_VIEWS = 8

export const CHAT_HISTORY_PAGE_SIZE = 100
export const CHAT_HISTORY_MAX_MESSAGES = 300
export const CHAT_HISTORY_MAX_BYTES = 4 * 1024 * 1024

export const MAX_ATTACHMENT_IMAGE_BYTES = 5 * 1024 * 1024
export const MAX_ATTACHMENT_IMAGES_PER_MESSAGE = 8
export const MAX_ATTACHMENT_IMAGE_BYTES_PER_MESSAGE = 20 * 1024 * 1024
export const MAX_ATTACHMENT_TEXT_BYTES = 256 * 1024
export const MAX_ATTACHMENT_PDF_BYTES = 10 * 1024 * 1024
export const MAX_ATTACHMENT_PDFS_PER_MESSAGE = 4
export const MAX_ATTACHMENT_AUDIO_BYTES = 20 * 1024 * 1024
export const MAX_ATTACHMENT_AUDIO_PER_MESSAGE = 4
export const MAX_ATTACHMENT_VIDEO_BYTES = 20 * 1024 * 1024
export const MAX_ATTACHMENT_VIDEO_PER_MESSAGE = 2
/** Aggregate binary budget across images, PDFs, audio, and video in one message (base64 stays under IPC/gateway caps). */
export const MAX_ATTACHMENT_BINARY_BYTES_PER_MESSAGE = 32 * 1024 * 1024
/** Anthropic per-request document page limit; larger PDFs are sent as extracted text. */
export const MAX_PDF_NATIVE_PAGES = 100

/** Disk budget for expiring tool output images under `userData/chat-tool-images` (payloads never stay in RAM). */
export const TOOL_IMAGE_CACHE_BUDGET_BYTES = 256 * 1024 * 1024
export const TOOL_MEDIA_CACHE_TTL_MS = 15 * 60_000
export const TOOL_MEDIA_CACHE_BUDGET_BYTES = 128 * 1024 * 1024
export const TOOL_MEDIA_CACHE_HARD_TRIM_BYTES = 32 * 1024 * 1024

// Preserve the small-device floors and scale through 64 GiB desktops. Cap the
// aggregate working set even when the host reports much more physical RAM.
export const MEMORY_SOFT_MIN_BYTES = 1024 ** 3
export const MEMORY_SOFT_MAX_BYTES = 8 * 1024 ** 3
export const MEMORY_HARD_MIN_BYTES = 1.5 * 1024 ** 3
export const MEMORY_HARD_MAX_BYTES = 12 * 1024 ** 3
export const MEMORY_SOFT_RATIO = 0.12
export const MEMORY_HARD_RATIO = 0.18

export const PREPARE_EVICTION_TIMEOUT_MS = 1_500
export const MEMORY_RECLAIM_RETRY_MS = 30_000
export const RSS_SAMPLE_TIMEOUT_MS = 1_200

export const PRESSURE_SAMPLE_INTERVAL_MS = 30_000

export const EXTERNAL_RSS_SAMPLE_INTERVAL_MS = 5 * 60_000

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

export function memoryPressureLimits(physicalRamBytes: number): { soft: number; hard: number } {
  const ram = Number.isFinite(physicalRamBytes) && physicalRamBytes > 0 ? physicalRamBytes : 0
  return {
    soft: Math.round(clamp(ram * MEMORY_SOFT_RATIO, MEMORY_SOFT_MIN_BYTES, MEMORY_SOFT_MAX_BYTES)),
    hard: Math.round(clamp(ram * MEMORY_HARD_RATIO, MEMORY_HARD_MIN_BYTES, MEMORY_HARD_MAX_BYTES)),
  }
}

export function classifyMemoryPressure(
  workingSetBytes: number,
  limits: { soft: number; hard: number }
): 'normal' | 'soft' | 'hard' {
  if (workingSetBytes >= limits.hard) return 'hard'
  if (workingSetBytes >= limits.soft) return 'soft'
  return 'normal'
}
