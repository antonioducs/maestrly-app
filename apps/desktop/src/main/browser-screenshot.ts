import { extname, join } from 'node:path'
import { isMarkedAsUntransferable, Worker } from 'node:worker_threads'
import { type NativeImage, nativeImage } from 'electron'
import type { ScreenshotFrame, ScreenshotReply } from './browser-screenshot-worker'

export const SCREENSHOT_MAX_LONG_SIDE = 2560
export const SCREENSHOT_MAX_PIXELS = 4 * 1024 * 1024

const WORKERS = 2
const IDLE_MS = 30_000
const MAX_FRAME_BYTES = 128 * 1024 * 1024 // Up to an 8K display.
const MAX_QUEUED_BYTES = 2 * MAX_FRAME_BYTES
const MAX_QUEUED_FRAMES = 8

let order: ScreenshotFrame['order'] | undefined
function pixelOrder(): ScreenshotFrame['order'] {
  if (order) return order
  // Probe Skia's platform-dependent N32 layout once with a single opaque red pixel.
  const red = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4XmP4z8DwHwAFAAH/NQZ7kgAAAABJRU5ErkJggg=='
  const pixel = nativeImage.createFromBuffer(Buffer.from(red, 'base64')).toBitmap()
  if (pixel.equals(Buffer.from([0, 0, 255, 255]))) order = 'bgra'
  else if (pixel.equals(Buffer.from([255, 0, 0, 255]))) order = 'rgba'
  else throw new Error('unsupported screenshot pixel format')
  return order
}

// ImageSkia truncates physical dimensions to integer DIPs, using a float scale.
// At 2x, for example, a logical width of 50 can mean either 100 or 101 pixels.
function pixelSizes(dips: number, scale: number): number[] {
  const sizes: number[] = []
  const last = Math.ceil((dips + 1) * scale)
  if (!Number.isSafeInteger(last)) throw new Error('invalid screenshot size')
  for (let pixels = Math.max(1, Math.floor(dips * scale)); pixels <= last; pixels++) {
    // Match the native float division even at fractional scales such as 1.2x.
    if (Math.floor(Math.fround(pixels / scale)) === dips) sizes.push(pixels)
  }
  if (!sizes.length) throw new Error('invalid screenshot size')
  return sizes
}

function inspectFrame(image: NativeImage, maxBytes: number) {
  const scales = image.getScaleFactors()
  const scaleFactor = scales.includes(1) ? 1 : scales[0]
  if (!Number.isFinite(scaleFactor) || scaleFactor <= 0 || scaleFactor > 8) {
    throw new Error('invalid screenshot scale')
  }
  const size = image.getSize(scaleFactor)
  if (![size.width, size.height].every((n) => Number.isSafeInteger(n) && n > 0)) {
    throw new Error('invalid screenshot size')
  }

  const widths = pixelSizes(size.width, scaleFactor)
  const heights = pixelSizes(size.height, scaleFactor)
  const bytes = Math.max(...widths) * Math.max(...heights) * 4
  if (bytes > MAX_FRAME_BYTES) throw new Error('screenshot bitmap is too large')
  return { image, scaleFactor, widths, heights, bytes, maxBytes }
}

type Source = ReturnType<typeof inspectFrame>

// Only make the native copy when a worker is ready. Queued cancellations never need one.
function readFrame({ image, scaleFactor, widths, heights, maxBytes }: Source): ScreenshotFrame {
  const bitmap = image.toBitmap({ scaleFactor })
  // Use the actual pixel count to recover the stride. Never guess or crop.
  let width = 0
  let height = 0
  for (const w of widths) {
    const h = bitmap.byteLength / (4 * w)
    if (heights.includes(h)) {
      if (width) throw new Error('ambiguous screenshot dimensions')
      width = w
      height = h
    }
  }
  if (!width) throw new Error('invalid screenshot bitmap length')

  // toBitmap normally owns its buffer. Never transfer a Node slab or unrelated bytes from a slice.
  const pixels =
    bitmap.buffer instanceof ArrayBuffer &&
    bitmap.buffer.byteLength === bitmap.byteLength &&
    !isMarkedAsUntransferable(bitmap.buffer)
      ? bitmap.buffer
      : new Uint8Array(bitmap).buffer
  return {
    pixels,
    width,
    height,
    order: pixelOrder(),
    maxBytes,
    maxLongSide: SCREENSHOT_MAX_LONG_SIDE,
    maxPixels: SCREENSHOT_MAX_PIXELS,
  }
}

