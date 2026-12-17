import { tool, type ToolSet } from 'ai'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { subagentEnvironment } from '../../src/main/chat/tools/command-shell'
import {
  cacheEphemeralToolMedia,
  clearEphemeralToolMedia,
  mcpResultToChatToolOutput,
} from '../../src/main/chat/tool-output'
import { z } from 'zod'
import { closeAntigravityHostMcpServer } from '../../src/main/chat/antigravity-subscription/host-mcp'
import type { AntigravitySubscriptionManager } from '../../src/main/chat/antigravity-subscription/manager'
import {
  type RunAntigravitySubagentArgs,
  runAntigravitySubagent,
} from '../../src/main/chat/antigravity-subscription/subagent-runner'
import { insertConversation } from '../../src/main/store'
import { createFakeAntigravity, type FakeAntigravity, listedToolNames } from '../helpers/antigravity-fake'
import { closeDb, freshDb } from '../helpers/db'

const readExecute = vi.fn(async ({ path }: { path: string }) => `contents of ${path}`)
const tools: ToolSet = {
  read: tool({ description: 'Read a file.', inputSchema: z.object({ path: z.string() }), execute: readExecute }),
  write: tool({
    description: 'Write a file.',
    inputSchema: z.object({ path: z.string(), text: z.string() }),
    execute: async () => 'written',
  }),
  task: tool({ description: 'Delegate.', inputSchema: z.object({}), execute: async () => 'never' }),
}

const videoTool = tool({
  description: 'Return a video clip.',
  inputSchema: z.object({}),
  execute: async () => ({
    text: 'Read video clip.mp4',
    media: [
      cacheEphemeralToolMedia(Buffer.from('AAAAGGZ0eXBpc29t', 'base64'), 'video', 'video/mp4', { name: 'clip.mp4' })!,
    ],
  }),
})

let fake: FakeAntigravity
let manager: AntigravitySubscriptionManager

beforeEach(async () => {
  freshDb()
  fake = createFakeAntigravity()
  manager = fake.manager()
  await manager.login()
  readExecute.mockClear()
})
afterEach(async () => {
  clearEphemeralToolMedia()
  await fake.cleanup()
  await closeAntigravityHostMcpServer()
  closeDb()
})

function args(taskText: string, overrides: Partial<RunAntigravitySubagentArgs> = {}): RunAntigravitySubagentArgs {
  return {
    manager,
    accountIdentity: manager.getAccountIdentity(),
    conversationId: 'conversation',
    cwd: '/tmp/project',
    profile: {
      version: 1,
      agentName: 'worker',
      attempts: [],
      effective: {
        providerId: 'builtin_antigravity_subscription',
        modelId: 'gemini-3.1-pro',
        configuredEffort: 'low',
        sentEffort: 'low',
        source: 'conversation-default',
        candidateIndex: 0,
      },
    } as RunAntigravitySubagentArgs['profile'],
    definition: {
      name: 'worker',
      description: 'Worker',
      prompt: 'Do the task.',
      source: 'test',
      tools: ['read', 'write', 'task'],
    } as RunAntigravitySubagentArgs['definition'],
    signal: new AbortController().signal,
    agentName: 'worker',
    task: taskText,
    readOnly: false,
    tools,
    ...overrides,
  }
}

const lastPromptText = () => {
  const params = fake.requests('session/prompt').at(-1)?.params as { prompt?: Array<{ text?: string }> } | undefined
  return params?.prompt?.[0]?.text ?? ''
}

const lastSystemPromptText = () => {
  const params = fake.requests('session/new').at(-1)?.params as
    | { _meta?: { antigravity?: { systemPrompt?: { append?: string } } } }
    | undefined
  return params?._meta?.antigravity?.systemPrompt?.append ?? ''
}

/** Tools the child can use: the ones it declared, and the ones its catalog lists for call_tool. */
const availableTools = (systemPrompt: string) => [
  ...fake.declaredTools().map((spec) => spec.name),
  ...listedToolNames(systemPrompt),
]

