import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type { MultiReviewData, RepoReview } from '../../src/preload'
import type {
  OrchestraClosePreview,
  OrchestraClosePreviewEntry,
  OrchestraCloseResult,
  OrchestraGroup,
  OrchestraMember,
} from '../../src/shared/orchestra'
import {
  ALL_WORKSPACES,
  countLiveOrchestraMembers,
  groupOrchestraMembers,
  orchestraErrorMessage,
  orchestraEventConcerns,
  type OrchestraMemberView,
  overlayOrchestraMembers,
} from '../../src/renderer/lib/use-orchestra'
import { describeMemberChanges, orchestraStatusKey } from '../../src/renderer/components/orchestra/orchestra-view-model'
import {
  OrchestraListView,
  type OrchestraListViewProps,
  OrchestraMemberDetailView,
  type OrchestraMemberDetailViewProps,
} from '../../src/renderer/components/orchestra/OrchestraViews'
import {
  OrchestraHeaderButton,
  showOrchestraHeaderButton,
} from '../../src/renderer/components/orchestra/OrchestraHeaderButton'
import {
  buildCloseModel,
  closeResultToast,
  defaultCloseSelection,
  toggleCloseEntry,
  type CloseSelection,
} from '../../src/renderer/components/orchestra/close-model'
import { OrchestraCloseForm } from '../../src/renderer/components/orchestra/OrchestraCloseDialog'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, values?: Record<string, unknown>) => (values ? `${key} ${JSON.stringify(values)}` : key),
    i18n: { language: 'en' },
  }),
}))

vi.mock('@/components/MarkdownViewer', () => ({
  MarkdownViewer: ({ markdown }: { markdown: string }) => createElement('div', { 'data-markdown': '' }, markdown),
}))

const t = (key: string, values?: Record<string, unknown>) => (values ? `${key} ${JSON.stringify(values)}` : key)

/** Static markup with the entities it escapes turned back, to read the mocked catalog's keys and values. */
const markup = (element: Parameters<typeof renderToStaticMarkup>[0]): string =>
  renderToStaticMarkup(element).replaceAll('&quot;', '"').replaceAll('&#x27;', "'").replaceAll('&amp;', '&')

function member(patch: Partial<OrchestraMember> = {}): OrchestraMember {
  return {
    conversationId: 'm-1',
    name: 'Update avatar on the web',
    sourceConversationId: 'root',
    depth: 1,
    workspaceId: 'ws-web',
    workspaceName: 'atlas-web',
    branch: 'fix/avatar-cache',
    mode: 'worktree',
    experience: 'standard',
    status: 'idle',
    archived: false,
    createdAt: 1,
    lastActivityAt: 1,
    providerId: 'anthropic',
    modelId: 'claude-opus-5-5',
    modelLabel: 'Opus 5.5',
    reasoning: null,
    fastMode: false,
    chatMode: 'agent',
    agentResourceId: null,
    agentResourceLabel: null,
    taskTitle: 'Update avatar on the web',
    dispatchPhase: 'started',
    reportBack: true,
    ...patch,
  }
}

const NO_LIVE = { statuses: {}, pendingPlanIds: new Set<string>() }

function views(members: OrchestraMember[], live = NO_LIVE, hostId = 'local'): OrchestraMemberView[] {
  return overlayOrchestraMembers(members, hostId, live)
}

const fixture = (): OrchestraMember[] => [
  member({ conversationId: 'web', name: 'Update avatar on the web', status: 'waiting' }),
  member({
    conversationId: 'api',
    name: 'Version the photo URL',
    workspaceId: 'ws-api',
    workspaceName: 'atlas-api',
    branch: 'fix/avatar-version',
    status: 'working',
    modelLabel: 'GPT-6',
    agentResourceId: 'backend',
    agentResourceLabel: 'Backend',
  }),
  member({ conversationId: 'test', name: 'Test the switch between devices', status: 'working' }),
  member({
    conversationId: 'mobile',
    name: 'Check the upload on mobile',
    workspaceId: 'ws-mobile',
    workspaceName: 'atlas-mobile',
    status: 'ready',
  }),
  member({ conversationId: 'old', name: 'Earlier spike', status: 'idle', archived: true }),
]

