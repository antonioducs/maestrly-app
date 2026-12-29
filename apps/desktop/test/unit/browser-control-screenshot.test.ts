import { nativeImage, type NativeImage, type WebContents } from 'electron'
import { PNG } from 'pngjs'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import * as bc from '../../src/main/browser-control'
import { MAX_EPHEMERAL_IMAGE_BYTES, decodedBase64ByteSize } from '../../src/main/chat/tool-output'

// Only the Electron boundary is stubbed. Run the real encoder in Node worker threads.
function frame(width = 1, height = 1, bitmap = Buffer.alloc(width * height * 4, 255), scale = 1) {
  return {
    isEmpty: () => false,
    getScaleFactors: () => [scale],
    getSize: vi.fn(() => ({ width: Math.floor(width / scale), height: Math.floor(height / scale) })),
    toBitmap: vi.fn(() => bitmap),
    toPNG: vi.fn(() => {
      throw new Error('unexpected main-thread PNG encoding')
    }),
  }
}

function makeWebContents(image = frame()) {
  const sendCommand = vi.fn()
  const beginFrameSubscription = vi.fn((_onlyDirty: boolean, callback: (value: typeof image) => void) => {
    queueMicrotask(() => callback(image))
  })
  const endFrameSubscription = vi.fn()
  const invalidate = vi.fn()
  const wc = {
    debugger: { sendCommand },
    beginFrameSubscription,
    endFrameSubscription,
    invalidate,
  } as unknown as WebContents
  return { wc, sendCommand, beginFrameSubscription, endFrameSubscription, invalidate }
}

function png(data: string) {
  expect(decodedBase64ByteSize(data)).toBeLessThanOrEqual(MAX_EPHEMERAL_IMAGE_BYTES)
  return PNG.sync.read(Buffer.from(data, 'base64'), { checkCRC: true })
}

