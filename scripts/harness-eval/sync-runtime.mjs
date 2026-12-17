import { cpSync, existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { base, installedRuntimes, materializedCodex } from './environment.mjs'

// Rebuilds the CLI arm's runtime from the binaries the isolated Maestrly installed, so both arms run the same
// Codex and Antigravity versions. Run it after the Maestrly logins, which install those runtimes.
process.umask(0o077)
if (process.env.CI) throw Error('Run outside CI')
const runtimes = installedRuntimes()
const stage = mkdtempSync(join(base, 'runtime-sync-'))
try {
  cpSync(runtimes.codex.dir, stage, { recursive: true })
  cpSync(join(runtimes.antigravity.dir, 'antigravity'), join(stage, 'bin', 'antigravity'))
  const versions = { codex: runtimes.codex.version, antigravity: runtimes.antigravity.version }
  writeFileSync(join(stage, 'versions.json'), JSON.stringify(versions) + '\n')
  const target = join(base, 'runtime')
  const previous = stage + '-previous'
  if (existsSync(target)) renameSync(target, previous)
  renameSync(stage, target)
  rmSync(previous, { recursive: true, force: true })
  console.log('CLI runtime synced:', versions)
} catch (error) {
  rmSync(stage, { recursive: true, force: true })
  throw error
}
// An unpackaged desktop runs Codex from this ignored path before its pinned npm package (runtime-resolver.ts). Without
// it the dev build runs an older client than a packaged app, and the server withholds newer models from it.
mkdirSync(dirname(materializedCodex), { recursive: true })
rmSync(materializedCodex, { recursive: true, force: true })
symlinkSync(runtimes.codex.dir, materializedCodex)
console.log('Desktop Codex runtime linked:', runtimes.codex.version)
