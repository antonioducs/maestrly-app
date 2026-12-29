import {
  MobileBridgeError,
  type MobileArgs,
  type MobileChannelKey,
  type MobileConversation,
  type MobileEvent,
  type MobileResult,
} from '@maestrly/bot-fleet-protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { branchChoice, EMPTY_BRANCH_DRAFT, validBranchName } from '../src/chats/branch'
import { openBridgeSocket } from '../src/chats/bridge-source'
import { createChatsController } from '../src/chats/controller'
import {
  afterChatSendFailure,
  chatOutboxEntriesSchema,
  editChatOutboxEntry,
  moveChatOutboxEntry,
  nextChatsToSend,
  type ChatOutboxEntry,
} from '../src/chats/outbox'
import {
  botChatLabel,
  botChatState,
  chatSetupSummary,
  chatStatusLine,
  dayGroup,
  dispatchChatLabel,
  groupByDay,
  waitingChats,
  workspaceGroups,
  workspaceNodes,
  workspaceResultCount,
} from '../src/chats/selectors'
import type { ChatsHandlers, ChatsSource } from '../src/chats/source'
import { chatsReducer, initialChatsState } from '../src/chats/state'
import { createDemoChatsSource } from '../src/demo/demo-chats'
import { environmentRecord } from '../src/fleet/factories'
import { GatewayError } from '../src/gateway/client'
import { translator } from '../src/i18n/translate'
import { memoryStores, type PairedServer } from '../src/servers/registry'

const text = translator('en')
const NOW = Date.parse('2026-10-13T15:00:00.000Z')
const chat = (id: string, extra: Partial<MobileConversation> = {}): MobileConversation => ({
  id,
  name: id.toUpperCase(),
  workspaceId: null,
  workspaceName: null,
  branch: null,
  status: 'idle',
  lastActivityAt: new Date(NOW - 60_000).toISOString(),
  pinned: false,
  experience: 'standard',
  ...extra,
})
const entry = (id: string, conversationId: string, extra: Partial<ChatOutboxEntry> = {}): ChatOutboxEntry => ({
  id,
  serverId: 's1',
  conversationId,
  text: id,
  attachments: [],
  createdAt: `2026-10-13T12:00:0${id.slice(-1)}.000Z`,
  state: 'waiting',
  error: null,
  attempts: 0,
  ...extra,
})

describe('chat lists', () => {
  it('groups chats by day with pinned ones first', () => {
    const today = new Date(NOW - 60_000).toISOString()
    const yesterday = new Date(NOW - 26 * 3_600_000).toISOString()
    const old = new Date(NOW - 60 * 86_400_000).toISOString()
    expect([dayGroup(today, NOW), dayGroup(yesterday, NOW), dayGroup(old, NOW)]).toEqual([
      'today',
      'yesterday',
      'older',
    ])
    const groups = groupByDay(
      [
        chat('a', { lastActivityAt: old }),
        chat('b', { lastActivityAt: today }),
        chat('c', { pinned: true, lastActivityAt: old }),
      ],
      NOW
    )
    expect(groups.map((group) => [group.group, group.chats.map((item) => item.id)])).toEqual([
      ['pinned', ['c']],
      ['today', ['b']],
      ['older', ['a']],
    ])
  })

  it('orders workspaces by their latest chat and searches workspaces and chats', () => {
    const lists = {
      chats: [],
      workspaces: [
        {
          id: 'w1',
          name: 'docs',
          defaultBranch: 'main',
          conversations: [chat('d1', { name: 'Guide', lastActivityAt: '2026-10-01T00:00:00.000Z' })],
        },
        {
          id: 'w2',
          name: 'maestrly',
          defaultBranch: 'main',
          conversations: [
            chat('m1', { name: 'Push sender' }),
            chat('m2', { name: 'Flaky test', lastActivityAt: '2026-10-02T00:00:00.000Z' }),
          ],
        },
        { id: 'w3', name: 'empty', defaultBranch: null, conversations: [] },
      ],
    }
    expect(workspaceGroups(lists, '').map((group) => [group.workspace.id, group.chats.map((item) => item.id)])).toEqual(
      [
        ['w2', ['m1', 'm2']],
        ['w1', ['d1']],
        ['w3', []],
      ]
    )
    const search = workspaceGroups(lists, 'PUSH')
    expect(search.map((group) => [group.workspace.id, group.chats.map((item) => item.id)])).toEqual([['w2', ['m1']]])
    expect(workspaceResultCount(workspaceGroups(lists, 'empty'))).toBe(1)
    expect(
      waitingChats({ ...lists, chats: [chat('q', { status: 'asking' }), chat('r', { status: 'ready' })] }).map(
        (item) => item.id
      )
    ).toEqual(['q'])
  })

  it('says what a chat does, or where it is when idle', () => {
    const inWorkspace = chat('w', { workspaceName: 'maestrly', branch: 'chat/push' })
    expect(chatStatusLine(inWorkspace, null, 'home', text).text).toBe('maestrly · chat/push')
    expect(chatStatusLine(chat('s'), null, 'home', text).text).toBe('Chat · home')
    expect(chatStatusLine(chat('s', { status: 'waiting' }), null, 'home', text)).toEqual({
      text: 'Needs your approval',
      tone: 'cue',
    })
    expect(
      chatStatusLine(
        chat('s'),
        { streaming: false, compacting: false, plan: { version: 1, title: 'x', text: 'y' }, context: null },
        'home',
        text
      ).tone
    ).toBe('cue')
    const option = {
      id: 'c::o',
      providerId: 'c',
      providerLabel: 'Claude',
      modelId: 'o',
      modelLabel: 'Opus 5.5',
      efforts: ['high'],
      fastMode: true,
    }
    const setup = {
      selection: { providerId: 'c', modelId: 'o' },
      reasoning: 'high',
      fastMode: false,
      mode: 'agent' as const,
      permMode: 'ask' as const,
      experience: 'standard' as const,
      ultra: 'maestrly' as const,
      tools: { app: true, imageGen: true, subagents: true },
      contextLimit: null,
      mcp: [],
      skills: [],
    }
    expect(chatSetupSummary(setup, option, null, text.t)).toBe('Opus 5.5 · High')
    expect(chatSetupSummary({ ...setup, reasoning: 'maestrly-ultra' }, option, null, text.t)).toBe('Opus 5.5 · Ultra')
    expect(chatSetupSummary({ ...setup, selection: null, reasoning: 'off' }, null, option, text.t)).toBe(
      'Default · Opus 5.5'
    )
    // A permission mode other than asking shows, so full access is never out of sight; Maestro has none.
    expect(chatSetupSummary({ ...setup, permMode: 'full' }, option, null, text.t)).toBe('Opus 5.5 · High · Full access')
    expect(chatSetupSummary({ ...setup, permMode: 'auto', reasoning: 'off' }, option, null, text.t)).toBe(
      'Opus 5.5 · Approve for me'
    )
    expect(chatSetupSummary({ ...setup, permMode: 'full', experience: 'maestro' }, option, null, text.t)).toBe(
      'Opus 5.5 · High'
    )
  })

  it('says how a bot holds the chat it started', () => {
    const bot = (state: 'active' | 'paused' | 'revoked', shared = false) =>
      chat('b', { bot: { name: 'Scout', state, shared } })
    expect([bot('active'), bot('active', true), bot('paused'), bot('revoked'), chat('c')].map(botChatState)).toEqual([
      'held',
      'shared',
      'paused',
      'revoked',
      null,
    ])
    expect(botChatLabel(bot('active'), text.t)).toBe('Managed by Scout')
    expect(botChatLabel(bot('paused'), text.t)).toBe('Created by Scout · Paused')
    expect(botChatLabel(chat('c'), text.t)).toBeNull()
  })
})

