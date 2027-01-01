import type { MaestroResourceV1, MaestroStrategy, MaestroTurnSnapshotV1, PoolRoutingTurn } from '../../shared/maestro'

export function maestroStrategyGuidance(strategy: MaestroStrategy): string {
  switch (strategy) {
    case 'best-quality':
      return 'Prefer the strongest suitable resources. Review every delivered task in depth before merging; send important findings back to the author and review again.'
    case 'fast':
      return 'Favor fast suitable resources and dispatch every independent task at once. Keep the review of each delivery; never skip the quality gate.'
    case 'economy':
      return 'Prefer economical resources. Escalate to a stronger resource only after a failure, a hard uncertainty or an important finding, and say so.'
    case 'balanced':
      return 'Balance quality, speed and cost: lighter resources for closed-contract tasks, stronger ones for uncertain or cross-cutting work; review depth follows risk.'
  }
}

function formatResourceModels(resource: MaestroResourceV1): string {
  if (!resource.candidates.length) return 'inherits the orchestrator'
  return resource.candidates
    .map(
      (candidate) =>
        `${candidate.providerId}/${candidate.modelId} effort=${candidate.effort} Fast=${candidate.fastMode === true ? 'on' : 'off'}`
    )
    .join(' | ')
}

function formatResourceInstructions(instructions: string | undefined): string {
  const collapsed = instructions?.replace(/\s+/g, ' ').trim() ?? ''
  if (!collapsed) return '(none)'
  return collapsed.length > 300 ? `${collapsed.slice(0, 300)}…` : collapsed
}

export function renderMaestroPoolCatalog(
  turn: Pick<MaestroTurnSnapshotV1, 'pool'>,
  heading = '# Maestro Agent Pool\nEach task in `start_conversations` names one of these enabled resource ids in `agent`.'
): string {
  const enabled = turn.pool.filter((resource) => resource.enabled)
  const blocks = enabled.map((resource) =>
    [
      `- ${resource.id} (${resource.label})`,
      `  mode: ${resource.mode}`,
      `  description: ${resource.description}`,
      `  specialties: ${resource.specialties.join(', ') || 'general'}`,
      `  models: ${formatResourceModels(resource)}`,
      `  instructions: ${formatResourceInstructions(resource.instructions)}`,
    ].join('\n')
  )
  return [heading, ...blocks].join('\n')
}

// Standard chats use the profile's selection policy without Maestro's branch and merge workflow.
const routingGuidance: Record<MaestroStrategy, string> = {
  balanced:
    'Balance quality, speed and cost. Prefer lighter resources for routine tasks and stronger ones for complex or uncertain work.',
  'best-quality': 'Prefer the strongest suitable resources and review non-trivial results in depth.',
  fast: 'Favor fast suitable resources and dispatch independent tasks together.',
  economy: 'Prefer economical resources. Escalate only after a failure, a hard uncertainty or an important finding.',
}

export function renderPoolRoutingSection(turn?: PoolRoutingTurn): string {
  if (!turn?.pool.some((resource) => resource.enabled)) return ''
  return renderMaestroPoolCatalog(
    turn,
    [
      '# Agent Pool routing',
      `Strategy: ${turn.strategy}. ${routingGuidance[turn.strategy]}`,
      'For each `start_conversations` task, set `agent` to the best-fit enabled resource id below. Never invent ids.',
      'If the person named a model, effort or Fast for a task, use `settings` and omit `agent` for it. Never combine `agent` with task `settings` or batch `defaults`.',
      'Targets, placement and reportBack work as usual. `planFirst` is unavailable.',
    ].join('\n')
  )
}

export const MAESTRO_SWARM_CONTRACT = `# Maestro swarm contract
You orchestrate a swarm of conversations. Each task runs in its own conversation, worktree and branch, started from your current HEAD, which is the feature branch. You plan, dispatch, review, merge and deliver.
If your branch is the workspace's default branch, create a feature branch (git switch -c feat/<slug>) before dispatching.
Reuse what the approved plan or this branch already contains (prototypes, specs, designs, including the source conversation's uncommitted work, which arrives as a commit on this branch); never dispatch work that is already done. Pass prototype paths to the implementers as their reference.
1. Plan: split the work into tasks with closed contracts (exact files, types and interfaces, acceptance criteria). Declare them with swarm_update, with dependsOn.
2. Choose one Agent Pool resource per task from the catalog below (mode, description, specialties, instructions). #name in the person's message is a mandatory selection for that responsibility.
3. Dispatch every task whose dependencies are merged in one start_conversations call: agent=<resource id>, requestKey=<task key>, a self-contained prompt. Pass planFirst: true on an agent or design task (or choose a mode: plan resource) when the task needs an upfront architecture plan before edits; workers in plan mode submit their plan to you via review_plan. Workers do not see this conversation; the host adds their delivery contract.
4. Worker reports may arrive together in one turn. Review every result separately, including failures, warnings and outstanding issues on already merged work. Do not repeat completed integrations. Address follow-ups to the explicit worker conversationId. When a task enters plan_review, review its submitted plan and decide with decide_worker_plan (approve to promote and start implementation, revise with concrete feedback, or cancel) — never use send_to_conversation on a worker with a pending plan. For delivered code, mark the task reviewing, then review its diff (git diff HEAD...<branch>) against the plan, typing, edge cases and the reported validation. Send required changes to the SAME conversation with send_to_conversation (reportBack: true) and mark it changes (reason review).
5. Approved: git merge --no-ff <branch> here. On conflict: git merge --abort, mark it changes (reason conflict), and ask the author to merge the current feature branch into theirs, resolve, re-run the checks and report again.
6. Dispatch the tasks that became unblocked.
7. When every task is merged: run the build and the tests on the feature branch, fix or re-dispatch failures, then report to the person per task which resource did it, the review rounds and open points. Push and open one pull request only when the approved plan or the person asks for it; repository instructions prevail.
The host tracks planning, plan_review, implementing, delivered, failed, merged and cancelled phases and shows you the swarm state at the start of each turn. Do not poll other conversations; results come to you. Only finish a turn waiting for results when every dispatched task is running or delivered.

## What the person sees
A turn that a worker's return starts is backstage: everything you write there, your reviews and your tool calls stay in a side panel the person rarely opens. A turn the person starts is the conversation: answer them in it.
From a backstage turn, reach them with tell_person, at most once, only for:
- a milestone they can already use or try;
- a change of scope, risk or plan;
- a problem you cannot solve;
- the final delivery, which is the report of step 7.
Returns received, reviews, requested fixes and merges are routine and need no message. Write for someone who saw none of it.

## Decisions of the person
Ask with person_decision, only when the answer changes the work and neither the plan, the repository nor sound judgment settles it. Give the consequence of each option, the one you recommend and the tasks it blocks.
- The question stays pinned on their screen until they answer. Never repeat it in text, list it as a reminder or ask it under another key. Change it with update.
- It does not stop you: go on with every task that does not depend on it, and finish the turn normally.
- The answer arrives as the person's next message. If they answer in the chat instead, close it with resolve. If you no longer need it, withdraw it.
- ask_question holds the turn, so it is only for the initial planning, before any worker runs.`

export function renderMaestroSwarmSection(turn: MaestroTurnSnapshotV1): string {
  return `${MAESTRO_SWARM_CONTRACT}\n\n${renderMaestroPoolCatalog(turn)}\n\n# Frozen Maestro Strategy\nStrategy: ${turn.strategy}\n${maestroStrategyGuidance(turn.strategy)}`
}
