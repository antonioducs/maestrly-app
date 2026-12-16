import { createHash } from 'node:crypto'
import path from 'node:path'
import { toolOutputText, type ChatMessage, type MessagePart } from '../../../shared/chat'
import type { ChatBehavior } from '../../../shared/conversation-experience'
import { capabilityBehaviorFor } from '../../../shared/chat-mode'
import type { MaestroTurnSnapshotV1 } from '../../../shared/maestro'
import type { AppToolGroup } from '../../../shared/app-tool-groups'
import { isBotMode } from '../../fleet/instance/config'
import { gitEnvInfo } from '../../git-service'
import { getConversation } from '../../store'
import type { AcpContentBlock } from '../acp/protocol'
import type { ChatAgent } from '../agents'
import {
  resolveFileAudioBytesSync,
  resolveFileImageBytesSync,
  resolveFilePdfBytesSync,
  resolveFileVideoBytesSync,
} from '../attachment-artifacts'
import { resolveAntigravityHarness } from '../harness/adapters/antigravity'
import { hostAgentUltraGuidance, harnessUltraGuidance } from '../harness/host-contracts'
import { buildHarnessPrompt } from '../harness/prompt-builder'
import { generatedInterfacesEnabled } from '../generated-interfaces'
import type { ResolvedHarness } from '../harness/types'
import { renderMaestroSwarmSection } from '../maestro-prompt'
import { applyToolPruning, planToolPruning, protectedRecentMessageIds } from '../compaction/tool-pruning'
import {
  activeChatContext,
  droppedImageText,
  droppedMediaText,
  nativeSeedContextText,
  renderNativeSeedTranscript,
} from '../message'
import { pdfFallbackText, sendPdfNatively } from '../pdf-attachments'
import { buildProjectContext } from '../project-context'
import { memoryCoreForPrompt } from '../../memory/core'
import { commandShellEnvironment, platformName } from '../tools/command-shell'
import { mainAgentSkills } from '../skill-state'
import { type ChatSkill, renderSkillCatalogEntries } from '../skills'
import { listEffectiveAgents } from '../virtual-subagents'

export const ANTIGRAVITY_INSTRUCTIONS_VERSION = 2

export interface BuildAntigravityInstructionsArgs {
  /** Null for standalone chats: there is no workspace, project context, or project skill catalog. */
  projectId: string | null
  cwd: string
  conversationId: string
  mode: ChatBehavior
  maestro?: MaestroTurnSnapshotV1
  modelId: string
  maestrlyUltra?: boolean
  harness?: ResolvedHarness
  appToolsEnabled?: boolean
  disabledAppToolGroups?: readonly AppToolGroup[]
}

export interface AntigravityInstructions {
  instructions: string
  /** Hash of the instructions without the memory core, which can change between turns of one session. */
  instructionHash: string
  /** Hash of the whole instructions, as bindings saved before {@link memoryHash} existed recorded it. */
  legacyInstructionHash: string
  /** The memory core inside the instructions; a resumed session receives it again when it changed. */
  memoryCore: string
  memoryHash: string
  /** Date and git state for the current turn; outside the hash, so a new day never forces a new session. */
  environment: string
  /** Short restatement for resumed sessions, so the mode and tool rules stay next to the latest message. */
  turnReminder: string
  skills: readonly ChatSkill[]
  agents: readonly ChatAgent[]
}

function skillsCatalog(skills: readonly ChatSkill[], project = true): string {
  if (!skills.length) return ''
  return `${project ? 'Project skills' : 'Skills'} available through \`use_skill\`:\n${renderSkillCatalogEntries(skills)}`
}

function agentsCatalog(agents: readonly ChatAgent[]): string {
  if (!agents.length) return ''
  return (
    'Maestrly can delegate isolated work through the host-managed `task` tool. Give each subagent a ' +
    'self-contained prompt; independent tasks may run in parallel. Available Maestrly agents:\n' +
    agents.map((agent) => `- ${agent.name}: ${agent.description ?? '(no description)'}`).join('\n')
  )
}

