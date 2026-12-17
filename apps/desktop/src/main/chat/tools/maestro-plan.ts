/**
 * Host tool for Maestro orchestrator conversations to decide on a worker's submitted plan
 * (`approve`, `revise`, or `cancel`). Approving promotes the worker from `plan` to its target
 * implementation mode (`agent` or `design`) and starts implementation with `reportBack: true`.
 */
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { renderMaestroSwarmState, type MaestroSwarmTask } from '../../../shared/maestro-swarm'
import { commitPlanDecision, decidePlan } from '../../plan-broker'
import { getConversation } from '../../store'
import { findMaestroSwarmTaskByConversation } from '../../store/maestro-swarm'
import { ensureMaestroPendingPlan, listSwarm, onSwarmPlanDecision, onSwarmWorkerResult } from '../maestro-swarm'
import { defineTool } from './util'

const parameters = z
  .object({
    conversationId: z
      .string()
      .trim()
      .min(1)
      .max(300)
      .describe('Worker conversationId from the Maestro swarm state or plan delivery.'),
    action: z
      .enum(['approve', 'revise', 'cancel'])
      .describe(
        '"approve": accept the plan (with optional editedPlan) and start implementation in this worker; ' +
          '"revise": keep the worker in Plan mode and send feedback to revise the plan; ' +
          '"cancel": discard the plan and cancel the task.'
      ),
    feedback: z
      .string()
      .max(20_000)
      .optional()
      .describe('Required for "revise"; optional extra implementation guidance for "approve" or reason for "cancel".'),
    editedPlan: z
      .string()
      .max(60_000)
      .optional()
      .describe('Optional edited Markdown plan text (accepted only with action "approve").'),
  })
  .strict()

export type DecideWorkerPlanResult =
  | {
      ok: true
      action: 'approve' | 'revise' | 'cancel'
      taskKey: string
      conversationId: string
      targetMode?: 'agent' | 'design'
      tasks: MaestroSwarmTask[]
    }
  | { ok: false; error: string }

