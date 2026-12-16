import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  ANTIGRAVITY_LOGIN_CODE_MAX_LENGTH,
  CLAUDE_LOGIN_CODE_MAX_LENGTH,
  type ChatSubscriptionAuthStatus,
  type ChatSubscriptionCodeResult,
} from '../../src/shared/chat'
import { remoteChannelRefusal } from '../../src/shared/host-channels'
import type { RemoteHostInfo } from '../../src/shared/remote-bridge'
import enChat from '../../src/shared/i18n/en/chat'
import ptBrChat from '../../src/shared/i18n/pt-BR/chat'
import { makeHostApi } from '../../src/preload/host-api'
import { HostConnection } from '../../src/main/remote-host/client/host-connection'
import { IpcHandlerTable } from '../../src/main/remote-host/ipc-handler-table'
import { RemoteUiHub } from '../../src/main/remote-host/server/remote-ui-hub'

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
import { SubscriptionManualSignIn } from '../../src/renderer/components/chat/accounts/ClaudeSubscriptionHelp'
import {
  createManualSignInSubmitter,
  MANUAL_SIGN_IN_COPY,
  manualSignInUrlFor,
  mergeSigningInStatus,
} from '../../src/renderer/components/chat/accounts/manual-sign-in'

const manualSignInSource = readFileSync(
  new URL('../../src/renderer/components/chat/accounts/manual-sign-in.ts', import.meta.url),
  'utf8'
)
const helpSource = readFileSync(
  new URL('../../src/renderer/components/chat/accounts/ClaudeSubscriptionHelp.tsx', import.meta.url),
  'utf8'
)
const subscriptionAccountSource = readFileSync(
  new URL('../../src/renderer/components/chat/accounts/SubscriptionAccount.tsx', import.meta.url),
  'utf8'
)

const GOOGLE_MANUAL_URL =
  'https://accounts.google.com/o/oauth2/v2/auth?redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&state=s1'
const GOOGLE_AUTH_URL =
  'https://accounts.google.com/o/oauth2/v2/auth?redirect_uri=http%3A%2F%2Flocalhost%3A43210%2F&state=s0'
const CLAUDE_MANUAL_URL =
  'https://claude.com/cai/oauth/authorize?code=true&redirect_uri=https%3A%2F%2Fplatform.claude.com%2Foauth%2Fcode%2Fcallback&state=c1'

const closers: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close()
})

describe('manual sign-in URL selection and status merging', () => {
  it('distinguishes Google manual sign-in from a legacy loopback sign-in', () => {
    expect(
      manualSignInUrlFor(
        'antigravity-subscription',
        { state: 'signing-in', authenticated: false, manualUrl: GOOGLE_MANUAL_URL },
        null
      )
    ).toBe(GOOGLE_MANUAL_URL)

    expect(
      manualSignInUrlFor(
        'antigravity-subscription',
        { state: 'signing-in', authenticated: false, authUrl: GOOGLE_AUTH_URL },
        null
      )
    ).toBeUndefined()
  })

  it('preserves Claude manual sign-in from loginInstructions.manualUrl and status.manualUrl', () => {
    expect(
      manualSignInUrlFor(
        'claude-subscription',
        { state: 'signing-in', authenticated: false },
        { ok: true, manualUrl: CLAUDE_MANUAL_URL }
      )
    ).toBe(CLAUDE_MANUAL_URL)

    expect(
      manualSignInUrlFor(
        'claude-subscription',
        { state: 'signing-in', authenticated: false, manualUrl: CLAUDE_MANUAL_URL },
        null
      )
    ).toBe(CLAUDE_MANUAL_URL)
  })

  it('returns undefined when not signing in or for providers without manual code submission', () => {
    for (const status of [
      null,
      { state: 'signed-out', authenticated: false, manualUrl: GOOGLE_MANUAL_URL } as ChatSubscriptionAuthStatus,
      { state: 'signed-in', authenticated: true, manualUrl: GOOGLE_MANUAL_URL } as ChatSubscriptionAuthStatus,
      { state: 'error', authenticated: false, manualUrl: GOOGLE_MANUAL_URL } as ChatSubscriptionAuthStatus,
      { state: 'unavailable', authenticated: false, manualUrl: GOOGLE_MANUAL_URL } as ChatSubscriptionAuthStatus,
    ]) {
      expect(manualSignInUrlFor('antigravity-subscription', status, null)).toBeUndefined()
      expect(
        manualSignInUrlFor('claude-subscription', status, { ok: true, manualUrl: CLAUDE_MANUAL_URL })
      ).toBeUndefined()
    }

    for (const kind of [
      'codex-subscription',
      'github-copilot-subscription',
      'cursor-subscription',
      'grok-subscription',
    ] as const) {
      expect(
        manualSignInUrlFor(kind, { state: 'signing-in', authenticated: false, manualUrl: GOOGLE_MANUAL_URL }, null)
      ).toBeUndefined()
    }
  })

  it('keeps an already-broadcast manualUrl or authUrl when login() replies with bare signing-in status', () => {
    const withManual: ChatSubscriptionAuthStatus = {
      state: 'signing-in',
      authenticated: false,
      manualUrl: GOOGLE_MANUAL_URL,
    }
    const withAuth: ChatSubscriptionAuthStatus = {
      state: 'signing-in',
      authenticated: false,
      authUrl: GOOGLE_AUTH_URL,
    }
    const bare: ChatSubscriptionAuthStatus = { state: 'signing-in', authenticated: false }

    expect(mergeSigningInStatus(withManual, bare)).toBe(withManual)
    expect(mergeSigningInStatus(withAuth, bare)).toBe(withAuth)
    expect(mergeSigningInStatus({ state: 'signed-out', authenticated: false }, withManual)).toBe(withManual)
    expect(mergeSigningInStatus(null, undefined)).toEqual(bare)
  })
})

