import { isBotMode } from '../../../fleet/instance/config'
import { BOT_APP_TOOLS_GUIDANCE } from '../../../fleet/instance/identity'
import { capabilityBehaviorFor } from '../../../../shared/chat-mode'
import {
  HOST_ASK_DISPATCH_GUIDANCE,
  HOST_RESTRICTED_CAPABILITIES,
  HOST_WORKING_AGREEMENT,
  hostDesignPrompt,
  hostGenUiSection,
  hostProjectMemoryGuidance,
} from '../host-contracts'
import type { AppToolGroup } from '../../../../shared/app-tool-groups'
import type { ResolvedHarness } from '../types'
import { appToolPromptGroups, listJoin } from '../app-tool-prompt'

/**
 * Reusable Responses-prompt composition strategies. They know slots — base instructions, mode,
 * host tools, project, skills, subagents, Ultra and environment — and never a model name. A profile
 * selects a strategy and supplies the base text; the host overlays stay here.
 */

export type OpenAIPromptMode = 'agent' | 'design' | 'plan' | 'ask'

export interface OpenAIPromptLayoutInput {
  /** Base instructions supplied by the resolved profile. */
  base: string
  cwd: string
  mode: OpenAIPromptMode
  appToolsEnabled: boolean
  /** App-tool groups the user turned off; the prompt stops naming their tools. */
  disabledAppToolGroups?: readonly AppToolGroup[]
  hasNotesTab: boolean
  projectContext?: string | null
  skillsContext?: string | null
  agentsContext?: string | null
  /** Isolated children inherit filtered tools and cannot dispatch, plan or change modes. */
  child?: { prompt: string; memory: string }
  envContext?: string | null
  ultraContext?: string | null
  nativeTools?: { localShell: boolean; applyPatch: boolean }
  /** Teach the generated-interface language; on unless the output never reaches a person. */
  generatedInterfaces?: boolean
}

export interface CompiledPromptLayout {
  /** Complete value to send as Responses API instructions. */
  instructions: string
  /** Stable, cache-friendly prefix: base, Maestrly policy, and durable workspace context. */
  stablePrefix: string
  /** Volatile environment section, deliberately kept at the end. */
  volatileSuffix: string
}

const clean = (value: string | null | undefined): string => value?.trim() ?? ''

const section = (title: string, body: string | null | undefined): string => {
  const content = clean(body)
  return content ? `# ${title}\n\n${content}` : ''
}

const joinSections = (parts: Array<string | null | undefined>): string => parts.map(clean).filter(Boolean).join('\n\n')

const modeOverlay = (mode: OpenAIPromptMode): string => {
  if (mode === 'ask') {
    return `# Maestrly mode

ASK MODE has restricted tools. Use the available read and safe-recording tools to ground answers in real project context. ${HOST_RESTRICTED_CAPABILITIES} ${HOST_ASK_DISPATCH_GUIDANCE} If the task requires changes or commands in this conversation, tell the user to switch to Agent mode.`
  }

  if (mode === 'plan') {
    if (isBotMode())
      return `# Maestrly mode\n\nPLAN MODE has restricted tools. ${HOST_RESTRICTED_CAPABILITIES} Present the plan in chat.`
    return `# Maestrly mode

PLAN MODE has restricted tools. Investigate with the available read and safe-recording tools. ${HOST_RESTRICTED_CAPABILITIES} Then submit the final plan with review_plan using a Markdown plan and short title. Calling review_plan ends the turn: do not call more tools afterward. Leave at most a one- or two-line text summary and do not replace review_plan with a text-only plan.`
  }

  return `# Maestrly mode

${mode === 'design' ? 'DESIGN MODE uses Agent-equivalent capabilities. It' : 'AGENT MODE'} allows file changes and commands. Track multi-step work with todo_write. Prefer small, verifiable steps. Briefly explain any approval requested by the selected permission policy.`
}

