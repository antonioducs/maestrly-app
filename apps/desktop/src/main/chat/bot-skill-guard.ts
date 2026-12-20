/**
 * Protects shared environment skill folders (`~/.agents/skills`, `~/.claude/skills`, `~/.codex/skills`) from bot
 * writes. In a bot environment, bots share `$HOME` and must keep their own skills via `skill_create` / `skill_patch` /
 * `skill_write_file`; only owner operations write to the shared environment skill roots.
 *
 * Pure fs/path + `isBotMode()` only (no store or `skills.ts` imports) so `skill-document.ts` and tool modules can call
 * into it without cycles.
 */
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { isBotMode } from '../fleet/instance/config'

export const GLOBAL_SKILL_ROOT_RELS = ['.agents/skills', '.claude/skills', '.codex/skills'] as const

const DIR_READONLY = 0o555
const DIR_WRITABLE = 0o755
const FILE_READONLY = 0o444
const FILE_EXEC_READONLY = 0o555
const FILE_WRITABLE = 0o644
const FILE_EXEC_WRITABLE = 0o755

let activeEnvironmentHome: string | null = null
const rootWriters = new Map<string, number>()

export function setEnvironmentSkillsHome(home: string | null): void {
  activeEnvironmentHome = home ? path.resolve(home) : null
}

export function environmentSkillsHome(): string | null {
  return activeEnvironmentHome
}

function candidateHomes(home?: string): string[] {
  const homes = new Set<string>()
  if (home) homes.add(path.resolve(home))
  if (activeEnvironmentHome) homes.add(activeEnvironmentHome)
  homes.add(path.resolve(os.homedir()))
  return [...homes]
}

export function environmentSkillRoots(home?: string): string[] {
  const roots = new Set<string>()
  for (const base of candidateHomes(home)) {
    for (const rel of GLOBAL_SKILL_ROOT_RELS) roots.add(path.resolve(base, rel))
  }
  return [...roots]
}

function isSameOrInside(target: string, root: string): boolean {
  const resolvedTarget = path.resolve(target)
  const resolvedRoot = path.resolve(root)
  if (process.platform === 'win32') {
    const t = resolvedTarget.toLowerCase()
    const r = resolvedRoot.toLowerCase()
    return t === r || t.startsWith(r + path.sep)
  }
  return resolvedTarget === resolvedRoot || resolvedTarget.startsWith(resolvedRoot + path.sep)
}

/**
 * Resolves symlinks for `target` even when the leaf does not exist yet: walks up to the nearest existing ancestor,
 * resolves its `realpath`, and rejoins the remaining segments.
 */
async function resolveCanonicalPath(target: string): Promise<string> {
  let current = path.resolve(target)
  const tail: string[] = []
  for (;;) {
    try {
      const real = await fsp.realpath(current)
      return tail.length ? path.join(real, ...tail.reverse()) : real
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return path.resolve(target)
      const parent = path.dirname(current)
      if (parent === current) return path.resolve(target)
      tail.push(path.basename(current))
      current = parent
    }
  }
}

export function isGlobalSkillRoot(rootDir: string, home?: string): boolean {
  const resolved = path.resolve(rootDir)
  return environmentSkillRoots(home).some((root) =>
    process.platform === 'win32' ? root.toLowerCase() === resolved.toLowerCase() : root === resolved
  )
}

/** True when `targetPath` is one of the environment's global skill roots or inside one (following symlinks). */
export async function isProtectedBotSkillPath(targetPath: string, home?: string): Promise<boolean> {
  const resolvedTarget = path.resolve(targetPath)
  const roots = environmentSkillRoots(home)
  if (roots.some((root) => isSameOrInside(resolvedTarget, root))) return true
  const canonicalTarget = await resolveCanonicalPath(resolvedTarget)
  for (const root of roots) {
    if (isSameOrInside(canonicalTarget, root)) return true
    const canonicalRoot = await resolveCanonicalPath(root)
    if (isSameOrInside(canonicalTarget, canonicalRoot)) return true
  }
  return false
}

export const BOT_ENV_SKILL_WRITE_GUIDANCE =
  'Environment skill folders (~/.agents/skills, ~/.claude/skills, ~/.codex/skills) are read-only for bots and shared by every bot in the environment. Use skill_create, skill_patch, or skill_write_file to keep skills of your own instead (your owner can promote them to the environment).'

/** Refuses direct writes/edits to shared environment skill folders in bot mode. */
export async function assertNotProtectedBotSkillPath(
  targetPath: string,
  options?: { home?: string; enforce?: boolean }
): Promise<void> {
  if (!(options?.enforce ?? isBotMode())) return
  if (await isProtectedBotSkillPath(targetPath, options?.home)) {
    throw new Error(`Cannot modify "${targetPath}". ${BOT_ENV_SKILL_WRITE_GUIDANCE}`)
  }
}

async function lstatSafe(target: string) {
  return fsp.lstat(target).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null
    throw error
  })
}

async function chmodSafe(target: string, mode: number): Promise<void> {
  await fsp.chmod(target, mode).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return
    throw error
  })
}

