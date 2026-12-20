import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { randomBytes, randomUUID } from 'node:crypto'
import { FLEET_REASONING_TEXT_MAX, FLEET_TODO_LIMITS, type FleetTranscriptItem } from '@maestrly/bot-fleet-protocol'
import type { ChatMessage, MessagePart } from '../../src/shared/chat'
import { noRunConversations } from '../helpers/bot-runs'
import { parseBotInstanceConfig } from '../../src/main/fleet/instance/config'
import { InstanceInputQueue, PEER_REPLY_NOTE, promptForInput } from '../../src/main/fleet/instance/queue'
import { InstanceHoldManager, gateInstanceAppTool, registerInstanceHoldGate } from '../../src/main/fleet/instance/gate'
import {
  InstanceTranscriptExtras,
  projectChatMessages,
  permissionTool,
  transcriptPage,
  toolTarget,
} from '../../src/main/fleet/instance/transcript'
import {
  BotRuntime,
  canDispatch,
  continuationText,
  releaseSystemCode,
  visibleFleetModels,
  effectiveFleetSelection,
} from '../../src/main/fleet/instance/runtime'
import { botIdentityPrompt, setBotIdentity } from '../../src/main/fleet/instance/identity'
import { initialFloatingBounds } from '../../src/main/fleet/instance/window-bounds'
import { FleetImageStore, imageId, imageMediaType } from '../../src/main/fleet/instance/images'
import { clearEphemeralToolImages, mcpResultToChatToolOutput } from '../../src/main/chat/tool-output'
import { setHiddenChatModels } from '../../src/main/store/settings'
import { freshDb, closeDb } from '../helpers/db'

const key = () => randomUUID()
/** Queued owner images live in the folder a queue is given, never in one derived from its file. */
const attachmentsFor = (file: string) => path.join(path.dirname(file), 'attachments')
describe('fleet conversation admission', () => {
  it('holds queued work in compaction setup and reports the required model', async () => {
    freshDb()
    try {
      const runtime = Object.create(BotRuntime.prototype) as BotRuntime
      Object.assign(runtime, {
        refreshAccounts: vi.fn(async () => {}),
        pending: () => [],
        queue: { list: () => [{ id: 'input', input: { source: 'owner', text: 'Waiting' } }] },
        holdManager: { state: { state: 'none', reason: null, since: null, interruptedTurn: false } },
        host: {},
        events: { lastSeq: 0 },
        accountOptions: [
          {
            id: 'p::m',
            providerId: 'p',
            providerLabel: 'P',
            modelId: 'm',
            modelLabel: 'M',
            efforts: [],
            fastMode: false,
          },
        ],
        stored: null,
        compactionProblem: 'missing',
        turns: new Map(),
        ready: true,
        usage: null,
      })
      expect((await runtime.status()).activity).toEqual({ kind: 'setup', need: 'compaction' })
      expect((await runtime.status()).compaction).toBeNull()
    } finally {
      closeDb()
    }
  })
  it('projects prepared, immediate, manual and runtime compactions with bounded summaries', () => {
    const message: ChatMessage = {
      id: 'assistant',
      conversationId: 'conversation',
      role: 'assistant',
      createdAt: Date.parse('2026-09-25T10:00:00.000Z'),
      parts: [
        { type: 'compaction', id: 'a', text: 'prepared', strategy: 'summary', origin: 'prepared' },
        { type: 'compaction', id: 'b', text: 'immediate', strategy: 'summary' },
        { type: 'compaction', id: 'c', text: 'x'.repeat(16_001), strategy: 'summary', origin: 'manual' },
        { type: 'compaction', id: 'd', text: 'private', strategy: 'codex-native' },
      ],
    }
    expect(projectChatMessages([message])).toMatchObject([
      { kind: 'compaction', origin: 'prepared', summary: 'prepared', truncated: false },
      { kind: 'compaction', origin: 'immediate', summary: 'immediate', truncated: false },
      { kind: 'compaction', origin: 'manual', truncated: true },
      { kind: 'compaction', origin: 'runtime', summary: null, truncated: false },
    ])
  })
  it('reports the input that started the current turn and clears it when idle', async () => {
    freshDb()
    try {
      const runtime = Object.create(BotRuntime.prototype) as BotRuntime
      Object.assign(runtime, {
        refreshAccounts: vi.fn(async () => {}),
        pending: () => [],
        queue: { list: () => [] },
        holdManager: { state: { state: 'none', reason: null, since: null, interruptedTurn: false } },
        host: {},
        events: { lastSeq: 0 },
        accountOptions: [
          {
            id: 'p::m',
            providerId: 'p',
            providerLabel: 'P',
            modelId: 'm',
            modelLabel: 'M',
            efforts: [],
            fastMode: false,
          },
        ],
        compactionProblem: null,
        stored: null,
        turns: new Map([
          [
            null,
            {
              key: null,
              inputId: 'queued-input',
              startedAt: '2026-09-25T10:00:00.000Z',
              cancelling: false,
              tool: null,
            },
          ],
          [
            'run-1',
            {
              key: 'run-1',
              inputId: 'run-input',
              startedAt: '2026-09-25T09:59:00.000Z',
              cancelling: true,
              tool: { tool: 'browser_navigate', target: 'example.com' },
            },
          ],
        ]),
      })
      const status = await runtime.status()
      // Older readers see the bot's own conversation's turn; newer ones every turn, its own first.
      expect(status.turn).toEqual({
        state: 'running',
        startedAt: '2026-09-25T10:00:00.000Z',
        inputId: 'queued-input',
        runId: null,
      })
      expect(status.turns).toEqual([
        { state: 'running', startedAt: '2026-09-25T10:00:00.000Z', inputId: 'queued-input', runId: null, tool: null },
        {
          state: 'cancelling',
          startedAt: '2026-09-25T09:59:00.000Z',
          inputId: 'run-input',
          runId: 'run-1',
          tool: { tool: 'browser_navigate', target: 'example.com' },
        },
      ])
      expect(status.activity).toEqual({ kind: 'tool', tool: 'browser_navigate', target: 'example.com' })
      Object.assign(runtime, { turns: new Map() })
      expect((await runtime.status()).turn.inputId).toBeNull()
      expect((await runtime.status()).turns).toEqual([])
    } finally {
      closeDb()
    }
  })
  it('returns a conflict before a primary conversation exists', async () => {
    const runtime = Object.create(BotRuntime.prototype) as BotRuntime
    await expect(runtime.conversationCall({ op: 'chatGetConvTools', args: [] })).rejects.toMatchObject({
      status: 409,
      code: 'CONFLICT',
    })
  })
})

