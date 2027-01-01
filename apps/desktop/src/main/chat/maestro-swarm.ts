import { randomUUID } from 'node:crypto'
import type { ChatMode, MessagePart } from '../../shared/chat'
import type { ChatBehavior } from '../../shared/conversation-experience'
import { transaction } from '../store/db'
import { listPendingMaestroDecisions } from '../store/maestro-decisions'
import { renderMaestroDecisions } from '../../shared/maestro-decisions'
import { getConversation } from '../store/conversations'
import {
  findMaestroSwarmTaskByConversation,
  getMaestroSwarmTask,
  listMaestroSwarmTasks,
  listMaestroSwarmTasksByPhase,
  upsertMaestroSwarmTask,
} from '../store/maestro-swarm'
import { getPending as getPendingPlan, rehydrateMaestroPendingPlan, type PlanReceived } from '../plan-broker'
import { latestProposedPlanWithPrevious } from './plans/store'
import {
  renderMaestroSwarmState,
  type MaestroSwarmChangesReason,
  type MaestroSwarmImplementMode,
  type MaestroSwarmPhase,
  type MaestroSwarmTask,
  type MaestroSwarmTaskUpdate,
} from '../../shared/maestro-swarm'

const AGENT_OWNED_PHASES = new Set<string>(['queued', 'reviewing', 'changes', 'blocked'])
const VALID_CHANGES_REASONS = new Set<string>(['review', 'conflict'])
const TERMINAL_PHASES = new Set<MaestroSwarmPhase>(['merged', 'cancelled'])
const NON_MERGEABLE_PHASES = new Set<MaestroSwarmPhase>([
  'queued',
  'planning',
  'plan_review',
  'implementing',
  'merged',
  'cancelled',
])
const WORKER_TURN_RESTARTABLE_PHASES = new Set<MaestroSwarmPhase>(['changes', 'delivered', 'reviewing', 'blocked'])

let swarmListener: ((orchestratorId: string) => void) | null = null

export function setMaestroSwarmListener(listener: ((orchestratorId: string) => void) | null): void {
  swarmListener = listener
}

export { notify as notifyMaestroSwarmChanged }

function notify(orchestratorId: string): void {
  if (!swarmListener) return
  try {
    swarmListener(orchestratorId)
  } catch {
    // A throwing listener must never break the state transition.
  }
}

function sameStringArray(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false
  }
  return true
}

export function listSwarm(orchestratorId: string): MaestroSwarmTask[] {
  return listMaestroSwarmTasks(orchestratorId)
}