describe('workspace chats', () => {
  const shape = (nodes: ReturnType<typeof workspaceNodes>) =>
    nodes.map((node) =>
      node.kind === 'chat'
        ? node.chat.id
        : node.kind === 'branch'
          ? [node.branch, node.chats.map((c) => c.id)]
          : [`from:${node.rootId}`, node.rootName, node.chats.map((c) => c.id)]
    )

  it('puts chats that share a branch in a folder where its latest chat is, as the desktop does', () => {
    const nodes = workspaceNodes([
      chat('a', { branch: 'feat/x' }),
      chat('b', { branch: 'main' }),
      chat('c', { branch: 'feat/x' }),
      chat('d', { branch: null }),
      chat('e', { branch: 'feat/x' }),
    ])
    expect(shape(nodes)).toEqual([['feat/x', ['a', 'c', 'e']], 'b', 'd'])
  })

  const from = (sourceId: string, rootId = sourceId) => ({
    dispatchOrigin: {
      sourceConversationId: sourceId,
      sourceName: `${sourceId} then`,
      rootConversationId: rootId,
      rootName: `${rootId} then`,
    },
  })

  it('puts the chats agents started in a folder of the first chat of their chain, before sharing a branch', () => {
    const nodes = workspaceNodes([
      chat('b', { branch: 'feat/x', ...from('a') }),
      chat('c', { branch: 'main' }),
      chat('a', { branch: 'feat/x' }),
      chat('d', { branch: 'feat/x', ...from('b', 'a') }),
      chat('e', { branch: 'feat/x' }),
    ])
    // The root leads its folder, and the folder takes the place of its latest chat; e is alone on feat/x now.
    expect(shape(nodes)).toEqual([['from:a', 'A', ['a', 'b', 'd']], 'c', 'e'])
  })

  it('names a folder after its origin when that chat is elsewhere', () => {
    const nodes = workspaceNodes([chat('b', from('x')), chat('c'), chat('d', from('x'))])
    expect(shape(nodes)).toEqual([['from:x', 'x then', ['b', 'd']], 'c'])
  })

  it('marks a chat an agent started with the chat it came from, and a bot chat with its bot only', () => {
    expect(dispatchChatLabel(chat('b', from('a')), text.t)).toBe('Created by a then')
    expect(
      dispatchChatLabel(chat('b', { ...from('a'), bot: { name: 'Scout', state: 'active', shared: false } }), text.t)
    ).toBeNull()
    expect(dispatchChatLabel(chat('c'), text.t)).toBeNull()
  })

  it('shows in the demo the chats an agent started from another', async () => {
    const source = createDemoChatsSource({ stepMs: 1 })
    let ready = false
    const connection = source.connect({ onEvent: () => {}, onState: () => {}, onReady: () => (ready = true) })
    await vi.waitFor(() => expect(ready).toBe(true))
    const lists = await connection.invoke('lists', {})
    const dispatched = lists.workspaces.flatMap((workspace) => workspace.conversations).filter((c) => c.dispatchOrigin)
    expect(dispatched.length).toBeGreaterThan(0)
    expect(dispatched[0].dispatchOrigin?.rootConversationId).toBe('c-mvp')
  })
})

describe('new chat branch', () => {
  it('accepts the branch names git accepts', () => {
    for (const name of ['main', 'feat/login', 'release-1.2', 'chat/x_y']) expect(validBranchName(name)).toBe(true)
    for (const name of ['a b', 'a..b', '-a', 'a/', '/a', 'a.lock', 'a/.b', 'a~1', 'a:b', 'a@{1}', 'a.'])
      expect(validBranchName(name)).toBe(false)
  })

  it('asks for a new branch, an existing one, or lets the host choose', () => {
    expect(branchChoice(EMPTY_BRANCH_DRAFT)).toBeUndefined()
    expect(branchChoice({ ...EMPTY_BRANCH_DRAFT, name: ' feat/x ', base: 'release' })).toEqual({
      kind: 'new',
      name: 'feat/x',
      base: 'release',
    })
    expect(branchChoice({ ...EMPTY_BRANCH_DRAFT, base: 'release' })).toEqual({ kind: 'new', base: 'release' })
    expect(branchChoice({ ...EMPTY_BRANCH_DRAFT, name: 'bad name' })).toBeNull()
    expect(branchChoice({ ...EMPTY_BRANCH_DRAFT, mode: 'existing' })).toBeNull()
    expect(branchChoice({ ...EMPTY_BRANCH_DRAFT, mode: 'existing', existing: 'main' })).toEqual({
      kind: 'existing',
      name: 'main',
    })
  })
})

