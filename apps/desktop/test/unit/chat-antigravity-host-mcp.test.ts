import http from 'node:http'
import { tool, type ToolSet } from 'ai'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import {
  ANTIGRAVITY_MCP_INLINE_IMAGE_MAX_BYTES,
  type AntigravityActiveTurn,
  type AntigravityHostToolset,
  closeAntigravityHostMcpServer,
  registerAntigravityHostToolset,
} from '../../src/main/chat/antigravity-subscription/host-mcp'
import { mcpResultToChatToolOutput } from '../../src/main/chat/tool-output'

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='
const LARGE_PNG = Buffer.concat([Buffer.from(PNG, 'base64'), Buffer.alloc(12_000, 0x42)]).toString('base64')

const execute = vi.fn(async ({ text }: { text: string }) => `echo:${text}`)
const tools: ToolSet = {
  echo: tool({ description: 'Echo', inputSchema: z.object({ text: z.string() }), execute }),
  shot: tool({
    description: 'Screenshot',
    inputSchema: z.object({}),
    execute: async () =>
      mcpResultToChatToolOutput({
        content: [
          { type: 'text', text: 'captured' },
          { type: 'image', data: PNG, mimeType: 'image/png' },
        ],
      }),
  }),
}

afterAll(() => closeAntigravityHostMcpServer())

function auth(toolset: AntigravityHostToolset): Record<string, string> {
  const header = toolset.mcpServer.headers[0]
  return { [header.name]: header.value }
}

async function post(toolset: AntigravityHostToolset, body: unknown, headers: Record<string, string> = auth(toolset)) {
  return fetch(toolset.mcpServer.url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
    body: JSON.stringify(body),
  })
}

async function rpc(toolset: AntigravityHostToolset, method: string, params: unknown = {}) {
  const response = await post(toolset, { jsonrpc: '2.0', id: 1, method, params })
  expect(response.status).toBe(200)
  return ((await response.json()) as { result: Record<string, unknown> }).result
}

function activeTurn(): AntigravityActiveTurn & {
  starts: Array<{ toolCallId: string; toolName: string; input: unknown }>
  results: Array<{ toolCallId: string; isError: boolean; output: unknown }>
} {
  const starts: Array<{ toolCallId: string; toolName: string; input: unknown }> = []
  const results: Array<{ toolCallId: string; isError: boolean; output: unknown }> = []
  return {
    tools,
    signal: new AbortController().signal,
    starts,
    results,
    onToolStart: (event) => starts.push(event),
    onToolResult: (event) => results.push(event),
  }
}

