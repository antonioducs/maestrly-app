import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import { useTranslation } from 'react-i18next'
import { Check, Copy, ExternalLink, Loader2 } from 'lucide-react'
import type { HostView } from '../../../../shared/hosts'
import type { ChatSubscriptionCodeResult } from '../../../../shared/chat'
import { CLAUDE_CODE_SETUP_DOCS_URL, claudeCodeSetupCommand, type ClaudeCodeSetupNeed } from './claude-code-setup'
import {
  createManualSignInSubmitter,
  MANUAL_SIGN_IN_COPY,
  MANUAL_SIGN_IN_MAX_LENGTH,
  type ManualSignInProviderKind,
  type ManualSignInState,
} from './manual-sign-in'
import { cn } from '@/lib/utils'
import { inputCls, linkButtonCls, secondaryButtonCls } from './account-ui'

function CopyButton({ text, label }: { text: string; label: string }) {
  const { t } = useTranslation('chat')
  const [copied, setCopied] = useState(false)
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined)
  useEffect(() => () => clearTimeout(timer.current), [])
  return (
    <button
      type="button"
      className={secondaryButtonCls}
      onClick={() =>
        void navigator.clipboard
          .writeText(text)
          .then(() => {
            setCopied(true)
            clearTimeout(timer.current)
            timer.current = setTimeout(() => setCopied(false), 2000)
          })
          .catch(() => undefined)
      }
    >
      {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
      {copied ? t('settings.claudeCodeCopied') : label}
    </button>
  )
}

/** How to install or update the Claude Code the subscription runs on, with the official command for the host. */
export function ClaudeCodeSetupNotice({
  need,
  host,
  checking,
  savedSignIn,
  onCheckAgain,
}: {
  need: ClaudeCodeSetupNeed
  host: Pick<HostView, 'os' | 'remote' | 'label' | 'server'>
  checking: boolean
  /** The sign-in the account still holds, used again once Claude Code is ready; null when there is none. */
  savedSignIn: { email: string | null } | null
  onCheckAgain: () => void
}) {
  const { t } = useTranslation('chat')
  const command = claudeCodeSetupCommand(need, host.os)
  const hostName = host.label || host.server
  return (
    <div
      data-claude-code-setup={need}
      className="mt-3 rounded-md border border-amber-500/30 bg-amber-500/[0.06] px-3 py-2.5 text-[12px]"
    >
      <p className="font-medium text-amber-200">
        {t(need === 'install' ? 'settings.claudeCodeInstallTitle' : 'settings.claudeCodeUpdateTitle')}
      </p>
      <p className="mt-0.5 text-muted-foreground">
        {need === 'update'
          ? t('settings.claudeCodeUpdateHint')
          : host.remote && hostName
            ? t('settings.claudeCodeInstallHintRemote', { host: hostName })
            : t('settings.claudeCodeInstallHint')}
      </p>
      {savedSignIn && (
        <p className="mt-1 text-foreground/80" data-claude-code-sign-in-kept>
          {savedSignIn.email
            ? t('settings.claudeCodeSignInKept', { email: savedSignIn.email })
            : t('settings.claudeCodeSignInKeptNoEmail')}
        </p>
      )}
      {need === 'install' && (
        <p className="mt-2 text-[11px] text-muted-foreground">{t(`settings.claudeCodeInstallShell_${host.os}`)}</p>
      )}
      <div className={cn('flex items-center gap-2', need === 'install' ? 'mt-1' : 'mt-2')}>
        <code className="min-w-0 flex-1 select-all overflow-x-auto whitespace-nowrap rounded bg-black/30 px-2 py-1.5 font-mono text-[11.5px] text-foreground">
          {command}
        </code>
        <CopyButton text={command} label={t('settings.claudeCodeCopyCommand')} />
      </div>
      <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1">
        <button
          type="button"
          className={linkButtonCls}
          onClick={() => void window.api.openExternalUrl(CLAUDE_CODE_SETUP_DOCS_URL)}
        >
          {t('settings.claudeCodeInstallDocs')}
          <ExternalLink className="h-3 w-3" />
        </button>
        <button type="button" className={linkButtonCls} disabled={checking} onClick={onCheckAgain}>
          {checking && <Loader2 className="h-3 w-3 animate-spin" />}
          {t('settings.claudeCodeCheckAgain')}
        </button>
      </div>
    </div>
  )
}

