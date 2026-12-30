import { execFileSync } from 'node:child_process'
import { createServer, type ServerResponse } from 'node:http'
import { access, mkdir, mkdtemp } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, test as base, type ElectronApplication, type Page } from '@playwright/test'
import { instanceEnv, launchHost, type LaunchedHost, portOf } from './helpers/remote-host'
import { removeTempDirEventually } from './helpers/temp-cleanup'

const desktop = fileURLToPath(new URL('../..', import.meta.url))
const modelId = 'assistant-fixture'
const editor = (page: Page) => page.locator('.chat-input[contenteditable="true"]:visible')
const api = (page: Page, name: string, ...args: unknown[]) =>
  page.evaluate(({ name, args }) => (window as any).api[name](...args), { name, args })

function chunk(response: ServerResponse, text: string | Record<string, unknown>, finish: string | null = null) {
  response.write(
    `data: ${JSON.stringify({
      id: 'assistant-fixture',
      object: 'chat.completion.chunk',
      created: 0,
      model: modelId,
      choices: [{ index: 0, delta: typeof text === 'string' ? { content: text } : text, finish_reason: finish }],
    })}\n\n`
  )
}

interface Session {
  root: string
  baseURL: string
  host?: LaunchedHost
  pause: { until?: Promise<void> }
  app: ElectronApplication
  page: Page
  requests: Array<{ messages: Array<{ role: string; content: unknown }> }>
}

const test = base.extend<{ session: Session; withHost: boolean }>({
  withHost: false,
  session: async ({ playwright, withHost }, use) => {
    await access(path.join(desktop, 'out/main/index.js'))
    const root = await mkdtemp(path.join(os.tmpdir(), 'maestrly-assistant-e2e-'))
    const pause: Session['pause'] = {}
    const requests: Session['requests'] = []
    let app: ElectronApplication | undefined
    let host: LaunchedHost | undefined
    const model = createServer(async (request, response) => {
      if (request.url === '/v1/models') {
        response.setHeader('content-type', 'application/json')
        response.end(JSON.stringify({ data: [{ id: modelId, object: 'model' }] }))
        return
      }
      if (request.url !== '/v1/chat/completions') return void response.writeHead(404).end()
      let body = ''
      for await (const part of request) body += part
      requests.push(JSON.parse(body))
      response.setHeader('content-type', 'text/event-stream')
      const message = requests.at(-1)?.messages.at(-1)
      const spokenYes = message?.role === 'user' && JSON.stringify(message.content).includes('🎙 yes')
      if (spokenYes) {
        // The response arrives long after the tap-mode background poll window closed.
        const assistant = app!.windows().find((win) => win.url().endsWith('/assistant.html'))!
        await assistant.evaluate(() => {
          const now = Date.now
          Date.now = () => now() + 90000
        })
      }
      if (
        spokenYes ||
        (message?.role === 'user' && JSON.stringify(message.content).includes('Ask the synthetic voice question'))
      ) {
        const questions = [
          { header: 'Branch', question: 'Which branch?', options: [{ label: 'Main' }, { label: 'Dev' }] },
        ]
        chunk(response, {
          role: 'assistant',
          tool_calls: [
            {
              index: 0,
              id: 'choose-branch',
              type: 'function',
              function: { name: 'ask_question', arguments: JSON.stringify({ questions }) },
            },
          ],
        })
        chunk(response, {}, 'tool_calls')
        response.end('data: [DONE]\n\n')
        return
      }
      chunk(response, `Assistant reply ${requests.length}.`)
      await pause.until
      chunk(response, '', 'stop')
      response.end('data: [DONE]\n\n')
    })
    try {
      await new Promise<void>((resolve) => model.listen(0, '127.0.0.1', resolve))
      const baseURL = `http://127.0.0.1:${portOf(model)}/v1`
      if (withHost) {
        const dir = path.join(root, 'srv')
        await mkdir(dir)
        host = await launchHost(path.join(root, 'host'), dir)
      }
      app = await playwright._electron.launch({
        // A fake microphone: the voice never opens the machine's own, and behaves the same on every platform.
        args: [
          path.join(desktop, 'out/main/index.js'),
          '--use-fake-device-for-media-stream',
          '--use-fake-ui-for-media-stream',
        ],
        env: {
          ...instanceEnv(path.join(root, 'profile'), 'assistant-e2e'),
          ...(host && { MAESTRLY_DEV_DIRECT_HOST: `http://${host.token}@127.0.0.1:${host.port}` }),
        },
      })
      const page = await app.firstWindow()
      await page.waitForFunction(() => Boolean((window as any).api))
      await page.getByRole('button', { name: 'Skip', exact: true }).click()
      const provider = await api(page, 'chatAddProvider', {
        name: 'Assistant fixture',
        kind: 'openai',
        key: 'fixture-key',
        baseURL,
      })
      expect(provider.ok).toBe(true)
      await api(page, 'chatSetDefault', { providerId: provider.id, modelId })
      await use({ app, page, requests, root, pause, baseURL, host })
    } finally {
      await app?.close().catch(() => undefined)
      await host?.app.close().catch(() => undefined)
      model.closeAllConnections()
      await new Promise<void>((resolve) => model.close(() => resolve()))
      await removeTempDirEventually(root)
    }
  },
})

