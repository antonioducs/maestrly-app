import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import {
  APP_TOOL_POLICY,
  DEFERRED_LOADING_METADATA,
  appToolAllowed,
  appToolDeferrable,
  appToolMetadata,
  isDeferredLoadingTool,
} from '../../src/main/chat/tool-policy'
import { streamText, type ToolSet } from 'ai'
import { MockLanguageModelV4, convertArrayToReadableStream } from 'ai/test'
import { createStepTools } from '../../src/main/chat/app-tool-loading'
import { buildCursorToolBridge } from '../../src/main/chat/cursor-subscription/tool-bridge'
import { buildAppTools } from '../../src/main/chat/mcp'
import { createLocalMemory, getLocalMemory } from '../../src/main/memory/local-memory-service'
import { GENERATED_INTERFACES_FLAG } from '../../src/main/chat/generated-interfaces'
import { insertConversation, setAppFlag } from '../../src/main/store'
import { freshDb, closeDb } from '../helpers/db'
import { makeWorkspace, makeConversation } from '../helpers/factories'

const botState = vi.hoisted(() => ({ enabled: false, conversationId: '' }))
vi.mock('../../src/main/fleet/instance', () => ({
  requestOwnerHelp: vi.fn(),
  botRuntimeForConversation: (id: string) =>
    id === botState.conversationId ? { artifactsEnabled: botState.enabled } : null,
}))

interface ToolShape {
  name: string
  props: string[]
  required: string[]
  description?: string
}

const shape = (name: string, props: string[] = [], required: string[] = []): ToolShape => ({
  name,
  props,
  required,
})

const BOT_INSTANCE_TOOL_NAMES = [
  'computer_screenshot',
  'computer_click',
  'computer_move',
  'computer_drag',
  'computer_scroll',
  'computer_type',
  'computer_key',
  'bot_peers_list',
  'bot_peers_send',
  'bot_peers_wait',
  'bot_share_file',
  'skill_list',
  'skill_view',
  'skill_create',
  'skill_patch',
  'skill_write_file',
  'skill_archive',
  'skill_proposal',
  'bot_routines_list',
  'bot_routines_create',
  'bot_routines_update',
  'bot_routines_delete',
  'bot_routines_runs',
  'request_owner_help',
  'owner_memory_save',
  'owner_memory_forget',
  'routine_report',
  'desktop_list_desktops',
  'desktop_list_workspaces',
  'desktop_list_selections',
  'desktop_list_chats',
  'desktop_read_chat',
  'desktop_read_chat_history',
  'desktop_wait_events',
  'desktop_create_chat',
  'desktop_send_message',
  'desktop_configure_chat',
  'desktop_cancel_turn',
  'desktop_answer_question',
  'runner_list',
  'runner_submit',
  'runner_status',
  'runner_logs',
  'runner_cancel',
]

const EXPECTED_TOOL_NAMES = [
  'browser_navigate',
  'browser_back',
  'browser_forward',
  'browser_reload',
  'browser_wait_for',
  'browser_snapshot',
  'browser_click',
  'browser_double_click',
  'browser_right_click',
  'browser_drag',
  'browser_type',
  'browser_press_key',
  'browser_read_text',
  'browser_screenshot',
  'browser_evaluate',
  'browser_mouse_move',
  'browser_scroll',
  'browser_console_logs',
  'browser_network_logs',
  'browser_clear_logs',
  'browser_set_dialog_behavior',
  'browser_tabs',
  'browser_switch_tab',
  'browser_new_tab',
  'browser_close_tab',
  'terminal_create',
  'terminal_list',
  'terminal_send',
  'terminal_run',
  'terminal_read',
  'terminal_snapshot',
  'terminal_signal',
  'terminal_close',
  'terminal_resize',
  'terminal_focus',
  'terminal_clear',
  'notes_list_pages',
  'notes_create_page',
  'notes_read_page',
  'notes_write_page',
  'notes_append_page',
  'notes_delete_page',
  'notes_quick_append',
  'project_notes_list_pages',
  'project_notes_create_page',
  'project_notes_read_page',
  'project_notes_write_page',
  'project_notes_append_page',
  'project_notes_delete_page',
  'project_notes_quick_append',
  'history_search',
  'history_read',
  'plan_read',
  'memory_search',
  'memory_list',
  'memory_read',
  'memory_upsert',
  'memory_archive',
  'memory_restore',
  'memory_forget',
  'memory_promote_to_shared',
  'memory_write',
  'memory_append',
  'debug_status',
  'debug_start',
  'debug_stop',
  'debug_restart',
  'debug_pause',
  'debug_continue',
  'debug_step',
  'debug_set_breakpoint',
  'debug_remove_breakpoint',
  'debug_clear_breakpoints',
  'debug_list_breakpoints',
  'debug_stack',
  'debug_inspect',
  'debug_variables',
  'debug_evaluate',
  'artifact_create',
  'artifact_update',
  'artifact_get',
  'artifact_list',
  'artifact_open',
  'artifact_organize',
  'artifact_folder_manage',
  'artifact_tag_manage',
  'artifact_comments',
  'artifact_comment_reply',
  'artifact_comment_resolve',
  'artifact_responses',
  'whiteboard_create',
  'whiteboard_read',
  'whiteboard_edit',
  'whiteboard_snapshot',
  'preview_interface',
] as const

