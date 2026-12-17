import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { closeDb, freshDb } from '../helpers/db'
import { makeConversation, makeWorkspace } from '../helpers/factories'

const h = vi.hoisted(() => ({
  startImplTurn: vi.fn(),
  startRevisionTurn: vi.fn(),
}))

vi.mock('../../src/main/chat/service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/chat/service')>()
  return {
    ...actual,
    startMaestroWorkerPlanImplementationTurn: h.startImplTurn,
    startMaestroWorkerPlanRevisionTurn: h.startRevisionTurn,
  }
})

import { clearPlan, getPending, setPlanRecorder, stagePlan } from '../../src/main/plan-broker'
import { recordPlanDecision, recordStagedPlan, resetPlanReconciliation } from '../../src/main/chat/plans/store'
import {
  ensureMaestroPendingPlan,
  ensureSwarmTasks,
  listSwarm,
  onSwarmDispatchStarted,
  onSwarmWorkerResult,
} from '../../src/main/chat/maestro-swarm'
import { createConversationLinkService } from '../../src/main/conversation-link-service'
import { MAESTRO_SWARM_CONTRACT } from '../../src/main/chat/maestro-prompt'
import { MAESTRO_SWARM_TOOL_NAMES } from '../../src/main/chat/tool-policy'
import { decideWorkerPlanTool } from '../../src/main/chat/tools/maestro-plan'
import { getConversation, listAllConversations } from '../../src/main/store'
import type { ToolContext } from '../../src/main/chat/tools/util'

function toolCtx(conversationId: string): ToolContext {
  return {
    conversationId,
    projectId: 'ws',
    messageId: 'assistant',
    toolCallId: 'call-1',
    cwd: '/repo',
    signal: new AbortController().signal,
    ask: async () => undefined,
    askQuestion: async () => [],
  }
}

let workspaceId: string
let orchId: string
let workerId: string
let designWorkerId: string
let outsiderId: string

beforeEach(() => {
  vi.clearAllMocks()
  freshDb()
  resetPlanReconciliation()
  h.startImplTurn.mockResolvedValue({ ok: true })
  h.startRevisionTurn.mockResolvedValue({ ok: true })
  workspaceId = makeWorkspace().id
  orchId = makeConversation(workspaceId, { name: 'Orchestrator', experience: 'maestro' }).id
  workerId = makeConversation(workspaceId, { name: 'Backend worker' }).id
  designWorkerId = makeConversation(workspaceId, { name: 'Design worker' }).id
  outsiderId = makeConversation(workspaceId, { name: 'Standard chat', experience: 'standard' }).id
  setPlanRecorder({
    staged: (conversationId, plan) => recordStagedPlan(conversationId, plan),
    decided: (conversationId, decision) => recordPlanDecision(conversationId, decision),
  })
})

afterEach(() => {
  clearPlan(workerId)
  clearPlan(designWorkerId)
  clearPlan(outsiderId)
  setPlanRecorder(null)
  closeDb()
})

