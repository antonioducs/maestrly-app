import {
  FLEET_ROUTINE_LIMITS,
  isConstrainedInterval,
  isValidCalendarDate,
  isValidTimeZone,
  routineScheduleTimes,
  validateRoutineSchedule,
  type FleetRoutineSchedule,
} from '@maestrly/bot-fleet-protocol'

export type ScheduleMode = FleetRoutineSchedule['kind']
export type MonthlyOrdinal = 1 | 2 | 3 | 4 | -1

export interface ScheduleFormState {
  mode: ScheduleMode
  /** Primary HH:MM time (kept synced with `times[0]` for backward compatibility with single-time callers). */
  time: string
  /** All fixed HH:MM times for `weekly`, `every_days`, and `monthly`. */
  times: string[]
  /** ISO weekdays 1..7 for `weekly` and constrained `interval`. */
  days: number[]
  timezone: string
  everyValue: string
  everyUnit: 'minutes' | 'hours'
  intervalRestricted: boolean
  intervalUseWindow: boolean
  windowStart: string
  windowEnd: string
  onceDate: string
  onceTime: string
  everyDays: string
  startDate: string
  monthlyBy: 'day' | 'weekday'
  daysOfMonth: number[]
  monthlyOrdinal: MonthlyOrdinal
  monthlyWeekday: number
  months: number[]
  cronExpression: string
}

export type ScheduleFormErrorField =
  | 'time'
  | 'every'
  | 'timezone'
  | 'date'
  | 'window'
  | 'everyDays'
  | 'monthly'
  | 'cron'

export type ScheduleFormErrorCode =
  | 'timeInvalid'
  | 'everyMin'
  | 'everyMax'
  | 'tzInvalid'
  | 'dateInvalid'
  | 'oncePast'
  | 'windowInvalid'
  | 'everyDaysRange'
  | 'monthlyDaysRequired'
  | 'monthlyImpossible'
  | 'cronInvalid'

export type ScheduleValidationResult =
  | { ok: true; schedule: FleetRoutineSchedule }
  | { ok: false; field: ScheduleFormErrorField; code: ScheduleFormErrorCode; detail?: string }

const HHMM_RE = /^(?:[01]\d|2[0-3]):[0-5]\d$/
const MAX_MONTH_DAYS = [0, 31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const

export function systemTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
  } catch {
    return 'UTC'
  }
}

