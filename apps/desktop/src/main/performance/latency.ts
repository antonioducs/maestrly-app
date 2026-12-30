import { DurationSamples } from '../../shared/performance'

const operations = {
  screenshotCapture: new DurationSamples(),
  screenshotEncode: new DurationSamples(),
  chatPersist: new DurationSamples(),
}

export function recordOperationDuration(name: keyof typeof operations, durationMs: number): void {
  operations[name].record(durationMs)
}

const SAMPLE_INTERVAL_MS = 100
const STALL_THRESHOLD_MS = 50
const stalls = new DurationSamples()
let timer: ReturnType<typeof setInterval> | undefined
let previousTick = 0

/** Estimate stalls by how late a tick arrives, counting a blocked interval only once. */
export function startEventLoopSampler(): void {
  if (timer) return
  previousTick = performance.now()
  timer = setInterval(() => {
    const now = performance.now()
    const delay = now - previousTick - SAMPLE_INTERVAL_MS
    previousTick = now
    if (delay >= STALL_THRESHOLD_MS) stalls.record(delay)
  }, SAMPLE_INTERVAL_MS)
  timer.unref()
}

export function stopEventLoopSampler(): void {
  clearInterval(timer)
  timer = undefined
}

export function mainTimings() {
  return {
    mainEventLoopStall: stalls.snapshot(),
    screenshotCapture: operations.screenshotCapture.snapshot(),
    screenshotEncode: operations.screenshotEncode.snapshot(),
    chatPersist: operations.chatPersist.snapshot(),
  }
}

export function resetMainTimings(): void {
  previousTick = performance.now()
  stalls.reset()
  for (const samples of Object.values(operations)) samples.reset()
}
