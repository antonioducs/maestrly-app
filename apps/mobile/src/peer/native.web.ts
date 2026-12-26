import type { PinnedTransportNativeModule } from './native-types'

/** Web preview does not load the native TLS-pinning module; computers exposed over trusted HTTPS still work. */
export function getPinnedTransport(): PinnedTransportNativeModule | null {
  return null
}
