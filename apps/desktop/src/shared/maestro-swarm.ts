export type MaestroSwarmPhase =
  | 'queued'
  | 'planning'
  | 'plan_review'
  | 'implementing'
  | 'delivered'
  | 'reviewing'
  | 'changes'
  | 'merged'
  | 'blocked'
  | 'failed'
  | 'cancelled'

export type MaestroSwarmImplementMode = 'agent' | 'design'

export type MaestroSwarmChangesReason = 'review' | 'conflict'

export const MAESTRO_SWARM_HOST_PHASES: readonly MaestroSwarmPhase[] = [
  'planning',
  'plan_review',
  'implementing',
  'delivered',
  'merged',
  'failed',
  'cancelled',
]

export interface MaestroSwarmTask {
  orchestratorConversationId: string
  key: string
  title: string
  resourceId: string | null
  dependsOn: string[]
  conversationId: string | null
  branch: string | null
  /** Commit the worker branch started from; a branch still at it has nothing to merge. */
  baseCommit: string | null
  /** Mode the worker transitions into when its approved plan enters implementation ('agent' or 'design'). */
  implementMode: MaestroSwarmImplementMode | null
  phase: MaestroSwarmPhase
  changesReason: MaestroSwarmChangesReason | null
  reviewRound: number
  note: string | null
  mergedCommit: string | null
  createdAt: number
  updatedAt: number
}

/** A worker has a turn for this task now, so its result is still to come. */
export function isMaestroSwarmTaskRunning(task: Pick<MaestroSwarmTask, 'phase' | 'conversationId'>): boolean {
  return task.conversationId !== null && (task.phase === 'implementing' || task.phase === 'planning')
}

export interface MaestroSwarmTaskUpdate {
  key: string
  title?: string
  agent?: string
  dependsOn?: string[]
  phase?: 'queued' | 'reviewing' | 'changes' | 'blocked'
  reason?: MaestroSwarmChangesReason
  note?: string
}

function escapeCell(value: string | null | undefined): string {
  if (value === null || value === undefined) return '-'
  const cleaned = value
    .replace(/\r\n|\r|\n/g, ' ')
    .replace(/\\/g, '\\\\')
    .replace(/\|/g, '\\|')
    .trim()
  return cleaned.length > 0 ? cleaned : '-'
}

function formatPhase(task: MaestroSwarmTask): string {
  if (task.phase === 'changes' && task.changesReason) {
    return `changes (${task.changesReason})`
  }
  return task.phase
}

export function renderMaestroSwarmState(tasks: MaestroSwarmTask[]): string {
  if (tasks.length === 0) return ''
  const ordered = [...tasks].sort((a, b) => a.createdAt - b.createdAt)
  const rows = ordered.map((task) => {
    const cells = [
      escapeCell(task.key),
      escapeCell(task.title),
      escapeCell(task.resourceId),
      escapeCell(task.conversationId),
      escapeCell(task.branch),
      escapeCell(formatPhase(task)),
      String(task.reviewRound),
      escapeCell(task.note),
    ]
    return `| ${cells.join(' | ')} |`
  })
  return [
    '# Maestro swarm state',
    '',
    '| key | title | agent | conversation | branch | phase | round | note |',
    '| --- | --- | --- | --- | --- | --- | --- | --- |',
    ...rows,
    '',
    'Host-owned phases: planning, plan_review, implementing, delivered, merged, failed, cancelled. Update the others with swarm_update.',
  ].join('\n')
}

export type MaestroQueueView = 'summary' | 'queue' | 'history'
export type MaestroQueueAction = 'cancel' | 'dismiss'
export interface MaestroQueueItem {
  messageId: string
  fromConversationId: string
  agent: string
  taskKey: string
  title: string
  taskPhase: MaestroSwarmPhase
  kind: 'result' | 'report'
  phase: 'queued' | 'delivered' | 'reported' | 'failed' | 'cancelled' | 'dismissed'
  resultStatus: 'success' | 'error' | 'cancelled' | null
  attempts: number | null
  lastAttemptAt: number | null
  createdAt: number
  updatedAt: number
  admittedAt: number | null
  turnId: string | null
  batchId: string | null
  reason: string | null
  preview: string
  inFlight: boolean
}
export interface MaestroQueuePage {
  items: MaestroQueueItem[]
  nextCursor: string | null
  paused: boolean
  pending: number
  history: number
  mergedPending: number
}
export interface MaestroQueueResolution {
  resolved: string[]
  unavailable: string[]
}
