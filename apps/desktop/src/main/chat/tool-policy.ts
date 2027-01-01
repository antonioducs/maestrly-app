import type { ChatBehavior } from '../../shared/conversation-experience'
import { capabilityBehaviorFor } from '../../shared/chat-mode'

/** "Allowed" is a product capability for Plan/Ask, not a guarantee of zero side effects. */
export interface AppToolPolicy {
  allowedInPlanAsk: boolean
  readOnly: boolean
  parallelSafe: boolean
}

export interface McpToolAnnotations {
  title?: unknown
  readOnlyHint?: unknown
  destructiveHint?: unknown
  idempotentHint?: unknown
  openWorldHint?: unknown
  [key: string]: unknown
}

const policy = (allowedInPlanAsk: boolean, readOnly: boolean, parallelSafe: boolean): AppToolPolicy => ({
  allowedInPlanAsk,
  readOnly,
  parallelSafe,
})

/** Exhaustive product policy for the app-tool universe registered by buildServer. */
export const APP_TOOL_POLICY = {
  preview_interface: policy(true, true, false),
  browser_navigate: policy(true, false, false),
  browser_back: policy(true, false, false),
  browser_forward: policy(true, false, false),
  browser_reload: policy(true, false, false),
  browser_wait_for: policy(true, true, false),
  browser_snapshot: policy(true, true, false),
  browser_click: policy(false, false, false),
  browser_double_click: policy(false, false, false),
  browser_right_click: policy(false, false, false),
  browser_drag: policy(false, false, false),
  browser_type: policy(false, false, false),
  browser_press_key: policy(false, false, false),
  browser_read_text: policy(true, true, false),
  browser_screenshot: policy(true, true, false),
  browser_evaluate: policy(false, false, false),
  browser_mouse_move: policy(false, false, false),
  browser_scroll: policy(true, false, false),
  browser_console_logs: policy(true, true, false),
  browser_network_logs: policy(true, true, false),
  browser_clear_logs: policy(false, false, false),
  browser_set_dialog_behavior: policy(false, false, false),
  computer_screenshot: policy(true, true, false),
  computer_click: policy(false, false, false),
  computer_move: policy(false, false, false),
  computer_drag: policy(false, false, false),
  computer_scroll: policy(true, false, false),
  computer_type: policy(false, false, false),
  computer_key: policy(false, false, false),
  bot_peers_list: policy(true, true, false),
  bot_peers_send: policy(false, false, false),
  bot_peers_wait: policy(true, true, false),
  bot_share_file: policy(true, false, false),
  // A bot's own skills: reads run anywhere and side by side; changes stay out of Plan and Ask.
  skill_list: policy(true, true, true),
  skill_view: policy(true, true, true),
  skill_create: policy(false, false, false),
  skill_patch: policy(false, false, false),
  skill_write_file: policy(false, false, false),
  skill_archive: policy(false, false, false),
  skill_proposal: policy(false, false, false),
  owner_memory_save: policy(false, false, false),
  owner_memory_forget: policy(false, false, false),
  routine_report: policy(true, false, false),
  bot_routines_list: policy(true, true, false),
  bot_routines_create: policy(false, false, false),
  bot_routines_update: policy(false, false, false),
  bot_routines_delete: policy(false, false, false),
  bot_routines_runs: policy(true, true, false),
  // A fleet bot's reach into the owner's Macs: reads stay reads; changes pass the bot's own approval ceiling first,
  // then the grants and ceiling each Mac keeps for it.
  desktop_list_desktops: policy(true, true, false),
  desktop_list_workspaces: policy(true, true, false),
  desktop_list_selections: policy(true, true, false),
  desktop_list_chats: policy(true, true, false),
  desktop_read_chat: policy(true, true, false),
  desktop_read_chat_history: policy(true, true, false),
  desktop_wait_events: policy(true, true, false),
  desktop_create_chat: policy(false, false, false),
  desktop_send_message: policy(false, false, false),
  desktop_configure_chat: policy(false, false, false),
  desktop_cancel_turn: policy(false, false, false),
  desktop_answer_question: policy(false, false, false),
  // A fleet bot's heavy jobs on the computers that run them: reads stay reads; submitting and cancelling pass the bot's
  // approval ceiling.
  runner_list: policy(true, true, false),
  runner_status: policy(true, true, false),
  runner_logs: policy(true, true, false),
  runner_submit: policy(false, false, false),
  runner_cancel: policy(false, false, false),
  request_owner_help: policy(true, false, false),
  browser_tabs: policy(true, true, false),
  browser_switch_tab: policy(true, false, false),
  browser_new_tab: policy(true, false, false),
  browser_close_tab: policy(true, false, false),
  terminal_create: policy(false, false, false),
  terminal_list: policy(true, true, false),
  terminal_send: policy(false, false, false),
  terminal_run: policy(false, false, false),
  terminal_read: policy(true, true, false),
  terminal_snapshot: policy(true, true, false),
  terminal_signal: policy(false, false, false),
  terminal_close: policy(false, false, false),
  terminal_resize: policy(false, false, false),
  terminal_focus: policy(false, false, false),
  terminal_clear: policy(false, false, false),
  notes_list_pages: policy(true, true, false),
  notes_create_page: policy(true, false, false),
  notes_read_page: policy(true, true, false),
  notes_write_page: policy(true, false, false),
  notes_append_page: policy(true, false, false),
  notes_delete_page: policy(false, false, false),
  notes_quick_append: policy(true, false, false),
  project_notes_list_pages: policy(true, true, false),
  project_notes_create_page: policy(true, false, false),
  project_notes_read_page: policy(true, true, false),
  project_notes_write_page: policy(true, false, false),
  project_notes_append_page: policy(true, false, false),
  project_notes_delete_page: policy(false, false, false),
  project_notes_quick_append: policy(true, false, false),
  history_search: policy(true, true, true),
  history_read: policy(true, true, true),
  plan_read: policy(true, true, true),
  memory_search: policy(true, true, false),
  memory_list: policy(true, true, false),
  memory_read: policy(true, true, false),
  memory_upsert: policy(false, false, false),
  memory_archive: policy(false, false, false),
  memory_restore: policy(false, false, false),
  memory_forget: policy(false, false, false),
  memory_promote_to_shared: policy(false, false, false),
  memory_write: policy(false, false, false),
  memory_append: policy(false, false, false),
  debug_status: policy(false, true, false),
  debug_start: policy(false, false, false),
  debug_stop: policy(false, false, false),
  debug_restart: policy(false, false, false),
  debug_pause: policy(false, false, false),
  debug_continue: policy(false, false, false),
  debug_step: policy(false, false, false),
  debug_set_breakpoint: policy(false, false, false),
  debug_remove_breakpoint: policy(false, false, false),
  debug_clear_breakpoints: policy(false, false, false),
  debug_list_breakpoints: policy(false, true, false),
  debug_stack: policy(false, true, false),
  debug_inspect: policy(false, true, false),
  debug_variables: policy(false, true, false),
  debug_evaluate: policy(false, false, false),
  artifact_create: policy(true, false, false),
  artifact_update: policy(true, false, false),
  artifact_get: policy(true, true, true),
  artifact_list: policy(true, true, true),
  artifact_open: policy(true, false, false),
  artifact_organize: policy(true, false, false),
  artifact_folder_manage: policy(true, false, false),
  artifact_tag_manage: policy(true, false, false),
  artifact_comments: policy(true, true, true),
  artifact_comment_reply: policy(true, false, false),
  artifact_comment_resolve: policy(true, false, false),
  artifact_responses: policy(true, true, true),
  whiteboard_create: policy(true, false, false),
  whiteboard_read: policy(true, true, true),
  whiteboard_edit: policy(true, false, false),
  whiteboard_snapshot: policy(true, true, true),
} as const satisfies Record<string, AppToolPolicy>

