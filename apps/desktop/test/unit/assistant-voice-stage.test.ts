import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import i18next from 'i18next'
import { I18nextProvider, initReactI18next } from 'react-i18next'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import { resources } from '../../src/shared/i18n/resources'

vi.mock('@/lib/mic-recorder', () => ({ openMicStream: vi.fn(), startMicRecording: vi.fn() }))
import type { VoiceSession } from '../../src/renderer/components/assistant/voice/use-voice-session'
import type { VoiceActivityItem } from '../../src/renderer/components/assistant/voice/voice-activity'
import {
  activityLabel,
  VoiceCallChip,
  VoiceStage,
  VoiceStrip,
} from '../../src/renderer/components/assistant/voice/VoiceStage'

const i18n = i18next.createInstance()
beforeAll(async () => {
  await i18n
    .use(initReactI18next)
    .init({ lng: 'en', resources, defaultNS: 'ui', interpolation: { escapeValue: false } })
})

const checkout = {
  conversationId: 'checkout',
  target: { conversationId: 'checkout', name: 'Checkout', workspaceName: 'storefront', maestro: true },
}

function session(patch: Partial<VoiceSession>): VoiceSession {
  const noop = () => {}
  return {
    state: 'listening',
    mode: 'realtime',
    call: 'listening',
    muted: false,
    personSpeaking: false,
    level: 0,
    levels: () => ({ input: 0, output: 0 }),
    realtimeStartedAt: Date.now(),
    caption: null,
    activity: { items: [], done: [] },
    question: null,
    callEnd: null,
    destination: null,
    returning: false,
    callNotices: [],
    idleClosesAt: null,
    reads: true,
    notice: null,
    tap: noop,
    setMuted: noop,
    interrupt: noop,
    callConversation: noop,
    returnToAssistant: noop,
    redial: noop,
    dismissCall: noop,
    keepCall: noop,
    hangUp: noop,
    escape: () => false,
    dismissNotice: noop,
    setSubmit: noop,
    ...patch,
  }
}

const render = (element: ReturnType<typeof createElement>) =>
  renderToStaticMarkup(createElement(I18nextProvider, { i18n }, element))
const actions = { onOpenConversation: () => {}, onExit: () => {}, onOpenSettings: () => {} }
const stage = (patch: Partial<VoiceSession>) =>
  render(createElement(VoiceStage, { session: session(patch), ...actions }))

describe('where the call goes, on the voice screen', () => {
  it('names the conversation and its project, and offers the way back instead of the assistant’s composer', () => {
    const html = stage({ destination: checkout })
    expect(html).toContain('data-voice-destination="checkout"')
    expect(html).toContain('Maestro · Checkout')
    expect(html).toContain('storefront')
    expect(html).toContain('aria-label="Back to the assistant"')
    expect(html).toContain('aria-label="End the call (Esc)"')
    expect(html).not.toContain('Type instead of talking')
  })

  it('says it is the assistant in every other call', () => {
    const html = stage({})
    expect(html).toContain('data-voice-destination="assistant"')
    expect(html).toContain('Type instead of talking')
    expect(html).not.toContain('Back to the assistant')
  })

  it('does not give a name before the call got there, nor say it returned before it did', () => {
    const connecting = stage({ call: 'connecting', destination: { conversationId: 'checkout', target: null } })
    expect(connecting).toContain('The conversation you chose')
    expect(connecting).not.toContain('Checkout')
    const returning = stage({ destination: checkout, returning: true })
    expect(returning).toContain('Maestro · Checkout')
    expect(returning).toContain('aria-label="Going back to the assistant…"')
  })

  it('shows what the conversation said, and that a question is answered on its card', () => {
    const html = stage({
      destination: checkout,
      callNotices: [
        { routeId: 'r', kind: 'result', text: 'Tests pass.' },
        { routeId: 'r', kind: 'question', text: 'Which rate?' },
      ],
    })
    expect(html).toContain('role="log"')
    expect(html).toContain('Tests pass.')
    expect(html).toContain('Which rate?')
    expect(html.match(/Answer it on its card in Maestro · Checkout\./g)).toHaveLength(1)
  })

  it('keeps the destination in the bar and in the header', () => {
    const direct = session({ destination: checkout })
    const strip = render(createElement(VoiceStrip, { session: direct, onBack: () => {}, onExit: () => {} }))
    expect(strip).toContain('Maestro · Checkout')
    expect(strip).toContain('data-voice-return')
    expect(render(createElement(VoiceCallChip, { session: direct }))).toContain('Maestro · Checkout')
    expect(render(createElement(VoiceCallChip, { session: session({}) }))).toContain('Realtime')
  })

  it('says how a direct call ended, and that nothing was sent when it did not get there', () => {
    const over = { state: 'idle', call: null, realtimeStartedAt: null } as const
    const ended = stage({
      ...over,
      destination: checkout,
      callEnd: { reason: 'hangup', startedAt: 0, endedAt: 65_000, destination: checkout },
    })
    expect(ended).toContain('Call ended')
    expect(ended).toContain('Maestro · Checkout')
    expect(ended).toContain('Back to the assistant')
    expect(ended).not.toContain('Show the conversation')
    const missed = { conversationId: 'checkout', target: null }
    const refused = stage({
      ...over,
      destination: missed,
      callEnd: { reason: 'target', startedAt: null, endedAt: 0, destination: missed },
    })
    expect(refused).toContain('The call could not reach that conversation')
    expect(refused).toContain('Nothing you said was sent.')
  })
})

describe('what became of the words', () => {
  const item = (patch: Partial<VoiceActivityItem>): VoiceActivityItem => ({
    id: 'v',
    source: 'voice',
    toolName: 'ask_assistant',
    input: { request: 'run the tests' },
    state: null,
    status: 'done',
    startedAt: 0,
    endedAt: 1,
    ...patch,
  })
  const label = (patch: Partial<VoiceActivityItem>) =>
    activityLabel(item(patch), i18n.getFixedT('en', 'ui'), i18n.getFixedT('en', 'chat'))

  it('tells a message that waits in the queue from work that started', () => {
    expect(label({ target: 'Checkout', status: 'running' })).toBe('Sending to Checkout')
    expect(label({ target: 'Checkout', receipt: 'started' })).toBe('Checkout started on it')
    expect(label({ target: 'Checkout', receipt: 'steered' })).toBe('Added to the work in Checkout')
    expect(label({ target: 'Checkout', receipt: 'queued' })).toBe('Waiting in the queue of Checkout')
    expect(label({ target: 'Checkout', receipt: 'uncertain', status: 'uncertain' })).toBe(
      'No confirmation from Checkout'
    )
    expect(label({ target: 'Checkout', status: 'failed' })).toBe('Not delivered to Checkout')
    expect(label({})).toBe('Asked the assistant: run the tests')
  })

  it('does not say the call moved when the transfer failed', () => {
    expect(label({ toolName: 'transfer_call', input: {}, status: 'failed' })).toBe('Moving the call')
    expect(label({ toolName: 'transfer_call', input: {} })).toBe('Moved the call')
  })
})
