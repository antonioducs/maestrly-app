import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { closeDb, freshDb, restartDb } from '../helpers/db'
import { createDefaultMaestroConfig, type MaestroOrchestratorProfileV1 } from '../../src/shared/maestro'
import {
  getGlobalMaestroConfig,
  setGlobalMaestroConfig,
  MAESTRO_CONFIG_SETTING_KEY,
} from '../../src/main/chat/maestro-config'
import { getAppSetting, setAppSetting } from '../../src/main/store'
import {
  createMaestroStrategyProfile,
  deleteMaestroStrategyProfile,
  listMaestroStrategyProfiles,
  resolveMaestroStrategyProfile,
  setLastUsedMaestroStrategyProfile,
  updateMaestroStrategyProfile,
} from '../../src/main/chat/maestro-strategy-profiles'

const orchestrator: MaestroOrchestratorProfileV1 = {
  providerId: 'builtin_codex_subscription',
  modelId: 'gpt-5.6-codex',
  reasoning: 'high',
  fastMode: true,
}

describe('Maestro strategy profile catalog', () => {
  beforeEach(freshDb)
  afterEach(closeDb)

  it('exposes global and four built-in strategies before any settings have been saved', () => {
    const catalog = listMaestroStrategyProfiles(orchestrator)

    expect(catalog.lastUsedId).toBe('global')
    expect(catalog.items.map((item) => item.id)).toEqual([
      'global',
      'builtin:balanced',
      'builtin:best-quality',
      'builtin:fast',
      'builtin:economy',
    ])
    expect(catalog.items.find((item) => item.id === 'builtin:fast')).toMatchObject({
      source: 'builtin',
      config: { strategy: 'fast' },
      orchestrator,
    })
  })

  it('seeds all four pools from the previous shared pool before the first edit and persists them independently', () => {
    const legacy = createDefaultMaestroConfig()
    legacy.strategy = 'best-quality'
    legacy.pool[0]!.candidates = [{ providerId: orchestrator.providerId, modelId: 'original', effort: 'high' }]
    legacy.pool[1]!.enabled = false
    setAppSetting(MAESTRO_CONFIG_SETTING_KEY, JSON.stringify(legacy))
    const catalog = listMaestroStrategyProfiles(orchestrator)
    for (const item of catalog.items) expect(item.config.pool).toEqual(legacy.pool)
    const quality = catalog.items.find((item) => item.id === 'builtin:best-quality')!.config
    quality.pool[0]!.candidates[0]!.modelId = 'quality'
    expect(catalog.items[0]!.config).toEqual(legacy)
    expect(setGlobalMaestroConfig(quality).ok).toBe(true)

    const fast = resolveMaestroStrategyProfile('builtin:fast', orchestrator)!.config
    expect(fast.pool).toEqual(legacy.pool)
    fast.pool = fast.pool.slice(0, 1)
    fast.pool[0]!.candidates[0]!.modelId = 'quick'
    expect(setGlobalMaestroConfig(fast).ok).toBe(true)
    const stored = getAppSetting(MAESTRO_CONFIG_SETTING_KEY)
    expect(setGlobalMaestroConfig({ ...fast, strategy: ['fast'] }).ok).toBe(false)
    expect(setGlobalMaestroConfig({ ...fast, pool: [] }).ok).toBe(false)
    expect(getAppSetting(MAESTRO_CONFIG_SETTING_KEY)).toBe(stored)
    restartDb()

    expect(getGlobalMaestroConfig().config).toEqual(fast)
    expect(resolveMaestroStrategyProfile('builtin:fast', orchestrator)?.config).toEqual(fast)
    expect(resolveMaestroStrategyProfile('builtin:best-quality', orchestrator)?.config).toEqual(quality)
    for (const strategy of ['balanced', 'economy']) {
      expect(resolveMaestroStrategyProfile('builtin:' + strategy, orchestrator)).toMatchObject({
        config: { ...legacy, strategy },
        orchestrator,
      })
    }
  })

  it('creates, updates, and resolves a complete custom profile with a stable ID', () => {
    const config = createDefaultMaestroConfig()
    config.strategy = 'best-quality'
    config.pool[0]!.label = 'Deep Explorer'

    const created = createMaestroStrategyProfile({ name: 'Frontend premium', config, orchestrator }, orchestrator)
    expect(created.ok).toBe(true)
    if (!created.ok) return
    const id = created.profile.id
    expect(created.profile).toMatchObject({
      id,
      name: 'Frontend premium',
      config: {
        strategy: 'best-quality',
        pool: expect.arrayContaining([expect.objectContaining({ label: 'Deep Explorer' })]),
      },
      orchestrator,
    })

    const updatedConfig = createDefaultMaestroConfig()
    updatedConfig.strategy = 'economy'
    const updated = updateMaestroStrategyProfile(
      id,
      { name: 'Budget frontend', config: updatedConfig, orchestrator: { ...orchestrator, fastMode: false } },
      orchestrator
    )
    expect(updated.ok).toBe(true)
    expect(resolveMaestroStrategyProfile(id, orchestrator)).toMatchObject({
      id,
      name: 'Budget frontend',
      source: 'custom',
      config: { strategy: 'economy' },
      orchestrator: { fastMode: false },
    })
  })

  it('rejects duplicate names and entries without a valid orchestrator', () => {
    const config = createDefaultMaestroConfig()
    expect(createMaestroStrategyProfile({ name: 'Quality', config, orchestrator }, orchestrator).ok).toBe(true)
    expect(createMaestroStrategyProfile({ name: 'quality', config, orchestrator }, orchestrator)).toEqual({
      ok: false,
      error: 'maestro-strategy-profile-name-duplicate',
    })
    expect(
      createMaestroStrategyProfile(
        { name: 'Broken', config, orchestrator: { ...orchestrator, modelId: '' } },
        orchestrator
      )
    ).toEqual({ ok: false, error: 'maestro-strategy-profile-orchestrator-invalid' })
  })

  it('deletion resets the last-used profile to global without affecting copied snapshots', () => {
    const created = createMaestroStrategyProfile(
      { name: 'Disposable', config: createDefaultMaestroConfig(), orchestrator },
      orchestrator
    )
    expect(created.ok).toBe(true)
    if (!created.ok) return
    const snapshot = resolveMaestroStrategyProfile(created.profile.id, orchestrator)!
    setLastUsedMaestroStrategyProfile(created.profile.id)
    expect(listMaestroStrategyProfiles(orchestrator).lastUsedId).toBe(created.profile.id)

    expect(deleteMaestroStrategyProfile(created.profile.id)).toBe(true)
    expect(listMaestroStrategyProfiles(orchestrator).lastUsedId).toBe('global')
    expect(snapshot.config.pool.length).toBeGreaterThan(0)
  })

  it('persists an update to one profile without changing its sibling or the global pool', () => {
    const global = createDefaultMaestroConfig()
    global.pool[0]!.label = 'Global'
    expect(setGlobalMaestroConfig(global).ok).toBe(true)
    const input = (name: string, modelId: string, reasoning: string) => {
      const config = createDefaultMaestroConfig()
      config.pool[0]!.label = name
      config.pool[0]!.candidates = [{ providerId: orchestrator.providerId, modelId, effort: reasoning }]
      return { name, config, orchestrator: { ...orchestrator, modelId, reasoning } }
    }
    const a = createMaestroStrategyProfile(input('Alpha', 'model-a', 'low'), orchestrator)
    const b = createMaestroStrategyProfile(input('Beta', 'model-b', 'high'), orchestrator)
    if (!a.ok || !b.ok) throw new Error('Could not create test profiles')
    const next = input('Updated', 'model-c', 'medium')
    next.config.strategy = 'fast'
    const update = updateMaestroStrategyProfile(a.profile.id, next, orchestrator)
    if (!update.ok) throw new Error(update.error)
    restartDb()

    expect(getGlobalMaestroConfig().config).toEqual(global)
    expect(resolveMaestroStrategyProfile('global', orchestrator)).toMatchObject({ config: global, orchestrator })
    expect(resolveMaestroStrategyProfile(a.profile.id, orchestrator)).toEqual({
      ...a.profile,
      ...next,
      source: 'custom',
      updatedAt: update.profile.updatedAt,
    })
    expect(resolveMaestroStrategyProfile(b.profile.id, orchestrator)).toEqual({ ...b.profile, source: 'custom' })
    expect(listMaestroStrategyProfiles(orchestrator).items.filter((item) => item.source === 'custom')).toHaveLength(2)
  })
})
