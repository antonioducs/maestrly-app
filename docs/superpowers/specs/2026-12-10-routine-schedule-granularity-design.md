# Routine Schedule Granularity — Design Spec

## Goal

Expand Maestrly's shared routine schedule model (`FleetRoutineSchedule` in `@maestrly/bot-fleet-protocol`) so both
chat/local routines (desktop and workspaces server hosts) and remote bot routines (`apps/bot-gateway`) support
one-time runs, multiple fixed times per day, constrained intervals (weekdays and local time windows), every-N-days
cadence, monthly/quarterly/annual schedules, and 5-field POSIX cron expressions—without breaking existing stored
routines, backups, or mixed-version gateways and clients.

## Context & Problems Solved

Today `fleetRoutineScheduleSchema` supports only two shapes:

1. `weekly`: one `HH:MM` time, ISO weekdays `1..7` (`[]` = every day), and an IANA timezone.
2. `interval`: `everyMinutes` (`15..1440`), running 24/7 from creation or reschedule.

This creates five real gaps:

1. **No one-time execution (`once`)**: Scheduling *"tomorrow at 08:40"* forces agents to pick `weekly` on a single
   weekday, which repeats every week instead of running once and completing.
2. **No multiple fixed times per day**: Running at `08:40`, `14:00`, and `19:00` requires three duplicate routines.
3. **No constrained intervals**: Intervals cannot be restricted to specific weekdays or local hours (e.g. every 30 min,
   Mon–Fri, `09:00`–`18:00`).
4. **No multi-day, monthly, or cron cadence**: `interval` caps at 24 h; there is no support for *"every 3 days"*,
   *"1st and 15th of each month"*, *"last Friday of the month"*, quarterly/annual schedules, or custom 5-field cron.
5. **Broken LLM tool schema on union-dropping runtimes**: `routine_propose` currently uses `z.discriminatedUnion`
   without `.describe()` annotations on schedule fields. Runtimes that strip `anyOf`/`oneOf` (such as Gemini/Antigravity)
   receive `schedule: {}` with no field descriptions, causing agents to misuse `weekly`.

## Decisions

| Topic | Decision |
| --- | --- |
| Scope | Shared across `@maestrly/bot-fleet-protocol`, `apps/bot-gateway`, `apps/desktop` (local/remote-host routines, bot settings UI, chat `routine_propose`, bot MCP tools), and `apps/mobile` (read-only formatting). |
| Backup isolation | `fleetBackupScheduleSchema` keeps its own single-time `fleetBackupWeeklyScheduleSchema` + backup `interval` so backup validation, UI presets, and `nextRun` return types remain unchanged. |
| Backward compatibility | Existing `weekly` (single `time`, no `times`) and plain `interval` (`everyMinutes` only) JSON payloads remain byte-for-byte identical. New fields and kinds are purely additive. |
| Feature negotiation | `apps/bot-gateway` advertises `FLEET_ROUTINE_SCHEDULES_V2_FEATURE = 'routine-schedules-v2'` in `/v1/meta`'s `moreFeatures` (never in legacy `features`, preserving `FLEET_META_FEATURES_LEGACY_MAX = 20`). Desktop `BotRoutinesSection` degrades cleanly to v1 modes on older servers. |
| One-time completion | When a `once` routine's scheduled slot fires or expires past its catch-up/missed window, the scheduler disables it automatically (`enabled = false`, `nextRunAt = null`). On desktop, `pausedAt = null` with `enabled = false` distinguishes **Completed** from **Paused** without a SQLite schema migration. |
| Frequency guard | Plain/constrained `interval` keeps the 15-minute minimum (`FLEET_ROUTINE_LIMITS.intervalMinMinutes`). `cron` enforces a minimum 15-minute spacing between any two consecutive runs (same-day and midnight wrap). Fixed-time lists (`weekly`, `every_days`, `monthly`) allow up to 24 unique `HH:MM` entries per day. |
| Tool schema portability | `routine_propose` replaces `z.discriminatedUnion` with a single flat `z.object` for `schedule` with explicit `.describe()` on every field, ensuring full schema visibility across Anthropic, OpenAI, Gemini/Antigravity, Codex, Copilot, and Cursor. Bot MCP tools keep their flat parameter layout and extend it additively. |
| Zero external cron deps | `@maestrly/bot-fleet-protocol` implements a focused, zero-dependency 5-field POSIX/Vixie cron parser and evaluator (`src/cron.ts`), keeping the package browser-safe and lightweight. |

## Architecture

