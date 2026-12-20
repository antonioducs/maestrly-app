import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { closeDb, freshDb, restartDb } from '../helpers/db'
import { makeConversation, makeStandaloneConversation, makeWorkspace } from '../helpers/factories'
import { getConvUiPrefs, patchConvUiPrefs } from '../../src/main/store'
import { createDefaultMaestroConfig } from '../../src/shared/maestro'
import { setGlobalMaestroConfig } from '../../src/main/chat/maestro-config'
import { freezePoolRoutingTurn, getPoolRoutingState, registerPoolRoutingIpc } from '../../src/main/chat/pool-routing'
import {
  createMaestroStrategyProfile,
  deleteMaestroStrategyProfile,
  updateMaestroStrategyProfile,
  listMaestroStrategyProfiles,
} from '../../src/main/chat/maestro-strategy-profiles'
import { renderPoolRoutingSection } from '../../src/main/chat/maestro-prompt'
import { maestrlyDeveloperInstructions } from '../../src/main/chat/codex-subscription/runner'
import { catalogModelLabel } from '../../src/main/chat/model-meta'

vi.mock('../../src/main/chat/model-meta', async (original) => ({
  ...(await original<typeof import('../../src/main/chat/model-meta')>()),
  catalogModelLabel: vi.fn(() => 'Example Model'),
}))

function handlers() {
  const handle = vi.fn()
  const mhandle = vi.fn()
  registerPoolRoutingIpc({ handle, mhandle })
  expect(handle.mock.calls[0][0]).toBe('chat:pool-routing:get')
  expect(mhandle.mock.calls[0][0]).toBe('chat:pool-routing:set')
  return { get: handle.mock.calls[0][1], set: mhandle.mock.calls[0][1] }
}

