import { useCallback, useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
  AlertTriangle,
  ArrowUpRight,
  Check,
  CircleCheck,
  Clock,
  Loader2,
  Pencil,
  Play,
  Trash2,
  X,
} from 'lucide-react'
import type { ChatConfig, ChatMessage, MessagePart, ToolOutput } from '../../../shared/chat'
import { toolOutputText } from '../../../shared/chat'
import { type HostId, hostKey, LOCAL_HOST_ID } from '../../../shared/host-key'
import type { HostView } from '../../../shared/hosts'
import {
  isRoutineRunSkipped,
  type LocalRoutine,
  type LocalRoutineRun,
  type RoutineDraft,
  type RoutineModel,
  type RoutineProposal,
  resolveRoutinePlace,
} from '../../../shared/routines'
import { hostApi, HostProvider, useHostId } from '@/lib/hosts/host-context'
import { hostOfKey, hostTarget, rawId } from '@/lib/hosts/shell-keys'
import { useHosts } from '@/lib/hosts/use-hosts'
import { createRoutineFromProposalOnHost, useFleetDeviceIds } from '@/lib/routines/cross-host'
import { chatProviderChoices } from '@/components/chat/account-pool'
import { ChatModelChip } from '@/components/chat/ChatModelChip'
import { loadModelPickerRows, type ModelPickerRow } from '@/components/chat/model-picker-rows'
import { modelDisplayName } from '@/components/chat/model-search'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { toast } from '@/components/ui/toaster'
import { ToolCallCard } from '@/components/chat/ToolCallCard'
import {
  isRoutineHostCapable,
  routineHostDisplay,
  routineHostStatusLabel,
  shellRoutine,
  shellRoutineRun,
  validateRoutineModelForHost,
  type RoutineModelValidation,
} from '@/lib/routines/host-routines'
import {
  formatHHMM,
  formatRelative,
  formatUpcomingDay,
  formatWhen,
} from '@/lib/routines/relative-time'
import {
  isRoutineCompleted,
  scheduleBigTime,
  scheduleKindLabel,
  scheduleSummary,
  scheduleTimeZone,
  scheduleUnitLabel,
  upcomingRunDates,
  type RoutineTranslator,
} from '@/lib/routines/schedule-text'
import type { RoutineModelDisplayInfo } from '@/lib/routines/use-routines'
import {
  RoutineHostBadge,
  RoutineModelLine,
  RoutineOutcomePill,
  RoutinePermBadge,
} from './RoutineOutcomeBadge'

type ToolPart = Extract<MessagePart, { type: 'tool' }>

export function parseRoutineProposeOutput(output: ToolOutput | undefined): string | null {
  const text = toolOutputText(output).trim()
  if (!text) return null
  if (text.startsWith('{')) {
    try {
      const parsed = JSON.parse(text) as { ok?: unknown; proposalId?: unknown }
      if (parsed.ok === true && typeof parsed.proposalId === 'string' && parsed.proposalId.trim()) {
        return parsed.proposalId.trim()
      }
      return null
    } catch {
      return null
    }
  }
  const match = /^Proposal\s+([^\s.]+)\s+created\b/.exec(text)
  return match ? match[1] : null
}

export type ChatTimelineEntry =
  | { kind: 'message'; message: ChatMessage }
  | { kind: 'menu-routine'; routine: LocalRoutine }

export function interleaveChatMenuRoutines(
  messages: readonly ChatMessage[],
  menuRoutines: readonly LocalRoutine[]
): ChatTimelineEntry[] {
  if (menuRoutines.length === 0) {
    return messages.map((message) => ({ kind: 'message', message }))
  }
  const sortedRoutines = [...menuRoutines].sort((a, b) => a.createdAt - b.createdAt)
  const out: ChatTimelineEntry[] = []
  let rIdx = 0
  for (const message of messages) {
    while (rIdx < sortedRoutines.length && sortedRoutines[rIdx].createdAt <= message.createdAt) {
      out.push({ kind: 'menu-routine', routine: sortedRoutines[rIdx] })
      rIdx += 1
    }
    out.push({ kind: 'message', message })
  }
  while (rIdx < sortedRoutines.length) {
    out.push({ kind: 'menu-routine', routine: sortedRoutines[rIdx] })
    rIdx += 1
  }
  return out
}

function notifyKey(notify: RoutineDraft['notify']): string {
  if (notify === 'all') return 'schedule.notifyAll'
  if (notify === 'none') return 'schedule.notifyNone'
  return 'schedule.notifyNotable'
}

