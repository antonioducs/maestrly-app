import { describe, expect, it, vi } from 'vitest'
import { createShownInbox } from '../../src/renderer/components/assistant/shown-inbox'

type Shown = { listen: boolean; conversationId?: string }

function setup() {
  let emit!: (message: Shown) => void
  const inbox = createShownInbox<Shown>((listener) => (emit = listener))
  return { inbox, emit: (message: Shown) => emit(message) }
}
const call = { listen: true, conversationId: 'checkout' }

describe('what the main process asked while the assistant window was opening', () => {
  it('keeps the latest request for the screen, and hands it over once', async () => {
    const { inbox, emit } = setup()
    emit({ listen: false })
    emit(call)
    const listener = vi.fn()
    const stop = inbox.listen(listener)
    await Promise.resolve()
    expect(listener.mock.calls).toEqual([[call]])
    stop()
    const next = vi.fn()
    inbox.listen(next)
    await Promise.resolve()
    expect(next).not.toHaveBeenCalled()
  })

  it('gives it only to the mount that stays', async () => {
    const { inbox, emit } = setup()
    emit(call)
    const first = vi.fn()
    inbox.listen(first)()
    const second = vi.fn()
    inbox.listen(second)
    await Promise.resolve()
    expect(first).not.toHaveBeenCalled()
    expect(second).toHaveBeenCalledExactlyOnceWith(call)
  })

  it('passes on what comes while the screen is there', () => {
    const { inbox, emit } = setup()
    const listener = vi.fn()
    inbox.listen(listener)
    emit(call)
    expect(listener).toHaveBeenCalledExactlyOnceWith(call)
  })
})
