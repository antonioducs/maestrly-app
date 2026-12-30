import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ActiveSteering } from '../../src/main/chat/active-steering'
import { AcpRpcError } from '../../src/main/chat/acp/client'
import type { AcpPromptResult } from '../../src/main/chat/acp/protocol'
import { createAntigravityTurnPrompt } from '../../src/main/chat/antigravity-subscription/turn-prompt'

vi.mock('../../src/main/chat/antigravity-subscription/session', () => ({
  antigravityMediaResourceUri: () => 'file:///clip.mp4',
}))

function start(cancelGraceMs = 0) {
  vi.useFakeTimers()
  const abort = new AbortController()
  const prompts: { finish(tokens: number): void; reject(error: Error): void }[] = []
  const notify = vi.fn()
  const onSteering = vi.fn<(port: ActiveSteering | null) => void>()
  const canSteerText = vi.fn(() => true)
  const onTextAccepted = vi.fn()
  const fallback = vi.fn()
  const delayed = vi.fn()
  const controller = createAntigravityTurnPrompt({
    sessionId: 'test',
    signal: abort.signal,
    cancelGraceMs,
    onSteering,
    canSteerText,
    onTextAccepted,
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
  void turn.then(finished, () => undefined)
  const port = onSteering.mock.calls[0][0]!
  const deliver = (toolCallId: string) =>
    controller.deliverToolMedia({
      toolCallId,
      toolName: 'read_media',
      videos: [{ name: 'clip.mp4', mimeType: 'video/mp4', data: 'AAAAGGZ0eXBpc29t' }],
    })
  return {
    controller,
    prompts,
    delayed,
    abort,
    notify,
    fallback,
    finished,
    turn,
    deliver,
    port,
    onSteering,
    canSteerText,
    onTextAccepted,
  }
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

describe('Antigravity live text instructions', () => {
  it('serializes text with media, sharing a single receipt per message id and counting every RPC once', async () => {
    const { port, prompts, controller, turn, notify, onSteering, onTextAccepted } = start()
    const first = port.steer('Check the label', 'first')
    const duplicate = port.steer('Check the label', 'first')
    const media = controller.deliverToolImages({
      toolCallId: 'shot',
      toolName: 'screenshot',
      images: [{ mimeType: 'image/png', data: 'aW1hZ2U=' }],
    })
    const second = port.steer('Check the date', 'second')
    await vi.advanceTimersByTimeAsync(0)
    expect(prompts).toHaveLength(2)
    expect(onTextAccepted).not.toHaveBeenCalled()
    prompts[0].finish(1)
    expect(await first).toBe('accepted')
    expect(await duplicate).toBe('accepted')
    await vi.advanceTimersByTimeAsync(0)
    expect(prompts).toHaveLength(3)
    prompts[1].finish(2)
    expect(await media).toBe(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(prompts).toHaveLength(4)
    prompts[2].finish(4)
    expect(await second).toBe('accepted')
    expect(await port.steer('Check the label', 'first')).toBe('accepted')
    expect(await port.steer('Different instruction', 'first')).toBe('uncertain')
    prompts[3].finish(8)
    expect(await turn).toEqual({ result: { stopReason: 'end_turn', usage: { outputTokens: 15 } }, tainted: false })
    expect(onTextAccepted.mock.calls).toEqual([
      ['Check the label', 'first'],
      ['Check the date', 'second'],
    ])
    expect(onSteering.mock.calls).toEqual([[port], [null]])
    expect(await port.steer('Too late', 'late')).toBe('target-unavailable')
    expect(prompts).toHaveLength(4)
    expect(notify).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('never sends after natural completion, including when the next RPC already finished during handoff', async () => {
    const { port, prompts, turn } = start()
    const sent = port.steer('First', 'first')
    const queued = port.steer('Second', 'second')
    await vi.advanceTimersByTimeAsync(0)
    prompts[0].finish(1)
    prompts[1].finish(2)
    expect(await sent).toBe('accepted')
    expect(await queued).toBe('target-unavailable')
    expect(prompts).toHaveLength(2)
    expect((await turn).result?.usage?.outputTokens).toBe(3)
  })

  it('rechecks identity before a queued send and validates prompt bytes before sending', async () => {
    const { port, turn, prompts, deliver, canSteerText, onSteering } = start()
    expect(await port.steer(' ', 'empty')).toBe('target-unavailable')
    expect(await port.steer('Hello', '')).toBe('target-unavailable')
    expect(await port.steer('字'.repeat(64_000), 'large')).toBe('target-unavailable')
    const media = deliver('video')
    const queued = port.steer('Private text', 'queued')
    await vi.advanceTimersByTimeAsync(0)
    canSteerText.mockReturnValue(false)
    prompts[0].finish(1)
    expect(await media).toBe(true)
    expect(await queued).toBe('target-unavailable')
    expect(prompts).toHaveLength(2)
    expect(onSteering).toHaveBeenLastCalledWith(null)
    prompts[1].finish(2)
    await turn
  })

  it('times out without resending, even on a late acknowledgment or repeat request', async () => {
    const { port, prompts, turn, deliver, onSteering, onTextAccepted, fallback, delayed } = start()
    const sent = port.steer('First', 'first')
    const queued = port.steer('Second', 'second')
    const media = deliver('video')
    await vi.advanceTimersByTimeAsync(30_000)
    expect(await sent).toBe('uncertain')
    expect(await queued).toBe('target-unavailable')
    expect(await media).toBe(false)
    expect(onSteering).toHaveBeenLastCalledWith(null)
    expect(await port.steer('First', 'first')).toBe('uncertain')
    prompts[0].finish(1)
    expect((await turn).tainted).toBe(true)
    expect(prompts).toHaveLength(2)
    expect(onTextAccepted).not.toHaveBeenCalled()
    expect(fallback).not.toHaveBeenCalled()
    expect(delayed).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each(['transport', 'internal', 'early'])('treats an ambiguous %s result as unsafe to retry', async (failure) => {
    const { port, prompts, turn, onSteering } = start()
    const sent = port.steer('First', 'first')
    await vi.advanceTimersByTimeAsync(0)
    if (failure === 'early') prompts[1].finish(2)
    else prompts[1].reject(failure === 'transport' ? new Error('disconnected') : new AcpRpcError('internal', -32603))
    expect(await sent).toBe('uncertain')
    expect(onSteering).toHaveBeenLastCalledWith(null)
    prompts[0].finish(1)
    expect((await turn).tainted).toBe(true)
  })

  it('distinguishes an explicit refusal from a lost receipt and keeps the original RPC active', async () => {
    const { port, prompts, turn } = start()
    const sent = port.steer('First', 'first')
    await vi.advanceTimersByTimeAsync(0)
    prompts[1].reject(new AcpRpcError('Invalid params', -32602))
    expect(await sent).toBe('target-unavailable')
    const second = port.steer('Second', 'second')
    await vi.advanceTimersByTimeAsync(0)
    prompts[0].finish(1)
    expect(await second).toBe('accepted')
    prompts[2].finish(2)
    expect(await turn).toEqual({ result: { stopReason: 'end_turn', usage: { outputTokens: 3 } }, tainted: false })
  })

  it('withdraws immediately on abort and distinguishes in-flight from unsent instructions', async () => {
    const { port, abort, prompts, turn, onSteering, notify } = start(5000)
    const sent = port.steer('First', 'first')
    const queued = port.steer('Second', 'second')
    await vi.advanceTimersByTimeAsync(0)
    abort.abort()
    expect(onSteering).toHaveBeenLastCalledWith(null)
    expect(await sent).toBe('uncertain')
    expect(await queued).toBe('target-unavailable')
    prompts[0].finish(1)
    expect((await turn).tainted).toBe(true)
    expect(prompts).toHaveLength(2)
    expect(notify.mock.calls).toEqual([['session/cancel', { sessionId: 'test' }]])
    expect(onSteering).toHaveBeenCalledTimes(2)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('preserves superseded usage if the final prompt fails', async () => {
    const { port, prompts, turn, controller, onSteering } = start()
    const sent = port.steer('First', 'first')
    await vi.advanceTimersByTimeAsync(0)
    prompts[0].finish(5)
    expect(await sent).toBe('accepted')
    prompts[1].reject(new Error('connection lost'))
    await expect(turn).rejects.toThrow('connection lost')
    expect(controller.supersededUsage).toEqual({ outputTokens: 5 })
    expect(onSteering.mock.calls).toEqual([[port], [null]])
  })

  it('does not publish or start an RPC if already aborted', async () => {
    const client = { request: vi.fn(), notify: vi.fn() }
    const onSteering = vi.fn()
    const controller = createAntigravityTurnPrompt({
      client,
      onSteering,
      sessionId: 'test',
      signal: AbortSignal.abort(),
    })
    expect((await controller.run([])).result).toBeNull()
    expect(onSteering).not.toHaveBeenCalled()
    expect(client.request).not.toHaveBeenCalled()
    expect(client.notify).not.toHaveBeenCalled()
  })

  it('withdraws on failure of the active RPC while a receipt is pending', async () => {
    const { port, prompts, turn, onSteering } = start()
    const sent = port.steer('First', 'first')
    await vi.advanceTimersByTimeAsync(0)
    prompts[0].reject(new Error('connection lost'))
    expect(await sent).toBe('uncertain')
    await expect(turn).rejects.toThrow('connection lost')
    expect(onSteering.mock.calls).toEqual([[port], [null]])
    expect(vi.getTimerCount()).toBe(0)
  })
})