async function stubRealtime(app: ElectronApplication, page: Page) {
  await app.evaluate(({ net }) => {
    const original = net.fetch.bind(net)
    net.fetch = async (input, init) => {
      const url = new URL(typeof input === 'object' && 'url' in input ? input.url : String(input))
      if (url.hostname === '127.0.0.1') return original(input, init)
      if (url.hostname !== 'api.openai.com') throw new Error('External requests disabled for the voice fixture')
      if (url.pathname === '/v1/models') return Response.json({ data: [] })
      if (url.pathname === '/v1/realtime/calls') return new Response('v=0 answer')
      throw new Error('Unexpected voice request')
    }
  })
  expect(await api(page, 'chatSetDictationKey', 'openai', 'fixture-key')).toMatchObject({ ok: true })
}

async function assistantVisible(app: ElectronApplication): Promise<boolean> {
  return app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows().some((win) => win.webContents.getURL().endsWith('/assistant.html') && win.isVisible())
  )
}

test('the assistant registers its shortcut, follows its settings and keeps the app in the background', async ({
  session,
}) => {
  const { app, page } = session
  const registered = (accelerator: string) =>
    app.evaluate(({ globalShortcut }, value) => globalShortcut.isRegistered(value), accelerator)
  const defaultAccelerator = process.platform === 'darwin' ? 'Super+Shift+Space' : 'Control+Shift+Space'
  await expect.poll(() => registered(defaultAccelerator)).toBe(true)

  const changed = await api(page, 'setAssistantSettings', { shortcut: { key: 'k', mods: ['control', 'alt'] } })
  expect(changed.shortcutError).toBeNull()
  expect(await registered('Control+Alt+K')).toBe(true)
  expect(await registered(defaultAccelerator)).toBe(false)
  await api(page, 'setAssistantSettings', { enabled: false })
  expect(await registered('Control+Alt+K')).toBe(false)
  await api(page, 'setAssistantSettings', { enabled: true })

  const mainVisible = () =>
    app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows().some((win) => win.webContents.getURL().endsWith('/index.html') && win.isVisible())
    )
  await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()
      .find((win) => win.webContents.getURL().endsWith('/index.html'))
      ?.close()
  )
  await expect.poll(mainVisible).toBe(false)
  expect(app.windows().includes(page)).toBe(true)

  await api(page, 'assistantOpenSettings', 'assistant')
  await expect.poll(mainVisible).toBe(true)
  await expect(page.getByText('Global shortcut', { exact: true })).toBeVisible()
  await expect(page.getByRole('switch', { name: /Keep running in the background/ })).toHaveAttribute(
    'aria-checked',
    'true'
  )

  // Voice: the OpenAI engine without a key points to the dictation key, embedded below.
  await expect(page.getByRole('heading', { name: 'Voice', exact: true })).toBeVisible()
  await page.getByRole('combobox', { name: 'Speech engine' }).click()
  await page.getByRole('option', { name: 'OpenAI (natural, paid per use)' }).click()
  await expect.poll(async () => (await api(page, 'assistantSettings')).settings.voice.engine).toBe('openai')
  await expect(page.getByRole('button', { name: 'Test voice' })).toBeDisabled()
  await page.getByRole('button', { name: 'Set the key', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'Transcription', exact: true })).toBeInViewport()

  // Realtime: billed for speech, not silence, with its own model.
  await page.getByRole('combobox', { name: 'Mode' }).click()
  await page.getByRole('option', { name: 'Realtime (OpenAI API)' }).click()
  await expect(page.getByText(/silence is not billed/)).toBeVisible()
  await expect(page.getByRole('combobox', { name: 'Realtime model' })).toContainText('gpt-realtime-2.1-mini')
  await expect.poll(async () => (await api(page, 'assistantSettings')).settings.voice.mode).toBe('realtime')
})

test('hanging up while connecting releases the microphone before negotiation finishes', async ({ session }) => {
  const { app, page } = session
  await stubRealtime(app, page)
  const target = await api(page, 'createStandaloneConversation', { name: 'Pending call' })
  const opened = app.waitForEvent('window')
  await api(page, 'assistantShow')
  const assistant = await opened
  await expect(editor(assistant)).toBeVisible()
  // Hold the offer while the real peer owns a Chromium fake-device track.
  await assistant.evaluate(() => {
    const w = window as any
    w.RTCPeerConnection.prototype.createOffer = function (this: RTCPeerConnection) {
      w.callTrack = this.getSenders()[0].track
      return new Promise<RTCSessionDescriptionInit>((resolve) => {
        w.finishOffer = () => resolve({ type: 'offer', sdp: 'v=0 fixture' })
      })
    }
  })
  expect(await api(page, 'assistantCallConversation', target.id)).toBe(true)
  await assistant.waitForFunction(() => (window as any).callTrack?.readyState === 'live')
  await assistant.getByRole('button', { name: 'End the call (Esc)', exact: true }).click()
  expect(await assistant.evaluate(() => (window as any).callTrack.readyState)).toBe('ended')
  await assistant.evaluate(() => (window as any).finishOffer())
  await expect(assistant.getByText('You ended the call.', { exact: true })).toBeVisible()
})

