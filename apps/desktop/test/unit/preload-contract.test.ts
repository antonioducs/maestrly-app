/** Preload/IPC contract: capture the exposed API, verify wrapper channels and argument order, check event subscriptions against main emissions, and match every literal invoke/send to exactly one main registration. Read main sources as text to avoid startup side effects. Keep the shared Electron stub instance so spies observe the actual preload; do not reset modules. New main-only channels require a documented KNOWN_MAIN_ONLY entry. */
import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest'
import { readFileSync, readdirSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as electron from 'electron' // Alias to the same stub instance imported by preload.
import { localDataApi } from '../../src/preload/api-local-data'
import { appApi, appHostApi } from '../../src/preload/api-app'
import { chatApi, chatLocalApi } from '../../src/preload/api-chat'
import { chatWindowApi } from '../../src/preload/api-chat-window'
import { conversationMigrationApi } from '../../src/preload/api-conversation-migration'
import { drawerApi, drawerHostApi } from '../../src/preload/api-drawer'
import { memoryApi } from '../../src/preload/api-memory'
import { notesApi } from '../../src/preload/api-notes'
import { orchestraApi } from '../../src/preload/api-orchestra'
import { planApi } from '../../src/preload/api-plan'
import { popupApi } from '../../src/preload/api-popup'
import { ptyApi } from '../../src/preload/api-pty'
import { performanceApi } from '../../src/preload/api-performance'
import { projectSetupApi } from '../../src/preload/api-project-setup'
import { runtimeAssetsApi } from '../../src/preload/api-runtime-assets'
import { pluginsApi } from '../../src/preload/api-plugins'
import { reviewApi } from '../../src/preload/api-review'
import { settingsApi, settingsHostApi } from '../../src/preload/api-settings'
import { soundApi } from '../../src/preload/api-sound'
import { updateApi } from '../../src/preload/api-update'
import { workspaceApi } from '../../src/preload/api-workspace'
import { botApi } from '../../src/preload/api-bot'
import { fleetApi } from '../../src/preload/api-fleet'
import { fleetEnvironmentPlugins, fleetEnvironmentSettings } from '../../src/preload/api-fleet-environment-settings'
import { fleetBackup } from '../../src/preload/api-fleet-backup'
import { FLEET_SETTINGS_OPERATIONS } from '@maestrly/bot-fleet-protocol'
import { fleetInstallerApi } from '../../src/preload/api-fleet-installer'
import { runnerApi } from '../../src/preload/api-runner'
import { hostsApi } from '../../src/preload/api-hosts'
import { peerApi } from '../../src/preload/api-peer'
import { hostFsApi } from '../../src/preload/api-host-fs'
import { artifactsApi } from '../../src/preload/api-artifacts'
import { transfersApi } from '../../src/preload/api-transfers'
import { conversationMoveApi } from '../../src/preload/api-conversation-move'
import { turnSnapshotsApi } from '../../src/preload/api-turn-snapshots'
import { assistantApi } from '../../src/preload/api-assistant'
import { routinesApi } from '../../src/preload/api-routines'
import type { FleetServerId } from '../../src/shared/fleet-servers'

/** A paired bot server, as the fleet preload calls name it first. */
const SERVER = 'aaaaaaaa-0000-4000-8000-000000000001'

type Fn = (...args: unknown[]) => unknown
type Api = Record<string, Fn>

// Install spies before beforeAll imports preload so every IPC call is captured.
// Wrapper invocations are recorded in their respective mock.calls.
const exposeSpy = vi.spyOn(electron.contextBridge, 'exposeInMainWorld')
const invokeSpy = vi.spyOn(electron.ipcRenderer, 'invoke')
const sendSpy = vi.spyOn(electron.ipcRenderer, 'send')
const onSpy = vi.spyOn(electron.ipcRenderer, 'on')
const removeListenerSpy = vi.spyOn(electron.ipcRenderer, 'removeListener')
const clipboardWriteSpy = vi.spyOn(electron.clipboard, 'writeText')

let api: Api
const apiSlices: Array<[string, Record<string, unknown>]> = [
  ['appApi', appApi],
  ['appHostApi', appHostApi],
  ['localDataApi', localDataApi],
  ['ptyApi', ptyApi],
  ['performanceApi', performanceApi],
  ['workspaceApi', workspaceApi],
  ['conversationMigrationApi', conversationMigrationApi],
  ['projectSetupApi', projectSetupApi],
  ['runtimeAssetsApi', runtimeAssetsApi],
  ['memoryApi', memoryApi],
  ['notesApi', notesApi],
  ['drawerApi', drawerApi],
  ['drawerHostApi', drawerHostApi],
  ['popupApi', popupApi],
  ['orchestraApi', orchestraApi],
  ['planApi', planApi],
  ['reviewApi', reviewApi],
  ['settingsApi', settingsApi],
  ['settingsHostApi', settingsHostApi],
  ['soundApi', soundApi],
  ['updateApi', updateApi],
  ['chatApi', chatApi],
  ['chatLocalApi', chatLocalApi],
  ['chatWindowApi', chatWindowApi],
  ['pluginsApi', pluginsApi],
  ['botApi', botApi],
  ['fleetApi', fleetApi],
  ['fleetEnvironmentSettings', { fleetEnvironmentSettings }],
  ['fleetEnvironmentPlugins', { fleetEnvironmentPlugins }],
  ['fleetBackup', { fleetBackup }],
  ['fleetInstallerApi', fleetInstallerApi],
  ['runnerApi', runnerApi],
  ['hostsApi', hostsApi],
  ['peerApi', peerApi],
  ['hostFsApi', hostFsApi],
  ['artifactsApi', artifactsApi],
  ['transfersApi', transfersApi],
  ['conversationMoveApi', conversationMoveApi],
  ['turnSnapshotsApi', turnSnapshotsApi],
  ['assistantApi', assistantApi],
  ['routinesApi', routinesApi],
]
beforeAll(async () => {
  await import('../../src/preload/index') // Runs contextBridge.exposeInMainWorld('api', api).
  const call = exposeSpy.mock.calls.find((c) => c[0] === 'api')
  api = call?.[1] as Api
  expect(api).toBeTruthy()
})
beforeEach(() => {
  invokeSpy.mockClear()
  sendSpy.mockClear()
  onSpy.mockClear()
  removeListenerSpy.mockClear()
  clipboardWriteSpy.mockClear()
})

const mainDir = fileURLToPath(new URL('../../src/main', import.meta.url))
const preloadDir = fileURLToPath(new URL('../../src/preload', import.meta.url))
const readTsFiles = (rootDir: string): Map<string, string> => {
  const files = new Map<string, string>()

  const visit = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const abs = join(dir, entry.name)
      if (entry.isDirectory()) {
        visit(abs)
      } else if (entry.isFile() && entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts')) {
        files.set(relative(rootDir, abs).replace(/\\/g, '/'), readFileSync(abs, 'utf8'))
      }
    }
  }

  visit(rootDir)
  return files
}
const readMainFiles = (): Map<string, string> => readTsFiles(mainDir)
const readPreloadFiles = (): Map<string, string> => readTsFiles(preloadDir)

const collectFirstCapture = (text: string, re: RegExp): Set<string> => {
  const out = new Set<string>()
  for (const m of text.matchAll(re)) out.add(m[1])
  return out
}

const collectMainChannelFiles = (re: RegExp): Map<string, string[]> => {
  const out = new Map<string, string[]>()
  for (const [file, text] of mainFiles) {
    for (const m of text.matchAll(re)) {
      const channel = m[1]
      const files = out.get(channel) ?? []
      files.push(file)
      out.set(channel, files)
    }
  }
  return out
}

// `scoped` registers the fleet channels that name their server first (main/fleet/client/scoped-ipc.ts).
const MAIN_REGISTRATION_RE = /(?:ipcMain\.(?:handle|on)|\b(?:reg|scoped)\.(?:handle|on)|\bmhandle|\bmon)\(\s*'([^']+)'/g
const PRELOAD_API_CHANNEL_RE = /ipcRenderer\.(?:invoke|send)\(\s*'([^']+)'/g
const PRELOAD_LISTENER_CHANNEL_RE = /ipcRenderer\.on\(\s*'([^']+)'/g

// Main registrations without preload consumers require an explicit explanation.
const KNOWN_MAIN_ONLY: string[] = [
  // A paired desktop's main process connects to this host's conversation over the bridge.
  'chat:voice',
  // The assistant main process invokes these over the paired desktop bridge. Renderers only receive scoped prompts.
  'chat:pending-snapshot',
  'chat:pending-decide',
  // A workspaces host's editor channels: this computer's main process invokes them over the host bridge
  // (remote-host/client/editor), never a renderer through the preload.
  'editor:open',
  'editor:status',
  'editor:restart',
  'editor:navigate',
  'editor:snapshot',
  // MCP OAuth: this computer's main process asks the server's host for a descriptor and hands it the finished
  // sign-in (mcp-oauth:connect), directly or over the host bridge; no renderer calls them.
  'chat:mcp-oauth:descriptor',
  'chat:mcp-oauth:store',
  // A host's conversation move endpoint: this computer's main process (the move coordinator) invokes it over the host
  // bridge (conversation-move/remote-endpoint), never a renderer through the preload.
  'conversation-move-endpoint:inspect-source',
  'conversation-move-endpoint:check-ancestry',
  'conversation-move-endpoint:inspect-target',
  'conversation-move-endpoint:freeze-source',
  'conversation-move-endpoint:export-source',
  'conversation-move-endpoint:staging-directory',
  'conversation-move-endpoint:prepare-target-workspace',
  'conversation-move-endpoint:import-target',
  'conversation-move-endpoint:verify-target',
  'conversation-move-endpoint:release-source',
  'conversation-move-endpoint:commit-target',
  'conversation-move-endpoint:discard-target',
  'conversation-move-endpoint:thaw-source',
  'conversation-move-endpoint:cleanup',
]

// Read sources without importing them to inventory channels and event emissions.
const mainFiles = readMainFiles()
const mainText = [...mainFiles.values()].join('\n')
const preloadFiles = readPreloadFiles()
const preloadText = [...preloadFiles.values()].join('\n')