describe('chat outbox', () => {
  it('sends one message per chat, oldest first, never to a busy chat or past a failed one', () => {
    const entries = [
      entry('e1', 'a'),
      entry('e2', 'a'),
      entry('e3', 'b'),
      entry('e4', 'c', { state: 'failed', error: 'generic' }),
      entry('e5', 'c'),
    ]
    expect(nextChatsToSend(entries, 's1', () => false).map((item) => item.id)).toEqual(['e1', 'e3'])
    expect(nextChatsToSend(entries, 's1', (id) => id === 'a').map((item) => item.id)).toEqual(['e3'])
    expect(nextChatsToSend(entries, 'other', () => false)).toEqual([])
  })

  it('keeps a message waiting when the chat is busy or the connection dropped, and says why it failed otherwise', () => {
    const waiting = entry('e1', 'a', { state: 'sending' })
    expect(afterChatSendFailure(waiting, new MobileBridgeError('busy', 'busy'))).toMatchObject({ state: 'waiting' })
    expect(afterChatSendFailure(waiting, new MobileBridgeError('DISCONNECTED', 'x', true))).toMatchObject({
      state: 'waiting',
    })
    expect(afterChatSendFailure(waiting, new MobileBridgeError('invalid-attachment', 'x'))).toMatchObject({
      state: 'failed',
      error: 'invalid',
    })
    expect(afterChatSendFailure(waiting, new MobileBridgeError('not-found', 'x'))).toMatchObject({ error: 'chatGone' })
    expect(afterChatSendFailure(waiting, new MobileBridgeError('no-provider', 'x'))).toMatchObject({ error: 'noModel' })
    expect(afterChatSendFailure(waiting, new MobileBridgeError('blocked-by-hook', 'no secrets'))).toMatchObject({
      state: 'failed',
      error: 'blockedByHook',
    })
    expect(afterChatSendFailure(waiting, new MobileBridgeError('bot-locked', 'x'))).toMatchObject({
      state: 'failed',
      error: 'botLocked',
    })
    expect(afterChatSendFailure(waiting, new Error('x'))).toMatchObject({ error: 'generic' })
  })

  it('keeps every message that failed across launches, whatever the reason', () => {
    for (const error of ['blockedByHook', 'botLocked'] as const)
      expect(chatOutboxEntriesSchema.safeParse([entry('e1', 'a', { state: 'failed', error })]).success).toBe(true)
  })

  it('edits and reorders waiting entries while preserving delivery order', () => {
    const entries = [entry('e1', 'a'), entry('e2', 'b'), entry('e3', 'a'), entry('e4', 'a')]
    const edited = editChatOutboxEntry(entries, 'e3', 'Updated third')
    expect(edited.find((item) => item.id === 'e3')?.text).toBe('Updated third')
    expect(editChatOutboxEntry(edited, 'e3', '   ').find((item) => item.id === 'e3')?.text).toBe('Updated third')

    const moved = moveChatOutboxEntry(edited, 'e3', 'up')
    expect(moved.filter((item) => item.conversationId === 'a').map((item) => item.id)).toEqual(['e3', 'e1', 'e4'])
    expect(nextChatsToSend(moved, 's1', () => false).map((item) => item.id)).toEqual(['e3', 'e2'])

    const movedDown = moveChatOutboxEntry(moved, 'e3', 'down')
    expect(movedDown.filter((item) => item.conversationId === 'a').map((item) => item.id)).toEqual(['e1', 'e3', 'e4'])
    expect(nextChatsToSend(movedDown, 's1', () => false).map((item) => item.id)).toEqual(['e1', 'e2'])
  })
})

describe('chat state', () => {
  it('merges streamed items in order and follows statuses', () => {
    let state = chatsReducer(initialChatsState, { type: 'hosted', hosted: true })
    state = chatsReducer(state, { type: 'lists', lists: { chats: [chat('c1')], workspaces: [] } })
    state = chatsReducer(state, {
      type: 'view-open',
      conversationId: 'c1',
      result: {
        conversation: chat('c1'),
        sourceConversationId: null,
        page: {
          items: [{ kind: 'assistant', id: 'm:1', at: '2026-10-13T12:00:00.000Z', text: 'a', streaming: false }],
          before: null,
        },
        runtime: { streaming: false, compacting: false, plan: null, context: null },
      },
    })
    state = chatsReducer(state, {
      type: 'items',
      conversationId: 'c1',
      items: [
        { kind: 'assistant', id: 'm:10', at: '2026-10-13T12:00:00.000Z', text: 'b', streaming: true },
        { kind: 'assistant', id: 'm:2', at: '2026-10-13T12:00:00.000Z', text: 'c', streaming: false },
      ],
    })
    expect(state.views.c1.items.map((item) => item.id)).toEqual(['m:1', 'm:2', 'm:10'])
    state = chatsReducer(state, { type: 'status', conversationId: 'c1', status: 'working' })
    expect(state.lists?.chats[0].status).toBe('working')
    expect(state.views.c1.conversation?.status).toBe('working')
    // Items of a chat the phone has not opened are not kept.
    expect(chatsReducer(state, { type: 'items', conversationId: 'other', items: [] }).views.other).toBeUndefined()
    // A server that no longer hosts chats keeps only the messages still to send.
    const outbox = [entry('e1', 'c1')]
    expect(chatsReducer({ ...state, outbox }, { type: 'hosted', hosted: false })).toEqual({
      ...initialChatsState,
      outbox,
    })
  })

  it('follows what the lists say of an open chat, such as a bot chat released elsewhere, but not its status', () => {
    const held = chat('c1', { bot: { name: 'Scout', state: 'active', shared: false } })
    let state = chatsReducer(initialChatsState, { type: 'lists', lists: { chats: [held], workspaces: [] } })
    state = chatsReducer(state, {
      type: 'view-open',
      conversationId: 'c1',
      result: {
        conversation: held,
        sourceConversationId: null,
        page: { items: [], before: null },
        runtime: { streaming: false, compacting: false, plan: null, context: null },
      },
    })
    // A turn started after the host read the lists it answers: their status is older than the chat's own.
    state = chatsReducer(state, { type: 'status', conversationId: 'c1', status: 'working' })
    const shared = chat('c1', { name: 'Login fix', bot: { name: 'Scout', state: 'active', shared: true } })
    state = chatsReducer(state, { type: 'lists', lists: { chats: [shared], workspaces: [] } })
    expect(state.views.c1.conversation).toMatchObject({
      name: 'Login fix',
      status: 'working',
      bot: { shared: true },
    })
  })
})