/**
 * Manual sign-in completion for subscriptions that accept a pasted authorization code or full callback URL (Claude
 * fallback and Google AI 1.5.32). Keeps no persistence or logs and blocks duplicate submissions.
 */
export function SubscriptionManualSignIn({
  providerKind,
  manualUrl,
  submitCode,
}: {
  providerKind: ManualSignInProviderKind
  manualUrl: string
  submitCode: (code: string) => Promise<ChatSubscriptionCodeResult>
}) {
  const { t } = useTranslation('chat')
  const copy = MANUAL_SIGN_IN_COPY[providerKind]
  const maxLength = MANUAL_SIGN_IN_MAX_LENGTH[providerKind]
  const [code, setCode] = useState('')
  const [state, setState] = useState<ManualSignInState>('idle')
  const [error, setError] = useState<string | null>(null)
  const submitCodeRef = useRef(submitCode)
  submitCodeRef.current = submitCode

  const submitter = useMemo(
    () => createManualSignInSubmitter(providerKind, (value) => submitCodeRef.current(value)),
    [providerKind, manualUrl]
  )

  useEffect(() => {
    setCode('')
    setState('idle')
    setError(null)
    return () => submitter.reset()
  }, [submitter])

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    const outcome = await submitter.submit(code, () => {
      setState('sending')
      setError(null)
    })
    if (outcome.status === 'ignored') return
    if (outcome.status === 'sent') {
      setCode('')
      setState('sent')
      return
    }
    setError(t(outcome.errorKey))
    setState('idle')
  }

  return (
    <div
      data-subscription-manual-sign-in={providerKind}
      data-claude-manual-sign-in={providerKind === 'claude-subscription' ? '' : undefined}
      className="mt-3 rounded-md border border-amber-400/25 bg-amber-400/[0.06] px-3 py-2.5 text-[12px]"
    >
      <p className="font-medium text-amber-100">{t(copy.title)}</p>
      <p className="mt-0.5 text-muted-foreground">{t(copy.hint)}</p>
      <div className="mt-2 flex items-center gap-2">
        <code
          className="min-w-0 flex-1 select-all truncate rounded bg-black/30 px-2 py-1.5 font-mono text-[11px] text-foreground/80"
          title={manualUrl}
        >
          {manualUrl}
        </code>
        <CopyButton text={manualUrl} label={t(copy.copy)} />
        <button type="button" className={secondaryButtonCls} onClick={() => void window.api.openExternalUrl(manualUrl)}>
          <ExternalLink className="h-3.5 w-3.5" />
          {t(copy.open)}
        </button>
      </div>
      <form className="mt-2 flex items-end gap-2" onSubmit={(event) => void submit(event)}>
        <label className="flex min-w-0 flex-1 flex-col gap-1 text-[11px] text-muted-foreground">
          {t(copy.codeLabel)}
          <input
            className={cn(inputCls, 'font-mono')}
            value={code}
            maxLength={maxLength}
            disabled={state === 'sending' || (providerKind === 'antigravity-subscription' && state === 'sent')}
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="off"
            spellCheck={false}
            placeholder={t(copy.codePlaceholder)}
            onChange={(event) => {
              if (state === 'sent') {
                submitter.reset()
                setState('idle')
              }
              setCode(event.target.value)
              setError(null)
            }}
          />
        </label>
        <button type="submit" className={secondaryButtonCls} disabled={!code.trim() || state !== 'idle'}>
          {state === 'sending' && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
          {t(copy.codeSubmit)}
        </button>
      </form>
      {state === 'sent' && (
        <p role="status" className="mt-2 text-muted-foreground">
          {t(copy.codeSent)}
        </p>
      )}
      {error && (
        <p role="alert" className="mt-2 text-destructive">
          {error}
        </p>
      )}
    </div>
  )
}
