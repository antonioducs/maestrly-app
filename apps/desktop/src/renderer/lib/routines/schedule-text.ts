import { isConstrainedInterval, routineScheduleTimes, upcomingRuns } from '@maestrly/bot-fleet-protocol'
import type { LocalRoutine, RoutineSchedule } from '../../../shared/routines'

export type RoutineTranslator = (key: string, opts?: Record<string, unknown>) => string

export function daysSummary(days: readonly number[], t: RoutineTranslator): string {
  if (!days.length || days.length === 7) return t('schedule.everyDays')
  const sorted = [...days].sort((a, b) => a - b)
  if (sorted.join(',') === '1,2,3,4,5') return t('schedule.weekdays')
  if (sorted.join(',') === '6,7') return t('schedule.weekends')
  return sorted.map((d) => t(`schedule.daysShort.${d}`)).join(', ')
}

function formatCalendarDateShort(ymd: string, t: RoutineTranslator): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd)
  if (!match) return ymd
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const monthLabel = t(`schedule.monthsShort.${month - 1}`)
  const hasMonth = monthLabel && !monthLabel.includes('monthsShort')
  return hasMonth ? `${day} ${monthLabel} ${year}` : ymd
}

function formatMonthsList(months: readonly number[], t: RoutineTranslator): string {
  return [...months]
    .sort((a, b) => a - b)
    .map((m) => {
      const label = t(`schedule.monthsShort.${m - 1}`)
      return label && !label.includes('monthsShort') ? label : String(m)
    })
    .join(', ')
}

function formatMonthlyWhen(
  schedule: Extract<RoutineSchedule, { kind: 'monthly' }>,
  t: RoutineTranslator
): string {
  if (schedule.weekday) {
    const ordinal = t(`schedule.ordinals.${schedule.weekday.ordinal}`)
    const day = t(`schedule.daysShort.${schedule.weekday.day}`)
    return t('schedule.monthlyWeekday', { ordinal, day })
  }
  const days = schedule.daysOfMonth ?? []
  if (days.length === 1 && days[0] === -1) return t('schedule.monthlyLastDayOfMonth')
  const parts = days.map((d) => (d === -1 ? t('schedule.monthlyLastDay') : String(d)))
  return days.length === 1
    ? t('schedule.monthlyDayLabel', { day: parts[0] })
    : t('schedule.monthlyDaysLabel', { days: parts.join(', ') })
}

function formatIntervalBase(everyMinutes: number, t: RoutineTranslator): string {
  if (everyMinutes < 60) return t('schedule.everyMinutes', { count: everyMinutes })
  if (everyMinutes % 60 === 0) return t('schedule.everyHours', { count: everyMinutes / 60 })
  return t('schedule.everyHoursMinutes', {
    hours: Math.floor(everyMinutes / 60),
    minutes: everyMinutes % 60,
  })
}

export function scheduleTimeZone(schedule: RoutineSchedule): string | null {
  if (schedule.kind === 'interval') return schedule.timezone ?? null
  return schedule.timezone
}

export function scheduleKindLabel(schedule: RoutineSchedule, t: RoutineTranslator): string {
  switch (schedule.kind) {
    case 'weekly':
      return t('proposal.kindWeekly')
    case 'interval':
      return t('proposal.kindInterval')
    case 'once':
      return t('proposal.kindOnce')
    case 'every_days':
      return t('proposal.kindEveryDays')
    case 'monthly':
      return t('proposal.kindMonthly')
    case 'cron':
      return t('proposal.kindCron')
  }
}

