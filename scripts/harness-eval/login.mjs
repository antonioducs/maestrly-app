import { spawnSync } from 'node:child_process'
import { chmodSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { Writable } from 'node:stream'
import { setTimeout as sleep } from 'node:timers/promises'
import { base, directory, executables, environment, installedRuntime, maestrlyUserData } from './environment.mjs'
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
const kind = provider + '-subscription'
const signedIn = (status) => status.authenticated && status.state === 'signed-in'

// Pasted input stays off the terminal buffer: it may hold an authorization code.
function hiddenLines(onLine) {
  const lines = createInterface({
    input: process.stdin,
    output: new Writable({ write: (_chunk, _encoding, done) => done() }),
    terminal: true,
  })
  lines.on('line', (line) => void onLine(line.trim()))
  return () => {
    lines.close()
    process.stdin.pause()
  }
}

// Only the loopback redirect of this sign-in may be replayed; anything else is treated as a typed code.
function loopbackUrl(text) {
  try {
    const url = new URL(text)
    return url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ? url : null
  } catch {
    return null
  }
}

async function close(app) {
  await app.evaluate(({ app }) => app.exit(0)).catch(() => app.close().catch(() => {}))
}

async function clickSignIn(page) {
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  await page.locator('[data-account-chip="' + kind + '"]').click()
  const card = page.locator('[data-subscription-provider="' + kind + '"][data-subscription-account="default"]')
  await card.getByRole('button', { name: /^(Sign in with |Install & connect|Retry & connect)/ }).click()
  return card
}

// Codex and Claude: start the sign-in from the account card, print the captured links, and replay what the owner
// pastes. The VM has no browser the owner can see, so nothing is opened here.
async function cardSignIn(opened) {
  const { app, page, call } = await launch(env, true)
  // Electron runs /usr/bin/xdg-open by absolute path, so its own launches are captured in the main process. The
  // capture appends to the file: the main-process inspector stops answering once a Claude sign-in starts, and a
  // failed app.evaluate makes Playwright close the app, so nothing may evaluate there after the click.
  await app.evaluate(({ shell }, file) => {
    const { appendFileSync } = process.getBuiltinModule('node:fs')
    shell.openExternal = async (url) => appendFileSync(file, String(url) + '\n')
  }, opened)
  let stop = () => {}
  try {
    if (signedIn(await call('chatSubscriptionStatus', kind, true))) return
    await clickSignIn(page)
    console.log(
      '\nOpen the sign-in link below in YOUR OWN browser and sign in.\n' +
        'When the browser ends on an address starting with http://localhost or http://127.0.0.1 (the page will\n' +
        'fail to load, which is expected), copy that whole address and paste it here, then press Enter.\n' +
        (provider === 'claude' ? 'If Claude shows a code instead, paste the code.\n' : '') +
        'Input is hidden.\n'
    )
    const stopInput = hiddenLines(async (line) => {
      if (!line) return
      const url = loopbackUrl(line)
      try {
        if (url) {
          const response = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(30000) })
          console.log('Callback delivered (HTTP ' + response.status + '). Finishing sign-in…')
        } else if (provider === 'claude') {
          const result = await call('chatClaudeSubscriptionSubmitCode', line)
          console.log(result.ok ? 'Code sent. Finishing sign-in…' : 'Code rejected (' + result.error + '). Try again.')
        } else {
          console.log('Paste the full http://localhost… or http://127.0.0.1… address from the browser.')
        }
      } catch (error) {
        console.log('Could not deliver that input: ' + (error?.message ?? error) + '. Try again.')
      }
    })
    const shown = new Set()
    const showLinks = (extra = '') => {
      const links = readFileSync(opened, 'utf8').split('\n').concat(extra)
      for (const link of links.map((l) => l.trim()).filter((l) => /^https:\/\//.test(l) && !shown.has(l))) {
        shown.add(link)
        console.log('Sign-in link:\n' + link + '\n')
      }
    }
    // Claude holds the status lock for its whole sign-in, so links are printed apart from the status calls.
    const printer = setInterval(showLinks, 1000)
    stop = () => {
      clearInterval(printer)
      stopInput()
    }
    // A cached status once reported a sign-in that never happened, so confirm each candidate with a refresh.
    // Refresh only then: forcing it on every poll would re-probe the runtime while its login is in progress.
    const deadline = Date.now() + 900000
    let lastError = ''
    for (;;) {
      const status = await call('chatSubscriptionStatus', kind, false)
      if (signedIn(status) && signedIn(await call('chatSubscriptionStatus', kind, true))) return
      showLinks(status.authUrl ?? '')
      const error = status.state === 'error' ? (status.error ?? 'unknown') : ''
      if (error && error !== lastError) console.log('Sign-in error: ' + error + ' (retry: rerun this command)')
      lastError = error
      if (Date.now() > deadline) throw Error('Sign-in timed out for ' + provider)
      await sleep(2000)
    }
  } finally {
    stop()
    await close(app)
  }
}

