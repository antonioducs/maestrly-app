import { describe, expect, it, vi } from 'vitest'
import {
  ANTIGRAVITY_RELEASE_PROFILE,
  ANTIGRAVITY_TARGETS,
  antigravityArtifactUrl,
  antigravityManifestUrl,
  discoverAntigravityRelease,
} from '../../src/main/runtime-assets/antigravity-releases'
import { RUNTIME_ASSET_REGISTRY, type RuntimeTargetId } from '../../src/main/runtime-assets/registry'
import { RuntimeReleaseStore } from '../../src/main/runtime-assets/release-store'
import { CODEX_RELEASE_PROFILE } from '../../src/main/runtime-assets/codex-releases'

const SAMPLE_SHA512_HEX = 'ab'.repeat(64)
const SAMPLE_SHA512_BASE64 = Buffer.from(SAMPLE_SHA512_HEX, 'hex').toString('base64')
const OTHER_SHA512_BASE64 = Buffer.from('cd'.repeat(64), 'hex').toString('base64')

function manifest(
  target: RuntimeTargetId = 'mac-arm64',
  version = '1.6.0',
  overrides: Partial<{ version: string; url: string; sha512: string }> = {}
) {
  return {
    version,
    url: antigravityArtifactUrl(version, target, '9999999999999999'),
    sha512: SAMPLE_SHA512_HEX,
    ...overrides,
  }
}

function discovery(body: unknown = manifest()) {
  const fetch = vi.fn(async () => Response.json(body))
  return { fetch: fetch as unknown as typeof globalThis.fetch, spy: fetch }
}

function memoryStore(raw: string | null = null, profile = ANTIGRAVITY_RELEASE_PROFILE) {
  let value = raw
  const options = {
    profile,
    storage: {
      read: () => value,
      write: (next: string) => {
        value = next
      },
    },
    target: 'mac-arm64' as const,
    embedded: RUNTIME_ASSET_REGISTRY[profile.id],
  }
  return { store: new RuntimeReleaseStore(options), reload: () => new RuntimeReleaseStore(options), value: () => value }
}

