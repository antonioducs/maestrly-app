import { describe, expect, it } from 'vitest'
import type { ConversationStatus } from '../../src/shared/conversation'
import {
  mergeSectionOrder,
  orchestraMembersByRoot,
  orchestraRootStatus,
  partitionStandaloneChats,
} from '../../src/renderer/lib/orchestra-roots'
import { withStarterPrompt } from '../../src/renderer/lib/composer-prefill'

interface Row {
  id: string
  archived: number
  status: ConversationStatus
  dispatchOrigin?: { rootConversationId: string }
}

const row = (id: string, patch: Partial<Row> = {}): Row => ({ id, archived: 0, status: 'idle', ...patch })
const member = (id: string, rootConversationId: string, patch: Partial<Row> = {}): Row =>
  row(id, { dispatchOrigin: { rootConversationId }, ...patch })

describe('orchestra members by root', () => {
  it('groups live members under the root of their dispatch chain, across workspaces and depths', () => {
    const map = orchestraMembersByRoot([
      member('api', 'chat-1'),
      row('loose'),
      member('web', 'chat-1'),
      // Started by a member: the chain's root is still chat-1.
      member('tests', 'chat-1'),
      member('other', 'chat-2'),
    ])
    expect([...map.keys()]).toEqual(['chat-1', 'chat-2'])
    expect(map.get('chat-1')?.map((m) => m.id)).toEqual(['api', 'web', 'tests'])
    expect(map.get('chat-2')?.map((m) => m.id)).toEqual(['other'])
  })

  it('leaves out archived members, the root itself and duplicates', () => {
    const map = orchestraMembersByRoot([
      member('archived', 'chat-1', { archived: 1 }),
      // A project conversation that is its own chain's root.
      member('project-root', 'project-root'),
      member('api', 'chat-1'),
      member('api', 'chat-1'),
    ])
    expect(map.get('chat-1')?.map((m) => m.id)).toEqual(['api'])
    expect(map.has('project-root')).toBe(false)
  })

  it('keeps hosts apart: remote ids are shell keys', () => {
    const map = orchestraMembersByRoot([member('h/e#api', 'h/e#chat-1'), member('api', 'chat-1')])
    expect(map.get('h/e#chat-1')?.map((m) => m.id)).toEqual(['h/e#api'])
    expect(map.get('chat-1')?.map((m) => m.id)).toEqual(['api'])
  })

  it('is empty without dispatched conversations', () => {
    expect(orchestraMembersByRoot([row('a'), row('b')]).size).toBe(0)
  })
})

describe('orchestra root status', () => {
  it('summarizes the root and its members with live statuses over persisted ones', () => {
    const root = row('chat-1', { status: 'idle' })
    const members = [member('api', 'chat-1', { status: 'idle' }), member('web', 'chat-1', { status: 'ready' })]
    expect(orchestraRootStatus(root, members, {})).toBe('ready')
    expect(orchestraRootStatus(root, members, { api: 'working' })).toBe('working')
    expect(orchestraRootStatus(root, members, { api: 'working', web: 'waiting' })).toBe('waiting')
    expect(orchestraRootStatus(root, members, { 'chat-1': 'error', api: 'working' })).toBe('error')
    expect(orchestraRootStatus(root, members, { web: 'asking' })).toBe('asking')
  })

  it('is the root status when nothing else is going on', () => {
    expect(orchestraRootStatus(row('chat-1', { status: 'idle' }), [member('api', 'chat-1')], {})).toBe('idle')
  })
})

describe('chats tab sections', () => {
  const members = orchestraMembersByRoot([member('api', 'b'), member('web', 'd'), member('old', 'c', { archived: 1 })])

  it('puts chats that run live members in progress and keeps the stored order in both sections', () => {
    const chats = [row('a'), row('b'), row('c'), row('d'), row('e')]
    const { inProgress, recent } = partitionStandaloneChats(chats, members)
    expect(inProgress.map((c) => c.id)).toEqual(['b', 'd'])
    expect(recent.map((c) => c.id)).toEqual(['a', 'c', 'e'])
  })

  it('leaves an archived chat in recent even with live members', () => {
    const { inProgress, recent } = partitionStandaloneChats([row('b', { archived: 1 })], members)
    expect(inProgress).toEqual([])
    expect(recent.map((c) => c.id)).toEqual(['b'])
  })

  it('has nothing in progress without orchestras', () => {
    const { inProgress, recent } = partitionStandaloneChats([row('a'), row('b')], new Map())
    expect(inProgress).toEqual([])
    expect(recent.map((c) => c.id)).toEqual(['a', 'b'])
  })
})

describe('section reorder', () => {
  // Stored order: pinned p, then a (recent), b (in progress), c (recent), d (in progress).
  const all = ['p', 'a', 'b', 'c', 'd']

  it('moves a section inside the places its chats held and leaves every other chat in place', () => {
    expect(mergeSectionOrder(all, ['d', 'b'])).toEqual(['p', 'a', 'd', 'c', 'b'])
    expect(mergeSectionOrder(all, ['c', 'a'])).toEqual(['p', 'c', 'b', 'a', 'd'])
  })

  it('matches the host rule, which permutes the given ids over their own slots', () => {
    // conversations.ts `setScopedConversationOrder`: base.map(id => seen.has(id) ? queue.shift() : id)
    const host = (base: string[], ids: string[]) => {
      const seen = new Set(ids.filter((id) => base.includes(id)))
      const queue = ids.filter((id) => base.includes(id))
      return base.map((id) => (seen.has(id) ? queue.shift()! : id))
    }
    const merged = mergeSectionOrder(all, ['d', 'b'])
    expect(host(all, merged)).toEqual(merged)
    expect(host(all, ['d', 'b'])).toEqual(merged)
  })

  it('ignores ids it does not list and repeated ids', () => {
    expect(mergeSectionOrder(all, ['gone', 'd', 'd', 'b'])).toEqual(['p', 'a', 'd', 'c', 'b'])
    expect(mergeSectionOrder(all, [])).toEqual(all)
  })
})

describe('starter prompts in the composer', () => {
  const starters = ['Explore: ', 'Investigate: ', 'Delegate: ']

  it('fills an empty composer', () => {
    expect(withStarterPrompt('', 'Explore: ', starters)).toBe('Explore: ')
    expect(withStarterPrompt('  \n', 'Explore: ', starters)).toBe('Explore: ')
  })

  it('replaces a starter left untouched with the next one picked', () => {
    expect(withStarterPrompt('Explore: ', 'Delegate: ', starters)).toBe('Delegate: ')
  })

  it('keeps what the person wrote and adds the starter after it', () => {
    expect(withStarterPrompt('Explore: a calendar sync', 'Delegate: ', starters)).toBe(
      'Explore: a calendar sync\n\nDelegate: '
    )
    expect(withStarterPrompt('My notes', 'Explore: ', starters)).toBe('My notes\n\nExplore: ')
  })
})