function modelTagText(
  model: RoutineModel,
  modelInfo: RoutineModelDisplayInfo,
  tChat: (key: string) => string
): string {
  const name = modelInfo.name || modelDisplayName(model.modelId)
  if (model.reasoning === 'off') return name
  const effort =
    model.reasoning === 'maestrly-ultra' ? tChat('reasoning.ultra') : model.reasoning
  return `${name} · ${effort}`
}

export function RoutineProposalCardBody({
  proposal,
  routine,
  lastRun,
  backgroundEnabled,
  viaMenu = false,
  readOnly = false,
  busy = false,
  modelInfo,
  hosts = [],
  targetHostId = LOCAL_HOST_ID,
  routineHostId,
  routineElsewhere = false,
  modelValidation,
  overrideModel,
  startingTargetHost = false,
  onChangeTargetHost,
  onStartTargetHost,
  onChangeOverrideModel,
  onEnableBackground,
  onCreate,
  onAdjust,
  onDiscard,
  onRestore,
  onOpenRoutine,
}: {
  proposal: RoutineProposal
  routine: LocalRoutine | null
  lastRun: LocalRoutineRun | null
  backgroundEnabled: boolean
  viaMenu?: boolean
  readOnly?: boolean
  busy?: boolean
  modelInfo: RoutineModelDisplayInfo
  hosts?: readonly HostView[]
  targetHostId?: HostId
  routineHostId?: HostId
  /** The routine was created on a computer other than this one, which cannot show it. */
  routineElsewhere?: boolean
  modelValidation?: RoutineModelValidation
  overrideModel?: RoutineModel | null
  startingTargetHost?: boolean
  onChangeTargetHost?: (hostId: HostId) => void
  onStartTargetHost?: (hostId: HostId) => void
  onChangeOverrideModel?: (model: RoutineModel) => void
  onEnableBackground: () => void
  onCreate: () => void
  onAdjust: () => void
  onDiscard: () => void
  onRestore: () => void
  onOpenRoutine: (routineId: string) => void
}) {
  const { t } = useTranslation('routines')
  const { t: tChat } = useTranslation('chat')
  const tr: RoutineTranslator = (key, opts) => String(t(key as never, opts as never))
  const now = Date.now()
  const hostById = new Map(hosts.map((h) => [h.id, h]))

  if (proposal.state === 'discarded') {
    return (
      <div className="routine-rcard discarded" data-testid="routine-proposal-discarded">
        <div className="routine-rcard-min">
          <X aria-hidden="true" className="size-3.5 shrink-0" />
          <span className="min-w-0 flex-1 truncate">
            {t('proposal.discarded', { title: proposal.draft.title })}
          </span>
          {!readOnly && (
            <button
              type="button"
              disabled={busy}
              onClick={onRestore}
              className="rounded-md px-2 py-1 text-[12px] font-medium text-muted-foreground transition-colors hover:bg-white/[0.06] hover:text-foreground disabled:opacity-50"
            >
              {t('proposal.undo')}
            </button>
          )}
        </div>
      </div>
    )
  }

  if (proposal.state === 'created') {
    if (!routine && routineElsewhere) {
      return (
        <div className="routine-rcard discarded" data-testid="routine-proposal-elsewhere">
          <div className="routine-rcard-min">
            <Check aria-hidden="true" className="size-3.5 shrink-0" />
            <span>{t('proposal.createdElsewhere')}</span>
          </div>
        </div>
      )
    }
    if (!routine) {
      return (
        <div className="routine-rcard discarded" data-testid="routine-proposal-deleted">
          <div className="routine-rcard-min">
            <Trash2 aria-hidden="true" className="size-3.5 shrink-0" />
            <span>{t('proposal.deleted')}</span>
          </div>
        </div>
      )
    }

    const nextWhen = routine.enabled && routine.nextRunAt ? routine.nextRunAt : null
    const resolvedRoutineHostId = routineHostId ?? hostOfKey(routine.id)
    const resolvedRoutineHost = hostById.get(resolvedRoutineHostId)

    return (
      <div className="routine-rcard created" data-testid="routine-proposal-created">
        <div className="routine-rcard-top">
          <div className="routine-rcard-time">
            {scheduleBigTime(routine.schedule)}
            <small>{scheduleUnitLabel(routine.schedule, tr)}</small>
          </div>
          <div className="routine-rcard-eyebrow">
            <CircleCheck aria-hidden="true" className="size-3 shrink-0" />
            <span>{viaMenu ? t('proposal.createdViaMenuEyebrow') : t('proposal.createdEyebrow')}</span>
          </div>
          <div className="routine-rcard-title">{routine.title}</div>
          <div className="routine-rcard-next">
            <RoutineHostBadge host={resolvedRoutineHost} hostId={resolvedRoutineHostId} compact />
            <RoutinePermBadge mode={routine.permMode} />
            <span className="routine-tag">
              {modelTagText(routine.model, modelInfo, (k) => String(tChat(k as never)))}
            </span>
          </div>
        </div>
        <div className="routine-rcard-done">
          {nextWhen ? (
            <span>
              {t('proposal.next')}{' '}
              <span className="font-mono">{formatWhen(nextWhen, now, tr)}</span>{' '}
              <span className="text-[rgba(154,149,140,0.58)]">· {formatRelative(nextWhen, now, tr)}</span>
            </span>
          ) : isRoutineCompleted(routine) ? (
            <span className="routine-pill routine-tone-ok">{t('detail.completed')}</span>
          ) : (
            <span className="routine-pill routine-tone-skip">{t('proposal.paused')}</span>
          )}
          {lastRun && (
            <>
              <span className="text-[rgba(154,149,140,0.58)]">·</span>
              <span className="inline-flex items-center gap-1.5">
                {t('proposal.last')} <RoutineOutcomePill status={lastRun.status} short />
              </span>
            </>
          )}
          {!readOnly && (
            <button
              type="button"
              onClick={() => onOpenRoutine(routine.id)}
              className="ml-auto inline-flex items-center gap-1 rounded-[7px] border border-border-strong bg-white/[0.04] px-2.5 py-1 text-[12px] font-medium text-foreground transition-colors hover:bg-white/[0.09]"
            >
              <span>{t('proposal.openRoutine')}</span>
              <ArrowUpRight aria-hidden="true" className="size-3.5" />
            </button>
          )}
        </div>
      </div>
    )
  }

  const draft = proposal.draft
  const effectiveModel = overrideModel ?? draft.model
  const firstLine = draft.instruction.split('\n')[0] ?? draft.instruction
  const isLong = draft.instruction.includes('\n') || draft.instruction.length > 140
  const nextDates = upcomingRunDates(draft.schedule, 3, now)
  const kindLabel = scheduleKindLabel(draft.schedule, tr)
  const tz = scheduleTimeZone(draft.schedule)
  const tzSuffix = tz ? ` · ${tz}` : ''

  const selectableHosts = hosts.filter(isRoutineHostCapable)
  const selectedHost = hostById.get(targetHostId)
  const targetInfo = routineHostDisplay(selectedHost, targetHostId, tr)
  const showHostSelector = !readOnly && (selectableHosts.length > 1 || targetInfo.isRemote) && Boolean(onChangeTargetHost)
  const hostUnavailable = targetInfo.isRemote && !targetInfo.online
  const modelInvalid =
    !hostUnavailable &&
    (modelValidation?.status === 'missing-provider' || modelValidation?.status === 'missing-model')
  const createDisabled = busy || hostUnavailable || modelInvalid

  return (
    <div
      className="routine-rcard"
      role="group"
      aria-label={t('proposal.ariaLabel')}
      data-testid="routine-proposal-pending"
    >
      <div className="routine-rcard-top">
        <div className="routine-rcard-time">
          {scheduleBigTime(draft.schedule)}
          <small>{scheduleUnitLabel(draft.schedule, tr)}</small>
        </div>
        <div className="routine-rcard-eyebrow">
          <Clock aria-hidden="true" className="size-3 shrink-0" />
          <span>{t('proposal.waitingEyebrow')}</span>
        </div>
        <div className="routine-rcard-title">{draft.title}</div>
        <div className="routine-rcard-sched">
          {kindLabel} · {scheduleSummary(draft.schedule, tr)}
          {tzSuffix}
        </div>
        {nextDates.length > 0 && (
          <div className="routine-rcard-next col-start-2 max-[560px]:col-start-1">
            <span className="mr-0.5 text-[11px] text-[rgba(154,149,140,0.58)]">{t('proposal.upcoming')}</span>
            {nextDates.map((d) => (
              <span key={d.getTime()} className="routine-tag">
                {formatUpcomingDay(d.getTime(), Date.now(), tr)} {formatHHMM(d.getTime())}
              </span>
            ))}
          </div>
        )}
      </div>

      <dl className="routine-facts">
        {showHostSelector && (
          <>
            <dt>{t('host.runsOn')}</dt>
            <dd>
              <Select value={targetHostId} onValueChange={(value) => onChangeTargetHost?.(value)} disabled={busy}>
                <SelectTrigger
                  aria-label={t('host.runsOn')}
                  className="h-[28px] w-auto min-w-[190px] max-w-full rounded-[7px] border border-border-strong bg-white/[0.03] px-2 text-[12px] shadow-none"
                >
                  <SelectValue>
                    <span className="inline-flex items-center gap-1.5 truncate">
                      <span
                        aria-hidden="true"
                        className="size-[6px] shrink-0 rounded-full"
                        style={{
                          backgroundColor: `rgb(${targetInfo.tintRgb[0]}, ${targetInfo.tintRgb[1]}, ${targetInfo.tintRgb[2]})`,
                          opacity: targetInfo.online ? 1 : 0.45,
                        }}
                      />
                      <span className="truncate">{targetInfo.fullLabel}</span>
                      {targetInfo.isRemote && !targetInfo.online && (
                        <span className="text-[11px] text-[var(--artifact-warn)]">
                          · {routineHostStatusLabel(targetInfo.status, tr)}
                        </span>
                      )}
                    </span>
                  </SelectValue>
                </SelectTrigger>
                <SelectContent>
                  {selectableHosts.map((host) => {
                    const info = routineHostDisplay(host, host.id, tr)
                    return (
                      <SelectItem key={host.id} value={host.id} className="text-[12.5px]">
                        <span className="inline-flex items-center gap-1.5">
                          <span
                            aria-hidden="true"
                            className="size-[6px] shrink-0 rounded-full"
                            style={{
                              backgroundColor: `rgb(${info.tintRgb[0]}, ${info.tintRgb[1]}, ${info.tintRgb[2]})`,
                              opacity: info.online ? 1 : 0.45,
                            }}
                          />
                          <span>{info.fullLabel}</span>
                          {info.isRemote && !info.online && (
                            <span className="text-[11px] text-muted-foreground">
                              · {routineHostStatusLabel(info.status, tr)}
                            </span>
                          )}
                        </span>
                      </SelectItem>
                    )
                  })}
                </SelectContent>
              </Select>
            </dd>
          </>
        )}
        <dt>{t('proposal.factInstruction')}</dt>
        <dd>
          {isLong ? (
            <details className="routine-instr">
              <summary>
                <span className="routine-clamp">{firstLine}</span>{' '}
                <span className="routine-more-toggle">{t('proposal.showAll')}</span>
              </summary>
              <div className="routine-full">{draft.instruction}</div>
            </details>
          ) : (
            <span className="whitespace-pre-wrap">{draft.instruction}</span>
          )}
        </dd>
        <dt>{t('proposal.factPermissions')}</dt>
        <dd>
          <RoutinePermBadge mode={draft.permMode} />
          <span className="routine-sub">
            {targetInfo.isRemote && draft.permMode === 'full'
              ? t('host.fullRoutineRemote')
              : t(`permMode.${draft.permMode}Routine` as never)}
          </span>
        </dd>
        <dt>{t('proposal.factModel')}</dt>
        <dd>
          <RoutineModelLine
            model={effectiveModel}
            modelName={modelInfo.name}
            providerName={modelInfo.providerName}
          />
        </dd>
        <dt>{t('proposal.factNotify')}</dt>
        <dd>{tr(notifyKey(draft.notify))}</dd>
      </dl>

      {hostUnavailable && !readOnly && (
        <div className="routine-rcard-warn" data-testid="routine-proposal-host-unavailable">
          <AlertTriangle aria-hidden="true" className="mt-0.5 size-3.5 shrink-0 text-[var(--artifact-warn)]" />
          <span className="min-w-0 flex-1">
            {t('host.hostUnavailableSelect', {
              host: targetInfo.fullLabel,
              status: routineHostStatusLabel(targetInfo.status, tr).toLowerCase(),
            })}
          </span>
          {targetInfo.canStart && onStartTargetHost && (
            <button
              type="button"
              disabled={busy || startingTargetHost}
              onClick={() => onStartTargetHost(targetHostId)}
              className="inline-flex shrink-0 items-center gap-1 rounded-[7px] border border-border-strong bg-white/[0.04] px-2.5 py-1 text-[12px] font-medium text-foreground transition-colors hover:bg-white/[0.09] disabled:opacity-50"
            >
              {startingTargetHost ? (
                <Loader2 aria-hidden="true" className="size-3 animate-spin" />
              ) : (
                <Play aria-hidden="true" className="size-3" />
              )}
              <span>{startingTargetHost ? t('host.startingAction') : t('host.startAction')}</span>
            </button>
          )}
        </div>
      )}

      {modelInvalid && !readOnly && (
        <div className="routine-rcard-warn flex-wrap" data-testid="routine-proposal-model-warning">
          <AlertTriangle aria-hidden="true" className="mt-0.5 size-3.5 shrink-0 text-[var(--artifact-warn)]" />
          <span className="min-w-0 flex-1">
            {modelValidation.status === 'missing-provider'
              ? t('host.modelMissingProvider', {
                  provider: modelValidation.providerName ?? effectiveModel.providerId,
                  host: targetInfo.fullLabel,
                })
              : t('host.modelMissingModel', { host: targetInfo.fullLabel })}
          </span>
          {onChangeOverrideModel && (
            <div className="shrink-0">
              <HostProvider hostId={targetHostId}>
                <ChatModelChip
                  key={targetHostId}
                  value={null}
                  avoidOverflow
                  onSelect={(next) =>
                    onChangeOverrideModel({
                      ...effectiveModel,
                      providerId: next.providerId,
                      modelId: next.modelId,
                      reasoning: 'off',
                      fastMode: false,
                    })
                  }
                />
              </HostProvider>
            </div>
          )}
        </div>
      )}

      {!targetInfo.isRemote && !backgroundEnabled && !readOnly && (
        <div className="routine-rcard-warn">
          <AlertTriangle aria-hidden="true" className="mt-0.5 size-3.5 shrink-0 text-[var(--artifact-warn)]" />
          <span className="min-w-0 flex-1">{t('proposal.bgWarning')}</span>
          <button
            type="button"
            disabled={busy}
            onClick={onEnableBackground}
            className="shrink-0 rounded-[7px] border border-border-strong bg-white/[0.04] px-2.5 py-1 text-[12px] font-medium text-foreground transition-colors hover:bg-white/[0.09] disabled:opacity-50"
          >
            {t('proposal.bgEnable')}
          </button>
        </div>
      )}

      <div className="routine-rcard-actions">
        {readOnly ? (
          <span className="text-[11.5px] text-muted-foreground">{t('proposal.remoteReadOnly')}</span>
        ) : (
          <>
            <button
              type="button"
              disabled={createDisabled}
              onClick={onCreate}
              className="inline-flex items-center gap-1.5 rounded-[7px] bg-primary px-3 py-1.5 text-[12.5px] font-medium text-primary-foreground transition-colors hover:bg-primary/90 disabled:opacity-50"
            >
              <Check aria-hidden="true" className="size-3.5" />
              <span>{t('proposal.createAction')}</span>
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={onAdjust}
              className="inline-flex items-center gap-1.5 rounded-[7px] border border-border-strong bg-white/[0.04] px-2.5 py-1.5 text-[12.5px] font-medium text-foreground transition-colors hover:bg-white/[0.09] disabled:opacity-50"
            >
              <Pencil aria-hidden="true" className="size-3.5" />
              <span>{t('proposal.adjustAction')}</span>
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={onDiscard}
              className="inline-flex items-center gap-1.5 rounded-[7px] px-2.5 py-1.5 text-[12.5px] font-medium text-muted-foreground transition-colors hover:bg-white/[0.06] hover:text-foreground disabled:opacity-50"
            >
              <span>{t('proposal.discardAction')}</span>
            </button>
            <span className="routine-note">
              {targetInfo.isRemote
                ? t('host.proposalFooterRemote', { host: targetInfo.fullLabel })
                : t('proposal.footerNote')}
            </span>
          </>
        )}
      </div>
    </div>
  )
}

