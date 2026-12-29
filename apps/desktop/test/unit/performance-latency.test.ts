import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  rendererTimings,
  resetRendererTimings,
  startRendererLatency,
  stopRendererLatency,
} from '../../src/renderer/lib/performance-latency'

type Entry = { startTime: number; duration: number; processingStart?: number; name?: string }

class Observer {
  static supportedEntryTypes = ['event', 'longtask']
  static instances = new Map<string, Observer>()
  pending: Entry[] = []
  durationThreshold?: number
  disconnect = vi.fn()

  constructor(readonly callback: (list: { getEntries(): Entry[] }) => void) {}

  observe(options: { type: string; durationThreshold?: number }) {
    Observer.instances.set(options.type, this)
    this.durationThreshold = options.durationThreshold
  }

  takeRecords() {
    return this.pending.splice(0)
  }
}

afterEach(() => {
  stopRendererLatency()
  Observer.instances.clear()
  vi.unstubAllGlobals()
})

describe('local renderer latency', () => {
  it('aggregates only input delays and task durations, draining pending entries once', () => {
    vi.stubGlobal('PerformanceObserver', Observer)
    startRendererLatency()
    const input = Observer.instances.get('event')!
    const tasks = Observer.instances.get('longtask')!
    startRendererLatency()
    expect(input.durationThreshold).toBe(16)
    input.callback({
      getEntries: () => [
        { startTime: 10, processingStart: 23.0000001, duration: 200, name: 'private' },
        { startTime: 11, duration: 25 },
      ],
    })
    tasks.pending.push({ startTime: 20, duration: 83 })
    const snapshot = rendererTimings()
    expect(snapshot.uiInputDelay).toEqual({
      count: 1,
      percentileSampleCount: 1,
      p50Ms: 13,
      p95Ms: 13,
      p99Ms: 13,
      maxMs: 13,
    })
    expect(snapshot.uiLongTask).toMatchObject({ count: 1, maxMs: 83 })
    expect(rendererTimings()).toEqual(snapshot)
    stopRendererLatency()
    expect(input.disconnect).toHaveBeenCalledOnce()
    expect(tasks.disconnect).toHaveBeenCalledOnce()
    expect(rendererTimings()).toEqual({ uiInputDelay: null, uiLongTask: null })
  })

  it('drops queued entries and delayed deliveries from before reset', () => {
    vi.stubGlobal('PerformanceObserver', Observer)
    vi.stubGlobal('performance', { now: () => 100 })
    startRendererLatency()
    const tasks = Observer.instances.get('longtask')!
    tasks.pending.push({ startTime: 10, duration: 55 })
    rendererTimings()
    tasks.pending.push({ startTime: 20, duration: 75 })
    resetRendererTimings()
    expect(rendererTimings().uiLongTask).toMatchObject({ count: 0, maxMs: null })
    tasks.callback({
      getEntries: () => [
        { startTime: 90, duration: 150 },
        { startTime: 101, duration: 60 },
      ],
    })
    expect(rendererTimings().uiLongTask).toMatchObject({ count: 1, maxMs: 60 })
  })

  it('tolerates missing observers or one rejected entry type', () => {
    vi.stubGlobal('PerformanceObserver', undefined)
    startRendererLatency()
    resetRendererTimings()
    expect(rendererTimings()).toEqual({ uiInputDelay: null, uiLongTask: null })
    vi.stubGlobal(
      'PerformanceObserver',
      class extends Observer {
        observe(options: { type: string }) {
          if (options.type === 'event') throw new Error('unsupported')
          super.observe(options)
        }
      }
    )
    startRendererLatency()
    expect(rendererTimings()).toMatchObject({ uiInputDelay: null, uiLongTask: { count: 0 } })
  })
})