export function scheduleSummary(schedule: RoutineSchedule, t: RoutineTranslator): string {
  switch (schedule.kind) {
    case 'weekly': {
      const times = routineScheduleTimes(schedule)
      return t('schedule.weeklySummary', {
        time: times.join(', '),
        days: daysSummary(schedule.days, t),
      })
    }
    case 'interval': {
      const base = formatIntervalBase(schedule.everyMinutes, t)
      if (!isConstrainedInterval(schedule)) return base
      const parts: string[] = []
      if (schedule.days && schedule.days.length > 0 && schedule.days.length < 7) {
        parts.push(daysSummary(schedule.days, t))
      }
      if (schedule.window) {
        parts.push(`${schedule.window.start}–${schedule.window.end}`)
      }
      if (parts.length === 0) return base
      return t('schedule.intervalConstrainedSummary', { base, constraint: parts.join(', ') })
    }
    case 'once':
      return t('schedule.onceSummary', {
        date: formatCalendarDateShort(schedule.date, t),
        time: schedule.time,
      })
    case 'every_days': {
      const times = routineScheduleTimes(schedule).join(', ')
      return schedule.everyDays === 1
        ? t('schedule.everyDaysOneSummary', { times })
        : t('schedule.everyDaysSummary', { count: schedule.everyDays, times })
    }
    case 'monthly': {
      const when = formatMonthlyWhen(schedule, t)
      const times = routineScheduleTimes(schedule).join(', ')
      if (schedule.months && schedule.months.length > 0 && schedule.months.length < 12) {
        return t('schedule.monthlySummaryMonths', {
          when,
          months: formatMonthsList(schedule.months, t),
          times,
        })
      }
      return t('schedule.monthlySummary', { when, times })
    }
    case 'cron':
      return t('schedule.cronSummary', { expression: schedule.expression })
  }
}

export function scheduleBigTime(schedule: RoutineSchedule): string {
  switch (schedule.kind) {
    case 'weekly':
    case 'every_days':
    case 'monthly':
      return routineScheduleTimes(schedule)[0]
    case 'once':
      return schedule.time
    case 'interval': {
      const mins = schedule.everyMinutes
      return mins % 60 === 0 ? `${mins / 60} h` : `${mins} min`
    }
    case 'cron':
      return 'cron'
  }
}

export function scheduleUnitLabel(schedule: RoutineSchedule, t: RoutineTranslator): string {
  switch (schedule.kind) {
    case 'weekly': {
      const times = routineScheduleTimes(schedule)
      const days = daysSummary(schedule.days, t)
      return times.length > 1 ? `${t('schedule.timesPerDay', { count: times.length })} · ${days}` : days
    }
    case 'interval': {
      if (!isConstrainedInterval(schedule)) return t('schedule.intervalUnit')
      const parts: string[] = []
      if (schedule.days && schedule.days.length > 0 && schedule.days.length < 7) {
        parts.push(daysSummary(schedule.days, t))
      }
      if (schedule.window) parts.push(`${schedule.window.start}–${schedule.window.end}`)
      return parts.join(' · ') || t('schedule.intervalUnit')
    }
    case 'once':
      return formatCalendarDateShort(schedule.date, t)
    case 'every_days': {
      const times = routineScheduleTimes(schedule)
      const unit =
        schedule.everyDays === 1
          ? t('schedule.everyDaysOneUnit')
          : t('schedule.everyDaysUnit', { count: schedule.everyDays })
      return times.length > 1 ? `${t('schedule.timesCount', { count: times.length })} · ${unit}` : unit
    }
    case 'monthly': {
      const times = routineScheduleTimes(schedule)
      const when = formatMonthlyWhen(schedule, t)
      return times.length > 1 ? `${t('schedule.timesCount', { count: times.length })} · ${when}` : when
    }
    case 'cron':
      return schedule.expression
  }
}

/** True when a one-time routine finished or expired and disabled itself (distinguished from manual pause by pausedAt === null). */
export function isRoutineCompleted(routine: Pick<LocalRoutine, 'enabled' | 'pausedAt' | 'schedule'>): boolean {
  return !routine.enabled && routine.schedule.kind === 'once' && routine.pausedAt === null
}

export function upcomingRunDates(
  schedule: RoutineSchedule,
  count: number,
  afterMs = Date.now(),
  firstNextMs?: number | null
): Date[] {
  if (count <= 0) return []
  try {
    const after = new Date(afterMs)
    const first = firstNextMs && firstNextMs > afterMs ? new Date(firstNextMs) : undefined
    return upcomingRuns(schedule, after, count, first)
  } catch {
    return []
  }
}
