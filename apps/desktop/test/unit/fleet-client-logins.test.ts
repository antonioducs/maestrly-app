import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { shell } from 'electron'
import type { FleetLoginAttempt } from '@maestrly/bot-fleet-protocol'
import type { FleetClientService } from '../../src/main/fleet/client/service'
const relay = vi.hoisted(() => ({ start: vi.fn(), close: vi.fn(async () => {}) }))
vi.mock('../../src/main/fleet/client/provisioning/login-relay', () => ({ LoginRelay: { start: relay.start } }))
import {
  startBotLogin,
  botLoginStatus,
  submitBotLoginCode,
  cancelBotLogin,
  reopenBotLogin,
  disposeBotLogins,
} from '../../src/main/fleet/client/provisioning/logins'
import { setMainLocale } from '../../src/main/i18n'

function attempt(kind: 'codex' | 'claude' = 'codex'): FleetLoginAttempt {
  const port = kind === 'codex' ? 1455 : 23456
  const path = kind === 'codex' ? '/auth/callback' : '/callback'
  return {
    loginId: 'l1',
    kind,
    accountId: null,
    method: 'browser',
    state: 'pending',
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    browser: {
      authUrl:
        (kind === 'codex' ? 'https://auth.openai.com/authorize' : 'https://claude.ai/oauth/authorize') +
        '?redirect_uri=' +
        encodeURIComponent('http://localhost:' + port + path),
      callback: { port, path },
    },
    device: null,
    manual: kind === 'claude' ? { url: 'https://claude.ai/oauth/authorize' } : null,
    account: null,
    error: null,
  }
}
const open = vi.spyOn(shell, 'openExternal')
beforeEach(() => {
  vi.clearAllMocks()
  relay.start.mockResolvedValue({ close: relay.close })
  open.mockResolvedValue()
  setMainLocale('en')
})
afterEach(async () => {
  await disposeBotLogins()
  setMainLocale('en')
})
describe('Mac remote login flow', () => {
  it('does not restart a device login when disconnected during fallback cancellation', async () => {
    relay.start.mockRejectedValueOnce(Object.assign(new Error('busy'), { code: 'EADDRINUSE' }))
    let cancelled!: () => void
    const device = {
      ...attempt(),
      method: 'device',
      browser: null,
      device: { verificationUrl: 'https://auth.openai.com/codex/device', userCode: 'CODE' },
    }
    const call = vi
      .fn()
      .mockResolvedValueOnce(attempt())
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            cancelled = resolve
          })
      )
      .mockResolvedValue(device)
    const start = startBotLogin({ call } as unknown as FleetClientService, 'bot', {
      kind: 'codex',
      method: 'browser',
      slot: 'auto',
    })
    const settled = start.then(
      () => 'opened',
      () => 'cancelled'
    )
    await vi.waitFor(() => expect(cancelled).toBeTypeOf('function'))
    await disposeBotLogins()
    cancelled()
    expect(await settled).toBe('cancelled')
    expect(call).toHaveBeenCalledTimes(2)
    expect(open).not.toHaveBeenCalled()
  })

  it('waits for gateway cancellation before starting the next Codex login', async () => {
    let cancelled!: () => void
    const call = vi.fn().mockImplementation(async (key: string) => {
      if (key === 'botLoginCancel')
        await new Promise<void>((resolve) => {
          cancelled = resolve
        })
      return attempt()
    })
    const fleet = { call } as unknown as FleetClientService
    await startBotLogin(fleet, 'bot', { kind: 'codex', method: 'browser', slot: 'auto' })
    const next = startBotLogin(fleet, 'bot', { kind: 'codex', method: 'browser', slot: 'auto' })
    const cancel = cancelBotLogin(fleet, 'bot', 'l1')
    await vi.waitFor(() => expect(cancelled).toBeTypeOf('function'))
    const startsBeforeCancel = call.mock.calls.filter(([key]) => key === 'botLoginStart').length
    cancelled()
    await cancel
    await next
    expect(startsBeforeCancel).toBe(1)
  })

  it('disposal cancels queued and in-flight starts without opening their browser', async () => {
    let complete!: (value: FleetLoginAttempt) => void
    const call = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<FleetLoginAttempt>((resolve) => {
            complete = resolve
          })
      )
      .mockResolvedValue(undefined)
    const fleet = { call } as unknown as FleetClientService
    const first = startBotLogin(fleet, 'first', { kind: 'codex', method: 'browser', slot: 'auto' })
    const firstRejected = expect(first).rejects.toThrow('cancelled')
    await vi.waitFor(() => expect(call).toHaveBeenCalledOnce())
    const second = startBotLogin(fleet, 'second', { kind: 'codex', method: 'browser', slot: 'auto' })
    const secondRejected = expect(second).rejects.toThrow('cancelled')
    await disposeBotLogins()
    complete(attempt())
    await Promise.all([firstRejected, secondRejected])
    expect(open).not.toHaveBeenCalled()
    expect(relay.start).not.toHaveBeenCalled()
  })
  it("ends one server's sign-ins and lets another server's go on", async () => {
    const pending = (complete: (resolve: (value: FleetLoginAttempt) => void) => void) =>
      vi
        .fn()
        .mockImplementationOnce(() => new Promise<FleetLoginAttempt>(complete))
        .mockResolvedValue(undefined)
    let completeA!: (value: FleetLoginAttempt) => void
    let completeB!: (value: FleetLoginAttempt) => void
    const callA = pending((resolve) => {
      completeA = resolve
    })
    const callB = pending((resolve) => {
      completeB = resolve
    })
    const serverA = { call: callA } as unknown as FleetClientService
    const serverB = { call: callB } as unknown as FleetClientService
    const first = startBotLogin(serverA, 'bot', { kind: 'claude', method: 'browser', slot: 'auto' })
    const firstRejected = expect(first).rejects.toThrow('cancelled')
    const second = startBotLogin(serverB, 'bot', { kind: 'claude', method: 'browser', slot: 'auto' })
    await vi.waitFor(() => {
      expect(callA).toHaveBeenCalledOnce()
      expect(callB).toHaveBeenCalledOnce()
    })
    await disposeBotLogins(serverA)
    completeA(attempt('claude'))
    completeB(attempt('claude'))
    await firstRejected
    expect(await second).toMatchObject({ attempt: { loginId: 'l1' }, relay: 'listening' })
    expect(open).toHaveBeenCalledOnce()
  })
  it('keeps a new Codex reservation while an older disposal waits for sockets to close', async () => {
    const call = vi.fn().mockResolvedValue(attempt())
    const fleet = { call } as unknown as FleetClientService
    await startBotLogin(fleet, 'old', { kind: 'codex', method: 'browser', slot: 'auto' })
    let closed!: () => void
    relay.close.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          closed = resolve
        })
    )
    const disposal = disposeBotLogins()
    const next = startBotLogin(fleet, 'new', { kind: 'codex', method: 'browser', slot: 'auto' })
    closed()
    await disposal
    await next
    const queued = startBotLogin(fleet, 'queued', { kind: 'codex', method: 'browser', slot: 'auto' })
    await Promise.resolve()
    await Promise.resolve()
    expect(call).toHaveBeenCalledTimes(2)
    await cancelBotLogin(fleet, 'new', 'l1')
    await queued
  })
  it('opens allowed browser URL, uses UI locale, forwards callbacks and closes on terminal status', async () => {
    const value = attempt()
    const call = vi
      .fn()
      .mockResolvedValueOnce(value)
      .mockResolvedValueOnce({ status: 200, location: null, contentType: null, body: '' })
      .mockResolvedValueOnce({ ...value, state: 'completed' })
    const fleet = { call } as unknown as FleetClientService
    setMainLocale('pt-BR')
    expect(await startBotLogin(fleet, 'bot', { kind: 'codex', method: 'browser', slot: 'auto' })).toEqual({
      attempt: value,
      relay: 'listening',
    })
    expect(open).toHaveBeenCalledWith(value.browser!.authUrl)
    const options = relay.start.mock.calls[0][0]
    expect(options.page('done')).toContain('Pronto. Pode fechar esta aba')
    expect(options.redirectAllowed('https://auth.openai.com/success')).toBe(true)
    expect(options.redirectAllowed('https://chatgpt.com/codex/open-app')).toBe(false)
    expect(options.redirectAllowed('https://auth.openai.com.evil.io/')).toBe(false)
    await options.forward('code=a')
    expect(call).toHaveBeenNthCalledWith(2, 'botLoginCallback', {
      params: { id: 'bot', lid: 'l1' },
      body: { path: '/auth/callback', query: 'code=a' },
    })
    await botLoginStatus(fleet, 'bot', 'l1')
    expect(relay.close).toHaveBeenCalledOnce()
  })
  it('cancels disallowed URLs before browser or relay access', async () => {
    const value = attempt()
    value.manual = { url: 'https://evil.example/login' }
    const call = vi.fn().mockResolvedValue(value)
    await expect(
      startBotLogin({ call } as unknown as FleetClientService, 'bot', {
        kind: 'codex',
        method: 'browser',
        slot: 'auto',
      })
    ).rejects.toThrow('not from the provider')
    expect(call).toHaveBeenLastCalledWith('botLoginCancel', { params: { id: 'bot', lid: 'l1' } })
    expect(open).not.toHaveBeenCalled()
    expect(relay.start).not.toHaveBeenCalled()
  })
  it('rejects callback metadata that differs from the authorization URL', async () => {
    const value = attempt()
    value.browser!.callback.port = 23456
    const call = vi.fn().mockResolvedValue(value)
    await expect(
      startBotLogin({ call } as unknown as FleetClientService, 'bot', {
        kind: 'codex',
        method: 'browser',
        slot: 'auto',
      })
    ).rejects.toThrow()
    expect(open).not.toHaveBeenCalled()
  })
  it('falls back to Codex device login when the relay port is busy', async () => {
    relay.start.mockRejectedValueOnce(Object.assign(new Error('busy'), { code: 'EADDRINUSE' }))
    const value = {
      ...attempt(),
      loginId: 'device',
      method: 'device',
      browser: null,
      device: { verificationUrl: 'https://auth.openai.com/codex/device', userCode: 'CODE' },
    }
    const call = vi.fn().mockResolvedValueOnce(attempt()).mockResolvedValueOnce(undefined).mockResolvedValueOnce(value)
    expect(
      await startBotLogin({ call } as unknown as FleetClientService, 'bot', {
        kind: 'codex',
        method: 'browser',
        slot: 'auto',
      })
    ).toEqual({ attempt: value, relay: 'none' })
    expect(call).toHaveBeenNthCalledWith(3, 'botLoginStart', {
      params: { id: 'bot' },
      body: { kind: 'codex', method: 'device', slot: 'auto' },
    })
    expect(open).toHaveBeenCalledWith(value.device.verificationUrl)
  })
  it('keeps the Claude paste flow when the relay port is busy', async () => {
    relay.start.mockRejectedValueOnce(Object.assign(new Error('busy'), { code: 'EADDRINUSE' }))
    const value = attempt('claude')
    const call = vi.fn().mockResolvedValue(value)
    expect(
      await startBotLogin({ call } as unknown as FleetClientService, 'bot', {
        kind: 'claude',
        method: 'browser',
        slot: 'auto',
      })
    ).toEqual({ attempt: value, relay: 'unavailable' })
    expect(call).toHaveBeenCalledOnce()
  })
  it('serializes Codex browser starts until cancellation and validates reopened URLs', async () => {
    const value = attempt()
    const call = vi.fn().mockResolvedValue(value)
    const fleet = { call } as unknown as FleetClientService
    await startBotLogin(fleet, 'first', { kind: 'codex', method: 'browser', slot: 'auto' })
    const second = startBotLogin(fleet, 'second', { kind: 'codex', method: 'browser', slot: 'auto' })
    await Promise.resolve()
    expect(call).toHaveBeenCalledOnce()
    await cancelBotLogin(fleet, 'first', 'l1')
    await second
    value.browser!.authUrl = 'https://evil.example/'
    await expect(reopenBotLogin(fleet, 'second', 'l1', 'auth')).rejects.toThrow()
    expect(open).toHaveBeenCalledTimes(2)
  })
})

