import {
  type ArtifactAdmin,
  ArtifactHostError,
  type FolderRecord,
  parseFolderPathSegments,
  type TagRecord,
} from '@maestrly/artifact-host'
import type { ArtifactFolderView, ArtifactTagView } from '../../shared/artifacts'
import type { FleetServerId } from '../../shared/fleet-servers'
import { type ArtifactSource, serverUnavailable } from './sources'

/** True unless the source explicitly declares that its gateway predates `artifacts-organization`. */
export function sourceSupportsOrganization(source: ArtifactSource): boolean {
  return source.supportsOrganization ? source.supportsOrganization() : true
}

/**
 * Runs an organization RPC against a source, translating an older gateway's "Unknown or denied admin call" into
 * `server_unsupported` so bots and workspaces hosts report the right reason too.
 */
export async function callOrganization<T>(
  source: ArtifactSource,
  serverName: string | undefined,
  fn: (admin: ArtifactAdmin) => Promise<T>
): Promise<T> {
  if (!sourceSupportsOrganization(source)) throw serverUnavailable('server_unsupported', serverName)
  const admin = await source.admin()
  try {
    return await fn(admin)
  } catch (error) {
    if (error instanceof ArtifactHostError && error.code === 'invalid_input' && /unknown or denied/i.test(error.message))
      throw serverUnavailable('server_unsupported', serverName)
    throw error
  }
}

/** Loads tags for a source if it supports organization; older or unreachable sources return an empty list. */
export async function safeListTags(source: ArtifactSource): Promise<TagRecord[]> {
  if (!sourceSupportsOrganization(source)) return []
  try {
    return await (await source.admin()).listTags()
  } catch (error) {
    if (error instanceof ArtifactHostError && error.code === 'invalid_input' && /unknown or denied/i.test(error.message))
      return []
    return []
  }
}

/** Loads folders for a source if it supports organization; older or unreachable sources return an empty list. */
export async function safeListFolders(source: ArtifactSource): Promise<FolderRecord[]> {
  if (!sourceSupportsOrganization(source)) return []
  try {
    return await (await source.admin()).listFolders()
  } catch (error) {
    if (error instanceof ArtifactHostError && error.code === 'invalid_input' && /unknown or denied/i.test(error.message))
      return []
    return []
  }
}

/** Resolves an existing folder by slash-separated path (case-insensitive per segment), or null if any segment is missing. */
export async function resolveFolderPath(admin: ArtifactAdmin, rawPath: string): Promise<FolderRecord | null> {
  const segments = parseFolderPathSegments(rawPath)
  const folders = await admin.listFolders()
  let parentId: string | null = null
  let current: FolderRecord | null = null
  for (const segment of segments) {
    const lower = segment.toLowerCase()
    current =
      folders.find((folder) => folder.parentId === parentId && folder.name.toLowerCase() === lower) ?? null
    if (!current) return null
    parentId = current.id
  }
  return current
}

/**
 * Walks a slash-separated path case-insensitively, reusing existing segments and creating any missing ones in order.
 * Retries lookup once per segment if another caller creates the same folder concurrently.
 */
export async function ensureFolderPath(admin: ArtifactAdmin, rawPath: string): Promise<FolderRecord> {
  const segments = parseFolderPathSegments(rawPath)
  let folders = await admin.listFolders()
  let parentId: string | null = null
  let current: FolderRecord | null = null
  for (const segment of segments) {
    const lower = segment.toLowerCase()
    let match = folders.find((folder) => folder.parentId === parentId && folder.name.toLowerCase() === lower) ?? null
    if (!match) {
      try {
        match = await admin.createFolder({ name: segment, parentId })
        folders.push(match)
      } catch (error) {
        if (error instanceof ArtifactHostError && error.code === 'already_exists') {
          folders = await admin.listFolders()
          match =
            folders.find((folder) => folder.parentId === parentId && folder.name.toLowerCase() === lower) ?? null
          if (!match) throw error
        } else {
          throw error
        }
      }
    }
    current = match
    parentId = match.id
  }
  return current!
}

export function toFolderView(
  folder: FolderRecord,
  server: { id: FleetServerId; name: string } | null
): ArtifactFolderView {
  return { ...folder, server }
}

export function toTagView(tag: TagRecord, server: { id: FleetServerId; name: string } | null): ArtifactTagView {
  return { ...tag, server }
}
