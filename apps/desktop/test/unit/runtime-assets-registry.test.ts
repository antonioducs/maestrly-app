import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { RUNTIME_ASSET_IDS, RUNTIME_ASSET_STATES, isUpdatableRuntimeAssetId } from '../../src/shared/runtime-assets'
import {
  CLAUDE_CODE_PINNED_VERSION,
  RUNTIME_ASSET_REGISTRY,
  RUNTIME_TARGET_IDS,
  WHISPER_MODEL_FILE,
  claudeCodeArtifactUrl,
  hostRuntimeTarget,
  type RuntimeAssetDefinition,
  type RuntimeTargetId,
} from '../../src/main/runtime-assets/registry'

describe('runtime asset registry', () => {
  it('exposes immutable known IDs and every lifecycle state', () => {
    expect(RUNTIME_ASSET_IDS).toEqual([
      'codex-runtime',
      'claude-code-runtime',
      'github-copilot-runtime',
      'local-ml-runtime',
      'whisper-model',
      'wake-model',
      'antigravity-acp-runtime',
    ])
    expect(RUNTIME_ASSET_STATES).toEqual([
      'not-installed',
      'downloading',
      'verifying',
      'installing',
      'ready',
      'failed',
      'corrupt',
      'removing',
    ])
  })

  it('pins all six targets for the two fetched runtimes', () => {
    for (const id of ['codex-runtime', 'github-copilot-runtime'] as const) {
      expect(Object.keys(RUNTIME_ASSET_REGISTRY[id].targets).sort()).toEqual([...RUNTIME_TARGET_IDS].sort())
      for (const target of Object.values(RUNTIME_ASSET_REGISTRY[id].targets)) {
        expect(target?.url).toMatch(/^https:\/\//)
        expect(target?.hash.digest).toBeTruthy()
        expect(target?.criticalPaths.length).toBeGreaterThan(0)
        expect(target?.executablePath).toBeTruthy()
        expect(target?.criticalPaths).toContain(target?.executablePath)
      }
    }
    expect(Object.keys(RUNTIME_ASSET_REGISTRY['local-ml-runtime'].targets).sort()).toEqual([
      'linux-x64',
      'mac-arm64',
      'win-x64',
    ])
    expect(RUNTIME_ASSET_REGISTRY['local-ml-runtime'].targets['mac-arm64']).toMatchObject({
      hash: { algorithm: 'sha256', digest: '340426b0cd541446c70ff29792727fd2a0faeb5d7f6bb969a7de291959460089' },
      downloadBytes: 43_294_395,
      unpackedBytes: 146_635_449,
    })
    expect(RUNTIME_ASSET_REGISTRY['local-ml-runtime'].targets['linux-x64']).toMatchObject({
      hash: { algorithm: 'sha256', digest: 'f8b4bf02d3053710745580b0ba306fa4b7da1386b3975a11768fae33e57b866f' },
      downloadBytes: 51_830_491,
      unpackedBytes: 160_270_372,
    })
    expect(RUNTIME_ASSET_REGISTRY['local-ml-runtime'].targets['win-x64']).toMatchObject({
      hash: { algorithm: 'sha256', digest: 'dddcac49613fa2e32a210b03afc3d27f74547c661f7d6d7eabb9027207a2f234' },
      downloadBytes: 40_936_697,
      unpackedBytes: 134_478_057,
    })
    for (const target of Object.values(RUNTIME_ASSET_REGISTRY['local-ml-runtime'].targets)) {
      expect(target?.criticalPaths).toContain('models/ggml-silero-v6.2.0.bin')
      expect(
        target?.criticalPaths.some((file) => /^node_modules\/@fugood\/node-whisper-[^/]+\/index\.node$/.test(file))
      ).toBe(true)
    }
  })

  it('matches the exact versions and representative script pins', () => {
    expect(RUNTIME_ASSET_REGISTRY['codex-runtime']).toMatchObject({ version: '0.155.1' })
    expect(RUNTIME_ASSET_REGISTRY['codex-runtime'].targets['mac-arm64']?.hash.digest).toBe(
      'cYxzGcRRoBrncyHlR8ed4yXwcoVJZC1pipGULSyJkGFKXJw/Uu57BklvzayuAptjJIipamnOk32CfUkk1F0bLw=='
    )
    expect(RUNTIME_ASSET_REGISTRY['github-copilot-runtime']).toMatchObject({ version: '1.0.71' })
    expect(RUNTIME_ASSET_REGISTRY['local-ml-runtime']).toMatchObject({ version: '2.17.2-3' })
  })

  it('accepts the real archive size of every fetched target', () => {
    // Measured sizes of the pinned (immutable) archives; a cap below these blocks the install.
    const measured: Record<string, Record<string, number>> = {
      'codex-runtime': {
        'mac-arm64': 127_465_533,
        'mac-x64': 135_811_357,
        'linux-arm64': 135_126_766,
        'linux-x64': 142_140_011,
        'win-arm64': 135_509_012,
        'win-x64': 145_165_338,
      },
      'github-copilot-runtime': {
        'mac-arm64': 130_336_069,
        'mac-x64': 146_101_321,
        'linux-arm64': 147_266_596,
        'linux-x64': 142_982_140,
        'win-arm64': 131_060_040,
        'win-x64': 130_154_451,
      },
    }
    for (const [id, sizes] of Object.entries(measured))
      for (const [targetId, size] of Object.entries(sizes)) {
        const definition = RUNTIME_ASSET_REGISTRY[id as keyof typeof RUNTIME_ASSET_REGISTRY] as RuntimeAssetDefinition
        const target = definition.targets[targetId as RuntimeTargetId]
        expect(target?.maxDownloadBytes, `${id}/${targetId}`).toBeGreaterThanOrEqual(size)
        expect(target?.unpackedBytes, `${id}/${targetId}`).toBeGreaterThan(0)
      }
  })

  it('pins the Whisper model as one Hugging Face file for every local ML target', () => {
    const model = RUNTIME_ASSET_REGISTRY['whisper-model']
    expect(model.version).toBe('large-v3-turbo-q5')
    expect(Object.keys(model.targets).sort()).toEqual(
      Object.keys(RUNTIME_ASSET_REGISTRY['local-ml-runtime'].targets).sort()
    )
    for (const target of Object.values(model.targets)) {
      expect(target).toMatchObject({
        url: 'https://huggingface.co/ggerganov/whisper.cpp/resolve/5359861c739e955e79d9a303bcbc70fb988958b1/ggml-large-v3-turbo-q5_0.bin',
        archive: 'file',
        fileName: WHISPER_MODEL_FILE,
        hash: {
          algorithm: 'sha256',
          encoding: 'hex',
          digest: '394221709cd5ad1f40c46e6031ca61bce88931e6e088c188294c6d5a55ffa7e2',
        },
        downloadBytes: 574_041_195,
        maxDownloadBytes: 574_041_195,
        unpackedBytes: 574_041_195,
        criticalPaths: [WHISPER_MODEL_FILE],
      })
    }
  })

  it('pins the wake model like the dictation model, as one file on every local ML target', () => {
    const wake = RUNTIME_ASSET_REGISTRY['wake-model']
    expect(wake.version).toBe('small-q5-1')
    expect(Object.keys(wake.targets).sort()).toEqual(
      Object.keys(RUNTIME_ASSET_REGISTRY['whisper-model'].targets).sort()
    )
    for (const target of Object.values(wake.targets)) {
      expect(target).toMatchObject({
        archive: 'file',
        fileName: 'ggml-small-q5_1.bin',
        criticalPaths: ['ggml-small-q5_1.bin'],
        downloadBytes: 190_085_487,
      })
      expect(target?.url).toContain('/resolve/5359861c739e955e79d9a303bcbc70fb988958b1/ggml-small-q5_1.bin')
      expect(target?.hash.digest).toBe('ae85e4a935d7a567bd102fe55afc16bb595bdb618e11b2fc7591bc08120411bb')
    }
  })

  it('pins the Claude Code runtime the installed Agent SDK bundles, for the Linux targets bots run on', () => {
    const sdkEntry = createRequire(import.meta.url).resolve('@anthropic-ai/claude-agent-sdk')
    const sdk = JSON.parse(readFileSync(path.join(path.dirname(sdkEntry), 'package.json'), 'utf8')) as {
      claudeCodeVersion?: string
    }
    expect(CLAUDE_CODE_PINNED_VERSION).toBe(sdk.claudeCodeVersion)
    const definition = RUNTIME_ASSET_REGISTRY['claude-code-runtime']
    expect(definition.version).toBe(CLAUDE_CODE_PINNED_VERSION)
    expect(Object.keys(definition.targets).sort()).toEqual(['linux-arm64', 'linux-x64'])
    for (const id of ['linux-arm64', 'linux-x64'] as const) {
      expect(definition.targets[id]).toMatchObject({
        url: claudeCodeArtifactUrl(CLAUDE_CODE_PINNED_VERSION, id),
        archive: 'tar.gz',
        hash: { algorithm: 'sha512', encoding: 'base64' },
        stripPrefix: 'package',
        criticalPaths: ['claude', 'package.json'],
        executablePath: 'claude',
      })
    }
    expect(definition.targets['linux-arm64']?.maxDownloadBytes).toBeGreaterThanOrEqual(176_189_557)
    expect(definition.targets['linux-x64']?.maxDownloadBytes).toBeGreaterThanOrEqual(175_385_311)
  })

  it('pins the Antigravity CLI for every desktop target', () => {
    const definition = RUNTIME_ASSET_REGISTRY['antigravity-acp-runtime']
    expect(definition.version).toBe('1.5.20')
    expect(Object.keys(definition.targets).sort()).toEqual([...RUNTIME_TARGET_IDS].sort())
    for (const [id, target] of Object.entries(definition.targets)) {
      const windows = id.startsWith('win-')
      expect(target?.url).toMatch(
        /^https:\/\/storage\.googleapis\.com\/antigravity-public\/antigravity-cli\/1\.5\.20-[0-9]+\/(darwin|linux|windows)-(arm|x64)\/cli_[a-z0-9_]+\.(tar\.gz|exe)$/
      )
      expect(target?.archive).toBe(windows ? 'file' : 'tar.gz')
      expect(target?.hash).toMatchObject({ algorithm: 'sha512', encoding: 'base64' })
      expect(Buffer.from(target?.hash.digest ?? '', 'base64')).toHaveLength(64)
      expect(target?.criticalPaths).toContain(target?.executablePath)
      expect(target?.maxDownloadBytes).toBeGreaterThanOrEqual(target?.downloadBytes ?? Number.POSITIVE_INFINITY)
    }
    expect(definition.targets['win-x64']?.executablePath).toBe('antigravity.exe')
    expect(definition.targets['linux-x64']?.executablePath).toBe('antigravity')
    expect(definition.targets['mac-arm64']).toMatchObject({
      url: 'https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.20-6722198040346624/darwin-arm/cli_mac_arm64.tar.gz',
      hash: { digest: 'BuhqbPbXojuBIoZ1YDvXVQvbXUkdePsBEA2tiICwfodDXED2Njmb80N6s3dxLV018YAEHHMkuKHEhgQo5gd5wA==' },
      downloadBytes: 85_995_047,
      unpackedBytes: 260_000_000,
    })
    expect(isUpdatableRuntimeAssetId('antigravity-acp-runtime')).toBe(true)
  })

  it('maps supported hosts and rejects unsupported targets', () => {
    expect(hostRuntimeTarget('darwin', 'arm64')).toBe('mac-arm64')
    expect(hostRuntimeTarget('win32', 'x64')).toBe('win-x64')
    expect(() => hostRuntimeTarget('freebsd', 'x64')).toThrow(/unsupported/i)
  })
})
