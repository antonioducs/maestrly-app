import { readFileSync } from 'node:fs'
import { act, createElement, startTransition, Suspense, useMemo, useState, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { applyChatEvent, type ChatMessage, type ChatStreamEvent, type MessagePart } from '../../src/shared/chat'

/**
 * Renderer modules read `window` as they load, so the document goes in before any import. Each render of a message
 * row renders its text through the viewer: counting those counts row renders.
 */
const { dom, rendered, preload } = await vi.hoisted(async () => {
  const { installRenderCountDom } = await import('../helpers/render-count-dom')
  const preload: { hostApi: unknown } = { hostApi: null }
  const dom = installRenderCountDom({
    api: {
      hostApi: () => preload.hostApi,
      assistantSettings: async () => ({ settings: { enabled: true }, assistantConversationId: null }),
      platformInfo: { os: 'linux' },
      hostsList: () => Promise.resolve([]),
      onHostsChanged: () => () => undefined,
    },
  })
  return { dom, preload, rendered: { markdown: [] as string[], composer: 0 } }
})

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
  initReactI18next: { type: '3rdParty', init: () => undefined },
}))
vi.mock('@/components/MarkdownViewer', () => ({
  MarkdownViewer: ({ markdown }: { markdown: string }) => {
    rendered.markdown.push(markdown)
    return null
  },
}))
// The composer stands for the whole view: it renders once per render of the conversation.
vi.mock('@/components/chat/ChatComposer', () => ({
  ChatComposer: () => {
    rendered.composer++
    return null
  },
}))

import { ChatMessageList } from '../../src/renderer/components/chat/ChatMessageList'
import { ChatView } from '../../src/renderer/components/chat/ChatView'
import {
  CHAT_MESSAGE_COMPARE_DEPTH,
  reuseShownMessages,
  sameMessageList,
} from '../../src/renderer/lib/chat-history-window'
import { withStatus } from '../../src/renderer/lib/use-agent-statuses'
import {
  createKeyedCallbacks,
  KEYED_CALLBACKS_CAPACITY,
  useKeyedCallbacks,
  type KeyedCallbacks,
} from '../../src/renderer/lib/keyed-callbacks'

const CONVERSATION = 'conv-render'

const text = (id: string, value: string): MessagePart => ({ type: 'text', id, text: value })
const user = (id: string, value: string): ChatMessage => ({
  id,
  conversationId: CONVERSATION,
  role: 'user',
  parts: [text(`${id}-t`, value)],
  createdAt: 1,
})
const answer = (id: string, value: string, extra: MessagePart[] = []): ChatMessage => ({
  id,
  conversationId: CONVERSATION,
  role: 'assistant',
  parts: [text(`${id}-t`, value), ...extra],
  createdAt: 2,
  finishReason: 'stop',
  responseDurationMs: 1_000,
})
const todo = (id: string): MessagePart => ({
  type: 'tool',
  id,
  toolCallId: id,
  toolName: 'todo_write',
  input: { todos: [] },
  state: { status: 'completed', output: '' },
})

/** A copy as a history read returns it: equal in every field, never the same object. */
const reread = (messages: ChatMessage[]): ChatMessage[] => structuredClone(messages)

const history = (): ChatMessage[] => [
  user('u1', 'First question'),
  answer('a1', 'First answer'),
  user('u2', 'Second question'),
  answer('a2', 'Second answer'),
]

