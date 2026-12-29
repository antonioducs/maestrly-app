import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash } from 'node:crypto'
import { clipPersistedToolOutput } from './message'
import { sanitizeToolTextForPersistence } from './tool-output'

const MAX_ENTRIES = 256
const MAX_BYTES = 8 * 1024 * 1024
const IDLE_MS = 60_000

// Schedule in the module's context so timers do not retain the current provider's async-local replay ledger.
const expireAfterIdle = AsyncLocalStorage.bind((expire: () => void) => setTimeout(expire, IDLE_MS).unref())

type QuotedText = { readonly rawJSON: string }
type Entry = {
  key: string
  // null means redaction left the input unchanged. Reapply the cheap length cap on a hit.
  replacement: QuotedText | string | null
  bytes: number
  expiry: NodeJS.Timeout
}

/** Only memoize a pure string projection. A hit says nothing about the part, the row or its owner. */
export class CheckpointToolText {
  private readonly entries = new Map<string, Entry>()
  private bytes = 0

  /** For JSON.stringify at the SQL boundary only. */
  project(text: string): string | QuotedText {
    if (typeof text !== 'string') throw new TypeError('Expected tool output text')
    if (text.length < 4096) return clipPersistedToolOutput(sanitizeToolTextForPersistence(text))

    // Include even the clipped middle: a binary match can cross either cut. UTF-8 would conflate lone surrogates.
    const key = text.length + ':' + createHash('sha256').update(text, 'utf16le').digest('hex')
    const hit = this.entries.get(key)
    if (hit) {
      this.entries.delete(key)
      this.entries.set(hit.key, hit) // Reuse the key already held by the expiration callback.
      hit.expiry.refresh()
      return hit.replacement ?? clipPersistedToolOutput(text)
    }

    const sanitized = sanitizeToolTextForPersistence(text)
    const safe = clipPersistedToolOutput(sanitized)
    const { rawJSON } = JSON as { rawJSON?: (quoted: string) => QuotedText }
    // Never pass tool-supplied JSON to rawJSON. Cache at most one representation, charging UTF-16 for
    // the entire escaped literal and key. If streaming more than fits, keep digest-only hits for clean text.
    const value = rawJSON ? JSON.stringify(safe) : safe
    let bytes = 2 * key.length
    let replacement: Entry['replacement'] = null
    if (sanitized !== text || (rawJSON && this.bytes + bytes + 2 * value.length <= MAX_BYTES)) {
      // Detach slices and ropes that could otherwise pin the original (possibly binary) source.
      const copy = Buffer.from(value, 'utf16le').toString('utf16le')
      replacement = rawJSON ? rawJSON(copy) : copy
      bytes += 2 * copy.length
    }
    if (bytes > MAX_BYTES) return safe
    while (this.entries.size >= MAX_ENTRIES || this.bytes + bytes > MAX_BYTES) {
      this.remove(this.entries.keys().next().value!)
    }
    const expiry = expireAfterIdle(() => this.remove(key))
    this.entries.set(key, { key, replacement, bytes, expiry })
    this.bytes += bytes
    return replacement ?? safe
  }

  private remove(key: string): void {
    const entry = this.entries.get(key)
    if (!entry) return
    clearTimeout(entry.expiry)
    this.bytes -= entry.bytes
    this.entries.delete(key)
  }

  clear(): void {
    for (const key of this.entries.keys()) this.remove(key)
  }
}
