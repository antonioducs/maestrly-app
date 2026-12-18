import type { ChatMode } from '../../shared/chat'
import type {
  ConversationDispatchSettings,
  ConversationDispatchSettingsRequest,
} from '../../shared/conversation-dispatch'
import type { MaestroResourceMode, MaestroResourceV1 } from '../../shared/maestro'
import { normalizeSubagentProfileKey } from '../../shared/subagent-profiles'
import type { ResolvedConversationDispatchSettings } from '../conversation-dispatch-settings'

export const MAESTRO_WORKER_FOOTER: string = [
  '# Delivery contract (from Maestro)',
  '- You work in your own worktree and branch. Do not switch branches. Commit your work before reporting.',
  '- Before reporting, run the build, typecheck/lint and the affected tests (or add tests that cover the task) and report each result. Do not report success for a check you did not run.',
  '- For UI work, start the dev server in a drawer terminal (terminal_create/terminal_run), open it in the embedded browser, verify it against the reference you were given, and say what you checked.',
  '- If you are asked to integrate the feature branch after a merge conflict, merge it into your branch, resolve the conflict, re-run the checks above and report again.',
  '- Interactive user tools (ask_question, review_plan) are disabled. Implement directly; if blocked by missing requirements or a major architectural tradeoff, stop and report the concrete blocker and options to the orchestrator in your final answer.',
  '- Your final answer is the report: what changed, the branch, the last commit SHA, the validation results, and open points.',
].join('\n')

export const MAESTRO_PLAN_WORKER_FOOTER: string = [
  '# Planning contract (from Maestro)',
  '- You are in read-only Plan mode in your own worktree and branch. Do not modify files or run mutating commands.',
  '- Investigate the codebase thoroughly, design a concrete implementation plan (files, interfaces, edge cases, verification), and submit it to the Maestro orchestrator by calling `review_plan` with a Markdown plan and short title.',
  '- Interactive user questions (`ask_question`) are disabled. If indispensable context is missing and prevents planning, stop and explain the concrete blocker to the Maestro orchestrator in your final answer instead of calling `review_plan`.',
  '- Calling `review_plan` ends this turn and sends your plan to the Maestro orchestrator, who will approve (starting implementation in this conversation), request revisions, or cancel it.',
].join('\n')

export function composePoolTaskPrompt(input: { instructions?: string; task: string }): string {
  const sections: string[] = []
  const instructions = input.instructions?.trim()
  if (instructions) {
    sections.push(`# Role\n${instructions}`)
  }
  sections.push(`# Task\n${input.task.trim()}`)
  return sections.join('\n\n')
}

export function composeMaestroWorkerPrompt(input: { instructions?: string; task: string; mode?: ChatMode }): string {
  return [
    composePoolTaskPrompt(input),
    input.mode === 'plan' ? MAESTRO_PLAN_WORKER_FOOTER : MAESTRO_WORKER_FOOTER,
  ].join('\n\n')
}

export type MaestroDispatchAgentError = 'unknown-agent' | 'agent-unavailable' | 'mode-unavailable'

export async function resolveMaestroDispatchAgent(args: {
  pool: MaestroResourceV1[]
  agentId: string
  supportedModes: readonly MaestroResourceMode[]
  resolve: (requested: ConversationDispatchSettingsRequest) => Promise<ResolvedConversationDispatchSettings>
}): Promise<
  | { ok: true; resource: MaestroResourceV1; settings: ConversationDispatchSettings; mode: MaestroResourceMode }
  | { ok: false; error: MaestroDispatchAgentError; message: string }
> {
  const enabled = args.pool.filter((resource) => resource.enabled)
  const targetKey = normalizeSubagentProfileKey(args.agentId)
  const resource =
    targetKey.length > 0 ? enabled.find((item) => normalizeSubagentProfileKey(item.id) === targetKey) : undefined
  if (!resource) {
    const enabledIds = enabled.map((item) => item.id).join(', ') || 'none'
    return {
      ok: false,
      error: 'unknown-agent',
      message: `Unknown Agent Pool resource "${args.agentId}". Enabled resources: ${enabledIds}.`,
    }
  }

  if (!args.supportedModes.includes(resource.mode)) {
    return {
      ok: false,
      error: 'mode-unavailable',
      message: `Resource "${resource.id}" runs in ${resource.mode} mode, which conversations cannot start in yet.`,
    }
  }

  if (resource.candidates.length === 0) {
    const resolved = await args.resolve({ mode: resource.mode })
    if (resolved.ok) {
      return { ok: true, resource, settings: resolved.settings, mode: resource.mode }
    }
    return {
      ok: false,
      error: 'agent-unavailable',
      message: `No model of resource "${resource.id}" is available:\n${resolved.message}`,
    }
  }

  const failures: string[] = []
  for (const candidate of resource.candidates) {
    const resolved = await args.resolve({
      providerId: candidate.providerId,
      modelId: candidate.modelId,
      reasoning: candidate.effort,
      fastMode: candidate.fastMode ?? false,
      mode: resource.mode,
    })
    if (resolved.ok) {
      return { ok: true, resource, settings: resolved.settings, mode: resource.mode }
    }
    failures.push(`${candidate.providerId}/${candidate.modelId}: ${resolved.message}`)
  }

  return {
    ok: false,
    error: 'agent-unavailable',
    message: [`No model of resource "${resource.id}" is available:`, ...failures].join('\n'),
  }
}