interface Job {
  signal: AbortSignal
  abort: () => void
  resolve: (data: string) => void
  reject: (error: unknown) => void
}

interface Slot {
  worker: Worker
  job?: Job
  idle?: NodeJS.Timeout
  stopping: boolean
}

const slots = new Set<Slot>()
const queue: Array<{ job: Job; source: Source }> = []

function takeJob(slot: Slot): Job | undefined {
  const job = slot.job
  slot.job = undefined
  job?.signal.removeEventListener('abort', job.abort)
  return job
}

// Count a terminating worker against the cap until exit. A late message cannot
// complete another capture, even when many cancellations arrive together.
function stop(slot: Slot, error?: Error): void {
  if (slot.stopping) return
  slot.stopping = true
  clearTimeout(slot.idle)
  takeJob(slot)?.reject(error)
  void slot.worker.terminate()
}

function spawn(): Slot {
  // Node runs the TypeScript source directly in tests. electron-vite puts both JS entries in out/main.
  const worker = new Worker(join(import.meta.dirname, 'browser-screenshot-worker' + extname(import.meta.filename)))
  const slot: Slot = { worker, stopping: false }
  slots.add(slot)
  worker.on('message', (reply: ScreenshotReply) => {
    const job = takeJob(slot)
    if (!job) return
    if ('error' in reply) job.reject(new Error(reply.error))
    else job.resolve(reply.data)
    worker.unref()
    slot.idle = setTimeout(() => stop(slot), IDLE_MS)
    slot.idle.unref()
    dispatch()
  })
  worker.on('error', () => stop(slot, new Error('screenshot worker failed')))
  worker.on('messageerror', () => stop(slot, new Error('invalid screenshot worker message')))
  worker.on('exit', () => {
    clearTimeout(slot.idle)
    takeJob(slot)?.reject(new Error('screenshot worker exited unexpectedly'))
    slots.delete(slot)
    dispatch()
  })
  return slot
}

function dispatch(): void {
  while (queue.length) {
    let slot = [...slots].find((s) => !s.job && !s.stopping)
    if (!slot && slots.size >= WORKERS) return
    const { job, source } = queue.shift()!
    let frame: ScreenshotFrame
    try {
      frame = readFrame(source)
    } catch (error) {
      job.signal.removeEventListener('abort', job.abort)
      job.reject(error)
      continue
    }
    try {
      slot ??= spawn()
      clearTimeout(slot.idle)
      slot.job = job
      slot.worker.ref()
      slot.worker.postMessage(frame, [frame.pixels])
    } catch {
      const error = new Error('could not start screenshot encoding')
      if (slot) stop(slot, error)
      else {
        job.signal.removeEventListener('abort', job.abort)
        job.reject(error)
      }
    }
  }
}

export function encodeScreenshot(image: NativeImage, maxBytes: number, signal: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted()
    if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) throw new Error('invalid screenshot byte limit')
    if (queue.length >= MAX_QUEUED_FRAMES) throw new Error('screenshot queue is full')
    const source = inspectFrame(image, maxBytes)
    const queued = queue.reduce((bytes, entry) => bytes + entry.source.bytes, 0)
    if (queued + source.bytes > MAX_QUEUED_BYTES) throw new Error('screenshot queue is full')
    const abort = () => {
      const slot = [...slots].find((s) => s.job === job)
      if (slot) stop(slot, signal.reason)
      else {
        const index = queue.findIndex((entry) => entry.job === job)
        if (index >= 0) queue.splice(index, 1)
        reject(signal.reason)
      }
    }
    const job: Job = { signal, abort, resolve, reject }
    signal.addEventListener('abort', abort, { once: true })
    queue.push({ job, source })
    dispatch()
  })
}
