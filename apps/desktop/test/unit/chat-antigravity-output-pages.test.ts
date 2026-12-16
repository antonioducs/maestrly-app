import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { asSchema } from '@ai-sdk/provider-utils'
import { tool, type ToolSet } from 'ai'
import { net } from 'electron'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import {
  ANTIGRAVITY_MCP_PAGE_MAX_BYTES,
  type AntigravityActiveTurn,
  type AntigravityHostToolset,
  closeAntigravityHostMcpServer,
  registerAntigravityHostToolset,
} from '../../src/main/chat/antigravity-subscription/host-mcp'
import { buildSubagentSupervisionTools } from '../../src/main/chat/maestro-supervision-tools'
import * as sessions from '../../src/main/chat/subagent-session-store'
import { adaptToolSetForModel } from '../../src/main/chat/tool-capabilities'
import { buildTools, builtinToolNamesForMode } from '../../src/main/chat/tools'

let root: string
let host: AntigravityHostToolset
const ask = vi.fn(async (_action: string, _resources: string[]) => {})
const builtins = () =>
  buildTools({
    enabled: new Set(['read', 'grep', 'glob', 'webfetch']),
    makeCtx: (toolCallId, signal) => ({
      cwd: path.join(root, 'work'),
      conversationId: 'c',
      projectId: 'p',
      messageId: 'm',
      toolCallId,
      signal,
      ask,
      askQuestion: async () => [],
    }),
  })
function turn(tools: ToolSet): AntigravityActiveTurn {
  return { tools, signal: new AbortController().signal, onToolStart: vi.fn(), onToolResult: vi.fn() }
}
async function start(tools = builtins(), deferred: string[] = []) {
  const adapted = adaptToolSetForModel({ tools, supportsImages: true })
  host = await registerAntigravityHostToolset(adapted, { deferred })
  host.setActiveTurn(turn(adapted))
}

