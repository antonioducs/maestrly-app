export const CURSOR_TOOL_BRIDGE_SIGNATURE_VERSION = 3

export function hashCursorToolSignature(toolNames: readonly string[], deferred: readonly string[] = []): string {
  return createHash('sha256')
    .update(
      JSON.stringify({
        version: CURSOR_TOOL_BRIDGE_SIGNATURE_VERSION,
        tools: [...toolNames].sort(),
        ...(deferred.length ? { deferred: [...deferred].sort() } : {}),
      })
    )
    .digest('hex')
}
import { createHash } from 'node:crypto'
import { asSchema } from '@ai-sdk/provider-utils'
import type { SDKCustomTool, SDKCustomToolResult, SDKJsonValue } from '@cursor/sdk'
import type { Tool, ToolSet } from 'ai'
import type { ChatStreamEvent, ToolOutput, ToolState } from '../../../shared/chat'
import { unwrapCursorMcpToolCall } from '../../../shared/cursor-mcp-tool'
import { APP_TOOL_SCHEMAS, appSchemaRequest, appToolIndex } from '../app-tool-loading'
import { isDeferredLoadingTool } from '../tool-policy'
import type { PermissionBroker } from '../permission'
import type { QuestionBroker } from '../question-broker'
import type { GeneratedImageEmission, ToolContext } from '../tools/util'
import {
  modelOutputToChatToolOutput,
  stripToolOutputMetadata,
  toolOutputIsError,
  toolOutputToCursorResult,
} from '../tool-output'

const CURSOR_CUSTOM_TOOL_PREFIX_PATTERNS = [
  /^mcp__custom-user-tools__/i,
  /^custom-user-tools__/i,
  /^custom-user-tools_/i,
  /^custom-user-tools\./i,
  /^mcp__custom_user_tools__/i,
  /^custom_user_tools__/i,
  /^custom_user_tools_/i,
  /^custom_user_tools\./i,
  /^mcp__/i,
]

export function cursorNameFromSdk(name: string, knownNames: ReadonlySet<string>): string {
  if (knownNames.has(name)) return name

  let candidate = name
  for (let pass = 0; pass < CURSOR_CUSTOM_TOOL_PREFIX_PATTERNS.length + 1; pass += 1) {
    let changed = false
    for (const pattern of CURSOR_CUSTOM_TOOL_PREFIX_PATTERNS) {
      const stripped = candidate.replace(pattern, '')
      if (stripped === candidate) continue
      changed = true
      candidate = stripped
      if (knownNames.has(candidate)) return candidate
      break
    }
    if (!changed) break
  }

  if (/^mcp__/i.test(name)) {
    const lower = name.toLowerCase()
    const matches = [...knownNames].filter((known) => {
      const suffix = known.toLowerCase()
      return lower.endsWith(`__${suffix}`) || lower.endsWith(`_${suffix}`) || lower.endsWith(`.${suffix}`)
    })
    if (matches.length === 1) return matches[0]
  }
  return name
}

export function normalizeCursorToolEvent(
  event: ChatStreamEvent,
  nameFromSdk: (name: string) => string,
  taskTerminalStates?: ReadonlyMap<string, ToolState>,
  deferred?: ReadonlySet<string>
): ChatStreamEvent {
  if (event.kind === 'tool-input-start') {
    const normalized = nameFromSdk(unwrapCursorMcpToolCall(event.toolName, undefined).toolName)
    return normalized === event.toolName ? event : { ...event, toolName: normalized }
  }
  if (event.kind === 'tool-call') {
    const unwrapped = unwrapCursorMcpToolCall(event.toolName, event.input)
    const normalized = nameFromSdk(unwrapped.toolName)
    if (normalized === 'call_tool' && deferred) {
      const input = unwrapped.input as { name?: unknown; arguments?: unknown } | null
      if (typeof input?.name === 'string' && deferred.has(input.name)) {
        return { ...event, toolName: input.name, input: input.arguments }
      }
    }
    if (normalized === event.toolName && unwrapped.input === event.input) return event
    return { ...event, toolName: normalized, input: unwrapped.input }
  }
  if (event.kind === 'tool-state') {
    const authoritative = taskTerminalStates?.get(event.toolCallId)
    if (authoritative) return { ...event, state: authoritative }
  }
  return event
}

export interface CursorToolBridge {
  customTools: Record<string, SDKCustomTool>

  toolSignature: string
  toolNames: string[]
  deferred: ReadonlySet<string>
  nameFromSdk: (name: string) => string

  takeToolOutput: (toolCallId: string) => ToolOutput | undefined
}

