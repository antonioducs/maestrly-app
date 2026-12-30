import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { VoiceRoute } from '../../src/shared/voice-chat'

vi.mock('@/lib/mic-recorder', () => ({ openMicStream: vi.fn() }))
import {
  createVoiceCalls,
  RETURN_TIMEOUT_MS,
  type RoutedRealtimeClient,
  type StartRoutedRealtime,
} from '../../src/renderer/components/assistant/voice/voice-call'
import { RealtimeStartError } from '../../src/renderer/components/assistant/voice/realtime-client'

type Options = Parameters<StartRoutedRealtime>[0]

const routeTo = (conversationId: string | null, routeId = `route-${conversationId}`): VoiceRoute => ({
  routeId,
  target: conversationId ? { conversationId, name: conversationId, workspaceName: 'store', maestro: true } : null,
})

/** One start of the client: the test decides when and how it settles. */
interface Start {
  opts: Options
  client: RoutedRealtimeClient & { returnToAssistant: ReturnType<typeof vi.fn<() => void>> }
  connect(route?: VoiceRoute | null): Promise<void>
  fail(code: string): Promise<void>
}

function setup({ canReturn = true } = {}) {
  const starts: Start[] = []
  const log: string[] = []
  const flush = async () => {
    for (let i = 0; i < 10; i++) await Promise.resolve()
  }
  const start: StartRoutedRealtime = (opts) =>
    new Promise((resolve, reject) => {
      const name = opts.conversationId ?? 'assistant'
      log.push(`start ${name}`)
      let muted = false
      let closed = false
      const close = () => {
        if (closed) return
        closed = true
        log.push(`close ${name}`)
        opts.onClosed('hangup')
      }
      const client: Start['client'] = {
        startedAt: 1000,
        get muted() {
          return muted
        },
        setMuted: vi.fn((next: boolean) => {
          muted = next
        }),
        interrupt: vi.fn(),
        returnToAssistant: vi.fn<() => void>(),
        keepAlive: vi.fn(),
        levels: () => ({ input: 0.1, output: 0.2 }),
        close,
      }
      if (!canReturn) Reflect.deleteProperty(client, 'returnToAssistant')
      opts.onState('connecting')
      starts.push({
        opts,
        client,
        async connect(route = routeTo(opts.conversationId ?? null)) {
          if (route) opts.onRoute?.(route)
          opts.onState('listening')
          resolve(client)
          await flush()
        },
        async fail(code) {
          opts.onClosed('network')
          reject(new RealtimeStartError(code))
          await flush()
        },
      })
    })
  const deps = {
    start,
    deviceId: () => 'mic-1',
    onStart: vi.fn(),
    onRouteChange: vi.fn(),
    onTranscript: vi.fn(),
    onTool: vi.fn(),
    onEnd: vi.fn(),
    onNotice: vi.fn(),
  }
  const calls = createVoiceCalls(deps)
  const call = async (conversationId: string | null) => {
    calls.call(conversationId)
    await flush()
  }
  return { calls, call, starts, log, deps, flush }
}

beforeEach(() => void vi.useFakeTimers())
afterEach(() => void vi.useRealTimers())

