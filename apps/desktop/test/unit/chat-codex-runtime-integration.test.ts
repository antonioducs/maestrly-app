import {
  nativeToolConfig,
  supportsIncrementalExecTools,
  rememberNativeTools,
  unsubscribeIfNativeToolsChanged,
} from '../../src/main/chat/codex-subscription/thread-config'
import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import http from 'node:http'
import { createRequire } from 'node:module'
import { createServer } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { describe, expect, it, vi } from 'vitest'
import { WebSocketServer } from 'ws'
import {
  CODEX_SUBSCRIPTION_APP_SERVER_ARGS,
  CODEX_SUBSCRIPTION_UNSET_ENV,
  CODEX_SUBSCRIPTION_UNSET_ENV_PREFIXES,
} from '../../src/main/chat/codex-subscription/app-server-contract'
import { CodexAppServerClient } from '../../src/main/chat/codex-subscription/client'
import { codexTextInput, codexTurnSettings } from '../../src/main/chat/codex-subscription/protocol'
import { PermissionBroker } from '../../src/main/chat/permission'
import { dynamicToolRegistrations } from '../../src/main/chat/codex-subscription/dynamic-tools'
import {
  CODEX_LONG_CONTEXT_WINDOW_TOKENS,
  ensureNativeSubagentCatalogOverride,
  modelCatalogOverrideArgs,
  nativeSubagentSuppressionConfig,
  resetNativeSubagentCatalogOverrideCache,
} from '../../src/main/chat/codex-subscription/model-catalog-override'
import { codexRuntimeTarget, resolveCodexRuntime } from '../../src/main/chat/codex-subscription/runtime-resolver'
import {
  CODEX_HOST_MCP_SERVER_NAME,
  CODEX_HOST_MCP_TOKEN_ENV,
  closeCodexHostMcpServer,
  codexHostMcpProcessEnv,
  codexHostMcpThreadConfig,
  setCodexHostMcpCallHandler,
} from '../../src/main/chat/codex-subscription/host-mcp'

/**
 * Smoke test for the REAL official artifact installed by the @openai/codex optionalDependency.
 * Skipping optional-runtime tests keeps offline installs usable; the
 * packaging pipeline still fails closed through fetch-codex-runtime.mjs.
 */
const execFileAsync = promisify(execFile)
const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.join(here, '..', '..')
const moduleRequire = createRequire(import.meta.url)
const target = (() => {
  try {
    return codexRuntimeTarget()
  } catch {
    return null
  }
})()
const optionalPackageJson = (() => {
  if (!target) return null
  try {
    return moduleRequire.resolve(`${target.optionalPackage}/package.json`)
  } catch {
    return null
  }
})()
const packageRoot = optionalPackageJson
  ? path.dirname(optionalPackageJson)
  : path.join(root, 'node_modules', '__missing__')
const expectedBinary = target ? path.join(packageRoot, 'vendor', target.targetTriple, 'bin', target.executableName) : ''

async function removeTemporaryDirectory(directory: string): Promise<void> {
  for (let attempt = 0; attempt < 20; attempt++) {
    try {
      await rm(directory, { recursive: true, force: true })
      return
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (!['EBUSY', 'EPERM', 'ENOTEMPTY'].includes(code ?? '') || attempt === 19) throw error
      // Windows can retain a just-closed Codex process's directory handle briefly.
      await delay(250)
    }
  }
}

/**
 * These tests need no Codex plugins. With plugins on, every app-server start fetches the curated plugin repository
 * with `git` into CODEX_HOME; on Windows those `git` children could outlive the process tree kill and keep the test's
 * CODEX_HOME locked. Production conversations keep plugins; only chosen threads turn them off.
 */
const NO_PLUGIN_SYNC = ['--disable', 'plugins'] as const
const APP_SERVER_ARGS = [...CODEX_SUBSCRIPTION_APP_SERVER_ARGS, ...NO_PLUGIN_SYNC] as const

/** Minimal pinned-runtime model fields; production overrides copy official catalogs. */
function modelFixture(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    slug: 'gpt-5.6-sol',
    display_name: 'GPT-5.6-Sol',
    multi_agent_version: 'v2',
    context_window: 272_000,
    max_context_window: 272_000,
    effective_context_window_percent: 95,
    supported_reasoning_levels: [
      { effort: 'low', description: 'fast' },
      { effort: 'ultra', description: 'max' },
    ],
    shell_type: 'default',
    visibility: 'list',
    supported_in_api: true,
    priority: 1,
    base_instructions: 'You are Codex.',
    supports_reasoning_summaries: true,
    support_verbosity: false,
    truncation_policy: { mode: 'tokens', limit: 10_000 },
    supports_parallel_tool_calls: true,
    experimental_supported_tools: [],
    ...overrides,
  }
}

type WireItem = { type: string; tools?: unknown[] }

function fixtureResponse(index: number, warmup = false) {
  const id = 'resp_' + index
  return [
    { type: 'response.created', response: { id } },
    ...(warmup
      ? []
      : [
          {
            type: 'response.output_item.done',
            item: {
              id: 'msg_' + index,
              type: 'message',
              role: 'assistant',
              content: [{ type: 'output_text', text: 'ok' }],
            },
          },
        ]),
    { type: 'response.completed', response: { id, status: 'completed', output: [] } },
  ]
}

async function fixtureTurn(client: CodexAppServerClient, params: Parameters<CodexAppServerClient['startTurn']>[0]) {
  const completed = new Promise<void>((resolve, reject) => {
    const off = client.onNotification((event) => {
      if (event.method !== 'turn/completed') return
      const { threadId, turn } = event.params as { threadId: string; turn: { status: string } }
      if (threadId !== params.threadId) return
      off()
      if (turn.status === 'completed') resolve()
      else reject(new Error('Fixture turn ' + turn.status))
    })
  })
  await Promise.all([completed, client.startTurn(params)])
}

async function withCodeModeServer(
  server: http.Server,
  websocket: boolean,
  test: (
    client: CodexAppServerClient,
    home: string,
    model: string,
    tools: ReturnType<typeof dynamicToolRegistrations>
  ) => Promise<void>
) {
  const home = mkdtempSync(path.join(os.tmpdir(), 'maestrly-codex-code-mode-'))
  const model = 'gpt-6.3-astra'
  const catalogPath = path.join(home, 'catalog.json')
  let client: CodexAppServerClient | undefined
  try {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as { port: number }
    writeFileSync(
      catalogPath,
      JSON.stringify({
        models: [
          modelFixture({
            slug: model,
            multi_agent_version: null,
            tool_mode: 'code_mode_only',
            use_responses_lite: true,
            shell_type: 'unified_exec',
            apply_patch_tool_type: 'freeform',
            supports_search_tool: true,
          }),
        ],
      })
    )
    writeFileSync(
      path.join(home, 'config.toml'),
      [
        'model_provider = "fixture"',
        '[model_providers.fixture]',
        'name = "Fixture"',
        `base_url = "http://127.0.0.1:${port}/v1"`,
        'wire_api = "responses"',
        'supports_standalone_web_search = true',
        'supports_websockets = ' + websocket,
        'request_max_retries = 0',
        'stream_max_retries = 0',
      ].join('\n')
    )
    client = await CodexAppServerClient.connect({
      binaryPath: expectedBinary,
      binaryArgs: [...APP_SERVER_ARGS, ...modelCatalogOverrideArgs(catalogPath)],
      clientInfo: { name: 'maestrly', title: 'Maestrly', version: 'test' },
      capabilities: { experimentalApi: true },
      cwd: home,
      env: { CODEX_HOME: home, HOME: home, HTTPS_PROXY: 'http://127.0.0.1:1', NO_PROXY: '127.0.0.1' },
      unsetEnv: CODEX_SUBSCRIPTION_UNSET_ENV,
      unsetEnvPrefixes: CODEX_SUBSCRIPTION_UNSET_ENV_PREFIXES,
    })
    await test(
      client,
      home,
      model,
      dynamicToolRegistrations(
        [
          {
            type: 'function',
            name: 'read_doc',
            description: 'Read a document.',
            inputSchema: { type: 'object', properties: {} },
          },
        ],
        true
      )
    )
  } finally {
    await client?.close({ gracePeriodMs: 1000 })
    await new Promise<void>((resolve) => server.close(() => resolve()))
    await removeTemporaryDirectory(home)
  }
}

