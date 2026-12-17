#!/usr/bin/env node
// Scripted stand-in for Google's Antigravity ACP server (1.2.1): JSON-RPC 2.0 over stdio, one message per line.
// The last line of the last text block of `session/prompt` selects the behavior:
//   ECHO <text> | TOOL <name> <json args> (fails with `unknown tool` unless `tools/list` declared <name>) |
//   NATIVE | SLOW | DEAF (ignores session/cancel) | SKIPMCP | EXIT |
//   ASKCLIENT <method>
//   USAGE <used>:<size> ... (one `usage_update` per model call, as servers from 1.3.0 send)
//   LOSEHARNESS (first such prompt of the process only: the 1.5.0 report of a lost harness, sent as the turn's text;
//   later ones behave like any other text)
// Any other text is echoed back as `ok:<text>` after the MCP server has been initialized.
// Environment: FAKE_ACP_SCENARIO (auth-cancel), FAKE_ACP_PROJECT, FAKE_ACP_LOG (NDJSON of received messages, plus
// `mcp/tools/list` with the tools each session declared),
// FAKE_ACP_CHILD_PID_FILE (spawn a helper and write its pid), FAKE_ACP_STDERR_BYTES (stderr noise at startup).
// Runtime 1.4.0 behavior: FAKE_ACP_TIER (tier name reported in `_meta.antigravity.tier`), FAKE_ACP_USAGE=1 (advertise
// and answer the `/usage` command without a model turn).
// Built-in image tool (1.4.0 wire format), only when the session enables `generate_image`:
//   IMAGE <prompt> (image inline) | IMAGEPATH <prompt> (only `rawOutput.imagePath`) | IMAGE2 <prompt> (two calls).
// After the image the model keeps writing until the turn is cancelled.
// Built-in web search tool (1.4.0 wire format), only when the session enables `search_web`:
//   SEARCH <query> (grounded answer citing a grounding redirect) | SEARCH2 <query> (two calls) |
//   SEARCHFAIL <query> (the call fails with RESOURCE_EXHAUSTED). After the result the model keeps writing until the
//   turn is cancelled.
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import readline from 'node:readline'

const scenario = process.env.FAKE_ACP_SCENARIO ?? 'default'
const geminiHome = process.env.GEMINI_HOME || path.join(process.env.HOME ?? '.', '.gemini')
const acpHome = path.join(geminiHome, 'antigravity-cli')
const tokenPath = path.join(acpHome, 'antigravity-oauth-token')
const conversationsDir = path.join(acpHome, 'conversations')
const agentArgIndex = process.argv.indexOf('--agent')
const activeAgent = agentArgIndex >= 0 ? process.argv[agentArgIndex + 1] : null

const MODEL_OPTIONS = [
  ['gemini-3.8-flash-high', 'Gemini 3.8 Flash (High)'],
  ['gemini-3.8-flash-medium', 'Gemini 3.8 Flash (Medium)'],
  ['gemini-3.8-flash-low', 'Gemini 3.8 Flash (Low)'],
  ['gemini-3.7-flash-high', 'Gemini 3.7 Flash (High)'],
  ['gemini-3.7-flash-medium', 'Gemini 3.7 Flash (Medium)'],
  ['gemini-3.7-flash-low', 'Gemini 3.7 Flash (Low)'],
  ['gemini-3.6-flash-high', 'Gemini 3.6 Flash (High)'],
  ['gemini-3.6-flash-medium', 'Gemini 3.6 Flash (Medium)'],
  ['gemini-3.6-flash-low', 'Gemini 3.6 Flash (Low)'],
  ['gemini-pro-agent', 'Gemini 3.1 Pro (High)'],
  ['gemini-3.1-pro-low', 'Gemini 3.1 Pro (Low)'],
].map(([value, name]) => ({ value, name, description: value }))

if (process.env.FAKE_ACP_STDERR_BYTES) process.stderr.write('x'.repeat(Number(process.env.FAKE_ACP_STDERR_BYTES)))
if (process.env.FAKE_ACP_CHILD_PID_FILE) {
  const helper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
  writeFileSync(process.env.FAKE_ACP_CHILD_PID_FILE, String(helper.pid))
}

