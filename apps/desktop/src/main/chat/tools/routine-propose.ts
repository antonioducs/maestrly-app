import {
  FLEET_ROUTINE_LIMITS,
  isValidTimeZone,
  validateRoutineSchedule,
  type FleetRoutineSchedule,
} from '@maestrly/bot-fleet-protocol'
import { z } from 'zod'
import {
  ROUTINE_LIMITS,
  routineDraftSchema,
  routineMissedSchema,
  routineNotifySchema,
  type RoutineDraft,
} from '../../../shared/routines'
import type { ChatBehavior } from '../../../shared/conversation-experience'
import { isBotMode } from '../../fleet/instance/config'
import { isServerMode } from '../../remote-host/server/config'
import { createProposal, getRoutineOwnerTimeZone } from '../../routines/store'
import { getConversation } from '../../store'
import { autonomousPolicy } from '../autonomous'
import { remoteChatPolicy } from '../remote-policy'
import { conversationDispatchToolsAllowed, ROUTINE_PROPOSE_TOOL_NAME, ROUTINE_RUN_REPORT_TOOL_NAME } from '../tool-policy'
import { routineRunReportToolAllowed } from './routine-run-report'
import { defineTool } from './util'

const hhmmRegex = /^(?:[01]\d|2[0-3]):[0-5]\d$/
const ymdRegex = /^\d{4}-\d{2}-\d{2}$/

const scheduleSchema = z
  .object({
    kind: z
      .enum(['once', 'weekly', 'interval', 'every_days', 'monthly', 'cron'])
      .describe(
        '"once": single run on a specific local date and time, then auto-disables. ' +
          '"weekly": fixed local time(s) every day (days: []) or on chosen ISO weekdays. ' +
          '"interval": every N minutes (15-1440), optionally limited to days and/or a local time window. ' +
          '"every_days": every N days (1-365) from start_date at fixed local time(s). ' +
          '"monthly": on specific day(s) of month (1-31, or -1 for last day) or nth weekday (e.g. last Friday), optionally only in chosen months (for quarterly/annual). ' +
          '"cron": standard 5-field POSIX cron expression ("min hour dom month dow"), runs at least 15 minutes apart.'
      ),
    date: z
      .string()
      .regex(ymdRegex, 'Expected YYYY-MM-DD')
      .optional()
      .describe('kind "once" only: local calendar date YYYY-MM-DD in timezone.'),
    time: z
      .string()
      .regex(hhmmRegex, 'Expected HH:MM in 24h format')
      .optional()
      .describe('24h local time HH:MM. Required for "once"; for "weekly", "every_days", "monthly", pass time or times.'),
    times: z
      .array(z.string().regex(hhmmRegex, 'Expected HH:MM in 24h format'))
      .min(1)
      .max(FLEET_ROUTINE_LIMITS.fixedTimesMax)
      .optional()
      .describe(
        'For "weekly", "every_days", "monthly": multiple 24h local times HH:MM in the same day (e.g. ["08:40", "14:00", "19:00"]).'
      ),
    days: z
      .array(z.number().int().min(1).max(7))
      .max(7)
      .optional()
      .describe('For "weekly" or "interval": ISO weekdays, 1 = Monday … 7 = Sunday. Omit or pass [] for every day.'),
    every_minutes: z
      .number()
      .int()
      .min(FLEET_ROUTINE_LIMITS.intervalMinMinutes)
      .max(FLEET_ROUTINE_LIMITS.intervalMaxMinutes)
      .optional()
      .describe(
        `kind "interval" only: run every N minutes (${FLEET_ROUTINE_LIMITS.intervalMinMinutes}-${FLEET_ROUTINE_LIMITS.intervalMaxMinutes}).`
      ),
    window_start: z
      .string()
      .regex(hhmmRegex, 'Expected HH:MM in 24h format')
      .optional()
      .describe('kind "interval" only (paired with window_end): start of active local window HH:MM (e.g. "09:00").'),
    window_end: z
      .string()
      .regex(hhmmRegex, 'Expected HH:MM in 24h format')
      .optional()
      .describe(
        'kind "interval" only (paired with window_start): end of active local window HH:MM (e.g. "18:00"). May be earlier than window_start for overnight windows.'
      ),
    every_days: z
      .number()
      .int()
      .min(FLEET_ROUTINE_LIMITS.everyDaysMin)
      .max(FLEET_ROUTINE_LIMITS.everyDaysMax)
      .optional()
      .describe(
        `kind "every_days" only: run every N days (${FLEET_ROUTINE_LIMITS.everyDaysMin}-${FLEET_ROUTINE_LIMITS.everyDaysMax}).`
      ),
    start_date: z
      .string()
      .regex(ymdRegex, 'Expected YYYY-MM-DD')
      .optional()
      .describe('kind "every_days" only: anchor local date YYYY-MM-DD (defaults to today in timezone).'),
    days_of_month: z
      .array(z.number().int().min(-1).max(31))
      .min(1)
      .max(31)
      .optional()
      .describe(
        'kind "monthly" only (mutually exclusive with monthly_weekday): calendar days 1-31, or -1 for the last day of the month.'
      ),
    monthly_weekday: z
      .object({
        ordinal: z
          .number()
          .int()
          .describe('1 = 1st, 2 = 2nd, 3 = 3rd, 4 = 4th, -1 = last occurrence of day in the month.'),
        day: z.number().int().min(1).max(7).describe('ISO weekday: 1 = Monday … 7 = Sunday.'),
      })
      .strict()
      .optional()
      .describe(
        'kind "monthly" only (mutually exclusive with days_of_month): nth weekday, e.g. { ordinal: -1, day: 5 } for last Friday.'
      ),
    months: z
      .array(z.number().int().min(1).max(12))
      .max(12)
      .optional()
      .describe(
        'kind "monthly" only: optional months 1 = Jan … 12 = Dec (omit or [] for every month; e.g. [1, 4, 7, 10] for quarterly).'
      ),
    expression: z
      .string()
      .trim()
      .min(9)
      .max(FLEET_ROUTINE_LIMITS.cronMaxLength)
      .optional()
      .describe(
        'kind "cron" only: standard 5-field POSIX cron expression "minute hour day-of-month month day-of-week", at least 15 minutes apart.'
      ),
    timezone: z
      .string()
      .min(1)
      .max(64)
      .optional()
      .describe(
        'IANA time zone (e.g. "America/Sao_Paulo"). Defaults to the owner/host time zone. Omit for plain 24/7 intervals.'
      ),
  })
  .strict()
  .describe('When the routine runs. Pick the matching kind and fill its fields.')

