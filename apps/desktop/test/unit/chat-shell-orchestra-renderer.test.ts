import { readFileSync } from 'node:fs'
import { createElement, isValidElement, type ReactElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { resources } from '../../src/shared/i18n/resources'
import type { Conversation, ProjectConversation, StandaloneConversation } from '../../src/shared/conversation'
import type { PoolRoutingState } from '../../src/shared/pool-routing'
import { ORCHESTRA_CLOSE_EVENT, ORCHESTRA_OPEN_EVENT } from '../../src/renderer/lib/orchestra-events'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, values?: Record<string, unknown>) => (values ? `${key} ${JSON.stringify(values)}` : key),
    i18n: { language: 'en' },
  }),
  initReactI18next: { type: '3rdParty', init: () => undefined },
}))

import { Select, SelectItem, SelectLabel, SelectTrigger } from '../../src/renderer/components/ui/select'
import { useConvRows } from '../../src/renderer/components/sidebar/conv-rows'
import { useSidebarMenus } from '../../src/renderer/components/sidebar/use-sidebar-menus'
import type { MenuKit } from '../../src/renderer/components/sidebar/menu-kit'
import { StandaloneChatList } from '../../src/renderer/components/sidebar/StandaloneChatList'
import { orchestraMembersByRoot } from '../../src/renderer/lib/orchestra-roots'
import { StandaloneEmptyState } from '../../src/renderer/components/chat/StandaloneEmptyState'
import {
  activePoolRoutingProfile,
  choosePoolRouting,
  PoolRoutingChipView,
  type PoolRoutingChipViewProps,
  type PoolRoutingProfile,
  readPoolRouting,
  shownPoolRouting,
} from '../../src/renderer/components/chat/PoolRoutingChip'

const source = (path: string) => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8')
const noop = () => undefined

function chat(id: string, patch: Partial<StandaloneConversation> = {}): StandaloneConversation {
  return {
    id,
    name: `Chat ${id}`,
    cwd: `/chats/${id}`,
    status: 'idle',
    createdAt: 1,
    archived: 0,
    pinnedAt: null,
    lastActivityAt: 0,
    scope: 'standalone',
    workspaceId: null,
    branch: null,
    mode: null,
    experience: 'standard',
    isMulti: 0,
    ...patch,
  } as StandaloneConversation
}

function project(id: string, rootConversationId: string | null, patch: Partial<ProjectConversation> = {}) {
  return {
    id,
    name: `Task ${id}`,
    cwd: `/repo/${id}`,
    status: 'idle',
    createdAt: 1,
    archived: 0,
    pinnedAt: null,
    lastActivityAt: 0,
    scope: 'project',
    workspaceId: 'ws',
    branch: `task/${id}`,
    mode: 'worktree',
    experience: 'standard',
    isMulti: 0,
    ...(rootConversationId
      ? {
          dispatchOrigin: {
            sourceConversationId: rootConversationId,
            sourceName: 'Root',
            rootConversationId,
            rootName: 'Root',
          },
        }
      : {}),
    ...patch,
  } as ProjectConversation
}

const menusFor = (orchestraMembers: ReadonlyMap<string, readonly Conversation[]>) =>
  useSidebarMenus({
    openTargets: { vscode: false },
    onOpenExternal: noop,
    groups: [],
    groupsEditable: true,
    startRename: noop,
    onPinConversation: noop,
    onOpenChatWindow: noop,
    onArchiveConversation: noop,
    onDeleteConversation: noop,
    onMigrateConversation: noop,
    moveTargetsOf: () => [],
    onMoveConversation: noop,
    onArchiveSiblings: noop,
    onDeleteSiblings: noop,
    onNewConversation: noop,
    onOpenProjectNotes: noop,
    onOpenProjectMemory: noop,
    onEditDefaultBranch: noop,
    onRemoveWorkspace: noop,
    moveWsToGroupMenu: noop,
    startRenameGroup: noop,
    onDeleteGroup: noop,
    newSiblingConversation: async () => undefined,
    orchestraMembers,
  })