function googleAttempt(): FleetLoginAttempt {
  return {
    ...attempt(),
    kind: 'antigravity',
    browser: {
      authUrl: 'https://accounts.google.com/o/oauth2/auth?redirect_uri=http%3A%2F%2Flocalhost%3A32123%2F',
      callback: { port: 32123, path: '/' },
    },
  }
}
it('opens a deferred Google URL exactly once after binding its relay', async () => {
  const value = googleAttempt()
  const call = vi
    .fn()
    .mockResolvedValueOnce({ ...value, browser: null })
    .mockResolvedValue(value)
  const fleet = { call } as unknown as FleetClientService
  await startBotLogin(fleet, 'bot', { kind: 'antigravity', method: 'browser', slot: 'auto' })
  expect(open).not.toHaveBeenCalled()
  await Promise.all([botLoginStatus(fleet, 'bot', value.loginId), botLoginStatus(fleet, 'bot', value.loginId)])
  await botLoginStatus(fleet, 'bot', value.loginId)
  expect(relay.start).toHaveBeenCalledTimes(1)
  expect(relay.start).toHaveBeenCalledWith(expect.objectContaining({ port: 32123, path: '/' }))
  expect(open).toHaveBeenCalledExactlyOnceWith(value.browser!.authUrl)
})

it('cancels Google sign-in on an occupied relay port without opening a browser or device fallback', async () => {
  const value = googleAttempt()
  const call = vi
    .fn()
    .mockResolvedValueOnce({ ...value, browser: null })
    .mockResolvedValue(value)
  const fleet = { call } as unknown as FleetClientService
  await startBotLogin(fleet, 'bot', { kind: 'antigravity', method: 'browser', slot: 'auto' })
  relay.start.mockRejectedValueOnce(Object.assign(new Error('busy'), { code: 'EADDRINUSE' }))
  await expect(botLoginStatus(fleet, 'bot', value.loginId)).rejects.toThrow('[fleet:login-port-unavailable]')
  expect(open).not.toHaveBeenCalled()
  expect(call.mock.calls.filter(([key]) => key === 'botLoginStart')).toHaveLength(1)
  expect(call.mock.calls.filter(([key]) => key === 'botLoginCancel')).toHaveLength(1)
})

