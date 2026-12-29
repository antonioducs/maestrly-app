import { useRef } from 'react'

/** One function per key, the same on every call, that runs whatever implementation is current when it is called. */
export type KeyedCallbacks<Args extends unknown[], Result> = (key: string) => (...args: Args) => Result

/**
 * Hands out a callback per key whose identity outlives the render that asked for it. A list renders a memoized child
 * per item with a handler bound to that item; inline arrows would give the child a new handler, and so a new render,
 * whenever the list renders for any reason. The callback holds only its key: each call reads the implementation of
 * the latest render, so nothing it captured goes stale.
 */
export function createKeyedCallbacks<Args extends unknown[], Result>(
  implementation: () => (key: string, ...args: Args) => Result
): KeyedCallbacks<Args, Result> {
  const callbacks = new Map<string, (...args: Args) => Result>()
  return (key) => {
    let callback = callbacks.get(key)
    if (!callback) {
      callback = (...args) => implementation()(key, ...args)
      callbacks.set(key, callback)
    }
    return callback
  }
}

/** `createKeyedCallbacks` for a component: the getter keeps its identity, and each render updates the implementation. */
export function useKeyedCallbacks<Args extends unknown[], Result>(
  implementation: (key: string, ...args: Args) => Result
): KeyedCallbacks<Args, Result> {
  const latest = useRef(implementation)
  latest.current = implementation
  const callbacks = useRef<KeyedCallbacks<Args, Result> | null>(null)
  if (!callbacks.current) callbacks.current = createKeyedCallbacks(() => latest.current)
  return callbacks.current
}
