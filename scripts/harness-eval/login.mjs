import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { base, executables, environment } from './environment.mjs'
import { launch } from './desktop.mjs'

process.umask(0o077)
const [arm, provider] = process.argv.slice(2)
const logins = {
  codex: ['login', '--device-auth'],
  claude: ['auth', 'login', '--claudeai'],
  antigravity: ['login', '--no-browser'],
}
if (process.env.CI || !process.stdin.isTTY || !['cli', 'maestrly'].includes(arm) || !Object.hasOwn(logins, provider)) {
  throw Error('Use an interactive terminal outside CI: node login.mjs maestrly|cli codex|claude|antigravity')
}
const home = join(base, arm === 'cli' ? provider : arm)
const env = environment(home, join(home, 'tmp'))
for (const key of ['DISPLAY', 'XAUTHORITY']) if (process.env[key]) env[key] = process.env[key]
if (arm === 'cli') {
  const child = spawnSync(executables(join(base, 'runtime'))[provider], logins[provider], {
    cwd: home,
    env,
    stdio: 'inherit',
  })
  if (child.error) throw child.error
  process.exitCode = child.status ?? 1
} else {
  const { app, page, call } = await launch(env, true)
  const kind = provider + '-subscription'
  try {
    if (!(await call('chatSubscriptionStatus', kind, true)).authenticated) {
      await page.getByRole('button', { name: 'Settings', exact: true }).click()
      await page.locator('[data-account-chip="' + kind + '"]').click()
      const card = page.locator('[data-subscription-provider="' + kind + '"][data-subscription-account="default"]')
      await card.getByRole('button', { name: /^(Sign in with |Install & connect|Retry & connect)/ }).click()
      console.log('Finish sign-in in the isolated window. Retry there if necessary.')
      await page.waitForFunction(async (k) => (await window.api.chatSubscriptionStatus(k, false)).authenticated, kind, {
        polling: 1500,
        timeout: 900000,
      })
    }
    console.log('Connected:', provider)
  } finally {
    await app.evaluate(({ app }) => app.exit(0)).catch(() => {})
  }
}