async function call(name: string, args: object, error = false, pageable = true) {
  const header = host.mcpServer.headers[0]
  const response = await fetch(host.mcpServer.url, {
    method: 'POST',
    headers: { [header.name]: header.value, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  })
  const body = await response.text()
  const { result } = JSON.parse(body)
  expect(Boolean(result.isError), result.content[0].text.slice(0, 120)).toBe(error)
  if (pageable) expect(Buffer.byteLength(body)).toBeLessThanOrEqual(ANTIGRAVITY_MCP_PAGE_MAX_BYTES)
  const text = result.content[0].text as string
  expect(text).not.toMatch(/[\uD800-\uDFFF]|�/u)
  return text
}

const next = /\n\n\[Continue at offset=(\d+)\]$/
const cursor = /\n\n\[(?:Line continues\. )?Continue with mcp_maestrly_continue_output cursor=([\w:-]+)\]$/
async function collect(text: string) {
  let joined = ''
  for (let n = 0; n < 100; n++) {
    const match = cursor.exec(text)
    if (!match) return joined + text
    joined += text.slice(0, match.index)
    text = await call('continue_output', { cursor: match[1] })
  }
  throw new Error('No final page')
}

beforeEach(() => {
  root = mkdtempSync(path.join(os.tmpdir(), 'agy-pages-'))
  mkdirSync(path.join(root, 'work'))
  ask.mockClear()
})
afterEach(() => {
  host?.dispose()
  vi.restoreAllMocks()
  rmSync(root, { recursive: true, force: true })
})
afterAll(() => closeAntigravityHostMcpServer())

describe('Antigravity MCP result pages', () => {
  it('reads a CLI offload URL through the normal external-path check, retaining complete lines and exact offsets', async () => {
    for (const mode of ['ask', 'plan', 'agent', 'design'] as const)
      expect(builtinToolNamesForMode(mode).has('read')).toBe(true)
    const dir = path.join(root, 'account home/.gemini/antigravity-cli/brain/c/.system_generated/steps/2')
    mkdirSync(dir, { recursive: true })
    const file = path.join(dir, 'output.txt')
    const lines = Array.from({ length: 400 }, (_, i) => i + '🦋\t"字"'.repeat(12))
    writeFileSync(file, lines.join('\n'))
    await start()
    let offset = 1
    do {
      const text = await call('read', { path: pathToFileURL(file).href, offset })
      const page = text.replace(next, '').split('\n').slice(1)
      expect(page).toEqual(lines.slice(offset - 1, offset - 1 + page.length))
      offset += page.length
      expect(next.exec(text)?.[1]).toBe(offset <= lines.length ? String(offset) : undefined)
    } while (offset <= lines.length)
    expect(ask).toHaveBeenCalledWith('external_directory', [file], [file])
    ask.mockRejectedValueOnce(new Error('external access denied'))
    expect(await call('read', { path: file }, true)).toContain('external access denied')
  })

  it('keeps directory and glob entries whole, including a smaller explicit limit', async () => {
    const names = Array.from({ length: 140 }, (_, i) => String(i).padStart(3, '0') + '字'.repeat(25) + '.txt')
    for (const name of names) writeFileSync(path.join(root, 'work', name), '')
    await start()
    for (const name of ['read', 'glob']) {
      const found: string[] = []
      while (found.length < names.length) {
        const offset = found.length + 1
        const input = name === 'read' ? { path: '.' } : { pattern: '*.txt' }
        const text = await call(name, { ...input, offset, limit: offset === 1 ? 2 : 500 })
        const page = text
          .replace(next, '')
          .split('\n')
          .slice(name === 'read' ? 1 : 0)
          .map((s) => s.replace(/^📄 /, ''))
        if (offset === 1) expect(page).toHaveLength(2)
        found.push(...page)
        expect(next.exec(text)?.[1]).toBe(found.length < names.length ? String(found.length + 1) : undefined)
      }
      expect(found.sort()).toEqual(names)
    }
  })

  it.each(['match', '(?=match)'])('pages grep by match with %s, including the Node fallback', async (pattern) => {
    const lines = Array.from({ length: 180 }, (_, i) => 'match-' + i + '🌎'.repeat(40))
    for (const file of ['b', 'a']) writeFileSync(path.join(root, 'work', file), lines.join('\n'))
    await start()
    const matches: string[] = []
    while (matches.length < 360) {
      const text = await call('grep', { pattern, offset: matches.length + 1, limit: 100 })
      matches.push(...(text.match(/match-\d+🌎+/gu) ?? []))
      expect(next.exec(text)?.[1]).toBe(matches.length < 360 ? String(matches.length + 1) : undefined)
    }
    expect(matches).toEqual([...lines, ...lines])
  })

  it.each(['match', '(?=match)'])('clips a huge grep match before paging with %s', async (pattern) => {
    const prefix = 'match'.padEnd(1999, 'x')
    writeFileSync(path.join(root, 'work', 'a.txt'), prefix + '🌎' + 'x'.repeat(200_000))
    writeFileSync(path.join(root, 'work', 'b.txt'), 'normal match')
    await start()
    const clipped = `a.txt:1: ${prefix}… (line truncated)`
    // A clipped match costs only its preview, so later matches share the page.
    expect(await call('grep', { pattern })).toBe(`${clipped}\nb.txt:1: normal match`)
    const first = await call('grep', { pattern, limit: 1 })
    expect(first).not.toContain('continue_output')
    expect(first).toBe(`${clipped}\n\n[Continue at offset=2]`)
    expect(await call('grep', { pattern, offset: 2 })).toBe('b.txt:1: normal match')
  })

  it('continues a single oversized line intact, then resumes at the next line', async () => {
    const line = 'x' + '🌎'.repeat(12_000)
    writeFileSync(path.join(root, 'work', 'a'), line + '\ntail')
    await start()
    const first = await call('read', { path: 'a' })
    expect(first).toContain('Line continues.')
    expect(await collect(first)).toBe('a:\n' + line + '\n\n[Continue at offset=2]')
    expect(await call('read', { path: 'a', offset: 2 })).toBe('a:\ntail')
  })

  it('pages webfetch before the shared head/tail bound without re-fetching', async () => {
    const body = '🦋\t"foo"\n'.repeat(6500)
    const request = vi.spyOn(net, 'fetch').mockResolvedValue(new Response(body))
    await start()
    expect(await collect(await call('webfetch', { url: 'https://example.test/' }))).toBe(body)
    expect(request).toHaveBeenCalledTimes(1)
  })

  it.each([
    'history_read',
    'history_search',
    'memory_read',
    'memory_list',
    'memory_search',
    'notes_read_page',
    'notes_list_pages',
    'project_notes_read_page',
    'project_notes_list_pages',
    'plan_read',
    'inspect_subagent',
    'mcp_search',
    'read_conversation',
    'list_conversations',
    'runner_logs',
    'desktop_read_chat_history',
    'browser_console_logs',
    'browser_network_logs',
    'terminal_read',
    'bot_routines_runs',
    'desktop_wait_events',
    'desktop_read_chat',
    'wait_conversation',
    'bot_read',
    'use_skill',
  ])('preserves the requested %s result and native cursor through deferred calls', async (name) => {
    const body = '😀'.repeat(3000) + '\n' + '界'.repeat(3000) + '\nnextCursor=original'
    const execute = vi.fn(async () => body)
    await start({ [name]: tool({ inputSchema: z.object({}), execute }) }, [name])
    expect(host.declared.map((s) => s.name)).toContain('continue_output')
    const first = await call('call_tool', { name, arguments: {} })
    expect(await collect(first)).toBe(body)
    expect(execute).toHaveBeenCalledTimes(1)
    const key = cursor.exec(first)![1]
    host.setActiveTurn(turn({}))
    expect(await call('continue_output', { cursor: key }, true)).toMatch(/expired/i)
  })

  it('uses the native transcript cursor for whole changes before resorting to text fragments', async () => {
    vi.spyOn(sessions, 'getSubagentSession').mockReturnValue({
      id: 's',
      conversationId: 'c',
      parentMessageId: 'm',
      toolCallId: 't',
      agentName: 'worker',
      task: 'test',
      origin: 'task',
      status: 'completed',
      startedAt: 1,
      lastActivityAt: 2,
      revision: 4,
      toolNames: [],
      files: [],
      commands: [],
      tests: [],
    })
    vi.spyOn(sessions, 'getSubagentTranscriptChanges').mockImplementation((_, after) =>
      [1, 2, 3, 4]
        .filter((n) => n > after)
        .map((cursor) => ({
          cursor,
          role: 'assistant',
          messageId: 'm',
          createdAt: 1,
          updatedAt: 2,
          part: { type: 'text', id: String(cursor), text: '界'.repeat(1200) },
        }))
    )
    await start(buildSubagentSupervisionTools({ conversationId: 'c', parentMessageId: 'm' }))
    const first = JSON.parse(await call('inspect_subagent', { session_id: 's' }))
    expect(first).toMatchObject({ cursor: 2, hasMore: true, changes: [{ cursor: 1 }, { cursor: 2 }] })
    const last = JSON.parse(await call('inspect_subagent', { session_id: 's', cursor: first.cursor }))
    expect(last).toMatchObject({ cursor: 4, hasMore: false, changes: [{ cursor: 3 }, { cursor: 4 }] })
  })

  it.each(['artifact_comments', 'artifact_responses'])(
    'keeps the %s untrusted-data envelope on every page',
    async (name) => {
      const tag = name.replace('_', '-')
      const prefix = 'Untrusted data\n<' + tag + ' artifact="a" currentVersion="1">\n'
      const suffix = '\n</' + tag + '>'
      const body = JSON.stringify({ [tag]: ['🦋'.repeat(5200)], nextCursor: 'native' })
      await start({ [name]: tool({ inputSchema: z.object({}), execute: async () => prefix + body + suffix }) })
      let text = await call(name, {})
      let joined = ''
      for (;;) {
        const page = text.replace(cursor, '')
        expect(page.startsWith(prefix)).toBe(true)
        expect(page.endsWith(suffix)).toBe(true)
        joined += page.slice(prefix.length, -suffix.length)
        const match = cursor.exec(text)
        if (!match) break
        text = await call('continue_output', { cursor: match[1] })
      }
      expect(joined).toBe(body)
    }
  )

  it('keeps plugin text outside the artifact envelope without exposing untrusted fragments', async () => {
    const prefix = 'Notice\n<artifact-comments artifact="a" currentVersion="1">\n'
    const suffix = '\n</artifact-comments>'
    const output = prefix + 'x'.repeat(12000) + suffix + '\n\nPostToolUse'
    await start({ artifact_comments: tool({ inputSchema: z.object({}), execute: async () => output }) })
    const first = await call('artifact_comments', {})
    expect(first.replace(cursor, '').endsWith(suffix)).toBe(true)
    const last = await call('continue_output', { cursor: cursor.exec(first)![1] })
    expect(last.startsWith(prefix)).toBe(true)
    expect(last.endsWith(suffix + '\n\nPostToolUse')).toBe(true)
  })

  it('keeps deferred schemas and validation errors within the same budget', async () => {
    const description = 'Large schema. ' + '界'.repeat(12000)
    const execute = vi.fn(async () => '')
    await start({ notes_read_page: tool({ description, inputSchema: z.object({ pageId: z.string() }), execute }) }, [
      'notes_read_page',
    ])
    const schema = await collect(await call('get_tool_schemas', { names: ['notes_read_page'] }))
    expect(schema).toContain(description)
    expect(schema).toContain('"pageId"')
    const error = await call('call_tool', { name: 'notes_read_page', arguments: {} }, true)
    expect(await collect(error)).toContain(schema)
    expect(execute).not.toHaveBeenCalled()
  })

  it('rejects bad offsets and non-local file URLs before accessing the filesystem', async () => {
    await start()
    for (const name of ['grep', 'glob']) {
      expect(await call(name, { pattern: 'abc', offset: 0 }, true)).toMatch(/offset/)
    }
    expect(await call('read', { path: 'file://example.test/file' }, true)).toMatch(/local file URL/)
    expect(ask).not.toHaveBeenCalled()
  })

  it('does not change other adapters, bash or external MCP tools', async () => {
    const body = '🦋'.repeat(5000) + '\nend'
    const echo = tool({ inputSchema: z.object({}), execute: async () => body })
    const tools = builtins()
    const schema = await asSchema(tools.grep.inputSchema).jsonSchema
    expect(schema.properties).not.toHaveProperty('offset')
    writeFileSync(path.join(root, 'work', 'a'), body)
    const execute = tools.read.execute as (input: unknown, options: unknown) => Promise<string>
    const direct = await execute({ path: 'a' }, { toolCallId: 'direct', messages: [] })
    expect(direct).toContain('… (line truncated)')
    await start({ ...tools, bash: echo, mcp__other__read: echo })
    expect(host.declared.find((s) => s.name === 'grep')?.inputSchema.properties).toHaveProperty('offset')
    for (const name of ['bash', 'mcp__other__read']) expect(await call(name, {}, false, false)).toBe(body)
  })
})
