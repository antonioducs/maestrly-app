import { parentPort } from 'node:worker_threads'
import { PNG } from 'pngjs'

export interface ScreenshotFrame {
  pixels: ArrayBuffer
  width: number
  height: number
  order: 'bgra' | 'rgba'
  maxBytes: number
  maxLongSide: number
  maxPixels: number
}

export type ScreenshotReply = { data: string } | { error: string }

// NativeImage.toBitmap returns premultiplied N32. Average in that space so transparent
// edges don't bleed into neighboring pixels, then convert to straight RGBA for PNG.
function rgba(frame: ScreenshotFrame, width: number, height: number): Uint8ClampedArray {
  const src = new Uint8Array(frame.pixels)
  const dst = new Uint8ClampedArray(width * height * 4)
  const red = frame.order === 'bgra' ? 2 : 0
  const blue = 2 - red
  if (width === frame.width && height === frame.height) {
    for (let i = 0; i < src.length; i += 4) {
      const alpha = src[i + 3]
      const factor = alpha ? 255 / alpha : 0
      dst[i] = src[i + red] * factor
      dst[i + 1] = src[i + 1] * factor
      dst[i + 2] = src[i + blue] * factor
      dst[i + 3] = alpha
    }
    return dst
  }

  // Each destination pixel integrates its exact rectangle in the original frame.
  const dx = frame.width / width
  const dy = frame.height / height
  let offset = 0
  for (let y = 0; y < height; y++) {
    const top = y * dy
    const bottom = Math.min(frame.height, (y + 1) * dy)
    for (let x = 0; x < width; x++) {
      const left = x * dx
      const right = Math.min(frame.width, (x + 1) * dx)
      let r = 0
      let g = 0
      let b = 0
      let a = 0
      for (let sy = Math.floor(top); sy < bottom; sy++) {
        const overlap = Math.min(bottom, sy + 1) - Math.max(top, sy)
        for (let sx = Math.floor(left); sx < right; sx++) {
          const weight = overlap * (Math.min(right, sx + 1) - Math.max(left, sx))
          const i = (sy * frame.width + sx) * 4
          r += src[i + red] * weight
          g += src[i + 1] * weight
          b += src[i + blue] * weight
          a += src[i + 3] * weight
        }
      }
      const factor = a ? 255 / a : 0
      dst[offset++] = r * factor
      dst[offset++] = g * factor
      dst[offset++] = b * factor
      dst[offset++] = a / (dx * dy)
    }
  }
  return dst
}

// PNG RGB omits a redundant channel only when every pixel is fully opaque.
// pngjs would composite partial alpha against a background in RGB mode.
function colorType(data: Buffer): 2 | 6 {
  for (let i = 3; i < data.length; i += 4) {
    if (data[i] !== 255) return 6
  }
  return 2
}

function encodeFrame(frame: ScreenshotFrame): string {
  const { width, height, maxLongSide, maxPixels, maxBytes } = frame
  let scale = Math.min(1, maxLongSide / Math.max(width, height), Math.sqrt(maxPixels / (width * height)))
  for (let attempt = 0; attempt <= 5; attempt++) {
    let w = Math.max(1, Math.round(width * scale))
    let h = Math.max(1, Math.round(height * scale))
    // Rounding may exceed the area budget by a thin row or column.
    if (w * h > maxPixels) {
      w = Math.floor(width * scale)
      h = Math.floor(height * scale)
    }
    const data = Buffer.from(rgba(frame, w, h).buffer)
    // The sync API only reads the bitmap fields. Constructing a PNG stream also allocates
    // a second bitmap and an unused deflater. Sub filters each row without trying five predictors.
    const image: Pick<PNG, 'width' | 'height' | 'data'> = { width: w, height: h, data }
    const png = PNG.sync.write(image as PNG, {
      colorType: colorType(data),
      filterType: 1,
      deflateStrategy: 0,
      deflateLevel: 6,
    })
    if (png.byteLength <= maxBytes) return png.toString('base64')
    if (scale <= 0.05 || (w === 1 && h === 1)) break
    // Estimate the next area from measured bytes with headroom for varying PNG density.
    scale *= Math.sqrt(maxBytes / png.byteLength) * 0.85
  }
  throw new Error('could not reduce the screenshot below the model byte limit')
}

parentPort?.on('message', (frame: ScreenshotFrame) => {
  let reply: ScreenshotReply
  try {
    reply = { data: encodeFrame(frame) }
  } catch (error) {
    reply = { error: error instanceof Error ? error.message : 'could not encode screenshot' }
  }
  parentPort?.postMessage(reply)
})
