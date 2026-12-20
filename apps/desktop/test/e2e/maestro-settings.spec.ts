import { execFileSync } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  test as base,
  expect,
  _electron as electron,
  type ElectronApplication,
  type Page,
  type Locator,
} from '@playwright/test'
import type { Api } from '../../src/preload'
import { desktop, instanceEnv } from './helpers/remote-host'
import { removeTempDirEventually } from './helpers/temp-cleanup'

declare const window: { api: Api; confirm(message?: string): boolean }
type Fixture = { app: ElectronApplication; page: Page; root: string; providerId: string }
const test = base.extend<{ maestro: Fixture }>({
  maestro: async ({ browserName }, use) => {
    const root = mkdtempSync(path.join(os.tmpdir(), `maestro-settings-${browserName}-`))
    const app = await electron.launch({
      args: [path.join(desktop, 'out/main/index.js')],
      env: instanceEnv(path.join(root, 'profile'), path.basename(root)),
    })
    try {
      const page = await app.firstWindow()
      await page.setViewportSize({ width: 1280, height: 800 })
      await page.waitForFunction(() => Boolean(window.api))
      const providerId = await page.evaluate(async () => {
        const api = window.api
        await api.setOnboardingDone(true)
        const provider = await api.chatAddProvider({
          name: 'Fixture',
          kind: 'openai',
          key: 'fixture-key',
          baseURL: 'http://127.0.0.1:1/v1',
        })
        if (!provider.ok || !provider.id) throw new Error('Could not create provider')
        const providerId = provider.id
        await api.chatSetDefault({ providerId, modelId: 'model-00', reasoning: 'medium' })
        const { config } = await api.chatMaestroGetGlobal()
        config.pool[0]!.label = 'Builder'
        await api.chatMaestroSetGlobal(config)
        for (const [name, modelId, reasoning] of [
          ['Alpha', 'model-01', 'low'],
          ['Beta', 'model-02', 'high'],
        ] as const) {
          const result = await api.chatMaestroStrategyProfilesCreate({
            name,
            config,
            orchestrator: { providerId, modelId, reasoning, fastMode: false },
          })
          if (!result.ok) throw new Error(result.error)
        }
        return providerId
      })
      await app.evaluate(({ ipcMain }) => {
        ipcMain.removeHandler('chat:models')
        ipcMain.handle('chat:models', () => Array.from({ length: 30 }, (_, i) => 'model-' + String(i).padStart(2, '0')))
        ipcMain.removeHandler('chat:model-meta')
        ipcMain.handle('chat:model-meta', async (_, id) => {
          if (id === 'model-02') await new Promise((resolve) => setTimeout(resolve, 150))
          const reasoningEfforts =
            id === 'model-01'
              ? ['low']
              : id === 'model-02'
                ? ['high']
                : ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'persistent']
          return { reasoning: true, reasoningEfforts }
        })
        ipcMain.removeHandler('chat:subagent-profiles:model-meta')
        ipcMain.handle('chat:subagent-profiles:model-meta', () => ({ status: 'unavailable', meta: null }))
      })
      await page.reload()
      await use({ app, page, root, providerId })
    } finally {
      await app.close()
      await removeTempDirEventually(root)
    }
  },
})

async function conversation({ page, root, providerId }: Fixture, experience: 'standard' | 'maestro' = 'maestro') {
  const repository = path.join(root, 'repo')
  execFileSync('git', ['init', '-q', '-b', 'main', repository])
  execFileSync(
    'git',
    ['-c', 'user.name=E2E', '-c', 'user.email=e2e@example.test', 'commit', '--allow-empty', '-qm', 'fixture'],
    { cwd: repository }
  )
  await page.evaluate(
    async ({ repository, providerId, experience }) => {
      const workspace = await window.api.addWorkspace(repository)
      const conversation = await window.api.createConversation({
        workspaceId: workspace.id,
        branch: 'feat/fixture',
        isNewBranch: true,
        mode: 'worktree',
        experience,
        name: 'Editor fixture',
      })
      await window.api.chatSetSelection(conversation.id, { providerId, modelId: 'model-00' })
    },
    { repository, providerId, experience }
  )
  await page.reload()
  await page.locator('li.conv-item', { hasText: 'Editor fixture' }).first().click()
  if (experience === 'standard') return page.locator('body')
  await page.getByRole('button', { name: 'Maestro controls' }).click()
  return page.locator('[data-maestro-panel]')
}

