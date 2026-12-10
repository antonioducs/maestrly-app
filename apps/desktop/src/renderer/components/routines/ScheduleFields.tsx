import { useId, useMemo, useRef, type KeyboardEvent } from 'react'
import { useTranslation } from 'react-i18next'
import { Plus, X } from 'lucide-react'
import { FLEET_ROUTINE_LIMITS } from '@maestrly/bot-fleet-protocol'
import { ChoiceMark } from '@/components/fleet/ChoiceMark'
import { SearchSelect, type SearchOption } from '@/components/ui/search-select'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { formatHHMM, formatUpcomingDay } from '@/lib/routines/relative-time'
import {
  systemTimeZone,
  validateScheduleForm,
  type MonthlyOrdinal,
  type ScheduleFormState,
  type ScheduleMode,
} from '@/lib/routines/schedule-form'
import { upcomingRunDates, type RoutineTranslator } from '@/lib/routines/schedule-text'
import { cn } from '@/lib/utils'

const ISO_DAYS = [1, 2, 3, 4, 5, 6, 7] as const
const MONTH_NUMBERS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12] as const
const MONTH_DAYS = Array.from({ length: 31 }, (_, i) => i + 1)
const ORDINALS: readonly MonthlyOrdinal[] = [1, 2, 3, 4, -1]
const ALL_MODES: readonly ScheduleMode[] = ['weekly', 'interval', 'once', 'every_days', 'monthly', 'cron']
const V1_MODES: readonly ScheduleMode[] = ['weekly', 'interval']

const MODE_LABEL_KEY: Record<ScheduleMode, string> = {
  weekly: 'editor.weekly',
  interval: 'editor.interval',
  once: 'editor.once',
  every_days: 'editor.everyDays',
  monthly: 'editor.monthly',
  cron: 'editor.cron',
}

const inputClass =
  'w-full rounded-[8px] border border-border-strong bg-white/[0.03] px-2.5 py-2 text-[13px] text-foreground placeholder:text-[rgba(154,149,140,0.58)] focus:border-[rgba(237,234,227,0.45)] focus:outline-none aria-[invalid=true]:border-[var(--artifact-err)]'

function nextSuggestedTime(existing: readonly string[]): string {
  const taken = new Set(existing)
  for (const preset of ['09:00', '12:00', '14:00', '18:00', '20:00', '08:00']) {
    if (!taken.has(preset)) return preset
  }
  const last = existing[existing.length - 1] ?? '08:00'
  const [h, m] = last.split(':').map(Number)
  const baseMin = Number.isFinite(h) && Number.isFinite(m) ? h * 60 + m : 480
  for (let offset = 60; offset < 1440; offset += 30) {
    const total = (baseMin + offset) % 1440
    const hh = String(Math.floor(total / 60)).padStart(2, '0')
    const mm = String(total % 60).padStart(2, '0')
    const candidate = `${hh}:${mm}`
    if (!taken.has(candidate)) return candidate
  }
  return '12:00'
}