it('does not open a deferred Google browser when cancelled during relay binding', async () => {
  const value = googleAttempt()
  const call = vi
    .fn()
    .mockResolvedValueOnce({ ...value, browser: null })
    .mockResolvedValue(value)
  const fleet = { call } as unknown as FleetClientService
  await startBotLogin(fleet, 'bot', { kind: 'antigravity', method: 'browser', slot: 'auto' })
  let bound!: (value: { close: typeof relay.close }) => void
  relay.start.mockReturnValueOnce(
    new Promise((resolve) => {
      bound = resolve
    })
  )
  const polling = botLoginStatus(fleet, 'bot', value.loginId)
  await vi.waitFor(() => expect(relay.start).toHaveBeenCalledTimes(1))
  await cancelBotLogin(fleet, 'bot', value.loginId)
  bound({ close: relay.close })
  await polling
  expect(open).not.toHaveBeenCalled()
  expect(relay.close).toHaveBeenCalledTimes(1)
})

const googleManualUrl =
  'https://accounts.google.com/o/oauth2/v2/auth?redirect_uri=' +
  encodeURIComponent('https://antigravity.google/oauth-callback') +
  '&state=synthetic-state'

function googleManualAttempt(overrides: Partial<FleetLoginAttempt> = {}): FleetLoginAttempt {
  return {
    ...attempt(),
    kind: 'antigravity',
    browser: null,
    device: null,
    manual: { url: googleManualUrl },
    ...overrides,
  }
}

