import { createServer, type Server, type ServerResponse } from 'node:http'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { access } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { test, expect, _electron as electron, type ElectronApplication, type Page } from '@playwright/test'
import type { MaestroQueueItem, MaestroQueuePage, MaestroQueueView } from '../../src/shared/maestro-swarm'
import { removeTempDirEventually } from './helpers/temp-cleanup'

const desktop = fileURLToPath(new URL('../..', import.meta.url))
const shotsDir = path.join(desktop, 'test-results', 'maestro-swarm')

const ORCHESTRATOR_PROMPT = 'Run the swarm for tasks a and b.'
const WORKER_A_MARKER = 'SWARM-WORKER-A'
const WORKER_B_MARKER = 'SWARM-WORKER-B'
const REPORT_A_MARKER = 'REPORT-TASK-A'
const REPORT_B_MARKER = 'REPORT-TASK-B'

interface ModelRequest {
  lastUser: string
  tools: string[]
  toolResults: Record<string, string>
}

interface SwarmTask {
  key: string
  title: string
  resourceId: string | null
  conversationId: string | null
  branch: string | null
  phase: string
  mergedCommit: string | null
}

/** The worker's command, in the shell the `bash` tool runs: PowerShell on Windows, POSIX sh elsewhere. */
function workerCommit(file: string, content: string, message: string): string {
  const commit = `git -c user.name=E2E -c user.email=e2e@example.test commit -q -m '${message}'`
  return process.platform === 'win32'
    ? `Set-Content -Path ${file} -Value '${content}'; git add -A; ${commit}`
    : `printf '${content}\\n' > ${file} && git add -A && ${commit}`
}

/**
 * End-to-end coverage for the Maestro swarm lifecycle against a scripted OpenAI-compatible server:
 * - Maestro conversation on its own feature-branch worktree with a two-agent pool (`neon`, `hydro`) inheriting the
 *   orchestrator model.
 * - Orchestrator declares tasks via `swarm_update`, dispatches `a` (`neon`), `b` (`hydro`) and `c` (`settings`),
 *   expecting `c` to fail with the settings refusal, `a` and `b` to start without a confirmation prompt, and tasks to
 *   show `implementing` in-flight.
 * - Workers commit on their own branches via `bash` and report back, waking the orchestrator across two host turns.
 * - Orchestrator marks each task `reviewing` and merges each worker branch with `git merge --no-ff`; end-of-turn
 *   reconciliation marks both tasks `merged`, reflected in IPC, sidebar badges, the Maestro pill and the backstage panel.
 * - The reports never show in the conversation: one line counts them, and the last words of the finished work do show.
 */
