import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { app, net } from 'electron'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { closeDb, freshDb } from '../helpers/db'
import { makeConversation, makeStandaloneConversation, makeWorkspace } from '../helpers/factories'
import { createTestRegistrar } from './ipc-registrar-test-utils'
import { createDefaultMaestroConfig } from '../../src/shared/maestro'
import { remoteChannelRefusal } from '../../src/shared/host-channels'
import {
  type OrchestraCloseResult,
  orchestraBucket,
  ORCHESTRA_DETAIL_MAX_CHARS,
  summarizeOrchestraStatus,
} from '../../src/shared/orchestra'
import { upsertChatMessage } from '../../src/main/chat/chat-store'
import { getModelMeta } from '../../src/main/chat/model-meta'
import { reserveConversationDispatch, transitionConversationDispatch } from '../../src/main/conversation-dispatch-store'
import {
  closeOrchestra,
  getOrchestraClosePreview,
  getOrchestraGroup,
  getOrchestraMemberDetail,
} from '../../src/main/orchestra-service'
import { createSiblingConversation } from '../../src/main/workspace-service'
import { registerOrchestraIpc } from '../../src/main/orchestra-ipc'
import { setOrchestraListener } from '../../src/main/store/orchestra-events'
import {
  deleteConversation,
  getConversation,
  insertConvRepos,
  renameConversation,
  setConversationArchived,
  upsertMaestroSwarmTask,
  type Conversation,
  type ProjectConversation,
  type Workspace,
} from '../../src/main/store'

vi.mock('../../src/main/floating-manager', () => ({ disposeConversation: vi.fn() }))
vi.mock('../../src/main/popup-manager', () => ({ disposeConversation: vi.fn() }))
vi.mock('../../src/main/drawer-manager', () => ({ disposeConversation: vi.fn() }))
vi.mock('../../src/main/notes/notes-service', () => ({ unwatchNotes: vi.fn() }))
vi.mock('../../src/main/selection-bridge', () => ({ unwatchConversation: vi.fn() }))
vi.mock('../../src/main/plan-broker', () => ({ clearPlan: vi.fn() }))
vi.mock('../../src/main/remote-host/server/computers-registry', () => ({ serverComputers: () => null }))
vi.mock('../../src/main/process-ownership/conversation-processes', () => ({
  stopConversationProcesses: vi.fn(async () => ({ ok: true, terminalsExited: true, survivors: [] })),
}))
vi.mock('../../src/main/turn-snapshots/maintenance', () => ({ scheduleTurnSnapshotCleanup: vi.fn() }))
vi.mock('../../src/main/memory/index', () => ({}))
vi.mock('../../src/main/chat/codex-subscription/lifecycle', () => ({ deleteCodexThreadForConversation: vi.fn() }))
vi.mock('../../src/main/chat/github-copilot/lifecycle', () => ({ deleteGitHubCopilotSessionForConversation: vi.fn() }))
vi.mock('../../src/main/chat/cursor-subscription/lifecycle', () => ({ deleteCursorAgentForConversation: vi.fn() }))
vi.mock('../../src/main/chat/antigravity-subscription/lifecycle', () => ({
  deleteAntigravitySessionForConversation: vi.fn(),
}))
vi.mock('../../src/main/chat/claude-agent-sdk/lifecycle', () => ({ deleteClaudeSessionForConversation: vi.fn() }))

let directory: string
let workspace: Workspace
let root: Conversation
const stopChat = vi.fn<(id: string) => Promise<void>>()
const deps = { stopChat }
const changed = vi.fn()

beforeEach(() => {
  freshDb()
  directory = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'orchestra-')))
  workspace = makeWorkspace({ path: path.join(directory, 'repo') })
  root = makeStandaloneConversation()
  stopChat.mockReset().mockResolvedValue(undefined)
  changed.mockClear()
  setOrchestraListener(changed)
})

