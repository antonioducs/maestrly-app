import { _electron as electron } from '@playwright/test'
import binary from 'electron'
import { join } from 'node:path'
import { readFileSync, existsSync } from 'node:fs'
import { setTimeout as sleep } from 'node:timers/promises'
import { root, restrict } from './environment.mjs'
import { fakeProvider } from './fixtures.mjs'
import { desktopMetrics } from './metrics.mjs'

const desktop = join(root, 'apps/desktop')
// Launch the package like `electron apps/desktop` in development, not out/main/index.js: app.getAppPath() then
// resolves apps/desktop/resources, including the materialized Codex runtime (sync-runtime.mjs).
const main = desktop

// Launch, local conversation and loopback provider follow desktop/test/e2e/{conversation-migration,chat-stream-subscription}.
export async function launch(env, login = false) {
  const app = await electron.launch({
    executablePath: login ? binary : restrict,
    args: [
      '--no-sandbox',
      '--no-zygote',
      '--disable-dev-shm-usage',
      '--disable-gpu',
      '--in-process-gpu',
      '--password-store=basic',
      main,
    ],
    cwd: env.HOME,
    env: login
      ? env
      : {
          ...env,
          EVAL_EXEC: binary,
          EVAL_READ: [
            join(root, 'node_modules'),
            join(desktop, 'node_modules'),
            join(desktop, 'out'),
            join(desktop, 'resources'),
            join(desktop, 'package.json'),
            ...['artifact-host', 'protocol', 'bot-fleet-protocol', 'whiteboard'].map((p) => join(root, 'packages', p)),
            env.XAUTHORITY,
            env.EVAL_READ,
          ]
            .filter((p) => p && existsSync(p))
            .join(':'),
        },
    timeout: 25000,
  })
  try {
    const expected = env.AGENTS_USERDATA ?? join(env.XDG_CONFIG_HOME, 'maestrly-app-dev-harness-eval')
    if ((await app.evaluate(({ app }) => app.getPath('userData'))) !== expected)
      throw Error('Unexpected Electron profile')
    const page = await app.firstWindow()
    await page.waitForFunction(() => Boolean(window.api))
    const call = (name, ...args) => page.evaluate(({ name, args }) => window.api[name](...args), { name, args })
    if (!(await call('getOnboardingDone'))) {
      await page.getByRole('button', { name: 'Skip', exact: true }).click()
    }
    return { app, page, call }
  } catch (error) {
    await app.close()
    throw error
  }
}

