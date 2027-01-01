import { useCallback, useEffect, useRef, useState } from 'react'
import { useHostApi } from '@/lib/hosts/host-context'
import { applyChatEvent, type ChatMessage, type ChatStreamEvent } from '../../shared/chat'
import { boundChatHistoryWindow, mergeLiveChatHistory, reuseShownMessages } from './chat-history-window'

const PAGE_SIZE = 40

export interface BackstageFeed {
  messages: ChatMessage[]
  /** A backstage turn runs now. */
  live: boolean
  loaded: boolean
  failed: boolean
  hasMore: boolean
  /** The feed stopped at an older stretch: newer messages exist below it. */
  behind: boolean
  loadOlder: () => Promise<number>
  showLatest: () => Promise<void>
  /** Loads the stretch around a message. */
  showAround: (seq: number) => Promise<void>
}

/** The backstage messages of a Maestro conversation, oldest first, followed live. */
export function useBackstageFeed(conversationId: string): BackstageFeed {
  const api = useHostApi()
  const [messages, setMessages] = useState<ChatMessage[]>([])
  const [live, setLive] = useState(false)
  const [loaded, setLoaded] = useState(false)
  const [failed, setFailed] = useState(false)
  const [hasMore, setHasMore] = useState(false)
  const [behind, setBehind] = useState(false)
  const earliestRef = useRef<number | null>(null)
  const behindRef = useRef(false)
  const liveIdRef = useRef<string | null>(null)
  /** A later read wins over an earlier one still on its way. */
  const readRef = useRef(0)

  const read = useCallback(
    async (aroundSeq?: number): Promise<void> => {
      const request = ++readRef.current
      try {
        const page = await api.chatHistoryPage(conversationId, {
          space: 'backstage',
          limit: PAGE_SIZE,
          ...(aroundSeq !== undefined ? { aroundSeq } : {}),
        })
        if (request !== readRef.current) return
        earliestRef.current = page.earliestSeq
        behindRef.current = aroundSeq !== undefined && !!page.hasMoreAfter
        setBehind(behindRef.current)
        setHasMore(page.hasMore)
        setFailed(false)
        setMessages((shown) => {
          // The stored copy of the running answer lags the stream already on screen.
          const running = shown.find((message) => message.id === liveIdRef.current)
          const next = running && !behindRef.current ? mergeLiveChatHistory(page.messages, [running]) : page.messages
          return reuseShownMessages(shown, next)
        })
      } catch {
        if (request === readRef.current) setFailed(true)
      } finally {
        if (request === readRef.current) setLoaded(true)
      }
    },
    [api, conversationId]
  )

  const showLatest = useCallback(() => read(), [read])
  const showAround = useCallback((seq: number) => read(seq), [read])

  const loadOlder = useCallback(async (): Promise<number> => {
    const beforeSeq = earliestRef.current
    if (beforeSeq === null) return 0
    const request = readRef.current
    const page = await api.chatHistoryPage(conversationId, { space: 'backstage', beforeSeq, limit: PAGE_SIZE })
    if (request !== readRef.current) return 0
    setHasMore(page.hasMore && page.messages.length > 0)
    if (!page.messages.length) return 0
    earliestRef.current = page.earliestSeq ?? beforeSeq
    setMessages((shown) => {
      const next = boundChatHistoryWindow({ messages: shown, incoming: page.messages, side: 'prepend' })
      if (next.trimmedBack) {
        behindRef.current = true
        setBehind(true)
      }
      return next.messages
    })
    return page.messages.length
  }, [api, conversationId])

  useEffect(() => {
    let alive = true
    void api
      .chatRuntime(conversationId)
      .then((runtime) => alive && setLive(runtime.streaming && runtime.backstage === true))
      .catch(() => undefined)
    const off = api.onChatStream(conversationId, (raw) => {
      const event = raw as ChatStreamEvent
      const kind = (raw as { kind: string }).kind
      if (event.kind === 'message-start') {
        const backstage = event.space === 'backstage'
        setLive(backstage)
        liveIdRef.current = backstage ? event.messageId : null
        if (!backstage) return
      }
      if (kind === 'user-saved' || kind === 'done') {
        if (kind === 'done') {
          setLive(false)
          liveIdRef.current = null
        }
        if (!behindRef.current) void read()
        return
      }
      if (event.kind === 'message-added') return
      if (event.kind === 'finish' || event.kind === 'aborted' || event.kind === 'error') setLive(false)
      if (behindRef.current && event.kind === 'message-start') return
      setMessages((shown) => applyChatEvent(shown, event))
    })
    return () => {
      alive = false
      off()
    }
  }, [api, conversationId, read])

  return { messages, live, loaded, failed, hasMore, behind, loadOlder, showLatest, showAround }
}
