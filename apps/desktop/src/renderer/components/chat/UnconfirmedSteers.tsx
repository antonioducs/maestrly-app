import { TriangleAlert } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { Button } from '@/components/ui/button'

/** An instruction sent to the running turn, kept until its receipt says where it went. */
export interface SteerReceipt {
  id: string
  text: string
  status: 'sending' | 'uncertain'
}

/**
 * Instructions the running turn may or may not have taken. Nothing is sent again on its own: the text waits here for
 * the person, who can look at the conversation first.
 */
export function UnconfirmedSteers({
  steers,
  onEdit,
  onDismiss,
}: {
  steers: readonly SteerReceipt[]
  onEdit(steer: SteerReceipt): void
  onDismiss(id: string): void
}) {
  const { t } = useTranslation('chat')
  const uncertain = steers.filter((steer) => steer.status === 'uncertain')
  if (!uncertain.length) return null
  return (
    <div className="mx-auto mb-1.5 flex w-full max-w-3xl flex-col gap-1.5 px-1">
      {uncertain.map((steer) => (
        <div
          key={steer.id}
          role="alert"
          data-testid="steer-uncertain"
          className="flex gap-2.5 rounded-lg border border-amber-500/25 bg-amber-500/[0.08] px-3 py-2 text-[12px] text-amber-100"
        >
          <TriangleAlert aria-hidden="true" className="mt-0.5 size-3.5 shrink-0 text-amber-300" />
          <div className="min-w-0 flex-1">
            <p className="leading-snug">{t('view.steerUncertain')}</p>
            <p className="mt-1 line-clamp-3 whitespace-pre-wrap break-words text-[13px] text-foreground">
              {steer.text}
            </p>
            <div className="mt-2 flex flex-wrap gap-1.5">
              <Button size="sm" variant="secondary" className="h-7 px-2.5" onClick={() => onEdit(steer)}>
                {t('view.steerUncertainEdit')}
              </Button>
              <Button size="sm" variant="ghost" className="h-7 px-2.5" onClick={() => onDismiss(steer.id)}>
                {t('view.dismiss')}
              </Button>
            </div>
          </div>
        </div>
      ))}
    </div>
  )
}
