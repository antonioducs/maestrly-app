import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { History, MoreHorizontal, Pencil, Play, Plus, Trash2 } from 'lucide-react'
import {
  FLEET_ROUTINE_SCHEDULES_V2_FEATURE,
  nextRun,
  type FleetBot,
  type FleetRoutine,
} from '@maestrly/bot-fleet-protocol'
import { Button } from '@/components/ui/button'
import { ConfirmDialog } from '@/components/ui/confirm-dialog'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Input } from '@/components/ui/input'
import { ScheduleFields } from '@/components/routines/ScheduleFields'
import { fleetErrorMessage, fleetErrorText } from '@/lib/fleet/errors'
import { useFleetInstaller } from '@/lib/fleet/use-fleet-installer'
import {
  applyScheduleFormState,
  ROUTINE_ACTIVITY_KINDS,
  routineFormFrom,
  routineSchedule,
  routineScheduleSummary,
  toScheduleFormState,
  validateRoutine,
  type RoutineForm,
} from '@/lib/fleet/forms'
import { defaultScheduleForm } from '@/lib/routines/schedule-form'
import type { FleetController } from '@/lib/fleet/use-fleet'
import { cn } from '@/lib/utils'
import { RoutineRunHistory } from './RoutineRunHistory'
import { SavesNowTag, SettingsSection } from './SettingsSection'
import { SettingsSwitch } from './SettingsSwitch'

const timezones = Intl.supportedValuesOf('timeZone').map((id) => ({ id, label: id.replaceAll('_', ' ') }))
const localZone = Intl.DateTimeFormat().resolvedOptions().timeZone
const emptyRoutine = (): RoutineForm => {
  const base = defaultScheduleForm(localZone)
  return {
    ...base,
    every: '30',
    everyUnit: 'minutes',
    time: '09:00',
    times: ['09:00'],
    title: '',
    prompt: '',
    enabled: true,
  }
}

function isBotRoutineCompleted(item: FleetRoutine): boolean {
  return !item.enabled && item.schedule.kind === 'once' && item.nextRunAt === null && item.lastRunAt !== null
}

