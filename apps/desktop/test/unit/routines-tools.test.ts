import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { closeDb, freshDb } from '../helpers/db'
import type { StandaloneConversation } from '../../src/shared/conversation'
import type { RoutineDraft } from '../../src/shared/routines'
import { ALL_TOOL_NAMES, builtinToolNamesForMode, isOptInToolName, selectSubagentToolNames } from '../../src/main/chat/tools'
import { insertConversation, patchConvUiPrefs } from '../../src/main/store'
import { registerRemoteChatPolicy } from '../../src/main/chat/remote-policy'
import { registerAutonomousConversation } from '../../src/main/chat/autonomous'
import { createRoutine, getProposal, getRun, insertRun, setRoutineOwnerTimeZone } from '../../src/main/routines/store'
import { shouldRunLocalRoutines } from '../../src/main/routines/lifecycle'
import { routineProposeTool, enableRoutineTools } from '../../src/main/chat/tools/routine-propose'
import { routineRunReportTool } from '../../src/main/chat/tools/routine-run-report'
import type { ToolContext } from '../../src/main/chat/tools/util'

beforeEach(freshDb)
afterEach(() => {
  vi.unstubAllEnvs()
  closeDb()
})

function ctx(conversationId: string): ToolContext {
  return {
    conversationId,
    projectId: null,
    messageId: 'm1',
    toolCallId: 'tc1',
    cwd: '/tmp/chat',
    signal: new AbortController().signal,
    ask: async () => {},
    askQuestion: async () => [],
  }
}

function makeConv(overrides: Partial<StandaloneConversation> = {}): StandaloneConversation {
  const conv: StandaloneConversation = {
    id: overrides.id ?? 'conv-1',
    scope: 'standalone',
    workspaceId: null,
    branch: null,
    mode: null,
    experience: 'standard',
    isMulti: 0,
    name: 'Test chat',
    cwd: '/tmp/chat',
    status: 'idle',
    createdAt: 1000,
    archived: 0,
    pinnedAt: null,
    lastActivityAt: 1000,
    ...overrides,
  }
  insertConversation(conv)
  return conv
}

function sampleDraft(): RoutineDraft {
  return {
    title: 'Daily digest',
    instruction: 'Check open PRs.',
    schedule: { kind: 'weekly', time: '09:00', days: [], timezone: 'UTC' },
    permMode: 'auto',
    model: { providerId: 'anthropic', modelId: 'claude-sonnet-4-5', reasoning: 'medium', fastMode: false },
    notify: 'notable',
    missed: 'catchup',
    retentionDays: 30,
  }
}