export function localDateIso(offsetDays = 0, nowMs = Date.now()): string {
  const d = new Date(nowMs + offsetDays * 86_400_000)
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

export function defaultScheduleForm(fallbackTz = systemTimeZone(), nowMs = Date.now()): ScheduleFormState {
  return {
    mode: 'weekly',
    time: '08:00',
    times: ['08:00'],
    days: [],
    timezone: fallbackTz,
    everyValue: '60',
    everyUnit: 'minutes',
    intervalRestricted: false,
    intervalUseWindow: false,
    windowStart: '09:00',
    windowEnd: '18:00',
    onceDate: localDateIso(1, nowMs),
    onceTime: '09:00',
    everyDays: '3',
    startDate: localDateIso(0, nowMs),
    monthlyBy: 'day',
    daysOfMonth: [1],
    monthlyOrdinal: 1,
    monthlyWeekday: 1,
    months: [],
    cronExpression: '0 9 * * 1-5',
  }
}

export function scheduleFormFrom(
  schedule: FleetRoutineSchedule,
  fallbackTz = systemTimeZone(),
  nowMs = Date.now()
): ScheduleFormState {
  const base = defaultScheduleForm(fallbackTz, nowMs)
  switch (schedule.kind) {
    case 'weekly': {
      const times = routineScheduleTimes(schedule)
      return {
        ...base,
        mode: 'weekly',
        time: times[0],
        times,
        days: [...schedule.days],
        timezone: schedule.timezone,
      }
    }
    case 'interval': {
      const everyMinutes = schedule.everyMinutes
      const inHours = everyMinutes >= 60 && everyMinutes % 60 === 0
      const restricted = isConstrainedInterval(schedule)
      return {
        ...base,
        mode: 'interval',
        everyValue: String(inHours ? everyMinutes / 60 : everyMinutes),
        everyUnit: inHours ? 'hours' : 'minutes',
        intervalRestricted: restricted,
        intervalUseWindow: Boolean(schedule.window),
        days: schedule.days ? [...schedule.days] : [],
        windowStart: schedule.window?.start ?? base.windowStart,
        windowEnd: schedule.window?.end ?? base.windowEnd,
        timezone: schedule.timezone ?? fallbackTz,
      }
    }
    case 'once':
      return {
        ...base,
        mode: 'once',
        onceDate: schedule.date,
        onceTime: schedule.time,
        time: schedule.time,
        times: [schedule.time],
        timezone: schedule.timezone,
      }
    case 'every_days': {
      const times = routineScheduleTimes(schedule)
      return {
        ...base,
        mode: 'every_days',
        everyDays: String(schedule.everyDays),
        startDate: schedule.startDate,
        time: times[0],
        times,
        timezone: schedule.timezone,
      }
    }
    case 'monthly': {
      const times = routineScheduleTimes(schedule)
      return {
        ...base,
        mode: 'monthly',
        monthlyBy: schedule.weekday ? 'weekday' : 'day',
        daysOfMonth: schedule.daysOfMonth ? [...schedule.daysOfMonth] : [1],
        monthlyOrdinal: schedule.weekday?.ordinal ?? 1,
        monthlyWeekday: schedule.weekday?.day ?? 1,
        months: schedule.months ? [...schedule.months] : [],
        time: times[0],
        times,
        timezone: schedule.timezone,
      }
    }
    case 'cron':
      return {
        ...base,
        mode: 'cron',
        cronExpression: schedule.expression,
        timezone: schedule.timezone,
      }
  }
}

function effectiveFixedTimes(form: Pick<ScheduleFormState, 'time' | 'times'>): string[] {
  const list = form.times.length > 0 ? form.times.map((v) => v.trim()) : [form.time.trim()]
  // If a caller mutated `form.time` directly (legacy form tests), honor it as the primary entry.
  const trimmedTime = form.time.trim()
  if (list.length === 1 && list[0] !== trimmedTime) return [trimmedTime]
  return list
}

function normalizedFixedTimes(list: readonly string[]): { time: string; times?: string[] } {
  const sorted = [...new Set(list.map((v) => v.trim()))].sort()
  const primary = sorted[0] ?? '08:00'
  return sorted.length > 1 ? { time: primary, times: sorted } : { time: primary }
}

export function scheduleFromForm(form: ScheduleFormState): FleetRoutineSchedule {
  const tz = form.timezone.trim()
  switch (form.mode) {
    case 'weekly': {
      const fixed = normalizedFixedTimes(effectiveFixedTimes(form))
      return {
        kind: 'weekly',
        ...fixed,
        days: [...new Set(form.days)].sort((a, b) => a - b),
        timezone: tz,
      }
    }
    case 'interval': {
      const everyMinutes = Math.round(Number(form.everyValue) * (form.everyUnit === 'hours' ? 60 : 1))
      const days = form.intervalRestricted && form.days.length > 0 ? [...new Set(form.days)].sort((a, b) => a - b) : undefined
      const window =
        form.intervalRestricted && form.intervalUseWindow
          ? { start: form.windowStart.trim(), end: form.windowEnd.trim() }
          : undefined
      if (days || window) {
        return {
          kind: 'interval',
          everyMinutes,
          ...(days ? { days } : {}),
          ...(window ? { window } : {}),
          timezone: tz,
        }
      }
      return { kind: 'interval', everyMinutes }
    }
    case 'once':
      return {
        kind: 'once',
        date: form.onceDate.trim(),
        time: form.onceTime.trim(),
        timezone: tz,
      }
    case 'every_days': {
      const fixed = normalizedFixedTimes(effectiveFixedTimes(form))
      return {
        kind: 'every_days',
        everyDays: Math.round(Number(form.everyDays)),
        startDate: form.startDate.trim(),
        ...fixed,
        timezone: tz,
      }
    }
    case 'monthly': {
      const fixed = normalizedFixedTimes(effectiveFixedTimes(form))
      const months = form.months.length > 0 ? [...new Set(form.months)].sort((a, b) => a - b) : undefined
      if (form.monthlyBy === 'weekday') {
        return {
          kind: 'monthly',
          weekday: { ordinal: form.monthlyOrdinal, day: form.monthlyWeekday },
          ...(months ? { months } : {}),
          ...fixed,
          timezone: tz,
        }
      }
      const daysOfMonth = [...new Set(form.daysOfMonth)].sort((a, b) => (a === -1 ? 1 : b === -1 ? -1 : a - b))
      return {
        kind: 'monthly',
        daysOfMonth,
        ...(months ? { months } : {}),
        ...fixed,
        timezone: tz,
      }
    }
    case 'cron':
      return {
        kind: 'cron',
        expression: form.cronExpression.trim(),
        timezone: tz,
      }
  }
}

export function validateScheduleForm(form: ScheduleFormState, nowMs = Date.now()): ScheduleValidationResult {
  const tz = form.timezone.trim()

  switch (form.mode) {
    case 'weekly': {
      const times = effectiveFixedTimes(form)
      if (
        times.length === 0 ||
        times.length > FLEET_ROUTINE_LIMITS.fixedTimesMax ||
        times.some((v) => !HHMM_RE.test(v))
      ) {
        return { ok: false, field: 'time', code: 'timeInvalid' }
      }
      if (!isValidTimeZone(tz)) return { ok: false, field: 'timezone', code: 'tzInvalid' }
      return { ok: true, schedule: scheduleFromForm(form) }
    }
    case 'interval': {
      const raw = Number(form.everyValue)
      const isWhole = /^\d+$/.test(form.everyValue.trim())
      const minutes = Number.isFinite(raw) ? Math.round(raw * (form.everyUnit === 'hours' ? 60 : 1)) : 0
      if (!isWhole || !Number.isFinite(raw) || minutes < FLEET_ROUTINE_LIMITS.intervalMinMinutes) {
        return { ok: false, field: 'every', code: 'everyMin' }
      }
      if (minutes > FLEET_ROUTINE_LIMITS.intervalMaxMinutes) {
        return { ok: false, field: 'every', code: 'everyMax' }
      }
      if (form.intervalRestricted) {
        if (form.intervalUseWindow) {
          const start = form.windowStart.trim()
          const end = form.windowEnd.trim()
          if (!HHMM_RE.test(start) || !HHMM_RE.test(end) || start === end) {
            return { ok: false, field: 'window', code: 'windowInvalid' }
          }
        }
        if ((form.days.length > 0 || form.intervalUseWindow) && !isValidTimeZone(tz)) {
          return { ok: false, field: 'timezone', code: 'tzInvalid' }
        }
      }
      return { ok: true, schedule: scheduleFromForm(form) }
    }
    case 'once': {
      if (!isValidCalendarDate(form.onceDate.trim())) {
        return { ok: false, field: 'date', code: 'dateInvalid' }
      }
      if (!HHMM_RE.test(form.onceTime.trim())) {
        return { ok: false, field: 'time', code: 'timeInvalid' }
      }
      if (!isValidTimeZone(tz)) return { ok: false, field: 'timezone', code: 'tzInvalid' }
      const schedule = scheduleFromForm(form)
      const err = validateRoutineSchedule(schedule, { now: new Date(nowMs) })
      if (err) return { ok: false, field: 'date', code: 'oncePast', detail: err }
      return { ok: true, schedule }
    }
    case 'every_days': {
      const daysVal = Number(form.everyDays)
      if (
        !/^\d+$/.test(form.everyDays.trim()) ||
        !Number.isInteger(daysVal) ||
        daysVal < FLEET_ROUTINE_LIMITS.everyDaysMin ||
        daysVal > FLEET_ROUTINE_LIMITS.everyDaysMax
      ) {
        return { ok: false, field: 'everyDays', code: 'everyDaysRange' }
      }
      if (!isValidCalendarDate(form.startDate.trim())) {
        return { ok: false, field: 'date', code: 'dateInvalid' }
      }
      const times = effectiveFixedTimes(form)
      if (
        times.length === 0 ||
        times.length > FLEET_ROUTINE_LIMITS.fixedTimesMax ||
        times.some((v) => !HHMM_RE.test(v))
      ) {
        return { ok: false, field: 'time', code: 'timeInvalid' }
      }
      if (!isValidTimeZone(tz)) return { ok: false, field: 'timezone', code: 'tzInvalid' }
      return { ok: true, schedule: scheduleFromForm(form) }
    }
    case 'monthly': {
      if (form.monthlyBy === 'day') {
        if (form.daysOfMonth.length === 0) {
          return { ok: false, field: 'monthly', code: 'monthlyDaysRequired' }
        }
        if (form.months.length > 0) {
          const possible = form.months.some((m) =>
            form.daysOfMonth.some((d) => d === -1 || d <= MAX_MONTH_DAYS[m])
          )
          if (!possible) return { ok: false, field: 'monthly', code: 'monthlyImpossible' }
        }
      }
      const times = effectiveFixedTimes(form)
      if (
        times.length === 0 ||
        times.length > FLEET_ROUTINE_LIMITS.fixedTimesMax ||
        times.some((v) => !HHMM_RE.test(v))
      ) {
        return { ok: false, field: 'time', code: 'timeInvalid' }
      }
      if (!isValidTimeZone(tz)) return { ok: false, field: 'timezone', code: 'tzInvalid' }
      return { ok: true, schedule: scheduleFromForm(form) }
    }
    case 'cron': {
      if (!isValidTimeZone(tz)) return { ok: false, field: 'timezone', code: 'tzInvalid' }
      const schedule = scheduleFromForm(form)
      const err = validateRoutineSchedule(schedule)
      if (err) return { ok: false, field: 'cron', code: 'cronInvalid', detail: err }
      return { ok: true, schedule }
    }
  }
}
