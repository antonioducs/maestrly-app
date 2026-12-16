/** Supplied only by a host that can also continue an oversized individual row. */
export interface OutputPage {
  maxBytes: number
  offset: number
}

// The host sends text inside a JSON string, even when the text itself represents JSON.
export const encodedTextBytes = (text: string) => Buffer.byteLength(JSON.stringify(text))
export const encodedJsonBytes = (value: unknown) => encodedTextBytes(JSON.stringify(value))

/** A newline-separated page. Look ahead one row to avoid advertising a nonexistent next page. */
export class LinePage {
  private readonly rows: string[] = []
  private remaining: number
  private seen = 0
  private more = false

  constructor(
    private readonly page: OutputPage,
    private readonly limit: number,
    private readonly header = ''
  ) {
    // JSON quotes, the header and the longest possible continuation footer.
    this.remaining = page.maxBytes - encodedTextBytes(header) - 64
  }

  /** False stops the producer. A single huge row is paged by the host, never silently clipped. */
  add(row: string, originalBytes = 0): boolean {
    if (++this.seen < this.page.offset) return true
    // The two JSON quotes cover the escaped newline between rows.
    const size = row.length > this.remaining ? Infinity : encodedTextBytes(row)
    if (this.rows.length >= this.limit || (this.rows.length && size > this.remaining)) {
      this.more = true
      return false
    }
    this.rows.push(row)
    // A clipped preview of a page-sized row still ends the page. Look ahead to find the next real offset.
    this.remaining = originalBytes > this.page.maxBytes ? 0 : this.remaining - size
    return true
  }

  text(empty = ''): string {
    const next = this.page.offset + this.rows.length
    const footer = this.more ? `\n\n[Continue at offset=${next}]` : ''
    return this.header + (this.rows.length ? this.rows.join('\n') : empty) + footer
  }
}