describe('Antigravity release discovery and persisted provenance', () => {
  it.each(Object.keys(ANTIGRAVITY_TARGETS) as RuntimeTargetId[])(
    'fetches the target manifest and parses SHA-512 base64 for %s',
    async (target) => {
      const deps = discovery(manifest(target))
      const release = await discoverAntigravityRelease(target, undefined, deps)
      expect(deps.spy).toHaveBeenCalledTimes(1)
      expect(deps.spy).toHaveBeenCalledWith(
        antigravityManifestUrl(target),
        expect.objectContaining({ redirect: 'manual' })
      )
      expect(release.version).toBe('1.6.0')
      expect(release.targets[target]?.hash).toEqual({
        algorithm: 'sha512',
        encoding: 'base64',
        digest: SAMPLE_SHA512_BASE64,
      })
      expect(release.targets[target]?.archive).toBe(target.startsWith('win-') ? 'file' : 'tar.gz')
      expect(release.targets[target]?.criticalPaths).toEqual([
        target.startsWith('win-') ? 'antigravity.exe' : 'antigravity',
      ])
    }
  )

  it('retains authoritative embedded checksums for the embedded version', async () => {
    expect(await discoverAntigravityRelease('mac-arm64', undefined, discovery(manifest('mac-arm64', '1.5.29')))).toBe(
      RUNTIME_ASSET_REGISTRY['antigravity-acp-runtime']
    )
  })

  it.each(['1.6.0-beta', '../1.6.0', '01.6.0', '9999999999.0.0'])('rejects invalid version %s', async (version) => {
    await expect(
      discoverAntigravityRelease('mac-arm64', undefined, discovery(manifest('mac-arm64', version)))
    ).rejects.toThrow()
  })

  it.each([
    'http://storage.googleapis.com/antigravity-public/antigravity-cli/1.6.0-1/darwin-arm/cli_mac_arm64.tar.gz',
    'https://storage.googleapis.com.evil.test/antigravity-public/antigravity-cli/1.6.0-1/darwin-arm/cli_mac_arm64.tar.gz',
    'https://storage.googleapis.com/antigravity-public/antigravity-cli/1.6.0-1/linux-x64/cli_linux_x64.tar.gz',
    'https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.0-1/darwin-arm/cli_mac_arm64.tar.gz',
    'https://dl.google.com/agy-extensions/x.zip',
  ])('rejects invalid or mismatched artifact URL %s', async (url) => {
    await expect(
      discoverAntigravityRelease('mac-arm64', undefined, discovery(manifest('mac-arm64', '1.6.0', { url })))
    ).rejects.toThrow()
  })

  it.each(['', 'abc', 'z'.repeat(128), 'ab'.repeat(32)])('rejects invalid sha512 digest %s', async (sha512) => {
    await expect(
      discoverAntigravityRelease('mac-arm64', undefined, discovery(manifest('mac-arm64', '1.6.0', { sha512 })))
    ).rejects.toThrow()
  })

  it('rejects redirects, declared and streamed oversized metadata', async () => {
    for (const response of [
      new Response(null, { status: 302, headers: { location: 'https://evil.test' } }),
      new Response('{}', { headers: { 'content-length': '999999' } }),
      new Response('x'.repeat(100)),
    ]) {
      await expect(
        discoverAntigravityRelease('mac-arm64', undefined, { fetch: vi.fn(async () => response), maxResponseBytes: 80 })
      ).rejects.toThrow()
    }
  })

  it('bounds metadata request time and propagates cancellation', async () => {
    const fetch: typeof globalThis.fetch = async (_url, options) =>
      new Promise((_, reject) => {
        const signal = options!.signal!
        if (signal.aborted) reject(signal.reason)
        else signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      })
    await expect(discoverAntigravityRelease('mac-arm64', undefined, { fetch, timeoutMs: 10 })).rejects.toThrow()
    const controller = new AbortController()
    const checking = discoverAntigravityRelease('mac-arm64', controller.signal, { fetch })
    controller.abort(new Error('cancelled'))
    await expect(checking).rejects.toThrow('cancelled')
  })

  it('round-trips candidates and locks accepted digests against mutation', async () => {
    const release = await discoverAntigravityRelease('mac-arm64', undefined, discovery())
    const h = memoryStore()
    h.store.recordCheck(release)
    expect(h.reload().candidate()).toEqual(release)
    h.store.accept(release, 2)
    expect(h.reload().acceptedDefinition('1.6.0')).toEqual(release)

    const mutated = {
      ...release,
      targets: {
        'mac-arm64': {
          ...release.targets['mac-arm64']!,
          hash: { algorithm: 'sha512' as const, encoding: 'base64' as const, digest: OTHER_SHA512_BASE64 },
        },
      },
    }
    expect(() => h.store.accept(mutated, 2)).toThrow(/cannot change/)
  })

  it('rejects malformed persisted URLs and invalid size ceilings', async () => {
    const release = await discoverAntigravityRelease('mac-arm64', undefined, discovery())
    const h = memoryStore()
    h.store.recordCheck(release)
    expect(memoryStore(h.value(), CODEX_RELEASE_PROFILE).store.candidate()).toBeNull()
    const badUrl = JSON.parse(h.value()!)
    badUrl.candidate.artifact.url = 'https://evil.test/antigravity.tar.gz'
    expect(memoryStore(JSON.stringify(badUrl)).store.candidate()).toBeNull()
    for (const size of [-1, 0, 1.5, Number.MAX_SAFE_INTEGER]) {
      const state = JSON.parse(h.value()!)
      state.candidate.artifact.maxDownloadBytes = size
      expect(memoryStore(JSON.stringify(state)).store.candidate()).toBeNull()
    }
  })
})
