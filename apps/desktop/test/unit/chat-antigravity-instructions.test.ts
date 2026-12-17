import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { closeDb, freshDb } from '../helpers/db'
import { buildAntigravityInstructions } from '../../src/main/chat/antigravity-subscription/session'
import { MAESTRO_SWARM_CONTRACT } from '../../src/main/chat/maestro-prompt'
import { clearMaestroWorkerTurn, recordMaestroWorkerTurn } from '../../src/main/chat/maestro-worker-turn'
import { createDefaultMaestroConfig, type MaestroTurnSnapshotV1 } from '../../src/shared/maestro'

const h = vi.hoisted(() => ({ git: vi.fn() }))
vi.mock('../../src/main/git-service', () => ({ gitEnvInfo: h.git }))

let cwd: string

const occurrences = (text: string, needle: string) => text.split(needle).length - 1

const frozenMaestroTurn = (): MaestroTurnSnapshotV1 => {
  const config = createDefaultMaestroConfig()
  return {
    version: config.version,
    strategy: config.strategy,
    pool: config.pool,
    source: 'safe-default',
    diagnostics: [],
    frozenAt: 1,
  }
}

const build = (overrides: Partial<Parameters<typeof buildAntigravityInstructions>[0]> = {}) =>
  buildAntigravityInstructions({
    projectId: 'p1',
    cwd,
    conversationId: 'c1',
    mode: 'agent',
    modelId: 'gemini-4-argon',
    ...overrides,
  })

beforeEach(() => {
  freshDb()
  cwd = mkdtempSync(path.join(os.tmpdir(), 'antigravity-instructions-'))
  writeFileSync(path.join(cwd, 'AGENTS.md'), 'PROJECT_RULE_SENTINEL')
  h.git.mockResolvedValue({ branch: 'feature-branch', dirty: false })
})

afterEach(() => {
  closeDb()
  rmSync(cwd, { recursive: true, force: true })
})