export type AppToolName = keyof typeof APP_TOOL_POLICY

const KNOWN_ANNOTATION_TYPES = {
  title: 'string',
  readOnlyHint: 'boolean',
  destructiveHint: 'boolean',
  idempotentHint: 'boolean',
  openWorldHint: 'boolean',
} as const

function validKnownAnnotations(annotations: Record<string, unknown>): boolean {
  return Object.entries(KNOWN_ANNOTATION_TYPES).every(
    ([name, expected]) => !(name in annotations) || typeof annotations[name] === expected
  )
}

export function externalMcpToolAllowed(mode: ChatBehavior, annotations: unknown): boolean {
  if (capabilityBehaviorFor(mode) === 'agent') return true
  return externalMcpToolReadOnly(annotations)
}

export function externalMcpToolReadOnly(annotations: unknown): boolean {
  if (typeof annotations !== 'object' || annotations === null || Array.isArray(annotations)) return false
  const value = annotations as Record<string, unknown>
  return validKnownAnnotations(value) && value.readOnlyHint === true && value.destructiveHint !== true
}

/** True only for host tools whose read-only contract is known to Maestrly. */
export function isHostToolReadOnly(name: string, metadata?: unknown): boolean {
  const appPolicy = APP_TOOL_POLICY[name as AppToolName]
  if (appPolicy) return appPolicy.readOnly
  if (typeof metadata !== 'object' || metadata === null || Array.isArray(metadata)) return false
  const value = metadata as Record<string, unknown>
  return value.readOnly === true && value.destructive !== true
}

