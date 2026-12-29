import { randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import {
  FLEET_AUDIO_MEDIA_TYPES,
  FLEET_IMAGE_MEDIA_TYPES,
  FLEET_MEDIA_LIMITS,
  FLEET_VIDEO_MEDIA_TYPES,
  fleetInstanceInputSchema,
  fleetImageMediaTypeSchema,
  type FleetInstanceInput,
  type FleetInputReceipt,
  type FleetImageRef,
  type FleetFileRef,
} from '@maestrly/bot-fleet-protocol'
import { z } from 'zod'
import type { ChatAttachmentInput } from '../../../shared/chat'
import { attachmentText, validateAttachmentBytes } from './incoming-attachments'
import { openScopedFile } from './files'
import type { TranscriptInputs } from './transcript'

type StoredInput = Omit<FleetInstanceInput, 'attachments'>
const previousRunSchema = z.object({
  at: z.string(),
  status: z.enum(['delivered', 'completed', 'failed', 'cancelled', 'unknown']),
  summary: z.string().nullable(),
  pending: z.string().nullable(),
  notes: z.string().nullable(),
})
const storedInputSchema = z.object({
  idempotencyKey: z.uuid(),
  text: z.string(),
  source: z.enum(['owner', 'routine', 'peer', 'continuation']),
  routine: z
    .object({
      id: z.string(),
      title: z.string(),
      runId: z.string().optional(),
      previousRuns: z.array(previousRunSchema).max(3).optional(),
    })
    .optional(),
  peer: z.object({ botId: z.string(), name: z.string() }).optional(),
  run: z.object({ id: z.string() }).optional(),
  citation: z.object({ runId: z.string(), routineTitle: z.string(), at: z.string() }).optional(),
  // A queued message of a thread with another bot stays in the thread's conversation across restarts.
  thread: z.object({ id: z.string(), title: z.string(), context: z.string().optional() }).optional(),
})
const attachmentSchema = z.object({
  id: z.string().regex(/^q-(?:file-)?[a-f0-9-]{36}-[0-7]$/),
  kind: z.enum(['image', 'pdf', 'text', 'audio', 'video']).default('image'),
  mediaType: z.enum([
    ...FLEET_IMAGE_MEDIA_TYPES,
    ...FLEET_AUDIO_MEDIA_TYPES,
    ...FLEET_VIDEO_MEDIA_TYPES,
    'application/pdf',
    'text/plain',
  ]),
  byteSize: z
    .number()
    .int()
    .nonnegative()
    .max(Math.max(FLEET_MEDIA_LIMITS.audioMaxBytes, FLEET_MEDIA_LIMITS.videoMaxBytes)),
  name: z.string(),
})

export interface QueuedInput {
  id: string
  at: string
  input: StoredInput
  attachments: z.infer<typeof attachmentSchema>[]
  itemId: string
  started: boolean
  nativeMessageId?: string
  attachmentError?: 'invalid-attachment' | 'pdf-unreadable'
  /** The owner stopped its conversation: no turn takes it until they write there. */
  stopped?: boolean
}
const recordSchema = z.object({
  id: z.string().uuid(),
  at: z.iso.datetime(),
  input: storedInputSchema,
  attachments: z.array(attachmentSchema).default([]),
  itemId: z.string(),
  started: z.boolean(),
  nativeMessageId: z.string().optional(),
  attachmentError: z.enum(['invalid-attachment', 'pdf-unreadable']).optional(),
  stopped: z.boolean().optional(),
})
const stateSchema = z.object({ items: z.array(recordSchema) })

/**
 * The append-only log beside a store file: what can no longer change leaves the file, which is rewritten whole on
 * every change, for this log, which only grows at its end.
 */
export function settledLog(file: string): string {
  return path.join(path.dirname(file), path.basename(file, path.extname(file)) + '.settled.jsonl')
}
/**
 * Reads a settled log: one JSON value per line, the last line of an id wins and keeps the place of its first. A line a
 * crash cut short (never valid JSON: every line holds an object) is skipped: what it held is still in the store file,
 * which is only rewritten after the log. A whole line `parse` rejects throws, as an invalid store file does.
 */
export async function readSettledLog<T extends { id: string }>(
  file: string,
  parse: (value: unknown) => T
): Promise<Map<string, T>> {
  const values = new Map<string, T>()
  let text: string
  try {
    text = await fs.readFile(file, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return values
    throw error
  }
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    let raw: unknown
    try {
      raw = JSON.parse(line)
    } catch {
      // Cut short by a crash; the next append starts on a new line.
      continue
    }
    const value = parse(raw)
    values.set(value.id, value)
  }
  return values
}
/** Appends values to a settled log, each on its own line, even after a line a crash cut short. */
export async function appendSettledLog(file: string, values: readonly unknown[]): Promise<void> {
  if (!values.length) return
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
  await fs.appendFile(file, values.map((value) => '\n' + JSON.stringify(value)).join(''), { mode: 0o600 })
}
/**
 * Writes a settled log again with only `values`, in the format `appendSettledLog` uses: what a truncated conversation no
 * longer holds leaves the log. Written beside it and renamed over it, so a crash leaves the old log or the new one.
 */
export async function rewriteSettledLog(file: string, values: readonly unknown[]): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
  const temporary = file + '.' + randomUUID() + '.tmp'
  try {
    await fs.writeFile(temporary, values.map((value) => '\n' + JSON.stringify(value)).join(''), { mode: 0o600 })
    await fs.rename(temporary, file)
  } finally {
    await fs.rm(temporary, { force: true }).catch(() => undefined)
  }
}
/** An input that started and whose native message is known: nothing about it changes any more. */
const settledInput = (item: QueuedInput) => item.started && !!item.nativeMessageId

