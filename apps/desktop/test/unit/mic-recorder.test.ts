import { afterEach, expect, it, vi } from 'vitest'
import { openMicStream } from '../../src/renderer/lib/mic-recorder'

afterEach(() => {
  vi.unstubAllGlobals()
})

it('does not open the microphone if the call ended while waiting for permission', async () => {
  const controller = new AbortController()
  const permission = Promise.withResolvers<void>()
  const getUserMedia = vi.fn()
  vi.stubGlobal('window', { api: { chatEnsureMicAccess: () => permission.promise } })
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia } })
  const opening = openMicStream('mic', {}, controller.signal)
  controller.abort()
  permission.resolve()
  await expect(opening).rejects.toBe(controller.signal.reason)
  expect(getUserMedia).not.toHaveBeenCalled()
})

it('does not open the default device after hangup if the selected device fails', async () => {
  const controller = new AbortController()
  const getUserMedia = vi.fn(async () => {
    controller.abort()
    throw new Error('Device unavailable')
  })
  vi.stubGlobal('window', { api: { chatEnsureMicAccess: async () => {} } })
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia } })
  await expect(openMicStream('mic', {}, controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
  expect(getUserMedia).toHaveBeenCalledOnce()
})