describe('fleet model selection', () => {
  it('rejects a new hidden main or compaction selection before persisting the bot profile', async () => {
    freshDb()
    try {
      setHiddenChatModels('provider', ['hidden'])
      const runtime = Object.create(BotRuntime.prototype) as BotRuntime
      Object.assign(runtime, { botId: 'bot', disposed: false, stored: null })
      const profile = {
        botId: 'bot',
        name: 'Bot',
        instructions: '',
        ceiling: 'ask' as const,
        selection: null,
        compaction: null,
        gateway: { peersEnabled: true, artifactsEnabled: false, desktopBridgeEnabled: false },
      }
      const selection = { providerId: 'provider', modelId: 'hidden', reasoning: null, fastMode: false }
      await expect(runtime.profile({ ...profile, selection })).rejects.toThrow('Hidden models cannot be selected')
      await expect(
        runtime.profile({ ...profile, compaction: { ...selection, intervalTokens: 100000, contextLimitTokens: null } })
      ).rejects.toThrow('Hidden models cannot be selected')
    } finally {
      closeDb()
    }
  })
  it('keeps an already chosen environment default when a bot inherits it after it was hidden', async () => {
    freshDb()
    try {
      setHiddenChatModels('provider', ['hidden'])
      const runtime = Object.create(BotRuntime.prototype) as BotRuntime
      Object.assign(runtime, {
        botId: 'bot',
        disposed: false,
        stored: null,
        accountOptions: [],
        ensureConversation: vi.fn(async () => {}),
        refreshAccounts: vi.fn(async () => {}),
        changed: vi.fn(),
        tick: vi.fn(async () => {}),
        status: vi.fn(async () => ({})),
      })
      await expect(
        runtime.profile({
          botId: 'bot',
          name: 'Bot',
          instructions: '',
          ceiling: 'ask',
          selection: null,
          compaction: {
            providerId: 'provider',
            modelId: 'hidden',
            reasoning: null,
            fastMode: false,
            intervalTokens: 100000,
          },
          compactionInherited: true,
          gateway: { peersEnabled: true, artifactsEnabled: false, desktopBridgeEnabled: false },
        })
      ).resolves.toEqual({})
      expect(runtime.settingsUsage().compaction?.modelId).toBe('hidden')
    } finally {
      closeDb()
    }
  })
  it('preserves a hidden current selection and falls back only after its removal', () => {
    const models = [
      {
        id: 'p::hidden',
        providerId: 'p',
        modelId: 'hidden',
        providerLabel: 'P',
        modelLabel: 'Hidden',
        efforts: ['low'],
        fastMode: true,
      },
      {
        id: 'p::visible',
        providerId: 'p',
        modelId: 'visible',
        providerLabel: 'P',
        modelLabel: 'Visible',
        efforts: ['low'],
        fastMode: false,
      },
    ]
    const visible = visibleFleetModels(models, (provider) => (provider === 'p' ? ['hidden'] : []))
    expect(visible.map((item) => item.modelId)).toEqual(['visible'])
    expect(
      effectiveFleetSelection(
        models,
        { providerId: 'p', modelId: 'hidden', reasoning: 'low', fastMode: true },
        { providerId: 'p', modelId: 'visible', reasoning: 'low', fastMode: true },
        visible
      )
    ).toEqual({ providerId: 'p', modelId: 'hidden', reasoning: 'low', fastMode: true })
    const defaults = { providerId: 'p', modelId: 'hidden', reasoning: 'low', fastMode: true }
    expect(effectiveFleetSelection(models, null, defaults, visible)?.modelId).toBe('visible')
    expect(effectiveFleetSelection(visible, { ...defaults }, defaults, visible)?.modelId).toBe('visible')
    expect(effectiveFleetSelection(models, null, defaults, [])).toBeNull()
    expect(effectiveFleetSelection(models, { ...defaults }, defaults, [])?.modelId).toBe('hidden')
  })
})
describe('fleet image ids and signatures', () => {
  it('uses opaque stable ids and checks image bytes', () => {
    expect(imageId('a', '../message', 'part')).toMatch(/^a-[A-Za-z0-9_-]{32}$/)
    expect(imageId('a', '../message', 'part')).toBe(imageId('a', '../message', 'part'))
    expect(imageId('g', '../message', 'part')).not.toBe(imageId('a', '../message', 'part'))
    expect(imageMediaType(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))).toBe('image/png')
    expect(imageMediaType(Buffer.from('not a png'))).toBeNull()
  })
  it('keeps completed tool images readable after the process cache is cleared', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'fleet-tool-images-'))
    try {
      const png = Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScL/nwAAAABJRU5ErkJggg==',
        'base64'
      )
      const output = mcpResultToChatToolOutput({
        content: [{ type: 'image', mimeType: 'image/png', data: png.toString('base64') }],
      })
      const image = output.images?.[0]
      expect(image).toBeDefined()
      const store = new FleetImageStore(dir)
      const ref = await store.capture(image!)
      expect(ref?.id).toMatch(/^t-[A-Za-z0-9_-]{32}$/)
      clearEphemeralToolImages()
      const reopened = new FleetImageStore(dir)
      await reopened.load()
      expect((await reopened.read(ref!.id, 'conversation', []))?.bytes).toEqual(png)
      const part = {
        type: 'tool' as const,
        id: 'tool',
        toolCallId: 'tool',
        toolName: 'computer_screenshot',
        input: {},
        state: { status: 'completed' as const, output },
      }
      expect(reopened.toolRefs(part)).toEqual([ref])
    } finally {
      clearEphemeralToolImages()
      await rm(dir, { recursive: true, force: true })
    }
  })
})
afterEach(() => {
  vi.unstubAllEnvs()
  vi.useRealTimers()
})

describe('instance configuration', () => {
  it('is inert outside exact bot mode and validates required values', () => {
    expect(parseBotInstanceConfig({ MAESTRLY_BOT_MODE: '0' })).toBeNull()
    expect(() => parseBotInstanceConfig({ MAESTRLY_BOT_MODE: '1' })).toThrow('controlToken')
    expect(() => parseBotInstanceConfig({ MAESTRLY_BOT_MODE: '1', MAESTRLY_BOT_CONTROL_TOKEN: 'short' })).toThrow(
      'controlToken'
    )
    const token = randomBytes(32).toString('base64url')
    const config = parseBotInstanceConfig({ MAESTRLY_BOT_MODE: '1', MAESTRLY_BOT_CONTROL_TOKEN: token })
    expect(config).toMatchObject({ controlHost: '0.0.0.0', controlPort: 7680 })
    expect(() =>
      parseBotInstanceConfig({
        MAESTRLY_BOT_MODE: '1',
        MAESTRLY_BOT_CONTROL_TOKEN: token,
        MAESTRLY_BOT_CONTROL_PORT: '65536',
      })
    ).toThrow('controlPort')
  })
})