/**
 * A bot's durable input queue. Owner attachments wait as files in `attachmentRoot/<inputId>/`, a folder only this queue
 * uses: its sweep removes every input folder there that no queued input owns.
 *
 * Inputs that settled (started, their native message known) move from the queue file to its settled log, so that the
 * file every change rewrites holds only the inputs that can still change, however many a bot received.
 */
export class InstanceInputQueue {
  /** Inputs that can still change, in queue order: the queue file. */
  private items: QueuedInput[] = []
  /** Settled inputs, in the order they settled: the settled log. */
  private settled: QueuedInput[] = []
  /** Lookups over settled inputs, which never change: extended as inputs settle. */
  private settledBy = { native: new Map<string, QueuedInput>(), item: new Map<string, QueuedInput>() }
  /** Lookups over `items`, rebuilt after they change; they take precedence over the settled ones. */
  private index: { byNative: Map<string, QueuedInput>; byItem: Map<string, QueuedInput> } | null = null
  private writeTail: Promise<void> = Promise.resolve()
  constructor(
    private readonly file: string,
    private readonly attachmentRoot: string,
    private readonly writer: (file: string, contents: string) => Promise<void> = (file, contents) =>
      fs.writeFile(file, contents, { mode: 0o600 })
  ) {}
  private get log(): string {
    return settledLog(this.file)
  }
  /** Resolves once every write started so far has finished. */
  async idle(): Promise<void> {
    await this.writeTail
  }
  private attachmentDir(id: string): string {
    return path.join(this.attachmentRoot, id)
  }
  private attachmentFile(id: string, index: number, mediaType: string): string {
    const ext = {
      'image/png': 'png',
      'image/jpeg': 'jpg',
      'image/webp': 'webp',
      'image/gif': 'gif',
      'application/pdf': 'pdf',
      'text/plain': 'txt',
      'audio/wav': 'wav',
      'audio/mpeg': 'mp3',
      'audio/mp4': 'm4a',
      'audio/ogg': 'ogg',
      'audio/webm': 'weba',
      'audio/flac': 'flac',
      'video/mp4': 'mp4',
      'video/webm': 'webm',
      'video/quicktime': 'mov',
      'video/x-matroska': 'mkv',
      'video/x-msvideo': 'avi',
    }[mediaType]
    if (!ext || !/^[a-f0-9-]{36}$/.test(id) || index < 0 || index > 7)
      throw new Error('Invalid queued attachment reference')
    return path.join(this.attachmentDir(id), index + '.' + ext)
  }
  refs(item: QueuedInput): FleetImageRef[] {
    return item.attachments.flatMap((entry) => {
      const mediaType = fleetImageMediaTypeSchema.safeParse(entry.mediaType)
      return entry.kind === 'image' && mediaType.success
        ? [{ id: entry.id, name: entry.name, mediaType: mediaType.data, byteSize: entry.byteSize }]
        : []
    })
  }
  private async readAttachment(
    item: QueuedInput,
    entry: QueuedInput['attachments'][number],
    index: number
  ): Promise<Buffer> {
    const file = this.attachmentFile(item.id, index, entry.mediaType)
    for (const directory of [this.attachmentRoot, this.attachmentDir(item.id)]) {
      const stat = await fs.lstat(directory)
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Invalid attachment directory')
    }
    const root = await fs.realpath(this.attachmentRoot)
    const handle = await openScopedFile(root, path.resolve(root, path.relative(this.attachmentRoot, file)))
    try {
      if ((await handle.stat()).size !== entry.byteSize) throw new Error('Queued attachment is invalid')
      const buffer = Buffer.alloc(entry.byteSize + 1)
      let length = 0
      while (length < buffer.length) {
        const { bytesRead } = await handle.read(buffer, length, buffer.length - length, null)
        if (!bytesRead) break
        length += bytesRead
      }
      if (length !== entry.byteSize) throw new Error('Queued attachment is invalid')
      const bytes = buffer.subarray(0, length)
      validateAttachmentBytes(entry, bytes)
      return bytes
    } finally {
      await handle.close()
    }
  }
  async readAttachments(item: QueuedInput): Promise<ChatAttachmentInput[]> {
    return Promise.all(
      item.attachments.map(async (entry, index) => {
        const bytes = await this.readAttachment(item, entry, index)
        return {
          name: entry.name,
          mediaType: entry.mediaType,
          kind: entry.kind,
          ...(entry.kind === 'text' ? { data: attachmentText(bytes) } : { bytes }),
        }
      })
    )
  }
  /** A queued attachment's bytes: of an input still queued, or taken by a turn whose native message is not saved yet. */
  async readImage(imageId: string): Promise<{ mediaType: string; bytes: Uint8Array } | null> {
    for (const item of this.items) {
      const index = item.attachments.findIndex((entry) => entry.kind === 'image' && entry.id === imageId)
      if (index < 0) continue
      try {
        const entry = item.attachments[index]
        const bytes = await this.readAttachment(item, entry, index)
        return { mediaType: entry.mediaType, bytes }
      } catch {
        return null
      }
    }
    return null
  }
  fileRefs(item: QueuedInput): FleetFileRef[] {
    return item.attachments
      .filter((entry) => entry.kind !== 'image')
      .map(({ id, name, mediaType, byteSize }) => ({ id, name, mediaType, byteSize }))
  }
  async readFile(fileId: string): Promise<{ ref: FleetFileRef; bytes: Uint8Array } | null> {
    for (const item of this.items) {
      const index = item.attachments.findIndex((entry) => entry.kind !== 'image' && entry.id === fileId)
      if (index < 0) continue
      try {
        return {
          ref: this.fileRefs(item).find((entry) => entry.id === fileId)!,
          bytes: await this.readAttachment(item, item.attachments[index], index),
        }
      } catch {
        return null
      }
    }
    return null
  }
  async fileMeta(fileId: string): Promise<FleetFileRef | null> {
    return (await this.readFile(fileId))?.ref ?? null
  }
  async cleanup(id: string): Promise<void> {
    await fs.rm(this.attachmentDir(id), { recursive: true, force: true })
  }
  async sweepAttachments(): Promise<void> {
    const root = this.attachmentRoot
    let entries: string[]
    try {
      entries = await fs.readdir(root)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
      throw error
    }
    const pending = new Set(
      this.list()
        .filter((item) => item.attachments.length)
        .map((item) => item.id)
    )
    await Promise.all(
      entries
        .filter((entry) => /^[a-f0-9-]{36}$/.test(entry) && !pending.has(entry))
        .map((entry) => this.cleanup(entry))
    )
  }

