import { describe, expect, it } from 'vitest'
import type { ChatMessage } from '../../src/shared/chat'
import { preflightContextLoad } from '../../src/main/chat/portable-context'
import {
  createAntigravityContextUsageTracker,
  createAntigravityStreamMapper,
  createAntigravityUsageReader,
  readAntigravityContextUsage,
  releasesApiFailure,
  resolveAntigravityReportedOccupancy,
} from '../../src/main/chat/antigravity-subscription/stream-map'

const chunk = (text: string) => ({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } }) as const

describe('Antigravity stream mapper', () => {
  it('opens one text part and streams its deltas', () => {
    const mapper = createAntigravityStreamMapper('m1')
    expect([...mapper.push(chunk('Hel')), ...mapper.push(chunk('lo'))]).toEqual([
      { kind: 'text-start', messageId: 'm1', partId: 'm1:text:0' },
      { kind: 'text-delta', messageId: 'm1', partId: 'm1:text:0', delta: 'Hel' },
      { kind: 'text-delta', messageId: 'm1', partId: 'm1:text:0', delta: 'lo' },
    ])
    expect(mapper.state.text).toBe('Hello')
  })

  it('opens a new text part after a host tool call', () => {
    const mapper = createAntigravityStreamMapper('m1')
    mapper.push(chunk('before'))
    expect(mapper.breakTextPart()).toEqual([])
    expect(mapper.push(chunk('after'))).toEqual([
      { kind: 'text-start', messageId: 'm1', partId: 'm1:text:1' },
      { kind: 'text-delta', messageId: 'm1', partId: 'm1:text:1', delta: 'after' },
    ])
  })

  it('maps thought chunks to reasoning parts', () => {
    const mapper = createAntigravityStreamMapper('m1')
    expect(mapper.push({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'hmm' } })).toEqual([
      { kind: 'reasoning-start', messageId: 'm1', partId: 'm1:reasoning:0' },
      { kind: 'reasoning-delta', messageId: 'm1', partId: 'm1:reasoning:0', delta: 'hmm' },
    ])
    expect(mapper.push(chunk('answer'))[0]).toEqual({ kind: 'text-start', messageId: 'm1', partId: 'm1:text:0' })
  })

  it('leaves Maestrly tool events to the host MCP server', () => {
    const mapper = createAntigravityStreamMapper('m1')
    expect(
      mapper.push({
        sessionUpdate: 'tool_call',
        toolCallId: 'x',
        title: 'maestrly_read_file',
        _meta: { mcp: { server: 'maestrly', tool: 'read_file' } },
      })
    ).toEqual([])
    expect(
      mapper.push({
        sessionUpdate: 'tool_call',
        toolCallId: 'y',
        name: 'default_api:mcp_maestrly_bash',
        title: 'Run default_api:mcp_maestrly_bash',
      })
    ).toEqual([])
    expect(
      mapper.push({
        sessionUpdate: 'tool_call',
        toolCallId: 'z',
        name: 'call_mcp_tool',
        title: 'MCP Tool bash',
        rawInput: { ServerName: 'maestrly', ToolName: 'bash', Arguments: { command: 'ls' } },
      })
    ).toEqual([])
    expect(mapper.state.ignoredNativeTools).toEqual([])
    expect(
      mapper.push({
        sessionUpdate: 'tool_call',
        toolCallId: 'w',
        name: 'call_mcp_tool',
        title: 'MCP Tool other',
        rawInput: { ServerName: 'other', ToolName: 'other', Arguments: {} },
      })
    ).toEqual([])
    expect(mapper.state.ignoredNativeTools).toEqual(['MCP Tool other'])
  })

  it('records native tool calls without rendering them', () => {
    const mapper = createAntigravityStreamMapper('m1')
    expect(mapper.push({ sessionUpdate: 'tool_call', toolCallId: 'x', title: 'Run list_resources?' })).toEqual([])
    expect(mapper.push({ sessionUpdate: 'tool_call_update', toolCallId: 'x', status: 'failed' })).toEqual([])
    expect(mapper.state.ignoredNativeTools).toEqual(['Run list_resources?'])
  })

  it('ignores other updates and non-text content', () => {
    const mapper = createAntigravityStreamMapper('m1')
    expect(mapper.push({ sessionUpdate: 'available_commands_update', availableCommands: [] })).toEqual([])
    expect(mapper.push({ sessionUpdate: 'agent_message_chunk', content: { type: 'image' } })).toEqual([])
    expect(mapper.push({ sessionUpdate: 'usage_update', used: 24_310, size: 1_048_576 })).toEqual([])
  })

  it('reads the context occupancy of a usage update', () => {
    expect(readAntigravityContextUsage({ sessionUpdate: 'usage_update', used: 24_310, size: 1_048_576 })).toEqual({
      used: 24_310,
      size: 1_048_576,
    })
    expect(readAntigravityContextUsage({ sessionUpdate: 'usage_update', used: 512.7, size: 0 })).toEqual({ used: 512 })
    expect(readAntigravityContextUsage({ sessionUpdate: 'usage_update', used: -1, size: 100 })).toBeNull()
    expect(readAntigravityContextUsage({ sessionUpdate: 'usage_update', used: '24310', size: 100 })).toBeNull()
    expect(readAntigravityContextUsage(chunk('used 10'))).toBeNull()
  })

  it('splits a usage report that folds several model calls', () => {
    const read = createAntigravityUsageReader()
    expect(read(120_000)).toEqual({ perCall: 120_000, calls: 1 })
    expect(read(133_282)).toEqual({ perCall: 133_282, calls: 1 })
    // A failed call and its retry, reported together.
    expect(read(267_169)).toEqual({ perCall: 133_585, calls: 2 })
    expect(read(140_000)).toEqual({ perCall: 140_000, calls: 1 })
  })

  it('takes a small session doubling as real growth', () => {
    const read = createAntigravityUsageReader()
    read(9_000)
    expect(read(25_000)).toEqual({ perCall: 25_000, calls: 1 })
  })

  it('releases a withheld failure only on updates that continue the turn', () => {
    expect(releasesApiFailure(chunk('more'))).toBe(true)
    expect(releasesApiFailure({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'x' } })).toBe(
      true
    )
    expect(releasesApiFailure({ sessionUpdate: 'tool_call', toolCallId: 'x' })).toBe(true)
    expect(releasesApiFailure({ sessionUpdate: 'tool_call_update', toolCallId: 'x', status: 'failed' })).toBe(false)
    expect(releasesApiFailure({ sessionUpdate: 'usage_update', used: 1, size: 2 })).toBe(false)
  })
})