describe('Standard Agent Pool routing', () => {
  beforeEach(freshDb)
  afterEach(closeDb)

  it('uses scope defaults, persists explicit choices and preserves both keys across unrelated writes', async () => {
    const { get, set } = handlers()
    const project = makeConversation(makeWorkspace().id)
    const chat = makeStandaloneConversation()
    expect(await get(null, chat.id)).toMatchObject({ available: true, enabled: true, explicit: false })
    expect(await get(null, project.id)).toMatchObject({ available: true, enabled: false, explicit: false })
    expect(await set(null, chat.id, false)).toMatchObject({ enabled: false, explicit: true })
    const dispatchAgent = { id: 'backend', label: 'Backend' }
    patchConvUiPrefs(project.id, { chat: { dispatchAgent, mode: 'ask' } })
    expect(await set(null, project.id, true)).toMatchObject({ enabled: true, explicit: true })
    expect(getConvUiPrefs(project.id).chat?.mode).toBe('ask')
    patchConvUiPrefs(project.id, { chat: { modelId: 'other' } })
    patchConvUiPrefs(chat.id, { autoName: false })
    restartDb()
    expect(getConvUiPrefs(project.id).chat).toEqual({ modelId: 'other', poolRouting: true, dispatchAgent })
    expect(freezePoolRoutingTurn(chat, 'agent')).toBeUndefined()
    expect(freezePoolRoutingTurn(project, 'design')).toBeDefined()
  })

  it('refuses invalid arguments and unavailable sources even with an explicit preference', async () => {
    const { get, set } = handlers()
    const workspace = makeWorkspace()
    const maestro = makeConversation(workspace.id, { experience: 'maestro' })
    for (const id of [null, 3, '', 'missing']) {
      expect(() => get(null, id)).toThrow('Invalid conversation')
      expect(() => set(null, id, false)).toThrow('Invalid conversation')
    }
    expect(() => set(null, maestro.id, 'false')).toThrow('boolean')
    for (const source of [
      maestro,
      makeConversation(workspace.id, { archived: 1 }),
      makeConversation(workspace.id, { isMulti: 1 }),
      makeStandaloneConversation({ routineRunId: 'run' }),
      makeStandaloneConversation({ botOrigin: { kind: 'bot', connectionId: 'test', botName: 'bot' } }),
    ]) {
      patchConvUiPrefs(source.id, { chat: { poolRouting: true } })
      expect(await get(null, source.id)).toMatchObject({ available: false, enabled: false, explicit: true })
      expect(() => set(null, source.id, false)).toThrow(/Maestro|unavailable/)
      expect(getConvUiPrefs(source.id).chat?.poolRouting).toBe(true)
    }
    const plan = makeStandaloneConversation({ uiPrefs: { chat: { mode: 'plan' } } })
    expect(await get(null, plan.id)).toMatchObject({ available: false, enabled: false })
    expect(() => set(null, plan.id, true)).toThrow('unavailable')
  })

  it('uses enabled resources, the first model label and a detached turn snapshot', async () => {
    const chat = makeStandaloneConversation()
    const config = createDefaultMaestroConfig()
    config.pool = config.pool.slice(0, 3)
    config.pool[0].candidates = [
      { providerId: 'example', modelId: 'first', effort: 'high' },
      { providerId: 'example', modelId: 'second', effort: 'low' },
    ]
    config.pool[2].enabled = false
    expect(setGlobalMaestroConfig(config).ok).toBe(true)
    const state = await getPoolRoutingState(chat)
    expect(state.resources).toMatchObject([
      { id: 'explorer', modelLabel: 'Example Model' },
      { id: 'frontend', modelLabel: null },
    ])
    expect(catalogModelLabel).toHaveBeenCalledWith('first')
    const frozen = freezePoolRoutingTurn(chat, 'ask')!
    config.pool[0].enabled = false
    patchConvUiPrefs(chat.id, { maestro: { config } })
    expect(freezePoolRoutingTurn(chat, 'ask')?.pool.map((item) => item.id)).toEqual(['frontend'])
    expect(frozen.pool.map((item) => item.id)).toEqual(['explorer', 'frontend'])
    const { set } = handlers()
    const inherited = getPoolRoutingState(chat)
    expect(inherited.profileId).toBe('local:conversation')
    expect(set(null, chat.id, true, 'global').resources).toHaveLength(2)
    expect(freezePoolRoutingTurn(chat, 'agent')?.pool).toHaveLength(2)
    expect(set(null, chat.id, true, inherited.profileId).resources).toHaveLength(1)
    expect(getConvUiPrefs(chat.id).maestro?.config).toEqual(config)
  })

  it('keeps a live profile reference per chat without changing its coordinator or Maestro defaults', () => {
    const { get, set } = handlers()
    const chat = makeStandaloneConversation()
    const other = makeStandaloneConversation()
    patchConvUiPrefs(chat.id, { chat: { modelId: 'current' } })
    const config = createDefaultMaestroConfig()
    config.strategy = 'economy'
    config.pool = [
      { ...config.pool[0], id: 'custom-only' },
      { ...config.pool[1], enabled: false },
    ]
    const input = {
      name: 'Focused',
      orchestrator: { providerId: 'fixture', modelId: 'different', reasoning: 'high', fastMode: false },
      config,
    }
    const created = createMaestroStrategyProfile(input, null)
    if (!created.ok) throw new Error(created.error)
    const { id } = created.profile
    const state = set(null, chat.id, true, id)
    expect(state.profileId).toBe(id)
    expect(state.profiles).toContainEqual({ id, source: 'custom', name: 'Focused', strategy: 'economy' })
    expect(state.resources.map((r: { id: string }) => r.id)).toEqual(['custom-only'])
    expect(getConvUiPrefs(chat.id).chat?.modelId).toBe('current')
    expect(get(null, other.id).profileId).toBe('global')
    expect(listMaestroStrategyProfiles(null).lastUsedId).toBe('global')
    set(null, chat.id, false)
    patchConvUiPrefs(chat.id, { chat: { modelId: 'changed' } })
    restartDb()
    expect(freezePoolRoutingTurn(chat, 'agent')).toBeUndefined()
    expect(set(null, chat.id, true).profileId).toBe(id)
    const frozen = freezePoolRoutingTurn(chat, 'agent')!
    config.strategy = 'best-quality'
    config.pool[0].id = 'replacement'
    expect(updateMaestroStrategyProfile(id, input, null).ok).toBe(true)
    expect(freezePoolRoutingTurn(chat, 'agent')).toMatchObject({
      strategy: 'best-quality',
      pool: [{ id: 'replacement' }],
    })
    expect(renderPoolRoutingSection(frozen)).toContain('Strategy: economy')
    expect(frozen.pool.map((resource) => resource.id)).toEqual(['custom-only'])
    expect(deleteMaestroStrategyProfile(id)).toBe(true)
    expect(get(null, chat.id).profileId).toBe('global')
    expect(freezePoolRoutingTurn(chat, 'agent')?.strategy).toBe('balanced')
  })

  it('validates profile choices and delegates with the selected built-in pool even after the default changes', () => {
    const { set } = handlers()
    const chat = makeConversation(makeWorkspace().id)
    for (const id of ['missing', '', null, {}, 'local:conversation']) {
      expect(() => set(null, chat.id, true, id)).toThrow('Unknown delegation profile')
    }
    expect(freezePoolRoutingTurn(chat, 'agent')).toBeUndefined()
    const fast = createDefaultMaestroConfig()
    fast.strategy = 'fast'
    fast.pool = fast.pool.slice(0, 1)
    fast.pool[0].candidates = [{ providerId: 'provider', modelId: 'quick', effort: 'low' }]
    expect(setGlobalMaestroConfig(fast).ok).toBe(true)
    expect(setGlobalMaestroConfig(createDefaultMaestroConfig()).ok).toBe(true)
    for (const strategy of ['fast', 'economy', 'balanced', 'best-quality']) {
      set(null, chat.id, true, 'builtin:' + strategy)
      const turn = freezePoolRoutingTurn(chat, 'agent')
      expect(turn).toEqual({ strategy, pool: strategy === 'fast' ? fast.pool : createDefaultMaestroConfig().pool })
      expect(renderPoolRoutingSection(turn)).toContain('Strategy: ' + strategy)
      expect(renderPoolRoutingSection(turn)).not.toMatch(/merg(e|ing)|swarm/)
    }
  })

  it('renders the same routing rules in Codex and omits the entire section when off or empty', () => {
    const pool = createDefaultMaestroConfig().pool.slice(0, 2)
    pool[1].enabled = false
    const turn = { strategy: 'fast' as const, pool }
    const section = renderPoolRoutingSection(turn)
    expect(section).toContain('Strategy: fast')
    expect(section).toContain('explorer')
    expect(section).not.toMatch(/frontend|swarm|Maestro/)
    expect(section).toContain('model, effort or Fast')
    expect(section).toContain('planFirst')
    expect(maestrlyDeveloperInstructions('agent', [], [], { poolRouting: turn })).toContain(section)
    const baseline = maestrlyDeveloperInstructions('agent', [], [])
    expect(baseline).not.toContain('# Agent Pool routing')
    for (const empty of [undefined, { ...turn, pool: [] }, { ...turn, pool: [pool[1]] }]) {
      expect(renderPoolRoutingSection(empty)).toBe('')
      expect(maestrlyDeveloperInstructions('agent', [], [], { poolRouting: empty })).toBe(baseline)
    }
  })
})