async function settings(page: Page) {
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  await page.locator('#chat-settings-tab-maestro').click()
  return page.locator('#chat-settings-panel-maestro')
}

const effort = (panel: Locator) => panel.locator('button[aria-keyshortcuts="Control+Tab"]')
const model = (panel: Locator) => panel.locator('button[aria-keyshortcuts$="Shift+M"]')

test('conversation menus keep both ends reachable after resizing', async ({ maestro }) => {
  const panel = await conversation(maestro)
  await panel.getByRole('button', { name: /Orchestrator profile/ }).click()
  for (const height of [800, 460]) {
    await effort(panel).click()
    await maestro.page.setViewportSize({ width: 1050, height })
    const menu = effort(panel).locator('..').locator(':scope > div')
    await expect(menu).toBeInViewport({ ratio: 1, timeout: 3000 })
    await maestro.page.screenshot({ path: test.info().outputPath(`effort-${height}.png`) })
    const options = menu.getByRole('button')
    await options.first().click({ timeout: 3000 })
    await effort(panel).click()
    await options.last().click({ timeout: 3000 })
    await model(panel).click()
    const rows = panel.locator('button[aria-selected]')
    await expect(rows).toHaveCount(30)
    await expect(model(panel).locator('..').locator(':scope > div')).toBeInViewport({ ratio: 1, timeout: 3000 })
    await rows.first().click({ timeout: 3000 })
    await model(panel).click()
    await rows.last().scrollIntoViewIfNeeded()
    await expect(model(panel).locator('..').getByRole('textbox')).toBeInViewport({ ratio: 1 })
    await maestro.page.screenshot({ path: test.info().outputPath(`models-${height}.png`) })
    await rows.last().click({ timeout: 3000 })
    await expect(model(panel)).toContainText('model-29')
  }
})

test('the standard chat composer still opens both pickers', async ({ maestro }) => {
  const chat = await conversation(maestro, 'standard')
  await effort(chat).click()
  await chat.getByRole('button', { name: 'low', exact: true }).click()
  await expect(effort(chat)).toHaveText('low')
  await model(chat).click()
  await chat.locator('button[aria-selected]').filter({ hasText: 'model-29' }).click()
  await expect(model(chat)).toContainText('model-29')
})

async function editResource(panel: Locator, save: Locator) {
  const id = panel.getByRole('textbox', { name: /^ID/ })
  await id.click()
  await id.selectText()
  await id.pressSequentially('frontend-design')
  await expect(id).toBeFocused({ timeout: 1000 })
  await expect(id).toHaveValue('frontend-design')
  await id.press('ArrowLeft')
  await id.press('x')
  await expect(id).toHaveValue('frontend-desigxn')
  await id.fill(' FRONTEND!! ')
  await expect(id).toHaveAccessibleDescription(/Duplicate resource ID/)
  await expect(save).toBeDisabled()
  await id.fill('frontend-design')
  const name = panel.getByRole('textbox', { name: /^Name/ })
  await name.fill('   ')
  await expect(name).toHaveAccessibleDescription(/required/i)
  await expect(save).toBeDisabled()
  await name.fill('Builder')
  const description = panel.getByRole('textbox', { name: /^Description/ })
  for (const value of ['', '   ']) {
    await description.fill(value)
    await expect(description).toHaveAttribute('aria-invalid', 'true')
    await expect(description).toHaveAccessibleDescription(/required/i)
    await expect(save).toBeDisabled()
  }
  await description.fill('Build interfaces')
  await expect(save).toBeEnabled()
}

test('conversation keeps focus and validates before saving', async ({ maestro }) => {
  const panel = await conversation(maestro)
  await panel.getByRole('button', { name: 'Open Builder' }).click()
  const save = panel.getByRole('button', { name: 'Save conversation override' })
  await editResource(panel, save)
  await save.click()
  await expect(panel.getByRole('button', { name: 'Open Builder' })).toBeVisible()
})

test('settings keeps focus and validates before saving', async ({ maestro: { page } }) => {
  const panel = await settings(page)
  await panel.getByRole('button', { name: /Builder/ }).click()
  const save = panel.getByRole('button', { name: 'Save global default' })
  await editResource(panel, save)
  await save.click()
  await expect(save).toBeDisabled()
  await expect
    .poll(() => page.evaluate(async () => (await window.api.chatMaestroGetGlobal()).config.pool[0]?.id))
    .toBe('frontend-design')
})