const group = (members: OrchestraMember[]): OrchestraGroup => {
  const workspaces = new Map<string, { workspaceId: string; name: string; memberCount: number }>()
  for (const item of members) {
    if (!item.workspaceId || !item.workspaceName) continue
    const entry = workspaces.get(item.workspaceId) ?? {
      workspaceId: item.workspaceId,
      name: item.workspaceName,
      memberCount: 0,
    }
    entry.memberCount++
    workspaces.set(item.workspaceId, entry)
  }
  return { rootConversationId: 'root', rootName: 'Avatar sync', members, workspaces: [...workspaces.values()] }
}

describe('Orchestra members with the live state of the window', () => {
  it('lays live statuses and pending plans over the listing, by the window key of their host', () => {
    const remote = 'server-1/workspaces'
    const [web, api, test] = views(
      fixture().slice(0, 3),
      {
        statuses: { [`${remote}#web`]: 'ready', [`${remote}#api`]: 'error', web: 'working' },
        pendingPlanIds: new Set([`${remote}#test`]),
      },
      remote
    )
    expect(web).toMatchObject({ key: `${remote}#web`, liveStatus: 'ready', bucket: 'done' })
    expect(api).toMatchObject({ liveStatus: 'error', bucket: 'attention' })
    expect(test).toMatchObject({ liveStatus: 'working', pendingPlan: true, bucket: 'attention' })
  })

  it('keeps the persisted status without a live one, and counts a dispatch that has not settled as in progress', () => {
    const [starting, failed] = views([
      member({ conversationId: 'a', status: 'idle', dispatchPhase: 'allocating' }),
      member({ conversationId: 'b', status: 'idle', dispatchPhase: 'start-failed' }),
    ])
    expect(starting).toMatchObject({ key: 'a', liveStatus: 'idle', bucket: 'working' })
    expect(orchestraStatusKey(starting)).toBe('starting')
    expect(failed.bucket).toBe('attention')
    expect(orchestraStatusKey(failed)).toBe('startFailed')
    expect(orchestraStatusKey({ ...failed, pendingPlan: true })).toBe('planPending')
    expect(orchestraStatusKey({ ...starting, liveStatus: 'working' })).toBe('working')
  })

  it('groups by what each member needs, in order, with archived members apart and the workspace filter', () => {
    const members = views(fixture())
    const all = groupOrchestraMembers(members)
    expect(all.sections.map((section) => [section.kind, section.members.map((item) => item.conversationId)])).toEqual([
      ['attention', ['web']],
      ['working', ['api', 'test']],
      ['done', ['mobile']],
    ])
    expect(all).toMatchObject({ liveCount: 4, archivedCount: 1 })

    const shown = groupOrchestraMembers(members, { showArchived: true })
    expect(shown.sections.at(-1)).toMatchObject({ kind: 'archived', members: [{ conversationId: 'old' }] })

    const web = groupOrchestraMembers(members, { workspaceId: 'ws-web' })
    expect(web.sections.flatMap((section) => section.members.map((item) => item.conversationId))).toEqual([
      'web',
      'test',
    ])
    expect(web).toMatchObject({ liveCount: 2, archivedCount: 1 })
    expect(groupOrchestraMembers(members, { workspaceId: 'ws-api', showArchived: true }).archivedCount).toBe(0)
    expect(groupOrchestraMembers(members, { workspaceId: ALL_WORKSPACES }).liveCount).toBe(4)
  })

  it('refetches only for events naming this root, and reads errors without the IPC prefix', () => {
    expect(orchestraEventConcerns({ rootConversationIds: ['a', 'root'] }, 'root')).toBe(true)
    expect(orchestraEventConcerns({ rootConversationIds: ['a'] }, 'root')).toBe(false)
    expect(orchestraEventConcerns({} as never, 'root')).toBe(false)
    expect(
      orchestraErrorMessage(
        new Error("Error invoking remote method 'orchestra:get': Error: Orchestra root conversation not found.")
      )
    ).toBe('Orchestra root conversation not found.')
  })
})