describe('Maestro worker plan review flow', () => {
  it('relays the full submitted plan Markdown to the orchestrator and transitions the swarm task to plan_review', async () => {
    ensureSwarmTasks(orchId, [{ key: 'api', title: 'Build API', resourceId: 'architect', implementMode: 'agent' }])
    onSwarmDispatchStarted({
      orchestratorId: orchId,
      requestKey: 'api',
      conversationId: workerId,
      branch: 'feat/api',
      title: 'Build API',
      initialMode: 'plan',
    })

    const delivered: Array<{ body: string; kind: string }> = []
    const link = createConversationLinkService({
      getConversation,
      listConversations: listAllConversations,
      workspaceName: () => 'Repo',
      isRunning: () => false,
      startPeerTurn: async (input) => {
        delivered.push({ body: input.body, kind: input.kind })
        return { ok: true }
      },
      waitForSlot: async () => undefined,
      messagesPage: () => ({ messages: [], hasMore: false }),
      sleep: async () => undefined,
      now: Date.now,
      text: (key) => key,
      onResult: onSwarmWorkerResult,
      hasPendingMaestroPlan: (worker, orch) => Boolean(ensureMaestroPendingPlan(orch, worker)),
    })

    await link.relayDispatchResult({
      dispatchId: 'disp-1',
      sourceConversationId: orchId,
      conversationId: workerId,
      outcome: {
        status: 'success',
        assistantMessageId: 'msg-1',
        summaryText: 'Short summary',
        submittedPlan: {
          version: 1,
          title: 'API Plan',
          content: '## Steps\n1. Create router\n2. Add tests',
        },
      },
    })
    await link.idle()

    expect(listSwarm(orchId)[0]?.phase).toBe('plan_review')
    expect(delivered).toHaveLength(1)
    expect(delivered[0]!.body).toContain('Plan submitted for Maestro review')
    expect(delivered[0]!.body).toContain('v1: API Plan')
    expect(delivered[0]!.body).toContain('decide_worker_plan')
    expect(delivered[0]!.body).toContain('## Steps\n1. Create router\n2. Add tests')
  })

  it('refuses send_to_conversation from Maestro while a worker has a pending Maestro plan', async () => {
    ensureSwarmTasks(orchId, [{ key: 'api', title: 'Build API', resourceId: 'builder', implementMode: 'agent' }])
    onSwarmDispatchStarted({
      orchestratorId: orchId,
      requestKey: 'api',
      conversationId: workerId,
      branch: 'feat/api',
      title: 'Build API',
      initialMode: 'plan',
    })
    stagePlan({
      agentId: workerId,
      cwd: '/repo',
      plan: '# Plan v1',
      title: 'Plan v1',
      managedByMaestro: { orchestratorConversationId: orchId },
    })
    onSwarmWorkerResult({
      orchestratorId: orchId,
      workerConversationId: workerId,
      status: 'success',
      planSubmitted: true,
    })

    const link = createConversationLinkService({
      getConversation,
      listConversations: listAllConversations,
      workspaceName: () => 'Repo',
      isRunning: () => false,
      startPeerTurn: async () => ({ ok: true }),
      waitForSlot: async () => undefined,
      messagesPage: () => ({ messages: [], hasMore: false }),
      sleep: async () => undefined,
      now: Date.now,
      text: (key) => key,
      hasPendingMaestroPlan: (worker, orch) => Boolean(ensureMaestroPendingPlan(orch, worker)),
    })

    const refused = await link.send(
      {
        conversationId: orchId,
        originKey: 'turn-1',
        kind: 'human',
        hop: 0,
        peerConversationId: null,
        reportBack: false,
        assertCurrent: () => undefined,
      },
      { conversationId: workerId, message: 'Go ahead', reportBack: true },
      async () => true
    )

    expect(refused).toMatchObject({
      ok: false,
      code: 'delivery-failed',
    })
    if (!refused.ok) expect(refused.error).toContain('decide_worker_plan')
  })

  it('handles decide_worker_plan revise, approve (preserving design implementMode), cancel, and restart recovery', async () => {
    expect(MAESTRO_SWARM_TOOL_NAMES).toContain('decide_worker_plan')
    expect(MAESTRO_SWARM_CONTRACT).toContain('decide_worker_plan')
    expect(MAESTRO_SWARM_CONTRACT).toContain('planFirst')

    ensureSwarmTasks(orchId, [
      { key: 'ui', title: 'Build UI', resourceId: 'designer', implementMode: 'design' },
      { key: 'api', title: 'Build API', resourceId: 'architect', implementMode: 'agent' },
    ])
    onSwarmDispatchStarted({
      orchestratorId: orchId,
      requestKey: 'ui',
      conversationId: designWorkerId,
      branch: 'feat/ui',
      title: 'Build UI',
      initialMode: 'plan',
    })
    onSwarmDispatchStarted({
      orchestratorId: orchId,
      requestKey: 'api',
      conversationId: workerId,
      branch: 'feat/api',
      title: 'Build API',
      initialMode: 'plan',
    })

    // Non-Maestro caller is refused.
    const badCaller = await decideWorkerPlanTool.execute(
      { conversationId: designWorkerId, action: 'approve' },
      toolCtx(outsiderId)
    )
    expect(badCaller).toEqual({
      ok: false,
      error: 'decide_worker_plan is only available in Maestro conversations',
    })

    // Stage v1 for designWorkerId.
    stagePlan({
      agentId: designWorkerId,
      cwd: '/repo',
      plan: '# UI Plan v1',
      title: 'UI Plan',
      managedByMaestro: { orchestratorConversationId: orchId },
    })
    onSwarmWorkerResult({
      orchestratorId: orchId,
      workerConversationId: designWorkerId,
      status: 'success',
      planSubmitted: true,
    })

    // Revise requires feedback.
    const noFeedback = await decideWorkerPlanTool.execute(
      { conversationId: designWorkerId, action: 'revise', feedback: '   ' },
      toolCtx(orchId)
    )
    expect(noFeedback.ok).toBe(false)

    // Revise commits revision, keeps plan mode, increments round, and triggers revision turn.
    const revised = await decideWorkerPlanTool.execute(
      { conversationId: designWorkerId, action: 'revise', feedback: 'Cover mobile layout' },
      toolCtx(orchId)
    )
    expect(revised.ok).toBe(true)
    expect(listSwarm(orchId).find((t) => t.key === 'ui')).toMatchObject({ phase: 'planning', reviewRound: 1 })
    expect(h.startRevisionTurn).toHaveBeenCalledTimes(1)
    expect(h.startRevisionTurn.mock.calls[0][0]).toMatchObject({
      orchestratorConversationId: orchId,
      workerConversationId: designWorkerId,
      expectedRevisionVersion: 1,
    })
    expect(h.startRevisionTurn.mock.calls[0][0].feedbackText).toContain('Cover mobile layout')

    // Worker submits v2 -> previousPlan equals v1.
    stagePlan({
      agentId: designWorkerId,
      cwd: '/repo',
      plan: '# UI Plan v2\n- Mobile layout',
      title: 'UI Plan',
      managedByMaestro: { orchestratorConversationId: orchId },
    })
    expect(getPending(designWorkerId)?.previousPlan).toBe('# UI Plan v1')
    onSwarmWorkerResult({
      orchestratorId: orchId,
      workerConversationId: designWorkerId,
      status: 'success',
      planSubmitted: true,
    })

    // Simulate process restart before approval: in-memory broker cleared, rehydrated from chat_plans.
    clearPlan(designWorkerId)
    expect(getPending(designWorkerId)).toBeNull()

    const approved = await decideWorkerPlanTool.execute(
      {
        conversationId: designWorkerId,
        action: 'approve',
        editedPlan: '# UI Plan v2 (edited)\n- Mobile layout\n- Dark mode',
        feedback: 'Keep tokens aligned',
      },
      toolCtx(orchId)
    )
    expect(approved.ok).toBe(true)
    expect(listSwarm(orchId).find((t) => t.key === 'ui')).toMatchObject({ phase: 'implementing' })
    expect(h.startImplTurn).toHaveBeenCalledTimes(1)
    expect(h.startImplTurn.mock.calls[0][0]).toMatchObject({
      orchestratorConversationId: orchId,
      workerConversationId: designWorkerId,
      targetMode: 'design',
      approvedPlan: '# UI Plan v2 (edited)\n- Mobile layout\n- Dark mode',
      feedback: 'Keep tokens aligned',
    })

    // Stage human-owned plan on workerId: orchestrator must NOT decide human-owned plans.
    stagePlan({ agentId: workerId, cwd: '/repo', plan: '# Human Plan' })
    const humanBlocked = await decideWorkerPlanTool.execute(
      { conversationId: workerId, action: 'cancel' },
      toolCtx(orchId)
    )
    expect(humanBlocked.ok).toBe(false)

    // Stage Maestro-managed plan on workerId and cancel it.
    stagePlan({
      agentId: workerId,
      cwd: '/repo',
      plan: '# API Plan',
      managedByMaestro: { orchestratorConversationId: orchId },
    })
    onSwarmWorkerResult({
      orchestratorId: orchId,
      workerConversationId: workerId,
      status: 'success',
      planSubmitted: true,
    })
    const cancelled = await decideWorkerPlanTool.execute(
      { conversationId: workerId, action: 'cancel', feedback: 'Replaced by another task' },
      toolCtx(orchId)
    )
    expect(cancelled.ok).toBe(true)
    expect(getPending(workerId)).toBeNull()
    expect(listSwarm(orchId).find((t) => t.key === 'api')).toMatchObject({
      phase: 'cancelled',
      note: 'Replaced by another task',
    })
  })
})
