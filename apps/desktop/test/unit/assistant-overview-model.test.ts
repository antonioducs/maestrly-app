import { expect, it } from 'vitest'
import type { PendingDetail } from '../../src/shared/assistant-pending'
import { realtimeOverviewText, REALTIME_OVERVIEW_MAX } from '../../src/main/assistant/realtime/tool-bridge'
import {
  botRef,
  compactOverview,
  compactOverviewBot,
  hostRef,
  localRef,
  OVERVIEW_DETAIL_MAX_CHARS,
  OVERVIEW_PENDING_MAX_CHARS,
  OVERVIEW_SUMMARY_MAX,
  type OverviewBot,
  type OverviewConversation,
  overviewSummary,
  parseOverviewRef,
  summarizeOverview,
} from '../../src/shared/assistant-overview'
import { conversationKind } from '../../src/shared/inbox-kind'

const NOW = 1_800_000_000_000
const HOUR = 3_600_000

function conversation(id: string, patch: Partial<OverviewConversation> = {}): OverviewConversation {
  return {
    ref: localRef(id),
    name: id,
    place: { kind: 'local' },
    workspaceName: null,
    branch: null,
    status: 'idle',
    running: false,
    pending: [],
    botCreated: false,
    lastActivityAt: NOW - HOUR,
    ...patch,
  }
}

function bot(id: string, patch: Partial<OverviewBot> = {}): OverviewBot {
  return {
    ref: botRef('server-1', id),
    name: id,
    role: null,
    place: { kind: 'bot-server', serverId: 'server-1', serverName: 'VPS' },
    status: 'idle',
    activity: null,
    pending: [],
    runningRoutine: null,
    ...patch,
  }
}

const summarize = (conversations: OverviewConversation[], bots: OverviewBot[] = [], limits = {}) =>
  summarizeOverview({ conversations, bots, workspaces: [], hosts: [], now: NOW }, limits)

it('parses the three ref forms and a bare conversation id', () => {
  expect(parseOverviewRef(localRef('6f1c2a'))).toEqual({ kind: 'local', conversationId: '6f1c2a' })
  expect(parseOverviewRef('6f1c2a-90b1')).toEqual({ kind: 'local', conversationId: '6f1c2a-90b1' })
  expect(parseOverviewRef(hostRef('srv/workspaces', 'c-1'))).toEqual({
    kind: 'host',
    hostId: 'srv/workspaces',
    conversationId: 'c-1',
  })
  expect(parseOverviewRef(botRef('server-1', 'bot_7'))).toEqual({ kind: 'bot', serverId: 'server-1', botId: 'bot_7' })
})

it.each(['', 'host:', 'host:srv', 'bot::x', 'other:1:2', 'local:', 'host:srv/ws:', 'a b'])('refuses %j', (ref) => {
  expect(parseOverviewRef(ref)).toBeNull()
})

it('puts what waits for the person first, by kind and then by recency', () => {
  const overview = summarize(
    [
      conversation('failed', { status: 'error', lastActivityAt: NOW - 1000 }),
      conversation('approval', { pending: [{ itemId: 'p1', need: 'approval', summary: 'npm install' }] }),
      conversation('old-question', {
        pending: [{ itemId: 'q1', need: 'question', summary: 'Which branch?' }],
        lastActivityAt: NOW - 5 * HOUR,
      }),
      conversation('new-question', {
        pending: [{ itemId: 'q2', need: 'question', summary: 'Ship it?' }],
        lastActivityAt: NOW - HOUR,
      }),
      conversation('busy', { running: true, status: 'working' }),
    ],
    [bot('reviewer', { pending: [{ itemId: 'b1', need: 'plan', summary: 'Plan ready' }] })]
  )
  expect(overview.needsYou.map((item) => item.name)).toEqual([
    'new-question',
    'old-question',
    'approval',
    'reviewer',
    'failed',
  ])
  expect(overview.running.map((item) => item.name)).toEqual(['busy'])
  expect(overview.recent).toEqual([])
})

it('keeps a running conversation that also waits only in needsYou', () => {
  const overview = summarize([
    conversation('asking', { running: true, pending: [{ itemId: 'q', need: 'question', summary: '?' }] }),
  ])
  expect(overview.needsYou).toHaveLength(1)
  expect(overview.running).toHaveLength(0)
})

