import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import {
  DEFAULT_TOOL_LOOP_GUARD_CONFIG,
  guardToolExecute,
  ToolLoopGuard,
} from '../../src/main/chat/tool-robustness/loop-guard'
import { tFor } from '../../src/shared/i18n'

const h = vi.hoisted(() => ({
  evaluate: vi.fn(async () => ({ type: 'undefined', value: 'undefined' })),
  pressKey: vi.fn(async () => undefined),
  scrollPosition: vi.fn(async () => ({ x: 0, y: 0, maxX: 0, maxY: 0 })),
  pageProgress: vi.fn<(...args: unknown[]) => Promise<number[] | null>>(async () => [0, 0, 1280, 720]),
  navigate: vi.fn(async (_page: unknown, url: string) => ({ url })),
  screenshot: vi.fn(
    async (
      _page: unknown,
      options: { signal?: AbortSignal; captureFrame: (signal: AbortSignal) => Promise<unknown> }
    ) => {
      await options.captureFrame(options.signal ?? new AbortController().signal)
      return 'image'
    }
  ),
  acquireBrowserForControl: vi.fn(),
}))

vi.mock('../../src/main/drawer-manager', () => ({
  acquireBrowserForControl: h.acquireBrowserForControl,
  acquireBrowserTabForControl: vi.fn(),
  browserControlReady: async () => {},
  getBrowserState: vi.fn(() => ({ tabs: [], activeId: null })),
  getBrowserStateForScope: vi.fn(() => ({ tabs: [], activeId: null })),
  createBrowserTab: vi.fn(),
  closeBrowserTab: vi.fn(),
  closeBrowserWindowsOwnedByScope: vi.fn(),
  switchBrowserTab: vi.fn(),
  getBrowserTabOwnerScopeId: vi.fn(),
  listBrowserTabIdsOwnedByScope: vi.fn(() => []),
  touchActiveBrowserActivity: vi.fn(),
}))
vi.mock('../../src/main/browser-control', () => ({
  evaluate: h.evaluate,
  pressKey: h.pressKey,
  navigate: h.navigate,
  screenshot: h.screenshot,
  mousePosition: vi.fn(() => ({ x: 0, y: 0 })),
  scrollPosition: h.scrollPosition,
  pageProgress: h.pageProgress,
}))

import { nativeImage } from 'electron'
import { registerBrowserTools } from '../../src/main/mcp/tools/browser'
import { setBrowserBackendResolver } from '../../src/main/mcp/tools/browser-backend'
import { botChromiumBackend } from '../../src/main/fleet/instance/bot-browser/backend'
import type { BotChromium } from '../../src/main/fleet/instance/bot-browser/bot-chromium'

type Handler = (
  input: Record<string, unknown>,
  extra?: { signal: AbortSignal }
) => Promise<{
  content: Array<{ type: string; text?: string }>
  isError?: boolean
}>

interface FakeTab {
  id: string
  url: string
  title: string
  conversationId: string
  scopeId?: string
}