describe('manual sign-in submitter', () => {
  it('accepts a Google authorization code or full callback URL and trims surrounding whitespace', async () => {
    const received: string[] = []
    const submitter = createManualSignInSubmitter('antigravity-subscription', async (code) => {
      received.push(code)
      return { ok: true }
    })

    const rawCodeOutcome = await submitter.submit('  4/0A-google-auth-code  ')
    expect(rawCodeOutcome).toEqual({ status: 'sent' })
    expect(received).toEqual(['4/0A-google-auth-code'])

    submitter.reset()
    const callbackUrl = 'https://antigravity.google/oauth-callback?state=abc123&code=4/0A-google-auth-code&scope=email'
    const urlOutcome = await submitter.submit(`  ${callbackUrl}\n`)
    expect(urlOutcome).toEqual({ status: 'sent' })
    expect(received).toEqual(['4/0A-google-auth-code', callbackUrl])
  })

  it('ignores empty input and blocks duplicate concurrent and post-success submissions', async () => {
    let resolveCall!: (value: ChatSubscriptionCodeResult) => void
    const submitCode = vi.fn(
      () =>
        new Promise<ChatSubscriptionCodeResult>((resolve) => {
          resolveCall = resolve
        })
    )
    const submitter = createManualSignInSubmitter('antigravity-subscription', submitCode)

    expect(await submitter.submit('   ')).toEqual({ status: 'ignored' })
    expect(submitCode).not.toHaveBeenCalled()

    const first = submitter.submit('4/0A-once')
    const duplicateConcurrent = await submitter.submit('4/0A-once')
    expect(duplicateConcurrent).toEqual({ status: 'ignored' })
    expect(submitCode).toHaveBeenCalledTimes(1)

    resolveCall({ ok: true })
    expect(await first).toEqual({ status: 'sent' })
    expect(submitter.state()).toBe('sent')

    // Once accepted, a second submit is blocked until reset.
    expect(await submitter.submit('4/0A-again')).toEqual({ status: 'ignored' })
    expect(submitCode).toHaveBeenCalledTimes(1)
  })

  it('maps provider-specific error codes and allows retry after failure', async () => {
    const responses: Array<ChatSubscriptionCodeResult | 'throw'> = [
      { ok: false, error: 'invalid-code' },
      { ok: false, error: 'not-waiting' },
      { ok: false, error: 'unknown-account' },
      'throw',
      { ok: true },
    ]
    const submitCode = vi.fn(async () => {
      const next = responses.shift()!
      if (next === 'throw') throw new Error('ipc failed')
      return next
    })

    const google = createManualSignInSubmitter('antigravity-subscription', submitCode)
    expect(await google.submit('bad')).toEqual({
      status: 'error',
      errorKey: 'settings.antigravitySubscriptionCodeInvalid',
    })
    expect(google.state()).toBe('idle')
    expect(await google.submit('expired')).toEqual({
      status: 'error',
      errorKey: 'settings.antigravitySubscriptionCodeExpired',
    })
    expect(await google.submit('unknown')).toEqual({
      status: 'error',
      errorKey: 'settings.antigravitySubscriptionCodeFailed',
    })
    expect(await google.submit('boom')).toEqual({
      status: 'error',
      errorKey: 'settings.antigravitySubscriptionCodeFailed',
    })
    expect(await google.submit('4/0A-good')).toEqual({ status: 'sent' })
    expect(submitCode).toHaveBeenCalledTimes(5)

    const claude = createManualSignInSubmitter('claude-subscription', async () => ({
      ok: false,
      error: 'invalid-code',
    }))
    expect(await claude.submit('wrong')).toEqual({
      status: 'error',
      errorKey: 'settings.claudeSubscriptionCodeInvalid',
    })
  })

  it('ignores late resolutions from a reset submission generation', async () => {
    let resolveStale!: (value: ChatSubscriptionCodeResult) => void
    const submitter = createManualSignInSubmitter(
      'antigravity-subscription',
      () =>
        new Promise<ChatSubscriptionCodeResult>((resolve) => {
          resolveStale = resolve
        })
    )
    const pending = submitter.submit('4/0A-stale')
    submitter.reset()
    expect(submitter.state()).toBe('idle')
    resolveStale({ ok: true })
    expect(await pending).toEqual({ status: 'ignored' })
    expect(submitter.state()).toBe('idle')
  })
})

