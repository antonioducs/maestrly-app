import { useEffect, useRef, useState } from 'react'
import type { FleetLoginAttempt, FleetLoginKind, FleetLoginStartRequest } from '@maestrly/bot-fleet-protocol'
import type { ChatSubscriptionProviderKind } from '../../../shared/chat'
import type { HostView } from '../../../shared/hosts'
import type { FleetServerId } from '../../../shared/fleet-servers'
import { parseRemoteHostId } from '../../../shared/host-key'
import { useFleetServerId } from './server-context'
import { closeBotLogin, createLoginOwnership } from './provisioning'
import { fleetErrorMessage } from './errors'
import { targetFromParts, targetParts, type ProvisioningSubject } from './environments'

export type LoginResult = 'completed' | 'cancelled' | 'failed'

/**
 * Signs an environment (shared by its bots) or, before environments, a bot in to a provider on the server, for as
 * long as `active` holds: starting the attempt, polling it, and cancelling a pending one once left.
 */
export function useBotLogin({
  subject,
  kind,
  slot = 'auto',
  active,
}: {
  subject: ProvisioningSubject
  kind: FleetLoginKind
  slot?: FleetLoginStartRequest['slot']
  active: boolean
}) {
  const viewServer = useFleetServerId()
  const serverId = subject.serverId ?? viewServer
  // Primitives: a subject rebuilt on every render must not restart the sign-in.
  const { scope, id } = targetParts(subject.target)
  const target = targetFromParts(scope, id)
  const [attempt, setAttempt] = useState<FleetLoginAttempt | null>(null)
  const [method, setMethod] = useState<'browser' | 'device'>(kind === 'grok' ? 'device' : 'browser')
  const [revision, setRevision] = useState(0)
  const [paste, setPaste] = useState(false)
  const [code, setCode] = useState('')
  const [codeSent, setCodeSent] = useState(false)
  const [pollError, setPollError] = useState('')
  const [actionError, setActionError] = useState('')
  const [busy, setBusy] = useState(false)
  const ownership = useRef(createLoginOwnership<Awaited<ReturnType<typeof window.api.fleetLoginStart>>>())
  const generation = useRef(0)
  const liveAttempt = useRef<FleetLoginAttempt | null>(null)
  useEffect(() => {
    if (!active) return
    const current = ++generation.current
    let timer: ReturnType<typeof setTimeout> | undefined
    let owned: FleetLoginAttempt | null = null
    setAttempt(null)
    setBusy(false)
    setPollError('')
    setActionError('')
    setCode('')
    setCodeSent(false)
    setPaste(false)
    const live = () => current === generation.current
    const update = (value: FleetLoginAttempt) => {
      owned = value
      liveAttempt.current = value
      ownership.current.update(value)
      setAttempt(value)
    }
    const poll = async () => {
      if (!owned || !live()) return
      try {
        const value = await window.api.fleetLoginStatus(serverId, target, owned.loginId)
        if (!live()) return
        update(value)
        if (value.state === 'pending') setPollError('')
        else if (value.state === 'completed') {
          setPollError('')
          setActionError('')
        }
      } catch (cause) {
        if (live()) setPollError(fleetErrorMessage(cause))
      }
      if (live() && owned?.state === 'pending') timer = setTimeout(() => void poll(), 2000)
    }
    const lease = ownership.current.acquire(
      JSON.stringify([serverId, scope, id, kind, slot, method, revision]),
      () => window.api.fleetLoginStart(serverId, target, { kind, slot, method }),
      (loginId) => window.api.fleetLoginCancel(serverId, target, loginId)
    )
    void lease.result
      .then((result) => {
        if (!live()) return
        update(result.attempt)
        setPaste(result.relay === 'unavailable')
        if (result.attempt.state === 'pending') timer = setTimeout(() => void poll(), 2000)
      })
      .catch((cause) => {
        if (live()) setPollError(fleetErrorMessage(cause))
      })
    return () => {
      generation.current++
      clearTimeout(timer)
      liveAttempt.current = null
      lease.release()
    }
  }, [active, serverId, scope, id, kind, slot, method, revision])
  async function action(run: () => Promise<unknown>) {
    if (busy) return
    const current = generation.current
    setBusy(true)
    setActionError('')
    try {
      await run()
    } catch (cause) {
      if (current === generation.current) setActionError(fleetErrorMessage(cause))
    } finally {
      if (current === generation.current) setBusy(false)
    }
  }
  const loginId = attempt?.loginId
  const error = actionError || pollError
  const codeDisabled = busy || (kind === 'antigravity' && codeSent)
  return {
    attempt,
    preparing: kind === 'antigravity' && attempt?.state === 'pending' && !attempt.browser && !attempt.manual,
    error,
    busy,
    paste,
    code,
    codeSent,
    codeDisabled,
    canSubmitCode: !codeDisabled && Boolean(code.trim()),
    setCode: (value: string) => {
      setCode(value)
      setActionError('')
      if (kind !== 'antigravity') setCodeSent(false)
    },
    togglePaste: () => setPaste((value) => !value),
    openAuth: () => loginId && void action(() => window.api.fleetLoginOpen(serverId, target, loginId, 'auth')),
    openManual: () => loginId && void action(() => window.api.fleetLoginOpen(serverId, target, loginId, 'manual')),
    openDevice: () => loginId && void action(() => window.api.fleetLoginOpen(serverId, target, loginId, 'device')),
    copyCode: () => attempt?.device && void action(() => navigator.clipboard.writeText(attempt.device!.userCode)),
    /** Codex: a device code instead of the browser relay. */
    useDeviceCode: () =>
      loginId &&
      void action(async () => {
        await window.api.fleetLoginCancel(serverId, target, loginId)
        setMethod('device')
      }),
    submitCode: () =>
      loginId &&
      void action(async () => {
        const current = generation.current
        const value = await window.api.fleetLoginSubmitCode(serverId, target, loginId, code.trim())
        // A poll can finish the login while the submit response is in flight.
        if (current === generation.current && liveAttempt.current?.state === 'pending') {
          ownership.current.update(value)
          liveAttempt.current = value
          setAttempt(value)
          setCode('')
          setCodeSent(true)
        }
      }),
    retry: () => setRevision((value) => value + 1),
    /** Leaves the sign-in, cancelling it while pending, and tells how it ended. */
    close: (onClose: (result: LoginResult) => void) => {
      const value = liveAttempt.current
      closeBotLogin(
        () => {
          generation.current++
        },
        async () => {
          ownership.current.abandon()
        },
        () =>
          onClose(
            value?.state === 'completed'
              ? 'completed'
              : value && value.state !== 'pending' && value.state !== 'cancelled'
                ? 'failed'
                : 'cancelled'
          )
      )
    },
  }
}
export type BotLogin = ReturnType<typeof useBotLogin>