const redact = (value) => {
  if (Array.isArray(value)) return value.map(redact)
  if (value && typeof value === 'object') {
    if (value.type === 'image' && typeof value.data === 'string') {
      return { type: 'image', mimeType: value.mimeType, dataLength: value.data.length }
    }
    if (value.type === 'audio' && typeof value.data === 'string') {
      return { type: 'audio', mimeType: value.mimeType, dataLength: value.data.length }
    }
    if (
      value.type === 'resource' &&
      value.resource &&
      typeof value.resource === 'object' &&
      typeof value.resource.blob === 'string'
    ) {
      return {
        type: 'resource',
        resource: {
          uri: value.resource.uri,
          mimeType: value.resource.mimeType,
          blobLength: value.resource.blob.length,
        },
      }
    }
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, redact(item)]))
  }
  return value
}
const log = (entry) => {
  if (process.env.FAKE_ACP_LOG) appendFileSync(process.env.FAKE_ACP_LOG, `${JSON.stringify(redact(entry))}\n`)
}
const send = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`)
const reply = (id, result) => send({ id, result })
const fail = (id, code, message) => send({ id, error: { code, message } })
const notifyUpdate = (sessionId, update) => send({ method: 'session/update', params: { sessionId, update } })

let nextOutgoing = 1
const outgoing = new Map()
const requestClient = (method, params) =>
  new Promise((resolve) => {
    const id = `agent-${nextOutgoing++}`
    outgoing.set(id, resolve)
    send({ id, method, params })
  })

const PNG_1X1 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='
const PERMISSION_OPTIONS = [
  { optionId: 'allow_always', name: 'Allow Always', kind: 'allow_always' },
  { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
  { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
]

const sessions = new Map()
const metaPath = (id) => path.join(conversationsDir, `${id}.meta`)
const authenticated = () => existsSync(tokenPath) || existsSync(tokenPath + '-unified')
const tierMeta = () =>
  process.env.FAKE_ACP_TIER
    ? { _meta: { antigravity: { tier: { name: process.env.FAKE_ACP_TIER, id: 'g1-pro-tier', upgradeUri: '' } } } }
    : {}
const usageEnabled = () => process.env.FAKE_ACP_USAGE === '1'
const USAGE_REPORT = [
  '### Session Usage',
  '- **Session total:** data not available yet',
  '',
  '### Quota Limits',
  '- **Gemini Models**',
  '  - **Weekly Limit Remaining:** 91% remaining (resets Oct 02, 2026, 08:22 UTC)',
  '- **Claude and GPT models**',
  '  - **Weekly Limit Remaining:** 100% remaining',
].join('\n')

// Interactive CLI mode. Deliberately echo the answer like the real CLI, but never put it in the fixture log.
if (process.argv[2] === 'login' && process.argv[3] === '--no-browser') {
  log({ method: 'cli/login', pid: process.pid })
  if (
    process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE !== '1' ||
    process.env.AGY_CLI_DISABLE_AUTO_UPDATE !== 'true' ||
    process.env.USERPROFILE !== process.env.HOME ||
    geminiHome !== path.join(process.env.HOME, '.gemini')
  )
    process.exit(2)
  process.stdout.write(
    'Open this URL in a browser to sign in with Google:\n\n  https://accounts.google.com/o/oauth2/auth?'
  )
  await new Promise((resolve) => setTimeout(resolve, 10))
  const redirect = scenario === 'bad-redirect' ? 'https://example.test/' : 'https://antigravity.google/oauth-callback'
  process.stdout.write('redirect_uri=' + encodeURIComponent(redirect) + '&state=fixture&response_type=code\n\n')
  process.stdout.write('Paste the authorization code (or full callback URL) and press Enter:\n')
  if (scenario !== 'login-eof') {
    for await (const answer of readline.createInterface({ input: process.stdin })) {
      process.stdout.write(answer + '\n')
      if (scenario === 'login-rejected') {
        process.stderr.write('Rejected ' + answer)
        process.exit(1)
      }
      if (answer !== '4/fixture' && !answer.startsWith('https://antigravity.google/oauth-callback?')) process.exit(1)
      mkdirSync(acpHome, { recursive: true })
      writeFileSync(
        tokenPath + (scenario === 'legacy-login' ? '' : '-unified'),
        JSON.stringify({
          id_token_email: 'test@example.test',
          tier_display_name: 'Google AI Ultra',
        })
      )
      process.stdout.write('Signed in as test@example.test (Google AI Ultra).\n')
      process.exit(0)
    }
  }
  process.stderr.write('Error: login cancelled: no authorization code was entered\n')
  process.exit(1)
}

// Non-interactive CLI mode (`antigravity -p "/usage" --output-format json`).
const cliPromptIndex = process.argv.indexOf('-p')
if (cliPromptIndex >= 0) {
  const promptArg = process.argv[cliPromptIndex + 1] ?? ''
  log({ method: 'cli/prompt', argv: process.argv.slice(2), prompt: promptArg })
  if (/^\/usage(\s|$)/i.test(promptArg.trim())) {
    if (!authenticated()) {
      process.stdout.write(
        'Authentication required. Please visit the URL to log in: https://accounts.google.com/o/oauth2/auth\n'
      )
      process.exit(1)
    }
    const response = usageEnabled() ? (process.env.FAKE_ACP_USAGE_REPORT ?? USAGE_REPORT) : ''
    process.stdout.write(`${JSON.stringify({ conversation_id: '', status: 'COMPLETED', response })}\n`)
    process.exit(0)
  }
  process.exit(0)
}
const isUsagePrompt = (prompt) =>
  usageEnabled() &&
  /^\/usage(\s|$)/i.test(
    (prompt ?? [])
      .filter((block) => block.type === 'text')
      .map((block) => block.text)
      .join('')
      .trim()
  )
const configOptions = (model) => [
  { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: model, options: MODEL_OPTIONS },
  {
    id: 'mode',
    name: 'Session Mode',
    category: 'mode',
    type: 'select',
    currentValue: 'default',
    options: [
      { value: 'default', name: 'Default' },
      { value: 'plan', name: 'Plan' },
      { value: 'accept-edits', name: 'Accept edits' },
      { value: 'auto', name: 'Auto' },
    ],
  },
]
const openSession = (id, params) => {
  const session = {
    id,
    cwd: params.cwd,
    mcpServers: params.mcpServers ?? [],
    meta: params._meta,
    model: 'gemini-3.8-flash-high',
    cancelled: false,
    mcp: null,
    activeTurn: null,
  }
  sessions.set(id, session)
  mkdirSync(conversationsDir, { recursive: true })
  writeFileSync(metaPath(id), JSON.stringify({ cwd: params.cwd }))
  return session
}

let mcpRequestId = 1
async function mcpCall(session, method, params) {
  const server = session.mcpServers[0]
  const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }
  for (const header of server.headers ?? []) headers[header.name] = header.value
  const isNotification = method.startsWith('notifications/')
  const body = isNotification
    ? { jsonrpc: '2.0', method, params }
    : { jsonrpc: '2.0', id: mcpRequestId++, method, params }
  const response = await fetch(server.url, { method: 'POST', headers, body: JSON.stringify(body) })
  if (response.status === 202 || isNotification) return null
  if (!response.ok) throw new Error(`MCP HTTP ${response.status}`)
  const json = await response.json()
  if (json.error) throw new Error(json.error.message)
  return json.result
}
async function ensureMcp(session) {
  if (session.mcp || session.mcpServers.length === 0) return session.mcp
  await mcpCall(session, 'initialize', {
    protocolVersion: '2025-11-25',
    capabilities: {},
    clientInfo: { name: 'antigravity-client', version: 'v1.0.0' },
  })
  await mcpCall(session, 'notifications/initialized', {})
  const listed = await mcpCall(session, 'tools/list', {})
  session.mcp = { tools: listed?.tools ?? [] }
  log({ method: 'mcp/tools/list', params: { sessionId: session.id, tools: session.mcp.tools } })
  return session.mcp
}

function lastCommand(prompt) {
  const texts = (prompt ?? []).filter((block) => block.type === 'text').map((block) => block.text)
  const last = texts.at(-1) ?? ''
  return last.trim().split('\n').at(-1)?.trim() ?? ''
}

let harnessLost = false

function steerSummary(steeredPrompts) {
  if (!steeredPrompts.length) return ''
  const images = steeredPrompts.flatMap((blocks) =>
    (blocks ?? [])
      .filter((block) => block.type === 'image' && typeof block.data === 'string')
      .map((block) => `${block.mimeType}:${Buffer.byteLength(block.data, 'base64')}`)
  )
  return images.length ? `|steered:${images.join(',')}` : ''
}

async function runMcpTool(session, name, args) {
  const toolCallId = randomUUID().replaceAll('-', '')
  // Runtime 1.5.20 rejects a call to a tool its MCP server did not declare before the server sees it.
  if (!session.mcp?.tools.some((tool) => tool.name === name)) {
    const message = `unknown tool: "mcp_maestrly_${name}" — check spelling`
    notifyUpdate(session.id, {
      sessionUpdate: 'tool_call',
      toolCallId,
      title: `Run mcp_maestrly_${name}`,
      kind: 'other',
      status: 'failed',
      content: [{ type: 'content', content: { type: 'text', text: message } }],
    })
    return { errorText: `tool-error:${message}` }
  }
  const meta = { mcp: { tool: name, server: 'maestrly' }, is_mcp_tool_call: true }
  notifyUpdate(session.id, {
    sessionUpdate: 'tool_call',
    toolCallId,
    title: `maestrly_${name}`,
    kind: 'other',
    status: 'pending',
    rawInput: { arguments: args, ...args },
    _meta: meta,
  })
  const decision = await requestClient('session/request_permission', {
    sessionId: session.id,
    toolCall: { toolCallId, title: `maestrly_${name}`, kind: 'other', rawInput: { arguments: args }, _meta: meta },
    options: PERMISSION_OPTIONS,
  })
  const selected = decision?.outcome?.outcome === 'selected' ? decision.outcome.optionId : 'cancelled'
  if (selected !== 'allow' && selected !== 'allow_always') {
    return { errorText: `permission:${selected}` }
  }
  const result = await mcpCall(session, 'tools/call', { name, arguments: args })
  notifyUpdate(session.id, { sessionUpdate: 'tool_call_update', toolCallId, status: 'completed', _meta: meta })
  const text = (result?.content ?? []).map((item) => (item.type === 'text' ? item.text : `[${item.type}]`)).join('')
  return { result, text }
}

async function runPrompt(session, prompt, turn) {
  session.cancelled = false
  const command = lastCommand(prompt)
  const [verb, ...rest] = command.split(' ')
  const chunk = (text) =>
    notifyUpdate(session.id, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } })
  if (verb === 'EXIT') process.exit(3)
  if (verb === 'LOSEHARNESS' && !harnessLost) {
    harnessLost = true
    chunk('Agent execution error: Harness process exited unexpectedly (WS close code 1011).\nHarness stderr:\n(none)')
    return { stopReason: 'end_turn' }
  }
  if (verb !== 'SKIPMCP') {
    try {
      await ensureMcp(session)
    } catch (error) {
      chunk(`The MCP server 'maestrly' failed to initialize: ${error.message}.`)
      return { stopReason: 'end_turn' }
    }
  }
  if (verb === 'ECHO') {
    const text = rest.join(' ')
    chunk(text.slice(0, Math.ceil(text.length / 2)))
    chunk(text.slice(Math.ceil(text.length / 2)))
    return { stopReason: 'end_turn' }
  }
  // ACP 1.4 reports a model call Google rejected as the bare API message, then closes open tools and sends usage.
  if (verb === 'APIFAIL') {
    chunk('Reading the files. ')
    chunk(rest.join(' ') || 'Request contains an invalid argument.')
    notifyUpdate(session.id, { sessionUpdate: 'tool_call_update', toolCallId: 'open-1', status: 'failed' })
    notifyUpdate(session.id, { sessionUpdate: 'usage_update', used: 1200, size: 1048576 })
    return { stopReason: 'end_turn' }
  }
  if (verb === 'APIQUOTE') {
    chunk('Request contains an invalid argument.')
    chunk(' is what the API answers.')
    return { stopReason: 'end_turn' }
  }
  if (verb === 'TOOL' || verb === 'TOOLUSAGE') {
    const [name, ...json] = rest
    const args = json.length ? JSON.parse(json.join(' ')) : {}
    if (verb === 'TOOLUSAGE') {
      turn.steerUsage = {
        inputTokens: 1000,
        outputTokens: 100,
        cachedReadTokens: 200,
        cachedWriteTokens: 0,
        thoughtTokens: 10,
        totalTokens: 1100,
      }
    }
    const silent = scenario === 'steer-empty' || scenario === 'steer-late-empty'
    if (silent) chunk('Checking the video.')
    turn.steerable = true
    const called = await runMcpTool(session, name, args)
    turn.steerable = false
    // Only acknowledge after the host has timed out and returned its fallback.
    if (turn.pendingAck !== undefined) reply(turn.pendingAck, { stopReason: 'end_turn' })
    if (silent) {
      chunk('   ')
      return { stopReason: 'end_turn' }
    }
    if (called.errorText) {
      chunk(called.errorText)
      return { stopReason: 'end_turn' }
    }
    chunk(
      `${called.result?.isError ? 'tool-error:' : 'tool-result:'}${called.text}${steerSummary(turn.steeredPrompts)}`
    )
    if (verb === 'TOOLUSAGE') {
      return {
        stopReason: 'end_turn',
        usage: {
          inputTokens: 2000,
          outputTokens: 150,
          cachedReadTokens: 400,
          cachedWriteTokens: 0,
          thoughtTokens: 25,
          totalTokens: 2150,
        },
      }
    }
    return { stopReason: session.cancelled ? 'cancelled' : 'end_turn' }
  }
  if (verb === 'TOOLS2') {
    const [first, second] = rest
    turn.steerable = true
    const [a, b] = await Promise.all([runMcpTool(session, first, {}), runMcpTool(session, second, {})])
    turn.steerable = false
    chunk(`tools2:${a.text ?? a.errorText}+${b.text ?? b.errorText}${steerSummary(turn.steeredPrompts)}`)
    return { stopReason: session.cancelled ? 'cancelled' : 'end_turn' }
  }
  if (verb === 'NATIVE') {
    const decision = await requestClient('session/request_permission', {
      sessionId: session.id,
      toolCall: {
        toolCallId: 'native-1',
        title: `Run ${rest[0] || 'list_resources'}?`,
        kind: rest[0] === 'run_command' ? 'execute' : rest[0] === 'write_to_file' ? 'edit' : 'other',
        rawInput: { ServerName: 'x' },
      },
      options: [
        { optionId: 'allow_always', name: 'Allow Always', kind: 'allow_always' },
        { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
        { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
      ],
    })
    chunk(`permission:${decision?.outcome?.outcome === 'selected' ? decision.outcome.optionId : 'cancelled'}`)
    return { stopReason: 'end_turn' }
  }
  if (verb === 'IMAGE' || verb === 'IMAGEPATH' || verb === 'IMAGE2') {
    const imageEnabled =
      activeAgent === 'maestrly-image' || (session.meta?.agy?.enabledTools ?? []).includes('generate_image')
    if (!imageEnabled) {
      chunk('I cannot generate images here.')
      return { stopReason: 'end_turn' }
    }
    const prompt = `${rest.join(' ')}, flat illustration`
    for (let call = 0; call < (verb === 'IMAGE2' ? 2 : 1); call++) {
      const toolCallId = randomUUID().replaceAll('-', '')
      const rawInput = { AspectRatio: '1:1', ImageName: 'teal_robot', Prompt: prompt }
      const title = 'Run generate_image?'
      notifyUpdate(session.id, {
        sessionUpdate: 'tool_call',
        toolCallId,
        title,
        kind: 'other',
        status: 'pending',
        rawInput,
      })
      const decision = await requestClient('session/request_permission', {
        sessionId: session.id,
        toolCall: { toolCallId, kind: 'other', status: 'pending', title, rawInput },
        options: PERMISSION_OPTIONS,
      })
      const selected = decision?.outcome?.outcome === 'selected' ? decision.outcome.optionId : 'cancelled'
      if (selected !== 'allow' && selected !== 'allow_always') {
        notifyUpdate(session.id, {
          sessionUpdate: 'tool_call_update',
          toolCallId,
          status: 'failed',
          content: [{ type: 'content', content: { type: 'text', text: `permission:${selected}` } }],
        })
        continue
      }
      const brain = path.join(acpHome, 'brain', session.id)
      mkdirSync(brain, { recursive: true })
      const imagePath = path.join(brain, `teal_robot_${call}.png`)
      writeFileSync(imagePath, Buffer.from(PNG_1X1, 'base64'))
      const image = { type: 'image', data: PNG_1X1, mimeType: 'image/png', uri: `file://${imagePath}` }
      notifyUpdate(session.id, {
        sessionUpdate: 'tool_call_update',
        toolCallId,
        status: 'completed',
        ...(verb === 'IMAGEPATH' ? {} : { content: [{ type: 'content', content: image }] }),
        rawOutput: { imageName: 'teal_robot', imagePath, prompt, aspectRatio: '1:1' },
      })
    }
    const started = Date.now()
    while (!session.cancelled && Date.now() - started < 10_000) {
      chunk('The image has been generated. ')
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    return { stopReason: session.cancelled ? 'cancelled' : 'end_turn' }
  }
  if (verb === 'SEARCH' || verb === 'SEARCH2' || verb === 'SEARCHFAIL') {
    const searchEnabled =
      activeAgent === 'maestrly-search' || (session.meta?.agy?.enabledTools ?? []).includes('search_web')
    if (!searchEnabled) {
      chunk('I cannot search the web here.')
      return { stopReason: 'end_turn' }
    }
    const query = rest.join(' ')
    for (let call = 0; call < (verb === 'SEARCH2' ? 2 : 1); call++) {
      const toolCallId = randomUUID().replaceAll('-', '')
      const title = 'Run search_web?'
      notifyUpdate(session.id, {
        sessionUpdate: 'tool_call',
        toolCallId,
        title,
        kind: 'search',
        status: 'pending',
        rawInput: { query },
      })
      const decision = await requestClient('session/request_permission', {
        sessionId: session.id,
        toolCall: { toolCallId, kind: 'search', status: 'pending', title, rawInput: { query } },
        options: PERMISSION_OPTIONS,
      })
      const selected = decision?.outcome?.outcome === 'selected' ? decision.outcome.optionId : 'cancelled'
      const failed = (text) =>
        notifyUpdate(session.id, {
          sessionUpdate: 'tool_call_update',
          toolCallId,
          status: 'failed',
          content: [{ type: 'content', content: { type: 'text', text } }],
        })
      if (selected !== 'allow' && selected !== 'allow_always') {
        failed(`permission:${selected}`)
        continue
      }
      notifyUpdate(session.id, {
        sessionUpdate: 'tool_call_update',
        toolCallId,
        title: 'Running search_web',
        kind: 'search',
        status: 'in_progress',
        rawInput: { query, domain: '', summary: '' },
      })
      if (verb === 'SEARCHFAIL') {
        failed('RESOURCE_EXHAUSTED: search quota exceeded')
        continue
      }
      const answer = [
        `Result ${call + 1} for **${query}**[1].`,
        '',
        'Sources:',
        '[1] [docs.example.test](https://vertexaisearch.cloud.google.com/grounding-api-redirect/FAKE_SOURCE_1)',
      ].join('\n')
      notifyUpdate(session.id, {
        sessionUpdate: 'tool_call_update',
        toolCallId,
        status: 'completed',
        content: [{ type: 'content', content: { type: 'text', text: answer } }],
        rawOutput: answer,
      })
    }
    const started = Date.now()
    while (!session.cancelled && Date.now() - started < 10_000) {
      chunk('According to the search results, ')
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    return { stopReason: session.cancelled ? 'cancelled' : 'end_turn' }
  }
  if (verb === 'USAGE') {
    for (const call of rest) {
      const [used, size] = call.split(':').map(Number)
      chunk(`call:${used} `)
      notifyUpdate(session.id, { sessionUpdate: 'usage_update', used, size })
    }
    chunk('done')
    return { stopReason: 'end_turn' }
  }
  if (verb === 'PROMPTUSAGE') {
    chunk('billed answer')
    return {
      stopReason: 'end_turn',
      usage: {
        inputTokens: 5582,
        outputTokens: 390,
        cachedReadTokens: 962,
        cachedWriteTokens: 0,
        thoughtTokens: 55,
        totalTokens: 6934,
      },
    }
  }
  if (verb === 'ASKCLIENT') {
    const answer = await requestClient(rest[0], {})
    chunk(`client-answer:${JSON.stringify(answer)}`)
    return { stopReason: 'end_turn' }
  }
  if (verb === 'SLOW') {
    const started = Date.now()
    while (!session.cancelled && Date.now() - started < 10_000) {
      chunk('.')
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    return { stopReason: session.cancelled ? 'cancelled' : 'end_turn' }
  }
  if (verb === 'DEAF') {
    const started = Date.now()
    while (Date.now() - started < 10_000) {
      chunk('.')
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    return { stopReason: 'end_turn' }
  }
  chunk(`ok:${command}`)
  return { stopReason: 'end_turn' }
}

async function handle(message) {
  const { id, method, params } = message
  switch (method) {
    case 'initialize': {
      const promptCapabilities =
        process.env.FAKE_ACP_PROMPT_CAPABILITIES === 'legacy'
          ? { image: true, embeddedContext: true }
          : process.env.FAKE_ACP_PROMPT_CAPABILITIES
            ? JSON.parse(process.env.FAKE_ACP_PROMPT_CAPABILITIES)
            : { image: true, audio: true, embeddedContext: true }
      return reply(id, {
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: true,
          promptCapabilities,
          mcpCapabilities: { http: true, sse: true },
          sessionCapabilities: { resume: {}, close: {} },
        },
        authMethods: [{ id: 'oauth-personal', name: 'Log in with Google' }],
        agentInfo: { name: 'Antigravity ACP Server', title: 'Antigravity', version: '1.5.29' },
      })
    }
    case 'authenticate':
      if (scenario === 'auth-browser' || scenario === 'onboarding') {
        spawn(
          '/bin/sh',
          [
            '-c',
            process.env.BROWSER.replace('%s', '"$1"'),
            'browser',
            scenario === 'onboarding'
              ? 'http://127.0.0.1:32123/onboarding?login&acpOnboarding'
              : 'https://accounts.google.com/o/oauth2/auth?redirect_uri=http%3A%2F%2Flocalhost%3A32123%2Fauth%2Fcallback',
          ],
          { stdio: 'ignore' }
        )
        return undefined
      }
      if (scenario === 'auth-cancel') return undefined
      mkdirSync(acpHome, { recursive: true })
      writeFileSync(
        tokenPath,
        JSON.stringify({
          refresh_token: 'fake-secret',
          project_id: `fake-project-${process.env.FAKE_ACP_PROJECT ?? '1'}`,
        })
      )
      return reply(id, { ...tierMeta() })
    case 'logout':
      rmSync(tokenPath, { force: true })
      return reply(id, {})
    case 'session/new': {
      if (!authenticated()) return fail(id, -32000, 'Authentication required')
      const session = openSession(randomUUID(), params)
      reply(id, { sessionId: session.id, configOptions: configOptions(session.model), ...tierMeta() })
      // Like the real server, advertised right after the response, often in the same stdout chunk.
      if (usageEnabled()) {
        notifyUpdate(session.id, {
          sessionUpdate: 'available_commands_update',
          availableCommands: [{ name: 'usage', description: 'Show model token usage and quota limits.' }],
        })
      }
      return undefined
    }
    case 'session/resume':
    case 'session/load': {
      if (!authenticated()) return fail(id, -32000, 'Authentication required')
      if (!existsSync(metaPath(params.sessionId))) {
        return fail(id, -32002, 'Session not found in the current GEMINI_HOME')
      }
      const session = openSession(params.sessionId, params)
      return reply(id, { configOptions: configOptions(session.model) })
    }
    case 'test/late_permission': {
      const outcome = await requestClient('session/request_permission', {
        sessionId: params.sessionId,
        toolCall: { toolCallId: 'late', title: 'Run mcp_maestrly_write?' },
        options: PERMISSION_OPTIONS,
      })
      return reply(id, outcome)
    }
    case 'session/set_config_option': {
      const session = sessions.get(params.sessionId)
      if (!session) return fail(id, -32002, 'Session not found')
      if (params.configId === 'model') session.model = params.value
      return reply(id, { configOptions: configOptions(session.model) })
    }
    case 'session/delete':
    case 'session/close':
      sessions.delete(params.sessionId)
      if (method === 'session/delete') rmSync(metaPath(params.sessionId), { force: true })
      return reply(id, {})
    case 'session/cancel': {
      const session = sessions.get(params?.sessionId)
      if (session) session.cancelled = true
      return undefined
    }
    case 'session/prompt': {
      const session = sessions.get(params.sessionId)
      if (!session) return fail(id, -32002, 'Session not found')
      if (isUsagePrompt(params.prompt)) {
        const half = Math.ceil(USAGE_REPORT.length / 2)
        for (const text of [USAGE_REPORT.slice(0, half), USAGE_REPORT.slice(half)]) {
          notifyUpdate(session.id, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } })
        }
        return reply(id, { stopReason: 'end_turn' })
      }
      if (session.activeTurn?.steerable && !session.cancelled) {
        if (scenario === 'steer-reject') {
          return fail(id, -32603, 'Mid-turn steering is not supported')
        }
        if (scenario === 'steer-hang') {
          return undefined
        }
        const prevId = session.activeTurn.id
        const steerUsage = session.activeTurn.steerUsage
        session.activeTurn.steerUsage = undefined
        session.activeTurn.steeredPrompts.push(params.prompt)
        session.activeTurn.id = id
        if (scenario === 'steer-late-empty') {
          session.activeTurn.pendingAck = prevId
          return undefined
        }
        return reply(prevId, { stopReason: 'end_turn', ...(steerUsage ? { usage: steerUsage } : {}) })
      }
      const turn = { id, steeredPrompts: [], steerUsage: undefined, steerable: false }
      session.activeTurn = turn
      try {
        const result = await runPrompt(session, params.prompt, turn)
        const activeId = turn.id
        if (session.activeTurn === turn) session.activeTurn = null
        return reply(activeId, result)
      } catch (error) {
        const activeId = turn.id
        if (session.activeTurn === turn) session.activeTurn = null
        return fail(activeId, -32603, error instanceof Error ? error.message : String(error))
      }
    }
    default:
      if (id !== undefined) return fail(id, -32601, `Method not found: ${method}`)
      return undefined
  }
}

readline.createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return
  const message = JSON.parse(line)
  log(message)
  if (message.method === undefined) {
    const resolve = outgoing.get(message.id)
    outgoing.delete(message.id)
    resolve?.(message.result ?? { error: message.error })
    return
  }
  void handle(message)
})
process.stdin.on('end', () => process.exit(0))