export type CursorToolBridgeContextFactory = (toolCallId: string, signal: AbortSignal) => ToolContext

export interface BuildCursorToolBridgeArgs {
  tools: ToolSet

  signal: AbortSignal
}

function toSdkResult(value: unknown): SDKCustomToolResult {
  if (value == null) return { content: [{ type: 'text', text: '(no output)' }] }
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return { content: [{ type: 'text', text: String(value) }] }
  }
  if (typeof value === 'object' && !Array.isArray(value)) {
    const candidate = value as { content?: unknown; isError?: unknown; structuredContent?: unknown }
    if (candidate.content !== undefined && !('type' in (value as Record<string, unknown>))) {
      return value as SDKCustomToolResult
    }
    if ('text' in (value as Record<string, unknown>) || 'images' in (value as Record<string, unknown>)) {
      return toolOutputToCursorResult(value) as SDKCustomToolResult
    }
    if (
      candidate.content !== undefined ||
      candidate.isError !== undefined ||
      candidate.structuredContent !== undefined ||
      'type' in (value as Record<string, unknown>)
    ) {
      return toolOutputToCursorResult(value) as SDKCustomToolResult
    }
  }
  try {
    return { content: [{ type: 'text', text: JSON.stringify(value) }] }
  } catch {
    return { content: [{ type: 'text', text: String(value) }] }
  }
}

function snakeToCamelCase(key: string): string {
  return key.replace(/_+([a-zA-Z0-9])/g, (_match, char: string) => char.toUpperCase())
}

/**
 * Cursor models sometimes call a host tool with the snake_case names of Cursor's own native tools
 * (`old_string`) instead of the camelCase names of the published schema (`oldString`). Renames such top-level keys
 * when the schema declares the camelCase one, never overwriting an argument that already arrived under that name.
 * Anything else, including keys the schema does not know, is left for validation to judge.
 */
function normalizeSnakeCaseArguments(
  args: Record<string, SDKJsonValue>,
  jsonSchema: Record<string, SDKJsonValue>
): Record<string, SDKJsonValue> {
  const properties = jsonSchema.properties
  if (!properties || typeof properties !== 'object' || Array.isArray(properties)) return args
  const normalized: Record<string, SDKJsonValue> = { ...args }
  let renamed = false
  for (const [key, value] of Object.entries(args)) {
    if (!key.includes('_') || Object.hasOwn(properties, key)) continue
    const camel = snakeToCamelCase(key)
    if (camel === key || !Object.hasOwn(properties, camel) || Object.hasOwn(normalized, camel)) continue
    delete normalized[key]
    normalized[camel] = value
    renamed = true
  }
  return renamed ? normalized : args
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError'
}

function cursorToolErrorText(error: unknown): string {
  const message =
    error instanceof Error
      ? error.message
      : typeof error === 'string'
        ? error
        : typeof (error as { message?: unknown } | null)?.message === 'string'
          ? (error as { message: string }).message
          : ''
  return message.trim() || 'Tool failed'
}

function applyCursorErrorStatus(result: SDKCustomToolResult, isError: boolean): SDKCustomToolResult {
  if (!result || typeof result !== 'object' || Array.isArray(result)) {
    return isError ? { content: [{ type: 'text', text: String(result ?? '(no output)') }], isError: true } : result
  }
  const { isError: _projectedError, ...content } = result as Extract<SDKCustomToolResult, object> & {
    isError?: boolean
  }
  return isError ? { ...content, isError: true } : content
}