export function RoutineCreatedNotice({
  routine,
  lastRun,
  modelInfo,
  hosts = [],
  readOnly = false,
  onOpenRoutine,
}: {
  routine: LocalRoutine
  lastRun: LocalRoutineRun | null
  modelInfo: RoutineModelDisplayInfo
  hosts?: readonly HostView[]
  readOnly?: boolean
  onOpenRoutine: (routineId: string) => void
}) {
  const syntheticProposal: RoutineProposal = {
    id: `menu:${routine.id}`,
    conversationId: routine.origin?.conversationId ?? '',
    draft: {
      title: routine.title,
      instruction: routine.instruction,
      schedule: routine.schedule,
      permMode: routine.permMode,
      model: routine.model,
      notify: routine.notify,
      missed: routine.missed,
      retentionDays: routine.retentionDays,
    },
    state: 'created',
    routineId: routine.id,
    createdAt: routine.createdAt,
  }
  const noop = () => {}
  return (
    <RoutineProposalCardBody
      proposal={syntheticProposal}
      routine={routine}
      lastRun={lastRun}
      backgroundEnabled={true}
      viaMenu={true}
      readOnly={readOnly}
      modelInfo={modelInfo}
      hosts={hosts}
      routineHostId={hostOfKey(routine.id)}
      onEnableBackground={noop}
      onCreate={noop}
      onAdjust={noop}
      onDiscard={noop}
      onRestore={noop}
      onOpenRoutine={onOpenRoutine}
    />
  )
}