describe('a direct voice call', () => {
  it('asks for the conversation and names it only once the main process confirms the route', async () => {
    const { calls, call, starts, deps } = setup()
    await call('checkout')
    expect(starts[0].opts).toMatchObject({ conversationId: 'checkout', deviceId: 'mic-1' })
    expect(calls.snapshot()).toMatchObject({
      state: 'connecting',
      destination: { conversationId: 'checkout', target: null },
    })
    await starts[0].connect()
    expect(calls.snapshot()).toMatchObject({
      state: 'listening',
      startedAt: 1000,
      destination: { conversationId: 'checkout', target: { name: 'checkout', maestro: true } },
    })
    expect(deps.onRouteChange).not.toHaveBeenCalled()
  })

  it('calls the assistant without a conversation, and works with a client that reports no route', async () => {
    const { calls, call, starts } = setup()
    await call(null)
    expect(starts[0].opts).not.toHaveProperty('conversationId')
    await starts[0].connect(null)
    expect(calls.snapshot()).toMatchObject({ state: 'listening', destination: null })
  })

  it.each([
    ['no route', null],
    ['the assistant', routeTo(null)],
    ['another conversation', routeTo('payments')],
  ])('ends instead of talking to %s when the conversation was not confirmed', async (_name, route) => {
    const { calls, call, starts, log, deps } = setup()
    await call('checkout')
    await starts[0].connect(route)
    expect(log).toEqual(['start checkout', 'close checkout'])
    expect(calls.active()).toBe(false)
    expect(calls.snapshot()).toMatchObject({
      state: null,
      end: { reason: 'target', startedAt: null, destination: { conversationId: 'checkout', target: null } },
    })
    expect(deps.onNotice).toHaveBeenCalledWith('realtime-target')
  })

  it('keeps an open call that already goes there', async () => {
    const { calls, call, starts, log } = setup()
    await call('checkout')
    await call('checkout')
    await starts[0].connect()
    await call('checkout')
    expect(log).toEqual(['start checkout'])
    expect(calls.snapshot().state).toBe('listening')
  })

  it('uses an existing connection for a direct call and waits for the destination', async () => {
    const { calls, call, starts, log } = setup()
    await call(null)
    starts[0].client.transferTo = vi.fn()
    await starts[0].connect()
    await call('checkout')
    expect(starts[0].client.transferTo).toHaveBeenCalledExactlyOnceWith('checkout')
    expect(log).toEqual(['start assistant'])
    expect(calls.snapshot().destination).toBeNull()
    starts[0].opts.onRoute?.(routeTo('checkout'))
    expect(calls.snapshot().destination?.conversationId).toBe('checkout')
  })

  it('keeps the current call when the client cannot transfer', async () => {
    const { calls, call, starts, log, deps } = setup()
    await call(null)
    await starts[0].connect()
    await call('checkout')
    expect(log).toEqual(['start assistant'])
    expect(deps.onNotice).toHaveBeenCalledWith('realtime-target')
    expect(calls.snapshot()).toMatchObject({ state: 'listening', end: null, destination: null })
  })

  it('waits for a call still connecting to close, so its end cannot reach the new one', async () => {
    const { calls, call, starts, log, deps } = setup()
    await call('payments')
    await call('checkout')
    expect(starts[0].opts.signal?.aborted).toBe(true)
    expect(log).toEqual(['start payments'])
    await starts[0].connect()
    expect(log).toEqual(['start payments', 'close payments', 'start checkout'])
    await starts[1].connect()
    // The cancelled connection must not update the new call.
    starts[0].opts.onTranscript?.({ who: 'you', id: 'a', text: 'late', final: true })
    starts[0].opts.onRoute?.(routeTo(null, 'late'))
    starts[0].opts.onState('speaking')
    expect(deps.onTranscript).not.toHaveBeenCalled()
    expect(calls.snapshot()).toMatchObject({ state: 'listening', destination: { conversationId: 'checkout' } })
  })

  it('skips a call that was replaced before it could start', async () => {
    const { call, starts, log } = setup()
    await call('payments')
    await call('search')
    await call('checkout')
    await starts[0].fail('network')
    expect(log).toEqual(['start payments', 'start checkout'])
  })

  it('hangs up while it connects, and closes the client that arrives late', async () => {
    const { calls, call, starts, log, deps } = setup()
    await call('checkout')
    expect(calls.hangUp()).toBe(true)
    expect(starts[0].opts.signal?.aborted).toBe(true)
    expect(calls.snapshot()).toMatchObject({ state: null, end: { reason: 'hangup', startedAt: null } })
    await starts[0].connect()
    expect(log).toEqual(['start checkout', 'close checkout'])
    expect(calls.snapshot().state).toBeNull()
    expect(deps.onEnd).toHaveBeenCalledOnce()
    expect(calls.hangUp()).toBe(false)
  })

  it('says why a call could not start, over the client’s own close', async () => {
    const { calls, call, starts, deps } = setup()
    await call('checkout')
    await starts[0].fail('key-missing')
    expect(calls.snapshot().end).toMatchObject({ reason: 'key-missing', destination: { conversationId: 'checkout' } })
    expect(deps.onNotice).toHaveBeenCalledWith('realtime-key-missing')
    await call('checkout')
    await starts[1].fail('conversation-archived')
    expect(calls.snapshot().end?.reason).toBe('target')
    await call(null)
    await starts[2].fail('something-new')
    expect(calls.snapshot().end?.reason).toBe('network')
    calls.dismissEnd()
    expect(calls.snapshot()).toMatchObject({ end: null, destination: null })
  })
})