const parameters = z
  .object({
    title: z.string().trim().min(1).max(ROUTINE_LIMITS.titleMax).describe('Short name the person sees.'),
    instruction: z
      .string()
      .trim()
      .min(1)
      .max(ROUTINE_LIMITS.instructionMax)
      .describe('Standalone instruction for an unattended agent running alone, including when to alert the person.'),
    schedule: scheduleSchema,
    notify: routineNotifySchema
      .optional()
      .describe('When to alert: "notable" (default, only news/issues), "all", or "none".'),
    missed: routineMissedSchema
      .optional()
      .describe('If asleep/closed at the scheduled time: "catchup" (default, up to 2h late) or "skip".'),
  })
  .strict()

type ScheduleToolInput = z.infer<typeof scheduleSchema>

export type RoutineProposeResult =
  | { ok: true; proposalId: string; draft: RoutineDraft }
  | { ok: false; error: string }

function localTodayInTimeZone(timezone: string, now: Date): string {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  })
  const parts = Object.fromEntries(
    fmt
      .formatToParts(now)
      .filter((p) => p.type !== 'literal')
      .map((p) => [p.type, p.value])
  )
  return `${parts.year}-${parts.month}-${parts.day}`
}

function normalizeFixedTimes(
  time?: string,
  times?: readonly string[]
): { ok: true; time: string; times?: string[] } | { ok: false; error: string } {
  const combined = [...(times ?? []), ...(time ? [time] : [])]
  if (combined.length === 0) return { ok: false, error: 'Provide time or times in HH:MM 24h format.' }
  const uniqueSorted = [...new Set(combined)].sort()
  if (uniqueSorted.length > FLEET_ROUTINE_LIMITS.fixedTimesMax) {
    return { ok: false, error: `At most ${FLEET_ROUTINE_LIMITS.fixedTimesMax} fixed times per day are allowed.` }
  }
  return uniqueSorted.length === 1
    ? { ok: true, time: uniqueSorted[0] }
    : { ok: true, time: uniqueSorted[0], times: uniqueSorted }
}