/** Built-in host tools that may overlap when no explicit tool metadata says otherwise. */
export const PARALLEL_SAFE_HOST_TOOL_NAMES: ReadonlySet<string> = new Set([
  'glob',
  'grep',
  'read',
  'read_media',
  'use_skill',
  'web_search',
  'webfetch',
])

/** Explicit `metadata.parallelSafe` wins; otherwise only the built-in read tools may overlap. */
export function isHostToolParallelSafe(name: string, metadata?: unknown): boolean {
  if (typeof metadata === 'object' && metadata !== null && !Array.isArray(metadata)) {
    const parallelSafe = (metadata as Record<string, unknown>).parallelSafe
    if (parallelSafe === true) return true
    if (parallelSafe === false) return false
  }
  return PARALLEL_SAFE_HOST_TOOL_NAMES.has(name)
}

export function appToolAllowed(mode: ChatBehavior, name: string): boolean {
  if (name === 'review_plan') return false
  if (capabilityBehaviorFor(mode) === 'agent') return true
  const entry = APP_TOOL_POLICY[name as AppToolName]
  // Plan/Ask retain their product allowlist, including safe recording/navigation side effects.
  return entry?.allowedInPlanAsk === true
}

export function appToolMetadata(name: string): Pick<AppToolPolicy, 'readOnly' | 'parallelSafe'> | undefined {
  const entry = APP_TOOL_POLICY[name as AppToolName]
  return entry == null ? undefined : { readOnly: entry.readOnly, parallelSafe: entry.parallelSafe }
}

export const EXTERNAL_MCP_RESTRICTED_METADATA = { readOnly: true, parallelSafe: false } as const

/**
 * A tool whose schema a runtime with tool search sends only when the model looks it up. The typed wrappers of external
 * MCP servers carry it, and so do most app tools (see appToolDeferrable): one server can declare hundreds of tools, and a
 * 500-tool catalog loaded in full costs ~300k tokens on every request.
 */
export const DEFERRED_LOADING_METADATA = { deferLoading: true } as const

export function isDeferredLoadingTool(metadata?: unknown): boolean {
  return (
    typeof metadata === 'object' &&
    metadata !== null &&
    !Array.isArray(metadata) &&
    (metadata as Record<string, unknown>).deferLoading === true
  )
}

/** Marks the typed wrapper of one external MCP tool, which a runtime without tool search must not receive. */
export const EXTERNAL_MCP_WRAPPER_METADATA = { externalMcp: true } as const

export function isExternalMcpWrapper(metadata?: unknown): boolean {
  return (
    typeof metadata === 'object' &&
    metadata !== null &&
    !Array.isArray(metadata) &&
    (metadata as Record<string, unknown>).externalMcp === true
  )
}

/**
 * The tools of a set without the typed wrappers of external MCP tools. A runtime that cannot keep a deferred tool out
 * of its requests gets `mcp_search`, `mcp_call` and `mcp_read` instead: a server of hundreds of tools would otherwise
 * send every schema with every request.
 */
export function withoutExternalMcpWrappers<T extends Record<string, unknown>>(tools: T): T {
  return Object.fromEntries(
    Object.entries(tools).filter(
      ([, entry]) => !isExternalMcpWrapper((entry as { metadata?: unknown } | undefined)?.metadata)
    )
  ) as T
}

