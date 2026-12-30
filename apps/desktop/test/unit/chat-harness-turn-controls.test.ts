import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  routeHarnessComposerSubmit,
  routeHarnessReasoningChange,
  steerOutcome,
} from '../../src/renderer/components/chat/harness-turn-controls'

const plain = {
  streaming: true,
  midTurnSteering: true,
  text: 'please also check the tests',
  attachmentCount: 0,
  agentMentionCount: 0,
  invokesSkill: false,
}

describe('harness active-turn renderer routing', () => {
  it('steers only ordinary text when the active execution advertises support', () => {
    expect(routeHarnessComposerSubmit(plain)).toBe('steer')
    expect(routeHarnessComposerSubmit({ ...plain, attachmentCount: 1 })).toBe('queue')
    expect(routeHarnessComposerSubmit({ ...plain, agentMentionCount: 1 })).toBe('queue')
    expect(routeHarnessComposerSubmit({ ...plain, invokesSkill: true })).toBe('queue')
    expect(routeHarnessComposerSubmit({ ...plain, text: '   ' })).toBe('queue')
  })

  it('queues when the active execution has no steering capability', () => {
    expect(routeHarnessComposerSubmit({ ...plain, midTurnSteering: false })).toBe('queue')
  })

  it('gates Maestro by the same capability as the other modes, in the route and in what the composer says', () => {
    const controls = readFileSync('src/renderer/components/chat/harness-turn-controls.ts', 'utf8')
    const view = readFileSync('src/renderer/components/chat/ChatView.tsx', 'utf8')
    expect(controls).not.toMatch(/maestro/i)
    expect(view).toContain('sendWhileStreaming={steersNow}')
    expect(view).toContain("? t('composer.placeholderSteer')")
    const steersNow = view.slice(view.indexOf('const steersNow ='), view.indexOf('sendWhileStreaming={steersNow}'))
    expect(steersNow).toContain('routeHarnessComposerSubmit({')
    expect(steersNow.slice(0, steersNow.indexOf("=== 'steer'"))).not.toContain('isMaestro')
  })

  it('queues only an instruction that was definitely refused', () => {
    expect(steerOutcome({ ok: true, accepted: true })).toBe('accepted')
    expect(steerOutcome({ ok: true, accepted: false })).toBe('queue')
    expect(steerOutcome({ ok: false, error: 'target-unavailable' })).toBe('queue')
  })

  it('never sends again an instruction that may have arrived', () => {
    expect(steerOutcome({ ok: false, error: 'uncertain' })).toBe('uncertain')
    // The call failed on the way: there is no receipt to tell.
    expect(steerOutcome(null)).toBe('uncertain')
    const view = readFileSync('src/renderer/components/chat/ChatView.tsx', 'utf8')
    expect(view).toContain('.then(settle, () => settle(null))')
    expect(view).toContain("if (outcome === 'queue') enqueueMessage(")
    // A view that holds the only copy of the text is not unloaded.
    expect(view).toContain('steers.length === 0 &&')
  })

  it('uses normal send outside streaming', () => {
    expect(routeHarnessComposerSubmit({ ...plain, streaming: false })).toBe('send')
  })

  it('applies a live effort only when the active execution accepts that exact value', () => {
    const input = {
      streaming: true,
      liveReasoningUpdate: true,
      effort: 'ultra' as const,
      liveReasoningEfforts: ['low', 'high', 'ultra'],
      liveReasoningReset: true,
    }
    expect(routeHarnessReasoningChange(input)).toBe('live-and-next-turn')
    expect(routeHarnessReasoningChange({ ...input, effort: 'off' })).toBe('live-and-next-turn')
    expect(routeHarnessReasoningChange({ ...input, effort: 'off', liveReasoningReset: false })).toBe('next-turn-only')
    expect(routeHarnessReasoningChange({ ...input, effort: 'minimal' })).toBe('next-turn-only')
    expect(routeHarnessReasoningChange({ ...input, liveReasoningUpdate: false })).toBe('next-turn-only')
    expect(routeHarnessReasoningChange({ ...input, streaming: false })).toBe('next-turn-only')
    expect(routeHarnessReasoningChange({ ...input, liveReasoningEfforts: [] })).toBe('next-turn-only')
  })

  it('works for any profile with the capability, without naming a model', () => {
    expect(
      routeHarnessReasoningChange({
        streaming: true,
        liveReasoningUpdate: true,
        effort: 'high',
        liveReasoningEfforts: ['high'],
        liveReasoningReset: false,
      })
    ).toBe('live-and-next-turn')
  })
})