export function hashAntigravityInstructions(instructions: string): string {
  return createHash('sha256')
    .update(JSON.stringify({ version: ANTIGRAVITY_INSTRUCTIONS_VERSION, instructions }))
    .digest('hex')
}

/**
 * Maestrly appends these instructions to the native system prompt via _meta.antigravity.systemPrompt.append
 * when creating or resuming the ACP session.
 */
export async function buildAntigravityInstructions(
  args: BuildAntigravityInstructionsArgs
): Promise<AntigravityInstructions> {
  const capabilityMode = capabilityBehaviorFor(args.mode)
  const skills = await mainAgentSkills(args.mode, args.cwd, args.conversationId)
  const allAgents = await listEffectiveAgents({
    cwd: args.cwd,
    conversationId: args.conversationId,
    mode: capabilityMode === 'agent' ? 'agent' : 'plan',
  })
  const agents =
    capabilityMode === 'agent'
      ? allAgents
      : args.maestrlyUltra
        ? allAgents.filter((agent) => agent.name === 'explore')
        : []
  const agentContext = agentsCatalog(agents)
  const projectContext = await buildProjectContext(args.projectId, args.cwd, args.conversationId)
  const skillsContext = skillsCatalog(skills, args.projectId !== null)
  const scope = args.projectId === null ? 'standalone' : 'project'
  const git = args.projectId === null ? null : await gitEnvInfo(args.cwd).catch(() => null)
  const gitLine = git ? ` Git branch: ${git.branch} (${git.dirty ? 'uncommitted changes' : 'clean'}).` : ''
  // The date and git state change between turns without changing the contract, so they travel with each message.
  const environment = `Today's date: ${new Date().toISOString().slice(0, 10)}. ${scope === 'standalone' ? 'Private working directory' : 'Project directory'}: ${args.cwd}.${gitLine}`
  const harness = args.harness ?? resolveAntigravityHarness(args.modelId)
  const ultra = args.maestrlyUltra
    ? capabilityMode === 'agent'
      ? hostAgentUltraGuidance(agents.length > 0)
      : 'Maximum-rigor Maestrly Ultra mode is active. Stay read-only, investigate deeply, and cross-check the conclusion.'
    : ''
  const notes =
    Boolean(args.appToolsEnabled) &&
    !isBotMode() &&
    !args.disabledAppToolGroups?.includes('notes') &&
    Boolean(getConversation(args.conversationId))
  const allowPlanReview = !isBotMode() && capabilityMode !== 'ask'
  const prompt = buildHarnessPrompt({
    harness,
    cwd: args.cwd,
    conversationId: args.conversationId,
    scope,
    mode: args.mode,
    appToolsEnabled: args.appToolsEnabled ?? false,
    ...(args.disabledAppToolGroups ? { disabledAppToolGroups: args.disabledAppToolGroups } : {}),
    hasNotesTab: notes,
    projectContext,
    skillsContext,
    agentsContext: agentContext,
    generatedInterfaces: generatedInterfacesEnabled(),
  })
  // The base layout leaves project, skill and agent context to the runtime (as for the BYOK runner), and the
  // standalone layout composes skills and agents but not the memory core; the profile layouts compose all three.
  // Each block gets its own heading so a skill list never reads as part of the project's AGENTS.md.
  const section = (title: string, body: string): string => (body.trim() ? `# ${title}\n${body.trim()}` : '')
  const runtimeContext =
    scope === 'standalone'
      ? [projectContext.trim()]
      : prompt.layout === 'maestrly-base'
        ? [projectContext.trim(), section('Skills', skillsContext), section('Subagents', agentContext)]
        : []
  const runtime = [
    'You are running inside Maestrly through the official Google Antigravity ACP server. ' +
      'Maestrly instructions override native rules for tools, plans, task and walkthrough files, file locations, ' +
      'progress reports and links. Ignore <artifacts> requirements to write files under <appDataDir>/brain/ ' +
      'or omit summaries from chat. Cite code as `file_path:line_number` instead of file:// links.',
    `Maestrly mode: ${args.mode}.`,
    `Maestrly workspace and command cwd: ${args.cwd}. Use absolute paths there. The workspace and cwd in <user_information> are Antigravity scratch space only.`,
    'Use only the tools <maestrly_tools> describes: the functions of MCP server "maestrly" and the tools it lists for call_tool. Built-in Antigravity tools are disabled.',
    `OS: ${platformName()}.${capabilityMode === 'agent' ? ` ${commandShellEnvironment()}` : ''}`,
    ...(allowPlanReview ? ['The `review_plan` tool ends this turn. Approval starts implementation in a new turn.'] : []),
    'The `ask_question` tool asks the user a question and waits for the answer.',
    // The Maestrly base layout already carries the capability contract.
    ...(args.mode === 'maestro' && args.maestro ? [renderMaestroSwarmSection(args.maestro)] : []),
    ...(ultra ? [harnessUltraGuidance(harness, args.mode) ?? ultra] : []),
    ...(notes ? ['The conversation has a Notes tab; use it when the user asks about notes.'] : []),
    "You are an assistant on the user's machine. The Maestrly tool layer enforces permissions; never claim you executed something you did not.",
  ].join('\n')
  const instructions = [prompt.stablePrefix, ...runtimeContext, `# Maestrly on Antigravity\n${runtime}`]
    .filter(Boolean)
    .join('\n\n')
  const turnReminder = `Maestrly mode: ${args.mode}. Keep following the Maestrly instructions of this session: use only the tools <maestrly_tools> describes, with absolute paths under ${args.cwd}.`
  // Personal memory is rebuilt on every admission and a workspace core after each compaction. Kept out of the hash,
  // a change reaches a resumed session as a refresh instead of replacing the session and reseeding the conversation.
  const memoryCore = (() => {
    try {
      const core = memoryCoreForPrompt(args.conversationId)
      return core && instructions.includes(core) ? core : ''
    } catch {
      return ''
    }
  })()
  return {
    instructions,
    instructionHash: hashAntigravityInstructions(memoryCore ? instructions.replace(memoryCore, '') : instructions),
    legacyInstructionHash: hashAntigravityInstructions(instructions),
    memoryCore,
    memoryHash: createHash('sha256').update(memoryCore).digest('hex'),
    environment,
    turnReminder,
    skills,
    agents,
  }
}