describe('the header count, from the window lists', () => {
  const origin = (root: string, source = root) => ({
    sourceConversationId: source,
    sourceName: 'Source',
    rootConversationId: root,
    rootName: 'Root',
  })

  it('counts live members of the root, nested ones included, and nothing archived', () => {
    const conversations = [
      { id: 'root', archived: 0 },
      { id: 'a', archived: 0, dispatchOrigin: origin('root') },
      { id: 'b', archived: 0, dispatchOrigin: origin('root', 'a') },
      { id: 'c', archived: 1, dispatchOrigin: origin('root') },
      { id: 'd', archived: 0, dispatchOrigin: origin('other') },
      { id: 'e', archived: 0 },
    ]
    expect(countLiveOrchestraMembers(conversations, 'root')).toBe(2)
    expect(countLiveOrchestraMembers(conversations, 'e')).toBe(0)
  })

  it('counts what a member started when that member is on screen, and keys of a remote host', () => {
    const remote = (id: string) => `server-1/workspaces#${id}`
    const conversations = [
      { id: remote('a'), archived: 0, dispatchOrigin: origin(remote('root')) },
      { id: remote('b'), archived: 0, dispatchOrigin: origin(remote('root'), remote('a')) },
      { id: remote('c'), archived: 0, dispatchOrigin: origin(remote('root'), remote('b')) },
      // Listed twice (two lists of the window): counted once.
      { id: remote('c'), archived: 0, dispatchOrigin: origin(remote('root'), remote('b')) },
    ]
    expect(countLiveOrchestraMembers(conversations, remote('root'))).toBe(3)
    expect(countLiveOrchestraMembers(conversations, remote('a'))).toBe(2)
    expect(countLiveOrchestraMembers(conversations, 'a')).toBe(0)
  })

  it('shows the button while there are members or while the tab is open', () => {
    expect(showOrchestraHeaderButton(0, false)).toBe(false)
    expect(showOrchestraHeaderButton(2, false)).toBe(true)
    expect(showOrchestraHeaderButton(0, true)).toBe(true)
    const html = renderToStaticMarkup(
      createElement(OrchestraHeaderButton, { count: 4, open: true, onToggle: () => {} })
    )
    expect(html).toContain('data-testid="orchestra-header-button"')
    expect(html).toContain('aria-pressed="true"')
    expect(html).toContain('orchestra.header.label')
    expect(html).toContain('>4<')
    expect(html).toContain('orchestra.header.hideHint')
  })
})

describe('the Orchestra list', () => {
  const props = (patch: Partial<OrchestraListViewProps> = {}): OrchestraListViewProps => ({
    loading: false,
    error: null,
    group: group(fixture()),
    members: views(fixture()),
    workspaceId: ALL_WORKSPACES,
    onWorkspaceChange: () => {},
    showArchived: false,
    onToggleArchived: () => {},
    onSelect: () => {},
    onRetry: () => {},
    ...patch,
  })
  const render = (patch: Partial<OrchestraListViewProps> = {}) => markup(createElement(OrchestraListView, props(patch)))

  it('lists members by bucket with counts, workspace, model and Agent Pool resource', () => {
    const html = render()
    const attention = html.indexOf('orchestra.bucket.attention')
    const working = html.indexOf('orchestra.bucket.working')
    const done = html.indexOf('orchestra.bucket.done')
    expect(attention).toBeGreaterThan(-1)
    expect(working).toBeGreaterThan(attention)
    expect(done).toBeGreaterThan(working)
    expect(html).toMatch(/orchestra\.bucket\.working · <span class="tabular-nums">2<\/span>/)
    expect(html).toContain('Version the photo URL')
    expect(html).toContain('atlas-api')
    expect(html).toContain('GPT-6')
    expect(html).toContain('Backend')
    expect(html.match(/data-testid="orchestra-member-row"/g)).toHaveLength(4)
    expect(html).toContain('orchestra.summary {"count":4,"workspaces":"orchestra.workspaceCount {\\"count\\":3}"}')
    // A filter, since the members are in more than one workspace.
    expect(html).toContain('orchestra.filterLabel')
  })

  it('hides archived members behind a toggle that names how many there are', () => {
    const hidden = render()
    expect(hidden).not.toContain('Earlier spike')
    expect(hidden).toContain('orchestra.showArchived {"count":1}')
    const shown = render({ showArchived: true })
    expect(shown).toContain('Earlier spike')
    expect(shown).toContain('orchestra.bucket.archived')
    expect(shown).toContain('orchestra.archivedTag')
    expect(shown).toContain('orchestra.hideArchived')
  })

  it('filters by workspace and drops a filter whose workspace left the group', () => {
    const web = render({ workspaceId: 'ws-web' })
    expect(web).toContain('Update avatar on the web')
    expect(web).not.toContain('Version the photo URL')
    const stale = render({ workspaceId: 'ws-gone' })
    expect(stale).toContain('Version the photo URL')
    const onlyArchived = render({ workspaceId: 'ws-web', members: views(fixture()).filter((item) => item.archived) })
    expect(onlyArchived).toContain('orchestra.allArchived')
  })

  it('has no filter for one workspace, an empty state, and loading and error states', () => {
    const single = [member({ conversationId: 'one' })]
    expect(render({ group: group(single), members: views(single) })).not.toContain('orchestra.filterLabel')
    const empty = render({ group: group([]), members: [] })
    expect(empty).toContain('data-testid="orchestra-empty"')
    expect(empty).toContain('orchestra.empty.title')
    expect(empty).toContain('orchestra.empty.hint')
    expect(render({ group: null, members: [], loading: true })).toContain('orchestra.loading')
    const failed = render({ group: null, members: [], error: 'Orchestra root conversation not found.' })
    expect(failed).toContain('orchestra.loadFailed {"error":"Orchestra root conversation not found."}')
    expect(failed).toContain('orchestra.retry')
  })
})