function buildScheduleFromToolInput(
  input: ScheduleToolInput,
  fallbackTimezone: string,
  now: Date
): { ok: true; schedule: FleetRoutineSchedule } | { ok: false; error: string } {
  const resolvedTz = input.timezone?.trim() || fallbackTimezone
  const checkTz = (): string | null => (isValidTimeZone(resolvedTz) ? null : `Invalid time zone: ${resolvedTz}`)

  let schedule: FleetRoutineSchedule
  switch (input.kind) {
    case 'once': {
      const tzErr = checkTz()
      if (tzErr) return { ok: false, error: tzErr }
      if (!input.date || !input.time) {
        return { ok: false, error: 'One-time schedules require both date (YYYY-MM-DD) and time (HH:MM).' }
      }
      schedule = { kind: 'once', date: input.date, time: input.time, timezone: resolvedTz }
      break
    }
    case 'weekly': {
      const tzErr = checkTz()
      if (tzErr) return { ok: false, error: tzErr }
      const normalized = normalizeFixedTimes(input.time, input.times)
      if (!normalized.ok) return normalized
      const days = input.days ? [...new Set(input.days)].sort((a, b) => a - b) : []
      schedule = {
        kind: 'weekly',
        time: normalized.time,
        ...(normalized.times ? { times: normalized.times } : {}),
        days,
        timezone: resolvedTz,
      }
      break
    }
    case 'interval': {
      if (input.every_minutes === undefined) {
        return { ok: false, error: 'Interval schedules require every_minutes (15-1440).' }
      }
      if ((input.window_start === undefined) !== (input.window_end === undefined)) {
        return { ok: false, error: 'Provide both window_start and window_end for an interval window.' }
      }
      const days = input.days && input.days.length > 0 ? [...new Set(input.days)].sort((a, b) => a - b) : undefined
      const window =
        input.window_start !== undefined && input.window_end !== undefined
          ? { start: input.window_start, end: input.window_end }
          : undefined
      if (days || window) {
        const tzErr = checkTz()
        if (tzErr) return { ok: false, error: tzErr }
        schedule = {
          kind: 'interval',
          everyMinutes: input.every_minutes,
          ...(days ? { days } : {}),
          ...(window ? { window } : {}),
          timezone: resolvedTz,
        }
      } else {
        schedule = { kind: 'interval', everyMinutes: input.every_minutes }
      }
      break
    }
    case 'every_days': {
      const tzErr = checkTz()
      if (tzErr) return { ok: false, error: tzErr }
      if (input.every_days === undefined) {
        return { ok: false, error: 'every_days schedules require every_days (1-365).' }
      }
      const normalized = normalizeFixedTimes(input.time, input.times)
      if (!normalized.ok) return normalized
      const startDate = input.start_date ?? localTodayInTimeZone(resolvedTz, now)
      schedule = {
        kind: 'every_days',
        everyDays: input.every_days,
        startDate,
        time: normalized.time,
        ...(normalized.times ? { times: normalized.times } : {}),
        timezone: resolvedTz,
      }
      break
    }
    case 'monthly': {
      const tzErr = checkTz()
      if (tzErr) return { ok: false, error: tzErr }
      const hasDays = input.days_of_month !== undefined && input.days_of_month.length > 0
      const hasWeekday = input.monthly_weekday !== undefined
      if (hasDays === hasWeekday) {
        return { ok: false, error: 'Monthly schedules require exactly one of days_of_month or monthly_weekday.' }
      }
      if (hasWeekday) {
        const ord = input.monthly_weekday!.ordinal
        if (ord !== 1 && ord !== 2 && ord !== 3 && ord !== 4 && ord !== -1) {
          return { ok: false, error: 'monthly_weekday.ordinal must be 1, 2, 3, 4, or -1 (last).' }
        }
      }
      const normalized = normalizeFixedTimes(input.time, input.times)
      if (!normalized.ok) return normalized
      const months =
        input.months && input.months.length > 0 ? [...new Set(input.months)].sort((a, b) => a - b) : undefined
      schedule = {
        kind: 'monthly',
        ...(hasDays
          ? { daysOfMonth: [...new Set(input.days_of_month)].sort((a, b) => (a === -1 ? 1 : b === -1 ? -1 : a - b)) }
          : {
              weekday: {
                ordinal: input.monthly_weekday!.ordinal as 1 | 2 | 3 | 4 | -1,
                day: input.monthly_weekday!.day,
              },
            }),
        ...(months ? { months } : {}),
        time: normalized.time,
        ...(normalized.times ? { times: normalized.times } : {}),
        timezone: resolvedTz,
      }
      break
    }
    case 'cron': {
      const tzErr = checkTz()
      if (tzErr) return { ok: false, error: tzErr }
      if (!input.expression) {
        return { ok: false, error: 'Cron schedules require a 5-field expression.' }
      }
      schedule = { kind: 'cron', expression: input.expression.trim(), timezone: resolvedTz }
      break
    }
  }

  const semanticError = validateRoutineSchedule(schedule, { now })
  if (semanticError) return { ok: false, error: semanticError }
  return { ok: true, schedule }
}