/** The part of a bot's Chromium the backend uses, keeping tabs in memory. */
function fakeChromium() {
  const tabs: FakeTab[] = []
  const active = new Map<string, string>()
  let seq = 0
  const pages = new Map<string, { targetId: string; getURL: () => string; captureScreenshot: () => Promise<Buffer> }>()
  const pageOf = (id: string) => {
    let page = pages.get(id)
    if (!page) {
      page = {
        targetId: id,
        getURL: () => tabs.find((tab) => tab.id === id)!.url,
        captureScreenshot: vi.fn(async () => Buffer.from('png')),
      }
      pages.set(id, page)
    }
    return page
  }
  const owned = (conversationId: string, scopeId?: string) =>
    tabs.filter((tab) => tab.conversationId === conversationId && tab.scopeId === scopeId)
  const chromium = {
    state: vi.fn(async (conversationId: string, scopeId?: string) => {
      const list = owned(conversationId, scopeId).map(({ id, url, title }) => ({ id, url, title }))
      return { tabs: list, activeId: scopeId ? (list[0]?.id ?? null) : (active.get(conversationId) ?? null) }
    }),
    page: vi.fn(async (conversationId: string, tabId?: string) => {
      const id = tabId ?? active.get(conversationId)
      const tab = tabs.find((candidate) => candidate.id === id && candidate.conversationId === conversationId)
      if (!tab) throw new Error('This tab of the bot’s Chromium is no longer open.')
      return pageOf(tab.id)
    }),
    createTab: vi.fn(
      async (
        conversationId: string,
        url: string | undefined,
        options: { ownerScopeId?: string; activate?: boolean } = {}
      ) => {
        const id = `T${++seq}`
        tabs.push({
          id,
          url: url ?? 'https://www.google.com',
          title: '',
          conversationId,
          ...(options.ownerScopeId ? { scopeId: options.ownerScopeId } : {}),
        })
        if ((options.activate ?? true) && !options.ownerScopeId) active.set(conversationId, id)
        return id
      }
    ),
    closeTab: vi.fn(async (conversationId: string, tabId: string) => {
      const index = tabs.findIndex((tab) => tab.id === tabId && tab.conversationId === conversationId)
      if (index >= 0) tabs.splice(index, 1)
    }),
    switchTab: vi.fn(async (conversationId: string, tabId: string) => void active.set(conversationId, tabId)),
    ownerScopeOf: vi.fn((conversationId: string, tabId: string) => {
      const tab = tabs.find((candidate) => candidate.id === tabId)
      return tab?.conversationId === conversationId ? tab.scopeId : undefined
    }),
    tabIdsOwnedByScope: vi.fn((conversationId: string, scopeId: string) =>
      owned(conversationId, scopeId).map((tab) => tab.id)
    ),
  }
  return { chromium: chromium as unknown as BotChromium, mock: chromium, tabs, pages }
}

function register(convId: string) {
  const handlers: Record<string, Handler> = {}
  const descriptions: Record<string, string> = {}
  registerBrowserTools({
    server: {
      registerTool: (name: string, definition: { description: string }, handler: Handler) => {
        descriptions[name] = definition.description
        handlers[name] = handler
      },
    } as never,
    convId,
    locale: 'en',
    t: ((key: string, values?: Record<string, unknown>) =>
      `${key}${values ? ` ${JSON.stringify(values)}` : ''}`) as never,
  })
  return { handlers, descriptions }
}

