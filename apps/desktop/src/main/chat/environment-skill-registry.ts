/**
 * Owner-authorized registry of shared environment skills in bot mode.
 *
 * Bots inside a shared environment run as the same Linux user, so read-only permissions on `~/.agents/skills`,
 * `~/.claude/skills` and `~/.codex/skills` stop accidental writes, while this persisted allowlist guarantees that even
 * a command that overrides directory permissions cannot leak a rogue skill into other bots' catalogs.
 *
 * Pre-existing skills on disk are captured once on the first start after upgrading; afterwards only owner operations
 * (Environment Settings, provisioning, or promoting a bot's own skill) add or remove names.
 */
import { getAppSetting, setAppSetting } from '../store'
import { listUnfilteredGlobalSkillNames, normalizedSkillName, setGlobalSkillNameFilter } from './skills'

export const AUTHORIZED_ENV_SKILLS_KEY = 'fleet.environment.skills.authorized.v1'

function readAuthorizedNames(): Set<string> | null {
  const raw = getAppSetting(AUTHORIZED_ENV_SKILLS_KEY)
  if (raw == null) return null
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return new Set()
    const out = new Set<string>()
    for (const item of parsed) {
      if (typeof item !== 'string') continue
      const name = normalizedSkillName(item)
      if (name) out.add(name)
    }
    return out
  } catch {
    return new Set()
  }
}

function writeAuthorizedNames(names: ReadonlySet<string>): void {
  setAppSetting(AUTHORIZED_ENV_SKILLS_KEY, JSON.stringify([...names].sort()))
}

/**
 * Bootstraps the owner-authorized environment skill list (once per environment) from pre-existing global skills on
 * disk, then activates the host discovery filter so unauthorized folders written by bots are ignored.
 */
export async function initAuthorizedEnvironmentSkills(home: string): Promise<void> {
  if (readAuthorizedNames() === null) {
    const existing = new Set(
      (await listUnfilteredGlobalSkillNames(home)).map((name) => normalizedSkillName(name)).filter(Boolean)
    )
    writeAuthorizedNames(existing)
  }
  setGlobalSkillNameFilter((name) => isAuthorizedEnvironmentSkill(name))
}

/** Deactivates the in-memory host discovery filter (used on environment shutdown). */
export function clearAuthorizedEnvironmentSkillsFilter(): void {
  setGlobalSkillNameFilter(null)
}

export function isAuthorizedEnvironmentSkill(name: string): boolean {
  const authorized = readAuthorizedNames()
  if (authorized === null) return true
  const norm = normalizedSkillName(name)
  return Boolean(norm && authorized.has(norm))
}

/** Records a skill created, installed, or promoted by the owner into the shared environment. */
export function authorizeEnvironmentSkill(name: string): void {
  const authorized = readAuthorizedNames()
  if (authorized === null) return
  const norm = normalizedSkillName(name)
  if (!norm || authorized.has(norm)) return
  authorized.add(norm)
  writeAuthorizedNames(authorized)
}

/** Removes a skill deleted by the owner from the shared environment allowlist. */
export function revokeEnvironmentSkill(name: string): void {
  const authorized = readAuthorizedNames()
  if (authorized === null) return
  const norm = normalizedSkillName(name)
  if (!norm || !authorized.has(norm)) return
  authorized.delete(norm)
  writeAuthorizedNames(authorized)
}
