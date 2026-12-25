import { z } from 'zod'
import { FLEET_ATTENTION_FEATURE, FLEET_PHONES_FEATURE } from './constants.js'
import { isAllowedFleetUrl, normalizePairingCode } from './helpers.js'

/** Default TCP port a computer's peer server listens on. */
export const PEER_PHONE_DEFAULT_PORT = 7690
/** How long a one-use phone pairing code stays valid on the computer (10 minutes, as on a bot server). */
export const PEER_PHONE_CODE_TTL_MS = 10 * 60_000
/** Maximum candidate host addresses carried in a pairing link or stored for a paired computer. */
export const PEER_PHONE_MAX_ADDRESSES = 8
/** Synthetic environment slug used in attention keys (`chat:local/<id>`) for a direct computer connection. */
export const PEER_PHONE_ENV_ID = 'local'

/** HTTP and WebSocket paths a computer's peer server exposes to paired phones. */
export const PEER_PHONE_PATHS = {
  hello: '/v1/peer/hello',
  pair: '/v1/peer/phone-pair',
  self: '/v1/peer/self',
  bridge: '/v1/bridge',
  push: '/v1/devices/self/push',
  pushTest: '/v1/devices/self/push/test',
  attention: '/v1/attention',
  attentionSeen: '/v1/attention/seen',
  events: '/v1/events',
} as const

/** Features a computer's peer server advertises to paired phones. */
export const PEER_PHONE_FEATURES = [FLEET_PHONES_FEATURE, FLEET_ATTENTION_FEATURE] as const

export const peerPhoneOsSchema = z.enum(['mac', 'win', 'linux'])
export type PeerPhoneOs = z.infer<typeof peerPhoneOsSchema>

export const peerPhonePlatformSchema = z.enum(['ios', 'android'])
export type PeerPhonePlatform = z.infer<typeof peerPhonePlatformSchema>

export const peerPhoneFingerprintSchema = z.string().regex(/^[0-9a-f]{64}$/)
export const peerPhoneAddressSchema = z.string().min(1).max(255)

export const peerPhonePairRequestSchema = z
  .object({
    code: z.string().min(1).max(32),
    deviceName: z.string().min(1).max(128),
    platform: peerPhonePlatformSchema,
    locale: z.string().min(2).max(16).optional(),
  })
  .strict()
export type PeerPhonePairRequest = z.infer<typeof peerPhonePairRequestSchema>

export const peerPhonePairResponseSchema = z.object({
  /** Device id minted by the computer for this phone; used as the connection id and push `device` field. */
  deviceId: z.string().uuid(),
  /** Bearer token for this phone on the computer's peer server. */
  token: z.string().min(32).max(256),
  /** Stable peer identity id of the computer itself. */
  hostDeviceId: z.string().uuid(),
  name: z.string().min(1).max(128),
  os: peerPhoneOsSchema,
  fingerprint: peerPhoneFingerprintSchema,
  port: z.number().int().min(1).max(65535),
  addresses: z.array(peerPhoneAddressSchema).max(PEER_PHONE_MAX_ADDRESSES),
  features: z.array(z.string()),
})
export type PeerPhonePairResponse = z.infer<typeof peerPhonePairResponseSchema>

