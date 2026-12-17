/**
 * Loopback MCP server that hosts Maestrly's tools for Antigravity ACP sessions.
 *
 * Each registered toolset (one per ACP session) gets its own URL key and bearer token, so a session can only list
 * and call its own tools. The server binds 127.0.0.1, rejects non-loopback `Host` headers (DNS rebinding), bounds
 * the body, and answers stateless JSON (no SSE stream or MCP session).
 *
 * The server, not the ACP stream, is the source of tool events: it knows the exact input it validated and the
 * canonical output it produced. Execution belongs to the Maestrly turn set with `setActiveTurn`; the HTTP request
 * never cancels a tool.
 */
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import http from 'node:http'
import { fileURLToPath } from 'node:url'
import { asSchema } from '@ai-sdk/provider-utils'
import type { Tool, ToolSet } from 'ai'
import { toolOutputImages, toolOutputMedia, type ToolOutput } from '../../../shared/chat'
import { listenOnFreePort } from '../../net-port'
import type { AcpMcpServerHttp } from '../acp/protocol'
import {
  type DescribeToolImage,
  type DescribeToolMedia,
  describeToolOutputImages,
  describeToolOutputMedia,
  modelOutputToChatToolOutput,
  resolveEphemeralToolImage,
  resolveEphemeralToolMedia,
  stripToolOutputMetadata,
  toolImageTextForModel,
  toolMediaTextForModel,
  toolOutputAsText,
  toolOutputIsError,
  toolOutputToMcpCallResult,
} from '../tool-output'
import { CONTINUE_OUTPUT, OutputPages, PAGEABLE_TOOLS, withSearchOffset } from './output-pages'
import { ANTIGRAVITY_HOST_MCP_SERVER_NAME } from './permissions'
import {
  ANTIGRAVITY_CALL_TOOL,
  ANTIGRAVITY_TOOL_SCHEMAS_TOOL,
  antigravityToolSchemasText,
  antigravityToolSignature,
  type HostToolSpec,
  hostToolSpecs,
  planAntigravityToolCatalog,
  resolveAntigravityToolName,
} from './tool-catalog'
import type { AntigravityToolImagePayload, AntigravityToolMediaPayload } from './turn-prompt'

/**
 * Maximum raw image bytes Antigravity CLI 1.5.20+ forwards inline in `ToolResult.Media`
 * (`McpToolConfig.MaxOutputBytes = 10240`). Larger MCP images are offloaded to unreadable disk paths unless
 * delivered via mid-turn ACP steering.
 */
export const ANTIGRAVITY_MCP_INLINE_IMAGE_MAX_BYTES = 10_240

/** CLI 1.5.32 kept about 9,790 bytes of a long result. Reserve room for JSON-RPC and MCP framing. */
export const ANTIGRAVITY_MCP_PAGE_MAX_BYTES = 9_000
const PAGE_TEXT_BYTES = ANTIGRAVITY_MCP_PAGE_MAX_BYTES - 128

// A progress message before the last media result is not a reply to it.
export function createMediaReplyTracker(readText: () => string) {
  let offset: number | undefined
  return {
    record(output: ToolOutput) {
      if (toolOutputMedia(output).length || toolOutputImages(output).length) offset = readText().length
    },
    missing() {
      return offset !== undefined && !readText().slice(offset).trim()
    },
  }
}

export interface AntigravityActiveTurn {
  tools: ToolSet
  signal: AbortSignal
  /** Whether the conversation model can inspect images directly (inline <= 10 KiB or via `deliverToolImages`). */
  supportsImages?: boolean
  /** Whether the ACP server advertises native audio support (`promptCapabilities.audio`). */
  supportsAudio?: boolean
  /** Whether the ACP server advertises native video resource support (`promptCapabilities.audio` + `embeddedContext`). */
  supportsVideo?: boolean
  /** Delivers oversized (> 10 KiB) tool images mid-turn via ACP steering before the MCP call returns. */
  deliverToolImages?: (payload: AntigravityToolImagePayload) => Promise<boolean>
  /** Delivers oversized (> 10 KiB) tool images/audio and any tool video mid-turn via ACP steering. */
  deliverToolMedia?: (payload: AntigravityToolMediaPayload) => Promise<boolean>
  /** Fallback image interpreter used only if `deliverToolImages` fails or is unavailable. */
  describeImage?: DescribeToolImage
  /** Fallback audio/video interpreter used when native steering fails or is unavailable. */
  describeMedia?: DescribeToolMedia
  onToolStart(event: { toolCallId: string; toolName: string; input: unknown }): void
  onToolResult(event: { toolCallId: string; toolName: string; output: ToolOutput; isError: boolean }): void
}