describe('Antigravity context usage tracker and reported occupancy', () => {
  // Observed sequence from long read-only review diagnostics (reported vs inflated raw estimate).
  const OBSERVED_SEQUENCE: ReadonlyArray<{ reported: number; estimated: number }> = [
    { reported: 0, estimated: 32_860 },
    { reported: 25_972, estimated: 32_860 },
    { reported: 37_895, estimated: 46_331 },
    { reported: 53_622, estimated: 85_529 },
    { reported: 65_973, estimated: 107_215 },
    { reported: 77_341, estimated: 130_358 },
    { reported: 89_453, estimated: 161_194 },
    { reported: 101_215, estimated: 181_675 },
    { reported: 112_431, estimated: 197_689 },
    { reported: 123_922, estimated: 212_131 },
    { reported: 128_884, estimated: 217_612 },
    { reported: 141_017, estimated: 227_745 },
    { reported: 147_039, estimated: 234_527 },
    { reported: 153_729, estimated: 241_893 },
    { reported: 158_556, estimated: 246_088 },
    { reported: 160_050, estimated: 246_317 },
    { reported: 176_275, estimated: 262_773 },
    { reported: 193_896, estimated: 308_105 },
    { reported: 207_788, estimated: 351_180 },
    { reported: 217_542, estimated: 375_141 },
    { reported: 223_824, estimated: 385_038 },
    { reported: 226_461, estimated: 387_394 },
    { reported: 229_335, estimated: 387_916 },
    { reported: 232_992, estimated: 391_974 },
  ]

  it('replays the observed estimate/report sequence without premature compaction, yet compacts near the real limit', () => {
    const tracker = createAntigravityContextUsageTracker()
    const samples = OBSERVED_SEQUENCE.map((step) =>
      tracker.observe({ reportedUsed: step.reported, estimated: step.estimated })
    )

    // Before the first positive report, fall back to the estimate.
    expect(samples[0]).toEqual({ usedTokens: 32_860, quality: 'estimated' })
    // Every subsequent step uses the runtime-reported occupancy.
    for (let i = 1; i < samples.length; i += 1) {
      expect(samples[i]).toEqual({
        usedTokens: OBSERVED_SEQUENCE[i].reported,
        quality: 'measured',
        calibratedEstimated: OBSERVED_SEQUENCE[i].reported,
      })
    }

    // At step 15 (reported 160,050 vs inflated estimate 246,317) on a 300k window:
    // the raw portable estimate would have triggered premature compaction, while the reported sample does not.
    const step15 = samples[15]
    const window300k = 300_000
    expect(
      preflightContextLoad(window300k, OBSERVED_SEQUENCE[15].estimated, 500, 'portable-transcript').shouldCompact
    ).toBe(true)
    expect(preflightContextLoad(window300k, step15.usedTokens, 500, 'runtime-usage').shouldCompact).toBe(false)

    // On the real 1 MiB window across the entire sequence, none of the steps prematurely triggers compaction.
    for (const sample of samples) {
      expect(
        preflightContextLoad(
          1_048_576,
          sample.usedTokens,
          500,
          sample.quality === 'measured' ? 'runtime-usage' : 'portable-transcript'
        ).shouldCompact
      ).toBe(false)
    }

    // Compaction still triggers near the real limit (both custom 300k and full 1 MiB windows).
    const near300k = tracker.observe({ reportedUsed: 260_000, estimated: 420_000 })
    expect(preflightContextLoad(window300k, near300k.usedTokens, 500, 'runtime-usage').shouldCompact).toBe(true)
    const near1M = tracker.observe({ reportedUsed: 920_000, estimated: 1_200_000 })
    expect(preflightContextLoad(1_048_576, near1M.usedTokens, 500, 'runtime-usage').shouldCompact).toBe(true)
  })

  it('calibrates missing/zero reports from the last positive measurement instead of reverting to inflated estimates', () => {
    const tracker = createAntigravityContextUsageTracker()
    // Initial zero report before any measurement -> raw estimate.
    expect(tracker.observe({ reportedUsed: 0, estimated: 28_000 })).toEqual({
      usedTokens: 28_000,
      quality: 'estimated',
    })
    // Runtime reports 160,050 while raw estimate is 246,317.
    expect(tracker.observe({ reportedUsed: 160_050, estimated: 246_317 })).toEqual({
      usedTokens: 160_050,
      quality: 'measured',
      calibratedEstimated: 160_050,
    })
    // Subsequent missing report (0) after +4,000 new estimated tokens -> stays anchored at 164,050, not 250,317.
    const missing = tracker.observe({ reportedUsed: 0, estimated: 250_317 })
    expect(missing).toEqual({
      usedTokens: 164_050,
      quality: 'estimated',
      calibratedEstimated: 164_050,
    })
    expect(preflightContextLoad(300_000, missing.usedTokens, 500, 'runtime-usage').shouldCompact).toBe(false)
    // Large real growth while reports remain missing still triggers compaction conservatively.
    const grew = tracker.observe({ reportedUsed: 0, estimated: 360_317 })
    expect(grew.usedTokens).toBe(274_050)
    expect(preflightContextLoad(300_000, grew.usedTokens, 500, 'runtime-usage').shouldCompact).toBe(true)
  })

  it('resolves reported occupancy from usage.contextInput or measured contextSnapshot only for matching reusable sessions', () => {
    const selection = { providerId: 'builtin_antigravity_subscription', modelId: 'gemini-4-neon' }
    const msg = (patch: Partial<ChatMessage>): Pick<ChatMessage, 'model' | 'usage' | 'contextSnapshot'> => ({
      model: selection,
      ...patch,
    })

    // Prefers usage.contextInput when present.
    expect(
      resolveAntigravityReportedOccupancy({
        runtimeReusable: true,
        selection,
        latestMessage: msg({
          usage: {
            usageVersion: 2,
            input: 400_000,
            output: 3_000,
            contextInput: 160_050,
            modelContextWindow: 1_048_576,
          },
          contextSnapshot: {
            usedTokens: 150_000,
            modelContextWindow: 300_000,
            model: selection,
            quality: 'measured',
            observedAt: 1,
            sequence: 1,
          },
        }),
      })
    ).toEqual({ usedTokens: 160_050, modelContextWindow: 1_048_576 })

    // Falls back to measured contextSnapshot (e.g. cancelled turn with no prompt usage).
    expect(
      resolveAntigravityReportedOccupancy({
        runtimeReusable: true,
        selection,
        latestMessage: msg({
          contextSnapshot: {
            usedTokens: 160_050,
            modelContextWindow: 1_048_576,
            model: selection,
            quality: 'measured',
            observedAt: 1,
            sequence: 1,
          },
        }),
      })
    ).toEqual({ usedTokens: 160_050, modelContextWindow: 1_048_576 })

    // Rejects estimated-only snapshot, billingOnly usage, switched model, and non-reusable sessions.
    expect(
      resolveAntigravityReportedOccupancy({
        runtimeReusable: true,
        selection,
        latestMessage: msg({
          usage: { usageVersion: 2, input: 0, output: 0, billingOnly: true, contextInput: 160_050 },
          contextSnapshot: {
            usedTokens: 32_860,
            modelContextWindow: 1_048_576,
            model: selection,
            quality: 'estimated',
            observedAt: 1,
            sequence: 1,
          },
        }),
      })
    ).toBeNull()
    expect(
      resolveAntigravityReportedOccupancy({
        runtimeReusable: true,
        selection: { ...selection, modelId: 'gemini-3.8-flash' },
        latestMessage: msg({
          usage: { usageVersion: 2, input: 100, output: 10, contextInput: 160_050 },
        }),
      })
    ).toBeNull()
    expect(
      resolveAntigravityReportedOccupancy({
        runtimeReusable: false,
        selection,
        latestMessage: msg({
          usage: { usageVersion: 2, input: 100, output: 10, contextInput: 160_050 },
        }),
      })
    ).toBeNull()
  })
})
