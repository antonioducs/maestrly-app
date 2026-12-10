import type { FleetBot, FleetRoutine, FleetRoutineSchedule, FleetTranscriptItem } from '@maestrly/bot-fleet-protocol'
import { isConstrainedInterval, routineScheduleTimes } from '@maestrly/bot-fleet-protocol'
import {
  defaultScheduleForm,
  scheduleFormFrom,
  scheduleFromForm,
  validateScheduleForm,
  type MonthlyOrdinal,
  type ScheduleFormState,
  type ScheduleMode,
} from '../routines/schedule-form'

export function visibleTranscriptItems(items: FleetTranscriptItem[]): FleetTranscriptItem[] {
  return items.filter(
    (item) =>
      (item.kind !== 'user' || item.source !== 'continuation') &&
      (item.kind !== 'permission' || item.state === 'pending')
  )
}

/**
 * The owner's message that may be edited, from the whole transcript: the last message the bot received, when the
 * owner sent it and nothing waits in the queue. A routine, a peer or a continuation after it leaves none.
 */
export function editableMessageId(items: FleetTranscriptItem[]): string | null {
  let last: Extract<FleetTranscriptItem, { kind: 'user' }> | null = null
  for (const item of items) {
    if (item.kind !== 'user') continue
    if (item.queued) return null
    last = item
  }
  return last?.source === 'owner' && last.id.startsWith('input:') && !last.attachmentError ? last.id : null
}

/** The routine runs whose instructions are the same as the previous run of that routine shown before them. */
export function repeatedRoutineRunIds(items: readonly FleetTranscriptItem[]): Set<string> {
  const lastText = new Map<string, string>()
  const repeated = new Set<string>()
  for (const item of items) {
    if (item.kind !== 'user' || item.source !== 'routine' || !item.routine) continue
    if (lastText.get(item.routine.id) === item.text) repeated.add(item.id)
    lastText.set(item.routine.id, item.text)
  }
  return repeated
}

/** Activity kinds after which a bot's routines may have changed. */
export const ROUTINE_ACTIVITY_KINDS: readonly string[] = [
  'routine_created',
  'routine_updated',
  'routine_deleted',
  'routine_ran',
  'routine_skipped',
]

/** Like desktop chats, a bot conversation shows only its latest to-do list, where it was last written. */
export function latestTodoItemId(items: FleetTranscriptItem[]): string | null {
  for (let index = items.length - 1; index >= 0; index--) {
    const item = items[index]
    if (item.kind === 'tool' && item.name === 'todo_write' && item.todos) return item.id
  }
  return null
}

export function formatUptime(milliseconds: number): { days: number; hours: number; minutes: number; long: boolean } {
  const totalMinutes = Math.max(0, Math.floor(milliseconds / 60000))
  const days = Math.floor(totalMinutes / 1440)
  return {
    days,
    hours: days >= 2 ? Math.floor((totalMinutes % 1440) / 60) : Math.floor(totalMinutes / 60),
    minutes: totalMinutes % 60,
    long: days >= 2,
  }
}

export const ceilingValues = ['ask', 'auto', 'full'] as const
export type Ceiling = FleetBot['ceiling']

export function nextRadioIndex(index: number, key: string, length: number): number | null {
  if (key === 'ArrowRight' || key === 'ArrowDown') return (index + 1) % length
  if (key === 'ArrowLeft' || key === 'ArrowUp') return (index + length - 1) % length
  if (key === 'Home') return 0
  if (key === 'End') return length - 1
  return null
}

export type RoutineForm = {
  mode: ScheduleMode
  every: string
  everyUnit: 'minutes' | 'hours'
  title: string
  prompt: string
  time: string
  days: number[]
  timezone: string
  enabled: boolean
  times?: string[]
  intervalRestricted?: boolean
  intervalUseWindow?: boolean
  windowStart?: string
  windowEnd?: string
  onceDate?: string
  onceTime?: string
  everyDays?: string
  startDate?: string
  monthlyBy?: 'day' | 'weekday'
  daysOfMonth?: number[]
  monthlyOrdinal?: MonthlyOrdinal
  monthlyWeekday?: number
  months?: number[]
  cronExpression?: string
}

