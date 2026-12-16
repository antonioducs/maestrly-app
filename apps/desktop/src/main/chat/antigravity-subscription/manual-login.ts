import { spawn } from 'node:child_process'
import { ANTIGRAVITY_OAUTH_CALLBACK, fleetAntigravityManualUrlAllowed } from '@maestrly/bot-fleet-protocol'
import { ANTIGRAVITY_LOGIN_CODE_MAX_LENGTH } from '../../../shared/chat'

export type AntigravityManualLogin = (url: string, submitCode: (code: string) => boolean) => void

/** A single answer to the CLI's prompt. Keep the callback intact for the CLI's own OAuth checks. */
function loginAnswer(input: unknown, state: string | null): string | null {
  if (typeof input !== 'string' || input.length > ANTIGRAVITY_LOGIN_CODE_MAX_LENGTH || /[^\x20-\x7e]/.test(input))
    return null
  const value = input.trim()
  const code = /^[A-Za-z0-9._~-][A-Za-z0-9._~+/=-]*$/
  if (code.test(value)) return value
  if (!value.startsWith(ANTIGRAVITY_OAUTH_CALLBACK + '?') || /[ #\\]/.test(value)) return null
  const params = new URL(value).searchParams
  const codes = params.getAll('code')
  const states = params.getAll('state')
  if (params.has('error') || codes.length !== 1 || !code.test(codes[0])) return null
  if (states.length && (states.length !== 1 || states[0] !== state)) return null
  return value
}

/**
 * Drive the CLI with private pipes. A compatibility probe uses a disposable home and sends EOF at the
 * prompt. Never include process output in diagnostics: the CLI echoes the answer, even on failure.
 */
export function runAntigravityManualLogin(
  options: { command: string; args: readonly string[]; cwd: string; env: NodeJS.ProcessEnv },
  signal: AbortSignal,
  onReady: AntigravityManualLogin | 'probe'
): Promise<void> {
  signal.throwIfAborted()
  const index = options.args.indexOf('acp')
  const prefix = index < 0 ? options.args : options.args.slice(0, index)
  const child = spawn(options.command, [...prefix, 'login', '--no-browser'], {
    cwd: options.cwd,
    env: options.env,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'ignore'],
  })
  return new Promise((resolve, reject) => {
    let output = ''
    let ready = false
    let submitted = false
    let stopped = false
    const stop = () => {
      stopped = true
      child.kill('SIGKILL')
    }
    signal.addEventListener('abort', stop, { once: true })
    child.stdin.on('error', stop)
    child.once('error', () => {
      stopped = true
    })
    child.stdout.setEncoding('utf8')
    child.stdout.on('error', stop)
    child.stdout.on('data', (chunk: string) => {
      if (ready || stopped) return
      output += chunk
      if (output.length > 16_384) return stop()
      if (!output.includes('Paste the authorization code')) return
      const url = output
        .split(/\r?\n/)
        .map((line) => line.trim())
        .find((line) => line.startsWith('https://'))
      output = ''
      if (!url || !fleetAntigravityManualUrlAllowed(url)) return stop()
      ready = true
      if (onReady === 'probe') {
        child.stdin.end()
        return
      }
      const state = new URL(url).searchParams.get('state')
      try {
        onReady(url, (input) => {
          if (submitted || stopped || !child.stdin.writable) return false
          const answer = loginAnswer(input, state)
          if (!answer) return false
          submitted = true
          child.stdin.end(answer + '\n')
          return true
        })
      } catch {
        stop()
      }
    })
    // Hold the runtime lease until the child and its pipes are closed, including on cancellation.
    child.once('close', (exit) => {
      signal.removeEventListener('abort', stop)
      const success = !stopped && ready && (onReady === 'probe' ? exit === 1 : submitted && exit === 0)
      stopped = true
      if (signal.aborted) reject(signal.reason)
      else if (success) resolve()
      else reject(new Error('Google sign-in did not complete. Please try again.'))
    })
  })
}