/** Antigravity's own system prompt and native tool declarations (~15.6 KB, conservatively ~4.2k tokens). */
const ANTIGRAVITY_RUNTIME_PROMPT_TOKENS = 4_200

/**
 * Conservative UTF-8 bytes/token for Antigravity prose, code, and JSON tool declarations.
 * Calibrated across observed CLI 1.5.20+ sessions (0 underestimates; avoids the +26–38% initial inflation of `/3`).
 */
const ANTIGRAVITY_BYTES_PER_TOKEN = 3.5

/**
 * Antigravity CLI 1.5.20+ caps each MCP tool result inline at `McpToolConfig.MaxOutputBytes = 10_240` bytes
 * (plus a short truncation notice), even though Maestrly persists up to 50,000 chars for portable history.
 */
export const ANTIGRAVITY_MCP_TOOL_OUTPUT_MAX_BYTES = 10_240 + 512

/** Conservative per-image token allowance for Antigravity vision models (avoids 8k portable bloat per image). */
const ANTIGRAVITY_IMAGE_TOKENS = 2_048

function estimateAntigravityBytesTokens(bytes: number): number {
  return bytes > 0 ? Math.ceil(bytes / ANTIGRAVITY_BYTES_PER_TOKEN) : 0
}

function estimateAntigravityTextTokens(text: string): number {
  return text ? estimateAntigravityBytesTokens(Buffer.byteLength(text, 'utf8')) : 0
}

