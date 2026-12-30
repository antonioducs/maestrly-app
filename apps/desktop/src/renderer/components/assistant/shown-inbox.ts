/**
 * The main process says once that it showed the window, as soon as the page loads. The first time that is before the
 * screen mounts, so what it asked for (to listen, or a call with a conversation) waits here for the screen.
 */
export interface ShownInbox<T> {
  /** Takes the messages from here on, and the latest one that came with nobody listening. */
  listen(listener: (message: T) => void): () => void
}

export function createShownInbox<T>(subscribe: (listener: (message: T) => void) => unknown): ShownInbox<T> {
  let current: ((message: T) => void) | null = null
  let missed: { message: T } | null = null
  subscribe((message) => {
    if (current) current(message)
    else missed = { message }
  })
  return {
    listen(listener) {
      current = listener
      // Later, not now: React may mount, clean up and mount again at once, and only the last mount stays.
      queueMicrotask(() => {
        if (current !== listener || !missed) return
        const { message } = missed
        missed = null
        listener(message)
      })
      return () => {
        if (current === listener) current = null
      }
    },
  }
}
