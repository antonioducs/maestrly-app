import { readFileSync } from 'node:fs'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, unknown>) =>
      params ? `${key} ${JSON.stringify(params)}` : key,
  }),
}))

vi.mock('@/lib/hosts/host-context', () => ({
  useHostApi: () => ({
    getPlanDraft: vi.fn(async () => null),
    savePlanDraft: vi.fn(),
    chatReviewOpen: vi.fn(),
    chatReviewGet: vi.fn(async () => null),
    onChatReviewChanged: vi.fn(() => () => undefined),
  }),
}))

vi.mock('@/lib/review', () => ({
  useConversationReview: () => ({ review: null }),
}))

vi.mock('@/lib/panel-memory-eviction', () => ({
  preparePlanPanelMemoryEviction: () => undefined,
  usePanelMemoryEviction: () => undefined,
}))

vi.mock('@/components/MaestroPlanProfileDialog', () => ({
  MaestroPlanProfileDialog: () => null,
}))

vi.mock('@/components/StandardPlanHandoffDialog', () => ({
  StandardPlanHandoffDialog: () => null,
}))

vi.mock('@/components/MarkdownViewer', () => ({
  MarkdownViewer: ({ markdown, ctx }: { markdown: string; ctx?: unknown }) =>
    createElement('div', { 'data-testid': 'markdown-viewer', 'data-has-comment-ctx': String(Boolean(ctx)) }, markdown),
}))

import { PlanPanel } from '../../src/renderer/components/PlanPanel'
import { resources } from '../../src/shared/i18n/resources'

const source = (rel: string) => readFileSync(new URL(`../../${rel}`, import.meta.url), 'utf8')

describe('Maestro-managed plans in renderer (usePlans and PlanPanel)', () => {
  it('excludes managedByMaestro plans from human pendingPlanIds and skips drawer auto-open in usePlans', () => {
    const hook = source('src/renderer/lib/use-plans.ts')
    expect(hook).toContain('if (!p.managedByMaestro)')
    expect(hook).toContain('.filter((p) => !p.managedByMaestro)')
  })

  it('renders PlanPanel read-only with a Maestro banner and hides edit/decision controls when managedByMaestro is set', () => {
    const html = renderToStaticMarkup(
      createElement(PlanPanel, {
        plan: {
          agentId: 'worker-1',
          cwd: '/repo',
          plan: '# Worker Plan v2\n- Step 1',
          title: 'Worker Plan',
          version: 2,
          previousPlan: '# Worker Plan v1',
          managedByMaestro: { orchestratorConversationId: 'orch-1' },
        },
        onDecide: vi.fn(),
      })
    )

    expect(html).toContain('data-testid="plan-maestro-managed-banner"')
    expect(html).toContain('plan.managedByMaestroBanner')
    expect(html).toContain('plan.modeRead')
    expect(html).toContain('plan.modeDiff')
    expect(html).not.toContain('plan.modeEdit')
    expect(html).not.toContain('data-testid="plan-review-button"')
    expect(html).not.toContain('plan.approve')
    expect(html).not.toContain('plan.implementWithMaestro')
    expect(html).not.toContain('plan.requestRevision')
    expect(html).not.toContain('plan.discard')
    expect(html).not.toContain('data-has-comment-ctx="true"')
  })

  it('keeps human PlanPanel editable with full decision controls when managedByMaestro is absent', () => {
    const html = renderToStaticMarkup(
      createElement(PlanPanel, {
        plan: {
          agentId: 'human-1',
          cwd: '/repo',
          plan: '# Human Plan\n- Step 1',
          version: 1,
          previousPlan: null,
        },
        onDecide: vi.fn(),
      })
    )

    expect(html).not.toContain('data-testid="plan-maestro-managed-banner"')
    expect(html).toContain('plan.modeEdit')
    expect(html).toContain('data-testid="plan-review-button"')
    expect(html).toContain('plan.approve')
    expect(html).toContain('plan.requestRevision')
    expect(html).toContain('plan.discard')
    expect(html).toContain('data-has-comment-ctx="true"')
  })

  it('defines managedByMaestroBanner in both en and pt-BR ui catalogs', () => {
    expect(resources.en.ui.plan.managedByMaestroBanner).toContain('Maestro')
    expect(resources['pt-BR'].ui.plan.managedByMaestroBanner).toContain('Maestro')
  })
})