export interface AntigravityHostToolset {
  readonly key: string
  /** Every tool the host runs. */
  readonly specs: readonly HostToolSpec[]
  /** What `tools/list` declares to Antigravity. */
  readonly declared: readonly HostToolSpec[]
  /** Bytes of the declared tools as `tools/list` serves them. */
  readonly declaredBytes: number
  /** Tools that are not declared: `get_tool_schemas` serves their schemas and `call_tool` runs them. */
  readonly summarized: ReadonlySet<string>
  /** The `<maestrly_tools>` block of the session's system prompt. */
  readonly catalog: string
  readonly toolSignature: string
  readonly mcpServer: AcpMcpServerHttp
  setActiveTurn(turn: AntigravityActiveTurn | null): void
  wasInitialized(): boolean
  dispose(): void
}

interface ToolsetState {
  readonly token: Buffer
  readonly specs: readonly HostToolSpec[]
  readonly declared: readonly HostToolSpec[]
  readonly summarized: ReadonlySet<string>
  pages?: OutputPages
  activeTurn: AntigravityActiveTurn | null
  initialized: boolean
}

type McpContent = Array<Record<string, unknown>>
interface McpCallResult {
  content: McpContent
  isError?: boolean
  structuredContent?: unknown
}

const MAX_BODY_BYTES = 4 * 1024 * 1024
const DEFAULT_PROTOCOL_VERSION = '2025-06-18'
const IMAGE_OMITTED = '[image omitted: not visible to this model]'
const toolsets = new Map<string, ToolsetState>()
let listening: Promise<{ server: http.Server; port: number }> | null = null

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function isLoopbackHost(host: string | undefined): boolean {
  if (!host) return false
  const name = host.replace(/:\d+$/, '').replace(/^\[|\]$/g, '')
  return name === '127.0.0.1' || name === 'localhost' || name === '::1'
}

function authorized(state: ToolsetState, header: string | undefined): boolean {
  const expected = Buffer.concat([Buffer.from('Bearer '), state.token])
  const actual = Buffer.from(header ?? '')
  return actual.length === expected.length && timingSafeEqual(actual, expected)
}