function resolveModelInfo(model: RoutineModel, chatConfig: ChatConfig | null): RoutineModelDisplayInfo {
  const choices = chatConfig ? chatProviderChoices(chatConfig) : []
  const provider = choices.find((p) => p.id === model.providerId)
  return {
    name: modelDisplayName(model.modelId),
    providerName: provider?.name ?? model.providerId,
  }
}

export function RoutineProposalCard({
  part,
  conversationId,
  messageId,
}: {
  part: ToolPart
  conversationId: string
  messageId: string
}) {
  const { t } = useTranslation('routines')
  const hostId = useHostId()
  const hosts = useHosts()
  const currentHost = hosts.find((h) => h.id === hostId)
  const readOnly = hostId !== LOCAL_HOST_ID && (!currentHost || !isRoutineHostCapable(currentHost))

  if (
    part.state.status === 'pending' ||
    part.state.status === 'running' ||
    part.state.status === 'awaiting-permission'
  ) {
    return (
      <div className="flex min-w-0 max-w-full items-center gap-2 rounded-lg border border-white/[0.08] bg-white/[0.02] px-3 py-2 text-[12px] text-muted-foreground">
        <Loader2 className="size-3.5 animate-spin" />
        <span>{t('proposal.waitingEyebrow')}</span>
      </div>
    )
  }

  const proposalId =
    part.state.status === 'completed' ? parseRoutineProposeOutput(part.state.output) : null
  if (!proposalId) {
    return <ToolCallCard part={part} conversationId={conversationId} messageId={messageId} />
  }

  return (
    <LiveRoutineProposalCard
      proposalId={proposalId}
      proposalHostId={hostId}
      conversationId={conversationId}
      readOnly={readOnly}
    />
  )
}