  async load(): Promise<void> {
    const settled = await readSettledLog(this.log, (value) => recordSchema.parse(value))
    let items: QueuedInput[] = []
    try {
      items = stateSchema.parse(JSON.parse(await fs.readFile(this.file, 'utf8'))).items
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    // The queue file is rewritten after the log: an input in both is as the file has it.
    for (const item of items) settled.delete(item.id)
    this.items = items
    this.settled = []
    this.settledBy = { native: new Map(), item: new Map() }
    this.settle([...settled.values()])
    this.index = null
    // A queue file from before the log still holds settled inputs: they move now, or with the next change.
    if (items.some(settledInput)) await this.update(() => ({ result: undefined, changed: true })).catch(() => undefined)
  }

  list(): QueuedInput[] {
    return this.items.filter((item) => !item.started)
  }
  /** Every input: the settled ones, then those that can still change in queue order. */
  all(): QueuedInput[] {
    return [...this.settled, ...this.items]
  }
  private settle(entries: QueuedInput[]): void {
    for (const item of entries) {
      this.settled.push(item)
      if (item.nativeMessageId) this.settledBy.native.set(item.nativeMessageId, item)
      this.settledBy.item.set(item.itemId, item)
    }
  }
  private lookups(): NonNullable<InstanceInputQueue['index']> {
    if (!this.index) {
      const byNative = new Map<string, QueuedInput>()
      const byItem = new Map<string, QueuedInput>()
      for (const item of this.items) {
        if (item.nativeMessageId) byNative.set(item.nativeMessageId, item)
        byItem.set(item.itemId, item)
      }
      this.index = { byNative, byItem }
    }
    return this.index
  }
  /** The input whose transcript item has this id. */
  byItemId(itemId: string): QueuedInput | undefined {
    return this.lookups().byItem.get(itemId) ?? this.settledBy.item.get(itemId)
  }
  /** The receipt of the input sent with this idempotency key within the last 24 hours, or null. */
  receipt(idempotencyKey: string): FleetInputReceipt | null {
    const existing = this.all()
      .reverse()
      .find((item) => item.input.idempotencyKey === idempotencyKey && Date.now() - Date.parse(item.at) < 86_400_000)
    return existing ? { inputId: existing.id, itemId: existing.itemId, queued: !existing.started } : null
  }
  /**
   * Forgets every input of a routine run's conversation, which is being deleted: those still waiting leave the queue,
   * and settled ones the settled log. Their attachments go with them.
   */
  async forgetRun(runId: string): Promise<void> {
    const ofRun = (item: QueuedInput) => item.input.run?.id === runId
    const waiting = this.items.filter(ofRun).map((item) => item.id)
    await this.update((items) => {
      const kept = items.filter((item) => !ofRun(item))
      if (kept.length === items.length) return { result: undefined, changed: false }
      items.splice(0, items.length, ...kept)
      return { result: undefined, changed: true }
    })
    await this.forget(this.settled.filter(ofRun).map((item) => item.id))
    for (const id of waiting) await this.cleanup(id)
  }
  /**
   * Removes settled inputs whose native messages a truncation deleted: the settled log is written again without them.
   * Inputs that can still change stay.
   */
  async forget(ids: readonly string[]): Promise<void> {
    const drop = new Set(ids)
    const write = this.writeTail.then(async () => {
      const kept = this.settled.filter((item) => !drop.has(item.id))
      if (kept.length === this.settled.length) return
      await rewriteSettledLog(this.log, kept)
      this.settled = []
      this.settledBy = { native: new Map(), item: new Map() }
      this.settle(kept)
    })
    this.writeTail = write.then(
      () => undefined,
      () => undefined
    )
    return write
  }
  /** What a transcript projection links native user messages to. */
  transcriptInputs(): TranscriptInputs {
    const { byNative } = this.lookups()
    const settled = this.settledBy.native
    return {
      forMessage: (messageId) => byNative.get(messageId) ?? settled.get(messageId),
      unmapped: this.items.filter((item) => item.started && !item.nativeMessageId),
    }
  }

  private async update<T>(change: (items: QueuedInput[]) => { result: T; changed: boolean }): Promise<T> {
    const write = this.writeTail.then(async () => {
      const next = this.items.map((item) => ({ ...item }))
      const { result, changed } = change(next)
      if (!changed) return result
      const settled = next.filter(settledInput)
      const items = next.filter((item) => !settledInput(item))
      // Logged before the queue file drops them: a crash in between leaves them in both, as the file has them.
      await appendSettledLog(this.log, settled)
      const contents = JSON.stringify({ items })
      await fs.mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 })
      const temp = this.file + '.' + randomUUID() + '.tmp'
      try {
        await this.writer(temp, contents)
        await fs.rename(temp, this.file)
      } finally {
        await fs.rm(temp, { force: true }).catch(() => undefined)
      }
      this.items = items
      this.settle(settled)
      this.index = null
      return result
    })
    this.writeTail = write.then(
      () => undefined,
      () => undefined
    )
    return write
  }

  async enqueue(
    raw: Omit<FleetInstanceInput, 'attachments'> & {
      attachments?: z.input<typeof fleetInstanceInputSchema>['attachments']
    }
  ): Promise<FleetInputReceipt> {
    const input = fleetInstanceInputSchema.parse(raw)
    if (input.source === 'routine' && !input.routine) throw new Error('Routine source requires routine metadata.')
    if (input.source === 'peer' && !input.peer) throw new Error('Peer source requires peer metadata.')
    const existing = this.all().find(
      (item) => item.input.idempotencyKey === input.idempotencyKey && Date.now() - Date.parse(item.at) < 86_400_000
    )
    if (existing) return { inputId: existing.id, itemId: existing.itemId, queued: !existing.started }
    const id = randomUUID()
    const attachments: QueuedInput['attachments'] = []
    try {
      for (const [index, attachment] of input.attachments.entries()) {
        const bytes = Buffer.from(attachment.dataBase64, 'base64')
        validateAttachmentBytes(attachment, bytes)
        const destination = this.attachmentFile(id, index, attachment.mediaType)
        await fs.mkdir(path.dirname(destination), { recursive: true, mode: 0o700 })
        const temporary = destination + '.' + randomUUID() + '.tmp'
        try {
          await fs.writeFile(temporary, bytes, { mode: 0o600 })
          await fs.rename(temporary, destination)
        } finally {
          await fs.rm(temporary, { force: true }).catch(() => undefined)
        }
        attachments.push({
          id: `q-${attachment.kind === 'image' ? '' : 'file-'}${id}-${index}`,
          kind: attachment.kind,
          name: attachment.name,
          mediaType: attachment.mediaType,
          byteSize: bytes.length,
        })
      }
      const result = await this.update((items) => {
        const now = Date.now()
        const existing = [...this.settled, ...items]
          .reverse()
          .find(
            (item) =>
              item.input.idempotencyKey === input.idempotencyKey && now - Date.parse(item.at) < 24 * 60 * 60 * 1_000
          )
        if (existing)
          return {
            result: { inputId: existing.id, itemId: existing.itemId, queued: !existing.started },
            changed: false,
          }
        const { attachments: _data, ...storedInput } = input
        const item: QueuedInput = {
          id,
          at: new Date().toISOString(),
          input: storedInput,
          attachments,
          itemId: 'input:' + id,
          started: false,
        }
        if (input.source === 'continuation') items.unshift(item)
        else if (input.source === 'owner') {
          // The owner writing in a conversation they stopped lets it go on: their message first, then what waited.
          const lane = inputRunId(item)
          const held = items.findIndex(
            (candidate) => candidate.stopped && !candidate.started && inputRunId(candidate) === lane
          )
          for (const candidate of items) if (inputRunId(candidate) === lane) delete candidate.stopped
          if (held >= 0) items.splice(held, 0, item)
          else items.push(item)
        } else {
          // What reaches a stopped conversation waits with what is there.
          const lane = inputRunId(item)
          if (items.some((candidate) => candidate.stopped && inputRunId(candidate) === lane)) item.stopped = true
          items.push(item)
        }
        return { result: { inputId: id, itemId: item.itemId, queued: true }, changed: true }
      })
      if (result.inputId !== id) await this.cleanup(id)
      return result
    } catch (error) {
      await this.cleanup(id)
      throw error
    }
  }

  async delete(id: string): Promise<'deleted' | 'started' | 'missing'> {
    return this.update((items) => {
      const index = items.findIndex((item) => item.id === id)
      if (index < 0)
        return {
          result: this.settled.some((item) => item.id === id) ? ('started' as const) : ('missing' as const),
          changed: false,
        }
      if (items[index].started) return { result: 'started' as const, changed: false }
      items.splice(index, 1)
      return { result: 'deleted' as const, changed: true }
    })
  }

  /** Edits a queued owner message's text in place, keeping its attachments, lane, and queue position. */
  async editQueued(id: string, text: string): Promise<'edited' | 'started' | 'missing' | 'not-owner' | 'empty'> {
    return this.update((items) => {
      const index = items.findIndex((item) => item.id === id)
      if (index < 0)
        return {
          result: this.settled.some((item) => item.id === id) ? ('started' as const) : ('missing' as const),
          changed: false,
        }
      const item = items[index]
      if (item.started) return { result: 'started' as const, changed: false }
      if (item.input.source !== 'owner') return { result: 'not-owner' as const, changed: false }
      if (!text.trim() && item.attachments.length === 0) return { result: 'empty' as const, changed: false }
      if (item.input.text === text) return { result: 'edited' as const, changed: false }
      item.input = { ...item.input, text }
      return { result: 'edited' as const, changed: true }
    })
  }

  /**
   * Moves a queued message one place up or down within its own conversation (the bot's own or one side lane),
   * keeping queued timestamps strictly increasing so transcripts sort in the same order as the queue.
   */
  async moveQueued(id: string, direction: 'up' | 'down'): Promise<'moved' | 'unchanged' | 'started' | 'missing'> {
    return this.update((items) => {
      const index = items.findIndex((item) => item.id === id)
      if (index < 0)
        return {
          result: this.settled.some((item) => item.id === id) ? ('started' as const) : ('missing' as const),
          changed: false,
        }
      const item = items[index]
      if (item.started) return { result: 'started' as const, changed: false }
      const runId = inputRunId(item)
      const laneIndices: number[] = []
      for (let i = 0; i < items.length; i++) {
        if (!items[i].started && inputRunId(items[i]) === runId) laneIndices.push(i)
      }
      const pos = laneIndices.indexOf(index)
      const targetPos = pos + (direction === 'up' ? -1 : 1)
      if (pos < 0 || targetPos < 0 || targetPos >= laneIndices.length) {
        return { result: 'unchanged' as const, changed: false }
      }
      const neighborIndex = laneIndices[targetPos]
      const times = laneIndices
        .map((i) => Date.parse(items[i].at))
        .map((ms) => (Number.isFinite(ms) ? ms : Date.now()))
        .sort((a, b) => a - b)
      for (let i = 1; i < times.length; i++) {
        if (times[i] <= times[i - 1]) times[i] = times[i - 1] + 1
      }
      ;[items[index], items[neighborIndex]] = [items[neighborIndex], items[index]]
      for (let i = 0; i < laneIndices.length; i++) {
        items[laneIndices[i]].at = new Date(times[i]).toISOString()
      }
      return { result: 'moved' as const, changed: true }
    })
  }

  /**
   * The owner stopped a conversation (a run or thread id, null for the bot's own): its inputs, those waiting and the one
   * the stopped turn took before its message was saved, wait until the owner writes there. Returns how many it holds.
   */
  async stop(runId: string | null): Promise<number> {
    return this.update((items) => {
      let count = 0
      for (const item of items) {
        if (inputRunId(item) !== runId || item.stopped || item.attachmentError) continue
        item.stopped = true
        count++
      }
      return { result: count, changed: count > 0 }
    })
  }

  async markStarted(id: string): Promise<void> {
    await this.update((items) => {
      const item = items.find((candidate) => candidate.id === id)
      if (!item) throw new Error('Input not found')
      item.started = true
      return { result: undefined, changed: true }
    })
  }

  /** Keep rejected documents available to download/remove, without retrying permanent admission failures. */
  async failAttachment(id: string, error: NonNullable<QueuedInput['attachmentError']>): Promise<void> {
    await this.update((items) => {
      const item = items.find((candidate) => candidate.id === id)
      if (!item || item.nativeMessageId) return { result: undefined, changed: false }
      item.started = false
      item.attachmentError = error
      return { result: undefined, changed: true }
    })
  }

  async mapNativeMessage(id: string, messageId: string): Promise<void> {
    await this.update((items) => {
      const item = items.find((candidate) => candidate.id === id)
      if (!item?.started) throw new Error('Started input not found')
      item.nativeMessageId = messageId
      return { result: undefined, changed: true }
    })
  }

  /**
   * Maps the started inputs of one conversation (`scope`) to its native user messages, by text and time; one with no
   * message goes back to the queue.
   */
  async reconcile(
    nativeUsers: Array<{ id: string; at: number; text: string }>,
    scope: (item: QueuedInput) => boolean = () => true
  ): Promise<void> {
    await this.update((items) => {
      const claimed = new Set(
        [...this.settled, ...items].map((item) => item.nativeMessageId).filter((id): id is string => !!id)
      )
      let changed = false
      for (const item of items) {
        if (!item.started || item.nativeMessageId || !scope(item)) continue
        const match = nativeUsers.find(
          (user) =>
            !claimed.has(user.id) && user.at >= Date.parse(item.at) - 1_000 && user.text === promptForInput(item.input)
        )
        if (match) {
          item.nativeMessageId = match.id
          claimed.add(match.id)
        } else item.started = false
        changed = true
      }
      return { result: undefined, changed }
    })
  }
}

