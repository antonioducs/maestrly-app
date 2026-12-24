import { tool, type ToolSet } from 'ai'
import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { MAX_INVALID_TOOL_STEPS, trailingInvalidToolSteps } from '../../src/main/chat/tool-robustness/loop-guard'
import { createRepetitionWatch, detectRepetition } from '../../src/main/chat/tool-robustness/repetition-watch'
import { adaptToolSetForModel } from '../../src/main/chat/tool-capabilities'

type Execute = (input: unknown, options: unknown) => Promise<unknown>

const inputSchema = z.object({ path: z.string().optional(), id: z.string().optional() })

function makeTools(results: Record<string, () => unknown> = {}) {
  const calls: Array<{ name: string; input: unknown }> = []
  const make = (name: string): ToolSet[string] =>
    tool({
      inputSchema: inputSchema,
      execute: async (input: z.infer<typeof inputSchema>) => {
        calls.push({ name, input })
        const result = results[name]
        return result ? result() : `${name} ok`
      },
    })
  const tools: ToolSet = {
    browser_read_text: make('browser_read_text'),
    browser_evaluate: make('browser_evaluate'),
    routine_report: make('routine_report'),
    flaky: make('flaky'),
  }
  return { tools, calls }
}

function caller(tools: ToolSet) {
  const signal = new AbortController().signal
  return async (name: string, input: unknown = {}) => {
    try {
      return {
        ok: true as const,
        value: await (tools[name].execute as Execute)(input, { toolCallId: 'x', abortSignal: signal }),
      }
    } catch (error) {
      return { ok: false as const, error: error as Error }
    }
  }
}

describe('tool robustness without loop guard blocking', () => {
  it('allows repeated identical tool calls and failures without blocking or annotating results', async () => {
    const { tools, calls } = makeTools({
      flaky: () => {
        throw new Error('stale ref')
      },
    })
    const call = caller(adaptToolSetForModel({ tools, supportsImages: true }))
    for (let index = 0; index < 10; index++) {
      expect(await call('browser_read_text')).toEqual({ ok: true, value: 'browser_read_text ok' })
      expect(await call('browser_evaluate', { id: 'next' })).toEqual({ ok: true, value: 'browser_evaluate ok' })
    }
    for (let index = 0; index < 6; index++) {
      expect(await call('flaky', { id: 'btn' })).toMatchObject({ ok: false, error: { message: 'stale ref' } })
    }
    expect(await call('routine_report', { id: 'done' })).toEqual({ ok: true, value: 'routine_report ok' })
    expect(calls).toHaveLength(27)
  })

  it('counts trailing steps with only invalid tool calls', () => {
    const valid = { toolCalls: [{ invalid: false }] }
    const invalid = { toolCalls: [{ invalid: true }, { invalid: true }] }
    const text = { toolCalls: [] }
    expect(trailingInvalidToolSteps([invalid, valid, invalid, invalid])).toBe(2)
    expect(trailingInvalidToolSteps([valid, invalid, invalid, invalid])).toBe(MAX_INVALID_TOOL_STEPS)
    expect(trailingInvalidToolSteps([invalid, { toolCalls: [{ invalid: true }, {}] }])).toBe(0)
    expect(trailingInvalidToolSteps([invalid, text])).toBe(0)
  })
})

/** Deterministic pseudo-random words, for prose that never repeats. */
function prose(length: number, seed = 7): string {
  const words = ['model', 'file', 'change', 'test', 'build', 'review', 'the', 'and', 'with', 'state', 'result', 'path']
  let state = Math.imul(seed + 1, 2654435761) >>> 0 || 1
  let out = ''
  while (out.length < length) {
    state ^= state << 13
    state ^= state >>> 17
    state ^= state << 5
    state >>>= 0
    out += words[state % words.length] + (state % 11 === 0 ? '.\n' : ' ')
  }
  return out
}

describe('repetition watch', () => {
  it('flags degenerate output', () => {
    expect(detectRepetition('I will now read the file to check its contents.\n'.repeat(400))).toBe('line')
    expect(detectRepetition('the '.repeat(5000))).toBe('window')
    const sentence = 'Let me reconsider the approach and look at the configuration again before deciding anything. '
    expect(sentence.length % 60).not.toBe(0)
    expect(detectRepetition(prose(2000) + sentence.repeat(200))).toBe('period')
  })

  it('never flags tables, code or varied prose', () => {
    const table = ['| # | File | Status |', '|---|---|---|']
    for (let index = 0; index < 800; index++) table.push(`| ${index} | src/module-${index}.ts | passed |`)
    expect(table.join('\n').length).toBeGreaterThan(16_000)
    expect(detectRepetition(table.join('\n'))).toBeNull()
    const code: string[] = []
    for (let index = 0; index < 600; index++) {
      code.push(`export function handler${index}(input: Input) {`, `  return transform(input, ${index})`, '}')
    }
    expect(detectRepetition(code.join('\n'))).toBeNull()
    expect(detectRepetition(prose(40_000))).toBeNull()
  })

  it('checks a channel only after it holds enough text, and keeps channels apart', () => {
    const watch = createRepetitionWatch()
    const line = 'Thinking about the same thing again and again.\n'
    let verdict = null
    let pushed = 0
    while (!verdict && pushed < 100_000) {
      verdict = watch.push('reasoning', line)
      expect(watch.push('text', prose(line.length, pushed))).toBeNull()
      pushed += line.length
    }
    expect(verdict).toEqual({ channel: 'reasoning', kind: 'line' })
    expect(pushed).toBeGreaterThanOrEqual(16_000)
    expect(pushed).toBeLessThan(16_000 + line.length * 2)
  })
})
