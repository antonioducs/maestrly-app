import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Loader2, Phone } from 'lucide-react'

/**
 * Whether the assistant window can call this conversation: a chat of this computer that the person may write in, other
 * than the assistant's own. `eligible` is what the chat view knows; the main process checks again on every call.
 */
export function useConversationCall(conversationId: string, eligible: boolean, standalone: boolean): boolean {
  const [callable, setCallable] = useState(false)
  useEffect(() => {
    if (!eligible) {
      setCallable(false)
      return
    }
    let alive = true
    const check = async () => {
      const { settings } = await window.api.assistantSettings()
      // Its window takes the call, so it must be on. Asking for its conversation creates it, so not before this.
      if (!settings.enabled) return false
      return !standalone || (await window.api.assistantInfo()).conversationId !== conversationId
    }
    void check()
      .catch(() => false)
      .then((next) => {
        if (alive) setCallable(next)
      })
    return () => {
      alive = false
    }
  }, [conversationId, eligible, standalone])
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
