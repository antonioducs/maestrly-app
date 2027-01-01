import { readFileSync } from 'node:fs'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { closeDb, freshDb } from '../helpers/db'
import { makeConversation, makeWorkspace } from '../helpers/factories'
import { interactiveTool } from '../../src/main/chat/autonomous'
import { MAESTRO_SWARM_CONTRACT } from '../../src/main/chat/maestro-prompt'
import { MAESTRO_SWARM_TOOL_NAMES } from '../../src/main/chat/tool-policy'
import { buildTools, builtinToolNamesForMode } from '../../src/main/chat/tools'
import { enableConversationDispatchTools } from '../../src/main/chat/tools/conversation-dispatch'

const chat = path.resolve(__dirname, '../../src/main/chat')
const RUNNERS = [
  'runner.ts',
  'claude-agent-sdk/runner.ts',
  'codex-subscription/runner.ts',
  'cursor-subscription/runner.ts',
  'github-copilot/runner.ts',
  'antigravity-subscription/runner.ts',
]
const source = (file: string) => readFileSync(path.join(chat, file), 'utf8')

beforeEach(() => void freshDb())
afterEach(() => closeDb())

describe('Maestro tools across the six chat runners', () => {
  it('gives the orchestrator every Maestro tool, and no other mode any', () => {
    const conversationId = makeConversation(makeWorkspace().id, { experience: 'maestro' }).id
    const names = (mode: 'maestro' | 'agent') => {
      const enabled = builtinToolNamesForMode(mode)
      enableConversationDispatchTools(enabled, conversationId, mode)
      return Object.keys(buildTools({ enabled, makeCtx: vi.fn() }))
    }
    expect(names('maestro')).toEqual(expect.arrayContaining([...MAESTRO_SWARM_TOOL_NAMES]))
    expect(names('agent').filter((name) => (MAESTRO_SWARM_TOOL_NAMES as readonly string[]).includes(name))).toEqual([])
  })

  it('keeps them away from unattended runs, and tells the orchestrator how to reach the person', () => {
    for (const name of MAESTRO_SWARM_TOOL_NAMES) expect(interactiveTool(name), name).toBe(true)
    for (const name of ['person_decision', 'tell_person']) expect(MAESTRO_SWARM_CONTRACT).toContain(name)
    expect(MAESTRO_SWARM_CONTRACT).toContain('Never repeat it in text')
  })

  it.each(RUNNERS)('%s builds its main turn from that shared set', (file) => {
    expect(source(file)).toMatch(/enableConversationDispatchTools\(\s*\w+,/)
  })

  it('keeps native catalogs in step: Codex declares them per thread, and Antigravity defers them', () => {
    for (const file of ['codex-subscription/runner.ts', 'antigravity-subscription/runner.ts'])
      expect(source(file)).toContain('...MAESTRO_SWARM_TOOL_NAMES')
  })

  it('refuses the native Codex question before any card is shown', () => {
    const codex = source('codex-subscription/runner.ts')
    const handler = codex.slice(codex.indexOf("request.method === 'item/tool/requestUserInput' ||"))
    expect(handler.indexOf('maestroQuestionRefusal(route.conversationId)')).toBeGreaterThan(0)
    expect(handler.indexOf('maestroQuestionRefusal(route.conversationId)')).toBeLessThan(
      handler.indexOf("toolName: 'ask_question'")
    )
  })
})
