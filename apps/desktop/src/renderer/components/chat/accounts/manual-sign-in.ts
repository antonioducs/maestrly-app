import { fleetAntigravityManualUrlAllowed } from '@maestrly/bot-fleet-protocol'
import {
  ANTIGRAVITY_LOGIN_CODE_MAX_LENGTH,
  CLAUDE_LOGIN_CODE_MAX_LENGTH,
  type ChatSubscriptionAuthStatus,
  type ChatSubscriptionCodeResult,
  type ChatSubscriptionLoginResult,
  type ChatSubscriptionProviderKind,
} from '../../../../shared/chat'

export type ManualSignInProviderKind = 'claude-subscription' | 'antigravity-subscription'

function signInCopy(provider: 'claude' | 'antigravity') {
  const prefix = `settings.${provider}Subscription`
  return {
    title: prefix + 'ManualTitle',
    hint: prefix + 'ManualHint',
    copy: prefix + 'ManualCopy',
    open: prefix + 'ManualOpen',
    codeLabel: prefix + 'CodeLabel',
    codePlaceholder: prefix + 'CodePlaceholder',
    codeSubmit: prefix + 'CodeSubmit',
    codeSent: prefix + 'CodeSent',
    codeError: {
      'invalid-code': prefix + 'CodeInvalid',
      'not-waiting': prefix + 'CodeExpired',
      'unknown-account': prefix + 'CodeFailed',
    },
    codeFailed: prefix + 'CodeFailed',
  }
}

export const MANUAL_SIGN_IN_COPY = {
  'claude-subscription': signInCopy('claude'),
  'antigravity-subscription': signInCopy('antigravity'),
}

export const MANUAL_SIGN_IN_MAX_LENGTH: Record<ManualSignInProviderKind, number> = {
  'claude-subscription': CLAUDE_LOGIN_CODE_MAX_LENGTH,
  'antigravity-subscription': ANTIGRAVITY_LOGIN_CODE_MAX_LENGTH,
}

export function isManualSignInProviderKind(
  providerKind: ChatSubscriptionProviderKind
): providerKind is ManualSignInProviderKind {
  return providerKind === 'claude-subscription' || providerKind === 'antigravity-subscription'
}

// A remote host supplies its own status. Check Google's URL here too before offering to open it locally.
export function manualSignInUrlFor(
  providerKind: ChatSubscriptionProviderKind,
  status: ChatSubscriptionAuthStatus | null,
  loginInstructions: ChatSubscriptionLoginResult | null
): string | undefined {
  if (status?.state !== 'signing-in' || !isManualSignInProviderKind(providerKind)) return undefined
  const url = status.manualUrl ?? loginInstructions?.manualUrl
  if (providerKind === 'antigravity-subscription' && (!url || !fleetAntigravityManualUrlAllowed(url))) return undefined
  return url
}

/** Keeps an already-broadcast `authUrl` or `manualUrl` when the `login` IPC reply arrives later without it. */
export function mergeSigningInStatus(
  current: ChatSubscriptionAuthStatus | null,
  resultStatus: ChatSubscriptionAuthStatus | undefined
): ChatSubscriptionAuthStatus {
  if (current?.state === 'signing-in' && (current.authUrl || current.manualUrl)) return current
  return resultStatus ?? { state: 'signing-in', authenticated: false }
}

export type ManualSignInState = 'idle' | 'sending' | 'sent'

export type ManualSignInOutcome = { status: 'ignored' } | { status: 'sent' } | { status: 'error'; errorKey: string }

/**
 * Single-flight submission guard for manual OAuth codes / callback URLs.
 * Keeps no history or logs and blocks both concurrent double-submits and re-submits after acceptance.
 */
export function createManualSignInSubmitter(
  providerKind: ManualSignInProviderKind,
  submitCode: (code: string) => Promise<ChatSubscriptionCodeResult>
) {
  const copy = MANUAL_SIGN_IN_COPY[providerKind]
  let currentState: ManualSignInState = 'idle'
  let generation = 0

  return {
    state(): ManualSignInState {
      return currentState
    },
    reset(): void {
      generation += 1
      currentState = 'idle'
    },
    async submit(rawValue: string, onSending?: () => void): Promise<ManualSignInOutcome> {
      const trimmed = rawValue.trim()
      if (!trimmed || currentState !== 'idle') return { status: 'ignored' }
      const attempt = generation
      currentState = 'sending'
      onSending?.()
      try {
        const result = await submitCode(trimmed)
        if (attempt !== generation) return { status: 'ignored' }
        if (result.ok) {
          currentState = 'sent'
          return { status: 'sent' }
        }
        currentState = 'idle'
        return { status: 'error', errorKey: result.error ? copy.codeError[result.error] : copy.codeFailed }
      } catch {
        if (attempt !== generation) return { status: 'ignored' }
        currentState = 'idle'
        return { status: 'error', errorKey: copy.codeFailed }
      }
    },
  }
}
