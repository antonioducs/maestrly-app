import { useLayoutEffect, useRef } from 'react'

/** One function per key, the same on every call, that runs whatever implementation is current when it is called. */
export type KeyedCallbacks<Args extends unknown[], Result> = (key: string) => (...args: Args) => Result

/** Keys kept at least: those of the conversations on screen and a margin for the ones the window just closed. */
export const KEYED_CALLBACKS_CAPACITY = 64

/**
 * Hands out a callback per key whose identity outlives the render that asked for it. A list renders a memoized child
 * per item with a handler bound to that item; inline arrows would give the child a new handler, and so a new render,
 * whenever the list renders for any reason. The callback holds only its key: each call reads the current
 * implementation, so nothing it captured goes stale.
 *
 * Ids of conversations, routines and hosts come and go for as long as the window lives, so only the `capacity()` keys
 * asked for last are kept. A key asked for on every render stays; a dropped key gets a new callback the next time it
 * is asked for, and a callback handed out before still works.
 */
export function createKeyedCallbacks<Args extends unknown[], Result>(
  implementation: () => (key: string, ...args: Args) => Result,
  capacity: () => number = () => KEYED_CALLBACKS_CAPACITY
): KeyedCallbacks<Args, Result> {
  // In the order keys were last asked for, oldest first.
  const callbacks = new Map<string, (...args: Args) => Result>()
  return (key) => {
    let callback = callbacks.get(key)
    if (callback) callbacks.delete(key)
    else callback = (...args) => implementation()(key, ...args)
    callbacks.set(key, callback)
    const limit = Math.max(1, capacity())
    for (const oldest of callbacks.keys()) {
      if (callbacks.size <= limit) break
      callbacks.delete(oldest)
    }
    return callback
  }
}

/**
 * `createKeyedCallbacks` for a component: the getter keeps its identity. The implementation of a render counts once
 * React commits it, so a render React abandons never reaches the callbacks. `retain`, the number of items the
 * component lists, keeps twice as many keys when it exceeds the default capacity, so a long list does not drop the
 * callbacks it uses on every render.
 */
export function useKeyedCallbacks<Args extends unknown[], Result>(
  implementation: (key: string, ...args: Args) => Result,
  retain = 0
): KeyedCallbacks<Args, Result> {
  const latest = useRef(implementation)
  const capacity = useRef(Math.max(KEYED_CALLBACKS_CAPACITY, retain * 2))
  useLayoutEffect(() => {
    latest.current = implementation
    capacity.current = Math.max(KEYED_CALLBACKS_CAPACITY, retain * 2)
  })
  const callbacks = useRef<KeyedCallbacks<Args, Result> | null>(null)
  if (!callbacks.current)
    callbacks.current = createKeyedCallbacks(
      () => latest.current,
      () => capacity.current
    )
  return callbacks.current
}