test('runs a Maestro swarm end to end through dispatch, worker commits, review, and merge reconciliation', async () => {
  test.setTimeout(240_000)
  await access(path.join(desktop, 'out/main/index.js'))
  mkdirSync(shotsDir, { recursive: true })

  const root = mkdtempSync(path.join(os.tmpdir(), 'maestrly-maestro-swarm-'))
  const repository = path.join(root, 'repo')
  mkdirSync(repository)
  const git = (cwd: string, args: string[]) => execFileSync('git', args, { cwd, stdio: 'pipe' }).toString().trim()
  git(repository, ['init', '-q', '-b', 'main'])
  git(repository, ['config', 'user.name', 'E2E'])
  git(repository, ['config', 'user.email', 'e2e@example.test'])
  writeFileSync(path.join(repository, 'README.md'), '# maestro swarm fixture\n')
  git(repository, ['add', '-A'])
  git(repository, ['commit', '-q', '-m', 'fixture'])

  const requests: ModelRequest[] = []
  const branchByKey = new Map<string, string>()
  let providerId = ''
  let app: ElectronApplication | undefined
  let page!: Page
  let releaseWorkers!: () => void
  const workersReleased = new Promise<void>((resolve) => {
    releaseWorkers = resolve
  })

  const chunk = (res: ServerResponse, delta: unknown, finish: string | null = null) =>
    res.write(
      `data: ${JSON.stringify({
        id: 'maestro-swarm-fixture',
        object: 'chat.completion.chunk',
        created: 0,
        model: 'swarm-model',
        choices: [{ index: 0, delta, finish_reason: finish }],
      })}\n\n`
    )
  const end = (res: ServerResponse, text: string) => {
    chunk(res, { role: 'assistant', content: text })
    chunk(res, {}, 'stop')
    res.end('data: [DONE]\n\n')
  }
  const call = (res: ServerResponse, id: string, name: string, args: unknown) => {
    chunk(res, {
      role: 'assistant',
      tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: JSON.stringify(args) } }],
    })
    chunk(res, {}, 'tool_calls')
    res.end('data: [DONE]\n\n')
  }
  const text = (content: unknown): string =>
    typeof content === 'string'
      ? content
      : Array.isArray(content)
        ? content.map((part) => (typeof part?.text === 'string' ? part.text : '')).join('\n')
        : ''

  const captureBranches = (toolResults: Record<string, string>) => {
    const raw = toolResults['dispatch-1']
    if (!raw) return
    try {
      const parsed = JSON.parse(raw) as { items?: Array<{ requestKey?: string; branch?: string }> }
      for (const item of parsed.items ?? []) {
        if (item.requestKey && item.branch) branchByKey.set(item.requestKey, item.branch)
      }
    } catch {
      // Ignore malformed fixture payloads.
    }
  }

  const model: Server = createServer(async (req, res) => {
    if (req.url === '/v1/models') {
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ data: [{ id: 'swarm-model' }] }))
      return
    }
    if (req.url !== '/v1/chat/completions') {
      res.writeHead(404).end()
      return
    }
    let body = ''
    for await (const part of req) body += part
    const input = JSON.parse(body) as {
      messages: Array<{ role: string; content: unknown; tool_call_id?: string }>
      tools?: Array<{ function: { name: string } }>
    }
    const lastUser = text([...input.messages].reverse().find((message) => message.role === 'user')?.content)
    const toolResults = Object.fromEntries(
      input.messages
        .filter((message) => message.role === 'tool' && message.tool_call_id)
        .map((message) => [message.tool_call_id!, text(message.content)])
    )
    const tools = (input.tools ?? []).map((tool) => tool.function.name)
    requests.push({ lastUser, tools, toolResults })
    captureBranches(toolResults)
    res.setHeader('content-type', 'text/event-stream')
    const did = (id: string) => id in toolResults

    // Orchestrator turn 1: declare tasks a and b, then dispatch a (neon), b (hydro), and c (settings -> rejected).
    if (lastUser.includes(ORCHESTRATOR_PROMPT)) {
      if (!did('swarm-declare')) {
        return call(res, 'swarm-declare', 'swarm_update', {
          tasks: [
            { key: 'a', title: 'Task A · Neon', agent: 'neon' },
            { key: 'b', title: 'Task B · Hydro', agent: 'hydro' },
          ],
        })
      }
      if (!did('dispatch-1')) {
        return call(res, 'dispatch-1', 'start_conversations', {
          tasks: [
            {
              requestKey: 'a',
              title: 'Task A · Neon',
              prompt: `${WORKER_A_MARKER}: create neon.txt and commit it on your branch.`,
              agent: 'neon',
            },
            {
              requestKey: 'b',
              title: 'Task B · Hydro',
              prompt: `${WORKER_B_MARKER}: create hydro.txt and commit it on your branch.`,
              agent: 'hydro',
            },
            {
              requestKey: 'c',
              title: 'Task C · Rejected',
              prompt: 'This task passes settings and must fail in Maestro.',
              settings: { providerId, modelId: 'swarm-model' },
            },
          ],
        })
      }
      return end(res, 'Dispatched tasks a and b; task c was rejected.')
    }

    // Worker A: pause until mid-flight screenshot is captured, then create + commit neon.txt and report back.
    if (lastUser.includes(WORKER_A_MARKER)) {
      if (!did('worker-a-commit')) {
        await workersReleased
        return call(res, 'worker-a-commit', 'bash', {
          command: workerCommit('neon.txt', 'neon work', 'feat: task a'),
        })
      }
      return end(res, `${REPORT_A_MARKER}: created neon.txt and committed on branch.`)
    }

    // Worker B: pause until mid-flight screenshot is captured, then create + commit hydro.txt and report back.
    if (lastUser.includes(WORKER_B_MARKER)) {
      if (!did('worker-b-commit')) {
        await workersReleased
        return call(res, 'worker-b-commit', 'bash', {
          command: workerCommit('hydro.txt', 'hydro work', 'feat: task b'),
        })
      }
      return end(res, `${REPORT_B_MARKER}: created hydro.txt and committed on branch.`)
    }

    // Orchestrator wake-up turn(s) for Worker A and/or Worker B reports (individual or batched).
    if (lastUser.includes(REPORT_A_MARKER) || lastUser.includes(REPORT_B_MARKER)) {
      if (lastUser.includes(REPORT_A_MARKER)) {
        if (!did('review-a')) {
          return call(res, 'review-a', 'swarm_update', {
            tasks: [{ key: 'a', phase: 'reviewing' }],
          })
        }
        if (!did('merge-a')) {
          const branchA = branchByKey.get('a')
          if (!branchA) throw new Error('Missing branch for task a in start_conversations tool result')
          return call(res, 'merge-a', 'bash', {
            command: `git -c user.name=E2E -c user.email=e2e@example.test merge --no-ff ${branchA} -m 'merge: task a'`,
          })
        }
      }
      if (lastUser.includes(REPORT_B_MARKER)) {
        if (!did('review-b')) {
          return call(res, 'review-b', 'swarm_update', {
            tasks: [{ key: 'b', phase: 'reviewing' }],
          })
        }
        if (!did('merge-b')) {
          const branchB = branchByKey.get('b')
          if (!branchB) throw new Error('Missing branch for task b in start_conversations tool result')
          return call(res, 'merge-b', 'bash', {
            command: `git -c user.name=E2E -c user.email=e2e@example.test merge --no-ff ${branchB} -m 'merge: task b'`,
          })
        }
      }
      return end(res, 'Reviewed and merged reported task(s).')
    }

    end(res, 'OK')
  })

  const api = (name: string, ...args: unknown[]) =>
    page.evaluate(({ name, args }) => (window as any).api[name](...args), { name, args }) as Promise<any>
  const idle = (conversationId: string) =>
    expect.poll(async () => (await api('chatRuntime', conversationId)).streaming, { timeout: 60_000 }).toBe(false)
  const swarmTasks = (conversationId: string) => api('chatMaestroSwarmGet', conversationId) as Promise<SwarmTask[]>

  try {
    await new Promise<void>((resolve) => model.listen(0, '127.0.0.1', resolve))
    app = await electron.launch({
      args: [path.join(desktop, 'out/main/index.js')],
      env: {
        ...process.env,
        AGENTS_E2E: '1',
        AGENTS_CHANNEL: 'dev',
        AGENTS_INSTANCE: `maestro-swarm-${Date.now().toString(36)}`,
        AGENTS_USERDATA: path.join(root, 'profile'),
        AGENTS_LOCALE: 'en',
        ELECTRON_RENDERER_URL: '',
        OPENAI_API_KEY: '',
        ANTHROPIC_API_KEY: '',
      },
    })
    page = await app.firstWindow()
    await page.setViewportSize({ width: 1280, height: 800 })
    await page.waitForFunction(() => Boolean((window as any).api))
    await api('setOnboardingDone', true)

    const provider = await api('chatAddProvider', {
      name: 'Swarm fixture',
      kind: 'openai',
      key: 'fixture-key',
      baseURL: `http://127.0.0.1:${(model.address() as { port: number }).port}/v1`,
    })
    expect(provider.ok).toBe(true)
    providerId = provider.id
    await api('chatSetDefault', { providerId, modelId: 'swarm-model' })

    const workspace = await api('addWorkspace', repository)
    const maestro = await api('createConversation', {
      workspaceId: workspace.id,
      branch: 'feat/swarm',
      isNewBranch: true,
      mode: 'worktree',
      experience: 'maestro',
      name: 'Maestro Swarm',
    })
    expect(maestro.experience).toBe('maestro')
    expect(maestro.branch).toBe('feat/swarm')

    await api('chatSetSelection', maestro.id, { providerId, modelId: 'swarm-model' })
    await api('chatSetPermMode', maestro.id, 'full')
    const poolResult = await api('chatMaestroSetConversation', maestro.id, {
      version: 2,
      strategy: 'balanced',
      pool: [
        {
          id: 'neon',
          label: 'Neon',
          enabled: true,
          description: 'Neon implementation agent',
          mode: 'agent',
          specialties: ['frontend'],
          candidates: [],
        },
        {
          id: 'hydro',
          label: 'Hydro',
          enabled: true,
          description: 'Hydro implementation agent',
          mode: 'agent',
          specialties: ['backend'],
          candidates: [],
        },
      ],
    })
    expect(poolResult.ok).toBe(true)

    await page.reload()
    await page.waitForFunction(() => Boolean((window as any).api))
    await page.locator('li.conv-item', { hasText: 'Maestro Swarm' }).first().click()

    // Track whether any confirmation question ever appears during the run.
    let confirmationSaw = false
    const watchConfirmation = setInterval(() => {
      void page
        .getByTestId('question-composer')
        .isVisible()
        .then((visible) => {
          if (visible) confirmationSaw = true
        })
        .catch(() => undefined)
    }, 100)

    try {
      // 1. Send orchestrator prompt: declares a & b, dispatches a (neon), b (hydro), and c (settings).
      await page.locator('.chat-input[contenteditable="true"]:visible').fill(ORCHESTRATOR_PROMPT)
      await page.locator('button[title="Send"]:visible').click()
      await expect(page.getByText('Dispatched tasks a and b; task c was rejected.')).toBeVisible({ timeout: 60_000 })
      await idle(maestro.id)

      expect(confirmationSaw).toBe(false)
      await expect(page.getByTestId('question-composer')).toHaveCount(0)

      // Verify start_conversations tool result: c failed with settings message; a and b started.
      const dispatchRequest = requests.find((request) => 'dispatch-1' in request.toolResults)
      expect(dispatchRequest).toBeDefined()
      const dispatchPayload = JSON.parse(dispatchRequest!.toolResults['dispatch-1']) as {
        ok: boolean
        items: Array<{ requestKey: string; status: string; error?: string; branch?: string; conversationId?: string }>
      }
      const itemA = dispatchPayload.items.find((item) => item.requestKey === 'a')
      const itemB = dispatchPayload.items.find((item) => item.requestKey === 'b')
      const itemC = dispatchPayload.items.find((item) => item.requestKey === 'c')
      expect(itemA).toMatchObject({ status: 'started' })
      expect(itemA?.branch).toBeTruthy()
      expect(itemB).toMatchObject({ status: 'started' })
      expect(itemB?.branch).toBeTruthy()
      expect(itemC).toMatchObject({
        status: 'failed',
        error: 'settings are not accepted in Maestro; choose an Agent Pool resource with agent',
      })

      // 2. Mid-flight check while both workers are implementing: verify IPC + sidebar + pill, capture screenshot.
      await expect
        .poll(
          async () => {
            const tasks = await swarmTasks(maestro.id)
            return Object.fromEntries(tasks.map((task) => [task.key, task.phase]))
          },
          { timeout: 30_000 }
        )
        .toEqual({ a: 'implementing', b: 'implementing' })

      const dispatchFolder = page.locator(`[data-testid="sidebar-dispatch-folder"][data-dispatch-root="${maestro.id}"]`)
      await expect(dispatchFolder).toBeVisible({ timeout: 30_000 })
      const workerRowA = dispatchFolder.locator('li.conv-item', { hasText: 'Task A · Neon' })
      const workerRowB = dispatchFolder.locator('li.conv-item', { hasText: 'Task B · Hydro' })
      await expect(workerRowA.getByTestId('swarm-phase-badge')).toHaveText('implementing')
      await expect(workerRowB.getByTestId('swarm-phase-badge')).toHaveText('implementing')

      const pillButton = page.getByTestId('maestro-activity-pill')
      await expect(pillButton).toContainText(/Swarm\s*0\/2/)
      await pillButton.click()
      const panel = page.getByTestId('maestro-backstage-panel')
      // Nothing came back yet, so the panel opens on the tasks.
      await expect(panel.getByTestId('maestro-tasks-tab')).toHaveAttribute('aria-selected', 'true')
      await expect(panel.getByTestId('maestro-backstage-task')).toHaveCount(2)
      await expect(panel.getByRole('button', { name: 'Stop swarm' })).toBeVisible()
      await page.screenshot({ path: path.join(shotsDir, 'mid-flight.png') })

      // 3. Release workers so they commit on their branches and report back, waking the orchestrator.
      releaseWorkers()

      // 4. Wait for both tasks to reach phase 'merged' via IPC 'chat:maestro:swarm:get'.
      await expect
        .poll(
          async () => {
            const tasks = await swarmTasks(maestro.id)
            return Object.fromEntries(tasks.map((task) => [task.key, task.phase]))
          },
          { timeout: 90_000 }
        )
        .toEqual({ a: 'merged', b: 'merged' })

      await idle(maestro.id)
      if (itemA?.conversationId) await idle(itemA.conversationId)
      if (itemB?.conversationId) await idle(itemB.conversationId)

      const finalTasks = await swarmTasks(maestro.id)
      expect(finalTasks).toHaveLength(2)
      for (const key of ['a', 'b']) {
        const task = finalTasks.find((item) => item.key === key)
        expect(task).toMatchObject({ key, phase: 'merged' })
        expect(task?.mergedCommit).toBeTruthy()
      }

      // Verify both orchestrator wake-up turns ran swarm_update (reviewing) and git merge.
      const reviewA = requests.find((request) => 'review-a' in request.toolResults)
      const reviewB = requests.find((request) => 'review-b' in request.toolResults)
      expect(reviewA?.toolResults['review-a']).toContain('reviewing')
      expect(reviewB?.toolResults['review-b']).toContain('reviewing')
      expect(requests.some((request) => 'merge-a' in request.toolResults)).toBe(true)
      expect(requests.some((request) => 'merge-b' in request.toolResults)).toBe(true)

      // Each report wakes at most one orchestrator turn (individually: 3 requests each; batched: 5 requests total).
      // A result delivered twice would add an extra turn.
      const reportARequests = requests.filter((request) => request.lastUser.includes(REPORT_A_MARKER))
      const reportBRequests = requests.filter((request) => request.lastUser.includes(REPORT_B_MARKER))
      const batchedRequests = requests.filter(
        (request) => request.lastUser.includes(REPORT_A_MARKER) && request.lastUser.includes(REPORT_B_MARKER)
      )
      if (batchedRequests.length > 0) {
        expect(batchedRequests).toHaveLength(5)
        expect(reportARequests).toHaveLength(5)
        expect(reportBRequests).toHaveLength(5)
      } else {
        expect(reportARequests).toHaveLength(3)
        expect(reportBRequests).toHaveLength(3)
      }

      // Verify both worker commits actually merged into the Maestro feature branch worktree.
      expect(existsSync(path.join(maestro.cwd, 'neon.txt'))).toBe(true)
      expect(readFileSync(path.join(maestro.cwd, 'neon.txt'), 'utf8').trim()).toBe('neon work')
      expect(existsSync(path.join(maestro.cwd, 'hydro.txt'))).toBe(true)
      expect(readFileSync(path.join(maestro.cwd, 'hydro.txt'), 'utf8').trim()).toBe('hydro work')
      expect(confirmationSaw).toBe(false)

      // 5. Verify UI reflects merged badges in the sidebar and Swarm 2/2 in the Maestro pill.
      await expect(workerRowA.getByTestId('swarm-phase-badge')).toHaveAttribute('data-swarm-phase', 'merged')
      await expect(workerRowA.getByTestId('swarm-phase-badge')).toHaveText('merged')
      await expect(workerRowB.getByTestId('swarm-phase-badge')).toHaveAttribute('data-swarm-phase', 'merged')
      await expect(workerRowB.getByTestId('swarm-phase-badge')).toHaveText('merged')
      await expect(pillButton).toContainText(/Swarm\s*2\/2/)

      // 6. The conversation keeps one line of the returns and the last words of the work, never the reports.
      const chat = page.locator('.chat-msgs').first()
      await expect(chat.getByTestId('maestro-backstage-line').first()).toContainText('2 merged', { timeout: 15_000 })
      await expect(chat.getByText('Reviewed and merged reported task(s).')).toHaveCount(1)
      await expect(chat.getByText(REPORT_A_MARKER)).toHaveCount(0)
      await expect(chat.getByText(REPORT_B_MARKER)).toHaveCount(0)

      // 7. The panel has the swarm's progress, its tasks, and the returns with what was done about them.
      await expect(panel).toContainText('2/2 merged')
      await expect(panel.getByRole('button', { name: 'Stop swarm' })).toHaveCount(0)
      await panel.getByTestId('maestro-tasks-tab').click()
      for (const label of ['Task A · Neon', 'Task B · Hydro', 'neon', 'hydro']) await expect(panel).toContainText(label)
      await panel.getByTestId('maestro-activity-tab').click()
      const report = panel.getByTestId('maestro-backstage-return').first()
      await expect(report).toBeVisible()
      await report.getByRole('button', { name: /Show result/ }).click()
      await expect(panel.getByText(/REPORT-TASK-[AB]: created/).first()).toBeVisible()
      await page.screenshot({ path: path.join(shotsDir, 'backstage.png') })
    } finally {
      clearInterval(watchConfirmation)
    }
  } finally {
    releaseWorkers()
    await app?.close().catch(() => undefined)
    await new Promise<void>((resolve) => model.close(() => resolve()))
    await removeTempDirEventually(root)
  }
})

