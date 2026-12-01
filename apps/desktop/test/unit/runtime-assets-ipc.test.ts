import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { RuntimeAssetId, RuntimeAssetInfo, RuntimeAssetState } from '../../src/shared/runtime-assets'
import type { IpcRegistrar } from '../../src/main/ipc-registrar'

const mocks = vi.hoisted(() => {
  const states = new Map<RuntimeAssetId, RuntimeAssetState>()
  const info = vi.fn(
    async (id: RuntimeAssetId): Promise<RuntimeAssetInfo> => ({
      id,
      displayName: id,
      requiredBy: 'test',
      availableVersion: '1',
      downloadBytes: 1,
      unpackedBytes: 1,
      status: { id, state: states.get(id) ?? 'not-installed', diskUsageBytes: 0 },
    })
  )
  const progressInfo = vi.fn(
    async (id: RuntimeAssetId): Promise<RuntimeAssetInfo> => ({
      id,
      displayName: id,
      requiredBy: 'test',
      availableVersion: '1',
      downloadBytes: 1,
      unpackedBytes: 1,
      status: { id, state: states.get(id) ?? 'not-installed', diskUsageBytes: 0 },
    })
  )
  const operation = (state: RuntimeAssetState) =>
    vi.fn(async (id: RuntimeAssetId) => {
      states.set(id, state)
      return { id, state }
    })
  let changedEmitter: ((info: RuntimeAssetInfo) => void) | undefined
  const snapshot = { state: 'idle', automatic: false, restartRequired: false }
  const updates = {
    installInitial: vi.fn(async () => ({ id: 'codex-runtime', state: 'ready' })),
    check: vi.fn(async () => snapshot),
    update: vi.fn(async () => snapshot),
    rollback: vi.fn(async () => snapshot),
    setAutomatic: vi.fn(async () => snapshot),
    cancel: vi.fn(() => true),
    prune: vi.fn(async () => undefined),
  }
  return {
    states,
    changedEmitter: () => changedEmitter,
    setEmitter: vi.fn((emit: (info: RuntimeAssetInfo) => void) => {
      changedEmitter = emit
    }),
    info,
    progressInfo,
    service: {
      install: operation('ready'),
      repair: operation('ready'),
      remove: operation('not-installed'),
      cancel: vi.fn(() => false),
    },
    updates,
    runtimeUpdates: vi.fn((_id: RuntimeAssetId) => updates),
    previewInstall: vi.fn((_id: RuntimeAssetId) => undefined),
  }
})

vi.mock('../../src/main/runtime-assets/app-service', () => ({
  previewRuntimeAssetInstall: mocks.previewInstall,
  runtimeAssetInfo: mocks.info,
  runtimeAssetService: () => mocks.service,
  runtimeUpdates: mocks.runtimeUpdates,
  setRuntimeAssetChangedEmitter: mocks.setEmitter,
}))

import { registerRuntimeAssetIpc } from '../../src/main/runtime-assets/ipc'