async function openFixtureCall(app: ElectronApplication, page: Page, initial: string) {
  const opened = app.waitForEvent('window')
  await api(page, 'assistantShow')
  const assistant = await opened
  await expect(editor(assistant)).toBeVisible()
  // Keep the real fake-device microphone and renderer. Only the provider-side channel is synthetic.
  await assistant.evaluate(() => {
    const w = window as any
    const channel = Object.assign(new EventTarget(), {
      readyState: 'open',
      send(data: string) {
        const event = JSON.parse(data)
        w.sent.push(event)
        queueMicrotask(() => {
          const emit = (value: unknown) =>
            channel.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(value) }))
          if (event.type === 'conversation.item.delete')
            emit({ type: 'conversation.item.deleted', item_id: event.item_id })
          if (event.type === 'input_audio_buffer.clear') emit({ type: 'input_audio_buffer.cleared' })
          if (event.type === 'session.update') emit({ type: 'session.updated', session: event.session })
        })
      },
      close() {},
    })
    w.sent = []
    w.RTCPeerConnection = class extends EventTarget {
      addTrack() {}
      createDataChannel() {
        return channel
      }
      async createOffer() {
        return { type: 'offer', sdp: 'v=0 fixture' }
      }
      async setLocalDescription() {}
      async setRemoteDescription() {
        w.connected = true
      }
      close() {}
    }
    w.say = (id: string, name: string, text: string) => {
      const emit = (event: unknown) =>
        channel.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(event) }))
      emit({ type: 'input_audio_buffer.speech_started', item_id: id })
      emit({ type: 'input_audio_buffer.speech_stopped', item_id: id })
      emit({ type: 'input_audio_buffer.committed', item_id: id })
      emit({ type: 'conversation.item.input_audio_transcription.completed', item_id: id, transcript: text })
      emit({ type: 'response.created', response: { id: 'r' + id } })
      emit({
        type: 'response.function_call_arguments.done',
        response_id: 'r' + id,
        name,
        call_id: 'c' + id,
        arguments: JSON.stringify(
          name === 'ask_assistant' ? { request: text } : name === 'transfer_call' ? { query: text } : {}
        ),
      })
      emit({ type: 'response.done', response: { id: 'r' + id, status: 'completed' } })
    }
  })
  expect(await api(page, 'assistantCallConversation', initial)).toBe(true)
  await assistant.waitForFunction(() => (window as any).connected)
  const destination = assistant.locator('[data-voice-destination]')
  await expect(destination).toHaveAttribute('data-voice-destination', initial)
  const say = (id: string, name: string, text: string) =>
    assistant.evaluate(({ id, name, text }) => (window as any).say(id, name, text), { id, name, text })
  const output = (id: string) =>
    assistant.evaluate((id) => {
      const item = (window as any).sent.find((event: any) => event.item?.call_id === 'c' + id)?.item
      return item ? JSON.parse(item.output) : null
    }, id)
  return { assistant, destination, say, output }
}