export function declareSwarmTasks(
  orchestratorId: string,
  updates: MaestroSwarmTaskUpdate[]
): { ok: true; tasks: MaestroSwarmTask[] } | { ok: false; error: string } {
  if (updates.length === 0) {
    return { ok: true, tasks: listMaestroSwarmTasks(orchestratorId) }
  }

  let error: string | null = null
  let changed = false

  transaction(() => {
    const staged = new Map<string, MaestroSwarmTask>()
    for (const task of listMaestroSwarmTasks(orchestratorId)) {
      staged.set(task.key, task)
    }

    const touched: string[] = []
    const touchedSet = new Set<string>()
    const markTouched = (key: string): void => {
      if (!touchedSet.has(key)) {
        touchedSet.add(key)
        touched.push(key)
      }
    }

    const now = Date.now()

    for (const update of updates) {
      const key = typeof update.key === 'string' ? update.key.trim() : ''
      if (!key) {
        error = 'key is required'
        return
      }

      if (update.phase !== undefined && !AGENT_OWNED_PHASES.has(update.phase)) {
        error = `${update.phase} is set by the host`
        return
      }

      const existing = staged.get(key)

      if (existing && TERMINAL_PHASES.has(existing.phase)) {
        const nextResourceId = update.agent !== undefined ? update.agent || null : existing.resourceId
        const mutatesNonNote =
          update.phase !== undefined ||
          update.reason !== undefined ||
          (update.title !== undefined && update.title !== existing.title) ||
          nextResourceId !== existing.resourceId ||
          (update.dependsOn !== undefined && !sameStringArray(update.dependsOn, existing.dependsOn))
        if (mutatesNonNote) {
          error = `${key} is already ${existing.phase}`
          return
        }
        if (update.note !== undefined) {
          const nextNote = update.note || null
          if (nextNote !== existing.note) {
            staged.set(key, { ...existing, note: nextNote, updatedAt: now })
            markTouched(key)
          }
        }
        continue
      }

      if (update.phase === 'changes' && (!update.reason || !VALID_CHANGES_REASONS.has(update.reason))) {
        error = 'changes requires a reason (review or conflict)'
        return
      }

      if (!existing) {
        if (!update.title?.trim()) {
          error = 'title is required for a new task'
          return
        }
        const phase: MaestroSwarmPhase = update.phase ?? 'queued'
        const changesReason: MaestroSwarmChangesReason | null =
          phase === 'changes' ? (update.reason as MaestroSwarmChangesReason) : null
        const created: MaestroSwarmTask = {
          orchestratorConversationId: orchestratorId,
          key,
          title: update.title,
          resourceId: update.agent ? update.agent : null,
          dependsOn: update.dependsOn ? [...update.dependsOn] : [],
          conversationId: null,
          branch: null,
          baseCommit: null,
          implementMode: null,
          phase,
          changesReason,
          reviewRound: phase === 'changes' ? 1 : 0,
          note: update.note ? update.note : null,
          mergedCommit: null,
          createdAt: now,
          updatedAt: now,
        }
        staged.set(key, created)
        markTouched(key)
        continue
      }

      const nextTitle = update.title !== undefined ? update.title : existing.title
      const nextResourceId = update.agent !== undefined ? update.agent || null : existing.resourceId
      const nextDependsOn = update.dependsOn !== undefined ? [...update.dependsOn] : existing.dependsOn
      const nextNote = update.note !== undefined ? update.note || null : existing.note

      let nextPhase: MaestroSwarmPhase = existing.phase
      let nextChangesReason: MaestroSwarmChangesReason | null = existing.changesReason
      let nextReviewRound = existing.reviewRound

      if (update.phase === 'changes') {
        nextPhase = 'changes'
        nextChangesReason = update.reason as MaestroSwarmChangesReason
        nextReviewRound = existing.reviewRound + 1
      } else if (update.phase !== undefined) {
        nextPhase = update.phase
        nextChangesReason = null
      }

      const didChange =
        nextTitle !== existing.title ||
        nextResourceId !== existing.resourceId ||
        !sameStringArray(nextDependsOn, existing.dependsOn) ||
        nextNote !== existing.note ||
        nextPhase !== existing.phase ||
        nextChangesReason !== existing.changesReason ||
        nextReviewRound !== existing.reviewRound

      if (didChange) {
        staged.set(key, {
          ...existing,
          title: nextTitle,
          resourceId: nextResourceId,
          dependsOn: nextDependsOn,
          note: nextNote,
          phase: nextPhase,
          changesReason: nextChangesReason,
          reviewRound: nextReviewRound,
          updatedAt: now,
        })
        markTouched(key)
      }
    }

    for (const key of touched) {
      const task = staged.get(key)
      if (task) {
        upsertMaestroSwarmTask(task)
        changed = true
      }
    }
  })

  if (error !== null) {
    return { ok: false, error }
  }

  if (changed) notify(orchestratorId)
  return { ok: true, tasks: listMaestroSwarmTasks(orchestratorId) }
}

export function ensureSwarmTasks(
  orchestratorId: string,
  items: { key: string; title: string; resourceId: string; implementMode?: MaestroSwarmImplementMode | null }[]
): void {
  if (items.length === 0) return

  let changed = false
  transaction(() => {
    const now = Date.now()
    for (const item of items) {
      const existing = getMaestroSwarmTask(orchestratorId, item.key)
      const nextResourceId = item.resourceId || null
      const nextImplementMode = item.implementMode ?? null
      if (!existing) {
        upsertMaestroSwarmTask({
          orchestratorConversationId: orchestratorId,
          key: item.key,
          title: item.title,
          resourceId: nextResourceId,
          dependsOn: [],
          conversationId: null,
          branch: null,
          baseCommit: null,
          implementMode: nextImplementMode,
          phase: 'queued',
          changesReason: null,
          reviewRound: 0,
          note: null,
          mergedCommit: null,
          createdAt: now,
          updatedAt: now,
        })
        changed = true
      } else if (
        !TERMINAL_PHASES.has(existing.phase) &&
        (existing.resourceId !== nextResourceId ||
          (item.implementMode !== undefined && existing.implementMode !== nextImplementMode))
      ) {
        upsertMaestroSwarmTask({
          ...existing,
          resourceId: nextResourceId,
          ...(item.implementMode !== undefined ? { implementMode: nextImplementMode } : {}),
          updatedAt: now,
        })
        changed = true
      }
    }
  })

  if (changed) notify(orchestratorId)
}

