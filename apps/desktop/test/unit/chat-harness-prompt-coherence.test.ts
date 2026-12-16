import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { buildAntigravityInstructions } from '../../src/main/chat/antigravity-subscription/session'
import { buildClaudeSystemPrompt } from '../../src/main/chat/claude-agent-sdk/runner'
import {
  codexStandaloneInstructions,
  maestrlyDeveloperInstructions,
  maestrlyAstraHostInstructions,
} from '../../src/main/chat/codex-subscription/runner'
import { buildCursorHarnessContext, renderCursorEnvelopeText } from '../../src/main/chat/cursor-subscription/session'
import { buildCopilotSystemPrompt } from '../../src/main/chat/github-copilot/runner'
import { resolveGitHubCopilotHarness } from '../../src/main/chat/harness/adapters/copilot'
import { harnessRegistry } from '../../src/main/chat/harness/catalog'
import { resolveChatHarness } from '../../src/main/chat/harness/execution'
import { ASSISTANT_ROLE_PROMPT, setAssistantRoleResolver } from '../../src/main/chat/harness/assistant-role'
import { GENUI_PROMPT } from '../../src/main/chat/harness/genui-prompt'
import {
  buildHostSessionInstructions,
  buildHostTurnGuidance,
  buildMaestrlyBasePrompt,
  HOST_ASK_DISPATCH_GUIDANCE,
  HOST_WORKING_AGREEMENT,
  hostDelegatedPrompt,
  hostSubagentMemory,
  harnessSubagentPrompt,
} from '../../src/main/chat/harness/host-contracts'
import { clearBotIdentity, setBotIdentity } from '../../src/main/fleet/instance/identity'
import { parallelTasksPolicy, setBotTaskPolicy } from '../../src/main/fleet/instance/task-policy'
import { GENUI_PREVIEW_TOOL } from '../../src/shared/genui-widget'
import { buildHarnessDeveloperInstructions, buildHarnessPrompt } from '../../src/main/chat/harness/prompt-builder'
import {
  composeOpenAIChildPrompt,
  openAINativeToolsPromptOverlay,
} from '../../src/main/chat/harness/strategies/prompt-layout'
import { byokAgentsCatalog, byokUltraBlock } from '../../src/main/chat/runner'
import { APP_TOOL_POLICY, appToolAllowed } from '../../src/main/chat/tool-policy'
import { builtinToolNamesForMode, selectSubagentToolNames } from '../../src/main/chat/tools'
import { reviewPlanTool } from '../../src/main/chat/tools/review-plan'
import { CHAT_BEHAVIORS, capabilityBehaviorFor } from '../../src/shared/chat-mode'
import type { ChatBehavior } from '../../src/shared/conversation-experience'
import { closeDb, freshDb } from '../helpers/db'
import { makeConversation, makeWorkspace } from '../helpers/factories'

vi.mock('../../src/main/git-service', () => ({ gitEnvInfo: async () => null }))

const official = 'https://api.openai.com/v1'
const cases = CHAT_BEHAVIORS.flatMap((mode) =>
  [false, true].flatMap((appToolsEnabled) => {
    const scopes = mode === 'maestro' ? (['project'] as const) : (['project', 'standalone'] as const)
    return scopes.map((scope) => ({ mode, scope, appToolsEnabled }))
  })
)