/** A bot's routines: each change is saved at once, apart from the settings that wait for the save button. */
export function BotRoutinesSection({ bot, fleet, id }: { bot: FleetBot; fleet: FleetController; id: string }) {
  const serverId = fleet.serverId
  const { t, i18n } = useTranslation('fleet')
  const { status: installer } = useFleetInstaller()
  const [routines, setRoutines] = useState<FleetRoutine[]>([])
  const [routine, setRoutine] = useState<RoutineForm | null>(null)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [deleting, setDeleting] = useState<FleetRoutine | null>(null)
  const [historyOpen, setHistoryOpen] = useState<Record<string, boolean>>({})
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const supportsV2 = fleet.state.connection.features.includes(FLEET_ROUTINE_SCHEDULES_V2_FEATURE)
  const latestBotActivitySeq = fleet.state.activity.findLast((entry) => entry.botId === bot.id)?.seq ?? 0
  const latestRoutineActivity = fleet.state.activity.findLast(
    (entry) => entry.botId === bot.id && ROUTINE_ACTIVITY_KINDS.includes(entry.kind)
  )
  const lastRoutineActivitySeq = useRef(fleet.state.activity.at(-1)?.seq ?? 0)
  const dayLabels = [1, 2, 3, 4, 5, 6, 7].map((day) => t(`routine.day.${day}`))
  const monthLabels = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12].map((month) => t(`routine.month.${month}`))
  const ordinals = {
    '1': t('routine.ordinal.1'),
    '2': t('routine.ordinal.2'),
    '3': t('routine.ordinal.3'),
    '4': t('routine.ordinal.4'),
    '-1': t('routine.ordinal.-1'),
  }
  const lastDay = t('routine.schedule.lastDay')

  useEffect(() => {
    let alive = true
    void window.api
      .fleetListRoutines(serverId, bot.id)
      .then((list) => {
        if (alive) setRoutines(list.routines)
      })
      .catch((cause) => {
        if (alive) setError(fleetErrorMessage(cause))
      })
    return () => {
      alive = false
    }
  }, [bot.id])
  // A routine the bot created, changed or ran shows up without reopening the settings.
  useEffect(() => {
    if (!latestRoutineActivity || latestRoutineActivity.seq <= lastRoutineActivitySeq.current) return
    lastRoutineActivitySeq.current = latestRoutineActivity.seq
    let alive = true
    void window.api
      .fleetListRoutines(serverId, bot.id)
      .then((list) => {
        if (alive) setRoutines(list.routines)
      })
      .catch((cause) => {
        if (alive) setError(fleetErrorMessage(cause))
      })
    return () => {
      alive = false
    }
  }, [bot.id, latestRoutineActivity?.seq])

  async function saveRoutine() {
    if (!routine || validateRoutine(routine) || busy) return
    setBusy(true)
    setError('')
    try {
      const input = {
        title: routine.title.trim(),
        prompt: routine.prompt.trim(),
        schedule: routineSchedule(routine),
        enabled: routine.enabled,
      }
      if (editingId) await window.api.fleetUpdateRoutine(serverId, bot.id, editingId, input)
      else await window.api.fleetCreateRoutine(serverId, bot.id, input)
      setRoutines((await window.api.fleetListRoutines(serverId, bot.id)).routines)
      setRoutine(null)
      setEditingId(null)
    } catch (cause) {
      setError(fleetErrorMessage(cause))
    } finally {
      setBusy(false)
    }
  }
  async function actionRoutine(action: 'toggle' | 'run', item: FleetRoutine) {
    setError('')
    if (action === 'toggle' && !item.enabled && item.schedule.kind === 'once') {
      try {
        if (nextRun(item.schedule, new Date()) === null) {
          setEditingId(item.id)
          setRoutine({ ...routineFormFrom(item), enabled: true })
          return
        }
      } catch {
        setEditingId(item.id)
        setRoutine({ ...routineFormFrom(item), enabled: true })
        return
      }
    }
    try {
      if (action === 'toggle')
        await window.api.fleetUpdateRoutine(serverId, bot.id, item.id, { enabled: !item.enabled })
      else await window.api.fleetRunRoutine(serverId, bot.id, item.id)
      setRoutines((await window.api.fleetListRoutines(serverId, bot.id)).routines)
    } catch (cause) {
      setError(fleetErrorMessage(cause))
    }
  }
  async function deleteRoutine() {
    if (!deleting) return
    setBusy(true)
    setError('')
    try {
      await window.api.fleetDeleteRoutine(serverId, bot.id, deleting.id)
      setRoutines((await window.api.fleetListRoutines(serverId, bot.id)).routines)
      setDeleting(null)
    } catch (cause) {
      setError(fleetErrorText(cause, t))
    } finally {
      setBusy(false)
    }
  }
  const openNew = () => {
    setRoutine(emptyRoutine())
    setEditingId(null)
  }
  const when = (value: string) =>
    new Date(value).toLocaleString(i18n.language, { dateStyle: 'short', timeStyle: 'short' })

  return (
    <SettingsSection
      id={id}
      title={t('botSettings.routines')}
      note={t(installer?.record?.mode === 'local' ? 'botSettings.routinesNoteLocal' : 'botSettings.routinesNote')}
      aside={
        <>
          <SavesNowTag />
          <Button size="sm" variant="outline" className="ml-auto" onClick={openNew}>
            <Plus aria-hidden="true" />
            {t('botSettings.addRoutine')}
          </Button>
        </>
      }
    >
      {routines.length ? (
        <ul className="divide-y divide-border rounded-xl border border-border bg-foreground/[0.025]">
          {routines.map((item) => {
            const summary = routineScheduleSummary(item.schedule, dayLabels, t('routine.schedule.everyDay'), {
              months: monthLabels,
              ordinals,
              lastDay,
            })
            return (
              <li key={item.id} className="flex flex-wrap items-center gap-3 px-4 py-3">
                <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <div className="flex flex-wrap items-center gap-2 text-[13.5px]">
                    <span className="font-medium">{item.title}</span>
                    {item.createdBy === 'bot' && (
                      <span className="rounded-md border border-border-strong px-1.5 text-[11px] text-muted-foreground">
                        {t('routine.createdByBot')}
                      </span>
                    )}
                  </div>
                  <p className="text-xs text-muted-foreground">
                    {[
                      t(summary.key, summary.values),
                      item.enabled
                        ? item.nextRunAt && t('routine.nextRun', { time: when(item.nextRunAt) })
                        : isBotRoutineCompleted(item)
                          ? t('botSettings.routineCompleted')
                          : t('botSettings.routinePaused'),
                    ]
                      .filter(Boolean)
                      .join(' · ')}
                    {item.lastOutcome && (
                      <>
                        {' · '}
                        <span className={cn(item.lastOutcome === 'failed' && 'text-destructive')}>
                          {t(`routine.outcome.${item.lastOutcome}`)}
                        </span>
                      </>
                    )}
                  </p>
                </div>
                <SettingsSwitch
                  checked={item.enabled}
                  label={t('botSettings.toggleRoutine', { title: item.title })}
                  onChange={() => void actionRoutine('toggle', item)}
                />
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <button
                      type="button"
                      aria-label={t('botSettings.routineActions', { title: item.title })}
                      className="flex size-[30px] shrink-0 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring data-[state=open]:bg-accent data-[state=open]:text-foreground"
                    >
                      <MoreHorizontal className="size-4" aria-hidden="true" />
                    </button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end" className="min-w-48">
                    <DropdownMenuItem
                      onSelect={() => {
                        setEditingId(item.id)
                        setRoutine(routineFormFrom(item))
                      }}
                    >
                      <Pencil aria-hidden="true" />
                      {t('botSettings.edit')}
                    </DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => void actionRoutine('run', item)}>
                      <Play aria-hidden="true" />
                      {t('botSettings.runNow')}
                    </DropdownMenuItem>
                    <DropdownMenuItem
                      onSelect={() => setHistoryOpen((value) => ({ ...value, [item.id]: !value[item.id] }))}
                    >
                      <History aria-hidden="true" />
                      {t(historyOpen[item.id] ? 'routineRuns.hide' : 'routineRuns.history')}
                    </DropdownMenuItem>
                    <DropdownMenuSeparator />
                    <DropdownMenuItem destructive onSelect={() => setDeleting(item)}>
                      <Trash2 aria-hidden="true" />
                      {t('botSettings.delete')}
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
                {historyOpen[item.id] && (
                  <RoutineRunHistory bot={bot} routineId={item.id} refreshKey={latestBotActivitySeq} />
                )}
              </li>
            )
          })}
        </ul>
      ) : (
        <div className="flex flex-col items-start gap-2.5 rounded-xl border border-border bg-foreground/[0.025] p-4 text-[13px] text-muted-foreground">
          <p>
            {t('botSettings.noRoutines')} {t('botSettings.noRoutinesHint')}
          </p>
        </div>
      )}
      {error && (
        <p role="alert" className="mt-2 text-xs text-destructive">
          {error}
        </p>
      )}
      <Dialog
        open={routine !== null}
        onOpenChange={(open) => {
          if (!open) setRoutine(null)
        }}
      >
        <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-[540px]">
          <DialogHeader>
            <DialogTitle>{t(editingId ? 'routine.editTitle' : 'routine.addTitle')}</DialogTitle>
            <DialogDescription>{t('routine.description')}</DialogDescription>
          </DialogHeader>
          {routine && (
            <div className="space-y-3">
              <label className="block text-sm">
                {t('routine.title')}
                <Input
                  className="mt-1"
                  value={routine.title}
                  maxLength={80}
                  onChange={(event) => setRoutine({ ...routine, title: event.target.value })}
                />
              </label>
              <label className="block text-sm">
                {t('routine.prompt')}
                <textarea
                  className="mt-1 min-h-24 w-full rounded-md border border-input bg-background p-2"
                  value={routine.prompt}
                  maxLength={4000}
                  onChange={(event) => setRoutine({ ...routine, prompt: event.target.value })}
                />
              </label>
              <ScheduleFields
                value={toScheduleFormState(routine)}
                onChange={(updater) =>
                  setRoutine((prev) => (prev ? applyScheduleFormState(prev, updater(toScheduleFormState(prev))) : prev))
                }
                timezoneOptions={timezones}
                allowV2={supportsV2}
              />
              {validateRoutine(routine) && (
                <p role="alert" className="text-xs text-destructive">
                  {t(`routine.validation.${validateRoutine(routine)}`)}
                </p>
              )}
            </div>
          )}
          <DialogFooter>
            <Button variant="outline" onClick={() => setRoutine(null)}>
              {t('routine.cancel')}
            </Button>
            <Button disabled={!routine || !!validateRoutine(routine) || busy} onClick={() => void saveRoutine()}>
              {t('routine.save')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      {deleting && (
        <ConfirmDialog
          title={t('routine.deleteTitle')}
          message={t('routine.deleteConfirm')}
          confirmLabel={t('routine.delete')}
          destructive
          busy={busy}
          onCancel={() => {
            if (!busy) setDeleting(null)
          }}
          onConfirm={() => void deleteRoutine()}
        />
      )}
    </SettingsSection>
  )
}