export function onSwarmDispatchStarted(input: {
  orchestratorId: string
  requestKey: string
  conversationId: string
  branch: string | null
  baseCommit?: string | null
  title: string
  initialMode?: ChatMode
}): void {
  const existing = getMaestroSwarmTask(input.orchestratorId, input.requestKey)
  if (!existing || TERMINAL_PHASES.has(existing.phase)) return

  upsertMaestroSwarmTask({
    ...existing,
    conversationId: input.conversationId,
    branch: input.branch,
    baseCommit: input.baseCommit ?? null,
    phase: input.initialMode === 'plan' ? 'planning' : 'implementing',
    changesReason: null,
    updatedAt: Date.now(),
  })
  notify(input.orchestratorId)
}

export function onSwarmWorkerTurnStarted(input: {
  fromConversationId: string
  toConversationId: string
  currentMode?: ChatMode
}): void {
  const existing = findMaestroSwarmTaskByConversation(input.toConversationId, input.fromConversationId)
  if (!existing || !WORKER_TURN_RESTARTABLE_PHASES.has(existing.phase)) return

  upsertMaestroSwarmTask({
    ...existing,
    phase: input.currentMode === 'plan' ? 'planning' : 'implementing',
    changesReason: null,
    updatedAt: Date.now(),
  })
  notify(input.fromConversationId)
}

export function onSwarmWorkerResult(input: {
  orchestratorId: string
  workerConversationId: string
  status: string
  planSubmitted?: boolean
}): void {
  const existing = findMaestroSwarmTaskByConversation(input.workerConversationId, input.orchestratorId)
  if (!existing || TERMINAL_PHASES.has(existing.phase)) return

  const isSuccess = input.status === 'success'
  const nextPhase: MaestroSwarmPhase = !isSuccess ? 'failed' : input.planSubmitted ? 'plan_review' : 'delivered'
  upsertMaestroSwarmTask({
    ...existing,
    phase: nextPhase,
    changesReason: null,
    note: isSuccess ? existing.note : input.status,
    updatedAt: Date.now(),
  })
  notify(input.orchestratorId)
}

export function onSwarmPlanDecision(input: {
  orchestratorId: string
  workerConversationId: string
  action: 'approve' | 'revise' | 'cancel'
  note?: string
}): MaestroSwarmTask | null {
  const existing = findMaestroSwarmTaskByConversation(input.workerConversationId, input.orchestratorId)
  if (!existing || TERMINAL_PHASES.has(existing.phase)) return null

  const now = Date.now()
  const next: MaestroSwarmTask =
    input.action === 'approve'
      ? {
          ...existing,
          phase: 'implementing',
          changesReason: null,
          updatedAt: now,
        }
      : input.action === 'revise'
        ? {
            ...existing,
            phase: 'planning',
            changesReason: null,
            reviewRound: existing.reviewRound + 1,
            updatedAt: now,
          }
        : {
            ...existing,
            phase: 'cancelled',
            changesReason: null,
            note: input.note?.trim() ? input.note.trim() : existing.note,
            updatedAt: now,
          }

  upsertMaestroSwarmTask(next)
  notify(input.orchestratorId)
  return next
}

/** Marks the tasks whose branch the orchestrator merged, and returns their keys. */
export async function reconcileSwarmMerges(
  orchestratorId: string,
  git: {
    branchTip(branch: string): Promise<string | null>
    isAncestor(commit: string): Promise<boolean | null>
  }
): Promise<string[]> {
  const candidates = listMaestroSwarmTasks(orchestratorId).filter(
    (task) => task.branch && !NON_MERGEABLE_PHASES.has(task.phase)
  )
  if (candidates.length === 0) return []

  const mergedCommits: { key: string; tip: string }[] = []
  for (const task of candidates) {
    if (!task.branch) continue
    const tip = await git.branchTip(task.branch)
    // A branch still at its dispatch base is trivially an ancestor of HEAD: the worker committed nothing to merge.
    if (!tip || tip === task.baseCommit) continue
    const ancestor = await git.isAncestor(tip)
    if (ancestor === true) {
      mergedCommits.push({ key: task.key, tip })
    }
  }

  if (mergedCommits.length === 0) return []

  const merged: string[] = []
  transaction(() => {
    const now = Date.now()
    for (const { key, tip } of mergedCommits) {
      const current = getMaestroSwarmTask(orchestratorId, key)
      if (!current || TERMINAL_PHASES.has(current.phase)) continue
      upsertMaestroSwarmTask({
        ...current,
        phase: 'merged',
        changesReason: null,
        mergedCommit: tip,
        updatedAt: now,
      })
      merged.push(key)
    }
  })

  if (merged.length) notify(orchestratorId)
  return merged
}

