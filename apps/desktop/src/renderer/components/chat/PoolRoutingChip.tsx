import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type Ref,
} from 'react'
import { useTranslation } from 'react-i18next'
import { AudioLines, Check, ChevronDown, SlidersHorizontal } from 'lucide-react'
import { cn } from '@/lib/utils'
import { useChatDocument, useChatOwnerWindow } from '@/lib/chat-window-context'
import { useHostApi, useHostId } from '@/lib/hosts/host-context'
import { fixedPanelPlacement } from '@/lib/fixed-panel-position'
import { subscribeMaestroConfigChanged } from '@/lib/maestro-config-events'
import { useSettings } from '@/lib/use-settings'
import type { MaestroStrategy } from '../../../shared/maestro'
import type { PoolRoutingState } from '../../../shared/pool-routing'

export type PoolRoutingProfile = NonNullable<PoolRoutingState['profiles']>[number]

type PoolRoutingApi = {
  chatPoolRoutingGet?: (conversationId: string) => Promise<PoolRoutingState>
  chatPoolRoutingSet?: (conversationId: string, enabled: boolean, profileId?: string) => Promise<PoolRoutingState>
}

type Translate = (key: string, values?: Record<string, unknown>) => string

const STRATEGIES: ReadonlySet<string> = new Set<MaestroStrategy>(['balanced', 'best-quality', 'fast', 'economy'])
const PROFILE_SOURCES: ReadonlySet<string> = new Set<PoolRoutingProfile['source']>([
  'global',
  'builtin',
  'custom',
  'conversation',
])

function isPoolRoutingProfile(value: unknown): value is PoolRoutingProfile {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const item = value as Partial<PoolRoutingProfile>
  return (
    typeof item.id === 'string' &&
    item.id.trim().length > 0 &&
    typeof item.name === 'string' &&
    typeof item.source === 'string' &&
    PROFILE_SOURCES.has(item.source) &&
    typeof item.strategy === 'string' &&
    STRATEGIES.has(item.strategy)
  )
}

/** What the chip shows for a host's answer: nothing unless it is a usable state of a conversation that can route. */
export function shownPoolRouting(value: unknown): PoolRoutingState | null {
  if (!value || typeof value !== 'object') return null
  const state = value as Partial<PoolRoutingState>
  if (state.available !== true || typeof state.enabled !== 'boolean') return null
  const next: PoolRoutingState = {
    ...(state as PoolRoutingState),
    resources: Array.isArray(state.resources) ? state.resources : [],
  }
  if (state.profileId !== undefined) {
    if (typeof state.profileId === 'string' && state.profileId.trim()) next.profileId = state.profileId
    else delete next.profileId
  }
  if (state.profiles !== undefined) {
    if (Array.isArray(state.profiles)) next.profiles = state.profiles.filter(isPoolRoutingProfile)
    else delete next.profiles
  }
  return next
}

/** Resolves the active delegation profile from the host's list, falling back to global default when absent. */
export function activePoolRoutingProfile(state: PoolRoutingState): PoolRoutingProfile | null {
  const profiles = state.profiles
  if (!profiles || profiles.length === 0) return null
  if (state.profileId) {
    const exact = profiles.find((profile) => profile.id === state.profileId)
    if (exact) return exact
  }
  return profiles.find((profile) => profile.source === 'global') ?? profiles[0] ?? null
}

/** Localized strategy label shared with Maestro settings. */
export function poolRoutingStrategyLabel(strategy: MaestroStrategy, t: Translate): string {
  return t(`maestro.strategies.${strategy}`)
}

/** Localized profile name for chip labels and options. */
export function poolRoutingProfileLabel(profile: PoolRoutingProfile, t: Translate): string {
  if (profile.source === 'global') return t('maestro.strategyProfiles.global')
  if (profile.source === 'builtin') return poolRoutingStrategyLabel(profile.strategy, t)
  if (profile.source === 'conversation') return t('poolRouting.profileConversation')
  return profile.name.trim() || profile.id
}

/** Reads routing without ever throwing: a host without the handlers, or any failure, hides the chip. */
export async function readPoolRouting(api: PoolRoutingApi, conversationId: string): Promise<PoolRoutingState | null> {
  try {
    if (typeof api.chatPoolRoutingGet !== 'function') return null
    return shownPoolRouting(await api.chatPoolRoutingGet(conversationId))
  } catch {
    return null
  }
}

export type PoolRoutingChoice = 'unchanged' | 'saved' | 'hidden' | 'failed' | 'stale'

