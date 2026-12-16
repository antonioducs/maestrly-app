import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { buildAntigravityInstructions } from '../../src/main/chat/antigravity-subscription/session'
import { buildCursorHarnessContext, renderCursorEnvelopeText } from '../../src/main/chat/cursor-subscription/session'
import { harnessRegistry } from '../../src/main/chat/harness/catalog'
import { resolveChatHarness } from '../../src/main/chat/harness/execution'
import { buildMaestrlyBasePrompt } from '../../src/main/chat/harness/host-contracts'
import { appToolAllowed } from '../../src/main/chat/tool-policy'
import { builtinToolNamesForMode } from '../../src/main/chat/tools'
import { reviewPlanTool } from '../../src/main/chat/tools/review-plan'
import { CHAT_BEHAVIORS } from '../../src/shared/chat-mode'
import type { ChatBehavior } from '../../src/shared/conversation-experience'
import { closeDb, freshDb } from '../helpers/db'
import { makeConversation, makeWorkspace } from '../helpers/factories'

vi.mock('../../src/main/git-service', () => ({ gitEnvInfo: async () => null }))

const cases = CHAT_BEHAVIORS.flatMap((mode) =>
  [false, true].flatMap((appToolsEnabled) => {
    const scopes = mode === 'maestro' ? (['project'] as const) : (['project', 'standalone'] as const)
    return scopes.map((scope) => ({ mode, scope, appToolsEnabled }))
  })
)

// Match tool names, not ordinary prose like "Do NOT edit" or the restricted notes catalog.
function checkTools(prompt: string, mode: ChatBehavior, hasAgents = false) {
  const tools = builtinToolNamesForMode(mode)
  for (const name of ['edit', 'write', 'bash']) {
    if (!tools.has(name)) expect(prompt).not.toContain('`' + name + '`')
  }
  if (!tools.has('todo_write')) expect(prompt).not.toContain('todo_write')
  if (!tools.has('review_plan')) expect(prompt).not.toContain('review_plan')
  if (tools.has('review_plan') && mode === 'plan') expect(prompt).toContain('review_plan')
  expect(/`task`|through task\b/.test(prompt)).toBe(hasAgents)
  if (tools.has('bash')) {
    expect(prompt).not.toMatch(/Dangerous actions .*ask for the user's approval/)
    expect(prompt).toContain('selected permission policy')
  }
}

function checkProjectMemory(prompt: string, mode: ChatBehavior, enabled: boolean) {
  expect(prompt.match(/# Durable project memory/g)).toHaveLength(1)
  expect(prompt.includes('`memory_read`')).toBe(enabled)
  expect(prompt.includes('`memory_search`')).toBe(enabled)
  expect(prompt.includes('`memory_upsert`')).toBe(enabled && appToolAllowed(mode, 'memory_upsert'))
}

const profiles = harnessRegistry().list().map(({ folderId, definition }) => {
  const binding = definition.bindings[0]!
  const kind = binding.providerKind === '*' ? 'claude-subscription' : binding.providerKind
  const { harness } = resolveChatHarness(kind, folderId, 'https://api.openai.com/v1', { metadataOnly: true })
  return { folderId, harness }
})

describe.each(profiles)('host prompts and exposed tools for $folderId', ({ folderId, harness }) => {
  it('preserves clickable code references in the resolved style and work instructions', () => {
    expect(harness.profileId).toBe(folderId)
    expect(harness.prompts.styleAndWork).toContain('file_path:line_number')
  })

  it.each(cases)('base $scope $mode with app tools $appToolsEnabled', (input) => {
    const base = buildMaestrlyBasePrompt({ ...input, harness, cwd: '/repo', hasNotesTab: true })
    // The legacy Responses layouts keep their profile text in base instead of styleAndWork.
    const prompt = [base, harness.prompts.base].filter(Boolean).join('\n\n')
    checkTools(prompt, input.mode)
    if (input.scope === 'project') {
      checkProjectMemory(prompt, input.mode, input.appToolsEnabled)
      const tools = builtinToolNamesForMode(input.mode)
      for (const name of ['read', 'edit', 'write', 'bash', 'todo_write']) {
        expect(prompt.includes('`' + name + '`')).toBe(tools.has(name))
      }
    }
  })

  it('omits memory tools when that app group is disabled', () => {
    const prompt = buildMaestrlyBasePrompt({
      harness,
      cwd: '/repo',
      mode: 'agent',
      appToolsEnabled: true,
      hasNotesTab: true,
      disabledAppToolGroups: ['memory'],
    })
    checkProjectMemory(prompt, 'agent', false)
  })
})

describe('plan review', () => {
  it('reserves plan review for Plan mode or requested review before implementation', () => {
    expect(reviewPlanTool.description).toContain('Plan mode')
    expect(reviewPlanTool.description).toMatch(/Agent.*only when the user asks/)
    expect(reviewPlanTool.description).not.toContain('non-trivial changes')
  })
})

describe('provider instructions and tool catalogs', () => {
  let cwd: string
  beforeAll(() => {
    freshDb()
    cwd = mkdtempSync(path.join(os.tmpdir(), 'prompt-coherence-'))
  })
  afterEach(() => {
    vi.unstubAllEnvs()
  })
  afterAll(() => {
    closeDb()
    rmSync(cwd, { recursive: true, force: true })
  })

  async function checkProviders(
    mode: ChatBehavior,
    projectId: string | null,
    appToolsEnabled: boolean,
    conversationId = 'c',
    maestrlyUltra = false
  ) {
    const args = { cwd, conversationId, projectId, mode, appToolsEnabled, maestrlyUltra, modelId: 'generic-model' }
    const antigravity = await buildAntigravityInstructions(args)
    const cursor = await buildCursorHarnessContext(args)
    for (const [prompt, agents] of [
      [antigravity.instructions + '\n' + antigravity.environment, antigravity.agents],
      [renderCursorEnvelopeText(cursor.envelope), cursor.agents],
    ] as const) {
      checkTools(prompt, mode, agents.length > 0)
      expect(prompt.includes('review_plan')).toBe(builtinToolNamesForMode(mode).has('review_plan'))
      if (projectId) checkProjectMemory(prompt, mode, appToolsEnabled)
      else expect(prompt).not.toContain('Project directory:')
      if (!appToolsEnabled) expect(prompt).not.toContain('The conversation has a Notes tab')
    }
  }

  it.each(cases)('$scope $mode with app tools $appToolsEnabled', async ({ mode, scope, appToolsEnabled }) => {
    await checkProviders(mode, scope === 'project' ? 'p' : null, appToolsEnabled)
  })

  it.each(['ask', 'plan'] as const)('allows read-only exploration in Ultra %s', async (mode) => {
    await checkProviders(mode, 'p', true, 'c', true)
  })

  it('omits review in bot sessions', async () => {
    vi.stubEnv('MAESTRLY_BOT_MODE', '1')
    await checkProviders('agent', 'p', true)
    await checkProviders('plan', 'p', true)
  })

  it('omits delegation in Ultra when subagents are disabled', async () => {
    const project = makeWorkspace({ path: cwd })
    const conversation = makeConversation(project.id, { cwd, uiPrefs: { chat: { subagentsEnabled: false } } })
    await checkProviders('agent', project.id, false, conversation.id, true)
  })
})