afterEach(() => {
  setOrchestraListener(undefined)
  vi.restoreAllMocks()
  closeDb()
  rmSync(directory, { recursive: true, force: true })
})

function link(source: Conversation, destination: Conversation, prompt = 'Task body') {
  const dispatchId = 'dispatch-' + destination.id
  reserveConversationDispatch({
    dispatchId,
    sourceConversationId: source.id,
    originKey: 'message:task',
    requestKey: destination.id,
    kind: 'task',
    fingerprint: 'fp',
    title: 'Task title',
    prompt,
    placement: source.cwd === destination.cwd ? 'shared' : 'worktree',
    settings: { providerId: 'before', modelId: 'before', reasoning: 'off', fastMode: false },
    inherited: [],
    sourceRef: null,
    workspaceId: destination.workspaceId ?? workspace.id,
    conversationId: destination.id,
    conversationName: destination.name,
    branch: destination.branch,
    baseRevision: null,
    reportBack: true,
  })
  return dispatchId
}

function request(action: 'delete' | 'archive', keepConversationIds: string[] = []) {
  return { rootConversationId: root.id, action, keepConversationIds, discardUncommittedChanges: false }
}

describe('Orchestra membership and reads', () => {
  it('joins across workspaces, including archived descendants, with current selections and agent labels', async () => {
    vi.spyOn(net, 'fetch').mockResolvedValue(
      Response.json({
        vendor: { models: { current: { name: 'Model label', limit: { context: 8000 } } } },
      })
    )
    const other = makeWorkspace()
    const config = createDefaultMaestroConfig()
    config.pool[0].label = 'Custom pool label'
    const first = makeConversation(workspace.id, {
      createdAt: 1,
      experience: 'maestro',
      uiPrefs: {
        maestro: { config },
        chat: {
          providerId: 'vendor',
          modelId: 'current',
          mode: 'plan',
          reasoning: 'high',
          fastMode: true,
          dispatchAgent: { id: 'custom', label: 'Saved label' },
        },
      },
    })
    const last = makeConversation(workspace.id, { createdAt: 3 })
    const second = makeConversation(other.id, { createdAt: 2, archived: 1, uiPrefs: { chat: { modelId: 'missing' } } })
    link(root, first)
    link(root, last)
    transitionConversationDispatch(link(first, second), ['reserved'], 'started')
    upsertMaestroSwarmTask({
      orchestratorConversationId: first.id,
      key: 'worker',
      title: 'worker',
      resourceId: config.pool[0].id,
      dependsOn: [],
      conversationId: second.id,
      branch: null,
      baseCommit: null,
      implementMode: null,
      phase: 'implementing',
      changesReason: null,
      reviewRound: 0,
      note: null,
      mergedCommit: null,
      createdAt: 1,
      updatedAt: 1,
    })
    for (const phase of ['discarded', 'deleted'] as const) {
      const excluded = makeConversation(workspace.id)
      transitionConversationDispatch(link(root, excluded), ['reserved'], phase)
      link(excluded, makeConversation(workspace.id))
    }
    link(root, { ...last, id: 'unallocated' })
    // Labels come from the catalog already in memory (see chat-model-meta.test.ts); load it first.
    await getModelMeta('current')
    const group = getOrchestraGroup(root.id)
    expect(group.rootName).toBe(root.name)
    expect(group.members.map((m) => m.conversationId)).toEqual([first.id, second.id, last.id])
    expect(group.members[0]).toMatchObject({
      depth: 1,
      sourceConversationId: root.id,
      modelId: 'current',
      providerId: 'vendor',
      modelLabel: 'Model label',
      chatMode: 'plan',
      reasoning: 'high',
      fastMode: true,
      agentResourceId: 'custom',
      agentResourceLabel: 'Saved label',
    })
    expect(group.members[1]).toMatchObject({
      depth: 2,
      sourceConversationId: first.id,
      modelLabel: 'missing',
      archived: true,
      taskTitle: 'Task title',
      dispatchPhase: 'started',
      reportBack: true,
      agentResourceId: config.pool[0].id,
      agentResourceLabel: 'Custom pool label',
    })
    expect(group.workspaces).toEqual([
      { workspaceId: workspace.id, name: workspace.name, memberCount: 2 },
      { workspaceId: other.id, name: other.name, memberCount: 1 },
    ])
    expect(() => getOrchestraGroup('unknown')).toThrow(/root conversation not found/)
  })

  it('bounds depth and never includes or repeats the seed of a cycle', async () => {
    let source = root
    for (let i = 1; i <= 34; i++) {
      const next = makeConversation(workspace.id)
      link(source, next)
      source = next
    }
    expect((await getOrchestraGroup(root.id)).members.map((m) => m.depth)).toEqual(
      Array.from({ length: 32 }, (_, i) => i + 1)
    )
    const cycle = makeConversation(workspace.id)
    const other = makeConversation(workspace.id)
    link(cycle, other)
    link(other, cycle)
    expect((await getOrchestraGroup(cycle.id)).members.map((item) => item.conversationId)).toEqual([other.id])
  })

  it('returns only the latest visible answer and its timestamp, bounding both fields', () => {
    const worker = makeConversation(workspace.id)
    const long = 'x'.repeat(ORCHESTRA_DETAIL_MAX_CHARS)
    link(root, worker, long + 'hidden')
    expect(getOrchestraMemberDetail(worker.id)).toMatchObject({ task: long, latestAnswer: null, latestAnswerAt: null })
    for (const [i, text] of ['early', long + 'overflow', 'hidden', 'question'].entries()) {
      upsertChatMessage({
        id: String(i),
        conversationId: worker.id,
        role: i === 3 ? 'user' : 'assistant',
        createdAt: i + 10,
        parts: [{ type: 'text', id: String(i), text }],
        internal: i === 2,
      })
    }
    expect(getOrchestraMemberDetail(worker.id)).toMatchObject({ task: long, latestAnswer: long, latestAnswerAt: 11 })
    expect(() => getOrchestraMemberDetail(root.id)).toThrow(/Dispatched/)
  })

  it('notifies intermediate and top roots for journal and lifecycle changes, including before links disappear', () => {
    const parent = makeConversation(workspace.id)
    const member = makeConversation(workspace.id)
    link(root, parent)
    const dispatchId = link(parent, member)
    expect(changed).toHaveBeenLastCalledWith({ rootConversationIds: [parent.id, root.id] })
    transitionConversationDispatch(dispatchId, ['reserved'], 'prepared')
    expect(changed).toHaveBeenCalledTimes(3)
    renameConversation(member.id, 'Renamed')
    setConversationArchived(member.id, true)
    setConversationArchived(member.id, false)
    deleteConversation(member.id)
    expect(changed.mock.calls.slice(3)).toEqual(
      Array(4).fill([{ rootConversationIds: [member.id, parent.id, root.id] }])
    )
  })

  it('uses attention before work and work before completed statuses', () => {
    expect(orchestraBucket('idle', { pendingPlan: true })).toBe('attention')
    expect(orchestraBucket('ready', { dispatchPhase: 'start-failed' })).toBe('attention')
    expect(orchestraBucket('asking')).toBe('attention')
    expect(orchestraBucket('idle', { dispatchPhase: 'starting' })).toBe('working')
    expect(orchestraBucket('working')).toBe('working')
    expect(orchestraBucket('ready')).toBe('done')
    expect(summarizeOrchestraStatus(['idle', 'ready', 'working', 'error', 'waiting'])).toBe('waiting')
    expect(summarizeOrchestraStatus(['working', 'ready'])).toBe('working')
    expect(summarizeOrchestraStatus([])).toBe('idle')
  })
})

