/**
 * Bounded, expiring disk store for tool output images under `userData/chat-tool-images`.
 * Keeping image payloads out of main-process RAM prevents holding tens of MiB across the 24-hour
 * retention window while allowing recent tool screenshots to survive memory pressure and app restarts.
 */
import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { app } from 'electron'

const ENVELOPE_MAGIC = Buffer.from([0x4d, 0x54, 0x49, 0x47, 0x01]) // "MTIG" + version 1
const HEADER_PREFIX_BYTES = ENVELOPE_MAGIC.length + 2
const MAX_MEDIA_TYPE_BYTES = 256
const SAFE_TOOL_IMAGE_TOKEN_RE = /^[A-Za-z0-9_-]{1,128}$/
const MANAGED_IMAGE_FILE_RE = /^img_([A-Za-z0-9_-]{1,128})\.timg$/
const MANAGED_IMAGE_TEMP_RE = /^\.img_[A-Za-z0-9_-]{1,128}\.[a-f0-9]{16}\.tmp$/
/** Orphan temp files younger than this may belong to an in-flight write. */
const TEMP_GRACE_MS = 60 * 60 * 1000
const OPEN_READ_FLAGS = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0)

export interface StoredToolImageFile {
  bytes: Uint8Array
  mediaType: string
  byteSize: number
  mtimeMs: number
  filePath: string
}

export interface InspectedToolImageFile {
  mediaType: string
  byteSize: number
  mtimeMs: number
  filePath: string
}

export interface ToolImageCleanupOptions {
  maxAgeMs: number
  maxTotalBytes: number
  maxFiles: number
  maxFileBytes: number
  now?: number
  onEvicted?: (id: string) => void
  isRecentlyActive?: (id: string, startedAt: number) => boolean
}

let cleanupInFlight: Promise<void> | null = null

export function toolImageStoreDir(): string {
  const userData = typeof app?.getPath === 'function' ? app.getPath('userData') : ''
  return userData ? path.join(userData, 'chat-tool-images') : path.join(os.tmpdir(), 'maestrly-tool-images-fallback')
}

export function tokenFromToolImageId(id: string): string | null {
  if (!id.startsWith('tool-image:')) return null
  const token = id.slice('tool-image:'.length)
  return SAFE_TOOL_IMAGE_TOKEN_RE.test(token) ? token : null
}

export function toolImageFilePath(id: string): string | null {
  const token = tokenFromToolImageId(id)
  return token ? path.join(toolImageStoreDir(), `img_${token}.timg`) : null
}

function isRealDirectorySync(dir: string): boolean {
  try {
    return fs.lstatSync(dir).isDirectory()
  } catch {
    return false
  }
}

function parseEnvelopeHeader(
  header: Buffer,
  totalFileSize: number,
  maxBytes: number
): { mediaType: string; payloadOffset: number; byteSize: number } | null {
  if (header.length < HEADER_PREFIX_BYTES) return null
  if (!header.subarray(0, ENVELOPE_MAGIC.length).equals(ENVELOPE_MAGIC)) return null
  const mediaTypeLen = header.readUInt16BE(ENVELOPE_MAGIC.length)
  if (mediaTypeLen < 1 || mediaTypeLen > MAX_MEDIA_TYPE_BYTES) return null
  const payloadOffset = HEADER_PREFIX_BYTES + mediaTypeLen
  if (payloadOffset > header.length || payloadOffset > totalFileSize) return null
  const byteSize = totalFileSize - payloadOffset
  if (byteSize < 0 || byteSize > maxBytes) return null
  const mediaType = header.subarray(HEADER_PREFIX_BYTES, payloadOffset).toString('utf8')
  if (!mediaType) return null
  return { mediaType, payloadOffset, byteSize }
}