function Row({
  conv,
  orchestraMembers,
  statuses = {},
}: {
  conv: Conversation
  orchestraMembers: ReadonlyMap<string, readonly Conversation[]>
  statuses?: Record<string, Conversation['status']>
}) {
  const { convItem } = useConvRows({
    statuses,
    attention: new Set(),
    activeId: null,
    pendingPlanIds: new Set(),
    openDecisionIds: new Set(),
    onSelect: noop,
    renaming: null,
    setRenaming: noop,
    renameValue: '',
    setRenameValue: noop,
    startRename: noop,
    commitRename: noop,
    creatingSiblings: new Set(),
    newSiblingConversation: async () => undefined,
    showQuickTooltip: noop,
    hideQuickTooltip: noop,
    menus: menusFor(orchestraMembers),
    orchestraMembers,
  })
  return createElement('ul', null, convItem(conv, { pl: 'pl-3', instanceKey: `chat:${conv.id}` }))
}

/** Menu items as plain elements, so that their labels and handlers can be read without a menu library. */
const kit: MenuKit = {
  Item: ({ children }: { children?: ReactNode }) => createElement('div', { role: 'menuitem' }, children),
  Separator: () => createElement('hr'),
  Sub: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  SubTrigger: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  SubContent: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
}

function elements(node: ReactNode, out: ReactElement[] = []): ReactElement[] {
  if (Array.isArray(node)) for (const child of node) elements(child, out)
  else if (isValidElement(node)) {
    out.push(node)
    elements((node.props as { children?: ReactNode }).children, out)
  }
  return out
}

const textOf = (node: ReactNode): string =>
  typeof node === 'string' || typeof node === 'number'
    ? String(node)
    : Array.isArray(node)
      ? node.map(textOf).join('')
      : isValidElement(node)
        ? textOf((node.props as { children?: ReactNode }).children)
        : ''

const itemLabeled = (tree: ReactNode, label: string) =>
  elements(tree).find((el) => el.type === kit.Item && textOf(el).includes(label))

const choose = (tree: ReactNode, label: string) => {
  const item = itemLabeled(tree, label)
  if (!item) throw new Error(`No menu item ${label}`)
  ;(item.props as { onClick: (event: { stopPropagation: () => void }) => void }).onClick({ stopPropagation: noop })
}

// Menu items are built with their rows; their "Open in…" submenu reads the platform's labels.
const stubWindow = (dispatchEvent = vi.fn()) => {
  vi.stubGlobal('window', { dispatchEvent, api: { platformInfo: { openLabels: { files: 'Files' } } } })
  return dispatchEvent
}

