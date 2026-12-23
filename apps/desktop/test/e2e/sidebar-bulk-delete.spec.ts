import { execFileSync } from 'node:child_process'
import { access, mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { test, expect, _electron as electron, type ElectronApplication, type Page } from '@playwright/test'
import { removeTempDirEventually } from './helpers/temp-cleanup'

const desktop = fileURLToPath(new URL('../..', import.meta.url))

test('sidebar multi-select and bulk delete works across workspaces and standalone chats', async () => {
  test.setTimeout(120_000)
  await access(path.join(desktop, 'out/main/index.js'))

  const root = await mkdtemp(path.join(os.tmpdir(), 'maestrly-bulk-delete-'))
  const profile = path.join(root, 'profile')
  const repo = path.join(root, 'demo-project')
  await mkdir(repo)

  const git = (args: string[]) => execFileSync('git', args, { cwd: repo, stdio: 'pipe' }).toString().trim()
  git(['init', '-q', '-b', 'main'])
  await writeFile(path.join(repo, 'README.md'), '# Demo\n')
  git(['add', '-A'])
  git(['-c', 'user.name=E2E', '-c', 'user.email=e2e@example.test', 'commit', '-q', '-m', 'init'])

  let app: ElectronApplication | undefined
  let page!: Page
  try {
    app = await electron.launch({
      args: [path.join(desktop, 'out/main/index.js')],
      env: {
        ...process.env,
        MAESTRLY_SERVER_MODE: '',
        AGENTS_E2E: '1',
        AGENTS_CHANNEL: 'dev',
        AGENTS_INSTANCE: `bulk-delete-e2e-${Date.now()}`,
        AGENTS_USERDATA: profile,
        AGENTS_LOCALE: 'en',
        ELECTRON_RENDERER_URL: '',
        OPENAI_API_KEY: '',
        ANTHROPIC_API_KEY: '',
      },
    })
    page = await app.firstWindow()
    await page.waitForFunction(() => Boolean((window as any).api))

    const call = <T = unknown>(name: string, ...args: unknown[]): Promise<T> =>
      page.evaluate(({ name, args }) => (window as any).api[name](...args), { name, args })

    await call('setOnboardingDone', true)

    // Create a workspace with 4 worktree conversations (including Maestro conversations) and 3 standalone chats.
    const ws = await call<{ id: string }>('addWorkspace', repo)
    await call('createConversation', {
      workspaceId: ws.id,
      branch: 'feat/maestro-1',
      isNewBranch: true,
      mode: 'worktree',
      experience: 'maestro',
      name: 'Maestro Run 1',
    })
    await call('createConversation', {
      workspaceId: ws.id,
      branch: 'feat/maestro-2',
      isNewBranch: true,
      mode: 'worktree',
      experience: 'maestro',
      name: 'Maestro Run 2',
    })
    await call('createConversation', {
      workspaceId: ws.id,
      branch: 'feat/worker-3',
      isNewBranch: true,
      mode: 'worktree',
      name: 'Worker Task 3',
    })
    await call('createConversation', {
      workspaceId: ws.id,
      branch: 'feat/keep-4',
      isNewBranch: true,
      mode: 'worktree',
      name: 'Keep Me 4',
    })

    const chat1 = await call<{ id: string }>('createStandaloneConversation', {})
    await call('renameConversation', chat1.id, 'Standalone A')
    const chat2 = await call<{ id: string }>('createStandaloneConversation', {})
    await call('renameConversation', chat2.id, 'Standalone B')
    const chat3 = await call<{ id: string }>('createStandaloneConversation', {})
    await call('renameConversation', chat3.id, 'Standalone Keep')

    // Reload to ensure the sidebar displays all created conversations cleanly.
    await page.reload()
    await page.waitForFunction(() => Boolean((window as any).api))

    // --- Workspaces tab: Ctrl/Meta+click entry, Shift+click range, tri-state workspace checkbox, search + bulk delete ---
    await page.locator('#sidebar-tab-workspaces').click()
    const wsRows = page.locator('#sidebar-panel-workspaces .conv-item')
    await expect(wsRows).toHaveCount(4)

    // Open the first conversation so we also verify deleting the active conversation clears it cleanly.
    await wsRows.nth(0).click()
    await expect(wsRows.nth(0)).toHaveClass(/conv-selected/)

    // Ctrl+click enters selection mode immediately and selects the clicked row.
    await wsRows.nth(0).click({ modifiers: [process.platform === 'darwin' ? 'Meta' : 'Control'] })
    await expect(page.getByTestId('sidebar-selection-bar')).toBeVisible()
    await expect(page.getByTestId('sidebar-selection-count')).toHaveText('1 selected')

    // Shift+click the third row to select a range of 3.
    await wsRows.nth(2).click({ modifiers: ['Shift'] })

    await expect(page.getByTestId('sidebar-selection-count')).toHaveText('3 selected')
    await expect(page.getByTestId('sidebar-workspace-checkbox')).toHaveAttribute('aria-checked', 'mixed')

    // Clicking the workspace checkbox when mixed selects every conversation in the workspace; clicking again clears them.
    await page.getByTestId('sidebar-workspace-checkbox').click()
    await expect(page.getByTestId('sidebar-selection-count')).toHaveText('4 selected')
    await expect(page.getByTestId('sidebar-workspace-checkbox')).toHaveAttribute('aria-checked', 'true')
    await page.getByTestId('sidebar-workspace-checkbox').click()
    await expect(page.getByTestId('sidebar-delete-selected')).toBeDisabled()
    await expect(page.getByTestId('sidebar-workspace-checkbox')).toHaveAttribute('aria-checked', 'false')

    // Re-select the first 3 via Shift+click range.
    await wsRows.nth(0).click()
    await wsRows.nth(2).click({ modifiers: ['Shift'] })
    await expect(page.getByTestId('sidebar-selection-count')).toHaveText('3 selected')

    // Filtering keeps earlier selections and reports how many are outside the filter.
    const filterInput = page.locator('input[placeholder="Filter conversations…"]')
    await filterInput.fill('Keep Me 4')
    await expect(page.getByTestId('sidebar-selection-hidden')).toContainText('3 filtered out')
    await filterInput.fill('')
    await expect(page.getByTestId('sidebar-selection-hidden')).toHaveCount(0)

    // Open bulk delete dialog and verify all 3 selected items are listed.
    await page.getByTestId('sidebar-delete-selected').click()
    await expect(page.getByTestId('sidebar-bulk-delete-dialog')).toBeVisible()
    await expect(page.getByTestId('sidebar-bulk-delete-item')).toHaveCount(3)

    // Confirm deletion.
    await page.getByTestId('sidebar-bulk-delete-confirm').click()
    await expect(page.getByTestId('sidebar-bulk-delete-dialog')).toBeHidden()
    await expect(page.getByTestId('sidebar-selection-bar')).toBeHidden()
    await expect(wsRows).toHaveCount(1)
    await expect(wsRows.first()).toContainText('Keep Me 4')

    const remainingWsConvs = await call<Array<{ name: string }>>('listConversations', ws.id)
    expect(remainingWsConvs.map((c) => c.name)).toEqual(['Keep Me 4'])

    // --- Chats tab: context menu "Select", Select all, uncheck one, bulk delete ---
    await page.locator('#sidebar-tab-chats').click()
    const chatRows = page.locator('#sidebar-panel-chats .conv-item')
    await expect(chatRows).toHaveCount(3)

    await chatRows.filter({ hasText: 'Standalone A' }).first().click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Select', exact: true }).click()

    await expect(page.getByTestId('sidebar-selection-bar')).toBeVisible()
    await expect(page.getByTestId('sidebar-selection-count')).toHaveText('1 selected')

    // Select all visible chats, then uncheck "Standalone Keep".
    await page.getByTestId('sidebar-select-all').click()
    await expect(page.getByTestId('sidebar-selection-count')).toHaveText('3 selected')
    await chatRows.filter({ hasText: 'Standalone Keep' }).first().click()
    await expect(page.getByTestId('sidebar-selection-count')).toHaveText('2 selected')

    await page.getByTestId('sidebar-delete-selected').click()
    await expect(page.getByTestId('sidebar-bulk-delete-item')).toHaveCount(2)
    await page.getByTestId('sidebar-bulk-delete-confirm').click()
    await expect(page.getByTestId('sidebar-bulk-delete-dialog')).toBeHidden()
    await expect(page.getByTestId('sidebar-selection-bar')).toBeHidden()
    await expect(chatRows).toHaveCount(1)
    await expect(chatRows.first()).toContainText('Standalone Keep')

    const remainingChats = await call<Array<{ name: string }>>('listStandaloneConversations', true)
    expect(remainingChats.map((c) => c.name)).toEqual(['Standalone Keep'])

    // Escape exits selection mode cleanly.
    await page.getByTestId('sidebar-select-mode').click()
    await expect(page.getByTestId('sidebar-selection-bar')).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(page.getByTestId('sidebar-selection-bar')).toBeHidden()
  } finally {
    await app?.close()
    await removeTempDirEventually(root)
  }
})