/** What a run in a conversation of its own adds: whom this conversation is for, and how the owner follows it. */
export const RUN_CONVERSATION_NOTE =
  'This conversation belongs to this run alone: your conversation with your owner is separate and does not show it. Work on your own with your tools as usual; files you write stay in your conversation folder, which both conversations share. Your owner can read this run later and ask you here for changes to what it did.'

/** What a transcript reads of the queue: the inputs of one of the bot's conversations. */
export type TranscriptQueue = Pick<InstanceInputQueue, 'list' | 'transcriptInputs' | 'byItemId' | 'refs' | 'fileRefs'>

/** The side conversation an input goes to (a routine run's, or a thread's with another bot); null for the bot's own. */
export const inputRunId = (item: QueuedInput): string | null => item.input.run?.id ?? item.input.thread?.id ?? null

/** The inputs of one of a bot's conversations: its own (`runId` null) or a routine run's. */
export function conversationQueue(queue: InstanceInputQueue, runId: string | null): TranscriptQueue {
  const mine = (item: QueuedInput | undefined): item is QueuedInput => !!item && inputRunId(item) === runId
  return {
    list: () => queue.list().filter(mine),
    transcriptInputs: () => {
      const inputs = queue.transcriptInputs()
      return {
        forMessage: (messageId) => {
          const item = inputs.forMessage(messageId)
          return mine(item) ? item : undefined
        },
        unmapped: inputs.unmapped.filter(mine),
      }
    },
    byItemId: (itemId) => {
      const item = queue.byItemId(itemId)
      return mine(item) ? item : undefined
    },
    refs: (item) => queue.refs(item),
    fileRefs: (item) => queue.fileRefs(item),
  }
}

