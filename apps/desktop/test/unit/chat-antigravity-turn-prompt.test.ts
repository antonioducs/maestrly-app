import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AcpPromptResult } from '../../src/main/chat/acp/protocol'
import { createAntigravityTurnPrompt } from '../../src/main/chat/antigravity-subscription/turn-prompt'

vi.mock('../../src/main/chat/antigravity-subscription/session', () => ({
  antigravityMediaResourceUri: () => 'file:///clip.mp4',
}))

function start() {
  vi.useFakeTimers()
  const abort = new AbortController()
  const prompts: { finish(tokens: number): void; reject(error: Error): void }[] = []
  const notify = vi.fn()
  const fallback = vi.fn()
  const delayed = vi.fn()
  const controller = createAntigravityTurnPrompt({
    sessionId: 'test',
    signal: abort.signal,
    cancelGraceMs: 0,
    onSteerFallback: fallback,
    onSteerDelayed: delayed,
    client: {
      notify,
      request<T>() {
        return new Promise<AcpPromptResult>((resolve, reject) => {
          prompts.push({
            finish: (outputTokens) => resolve({ stopReason: 'end_turn', usage: { outputTokens } }),
            reject,
          })
        }) as Promise<T>
      },
    },
  })
  const finished = vi.fn()
  const turn = controller.run([{ type: 'text', text: 'Inspect the video' }])
  void turn.then(finished)
  const deliver = (toolCallId: string) =>
    controller.deliverToolMedia({
      toolCallId,
      toolName: 'read_media',
      videos: [{ name: 'clip.mp4', mimeType: 'video/mp4', data: 'AAAAGGZ0eXBpc29t' }],
    })
  return { prompts, delayed, abort, notify, fallback, finished, turn, deliver }
}

afterEach(() => {
  vi.useRealTimers()
})

describe('Antigravity tool media steering', () => {
  it.each([5, 10_300])('waits for the video response after acknowledgment at %i ms', async (delay) => {
    const { prompts, deliver, turn, finished, fallback, delayed } = start()
    const delivery = deliver('first')
    await vi.advanceTimersByTimeAsync(delay)
    expect(delayed).toHaveBeenCalledTimes(delay > 10_000 ? 1 : 0)
    prompts[0].finish(3)
    await vi.advanceTimersByTimeAsync(35_000)
    expect(finished).not.toHaveBeenCalled()
    expect(await delivery).toBe(true)
    expect(fallback).not.toHaveBeenCalled()
    prompts[1].finish(7)
    expect(await turn).toEqual({ result: { stopReason: 'end_turn', usage: { outputTokens: 10 } }, tainted: false })
  })

  it('serializes two videos and counts each superseded prompt once', async () => {
    const { prompts, deliver, turn } = start()
    const first = deliver('first')
    const second = deliver('second')
    await vi.advanceTimersByTimeAsync(11_000)
    expect(prompts).toHaveLength(2)
    prompts[0].finish(1)
    expect(await first).toBe(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(prompts).toHaveLength(3)
    prompts[1].finish(2)
    expect(await second).toBe(true)
    prompts[2].finish(4)
    expect((await turn).result?.usage?.outputTokens).toBe(7)
  })

  it('falls back immediately on rejection during the extended wait', async () => {
    const { prompts, deliver, turn, fallback } = start()
    const delivery = deliver('first')
    await vi.advanceTimersByTimeAsync(11_000)
    prompts[1].reject(new Error('rejected'))
    expect(await delivery).toBe(false)
    expect(fallback).toHaveBeenCalledWith('error', 'rejected')
    prompts[0].finish(1)
    expect((await turn).tainted).toBe(false)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('cancels during the extended wait without leaking the timer', async () => {
    const { deliver, turn, abort, notify, fallback } = start()
    const delivery = deliver('first')
    await vi.advanceTimersByTimeAsync(11_000)
    abort.abort()
    expect(await delivery).toBe(false)
    expect(fallback).toHaveBeenCalledWith('aborted')
    expect((await turn).result).toBeNull()
    expect(notify).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('falls back at 30 seconds and skips queued deliveries on the uncertain session', async () => {
    const { prompts, deliver, turn, fallback } = start()
    const first = deliver('first')
    const second = deliver('second')
    await vi.advanceTimersByTimeAsync(29_999)
    expect(fallback).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(await first).toBe(false)
    expect(await second).toBe(false)
    expect(prompts).toHaveLength(2)
    expect(fallback).toHaveBeenCalledWith('timeout', expect.stringContaining('30000ms'))
    prompts[0].finish(1)
    expect((await turn).tainted).toBe(true)
  })
})
