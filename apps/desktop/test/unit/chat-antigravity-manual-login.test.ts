import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AntigravityServiceAuth } from '../../src/main/chat/antigravity-subscription/service-auth'
import { createFakeAntigravity, FAKE_ACP_AGENT, type FakeAntigravity } from '../helpers/antigravity-fake'

let fake: FakeAntigravity
beforeEach(() => {
  fake = createFakeAntigravity()
})
afterEach(async () => {
  await fake.cleanup()
})

const callback = 'https://antigravity.google/oauth-callback'
const manualUrl =
  'https://accounts.google.com/o/oauth2/auth?redirect_uri=' +
  encodeURIComponent(callback) +
  '&state=fixture&response_type=code'

function setup(version = '1.5.32') {
  const release = vi.fn()
  const manager = fake.manager({
    resolveRuntime: async () => ({ command: process.execPath, args: [FAKE_ACP_AGENT, 'acp'], version, release }),
  })
  const openBrowser = vi.fn()
  const broadcast = vi.fn()
  const auth = new AntigravityServiceAuth({
    manager: () => manager,
    reset: async () => undefined,
    ensureRuntime: async () => undefined,
    openBrowser,
    broadcast,
    platform: 'win32',
  })
  return { auth, manager, release, openBrowser, broadcast }
}

describe('Google sign-in by code', () => {
  it.each([
    ['1.5.29', '4/fixture'],
    ['1.5.32', callback + '?state=fixture&code=4%2Ffixture'],
    ['1.5.33', '4/fixture'],
  ])('opens a copyable link and completes desktop sign-in with %s', async (version, code) => {
    if (version === '1.5.29') fake.env.FAKE_ACP_SCENARIO = 'legacy-login'
    const { auth, manager, openBrowser, release, broadcast } = setup(version)
    expect(auth.login().ok).toBe(true)
    expect(auth.login().ok).toBe(false)
    await expect.poll(() => auth.status().manualUrl).toBe(manualUrl)
    expect(openBrowser).toHaveBeenCalledExactlyOnceWith(manualUrl)
    expect(auth.submitCode('other', code)).toEqual({ ok: false, error: 'not-waiting' })
    for (const bad of [
      null,
      {},
      '',
      ' ',
      'a b',
      'a\nb',
      'a\r',
      'a\t',
      'a\0',
      'é',
      'x'.repeat(2049),
      'https://example.test/?code=4/test',
      callback + '.other?code=x',
      callback + '?error=denied',
      callback + '?code=abc%0a',
      callback + '?code=x&code=y',
      callback + '?state=other&code=x',
    ])
      expect(auth.submitCode(null, bad)).toEqual({ ok: false, error: 'invalid-code' })
    expect(auth.submitCode(null, code)).toEqual({ ok: true })
    expect(auth.submitCode(null, code).ok).toBe(false)
    await expect.poll(() => auth.busy(null)).toBe(false)
    expect(auth.status()).toMatchObject({ state: 'signed-in' })
    expect(auth.status().manualUrl).toBeUndefined()
    expect(release).toHaveBeenCalledOnce()
    expect(JSON.stringify([broadcast.mock.calls, fake.log()])).not.toContain(code)
    expect(await manager.listModels()).not.toHaveLength(0)
  })

  it.skipIf(process.platform === 'win32')(
    'switches a legacy fleet login to manual when ACP opens onboarding',
    async () => {
      fake.env.FAKE_ACP_SCENARIO = 'onboarding'
      const { manager, release } = setup('1.5.29')
      const relay = vi.fn()
      const answer = vi.fn((_url: string, submit: (code: string) => boolean) => submit('4/fixture'))
      await expect(manager.login(undefined, relay, answer)).resolves.toMatchObject({ ok: true })
      expect(relay).not.toHaveBeenCalled()
      expect(answer).toHaveBeenCalledExactlyOnceWith(manualUrl, expect.any(Function))
      expect(fake.requests('authenticate')).toHaveLength(1)
      expect(release).toHaveBeenCalledOnce()
    }
  )

  it.each(['bad-redirect', 'login-eof', 'login-rejected'])('fails safely on %s', async (scenario) => {
    fake.env.FAKE_ACP_SCENARIO = scenario
    const { manager, release } = setup()
    const ready = vi.fn((_url: string, submit: (code: string) => boolean) => {
      if (scenario === 'login-rejected') submit('4/rejected')
    })
    const result = await manager.login(undefined, undefined, ready)
    expect(result.ok).toBe(false)
    expect(JSON.stringify(result)).not.toContain('4/rejected')
    if (scenario === 'bad-redirect') expect(ready).not.toHaveBeenCalled()
    expect(release).toHaveBeenCalledOnce()
  })

  it('kills the CLI at the desktop deadline and never opens a browser on a remote host', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const { auth, release, openBrowser } = setup()
      auth.login(null, true)
      await vi.waitFor(() => expect(auth.status().manualUrl).toBe(manualUrl))
      expect(openBrowser).not.toHaveBeenCalled()
      const pid = Number(fake.requests('cli/login')[0].pid)
      await vi.advanceTimersByTimeAsync(600_000)
      expect(auth.submitCode(null, '4/fixture').ok).toBe(false)
      await vi.waitFor(() => expect(release).toHaveBeenCalledOnce())
      expect(() => process.kill(pid, 0)).toThrow()
    } finally {
      vi.useRealTimers()
    }
  })

  it.each(['dispose', 'logout'])('kills the waiting process and rejects late answers on %s', async (operation) => {
    const { auth, release } = setup()
    auth.login()
    await expect.poll(() => auth.status().manualUrl).toBe(manualUrl)
    const pid = Number(fake.requests('cli/login')[0].pid)
    if (operation === 'dispose') auth.dispose()
    else await auth.logout()
    expect(auth.submitCode(null, '4/fixture').ok).toBe(false)
    await expect.poll(() => release.mock.calls.length).toBe(1)
    expect(() => process.kill(pid, 0)).toThrow()
  })
})