describe('Antigravity instructions', () => {
  it.each(['gemini-4-argon', 'gemini-3.1-pro'])(
    'carry the project instructions and the subagent catalog the base layout leaves to the runtime (%s)',
    async (modelId) => {
      const { instructions, agents, turnReminder, turnSections } = await build({ modelId })
      expect(instructions).toContain('PROJECT_RULE_SENTINEL')
      expect(agents.map((agent) => agent.name)).toContain('explore')
      expect(turnSections.agents).toContain('Available Maestrly agents:\n- explore')
      // Separate headings keep the catalogs from reading as part of the project's AGENTS.md.
      expect(instructions).not.toContain('Available Maestrly agents:')
      expect(turnSections.agents).toContain('# Subagents\nMaestrly can delegate')
      expect(instructions).toMatch(/\n\n# Maestrly on Antigravity\nYou are running inside Maestrly/)
      expect(occurrences(turnReminder, '# Durable project memory')).toBe(1)
    }
  )

  it('apply the Gemini profile to Gemini models and the default style to the others', async () => {
    const argon = await build({ modelId: 'gemini-4-argon' })
    expect(argon.instructions).toContain('# Errors and persistence')
    expect(argon.instructions).not.toContain('Be concise, direct and objective')
    const pro = await build({ modelId: 'gemini-3.1-pro' })
    expect(pro.instructions).not.toContain('# Errors and persistence')
    expect(pro.instructions).toContain('Be concise, direct and objective')
  })

  it('binds project rules but keeps mode, catalogs, Ultra and interface settings out of the hash', async () => {
    const agent = await build({ appToolsEnabled: true, generatedInterfaces: true })
    for (const mode of ['ask', 'plan', 'design', 'maestro'] as const) {
      const current = await build({
        mode,
        maestrlyUltra: true,
        generatedInterfaces: false,
        disabledAppToolGroups: ['memory'],
      })
      expect(current.instructions).toBe(agent.instructions)
      expect(current.instructionHash).toBe(agent.instructionHash)
      expect(current.turnReminder).toContain(`Maestrly mode: ${mode}.`)
      expect(current.turnSections.interfaces).toContain('disabled')
    }
    writeFileSync(path.join(cwd, 'AGENTS.md'), 'Revised instructions')
    expect((await build()).instructionHash).not.toBe(agent.instructionHash)
  })

  it('keep the date and git state out of the hashed contract', async () => {
    const clean = await build()
    h.git.mockResolvedValue({ branch: 'feature-branch', dirty: true })
    const dirty = await build()
    expect(clean.instructions).not.toContain("Today's date")
    expect(clean.instructions).not.toContain('feature-branch')
    expect(dirty.instructionHash).toBe(clean.instructionHash)
    expect(clean.environment).toMatch(
      /^Today's date: \d{4}-\d{2}-\d{2}\. Project directory: .+\. Git branch: feature-branch \(clean\)\.$/
    )
    expect(dirty.environment).toContain('(uncommitted changes)')
  })

  it('restate the mode, the tools and the project path for resumed sessions', async () => {
    const { turnReminder } = await build({ mode: 'plan' })
    expect(turnReminder).toContain('Maestrly mode: plan.')
    expect(turnReminder).toContain('<maestrly_tools>')
    expect(turnReminder).toContain(cwd)
  })

  it('let Maestrly instructions take precedence over the native Antigravity agent prompt', async () => {
    const { instructions } = await build()
    expect(instructions).toContain('Maestrly instructions override')
    expect(instructions).toContain('<artifacts>')
    expect(instructions).toContain('brain/')
    expect(instructions).toContain('file_path:line_number')
    expect(instructions).toContain('file://')
    expect(instructions).toContain('<user_information>')
    expect(instructions).toContain(`workspace and command cwd: ${cwd}`)
    expect(instructions).toContain('Use only the tools <maestrly_tools> describes')
    expect(instructions).toContain('Built-in Antigravity tools are disabled')
  })

  it('scope Maestro worker restrictions to the turn and keep the session hash', async () => {
    const plan = await build({ mode: 'plan' })
    expect(plan.turnReminder).toContain('`ask_question`')
    expect(plan.turnReminder).toContain('Approval starts implementation in a new turn.')
    const controller = new AbortController()
    const token = {}
    recordMaestroWorkerTurn({ token, conversationId: 'c1', orchestratorConversationId: 'o1', signal: controller.signal })
    try {
      const workerPlan = await build({ mode: 'plan' })
      expect(workerPlan.turnReminder).not.toContain('`ask_question`')
      expect(workerPlan.turnReminder).toContain('submits your plan to the Maestro orchestrator')
      expect(workerPlan.instructionHash).toBe(plan.instructionHash)
      const workerAgent = await build({ mode: 'agent' })
      expect(workerAgent.turnReminder).not.toContain('`review_plan`')
      expect(workerAgent.instructionHash).toBe(plan.instructionHash)
    } finally {
      clearMaestroWorkerTurn('c1', token)
    }
  })

  it('give the Maestro orchestrator the swarm contract once and keep its skill catalog', async () => {
    const skillDir = path.join(cwd, '.agents', 'skills', 'sentinel-skill')
    mkdirSync(skillDir, { recursive: true })
    writeFileSync(path.join(skillDir, 'SKILL.md'), '---\nname: sentinel-skill\ndescription: Sentinel skill.\n---\nBody')
    const agent = await build({ mode: 'agent' })
    expect(agent.skills.map((skill) => skill.name)).toContain('sentinel-skill')
    const maestro = await build({ mode: 'maestro', maestro: frozenMaestroTurn() })
    expect(occurrences(maestro.turnReminder, MAESTRO_SWARM_CONTRACT)).toBe(1)
    expect(maestro.skills.map((skill) => skill.name)).toContain('sentinel-skill')
    expect(maestro.turnSections.skills).toContain('sentinel-skill')
    expect(maestro.instructionHash).toBe(agent.instructionHash)
    expect(maestro.turnReminder).toContain('# Maestro Agent Pool')
    expect(maestro.turnReminder).toContain('Strategy: balanced')
  })

  it('compose a standalone chat as a general assistant with personal memory only', async () => {
    const { instructions, turnReminder } = await build({ projectId: null })
    expect(instructions).toContain('general assistant inside the Maestrly app')
    expect(instructions).not.toContain('coding assistant inside the Maestrly app')
    expect(instructions).not.toContain('PROJECT_RULE_SENTINEL')
    expect(occurrences(turnReminder, '# Personal chat memory')).toBe(1)
    expect(instructions).not.toContain('# Durable project memory')
  })
})