function repo(patch: Partial<RepoReview> = {}): RepoReview {
  return {
    linkName: '',
    repoTop: '',
    repo: null,
    branch: 'fix/avatar-cache',
    pr: null,
    diff: '',
    diffSource: 'local',
    checks: [],
    comments: [],
    ...patch,
  }
}

const DIFF = [
  'diff --git a/src/Avatar.tsx b/src/Avatar.tsx',
  'index 1111111..2222222 100644',
  '--- a/src/Avatar.tsx',
  '+++ b/src/Avatar.tsx',
  '@@ -1,2 +1,4 @@',
  '-const src = user.avatarUrl',
  '+const src = withVersion(',
  '+  user.avatarUrl, user.avatarVersion',
  '+)',
  ' return <img src={src} alt="" />',
].join('\n')

describe('member detail', () => {
  const props = (patch: Partial<OrchestraMemberDetailViewProps> = {}): OrchestraMemberDetailViewProps => ({
    member: views(fixture())[1],
    tab: 'summary',
    onTabChange: () => {},
    onBack: () => {},
    onOpen: () => {},
    detail: { kind: 'loading' },
    onRetryDetail: () => {},
    changes: { kind: 'loading' },
    onReloadChanges: () => {},
    ...patch,
  })
  const render = (patch: Partial<OrchestraMemberDetailViewProps> = {}) =>
    markup(createElement(OrchestraMemberDetailView, props(patch)))

  it('names the member, its state, workspace, branch and model, with a way back and to its conversation', () => {
    const html = render()
    expect(html).toContain('Version the photo URL')
    expect(html).toContain('orchestra.status.working')
    expect(html).toContain('atlas-api')
    expect(html).toContain('fix/avatar-version')
    expect(html).toContain('GPT-6')
    expect(html).toContain('Backend')
    expect(html).toContain('orchestra.member.backLabel')
    expect(html).toContain('data-testid="orchestra-open-conversation"')
    expect(html).toMatch(/role="tab" aria-selected="true"[^>]*>orchestra\.member\.summary/)
    expect(html).toContain('orchestra.member.loadingSummary')
  })

  it('shows the task and the latest answer, or says there is no answer yet', () => {
    const answered = render({
      detail: {
        kind: 'ready',
        value: {
          conversationId: 'api',
          task: 'Expose the photo version in the profile.',
          latestAnswer: 'Added the optional **avatarVersion** field.',
          latestAnswerAt: Date.now() - 120_000,
        },
      },
    })
    expect(answered).toContain('orchestra.member.task')
    expect(answered).toContain('Expose the photo version in the profile.')
    expect(answered).toContain('Added the optional **avatarVersion** field.')
    const silent = render({
      detail: {
        kind: 'ready',
        value: { conversationId: 'api', task: 'Task', latestAnswer: null, latestAnswerAt: null },
      },
    })
    expect(silent).toContain('orchestra.member.noAnswer')
    const failed = render({ detail: { kind: 'error', message: 'Dispatched conversation not found.' } })
    expect(failed).toContain('orchestra.member.summaryFailed {"error":"Dispatched conversation not found."}')
  })

  it('shows the changed files with their counts and diff', () => {
    const data: MultiReviewData = { repos: [repo({ diff: DIFF })] }
    expect(describeMemberChanges(data)).toMatchObject({
      kind: 'files',
      fileCount: 1,
      additions: 3,
      deletions: 1,
      repos: [{ files: [{ path: 'src/Avatar.tsx', additions: 3, deletions: 1 }] }],
    })
    const html = render({ tab: 'changes', changes: { kind: 'ready', value: data } })
    expect(html).toMatch(/role="tab" aria-selected="true"[^>]*>orchestra\.member\.changes/)
    expect(html).toContain('src/Avatar.tsx')
    expect(html).toContain('+3')
    expect(html).toContain('−1')
    expect(html).toContain('user.avatarVersion')
    expect(html).toContain('orchestra.member.diffLocal')
    // Git's header lines repeat the file name in its row: only hunks and code show.
    expect(html).not.toContain('index 1111111..2222222')
    expect(html).toContain('@@ -1,2 +1,4 @@')
  })

  it('says clearly when there is nothing to show: no workspace, no Git, no diff, or a failure', () => {
    expect(render({ tab: 'changes', changes: null })).toContain('orchestra.member.noWorkspaceChanges')
    expect(describeMemberChanges({ repos: [repo({ error: 'no-repo', branch: '' })] })).toEqual({ kind: 'no-git' })
    expect(
      render({ tab: 'changes', changes: { kind: 'ready', value: { repos: [repo({ error: 'no-repo' })] } } })
    ).toContain('orchestra.member.noGit')
    const empty = render({ tab: 'changes', changes: { kind: 'ready', value: { repos: [repo({ error: 'no-gh' })] } } })
    expect(empty).toContain('orchestra.member.noChangesBranch {"branch":"fix/avatar-cache"}')
    expect(describeMemberChanges({ repos: [repo({ diffSource: 'pr' })] })).toMatchObject({
      kind: 'empty',
      source: 'pr',
    })
    expect(render({ tab: 'changes', changes: { kind: 'error', message: 'offline' } })).toContain(
      'orchestra.member.changesFailed {"error":"offline"}'
    )
    expect(render({ tab: 'changes', changes: { kind: 'loading' } })).toContain('orchestra.member.loadingChanges')
  })

  it('keeps the repositories of a multi-repository member apart and skips those without changes', () => {
    const changes = describeMemberChanges({
      repos: [
        repo({ linkName: 'web', diff: DIFF }),
        repo({ linkName: 'api' }),
        repo({ linkName: 'docs', error: 'no-repo' }),
      ],
    })
    expect(changes).toMatchObject({ kind: 'files', repos: [{ name: 'web' }] })
  })
})

