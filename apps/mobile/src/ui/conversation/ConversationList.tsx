import type { MobileChatItem } from '@maestrly/bot-fleet-protocol'
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { ActivityIndicator, FlatList, Keyboard, Pressable, View } from 'react-native'
import { rowFileIds, transcriptRows, withExtras, type TranscriptRow } from '../../fleet/transcript-rows'
import { searchRows } from '../../fleet/transcript-search'
import { useI18n } from '../../i18n'
import { useTheme } from '../../theme/ThemeProvider'
import { Icon } from '../icons'
import { AppText } from '../primitives/Text'
import { useReducedMotion } from '../useReducedMotion'
import { ArtifactCard } from './ArtifactCard'
import { AssistantMarkdown } from './AssistantMarkdown'
import { BotFiles } from './BotFiles'
import { ThreadBridge } from '../lanes/ThreadBridge'
import { ConversationSearchBar, useConversationSearch } from './ConversationSearch'
import { useConversation } from './CueCard'
import { revealStep, type RevealResult } from './file-reveal'
import { DispatchCard } from './DispatchCard'
import { HelpCard } from './HelpCard'
import { PermissionCard } from './PermissionCard'
import { QuestionCard } from './QuestionCard'
import { ReasoningBlock } from './ReasoningBlock'
import { SystemLine } from './SystemLine'
import { TodoCard } from './TodoCard'
import { ToolGroup } from './ToolGroup'
import { shouldOfferScrollToEnd } from './scroll-to-end'
import { UserBubble } from './UserBubble'

/**
 * A row the conversation adds to its items: a message still on the phone or a card such as a plan, after them; or,
 * with `at`, a notice shown where the conversation was then, such as a routine run that ended.
 */
export type ExtraRow = { key: string; node: ReactNode; at?: string }
type Row = TranscriptRow | { kind: 'extra'; row: ExtraRow }

const rowKey = (row: Row) =>
  row.kind === 'item' ? row.item.id : row.kind === 'extra' ? `extra:${row.row.key}` : `${row.kind}:${row.id}`

/** A message the bot sent another bot: where the bot keeps such conversations apart, a way into that one. */
function PeerOutRow({ item }: { item: Extract<MobileChatItem, { kind: 'peer_out' }> }) {
  const { bot, lanes } = useConversation()
  const threadId = item.thread?.id
  if (bot && lanes?.threads && threadId)
    return <ThreadBridge bot={bot} item={item} onOpen={() => lanes.openThread(threadId)} />
  return <SystemLine item={item} />
}

function RowView({ row, found }: { row: Row; found: boolean }) {
  switch (row.kind) {
    case 'extra':
      return <>{row.row.node}</>
    case 'activity':
      return <ToolGroup steps={row.steps} expanded={found} />
    case 'todos':
      return <TodoCard todos={row.todos} />
    case 'artifact':
      return <ArtifactCard artifact={row.artifact} />
    case 'files':
      return <BotFiles files={row.files} />
    default: {
      const item = row.item
      switch (item.kind) {
        case 'user':
          return <UserBubble item={item} />
        case 'assistant':
          return <AssistantMarkdown text={item.text} streaming={item.streaming} />
        case 'reasoning':
          return <ReasoningBlock item={item} />
        case 'permission':
          return <PermissionCard item={item} />
        case 'question':
          return <QuestionCard item={item} />
        case 'help':
          return <HelpCard item={item} />
        case 'tool':
          return <ToolGroup steps={[{ kind: 'tool', tool: item }]} />
        case 'dispatch':
          return <DispatchCard item={item} />
        case 'peer_out':
          return <PeerOutRow item={item} />
        default:
          return <SystemLine item={item} />
      }
    }
  }
}

/**
 * A conversation, newest at the bottom: its items, then what the phone adds after them. Scrolling up loads older
 * pages; `top` sits above the oldest item loaded, such as where a chat came from.
 */
