import { createServer, type ServerResponse } from 'node:http'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { test, expect, _electron as electron, type ElectronApplication, type Page } from '@playwright/test'
import { removeTempDirEventually } from './helpers/temp-cleanup'

const desktop = fileURLToPath(new URL('../..', import.meta.url))
/** Set ORCHESTRA_CAPTURE=1 to keep screenshots of each step in test-results/orchestra-captures (ignored by Git). */
const captures = process.env.ORCHESTRA_CAPTURE ? path.join(desktop, 'test-results', 'orchestra-captures') : null

const REQUEST = 'Start two conversations to fix the stale avatar, one in atlas-web and the other in atlas-api.'
const WEB_TASK = 'Use the avatar version to refresh the cached image in the browser.'
const API_TASK = 'Expose the avatar version in the profile without breaking older clients.'
const WEB_ANSWER = 'The avatar URL now changes when the photo changes.'
const API_ANSWER = 'Added the optional avatarVersion field to the profile.'

const text = (value: unknown): string =>
  typeof value === 'string'
    ? value
    : Array.isArray(value)
      ? value.map((part) => (typeof part?.text === 'string' ? part.text : '')).join('\n')
      : ''
const chunk = (res: ServerResponse, delta: unknown, finish: string | null = null) =>
  res.write(
    `data: ${JSON.stringify({
      id: 'orchestra-fixture',
      object: 'chat.completion.chunk',
      created: 0,
      model: 'orchestra-primary',
      choices: [{ index: 0, delta, finish_reason: finish }],
    })}\n\n`
  )
