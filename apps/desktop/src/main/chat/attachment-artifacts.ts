import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { app } from 'electron'
import type { ChatAttachmentInput, MessagePart } from '../../shared/chat'
import {
  MAX_ATTACHMENT_AUDIO_BYTES,
  MAX_ATTACHMENT_AUDIO_PER_MESSAGE,
  MAX_ATTACHMENT_BINARY_BYTES_PER_MESSAGE,
  MAX_ATTACHMENT_IMAGE_BYTES,
  MAX_ATTACHMENT_IMAGES_PER_MESSAGE,
  MAX_ATTACHMENT_IMAGE_BYTES_PER_MESSAGE,
  MAX_ATTACHMENT_PDF_BYTES,
  MAX_ATTACHMENT_TEXT_BYTES,
  MAX_ATTACHMENT_VIDEO_BYTES,
  MAX_ATTACHMENT_VIDEO_PER_MESSAGE,
} from '../../shared/memory-policy'
import { IMAGE_FORMATS_BY_MAGIC, sniffImageFormat } from './image-magic'
import {
  AUDIO_ARTIFACT_EXTS,
  sniffAudioFormat,
  sniffVideoFormat,
  VIDEO_ARTIFACT_EXTS,
  type MediaSniffHint,
} from './media-magic'

export {
  MAX_ATTACHMENT_AUDIO_BYTES,
  MAX_ATTACHMENT_AUDIO_PER_MESSAGE,
  MAX_ATTACHMENT_BINARY_BYTES_PER_MESSAGE,
  MAX_ATTACHMENT_IMAGE_BYTES,
  MAX_ATTACHMENT_IMAGES_PER_MESSAGE,
  MAX_ATTACHMENT_IMAGE_BYTES_PER_MESSAGE,
  MAX_ATTACHMENT_PDF_BYTES,
  MAX_ATTACHMENT_TEXT_BYTES,
  MAX_ATTACHMENT_VIDEO_BYTES,
  MAX_ATTACHMENT_VIDEO_PER_MESSAGE,
}

// PDFs, audio and video share the per-conversation directory with separate signature checks: `sniffImageFormat`
// stays image-only, so the image readers (and the preview IPC built on them) can never serve non-image artifacts.
const PDF_EXT = 'pdf'
const PDF_MEDIA_TYPE = 'application/pdf'
const ARTIFACT_EXTS = [
  ...IMAGE_FORMATS_BY_MAGIC.map((candidate) => candidate.ext),
  PDF_EXT,
  ...AUDIO_ARTIFACT_EXTS,
  ...VIDEO_ARTIFACT_EXTS,
]

function isPdf(buffer: Buffer): boolean {
  return buffer.length >= 5 && buffer.subarray(0, 5).toString('latin1') === '%PDF-'
}

const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/

export class AttachmentArtifactError extends Error {
  readonly name = 'AttachmentArtifactError'
}

function root(): string {
  return path.join(app.getPath('userData'), 'chat-attachment-images')
}

function conversationDir(conversationId: string): string {
  if (!SAFE_ID.test(conversationId)) throw new AttachmentArtifactError(`Invalid conversation id: ${conversationId}`)
  return path.join(root(), conversationId)
}

/** A conversation's attachment folder, for moving it to another host. */
export const attachmentConversationDir = conversationDir

function artifactPath(conversationId: string, artifactId: string): string | null {
  if (!SAFE_ID.test(artifactId)) return null
  const dir = conversationDir(conversationId)
  for (const ext of ARTIFACT_EXTS) {
    const candidate = path.join(dir, `${artifactId}.${ext}`)
    if (fs.existsSync(candidate)) return candidate
  }
  return null
}

export function decodeAttachmentImage(input: Uint8Array | string): { buffer: Buffer; mime: string; ext: string } {
  let buffer: Buffer
  if (typeof input === 'string') {
    const raw = input.trim()
    const payload = /^data:[^;,]*;base64,/i.test(raw) ? raw.slice(raw.indexOf(',') + 1) : raw
    const compact = payload.replace(/\s+/g, '')
    if (!compact || !/^[A-Za-z0-9+/]+={0,2}$/.test(compact)) {
      throw new AttachmentArtifactError('The attachment is not valid base64.')
    }
    buffer = Buffer.from(compact, 'base64')
  } else {
    buffer = Buffer.from(input)
  }
  if (buffer.length === 0 || buffer.length > MAX_ATTACHMENT_IMAGE_BYTES) {
    throw new AttachmentArtifactError(`The attachment exceeds ${MAX_ATTACHMENT_IMAGE_BYTES} bytes.`)
  }
  const format = sniffImageFormat(buffer)
  if (!format) throw new AttachmentArtifactError('The attachment is not a supported image format.')
  return { buffer, ...format }
}

