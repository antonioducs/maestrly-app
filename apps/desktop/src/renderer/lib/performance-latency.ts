import { DurationSamples } from '../../shared/performance'

function observe(type: 'event' | 'longtask') {
  const samples = new DurationSamples()
  let since = 0
  function record(entries: PerformanceEntry[]): void {
    for (const entry of entries) {
      // Event Timing entries can arrive after the next paint, including across a reset.
      if (entry.startTime < since) continue
      samples.record(
        type === 'event' ? (entry as PerformanceEventTiming).processingStart - entry.startTime : entry.duration
      )
    }
  }

  try {
    if (!globalThis.PerformanceObserver?.supportedEntryTypes?.includes(type)) return null
    const observer = new PerformanceObserver((list) => record(list.getEntries()))
    // Chromium's minimum Event Timing threshold is 16 ms of total event duration.
    const options = type === 'event' ? { type, durationThreshold: 16 } : { type }
    observer.observe(options)
    return {
      snapshot() {
        record(observer.takeRecords())
        return samples.snapshot()
      },
      reset() {
        since = performance.now()
        observer.takeRecords()
        samples.reset()
      },
      disconnect: () => observer.disconnect(),
    }
  } catch {
    // A browser may advertise an entry type but reject the observation options.
    return null
  }
}

let input: ReturnType<typeof observe> = null
let tasks: ReturnType<typeof observe> = null

/** Primary window only. Observation is independent of React mounts and never crosses the bridge. */
export function startRendererLatency(): void {
  input ??= observe('event')
  tasks ??= observe('longtask')
}

export function stopRendererLatency(): void {
  input?.disconnect()
  tasks?.disconnect()
  input = null
  tasks = null
}

export function rendererTimings() {
  return {
    uiInputDelay: input?.snapshot() ?? null,
    uiLongTask: tasks?.snapshot() ?? null,
  }
}

export function resetRendererTimings(): void {
  input?.reset()
  tasks?.reset()
}