const end = (res: ServerResponse, content: string) => {
  chunk(res, { role: 'assistant', content })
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

/**
 * A standalone chat starts one conversation in each of two workspaces; the person follows them from the chat's
 * header button and Orchestra tab (states, task, latest answer, code changes), then archives the whole group from the
 * close dialog, which first shows what deleting would skip.
 */
test('follows the conversations a chat started from its Orchestra tab and archives the group', async () => {
  test.setTimeout(240_000)
  const root = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'maestrly-orchestra-')))
  const repository = (name: string) => {
    const dir = path.join(root, name)
    mkdirSync(dir)
    const git = (args: string[]) => execFileSync('git', args, { cwd: dir, stdio: 'pipe' }).toString().trim()
    git(['init', '-q', '-b', 'main'])
    writeFileSync(path.join(dir, 'README.md'), `# ${name}\n`)
    git(['add', '-A'])
    git(['-c', 'user.name=E2E', '-c', 'user.email=e2e@example.test', 'commit', '-q', '-m', 'fixture'])
    return dir
  }
  const webRepository = repository('atlas-web')
  const apiRepository = repository('atlas-api')

  let providerId = ''
  let webId = ''
  let apiId = ''
  let app: ElectronApplication | undefined
  let page!: Page
  let dispatched = ''
  let coordinatorModel = ''
  let coordinatorPrompt = ''
  const model = createServer(async (req, res) => {
    if (req.url === '/v1/models') {
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ data: [{ id: 'orchestra-primary' }, { id: 'orchestra-secondary' }] }))
      return
    }
    if (req.url !== '/v1/chat/completions') {
      res.writeHead(404).end()
      return
    }
    let body = ''
    for await (const part of req) body += part
    const input = JSON.parse(body)
    const lastUser = text([...input.messages].reverse().find((message: any) => message.role === 'user')?.content)
    const results: Record<string, string> = Object.fromEntries(
      input.messages
        .filter((message: any) => message.role === 'tool' && message.tool_call_id)
        .map((message: any) => [message.tool_call_id, text(message.content)])
    )
    res.setHeader('content-type', 'text/event-stream')
    if (lastUser.includes(REQUEST)) {
      coordinatorModel = input.model
      coordinatorPrompt = input.messages.map((message: any) => text(message.content)).join('\n')
      if (!results.dispatch)
        return call(res, 'dispatch', 'start_conversations', {
          tasks: [
            {
              requestKey: 'web',
              title: 'Update avatar on the web',
              prompt: WEB_TASK,
              target: { workspaceId: webId, baseBranch: 'main' },
              agent: 'avatar-web',
            },
            {
              requestKey: 'api',
              title: 'Version the photo URL',
              prompt: API_TASK,
              target: { workspaceId: apiId, baseBranch: 'main' },
            },
          ],
        })
      dispatched = results.dispatch
      return end(res, 'Started two conversations.')
    }
    if (lastUser.includes(WEB_TASK)) return end(res, WEB_ANSWER)
    if (lastUser.includes(API_TASK)) return end(res, API_ANSWER)
    end(res, 'OK')
  })
  const api = (name: string, ...args: unknown[]): Promise<any> =>
    page.evaluate(({ name, args }) => (window as any).api[name](...args), { name, args })
  const idle = (id: string) =>
    expect.poll(async () => (await api('chatRuntime', id)).streaming, { timeout: 60_000 }).toBe(false)
  const capture = async (name: string) => {
    if (captures)
      await page.screenshot({
        path: path.join(captures, `${name}.png`),
        animations: 'disabled',
        style: 'html { background: #101012 !important; }',
      })
  }
  try {
    await new Promise<void>((resolve) => model.listen(0, '127.0.0.1', resolve))
    app = await electron.launch({
      args: [path.join(desktop, 'out/main/index.js')],
      env: {
        ...process.env,
        AGENTS_E2E: '1',
        AGENTS_CHANNEL: 'dev',
        AGENTS_INSTANCE: `orchestra-${Date.now()}`,
        AGENTS_USERDATA: path.join(root, 'profile'),
        AGENTS_LOCALE: 'en',
        ELECTRON_RENDERER_URL: '',
        OPENAI_API_KEY: '',
        ANTHROPIC_API_KEY: '',
      },
    })
    page = await app.firstWindow()
    await page.waitForFunction(() => Boolean((window as any).api))
    if (captures)
      await app.evaluate(({ BrowserWindow }) => {
        BrowserWindow.getAllWindows()[0]?.setSize(1440, 900)
      })
    await api('setOnboardingDone', true)
    const provider = await api('chatAddProvider', {
      name: 'Orchestra fixture',
      kind: 'openai',
      key: 'fixture-key',
      baseURL: `http://127.0.0.1:${(model.address() as { port: number }).port}/v1`,
    })
    expect(provider.ok).toBe(true)
    providerId = provider.id
    await api('chatSetDefault', { providerId, modelId: 'orchestra-primary' })
    webId = (await api('addWorkspace', webRepository)).id
    apiId = (await api('addWorkspace', apiRepository)).id
    const { config } = await api('chatMaestroGetGlobal')
    const profile = await api('chatMaestroStrategyProfilesCreate', {
      name: 'Avatar specialists',
      orchestrator: { providerId, modelId: 'orchestra-secondary', reasoning: 'off', fastMode: false },
      config: {
        ...config,
        strategy: 'economy',
        pool: [
          {
            ...config.pool.find((resource: { id: string }) => resource.id === 'frontend'),
            id: 'avatar-web',
            label: 'Avatar specialist',
            candidates: [{ providerId, modelId: 'orchestra-secondary', effort: 'off' }],
          },
        ],
      },
    })
    expect(profile.ok).toBe(true)
    const source = await api('createStandaloneConversation', { name: 'Avatar sync' })
    await page.reload()
    await page.waitForFunction(() => Boolean((window as any).api))
    await page.getByRole('tab', { name: 'Chats', exact: true }).click()
    await page.locator('li.conv-item', { hasText: 'Avatar sync' }).first().click()

    await page.getByTestId('pool-routing-chip').click()
    const delegation = page.getByTestId('pool-routing-panel')
    const picker = delegation.getByRole('combobox', { name: 'Maestro profile' })
    await expect(picker).toHaveText('Global default')
    await picker.press('Enter')
    const menu = page.getByRole('listbox')
    await expect(menu.getByRole('option', { name: 'Global default' })).toBeVisible()
    await expect(menu.getByRole('option', { name: 'Fast', exact: true })).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(menu).toBeHidden()
    await expect(picker).toBeFocused()
    await picker.click()
    await capture('00-profile-menu')
    await menu.getByRole('option', { name: 'Avatar specialists' }).click()
    await expect(picker).toHaveText('Avatar specialists')
    await expect.poll(async () => (await api('chatPoolRoutingGet', source.id)).profileId).toBe(profile.profile.id)
    await expect(delegation.getByTestId('pool-routing-strategy')).toContainText('Economy')
    await capture('00-delegation')
    await page.keyboard.press('Escape')
    await expect(delegation).toBeHidden()

    // A chat that started nothing shows no Orchestra button.
    await expect(page.getByTestId('orchestra-header-button')).toHaveCount(0)
    await page.locator('.chat-input[contenteditable="true"]:visible').fill(REQUEST)
    await page.locator('button[title="Send"]:visible').click()
    await expect(page.getByText('Started two conversations.')).toBeVisible({ timeout: 60_000 })
    await idle(source.id)
    expect(coordinatorModel).toBe('orchestra-primary')
    expect(coordinatorPrompt).toContain('Strategy: economy')
    expect(coordinatorPrompt).toContain('avatar-web')
    expect(JSON.parse(dispatched), dispatched).toMatchObject({ ok: true })
    const [web] = await api('listConversations', webId)
    const [apiMember] = await api('listConversations', apiId)
    expect(web).toMatchObject({ name: 'Update avatar on the web', scope: 'project' })
    expect(apiMember).toMatchObject({ name: 'Version the photo URL', scope: 'project' })
    await idle(web.id)
    await idle(apiMember.id)
    // The web agent left work in its worktree: a tracked edit and a staged new file, not committed yet.
    writeFileSync(path.join(web.cwd, 'README.md'), '# atlas-web\n\nThe avatar URL carries its version.\n')
    mkdirSync(path.join(web.cwd, 'src'), { recursive: true })
    writeFileSync(
      path.join(web.cwd, 'src', 'avatar.ts'),
      "export const withVersion = (url: string, version: number) => url + '?v=' + version\n"
    )
    execFileSync('git', ['add', 'src/avatar.ts'], { cwd: web.cwd, stdio: 'pipe' })

    // 1. The header counts the chat's agents from the window's own lists and opens the Orchestra tab.
    const button = page.getByTestId('orchestra-header-button')
    await expect(button).toContainText('2', { timeout: 30_000 })
    await capture('01-header-button')
    await button.click()
    await expect(button).toHaveAttribute('aria-pressed', 'true')
    const panel = page.getByTestId('orchestra-panel')
    await expect(panel).toBeVisible()
    await expect(panel.getByTestId('orchestra-member-row')).toHaveCount(2, { timeout: 30_000 })
    await expect(panel).toContainText('Update avatar on the web')
    await expect(panel).toContainText('atlas-web')
    await expect(panel).toContainText('Version the photo URL')
    await expect(panel).toContainText('atlas-api')
    await expect(panel).toContainText('orchestra-secondary')
    await expect(panel).toContainText('Avatar specialist')
    await expect(panel).toContainText('2 agents in 2 workspaces')
    await expect(panel.getByRole('region', { name: 'Done' })).toBeVisible()
    await capture('02-panel-list')

    // 2. A member read in place: its task and latest answer, then its code.
    await panel.getByTestId('orchestra-member-row').filter({ hasText: 'Update avatar on the web' }).click()
    const detail = panel.getByTestId('orchestra-member-detail')
    await expect(detail).toContainText(WEB_TASK)
    await expect(detail).toContainText(WEB_ANSWER)
    await expect(detail).toContainText(web.branch)
    await capture('03-member-summary')
    await detail.getByRole('tab', { name: 'Changes' }).click()
    const changes = detail.getByTestId('orchestra-member-changes')
    await expect(changes).toContainText('README.md', { timeout: 30_000 })
    await expect(changes).toContainText('src/avatar.ts')
    await expect(changes).toContainText('The avatar URL carries its version.')
    await capture('04-member-changes')
    await detail.getByRole('button', { name: 'Back to Orchestra' }).click()
    await expect(panel.getByTestId('orchestra-list')).toBeVisible()

    // 3. Opening a member and coming back through the window event that shows a root's Orchestra.
    await panel.getByTestId('orchestra-member-row').filter({ hasText: 'Version the photo URL' }).click()
    await panel.getByTestId('orchestra-open-conversation').click()
    await expect(page.getByText(API_ANSWER).first()).toBeVisible()
    await page.evaluate(
      (rootConversationId) =>
        window.dispatchEvent(
          new CustomEvent('maestrly:orchestra-open', { detail: { hostId: 'local', rootConversationId } })
        ),
      source.id
    )
    await expect(page.getByText('Started two conversations.')).toBeVisible()
    await expect(page.getByTestId('orchestra-panel').getByTestId('orchestra-member-row')).toHaveCount(2)
    if (captures) {
      await app.evaluate(({ BrowserWindow }) => {
        BrowserWindow.getAllWindows()[0]?.setSize(820, 760)
      })
      await capture('07-panel-narrow')
      await app.evaluate(({ BrowserWindow }) => {
        BrowserWindow.getAllWindows()[0]?.setSize(1440, 900)
      })
    }

    // 4. Close group: everything checked and archived by default; deleting would skip the uncommitted work.
    await page.getByTestId('orchestra-close-group').click()
    const dialog = page.getByTestId('orchestra-close-dialog')
    await expect(dialog).toBeVisible()
    await expect(dialog.getByTestId('orchestra-close-entry')).toHaveCount(3)
    await expect(dialog).toContainText('This chat')
    const confirm = dialog.getByTestId('orchestra-close-confirm')
    await expect(confirm).toHaveText('Archive 3 conversations')
    await expect(confirm).toBeFocused()
    await capture('05-close-dialog-archive')
    await dialog.getByRole('radio', { name: /Delete permanently/ }).check()
    await expect(dialog).toContainText('Uncommitted changes · will be skipped')
    const discard = dialog.getByTestId('orchestra-close-discard').getByRole('checkbox')
    await expect(discard).not.toBeChecked()
    await expect(confirm).toHaveText('Delete 2 conversations')
    await capture('06-close-dialog-delete')
    if (captures) {
      await app.evaluate(({ BrowserWindow }) => {
        BrowserWindow.getAllWindows()[0]?.setSize(820, 760)
      })
      await capture('07-close-dialog-narrow')
    }
    await dialog.getByRole('radio', { name: /Archive/ }).check()
    await expect(dialog.getByTestId('orchestra-close-discard')).toHaveCount(0)
    await expect(confirm).toHaveText('Archive 3 conversations')
    await confirm.click()
    await expect(dialog).toBeHidden({ timeout: 60_000 })
    await expect(page.getByText('Archived 3 conversations')).toBeVisible()

    const group = await api('orchestraGet', source.id)
    expect(group.members.map((item: any) => item.archived)).toEqual([true, true])
    expect((await api('listStandaloneConversations', true)).find((item: any) => item.id === source.id)).toMatchObject({
      archived: 1,
    })
    // The chat closed with its group: the window left it.
    await expect(page.getByTestId('orchestra-header-button')).toHaveCount(0)
    await expect(page.getByText('Started two conversations.')).toBeHidden()
  } finally {
    await app?.close().catch(() => undefined)
    model.closeAllConnections()
    await new Promise<void>((resolve) => model.close(() => resolve()))
    await removeTempDirEventually(root)
  }
})