### 1. Protocol Schemas & Limits (`packages/bot-fleet-protocol`)

#### Constants (`src/constants.ts`)

- Add `FLEET_ROUTINE_SCHEDULES_V2_FEATURE = 'routine-schedules-v2'` (gateway `moreFeatures` flag).
- Extend `FLEET_ROUTINE_LIMITS`:
  - `intervalMinMinutes: 15`
  - `intervalMaxMinutes: 1440`
  - `botCreatedMax: 10`
  - `fixedTimesMax: 24`
  - `everyDaysMin: 1`
  - `everyDaysMax: 365`
  - `cronMaxLength: 120`

#### Schedule Union (`src/domain.ts`)

`fleetRoutineScheduleSchema` becomes a discriminated union over `kind` with six variants:

1. **`weekly`** (v1-compatible):
   ```ts
   {
     kind: 'weekly',
     time: 'HH:MM',               // Canonical primary time (times[0] when times is present)
     times?: ['HH:MM', ...],      // Optional sorted unique 1..24 times; omitted when only 1 time
     days: number[],              // Unique ISO weekdays 1..7; [] = every day
     timezone: string,            // IANA time zone (1..64 chars)
   }
   ```
   Constraint: if `times` is provided, `times` must include `time`.

2. **`interval`** (v1-compatible):
   ```ts
   {
     kind: 'interval',
     everyMinutes: number,        // Integer 15..1440
     days?: number[],             // Optional unique ISO weekdays 1..7; [] or omitted = every day
     window?: {                   // Optional local time window [start, end] inclusive; start !== end
       start: 'HH:MM',
       end: 'HH:MM',
     },
     timezone?: string,           // Required when days is non-empty or window is set
   }
   ```
   Plain 24/7 intervals omit `days`, `window`, and `timezone`.

3. **`once`** (new):
   ```ts
   {
     kind: 'once',
     date: 'YYYY-MM-DD',          // Real calendar date (rejects e.g. 2026-02-30)
     time: 'HH:MM',
     timezone: string,
   }
   ```

4. **`every_days`** (new):
   ```ts
   {
     kind: 'every_days',
     everyDays: number,           // Integer 1..365
     startDate: 'YYYY-MM-DD',     // Anchor calendar date in timezone (day 0 of cycle)
     time: 'HH:MM',
     times?: ['HH:MM', ...],
     timezone: string,
   }
   ```

5. **`monthly`** (new):
   ```ts
   {
     kind: 'monthly',
     daysOfMonth?: number[],      // Unique integers in 1..31 or -1 (last day of month); mutually exclusive with weekday
     weekday?: {
       ordinal: 1 | 2 | 3 | 4 | -1, // 1st..4th or last (-1)
       day: number,               // ISO weekday 1..7
     },
     months?: number[],           // Optional unique months 1..12; [] or omitted = every month (enables quarterly/annual)
     time: 'HH:MM',
     times?: ['HH:MM', ...],
     timezone: string,
   }
   ```
   Constraints: exactly one of `daysOfMonth` or `weekday`; if both `daysOfMonth` and `months` are restricted, at least
   one `(month, day)` pair must exist on the Gregorian calendar (rejects e.g. February 30/31 only).

6. **`cron`** (new):
   ```ts
   {
     kind: 'cron',
     expression: string,          // Trimmed 5-field POSIX cron, 9..120 chars
     timezone: string,
   }
   ```

`fleetBackupScheduleSchema` uses `fleetBackupWeeklyScheduleSchema` (without `times`) and the backup interval variant so
backup schedules remain strictly v1.

#### Cron Engine (`src/cron.ts`)

- Parses 5 whitespace-separated fields: `minute hour day-of-month month day-of-week`.
- Supports `*`, `*/step`, single values, ranges `a-b`, stepped ranges `a-b/step`, stepped starts `a/step`, comma lists,
  named months (`JAN`–`DEC`), and named weekdays (`SUN`–`SAT`, with both `0` and `7` representing Sunday; ranges like
  `5-7` map to Fri–Sun).
- Rejects unsupported syntax (`@reboot`, 6/7-field expressions, `?`, `L`, `W`, `#`) with descriptive error messages.
- Applies standard Vixie cron semantics: when both `day-of-month` and `day-of-week` are restricted (neither is `*`), a
  date matches if **either** matches; otherwise both must match.
- Rejects expressions that can never match a calendar date (e.g. `0 9 31 2 *`).
- Enforces `FLEET_ROUTINE_LIMITS.intervalMinMinutes` (15 min) minimum gap:
  - Builds sorted daily slots `h * 60 + m` across `hours × minutes`.
  - Rejects any adjacent pair within a day with gap `< 15`.
  - If adjacent calendar days can both match, also rejects midnight wraparound `(1440 - lastSlot) + firstSlot < 15`.