it('auto-opens an immediate Google manual URL once without starting a relay', async () => {
  const value = googleManualAttempt()
  const call = vi.fn().mockResolvedValue(value)
  const fleet = { call } as unknown as FleetClientService
  expect(await startBotLogin(fleet, 'bot', { kind: 'antigravity', method: 'browser', slot: 'auto' })).toEqual({
    attempt: value,
    relay: 'none',
  })
  await botLoginStatus(fleet, 'bot', value.loginId)
  await botLoginStatus(fleet, 'bot', value.loginId)
  expect(relay.start).not.toHaveBeenCalled()
  expect(open).toHaveBeenCalledExactlyOnceWith(googleManualUrl)
})

it('opens a deferred Google manual URL exactly once across concurrent polls without a relay', async () => {
  const value = googleManualAttempt()
  const call = vi
    .fn()
    .mockResolvedValueOnce({ ...value, manual: null })
    .mockResolvedValue(value)
  const fleet = { call } as unknown as FleetClientService
  expect(await startBotLogin(fleet, 'bot', { kind: 'antigravity', method: 'browser', slot: 'auto' })).toEqual({
    attempt: { ...value, manual: null },
    relay: 'none',
  })
  expect(open).not.toHaveBeenCalled()
  await Promise.all([botLoginStatus(fleet, 'bot', value.loginId), botLoginStatus(fleet, 'bot', value.loginId)])
  await botLoginStatus(fleet, 'bot', value.loginId)
  expect(relay.start).not.toHaveBeenCalled()
  expect(open).toHaveBeenCalledExactlyOnceWith(googleManualUrl)
})