describe('where an open call goes', () => {
  it('follows a transfer asked for by voice, and drops the news of the previous destination', async () => {
    const { calls, call, starts, deps } = setup()
    await call(null)
    await starts[0].connect()
    starts[0].opts.onRoute?.(routeTo('checkout'))
    expect(calls.snapshot().destination).toMatchObject({ conversationId: 'checkout' })
    expect(deps.onRouteChange).toHaveBeenCalledOnce()
    starts[0].opts.onNotice?.({ routeId: 'route-checkout', kind: 'result', text: 'Tests pass.' })
    expect(calls.snapshot().notices).toHaveLength(1)
    starts[0].opts.onRoute?.(routeTo('payments'))
    expect(calls.snapshot()).toMatchObject({ destination: { conversationId: 'payments' }, notices: [] })
    // Late news of a conversation that is no longer on the call.
    starts[0].opts.onNotice?.({ routeId: 'route-checkout', kind: 'result', text: 'Too late.' })
    starts[0].opts.onNotice?.({ routeId: 'route-payments', kind: 'progress', text: '  ' })
    expect(calls.snapshot().notices).toEqual([])
  })

  it('shows the assistant only once the return is confirmed', async () => {
    const { calls, call, starts } = setup()
    await call('checkout')
    calls.returnToAssistant()
    expect(calls.snapshot().returning).toBe(false)
    await starts[0].connect()
    calls.returnToAssistant()
    calls.returnToAssistant()
    expect(starts[0].client.returnToAssistant).toHaveBeenCalledOnce()
    expect(calls.snapshot()).toMatchObject({ returning: true, destination: { conversationId: 'checkout' } })
    starts[0].opts.onRoute?.(routeTo(null))
    expect(calls.snapshot()).toMatchObject({ returning: false, destination: null, state: 'listening' })
    vi.advanceTimersByTime(RETURN_TIMEOUT_MS)
    expect(calls.snapshot().destination).toBeNull()
  })

  it('stays with the conversation when the return fails or is never confirmed', async () => {
    const { calls, call, starts, deps } = setup()
    await call('checkout')
    await starts[0].connect()
    calls.returnToAssistant()
    starts[0].opts.onError('error')
    expect(calls.snapshot()).toMatchObject({ returning: false, destination: { conversationId: 'checkout' } })
    expect(deps.onNotice).toHaveBeenLastCalledWith('realtime-error')
    calls.returnToAssistant()
    vi.advanceTimersByTime(RETURN_TIMEOUT_MS)
    expect(calls.snapshot()).toMatchObject({ returning: false, destination: { conversationId: 'checkout' } })
    expect(deps.onNotice).toHaveBeenLastCalledWith('realtime-return')
  })

  it('keeps the connection while a return is pending', async () => {
    const { call, calls, starts, log } = setup()
    await call('checkout')
    await starts[0].connect()
    calls.returnToAssistant()
    await call('checkout')
    expect(log).toEqual(['start checkout'])
    expect(calls.snapshot().returning).toBe(true)
  })

  it('keeps the destination when the client cannot return to the assistant', async () => {
    const { calls, call, starts, log, flush } = setup({ canReturn: false })
    await call('checkout')
    await starts[0].connect()
    calls.returnToAssistant()
    await flush()
    expect(log).toEqual(['start checkout'])
    expect(calls.snapshot().destination?.conversationId).toBe('checkout')
  })
})

describe('a tap during a call', () => {
  it('mutes, unmutes or interrupts the call, and is never lost to another microphone', async () => {
    const { calls, call, starts } = setup()
    expect(calls.tap()).toBe(false)
    await call('checkout')
    // Connecting: the tap belongs to the call, though there is nothing to mute yet.
    expect(calls.tap()).toBe(true)
    await starts[0].connect()
    calls.tap()
    expect(calls.snapshot().muted).toBe(true)
    calls.tap()
    expect(calls.snapshot().muted).toBe(false)
    starts[0].opts.onState('speaking')
    calls.tap()
    expect(starts[0].client.interrupt).toHaveBeenCalledOnce()
    expect(calls.snapshot().muted).toBe(false)
  })
})