const appToolsOverlay = (
  enabled: boolean,
  hasNotesTab: boolean,
  mode: OpenAIPromptMode,
  disabledGroups: readonly AppToolGroup[] = []
): string => {
  if (isBotMode()) return enabled ? `# Maestrly app tools\n\n${BOT_APP_TOOLS_GUIDANCE}` : ''
  const capabilityMode = capabilityBehaviorFor(mode)
  const toolGroups = appToolPromptGroups(hasNotesTab, mode, disabledGroups)
  const groups = listJoin(toolGroups.listed.map((group) => `${group}_*`))
  const preferred = listJoin(toolGroups.preferred.map((group) => `${group}_*`))

  if (!enabled) {
    return `# Maestrly app tools

Drawer tools are disabled. If the task genuinely requires them, ask the user to enable Maestrly tools in Settings > Maestrly Chat. Never reach the app through curl/HTTP or inspect legacy local credentials.`
  }

  if (capabilityMode !== 'agent') {
    const restricted = listJoin(toolGroups.restricted)
    return `# Maestrly app tools

${
  restricted
    ? `Drawer tools are enabled with this mode's restricted catalog: ${restricted}. Use only the tools actually exposed; mutating tools outside this list remain unavailable.`
    : "Drawer tools are enabled, but none of this mode's restricted catalog is on. Use only the tools actually exposed."
}${toolGroups.disabledNote} Never reach the app through curl/HTTP or inspect legacy local credentials.`
  }

  return `# Maestrly app tools

${
  groups
    ? `Drawer tools are available as ${groups}. Some may require tool search or a wrapper call.${
        preferred
          ? ` Prefer ${preferred} over equivalent native tools for visible work and decisions in the drawer. Quick private checks may stay on native tools.`
          : ''
      }`
    : 'Drawer tools are available only as exposed in your tool set.'
}${toolGroups.disabledNote} Never reach the app through curl/HTTP or inspect legacy local credentials.`
}

const skillsOverlay = (skillsContext: string | null | undefined): string => {
  const content = clean(skillsContext)
  if (!content) return ''
  return `# Project skills

When the task matches a listed skill, call use_skill with its name before acting, read the returned instructions completely, and follow them for that turn. Use the minimal set of relevant skills. User instructions take precedence over skill instructions.

${content}`
}

/**
 * Tool-name correction shared by every Responses prompt strategy. It is deliberately appended after
 * generic guidance because native provider tools replace, rather than supplement, the corresponding
 * Maestrly function tools in the actual toolset.
 */
export const openAINativeToolsPromptOverlay = (
  nativeTools: OpenAIPromptLayoutInput['nativeTools'],
  mode: OpenAIPromptMode
): string => {
  if (capabilityBehaviorFor(mode) !== 'agent' || !nativeTools) return ''
  const mappings = [
    nativeTools.localShell ? '- Use `local_shell` for argv-based local commands.' : '',
    nativeTools.applyPatch ? '- Use `apply_patch` for structured create/update/delete diffs.' : '',
  ].filter(Boolean)
  if (mappings.length === 0) return ''
  return `# Active OpenAI workspace tools

These names supersede generic tool guidance:

${mappings.join('\n')}

These provider-native tools use the same Maestrly approval and workspace boundaries.`
}

function layoutMemory(input: OpenAIPromptLayoutInput): string {
  return (
    input.child?.memory ??
    hostProjectMemoryGuidance(input.mode, input.appToolsEnabled && !input.disabledAppToolGroups?.includes('memory'))
  )
}

/**
 * Codex-derived port layout: an upstream base followed by explicit Maestrly overlays, with an exact
 * stable/volatile boundary so `envContext` never invalidates project, skill or agent prefixes.
 */
export function composeOpenAICodexPortPrompt(input: OpenAIPromptLayoutInput): CompiledPromptLayout {
  const cwd = clean(input.cwd)
  if (!cwd) throw new Error('cwd is required to compile the OpenAI prompt')

  const maestrlyOverlay = joinSections([
    '# Maestrly harness\n\nThe active workspace is ' +
      cwd +
      ". Reply in the user's language. Use only tools actually exposed by this harness, and never invent a Codex-only tool or protocol.",
    HOST_WORKING_AGREEMENT,
    input.child ? CONCISE_MODE_INSTRUCTIONS[input.mode] : modeOverlay(input.mode),
    openAINativeToolsPromptOverlay(input.nativeTools, input.mode),
    input.child
      ? 'Never reach the app through curl/HTTP or inspect legacy local credentials.'
      : appToolsOverlay(input.appToolsEnabled, input.hasNotesTab, input.mode, input.disabledAppToolGroups),
    layoutMemory(input),
    '# Rendering\n\nThe chat supports GitHub-flavored Markdown, tables, and Mermaid diagrams. Use a Mermaid code block for diagrams instead of ASCII art.',
    hostGenUiSection(input.generatedInterfaces, input.appToolsEnabled),
  ])

  const stablePrefix = joinSections([
    input.base,
    maestrlyOverlay,
    hostDesignPrompt(input.mode, input.appToolsEnabled, input.disabledAppToolGroups),
    section('Project instructions', input.projectContext),
    skillsOverlay(input.skillsContext),
    section('Subagents', input.agentsContext),
    section('Delegated task', input.child?.prompt),
    section('Ultra mode', input.ultraContext),
  ])
  const env = clean(input.envContext)
  const volatileSuffix = env ? section('Environment', env) : ''
  return { instructions: joinSections([stablePrefix, volatileSuffix]), stablePrefix, volatileSuffix }
}

const CONCISE_MODE_INSTRUCTIONS: Record<OpenAIPromptMode, string> = {
  agent:
    'Agent mode: carry authorized work through implementation and verification. Write only within the active permission and sandbox policy.',
  design:
    'Design mode: build a navigable visual prototype with Agent-equivalent capabilities under the active permission and sandbox policy.',
  plan: 'Plan mode: investigate and prepare a reviewable implementation plan. Do not implement the planned code before the host starts a later approved turn.',
  ask: 'Ask mode: answer, explain, review, or diagnose. Stay read-only. Do not edit files or run commands.',
}

const optionalSection = (title: string, value: string | null | undefined): string => {
  const body = value?.trim()
  return body ? `\n\n# ${title}\n\n${body}` : ''
}