function readBody(req: http.IncomingMessage): Promise<string | null> {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        resolve(null)
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

function errorResult(text: string): McpCallResult {
  return { content: [{ type: 'text', text }], isError: true }
}

/** Safety net for non-vision turns or failed steering fallback: strips raw image blocks from the MCP response. */
function withoutImages(result: McpCallResult): McpCallResult {
  const content = result.content.map((item) => (item.type === 'image' ? { type: 'text', text: IMAGE_OMITTED } : item))
  return { ...result, content: content.length ? content : [{ type: 'text', text: '(no output)' }] }
}

function steeredImageNote(toolName: string, toolCallId: string, count: number): string {
  return count === 1
    ? `[Full-resolution image from ${toolName} (${toolCallId}) is attached in the following message for direct visual inspection.]`
    : `[${count} full-resolution images from ${toolName} (${toolCallId}) are attached in order in the following message for direct visual inspection.]`
}

function steeredMediaNote(toolName: string, toolCallId: string, count: number): string {
  return count === 1
    ? `[Media item from ${toolName} (${toolCallId}) is attached in the following message for direct inspection.]`
    : `[${count} media items from ${toolName} (${toolCallId}) are attached in order in the following message for direct inspection.]`
}

async function finalizeToolCallResult(args: {
  turn: AntigravityActiveTurn
  toolCallId: string
  toolName: string
  canonical: ToolOutput
  modelOutput: unknown
  isError: boolean
}): Promise<McpCallResult> {
  const canonicalMedia = toolOutputMedia(args.canonical)
  const normalized = modelOutputToChatToolOutput(stripToolOutputMetadata(args.modelOutput))
  const baseResult = toolOutputToMcpCallResult(normalized, { isError: args.isError }) as McpCallResult
  const hasImageBlock = baseResult.content.some((item) => item.type === 'image')
  if (!hasImageBlock && canonicalMedia.length === 0) {
    return {
      ...baseResult,
      content: baseResult.content.length ? baseResult.content : [{ type: 'text', text: '(no output)' }],
    }
  }

  // Image-only fast path preserves existing MCP image steering behavior unchanged.
  if (canonicalMedia.length === 0) {
    if (args.turn.supportsImages !== true) {
      return withoutImages(baseResult)
    }

    const resolvedImages: Array<{ data: string; mimeType: string; name?: string; bytes: number }> = []
    for (const image of toolOutputImages(normalized)) {
      const resolved = resolveEphemeralToolImage(image)
      if (!resolved) continue
      resolvedImages.push({
        data: resolved.data,
        mimeType: resolved.mediaType,
        ...(image.name ? { name: image.name } : {}),
        bytes: Buffer.byteLength(resolved.data, 'base64'),
      })
    }
    if (resolvedImages.length === 0) {
      return withoutImages(baseResult)
    }
    if (resolvedImages.every((image) => image.bytes <= ANTIGRAVITY_MCP_INLINE_IMAGE_MAX_BYTES)) {
      return baseResult
    }

    const steer = args.turn.deliverToolMedia ?? args.turn.deliverToolImages
    const delivered =
      !args.turn.signal.aborted && steer
        ? await steer({
            toolCallId: args.toolCallId,
            toolName: args.toolName,
            images: resolvedImages.map(({ data, mimeType, name }) => ({
              data,
              mimeType,
              ...(name ? { name } : {}),
            })),
          }).catch(() => false)
        : false

    const nonImageContent = baseResult.content.filter((item) => item.type !== 'image')
    if (delivered) {
      return {
        ...baseResult,
        content: [
          ...nonImageContent,
          { type: 'text', text: steeredImageNote(args.toolName, args.toolCallId, resolvedImages.length) },
        ],
      }
    }

    if (!args.turn.signal.aborted && args.turn.describeImage) {
      const described = await describeToolOutputImages(normalized, args.turn.describeImage).catch(() => normalized)
      const fallbackBlocks = toolOutputImages(described).map((image) => ({
        type: 'text',
        text: image.description?.trim() ? toolImageTextForModel(image) : IMAGE_OMITTED,
      }))
      if (fallbackBlocks.length) {
        return {
          ...baseResult,
          content: [...nonImageContent, ...fallbackBlocks],
        }
      }
    }
    return withoutImages(baseResult)
  }

  // Audio/video (with optional images) path: rebuild clean text content from canonical so native media items are not
  // duplicated by toModelOutput's AI-SDK text fallback.
  const structured = typeof args.canonical === 'object' ? args.canonical.structuredContent : undefined
  const textContent: McpContent = []
  const canonicalText = toolOutputAsText(args.canonical)
  if (canonicalText) textContent.push({ type: 'text', text: canonicalText })

  const resolvedImages: Array<{ data: string; mimeType: string; name?: string; bytes: number }> = []
  if (args.turn.supportsImages === true) {
    for (const image of toolOutputImages(args.canonical)) {
      const resolved = resolveEphemeralToolImage(image)
      if (!resolved) continue
      resolvedImages.push({
        data: resolved.data,
        mimeType: resolved.mediaType,
        ...(image.name ? { name: image.name } : {}),
        bytes: Buffer.byteLength(resolved.data, 'base64'),
      })
    }
  } else {
    for (const image of toolOutputImages(args.canonical)) {
      textContent.push({ type: 'text', text: toolImageTextForModel(image) })
    }
  }

  const nativeAudios: Array<{ data: string; mimeType: string; name?: string; bytes: number }> = []
  const nativeVideos: Array<{ data: string; mimeType: string; name?: string; bytes: number }> = []
  const fallbackMedia: Array<(typeof canonicalMedia)[number]> = []
  for (const item of canonicalMedia) {
    if (item.kind === 'audio' && args.turn.supportsAudio === true) {
      const resolved = resolveEphemeralToolMedia(item)
      if (resolved) {
        nativeAudios.push({
          data: resolved.data,
          mimeType: resolved.mediaType,
          ...(item.name ? { name: item.name } : {}),
          bytes: resolved.byteSize,
        })
      } else {
        textContent.push({ type: 'text', text: `[audio output unavailable: ${item.name ?? item.id}]` })
      }
    } else if (item.kind === 'video' && args.turn.supportsVideo === true) {
      const resolved = resolveEphemeralToolMedia(item)
      if (resolved) {
        nativeVideos.push({
          data: resolved.data,
          mimeType: resolved.mediaType,
          ...(item.name ? { name: item.name } : {}),
          bytes: resolved.byteSize,
        })
      } else {
        textContent.push({ type: 'text', text: `[video output unavailable: ${item.name ?? item.id}]` })
      }
    } else {
      fallbackMedia.push(item)
    }
  }

  for (const item of fallbackMedia) {
    textContent.push({ type: 'text', text: toolMediaTextForModel(item) })
  }

  const finish = (content: McpContent): McpCallResult => ({
    content: content.length ? content : [{ type: 'text', text: '(no output)' }],
    ...(args.isError ? { isError: true } : {}),
    ...(structured !== undefined ? { structuredContent: structured } : {}),
  })

  const totalNative = resolvedImages.length + nativeAudios.length + nativeVideos.length
  if (totalNative === 0) return finish(textContent)

  const fitsInline =
    nativeVideos.length === 0 &&
    resolvedImages.every((image) => image.bytes <= ANTIGRAVITY_MCP_INLINE_IMAGE_MAX_BYTES) &&
    nativeAudios.every((audio) => audio.bytes <= ANTIGRAVITY_MCP_INLINE_IMAGE_MAX_BYTES)

  if (fitsInline) {
    return finish([
      ...textContent,
      ...resolvedImages.map((image) => ({ type: 'image', data: image.data, mimeType: image.mimeType })),
      ...nativeAudios.map((audio) => ({ type: 'audio', data: audio.data, mimeType: audio.mimeType })),
    ])
  }

  const delivered =
    !args.turn.signal.aborted && args.turn.deliverToolMedia
      ? await args.turn
          .deliverToolMedia({
            toolCallId: args.toolCallId,
            toolName: args.toolName,
            ...(resolvedImages.length
              ? {
                  images: resolvedImages.map(({ data, mimeType, name }) => ({
                    data,
                    mimeType,
                    ...(name ? { name } : {}),
                  })),
                }
              : {}),
            ...(nativeAudios.length
              ? {
                  audios: nativeAudios.map(({ data, mimeType, name }) => ({
                    data,
                    mimeType,
                    ...(name ? { name } : {}),
                  })),
                }
              : {}),
            ...(nativeVideos.length
              ? {
                  videos: nativeVideos.map(({ data, mimeType, name }) => ({
                    data,
                    mimeType,
                    ...(name ? { name } : {}),
                  })),
                }
              : {}),
          })
          .catch(() => false)
      : false

  if (delivered) {
    return finish([
      ...textContent,
      { type: 'text', text: steeredMediaNote(args.toolName, args.toolCallId, totalNative) },
    ])
  }

  // Steering failed or unavailable: try best-effort interpreter fallback for native items we could not deliver.
  let described = args.canonical
  if (!args.turn.signal.aborted && args.turn.describeImage && resolvedImages.length) {
    described = await describeToolOutputImages(described, args.turn.describeImage).catch(() => described)
  }
  if (!args.turn.signal.aborted && args.turn.describeMedia && (nativeAudios.length || nativeVideos.length)) {
    described = await describeToolOutputMedia(described, args.turn.describeMedia).catch(() => described)
  }
  const fallbackBlocks: McpContent = [
    ...toolOutputImages(described).map((image) => ({
      type: 'text',
      text: image.description?.trim() ? toolImageTextForModel(image) : IMAGE_OMITTED,
    })),
    ...toolOutputMedia(described)
      .filter((item) => !fallbackMedia.some((f) => f.id === item.id))
      .map((item) => {
        const label = item.name ? `${item.kind} "${item.name}"` : item.kind
        const description = item.description?.trim()
        const text = description
          ? `[Direct delivery of ${label} failed. Interpreter description follows.]\n${description}`
          : `[Direct delivery of ${label} failed. Continue with the available information and mention this limitation.]`
        return { type: 'text', text }
      }),
  ]
  return finish([...textContent, ...fallbackBlocks])
}

/** The arguments `call_tool` passes on; a model may send them as a JSON string. */
function dispatchedArguments(value: unknown): unknown {
  if (value === undefined || value === null) return {}
  if (typeof value !== 'string') return value
  try {
    const parsed: unknown = JSON.parse(value)
    return isRecord(parsed) ? parsed : value
  } catch {
    return value
  }
}

async function callTool(state: ToolsetState, params: Record<string, unknown>): Promise<McpCallResult> {
  const turn = state.activeTurn
  if (!turn || turn.signal.aborted) return errorResult('No active Maestrly turn for this session.')
  const pages = state.pages
  let name = typeof params.name === 'string' ? params.name : ''
  let args: unknown = params.arguments ?? {}
  // A tool that is not declared runs through `call_tool`, and from here on as itself: its own card, input and result.
  if (name === ANTIGRAVITY_CALL_TOOL && state.summarized.size) {
    const call = isRecord(args) ? args : {}
    const requested = typeof call.name === 'string' ? call.name.trim() : ''
    const target = requested ? resolveAntigravityToolName(state.specs, requested) : undefined
    if (!target || target.name === ANTIGRAVITY_CALL_TOOL) {
      return errorResult(
        `Maestrly tool "${requested || '(missing)'}" is not available in this session. Pass a name listed in <maestrly_tools>.`
      )
    }
    name = target.name
    args = dispatchedArguments(call.arguments)
  }
  // Served by the host itself: it reads the catalog's own specs and runs nothing, so it leaves no tool card.
  if (name === ANTIGRAVITY_TOOL_SCHEMAS_TOOL && state.summarized.size) {
    const enabled = state.specs.filter((spec) => Object.hasOwn(turn.tools, spec.name))
    const text = antigravityToolSchemasText(enabled, args)
    return { content: [{ type: 'text', text: pages ? pages.first(name, text) : text }] }
  }
  const pageable = pages && PAGEABLE_TOOLS.has(name)
  if (!state.specs.some((spec) => spec.name === name)) {
    return errorResult(`Maestrly tool "${name || '(missing)'}" is not available in this session.`)
  }
  // A declaration is not a grant. Resolve aliases first and refuse before emitting events or running hooks.
  const tool = turn.tools[name] as Tool
  const continuation = pages && name === CONTINUE_OUTPUT.name
  if (!continuation && (!Object.hasOwn(turn.tools, name) || typeof tool?.execute !== 'function')) {
    return errorResult(`Maestrly tool "${name}" is not available in this turn.`)
  }
  const toolCallId = `agy_${randomUUID()}`
  turn.onToolStart({ toolCallId, toolName: name, input: args })
  const fail = (message: string): McpCallResult => {
    const output = pageable ? pages.first(name, message) : message
    turn.onToolResult({ toolCallId, toolName: name, output, isError: true })
    return errorResult(output)
  }
  try {
    turn.signal.throwIfAborted()
    if (continuation) {
      const text = pages.next(isRecord(args) ? args.cursor : undefined)
      turn.onToolResult({ toolCallId, toolName: name, output: text, isError: false })
      return { content: [{ type: 'text', text }] }
    }
    const schema = asSchema(tool.inputSchema)
    let parsed: unknown = args
    if (schema.validate) {
      const validation = await schema.validate(args)
      if (!validation.success) {
        const detail = validation.error instanceof Error ? validation.error.message : String(validation.error)
        // The model never saw the schema of a summarized tool unless it asked for it.
        const schema = state.summarized.has(name)
          ? `\n\n${antigravityToolSchemasText(state.specs, { names: [name] })}`
          : ''
        return fail(`Invalid arguments for "${name}": ${detail}${schema}`)
      }
      parsed = validation.value
    }
    // These two offsets are advertised only by this host. Keep them visible to the loop guard and hooks
    // even though the shared validator strips unknown fields.
    if (pageable && (name === 'grep' || name === 'glob') && isRecord(args) && args.offset !== undefined) {
      if (!Number.isSafeInteger(args.offset) || Number(args.offset) < 1)
        return fail('Expected a positive integer offset.')
      parsed = { ...(parsed as object), offset: args.offset }
    }
    // The CLI reports offloads as file URLs. The normal read and external_directory gates still run.
    if (name === 'read' && isRecord(parsed) && typeof parsed.path === 'string' && parsed.path.startsWith('file://')) {
      const url = new URL(parsed.path)
      if (url.hostname || url.pathname.startsWith('//')) return fail('Expected a local file URL.')
      parsed = { ...parsed, path: fileURLToPath(url) }
    }
    const offset = isRecord(parsed) && typeof parsed.offset === 'number' ? parsed.offset : 1
    // Schema validation may have yielded while the session was reassigned or cancelled.
    if (state.activeTurn !== turn || turn.signal.aborted) return errorResult('Maestrly turn ended.')
    const output = await (tool.execute as unknown as (input: unknown, options: Record<string, unknown>) => unknown)(
      parsed,
      {
        toolCallId,
        messages: [],
        abortSignal: turn.signal,
        ...(pageable ? { outputPage: { maxBytes: PAGE_TEXT_BYTES, offset } } : {}),
      }
    )
    const canonical = modelOutputToChatToolOutput(output)
    const isError = toolOutputIsError(canonical)
    const modelOutput = tool.toModelOutput
      ? await (tool.toModelOutput as (options: Record<string, unknown>) => unknown)({
          toolCallId,
          input: parsed,
          output,
        })
      : output
    if (pageable && !toolOutputImages(canonical).length && !toolOutputMedia(canonical).length) {
      const text = toolOutputAsText(modelOutputToChatToolOutput(stripToolOutputMetadata(modelOutput)))
      const page = pages.first(name, text)
      turn.onToolResult({ toolCallId, toolName: name, output: page, isError })
      return { content: [{ type: 'text', text: page }], ...(isError ? { isError: true } : {}) }
    }
    turn.onToolResult({ toolCallId, toolName: name, output: canonical, isError })
    return await finalizeToolCallResult({ turn, toolCallId, toolName: name, canonical, modelOutput, isError })
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error))
  }
}

