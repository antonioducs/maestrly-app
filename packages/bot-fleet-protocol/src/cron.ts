import { FLEET_ROUTINE_LIMITS } from './constants.js'

export interface ParsedCron {
  minutes: readonly number[]
  hours: readonly number[]
  daysOfMonth: readonly number[]
  months: readonly number[]
  /** 0 = Sunday .. 6 = Saturday. */
  daysOfWeek: readonly number[]
  domWildcard: boolean
  dowWildcard: boolean
  /** Fast lookup sets for date/time evaluation. */
  monthSet: ReadonlySet<number>
  domSet: ReadonlySet<number>
  dowSet: ReadonlySet<number>
}

const MONTH_NAMES: Readonly<Record<string, number>> = {
  JAN: 1,
  FEB: 2,
  MAR: 3,
  APR: 4,
  MAY: 5,
  JUN: 6,
  JUL: 7,
  AUG: 8,
  SEP: 9,
  OCT: 10,
  NOV: 11,
  DEC: 12,
}

const DOW_NAMES: Readonly<Record<string, number>> = {
  SUN: 0,
  MON: 1,
  TUE: 2,
  WED: 3,
  THU: 4,
  FRI: 5,
  SAT: 6,
}

const MAX_DAYS_PER_MONTH = [0, 31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const

function parseAtom(
  token: string,
  min: number,
  max: number,
  names: Readonly<Record<string, number>> | null,
  fieldLabel: string
): number {
  const upper = token.toUpperCase()
  if (names && upper in names) return names[upper]
  if (!/^\d+$/.test(token)) {
    throw new Error(`Invalid ${fieldLabel} value "${token}"`)
  }
  const value = Number(token)
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${fieldLabel} value "${token}" out of range (${min}-${max})`)
  }
  return value
}

function parseField(
  raw: string,
  min: number,
  max: number,
  fieldLabel: string,
  options: { names?: Readonly<Record<string, number>>; isDow?: boolean } = {}
): number[] {
  if (!raw) throw new Error(`Empty ${fieldLabel} field`)
  if (/[?LW#@]/.test(raw)) {
    throw new Error(`Unsupported cron token in ${fieldLabel} field "${raw}"`)
  }
  const names = options.names ?? null
  const isDow = options.isDow === true
  const wildcardMax = isDow ? 6 : max
  const values = new Set<number>()

  for (const part of raw.split(',')) {
    if (!part) throw new Error(`Empty list entry in ${fieldLabel} field`)
    const slashParts = part.split('/')
    if (slashParts.length > 2) {
      throw new Error(`Invalid step syntax "${part}" in ${fieldLabel} field`)
    }
    const [rangePart, stepPart] = slashParts
    let step = 1
    if (stepPart !== undefined) {
      if (!/^\d+$/.test(stepPart)) {
        throw new Error(`Invalid step "${stepPart}" in ${fieldLabel} field`)
      }
      step = Number(stepPart)
      if (!Number.isInteger(step) || step < 1) {
        throw new Error(`Step must be at least 1 in ${fieldLabel} field`)
      }
    }

    let start: number
    let end: number
    if (rangePart === '*') {
      start = min
      end = wildcardMax
    } else if (rangePart.includes('-')) {
      const bounds = rangePart.split('-')
      if (bounds.length !== 2 || !bounds[0] || !bounds[1]) {
        throw new Error(`Invalid range "${rangePart}" in ${fieldLabel} field`)
      }
      start = parseAtom(bounds[0], min, max, names, fieldLabel)
      end = parseAtom(bounds[1], min, max, names, fieldLabel)
      // Allow e.g. FRI-SUN (5-0 -> 5-7) in day-of-week ranges.
      if (isDow && end === 0 && bounds[1].toUpperCase() === 'SUN' && start > 0) {
        end = 7
      }
      if (start > end) {
        throw new Error(`Range start exceeds end "${rangePart}" in ${fieldLabel} field`)
      }
    } else {
      start = parseAtom(rangePart, min, max, names, fieldLabel)
      end = stepPart !== undefined ? (isDow && start === 7 ? 7 : wildcardMax) : start
      if (start > end) {
        throw new Error(`Step start "${rangePart}" exceeds range in ${fieldLabel} field`)
      }
    }

    for (let v = start; v <= end; v += step) {
      values.add(isDow && v === 7 ? 0 : v)
    }
  }

  if (values.size === 0) throw new Error(`No values matched in ${fieldLabel} field`)
  return [...values].sort((a, b) => a - b)
}

function hasMatchingCalendarDate(cron: ParsedCron): boolean {
  if (cron.domWildcard || !cron.dowWildcard) {
    // Either DOM is unrestricted, or Vixie OR allows matching by DOW in any month.
    return cron.months.length > 0 && cron.daysOfWeek.length > 0
  }
  // Only DOM is restricted: ensure at least one (month, dayOfMonth) exists on the Gregorian calendar.
  for (const month of cron.months) {
    const maxDay = MAX_DAYS_PER_MONTH[month]
    for (const day of cron.daysOfMonth) {
      if (day <= maxDay) return true
    }
  }
  return false
}

export function cronMatchesDate(cron: ParsedCron, year: number, month: number, day: number): boolean {
  if (!cron.monthSet.has(month)) return false
  const domMatch = cron.domSet.has(day)
  const dow = new Date(Date.UTC(year, month - 1, day)).getUTCDay()
  const dowMatch = cron.dowSet.has(dow)
  if (!cron.domWildcard && !cron.dowWildcard) {
    return domMatch || dowMatch
  }
  return domMatch && dowMatch
}

function hasAdjacentMatchingDays(cron: ParsedCron): boolean {
  // Scan 8 full years (2024-2031, spanning two leap years and diverse month-start weekdays).
  const startMs = Date.UTC(2024, 0, 1)
  const endMs = Date.UTC(2032, 0, 1)
  let prevMatched = false
  for (let ms = startMs; ms < endMs; ms += 86_400_000) {
    const d = new Date(ms)
    const matched = cronMatchesDate(cron, d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate())
    if (matched && prevMatched) return true
    prevMatched = matched
  }
  return false
}

export function parseCronExpression(expression: string): ParsedCron {
  const trimmed = expression.trim()
  if (!trimmed) throw new Error('Cron expression cannot be empty')
  if (trimmed.length > FLEET_ROUTINE_LIMITS.cronMaxLength) {
    throw new Error(`Cron expression exceeds ${FLEET_ROUTINE_LIMITS.cronMaxLength} characters`)
  }
  if (trimmed.startsWith('@')) {
    throw new Error('Cron macros such as @daily or @reboot are not supported; use 5 fields')
  }
  const fields = trimmed.split(/\s+/)
  if (fields.length !== 5) {
    throw new Error('Cron expression must have exactly 5 fields: minute hour day-of-month month day-of-week')
  }
  const [minRaw, hourRaw, domRaw, monthRaw, dowRaw] = fields
  const minutes = parseField(minRaw, 0, 59, 'minute')
  const hours = parseField(hourRaw, 0, 23, 'hour')
  const daysOfMonth = parseField(domRaw, 1, 31, 'day-of-month')
  const months = parseField(monthRaw, 1, 12, 'month', { names: MONTH_NAMES })
  const daysOfWeek = parseField(dowRaw, 0, 7, 'day-of-week', { names: DOW_NAMES, isDow: true })

  const parsed: ParsedCron = {
    minutes,
    hours,
    daysOfMonth,
    months,
    daysOfWeek,
    domWildcard: domRaw === '*',
    dowWildcard: dowRaw === '*',
    monthSet: new Set(months),
    domSet: new Set(daysOfMonth),
    dowSet: new Set(daysOfWeek),
  }

  if (!hasMatchingCalendarDate(parsed)) {
    throw new Error('Cron expression never matches any calendar date')
  }
  return parsed
}

export function validateCronExpression(
  expression: string,
  minGapMinutes: number = FLEET_ROUTINE_LIMITS.intervalMinMinutes
): string | null {
  let parsed: ParsedCron
  try {
    parsed = parseCronExpression(expression)
  } catch (error) {
    return error instanceof Error ? error.message : 'Invalid cron expression'
  }

  const dailyMinutes: number[] = []
  for (const hour of parsed.hours) {
    for (const minute of parsed.minutes) {
      dailyMinutes.push(hour * 60 + minute)
    }
  }
  if (dailyMinutes.length === 0) return 'Cron expression has no valid times'

  for (let i = 1; i < dailyMinutes.length; i++) {
    if (dailyMinutes[i] - dailyMinutes[i - 1] < minGapMinutes) {
      return `Cron runs must be at least ${minGapMinutes} minutes apart`
    }
  }

  const wrapGap = 1440 - dailyMinutes[dailyMinutes.length - 1] + dailyMinutes[0]
  if (wrapGap < minGapMinutes && hasAdjacentMatchingDays(parsed)) {
    return `Cron runs must be at least ${minGapMinutes} minutes apart`
  }

  return null
}