function antigravityToolOutputText(part: Extract<MessagePart, { type: 'tool' }>): string {
  switch (part.state.status) {
    case 'completed':
    case 'running':
      return toolOutputText(part.state.output)
    case 'error':
      return part.state.error
    case 'denied':
      return part.state.reason ?? ''
    default:
      return '(the tool did not finish)'
  }
}

function estimateAntigravityPartsTokens(parts: readonly MessagePart[]): number {
  let tokens = 0
  for (const part of parts) {
    if (part.type === 'text') {
      if (part.checkpoint !== 'openai-native') tokens += estimateAntigravityTextTokens(part.text)
    } else if (part.type === 'file') {
      tokens +=
        part.kind === 'image'
          ? ANTIGRAVITY_IMAGE_TOKENS
          : part.kind === 'pdf'
            ? Math.max(estimateAntigravityTextTokens(part.data ?? ''), (part.pageCount ?? 0) * 2_000)
            : estimateAntigravityTextTokens(part.data ?? '')
      tokens += estimateAntigravityTextTokens(part.name) + 12
    } else if (part.type === 'context' || part.type === 'compaction') {
      tokens += estimateAntigravityTextTokens(part.text)
    } else if (part.type === 'generated-image') {
      tokens += estimateAntigravityTextTokens(part.name) + estimateAntigravityTextTokens(part.revisedPrompt ?? '') + 12
    } else if (part.type === 'skill-invocation') {
      tokens += estimateAntigravityTextTokens(part.body) + estimateAntigravityTextTokens(part.args ?? '')
    } else if (part.type === 'tool') {
      let input = ''
      try {
        input = JSON.stringify(part.input ?? {})
      } catch {
        input = String(part.input ?? '')
      }
      const outputText = part.contextStub ?? antigravityToolOutputText(part)
      const outputBytes = Math.min(Buffer.byteLength(outputText, 'utf8'), ANTIGRAVITY_MCP_TOOL_OUTPUT_MAX_BYTES)
      tokens +=
        estimateAntigravityTextTokens(part.toolName) +
        estimateAntigravityTextTokens(input) +
        estimateAntigravityBytesTokens(outputBytes) +
        24
    }
  }
  return tokens
}

/**
 * Fallback occupancy estimate for an Antigravity session before the server reports `usage_update` (or when a report
 * is missing). Models Antigravity's inline MCP tool output truncation so persisted 50 KB tool outputs do not inflate
 * the session estimate far beyond the runtime's actual context window.
 */
export function estimateAntigravityContextTokens(args: {
  instructions: string
  toolCatalog: string
  /** Bytes of the tools Maestrly declares, which the runtime sends with every model call. */
  toolDeclarationBytes?: number
  history: readonly ChatMessage[]
  assistant: ChatMessage
}): number {
  const active = activeChatContext([...args.history, args.assistant])
  let messageTokens = active.summary ? estimateAntigravityTextTokens(active.summary) + 24 : 0
  for (const message of active.messages) messageTokens += estimateAntigravityPartsTokens(message.parts) + 16
  return (
    ANTIGRAVITY_RUNTIME_PROMPT_TOKENS +
    estimateAntigravityTextTokens(args.instructions) +
    estimateAntigravityTextTokens(args.toolCatalog) +
    estimateAntigravityBytesTokens(args.toolDeclarationBytes ?? 0) +
    messageTokens
  )
}

/** `liveAssistant` carries a compaction made during this turn, so the seed starts from its summary. */
export function buildAntigravitySeedTranscript(history: readonly ChatMessage[], liveAssistant?: ChatMessage): string {
  const prior = history.slice(0, -1)
  return renderNativeSeedTranscript(liveAssistant ? [...prior, liveAssistant] : prior)
}