// ---------------------------------------------------------------------------
// Verify the exposed API includes core workspace wrappers.
// ---------------------------------------------------------------------------
describe('preload API — exposure', () => {
  it('forwards chat window identity and unsubscribes lifecycle events', async () => {
    const target = { kind: 'conversation', id: 'chat', title: 'Chat' }
    await api.chatWindowPrepare(target)
    await api.chatWindowFocus('conversation:chat')
    await api.chatWindowShowSource('conversation:chat')
    await api.chatWindowClose('conversation:chat')
    expect(invokeSpy.mock.calls).toEqual([
      ['chat-window:prepare', target],
      ['chat-window:focus', 'conversation:chat'],
      ['chat-window:show-source', 'conversation:chat'],
      ['chat-window:close', 'conversation:chat'],
    ])
    for (const [method, channel] of [
      ['onChatWindowCloseRequested', 'chat-window:close-requested'],
      ['onChatWindowClosed', 'chat-window:closed'],
    ]) {
      const callback = vi.fn()
      const off = api[method](callback) as () => void
      const listener = onSpy.mock.calls.at(-1)![1] as Fn
      expect(onSpy).toHaveBeenCalledWith(channel, listener)
      listener({}, 'conversation:chat')
      expect(callback).toHaveBeenCalledWith('conversation:chat')
      off()
      expect(removeListenerSpy).toHaveBeenCalledWith(channel, listener)
    }
  })
  it('exposes an api object through contextBridge with conversation wrappers', () => {
    expect(typeof api).toBe('object')
    expect(typeof api.onConversationOpen).toBe('function')
    expect(typeof api.createSiblingConversation).toBe('function')
    expect(typeof api.getConversationBranchInfo).toBe('function')
  })

  it('exposes synchronous platformInfo with OS, titlebar offset, and open labels (#167)', () => {
    const p = (api as Record<string, unknown>).platformInfo as {
      os: string
      ttOffset: number
      openLabels: { terminal: string; files: string }
    }
    expect(p).toBeTruthy()
    expect(['mac', 'win', 'linux']).toContain(p.os)
    expect(typeof p.ttOffset).toBe('number')
    expect(typeof p.openLabels.terminal).toBe('string')
    expect(typeof p.openLabels.files).toBe('string')
    // Outside a bot container the full desktop runs.
    expect((p as unknown as { botMode: boolean }).botMode).toBe(false)
  })

  it('forwards archived bot calls to their channels', async () => {
    await api.fleetListArchivedBots(SERVER)
    await api.fleetRestoreArchivedBot(SERVER, 'scout')
    await api.fleetDeleteArchivedBot(SERVER, 'scout')
    expect(invokeSpy).toHaveBeenCalledWith('fleet:listArchivedBots', SERVER)
    expect(invokeSpy).toHaveBeenCalledWith('fleet:restoreArchivedBot', SERVER, 'scout')
    expect(invokeSpy).toHaveBeenCalledWith('fleet:deleteArchivedBot', SERVER, 'scout')
  })

  it('forwards a bot move and the read of its outcome to their channels', async () => {
    await api.fleetMoveBot(SERVER, 'scout', { environmentId: 'home' })
    await api.fleetMoveBot(SERVER, 'scout', { newEnvironment: { name: 'Lab' } })
    await api.fleetGetBotMove(SERVER, 'scout')
    expect(invokeSpy).toHaveBeenCalledWith('fleet:moveBot', SERVER, 'scout', { environmentId: 'home' })
    expect(invokeSpy).toHaveBeenCalledWith('fleet:moveBot', SERVER, 'scout', { newEnvironment: { name: 'Lab' } })
    expect(invokeSpy).toHaveBeenCalledWith('fleet:botMove', SERVER, 'scout')
  })

  it('forwards bot pictures and the order of bots and environments to their channels', async () => {
    const avatar = { mediaType: 'image/png' as const, data: 'iVBORw==' }
    await api.fleetGetBotAvatar(SERVER, 'scout')
    await api.fleetSetBotAvatar(SERVER, 'scout', avatar)
    await api.fleetRemoveBotAvatar(SERVER, 'scout')
    await api.fleetReorderBots(SERVER, ['scout', 'coder'])
    await api.fleetReorderEnvironments(SERVER, ['home'])
    expect(invokeSpy).toHaveBeenCalledWith('fleet:getBotAvatar', SERVER, 'scout')
    expect(invokeSpy).toHaveBeenCalledWith('fleet:setBotAvatar', SERVER, 'scout', avatar)
    expect(invokeSpy).toHaveBeenCalledWith('fleet:removeBotAvatar', SERVER, 'scout')
    expect(invokeSpy).toHaveBeenCalledWith('fleet:reorderBots', SERVER, ['scout', 'coder'])
    expect(invokeSpy).toHaveBeenCalledWith('fleet:reorderEnvironments', SERVER, ['home'])
  })

  it("forwards Settings → Computers and the pairing dialogs to this computer's peer channels", async () => {
    await api.peerOverview()
    await api.peerSetHosting(true)
    await api.peerSetPort(7700)
    await api.peerSetPort(null)
    await api.peerRename('Mac mini')
    await api.peerRemove('device')
    await api.peerDisconnect('device')
    await api.peerConnectStart('mac-mini.local')
    await api.peerConnectCode('pairing', '123456')
    await api.peerConnectCancel('pairing')
    await api.peerPromptCancel('pairing')
    await api.peerPromptDismiss('pairing')
    await api.peerCreatePhonePairing()
    expect(invokeSpy.mock.calls).toEqual([
      ['peer:overview'],
      ['peer:set-hosting', true],
      ['peer:set-port', 7700],
      ['peer:set-port', null],
      ['peer:rename', 'Mac mini'],
      ['peer:remove', 'device'],
      ['peer:disconnect', 'device'],
      ['peer:connect-start', 'mac-mini.local'],
      ['peer:connect-code', 'pairing', '123456'],
      ['peer:connect-cancel', 'pairing'],
      ['peer:prompt-cancel', 'pairing'],
      ['peer:prompt-dismiss', 'pairing'],
      ['peer:create-phone-pairing'],
    ])
    const callback = vi.fn()
    const off = api.onPeerChanged(callback) as () => void
    const listener = onSpy.mock.calls.at(-1)?.[1] as Fn
    expect(onSpy).toHaveBeenCalledWith('peer:changed', listener)
    listener({}, { hosting: true })
    expect(callback).toHaveBeenCalledWith({ hosting: true })
    off()
    expect(removeListenerSpy).toHaveBeenCalledWith('peer:changed', listener)
  })

  it("hides a bot's settings window through main instead of closing it", async () => {
    await api.fleetInstanceHideWindow()
    expect(invokeSpy).toHaveBeenCalledWith('fleet:instance:hide')
  })

  it('forwards fleet conversation op arguments without a caller conversation id', async () => {
    await api.fleetConversationCall(SERVER, 'bot', 'chatSetConvTools', { imageGen: false })
    expect(invokeSpy).toHaveBeenCalledWith('fleet:conversationCall', SERVER, 'bot', 'chatSetConvTools', [
      { imageGen: false },
    ])
  })

  it('forwards provisioning and login arguments in order', async () => {
    const selection = { apiKeyIds: ['p1'], copyIds: [], skillNames: [], mcpServerIds: [] }
    const request = { kind: 'codex', method: 'browser', slot: 'auto' }
    await api.fleetImportFromMac(SERVER, 'bot', selection)
    await api.fleetLoginStart(SERVER, 'bot', request)
    await api.fleetLoginStatus(SERVER, 'bot', 'l1')
    await api.fleetLoginSubmitCode(SERVER, 'bot', 'l1', 'code')
    await api.fleetLoginCancel(SERVER, 'bot', 'l1')
    await api.fleetLoginOpen(SERVER, 'bot', 'l1', 'manual')
    expect(invokeSpy).toHaveBeenCalledWith('fleet:provisioning:import', SERVER, 'bot', selection)
    expect(invokeSpy).toHaveBeenCalledWith('fleet:login:start', SERVER, 'bot', request)
    expect(invokeSpy).toHaveBeenCalledWith('fleet:login:status', SERVER, 'bot', 'l1')
    expect(invokeSpy).toHaveBeenCalledWith('fleet:login:code', SERVER, 'bot', 'l1', 'code')
    expect(invokeSpy).toHaveBeenCalledWith('fleet:login:cancel', SERVER, 'bot', 'l1')
    expect(invokeSpy).toHaveBeenCalledWith('fleet:login:open', SERVER, 'bot', 'l1', 'manual')
  })
  it('forwards bot server installer calls to their channels', async () => {
    const remote = {
      target: { host: '203.0.113.10', port: 22, username: 'root' },
      credentials: { kind: 'password' as const, password: 'synthetic-root-password' },
      deviceName: 'Mac',
      allowPrivateNetwork: false,
    }
    await api.fleetInstallerStatus()
    await api.fleetInstallerCheckLocal()
    await api.fleetInstallerInstallLocal({ deviceName: 'Mac', allowPrivateNetwork: true })
    await api.fleetInstallerInstallRemote(remote)
    await api.fleetInstallerUpdate()
    await api.fleetUpdateBots()
    await api.fleetInstallerSetPrivateNetwork(true)
    await api.fleetInstallerDisconnect()
    await api.fleetInstallerRemove({ confirm: 'remove' })
    await api.fleetInstallerCancel()
    expect(invokeSpy.mock.calls).toEqual([
      ['fleet:installer:status'],
      ['fleet:installer:checkLocal'],
      ['fleet:installer:installLocal', { deviceName: 'Mac', allowPrivateNetwork: true }],
      ['fleet:installer:installRemote', remote],
      ['fleet:installer:update'],
      ['fleet:installer:updateBots'],
      ['fleet:installer:setPrivateNetwork', true],
      ['fleet:installer:disconnect'],
      ['fleet:installer:remove', { confirm: 'remove' }],
      ['fleet:installer:cancel'],
    ])
    const listener = vi.fn()
    const off = api.onFleetInstallerStatus(listener) as () => void
    expect(onSpy).toHaveBeenCalledWith('fleet:installer:status', expect.any(Function))
    off()
    expect(removeListenerSpy).toHaveBeenCalledWith('fleet:installer:status', onSpy.mock.calls.at(-1)?.[1])
  })
  it('forwards runner settings and a bot’s runner calls to their channels in argument order', async () => {
    await api.runnerSettings()
    await api.runnerSetSettings({ slots: 2, gpu: true })
    await api.runnerStatus({ recheckDocker: true })
    await api.runnerClearCaches({ serverId: SERVER, botId: 'scout' })
    await api.runnerClearCaches()
    await api.runnerClearStorage({ kind: 'all' })
    await api.runnerClearStorage({ kind: 'cache', scope: 'abc', name: 'deps' })
    await api.runnerCancelJob(SERVER, 'job_RunnerCoreTest0001')
    await api.runnerJobLog(SERVER, 'job_RunnerCoreTest0001', null)
    await api.runnerJobLog(SERVER, 'job_RunnerCoreTest0001', 2_048)
    await api.runnerChooseStorageDir()
    await api.fleetRunnerAccess(SERVER, 'scout')
    await api.fleetRunnerAccessLink(SERVER, 'scout', 'Studio')
    await api.fleetRunnerAccessUnlink(SERVER, 'scout')
    await api.fleetRunnerAccessRemoveOther(SERVER, 'scout', 'rnr_BBBBBBBBBBBBBBBB0002')
    await api.fleetRunnerJobCancel(SERVER, 'scout', 'job_RunnerCoreTest0001')
    await api.fleetRunnerJobLog(SERVER, 'scout', 'job_RunnerCoreTest0001', null)
    await api.fleetRunnerJobLog(SERVER, 'scout', 'job_RunnerCoreTest0001', 4_096)
    expect(invokeSpy.mock.calls).toEqual([
      ['runner:settings:get'],
      ['runner:settings:set', { slots: 2, gpu: true }],
      ['runner:status', { recheckDocker: true }],
      ['runner:clearCaches', { serverId: SERVER, botId: 'scout' }],
      ['runner:clearCaches', undefined],
      ['runner:clearStorage', { kind: 'all' }],
      ['runner:clearStorage', { kind: 'cache', scope: 'abc', name: 'deps' }],
      ['runner:cancelJob', { serverId: SERVER, jobId: 'job_RunnerCoreTest0001' }],
      ['runner:jobLog', { serverId: SERVER, jobId: 'job_RunnerCoreTest0001', offset: null }],
      ['runner:jobLog', { serverId: SERVER, jobId: 'job_RunnerCoreTest0001', offset: 2_048 }],
      ['runner:chooseStorageDir'],
      ['fleet:runnerAccess:get', SERVER, 'scout'],
      ['fleet:runnerAccess:link', SERVER, 'scout', 'Studio'],
      ['fleet:runnerAccess:unlink', SERVER, 'scout'],
      ['fleet:runnerAccess:removeOther', SERVER, 'scout', 'rnr_BBBBBBBBBBBBBBBB0002'],
      ['fleet:runnerAccess:cancelJob', SERVER, 'scout', 'job_RunnerCoreTest0001'],
      ['fleet:runnerAccess:jobLog', SERVER, 'scout', 'job_RunnerCoreTest0001', null],
      ['fleet:runnerAccess:jobLog', SERVER, 'scout', 'job_RunnerCoreTest0001', 4_096],
    ])
    const changed = vi.fn()
    const off = api.onRunnerChanged(changed) as () => void
    const changedListener = onSpy.mock.calls.at(-1)![1] as Fn
    expect(onSpy).toHaveBeenLastCalledWith('runner:changed', changedListener)
    changedListener({}, undefined)
    expect(changed).toHaveBeenCalledTimes(1)
    off()
    expect(removeListenerSpy).toHaveBeenLastCalledWith('runner:changed', changedListener)
    const access = vi.fn()
    const offAccess = api.onFleetRunnerAccess(access) as () => void
    const accessListener = onSpy.mock.calls.at(-1)![1] as Fn
    expect(onSpy).toHaveBeenLastCalledWith('fleet:runner-access', accessListener)
    accessListener({}, { serverId: SERVER, botId: 'scout' })
    expect(access).toHaveBeenCalledExactlyOnceWith(SERVER, 'scout')
    offAccess()
    expect(removeListenerSpy).toHaveBeenLastCalledWith('fleet:runner-access', accessListener)
    // Both are announced by main.
    expect(mainText).toContain("broadcast('runner:changed')")
    expect(mainText).toContain("broadcast('fleet:runner-access'")
  })
  it('forwards artifact calls to their channels in argument order', async () => {
    const artifacts = (api as unknown as { artifacts: Record<string, Fn> }).artifacts
    await artifacts.list()
    await artifacts.detail('artifact')
    await artifacts.remove('artifact')
    await artifacts.removeMany(['artifact'])
    await artifacts.openExternal('artifact', 2)
    await artifacts.openInConversation('conversation', 'artifact', 3)
    await artifacts.legacyList()
    await artifacts.legacyState()
    await artifacts.legacyMove(['artifact'])
    await artifacts.legacyStop()
    await artifacts.legacyDelete()
    expect(invokeSpy.mock.calls).toEqual([
      ['artifacts:list'],
      ['artifacts:detail', 'artifact'],
      ['artifacts:delete', 'artifact'],
      ['artifacts:delete-many', ['artifact']],
      ['artifacts:open-external', 'artifact', 2],
      ['artifacts:open-in-conversation', 'conversation', 'artifact', 3],
      ['artifacts:legacy-list'],
      ['artifacts:legacy-state'],
      ['artifacts:legacy-move', ['artifact']],
      ['artifacts:legacy-stop'],
      ['artifacts:legacy-delete', undefined],
    ])
    for (const [subscribe, channel] of [
      ['onChanged', 'artifacts:changed'],
      ['onLegacyState', 'artifacts:legacy-state'],
    ] as const) {
      const off = artifacts[subscribe](vi.fn()) as () => void
      expect(onSpy).toHaveBeenLastCalledWith(channel, expect.any(Function))
      off()
      expect(removeListenerSpy).toHaveBeenLastCalledWith(channel, onSpy.mock.calls.at(-1)?.[1])
    }
    const off = api.onDrawerBrowserFocus(vi.fn()) as () => void
    expect(onSpy).toHaveBeenLastCalledWith('drawer:browser-focus', expect.any(Function))
    off()
  })

  it('preserves the public preload API inventory', () => {
    const keys = Object.keys(api)
    expect(keys).toHaveLength(774)
    expect(keys.sort()).toMatchSnapshot()
  })

  it('forwards host chat queue and bot queue patch wrappers in exact argument order', async () => {
    await api.chatQueueEnqueue({ conversationId: 'c1', text: 'Next', sendIfIdle: true })
    expect(invokeSpy).toHaveBeenLastCalledWith('chat:queue:enqueue', {
      conversationId: 'c1',
      text: 'Next',
      sendIfIdle: true,
    })
    await api.chatQueueEdit('c1', 'q1', 'Edited')
    expect(invokeSpy).toHaveBeenLastCalledWith('chat:queue:edit', 'c1', 'q1', 'Edited')
    await api.chatQueueMove('c1', 'q1', 'up')
    expect(invokeSpy).toHaveBeenLastCalledWith('chat:queue:move', 'c1', 'q1', 'up')
    await api.chatQueueRemove('c1', 'q1')
    expect(invokeSpy).toHaveBeenLastCalledWith('chat:queue:remove', 'c1', 'q1')
    const off = api.onChatQueue('c1', vi.fn()) as () => void
    expect(onSpy).toHaveBeenLastCalledWith('chat:queue:c1', expect.any(Function))
    off()
    expect(removeListenerSpy).toHaveBeenLastCalledWith('chat:queue:c1', onSpy.mock.calls.at(-1)?.[1])
    await api.fleetPatchQueuedMessage(SERVER, 'bot-1', 'in-1', { move: 'down' })
    expect(invokeSpy).toHaveBeenLastCalledWith('fleet:patchQueuedMessage', SERVER, 'bot-1', 'in-1', { move: 'down' })
  })

  it('forwards routine IPC calls and event listeners in exact argument order', async () => {
    const draft = {
      title: 'Check PRs',
      instruction: 'Check open pull requests.',
      schedule: { kind: 'daily' as const, at: '09:00', timezone: 'UTC' },
      folder: '/tmp/repo',
      providerId: 'openai',
      modelId: 'gpt-5',
      reasoningEffort: 'medium' as const,
      fastMode: false,
      permMode: 'default' as const,
    }
    await api.routinesList()
    await api.routinesGet('r-1')
    await api.routinesCreate(draft, { conversationId: 'c-1', messageId: 'm-1' })
    await api.routinesUpdate('r-1', { title: 'Updated' })
    await api.routinesDelete('r-1')
    await api.routinesDuplicate('r-1')
    await api.routinesSetEnabled('r-1', false)
    await api.routinesRunNow('r-1')
    await api.routinesStopRun('run-1')
    await api.routinesListRuns({ routineId: 'r-1', filter: 'attention', limit: 20, offset: 0 })
    await api.routinesRunsInRange(100, 200)
    await api.routinesGetRun('run-1')
    await api.routinesPinRun('run-1', true)
    await api.routinesDeleteRunConversation('run-1')
    await api.routinesMarkRunSeen('run-1')
    await api.routinesListSavedPermissions('r-1')
    await api.routinesRemoveSavedPermission('r-1', 'perm-1')
    await api.routinesOpenFolder('r-1')
    await api.routinesGetProposal('prop-1')
    await api.routinesCreateFromProposal('prop-1', draft)
    await api.routinesMarkProposalCreated('prop-1', 'r-remote', { hostId: 'server-1/workspaces' })
    await api.routinesDiscardProposal('prop-1')
    await api.routinesRestoreProposal('prop-1')
    await api.routinesGetSettings()
    await api.routinesSetSettings({ keepRunningInBackground: false })
    expect(invokeSpy.mock.calls).toEqual([
      ['routines:list'],
      ['routines:get', 'r-1'],
      ['routines:create', draft, { conversationId: 'c-1', messageId: 'm-1' }],
      ['routines:update', 'r-1', { title: 'Updated' }],
      ['routines:delete', 'r-1'],
      ['routines:duplicate', 'r-1'],
      ['routines:setEnabled', 'r-1', false],
      ['routines:runNow', 'r-1'],
      ['routines:stopRun', 'run-1'],
      ['routines:listRuns', { routineId: 'r-1', filter: 'attention', limit: 20, offset: 0 }],
      ['routines:runsInRange', { from: 100, to: 200 }],
      ['routines:getRun', 'run-1'],
      ['routines:pinRun', 'run-1', true],
      ['routines:deleteRunConversation', 'run-1'],
      ['routines:markRunSeen', 'run-1'],
      ['routines:listSavedPermissions', 'r-1'],
      ['routines:removeSavedPermission', 'r-1', 'perm-1'],
      ['routines:openFolder', 'r-1'],
      ['routines:getProposal', 'prop-1'],
      ['routines:createFromProposal', 'prop-1', draft],
      ['routines:markProposalCreated', 'prop-1', 'r-remote', { hostId: 'server-1/workspaces' }],
      ['routines:discardProposal', 'prop-1'],
      ['routines:restoreProposal', 'prop-1'],
      ['routines:getSettings'],
      ['routines:setSettings', { keepRunningInBackground: false }],
    ])

    const onChanged = vi.fn()
    const offChanged = api.onRoutinesChanged(onChanged) as () => void
    const changedListener = onSpy.mock.calls.at(-1)?.[1] as Fn
    expect(onSpy).toHaveBeenLastCalledWith('routines:changed', changedListener)
    changedListener({})
    expect(onChanged).toHaveBeenCalledTimes(1)
    offChanged()
    expect(removeListenerSpy).toHaveBeenLastCalledWith('routines:changed', changedListener)

    const onToast = vi.fn()
    const offToast = api.onRoutinesToast(onToast) as () => void
    const toastListener = onSpy.mock.calls.at(-1)?.[1] as Fn
    expect(onSpy).toHaveBeenLastCalledWith('routines:toast', toastListener)
    const toastPayload = { tone: 'ok', title: 'Done' }
    toastListener({}, toastPayload)
    expect(onToast).toHaveBeenCalledWith(toastPayload)
    offToast()
    expect(removeListenerSpy).toHaveBeenLastCalledWith('routines:toast', toastListener)
  })

  it('forwards the assistant window calls in exact argument order', async () => {
    await api.assistantInfo()
    await api.setAssistantSettings({ hideOnBlur: false })
    await api.assistantOpenSettings()
    await api.assistantOpenSettings('assistant')
    await api.assistantShow()
    await api.assistantShow(true)
    expect(invokeSpy.mock.calls).toEqual([
      ['assistant:info'],
      ['assistant:settings-set', { hideOnBlur: false }],
      ['assistant:open-settings', null],
      ['assistant:open-settings', 'assistant'],
      ['assistant:show', false],
      ['assistant:show', true],
    ])
    api.assistantHold('question', true)
    expect(sendSpy).toHaveBeenLastCalledWith('assistant:hold', 'question', true)
    invokeSpy.mockClear()
    await api.assistantTts('Tudo pronto.')
    expect(invokeSpy).toHaveBeenLastCalledWith('assistant:tts', { text: 'Tudo pronto.' })
    api.assistantTtsCancel()
    expect(sendSpy).toHaveBeenLastCalledWith('assistant:tts-cancel')
    await api.assistantVoices()
    expect(invokeSpy).toHaveBeenLastCalledWith('assistant:voices')
    await api.assistantRealtimeStart('v=0')
    expect(invokeSpy).toHaveBeenLastCalledWith('assistant:realtime-start', { sdp: 'v=0' })
    await api.assistantCallConversation('chat')
    expect(invokeSpy).toHaveBeenLastCalledWith('assistant:call-conversation', 'chat')
    await api.assistantRealtimeStart('offer', 'chat')
    expect(invokeSpy).toHaveBeenLastCalledWith('assistant:realtime-start', { sdp: 'offer', conversationId: 'chat' })
    const speech = { id: 'speech', routeId: 'route', text: 'Run the tests' }
    const answer = { action: 'answer', id: 'step', text: 'Dev' }
    await api.assistantPendingVoice(answer)
    expect(invokeSpy).toHaveBeenLastCalledWith('assistant:pending-voice', answer)
    await api.assistantVoiceTranscript(speech)
    expect(invokeSpy).toHaveBeenLastCalledWith('assistant:voice-transcript', speech)
    await api.assistantVoiceConnect('route', 'chat')
    expect(invokeSpy).toHaveBeenLastCalledWith('assistant:voice-connect', { routeId: 'route', conversationId: 'chat' })
    await api.assistantVoiceCommit('route', 'next')
    expect(invokeSpy).toHaveBeenLastCalledWith('assistant:voice-commit', { routeId: 'route', nextId: 'next' })
    await api.assistantVoiceDrafts()
    expect(invokeSpy).toHaveBeenLastCalledWith('assistant:voice-drafts')
    await api.assistantVoiceRetry('draft', 'Revised', 'chat')
    expect(invokeSpy).toHaveBeenLastCalledWith('assistant:voice-retry', { id: 'draft', text: 'Revised', conversationId: 'chat' })
    await api.assistantVoiceDiscard('draft')
    expect(invokeSpy).toHaveBeenLastCalledWith('assistant:voice-discard', 'draft')
    api.assistantRealtimeStop('route')
    expect(sendSpy).toHaveBeenLastCalledWith('assistant:realtime-stop', 'route')
    api.assistantRealtimeStop()
    expect(sendSpy).toHaveBeenLastCalledWith('assistant:realtime-stop')
    await api.assistantRealtimeTool({ name: 'maestrly_overview', arguments: '{}', heard: [] })
    expect(invokeSpy).toHaveBeenLastCalledWith('assistant:realtime-tool', {
      name: 'maestrly_overview',
      arguments: '{}',
      heard: [],
    })
    await api.assistantTestVoice({ text: 'Oi.', voice: 'cedar', speed: 1.2 })
    expect(invokeSpy).toHaveBeenLastCalledWith('assistant:test-voice', { text: 'Oi.', voice: 'cedar', speed: 1.2 })
    const pcm = new Float32Array(4000)
    api.assistantWakeBurst(pcm)
    expect(sendSpy).toHaveBeenLastCalledWith('assistant:wake-burst', pcm)
    api.assistantWakeMicFailed()
    expect(sendSpy).toHaveBeenLastCalledWith('assistant:wake-mic-failed')
    await api.assistantWakeState()
    expect(invokeSpy).toHaveBeenLastCalledWith('assistant:wake-state')
    await api.assistantWakeStatus()
    expect(invokeSpy).toHaveBeenLastCalledWith('assistant:wake-status')
    const offWake = api.onAssistantWakeState(vi.fn()) as () => void
    expect(onSpy).toHaveBeenLastCalledWith('assistant:wake-state', expect.any(Function))
    offWake()
  })

  it('forwards an active-account pool patch unchanged', async () => {
    const patch = { kind: 'claude-subscription', activeProviderId: 'builtin_claude_subscription@acc_work' }
    await api.chatSubscriptionAccountPoolSet(patch)
    expect(invokeSpy).toHaveBeenCalledWith('chat:subscription-account-pool:set', patch)
  })

  it('forwards turn snapshot calls as validated objects, without a path or folder', async () => {
    await api.turnSnapshotsList('c-1')
    await api.turnSnapshotDetail('c-1', 'r-1')
    await api.turnSnapshotPatch({ conversationId: 'c-1', recordId: 'r-1', root: 0, path: 'a.txt' })
    await api.turnRevertPrepare({ conversationId: 'c-1', recordId: 'r-1', action: 'undo' })
    await api.turnRevertConfirm({ token: 't', files: [{ root: 0, path: 'a.txt' }], overwrite: [] })
    await api.turnSnapshotsUsage()
    await api.turnSnapshotsClear()
    await api.turnSnapshotsSetEnabled(false)
    expect(invokeSpy.mock.calls).toEqual([
      ['turnSnapshots:list', { conversationId: 'c-1' }],
      ['turnSnapshots:list', { conversationId: 'c-1', recordId: 'r-1' }],
      ['turnSnapshots:diff', { conversationId: 'c-1', recordId: 'r-1', root: 0, path: 'a.txt' }],
      ['turnSnapshots:prepare', { conversationId: 'c-1', recordId: 'r-1', action: 'undo' }],
      ['turnSnapshots:confirm', { token: 't', files: [{ root: 0, path: 'a.txt' }], overwrite: [] }],
      ['turnSnapshots:usage'],
      ['turnSnapshots:clear'],
      ['turnSnapshots:set-enabled', { enabled: false }],
    ])
  })

  it('forwards managed bot files calls in exact argument order', async () => {
    await api.fleetListBotFiles(SERVER, 'bot')
    await api.fleetDeleteBotFiles(SERVER, 'bot', ['f-1'])
    await api.fleetSetBotFileSettings(SERVER, 'bot', { quotaGb: 5, deleteWithConversations: false })
    expect(invokeSpy.mock.calls).toEqual([
      ['fleet:listBotFiles', SERVER, 'bot'],
      ['fleet:deleteBotFiles', SERVER, 'bot', ['f-1']],
      ['fleet:setBotFileSettings', SERVER, 'bot', { quotaGb: 5, deleteWithConversations: false }],
    ])
  })

  it("forwards a bot's own skills calls in exact argument order", async () => {
    await api.fleetListBotOwnSkills(SERVER, 'bot')
    await api.fleetSetBotOwnSkillsSettings(SERVER, 'bot', { review: 'approve' })
    await api.fleetGetBotOwnSkill(SERVER, 'bot', 'make-animation')
    await api.fleetGetBotOwnSkillVersion(SERVER, 'bot', 'make-animation', 'v-1')
    await api.fleetActOnBotOwnSkill(SERVER, 'bot', 'make-animation', { action: 'lock', revision: 2 })
    expect(invokeSpy.mock.calls).toEqual([
      ['fleet:listBotOwnSkills', SERVER, 'bot'],
      ['fleet:setBotOwnSkillsSettings', SERVER, 'bot', { review: 'approve' }],
      ['fleet:getBotOwnSkill', SERVER, 'bot', 'make-animation'],
      ['fleet:getBotOwnSkillVersion', SERVER, 'bot', 'make-animation', 'v-1'],
      ['fleet:actOnBotOwnSkill', SERVER, 'bot', 'make-animation', { action: 'lock', revision: 2 }],
    ])
  })

  it('relays the API of a remote host through this computer’s main process', async () => {
    const hostId = 'server-1/workspaces'
    const remote = hostsApi.hostApi(hostId)
    // One object per host, with the members this computer's own host API has.
    expect(hostsApi.hostApi(hostId)).toBe(remote)
    expect(Object.keys(remote).sort()).toEqual(Object.keys(hostsApi.hostApi('local')).sort())

    await remote.listWorkspaces(true)
    expect(invokeSpy).toHaveBeenLastCalledWith('host:invoke', hostId, 'workspace:list', [true])
    remote.setWorkspaceCollapsed('ws-1', true)
    expect(sendSpy).toHaveBeenLastCalledWith('host:send', hostId, 'workspace:set-collapsed', ['ws-1', true])

    // Every host shares one listener; an event reaches only the subscribers of its host and channel.
    const here = vi.fn()
    const there = vi.fn()
    const stopHere = remote.onStatus(here)
    const stopThere = hostsApi.hostApi('server-1/other').onStatus(there)
    const relays = onSpy.mock.calls.filter(([channel]) => channel === 'host:event')
    expect(relays).toHaveLength(1)
    const relay = relays[0][1] as (event: unknown, ...args: unknown[]) => void
    expect(onSpy.mock.calls.some(([channel]) => channel === 'agent:status')).toBe(false)
    const status = { agentId: 'conv-1', status: 'working' }
    relay({}, hostId, 'agent:status', [status])
    relay({}, hostId, 'agent:other', [status])
    expect(here).toHaveBeenCalledExactlyOnceWith(status)
    expect(there).not.toHaveBeenCalled()
    stopHere()
    relay({}, hostId, 'agent:status', [status])
    expect(here).toHaveBeenCalledTimes(1)
    stopThere()
  })

  it('lists hosts, follows their changes and dials one again', async () => {
    await hostsApi.hostsList()
    expect(invokeSpy).toHaveBeenLastCalledWith('hosts:list')
    await hostsApi.hostsRetry('server-1/workspaces')
    expect(invokeSpy).toHaveBeenLastCalledWith('hosts:retry', 'server-1/workspaces')
    const changed = vi.fn()
    const off = hostsApi.onHostsChanged(changed)
    const [channel, listener] = onSpy.mock.calls.at(-1) as [string, (event: unknown, hosts: unknown) => void]
    expect(channel).toBe('hosts:changed')
    listener({}, [{ id: 'local' }])
    expect(changed).toHaveBeenCalledWith([{ id: 'local' }])
    off()
    expect(removeListenerSpy).toHaveBeenLastCalledWith('hosts:changed', listener)
  })

  it('routes copied screen text through the main process with its channel id', async () => {
    await api.fleetScreenClipboardRead('screen-channel')
    expect(invokeSpy).toHaveBeenCalledWith('fleet:screenClipboardRead', 'screen-channel')
    await api.fleetScreenClipboardWrite('screen-channel', 'copied text')
    expect(invokeSpy).toHaveBeenCalledWith('fleet:screenClipboardWrite', 'screen-channel', 'copied text')
  })

  it('exposes a fixed, environment-addressed method for every settings operation', () => {
    // Plugin values, sign-in tokens and the own OAuth client's secret never pass through a renderer: those operations
    // have no renderer method.
    const mainOnly = ['bringPlugin', 'setMcpOAuth', 'mcpOAuthDescriptor']
    expect(Object.keys(fleetEnvironmentSettings).sort()).toEqual(
      Object.keys(FLEET_SETTINGS_OPERATIONS)
        .filter((name) => !mainOnly.includes(name))
        .sort()
    )
    expect(api.fleetEnvironmentSettings).toBe(fleetEnvironmentSettings)
    const input = { expectedRevision: 'synthetic-revision' }
    for (const [name, method] of Object.entries(fleetEnvironmentSettings)) {
      invokeSpy.mockClear()
      method(SERVER as FleetServerId, 'synthetic-environment', input as never)
      expect(invokeSpy).toHaveBeenCalledWith('fleet:settings:' + name, SERVER, 'synthetic-environment', input)
    }
  })

  it('brings plugins and signs in to environment servers through main-process channels', () => {
    expect(api.fleetEnvironmentPlugins).toBe(fleetEnvironmentPlugins)
    const server = SERVER as FleetServerId
    fleetEnvironmentPlugins.bring(server, 'env-1', 'demo@market')
    expect(invokeSpy).toHaveBeenLastCalledWith('fleet:plugins:bring', SERVER, 'env-1', 'demo@market')
    fleetEnvironmentPlugins.mcpOAuthConnect(server, 'env-1', 'mcp_1')
    expect(invokeSpy).toHaveBeenLastCalledWith('fleet:mcp-oauth:connect', SERVER, 'env-1', 'mcp_1', undefined)
    fleetEnvironmentPlugins.mcpOAuthConnect(server, 'env-1', 'mcp_1', { accountId: 'acc_000000000001' })
    expect(invokeSpy).toHaveBeenLastCalledWith('fleet:mcp-oauth:connect', SERVER, 'env-1', 'mcp_1', {
      accountId: 'acc_000000000001',
    })
    fleetEnvironmentPlugins.mcpOAuthCancel(server, 'env-1', 'mcp_1')
    expect(invokeSpy).toHaveBeenLastCalledWith('fleet:mcp-oauth:cancel', SERVER, 'env-1', 'mcp_1')
  })

  it("reaches a server's backups through one channel per method, with the server first", () => {
    expect(api.fleetBackup).toBe(fleetBackup)
    for (const [name, method] of Object.entries(fleetBackup)) {
      invokeSpy.mockClear()
      ;(method as (...args: unknown[]) => unknown)(SERVER, 'argument')
      expect(invokeSpy.mock.calls[0]?.[0]).toBe('fleet:backup:' + name)
      expect(invokeSpy.mock.calls[0]?.[1]).toBe(SERVER)
    }
  })

  it('composes disjoint slices whose union equals the exposed API', () => {
    const apiKeys = Object.keys(api).sort()
    const ownerByKey = new Map<string, string[]>()

    for (const [sliceName, slice] of apiSlices) {
      for (const key of Object.keys(slice)) {
        const owners = ownerByKey.get(key) ?? []
        owners.push(sliceName)
        ownerByKey.set(key, owners)
      }
    }

    const duplicateKeys = [...ownerByKey.entries()]
      .filter(([, owners]) => owners.length > 1)
      .map(([key, owners]) => `${key}: ${owners.join(', ')}`)
      .sort()
    const sliceKeys = [...ownerByKey.keys()].sort()
    const sliceKeyCount = apiSlices.reduce((sum, [, slice]) => sum + Object.keys(slice).length, 0)

    expect(duplicateKeys).toEqual([])
    expect(sliceKeyCount).toBe(apiKeys.length)
    expect(sliceKeys).toEqual(apiKeys)
  })
})