const QUEUE_DISPATCH_PROMPT = 'Dispatch queue tasks a, b, c, and d.'
const QUEUE_BUSY_PROMPT = 'Hold the orchestrator busy while workers return and merge task a.'
const QUEUE_WORKER_A = 'QUEUE-WORKER-A'
const QUEUE_WORKER_B = 'QUEUE-WORKER-B'
const QUEUE_WORKER_C = 'QUEUE-WORKER-C'
const QUEUE_WORKER_D = 'QUEUE-WORKER-D'
const QUEUE_REPORT_A = 'Task A · Merged — QUEUE-REPORT-A: committed task-a.txt on branch.'
const QUEUE_REPORT_B = 'Task B · Cancel — QUEUE-REPORT-B: cancelled return must never start.'
const QUEUE_REPORT_C = 'Task C · Batch 1 — QUEUE-REPORT-C: first return for resumed batch.'
const QUEUE_REPORT_D = 'Task D · Batch 2 — QUEUE-REPORT-D: second return for resumed batch.'

/**
 * Isolated end-to-end coverage for the Maestro return queue:
 * - A busy Maestro orchestrator receives four worker returns (tasks a, b, c, d) while holding a live turn.
 * - While busy, the queue is paused via the UI; the busy turn then merges task a so task a becomes `mergedPending`.
 * - Task b is selected via its queue item checkbox and cancelled; merged task a is dismissed via the queue UI.
 * - Electron restarts against the same isolated profile: pause state, pending queue (c, d), and history (a, b) survive
 *   restart with zero premature deliveries.
 * - Resuming via the UI delivers remaining tasks c and d exactly once in a single batched turn; cancelled and dismissed
 *   returns never start an orchestrator turn; final history reflects dismissed, cancelled, and batched delivered items.
 */
