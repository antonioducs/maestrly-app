import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ActiveSteering } from '../../src/main/chat/active-steering'
import { createClaudeSteeringInput, gatedClaudeHumanText } from '../../src/main/chat/claude-agent-sdk/user-prompt'

function setup() {
  const gate = gatedClaudeHumanText('Original')
  const controller = new AbortController()
  const canSend = vi.fn(() => true)
  const onSteering = vi.fn<(port: ActiveSteering | null) => void>()
  const onSteeringFailed = vi.fn()
  const onSteeringDelivered = vi.fn<(messageId: string) => void>()
  const onSteeringObserved = vi.fn<(messageId: string, source: 'live' | 'result') => void>()
  const input = createClaudeSteeringInput(gate.prompt, new Map(), {
    signal: controller.signal,
    canSend,
    onSteering,
    onSteeringFailed,
    onSteeringDelivered,
    onSteeringObserved,
  })
  const start = async () => {
    gate.release()
    input.open()
    await input.prompt.next()
    return onSteering.mock.calls[0][0]!
  }
  return { gate, start, input, canSend, controller, onSteering, onSteeringFailed, onSteeringDelivered, onSteeringObserved }
}

describe('Claude streamed instructions', () => {
  afterEach(() => vi.useRealTimers())

  it('preserves the initial account gate for an eager SDK reader', async () => {
    const { input, gate, onSteering } = setup()
    const read = input.prompt.next()
    gate.reject(new Error('Account mismatch'))
    await expect(read).rejects.toThrow('Account mismatch')
    expect(onSteering).not.toHaveBeenCalled()
  })

  it('releases eager SDK reads on abort without exposing a late account approval', async () => {
    const { input, gate, controller, onSteering } = setup()
    const reads = Promise.all([input.prompt.next(), input.prompt.next()])
    controller.abort()
    expect((await reads).every((item) => item.done)).toBe(true)
    gate.release()
    input.open()
    expect(onSteering).not.toHaveBeenCalled()
    expect((await input.prompt.next()).done).toBe(true)
  })

  it('acknowledges only SDK pulls, in order, and withdraws pending sends on close', async () => {
    const { input, start, onSteeringFailed, onSteering } = setup()
    const port = await start()
    const accepted = vi.fn()
    const first = port.steer('First', 'instruction-1').then(accepted)
    const second = port.steer('Second', 'instruction-2')
    await expect(port.steer('Duplicate', 'instruction-1')).resolves.toBe('uncertain')
    expect(accepted).not.toHaveBeenCalled()
    expect((await input.prompt.next()).value.message.content).toEqual([{ type: 'text', text: 'First' }])
    await first
    expect(accepted).toHaveBeenCalledWith('accepted')
    await input.prompt.return!()
    await expect(second).resolves.toBe('target-unavailable')
    await expect(port.steer('First', 'instruction-1')).resolves.toBe('uncertain')
    await expect(port.steer('Third', 'instruction-3')).resolves.toBe('target-unavailable')
    input.finish()
    input.finish()
    expect(onSteering.mock.calls).toEqual([[port], [null]])
    expect(onSteeringFailed.mock.calls).toEqual([['instruction-1']])
    expect((await input.prompt.next()).done).toBe(true)
  })

  it('rechecks the account and hooks at delivery and refuses invalid input', async () => {
    const { input, start, canSend, onSteeringFailed } = setup()
    const port = await start()
    await expect(port.steer('  ', 'blank-message')).resolves.toBe('target-unavailable')
    await expect(port.steer('x'.repeat(200_001), 'long-message')).resolves.toBe('target-unavailable')
    await expect(port.steer('Invalid', 'bad id')).resolves.toBe('target-unavailable')
    const receipt = port.steer('Should never reach the SDK', 'instruction-1')
    canSend.mockImplementation(() => {
      throw new Error('Account changed')
    })
    expect((await input.prompt.next()).done).toBe(true)
    await expect(receipt).resolves.toBe('target-unavailable')
    input.finish()
    expect(onSteeringFailed).not.toHaveBeenCalled()
  })

  it('bounds a burst to the UUIDs the SDK can confirm', async () => {
    const { input, start } = setup()
    const port = await start()
    const pending = Array.from({ length: 63 }, (_, index) => port.steer('Queued', 'instruction-' + index))
    await expect(port.steer('Overflow', 'overflow-message')).resolves.toBe('target-unavailable')
    input.close()
    expect(await Promise.all(pending)).toEqual(Array(63).fill('target-unavailable'))
  })

  it('removes a timed-out send before fallback and wakes a blocked reader on abort', async () => {
    vi.useFakeTimers()
    const { input, start, controller, onSteeringFailed } = setup()
    const port = await start()
    const receipt = port.steer('Withdraw me', 'instruction-1')
    await vi.advanceTimersByTimeAsync(5_000)
    await expect(receipt).resolves.toBe('target-unavailable')
    const read = input.prompt.next()
    controller.abort()
    expect((await read).done).toBe(true)
    input.finish()
    expect(onSteeringFailed).not.toHaveBeenCalled()
  })

  it('observes live user echoes and distinguishes live vs result confirmations', async () => {
    const { input, start, onSteeringDelivered, onSteeringObserved, onSteeringFailed } = setup()
    const port = await start()
    const firstSend = port.steer('First steer', 'instruction-live')
    const secondSend = port.steer('Second steer', 'instruction-result')
    const firstFrame = (await input.prompt.next()).value
    const secondFrame = (await input.prompt.next()).value
    await expect(Promise.all([firstSend, secondSend])).resolves.toEqual(['accepted', 'accepted'])
    expect(onSteeringDelivered.mock.calls).toEqual([['instruction-live'], ['instruction-result']])
    input.observe({
      type: 'user',
      uuid: firstFrame.uuid,
      parent_tool_use_id: null,
      message: { role: 'user', content: [{ type: 'text', text: 'First steer' }] },
    } as never)
    expect(onSteeringObserved.mock.calls).toEqual([['instruction-live', 'live']])
    input.observe({
      type: 'result',
      subtype: 'success',
      user_message_uuids: [firstFrame.uuid, secondFrame.uuid],
    } as never)
    expect(onSteeringObserved.mock.calls).toEqual([
      ['instruction-live', 'live'],
      ['instruction-result', 'result'],
    ])
    input.finish()
    expect(onSteeringFailed).not.toHaveBeenCalled()
  })
})