export type RoutineValidationError =
  | 'title'
  | 'prompt'
  | 'time'
  | 'timezone'
  | 'interval'
  | 'date'
  | 'oncePast'
  | 'window'
  | 'everyDays'
  | 'monthlyDays'
  | 'monthlyImpossible'
  | 'cron'

export function toScheduleFormState(form: RoutineForm): ScheduleFormState {
  const defaults = defaultScheduleForm(form.timezone || undefined)
  return {
    mode: form.mode,
    time: form.time,
    times: form.times && form.times.length > 0 ? form.times : [form.time],
    days: form.days,
    timezone: form.timezone,
    everyValue: form.every,
    everyUnit: form.everyUnit,
    intervalRestricted: form.intervalRestricted ?? false,
    intervalUseWindow: form.intervalUseWindow ?? false,
    windowStart: form.windowStart ?? defaults.windowStart,
    windowEnd: form.windowEnd ?? defaults.windowEnd,
    onceDate: form.onceDate ?? defaults.onceDate,
    onceTime: form.onceTime ?? form.time,
    everyDays: form.everyDays ?? defaults.everyDays,
    startDate: form.startDate ?? defaults.startDate,
    monthlyBy: form.monthlyBy ?? defaults.monthlyBy,
    daysOfMonth: form.daysOfMonth ?? defaults.daysOfMonth,
    monthlyOrdinal: form.monthlyOrdinal ?? defaults.monthlyOrdinal,
    monthlyWeekday: form.monthlyWeekday ?? defaults.monthlyWeekday,
    months: form.months ?? defaults.months,
    cronExpression: form.cronExpression ?? defaults.cronExpression,
  }
}

export function applyScheduleFormState(prev: RoutineForm, next: ScheduleFormState): RoutineForm {
  return {
    ...prev,
    mode: next.mode,
    every: next.everyValue,
    everyUnit: next.everyUnit,
    time: next.time,
    times: next.times,
    days: next.days,
    timezone: next.timezone,
    intervalRestricted: next.intervalRestricted,
    intervalUseWindow: next.intervalUseWindow,
    windowStart: next.windowStart,
    windowEnd: next.windowEnd,
    onceDate: next.onceDate,
    onceTime: next.onceTime,
    everyDays: next.everyDays,
    startDate: next.startDate,
    monthlyBy: next.monthlyBy,
    daysOfMonth: next.daysOfMonth,
    monthlyOrdinal: next.monthlyOrdinal,
    monthlyWeekday: next.monthlyWeekday,
    months: next.months,
    cronExpression: next.cronExpression,
  }
}

export function validateRoutine(form: RoutineForm): RoutineValidationError | null {
  if (!form.title.trim() || form.title.length > 80) return 'title'
  if (!form.prompt.trim() || form.prompt.length > 4000) return 'prompt'
  const checked = validateScheduleForm(toScheduleFormState(form))
  if (checked.ok) return null
  switch (checked.code) {
    case 'everyMin':
    case 'everyMax':
      return 'interval'
    case 'timeInvalid':
      return 'time'
    case 'tzInvalid':
      return 'timezone'
    case 'dateInvalid':
      return 'date'
    case 'oncePast':
      return 'oncePast'
    case 'windowInvalid':
      return 'window'
    case 'everyDaysRange':
      return 'everyDays'
    case 'monthlyDaysRequired':
      return 'monthlyDays'
    case 'monthlyImpossible':
      return 'monthlyImpossible'
    case 'cronInvalid':
      return 'cron'
  }
}

export function routineSchedule(form: RoutineForm): FleetRoutineSchedule {
  return scheduleFromForm(toScheduleFormState(form))
}

export function routineFormFrom(routine: FleetRoutine): RoutineForm {
  const state = scheduleFormFrom(routine.schedule)
  return {
    title: routine.title,
    prompt: routine.prompt,
    enabled: routine.enabled,
    mode: state.mode,
    every: state.everyValue,
    everyUnit: state.everyUnit,
    time: state.time,
    times: state.times,
    days: state.days,
    timezone: state.timezone,
    intervalRestricted: state.intervalRestricted,
    intervalUseWindow: state.intervalUseWindow,
    windowStart: state.windowStart,
    windowEnd: state.windowEnd,
    onceDate: state.onceDate,
    onceTime: state.onceTime,
    everyDays: state.everyDays,
    startDate: state.startDate,
    monthlyBy: state.monthlyBy,
    daysOfMonth: state.daysOfMonth,
    monthlyOrdinal: state.monthlyOrdinal,
    monthlyWeekday: state.monthlyWeekday,
    months: state.months,
    cronExpression: state.cronExpression,
  }
}