/** Writes one tool image atomically (wx temp + rename) and returns its path, or null on failure. */
export function writeToolImageFile(id: string, mediaType: string, bytes: Uint8Array, now = Date.now()): string | null {
  const token = tokenFromToolImageId(id)
  if (!token) return null
  const mediaTypeBuf = Buffer.from(mediaType, 'utf8')
  if (mediaTypeBuf.length < 1 || mediaTypeBuf.length > MAX_MEDIA_TYPE_BYTES) return null

  const dir = toolImageStoreDir()
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    if (!isRealDirectorySync(dir)) return null
  } catch {
    return null
  }

  const envelope = Buffer.allocUnsafe(HEADER_PREFIX_BYTES + mediaTypeBuf.length + bytes.byteLength)
  ENVELOPE_MAGIC.copy(envelope, 0)
  envelope.writeUInt16BE(mediaTypeBuf.length, ENVELOPE_MAGIC.length)
  mediaTypeBuf.copy(envelope, HEADER_PREFIX_BYTES)
  envelope.set(bytes, HEADER_PREFIX_BYTES + mediaTypeBuf.length)

  const target = path.join(dir, `img_${token}.timg`)
  const temp = path.join(dir, `.img_${token}.${randomBytes(8).toString('hex')}.tmp`)
  try {
    fs.writeFileSync(temp, envelope, { flag: 'wx', mode: 0o600 })
    fs.renameSync(temp, target)
    try {
      const sec = now / 1000
      fs.utimesSync(target, sec, sec)
    } catch {
      // Best-effort timestamp alignment; failure must not drop a freshly persisted image.
    }
    return target
  } catch {
    try {
      fs.rmSync(temp, { force: true })
    } catch {
      // Periodic cleanup removes orphan temporary files.
    }
    return null
  }
}

function openRegularToolImageFileSync(filePath: string, maxBytes: number): { fd: number; stat: fs.Stats } | null {
  if (!isRealDirectorySync(path.dirname(filePath))) return null
  let lstat: fs.Stats
  try {
    lstat = fs.lstatSync(filePath)
  } catch {
    return null
  }
  const maxFileSize = HEADER_PREFIX_BYTES + MAX_MEDIA_TYPE_BYTES + maxBytes
  if (!lstat.isFile() || lstat.size < HEADER_PREFIX_BYTES + 1 || lstat.size > maxFileSize) return null
  let fd: number
  try {
    fd = fs.openSync(filePath, OPEN_READ_FLAGS)
  } catch {
    return null
  }
  try {
    const opened = fs.fstatSync(fd)
    if (
      !opened.isFile() ||
      opened.size < HEADER_PREFIX_BYTES + 1 ||
      opened.size > maxFileSize ||
      (process.platform !== 'win32' && (opened.ino !== lstat.ino || opened.dev !== lstat.dev))
    ) {
      fs.closeSync(fd)
      return null
    }
    return { fd, stat: opened }
  } catch {
    try {
      fs.closeSync(fd)
    } catch {
      // ignore close errors
    }
    return null
  }
}

/** Validates existence and header metadata without allocating the image payload in RAM. */
export function inspectToolImageFile(id: string, maxBytes: number): InspectedToolImageFile | null {
  const filePath = toolImageFilePath(id)
  if (!filePath) return null
  const opened = openRegularToolImageFileSync(filePath, maxBytes)
  if (!opened) return null
  try {
    const toRead = Math.min(opened.stat.size, HEADER_PREFIX_BYTES + MAX_MEDIA_TYPE_BYTES)
    const header = Buffer.allocUnsafe(toRead)
    let offset = 0
    while (offset < toRead) {
      const read = fs.readSync(opened.fd, header, offset, toRead - offset, offset)
      if (read <= 0) break
      offset += read
    }
    const parsed = parseEnvelopeHeader(header.subarray(0, offset), opened.stat.size, maxBytes)
    if (!parsed) return null
    return {
      mediaType: parsed.mediaType,
      byteSize: parsed.byteSize,
      mtimeMs: opened.stat.mtimeMs,
      filePath,
    }
  } catch {
    return null
  } finally {
    try {
      fs.closeSync(opened.fd)
    } catch {
      // ignore close errors
    }
  }
}

/** Reads the full image payload from disk without following symlinks. */
export function readToolImageFile(id: string, maxBytes: number): StoredToolImageFile | null {
  const filePath = toolImageFilePath(id)
  if (!filePath) return null
  const opened = openRegularToolImageFileSync(filePath, maxBytes)
  if (!opened) return null
  try {
    const buf = fs.readFileSync(opened.fd)
    const parsed = parseEnvelopeHeader(buf, buf.length, maxBytes)
    if (!parsed) return null
    return {
      bytes: Uint8Array.from(buf.subarray(parsed.payloadOffset)),
      mediaType: parsed.mediaType,
      byteSize: parsed.byteSize,
      mtimeMs: opened.stat.mtimeMs,
      filePath,
    }
  } catch {
    return null
  } finally {
    try {
      fs.closeSync(opened.fd)
    } catch {
      // ignore close errors
    }
  }
}