/** Writes `<artifactId>.<ext>` atomically (tmp + rename) in the conversation directory. */
async function writeArtifactAtomically(conversationId: string, ext: string, buffer: Buffer): Promise<string> {
  const dir = conversationDir(conversationId)
  await fsp.mkdir(dir, { recursive: true, mode: 0o700 })
  const artifactId = randomBytes(16).toString('hex')
  const target = path.join(dir, `${artifactId}.${ext}`)
  const tmp = `${target}.tmp`
  try {
    await fsp.writeFile(tmp, buffer, { mode: 0o600 })
    await fsp.rename(tmp, target)
  } catch (error) {
    await fsp.rm(tmp, { force: true }).catch(() => {})
    throw error instanceof AttachmentArtifactError
      ? error
      : new AttachmentArtifactError(`Failed to store the attachment: ${(error as Error).message}`)
  }
  return artifactId
}

function attachmentName(label: string | undefined, ext: string): string {
  const base = (label ?? '')
    .trim()
    .replace(/[^\w.-]+/g, '-')
    .replace(/^-+|-+$/g, '')
  return `${base || 'attachment'}.${ext}`
}

export async function saveAttachmentImage(args: {
  conversationId: string
  bytes: Uint8Array | string
  label?: string
}): Promise<{ artifactId: string; mediaType: string; name: string; byteSize: number }> {
  const { buffer, mime, ext } = decodeAttachmentImage(args.bytes)
  const artifactId = await writeArtifactAtomically(args.conversationId, ext, buffer)
  return { artifactId, mediaType: mime, name: attachmentName(args.label, ext), byteSize: buffer.length }
}

export function decodeAttachmentPdf(input: Uint8Array): Buffer {
  const buffer = Buffer.from(input)
  if (buffer.length === 0 || buffer.length > MAX_ATTACHMENT_PDF_BYTES) {
    throw new AttachmentArtifactError(`The PDF attachment exceeds ${MAX_ATTACHMENT_PDF_BYTES} bytes.`)
  }
  if (!isPdf(buffer)) throw new AttachmentArtifactError('The attachment is not a PDF document.')
  return buffer
}

export async function savePdfAttachment(args: {
  conversationId: string
  bytes: Uint8Array
  label?: string
}): Promise<{ artifactId: string; mediaType: 'application/pdf'; name: string; byteSize: number }> {
  const buffer = decodeAttachmentPdf(args.bytes)
  const artifactId = await writeArtifactAtomically(args.conversationId, PDF_EXT, buffer)
  const label = (args.label ?? '').replace(/\.pdf$/i, '')
  return { artifactId, mediaType: PDF_MEDIA_TYPE, name: attachmentName(label, PDF_EXT), byteSize: buffer.length }
}

export function decodeAttachmentAudio(
  input: Uint8Array,
  hint?: MediaSniffHint
): { buffer: Buffer; mime: string; ext: string } {
  const buffer = Buffer.from(input)
  if (buffer.length === 0 || buffer.length > MAX_ATTACHMENT_AUDIO_BYTES) {
    throw new AttachmentArtifactError(`The audio attachment exceeds ${MAX_ATTACHMENT_AUDIO_BYTES} bytes.`)
  }
  const format = sniffAudioFormat(buffer, hint)
  if (!format) throw new AttachmentArtifactError('The attachment is not a supported audio format.')
  return { buffer, mime: format.mime, ext: format.ext }
}

export async function saveAudioAttachment(args: {
  conversationId: string
  bytes: Uint8Array
  label?: string
  mediaType?: string
}): Promise<{ artifactId: string; mediaType: string; name: string; byteSize: number }> {
  const { buffer, mime, ext } = decodeAttachmentAudio(args.bytes, { name: args.label, mediaType: args.mediaType })
  const artifactId = await writeArtifactAtomically(args.conversationId, ext, buffer)
  const label = (args.label ?? '').replace(/\.[^./\\]+$/, '')
  return { artifactId, mediaType: mime, name: attachmentName(label, ext), byteSize: buffer.length }
}

