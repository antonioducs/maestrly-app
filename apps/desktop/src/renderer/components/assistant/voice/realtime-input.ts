const TRANSCRIPT_WAIT_MS = 4000

interface Words {
  id: string
  text: string
}

/** Reserve a place in audio order before transcription (and persistence) can finish out of order. */
function utterance(turnEndedAt: number) {
  let finish!: (value: Words | null) => void
  const ready = new Promise<Words | null>((resolve) => {
    finish = resolve
  })
  return { turnEndedAt, ready, finish }
}

/** A tool takes a snapshot synchronously. No later commit or late completion can move into another request. */
export class RealtimeInput {
  private readonly items = new Map<string, ReturnType<typeof utterance>>()
  private readonly completed = new Set<string>()
  private unclaimed: Promise<Words | null>[] = []
  private stoppedAt = 0
  private sequence = 0

  stopped(itemId?: string) {
    this.stoppedAt = Date.now()
    if (itemId) {
      const item = this.add(itemId)
      if (item) item.turnEndedAt = this.stoppedAt
    }
  }

  add(itemId: string) {
    if (this.completed.has(itemId)) return
    let item = this.items.get(itemId)
    if (!item) {
      this.sequence++
      item = utterance(this.stoppedAt)
      this.items.set(itemId, item)
      this.unclaimed.push(item.ready)
    }
    return item
  }

  async complete(itemId: string, text: string, save?: (words: Words) => Promise<void>) {
    const item = this.add(itemId)
    if (!item) return
    this.completed.add(itemId)
    const words = text ? { id: crypto.randomUUID(), text } : null
    try {
      if (words && save) await save(words)
      item.finish(words)
    } catch (error) {
      // A failed write invalidates the whole request, even if its other items were saved.
      item.finish(null)
      throw error
    } finally {
      this.items.delete(itemId)
    }
  }

  /** Only new microphone items may answer a question, regardless of when transcription finishes. */
  get position() {
    return this.sequence
  }

  freshSince(position: number) {
    return this.available && this.sequence - this.unclaimed.length >= position
  }

  get available() {
    return this.unclaimed.length > 0
  }

  discard() {
    this.unclaimed = []
  }

  clear() {
    this.discard()
    this.stoppedAt = 0
    for (const item of this.items.values()) item.finish(null)
    this.items.clear()
    this.completed.clear()
  }

  async take() {
    const batch = this.unclaimed
    this.discard()
    if (!batch.length) return []
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), TRANSCRIPT_WAIT_MS)
    })
    try {
      const words = await Promise.race([Promise.all(batch), timeout])
      return words?.every((item) => item !== null) ? words : null
    } finally {
      clearTimeout(timer)
    }
  }
}