describe('bot identity', () => {
  it('only appears for the primary standalone conversation in bot mode', () => {
    setBotIdentity('/bot/chat', {
      botId: 'scout',
      name: 'Scout',
      instructions: 'Track updates.',
      ceiling: 'ask',
      selection: null,
      compaction: null,
      gateway: { peersEnabled: false, artifactsEnabled: false, desktopBridgeEnabled: false },
    })
    expect(botIdentityPrompt('/bot/chat')).toBe('')
    vi.stubEnv('MAESTRLY_BOT_MODE', '1')
    expect(botIdentityPrompt('/other/chat')).toBe('')
    expect(botIdentityPrompt('/bot/chat')).toContain('# Bot identity\nYour name is Scout.')
    expect(botIdentityPrompt('/bot/chat')).toContain('Track updates.')
    expect(botIdentityPrompt('/bot/chat')).toContain('Plan review is unavailable')
    expect(botIdentityPrompt('/bot/chat')).toContain('present it directly in the conversation')
    // Its conversations work at once, in the same folder.
    expect(botIdentityPrompt('/bot/chat')).toContain('may be working at the same time in the same folder')
    expect(botIdentityPrompt('/bot/chat')).toContain('Node.js 24')
    expect(botIdentityPrompt('/bot/chat')).toContain('mise use node@20')
    expect(botIdentityPrompt('/bot/chat')).toContain('there is no sudo or Docker')
    // Screenshots reach the owner's conversation only when the bot shares them.
    expect(botIdentityPrompt('/bot/chat')).toContain('with share set to true')
    expect(botIdentityPrompt('/bot/chat')).not.toContain('automatically appear')
  })

  it("keeps the owner's computer out of reach unless the gateway routes desktop calls, and then sets the rules", () => {
    vi.stubEnv('MAESTRLY_BOT_MODE', '1')
    const profile = {
      botId: 'scout',
      name: 'Scout',
      instructions: '',
      ceiling: 'ask' as const,
      selection: null,
      compaction: null,
      gateway: { peersEnabled: false, artifactsEnabled: false, desktopBridgeEnabled: false },
    }
    setBotIdentity('/bot/macs', profile)
    const closed = botIdentityPrompt('/bot/macs')
    expect(closed).toContain("Never try to reach the owner's computer.")
    expect(closed).not.toContain('desktop_')
    setBotIdentity('/bot/macs', { ...profile, gateway: { ...profile.gateway, desktopBridgeEnabled: true } })
    const open = botIdentityPrompt('/bot/macs')
    expect(open).not.toContain("Never try to reach the owner's computer.")
    expect(open).toContain('only through the desktop_* tools, and only those that gave you access')
    expect(open).toContain('use the computer or environment it was created on')
    expect(open).toContain('ask which one before you start')
    expect(open).toContain('do not move the work elsewhere on your own')
    expect(open).toContain('one that is stopped starts when you call it')
    expect(open).toContain('Permission prompts and plan approvals in those conversations stay with the owner')
  })

  it('says nothing of runners without them, and with them tells the bot to send heavy work there and end its turn', () => {
    vi.stubEnv('MAESTRLY_BOT_MODE', '1')
    const profile = {
      botId: 'scout',
      name: 'Scout',
      instructions: '',
      ceiling: 'ask' as const,
      selection: null,
      compaction: null,
      gateway: { peersEnabled: false, artifactsEnabled: false, desktopBridgeEnabled: false },
    }
    let runners = false
    setBotIdentity('/bot/runners', profile, () => [], { runners: () => runners })
    expect(botIdentityPrompt('/bot/runners')).not.toContain('runner_')
    setBotIdentity('/bot/plain', profile)
    expect(botIdentityPrompt('/bot/plain')).not.toContain('runner_')
    runners = true
    const open = botIdentityPrompt('/bot/runners')
    // A section of its own, after the rest of the identity, rather than a sentence inside it.
    expect(open).toContain('\n\n## Heavy work runs on a runner\n')
    expect(open.indexOf('## Heavy work')).toBeGreaterThan(open.indexOf('Plan review is unavailable'))
    // The tools come with the gateway, whether or not a computer is linked.
    expect(open).not.toContain('You have runners')
    expect(open).toContain('instead of running it in a terminal or shell here')
    expect(open).toContain('ffmpeg')
    expect(open).toContain('Whisper')
    expect(open).toContain('a full test suite')
    expect(open).toContain('more than about a minute of CPU or a GB or more of memory')
    expect(open).toContain('Quick work stays here')
    expect(open).toContain('When a job is borderline, use a runner')
    expect(open).toContain('stop it and send it to a runner')
    expect(open).toContain('or when runner_list shows no runner')
    expect(open).toContain('check runner_list first')
    expect(open).toContain('Keep the command self-contained')
    expect(open).toContain('Declare every output')
    expect(open).toContain('named caches')
    expect(open).toContain('end your turn')
    expect(open).toContain('as a new message')
  })

  it('describes one desktop with the browser and terminals as windows, or else two screens', () => {
    vi.stubEnv('MAESTRLY_BOT_MODE', '1')
    const profile = {
      botId: 'scout',
      name: 'Scout',
      instructions: '',
      ceiling: 'ask' as const,
      selection: null,
      compaction: null,
      gateway: { peersEnabled: false, artifactsEnabled: false, desktopBridgeEnabled: false },
    }
    let unified = true
    setBotIdentity('/bot/desk', profile, () => [], { unifiedDesktop: () => unified })
    const desktop = botIdentityPrompt('/bot/desk')
    expect(desktop).toContain('one Linux desktop of your own')
    expect(desktop).toContain('your Maestrly browser is a window there')
    expect(desktop).toContain('terminal_*')
    expect(desktop).toContain('browser_*')
    expect(desktop).toContain('computer_*')
    expect(desktop).not.toContain('two screens')
    unified = false
    const screens = botIdentityPrompt('/bot/desk')
    expect(screens).toContain('two screens of your own')
    expect(screens).not.toContain('one Linux desktop')
  })

  it('tells a bot with its own Chromium that its site logins are its own', () => {
    vi.stubEnv('MAESTRLY_BOT_MODE', '1')
    const profile = {
      botId: 'scout',
      name: 'Scout',
      instructions: '',
      ceiling: 'ask' as const,
      selection: null,
      compaction: null,
      gateway: { peersEnabled: false, artifactsEnabled: false, desktopBridgeEnabled: false },
    }
    let own = true
    setBotIdentity('/bot/own', profile, () => [{ botId: 'partner', name: 'Partner' }], {
      unifiedDesktop: () => true,
      ownBrowser: () => own,
    })
    const chromium = botIdentityPrompt('/bot/own')
    expect(chromium).toContain('your own Chromium is a window there, with your own profile and site logins')
    expect(chromium).toContain('browser_tabs lists only the tabs of this conversation')
    expect(chromium).not.toContain('site logins (browser cookies)')
    expect(chromium).toContain('Your conversation, memory, screens and site logins stay your own.')
    expect(chromium).toContain('Environment skill folders (~/.agents/skills, ~/.claude/skills, ~/.codex/skills)')
    expect(chromium).toContain('Always use skill_create, skill_patch and skill_write_file')
    own = false
    const shared = botIdentityPrompt('/bot/own')
    expect(shared).toContain('your Maestrly browser is a window there')
    expect(shared).toContain('MCP servers and site logins (browser cookies) with them')
  })
})

