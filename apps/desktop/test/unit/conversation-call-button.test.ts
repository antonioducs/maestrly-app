import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { assistantTakesCall } from '../../src/renderer/components/chat/ConversationCallButton'
import { parseAssistantSettings } from '../../src/shared/assistant'

const on = { settings: parseAssistantSettings({}) }
const off = { settings: parseAssistantSettings({ enabled: false }) }

describe('which conversations can be called', () => {
  it('calls any chat but the assistant’s own, also before the assistant has one', () => {
    expect(assistantTakesCall({ ...on, assistantConversationId: 'assistant' }, 'notes', true)).toBe(true)
    expect(assistantTakesCall({ ...on, assistantConversationId: 'assistant' }, 'assistant', true)).toBe(false)
    expect(assistantTakesCall({ ...on, assistantConversationId: null }, 'notes', true)).toBe(true)
  })

  it('does not guess when it cannot tell which chat is the assistant’s', () => {
    expect(assistantTakesCall(on, 'notes', true)).toBe(false)
    // A project conversation is never the assistant's.
    expect(assistantTakesCall(on, 'checkout', false)).toBe(true)
  })

  it('needs the assistant on, since its window takes the call', () => {
    expect(assistantTakesCall({ ...off, assistantConversationId: null }, 'checkout', false)).toBe(false)
  })

  it('only reads: looking at a chat must not create the assistant’s conversation', () => {
    const source = readFileSync('src/renderer/components/chat/ConversationCallButton.tsx', 'utf8')
    expect(source).not.toContain('assistantInfo')
    expect(source).toContain("ownerWindow.addEventListener('focus', check)")
  })
})
