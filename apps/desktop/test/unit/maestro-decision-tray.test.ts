import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, values?: Record<string, unknown>) => (values ? `${key} ${JSON.stringify(values)}` : key),
    i18n: { language: 'en' },
  }),
}))

import {
  DecisionAnswerLines,
  MaestroDecisionTrayView,
  type MaestroDecisionTrayViewProps,
} from '../../src/renderer/components/chat/MaestroDecisionTray'
import { resources } from '../../src/shared/i18n/resources'
import type { MaestroDecision } from '../../src/shared/maestro-decisions'
import type { MaestroSwarmTask } from '../../src/shared/maestro-swarm'

const decision = (patch: Partial<MaestroDecision> = {}): MaestroDecision => ({
  id: 'd1',
  conversationId: 'orch',
  key: 'currency',
  question: 'Assume BRL for old orders?',
  reason: 'Reports group by currency.',
  options: [{ label: 'Leave empty' }, { label: 'Assume BRL' }],
  recommended: 'Assume BRL',
  blocks: ['reports'],
  revision: 1,
  state: 'open',
  answer: null,
  note: null,
  sourceMessageId: null,
  deliveredMessageId: null,
  createdAt: 1,
  updatedAt: 1,
  ...patch,
})
const task = (key: string, patch: Partial<MaestroSwarmTask> = {}) =>
  ({
    key,
    title: `Task ${key}`,
    phase: 'implementing',
    dependsOn: [],
    conversationId: 'w',
    ...patch,
  }) as MaestroSwarmTask

const render = (props: Partial<MaestroDecisionTrayViewProps>) =>
  renderToStaticMarkup(
    createElement(MaestroDecisionTrayView, {
      decisions: [],
      tasks: [],
      running: false,
      onAnswer: async () => ({ ok: false as const, error: 'closed' as const, decision: null }),
      ...props,
    })
  )

describe('Maestro decision tray', () => {
  it('is not there when nothing waits', () => {
    expect(render({})).toBe('')
    expect(render({ decisions: [decision({ state: 'withdrawn' })] })).toBe('')
  })

  it('shows the question with what it holds back, what goes on, and the recommended option first', () => {
    const html = render({
      decisions: [decision()],
      tasks: [task('reports', { phase: 'queued' }), task('api'), task('ui'), task('db', { phase: 'merged' })],
    })
    expect(html).toContain('Assume BRL for old orders?')
    expect(html).toContain('Reports group by currency.')
    expect(html).toContain('maestro.decision.blocks {&quot;tasks&quot;:&quot;Task reports&quot;}')
    expect(html).toContain('maestro.decision.continuing {&quot;count&quot;:2}')
    expect(html.indexOf('>Assume BRL')).toBeLessThan(html.indexOf('>Leave empty'))
    expect(html).toContain('maestro.decision.recommended')
    expect(html).toContain('maestro-decision-delegate')
    expect(html).not.toContain('<input')
  })

  it('opens one decision at a time and offers a field when there are no options', () => {
    const html = render({
      decisions: [
        decision({ options: [], recommended: null }),
        decision({ id: 'd2', key: 'pdf', question: 'Attach a PDF?' }),
      ],
    })
    expect(html.match(/data-testid="maestro-decision"/g)).toHaveLength(1)
    expect(html.match(/data-testid="maestro-decision-row"/g)).toHaveLength(1)
    expect(html).toContain('<input')
  })

  it('says when an answer on its way goes in', () => {
    const answered = decision({ state: 'answered', answer: { kind: 'delegate' } })
    expect(render({ decisions: [answered], running: true })).toContain('maestro.decision.nextUp')
    const waiting = render({ decisions: [answered] })
    expect(waiting).toContain('maestro.decision.withNextMessage')
    expect(waiting).toContain('maestro.decision.youDecided')
    expect(waiting).not.toContain('aria-expanded')
  })

  it('keeps answered decisions in the conversation as compact lines', () => {
    const html = renderToStaticMarkup(
      createElement(DecisionAnswerLines, {
        answers: [
          { decisionId: 'd1', key: 'currency', question: 'Assume BRL?', answer: { kind: 'option', label: 'Yes' } },
          { decisionId: 'd2', key: 'pdf', question: 'PDF?', answer: { kind: 'text', text: 'Only for EU' } },
        ],
      })
    )
    expect(html.match(/<li/g)).toHaveLength(2)
    expect(html).toContain('Only for EU')
  })

  it('has every string in both languages', () => {
    const keys = (locale: 'en' | 'pt-BR') => Object.keys(resources[locale].chat.maestro.decision).sort()
    expect(keys('pt-BR')).toEqual(keys('en'))
    expect(resources['pt-BR'].chat.maestro.decision.title).toBe('Precisa de você')
  })
})
