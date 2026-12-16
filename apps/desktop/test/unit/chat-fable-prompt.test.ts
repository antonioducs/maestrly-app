import { describe, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import { harnessFor } from '../../src/main/chat/harness/execution'
import {
  buildMaestrlyBasePrompt,
  harnessCompactionSystem,
  harnessSubagentPrompt,
} from '../../src/main/chat/harness/host-contracts'
import type { ChatBehavior } from '../../src/shared/conversation-experience'

const generic = harnessFor('anthropic', 'generic-model')
const fable = harnessFor('claude-subscription', 'claude-fable-5-1')

const prompt = (appToolsEnabled: boolean, mode: ChatBehavior, hasNotesTab: boolean, harness = generic): string =>
  buildMaestrlyBasePrompt({ harness, cwd: '/repo', appToolsEnabled, mode, hasNotesTab })

/** Prompt baseline, including the Ask exception for handoffs and projects the person wants, and generated interfaces. */
const LEGACY_PROMPT_HASHES = {
  'agent:false:false': 'a1c2721cc6f7aec162a19f408cf8a87875b6c93ff80f68a4c131cd529d7e0b31',
  'agent:false:true': 'c3d9fc0b840fac87feadae9b5c6eb5ab09410e25ced1ff604ff6f7af018d93db',
  'agent:true:false': '8d9a02169ff6cd4678b7cf7e3b649a6d0c9bc426e6f507d81e8a8717328e2060',
  'agent:true:true': 'd5b5831f270baabb40cc828f89420855eb5f77787102c115d3eadec3d487df88',
  'ask:false:false': '4bdc693fd552b6cee62ac6493591b3fd9de46ed5fe9238ca998566feb60d1f77',
  'ask:false:true': '728bd092c6fb3ca1fa9c537b4dc31cde7f429224f479e253074d169f364d99ef',
  'ask:true:false': '4c7185bfbe4e37e0bf30879b1ca86c11e714d91940858b5ae703a2ce8740849d',
  'ask:true:true': 'fefac04d098c3dd0f7d5a27612053c22050f563b0cd301b33c1992268c852197',
  'plan:false:false': 'e539aa9d29ee748a90cfd59aa33a834cc18e3e081fe6eb41f182729caed5281c',
  'plan:false:true': 'd0749671b32698a29a92ddfe75bddb1845146c74cc677641cf7f37b53a13e86f',
  'plan:true:false': '1bfb34485a028ccad77f7211b991c7d2d0122c55cdc89cd60e0603db045e8a5e',
  'plan:true:true': '8d8a5cd1556cf14b95bf54df8b874b742c6534dc1054f47d0a8a4e5a84b878c4',
  'maestro:false:false': 'a1c2721cc6f7aec162a19f408cf8a87875b6c93ff80f68a4c131cd529d7e0b31',
  'maestro:false:true': 'c3d9fc0b840fac87feadae9b5c6eb5ab09410e25ced1ff604ff6f7af018d93db',
  'maestro:true:false': '8d9a02169ff6cd4678b7cf7e3b649a6d0c9bc426e6f507d81e8a8717328e2060',
  'maestro:true:true': 'd5b5831f270baabb40cc828f89420855eb5f77787102c115d3eadec3d487df88',
}

describe('Fable 5.1 prompt fragments', () => {
  it('captures legacy prompt hashes', () => {
    const hashes: Record<string, string> = {}
    for (const mode of ['agent', 'ask', 'plan', 'maestro'] as const) {
      for (const appToolsEnabled of [false, true]) {
        for (const hasNotesTab of [false, true]) {
          hashes[`${mode}:${appToolsEnabled}:${hasNotesTab}`] = createHash('sha256')
            .update(prompt(appToolsEnabled, mode, hasNotesTab))
            .digest('hex')
        }
      }
    }
    expect(hashes).toEqual(LEGACY_PROMPT_HASHES)
  })

  it('preserves legacy prompt bytes when no profile applies', () => {
    const legacy = 'legacy\n\nprompt'
    expect(harnessSubagentPrompt(legacy, generic)).toBe(legacy)
    expect(harnessCompactionSystem(legacy, generic)).toBe(legacy)
  })

  it('replaces conflicting legacy style while preserving mode capability barriers', () => {
    const agent = prompt(true, 'agent', false, fable)
    expect(agent).toContain('brief progress updates at meaningful milestones')
    expect(agent).toContain('complete closing summary')
    expect(agent).not.toContain("don't pad with caveats, recaps or repetition")
    expect(agent).not.toContain("don't restate the question or narrate routine steps")

    expect(prompt(true, 'ask', false, fable)).toContain('ASK MODE (restricted tools)')
    expect(prompt(true, 'ask', false, fable)).toContain('Do NOT edit project files or run commands')
    expect(prompt(true, 'ask', false, fable)).toContain('when start_conversations is exposed')
    expect(prompt(true, 'plan', false, fable)).toContain('Calling review_plan ENDS your turn')
    expect(prompt(true, 'maestro', false, fable)).toBe(agent)
  })

  it('gives children role-appropriate instructions without user-facing progress', () => {
    const child = harnessSubagentPrompt('Base child contract.', fable)
    expect(child).toContain('maestrly-fable-5.1-v1')
    expect(child).toContain('report to the parent')
    expect(child).toContain('Do not address the user')
    expect(child).not.toContain('report progress to the user')
  })

  it('preserves decisions, rejected attempts, exact references and truthful checks in summaries', () => {
    const compact = harnessCompactionSystem('Legacy compact.', fable)
    expect(compact).toContain('rejected attempts')
    expect(compact).toContain('user constraints and decisions')
    expect(compact).toContain('exact references')
    expect(compact).toContain('Never invent')
  })

  it('declares the summarized progress contract and the bounded read-batching hook', () => {
    expect(fable.progress).toBe('summarized')
    expect(fable.hooks).toEqual([
      { id: 'post-tool-read-guidance', text: expect.stringContaining('group them in parallel'), maxReminders: 24 },
    ])
  })
})
