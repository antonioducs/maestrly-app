import { describe, expect, it } from 'vitest'
import {
  PEER_PHONE_DEFAULT_PORT,
  computerOrigin,
  formatComputerPairingLink,
  parseComputerAddress,
  parseComputerPairingLink,
  peerPhonePairRequestSchema,
  peerPhonePairResponseSchema,
} from '../src/index.js'

const FP = 'a'.repeat(64)

describe('peer-phone protocol helpers', () => {
  it('formats and parses a direct computer pairing link with addresses and fingerprint', () => {
    const link = formatComputerPairingLink({
      addresses: ['100.88.1.5', '192.168.1.20', 'MacBook.local.'],
      port: PEER_PHONE_DEFAULT_PORT,
      fingerprint: FP,
      code: '7KQ2-M9XD',
      name: 'Studio MacBook',
    })
    expect(link).toContain('maestrly://pair-computer?')
    expect(link).not.toContain('port=')

    const parsed = parseComputerPairingLink(link)
    expect(parsed).toEqual({
      addresses: ['100.88.1.5', '192.168.1.20', 'macbook.local'],
      port: 7690,
      origin: null,
      fingerprint: FP,
      code: '7KQ2M9XD',
      name: 'Studio MacBook',
    })
  })

  it('keeps non-default ports and optional explicit HTTPS origins in the pairing link', () => {
    const link = formatComputerPairingLink({
      addresses: ['100.88.1.5'],
      port: 8443,
      origin: 'https://macbook.tailnet.ts.net',
      fingerprint: FP,
      code: '7kq2 m9xd',
    })
    const parsed = parseComputerPairingLink(link)
    expect(parsed).toEqual({
      addresses: ['100.88.1.5'],
      port: 8443,
      origin: 'https://macbook.tailnet.ts.net',
      fingerprint: FP,
      code: '7KQ2M9XD',
      name: null,
    })
  })

  it('accepts an HTTPS-only pairing link without a certificate fingerprint (e.g. Tailscale Serve)', () => {
    const link = formatComputerPairingLink({
      origin: 'https://macbook.tailnet.ts.net',
      code: '7KQ2-M9XD',
      name: 'Studio',
    })
    expect(parseComputerPairingLink(link)).toEqual({
      addresses: [],
      port: 7690,
      origin: 'https://macbook.tailnet.ts.net',
      fingerprint: null,
      code: '7KQ2M9XD',
      name: 'Studio',
    })
  })

  it('rejects insecure or malformed computer pairing links', () => {
    expect(parseComputerPairingLink('maestrly://pair?server=https://bots.ts.net&code=7KQ2M9XD')).toBeNull()
    expect(parseComputerPairingLink('maestrly://pair-computer?code=7KQ2M9XD&addrs=192.168.1.20')).toBeNull()
    expect(parseComputerPairingLink(`maestrly://pair-computer?code=7KQ2M9XD&fp=${FP}`)).toBeNull()
    expect(
      parseComputerPairingLink('maestrly://pair-computer?code=7KQ2M9XD&origin=http://192.168.1.20:7690')
    ).toBeNull()
    expect(parseComputerPairingLink('maestrly://pair-computer?code=BAD&origin=https://mac.ts.net')).toBeNull()
    expect(parseComputerPairingLink(`maestrly://pair-computer?code=7KQ2M9XD&addrs=1.2.3.4&fp=short`)).toBeNull()
  })

  it('parses manual computer addresses (LAN IP, Tailscale IP, hostname, IPv6, and explicit HTTPS)', () => {
    expect(parseComputerAddress('192.168.1.20')).toEqual({
      host: '192.168.1.20',
      port: 7690,
      origin: 'https://192.168.1.20:7690',
      explicitHttps: false,
    })
    expect(parseComputerAddress('100.88.1.5:8443')).toEqual({
      host: '100.88.1.5',
      port: 8443,
      origin: 'https://100.88.1.5:8443',
      explicitHttps: false,
    })
    expect(parseComputerAddress('https://macbook.tailnet.ts.net')).toEqual({
      host: 'macbook.tailnet.ts.net',
      port: 443,
      origin: 'https://macbook.tailnet.ts.net',
      explicitHttps: true,
    })
    expect(parseComputerAddress('[fd7a:115c:a1e0::1]:7690')).toEqual({
      host: 'fd7a:115c:a1e0::1',
      port: 7690,
      origin: 'https://[fd7a:115c:a1e0::1]:7690',
      explicitHttps: false,
    })
    expect(parseComputerAddress('http://192.168.1.20:7690')).toBeNull()
    expect(parseComputerAddress('https://user:pass@mac.ts.net')).toBeNull()
    expect(parseComputerAddress('mac.local/extra')).toBeNull()
  })

  it('formats computer origins and validates request/response schemas', () => {
    expect(computerOrigin('mac.local', 7690)).toBe('https://mac.local:7690')
    expect(computerOrigin('mac.ts.net', 443)).toBe('https://mac.ts.net')
    expect(computerOrigin('::1', 7690)).toBe('https://[::1]:7690')

    expect(
      peerPhonePairRequestSchema.parse({ code: '7KQ2-M9XD', deviceName: 'iPhone', platform: 'ios', locale: 'pt-BR' })
    ).toMatchObject({ deviceName: 'iPhone', platform: 'ios' })

    const response = peerPhonePairResponseSchema.parse({
      deviceId: '11111111-1111-4111-8111-111111111111',
      token: 't'.repeat(43),
      hostDeviceId: '22222222-2222-4222-8222-222222222222',
      name: 'Studio',
      os: 'mac',
      fingerprint: FP,
      port: 7690,
      addresses: ['100.88.1.5'],
      features: ['phones', 'attention'],
    })
    expect(response.name).toBe('Studio')
  })
})
