import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { closeDb, freshDb } from '../helpers/db'
import { makeConversation, makeWorkspace } from '../helpers/factories'
import { createTestRegistrar } from './ipc-registrar-test-utils'

const h = vi.hoisted(() => ({
  sendToConversation: vi.fn(),
  runApprovedPlan: vi.fn(),
  runPlanRevision: vi.fn(),
  setChatMode: vi.fn(),
  stopChatAndWait: vi.fn(async () => true),
  pauseBotForHuman: vi.fn(),
  botSharesConversation: vi.fn(() => false),
}))

vi.mock('../../src/main/window-ipc', () => ({
  sendToConversation: h.sendToConversation,
  broadcast: vi.fn(),
}))
vi.mock('../../src/main/floating-manager', () => ({
  focusFloatIfAny: vi.fn(() => false),
}))
vi.mock('../../src/main/git-service', () => ({
  excludeFromGitInfo: vi.fn(),
}))
vi.mock('../../src/main/chat/service', () => ({
  runApprovedPlan: h.runApprovedPlan,
  runPlanRevision: h.runPlanRevision,
  setChatMode: h.setChatMode,
  stopChatAndWait: h.stopChatAndWait,
  isConversationUnderReview: () => false,
}))
vi.mock('../../src/main/bot/control', () => ({
  pauseBotForHuman: h.pauseBotForHuman,
  botSharesConversation: h.botSharesConversation,
}))

import {
  clearPlan,
  getPending,
  initPlanBroker,
  rehydrateMaestroPendingPlan,
  setPlanRecorder,
  stagePlan,
} from '../../src/main/plan-broker'
import { registerPlanIpc } from '../../src/main/plan-ipc'
import {
  latestProposedPlanWithPrevious,
  recordPlanDecision,
  recordStagedPlan,
  resetPlanReconciliation,
} from '../../src/main/chat/plans/store'
import {
  ensureMaestroPendingPlan,
  ensureSwarmTasks,
  onSwarmDispatchStarted,
  onSwarmWorkerResult,
  rehydrateMaestroPendingPlans,
} from '../../src/main/chat/maestro-swarm'
import { HostConversationAlerts } from '../../src/main/notifications/host-conversations'
import { mobilePlan } from '../../src/main/remote-host/server/mobile-api'
import type { HostId } from '../../src/shared/host-key'

let workspaceId: string
let orchId: string
let workerId: string

beforeEach(() => {
  vi.clearAllMocks()
  freshDb()
  resetPlanReconciliation()
  workspaceId = makeWorkspace().id
  orchId = makeConversation(workspaceId, { name: 'Orchestrator', experience: 'maestro' }).id
  workerId = makeConversation(workspaceId, { name: 'Worker' }).id
  setPlanRecorder({
    staged: (conversationId, plan) => recordStagedPlan(conversationId, plan),
    decided: (conversationId, decision) => recordPlanDecision(conversationId, decision),
  })
})

afterEach(() => {
  clearPlan(workerId)
  initPlanBroker(undefined)
  setPlanRecorder(null)
  closeDb()
})

