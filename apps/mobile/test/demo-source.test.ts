import { FLEET_FILE_LIMITS, type FleetGatewayEvent } from '@maestrly/bot-fleet-protocol'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createDemoSource, DEMO_SERVER } from '../src/demo/demo-source'
import { GatewayError } from '../src/gateway/client'
import { SCREEN_KEYS, textKeysyms } from '../src/screen/keysyms'
import type { ScreenLinkEvent } from '../src/screen/link'

const KEY = '550e8400-e29b-41d4-a716-446655440000'

function listen(source: ReturnType<typeof createDemoSource>) {
  const events: FleetGatewayEvent[] = []
  source.openEvents({ onEvent: (event) => events.push(event), onState: () => {} })
  return events
}

beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())

describe('demo server', () => {
  it('serves the prototype’s bots, environments and pending requests', async () => {
    const source = createDemoSource({ stepMs: 0, autoplay: false })
    expect(source.serverId).toBe(DEMO_SERVER.id)
    const { bots } = await source.call('botsList')
    expect(bots.map((bot) => bot.name)).toEqual(['Juno', 'Atlas', 'Pixel', 'Ledger', 'Scout'])
    const { environments } = await source.call('environmentsList')
    expect(environments.map((environment) => [environment.name, environment.kind])).toEqual([
      ['studio', 'bots'],
      ['research', 'bots'],
      ['Personal', 'workspaces'],
      ['Company', 'workspaces'],
    ])
    expect(bots.find((bot) => bot.id === 'scout')?.status).toBe('offline')
    expect(bots.find((bot) => bot.id === 'atlas')?.status).toBe('waiting')
    const { items } = await source.call('inbox')
    expect(items.find((item) => item.botId === 'atlas')?.interaction.kind).toBe('permission')
    const page = await source.call('botTranscript', { params: { id: 'ledger' }, query: { limit: 50 } })
    expect(page.items).toHaveLength(50)
    expect(page.before).not.toBeNull()
    const older = await source.call('botTranscript', {
      params: { id: 'ledger' },
      query: { limit: 50, before: page.before },
    })
    expect(older.before).toBeNull()
    expect((older.items.at(-1)?.at ?? '') < page.items[0].at).toBe(true)
  })

  it('answers a message with a streamed turn, once per idempotency key', async () => {
    const source = createDemoSource({ stepMs: 0, autoplay: false })
    const events = listen(source)
    await vi.runAllTimersAsync()
    events.length = 0
    const body = { text: 'Who spent the most?', idempotencyKey: KEY, attachments: [] }
    const receipt = await source.call('botMessageSend', { params: { id: 'ledger' }, body })
    await vi.runAllTimersAsync()
    const trace = events.flatMap((event) => {
      if (event.type === 'bot.updated') return [`bot:${event.bot.status}`]
      if (event.type !== 'transcript.upsert') return []
      const item = event.item
      if (item.kind === 'tool') return [`tool:${item.state}`]
      if (item.kind === 'assistant') return [`assistant:${item.streaming ? 'streaming' : 'done'}`]
      return [item.kind]
    })
    const order = [
      'user',
      'bot:working',
      'tool:running',
      'tool:done',
      'assistant:streaming',
      'assistant:done',
      'bot:idle',
    ]
    let at = -1
    for (const step of order) {
      const next = trace.indexOf(step, at + 1)
      expect(next, `${step} in ${trace.join(' ')}`).toBeGreaterThan(at)
      at = next
    }
    const idle = events.filter((event) => event.type === 'bot.updated').at(-1)
    expect(
      idle?.type === 'bot.updated' && idle.bot.activity?.kind === 'idle' && idle.bot.activity.lastTurnSummary
    ).toBeTruthy()
    const count = events.length
    expect(await source.call('botMessageSend', { params: { id: 'ledger' }, body })).toEqual(receipt)
    await vi.runAllTimersAsync()
    expect(events).toHaveLength(count)
  })

  it('runs the deploy once Atlas’s command is allowed', async () => {
    const source = createDemoSource({ stepMs: 0, autoplay: false })
    const events = listen(source)
    const { items } = await source.call('inbox')
    const request = items.find((item) => item.botId === 'atlas')!.interaction
    await source.call('botInteractionResolve', {
      params: { id: 'atlas', interactionId: request.id },
      body: { kind: 'permission', reply: 'once' },
    })
    await vi.runAllTimersAsync()
    const inbox = events.filter((event) => event.type === 'inbox.updated').at(-1)
    expect(inbox?.type === 'inbox.updated' && inbox.items.some((item) => item.botId === 'atlas')).toBe(false)
    const targets = events.flatMap((event) =>
      event.type === 'transcript.upsert' && event.item.kind === 'tool' ? [event.item.target] : []
    )
    expect(targets).toContain('npm run deploy:staging')
  })

  it('changes a bot’s model and lists the models its accounts offer', async () => {
    const source = createDemoSource({ stepMs: 0, autoplay: false })
    const events = listen(source)
    const { options } = await source.call('botSelections', { params: { id: 'ledger' } })
    expect([...new Set(options.map((option) => option.providerLabel))]).toEqual(['Claude', 'OpenAI', 'Gemini'])
    const opus = options.find((option) => option.modelId === 'claude-opus-5-5')!
    expect(opus).toMatchObject({ fastMode: true, efforts: ['low', 'medium', 'high', 'xhigh', 'max'] })
    const selection = { providerId: opus.providerId, modelId: opus.modelId, reasoning: 'low', fastMode: false }
    const bot = await source.call('botPatch', { params: { id: 'ledger' }, body: { selection } })
    expect(bot.selection).toEqual(selection)
    expect(events.some((event) => event.type === 'bot.updated' && event.bot.selection?.modelId === opus.modelId)).toBe(
      true
    )
  })

  it('adds a bot to an existing environment once per idempotency key, and sets it up', async () => {
    const source = createDemoSource({ stepMs: 0, autoplay: false })
    const events = listen(source)
    const body = {
      name: 'Juno',
      instructions: 'Triage issues',
      ceiling: 'ask' as const,
      talksTo: ['ledger'],
      environmentId: 'research',
      idempotencyKey: KEY,
    }
    const bot = await source.call('botsCreate', { body })
    expect(bot).toMatchObject({ id: 'juno-2', environmentId: 'research', status: 'starting', talksTo: ['ledger'] })
    expect(await source.call('botsCreate', { body })).toEqual(bot)
    const { environments } = await source.call('environmentsList')
    expect(environments.find((item) => item.id === 'research')?.botIds).toEqual(['ledger', 'scout', 'juno-2'])
    expect((await source.call('botsList')).bots.filter((item) => item.name === 'Juno')).toHaveLength(2)
    expect(events.some((event) => event.type === 'environment.updated')).toBe(true)
    await vi.runAllTimersAsync()
    expect((await source.call('botGet', { params: { id: 'juno-2' } })).status).toBe('idle')
    expect((await source.call('botTranscript', { params: { id: 'juno-2' }, query: { limit: 50 } })).items).toEqual([])

    const again = { ...body, idempotencyKey: '550e8400-e29b-41d4-a716-446655440001' }
    await expect(source.call('botsCreate', { body: { ...again, environmentId: 'personal' } })).rejects.toMatchObject({
      code: 'NOT_FOUND',
    })
  })

  it('keeps Atlas’s routine runs and conversations with bots apart, and answers there', async () => {
    const source = createDemoSource({ stepMs: 0, autoplay: false })
    const events = listen(source)
    const { bots } = await source.call('botsList')
    expect(bots.find((bot) => bot.id === 'atlas')?.capabilities).toEqual(
      expect.arrayContaining(['routine-conversations', 'peer-conversations'])
    )
    const { runs } = await source.call('botRuns', { params: { id: 'atlas' } })
    expect(runs.map((run) => run.routineTitle)).toContain('Release readiness check')
    expect(runs.filter((run) => run.quiet)).toHaveLength(4)
    expect((await source.call('botRuns', { params: { id: 'ledger' } })).runs).toEqual([])
    const page = await source.call('botRunTranscript', { params: { id: 'atlas', runId: runs[0].id } })
    expect(page.items.length).toBeGreaterThan(0)
    // The message that opened the thread with Pixel is in Atlas's own conversation.
    const own = await source.call('botTranscript', { params: { id: 'atlas' }, query: { limit: 50 } })
    expect(own.items.some((item) => item.kind === 'peer_out' && item.thread?.id === 'thread-pixel')).toBe(true)

    const { threads } = await source.call('botPeerThreads', { params: { id: 'atlas' } })
    expect(threads.find((thread) => thread.id === 'thread-pixel')).toMatchObject({ status: 'paused', hops: 8 })
    const resumed = await source.call('botPeerThreadPatch', {
      params: { id: 'atlas', threadId: 'thread-pixel' },
      body: { resume: true },
    })
    expect(resumed).toMatchObject({ status: 'open', hops: 0, working: true })
    await source.call('botPeerThreadMessageSend', {
      params: { id: 'atlas', threadId: 'thread-pixel' },
      body: { text: 'Ship Stacked.', idempotencyKey: KEY, attachments: [] },
    })
    await vi.runAllTimersAsync()
    const items = events.flatMap((event) => (event.type === 'peer_thread.transcript.upsert' ? [event.item] : []))
    expect(items.some((item) => item.kind === 'user' && item.text === 'Ship Stacked.')).toBe(true)
    expect(items.some((item) => item.kind === 'assistant')).toBe(true)
    const last = events.filter((event) => event.type === 'peer_thread.updated').at(-1)
    expect(last?.type === 'peer_thread.updated' && last.thread.working).toBe(false)
  })

  it('lets this phone take Juno’s screen to sign in, and give it back to answer its request', async () => {
    const source = createDemoSource({ stepMs: 0 })
    const open = source.openScreen
    if (!open) throw new Error('The demo opens no screens')
    listen(source)
    await vi.runAllTimersAsync()
    const { items } = await source.call('inbox')
    const help = items.find((item) => item.botId === 'juno')?.interaction
    expect(help?.kind).toBe('help')

    // Control takes the bot's takeover first.
    const refused: ScreenLinkEvent[] = []
    open({ botId: 'juno', mode: 'control', surface: 'apps' }, (event) => refused.push(event))
    await vi.runAllTimersAsync()
    expect(refused).toMatchObject([{ type: 'end', end: { error: { code: 'FORBIDDEN' } } }])

    // Watching shows where Juno stopped: on the password field it could not fill.
    const watched: ScreenLinkEvent[] = []
    open({ botId: 'juno', mode: 'view', surface: 'apps' }, (event) => watched.push(event))
    await vi.runAllTimersAsync()
    expect(watched.map((event) => event.type)).toEqual(['open', 'picture', 'pointer'])
    expect(watched[2]).toEqual({ type: 'pointer', x: 640, y: 441 })

    const takeover = await source.call('botTakeover', { params: { id: 'juno' } })
    expect(takeover).toMatchObject({ state: 'human', deviceId: DEMO_SERVER.id })
    expect((await source.call('botGet', { params: { id: 'juno' } })).status).toBe('human')
    const seen: ScreenLinkEvent[] = []
    const link = open({ botId: 'juno', mode: 'control', surface: 'apps' }, (event) => seen.push(event))
    await vi.runAllTimersAsync()
    link.pointer(640, 441, 0)
    link.pointer(640, 441, 1)
    link.pointer(640, 441, 0)
    for (const keysym of [...textKeysyms('hunter2'), SCREEN_KEYS.Return]) {
      link.key(keysym, true)
      link.key(keysym, false)
    }
    await vi.runAllTimersAsync()
    const pictures = seen.flatMap((event) => (event.type === 'picture' ? [decodeURIComponent(event.uri)] : []))
    expect(pictures.some((picture) => picture.includes('•••••••'))).toBe(true)
    expect(pictures.at(-1)).toContain('Signed in as e2e-admin@example.dev')

    const events = listen(source)
    await source.call('botTakeoverRelease', { params: { id: 'juno' }, body: { note: 'Signed in', continue: true } })
    await vi.runAllTimersAsync()
    // Giving the screen back ends its control session, answers the request with the note, and Juno carries on.
    expect(seen.at(-1)).toEqual({ type: 'end', end: { code: 4001, reason: 'released' } })
    const upserts = events.flatMap((event) => (event.type === 'transcript.upsert' ? [event.item] : []))
    expect(upserts).toContainEqual(expect.objectContaining({ kind: 'system', code: 'takeover', text: 'Signed in' }))
    expect(upserts).toContainEqual(expect.objectContaining({ kind: 'help', state: 'resolved', note: 'Signed in' }))
    expect((await source.call('inbox')).items.some((item) => item.botId === 'juno')).toBe(false)
    const juno = await source.call('botGet', { params: { id: 'juno' } })
    expect(juno.takeover.state).toBe('none')
    expect(juno.activity).toMatchObject({ kind: 'idle', lastTurnSummary: 'Nightly regression: 88 of 88 passed' })
    await expect(
      source.call('botTakeoverRelease', { params: { id: 'juno' }, body: { note: null, continue: true } })
    ).rejects.toMatchObject({ code: 'CONFLICT' })
  })

  it('refuses what the demo does not offer', async () => {
    const source = createDemoSource({ stepMs: 0, autoplay: false })
    await expect(source.call('botSkillsList', { params: { id: 'juno' } })).rejects.toBeInstanceOf(GatewayError)
    await expect(source.call('botSkillsList', { params: { id: 'juno' } })).rejects.toMatchObject({ code: 'NOT_FOUND' })
  })

  it('lists made-up devices, and removes one that is not this phone', async () => {
    const source = createDemoSource({ stepMs: 0, autoplay: false })
    const { devices } = await source.call('devicesList')
    expect(devices.map((device) => [device.name, device.kind, device.current])).toEqual([
      ['MacBook Pro', 'computer', false],
      ['Phone', 'phone', true],
      ['Pixel 9', 'phone', false],
    ])
    await source.call('deviceRevoke', { params: { deviceId: devices[2].id } })
    expect((await source.call('devicesList')).devices).toHaveLength(2)
    await expect(source.call('deviceRevoke', { params: { deviceId: devices[1].id } })).rejects.toMatchObject({
      code: 'INVALID_REQUEST',
    })
  })

  it('fills Pixel’s files space, and lists, deletes and sizes its files', async () => {
    const MiB = 1024 ** 2
    const GiB = 1024 * MiB
    const source = createDemoSource({ stepMs: 0, autoplay: false })
    const events = listen(source)
    await vi.runAllTimersAsync()
    const meta = await source.call('meta')
    expect(meta.features).toContain('files-manage')
    const pixel = (await source.call('botsList')).bots.find((bot) => bot.id === 'pixel')
    expect(pixel?.capabilities).toEqual(expect.arrayContaining(['files', 'files-manage']))
    expect(pixel?.sharedFiles).toMatchObject({ quotaBytes: GiB, usedBytes: GiB - 7 * MiB, count: 15 })

    const listed = await source.call('botFilesList', { params: { id: 'pixel' } })
    expect(listed.files).toHaveLength(15)
    // The walkthrough is the video Pixel's conversation shows.
    const transcript = await source.call('botTranscript', { params: { id: 'pixel' }, query: { limit: 200 } })
    const shown = transcript.items.flatMap((item) => ('files' in item && item.files ? item.files : []))
    expect(shown).toContainEqual(expect.objectContaining({ id: 'pixel-2c-file', name: 'pricing-walkthrough.mp4' }))
    expect(listed.files.find((file) => file.id === 'pixel-2c-file')?.name).toBe('pricing-walkthrough.mp4')
    expect(listed.files.every((file) => file.byteSize <= FLEET_FILE_LIMITS.downloadMaxBytes)).toBe(true)
    expect(listed.diskFreeBytes).toBe(38 * GiB)

    events.length = 0
    const deleted = await source.call('botFilesDelete', { params: { id: 'pixel' }, body: { ids: ['pixel-2c-file'] } })
    expect(deleted).toMatchObject({ deleted: ['pixel-2c-file'], freedBytes: 4 * MiB })
    const updated = events.find((event) => event.type === 'bot.updated')
    expect(updated?.type === 'bot.updated' && updated.bot.sharedFiles?.usedBytes).toBe(GiB - 11 * MiB)
    const after = await source.call('botFilesList', { params: { id: 'pixel' } })
    expect(after.removed.map((entry) => entry.id)).toContain('pixel-2c-file')
    expect(after.files).toHaveLength(14)

    events.length = 0
    const sized = await source.call('botFileSettings', {
      params: { id: 'pixel' },
      body: { quotaGb: 2, deleteWithConversations: false },
    })
    expect(sized).toMatchObject({ quotaBytes: 2 * GiB, deleteWithConversations: false })
    expect(events.some((event) => event.type === 'bot.updated' && event.bot.sharedFiles?.quotaBytes === 2 * GiB)).toBe(
      true
    )

    const juno = await source.call('botFilesList', { params: { id: 'juno' } })
    expect(juno.files).toEqual([])
    expect(juno.usage).toMatchObject({ usedBytes: 0, count: 0 })
  })

  it('edits, reorders and deletes queued bot messages before their turns start', async () => {
    const source = createDemoSource({ stepMs: 0, autoplay: false })
    const events = listen(source)
    const meta = await source.call('meta')
    expect([...meta.features, ...(meta.moreFeatures ?? [])]).toContain('queue-manage')
    const atlas = (await source.call('botsList')).bots.find((bot) => bot.id === 'atlas')
    expect(atlas?.capabilities).toContain('queue-manage')

    // Atlas begins waiting for a permission approval, so new owner messages queue behind it.
    const key = (n: number) => `00000000-0000-4000-8000-00000000001${n}`
    const r1 = await source.call('botMessageSend', {
      params: { id: 'atlas' },
      body: { text: 'First queued', idempotencyKey: key(1), attachments: [] },
    })
    const r2 = await source.call('botMessageSend', {
      params: { id: 'atlas' },
      body: { text: 'Second queued', idempotencyKey: key(2), attachments: [] },
    })
    const r3 = await source.call('botMessageSend', {
      params: { id: 'atlas' },
      body: { text: 'Third queued', idempotencyKey: key(3), attachments: [] },
    })
    expect([r1.queued, r2.queued, r3.queued]).toEqual([true, true, true])

    events.length = 0
    await source.call('botMessagePatch', { params: { id: 'atlas', inputId: r2.itemId }, body: { text: 'Second edited' } })
    await source.call('botMessagePatch', { params: { id: 'atlas', inputId: r2.itemId }, body: { move: 'up' } })
    await source.call('botMessageDelete', { params: { id: 'atlas', inputId: r3.itemId } })

    expect(events.filter((event) => event.type === 'transcript.reset')).toHaveLength(3)
    const { items } = await source.call('botTranscript', { params: { id: 'atlas' }, query: { limit: 50 } })
    const queuedTexts = items
      .filter((item): item is Extract<(typeof items)[number], { kind: 'user' }> => item.kind === 'user' && !!item.queued)
      .map((item) => item.text)
    expect(queuedTexts).toEqual(['Second edited', 'First queued'])
  })
})