// ---------------------------------------------------------------------------
// Verify invoke channels and argument order for sensitive wrappers.
// Distinct sentinel arguments make accidental reordering fail the assertion.
// ---------------------------------------------------------------------------
describe('preload API — channels and argument order (ipcRenderer.invoke)', () => {
  it('personal memory search and index wrappers never take a workspace or repository root', () => {
    const filters = { limit: 10, pinned: true }
    api.searchPersonalMemories('synthetic query', filters)
    expect(invokeSpy).toHaveBeenLastCalledWith('personal-memory:search', 'synthetic query', filters)
    api.getPersonalMemoryIndexStatus()
    expect(invokeSpy).toHaveBeenLastCalledWith('personal-memory:index-status-get')
    api.rebuildPersonalMemoryIndex()
    expect(invokeSpy).toHaveBeenLastCalledWith('personal-memory:index-rebuild')
  })

  it('drawer address-bar wrappers keep their channels and argument order', () => {
    api.drawerOmniboxQuery('conv', 'text', { search: true, locale: 'en' })
    api.drawerOmniboxOverlay('conv', 'prepare')
    expect(invokeSpy.mock.calls).toEqual([
      ['drawer:omnibox-query', 'conv', 'text', { search: true, locale: 'en' }],
      ['drawer:omnibox-overlay', 'conv', 'prepare'],
    ])
    api.drawerNavigate('conv', 'example.com', { typed: true })
    api.drawerRemoveHistoryEntry('https://example.com/')
    api.drawerBrowserKeyboardFocus(true)
    expect(sendSpy.mock.calls).toEqual([
      ['drawer:navigate', 'conv', 'example.com', { typed: true }],
      ['drawer:history-remove', 'https://example.com/'],
      ['drawer:browser-keyboard-focus', true],
    ])
    for (const [method, channel, payload] of [
      ['onBrowserFocusUrl', 'drawer:browser-focus-url', { convId: 'conv', placement: 'slot' }],
      ['onBrowserShortcut', 'drawer:browser-shortcut', 'close-tab'],
      ['onTerminalShortcut', 'drawer:terminal-shortcut', 'create'],
    ] as const) {
      const callback = vi.fn()
      const off = api[method](callback) as () => void
      const listener = onSpy.mock.calls.at(-1)![1] as Fn
      expect(onSpy).toHaveBeenLastCalledWith(channel, listener)
      listener({}, payload)
      expect(callback).toHaveBeenCalledWith(payload)
      off()
      expect(removeListenerSpy).toHaveBeenLastCalledWith(channel, listener)
    }
  })

  it('runtime assets preserve IDs and explicit channels', () => {
    api.runtimeAssetStatus('codex-runtime')
    expect(invokeSpy).toHaveBeenLastCalledWith('runtime-assets:status', 'codex-runtime')
    api.runtimeAssetList()
    expect(invokeSpy).toHaveBeenLastCalledWith('runtime-assets:list')
    api.runtimeAssetInstall('github-copilot-runtime')
    expect(invokeSpy).toHaveBeenLastCalledWith('runtime-assets:install', 'github-copilot-runtime')
    api.runtimeAssetCancel('whisper-model')
    expect(invokeSpy).toHaveBeenLastCalledWith('runtime-assets:cancel', 'whisper-model')
    api.runtimeAssetRepair('codex-runtime')
    expect(invokeSpy).toHaveBeenLastCalledWith('runtime-assets:repair', 'codex-runtime')
    api.runtimeAssetRemove('local-ml-runtime')
    expect(invokeSpy).toHaveBeenLastCalledWith('runtime-assets:remove', 'local-ml-runtime')
    api.runtimeAssetCheckUpdate('codex-runtime')
    expect(invokeSpy).toHaveBeenLastCalledWith('runtime-assets:check-update', 'codex-runtime')
    api.runtimeAssetUpdate('codex-runtime')
    expect(invokeSpy).toHaveBeenLastCalledWith('runtime-assets:update', 'codex-runtime')
    api.runtimeAssetRollback('codex-runtime')
    expect(invokeSpy).toHaveBeenLastCalledWith('runtime-assets:rollback', 'codex-runtime')
    api.runtimeAssetSetAutoUpdate('codex-runtime', false)
    expect(invokeSpy).toHaveBeenLastCalledWith('runtime-assets:set-auto-update', 'codex-runtime', false)
  })

  it('project setup preserves channels and discriminated payloads', () => {
    const request = { operationId: '00000000-0000-4000-8000-000000000001', kind: 'open' as const, path: '/repo' }
    api.pickProjectDirectory('parent')
    api.startProjectSetup(request)
    api.cancelProjectSetup(request.operationId)
    api.resolveEmptyRemoteProjectSetup(request.operationId, 'initialize-local')
    expect(invokeSpy.mock.calls).toEqual([
      ['project-setup:pick-directory', 'parent'],
      ['project-setup:start', request],
      ['project-setup:cancel', request.operationId],
      ['project-setup:resolve-empty-remote', { operationId: request.operationId, decision: 'initialize-local' }],
    ])
  })

  it('projects folder and chat-created workspaces use their own channels', () => {
    api.getProjectsDirectory()
    api.pickProjectsDirectory()
    api.setProjectsDirectory('/srv/projects')
    api.clearProjectsDirectory()
    expect(invokeSpy.mock.calls).toEqual([
      ['project-setup:projects-directory-get'],
      ['project-setup:projects-directory-pick'],
      ['project-setup:projects-directory-set', '/srv/projects'],
      ['project-setup:projects-directory-clear'],
    ])
    for (const [method, channel] of [
      ['onProjectsDirectoryChanged', 'project-setup:projects-directory-changed'],
      ['onWorkspacesChanged', 'workspace:changed'],
      ['onWorkspaceCreationProgress', 'workspace-creation:progress'],
    ] as const) {
      const off = api[method](vi.fn()) as () => void
      const listener = onSpy.mock.calls.at(-1)![1]
      expect(onSpy).toHaveBeenLastCalledWith(channel, listener)
      off()
      expect(removeListenerSpy).toHaveBeenLastCalledWith(channel, listener)
      expect(mainText).toContain(`'${channel}'`)
    }
  })

  it('setWorkspaceDefaultBranch(ws,branch) -> workspace:set-default-branch (invoke)', () => {
    api.setWorkspaceDefaultBranch('ws', 'stage')
    expect(invokeSpy).toHaveBeenCalledWith('workspace:set-default-branch', 'ws', 'stage')
    expect(sendSpy).not.toHaveBeenCalled() // Invoke lets the UI await and handle rejection of an empty value.
  })

  it('reorderWorkspaces(ids) -> workspace:reorder', () => {
    api.reorderWorkspaces(['a', 'b'])
    expect(invokeSpy).toHaveBeenCalledWith('workspace:reorder', ['a', 'b'])
  })

  it('reorderConversations(ws,ids) -> conversation:reorder', () => {
    api.reorderConversations('ws', ['c1', 'c2'])
    expect(invokeSpy).toHaveBeenCalledWith('conversation:reorder', 'ws', ['c1', 'c2'])
  })

  it('setConversationPinned(id,pinned) -> conversation:pin in exact argument order', () => {
    api.setConversationPinned('conv-1', true)
    expect(invokeSpy).toHaveBeenCalledWith('conversation:pin', 'conv-1', true)
    api.setConversationPinned('conv-2', false)
    expect(invokeSpy).toHaveBeenLastCalledWith('conversation:pin', 'conv-2', false)
    expect(invokeSpy).toHaveBeenCalledTimes(2)
    expect(sendSpy).not.toHaveBeenCalled() // Invoke lets the UI await the canonical pin timestamp.
  })

  // Workspace groups: sensitive wrapper argument order (#218).
  it('createGroup(name) -> group:create', () => {
    api.createGroup('Backend')
    expect(invokeSpy).toHaveBeenCalledWith('group:create', 'Backend')
  })

  it('reorderGroups(ids) -> group:reorder', () => {
    api.reorderGroups(['g1', 'g2'])
    expect(invokeSpy).toHaveBeenCalledWith('group:reorder', ['g1', 'g2'])
  })

  it('moveWorkspaceToGroup(wsId,groupId,flatIds) -> group:assign in exact argument order', () => {
    api.moveWorkspaceToGroup('ws', 'g', ['a', 'b'])
    expect(invokeSpy).toHaveBeenCalledWith('group:assign', 'ws', 'g', ['a', 'b'])
  })

  it('moveWorkspaceToGroup(wsId,null,flatIds) assigns the workspace to the ungrouped list', () => {
    api.moveWorkspaceToGroup('ws', null, ['a'])
    expect(invokeSpy).toHaveBeenCalledWith('group:assign', 'ws', null, ['a'])
  })

  it('Local prepare and confirm forward the object without a raw path', () => {
    const prepare = {
      workspaceId: 'ws',
      intent: { type: 'create-from-head' as const, branch: 'feature/x' },
    }
    api.prepareLocalConversation(prepare)
    expect(invokeSpy).toHaveBeenCalledWith('conversation:local-prepare', prepare)
    api.confirmLocalConversation({ token: 'opaque' })
    expect(invokeSpy).toHaveBeenCalledWith('conversation:local-confirm', { token: 'opaque' })
  })

  it('forwards Orchestra requests and unsubscribes the exact host event listener', () => {
    const request = { rootConversationId: 'r', action: 'archive', keepConversationIds: [], discardUncommittedChanges: false }
    api.orchestraGet('r')
    api.orchestraMemberDetail('m')
    api.orchestraClosePreview('r')
    api.orchestraClose(request)
    expect(invokeSpy.mock.calls).toEqual([
      ['orchestra:get', 'r'],
      ['orchestra:member-detail', 'm'],
      ['orchestra:close-preview', 'r'],
      ['orchestra:close', request],
    ])
    const callback = vi.fn()
    const off = api.onOrchestraChanged(callback) as () => void
    expect(onSpy).toHaveBeenCalledWith('orchestra:changed', expect.any(Function))
    const listener = onSpy.mock.calls[0]![1] as (event: unknown, payload: unknown) => void
    const payload = { rootConversationIds: ['r'] }
    listener({}, payload)
    expect(callback).toHaveBeenCalledWith(payload)
    off()
    expect(removeListenerSpy).toHaveBeenCalledWith('orchestra:changed', listener)
    expect(mainText).toContain("broadcast('orchestra:changed'")
  })

  it('migration wrappers preserve payloads and static channels', () => {
    const prepare = { conversationId: 'c1', destinationBranch: 'feature/x' }
    const execute = {
      operationId: 'op',
      selectedIgnoredPaths: ['cache'],
      confirmedSensitivePaths: ['cache'],
    }
    const resolve = { operationId: 'op', action: 'rollback' as const }
    api.prepareConversationMigration(prepare)
    api.executeConversationMigration(execute)
    api.cancelConversationMigration({ operationId: 'op' })
    api.listConversationMigrationRecoveries()
    api.resolveConversationMigration(resolve)
    expect(invokeSpy.mock.calls).toEqual([
      ['conversation:migration-prepare', prepare],
      ['conversation:migration-execute', execute],
      ['conversation:migration-cancel', { operationId: 'op' }],
      ['conversation:migration-list-recoveries'],
      ['conversation:migration-resolve', resolve],
    ])
  })

  it('createSiblingConversation(args) -> conversation:createSibling preserves the argument object', () => {
    const args = { sourceConversationId: 'conv-origem' }
    api.createSiblingConversation(args)
    expect(invokeSpy).toHaveBeenCalledWith('conversation:createSibling', args)
  })

  it('getConversationBranchInfo(id) sends only the ID, without a path', () => {
    api.getConversationBranchInfo('conv-1')
    expect(invokeSpy).toHaveBeenCalledWith('conversation:branch-info', 'conv-1')
  })

  it('conversation dispatch status/retry send only the destination ID', () => {
    api.conversationDispatchStatus('conv-new')
    api.retryConversationDispatch('conv-new')
    expect(invokeSpy.mock.calls).toEqual([
      ['conversation-dispatch:status', 'conv-new'],
      ['conversation-dispatch:retry', 'conv-new'],
    ])
  })

  it('decidePlan forwards a Standard handoff unchanged for main-side validation', () => {
    const decision = {
      action: 'approve' as const,
      implementationTarget: 'standard' as const,
      standardHandoff: {
        settings: { providerId: 'claude', modelId: 'opus', reasoning: 'high', fastMode: false },
        placement: 'worktree' as const,
      },
    }
    api.decidePlan('conv-1', decision)
    expect(invokeSpy).toHaveBeenCalledWith('plan:decide', 'conv-1', decision)
  })
})