function LiveRoutineProposalCard({
  proposalId,
  proposalHostId,
  conversationId,
  readOnly,
}: {
  proposalId: string
  proposalHostId: HostId
  conversationId: string
  readOnly: boolean
}) {
  const { t } = useTranslation('routines')
  const hosts = useHosts()
  const deviceIdOn = useFleetDeviceIds()
  const [proposal, setProposal] = useState<RoutineProposal | null>(null)
  const [routine, setRoutine] = useState<LocalRoutine | null>(null)
  const [lastRun, setLastRun] = useState<LocalRoutineRun | null>(null)
  const [backgroundEnabled, setBackgroundEnabled] = useState(true)
  const [targetHostId, setTargetHostId] = useState<HostId>(proposalHostId)
  const [targetChatConfig, setTargetChatConfig] = useState<ChatConfig | null>(null)
  const [targetModelRows, setTargetModelRows] = useState<ModelPickerRow[] | null>(null)
  const [targetRowsPending, setTargetRowsPending] = useState(0)
  const [overrideModel, setOverrideModel] = useState<RoutineModel | null>(null)
  const [startingTargetHost, setStartingTargetHost] = useState(false)
  const [loaded, setLoaded] = useState(false)
  const [busy, setBusy] = useState(false)

  const targetHost = hosts.find((h) => h.id === targetHostId)
  const targetOnline = !targetHost?.remote || targetHost.state === 'online'
  const targetEpoch = targetHost?.epoch ?? 0

  const load = useCallback(async () => {
    try {
      const proposalApi = hostApi(proposalHostId)
      const [nextProposal, localSettings] = await Promise.all([
        proposalApi.routinesGetProposal(proposalId),
        hostApi(LOCAL_HOST_ID).routinesGetSettings().catch(() => ({ keepRunning: true, openAtLogin: false })),
      ])
      setProposal(nextProposal)
      setBackgroundEnabled(localSettings.keepRunning)
      const destHostId =
        nextProposal?.state === 'created' && nextProposal.routineId
          ? resolveRoutinePlace(proposalHostId, nextProposal.routinePlace, deviceIdOn)
          : null
      // A routine another computer runs is not this computer's to show: the card says it was created.
      if (nextProposal?.routineId && destHostId) {
        const destApi = hostApi(destHostId)
        const [nextRoutine, runPage] = await Promise.all([
          destApi.routinesGet(nextProposal.routineId),
          destApi.routinesListRuns({ routineId: nextProposal.routineId, filter: 'all', limit: 20 }),
        ])
        setRoutine(nextRoutine ? shellRoutine(destHostId, nextRoutine, deviceIdOn) : null)
        const latest = runPage.runs.find((r) => !isRoutineRunSkipped(r)) ?? null
        setLastRun(latest ? shellRoutineRun(destHostId, latest) : null)
      } else {
        setRoutine(null)
        setLastRun(null)
      }
    } catch {
      /* Proposal lookup may be unavailable on remote hosts without local routines. */
    } finally {
      setLoaded(true)
    }
  }, [deviceIdOn, proposalHostId, proposalId])

  const destHostId =
    proposal?.state === 'created' ? resolveRoutinePlace(proposalHostId, proposal.routinePlace, deviceIdOn) : null

  useEffect(() => {
    void load()
    const offProposalHost = hostApi(proposalHostId).onRoutinesChanged?.(() => void load())
    const offDestHost =
      destHostId && destHostId !== proposalHostId ? hostApi(destHostId).onRoutinesChanged?.(() => void load()) : undefined
    return () => {
      offProposalHost?.()
      offDestHost?.()
    }
  }, [load, proposalHostId, destHostId])

  // Load target host's chatConfig and available model rows whenever targetHostId changes or reconnects.
  useEffect(() => {
    setTargetChatConfig(null)
    setTargetModelRows(null)
    setTargetRowsPending(0)
    if (!targetOnline) return

    let alive = true
    const api = hostApi(targetHostId)
    void api
      .chatConfig()
      .then((cfg) => {
        if (alive) setTargetChatConfig(cfg)
      })
      .catch(() => {})
    void loadModelPickerRows(api, targetHostId, (update) => {
      if (!alive) return
      setTargetChatConfig(update.config)
      setTargetModelRows(update.rows)
      setTargetRowsPending(update.pending)
    }).catch(() => {})

    return () => {
      alive = false
    }
  }, [targetHostId, targetOnline, targetEpoch])

  const effectiveModel = routine?.model ?? overrideModel ?? proposal?.draft.model ?? null
  const modelInfo = useMemo(
    () => (effectiveModel ? resolveModelInfo(effectiveModel, targetChatConfig) : { name: '', providerName: '' }),
    [effectiveModel, targetChatConfig]
  )
  const modelValidation = useMemo(() => {
    if (!effectiveModel || proposal?.state !== 'pending') return undefined
    return validateRoutineModelForHost(effectiveModel, targetChatConfig, targetModelRows, targetRowsPending)
  }, [effectiveModel, proposal?.state, targetChatConfig, targetModelRows, targetRowsPending])

  if (!loaded || !proposal) return null

  const openRoutine = (routineKey: string) => {
    window.dispatchEvent(new CustomEvent('maestrly:open-routine', { detail: { routineId: routineKey } }))
  }

  const handleEnableBackground = async () => {
    setBusy(true)
    try {
      await hostApi(LOCAL_HOST_ID).routinesSetSettings({ keepRunning: true })
      setBackgroundEnabled(true)
      toast({
        id: 'routine-bg-enabled',
        tone: 'ok',
        icon: 'power',
        title: t('background.toastTitle'),
        description: t('background.toastDesc'),
      })
    } finally {
      setBusy(false)
    }
  }

  const handleStartTargetHost = async (hostId: HostId) => {
    const host = hosts.find((h) => h.id === hostId)
    if (!host?.serverId || !host.environment) return
    setStartingTargetHost(true)
    try {
      await window.api.fleetEnvironmentAction(host.serverId, host.environment.id, 'start')
    } catch (err) {
      toast({
        id: `routine-host-start-err:${hostId}`,
        tone: 'error',
        icon: 'alert',
        title: t('host.startFailed'),
        description: err instanceof Error ? err.message : undefined,
      })
    } finally {
      setStartingTargetHost(false)
    }
  }

  const handleCreate = async () => {
    setBusy(true)
    try {
      const effectiveDraft: RoutineDraft = overrideModel
        ? { ...proposal.draft, model: overrideModel }
        : proposal.draft
      let created: LocalRoutine
      if (targetHostId === proposalHostId) {
        created = await hostApi(proposalHostId).routinesCreateFromProposal(
          proposal.id,
          overrideModel ? effectiveDraft : undefined
        )
      } else {
        created = await createRoutineFromProposalOnHost({
          proposalHostId,
          targetHostId,
          proposalId: proposal.id,
          draft: effectiveDraft,
          originConversationId: rawId(conversationId),
          originTitle: '',
          deviceIdOn,
        })
      }

      const keyedId = hostKey(targetHostId, created.id)
      const tr: RoutineTranslator = (key, opts) => String(t(key as never, opts as never))
      const nextText = created.nextRunAt
        ? t('toasts.createdNext', { when: formatWhen(created.nextRunAt, Date.now(), tr) })
        : ''
      toast({
        id: `routine-created:${keyedId}`,
        tone: 'ok',
        icon: 'check',
        title: t('toasts.createdTitle'),
        description: `${created.title}${nextText}`,
        action: {
          label: t('toasts.createdAction'),
          onClick: () => openRoutine(keyedId),
        },
      })
      await load()
    } finally {
      setBusy(false)
    }
  }

  const handleAdjust = () => {
    const effectiveDraft: RoutineDraft = overrideModel
      ? { ...proposal.draft, model: overrideModel }
      : proposal.draft
    window.dispatchEvent(
      new CustomEvent('maestrly:adjust-routine-proposal', {
        detail: {
          proposalId: proposal.id,
          proposalHostId,
          targetHostId,
          conversationId: rawId(conversationId),
          draft: effectiveDraft,
        },
      })
    )
  }

  const handleDiscard = async () => {
    setBusy(true)
    try {
      await hostApi(proposalHostId).routinesDiscardProposal(proposal.id)
      await load()
    } finally {
      setBusy(false)
    }
  }

  const handleRestore = async () => {
    setBusy(true)
    try {
      await hostApi(proposalHostId).routinesRestoreProposal(proposal.id)
      await load()
    } finally {
      setBusy(false)
    }
  }

  return (
    <RoutineProposalCardBody
      proposal={proposal}
      routine={routine}
      lastRun={lastRun}
      backgroundEnabled={backgroundEnabled}
      readOnly={readOnly}
      busy={busy}
      modelInfo={modelInfo}
      hosts={hosts}
      targetHostId={targetHostId}
      routineHostId={destHostId ?? undefined}
      routineElsewhere={proposal.state === 'created' && destHostId === null}
      modelValidation={modelValidation}
      overrideModel={overrideModel}
      startingTargetHost={startingTargetHost}
      onChangeTargetHost={(next) => {
        setTargetHostId(next)
        setOverrideModel(null)
      }}
      onStartTargetHost={(id) => void handleStartTargetHost(id)}
      onChangeOverrideModel={setOverrideModel}
      onEnableBackground={() => void handleEnableBackground()}
      onCreate={() => void handleCreate()}
      onAdjust={handleAdjust}
      onDiscard={() => void handleDiscard()}
      onRestore={() => void handleRestore()}
      onOpenRoutine={openRoutine}
    />
  )
}