function routinePrompt(input: StoredInput): string {
  const base = `Scheduled routine "${input.routine?.title ?? ''}". Do this now:\n\n${input.text}`
  if (!input.routine?.runId) return base
  const runs = input.routine.previousRuns ?? []
  const history = runs.length
    ? `Previous runs of this routine, newest first:\n${runs.map((run) => `- ${run.at.slice(0, 16).replace('T', ' ')} UTC · ${run.status}${run.summary ? ` · Did: ${run.summary}` : ''}${run.pending ? ` · Pending: ${run.pending}` : ''}${run.notes ? ` · Notes for this run: ${run.notes}` : ''}`).join('\n')}`
    : 'This is the first recorded run of this routine.'
  const report = input.run
    ? "When you finish, call routine_report with a short summary of what you did, anything still pending, notes for the next run, and nothing_new set to true when the run found nothing worth the owner's attention."
    : 'When you finish, call routine_report with a short summary of what you did, anything still pending, and notes for the next run.'
  return `${base}\n\n${history}\n\n${input.run ? RUN_CONVERSATION_NOTE + '\n\n' : ''}${report}`
}

/** An owner's message that refers to a routine run: the bot reads that run before it answers. */
function citedPrompt(input: StoredInput): string {
  const citation = input.citation
  if (!citation) return input.text
  const at = citation.at.slice(0, 16).replace('T', ' ')
  return `${input.text}\n\n(The owner refers to the run of the routine "${citation.routineTitle}" from ${at} UTC, run id ${citation.runId}. Read it with bot_routines_runs before you answer.)`
}