function entry(patch: Partial<OrchestraClosePreviewEntry> = {}): OrchestraClosePreviewEntry {
  return {
    conversationId: 'm-1',
    name: 'Update avatar on the web',
    workspaceId: 'ws-web',
    workspaceName: 'atlas-web',
    branch: 'fix/avatar-cache',
    archived: false,
    running: false,
    ownsWorktree: true,
    uncommittedChanges: false,
    unpublishedCommits: false,
    ...patch,
  }
}

const preview = (): OrchestraClosePreview => ({
  rootConversationId: 'root',
  root: entry({
    conversationId: 'root',
    name: 'Avatar sync',
    workspaceId: null,
    workspaceName: null,
    branch: null,
    ownsWorktree: false,
    uncommittedChanges: null,
    unpublishedCommits: null,
  }),
  members: [
    entry({ conversationId: 'web', running: true, uncommittedChanges: true }),
    entry({
      conversationId: 'api',
      name: 'Version the photo URL',
      workspaceId: 'ws-api',
      workspaceName: 'atlas-api',
      unpublishedCommits: true,
    }),
    // A shared worktree is not removed: its uncommitted changes are not at stake.
    entry({ conversationId: 'review', name: 'Review the fix', ownsWorktree: false, uncommittedChanges: true }),
    entry({ conversationId: 'old', name: 'Earlier spike', archived: true, ownsWorktree: false }),
  ],
})