/**
 * App tools the model keeps loaded: the ones the prompt asks it to use unprompted (saving and recalling a memory,
 * searching what was compacted, reading the plan after a compaction, and in bot mode managing the bot's own skills so
 * it uses them instead of writing into shared environment skill folders) and the interface preview, which is tiny and
 * which the prompt teaches. A lookup step would discourage them. Every other app tool (terminal, browser, notes,
 * debug, artifacts, the rest of memory, and the other bot-only ones) is looked up when needed.
 */
const LOADED_APP_TOOL_NAMES: ReadonlySet<string> = new Set([
  'memory_search',
  'memory_read',
  'memory_upsert',
  'history_search',
  'history_read',
  'plan_read',
  'preview_interface',
  'skill_list',
  'skill_view',
  'skill_create',
  'skill_patch',
  'skill_write_file',
])

export function appToolDeferrable(name: string): boolean {
  return !LOADED_APP_TOOL_NAMES.has(name)
}

/** The tools of a set that a runtime with tool search keeps out of its requests until the model looks them up. */
export function deferredLoadingToolNames(tools: Record<string, unknown>): Set<string> {
  return new Set(
    Object.entries(tools)
      .filter(([, entry]) => isDeferredLoadingTool((entry as { metadata?: unknown } | undefined)?.metadata))
      .map(([name]) => name)
  )
}

/**
 * Built-in, parent-only tools that start persistent conversations, and create or clone the projects they work in.
 * They mutate (projects, worktrees, conversations, turns), so they never enter Plan, subagents or Maestro workers.
 * Maestro parent receives them to dispatch worker conversations from its Agent Pool; Ask receives this narrow handoff
 * capability only for an explicit human dispatch request.
 * Runners add them only for a turn admitted from text the person typed or an eligible host turn (see
 * conversation-dispatch-authorization).
 */
export const CONVERSATION_DISPATCH_TOOL_NAMES = [
  'list_conversation_models',
  'list_conversation_workspaces',
  'start_conversations',
  'find_github_repositories',
  'create_workspace',
] as const

export function conversationDispatchToolsAllowed(mode: ChatBehavior): boolean {
  return mode === 'ask' || mode === 'maestro' || capabilityBehaviorFor(mode) === 'agent'
}

/**
 * Built-in, parent-only tools for reading and messaging other existing conversations. Sending starts turns elsewhere,
 * so like the dispatch tools they stay out of Plan, subagents and workers. Runners add them for a turn the person
 * typed or one started by another conversation (see conversation-link-authorization).
 */
export const CONVERSATION_LINK_TOOL_NAMES = [
  'list_conversations',
  'read_conversation',
  'wait_conversation',
  'send_to_conversation',
  'report_to_source',
] as const

/**
 * Built-in, parent-only tools only the Maestrly assistant conversation gets: the overview across hosts and bots, and
 * the actions on them. Runners add them in that conversation, for a turn the person typed (see tools/assistant).
 */
export const ASSISTANT_TOOL_NAMES = ['maestrly_overview', 'bot_read', 'bot_send', 'respond_pending'] as const

/** Built-in, parent-only tools for proposing local routines in chat and reporting routine runs. */
export const ROUTINE_PROPOSE_TOOL_NAME = 'routine_propose' as const
export const ROUTINE_RUN_REPORT_TOOL_NAME = 'routine_run_report' as const
export const ROUTINE_TOOL_NAMES = [ROUTINE_PROPOSE_TOOL_NAME, ROUTINE_RUN_REPORT_TOOL_NAME] as const

/** Built-in, parent-only tools for Maestro: swarm task phases, worker plan decisions, decisions and messages for the person. */
export const MAESTRO_SWARM_TOOL_NAMES = [
  'swarm_update',
  'decide_worker_plan',
  'person_decision',
  'tell_person',
] as const

/** Every tool that starts, reads or messages other conversations (or manages routines/swarms); children never receive them. */
export const PARENT_ONLY_CONVERSATION_TOOL_NAMES = [
  ...CONVERSATION_DISPATCH_TOOL_NAMES,
  ...CONVERSATION_LINK_TOOL_NAMES,
  ...ASSISTANT_TOOL_NAMES,
  ...ROUTINE_TOOL_NAMES,
  ...MAESTRO_SWARM_TOOL_NAMES,
] as const

export const conversationLinkToolsAllowed = conversationDispatchToolsAllowed