describe('browser-control screenshot', () => {
  beforeAll(() => {
    vi.spyOn(nativeImage, 'createFromBuffer').mockReturnValue(frame(1, 1, Buffer.from([0, 0, 255, 255])) as never)
  })
  afterAll(() => vi.restoreAllMocks())

  it('returns a recoverable error when Chromium does not respond to capture', async () => {
    const { wc, beginFrameSubscription, endFrameSubscription } = makeWebContents()
    beginFrameSubscription.mockImplementation(() => {})

    await expect(bc.screenshot(wc, { timeoutMs: 20 })).rejects.toThrow(
      'browser frame capture exceeded 20 ms without a browser response; try again.'
    )
    expect(endFrameSubscription).toHaveBeenCalledOnce()
  })

  it('immediately cancels screenshot waiting when the turn is interrupted', async () => {
    const { wc, beginFrameSubscription, endFrameSubscription } = makeWebContents()
    beginFrameSubscription.mockImplementation(() => {})
    const controller = new AbortController()
    const capture = bc.screenshot(wc, { signal: controller.signal })
    controller.abort()

    await expect(capture).rejects.toThrow('browser frame capture cancelled.')
    expect(endFrameSubscription).toHaveBeenCalledOnce()
  })

  it('ignores late frames after the deadline without starting an orphaned capture', async () => {
    const { wc, beginFrameSubscription, endFrameSubscription, sendCommand } = makeWebContents()
    beginFrameSubscription.mockImplementation(() => {})
    await expect(bc.screenshot(wc, { timeoutMs: 20 })).rejects.toThrow(/exceeded 20 ms/)
    const late = frame()
    beginFrameSubscription.mock.calls[0][1](late)
    await Promise.resolve()

    expect(late.toBitmap).not.toHaveBeenCalled()
    expect(endFrameSubscription).toHaveBeenCalledOnce()
    expect(sendCommand).not.toHaveBeenCalled()
  })

  it('uses the owner-provided surface without a parallel subscription and transfers its bitmap', async () => {
    const { wc, beginFrameSubscription, sendCommand } = makeWebContents()
    const pixels = Buffer.alloc(4, 255)
    const image = frame(1, 1, pixels)
    const captureFrame = vi.fn(async () => image as unknown as NativeImage)
    const result = png(await bc.screenshot(wc, { captureFrame }))

    expect([...result.data]).toEqual([255, 255, 255, 255])
    expect(pixels.buffer.byteLength).toBe(0)
    expect(image.toPNG).not.toHaveBeenCalled()
    expect(captureFrame).toHaveBeenCalledWith(expect.any(AbortSignal))
    expect(beginFrameSubscription).not.toHaveBeenCalled()
    expect(sendCommand).not.toHaveBeenCalled()
  })

  it('converts premultiplied BGRA to straight RGBA and leaves unrelated slab bytes alone', async () => {
    const slab = Buffer.from([42, 7, 18, 255, 255, 32, 64, 128, 128, 0, 0, 0, 0, 99])
    const image = frame(3, 1, slab.subarray(1, -1))
    const { wc, sendCommand, beginFrameSubscription, endFrameSubscription, invalidate } = makeWebContents(image)
    const result = png(await bc.screenshot(wc))

    expect([result.width, result.height]).toEqual([3, 1])
    expect(result.colorType).toBe(6)
    expect([...result.data]).toEqual([255, 18, 7, 255, 255, 128, 64, 128, 0, 0, 0, 0])
    expect(slab[0]).toBe(42)
    expect(slab.at(-1)).toBe(99)
    expect(image.toPNG).not.toHaveBeenCalled()
    expect(beginFrameSubscription).toHaveBeenCalledOnce()
    expect(invalidate).toHaveBeenCalledOnce()
    expect(endFrameSubscription).toHaveBeenCalledOnce()
    expect(sendCommand).not.toHaveBeenCalled()
  })

  it.each([1.25, 1.5, 2, 3])('preserves physical pixels for odd dimensions at %sx', async (scale) => {
    const pixels = Buffer.alloc(101 * 77 * 4, 255)
    pixels.set([0, 0, 255, 255], 101 * 4)
    const image = frame(101, 77, pixels, scale)
    const result = png(await bc.screenshot(makeWebContents(image).wc))
    expect(image.getSize).toHaveBeenCalledWith(scale)
    expect(image.toBitmap).toHaveBeenCalledWith({ scaleFactor: scale })
    expect([result.width, result.height]).toEqual([101, 77])
    expect([...result.data.slice(404, 408)]).toEqual([255, 0, 0, 255])
  })

  it('matches Electron float rounding at fractional scale boundaries', async () => {
    // At 1.2x Electron reports a 600px row as 499 DIPs, not 500.
    const image = frame(600, 120, undefined, Math.fround(1.2))
    image.getSize.mockReturnValue({ width: 499, height: 99 })
    const result = png(await bc.screenshot(makeWebContents(image).wc))
    expect([result.width, result.height]).toEqual([600, 120])
  })

  it('reduces a noisy frame larger than 16 MiB to fit a tighter byte limit proportionally', async () => {
    const pixels = Buffer.alloc(2400 * 1800 * 4)
    // Reproducible opaque noise to exercise real PNG byte pressure.
    let seed = 42
    for (let i = 0; i < pixels.length; i += 4) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
      pixels.writeUInt32LE(0xff000000 + (seed >>> 8), i)
    }
    expect(pixels.length).toBeGreaterThan(MAX_EPHEMERAL_IMAGE_BYTES)
    const { wc } = makeWebContents(frame(2400, 1800, pixels))
    const maxBytes = 256 * 1024
    const data = await bc.screenshot(wc, { maxBytes })
    const result = png(data)
    expect(decodedBase64ByteSize(data)).toBeLessThanOrEqual(maxBytes)
    expect(result.width).toBeLessThan(2400)
    expect(result.width / result.height).toBeCloseTo(4 / 3, 2)
  }, 15_000)

  it.each([
    [6000, 1200, 512],
    [10_000, 500, 128],
  ])('keeps both edges of a compressible %i × %i frame', async (width, height, h) => {
    const pixels = Buffer.alloc(width * height * 4)
    for (let y = 0; y < height; y++) {
      pixels.fill(Buffer.from([0, 0, 255, 255]), y * width * 4, (y * width + 8) * 4)
      pixels.fill(Buffer.from([255, 0, 0, 255]), ((y + 1) * width - 8) * 4, (y + 1) * width * 4)
    }
    const { wc, sendCommand } = makeWebContents(frame(width, height, pixels))
    const result = png(await bc.screenshot(wc))
    expect([result.width, result.height]).toEqual([2560, h])
    expect([...result.data.slice(0, 4)]).toEqual([255, 0, 0, 255])
    expect([...result.data.slice(-4)]).toEqual([0, 0, 255, 255])
    expect(sendCommand).not.toHaveBeenCalled()
  })

  it('averages premultiplied colors before converting transparent edges to straight alpha', async () => {
    const pixels = Buffer.alloc(5120 * 4)
    pixels.set([0, 0, 255, 255])
    const result = png(await bc.screenshot(makeWebContents(frame(5120, 1, pixels)).wc))
    expect(result.width).toBe(2560)
    expect([...result.data.slice(0, 4)]).toEqual([255, 0, 0, 128])
  })

  it('retries from the same bitmap when the first byte estimate is still too large', async () => {
    const image = frame(64, 64)
    // The PNG headers dominate at this size, so the first area estimate still exceeds the limit.
    const data = await bc.screenshot(makeWebContents(image).wc, { maxBytes: 85 })
    const result = png(data)
    expect(result.width).toBeLessThan(36)
    expect(result.width).toBe(result.height)
    expect(decodedBase64ByteSize(data)).toBeLessThanOrEqual(85)
    expect(image.toBitmap).toHaveBeenCalledOnce()
  })

  it('respects the pixel limit even when both dimensions are below 2560', async () => {
    const result = png(await bc.screenshot(makeWebContents(frame(2500, 2000)).wc))
    expect(result.width * result.height).toBeLessThanOrEqual(bc.SCREENSHOT_MAX_PIXELS)
    expect(result.width / result.height).toBeCloseTo(1.25, 3)
  })

  it('rejects impossible budgets, invalid geometry and inconsistent or ambiguous strides', async () => {
    await expect(bc.screenshot(makeWebContents(frame(0, 4)).wc)).rejects.toThrow('invalid screenshot size')
    await expect(bc.screenshot(makeWebContents(frame(1, 1, undefined, NaN)).wc)).rejects.toThrow(
      'invalid screenshot scale'
    )
    const oversized = frame(10_000, 10_000, Buffer.alloc(0))
    await expect(bc.screenshot(makeWebContents(oversized).wc)).rejects.toThrow('bitmap is too large')
    expect(oversized.toBitmap).not.toHaveBeenCalled()
    await expect(bc.screenshot(makeWebContents(frame(4, 4, Buffer.alloc(63))).wc)).rejects.toThrow('bitmap length')
    await expect(bc.screenshot(makeWebContents(frame(101, 100, undefined, 2)).wc)).rejects.toThrow('ambiguous')
    await expect(bc.screenshot(makeWebContents().wc, { maxBytes: NaN })).rejects.toThrow(
      'invalid screenshot byte limit'
    )
    await expect(bc.screenshot(makeWebContents().wc, { maxBytes: 1 })).rejects.toThrow(
      'serializing browser screenshot as PNG failed: could not reduce the screenshot below the model byte limit'
    )
  })
})
