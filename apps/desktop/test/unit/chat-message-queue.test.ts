import { describe, expect, it } from 'vitest'
import { ChatMessageQueue } from '../../src/main/chat/message-queue'

describe('ChatMessageQueue', () => {
  it('enqueues, deduplicates by clientId/id, edits in place, reorders, and removes with full payload', () => {
    const queue = new ChatMessageQueue()
    const bytes = new Uint8Array([1, 2, 3])
    const first = queue.enqueue('c1', {
      text: 'First',
      clientId: 'client-1',
      attachments: [{ name: 'shot.png', kind: 'image', mediaType: 'image/png', bytes }],
      agentMentions: [{ id: 'm1', name: 'reviewer', start: 0, end: 9 }],
    })
    expect(first.ok).toBe(true)
    if (!first.ok) return
    expect(first.duplicate).toBe(false)
    expect(first.entry.attachments).toEqual([{ name: 'shot.png', kind: 'image', mediaType: 'image/png' }])

    // Duplicate clientId is ignored without adding a second item.
    const dup = queue.enqueue('c1', { text: 'First again', clientId: 'client-1' })
    expect(dup).toMatchObject({ ok: true, duplicate: true, entry: { id: first.entry.id } })

    const second = queue.enqueue('c1', { text: 'Second' })
    const third = queue.enqueue('c1', { text: 'Third' })
    expect(second.ok && third.ok).toBe(true)
    if (!second.ok || !third.ok) return

    // Reorder: move second up -> [Second, First, Third]
    expect(queue.move('c1', second.entry.id, 'up')).toEqual({ ok: true, moved: true })
    expect(queue.list('c1').map((item) => item.text)).toEqual(['Second', 'First', 'Third'])
    // Boundary moves are no-ops.
    expect(queue.move('c1', second.entry.id, 'up')).toEqual({ ok: true, moved: false })
    expect(queue.move('c1', third.entry.id, 'down')).toEqual({ ok: true, moved: false })

    // Edit in place preserves attachments and order while clearing stale mention offsets when text changes.
    expect(queue.edit('c1', first.entry.id, '')).toMatchObject({ ok: true, entry: { text: '' } })
    expect(queue.edit('c1', second.entry.id, '   ')).toEqual({ ok: false, error: 'empty' })
    expect(queue.edit('c1', second.entry.id, 'Second edited')).toMatchObject({
      ok: true,
      entry: { text: 'Second edited' },
    })
    expect(queue.list('c1').map((item) => item.id)).toEqual([second.entry.id, first.entry.id, third.entry.id])

    // Remove returns full payload (including binary attachments) so desktop can return it to the composer.
    const removed = queue.remove('c1', first.entry.id)
    expect(removed.ok).toBe(true)
    if (!removed.ok) return
    expect(removed.item.attachments[0].bytes).toEqual(bytes)
    expect(removed.item.agentMentions).toEqual([])

    // An unedited entry keeps its structured agentMentions intact on remove.
    const withMentions = queue.enqueue('c1', {
      text: '@reviewer check this',
      agentMentions: [{ id: 'm1', name: 'reviewer', start: 0, end: 9 }],
    })
    expect(withMentions.ok).toBe(true)
    if (!withMentions.ok) return
    const restored = queue.remove('c1', withMentions.entry.id)
    expect(restored.ok).toBe(true)
    if (!restored.ok) return
    expect(restored.item.agentMentions).toEqual([{ id: 'm1', name: 'reviewer', start: 0, end: 9 }])

    // Shift & unshift preserve FIFO ordering.
    const head = queue.shift('c1')
    expect(head?.text).toBe('Second edited')
    queue.unshift('c1', head!)
    expect(queue.list('c1').map((item) => item.text)).toEqual(['Second edited', 'Third'])

    expect(queue.clear('c1')).toBe(true)
    expect(queue.clear('c1')).toBe(false)
    expect(queue.list('c1')).toEqual([])
  })

  it('rejects empty messages without attachments and missing ids', () => {
    const queue = new ChatMessageQueue()
    expect(queue.enqueue('c1', { text: '   ' })).toEqual({ ok: false, error: 'empty' })
    expect(queue.edit('c1', 'missing', 'Hello')).toEqual({ ok: false, error: 'not-found' })
    expect(queue.move('c1', 'missing', 'up')).toEqual({ ok: false, error: 'not-found' })
    expect(queue.remove('c1', 'missing')).toEqual({ ok: false, error: 'not-found' })
  })
})