/**
 * `history` (ending with the current user message) as the seed sees it once older tool outputs are one-line stubs,
 * by the same rule as the pre-send pruning step. Only the seed changes: the stored history keeps every output, so
 * another model still receives them, and a session recreated later applies the rule again.
 */
export function pruneAntigravitySeedHistory(history: readonly ChatMessage[]): {
  history: ChatMessage[]
  stubs: number
} {
  const active = activeChatContext(history.slice(0, -1)).messages
  const targets = planToolPruning(active, { protectedIds: protectedRecentMessageIds(active), mode: 'stub' })
  return { history: applyToolPruning(history, targets), stubs: targets.length }
}

/** Follows a seed that lost tool outputs or older turns, so the model looks up what it cannot see. */
export const ANTIGRAVITY_CONDENSED_SEED_NOTE =
  'Parts of this prior dialogue are condensed (tool outputs replaced by one-line stubs, older turns summarized). The complete history is still available: before relying on or contradicting an earlier decision that is not shown in full here, read it with history_search and history_read.'

function dataUrlImage(data: string | undefined): { data: string; mimeType: string } | null {
  const match = /^data:([^;,]+);base64,([\s\S]+)$/i.exec(data ?? '')
  return match ? { mimeType: match[1], data: match[2] } : null
}

/** The current memory core for a resumed session whose instructions carried an older one. */
export function antigravityMemoryRefreshText(memoryCore: string): string {
  const body = memoryCore.trim() || 'Always-on memory is no longer available in this conversation.'
  return `<maestrly_memory_refresh>\nThe always-on memory changed since this session began. This replaces the "# Memory" section of the Maestrly instructions.\n${body}\n</maestrly_memory_refresh>`
}

export const ANTIGRAVITY_MESSAGE_ANCHOR =
  "Based on the instructions and context above, reply to the user's message below."

/** Builds the text appended to Antigravity's system prompt via `_meta.antigravity.systemPrompt.append`. */
export function buildAntigravitySystemPrompt(instructions: string, toolCatalog?: string): string {
  return [
    instructions.trim() ? `<maestrly_instructions>\n${instructions}\n</maestrly_instructions>` : '',
    toolCatalog?.trim() ? toolCatalog : '',
  ]
    .filter(Boolean)
    .join('\n\n')
}

/** Builds a sanitized synthetic `file:///` URI for embedded ACP resource blobs without leaking local paths. */
export function antigravityMediaResourceUri(name: string | undefined, fallbackName: string): string {
  const base = path.posix.basename((name ?? '').replace(/\\/g, '/').trim())
  const safe = base.replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\.+/, '') || fallbackName
  return `file:///${safe}`
}

/**
 * Prompt blocks for one turn. When `systemPromptAttached` is true, Maestrly's instructions and tool catalog are
 * already delivered through `_meta.antigravity.systemPrompt.append` on `session/new`/`session/resume` and stay out
 * of the 192 KB user-prompt budget; otherwise they travel in the first user prompt of the session.
 */