describe('persistent input queue', () => {
  it('persists owner images as files and rejects mismatched magic bytes', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'fleet-image-queue-'))
    try {
      const file = path.join(dir, 'fleet-instance', 'inputs.json')
      const queue = new InstanceInputQueue(file, attachmentsFor(file))
      const png = Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScL/nwAAAABJRU5ErkJggg==',
        'base64'
      )
      const input = {
        idempotencyKey: key(),
        source: 'owner' as const,
        text: '',
        attachments: [{ name: 'small.png', mediaType: 'image/png' as const, dataBase64: png.toString('base64') }],
      }
      const receipt = await queue.enqueue(input)
      expect(await readFile(path.join(attachmentsFor(file), receipt.inputId, '0.png'))).toEqual(png)
      const index = await readFile(file, 'utf8')
      expect(index).not.toContain(input.attachments[0].dataBase64)
      const reopened = new InstanceInputQueue(file, attachmentsFor(file))
      await reopened.load()
      expect(reopened.refs(reopened.list()[0])).toMatchObject([
        { id: `q-${receipt.inputId}-0`, mediaType: 'image/png' },
      ])
      expect((await reopened.readAttachments(reopened.list()[0]))[0].bytes).toEqual(png)
      expect((await reopened.readImage(`q-${receipt.inputId}-0`))?.bytes).toEqual(png)
      await expect(
        queue.enqueue({
          ...input,
          idempotencyKey: key(),
          attachments: [{ ...input.attachments[0], mediaType: 'image/jpeg' }],
        })
      ).rejects.toThrow('media type')
      expect(await reopened.delete(receipt.inputId)).toBe('deleted')
      await reopened.cleanup(receipt.inputId)
      expect(await reopened.readImage(`q-${receipt.inputId}-0`)).toBeNull()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
  it('keeps memory and disk unchanged after failed writes, then retries each mutation', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'fleet-instance-'))
    try {
      const file = path.join(dir, 'queue.json')
      let failNext = true
      const queue = new InstanceInputQueue(file, attachmentsFor(file), async (target, contents) => {
        if (failNext) {
          failNext = false
          throw new Error('disk full')
        }
        await writeFile(target, contents)
      })
      const input = { idempotencyKey: key(), source: 'owner' as const, text: 'hello' }
      await expect(queue.enqueue(input)).rejects.toThrow('disk full')
      expect(queue.list()).toHaveLength(0)
      const receipt = await queue.enqueue(input)
      const checkDisk = async () => {
        const reopened = new InstanceInputQueue(file, attachmentsFor(file))
        await reopened.load()
        expect(reopened.all()).toEqual(queue.all())
      }
      await checkDisk()
      failNext = true
      await expect(queue.markStarted(receipt.inputId)).rejects.toThrow('disk full')
      expect(queue.list()).toHaveLength(1)
      await checkDisk()
      await queue.markStarted(receipt.inputId)
      const removable = await queue.enqueue({ idempotencyKey: key(), source: 'owner', text: 'remove' })
      failNext = true
      await expect(queue.delete(removable.inputId)).rejects.toThrow('disk full')
      expect(queue.list().map((item) => item.id)).toContain(removable.inputId)
      await checkDisk()
      expect(await queue.delete(removable.inputId)).toBe('deleted')
      const pending = await queue.enqueue({ idempotencyKey: key(), source: 'owner', text: 'wait' })
      failNext = true
      const continuation = { idempotencyKey: key(), source: 'continuation' as const, text: 'resume' }
      await expect(queue.enqueue(continuation)).rejects.toThrow('disk full')
      expect(queue.list().map((item) => item.id)).toEqual([pending.inputId])
      await checkDisk()
      const next = await queue.enqueue(continuation)
      expect(queue.all()[0].id).toBe(next.inputId)
      expect(queue.list().map((item) => item.id)).toEqual([next.inputId, pending.inputId])
      await checkDisk()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
  it('retains receipts, idempotency and continuation priority across restart', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'fleet-instance-'))
    try {
      const file = path.join(dir, 'inputs.json')
      const queue = new InstanceInputQueue(file, attachmentsFor(file))
      await queue.load()
      const firstKey = key()
      const first = await queue.enqueue({ idempotencyKey: firstKey, source: 'owner', text: 'hello' })
      const again = await queue.enqueue({ idempotencyKey: firstKey, source: 'owner', text: 'changed' })
      expect(again).toEqual(first)
      const second = await queue.enqueue({
        idempotencyKey: key(),
        source: 'routine',
        text: 'run',
        routine: { id: 'routine-1', title: 'Check' },
      })
      const continuation = await queue.enqueue({ idempotencyKey: key(), source: 'continuation', text: 'resume' })
      expect(queue.list().map((item) => item.id)).toEqual([continuation.inputId, first.inputId, second.inputId])
      const reopened = new InstanceInputQueue(file, attachmentsFor(file))
      await reopened.load()
      expect(reopened.list().map((item) => item.id)).toEqual([continuation.inputId, first.inputId, second.inputId])
      await reopened.markStarted(continuation.inputId)
      await reopened.mapNativeMessage(continuation.inputId, 'native-user')
      const mapped = new InstanceInputQueue(file, attachmentsFor(file))
      await mapped.load()
      expect(mapped.all().find((item) => item.id === continuation.inputId)?.nativeMessageId).toBe('native-user')
      expect(await reopened.delete(continuation.inputId)).toBe('started')
      expect(await reopened.delete(first.inputId)).toBe('deleted')
      expect(await reopened.delete('missing')).toBe('missing')
      expect(() =>
        promptForInput({ idempotencyKey: key(), source: 'peer', text: 'Hi', peer: { botId: 'peer', name: 'Peer' } })
      ).not.toThrow()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
  it('recovers an ambiguous turn admission without duplicating persisted native messages', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'fleet-instance-'))
    try {
      const file = path.join(dir, 'queue.json')
      const queue = new InstanceInputQueue(file, attachmentsFor(file))
      const receipt = await queue.enqueue({ idempotencyKey: key(), source: 'owner', text: 'Hello' })
      await queue.markStarted(receipt.inputId)
      const beforeAdmission = new InstanceInputQueue(file, attachmentsFor(file))
      await beforeAdmission.load()
      await beforeAdmission.reconcile([])
      expect(beforeAdmission.list().map((item) => item.id)).toContain(receipt.inputId)
      await beforeAdmission.markStarted(receipt.inputId)
      const afterAdmission = new InstanceInputQueue(file, attachmentsFor(file))
      await afterAdmission.load()
      await afterAdmission.reconcile([{ id: 'native-user', at: Date.now(), text: 'Hello' }])
      expect(afterAdmission.list()).toHaveLength(0)
      expect(afterAdmission.all()[0].nativeMessageId).toBe('native-user')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
  it('serializes overlapping atomic writes', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'fleet-instance-'))
    try {
      const file = path.join(dir, 'queue.json')
      const queue = new InstanceInputQueue(file, attachmentsFor(file))
      await Promise.all(
        Array.from({ length: 20 }, (_, index) =>
          queue.enqueue({ idempotencyKey: key(), source: 'owner', text: String(index) })
        )
      )
      const reopened = new InstanceInputQueue(file, attachmentsFor(file))
      await reopened.load()
      expect(reopened.list()).toHaveLength(20)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
  it('replays idempotency only within 24 hours', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'))
    const dir = await mkdtemp(path.join(os.tmpdir(), 'fleet-instance-'))
    try {
      const queue = new InstanceInputQueue(path.join(dir, 'queue.json'), path.join(dir, 'attachments'))
      const idempotencyKey = key()
      const first = await queue.enqueue({ idempotencyKey, source: 'owner', text: 'First' })
      vi.setSystemTime(new Date('2026-01-02T00:00:01.000Z'))
      const next = await queue.enqueue({ idempotencyKey, source: 'owner', text: 'Next' })
      expect(next.inputId).not.toBe(first.inputId)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
  it('uses exact source wrappers and requires source metadata', async () => {
    expect(promptForInput({ idempotencyKey: key(), source: 'owner', text: 'Hi' })).toBe('Hi')
    expect(
      promptForInput({ idempotencyKey: key(), source: 'routine', text: 'check', routine: { id: 'r', title: 'Daily' } })
    ).toBe('Scheduled routine "Daily". Do this now:\n\ncheck')
    expect(
      promptForInput({ idempotencyKey: key(), source: 'peer', text: 'hello', peer: { botId: 'p', name: 'Peer' } })
    ).toBe(
      `Message from bot "Peer" (id p), delivered by the Maestrly gateway:\n\nhello\n\n${PEER_REPLY_NOTE} Send a reply with bot_peers_send.`
    )
    const dir = await mkdtemp(path.join(os.tmpdir(), 'fleet-instance-'))
    try {
      const queue = new InstanceInputQueue(path.join(dir, 'queue.json'), path.join(dir, 'attachments'))
      await expect(queue.enqueue({ idempotencyKey: key(), source: 'peer', text: 'hello' })).rejects.toThrow('metadata')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('transcript projection', () => {
  it('projects an image-only owner message without a native text part', () => {
    const message: ChatMessage = {
      id: 'm',
      conversationId: 'c',
      role: 'user',
      createdAt: Date.now(),
      parts: [
        {
          type: 'file',
          id: 'p',
          name: 'photo.png',
          mediaType: 'image/png',
          kind: 'image',
          artifactId: 'artifact',
          byteSize: 42,
        },
      ],
    }
    expect(projectChatMessages([message])).toMatchObject([
      { kind: 'user', text: '', images: [{ id: imageId('a', 'm', 'p'), name: 'photo.png' }] },
    ])
  })
  it('shows what a task is, which model runs it and what it is doing', () => {
    const profile = {
      version: 1 as const,
      agentName: 'general-purpose',
      effective: {
        providerId: 'builtin_claude_subscription',
        modelId: 'haiku',
        configuredEffort: 'low',
        sentEffort: 'low',
        source: 'bot-delegation' as const,
        ruleKey: 'simple',
        candidateIndex: 0,
      },
      attempts: [],
      delegation: { complexity: 'simple' as const, declared: true, tier: 'fast' as const, upgraded: false },
    }
    const task = (id: string, state: Extract<MessagePart, { type: 'tool' }>['state']): MessagePart => ({
      type: 'tool',
      id,
      toolCallId: id,
      toolName: 'task',
      input: {
        agent: 'general-purpose',
        prompt: '\nTranscribe EP14\nSave it to transcript.md',
        complexity: 'simple',
      },
      state,
    })
    const message = (parts: MessagePart[]): ChatMessage => ({
      id: 'assistant-' + parts.length,
      conversationId: 'c',
      role: 'assistant',
      createdAt: Date.now(),
      parts,
    })
    const [running] = projectChatMessages([
      message([task('t1', { status: 'running', sub: { profile, phase: 'Downloading the recording' } })]),
    ])
    expect(running).toMatchObject({
      kind: 'tool',
      name: 'task',
      target: 'Transcribe EP14',
      task: {
        agent: 'general-purpose',
        model: 'haiku',
        activity: 'Downloading the recording',
        delegation: { complexity: 'simple', declared: true, tier: 'fast', upgraded: false },
      },
    })
    const [done, bare] = projectChatMessages([
      {
        ...message([
          task('t2', { status: 'completed', output: 'done', sub: { profile } }),
          task('t3', { status: 'completed', output: 'done' }),
        ]),
        finishReason: 'stop',
      },
    ])
    expect(done).toMatchObject({ task: { activity: null, model: 'haiku' } })
    expect(bare).toMatchObject({ task: { model: null, activity: null } })
    expect((bare as { task: object }).task).not.toHaveProperty('delegation')
  })
  it('sends a tool output with images as its text only: the images travel as refs, never as JSON', () => {
    const tool = (id: string, output: unknown): MessagePart => ({
      type: 'tool',
      id,
      toolCallId: id,
      toolName: 'view_image',
      input: { path: '/tmp/crop.png' },
      state: { status: 'completed', output } as Extract<MessagePart, { type: 'tool' }>['state'],
    })
    const message: ChatMessage = {
      id: 'assistant',
      conversationId: 'c',
      role: 'assistant',
      createdAt: Date.now(),
      parts: [
        tool('viewed', {
          text: 'Viewed image: /tmp/crop.png',
          images: [{ id: 'tool-image:internal', mediaType: 'image/png', byteSize: 4, name: 'crop.png' }],
        }),
        tool('other', { delivered: true, text: 'kept as data' }),
      ],
    }
    const [viewed, other] = projectChatMessages([message])
    expect(viewed).toMatchObject({ kind: 'tool', output: 'Viewed image: /tmp/crop.png' })
    expect(JSON.stringify(viewed)).not.toContain('tool-image:internal')
    // Any other object is not a tool output envelope: it stays JSON.
    expect(other).toMatchObject({ kind: 'tool', output: JSON.stringify({ delivered: true, text: 'kept as data' }) })
  })
  it('keeps a long turn in the order it happened, across pages, and never shows a leftover tool as running', () => {
    const tool = (index: number, status: 'completed' | 'running'): MessagePart => ({
      type: 'tool',
      id: 'tool-' + index,
      toolCallId: 'tool-' + index,
      toolName: 'bash',
      input: { command: 'step ' + index },
      state: status === 'completed' ? { status, output: 'ok' } : { status },
    })
    const parts: MessagePart[] = [{ type: 'text', id: 'intro', text: 'Starting' }]
    for (let index = 1; index <= 11; index++) parts.push(tool(index, index === 3 ? 'running' : 'completed'))
    parts.push({ type: 'text', id: 'outro', text: 'Done' })
    const message = (id: string, finishReason?: string): ChatMessage => ({
      id,
      conversationId: 'c',
      role: 'assistant',
      createdAt: Date.parse('2026-09-24T21:29:45.794Z'),
      parts,
      ...(finishReason ? { finishReason } : {}),
    })
    const items = projectChatMessages([message('turn', 'stop')])
    const order = ['Starting', ...Array.from({ length: 11 }, (_, index) => 'step ' + (index + 1)), 'Done']
    const label = (item: FleetTranscriptItem) =>
      item.kind === 'tool' ? item.target : item.kind === 'assistant' ? item.text : item.kind
    const pages: FleetTranscriptItem[][] = []
    let before: string | null = null
    do {
      const page = transcriptPage(items, before, 5)
      pages.unshift(page.items)
      before = page.before
    } while (before)
    expect(pages.flat().map(label)).toEqual(order)
    // Its turn is over: nothing will ever update the third command (Codex kept a process nobody reported on).
    expect(items.find((item) => item.kind === 'tool' && item.target === 'step 3')).toMatchObject({
      state: 'interrupted',
    })
    // While the turn streams, it is still running.
    expect(
      projectChatMessages([message('live')]).find((item) => item.kind === 'tool' && item.target === 'step 3')
    ).toMatchObject({ state: 'running' })
  })
  it('attaches generated image refs to the producing tool item', () => {
    const message: ChatMessage = {
      id: 'assistant',
      conversationId: 'c',
      role: 'assistant',
      createdAt: Date.now(),
      parts: [
        {
          type: 'tool',
          id: 'tool',
          toolCallId: 'tool',
          toolName: 'generate_image',
          input: {},
          state: { status: 'completed', output: 'Image saved' },
        },
        {
          type: 'generated-image',
          id: 'generated',
          artifactId: 'artifact',
          name: 'generated.png',
          mediaType: 'image/png',
          byteSize: 100,
        },
      ],
    }
    expect(projectChatMessages([message])).toMatchObject([
      { kind: 'tool', images: [{ id: imageId('g', 'assistant', 'generated') }], shared: true },
    ])
  })
  it('marks the images of a tool as shared only when the bot asked to share them', () => {
    const screenshot = (id: string, input: unknown): MessagePart => ({
      type: 'tool',
      id,
      toolCallId: id,
      toolName: 'browser_screenshot',
      input,
      state: {
        status: 'completed',
        output: { text: 'Captured', images: [{ id: 'tool-image:' + id, mediaType: 'image/png' }] },
      },
    })
    const message: ChatMessage = {
      id: 'assistant',
      conversationId: 'c',
      role: 'assistant',
      createdAt: Date.now(),
      parts: [screenshot('inspect', {}), screenshot('shared', { share: true }), screenshot('loose', { share: 'yes' })],
    }
    const refs = (part: MessagePart) => [
      { id: 'img-' + (part.type === 'tool' ? part.id : ''), mediaType: 'image/png' as const, byteSize: 1, name: null },
    ]
    const items = projectChatMessages([message], [], (part) => refs(part))
    expect(items.map((item) => (item.kind === 'tool' ? item.shared : undefined))).toEqual([false, true, false])
    // Nothing to show, nothing to flag.
    expect(projectChatMessages([message])[0]).not.toHaveProperty('shared')
  })
  it('keeps continuation source before and after native message id mapping', () => {
    const createdAt = Date.UTC(2026, 0, 1)
    const input = { idempotencyKey: key(), source: 'continuation' as const, text: 'The owner handed the screen back.' }
    const queued = {
      id: key(),
      itemId: 'input:continue',
      at: new Date(createdAt).toISOString(),
      input,
      attachments: [],
      started: true,
    }
    const messages = [
      {
        id: 'earlier',
        conversationId: 'c',
        role: 'user',
        createdAt: createdAt - 10_000,
        parts: [{ type: 'text', id: 't1', text: 'Earlier' }],
      },
      {
        id: 'native-continue',
        conversationId: 'c',
        role: 'user',
        createdAt: createdAt + 100,
        parts: [{ type: 'text', id: 't2', text: input.text }],
      },
    ] as ChatMessage[]
    expect(projectChatMessages(messages, [queued])[1]).toMatchObject({
      id: 'input:continue',
      kind: 'user',
      source: 'continuation',
    })
    expect(projectChatMessages(messages, [{ ...queued, nativeMessageId: 'native-continue' }])[1]).toMatchObject({
      id: 'input:continue',
      kind: 'user',
      source: 'continuation',
    })
    expect(projectChatMessages(messages, [queued])[0]).toMatchObject({ source: 'owner', text: 'Earlier' })
  })
  it('derives permission tools from call input and native command resources', () => {
    const messages = [
      {
        id: 'assistant',
        conversationId: 'c',
        role: 'assistant',
        createdAt: Date.now(),
        parts: [
          {
            type: 'tool',
            id: 'call',
            toolCallId: 'call',
            toolName: 'computer_click',
            input: { x: 10, y: 20 },
            state: { status: 'running' },
          },
        ],
      },
    ] as ChatMessage[]
    expect(
      permissionTool(
        { action: 'mcp', toolName: 'computer_click', toolCallId: 'call', resources: ['computer_click'] },
        messages
      )
    ).toEqual({ name: 'computer_click', target: '(10, 20)' })
    expect(permissionTool({ action: 'bash', toolName: 'bash', resources: ['ls -la'] }, [])).toEqual({
      name: 'bash',
      target: 'ls -la',
    })
    expect(permissionTool({ action: 'mcp', resources: ['computer_click'] }, [])).toBeNull()
  })
  it('maps native parts, keeps user metadata, projects reasoning and pages by stable ids', () => {
    const createdAt = Date.UTC(2026, 0, 1)
    const messages = [
      {
        id: 'user-message',
        conversationId: 'c',
        role: 'user',
        createdAt,
        parts: [{ type: 'text', id: 't', text: 'Scheduled routine "Daily". Do this now:\n\nOriginal' }],
      },
      {
        id: 'assistant-message',
        conversationId: 'c',
        role: 'assistant',
        createdAt: createdAt + 1,
        parts: [
          { type: 'text', id: 'text', text: 'Answer' },
          { type: 'reasoning', id: 'think', text: 'secret' },
          {
            type: 'tool',
            id: 'call',
            toolCallId: 'call',
            toolName: 'browser_navigate',
            input: { url: 'https://example.com/path' },
            state: { status: 'completed', output: 'done' },
          },
          {
            type: 'tool',
            id: 'question',
            toolCallId: 'question',
            toolName: 'ask_question',
            input: { questions: [{ question: 'Proceed?', header: 'Choice', options: [{ label: 'Yes' }] }] },
            state: { status: 'running' },
          },
          {
            type: 'tool',
            id: 'bad',
            toolCallId: 'bad',
            toolName: 'computer_click',
            input: { x: 10, y: 20 },
            state: { status: 'error', error: 'Failed' },
          },
        ],
      },
    ] as ChatMessage[]
    const inputs = [
      {
        id: key(),
        itemId: 'input:stable',
        at: new Date(createdAt).toISOString(),
        started: true,
        attachments: [],
        input: {
          idempotencyKey: key(),
          source: 'routine' as const,
          text: 'Original',
          routine: { id: 'r', title: 'Daily' },
        },
      },
    ]
    const items = projectChatMessages(messages, inputs)
    expect(items.map((item) => item.kind)).toEqual(['user', 'assistant', 'reasoning', 'tool', 'question', 'tool'])
    expect(items[0]).toMatchObject({ id: 'input:stable', kind: 'user', text: 'Original', source: 'routine' })
    // Reasoning keeps its part's place; readers that did not ask for it never receive it.
    expect(items[2]).toEqual({
      kind: 'reasoning',
      id: 'assistant-message:1',
      at: new Date(createdAt + 1).toISOString(),
      text: 'secret',
      truncated: false,
      streaming: true,
    })
    expect(items[3]).toMatchObject({ id: 'assistant-message:2', target: 'example.com/path', state: 'done' })
    expect(items[5]).toMatchObject({ target: '(10, 20)', state: 'error' })
    expect(toolTarget({ command: 'x'.repeat(100) })).toHaveLength(80)
    const page = transcriptPage(items, null, 2)
    expect(page.items).toHaveLength(2)
    expect(transcriptPage(items, page.before, 2).items.map((item) => item.id)).toEqual(
      items.slice(2, 4).map((item) => item.id)
    )
  })

  it('projects reasoning of assistant messages only, cut for display and settled once the message ends', () => {
    const long = 'x'.repeat(FLEET_REASONING_TEXT_MAX + 5)
    const message = (id: string, role: 'user' | 'assistant', finishReason?: string) =>
      ({
        id,
        conversationId: 'c',
        role,
        createdAt: Date.UTC(2026, 0, 1),
        finishReason,
        parts: [
          { type: 'reasoning', id: 'long', text: long },
          { type: 'reasoning', id: 'blank', text: '  \n' },
        ],
      }) as ChatMessage
    expect(projectChatMessages([message('asked', 'user')])).toEqual([])
    const [item, ...rest] = projectChatMessages([message('done', 'assistant', 'stop')])
    expect(rest).toEqual([])
    expect(item).toMatchObject({ kind: 'reasoning', truncated: true, streaming: false })
    expect(item.kind === 'reasoning' && item.text).toBe(long.slice(0, FLEET_REASONING_TEXT_MAX))
  })
})

describe('transcript extras persistence', () => {
  it('keeps concurrent interaction writes through restart', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'fleet-instance-'))
    try {
      const file = path.join(dir, 'transcript.json')
      const extras = new InstanceTranscriptExtras(file, () => {})
      await Promise.all(
        Array.from({ length: 20 }, (_, index) =>
          extras.upsert({
            kind: 'system',
            id: 'system:' + index,
            at: new Date().toISOString(),
            code: 'created',
            text: null,
            durationMs: null,
          })
        )
      )
      const reopened = new InstanceTranscriptExtras(file, () => {})
      await reopened.load()
      expect(reopened.list()).toHaveLength(20)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('additional tool states', () => {
  it('projects pending, running, denied and awaiting permission, and the reasoning after them', () => {
    const parts = ['pending', 'running', 'denied', 'awaiting-permission'].map((status, index) => ({
      type: 'tool',
      id: String(index),
      toolCallId: String(index),
      toolName: 'computer_click',
      input: { x: index, y: index },
      state:
        status === 'denied'
          ? { status, reason: 'No' }
          : status === 'awaiting-permission'
            ? { status, title: 'Confirm' }
            : { status },
    }))
    const message = {
      id: 'assistant',
      conversationId: 'c',
      role: 'assistant',
      createdAt: Date.now(),
      parts: [...parts, { type: 'reasoning', id: 'r', text: 'thinking' }],
    } as ChatMessage
    expect(projectChatMessages([message]).map((item) => (item.kind === 'tool' ? item.state : item.kind))).toEqual([
      'running',
      'running',
      'error',
      'running',
      'reasoning',
    ])
    const aborted = {
      ...message,
      finishReason: 'aborted',
      parts: [
        {
          type: 'tool',
          id: 'stopped',
          toolCallId: 'stopped',
          toolName: 'computer_click',
          input: {},
          state: { status: 'error', error: 'Aborted' },
        },
      ],
    } as ChatMessage
    expect(projectChatMessages([aborted])[0]).toMatchObject({ kind: 'tool', state: 'interrupted' })
  })
  it('sends the todo_write checklist within protocol limits and no todos for other tools', () => {
    const tool = (toolCallId: string, toolName: string, input: unknown) => ({
      type: 'tool',
      id: toolCallId,
      toolCallId,
      toolName,
      input,
      state: { status: 'completed', output: 'To-do list (current):\n[x] Inspect files' },
    })
    const long = 'x'.repeat(FLEET_TODO_LIMITS.contentMax + 20)
    const message = {
      id: 'assistant',
      conversationId: 'c',
      role: 'assistant',
      createdAt: Date.now(),
      finishReason: 'stop',
      parts: [
        tool('todo', 'todo_write', {
          todos: [
            { content: 'Inspect files', status: 'completed' },
            { content: 'Fix rendering', status: 'in_progress' },
            { content: 'Unknown status', status: 'blocked' },
            { content: '', status: 'pending' },
            null,
            { content: long, status: 'pending' },
          ],
        }),
        tool('many', 'todo_write', {
          todos: Array.from({ length: FLEET_TODO_LIMITS.itemsMax + 5 }, (_, index) => ({
            content: `Step ${index}`,
            status: 'pending',
          })),
        }),
        tool('partial', 'todo_write', { todos: '[{"content":' }),
        tool('shell', 'bash', { command: 'npm test' }),
      ],
    } as ChatMessage
    const [todo, many, partial, shell] = projectChatMessages([message])
    expect(todo).toMatchObject({
      kind: 'tool',
      name: 'todo_write',
      state: 'done',
      todos: [
        { content: 'Inspect files', status: 'completed' },
        { content: 'Fix rendering', status: 'in_progress' },
        { content: long.slice(0, FLEET_TODO_LIMITS.contentMax), status: 'pending' },
      ],
    })
    expect(many.kind === 'tool' && many.todos).toHaveLength(FLEET_TODO_LIMITS.itemsMax)
    expect(partial).toMatchObject({ kind: 'tool', todos: [] })
    expect(shell).toMatchObject({ kind: 'tool', name: 'bash' })
    expect(shell).not.toHaveProperty('todos')
  })
})

describe('dispatcher conditions and release prompt', () => {
  it('requires readiness, account and no hold; turns of other conversations do not stop one', () => {
    expect(canDispatch(true, true, 'none')).toBe(true)
    expect(canDispatch(false, true, 'none')).toBe(false)
    expect(canDispatch(true, false, 'none')).toBe(false)
    expect(canDispatch(true, true, 'held')).toBe(false)
    expect(canDispatch(true, true, 'holding')).toBe(false)
    expect(canDispatch(true, true, 'none', false)).toBe(false)
    expect(canDispatch(true, true, 'none', true)).toBe(true)
  })
  it('renders exact continuation text', () => {
    expect(continuationText('takeover', 75_000, 'Fixed login')).toBe(
      'The owner used your screen for 1:15 and handed it back. Their note: "Fixed login". The screen may have changed: take a fresh screenshot before acting, then continue the task.'
    )
    expect(continuationText('paused', null, null)).toBe('The owner resumed you. Continue the task where you stopped.')
  })
})

describe('hold gate', () => {
  it('defers continuation and resume effects while paused, and retries release with one key', async () => {
    const manager = new InstanceHoldManager()
    await manager.hold('paused', true, async () => {})
    await manager.hold('takeover', false, async () => {})
    expect(manager.state).toMatchObject({ state: 'held', reason: 'takeover' })
    const input = vi.fn(async (_value: { idempotencyKey: string }) => ({
      inputId: 'input',
      itemId: 'item',
      queued: true,
    }))
    const system = vi.fn().mockRejectedValueOnce(new Error('disk full')).mockResolvedValue(undefined)
    const resolveAll = vi.fn(async () => {})
    const runtime = Object.create(BotRuntime.prototype) as BotRuntime
    Object.assign(runtime, {
      holdManager: manager,
      help: { pending: () => [], resolveAll },
      runs: noRunConversations(),
      interrupted: new Set(),
      releaseKeys: new Map(),
      input,
      system,
      changed: vi.fn(),
      tick: vi.fn(),
    })
    const request = { note: null, durationMs: null, continue: true }
    expect(await runtime.release(request)).toMatchObject({ state: 'held', reason: 'paused', interruptedTurn: true })
    expect(input).not.toHaveBeenCalled()
    expect(resolveAll).not.toHaveBeenCalled()
    await expect(runtime.release(request)).rejects.toThrow('disk full')
    expect(manager.state.state).toBe('held')
    expect(await runtime.release(request)).toMatchObject({ state: 'none' })
    expect(input).toHaveBeenCalledTimes(2)
    expect(input.mock.calls[0][0].idempotencyKey).toBe(input.mock.calls[1][0].idempotencyKey)
  })
  it('records a takeover note as a takeover transcript item and a pause note as resumed', () => {
    expect(releaseSystemCode('takeover')).toBe('takeover')
    expect(releaseSystemCode('paused')).toBe('resumed')
  })
  it('is inert outside bot mode and for other conversations, then refuses primary tools while held', async () => {
    const manager = new InstanceHoldManager()
    const unregister = registerInstanceHoldGate(manager, 'primary')
    try {
      expect(await gateInstanceAppTool('primary', async () => 'normal')).toBe('normal')
      vi.stubEnv('MAESTRLY_BOT_MODE', '1')
      expect(await gateInstanceAppTool('other', async () => 'other')).toBe('other')
      await manager.hold('takeover', false, async () => {})
      await expect(gateInstanceAppTool('primary', async () => 'no')).rejects.toThrow('owner has taken over')
      expect(await gateInstanceAppTool('other', async () => 'yes')).toBe('yes')
      manager.release()
      expect(await gateInstanceAppTool('primary', async () => 'yes')).toBe('yes')
    } finally {
      unregister()
    }
  })
  it('waits for in-flight calls, then cancels a turn and records interruption', async () => {
    vi.stubEnv('MAESTRLY_BOT_MODE', '1')
    const manager = new InstanceHoldManager()
    let finish!: () => void
    const call = manager.gate(
      'primary',
      'primary',
      () =>
        new Promise<void>((resolve) => {
          finish = resolve
        })
    )
    expect(manager.activeCalls).toBe(1)
    const cancel = vi.fn(async () => {})
    const holding = manager.hold('paused', true, cancel)
    const concurrent = manager.hold('paused', true, cancel)
    expect(manager.state.state).toBe('holding')
    await expect(manager.gate('primary', 'primary', async () => {})).rejects.toThrow('paused')
    finish()
    await call
    expect(await holding).toMatchObject({ state: 'held', interruptedTurn: true, reason: 'paused' })
    expect(await concurrent).toMatchObject({ state: 'held', interruptedTurn: true, reason: 'paused' })
    expect(cancel).toHaveBeenCalledOnce()
  })
  it('keeps a pause after a takeover releases', async () => {
    const manager = new InstanceHoldManager()
    await manager.hold('paused', true, async () => {})
    await manager.hold('takeover', false, async () => {})
    expect(manager.releaseKeepsPaused).toBe(true)
    expect(manager.release()).toMatchObject({ state: 'held', reason: 'paused', interruptedTurn: true })
    expect(manager.release()).toMatchObject({ state: 'none', reason: null })
    await manager.hold('takeover', false, async () => {})
    await manager.hold('paused', false, async () => {})
    expect(manager.state).toMatchObject({ state: 'held', reason: 'takeover' })
    expect(manager.release()).toMatchObject({ state: 'held', reason: 'paused' })
  })
  it('stops waiting after ten seconds', async () => {
    vi.useFakeTimers()
    vi.stubEnv('MAESTRLY_BOT_MODE', '1')
    const manager = new InstanceHoldManager()
    let finish!: () => void
    const call = manager.gate(
      'primary',
      'primary',
      () =>
        new Promise<void>((resolve) => {
          finish = resolve
        })
    )
    const cancel = vi.fn(async () => {})
    const holding = manager.hold('takeover', true, cancel)
    const rejected = expect(holding).rejects.toMatchObject({ status: 409, code: 'CONFLICT' })
    await vi.advanceTimersByTimeAsync(10_000)
    await rejected
    expect(manager.state).toMatchObject({ state: 'none', reason: null })
    expect(cancel).toHaveBeenCalledOnce()
    finish()
    await call
  })
  it('retains pause after a takeover and rejects a release while holding', async () => {
    vi.stubEnv('MAESTRLY_BOT_MODE', '1')
    const manager = new InstanceHoldManager()
    await manager.hold('takeover', false, async () => {})
    await manager.hold('paused', false, async () => {})
    expect(manager.release()).toMatchObject({ state: 'held', reason: 'paused' })
    expect(manager.release()).toMatchObject({ state: 'none', reason: null })
    let finish!: () => void
    const call = manager.gate(
      'primary',
      'primary',
      () =>
        new Promise<void>((resolve) => {
          finish = resolve
        })
    )
    const holding = manager.hold('takeover', false, async () => {})
    expect(manager.release()).toMatchObject({ state: 'holding', reason: 'takeover' })
    finish()
    await call
    await holding
  })
})

describe('bot browser bounds', () => {
  it('fills the bot work area while keeping normal saved browser bounds', () => {
    const workArea = { x: 0, y: 0, width: 1280, height: 800 }
    const saved = { x: 40, y: 50, width: 940, height: 720 }
    expect(initialFloatingBounds('browser', true, workArea, saved)).toEqual(workArea)
    expect(initialFloatingBounds('browser', false, workArea, saved)).toBe(saved)
    expect(initialFloatingBounds('terminal', true, workArea, saved)).toBe(saved)
  })
})

describe('routine memory prompts', () => {
  const base = {
    idempotencyKey: key(),
    source: 'routine' as const,
    text: 'Check the stores',
    routine: { id: 'r1', title: 'Daily check' },
  }
  it('preserves the legacy prompt byte for byte without a run id', () => {
    expect(promptForInput(base)).toBe('Scheduled routine "Daily check". Do this now:\n\nCheck the stores')
  })
  it('renders previous reports and persists them across queue reloads', async () => {
    const input = {
      ...base,
      routine: {
        ...base.routine,
        runId: 'run-3',
        previousRuns: [
          {
            at: '2026-09-24T10:00:00.000Z',
            status: 'completed' as const,
            summary: 'Checked three stores',
            pending: 'One unavailable',
            notes: 'Retry that store first',
          },
          {
            at: '2026-09-23T10:00:00.000Z',
            status: 'failed' as const,
            summary: 'Checked two stores',
            pending: null,
            notes: null,
          },
        ],
      },
    }
    const prompt = promptForInput(input)
    expect(prompt).toContain('Previous runs of this routine, newest first:')
    expect(prompt).toContain('Checked three stores')
    expect(prompt).toContain('Checked two stores')
    expect(prompt).toContain('Pending: One unavailable')
    expect(prompt).toContain('Notes for this run: Retry that store first')
    expect(prompt).toMatch(/When you finish, call routine_report .*next run\.$/)
    const dir = await mkdtemp(path.join(os.tmpdir(), 'fleet-routine-memory-'))
    try {
      const file = path.join(dir, 'queue.json')
      const queue = new InstanceInputQueue(file, attachmentsFor(file))
      await queue.enqueue(input)
      const reopened = new InstanceInputQueue(file, attachmentsFor(file))
      await reopened.load()
      expect(reopened.list()[0].input.routine).toEqual(input.routine)
      expect(promptForInput(reopened.list()[0].input)).toBe(prompt)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
  it('identifies the first recorded run', () => {
    expect(promptForInput({ ...base, routine: { ...base.routine, runId: 'run-1' } })).toContain(
      'This is the first recorded run of this routine.'
    )
  })
})

it('projects at most ten local recall sources on native user messages', () => {
  const sources = [
    { kind: 'shared' as const, id: 'shared', title: 'Shared' },
    ...Array.from({ length: 11 }, (_, i) => ({ kind: 'local' as const, id: `m${i}`, title: `Memory ${i}` })),
  ]
  const message: ChatMessage = {
    id: 'user',
    conversationId: 'conversation',
    role: 'user',
    createdAt: Date.now(),
    parts: [{ type: 'text', id: 'text', text: 'Hello' }],
    memoryContext: { revision: 'test', sources },
  }
  expect(projectChatMessages([message])).toMatchObject([
    { kind: 'user', memories: sources.slice(1, 11).map(({ id, title }) => ({ id, title })) },
  ])
})

describe('fleet question items', () => {
  it('keeps an answered question where the bot asked it, above what the turn wrote after', async () => {
    const { getChatQuestionBroker } = await import('../../src/main/chat/service')
    const dir = await mkdtemp(path.join(os.tmpdir(), 'fleet-question-'))
    const conversationId = 'question-conversation-' + key()
    const toolCallId = 'ask-' + key()
    const createdAt = Date.parse('2026-10-12T10:00:00.000Z')
    const message: ChatMessage = {
      id: 'assistant-' + key(),
      conversationId,
      role: 'assistant',
      createdAt,
      parts: [
        { type: 'text', id: 'before', text: 'Before the question' },
        {
          type: 'tool',
          toolCallId,
          toolName: 'ask_question',
          input: { questions: [{ header: 'Color', question: 'Which color?', options: [{ label: 'Blue' }] }] },
          state: { status: 'running' },
        } as MessagePart,
        { type: 'text', id: 'after', text: 'After the answer' },
      ],
    }
    const pending = getChatQuestionBroker().ask({
      conversationId,
      messageId: message.id,
      toolCallId,
      questions: [{ header: 'Color', question: 'Which color?', options: [{ label: 'Blue' }] }],
    })
    try {
      const extras = new InstanceTranscriptExtras(path.join(dir, 'extras.json'), () => {})
      await extras.load()
      const runtime = Object.create(BotRuntime.prototype) as BotRuntime
      Object.assign(runtime, {
        disposed: false,
        stored: { primaryConversationId: conversationId },
        questionAt: new Map(),
        questionItems: new Map(),
        permissionAt: new Map(),
        permissionTools: new Map(),
        extras,
        live: { messageWithToolCall: (id: string) => (id === toolCallId ? message : null) },
        help: { pending: () => [] },
        runs: noRunConversations(),
        changed: vi.fn(),
      })
      runtime.questionAsked({ conversationId, toolCallId })
      await extras.idle()
      const anchored = `${message.id}:1`
      expect(extras.list()).toMatchObject([{ kind: 'question', id: anchored, at: new Date(createdAt).toISOString() }])
      expect((runtime as unknown as { pending(): Array<{ itemId: string }> }).pending()).toMatchObject([
        { kind: 'question', id: toolCallId, itemId: anchored },
      ])
      await runtime.resolve(toolCallId, { kind: 'question', answers: [['Blue']] })
      await expect(pending).resolves.toEqual([['Blue']])
      const native = projectChatMessages([message]).filter((item) => item.kind !== 'question')
      expect(transcriptPage([...native, ...extras.list()]).items.map((item) => item.id)).toEqual([
        `${message.id}:0`,
        anchored,
        `${message.id}:2`,
      ])
      expect(extras.list()).toMatchObject([{ id: anchored, state: 'answered', answers: [['Blue']] }])
    } finally {
      getChatQuestionBroker().rejectConversation(conversationId)
      await rm(dir, { recursive: true, force: true })
    }
  })
})