/** The subscriptions a workspaces host signs in through its environment, by their kind on the server. */
const ENVIRONMENT_LOGIN_KINDS: Partial<Record<ChatSubscriptionProviderKind, FleetLoginKind>> = {
  'codex-subscription': 'codex',
  'claude-subscription': 'claude',
  'grok-subscription': 'grok',
  'antigravity-subscription': 'antigravity',
}

/**
 * How a subscription of a workspaces host signs in from this computer: through the host's environment on the server,
 * which opens the provider's page here and relays its callback to the host. Run on the host itself, the sign-in would
 * open the page on the server, or call back to a port of this computer that nothing listens on. Null on this computer,
 * on a host reached without a server, and for providers whose page calls nothing back (GitHub Copilot, Cursor): the
 * host signs those in itself.
 */
export function environmentSubscriptionLogin(
  providerKind: ChatSubscriptionProviderKind,
  host: Pick<HostView, 'id' | 'remote' | 'environment'>
): { kind: FleetLoginKind; environmentId: string; serverId: FleetServerId } | null {
  const kind = ENVIRONMENT_LOGIN_KINDS[providerKind]
  const environmentId = host.remote ? host.environment?.id : undefined
  const serverId = parseRemoteHostId(host.id)?.serverId
  return kind && environmentId && serverId ? { kind, environmentId, serverId } : null
}

/** The host of a sign-in page, for naming it; empty when the URL cannot be read. */
export function loginHost(url: string): string {
  try {
    return new URL(url).host
  } catch {
    return ''
  }
}