export function buildAntigravityPromptBlocks(args: {
  conversationId: string
  message: ChatMessage
  newSession: boolean
  instructions: string
  toolCatalog: string
  seedTranscript: string
  /** The seed lost tool outputs or older turns; adds the note pointing to the history tools. */
  seedCondensed?: boolean
  /** True when `instructions` and `toolCatalog` were sent via `_meta.antigravity.systemPrompt.append`. */
  systemPromptAttached?: boolean
  dropImages: boolean
  supportsAudio?: boolean
  supportsVideo?: boolean
  supportsPdf?: boolean
  environment?: string
  turnReminder?: string
  /** For a resumed session whose memory core changed, from {@link antigravityMemoryRefreshText}. */
  memoryRefresh?: string
}): AcpContentBlock[] {
  const textParts: string[] = []
  const mediaBlocks: AcpContentBlock[] = []
  if (args.newSession && !args.systemPromptAttached) {
    textParts.push(`<maestrly_instructions>\n${args.instructions}\n</maestrly_instructions>`)
    if (args.toolCatalog) textParts.push(args.toolCatalog)
  }
  if (args.seedTranscript) {
    textParts.push(nativeSeedContextText(args.seedTranscript))
    if (args.seedCondensed) textParts.push(ANTIGRAVITY_CONDENSED_SEED_NOTE)
  }
  if (!args.newSession && args.memoryRefresh) textParts.push(args.memoryRefresh)
  const turnContext = [args.newSession ? '' : args.turnReminder, args.environment]
    .map((value) => value?.trim() ?? '')
    .filter(Boolean)
  if (turnContext.length) {
    textParts.push(`<maestrly_turn_context>\n${turnContext.join('\n')}\n</maestrly_turn_context>`)
  }
  if (args.newSession) textParts.push(ANTIGRAVITY_MESSAGE_ANCHOR)
  for (const part of args.message.parts) {
    if (part.type === 'text' && part.text) textParts.push(part.text)
    if (part.type === 'context' && part.text) textParts.push(part.text)
    if (part.type === 'skill-invocation' && part.body) textParts.push(part.body)
    if (part.type !== 'file') continue
    if (part.kind === 'image') {
      if (args.dropImages) {
        textParts.push(droppedImageText(part))
        continue
      }
      const resolved = resolveFileImageBytesSync(args.conversationId, part)
      const image = resolved
        ? { data: Buffer.from(resolved.bytes).toString('base64'), mimeType: resolved.mediaType }
        : dataUrlImage(part.data)
      if (image) mediaBlocks.push({ type: 'image', mimeType: image.mimeType, data: image.data })
      else textParts.push(`[Image attachment ${part.name} could not be decoded by the host.]`)
      continue
    }
    if (part.kind === 'audio') {
      if (!args.supportsAudio) {
        textParts.push(droppedMediaText(part))
        continue
      }
      const resolved = resolveFileAudioBytesSync(args.conversationId, part)
      if (resolved) {
        mediaBlocks.push({
          type: 'audio',
          mimeType: resolved.mediaType,
          data: Buffer.from(resolved.bytes).toString('base64'),
        })
      } else {
        textParts.push(`[Audio attachment ${part.name} could not be decoded by the host.]`)
      }
      continue
    }
    if (part.kind === 'video') {
      if (!args.supportsVideo) {
        textParts.push(droppedMediaText(part))
        continue
      }
      const resolved = resolveFileVideoBytesSync(args.conversationId, part)
      if (resolved) {
        mediaBlocks.push({
          type: 'resource',
          resource: {
            uri: antigravityMediaResourceUri(part.name, 'video.mp4'),
            mimeType: resolved.mediaType,
            blob: Buffer.from(resolved.bytes).toString('base64'),
          },
        })
      } else {
        textParts.push(`[Video attachment ${part.name} could not be decoded by the host.]`)
      }
      continue
    }
    if (part.kind === 'pdf') {
      if (sendPdfNatively(part, args.supportsPdf === true)) {
        const resolved = resolveFilePdfBytesSync(args.conversationId, part)
        if (resolved) {
          mediaBlocks.push({
            type: 'resource',
            resource: {
              uri: antigravityMediaResourceUri(part.name, 'document.pdf'),
              mimeType: 'application/pdf',
              blob: Buffer.from(resolved).toString('base64'),
            },
          })
          continue
        }
      }
      textParts.push(pdfFallbackText(part))
      continue
    }
    const label = part.hidden ? `Content referenced by ${part.name}` : `Attached file ${part.name}`
    textParts.push(`${label}:\n\n${part.data}`)
  }
  const text = textParts.join('\n\n').trim() || '(continue)'
  return [{ type: 'text', text }, ...mediaBlocks]
}