test('a live call routes file follow-ups to the selected chat and returns to the assistant', async ({ session }) => {
  const { app, page, requests } = session
  await stubRealtime(app, page)
  const repo = path.join(session.root, 'open-wyd-go')
  execFileSync('git', ['init', '-q', '-b', 'main', repo])
  execFileSync(
    'git',
    ['-c', 'user.name=E2E', '-c', 'user.email=e2e@example.test', 'commit', '--allow-empty', '-qm', 'init'],
    { cwd: repo }
  )
  const workspace = await api(page, 'addWorkspace', repo)
  const target = await api(page, 'createConversation', {
    workspaceId: workspace.id,
    name: 'main',
    branch: 'voice-test',
    isNewBranch: true,
    mode: 'worktree',
  })
  await api(page, 'createStandaloneConversation', { name: 'main' })
  await api(page, 'chatSetMode', target.id, 'agent')
  const { assistant, destination, say, output } = await openFixtureCall(app, page, target.id)
  await say('a', 'ask_assistant', 'Create a PDF')
  await expect.poll(() => output('a')).toMatchObject({ status: 'started' })
  await expect.poll(() => requests.length).toBe(1)
  await expect.poll(async () => (await api(page, 'chatRuntime', target.id)).streaming).toBe(false)
  const running = Promise.withResolvers<void>()
  session.pause.until = running.promise
  await say('b', 'ask_assistant', 'Open it')
  await expect.poll(() => output('b')).toMatchObject({ status: 'started' })
  await expect.poll(() => requests.length).toBe(2)
  const context = JSON.stringify(requests[1].messages)
  expect(context).toContain('Create a PDF')
  expect(context).toContain('Assistant reply 1.')
  expect(context).toContain('Open it')
  expect(context).not.toContain('Maestrly copilot')
  await say('c', 'return_to_assistant', 'Go back')
  await expect
    .poll(() =>
      assistant.evaluate(() =>
        (window as any).sent.some(
          (event: any) =>
            event.type === 'session.update' &&
            event.session.tools.some((tool: any) => tool.name === 'maestrly_overview')
        )
      )
    )
    .toBe(true)
  await expect(destination).toHaveAttribute('data-voice-destination', 'assistant')
  await say('d', 'conversation_status', 'What did I ask?')
  await expect.poll(() => output('d')).toMatchObject({ lastAnswer: null, recentVoiceRequests: [] })
  await say('e', 'ask_assistant', 'Chama pra mim o main loop em Widget')
  await expect
    .poll(() => output('e'))
    .toMatchObject({ options: expect.arrayContaining([expect.stringContaining('open-wyd-go')]) })
  await expect(destination).toHaveAttribute('data-voice-destination', 'assistant')
  await say('f', 'transfer_call', 'main do Open WYD')
  await expect(destination).toHaveAttribute('data-voice-destination', target.id)
  await say('g', 'conversation_status', 'Status')
  await expect.poll(() => output('g')).toMatchObject({ running: true, name: 'main', workspace: 'open-wyd-go' })
  running.resolve()
  await expect.poll(async () => (await api(page, 'chatRuntime', target.id)).streaming).toBe(false)
  await say('h', 'conversation_status', 'Status')
  await expect.poll(() => output('h')).toMatchObject({ lastAnswer: 'Assistant reply 2.' })
  expect(requests).toHaveLength(2)

  // Neither a branch name nor a speculative lookup with no destination may swallow a coding request.
  for (const [id, text] of [
    ['branch', 'Transfere para a branch main'],
    ['lookup', 'Chama pra mim o validador fiscal'],
  ]) {
    const before = requests.length
    await say(id, 'ask_assistant', text)
    await expect.poll(() => output(id)).toMatchObject({ status: 'started' })
    await expect.poll(() => requests.length).toBe(before + 1)
    await expect.poll(async () => (await api(page, 'chatRuntime', target.id)).streaming).toBe(false)
    expect(JSON.stringify(requests[before].messages.at(-1))).toContain(text)
    expect(requests).toHaveLength(before + 1)
    await expect(destination).toHaveAttribute('data-voice-destination', target.id)
  }
  expect(await api(assistant, 'assistantVoiceDrafts')).toEqual([])
})

