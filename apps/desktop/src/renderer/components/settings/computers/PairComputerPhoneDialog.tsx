import { useCallback, useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { formatComputerPairingLink, isAllowedFleetUrl } from '@maestrly/bot-fleet-protocol'
import { formatPeerAddress, type PeerOverview, type PeerPhonePairingCode } from '../../../../shared/peer'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { acceptPeerOverview } from '@/lib/peer/use-peer-overview'
import { cn } from '@/lib/utils'
import { QrCode } from '../bot-server/QrCode'

const formatTime = (seconds: number) => `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
const secondsLeft = (expiresAt: number, now: number) => Math.max(0, Math.ceil((expiresAt - now) / 1000))

/** Shows a one-use QR code and 8-character code so the owner's phone can pair directly with this computer. */
export function PairComputerPhoneDialog({ overview, onClose }: { overview: PeerOverview; onClose: () => void }) {
  const { t } = useTranslation('ui')
  const [pairing, setPairing] = useState<PeerPhonePairingCode | null>(null)
  const [customOrigin, setCustomOrigin] = useState('')
  const [showAdvanced, setShowAdvanced] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [now, setNow] = useState(() => Date.now())

  const create = useCallback(async () => {
    setBusy(true)
    setError(null)
    try {
      if (!overview.hosting) {
        const next = await window.api.peerSetHosting(true)
        acceptPeerOverview(next)
        if (!next.hosting || next.port === null) {
          setError(
            next.hostingError
              ? t('settings.computers.hostingFailed', { error: next.hostingError })
              : t('settings.computers.phoneDialog.notHosting')
          )
          return
        }
      }
      const result = await window.api.peerCreatePhonePairing()
      if (!result.ok) {
        setError(
          result.error === 'unavailable'
            ? t('settings.computers.keyringUnavailable')
            : t('settings.computers.phoneDialog.notHosting')
        )
        return
      }
      setPairing(result.pairing)
      setNow(Date.now())
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusy(false)
    }
  }, [overview.hosting, t])

  useEffect(() => {
    void create()
  }, [])

  useEffect(() => {
    if (!pairing) return
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [pairing])

  const trimmedOrigin = customOrigin.trim()
  const originError = useMemo(() => {
    if (!trimmedOrigin) return null
    const allowed = isAllowedFleetUrl(trimmedOrigin)
    if (!allowed.ok || !allowed.origin.startsWith('https://')) return t('settings.computers.phoneDialog.originInvalid')
    return null
  }, [trimmedOrigin, t])

  const left = pairing ? secondsLeft(pairing.expiresAt, now) : 0
  const expired = pairing !== null && left === 0
  const link = useMemo(() => {
    if (!pairing || originError) return null
    try {
      return formatComputerPairingLink({
        addresses: pairing.addresses,
        port: pairing.port,
        fingerprint: pairing.fingerprint,
        code: pairing.code,
        name: pairing.name,
        origin: trimmedOrigin || null,
      })
    } catch {
      return null
    }
  }, [pairing, originError, trimmedOrigin])

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose()
      }}
    >
      <DialogContent data-peer-pair-phone-dialog>
        <DialogHeader>
          <DialogTitle>{t('settings.computers.phoneDialog.title')}</DialogTitle>
          <DialogDescription>{t('settings.computers.phoneDialog.description')}</DialogDescription>
        </DialogHeader>

        {error && (
          <p role="alert" className="rounded-md border border-destructive/40 p-3 text-xs text-destructive">
            {error}
          </p>
        )}

        {pairing && (
          <div className="flex flex-col items-center gap-3">
            {link ? (
              <QrCode
                text={link}
                label={t('settings.computers.phoneDialog.qrLabel')}
                className={cn('size-56 rounded-md', expired && 'opacity-25')}
              />
            ) : (
              <div className="flex size-56 items-center justify-center rounded-md border border-dashed border-border p-4 text-center text-xs text-muted-foreground">
                {t('settings.computers.phoneDialog.noAddress')}
              </div>
            )}
            <p className="text-xs text-muted-foreground">{t('settings.computers.phoneDialog.codeLabel')}</p>
            <p
              data-peer-phone-code
              className={cn('font-mono text-2xl tracking-[0.2em]', expired && 'text-muted-foreground line-through')}
            >
              {pairing.code}
            </p>
            <p role="status" className="text-xs text-muted-foreground">
              {expired
                ? t('settings.computers.phoneDialog.expired')
                : t('settings.computers.phoneDialog.expiresIn', { time: formatTime(left) })}
            </p>
            {pairing.addresses.length > 0 && (
              <p className="w-full rounded-md bg-white/[0.03] px-3 py-2 text-center text-[11px] leading-relaxed text-muted-foreground">
                <span className="font-mono text-foreground">
                  {pairing.addresses.map((address) => formatPeerAddress(address, pairing.port)).join(' · ')}
                </span>
                <span className="mt-1 block">{t('settings.computers.phoneDialog.networkHint')}</span>
              </p>
            )}
          </div>
        )}

        <div className="space-y-2 border-t border-border pt-3">
          <button
            type="button"
            className="text-xs text-muted-foreground underline underline-offset-2 hover:text-foreground"
            onClick={() => setShowAdvanced((value) => !value)}
          >
            {t('settings.computers.phoneDialog.advancedToggle')}
          </button>
          {showAdvanced && (
            <label className="block space-y-1 text-xs">
              <span className="text-muted-foreground">{t('settings.computers.phoneDialog.originLabel')}</span>
              <Input
                type="url"
                value={customOrigin}
                placeholder="https://macbook.tail1234.ts.net"
                aria-invalid={originError !== null}
                onChange={(event) => setCustomOrigin(event.target.value)}
                className="h-8 bg-surface-elevated text-xs"
              />
              {originError && (
                <span role="alert" className="block text-destructive">
                  {originError}
                </span>
              )}
              <span className="block text-[11px] text-muted-foreground">
                {t('settings.computers.phoneDialog.originHelp')}
              </span>
            </label>
          )}
        </div>

        <DialogFooter>
          <Button variant="outline" disabled={busy} onClick={() => void create()}>
            {t('settings.computers.phoneDialog.newCode')}
          </Button>
          <Button onClick={onClose}>{t('settings.computers.phoneDialog.close')}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