test('settings switches independent built-in pools and protects unsaved edits', async ({
  maestro: { page, providerId },
}) => {
  await page.evaluate(async (providerId) => {
    const { items } = await window.api.chatMaestroStrategyProfilesList()
    for (const [strategy, modelId] of [
      ['fast', 'model-12'],
      ['balanced', 'model-23'],
    ]) {
      const config = items.find((item) => item.id === 'builtin:' + strategy)!.config
      config.pool[0]!.candidates = [{ providerId, modelId, effort: 'medium' }]
      if (!(await window.api.chatMaestroSetGlobal(config)).ok) throw new Error('Could not seed pool')
    }
  }, providerId)
  const panel = await settings(page)
  const balanced = panel.getByRole('radio', { name: 'Balanced' })
  const fast = panel.getByRole('radio', { name: 'Fast' })
  const save = panel.getByRole('button', { name: 'Save global default' })
  await expect(panel.getByText('model-23', { exact: true })).toBeVisible()
  await fast.click()
  await expect(panel.getByText('model-12', { exact: true })).toBeVisible()
  await expect(panel.getByText('model-23', { exact: true })).toBeHidden()
  await panel.getByRole('button', { name: /Explorer/ }).click()
  const name = panel.getByRole('textbox', { name: /^Name/ })
  await name.fill('Quick Scout')
  await page.evaluate(() => {
    window.confirm = () => false
  })
  await balanced.click()
  await expect(fast).toHaveAttribute('aria-checked', 'true')
  await expect(name).toHaveValue('Quick Scout')
  await save.click()
  await expect(name).toBeHidden()
  await balanced.click()
  await expect(panel.getByRole('button', { name: /Builder/ })).toBeVisible()
  await expect(panel.getByText('model-23', { exact: true })).toBeVisible()
  await fast.click()
  await expect(panel.getByRole('button', { name: /Quick Scout/ })).toBeVisible()
  await expect(save).toBeDisabled()
  await balanced.click()
  await save.click()
  await expect
    .poll(() => page.evaluate(async () => (await window.api.chatMaestroGetGlobal()).config.strategy))
    .toBe('balanced')
  await page.reload()
  await settings(page)
  await fast.click()
  await expect(panel.getByText('model-12', { exact: true })).toBeVisible()
  await expect(panel.getByRole('button', { name: /Quick Scout/ })).toBeVisible()
})

test('the conversation panel loads the strategy pool without changing the global default', async ({ maestro }) => {
  const panel = await conversation(maestro)
  await panel.getByRole('button', { name: 'Fast', exact: true }).click()
  await expect(panel.getByRole('button', { name: 'Open Explorer' })).toBeVisible()
  await panel.getByRole('button', { name: 'Save conversation override' }).click()
  await expect(panel.getByRole('button', { name: 'Use global' })).toBeVisible()
  const global = await maestro.page.evaluate(async () => (await window.api.chatMaestroGetGlobal()).config)
  expect(global.strategy).toBe('balanced')
  expect(global.pool[0]?.label).toBe('Builder')
})

async function selectProfile(page: Page, name: string) {
  await page
    .locator('#chat-settings-panel-maestro')
    .getByRole('button', { name: /Editing/ })
    .click()
  await page.getByRole('menuitem', { name: new RegExp(name) }).click()
}