class FakeHost implements ChatsSource {
  readonly serverId = 's1'
  readonly environmentId = 'w'
  handlers: ChatsHandlers | null = null
  calls: Array<[MobileChannelKey, unknown]> = []
  closed = 0
  answers: Partial<{ [K in MobileChannelKey]: (args: MobileArgs<K>) => unknown }> = {}
  connect(handlers: ChatsHandlers) {
    this.handlers = handlers
    return {
      invoke: async <K extends MobileChannelKey>(key: K, args: MobileArgs<K>) => {
        this.calls.push([key, args])
        const answer = this.answers[key] as ((value: MobileArgs<K>) => unknown) | undefined
        return (answer ? await answer(args) : null) as MobileResult<K>
      },
      reconnectNow: () => {},
      close: () => {
        this.closed++
        handlers.onState('closed')
      },
    }
  }
  readAttachment = async () => 'aGk='
  ready() {
    this.handlers?.onState('open')
    this.handlers?.onReady()
  }
  emit(event: MobileEvent) {
    this.handlers?.onEvent(event)
  }
  keys = () => this.calls.map(([key]) => key)
}

const opened = (id: string, streaming = false): MobileResult<'open'> => ({
  conversation: chat(id),
  sourceConversationId: null,
  page: { items: [], before: null },
  runtime: { streaming, compacting: false, plan: null, context: null },
})