export function touchToolImageFile(filePath: string, now = Date.now()): boolean {
  try {
    const sec = now / 1000
    fs.utimesSync(filePath, sec, sec)
    return true
  } catch {
    return false
  }
}

export function unlinkToolImageFilePath(filePath: string): boolean {
  try {
    const stat = fs.lstatSync(filePath)
    if (!stat.isFile()) return false
    fs.unlinkSync(filePath)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT'
  }
}

export function unlinkToolImageFileById(id: string): boolean {
  const filePath = toolImageFilePath(id)
  if (!filePath) return false
  return unlinkToolImageFilePath(filePath)
}

async function runToolImageCleanup(options: ToolImageCleanupOptions): Promise<void> {
  const dir = toolImageStoreDir()
  const startedAt = options.now ?? Date.now()
  let names: string[]
  try {
    if (!(await fsp.lstat(dir)).isDirectory()) return
    names = await fsp.readdir(dir)
  } catch {
    return
  }

  interface ManagedEntry {
    id: string
    filePath: string
    size: number
    mtimeMs: number
  }
  const managed: ManagedEntry[] = []
  const orphanTemps: Array<{ filePath: string; mtimeMs: number }> = []
  const maxFileSize = HEADER_PREFIX_BYTES + MAX_MEDIA_TYPE_BYTES + options.maxFileBytes

  for (const name of names) {
    const fileMatch = MANAGED_IMAGE_FILE_RE.exec(name)
    const isTemp = !fileMatch && MANAGED_IMAGE_TEMP_RE.test(name)
    if (!fileMatch && !isTemp) continue
    const filePath = path.join(dir, name)
    let stat: fs.Stats
    try {
      stat = await fsp.lstat(filePath)
    } catch {
      continue
    }
    if (!stat.isFile()) continue
    if (isTemp) {
      orphanTemps.push({ filePath, mtimeMs: stat.mtimeMs })
      continue
    }
    managed.push({
      id: `tool-image:${fileMatch![1]}`,
      filePath,
      size: stat.size,
      mtimeMs: stat.mtimeMs,
    })
  }

  if (!isRealDirectorySync(dir)) return

  const cutoff = startedAt - options.maxAgeMs
  const kept: ManagedEntry[] = []
  let totalBytes = 0
  for (const entry of managed) {
    const recentlyActive = options.isRecentlyActive?.(entry.id, startedAt) === true
    if (!recentlyActive && (entry.mtimeMs < cutoff || entry.size > maxFileSize)) {
      if (unlinkToolImageFilePath(entry.filePath)) options.onEvicted?.(entry.id)
      continue
    }
    kept.push(entry)
    totalBytes += entry.size
  }

  if (kept.length > options.maxFiles || totalBytes > options.maxTotalBytes) {
    kept.sort((a, b) => a.mtimeMs - b.mtimeMs)
    let remaining = kept.length
    for (const entry of kept) {
      if (remaining <= options.maxFiles && totalBytes <= options.maxTotalBytes) break
      if (options.isRecentlyActive?.(entry.id, startedAt) === true) continue
      if (unlinkToolImageFilePath(entry.filePath)) {
        remaining -= 1
        totalBytes -= entry.size
        options.onEvicted?.(entry.id)
      }
    }
  }

  for (const temp of orphanTemps) {
    if (startedAt - temp.mtimeMs > TEMP_GRACE_MS) {
      unlinkToolImageFilePath(temp.filePath)
    }
  }
}

/**
 * Prunes expired, oversized, excess, and orphan temporary tool-image files on disk.
 * Safe to run at startup and periodically; concurrent calls share one pass.
 */
export function cleanupToolImageFiles(options: ToolImageCleanupOptions): Promise<void> {
  if (cleanupInFlight) return cleanupInFlight
  const run = runToolImageCleanup(options)
    .catch(() => {
      // Cleanup is best effort; a failed pass retries on the next interval.
    })
    .finally(() => {
      if (cleanupInFlight === run) cleanupInFlight = null
    })
  cleanupInFlight = run
  return run
}
