import { cronMatchesDate, parseCronExpression, validateCronExpression } from './cron.js'
import {
  isValidCalendarDate,
  type FleetBackupSchedule,
  type FleetCronSchedule,
  type FleetEveryDaysSchedule,
  type FleetIntervalSchedule,
  type FleetMonthlySchedule,
  type FleetOnceSchedule,
  type FleetRoutineSchedule,
  type FleetWeeklySchedule,
} from './domain.js'
import { isValidTimeZone } from './helpers.js'

type Parts = { year: number; month: number; day: number; hour: number; minute: number }

const DAY_MS = 86_400_000

function parts(formatter: Intl.DateTimeFormat, value: number): Parts {
  const entries = Object.fromEntries(
    formatter
      .formatToParts(value)
      .filter((part) => part.type !== 'literal')
      .map((part) => [part.type, Number(part.value)])
  )
  return entries as Parts
}

function formatter(timezone: string) {
  return new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  })
}

function parseTime(hhmm: string): [number, number] {
  const [hour, minute] = hhmm.split(':').map(Number)
  return [hour, minute]
}

function parseTimeMinutes(hhmm: string): number {
  const [hour, minute] = parseTime(hhmm)
  return hour * 60 + minute
}

function parseCalendarDate(ymd: string): [number, number, number] {
  const [year, month, day] = ymd.split('-').map(Number)
  return [year, month, day]
}

/**
 * Resolves a local wall-clock date/time in `fmt`'s IANA time zone to a UTC timestamp (ms):
 * - Normal time: exact instant.
 * - Fall-back overlap: first occurrence.
 * - Spring-forward gap: first valid minute after the gap.
 */
function resolveLocalDateTime(
  fmt: Intl.DateTimeFormat,
  year: number,
  month: number,
  dayOfMonth: number,
  hour: number,
  minute: number
): number | null {
  const noon = Date.UTC(year, month - 1, dayOfMonth, 12)
  const noonParts = parts(fmt, noon)
  const offset = Date.UTC(noonParts.year, noonParts.month - 1, noonParts.day, noonParts.hour, noonParts.minute) - noon
  const guess = Date.UTC(year, month - 1, dayOfMonth, hour, minute) - offset
  let first: number | null = null
  let firstAfterGap: number | null = null
  const targetMinute = hour * 60 + minute
  for (let time = guess - 3 * 3_600_000; time <= guess + 3 * 3_600_000; time += 60_000) {
    const local = parts(fmt, time)
    if (local.year !== year || local.month !== month || local.day !== dayOfMonth) continue
    const localMinute = local.hour * 60 + local.minute
    if (localMinute === targetMinute) {
      first = time
      break
    }
    if (localMinute > targetMinute && firstAfterGap === null) firstAfterGap = time
  }
  return first ?? firstAfterGap
}

/** Returns sorted unique HH:MM times for any fixed-time schedule (`weekly`, `every_days`, `monthly`). */
export function routineScheduleTimes(schedule: { time: string; times?: readonly string[] }): string[] {
  if (!schedule.times || schedule.times.length === 0) return [schedule.time]
  return [...new Set(schedule.times)].sort()
}

/** Whether an interval schedule restricts weekdays and/or a local time window. */
export function isConstrainedInterval(schedule: FleetIntervalSchedule): boolean {
  return Boolean((schedule.days && schedule.days.length > 0) || schedule.window)
}

/** Whether a routine schedule uses any v2 feature beyond legacy single-time `weekly` and plain 24/7 `interval`. */
export function isScheduleV2(schedule: FleetRoutineSchedule): boolean {
  switch (schedule.kind) {
    case 'weekly':
      return Boolean(schedule.times && schedule.times.length > 1)
    case 'interval':
      return isConstrainedInterval(schedule)
    case 'once':
    case 'every_days':
    case 'monthly':
    case 'cron':
      return true
  }
}