async function handleMessage(
  state: ToolsetState,
  message: Record<string, unknown>,
  turn: AntigravityActiveTurn | null
) {
  const id = message.id
  const method = typeof message.method === 'string' ? message.method : ''
  const params = isRecord(message.params) ? message.params : {}
  // Notifications (`notifications/initialized`, ...) carry no id and get no response.
  if (id === undefined || id === null) return undefined
  const respond = (result: unknown) => ({ jsonrpc: '2.0', id, result })
  switch (method) {
    case 'initialize':
      state.initialized = true
      return respond({
        protocolVersion: typeof params.protocolVersion === 'string' ? params.protocolVersion : DEFAULT_PROTOCOL_VERSION,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: ANTIGRAVITY_HOST_MCP_SERVER_NAME, version: '1.0.0' },
      })
    case 'ping':
      return respond({})
    case 'tools/list':
      return respond({ tools: state.declared })
    case 'tools/call':
      if (state.activeTurn !== turn) return respond(errorResult('Maestrly turn ended.'))
      return respond(await callTool(state, params))
    default:
      return { jsonrpc: '2.0', id, error: { code: -32601, message: `Unsupported method: ${method}` } }
  }
}

function writeJson(res: http.ServerResponse, status: number, body: unknown): void {
  if (res.writableEnded || res.destroyed) return
  res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body))
}

