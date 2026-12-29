import {
  FLEET_FILES_FEATURE,
  FLEET_MESSAGE_TEXT_MAX,
  type FleetBot,
  type FleetRoutineRun,
} from '@maestrly/bot-fleet-protocol'
import { useCallback, useEffect, useImperativeHandle, useRef, useState, type ReactNode, type Ref } from 'react'
import {
  AccessibilityInfo,
  Alert,
  Keyboard,
  Linking,
  Platform,
  Pressable,
  TextInput,
  type TextInputInstance,
  useWindowDimensions,
  View,
} from 'react-native'
import { router } from 'expo-router'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { appendDictation } from '../../dictation/session'
import { useDictation } from '../../dictation/useDictation'
import { validateAttachments, type AttachmentIssue, type OutboxAttachment } from '../../fleet/attachments'
import { useFleet, useFleetController } from '../../fleet/react'
import { botWorksHere } from '../../fleet/selectors'
import type { FleetState } from '../../fleet/state'
import { useI18n } from '../../i18n'
import { useServers } from '../../servers/ServersProvider'
import { useTheme } from '../../theme/ThemeProvider'
import { fonts } from '../../theme/tokens'
import { Icon } from '../icons'
import { CitationChip } from '../lanes/RunMarker'
import { IconButton } from '../primitives/IconButton'
import { AppText } from '../primitives/Text'
import { AttachmentChips } from './AttachmentChips'
import { AttachSheet } from './AttachSheet'
import { COMPOSER_MIN_HEIGHT, composerInputMaxHeight } from './composer-layout'
import { Listening } from './Listening'
import { SetupPill } from './SetupPill'
import { useClipboardImage } from './useClipboardImage'
import { useKeyboardHeight } from '../useKeyboardHeight'

/** Unsent text per conversation, kept while the app runs so leaving one and coming back keeps what was being written. */
const drafts = new Map<string, string>()
const selectFiles = (state: FleetState) => state.features.includes(FLEET_FILES_FEATURE)
const selectOnline = (state: FleetState) => state.connection === 'open'

/** A failed send whose message is for the person, shown instead of the generic one. */
export class ShownError extends Error {}

/** Drops the draft of a conversation, such as the new chat's once it is sent. */
export const clearDraft = (key: string) => drafts.delete(key)

export type ComposerEditing = {
  itemId: string
  text: string
  /** Header label above the field while editing; defaults to editing the last sent message. */
  title?: string
  /** Accessibility label of the confirm button; defaults to `edit.save`. */
  saveLabel?: string
  /** Allows saving empty text when the edited message still carries attachments. */
  allowEmpty?: boolean
}

/**
 * The message field with its attachments, setup pill and send button, for a bot or a chat. Sending clears the field
 * at once: the message then shows in the conversation, waiting on the phone until the server takes it.
 */
