import { getPinnedTransportNativeModule } from '../../modules/maestrly-pinned-transport'
import type { PinnedTransportNativeModule } from './native-types'

export function getPinnedTransport(): PinnedTransportNativeModule | null {
  return getPinnedTransportNativeModule()
}
