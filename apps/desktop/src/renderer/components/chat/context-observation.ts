import type { TFunction } from 'i18next'
import { contextOccupancy } from '../../../shared/chat'
import type {
  ChatCompactionProgress,
  ChatContextSnapshot,
  ChatHistoryStats,
  ChatModelMeta,
  ChatModelRef,
} from '../../../shared/chat'

export const formatContextTokens = (n: number): string =>
  n >= 1e6 ? `${(n / 1e6).toFixed(n >= 1e7 ? 0 : 1)}M` : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n)

export { sameContextModel, isMainMessage, selectContextObservation } from '../../../shared/context-observation'
import { sameContextModel } from '../../../shared/context-observation'

/** Billing remains independent of whichever context observation is displayed. */
export function contextMeterReading(
  history: ChatHistoryStats | null,
  meta: ChatModelMeta | null,
  snapshot: ChatContextSnapshot | undefined,
  model: ChatModelRef | null
) {
  const observation = snapshot && sameContextModel(snapshot.model, model) ? snapshot : undefined
  const projection = history?.contextProjection
  const legacyUsage = sameContextModel(history?.lastModel, model) ? history?.lastUsage : null
  const used = observation?.usedTokens ?? projection?.usedTokens ?? (legacyUsage ? contextOccupancy(legacyUsage) : 0)
  // A sample with no runtime ceiling must not inherit an older request's denominator.
  const reported = observation
    ? (observation.modelContextWindow ?? meta?.contextWindow)
    : (projection?.modelContextWindow ?? meta?.contextWindow)
  // Runtimes report their real ceiling; with a manual limit, compaction happens at the limit instead.
  const window = reported != null && meta?.contextLimit ? Math.min(reported, meta.contextLimit) : reported
  return {
    used,
    window,
    quality: observation?.quality ?? projection?.quality ?? 'measured',
    /** No measurement to show: `used` is then only the transcript floor, not the context size. */
    unknown: !observation && projection?.occupancyUnknown === true,
    observation,
    projection,
  }
}

export function contextMeterText(context: ReturnType<typeof contextMeterReading>, t: TFunction<'chat'>) {
  const { window, used, quality, observation, projection } = context
  const tokens = formatContextTokens(used)
  const win = window ? formatContextTokens(window) : ''
  if (context.unknown) {
    return {
      label: t('meter.unknownContext'),
      description:
        t('meter.unknownContextTip') +
        (win ? t('meter.unknownContextWindowSuffix', { win }) : '') +
        t('meter.transcriptFloor', { used: tokens }),
      pct: null,
    }
  }
  // An oversized estimate describes history before it is reduced, not the occupancy of one request.
  if (quality === 'estimated' && window && used > window) {
    return {
      label: t('meter.oversizedHistory', { used: tokens, win }),
      description: t('meter.oversizedHistoryTip', { used: tokens, win }),
      pct: null,
    }
  }
  const pct = window ? used / window : null
  const percent = pct == null ? '' : (pct * 100).toFixed(1)
  const estimated = quality === 'estimated'
  const key = observation
    ? estimated
      ? 'meter.lastEstimatedContext'
      : 'meter.lastMeasuredContext'
    : estimated
      ? 'meter.nextRequestEstimate'
      : 'meter.contextTip'
  const label = (estimated ? '~' : '') + tokens + (win ? `/${win} ${percent}%` : ` ${t('meter.tokenUnit')}`)
  let description = t(key, { used: tokens }) + (win ? t('meter.contextWindowSuffix', { win, pct: percent }) : '')
  if (observation && projection) {
    description +=
      '\n' +
      (projection.occupancyUnknown
        ? t('meter.nextRequestUnknown')
        : t('meter.nextRequestEstimate', { used: formatContextTokens(projection.usedTokens) }))
  }
  return { label, description, pct }
}

export function compactionStatusText(progress: ChatCompactionProgress | undefined, t: TFunction<'chat'>) {
  if (!progress) return { label: '', reduction: null }
  const active = progress.status === 'running' || progress.status === 'retrying'
  let label: string
  if (active) {
    label =
      progress.phase === 'consolidate'
        ? t('compactionStatus.consolidating')
        : progress.phase === 'chunk' && progress.total != null && progress.total > 0
          ? t('compactionStatus.step', {
              step: Math.min((progress.completed ?? 0) + 1, progress.total),
              total: progress.total,
            })
          : t('compactionStatus.running')
    if (progress.status === 'retrying') {
      label +=
        ' · ' +
        (progress.attempt != null
          ? t('compactionStatus.retryAttempt', { attempt: progress.attempt })
          : t('compactionStatus.retrying'))
    }
  } else {
    label = t(`compactionStatus.${progress.status}`)
    if (progress.status === 'failed' && progress.error?.trim()) label += `: ${progress.error.trim()}`
  }
  const reduction =
    progress.status === 'completed' && progress.beforeTokens != null && progress.afterTokens != null
      ? t('compactionStatus.reduction', {
          before: formatContextTokens(progress.beforeTokens),
          after: `${progress.afterQuality === 'measured' ? '' : '~'}${formatContextTokens(progress.afterTokens)}`,
        })
      : null
  return { label, reduction }
}