test('the assistant window opens its own pinned conversation, streams a reply and hides', async ({ session }) => {
  const { app, page, requests } = session
  const opened = app.waitForEvent('window')
  await api(page, 'assistantShow')
  const assistant = await opened
  await expect(assistant.getByRole('button', { name: 'New session', exact: true })).toBeVisible()
  await expect(editor(assistant)).toBeVisible()
  // The voice takes the microphone's place in the assistant's composer.
  await expect(assistant.getByRole('button', { name: 'Talk to the assistant', exact: true })).toBeVisible()
  await expect(assistant.locator('[data-voice-state]')).toHaveAttribute('data-voice-state', 'idle')
  // Realtime voice runs over WebRTC under the app's content security policy.
  const webrtc = await assistant.evaluate(async () => {
    const violations: string[] = []
    document.addEventListener('securitypolicyviolation', (event) => violations.push(event.violatedDirective))
    const peer = new RTCPeerConnection()
    peer.createDataChannel('oai-events')
    peer.addTransceiver('audio', { direction: 'sendrecv' })
    const offer = await peer.createOffer()
    await peer.setLocalDescription(offer)
    const audio = document.createElement('audio')
    audio.srcObject = new MediaStream()
    peer.close()
    await new Promise((resolve) => setTimeout(resolve, 50))
    return { sdp: offer.sdp?.startsWith('v=') && offer.sdp.includes('webrtc-datachannel'), violations }
  })
  expect(webrtc).toEqual({ sdp: true, violations: [] })

  const chats = (await api(page, 'listStandaloneConversations', false)) as Array<{
    id: string
    name: string
    pinnedAt: number | null
  }>
  const conversation = chats.find((chat) => chat.name === 'Assistant')
  expect(conversation?.pinnedAt).toBeTruthy()

  await editor(assistant).fill('How are things?')
  await editor(assistant).press('Enter')
  await expect(assistant.getByText('Assistant reply 1.', { exact: true })).toBeVisible()
  expect(JSON.stringify(requests[0].messages[0])).toContain('Maestrly copilot')

  // Realtime voice: what the person said reaches the assistant as their own message, a human turn with the
  // assistant's tools, and the reply comes back to be spoken.
  // Use an isolated call with a synthetic key and SDP response. A tool without a live route cannot act.
  expect(
    JSON.parse(
      await api(assistant, 'assistantRealtimeTool', {
        name: 'ask_assistant',
        arguments: '{}',
        heard: ['unscoped'],
      })
    )
  ).toHaveProperty('error')
  await stubRealtime(app, page)
  await api(page, 'createPersonalMemory', {
    title: 'Report layout',
    content: 'Use synthetic A4 paper for reports.',
    type: 'preference',
    pinned: true,
  })
  const { route } = await api(assistant, 'assistantRealtimeStart', 'v=0 offer')
  expect(route.target).toBeNull()
  const { routeId } = route
  await assistant.evaluate(() => {
    const w = window as any
    w.voiceNotices = []
    w.api.onAssistantVoiceNotice((notice: unknown) => w.voiceNotices.push(notice))
  })
  await api(assistant, 'assistantVoiceTranscript', { routeId, id: 'speech', text: 'como estão as coisas?' })
  const spoken = await api(assistant, 'assistantRealtimeTool', {
    routeId,
    requestId: 'request',
    transcriptIds: ['speech'],
    name: 'ask_assistant',
    arguments: JSON.stringify({ request: 'status check' }),
    heard: ['como estão as coisas?'],
  })
  expect(JSON.parse(spoken)).toMatchObject({ status: 'started', messageId: expect.any(String) })
  await expect
    .poll(() => assistant.evaluate(() => (window as any).voiceNotices))
    .toContainEqual({
      routeId,
      kind: 'result',
      text: expect.stringMatching(/^Assistant reply \d+\.$/),
    })
  await api(assistant, 'assistantRealtimeStop', routeId)
  const voiced = requests.find((request) => JSON.stringify(request.messages.at(-1)).includes('🎙 como estão as coisas?'))
  expect(voiced).toBeTruthy()
  expect(JSON.stringify(voiced!.messages)).toContain('Use synthetic A4 paper for reports.')
  expect(JSON.stringify(voiced!.messages)).toContain('Assistant reply 1.')
  const offered = ((voiced as { tools?: Array<{ function?: { name?: string } }> }).tools ?? []).map(
    (tool) => tool.function?.name
  )
  expect(offered).toContain('maestrly_overview')
  await expect(assistant.getByText(/como estão as coisas\?/)).toBeVisible()
  await expect(
    assistant.evaluate(() =>
      (window as any).api.assistantRealtimeTool({ name: 'bot_send', arguments: '{}', heard: [] })
    )
  ).rejects.toThrow()

  await editor(assistant).press('Escape')
  await expect.poll(() => assistantVisible(app)).toBe(false)

  await api(page, 'assistantShow')
  await expect.poll(() => assistantVisible(app)).toBe(true)
  await assistant.getByRole('button', { name: 'New session', exact: true }).click()
  await expect(assistant.getByText('Assistant reply 1.', { exact: true })).toHaveCount(0)
  const after = (await api(page, 'listStandaloneConversations', true)) as Array<{ id: string; archived: number }>
  expect(after.find((chat) => chat.id === conversation!.id)?.archived).toBe(1)
  expect(after.filter((chat) => !chat.archived && chat.id !== conversation!.id).length).toBeGreaterThan(0)
})

test('the voice takes the assistant window, with the conversation one key away', async ({ session }) => {
  const { app, page } = session
  const opened = app.waitForEvent('window')
  await api(page, 'assistantShow')
  const assistant = await opened
  await expect(editor(assistant)).toBeVisible()
  const stage = assistant.locator('[data-voice-stage]')
  const strip = assistant.locator('[data-voice-strip]')

  // Tap to talk: the voice screen covers the chat, which stays mounted underneath.
  await assistant.getByRole('button', { name: 'Talk to the assistant', exact: true }).click()
  await expect(stage).toBeVisible()
  await expect(assistant.getByRole('region', { name: 'Voice' })).toBeVisible()
  await expect(assistant.locator('[data-assistant-chat]')).toHaveAttribute('inert', '')
  // C opens the conversation as a sheet and folds the voice into a bar; Esc brings the voice back.
  await assistant.keyboard.press('c')
  await expect(strip).toBeVisible()
  await expect(stage).toHaveCount(0)
  await expect(editor(assistant)).toBeVisible()
  await expect(assistant.getByRole('button', { name: /^Conversation/ })).toHaveAttribute('aria-expanded', 'true')
  await assistant.keyboard.press('Escape')
  await expect(stage).toBeVisible()
  // Typing instead of talking opens the conversation with the cursor in its composer.
  await assistant.getByRole('button', { name: 'Type instead of talking' }).click()
  await expect(editor(assistant)).toBeFocused()
  await strip.getByRole('button', { name: 'Back to the voice' }).click()
  await assistant.getByRole('button', { name: 'Leave voice mode' }).click()
  await expect(stage).toHaveCount(0)
  await expect(editor(assistant)).toBeVisible()
  await expect(assistant.locator('[data-assistant-chat]')).not.toHaveAttribute('inert', '')

  // Realtime without an OpenAI key: the call cannot start, and the screen says why and leads to Settings.
  await api(page, 'setAssistantSettings', { voice: { mode: 'realtime' } })
  await assistant.evaluate(() => window.dispatchEvent(new Event('focus')))
  await expect
    .poll(() => assistant.evaluate(async () => (await (window as any).api.assistantSettings()).settings.voice.mode))
    .toBe('realtime')
  await assistant.getByRole('button', { name: 'Talk to the assistant', exact: true }).click()
  await expect(stage).toHaveAttribute('data-voice-stage', 'ended')
  await expect(assistant.getByRole('heading', { name: 'Realtime needs an OpenAI key' })).toBeVisible()
  await expect(assistant.getByRole('button', { name: 'Open Settings' })).toBeVisible()
  await expect(assistant.getByRole('button', { name: 'Call again' })).toBeVisible()
  await api(page, 'setAssistantSettings', { voice: { mode: 'agent' } })
})

