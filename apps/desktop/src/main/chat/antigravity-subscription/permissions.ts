import type { AcpPermissionOption, AcpPermissionOutcome, AcpPermissionRequest } from '../acp/protocol'

/** Name of the loopback MCP server that hosts Maestrly's tools for Antigravity sessions. */
export const ANTIGRAVITY_HOST_MCP_SERVER_NAME = 'maestrly'

const DEFAULT_API_PREFIX = 'default_api:'
const CALL_MCP_TOOL_NAME = 'call_mcp_tool'
const HOST_MCP_TOOL_PREFIX = `mcp_${ANTIGRAVITY_HOST_MCP_SERVER_NAME}_`
const HOST_MCP_TITLE_PATTERN = new RegExp(`^Run\\s+(?:default_api:)?${HOST_MCP_TOOL_PREFIX}([A-Za-z0-9_.-]+)`)

function stripDefaultApiPrefix(name: string): string {
  return name.startsWith(DEFAULT_API_PREFIX) ? name.slice(DEFAULT_API_PREFIX.length) : name
}

function readCallMcpInput(input: unknown): Record<string, unknown> | null {
  let value = input
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value)
    } catch {
      return null
    }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  return value as Record<string, unknown>
}

/**
 * Identifies tool calls routed to Maestrly's own loopback MCP server. Antigravity CLI 1.5.x omits `_meta.mcp.server`
 * and sends eager calls as `mcp_maestrly_<tool>` (optionally prefixed with `default_api:`), or lazy calls through
 * `call_mcp_tool` with `ServerName: "maestrly"`. Earlier servers set `_meta.mcp.server`.
 */
export function isMaestrlyHostMcpTool(
  toolCall:
    | {
        name?: unknown
        title?: unknown
        args?: unknown
        rawInput?: unknown
        _meta?: { mcp?: { server?: unknown } }
      }
    | null
    | undefined
): boolean {
  if (!toolCall) return false
  if (typeof toolCall._meta?.mcp?.server === 'string') {
    return toolCall._meta.mcp.server === ANTIGRAVITY_HOST_MCP_SERVER_NAME
  }
  const rawName = typeof toolCall.name === 'string' ? toolCall.name.trim() : ''
  if (rawName) {
    const name = stripDefaultApiPrefix(rawName)
    if (name.startsWith(HOST_MCP_TOOL_PREFIX)) return true
    if (name === CALL_MCP_TOOL_NAME) {
      const input = toolCall.rawInput !== undefined ? toolCall.rawInput : toolCall.args
      const call = readCallMcpInput(input)
      return (call?.ServerName ?? call?.serverName ?? call?.server_name) === ANTIGRAVITY_HOST_MCP_SERVER_NAME
    }
    return false
  }
  return typeof toolCall.title === 'string' && HOST_MCP_TITLE_PATTERN.test(toolCall.title)
}

/** Resolve a recognized host call from the eager, lazy, or older metadata form. */
function hostToolName(call: AcpPermissionRequest['toolCall']): string | undefined {
  const name = typeof call.name === 'string' ? stripDefaultApiPrefix(call.name.trim()) : ''
  if (name.startsWith(HOST_MCP_TOOL_PREFIX)) return name.slice(HOST_MCP_TOOL_PREFIX.length)
  if (name === CALL_MCP_TOOL_NAME) {
    const input = readCallMcpInput(call.rawInput ?? call.args)
    const target = input?.ToolName ?? input?.toolName ?? input?.tool_name
    return typeof target === 'string' ? target : undefined
  }
  if (typeof call._meta?.mcp?.tool === 'string') return call._meta.mcp.tool
  return typeof call.title === 'string' ? HOST_MCP_TITLE_PATTERN.exec(call.title)?.[1] : undefined
}

const CANCELLED: AcpPermissionOutcome = { outcome: { outcome: 'cancelled' } }

function select(options: readonly AcpPermissionOption[], kinds: readonly AcpPermissionOption['kind'][]) {
  for (const kind of kinds) {
    const option = options.find((candidate) => candidate?.kind === kind)
    if (option) return { outcome: { outcome: 'selected' as const, optionId: option.optionId } }
  }
  return CANCELLED
}

/**
 * Answers `session/request_permission`. Only calls to Maestrly's own MCP server run, and only once: the real
 * permission decision happens inside each Maestrly tool through the permission broker. Native Antigravity tools
 * (resource reads, file viewers, shells, manage_task) are always rejected, and `allow_always` is never granted.
 */
export function decideAntigravityPermission(
  request: unknown,
  enabled?: (name: string) => boolean
): AcpPermissionOutcome {
  const value = request as Partial<AcpPermissionRequest> | null | undefined
  const options = Array.isArray(value?.options) ? value.options : []
  if (!value?.toolCall || options.length === 0) return CANCELLED
  if (isMaestrlyHostMcpTool(value.toolCall)) {
    const name = hostToolName(value.toolCall)
    if (!enabled || (name && enabled(name))) return select(options, ['allow_once'])
  }
  return select(options, ['reject_once', 'reject_always'])
}

/** The only built-in tool an image session enables; the server titles its approval "Run generate_image?". */
export const ANTIGRAVITY_IMAGE_TOOL = 'generate_image'
const IMAGE_TOOL_TITLE = /\bgenerate[_ ]image\b/i
/** The only built-in tool a web search session enables; the server titles its approval "Run search_web?". */
export const ANTIGRAVITY_SEARCH_TOOL = 'search_web'
const SEARCH_TOOL_TITLE = /\bsearch[_ ]web\b/i

/**
 * Permission policy of a session that enables one built-in tool: the first call whose name or approval title matches
 * runs once. Everything else, including a second call, falls back to {@link decideAntigravityPermission}, which
 * rejects built-in tools.
 */
function createSingleBuiltinPermissionPolicy(
  toolName: string,
  title: RegExp
): (request: unknown) => AcpPermissionOutcome {
  let granted = false
  return (request) => {
    const value = request as Partial<AcpPermissionRequest> | null | undefined
    const toolCall = value?.toolCall
    const options = Array.isArray(value?.options) ? value.options : []
    const rawName = typeof toolCall?.name === 'string' ? toolCall.name.trim() : ''
    const matchesTool = rawName ? stripDefaultApiPrefix(rawName) === toolName : title.test(toolCall?.title ?? '')
    if (granted || !toolCall || toolCall._meta?.mcp || isMaestrlyHostMcpTool(toolCall) || !matchesTool) {
      return decideAntigravityPermission(request)
    }
    const outcome = select(options, ['allow_once'])
    if (outcome.outcome.outcome === 'selected') granted = true
    return outcome
  }
}

/** Permission policy of one image session: one built-in `generate_image` call. */
export function createAntigravityImagePermissionPolicy(): (request: unknown) => AcpPermissionOutcome {
  return createSingleBuiltinPermissionPolicy(ANTIGRAVITY_IMAGE_TOOL, IMAGE_TOOL_TITLE)
}

/** Permission policy of one web search session: one built-in `search_web` call. */
export function createAntigravitySearchPermissionPolicy(): (request: unknown) => AcpPermissionOutcome {
  return createSingleBuiltinPermissionPolicy(ANTIGRAVITY_SEARCH_TOOL, SEARCH_TOOL_TITLE)
}
