import { useTranslation } from 'react-i18next'
import { AudioLines, Lightbulb, ScanSearch, type LucideIcon } from 'lucide-react'
import { BrandMark } from '@/components/BrandMark'
import { Button } from '@/components/ui/button'

export const STANDALONE_STARTERS: ReadonlyArray<{ id: 'explore' | 'investigate' | 'delegate'; icon: LucideIcon }> = [
  { id: 'explore', icon: Lightbulb },
  { id: 'investigate', icon: ScanSearch },
  { id: 'delegate', icon: AudioLines },
]

/**
 * What a new standalone chat shows before its first message: what it can do, and quick picks that start the request
 * in the composer. Nothing is sent; the person finishes the sentence. `onPick` also gets every starter, so that a
 * starter left untouched gives way to the next one picked.
 */
export function StandaloneEmptyState({ onPick }: { onPick?: (prompt: string, starters: string[]) => void }) {
  const { t } = useTranslation('chat')
  // Each starter ends with a colon; the space after it leaves the caret where the person goes on writing.
  const starters = STANDALONE_STARTERS.map((starter) => `${t(`messages.standaloneEmpty.${starter.id}.prompt`)} `)
  return (
    <div data-testid="standalone-empty-state" className="flex h-full items-center justify-center px-6 py-10 text-center">
      <div className="flex w-full max-w-lg flex-col items-center">
        <BrandMark className="h-12 text-foreground" />
        <h2 className="mt-5 text-[19px] font-semibold tracking-tight text-foreground">
          {t('messages.standaloneEmpty.title')}
        </h2>
        <p className="mt-3 text-[14px] leading-relaxed text-foreground/90">{t('messages.standaloneEmpty.description')}</p>
        {onPick && (
          <div
            role="group"
            aria-label={t('messages.standaloneEmpty.picksLabel')}
            className="mt-5 flex flex-wrap justify-center gap-2"
          >
            {STANDALONE_STARTERS.map((starter, index) => {
              const Icon = starter.icon
              return (
                <Button
                  key={starter.id}
                  type="button"
                  variant="outline"
                  size="sm"
                  data-starter={starter.id}
                  onClick={() => onPick(starters[index], starters)}
                  className="text-muted-foreground hover:text-foreground [&_svg]:size-3.5"
                >
                  <Icon aria-hidden="true" />
                  {t(`messages.standaloneEmpty.${starter.id}.label`)}
                </Button>
              )
            })}
          </div>
        )}
      </div>
    </div>
  )
}