describe('browser tools on a bot’s own Chromium', () => {
  let fake: ReturnType<typeof fakeChromium>

  beforeEach(() => {
    fake = fakeChromium()
    setBrowserBackendResolver((convId) => (convId.startsWith('bot-') ? botChromiumBackend(fake.chromium) : null))
  })

  afterEach(() => {
    setBrowserBackendResolver(null)
    vi.clearAllMocks()
    h.scrollPosition.mockReset()
    h.pageProgress.mockReset()
    h.pageProgress.mockImplementation(async () => [0, 0, 1280, 720])
  })

  it('keeps the original evaluation result while the bot scrolls through the in-memory MCP server', async () => {
    const server = new McpServer({ name: 'app-tools', version: '1.0.0' })
    registerBrowserTools({ server, convId: 'bot-conv', locale: 'en', t: tFor('en', 'mcp') })
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    const client = new Client({ name: 'browser-test', version: '1.0.0' })
    await fake.mock.createTab('bot-conv', 'https://page.test/private')
    h.pageProgress.mockImplementation(async () => [
      0,
      0,
      1280,
      720,
      // Nested scroll container advancing while document scroll stays at 0,0.
      12,
      0,
      Math.min(h.evaluate.mock.calls.length * 500, 17_500),
      1280,
      18_000,
    ])
    const events = vi.fn()
    const guard = new ToolLoopGuard({ ...DEFAULT_TOOL_LOOP_GUARD_CONFIG, uiActionStopAt: 6 }, events)
    const name = 'browser_evaluate'
    const input = { expression: 'panel.scrollTop += 500' }
    const execute = async () => {
      const result = await client.callTool({ name, arguments: input })
      expect(result.content).toEqual([{ type: 'text', text: 'undefined' }])
      return (result.content as Array<{ text: string }>)[0].text
    }
    const run = guardToolExecute(name, execute, guard, undefined)
    try {
      await server.connect(serverTransport)
      await client.connect(clientTransport)
      for (let i = 0; i < 35; i++) {
        expect(await run(input, {})).toBe('undefined')
      }
      expect(events).not.toHaveBeenCalled()
      expect(h.evaluate).toHaveBeenCalledTimes(35)
      expect(h.pageProgress).toHaveBeenCalledWith(fake.pages.get('T1'), {
        signal: expect.any(AbortSignal),
        timeoutMs: 250,
      })

      // The 35th call reached the bottom. Stationary calls run without early refusal up to uiActionStopAt.
      for (let i = 0; i < 5; i++) {
        expect(await run(input, {})).toBe('undefined')
      }
      expect(guard.stopped).toMatchObject({ toolName: 'browser_evaluate', reason: 'repeated-calls' })
      await expect(run(input, {})).rejects.toThrow('stopped this turn')
      expect(h.evaluate).toHaveBeenCalledTimes(40)
      expect(JSON.stringify(events.mock.calls)).not.toContain('page.test')
    } finally {
      await client.close()
      await server.close()
    }
  })

  it('tracks nested scroll progress for repeated browser_press_key scrolling', async () => {
    const { handlers } = register('bot-conv')
    await fake.mock.createTab('bot-conv', 'https://page.test/feed')
    let call = 0
    h.pageProgress.mockImplementation(async () => [0, 0, 1280, 720, 4, 0, ++call * 400, 1280, 20_000])
    const input = { key: 'PageDown' }
    const execute = async () => (await handlers.browser_press_key(input)).content[0].text
    const guard = new ToolLoopGuard({ ...DEFAULT_TOOL_LOOP_GUARD_CONFIG, uiActionStopAt: 5 })
    const run = guardToolExecute('browser_press_key', execute, guard, undefined)
    for (let i = 0; i < 12; i++) {
      expect(await run(input, {})).toContain('PageDown')
    }
    expect(guard.stopped).toBeNull()
  })

  it('detects URL changes at the same position and skips metadata outside a guarded evaluation', async () => {
    const { handlers } = register('bot-conv')
    await fake.mock.createTab('bot-conv', 'https://page.test/')
    const input = { expression: 'nextPage()' }
    const execute = async () => (await handlers.browser_evaluate(input)).content[0].text
    expect(await execute()).toBe('undefined')
    expect(h.pageProgress).not.toHaveBeenCalled()
    const guard = new ToolLoopGuard({ ...DEFAULT_TOOL_LOOP_GUARD_CONFIG, uiActionStopAt: 4 })
    const run = guardToolExecute('browser_evaluate', execute, guard, undefined)
    for (let index = 0; index < 8; index++) {
      fake.tabs[0].url = `https://page.test/${index}`
      expect(await run(input, {})).toBe('undefined')
    }
    expect(guard.stopped).toBeNull()
  })

  it('falls back to result comparisons across missing or invalid observations', async () => {
    const { handlers } = register('bot-conv')
    await fake.mock.createTab('bot-conv', 'https://page.test/')
    const input = { expression: 'window.scrollBy(0, 500)' }
    const execute = async () => (await handlers.browser_evaluate(input)).content[0].text
    const guard = new ToolLoopGuard({ ...DEFAULT_TOOL_LOOP_GUARD_CONFIG, uiActionStopAt: 4 })
    const run = guardToolExecute('browser_evaluate', execute, guard, undefined)
    expect(await run(input, {})).toBe('undefined')
    h.pageProgress.mockRejectedValueOnce(new Error('timeout'))
    expect(await run(input, {})).toBe('undefined')
    h.pageProgress.mockResolvedValueOnce([0, 500, 1280, 1200])
    expect(await run(input, {})).toBe('undefined')
    h.pageProgress.mockResolvedValueOnce(null)
    expect(await run(input, {})).toBe('undefined')
    expect(guard.stopped).toMatchObject({ toolName: 'browser_evaluate', reason: 'repeated-calls' })
    await expect(run(input, {})).rejects.toThrow('stopped this turn')
    expect(h.evaluate).toHaveBeenCalledTimes(4)
  })

  it('propagates cancellation during observation without repeating the script', async () => {
    const { handlers } = register('bot-conv')
    await fake.mock.createTab('bot-conv', 'https://page.test/')
    const input = { expression: 'nextPage()' }
    const controller = new AbortController()
    const { signal } = controller
    h.pageProgress.mockImplementationOnce(async () => {
      controller.abort()
      throw new Error('interrupted')
    })
    const execute = async () => (await handlers.browser_evaluate(input, { signal })).content[0].text
    const run = guardToolExecute('browser_evaluate', execute, new ToolLoopGuard(), undefined)
    await expect(run(input, { abortSignal: signal })).rejects.toMatchObject({ name: 'AbortError' })
    expect(h.pageProgress).toHaveBeenCalledWith(fake.pages.get('T1'), { signal, timeoutMs: 250 })
    expect(h.evaluate).toHaveBeenCalledTimes(1)
  })

  it('drives the conversation’s active tab and describes the bot’s browser', async () => {
    const { handlers, descriptions } = register('bot-conv')
    expect(descriptions.browser_navigate).toContain('notes.botChromium')
    await handlers.browser_new_tab({ url: 'https://a.test' })
    await handlers.browser_navigate({ url: 'https://b.test' })
    expect(h.navigate).toHaveBeenCalledWith(fake.pages.get('T1'), 'https://b.test', {})
    expect(fake.mock.page).toHaveBeenCalledWith('bot-conv')
    expect(h.acquireBrowserForControl).not.toHaveBeenCalled()

    const listed = await handlers.browser_tabs({})
    expect(listed.content[0]!.text).toContain('https://a.test')
    await handlers.browser_new_tab({ url: 'https://c.test' })
    await handlers.browser_switch_tab({ index: 1 })
    expect(fake.mock.switchTab).toHaveBeenCalledWith('bot-conv', 'T1')
    await handlers.browser_close_tab({ index: 2 })
    expect(fake.mock.closeTab).toHaveBeenCalledWith('bot-conv', 'T2')
    await expect(handlers.browser_close_tab({ index: 5 })).resolves.toMatchObject({ isError: true })
  })

  it('takes screenshots through the protocol', async () => {
    const decoded = { isEmpty: () => false }
    const createFromBuffer = vi.spyOn(nativeImage, 'createFromBuffer').mockReturnValue(decoded as never)
    const { handlers } = register('bot-conv')
    await handlers.browser_new_tab({})
    await handlers.browser_screenshot({}, { signal: new AbortController().signal })
    expect(fake.pages.get('T1')!.captureScreenshot).toHaveBeenCalled()
    expect(createFromBuffer).toHaveBeenCalledWith(Buffer.from('png'))
    createFromBuffer.mockRestore()
  })

  it('keeps every other conversation on the drawer’s browser', async () => {
    const lease = { webContents: { drawer: true }, captureFrame: vi.fn(), release: vi.fn() }
    h.acquireBrowserForControl.mockReturnValue(lease)
    const { handlers, descriptions } = register('owner-conv')
    expect(descriptions.browser_navigate).toContain('notes.drawer')
    await handlers.browser_navigate({ url: 'https://d.test' })
    expect(h.navigate).toHaveBeenCalledWith(lease.webContents, 'https://d.test', {})
    expect(lease.release).toHaveBeenCalled()
    expect(fake.mock.page).not.toHaveBeenCalled()
  })
})