describe('chats controller', () => {
  afterEach(() => vi.useRealTimers())

  it('reads subscription usage, forcing a new read only when asked, and names a host that predates it', async () => {
    const host = new FakeHost()
    host.answers.lists = () => ({ chats: [], workspaces: [] })
    host.answers.subscriptionUsage = () => ({ entries: [] })
    const controller = createChatsController(host, memoryStores().kv, { uuid: () => 'u1' })
    await controller.start()
    controller.setHosted(true)
    host.ready()
    await expect(controller.subscriptionUsage()).resolves.toEqual({ entries: [] })
    await controller.subscriptionUsage(true)
    expect(host.calls.filter(([key]) => key === 'subscriptionUsage').map(([, args]) => args)).toEqual([
      {},
      { force: true },
    ])
    host.answers.subscriptionUsage = () => {
      throw new MobileBridgeError('unknown-channel', 'Unknown channel')
    }
    await expect(controller.subscriptionUsage()).rejects.toMatchObject({ code: 'unknown-channel' })
    controller.stop()
  })

  it('connects only while the server hosts chats, then reads the lists and the open chat', async () => {
    const host = new FakeHost()
    host.answers.lists = () => ({ chats: [chat('c1')], workspaces: [] })
    host.answers.open = (args) => opened(args.conversationId)
    const controller = createChatsController(host, memoryStores().kv, { uuid: () => 'u1' })
    await controller.start()
    expect(host.handlers).toBeNull()
    controller.setHosted(true)
    controller.openConversation('c1')
    host.ready()
    await vi.waitFor(() => expect(controller.store.getState().views.c1?.loaded).toBe(true))
    expect(controller.store.getState().lists?.chats).toHaveLength(1)
    expect(host.keys()).toEqual(expect.arrayContaining(['lists', 'open']))
    controller.setHosted(false)
    expect(host.closed).toBe(1)
    expect(controller.store.getState().lists).toBeNull()
  })

  it('queues messages while a chat works and sends them, once per turn, when each turn ends', async () => {
    const host = new FakeHost()
    const kv = memoryStores().kv
    host.answers.lists = () => ({ chats: [chat('c1')], workspaces: [] })
    host.answers.open = (args) => opened(args.conversationId, true)
    host.answers.send = () => ({ status: 'started' })
    let id = 0
    const controller = createChatsController(host, kv, {
      uuid: () => `550e8400-e29b-41d4-a716-44665544000${id++}`,
      retryMs: 60_000,
    })
    await controller.start()
    controller.setHosted(true)
    controller.openConversation('c1')
    host.ready()
    await vi.waitFor(() => expect(controller.store.getState().views.c1?.runtime.streaming).toBe(true))
    await controller.send('c1', 'first', [])
    await controller.send('c1', 'second', [])
    expect(host.keys()).not.toContain('send')
    expect(JSON.parse((await kv.get('chat-outbox.s1.w')) ?? '[]')).toHaveLength(2)

    host.emit({
      key: 'runtime',
      payload: { conversationId: 'c1', runtime: { streaming: false, compacting: false, plan: null, context: null } },
    })
    await vi.waitFor(() => expect(host.calls.filter(([key]) => key === 'send')).toHaveLength(1))
    // The second queued message waits until the turn started by the first finishes.
    expect(controller.store.getState().outbox.map((item) => item.text)).toEqual(['second'])

    host.emit({
      key: 'runtime',
      payload: { conversationId: 'c1', runtime: { streaming: false, compacting: false, plan: null, context: null } },
    })
    await vi.waitFor(() => expect(host.calls.filter(([key]) => key === 'send')).toHaveLength(2))
    expect(host.calls.filter(([key]) => key === 'send').map(([, args]) => (args as { text: string }).text)).toEqual([
      'first',
      'second',
    ])
    expect(controller.store.getState().outbox).toEqual([])
    controller.stop()
  })

  it('clears waiting local outbox entries when stopping a turn while keeping failed ones', async () => {
    const host = new FakeHost()
    host.answers.lists = () => ({ chats: [chat('c1'), chat('c2')], workspaces: [] })
    host.answers.open = (args) => opened(args.conversationId, true)
    host.answers.send = () => {
      throw new MobileBridgeError('busy', 'busy')
    }
    host.answers.stop = () => null
    const { kv } = memoryStores()
    await kv.set(
      'chat-outbox.s1.w',
      JSON.stringify([
        entry('e2', 'c1', { state: 'failed', error: 'noModel', text: 'keep failed' }),
        entry('e3', 'c2', { state: 'waiting', text: 'other chat' }),
      ])
    )
    const controller = createChatsController(host, kv, {
      uuid: () => '550e8400-e29b-41d4-a716-446655440099',
      retryMs: 60_000,
    })
    await controller.start()
    controller.setHosted(true)
    controller.openConversation('c1')
    host.ready()
    await vi.waitFor(() => expect(controller.store.getState().views.c1?.runtime.streaming).toBe(true))
    await controller.send('c1', 'drop me', [])
    expect(controller.store.getState().outbox.map((item) => item.text)).toEqual(['keep failed', 'other chat', 'drop me'])
    await controller.stopTurn('c1')
    expect(controller.store.getState().outbox.map((item) => item.id)).toEqual(['e2', 'e3'])
    expect(host.keys()).toContain('stop')
    controller.stop()
  })

  it('uses the host queue when supported, and falls back to the local outbox on older hosts', async () => {
    const host = new FakeHost()
    host.answers.lists = () => ({ chats: [chat('c1')], workspaces: [] })
    host.answers.open = (args) => ({
      ...opened(args.conversationId, true),
      runtime: { streaming: true, compacting: false, plan: null, context: null, queue: [] },
    })
    host.answers.queueAdd = (args) => {
      host.emit({
        key: 'runtime',
        payload: {
          conversationId: args.conversationId,
          runtime: {
            streaming: true,
            compacting: false,
            plan: null,
            context: null,
            queue: [{ id: args.clientId, text: args.text, attachments: [], createdAt: '2026-10-13T12:00:01.000Z' }],
          },
        },
      })
      return { id: args.clientId, status: 'queued' }
    }
    host.answers.queueEdit = () => null
    host.answers.queueMove = () => null
    host.answers.queueRemove = () => null
    const id1 = '550e8400-e29b-41d4-a716-446655440021'
    const id2 = '550e8400-e29b-41d4-a716-446655440022'
    const ids = [id1, id2]
    const controller = createChatsController(host, memoryStores().kv, {
      uuid: () => ids.shift()!,
      retryMs: 60_000,
    })
    await controller.start()
    controller.setHosted(true)
    controller.openConversation('c1')
    host.ready()
    await vi.waitFor(() => expect(controller.store.getState().views.c1?.runtime.queue).toEqual([]))

    await controller.send('c1', 'Queued on host', [])
    await vi.waitFor(() => expect(controller.store.getState().views.c1?.runtime.queue?.map((q) => q.text)).toEqual(['Queued on host']))
    expect(controller.store.getState().outbox).toEqual([])

    await controller.editQueued('c1', id1, 'Edited on host')
    await controller.moveQueued('c1', id1, 'up')
    await controller.removeQueued('c1', id1)
    expect(host.calls.filter(([key]) => key.startsWith('queue'))).toEqual([
      ['queueAdd', { conversationId: 'c1', text: 'Queued on host', attachments: [], clientId: id1 }],
      ['queueEdit', { conversationId: 'c1', itemId: id1, text: 'Edited on host' }],
      ['queueMove', { conversationId: 'c1', itemId: id1, direction: 'up' }],
      ['queueRemove', { conversationId: 'c1', itemId: id1 }],
    ])

    // If a host lacks queueAdd, the phone falls back to the local outbox without failing the message.
    host.answers.queueAdd = () => {
      throw new MobileBridgeError('unknown-channel', 'Unknown channel')
    }
    host.answers.send = () => ({ status: 'started' })
    await controller.send('c1', 'Legacy fallback', [])
    await vi.waitFor(() => expect(controller.store.getState().outbox).toMatchObject([{ id: id2, state: 'waiting' }]))
    host.emit({
      key: 'runtime',
      payload: { conversationId: 'c1', runtime: { streaming: false, compacting: false, plan: null, context: null } },
    })
    await vi.waitFor(() => expect(controller.store.getState().outbox).toEqual([]))
    expect(host.calls.filter(([key]) => key === 'send').map(([, args]) => (args as { text: string }).text)).toEqual([
      'Legacy fallback',
    ])
    controller.stop()
  })

  it('keeps a message the host refused for a reason and says why', async () => {
    const host = new FakeHost()
    host.answers.lists = () => ({ chats: [], workspaces: [] })
    host.answers.send = () => {
      throw new MobileBridgeError('no-provider', 'no-provider')
    }
    const controller = createChatsController(host, memoryStores().kv, {
      uuid: () => '550e8400-e29b-41d4-a716-446655440000',
    })
    await controller.start()
    controller.setHosted(true)
    host.ready()
    await controller.send('c1', 'hi', [])
    await vi.waitFor(() =>
      expect(controller.store.getState().outbox[0]).toMatchObject({ state: 'failed', error: 'noModel' })
    )
  })

  it('follows statuses, reloads a reset chat and reads the lists for a chat it never saw', async () => {
    vi.useFakeTimers()
    const host = new FakeHost()
    host.answers.lists = () => ({ chats: [chat('c1')], workspaces: [] })
    host.answers.open = (args) => opened(args.conversationId)
    const controller = createChatsController(host, memoryStores().kv, { uuid: () => 'u', listsMs: 10 })
    await controller.start()
    controller.setHosted(true)
    controller.openConversation('c1')
    host.ready()
    await vi.advanceTimersByTimeAsync(0)
    const before = host.keys().length
    host.emit({ key: 'status', payload: { conversationId: 'new', status: 'working' } })
    host.emit({ key: 'reset', payload: { conversationId: 'c1' } })
    await vi.advanceTimersByTimeAsync(20)
    expect(host.keys().slice(before)).toEqual(expect.arrayContaining(['open', 'lists']))
    controller.stop()
  })

  it('releases a bot chat and pauses its bot, and shows it at once', async () => {
    const host = new FakeHost()
    const held = chat('c1', { bot: { name: 'Scout', state: 'active', shared: false } })
    host.answers.lists = () => ({ chats: [held], workspaces: [] })
    host.answers.botManualChat = (args) => ({ ...held, bot: { name: 'Scout', state: 'active', shared: args.enabled } })
    host.answers.botManagement = (args) => ({ ...held, bot: { name: 'Scout', state: args.state, shared: false } })
    const controller = createChatsController(host, memoryStores().kv, { uuid: () => 'u' })
    await controller.start()
    controller.setHosted(true)
    host.ready()
    await vi.waitFor(() => expect(controller.store.getState().lists?.chats).toHaveLength(1))
    await controller.setBotManualChat('c1', true)
    expect(controller.store.getState().lists?.chats[0].bot?.shared).toBe(true)
    await controller.setBotManagement('c1', 'paused')
    expect(controller.store.getState().lists?.chats[0].bot?.state).toBe('paused')
    expect(host.calls.filter(([key]) => key.startsWith('bot'))).toEqual([
      ['botManualChat', { conversationId: 'c1', enabled: true }],
      ['botManagement', { conversationId: 'c1', state: 'paused' }],
    ])
    controller.stop()
  })
})

