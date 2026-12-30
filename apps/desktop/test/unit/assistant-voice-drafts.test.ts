import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import i18next from 'i18next'
import { I18nextProvider, initReactI18next } from 'react-i18next'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import { resources } from '../../src/shared/i18n/resources'
import type { VoiceDraft, VoiceReceipt } from '../../src/shared/voice-chat'
import { VoiceDraftsBar, VoiceDraftsPanel } from '../../src/renderer/components/assistant/voice/VoiceDrafts'
import { createVoiceDrafts, type VoiceDraftsStore } from '../../src/renderer/components/assistant/voice/voice-drafts'

const draft = (id: string, status: VoiceDraft['status'], patch: Partial<VoiceDraft> = {}): VoiceDraft => ({
  id,
  conversationId: 'checkout',
  targetName: 'Checkout',
  text: `Message ${id}`,
  createdAt: Date.UTC(2026, 0, 2, 10, Number(id.replace(/\D/g, ''))),
  status,
  ...patch,
})

async function setup(...initial: VoiceDraft[]) {
  const stored = { drafts: initial }
  const api = {
    assistantVoiceDrafts: vi.fn(async () => stored.drafts),
    assistantVoiceRetry: vi.fn(
      async (_id: string, _text: string, _conversationId?: string): Promise<VoiceReceipt> => ({
        status: 'queued',
        messageId: 'm1',
      })
    ),
    assistantVoiceDiscard: vi.fn(async (_id: string) => {}),
  }
  const store = createVoiceDrafts(api)
  await store.load()
  const list = () => store.snapshot().drafts.map((item) => `${item.id}:${item.status}${item.busy ? ':busy' : ''}`)
  return { api, store, stored, list }
}

describe('the voice messages that were not confirmed', () => {
  it('lists what waits for the person first, the newest on top, and each message once', async () => {
    const { list } = await setup(
      draft('d1', 'pending'),
      draft('d2', 'failed'),
      draft('d3', 'uncertain'),
      draft('d2', 'failed')
    )
    expect(list()).toEqual(['d3:uncertain', 'd2:failed', 'd1:pending'])
  })

  it('sends the edited text once, however many times it is asked', async () => {
    const { api, store, stored, list } = await setup(draft('d1', 'failed'))
    store.edit('d1', '  Fix the totals  ')
    let answer!: (receipt: VoiceReceipt) => void
    api.assistantVoiceRetry.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)))
    const first = store.retry('d1')
    expect(list()).toEqual(['d1:failed:busy'])
    expect(await store.retry('d1')).toBe(false)
    expect(await store.discard('d1')).toBe(false)
    store.edit('d1', 'Changed while it was sent')
    stored.drafts = []
    answer({ status: 'started', messageId: 'm1' })
    expect(await first).toBe(true)
    expect(api.assistantVoiceRetry).toHaveBeenCalledExactlyOnceWith('d1', 'Fix the totals', undefined)
    expect(store.snapshot()).toEqual({ drafts: [], outcome: { status: 'started', name: 'Checkout' } })
  })

  it('never sends a message on its way, nor an empty one', async () => {
    const { api, store } = await setup(draft('d1', 'pending'), draft('d2', 'failed'))
    store.edit('d2', '   ')
    expect(await store.retry('d1')).toBe(false)
    expect(await store.discard('d1')).toBe(false)
    expect(await store.retry('d2')).toBe(false)
    expect(api.assistantVoiceRetry).not.toHaveBeenCalled()
    expect(api.assistantVoiceDiscard).not.toHaveBeenCalled()
  })

  it('sends one to the conversation on the call instead', async () => {
    const { api, store } = await setup(draft('d1', 'failed'))
    await store.retry('d1', { conversationId: 'payments', name: 'Payments' })
    expect(api.assistantVoiceRetry).toHaveBeenCalledWith('d1', 'Message d1', 'payments')
    expect(store.snapshot().outcome).toEqual({ status: 'queued', name: 'Payments' })
  })

  it('keeps the edited text when it is refused again', async () => {
    const { api, store } = await setup(draft('d1', 'failed'))
    store.edit('d1', 'Fix the totals')
    api.assistantVoiceRetry.mockResolvedValueOnce({ status: 'failed', error: 'target-unavailable' })
    expect(await store.retry('d1')).toBe(false)
    expect(store.snapshot().drafts[0]).toMatchObject({ text: 'Fix the totals', status: 'failed', busy: false })
  })

  it('treats a lost answer as uncertain, even while the stored copy still says failed', async () => {
    const { api, store, stored, list } = await setup(draft('d1', 'failed'))
    api.assistantVoiceRetry.mockRejectedValueOnce(new Error('reply was never sent'))
    expect(await store.retry('d1')).toBe(false)
    expect(api.assistantVoiceRetry).toHaveBeenCalledOnce()
    expect(list()).toEqual(['d1:uncertain'])
    expect(store.snapshot().outcome?.status).toBe('uncertain')
    // The main process learned what became of it.
    stored.drafts = [draft('d1', 'pending')]
    await store.load()
    stored.drafts = [draft('d1', 'failed')]
    await store.load()
    expect(list()).toEqual(['d1:failed'])
  })

  it('does not bring back a delivered message from a list read before, and shows it if it fails later', async () => {
    const { api, store, stored, list } = await setup(draft('d1', 'failed'))
    let slow!: (drafts: VoiceDraft[]) => void
    api.assistantVoiceDrafts.mockImplementationOnce(() => new Promise((resolve) => (slow = resolve)))
    const reading = store.load()
    stored.drafts = [draft('d1', 'pending')]
    await store.retry('d1')
    slow([draft('d1', 'failed')])
    await reading
    expect(list()).toEqual(['d1:pending'])
    stored.drafts = [draft('d1', 'failed')]
    await store.load()
    expect(list()).toEqual(['d1:failed'])
  })

  it('keeps a message that could not be discarded, and the list when it cannot be read', async () => {
    const { api, store, stored, list } = await setup(draft('d1', 'failed'), draft('d2', 'failed'))
    api.assistantVoiceDiscard.mockRejectedValueOnce(new Error('no'))
    expect(await store.discard('d1')).toBe(false)
    expect(store.snapshot().outcome).toEqual({ status: 'discard-failed', name: 'Checkout' })
    stored.drafts = [draft('d2', 'failed')]
    expect(await store.discard('d1')).toBe(true)
    expect(list()).toEqual(['d2:failed'])
    api.assistantVoiceDrafts.mockRejectedValueOnce(new Error('no'))
    await store.load()
    expect(list()).toEqual(['d2:failed'])
  })
})