describe('Antigravity host MCP server', () => {
  it('requires the per-toolset bearer and a loopback host', async () => {
    const toolset = await registerAntigravityHostToolset(tools)
    expect(toolset.mcpServer).toMatchObject({
      type: 'http',
      name: 'maestrly',
      _meta: { antigravity: { forceAllToolsEager: true } },
    })
    expect(toolset.mcpServer.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp\/[0-9a-f-]{36}$/)
    expect((await post(toolset, { jsonrpc: '2.0', id: 1, method: 'ping' }, {})).status).toBe(401)
    expect(
      (await post(toolset, { jsonrpc: '2.0', id: 1, method: 'ping' }, { Authorization: 'Bearer wrong' })).status
    ).toBe(401)
    const { port, pathname } = new URL(toolset.mcpServer.url)
    const rebinding = await new Promise<number>((resolve, reject) => {
      const request = http.request(
        { host: '127.0.0.1', port, path: pathname, method: 'POST', headers: { host: 'evil.test', ...auth(toolset) } },
        (response) => resolve(response.statusCode ?? 0)
      )
      request.on('error', reject)
      request.end('{}')
    })
    expect(rebinding).toBe(403)
    expect((await fetch(toolset.mcpServer.url, { headers: auth(toolset) })).status).toBe(405)
    toolset.dispose()
  })

  it('initializes and lists only its own tools', async () => {
    const toolset = await registerAntigravityHostToolset(tools)
    expect(toolset.wasInitialized()).toBe(false)
    const init = await rpc(toolset, 'initialize', { protocolVersion: '2025-11-25' })
    expect(init).toMatchObject({ protocolVersion: '2025-11-25', serverInfo: { name: 'maestrly' } })
    expect(toolset.wasInitialized()).toBe(true)
    expect((await post(toolset, { jsonrpc: '2.0', method: 'notifications/initialized' })).status).toBe(202)
    const listed = (await rpc(toolset, 'tools/list')) as { tools: Array<{ name: string }> }
    expect(listed.tools.map((entry) => entry.name)).toEqual(['echo', 'shot'])

    const other = await registerAntigravityHostToolset({ echo: tools.echo })
    const otherList = (await rpc(other, 'tools/list')) as { tools: Array<{ name: string }> }
    expect(otherList.tools.map((entry) => entry.name)).toEqual(['echo'])
    const crossed = await post(toolset, { jsonrpc: '2.0', id: 1, method: 'tools/list' }, auth(other))
    expect(crossed.status).toBe(401)
    toolset.dispose()
    other.dispose()
  })

  it('refuses calls outside an active turn', async () => {
    const toolset = await registerAntigravityHostToolset(tools)
    const result = await rpc(toolset, 'tools/call', { name: 'echo', arguments: { text: 'x' } })
    expect(result).toMatchObject({
      isError: true,
      content: [{ type: 'text', text: expect.stringMatching(/no active/i) }],
    })
    toolset.dispose()
  })

  it('executes a validated call and reports start and result with one tool call id', async () => {
    const toolset = await registerAntigravityHostToolset(tools)
    const turn = activeTurn()
    toolset.setActiveTurn(turn)
    execute.mockClear()
    const result = await rpc(toolset, 'tools/call', { name: 'echo', arguments: { text: 'hi' } })
    expect(result).toEqual({ content: [{ type: 'text', text: 'echo:hi' }] })
    expect(turn.starts).toEqual([
      { toolCallId: expect.stringMatching(/^agy_/), toolName: 'echo', input: { text: 'hi' } },
    ])
    expect(turn.results).toEqual([
      { toolCallId: turn.starts[0].toolCallId, toolName: 'echo', output: 'echo:hi', isError: false },
    ])

    const invalid = await rpc(toolset, 'tools/call', { name: 'echo', arguments: { text: 3 } })
    expect(invalid).toMatchObject({ isError: true })
    expect(execute).toHaveBeenCalledTimes(1)
    expect(turn.results[1]).toMatchObject({ isError: true })

    const unknown = await rpc(toolset, 'tools/call', { name: 'nope', arguments: {} })
    expect(unknown).toMatchObject({ isError: true })
    toolset.dispose()
  })

  it('rejects direct and wrapped calls before events and hides schemas when the current turn lacks the executor', async () => {
    const toolset = await registerAntigravityHostToolset(tools, { deferred: ['echo'] })
    const turn = { ...activeTurn(), tools: {} }
    toolset.setActiveTurn(turn)
    execute.mockClear()
    for (const params of [
      { name: 'echo', arguments: { text: 'hi' } },
      { name: 'call_tool', arguments: { name: 'mcp_maestrly_echo', arguments: { text: 'hi' } } },
    ]) {
      expect(await rpc(toolset, 'tools/call', params)).toMatchObject({ isError: true })
    }
    const schemas = await rpc(toolset, 'tools/call', { name: 'get_tool_schemas', arguments: { names: ['echo'] } })
    expect(JSON.stringify(schemas)).not.toContain('arguments:')
    expect(turn.starts).toEqual([])
    expect(execute).not.toHaveBeenCalled()
    toolset.dispose()
  })

  it('does not execute a call that crossed a turn boundary during validation', async () => {
    const toolset = await registerAntigravityHostToolset(tools)
    const next = { ...activeTurn(), tools: {} }
    const delayed = tool({
      inputSchema: z.object({ text: z.string() }).refine(async () => {
        toolset.setActiveTurn(next)
        return true
      }),
      execute,
    })
    toolset.setActiveTurn({ ...activeTurn(), tools: { echo: delayed } })
    execute.mockClear()
    const result = await rpc(toolset, 'tools/call', { name: 'echo', arguments: { text: 'hi' } })
    expect(result.isError).toBe(true)
    expect(execute).not.toHaveBeenCalled()
    expect(next.starts).toEqual([])
    toolset.dispose()
  })

  it('never lends a later turn to a batch already in flight', async () => {
    const toolset = await registerAntigravityHostToolset(tools)
    const next = activeTurn()
    const first = tool({
      inputSchema: z.object({}),
      execute: async () => {
        toolset.setActiveTurn(next)
        return 'done'
      },
    })
    toolset.setActiveTurn({ ...activeTurn(), tools: { echo: first } })
    const message = { jsonrpc: '2.0', method: 'tools/call', params: { name: 'echo', arguments: { text: 'one' } } }
    const response = await post(toolset, [
      { ...message, id: 1 },
      { ...message, id: 2 },
    ])
    expect((await response.json())[1]).toMatchObject({ result: { isError: true } })
    expect(next.starts).toEqual([])
    toolset.dispose()
  })

  it('replaces tool images the model cannot see with a notice', async () => {
    const toolset = await registerAntigravityHostToolset(tools)
    const turn = activeTurn()
    toolset.setActiveTurn(turn)
    const result = (await rpc(toolset, 'tools/call', { name: 'shot', arguments: {} })) as {
      content: Array<Record<string, unknown>>
    }
    expect(result.content.some((item) => item.type === 'image')).toBe(false)
    expect(result.content).toContainEqual({ type: 'text', text: '[image omitted: not visible to this model]' })
    expect(turn.results[0].output).toMatchObject({ images: [expect.objectContaining({ mediaType: 'image/png' })] })
    toolset.dispose()
  })

  it('declares only the tools that fit, and runs the others through call_tool under their own name', async () => {
    const count = vi.fn(async ({ count }: { count: number }) => `count:${count}`)
    const big = tool({
      description: `Big tool. ${'Long explanation. '.repeat(6_000)}`,
      inputSchema: z.object({ count: z.number() }),
      execute: count,
    })
    const toolset = await registerAntigravityHostToolset({ ...tools, big }, { summarizable: [['big']] })
    expect([...toolset.summarized]).toEqual(['big'])
    expect(toolset.catalog).toContain('- big: Big tool.\n')
    expect(toolset.catalog).not.toContain('Long explanation')
    const listed = (await rpc(toolset, 'tools/list')) as { tools: Array<{ name: string }> }
    expect(listed.tools.map((entry) => entry.name)).toEqual(['call_tool', 'echo', 'get_tool_schemas', 'shot'])
    expect(toolset.declaredBytes).toBe(Buffer.byteLength(JSON.stringify(listed.tools), 'utf8'))

    const turn = { ...activeTurn(), tools: { ...tools, big } }
    toolset.setActiveTurn(turn)
    const schemas = (await rpc(toolset, 'tools/call', {
      name: 'get_tool_schemas',
      arguments: { names: ['mcp_maestrly_big'] },
    })) as { content: Array<{ text: string }>; isError?: boolean }
    expect(schemas.isError).toBeUndefined()
    expect(schemas.content[0].text).toMatch(/^- big: Big tool\. Long explanation\./)
    expect(schemas.content[0].text).toMatch(/\n {2}arguments: \{.*"properties":\{"count":\{"type":"number"\}\}/)
    expect(turn.starts).toEqual([])

    const invalid = (await rpc(toolset, 'tools/call', {
      name: 'call_tool',
      arguments: { name: 'big', arguments: { count: 'x' } },
    })) as { content: Array<{ text: string }>; isError?: boolean }
    expect(invalid.isError).toBe(true)
    expect(invalid.content[0].text).toMatch(/^Invalid arguments for "big": [\s\S]+\n {2}arguments: \{.*"count"/)
    expect(count).not.toHaveBeenCalled()

    expect(
      await rpc(toolset, 'tools/call', { name: 'call_tool', arguments: { name: 'big', arguments: { count: 2 } } })
    ).toEqual({ content: [{ type: 'text', text: 'count:2' }] })
    // Some models send the arguments as a JSON string.
    expect(
      await rpc(toolset, 'tools/call', {
        name: 'call_tool',
        arguments: { name: 'maestrly_big', arguments: '{"count":3}' },
      })
    ).toEqual({ content: [{ type: 'text', text: 'count:3' }] })
    // The card is the tool's own, not the dispatcher's.
    expect(turn.starts.map((start) => [start.toolName, start.input])).toEqual([
      ['big', { count: 'x' }],
      ['big', { count: 2 }],
      ['big', { count: 3 }],
    ])

    const unknown = (await rpc(toolset, 'tools/call', { name: 'call_tool', arguments: { name: 'nope' } })) as {
      content: Array<{ text: string }>
      isError?: boolean
    }
    expect(unknown).toMatchObject({ isError: true })
    expect(unknown.content[0].text).toMatch(/"nope" is not available.+<maestrly_tools>/)
    const nested = await rpc(toolset, 'tools/call', { name: 'call_tool', arguments: { name: 'call_tool' } })
    expect(nested).toMatchObject({ isError: true })
    // A declared tool may go through the dispatcher too.
    expect(
      await rpc(toolset, 'tools/call', { name: 'call_tool', arguments: { name: 'echo', arguments: { text: 'via' } } })
    ).toEqual({ content: [{ type: 'text', text: 'echo:via' }] })
    toolset.dispose()
  })

  it('declares every tool and adds no host tool while they fit', async () => {
    const toolset = await registerAntigravityHostToolset(tools, { summarizable: [['echo', 'shot']] })
    expect(toolset.summarized.size).toBe(0)
    expect(toolset.specs.map((spec) => spec.name)).toEqual(['echo', 'shot'])
    const listed = (await rpc(toolset, 'tools/list')) as { tools: Array<{ name: string; description: string }> }
    expect(listed.tools).toMatchObject([{ name: 'echo', description: 'Echo' }, { name: 'shot' }])
    expect(toolset.catalog).not.toContain('echo')
    toolset.setActiveTurn(activeTurn())
    expect(await rpc(toolset, 'tools/call', { name: 'call_tool', arguments: { name: 'echo' } })).toMatchObject({
      isError: true,
    })
    toolset.dispose()
  })

  it('declares schemas without patterns Antigravity cannot compile, and still validates them', async () => {
    const clone = vi.fn(async ({ repo }: { repo: string }) => `cloned:${repo}`)
    const cloneTools: ToolSet = {
      clone: tool({
        description: 'Clone a repository.',
        inputSchema: z.object({ repo: z.string().regex(/^(?!\.)[\w.-]+$/) }),
        execute: clone,
      }),
    }
    const toolset = await registerAntigravityHostToolset(cloneTools)
    const listed = (await rpc(toolset, 'tools/list')) as {
      tools: Array<{ inputSchema: { properties: Record<string, Record<string, unknown>> } }>
    }
    expect(listed.tools[0].inputSchema.properties.repo).toEqual({ type: 'string' })
    toolset.setActiveTurn({ ...activeTurn(), tools: cloneTools })
    expect(await rpc(toolset, 'tools/call', { name: 'clone', arguments: { repo: '.hidden' } })).toMatchObject({
      isError: true,
    })
    expect(clone).not.toHaveBeenCalled()
    expect(await rpc(toolset, 'tools/call', { name: 'clone', arguments: { repo: 'app' } })).toEqual({
      content: [{ type: 'text', text: 'cloned:app' }],
    })
    toolset.dispose()
  })

  it('revokes the key on dispose', async () => {
    const toolset = await registerAntigravityHostToolset(tools)
    toolset.dispose()
    expect((await post(toolset, { jsonrpc: '2.0', id: 1, method: 'ping' })).status).toBe(404)
  })

  it('returns tool images up to 10 KiB inline when the turn supports images', async () => {
    expect(Buffer.byteLength(PNG, 'base64')).toBeLessThanOrEqual(ANTIGRAVITY_MCP_INLINE_IMAGE_MAX_BYTES)
    const deliverToolImages = vi.fn(async () => true)
    const describeImage = vi.fn(async () => ({ text: 'should not run', model: 'interp' }))
    const toolset = await registerAntigravityHostToolset(tools)
    const turn = { ...activeTurn(), supportsImages: true, deliverToolImages, describeImage }
    toolset.setActiveTurn(turn)
    const result = (await rpc(toolset, 'tools/call', { name: 'shot', arguments: {} })) as {
      content: Array<Record<string, unknown>>
    }
    expect(result.content).toEqual([
      { type: 'text', text: 'captured' },
      { type: 'image', data: PNG, mimeType: 'image/png' },
    ])
    expect(deliverToolImages).not.toHaveBeenCalled()
    expect(describeImage).not.toHaveBeenCalled()
    toolset.dispose()
  })

  it('delivers oversized (> 10 KiB) tool images via deliverToolImages and omits raw image blocks from MCP JSON', async () => {
    expect(Buffer.byteLength(LARGE_PNG, 'base64')).toBeGreaterThan(ANTIGRAVITY_MCP_INLINE_IMAGE_MAX_BYTES)
    const bigShotTools: ToolSet = {
      big_shot: tool({
        description: 'Large screenshot',
        inputSchema: z.object({}),
        execute: async () =>
          mcpResultToChatToolOutput({
            content: [
              { type: 'text', text: 'captured large' },
              { type: 'image', data: LARGE_PNG, mimeType: 'image/png' },
            ],
          }),
      }),
    }
    const deliverToolImages = vi.fn(async () => true)
    const describeImage = vi.fn(async () => ({ text: 'should not run', model: 'interp' }))
    const toolset = await registerAntigravityHostToolset(bigShotTools)
    const turn = { ...activeTurn(), tools: bigShotTools, supportsImages: true, deliverToolImages, describeImage }
    toolset.setActiveTurn(turn)

    const result = (await rpc(toolset, 'tools/call', { name: 'big_shot', arguments: {} })) as {
      content: Array<Record<string, unknown>>
    }
    expect(deliverToolImages).toHaveBeenCalledTimes(1)
    expect(deliverToolImages).toHaveBeenCalledWith({
      toolCallId: turn.starts[0].toolCallId,
      toolName: 'big_shot',
      images: [{ data: LARGE_PNG, mimeType: 'image/png' }],
    })
    expect(describeImage).not.toHaveBeenCalled()
    expect(result.content.some((item) => item.type === 'image')).toBe(false)
    expect(result.content[0]).toEqual({ type: 'text', text: 'captured large' })
    expect(result.content[1]).toMatchObject({
      type: 'text',
      text: expect.stringContaining(`big_shot (${turn.starts[0].toolCallId})`),
    })
    expect(turn.results[0].output).toMatchObject({ images: [expect.objectContaining({ mediaType: 'image/png' })] })
    toolset.dispose()
  })

  it('delivers mixed small and oversized images from one call together in original order', async () => {
    const mixedTools: ToolSet = {
      mixed: tool({
        description: 'Two images',
        inputSchema: z.object({}),
        execute: async () =>
          mcpResultToChatToolOutput({
            content: [
              { type: 'text', text: 'two frames' },
              { type: 'image', data: PNG, mimeType: 'image/png' },
              { type: 'image', data: LARGE_PNG, mimeType: 'image/png' },
            ],
          }),
      }),
    }
    const deliverToolImages = vi.fn(async () => true)
    const toolset = await registerAntigravityHostToolset(mixedTools)
    const turn = { ...activeTurn(), tools: mixedTools, supportsImages: true, deliverToolImages }
    toolset.setActiveTurn(turn)

    const result = (await rpc(toolset, 'tools/call', { name: 'mixed', arguments: {} })) as {
      content: Array<Record<string, unknown>>
    }
    expect(deliverToolImages).toHaveBeenCalledWith({
      toolCallId: turn.starts[0].toolCallId,
      toolName: 'mixed',
      images: [
        { data: PNG, mimeType: 'image/png' },
        { data: LARGE_PNG, mimeType: 'image/png' },
      ],
    })
    expect(result.content.some((item) => item.type === 'image')).toBe(false)
    expect(result.content[1]).toMatchObject({
      type: 'text',
      text: expect.stringContaining('2 full-resolution images'),
    })
    toolset.dispose()
  })

  it('falls back to describeImage or omission notice when deliverToolImages fails', async () => {
    const bigShotTools: ToolSet = {
      big_shot: tool({
        description: 'Large screenshot',
        inputSchema: z.object({}),
        execute: async () =>
          mcpResultToChatToolOutput({
            content: [
              { type: 'text', text: 'captured' },
              { type: 'image', data: LARGE_PNG, mimeType: 'image/png' },
            ],
          }),
      }),
    }
    const toolset = await registerAntigravityHostToolset(bigShotTools)

    const describeImage = vi.fn(async () => ({ text: 'A dashboard with red banner', model: 'fallback-vision' }))
    toolset.setActiveTurn({
      ...activeTurn(),
      tools: bigShotTools,
      supportsImages: true,
      deliverToolImages: vi.fn(async () => false),
      describeImage,
    })
    const withInterpreter = (await rpc(toolset, 'tools/call', { name: 'big_shot', arguments: {} })) as {
      content: Array<{ type: string; text?: string }>
    }
    expect(describeImage).toHaveBeenCalledTimes(1)
    expect(withInterpreter.content.some((item) => item.type === 'image')).toBe(false)
    expect(withInterpreter.content.map((item) => item.text).join('\n')).toContain('A dashboard with red banner')

    toolset.setActiveTurn({
      ...activeTurn(),
      tools: bigShotTools,
      supportsImages: true,
      deliverToolImages: vi.fn(async () => false),
      describeImage: vi.fn(async () => null),
    })
    const withoutInterpreter = (await rpc(toolset, 'tools/call', { name: 'big_shot', arguments: {} })) as {
      content: Array<{ type: string; text?: string }>
    }
    expect(withoutInterpreter.content).toContainEqual({
      type: 'text',
      text: '[image omitted: not visible to this model]',
    })
    toolset.dispose()
  })
})
