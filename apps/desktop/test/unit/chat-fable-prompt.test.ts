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
  'agent:false:false': 'd9704207a7431c8cb1c9845c1aa998ca2fc09ae56dc770acb7a815fbc43916c8',
  'agent:false:true': 'd9704207a7431c8cb1c9845c1aa998ca2fc09ae56dc770acb7a815fbc43916c8',
  'agent:true:false': '12500d4678ceecee3b448192bded18941ce73769c2b69faa635f60c5e5c8d6e0',
  'agent:true:true': 'd5b9485577f3cffa7b58789bb8f2648b65ebea0c66508a27106cf1e6c40ee31b',
  'ask:false:false': 'd8d43712ff73c12a427b5be853363d2ea042140d2eeeb5590cb7f8eca7b3f6b4',
  'ask:false:true': 'd8d43712ff73c12a427b5be853363d2ea042140d2eeeb5590cb7f8eca7b3f6b4',
  'ask:true:false': '0bd88d9e9bf3ab28625847e18d2df72a3812dd7a80ce9efd0f8db2b395d9fabe',
  'ask:true:true': '98fe9aa03848ae52122bf6c671b09dd68f28bff9daf613fe5c97925cbf3c9045',
  'plan:false:false': '04f991ec111d20f0fced518a60ba2abefaf2c1c75e3d50a32d1fb0af930d710d',
  'plan:false:true': '04f991ec111d20f0fced518a60ba2abefaf2c1c75e3d50a32d1fb0af930d710d',
  'plan:true:false': '1040b8d0b46696371e4a90432e957cae8c66132b932369ef19f81a5e2e99069a',
  'plan:true:true': '299fc2ceb09ef981d84759020a41c53dd2301875ddd64f6d8b1e1a01fe4adde9',
  'maestro:false:false': 'd9704207a7431c8cb1c9845c1aa998ca2fc09ae56dc770acb7a815fbc43916c8',
  'maestro:false:true': 'd9704207a7431c8cb1c9845c1aa998ca2fc09ae56dc770acb7a815fbc43916c8',
  'maestro:true:false': '12500d4678ceecee3b448192bded18941ce73769c2b69faa635f60c5e5c8d6e0',
  'maestro:true:true': 'd5b9485577f3cffa7b58789bb8f2648b65ebea0c66508a27106cf1e6c40ee31b',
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