// ---------------------------------------------------------------------------
// Popup opening is fire-and-forget and uses ipcRenderer.send.
// ---------------------------------------------------------------------------
describe('preload API — popup opening uses SEND', () => {
  it('popupOpenFloating(conv,tab) forwards arguments in exact order', () => {
    api.popupOpenFloating('conv', 'notes')
    expect(sendSpy).toHaveBeenCalledWith('popup:open-floating', 'conv', 'notes')
    expect(invokeSpy).not.toHaveBeenCalled()
  })
})

// ---------------------------------------------------------------------------
// Main-to-renderer events: subscribe, return unsubscribe, and verify main emission.
// ---------------------------------------------------------------------------
describe('preload API — main-to-renderer events (ipcRenderer.on)', () => {
  it('onFleetInstanceOpenAccounts subscribes to the main event and removes its listener', () => {
    const callback = vi.fn()
    const off = api.onFleetInstanceOpenAccounts(callback) as () => void
    expect(onSpy).toHaveBeenCalledWith('fleet:instance:open-settings', expect.any(Function))
    const listener = onSpy.mock.calls[0]?.[1] as (event: unknown, section: string) => void
    listener({}, 'mcp')
    expect(callback).toHaveBeenCalledWith('mcp')
    off()
    expect(removeListenerSpy).toHaveBeenCalledWith('fleet:instance:open-settings', listener)
    expect(mainText).toContain("broadcast('fleet:instance:open-settings',")
  })
  it('onToggleDrawerShortcut registers drawer:toggle-shortcut and removes the exact listener', () => {
    const callback = vi.fn()
    const off = api.onToggleDrawerShortcut(callback) as () => void
    expect(onSpy).toHaveBeenCalledWith('drawer:toggle-shortcut', expect.any(Function))
    const listener = onSpy.mock.calls[0]?.[1] as (event: unknown, convId: string) => void
    listener({}, 'conv-1')
    expect(callback).toHaveBeenCalledWith('conv-1')
    off()
    expect(removeListenerSpy).toHaveBeenCalledWith('drawer:toggle-shortcut', listener)
  })

  it('onConversationMigrationChanged registers a static channel and removes the exact listener', () => {
    const callback = vi.fn()
    const off = api.onConversationMigrationChanged(callback) as () => void
    expect(onSpy).toHaveBeenCalledWith('conversation:migration-changed', expect.any(Function))
    const listener = onSpy.mock.calls[0]?.[1] as (event: unknown, payload: unknown) => void
    const payload = {
      operationId: 'op',
      phase: 'awaiting-validation',
      status: 'awaiting-validation',
      conversationId: 'c1',
    }
    listener({}, payload)
    expect(callback).toHaveBeenCalledWith(payload)
    off()
    expect(removeListenerSpy).toHaveBeenCalledWith('conversation:migration-changed', listener)
    expect(mainText).toContain("broadcast('conversation:migration-changed'")
  })

  it('onProjectSetupProgress registers a static channel and removes the exact listener', () => {
    const callback = vi.fn()
    const off = api.onProjectSetupProgress(callback) as () => void
    expect(onSpy).toHaveBeenCalledTimes(1)
    expect(onSpy.mock.calls[0]?.[0]).toBe('project-setup:progress')
    const registered = onSpy.mock.calls[0]?.[1]
    expect(typeof registered).toBe('function')
    off()
    expect(removeListenerSpy).toHaveBeenCalledWith('project-setup:progress', registered)
  })

  it('soundApi covers all three channels and removes its listener on cleanup', () => {
    const cb = vi.fn()
    const off = api.onSoundPlay(cb) as () => void
    expect(onSpy).toHaveBeenCalledWith('sound:play', expect.any(Function))
    const listener = onSpy.mock.calls[0]?.[1] as (event: unknown, payload: unknown) => void
    const request = {
      requestId: 'r1',
      voice: 'glass',
      volume: 0.5,
      expiresAt: Date.now() + 1000,
      data: new ArrayBuffer(1),
    }
    listener({}, request)
    expect(cb).toHaveBeenCalledWith(request)
    off()
    expect(removeListenerSpy).toHaveBeenCalledWith('sound:play', listener)

    api.setSoundRendererReady()
    expect(sendSpy).toHaveBeenCalledWith('sound:renderer-ready')
    const ack = { requestId: 'r1', status: 'started' }
    api.ackSoundPlay(ack)
    expect(sendSpy).toHaveBeenCalledWith('sound:ack', ack)
  })

  it('onConversationOpen forwards the payload and removes the exact listener', () => {
    const callback = vi.fn()
    const off = api.onConversationOpen(callback) as () => void
    expect(onSpy).toHaveBeenCalledWith('conversation:open', expect.any(Function))
    const listener = onSpy.mock.calls[0]?.[1] as (event: unknown, payload: unknown) => void
    const payload = { conversation: { id: 'conversation-1' }, focus: true }
    listener({}, payload)
    expect(callback).toHaveBeenCalledWith(payload)
    off()
    expect(removeListenerSpy).toHaveBeenCalledWith('conversation:open', listener)
  })

  it('onChatModelsCatalogChanged forwards global invalidation and removes the exact listener', () => {
    const callback = vi.fn()
    const off = api.onChatModelsCatalogChanged(callback) as () => void
    expect(onSpy).toHaveBeenCalledWith('models:catalog-changed', expect.any(Function))
    const listener = onSpy.mock.calls[0]?.[1] as (event: unknown) => void
    listener({})
    expect(callback).toHaveBeenCalledTimes(1)
    off()
    expect(removeListenerSpy).toHaveBeenCalledWith('models:catalog-changed', listener)
    expect(mainText).toContain("broadcast('models:catalog-changed')")
  })

  it('onTerminalPanelActivity registers the channel, delivers state, and removes its listener', () => {
    const callback = vi.fn()
    const off = api.onTerminalPanelActivity(callback) as () => void
    expect(onSpy).toHaveBeenCalledWith('drawer:terminal-activity', expect.any(Function))
    const listener = onSpy.mock.calls[0]?.[1] as (event: unknown, payload: unknown) => void
    const state = { convId: 'conv-terminal', fullSpeed: false }
    listener({}, state)
    expect(callback).toHaveBeenCalledWith(state)
    off()
    expect(removeListenerSpy).toHaveBeenCalledWith('drawer:terminal-activity', listener)
  })

  it('onBrowserPanelActivity registers its own channel, delivers state, and removes its listener', () => {
    const callback = vi.fn()
    const off = api.onBrowserPanelActivity(callback) as () => void
    expect(onSpy).toHaveBeenCalledWith('drawer:browser-activity', expect.any(Function))
    const listener = onSpy.mock.calls[0]?.[1] as (event: unknown, payload: unknown) => void
    listener({}, { convId: 'server-1/workspaces#conv-1', fullSpeed: true })
    listener({}, { convId: 'conv', fullSpeed: 'yes' })
    expect(callback).toHaveBeenCalledExactlyOnceWith({ convId: 'server-1/workspaces#conv-1', fullSpeed: true })
    off()
    expect(removeListenerSpy).toHaveBeenCalledWith('drawer:browser-activity', listener)
  })

  it('onComputerPanelActivity registers its own channel, delivers state, and removes its listener', () => {
    const callback = vi.fn()
    const off = api.onComputerPanelActivity(callback) as () => void
    expect(onSpy).toHaveBeenCalledWith('drawer:computer-activity', expect.any(Function))
    const listener = onSpy.mock.calls[0]?.[1] as (event: unknown, payload: unknown) => void
    listener({}, { convId: 'server-1/workspaces#conv-1', fullSpeed: true })
    listener({}, { convId: 'conv', fullSpeed: 'yes' })
    expect(callback).toHaveBeenCalledExactlyOnceWith({ convId: 'server-1/workspaces#conv-1', fullSpeed: true })
    off()
    expect(removeListenerSpy).toHaveBeenCalledWith('drawer:computer-activity', listener)
  })

  it('reads and follows the tabs of a conversation out of the drawer slot', () => {
    void api.getDrawerPlacement('conv-1')
    expect(invokeSpy).toHaveBeenLastCalledWith('drawer:placement-get', 'conv-1')
    const callback = vi.fn()
    const off = api.onDrawerPlacement(callback) as () => void
    const listener = onSpy.mock.calls.find(([channel]) => channel === 'drawer:placement')?.[1] as (
      event: unknown,
      payload: unknown
    ) => void
    listener({}, { convId: 'conv-1', outOfSlot: ['browser'] })
    expect(callback).toHaveBeenCalledWith({ convId: 'conv-1', outOfSlot: ['browser'] })
    off()
    expect(removeListenerSpy).toHaveBeenCalledWith('drawer:placement', listener)
    const labels = [{ id: 'server-1/workspaces#conv-1', name: 'Fix login', projectName: 'api' }]
    api.drawerSetRemoteConversations(labels)
    expect(sendSpy).toHaveBeenLastCalledWith('drawer:remote-conversations', labels)
  })

  it('onMemoryAutoReclaimChanged synchronizes state and removes its listener', () => {
    const callback = vi.fn()
    const off = api.onMemoryAutoReclaimChanged(callback) as () => void
    expect(onSpy).toHaveBeenCalledWith('performance:auto-reclaim-changed', expect.any(Function))
    const listener = onSpy.mock.calls[0]?.[1] as (event: unknown, payload: unknown) => void
    const state = { enabled: false }
    listener({}, state)
    expect(callback).toHaveBeenCalledWith(state)
    off()
    expect(removeListenerSpy).toHaveBeenCalledWith('performance:auto-reclaim-changed', listener)
    expect(mainText).toContain('performance:auto-reclaim-changed')
  })

  it('main emits conversation-open events in its source corpus', () => {
    expect(mainText).toContain("'conversation:open'")
  })
})