describe('bridge socket', () => {
  const server: PairedServer = {
    id: 's1',
    origin: 'https://bots.example.dev',
    name: 'bots',
    deviceName: 'iPhone',
    features: [],
    pairedAt: '2026-10-13T12:00:00.000Z',
  }
  const workspaces = (extra: Partial<ReturnType<typeof environmentRecord>> = {}) =>
    environmentRecord({ id: 'w', name: 'Workspaces', kind: 'workspaces', capabilities: ['mobile-api'], ...extra })

  it('asks for a ticket naming its origin, then opens the socket with it', async () => {
    const call = vi.fn(async (key: string) =>
      key === 'environmentsList'
        ? { environments: [environmentRecord({ id: 'b', name: 'bots' }), workspaces()] }
        : { ticket: 't1', path: '/v1/bridge?ticket=t1', expiresAt: '2026-10-13T12:00:30.000Z' }
    )
    const create = vi.fn(() => ({}) as never)
    await openBridgeSocket(server, { call } as never, () => ['phones'], 'w', create)
    expect(call).toHaveBeenLastCalledWith('environmentBridgeTicket', {
      params: { eid: 'w' },
      body: { origin: 'https://bots.example.dev' },
    })
    expect(create).toHaveBeenCalledWith('wss://bots.example.dev/v1/bridge?ticket=t1', 'https://bots.example.dev')
  })

  it('opens the environment the phone chose, of a server with several', async () => {
    const tickets: string[] = []
    const call = vi.fn(async (key: string, options?: { params?: { eid?: string } }) => {
      if (key !== 'environmentsList') {
        tickets.push(options?.params?.eid ?? '')
        return { ticket: 't1', path: '/v1/bridge?ticket=t1', expiresAt: '2026-10-13T12:00:30.000Z' }
      }
      return { environments: [workspaces({ id: 'personal' }), workspaces({ id: 'company' })] }
    })
    await openBridgeSocket(
      server,
      { call } as never,
      () => ['phones'],
      'company',
      vi.fn(() => ({}) as never)
    )
    expect(tickets).toEqual(['company'])
  })

  it('says when it cannot work now: an old server or host, a stopped or removed host, or a removed phone', async () => {
    const list = (environments: unknown[]) => ({ call: async () => ({ environments }) }) as never
    const code = (promise: Promise<unknown>) => promise.catch((error: MobileBridgeError) => error.code)
    expect(await code(openBridgeSocket(server, list([workspaces()]), () => [], 'w', vi.fn()))).toBe('UNSUPPORTED')
    expect(await code(openBridgeSocket(server, list([]), () => ['phones'], 'w', vi.fn()))).toBe('UNAVAILABLE')
    // The chosen host is stopped, even though another one runs: the phone does not switch on its own.
    expect(
      await code(
        openBridgeSocket(
          server,
          list([workspaces({ lifecycle: 'stopped' }), workspaces({ id: 'other' })]),
          () => ['phones'],
          'w',
          vi.fn()
        )
      )
    ).toBe('UNAVAILABLE')
    expect(
      await code(openBridgeSocket(server, list([workspaces({ capabilities: [] })]), () => ['phones'], 'w', vi.fn()))
    ).toBe('UNSUPPORTED')
    const removed = {
      call: async () => Promise.reject(new GatewayError('UNAUTHORIZED', 401, 'Device token required')),
    } as never
    expect(await code(openBridgeSocket(server, removed, () => ['phones'], 'w', vi.fn()))).toBe('UNAUTHORIZED')
  })
})