it('lists recent conversations from the last day only, newest first', () => {
  const overview = summarize([
    conversation('yesterday', { lastActivityAt: NOW - 30 * HOUR }),
    conversation('morning', { lastActivityAt: NOW - 3 * HOUR }),
    conversation('now', { lastActivityAt: NOW - 60_000 }),
    conversation('never', { lastActivityAt: null }),
  ])
  expect(overview.recent.map((item) => item.name)).toEqual(['now', 'morning'])
})

it('caps each list and says which were cut', () => {
  const many = Array.from({ length: 5 }, (_, index) =>
    conversation(`c${index}`, { running: true, lastActivityAt: NOW - index })
  )
  const overview = summarize(many, [bot('a'), bot('b')], { running: 3, bots: 1 })
  expect(overview.running.map((item) => item.name)).toEqual(['c0', 'c1', 'c2'])
  expect(overview.bots).toHaveLength(1)
  expect(overview.truncated).toEqual({ needsYou: false, running: true, recent: false, bots: true })
})

it('shortens summaries to one line of at most 200 characters', () => {
  expect(overviewSummary('  a\n\n b  ')).toBe('a b')
  const long = overviewSummary('x'.repeat(300))
  expect(long).toHaveLength(200)
  expect(long.endsWith('…')).toBe(true)
  expect(overviewSummary(null)).toBe('')
})

it('keeps the notification center kinds as they were', () => {
  expect(conversationKind('working', true, false)).toBe('plan')
  expect(conversationKind('asking', false, false)).toBe('question')
  expect(conversationKind('waiting', false, false)).toBe('approval')
  expect(conversationKind('error', false, true)).toBe('error')
  expect(conversationKind('ready', false, true)).toBe('finished')
  expect(conversationKind('ready', false, false)).toBeNull()
})

const revision = 'e'.repeat(64)
const longPlan = {
  itemId: 'plan:3',
  revision,
  need: 'plan' as const,
  summary: 'Rollout plan',
  detail: { kind: 'plan' as const, title: 'Rollout plan', version: 3, plan: '# Rollout\n' + 'step '.repeat(11_000) },
}
const permission = {
  itemId: 'permission:req-1',
  revision,
  need: 'approval' as const,
  summary: 'Run migration',
  detail: {
    kind: 'permission' as const,
    tool: 'bash',
    title: 'Run migration',
    preview: 'npm run migrate -- ' + 'x'.repeat(54_000),
  },
}

function projected(pending: OverviewConversation['pending']) {
  const overview = summarize([conversation('rollout', { pending })])
  const compact = compactOverview(overview, NOW)
  const first = (compact.needsYou as Array<{ pending: Array<Record<string, unknown>>; pendingTruncated?: boolean }>)[0]
  for (const item of first.pending)
    expect(JSON.stringify(item.detail).length).toBeLessThanOrEqual(OVERVIEW_DETAIL_MAX_CHARS)
  expect(JSON.stringify(first.pending).length).toBeLessThanOrEqual(OVERVIEW_PENDING_MAX_CHARS)
  return { first, compact, overview }
}