// ---------------------------------------------------------------------------
// Sidebar workspace and conversation reordering channels are registered in main (#31).
// ---------------------------------------------------------------------------
describe('channel cross-check sidebar reorder (preload -> main)', () => {
  it('workspace:reorder and conversation:reorder exist in main and preload', () => {
    expect(mainText).toMatch(/(?:ipcMain\.handle|\bmhandle)\(\s*'workspace:reorder'/)
    expect(mainText).toMatch(/(?:ipcMain\.handle|\bmhandle)\(\s*'conversation:reorder'/)
    expect(preloadText).toContain("ipcRenderer.invoke('workspace:reorder'")
    expect(preloadText).toContain("ipcRenderer.invoke('conversation:reorder'")
  })
})

// ---------------------------------------------------------------------------
// Workspace default branch uses a dedicated workspace channel (#557).
// ---------------------------------------------------------------------------
describe('channel cross-check workspace:set-default-branch (preload -> main)', () => {
  it('workspace:set-default-branch exists in main and preload', () => {
    expect(mainText).toMatch(/(?:ipcMain\.handle|\bmhandle)\(\s*'workspace:set-default-branch'/)
    expect(preloadText).toContain("ipcRenderer.invoke('workspace:set-default-branch'")
  })
})

// ---------------------------------------------------------------------------
// Sibling conversation channel is public in preload and validated in main (#322).
// ---------------------------------------------------------------------------
describe('channel cross-check conversation:createSibling (preload -> main)', () => {
  it('conversation:createSibling exists in main and preload', () => {
    expect(mainText).toMatch(/(?:ipcMain\.handle|\bmhandle)\(\s*'conversation:createSibling'/)
    expect(preloadText).toContain("ipcRenderer.invoke('conversation:createSibling'")
  })
})

// ---------------------------------------------------------------------------
// Sidebar pinning uses conversation:pin with main mhandle and preload invoke.
// ---------------------------------------------------------------------------
describe('channel cross-check conversation:pin (preload -> main)', () => {
  it('conversation:pin uses main mhandle and preload invoke', () => {
    expect(mainText).toMatch(/\bmhandle\(\s*'conversation:pin'/)
    expect(preloadText).toContain("ipcRenderer.invoke('conversation:pin'")
  })
})

// ---------------------------------------------------------------------------
// Workspace group collapse uses send; group channels match main registrations (#218).
// Group channels have their own prefix inventory.
// ---------------------------------------------------------------------------
describe('preload API — workspace groups send collapse changes (#218)', () => {
  it('setGroupCollapsed(id,b) sends group:set-collapsed without invoke', () => {
    api.setGroupCollapsed('g', true)
    expect(sendSpy).toHaveBeenCalledWith('group:set-collapsed', 'g', true)
    expect(invokeSpy).not.toHaveBeenCalled()
  })
  it('setWorkspaceCollapsed(id,b) sends workspace:set-collapsed without invoke', () => {
    api.setWorkspaceCollapsed('ws', true)
    expect(sendSpy).toHaveBeenCalledWith('workspace:set-collapsed', 'ws', true)
    expect(invokeSpy).not.toHaveBeenCalled()
  })
})

describe('channel cross-check group:* (preload -> main)', () => {
  const collect = (text: string, re: RegExp): Set<string> => {
    const out = new Set<string>()
    for (const m of text.matchAll(re)) out.add(m[1])
    return out
  }
  const mainChannels = collect(
    mainText,
    /(?:ipcMain\.(?:handle|on)|\breg\.(?:handle|on)|\bmhandle|\bmon)\(\s*'(group:[^']+)'/g
  )
  const apiChannels = collect(preloadText, /ipcRenderer\.(?:invoke|send)\(\s*'(group:[^']+)'/g)

  it('extracts group channels from both sides to verify the regex', () => {
    expect(mainChannels.size).toBeGreaterThan(0)
    expect(apiChannels.size).toBeGreaterThan(0)
  })

  it('every preload group channel is registered in main', () => {
    const missing = [...apiChannels].filter((ch) => !mainChannels.has(ch)).sort()
    expect(missing).toEqual([])
  })

  it('group channels are registered in main (#218)', () => {
    for (const ch of [
      'group:list',
      'group:create',
      'group:rename',
      'group:delete',
      'group:reorder',
      'group:assign',
      'group:set-collapsed',
    ]) {
      expect(mainChannels.has(ch)).toBe(true)
    }
  })

  it('workspace:set-collapsed exists in main and preload as a send pair', () => {
    expect(mainText).toMatch(/(?:ipcMain\.on|\bmon)\(\s*'workspace:set-collapsed'/)
    expect(preloadText).toContain("ipcRenderer.send('workspace:set-collapsed'")
  })
})

// ---------------------------------------------------------------------------
// CLI detection and settings wrappers match main registrations (#132).
// Check settings and runtime prefixes separately.
// ---------------------------------------------------------------------------
describe('preload API — Chat settings wrappers', () => {
  it('preserves background compaction config and retry payloads', () => {
    const config = {
      enabled: true,
      intervalTokens: 100_000,
      selection: {
        providerId: 'provider-1',
        modelId: 'model-1',
        effort: 'off',
        fastMode: false,
      },
    }
    api.chatSetBackgroundCompaction(config)
    expect(invokeSpy).toHaveBeenLastCalledWith('chat:background-compaction:set', config)

    api.chatRetryBackgroundCompaction('conversation-1')
    expect(invokeSpy).toHaveBeenLastCalledWith('chat:background-compaction:retry', 'conversation-1')
  })

  it('forwards Design mode through the existing chat mode IPC channel', () => {
    api.chatSetMode('conversation-design', 'design')
    expect(invokeSpy).toHaveBeenCalledWith('chat:set-mode', 'conversation-design', 'design')
    api.chatGetMode('conversation-design')
    expect(invokeSpy).toHaveBeenCalledWith('chat:get-mode', 'conversation-design')
  })

  it('setDrawerShortcut(binding) -> settings:drawer-shortcut-set (send)', () => {
    const binding = { key: 'd', mods: ['meta', 'control'] as Array<'meta' | 'control'> }
    api.setDrawerShortcut(binding)
    expect(sendSpy).toHaveBeenCalledWith('settings:drawer-shortcut-set', binding)
    expect(invokeSpy).not.toHaveBeenCalled()
  })

  it('setOpenFolderShortcut(binding) -> settings:open-folder-shortcut-set (send)', () => {
    const binding = { key: 'o', mods: ['meta', 'control'] as Array<'meta' | 'control'> }
    api.setOpenFolderShortcut(binding)
    expect(sendSpy).toHaveBeenCalledWith('settings:open-folder-shortcut-set', binding)
    api.setOpenFolderShortcut(null)
    expect(sendSpy).toHaveBeenCalledWith('settings:open-folder-shortcut-set', null)
    expect(invokeSpy).not.toHaveBeenCalled()
  })

  it('getDefaultPermissionMode -> chat:default-permission-mode-get (invoke)', () => {
    api.getDefaultPermissionMode()
    expect(invokeSpy).toHaveBeenCalledWith('chat:default-permission-mode-get')
  })
  it('setDefaultPermissionMode -> chat:default-permission-mode-set (send)', () => {
    api.setDefaultPermissionMode('ask')
    expect(sendSpy).toHaveBeenCalledWith('chat:default-permission-mode-set', 'ask')
    expect(invokeSpy).not.toHaveBeenCalled()
  })
  it('getConfirmConversationDispatch -> chat:confirm-conversation-dispatch-get (invoke)', () => {
    api.getConfirmConversationDispatch()
    expect(invokeSpy).toHaveBeenCalledWith('chat:confirm-conversation-dispatch-get')
  })
  it('setConfirmConversationDispatch -> chat:confirm-conversation-dispatch-set (send)', () => {
    api.setConfirmConversationDispatch(false)
    expect(sendSpy).toHaveBeenCalledWith('chat:confirm-conversation-dispatch-set', false)
    expect(invokeSpy).not.toHaveBeenCalled()
  })
  it('getMaestroWorkerAlerts -> chat:maestro-worker-alerts-get (invoke)', () => {
    api.getMaestroWorkerAlerts()
    expect(invokeSpy).toHaveBeenCalledWith('chat:maestro-worker-alerts-get')
  })
  it('setMaestroWorkerAlerts -> chat:maestro-worker-alerts-set (send)', () => {
    api.setMaestroWorkerAlerts(true)
    expect(sendSpy).toHaveBeenCalledWith('chat:maestro-worker-alerts-set', true)
    expect(invokeSpy).not.toHaveBeenCalled()
  })

  it('getOnboardingDone -> settings:onboarding-get (invoke) [#145]', () => {
    api.getOnboardingDone()
    expect(invokeSpy).toHaveBeenCalledWith('settings:onboarding-get')
  })
  it('setOnboardingDone(b) sends settings:onboarding-set without invoke (#145)', () => {
    api.setOnboardingDone(true)
    expect(sendSpy).toHaveBeenCalledWith('settings:onboarding-set', true)
    expect(invokeSpy).not.toHaveBeenCalled()
  })

  it('onPtyData subscribes in main and unsubscribe closes the paired subscription', () => {
    const off = api.onPtyData('agent-1', () => {})
    expect(onSpy).toHaveBeenCalledWith('pty:data:agent-1', expect.any(Function))
    expect(sendSpy).toHaveBeenCalledWith('pty:subscribe', 'agent-1')

    ;(off as () => void)()
    expect(removeListenerSpy).toHaveBeenCalledWith('pty:data:agent-1', expect.any(Function))
    expect(sendSpy).toHaveBeenCalledWith('pty:unsubscribe', 'agent-1')
  })
  it('onPtyData unwraps generation and sequence while supporting string payloads', () => {
    const cb = vi.fn()
    api.onPtyData('agent-2', cb)
    const registration = onSpy.mock.calls.find((args) => args[0] === 'pty:data:agent-2')
    const listener = registration?.[1] as ((_event: unknown, payload: unknown) => void) | undefined
    listener?.({}, { data: 'chunk', generation: 4, sequence: 9 })
    listener?.({}, 'legacy')

    expect(cb).toHaveBeenNthCalledWith(1, 'chunk', { generation: 4, sequence: 9 })
    expect(cb).toHaveBeenNthCalledWith(2, 'legacy')
  })
  it('onChatStream/onChatPermission subscribe by conversation; each unsubscribe releases one reference', () => {
    const offStream = api.onChatStream('chat-1', () => {}) as () => void
    const offPermission = api.onChatPermission('chat-1', () => {}) as () => void

    expect(sendSpy).toHaveBeenNthCalledWith(1, 'chat:subscribe', 'chat-1')
    expect(sendSpy).toHaveBeenNthCalledWith(2, 'chat:subscribe', 'chat-1')

    offStream()
    expect(sendSpy).toHaveBeenNthCalledWith(3, 'chat:unsubscribe', 'chat-1')
    offStream()
    expect(sendSpy).toHaveBeenCalledTimes(3)

    offPermission()
    expect(sendSpy).toHaveBeenNthCalledWith(4, 'chat:unsubscribe', 'chat-1')
  })
  it('onChatSubagentSession shares the conversation subscription reference', () => {
    const callback = vi.fn()
    const off = api.onChatSubagentSession('chat-child', callback) as () => void
    expect(onSpy).toHaveBeenCalledWith('chat:subagent-session:chat-child', expect.any(Function))
    expect(sendSpy).toHaveBeenCalledWith('chat:subscribe', 'chat-child')
    const listener = onSpy.mock.calls.find((args) => args[0] === 'chat:subagent-session:chat-child')?.[1] as (
      event: unknown,
      payload: unknown
    ) => void
    listener({}, { conversationId: 'chat-child', sessionId: 'subagent-1', revision: 3 })
    expect(callback).toHaveBeenCalledWith({ conversationId: 'chat-child', sessionId: 'subagent-1', revision: 3 })
    off()
    expect(sendSpy).toHaveBeenCalledWith('chat:unsubscribe', 'chat-child')
  })
})

describe('channel cross-check settings:* (preload -> main)', () => {
  const collect = (text: string, re: RegExp): Set<string> => {
    const out = new Set<string>()
    for (const m of text.matchAll(re)) out.add(m[1])
    return out
  }
  const mainChannels = collect(
    mainText,
    /(?:ipcMain\.(?:handle|on)|\breg\.(?:handle|on)|\bmhandle|\bmon)\(\s*'((?:settings|telemetry):[^']+)'/g
  )
  const apiChannels = collect(preloadText, /ipcRenderer\.(?:invoke|send)\(\s*'((?:settings|telemetry):[^']+)'/g)

  it('extracts CLI and settings channels from both sides to verify the regex', () => {
    expect(mainChannels.size).toBeGreaterThan(0)
    expect(apiChannels.size).toBeGreaterThan(0)
  })

  it('every preload CLI and settings channel is registered in main', () => {
    const missing = [...apiChannels].filter((ch) => !mainChannels.has(ch)).sort()
    expect(missing).toEqual([])
  })

  it('onboarding channels are registered in main (#145)', () => {
    for (const ch of ['settings:onboarding-get', 'settings:onboarding-set']) {
      expect(mainChannels.has(ch)).toBe(true)
    }
  })
})

// ---------------------------------------------------------------------------
// Local ownership: export, inspect, and reset the application data on this device.
describe('preload local data API', () => {
  it.each([
    ['exportData', 'data:export'],
    ['getLocalDataSummary', 'data:local-summary'],
    ['resetLocalData', 'data:reset'],
  ])('%s invokes %s without account credentials', (method, channel) => {
    api[method]()
    expect(invokeSpy).toHaveBeenCalledWith(channel)
    expect(sendSpy).not.toHaveBeenCalled()
    expect(mainText).toContain(`'${channel}'`)
  })

  // `update:` is excluded from the removed list: the in-app updater reads public GitHub Releases and
  // carries no hosted account, license or telemetry surface.
  it('does not expose hosted account, cloud, or telemetry methods', () => {
    for (const method of [
      'login',
      'logout',
      'getLicenseState',
      'getDeviceId',
      'onLicenseChanged',
      'onSessionRevoked',
      'acceptLegal',
      'refreshLegalStatus',
      'deleteAccount',
      'reactivateAccount',
      'accountLocalDataSummary',
      'getTelemetryEnabled',
      'setTelemetryEnabled',
      'trackFeature',
      'notifySessionStarted',
      'getCrashReportingEnabled',
      'setCrashReportingEnabled',
      'getFeedbackDiagnostic',
      'submitFeedback',
    ])
      expect(api).not.toHaveProperty(method)
    expect(Object.keys(api).filter((key) => /^cloud/i.test(key))).toEqual([])
    const removedChannels = [...collectFirstCapture(preloadText, PRELOAD_API_CHANNEL_RE)].filter((channel) =>
      /^(auth|license|legal|account|cloud-project|cloud-runner|telemetry|feedback):/.test(channel)
    )
    expect(removedChannels).toEqual([])
  })
})

// Review merge conflict resolution uses invoke and sender validation (#321).
// The mutation must use mhandle sender validation rather than a read-only ipcMain.handle.
// ---------------------------------------------------------------------------
describe('preload API — merge conflict resolution (#321)', () => {
  it('resolveConflicts(convId,opts) -> review:resolve-conflicts in exact argument order (invoke)', () => {
    api.resolveConflicts('c1', { providerId: 'builtin_codex_subscription', modelId: 'gpt-5.5', reasoning: 'high' })
    expect(invokeSpy).toHaveBeenCalledWith('review:resolve-conflicts', 'c1', {
      providerId: 'builtin_codex_subscription',
      modelId: 'gpt-5.5',
      reasoning: 'high',
    })
  })

  it('getReview(convId) -> review:get (invoke)', () => {
    api.getReview('c1')
    expect(invokeSpy).toHaveBeenCalledWith('review:get', 'c1')
  })

  it('review:resolve-conflicts uses mhandle with guardHandle, not ipcMain.handle', () => {
    // AI worktree writes require sender allowlist validation.
    expect(mainText).toMatch(/\bmhandle\(\s*'review:resolve-conflicts'/)
    expect(mainText).not.toMatch(/ipcMain\.handle\(\s*'review:resolve-conflicts'/)
    // Read-only review:get retains its ipcMain.handle registration.
    expect(mainText).toMatch(/(?:ipcMain\.handle|\breg\.handle)\(\s*'review:get'/)
  })
})

// ---------------------------------------------------------------------------
// Chat history pagination wrappers match registrations throughout main (#559).
// Chat channels may be registered in any main module.
// Registrations must follow the canonical forms inventoried below.
// ---------------------------------------------------------------------------
describe('preload API — chat pagination (#559)', () => {
  it('routes the shared subscription authentication lifecycle for each provider', () => {
    api.chatSubscriptionStatus('codex-subscription', true)
    expect(invokeSpy).toHaveBeenLastCalledWith('chat:codex-subscription:status', { refresh: true })
    api.chatSubscriptionLogin('codex-subscription')
    expect(invokeSpy).toHaveBeenLastCalledWith('chat:codex-subscription:login')
    api.chatSubscriptionLogout('codex-subscription')
    expect(invokeSpy).toHaveBeenLastCalledWith('chat:codex-subscription:logout')

    api.chatSubscriptionStatus('github-copilot-subscription', false)
    expect(invokeSpy).toHaveBeenLastCalledWith('chat:github-copilot-subscription:status', { refresh: false })
    api.chatSubscriptionLogin('github-copilot-subscription')
    expect(invokeSpy).toHaveBeenLastCalledWith('chat:github-copilot-subscription:login')
    api.chatSubscriptionLogout('github-copilot-subscription')
    expect(invokeSpy).toHaveBeenLastCalledWith('chat:github-copilot-subscription:logout')

    api.chatSubscriptionStatus('cursor-subscription', true, 'work')
    expect(invokeSpy).toHaveBeenLastCalledWith('chat:cursor-subscription:status', { refresh: true, accountId: 'work' })
    api.chatSubscriptionLogin('cursor-subscription', 'work')
    expect(invokeSpy).toHaveBeenLastCalledWith('chat:cursor-subscription:login', { accountId: 'work' })
    api.chatSubscriptionLogout('cursor-subscription', 'work')
    expect(invokeSpy).toHaveBeenLastCalledWith('chat:cursor-subscription:logout', { accountId: 'work' })
    api.chatSubscriptionLogin('cursor-subscription')
    expect(invokeSpy).toHaveBeenLastCalledWith('chat:cursor-subscription:login')

    api.chatSubscriptionStatus('claude-subscription', true)
    expect(invokeSpy).toHaveBeenLastCalledWith('chat:claude-subscription:status', { refresh: true })
    api.chatSubscriptionLogin('claude-subscription')
    expect(invokeSpy).toHaveBeenLastCalledWith('chat:claude-subscription:login')
    api.chatSubscriptionLogout('claude-subscription')
    expect(invokeSpy).toHaveBeenLastCalledWith('chat:claude-subscription:logout')
    api.chatClaudeSubscriptionSubmitCode('code#state')
    expect(invokeSpy).toHaveBeenLastCalledWith('chat:claude-subscription:submit-code', { code: 'code#state' })
    api.chatClaudeSubscriptionSubmitCode('code#state', 'work')
    expect(invokeSpy).toHaveBeenLastCalledWith('chat:claude-subscription:submit-code', {
      code: 'code#state',
      accountId: 'work',
    })

    api.chatSubscriptionStatus('antigravity-subscription', true)
    expect(invokeSpy).toHaveBeenLastCalledWith('chat:antigravity-subscription:status', { refresh: true })
    api.chatSubscriptionLogin('antigravity-subscription')
    expect(invokeSpy).toHaveBeenLastCalledWith('chat:antigravity-subscription:login')
    api.chatSubscriptionLogout('antigravity-subscription')
    expect(invokeSpy).toHaveBeenLastCalledWith('chat:antigravity-subscription:logout')
    api.chatAntigravitySubscriptionSubmitCode('4/0A-google-code')
    expect(invokeSpy).toHaveBeenLastCalledWith('chat:antigravity-subscription:submit-code', {
      code: '4/0A-google-code',
    })
    api.chatAntigravitySubscriptionSubmitCode(
      'https://antigravity.google/oauth-callback?code=4/0A-google-code&state=s',
      'work'
    )
    expect(invokeSpy).toHaveBeenLastCalledWith('chat:antigravity-subscription:submit-code', {
      code: 'https://antigravity.google/oauth-callback?code=4/0A-google-code&state=s',
      accountId: 'work',
    })
  })

  it('preserves provider, force, and accountId in official subscription usage snapshots', () => {
    api.chatSubscriptionUsage('codex-subscription', false)
    expect(invokeSpy).toHaveBeenLastCalledWith('chat:subscription-usage', {
      providerKind: 'codex-subscription',
      force: false,
    })

    api.chatSubscriptionUsage('claude-subscription', true, 'acc_work')
    expect(invokeSpy).toHaveBeenLastCalledWith('chat:subscription-usage', {
      providerKind: 'claude-subscription',
      force: true,
      accountId: 'acc_work',
    })
  })

  it('exposes the Codex Subscription authentication lifecycle on dedicated channels', () => {
    api.chatCodexSubscriptionStatus(true)
    expect(invokeSpy).toHaveBeenCalledWith('chat:codex-subscription:status', { refresh: true })

    api.chatCodexSubscriptionLogin()
    expect(invokeSpy).toHaveBeenCalledWith('chat:codex-subscription:login')

    api.chatCodexSubscriptionLogout()
    expect(invokeSpy).toHaveBeenCalledWith('chat:codex-subscription:logout')
  })

  it('subscribes to Codex Subscription authentication changes and returns unsubscribe', () => {
    const callback = vi.fn()
    const status = { state: 'signed-in', authenticated: true, email: 'dev@example.com' }
    const off = api.onChatCodexSubscriptionStatus(callback) as () => void
    expect(onSpy).toHaveBeenCalledTimes(1)
    expect(onSpy.mock.calls[0]?.[0]).toBe('chat:codex-subscription:auth-changed')

    const listener = onSpy.mock.calls[0]?.[1] as (...args: unknown[]) => void
    listener({}, status)
    expect(callback).toHaveBeenCalledWith(status)

    off()
    expect(removeListenerSpy).toHaveBeenCalledWith('chat:codex-subscription:auth-changed', listener)
  })

  it('subscribes to GitHub Copilot authentication changes and returns unsubscribe', () => {
    const callback = vi.fn()
    const status = { state: 'signing-in', authenticated: false, username: 'octocat' }
    const off = api.onChatSubscriptionStatus('github-copilot-subscription', callback) as () => void
    expect(onSpy).toHaveBeenCalledTimes(1)
    expect(onSpy.mock.calls[0]?.[0]).toBe('chat:github-copilot-subscription:auth-changed')

    const listener = onSpy.mock.calls[0]?.[1] as (...args: unknown[]) => void
    listener({}, status)
    expect(callback).toHaveBeenCalledWith(status)

    off()
    expect(removeListenerSpy).toHaveBeenCalledWith('chat:github-copilot-subscription:auth-changed', listener)
  })

  it('subscribes to Claude authentication changes and returns unsubscribe', () => {
    const callback = vi.fn()
    const status = { state: 'signed-in', authenticated: true, email: 'dev@example.com', planType: 'max' }
    const off = api.onChatSubscriptionStatus('claude-subscription', callback) as () => void
    expect(onSpy).toHaveBeenCalledTimes(1)
    expect(onSpy.mock.calls[0]?.[0]).toBe('chat:claude-subscription:auth-changed')

    const listener = onSpy.mock.calls[0]?.[1] as (...args: unknown[]) => void
    listener({}, status)
    expect(callback).toHaveBeenCalledWith(status)

    off()
    expect(removeListenerSpy).toHaveBeenCalledWith('chat:claude-subscription:auth-changed', listener)
  })

  it('subscribes to Cursor authentication changes and returns unsubscribe', () => {
    const callback = vi.fn()
    const status = { state: 'signed-in', authenticated: true, email: 'dev@example.com', planType: 'max' }
    const off = api.onChatSubscriptionStatus('cursor-subscription', callback) as () => void
    expect(onSpy).toHaveBeenCalledTimes(1)
    expect(onSpy.mock.calls[0]?.[0]).toBe('chat:cursor-subscription:auth-changed')

    const listener = onSpy.mock.calls[0]?.[1] as (...args: unknown[]) => void
    listener({}, status)
    expect(callback).toHaveBeenCalledWith(status)

    off()
    expect(removeListenerSpy).toHaveBeenCalledWith('chat:cursor-subscription:auth-changed', listener)
  })

  it('chatSetAppToolGroup(group, enabled) -> chat:set-app-tool-group preserves both arguments', () => {
    api.chatSetAppToolGroup('debug', false)
    expect(invokeSpy).toHaveBeenCalledWith('chat:set-app-tool-group', 'debug', false)
  })

  it('chatSetConvTools(id, patch) -> chat:set-conv-tools forwards app-tool group overrides', () => {
    api.chatSetConvTools('conversation-1', { appGroups: { browser: false } })
    expect(invokeSpy).toHaveBeenCalledWith('chat:set-conv-tools', 'conversation-1', { appGroups: { browser: false } })
  })

  it('chatSetBashFilters(enabled) -> chat:set-bash-filters preserves the boolean', () => {
    api.chatSetBashFilters(false)
    expect(invokeSpy).toHaveBeenCalledWith('chat:set-bash-filters', false)
  })

  it('chatSetOpenAIHarness(enabled) -> chat:set-openai-harness preserves the boolean', () => {
    api.chatSetOpenAIHarness(false)
    expect(invokeSpy).toHaveBeenCalledWith('chat:set-openai-harness', false)
  })

  it('exposes Astra kill switch and active-turn controls without remote identifiers', () => {
    api.chatSetAstraHarness(false)
    expect(invokeSpy).toHaveBeenLastCalledWith('chat:set-astra-harness', false)
    api.chatSteer('conversation-1', 'also verify lint', 'client-message-1')
    expect(invokeSpy).toHaveBeenLastCalledWith('chat:steer', 'conversation-1', 'also verify lint', 'client-message-1')
    api.chatUpdateLiveReasoning('conversation-1', 'ultra')
    expect(invokeSpy).toHaveBeenLastCalledWith('chat:update-live-reasoning', 'conversation-1', 'ultra')
  })

  it('subagent profiles preserve channels and argument order', () => {
    const rules = { version: 1, default: [{ providerId: 'p', modelId: 'm', effort: 'high' }] }
    api.chatSubagentProfilesSetGlobal(rules)
    expect(invokeSpy).toHaveBeenLastCalledWith('chat:subagent-profiles:set-global', rules)
    api.chatSubagentProfilesGetConversation('c1')
    expect(invokeSpy).toHaveBeenLastCalledWith('chat:subagent-profiles:get-conversation', 'c1')
    api.chatSubagentProfilesSetConversation('c1', rules)
    expect(invokeSpy).toHaveBeenLastCalledWith('chat:subagent-profiles:set-conversation', 'c1', rules)
    api.chatSubagentProfilesSetConversationEnabled('c1', false)
    expect(invokeSpy).toHaveBeenLastCalledWith('chat:subagent-profiles:set-conversation-enabled', 'c1', false)
    api.chatSubagentsSetConversationEnabled('c1', false)
    expect(invokeSpy).toHaveBeenLastCalledWith('chat:subagents:set-conversation-enabled', 'c1', false)
    api.chatSubagentProfilesCatalog('c1')
    expect(invokeSpy).toHaveBeenLastCalledWith('chat:subagent-profiles:catalog', 'c1')
    api.chatSubagentProfilesModelCatalog('p')
    expect(invokeSpy).toHaveBeenLastCalledWith('chat:subagent-profiles:model-catalog', 'p')
    api.chatSubagentProfilesModelMeta('p', 'm')
    expect(invokeSpy).toHaveBeenLastCalledWith('chat:subagent-profiles:model-meta', 'p', 'm')
  })

  it('forwards Agent Pool routing reads and explicit choices for the selected chat', () => {
    api.chatPoolRoutingGet('c1')
    expect(invokeSpy).toHaveBeenLastCalledWith('chat:pool-routing:get', 'c1')
    api.chatPoolRoutingSet('c1', false)
    expect(invokeSpy).toHaveBeenLastCalledWith('chat:pool-routing:set', 'c1', false)
    api.chatPoolRoutingSet('c1', true, 'builtin:fast')
    expect(invokeSpy).toHaveBeenLastCalledWith('chat:pool-routing:set', 'c1', true, 'builtin:fast')
  })

  it('Maestro decisions list, answer and follow what waits for the person', () => {
    api.chatMaestroDecisions('c1')
    expect(invokeSpy).toHaveBeenLastCalledWith('chat:maestro:decisions:list', 'c1')
    api.chatMaestroOpenDecisions()
    expect(invokeSpy).toHaveBeenLastCalledWith('chat:maestro:decisions:open')
    const input = { conversationId: 'c1', decisionId: 'd1', revision: 2, answer: { kind: 'delegate' } }
    api.chatMaestroDecisionAnswer(input)
    expect(invokeSpy).toHaveBeenLastCalledWith('chat:maestro:decision:answer', input)
    const off = api.onMaestroDecisionsChanged(vi.fn()) as () => void
    expect(onSpy).toHaveBeenLastCalledWith('maestro:decisions-changed', expect.any(Function))
    off()
    expect(removeListenerSpy).toHaveBeenLastCalledWith('maestro:decisions-changed', onSpy.mock.calls.at(-1)?.[1])
  })

  it('Maestro configuration preserves global and conversation scope and argument order', () => {
    const config = {
      version: 1,
      strategy: 'balanced',
      pool: [],
    } as any
    api.chatMaestroGetGlobal()
    expect(invokeSpy).toHaveBeenLastCalledWith('chat:maestro:get-global')
    api.chatMaestroSetGlobal(config)
    expect(invokeSpy).toHaveBeenLastCalledWith('chat:maestro:set-global', config)
    api.chatMaestroGetConversation('c1')
    expect(invokeSpy).toHaveBeenLastCalledWith('chat:maestro:get-conversation', 'c1')
    api.chatMaestroSetConversation('c1', config)
    expect(invokeSpy).toHaveBeenLastCalledWith('chat:maestro:set-conversation', 'c1', config)
    api.chatMaestroConvertToStandard('c1')
    expect(invokeSpy).toHaveBeenLastCalledWith('chat:maestro:convert-to-standard', 'c1')
    api.chatStandardConvertToMaestro('c1')
    expect(invokeSpy).toHaveBeenLastCalledWith('chat:standard:convert-to-maestro', 'c1')

    const orchestrator = { providerId: 'p', modelId: 'm', reasoning: 'high', fastMode: true }
    const input = { name: 'Premium', config, orchestrator }
    api.chatMaestroStrategyProfilesList()
    expect(invokeSpy).toHaveBeenLastCalledWith('chat:maestro:strategy-profiles:list')
    api.chatMaestroStrategyProfilesCreate(input)
    expect(invokeSpy).toHaveBeenLastCalledWith('chat:maestro:strategy-profiles:create', input)
    api.chatMaestroStrategyProfilesUpdate('profile-1', input)
    expect(invokeSpy).toHaveBeenLastCalledWith('chat:maestro:strategy-profiles:update', 'profile-1', input)
    api.chatMaestroStrategyProfilesDelete('profile-1')
    expect(invokeSpy).toHaveBeenLastCalledWith('chat:maestro:strategy-profiles:delete', 'profile-1')
  })

  it('Maestro configurator preserves profile, draft, hash, and turn lifecycle', () => {
    const profile = { providerId: 'p', modelId: 'm', effort: 'high', fastMode: true }
    const draft = { version: 1, strategy: 'balanced', pool: [] } as any
    api.chatMaestroConfiguratorState()
    expect(invokeSpy).toHaveBeenLastCalledWith('chat:maestro-configurator:state')
    api.chatMaestroConfiguratorSetProfile(profile)
    expect(invokeSpy).toHaveBeenLastCalledWith('chat:maestro-configurator:set-profile', profile)
    api.chatMaestroConfiguratorSend({ text: 'configure', draft, baseHash: 'hash-1' })
    expect(invokeSpy).toHaveBeenLastCalledWith('chat:maestro-configurator:send', {
      text: 'configure',
      draft,
      baseHash: 'hash-1',
    })
    api.chatMaestroConfiguratorCancel('turn-1')
    expect(invokeSpy).toHaveBeenLastCalledWith('chat:maestro-configurator:cancel', 'turn-1')
    api.chatMaestroConfiguratorReset()
    expect(invokeSpy).toHaveBeenLastCalledWith('chat:maestro-configurator:reset')
    const event = { kind: 'proposal-applied', proposalId: 'proposal-1' } as const
    api.chatMaestroConfiguratorRecordEvent(event)
    expect(invokeSpy).toHaveBeenLastCalledWith('chat:maestro-configurator:record-event', event)
  })

  it('keeps the Settings Maestro draft session on dedicated channels', () => {
    const session = {
      profileId: 'global',
      profileName: '',
      draft: { version: 1, strategy: 'balanced', pool: [] } as any,
      orchestrator: null,
      savedHash: 'maestro-v1-00000000',
    }
    api.chatMaestroSettingsDraftGet()
    expect(invokeSpy).toHaveBeenLastCalledWith('chat:maestro:settings-draft:get')
    api.chatMaestroSettingsDraftSet(session)
    expect(invokeSpy).toHaveBeenLastCalledWith('chat:maestro:settings-draft:set', session)
    api.chatMaestroSettingsDraftClear()
    expect(invokeSpy).toHaveBeenLastCalledWith('chat:maestro:settings-draft:clear')
  })

  it('exposes the per-conversation Fast preference on dedicated channels', () => {
    api.chatGetFastMode('c1')
    expect(invokeSpy).toHaveBeenCalledWith('chat:get-fast-mode', 'c1')

    api.chatSetFastMode('c1', false)
    expect(invokeSpy).toHaveBeenCalledWith('chat:set-fast-mode', 'c1', false)
  })

  it('passes on only well-formed requests of a workspaces host to open an artifact', () => {
    const callback = vi.fn()
    const off = api.onChatArtifactOpen(callback) as () => void
    const [channel, listener] = onSpy.mock.calls.at(-1) as [string, (...args: unknown[]) => void]
    expect(channel).toBe('chat:artifact-open')
    const request = { conversationId: 'conv-remote', artifactId: 'A'.repeat(22), version: 2 }
    listener({}, request)
    expect(callback).toHaveBeenCalledExactlyOnceWith(request)
    for (const malformed of [
      null,
      { ...request, artifactId: '../a' },
      { ...request, version: 0 },
      { ...request, conversationId: '' },
    ])
      listener({}, malformed)
    expect(callback).toHaveBeenCalledTimes(1)
    off()
    expect(removeListenerSpy).toHaveBeenCalledWith(channel, listener)
  })

  it('chatHistoryPage(convId,opts) -> chat:history:page in exact argument order (invoke)', () => {
    api.chatHistoryPage('c1', { beforeSeq: 42, limit: 50 })
    expect(invokeSpy).toHaveBeenCalledWith('chat:history:page', 'c1', { beforeSeq: 42, limit: 50 })
  })
  it('chatHistoryPage(convId) invokes chat:history:page with undefined options', () => {
    api.chatHistoryPage('c1')
    expect(invokeSpy).toHaveBeenCalledWith('chat:history:page', 'c1', undefined)
  })
  it('chatHistoryStats(convId) -> chat:history:stats (invoke)', () => {
    api.chatHistoryStats('c1')
    expect(invokeSpy).toHaveBeenCalledWith('chat:history:stats', 'c1')
  })
  it('child sessions preserve channels, parent identity, and pagination', () => {
    api.chatSubagentSessions('c1', { parentMessageId: 'm1', origin: 'delegate', limit: 20 })
    expect(invokeSpy).toHaveBeenCalledWith('chat:subagents:list', 'c1', {
      parentMessageId: 'm1',
      origin: 'delegate',
      limit: 20,
    })
    api.chatSubagentResolve('c1', 'm1', 'call-1')
    expect(invokeSpy).toHaveBeenCalledWith('chat:subagent:resolve', {
      conversationId: 'c1',
      parentMessageId: 'm1',
      toolCallId: 'call-1',
    })
    api.chatSubagentTranscript('c1', 'subagent-1', { limit: 100 })
    expect(invokeSpy).toHaveBeenCalledWith('chat:subagent:transcript', 'c1', 'subagent-1', { limit: 100 })
  })
  it('chatRuntime(convId) -> chat:runtime (invoke)', () => {
    api.chatRuntime('c1')
    expect(invokeSpy).toHaveBeenCalledWith('chat:runtime', 'c1')
  })
  it('exposes paginated history only, without the legacy chatHistory API', () => {
    expect((api as Record<string, unknown>).chatHistory).toBeUndefined()
  })
  it('chatSearchMessages(convId,query) -> chat:search (invoke) [#559]', () => {
    api.chatSearchMessages('c1', 'term')
    expect(invokeSpy).toHaveBeenCalledWith('chat:search', 'c1', 'term')
  })

  it('MCP sign-in wrappers name the host and the server', () => {
    api.chatMcpOAuthConnect('direct/host', 'mcp_1')
    expect(invokeSpy).toHaveBeenLastCalledWith('mcp-oauth:connect', 'direct/host', 'mcp_1', undefined)
    api.chatMcpOAuthConnect('local', 'mcp_1', { accountId: 'acc_000000000001', label: 'Work' })
    expect(invokeSpy).toHaveBeenLastCalledWith('mcp-oauth:connect', 'local', 'mcp_1', {
      accountId: 'acc_000000000001',
      label: 'Work',
    })
    api.chatMcpOAuthCancel('local', 'plg_1')
    expect(invokeSpy).toHaveBeenLastCalledWith('mcp-oauth:cancel', 'local', 'plg_1')
    api.chatMcpOAuthForget('mcp_1')
    expect(invokeSpy).toHaveBeenLastCalledWith('chat:mcp-oauth:forget', 'mcp_1', undefined)
    api.chatMcpOAuthForget('mcp_1', 'acc_000000000001')
    expect(invokeSpy).toHaveBeenLastCalledWith('chat:mcp-oauth:forget', 'mcp_1', 'acc_000000000001')
    api.chatMcpOAuthPatchAccount('mcp_1', 'acc_000000000001', { label: 'Work' })
    expect(invokeSpy).toHaveBeenLastCalledWith('chat:mcp-oauth:patch-account', 'mcp_1', 'acc_000000000001', {
      label: 'Work',
    })
    // The own client goes to the host; nothing returns the secret.
    api.chatMcpOAuthSetClient('mcp_1', { clientId: 'own', clientSecret: 'synthetic' })
    expect(invokeSpy).toHaveBeenLastCalledWith('chat:mcp-oauth:set-client', 'mcp_1', {
      clientId: 'own',
      clientSecret: 'synthetic',
    })
    api.chatMcpOAuthSetClient('mcp_1', null)
    expect(invokeSpy).toHaveBeenLastCalledWith('chat:mcp-oauth:set-client', 'mcp_1', null)
  })

  it('plugin wrappers preserve channels and pass a single payload', () => {
    const plugin = { marketplaceId: 'm1', name: 'p1' }
    const cases: Array<[string, unknown, string]> = [
      ['pluginsCatalog', 'm1', 'chat:plugins:catalog'],
      ['pluginsInspect', plugin, 'chat:plugins:inspect'],
      ['pluginsLogo', plugin, 'chat:plugins:logo'],
      ['pluginsMarketplaceAdd', { url: 'https://example.invalid/m.git' }, 'chat:plugins:marketplace-add'],
      ['pluginsMarketplaceRefresh', 'm1', 'chat:plugins:marketplace-refresh'],
      ['pluginsMarketplaceRemove', { id: 'm1', uninstall: false }, 'chat:plugins:marketplace-remove'],
      ['pluginsUpdate', { key: 'p1@m1' }, 'chat:plugins:update'],
      ['pluginsSetEnabled', { key: 'p1@m1', enabled: true }, 'chat:plugins:set-enabled'],
      ['pluginsSetInputs', { key: 'p1@m1', values: { TOKEN: null } }, 'chat:plugins:set-inputs'],
      ['pluginsSetHooks', { key: 'p1@m1', enabled: true, consent: true }, 'chat:plugins:set-hooks'],
      ['pluginsUninstall', { key: 'p1@m1', deleteData: true }, 'chat:plugins:uninstall'],
    ]
    for (const [method, payload, channel] of cases) {
      api[method](payload)
      expect(invokeSpy).toHaveBeenLastCalledWith(channel, payload)
    }
    api.pluginsState()
    expect(invokeSpy).toHaveBeenLastCalledWith('chat:plugins:state')
  })

  it('skill groups and selections preserve channels and argument order', () => {
    api.chatSkillsState('c1')
    expect(invokeSpy).toHaveBeenLastCalledWith('chat:skills:state', 'c1')
    api.chatSkillGroups()
    expect(invokeSpy).toHaveBeenLastCalledWith('chat:skills:groups:list')
    const input = { name: 'Golang Backend', skills: ['go-style'] }
    api.chatSkillGroupCreate(input)
    expect(invokeSpy).toHaveBeenLastCalledWith('chat:skills:groups:create', input)
    const patch = { description: 'APIs', skills: ['go-style', 'go-errors'] }
    api.chatSkillGroupUpdate('group-1', patch)
    expect(invokeSpy).toHaveBeenLastCalledWith('chat:skills:groups:update', 'group-1', patch)
    api.chatSkillGroupRemove('group-1')
    expect(invokeSpy).toHaveBeenLastCalledWith('chat:skills:groups:remove', 'group-1')
    const selection = { kind: 'group', groupId: 'group-1' }
    api.chatSkillSetSelection('c1', selection)
    expect(invokeSpy).toHaveBeenLastCalledWith('chat:skills:set-selection', 'c1', selection)
    api.chatSkillResetOverrides('c1')
    expect(invokeSpy).toHaveBeenLastCalledWith('chat:skills:reset-overrides', 'c1')
  })
})

describe('channel cross-check chat:history* / chat:runtime (preload -> src/main/**) [#559]', () => {
  it('chat:history:page, chat:history:stats, chat:search, and chat:runtime are registered in main', () => {
    expect(mainText).toMatch(/\bmhandle\(\s*'chat:history:page'/)
    expect(mainText).toMatch(/\bmhandle\(\s*'chat:history:stats'/)
    expect(mainText).toMatch(/\bmhandle\(\s*'chat:search'/)
    expect(mainText).toMatch(/\bmhandle\(\s*'chat:runtime'/)
  })

  it('preload uses the same channels to complete the renderer-to-main contract', () => {
    expect(preloadText).toContain("ipcRenderer.invoke('chat:history:page'")
    expect(preloadText).toContain("ipcRenderer.invoke('chat:history:stats'")
    expect(preloadText).toContain("ipcRenderer.invoke('chat:search'")
    expect(preloadText).toContain("ipcRenderer.invoke('chat:runtime'")
  })

  it('legacy chat:history is absent from main', () => {
    expect(mainText).not.toMatch(/\bmhandle\(\s*'chat:history'/)
  })
})

// ---------------------------------------------------------------------------
// Global preload/main IPC boundary contract (#625/F2+).
// Moving handlers must preserve literal channels and remove the old registration.
// Match the preload regardless of the handler's main module.
// ---------------------------------------------------------------------------
describe('global preload/main IPC contract (#625/F2+)', () => {
  const mainChannelFiles = collectMainChannelFiles(MAIN_REGISTRATION_RE)
  const mainChannels = new Set(mainChannelFiles.keys())
  const apiChannels = new Set([
    ...collectFirstCapture(preloadText, PRELOAD_API_CHANNEL_RE),
    // Provider subscription authentication uses an exhaustive data-driven channel map.
    // Channel values remain literal even though runtime selects the provider.
    ...collectFirstCapture(
      preloadText,
      /\b(?:status|login|logout):\s*'(chat:[^']+-subscription:(?:status|login|logout))'/g
    ),
  ])

  it('keeps minimum sanity thresholds for the global inventory', () => {
    expect(mainFiles.size).toBeGreaterThan(0)
    // Adjust these thresholds only when legitimately removing many channels.
    expect(mainChannels.size).toBeGreaterThanOrEqual(200)
    expect(apiChannels.size).toBeGreaterThanOrEqual(200)
  })

  it('every literal preload invoke/send channel is registered in main', () => {
    const missing = [...apiChannels].filter((ch) => !mainChannels.has(ch)).sort()
    expect(missing).toEqual([])
  })

  it('every main registration has a preload consumer or a KNOWN_MAIN_ONLY justification', () => {
    const knownMainOnly = new Set(KNOWN_MAIN_ONLY)
    const orphans = [...mainChannelFiles.entries()]
      .filter(([channel]) => !apiChannels.has(channel) && !knownMainOnly.has(channel))
      .map(([channel, files]) => `${channel} (${files.join(', ')})`)
      .sort()

    expect(orphans).toEqual([])
  })

  it('registers each channel at only one location', () => {
    const duplicates = [...mainChannelFiles.entries()]
      .filter(([, files]) => files.length > 1)
      .map(([channel, files]) => `${channel} (${files.join(', ')})`)
      .sort()

    expect(duplicates).toEqual([])
  })

  it('ipcRenderer.invoke and send use only inventoryable literal channels', () => {
    const dynamicCalls = [...preloadText.matchAll(/ipcRenderer\.(?:invoke|send)\(\s*[^'\s][^\n]*/g)]
      .map((m) => m[0].replace(/\s+/g, ' ').trim())
      .filter(
        (snippet) => !/ipcRenderer\.invoke\(SUBSCRIPTION_CHANNELS\[provider\]\.(?:status|login|logout)/.test(snippet)
      )
      .sort()

    expect(dynamicCalls).toEqual([])
  })

  it('main registrations use literal channels except for internal guarded wrapper delegation', () => {
    const nonLiteralRegistrationRe = /(?:ipcMain\.(?:handle|on)|\breg\.(?:handle|on)|\bmhandle|\bmon)\(\s*[^'\s][^\n]*/g
    const allowedGuardDelegationRe =
      /(?:ipcMain\.(?:handle|on)\(\s*channel,\s*(?:guard(?:Handle|On)\(fn\)|fn)\s*\)|(?:reg\.handle|mhandle)\(\s*channel,\s*scoped\(fn\)\s*\))/
    const dynamicRegistrations: string[] = []

    for (const [file, text] of mainFiles) {
      for (const match of text.matchAll(nonLiteralRegistrationRe)) {
        const snippet = match[0].replace(/\s+/g, ' ').trim()
        if (!allowedGuardDelegationRe.test(snippet)) {
          dynamicRegistrations.push(`${file}: ${snippet}`)
        }
      }
    }

    expect(dynamicRegistrations.sort()).toEqual([])
  })

  it('every literal preload listener channel is emitted literally in main', () => {
    const listenerChannels = collectFirstCapture(preloadText, PRELOAD_LISTENER_CHANNEL_RE)
    const missingEvents = [...listenerChannels].filter((channel) => !mainText.includes(`'${channel}'`)).sort()

    expect(listenerChannels.size).toBeGreaterThan(0)
    expect(missingEvents).toEqual([])
  })
})