export function ComposerShell({
  draftKey,
  placeholder,
  filesEnabled,
  setup,
  stopLabel,
  onStop,
  onSend,
  disabled,
  inputRef,
  initialText,
  editing = null,
  onEdit,
  onCancelEdit,
  above,
}: {
  draftKey: string
  placeholder: string
  filesEnabled: boolean
  setup: ReactNode
  /** What the next message carries besides its text, shown over the field: such as the routine run it cites. */
  above?: ReactNode
  /** Set while a turn runs: an empty field turns the send button into a stop button. */
  stopLabel: string | null
  onStop: () => Promise<unknown>
  onSend: (text: string, attachments: OutboxAttachment[]) => Promise<unknown>
  disabled?: boolean
  inputRef?: Ref<TextInputInstance>
  initialText?: string
  /** A message being edited: its text fills the field, and sending replaces the message with it. */
  editing?: ComposerEditing | null
  /** Rejects with an error whose message tells the person why the edit did not go through. */
  onEdit?: (text: string) => Promise<unknown>
  onCancelEdit?: () => void
}) {
  const { palette } = useTheme()
  const { t } = useI18n()
  const insets = useSafeAreaInsets()
  const [text, setTextState] = useState(() => drafts.get(draftKey) ?? initialText ?? '')
  const [attachments, setAttachments] = useState<OutboxAttachment[]>([])
  const [issue, setIssue] = useState<AttachmentIssue | null>(null)
  const window = useWindowDimensions()
  const keyboardHeight = useKeyboardHeight()
  const keyboardOpen = keyboardHeight > 0
  const maxHeight = composerInputMaxHeight({
    windowHeight: window.height,
    keyboardHeight,
    topInset: insets.top,
    bottomInset: insets.bottom,
  })
  // Only the web measures the text itself: a native multiline field already grows with it up to `maxHeight`.
  const [height, setHeight] = useState(COMPOSER_MIN_HEIGHT)
  const [picking, setPicking] = useState(false)
  const [focused, setFocused] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | boolean>(false)

  const latestText = useRef(text)
  latestText.current = text
  const field = useRef<TextInputInstance>(null)
  useImperativeHandle(inputRef, () => field.current as TextInputInstance)
  const editingId = editing?.itemId ?? null
  const editingRef = useRef(editingId)
  editingRef.current = editingId
  const showText = useCallback((value: string) => {
    // A web textarea never measures shorter than its height: shrink it, and the next measure grows it back.
    if (Platform.OS === 'web' && value.length < latestText.current.length) setHeight(COMPOSER_MIN_HEIGHT)
    latestText.current = value
    setTextState(value)
  }, [])
  const setText = useCallback(
    (value: string) => {
      showText(value)
      // An edit is not a draft: the draft waits, as it was, until the edit ends.
      if (editingRef.current) return
      if (value) drafts.set(draftKey, value)
      else drafts.delete(draftKey)
    },
    [draftKey, showText]
  )
  const editingText = editing?.text ?? ''
  const wasEditing = useRef(false)
  useEffect(() => {
    if (editingId) {
      wasEditing.current = true
      setError(false)
      showText(editingText)
      const timer = setTimeout(() => field.current?.focus(), 50)
      return () => clearTimeout(timer)
    }
    if (!wasEditing.current) return
    wasEditing.current = false
    setError(false)
    showText(drafts.get(draftKey) ?? '')
  }, [editingId, editingText, draftKey, showText])
  const dictation = useDictation((heard) => setText(appendDictation(latestText.current, heard)))
  const listening = dictation.state.phase !== 'idle'
  const transcribing = dictation.state.phase === 'transcribing'
  const dictationIssue = dictation.state.phase === 'idle' ? dictation.state.issue : null
  // A failed transcription kept its recording, which Try again sends to the server again.
  const dictationRetry = dictation.state.phase === 'idle' && dictation.state.retry === true
  const add = (picked: OutboxAttachment[]) => {
    const problem = validateAttachments(attachments, picked, filesEnabled)
    setIssue(problem)
    if (!problem) setAttachments((current) => [...current, ...picked])
  }
  const clipboard = useClipboardImage(!editingId)
  async function pasteImage() {
    try {
      const pasted = await clipboard.paste()
      if (pasted) add([pasted])
    } catch {
      setError(t('attach.pasteFailed'))
    }
  }
  const empty = !text.trim() && attachments.length === 0 && !(editingId && editing?.allowEmpty)
  const stoppable = stopLabel !== null && empty && !editingId

  async function send() {
    if (empty || busy) return
    const body = text.trim()
    if (editingId && onEdit) {
      setBusy(true)
      setError(false)
      try {
        await onEdit(body)
        Keyboard.dismiss()
      } catch (cause) {
        setError(cause instanceof Error && cause.message ? cause.message : true)
      } finally {
        setBusy(false)
      }
      return
    }
    const files = attachments
    setBusy(true)
    setError(false)
    try {
      await onSend(body, files)
      setText('')
      setAttachments([])
      setIssue(null)
      // Sent, or waiting on the phone until the server is reachable: the keyboard makes way for the conversation.
      Keyboard.dismiss()
    } catch (cause) {
      // What was written stays in the field, to send again.
      setError(cause instanceof ShownError && cause.message ? cause.message : true)
    } finally {
      setBusy(false)
    }
  }

  async function stop() {
    setBusy(true)
    try {
      await onStop()
    } catch {
      setError(true)
    } finally {
      setBusy(false)
    }
  }

  return (
    <View
      style={{
        flexShrink: 1,
        paddingHorizontal: 12,
        paddingTop: 4,
        // KeyboardAvoidingView already pads to the top of the keyboard, which sits above the home indicator.
        paddingBottom: keyboardOpen ? 6 : insets.bottom + 6,
      }}
    >
      {issue || error ? (
        <AppText
          accessibilityRole="alert"
          style={{ marginHorizontal: 8, marginBottom: 6, fontSize: 13, color: palette.brick }}
        >
          {issue ? t(`attach.error.${issue}`) : typeof error === 'string' ? error : t('composer.failed')}
        </AppText>
      ) : dictationIssue ? (
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, marginHorizontal: 8, marginBottom: 6 }}>
          <AppText accessibilityRole="alert" style={{ flex: 1, fontSize: 13, color: palette.brick }}>
            {t(`dictation.error.${dictationIssue}`)}
          </AppText>
          {dictationIssue === 'denied' ? (
            <Pressable
              accessibilityRole="button"
              hitSlop={12}
              onPress={() => {
                dictation.dismiss()
                void Linking.openSettings().catch(() => {})
              }}
            >
              <AppText style={{ fontSize: 13, color: palette.brass, fontFamily: fonts.bodySemi }}>
                {t('dictation.openSettings')}
              </AppText>
            </Pressable>
          ) : null}
          {dictationIssue === 'keyRejected' || dictationIssue === 'notConfigured' ? (
            <Pressable
              accessibilityRole="button"
              hitSlop={12}
              onPress={() => {
                dictation.dismiss()
                router.push('/settings')
              }}
            >
              <AppText style={{ fontSize: 13, color: palette.brass, fontFamily: fonts.bodySemi }}>
                {t('dictation.openDictationSettings')}
              </AppText>
            </Pressable>
          ) : null}
          {dictationRetry ? (
            <Pressable accessibilityRole="button" hitSlop={12} onPress={dictation.retry}>
              <AppText style={{ fontSize: 13, color: palette.brass, fontFamily: fonts.bodySemi }}>
                {t('dictation.retry')}
              </AppText>
            </Pressable>
          ) : null}
        </View>
      ) : null}
      {above && !editingId ? <View style={{ marginHorizontal: 4, marginBottom: 6 }}>{above}</View> : null}
      {editingId ? (
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, marginHorizontal: 8, marginBottom: 6 }}>
          <Icon name="pencil" size={14} color={palette.brass} />
          <AppText variant="small" style={{ flex: 1, color: palette.brass, fontFamily: fonts.bodySemi }}>
            {editing?.title ?? t('edit.editing')}
          </AppText>
          <Pressable accessibilityRole="button" hitSlop={12} disabled={busy} onPress={() => onCancelEdit?.()}>
            <AppText variant="small" tone="muted" style={{ fontFamily: fonts.bodySemi }}>
              {t('common.cancel')}
            </AppText>
          </Pressable>
        </View>
      ) : null}
      <View
        style={{
          flexShrink: 1,
          paddingVertical: 8,
          paddingRight: 8,
          paddingLeft: 8,
          borderRadius: 26,
          borderWidth: 1,
          borderColor: palette.line,
          backgroundColor: palette.raised,
        }}
      >
        <AttachmentChips
          attachments={attachments}
          onRemove={(uri) => {
            setAttachments((current) => current.filter((item) => item.uri !== uri))
            setIssue(null)
          }}
        />
        {listening ? (
          <Listening
            starting={dictation.state.phase === 'starting'}
            transcribing={transcribing}
            text={dictation.state.phase === 'listening' ? dictation.state.text : ''}
            level={dictation.state.phase === 'listening' ? dictation.state.level : undefined}
          />
        ) : null}
        {clipboard.available && focused && !listening ? (
          <Pressable
            accessibilityRole="button"
            onPress={() => void pasteImage()}
            hitSlop={6}
            style={({ pressed }) => ({
              alignSelf: 'flex-start',
              flexDirection: 'row',
              alignItems: 'center',
              gap: 6,
              marginLeft: 4,
              marginBottom: 2,
              paddingVertical: 6,
              paddingHorizontal: 11,
              borderRadius: 15,
              backgroundColor: pressed ? palette.line : palette.surface,
            })}
          >
            <Icon name="clipboard" size={14} color={palette.ink} />
            <AppText style={{ fontFamily: fonts.bodyMedium, fontSize: 13.5, lineHeight: 18 }}>
              {t('attach.pasteImage')}
            </AppText>
          </Pressable>
        ) : null}
        <TextInput
          ref={field}
          value={text}
          onFocus={() => {
            setFocused(true)
            clipboard.check()
          }}
          onBlur={() => setFocused(false)}
          onChangeText={(value) => {
            setText(value)
            if (dictationIssue) dictation.dismiss()
          }}
          multiline
          maxLength={FLEET_MESSAGE_TEXT_MAX}
          placeholder={placeholder}
          placeholderTextColor={palette.faint}
          accessibilityLabel={placeholder}
          onContentSizeChange={
            Platform.OS === 'web' ? (event) => setHeight(event.nativeEvent.contentSize.height) : undefined
          }
          scrollEnabled
          style={{
            display: listening ? 'none' : 'flex',
            flexShrink: 1,
            minHeight: COMPOSER_MIN_HEIGHT,
            maxHeight,
            // The reported content height already includes the padding; adding to it would grow the field forever.
            ...(Platform.OS === 'web' ? { height: Math.min(maxHeight, Math.max(COMPOSER_MIN_HEIGHT, height)) } : null),
            paddingTop: 10,
            paddingBottom: 8,
            paddingHorizontal: 10,
            color: palette.ink,
            fontFamily: fonts.body,
            fontSize: 17,
            lineHeight: 24,
            textAlignVertical: 'top',
          }}
        />
        <View style={{ flexShrink: 0, flexDirection: 'row', alignItems: 'center', gap: 2 }}>
          {listening ? (
            <IconButton
              icon="x"
              label={t('dictation.cancel')}
              onPress={dictation.cancel}
              style={{ width: 44, height: 44, borderRadius: 22 }}
            />
          ) : (
            <>
              <IconButton
                icon="plus"
                label={t('composer.attach')}
                // An edit keeps the message's attachments; it changes its text only.
                disabled={!!editingId}
                onPress={() => {
                  clipboard.check()
                  setPicking(true)
                }}
                style={{ width: 44, height: 44, borderRadius: 22 }}
              />
              {setup}
            </>
          )}
          <View style={{ flex: 1 }} />
          {keyboardOpen && focused && !listening ? (
            <IconButton
              icon="keyboard-hide"
              label={t('composer.hideKeyboard')}
              color={palette.muted}
              onPress={() => Keyboard.dismiss()}
              size={20}
              style={{ width: 44, height: 44, borderRadius: 22 }}
            />
          ) : null}
          {(dictation.available || dictation.needsBuild) && !listening ? (
            <IconButton
              icon="mic"
              label={t('dictation.start')}
              disabled={disabled}
              onPress={() => {
                if (dictation.needsBuild) return Alert.alert(t('dictation.start'), t('dictation.needsBuild'))
                setError(false)
                dictation.start()
              }}
              size={21}
              style={{ width: 44, height: 44, borderRadius: 22 }}
            />
          ) : null}
          {listening ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t('dictation.stop')}
              aria-disabled={transcribing}
              disabled={transcribing}
              onPress={dictation.stop}
              hitSlop={4}
              style={({ pressed }) => ({
                width: 36,
                height: 36,
                marginLeft: 4,
                borderRadius: 18,
                alignItems: 'center',
                justifyContent: 'center',
                backgroundColor: palette.ink,
                opacity: transcribing ? 0.4 : 1,
                transform: [{ scale: pressed ? 0.94 : 1 }],
              })}
            >
              <Icon name="stop" size={16} color={palette.canvas} strokeWidth={2.2} />
            </Pressable>
          ) : (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={
                stoppable ? (stopLabel ?? '') : editingId ? (editing?.saveLabel ?? t('edit.save')) : t('composer.send')
              }
              aria-disabled={disabled || busy || (empty && !stoppable)}
              disabled={disabled || busy || (empty && !stoppable)}
              onPress={() => void (stoppable ? stop() : send())}
              hitSlop={4}
              style={({ pressed }) => ({
                width: 36,
                height: 36,
                marginLeft: 4,
                borderRadius: 18,
                alignItems: 'center',
                justifyContent: 'center',
                backgroundColor: disabled || (empty && !stoppable) ? palette.lineStrong : palette.ink,
                transform: [{ scale: pressed ? 0.94 : 1 }],
              })}
            >
              <Icon
                name={stoppable ? 'stop' : editingId ? 'check' : 'arrow-up'}
                size={18}
                color={palette.canvas}
                strokeWidth={2.2}
              />
            </Pressable>
          )}
        </View>
      </View>
      <AttachSheet
        open={picking}
        onClose={() => setPicking(false)}
        filesEnabled={filesEnabled}
        onPicked={add}
        onPaste={clipboard.available ? pasteImage : undefined}
      />
    </View>
  )
}