#### Schedule Math & Helpers (`src/schedule.ts`)

- Shared DST resolver `resolveLocalDateTime(fmt, year, month, day, hour, minute): number`:
  - Matches existing `nextWeeklyRun` semantics: spring-forward gap resolves to the first valid local minute after the
    gap; fall-back overlap resolves to the first occurrence.
- `nextRun` TypeScript overloads:
  - `nextRun(schedule: FleetBackupSchedule, after: Date): string`
  - `nextRun(schedule: FleetRoutineSchedule, after: Date): string | null`
- Per-kind evaluation:
  - **`weekly`**: Checks each matching day over `dayOffset = 0..7`, evaluating all sorted `routineScheduleTimes(schedule)`
    and returning the earliest resolved instant `> after.getTime()`.
  - **`interval` (unconstrained)**: `after + everyMinutes * 60_000` (unchanged).
  - **`interval` (constrained by `days` and/or `window`)**:
    - Daytime (`start < end`, or omitted window = `00:00..23:59`): on each matching local day (`dayOffset = 0..7`), slots
      anchor at `start + k * everyMinutes <= end`.
    - Overnight (`start > end`): each matching local day `D` (`dayOffset = -1..7`) opens a window from `D start` through
      `D+1 end`, anchored at `D start + k * everyMinutes <= span`. Starting at `dayOffset = -1` catches active overnight
      windows that began the previous evening.
  - **`once`**: Resolves `(date, time)` in `timezone`. Returns its ISO string if `> after.getTime()`, otherwise `null`.
  - **`every_days`**: Computes calendar day number difference from `startDate` in `timezone`, advances to the first cycle
    day `>= today`, scans all sorted `times`, and if all passed advances by `everyDays`.
  - **`monthly`**: Walks months forward (up to 97 months to span leap-year boundaries). Resolves `-1` to `daysInMonth`,
    skips numeric days `> daysInMonth`, or computes the `1st..4th` / `last` ISO weekday of the month, then scans sorted
    `times` on matching days.
  - **`cron`**: Walks local dates forward (up to 8 years) matching Vixie cron month/dom/dow rules, evaluating sorted
    `(hour, minute)` pairs through `resolveLocalDateTime`, returning the first instant `> after.getTime()`.
- `upcomingRuns(schedule, after, count, first)`: stops early when `nextRun` returns `null` (so `once` yields 1 date
  when upcoming and 0 when past).
- Exported helpers: `isValidCalendarDate`, `routineScheduleTimes`, `isConstrainedInterval`, `isScheduleV2`,
  `validateRoutineSchedule(schedule, { now? })`, `parseCronExpression`, `validateCronExpression`.

### 2. Local & Remote-Host Routines (`apps/desktop/src/main/routines/`)

- **`apps/desktop/src/shared/routines.ts`**:
  - `routineScheduleSchema` wraps `fleetRoutineScheduleSchema` with `validateRoutineSchedule(schedule)` (validates IANA
    timezone, calendar dates, cron syntax, and 15-min cron spacing; does not reject historical `once` dates on parse so
    completed routines and old proposals remain readable).
- **`store.ts`**:
  - `computeNextRunAt(schedule, afterMs): number | null`.
  - `createRoutine`: rejects `once` schedules where `computeNextRunAt(schedule, now) === null`.
  - `updateRoutine`: when `existing.enabled && scheduleChanged`, rejects `once` schedules in the past. Editing metadata
    (e.g. title/instruction) of an already-disabled completed `once` routine remains allowed.
  - `setRoutineEnabled(id, true)`: rejects `once` schedules in the past with a clear error message.
  - `completeOneTimeRoutine(id, now)`: sets `enabled = 0, paused_at = NULL, next_run_at = NULL, updated_at = now` and
    emits `routinesChanged`. No SQLite migration is needed; `!enabled && schedule.kind === 'once' && pausedAt === null`
    unambiguously identifies a completed one-time routine.