export function decodeAttachmentVideo(
  input: Uint8Array,
  hint?: MediaSniffHint
): { buffer: Buffer; mime: string; ext: string } {
  const buffer = Buffer.from(input)
  if (buffer.length === 0 || buffer.length > MAX_ATTACHMENT_VIDEO_BYTES) {
    throw new AttachmentArtifactError(`The video attachment exceeds ${MAX_ATTACHMENT_VIDEO_BYTES} bytes.`)
  }
  const format = sniffVideoFormat(buffer, hint)
  if (!format) throw new AttachmentArtifactError('The attachment is not a supported video format.')
  return { buffer, mime: format.mime, ext: format.ext }
}

export async function saveVideoAttachment(args: {
  conversationId: string
  bytes: Uint8Array
  label?: string
  mediaType?: string
}): Promise<{ artifactId: string; mediaType: string; name: string; byteSize: number }> {
  const { buffer, mime, ext } = decodeAttachmentVideo(args.bytes, { name: args.label, mediaType: args.mediaType })
  const artifactId = await writeArtifactAtomically(args.conversationId, ext, buffer)
  const label = (args.label ?? '').replace(/\.[^./\\]+$/, '')
  return { artifactId, mediaType: mime, name: attachmentName(label, ext), byteSize: buffer.length }
}

/**
 * Legacy image data URL embedded in a part — same write limit. Check encoded length
 * BEFORE Buffer.from: reject tampered/oversized payloads without allocating a huge buffer in main.
 */
export function decodeLegacyAttachmentData(data: string | undefined): { bytes: Buffer; mediaType: string } | null {
  if (typeof data !== 'string') return null
  const match = /^data:([^;,]+);base64,([\s\S]+)$/i.exec(data)
  if (!match) return null
  const encoded = match[2]!.replace(/\s+/g, '')
  if (!encoded || encoded.length > Math.ceil(MAX_ATTACHMENT_IMAGE_BYTES / 3) * 4) return null
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) return null
  const bytes = Buffer.from(encoded, 'base64')
  if (bytes.length === 0 || bytes.length > MAX_ATTACHMENT_IMAGE_BYTES) return null
  return { bytes, mediaType: match[1]! }
}

function validArtifactStat(
  stat: { size: number; isFile: () => boolean; isSymbolicLink: () => boolean },
  expectedByteSize: number | null,
  maxBytes: number
): boolean {
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size === 0 || stat.size > maxBytes) return false
  if (expectedByteSize !== null && stat.size !== expectedByteSize) return false
  return true
}

function expectedOf(byteSize: unknown): number | null {
  return typeof byteSize === 'number' && Number.isSafeInteger(byteSize) && byteSize > 0 ? byteSize : null
}

export async function readAttachmentImage(
  conversationId: string,
  artifactId: string,
  expectedByteSize?: number
): Promise<
  | { ok: true; bytes: Uint8Array; mediaType: string; byteSize: number }
  | { ok: false; error: 'not-found' | 'unreadable' | 'invalid' }
> {
  let file: string | null
  try {
    file = artifactPath(conversationId, artifactId)
  } catch {
    return { ok: false, error: 'invalid' }
  }
  if (!file) return { ok: false, error: 'not-found' }
  const expected = expectedOf(expectedByteSize)
  // Preflight via lstat: reject replaced/tampered sidecars (symlink, non-file, zero size, oversized, metadata
  // mismatch) WITHOUT loading bytes — the same bounded contract as writes.
  try {
    const stat = await fsp.lstat(file)
    if (!validArtifactStat(stat, expected, MAX_ATTACHMENT_IMAGE_BYTES)) return { ok: false, error: 'invalid' }
  } catch {
    return { ok: false, error: 'unreadable' }
  }
  let buffer: Buffer
  try {
    buffer = await fsp.readFile(file)
  } catch {
    return { ok: false, error: 'unreadable' }
  }
  // Revalidate AFTER reading: the file may change between lstat and readFile.
  if (buffer.length === 0 || buffer.length > MAX_ATTACHMENT_IMAGE_BYTES) return { ok: false, error: 'invalid' }
  if (expected !== null && buffer.length !== expected) return { ok: false, error: 'invalid' }
  const format = sniffImageFormat(buffer)
  if (!format) return { ok: false, error: 'invalid' }
  return { ok: true, bytes: buffer, mediaType: format.mime, byteSize: buffer.length }
}