test('the first request to listen is heard, though the window is still opening', async ({ session }) => {
  const { app, page } = session
  const opened = app.waitForEvent('window')
  await api(page, 'assistantShow', true)
  const assistant = await opened
  await expect(assistant.locator('[data-voice-stage]')).toBeVisible()
  // The microphone is on, not just the screen, and stays on once the assistant's conversation loads.
  const main = assistant.locator('[data-voice-stage] [data-voice-main]')
  await expect(main).not.toHaveAttribute('data-voice-main', 'idle')
  await expect(assistant.locator('[data-assistant-chat]')).toBeAttached()
  await assistant.waitForTimeout(300)
  await expect(main).not.toHaveAttribute('data-voice-main', 'idle')
})

test('a chat calls itself by voice in the assistant window; messages nobody confirmed wait there', async ({
  session,
}) => {
  const { app, page } = session
  // What the two windows ask of the main process is under test, not the call itself: that needs OpenAI.
  await app.evaluate(({ ipcMain }) => {
    const voice = {
      calls: [] as unknown[],
      retries: [] as unknown[],
      drafts: [
        { id: 'd1', status: 'failed', text: 'Rerun the tax tests' },
        { id: 'd2', status: 'uncertain', text: 'Stop the release' },
      ].map((draft, i) => ({ ...draft, conversationId: 'gone', targetName: 'Checkout', createdAt: 1000 + i })),
    }
    ;(globalThis as any).__voice = voice
    const replace = (channel: string, handler: (event: unknown, input: any) => unknown) => {
      ipcMain.removeHandler(channel)
      ipcMain.handle(channel, handler)
    }
    replace('assistant:call-conversation', (_event, id) => {
      voice.calls.push(id)
      return voice.calls.length > 1
    })
    replace('assistant:voice-drafts', () => voice.drafts)
    replace('assistant:voice-retry', (_event, input) => {
      voice.retries.push(input)
      voice.drafts = voice.drafts.filter((draft) => draft.id !== input.id)
      return { status: 'queued', messageId: 'm1' }
    })
    replace('assistant:voice-discard', (_event, id) => {
      voice.drafts = voice.drafts.filter((draft) => draft.id !== id)
    })
  })
  const voice = () => app.evaluate(() => (globalThis as any).__voice)

  const chat = (await api(page, 'createStandaloneConversation', { name: 'Release notes' })) as { id: string }
  const { conversationId } = (await api(page, 'assistantInfo')) as { conversationId: string }
  // The chat was created through the API: reload so the sidebar lists it.
  await page.reload()
  await page.waitForFunction(() => Boolean((window as any).api))
  await page.getByRole('tab', { name: 'Chats', exact: true }).click()
  await page.locator('li.conv-item', { hasText: 'Release notes' }).first().click()
  const call = page.locator('[data-testid="conversation-call"]:visible')
  await expect(call).toHaveAttribute('aria-label', 'Talk to this conversation by voice')
  await expect(page.getByRole('button', { name: /dictat/i }).first()).toBeVisible()
  // Refused: the chat says so, and nothing else opens.
  await call.click()
  await expect(page.getByRole('alert').filter({ hasText: 'The call could not open.' })).toBeVisible()
  await call.click()
  await expect(page.getByRole('alert').filter({ hasText: 'The call could not open.' })).toHaveCount(0)
  expect((await voice()).calls).toEqual([chat.id, chat.id])
  // The assistant's own chat is not a destination.
  expect(conversationId).not.toBe(chat.id)
  await page.locator('li.conv-item', { hasText: 'Assistant' }).first().click()
  await expect(editor(page)).toBeVisible()
  await expect(call).toHaveCount(0)

  const opened = app.waitForEvent('window')
  await api(page, 'assistantShow')
  const assistant = await opened
  await expect(assistant.getByText('2 voice messages were not confirmed')).toBeVisible()
  await assistant.getByRole('button', { name: 'Review', exact: true }).click()
  const list = assistant.getByRole('region', { name: 'Voice messages' })
  await expect(list.getByRole('heading', { name: 'Voice messages' })).toBeFocused()
  await expect(list.getByText(/It may have arrived\. Check Checkout/)).toBeVisible()
  const failed = list.locator('[data-voice-draft="d1"]')
  await failed.getByRole('textbox').fill('Rerun the tax tests with the new rates')
  await failed.getByRole('button', { name: 'Send to Checkout', exact: true }).click()
  await expect(failed).toHaveCount(0)
  await expect(list.getByRole('status')).toHaveText('Waiting in the queue of Checkout.')
  expect((await voice()).retries).toEqual([{ id: 'd1', text: 'Rerun the tax tests with the new rates' }])
  await list.getByRole('button', { name: 'Discard' }).click()
  await expect(list.getByText('No voice message is waiting.')).toBeVisible()
  // Esc closes the list and leaves the window open.
  await assistant.keyboard.press('Escape')
  await expect(list).toHaveCount(0)
  await expect(assistant.getByText(/voice messages? w/)).toHaveCount(0)
  expect(await assistantVisible(app)).toBe(true)
})