- **`scheduler.ts`**:
  - `collectDueSlots`:
    - `once` → `firstDueAt <= now ? [firstDueAt] : []`.
    - Unconstrained `interval` → O(1) `firstDueAt + i * stepMs` (unchanged).
    - All other kinds (`weekly`, constrained `interval`, `every_days`, `monthly`, `cron`) → `nextRun` iteration with
      lookback cap and `null` guard.
  - `decideTick`: returns `{ decision, nextRunAt, disableAfterTick }`.
    - For `once`, `nextRunAt = null` and `disableAfterTick = true` whenever the due slot fires (`on-time` or `catchup`)
      or is skipped (`skip` policy, past catch-up window, or `skipped_busy`).
    - For unconstrained `interval`, retains the exact O(1) cadence calculation (`newest + k * stepMs`).
    - For all other kinds, uses `nextRun(routine.schedule, new Date(now))`.
  - `tick()`: calls `completeOneTimeRoutine(routine.id, currentNow)` when `disableAfterTick` is true, and invokes
    optional `deps.onRoutineDisabled?.()` so background tray / remote health state updates immediately.
  - Manual `routines:runNow` does not alter `enabled` or `nextRunAt`.

### 3. Bot Gateway (`apps/bot-gateway`)

- **`src/routes/public.ts`**: Add `FLEET_ROUTINE_SCHEDULES_V2_FEATURE` to `/v1/meta` `moreFeatures`.
- **`src/routines.ts`**:
  - `nextRun` wrapper preserves overload (`FleetBackupSchedule -> string`, `FleetRoutineSchedule -> string | null`) and
    wraps errors in `GatewayError('INVALID_REQUEST', ...)`.
  - `create` and `patch`: validate with `validateRoutineSchedule`, and reject enabled `once` routines whose target time
    is not in the future (`INVALID_REQUEST`).
  - `reschedule(botId)` (unarchive): if `nextRun` returns `null` for an enabled `once` routine, save it disabled
    (`enabled: false, nextRunAt: null`).
  - `fire(routine, scheduled)`:
    - Computes `nextRunAt` using `nextRun`.
    - For unconstrained `interval` with `Date.parse(nextRunAt) <= this.now()`, keeps exact O(1) interval skip.
    - For calendar/constrained schedules with `Date.parse(nextRunAt) <= this.now()`, advances directly to
      `nextRun(routine.schedule, new Date(this.now()))` so long offline gaps record one `skipped_missed` instead of
      looping over every missed slot.
    - When `scheduled && routine.schedule.kind === 'once'`, sets `enabled: false` and `nextRunAt: null`. Manual runs
      (`scheduled === false`) leave a future `once` routine enabled with its scheduled `nextRunAt`.
- **`src/lifecycle.ts`**: On bot-move import, disable restored `once` routines whose `nextRun` is `null`.

### 4. Agent Tools

- **Chat `routine_propose` (`apps/desktop/src/main/chat/tools/routine-propose.ts`)**:
  - Single flat `schedule` `z.object` with `kind: z.enum(['once', 'weekly', 'interval', 'every_days', 'monthly', 'cron'])`
    and documented optional fields (`date`, `time`, `times`, `days`, `every_minutes`, `window_start`, `window_end`,
    `every_days`, `start_date`, `days_of_month`, `monthly_weekday`, `months`, `expression`, `timezone`).
  - Rejects extraneous fields for the chosen `kind`, normalizes `times` (sorted unique; sets `time = times[0]`; omits
    `times` if single), defaults `timezone` to owner/host timezone when needed, defaults `start_date` to today in
    `timezone` for `every_days`, and verifies `once` is in the future.
  - 100% backward-compatible with existing `weekly` and `interval` tool calls.
- **Bot MCP `bot_routines_create` & `bot_routines_update` (`apps/desktop/src/main/mcp/tools/bot-instance.ts`)**:
  - Retains flat top-level arguments and adds optional `kind`, `date`, `times`, `windowStart`, `windowEnd`, `everyDays`,
    `startDate`, `daysOfMonth`, `monthlyWeekday`, `months`, `cron` with clear `.describe()` text.
  - Infers `kind` when omitted if unambiguous (`date -> once`, `everyMinutes -> interval`, `everyDays -> every_days`,
    `daysOfMonth`/`monthlyWeekday -> monthly`, `cron -> cron`, `time`/`times -> weekly`), and preserves error
    reporting (`"Give exactly one..."`) when conflicting schedule modes are mixed.

### 5. Desktop & Mobile UI

- **Shared schedule form model (`apps/desktop/src/renderer/lib/routines/schedule-form.ts`)**:
  - Unified `ScheduleFormState`, `scheduleFormFrom(schedule, fallbackTz)`, `scheduleFromForm(state)`, and
    `validateScheduleForm(state, now)` used by both `editor-form.ts` (chat routines) and `lib/fleet/forms.ts` (bot
    routines).