export async function deleteAttachmentImages(conversationId: string, artifactIds: readonly string[]): Promise<void> {
  for (const artifactId of artifactIds) {
    try {
      const file = artifactPath(conversationId, artifactId)
      if (file) await fsp.rm(file, { force: true })
    } catch {
      /* orphan is better than failing cleanup */
    }
    try {
      await fsp.rm(previewDir(conversationId, artifactId), { recursive: true, force: true })
    } catch {
      /* best-effort */
    }
  }
}

export async function deleteConversationAttachmentImages(conversationId: string): Promise<void> {
  try {
    await fsp.rm(conversationDir(conversationId), { recursive: true, force: true })
  } catch {
    /* best-effort */
  }
  try {
    await fsp.rm(previewDir(conversationId), { recursive: true, force: true })
  } catch {
    /* best-effort */
  }
}

// Read-only copies handed to the operating system's PDF viewer. The viewer never gets the artifact itself: a
// saved annotation would change its bytes and invalidate the part. Copies live in the private profile (a shared
// temp directory would expose them to other local users) and are removed with their message, their conversation
// and on the next start.
/** Where read-only copies of PDF attachments are made to be opened. */
export function attachmentPreviewRoot(): string {
  return path.join(app.getPath('userData'), 'chat-attachment-previews')
}

function previewDir(conversationId: string, artifactId?: string): string {
  if (!SAFE_ID.test(conversationId) || (artifactId !== undefined && !SAFE_ID.test(artifactId))) {
    throw new AttachmentArtifactError('Invalid attachment preview id.')
  }
  return artifactId === undefined
    ? path.join(attachmentPreviewRoot(), conversationId)
    : path.join(attachmentPreviewRoot(), conversationId, artifactId)
}

const WINDOWS_RESERVED_NAME = /^(con|prn|aux|nul|com\d|lpt\d)$/i