test('a saved profile survives switching, discarding edits and reopening settings', async ({ maestro: { page } }) => {
  const panel = await settings(page)
  await selectProfile(page, 'Alpha')
  await panel.getByRole('button', { name: /Builder/ }).click()
  const description = panel.getByRole('textbox', { name: /^Description/ })
  const update = panel.getByRole('button', { name: /Update "Alpha"/ })
  await description.fill(' ')
  await expect(update).toBeDisabled()
  await page.screenshot({ path: test.info().outputPath('description.png') })
  await panel.getByRole('button', { name: /Builder/ }).click()
  await expect(panel.getByText(/Agent 1 .*Builder.*Description is required/)).toBeVisible()
  await panel.getByRole('button', { name: /Builder/ }).click()
  await panel.getByRole('button', { name: /Editing/ }).click()
  await expect(page.getByRole('menuitem', { name: /Save as new strategy/ })).toHaveAttribute('aria-disabled', 'true')
  await page.keyboard.press('Escape')
  await description.fill('Only Alpha')
  await update.click()
  await expect(description).toBeHidden()
  await panel.getByRole('button', { name: /Builder/ }).click()
  await selectProfile(page, 'Beta')
  await expect(description).toBeHidden()
  await panel.getByRole('button', { name: /Builder/ }).click()
  await expect(description).not.toHaveValue('Only Alpha')
  await description.fill('Temporary')
  await page.evaluate(() => {
    window.confirm = () => true
  })
  await panel.getByRole('button', { name: 'Discard changes' }).click()
  await expect(description).not.toHaveValue('Temporary')
  await selectProfile(page, 'Alpha')
  await expect(effort(panel)).toHaveText('low')
  await page.reload()
  await settings(page)
  await expect(update).toBeDisabled()
  await panel.getByRole('button', { name: /Builder/ }).click()
  await expect(description).toHaveValue('Only Alpha')
})

test('switching strategies preserves incompatible efforts and isolates late saves', async ({
  maestro: { page, app },
}) => {
  await app.evaluate(({ ipcMain }) => {
    const state = globalThis as typeof globalThis & { writes: number; finish: () => void }
    state.writes = 0
    ipcMain.removeHandler('chat:set-default')
    ipcMain.handle('chat:set-default', async () => {
      state.writes++
      await new Promise<void>((resolve) => {
        state.finish = resolve
      })
      return { ok: true }
    })
  })
  const writes = () => app.evaluate(() => (globalThis as typeof globalThis & { writes: number }).writes)
  const panel = await settings(page)
  await expect(effort(panel)).toHaveText('medium')
  await selectProfile(page, 'Alpha')
  await expect(effort(panel)).toHaveText('low', { timeout: 2000 })
  await selectProfile(page, 'Beta')
  await expect(effort(panel)).toHaveText('high', { timeout: 2000 })
  await expect(panel.getByText('Everything saved')).toBeVisible()
  await selectProfile(page, 'Global default')
  await expect(effort(panel)).toHaveText('medium')
  expect(await writes()).toBe(0)
  await effort(panel).click()
  await panel.getByRole('button', { name: 'high', exact: true }).click()
  await expect.poll(writes).toBe(1)
  await selectProfile(page, 'Alpha')
  await app.evaluate(() => (globalThis as typeof globalThis & { finish: () => void }).finish())
  await expect(effort(panel)).toHaveText('low')
  await expect(model(panel)).toContainText('model-01')
  await expect(panel.getByText('Everything saved')).toBeVisible()
  await selectProfile(page, 'Global default')
  await expect(effort(panel)).toHaveText('high')
  expect(await writes()).toBe(1)
})

test('an import requested in another profile cannot overwrite the active draft', async ({ maestro: { page, app } }) => {
  const panel = await settings(page)
  await selectProfile(page, 'Alpha')
  await app.evaluate(({ ipcMain }) => {
    ipcMain.removeHandler('chat:subagent-profiles:catalog')
    ipcMain.handle('chat:subagent-profiles:catalog', async () => {
      await new Promise<void>((resolve) => {
        ;(globalThis as typeof globalThis & { resumeImport: () => void }).resumeImport = resolve
      })
      return { agents: [{ name: 'late-agent', description: 'Imported' }] }
    })
  })
  await panel.getByRole('button', { name: 'Import agents' }).click()
  await selectProfile(page, 'Beta')
  await panel.getByRole('button', { name: /Builder/ }).click()
  const description = panel.getByRole('textbox', { name: /^Description/ })
  await description.fill('Keep this edit')
  await app.evaluate(() => (globalThis as typeof globalThis & { resumeImport: () => void }).resumeImport())
  await panel.getByRole('button', { name: /Update "Beta"/ }).click()
  await expect(description).toBeHidden()
  const saved = await page.evaluate(async () =>
    (await window.api.chatMaestroStrategyProfilesList()).items.find((item) => item.name === 'Beta')
  )
  expect(saved?.config.pool[0]?.description).toBe('Keep this edit')
  expect(saved?.config.pool.map((item) => item.id)).not.toContain('late-agent')
})