function FixedTimesPicker({
  id,
  times,
  invalid,
  allowMultiple,
  onChange,
  t,
}: {
  id: string
  times: readonly string[]
  invalid: boolean
  allowMultiple: boolean
  onChange: (nextTimes: string[]) => void
  t: RoutineTranslator
}) {
  const list = times.length > 0 ? times : ['08:00']
  const canAdd = allowMultiple && list.length < FLEET_ROUTINE_LIMITS.fixedTimesMax

  const updateAt = (index: number, value: string) => {
    const next = list.map((item, idx) => (idx === index ? value : item))
    onChange(next)
  }

  const removeAt = (index: number) => {
    if (list.length <= 1) return
    onChange(list.filter((_, idx) => idx !== index))
  }

  const addTime = () => {
    if (!canAdd) return
    onChange([...list, nextSuggestedTime(list)])
  }

  return (
    <div className="grid content-start gap-[5px]">
      <label htmlFor={id} className="text-[12.5px] font-medium text-foreground/78">
        {list.length > 1 ? t('editor.timesLabel') : t('editor.timeLabel')}
      </label>
      <div className="flex flex-wrap items-center gap-1.5">
        {list.map((value, index) => (
          <div key={index} className="inline-flex items-center gap-1">
            <input
              id={index === 0 ? id : undefined}
              type="time"
              value={value}
              onChange={(e) => updateAt(index, e.target.value)}
              aria-invalid={invalid ? 'true' : undefined}
              className={cn(inputClass, 'h-[34px] w-[112px] font-mono tabular-nums')}
            />
            {list.length > 1 && (
              <button
                type="button"
                aria-label={t('editor.removeTimeAria', { time: value })}
                onClick={() => removeAt(index)}
                className="grid size-7 place-items-center rounded-[7px] border border-border text-muted-foreground transition-colors hover:border-border-strong hover:text-foreground"
              >
                <X aria-hidden="true" className="size-3.5" />
              </button>
            )}
          </div>
        ))}
        {canAdd && (
          <button
            type="button"
            onClick={addTime}
            className="inline-flex h-[34px] items-center gap-1 rounded-[8px] border border-dashed border-border-strong px-2.5 text-[12px] text-muted-foreground transition-colors hover:bg-white/[0.04] hover:text-foreground"
          >
            <Plus aria-hidden="true" className="size-3.5" />
            <span>{t('editor.addTime')}</span>
          </button>
        )}
      </div>
      {allowMultiple && <span className="text-[11.5px] text-[rgba(154,149,140,0.58)]">{t('editor.timesHint')}</span>}
    </div>
  )
}

export interface ScheduleFieldsProps {
  value: ScheduleFormState
  onChange: (updater: (prev: ScheduleFormState) => ScheduleFormState) => void
  timezoneOptions: SearchOption[]
  invalidField?: string | null
  allowV2?: boolean
  showPreview?: boolean
}