/** Validates semantic constraints not expressible purely in regex (IANA timezone, calendar dates, cron gap, future once). */
export function validateRoutineSchedule(
  schedule: FleetRoutineSchedule,
  options: { now?: Date } = {}
): string | null {
  switch (schedule.kind) {
    case 'weekly':
      if (!isValidTimeZone(schedule.timezone)) return 'Invalid time zone'
      return null
    case 'interval':
      if (isConstrainedInterval(schedule)) {
        if (!schedule.timezone || !isValidTimeZone(schedule.timezone)) return 'Invalid time zone'
        if (schedule.window && schedule.window.start === schedule.window.end) {
          return 'Window start and end must differ'
        }
      } else if (schedule.timezone && !isValidTimeZone(schedule.timezone)) {
        return 'Invalid time zone'
      }
      return null
    case 'once':
      if (!isValidCalendarDate(schedule.date)) return 'Invalid calendar date'
      if (!isValidTimeZone(schedule.timezone)) return 'Invalid time zone'
      if (options.now && nextOnceRun(schedule, options.now) === null) {
        return 'One-time routine must be scheduled in the future'
      }
      return null
    case 'every_days':
      if (!isValidCalendarDate(schedule.startDate)) return 'Invalid calendar date'
      if (!isValidTimeZone(schedule.timezone)) return 'Invalid time zone'
      return null
    case 'monthly':
      if (!isValidTimeZone(schedule.timezone)) return 'Invalid time zone'
      return null
    case 'cron': {
      if (!isValidTimeZone(schedule.timezone)) return 'Invalid time zone'
      return validateCronExpression(schedule.expression)
    }
  }
}

export function nextWeeklyRun(schedule: FleetWeeklySchedule, after: Date): string {
  if (!isValidTimeZone(schedule.timezone)) throw new Error('Invalid time zone')
  const fmt = formatter(schedule.timezone)
  const afterMs = after.getTime()
  const start = parts(fmt, afterMs)
  const baseDate = Date.UTC(start.year, start.month - 1, start.day)
  const times = routineScheduleTimes(schedule).map(parseTime)

  for (let day = 0; day < 8; day++) {
    const localDate = new Date(baseDate + day * DAY_MS)
    const year = localDate.getUTCFullYear()
    const month = localDate.getUTCMonth() + 1
    const dayOfMonth = localDate.getUTCDate()
    const isoDay = ((localDate.getUTCDay() + 6) % 7) + 1
    if (schedule.days.length && !schedule.days.includes(isoDay)) continue

    let earliest: number | null = null
    for (const [hour, minute] of times) {
      const candidate = resolveLocalDateTime(fmt, year, month, dayOfMonth, hour, minute)
      if (candidate !== null && candidate > afterMs && (earliest === null || candidate < earliest)) {
        earliest = candidate
      }
    }
    if (earliest !== null) return new Date(earliest).toISOString()
  }
  throw new Error('Could not calculate next routine run')
}

function nextConstrainedIntervalRun(schedule: FleetIntervalSchedule, after: Date): string {
  const timezone = schedule.timezone
  if (!timezone || !isValidTimeZone(timezone)) throw new Error('Invalid time zone')
  const fmt = formatter(timezone)
  const afterMs = after.getTime()
  const start = parts(fmt, afterMs)
  const baseDate = Date.UTC(start.year, start.month - 1, start.day)
  const step = schedule.everyMinutes
  const windowStart = schedule.window ? parseTimeMinutes(schedule.window.start) : 0
  const windowEnd = schedule.window ? parseTimeMinutes(schedule.window.end) : 1439
  const days = schedule.days ?? []

  if (windowStart < windowEnd) {
    for (let dayOffset = 0; dayOffset < 8; dayOffset++) {
      const localDate = new Date(baseDate + dayOffset * DAY_MS)
      const year = localDate.getUTCFullYear()
      const month = localDate.getUTCMonth() + 1
      const dayOfMonth = localDate.getUTCDate()
      const isoDay = ((localDate.getUTCDay() + 6) % 7) + 1
      if (days.length && !days.includes(isoDay)) continue

      let earliest: number | null = null
      for (let totalMin = windowStart; totalMin <= windowEnd; totalMin += step) {
        const candidate = resolveLocalDateTime(
          fmt,
          year,
          month,
          dayOfMonth,
          Math.floor(totalMin / 60),
          totalMin % 60
        )
        if (candidate !== null && candidate > afterMs && (earliest === null || candidate < earliest)) {
          earliest = candidate
        }
      }
      if (earliest !== null) return new Date(earliest).toISOString()
    }
    throw new Error('Could not calculate next routine run')
  }

  // Overnight window (start > end): each matching day D opens [D start .. D+1 end].
  // Begin at dayOffset = -1 so an active overnight window from yesterday is considered.
  const span = 1440 - windowStart + windowEnd
  let best: number | null = null
  for (let dayOffset = -1; dayOffset < 8; dayOffset++) {
    const anchorDate = new Date(baseDate + dayOffset * DAY_MS)
    const isoDay = ((anchorDate.getUTCDay() + 6) % 7) + 1
    if (days.length && !days.includes(isoDay)) continue

    for (let offset = 0; offset <= span; offset += step) {
      const total = windowStart + offset
      const slotDate = total < 1440 ? anchorDate : new Date(anchorDate.getTime() + DAY_MS)
      const minuteOfDay = total % 1440
      const candidate = resolveLocalDateTime(
        fmt,
        slotDate.getUTCFullYear(),
        slotDate.getUTCMonth() + 1,
        slotDate.getUTCDate(),
        Math.floor(minuteOfDay / 60),
        minuteOfDay % 60
      )
      if (candidate !== null && candidate > afterMs) {
        if (best === null || candidate < best) best = candidate
        break
      }
    }
    // Once we checked dayOffset -1 and at least one non-negative day with a candidate, no later window can beat it.
    if (dayOffset >= 0 && best !== null) return new Date(best).toISOString()
  }
  if (best !== null) return new Date(best).toISOString()
  throw new Error('Could not calculate next routine run')
}

