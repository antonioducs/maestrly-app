import type { ReactNode } from 'react'
import type { StandaloneConversation } from '../../../shared/conversation'
import { useReorder } from '@/lib/use-reorder'
import type { DragHandle } from './WorkspaceConvList'

/**
 * One list of chats sorted by dragging. `onReorder` gets this list's ids in their new order; a list that shows one
 * section of the chats merges them into the whole order itself.
 */
export function StandaloneChatList({
  conversations,
  onReorder,
  enabled,
  renderConv,
  section,
  labelledBy,
}: {
  conversations: StandaloneConversation[]
  onReorder: (ids: string[]) => void
  enabled: boolean
  renderConv: (conversation: StandaloneConversation, dnd: DragHandle | undefined, isOver: boolean) => ReactNode
  /** The Chats tab section this list shows, when it is split in sections. */
  section?: 'in-progress' | 'recent'
  /** Id of the section's label. */
  labelledBy?: string
}) {
  const reorder = useReorder(
    (from, to) => {
      const next = [...conversations]
      const [moved] = next.splice(from, 1)
      next.splice(to, 0, moved)
      onReorder(next.map((conversation) => conversation.id))
    },
    { noDragSelector: '[data-no-drag]' }
  )
  return (
    <ul data-chat-section={section} aria-labelledby={labelledBy}>
      {conversations.map((conversation, index) =>
        renderConv(conversation, enabled ? reorder.props(index) : undefined, enabled && reorder.overIndex === index)
      )}
    </ul>
  )
}