describe('the recovery list on screen', () => {
  const i18n = i18next.createInstance()
  beforeAll(async () => {
    await i18n
      .use(initReactI18next)
      .init({ lng: 'en', resources, defaultNS: 'ui', interpolation: { escapeValue: false } })
  })
  const panel = (store: VoiceDraftsStore, current: { conversationId: string; name: string } | null) =>
    renderToStaticMarkup(
      createElement(
        I18nextProvider,
        { i18n },
        createElement(VoiceDraftsPanel, { state: store.snapshot(), store, current, onClose: () => {} })
      )
    )
  const bar = (drafts: VoiceDraftsStore, showPending: boolean) =>
    renderToStaticMarkup(
      createElement(
        I18nextProvider,
        { i18n },
        createElement(VoiceDraftsBar, { drafts: drafts.snapshot().drafts, showPending, onOpen: () => {} })
      )
    )

  it('warns about a message that may have arrived, next to its text', async () => {
    const { store } = await setup(draft('d1', 'uncertain'))
    const html = panel(store, null)
    expect(html).toContain('Not confirmed')
    expect(html).toContain('It may have arrived. Check Checkout before you send it again')
    expect(html).toContain('Send again to Checkout')
    const warning = /aria-describedby="([^"]+)"/.exec(html)?.[1]
    expect(html).toContain(`id="${warning}"`)
  })

  it('offers the conversation on the call only when the message was for another one', async () => {
    const { store } = await setup(draft('d1', 'failed'))
    expect(panel(store, { conversationId: 'payments', name: 'Payments' })).toContain('Send to Payments instead')
    expect(panel(store, { conversationId: 'checkout', name: 'Checkout' })).not.toContain('instead')
    expect(panel(store, null)).not.toContain('It may have arrived')
  })

  it('shows a message on its way without anything to press', async () => {
    const { store } = await setup(draft('d1', 'pending'))
    const html = panel(store, { conversationId: 'payments', name: 'Payments' })
    expect(html).toContain('On its way')
    expect(html).not.toContain('<textarea')
    expect(html).not.toContain('Send')
    expect(html).not.toContain('Discard')
  })

  it('keeps messages on their way out of the chat, and what needs the person everywhere', async () => {
    const pending = await setup(draft('d1', 'pending'))
    expect(bar(pending.store, false)).toBe('')
    expect(bar(pending.store, true)).toContain('1 voice message on its way')
    const failed = await setup(draft('d1', 'pending'), draft('d2', 'failed'), draft('d3', 'uncertain'))
    expect(bar(failed.store, false)).toContain('2 voice messages were not confirmed')
  })
})