/**
 * When a bot answers another bot, and when it does not. Every message of the other bot starts a turn: told only to
 * reply, a bot answers thanks and confirmations too, the other bot answers that, and the two never stop.
 */
export const PEER_REPLY_NOTE =
  'Reply only if it moves the work forward: it answers a question, brings a decision, or delivers what was asked. Do not reply to thanks, acknowledgements or confirmations, and do not repeat what was already said. When nothing is left to settle, end your turn without sending anything: that ends the exchange. When your reply settles the subject, say so, and do not end it with a question or an offer of more help unless you need something.'

/**
 * Another bot's message in a thread with it (`peer-conversations`): the conversation is the thread's own, and replies
 * stay in it. The thread's first message to the bot that opened it starts with what it had sent and why.
 */
function threadPeerPrompt(input: StoredInput): string {
  const name = input.peer?.name ?? ''
  const id = input.peer?.botId ?? ''
  const context = input.thread?.context ? input.thread.context + '\n\n' : ''
  return `${context}Message from bot "${name}" (id ${id}) in your conversation with them about "${input.thread?.title ?? ''}", a conversation of its own, separate from your main one with your owner:\n\n${input.text}\n\n${PEER_REPLY_NOTE} Send a reply with bot_peers_send to ${id}: it stays in this conversation.`
}