- **Reusable `ScheduleFields` component (`apps/desktop/src/renderer/components/routines/ScheduleFields.tsx`)**:
  - Renders the 6-mode selector (3×2 grid on desktop, responsive single/two-column on narrow viewports) and mode-specific
    controls:
    - `weekly`: multi-time chip list + `HH:MM` picker + Add button, ISO weekday pills, timezone `SearchSelect`.
    - `interval`: value + minutes/hours `Select`, optional "Restrict to days or hours" toggle revealing weekday pills,
      `start`/`end` time inputs, and timezone `SearchSelect`.
    - `once`: date input, time input, timezone `SearchSelect`, note that it auto-disables after running.
    - `every_days`: N days input, start date input, multi-time picker, timezone `SearchSelect`.
    - `monthly`: "Day of month" (1–31 picker + "Last day of month" toggle) vs "Weekday" (ordinal `1st..4th/Last` + ISO
      weekday), optional months filter (all or chosen `Jan..Dec`), multi-time picker, timezone `SearchSelect`.
    - `cron`: monospace 5-field expression input, field guide caption, timezone `SearchSelect`.
  - Shows live **Next runs** preview (`upcomingRunDates(schedule, 3)`) for all valid schedules.
  - Accepts `allowV2?: boolean` (default `true`): `BotRoutinesSection` passes
    `fleet.state.connection.features.includes(FLEET_ROUTINE_SCHEDULES_V2_FEATURE)` and displays an update-server note
    when `false`.
- **Display components**:
  - `schedule-text.ts`: exhaustive `scheduleSummary`, `scheduleBigTime`, `scheduleUnitLabel`, `scheduleKindLabel`,
    `scheduleTimeZone`, `isRoutineCompleted`.
  - `timeline.ts`: handles `nextRun` returning `string | null`, omits paused overlay for completed `once` routines.
  - `RoutineDetailView.tsx`, `RoutinesSidebarPanel.tsx`, `RoutineTimeline.tsx`, `RoutineProposalCard.tsx`,
    `BotRoutinesSection.tsx`, `BotConversation.tsx`: replace `kind === 'weekly'` ternaries with exhaustive helpers;
    render **Completed** badge/status for finished `once` routines; when toggling a completed/expired `once` routine on
    from `RoutineDetailView` or `BotRoutinesSection`, open the editor so the user can pick a new future date.
- **Mobile (`apps/mobile`)**:
  - Update `apps/mobile/src/fleet/format.ts` (`formatSchedule`) and `apps/mobile/src/i18n/catalogs.ts` (`en` and `pt-BR`)
    to format all six schedule kinds (including multi-time `weekly` and constrained `interval`).
- **i18n & Docs**:
  - Complete `en` and `pt-BR` catalogs in `apps/desktop/src/shared/i18n/{en,pt-BR}/{routines,fleet}.ts`.
  - Update `docs/routines.md` to describe all six schedule modes and one-time auto-completion.

## Verification Strategy

- Unit tests in `packages/bot-fleet-protocol`: schema validation (valid + invalid + v1 round-trip + backup isolation),
  `cron.ts` parsing/Vixie OR/15-min min-gap/DST/leap-year tests, `schedule.ts` tests for all 6 kinds including
  multi-time `weekly`, daytime & overnight constrained `interval`, `once` future/past, `every_days`, `monthly`
  (days, `-1` last day, ordinals, quarterly/annual months), and `upcomingRuns`.
- Unit tests in `apps/bot-gateway`: `/v1/meta` `moreFeatures` includes `routine-schedules-v2` (and legacy `features`
  stays `<= 20`), `Routines` CRUD validation, `once` auto-disable on fire/skip/unarchive, manual run preserving future
  `once`, constrained interval & multi-time & monthly & cron scheduling ticks.
- Unit tests in `apps/desktop`: `routines-scheduler.test.ts` (`once` completion, constrained interval due-slot
  collection, multi-time/monthly/cron ticks), `routines-store.test.ts` (`completeOneTimeRoutine`, past `once` rejection),
  `routines-tools.test.ts` (flat `routine_propose` schema JSON export + all 6 kinds), `fleet-instance-tools-routines.test.ts`
  (extended bot MCP parameters + backward compatibility), `routines-ui-helpers.test.ts`, `routines-editor.test.ts`, and
  fleet form tests.
- Unit tests in `apps/mobile`: `apps/mobile/test/format.test.ts` for all 6 kinds in `en` and `pt-BR`.
- Full monorepo verification: `npm run check`, `npm run test:policy`, `npm run test:docs`.