function git(cwd: string, ...args: string[]) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

function addWorktree(ws: Workspace, branch: string) {
  const cwd = path.join(directory, branch)
  git(directory, 'init', '-b', 'main', ws.path)
  git(ws.path, 'config', 'user.name', 'Test')
  git(ws.path, 'config', 'user.email', 'test@example.test')
  git(ws.path, 'commit', '--allow-empty', '-m', 'base')
  git(ws.path, 'worktree', 'add', '-b', branch, cwd)
  return { workspaceId: ws.id, branch, worktreePath: cwd, repoTop: ws.path, base: 'main', linkName: branch }
}

function checkout(ws = workspace, branch = 'task'): ProjectConversation {
  const tree = addWorktree(ws, branch)
  const worker = makeConversation(ws.id, { cwd: tree.worktreePath, branch })
  link(root, worker)
  return worker
}

describe('Orchestra close', () => {
  it('registers guarded mutations only, validates input and never acts on renderer-supplied extras', async () => {
    const { reg, handles, mhandles } = createTestRegistrar()
    registerOrchestraIpc(reg, deps, () => false)
    expect([...handles.keys()]).toEqual(['orchestra:get', 'orchestra:member-detail', 'orchestra:close-preview'])
    expect([...mhandles.keys()]).toEqual(['orchestra:close'])
    for (const channel of [...handles.keys(), ...mhandles.keys()]) expect(remoteChannelRefusal(channel)).toBeNull()
    const outsider = makeConversation(workspace.id)
    const invoke = (input: unknown) => mhandles.get('orchestra:close')!({} as never, input)
    for (const field of [
      { action: 'destroy' },
      { discardUncommittedChanges: 'true' },
      { rootConversationId: '../x' },
      { keepConversationIds: [123] },
      { conversationIds: [outsider.id] },
    ]) {
      await expect(invoke({ ...request('archive'), ...field })).rejects.toThrow()
    }
    expect(stopChat).not.toHaveBeenCalled()
    await expect(invoke(request('archive', [outsider.id]))).resolves.toMatchObject({ closed: [root.id], kept: [] })
    expect(getConversation(outsider.id)?.archived).toBe(0)
  })

  it('refuses to archive when the turn remains active after stopping', async () => {
    const { reg, mhandles } = createTestRegistrar()
    registerOrchestraIpc(reg, deps, () => true)
    await expect(mhandles.get('orchestra:close')!({} as never, request('archive'))).resolves.toMatchObject({
      closed: [],
      failed: [{ conversationId: root.id, error: 'failed' }],
    })
    expect(getConversation(root.id)?.archived).toBe(0)
  })

  it('deletes the root without stopping or removing a kept child or its worktree', async () => {
    root = makeConversation(workspace.id, { mode: 'local' })
    const child = checkout()
    const result = await closeOrchestra(request('delete', [child.id]), deps)
    expect(result).toMatchObject({ closed: [root.id], kept: [child.id], failed: [] })
    expect(stopChat.mock.calls.flat()).toEqual([root.id])
    expect(getConversation(child.id)).toBeDefined()
    expect(existsSync(child.cwd)).toBe(true)
    expect(getConversation(root.id)).toBeUndefined()
    expect(changed).toHaveBeenLastCalledWith({ rootConversationIds: [root.id] })
  })

  it('stops and archives deepest first, isolating errors and keeping a selected member', async () => {
    const parent = makeConversation(workspace.id)
    const child = makeConversation(workspace.id)
    const kept = makeConversation(workspace.id)
    link(root, parent)
    link(parent, child)
    link(root, kept)
    stopChat.mockImplementation(async (id) => {
      expect(getConversation(id)?.archived).toBe(0)
      if (id === child.id) throw new Error('Stop failed')
    })
    const result = await closeOrchestra(request('archive', [kept.id]), deps)
    expect(stopChat.mock.calls.flat()).toEqual([child.id, parent.id, root.id])
    expect(result).toMatchObject({
      closed: [parent.id, root.id],
      kept: [kept.id],
      failed: [{ conversationId: child.id, error: 'failed', message: 'Stop failed' }],
    })
    expect(getConversation(kept.id)?.archived).toBe(0)
    expect(getConversation(root.id)?.archived).toBe(1)
    expect(changed).toHaveBeenLastCalledWith({ rootConversationIds: [root.id] })
  })

  it('checks again after preview, refuses dirty work before stopping, then preserves unpublished commits on discard', async () => {
    const worker = checkout()
    git(worker.cwd, 'commit', '--allow-empty', '-m', 'local')
    const sha = git(worker.cwd, 'rev-parse', 'HEAD')
    const preview = await getOrchestraClosePreview(root.id, (id) => id === worker.id)
    expect(preview.root).toMatchObject({
      running: false,
      ownsWorktree: false,
      uncommittedChanges: null,
      unpublishedCommits: null,
    })
    expect(preview.members[0]).toMatchObject({
      running: true,
      ownsWorktree: true,
      uncommittedChanges: false,
      unpublishedCommits: true,
    })
    writeFileSync(path.join(worker.cwd, 'work'), 'local')
    expect((await getOrchestraClosePreview(root.id, () => false)).members[0].uncommittedChanges).toBe(true)
    const input = request('delete', [root.id])
    expect(await closeOrchestra(input, deps)).toMatchObject({
      closed: [],
      kept: [root.id],
      failed: [{ conversationId: worker.id, error: 'uncommitted-changes' }],
    })
    expect(stopChat).not.toHaveBeenCalled()
    expect(existsSync(worker.cwd)).toBe(true)
    const result = await closeOrchestra({ ...input, discardUncommittedChanges: true }, deps)
    expect(result).toMatchObject({
      closed: [worker.id],
      failed: [],
      preservedBranches: [{ conversationId: worker.id, workspaceId: workspace.id, branch: worker.branch }],
    })
    expect(existsSync(worker.cwd)).toBe(false)
    expect(git(workspace.path, 'rev-parse', worker.branch)).toBe(sha)
    expect(getConversation(worker.id)).toBeUndefined()
    expect(getConversation(root.id)).toBeDefined()
  })

  it('refuses a late edit made during shutdown and fails closed on an inaccessible checkout', async () => {
    const worker = checkout()
    const missing = makeConversation(workspace.id)
    link(root, missing)
    stopChat.mockImplementationOnce(async () => writeFileSync(path.join(worker.cwd, 'late'), 'data'))
    const result = await closeOrchestra(request('delete', [root.id]), deps)
    expect(result.failed).toMatchObject([
      { conversationId: worker.id, error: 'uncommitted-changes' },
      { conversationId: missing.id, error: 'failed' },
    ])
    expect(getConversation(worker.id)).toBeDefined()
    expect(existsSync(path.join(worker.cwd, 'late'))).toBe(true)
  })

  it('checks every repository before cleanup and preserves unpublished secondary branches', async () => {
    vi.spyOn(app, 'getPath').mockReturnValue(directory)
    const other = makeWorkspace({ path: path.join(directory, 'other') })
    const a = addWorktree(workspace, 'first')
    const b = addWorktree(other, 'second')
    root = makeConversation(workspace.id, { isMulti: 1, branch: a.branch })
    insertConvRepos(root.id, [a, b])
    git(b.worktreePath, 'commit', '--allow-empty', '-m', 'secondary')
    writeFileSync(path.join(b.worktreePath, 'dirty'), 'change')
    const preview = await getOrchestraClosePreview(root.id, () => false)
    expect(preview.root).toMatchObject({ ownsWorktree: true, uncommittedChanges: true, unpublishedCommits: true })
    expect((await closeOrchestra(request('delete'), deps)).failed[0].error).toBe('uncommitted-changes')
    expect(existsSync(a.worktreePath)).toBe(true)
    const result = await closeOrchestra({ ...request('delete'), discardUncommittedChanges: true }, deps)
    expect(result).toMatchObject({
      closed: [root.id],
      failed: [],
      preservedBranches: [{ conversationId: root.id, workspaceId: other.id, branch: b.branch }],
    })
    expect(git(workspace.path, 'branch', '--list', a.branch)).toBe('')
    expect(git(other.path, 'branch', '--list', b.branch)).toContain(b.branch)
  })

  it('blocks a concurrent sibling and overlapping close, then refuses a changed HEAD even on discard', async () => {
    const worker = checkout()
    const input = { ...request('delete', [root.id]), discardUncommittedChanges: true }
    let overlapping: OrchestraCloseResult | undefined
    let sibling: ProjectConversation | string | undefined
    stopChat.mockImplementationOnce(async () => {
      overlapping = await closeOrchestra(input, deps)
      sibling = await createSiblingConversation(worker.id).catch((error: Error) => error.message)
      git(worker.cwd, 'commit', '--allow-empty', '-m', 'concurrent')
    })
    const result = await closeOrchestra(input, deps)
    expect(overlapping).toMatchObject({ closed: [], failed: [{ conversationId: worker.id, error: 'failed' }] })
    expect(sibling).toMatch(/busy/)
    expect(result).toMatchObject({ closed: [], failed: [{ conversationId: worker.id, error: 'failed' }] })
    expect(git(worker.cwd, 'log', '-1', '--format=%s')).toBe('concurrent')
    expect(getConversation(worker.id)).toBeDefined()
  })

  it('revalidates membership after shutdown before deleting any data', async () => {
    const worker = checkout()
    stopChat.mockImplementationOnce(async () => {
      transitionConversationDispatch('dispatch-' + worker.id, ['reserved'], 'discarded')
    })
    expect(await closeOrchestra(request('delete', [root.id]), deps)).toMatchObject({
      closed: [],
      failed: [{ conversationId: worker.id, error: 'not-member' }],
    })
    expect(getConversation(worker.id)).toBeDefined()
    expect(existsSync(worker.cwd)).toBe(true)
  })

  it('skips conversations removed or detached from the group during another close', async () => {
    const first = makeConversation(workspace.id, { createdAt: 1 })
    const vanished = makeConversation(workspace.id, { createdAt: 2 })
    const detached = makeConversation(workspace.id, { createdAt: 3 })
    link(root, first)
    link(root, vanished)
    const dispatch = link(root, detached)
    stopChat.mockImplementationOnce(async () => {
      deleteConversation(vanished.id)
      transitionConversationDispatch(dispatch, ['reserved'], 'discarded')
    })
    expect(await closeOrchestra(request('archive'), deps)).toMatchObject({
      closed: [first.id, root.id],
      failed: [
        { conversationId: vanished.id, error: 'not-found' },
        { conversationId: detached.id, error: 'not-member' },
      ],
    })
    expect(stopChat.mock.calls.flat()).toEqual([first.id, root.id])
  })

  it('preserves a commit whose last remote-tracking ref disappears during shutdown', async () => {
    const worker = checkout()
    git(worker.cwd, 'commit', '--allow-empty', '-m', 'once published')
    const head = git(worker.cwd, 'rev-parse', 'HEAD')
    const remote = 'refs/remotes/origin/other'
    git(worker.cwd, 'update-ref', remote, head)
    stopChat.mockImplementationOnce(async () => {
      git(worker.cwd, 'update-ref', '-d', remote)
    })
    expect(await closeOrchestra(request('delete', [root.id]), deps)).toMatchObject({
      closed: [worker.id],
      preservedBranches: [{ conversationId: worker.id, workspaceId: workspace.id, branch: worker.branch }],
    })
    expect(git(workspace.path, 'rev-parse', worker.branch)).toBe(head)
  })

  function dirtySharedWorktree() {
    const { worktreePath: cwd, branch } = addWorktree(workspace, 'shared')
    root = makeConversation(workspace.id, { cwd, branch })
    const member = makeConversation(workspace.id, { cwd, branch })
    link(root, member)
    const file = path.join(cwd, 'draft')
    writeFileSync(file, 'unsaved work')
    return { member, file }
  }

  it('deletes a member and keeps changes in the worktree shared with its source', async () => {
    const { member, file } = dirtySharedWorktree()
    const preview = await getOrchestraClosePreview(root.id, () => false)
    expect(preview.members[0]).toMatchObject({ ownsWorktree: false, uncommittedChanges: true })
    expect(await closeOrchestra(request('delete', [root.id]), deps)).toMatchObject({
      closed: [member.id],
      kept: [root.id],
      failed: [],
    })
    expect(stopChat.mock.calls.flat()).toEqual([member.id])
    expect(getConversation(member.id)).toBeUndefined()
    expect(getConversation(root.id)?.cwd).toBe(root.cwd)
    expect(readFileSync(file, 'utf8')).toBe('unsaved work')
  })

  it('rechecks ownership and refuses the last owner of a dirty worktree when both close', async () => {
    const { member, file } = dirtySharedWorktree()
    expect(await closeOrchestra(request('delete'), deps)).toMatchObject({
      closed: [member.id],
      kept: [],
      failed: [{ conversationId: root.id, error: 'uncommitted-changes' }],
    })
    expect(stopChat.mock.calls.flat()).toEqual([member.id])
    expect(getConversation(member.id)).toBeUndefined()
    expect(getConversation(root.id)?.cwd).toBe(root.cwd)
    expect(readFileSync(file, 'utf8')).toBe('unsaved work')
  })

  it('applies consent to discard only to conversations that owned their worktree when the close started', async () => {
    const { member, file } = dirtySharedWorktree()
    const other = makeWorkspace({ path: path.join(directory, 'other') })
    const solo = checkout(other, 'solo')
    writeFileSync(path.join(solo.cwd, 'scratch'), 'discard me')
    const preview = await getOrchestraClosePreview(root.id, () => false)
    expect(preview.root).toMatchObject({ ownsWorktree: false, uncommittedChanges: true })
    expect(preview.members.find((entry) => entry.conversationId === solo.id)).toMatchObject({
      ownsWorktree: true,
      uncommittedChanges: true,
    })
    // The person consented for the solo worktree the dialog listed; the root only owns its worktree once the member
    // sharing it has closed, so its changes are never discarded under that consent.
    expect(await closeOrchestra({ ...request('delete'), discardUncommittedChanges: true }, deps)).toMatchObject({
      closed: expect.arrayContaining([member.id, solo.id]),
      failed: [{ conversationId: root.id, error: 'uncommitted-changes' }],
    })
    expect(existsSync(solo.cwd)).toBe(false)
    expect(getConversation(root.id)?.cwd).toBe(root.cwd)
    expect(readFileSync(file, 'utf8')).toBe('unsaved work')
  })

  it('keeps a shared worktree until the last sibling closes, then removes a remote-tracked branch', async () => {
    const worker = checkout()
    const sibling = makeConversation(workspace.id, { cwd: worker.cwd, branch: worker.branch, archived: 1 })
    git(worker.cwd, 'commit', '--allow-empty', '-m', 'published')
    git(worker.cwd, 'update-ref', 'refs/remotes/backup/other', 'HEAD')
    const preview = await getOrchestraClosePreview(root.id, () => false)
    expect(preview.members[0]).toMatchObject({ ownsWorktree: false, unpublishedCommits: false })
    expect((await closeOrchestra(request('delete', [root.id]), deps)).closed).toEqual([worker.id])
    expect(existsSync(worker.cwd)).toBe(true)
    root = sibling
    expect(await closeOrchestra(request('delete'), deps)).toMatchObject({
      closed: [sibling.id],
      failed: [],
      preservedBranches: [],
    })
    expect(existsSync(worker.cwd)).toBe(false)
    expect(git(workspace.path, 'branch', '--list', worker.branch)).toBe('')
  })
})