export async function buildCursorToolBridge(args: BuildCursorToolBridgeArgs): Promise<CursorToolBridge> {
  const { tools, signal } = args
  const customTools: Record<string, SDKCustomTool> = {}
  const toolNames: string[] = []
  const deferred = new Map<string, SDKCustomTool>()
  const canonicalOutputs = new Map<string, ToolOutput>()

  // The SDK reports a refused call as completed. Retain the error for the mapper to close the card.
  function refuse(toolCallId: string | undefined, text: string): SDKCustomToolResult {
    if (toolCallId) canonicalOutputs.set(toolCallId, { text, isError: true })
    return { content: [{ type: 'text', text }], isError: true }
  }

  for (const [name, definition] of Object.entries(tools)) {
    const aiTool = definition as Tool
    const execute = aiTool?.execute
    if (!aiTool || typeof execute !== 'function') continue

    const description = typeof aiTool.description === 'string' ? aiTool.description : ''
    const schema = asSchema(aiTool.inputSchema)
    const jsonSchema = (await schema.jsonSchema) as Record<string, SDKJsonValue>
    toolNames.push(name)

    const callback: SDKCustomTool = {
      description,
      inputSchema: jsonSchema,
      execute: async (rawArgs, context) => {
        signal.throwIfAborted()
        const toolCallId = context?.toolCallId ?? `cursor_${name}`
        const args = normalizeSnakeCaseArguments(rawArgs, jsonSchema)

        let parsed: Record<string, SDKJsonValue> = args
        if (schema.validate) {
          const validation = await schema.validate(args)
          if (!validation.success) {
            const message = validation.error instanceof Error ? validation.error.message : String(validation.error)
            return refuse(toolCallId, `Invalid arguments for "${name}": ${message}`)
          }
          parsed = validation.value as Record<string, SDKJsonValue>
        }
        signal.throwIfAborted()
        let result: unknown
        try {
          result = await execute(
            parsed as never,
            {
              toolCallId,
              abortSignal: signal,
            } as never
          )
        } catch (error) {
          // A cancelled run is no failure of the tool: let it propagate exactly as before.
          if (signal.aborted || isAbortError(error)) throw error
          // The SDK closes a throwing tool as completed and swaps the message for a generic "Tool execution error",
          // so the mapper needs the original to close the card as failed. The error is rethrown so the model keeps
          // receiving what it received before this record existed.
          canonicalOutputs.set(toolCallId, { text: cursorToolErrorText(error), isError: true })
          throw error
        }
        const canonical = modelOutputToChatToolOutput(result)
        canonicalOutputs.set(toolCallId, canonical)
        const modelOutput = aiTool.toModelOutput
          ? await (aiTool.toModelOutput as (options: Record<string, unknown>) => unknown)({
              toolCallId,
              input: parsed,
              output: result,
            })
          : result

        return applyCursorErrorStatus(toSdkResult(stripToolOutputMetadata(modelOutput)), toolOutputIsError(canonical))
      },
    }
    if (isDeferredLoadingTool(aiTool.metadata)) deferred.set(name, callback)
    else customTools[name] = callback
  }

  // Cursor fixes custom-user-tools for the entire send. Keep the actual callbacks private and
  // forward only to ones whose schemas were requested on this run, including on resumed agents.
  if (deferred.size) {
    const loaded = new Set<string>()
    customTools[APP_TOOL_SCHEMAS] = {
      description:
        'Read app tool schemas by exact name before using call_tool. Load again each turn.\n' +
        appToolIndex(tools, deferred.keys()),
      inputSchema: (await asSchema(appSchemaRequest).jsonSchema) as Record<string, SDKJsonValue>,
      execute: (input, context) => {
        signal.throwIfAborted()
        const parsed = appSchemaRequest.safeParse(input)
        if (!parsed.success || parsed.data.names.some((name) => !deferred.has(name))) {
          return refuse(context.toolCallId, 'Request 1 to 25 exact names from the app tool index.')
        }
        const names = [...new Set(parsed.data.names)]
        const schemas = names.map((name) => {
          const { description, inputSchema } = deferred.get(name)!
          return { name, description, inputSchema }
        })
        for (const name of names) loaded.add(name)
        return toSdkResult(schemas)
      },
    }
    customTools.call_tool = {
      description: 'Run an app tool loaded by get_tool_schemas this turn. Match its schema exactly.',
      inputSchema: {
        type: 'object',
        properties: { name: { type: 'string' }, arguments: { type: 'object', additionalProperties: true } },
        required: ['name', 'arguments'],
        additionalProperties: false,
      },
      execute: ({ name, arguments: input }, context) => {
        signal.throwIfAborted()
        const callback = typeof name === 'string' && loaded.has(name) && deferred.get(name)
        if (!callback) return refuse(context.toolCallId, 'Load the app tool with get_tool_schemas first.')
        if (!input || typeof input !== 'object' || Array.isArray(input)) {
          return refuse(context.toolCallId, 'Pass the tool arguments as an object.')
        }
        return callback.execute(input, context)
      },
    }
  }

  const toolSignature = hashCursorToolSignature(toolNames, [...deferred.keys()])
  const known = new Set(Object.keys(customTools))
  return {
    customTools,
    toolSignature,
    toolNames: [...toolNames].sort(),
    deferred: new Set(deferred.keys()),
    nameFromSdk: (name) => cursorNameFromSdk(name, known),
    takeToolOutput: (toolCallId) => {
      const output = canonicalOutputs.get(toolCallId)
      canonicalOutputs.delete(toolCallId)
      return output
    },
  }
}

export function cursorToolSignatureFromBridge(bridge: CursorToolBridge): string {
  return bridge.toolSignature
}

export type { PermissionBroker, QuestionBroker, ToolContext, GeneratedImageEmission }