describe('routine agent tools registration & gates', () => {
  it('registers routine_propose and routine_run_report as parent-only opt-in built-ins', () => {
    expect(ALL_TOOL_NAMES).toContain('routine_propose')
    expect(ALL_TOOL_NAMES).toContain('routine_run_report')
    expect(isOptInToolName('routine_propose')).toBe(true)
    expect(isOptInToolName('routine_run_report')).toBe(true)

    const worker = selectSubagentToolNames({
      definition: { name: 'general-purpose', source: 'built-in' },
      readOnly: false,
      providedHostTools: new Set(['routine_propose', 'routine_run_report']),
    })
    expect(worker.has('routine_propose')).toBe(false)
    expect(worker.has('routine_run_report')).toBe(false)
  })

  it('gates routine_propose to local non-run, non-remote, non-autonomous conversations and inherits mode/model', async () => {
    const conv = makeConv({ id: 'conv-local' })
    patchConvUiPrefs(conv.id, {
      chat: {
        mode: 'agent',
        permMode: 'auto',
        providerId: 'openai',
        modelId: 'gpt-5',
        reasoning: 'high',
        fastMode: true,
      },
    })

    const enabled = builtinToolNamesForMode('agent')
    enableRoutineTools(enabled, conv.id)
    expect(enabled.has('routine_propose')).toBe(true)
    expect(enabled.has('routine_run_report')).toBe(false)

    const res = await routineProposeTool.execute(
      {
        title: 'PR monitor',
        instruction: 'Check open pull requests every morning.',
        schedule: { kind: 'weekly', time: '08:30', days: [1, 2, 3, 4, 5], timezone: 'America/Sao_Paulo' },
      },
      ctx(conv.id)
    )
    expect(res.ok).toBe(true)
    if (!res.ok) throw new Error('expected ok')
    expect(res.draft.permMode).toBe('auto')
    expect(res.draft.model).toEqual({
      providerId: 'openai',
      modelId: 'gpt-5',
      reasoning: 'high',
      fastMode: true,
    })
    expect(res.draft.retentionDays).toBe(30)
    expect(getProposal(res.proposalId)?.state).toBe('pending')

    const modelText = routineProposeTool.toModelText({} as never, res)
    expect(modelText).toContain('does NOT exist yet')

    // Remote web chat gate
    const remoteConv = makeConv({ id: 'conv-remote' })
    const releaseRemote = registerRemoteChatPolicy({
      conversationId: remoteConv.id,
      mode: 'agent',
      permMode: 'ask',
      cwd: '/tmp/chat',
      providerIds: [],
      allowCommands: false,
      allowWeb: false,
      allowAppTools: false,
      allowMcp: false,
    })
    try {
      const remoteEnabled = builtinToolNamesForMode('agent')
      enableRoutineTools(remoteEnabled, remoteConv.id)
      expect(remoteEnabled.has('routine_propose')).toBe(false)
      const denied = await routineProposeTool.execute(
        {
          title: 'X',
          instruction: 'Y',
          schedule: { kind: 'interval', every_minutes: 30 },
        },
        ctx(remoteConv.id)
      )
      expect(denied.ok).toBe(false)
    } finally {
      releaseRemote()
    }

    // Autonomous turn gate
    const autoConv = makeConv({ id: 'conv-auto' })
    const releaseAuto = registerAutonomousConversation(autoConv.id, {
      cwd: '/tmp',
      providerIds: [],
      allowCommands: false,
      allowWeb: false,
      allowAppTools: false,
      allowMcp: false,
      allowPush: false,
    })
    try {
      const autoEnabled = builtinToolNamesForMode('agent')
      enableRoutineTools(autoEnabled, autoConv.id)
      expect(autoEnabled.has('routine_propose')).toBe(false)
    } finally {
      releaseAuto()
    }

    // Bot / headless gate
    vi.stubEnv('MAESTRLY_BOT_MODE', '1')
    const botEnabled = builtinToolNamesForMode('agent')
    enableRoutineTools(botEnabled, conv.id)
    expect(botEnabled.has('routine_propose')).toBe(false)
  })

  it('exposes routine_run_report only in run conversations and saves report onto the run', async () => {
    const routine = createRoutine(sampleDraft(), null, 1000)
    const run = insertRun({
      routineId: routine.id,
      scheduledAt: 1000,
      startedAt: 1000,
      finishedAt: null,
      trigger: 'schedule',
      status: 'running',
      summary: null,
      report: null,
      error: null,
      conversationId: 'conv-run-1',
      conversationDeleted: false,
      pinned: false,
      unread: false,
    })
    makeConv({
      id: 'conv-run-1',
      routineId: routine.id,
      routineRunId: run.id,
    })

    const enabled = builtinToolNamesForMode('agent')
    enableRoutineTools(enabled, 'conv-run-1')
    expect(enabled.has('routine_run_report')).toBe(true)
    expect(enabled.has('routine_propose')).toBe(false)

    const result = await routineRunReportTool.execute(
      {
        outcome: 'notable',
        summary: '2 PRs need review',
        pending: 'Review PR #42',
        notes_for_next_run: 'Check CI status on #43',
      },
      ctx('conv-run-1')
    )
    expect(result).toEqual({ reported: true })
    expect(getRun(run.id)?.report).toEqual({
      outcome: 'notable',
      summary: '2 PRs need review',
      pending: 'Review PR #42',
      notes: 'Check CI status on #43',
    })

    // Refuses in normal conversations
    const normal = makeConv({ id: 'conv-normal' })
    const refused = await routineRunReportTool.execute(
      { outcome: 'done', summary: 'Should fail' },
      ctx(normal.id)
    )
    expect(refused).toMatchObject({ reported: false })
  })

  it('enables local routines and tools in desktop and server mode, but blocks them in bot mode', async () => {
    // Desktop mode (default)
    vi.stubEnv('MAESTRLY_SERVER_MODE', '')
    vi.stubEnv('MAESTRLY_BOT_MODE', '')
    expect(shouldRunLocalRoutines()).toBe(true)

    // Server mode (workspaces environment container)
    vi.stubEnv('MAESTRLY_SERVER_MODE', '1')
    vi.stubEnv('MAESTRLY_BOT_MODE', '')
    expect(shouldRunLocalRoutines()).toBe(true)

    const serverConv = makeConv({ id: 'conv-server-mode' })
    patchConvUiPrefs(serverConv.id, {
      chat: {
        mode: 'agent',
        permMode: 'auto',
        providerId: 'openai',
        modelId: 'gpt-5',
        reasoning: 'medium',
        fastMode: false,
      },
    })
    const serverEnabled = builtinToolNamesForMode('agent')
    enableRoutineTools(serverEnabled, serverConv.id)
    expect(serverEnabled.has('routine_propose')).toBe(true)
    const serverProposal = await routineProposeTool.execute(
      {
        title: 'Server monitor',
        instruction: 'Check services hourly.',
        schedule: { kind: 'interval', every_minutes: 60 },
      },
      ctx(serverConv.id)
    )
    expect(serverProposal.ok).toBe(true)

    // A server runs in its own zone: weekly proposals there default to the zone of the computer that connected.
    setRoutineOwnerTimeZone('America/Sao_Paulo')
    const weekly = await routineProposeTool.execute(
      {
        title: 'Morning digest',
        instruction: 'Summarize overnight alerts.',
        schedule: { kind: 'weekly', time: '09:00', days: [1, 2, 3, 4, 5] },
      },
      ctx(serverConv.id)
    )
    expect(weekly.ok).toBe(true)
    if (!weekly.ok) throw new Error('expected a proposal')
    expect(getProposal(weekly.proposalId)?.draft.schedule).toMatchObject({ timezone: 'America/Sao_Paulo' })

    const routine = createRoutine(sampleDraft(), null)
    const run = insertRun({
      routineId: routine.id,
      scheduledAt: 1000,
      startedAt: 1000,
      finishedAt: null,
      trigger: 'schedule',
      status: 'running',
      summary: null,
      report: null,
      error: null,
      conversationId: 'conv-server-run',
      conversationDeleted: false,
      pinned: false,
      unread: false,
    })
    makeConv({ id: 'conv-server-run', routineId: routine.id, routineRunId: run.id })
    const serverRunEnabled = builtinToolNamesForMode('agent')
    enableRoutineTools(serverRunEnabled, 'conv-server-run')
    expect(serverRunEnabled.has('routine_run_report')).toBe(true)
    const serverReport = await routineRunReportTool.execute(
      { outcome: 'done', summary: 'All green on server.' },
      ctx('conv-server-run')
    )
    expect(serverReport).toEqual({ reported: true })

    // Bot mode
    vi.stubEnv('MAESTRLY_SERVER_MODE', '')
    vi.stubEnv('MAESTRLY_BOT_MODE', '1')
    expect(shouldRunLocalRoutines()).toBe(false)

    const botEnabled = builtinToolNamesForMode('agent')
    enableRoutineTools(botEnabled, serverConv.id)
    expect(botEnabled.has('routine_propose')).toBe(false)
    const botDenied = await routineProposeTool.execute(
      {
        title: 'Bot monitor',
        instruction: 'Should be blocked.',
        schedule: { kind: 'interval', every_minutes: 60 },
      },
      ctx(serverConv.id)
    )
    expect(botDenied.ok).toBe(false)

    const botRunEnabled = builtinToolNamesForMode('agent')
    enableRoutineTools(botRunEnabled, 'conv-server-run')
    expect(botRunEnabled.has('routine_run_report')).toBe(false)
    const botReportDenied = await routineRunReportTool.execute(
      { outcome: 'done', summary: 'Blocked in bot mode.' },
      ctx('conv-server-run')
    )
    expect(botReportDenied).toMatchObject({ reported: false })
  })

  it('exposes a flat JSON schema for routine_propose schedule and supports all 6 v2 schedule kinds', async () => {
    const jsonSchema = z.toJSONSchema(routineProposeTool.parameters) as {
      properties?: {
        schedule?: {
          type?: string
          anyOf?: unknown
          oneOf?: unknown
          properties?: Record<string, { enum?: string[]; description?: string }>
        }
      }
    }
    const sched = jsonSchema.properties?.schedule
    expect(sched?.type).toBe('object')
    expect(sched?.anyOf).toBeUndefined()
    expect(sched?.oneOf).toBeUndefined()
    expect(sched?.properties?.kind?.enum).toEqual(['once', 'weekly', 'interval', 'every_days', 'monthly', 'cron'])
    for (const field of [
      'kind',
      'date',
      'time',
      'times',
      'days',
      'every_minutes',
      'window_start',
      'window_end',
      'every_days',
      'start_date',
      'days_of_month',
      'monthly_weekday',
      'months',
      'expression',
      'timezone',
    ]) {
      expect(sched?.properties?.[field]?.description, `missing description on ${field}`).toBeTruthy()
    }

    const conv = makeConv({ id: 'conv-v2' })
    patchConvUiPrefs(conv.id, {
      chat: {
        mode: 'agent',
        permMode: 'auto',
        providerId: 'openai',
        modelId: 'gpt-5',
        reasoning: 'medium',
        fastMode: false,
      },
    })

    // once: future ok, past rejected
    const onceOk = await routineProposeTool.execute(
      {
        title: 'Tomorrow reminder',
        instruction: 'Remind me about the call.',
        schedule: { kind: 'once', date: '2099-12-10', time: '08:40', timezone: 'America/Sao_Paulo' },
      },
      ctx(conv.id)
    )
    expect(onceOk.ok).toBe(true)
    if (onceOk.ok) {
      expect(onceOk.draft.schedule).toEqual({
        kind: 'once',
        date: '2099-12-10',
        time: '08:40',
        timezone: 'America/Sao_Paulo',
      })
    }

    const oncePast = await routineProposeTool.execute(
      {
        title: 'Past reminder',
        instruction: 'Too late.',
        schedule: { kind: 'once', date: '2020-01-01', time: '08:40', timezone: 'UTC' },
      },
      ctx(conv.id)
    )
    expect(oncePast.ok).toBe(false)

    // weekly multi-time normalized (sorted, time = first); single time omits times
    const weeklyMulti = await routineProposeTool.execute(
      {
        title: '3x daily',
        instruction: 'Check prices.',
        schedule: { kind: 'weekly', times: ['19:00', '08:40', '14:00'], days: [1, 2, 3, 4, 5], timezone: 'UTC' },
      },
      ctx(conv.id)
    )
    expect(weeklyMulti.ok).toBe(true)
    if (weeklyMulti.ok) {
      expect(weeklyMulti.draft.schedule).toEqual({
        kind: 'weekly',
        time: '08:40',
        times: ['08:40', '14:00', '19:00'],
        days: [1, 2, 3, 4, 5],
        timezone: 'UTC',
      })
    }

    const weeklySingleViaTimes = await routineProposeTool.execute(
      {
        title: '1x daily',
        instruction: 'Check prices.',
        schedule: { kind: 'weekly', times: ['09:00'], timezone: 'UTC' },
      },
      ctx(conv.id)
    )
    expect(weeklySingleViaTimes.ok).toBe(true)
    if (weeklySingleViaTimes.ok) {
      expect(weeklySingleViaTimes.draft.schedule).toEqual({
        kind: 'weekly',
        time: '09:00',
        days: [],
        timezone: 'UTC',
      })
    }

    // constrained interval fills default timezone and builds window
    const intervalWin = await routineProposeTool.execute(
      {
        title: 'Work hours check',
        instruction: 'Ping API.',
        schedule: {
          kind: 'interval',
          every_minutes: 30,
          days: [1, 2, 3, 4, 5],
          window_start: '09:00',
          window_end: '18:00',
          timezone: 'America/Sao_Paulo',
        },
      },
      ctx(conv.id)
    )
    expect(intervalWin.ok).toBe(true)
    if (intervalWin.ok) {
      expect(intervalWin.draft.schedule).toEqual({
        kind: 'interval',
        everyMinutes: 30,
        days: [1, 2, 3, 4, 5],
        window: { start: '09:00', end: '18:00' },
        timezone: 'America/Sao_Paulo',
      })
    }

    // every_days defaults start_date to today in timezone
    const every3 = await routineProposeTool.execute(
      {
        title: 'Every 3 days',
        instruction: 'Review backlog.',
        schedule: { kind: 'every_days', every_days: 3, time: '09:00', timezone: 'UTC' },
      },
      ctx(conv.id)
    )
    expect(every3.ok).toBe(true)
    if (every3.ok) {
      expect(every3.draft.schedule).toMatchObject({
        kind: 'every_days',
        everyDays: 3,
        time: '09:00',
        timezone: 'UTC',
        startDate: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
      })
    }

    // monthly by days_of_month and by monthly_weekday + months
    const monthlyDays = await routineProposeTool.execute(
      {
        title: 'Billing',
        instruction: 'Check invoices.',
        schedule: { kind: 'monthly', days_of_month: [1, -1], time: '09:00', timezone: 'UTC' },
      },
      ctx(conv.id)
    )
    expect(monthlyDays.ok).toBe(true)
    if (monthlyDays.ok) {
      expect(monthlyDays.draft.schedule).toEqual({
        kind: 'monthly',
        daysOfMonth: [1, -1],
        time: '09:00',
        timezone: 'UTC',
      })
    }

    const quarterlyFri = await routineProposeTool.execute(
      {
        title: 'Quarterly wrap',
        instruction: 'Summarize quarter.',
        schedule: {
          kind: 'monthly',
          monthly_weekday: { ordinal: -1, day: 5 },
          months: [3, 6, 9, 12],
          time: '17:00',
          timezone: 'UTC',
        },
      },
      ctx(conv.id)
    )
    expect(quarterlyFri.ok).toBe(true)
    if (quarterlyFri.ok) {
      expect(quarterlyFri.draft.schedule).toEqual({
        kind: 'monthly',
        weekday: { ordinal: -1, day: 5 },
        months: [3, 6, 9, 12],
        time: '17:00',
        timezone: 'UTC',
      })
    }

    // cron valid and invalid (< 15 min)
    const cronOk = await routineProposeTool.execute(
      {
        title: 'Weekday 9am',
        instruction: 'Standup digest.',
        schedule: { kind: 'cron', expression: '0 9 * * 1-5', timezone: 'UTC' },
      },
      ctx(conv.id)
    )
    expect(cronOk.ok).toBe(true)

    const cronTooFast = await routineProposeTool.execute(
      {
        title: 'Too frequent',
        instruction: 'Spam.',
        schedule: { kind: 'cron', expression: '*/5 * * * *', timezone: 'UTC' },
      },
      ctx(conv.id)
    )
    expect(cronTooFast.ok).toBe(false)
  })
})