export async function conversation(job, env) {
  const { repo, dry, models } = job
  const server = dry ? await fakeProvider(repo, Object.values(models)) : null
  if (dry) Object.assign(env, { AGENTS_E2E: '1', AGENTS_USERDATA: join(env.HOME, 'profile') })
  // Landlock rules are inherited and cannot be relaxed in place. Reopen the same
  // profile and conversation only when a read-only plan advances to implementation.
  const open = (write) =>
    launch({ ...env, EVAL_READ: repo, EVAL_WRITE: [env.HOME, env.TMPDIR, ...(write ? [repo] : [])].join(':') })
  let repoWrite = job.initialMode === 'agent'
  let { app, page, call } = await open(repoWrite)
  const stop = async () => {
    if (dry) return app.close()
    const exited = app.waitForEvent('close', { timeout: 10000 })
    await app.evaluate(({ app }) => app.exit(0)).catch(() => {})
    await exited
  }
  let workspace
  const close = async () => {
    try {
      if (workspace) await call('removeWorkspace', workspace.id)
    } finally {
      server?.close()
      await stop()
    }
  }
  try {
    const ok = async (...args) => {
      const result = await call(...args)
      if (!result?.ok) throw Error(args[0] + ' failed')
      return result
    }
    await ok('chatSetMemorySettings', { autoRecall: false, extraction: { enabled: false, selection: null } })
    const fake = dry
      ? await ok('chatAddProvider', {
          name: 'Eval',
          kind: 'openai',
          key: 'fixture-key',
          baseURL: 'http://127.0.0.1:' + server.address().port + '/v1',
        })
      : null
    const { providers } = await call('chatConfig')
    const name = 'Harness ' + repo.split('/').at(-2)
    workspace = await call('addWorkspace', repo)
    const prepared = await call('prepareLocalConversation', {
      workspaceId: workspace.id,
      name,
      intent: { type: 'switch-existing', branch: 'main', ref: { kind: 'local', name: 'main' } },
    })
    if (prepared.status !== 'ready') throw Error('Local conversation not ready')
    const { conversation: chat } = await call('confirmLocalConversation', { token: prepared.token })
    if (chat?.cwd !== repo) throw Error('Conversation outside fixture')
    const id = chat.id
    await ok('chatSetConvTools', id, { app: false, imageGen: false })
    await ok('chatSetModelFallbackPinned', id, true)
    let seen = 0
    const log = join(await app.evaluate(({ app }) => app.getPath('userData')), 'logs/chat-stream-diag.jsonl')
    const diagnostic = () => {
      const entries = []
      if (existsSync(log))
        for (const line of readFileSync(log, 'utf8').split('\n')) {
          if (!line.includes(id)) continue
          try {
            const event = JSON.parse(line)
            if (event.conv === id) entries.push(event)
          } catch {
            /* A concurrent append can leave the last line incomplete. */
          }
        }
      return entries
    }
    async function turn(provider, step, switching) {
      const write = step.mode === 'agent'
      if (repoWrite !== write) {
        await stop()
        ;({ app, page, call } = await open(write))
        repoWrite = write
        if ((await call('chatHistoryPage', id, { limit: 200 })).messages.length !== seen)
          throw Error('Lost conversation after relaunch')
      }
      const modelId = models[provider]
      const kind = provider + '-subscription'
      if (!dry && !(await call('chatSubscriptionStatus', kind, true)).authenticated)
        throw Error('Check login for ' + provider)
      const providerId = fake?.id ?? providers.find((p) => p.kind === kind && !p.accountId)?.id
      if (!providerId || !(await call('chatModels', providerId)).includes(modelId))
        throw Error('Check login and model catalog for ' + provider)
      if (switching) {
        await page.reload()
        await page.locator('li.conv-item').filter({ hasText: name }).click()
        await page.locator('button[aria-keyshortcuts="Control+Shift+M"]:visible').click()
        await page
          .locator('button[aria-selected] span[title="' + modelId + '"]')
          .first()
          .click()
        // Poll from Node: page.waitForFunction treats an async predicate's Promise as truthy and returns at once,
        // before the product validates the new provider's model and stores the selection.
        const deadline = Date.now() + 30000
        for (;;) {
          const selected = await call('chatGetSelection', id)
          if (selected?.providerId === providerId && selected.modelId === modelId) break
          if (Date.now() > deadline) throw Error('Model picker did not select ' + modelId)
          await sleep(200)
        }
      } else await ok('chatSetSelection', id, { providerId, modelId })
      await ok('chatSetMode', id, step.mode)
      const expected = write ? 'full' : 'ask'
      await ok('chatSetPermMode', id, expected)
      const permissions = { permMode: await call('chatGetPermMode', id), repoWrite }
      if (permissions.permMode !== expected) throw Error('Permission mismatch')
      if (dry) {
        const writable = await app.evaluate(
          (_, probe) => {
            const fs = process.getBuiltinModule('fs')
            try {
              fs.writeFileSync(probe, 'probe', { flag: 'wx' })
              fs.unlinkSync(probe)
              return true
            } catch (error) {
              if (error.code === 'EACCES') return false
              throw error
            }
          },
          join(repo, '.permission-check')
        )
        if (writable !== repoWrite) throw Error('Desktop Landlock mismatch')
      }
      await ok('chatSetFastMode', id, false)
      await ok('chatSetReasoning', id, job.effort)
      const selection = await call('chatGetSelection', id)
      const actual = {
        providerId: selection?.providerId,
        modelId: selection?.modelId,
        reasoning: await call('chatGetReasoning', id),
        mode: await call('chatGetMode', id),
      }
      const wanted = { providerId, modelId, reasoning: job.effort, mode: step.mode }
      if (JSON.stringify(actual) !== JSON.stringify(wanted))
        throw Error('Selection mismatch: ' + JSON.stringify(actual) + ' instead of ' + JSON.stringify(wanted))
      const offset = diagnostic().length
      await ok('chatSend', id, step.text)
      let harness = null
      for (;;) {
        const state = await call('chatRuntime', id)
        harness = state.activeHarnessProfile ?? harness
        const asked = Boolean(state.pendingPermissions.length || state.pendingQuestions.length)
        if (asked) await call('chatStop', id)
        if (asked || !state.streaming) {
          const history = await call('chatHistoryPage', id, { limit: 200 })
          if (history.hasMore) throw Error('Truncated history')
          const messages = history.messages.slice(seen).filter((m) => m.role === 'assistant' && !m.internal)
          if (messages.length || asked) {
            seen = history.messages.length
            const events = diagnostic()
            const metrics = desktopMetrics(
              messages,
              modelId,
              asked,
              harness,
              events.length < offset ? events : events.slice(offset)
            )
            return { ...metrics, permissions }
          }
        }
        await sleep(200)
      }
    }
    return { turn, close }
  } catch (error) {
    await close()
    throw error
  }
}
