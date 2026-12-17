import { z } from 'zod'
import * as bc from '../../browser-control'
import { browserProgress, browserProgressHash } from '../../chat/tool-robustness/browser-progress'
import { browserBackendFor, type BrowserBackendLease } from './browser-backend'
import type { McpToolContext } from './context'

const SCREENSHOT_METADATA_TIMEOUT_MS = 1_000
const EVALUATE_PROGRESS_TIMEOUT_MS = 250

function shortBrowserError(error: unknown): string {
  return String((error as Error)?.message ?? error)
    .replace(/\s+/g, ' ')
    .slice(0, 180)
}

export function registerBrowserTools(ctx: McpToolContext): void {
  const { server, convId, t } = ctx
  // The drawer's browser, or the bot's own Chromium in bot mode: read on each call, since a bot's conversation
  // resolves its bot once the environment has started.
  const backend = () => browserBackendFor(convId)
  const DRAWER_NOTE = backend().kind === 'bot-chromium' ? t('notes.botChromium') : t('notes.drawer')

  const controlFor = (extra?: { signal?: AbortSignal }): bc.BrowserControlOperationOptions =>
    extra?.signal ? { signal: extra.signal } : {}

  const withBrowserLease = async <T>(operation: (lease: BrowserBackendLease) => Promise<T>): Promise<T> => {
    const lease = await backend().acquireActive(convId)
    try {
      return await operation(lease)
    } finally {
      lease.release()
    }
  }
  const withBrowserActivity = <T>(
    extra: { signal?: AbortSignal } | undefined,
    operation: (browser: bc.BrowserPage, control: bc.BrowserControlOperationOptions) => Promise<T>
  ): Promise<T> => {
    const control = controlFor(extra)
    return withBrowserLease((lease) => operation(lease.page, control))
  }
  const recordBrowserProgress = async (
    browser: bc.BrowserPage,
    control: bc.BrowserControlOperationOptions
  ): Promise<void> => {
    const progress = browserProgress.getStore()
    if (!progress) return
    try {
      const state = await bc.pageProgress(browser, { ...control, timeoutMs: EVALUATE_PROGRESS_TIMEOUT_MS })
      if (state) progress.hash = browserProgressHash(browser.getURL(), state)
    } catch {
      // The action already ran. A missing observation falls back to comparing its result alone.
    }
    control.signal?.throwIfAborted()
  }

  server.registerTool(
    'browser_navigate',
    {
      title: t('tools.browser_navigate.title'),
      description: t('tools.browser_navigate.description') + DRAWER_NOTE,
      inputSchema: { url: z.string().describe(t('tools.browser_navigate.params.url')) },
    },
    async ({ url }, extra) => {
      return withBrowserActivity(extra, async (browser, control) => {
        const r = await bc.navigate(browser, url, control)
        return { content: [{ type: 'text', text: t('returns.browser.navigated', { url: r.url }) }] }
      })
    }
  )

  for (const [name, dir, titleKey] of [
    ['browser_back', 'back', 'browser_back'],
    ['browser_forward', 'forward', 'browser_forward'],
    ['browser_reload', 'reload', 'browser_reload'],
  ] as const) {
    const label = t(`tools.${titleKey}.title`)
    server.registerTool(
      name,
      {
        title: label,
        description:
          (dir === 'reload' ? t('tools.browser_nav.reloadDesc') : t('tools.browser_nav.moveDesc', { label })) +
          t('tools.browser_nav.descSuffix') +
          DRAWER_NOTE,
        inputSchema: {},
      },
      async (_args, extra) => {
        return withBrowserActivity(extra, async (browser, control) => {
          const r = await bc.navHistory(browser, dir, control)
          if (!r.moved && dir !== 'reload')
            return { content: [{ type: 'text', text: t('returns.browser.noHistory', { label: label.toLowerCase() }) }] }
          return {
            content: [
              {
                type: 'text',
                text:
                  dir === 'reload'
                    ? t('returns.browser.reloaded', { url: r.url })
                    : t('returns.browser.moved', { label, url: r.url }),
              },
            ],
          }
        })
      }
    )
  }

  server.registerTool(
    'browser_wait_for',
    {
      title: t('tools.browser_wait_for.title'),
      description: t('tools.browser_wait_for.description') + DRAWER_NOTE,
      inputSchema: {
        selector: z.string().optional().describe(t('tools.browser_wait_for.params.selector')),
        text: z.string().optional().describe(t('tools.browser_wait_for.params.text')),
        network_idle: z.boolean().optional().describe(t('tools.browser_wait_for.params.networkIdle')),
        timeout_ms: z.number().int().positive().optional().describe(t('tools.browser_wait_for.params.timeoutMs')),
      },
    },
    async ({ selector, text, network_idle, timeout_ms }, extra) => {
      return withBrowserActivity(extra, async (browser, control) => {
        const r = await bc.waitFor(browser, {
          selector,
          text,
          networkIdle: network_idle,
          timeoutMs: timeout_ms,
          ...control,
        })
        const what = selector
          ? t('returns.browser.waitWhatSelector', { selector })
          : text
            ? t('returns.browser.waitWhatText', { text })
            : network_idle
              ? t('returns.browser.waitWhatNetwork')
              : t('returns.browser.waitWhatNone')
        return {
          content: [
            {
              type: 'text',
              text: r.matched
                ? t('returns.browser.waitOk', { what, ms: r.waitedMs })
                : t('returns.browser.waitTimeout', { what, ms: r.waitedMs }),
            },
          ],
        }
      })
    }
  )

  server.registerTool(
    'browser_snapshot',
    {
      title: t('tools.browser_snapshot.title'),
      description: t('tools.browser_snapshot.description') + DRAWER_NOTE,
      inputSchema: {},
    },
    async (_args, extra) => {
      return withBrowserActivity(extra, async (browser, control) => {
        const r = await bc.snapshot(browser, control)
        const pct = r.scroll.maxY > 0 ? Math.round((r.scroll.y / r.scroll.maxY) * 100) : 0
        const head = t('returns.browser.snapshotHead', {
          url: r.url,
          width: r.viewport.width,
          height: r.viewport.height,
          y: r.scroll.y,
          maxY: r.scroll.maxY,
          pct,
          mouseX: r.mouse.x,
          mouseY: r.mouse.y,
        })
        return {
          content: [{ type: 'text', text: `${head}\n${JSON.stringify(r.elements, null, 2)}` }],
        }
      })
    }
  )

  server.registerTool(
    'browser_click',
    {
      title: t('tools.browser_click.title'),
      description: t('tools.browser_click.description'),
      inputSchema: { ref: z.number().int().describe(t('tools.browser_click.params.ref')) },
    },
    async ({ ref }, extra) => {
      return withBrowserActivity(extra, async (browser, control) => {
        await bc.clickRef(browser, ref, control)
        return { content: [{ type: 'text', text: t('returns.browser.clicked', { ref }) }] }
      })
    }
  )

  server.registerTool(
    'browser_double_click',
    {
      title: t('tools.browser_double_click.title'),
      description: t('tools.browser_double_click.description'),
      inputSchema: { ref: z.number().int().describe(t('tools.browser_double_click.params.ref')) },
    },
    async ({ ref }, extra) => {
      return withBrowserActivity(extra, async (browser, control) => {
        await bc.doubleClickRef(browser, ref, control)
        return { content: [{ type: 'text', text: t('returns.browser.doubleClicked', { ref }) }] }
      })
    }
  )

  server.registerTool(
    'browser_right_click',
    {
      title: t('tools.browser_right_click.title'),
      description: t('tools.browser_right_click.description'),
      inputSchema: { ref: z.number().int().describe(t('tools.browser_right_click.params.ref')) },
    },
    async ({ ref }, extra) => {
      return withBrowserActivity(extra, async (browser, control) => {
        await bc.rightClickRef(browser, ref, control)
        return { content: [{ type: 'text', text: t('returns.browser.rightClicked', { ref }) }] }
      })
    }
  )

  server.registerTool(
    'browser_drag',
    {
      title: t('tools.browser_drag.title'),
      description: t('tools.browser_drag.description'),
      inputSchema: {
        from_ref: z.number().int().describe(t('tools.browser_drag.params.fromRef')),
        to_ref: z.number().int().describe(t('tools.browser_drag.params.toRef')),
      },
    },
    async ({ from_ref, to_ref }, extra) => {
      return withBrowserActivity(extra, async (browser, control) => {
        await bc.dragRef(browser, from_ref, to_ref, control)
        return { content: [{ type: 'text', text: t('returns.browser.dragged', { from: from_ref, to: to_ref }) }] }
      })
    }
  )

  server.registerTool(
    'browser_type',
    {
      title: t('tools.browser_type.title'),
      description: t('tools.browser_type.description'),
      inputSchema: {
        ref: z.number().int().describe(t('tools.browser_type.params.ref')),
        text: z.string().describe(t('tools.browser_type.params.text')),
        clear: z.boolean().optional().describe(t('tools.browser_type.params.clear')),
      },
    },
    async ({ ref, text, clear }, extra) => {
      return withBrowserActivity(extra, async (browser, control) => {
        await bc.typeRef(browser, ref, text, clear, control)
        return {
          content: [
            {
              type: 'text',
              text: clear ? t('returns.browser.clearedTyped', { ref }) : t('returns.browser.typed', { ref }),
            },
          ],
        }
      })
    }
  )

  server.registerTool(
    'browser_press_key',
    {
      title: t('tools.browser_press_key.title'),
      description: t('tools.browser_press_key.description') + DRAWER_NOTE,
      inputSchema: {
        key: z.string().describe(t('tools.browser_press_key.params.key')),
        modifiers: z
          .array(z.enum(['Control', 'Meta', 'Alt', 'Shift']))
          .optional()
          .describe(t('tools.browser_press_key.params.modifiers')),
      },
    },
    async ({ key, modifiers }, extra) => {
      return withBrowserActivity(extra, async (browser, control) => {
        await bc.pressKey(browser, key, modifiers, control)
        await recordBrowserProgress(browser, control)
        const combo = modifiers?.length ? `${modifiers.join('+')}+${key}` : key
        return { content: [{ type: 'text', text: t('returns.browser.key', { combo }) }] }
      })
    }
  )

  server.registerTool(
    'browser_read_text',
    {
      title: t('tools.browser_read_text.title'),
      description: t('tools.browser_read_text.description') + DRAWER_NOTE,
      inputSchema: {},
    },
    async (_args, extra) => {
      return withBrowserActivity(extra, async (browser, control) => {
        const text = await bc.readText(browser, control)
        return { content: [{ type: 'text', text }] }
      })
    }
  )

  server.registerTool(
    'browser_screenshot',
    {
      title: t('tools.browser_screenshot.title'),
      description: t('tools.browser_screenshot.description') + DRAWER_NOTE,
      // Read by the UI only: the capture does not change.
      inputSchema: {
        share: z.boolean().optional().describe(t('tools.browser_screenshot.params.share')),
      },
    },
    async (_args, extra) => {
      const { signal = extra.signal } = controlFor(extra)
      return withBrowserLease(async (acquired) => {
        const browser = acquired.page
        const data = await bc.screenshot(browser, {
          signal,
          captureFrame: acquired.captureFrame,
        })
        const m = bc.mousePosition(browser)
        let s: bc.ScrollPosition | null = null
        let scrollError: unknown
        try {
          s = await bc.scrollPosition(browser, {
            signal,
            timeoutMs: SCREENSHOT_METADATA_TIMEOUT_MS,
          })
        } catch (error) {
          if (signal.aborted) throw error
          scrollError = error
        }
        const pct = s && s.maxY > 0 ? Math.round((s.y / s.maxY) * 100) : 0
        return {
          content: [
            { type: 'image', data, mimeType: 'image/png' },
            {
              type: 'text',
              text: s
                ? t('returns.browser.screenshotInfo', { x: m.x, y: m.y, y2: s.y, maxY: s.maxY, pct })
                : t('returns.browser.screenshotInfoUnavailable', {
                    x: m.x,
                    y: m.y,
                    error: shortBrowserError(scrollError),
                  }),
            },
          ],
        }
      })
    }
  )

  server.registerTool(
    'browser_evaluate',
    {
      title: t('tools.browser_evaluate.title'),
      description: t('tools.browser_evaluate.description') + DRAWER_NOTE,
      inputSchema: {
        expression: z.string().describe(t('tools.browser_evaluate.params.expression')),
      },
    },
    async ({ expression }, extra) => {
      return withBrowserActivity(extra, async (browser, control) => {
        const r = await bc.evaluate(browser, expression, control)
        await recordBrowserProgress(browser, control)
        return { content: [{ type: 'text', text: r.value }] }
      })
    }
  )

  server.registerTool(
    'browser_mouse_move',
    {
      title: t('tools.browser_mouse_move.title'),
      description: t('tools.browser_mouse_move.description') + DRAWER_NOTE,
      inputSchema: {
        x: z.number().finite().describe(t('tools.browser_mouse_move.params.x')),
        y: z.number().finite().describe(t('tools.browser_mouse_move.params.y')),
      },
    },
    async ({ x, y }, extra) => {
      return withBrowserActivity(extra, async (browser, control) => {
        const p = await bc.moveMouse(browser, x, y, control)
        return { content: [{ type: 'text', text: t('returns.browser.mouseMoved', { x: p.x, y: p.y }) }] }
      })
    }
  )

  server.registerTool(
    'browser_scroll',
    {
      title: t('tools.browser_scroll.title'),
      description: t('tools.browser_scroll.description') + DRAWER_NOTE,
      inputSchema: {
        dy: z.number().finite().optional().describe(t('tools.browser_scroll.params.dy')),
        dx: z.number().finite().optional().describe(t('tools.browser_scroll.params.dx')),
        y: z.number().finite().optional().describe(t('tools.browser_scroll.params.y')),
        x: z.number().finite().optional().describe(t('tools.browser_scroll.params.x')),
        to: z.enum(['top', 'bottom']).optional().describe(t('tools.browser_scroll.params.to')),
        selector: z.string().optional().describe(t('tools.browser_scroll.params.selector')),
        container: z.string().optional().describe(t('tools.browser_scroll.params.container')),
      },
    },
    async ({ dx, dy, x, y, to, selector, container }, extra) => {
      return withBrowserActivity(extra, async (browser, control) => {
        const p = await bc.scroll(browser, { dx, dy, x, y, to, selector, container }, control)
        const pct = p.maxY > 0 ? Math.round((p.y / p.maxY) * 100) : 0
        const onde = container ? t('returns.browser.scrollContainer', { container }) : ''
        return {
          content: [
            {
              type: 'text',
              text: t('returns.browser.scroll', { y: p.y, maxY: p.maxY, pct, x: p.x, maxX: p.maxX, where: onde }),
            },
          ],
        }
      })
    }
  )

  server.registerTool(
    'browser_console_logs',
    {
      title: t('tools.browser_console_logs.title'),
      description: t('tools.browser_console_logs.description') + DRAWER_NOTE,
      inputSchema: {
        level: z
          .enum(['log', 'info', 'warning', 'error', 'debug', 'exception'])
          .optional()
          .describe(t('tools.browser_console_logs.params.level')),
        limit: z.number().int().optional().describe(t('tools.browser_console_logs.params.limit')),
      },
    },
    async ({ level, limit }, extra) => {
      return withBrowserActivity(extra, async (browser, control) => {
        const logs = await bc.getConsoleLogs(browser, { level, limit }, control)
        const text = logs.length
          ? logs.map((l) => `[${l.level}] ${l.text}`).join('\n')
          : t('returns.browser.noConsoleLogs')
        return { content: [{ type: 'text', text }] }
      })
    }
  )

  server.registerTool(
    'browser_network_logs',
    {
      title: t('tools.browser_network_logs.title'),
      description: t('tools.browser_network_logs.description') + DRAWER_NOTE,
      inputSchema: {
        onlyErrors: z.boolean().optional().describe(t('tools.browser_network_logs.params.onlyErrors')),
        limit: z.number().int().optional().describe(t('tools.browser_network_logs.params.limit')),
      },
    },
    async ({ onlyErrors, limit }, extra) => {
      return withBrowserActivity(extra, async (browser, control) => {
        const net = await bc.getNetworkLogs(browser, { onlyErrors, limit }, control)
        const text = net.length
          ? net
              .map(
                (n) =>
                  `${n.method} ${n.status ?? (n.failed ? 'FAILED' : '...')} ${n.url}${
                    n.errorText ? ` (${n.errorText})` : ''
                  }`
              )
              .join('\n')
          : t('returns.browser.noNetworkLogs')
        return { content: [{ type: 'text', text }] }
      })
    }
  )

  server.registerTool(
    'browser_clear_logs',
    {
      title: t('tools.browser_clear_logs.title'),
      description: t('tools.browser_clear_logs.description') + DRAWER_NOTE,
      inputSchema: {},
    },
    async (_args, extra) => {
      return withBrowserActivity(extra, async (browser) => {
        await bc.clearLogs(browser)
        return { content: [{ type: 'text', text: t('returns.browser.logsCleared') }] }
      })
    }
  )

  server.registerTool(
    'browser_set_dialog_behavior',
    {
      title: t('tools.browser_set_dialog_behavior.title'),
      description: t('tools.browser_set_dialog_behavior.description') + DRAWER_NOTE,
      inputSchema: {
        accept: z.boolean().describe(t('tools.browser_set_dialog_behavior.params.accept')),
        prompt_text: z.string().optional().describe(t('tools.browser_set_dialog_behavior.params.promptText')),
      },
    },
    async ({ accept, prompt_text }, extra) => {
      return withBrowserActivity(extra, async (browser, control) => {
        await bc.setDialogBehavior(browser, accept, prompt_text, control)
        return {
          content: [
            {
              type: 'text',
              text: t('returns.browser.dialogBehavior', {
                action: accept ? t('returns.browser.dialogAccepted') : t('returns.browser.dialogCancelled'),
                prompt: prompt_text ? t('returns.browser.dialogPrompt', { text: prompt_text }) : '',
              }),
            },
          ],
        }
      })
    }
  )

  // Browser tab management uses one-based indices from browser_tabs, resolved to the backend's tab IDs through its
  // state. Other browser tools operate on the active tab through acquireActive.
  server.registerTool(
    'browser_tabs',
    {
      title: t('tools.browser_tabs.title'),
      description: t('tools.browser_tabs.description') + DRAWER_NOTE,
      inputSchema: {},
    },
    async () => {
      backend().touch(convId)
      const st = await backend().state(convId)
      if (st.tabs.length === 0) return { content: [{ type: 'text', text: t('returns.browser.noTabs') }] }
      const text = st.tabs
        .map((tab, i) =>
          t('returns.browser.tabRow', {
            index: i + 1,
            active: tab.id === st.activeId ? t('returns.browser.tabRowActive') : '',
            title: tab.title || t('returns.browser.tabRowNewTitle'),
            url: tab.url || 'about:blank',
          })
        )
        .join('\n')
      return { content: [{ type: 'text', text }] }
    }
  )

  server.registerTool(
    'browser_switch_tab',
    {
      title: t('tools.browser_switch_tab.title'),
      description: t('tools.browser_switch_tab.description') + DRAWER_NOTE,
      inputSchema: {
        index: z.number().int().positive().describe(t('tools.browser_switch_tab.params.index')),
      },
    },
    async ({ index }) => {
      const st = await backend().state(convId)
      const tab = st.tabs[index - 1]
      if (!tab)
        return {
          content: [{ type: 'text', text: t('errors.tabNotExist', { index, total: st.tabs.length }) }],
          isError: true,
        }
      await backend().switchTab(convId, tab.id)
      backend().touch(convId)
      return {
        content: [{ type: 'text', text: t('returns.browser.tabActive', { index, label: tab.title || tab.url }) }],
      }
    }
  )

  server.registerTool(
    'browser_new_tab',
    {
      title: t('tools.browser_new_tab.title'),
      description: t('tools.browser_new_tab.description') + DRAWER_NOTE,
      inputSchema: {
        url: z.string().optional().describe(t('tools.browser_new_tab.params.url')),
      },
    },
    async ({ url }) => {
      await backend().createTab(convId, url)
      backend().touch(convId)
      const st = await backend().state(convId)
      return {
        content: [
          { type: 'text', text: t('returns.browser.tabOpened', { index: st.tabs.length, total: st.tabs.length }) },
        ],
      }
    }
  )

  server.registerTool(
    'browser_close_tab',
    {
      title: t('tools.browser_close_tab.title'),
      description: t('tools.browser_close_tab.description') + DRAWER_NOTE,
      inputSchema: {
        index: z.number().int().positive().describe(t('tools.browser_close_tab.params.index')),
      },
    },
    async ({ index }) => {
      const st = await backend().state(convId)
      const tab = st.tabs[index - 1]
      if (!tab)
        return {
          content: [{ type: 'text', text: t('errors.tabNotExist', { index, total: st.tabs.length }) }],
          isError: true,
        }
      await backend().closeTab(convId, tab.id)
      backend().touch(convId)
      return { content: [{ type: 'text', text: t('returns.browser.tabClosed', { index }) }] }
    }
  )
}