export function ScheduleFields({
  value,
  onChange,
  timezoneOptions,
  invalidField = null,
  allowV2 = true,
  showPreview = true,
}: ScheduleFieldsProps) {
  const { t } = useTranslation('routines')
  const tr: RoutineTranslator = (key, opts) => String(t(key as never, opts as never))

  const timeInputId = useId()
  const dateInputId = useId()
  const everyInputId = useId()
  const unitInputId = useId()
  const windowStartId = useId()
  const windowEndId = useId()
  const everyDaysId = useId()
  const startDateId = useId()
  const cronInputId = useId()

  const modes = allowV2 ? ALL_MODES : V1_MODES
  const modeRadios = useRef<Array<HTMLButtonElement | null>>([])

  const onModeKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    const delta =
      event.key === 'ArrowRight' || event.key === 'ArrowDown'
        ? 1
        : event.key === 'ArrowLeft' || event.key === 'ArrowUp'
          ? -1
          : 0
    if (!delta) return
    event.preventDefault()
    const nextIndex = (index + delta + modes.length) % modes.length
    const nextMode = modes[nextIndex]
    if (!nextMode) return
    onChange((prev) => ({ ...prev, mode: nextMode }))
    modeRadios.current[nextIndex]?.focus()
  }

  const previewDates = useMemo(() => {
    if (!showPreview) return []
    const checked = validateScheduleForm(value)
    if (!checked.ok) return []
    return upcomingRunDates(checked.schedule, value.mode === 'once' ? 1 : 4)
  }, [showPreview, value])

  const setTimes = (nextTimes: string[]) => {
    onChange((prev) => ({ ...prev, times: nextTimes, time: nextTimes[0] ?? prev.time }))
  }

  const toggleDay = (day: number) => {
    onChange((prev) => ({
      ...prev,
      days: prev.days.includes(day)
        ? prev.days.filter((d) => d !== day)
        : [...prev.days, day].sort((a, b) => a - b),
    }))
  }

  const toggleMonthDay = (day: number) => {
    onChange((prev) => ({
      ...prev,
      daysOfMonth: prev.daysOfMonth.includes(day)
        ? prev.daysOfMonth.filter((d) => d !== day)
        : [...prev.daysOfMonth, day].sort((a, b) => (a === -1 ? 1 : b === -1 ? -1 : a - b)),
    }))
  }

  const toggleMonth = (month: number) => {
    onChange((prev) => ({
      ...prev,
      months: prev.months.includes(month)
        ? prev.months.filter((m) => m !== month)
        : [...prev.months, month].sort((a, b) => a - b),
    }))
  }

  const timezoneField = (
    <div className="grid content-start gap-[5px]">
      <span className="text-[12.5px] font-medium text-foreground/78">{t('editor.timezoneLabel')}</span>
      <SearchSelect
        value={value.timezone}
        options={timezoneOptions}
        onChange={(tz) => onChange((prev) => ({ ...prev, timezone: tz ?? systemTimeZone() }))}
        invalid={invalidField === 'timezone'}
        ariaLabel={t('editor.timezoneLabel')}
        avoidOverflow
      />
    </div>
  )

  return (
    <div className="grid gap-3">
      <fieldset className="m-0 grid gap-1.5 border-0 p-0">
        <legend className="mb-1.5 text-[12.5px] font-medium text-foreground/78">{t('editor.scheduleLegend')}</legend>
        <div
          className={allowV2 ? 'routine-seg-modes' : 'routine-seg'}
          role="radiogroup"
          aria-label={t('editor.scheduleLegend')}
        >
          {modes.map((mode, index) => (
            <button
              key={mode}
              ref={(el) => {
                modeRadios.current[index] = el
              }}
              type="button"
              role="radio"
              aria-checked={value.mode === mode}
              tabIndex={value.mode === mode ? 0 : -1}
              onClick={() => onChange((prev) => ({ ...prev, mode }))}
              onKeyDown={(event) => onModeKeyDown(event, index)}
              className="routine-choice"
            >
              <span>{t(MODE_LABEL_KEY[mode] as never)}</span>
              <ChoiceMark selected={value.mode === mode} />
            </button>
          ))}
        </div>
        {!allowV2 && (
          <span className="text-[11.5px] text-[rgba(154,149,140,0.58)]">{t('editor.v2ServerUpdateNote')}</span>
        )}
      </fieldset>

      {value.mode === 'weekly' && (
        <>
          <div className="grid gap-2.5">
            <FixedTimesPicker
              id={timeInputId}
              times={value.times}
              invalid={invalidField === 'time'}
              allowMultiple={allowV2}
              onChange={setTimes}
              t={tr}
            />
            {timezoneField}
          </div>

          <fieldset className="m-0 grid gap-1.5 border-0 p-0">
            <legend className="mb-1.5 text-[12.5px] font-medium text-foreground/78">{t('editor.daysLegend')}</legend>
            <div className="flex flex-wrap gap-1">
              {ISO_DAYS.map((day) => (
                <button
                  key={day}
                  type="button"
                  aria-pressed={value.days.includes(day)}
                  onClick={() => toggleDay(day)}
                  className={cn(
                    'h-7 min-w-[42px] rounded-[7px] border px-2 text-[12px] transition-colors',
                    value.days.includes(day)
                      ? 'border-[rgba(237,234,227,0.5)] bg-[rgba(237,234,227,0.1)] text-foreground'
                      : 'border-border text-muted-foreground hover:border-border-strong hover:text-foreground'
                  )}
                >
                  {t(`schedule.daysShort.${day}` as never)}
                </button>
              ))}
            </div>
            <span className="text-[11.5px] text-[rgba(154,149,140,0.58)]">{t('editor.daysHint')}</span>
          </fieldset>
        </>
      )}

      {value.mode === 'interval' && (
        <div className="grid gap-2.5">
          <div className="grid grid-cols-2 gap-2.5 max-[560px]:grid-cols-1">
            <div className="grid content-start gap-[5px]">
              <label htmlFor={everyInputId} className="text-[12.5px] font-medium text-foreground/78">
                {t('editor.everyLabel')}
              </label>
              <input
                id={everyInputId}
                type="number"
                min={1}
                value={value.everyValue}
                onChange={(e) => onChange((prev) => ({ ...prev, everyValue: e.target.value }))}
                aria-invalid={invalidField === 'every' ? 'true' : undefined}
                className={cn(inputClass, 'h-[34px] font-mono tabular-nums')}
              />
            </div>
            <div className="grid content-start gap-[5px]">
              <label htmlFor={unitInputId} className="text-[12.5px] font-medium text-foreground/78">
                {t('editor.unitLabel')}
              </label>
              <Select
                value={value.everyUnit}
                onValueChange={(unit) =>
                  onChange((prev) => ({ ...prev, everyUnit: unit as 'minutes' | 'hours' }))
                }
              >
                <SelectTrigger id={unitInputId} className={cn(inputClass, 'h-[34px] shadow-none')}>
                  <SelectValue>
                    {value.everyUnit === 'hours' ? t('editor.unitHours') : t('editor.unitMinutes')}
                  </SelectValue>
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="minutes" className="text-[13px]">
                    {t('editor.unitMinutes')}
                  </SelectItem>
                  <SelectItem value="hours" className="text-[13px]">
                    {t('editor.unitHours')}
                  </SelectItem>
                </SelectContent>
              </Select>
            </div>
          </div>
          <span className="text-[11.5px] text-[rgba(154,149,140,0.58)]">{t('editor.intervalHint')}</span>

          {allowV2 && (
            <div className="grid gap-2.5 rounded-[9px] border border-border bg-white/[0.02] p-3">
              <label className="flex cursor-pointer items-center gap-2 text-[12.5px] font-medium text-foreground/85">
                <input
                  type="checkbox"
                  checked={value.intervalRestricted}
                  onChange={(e) =>
                    onChange((prev) => ({
                      ...prev,
                      intervalRestricted: e.target.checked,
                      intervalUseWindow: e.target.checked ? prev.intervalUseWindow || prev.days.length === 0 : false,
                    }))
                  }
                  className="size-3.5 accent-foreground"
                />
                <span>{t('editor.intervalRestrictToggle')}</span>
              </label>

              {value.intervalRestricted && (
                <>
                  <fieldset className="m-0 grid gap-1.5 border-0 p-0">
                    <legend className="mb-1 text-[12px] font-medium text-foreground/78">{t('editor.daysLegend')}</legend>
                    <div className="flex flex-wrap gap-1">
                      {ISO_DAYS.map((day) => (
                        <button
                          key={day}
                          type="button"
                          aria-pressed={value.days.includes(day)}
                          onClick={() => toggleDay(day)}
                          className={cn(
                            'h-7 min-w-[42px] rounded-[7px] border px-2 text-[12px] transition-colors',
                            value.days.includes(day)
                              ? 'border-[rgba(237,234,227,0.5)] bg-[rgba(237,234,227,0.1)] text-foreground'
                              : 'border-border text-muted-foreground hover:border-border-strong hover:text-foreground'
                          )}
                        >
                          {t(`schedule.daysShort.${day}` as never)}
                        </button>
                      ))}
                    </div>
                  </fieldset>

                  <label className="flex cursor-pointer items-center gap-2 text-[12px] text-foreground/80">
                    <input
                      type="checkbox"
                      checked={value.intervalUseWindow}
                      onChange={(e) => onChange((prev) => ({ ...prev, intervalUseWindow: e.target.checked }))}
                      className="size-3.5 accent-foreground"
                    />
                    <span>{t('editor.intervalWindowToggle')}</span>
                  </label>

                  {value.intervalUseWindow && (
                    <div className="grid gap-1.5">
                      <div className="grid grid-cols-2 gap-2.5 max-[560px]:grid-cols-1">
                        <div className="grid content-start gap-[5px]">
                          <label htmlFor={windowStartId} className="text-[12px] font-medium text-foreground/78">
                            {t('editor.windowStartLabel')}
                          </label>
                          <input
                            id={windowStartId}
                            type="time"
                            value={value.windowStart}
                            onChange={(e) => onChange((prev) => ({ ...prev, windowStart: e.target.value }))}
                            aria-invalid={invalidField === 'window' ? 'true' : undefined}
                            className={cn(inputClass, 'h-[34px] font-mono tabular-nums')}
                          />
                        </div>
                        <div className="grid content-start gap-[5px]">
                          <label htmlFor={windowEndId} className="text-[12px] font-medium text-foreground/78">
                            {t('editor.windowEndLabel')}
                          </label>
                          <input
                            id={windowEndId}
                            type="time"
                            value={value.windowEnd}
                            onChange={(e) => onChange((prev) => ({ ...prev, windowEnd: e.target.value }))}
                            aria-invalid={invalidField === 'window' ? 'true' : undefined}
                            className={cn(inputClass, 'h-[34px] font-mono tabular-nums')}
                          />
                        </div>
                      </div>
                      <span className="text-[11.5px] text-[rgba(154,149,140,0.58)]">{t('editor.windowHint')}</span>
                    </div>
                  )}

                  {timezoneField}
                </>
              )}
            </div>
          )}
        </div>
      )}

      {value.mode === 'once' && (
        <div className="grid gap-2.5">
          <div className="grid grid-cols-2 gap-2.5 max-[560px]:grid-cols-1">
            <div className="grid content-start gap-[5px]">
              <label htmlFor={dateInputId} className="text-[12.5px] font-medium text-foreground/78">
                {t('editor.dateLabel')}
              </label>
              <input
                id={dateInputId}
                type="date"
                value={value.onceDate}
                onChange={(e) => onChange((prev) => ({ ...prev, onceDate: e.target.value }))}
                aria-invalid={invalidField === 'date' ? 'true' : undefined}
                className={cn(inputClass, 'h-[34px] font-mono tabular-nums')}
              />
            </div>
            <div className="grid content-start gap-[5px]">
              <label htmlFor={timeInputId} className="text-[12.5px] font-medium text-foreground/78">
                {t('editor.timeLabel')}
              </label>
              <input
                id={timeInputId}
                type="time"
                value={value.onceTime}
                onChange={(e) =>
                  onChange((prev) => ({ ...prev, onceTime: e.target.value, time: e.target.value }))
                }
                aria-invalid={invalidField === 'time' ? 'true' : undefined}
                className={cn(inputClass, 'h-[34px] font-mono tabular-nums')}
              />
            </div>
          </div>
          {timezoneField}
          <span className="text-[11.5px] text-[rgba(154,149,140,0.58)]">{t('editor.onceHint')}</span>
        </div>
      )}

      {value.mode === 'every_days' && (
        <div className="grid gap-2.5">
          <div className="grid grid-cols-2 gap-2.5 max-[560px]:grid-cols-1">
            <div className="grid content-start gap-[5px]">
              <label htmlFor={everyDaysId} className="text-[12.5px] font-medium text-foreground/78">
                {t('editor.everyDaysLabel')}
              </label>
              <input
                id={everyDaysId}
                type="number"
                min={FLEET_ROUTINE_LIMITS.everyDaysMin}
                max={FLEET_ROUTINE_LIMITS.everyDaysMax}
                value={value.everyDays}
                onChange={(e) => onChange((prev) => ({ ...prev, everyDays: e.target.value }))}
                aria-invalid={invalidField === 'everyDays' ? 'true' : undefined}
                className={cn(inputClass, 'h-[34px] font-mono tabular-nums')}
              />
            </div>
            <div className="grid content-start gap-[5px]">
              <label htmlFor={startDateId} className="text-[12.5px] font-medium text-foreground/78">
                {t('editor.startDateLabel')}
              </label>
              <input
                id={startDateId}
                type="date"
                value={value.startDate}
                onChange={(e) => onChange((prev) => ({ ...prev, startDate: e.target.value }))}
                aria-invalid={invalidField === 'date' ? 'true' : undefined}
                className={cn(inputClass, 'h-[34px] font-mono tabular-nums')}
              />
            </div>
          </div>
          <FixedTimesPicker
            id={timeInputId}
            times={value.times}
            invalid={invalidField === 'time'}
            allowMultiple={allowV2}
            onChange={setTimes}
            t={tr}
          />
          {timezoneField}
          <span className="text-[11.5px] text-[rgba(154,149,140,0.58)]">{t('editor.everyDaysHint')}</span>
        </div>
      )}

      {value.mode === 'monthly' && (
        <div className="grid gap-3">
          <fieldset className="m-0 grid gap-1.5 border-0 p-0">
            <legend className="mb-1 text-[12.5px] font-medium text-foreground/78">{t('editor.monthlyByLegend')}</legend>
            <div className="routine-seg" role="radiogroup" aria-label={t('editor.monthlyByLegend')}>
              {(['day', 'weekday'] as const).map((by) => (
                <button
                  key={by}
                  type="button"
                  role="radio"
                  aria-checked={value.monthlyBy === by}
                  onClick={() => onChange((prev) => ({ ...prev, monthlyBy: by }))}
                  className="routine-choice"
                >
                  <span>{t(by === 'day' ? 'editor.monthlyByDay' : 'editor.monthlyByWeekday')}</span>
                  <ChoiceMark selected={value.monthlyBy === by} />
                </button>
              ))}
            </div>
          </fieldset>

          {value.monthlyBy === 'day' ? (
            <fieldset className="m-0 grid gap-1.5 border-0 p-0">
              <legend className="mb-1 text-[12.5px] font-medium text-foreground/78">
                {t('editor.monthlyDaysLegend')}
              </legend>
              <div className="flex flex-wrap gap-1">
                {MONTH_DAYS.map((day) => (
                  <button
                    key={day}
                    type="button"
                    aria-pressed={value.daysOfMonth.includes(day)}
                    onClick={() => toggleMonthDay(day)}
                    className={cn(
                      'h-7 min-w-[32px] rounded-[7px] border px-1.5 font-mono text-[11.5px] tabular-nums transition-colors',
                      value.daysOfMonth.includes(day)
                        ? 'border-[rgba(237,234,227,0.5)] bg-[rgba(237,234,227,0.1)] text-foreground'
                        : 'border-border text-muted-foreground hover:border-border-strong hover:text-foreground'
                    )}
                  >
                    {day}
                  </button>
                ))}
                <button
                  type="button"
                  aria-pressed={value.daysOfMonth.includes(-1)}
                  onClick={() => toggleMonthDay(-1)}
                  className={cn(
                    'h-7 rounded-[7px] border px-2.5 text-[12px] transition-colors',
                    value.daysOfMonth.includes(-1)
                      ? 'border-[rgba(237,234,227,0.5)] bg-[rgba(237,234,227,0.1)] text-foreground'
                      : 'border-border text-muted-foreground hover:border-border-strong hover:text-foreground'
                  )}
                >
                  {t('editor.monthlyLastDayChip')}
                </button>
              </div>
              <span className="text-[11.5px] text-[rgba(154,149,140,0.58)]">{t('editor.monthlyDaysHint')}</span>
            </fieldset>
          ) : (
            <div className="grid grid-cols-2 gap-2.5 max-[560px]:grid-cols-1">
              <div className="grid content-start gap-[5px]">
                <span className="text-[12.5px] font-medium text-foreground/78">{t('editor.monthlyOrdinalLabel')}</span>
                <Select
                  value={String(value.monthlyOrdinal)}
                  onValueChange={(val) =>
                    onChange((prev) => ({ ...prev, monthlyOrdinal: Number(val) as MonthlyOrdinal }))
                  }
                >
                  <SelectTrigger className={cn(inputClass, 'h-[34px] shadow-none')}>
                    <SelectValue>{t(`schedule.ordinals.${value.monthlyOrdinal}` as never)}</SelectValue>
                  </SelectTrigger>
                  <SelectContent>
                    {ORDINALS.map((ord) => (
                      <SelectItem key={ord} value={String(ord)} className="text-[13px]">
                        {t(`schedule.ordinals.${ord}` as never)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="grid content-start gap-[5px]">
                <span className="text-[12.5px] font-medium text-foreground/78">{t('editor.monthlyWeekdayLabel')}</span>
                <Select
                  value={String(value.monthlyWeekday)}
                  onValueChange={(val) => onChange((prev) => ({ ...prev, monthlyWeekday: Number(val) }))}
                >
                  <SelectTrigger className={cn(inputClass, 'h-[34px] shadow-none')}>
                    <SelectValue>{t(`schedule.daysShort.${value.monthlyWeekday}` as never)}</SelectValue>
                  </SelectTrigger>
                  <SelectContent>
                    {ISO_DAYS.map((day) => (
                      <SelectItem key={day} value={String(day)} className="text-[13px]">
                        {t(`schedule.daysShort.${day}` as never)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            </div>
          )}

          <fieldset className="m-0 grid gap-1.5 border-0 p-0">
            <legend className="mb-1 text-[12.5px] font-medium text-foreground/78">
              {t('editor.monthlyMonthsLegend')}
            </legend>
            <div className="flex flex-wrap gap-1">
              {MONTH_NUMBERS.map((month) => (
                <button
                  key={month}
                  type="button"
                  aria-pressed={value.months.includes(month)}
                  onClick={() => toggleMonth(month)}
                  className={cn(
                    'h-7 min-w-[40px] rounded-[7px] border px-2 text-[12px] transition-colors',
                    value.months.includes(month)
                      ? 'border-[rgba(237,234,227,0.5)] bg-[rgba(237,234,227,0.1)] text-foreground'
                      : 'border-border text-muted-foreground hover:border-border-strong hover:text-foreground'
                  )}
                >
                  {t(`schedule.monthsShort.${month - 1}` as never)}
                </button>
              ))}
            </div>
            <span className="text-[11.5px] text-[rgba(154,149,140,0.58)]">{t('editor.monthlyMonthsHint')}</span>
          </fieldset>

          <FixedTimesPicker
            id={timeInputId}
            times={value.times}
            invalid={invalidField === 'time'}
            allowMultiple={allowV2}
            onChange={setTimes}
            t={tr}
          />
          {timezoneField}
        </div>
      )}

      {value.mode === 'cron' && (
        <div className="grid gap-2.5">
          <div className="grid content-start gap-[5px]">
            <label htmlFor={cronInputId} className="text-[12.5px] font-medium text-foreground/78">
              {t('editor.cronExpressionLabel')}
            </label>
            <input
              id={cronInputId}
              type="text"
              maxLength={FLEET_ROUTINE_LIMITS.cronMaxLength}
              value={value.cronExpression}
              onChange={(e) => onChange((prev) => ({ ...prev, cronExpression: e.target.value }))}
              aria-invalid={invalidField === 'cron' ? 'true' : undefined}
              placeholder={t('editor.cronPlaceholder')}
              className={cn(inputClass, 'h-[34px] font-mono tabular-nums')}
            />
            <span className="text-[11.5px] text-[rgba(154,149,140,0.58)]">{t('editor.cronHint')}</span>
          </div>
          {timezoneField}
        </div>
      )}

      {showPreview && (
        <div className="flex flex-wrap items-center gap-1 text-[11.5px] text-[rgba(154,149,140,0.58)]">
          <span>{t('editor.nextPreview')}</span>
          {previewDates.length === 0 ? (
            <span>—</span>
          ) : (
            previewDates.map((d) => {
              const ts = d.getTime()
              return (
                <span
                  key={ts}
                  className="inline-flex items-center rounded-[5px] bg-white/[0.06] px-[6px] py-[1px] font-mono text-[11px] text-foreground/85"
                >
                  {formatUpcomingDay(ts, Date.now(), tr)} {formatHHMM(ts)}
                </span>
              )
            })
          )}
        </div>
      )}
    </div>
  )
}