describe('runtime asset IPC', () => {
  const reads = new Map<string, (...args: unknown[]) => unknown>()
  const mutations = new Map<string, (...args: unknown[]) => unknown>()
  const emitChanged = vi.fn()

  beforeEach(() => {
    reads.clear()
    mutations.clear()
    mocks.states.clear()
    mocks.info.mockClear()
    mocks.progressInfo.mockClear()
    mocks.setEmitter.mockClear()
    emitChanged.mockClear()
    Object.values(mocks.service).forEach((fn) => fn.mockClear())
    Object.values(mocks.updates).forEach((fn) => fn.mockClear())
    mocks.runtimeUpdates.mockClear()
    mocks.previewInstall.mockClear()
    const reg = {
      handle: (channel: string, fn: (...args: unknown[]) => unknown) => reads.set(channel, fn),
      mhandle: (channel: string, fn: (...args: unknown[]) => unknown) => mutations.set(channel, fn),
      on: vi.fn(),
      mon: vi.fn(),
    } as unknown as IpcRegistrar
    registerRuntimeAssetIpc(reg, { emitChanged })
  })

  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it('hides the Claude Code runtime outside bots', async () => {
    const listed = (await reads.get('runtime-assets:list')?.({})) as RuntimeAssetInfo[]
    expect(listed.map((info) => info.id)).not.toContain('claude-code-runtime')
    for (const [handlers, channel] of [
      [reads, 'status'],
      [mutations, 'install'],
      [mutations, 'update'],
      [mutations, 'check-update'],
      [mutations, 'set-auto-update'],
    ] as const) {
      await expect(
        Promise.resolve().then(() => handlers.get(`runtime-assets:${channel}`)?.({}, 'claude-code-runtime', true))
      ).rejects.toThrow('Unknown runtime asset id')
    }
    expect(mocks.runtimeUpdates).not.toHaveBeenCalled()
  })

  it('lists the Claude Code runtime in bots and routes its updates to its own controller', async () => {
    vi.stubEnv('MAESTRLY_BOT_MODE', '1')
    const listed = (await reads.get('runtime-assets:list')?.({})) as RuntimeAssetInfo[]
    expect(listed.map((info) => info.id)).toContain('claude-code-runtime')
    await mutations.get('runtime-assets:update')?.({}, 'claude-code-runtime')
    expect(mocks.runtimeUpdates).toHaveBeenCalledWith('claude-code-runtime')
    expect(mocks.updates.update).toHaveBeenCalledTimes(1)
  })

  it('list and status are read-only and never install or download', async () => {
    await expect(reads.get('runtime-assets:status')?.({}, 'codex-runtime')).resolves.toMatchObject({
      id: 'codex-runtime',
    })
    await expect(reads.get('runtime-assets:list')?.({})).resolves.toHaveLength(6)
    expect(mocks.service.install).not.toHaveBeenCalled()
    expect(mocks.service.repair).not.toHaveBeenCalled()
    expect(mocks.updates.installInitial).not.toHaveBeenCalled()
  })

  it('previews the first installation of every asset it shows, never of a rejected id', async () => {
    await reads.get('runtime-assets:status')?.({}, 'codex-runtime')
    expect(mocks.previewInstall).toHaveBeenCalledWith('codex-runtime')
    mocks.previewInstall.mockClear()
    await reads.get('runtime-assets:list')?.({})
    expect(mocks.previewInstall.mock.calls.map(([id]) => id)).toEqual(
      expect.arrayContaining(['codex-runtime', 'antigravity-acp-runtime'])
    )
    mocks.previewInstall.mockClear()
    await expect(
      Promise.resolve().then(() => reads.get('runtime-assets:status')?.({}, 'claude-code-runtime'))
    ).rejects.toThrow('Unknown runtime asset id')
    expect(mocks.previewInstall).not.toHaveBeenCalled()
  })

  it.each(['status', 'install', 'cancel', 'repair', 'remove', 'check-update', 'update', 'rollback', 'set-auto-update'])(
    'rejects unknown IDs for %s',
    async (operation) => {
      const handlers = operation === 'status' ? reads : mutations
      await expect(
        Promise.resolve().then(() => handlers.get(`runtime-assets:${operation}`)?.({}, 'not-a-runtime'))
      ).rejects.toThrow('Unknown runtime asset id')
    }
  )

  it('runs explicit mutations and emits the resulting renderer-safe status', async () => {
    await expect(mutations.get('runtime-assets:install')?.({}, 'github-copilot-runtime')).resolves.toMatchObject({
      id: 'github-copilot-runtime',
      status: { state: 'ready' },
    })
    expect(mocks.service.install).toHaveBeenCalledWith('github-copilot-runtime')
    expect(emitChanged).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'github-copilot-runtime' }))
  })

  it('releases the processes running from an installation before repairing it', async () => {
    const order: string[] = []
    const releaseRuntime = vi.fn(async (id: RuntimeAssetId) => {
      order.push(`release:${id}`)
    })
    mocks.service.repair.mockImplementationOnce(async (id: RuntimeAssetId) => {
      order.push(`repair:${id}`)
      return { id, state: 'ready' }
    })
    const repairs = new Map<string, (...args: unknown[]) => unknown>()
    registerRuntimeAssetIpc(
      {
        handle: vi.fn(),
        mhandle: (channel: string, fn: (...args: unknown[]) => unknown) => repairs.set(channel, fn),
        on: vi.fn(),
        mon: vi.fn(),
      } as unknown as IpcRegistrar,
      { emitChanged, releaseRuntime }
    )
    await repairs.get('runtime-assets:repair')?.({}, 'antigravity-acp-runtime')
    expect(order).toEqual(['release:antigravity-acp-runtime', 'repair:antigravity-acp-runtime'])
  })

  it('routes Codex first installs through the release controller only', async () => {
    await mutations.get('runtime-assets:install')?.({}, 'codex-runtime')
    expect(mocks.updates.installInitial).toHaveBeenCalledTimes(1)
    expect(mocks.service.install).not.toHaveBeenCalled()
  })

  it.each([
    ['check-update', 'check', [true]],
    ['update', 'update', []],
    ['rollback', 'rollback', []],
  ] as const)('runs Codex %s and emits the refreshed status', async (channel, method, args) => {
    await expect(mutations.get(`runtime-assets:${channel}`)?.({}, 'codex-runtime')).resolves.toMatchObject({
      id: 'codex-runtime',
    })
    expect(mocks.updates[method]).toHaveBeenCalledWith(...args)
    expect(mocks.runtimeUpdates).toHaveBeenCalledWith('codex-runtime')
    expect(emitChanged).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'codex-runtime' }))
  })

  it.each(['check-update', 'update', 'rollback', 'set-auto-update'])(
    'accepts only updatable assets for %s',
    async (operation) => {
      await expect(
        Promise.resolve().then(() => mutations.get(`runtime-assets:${operation}`)?.({}, 'github-copilot-runtime', true))
      ).rejects.toThrow(/not supported for github-copilot-runtime/)
      expect(Object.values(mocks.updates).some((fn) => fn.mock.calls.length > 0)).toBe(false)
      expect(mocks.runtimeUpdates).not.toHaveBeenCalled()
    }
  )

  it('routes Antigravity setup and update controls through its release channel', async () => {
    for (const operation of ['install', 'check-update', 'update', 'rollback', 'cancel']) {
      await mutations.get(`runtime-assets:${operation}`)?.({}, 'antigravity-acp-runtime')
    }
    await mutations.get('runtime-assets:set-auto-update')?.({}, 'antigravity-acp-runtime', true)
    expect(mocks.runtimeUpdates).toHaveBeenCalledWith('antigravity-acp-runtime')
    for (const method of ['installInitial', 'check', 'update', 'rollback', 'cancel', 'setAutomatic'] as const) {
      expect(mocks.updates[method]).toHaveBeenCalled()
    }
    expect(mocks.service.install).not.toHaveBeenCalled()
  })

  it('validates the automatic preference as a boolean', async () => {
    await expect(
      Promise.resolve().then(() => mutations.get('runtime-assets:set-auto-update')?.({}, 'codex-runtime', 'yes'))
    ).rejects.toThrow('Expected a boolean')
    await mutations.get('runtime-assets:set-auto-update')?.({}, 'codex-runtime', true)
    expect(mocks.updates.setAutomatic).toHaveBeenCalledWith(true)
  })

  it('cancels Codex updates together with installs and prunes metadata on removal', async () => {
    await expect(mutations.get('runtime-assets:cancel')?.({}, 'codex-runtime')).resolves.toBe(true)
    expect(mocks.updates.cancel).toHaveBeenCalled()
    await mutations.get('runtime-assets:remove')?.({}, 'codex-runtime')
    expect(mocks.updates.prune).toHaveBeenCalled()
    await mutations.get('runtime-assets:cancel')?.({}, 'github-copilot-runtime')
    expect(mocks.updates.cancel).toHaveBeenCalledTimes(1)
  })

  it('wires internal service progress through the central renderer emitter', async () => {
    expect(mocks.setEmitter).toHaveBeenCalledWith(expect.any(Function))
    const progress = {
      id: 'github-copilot-runtime' as const,
      displayName: 'github-copilot-runtime',
      requiredBy: 'test',
      availableVersion: '1',
      downloadBytes: 1,
      unpackedBytes: 1,
      status: { id: 'github-copilot-runtime' as const, state: 'downloading' as const, diskUsageBytes: 0 },
    }
    mocks.changedEmitter()?.(progress)
    expect(emitChanged).toHaveBeenCalledWith(progress)
    expect(mocks.progressInfo).not.toHaveBeenCalled()
  })
})
