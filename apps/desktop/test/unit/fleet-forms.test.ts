import { describe, expect, it } from 'vitest'
import type { FleetRoutine, FleetTranscriptItem } from '@maestrly/bot-fleet-protocol'
import {
  editableMessageId,
  formatUptime,
  latestTodoItemId,
  visibleTranscriptItems,
  formatTimer,
  nextRadioIndex,
  repeatedRoutineRunIds,
  routineSchedule,
  routineFormFrom,
  routineScheduleSummary,
  validateRoutine,
} from '../../src/renderer/lib/fleet/forms'

const valid = {
  mode: 'weekly' as const,
  every: '30',
  everyUnit: 'minutes' as const,
  title: 'Daily report',
  prompt: 'Check orders',
  time: '09:30',
  days: [] as number[],
  timezone: 'America/Sao_Paulo',
  enabled: true,
}
describe('fleet forms', () => {
  it('validates routine fields and treats no days as every day', () => {
    expect(validateRoutine(valid)).toBeNull()
    expect(validateRoutine({ ...valid, title: '' })).toBe('title')
    expect(validateRoutine({ ...valid, prompt: '' })).toBe('prompt')
    expect(validateRoutine({ ...valid, time: '24:01' })).toBe('time')
    expect(validateRoutine({ ...valid, timezone: '' })).toBe('timezone')
    expect(routineSchedule(valid)).toEqual({ kind: 'weekly', time: '09:30', days: [], timezone: 'America/Sao_Paulo' })
  })
  it('validates interval bounds and builds schedules in minutes', () => {
    const interval = { ...valid, mode: 'interval' as const, every: '30' }
    expect(validateRoutine(interval)).toBeNull()
    expect(routineSchedule(interval)).toEqual({ kind: 'interval', everyMinutes: 30 })
    for (const every of ['', '10', '14', '30.5', 'oops', '1441'])
      expect(validateRoutine({ ...interval, every })).toBe('interval')
    expect(validateRoutine({ ...interval, every: '1', everyUnit: 'hours' })).toBeNull()
    expect(routineSchedule({ ...interval, every: '2', everyUnit: 'hours' })).toEqual({
      kind: 'interval',
      everyMinutes: 120,
    })
    expect(validateRoutine({ ...interval, every: '25', everyUnit: 'hours' })).toBe('interval')
    expect(validateRoutine({ ...interval, every: '1', everyUnit: 'hours', timezone: '' })).toBeNull()
  })
  it('restores interval and weekly forms and summarizes schedules', () => {
    const routine = {
      id: 'r1',
      botId: 'scout',
      title: 'Check',
      prompt: 'Check orders',
      enabled: true,
      nextRunAt: null,
      lastRunAt: null,
      lastOutcome: null,
      createdBy: 'bot',
      createdAt: '2026-09-25T10:00:00Z',
      updatedAt: '2026-09-25T10:00:00Z',
    } as const
    const interval = { ...routine, schedule: { kind: 'interval' as const, everyMinutes: 120 } } as FleetRoutine
    expect(routineFormFrom(interval)).toMatchObject({ mode: 'interval', every: '2', everyUnit: 'hours' })
    expect(routineFormFrom({ ...interval, schedule: { kind: 'interval', everyMinutes: 90 } })).toMatchObject({
      mode: 'interval',
      every: '90',
      everyUnit: 'minutes',
    })
    const labels = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']
    expect(routineScheduleSummary(interval.schedule, labels, 'every day')).toEqual({
      key: 'routine.schedule.hours',
      values: { hours: 2 },
    })
    expect(routineScheduleSummary({ kind: 'interval', everyMinutes: 90 }, labels, 'every day')).toEqual({
      key: 'routine.schedule.hoursMinutes',
      values: { hours: 1, minutes: 30 },
    })
    expect(routineScheduleSummary({ kind: 'interval', everyMinutes: 30 }, labels, 'every day')).toEqual({
      key: 'routine.schedule.minutes',
      values: { minutes: 30 },
    })
    const weekly = { ...interval, schedule: { kind: 'weekly' as const, time: '09:00', days: [1, 3], timezone: 'UTC' } }
    expect(routineFormFrom(weekly)).toMatchObject({ mode: 'weekly', time: '09:00', days: [1, 3], timezone: 'UTC' })
    expect(routineScheduleSummary(weekly.schedule, labels, 'every day')).toEqual({
      key: 'routine.schedule.weekly',
      values: { time: '09:00', days: 'Mon, Wed', timezone: 'UTC' },
    })
  })
  it('formats control time', () => {
    expect(formatTimer(61_900)).toBe('01:01')
    expect(formatTimer(-100)).toBe('00:00')
  })
  it('formats uptime with days after 48 hours and hides continuation inputs', () => {
    expect(formatUptime(3_700_000)).toEqual({ days: 0, hours: 1, minutes: 1, long: false })
    expect(formatUptime(47 * 3_600_000)).toMatchObject({ hours: 47, long: false })
    expect(formatUptime((15 * 24 + 3) * 3_600_000)).toMatchObject({ days: 15, hours: 3, long: true })
    const continuation = {
      kind: 'user' as const,
      id: 'c',
      at: '2026-09-23T12:34:56Z',
      text: 'resume',
      source: 'continuation' as const,
      queued: false,
      memories: [],
      images: [],
    }
    const owner = { ...continuation, id: 'o', source: 'owner' as const }
    expect(visibleTranscriptItems([continuation, owner])).toEqual([owner])
  })
  it("offers to edit only the owner's message the bot received last, and none while one waits", () => {
    const user = (
      id: string,
      source: 'owner' | 'routine' | 'peer' | 'continuation' = 'owner',
      extra: Partial<Extract<FleetTranscriptItem, { kind: 'user' }>> = {}
    ): FleetTranscriptItem => ({
      kind: 'user',
      id,
      at: '2026-09-23T12:34:56Z',
      text: id,
      source,
      queued: false,
      memories: [],
      images: [],
      ...extra,
    })
    const reply: FleetTranscriptItem = {
      kind: 'assistant',
      id: 'reply:0',
      at: '2026-09-23T12:35:00Z',
      text: 'Done',
      streaming: false,
    }
    expect(editableMessageId([user('input:a'), reply, user('input:b'), reply])).toBe('input:b')
    expect(editableMessageId([])).toBeNull()
    // A routine, a peer or a continuation after it.
    for (const source of ['routine', 'peer', 'continuation'] as const)
      expect(editableMessageId([user('input:a'), reply, user('input:b', source)])).toBeNull()
    // Something waits in the queue, or never reached the bot.
    expect(editableMessageId([user('input:a'), user('input:b', 'owner', { queued: true })])).toBeNull()
    expect(editableMessageId([user('input:a', 'owner', { attachmentError: 'invalid-attachment' })])).toBeNull()
    // A message the owner typed on the bot's own computer has no input to edit.
    expect(editableMessageId([user('input:a'), reply, user('native:0')])).toBeNull()
  })
  it('keeps pending permissions and hides approved, denied and expired requests from the conversation', () => {
    const permission = (state: 'pending' | 'approved' | 'denied' | 'expired'): FleetTranscriptItem => ({
      kind: 'permission',
      id: state,
      at: '2026-09-23T12:34:56Z',
      requestId: state,
      title: 'Run a command',
      detail: null,
      tool: null,
      state,
      resolvedAt: null,
    })
    const pending = permission('pending')
    expect(
      visibleTranscriptItems([permission('approved'), pending, permission('denied'), permission('expired')])
    ).toEqual([pending])
  })
  it('picks the latest checklist, skipping other tools and todo_write rows from older instances', () => {
    const tool = (id: string, name: string, todos?: { content: string; status: 'pending' }[]) => ({
      kind: 'tool' as const,
      id,
      at: '2026-09-23T12:34:56Z',
      name,
      target: null,
      state: 'done' as const,
      output: null,
      images: [],
      ...(todos ? { todos } : {}),
    })
    const list = [{ content: 'Run tests', status: 'pending' as const }]
    expect(latestTodoItemId([])).toBeNull()
    expect(latestTodoItemId([tool('a', 'todo_write', list), tool('b', 'todo_write', []), tool('c', 'bash')])).toBe('b')
    expect(latestTodoItemId([tool('a', 'todo_write', list), tool('legacy', 'todo_write')])).toBe('a')
    expect(latestTodoItemId([tool('legacy', 'todo_write'), tool('c', 'bash', list)])).toBeNull()
  })
  it('marks a routine run whose instructions repeat the previous run of the same routine', () => {
    const run = (id: string, routineId: string, text: string): Extract<FleetTranscriptItem, { kind: 'user' }> => ({
      kind: 'user',
      id,
      at: '2026-10-17T09:00:00Z',
      text,
      source: 'routine',
      routine: { id: routineId, title: routineId },
      queued: false,
      memories: [],
      images: [],
    })
    const owner: FleetTranscriptItem = { ...run('owner', 'r1', 'Check orders'), source: 'owner', routine: undefined }
    expect(
      repeatedRoutineRunIds([
        run('a1', 'r1', 'Check orders'),
        run('b1', 'r2', 'Check stock'),
        owner,
        run('a2', 'r1', 'Check orders'),
        run('b2', 'r2', 'Check stock and prices'),
        run('a3', 'r1', 'Check orders'),
        run('b3', 'r2', 'Check stock'),
      ])
    ).toEqual(new Set(['a2', 'a3']))
    expect(repeatedRoutineRunIds([owner, run('a1', 'r1', 'Check orders')])).toEqual(new Set())
  })
  it('wraps ceiling radio keyboard navigation', () => {
    expect(nextRadioIndex(2, 'ArrowRight', 3)).toBe(0)
    expect(nextRadioIndex(0, 'ArrowLeft', 3)).toBe(2)
    expect(nextRadioIndex(1, 'Home', 3)).toBe(0)
    expect(nextRadioIndex(1, 'End', 3)).toBe(2)
    expect(nextRadioIndex(1, 'Escape', 3)).toBeNull()
  })

  it('validates, round-trips, and summarizes all 6 v2 bot routine schedules', () => {
    const baseRoutine = {
      id: 'r2',
      botId: 'scout',
      title: 'Monitor',
      prompt: 'Check',
      enabled: true,
      nextRunAt: null,
      lastRunAt: null,
      lastOutcome: null,
      createdBy: 'owner' as const,
      createdAt: '2026-12-10T10:00:00Z',
      updatedAt: '2026-12-10T10:00:00Z',
    }
    const labels = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']
    const v2Schedules = [
      { kind: 'once' as const, date: '2099-12-10', time: '08:40', timezone: 'America/Sao_Paulo' },
      { kind: 'weekly' as const, time: '08:00', times: ['08:00', '18:00'], days: [1, 3, 5], timezone: 'UTC' },
      {
        kind: 'interval' as const,
        everyMinutes: 30,
        days: [1, 2, 3, 4, 5],
        window: { start: '09:00', end: '18:00' },
        timezone: 'America/Sao_Paulo',
      },
      { kind: 'every_days' as const, everyDays: 3, startDate: '2026-12-10', time: '09:00', timezone: 'UTC' },
      { kind: 'monthly' as const, daysOfMonth: [1, -1], time: '09:00', timezone: 'UTC' },
      {
        kind: 'monthly' as const,
        weekday: { ordinal: -1 as const, day: 5 },
        months: [3, 6, 9, 12],
        time: '17:00',
        timezone: 'UTC',
      },
      { kind: 'cron' as const, expression: '0 9 * * 1-5', timezone: 'UTC' },
    ]
    for (const schedule of v2Schedules) {
      const form = routineFormFrom({ ...baseRoutine, schedule })
      expect(validateRoutine(form), `expected valid for ${schedule.kind}`).toBeNull()
      expect(routineSchedule(form)).toEqual(schedule)
      const summary = routineScheduleSummary(schedule, labels, 'every day')
      expect(summary.key).toMatch(/^routine\.schedule\./)
    }

    // Reject past once and sub-15m cron
    const pastOnce = routineFormFrom({
      ...baseRoutine,
      schedule: { kind: 'once', date: '2020-01-01', time: '08:00', timezone: 'UTC' },
    })
    expect(validateRoutine(pastOnce)).toBe('oncePast')

    const badCron = routineFormFrom({
      ...baseRoutine,
      schedule: { kind: 'cron', expression: '*/5 * * * *', timezone: 'UTC' },
    })
    expect(validateRoutine(badCron)).toBe('cron')
  })
})
