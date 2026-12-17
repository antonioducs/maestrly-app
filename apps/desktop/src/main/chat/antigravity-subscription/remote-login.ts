import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fleetLoginUrlAllowed, fleetLoginCallbackFromAuthUrl } from '@maestrly/bot-fleet-protocol'

/**
 * Captures the Antigravity CLI's browser launch URL without opening a browser on the host.
 * Provides POSIX `xdg-open` and `open` shims ahead of `PATH` (plus `BROWSER` fallback) and sets a synthetic
 * `DISPLAY` on headless Linux so the CLI proceeds with browser OAuth instead of failing with "no browser available".
 */
export async function captureAntigravityBrowser(
  onUrl: (url: string) => void,
  baseEnv: NodeJS.ProcessEnv,
  onUnsupported: () => void
): Promise<{
  env: NodeJS.ProcessEnv
  close(): Promise<void>
}> {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'maestrly-google-login-'))
  const script = path.join(directory, 'browser')
  const xdgOpen = path.join(directory, 'xdg-open')
  const macOpen = path.join(directory, 'open')
  const output = path.join(directory, 'url')
  const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'"
  const body =
    '#!/bin/sh\numask 077\nprintf "%s" "$1" > ' +
    quote(output + '.tmp') +
    '\n/bin/mv ' +
    quote(output + '.tmp') +
    ' ' +
    quote(output) +
    '\n'
  try {
    await Promise.all([
      writeFile(script, body, { mode: 0o700 }),
      writeFile(xdgOpen, body, { mode: 0o700 }),
      writeFile(macOpen, body, { mode: 0o700 }),
    ])
  } catch (error) {
    await rm(directory, { recursive: true, force: true })
    throw error
  }
  let closed = false
  let delivered = false
  let reading = Promise.resolve()
  const timer = setInterval(() => {
    reading = reading
      .then(async () => {
        if (closed || delivered) return
        const url = await readFile(output, 'utf8').catch(() => '')
        if (closed || !url) return
        delivered = true
        if (fleetLoginUrlAllowed('antigravity', url) && fleetLoginCallbackFromAuthUrl(url)) onUrl(url)
        else onUnsupported()
      })
      .catch(() => undefined)
  }, 100)
  timer.unref()
  const existingPath = baseEnv.PATH ?? '/usr/bin:/bin'
  const env: NodeJS.ProcessEnv = {
    BROWSER: '/bin/sh ' + quote(script) + ' %s',
    PATH: `${directory}${path.delimiter}${existingPath}`,
  }
  if (process.platform === 'linux' && !baseEnv.DISPLAY && !baseEnv.WAYLAND_DISPLAY) {
    env.DISPLAY = ':99'
  }
  return {
    env,
    async close() {
      closed = true
      clearInterval(timer)
      await reading
      await rm(directory, { recursive: true, force: true })
    },
  }
}