export function LiveRoutineCreatedNotice({ routine }: { routine: LocalRoutine }) {
  const hosts = useHosts()
  const { hostId, id, api } = hostTarget(routine.id)
  const host = hosts.find((h) => h.id === hostId)
  const readOnly = hostId !== LOCAL_HOST_ID && (!host || !isRoutineHostCapable(host))
  const [lastRun, setLastRun] = useState<LocalRoutineRun | null>(null)
  const [chatConfig, setChatConfig] = useState<ChatConfig | null>(null)

  useEffect(() => {
    if (readOnly) return
    let alive = true
    const load = async () => {
      try {
        const [runPage, cfg] = await Promise.all([
          api.routinesListRuns({ routineId: id, filter: 'all', limit: 20 }),
          api.chatConfig(),
        ])
        if (!alive) return
        const latest = runPage.runs.find((r) => !isRoutineRunSkipped(r)) ?? null
        setLastRun(latest ? shellRoutineRun(hostId, latest) : null)
        setChatConfig(cfg)
      } catch {
        /* Safe fallback to basic model name when host config is unavailable. */
      }
    }
    void load()
    const off = api.onRoutinesChanged?.(() => void load())
    return () => {
      alive = false
      off?.()
    }
  }, [api, hostId, id, readOnly])

  const modelInfo = useMemo(() => resolveModelInfo(routine.model, chatConfig), [routine.model, chatConfig])

  return (
    <RoutineCreatedNotice
      routine={routine}
      lastRun={lastRun}
      modelInfo={modelInfo}
      hosts={hosts}
      readOnly={readOnly}
      onOpenRoutine={(routineKey) =>
        window.dispatchEvent(new CustomEvent('maestrly:open-routine', { detail: { routineId: routineKey } }))
      }
    />
  )
}