describe('SubscriptionManualSignIn component', () => {
  it('renders Google AI manual sign-in without breaking Claude selectors', () => {
    const googleHtml = renderToStaticMarkup(
      createElement(SubscriptionManualSignIn, {
        providerKind: 'antigravity-subscription',
        manualUrl: GOOGLE_MANUAL_URL,
        submitCode: vi.fn(),
      })
    )
    expect(googleHtml).toContain('data-subscription-manual-sign-in="antigravity-subscription"')
    expect(googleHtml).not.toContain('data-claude-manual-sign-in')
    expect(googleHtml).toContain('settings.antigravitySubscriptionManualTitle')
    expect(googleHtml).toContain('settings.antigravitySubscriptionManualHint')
    expect(googleHtml).toContain('settings.antigravitySubscriptionCodeLabel')
    expect(googleHtml).toContain('settings.antigravitySubscriptionCodePlaceholder')
    expect(googleHtml).toContain(`maxLength="${ANTIGRAVITY_LOGIN_CODE_MAX_LENGTH}"`)
    expect(googleHtml).toContain('autoComplete="off"')
    expect(googleHtml).toContain('spellCheck="false"')
  })

  it('preserves Claude manual sign-in markup, attribute and max length', () => {
    const claudeHtml = renderToStaticMarkup(
      createElement(SubscriptionManualSignIn, {
        providerKind: 'claude-subscription',
        manualUrl: CLAUDE_MANUAL_URL,
        submitCode: vi.fn(),
      })
    )
    expect(claudeHtml).toContain('data-subscription-manual-sign-in="claude-subscription"')
    expect(claudeHtml).toContain('data-claude-manual-sign-in=""')
    expect(claudeHtml).toContain('settings.claudeSubscriptionManualTitle')
    expect(claudeHtml).toContain('settings.claudeSubscriptionCodeLabel')
    expect(claudeHtml).toContain(`maxLength="${CLAUDE_LOGIN_CODE_MAX_LENGTH}"`)
  })

  it('avoids persistence or logging of submitted codes and routes through host api', () => {
    for (const source of [manualSignInSource, helpSource]) {
      expect(source).not.toMatch(/localStorage|sessionStorage|console\./)
    }
    expect(subscriptionAccountSource).toContain('api.chatAntigravitySubscriptionSubmitCode(code, accountId)')
    expect(subscriptionAccountSource).toContain('api.chatClaudeSubscriptionSubmitCode(code, accountId)')
    expect(subscriptionAccountSource).not.toContain('window.api.chatAntigravitySubscriptionSubmitCode')
    expect(
      manualSignInUrlFor(
        'antigravity-subscription',
        {
          state: 'signing-in',
          authenticated: false,
          manualUrl: 'https://example.test/',
        },
        null
      )
    ).toBeUndefined()
  })

  it('translates all Claude and Google AI manual sign-in strings in en and pt-BR', () => {
    for (const catalog of [enChat, ptBrChat]) {
      for (const copy of Object.values(MANUAL_SIGN_IN_COPY)) {
        const keys = [
          copy.title,
          copy.hint,
          copy.copy,
          copy.open,
          copy.codeLabel,
          copy.codePlaceholder,
          copy.codeSubmit,
          copy.codeSent,
          copy.codeFailed,
          ...Object.values(copy.codeError),
        ]
        for (const fullKey of keys) {
          const leaf = fullKey.replace(/^settings\./, '') as keyof typeof catalog.settings
          expect(catalog.settings[leaf], fullKey).toEqual(expect.any(String))
          expect(String(catalog.settings[leaf]).trim().length, fullKey).toBeGreaterThan(0)
        }
      }
    }
  })
})