/** A host API that answers what a conversation asks while it mounts, and records its event listeners. */
function fakeHostApi() {
  const listeners = new Map<string, Array<(...args: unknown[]) => void>>()
  const calls = new Map<string, number>()
  let page: ChatMessage[] = []
  const answers: Record<string, () => unknown> = {
    chatHistoryPage: () => ({ messages: reread(page), hasMore: false, earliestSeq: 1 }),
    chatRuntime: () => ({
      streaming: false,
      compacting: false,
      pendingPermissions: [],
      queuedMessages: [],
      midTurnSteering: false,
      liveReasoningUpdate: false,
      liveReasoningEfforts: [],
      liveReasoningReset: false,
      pendingQuestions: [],
    }),
    chatConfig: () => ({ providers: [], subscriptionAccountPools: [] }),
    chatGetMode: () => 'agent',
    chatGetReasoning: () => 'off',
    chatCommands: () => ({ prompts: [], project: [], skills: [] }),
    chatSubagentProfilesCatalog: () => ({ agents: [] }),
    chatSubagentSessions: () => [],
    turnSnapshotsList: () => ({ records: [] }),
    routinesList: () => [],
  }
  const api = new Proxy(
    {},
    {
      get: (_target, member) => {
        const name = String(member)
        if (name === 'then') return undefined
        if (/^on[A-Z]/.test(name))
          return (...args: unknown[]) => {
            const listener = args.at(-1) as (...values: unknown[]) => void
            const list = listeners.get(name) ?? []
            listeners.set(name, [...list, listener])
            return () => listeners.set(name, (listeners.get(name) ?? []).filter((item) => item !== listener))
          }
        return () => {
          calls.set(name, (calls.get(name) ?? 0) + 1)
          return Promise.resolve(answers[name]?.() ?? null)
        }
      },
    }
  )
  return {
    api,
    setPage: (messages: ChatMessage[]) => void (page = messages),
    calls: (name: string) => calls.get(name) ?? 0,
    emit: (name: string, ...args: unknown[]) => {
      for (const listener of listeners.get(name) ?? []) listener(...args)
    },
  }
}

const host = fakeHostApi()
preload.hostApi = host.api
let root: Root | null = null

afterAll(() => dom.restore())
beforeEach(() => {
  rendered.markdown.length = 0
  rendered.composer = 0
})
afterEach(async () => {
  await act(async () => root?.unmount())
  root = null
})

async function render(node: ReactNode): Promise<void> {
  root ??= createRoot(dom.mount())
  await act(async () => root!.render(node))
}

/** Rows rendered by `change`, by the text they show. */
async function rowsRenderedBy(change: () => void | Promise<void>): Promise<string[]> {
  rendered.markdown.length = 0
  await act(async () => {
    await change()
  })
  return [...rendered.markdown]
}

