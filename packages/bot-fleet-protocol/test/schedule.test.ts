import { describe, expect, it } from 'vitest'
import {
  FLEET_ROUTINE_SCHEDULES_V2_FEATURE,
  fleetBackupScheduleSchema,
  fleetRoutineScheduleSchema,
  isConstrainedInterval,
  isScheduleV2,
  isValidCalendarDate,
  nextRun,
  nextWeeklyRun,
  routineScheduleTimes,
  upcomingRuns,
  validateRoutineSchedule,
} from '../src/index.js'

describe('routine schedule math', () => {
  it('computes weekly runs across days and wraps around the week', () => {
    const monWedFri = { kind: 'weekly' as const, time: '08:30', days: [1, 3, 5], timezone: 'UTC' }
    // Monday 2026-11-16 before 08:30 -> same day
    expect(nextWeeklyRun(monWedFri, new Date('2026-11-16T08:00:00.000Z'))).toBe('2026-11-16T08:30:00.000Z')
    // Monday 2026-11-16 at 08:30 -> Wednesday 2026-11-18
    expect(nextWeeklyRun(monWedFri, new Date('2026-11-16T08:30:00.000Z'))).toBe('2026-11-18T08:30:00.000Z')
    // Friday 2026-11-20 after 08:30 -> Monday 2026-11-23
    expect(nextWeeklyRun(monWedFri, new Date('2026-11-20T09:00:00.000Z'))).toBe('2026-11-23T08:30:00.000Z')

    const daily = { kind: 'weekly' as const, time: '22:15', days: [], timezone: 'UTC' }
    expect(nextWeeklyRun(daily, new Date('2026-11-18T22:14:00.000Z'))).toBe('2026-11-18T22:15:00.000Z')
    expect(nextWeeklyRun(daily, new Date('2026-11-18T22:15:00.000Z'))).toBe('2026-11-19T22:15:00.000Z')
  })

  it('handles Europe/Lisbon DST transitions', () => {
    // Spring forward: 2026-03-29 01:00 WET -> 02:00 WEST. 01:30 does not exist -> first minute after gap is 02:00 WEST (01:00 UTC).
    expect(
      nextWeeklyRun(
        { kind: 'weekly', time: '01:30', days: [], timezone: 'Europe/Lisbon' },
        new Date('2026-03-29T00:30:00.000Z')
      )
    ).toBe('2026-03-29T01:00:00.000Z')

    // Normal summer day in WEST (UTC+1): 08:00 local = 07:00 UTC.
    expect(
      nextWeeklyRun(
        { kind: 'weekly', time: '08:00', days: [], timezone: 'Europe/Lisbon' },
        new Date('2026-03-29T06:00:00.000Z')
      )
    ).toBe('2026-03-29T07:00:00.000Z')

    // Fall back: 2026-10-25 02:00 WEST -> 01:00 WET. 01:30 occurs twice; picks first occurrence (00:30 UTC).
    expect(
      nextWeeklyRun(
        { kind: 'weekly', time: '01:30', days: [], timezone: 'Europe/Lisbon' },
        new Date('2026-10-25T00:15:00.000Z')
      )
    ).toBe('2026-10-25T00:30:00.000Z')

    // After fall-back into WET (UTC+0): 08:00 local = 08:00 UTC.
    expect(
      nextWeeklyRun(
        { kind: 'weekly', time: '08:00', days: [], timezone: 'Europe/Lisbon' },
        new Date('2026-10-25T07:00:00.000Z')
      )
    ).toBe('2026-10-25T08:00:00.000Z')
  })

  it('rejects invalid time zones with a plain Error', () => {
    expect(() =>
      nextWeeklyRun({ kind: 'weekly', time: '08:00', days: [], timezone: 'Mars/Olympus' }, new Date())
    ).toThrowError('Invalid time zone')
  })

  it('computes interval and weekly nextRun', () => {
    const after = new Date('2026-11-18T10:00:00.000Z')
    expect(nextRun({ kind: 'interval', everyMinutes: 30 }, after)).toBe('2026-11-18T10:30:00.000Z')
    expect(nextRun({ kind: 'weekly', time: '12:00', days: [], timezone: 'UTC' }, after)).toBe(
      '2026-11-18T12:00:00.000Z'
    )
  })

  it('computes upcomingRuns for weekly and interval schedules with optional first override', () => {
    const after = new Date('2026-11-18T10:00:00.000Z')
    expect(upcomingRuns({ kind: 'weekly', time: '08:00', days: [], timezone: 'UTC' }, after, 0)).toEqual([])

    const weekly = upcomingRuns(
      { kind: 'weekly', time: '08:00', days: [1, 4], timezone: 'Europe/Lisbon' },
      new Date('2026-03-26T07:00:00.000Z'), // Thursday before 08:00 WET (UTC+0)
      3
    )
    expect(weekly.map((d) => d.toISOString())).toEqual([
      '2026-03-26T08:00:00.000Z', // Thu WET (UTC+0)
      '2026-03-30T07:00:00.000Z', // Mon WEST (UTC+1, after DST)
      '2026-04-02T07:00:00.000Z', // Thu WEST (UTC+1)
    ])

    const interval = upcomingRuns(
      { kind: 'interval', everyMinutes: 45 },
      after,
      3,
      new Date('2026-11-18T10:12:00.000Z')
    )
    expect(interval.map((d) => d.toISOString())).toEqual([
      '2026-11-18T10:12:00.000Z',
      '2026-11-18T10:57:00.000Z',
      '2026-11-18T11:42:00.000Z',
    ])

    // Past first override is ignored
    const pastFirst = upcomingRuns(
      { kind: 'interval', everyMinutes: 30 },
      after,
      2,
      new Date('2026-11-18T09:50:00.000Z')
    )
    expect(pastFirst.map((d) => d.toISOString())).toEqual([
      '2026-11-18T10:30:00.000Z',
      '2026-11-18T11:00:00.000Z',
    ])
  })

  it('supports multiple fixed times per day on weekly schedules while preserving v1', () => {
    const multi = {
      kind: 'weekly' as const,
      time: '08:40',
      times: ['08:40', '14:00', '19:00'],
      days: [1, 3, 5],
      timezone: 'UTC',
    }
    expect(routineScheduleTimes(multi)).toEqual(['08:40', '14:00', '19:00'])
    expect(isScheduleV2(multi)).toBe(true)
    expect(isScheduleV2({ kind: 'weekly', time: '08:40', days: [1, 3, 5], timezone: 'UTC' })).toBe(false)

    // Monday 2026-11-16 at 09:00 -> 14:00 same day
    expect(nextWeeklyRun(multi, new Date('2026-11-16T09:00:00.000Z'))).toBe('2026-11-16T14:00:00.000Z')
    // Monday at 14:00 -> 19:00 same day
    expect(nextWeeklyRun(multi, new Date('2026-11-16T14:00:00.000Z'))).toBe('2026-11-16T19:00:00.000Z')
    // Monday at 19:00 -> Wednesday 08:40
    expect(nextWeeklyRun(multi, new Date('2026-11-16T19:00:00.000Z'))).toBe('2026-11-18T08:40:00.000Z')
  })

  it('computes constrained interval runs with weekdays, daytime windows, and overnight windows', () => {
    const plain = { kind: 'interval' as const, everyMinutes: 30 }
    expect(isConstrainedInterval(plain)).toBe(false)
    expect(isScheduleV2(plain)).toBe(false)

    const business = {
      kind: 'interval' as const,
      everyMinutes: 30,
      days: [1, 2, 3, 4, 5],
      window: { start: '09:00', end: '18:00' },
      timezone: 'UTC',
    }
    expect(isConstrainedInterval(business)).toBe(true)
    expect(isScheduleV2(business)).toBe(true)
    // Friday 2026-11-20 at 17:45 -> 18:00 same day
    expect(nextRun(business, new Date('2026-11-20T17:45:00.000Z'))).toBe('2026-11-20T18:00:00.000Z')
    // Friday at 18:00 -> Monday 09:00
    expect(nextRun(business, new Date('2026-11-20T18:00:00.000Z'))).toBe('2026-11-23T09:00:00.000Z')
    // Monday at 09:10 -> anchored to 09:00, so next is 09:30
    expect(nextRun(business, new Date('2026-11-23T09:10:00.000Z'))).toBe('2026-11-23T09:30:00.000Z')

    // Overnight window: Fri 22:00 through Sat 02:00 every 60m
    const overnight = {
      kind: 'interval' as const,
      everyMinutes: 60,
      days: [5],
      window: { start: '22:00', end: '02:00' },
      timezone: 'UTC',
    }
    // Saturday 2026-11-21 at 00:30 is inside Friday's overnight window -> next is Sat 01:00
    expect(nextRun(overnight, new Date('2026-11-21T00:30:00.000Z'))).toBe('2026-11-21T01:00:00.000Z')
    // Saturday at 02:00 -> next Friday 22:00
    expect(nextRun(overnight, new Date('2026-11-21T02:00:00.000Z'))).toBe('2026-11-27T22:00:00.000Z')

    // Days-only interval (no window): anchored to 00:00
    const daysOnly = {
      kind: 'interval' as const,
      everyMinutes: 120,
      days: [1, 2, 3, 4, 5],
      timezone: 'UTC',
    }
    expect(nextRun(daysOnly, new Date('2026-11-20T23:30:00.000Z'))).toBe('2026-11-23T00:00:00.000Z')
    expect(nextRun(daysOnly, new Date('2026-11-23T09:15:00.000Z'))).toBe('2026-11-23T10:00:00.000Z')
  })

  it('computes one-time schedules with DST and returns null once passed', () => {
    expect(isValidCalendarDate('2026-12-10')).toBe(true)
    expect(isValidCalendarDate('2024-02-29')).toBe(true)
    expect(isValidCalendarDate('2026-02-29')).toBe(false)
    expect(isValidCalendarDate('2026-02-30')).toBe(false)

    const once = {
      kind: 'once' as const,
      date: '2026-12-10',
      time: '08:40',
      timezone: 'America/Sao_Paulo',
    }
    expect(isScheduleV2(once)).toBe(true)
    expect(nextRun(once, new Date('2026-12-09T12:00:00.000Z'))).toBe('2026-12-10T11:40:00.000Z')
    expect(nextRun(once, new Date('2026-12-10T11:40:00.000Z'))).toBeNull()
    expect(nextRun(once, new Date('2026-12-10T12:00:00.000Z'))).toBeNull()

    expect(upcomingRuns(once, new Date('2026-12-09T12:00:00.000Z'), 3).map((d) => d.toISOString())).toEqual([
      '2026-12-10T11:40:00.000Z',
    ])
    expect(upcomingRuns(once, new Date('2026-12-10T12:00:00.000Z'), 3)).toEqual([])

    // Spring-forward gap on once -> first valid minute after gap
    expect(
      nextRun(
        { kind: 'once', date: '2026-03-29', time: '01:30', timezone: 'Europe/Lisbon' },
        new Date('2026-03-29T00:00:00.000Z')
      )
    ).toBe('2026-03-29T01:00:00.000Z')
  })

  it('computes every_days schedules with anchor date and multiple times', () => {
    const every3 = {
      kind: 'every_days' as const,
      everyDays: 3,
      startDate: '2026-12-10',
      time: '09:00',
      times: ['09:00', '18:00'],
      timezone: 'UTC',
    }
    expect(isScheduleV2(every3)).toBe(true)
    // Before startDate -> starts on 2026-12-10 09:00
    expect(nextRun(every3, new Date('2026-12-08T12:00:00.000Z'))).toBe('2026-12-10T09:00:00.000Z')
    // On startDate between times -> 18:00
    expect(nextRun(every3, new Date('2026-12-10T10:00:00.000Z'))).toBe('2026-12-10T18:00:00.000Z')
    // On startDate after last time -> 2026-12-13 09:00
    expect(nextRun(every3, new Date('2026-12-10T18:00:00.000Z'))).toBe('2026-12-13T09:00:00.000Z')
    // Mid-cycle -> 2026-12-13 09:00
    expect(nextRun(every3, new Date('2026-12-11T12:00:00.000Z'))).toBe('2026-12-13T09:00:00.000Z')
  })

  it('computes monthly schedules by daysOfMonth, last day (-1), nth weekday, and optional months', () => {
    const lastDay = {
      kind: 'monthly' as const,
      daysOfMonth: [-1],
      time: '09:00',
      timezone: 'UTC',
    }
    expect(
      upcomingRuns(lastDay, new Date('2026-01-31T10:00:00.000Z'), 3).map((d) => d.toISOString())
    ).toEqual([
      '2026-02-28T09:00:00.000Z',
      '2026-03-31T09:00:00.000Z',
      '2026-04-30T09:00:00.000Z',
    ])
    // Leap year Feb 2028
    expect(nextRun(lastDay, new Date('2028-02-01T00:00:00.000Z'))).toBe('2028-02-29T09:00:00.000Z')

    // Day 31 skips April (30 days)
    const day31 = { kind: 'monthly' as const, daysOfMonth: [31], time: '09:00', timezone: 'UTC' }
    expect(nextRun(day31, new Date('2026-03-31T10:00:00.000Z'))).toBe('2026-05-31T09:00:00.000Z')

    // Last Friday of the month (ISO day 5, ordinal -1)
    const lastFri = {
      kind: 'monthly' as const,
      weekday: { ordinal: -1 as const, day: 5 },
      time: '17:00',
      timezone: 'UTC',
    }
    // December 2026 last Friday is Dec 25; January 2027 last Friday is Jan 29
    expect(nextRun(lastFri, new Date('2026-12-01T00:00:00.000Z'))).toBe('2026-12-25T17:00:00.000Z')
    expect(nextRun(lastFri, new Date('2026-12-25T17:00:00.000Z'))).toBe('2027-01-29T17:00:00.000Z')

    // Quarterly 1st Monday (Jan, Apr, Jul, Oct)
    const quarterlyFirstMon = {
      kind: 'monthly' as const,
      weekday: { ordinal: 1 as const, day: 1 },
      months: [1, 4, 7, 10],
      time: '08:00',
      timezone: 'UTC',
    }
    expect(nextRun(quarterlyFirstMon, new Date('2026-01-06T00:00:00.000Z'))).toBe('2026-04-06T08:00:00.000Z')
  })

  it('computes cron schedules across DST and leap years', () => {
    const weekdayMorning = {
      kind: 'cron' as const,
      expression: '0 9 * * 1-5',
      timezone: 'UTC',
    }
    expect(nextRun(weekdayMorning, new Date('2026-11-20T09:00:00.000Z'))).toBe('2026-11-23T09:00:00.000Z')

    // Leap day Feb 29
    const leapCron = {
      kind: 'cron' as const,
      expression: '30 8 29 2 *',
      timezone: 'UTC',
    }
    expect(nextRun(leapCron, new Date('2026-01-01T00:00:00.000Z'))).toBe('2028-02-29T08:30:00.000Z')

    // DST spring forward in Europe/Lisbon (01:30 skipped -> 01:00 UTC)
    const dstCron = {
      kind: 'cron' as const,
      expression: '30 1 29 3 *',
      timezone: 'Europe/Lisbon',
    }
    expect(nextRun(dstCron, new Date('2026-03-29T00:00:00.000Z'))).toBe('2026-03-29T01:00:00.000Z')
  })

  it('validates schemas, v2 feature constant, and keeps fleetBackupScheduleSchema isolated to v1', () => {
    expect(FLEET_ROUTINE_SCHEDULES_V2_FEATURE).toBe('routine-schedules-v2')

    // Reject impossible monthly day+month combination
    expect(
      fleetRoutineScheduleSchema.safeParse({
        kind: 'monthly',
        daysOfMonth: [30],
        months: [2],
        time: '09:00',
        timezone: 'UTC',
      }).success
    ).toBe(false)

    // Reject interval with days/window missing timezone
    expect(
      fleetRoutineScheduleSchema.safeParse({
        kind: 'interval',
        everyMinutes: 30,
        days: [1, 2, 3, 4, 5],
      }).success
    ).toBe(false)

    // validateRoutineSchedule checks cron min-gap and optional future check for once
    expect(
      validateRoutineSchedule({ kind: 'cron', expression: '*/5 * * * *', timezone: 'UTC' })
    ).toContain('15 minutes')
    expect(
      validateRoutineSchedule(
        { kind: 'once', date: '2026-12-10', time: '08:00', timezone: 'UTC' },
        { now: new Date('2026-12-10T09:00:00.000Z') }
      )
    ).toContain('future')

    // Backups stay strictly v1
    expect(
      fleetBackupScheduleSchema.safeParse({ kind: 'weekly', time: '03:00', days: [], timezone: 'UTC' }).success
    ).toBe(true)
    expect(
      fleetBackupScheduleSchema.safeParse({ kind: 'once', date: '2026-12-10', time: '03:00', timezone: 'UTC' }).success
    ).toBe(false)
    expect(
      fleetBackupScheduleSchema.safeParse({
        kind: 'weekly',
        time: '03:00',
        times: ['03:00', '15:00'],
        days: [],
        timezone: 'UTC',
      }).success
    ).toBe(false)
    expect(
      fleetBackupScheduleSchema.safeParse({
        kind: 'interval',
        everyMinutes: 60,
        window: { start: '09:00', end: '18:00' },
        timezone: 'UTC',
      }).success
    ).toBe(false)
  })
})
