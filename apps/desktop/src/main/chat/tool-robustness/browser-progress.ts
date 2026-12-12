import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash } from 'node:crypto'

/** The in-memory MCP handler and the outer guard share only this call's fingerprint. */
export interface BrowserProgress {
  hash?: string
}

export const browserProgress = new AsyncLocalStorage<BrowserProgress>()

export function browserProgressHash(url: string, x: number, y: number): string {
  return createHash('sha256').update(JSON.stringify([url, x, y])).digest('hex')
}
