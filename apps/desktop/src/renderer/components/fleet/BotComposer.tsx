import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
  FLEET_FILES_FEATURE,
  FLEET_MEDIA_ATTACHMENTS_FEATURE,
  FLEET_PARALLEL_TURNS_FEATURE,
} from '@maestrly/bot-fleet-protocol'
import type { FleetBot, FleetSelection, FleetSelectionOption } from '@maestrly/bot-fleet-protocol'
import type { FleetOutgoingAttachment } from '../../../preload/api-fleet'
import type { ChatSlashCommand } from '../../../shared/chat'
import { isDuplicatePeerName, type PeerMentionOption } from '../../../shared/chat-peer-mentions'
import { ChatComposer, type UIAttachment } from '@/components/chat/ChatComposer'
import { ConfirmDialog } from '@/components/ui/confirm-dialog'
import { ChatPlusMenu } from '@/components/chat/ChatPlusMenu'
import { ChatSkillsMenu } from '@/components/chat/ChatSkillsMenu'
import { ChatModelChip } from '@/components/chat/ChatModelChip'
import { ChatPermModePicker } from '@/components/chat/ChatPermModePicker'
import { ChatContextMeterDisplay } from '@/components/chat/ChatContextMeter'
import { ChatReasoningPicker } from '@/components/chat/ChatReasoningPicker'
import { FastModeChip } from '@/components/chat/ChatFastModeToggle'
import { ChatMicButton } from '@/components/chat/ChatMicButton'
import { appendDictation } from '@/lib/dictation'
import { ContextCompactionStatus } from '@/components/chat/ContextCompactionStatus'
import { BackgroundCompactionStatus } from '@/components/chat/BackgroundCompactionStatus'
import { botChatComposerSource } from '@/components/chat/chat-composer-source'
import { backgroundCompactionState, compactionProgress } from '@/lib/fleet/compaction'
import { fleetErrorMessage } from '@/lib/fleet/errors'
import {
  attachmentKind,
  attachmentMediaType,
  fleetUsageLimit,
  formatFleetTokens,
  formatFleetUsage,
  readBotDraft,
  selectionPatch,
  validateAttachments,
  writeBotDraft,
} from '@/lib/fleet/composer'
import { peerGroups } from '@/lib/fleet/create-bot'
import { hasEnvironments } from '@/lib/fleet/environments'
import { environmentScreenAvailability } from '@/lib/fleet/provisioning'
import { botEnvironments, environmentOf } from '@/lib/fleet/selectors'
import type { FleetController } from '@/lib/fleet/use-fleet'
import { primaryWorking } from '@/lib/fleet/turns'

type PendingImage = { file: File; attachment: UIAttachment }
/** A bot mentioned with `@` that this one may not talk to yet, waiting for the owner to allow it. */
type PeerConfirm = { peer: PeerMentionOption; busy: boolean; error: string | null }