// Board tools register only for linked board or project-chat conversations.
const LINKED_BOARD_TOOL_NAMES = [] as const

const EXPECTED_SHAPES: ToolShape[] = [
  shape('browser_navigate', ['url'], ['url']),
  shape('browser_back'),
  shape('browser_forward'),
  shape('browser_reload'),
  shape('browser_wait_for', ['network_idle', 'selector', 'text', 'timeout_ms']),
  shape('browser_snapshot'),
  shape('browser_click', ['ref'], ['ref']),
  shape('browser_double_click', ['ref'], ['ref']),
  shape('browser_right_click', ['ref'], ['ref']),
  shape('browser_drag', ['from_ref', 'to_ref'], ['from_ref', 'to_ref']),
  shape('browser_type', ['clear', 'ref', 'text'], ['ref', 'text']),
  shape('browser_press_key', ['key', 'modifiers'], ['key']),
  shape('browser_read_text'),
  shape('browser_screenshot', ['share']),
  shape('browser_evaluate', ['expression'], ['expression']),
  shape('browser_mouse_move', ['x', 'y'], ['x', 'y']),
  shape('browser_scroll', ['container', 'dx', 'dy', 'selector', 'to', 'x', 'y']),
  shape('browser_console_logs', ['level', 'limit']),
  shape('browser_network_logs', ['limit', 'onlyErrors']),
  shape('browser_clear_logs'),
  shape('browser_set_dialog_behavior', ['accept', 'prompt_text'], ['accept']),
  shape('browser_tabs'),
  shape('browser_switch_tab', ['index'], ['index']),
  shape('browser_new_tab', ['url']),
  shape('browser_close_tab', ['index'], ['index']),
  shape('terminal_create', ['cols', 'cwd', 'rows']),
  shape('terminal_list'),
  shape('terminal_send', ['id', 'text'], ['id', 'text']),
  shape('terminal_run', ['command', 'id', 'timeout_ms'], ['command', 'id']),
  shape('terminal_read', ['id', 'max_chars'], ['id']),
  shape('terminal_snapshot', ['id'], ['id']),
  shape('terminal_signal', ['id', 'signal'], ['id', 'signal']),
  shape('terminal_close', ['id'], ['id']),
  shape('terminal_resize', ['cols', 'id', 'rows'], ['cols', 'id', 'rows']),
  shape('terminal_focus', ['id'], ['id']),
  shape('terminal_clear', ['id'], ['id']),
  shape('notes_list_pages'),
  shape('notes_create_page', ['parentId', 'title'], ['title']),
  shape('notes_read_page', ['pageId'], ['pageId']),
  shape('notes_write_page', ['content', 'pageId'], ['content', 'pageId']),
  shape('notes_append_page', ['pageId', 'text'], ['pageId', 'text']),
  shape('notes_delete_page', ['pageId'], ['pageId']),
  shape('notes_quick_append', ['text'], ['text']),
  shape('project_notes_list_pages'),
  shape('project_notes_create_page', ['parentId', 'title'], ['title']),
  shape('project_notes_read_page', ['pageId'], ['pageId']),
  shape('project_notes_write_page', ['content', 'pageId'], ['content', 'pageId']),
  shape('project_notes_append_page', ['pageId', 'text'], ['pageId', 'text']),
  shape('project_notes_delete_page', ['pageId'], ['pageId']),
  shape('project_notes_quick_append', ['text'], ['text']),
  shape('history_search', ['beforeSeq', 'limit', 'mode', 'query', 'scope']),
  shape('history_read', ['after', 'before', 'conversationId', 'detail', 'seq'], ['seq']),
  shape('plan_read', ['id']),
  shape('memory_search', ['limit', 'query'], ['query']),
  shape('memory_list', ['limit', 'pinned', 'scope', 'source', 'status', 'tag', 'type']),
  shape('memory_read', ['id']),
  shape(
    'memory_upsert',
    ['content', 'id', 'importance', 'origin_message_id', 'pinned', 'scope', 'supersedes_id', 'tags', 'title', 'type'],
    ['content', 'title', 'type']
  ),
  shape('memory_archive', ['id'], ['id']),
  shape('memory_restore', ['id'], ['id']),
  shape('memory_forget', ['confirm', 'id'], ['confirm', 'id']),
  shape('memory_promote_to_shared', ['id', 'overwrite', 'repo', 'scope', 'slug', 'type'], ['id']),
  shape('memory_write', ['content'], ['content']),
  shape('memory_append', ['text'], ['text']),
  shape('debug_status'),
  shape('debug_start', ['args', 'configName', 'program', 'stopOnEntry']),
  shape('debug_stop'),
  shape('debug_restart'),
  shape('debug_pause'),
  shape('debug_continue'),
  shape('debug_step', ['granularity']),
  shape('debug_set_breakpoint', ['condition', 'file', 'line'], ['file', 'line']),
  shape('debug_remove_breakpoint', ['file', 'line'], ['file', 'line']),
  shape('debug_clear_breakpoints'),
  shape('debug_list_breakpoints'),
  shape('debug_stack'),
  shape('debug_inspect', ['frameId']),
  shape('debug_variables', ['ref'], ['ref']),
  shape('debug_evaluate', ['expression', 'frameId'], ['expression']),
  shape('artifact_create', ['description', 'directory', 'entry', 'files', 'folderId', 'folderPath', 'tags', 'title'], ['title']),
  shape(
    'artifact_update',
    ['baseVersion', 'delete', 'directory', 'edits', 'entry', 'files', 'id', 'summary'],
    ['baseVersion', 'id']
  ),
  shape('artifact_get', ['id', 'path', 'version'], ['id']),
  shape('artifact_list', ['folderId', 'folderPath', 'recursive', 'scope', 'tags', 'unfiled']),
  shape('artifact_open', ['id', 'version'], ['id']),
  shape('artifact_organize', ['addTags', 'folderId', 'folderPath', 'id', 'ids', 'removeTags', 'setTags']),
  shape('artifact_folder_manage', ['action', 'id', 'name', 'parentId', 'parentPath', 'path'], ['action']),
  shape('artifact_tag_manage', ['action', 'color', 'id', 'name', 'newName'], ['action']),
  shape('artifact_comments', ['cursor', 'id', 'status', 'version'], ['id']),
  shape('artifact_comment_reply', ['body', 'commentId', 'id'], ['body', 'commentId', 'id']),
  shape('artifact_comment_resolve', ['commentId', 'id'], ['commentId', 'id']),
  shape('artifact_responses', ['cursor', 'id', 'limit'], ['id']),
  shape('whiteboard_create', ['description', 'folderId', 'folderPath', 'ops', 'tags', 'title'], ['title']),
  shape('whiteboard_read', ['id', 'section', 'since'], ['id']),
  shape('whiteboard_edit', ['baseRevision', 'id', 'ops'], ['baseRevision', 'id', 'ops']),
  shape('whiteboard_snapshot', ['id'], ['id']),
  shape('preview_interface', ['html', 'width'], ['html']),
]