test('queues Maestro returns while busy, pauses, cancels, dismisses merged, survives restart, and delivers remaining once as a batch', async () => {
  test.setTimeout(240_000)
  await access(path.join(desktop, 'out/main/index.js'))
  mkdirSync(shotsDir, { recursive: true })

  const root = mkdtempSync(path.join(os.tmpdir(), 'maestrly-maestro-queue-'))
  const profileDir = path.join(root, 'profile')
  const repository = path.join(root, 'repo')
  mkdirSync(repository)
  const git = (cwd: string, args: string[]) => execFileSync('git', args, { cwd, stdio: 'pipe' }).toString().trim()
  git(repository, ['init', '-q', '-b', 'main'])
  git(repository, ['config', 'user.name', 'E2E'])
  git(repository, ['config', 'user.email', 'e2e@example.test'])
  writeFileSync(path.join(repository, 'README.md'), '# maestro queue fixture\n')
  git(repository, ['add', '-A'])
  git(repository, ['commit', '-q', '-m', 'fixture'])

  const runTag = Date.now().toString(36)
  const requests: ModelRequest[] = []
  const branchByKey = new Map<string, string>()
  let app: ElectronApplication | undefined
  let page!: Page

  let releaseWorkers!: () => void
  const workersReleased = new Promise<void>((resolve) => {
    releaseWorkers = resolve
  })

  let markBusyStarted!: () => void
  const busyTurnStarted = new Promise<void>((resolve) => {
    markBusyStarted = resolve
  })

  let releaseMergeA!: () => void
  const readyToMergeA = new Promise<void>((resolve) => {
    releaseMergeA = resolve
  })

  const chunk = (res: ServerResponse, delta: unknown, finish: string | null = null) =>
    res.write(
      `data: ${JSON.stringify({
        id: 'maestro-queue-fixture',
        object: 'chat.completion.chunk',
        created: 0,
        model: 'queue-model',
        choices: [{ index: 0, delta, finish_reason: finish }],
      })}\n\n`
    )
  const end = (res: ServerResponse, text: string) => {
    chunk(res, { role: 'assistant', content: text })
    chunk(res, {}, 'stop')
    res.end('data: [DONE]\n\n')
  }
  const call = (res: ServerResponse, id: string, name: string, args: unknown) => {
    chunk(res, {
      role: 'assistant',
      tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: JSON.stringify(args) } }],
    })
    chunk(res, {}, 'tool_calls')
    res.end('data: [DONE]\n\n')
  }
  const text = (content: unknown): string =>
    typeof content === 'string'
      ? content
      : Array.isArray(content)
        ? content.map((part) => (typeof part?.text === 'string' ? part.text : '')).join('\n')
        : ''

  const captureDispatch = (toolResults: Record<string, string>) => {
    const raw = toolResults['dispatch-queue']
    if (!raw) return
    try {
      const parsed = JSON.parse(raw) as { items?: Array<{ requestKey?: string; branch?: string }> }
      for (const item of parsed.items ?? []) {
        if (item.requestKey && item.branch) branchByKey.set(item.requestKey, item.branch)
      }
    } catch {
      // Ignore malformed fixture payloads.
    }
  }

  const model: Server = createServer(async (req, res) => {
    if (req.url === '/v1/models') {
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ data: [{ id: 'queue-model' }] }))
      return
    }
    if (req.url !== '/v1/chat/completions') {
      res.writeHead(404).end()
      return
    }
    let body = ''
    for await (const part of req) body += part
    const input = JSON.parse(body) as {
      messages: Array<{ role: string; content: unknown; tool_call_id?: string }>
      tools?: Array<{ function: { name: string } }>
    }
    const lastUser = text([...input.messages].reverse().find((message) => message.role === 'user')?.content)
    const toolResults = Object.fromEntries(
      input.messages
        .filter((message) => message.role === 'tool' && message.tool_call_id)
        .map((message) => [message.tool_call_id!, text(message.content)])
    )
    const tools = (input.tools ?? []).map((tool) => tool.function.name)
    requests.push({ lastUser, tools, toolResults })
    captureDispatch(toolResults)
    res.setHeader('content-type', 'text/event-stream')
    const did = (id: string) => id in toolResults

    // Orchestrator turn 1: declare and dispatch tasks a, b, c, d.
    if (lastUser.includes(QUEUE_DISPATCH_PROMPT)) {
      if (!did('queue-declare')) {
        return call(res, 'queue-declare', 'swarm_update', {
          tasks: [
            { key: 'a', title: 'Task A · Merged', agent: 'neon' },
            { key: 'b', title: 'Task B · Cancel', agent: 'hydro' },
            { key: 'c', title: 'Task C · Batch 1', agent: 'neon' },
            { key: 'd', title: 'Task D · Batch 2', agent: 'hydro' },
          ],
        })
      }
      if (!did('dispatch-queue')) {
        return call(res, 'dispatch-queue', 'start_conversations', {
          tasks: [
            {
              requestKey: 'a',
              title: 'Task A · Merged',
              prompt: `${QUEUE_WORKER_A}: commit task-a.txt on your branch and report back.`,
              agent: 'neon',
            },
            {
              requestKey: 'b',
              title: 'Task B · Cancel',
              prompt: `${QUEUE_WORKER_B}: complete work and report back.`,
              agent: 'hydro',
            },
            {
              requestKey: 'c',
              title: 'Task C · Batch 1',
              prompt: `${QUEUE_WORKER_C}: complete work and report back.`,
              agent: 'neon',
            },
            {
              requestKey: 'd',
              title: 'Task D · Batch 2',
              prompt: `${QUEUE_WORKER_D}: complete work and report back.`,
              agent: 'hydro',
            },
          ],
        })
      }
      return end(res, 'Dispatched queue tasks a, b, c, and d.')
    }

    // Orchestrator turn 2: stay busy while all 4 workers return and the user pauses the queue, then merge task a.
    if (lastUser.includes(QUEUE_BUSY_PROMPT)) {
      if (!did('merge-a-busy')) {
        res.flushHeaders()
        res.write(': keepalive\n\n')
        markBusyStarted()
        await readyToMergeA
        const branchA = branchByKey.get('a')
        if (!branchA) throw new Error('Missing branch for task a in start_conversations tool result')
        return call(res, 'merge-a-busy', 'bash', {
          command: `git -c user.name=E2E -c user.email=e2e@example.test merge --no-ff ${branchA} -m 'merge: task a'`,
        })
      }
      return end(res, 'Merged task a while holding the busy turn.')
    }

    // Worker A commits a real file so reconcileSwarmMerges marks task a merged after the orchestrator merges its branch.
    if (lastUser.includes(QUEUE_WORKER_A)) {
      if (!did('worker-a-commit')) {
        await workersReleased
        return call(res, 'worker-a-commit', 'bash', {
          command: workerCommit('task-a.txt', 'task a work', 'feat: queue task a'),
        })
      }
      return end(res, QUEUE_REPORT_A)
    }

    if (lastUser.includes(QUEUE_WORKER_B)) {
      await workersReleased
      return end(res, QUEUE_REPORT_B)
    }

    if (lastUser.includes(QUEUE_WORKER_C)) {
      await workersReleased
      return end(res, QUEUE_REPORT_C)
    }

    if (lastUser.includes(QUEUE_WORKER_D)) {
      await workersReleased
      return end(res, QUEUE_REPORT_D)
    }

    // Resumed batched return turn containing tasks c and d.
    if (lastUser.includes('QUEUE-REPORT-C') || lastUser.includes('QUEUE-REPORT-D')) {
      return end(res, 'Processed batched queue returns for c and d.')
    }

    end(res, 'OK')
  })

  const api = (name: string, ...args: unknown[]) =>
    page.evaluate(({ name, args }) => (window as any).api[name](...args), { name, args }) as Promise<any>
  const idle = (conversationId: string) =>
    expect.poll(async () => (await api('chatRuntime', conversationId)).streaming, { timeout: 60_000 }).toBe(false)
  const swarmTasks = (conversationId: string) => api('chatMaestroSwarmGet', conversationId) as Promise<SwarmTask[]>
  const queueGet = (conversationId: string, view: MaestroQueueView, cursor?: string | null, limit?: number) =>
    api('chatMaestroQueueGet', conversationId, view, cursor, limit) as Promise<MaestroQueuePage>

  const launchApp = async (attempt: number) => {
    app = await electron.launch({
      args: [path.join(desktop, 'out/main/index.js')],
      env: {
        ...process.env,
        AGENTS_E2E: '1',
        AGENTS_CHANNEL: 'dev',
        AGENTS_INSTANCE: `mq-${runTag}-${attempt}`,
        AGENTS_USERDATA: profileDir,
        AGENTS_LOCALE: 'en',
        ELECTRON_RENDERER_URL: '',
        OPENAI_API_KEY: '',
        ANTHROPIC_API_KEY: '',
      },
    })
    page = await app.firstWindow()
    await page.setViewportSize({ width: 1280, height: 800 })
    await page.waitForFunction(() => Boolean((window as any).api))
  }

  const openBackstage = async () => {
    await expect(page.getByTestId('maestro-activity-pill')).toBeVisible({ timeout: 30_000 })
    if (!(await page.getByTestId('maestro-backstage-panel').isVisible()))
      await page.getByTestId('maestro-activity-pill').click()
    await expect(page.getByTestId('maestro-backstage-panel')).toBeVisible()
  }

  try {
    await new Promise<void>((resolve) => model.listen(0, '127.0.0.1', resolve))
    await launchApp(1)
    await api('setOnboardingDone', true)

    const provider = await api('chatAddProvider', {
      name: 'Queue fixture',
      kind: 'openai',
      key: 'fixture-key',
      baseURL: `http://127.0.0.1:${(model.address() as { port: number }).port}/v1`,
    })
    expect(provider.ok).toBe(true)
    const providerId = provider.id as string
    await api('chatSetDefault', { providerId, modelId: 'queue-model' })

    const workspace = await api('addWorkspace', repository)
    const maestro = await api('createConversation', {
      workspaceId: workspace.id,
      branch: 'feat/queue',
      isNewBranch: true,
      mode: 'worktree',
      experience: 'maestro',
      name: 'Maestro Queue',
    })
    expect(maestro.experience).toBe('maestro')

    await api('chatSetSelection', maestro.id, { providerId, modelId: 'queue-model' })
    await api('chatSetPermMode', maestro.id, 'full')
    const poolResult = await api('chatMaestroSetConversation', maestro.id, {
      version: 2,
      strategy: 'balanced',
      pool: [
        {
          id: 'neon',
          label: 'Neon',
          enabled: true,
          description: 'Neon worker agent',
          mode: 'agent',
          specialties: ['frontend'],
          candidates: [],
        },
        {
          id: 'hydro',
          label: 'Hydro',
          enabled: true,
          description: 'Hydro worker agent',
          mode: 'agent',
          specialties: ['backend'],
          candidates: [],
        },
      ],
    })
    expect(poolResult.ok).toBe(true)

    await page.reload()
    await page.waitForFunction(() => Boolean((window as any).api))
    await page.locator('li.conv-item', { hasText: 'Maestro Queue' }).first().click()

    // 1. Dispatch 4 synthetic tasks while workers wait behind `workersReleased`.
    await page.locator('.chat-input[contenteditable="true"]:visible').fill(QUEUE_DISPATCH_PROMPT)
    await page.locator('button[title="Send"]:visible').click()
    await expect(page.getByText('Dispatched queue tasks a, b, c, and d.')).toBeVisible({ timeout: 60_000 })
    await idle(maestro.id)

    const dispatchRequest = requests.find((request) => 'dispatch-queue' in request.toolResults)
    expect(dispatchRequest).toBeDefined()
    const dispatchPayload = JSON.parse(dispatchRequest!.toolResults['dispatch-queue']) as {
      ok: boolean
      items: Array<{ requestKey: string; status: string; branch?: string; conversationId?: string }>
    }
    const workerIds = dispatchPayload.items
      .filter((item) => item.status === 'started' && item.conversationId)
      .map((item) => item.conversationId!)
    expect(workerIds).toHaveLength(4)

    await expect
      .poll(
        async () => {
          const tasks = await swarmTasks(maestro.id)
          return Object.fromEntries(tasks.map((task) => [task.key, task.phase]))
        },
        { timeout: 30_000 }
      )
      .toEqual({ a: 'implementing', b: 'implementing', c: 'implementing', d: 'implementing' })

    // 2. Make the Maestro orchestrator busy on a live turn, then release all 4 workers so their returns queue up.
    await page.locator('.chat-input[contenteditable="true"]:visible').fill(QUEUE_BUSY_PROMPT)
    await page.locator('button[title="Send"]:visible').click()
    await busyTurnStarted
    expect((await api('chatRuntime', maestro.id)).streaming).toBe(true)

    releaseWorkers()
    for (const workerId of workerIds) await idle(workerId)

    await expect
      .poll(
        async () => {
          const q = await queueGet(maestro.id, 'queue')
          return {
            paused: q.paused,
            pending: q.pending,
            keys: q.items.map((item) => item.taskKey).sort(),
            phases: [...new Set(q.items.map((item) => item.phase))],
          }
        },
        { timeout: 60_000 }
      )
      .toEqual({
        paused: false,
        pending: 4,
        keys: ['a', 'b', 'c', 'd'],
        phases: ['queued'],
      })

    // While the orchestrator is busy, none of the worker reports have woken a turn.
    expect(requests.filter((request) => request.lastUser.includes('QUEUE-REPORT-'))).toHaveLength(0)

    // 3. Open the Queue tab and pause the queue while the orchestrator is still busy.
    await openBackstage()
    await page.getByTestId('maestro-queue-tab').click()
    await expect(page.getByTestId('maestro-queue-item')).toHaveCount(4, { timeout: 15_000 })
    await page.getByTestId('maestro-queue-pause').click()
    await expect.poll(async () => (await queueGet(maestro.id, 'summary')).paused, { timeout: 15_000 }).toBe(true)
    await expect(page.getByTestId('maestro-queue-pause')).toContainText('Resume')

    // 4. Release the busy turn so it merges task a and finishes; queue remains paused and task a becomes mergedPending.
    releaseMergeA()
    await expect(page.getByText('Merged task a while holding the busy turn.')).toBeVisible({ timeout: 60_000 })
    await idle(maestro.id)

    await expect
      .poll(async () => swarmTasks(maestro.id).then((tasks) => tasks.find((task) => task.key === 'a')?.phase), {
        timeout: 30_000,
      })
      .toBe('merged')

    await expect
      .poll(
        async () => {
          const q = await queueGet(maestro.id, 'queue')
          return { paused: q.paused, pending: q.pending, mergedPending: q.mergedPending }
        },
        { timeout: 30_000 }
      )
      .toEqual({ paused: true, pending: 4, mergedPending: 1 })

    // Paused queue must not auto-drain after the busy turn ends.
    await page.waitForTimeout(500)
    expect(requests.filter((request) => request.lastUser.includes('QUEUE-REPORT-'))).toHaveLength(0)

    // 5. Select task b via its checkbox and cancel it.
    await openBackstage()
    await page.getByTestId('maestro-queue-tab').click()
    const itemB = page.getByTestId('maestro-queue-item').filter({ hasText: 'Task B · Cancel' })
    await expect(itemB).toBeVisible()
    await itemB.getByRole('checkbox').check()
    const cancelSelected = page.getByTestId('maestro-queue-cancel-selected')
    await expect(cancelSelected).toBeEnabled()
    await cancelSelected.click()

    await expect
      .poll(
        async () => {
          const q = await queueGet(maestro.id, 'queue')
          return {
            pending: q.pending,
            history: q.history,
            mergedPending: q.mergedPending,
            keys: q.items.map((item) => item.taskKey).sort(),
          }
        },
        { timeout: 15_000 }
      )
      .toEqual({ pending: 3, history: 1, mergedPending: 1, keys: ['a', 'c', 'd'] })

    // 6. Dismiss merged task a via the dismiss control and confirm in the ConfirmDialog.
    const dismissButton = page.getByTestId('maestro-queue-dismiss')
    await expect(dismissButton).toBeVisible()
    await dismissButton.click()
    const dismissDialog = page.getByRole('dialog', { name: 'Dismiss pending merged deliveries?' })
    await expect(dismissDialog).toBeVisible()
    await dismissDialog.getByRole('button', { name: 'Dismiss 1 item', exact: true }).click()
    await expect(dismissDialog).toHaveCount(0)

    await expect
      .poll(
        async () => {
          const q = await queueGet(maestro.id, 'queue')
          return {
            paused: q.paused,
            pending: q.pending,
            history: q.history,
            mergedPending: q.mergedPending,
            keys: q.items.map((item) => item.taskKey).sort(),
          }
        },
        { timeout: 15_000 }
      )
      .toEqual({ paused: true, pending: 2, history: 2, mergedPending: 0, keys: ['c', 'd'] })

    // History tab shows dismissed task a and cancelled task b prior to restart.
    await page.getByTestId('maestro-history-tab').click()
    await expect(page.getByTestId('maestro-queue-item')).toHaveCount(2, { timeout: 15_000 })
    await expect(page.getByTestId('maestro-queue-item').filter({ hasText: 'Task A · Merged' })).toBeVisible()
    await expect(page.getByTestId('maestro-queue-item').filter({ hasText: 'Task B · Cancel' })).toBeVisible()
    expect(requests.filter((request) => request.lastUser.includes('QUEUE-REPORT-'))).toHaveLength(0)

    // 7. Restart Electron against the same isolated profile; pause state and pending items must survive without draining.
    await app!.close()
    app = undefined

    await launchApp(2)
    await page.locator('li.conv-item', { hasText: 'Maestro Queue' }).first().click()

    // Allow startup reconcile + drain settle window to pass and confirm nothing drained while paused.
    await page.waitForTimeout(750)
    const afterRestart = await queueGet(maestro.id, 'queue')
    expect(afterRestart.paused).toBe(true)
    expect(afterRestart.pending).toBe(2)
    expect(afterRestart.mergedPending).toBe(0)
    expect(afterRestart.history).toBe(2)
    expect(afterRestart.items.map((item) => item.taskKey).sort()).toEqual(['c', 'd'])
    expect(requests.filter((request) => request.lastUser.includes('QUEUE-REPORT-'))).toHaveLength(0)

    // 8. Resume the queue via UI; remaining tasks c and d must deliver once in a single batched turn.
    await openBackstage()
    await page.getByTestId('maestro-queue-tab').click()
    await expect(page.getByTestId('maestro-queue-item')).toHaveCount(2, { timeout: 15_000 })
    await expect(page.getByTestId('maestro-queue-pause')).toContainText('Resume')
    await page.getByTestId('maestro-queue-pause').click()

    await expect(page.getByText('Processed batched queue returns for c and d.')).toBeVisible({ timeout: 60_000 })
    await idle(maestro.id)

    await expect
      .poll(
        async () => {
          const q = await queueGet(maestro.id, 'queue')
          return { paused: q.paused, pending: q.pending, history: q.history, mergedPending: q.mergedPending }
        },
        { timeout: 30_000 }
      )
      .toEqual({ paused: false, pending: 0, history: 4, mergedPending: 0 })

    // Cancelled and dismissed returns never started an orchestrator turn.
    expect(requests.filter((request) => request.lastUser.includes('QUEUE-REPORT-A'))).toHaveLength(0)
    expect(requests.filter((request) => request.lastUser.includes('QUEUE-REPORT-B'))).toHaveLength(0)

    // Remaining tasks c and d were delivered exactly once together as a single batch.
    const batchRequests = requests.filter(
      (request) => request.lastUser.includes('QUEUE-REPORT-C') || request.lastUser.includes('QUEUE-REPORT-D')
    )
    expect(batchRequests).toHaveLength(1)
    expect(batchRequests[0]!.lastUser).toContain(QUEUE_REPORT_C)
    expect(batchRequests[0]!.lastUser).toContain(QUEUE_REPORT_D)
    expect(batchRequests[0]!.lastUser).toContain('"task":"c"')
    expect(batchRequests[0]!.lastUser).toContain('"task":"d"')

    // The backstage feed renders the batched return origin badge for both workers; the conversation does not.
    await page.getByTestId('maestro-activity-tab').click()
    await expect(page.locator('.chat-msgs').first().getByTestId('maestro-result-batch')).toHaveCount(0)
    const batchBadge = page.getByTestId('maestro-result-batch')
    await expect(batchBadge).toBeVisible()
    await expect(batchBadge).toContainText('Task C · Batch 1')
    await expect(batchBadge).toContainText('Task D · Batch 2')

    // 9. Verify history via IPC and in the History tab UI.
    const finalHistory = await queueGet(maestro.id, 'history')
    expect(finalHistory.paused).toBe(false)
    expect(finalHistory.pending).toBe(0)
    expect(finalHistory.history).toBe(4)
    expect(finalHistory.items).toHaveLength(4)

    const byKey = new Map<string, MaestroQueueItem>(finalHistory.items.map((item) => [item.taskKey, item]))
    expect(byKey.get('a')).toMatchObject({
      taskKey: 'a',
      phase: 'dismissed',
      taskPhase: 'merged',
      batchId: null,
      turnId: null,
      admittedAt: null,
    })
    expect(byKey.get('b')).toMatchObject({
      taskKey: 'b',
      phase: 'cancelled',
      batchId: null,
      turnId: null,
      admittedAt: null,
    })
    const histC = byKey.get('c')
    const histD = byKey.get('d')
    expect(histC).toMatchObject({ taskKey: 'c', phase: 'delivered', resultStatus: 'success' })
    expect(histD).toMatchObject({ taskKey: 'd', phase: 'delivered', resultStatus: 'success' })
    expect(histC?.batchId).toBeTruthy()
    expect(histC?.turnId).toBeTruthy()
    expect(histC?.admittedAt).toBeTruthy()
    expect(histD?.batchId).toBe(histC?.batchId)
    expect(histD?.turnId).toBe(histC?.turnId)
    expect(histD?.admittedAt).toBeTruthy()

    await openBackstage()
    await page.getByTestId('maestro-history-tab').click()
    await expect(page.getByTestId('maestro-queue-item')).toHaveCount(4, { timeout: 15_000 })
    const historyBatch = page.getByTestId('maestro-queue-batch')
    await expect(historyBatch).toBeVisible()
    await expect(historyBatch).toContainText('Task C · Batch 1')
    await expect(historyBatch).toContainText('Task D · Batch 2')
    await expect(page.getByTestId('maestro-queue-item').filter({ hasText: 'Task A · Merged' })).toBeVisible()
    await expect(page.getByTestId('maestro-queue-item').filter({ hasText: 'Task B · Cancel' })).toBeVisible()
    await page.screenshot({ path: path.join(shotsDir, 'queue-history.png') })
  } finally {
    releaseWorkers()
    releaseMergeA()
    await app?.close().catch(() => undefined)
    model.closeAllConnections?.()
    await new Promise<void>((resolve) => model.close(() => resolve()))
    await removeTempDirEventually(root)
  }
})

