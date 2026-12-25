import { formatComputerPairingLink } from '@maestrly/bot-fleet-protocol'
import { Redirect, useLocalSearchParams } from 'expo-router'

/** Deep link `maestrly://pair-computer?...`: opens the confirmation screen without pairing until the owner taps Pair. */
export default function PairComputerLink() {
  const params = useLocalSearchParams<{
    code?: string
    fp?: string
    addrs?: string
    port?: string
    origin?: string
    name?: string
  }>()
  let computerLink: string | null = null
  if (typeof params.code === 'string') {
    try {
      computerLink = formatComputerPairingLink({
        code: params.code,
        fingerprint: typeof params.fp === 'string' ? params.fp : null,
        addresses: typeof params.addrs === 'string' ? params.addrs.split(',') : [],
        port: typeof params.port === 'string' && /^\d+$/.test(params.port) ? Number(params.port) : undefined,
        origin: typeof params.origin === 'string' ? params.origin : null,
        name: typeof params.name === 'string' ? params.name : null,
      })
    } catch {
      computerLink = null
    }
  }
  if (!computerLink) return <Redirect href="/pair" />
  return <Redirect href={{ pathname: '/pair', params: { computerLink } }} />
}