test.describe('voice over the desktop bridge', () => {
  test.use({ withHost: true })
  test.skip(process.platform === 'win32', 'The workspaces host fixture requires Linux or macOS.')
  test('transfers the same call to a remote workspace, follows the queue and survives host loss', async ({
    session,
  }) => {
    const { app, page, root, requests, baseURL, host } = session
    await stubRealtime(app, page)
    await expect
      .poll(async () => (await api(page, 'hostsList')).find((h: { id: string }) => h.id === 'direct/host')?.state)
      .toBe('online')
    const remote = (name: string, ...args: unknown[]) =>
      page.evaluate(({ name, args }) => (window as any).api.hostApi('direct/host')[name](...args), { name, args })
    const provider = await remote('chatAddProvider', {
      name: 'Host fixture',
      kind: 'openai',
      key: 'fixture-key',
      baseURL,
    })
    expect(provider.ok).toBe(true)
    await remote('chatSetDefault', { providerId: provider.id, modelId })
    const repo = path.join(root, 'srv', 'open-wyd-go')
    execFileSync('git', ['init', '-q', '-b', 'main', repo])
    execFileSync(
      'git',
      ['-c', 'user.name=E2E', '-c', 'user.email=e2e@example.test', 'commit', '--allow-empty', '-qm', 'init'],
      { cwd: repo }
    )
    const workspace = await remote('addWorkspace', repo)
    const chat = await remote('createConversation', {
      workspaceId: workspace.id,
      name: 'main',
      branch: 'voice-test',
      isNewBranch: true,
      mode: 'worktree',
    })
    await remote('chatSetMode', chat.id, 'agent')
    const local = await api(page, 'createStandaloneConversation', { name: 'main' })
    const { assistant, say, output, destination } = await openFixtureCall(app, page, local.id)
    await say('back', 'return_to_assistant', 'Go back')
    await expect(destination).toHaveAttribute('data-voice-destination', 'assistant')
    await say('find', 'ask_assistant', 'Chama pra mim o main loop em Widget')
    await expect
      .poll(() => output('find'))
      .toMatchObject({
        options: expect.arrayContaining([
          expect.stringContaining('open-wyd-go'),
          expect.stringContaining('this computer'),
        ]),
      })
    const key = 'host:direct/host:' + chat.id
    await say('choose', 'transfer_call', 'main do Open WYD')
    await expect(destination).toHaveAttribute('data-voice-destination', key)
    await expect(destination).toContainText('127.0.0.1')
    expect(requests).toHaveLength(0)
    const running = Promise.withResolvers<void>()
    session.pause.until = running.promise
    try {
      await say('start', 'ask_assistant', 'Review the remote project')
      await expect.poll(() => output('start')).toMatchObject({ status: 'started' })
      await expect.poll(() => requests.length).toBe(1)
      await say('global', 'return_to_assistant', 'Go back')
      await expect(destination).toHaveAttribute('data-voice-destination', 'assistant')
      expect(await api(page, 'assistantCallConversation', key)).toBe(true)
      await expect(destination).toHaveAttribute('data-voice-destination', key)
      await say('status', 'conversation_status', 'Status')
      await expect.poll(() => output('status')).toMatchObject({ running: true, workspace: 'open-wyd-go' })
      await say('queue', 'ask_assistant', 'Check the tests next')
      await expect.poll(() => output('queue')).toMatchObject({ status: 'queued' })
      expect(requests).toHaveLength(1)
    } finally {
      running.resolve()
    }
    await expect.poll(() => requests.length).toBe(2)
    expect(JSON.stringify(requests[1].messages)).toContain('Review the remote project')
    expect(JSON.stringify(requests[1].messages)).toContain('Check the tests next')
    await expect.poll(() => api(assistant, 'assistantVoiceDrafts')).toEqual([])
    await expect(assistant.getByText('Assistant reply 2.', { exact: false }).first()).toBeVisible()
    await say('leave', 'return_to_assistant', 'Go back')
    await expect(destination).toHaveAttribute('data-voice-destination', 'assistant')
    await host!.app.close()
    await say('lost', 'transfer_call', key)
    await expect.poll(() => output('lost')).toHaveProperty('error')
    await expect(destination).toHaveAttribute('data-voice-destination', 'assistant')
    await say('still', 'conversation_status', 'What did I ask?')
    await expect.poll(() => output('still')).toMatchObject({ lastAnswer: null })
    expect(requests).toHaveLength(2)
  })
})