const PLAN_ORCH_PROMPT = 'Run planned task p with planFirst.'
const PLAN_WORKER_MARKER = 'PLAN-WORKER-P'
const PLAN_V1_MARKER = 'PLAN-V1-BODY'
const PLAN_V2_MARKER = 'PLAN-V2-BODY'
const PLAN_IMPL_REPORT = 'PLAN-IMPL-REPORT-P'

test('routes a planFirst Maestro worker through review_plan, revise, approve, implementation, and merge without human plan alerts', async () => {
  test.setTimeout(240_000)
  await access(path.join(desktop, 'out/main/index.js'))
  mkdirSync(shotsDir, { recursive: true })

  const root = mkdtempSync(path.join(os.tmpdir(), 'maestrly-maestro-plan-'))
  const repository = path.join(root, 'repo')
  mkdirSync(repository)
  const git = (cwd: string, args: string[]) => execFileSync('git', args, { cwd, stdio: 'pipe' }).toString().trim()
  git(repository, ['init', '-q', '-b', 'main'])
  git(repository, ['config', 'user.name', 'E2E'])
  git(repository, ['config', 'user.email', 'e2e@example.test'])
  writeFileSync(path.join(repository, 'README.md'), '# maestro plan fixture\n')
  git(repository, ['add', '-A'])
  git(repository, ['commit', '-q', '-m', 'fixture'])

  const requests: ModelRequest[] = []
  let workerId = ''
  let workerBranch = ''
  let planToolsTurn1: string[] = []
  let planToolsTurn2: string[] = []
  let implToolsTurn: string[] = []
  let app: ElectronApplication | undefined
  let page!: Page

  let markV1Delivered!: () => void
  const v1Delivered = new Promise<void>((resolve) => {
    markV1Delivered = resolve
  })
  let releaseV1Review!: () => void
  const v1ReviewReleased = new Promise<void>((resolve) => {
    releaseV1Review = resolve
  })

  const chunk = (res: ServerResponse, delta: unknown, finish: string | null = null) =>
    res.write(
      `data: ${JSON.stringify({
        id: 'maestro-plan-fixture',
        object: 'chat.completion.chunk',
        created: 0,
        model: 'plan-model',
        choices: [{ index: 0, delta, finish_reason: finish }],
      })}\n\n`
    )
  const end = (res: ServerResponse, text: string) => {
    chunk(res, { role: 'assistant', content: text })
    chunk(res, {}, 'stop')
    res.end('data: [DONE]\n\n')
  }
  const call = (res: ServerResponse, id: string, name: string, args: unknown) => {
    chunk(res, {
      role: 'assistant',
      tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: JSON.stringify(args) } }],
    })
    chunk(res, {}, 'tool_calls')
    res.end('data: [DONE]\n\n')
  }
  const text = (content: unknown): string =>
    typeof content === 'string'
      ? content
      : Array.isArray(content)
        ? content.map((part) => (typeof part?.text === 'string' ? part.text : '')).join('\n')
        : ''

  const model: Server = createServer(async (req, res) => {
    if (req.url === '/v1/models') {
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ data: [{ id: 'plan-model' }] }))
      return
    }
    if (req.url !== '/v1/chat/completions') {
      res.writeHead(404).end()
      return
    }
    let body = ''
    for await (const part of req) body += part
    const input = JSON.parse(body) as {
      messages: Array<{ role: string; content: unknown; tool_call_id?: string }>
      tools?: Array<{ function: { name: string } }>
    }
    const lastUser = text([...input.messages].reverse().find((message) => message.role === 'user')?.content)
    const toolResults = Object.fromEntries(
      input.messages
        .filter((message) => message.role === 'tool' && message.tool_call_id)
        .map((message) => [message.tool_call_id!, text(message.content)])
    )
    const tools = (input.tools ?? []).map((tool) => tool.function.name)
    requests.push({ lastUser, tools, toolResults })
    if ('plan-dispatch-1' in toolResults) {
      try {
        const parsed = JSON.parse(toolResults['plan-dispatch-1']) as {
          items?: Array<{ requestKey?: string; conversationId?: string; branch?: string }>
        }
        const item = parsed.items?.find((entry) => entry.requestKey === 'p')
        if (item?.conversationId) workerId = item.conversationId
        if (item?.branch) workerBranch = item.branch
      } catch {
        // Ignore malformed fixture payloads.
      }
    }

    res.setHeader('content-type', 'text/event-stream')
    const did = (id: string) => id in toolResults

    // Orchestrator turn 1: declare and dispatch task p with planFirst: true.
    if (lastUser.includes(PLAN_ORCH_PROMPT)) {
      if (!did('plan-declare')) {
        return call(res, 'plan-declare', 'swarm_update', {
          tasks: [{ key: 'p', title: 'Task P · Planned', agent: 'neon' }],
        })
      }
      if (!did('plan-dispatch-1')) {
        return call(res, 'plan-dispatch-1', 'start_conversations', {
          tasks: [
            {
              requestKey: 'p',
              title: 'Task P · Planned',
              prompt: `${PLAN_WORKER_MARKER}: plan and then create planned.txt on your branch.`,
              agent: 'neon',
              planFirst: true,
            },
          ],
        })
      }
      return end(res, 'Dispatched planned task p.')
    }

    // Worker initial planning turn: submit plan v1 via review_plan.
    if (lastUser.includes(PLAN_WORKER_MARKER)) {
      planToolsTurn1 = tools
      if (!did('worker-plan-v1')) {
        return call(res, 'worker-plan-v1', 'review_plan', {
          title: 'Planned Feature',
          plan: `# Plan v1\n- ${PLAN_V1_MARKER}\n1. Create planned.txt`,
        })
      }
      return end(res, 'Submitted v1.')
    }

    // Orchestrator receives plan v1: pause so E2E asserts plan_review UI, then request revision.
    if (lastUser.includes(PLAN_V1_MARKER) && !lastUser.includes(PLAN_V2_MARKER)) {
      markV1Delivered()
      await v1ReviewReleased
      if (!did('orch-revise-v1')) {
        return call(res, 'orch-revise-v1', 'decide_worker_plan', {
          conversationId: workerId,
          action: 'revise',
          feedback: 'Add verification step to the plan.',
        })
      }
      return end(res, 'Requested plan revision for task p.')
    }

    // Worker revision turn: submit plan v2 via review_plan.
    if (lastUser.includes('Add verification step to the plan.')) {
      planToolsTurn2 = tools
      if (!did('worker-plan-v2')) {
        return call(res, 'worker-plan-v2', 'review_plan', {
          title: 'Planned Feature',
          plan: `# Plan v2\n- ${PLAN_V2_MARKER}\n1. Create planned.txt\n2. Verify file`,
        })
      }
      return end(res, 'Submitted v2.')
    }

    // Orchestrator receives plan v2: approve it so worker promotes to agent and implements.
    if (lastUser.includes(PLAN_V2_MARKER) && !lastUser.includes('<approved_plan>')) {
      if (!did('orch-approve-v2')) {
        return call(res, 'orch-approve-v2', 'decide_worker_plan', {
          conversationId: workerId,
          action: 'approve',
        })
      }
      return end(res, 'Approved plan v2 for task p.')
    }

    // Worker approved implementation turn (agent mode): commit planned.txt and report back.
    if (lastUser.includes('<approved_plan>') && lastUser.includes(PLAN_V2_MARKER)) {
      implToolsTurn = tools
      if (!did('worker-impl-commit')) {
        return call(res, 'worker-impl-commit', 'bash', {
          command: workerCommit('planned.txt', 'planned work', 'feat: planned task p'),
        })
      }
      return end(res, `${PLAN_IMPL_REPORT}: committed planned.txt after approval.`)
    }

    // Orchestrator receives final implementation report: mark reviewing and merge branch.
    if (lastUser.includes(PLAN_IMPL_REPORT)) {
      if (!did('orch-review-p')) {
        return call(res, 'orch-review-p', 'swarm_update', {
          tasks: [{ key: 'p', phase: 'reviewing' }],
        })
      }
      if (!did('orch-merge-p')) {
        return call(res, 'orch-merge-p', 'bash', {
          command: `git -c user.name=E2E -c user.email=e2e@example.test merge --no-ff ${workerBranch} -m 'merge: task p'`,
        })
      }
      return end(res, 'Merged planned task p.')
    }

    end(res, 'OK')
  })

  const api = (name: string, ...args: unknown[]) =>
    page.evaluate(({ name, args }) => (window as any).api[name](...args), { name, args }) as Promise<any>
  const idle = (conversationId: string) =>
    expect.poll(async () => (await api('chatRuntime', conversationId)).streaming, { timeout: 60_000 }).toBe(false)
  const swarmTasks = (conversationId: string) => api('chatMaestroSwarmGet', conversationId) as Promise<SwarmTask[]>

  try {
    await new Promise<void>((resolve) => model.listen(0, '127.0.0.1', resolve))
    app = await electron.launch({
      args: [path.join(desktop, 'out/main/index.js')],
      env: {
        ...process.env,
        AGENTS_E2E: '1',
        AGENTS_CHANNEL: 'dev',
        AGENTS_INSTANCE: `maestro-plan-${Date.now().toString(36)}`,
        AGENTS_USERDATA: path.join(root, 'profile'),
        AGENTS_LOCALE: 'en',
        ELECTRON_RENDERER_URL: '',
        OPENAI_API_KEY: '',
        ANTHROPIC_API_KEY: '',
      },
    })
    page = await app.firstWindow()
    await page.setViewportSize({ width: 1280, height: 800 })
    await page.waitForFunction(() => Boolean((window as any).api))
    await api('setOnboardingDone', true)

    const provider = await api('chatAddProvider', {
      name: 'Plan fixture',
      kind: 'openai',
      key: 'fixture-key',
      baseURL: `http://127.0.0.1:${(model.address() as { port: number }).port}/v1`,
    })
    expect(provider.ok).toBe(true)
    await api('chatSetDefault', { providerId: provider.id, modelId: 'plan-model' })

    const workspace = await api('addWorkspace', repository)
    const maestro = await api('createConversation', {
      workspaceId: workspace.id,
      branch: 'feat/planned-swarm',
      isNewBranch: true,
      mode: 'worktree',
      experience: 'maestro',
      name: 'Maestro Plan Swarm',
    })
    await api('chatSetSelection', maestro.id, { providerId: provider.id, modelId: 'plan-model' })
    await api('chatSetPermMode', maestro.id, 'full')
    await api('chatMaestroSetConversation', maestro.id, {
      version: 2,
      strategy: 'balanced',
      pool: [
        {
          id: 'neon',
          label: 'Neon',
          enabled: true,
          description: 'Neon agent',
          mode: 'agent',
          specialties: ['backend'],
          candidates: [],
        },
      ],
    })

    await page.reload()
    await page.waitForFunction(() => Boolean((window as any).api))
    await page.locator('li.conv-item', { hasText: 'Maestro Plan Swarm' }).first().click()

    await page.locator('.chat-input[contenteditable="true"]:visible').fill(PLAN_ORCH_PROMPT)
    await page.locator('button[title="Send"]:visible').click()

    // Wait until worker submitted plan v1 and orchestrator received it.
    await v1Delivered
    await expect
      .poll(async () => (await swarmTasks(maestro.id)).find((task) => task.key === 'p')?.phase, { timeout: 30_000 })
      .toBe('plan_review')

    // Sidebar shows swarm 'plan review' badge and NO human pending-plan clipboard icon.
    const dispatchFolder = page.locator(`[data-testid="sidebar-dispatch-folder"][data-dispatch-root="${maestro.id}"]`)
    const workerRow = dispatchFolder.locator('li.conv-item', { hasText: 'Task P · Planned' })
    await expect(workerRow.getByTestId('swarm-phase-badge')).toHaveAttribute('data-swarm-phase', 'plan_review')
    await expect(workerRow.getByTestId('swarm-phase-badge')).toHaveText('plan review')
    await expect(workerRow.locator('span[title="Plan awaiting review"]')).toHaveCount(0)

    // Broker holds a Maestro-managed plan and human plan:decide IPC is rejected.
    const pending = await api('getPendingPlan', workerId)
    expect(pending).toMatchObject({
      version: 1,
      managedByMaestro: { orchestratorConversationId: maestro.id },
    })
    const blockedHumanDecision = await api('decidePlan', workerId, { action: 'approve' })
    expect(blockedHumanDecision).toEqual({ ok: false, error: 'plan-managed-by-maestro' })

    // Release orchestrator to revise -> worker v2 -> orchestrator approve -> worker implement -> merge.
    releaseV1Review()

    await expect
      .poll(async () => (await swarmTasks(maestro.id)).find((task) => task.key === 'p')?.phase, { timeout: 90_000 })
      .toBe('merged')

    await idle(maestro.id)
    if (workerId) await idle(workerId)

    // Tool boundaries verified across both planning turns and the promoted agent implementation turn.
    expect(planToolsTurn1).toContain('review_plan')
    expect(planToolsTurn1).not.toContain('ask_question')
    expect(planToolsTurn2).toContain('review_plan')
    expect(planToolsTurn2).not.toContain('ask_question')
    expect(implToolsTurn).not.toContain('review_plan')
    expect(implToolsTurn).not.toContain('ask_question')

    // Approved work merged cleanly into the Maestro feature worktree and pending plan is cleared.
    expect(existsSync(path.join(maestro.cwd, 'planned.txt'))).toBe(true)
    expect(readFileSync(path.join(maestro.cwd, 'planned.txt'), 'utf8').trim()).toBe('planned work')
    expect(await api('getPendingPlan', workerId)).toBeNull()
  } finally {
    releaseV1Review()
    await app?.close().catch(() => undefined)
    model.closeAllConnections?.()
    await new Promise<void>((resolve) => model.close(() => resolve()))
    await removeTempDirEventually(root)
  }
})

