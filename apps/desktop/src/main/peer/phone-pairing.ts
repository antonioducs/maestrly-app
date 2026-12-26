import { createHash, randomInt, randomUUID, timingSafeEqual } from 'node:crypto'
import {
  formatPairingCode,
  normalizePairingCode,
  PEER_PHONE_CODE_TTL_MS,
  PEER_PHONE_FEATURES,
  type PeerPhonePairRequest,
  type PeerPhonePairResponse,
} from '@maestrly/bot-fleet-protocol'
import { InstanceHttpError } from '../fleet/instance/http'
import type { PeerPhonePairingCode } from '../../shared/peer'
import type { RemoteOs } from '../../shared/remote-bridge'
import { cleanPeerName, type PeerIdentity } from './identity'
import { issueToken, newPhonePeerRecord, type PeerStore } from './store'

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'
const MAX_ACTIVE_CODES = 5
const REQUEST_WINDOW_MS = 60_000
const REQUESTS_PER_WINDOW = 10
const FAILURE_WINDOW_MS = 600_000
const FAILURE_LIMIT = 5
const COOLDOWN_MS = 600_000

const codeDigest = (normalized: string): Buffer => createHash('sha256').update(normalized).digest()

function generateRawCode(): string {
  let out = ''
  for (let i = 0; i < 8; i++) out += CROCKFORD[randomInt(0, CROCKFORD.length)]
  return out
}

interface ActiveCode {
  hash: Buffer
  expiresAt: number
}

export interface PhonePairingsDeps {
  identity(): PeerIdentity | null
  name(): string
  os: RemoteOs
  port(): number | null
  localAddresses(): string[]
  store: Pick<PeerStore, 'savePhone'>
  now?(): number
  generateCode?(): string
  deviceId?(): string
}

/**
 * One-use pairing codes that let the owner's phones pair directly with this computer's peer server.
 * Codes hold 40 bits of entropy (8 Crockford base32 characters), expire in 10 minutes, and are rate-limited.
 */
export class PhonePairings {
  private codes: ActiveCode[] = []
  private failures: number[] = []
  private cooldownUntil = 0
  private readonly requests = new Map<string, number[]>()
  private readonly now: () => number

  constructor(private readonly deps: PhonePairingsDeps) {
    this.now = deps.now ?? Date.now
  }

  /** Creates a new one-use phone pairing code and returns the metadata the desktop QR dialog displays. */
  create(): PeerPhonePairingCode {
    const identity = this.deps.identity()
    if (!identity) throw new InstanceHttpError(503, 'INSTANCE_UNAVAILABLE', 'Keyring is unavailable.')
    const port = this.deps.port()
    if (port === null) throw new InstanceHttpError(409, 'CONFLICT', 'Computer sharing is not enabled.')

    const now = this.now()
    this.prune(now)
    const raw = normalizePairingCode(this.deps.generateCode?.() ?? generateRawCode())
    if (!raw) throw new Error('Generated an invalid pairing code.')
    const expiresAt = now + PEER_PHONE_CODE_TTL_MS
    this.codes.push({ hash: codeDigest(raw), expiresAt })
    while (this.codes.length > MAX_ACTIVE_CODES) this.codes.shift()

    return {
      code: formatPairingCode(raw),
      expiresAt,
      fingerprint: identity.fingerprint,
      port,
      addresses: this.deps.localAddresses(),
      name: this.deps.name(),
    }
  }

  /** Redeems a one-use pairing code for a phone bearer token and records the phone in the peer store. */
  redeem(input: PeerPhonePairRequest, remote: string): PeerPhonePairResponse {
    const now = this.now()
    const recent = (this.requests.get(remote) ?? []).filter((at) => now - at < REQUEST_WINDOW_MS)
    if (recent.length >= REQUESTS_PER_WINDOW)
      throw new InstanceHttpError(429, 'RATE_LIMITED', 'Too many pairing attempts. Wait a minute.')
    recent.push(now)
    this.requests.set(remote, recent)

    if (now < this.cooldownUntil)
      throw new InstanceHttpError(429, 'RATE_LIMITED', 'Too many failed pairing attempts. Try again later.')

    const identity = this.deps.identity()
    const port = this.deps.port()
    if (!identity || port === null)
      throw new InstanceHttpError(503, 'INSTANCE_UNAVAILABLE', 'This computer is not accepting pairings.')

    this.prune(now)
    const normalized = normalizePairingCode(input.code)
    if (!normalized) {
      this.recordFailure(now)
      throw new InstanceHttpError(401, 'UNAUTHORIZED', 'Invalid or expired pairing code.')
    }

    const presented = codeDigest(normalized)
    let matchedIndex = -1
    for (let i = 0; i < this.codes.length; i++) {
      if (timingSafeEqual(this.codes[i].hash, presented)) matchedIndex = i
    }
    if (matchedIndex === -1) {
      this.recordFailure(now)
      throw new InstanceHttpError(401, 'UNAUTHORIZED', 'Invalid or expired pairing code.')
    }

    // Consume the code immediately so it can never be redeemed twice.
    this.codes.splice(matchedIndex, 1)

    const deviceId = this.deps.deviceId?.() ?? randomUUID()
    const token = issueToken()
    const phoneName = cleanPeerName(input.deviceName) || 'Phone'
    this.deps.store.savePhone(
      newPhonePeerRecord({
        deviceId,
        name: phoneName,
        platform: input.platform,
        issuedToken: token,
        now,
      })
    )

    return {
      deviceId,
      token,
      hostDeviceId: identity.deviceId,
      name: this.deps.name(),
      os: this.deps.os,
      fingerprint: identity.fingerprint,
      port,
      addresses: this.deps.localAddresses(),
      features: [...PEER_PHONE_FEATURES],
    }
  }

  /** Invalidates all pending pairing codes (e.g. when sharing is turned off). */
  clear(): void {
    this.codes = []
  }

  private prune(now: number): void {
    this.codes = this.codes.filter((entry) => entry.expiresAt > now)
  }

  private recordFailure(now: number): void {
    this.failures = this.failures.filter((at) => now - at < FAILURE_WINDOW_MS)
    this.failures.push(now)
    if (this.failures.length >= FAILURE_LIMIT) {
      this.cooldownUntil = now + COOLDOWN_MS
      this.failures = []
    }
  }
}