async function listToolInventory(convId: string, includeDescriptions = false): Promise<ToolShape[]> {
  const { buildAppToolsServer } = await import('../../src/main/app-tools-registry')
  const [clientT, serverT] = InMemoryTransport.createLinkedPair()
  const server = buildAppToolsServer(convId)
  const client = new Client({ name: 'inventory-test-client', version: '1.0.0' })

  try {
    await server.connect(serverT)
    await client.connect(clientT)
    const tools: Array<{
      name: string
      description?: string
      inputSchema?: { properties?: Record<string, unknown>; required?: string[] }
    }> = []
    let cursor: string | undefined
    do {
      const listed = await client.listTools(cursor ? { cursor } : undefined)
      tools.push(...((listed.tools ?? []) as typeof tools))
      cursor = listed.nextCursor
    } while (cursor)

    return tools.map((tool) => ({
      name: tool.name,
      props: Object.keys(tool.inputSchema?.properties ?? {}).sort(),
      required: [...(tool.inputSchema?.required ?? [])].sort(),
      ...(includeDescriptions && tool.description ? { description: tool.description } : {}),
    }))
  } finally {
    await client.close().catch(() => {})
    await server.close().catch(() => {})
  }
}

async function callAppTool(convId: string, name: string, args: Record<string, unknown>) {
  const { buildAppToolsServer } = await import('../../src/main/app-tools-registry')
  const [clientT, serverT] = InMemoryTransport.createLinkedPair()
  const server = buildAppToolsServer(convId)
  const client = new Client({ name: 'memory-tool-test-client', version: '1.0.0' })
  try {
    await server.connect(serverT)
    await client.connect(clientT)
    return await client.callTool({ name, arguments: args })
  } finally {
    await client.close().catch(() => {})
    await server.close().catch(() => {})
  }
}