/**
 * Applies a choice at once and confirms it with the host: `show` gets the optimistic state, then what the host
 * answered, or the previous state back when it refused or failed. `isLatest` drops answers that a later read or
 * choice, or another conversation, made obsolete. Omitting `profileId` preserves the conversation's selected profile.
 */
export async function choosePoolRouting({
  api,
  conversationId,
  current,
  enabled,
  profileId,
  show,
  isLatest = () => true,
}: {
  api: PoolRoutingApi
  conversationId: string
  current: PoolRoutingState
  enabled: boolean
  profileId?: string
  show: (state: PoolRoutingState | null) => void
  isLatest?: () => boolean
}): Promise<PoolRoutingChoice> {
  const sameProfile = profileId === undefined || current.profileId === profileId
  if (current.enabled === enabled && sameProfile) return 'unchanged'
  show(
    profileId === undefined
      ? { ...current, enabled, explicit: true }
      : { ...current, enabled, explicit: true, profileId }
  )
  let answer: unknown
  try {
    if (typeof api.chatPoolRoutingSet !== 'function') throw new Error('Agent Pool routing is unavailable.')
    answer =
      profileId === undefined
        ? await api.chatPoolRoutingSet(conversationId, enabled)
        : await api.chatPoolRoutingSet(conversationId, enabled, profileId)
  } catch {
    answer = undefined
  }
  if (!isLatest()) return 'stale'
  const shown = shownPoolRouting(answer)
  if (shown) {
    show(shown)
    return 'saved'
  }
  if (answer && typeof answer === 'object' && (answer as PoolRoutingState).available === false) {
    show(null)
    return 'hidden'
  }
  show(current)
  return 'failed'
}

export interface PoolRoutingChipViewProps {
  state: PoolRoutingState
  open: boolean
  error: string | null
  /** A crowded toolbar shows only the icon; the state stays in the chip's accessible name and tooltip. */
  compact?: boolean
  panelStyle?: CSSProperties
  triggerRef?: Ref<HTMLButtonElement>
  onToggle: () => void
  onChoose: (enabled: boolean) => void
  onChooseProfile?: (profileId: string) => void
  onEditPool: () => void
  onClose: () => void
}

const PANEL_WIDTH = 320
/** Enough for the mode choices, profile picker, notes and an error; the panel scrolls where the window is shorter. */
const PANEL_HEIGHT = 480
/** Toolbar width under which the chip leaves its label to the model chip beside it. */
const COMPACT_BELOW = 520

/**
 * The composer's Delegation chip: whether the conversations this chat starts get a model per task from the Agent Pool
 * (using the selected Maestro profile while this chat stays coordinator) or this chat's model. A dialog with a radio
 * group and optional profile selector; arrows move between the two mode choices and Escape returns to the chip.
 */