it('bounds a 54k plan for the model and keeps its full text in the source snapshot', () => {
  const original = longPlan.detail.plan
  const { first, compact, overview } = projected([longPlan])
  expect(JSON.stringify(compact).length).toBeLessThan(1500)
  expect(first.pending).toEqual([
    { ...longPlan, detail: { ...longPlan.detail, plan: expect.stringMatching(/^# Rollout\n.*…$/), truncated: true } },
  ])
  const detail = overview.needsYou[0].pending[0].detail
  expect(detail?.kind === 'plan' && detail.plan).toBe(original)
})

it('limits per-conversation pending text, retaining the first item and reporting omissions', () => {
  const pending = Array.from({ length: 5 }, (_, i) => ({ ...longPlan, itemId: 'plan:' + i }))
  const { first } = projected(pending)
  expect(first.pending.length).toBeLessThan(pending.length)
  expect(first.pendingTruncated).toBe(true)
  expect(first.pending[0]).toMatchObject({ itemId: 'plan:0', revision })
})

it('bounds permission previews and help reasons without changing protected details', () => {
  const secret = {
    itemId: 'question:secret',
    revision,
    need: 'question' as const,
    summary: 'Protected',
    detail: { kind: 'protected' as const },
  }
  const { first } = projected([permission, secret])
  expect(first.pending).toEqual([
    { ...permission, detail: { ...permission.detail, preview: expect.stringMatching(/…$/), truncated: true } },
    secret,
  ])
  const help = {
    itemId: 'help:h',
    revision,
    need: 'question' as const,
    summary: 'Help',
    detail: { kind: 'help' as const, reason: 'y'.repeat(20_000) },
  }
  const summary = compactOverviewBot(bot('helper', { activity: help.detail.reason, pending: [help] }))
  expect((summary.activity as string).length).toBeLessThanOrEqual(OVERVIEW_SUMMARY_MAX)
  expect(summary.activity).toMatch(/…$/)
  expect(summary.pending).toEqual([
    { ...help, detail: { kind: 'help', reason: expect.stringMatching(/…$/), truncated: true } },
  ])
  expect(JSON.stringify(summary.pending).length).toBeLessThanOrEqual(OVERVIEW_DETAIL_MAX_CHARS)
})

it('preserves ordinary questions and prioritizes exact option labels when clipping long questions', () => {
  const field = {
    header: 'Branch',
    question: 'Which branch?',
    multiSelect: true,
    options: [{ label: 'Main', description: 'Production' }, { label: 'Dev' }],
  }
  const question = (fields: Extract<PendingDetail, { kind: 'question' }>['fields']) => {
    const item = {
      itemId: 'question:q',
      revision,
      summary: 'Branch',
      need: 'question' as const,
      detail: { kind: 'question' as const, confirmation: 'dispatch' as const, fields },
    }
    const { first } = projected([item])
    expect(first.pending[0]).toMatchObject({ itemId: item.itemId, revision })
    return first.pending[0].detail
  }
  expect(question([field])).toEqual({ kind: 'question', confirmation: 'dispatch', fields: [field] })
  expect(question([{ ...field, question: 'Start work? ' + 'z'.repeat(20_000) }])).toMatchObject({
    kind: 'question',
    confirmation: 'dispatch',
    truncated: true,
    fields: [{ ...field, question: expect.stringMatching(/^Start work\? .*…$/) }],
  })
  const options = Array.from({ length: 8 }, (_, i) => ({ label: 'Option ' + i, description: 'd'.repeat(250) }))
  expect(question([{ ...field, options }])).toMatchObject({
    truncated: true,
    fields: [{ options: options.map(({ label }) => ({ label })) }],
  })
  const escaped = {
    question: '\u0000"\n'.repeat(400),
    options: Array(20).fill({ label: '"'.repeat(500), description: '\n'.repeat(500) }),
  }
  expect(question(Array(12).fill(escaped))).toMatchObject({ truncated: true })
})

it('retains a large pending plan alongside a running conversation in Realtime', () => {
  const overview = summarize([
    conversation('rollout', { pending: [longPlan] }),
    conversation('worker', { running: true, status: 'working' }),
  ])
  const text = realtimeOverviewText(overview, NOW)
  expect(text.length).toBeLessThanOrEqual(REALTIME_OVERVIEW_MAX)
  const parsed = JSON.parse(text)
  expect(parsed.needsYou).toMatchObject([
    {
      ref: 'local:rollout',
      name: 'rollout',
      pending: [
        {
          ...longPlan,
          detail: { ...longPlan.detail, plan: expect.stringMatching(/…$/), truncated: true },
        },
      ],
    },
  ])
  expect(parsed.running).toHaveLength(1)
})

it('retains a bot with a 54k permission preview in both Realtime lists', () => {
  const overview = summarize(
    [],
    [bot('reviewer', { status: 'waiting', activity: 'a'.repeat(54_000), pending: [permission] })]
  )
  const text = realtimeOverviewText(overview, NOW)
  expect(text.length).toBeLessThanOrEqual(REALTIME_OVERVIEW_MAX)
  const parsed = JSON.parse(text)
  for (const list of [parsed.needsYou, parsed.bots])
    expect(list).toMatchObject([
      {
        pending: [
          {
            ...permission,
            detail: { ...permission.detail, preview: expect.stringMatching(/…$/), truncated: true },
          },
        ],
      },
    ])
})