describe('the close dialog model', () => {
  const kinds = (model: ReturnType<typeof buildCloseModel>, id: string) =>
    model.entries.find((item) => item.entry.conversationId === id)?.warnings.map((warning) => warning.kind)

  it('starts by archiving everything, the root included, without discarding anything', () => {
    const model = buildCloseModel(preview(), defaultCloseSelection())
    expect(model.entries.map((item) => [item.entry.conversationId, item.isRoot, item.selected])).toEqual([
      ['root', true, true],
      ['web', false, true],
      ['api', false, true],
      ['review', false, true],
      ['old', false, true],
    ])
    expect(model.request).toEqual({
      rootConversationId: 'root',
      action: 'archive',
      keepConversationIds: [],
      discardUncommittedChanges: false,
    })
    expect(model.confirm).toEqual({ key: 'orchestra.close.confirmArchive', count: 5, destructive: false })
    expect(model.showDiscard).toBe(false)
    // Archiving stops a running turn; nothing is removed, so neither changes nor commits are at stake.
    expect(kinds(model, 'web')).toEqual(['running'])
    expect(kinds(model, 'api')).toEqual([])
  })

  it('warns while deleting about owned uncommitted changes and kept branches, and skips the first without consent', () => {
    const selection: CloseSelection = { ...defaultCloseSelection(), action: 'delete' }
    const model = buildCloseModel(preview(), selection)
    expect(kinds(model, 'web')).toEqual(['running', 'uncommittedSkipped'])
    expect(kinds(model, 'api')).toEqual(['unpublished'])
    expect(kinds(model, 'review')).toEqual([])
    expect(model.showDiscard).toBe(true)
    expect(model.uncommitted.map((item) => item.conversationId)).toEqual(['web'])
    expect(model.request.discardUncommittedChanges).toBe(false)
    expect(model.expectedClosedIds).toEqual(['root', 'api', 'review', 'old'])
    expect(model.confirm).toEqual({ key: 'orchestra.close.confirmDelete', count: 4, destructive: true })
  })

  it('sends the discard only with the explicit choice, while deleting a selected conversation that needs it', () => {
    const consent: CloseSelection = { action: 'delete', keep: new Set(), discard: true }
    const model = buildCloseModel(preview(), consent)
    expect(model.request.discardUncommittedChanges).toBe(true)
    expect(kinds(model, 'web')).toEqual(['running', 'uncommittedDiscarded'])
    expect(model.confirm.count).toBe(5)
    // The choice means nothing once that conversation is kept, or when archiving.
    expect(buildCloseModel(preview(), toggleCloseEntry(consent, 'web')).request.discardUncommittedChanges).toBe(false)
    expect(buildCloseModel(preview(), toggleCloseEntry(consent, 'web')).showDiscard).toBe(false)
    expect(buildCloseModel(preview(), { ...consent, action: 'archive' }).request.discardUncommittedChanges).toBe(false)
  })

  it('keeps unchecked conversations, the root included, and cannot confirm with nothing to close', () => {
    let selection = toggleCloseEntry(defaultCloseSelection(), 'root')
    selection = toggleCloseEntry(selection, 'old')
    const model = buildCloseModel(preview(), selection)
    expect(model.request.keepConversationIds).toEqual(['root', 'old'])
    expect(model.entries.find((item) => item.entry.conversationId === 'root')).toMatchObject({
      selected: false,
      warnings: [],
    })
    expect(model.confirm.count).toBe(3)
    expect(toggleCloseEntry(selection, 'old').keep.has('old')).toBe(false)

    const none = ['root', 'web', 'api', 'review', 'old'].reduce(toggleCloseEntry, defaultCloseSelection())
    expect(buildCloseModel(preview(), none)).toMatchObject({ canConfirm: false, confirm: { count: 0 } })
    // Deleting only the conversation it would refuse closes nothing either.
    const onlyWeb = ['root', 'api', 'review', 'old'].reduce(toggleCloseEntry, {
      ...defaultCloseSelection(),
      action: 'delete' as const,
    })
    expect(buildCloseModel(preview(), onlyWeb)).toMatchObject({ canConfirm: false, showDiscard: true })
  })

  it('renders the choices: the discard checkbox only while deleting such a conversation, unchecked', () => {
    const render = (selection: CloseSelection) =>
      markup(
        createElement(OrchestraCloseForm, {
          model: buildCloseModel(preview(), selection),
          selection,
          busy: false,
          onToggle: () => {},
          onAction: () => {},
          onDiscard: () => {},
        })
      )
    const archive = render(defaultCloseSelection())
    expect(archive).toContain('orchestra.close.thisChat')
    expect(archive.match(/data-testid="orchestra-close-entry"/g)).toHaveLength(5)
    expect(archive).toContain('orchestra.close.archivedTag')
    expect(archive).toContain('data-warning="running"')
    expect(archive).not.toContain('orchestra-close-discard')
    expect(archive).toContain('name="orchestra-close-action" checked="" value="archive"')

    const remove = render({ ...defaultCloseSelection(), action: 'delete' })
    expect(remove).toContain('data-warning="uncommittedSkipped"')
    expect(remove).toContain('data-warning="unpublished"')
    expect(remove).toContain('data-testid="orchestra-close-discard"')
    expect(remove).toContain('orchestra.close.discardOff {"count":1}')
    expect(remove).not.toMatch(/class="accent-destructive[^"]*" checked=""/)
  })
})