export function PoolRoutingChipView({
  state,
  open,
  error,
  compact = false,
  panelStyle,
  triggerRef,
  onToggle,
  onChoose,
  onChooseProfile,
  onEditPool,
  onClose,
}: PoolRoutingChipViewProps) {
  const { t } = useTranslation('chat')
  const id = useId()
  const headingId = `${id}-heading`
  const panelId = `${id}-panel`
  const profileSelectId = `${id}-profile`
  const profileDescId = `${id}-profile-desc`
  const profiles = state.profiles ?? []
  const activeProfile = state.enabled ? activePoolRoutingProfile(state) : null
  const label = !state.enabled
    ? t('poolRouting.chipOff')
    : activeProfile && activeProfile.source !== 'global'
      ? poolRoutingProfileLabel(activeProfile, t)
      : t('poolRouting.chipOn')
  const buttonTitle =
    activeProfile?.source === 'builtin'
      ? `${t('poolRouting.title')}: ${label}`
      : activeProfile
        ? t('poolRouting.buttonTitleProfile', {
            profile: poolRoutingProfileLabel(activeProfile, t),
            strategy: poolRoutingStrategyLabel(activeProfile.strategy, t),
          })
        : t('poolRouting.buttonTitle')
  const options = [
    { enabled: true, label: t('poolRouting.perTask'), desc: t('poolRouting.perTaskDesc') },
    { enabled: false, label: t('poolRouting.chatModel'), desc: t('poolRouting.chatModelDesc') },
  ]
  const profileOption = (profile: PoolRoutingProfile) => (
    <option key={profile.id} value={profile.id} className="bg-[#1e1e21] text-foreground">
      {poolRoutingProfileLabel(profile, t)}
    </option>
  )
  const defaultProfiles = profiles.filter((profile) => profile.source === 'conversation' || profile.source === 'global')
  const builtinProfiles = profiles.filter((profile) => profile.source === 'builtin')
  const customProfiles = profiles.filter((profile) => profile.source === 'custom')

  const onRadioKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (!['ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return
    event.preventDefault()
    const radios = Array.from(
      event.currentTarget.closest('[role="radiogroup"]')?.querySelectorAll<HTMLButtonElement>('[role="radio"]') ?? []
    )
    const index = radios.indexOf(event.currentTarget)
    const next =
      event.key === 'Home'
        ? 0
        : event.key === 'End'
          ? radios.length - 1
          : (index + (event.key === 'ArrowDown' || event.key === 'ArrowRight' ? 1 : -1) + radios.length) % radios.length
    radios[next]?.focus()
  }

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        data-testid="pool-routing-chip"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        aria-label={`${t('poolRouting.title')}: ${label}`}
        title={buttonTitle}
        onClick={onToggle}
        className={cn(
          'flex items-center gap-1 rounded-md px-1.5 py-1 text-[12px] hover:bg-white/[0.05]',
          state.enabled && state.resources.length > 0
            ? 'text-foreground/90 hover:text-foreground'
            : 'text-muted-foreground hover:text-foreground'
        )}
      >
        <AudioLines className="h-3.5 w-3.5" aria-hidden="true" />
        {!compact && <span className="max-w-[120px] truncate">{label}</span>}
        <ChevronDown className="h-3 w-3" aria-hidden="true" />
      </button>
      {open && (
        <div
          id={panelId}
          role="dialog"
          aria-labelledby={headingId}
          data-testid="pool-routing-panel"
          style={panelStyle}
          onKeyDown={(event) => {
            if (event.key !== 'Escape') return
            event.preventDefault()
            event.stopPropagation()
            onClose()
          }}
          className={cn(
            'z-[80] overflow-auto rounded-lg border border-white/[0.1] bg-[#161618] p-1 shadow-2xl',
            panelStyle ? 'fixed' : 'absolute bottom-full left-0 mb-1 w-80 max-w-[calc(100vw-1rem)]'
          )}
        >
          <div id={headingId} className="px-2.5 py-1 text-[10px] uppercase tracking-wide text-muted-foreground/60">
            {t('poolRouting.title')}
          </div>
          <p className="px-2.5 pb-1 text-[11px] leading-relaxed text-muted-foreground">{t('poolRouting.intro')}</p>
          <div role="radiogroup" aria-labelledby={headingId}>
            {options.map((option) => {
              const checked = state.enabled === option.enabled
              return (
                <button
                  key={String(option.enabled)}
                  type="button"
                  role="radio"
                  aria-checked={checked}
                  tabIndex={checked ? 0 : -1}
                  data-pool-routing={option.enabled ? 'on' : 'off'}
                  onClick={() => onChoose(option.enabled)}
                  onKeyDown={onRadioKeyDown}
                  className="flex w-full items-start gap-2 rounded-md px-2.5 py-2 text-left hover:bg-white/[0.05] focus-visible:bg-white/[0.05] focus-visible:outline-none"
                >
                  <span className="min-w-0 flex-1">
                    <span className="block text-[13px] text-foreground">{option.label}</span>
                    <span className="block text-[11px] text-muted-foreground">{option.desc}</span>
                  </span>
                  <Check
                    aria-hidden="true"
                    className={cn('mt-0.5 h-3.5 w-3.5 shrink-0', checked ? 'opacity-100' : 'opacity-0')}
                  />
                </button>
              )
            })}
          </div>
          {state.enabled && profiles.length > 0 && (
            <>
              <div className="mx-2 my-1 h-px bg-white/[0.08]" />
              <div data-testid="pool-routing-profile-section" className="px-2.5 py-1.5">
                <div className="mb-1.5 flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
                  <label
                    htmlFor={profileSelectId}
                    className="text-[10px] uppercase tracking-wide text-muted-foreground/60"
                  >
                    {t('poolRouting.profileLabel')}
                  </label>
                  {activeProfile && (
                    <span
                      data-testid="pool-routing-strategy"
                      className="max-w-full truncate rounded border border-white/[0.08] bg-white/[0.04] px-1.5 py-0.5 text-[10px] text-muted-foreground"
                    >
                      {t('poolRouting.strategyBadge', {
                        strategy: poolRoutingStrategyLabel(activeProfile.strategy, t),
                      })}
                    </span>
                  )}
                </div>
                <div className="relative">
                  <select
                    id={profileSelectId}
                    data-testid="pool-routing-profile"
                    aria-describedby={profileDescId}
                    value={activeProfile?.id ?? ''}
                    onChange={(event) => onChooseProfile?.(event.target.value)}
                    className="w-full min-w-0 appearance-none truncate rounded-md border border-white/[0.1] bg-[#1e1e21] py-1.5 pl-2.5 pr-7 text-[12px] text-foreground transition-colors hover:border-white/[0.18] focus-visible:border-white/[0.24] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring [color-scheme:dark]"
                  >
                    {defaultProfiles.map(profileOption)}
                    {builtinProfiles.length > 0 && (
                      <optgroup
                        label={t('poolRouting.profileGroupBuiltin')}
                        className="bg-[#1e1e21] text-muted-foreground"
                      >
                        {builtinProfiles.map(profileOption)}
                      </optgroup>
                    )}
                    {customProfiles.length > 0 && (
                      <optgroup
                        label={t('poolRouting.profileGroupCustom')}
                        className="bg-[#1e1e21] text-muted-foreground"
                      >
                        {customProfiles.map(profileOption)}
                      </optgroup>
                    )}
                  </select>
                  <ChevronDown
                    aria-hidden="true"
                    className="pointer-events-none absolute right-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground"
                  />
                </div>
                <div id={profileDescId}>
                  {activeProfile && (
                    <p
                      data-testid="pool-routing-strategy-hint"
                      className="mt-1.5 text-[11px] leading-relaxed text-muted-foreground"
                    >
                      {t(`maestro.strategyHints.${activeProfile.strategy}`)}
                    </p>
                  )}
                  <p
                    data-testid="pool-routing-coordinator-note"
                    className="mt-1 text-[11px] leading-relaxed text-muted-foreground/80"
                  >
                    {t('poolRouting.coordinatorNote')}
                  </p>
                </div>
              </div>
            </>
          )}
          {state.enabled && state.resources.length === 0 && (
            <p
              data-testid="pool-routing-empty"
              className="mx-2.5 mb-1 mt-0.5 text-[11px] leading-relaxed text-amber-300/90"
            >
              {t('poolRouting.noResources')}
            </p>
          )}
          {error && (
            <p
              role="alert"
              className="mx-2 mb-1 rounded border border-red-500/20 bg-red-500/[0.08] p-2 text-[11px] text-red-300"
            >
              {error}
            </p>
          )}
          <div className="mx-2 my-1 h-px bg-white/[0.08]" />
          <button
            type="button"
            data-testid="pool-routing-edit"
            onClick={onEditPool}
            className="flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-[13px] text-foreground hover:bg-white/[0.05] focus-visible:bg-white/[0.05] focus-visible:outline-none"
          >
            <SlidersHorizontal className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
            {t('poolRouting.editPool')}
          </button>
        </div>
      )}
    </>
  )
}

