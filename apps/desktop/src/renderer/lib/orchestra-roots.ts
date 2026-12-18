import type { ConversationStatus } from '../../shared/conversation'
import { summarizeOrchestraStatus } from '../../shared/orchestra'

/**
 * What the sidebar needs to know about orchestras without asking the host: which conversations started others that are
 * still listed, from the `dispatchOrigin` every workspace conversation carries. The Orchestra panel reads the full
 * group (archived members, depth, models) from the host; rows only show the live part.
 *
 * Ids are compared as given: shell keys for a remote host's conversations, so one map can hold every host's roots.
 */

interface OrchestraCandidate {
  id: string
  archived: number
  status: ConversationStatus
  dispatchOrigin?: { rootConversationId: string } | null
}

/** Live members (not archived, other than the root itself) of every root, by root id, oldest listing order first. */
export function orchestraMembersByRoot<T extends OrchestraCandidate>(conversations: Iterable<T>): Map<string, T[]> {
  const byRoot = new Map<string, T[]>()
  const seen = new Set<string>()
  for (const conversation of conversations) {
    const rootId = conversation.dispatchOrigin?.rootConversationId
    if (!rootId || rootId === conversation.id || conversation.archived !== 0) continue
    if (seen.has(conversation.id)) continue
    seen.add(conversation.id)
    const members = byRoot.get(rootId)
    if (members) members.push(conversation)
    else byRoot.set(rootId, [conversation])
  }
  return byRoot
}

/** The status a root row shows: what most needs the person across the root and its live members, live statuses first. */
export function orchestraRootStatus(
  root: Pick<OrchestraCandidate, 'id' | 'status'>,
  members: readonly Pick<OrchestraCandidate, 'id' | 'status'>[],
  statuses: Readonly<Record<string, ConversationStatus | undefined>>
): ConversationStatus {
  return summarizeOrchestraStatus([
    statuses[root.id] ?? root.status,
    ...members.map((member) => statuses[member.id] ?? member.status),
  ])
}

/**
 * Splits unpinned standalone chats into the Chats tab's sections: "In progress" holds the chats that run at least one
 * live member, "Recent" the rest. Both keep the order they were given (the stored order). An archived chat, listed
 * only while archived chats are shown, stays in "Recent".
 */
export function partitionStandaloneChats<T extends { id: string; archived: number }>(
  chats: readonly T[],
  membersByRoot: ReadonlyMap<string, readonly unknown[]>
): { inProgress: T[]; recent: T[] } {
  const inProgress: T[] = []
  const recent: T[] = []
  for (const chat of chats) {
    if (chat.archived === 0 && (membersByRoot.get(chat.id)?.length ?? 0) > 0) inProgress.push(chat)
    else recent.push(chat)
  }
  return { inProgress, recent }
}

/**
 * The whole stored order after one section was reordered: the section's chats take, in their new order, the places
 * its chats held, and every other chat keeps its place. The host applies the same rule to the ids it gets, so sending
 * the whole list keeps the optimistic order on screen and the stored one identical.
 */
export function mergeSectionOrder(allIds: readonly string[], sectionIds: readonly string[]): string[] {
  const listed = new Set(allIds)
  const queue = [...new Set(sectionIds)].filter((id) => listed.has(id))
  const inSection = new Set(queue)
  return allIds.map((id) => (inSection.has(id) ? (queue.shift() ?? id) : id))
}