export interface RoutineSummaryLabels {
  months?: readonly string[]
  ordinals?: Readonly<Record<string, string>>
  lastDay?: string
}

const DEFAULT_ORDINALS: Readonly<Record<string, string>> = {
  '1': '1st',
  '2': '2nd',
  '3': '3rd',
  '4': '4th',
  '-1': 'Last',
}

export function routineScheduleSummary(
  schedule: FleetRoutineSchedule,
  dayLabels: string[],
  everyDay: string,
  extra: RoutineSummaryLabels = {}
): { key: string; values: Record<string, string | number> } {
  switch (schedule.kind) {
    case 'weekly': {
      const times = routineScheduleTimes(schedule).join(', ')
      return {
        key: 'routine.schedule.weekly',
        values: {
          time: times,
          days: schedule.days.length ? schedule.days.map((day) => dayLabels[day - 1]).join(', ') : everyDay,
          timezone: schedule.timezone,
        },
      }
    }
    case 'interval': {
      const hours = Math.floor(schedule.everyMinutes / 60)
      const minutes = schedule.everyMinutes % 60
      if (!isConstrainedInterval(schedule)) {
        if (hours && minutes) return { key: 'routine.schedule.hoursMinutes', values: { hours, minutes } }
        if (hours) return { key: 'routine.schedule.hours', values: { hours } }
        return { key: 'routine.schedule.minutes', values: { minutes } }
      }
      const every =
        hours && minutes ? `${hours} h ${minutes} min` : hours ? `${hours} h` : `${minutes} min`
      const parts: string[] = []
      if (schedule.days && schedule.days.length > 0 && schedule.days.length < 7) {
        parts.push(schedule.days.map((day) => dayLabels[day - 1]).join(', '))
      }
      if (schedule.window) parts.push(`${schedule.window.start}–${schedule.window.end}`)
      return {
        key: 'routine.schedule.intervalConstrained',
        values: {
          every,
          constraint: parts.join(', ') || everyDay,
          timezone: schedule.timezone ?? 'UTC',
        },
      }
    }
    case 'once':
      return {
        key: 'routine.schedule.once',
        values: {
          date: schedule.date,
          time: schedule.time,
          timezone: schedule.timezone,
        },
      }
    case 'every_days': {
      const times = routineScheduleTimes(schedule).join(', ')
      return schedule.everyDays === 1
        ? {
            key: 'routine.schedule.everyDaysOne',
            values: { times, timezone: schedule.timezone },
          }
        : {
            key: 'routine.schedule.everyDays',
            values: { count: schedule.everyDays, times, timezone: schedule.timezone },
          }
    }
    case 'monthly': {
      const times = routineScheduleTimes(schedule).join(', ')
      const lastDay = extra.lastDay ?? 'last day'
      let when: string
      if (schedule.weekday) {
        const ord = extra.ordinals?.[String(schedule.weekday.ordinal)] ?? DEFAULT_ORDINALS[String(schedule.weekday.ordinal)] ?? String(schedule.weekday.ordinal)
        const day = dayLabels[schedule.weekday.day - 1] ?? String(schedule.weekday.day)
        when = `${ord} ${day}`
      } else {
        const days = (schedule.daysOfMonth ?? []).map((d) => (d === -1 ? lastDay : String(d)))
        when = days.join(', ')
      }
      if (schedule.months && schedule.months.length > 0 && schedule.months.length < 12) {
        const months = schedule.months
          .map((m) => extra.months?.[m - 1] ?? String(m))
          .join(', ')
        return {
          key: 'routine.schedule.monthlyMonths',
          values: { when, months, times, timezone: schedule.timezone },
        }
      }
      return {
        key: 'routine.schedule.monthly',
        values: { when, times, timezone: schedule.timezone },
      }
    }
    case 'cron':
      return {
        key: 'routine.schedule.cron',
        values: { expression: schedule.expression, timezone: schedule.timezone },
      }
  }
}

export function formatTimer(milliseconds: number): string {
  const seconds = Math.max(0, Math.floor(milliseconds / 1000))
  return `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`
}