describe('Maestro-managed plans in plan-broker, IPC, recovery, notifications, and mobile', () => {
  it('suppresses human onPlanReceived alerts for Maestro-managed plans and restores alerts on human supersede', () => {
    const onReceived = vi.fn()
    initPlanBroker(onReceived)

    stagePlan({
      agentId: workerId,
      cwd: '/repo',
      plan: '# Worker Plan',
      title: 'Worker Plan',
      managedByMaestro: { orchestratorConversationId: orchId },
    })
    expect(onReceived).not.toHaveBeenCalled()
    expect(getPending(workerId)).toMatchObject({
      plan: '# Worker Plan',
      title: 'Worker Plan',
      version: 1,
      managedByMaestro: { orchestratorConversationId: orchId },
    })
    expect(
      h.sendToConversation.mock.calls.some(
        ([id, ch, payload]) =>
          id === workerId &&
          ch === 'plan:received' &&
          (payload as { managedByMaestro?: { orchestratorConversationId: string } })?.managedByMaestro
            ?.orchestratorConversationId === orchId
      )
    ).toBe(true)

    // Superseding with a human turn plan removes managedByMaestro and plays the alert.
    stagePlan({ agentId: workerId, cwd: '/repo', plan: '# Human Plan', title: 'Human Plan' })
    expect(onReceived).toHaveBeenCalledExactlyOnceWith(workerId)
    expect(getPending(workerId)?.managedByMaestro).toBeUndefined()
  })

  it('rejects human plan:decide IPC on Maestro-managed plans without clearing them', async () => {
    stagePlan({
      agentId: workerId,
      cwd: '/repo',
      plan: '# Managed Plan',
      managedByMaestro: { orchestratorConversationId: orchId },
    })
    const { reg, mhandles } = createTestRegistrar()
    registerPlanIpc(reg, { sendToWindow: vi.fn() })
    const decide = mhandles.get('plan:decide')!

    const res = await decide({} as never, workerId, { action: 'approve' })
    expect(res).toEqual({ ok: false, error: 'plan-managed-by-maestro' })
    expect(getPending(workerId)?.plan).toBe('# Managed Plan')
    expect(h.runApprovedPlan).not.toHaveBeenCalled()
  })

  it('rehydrates pending Maestro plans from chat_plans after restart without duplicating rows or firing alerts', () => {
    const onReceived = vi.fn()
    initPlanBroker(onReceived)

    ensureSwarmTasks(orchId, [{ key: 'ui', title: 'UI', resourceId: 'designer', implementMode: 'design' }])
    onSwarmDispatchStarted({
      orchestratorId: orchId,
      requestKey: 'ui',
      conversationId: workerId,
      branch: 'feat/ui',
      title: 'UI',
      initialMode: 'plan',
    })
    stagePlan({
      agentId: workerId,
      cwd: '/repo',
      plan: '# Plan v1',
      title: 'UI Plan',
      managedByMaestro: { orchestratorConversationId: orchId },
    })
    recordPlanDecision(workerId, { action: 'revise', content: '# Plan v1' })
    stagePlan({
      agentId: workerId,
      cwd: '/repo',
      plan: '# Plan v2',
      title: 'UI Plan',
      managedByMaestro: { orchestratorConversationId: orchId },
    })
    onSwarmWorkerResult({
      orchestratorId: orchId,
      workerConversationId: workerId,
      status: 'success',
      planSubmitted: true,
    })

    // Simulate process restart by clearing in-memory plan-broker state.
    clearPlan(workerId)
    expect(getPending(workerId)).toBeNull()

    const persisted = latestProposedPlanWithPrevious(workerId)
    expect(persisted).toMatchObject({
      version: 2,
      title: 'UI Plan',
      content: '# Plan v2',
      previousContent: '# Plan v1',
    })

    const count = rehydrateMaestroPendingPlans()
    expect(count).toBe(1)
    expect(onReceived).not.toHaveBeenCalled()
    expect(getPending(workerId)).toMatchObject({
      plan: '# Plan v2',
      title: 'UI Plan',
      version: 2,
      previousPlan: '# Plan v1',
      managedByMaestro: { orchestratorConversationId: orchId },
    })

    // Calling ensureMaestroPendingPlan or rehydrateMaestroPendingPlan again is idempotent.
    rehydrateMaestroPendingPlan({
      agentId: workerId,
      cwd: '/repo',
      plan: '# Ignored duplicate',
      version: 99,
      previousPlan: null,
      managedByMaestro: { orchestratorConversationId: orchId },
    })
    expect(ensureMaestroPendingPlan(orchId, workerId)?.version).toBe(2)
  })

  it('suppresses remote host notifications/sounds and mobile actionable plan sheets for Maestro-managed plans', () => {
    const notices = {
      status: vi.fn(),
      plan: vi.fn(() => 'plan' as const),
      question: vi.fn(() => 'question' as const),
      seen: vi.fn(),
    }
    const play = vi.fn()
    const alerts = new HostConversationAlerts({ notices, play })
    const remoteHost = 'host-remote' as HostId

    alerts.event(remoteHost, 'plan:received', [
      { agentId: workerId, version: 1, managedByMaestro: { orchestratorConversationId: orchId } },
    ])
    expect(notices.plan).not.toHaveBeenCalled()
    expect(play).not.toHaveBeenCalled()

    alerts.event(remoteHost, 'plan:received', [{ agentId: workerId, version: 2 }])
    expect(notices.plan).toHaveBeenCalledTimes(1)
    expect(play).toHaveBeenCalledTimes(1)

    expect(
      mobilePlan({
        plan: '# Managed',
        version: 1,
        managedByMaestro: { orchestratorConversationId: orchId },
      })
    ).toBeNull()
    expect(mobilePlan({ plan: '# Human', title: 'Human', version: 1 })).toEqual({
      version: 1,
      title: 'Human',
      text: '# Human',
      previousText: null,
    })
  })
})
