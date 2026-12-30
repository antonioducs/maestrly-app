import { Worker } from 'node:worker_threads'
import { nativeImage, type NativeImage, type WebContents } from 'electron'
import { PNG } from 'pngjs'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { screenshot, type ScreenshotOptions } from '../../src/main/browser-control'
import { encodeScreenshot } from '../../src/main/browser-screenshot'

function image(red: number): NativeImage {
  return {
    isEmpty: () => false,
    getScaleFactors: () => [1],
    getSize: () => ({ width: 1, height: 1 }),
    toBitmap: () => Buffer.from([red, 0, 32, 255]),
  } as unknown as NativeImage
}

function shot(red: number, options?: ScreenshotOptions) {
  return screenshot({} as WebContents, { captureFrame: async () => image(red), ...options })
}

function pixel(data: string) {
  return [...PNG.sync.read(Buffer.from(data, 'base64'), { checkCRC: true }).data]
}

function observeWorkers() {
  return vi.spyOn(Worker.prototype, 'postMessage')
}

describe('browser screenshot worker pool', () => {
  let sent: ReturnType<typeof observeWorkers>
  const workers = () => sent.mock.contexts.filter((w) => w instanceof Worker)
  beforeEach(() => {
    // Exercise the other possible N32 layout.
    vi.spyOn(nativeImage, 'createFromBuffer').mockReturnValue({
      toBitmap: () => Buffer.from([255, 0, 0, 255]),
    } as never)
    sent = observeWorkers()
  })
  afterEach(async () => {
    vi.useRealTimers()
    await Promise.all([...new Set(workers())].map((worker) => worker.terminate()))
    vi.restoreAllMocks()
  })

  it('compresses a noisy gradient near the native PNG size without changing any pixels', async () => {
    const width = 1000
    const height = 800
    const rgba = new Uint8ClampedArray(width * height * 4)
    let seed = 6723
    let offset = 0
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
        const noise = (seed >>> 24) & 31
        rgba[offset++] = (200 * x) / width + noise
        rgba[offset++] = (200 * y) / height + noise
        rgba[offset++] = 100 + noise
        rgba[offset++] = 255
      }
    }
    const gradient = image(0)
    vi.spyOn(gradient, 'getSize').mockReturnValue({ width, height })
    vi.spyOn(gradient, 'toBitmap').mockReturnValue(Buffer.from(rgba))
    const encoded = await shot(0, { captureFrame: async () => gradient })
    const bytes = Buffer.from(encoded, 'base64')
    // Electron produced ~1.06 MB on Linux. Allow zlib variation, but catch unfiltered output (~1.81 MB).
    expect(bytes.length).toBeLessThan(1_200_000)
    const decoded = PNG.sync.read(bytes)
    expect([decoded.width, decoded.height, decoded.colorType]).toEqual([width, height, 2])
    expect(decoded.data.equals(Buffer.from(rgba.buffer))).toBe(true)
  })

  it('reuses two workers for concurrent captures without crossing replies or errors', async () => {
    const jobs = [shot(11), shot(22), shot(33, { maxBytes: 1 }), shot(44)]
    await Promise.resolve()
    expect(sent).toHaveBeenCalledTimes(2)
    const results = await Promise.allSettled(jobs)
    expect(results.map((r) => (r.status === 'fulfilled' ? pixel(r.value) : r.reason.message))).toEqual([
      [11, 0, 32, 255],
      [22, 0, 32, 255],
      'serializing browser screenshot as PNG failed: could not reduce the screenshot below the model byte limit',
      [44, 0, 32, 255],
    ])
    expect(new Set(workers()).size).toBe(2)
    expect(sent).toHaveBeenCalledTimes(4)
  })

  it('cancels a queued job and an active worker independently and ignores late replies', async () => {
    const active = new AbortController()
    const queued = new AbortController()
    const first = shot(1, { signal: active.signal })
    const second = shot(2)
    const third = shot(3, { signal: queued.signal })
    const fourth = shot(4)
    await Promise.resolve()
    const worker = workers()[0]
    const terminate = vi.spyOn(worker, 'terminate')
    queued.abort()
    active.abort()
    expect(terminate).toHaveBeenCalledOnce()
    worker.emit('message', { data: 'late' })
    await Promise.all(
      [first, third].map((job) => expect(job).rejects.toThrow('serializing browser screenshot as PNG cancelled.'))
    )
    expect(pixel(await second)).toEqual([2, 0, 32, 255])
    expect(pixel(await fourth)).toEqual([4, 0, 32, 255])
    expect(sent).toHaveBeenCalledTimes(3)
  })

  it('includes queue time and encoding in the operation deadline', async () => {
    vi.useFakeTimers()
    const active = shot(1, { timeoutMs: 20 })
    const other = shot(2)
    const queued = shot(3, { timeoutMs: 20 })
    await Promise.resolve()
    vi.advanceTimersByTime(20)
    await Promise.all(
      [active, queued].map((job) =>
        expect(job).rejects.toThrow(
          'serializing browser screenshot as PNG exceeded 20 ms without a browser response; try again.'
        )
      )
    )
    expect(pixel(await other)).toEqual([2, 0, 32, 255])
    expect(sent).toHaveBeenCalledTimes(2)
  })

  it('limits pending work and immediately frees a cancelled queue position', async () => {
    const controller = new AbortController()
    const active = [shot(2), shot(3)]
    const waiting = shot(1, { signal: controller.signal })
    const queued = Array.from({ length: 7 }, (_, index) => shot(index + 4))
    const overflow = shot(11)
    await Promise.resolve()
    expect(sent).toHaveBeenCalledTimes(2)
    controller.abort()
    await expect(waiting).rejects.toThrow('cancelled')
    await expect(overflow).rejects.toThrow('queue is full')
    const results = await Promise.all([...active, ...queued, shot(12)])
    expect(results.map((r) => pixel(r)[0])).toEqual([2, 3, 4, 5, 6, 7, 8, 9, 10, 12])
  })

  it('bounds queued bytes before copying any waiting bitmap', async () => {
    const active = [shot(1), shot(2)]
    const controller = new AbortController()
    const large = image(3)
    vi.spyOn(large, 'getSize').mockReturnValue({ width: 8192, height: 4096 })
    const read = vi.spyOn(large, 'toBitmap')
    const enqueue = () => shot(3, { signal: controller.signal, captureFrame: async () => large })
    const waiting = [enqueue(), enqueue()]
    await expect(enqueue()).rejects.toThrow('queue is full')
    controller.abort()
    await Promise.all(waiting.map((job) => expect(job).rejects.toThrow('cancelled')))
    await Promise.all(active)
    expect(read).not.toHaveBeenCalled()
  })

  it('recovers from an unexpected exit while another worker and a queued job stay live', async () => {
    // Hold the first request until termination so even an unusually fast reply cannot win the race.
    sent.mockImplementationOnce(() => {})
    const crashed = shot(1)
    const other = shot(2)
    const queued = shot(3)
    await Promise.resolve()
    const crash = expect(crashed).rejects.toThrow('worker exited unexpectedly')
    await workers()[0].terminate()
    await crash
    expect(pixel(await other)).toEqual([2, 0, 32, 255])
    expect(pixel(await queued)).toEqual([3, 0, 32, 255])
  })

  it('survives transfer failures and retires idle workers', async () => {
    vi.useFakeTimers()
    sent.mockImplementationOnce(() => {
      throw new Error('failed to transfer')
    })
    await expect(shot(1)).rejects.toThrow('could not start screenshot encoding')
    expect(pixel(await shot(2))).toEqual([2, 0, 32, 255])
    const idle = workers()[1]
    const terminate = vi.spyOn(idle, 'terminate')
    vi.advanceTimersByTime(30_000)
    expect(terminate).toHaveBeenCalledOnce()
    expect(pixel(await shot(3))).toEqual([3, 0, 32, 255])
    expect(workers()[2]).not.toBe(idle)
  })

  it('does not touch the bitmap or start a worker for an already cancelled request', async () => {
    const frame = image(1)
    const read = vi.spyOn(frame, 'toBitmap')
    await expect(encodeScreenshot(frame, 1000, AbortSignal.abort())).rejects.toMatchObject({ name: 'AbortError' })
    expect(read).not.toHaveBeenCalled()
    expect(sent).not.toHaveBeenCalled()
  })
})
