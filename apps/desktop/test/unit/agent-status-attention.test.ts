import { describe, expect, it } from 'vitest'
import { statusIsNews } from '../../src/renderer/lib/use-agent-statuses'

describe('unread marks from statuses', () => {
  it('marks a turn that ended, a question and a request for approval', () => {
    expect(statusIsNews('working', 'ready', false)).toBe(true)
    expect(statusIsNews('waiting', 'error', false)).toBe(true)
    expect(statusIsNews('idle', 'asking', false)).toBe(true)
    expect(statusIsNews(undefined, 'waiting', false)).toBe(true)
  })

  it('does not mark what started, repeated, or the host says asks nothing of the person', () => {
    expect(statusIsNews('idle', 'working', false)).toBe(false)
    expect(statusIsNews('ready', 'ready', false)).toBe(false)
    expect(statusIsNews(undefined, 'ready', false)).toBe(false)
    // Backstage turns of a Maestro, and the turns of its workers.
    expect(statusIsNews('working', 'ready', true)).toBe(false)
    expect(statusIsNews('working', 'error', true)).toBe(false)
  })
})
