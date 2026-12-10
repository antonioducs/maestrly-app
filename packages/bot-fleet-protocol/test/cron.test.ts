import { describe, expect, it } from 'vitest'
import { cronMatchesDate, parseCronExpression, validateCronExpression } from '../src/index.js'

describe('cron expression engine', () => {
  it('parses wildcards, steps, lists, ranges, stepped ranges, and named months/weekdays', () => {
    const parsed = parseCronExpression('0,30 9-17/2 1-5 JAN,JUN-AUG MON-FRI')
    expect([...parsed.minutes]).toEqual([0, 30])
    expect([...parsed.hours]).toEqual([9, 11, 13, 15, 17])
    expect([...parsed.daysOfMonth]).toEqual([1, 2, 3, 4, 5])
    expect([...parsed.months]).toEqual([1, 6, 7, 8])
    expect([...parsed.daysOfWeek]).toEqual([1, 2, 3, 4, 5])
    expect(parsed.domWildcard).toBe(false)
    expect(parsed.dowWildcard).toBe(false)

    // Both 0 and 7 represent Sunday; 5-7 maps to Fri, Sat, Sun (0, 5, 6).
    const weekend = parseCronExpression('0 10 * * 5-7')
    expect([...weekend.daysOfWeek]).toEqual([0, 5, 6])

    const sundaySeven = parseCronExpression('0 10 * * 7')
    expect([...sundaySeven.daysOfWeek]).toEqual([0])

    const sundayName = parseCronExpression('0 10 * * sun')
    expect([...sundayName.daysOfWeek]).toEqual([0])

    const stepFromValue = parseCronExpression('10/20 * * * *')
    expect([...stepFromValue.minutes]).toEqual([10, 30, 50])
  })

  it('applies Vixie OR semantics when both day-of-month and day-of-week are restricted', () => {
    // 15th of the month OR any Monday
    const both = parseCronExpression('0 9 15 * 1')
    // 2026-12-15 is Tuesday -> matches DOM 15
    expect(cronMatchesDate(both, 2026, 12, 15)).toBe(true)
    // 2026-12-14 is Monday -> matches DOW 1
    expect(cronMatchesDate(both, 2026, 12, 14)).toBe(true)
    // 2026-12-16 is Wednesday -> matches neither
    expect(cronMatchesDate(both, 2026, 12, 16)).toBe(false)

    // Only DOM restricted -> AND semantics
    const domOnly = parseCronExpression('0 9 15 * *')
    expect(cronMatchesDate(domOnly, 2026, 12, 15)).toBe(true)
    expect(cronMatchesDate(domOnly, 2026, 12, 14)).toBe(false)
  })

  it('rejects unsupported or invalid syntax and impossible calendar dates', () => {
    for (const bad of [
      '',
      '0 9 * *',
      '0 0 9 * * *',
      '@daily',
      '@reboot',
      '0 9 ? * MON',
      '0 9 L * *',
      '0 9 15W * *',
      '0 9 * * 5#3',
      '60 9 * * *',
      '0 24 * * *',
      '0 9 0 * *',
      '0 9 32 * *',
      '0 9 * 13 *',
      '0 9 * * 8',
      '0 9 10-5 * *',
      '*/0 9 * * *',
      '0 9 31 2 *',
      '0 9 31 4,6,9,11 *',
    ]) {
      expect(validateCronExpression(bad), `expected "${bad}" to be invalid`).not.toBeNull()
    }
  })

  it('enforces the 15-minute minimum gap including midnight wraparound', () => {
    expect(validateCronExpression('* * * * *')).toContain('15 minutes')
    expect(validateCronExpression('*/5 * * * *')).toContain('15 minutes')
    expect(validateCronExpression('0,10 * * * *')).toContain('15 minutes')
    // 23:55 and 00:05 on consecutive days -> 10 min gap across midnight
    expect(validateCronExpression('5,55 0,23 * * *')).toContain('15 minutes')
    // 23:55 on Mon & Tue and 00:05 on Mon & Tue -> adjacent days match, 10 min wrap gap
    expect(validateCronExpression('5,55 0,23 * * 1,2')).toContain('15 minutes')

    // Valid expressions (>= 15 min apart)
    expect(validateCronExpression('*/15 9-18 * * 1-5')).toBeNull()
    expect(validateCronExpression('0,15,30,45 * * * *')).toBeNull()
    expect(validateCronExpression('0 8,14,19 * * 1-5')).toBeNull()
    expect(validateCronExpression('50 23 * * 5')).toBeNull()
    // 23:50 and 00:05 -> exact 15 min gap across midnight -> allowed
    expect(validateCronExpression('5,50 0,23 * * *')).toBeNull()
    // 23:55 and 00:05 on non-adjacent days only (Mon & Wed) -> gap is > 24h across days, 50m/23h50m within day -> wait: 00:05 to 00:55 is 50 min, 23:05 to 23:55 is 50 min, Mon 23:55 to Wed 00:05 is 24h10m!
    expect(validateCronExpression('5,55 0,23 * * 1,3')).toBeNull()
  })
})