test('a spoken selection resumes the original assistant tool through the live broker', async ({ session }) => {
  const { app, page, requests } = session
  await stubRealtime(app, page)
  const opened = app.waitForEvent('window')
  await api(page, 'assistantShow')
  const assistant = await opened
  await expect(editor(assistant)).toBeVisible()
  await assistant.evaluate(() => {
    const w = window as any
    w.voiceNotices = []
    w.api.onAssistantVoiceNotice((notice: unknown) => w.voiceNotices.push(notice))
  })
  const { route } = await api(assistant, 'assistantRealtimeStart', 'v=0 offer')
  const routeId = route.routeId
  const say = async (id: string, text: string, promptId?: string) => {
    await api(assistant, 'assistantVoiceTranscript', { routeId, id, text })
    return JSON.parse(
      await api(assistant, 'assistantRealtimeTool', {
        routeId,
        requestId: id,
        transcriptIds: [id],
        heard: [],
        promptId,
        name: promptId ? 'answer_confirmation' : 'ask_assistant',
        arguments: JSON.stringify(promptId ? { option: text } : { request: text }),
      })
    )
  }
  expect(await say('request', 'Ask the synthetic voice question')).toMatchObject({ status: 'started' })
  const notice = () =>
    assistant.evaluate(() => (window as any).voiceNotices.find((item: any) => item.kind === 'question'))
  await expect
    .poll(notice)
    .toMatchObject({ promptId: expect.any(String), text: expect.stringContaining('Which branch?') })
  const { promptId } = await notice()
  expect(await say('answer', 'Dev', promptId)).toMatchObject({ status: 'answered' })
  expect(await say('duplicate', 'Dev', promptId)).toHaveProperty('error')
  await expect
    .poll(
      () =>
        requests
          .flatMap((r) => r.messages)
          .filter((m) => m.role === 'tool' && JSON.stringify(m.content).includes('Dev')).length
    )
    .toBe(1)
  await expect
    .poll(() => assistant.evaluate(() => (window as any).voiceNotices.some((item: any) => item.kind === 'result')))
    .toBe(true)
  await api(assistant, 'assistantRealtimeStop', routeId)
})

test('a short tap-mode reply reaches the agent, a late card is read and clicking stops its microphone', async ({
  session,
}) => {
  const { app, page, requests } = session
  await app.evaluate(({ ipcMain }) => {
    ipcMain.removeHandler('chat:transcribe')
    ipcMain.handle('chat:transcribe', () => ({ text: 'yes' }))
    ipcMain.removeHandler('chat:asr-warm')
    ipcMain.handle('chat:asr-warm', () => false)
  })
  const opened = app.waitForEvent('window')
  await api(page, 'assistantShow')
  const assistant = await opened
  await expect(editor(assistant)).toBeVisible()
  await assistant.evaluate(() => {
    const w = window as any
    w.spoken = []
    w.tracks = []
    const open = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices)
    navigator.mediaDevices.getUserMedia = async (constraints) => {
      const stream = await open(constraints)
      w.tracks.push(stream.getAudioTracks()[0])
      return stream
    }
    speechSynthesis.speak = (utterance) => {
      w.spoken.push(utterance.text)
      setTimeout(() => utterance.dispatchEvent(new Event('end')), 0)
    }
  })
  await assistant.getByRole('button', { name: 'Talk to the assistant', exact: true }).click()
  await assistant.waitForFunction(() => (window as any).tracks[0]?.readyState === 'live')
  // Let the fake microphone produce enough samples for the WebM decoder.
  await assistant.waitForTimeout(300)
  const stage = assistant.locator('[data-voice-stage]')
  await stage.locator('[data-voice-main]').click()
  await expect.poll(() => JSON.stringify(requests[0]?.messages.at(-1))).toContain('🎙 yes')
  await expect.poll(() => assistant.evaluate(() => (window as any).spoken.join(' '))).toContain('Which branch?')
  await assistant.waitForFunction(() => (window as any).tracks[1]?.readyState === 'live')
  await stage.getByRole('button', { name: 'Dev', exact: true }).click()
  await assistant.waitForFunction(() => (window as any).tracks[1]?.readyState === 'ended')
  await expect
    .poll(() =>
      requests.some((r) => r.messages.some((m) => m.role === 'tool' && JSON.stringify(m.content).includes('Dev')))
    )
    .toBe(true)
  await expect(stage.locator('[data-voice-main]')).toHaveAttribute('data-voice-main', 'idle')
  expect(await assistant.evaluate(() => (window as any).tracks.length)).toBe(2)
})