/**
 * Agent Pool routing of a Standard conversation, in its composer. Hidden while the host does not answer, answers
 * `available: false` (Maestro, or a conversation that cannot start others) or fails. A choice shows at once and goes
 * back when the host refuses it.
 */
export function PoolRoutingChip({ conversationId }: { conversationId: string }) {
  const { t } = useTranslation('chat')
  const api = useHostApi() as unknown as PoolRoutingApi & {
    onChatSettingsChanged?: (conversationId: string, cb: () => void) => () => void
  }
  const hostId = useHostId()
  const { openSettings } = useSettings()
  const ownerDocument = useChatDocument()
  const ownerWindow = useChatOwnerWindow() as Window & typeof globalThis
  const [state, setState] = useState<PoolRoutingState | null>(null)
  const [open, setOpen] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [panelStyle, setPanelStyle] = useState<CSSProperties>()
  const [compact, setCompact] = useState(false)
  const rootRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  // Every read and write takes a number; an answer that is no longer the latest is dropped.
  const requestRef = useRef(0)
  // Last host-confirmed state so overlapping failed writes never revert to an unconfirmed optimistic state.
  const confirmedRef = useRef<PoolRoutingState | null>(null)
  // Opened by the person, the dialog takes the focus; reopened to show a failure, it leaves the focus where it is.
  const focusOnOpenRef = useRef(false)

  useEffect(() => {
    let alive = true
    confirmedRef.current = null
    setState(null)
    setOpen(false)
    setError(null)
    const load = () => {
      const request = ++requestRef.current
      void readPoolRouting(api, conversationId).then((value) => {
        if (alive && request === requestRef.current) {
          confirmedRef.current = value
          setState(value)
        }
      })
    }
    load()
    let unsubscribe: (() => void) | undefined
    try {
      unsubscribe = api.onChatSettingsChanged?.(conversationId, load)
    } catch {
      unsubscribe = undefined
    }
    // Editing the Agent Pool or saved Maestro profiles ("Edit Agent Pool…") changes what this chat can route to.
    const unsubscribePool = subscribeMaestroConfigChanged(load)
    return () => {
      alive = false
      requestRef.current += 1
      unsubscribe?.()
      unsubscribePool()
    }
  }, [api, conversationId])

  const shown = state !== null
  useEffect(() => {
    const toolbar = rootRef.current?.parentElement
    if (!shown || !toolbar || typeof ownerWindow.ResizeObserver === 'undefined') return
    const observer = new ownerWindow.ResizeObserver(([entry]) => setCompact(entry.contentRect.width < COMPACT_BELOW))
    observer.observe(toolbar)
    return () => observer.disconnect()
  }, [ownerWindow, shown])

  const place = useCallback(() => {
    const root = rootRef.current
    if (!root) return
    setPanelStyle(
      fixedPanelPlacement(root, {
        width: Math.min(PANEL_WIDTH, Math.max(0, ownerWindow.innerWidth - 16)),
        estimatedHeight: PANEL_HEIGHT,
        constrainHeight: true,
      }).style
    )
  }, [ownerWindow])

  useEffect(() => {
    if (!open) return
    const onDoc = (event: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) setOpen(false)
    }
    const reposition = () => place()
    ownerDocument.addEventListener('mousedown', onDoc)
    ownerWindow.addEventListener('resize', reposition)
    ownerWindow.addEventListener('scroll', reposition, true)
    // Opening moves the focus to the active choice, as a radio group does; the dialog is rendered by now.
    if (focusOnOpenRef.current)
      rootRef.current?.querySelector<HTMLButtonElement>('[role="radio"][aria-checked="true"]')?.focus()
    focusOnOpenRef.current = false
    return () => {
      ownerDocument.removeEventListener('mousedown', onDoc)
      ownerWindow.removeEventListener('resize', reposition)
      ownerWindow.removeEventListener('scroll', reposition, true)
    }
  }, [open, ownerDocument, ownerWindow, place])

  useEffect(() => {
    if (open) place()
  }, [open, place, state?.enabled, state?.profiles?.length, state?.resources.length, error])

  const close = () => {
    setOpen(false)
    triggerRef.current?.focus()
  }

  const applyChoice = ({
    enabled,
    profileId,
    keepOpen,
  }: {
    enabled: boolean
    profileId?: string
    keepOpen: boolean
  }) => {
    if (!state) return
    if (!keepOpen) close()
    const sameProfile = profileId === undefined || state.profileId === profileId
    if (state.enabled === enabled && sameProfile) return
    const request = ++requestRef.current
    setError(null)
    let latestShown: PoolRoutingState | null = null
    void choosePoolRouting({
      api,
      conversationId,
      current: state,
      enabled,
      profileId,
      show: (next) => {
        latestShown = next
        setState(next)
      },
      isLatest: () => request === requestRef.current,
    }).then((outcome) => {
      if (request !== requestRef.current) return
      if (outcome === 'saved' || outcome === 'hidden') {
        confirmedRef.current = latestShown
        return
      }
      if (outcome !== 'failed') return
      // The chip went back to the previous choice; restore the last host-confirmed state and show the error.
      if (confirmedRef.current) setState(confirmedRef.current)
      setError(t('poolRouting.saveFailed'))
      place()
      setOpen(true)
    })
  }

  const choose = (enabled: boolean) => {
    if (!state) return
    const hasProfiles = (state.profiles?.length ?? 0) > 0
    applyChoice({ enabled, keepOpen: enabled && !state.enabled && hasProfiles })
  }

  const chooseProfile = (profileId: string) => {
    if (!state || !profileId) return
    applyChoice({ enabled: true, profileId, keepOpen: true })
  }

  if (!state) return null
  return (
    <div
      ref={rootRef}
      className="relative"
      onBlur={(event) => {
        // Tabbing out closes it; a click elsewhere is handled on mousedown, and one on its own text keeps it open.
        const next = event.relatedTarget as Node | null
        if (open && next && !event.currentTarget.contains(next)) setOpen(false)
      }}
    >
      <PoolRoutingChipView
        state={state}
        open={open}
        error={error}
        compact={compact}
        panelStyle={panelStyle}
        triggerRef={triggerRef}
        onToggle={() => {
          if (open) return setOpen(false)
          setError(null)
          place()
          focusOnOpenRef.current = true
          setOpen(true)
        }}
        onChoose={choose}
        onChooseProfile={chooseProfile}
        onEditPool={() => {
          setOpen(false)
          openSettings('chat', { chatTab: 'maestro', hostId })
        }}
        onClose={close}
      />
    </div>
  )
}
