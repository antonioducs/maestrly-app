import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { it } from 'vitest'

// Require Swift on macOS CI and also exercise the native decoder on Linux when Swift is installed.
const hasSwift =
  process.platform === 'darwin' || (process.platform === 'linux' && spawnSync('swiftc', ['--version']).status === 0)

it.skipIf(!hasSwift)(
  'decodes chunked pairing responses and live events in Swift',
  () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'maestrly-chunks-'))
    try {
      const binary = path.join(dir, 'test-decoder')
      execFileSync('swiftc', [
        path.resolve(import.meta.dirname, '../modules/maestrly-pinned-transport/ios/ChunkedDecoder.swift'),
        path.resolve(import.meta.dirname, 'ChunkedDecoderTests.swift'),
        '-o',
        binary,
      ])
      execFileSync(binary, [], { cwd: dir })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  },
  60_000
)