const astraToolPolicy = (input: OpenAIPromptLayoutInput): string => {
  const tools: string[] = []
  if (capabilityBehaviorFor(input.mode) === 'agent' && input.nativeTools?.localShell)
    tools.push('Use local_shell for shell commands.')
  if (capabilityBehaviorFor(input.mode) === 'agent' && input.nativeTools?.applyPatch)
    tools.push('Use apply_patch for manual file edits.')
  if (input.appToolsEnabled) tools.push('Connected app tools may be used when their data is in scope.')
  if (input.appToolsEnabled && !isBotMode() && input.hasNotesTab && !input.disabledAppToolGroups?.includes('notes'))
    tools.push('Project notes are available.')
  return tools.length ? `\n\n# Host tools\n\n${tools.join(' ')}` : ''
}

/**
 * Concise host policy layered over a provider-owned native operating prompt: stable host prefix plus
 * a volatile environment suffix.
 */
export function composeOpenAIConcisePrompt(input: OpenAIPromptLayoutInput): CompiledPromptLayout {
  const designPrompt = hostDesignPrompt(input.mode, input.appToolsEnabled, input.disabledAppToolGroups)
  const stablePrefix = [
    input.base,
    `\n\n${HOST_WORKING_AGREEMENT}`,
    `\n\n# Active mode\n\n${CONCISE_MODE_INSTRUCTIONS[input.mode]}`,
    input.mode === 'plan' && !isBotMode() ? ' Submit with review_plan and stop.' : '',
    designPrompt ? `\n\n${designPrompt}` : '',
    astraToolPolicy(input),
    hostGenUiSection(input.generatedInterfaces, input.appToolsEnabled),
    optionalSection('Project and workspace instructions', input.projectContext),
    optionalSection('Memory Center', layoutMemory(input)),
    optionalSection('Available skills', input.skillsContext),
    optionalSection('Available subagents', input.agentsContext),
    optionalSection('Delegated task', input.child?.prompt),
    optionalSection('Extended reasoning policy', input.ultraContext),
  ].join('')
  const volatileSuffix = optionalSection(
    'Current environment',
    [`Working directory: ${input.cwd}`, input.envContext?.trim()].filter(Boolean).join('\n')
  )
  return { instructions: stablePrefix + volatileSuffix, stablePrefix, volatileSuffix }
}

/** Keep the profile's layout and cache boundary without inheriting the main agent's tools. */
export function composeOpenAIChildPrompt(
  harness: ResolvedHarness,
  input: Pick<OpenAIPromptLayoutInput, 'cwd' | 'projectContext' | 'envContext' | 'nativeTools'> & {
    mode: 'agent' | 'ask'
    child: { prompt: string; memory: string }
    generatedInterfaces: false
  }
): CompiledPromptLayout | null {
  const { layout, base } = harness.prompts
  if (layout === 'maestrly-base' || !base) return null
  const compose = layout === 'openai-astra' ? composeOpenAIConcisePrompt : composeOpenAICodexPortPrompt
  return compose({ ...input, base, appToolsEnabled: false, hasNotesTab: false })
}