export const decideWorkerPlanTool = defineTool<typeof parameters, DecideWorkerPlanResult>({
  name: 'decide_worker_plan',
  description:
    'Decide on a pending plan submitted by a Maestro worker conversation via review_plan. ' +
    'Use action "approve" to promote the worker into implementation mode (agent or design) and start execution ' +
    'with reportBack enabled, "revise" (with feedback) to ask the worker to revise and resubmit its plan, or ' +
    '"cancel" to discard the plan and mark the task cancelled.',
  parameters,
  execute: async (args, ctx) => {
    const orchestrator = getConversation(ctx.conversationId)
    if (orchestrator?.experience !== 'maestro') {
      return { ok: false, error: 'decide_worker_plan is only available in Maestro conversations' }
    }

    if (args.action !== 'approve' && args.editedPlan !== undefined) {
      return { ok: false, error: 'editedPlan is only accepted when action is "approve"' }
    }
    if (args.action === 'revise' && !args.feedback?.trim()) {
      return { ok: false, error: 'feedback is required when action is "revise"' }
    }

    const task = findMaestroSwarmTaskByConversation(args.conversationId, ctx.conversationId)
    if (!task) {
      return {
        ok: false,
        error: `Conversation "${args.conversationId}" is not a worker task of this Maestro swarm.`,
      }
    }

    const pending = ensureMaestroPendingPlan(ctx.conversationId, args.conversationId)
    if (!pending) {
      return {
        ok: false,
        error: `Worker "${task.key}" (${args.conversationId}) has no pending Maestro-managed plan to decide.`,
      }
    }

    if (args.action === 'cancel') {
      const decision = decidePlan(args.conversationId, { action: 'discard' })
      if (!decision) {
        return { ok: false, error: 'The pending plan was already decided or cleared.' }
      }
      onSwarmPlanDecision({
        orchestratorId: ctx.conversationId,
        workerConversationId: args.conversationId,
        action: 'cancel',
        note: args.feedback?.trim(),
      })
      return {
        ok: true,
        action: 'cancel',
        taskKey: task.key,
        conversationId: args.conversationId,
        tasks: listSwarm(ctx.conversationId),
      }
    }

    const chatService = await import('../service')
    const decisionId = randomUUID()

    if (args.action === 'revise') {
      const prepared = decidePlan(
        args.conversationId,
        { action: 'revise', feedback: args.feedback!.trim() },
        { deferCommit: true }
      )
      if (!prepared || prepared.action !== 'revise' || !prepared.feedbackText) {
        return { ok: false, error: 'Could not prepare plan revision for this worker.' }
      }
      if (!commitPlanDecision(args.conversationId, 'revise')) {
        return { ok: false, error: 'The pending plan was already decided or cleared.' }
      }
      onSwarmPlanDecision({
        orchestratorId: ctx.conversationId,
        workerConversationId: args.conversationId,
        action: 'revise',
      })
      const started = await chatService.startMaestroWorkerPlanRevisionTurn({
        orchestratorConversationId: ctx.conversationId,
        workerConversationId: args.conversationId,
        decisionId,
        feedbackText: prepared.feedbackText,
        expectedRevisionVersion: prepared.revisionVersion,
      })
      if (!started.ok) {
        onSwarmWorkerResult({
          orchestratorId: ctx.conversationId,
          workerConversationId: args.conversationId,
          status: 'error',
        })
        return { ok: false, error: `Could not start worker revision turn: ${started.error}` }
      }
      return {
        ok: true,
        action: 'revise',
        taskKey: task.key,
        conversationId: args.conversationId,
        tasks: listSwarm(ctx.conversationId),
      }
    }

    // action === 'approve'
    const prepared = decidePlan(
      args.conversationId,
      { action: 'approve', editedPlan: args.editedPlan },
      { deferCommit: true }
    )
    if (!prepared || prepared.action !== 'approve' || !prepared.approvedPlan) {
      return { ok: false, error: 'Could not prepare plan approval for this worker.' }
    }
    const targetMode: 'agent' | 'design' = task.implementMode === 'design' ? 'design' : 'agent'
    if (!commitPlanDecision(args.conversationId, 'approve')) {
      return { ok: false, error: 'The pending plan was already decided or cleared.' }
    }
    onSwarmPlanDecision({
      orchestratorId: ctx.conversationId,
      workerConversationId: args.conversationId,
      action: 'approve',
    })
    const started = await chatService.startMaestroWorkerPlanImplementationTurn({
      orchestratorConversationId: ctx.conversationId,
      workerConversationId: args.conversationId,
      decisionId,
      targetMode,
      approvedPlan: prepared.approvedPlan,
      title: prepared.title,
      feedback: args.feedback,
    })
    if (!started.ok) {
      onSwarmWorkerResult({
        orchestratorId: ctx.conversationId,
        workerConversationId: args.conversationId,
        status: 'error',
      })
      return { ok: false, error: `Could not start worker implementation turn: ${started.error}` }
    }
    return {
      ok: true,
      action: 'approve',
      taskKey: task.key,
      conversationId: args.conversationId,
      targetMode,
      tasks: listSwarm(ctx.conversationId),
    }
  },
  toModelText: (_args, result) => {
    if (!result.ok) return result.error
    const summary =
      result.action === 'approve'
        ? `Approved plan for "${result.taskKey}" (${result.conversationId}); worker switched to ${result.targetMode} mode and started implementation.`
        : result.action === 'revise'
          ? `Requested plan revision for "${result.taskKey}" (${result.conversationId}); worker is revising in Plan mode.`
          : `Cancelled plan and task "${result.taskKey}" (${result.conversationId}).`
    const board = renderMaestroSwarmState(result.tasks)
    return board ? `${summary}\n\n${board}` : summary
  },
})