it('requests cancellation of a pending Google CLI on shutdown without blocking on an offline bot', async () => {
  const value = googleManualAttempt()
  const call = vi.fn().mockResolvedValueOnce(value).mockRejectedValue(new Error('Offline'))
  const fleet = { call } as unknown as FleetClientService
  await startBotLogin(fleet, 'bot', { kind: 'antigravity', method: 'browser', slot: 'auto' })
  await disposeBotLogins(fleet)
  expect(call).toHaveBeenLastCalledWith('botLoginCancel', { params: { id: 'bot', lid: value.loginId } })
})

it('keeps the validated manual link available when the default browser fails', async () => {
  const value = googleManualAttempt()
  const fleet = { call: vi.fn().mockResolvedValue(value) } as unknown as FleetClientService
  open.mockRejectedValueOnce(new Error('No browser'))
  const result = await startBotLogin(fleet, 'bot', { kind: 'antigravity', method: 'browser', slot: 'auto' })
  expect(result.attempt.manual?.url).toBe(googleManualUrl)
  await reopenBotLogin(fleet, 'bot', value.loginId, 'manual')
  expect(open).toHaveBeenCalledTimes(2)
})

it('allows reopening a Google manual URL without a relay and blocks auth/cancelled/tampered reopens', async () => {
  const value = googleManualAttempt()
  const call = vi.fn().mockResolvedValue(value)
  const fleet = { call } as unknown as FleetClientService
  await startBotLogin(fleet, 'bot', { kind: 'antigravity', method: 'browser', slot: 'auto' })
  await reopenBotLogin(fleet, 'bot', value.loginId, 'manual')
  expect(relay.start).not.toHaveBeenCalled()
  expect(open).toHaveBeenCalledTimes(2)
  expect(open).toHaveBeenLastCalledWith(googleManualUrl)
  await expect(reopenBotLogin(fleet, 'bot', value.loginId, 'auth')).rejects.toThrow('[fleet:login-page-unavailable]')
  call.mockResolvedValueOnce(
    googleManualAttempt({
      manual: { url: 'https://accounts.google.com/o/oauth2/auth?redirect_uri=http%3A%2F%2Flocalhost%3A32123%2F' },
    })
  )
  await expect(reopenBotLogin(fleet, 'bot', value.loginId, 'manual')).rejects.toThrow('[fleet:login-unexpected-page]')
  await cancelBotLogin(fleet, 'bot', value.loginId)
  await expect(reopenBotLogin(fleet, 'bot', value.loginId, 'manual')).rejects.toThrow('[fleet:login-page-unavailable]')
})