const DECISION_PROMPT = 'Build the checkout with tasks a, b and c.'
const DECISION_WORKER = (key: string) => `DECISION-WORKER-${key}`
const DECISION_REPORT = (key: string) => `DECISION-REPORT-${key}`
const QUESTION = 'Old orders have no currency. Assume BRL?'
const MILESTONE = 'The new checkout is on the branch and ready to try.'
const DELIVERY = 'Checkout delivered: three tasks merged and tested.'

/**
 * What a Maestro needs from the person while its workers keep returning:
 * - A return makes the orchestrator pin a decision; another one arrives and is handled while it waits. The question
 *   stays above a usable composer, and the conversation gets only the milestone.
 * - The decision survives a restart. Answering it starts the person's turn, which unblocks the last task.
 * - The last return ends in one delivery message, and everything else stays backstage, where search finds it.
 */
test('keeps a decision pinned while returns are handled backstage, across a restart, until the person answers', async () => {
  test.setTimeout(240_000)
  await access(path.join(desktop, 'out/main/index.js'))
  mkdirSync(shotsDir, { recursive: true })

  const root = mkdtempSync(path.join(os.tmpdir(), 'maestrly-maestro-decision-'))
  const repository = path.join(root, 'repo')
  mkdirSync(repository)
  const git = (cwd: string, args: string[]) => execFileSync('git', args, { cwd, stdio: 'pipe' }).toString().trim()
  git(repository, ['init', '-q', '-b', 'main'])
  git(repository, ['config', 'user.name', 'E2E'])
  git(repository, ['config', 'user.email', 'e2e@example.test'])
  writeFileSync(path.join(repository, 'README.md'), '# maestro decision fixture\n')
  git(repository, ['add', '-A'])
  git(repository, ['commit', '-q', '-m', 'fixture'])

  const runTag = Date.now().toString(36)
  const requests: ModelRequest[] = []
  const branches = new Map<string, string>()
  const gates = new Map<string, { opened: Promise<void>; open: () => void }>()
  for (const key of ['a', 'b', 'c']) {
    let open!: () => void
    const opened = new Promise<void>((resolve) => {
      open = resolve
    })
    gates.set(key, { opened, open })
  }
  let app: ElectronApplication | undefined
  let page!: Page

  const chunk = (res: ServerResponse, delta: unknown, finish: string | null = null) =>
    res.write(
      `data: ${JSON.stringify({
        id: 'maestro-decision-fixture',
        object: 'chat.completion.chunk',
        created: 0,
        model: 'decision-model',
        choices: [{ index: 0, delta, finish_reason: finish }],
      })}\n\n`
    )
  const end = (res: ServerResponse, text: string) => {
    chunk(res, { role: 'assistant', content: text })
    chunk(res, {}, 'stop')
    res.end('data: [DONE]\n\n')
  }
  const call = (res: ServerResponse, id: string, name: string, args: unknown) => {
    chunk(res, {
      role: 'assistant',
      tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: JSON.stringify(args) } }],
    })
    chunk(res, {}, 'tool_calls')
    res.end('data: [DONE]\n\n')
  }
  const text = (content: unknown): string =>
    typeof content === 'string'
      ? content
      : Array.isArray(content)
        ? content.map((part) => (typeof part?.text === 'string' ? part.text : '')).join('\n')
        : ''
  const dispatch = (...keys: string[]) => ({
    tasks: keys.map((key) => ({
      requestKey: key,
      title: `Task ${key.toUpperCase()}`,
      prompt: `${DECISION_WORKER(key)}: commit ${key}.txt on your branch and report back.`,
      agent: 'neon',
    })),
  })
  const merge = (key: string) => ({
    command: `git -c user.name=E2E -c user.email=e2e@example.test merge --no-ff ${branches.get(key)} -m 'merge: ${key}'`,
  })

  const model: Server = createServer(async (req, res) => {
    if (req.url === '/v1/models') {
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ data: [{ id: 'decision-model' }] }))
      return
    }
    if (req.url !== '/v1/chat/completions') {
      res.writeHead(404).end()
      return
    }
    let body = ''
    for await (const part of req) body += part
    const input = JSON.parse(body) as {
      messages: Array<{ role: string; content: unknown; tool_call_id?: string }>
      tools?: Array<{ function: { name: string } }>
    }
    const lastUser = text([...input.messages].reverse().find((message) => message.role === 'user')?.content)
    const toolResults = Object.fromEntries(
      input.messages
        .filter((message) => message.role === 'tool' && message.tool_call_id)
        .map((message) => [message.tool_call_id!, text(message.content)])
    )
    requests.push({ lastUser, tools: (input.tools ?? []).map((tool) => tool.function.name), toolResults })
    for (const id of ['dispatch-ab', 'dispatch-c']) {
      if (!toolResults[id]) continue
      const parsed = JSON.parse(toolResults[id]) as { items?: Array<{ requestKey?: string; branch?: string }> }
      for (const item of parsed.items ?? []) if (item.requestKey && item.branch) branches.set(item.requestKey, item.branch)
    }
    res.setHeader('content-type', 'text/event-stream')
    const did = (id: string) => id in toolResults

    if (lastUser.includes(DECISION_PROMPT)) {
      if (!did('declare'))
        return call(res, 'declare', 'swarm_update', {
          tasks: ['a', 'b', 'c'].map((key) => ({ key, title: `Task ${key.toUpperCase()}`, agent: 'neon' })),
        })
      if (!did('dispatch-ab')) return call(res, 'dispatch-ab', 'start_conversations', dispatch('a', 'b'))
      return end(res, 'Started tasks A and B. I will reach you for decisions and milestones.')
    }
    for (const key of ['a', 'b', 'c']) {
      if (!lastUser.includes(DECISION_WORKER(key))) continue
      if (!did(`commit-${key}`)) {
        await gates.get(key)!.opened
        return call(res, `commit-${key}`, 'bash', { command: workerCommit(`${key}.txt`, `${key} work`, `feat: ${key}`) })
      }
      return end(res, `${DECISION_REPORT(key)}: committed ${key}.txt.`)
    }
    if (lastUser.includes('The person answered pinned decisions')) {
      if (!did('dispatch-c')) return call(res, 'dispatch-c', 'start_conversations', dispatch('c'))
      return end(res, 'Using BRL. Task C has started.')
    }
    if (lastUser.includes(DECISION_REPORT('a'))) {
      if (!did('ask'))
        return call(res, 'ask', 'person_decision', {
          action: 'open',
          key: 'currency',
          question: QUESTION,
          reason: 'Reports group orders by currency, and 312 old orders have none.',
          options: [{ label: 'Leave empty' }, { label: 'Assume BRL' }],
          recommended: 'Assume BRL',
          blocks: ['c'],
        })
      if (!did('merge-a')) return call(res, 'merge-a', 'bash', merge('a'))
      return end(res, 'Reviewed and merged A. The currency waits for the person.')
    }
    if (lastUser.includes(DECISION_REPORT('b'))) {
      if (!did('merge-b')) return call(res, 'merge-b', 'bash', merge('b'))
      if (!did('tell-b')) return call(res, 'tell-b', 'tell_person', { message: MILESTONE })
      return end(res, 'Reviewed and merged B.')
    }
    if (lastUser.includes(DECISION_REPORT('c'))) {
      if (!did('merge-c')) return call(res, 'merge-c', 'bash', merge('c'))
      if (!did('tell-c')) return call(res, 'tell-c', 'tell_person', { message: DELIVERY })
      return end(res, 'Reviewed and merged C.')
    }
    end(res, 'OK')
  })

  const api = (name: string, ...args: unknown[]) =>
    page.evaluate(({ name, args }) => (window as any).api[name](...args), { name, args }) as Promise<any>
  const idle = (conversationId: string) =>
    expect.poll(async () => (await api('chatRuntime', conversationId)).streaming, { timeout: 60_000 }).toBe(false)
  const phases = async (conversationId: string) =>
    Object.fromEntries(((await api('chatMaestroSwarmGet', conversationId)) as SwarmTask[]).map((t) => [t.key, t.phase]))
  const launchApp = async (attempt: number) => {
    app = await electron.launch({
      args: [path.join(desktop, 'out/main/index.js')],
      env: {
        ...process.env,
        AGENTS_E2E: '1',
        AGENTS_CHANNEL: 'dev',
        AGENTS_INSTANCE: `md-${runTag}-${attempt}`,
        AGENTS_USERDATA: path.join(root, 'profile'),
        AGENTS_LOCALE: 'en',
        ELECTRON_RENDERER_URL: '',
        OPENAI_API_KEY: '',
        ANTHROPIC_API_KEY: '',
      },
    })
    page = await app.firstWindow()
    await page.setViewportSize({ width: 1280, height: 800 })
    await page.waitForFunction(() => Boolean((window as any).api))
  }
  const openConversation = () => page.locator('li.conv-item', { hasText: 'Maestro Checkout' }).first().click()
  const composer = () => page.locator('.chat-input[contenteditable="true"]:visible')
  const chat = () => page.locator('.chat-msgs').first()
  const tray = () => page.getByTestId('maestro-decision-tray')

  try {
    await new Promise<void>((resolve) => model.listen(0, '127.0.0.1', resolve))
    await launchApp(1)
    await api('setOnboardingDone', true)
    const provider = await api('chatAddProvider', {
      name: 'Decision fixture',
      kind: 'openai',
      key: 'fixture-key',
      baseURL: `http://127.0.0.1:${(model.address() as { port: number }).port}/v1`,
    })
    await api('chatSetDefault', { providerId: provider.id, modelId: 'decision-model' })
    const workspace = await api('addWorkspace', repository)
    const maestro = await api('createConversation', {
      workspaceId: workspace.id,
      branch: 'feat/checkout',
      isNewBranch: true,
      mode: 'worktree',
      experience: 'maestro',
      name: 'Maestro Checkout',
    })
    await api('chatSetSelection', maestro.id, { providerId: provider.id, modelId: 'decision-model' })
    await api('chatSetPermMode', maestro.id, 'full')
    await api('chatMaestroSetConversation', maestro.id, {
      version: 2,
      strategy: 'balanced',
      pool: [
        {
          id: 'neon',
          label: 'Neon',
          enabled: true,
          description: 'Neon agent',
          mode: 'agent',
          specialties: ['backend'],
          candidates: [],
        },
      ],
    })
    await page.reload()
    await page.waitForFunction(() => Boolean((window as any).api))
    await openConversation()
    await composer().fill(DECISION_PROMPT)
    await page.locator('button[title="Send"]:visible').click()
    await expect(chat().getByText('Started tasks A and B.')).toBeVisible({ timeout: 60_000 })
    await idle(maestro.id)

    // 1. A's return pins the decision. The composer stays, and the work goes on.
    gates.get('a')!.open()
    await expect(tray()).toContainText(QUESTION, { timeout: 60_000 })
    await expect(tray()).toContainText('On hold: Task C')
    await expect.poll(() => phases(maestro.id), { timeout: 60_000 }).toMatchObject({ a: 'merged' })
    await expect(composer()).toBeVisible()
    await expect(page.getByTestId('question-composer')).toHaveCount(0)
    await expect(page.locator('li.conv-item', { hasText: 'Maestro Checkout' }).first()).toContainText('Maestro Checkout')
    expect(requests.find((request) => 'ask' in request.toolResults)!.toolResults.ask).toContain('Pinned for the person')

    // 2. B returns while the question waits: only its milestone reaches the conversation, and the question stays put.
    gates.get('b')!.open()
    await expect(chat().getByText(MILESTONE)).toBeVisible({ timeout: 60_000 })
    await expect.poll(() => phases(maestro.id), { timeout: 60_000 }).toMatchObject({ b: 'merged' })
    await idle(maestro.id)
    await expect(tray()).toContainText(QUESTION)
    for (const hidden of ['DECISION-REPORT', 'Reviewed and merged', 'The currency waits'])
      await expect(chat().getByText(hidden)).toHaveCount(0)
    await expect(chat().getByTestId('maestro-backstage-line').first()).toContainText('2 results handled, 2 merged')
    // The open decision reaches the model in each later turn, so it has no reason to repeat it.
    expect(requests.find((request) => request.lastUser.includes(DECISION_REPORT('b')))!.lastUser).toContain(
      '# Decisions waiting for the person'
    )
    await page.screenshot({ path: path.join(shotsDir, 'decision-pinned.png') })

    // 3. The decision outlives the app.
    await app!.close()
    app = undefined
    await launchApp(2)
    await openConversation()
    await expect(tray()).toContainText(QUESTION, { timeout: 30_000 })

    // 4. Answering starts the person's turn and unblocks the last task.
    await tray().getByRole('button', { name: /Assume BRL/ }).click()
    await expect(chat().getByText('Using BRL. Task C has started.')).toBeVisible({ timeout: 60_000 })
    await expect(tray()).toHaveCount(0)
    await expect(chat().getByTestId('maestro-decision-answers')).toContainText('Assume BRL')
    expect(requests.filter((request) => request.lastUser.includes('The person answered pinned decisions'))).toHaveLength(2)

    // 5. The last return ends in one delivery message.
    gates.get('c')!.open()
    await expect(chat().getByText(DELIVERY)).toBeVisible({ timeout: 60_000 })
    await expect.poll(() => phases(maestro.id), { timeout: 60_000 }).toEqual({ a: 'merged', b: 'merged', c: 'merged' })
    await idle(maestro.id)
    await expect(chat().getByText(DELIVERY)).toHaveCount(1)
    await expect(chat().getByText('Reviewed and merged C.')).toHaveCount(0)

    // 6. A line opens its stretch in the panel, and search finds what is backstage.
    await chat().getByTestId('maestro-backstage-line').first().click()
    const panel = page.getByTestId('maestro-backstage-panel')
    await expect(panel.getByText('Reviewed and merged A.')).toBeVisible()
    await expect(panel.getByTestId('maestro-backstage-return')).toHaveCount(3)
    await expect(
      panel.getByTestId('maestro-backstage-return').first().getByRole('button', { name: /Show result/ })
    ).toHaveAttribute('aria-expanded', 'false')
    await page.screenshot({ path: path.join(shotsDir, 'decision-delivered.png') })
    await composer().click()
    await page.keyboard.press('ControlOrMeta+f')
    await page.getByPlaceholder('Search conversation…').fill(DECISION_REPORT('b'))
    await page.getByTestId('chat-search-backstage').click()
    await expect(panel.getByText(DECISION_REPORT('b')).first()).toBeVisible()
  } finally {
    for (const gate of gates.values()) gate.open()
    await app?.close().catch(() => undefined)
    model.closeAllConnections?.()
    await new Promise<void>((resolve) => model.close(() => resolve()))
    await removeTempDirEventually(root)
  }
})
