import { readFileSync } from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { interactiveTool } from '../../src/main/chat/autonomous'
import { maestrlyDeveloperInstructions } from '../../src/main/chat/codex-subscription/runner'
import { MAESTRO_PLAN_GUARD_PROMPT } from '../../src/main/chat/plan-guard'
import {
  clearMaestroWorkerTurn,
  currentMaestroWorkerTurn,
  recordMaestroWorkerTurn,
  stageChatPlan,
} from '../../src/main/chat/maestro-worker-turn'
import { builtinToolNamesForMode } from '../../src/main/chat/tools'
import { reviewPlanTool } from '../../src/main/chat/tools/review-plan'
import { clearPlan, getPending } from '../../src/main/plan-broker'

afterEach(() => {
  clearPlan('worker-1')
  clearPlan('human-1')
})

describe('maestro worker turn provenance and tool boundaries', () => {
  it('tracks live Maestro worker turns and expires on clear or abort', () => {
    const controller = new AbortController()
    const token = {}
    recordMaestroWorkerTurn({
      token,
      conversationId: 'worker-1',
      orchestratorConversationId: 'orch-1',
      signal: controller.signal,
    })

    expect(currentMaestroWorkerTurn('worker-1')).toMatchObject({
      conversationId: 'worker-1',
      orchestratorConversationId: 'orch-1',
    })

    // Wrong token does not clear an active turn.
    clearMaestroWorkerTurn('worker-1', {})
    expect(currentMaestroWorkerTurn('worker-1')?.orchestratorConversationId).toBe('orch-1')

    // Aborting expires the turn immediately.
    controller.abort()
    expect(currentMaestroWorkerTurn('worker-1')).toBeNull()

    // Re-recording and clearing with the matching token removes it.
    const nextController = new AbortController()
    const nextToken = {}
    recordMaestroWorkerTurn({
      token: nextToken,
      conversationId: 'worker-1',
      orchestratorConversationId: 'orch-1',
      signal: nextController.signal,
    })
    clearMaestroWorkerTurn('worker-1', nextToken)
    expect(currentMaestroWorkerTurn('worker-1')).toBeNull()
  })

  it('removes ask_question in all modes and review_plan outside plan mode for Maestro workers', () => {
    for (const mode of ['agent', 'design', 'ask'] as const) {
      const tools = builtinToolNamesForMode(mode, { maestroWorker: true })
      expect(tools.has('ask_question')).toBe(false)
      expect(tools.has('review_plan')).toBe(false)
    }

    const planTools = builtinToolNamesForMode('plan', { maestroWorker: true })
    expect(planTools.has('ask_question')).toBe(false)
    expect(planTools.has('review_plan')).toBe(true)

    // Non-worker turns retain existing behavior.
    const humanAgentTools = builtinToolNamesForMode('agent')
    expect(humanAgentTools.has('ask_question')).toBe(true)
    expect(humanAgentTools.has('review_plan')).toBe(true)

    const humanPlanTools = builtinToolNamesForMode('plan')
    expect(humanPlanTools.has('ask_question')).toBe(true)
    expect(humanPlanTools.has('review_plan')).toBe(true)
  })

  it('stages plans with managedByMaestro during Maestro worker turns and as user plans otherwise', () => {
    const controller = new AbortController()
    const token = {}
    recordMaestroWorkerTurn({
      token,
      conversationId: 'worker-1',
      orchestratorConversationId: 'orch-1',
      signal: controller.signal,
    })
    try {
      const target = stageChatPlan({
        conversationId: 'worker-1',
        cwd: '/tmp/work',
        plan: '# Worker Plan\n1. Step one',
        title: 'Worker Plan',
      })
      expect(target).toBe('maestro')
      expect(getPending('worker-1')?.managedByMaestro).toEqual({ orchestratorConversationId: 'orch-1' })
    } finally {
      clearMaestroWorkerTurn('worker-1', token)
    }

    const humanTarget = stageChatPlan({
      conversationId: 'human-1',
      cwd: '/tmp/work',
      plan: '# Human Plan\n1. Step one',
      title: 'Human Plan',
    })
    expect(humanTarget).toBe('user')
    expect(getPending('human-1')?.managedByMaestro).toBeUndefined()
  })

  it('returns Maestro-specific confirmation text from reviewPlanTool when targeted at Maestro', () => {
    const maestroText = reviewPlanTool.toModelText(
      { plan: '# Plan', title: 'Plan' },
      { staged: true, target: 'maestro' }
    )
    expect(maestroText).toContain('Maestro orchestrator')
    expect(maestroText).not.toContain('Plan tab')

    const userText = reviewPlanTool.toModelText({ plan: '# Plan', title: 'Plan' }, { staged: true, target: 'user' })
    expect(userText).toContain('Plan tab')
  })

  it('treats swarm_update and decide_worker_plan as interactive tools for autonomous guard', () => {
    expect(interactiveTool('swarm_update')).toBe(true)
    expect(interactiveTool('decide_worker_plan')).toBe(true)
  })

  it('provides a Maestro-specific plan guard prompt without user Plan-tab or ask_question wording', () => {
    expect(MAESTRO_PLAN_GUARD_PROMPT).toContain('review_plan')
    expect(MAESTRO_PLAN_GUARD_PROMPT).toContain('Maestro orchestrator')
    expect(MAESTRO_PLAN_GUARD_PROMPT).not.toContain('ask_question')
    expect(MAESTRO_PLAN_GUARD_PROMPT).not.toContain('Plan tab')
  })

  it('omits Codex request_user_input guidance and guards native requestUserInput during Maestro worker turns', () => {
    const controller = new AbortController()
    const token = {}
    recordMaestroWorkerTurn({
      token,
      conversationId: 'worker-1',
      orchestratorConversationId: 'orch-1',
      signal: controller.signal,
    })
    try {
      const planInstructions = maestrlyDeveloperInstructions('plan', [], [], { conversationId: 'worker-1' })
      expect(planInstructions).not.toContain('request_user_input')
      expect(planInstructions).toContain('Maestro orchestrator')

      const agentInstructions = maestrlyDeveloperInstructions('agent', [], [], { conversationId: 'worker-1' })
      expect(agentInstructions).not.toContain('request_user_input')
    } finally {
      clearMaestroWorkerTurn('worker-1', token)
    }

    const codexRunner = readFileSync(
      path.resolve(__dirname, '../../src/main/chat/codex-subscription/runner.ts'),
      'utf8'
    )
    expect(codexRunner).toContain('if (currentMaestroWorkerTurn(route.conversationId))')
    expect(codexRunner).toContain("(!isMaestroWorker || args.mode === 'plan')")
    expect(codexRunner).toContain('autonomousPolicy(args.conversationId) || currentMaestroWorkerTurn(args.conversationId)')
  })
})
