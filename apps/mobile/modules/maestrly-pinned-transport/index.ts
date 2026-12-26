import { requireOptionalNativeModule, type EventSubscription } from 'expo-modules-core'

export type PinnedRequestOptions = {
  url: string
  method: string
  headers: Record<string, string>
  body?: string
  pin?: string | null
  timeoutMs: number
}

export type PinnedRequestResponse = {
  status: number
  headers: Record<string, string>
  body: string
  fingerprint: string
}

export type PinnedStreamOptions = {
  url: string
  headers: Record<string, string>
  pin?: string | null
  timeoutMs?: number
}

export type PinnedSocketOptions = {
  url: string
  headers: Record<string, string>
  pin?: string | null
}

export type PinnedTransportNativeModule = {
  request(options: PinnedRequestOptions): Promise<PinnedRequestResponse>
  openStream(id: string, options: PinnedStreamOptions): void
  closeStream(id: string): void
  openSocket(id: string, options: PinnedSocketOptions): void
  sendSocket(id: string, data: string): void
  closeSocket(id: string, code?: number, reason?: string): void
  addListener(eventName: 'streamOpen', listener: (event: { id: string; status: number; fingerprint?: string }) => void): EventSubscription
  addListener(eventName: 'streamData', listener: (event: { id: string; chunk: string }) => void): EventSubscription
  addListener(eventName: 'streamEnd', listener: (event: { id: string; code?: string; error?: string }) => void): EventSubscription
  addListener(eventName: 'wsOpen', listener: (event: { id: string; fingerprint?: string }) => void): EventSubscription
  addListener(eventName: 'wsMessage', listener: (event: { id: string; data: string }) => void): EventSubscription
  addListener(eventName: 'wsClose', listener: (event: { id: string; code: number; reason?: string }) => void): EventSubscription
  addListener(eventName: 'wsError', listener: (event: { id: string; code?: string; message: string }) => void): EventSubscription
}

let cached: PinnedTransportNativeModule | null | undefined

export function getPinnedTransportNativeModule(): PinnedTransportNativeModule | null {
  if (cached !== undefined) return cached
  cached = requireOptionalNativeModule<PinnedTransportNativeModule>('MaestrlyPinnedTransport')
  return cached
}