it('rejects disallowed Google manual URLs without opening the browser', async () => {
  const bad = googleManualAttempt({
    manual: { url: 'https://accounts.google.com/o/oauth2/auth?redirect_uri=http%3A%2F%2Flocalhost%3A32123%2F' },
  })
  const call = vi.fn().mockResolvedValueOnce(bad).mockResolvedValue(undefined)
  const fleet = { call } as unknown as FleetClientService
  await expect(startBotLogin(fleet, 'bot', { kind: 'antigravity', method: 'browser', slot: 'auto' })).rejects.toThrow(
    '[fleet:login-unexpected-page]'
  )
  expect(open).not.toHaveBeenCalled()
  expect(relay.start).not.toHaveBeenCalled()
  expect(call.mock.calls.filter(([key]) => key === 'botLoginCancel')).toHaveLength(1)
})

it('does not open a deferred Google manual URL when cancelled while polling', async () => {
  const value = googleManualAttempt()
  let resolvePoll!: (attempt: FleetLoginAttempt) => void
  const call = vi
    .fn()
    .mockResolvedValueOnce({ ...value, manual: null })
    .mockImplementationOnce(
      () =>
        new Promise<FleetLoginAttempt>((resolve) => {
          resolvePoll = resolve
        })
    )
    .mockResolvedValue(undefined)
  const fleet = { call } as unknown as FleetClientService
  await startBotLogin(fleet, 'bot', { kind: 'antigravity', method: 'browser', slot: 'auto' })
  const polling = botLoginStatus(fleet, 'bot', value.loginId)
  await vi.waitFor(() => expect(resolvePoll).toBeTypeOf('function'))
  await cancelBotLogin(fleet, 'bot', value.loginId)
  resolvePoll(value)
  await polling
  expect(open).not.toHaveBeenCalled()
  expect(relay.start).not.toHaveBeenCalled()
})

it('submits a Google manual code and cleans up local tracking once completed', async () => {
  const pending = googleManualAttempt()
  const completed = googleManualAttempt({
    state: 'completed',
    account: { label: 'Google AI', email: null, plan: null },
  })
  const call = vi.fn().mockResolvedValueOnce(pending).mockResolvedValueOnce(completed)
  const fleet = { call } as unknown as FleetClientService
  await startBotLogin(fleet, 'bot', { kind: 'antigravity', method: 'browser', slot: 'auto' })
  expect(await submitBotLoginCode(fleet, 'bot', pending.loginId, '  synthetic-code  ')).toEqual(completed)
  expect(call).toHaveBeenLastCalledWith('botLoginCode', {
    params: { id: 'bot', lid: pending.loginId },
    body: { code: 'synthetic-code' },
  })
  call.mockResolvedValueOnce(pending)
  await expect(reopenBotLogin(fleet, 'bot', pending.loginId, 'manual')).rejects.toThrow(
    '[fleet:login-page-unavailable]'
  )
})

it('runs concurrent Google manual sign-ins across different targets independently without relays', async () => {
  const first = googleManualAttempt({ loginId: 'l-first' })
  const second = googleManualAttempt({ loginId: 'l-second' })
  const call = vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(second).mockResolvedValue(undefined)
  const fleet = { call } as unknown as FleetClientService
  await Promise.all([
    startBotLogin(fleet, 'bot-a', { kind: 'antigravity', method: 'browser', slot: 'auto' }),
    startBotLogin(fleet, 'bot-b', { kind: 'antigravity', method: 'browser', slot: 'auto' }),
  ])
  expect(relay.start).not.toHaveBeenCalled()
  expect(open).toHaveBeenCalledTimes(2)
})