describe('the close result toast', () => {
  const names = new Map([
    ['web', 'Update avatar on the web'],
    ['api', 'Version the photo URL'],
  ])
  const result = (patch: Partial<OrchestraCloseResult> = {}): OrchestraCloseResult => ({
    action: 'archive',
    closed: ['api', 'root'],
    kept: [],
    failed: [],
    preservedBranches: [],
    ...patch,
  })

  it('says what closed', () => {
    expect(closeResultToast(result(), names, t)).toEqual({
      tone: 'ok',
      icon: 'check',
      title: 'orchestra.close.result.archived {"count":2}',
    })
    expect(closeResultToast(result({ action: 'delete' }), names, t)).toMatchObject({
      icon: 'trash',
      title: 'orchestra.close.result.deleted {"count":2}',
    })
  })

  it('names what did not close and why, and the branches kept for their commits', () => {
    const toast = closeResultToast(
      result({
        action: 'delete',
        failed: [
          { conversationId: 'web', error: 'uncommitted-changes', message: 'Uncommitted changes.' },
          { conversationId: 'gone', error: 'failed', message: 'disk full' },
        ],
        preservedBranches: [{ conversationId: 'api', workspaceId: 'ws-api', branch: 'fix/avatar-version' }],
      }),
      names,
      t
    )
    expect(toast.tone).toBe('warn')
    expect(toast.icon).toBe('alert')
    expect(toast.description).toContain('Update avatar on the web')
    expect(toast.description).toContain('orchestra.close.reason.uncommitted-changes')
    expect(toast.description).toContain('orchestra.close.reason.failed')
    expect(toast.description).toContain('disk full')
    expect(toast.description).toContain('gone')
    expect(toast.description).toContain('orchestra.close.result.preserved {"count":1,"list":"fix/avatar-version"}')
    expect(toast.durationMs).toBeGreaterThan(7000)
  })

  it('reports an error when nothing closed', () => {
    const toast = closeResultToast(
      result({ closed: [], failed: [{ conversationId: 'web', error: 'not-member', message: '' }] }),
      names,
      t
    )
    expect(toast).toMatchObject({ tone: 'error', title: 'orchestra.close.result.nothing' })
  })
})