const NAME_HOST = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*\.?$/i
const IPV6 = /^[0-9a-f:.]+$/i
const COMPUTER_PAIRING_LINK = /^maestrly:\/\/pair-computer\?([^#]*)$/

export function isValidComputerHost(value: string): boolean {
  const host = value.trim().replace(/^\[|\]$/g, '').replace(/\.$/, '')
  if (!host || host.length > 253) return false
  if (host.includes(':')) return IPV6.test(host)
  return NAME_HOST.test(host)
}

/** Formats `https://host:port` (omitting `:443`, bracketing IPv6 addresses). */
export function computerOrigin(host: string, port: number): string {
  const clean = host.trim().replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase()
  const authority = clean.includes(':') ? `[${clean}]` : clean
  return port === 443 ? `https://${authority}` : `https://${authority}:${port}`
}

export type ParsedComputerAddress = {
  host: string
  port: number
  origin: string
  /** True when the user wrote an explicit `https://` URL (e.g. Tailscale Serve with a trusted cert). */
  explicitHttps: boolean
}

/**
 * Parses a computer address typed by the owner:
 * - `192.168.1.20`, `100.64.1.2`, `macbook.local`, `macbook.tailnet.ts.net` -> default peer port (7690)
 * - `host:port` or `[ipv6]:port` -> given port
 * - `https://host` -> port 443 (`explicitHttps: true`, suitable for Tailscale Serve / reverse proxies)
 * - `https://host:port` -> given port (`explicitHttps: true`)
 */
export function parseComputerAddress(input: string): ParsedComputerAddress | null {
  const trimmed = input.trim()
  if (!trimmed || /\s/.test(trimmed) || /[?#]/.test(trimmed)) return null

  if (/^https:\/\//i.test(trimmed)) {
    const allowed = isAllowedFleetUrl(trimmed)
    if (!allowed.ok || !allowed.origin.startsWith('https://')) return null
    const url = new URL(allowed.origin)
    const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase()
    const port = url.port ? Number(url.port) : 443
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null
    return { host, port, origin: allowed.origin, explicitHttps: true }
  }
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) return null
  if (trimmed.includes('@') || trimmed.includes('/')) return null

  let host: string
  let portText: string | undefined
  const bracketed = /^\[([^\]]+)\](?::(\d+))?$/.exec(trimmed)
  if (bracketed) {
    host = bracketed[1]
    portText = bracketed[2]
    if (!host.includes(':') || !IPV6.test(host)) return null
  } else if ((trimmed.match(/:/g) ?? []).length > 1) {
    if (!IPV6.test(trimmed)) return null
    host = trimmed
  } else {
    const [name, port, ...rest] = trimmed.split(':')
    if (rest.length || port === '') return null
    host = name.replace(/\.$/, '')
    portText = port
    if (!NAME_HOST.test(host)) return null
  }
  const port = portText === undefined ? PEER_PHONE_DEFAULT_PORT : Number(portText)
  if (!/^\d*$/.test(portText ?? '') || !Number.isInteger(port) || port < 1 || port > 65535) return null
  const normalizedHost = host.toLowerCase()
  return { host: normalizedHost, port, origin: computerOrigin(normalizedHost, port), explicitHttps: false }
}

export type ComputerPairingLink = {
  addresses: string[]
  port: number
  origin: string | null
  fingerprint: string | null
  code: string
  name: string | null
}

/** Builds a QR-code link (`maestrly://pair-computer?...`) for pairing a phone directly with a desktop computer. */
export function formatComputerPairingLink(input: {
  addresses?: readonly string[]
  port?: number
  origin?: string | null
  fingerprint?: string | null
  code: string
  name?: string | null
}): string {
  const code = normalizePairingCode(input.code)
  if (!code) throw new Error('Invalid pairing code')
  const port = input.port ?? PEER_PHONE_DEFAULT_PORT
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid peer port')

  const addresses = [...new Set((input.addresses ?? []).map((item) => item.trim().replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase()).filter(isValidComputerHost))].slice(
    0,
    PEER_PHONE_MAX_ADDRESSES
  )

  let origin: string | null = null
  if (input.origin) {
    const allowed = isAllowedFleetUrl(input.origin.trim())
    if (!allowed.ok || !allowed.origin.startsWith('https://')) throw new Error('Computer HTTPS origin must use HTTPS')
    origin = allowed.origin
  }

  let fingerprint: string | null = null
  if (input.fingerprint) {
    const normalized = input.fingerprint.replace(/:/g, '').toLowerCase()
    if (!peerPhoneFingerprintSchema.safeParse(normalized).success) throw new Error('Invalid certificate fingerprint')
    fingerprint = normalized
  }

  if (!origin && (addresses.length === 0 || !fingerprint))
    throw new Error('Computer pairing link requires either an HTTPS origin or addresses with a certificate fingerprint')

  const params: string[] = [`code=${code}`]
  if (fingerprint) params.push(`fp=${fingerprint}`)
  if (addresses.length > 0) params.push(`addrs=${encodeURIComponent(addresses.join(','))}`)
  if (port !== PEER_PHONE_DEFAULT_PORT && addresses.length > 0) params.push(`port=${port}`)
  if (origin) params.push(`origin=${encodeURIComponent(origin)}`)
  const name = input.name?.trim().slice(0, 64)
  if (name) params.push(`name=${encodeURIComponent(name)}`)
  return `maestrly://pair-computer?${params.join('&')}`
}

/** Parses a `maestrly://pair-computer?...` QR link. Parsed by hand for React Native compatibility. */
export function parseComputerPairingLink(text: string): ComputerPairingLink | null {
  const query = COMPUTER_PAIRING_LINK.exec(text.trim())?.[1]
  if (query === undefined) return null
  const fields = new Map<string, string>()
  for (const part of query.split('&')) {
    const at = part.indexOf('=')
    if (at < 1) continue
    try {
      fields.set(part.slice(0, at), decodeURIComponent(part.slice(at + 1).replace(/\+/g, ' ')))
    } catch {
      return null
    }
  }
  const code = normalizePairingCode(fields.get('code') ?? '')
  if (!code) return null

  const portRaw = fields.get('port')
  let port = PEER_PHONE_DEFAULT_PORT
  if (portRaw !== undefined) {
    if (!/^\d+$/.test(portRaw)) return null
    port = Number(portRaw)
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null
  }

  const fpRaw = fields.get('fp')
  let fingerprint: string | null = null
  if (fpRaw !== undefined && fpRaw !== '') {
    const normalized = fpRaw.replace(/:/g, '').toLowerCase()
    if (!peerPhoneFingerprintSchema.safeParse(normalized).success) return null
    fingerprint = normalized
  }

  const addrsRaw = fields.get('addrs') ?? ''
  const addresses = [
    ...new Set(
      addrsRaw
        .split(',')
        .map((item) => item.trim().replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase())
        .filter(isValidComputerHost)
    ),
  ].slice(0, PEER_PHONE_MAX_ADDRESSES)

  const originRaw = fields.get('origin')
  let origin: string | null = null
  if (originRaw) {
    const allowed = isAllowedFleetUrl(originRaw)
    if (!allowed.ok || !allowed.origin.startsWith('https://')) return null
    origin = allowed.origin
  }

  if (!origin && (addresses.length === 0 || !fingerprint)) return null
  const name = fields.get('name')?.trim().slice(0, 128) || null
  return { addresses, port, origin, fingerprint, code, name }
}
