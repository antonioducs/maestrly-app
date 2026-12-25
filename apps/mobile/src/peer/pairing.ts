import {
  computerOrigin,
  normalizePairingCode,
  parseComputerAddress,
  PEER_PHONE_PATHS,
  peerPhonePairResponseSchema,
  type ComputerPairingLink,
  type PeerPhonePlatform,
} from '@maestrly/bot-fleet-protocol'
import type { FetchLike } from '../gateway/client'
import { PairingError, type PairingFailure } from '../servers/pairing'
import type { PairedServer } from '../servers/registry'
import type { PinnedTransportNativeModule } from './native-types'

export type ComputerPairingInput = {
  /** Parsed QR link (`maestrly://pair-computer?...`), when scanned. */
  link?: ComputerPairingLink | null
  /** Typed computer address (`192.168.1.20`, `100.x.y.z`, `mac.local`, `https://mac.ts.net`), when entered manually. */
  address?: string
  code: string
  deviceName: string
  platform: PeerPhonePlatform
  locale?: string
}

export type ComputerPairingDeps = {
  native: PinnedTransportNativeModule | null
  fetch: FetchLike
  timeoutMs?: number
}

type AttemptTarget = { origin: string; pin: string | null; trusted: boolean }

function mapStatusFailure(status: number): PairingFailure {
  if (status === 401) return 'expired'
  if (status === 429) return 'rate-limited'
  if (status === 404 || status === 426) return 'incompatible'
  return 'failed'
}

/**
 * Pairs this phone directly with a desktop computer's peer server, either from a scanned QR code (which carries
 * candidate LAN/Tailscale addresses and the certificate fingerprint) or from a manually typed address and code.
 */
export async function pairWithComputer(
  input: ComputerPairingInput,
  deps: ComputerPairingDeps
): Promise<{ server: PairedServer; token: string }> {
  const code = normalizePairingCode(input.code)
  if (!code) throw new PairingError('code', 'Invalid pairing code')

  const targets: AttemptTarget[] = []
  let trustedOrigin: string | null = null

  if (input.link) {
    if (input.link.origin) {
      trustedOrigin = input.link.origin
      targets.push({ origin: input.link.origin, pin: null, trusted: true })
    }
    if (input.link.fingerprint) {
      for (const host of input.link.addresses) {
        targets.push({
          origin: computerOrigin(host, input.link.port),
          pin: input.link.fingerprint,
          trusted: false,
        })
      }
    }
  } else {
    const parsed = parseComputerAddress(input.address ?? '')
    if (!parsed) throw new PairingError('address', 'Invalid computer address')
    if (parsed.explicitHttps) {
      trustedOrigin = parsed.origin
      targets.push({ origin: parsed.origin, pin: null, trusted: true })
      // If a user typed `https://host:7690` for a self-signed peer server, fall back to pinned transport on native.
      if (deps.native) targets.push({ origin: parsed.origin, pin: null, trusted: false })
    } else {
      targets.push({ origin: parsed.origin, pin: null, trusted: false })
    }
  }

  if (targets.length === 0) throw new PairingError('address', 'No computer address to pair with')

  const body = JSON.stringify({
    code,
    deviceName: input.deviceName.slice(0, 128) || 'Phone',
    platform: input.platform,
    ...(input.locale ? { locale: input.locale.slice(0, 16) } : {}),
  })
  const timeoutMs = deps.timeoutMs ?? 10_000
  let lastError: PairingError | null = null
  let neededNative = false

  for (const target of targets) {
    if (!target.trusted && !deps.native) {
      neededNative = true
      continue
    }
    try {
      let status: number
      let rawJson: unknown
      let observedFingerprint: string | null = null

      if (!target.trusted && deps.native) {
        const res = await deps.native.request({
          url: `${target.origin}${PEER_PHONE_PATHS.pair}`,
          method: 'POST',
          headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
          body,
          pin: target.pin,
          timeoutMs,
        })
        status = res.status
        observedFingerprint = res.fingerprint || null
        rawJson = res.body ? JSON.parse(res.body) : null
      } else {
        const controller = new AbortController()
        const timer = setTimeout(() => controller.abort(), timeoutMs)
        try {
          const res = await deps.fetch(`${target.origin}${PEER_PHONE_PATHS.pair}`, {
            method: 'POST',
            headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
            body,
            signal: controller.signal,
          })
          status = res.status
          rawJson = await res.json().catch(() => null)
        } finally {
          clearTimeout(timer)
        }
      }

      if (status < 200 || status >= 300) {
        const message =
          rawJson && typeof rawJson === 'object' && 'message' in rawJson && typeof rawJson.message === 'string'
            ? rawJson.message
            : `Pairing failed (${status})`
        const failure = mapStatusFailure(status)
        // Terminal protocol/auth refusals should stop trying other addresses of the same host.
        if (failure === 'expired' || failure === 'rate-limited' || failure === 'incompatible')
          throw new PairingError(failure, message)
        lastError = new PairingError(failure, message)
        continue
      }

      const parsed = peerPhonePairResponseSchema.safeParse(rawJson)
      if (!parsed.success) throw new PairingError('incompatible', 'Unexpected pairing response from computer')

      const data = parsed.data
      if (observedFingerprint && observedFingerprint !== data.fingerprint)
        throw new PairingError('failed', 'Computer certificate fingerprint mismatch')

      const mergedAddresses = [
        ...new Set([
          ...data.addresses,
          ...(input.link?.addresses ?? []),
          ...(!input.link && input.address ? [parseComputerAddress(input.address)?.host ?? ''] : []),
        ].filter(Boolean)),
      ]
      const primaryOrigin =
        target.trusted ? target.origin : trustedOrigin ?? target.origin

      return {
        token: data.token,
        server: {
          id: data.deviceId,
          origin: primaryOrigin,
          name: data.name,
          deviceName: input.deviceName,
          features: data.features,
          pairedAt: new Date().toISOString(),
          kind: 'computer',
          peer: {
            hostDeviceId: data.hostDeviceId,
            os: data.os,
            fingerprint: data.fingerprint,
            port: data.port,
            addresses: mergedAddresses,
            trustedOrigin: target.trusted ? target.origin : trustedOrigin,
          },
        },
      }
    } catch (error) {
      if (error instanceof PairingError) {
        if (error.reason === 'expired' || error.reason === 'rate-limited' || error.reason === 'incompatible')
          throw error
        lastError = error
        continue
      }
      lastError = new PairingError('unreachable', error instanceof Error ? error.message : 'Computer unreachable')
    }
  }

  if (lastError) throw lastError
  if (neededNative)
    throw new PairingError(
      'incompatible',
      'Direct computer connections require the iOS or Android app (or an https:// address).'
    )
  throw new PairingError('unreachable', 'Could not reach the computer')
}