function nextOnceRun(schedule: FleetOnceSchedule, after: Date): string | null {
  if (!isValidCalendarDate(schedule.date)) throw new Error('Invalid calendar date')
  if (!isValidTimeZone(schedule.timezone)) throw new Error('Invalid time zone')
  const fmt = formatter(schedule.timezone)
  const [year, month, day] = parseCalendarDate(schedule.date)
  const [hour, minute] = parseTime(schedule.time)
  const candidate = resolveLocalDateTime(fmt, year, month, day, hour, minute)
  if (candidate === null || candidate <= after.getTime()) return null
  return new Date(candidate).toISOString()
}

function nextEveryDaysRun(schedule: FleetEveryDaysSchedule, after: Date): string {
  if (!isValidCalendarDate(schedule.startDate)) throw new Error('Invalid calendar date')
  if (!isValidTimeZone(schedule.timezone)) throw new Error('Invalid time zone')
  const fmt = formatter(schedule.timezone)
  const afterMs = after.getTime()
  const start = parts(fmt, afterMs)
  const afterDayNum = Math.floor(Date.UTC(start.year, start.month - 1, start.day) / DAY_MS)
  const [sy, sm, sd] = parseCalendarDate(schedule.startDate)
  const startDayNum = Math.floor(Date.UTC(sy, sm - 1, sd) / DAY_MS)

  let candidateDayNum: number
  if (afterDayNum <= startDayNum) {
    candidateDayNum = startDayNum
  } else {
    const rem = (afterDayNum - startDayNum) % schedule.everyDays
    candidateDayNum = rem === 0 ? afterDayNum : afterDayNum + (schedule.everyDays - rem)
  }

  const times = routineScheduleTimes(schedule).map(parseTime)
  for (let attempt = 0; attempt < 2; attempt++) {
    const localDate = new Date((candidateDayNum + attempt * schedule.everyDays) * DAY_MS)
    const year = localDate.getUTCFullYear()
    const month = localDate.getUTCMonth() + 1
    const dayOfMonth = localDate.getUTCDate()

    let earliest: number | null = null
    for (const [hour, minute] of times) {
      const candidate = resolveLocalDateTime(fmt, year, month, dayOfMonth, hour, minute)
      if (candidate !== null && candidate > afterMs && (earliest === null || candidate < earliest)) {
        earliest = candidate
      }
    }
    if (earliest !== null) return new Date(earliest).toISOString()
  }
  throw new Error('Could not calculate next routine run')
}

function monthlyMatchingDays(schedule: FleetMonthlySchedule, year: number, month: number): number[] {
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate()
  if (schedule.daysOfMonth) {
    const matched = new Set<number>()
    for (const day of schedule.daysOfMonth) {
      const resolved = day === -1 ? daysInMonth : day
      if (resolved >= 1 && resolved <= daysInMonth) matched.add(resolved)
    }
    return [...matched].sort((a, b) => a - b)
  }
  if (schedule.weekday) {
    const { ordinal, day: targetIso } = schedule.weekday
    if (ordinal > 0) {
      const firstIso = ((new Date(Date.UTC(year, month - 1, 1)).getUTCDay() + 6) % 7) + 1
      const dayOfMonth = 1 + ((targetIso - firstIso + 7) % 7) + (ordinal - 1) * 7
      return dayOfMonth <= daysInMonth ? [dayOfMonth] : []
    }
    const lastIso = ((new Date(Date.UTC(year, month - 1, daysInMonth)).getUTCDay() + 6) % 7) + 1
    const dayOfMonth = daysInMonth - ((lastIso - targetIso + 7) % 7)
    return dayOfMonth >= 1 ? [dayOfMonth] : []
  }
  return []
}