export function BotComposer({
  bot,
  fleet,
  onOpenScreen,
  onOpenSettings,
  onOpenEnvironmentScreen,
  onOpenEnvironmentSettings,
  citation = null,
  onCitationSent,
}: {
  bot: FleetBot
  fleet: FleetController
  onOpenScreen: () => void
  onOpenSettings: () => void
  /** A bot of an environment manages skills, accounts and MCP servers on its environment's screen. */
  onOpenEnvironmentScreen?: () => void
  onOpenEnvironmentSettings?: (target: 'skills' | 'mcp') => void
  /** The routine run the next message refers to, cleared once it is sent. */
  citation?: string | null
  onCitationSent?: () => void
}) {
  const { t } = useTranslation('fleet')
  const serverId = fleet.serverId
  const [draftState, setDraftState] = useState(() => ({ botId: bot.id, text: readBotDraft(bot.id) }))
  const draft = draftState.botId === bot.id ? draftState.text : readBotDraft(bot.id)
  // Bound to the bot it was created for: a send that finishes after switching bots clears that bot's draft only.
  const setDraft = useCallback(
    (next: string | ((previous: string) => string)) => {
      const botId = bot.id
      setDraftState((previous) => {
        const base = previous.botId === botId ? previous.text : readBotDraft(botId)
        const text = typeof next === 'function' ? next(base) : next
        writeBotDraft(botId, text)
        return { botId, text }
      })
    },
    [bot.id]
  )
  const [images, setImages] = useState<PendingImage[]>([])
  const imagesRef = useRef(images)
  imagesRef.current = images
  const [options, setOptions] = useState<FleetSelectionOption[]>([])
  const [current, setCurrent] = useState<FleetSelection | null>(null)
  const [commands, setCommands] = useState<ChatSlashCommand[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const onOpenScreenRef = useRef(onOpenScreen)
  onOpenScreenRef.current = onOpenScreen
  const onOpenEnvironmentScreenRef = useRef(onOpenEnvironmentScreen)
  onOpenEnvironmentScreenRef.current = onOpenEnvironmentScreen
  const onOpenEnvironmentSettingsRef = useRef(onOpenEnvironmentSettings)
  onOpenEnvironmentSettingsRef.current = onOpenEnvironmentSettings
  // An environment still on an image from before environments has no environment screen: its settings open in the
  // bot's browser area, with a takeover, as they did before environments.
  const environment = hasEnvironments(fleet.state.connection)
    ? environmentOf(fleet.state.snapshot.environments, bot)
    : undefined
  const oldImage = environment !== undefined && environmentScreenAvailability(environment) === 'restart-environment'
  const environmentId = hasEnvironments(fleet.state.connection) && !oldImage ? bot.environmentId : null
  const takeoverStateRef = useRef(bot.takeover.state)
  takeoverStateRef.current = bot.takeover.state
  // `bot` changes on every status/usage event; keep the source (and the command reload it drives) stable.
  const botSource = useMemo(
    () =>
      botChatComposerSource(
        serverId,
        { id: bot.id, ceiling: bot.ceiling },
        () => onOpenScreenRef.current(),
        () => takeoverStateRef.current
      ),
    [serverId, bot.id, bot.ceiling]
  )
  // Skills, accounts and MCP servers belong to the bot's environment. Its Maestrly shows its settings on the
  // environment screen, never in the bot's browser area, and that screen needs no takeover of the bot.
  const source = useMemo(
    () =>
      environmentId && botSource.bot
        ? {
            ...botSource,
            bot: {
              ...botSource.bot,
              manage: async (target: 'skills' | 'mcp') => {
                if (onOpenEnvironmentSettingsRef.current) {
                  onOpenEnvironmentSettingsRef.current(target)
                  return
                }
                await window.api.fleetEnvironmentUiOpen(serverId, environmentId, target)
                onOpenEnvironmentScreenRef.current?.()
              },
            },
          }
        : botSource,
    [botSource, environmentId]
  )
  // A moving bot runs nowhere until it arrives: its conversation is read-only meanwhile.
  const locked = !!bot.move || ['paused', 'human', 'offline', 'starting', 'setup'].includes(bot.status)

  // Every bot the settings offer as a peer, itself excluded, marked by whether it may talk to this one already.
  const snapshotBots = fleet.state.snapshot.bots
  const snapshotEnvironments = fleet.state.snapshot.environments
  const withEnvironments = hasEnvironments(fleet.state.connection)
  const peers = useMemo<PeerMentionOption[]>(
    () =>
      peerGroups(snapshotBots, withEnvironments ? botEnvironments(snapshotEnvironments) : undefined, bot.id).flatMap(
        (group) =>
          group.bots.map((peer) => ({
            id: peer.id,
            name: peer.name,
            role: peer.role,
            tint: peer.tint,
            avatar: peer.avatar,
            environment: group.environment?.name ?? null,
            enabled: bot.talksTo.includes(peer.id),
          }))
      ),
    [snapshotBots, snapshotEnvironments, withEnvironments, bot.id, bot.talksTo]
  )
  const [peerConfirm, setPeerConfirm] = useState<PeerConfirm | null>(null)
  const peerDecision = useRef<((allowed: boolean) => void) | null>(null)
  const settlePeer = useCallback((allowed: boolean) => {
    peerDecision.current?.(allowed)
    peerDecision.current = null
    setPeerConfirm(null)
  }, [])
  // Another bot, or leaving, answers "no" for a question still open.
  useEffect(() => () => settlePeer(false), [bot.id, settlePeer])
  const peerBusy = useRef(false)
  peerBusy.current = !!peerConfirm?.busy
  // Stable, so the dialog keeps its focus handling through the busy state; nothing cancels a change on its way.
  const cancelPeer = useCallback(() => {
    if (!peerBusy.current) settlePeer(false)
  }, [settlePeer])
  const pickPeer = (peer: PeerMentionOption): boolean | Promise<boolean> => {
    if (peer.enabled) return true
    peerDecision.current?.(false)
    return new Promise<boolean>((resolve) => {
      peerDecision.current = resolve
      setPeerConfirm({ peer, busy: false, error: null })
    })
  }
  // The same change as the settings: the gateway allows the pair both ways and updates both bots.
  const allowPeer = async () => {
    if (!peerConfirm || peerConfirm.busy) return
    const { peer } = peerConfirm
    setPeerConfirm({ peer, busy: true, error: null })
    try {
      const talksTo = bot.talksTo.includes(peer.id) ? bot.talksTo : [...bot.talksTo, peer.id]
      const updated = await window.api.fleetUpdateBot(serverId, bot.id, { talksTo })
      fleet.dispatch({ type: 'event', value: { type: 'bot.updated', at: new Date().toISOString(), bot: updated } })
      settlePeer(true)
    } catch (cause) {
      setPeerConfirm((current) =>
        current?.peer.id === peer.id ? { ...current, busy: false, error: fleetErrorMessage(cause) } : current
      )
    }
  }

  const reloadCommands = useCallback(() => {
    void source
      .chatCommands()
      .then((result) =>
        setCommands([
          { name: 'compact', description: t('chat:view.cmdCompact'), kind: 'action', action: 'compact' },
          ...result.skills.map((skill) => ({
            name: skill.name,
            description: skill.description,
            kind: 'skill' as const,
            argumentHint: skill.argumentHint,
          })),
          ...result.prompts.map((prompt) => ({
            name: prompt.name,
            description: prompt.description,
            kind: 'prompt' as const,
            content: prompt.content,
          })),
          ...result.project.map((project) => ({
            name: project.name,
            description: project.description,
            kind: 'project' as const,
            content: project.content,
          })),
        ])
      )
      .catch((cause) => setError(fleetErrorMessage(cause)))
  }, [source, t])
  useEffect(() => {
    if (locked) return
    reloadCommands()
    const onSkillsChanged = () => reloadCommands()
    window.addEventListener('maestrly:skills-changed', onSkillsChanged)
    return () => window.removeEventListener('maestrly:skills-changed', onSkillsChanged)
  }, [locked, reloadCommands])
  useEffect(() => {
    if (locked) return
    let alive = true
    void window.api
      .fleetListSelections(serverId, bot.id)
      .then((result) => {
        if (!alive) return
        setOptions(result.options)
        setCurrent(result.current)
      })
      .catch((cause) => {
        if (alive) setError(fleetErrorMessage(cause))
      })
    return () => {
      alive = false
    }
  }, [bot.id, locked])
  useEffect(() => {
    setImages((previous) => {
      previous.forEach(({ attachment }) => URL.revokeObjectURL(attachment.previewUrl ?? ''))
      return []
    })
    setError(null)
  }, [bot.id])
  useEffect(
    () => () => imagesRef.current.forEach(({ attachment }) => URL.revokeObjectURL(attachment.previewUrl ?? '')),
    []
  )

  const filesEnabled =
    fleet.state.connection.features.includes(FLEET_FILES_FEATURE) && bot.capabilities.includes(FLEET_FILES_FEATURE)
  const mediaEnabled =
    fleet.state.connection.features.includes(FLEET_MEDIA_ATTACHMENTS_FEATURE) &&
    bot.capabilities.includes(FLEET_MEDIA_ATTACHMENTS_FEATURE)
  const addFiles = (files: File[]) => {
    if (!files.length) return
    const kinds = files.map((file) => attachmentKind(file))
    if (!mediaEnabled && kinds.some((kind) => kind === 'audio' || kind === 'video')) {
      setError(t('composer.attachmentError.mediaUnsupported'))
      return
    }
    if (!filesEnabled && kinds.some((kind) => kind === 'pdf' || kind === 'text')) {
      setError(t('composer.attachmentError.unsupported'))
      return
    }
    const issue = validateAttachments(
      imagesRef.current.map((image) => image.file),
      files
    )
    if (issue) {
      setError(t(`composer.attachmentError.${issue}`))
      return
    }
    setImages((previous) => [
      ...previous,
      ...files.map((file) => {
        const kind = attachmentKind(file)!
        return {
          file,
          attachment: {
            id: crypto.randomUUID(),
            name: file.name,
            mediaType: attachmentMediaType(file)!,
            kind,
            byteSize: file.size,
            previewUrl: kind === 'image' ? URL.createObjectURL(file) : undefined,
          },
        }
      }),
    ])
    setError(null)
  }
  const removeAttachment = (id: string) =>
    setImages((previous) =>
      previous.filter((image) => {
        if (image.attachment.id !== id) return true
        URL.revokeObjectURL(image.attachment.previewUrl ?? '')
        return false
      })
    )
  const changeSelection = async (change: {
    model?: FleetSelectionOption | null
    reasoning?: string | null
    fastMode?: boolean
  }) => {
    const next = selectionPatch(current, change)
    if (!next && !('model' in change)) return
    try {
      setError(null)
      await source.bot?.updateSelection(next)
      const result = await window.api.fleetListSelections(serverId, bot.id)
      setOptions(result.options)
      setCurrent(result.current)
      await fleet.refresh()
    } catch (cause) {
      setError(fleetErrorMessage(cause))
    }
  }
  const send = async (text: string) => {
    if (busy || locked) return
    if (
      !mediaEnabled &&
      imagesRef.current.some(({ attachment }) => attachment.kind === 'audio' || attachment.kind === 'video')
    ) {
      setError(t('composer.attachmentError.mediaUnsupported'))
      return
    }
    if (
      !filesEnabled &&
      imagesRef.current.some(({ attachment }) => attachment.kind === 'pdf' || attachment.kind === 'text')
    ) {
      setError(t('composer.attachmentError.unsupported'))
      return
    }
    setBusy(true)
    setError(null)
    try {
      const attachments: FleetOutgoingAttachment[] = await Promise.all(
        imagesRef.current.map(async ({ file, attachment }) => ({
          kind: attachment.kind as FleetOutgoingAttachment['kind'],
          name: file.name,
          mediaType: attachment.mediaType as FleetOutgoingAttachment['mediaType'],
          data: new Uint8Array(await file.arrayBuffer()),
        }))
      )
      await window.api.fleetSendMessage(serverId, bot.id, text.trim(), attachments, citation)
      if (citation) onCitationSent?.()
      setDraft('')
      setImages((previous) => {
        previous.forEach(({ attachment }) => URL.revokeObjectURL(attachment.previewUrl ?? ''))
        return []
      })
      await fleet.loadTranscript(bot.id)
    } catch (cause) {
      setError(
        String(cause).includes('FLEET_MEDIA_UNSUPPORTED')
          ? t('composer.attachmentError.mediaUnsupported')
          : String(cause).includes('FLEET_FILES_UNSUPPORTED')
            ? t('composer.attachmentError.unsupported')
            : String(cause).includes('FLEET_ATTACHMENT_INVALID')
              ? t('composer.attachmentError.invalid')
              : fleetErrorMessage(cause)
      )
    } finally {
      setBusy(false)
    }
  }
  const compact = async () => {
    setError(null)
    try {
      const result = await source.chatCompact()
      if (!result.ok)
        setError(
          t(`composer.compactError.${result.error ?? 'failed'}`, { defaultValue: t('composer.compactError.failed') })
        )
    } catch (cause) {
      setError(fleetErrorMessage(cause))
    }
  }
  const option = options.find((item) => item.providerId === current?.providerId && item.modelId === current.modelId)
  const usage = bot.usage && formatFleetUsage(bot.usage)
  const usagePct =
    bot.usage?.contextUsedTokens != null && bot.usage.contextWindowTokens
      ? bot.usage.contextUsedTokens / bot.usage.contextWindowTokens
      : null
  const usageLimit = bot.usage ? fleetUsageLimit(bot.usage, bot.compaction) : null
  return (
    <>
      <ChatComposer
        value={draft}
        onChange={setDraft}
        // Only this conversation's own turn streams here; a routine run's is stopped from its own conversation.
        streaming={primaryWorking(bot)}
        sendWhileStreaming
        disabled={locked || busy}
        disabledPlaceholder={
          locked
            ? bot.move
              ? t('composer.moving')
              : bot.status === 'setup' && bot.activity?.kind === 'setup' && bot.activity.need === 'compaction'
                ? t('composer.setupCompaction')
                : t(`composer.${bot.status}`)
            : undefined
        }
        placeholder={t(peers.length ? 'composer.placeholderPeers' : 'composer.placeholder', { name: bot.name })}
        peers={peers}
        onPickPeer={pickPeer}
        onSend={({ text }) => void send(text)}
        onStop={() =>
          // Only this conversation's turn stops: the bot's routine runs and other conversations keep working.
          void (
            fleet.state.connection.features.includes(FLEET_PARALLEL_TURNS_FEATURE)
              ? window.api.fleetCancelTurn(serverId, bot.id, 'primary')
              : window.api.fleetBotAction(serverId, bot.id, 'cancel')
          ).catch((cause) => setError(fleetErrorMessage(cause)))
        }
        attachments={images.map((image) => image.attachment)}
        onAddFiles={addFiles}
        onRemoveAttachment={removeAttachment}
        commands={commands}
        onPickCommand={(command) => {
          if (command.kind === 'action' && command.action === 'compact') {
            setDraft('')
            void compact()
          } else
            setDraft(
              command.kind === 'skill'
                ? `/${command.name} `
                : (command.content ?? '').replace(/\$ARGUMENTS/g, '').trim()
            )
        }}
        micSlot={
          <ChatMicButton
            onTranscribed={(text) => setDraft((previous) => appendDictation(previous, text))}
            onSendDictation={(text) => {
              if (busy || locked) return false
              void send(appendDictation(draft, text))
              return true
            }}
            disabled={locked || busy}
          />
        }
        leftSlot={
          <>
            <ChatPlusMenu
              conversationId={bot.id}
              mode="agent"
              onAddFiles={addFiles}
              fontScale={1}
              onFontScale={() => {}}
              source={source}
              manageMcpLabel={
                onOpenEnvironmentSettings
                  ? t('composer.manageMcpSettings')
                  : environmentId
                    ? t('composer.manageMcpEnvironment')
                    : t('composer.manageMcp')
              }
            />
            <ChatSkillsMenu
              conversationId={bot.id}
              onChanged={reloadCommands}
              source={source}
              manageSkillsLabel={
                onOpenEnvironmentSettings
                  ? t('composer.manageSkillsSettings')
                  : environmentId
                    ? t('composer.manageSkillsEnvironment')
                    : t('composer.manageSkills')
              }
              emptySkillsLabel={t('composer.noSkills')}
            />
            {option && option.efforts.length > 0 && (
              <ChatReasoningPicker
                value={current?.reasoning ?? 'off'}
                efforts={option.efforts}
                allowUltra={false}
                onChange={(reasoning) => void changeSelection({ reasoning: reasoning === 'off' ? null : reasoning })}
              />
            )}
            {option?.fastMode && (
              <FastModeChip
                enabled={current?.fastMode ?? false}
                onToggle={() => void changeSelection({ fastMode: !current?.fastMode })}
              />
            )}
            <ChatModelChip
              conversationId={bot.id}
              source={source}
              value={bot.selection}
              defaultLabel={t('composer.defaultModel')}
              onSelect={(model) =>
                void changeSelection({
                  model:
                    options.find((item) => item.providerId === model.providerId && item.modelId === model.modelId) ??
                    null,
                })
              }
              onSelectDefault={() => void changeSelection({ model: null })}
            />
          </>
        }
        metaSlot={
          <>
            <ChatPermModePicker conversationId={bot.id} source={source} />
            <div className="ml-auto flex min-w-0 flex-wrap items-center justify-end gap-x-2 gap-y-1">
              <ContextCompactionStatus progress={compactionProgress(bot.compactionState?.progress)} />
              <BackgroundCompactionStatus
                conversationId={bot.id}
                state={backgroundCompactionState(bot.compactionState?.background)}
                onRetry={() => source.chatBackgroundCompactionRetry()}
                onOpenSettings={onOpenSettings}
              />
              {usage && (
                <ChatContextMeterDisplay
                  text={usage}
                  title={
                    t('composer.usageTooltip', {
                      quality:
                        bot.usage?.contextQuality === 'measured' ? t('composer.measured') : t('composer.estimated'),
                    }) +
                    (usageLimit !== null
                      ? ' ' + t('composer.usageLimited', { limit: formatFleetTokens(usageLimit) })
                      : '')
                  }
                  pct={usagePct}
                  activeLimit={usageLimit !== null}
                />
              )}
            </div>
          </>
        }
      />
      {error && (
        <p role="alert" className="mt-2 text-xs text-destructive">
          {error}
        </p>
      )}
      {peerConfirm && (
        <ConfirmDialog
          title={t('composer.peerConfirm.title', {
            name:
              peerConfirm.peer.environment && isDuplicatePeerName(peers, peerConfirm.peer.name)
                ? `${peerConfirm.peer.name} (${peerConfirm.peer.environment})`
                : peerConfirm.peer.name,
          })}
          message={t('composer.peerConfirm.message', {
            name:
              peerConfirm.peer.environment && isDuplicatePeerName(peers, peerConfirm.peer.name)
                ? `${peerConfirm.peer.name} (${peerConfirm.peer.environment})`
                : peerConfirm.peer.name,
            bot: bot.name,
          })}
          confirmLabel={t('composer.peerConfirm.confirm')}
          cancelLabel={t('composer.peerConfirm.cancel')}
          busy={peerConfirm.busy}
          error={peerConfirm.error}
          onCancel={cancelPeer}
          onConfirm={() => void allowPeer()}
        />
      )}
    </>
  )
}