describe('demo chats', () => {
  it('lists the prototype’s chats and streams a reply to a message', async () => {
    const source = createDemoChatsSource({ stepMs: 1 })
    const events: MobileEvent[] = []
    let ready = false
    const connection = source.connect({
      onEvent: (event) => events.push(event),
      onState: () => {},
      onReady: () => (ready = true),
    })
    await vi.waitFor(() => expect(ready).toBe(true))
    const lists = await connection.invoke('lists', {})
    expect(lists.chats.map((item) => item.id)).toContain('c-relay')
    expect(lists.workspaces.map((item) => item.name)).toEqual(['maestrly', 'landing-site', 'docs-site'])
    const created = await connection.invoke('create', { workspaceId: null })
    expect(
      await connection.invoke('send', {
        conversationId: created.id,
        text: 'How does push work?',
        attachments: [],
        clientId: '550e8400-e29b-41d4-a716-446655440000',
      })
    ).toEqual({
      status: 'started',
    })
    await vi.waitFor(() =>
      expect(
        events.some(
          (event) =>
            event.key === 'items' &&
            event.payload.items.some(
              (item) => item.kind === 'assistant' && !item.streaming && item.text.includes('APNs')
            )
        )
      ).toBe(true)
    )
    expect((await connection.invoke('lists', {})).chats.find((item) => item.id === created.id)?.name).toBe(
      'How does push work?'
    )
    connection.close()
  })

  it('reports the usage of two Claude accounts, ChatGPT and Google AI', async () => {
    const source = createDemoChatsSource({ stepMs: 1 })
    let ready = false
    const connection = source.connect({ onEvent: () => {}, onState: () => {}, onReady: () => (ready = true) })
    await vi.waitFor(() => expect(ready).toBe(true))
    const { entries } = await connection.invoke('subscriptionUsage', { force: true })
    expect(entries.map((item) => [item.providerKind, item.accountLabel ?? null, item.state])).toEqual([
      ['codex', null, 'ready'],
      ['claude', 'Personal', 'ready'],
      ['claude', 'Work', 'ready'],
      ['google', null, 'ready'],
    ])
    expect(entries.every((item) => item.windows.length > 0)).toBe(true)
    await expect(connection.invoke('subscriptionUsage', { force: true, x: 1 } as never)).rejects.toThrow()
    connection.close()
  })

  it('edits the last message once the turn ends, and reloads the chat from it', async () => {
    const source = createDemoChatsSource({ stepMs: 1 })
    const events: MobileEvent[] = []
    const connection = source.connect({ onEvent: (event) => events.push(event), onState: () => {}, onReady: () => {} })
    const created = await connection.invoke('create', { workspaceId: null })
    const send = (body: string, clientId: string) =>
      connection.invoke('send', { conversationId: created.id, text: body, attachments: [], clientId })
    await send('First', '550e8400-e29b-41d4-a716-446655440010')
    await vi.waitFor(async () =>
      expect((await connection.invoke('open', { conversationId: created.id })).runtime.streaming).toBe(false)
    )
    const opened = await connection.invoke('open', { conversationId: created.id })
    const first = opened.page.items.find((item) => item.kind === 'user')
    await send('Second', '550e8400-e29b-41d4-a716-446655440011')
    await expect(
      connection.invoke('edit', { conversationId: created.id, itemId: first?.id ?? '', text: 'x' })
    ).rejects.toMatchObject({ code: 'busy' })
    await vi.waitFor(async () =>
      expect((await connection.invoke('open', { conversationId: created.id })).runtime.streaming).toBe(false)
    )
    await expect(
      connection.invoke('edit', { conversationId: created.id, itemId: first?.id ?? '', text: 'x' })
    ).rejects.toMatchObject({ code: 'not-editable' })
    const page = (await connection.invoke('open', { conversationId: created.id })).page.items
    const last = page.filter((item) => item.kind === 'user').at(-1)
    events.length = 0
    expect(
      await connection.invoke('edit', { conversationId: created.id, itemId: last?.id ?? '', text: 'Second, edited' })
    ).toBeNull()
    expect(events.some((event) => event.key === 'reset')).toBe(true)
    const after = (await connection.invoke('open', { conversationId: created.id })).page.items
    expect(after.filter((item) => item.kind === 'user').map((item) => item.kind === 'user' && item.text)).toEqual([
      'First',
      'Second, edited',
    ])
    connection.close()
  })

  it('plans in Plan mode and builds once approved, asking before it pushes', async () => {
    const source = createDemoChatsSource({ stepMs: 1 })
    const events: MobileEvent[] = []
    const connection = source.connect({ onEvent: (event) => events.push(event), onState: () => {}, onReady: () => {} })
    await connection.invoke('setSetup', { conversationId: 'c-flaky', patch: { mode: 'plan' } })
    await connection.invoke('send', {
      conversationId: 'c-flaky',
      text: 'Add the push sender',
      attachments: [],
      clientId: '550e8400-e29b-41d4-a716-446655440001',
    })
    await vi.waitFor(async () =>
      expect((await connection.invoke('open', { conversationId: 'c-flaky' })).runtime.plan?.title).toBe(
        'Push sender for the gateway'
      )
    )
    expect(await connection.invoke('plan', { conversationId: 'c-flaky', action: 'approve' })).toEqual({ ok: true })
    await vi.waitFor(
      async () => {
        const items = (await connection.invoke('open', { conversationId: 'c-flaky' })).page.items
        expect(items.some((item) => item.kind === 'permission' && item.state === 'pending')).toBe(true)
      },
      { timeout: 5000 }
    )
    const permission = (await connection.invoke('open', { conversationId: 'c-flaky' })).page.items.find(
      (item) => item.kind === 'permission'
    )
    if (permission?.kind !== 'permission') throw new Error('no permission')
    await connection.invoke('permission', { conversationId: 'c-flaky', requestId: permission.requestId, reply: 'once' })
    await vi.waitFor(() =>
      expect(
        events.some(
          (event) =>
            event.key === 'items' &&
            event.payload.items.some((item) => item.kind === 'assistant' && item.text.startsWith('Pushed'))
        )
      ).toBe(true)
    )
    connection.close()
  })

  it('revises a plan from line comments, shows what changed, and builds it in a new conversation', async () => {
    const source = createDemoChatsSource({ stepMs: 1 })
    const connection = source.connect({ onEvent: () => {}, onState: () => {}, onReady: () => {} })
    const plan = async () => (await connection.invoke('open', { conversationId: 'c-flaky' })).runtime.plan
    await connection.invoke('setSetup', { conversationId: 'c-flaky', patch: { mode: 'plan' } })
    await connection.invoke('send', {
      conversationId: 'c-flaky',
      text: 'Add the push sender',
      attachments: [],
      clientId: '550e8400-e29b-41d4-a716-446655440003',
    })
    await vi.waitFor(async () => expect((await plan())?.version).toBe(1))
    const first = await plan()
    expect(await connection.invoke('planOptions', { conversationId: 'c-flaky' })).toMatchObject({
      newConversation: true,
      maestro: { lastUsedId: 'global' },
      review: null,
    })
    expect(
      await connection.invoke('plan', {
        conversationId: 'c-flaky',
        action: 'revise',
        lineComments: [{ line: 1, text: 'Retry only twice' }],
      })
    ).toEqual({ ok: true })
    await vi.waitFor(async () => expect((await plan())?.version).toBe(2), { timeout: 5000 })
    const second = await plan()
    expect(second?.previousText).toBe(first?.text)
    expect(second?.text).toContain('Retry only twice')

    // A strategy with no orchestrator cannot start; a new standard conversation can.
    expect(
      await connection.invoke('plan', {
        conversationId: 'c-flaky',
        action: 'approve',
        implementation: { target: 'maestro', profileId: 'custom-frontend' },
      })
    ).toMatchObject({ ok: false })
    const built = await connection.invoke('plan', {
      conversationId: 'c-flaky',
      action: 'approve',
      editedPlan: 'Only the sender, no retries.',
      implementation: {
        target: 'standard',
        settings: { providerId: 'claude', modelId: 'claude-opus-5-5', reasoning: 'off', fastMode: false },
        placement: 'worktree',
      },
    })
    expect(built).toMatchObject({ ok: true, conversationId: expect.any(String) })
    expect(await plan()).toBeNull()
    const opened = await connection.invoke('open', { conversationId: built.conversationId! })
    expect(opened.sourceConversationId).toBe('c-flaky')
    expect(opened.page.items.find((item) => item.kind === 'user')).toMatchObject({
      text: 'Only the sender, no retries.',
    })
    // The chat that planned keeps its mode.
    expect((await connection.invoke('setup', { conversationId: 'c-flaky' })).mode).toBe('plan')
    connection.close()
  })

  it('starts a chat in a workspace when a chat is asked to send work there', async () => {
    const source = createDemoChatsSource({ stepMs: 1 })
    const connection = source.connect({ onEvent: () => {}, onState: () => {}, onReady: () => {} })
    await connection.invoke('send', {
      conversationId: 'c-relay',
      text: 'Plan the gateway push sender and send it to the maestrly workspace.',
      attachments: [],
      clientId: '550e8400-e29b-41d4-a716-446655440002',
    })
    await vi.waitFor(
      async () => {
        const dispatch = (await connection.invoke('open', { conversationId: 'c-relay' })).page.items.find(
          (item) => item.kind === 'dispatch'
        )
        expect(dispatch).toMatchObject({
          state: 'done',
          conversations: [{ title: 'Gateway push sender', workspaceName: 'maestrly' }],
        })
      },
      { timeout: 5000 }
    )
    const started = (await connection.invoke('lists', {})).workspaces[0].conversations.find(
      (item) => item.name === 'Gateway push sender'
    )
    expect((await connection.invoke('open', { conversationId: started!.id })).sourceConversationId).toBe('c-relay')
    connection.close()
  })

  it("keeps a bot's chat from the person until they release it", async () => {
    const source = createDemoChatsSource({ stepMs: 1 })
    const connection = source.connect({ onEvent: () => {}, onState: () => {}, onReady: () => {} })
    const message = (n: number) => ({
      conversationId: 'c-scout',
      text: 'Also cover the sign-out test.',
      attachments: [],
      clientId: `550e8400-e29b-41d4-a716-44665544010${n}`,
    })
    const lists = await connection.invoke('lists', {})
    expect(lists.workspaces[0].conversations.find((item) => item.id === 'c-scout')?.bot).toEqual({
      name: 'Scout',
      state: 'active',
      shared: false,
    })
    await expect(connection.invoke('send', message(1))).rejects.toMatchObject({ code: 'bot-locked' })
    expect(await connection.invoke('botManualChat', { conversationId: 'c-scout', enabled: true })).toMatchObject({
      bot: { shared: true },
    })
    expect(await connection.invoke('send', message(2))).toEqual({ status: 'started' })
    expect(await connection.invoke('botManagement', { conversationId: 'c-scout', state: 'paused' })).toMatchObject({
      bot: { state: 'paused', shared: false },
    })
    connection.close()
  })

  it('queues, edits, reorders, removes and drains messages in demo chats, and clears them on stop', async () => {
    const source = createDemoChatsSource({ stepMs: 25 })
    const connection = source.connect({ onEvent: () => {}, onState: () => {}, onReady: () => {} })
    const created = await connection.invoke('create', { workspaceId: null })
    const add = (text: string, n: number) =>
      connection.invoke('queueAdd', {
        conversationId: created.id,
        text,
        attachments: [],
        clientId: `550e8400-e29b-41d4-a716-44665544020${n}`,
      })

    expect(await add('Start turn', 1)).toMatchObject({ status: 'started' })
    const q1 = await add('First queued', 2)
    const q2 = await add('Second queued', 3)
    const q3 = await add('Drop queued', 4)
    expect([q1.status, q2.status, q3.status]).toEqual(['queued', 'queued', 'queued'])

    await connection.invoke('queueEdit', { conversationId: created.id, itemId: q2.id, text: 'Second edited' })
    await connection.invoke('queueMove', { conversationId: created.id, itemId: q2.id, direction: 'up' })
    await connection.invoke('queueRemove', { conversationId: created.id, itemId: q3.id })

    const beforeDrain = await connection.invoke('open', { conversationId: created.id })
    expect(beforeDrain.runtime.queue?.map((item) => item.text)).toEqual(['Second edited', 'First queued'])

    await vi.waitFor(
      async () => {
        const snapshot = await connection.invoke('open', { conversationId: created.id })
        expect(snapshot.runtime.streaming).toBe(false)
        expect(snapshot.runtime.queue).toEqual([])
        const userTexts = snapshot.page.items
          .filter((item): item is Extract<(typeof snapshot.page.items)[number], { kind: 'user' }> => item.kind === 'user')
          .map((item) => item.text)
        expect(userTexts).toEqual(['Start turn', 'Second edited', 'First queued'])
      },
      { timeout: 5000 }
    )

    // Stopping clears any messages still waiting in the queue.
    expect(await add('Another turn', 5)).toMatchObject({ status: 'started' })
    expect(await add('Will be cleared', 6)).toMatchObject({ status: 'queued' })
    await connection.invoke('stop', { conversationId: created.id })
    const afterStop = await connection.invoke('open', { conversationId: created.id })
    expect(afterStop.runtime.queue).toEqual([])
    connection.close()
  })
})