/** The composer of a bot's conversation. */
export function Composer({
  bot,
  inputRef,
  editing,
  onEdit,
  onCancelEdit,
  citation = null,
}: {
  bot: FleetBot
  inputRef?: Ref<TextInputInstance>
  editing?: ComposerEditing | null
  onEdit?: (text: string) => Promise<unknown>
  onCancelEdit?: () => void
  /** The routine run the next message refers to, cleared once it is sent. */
  citation?: { run: FleetRoutineRun; onOpen: () => void; onClear: () => void } | null
}) {
  const { t } = useI18n()
  const { active } = useServers()
  const controller = useFleetController()
  const serverFiles = useFleet(selectFiles)
  const online = useFleet(selectOnline)
  const cited = citation?.run ?? null
  const citedTitle = cited ? cited.routineTitle || t('lanes.routine') : ''
  return (
    <ComposerShell
      draftKey={`${active?.id ?? ''}:bot:${bot.id}`}
      placeholder={
        cited
          ? t('runs.cite.placeholder', { name: bot.name, title: citedTitle })
          : t('composer.placeholder', { name: bot.name })
      }
      filesEnabled={serverFiles && bot.capabilities.includes(FLEET_FILES_FEATURE)}
      setup={<SetupPill bot={bot} />}
      above={
        citation && cited ? (
          <CitationChip
            title={citedTitle}
            at={cited.finishedAt ?? cited.deliveredAt}
            pending
            onOpen={citation.onOpen}
            onRemove={citation.onClear}
          />
        ) : null
      }
      stopLabel={botWorksHere(bot) ? t('composer.stop', { name: bot.name }) : null}
      onStop={() => controller.action(bot.id, 'cancel')}
      onSend={async (text, files) => {
        await controller.send(bot.id, text, files, cited?.id ?? null)
        citation?.onClear()
        AccessibilityInfo.announceForAccessibility(online ? t('announce.sent') : t('announce.queuedOffline'))
      }}
      inputRef={inputRef}
      editing={editing}
      onEdit={onEdit}
      onCancelEdit={onCancelEdit}
    />
  )
}