// Antigravity 1.5.32 opens a local onboarding page instead of Google's sign-in, which the account card ignores and
// which cannot be reached from another machine. The account is the runtime's own HOME with a file token, so the
// official link-and-code login of the very runtime Maestrly installed signs it in.
async function antigravitySignIn() {
  const current = () => {
    try {
      return installedRuntime('antigravity-acp-runtime')
    } catch {
      return null
    }
  }
  let runtime = current()
  if (!runtime) {
    console.log('Installing the Google AI runtime in the isolated instance…')
    const { app, page } = await launch(env, true)
    try {
      const card = await clickSignIn(page)
      const deadline = Date.now() + 600000
      while (!(runtime = current())) {
        if (Date.now() > deadline) throw Error('The Google AI runtime did not install')
        await sleep(2000)
      }
      await card
        .getByRole('button', { name: 'Cancel' })
        .click({ timeout: 5000 })
        .catch(() => {})
    } finally {
      await close(app)
    }
  }
  const account = join(maestrlyUserData, 'antigravity', 'accounts', 'default')
  console.log('Google AI runtime ' + runtime.version + '. Follow its prompts: open the link, then paste the code.\n')
  // Same process environment as buildAntigravityProcessEnv in the desktop app.
  const child = spawnSync(join(runtime.dir, 'antigravity'), logins.antigravity, {
    cwd: directory(join(account, 'work')),
    env: {
      PATH: env.PATH,
      LANG: env.LANG,
      TERM: env.TERM,
      TMPDIR: env.TMPDIR,
      HOME: account,
      USERPROFILE: account,
      GEMINI_HOME: join(account, '.gemini'),
      AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1',
      AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
    },
    stdio: 'inherit',
  })
  if (child.error) throw child.error
  if (child.status !== 0) throw Error('Antigravity login exited with ' + child.status)
}

if (arm === 'cli') {
  const child = spawnSync(executables(join(base, 'runtime'))[provider], logins[provider], {
    cwd: home,
    env,
    stdio: 'inherit',
  })
  if (child.error) throw child.error
  process.exitCode = child.status ?? 1
} else {
  // Runtimes that call xdg-open through PATH hit this shim instead of opening a browser on the VM.
  const shim = directory(join(home, 'tmp', 'open-shim'))
  const opened = join(shim, 'opened.txt')
  writeFileSync(opened, '')
  writeFileSync(join(shim, 'xdg-open'), '#!/bin/sh\nprintf "%s\\n" "$1" >> "$EVAL_OPENED"\n')
  chmodSync(join(shim, 'xdg-open'), 0o700)
  Object.assign(env, { PATH: shim + ':' + env.PATH, BROWSER: join(shim, 'xdg-open'), EVAL_OPENED: opened })
  if (provider === 'antigravity') await antigravitySignIn()
  else await cardSignIn(opened)
  const { app, call } = await launch(env, true)
  try {
    const confirmed = await call('chatSubscriptionStatus', kind, true)
    if (!signedIn(confirmed))
      throw Error('Sign-in not confirmed for ' + provider + ': ' + (confirmed.error ?? confirmed.state))
    console.log('Connected:', provider, confirmed.planType ? '(' + confirmed.planType + ')' : '')
  } finally {
    await close(app)
  }
}