/**
 * What compacting a thread's conversation must keep (`peer-conversations`). Its turns are the other bot's messages, and
 * the bot's own replies only the text of its `bot_peers_send` calls: a generic summary turns what was asked and
 * answered into a topic, and the bot then asks again what the other bot already answered.
 */
export function threadCompactionFocus(botName: string, thread: { peerName: string; title: string }): string {
  return [
    `This conversation is between the bot "${botName}" (the assistant) and another bot, "${thread.peerName}", about "${thread.title}". Its user turns are mostly the other bot's messages, sometimes the owner's; the assistant's messages to the other bot are the text of its bot_peers_send calls.`,
    'Besides the usual, keep in the summary, quoting briefly where the wording matters:',
    '- each question either bot asked and the answer it got, marked as answered, so that nothing answered is asked again;',
    '- what the two bots agreed or decided, and what the owner asked in this conversation;',
    '- what the assistant already sent, what it still owes the other bot, and what the other bot still owes it;',
    '- the open questions and the next step.',
  ].join('\n')
}

/**
 * What compacting the bot's own conversation or a routine run must keep. A bot learns how to do its recurring work in
 * these conversations, and a generic summary keeps the topic but drops the commands and settings that made it work.
 */
export function botCompactionFocus(botName: string, kind: 'primary' | 'routine'): string {
  return [
    kind === 'primary'
      ? `This is the long-running conversation of the bot "${botName}" (the assistant) with its owner.`
      : `This is a run of a scheduled routine of the bot "${botName}" (the assistant); later runs start from your summary.`,
    'Besides the usual, keep concisely in the summary (exact names/commands/values, deduplicated rather than repeating every tool call):',
    '- how the assistant did each non-trivial task that worked: the steps in order, with the commands, tool calls, parameters, paths, file names and values it used (once per distinct recipe);',
    '- settings, accounts, sites and configurations it learned or set up, and what the owner corrected;',
    '- what failed and why, next to what worked instead (one bullet per distinct failure);',
    '- the skills it created, updated or loaded, by name;',
    '- commitments, pending follow-ups and the state of long-running work it must continue or must not repeat.',
  ].join('\n')
}

export function promptForInput(input: StoredInput): string {
  switch (input.source) {
    case 'owner':
      return citedPrompt(input)
    case 'routine':
      return routinePrompt(input)
    case 'peer':
      return input.thread
        ? threadPeerPrompt(input)
        : `Message from bot "${input.peer?.name ?? ''}" (id ${input.peer?.botId ?? ''}), delivered by the Maestrly gateway:\n\n${input.text}\n\n${PEER_REPLY_NOTE} Send a reply with bot_peers_send.`
    case 'continuation':
      return input.text
  }
}