beforeEach(() => {
  stubWindow()
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('root rows', () => {
  const members = orchestraMembersByRoot([
    project('api', 'chat-1', { status: 'working' }),
    project('web', 'chat-1'),
    project('tests', 'chat-1', { archived: 1, status: 'error' }),
  ])

  it('show how many live agents they run and what most needs the person', () => {
    const html = renderToStaticMarkup(
      createElement(Row, { conv: chat('chat-1'), orchestraMembers: members, statuses: { web: 'waiting' } })
    )
    expect(html).toContain('data-orchestra-root="true"')
    expect(html).toContain('data-testid="orchestra-member-count"')
    expect(html).toContain('aria-label="sidebar.orchestraAgents {&quot;count&quot;:2}"')
    expect(html).toContain('text-status-waiting')
    expect(html).toContain('aria-label="sidebar.orchestraStatusWaiting"')
  })

  it('use live statuses and fall back to the persisted ones', () => {
    const html = renderToStaticMarkup(createElement(Row, { conv: chat('chat-1'), orchestraMembers: members }))
    // api is persisted as working; the archived member's error is not part of the summary.
    expect(html).toContain('text-status-working')
    expect(html).not.toContain('text-status-error')
    expect(html).toContain('aria-label="sidebar.orchestraStatusWorking"')
  })

  it('keep their own status label when the root itself needs the person', () => {
    const html = renderToStaticMarkup(
      createElement(Row, { conv: chat('chat-1', { status: 'error' }), orchestraMembers: members })
    )
    expect(html).toContain('text-status-error')
    expect(html).toContain('aria-label="sidebar.statusError"')
  })

  it('apply to project conversations that started others', () => {
    const projectMembers = orchestraMembersByRoot([project('child', 'proj-root', { status: 'ready' })])
    const html = renderToStaticMarkup(
      createElement(Row, { conv: project('proj-root', null), orchestraMembers: projectMembers })
    )
    expect(html).toContain('sidebar.orchestraAgents {&quot;count&quot;:1}')
    expect(html).toContain('text-status-ready')
  })

  it('leave other rows unchanged', () => {
    const html = renderToStaticMarkup(
      createElement(Row, { conv: chat('chat-2', { status: 'ready' }), orchestraMembers: members })
    )
    expect(html).not.toContain('orchestra-member-count')
    expect(html).not.toContain('data-orchestra-root')
    expect(html).not.toContain('sidebar.orchestraStatus')
    expect(html).toContain('text-status-ready')
  })
})

describe('orchestra menus', () => {
  const members = orchestraMembersByRoot([project('api', 'chat-1'), project('h/e#api', 'h/e#chat-9')])

  it('offer Open orchestra and Close group… on root rows with the row host and its own id', () => {
    const dispatchEvent = stubWindow()
    const menus = menusFor(members)
    const local = menus.convMenuItems(chat('chat-1'), false, 'chat:chat-1', kit)
    choose(local, 'sidebar.openOrchestra')
    choose(local, 'sidebar.closeGroup')
    choose(menus.convMenuItems(chat('h/e#chat-9'), false, 'chat:h/e#chat-9', kit), 'sidebar.openOrchestra')
    const events = dispatchEvent.mock.calls.map(([event]) => [event.type, event.detail])
    expect(events).toEqual([
      [ORCHESTRA_OPEN_EVENT, { hostId: 'local', rootConversationId: 'chat-1' }],
      [ORCHESTRA_CLOSE_EVENT, { hostId: 'local', rootConversationId: 'chat-1' }],
      [ORCHESTRA_OPEN_EVENT, { hostId: 'h/e', rootConversationId: 'chat-9' }],
    ])
  })

  it('leave them out of other rows', () => {
    const menus = menusFor(members)
    const tree = menus.convMenuItems(chat('chat-2'), false, 'chat:chat-2', kit)
    expect(itemLabeled(tree, 'sidebar.openOrchestra')).toBeUndefined()
    expect(itemLabeled(tree, 'sidebar.closeGroup')).toBeUndefined()
  })

  it('add Close group… for the root to dispatch folders and keep archive and delete all', () => {
    const dispatchEvent = stubWindow()
    const menus = menusFor(members)
    const folder = [project('api', 'chat-1')]
    const tree = menus.dispatchFolderMenuItems(folder, kit, undefined, 'chat-1')
    choose(tree, 'sidebar.closeGroup')
    expect(dispatchEvent.mock.calls[0][0].detail).toEqual({ hostId: 'local', rootConversationId: 'chat-1' })
    expect(itemLabeled(tree, 'sidebar.archiveAll')).toBeDefined()
    expect(itemLabeled(tree, 'sidebar.deleteAll')).toBeDefined()
  })
})

describe('chats tab sections', () => {
  it('label each section list and mark it for the sidebar', () => {
    const html = renderToStaticMarkup(
      createElement(StandaloneChatList, {
        conversations: [chat('a')],
        enabled: true,
        onReorder: noop,
        section: 'in-progress',
        labelledBy: 'heading',
        renderConv: (conv) => createElement('li', { key: conv.id }, conv.name),
      })
    )
    expect(html).toBe('<ul data-chat-section="in-progress" aria-labelledby="heading"><li>Chat a</li></ul>')
  })

  it('split local and remote chats outside a search and keep one flat list while filtering', () => {
    const sidebar = source('src/renderer/components/Sidebar.tsx')
    const sections = sidebar.slice(
      sidebar.indexOf('const renderChatSections'),
      sidebar.indexOf('const renderWorkspaceTree')
    )
    expect(sections).toContain('if (q)')
    expect(sections).toContain('enabled={false}')
    expect(sections).toContain('partitionStandaloneChats(chats, orchestraMembers)')
    expect(sections).toContain('mergeSectionOrder(allChats.map((chat) => chat.id), ids)')
    expect(sections).toContain('inProgress.length > 0 &&')
    expect(sections).toContain('recent.length > 0 &&')
    expect(sidebar.match(/renderChatSections\(\{/g)).toHaveLength(2)
    expect(sidebar).toContain('hostId: LOCAL_HOST_ID')
    expect(sidebar).toContain('hostId: host.id')
    // Members come from every machine's workspace lists, so remote roots get their counts too.
    expect(sidebar).toContain('section.shell?.workspaces ?? []')
  })

  it('label sections in both languages', () => {
    expect(resources.en.ui.sidebar.chatsInProgress).toBe('In progress')
    expect(resources.en.ui.sidebar.chatsRecent).toBe('Recent')
    expect(resources['pt-BR'].ui.sidebar.chatsInProgress).toBe('Em andamento')
    expect(resources['pt-BR'].ui.sidebar.chatsRecent).toBe('Recentes')
    expect(resources.en.ui.sidebar.closeGroup).toBe('Close group…')
    expect(resources['pt-BR'].ui.sidebar.closeGroup).toBe('Encerrar grupo…')
    // The sidebar menus and the Orchestra panel's footer name the same action the same way.
    for (const lang of ['en', 'pt-BR'] as const) {
      const ui = resources[lang].ui as unknown as { sidebar: { closeGroup: string }; orchestra: { closeGroup: string } }
      expect(ui.orchestra.closeGroup).toBe(ui.sidebar.closeGroup)
    }
  })
})

describe('standalone empty state', () => {
  it('shows the mark, the question, what the chat can do and three quick picks', () => {
    const html = renderToStaticMarkup(createElement(StandaloneEmptyState, { onPick: noop }))
    expect(html).toContain('<svg')
    expect(html).toContain('messages.standaloneEmpty.title')
    expect(html).toContain('messages.standaloneEmpty.description')
    expect(html).toContain('role="group" aria-label="messages.standaloneEmpty.picksLabel"')
    for (const id of ['explore', 'investigate', 'delegate']) expect(html).toContain(`data-starter="${id}"`)
  })

  it('prefills the composer with the starter of the pick, offering every starter', () => {
    const onPick = vi.fn()
    const tree = StandaloneEmptyState({ onPick })
    const picks = elements(tree).filter((el) => (el.props as { 'data-starter'?: string })['data-starter'])
    expect(picks).toHaveLength(3)
    ;(picks[2].props as { onClick: () => void }).onClick()
    const [prompt, starters] = onPick.mock.calls[0]
    expect(prompt).toBe('messages.standaloneEmpty.delegate.prompt ')
    expect(starters).toEqual([
      'messages.standaloneEmpty.explore.prompt ',
      'messages.standaloneEmpty.investigate.prompt ',
      'messages.standaloneEmpty.delegate.prompt ',
    ])
  })

  it('leaves the picks out where the person cannot write', () => {
    const html = renderToStaticMarkup(createElement(StandaloneEmptyState, {}))
    expect(html).toContain('messages.standaloneEmpty.title')
    expect(html).not.toContain('data-starter')
  })

  it('is used only by standalone Standard chats', () => {
    const list = source('src/renderer/components/chat/ChatMessageList.tsx')
    const view = source('src/renderer/components/chat/ChatView.tsx')
    expect(list).toContain("if (scope === 'standalone' && experience !== 'maestro')")
    expect(list).toContain('messages.maestroEmptyState')
    expect(list).toContain('messages.emptyState')
    expect(view).toContain("scope={isRoutineRun ? undefined : workspaceId === null ? 'standalone' : 'project'}")
    expect(view).toContain('withStarterPrompt(current, prompt, starters)')
    expect(view).toContain('composerRef.current?.focus()')
  })

  it('has its copy in both languages, sentence case and without exclamation marks', () => {
    expect(resources.en.chat.messages.standaloneEmpty.title).toBe('What are we doing today?')
    expect(resources['pt-BR'].chat.messages.standaloneEmpty.title).toBe('O que vamos fazer hoje?')
    expect(resources.en.chat.messages.standaloneEmpty.explore.label).toBe('Explore an idea')
    expect(resources.en.chat.messages.standaloneEmpty.investigate.label).toBe('Investigate a problem')
    expect(resources.en.chat.messages.standaloneEmpty.delegate.label).toBe('Delegate tasks')
    for (const language of ['en', 'pt-BR'] as const) {
      const copy = JSON.stringify(resources[language].chat.messages.standaloneEmpty)
      expect(copy).not.toContain('!')
      expect(copy).not.toMatch(/ChatGPT|Copilot|Claude|Grok|Cursor|Google|Gemini/)
    }
  })
})

const routing = (patch: Partial<PoolRoutingState> = {}): PoolRoutingState => ({
  conversationId: 'chat-1',
  available: true,
  enabled: true,
  explicit: false,
  resources: [{ id: 'impl', label: 'Implementer', description: '', mode: 'agent', modelLabel: null }],
  ...patch,
})

const chipHtml = (patch: Partial<PoolRoutingChipViewProps> = {}) =>
  renderToStaticMarkup(
    createElement(PoolRoutingChipView, {
      state: routing(),
      open: false,
      error: null,
      onToggle: noop,
      onChoose: noop,
      onEditPool: noop,
      onClose: noop,
      ...patch,
    })
  )

describe('Agent Pool routing chip', () => {
  it('shows the state on a compact chip that opens a dialog', () => {
    const on = chipHtml()
    expect(on).toContain('poolRouting.chipOn')
    expect(on).toContain('aria-haspopup="dialog"')
    expect(on).toContain('aria-expanded="false"')
    expect(on).not.toContain('role="dialog"')
    expect(chipHtml({ state: routing({ enabled: false }) })).toContain('poolRouting.chipOff')
    // Crowded, the chip keeps only its icon; the state stays in its accessible name.
    const compact = chipHtml({ compact: true })
    expect(compact).toContain('aria-label="poolRouting.title: poolRouting.chipOn"')
    expect(compact).not.toContain('<span class="max-w-[120px] truncate">')
  })

  it('offers both choices with a check on the active one and a way to the Agent Pool', () => {
    const html = chipHtml({ open: true })
    expect(html).toContain('role="dialog"')
    expect(html).toContain('poolRouting.title')
    expect(html).toContain('role="radiogroup"')
    expect(html).toMatch(/role="radio" aria-checked="true" tabindex="0" data-pool-routing="on"/)
    expect(html).toMatch(/role="radio" aria-checked="false" tabindex="-1" data-pool-routing="off"/)
    expect(html).toContain('poolRouting.perTask')
    expect(html).toContain('poolRouting.perTaskDesc')
    expect(html).toContain('poolRouting.chatModel')
    expect(html).toContain('poolRouting.chatModelDesc')
    expect(html).toContain('poolRouting.editPool')
    expect(html).not.toContain('pool-routing-empty')
    const off = chipHtml({ open: true, state: routing({ enabled: false }) })
    expect(off).toMatch(/role="radio" aria-checked="false" tabindex="-1" data-pool-routing="on"/)
    expect(off).toMatch(/role="radio" aria-checked="true" tabindex="0" data-pool-routing="off"/)
  })

  it('notes when the pool has no enabled resources, and shows a failure', () => {
    const html = chipHtml({ open: true, state: routing({ resources: [] }), error: 'poolRouting.saveFailed' })
    expect(html).toContain('data-testid="pool-routing-empty"')
    expect(html).toContain('poolRouting.noResources')
    expect(html).toContain('role="alert"')
  })

  it('stays hidden unless the host answers with a usable state', async () => {
    expect(await readPoolRouting({}, 'chat-1')).toBeNull()
    expect(
      await readPoolRouting({ chatPoolRoutingGet: () => Promise.reject(new Error('No handler registered')) }, 'chat-1')
    ).toBeNull()
    expect(
      await readPoolRouting(
        {
          chatPoolRoutingGet: () => {
            throw new Error('sync failure')
          },
        },
        'chat-1'
      )
    ).toBeNull()
    expect(
      await readPoolRouting({ chatPoolRoutingGet: async () => routing({ available: false }) }, 'chat-1')
    ).toBeNull()
    expect(shownPoolRouting(null)).toBeNull()
    expect(shownPoolRouting({ available: true })).toBeNull()
    expect(await readPoolRouting({ chatPoolRoutingGet: async () => routing() }, 'chat-1')).toEqual(routing())
  })

  it('shows a choice at once and keeps what the host saved', async () => {
    const shown: (PoolRoutingState | null)[] = []
    const saved = routing({ enabled: false, explicit: true })
    const set = vi.fn(async () => saved)
    const outcome = await choosePoolRouting({
      api: { chatPoolRoutingSet: set },
      conversationId: 'chat-1',
      current: routing(),
      enabled: false,
      show: (state) => shown.push(state),
    })
    expect(outcome).toBe('saved')
    expect(set).toHaveBeenCalledWith('chat-1', false)
    expect(shown).toEqual([{ ...routing(), enabled: false, explicit: true }, saved])
  })

  it('goes back to the previous choice when the host fails or has no handler', async () => {
    for (const api of [
      { chatPoolRoutingSet: () => Promise.reject(new Error('No handler registered')) },
      { chatPoolRoutingSet: async () => undefined as unknown as PoolRoutingState },
      {},
    ]) {
      const shown: (PoolRoutingState | null)[] = []
      const outcome = await choosePoolRouting({
        api,
        conversationId: 'chat-1',
        current: routing(),
        enabled: false,
        show: (state) => shown.push(state),
      })
      expect(outcome).toBe('failed')
      expect(shown.at(-1)).toEqual(routing())
    }
  })

  it('hides when the host says routing is not available, and ignores stale or unchanged choices', async () => {
    const shown: (PoolRoutingState | null)[] = []
    const show = (state: PoolRoutingState | null) => shown.push(state)
    const api = { chatPoolRoutingSet: async () => routing({ available: false }) }
    expect(await choosePoolRouting({ api, conversationId: 'chat-1', current: routing(), enabled: false, show })).toBe(
      'hidden'
    )
    expect(shown.at(-1)).toBeNull()
    shown.length = 0
    expect(
      await choosePoolRouting({
        api: { chatPoolRoutingSet: () => Promise.reject(new Error('late')) },
        conversationId: 'chat-1',
        current: routing(),
        enabled: false,
        show,
        isLatest: () => false,
      })
    ).toBe('stale')
    expect(shown).toHaveLength(1)
    expect(await choosePoolRouting({ api, conversationId: 'chat-1', current: routing(), enabled: true, show })).toBe(
      'unchanged'
    )
    expect(shown).toHaveLength(1)
  })

  it('mounts in Standard composers only and opens the Maestro settings to edit the pool', () => {
    const view = source('src/renderer/components/chat/ChatView.tsx')
    const chip = source('src/renderer/components/chat/PoolRoutingChip.tsx')
    const maestroBranch = view.indexOf('<MaestroControl')
    const standardBranch = view.indexOf('<ChatModePicker', maestroBranch)
    const mount = view.indexOf('<PoolRoutingChip conversationId={conversationId} />')
    expect(mount).toBeGreaterThan(standardBranch)
    expect(view.match(/<PoolRoutingChip /g)).toHaveLength(1)
    expect(chip).toContain("openSettings('chat', { chatTab: 'maestro', hostId })")
  })

  const sampleProfiles = (): PoolRoutingProfile[] => [
    { id: 'global', name: 'Global default', source: 'global', strategy: 'balanced' },
    { id: 'builtin:balanced', name: 'Balanced', source: 'builtin', strategy: 'balanced' },
    { id: 'builtin:best-quality', name: 'Best quality', source: 'builtin', strategy: 'best-quality' },
    { id: 'builtin:fast', name: 'Fast', source: 'builtin', strategy: 'fast' },
    { id: 'builtin:economy', name: 'Economy', source: 'builtin', strategy: 'economy' },
    { id: 'custom-ui', name: 'Avatar specialists', source: 'custom', strategy: 'economy' },
  ]

  it('offers global, built-in and saved custom Maestro profiles when routing is on', () => {
    const profiles = sampleProfiles()
    const html = chipHtml({
      open: true,
      state: routing({ enabled: true, profileId: 'custom-ui', profiles }),
    })
    expect(html).toContain('data-testid="pool-routing-profile-section"')
    expect(html).toContain('data-testid="pool-routing-profile"')
    expect(html).toContain('role="combobox"')
    expect(html).toContain('poolRouting.profileLabel')
    expect(html).toContain('Avatar specialists')
    expect(html).toContain('data-testid="pool-routing-strategy"')
    expect(html).toContain('poolRouting.strategyBadge {&quot;strategy&quot;:&quot;maestro.strategies.economy&quot;}')
    expect(html).toContain('maestro.strategyHints.economy')
    expect(html).toContain('data-testid="pool-routing-coordinator-note"')
    expect(html).toContain('poolRouting.coordinatorNote')
    expect(html).toContain('poolRouting.editPool')
    // Non-global active profile shows its name on the chip and strategy in its title.
    expect(html).toContain('aria-label="poolRouting.title: Avatar specialists"')
    expect(html).toContain(
      'title="poolRouting.buttonTitleProfile {&quot;profile&quot;:&quot;Avatar specialists&quot;,&quot;strategy&quot;:&quot;maestro.strategies.economy&quot;}"'
    )

    // Without saved custom profiles, the custom optgroup is omitted; conversation override uses its localized label.
    const noCustom = chipHtml({
      open: true,
      state: routing({
        enabled: true,
        profileId: 'local:conversation',
        profiles: [
          { id: 'local:conversation', name: '', source: 'conversation', strategy: 'best-quality' },
          ...profiles.filter((profile) => profile.source !== 'custom'),
        ],
      }),
    })
    expect(noCustom).toContain('poolRouting.profileConversation')
    expect(noCustom).not.toContain('poolRouting.profileGroupCustom')
  })

  it('hides the profile picker when routing is off or on legacy hosts without profiles', () => {
    const offHtml = chipHtml({
      open: true,
      state: routing({ enabled: false, profileId: 'custom-ui', profiles: sampleProfiles() }),
    })
    expect(offHtml).not.toContain('pool-routing-profile')
    expect(offHtml).not.toContain('<select')
    expect(offHtml).toContain('poolRouting.chipOff')

    const legacyHtml = chipHtml({ open: true, state: routing({ enabled: true }) })
    expect(legacyHtml).not.toContain('pool-routing-profile')
    expect(legacyHtml).not.toContain('<select')
    expect(legacyHtml).toContain('poolRouting.chipOn')
  })

  it('notifies onChooseProfile when a profile is selected from the picker and wires accessible labels', () => {
    const onChooseProfile = vi.fn()
    const profiles = sampleProfiles()
    let tree: ReactNode = null
    renderToStaticMarkup(
      createElement(() => {
        tree = PoolRoutingChipView({
          state: routing({ enabled: true, profileId: 'global', profiles }),
          open: true,
          error: null,
          onToggle: noop,
          onChoose: noop,
          onChooseProfile,
          onEditPool: noop,
          onClose: noop,
        })
        return null
      })
    )
    const nodes = elements(tree)
    expect(nodes.some((el) => el.type === 'select')).toBe(false)
    const select = nodes.find((el) => el.type === Select)
    const trigger = nodes.find((el) => el.type === SelectTrigger)
    expect(nodes.filter((el) => el.type === SelectLabel).map(textOf)).toEqual([
      'poolRouting.profileGroupBuiltin',
      'poolRouting.profileGroupCustom',
    ])
    const items = nodes.filter((el) => el.type === SelectItem)
    expect(items.map((item) => (item.props as { value: string }).value)).toEqual(profiles.map((p) => p.id))
    expect(items.map(textOf)).toEqual([
      'maestro.strategyProfiles.global',
      'maestro.strategies.balanced',
      'maestro.strategies.best-quality',
      'maestro.strategies.fast',
      'maestro.strategies.economy',
      'Avatar specialists',
    ])
    const label = nodes.find((el) => el.type === 'label')
    expect(select).toBeDefined()
    expect(label).toBeDefined()
    const triggerProps = trigger!.props as { id: string; 'aria-describedby': string }
    const selectProps = select!.props as { value: string; onValueChange: (id: string) => void }
    expect((label!.props as { htmlFor: string }).htmlFor).toBe(triggerProps.id)
    expect(selectProps.value).toBe('global')
    expect(nodes.some((el) => (el.props as { id?: string }).id === triggerProps['aria-describedby'])).toBe(true)
    selectProps.onValueChange('custom-ui')
    expect(onChooseProfile).toHaveBeenCalledWith('custom-ui')
  })

  it('sanitizes profile fields in shownPoolRouting and falls back to global when profileId is missing', () => {
    const profiles = sampleProfiles()
    expect(activePoolRoutingProfile(routing({ profileId: 'removed-id', profiles }))).toEqual(profiles[0])
    expect(activePoolRoutingProfile(routing())).toBeNull()

    const sanitized = shownPoolRouting({
      ...routing(),
      profileId: '   ',
      profiles: [
        profiles[0],
        { id: '', name: 'Bad', source: 'custom', strategy: 'fast' },
        { id: 'bad-strategy', name: 'Bad', source: 'custom', strategy: 'unknown' },
        profiles[5],
      ],
    })
    expect(sanitized?.profileId).toBeUndefined()
    expect(sanitized?.profiles).toEqual([profiles[0], profiles[5]])

    const badProfiles = shownPoolRouting({ ...routing(), profiles: 'not-an-array' })
    expect(badProfiles?.profiles).toBeUndefined()
  })

  it('preserves selection on enable toggle, sends true and id on profile select, and handles failures and stale writes', async () => {
    const profiles = sampleProfiles()
    const base = routing({ enabled: false, profileId: 'custom-ui', profiles })

    // Re-enabling omits the third argument so the host keeps the saved profile selection.
    const enableSet = vi.fn(async () => ({ ...base, enabled: true, explicit: true }))
    const shown: (PoolRoutingState | null)[] = []
    expect(
      await choosePoolRouting({
        api: { chatPoolRoutingSet: enableSet },
        conversationId: 'chat-1',
        current: base,
        enabled: true,
        show: (state) => shown.push(state),
      })
    ).toBe('saved')
    expect(enableSet).toHaveBeenCalledTimes(1)
    expect(enableSet.mock.calls[0]).toEqual(['chat-1', true])
    expect(shown[0]?.profileId).toBe('custom-ui')

    // Selecting a profile sends (conversationId, true, profileId) and applies optimistic + host state.
    const active = routing({ enabled: true, profileId: 'global', profiles })
    const savedCustom = routing({
      enabled: true,
      explicit: true,
      profileId: 'custom-ui',
      profiles,
      resources: [{ id: 'avatar-web', label: 'Avatar', description: '', mode: 'agent', modelLabel: null }],
    })
    const profileSet = vi.fn(async () => savedCustom)
    shown.length = 0
    expect(
      await choosePoolRouting({
        api: { chatPoolRoutingSet: profileSet },
        conversationId: 'chat-1',
        current: active,
        enabled: true,
        profileId: 'custom-ui',
        show: (state) => shown.push(state),
      })
    ).toBe('saved')
    expect(profileSet).toHaveBeenCalledWith('chat-1', true, 'custom-ui')
    expect(shown).toEqual([{ ...active, enabled: true, explicit: true, profileId: 'custom-ui' }, savedCustom])

    // Selecting the already-active profile is a no-op.
    profileSet.mockClear()
    shown.length = 0
    expect(
      await choosePoolRouting({
        api: { chatPoolRoutingSet: profileSet },
        conversationId: 'chat-1',
        current: savedCustom,
        enabled: true,
        profileId: 'custom-ui',
        show: (state) => shown.push(state),
      })
    ).toBe('unchanged')
    expect(profileSet).not.toHaveBeenCalled()
    expect(shown).toHaveLength(0)

    // Failed profile save reverts to the previous state.
    shown.length = 0
    expect(
      await choosePoolRouting({
        api: { chatPoolRoutingSet: () => Promise.reject(new Error('Unknown delegation profile.')) },
        conversationId: 'chat-1',
        current: active,
        enabled: true,
        profileId: 'custom-ui',
        show: (state) => shown.push(state),
      })
    ).toBe('failed')
    expect(shown.at(-1)).toEqual(active)

    // Stale profile response does not overwrite a newer selection.
    shown.length = 0
    expect(
      await choosePoolRouting({
        api: { chatPoolRoutingSet: async () => savedCustom },
        conversationId: 'chat-1',
        current: active,
        enabled: true,
        profileId: 'custom-ui',
        show: (state) => shown.push(state),
        isLatest: () => false,
      })
    ).toBe('stale')
    expect(shown).toHaveLength(1)
  })

  it('has its copy in both languages', () => {
    expect(resources.en.chat.poolRouting.title).toBe('Delegation')
    expect(resources.en.chat.poolRouting.perTask).toBe('Choose a model per task')
    expect(resources.en.chat.poolRouting.chatModel).toBe("Use this chat's model")
    expect(resources.en.chat.poolRouting.editPool).toBe('Edit Agent Pool…')
    expect(resources.en.chat.poolRouting.profileLabel).toBe('Maestro profile')
    expect(resources.en.chat.poolRouting.coordinatorNote).toContain('coordinator')
    expect(resources['pt-BR'].chat.poolRouting.title).toBe('Delegação')
    expect(resources['pt-BR'].chat.poolRouting.editPool).toBe('Editar Pool de agentes…')
    expect(resources['pt-BR'].chat.poolRouting.profileLabel).toBe('Perfil Maestro')
    expect(resources['pt-BR'].chat.poolRouting.coordinatorNote).toContain('coordenador')
    for (const language of ['en', 'pt-BR'] as const) {
      expect(JSON.stringify(resources[language].chat.poolRouting)).not.toContain('!')
    }
  })
})