function nextMonthlyRun(schedule: FleetMonthlySchedule, after: Date): string {
  if (!isValidTimeZone(schedule.timezone)) throw new Error('Invalid time zone')
  const fmt = formatter(schedule.timezone)
  const afterMs = after.getTime()
  const start = parts(fmt, afterMs)
  const times = routineScheduleTimes(schedule).map(parseTime)
  const allowedMonths = schedule.months && schedule.months.length > 0 ? new Set(schedule.months) : null

  // Scan up to 97 months (8+ years) to span century leap-year boundaries such as 2096 -> 2104.
  for (let offset = 0; offset <= 97; offset++) {
    const totalMonths = start.year * 12 + (start.month - 1) + offset
    const year = Math.floor(totalMonths / 12)
    const month = (totalMonths % 12) + 1
    if (allowedMonths && !allowedMonths.has(month)) continue

    const days = monthlyMatchingDays(schedule, year, month)
    for (const dayOfMonth of days) {
      if (offset === 0 && dayOfMonth < start.day) continue
      let earliest: number | null = null
      for (const [hour, minute] of times) {
        const candidate = resolveLocalDateTime(fmt, year, month, dayOfMonth, hour, minute)
        if (candidate !== null && candidate > afterMs && (earliest === null || candidate < earliest)) {
          earliest = candidate
        }
      }
      if (earliest !== null) return new Date(earliest).toISOString()
    }
  }
  throw new Error('Could not calculate next routine run')
}

function nextCronRun(schedule: FleetCronSchedule, after: Date): string {
  if (!isValidTimeZone(schedule.timezone)) throw new Error('Invalid time zone')
  const cronError = validateCronExpression(schedule.expression)
  if (cronError) throw new Error(cronError)
  const parsed = parseCronExpression(schedule.expression)
  const fmt = formatter(schedule.timezone)
  const afterMs = after.getTime()
  const start = parts(fmt, afterMs)
  const baseDate = Date.UTC(start.year, start.month - 1, start.day)

  // Up to 8 years + 2 days covers leap-day-only schedules even across non-leap century years.
  const maxDays = 8 * 366 + 2
  for (let dayOffset = 0; dayOffset <= maxDays; dayOffset++) {
    const localDate = new Date(baseDate + dayOffset * DAY_MS)
    const year = localDate.getUTCFullYear()
    const month = localDate.getUTCMonth() + 1
    const dayOfMonth = localDate.getUTCDate()
    if (!cronMatchesDate(parsed, year, month, dayOfMonth)) continue

    let earliest: number | null = null
    for (const hour of parsed.hours) {
      for (const minute of parsed.minutes) {
        const candidate = resolveLocalDateTime(fmt, year, month, dayOfMonth, hour, minute)
        if (candidate !== null && candidate > afterMs && (earliest === null || candidate < earliest)) {
          earliest = candidate
        }
      }
    }
    if (earliest !== null) return new Date(earliest).toISOString()
  }
  throw new Error('Could not calculate next routine run')
}

export function nextRun(schedule: FleetBackupSchedule, after: Date): string
export function nextRun(schedule: FleetRoutineSchedule, after: Date): string | null
export function nextRun(schedule: FleetRoutineSchedule | FleetBackupSchedule, after: Date): string | null {
  switch (schedule.kind) {
    case 'weekly':
      return nextWeeklyRun(schedule, after)
    case 'interval':
      return isConstrainedInterval(schedule)
        ? nextConstrainedIntervalRun(schedule, after)
        : new Date(after.getTime() + schedule.everyMinutes * 60_000).toISOString()
    case 'once':
      return nextOnceRun(schedule, after)
    case 'every_days':
      return nextEveryDaysRun(schedule, after)
    case 'monthly':
      return nextMonthlyRun(schedule, after)
    case 'cron':
      return nextCronRun(schedule, after)
  }
}

/** The next `count` run times after `after`; `first` overrides the first one (an interval routine's stored next run). */
export function upcomingRuns(schedule: FleetRoutineSchedule, after: Date, count: number, first?: Date): Date[] {
  if (count <= 0) return []
  const runs: Date[] = []
  let cursor = after
  if (first && first.getTime() > after.getTime()) {
    const clamped = new Date(first.getTime())
    runs.push(clamped)
    cursor = clamped
  }
  while (runs.length < count) {
    const nextIso = nextRun(schedule, cursor)
    if (!nextIso) break
    const next = new Date(nextIso)
    runs.push(next)
    cursor = next
  }
  return runs
}
