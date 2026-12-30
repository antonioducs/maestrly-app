import { clipPersistedToolOutput, MAX_PERSISTED_TOOL_OUTPUT_CHARS } from '../message'

/** One root turn. Only command stdout/stderr snapshots can supersede each other. */
export function createCommandOutputBatcher(publish: (id: string, output: string) => void) {
  const open = new Map<string, string>()
  const pending = new Map<string, string>()
  let timer: NodeJS.Timeout | undefined

  const flush = (): void => {
    if (timer) {
      clearTimeout(timer)
      timer = undefined
    }
    if (!pending.size) return
    for (const [id, delta] of pending) {
      pending.delete(id)
      const output = clipPersistedToolOutput(open.get(id)! + delta)
      open.set(id, output)
      publish(id, output)
    }
  }

  return {
    start(id: string): void {
      if (!open.has(id)) open.set(id, '')
    },
    push(id: string, delta: string): void {
      const previous = open.get(id)
      if (previous === undefined || !delta) return
      const batch = (pending.get(id) ?? '') + delta
      // Bound even a synchronous burst. Middle clipping keeps a fixed head and the latest
      // tail, so clipping a full batch is equivalent to clipping after each append.
      if (batch.length >= MAX_PERSISTED_TOOL_OUTPUT_CHARS) {
        open.set(id, clipPersistedToolOutput(previous + batch))
        pending.set(id, '')
      } else {
        pending.set(id, batch)
      }
      // First output is immediate and cannot jump ahead of another command's pending output.
      if (!previous) flush()
      else if (!timer) {
        timer = setTimeout(flush, 40)
        timer.unref()
      }
    },
    flush,
    finish(id: string): string {
      flush()
      const output = open.get(id)
      open.delete(id)
      return output ?? ''
    },
    openIds: () => open.keys(),
    dispose(): void {
      flush()
      open.clear()
    },
  }
}