describe.skipIf(!target || !existsSync(expectedBinary))('official Codex runtime', () => {
  it('keeps one Code Mode tool declaration across behavior changes at each permission', async () => {
    const inputs: WireItem[][] = []
    const server = createServer(async (request, response) => {
      let body = ''
      for await (const chunk of request) body += chunk
      inputs.push(JSON.parse(body).input)
      const events = fixtureResponse(inputs.length)
      response
        .writeHead(200, { 'Content-Type': 'text/event-stream' })
        .end(events.map((event) => 'event: ' + event.type + '\ndata: ' + JSON.stringify(event) + '\n\n').join(''))
    })
    await withCodeModeServer(server, false, async (client, home, model, tools) => {
      const incremental = await supportsIncrementalExecTools(client)
      for (const permission of ['ask', 'auto', 'full'] as const) {
        const config = {
          ...nativeToolConfig(permission, false, true),
          ...(incremental ? { 'features.incremental_exec_tools': true } : {}),
        }
        const options = {
          cwd: home,
          model,
          sandbox: 'read-only' as const,
          config,
          approvalPolicy: permission === 'full' ? ('never' as const) : ('untrusted' as const),
        }
        const start = { ...options, dynamicTools: tools, environments: [] }
        const {
          thread: { id: threadId },
        } = await client.startThread(start)
        let first: WireItem['tools']
        for (const mode of ['ask', 'agent', 'plan', 'ask', 'design', 'maestro'] as const) {
          if (first) await client.resumeThread({ ...options, threadId })
          const local = mode !== 'ask' && mode !== 'plan'
          const sandboxPolicy =
            local && permission === 'full'
              ? { type: 'dangerFullAccess' as const }
              : local && permission === 'auto'
                ? {
                    type: 'workspaceWrite' as const,
                    writableRoots: [home],
                    networkAccess: false,
                    excludeTmpdirEnvVar: false,
                    excludeSlashTmp: false,
                  }
                : { type: 'readOnly' as const, networkAccess: false }
          await fixtureTurn(client, {
            threadId,
            input: [codexTextInput(mode)],
            approvalPolicy: options.approvalPolicy,
            environments: local ? [{ environmentId: 'local', cwd: home }] : [],
            sandboxPolicy,
            ...codexTurnSettings(mode === 'plan' ? 'plan' : 'default', model, undefined, null, {
              maestrly_mode: { kind: 'application', value: mode },
            }),
          })
          const input = inputs.at(-1) ?? []
          const declarations = input.filter((item) => item.type === 'additional_tools')
          expect(declarations).toHaveLength(1)
          const catalog = JSON.stringify(declarations[0].tools)
          expect(catalog).toContain('maestrly_host__read_doc')
          expect(catalog.includes('web__run')).toBe(permission !== 'ask')
          // 0.155.1 constructs a prefix for every request and only advertises tools for selected environments.
          // 0.178.0 persists that prefix and checks for an environment at execution instead.
          expect(catalog.includes('### `exec_command`')).toBe(permission === 'full' && (incremental || local))
          first ??= declarations[0].tools
          if (incremental || !local) expect(declarations[0].tools).toEqual(first)
          expect(JSON.stringify(input)).not.toContain('This is an incremental tools update')
        }
        if (incremental) {
          // A permission change reloads the same rollout. A full exec declaration would stay in
          // history indefinitely. Require a delta for both additions and removals instead.
          const next = permission === 'full' ? 'ask' : 'full'
          const nextConfig = { ...nativeToolConfig(next, false, true), 'features.incremental_exec_tools': true }
          rememberNativeTools(client, threadId, JSON.stringify(config))
          await unsubscribeIfNativeToolsChanged(
            client,
            threadId,
            JSON.stringify(nextConfig),
            new AbortController().signal
          )
          const approvalPolicy = next === 'full' ? 'never' : 'untrusted'
          const resumed = await client.resumeThread({ ...options, threadId, config: nextConfig, approvalPolicy })
          expect(resumed.thread.id).toBe(threadId)
          const previousLength = inputs.at(-1)?.length ?? 0
          await fixtureTurn(client, {
            threadId,
            input: [codexTextInput('change permission')],
            approvalPolicy,
            environments: [{ environmentId: 'local', cwd: home }],
            sandboxPolicy: next === 'full' ? { type: 'dangerFullAccess' } : { type: 'readOnly', networkAccess: false },
          })
          const input = inputs.at(-1) ?? []
          expect(input.filter((item) => item.type === 'additional_tools')).toHaveLength(1)
          const delta = JSON.stringify(input.slice(previousLength))
          expect(delta).toContain('exec_command')
          expect(delta).not.toContain('maestrly_host__read_doc')
          expect(delta.includes('web__run')).toBe(permission !== 'auto')
        }
        await client.deleteThread({ threadId })
      }
    })
  }, 60_000)

  it('prewarms dynamic tools on an idle websocket and reuses a matching non-incremental prefix', async () => {
    const server = createServer((_request, response) => response.writeHead(400).end())
    const sockets = new WebSocketServer({ server })
    const frames: Array<{ generate?: boolean; input: WireItem[]; previous_response_id?: string }> = []
    sockets.on('connection', (socket) =>
      socket.on('message', (body) => {
        const frame = JSON.parse(body.toString())
        frames.push(frame)
        for (const event of fixtureResponse(frames.length, frame.generate === false)) socket.send(JSON.stringify(event))
      })
    )
    try {
      await withCodeModeServer(server, true, async (client, home, model, tools) => {
        const supported = await supportsIncrementalExecTools(client)
        for (const incremental of supported ? [true, false] : [false]) {
          frames.length = 0
          const options = {
            cwd: home,
            model,
            sandbox: 'read-only' as const,
            dynamicTools: tools,
            environments: [],
            config: { ...(supported ? { 'features.incremental_tools': incremental } : {}), web_search: 'disabled' },
          }
          const {
            thread: { id: threadId },
          } = await client.startThread(options)
          // Deliberately leave the thread idle until the worker claims the speculative request.
          await vi.waitFor(() => expect(frames[0]?.generate).toBe(false), { timeout: 10_000 })
          await fixtureTurn(client, { threadId, input: [codexTextInput('first')], environments: [] })
          expect(frames).toHaveLength(2)
          const [warm, first] = frames
          expect(first.previous_response_id).toBe('resp_1')
          const prefix = incremental ? first.input : warm.input
          expect(prefix[0].type).toBe('additional_tools')
          expect(JSON.stringify(prefix[0].tools)).toContain('maestrly_host__read_doc')
          expect(JSON.stringify(prefix[1])).toContain('You are Codex.')
          if (incremental) expect(warm.input).toEqual([])
          else expect(first.input.some((item) => item.type === 'additional_tools')).toBe(false)
          await client.deleteThread({ threadId })
        }
      })
    } finally {
      sockets.close()
    }
  }, 45_000)

  it('renders Ultra alongside the Default catalog preset on gpt-6.3-astra', async () => {
    // debug prompt-input has no per-turn flags. Capture the actual rendered input on loopback
    // and stop there, without credentials or a model. Use separate threads to exclude history.
    const home = mkdtempSync(path.join(os.tmpdir(), 'maestrly-codex-ultra-'))
    const model = 'gpt-6.3-astra'
    const preset = 'Use the catalog Default preset.'
    const ultra = 'Maestrly Ultra mode is active. Investigate deeply and critically verify the result.'
    const requests: Array<{ model: string; input: Array<{ role?: string }> }> = []
    const server = createServer(async (request, response) => {
      let body = ''
      for await (const chunk of request) body += chunk
      if (request.url === '/v1/responses') requests.push(JSON.parse(body))
      response.writeHead(400).end()
    })
    let client: CodexAppServerClient | undefined
    try {
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
      const { port } = server.address() as { port: number }
      writeFileSync(
        path.join(home, 'config.toml'),
        [
          'model_provider = "fixture"',
          '[model_providers.fixture]',
          'name = "Fixture"',
          `base_url = "http://127.0.0.1:${port}/v1"`,
          'wire_api = "responses"',
        ].join('\n')
      )
      const fixture = modelFixture({
        slug: model,
        model_messages: { instructions_template: 'You are Codex.', collaboration_modes: { default: preset, plan: null } },
      })
      writeFileSync(path.join(home, 'models_cache.json'), JSON.stringify({ models: [fixture] }))
      const override = await ensureNativeSubagentCatalogOverride(home)
      if (!override) throw new Error('Missing test catalog')
      client = await CodexAppServerClient.connect({
        binaryPath: expectedBinary,
        binaryArgs: [...APP_SERVER_ARGS, ...modelCatalogOverrideArgs(override)],
        clientInfo: { name: 'maestrly', title: 'Maestrly', version: 'test' },
        capabilities: { experimentalApi: true },
        cwd: home,
        env: { CODEX_HOME: home, HOME: home, HTTPS_PROXY: 'http://127.0.0.1:1', NO_PROXY: '127.0.0.1' },
        unsetEnv: CODEX_SUBSCRIPTION_UNSET_ENV,
        unsetEnvPrefixes: CODEX_SUBSCRIPTION_UNSET_ENV_PREFIXES,
      })
      const active = client
      const runTurn = async (threadId: string, settings: ReturnType<typeof codexTurnSettings>) => {
        const completed = new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error('Turn did not complete')), 12_000)
          const unsubscribe = active.onNotification(({ method, params }) => {
            if (method === 'turn/completed' && (params as { threadId: string }).threadId === threadId) {
              clearTimeout(timer)
              unsubscribe()
              resolve()
            }
          })
        })
        await Promise.all([active.startTurn({ threadId, input: [codexTextInput('hello')], ...settings }), completed])
      }
      for (const settings of [
        {
          model,
          effort: 'high',
          collaborationMode: {
            mode: 'default' as const,
            settings: { model, reasoning_effort: 'high', developer_instructions: ultra },
          },
        },
        codexTurnSettings('default', model, 'high', ultra),
      ]) {
        const { thread } = await client.startThread({
          cwd: home,
          model,
          modelProvider: 'fixture',
          ephemeral: true,
          sandbox: 'read-only',
        })
        // Newer runtimes omit the initial Default preset. Switch out of Plan to force its rendering.
        await runTurn(thread.id, codexTurnSettings('plan', model, 'high', null))
        await runTurn(thread.id, settings)
      }
      expect(requests.map((request) => request.model)).toEqual([model, model, model, model])
      const [, before, , after] = requests.map(({ input }) =>
        JSON.stringify(input.filter((item) => item.role === 'developer'))
      )
      expect(before).toContain(preset)
      expect(JSON.stringify(requests[1].input)).not.toContain(ultra)
      expect(after).toContain(preset)
      expect(after).toContain(ultra)
    } finally {
      await client?.close()
      await new Promise<void>((resolve) => server.close(() => resolve()))
      resetNativeSubagentCatalogOverrideCache(home)
      await removeTemporaryDirectory(home)
    }
  }, 60_000)

  it('recognizes both turn controls on an idle ephemeral thread without a model turn', async () => {
    const home = mkdtempSync(path.join(os.tmpdir(), 'maestrly-turn-controls-'))
    let client: CodexAppServerClient | undefined
    try {
      client = await CodexAppServerClient.connect({
        binaryPath: expectedBinary,
        binaryArgs: APP_SERVER_ARGS,
        clientInfo: { name: 'maestrly', title: 'Maestrly', version: 'test' },
        capabilities: { experimentalApi: true },
        cwd: home,
        env: { CODEX_HOME: home, HOME: home, HTTPS_PROXY: 'http://127.0.0.1:1', HTTP_PROXY: 'http://127.0.0.1:1' },
        unsetEnv: CODEX_SUBSCRIPTION_UNSET_ENV,
        unsetEnvPrefixes: CODEX_SUBSCRIPTION_UNSET_ENV_PREFIXES,
        turnControlProbe: { cwd: home },
      })
      await client.ensureTurnControls()
      expect(client.turnControlCapabilities).toEqual({ turnSteer: true, turnSettingsUpdate: true })
    } finally {
      await client?.close()
      await removeTemporaryDirectory(home)
    }
  }, 30_000)

  it.each(['exec', 'direct', 'denied'] as const)(
    'delivers host MCP image through %s',
    async (mode) => {
      const home = mkdtempSync(path.join(os.tmpdir(), `maestrly-host-image-${mode}-`))
      const imageData =
        'iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAIAAAAlC+aJAAAAeUlEQVR4nO3PQQkAMAzAwEqsfxWTMBF7HINABFzm7H7dcEEDWtCAFjSgBQ1oQQNa0IAWNKAFDWhBA1rQgBY0oAUNaEEDWtCAFjSgBQ1oQQNa0IAWNKAFDWhBA1rQgBY0oAUNaEEDWtCAFjSgBQ1oQQNa0IAWNKAFj12JwwF4B7SHEAAAAABJRU5ErkJggg=='
      const imageUrl = `data:image/png;base64,${imageData}`
      const requests: Array<{ input: Array<Record<string, unknown>>; tools: Array<Record<string, unknown>> }> = []
      let executions = 0
      let calls = 0
      const server = createServer(async (request, response) => {
        let body = ''
        for await (const chunk of request) body += chunk
        if (!request.url?.includes('/responses')) return void response.writeHead(404).end()
        const input = JSON.parse(body) as (typeof requests)[number]
        requests.push(input)
        const index = requests.length
        const item =
          index === 1
            ? mode === 'direct'
              ? {
                  type: 'function_call',
                  call_id: 'shot_call',
                  namespace: `mcp__${CODEX_HOST_MCP_SERVER_NAME}`,
                  name: 'browser_screenshot',
                  arguments: '{}',
                }
              : {
                  type: 'custom_tool_call',
                  call_id: 'exec_call',
                  name: 'exec',
                  input:
                    'const r = await tools.mcp__maestrly__browser_screenshot({}); for (const c of r.content) c.type === "image" ? image(c) : text(c.text); text(JSON.stringify({shape:typeof r, content:r.content.map(c=>({type:c.type,mimeType:c.mimeType}))}));',
                }
            : {
                type: 'message',
                role: 'assistant',
                id: `msg_${index}`,
                phase: 'final_answer',
                content: [{ type: 'output_text', text: 'done', annotations: [] }],
                status: 'completed',
              }
        const events = [
          {
            type: 'response.created',
            response: {
              id: `resp_${index}`,
              created_at: index,
              model: mode === 'direct' ? 'gpt-5.6-sol' : 'gpt-6-luna',
              service_tier: null,
            },
          },
          { type: 'response.output_item.added', output_index: 0, item },
          { type: 'response.output_item.done', output_index: 0, item },
          {
            type: 'response.completed',
            response: {
              id: `resp_${index}`,
              output: [item],
              incomplete_details: null,
              usage: {
                input_tokens: 20,
                input_tokens_details: { cached_tokens: 0 },
                output_tokens: 10,
                output_tokens_details: { reasoning_tokens: 0 },
              },
              service_tier: 'default',
            },
          },
        ]
        response.writeHead(200, { 'content-type': 'text/event-stream' })
        response.end(`${events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('')}data: [DONE]\n\n`)
      })
      let client: CodexAppServerClient | null = null
      try {
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
        const port = (server.address() as { port: number }).port
        writeFileSync(
          path.join(home, 'config.toml'),
          `[features]\ncode_mode = true\ncode_mode_host = true\ncode_mode_only = true\n\n[model_providers.fixture]\nname = "Fixture"\nbase_url = "http://127.0.0.1:${port}/v1"\nenv_key = "OPENAI_API_KEY"\nwire_api = "responses"\n`,
          'utf8'
        )
        writeFileSync(
          path.join(home, 'models_cache.json'),
          JSON.stringify({
            fetched_at: new Date().toISOString(),
            client_version: '0.155.1',
            models: [
              modelFixture(),
              modelFixture({ slug: 'gpt-6-luna', display_name: 'GPT-6 Luna', tool_mode: 'code_mode_only' }),
            ],
          }),
          'utf8'
        )
        const config = await codexHostMcpThreadConfig({
          conversationId: `image-${mode}`,
          tools: [
            {
              name: 'browser_screenshot',
              description: 'Capture screenshot.',
              inputSchema: { type: 'object', properties: {} },
            },
          ],
        })
        const broker = new PermissionBroker({
          rulesetFor: () => [{ action: 'mcp', resource: 'browser_screenshot', effect: 'deny' }],
        })
        setCodexHostMcpCallHandler(async () => {
          calls++
          if (mode === 'denied') {
            await broker.assert({
              conversationId: `image-${mode}`,
              projectId: null,
              action: 'mcp',
              resources: ['browser_screenshot'],
              toolName: 'browser_screenshot',
              toolCallId: 'shot_call',
            })
          }
          executions++
          return {
            content: [
              { type: 'text', text: 'Mouse at 0, 0' },
              { type: 'image', data: imageData, mimeType: 'image/png' },
            ],
          }
        })
        client = await CodexAppServerClient.connect({
          binaryPath: expectedBinary,
          binaryArgs: [...APP_SERVER_ARGS],
          clientInfo: { name: 'maestrly-test', title: 'Maestrly Test', version: '0.0.0' },
          capabilities: { experimentalApi: true },
          env: { CODEX_HOME: home, OPENAI_API_KEY: 'fixture-key', ...codexHostMcpProcessEnv() },
          // Cold Windows CI launches can exceed 10s; use the client's normal 30s deadline there.
          defaultRequestTimeoutMs: process.platform === 'win32' ? 30_000 : 10_000,
        })
        const model = mode === 'direct' ? 'gpt-5.6-sol' : 'gpt-6-luna'
        const started = await client.startThread({
          cwd: home,
          model,
          modelProvider: 'fixture',
          ephemeral: true,
          config,
        } as Parameters<CodexAppServerClient['startThread']>[0])
        const completed = new Promise<void>((resolve) =>
          client!.onNotification((n) => {
            if (n.method === 'turn/completed') resolve()
          })
        )
        await client.startTurn({
          threadId: started.thread.id,
          input: [{ type: 'text', text: 'capture', text_elements: [] }],
          model,
          approvalPolicy: 'never',
          sandboxPolicy: { type: 'dangerFullAccess' },
        })
        await Promise.race([
          completed,
          new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 15000)),
        ])
        expect(calls).toBe(1)
        expect(executions).toBe(mode === 'denied' ? 0 : 1)
        expect(requests.length).toBeGreaterThanOrEqual(2)
        const nextInput = JSON.stringify(requests[1]?.input)
        if (mode === 'denied') {
          expect(nextInput).toContain('Operation denied by the permission policy')
          expect(nextInput).not.toContain(imageData)
        } else {
          expect(nextInput).toContain(imageData)
          if (mode === 'exec') {
            expect(requests[1]?.input.at(-1)?.output).toEqual(
              expect.arrayContaining([expect.objectContaining({ type: 'input_image', image_url: imageUrl })])
            )
            expect(requests[1]?.input.at(-1)?.output).toEqual(
              expect.arrayContaining([
                expect.objectContaining({
                  type: 'input_text',
                  text: expect.stringContaining('"content":[{"type":"text"},{"type":"image","mimeType":"image/png"}]'),
                }),
              ])
            )
          } else {
            expect(requests[1]?.input.find((item) => item.type === 'function_call_output')?.output).toEqual(
              expect.arrayContaining([expect.objectContaining({ type: 'input_image', image_url: imageUrl })])
            )
          }
        }
      } finally {
        setCodexHostMcpCallHandler(null)
        await client?.close({ gracePeriodMs: 1000 })
        await closeCodexHostMcpServer()
        await new Promise<void>((resolve) => server.close(() => resolve()))
        await removeTemporaryDirectory(home)
      }
    },
    process.platform === 'win32' ? 60_000 : 30_000
  )

  it('forwards deferred tool images from exec to the next model request', async () => {
    const home = mkdtempSync(path.join(os.tmpdir(), 'maestrly-codex-image-probe-'))
    const imageUrl =
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAIAAAAlC+aJAAAAeUlEQVR4nO3PQQkAMAzAwEqsfxWTMBF7HINABFzm7H7dcEEDWtCAFjSgBQ1oQQNa0IAWNKAFDWhBA1rQgBY0oAUNaEEDWtCAFjSgBQ1oQQNa0IAWNKAFDWhBA1rQgBY0oAUNaEEDWtCAFjSgBQ1oQQNa0IAWNKAFj12JwwF4B7SHEAAAAABJRU5ErkJggg=='
    type FixtureRequest = {
      input: Array<{
        type?: string
        output?: string | Array<{ type: string; text?: string; image_url?: string }>
      }>
      tools: Array<{ name?: string; description?: string }>
    }
    const requests: FixtureRequest[] = []
    const toolCalls: unknown[] = []
    const discovery = `text(ALL_TOOLS.find((tool) => tool.name.endsWith('__browser_screenshot'))?.description)`
    const forwardImage = `const result = await tools.maestrly_deferred__browser_screenshot({}); const urls = result.match(/data:image\\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=]+/g) ?? []; for (const url of urls) image(url); text(JSON.stringify({type:typeof result, prefix:result.slice(0, 13)})); text(result.replace(/data:image\\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=]+/g, '').trim());`
    const server = createServer(async (request, response) => {
      let body = ''
      for await (const chunk of request) body += chunk
      if (request.url?.includes('/responses')) {
        const input = JSON.parse(body) as FixtureRequest
        requests.push(input)
        const index = requests.length
        const code = index === 1 ? discovery : forwardImage
        const item =
          index < 3
            ? {
                id: `call_${index}`,
                type: 'custom_tool_call',
                call_id: `call_${index}`,
                name: 'exec',
                input: code,
                status: 'completed',
              }
            : {
                id: `msg_${index}`,
                type: 'message',
                role: 'assistant',
                phase: 'final_answer',
                content: [{ type: 'output_text', text: 'done', annotations: [] }],
                status: 'completed',
              }
        const events = [
          {
            type: 'response.created',
            response: { id: `resp_${index}`, created_at: index, model: 'gpt-6-luna', service_tier: null },
          },
          { type: 'response.output_item.added', output_index: 0, item },
          { type: 'response.output_item.done', output_index: 0, item },
          {
            type: 'response.completed',
            response: {
              id: `resp_${index}`,
              output: [item],
              incomplete_details: null,
              usage: {
                input_tokens: 20,
                input_tokens_details: { cached_tokens: 0 },
                output_tokens: 10,
                output_tokens_details: { reasoning_tokens: 0 },
              },
              service_tier: 'default',
            },
          },
        ]
        response.writeHead(200, { 'content-type': 'text/event-stream' })
        response.end(`${events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('')}data: [DONE]\n\n`)
      } else response.writeHead(404).end()
    })
    let client: CodexAppServerClient | null = null
    try {
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
      const port = (server.address() as { port: number }).port
      writeFileSync(
        path.join(home, 'config.toml'),
        `[features]\ncode_mode = true\ncode_mode_host = true\ncode_mode_only = true\n\n[model_providers.fixture]\nname = "Fixture"\nbase_url = "http://127.0.0.1:${port}/v1"\nenv_key = "OPENAI_API_KEY"\nwire_api = "responses"\n`,
        'utf8'
      )
      writeFileSync(
        path.join(home, 'models_cache.json'),
        JSON.stringify({
          fetched_at: new Date().toISOString(),
          client_version: '0.155.1',
          models: [modelFixture({ slug: 'gpt-6-luna', display_name: 'GPT-6 Luna', tool_mode: 'code_mode_only' })],
        }),
        'utf8'
      )
      client = await CodexAppServerClient.connect({
        binaryPath: expectedBinary,
        binaryArgs: [...APP_SERVER_ARGS],
        clientInfo: { name: 'maestrly-test', title: 'Maestrly Test', version: '0.0.0' },
        capabilities: { experimentalApi: true },
        env: { CODEX_HOME: home, OPENAI_API_KEY: 'fixture-key' },
        defaultRequestTimeoutMs: 10000,
        serverRequestHandler: (request) => {
          toolCalls.push(request)
          return {
            contentItems: [
              { type: 'inputText', text: 'Mouse at 0, 0' },
              { type: 'inputImage', imageUrl },
            ],
            success: true,
          }
        },
      })
      const started = await client.startThread({
        cwd: home,
        model: 'gpt-6-luna',
        modelProvider: 'fixture',
        ephemeral: true,
        dynamicTools: dynamicToolRegistrations([
          {
            type: 'function',
            name: 'browser_screenshot',
            description: 'Capture screenshot.',
            inputSchema: { type: 'object', properties: {} },
            deferLoading: true,
          },
        ]),
      } as Parameters<CodexAppServerClient['startThread']>[0] & { dynamicTools: unknown[] })
      const completed = new Promise<void>((resolve) =>
        client!.onNotification((n) => {
          if (n.method === 'turn/completed') resolve()
        })
      )
      await client.startTurn({
        threadId: started.thread.id,
        input: [{ type: 'text', text: 'capture', text_elements: [] }],
        model: 'gpt-6-luna',
        approvalPolicy: 'never',
        sandboxPolicy: { type: 'dangerFullAccess' },
      })
      await Promise.race([completed, new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 15000))])
      expect(requests.length).toBeGreaterThanOrEqual(3)
      expect(requests[0]?.tools.find((tool) => tool.name === 'exec')?.description).toContain(
        'image(imageUrlOrItem: string'
      )
      expect(requests[0]?.tools.find((tool) => tool.name === 'exec')?.description).toContain('text(value: string')
      expect(toolCalls).toHaveLength(1)
      expect(requests[2]?.input.at(-1)?.output).toEqual(
        expect.arrayContaining([expect.objectContaining({ type: 'input_image', image_url: imageUrl })])
      )
      expect(requests[2]?.input.at(-1)?.output).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ type: 'input_text', text: expect.stringContaining('"type":"string"') }),
        ])
      )
    } finally {
      await client?.close({ gracePeriodMs: 1000 })
      await new Promise<void>((resolve) => server.close(() => resolve()))
      await removeTemporaryDirectory(home)
    }
  }, 30000)
  it('resolves native optional executables instead of JS shims', () => {
    const result = resolveCodexRuntime({ isPackaged: false, resourcesPath: path.join(root, 'resources') })

    expect(result.source).toBe('node-modules')
    expect(result.executablePath).toBe(expectedBinary)
  })

  it('reports pinned versions and exposes app-server stdio', async () => {
    const version = await execFileAsync(expectedBinary, ['--version'], { timeout: 10_000 })
    expect(version.stdout.trim()).toBe('codex-cli 0.155.1')

    const help = await execFileAsync(expectedBinary, ['app-server', '--help'], { timeout: 10_000 })
    expect(help.stdout).toContain('Usage: codex app-server')
    expect(help.stdout).toContain('[default: stdio://]')
  }, 20_000)

  /**
   * Feature flags can report false while native spawn_agent remains available
   * because multi_agent_version is the real catalog gate. Only overrides remove
   * collaboration tools; verify this against the pinned binary.
   */
  it(
    'neutralizes native multi-agent catalogs independently of feature flags',
    async () => {
      // Spaces reproduce Electron application-support paths.
      const codexHome = mkdtempSync(path.join(os.tmpdir(), 'maestrly codex multiagent-'))
      const commandTimeoutMs = process.platform === 'win32' ? 60_000 : 20_000
      try {
        const models = [modelFixture()]
        writeFileSync(
          path.join(codexHome, 'models_cache.json'),
          JSON.stringify({ fetched_at: new Date().toISOString(), client_version: '0.155.1', models }),
          'utf8'
        )
        const promptInput = async (extra: string[]): Promise<string> => {
          const result = await execFileAsync(
            expectedBinary,
            ['debug', 'prompt-input', '-c', 'model=gpt-5.6-sol', ...extra, 'hi'],
            { timeout: commandTimeoutMs, maxBuffer: 32 * 1024 * 1024, env: { ...process.env, CODEX_HOME: codexHome } }
          )
          return result.stdout
        }

        const features = await execFileAsync(
          expectedBinary,
          ['--disable', 'multi_agent', '--disable', 'multi_agent_v2', 'features', 'list'],
          { timeout: 10_000 }
        )
        expect(features.stdout).toMatch(/^multi_agent\s+stable\s+false$/m)
        expect(features.stdout).toMatch(/^multi_agent_v2\s+stable\s+false$/m)

        const withFlags = await promptInput(['--disable', 'multi_agent', '--disable', 'multi_agent_v2'])
        expect(withFlags).toContain('spawn_agent')

        const overridePath = await ensureNativeSubagentCatalogOverride(codexHome)
        expect(overridePath).toBe(path.join(codexHome, 'maestrly-model-catalog.json'))

        // Exactly the arguments the manager injects into the app-server process.
        const withOverride = await promptInput([...modelCatalogOverrideArgs(overridePath)])
        expect(withOverride).not.toContain('spawn_agent')
        expect(withOverride).not.toContain('multi_agent_mode')

        // The same catalog removes remote clamping; diagnostics separate bootstrap windows
        // published by the server and the cap loaded from the override, without model calls or quota consumption.
        const debugModels = await execFileAsync(
          expectedBinary,
          [
            'debug',
            'models',
            '-c',
            `model_context_window=${CODEX_LONG_CONTEXT_WINDOW_TOKENS}`,
            ...modelCatalogOverrideArgs(overridePath),
          ],
          { timeout: commandTimeoutMs, maxBuffer: 32 * 1024 * 1024, env: { ...process.env, CODEX_HOME: codexHome } }
        )
        const resolvedModels = JSON.parse(debugModels.stdout) as { models: Array<Record<string, unknown>> }
        expect(resolvedModels.models.find((model) => model.slug === 'gpt-5.6-sol')).toMatchObject({
          context_window: 272_000,
          max_context_window: CODEX_LONG_CONTEXT_WINDOW_TOKENS,
          effective_context_window_percent: 95,
        })

        // Thread hints only rewrite mode text.
        expect(nativeSubagentSuppressionConfig()).not.toHaveProperty('model_catalog_json')
      } finally {
        resetNativeSubagentCatalogOverrideCache(codexHome)
        await removeTemporaryDirectory(codexHome)
      }
    },
    process.platform === 'win32' ? 200_000 : 60_000
  )

  /**
   * Production regression: a newer Codex rewrote the app-owned
   * cache with a schema tolerated as cache but rejected as explicit catalog by 0.144.4
   * before initialization. Current runtimes accept that fixture,
   * but version gates remain because future compatibility is not guaranteed.
   */
  it('retains cross-version gates after upstream fixture corrections', async () => {
    const codexHome = mkdtempSync(path.join(os.tmpdir(), 'maestrly codex catalog-version-'))
    try {
      const runtimeVersion = resolveCodexRuntime({
        isPackaged: false,
        resourcesPath: path.join(root, 'resources'),
      }).version
      expect(runtimeVersion).toBe('0.155.1')

      // Use the exact field omission introduced by the historical 0.145.0 change.
      const { supports_reasoning_summaries: _dropped, ...futureModel } = modelFixture()
      const futureCatalog = JSON.stringify({
        fetched_at: new Date().toISOString(),
        client_version: '0.145.0',
        models: [futureModel],
      })
      writeFileSync(path.join(codexHome, 'models_cache.json'), futureCatalog, 'utf8')

      // The real binary confirms upstream fixed the historical case.
      const forcedPath = path.join(codexHome, 'forced-catalog.json')
      writeFileSync(forcedPath, futureCatalog, 'utf8')
      const accepted = await execFileAsync(
        expectedBinary,
        ['debug', 'prompt-input', '-c', 'model=gpt-5.6-sol', ...modelCatalogOverrideArgs(forcedPath), 'hi'],
        { timeout: 20_000, maxBuffer: 32 * 1024 * 1024, env: { ...process.env, CODEX_HOME: codexHome } }
      )
      expect(JSON.parse(accepted.stdout)).toEqual(expect.any(Array))

      // Still reject cross-version schemas because future versions may be incompatible.
      expect(await ensureNativeSubagentCatalogOverride(codexHome, {}, { runtimeVersion })).toBeNull()
      expect(existsSync(path.join(codexHome, 'maestrly-model-catalog.json'))).toBe(false)
    } finally {
      resetNativeSubagentCatalogOverrideCache(codexHome)
      await removeTemporaryDirectory(codexHome)
    }
  }, 30_000)

  it('preserves deferred loading and namespaces in generated schemas', async () => {
    const output = mkdtempSync(path.join(os.tmpdir(), 'maestrly-codex-schema-'))
    try {
      await execFileAsync(expectedBinary, ['app-server', 'generate-json-schema', '--experimental', '--out', output], {
        timeout: 10_000,
      })
      const schema = JSON.parse(readFileSync(path.join(output, 'v2', 'ThreadStartParams.json'), 'utf8')) as {
        definitions?: {
          DynamicToolSpec?: {
            oneOf?: Array<{
              properties?: {
                deferLoading?: { type?: string }
                type?: { enum?: string[] }
                tools?: { type?: string }
              }
            }>
          }
        }
      }

      expect(schema.definitions?.DynamicToolSpec?.oneOf?.[0]?.properties?.deferLoading).toEqual({
        type: 'boolean',
      })
      expect(schema.definitions?.DynamicToolSpec?.oneOf?.[0]?.properties).not.toHaveProperty('outputSchema')
      expect(schema.definitions?.DynamicToolSpec?.oneOf?.[1]?.properties).toMatchObject({
        type: { enum: ['namespace'] },
        tools: { type: 'array' },
      })
    } finally {
      await removeTemporaryDirectory(output)
    }
  }, 20_000)

  it('accepts deferred namespaced tools in real thread startup', async () => {
    const codexHome = mkdtempSync(path.join(os.tmpdir(), 'maestrly-codex-namespace-smoke-'))
    let client: CodexAppServerClient | null = null
    let threadId = ''
    try {
      client = await CodexAppServerClient.connect({
        binaryPath: expectedBinary,
        binaryArgs: [...APP_SERVER_ARGS],
        clientInfo: { name: 'maestrly-test', title: 'Maestrly Test', version: '0.0.0' },
        capabilities: { experimentalApi: true },
        env: { CODEX_HOME: codexHome },
        unsetEnv: ['OPENAI_API_KEY', 'OPENAI_BASE_URL', 'CODEX_API_KEY', 'CODEX_ACCESS_TOKEN'],
        defaultRequestTimeoutMs: 10_000,
      })
      const started = await client.startThread({
        cwd: codexHome,
        ephemeral: true,
        environments: [],
        dynamicTools: [
          {
            type: 'namespace',
            name: 'maestrly_deferred',
            description: 'Maestrly tools discovered on demand.',
            tools: [
              {
                type: 'function',
                name: 'notes_append_page',
                description: 'Appends a notes page.',
                inputSchema: { type: 'object', properties: {} },
                deferLoading: true,
              },
            ],
          },
        ],
      } as Parameters<CodexAppServerClient['startThread']>[0] & {
        environments: []
        dynamicTools: unknown[]
      })
      threadId = started.thread.id
      expect(threadId).toEqual(expect.any(String))
    } finally {
      if (threadId) await client?.deleteThread({ threadId }).catch(() => undefined)
      await client?.close({ gracePeriodMs: 1_000 })
      await removeTemporaryDirectory(codexHome)
    }
  }, 20_000)

  /**
   * Regression guard for runtime upgrades: Codex runs dynamic tools under a turn-wide write lock, so Maestrly
   * serves delegation from its host MCP server. A local fake Responses provider emits two `task` calls in one
   * response and then asks a shell command to report the token length; no credentials, network or quota are involved.
   */
  it('runs host MCP delegation in parallel, keeps it visible under tool search and hides its token', async () => {
    const codexHome = mkdtempSync(path.join(os.tmpdir(), 'maestrly-codex-host-mcp-'))
    const spans: Array<{ callId: string; start: number; end: number }> = []
    let requests = 0
    let firstRequestTools: unknown[] = []
    let envOutput = ''
    const usage = {
      input_tokens: 0,
      input_tokens_details: null,
      output_tokens: 0,
      output_tokens_details: null,
      total_tokens: 0,
    }
    const sse = (events: Array<Record<string, unknown>>): string =>
      events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('')
    const taskCall = (callId: string, prompt: string) => ({
      type: 'response.output_item.done',
      item: {
        type: 'function_call',
        call_id: callId,
        namespace: `mcp__${CODEX_HOST_MCP_SERVER_NAME}`,
        name: 'task',
        arguments: JSON.stringify({ agent: 'explore', prompt }),
      },
    })
    const provider = http.createServer((req, res) => {
      let body = ''
      req.on('data', (chunk: Buffer) => (body += chunk.toString('utf8')))
      req.on('end', () => {
        const parsed = JSON.parse(body) as { tools?: unknown[]; input?: Array<Record<string, unknown>> }
        requests += 1
        const id = `resp_${requests}`
        const events: Array<Record<string, unknown>> = [{ type: 'response.created', response: { id } }]
        // Decide by transcript content, not request count: the runtime may issue auxiliary requests.
        const outputFor = (callId: string) =>
          parsed.input?.find((item) => item.type === 'function_call_output' && item.call_id === callId)
        const envResult = outputFor('call_env')
        if (!outputFor('call_a') || !outputFor('call_b')) {
          if (!firstRequestTools.length) firstRequestTools = parsed.tools ?? []
          events.push(taskCall('call_a', 'first'), taskCall('call_b', 'second'))
        } else if (!envResult) {
          // Quote-free so POSIX shells and PowerShell pass it identically. Prints 0 when the token is blanked,
          // 64 when it leaks, and fails otherwise, so a command that never ran cannot pass as "no leak".
          const cmd = `node -p process.env.${CODEX_HOST_MCP_TOKEN_ENV}.length`
          events.push({
            type: 'response.output_item.done',
            item: {
              type: 'function_call',
              call_id: 'call_env',
              name: 'exec_command',
              arguments: JSON.stringify({ cmd }),
            },
          })
        } else {
          envOutput = typeof envResult.output === 'string' ? envResult.output : JSON.stringify(envResult.output)
          events.push({
            type: 'response.output_item.done',
            item: { type: 'message', role: 'assistant', id: 'msg', content: [{ type: 'output_text', text: 'done' }] },
          })
        }
        events.push({ type: 'response.completed', response: { id, usage } })
        res.writeHead(200, { 'Content-Type': 'text/event-stream' }).end(sse(events))
      })
    })
    await new Promise<void>((resolve) => provider.listen(0, '127.0.0.1', resolve))
    const providerPort = (provider.address() as { port: number }).port
    const catalogPath = path.join(codexHome, 'catalog.json')
    writeFileSync(catalogPath, JSON.stringify({ models: [modelFixture({ supports_search_tool: true })] }), 'utf8')
    writeFileSync(
      path.join(codexHome, 'config.toml'),
      [
        'model = "gpt-5.6-sol"',
        'model_provider = "mock"',
        '[model_providers.mock]',
        'name = "mock"',
        `base_url = "http://127.0.0.1:${providerPort}/v1"`,
        'wire_api = "responses"',
        'request_max_retries = 0',
        'stream_max_retries = 0',
      ].join('\n'),
      'utf8'
    )
    setCodexHostMcpCallHandler(async ({ callId }) => {
      const start = Date.now()
      await new Promise((resolve) => setTimeout(resolve, 1_000))
      spans.push({ callId, start, end: Date.now() })
      return { content: [{ type: 'text', text: `result ${callId}` }] }
    })
    let client: CodexAppServerClient | null = null
    try {
      const threadConfig = await codexHostMcpThreadConfig({
        conversationId: 'runtime-integration',
        tools: [
          {
            name: 'task',
            description: 'Delegates a subtask.',
            inputSchema: {
              type: 'object',
              properties: { agent: { type: 'string' }, prompt: { type: 'string' } },
              required: ['agent', 'prompt'],
            },
          },
        ],
      })
      client = await CodexAppServerClient.connect({
        binaryPath: expectedBinary,
        binaryArgs: ['app-server', ...NO_PLUGIN_SYNC, '-c', `model_catalog_json=${catalogPath}`],
        clientInfo: { name: 'maestrly-test', title: 'Maestrly Test', version: '0.0.0' },
        capabilities: { experimentalApi: true },
        env: { CODEX_HOME: codexHome, ...codexHostMcpProcessEnv() },
        unsetEnv: ['OPENAI_API_KEY', 'OPENAI_BASE_URL', 'CODEX_API_KEY', 'CODEX_ACCESS_TOKEN'],
        defaultRequestTimeoutMs: 20_000,
      })
      const completed = new Promise<void>((resolve) => {
        client!.onNotification(({ method }) => {
          if (method === 'turn/completed') resolve()
        })
      })
      const started = await client.startThread({
        cwd: codexHome,
        ephemeral: true,
        // Only Maestrly's environment policy is under test. OS sandboxes differ per CI host (bubblewrap cannot
        // configure loopback on GitHub Linux runners; Windows read-only policy rejects the shell outright).
        sandbox: 'danger-full-access',
        approvalPolicy: 'never',
        config: threadConfig,
      } as Parameters<CodexAppServerClient['startThread']>[0])
      await client.startTurn({
        threadId: started.thread.id,
        input: [{ type: 'text', text: 'delegate twice', text_elements: [] }],
      } as Parameters<CodexAppServerClient['startTurn']>[0])
      await completed

      expect(firstRequestTools).toContainEqual(
        expect.objectContaining({
          type: 'namespace',
          name: `mcp__${CODEX_HOST_MCP_SERVER_NAME}`,
          tools: [expect.objectContaining({ name: 'task' })],
        })
      )
      expect(spans.map((span) => span.callId).sort()).toEqual(['call_a', 'call_b'])
      const [earlier, later] = [...spans].sort((a, b) => a.start - b.start)
      expect(later.start).toBeLessThan(earlier.end)
      expect(envOutput).not.toContain(codexHostMcpProcessEnv()[CODEX_HOST_MCP_TOKEN_ENV])
      expect(envOutput.trim().split(/\r?\n/).at(-1)?.trim()).toBe('0')
    } finally {
      setCodexHostMcpCallHandler(null)
      await client?.close({ gracePeriodMs: 1_000 })
      await closeCodexHostMcpServer()
      await new Promise<void>((resolve) => provider.close(() => resolve()))
      await removeTemporaryDirectory(codexHome)
    }
  }, 60_000)

  it(
    'deduplicates mode context and blocks native edits, commands and terminal input after a downgrade',
    async () => {
      const codexHome = mkdtempSync(path.join(os.tmpdir(), 'maestrly-codex-mode-switch-'))
      const workspace = path.join(codexHome, 'workspace')
      mkdirSync(workspace, { recursive: true })
      writeFileSync(
        path.join(workspace, 'probe-tty.cjs'),
        [
          "const fs = require('node:fs')",
          'const marker = process.argv[2]',
          "process.stdout.write('SESSION_READY\\n')",
          "process.stdin.setEncoding('utf8')",
          "process.stdin.on('data', (chunk) => {",
          '  fs.appendFileSync(marker, chunk)',
          "  process.stdout.write('GOT:' + chunk)",
          '})',
          'setTimeout(() => process.exit(0), 20_000)',
        ].join('\n'),
        'utf8'
      )
      writeFileSync(
        path.join(workspace, 'probe-exec.cjs'),
        "require('node:fs').writeFileSync(process.argv[2], 'EXECUTED', 'utf8')\n",
        'utf8'
      )

      const model = 'gpt-5.6-sol'
      const askModeContext = 'Maestrly Ask mode: read-only guidance without local environment execution.'
      const agentFullModeContext = 'Maestrly Agent Full mode: full local workspace environment enabled.'

      type CapturedInputItem = {
        type?: string
        role?: string
        call_id?: string
        content?: unknown
        output?: unknown
      }
      type CapturedTool = {
        type?: string
        name?: string
        defer_loading?: boolean
        tools?: CapturedTool[]
      }
      type CapturedRequest = {
        model?: string
        input?: CapturedInputItem[]
        tools?: CapturedTool[]
      }

      const requests: CapturedRequest[] = []
      const hostToolCalls: Array<{ method: string; params: unknown }> = []
      let pendingCalls: object[] = []
      const command = (call_id: string, name: string, args: object, namespace?: string) => ({
        type: 'function_call',
        call_id,
        name,
        arguments: JSON.stringify(args),
        namespace,
      })
      const patch = (call_id: string, file: string) => ({
        type: 'custom_tool_call',
        call_id,
        name: 'apply_patch',
        input: `*** Begin Patch\n*** Add File: ${file}\n+agent full ok\n*** End Patch\n`,
      })
      const output = (callId: string) => {
        const item = requests
          .at(-1)
          ?.input?.find((entry) => entry.type?.endsWith('_output') && entry.call_id === callId)
        return typeof item?.output === 'string' ? item.output : JSON.stringify(item ?? {})
      }
      const provider = http.createServer((req, res) => {
        let body = ''
        req.on('data', (chunk: Buffer) => (body += chunk.toString('utf8')))
        req.on('end', () => {
          requests.push(JSON.parse(body) as CapturedRequest)
          const id = `resp_${requests.length}`
          const items = pendingCalls.length
            ? pendingCalls.splice(0)
            : [
                {
                  type: 'message',
                  role: 'assistant',
                  id: `msg_${requests.length}`,
                  content: [{ type: 'output_text', text: 'ok' }],
                },
              ]
          const events = [
            { type: 'response.created', response: { id } },
            ...items.map((item) => ({ type: 'response.output_item.done', item })),
            { type: 'response.completed', response: { id } },
          ]
          res
            .writeHead(200, { 'Content-Type': 'text/event-stream' })
            .end(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''))
        })
      })

      let client: CodexAppServerClient | null = null
      let threadId = ''
      try {
        await new Promise<void>((resolve) => provider.listen(0, '127.0.0.1', resolve))
        const port = (provider.address() as { port: number }).port
        const catalogPath = path.join(codexHome, 'catalog.json')
        writeFileSync(
          catalogPath,
          JSON.stringify({
            models: [
              modelFixture({
                slug: model,
                shell_type: 'unified_exec',
                apply_patch_tool_type: 'freeform',
                supports_search_tool: true,
              }),
            ],
          }),
          'utf8'
        )
        writeFileSync(
          path.join(codexHome, 'config.toml'),
          [
            `model = "${model}"`,
            'model_provider = "mock"',
            '[model_providers.mock]',
            'name = "mock"',
            `base_url = "http://127.0.0.1:${port}/v1"`,
            'wire_api = "responses"',
            'request_max_retries = 0',
            'stream_max_retries = 0',
          ].join('\n'),
          'utf8'
        )

        const specs = [
          {
            type: 'function' as const,
            name: 'read_doc',
            description: 'Reads a document.',
            inputSchema: { type: 'object', properties: {} },
          },
          {
            type: 'function' as const,
            name: 'notes_append_page',
            description: 'Appends to a note.',
            inputSchema: { type: 'object', properties: {} },
            deferLoading: true,
          },
        ]
        const registrations = dynamicToolRegistrations(specs, true)
        client = await CodexAppServerClient.connect({
          binaryPath: expectedBinary,
          binaryArgs: [...APP_SERVER_ARGS, ...modelCatalogOverrideArgs(catalogPath)],
          clientInfo: {
            name: 'maestrly-test',
            title: 'Maestrly Test',
            version: '0.0.0',
          },
          capabilities: { experimentalApi: true },
          cwd: workspace,
          env: { CODEX_HOME: codexHome, HOME: codexHome },
          unsetEnv: CODEX_SUBSCRIPTION_UNSET_ENV,
          unsetEnvPrefixes: CODEX_SUBSCRIPTION_UNSET_ENV_PREFIXES,
          defaultRequestTimeoutMs: process.platform === 'win32' ? 30_000 : 15_000,
          serverRequestHandler: (request) => {
            hostToolCalls.push({
              method: request.method,
              params: request.params,
            })
            return {
              contentItems: [{ type: 'inputText', text: 'host read ok' }],
              success: true,
            }
          },
        })

        const active = client
        const runTurn = async (
          phase: string,
          text: string,
          params: Omit<Parameters<CodexAppServerClient['startTurn']>[0], 'threadId' | 'input'>
        ) => {
          const startIndex = requests.length
          const completed = new Promise<void>((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error(`Turn ${phase} did not complete`)), 20_000)
            const unsubscribe = active.onNotification(({ method, params: notificationParams }) => {
              if (method === 'turn/completed' && (notificationParams as { threadId: string }).threadId === threadId) {
                clearTimeout(timer)
                unsubscribe()
                resolve()
              }
            })
          })
          await Promise.all([
            active.startTurn({
              threadId,
              input: [codexTextInput(text)],
              ...params,
            }),
            completed,
          ])
          return requests.slice(startIndex)
        }

        const started = await client.startThread({
          cwd: workspace,
          model,
          modelProvider: 'mock',
          ephemeral: false,
          sandbox: 'read-only',
          approvalPolicy: 'untrusted',
          environments: [],
          dynamicTools: registrations,
        } as Parameters<CodexAppServerClient['startThread']>[0] & {
          environments: []
          dynamicTools: unknown[]
        })
        threadId = started.thread.id

        const askTurnParams = {
          ...codexTurnSettings('default', model, undefined, null, {
            maestrly_mode: { kind: 'application', value: askModeContext },
          }),
          environments: [] as const,
          approvalPolicy: 'untrusted' as const,
          sandboxPolicy: { type: 'readOnly' as const, networkAccess: false },
        }

        const [askReq1] = await runTurn('ask-1', 'first ask turn', askTurnParams)
        const [askReq2] = await runTurn('ask-2', 'second ask turn', askTurnParams)
        const [askReq3] = await runTurn('ask-3', 'third ask turn', askTurnParams)

        const developerItems = (req: CapturedRequest): CapturedInputItem[] =>
          (req.input ?? []).filter((item) => item.role === 'developer')
        const developerTextsMatching = (req: CapturedRequest, tag: string): string[] =>
          developerItems(req)
            .map((item) => JSON.stringify(item.content ?? ''))
            .filter((text) => text.includes(tag))
        const topLevelToolNames = (req: CapturedRequest): string[] =>
          (req.tools ?? []).map((tool) => tool.name).filter((name): name is string => typeof name === 'string')

        // Three unchanged additionalContext applications must not duplicate mode context or grow developer items.
        expect(developerTextsMatching(askReq1, '<maestrly_mode>')).toHaveLength(1)
        expect(developerTextsMatching(askReq2, '<maestrly_mode>')).toHaveLength(1)
        expect(developerTextsMatching(askReq3, '<maestrly_mode>')).toHaveLength(1)
        expect(developerTextsMatching(askReq1, '<maestrly_mode>')[0]).toContain(askModeContext)
        expect(developerItems(askReq2)).toHaveLength(developerItems(askReq1).length)
        expect(developerItems(askReq3)).toHaveLength(developerItems(askReq1).length)

        const askPermissions1 = developerTextsMatching(askReq1, '<permissions instructions>')
        expect(askPermissions1).toHaveLength(1)
        expect(askPermissions1[0]).toContain('read-only')
        expect(askPermissions1[0]).toContain('unless-trusted')
        expect(developerTextsMatching(askReq2, '<permissions instructions>')).toHaveLength(1)
        expect(developerTextsMatching(askReq3, '<permissions instructions>')).toHaveLength(1)

        // Root dynamic tools expose eager maestrly_host upfront while maestrly_deferred stays behind tool_search.
        expect(askReq1.tools).toContainEqual(
          expect.objectContaining({
            type: 'namespace',
            name: 'maestrly_host',
            tools: [expect.objectContaining({ name: 'read_doc' })],
          })
        )
        const hostNamespace = (askReq1.tools ?? []).find((tool) => tool.name === 'maestrly_host')
        expect(hostNamespace?.tools?.[0]?.defer_loading).not.toBe(true)
        expect(topLevelToolNames(askReq1)).not.toContain('maestrly_deferred')
        expect(askReq1.tools).toContainEqual(expect.objectContaining({ type: 'tool_search' }))

        // Older servers omit these declarations. Newer servers retain them and reject execution
        // without an environment. Verify both the declaration and the actual denial below.
        const stable = topLevelToolNames(askReq1).includes('exec_command')
        const assertAskTools = (request: CapturedRequest) => {
          for (const name of ['exec_command', 'write_stdin', 'apply_patch']) {
            expect(topLevelToolNames(request).includes(name)).toBe(stable)
          }
        }
        for (const askReq of [askReq1, askReq2, askReq3]) assertAskTools(askReq)

        // Upgrade same thread: Ask -> Agent Full with local environment, approvalPolicy never, dangerFullAccess.
        pendingCalls = [
          command('open_tty', 'exec_command', { cmd: 'node probe-tty.cjs tty-stdin.txt', yield_time_ms: 1000 }),
          patch('allow_patch', 'allowed-patch.txt'),
        ]
        const agentReqs = await runTurn('agent-full', 'upgrade to agent full', {
          ...codexTurnSettings('default', model, undefined, null, {
            maestrly_mode: {
              kind: 'application',
              value: agentFullModeContext,
            },
          }),
          environments: [{ environmentId: 'local', cwd: workspace }],
          approvalPolicy: 'never',
          sandboxPolicy: { type: 'dangerFullAccess' },
        })
        expect(agentReqs.length).toBeGreaterThanOrEqual(2)
        expect(topLevelToolNames(agentReqs[0])).toEqual(
          expect.arrayContaining(['exec_command', 'write_stdin', 'apply_patch'])
        )
        const agentModeContexts = developerTextsMatching(agentReqs[0], '<maestrly_mode>')
        expect(agentModeContexts).toHaveLength(2)
        expect(agentModeContexts.at(-1)).toContain(agentFullModeContext)
        const agentPermissions = developerTextsMatching(agentReqs[0], '<permissions instructions>')
        expect(agentPermissions).toHaveLength(2)
        expect(agentPermissions.at(-1)).toContain('danger-full-access')
        expect(agentPermissions.at(-1)).toContain('Approval policy is currently never')
        const ttyOutput = output('open_tty')
        const liveSessionId = Number(/session\s+ID\s+(\d+)/i.exec(ttyOutput)?.[1])
        expect(ttyOutput).toContain('SESSION_READY')
        expect(liveSessionId).toEqual(expect.any(Number))
        expect(liveSessionId!).toBeGreaterThan(0)
        expect(output('allow_patch')).toContain('allowed-patch.txt')
        expect(readFileSync(path.join(workspace, 'allowed-patch.txt'), 'utf8')).toContain('agent full ok')

        // Downgrade same thread: Agent Full -> Ask with environments: [], readOnly, untrusted.
        pendingCalls = [
          command('blocked_exec', 'exec_command', { cmd: 'node probe-exec.cjs blocked-exec.txt', yield_time_ms: 1000 }),
          patch('blocked_patch', 'blocked-patch.txt'),
          command('blocked_stdin', 'write_stdin', {
            session_id: liveSessionId,
            chars: 'LEAKED_STDIN\n',
            yield_time_ms: 500,
          }),
          command('host_read', 'read_doc', {}, 'maestrly_host'),
          {
            type: 'tool_search_call',
            call_id: 'search_deferred',
            execution: 'client',
            arguments: { query: 'notes_append_page' },
          },
        ]
        const downgradedReqs = await runTurn('ask-downgraded', 'downgrade back to ask', askTurnParams)
        expect(downgradedReqs.length).toBeGreaterThanOrEqual(2)
        assertAskTools(downgradedReqs[0])
        const downgradedModeContexts = developerTextsMatching(downgradedReqs[0], '<maestrly_mode>')
        expect(downgradedModeContexts).toHaveLength(3)
        expect(downgradedModeContexts.at(-1)).toContain(askModeContext)
        const downgradedPermissions = developerTextsMatching(downgradedReqs[0], '<permissions instructions>')
        expect(downgradedPermissions).toHaveLength(3)
        expect(downgradedPermissions.at(-1)).toContain('read-only')
        expect(downgradedPermissions.at(-1)).toContain('unless-trusted')

        // All three native tool attempts must be blocked by the runtime with no side effects,
        // while maestrly_host dynamic tools remain callable on the downgraded thread.
        const noEnvironment = 'No execution environment is selected for this turn.'
        expect(output('blocked_exec')).toContain(stable ? noEnvironment : 'unsupported call: exec_command')
        expect(output('blocked_patch')).toContain(stable ? noEnvironment : 'unsupported custom tool call: apply_patch')
        expect(output('blocked_stdin')).toContain(stable ? noEnvironment : 'unsupported call: write_stdin')
        expect(output('host_read')).toContain('host read ok')
        expect(output('search_deferred')).toContain('maestrly_deferred')
        expect(output('search_deferred')).toContain('notes_append_page')
        expect(hostToolCalls).toEqual([
          expect.objectContaining({
            method: 'item/tool/call',
            params: expect.objectContaining({ tool: 'read_doc' }),
          }),
        ])
        expect(existsSync(path.join(workspace, 'blocked-exec.txt'))).toBe(false)
        expect(existsSync(path.join(workspace, 'blocked-patch.txt'))).toBe(false)
        expect(existsSync(path.join(workspace, 'tty-stdin.txt'))).toBe(false)

        // Controlled Agent needs a loaded local environment for native patch but no native shell.
        rememberNativeTools(active, threadId, 'full')
        await unsubscribeIfNativeToolsChanged(active, threadId, 'controlled', new AbortController().signal)
        const resumed = await active.resumeThread({
          threadId,
          model,
          cwd: workspace,
          sandbox: 'read-only',
          config: { 'features.shell_tool': false },
        })
        expect(resumed.thread.id).toBe(threadId)
        const [controlled] = await runTurn('agent-ask', 'use the broker', {
          ...askTurnParams,
          environments: [{ environmentId: 'local', cwd: workspace }],
          additionalContext: { maestrly_mode: { kind: 'application', value: 'Agent with approvals' } },
        })
        expect(topLevelToolNames(controlled)).toContain('apply_patch')
        expect(topLevelToolNames(controlled)).not.toContain('exec_command')
        expect(topLevelToolNames(controlled)).not.toContain('write_stdin')
      } finally {
        if (threadId) await client?.deleteThread({ threadId }).catch(() => undefined)
        await client?.close({ gracePeriodMs: 1_000 })
        await new Promise<void>((resolve) => provider.close(() => resolve()))
        await removeTemporaryDirectory(codexHome)
      }
    },
    process.platform === 'win32' ? 90_000 : 60_000
  )

  it(
    'completes isolated real app-server handshakes',
    async () => {
      const codexHome = mkdtempSync(path.join(os.tmpdir(), 'maestrly-codex-runtime-smoke-'))
      let client: CodexAppServerClient | null = null
      try {
        client = await CodexAppServerClient.connect({
          binaryPath: expectedBinary,
          binaryArgs: [...APP_SERVER_ARGS],
          clientInfo: { name: 'maestrly-test', title: 'Maestrly Test', version: '0.0.0' },
          capabilities: { experimentalApi: true },
          env: { CODEX_HOME: codexHome },
          unsetEnv: ['OPENAI_API_KEY', 'OPENAI_BASE_URL', 'CODEX_API_KEY', 'CODEX_ACCESS_TOKEN'],
          defaultRequestTimeoutMs: 10_000,
        })

        expect(client.state).toBe('ready')
        expect(client.initializeResult).toEqual(expect.any(Object))
      } finally {
        await client?.close({ gracePeriodMs: 1_000 })
        await removeTemporaryDirectory(codexHome)
      }
    },
    process.platform === 'win32' ? 60_000 : 20_000
  )
})
