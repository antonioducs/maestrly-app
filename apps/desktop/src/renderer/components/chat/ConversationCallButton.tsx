import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Loader2, Phone } from 'lucide-react'
import type { AssistantSettingsState } from '../../../shared/assistant'
import { useChatOwnerWindow } from '@/lib/chat-window-context'

/** The assistant's settings with the conversation that plays its role now; null while there is none. */
type AssistantState = Pick<AssistantSettingsState, 'settings'> & { assistantConversationId?: string | null }

/**
 * Whether the assistant's window takes calls for this conversation: it must be on, and the conversation not its own.
 * Reading the settings creates nothing, unlike asking for the assistant's conversation. A chat that cannot be told
 * apart from the assistant's gets no call.
 */
export function assistantTakesCall(state: AssistantState, conversationId: string, standalone: boolean): boolean {
  if (!state.settings.enabled) return false
  const { assistantConversationId } = state
  return !standalone || (assistantConversationId !== undefined && assistantConversationId !== conversationId)
}

/**
 * Whether the assistant window can call this conversation: a chat of this computer that the person may write in, other
 * than the assistant's own. `eligible` is what the chat view knows; the main process checks again on every call.
 */
export function useConversationCall(conversationId: string, eligible: boolean, standalone: boolean): boolean {
  const ownerWindow = useChatOwnerWindow()
  const [callable, setCallable] = useState(false)
  useEffect(() => {
    if (!eligible) {
      setCallable(false)
      return
    }
    let latest = 0
    const check = () => {
      const request = ++latest
      void window.api
        .assistantSettings()
        .then((state) => assistantTakesCall(state, conversationId, standalone))
        .catch(() => false)
        .then((next) => {
          if (request === latest) setCallable(next)
        })
    }
    check()
    // The assistant may be turned on or off, or start a new session, from another window.
    ownerWindow.addEventListener('focus', check)
    return () => {
      latest = -1
      ownerWindow.removeEventListener('focus', check)
    }
  }, [conversationId, eligible, ownerWindow, standalone])
  return callable
}

/** Opens a voice call straight with this conversation, in the assistant window. Dictation stays on the microphone. */
export function ConversationCallButton({
  conversationId,
  disabled,
  onFailed,
}: {
  conversationId: string
  disabled?: boolean
  onFailed(failed: boolean): void
}) {
  const { t } = useTranslation('chat')
  const [opening, setOpening] = useState(false)
  const busy = useRef(false)
  const label = t(opening ? 'composer.calling' : 'composer.call')
  const call = async () => {
    if (busy.current) return
    busy.current = true
    setOpening(true)
    onFailed(false)
    const opened = await window.api.assistantCallConversation(conversationId).catch(() => false)
    busy.current = false
    setOpening(false)
    if (!opened) onFailed(true)
  }
  return (
    <button
      type="button"
      data-testid="conversation-call"
      onClick={() => void call()}
      disabled={disabled || opening}
      title={label}
      aria-label={label}
      aria-busy={opening}
      className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-white/[0.06] hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:opacity-60"
    >
      {opening ? (
        <Loader2 aria-hidden="true" className="h-4 w-4 animate-spin motion-reduce:animate-none" />
      ) : (
        <Phone aria-hidden="true" className="h-4 w-4" />
      )}
    </button>
  )
}