/**
 * Only desktop or workspaces-server conversations (standalone or project) that are not routine runs, not bot
 * instances, not remote web chats, and not unattended autonomous turns may propose routines.
 */
export function routineProposeToolAllowed(conversationId: string, mode?: ChatBehavior): boolean {
  if (mode && !conversationDispatchToolsAllowed(mode)) return false
  if (isBotMode()) return false
  if (autonomousPolicy(conversationId) || remoteChatPolicy(conversationId)) return false
  const conversation = getConversation(conversationId)
  if (!conversation) return false
  if (conversation.scope === 'standalone' && conversation.routineId) return false
  return true
}

/** Adds routine_run_report inside run conversations, or routine_propose in eligible local chats. */
export function enableRoutineTools(enabled: Set<string>, conversationId: string, mode?: ChatBehavior): void {
  if (routineRunReportToolAllowed(conversationId)) {
    enabled.add(ROUTINE_RUN_REPORT_TOOL_NAME)
    return
  }
  if (routineProposeToolAllowed(conversationId, mode)) {
    enabled.add(ROUTINE_PROPOSE_TOOL_NAME)
  }
}

export const routineProposeTool = defineTool<typeof parameters, RoutineProposeResult>({
  name: ROUTINE_PROPOSE_TOOL_NAME,
  description:
    'Propose a scheduled routine or one-time scheduled task for this computer when the person asks for something to ' +
    'happen on its own at a specific date/time, on recurring days/times, at intervals (optionally within a day/time ' +
    'window), every N days, monthly/quarterly/yearly, or via 5-field cron. You may check access first (for example by ' +
    'opening the site). Write the instruction as a standalone order to an unattended agent running alone, including ' +
    'when to alert the person. Permission mode and model are inherited automatically from this conversation.',
  parameters,
  execute: async (args, ctx) => {
    if (!routineProposeToolAllowed(ctx.conversationId)) {
      return { ok: false, error: 'Routine proposals are only available in local desktop conversations.' }
    }
    const { conversationExecutionSettings, permModeFor, persistedConversationSettings } = await import('../service')
    const exec = conversationExecutionSettings(ctx.conversationId)
    const model = exec && exec.modelId ? exec : persistedConversationSettings(ctx.conversationId)
    if (!model || !model.providerId || !model.modelId) {
      return { ok: false, error: 'Select a provider and model for this conversation before proposing a routine.' }
    }

    const fallbackTz =
      (isServerMode() ? getRoutineOwnerTimeZone() : null) || Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
    const built = buildScheduleFromToolInput(args.schedule, fallbackTz, new Date())
    if (!built.ok) return { ok: false, error: built.error }

    const candidate: RoutineDraft = {
      title: args.title.trim(),
      instruction: args.instruction.trim(),
      schedule: built.schedule,
      permMode: permModeFor(ctx.conversationId),
      model: {
        providerId: model.providerId,
        modelId: model.modelId,
        reasoning: model.reasoning,
        fastMode: model.fastMode,
      },
      notify: args.notify ?? 'notable',
      missed: args.missed ?? 'catchup',
      retentionDays: 30,
    }
    const parsed = routineDraftSchema.safeParse(candidate)
    if (!parsed.success) {
      return { ok: false, error: parsed.error.issues[0]?.message ?? 'Invalid routine draft.' }
    }

    const proposal = createProposal(ctx.conversationId, parsed.data)
    return { ok: true, proposalId: proposal.id, draft: proposal.draft }
  },
  toModelText: (_args, result) =>
    result.ok
      ? `Proposal ${result.proposalId} created. The routine does NOT exist yet: the person creates, adjusts or discards it in the card shown below. Do not claim the routine was created or scheduled.`
      : `Could not create routine proposal: ${result.error}`,
})