export function ConversationList({
  items,
  extras,
  loaded,
  loadingOlder,
  thinking,
  emptyText,
  onLoadOlder,
  hasOlder = false,
  top,
  reveal = null,
  onRevealed,
  failed = false,
}: {
  items: MobileChatItem[]
  extras: ExtraRow[]
  loaded: boolean
  loadingOlder: boolean
  thinking: boolean
  emptyText: string
  onLoadOlder: () => void
  /** Older pages wait to be loaded. */
  hasOlder?: boolean
  top?: ReactNode
  /** A file to scroll to and highlight, loading older pages until it shows. */
  reveal?: string | null
  /** Showing the file ended: it was found, is not in the conversation, or a page before it could not be read. */
  onRevealed?: (result: RevealResult) => void
  /** The last page read failed. */
  failed?: boolean
}) {
  const { palette } = useTheme()
  const { t } = useI18n()
  const reduced = useReducedMotion()
  const list = useRef<FlatList<Row>>(null)
  const viewport = useRef(0)
  const [away, setAway] = useState(false)
  // The list is inverted so it starts at the newest message, so it takes the rows newest first.
  const data = useMemo<Row[]>(() => withExtras(transcriptRows(items), extras).reverse(), [items, extras])

  const search = useConversationSearch()
  const [query, setQuery] = useState('')
  const [cursor, setCursor] = useState(0)
  // Set when going past the oldest match loaded: the next page that brings matches moves on to the first of them.
  const [awaitingOlder, setAwaitingOlder] = useState<number | null>(null)
  const matches = useMemo(
    () =>
      search.open
        ? searchRows(
            data.map((row) => (row.kind === 'extra' ? null : row)),
            query
          )
        : [],
    [search.open, data, query]
  )
  const current = matches.length ? (matches[Math.min(cursor, matches.length - 1)] ?? null) : null
  useEffect(() => {
    if (!search.open) {
      setQuery('')
      setCursor(0)
      setAwaitingOlder(null)
    }
  }, [search.open])
  useEffect(() => {
    if (awaitingOlder === null) return
    if (matches.length > awaitingOlder) {
      setCursor(awaitingOlder)
      setAwaitingOlder(null)
    } else if (!loadingOlder && !hasOlder) setAwaitingOlder(null)
  }, [awaitingOlder, matches.length, loadingOlder, hasOlder])
  useEffect(() => {
    if (current === null) return
    list.current?.scrollToIndex({ index: current, viewPosition: 0.5, animated: !reduced })
  }, [current, reduced])

  const revealIndex = useMemo(
    () => (reveal ? data.findIndex((row) => row.kind !== 'extra' && rowFileIds(row).includes(reveal)) : -1),
    [reveal, data]
  )
  const [flash, setFlash] = useState<string | null>(null)
  const flashTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(
    () => () => {
      if (flashTimer.current) clearTimeout(flashTimer.current)
    },
    []
  )
  // Whether an older page was asked for the file being revealed, so a failed read ends it instead of asking again.
  const askedOlder = useRef(false)
  useEffect(() => {
    if (!reveal) {
      askedOlder.current = false
      return
    }
    const step = revealStep({
      index: revealIndex,
      loaded,
      loadingOlder,
      hasOlder,
      asked: askedOlder.current,
      failed,
    })
    if (step === 'wait') return
    if (step === 'older') {
      askedOlder.current = true
      onLoadOlder()
      return
    }
    askedOlder.current = false
    if (step === 'found') {
      list.current?.scrollToIndex({ index: revealIndex, viewPosition: 0.5, animated: !reduced })
      const key = rowKey(data[revealIndex]!)
      setFlash(key)
      if (flashTimer.current) clearTimeout(flashTimer.current)
      flashTimer.current = setTimeout(() => setFlash((value) => (value === key ? null : value)), 1800)
    }
    onRevealed?.(step)
  }, [reveal, revealIndex, loaded, loadingOlder, hasOlder, failed])

  const older = () => {
    if (cursor < matches.length - 1) return setCursor(cursor + 1)
    if (!hasOlder) return
    setAwaitingOlder(matches.length)
    onLoadOlder()
  }
  const searchBar = search.open ? (
    <ConversationSearchBar
      query={query}
      onQuery={(value) => {
        setQuery(value)
        setCursor(0)
        setAwaitingOlder(null)
      }}
      position={current === null ? null : Math.min(cursor, matches.length - 1)}
      count={matches.length}
      more={hasOlder}
      loading={awaitingOlder !== null && loadingOlder}
      onOlder={older}
      onNewer={() => setCursor((value) => Math.max(0, value - 1))}
      onClose={() => search.setOpen(false)}
    />
  ) : null

  if (!loaded)
    return (
      <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center' }}>
        {searchBar ? <View style={{ position: 'absolute', top: 0, left: 0, right: 0 }}>{searchBar}</View> : null}
        <ActivityIndicator color={palette.muted} accessibilityLabel={t('common.loading')} />
      </View>
    )
  if (data.length === 0 && !top && !thinking)
    return (
      <View
        onStartShouldSetResponder={() => true}
        onResponderGrant={() => Keyboard.dismiss()}
        style={{ flex: 1, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 32 }}
      >
        {searchBar ? <View style={{ position: 'absolute', top: 0, left: 0, right: 0 }}>{searchBar}</View> : null}
        <AppText tone="muted" style={{ textAlign: 'center' }}>
          {emptyText}
        </AppText>
      </View>
    )
  return (
    <View style={{ flex: 1 }}>
      {searchBar}
      <FlatList
        ref={list}
        inverted
        data={data}
        onLayout={(event) => {
          viewport.current = event.nativeEvent.layout.height
        }}
        onScroll={(event) => {
          const next = shouldOfferScrollToEnd(event.nativeEvent.contentOffset.y, viewport.current)
          setAway((current) => (current === next ? current : next))
        }}
        scrollEventThrottle={64}
        keyExtractor={rowKey}
        extraData={[current, flash]}
        renderItem={({ item, index }) =>
          index !== current && flash !== null && rowKey(item) === flash ? (
            <View
              style={{
                marginHorizontal: -8,
                marginVertical: -8,
                paddingHorizontal: 6,
                paddingVertical: 6,
                borderRadius: 18,
                borderWidth: 2,
                borderColor: palette.brass,
              }}
            >
              <RowView row={item} found={false} />
            </View>
          ) : index === current ? (
            <View
              style={{
                marginHorizontal: -10,
                paddingHorizontal: 10,
                paddingVertical: 6,
                borderRadius: 14,
                backgroundColor: palette.cueSoft,
              }}
            >
              <RowView row={item} found />
            </View>
          ) : (
            <RowView row={item} found={false} />
          )
        }
        onScrollToIndexFailed={(info) => {
          // Rows not drawn yet have no height: get near first, then aim again once they are.
          list.current?.scrollToOffset({ offset: info.averageItemLength * info.index, animated: false })
          setTimeout(
            () => list.current?.scrollToIndex({ index: info.index, viewPosition: 0.5, animated: !reduced }),
            120
          )
        }}
        ItemSeparatorComponent={() => <View style={{ height: 14 }} />}
        contentContainerStyle={{ paddingHorizontal: 18, paddingVertical: 10 }}
        keyboardDismissMode="interactive"
        keyboardShouldPersistTaps="handled"
        onEndReached={onLoadOlder}
        onEndReachedThreshold={0.4}
        ListHeaderComponent={
          thinking ? (
            <AppText
              variant="sub"
              tone="faint"
              style={{ fontSize: 15, marginTop: 14 }}
              accessibilityLiveRegion="polite"
            >
              {t('status.thinking')}
            </AppText>
          ) : undefined
        }
        ListFooterComponent={
          <View>
            {loadingOlder ? <ActivityIndicator color={palette.muted} style={{ marginBottom: 14 }} /> : null}
            {top ? <View style={{ marginBottom: 14 }}>{top}</View> : null}
          </View>
        }
      />
      {away ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t('conv.scrollToEnd')}
          onPress={() => list.current?.scrollToOffset({ offset: 0, animated: !reduced })}
          style={({ pressed }) => ({
            position: 'absolute',
            bottom: 10,
            alignSelf: 'center',
            width: 44,
            height: 44,
            borderRadius: 22,
            alignItems: 'center',
            justifyContent: 'center',
            borderWidth: 1,
            borderColor: palette.line,
            backgroundColor: palette.raised,
            shadowColor: '#000',
            shadowOpacity: 0.18,
            shadowRadius: 8,
            shadowOffset: { width: 0, height: 2 },
            elevation: 3,
            transform: [{ scale: pressed ? 0.94 : 1 }],
          })}
        >
          <Icon name="arrow-down" size={20} color={palette.ink} />
        </Pressable>
      ) : null}
    </View>
  )
}
