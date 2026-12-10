import { ArtifactHostError } from './errors.js'
import { MAX_FOLDER_DEPTH, MAX_FOLDER_NAME_CHARS, MAX_TAG_NAME_CHARS } from './limits.js'

export const ARTIFACT_TAG_COLORS = ['slate', 'blue', 'emerald', 'amber', 'rose', 'violet', 'cyan', 'orange'] as const
export type TagColor = (typeof ARTIFACT_TAG_COLORS)[number]

const CHROMATIC_TAG_COLORS = ARTIFACT_TAG_COLORS.filter((color): color is Exclude<TagColor, 'slate'> => color !== 'slate')
const CONTROL_CHARS = /\p{Cc}/u

/** Trims and validates a single folder name segment; slashes are forbidden so paths remain unambiguous. */
export function normalizeFolderName(raw: string): string {
  const name = raw.trim()
  if (!name) throw new ArtifactHostError('invalid_input', 'Folder name cannot be empty')
  if (name.length > MAX_FOLDER_NAME_CHARS)
    throw new ArtifactHostError('invalid_input', `Folder name exceeds ${MAX_FOLDER_NAME_CHARS} characters`)
  if (CONTROL_CHARS.test(name)) throw new ArtifactHostError('invalid_input', 'Folder name must be a single line')
  if (name.includes('/')) throw new ArtifactHostError('invalid_input', 'Folder name cannot contain "/"')
  return name
}

/** Trims, collapses internal spaces, and validates a tag label. */
export function normalizeTagName(raw: string): string {
  if (CONTROL_CHARS.test(raw)) throw new ArtifactHostError('invalid_input', 'Tag name must be a single line')
  const name = raw.trim().replace(/\s+/g, ' ')
  if (!name) throw new ArtifactHostError('invalid_input', 'Tag name cannot be empty')
  if (name.length > MAX_TAG_NAME_CHARS)
    throw new ArtifactHostError('invalid_input', `Tag name exceeds ${MAX_TAG_NAME_CHARS} characters`)
  return name
}

/** Splits a slash-separated folder path (e.g. "Clients/Acme") into validated segments. */
export function parseFolderPathSegments(raw: string): string[] {
  const outer = raw.trim()
  let start = 0
  let end = outer.length
  while (start < end && outer.charCodeAt(start) === 47) start++
  while (end > start && outer.charCodeAt(end - 1) === 47) end--
  const trimmed = outer.slice(start, end)
  if (!trimmed) throw new ArtifactHostError('invalid_input', 'Folder path cannot be empty')
  const parts = trimmed.split('/')
  if (parts.length > MAX_FOLDER_DEPTH)
    throw new ArtifactHostError('limit_reached', `Folder path exceeds ${MAX_FOLDER_DEPTH} levels`)
  return parts.map((segment) => {
    if (!segment.trim()) throw new ArtifactHostError('invalid_input', 'Folder path contains an empty segment')
    return normalizeFolderName(segment)
  })
}

/** Picks a stable chromatic palette color for an implicitly created tag from its case-folded name. */
export function autoTagColor(name: string): TagColor {
  const key = name.trim().toLowerCase()
  let hash = 0x811c9dc5
  for (let i = 0; i < key.length; i++) {
    hash ^= key.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return CHROMATIC_TAG_COLORS[hash % CHROMATIC_TAG_COLORS.length]!
}
