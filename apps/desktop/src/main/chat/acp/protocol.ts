/**
 * The subset of the Agent Client Protocol (https://agentclientprotocol.com, protocol version 1) that Maestrly
 * speaks. Field names follow the wire format exactly; unknown fields sent by an agent are tolerated.
 */

export const ACP_PROTOCOL_VERSION = 1
/** JSON-RPC error code agents return when a request needs `authenticate` first. */
export const ACP_AUTH_REQUIRED_CODE = -32000
/** JSON-RPC error code for an unknown session id (for example on `session/resume`). */
export const ACP_RESOURCE_NOT_FOUND_CODE = -32002
/** JSON-RPC error code for invalid parameters (such as unsupported or oversized media blocks). */
export const ACP_INVALID_PARAMS_CODE = -32602

export interface AcpPromptCapabilities {
  image?: boolean
  audio?: boolean
  embeddedContext?: boolean
}

export type AcpContentBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; mimeType: string; data: string }
  | { type: 'audio'; mimeType: string; data: string }
  | {
      type: 'resource'
      resource: { uri: string; mimeType?: string; blob?: string; text?: string }
    }

export interface AcpMcpServerHttp {
  type: 'http'
  name: string
  url: string
  headers: { name: string; value: string }[]
  _meta?: Record<string, unknown>
}

export interface AcpConfigSelectOption {
  value: string
  name: string
  description?: string
}

export interface AcpConfigOption {
  id: string
  name?: string
  category?: string
  type: 'select' | 'boolean'
  currentValue: string | boolean
  options?: AcpConfigSelectOption[]
}

export interface AcpInitializeResult {
  protocolVersion: number
  agentCapabilities?: {
    promptCapabilities?: AcpPromptCapabilities
    [key: string]: unknown
  }
  authMethods?: { id: string; name: string; description?: string }[]
  agentInfo?: { name: string; title?: string; version: string }
}

export interface AcpModelInfo {
  modelId: string
  name: string
  description?: string | null
}

export interface AcpSessionSetupResult {
  sessionId?: string
  configOptions?: AcpConfigOption[]
  /** Superseded by `configOptions`, but still lists every concrete model id where `model` lists only families. */
  models?: { availableModels?: AcpModelInfo[]; currentModelId?: string }
  _meta?: Record<string, unknown>
}

export type AcpStopReason = 'end_turn' | 'max_tokens' | 'max_turn_requests' | 'refusal' | 'cancelled'

export interface AcpPromptUsage {
  inputTokens?: number
  outputTokens?: number
  cachedReadTokens?: number
  cachedWriteTokens?: number
  thoughtTokens?: number
  totalTokens?: number
}

export interface AcpPromptResult {
  stopReason: AcpStopReason
  usage?: AcpPromptUsage
}

export interface AcpToolCallMeta {
  mcp?: { server?: string; tool?: string }
  is_mcp_tool_call?: boolean
}

export type AcpMessageChunkUpdate = {
  sessionUpdate: 'agent_message_chunk' | 'agent_thought_chunk'
  content: AcpContentBlock | { type: string }
}

export type AcpToolCallUpdate = {
  sessionUpdate: 'tool_call' | 'tool_call_update'
  toolCallId: string
  name?: string
  title?: string
  status?: string
  args?: unknown
  rawInput?: unknown
  _meta?: AcpToolCallMeta
}

/**
 * Context-window occupancy after the latest model call (`used` tokens of a `size`-token window). Antigravity sends it
 * from server 1.3.0 on; older servers send no usage at all.
 */
export type AcpUsageUpdate = {
  sessionUpdate: 'usage_update'
  used: number
  size: number
}

export type AcpSessionUpdate =
  | AcpMessageChunkUpdate
  | AcpToolCallUpdate
  | AcpUsageUpdate
  | { sessionUpdate: string; [key: string]: unknown }

export interface AcpSessionNotification {
  sessionId: string
  update: AcpSessionUpdate
}

export interface AcpPermissionOption {
  optionId: string
  name: string
  kind: 'allow_once' | 'allow_always' | 'reject_once' | 'reject_always'
}

export interface AcpPermissionRequest {
  sessionId: string
  toolCall: {
    toolCallId: string
    name?: string
    title?: string
    kind?: string
    args?: unknown
    rawInput?: unknown
    _meta?: AcpToolCallMeta
  }
  options: AcpPermissionOption[]
}

export type AcpPermissionOutcome = {
  outcome: { outcome: 'selected'; optionId: string } | { outcome: 'cancelled' }
}

export function isAcpMessageChunk(update: AcpSessionUpdate): update is AcpMessageChunkUpdate {
  return update.sessionUpdate === 'agent_message_chunk' || update.sessionUpdate === 'agent_thought_chunk'
}

export function isAcpToolCallUpdate(update: AcpSessionUpdate): update is AcpToolCallUpdate {
  return update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update'
}