// Match tool names, not ordinary prose like "Do NOT edit" or the restricted notes catalog.
function checkTools(prompt: string, mode: ChatBehavior, hasAgents = false) {
  expect(prompt.split('# Working agreement')).toHaveLength(2)
  expect(prompt).toContain(HOST_WORKING_AGREEMENT)
  expect(prompt).not.toMatch(/unless the user explicitly changes the task|NATIVELY in your tool set|Use them directly/)
  const tools = builtinToolNamesForMode(mode)
  for (const name of ['edit', 'write', 'bash']) {
    if (!tools.has(name)) expect(prompt).not.toContain('`' + name + '`')
  }
  if (!tools.has('todo_write')) expect(prompt).not.toContain('todo_write')
  if (!tools.has('review_plan')) expect(prompt).not.toContain('review_plan')
  if (tools.has('review_plan') && mode === 'plan') expect(prompt).toContain('review_plan')
  expect(/`task`|through task\b|task (?:tool|calls)|Maestrly task\b/.test(prompt)).toBe(hasAgents)
  if (tools.has('bash')) {
    expect(prompt).not.toMatch(/Dangerous actions .*ask for the user's approval/)
    expect(prompt).not.toMatch(
      /(?:all|every) (?:actions?|commands?|edits?|tool calls?) (?:need|require)s? (?:user )?approval|always ask (?:the user )?for approval/i
    )
  }
}

function checkProjectMemory(prompt: string, mode: ChatBehavior, enabled: boolean) {
  expect(prompt.match(/# Durable project memory/g)).toHaveLength(1)
  expect(prompt.includes('`memory_read`')).toBe(enabled)
  expect(prompt.includes('`memory_search`')).toBe(enabled)
  expect(prompt.includes('`memory_upsert`')).toBe(enabled && appToolAllowed(mode, 'memory_upsert'))
}

const profiles = harnessRegistry()
  .list()
  .map(({ folderId, definition }) => {
    const binding = definition.bindings[0]!
    const kind = binding.providerKind === '*' ? 'claude-subscription' : binding.providerKind
    const { harness } = resolveChatHarness(kind, folderId, official, { metadataOnly: true })
    return { folderId, harness }
  })

describe.each(profiles)('host prompts and exposed tools for $folderId', ({ folderId, harness }) => {
  it('leaves shared rules to the host', () => {
    expect(harness.profileId).toBe(folderId)
    expect(harness.prompts.styleAndWork).not.toMatch(
      /file_path:line_number|emojis|bypass (hooks|safety checks)|before editing/i
    )
  })

  it.each(cases)('base $scope $mode with app tools $appToolsEnabled', (input) => {
    const prompt = buildMaestrlyBasePrompt({ ...input, harness, cwd: '/repo', hasNotesTab: true })
    checkTools(prompt, input.mode)
    if (capabilityBehaviorFor(input.mode) === 'agent') expect(prompt).toContain('selected permission policy')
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

it('pins the complete host agreement independently of profile defaults', () => {
  expect(Buffer.byteLength(HOST_WORKING_AGREEMENT)).toBeLessThanOrEqual(600)
  expect(HOST_WORKING_AGREEMENT).toMatchInlineSnapshot(`
    "# Working agreement
    For code work, cite code as \`file_path:line_number\`. Read relevant files before editing and follow existing conventions. Verify changes when possible. Report exactly what you checked, what failed and what remains unverified. Never claim unconfirmed success. Diagnose failures before retrying or switching tactics. Never bypass hooks or safety checks. Use emojis only if the user does."
  `)
})

const matrix = cases.flatMap((input) => [false, true].map((hasAgents) => ({ ...input, hasAgents })))
// Restricted modes expose explore only in Ultra. Use that catalog for the positive cases.
const reader = { name: 'explore', source: 'built-in', description: 'Read-only exploration', prompt: 'Read only.' }
async function runnerPrompts(input: (typeof matrix)[number], cwd: string, conversationId: string) {
  const { mode, scope, hasAgents, appToolsEnabled } = input
  const maestrlyUltra = true
  const modelId = 'generic-model'
  const agents = hasAgents ? [reader] : []
  const args = {
    ...input,
    cwd,
    conversationId,
    modelId,
    projectId: scope === 'project' ? 'p' : null,
    maestrlyUltra,
    hasNotesTab: false,
    agents,
    skills: [],
    projectContext: '',
    env: 'ENV',
  }
  const prompts: Record<string, string> = {}
  const agentMode = capabilityBehaviorFor(mode) === 'agent'
  for (const id of [modelId, 'gpt-6-astra']) {
    const harness = resolveChatHarness('codex-subscription', id).harness
    const developer = harness.prompts.developerPrefix ? maestrlyAstraHostInstructions : maestrlyDeveloperInstructions
    // Codex bridges general app tools only for Agent-equivalent modes.
    const codexAppTools = appToolsEnabled && agentMode
    const base =
      scope === 'standalone'
        ? codexStandaloneInstructions({ ...args, harness, appToolsEnabled: codexAppTools }, [], agents)
        : developer(mode, [], agents, {
            conversationId,
            appToolsEnabled: codexAppTools,
            memoryToolsEnabled: codexAppTools,
          })
    prompts['Codex ' + id] = buildHarnessDeveloperInstructions(base, harness, { asyncTools: false })
  }
  prompts.Claude = buildClaudeSystemPrompt({
    ...args,
    autonomous: false,
    nativeToolsAvailable: appToolsEnabled ? ['ToolSearch'] : [],
    harness: resolveChatHarness('claude-subscription', 'claude-opus-5-5').harness,
  })
  for (const id of [modelId, 'openai/gpt-5.6-sol', 'openai/gpt-6-astra']) {
    const copilot = resolveGitHubCopilotHarness(id, harnessRegistry())
    prompts['Copilot ' + id] = buildCopilotSystemPrompt({
      ...args,
      modelId: id,
      copilot,
      harness: resolveChatHarness('github-copilot-subscription', id).harness,
    }).systemMessage
  }
  for (const id of [modelId, 'gpt-5.6-sol', 'gpt-6-astra']) {
    const harness = resolveChatHarness('openai-responses', id, official).harness
    const agentsContext = byokAgentsCatalog(agents, conversationId, !agentMode)
    const ultraContext = byokUltraBlock(harness, mode, maestrlyUltra, hasAgents)
    const nativeTools = { localShell: agentMode, applyPatch: agentMode }
    prompts['BYOK ' + id] =
      harness.prompts.layout === 'maestrly-base'
        ? [
            buildMaestrlyBasePrompt({ ...args, harness, nativeTools }),
            openAINativeToolsPromptOverlay(nativeTools, mode === 'maestro' ? 'agent' : mode),
            agentsContext,
            ultraContext,
          ]
            .filter(Boolean)
            .join('\n\n')
        : buildHarnessPrompt({ ...args, harness, agentsContext, ultraContext, nativeTools }).instructions
    const cursor = await buildCursorHarnessContext({ ...args, modelId: id })
    expect(cursor.agents.length > 0).toBe(hasAgents)
    prompts['Cursor ' + id] = renderCursorEnvelopeText(cursor.envelope)
  }
  const antigravity = await buildAntigravityInstructions(args)
  expect(antigravity.agents.length > 0).toBe(hasAgents)
  prompts.Antigravity = [
    antigravity.instructions,
    antigravity.turnReminder,
    ...Object.values(antigravity.turnSections),
    antigravity.environment,
  ].join('\n')
  return prompts
}

describe('provider instructions and tool catalogs', () => {
  let cwd: string
  let disabledId: string
  beforeAll(() => {
    freshDb()
    cwd = mkdtempSync(path.join(os.tmpdir(), 'prompt-coherence-'))
    const project = makeWorkspace({ path: cwd })
    disabledId = makeConversation(project.id, { cwd, uiPrefs: { chat: { subagentsEnabled: false } } }).id
  })
  afterEach(() => {
    vi.unstubAllEnvs()
  })
  afterAll(() => {
    closeDb()
    rmSync(cwd, { recursive: true, force: true })
  })

  it.each(matrix)('Ultra $scope $mode, app tools $appToolsEnabled, agents $hasAgents', async (input) => {
    const { mode, scope, appToolsEnabled, hasAgents } = input
    const prompts = await runnerPrompts(input, cwd, hasAgents ? 'c' : disabledId)
    for (const [name, prompt] of Object.entries(prompts)) {
      const agentMode = capabilityBehaviorFor(mode) === 'agent'
      const app = appToolsEnabled && (!name.startsWith('Codex') || agentMode)
      checkTools(prompt, mode, hasAgents)
      if (scope === 'project') checkProjectMemory(prompt, mode, app)
      else {
        expect(prompt, name).not.toContain('Project directory:')
        expect(prompt, name).toContain('# Personal chat memory')
        expect(prompt.includes('memory_upsert'), name).toBe(app && agentMode)
      }
      if (!app)
        expect(prompt, name).not.toMatch(
          /The conversation has a Notes tab|memory_(read|search|list)|(?:terminal|notes|debug|browser|memory)_\*/
        )
      const unavailable = Object.keys(APP_TOOL_POLICY).filter(
        (tool) => (!app || !appToolAllowed(mode, tool)) && prompt.includes(tool)
      )
      expect(unavailable, name).toEqual([])
      if (!agentMode) expect(prompt, name).not.toMatch(/local_shell|apply_patch/)
      if (name.startsWith('BYOK') && agentMode) expect(prompt, name).not.toMatch(/`(bash|edit|write)`/)
      if (name.startsWith('Cursor') || name === 'Antigravity') {
        expect(prompt.includes('review_plan'), name).toBe(builtinToolNamesForMode(mode).has('review_plan'))
      }
      if (name === 'Claude') expect(prompt.includes('ToolSearch')).toBe(app)
      if (name === 'Antigravity' && app) expect(prompt).toContain('call_tool')
    }
  })

  it.each(['gpt-5.6-sol', 'gpt-6-astra'])('honors disabled groups in the %s layout', (modelId) => {
    const harness = resolveChatHarness('openai-responses', modelId, official).harness
    const prompt = buildHarnessPrompt({
      harness,
      cwd,
      mode: 'design',
      appToolsEnabled: true,
      hasNotesTab: true,
      disabledAppToolGroups: ['memory', 'browser', 'terminal', 'artifacts', 'notes'],
    }).instructions
    checkProjectMemory(prompt, 'design', false)
    expect(prompt).not.toMatch(/browser_navigate|terminal_run|artifact_create|Project notes are available/)
    expect(prompt).toContain('never publish through any other path')
    expect(prompt).toContain('never expose to the network')
  })

  it('omits review in bot sessions', async () => {
    vi.stubEnv('MAESTRLY_BOT_MODE', '1')
    for (const mode of ['agent', 'plan'] as const) {
      const prompts = await runnerPrompts(
        { mode, scope: 'project', hasAgents: false, appToolsEnabled: true },
        cwd,
        disabledId
      )
      for (const prompt of Object.values(prompts)) expect(prompt).not.toContain('review_plan')
    }
  })
})

describe('delegated prompts', () => {
  it.each([false, true])('limits memory to the child catalog, standalone %s', (standalone) => {
    for (const names of [[], ['memory_read'], ['memory_read', 'memory_search', 'memory_list', 'memory_upsert']]) {
      const tools = selectSubagentToolNames({ definition: reader, readOnly: true, providedHostTools: new Set(names) })
      const delegated = hostDelegatedPrompt({
        agentName: reader.name,
        definition: reader,
        standalone,
        readOnly: true,
        toolNames: tools,
      })
      const memory = hostSubagentMemory(standalone, true, tools)
      const prompts = [
        delegated,
        ...profiles.map(({ harness }) => harnessSubagentPrompt(delegated, harness)),
        ...profiles.map(({ harness }) => harnessSubagentPrompt(reader.prompt + '\n\n' + memory, harness)),
      ]
      if (!standalone) {
        for (const { harness } of profiles) {
          if (harness.prompts.layout === 'maestrly-base') continue
          const child = composeOpenAIChildPrompt(harness, {
            cwd: '/repo',
            mode: 'ask',
            generatedInterfaces: false,
            child: { prompt: reader.prompt, memory },
          })!
          expect(child.instructions).toContain(reader.prompt)
          expect(child.instructions).not.toMatch(/start_conversations|create_workspace|preview_interface/)
          prompts.push(child.instructions)
        }
      }
      for (const prompt of prompts) {
        expect(prompt).toContain(standalone ? '# Personal chat memory' : '# Durable project memory')
        expect(prompt).not.toMatch(/memory_upsert|review_plan|todo_write|`task`/)
        for (const name of ['memory_read', 'memory_search']) expect(prompt.includes(name)).toBe(tools.has(name))
      }
    }
  })
  it.each([false, true])('keeps writes only for workers with memory_upsert, standalone %s', (standalone) => {
    expect(hostSubagentMemory(standalone, false, ['memory_read'])).not.toContain('memory_upsert')
    expect(hostSubagentMemory(standalone, false, ['memory_read', 'memory_upsert'])).toContain('memory_upsert')
    expect(hostSubagentMemory(standalone, true, ['memory_read', 'memory_upsert'])).not.toContain('memory_upsert')
  })
})

describe('host session/turn prompt split', () => {
  const codexGeneric = resolveChatHarness('codex-subscription', 'generic-model').harness
  const codexAstra = resolveChatHarness('codex-subscription', 'gpt-6-astra').harness
  const claudeOpus = resolveChatHarness('claude-subscription', 'claude-opus-5').harness

  afterEach(() => {
    vi.unstubAllEnvs()
    setAssistantRoleResolver(null)
    clearBotIdentity('/bot/chat')
    setBotTaskPolicy('bot-conv', null)
  })

  it.each([
    { label: 'Codex generic', harness: codexGeneric, nativeOperatingPrompt: false },
    { label: 'Codex Astra', harness: codexAstra, nativeOperatingPrompt: true },
    { label: 'Claude reusable', harness: claudeOpus, nativeOperatingPrompt: false },
    { label: 'Claude native-op', harness: claudeOpus, nativeOperatingPrompt: true },
  ])(
    'keeps session instructions stable across mode, tool, design, memory and genui switches ($label)',
    ({ harness, nativeOperatingPrompt }) => {
      for (const scope of ['project', 'standalone'] as const) {
        const baseline = buildHostSessionInstructions({
          harness,
          cwd: '/repo',
          conversationId: 'conv-1',
          scope,
          mode: 'agent',
          appToolsEnabled: true,
          hasNotesTab: true,
          generatedInterfaces: true,
          nativeOperatingPrompt,
        })
        expect(baseline.split('# Working agreement')).toHaveLength(2)
        expect(baseline).toContain(HOST_WORKING_AGREEMENT)
        // Session instructions must stay free of volatile turn rules and caller-composed sections.
        expect(baseline).not.toMatch(
          /supersedes previous|# Maestrly Design mode|# Durable project memory|# Personal chat memory|# Interactive answers|inline-html|preview_interface|review_plan|Maestrly app tools|ASK MODE|PLAN MODE|use_skill|`task`|# Maestro swarm contract|Maestrly Ultra|# Shell|Keep native Astra/
        )
        const modes = scope === 'standalone' ? (['agent', 'plan', 'ask', 'design'] as const) : CHAT_BEHAVIORS
        for (const mode of modes) {
          for (const appToolsEnabled of [false, true]) {
            for (const generatedInterfaces of [true, false]) {
              const variant = buildHostSessionInstructions({
                harness,
                cwd: '/repo',
                conversationId: 'conv-1',
                scope,
                mode,
                appToolsEnabled,
                disabledAppToolGroups: appToolsEnabled ? ['memory', 'browser'] : undefined,
                hasNotesTab: !appToolsEnabled,
                generatedInterfaces,
                nativeTools: { localShell: appToolsEnabled, applyPatch: appToolsEnabled },
                nativeOperatingPrompt,
              })
              expect(variant).toBe(baseline)
            }
          }
        }
      }
    }
  )

  it('maps project nativeOperatingPrompt to Astra vs standard Codex host contracts', () => {
    const standardSession = buildHostSessionInstructions({
      harness: codexGeneric,
      cwd: '/repo',
      scope: 'project',
      mode: 'agent',
      appToolsEnabled: true,
      hasNotesTab: true,
      nativeOperatingPrompt: false,
    })
    const astraSession = buildHostSessionInstructions({
      harness: codexAstra,
      cwd: '/repo',
      scope: 'project',
      mode: 'agent',
      appToolsEnabled: true,
      hasNotesTab: true,
      nativeOperatingPrompt: true,
    })
    expect(standardSession).toContain('Maestrly renders GFM and Mermaid')
    expect(standardSession).toContain(HOST_WORKING_AGREEMENT)
    expect(astraSession).toBe(HOST_WORKING_AGREEMENT)

    const turnFor = (mode: ChatBehavior, nativeOperatingPrompt: boolean) =>
      buildHostTurnGuidance({
        harness: nativeOperatingPrompt ? codexAstra : codexGeneric,
        cwd: '/repo',
        scope: 'project',
        mode,
        appToolsEnabled: capabilityBehaviorFor(mode) === 'agent',
        memoryToolsEnabled: capabilityBehaviorFor(mode) === 'agent',
        hasNotesTab: false,
        nativeOperatingPrompt,
      })

    expect(turnFor('agent', false)).toContain('This turn is Agent mode:')
    expect(turnFor('plan', false)).toContain('This turn is Plan mode:')
    expect(turnFor('ask', false)).toContain('This turn is Ask mode:')
    expect(turnFor('ask', false)).toContain(HOST_ASK_DISPATCH_GUIDANCE)
    expect(turnFor('design', false)).toContain('This turn is Design mode with Agent-equivalent capabilities')
    expect(turnFor('maestro', false)).toContain('This turn is Maestro mode with Agent-equivalent capabilities')

    expect(turnFor('agent', true)).toContain('Agent mode: complete and verify authorized work')
    expect(turnFor('plan', true)).toContain('Plan mode: investigate read-only')
    expect(turnFor('ask', true)).toContain('Ask mode is read-only. Do not edit files or run commands.')
    expect(turnFor('design', true)).toContain('Design mode has Agent-equivalent capabilities')
    expect(turnFor('maestro', true)).toContain('Maestro mode: complete and verify authorized work')
  })

  it('preserves standalone style, assistant role, bot identity and bot task policy in session instructions', () => {
    setAssistantRoleResolver((id) => id === 'assistant-conv')
    const assistantSession = buildHostSessionInstructions({
      harness: codexGeneric,
      cwd: '/standalone/dir',
      conversationId: 'assistant-conv',
      scope: 'standalone',
      mode: 'agent',
      appToolsEnabled: true,
      hasNotesTab: true,
      nativeOperatingPrompt: false,
    })
    expect(assistantSession).toContain('This is a standalone conversation, with no project or repository.')
    expect(assistantSession).toContain('The private working directory is /standalone/dir.')
    expect(assistantSession).not.toContain('Project directory:')
    expect(assistantSession).toContain(ASSISTANT_ROLE_PROMPT)
    if (codexGeneric.prompts.chatStyle?.trim()) {
      expect(assistantSession).toContain(codexGeneric.prompts.chatStyle.trim())
    }
    expect(assistantSession).toContain(HOST_WORKING_AGREEMENT)
    expect(assistantSession).toContain('Mermaid DIAGRAMS')

    vi.stubEnv('MAESTRLY_BOT_MODE', '1')
    setBotIdentity('/bot/chat', {
      botId: 'scout',
      name: 'Scout',
      instructions: 'Track updates.',
      ceiling: 'ask',
      selection: null,
      compaction: null,
      gateway: { peersEnabled: false, artifactsEnabled: false, desktopBridgeEnabled: false },
    })
    setBotTaskPolicy('bot-conv', () => parallelTasksPolicy(3))

    const botSession = buildHostSessionInstructions({
      harness: codexGeneric,
      cwd: '/bot/chat',
      conversationId: 'bot-conv',
      scope: 'standalone',
      mode: 'plan',
      appToolsEnabled: true,
      hasNotesTab: true,
      nativeOperatingPrompt: false,
    })
    expect(botSession).toContain('This is your persistent bot conversation, with no project or repository.')
    expect(botSession).toContain('# Bot identity\nYour name is Scout.')
    expect(botSession).toContain('at most 3 run at once')
    expect(botSession).not.toContain(ASSISTANT_ROLE_PROMPT)

    const botTurn = buildHostTurnGuidance({
      harness: codexGeneric,
      cwd: '/bot/chat',
      conversationId: 'bot-conv',
      scope: 'standalone',
      mode: 'plan',
      appToolsEnabled: false,
      memoryToolsEnabled: false,
      hasNotesTab: false,
      nativeOperatingPrompt: false,
    })
    expect(botTurn).toContain('supersedes previous')
    expect(botTurn).not.toContain('# Personal chat memory')
    expect(botTurn).not.toContain('review_plan')
  })

  it('rejects Maestro mode in standalone turn guidance', () => {
    expect(() =>
      buildHostTurnGuidance({
        harness: codexGeneric,
        cwd: '/standalone/dir',
        scope: 'standalone',
        mode: 'maestro',
        appToolsEnabled: true,
        memoryToolsEnabled: true,
        hasNotesTab: true,
        nativeOperatingPrompt: false,
      })
    ).toThrow('project-required')
  })

  it.each(
    cases.flatMap((entry) =>
      [false, true].flatMap((nativeOperatingPrompt) =>
        [false, true].flatMap((memoryToolsEnabled) =>
          [true, false].map((generatedInterfaces) => ({
            ...entry,
            nativeOperatingPrompt,
            memoryToolsEnabled,
            generatedInterfaces,
          }))
        )
      )
    )
  )(
    'keeps combined session + turn coherent ($scope $mode native=$nativeOperatingPrompt app=$appToolsEnabled mem=$memoryToolsEnabled genui=$generatedInterfaces)',
    ({ scope, mode, appToolsEnabled, nativeOperatingPrompt, memoryToolsEnabled, generatedInterfaces }) => {
      const harness = nativeOperatingPrompt ? codexAstra : codexGeneric
      const input = {
        harness,
        cwd: '/repo',
        conversationId: 'conv-coherence',
        scope,
        mode,
        appToolsEnabled,
        hasNotesTab: false,
        generatedInterfaces,
        nativeOperatingPrompt,
      }
      const session = buildHostSessionInstructions(input)
      const turn = buildHostTurnGuidance({ ...input, memoryToolsEnabled })
      const combined = [session, turn].join('\n\n')
      const agentMode = capabilityBehaviorFor(mode) === 'agent'

      expect(turn).toContain('supersedes previous')
      expect(turn).not.toContain('# Working agreement')
      checkTools(combined, mode, false)

      if (scope === 'project') {
        checkProjectMemory(combined, mode, memoryToolsEnabled)
        if (appToolsEnabled && !memoryToolsEnabled) expect(turn).not.toContain('memory_*')
      } else {
        expect(combined).not.toContain('Project directory:')
        expect(combined.match(/# Personal chat memory/g)).toHaveLength(1)
        expect(combined.includes('memory_read')).toBe(memoryToolsEnabled)
        expect(combined.includes('memory_search')).toBe(memoryToolsEnabled)
        expect(combined.includes('memory_list')).toBe(memoryToolsEnabled)
        expect(combined.includes('memory_upsert')).toBe(memoryToolsEnabled && agentMode)
      }

      if (mode === 'design') {
        expect(turn.match(/# Maestrly Design mode — design-v2/g)).toHaveLength(1)
      } else {
        expect(combined).not.toContain('# Maestrly Design mode')
      }

      if (generatedInterfaces) {
        expect(turn).toContain('# Interactive answers')
        expect(turn).toContain('inline-html')
        expect(turn.includes(GENUI_PREVIEW_TOOL)).toBe(appToolsEnabled)
        if (appToolsEnabled) expect(turn).toContain(GENUI_PROMPT)
      } else {
        expect(combined).not.toContain('# Interactive answers')
        expect(combined).not.toContain('inline-html')
        expect(combined).not.toContain(GENUI_PREVIEW_TOOL)
        expect(turn).toContain('Generated interfaces are disabled')
      }

      if (!appToolsEnabled && !memoryToolsEnabled) {
        expect(combined).not.toMatch(
          /The conversation has a Notes tab|memory_(read|search|list)|(?:terminal|notes|debug|browser|memory)_\*/
        )
        const leaked = Object.keys(APP_TOOL_POLICY).filter((tool) => combined.includes(tool))
        expect(leaked).toEqual([])
      }
      if (appToolsEnabled) {
        const disallowed = Object.keys(APP_TOOL_POLICY).filter(
          (tool) => !appToolAllowed(mode, tool) && combined.includes(tool)
        )
        expect(disallowed).toEqual([])
      }
    }
  )

  it('honors disabled app-tool groups and mode switches without changing session instructions', () => {
    const disabledAppToolGroups = ['memory', 'browser', 'terminal', 'artifacts', 'notes'] as const
    for (const scope of ['project', 'standalone'] as const) {
      const sessionPlan = buildHostSessionInstructions({
        harness: codexGeneric,
        cwd: '/repo',
        scope,
        mode: 'plan',
        appToolsEnabled: false,
        hasNotesTab: true,
        generatedInterfaces: true,
        nativeOperatingPrompt: false,
      })
      const sessionDesign = buildHostSessionInstructions({
        harness: codexGeneric,
        cwd: '/repo',
        scope,
        mode: 'design',
        appToolsEnabled: true,
        disabledAppToolGroups,
        hasNotesTab: true,
        generatedInterfaces: false,
        nativeOperatingPrompt: false,
      })
      expect(sessionDesign).toBe(sessionPlan)

      const turnDesignDisabled = buildHostTurnGuidance({
        harness: codexGeneric,
        cwd: '/repo',
        scope,
        mode: 'design',
        appToolsEnabled: true,
        memoryToolsEnabled: true,
        disabledAppToolGroups,
        hasNotesTab: true,
        generatedInterfaces: false,
        nativeOperatingPrompt: false,
      })
      expect(turnDesignDisabled).toContain('supersedes previous')
      expect(turnDesignDisabled).toContain('# Maestrly Design mode — design-v2')
      expect(turnDesignDisabled).not.toMatch(/browser_navigate|terminal_run|artifact_create|memory_read|memory_upsert/)
      expect(turnDesignDisabled).toContain('never publish through any other path')
      expect(turnDesignDisabled).toContain('never expose to the network')
      expect(turnDesignDisabled).toContain('Generated interfaces are disabled')

      const turnBackToAgent = buildHostTurnGuidance({
        harness: codexGeneric,
        cwd: '/repo',
        scope,
        mode: 'agent',
        appToolsEnabled: true,
        memoryToolsEnabled: true,
        hasNotesTab: true,
        generatedInterfaces: true,
        nativeOperatingPrompt: false,
      })
      expect(turnBackToAgent).toContain('supersedes previous')
      expect(turnBackToAgent).not.toContain('# Maestrly Design mode')
      expect(turnBackToAgent).toContain('memory_read')
      expect(turnBackToAgent).toContain('memory_upsert')
      expect(turnBackToAgent).toContain(GENUI_PROMPT)
    }
  })

  it('omits review_plan in bot mode for both project and standalone turn guidance', () => {
    vi.stubEnv('MAESTRLY_BOT_MODE', '1')
    for (const scope of ['project', 'standalone'] as const) {
      for (const nativeOperatingPrompt of [false, true]) {
        const turn = buildHostTurnGuidance({
          harness: nativeOperatingPrompt ? codexAstra : codexGeneric,
          cwd: '/repo',
          scope,
          mode: 'plan',
          appToolsEnabled: true,
          memoryToolsEnabled: true,
          hasNotesTab: false,
          nativeOperatingPrompt,
        })
        expect(turn).not.toContain('review_plan')
      }
    }
  })
})