/** Locks a directory tree bottom-up (files first, then dirs), never following symlinks. */
async function lockTreeReadOnly(target: string): Promise<void> {
  const stat = await lstatSafe(target)
  if (!stat || stat.isSymbolicLink()) return
  if (stat.isDirectory()) {
    // Ensure we can traverse before listing entries (handles already-locked nested trees).
    if ((stat.mode & 0o500) !== 0o500) await chmodSafe(target, DIR_WRITABLE)
    const entries = await fsp.readdir(target, { withFileTypes: true }).catch(() => [])
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue
      await lockTreeReadOnly(path.join(target, entry.name))
    }
    await chmodSafe(target, DIR_READONLY)
    return
  }
  if (stat.isFile()) {
    const mode = (stat.mode & 0o111) !== 0 ? FILE_EXEC_READONLY : FILE_READONLY
    await chmodSafe(target, mode)
  }
}

/**
 * Unlocks directories top-down so owner mutations (`mkdir`, `rename`, `unlink`, `rm`) succeed without touching regular
 * files' permissions (preserving `SKILL.md` `ctimeMs` fingerprints read before mutation).
 */
async function unlockDirsOnly(target: string): Promise<void> {
  const stat = await lstatSafe(target)
  if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) return
  await chmodSafe(target, DIR_WRITABLE)
  const entries = await fsp.readdir(target, { withFileTypes: true }).catch(() => [])
  for (const entry of entries) {
    if (entry.isDirectory() && !entry.isSymbolicLink()) {
      await unlockDirsOnly(path.join(target, entry.name))
    }
  }
}

/** Restores writable permissions across a tree top-down, never following symlinks. */
async function unlockTreeWritable(target: string): Promise<void> {
  const stat = await lstatSafe(target)
  if (!stat || stat.isSymbolicLink()) return
  if (stat.isDirectory()) {
    await chmodSafe(target, DIR_WRITABLE)
    const entries = await fsp.readdir(target, { withFileTypes: true }).catch(() => [])
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue
      await unlockTreeWritable(path.join(target, entry.name))
    }
    return
  }
  if (stat.isFile()) {
    const mode = (stat.mode & 0o111) !== 0 ? FILE_EXEC_WRITABLE : FILE_WRITABLE
    await chmodSafe(target, mode)
  }
}

/**
 * Ensures the environment's global skill roots exist as real directories and marks them (and their contents) read-only
 * so bot commands (`bash`, Codex, `npx skills`, scripts) fail with EACCES instead of leaking skills globally.
 */
export async function protectEnvironmentSkillRoots(home: string): Promise<void> {
  if (process.platform === 'win32') return
  const resolvedHome = path.resolve(home)
  for (const rel of GLOBAL_SKILL_ROOT_RELS) {
    const rootDir = path.resolve(resolvedHome, rel)
    const parent = path.dirname(rootDir)
    const parentStat = await lstatSafe(parent)
    if (parentStat?.isSymbolicLink()) continue
    if (!parentStat) await fsp.mkdir(parent, { recursive: true })
    const rootStat = await lstatSafe(rootDir)
    if (rootStat?.isSymbolicLink()) continue
    if (!rootStat)
      await fsp.mkdir(rootDir, { recursive: false }).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'EEXIST') throw error
      })
    await lockTreeReadOnly(rootDir)
  }
}

/** Restores writable permissions on the environment's global skill roots (used when disposing an environment). */
export async function unprotectEnvironmentSkillRoots(home: string): Promise<void> {
  if (process.platform === 'win32') return
  const resolvedHome = path.resolve(home)
  for (const rel of GLOBAL_SKILL_ROOT_RELS) {
    const rootDir = path.resolve(resolvedHome, rel)
    await unlockTreeWritable(rootDir).catch(() => undefined)
  }
}

function matchingEnvironmentSkillRoot(targetDir: string, home?: string): string | null {
  const resolved = path.resolve(targetDir)
  for (const root of environmentSkillRoots(home)) {
    if (isSameOrInside(resolved, root)) return root
  }
  return null
}

/**
 * Runs an owner skill mutation against a read-only environment skill root: unlocks the root and target directories
 * (ref-counted across concurrent mutations), runs `operation`, and re-locks the target tree and root afterward.
 */
export async function withWritableEnvironmentSkillDir<T>(
  targetDir: string,
  operation: () => Promise<T>,
  options?: { home?: string; enforce?: boolean }
): Promise<T> {
  const enforce = options?.enforce ?? (isBotMode() || activeEnvironmentHome !== null)
  if (!enforce || process.platform === 'win32') return operation()
  const root = matchingEnvironmentSkillRoot(targetDir, options?.home)
  if (!root) return operation()
  const resolvedTarget = path.resolve(targetDir)
  const active = rootWriters.get(root) ?? 0
  rootWriters.set(root, active + 1)
  try {
    const rootStat = await lstatSafe(root)
    if (rootStat && !rootStat.isSymbolicLink() && rootStat.isDirectory()) {
      await chmodSafe(root, DIR_WRITABLE)
    }
    if (resolvedTarget !== root) {
      await unlockDirsOnly(resolvedTarget)
    }
    return await operation()
  } finally {
    if (resolvedTarget !== root) {
      await lockTreeReadOnly(resolvedTarget).catch(() => undefined)
    }
    const remaining = (rootWriters.get(root) ?? 1) - 1
    if (remaining <= 0) {
      rootWriters.delete(root)
      const rootStat = await lstatSafe(root).catch(() => null)
      if (rootStat && !rootStat.isSymbolicLink() && rootStat.isDirectory()) {
        await chmodSafe(root, DIR_READONLY).catch(() => undefined)
      }
    } else {
      rootWriters.set(root, remaining)
    }
  }
}