describe('message rows render only for their own changes', () => {
  const noop = () => undefined
  const stableProps = {
    conversationId: CONVERSATION,
    streaming: true,
    visible: true,
    editingId: null,
    onStartEdit: noop,
    onCancelEdit: noop,
    onSubmitEdit: noop,
    onRetrySteering: noop,
  }

  /** Renders the list the way a conversation does; `inlineRetry` gives it a new retry callback on each render. */
  function harness(initial: ChatMessage[], inlineRetry = false) {
    const control: { set?: (messages: ChatMessage[]) => void; setBusy?: (busy: boolean) => void } = {}
    function Harness() {
      const [messages, setMessages] = useState(initial)
      const [busy, setBusy] = useState(false)
      control.set = setMessages
      control.setBusy = setBusy
      // As the conversation does: the receipt state changes only with the turn.
      const reviewReceipt = useMemo(() => ({ check: null, busy }), [busy])
      return createElement(ChatMessageList, {
        ...stableProps,
        messages,
        reviewReceipt,
        ...(inlineRetry ? { onRetrySteering: (value: string) => void value } : {}),
      })
    }
    return { element: createElement(Harness), control }
  }

  const delta = (messages: ChatMessage[], value: string): ChatMessage[] =>
    applyChatEvent(messages, { kind: 'text-delta', messageId: 'a2', partId: 'a2-t', delta: value })

  it('streams a token into the live answer without rendering the rows before it', async () => {
    const live = history().map((message) =>
      message.id === 'a2' ? { ...message, finishReason: undefined, responseDurationMs: undefined } : message
    )
    const { element, control } = harness(live)
    await render(element)
    expect(rendered.markdown).toEqual(['First question', 'First answer', 'Second question', 'Second answer'])

    let messages = live
    const rows = await rowsRenderedBy(() => control.set!((messages = delta(messages, ' grows'))))
    expect(rows).toEqual(['Second answer grows'])
  })

  it('renders every row again when the retry callback is a new function on each render', async () => {
    // The cost that a stable `onRetrySteering` removes: an inline arrow defeats every row's memo.
    const { element, control } = harness(history(), true)
    await render(element)
    let messages = history()
    const rows = await rowsRenderedBy(() => control.set!((messages = delta(messages, ' grows'))))
    expect(rows).toEqual(['First question', 'First answer', 'Second question', 'Second answer grows'])
  })

  it('does not render rows without a review receipt when a turn starts or ends', async () => {
    const { element, control } = harness(history())
    await render(element)
    expect(await rowsRenderedBy(() => control.setBusy!(true))).toEqual([])
    expect(await rowsRenderedBy(() => control.setBusy!(false))).toEqual([])
  })

  it('renders only the rows with a to-do card when the latest to-do list moves', async () => {
    const withTodo = history().map((message) =>
      message.id === 'a1' ? answer('a1', 'First answer', [todo('todo-1')]) : message
    )
    const { element, control } = harness(withTodo)
    await render(element)
    const rows = await rowsRenderedBy(() =>
      control.set!([...withTodo, user('u3', 'Third question'), answer('a3', 'Third answer', [todo('todo-2')])])
    )
    // The earlier to-do card hides, the new one shows; the rows without one stay as they were.
    expect(rows).toEqual(['First answer', 'Third question', 'Third answer'])
  })

  it('moves a mid-turn steering message inline once consumed and renders subsequent assistant text after it', async () => {
    const initial: ChatMessage[] = [
      user('u1', 'Initial prompt'),
      {
        id: 'a1',
        conversationId: CONVERSATION,
        role: 'assistant',
        parts: [{ type: 'text', id: 'p-before', text: 'Before steer' }],
        createdAt: 2,
      },
      {
        id: 's1',
        conversationId: CONVERSATION,
        role: 'user',
        parts: [{ type: 'text', id: 's1-t', text: 'Actually use +5' }],
        steering: { status: 'queued' },
        createdAt: 3,
      },
    ]
    const { element, control } = harness(initial)
    await render(element)
    // Before consumption: queued steering message sits after the assistant with its active-turn caption.
    expect(document.body.textContent).toContain('messages.steeringQueued')
    expect(rendered.markdown).toEqual(['Initial prompt', 'Before steer', 'Actually use +5'])

    // Once the agent reads the steer and replies, the steer moves inline before the new reply and drops the queued caption.
    const consumed: ChatMessage[] = [
      initial[0],
      {
        ...initial[1],
        parts: [
          { type: 'text', id: 'p-before', text: 'Before steer' },
          { type: 'text', id: 'p-after', text: 'Reply after steer' },
        ],
      },
      {
        ...initial[2],
        steering: { status: 'consumed', assistantMessageId: 'a1', afterPartId: 'p-before' },
      },
    ]
    const updatedRows = await rowsRenderedBy(() => control.set!(consumed))
    expect(document.body.textContent ?? '').not.toContain('messages.steeringQueued')
    // The earlier user row does not re-render; the split assistant and consumed steer render in chronological order.
    expect(updatedRows).toEqual(['Before steer', 'Actually use +5', 'Reply after steer'])
    const listRoot = document.body.lastChild?.firstChild as { childNodes?: Array<{ getAttribute?: (k: string) => string | null }> } | null
    const rowIds = (listRoot?.childNodes ?? []).map((node) => node.getAttribute?.('data-msg-id') ?? null)
    expect(rowIds.slice(0, 4)).toEqual(['u1', 'a1', 's1', null])
  })
})