function handleRequest(req: http.IncomingMessage, res: http.ServerResponse): void {
  void (async () => {
    if (!isLoopbackHost(req.headers.host)) {
      res.writeHead(403).end()
      return
    }
    const match = /^\/mcp\/([0-9a-f-]{36})$/.exec((req.url ?? '').split('?')[0])
    const state = match ? toolsets.get(match[1]) : undefined
    if (!state) {
      writeJson(res, 404, { error: 'not_found' })
      return
    }
    if (!authorized(state, req.headers.authorization)) {
      writeJson(res, 401, { error: 'unauthorized' })
      return
    }
    if (req.method !== 'POST') {
      res.writeHead(405, { Allow: 'POST' }).end()
      return
    }
    // Pin the request (including every call in a batch) before waiting for its body.
    const turn = state.activeTurn
    let payload: unknown
    try {
      const body = await readBody(req)
      if (body === null) {
        writeJson(res, 413, { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Payload too large' } })
        return
      }
      payload = JSON.parse(body)
    } catch {
      writeJson(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Invalid JSON' } })
      return
    }
    const messages = Array.isArray(payload) ? payload : [payload]
    const responses: Record<string, unknown>[] = []
    for (const message of messages) {
      if (!isRecord(message)) continue
      const response = await handleMessage(state, message, turn)
      if (response) responses.push(response)
    }
    if (!responses.length) {
      if (!res.writableEnded && !res.destroyed) res.writeHead(202).end()
      return
    }
    writeJson(res, 200, Array.isArray(payload) ? responses : responses[0])
  })().catch((error) => {
    writeJson(res, 500, {
      jsonrpc: '2.0',
      id: null,
      error: { code: -32603, message: error instanceof Error ? error.message : String(error) },
    })
  })
}

async function ensureServer(): Promise<number> {
  listening ??= (async () => {
    const server = http.createServer(handleRequest)
    // Subagents and long commands run for minutes; Maestrly, not Node's defaults, bounds their lifetime.
    server.keepAliveTimeout = 0
    server.headersTimeout = 0
    server.requestTimeout = 0
    server.setTimeout(0)
    server.unref()
    try {
      return { server, port: await listenOnFreePort(server, 0) }
    } catch (error) {
      listening = null
      throw error
    }
  })()
  return (await listening).port
}

/**
 * `deferred` lists tool names that are never declared; `summarizable` lists tiers of tool names that stop being
 * declared too, in order, while the declarations exceed their budget (see `planAntigravityToolCatalog`).
 */
export async function registerAntigravityHostToolset(
  tools: ToolSet,
  options: {
    summarizable?: readonly (readonly string[])[]
    deferred?: readonly string[]
    /** App schemas from the registry, independent of which wrappers are executable this turn. */
    appDeclarations?: readonly HostToolSpec[]
  } = {}
): Promise<AntigravityHostToolset> {
  const available = [...(await hostToolSpecs(tools)), ...(options.appDeclarations ?? [])].map(withSearchOffset)
  const paging = available.some((spec) => PAGEABLE_TOOLS.has(spec.name)) && !Object.hasOwn(tools, CONTINUE_OUTPUT.name)
  if (paging) available.push(CONTINUE_OUTPUT)
  const { specs, declared, summarized, catalog } = planAntigravityToolCatalog(
    available,
    options.summarizable,
    undefined,
    options.deferred
  )
  const port = await ensureServer()
  const key = randomUUID()
  const token = Buffer.from(randomBytes(32).toString('hex'))
  const state: ToolsetState = { token, specs, declared, summarized, activeTurn: null, initialized: false }
  toolsets.set(key, state)
  return {
    key,
    specs,
    declared,
    declaredBytes: Buffer.byteLength(JSON.stringify(declared), 'utf8'),
    summarized,
    catalog,
    toolSignature: antigravityToolSignature(specs, summarized),
    mcpServer: {
      type: 'http',
      name: ANTIGRAVITY_HOST_MCP_SERVER_NAME,
      url: `http://127.0.0.1:${port}/mcp/${key}`,
      headers: [{ name: 'Authorization', value: `Bearer ${token.toString()}` }],
      // Antigravity CLI 1.5.26+ defaults MCP servers to lazy `call_mcp_tool` unless opted into eager declarations.
      _meta: { antigravity: { forceAllToolsEager: true } },
    },
    setActiveTurn(turn) {
      state.pages = turn && paging ? new OutputPages(PAGE_TEXT_BYTES) : undefined
      state.activeTurn = turn
    },
    wasInitialized: () => state.initialized,
    dispose() {
      state.pages = undefined
      state.activeTurn = null
      toolsets.delete(key)
    },
  }
}

export async function closeAntigravityHostMcpServer(): Promise<void> {
  toolsets.clear()
  const current = listening
  listening = null
  if (!current) return
  const { server } = await current.catch(() => ({ server: null }))
  if (!server) return
  await new Promise<void>((resolve) => {
    server.closeAllConnections?.()
    server.close(() => resolve())
  })
}