describe('MCP app tools inventory', () => {
  // buildServer reads getConversation to gate tools by surface (#710): notes_* requires a regular
  // conversation with the Notes tab. Without a database, getConversation fails and the full tool
  // inventory cannot register. Create a fresh database and regular conversation, then pass its ID
  // to buildServer.
  let convId: string
  let workspaceId: string

  beforeEach(() => {
    freshDb()
    const ws = makeWorkspace()
    workspaceId = ws.id
    convId = makeConversation(ws.id).id
  })
  afterEach(() => {
    botState.enabled = false
    botState.conversationId = ''
    vi.unstubAllEnvs()
    closeDb()
  })

  it.each([true, false])('gates the eleven bot artifact tools by runtime authorization: %s', async (enabled) => {
    vi.stubEnv('MAESTRLY_BOT_MODE', '1')
    botState.enabled = enabled
    botState.conversationId = convId
    const names = (await listToolInventory(convId))
      .map((tool) => tool.name)
      .filter((name) => name.startsWith('artifact_'))
    expect(names).toEqual(
      enabled
        ? [
            'artifact_create',
            'artifact_update',
            'artifact_get',
            'artifact_list',
            'artifact_organize',
            'artifact_folder_manage',
            'artifact_tag_manage',
            'artifact_comments',
            'artifact_comment_reply',
            'artifact_comment_resolve',
            'artifact_responses',
          ]
        : []
    )
    expect(names).not.toContain('artifact_open')
    // A bot cannot open the viewer, so it has no snapshot of a whiteboard.
    const boards = (await listToolInventory(convId))
      .map((tool) => tool.name)
      .filter((name) => name.startsWith('whiteboard_'))
    expect(boards).toEqual(enabled ? ['whiteboard_create', 'whiteboard_read', 'whiteboard_edit'] : [])
  })

  it('omits desktop-only app tools from bot catalogs and rejects their calls', async () => {
    vi.stubEnv('MAESTRLY_BOT_MODE', '1')
    const inventory = await listToolInventory(convId)
    const names = inventory.map((entry) => entry.name)
    expect(names.filter((name) => /^(?:notes_|project_notes_|debug_)/.test(name))).toEqual([])
    expect(names).not.toContain('terminal_focus')
    expect(names).toEqual(
      expect.arrayContaining(['terminal_run', 'terminal_read', 'browser_navigate', 'request_owner_help'])
    )
    for (const name of ['notes_list_pages', 'project_notes_list_pages', 'debug_status', 'terminal_focus']) {
      expect(await callAppTool(convId, name, { id: 'missing' })).toMatchObject({ isError: true })
    }
    const app = await buildAppTools({ conversationId: convId, mode: 'agent', gate: async () => {} })
    try {
      expect(app.tools.debug_status).toBeUndefined()
      expect(app.tools.terminal_focus).toBeUndefined()
      expect(app.tools.notes_list_pages).toBeUndefined()
      expect(app.tools.terminal_run).toBeDefined()
    } finally {
      await app.close()
    }
  })

  it('omits project tools from standalone sessions while retaining generic tools', async () => {
    insertConversation({
      id: 'standalone',
      scope: 'standalone',
      workspaceId: null,
      branch: null,
      mode: null,
      experience: 'standard',
      isMulti: 0,
      cwd: '/private/chat',
      name: 'Chat',
      status: 'idle',
      createdAt: 1,
      archived: 0,
      pinnedAt: null,
      lastActivityAt: 1,
    })
    const names = (await listToolInventory('standalone')).map((tool) => tool.name)
    expect(names).toContain('history_search')
    expect(names).toContain('history_read')
    expect(names).toContain('notes_write_page')
    expect(names).toContain('terminal_create')
    expect(names).toContain('browser_navigate')
    expect(names.filter((name) => name.startsWith('memory_')).sort()).toEqual([
      'memory_archive',
      'memory_forget',
      'memory_list',
      'memory_read',
      'memory_restore',
      'memory_search',
      'memory_upsert',
    ])
    expect(names.some((name) => /^(project_notes_|board_|kanban_|get_linked_kanban)/.test(name))).toBe(false)
  })

  it('keeps the registered tool names and input schema shapes stable', async () => {
    const shapes = await listToolInventory(convId)
    expect(shapes.map((tool) => tool.name)).toEqual(EXPECTED_TOOL_NAMES)
    expect(shapes).toEqual(EXPECTED_SHAPES)
  })

  it('advertises the screenshot fallback in the public app-tool description', async () => {
    const screenshot = (await listToolInventory(convId, true)).find((tool) => tool.name === 'browser_screenshot')
    expect(screenshot?.description).toContain('Image-capable models receive it visually')
    expect(screenshot?.description).toContain('image interpreter is configured')
    expect(screenshot?.description).toContain('omission note')
    // Large viewports are automatically scaled down, never cropped, to fit the image limit.
    expect(screenshot?.description).toContain('fit the model image limit')
    expect(screenshot?.description).toContain('never cropped')
    // The screenshot is shown to the user only when the model asks for it.
    expect(screenshot?.description).toContain('share=true')
  })

  it('advertises deliberate narrow memory lookup and tracks an explicit read', async () => {
    const search = (await listToolInventory(convId, true)).find((tool) => tool.name === 'memory_search')
    expect(search?.description).toContain('Fallback search over durable memory')
    expect(search?.description).toContain('automatically recalled memories')

    const memory = createLocalMemory({
      workspaceId,
      title: 'Release constraint',
      content: 'Release only after verification.',
      type: 'constraint',
      source: 'user',
    }).memory
    expect(getLocalMemory(workspaceId, memory.id)?.useCount).toBe(0)

    await callAppTool(convId, 'memory_read', { id: memory.id })

    expect(getLocalMemory(workspaceId, memory.id)?.useCount).toBe(1)
    expect(getLocalMemory(workspaceId, memory.id)?.lastUsedAt).toEqual(expect.any(Number))
  })

  it('classifies every registered app-tool exactly once with no orphan policy entries', async () => {
    const registered = (await listToolInventory(convId)).map((tool) => tool.name).sort()
    const classified = Object.keys(APP_TOOL_POLICY).sort()
    expect(registered).toHaveLength(95)
    expect(classified).toEqual([...registered, ...LINKED_BOARD_TOOL_NAMES, ...BOT_INSTANCE_TOOL_NAMES].sort())
  })

  it('builds the exact Agent app catalog', async () => {
    const plan = await buildAppTools({ conversationId: convId, mode: 'plan', gate: async () => {} })
    try {
      const expected = EXPECTED_TOOL_NAMES.filter((name) => appToolAllowed('plan', name)).sort()
      expect(Object.keys(plan.tools).sort()).toEqual(expected)
      for (const name of expected) {
        expect(plan.tools[name].metadata, name).toEqual({
          ...appToolMetadata(name),
          ...(appToolDeferrable(name) ? DEFERRED_LOADING_METADATA : {}),
        })
      }
    } finally {
      await plan.close()
    }

    const agent = await buildAppTools({ conversationId: convId, mode: 'agent', gate: async () => {} })
    try {
      expect(Object.keys(agent.tools).sort()).toEqual(EXPECTED_TOOL_NAMES.slice().sort())
      expect(agent.tools.review_plan).toBeUndefined()
    } finally {
      await agent.close()
    }
  })

  it('defers every app tool except the ones the prompt asks the model to use unprompted', async () => {
    const agent = await buildAppTools({ conversationId: convId, mode: 'agent', gate: async () => {} })
    try {
      const loaded = Object.keys(agent.tools)
        .filter((name) => !isDeferredLoadingTool(agent.tools[name].metadata))
        .sort()
      expect(loaded.length).toBeGreaterThan(0)
      for (const name of loaded) {
        expect(appToolDeferrable(name), name).toBe(false)
      }
      expect(loaded).toEqual(
        expect.arrayContaining(['memory_search', 'memory_read', 'memory_upsert', 'history_search', 'preview_interface'])
      )
      for (const name of [
        'terminal_run',
        'browser_click',
        'notes_list_pages',
        'debug_start',
        'artifact_create',
        'memory_forget',
      ]) {
        expect(isDeferredLoadingTool(agent.tools[name].metadata), name).toBe(true)
      }
    } finally {
      await agent.close()
    }
  })

  it('keeps initial BYOK and Cursor app declarations under half the eager size with every group enabled', async () => {
    const app = await buildAppTools({ conversationId: convId, mode: 'agent', gate: async () => {} })
    const byok = async (tools: ToolSet) => {
      const model = new MockLanguageModelV4({
        doStream: {
          stream: convertArrayToReadableStream([
            { type: 'stream-start', warnings: [] },
            {
              type: 'finish',
              finishReason: { unified: 'stop', raw: 'stop' },
              usage: {
                inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
                outputTokens: { total: 0, text: 0, reasoning: 0 },
              },
            },
          ]),
        },
      })
      await streamText({ model, prompt: 'test', ...createStepTools(tools, false) }).consumeStream()
      return model.doStreamCalls[0].tools
    }
    const cursor = async (tools: ToolSet) =>
      (await buildCursorToolBridge({ tools, signal: new AbortController().signal })).customTools
    try {
      const eager = Object.fromEntries(
        Object.entries(app.tools).map(([name, entry]) => [name, { ...entry, metadata: undefined }])
      )
      for (const declarations of [byok, cursor]) {
        const before = JSON.stringify(await declarations(eager))
        const after = JSON.stringify(await declarations(app.tools))
        expect(Buffer.byteLength(after)).toBeLessThan(Buffer.byteLength(before) / 2)
        for (const name of Object.keys(app.tools)) expect(after).toContain(name)
      }
    } finally {
      await app.close()
    }
  })

  it('never loads an excluded Plan tool and keeps the original gate on a loaded Cursor call', async () => {
    const gate = vi.fn(async () => {
      throw new Error('Refused by broker')
    })
    const app = await buildAppTools({ conversationId: convId, mode: 'plan', gate })
    try {
      const signal = new AbortController().signal
      const { customTools } = await buildCursorToolBridge({ tools: app.tools, signal })
      const byok = createStepTools(app.tools, false)
      expect(byok.tools.get_tool_schemas.description).not.toContain('browser_click:')
      expect(customTools.get_tool_schemas.description).not.toContain('browser_click:')
      expect(await customTools.get_tool_schemas.execute({ names: ['browser_click'] }, {})).toMatchObject({
        isError: true,
      })
      expect(await customTools.call_tool.execute({ name: 'browser_click', arguments: {} }, {})).toMatchObject({
        isError: true,
      })
      await customTools.get_tool_schemas.execute({ names: ['notes_list_pages'] }, {})
      expect(gate).not.toHaveBeenCalled()
      await expect(
        customTools.call_tool.execute({ name: 'notes_list_pages', arguments: {} }, { toolCallId: 'gated' })
      ).rejects.toThrow('Refused by broker')
      expect(gate).toHaveBeenCalledExactlyOnceWith('notes_list_pages', 'gated', signal)
    } finally {
      await app.close()
    }
  })

  it('omits the app-tool groups the user turned off, even from an explicit allowlist', async () => {
    const app = await buildAppTools({
      conversationId: convId,
      mode: 'agent',
      gate: async () => {},
      disabledGroups: ['terminal', 'browser'],
    })
    try {
      expect(Object.keys(app.tools).sort()).toEqual(
        EXPECTED_TOOL_NAMES.filter((name) => !/^(terminal_|browser_)/.test(name)).sort()
      )
    } finally {
      await app.close()
    }

    const memory = await buildAppTools({
      conversationId: convId,
      mode: 'agent',
      gate: async () => {},
      only: new Set(['memory_search', 'memory_read', 'notes_list_pages']),
      disabledGroups: ['memory'],
    })
    try {
      expect(Object.keys(memory.tools)).toEqual(['notes_list_pages'])
    } finally {
      await memory.close()
    }
  })

  it('offers the interface preview only while generated interfaces are on', async () => {
    setAppFlag(GENERATED_INTERFACES_FLAG, false)
    expect((await listToolInventory(convId)).map((tool) => tool.name)).not.toContain('preview_interface')
    setAppFlag(GENERATED_INTERFACES_FLAG, true)
    expect((await listToolInventory(convId)).map((tool) => tool.name)).toContain('preview_interface')
    expect(appToolAllowed('ask', 'preview_interface')).toBe(true)
    expect(appToolAllowed('plan', 'preview_interface')).toBe(true)
  })

  it('keeps critical Plan/Ask policy sentinels explicit', () => {
    expect(appToolAllowed('plan', 'notes_write_page')).toBe(true)
    expect(appToolAllowed('ask', 'memory_search')).toBe(true)
    expect(appToolAllowed('ask', 'memory_list')).toBe(true)
    expect(appToolAllowed('ask', 'memory_append')).toBe(false)
    expect(appToolAllowed('plan', 'browser_read_text')).toBe(true)
    expect(appToolAllowed('ask', 'terminal_read')).toBe(true)
    expect(appToolAllowed('plan', 'review_plan')).toBe(false)
    expect(appToolAllowed('ask', 'notes_delete_page')).toBe(false)
    expect(appToolAllowed('plan', 'memory_write')).toBe(false)
    expect(appToolAllowed('ask', 'browser_evaluate')).toBe(false)
    expect(appToolAllowed('plan', 'terminal_run')).toBe(false)
    expect(appToolAllowed('ask', 'debug_status')).toBe(false)
    expect(appToolAllowed('ask', 'bot_routines_list')).toBe(true)
    expect(appToolAllowed('ask', 'bot_peers_wait')).toBe(true)
    expect(appToolMetadata('bot_peers_wait')).toEqual({ readOnly: true, parallelSafe: false })
    expect(appToolAllowed('ask', 'bot_routines_create')).toBe(false)
    expect(appToolAllowed('ask', 'bot_routines_update')).toBe(false)
    expect(appToolAllowed('ask', 'bot_routines_delete')).toBe(false)
    expect(appToolAllowed('ask', 'bot_routines_runs')).toBe(true)
    expect(appToolAllowed('plan', 'artifact_create')).toBe(true)
    expect(appToolAllowed('maestro', 'artifact_get')).toBe(true)
    expect(appToolAllowed('maestro', 'artifact_list')).toBe(true)
    expect(appToolAllowed('maestro', 'artifact_create')).toBe(true)
    expect(appToolAllowed('maestro', 'artifact_open')).toBe(true)
    expect(appToolAllowed('ask', 'artifact_comments')).toBe(true)
    expect(appToolAllowed('maestro', 'artifact_comments')).toBe(true)
    expect(appToolAllowed('ask', 'artifact_responses')).toBe(true)
    expect(appToolAllowed('maestro', 'artifact_responses')).toBe(true)
    expect(appToolAllowed('plan', 'artifact_comment_reply')).toBe(true)
    expect(appToolAllowed('maestro', 'artifact_comment_reply')).toBe(true)
    expect(appToolAllowed('maestro', 'artifact_comment_resolve')).toBe(true)
    expect(appToolAllowed('ask', 'whiteboard_read')).toBe(true)
    expect(appToolAllowed('maestro', 'whiteboard_read')).toBe(true)
    expect(appToolAllowed('plan', 'whiteboard_edit')).toBe(true)
    expect(appToolAllowed('maestro', 'whiteboard_edit')).toBe(true)
    expect(appToolAllowed('maestro', 'whiteboard_create')).toBe(true)
  })
})