describe('a conversation view renders only for its own changes', () => {
  const baseProps = {
    workspaceId: 'ws-1',
    conversationId: CONVERSATION,
    cwd: '/repo',
    experience: 'standard' as const,
    status: 'idle',
  }

  function shell(visible = true) {
    const control: { setVisible?: (visible: boolean) => void; renderShell?: () => void } = {}
    function Shell() {
      const [shown, setShown] = useState(visible)
      const [, setTick] = useState(0)
      control.setVisible = setShown
      control.renderShell = () => setTick((tick) => tick + 1)
      return createElement(ChatView, { ...baseProps, visible: shown })
    }
    return { element: createElement(Shell), control }
  }

  const stream = (event: ChatStreamEvent) => host.emit('onChatStream', event)

  async function mountShell() {
    host.setPage(history())
    const view = shell()
    await render(view.element)
    // History, runtime and catalogs answer in later microtasks.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    expect(rendered.markdown).toContain('Second answer')
    return view.control
  }

  it('streams a new answer without rendering the rows already shown', async () => {
    await mountShell()
    // The turn starting withdraws the last question's edit: that row renders once, for that.
    expect(
      await rowsRenderedBy(() => {
        stream({ kind: 'message-start', messageId: 'a3', createdAt: 3, responseStartedAt: 3 })
        stream({ kind: 'text-start', messageId: 'a3', partId: 'a3-t' })
      })
    ).toEqual(['Second question'])
    // Each token renders the live answer and nothing else.
    expect(
      await rowsRenderedBy(() => stream({ kind: 'text-delta', messageId: 'a3', partId: 'a3-t', delta: 'Third' }))
    ).toEqual(['Third'])
    expect(
      await rowsRenderedBy(() => stream({ kind: 'text-delta', messageId: 'a3', partId: 'a3-t', delta: ' answer' }))
    ).toEqual(['Third answer'])
  })

  it('skips rendering when the shell renders for something else', async () => {
    const control = await mountShell()
    const composerRenders = rendered.composer
    expect(await rowsRenderedBy(() => control.renderShell!())).toEqual([])
    expect(rendered.composer).toBe(composerRenders)
  })

  it('does not reload its catalog when hidden, and keeps unchanged rows when shown and read again', async () => {
    const control = await mountShell()
    const catalogReads = host.calls('chatSubagentProfilesCatalog')
    const historyReads = host.calls('chatHistoryPage')

    expect(await rowsRenderedBy(() => control.setVisible!(false))).toEqual([])
    expect(host.calls('chatSubagentProfilesCatalog')).toBe(catalogReads)

    const rows = await rowsRenderedBy(async () => {
      control.setVisible!(true)
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    expect(host.calls('chatSubagentProfilesCatalog')).toBe(catalogReads + 1)
    expect(host.calls('chatHistoryPage')).toBe(historyReads + 1)
    // The catalog empties and fills again for the user rows' edit; the answers, read again unchanged, stay.
    expect(rows.filter((row) => row.includes('answer'))).toEqual([])
  })
})

describe('history reads keep the messages already shown', () => {
  it('reuses equal messages and takes changed ones', () => {
    const shown = history()
    const read = reread(shown)
    read[3] = { ...read[3]!, parts: [text('a2-t', 'Second answer, edited')] }
    const next = reuseShownMessages(shown, read)
    expect(next.slice(0, 3).every((message, index) => message === shown[index])).toBe(true)
    expect(next[3]).toBe(read[3])
    expect(sameMessageList(shown, next)).toBe(false)
    expect(sameMessageList(shown, reuseShownMessages(shown, reread(shown)))).toBe(true)
  })

  it('treats any field difference, including added or binary fields, as a change', () => {
    const shown = history()
    const withUsage = reread(shown)
    withUsage[1] = { ...withUsage[1]!, usage: { input: 1, output: 2 } }
    expect(reuseShownMessages(shown, withUsage)[1]).toBe(withUsage[1])

    const bytes = (value: number): ChatMessage => ({
      ...user('u9', 'image'),
      parts: [{ type: 'file', id: 'f', name: 'a.png', mediaType: 'image/png', kind: 'image', data: String(value) }],
    })
    const binaryShown = [{ ...bytes(1), extra: new Uint8Array([1]) } as unknown as ChatMessage]
    const binaryRead = [{ ...bytes(1), extra: new Uint8Array([1]) } as unknown as ChatMessage]
    // Typed arrays are compared by identity: an equal copy still counts as changed.
    expect(reuseShownMessages(binaryShown, binaryRead)[0]).toBe(binaryRead[0])
  })

  /** An answer whose tool input nests `levels` objects deep, built anew on each call. */
  const deepAnswer = (levels: number): ChatMessage => {
    let input: unknown = 'leaf'
    for (let level = 0; level < levels; level++) input = { child: input }
    return answer('a1', 'First answer', [
      { type: 'tool', id: 'deep', toolCallId: 'deep', toolName: 'mcp__x', input, state: { status: 'completed', output: '' } },
    ])
  }

  it('keeps equal messages whose data nests within the compared depth', () => {
    const shown = [deepAnswer(4)]
    expect(reuseShownMessages(shown, [deepAnswer(4)])[0]).toBe(shown[0])
  })

  it('takes the message read when its data nests deeper than it compares', () => {
    const shown = [deepAnswer(CHAT_MESSAGE_COMPARE_DEPTH)]
    const read = [deepAnswer(CHAT_MESSAGE_COMPARE_DEPTH)]
    expect(reuseShownMessages(shown, read)[0]).toBe(read[0])
    expect(sameMessageList(shown, reuseShownMessages(shown, read))).toBe(false)
  })

  it('compares data nested far beyond the stack without overflowing it', () => {
    // An unbounded comparison of these recursed 200 000 levels and threw a RangeError.
    const shown = [user('u1', 'First question'), deepAnswer(200_000)]
    const read = [user('u1', 'First question'), deepAnswer(200_000)]
    const next = reuseShownMessages(shown, read)
    expect(next[0]).toBe(shown[0])
    expect(next[1]).toBe(read[1])
  })
})

describe('the shell keeps the props of mounted conversations', () => {
  const source = (path: string) => readFileSync(new URL(`../../src/renderer/${path}`, import.meta.url), 'utf8')
  const desktop = source('DesktopApp.tsx')
  const mounted = desktop.slice(desktop.indexOf('{mountedConvs.map((c) => {'), desktop.indexOf('{!active && onboardingChecked'))
  /** The props of each `<ChatView` element the shell renders for a mounted conversation. */
  const chatViews = mounted.split('<ChatView').slice(1).map((element) => element.slice(0, element.indexOf('/>')))

  it('passes handlers that keep their identity across renders of the shell', () => {
    expect(chatViews).toHaveLength(2)
    for (const props of chatViews) {
      expect(props).toContain('onOpenPlan={chatOpenPlan(c.id)}')
      expect(props).toMatch(/onEditRoutineModel=\{\s*\w+ \? chatEditRoutineModel\(\w+\.id\) : undefined\s*\}/)
      expect(props).toMatch(/onRunRoutineAgain=\{\s*\w+ \? chatRunRoutineAgain\(\w+\) : undefined\s*\}/)
      // No arrow function is created per render for a mounted conversation.
      expect(props).not.toMatch(/=\{\s*\(?[\w\s,]*\)?\s*=>/)
    }
    expect(chatViews[0]).toContain('onExperienceChange={remoteChatExperienceChange(chatHostId)}')
    expect(chatViews[0]).toContain('onEvictionSafetyChange={remoteChatEvictionSafetyChange(chatHostId)}')
    expect(chatViews[0]).toContain('listedHostConversation(currentConversation)')
    expect(chatViews[1]).toContain('onExperienceChange={handleConversationExperienceChange}')
    expect(chatViews[1]).toContain('onEvictionSafetyChange={onChatEvictionSafetyChange}')
  })

  it('folds statuses without replacing the map for a repeat', () => {
    expect(source('lib/use-agent-statuses.ts')).toContain('setStatuses((prev) => withStatus(prev, agentId, status as AgentStatus))')
  })

  it('keeps as many handler keys as twice the mounted conversations', () => {
    expect(desktop).toContain('const mountedChats = mountedConvs.length')
    const start = desktop.indexOf('const chatOpenPlan = useKeyedCallbacks')
    const getters = desktop.slice(start, desktop.indexOf('\n  return (\n', start))
    expect(getters.match(/useKeyedCallbacks\(/g)).toHaveLength(5)
    expect(getters.match(/mountedChats\n?\s*\)/g)).toHaveLength(5)
  })

  it('gives message rows the actions of the committed render only', () => {
    const chatView = source('components/chat/ChatView.tsx')
    const assignments = chatView.split('rowActionsRef.current = ').length - 1
    expect(assignments).toBe(1)
    expect(chatView).toMatch(
      /useLayoutEffect\(\(\) => \{\n\s*rowActionsRef\.current = \{ submitEdit, sendUiMessage \}\n\s*\}, \[submitEdit, sendUiMessage\]\)/
    )
  })
})

describe('window-wide state keeps its identity when nothing changed', () => {
  it('keeps the status map for a repeated status', () => {
    const statuses = { a: 'working' as const }
    expect(withStatus(statuses, 'a', 'working')).toBe(statuses)
    expect(withStatus(statuses, 'a', 'ready')).toEqual({ a: 'ready' })
    expect(withStatus(statuses, 'b', 'working')).toEqual({ a: 'working', b: 'working' })
  })

  it('hands out one callback per key that runs the latest implementation', () => {
    let suffix = 'first'
    const calls: string[] = []
    const callbacks = createKeyedCallbacks<[string], void>(() => (key, value) => calls.push(`${key}:${value}:${suffix}`))
    const forA = callbacks('a')
    expect(callbacks('a')).toBe(forA)
    expect(callbacks('b')).not.toBe(forA)
    forA('x')
    suffix = 'second'
    forA('y')
    expect(calls).toEqual(['a:x:first', 'a:y:second'])
  })

  it('keeps only the keys asked for last, up to its capacity', () => {
    const callbacks = createKeyedCallbacks<[], string>(() => (key) => key)
    const extra = 36
    const handed = Array.from({ length: KEYED_CALLBACKS_CAPACITY + extra }, (_, index) => callbacks(`k${index}`))
    // The last ones asked for keep their identity (asking again touches no other key)...
    for (let index = extra; index < handed.length; index++) expect(callbacks(`k${index}`)).toBe(handed[index])
    // ...and the oldest were dropped: asking again hands out a new callback.
    expect(callbacks('k0')).not.toBe(handed[0])
  })

  it('keeps a key asked for on every render, and dropped callbacks keep working', () => {
    let suffix = 'first'
    const callbacks = createKeyedCallbacks<[], string>(
      () => (key) => `${key}:${suffix}`,
      () => 3
    )
    const frequent = callbacks('frequent')
    const dropped = callbacks('b')
    callbacks('c')
    // Each "render" asks for the frequent key again, then for a new one.
    for (const key of ['d', 'e', 'f', 'g']) {
      expect(callbacks('frequent')).toBe(frequent)
      callbacks(key)
    }
    expect(callbacks('frequent')).toBe(frequent)
    const again = callbacks('b')
    expect(again).not.toBe(dropped)
    suffix = 'second'
    // A child still holding the dropped callback calls the current implementation, as the new one does.
    expect(dropped()).toBe('b:second')
    expect(again()).toBe('b:second')
  })

  it('grows its capacity with the items a component lists', async () => {
    let getter: KeyedCallbacks<[], string> | null = null
    const keys = Array.from({ length: KEYED_CALLBACKS_CAPACITY * 2 }, (_, index) => `k${index}`)
    let handed: Array<() => string> = []
    function Probe({ tick }: { tick: number }) {
      getter = useKeyedCallbacks<[], string>((key) => `${key}:${tick}`, keys.length)
      handed = keys.map((key) => getter!(key))
      return null
    }
    await render(createElement(Probe, { tick: 1 }))
    const first = handed
    await render(createElement(Probe, { tick: 2 }))
    expect(handed.every((callback, index) => callback === first[index])).toBe(true)
    expect(first[0]!()).toBe('k0:2')
  })

  it('publishes an implementation only once React commits its render', async () => {
    let getter: KeyedCallbacks<[], string> | null = null
    let released = false
    let release: () => void = () => undefined
    const pending = new Promise<void>((resolve) => (release = resolve))
    function Probe({ version, hold }: { version: string; hold: boolean }) {
      getter = useKeyedCallbacks<[], string>((key) => `${version}:${key}`)
      if (hold && !released) throw pending
      return null
    }
    let update: (props: { version: string; hold: boolean }) => void = () => undefined
    function Harness() {
      const [props, setProps] = useState({ version: 'v1', hold: false })
      update = setProps
      return createElement(Suspense, { fallback: null }, createElement(Probe, props))
    }
    await render(createElement(Harness))
    const forA = getter!('a')
    expect(forA()).toBe('v1:a')

    // A transition whose render suspends is abandoned: what is shown, and its handlers, stay as they were.
    await act(async () => startTransition(() => update({ version: 'v2', hold: true })))
    expect(forA()).toBe('v1:a')

    await act(async () => {
      released = true
      release()
      await pending
    })
    expect(forA()).toBe('v2:a')
    expect(getter!('a')).toBe(forA)
  })
})