describe('remote host routing for chat:antigravity-subscription:submit-code', () => {
  it('routes chatAntigravitySubscriptionSubmitCode over the host bridge and respects remote channel policy', async () => {
    expect(remoteChannelRefusal('chat:antigravity-subscription:submit-code')).toBeNull()

    const hostInfo: RemoteHostInfo = {
      os: 'linux',
      hostName: 'remote-box',
      homeDir: '/home/bot',
      roots: ['/home/bot'],
      desktopEffects: false,
      editor: false,
      browser: false,
      computer: false,
      folderTransfers: false,
      routines: false,
    }
    const received: Array<{ code?: string; accountId?: string }> = []
    const table = new IpcHandlerTable()
    table.record(
      'chat:antigravity-subscription:submit-code',
      'invoke',
      (_event, payload: { code?: string; accountId?: string }) => {
        received.push(payload)
        return payload?.code === '4/0A-valid' ? { ok: true } : { ok: false, error: 'invalid-code' }
      }
    )

    const hub = new RemoteUiHub({
      table,
      appVersion: '1.2.3',
      hostInfo: () => hostInfo,
      applyLocale: () => {},
      log: vi.fn(),
    })
    const server = http.createServer()
    server.on('upgrade', (req, socket, head) => hub.handleUpgrade(req, socket, head))
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    closers.push(async () => {
      hub.closeAll()
      server.closeAllConnections()
      await new Promise((resolve) => server.close(resolve))
    })

    const url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}/v1/bridge`
    const connection = new HostConnection({
      connect: async () => new WebSocket(url),
      appVersion: '1.2.3',
      client: () => ({ deviceName: 'Desktop', os: 'linux', locale: 'en' }),
      onChange: () => {},
      onEvent: () => {},
      timings: { retryBaseMs: 20, retryMaxMs: 40, welcomeTimeoutMs: 500 },
    })
    closers.push(() => connection.stop())
    connection.start()
    await vi.waitFor(() => expect(connection.snapshot().state).toBe('online'))
    connection.openOrigin(1, { role: 'main' })

    const remoteApi = makeHostApi({
      invoke: (channel, ...args) => connection.invoke(1, channel, args),
      send: (channel, ...args) => connection.send(1, channel, args),
      on: () => {},
      removeListener: () => {},
    })

    await expect(remoteApi.chatAntigravitySubscriptionSubmitCode('4/0A-valid')).resolves.toEqual({ ok: true })
    await expect(remoteApi.chatAntigravitySubscriptionSubmitCode('bad-code', 'acc_work')).resolves.toEqual({
      ok: false,
      error: 'invalid-code',
    })
    expect(received).toEqual([{ code: '4/0A-valid' }, { code: 'bad-code', accountId: 'acc_work' }])
  })
})