export function stopSwarm(orchestratorId: string): { workerConversationIds: string[] } {
  const workerConversationIds: string[] = []
  let changed = false

  transaction(() => {
    const now = Date.now()
    for (const task of listMaestroSwarmTasks(orchestratorId)) {
      if (task.phase !== 'implementing' && task.phase !== 'planning') continue
      if (task.conversationId !== null) {
        workerConversationIds.push(task.conversationId)
      }
      upsertMaestroSwarmTask({
        ...task,
        phase: 'blocked',
        changesReason: null,
        note: 'stopped',
        updatedAt: now,
      })
      changed = true
    }
  })

  if (changed) notify(orchestratorId)
  return { workerConversationIds }
}

/**
 * Return the live Maestro-managed pending plan for a worker conversation, rehydrating it from durable `chat_plans`
 * storage if the app restarted while the task was in `plan_review`. Returns null if the plan belongs to a human turn
 * or no pending plan exists.
 */
export function ensureMaestroPendingPlan(orchestratorId: string, workerConversationId: string): PlanReceived | null {
  const existing = getPendingPlan(workerConversationId)
  if (existing) {
    return existing.managedByMaestro?.orchestratorConversationId === orchestratorId ? existing : null
  }
  const task = findMaestroSwarmTaskByConversation(workerConversationId, orchestratorId)
  if (!task || task.phase !== 'plan_review') return null
  const conv = getConversation(workerConversationId)
  if (!conv) return null
  const persisted = latestProposedPlanWithPrevious(workerConversationId)
  if (!persisted) return null
  rehydrateMaestroPendingPlan({
    agentId: workerConversationId,
    cwd: conv.cwd ?? '',
    plan: persisted.content,
    ...(persisted.title ? { title: persisted.title } : {}),
    version: persisted.version,
    previousPlan: persisted.previousContent,
    managedByMaestro: { orchestratorConversationId: orchestratorId },
  })
  const hydrated = getPendingPlan(workerConversationId)
  return hydrated?.managedByMaestro?.orchestratorConversationId === orchestratorId ? hydrated : null
}

/** Rehydrate all Maestro worker plans still awaiting orchestrator review across app restarts. */
export function rehydrateMaestroPendingPlans(): number {
  let count = 0
  for (const task of listMaestroSwarmTasksByPhase('plan_review')) {
    if (!task.conversationId) continue
    if (ensureMaestroPendingPlan(task.orchestratorConversationId, task.conversationId)) count++
  }
  return count
}

/**
 * Hidden per-turn state of a Maestro orchestrator: the swarm table and the decisions pinned for the person, so neither
 * depends on what compaction keeps. Null for non-Maestro conversations or when there is nothing to tell.
 * `carriedDecisionIds` are the answers this very message delivers.
 */
export function maestroSwarmStatePart(
  conversationId: string,
  behavior?: ChatBehavior,
  carriedDecisionIds: readonly string[] = []
): MessagePart | null {
  const isMaestro =
    behavior !== undefined ? behavior === 'maestro' : getConversation(conversationId)?.experience === 'maestro'
  if (!isMaestro) return null
  const decisions = listPendingMaestroDecisions(conversationId).filter(
    (decision) => !carriedDecisionIds.includes(decision.id)
  )
  const data = [renderMaestroSwarmState(listSwarm(conversationId)), renderMaestroDecisions(decisions)]
    .filter(Boolean)
    .join('\n\n')
  if (!data) return null
  return {
    type: 'file',
    id: randomUUID(),
    name: 'maestro-swarm.md',
    mediaType: 'text/markdown',
    kind: 'text',
    data,
    hidden: true,
  }
}