/** The attachment's own name (shown as the viewer's title), reduced to a safe single path segment. */
function previewFileName(name: string, ext = PDF_EXT, fallbackStem = 'document'): string {
  const escapedExt = ext.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const base = (name.split(/[\\/]/).pop() ?? '')
    .replace(/[\p{Cc}<>:"|?*]+/gu, '-')
    .replace(new RegExp(`\\.${escapedExt}$`, 'i'), '')
  const stem = Array.from(base)
    .slice(0, 120)
    .join('')
    .replace(/^[\s.-]+|[\s.]+$/g, '')
  const safe = stem || fallbackStem
  return `${WINDOWS_RESERVED_NAME.test(safe) ? `_${safe}` : safe}.${ext}`
}

async function isSameRegularFile(file: string, bytes: Uint8Array): Promise<boolean> {
  try {
    const stat = await fsp.lstat(file)
    if (!stat.isFile() || stat.size !== bytes.byteLength) return false
    return (await fsp.readFile(file)).equals(bytes)
  } catch {
    return false
  }
}

async function writeReadOnlyPreview(
  conversationId: string,
  artifactId: string,
  fileName: string,
  bytes: Uint8Array
): Promise<{ ok: true; path: string } | { ok: false; error: 'unreadable' }> {
  const dir = previewDir(conversationId, artifactId)
  const target = path.join(dir, fileName)
  const tmp = path.join(dir, `.${randomBytes(8).toString('hex')}.tmp`)
  try {
    await fsp.mkdir(dir, { recursive: true, mode: 0o700 })
    await fsp.writeFile(tmp, bytes, { mode: 0o400, flag: 'wx' })
    // rename replaces whatever sits at the target (a planted symlink included) without following it.
    await fsp.rename(tmp, target).catch(async (error: unknown) => {
      // Windows refuses to replace a read-only copy or one a viewer holds open; an identical copy is reusable.
      if (!(await isSameRegularFile(target, bytes))) throw error
    })
  } catch {
    return { ok: false, error: 'unreadable' }
  } finally {
    await fsp.rm(tmp, { force: true }).catch(() => {})
  }
  return { ok: true, path: target }
}

export async function materializePdfPreview(
  conversationId: string,
  part: { artifactId?: string; byteSize?: number; name: string }
): Promise<{ ok: true; path: string } | { ok: false; error: 'not-found' | 'unreadable' | 'invalid' }> {
  if (!part.artifactId) return { ok: false, error: 'not-found' }
  const stored = await readAttachmentPdf(conversationId, part.artifactId, part.byteSize)
  if (!stored.ok) return stored
  return writeReadOnlyPreview(
    conversationId,
    part.artifactId,
    previewFileName(part.name, PDF_EXT, 'document'),
    stored.bytes
  )
}

export async function materializeMediaPreview(
  conversationId: string,
  part: { kind: 'audio' | 'video'; artifactId?: string; byteSize?: number; name: string }
): Promise<{ ok: true; path: string } | { ok: false; error: 'not-found' | 'unreadable' | 'invalid' }> {
  if (!part.artifactId) return { ok: false, error: 'not-found' }
  const stored =
    part.kind === 'audio'
      ? await readAttachmentAudio(conversationId, part.artifactId, part.byteSize)
      : await readAttachmentVideo(conversationId, part.artifactId, part.byteSize)
  if (!stored.ok) return stored
  const file = artifactPath(conversationId, part.artifactId)
  const ext = file ? path.extname(file).slice(1) : part.kind === 'audio' ? 'mp3' : 'mp4'
  return writeReadOnlyPreview(conversationId, part.artifactId, previewFileName(part.name, ext, part.kind), stored.bytes)
}

export async function clearAttachmentPreviews(): Promise<void> {
  await fsp.rm(attachmentPreviewRoot(), { recursive: true, force: true }).catch(() => {})
}

export function resolveFileImageBytesSync(
  conversationId: string,
  part: { artifactId?: string; data?: string; byteSize?: number }
): { bytes: Uint8Array; mediaType: string } | null {
  if (part.artifactId) {
    try {
      const file = artifactPath(conversationId, part.artifactId)
      if (!file) return null
      const expected = expectedOf(part.byteSize)
      const stat = fs.lstatSync(file)
      if (!validArtifactStat(stat, expected, MAX_ATTACHMENT_IMAGE_BYTES)) return null
      const buffer = fs.readFileSync(file)
      if (buffer.length === 0 || buffer.length > MAX_ATTACHMENT_IMAGE_BYTES) return null
      if (expected !== null && buffer.length !== expected) return null
      const format = sniffImageFormat(buffer)
      if (!format) return null
      return { bytes: buffer, mediaType: format.mime }
    } catch {
      return null
    }
  }
  return decodeLegacyAttachmentData(part.data)
}

export async function resolveFileImageBytes(
  conversationId: string,
  part: { artifactId?: string; data?: string; byteSize?: number }
): Promise<{ bytes: Uint8Array; mediaType: string } | null> {
  if (part.artifactId) {
    const stored = await readAttachmentImage(conversationId, part.artifactId, part.byteSize)
    return stored.ok ? { bytes: stored.bytes, mediaType: stored.mediaType } : null
  }
  return decodeLegacyAttachmentData(part.data)
}

/** Same bounded contract as `readAttachmentImage`, validating the PDF signature instead of image formats. */
export async function readAttachmentPdf(
  conversationId: string,
  artifactId: string,
  expectedByteSize?: number
): Promise<
  { ok: true; bytes: Uint8Array; byteSize: number } | { ok: false; error: 'not-found' | 'unreadable' | 'invalid' }
> {
  let file: string | null
  try {
    file = artifactPath(conversationId, artifactId)
  } catch {
    return { ok: false, error: 'invalid' }
  }
  if (!file) return { ok: false, error: 'not-found' }
  const expected = expectedOf(expectedByteSize)
  try {
    const stat = await fsp.lstat(file)
    if (!validArtifactStat(stat, expected, MAX_ATTACHMENT_PDF_BYTES)) return { ok: false, error: 'invalid' }
  } catch {
    return { ok: false, error: 'unreadable' }
  }
  let buffer: Buffer
  try {
    buffer = await fsp.readFile(file)
  } catch {
    return { ok: false, error: 'unreadable' }
  }
  if (buffer.length === 0 || buffer.length > MAX_ATTACHMENT_PDF_BYTES) return { ok: false, error: 'invalid' }
  if (expected !== null && buffer.length !== expected) return { ok: false, error: 'invalid' }
  if (!isPdf(buffer)) return { ok: false, error: 'invalid' }
  return { ok: true, bytes: buffer, byteSize: buffer.length }
}

export function resolveFilePdfBytesSync(
  conversationId: string,
  part: { artifactId?: string; byteSize?: number }
): Uint8Array | null {
  if (!part.artifactId) return null
  try {
    const file = artifactPath(conversationId, part.artifactId)
    if (!file) return null
    const expected = expectedOf(part.byteSize)
    if (!validArtifactStat(fs.lstatSync(file), expected, MAX_ATTACHMENT_PDF_BYTES)) return null
    const buffer = fs.readFileSync(file)
    if (buffer.length === 0 || buffer.length > MAX_ATTACHMENT_PDF_BYTES) return null
    if (expected !== null && buffer.length !== expected) return null
    return isPdf(buffer) ? buffer : null
  } catch {
    return null
  }
}

async function readAttachmentMedia(
  kind: 'audio' | 'video',
  conversationId: string,
  artifactId: string,
  expectedByteSize?: number
): Promise<
  | { ok: true; bytes: Uint8Array; mediaType: string; byteSize: number }
  | { ok: false; error: 'not-found' | 'unreadable' | 'invalid' }
> {
  let file: string | null
  try {
    file = artifactPath(conversationId, artifactId)
  } catch {
    return { ok: false, error: 'invalid' }
  }
  if (!file) return { ok: false, error: 'not-found' }
  const maxBytes = kind === 'audio' ? MAX_ATTACHMENT_AUDIO_BYTES : MAX_ATTACHMENT_VIDEO_BYTES
  const expected = expectedOf(expectedByteSize)
  try {
    const stat = await fsp.lstat(file)
    if (!validArtifactStat(stat, expected, maxBytes)) return { ok: false, error: 'invalid' }
  } catch {
    return { ok: false, error: 'unreadable' }
  }
  let buffer: Buffer
  try {
    buffer = await fsp.readFile(file)
  } catch {
    return { ok: false, error: 'unreadable' }
  }
  if (buffer.length === 0 || buffer.length > maxBytes) return { ok: false, error: 'invalid' }
  if (expected !== null && buffer.length !== expected) return { ok: false, error: 'invalid' }
  const ext = path.extname(file).slice(1).toLowerCase()
  const allowedExts: readonly string[] = kind === 'audio' ? AUDIO_ARTIFACT_EXTS : VIDEO_ARTIFACT_EXTS
  if (!allowedExts.includes(ext)) return { ok: false, error: 'invalid' }
  const hint: MediaSniffHint = { name: path.basename(file) }
  const format = kind === 'audio' ? sniffAudioFormat(buffer, hint) : sniffVideoFormat(buffer, hint)
  if (!format) return { ok: false, error: 'invalid' }
  return { ok: true, bytes: buffer, mediaType: format.mime, byteSize: buffer.length }
}

export function readAttachmentAudio(
  conversationId: string,
  artifactId: string,
  expectedByteSize?: number
): Promise<
  | { ok: true; bytes: Uint8Array; mediaType: string; byteSize: number }
  | { ok: false; error: 'not-found' | 'unreadable' | 'invalid' }
> {
  return readAttachmentMedia('audio', conversationId, artifactId, expectedByteSize)
}

export function readAttachmentVideo(
  conversationId: string,
  artifactId: string,
  expectedByteSize?: number
): Promise<
  | { ok: true; bytes: Uint8Array; mediaType: string; byteSize: number }
  | { ok: false; error: 'not-found' | 'unreadable' | 'invalid' }
> {
  return readAttachmentMedia('video', conversationId, artifactId, expectedByteSize)
}

function resolveFileMediaBytesSync(
  kind: 'audio' | 'video',
  conversationId: string,
  part: { artifactId?: string; byteSize?: number; mediaType?: string; name?: string }
): { bytes: Uint8Array; mediaType: string } | null {
  if (!part.artifactId) return null
  try {
    const file = artifactPath(conversationId, part.artifactId)
    if (!file) return null
    const maxBytes = kind === 'audio' ? MAX_ATTACHMENT_AUDIO_BYTES : MAX_ATTACHMENT_VIDEO_BYTES
    const expected = expectedOf(part.byteSize)
    if (!validArtifactStat(fs.lstatSync(file), expected, maxBytes)) return null
    const buffer = fs.readFileSync(file)
    if (buffer.length === 0 || buffer.length > maxBytes) return null
    if (expected !== null && buffer.length !== expected) return null
    const ext = path.extname(file).slice(1).toLowerCase()
    const allowedExts: readonly string[] = kind === 'audio' ? AUDIO_ARTIFACT_EXTS : VIDEO_ARTIFACT_EXTS
    if (!allowedExts.includes(ext)) return null
    const hint: MediaSniffHint = { name: path.basename(file), mediaType: part.mediaType }
    const format = kind === 'audio' ? sniffAudioFormat(buffer, hint) : sniffVideoFormat(buffer, hint)
    if (!format) return null
    return { bytes: buffer, mediaType: format.mime }
  } catch {
    return null
  }
}

export function resolveFileAudioBytesSync(
  conversationId: string,
  part: { artifactId?: string; byteSize?: number; mediaType?: string; name?: string }
): { bytes: Uint8Array; mediaType: string } | null {
  return resolveFileMediaBytesSync('audio', conversationId, part)
}

export function resolveFileVideoBytesSync(
  conversationId: string,
  part: { artifactId?: string; byteSize?: number; mediaType?: string; name?: string }
): { bytes: Uint8Array; mediaType: string } | null {
  return resolveFileMediaBytesSync('video', conversationId, part)
}

export async function reconcileOrphanAttachmentTmp(conversationId?: string): Promise<void> {
  const dirs = conversationId ? [conversationDir(conversationId)] : [root()]
  for (const dir of dirs) {
    try {
      const entries = await fsp.readdir(dir, { withFileTypes: true })
      for (const entry of entries) {
        if (entry.isFile() && entry.name.endsWith('.tmp')) {
          await fsp.rm(path.join(dir, entry.name), { force: true }).catch(() => {})
        }
      }
    } catch {
      /* missing root is fine */
    }
  }
}

/**
 * Rebuilds message attachments for resend (edit+resend). Truncating the original message
 * (`deleteChatMessagesFrom`) removes image sidecars — reusing `artifactId` would point the new message
 * to a deleted file. COPY image bytes BEFORE truncation; startSend creates a NEW
 * artifact owned by the rewritten message. Discard unreadable attachments (already broken
 * in the original); retain interpreter descriptions already paid for.
 */
export async function preserveResendAttachments(
  conversationId: string,
  parts: readonly Extract<MessagePart, { type: 'file' }>[]
): Promise<ChatAttachmentInput[]> {
  const out: ChatAttachmentInput[] = []
  for (const p of parts) {
    if (p.kind === 'text') {
      out.push({
        name: p.name,
        mediaType: p.mediaType,
        kind: 'text',
        ...(p.data ? { data: p.data } : {}),
        ...(p.description ? { description: p.description } : {}),
        ...(p.descriptionModel ? { descriptionModel: p.descriptionModel } : {}),
      })
      continue
    }
    if (p.kind === 'pdf') {
      // Extracted text is recomputed on admission; only the original document bytes need to survive truncation.
      const stored = p.artifactId ? await readAttachmentPdf(conversationId, p.artifactId, p.byteSize) : null
      if (stored?.ok) out.push({ name: p.name, mediaType: PDF_MEDIA_TYPE, kind: 'pdf', bytes: stored.bytes })
      continue
    }
    if (p.kind === 'audio' || p.kind === 'video') {
      const stored = p.artifactId
        ? p.kind === 'audio'
          ? await readAttachmentAudio(conversationId, p.artifactId, p.byteSize)
          : await readAttachmentVideo(conversationId, p.artifactId, p.byteSize)
        : null
      if (stored?.ok) {
        out.push({
          name: p.name,
          mediaType: stored.mediaType,
          kind: p.kind,
          bytes: stored.bytes,
          ...(p.description ? { description: p.description } : {}),
          ...(p.descriptionModel ? { descriptionModel: p.descriptionModel } : {}),
        })
      }
      continue
    }
    if (p.artifactId) {
      const stored = await readAttachmentImage(conversationId, p.artifactId, p.byteSize)
      if (stored.ok) {
        out.push({
          name: p.name,
          mediaType: p.mediaType,
          kind: 'image',
          bytes: stored.bytes,
          ...(p.description ? { description: p.description } : {}),
          ...(p.descriptionModel ? { descriptionModel: p.descriptionModel } : {}),
        })
      }
      continue
    }
    out.push({
      name: p.name,
      mediaType: p.mediaType,
      kind: 'image',
      ...(p.data ? { data: p.data } : {}),
      ...(p.description ? { description: p.description } : {}),
      ...(p.descriptionModel ? { descriptionModel: p.descriptionModel } : {}),
    })
  }
  return out
}
