import { macProvisioningError } from '../../../../shared/fleet-provisioning'
import { fleetTargetKey, type FleetProvisioningTargetInput } from '../../../../shared/fleet-targets'
import { shell } from 'electron'
import {
  fleetAntigravityManualUrlAllowed,
  fleetLoginAttemptSchema,
  fleetLoginCallbackResponseSchema,
  fleetLoginCallbackRequestSchema,
  fleetLoginCodeRequestSchema,
  fleetLoginStartRequestSchema,
  fleetLoginUrlAllowed,
  fleetLoginCallbackFromAuthUrl,
  FLEET_PROVISIONING_LIMITS,
  type FleetLoginAttempt,
  type FleetLoginStartRequest,
} from '@maestrly/bot-fleet-protocol'
import type { FleetClientService } from '../service'
import { provisioningRoute, resolveProvisioningTarget } from '../targets'
import { getMainLocale, tFor } from '../../../i18n'
import { LoginRelay } from './login-relay'

type ActiveLogin = {
  fleet: FleetClientService
  /** The target's key: an environment and a bot may share an id, and so may their login ids. */
  target: string
  loginId: string
  relay: LoginRelay | null
  timer: ReturnType<typeof setTimeout>
  release: () => void
  closing?: boolean
  browserStart?: Promise<void>
  manualStart?: Promise<void>
  cancelOnDispose?: () => Promise<unknown>
}
const active = new Set<ActiveLogin>()
/** The turns sign-ins wait for in the Codex queue, with the server each one is for. */
const reservations = new Set<{ fleet: object; release: () => void }>()
// Codex always redirects to port 1455 on this Mac: browser sign-ins run one at a time, whatever their target.
let codexQueue = Promise.resolve()
let generation = 0
/** Bumped when one server's sign-ins end: the other servers' go on. */
const generations = new WeakMap<object, number>()
const generationOf = (fleet: object) => generations.get(fleet) ?? 0
const unexpected = 'The bot returned a sign-in page that is not from the provider.'
function validate(attempt: FleetLoginAttempt): void {
  const urls = [attempt.browser?.authUrl, attempt.device?.verificationUrl]
  if (urls.some((url) => url && !fleetLoginUrlAllowed(attempt.kind, url)))
    throw macProvisioningError('login-unexpected-page', unexpected)
  if (attempt.manual) {
    const allowed =
      attempt.kind === 'antigravity'
        ? fleetAntigravityManualUrlAllowed(attempt.manual.url)
        : attempt.kind === 'claude' && fleetLoginUrlAllowed('claude', attempt.manual.url)
    if (!allowed) throw macProvisioningError('login-unexpected-page', unexpected)
  }
  if (attempt.kind === 'antigravity' && (attempt.device || (attempt.browser && attempt.manual)))
    throw macProvisioningError('login-unexpected-page', unexpected)
  if (attempt.browser) {
    const callback = fleetLoginCallbackFromAuthUrl(attempt.browser.authUrl)
    if (
      !callback ||
      callback.port !== attempt.browser.callback.port ||
      callback.path !== attempt.browser.callback.path ||
      (attempt.kind === 'codex' && (callback.port !== 1455 || callback.path !== '/auth/callback')) ||
      (attempt.kind === 'claude' && callback.path !== '/callback') ||
      (attempt.kind === 'antigravity' && callback.path !== '/auth/callback' && callback.path !== '/') ||
      attempt.kind === 'grok'
    )
      throw macProvisioningError('login-unexpected-page', unexpected)
  }
}
async function finish(login: ActiveLogin): Promise<void> {
  login.closing = true
  active.delete(login)
  clearTimeout(login.timer)
  try {
    await login.relay?.close()
  } finally {
    login.release()
  }
}
function attemptsOf(fleet: FleetClientService, target: string, loginId: string): ActiveLogin[] {
  return [...active].filter((login) => login.fleet === fleet && login.target === target && login.loginId === loginId)
}
async function closeAttempt(fleet: FleetClientService, target: string, loginId: string): Promise<void> {
  await Promise.all(attemptsOf(fleet, target, loginId).map(finish))
}
function relayPage(kind: 'done' | 'failed'): string {
  const locale = getMainLocale()
  const message = tFor(locale, 'fleet')('login.relayPage.' + kind)
  const escaped = message.replace(
    /[&<>"']/g,
    (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!
  )
  return (
    '<!doctype html><html lang="' +
    locale +
    '"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Maestrly</title><body><p>' +
    escaped +
    '</p></body></html>'
  )
}
/** Starts a sign-in on an environment's Maestrly (shared by its bots) or a bot's; a bare string is a bot id. */
export async function startBotLogin(
  fleet: FleetClientService,
  rawTarget: FleetProvisioningTargetInput,
  request: FleetLoginStartRequest
): Promise<{ attempt: FleetLoginAttempt; relay: 'listening' | 'unavailable' | 'none' }> {
  const target = resolveProvisioningTarget(fleet, rawTarget)
  const body = fleetLoginStartRequestSchema.parse(request)
  const epoch = generation
  const fleetEpoch = generationOf(fleet)
  const cancelled = () => epoch !== generation || fleetEpoch !== generationOf(fleet)
  let release = (): void => {}
  if (body.kind === 'codex' && body.method === 'browser') {
    const previous = codexQueue
    codexQueue = new Promise<void>((resolve) => {
      const reservation = {
        fleet,
        release: () => {
          reservations.delete(reservation)
          resolve()
        },
      }
      release = reservation.release
      reservations.add(reservation)
    })
    await previous
  }
  let attempt: FleetLoginAttempt | undefined
  let relay: LoginRelay | null = null
  let registered: ActiveLogin | undefined
  const cancelAttempt = (loginId: string) => {
    const route = provisioningRoute(target, 'loginCancel', { lid: loginId })
    return fleet.call(route.key, { params: route.params })
  }
  try {
    if (cancelled()) throw macProvisioningError('login-cancelled', 'Sign-in was cancelled.')
    const start = provisioningRoute(target, 'loginStart')
    attempt = fleetLoginAttemptSchema.parse(await fleet.call(start.key, { params: start.params, body }))
    validate(attempt)
    if (attempt.kind !== body.kind) throw macProvisioningError('login-unexpected-page', unexpected)
    if (cancelled()) throw macProvisioningError('login-cancelled', 'Sign-in was cancelled.')
    let relayState: 'listening' | 'unavailable' | 'none' = 'none'
    if (attempt.browser) {
      const { callback } = attempt.browser
      const kind = attempt.kind
      const forwardRoute = provisioningRoute(target, 'loginCallback', { lid: attempt.loginId })
      try {
        relay = await LoginRelay.start({
          ...callback,
          ttlMs: Math.min(
            FLEET_PROVISIONING_LIMITS.loginTtlMs,
            Math.max(0, Date.parse(attempt.expiresAt) - Date.now())
          ),
          forward: async (query) =>
            fleetLoginCallbackResponseSchema.parse(
              await fleet.call(forwardRoute.key, {
                params: forwardRoute.params,
                body: fleetLoginCallbackRequestSchema.parse({ path: callback.path, query }),
              })
            ),
          page: relayPage,
          redirectAllowed: (url) => fleetLoginUrlAllowed(kind, url),
        })
        relayState = 'listening'
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw error
        if (attempt.kind === 'codex') {
          await cancelAttempt(attempt.loginId)
          attempt = undefined
          release()
          if (cancelled()) throw macProvisioningError('login-cancelled', 'Sign-in was cancelled.')
          return await startBotLogin(fleet, target, { ...body, method: 'device' })
        }
        if (attempt.kind === 'antigravity')
          throw macProvisioningError(
            'login-port-unavailable',
            'Google sign-in callback port is busy. Close the other sign-in and try again.'
          )
        relayState = 'unavailable'
      }
    }
    if (cancelled()) throw macProvisioningError('login-cancelled', 'Sign-in was cancelled.')
    const current = attempt
    const timer = setTimeout(
      () => {
        if (registered) void finish(registered)
      },
      Math.min(FLEET_PROVISIONING_LIMITS.loginTtlMs, Math.max(0, Date.parse(current.expiresAt) - Date.now()))
    )
    timer.unref()
    registered = { fleet, target: fleetTargetKey(target), loginId: current.loginId, relay, timer, release }
    if (current.kind === 'antigravity' && current.state === 'pending')
      registered.cancelOnDispose = () => cancelAttempt(current.loginId)
    if (current.browser) registered.browserStart = Promise.resolve()
    active.add(registered)
    const url = current.browser?.authUrl ?? current.device?.verificationUrl
    if (url) await shell.openExternal(url)
    if (current.state === 'pending' && current.kind === 'antigravity' && current.manual)
      await openGoogleManualPage(registered, current.manual.url)
    return { attempt: current, relay: relayState }
  } catch (error) {
    if (registered) await finish(registered)
    else {
      await relay?.close()
      release()
    }
    if (attempt) await cancelAttempt(attempt.loginId).catch(() => {})
    throw error
  }
}

/** A missing default browser must leave the manual link available for copying. */
function openGoogleManualPage(login: ActiveLogin, url: string): Promise<void> {
  if (login.closing) return Promise.resolve()
  return (login.manualStart ??= shell.openExternal(url).catch(() => undefined))
}

export async function botLoginStatus(
  fleet: FleetClientService,
  rawTarget: FleetProvisioningTargetInput,
  loginId: string
): Promise<FleetLoginAttempt> {
  const target = resolveProvisioningTarget(fleet, rawTarget)
  const route = provisioningRoute(target, 'loginGet', { lid: loginId })
  const attempt = fleetLoginAttemptSchema.parse(await fleet.call(route.key, { params: route.params }))
  validate(attempt)
  if (attempt.kind === 'antigravity' && attempt.state === 'pending' && attempt.browser) {
    for (const login of attemptsOf(fleet, fleetTargetKey(target), loginId)) {
      login.browserStart ??= (async () => {
        const browser = attempt.browser!
        const callback = provisioningRoute(target, 'loginCallback', { lid: loginId })
        try {
          login.relay = await LoginRelay.start({
            ...browser.callback,
            ttlMs: Math.min(
              FLEET_PROVISIONING_LIMITS.loginTtlMs,
              Math.max(0, Date.parse(attempt.expiresAt) - Date.now())
            ),
            forward: async (query) =>
              fleetLoginCallbackResponseSchema.parse(
                await fleet.call(callback.key, {
                  params: callback.params,
                  body: fleetLoginCallbackRequestSchema.parse({ path: browser.callback.path, query }),
                })
              ),
            page: relayPage,
            redirectAllowed: (url) => fleetLoginUrlAllowed('antigravity', url),
          })
          if (!active.has(login) || login.closing) {
            await login.relay.close()
            return
          }
          await shell.openExternal(browser.authUrl)
        } catch (error) {
          await cancelBotLogin(fleet, target, loginId).catch(() => undefined)
          if ((error as NodeJS.ErrnoException).code === 'EADDRINUSE')
            throw macProvisioningError(
              'login-port-unavailable',
              'Google sign-in callback port is busy. Close the other sign-in and try again.'
            )
          throw error
        }
      })()
      await login.browserStart
    }
  }
  if (attempt.kind === 'antigravity' && attempt.state === 'pending' && attempt.manual) {
    for (const login of attemptsOf(fleet, fleetTargetKey(target), loginId)) {
      await openGoogleManualPage(login, attempt.manual.url)
    }
  }
  if (attempt.state !== 'pending') await closeAttempt(fleet, fleetTargetKey(target), loginId)
  return attempt
}
export async function submitBotLoginCode(
  fleet: FleetClientService,
  rawTarget: FleetProvisioningTargetInput,
  loginId: string,
  code: string
): Promise<FleetLoginAttempt> {
  const target = resolveProvisioningTarget(fleet, rawTarget)
  const route = provisioningRoute(target, 'loginCode', { lid: loginId })
  const attempt = fleetLoginAttemptSchema.parse(
    await fleet.call(route.key, { params: route.params, body: fleetLoginCodeRequestSchema.parse({ code }) })
  )
  validate(attempt)
  if (attempt.state !== 'pending') await closeAttempt(fleet, fleetTargetKey(target), loginId)
  return attempt
}
export async function cancelBotLogin(
  fleet: FleetClientService,
  rawTarget: FleetProvisioningTargetInput,
  loginId: string
): Promise<void> {
  const target = resolveProvisioningTarget(fleet, rawTarget)
  const attempts = attemptsOf(fleet, fleetTargetKey(target), loginId)
  await Promise.all(
    attempts.map(async (login) => {
      login.closing = true
      await login.relay?.close()
      login.relay = null
    })
  )
  try {
    const route = provisioningRoute(target, 'loginCancel', { lid: loginId })
    await fleet.call(route.key, { params: route.params })
  } finally {
    await Promise.all(attempts.map(finish))
  }
}
export async function reopenBotLogin(
  fleet: FleetClientService,
  rawTarget: FleetProvisioningTargetInput,
  loginId: string,
  page: 'auth' | 'device' | 'manual'
): Promise<void> {
  const target = resolveProvisioningTarget(fleet, rawTarget)
  const key = fleetTargetKey(target)
  const hadManual = attemptsOf(fleet, key, loginId).some((login) => login.manualStart)
  const hadBrowser = attemptsOf(fleet, key, loginId).some((login) => login.browserStart)
  const attempt = await botLoginStatus(fleet, target, loginId)
  validate(attempt)
  if (attempt.kind === 'antigravity') {
    const activeLogins = attemptsOf(fleet, key, loginId)
    const available =
      page === 'manual'
        ? activeLogins.some((login) => !login.closing)
        : activeLogins.some((login) => login.relay && !login.closing)
    if (attempt.state !== 'pending' || !available)
      throw macProvisioningError('login-page-unavailable', 'This sign-in page is unavailable.')
  }
  const url =
    page === 'auth'
      ? attempt.browser?.authUrl
      : page === 'device'
        ? attempt.device?.verificationUrl
        : attempt.manual?.url
  if (!url) throw macProvisioningError('login-page-unavailable', 'This sign-in page is unavailable.')
  if (attempt.kind === 'antigravity' && page === 'manual' && !hadManual) return
  if (attempt.kind === 'antigravity' && page === 'auth' && !hadBrowser) return
  await shell.openExternal(url)
}
/** Ends the sign-ins of one server, as when it disconnects; without one, every sign-in ends, as when the app quits. */
export async function disposeBotLogins(fleet?: object): Promise<void> {
  if (fleet) generations.set(fleet, generationOf(fleet) + 1)
  else {
    generation++
    codexQueue = Promise.resolve()
  }
  const pending = [...reservations].filter((reservation) => !fleet || reservation.fleet === fleet)
  const closing = [...active].filter((login) => !fleet || login.fleet === fleet)
  for (const login of closing) {
    // Ask the instance to stop the CLI before disconnecting. Its own deadline still applies offline.
    if (!login.closing) void login.cancelOnDispose?.().catch(() => undefined)
  }
  await Promise.all(closing.map(finish))
  for (const reservation of pending) reservation.release()
}
