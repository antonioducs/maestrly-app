import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  ANTIGRAVITY_RELEASE_PROFILE,
  antigravityArtifactUrl,
  createAntigravityTarget,
} from '../../src/main/runtime-assets/antigravity-releases'
import { RUNTIME_ASSET_REGISTRY, type RuntimeAssetDefinition } from '../../src/main/runtime-assets/registry'
import { RuntimeReleaseStore } from '../../src/main/runtime-assets/release-store'
import { RuntimeAssetService } from '../../src/main/runtime-assets/service'
import { RuntimeUpdateController } from '../../src/main/runtime-assets/runtime-updates'

const CANDIDATE_DIGEST = Buffer.from('ab'.repeat(64), 'hex').toString('base64')
const TAMPERED_DIGEST = Buffer.from('cd'.repeat(64), 'hex').toString('base64')

let root: string
beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'agy-updates-'))
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

function candidateRelease(version = '1.6.0', sha512Base64 = CANDIDATE_DIGEST): RuntimeAssetDefinition {
  return {
    id: 'antigravity-acp-runtime',
    version,
    targets: {
      'mac-arm64': createAntigravityTarget('mac-arm64', version, {
        sha512Base64,
        url: antigravityArtifactUrl(version, 'mac-arm64', '9999999999999999'),
        downloadBytes: 100,
        maxDownloadBytes: 200,
        unpackedBytes: 500,
      }),
    },
  }
}

function harness() {
  const id = 'antigravity-acp-runtime' as const
  let persisted: string | null = null
  const store = new RuntimeReleaseStore({
    profile: ANTIGRAVITY_RELEASE_PROFILE,
    target: 'mac-arm64',
    embedded: RUNTIME_ASSET_REGISTRY[id],
    storage: {
      read: () => persisted,
      write: (value) => {
        persisted = value
      },
    },
  })
  let rejectNextDownload = false
  const downloader = vi.fn(async (target, destination) => {
    if (rejectNextDownload) {
      rejectNextDownload = false
      throw Object.assign(new Error('Checksum mismatch'), { code: 'integrity' })
    }
    await writeFile(destination, 'archive')
    return { bytes: 7, digest: target.hash.digest, finalUrl: target.url }
  })
  const service = new RuntimeAssetService({
    userDataPath: root,
    target: 'mac-arm64',
    acceptedDefinition: (_id, version) => store.acceptedDefinition(version),
    downloader,
    availableBytes: async () => 10_000_000_000,
    extract: async (_archive, destination) => {
      await mkdir(destination, { recursive: true })
      await writeFile(path.join(destination, 'antigravity'), 'binary', { mode: 0o700 })
    },
  })
  const validate = vi.fn(async () => undefined)
  let nextCandidate = candidateRelease()
  const discover = vi.fn(async () => nextCandidate)
  const controller = new RuntimeUpdateController({
    profile: ANTIGRAVITY_RELEASE_PROFILE,
    compatibilityRevision: 2,
    target: 'mac-arm64',
    embedded: RUNTIME_ASSET_REGISTRY[id],
    store,
    service,
    validate,
    discover,
    log: () => undefined,
  })
  return {
    id,
    service,
    store,
    controller,
    validate,
    downloader,
    discover,
    tamperDiscovery: () => {
      nextCandidate = candidateRelease('1.6.0', TAMPERED_DIGEST)
    },
    failNextDownloadIntegrity: () => {
      rejectNextDownload = true
    },
  }
}

describe('Antigravity CLI installation, validation and updates', () => {
  it('checks without downloading, accepts after validation, preserves leases and rolls back', async () => {
    const h = harness()
    await h.service.install(h.id)
    const lease = await h.service.acquireLease(h.id)
    await h.controller.check()
    expect(h.downloader).toHaveBeenCalledTimes(1)
    expect(h.store.acceptedDefinition('1.6.0')).toBeNull()
    await h.controller.update()
    expect(h.validate).toHaveBeenCalledTimes(1)
    expect(h.store.acceptedDefinition('1.6.0')?.targets['mac-arm64']?.hash.digest).toBe(CANDIDATE_DIGEST)
    expect((await h.controller.snapshot()).restartRequired).toBe(true)
    expect((await h.service.status(h.id)).version).toBe('1.6.0')
    await h.controller.rollback()
    expect((await h.service.status(h.id)).version).toBe('1.5.20')
    lease.release()
    h.controller.dispose()
  })

  it('preserves the accepted digest when rediscovering an already accepted release', async () => {
    const h = harness()
    await h.service.install(h.id)
    await h.controller.update()
    await h.controller.rollback()
    h.tamperDiscovery()
    await h.controller.check()
    expect(h.store.candidate()?.targets['mac-arm64']?.hash.digest).toBe(CANDIDATE_DIGEST)
    expect(h.store.acceptedDefinition('1.6.0')?.targets['mac-arm64']?.hash.digest).toBe(CANDIDATE_DIGEST)
    expect(() => h.store.accept(candidateRelease('1.6.0', TAMPERED_DIGEST), 2)).toThrow(/cannot change/)
    h.controller.dispose()
  })

  it('repairs an accepted version with its persisted SHA-512 digest and rejects tampered downloads', async () => {
    const h = harness()
    const installed = await h.controller.installInitial()
    expect(installed.version).toBe('1.6.0')
    await rm(path.join(installed.path!, 'antigravity'))
    h.failNextDownloadIntegrity()
    const repaired = await h.service.repair(h.id)
    expect(repaired.state).toBe('failed')
    expect(h.downloader.mock.calls.at(-1)?.[0].hash.digest).toBe(CANDIDATE_DIGEST)
    expect(h.store.acceptedDefinition('1.6.0')?.targets['mac-arm64']?.hash.digest).toBe(CANDIDATE_DIGEST)
    h.controller.dispose()
  })

  it('does not accept a failed or cancelled compatibility check', async () => {
    const h = harness()
    await h.service.install(h.id)
    h.validate.mockRejectedValueOnce(new Error('incompatible'))
    expect((await h.controller.update()).error).toBe('incompatible')
    expect(h.store.acceptedDefinition('1.6.0')).toBeNull()
    h.validate.mockImplementationOnce(async () => {
      h.controller.cancel()
      throw new Error('cancelled')
    })
    expect((await h.controller.update()).error).toBe('cancelled')
    expect(h.store.acceptedDefinition('1.6.0')).toBeNull()
    expect((await h.service.status(h.id)).version).toBe('1.5.20')
    h.controller.dispose()
  })
})
