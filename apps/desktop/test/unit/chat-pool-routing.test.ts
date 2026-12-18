import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { closeDb, freshDb, restartDb } from '../helpers/db'
import { makeConversation, makeStandaloneConversation, makeWorkspace } from '../helpers/factories'
import { getConvUiPrefs, patchConvUiPrefs } from '../../src/main/store'
import { createDefaultMaestroConfig } from '../../src/shared/maestro'
import { setGlobalMaestroConfig } from '../../src/main/chat/maestro-config'
import { freezePoolRoutingTurn, getPoolRoutingState, registerPoolRoutingIpc } from '../../src/main/chat/pool-routing'
import { renderPoolRoutingSection } from '../../src/main/chat/maestro-prompt'
import { maestrlyDeveloperInstructions } from '../../src/main/chat/codex-subscription/runner'
import { getModelMeta } from '../../src/main/chat/model-meta'

vi.mock('../../src/main/chat/model-meta', async (original) => ({
  ...(await original<typeof import('../../src/main/chat/model-meta')>()),
  getModelMeta: vi.fn(async () => ({ catalogName: 'Example Model' })),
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
    expect(getModelMeta).toHaveBeenCalledWith('first')
    const frozen = freezePoolRoutingTurn(chat, 'ask')!
    config.pool[0].enabled = false
    patchConvUiPrefs(chat.id, { maestro: { config } })
    expect(freezePoolRoutingTurn(chat, 'ask')?.map((item) => item.id)).toEqual(['frontend'])
    expect(frozen.map((item) => item.id)).toEqual(['explorer', 'frontend'])
  })

  it('renders the same routing rules in Codex and omits the entire section when off or empty', () => {
    const pool = createDefaultMaestroConfig().pool.slice(0, 2)
    pool[1].enabled = false
    const section = renderPoolRoutingSection(pool)
    expect(section).toContain('explorer')
    expect(section).not.toMatch(/frontend|swarm|Maestro/)
    expect(section).toContain('model, effort or Fast')
    expect(section).toContain('planFirst')
    expect(maestrlyDeveloperInstructions('agent', [], [], { poolRouting: pool })).toContain(section)
    const baseline = maestrlyDeveloperInstructions('agent', [], [])
    expect(baseline).not.toContain('# Agent Pool routing')
    for (const empty of [undefined, [], [pool[1]]]) {
      expect(renderPoolRoutingSection(empty)).toBe('')
      expect(maestrlyDeveloperInstructions('agent', [], [], { poolRouting: empty })).toBe(baseline)
    }
  })
})