describe('Antigravity subagent runner', () => {
  it.each([false, true])(
    'uses personal guidance and preserves child memory restrictions (readOnly=%s)',
    async (readOnly) => {
      insertConversation({
        id: 'personal',
        scope: 'standalone',
        experience: 'standard',
        workspaceId: null,
        branch: null,
        mode: null,
        isMulti: 0,
        name: 'Synthetic personal chat',
        cwd: '/tmp/project',
        status: 'idle',
        createdAt: Date.now(),
        archived: 0,
        pinnedAt: null,
        lastActivityAt: Date.now(),
      })
      const input = args('ECHO done')
      await runAntigravitySubagent({
        ...input,
        conversationId: 'personal',
        readOnly,
        definition: { ...input.definition, tools: ['memory_read', 'memory_upsert'] },
        tools: {
          memory_read: tool({ description: 'Read memory.', inputSchema: z.object({}), execute: async () => 'memory' }),
          memory_upsert: tool({ description: 'Save memory.', inputSchema: z.object({}), execute: async () => 'saved' }),
        },
      })
      const systemPrompt = lastSystemPromptText()
      expect(systemPrompt).toContain('# Personal chat memory')
      expect(systemPrompt).not.toContain('# Durable project memory')
      expect(systemPrompt).not.toMatch(/memory_list|memory_search/)
      expect(systemPrompt.includes('memory_upsert')).toBe(!readOnly)
      const available = availableTools(systemPrompt)
      expect(available).toContain('memory_read')
      expect(available.includes('memory_upsert')).toBe(!readOnly)
    }
  )

  it('runs the child in its own session with only its allowed tools', async () => {
    const progress: string[] = []
    const updates: unknown[] = []
    const input = args('TOOL read {"path":"a.ts"}', {
      progress: (line) => progress.push(line),
      onTextUpdate: (update) => updates.push(update),
    })
    const result = await runAntigravitySubagent(input)
    expect(result).toEqual({
      text: 'tool-result:contents of a.ts',
      model: { providerId: 'builtin_antigravity_subscription', modelId: 'gemini-3.1-pro' },
    })
    expect(readExecute).toHaveBeenCalledTimes(1)
    expect(progress).toEqual(['Starting subagent worker', 'read started'])
    expect(updates.length).toBeGreaterThan(0)
    const systemPrompt = lastSystemPromptText()
    const prompt = lastPromptText()
    expect(systemPrompt).toContain('# Durable project memory')
    expect(systemPrompt).not.toMatch(/memory_(read|search|upsert)/)
    expect(systemPrompt).toContain('You are the delegated Maestrly subagent "worker"')
    expect(systemPrompt).toContain(subagentEnvironment({ cwd: input.cwd, standalone: false, commandShell: false }))
    expect(availableTools(systemPrompt)).toEqual(expect.arrayContaining(['read', 'write']))
    expect(availableTools(systemPrompt)).not.toContain('task')
    expect(prompt.endsWith('# Task\nTOOL read {"path":"a.ts"}')).toBe(true)
    expect(fake.requests('session/set_config_option').at(-1)?.params).toMatchObject({ value: 'gemini-3.1-pro-low' })
    await expect.poll(() => fake.requests('session/close').length).toBeGreaterThan(0)
  })

  it('hides mutating tools from a read-only child', async () => {
    await runAntigravitySubagent(args('ECHO done', { readOnly: true }))
    const systemPrompt = lastSystemPromptText()
    expect(availableTools(systemPrompt)).toContain('read')
    expect(availableTools(systemPrompt)).not.toContain('write')
    expect(systemPrompt).toContain('strictly read-only')
  })

  it('cancels the child session when aborted', async () => {
    const controller = new AbortController()
    const pending = runAntigravitySubagent(args('SLOW', { signal: controller.signal }))
    const rejected = expect(pending).rejects.toThrow('parent stopped')
    try {
      await vi.waitFor(() => expect(fake.requests('session/prompt')).toHaveLength(1))
    } finally {
      controller.abort(new Error('parent stopped'))
      await rejected
    }
    await expect.poll(() => fake.requests('session/cancel').length).toBe(1)
  })

  it('starts over in a fresh session when the harness was lost before any tool ran', async () => {
    const progress: string[] = []
    const result = await runAntigravitySubagent(args('LOSEHARNESS', { progress: (line) => progress.push(line) }))
    expect(result.error).toBeUndefined()
    expect(result.text).not.toContain('Agent execution error')
    expect(fake.requests('session/prompt')).toHaveLength(2)
    expect(progress).toContain('Google Antigravity lost the session; retrying the subagent')
  })

  it('reports a lost harness as the child error, not as its answer', async () => {
    manager = fake.manager({ maxSessionsPerProcess: 1 })
    await manager.login()
    const result = await runAntigravitySubagent(args('LOSEHARNESS'))
    expect(result.text).toBe('')
    expect(result.error).toMatch(/Harness process exited unexpectedly/)
    expect(fake.requests('session/prompt')).toHaveLength(2)
  })

  it('reports a rejected model call as the child error, not as its answer', async () => {
    const result = await runAntigravitySubagent(args('APIFAIL'))
    expect(result.text).toBe('')
    expect(result.error).toMatch(/^Google AI rejected this request as invalid \(400 INVALID_ARGUMENT/)
  })

  it('reports an unavailable model as a child error', async () => {
    const input = args('ECHO x')
    const result = await runAntigravitySubagent({
      ...input,
      profile: { ...input.profile, effective: { ...input.profile.effective!, modelId: 'missing' } },
    })
    expect(result.error).toMatch(/missing/)
    expect(fake.requests('session/prompt')).toHaveLength(0)
  })

  it('reports missing video replies even after an introductory message', async () => {
    fake.env.FAKE_ACP_SCENARIO = 'steer-empty'
    const base = args('TOOL video_clip {}')
    const result = await runAntigravitySubagent({
      ...base,
      tools: { video_clip: videoTool },
      definition: { ...base.definition, tools: ['video_clip'] },
    })
    expect(result.text.trim()).toBe('Checking the video.')
    expect(result.error).toMatch(/media.*try again/i)
  })

  it('delivers small tool images inline and oversized screenshots via mid-turn steering to the child', async () => {
    const smallPng = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='
    const largePng = Buffer.concat([Buffer.from(smallPng, 'base64'), Buffer.alloc(12_000, 0x43)]).toString('base64')
    const largeBytes = Buffer.byteLength(largePng, 'base64')
    const imageTools: ToolSet = {
      small_shot: tool({
        description: 'Small screenshot.',
        inputSchema: z.object({}),
        execute: async () =>
          mcpResultToChatToolOutput({
            content: [
              { type: 'text', text: 'child-small' },
              { type: 'image', data: smallPng, mimeType: 'image/png' },
            ],
          }),
      }),
      large_shot: tool({
        description: 'Large screenshot.',
        inputSchema: z.object({}),
        execute: async () =>
          mcpResultToChatToolOutput({
            content: [
              { type: 'text', text: 'child-large' },
              { type: 'image', data: largePng, mimeType: 'image/png' },
            ],
          }),
      }),
    }
    const base = args('TOOL small_shot {}', {
      tools: imageTools,
      definition: {
        name: 'worker',
        description: 'Worker',
        prompt: 'Inspect screenshots.',
        source: 'test',
        tools: ['small_shot', 'large_shot'],
      } as RunAntigravitySubagentArgs['definition'],
    })

    const inline = await runAntigravitySubagent(base)
    expect(inline.error).toBeUndefined()
    expect(inline.text).toBe('tool-result:child-small[image]')
    expect(inline.text).not.toContain('[image omitted')

    const steered = await runAntigravitySubagent({ ...base, task: 'TOOLUSAGE large_shot {}' })
    expect(steered.error).toBeUndefined()
    expect(steered.text).toContain('tool-result:child-large[Full-resolution image from large_shot')
    expect(steered.text).toContain(`|steered:image/png:${largeBytes}`)
    expect(steered.text).not.toContain('[image omitted')
    expect(steered.usage).toEqual({
      input: 3000,
      output: 250,
      cacheRead: 600,
      cacheCreate: 0,
      totalInput: 3600,
    })
  })
})
