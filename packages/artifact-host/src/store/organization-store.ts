import type { DatabaseSync, SQLInputValue } from 'node:sqlite'
import { ArtifactHostError } from '../errors.js'
import { newArtifactId } from '../ids.js'
import { MAX_FOLDER_DEPTH, MAX_FOLDERS, MAX_TAGS, MAX_TAGS_PER_ARTIFACT } from '../limits.js'
import { autoTagColor, normalizeFolderName, normalizeTagName, type TagColor } from '../organization.js'
import { transaction } from './db.js'

export interface FolderRecord {
  id: string
  name: string
  parentId: string | null
  path: string
  depth: number
  directArtifactCount: number
  totalArtifactCount: number
  directSubfolderCount: number
  createdAt: number
  updatedAt: number
}

export interface TagRecord {
  id: string
  name: string
  color: TagColor
  artifactCount: number
  createdAt: number
  updatedAt: number
}

export interface DeleteFolderResult {
  deleted: boolean
  movedArtifacts: number
  deletedFolders: number
}

export interface OrganizeArtifactsResult {
  updated: string[]
  missing: string[]
}

export interface SetArtifactTagsChange {
  set?: string[]
  add?: string[]
  remove?: string[]
  by?: 'id' | 'name'
}

export interface SetArtifactTagsResult extends OrganizeArtifactsResult {
  tags: TagRecord[]
}

type Row = Record<string, unknown>

interface RawFolder {
  id: string
  name: string
  parentId: string | null
  createdAt: number
  updatedAt: number
}

const toRawFolder = (row: Row): RawFolder => ({
  id: row.id as string,
  name: row.name as string,
  parentId: (row.parent_id as string | null) ?? null,
  createdAt: row.created_at as number,
  updatedAt: row.updated_at as number,
})

const toTag = (row: Row): TagRecord => ({
  id: row.id as string,
  name: row.name as string,
  color: row.color as TagColor,
  artifactCount: Number(row.artifact_count ?? 0),
  createdAt: row.created_at as number,
  updatedAt: row.updated_at as number,
})

const placeholders = (count: number) => Array.from({ length: count }, () => '?').join(', ')

/** Synchronous queries for nested folders, colored tags, and artifact organization on one host database. */
export class OrganizationStore {
  constructor(readonly db: DatabaseSync) {}

  private rawFolders(): RawFolder[] {
    return (this.db.prepare('SELECT id, name, parent_id, created_at, updated_at FROM folders').all() as Row[]).map(
      toRawFolder
    )
  }

  private buildFolderRecords(): FolderRecord[] {
    const raw = this.rawFolders()
    if (raw.length === 0) return []
    const byId = new Map(raw.map((folder) => [folder.id, folder]))
    const children = new Map<string, string[]>()
    for (const folder of raw) {
      if (folder.parentId) {
        const list = children.get(folder.parentId) ?? []
        list.push(folder.id)
        children.set(folder.parentId, list)
      }
    }

    const directCounts = new Map<string, number>()
    for (const row of this.db
      .prepare('SELECT folder_id, COUNT(*) AS n FROM artifacts WHERE folder_id IS NOT NULL GROUP BY folder_id')
      .all() as Row[]) {
      directCounts.set(row.folder_id as string, Number(row.n))
    }

    const pathCache = new Map<string, { path: string; depth: number }>()
    const resolvePath = (id: string, seen = new Set<string>()): { path: string; depth: number } => {
      const cached = pathCache.get(id)
      if (cached) return cached
      const folder = byId.get(id)!
      if (!folder.parentId || !byId.has(folder.parentId) || seen.has(folder.parentId)) {
        const result = { path: folder.name, depth: 1 }
        pathCache.set(id, result)
        return result
      }
      seen.add(id)
      const parent = resolvePath(folder.parentId, seen)
      const result = { path: `${parent.path}/${folder.name}`, depth: parent.depth + 1 }
      pathCache.set(id, result)
      return result
    }

    const totalCache = new Map<string, number>()
    const resolveTotal = (id: string, seen = new Set<string>()): number => {
      const cached = totalCache.get(id)
      if (cached !== undefined) return cached
      seen.add(id)
      let total = directCounts.get(id) ?? 0
      for (const childId of children.get(id) ?? []) {
        if (!seen.has(childId)) total += resolveTotal(childId, seen)
      }
      totalCache.set(id, total)
      return total
    }

    return raw
      .map((folder) => {
        const { path, depth } = resolvePath(folder.id)
        return {
          id: folder.id,
          name: folder.name,
          parentId: folder.parentId,
          path,
          depth,
          directArtifactCount: directCounts.get(folder.id) ?? 0,
          totalArtifactCount: resolveTotal(folder.id),
          directSubfolderCount: (children.get(folder.id) ?? []).length,
          createdAt: folder.createdAt,
          updatedAt: folder.updatedAt,
        }
      })
      .sort((a, b) => a.path.toLowerCase().localeCompare(b.path.toLowerCase()) || a.id.localeCompare(b.id))
  }

  listFolders(): FolderRecord[] {
    return this.buildFolderRecords()
  }

  getFolder(id: string): FolderRecord | null {
    const exists = this.db.prepare('SELECT 1 FROM folders WHERE id = ?').get(id)
    if (!exists) return null
    return this.buildFolderRecords().find((folder) => folder.id === id) ?? null
  }

  hasFolder(id: string): boolean {
    return this.db.prepare('SELECT 1 FROM folders WHERE id = ?').get(id) !== undefined
  }

  /** Returns `folderId` and every nested descendant folder ID below it. */
  descendantFolderIds(folderId: string): string[] {
    const rows = this.db
      .prepare(
        `WITH RECURSIVE subtree(id) AS (
           SELECT id FROM folders WHERE id = ?
           UNION ALL
           SELECT f.id FROM folders f JOIN subtree s ON f.parent_id = s.id
         )
         SELECT id FROM subtree`
      )
      .all(folderId) as Row[]
    return rows.map((row) => row.id as string)
  }

  private folderDepth(id: string): number {
    let depth = 0
    let current: string | null = id
    const seen = new Set<string>()
    while (current) {
      if (seen.has(current)) break
      seen.add(current)
      const row = this.db.prepare('SELECT parent_id FROM folders WHERE id = ?').get(current) as Row | undefined
      if (!row) break
      depth++
      current = (row.parent_id as string | null) ?? null
    }
    return depth
  }

  /** Height of the subtree rooted at `id` (a leaf folder has height 1). */
  private subtreeHeight(id: string): number {
    const row = this.db
      .prepare(
        `WITH RECURSIVE subtree(id, h) AS (
           SELECT id, 1 FROM folders WHERE id = ?
           UNION ALL
           SELECT f.id, s.h + 1 FROM folders f JOIN subtree s ON f.parent_id = s.id
         )
         SELECT MAX(h) AS height FROM subtree`
      )
      .get(id) as Row | undefined
    return Number(row?.height ?? 1)
  }

  private assertUniqueSibling(parentId: string | null, name: string, excludeId?: string): void {
    const row = this.db
      .prepare(
        `SELECT id FROM folders WHERE COALESCE(parent_id, '') = COALESCE(?, '') AND LOWER(name) = LOWER(?)`
      )
      .get(parentId, name) as Row | undefined
    if (row && row.id !== excludeId)
      throw new ArtifactHostError('already_exists', `A folder named "${name}" already exists here`)
  }

  createFolder(input: { id: string; name: string; parentId: string | null; now: number }): FolderRecord {
    const name = normalizeFolderName(input.name)
    return transaction(this.db, () => {
      const count = Number((this.db.prepare('SELECT COUNT(*) AS n FROM folders').get() as Row).n)
      if (count >= MAX_FOLDERS)
        throw new ArtifactHostError('limit_reached', `Folder limit reached (${MAX_FOLDERS})`)
      if (input.parentId !== null) {
        if (!this.hasFolder(input.parentId)) throw new ArtifactHostError('not_found', 'Parent folder not found')
        const depth = this.folderDepth(input.parentId) + 1
        if (depth > MAX_FOLDER_DEPTH)
          throw new ArtifactHostError('limit_reached', `Folders can nest at most ${MAX_FOLDER_DEPTH} levels deep`)
      }
      this.assertUniqueSibling(input.parentId, name)
      this.db
        .prepare('INSERT INTO folders (id, name, parent_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
        .run(input.id, name, input.parentId, input.now, input.now)
      return this.getFolder(input.id)!
    })
  }

  renameFolder(id: string, rawName: string, now: number): FolderRecord {
    const name = normalizeFolderName(rawName)
    return transaction(this.db, () => {
      const row = this.db.prepare('SELECT parent_id FROM folders WHERE id = ?').get(id) as Row | undefined
      if (!row) throw new ArtifactHostError('not_found', 'Folder not found')
      const parentId = (row.parent_id as string | null) ?? null
      this.assertUniqueSibling(parentId, name, id)
      this.db.prepare('UPDATE folders SET name = ?, updated_at = ? WHERE id = ?').run(name, now, id)
      return this.getFolder(id)!
    })
  }

  moveFolder(id: string, parentId: string | null, now: number): FolderRecord {
    return transaction(this.db, () => {
      const row = this.db.prepare('SELECT name, parent_id FROM folders WHERE id = ?').get(id) as Row | undefined
      if (!row) throw new ArtifactHostError('not_found', 'Folder not found')
      const currentParentId = (row.parent_id as string | null) ?? null
      if (currentParentId === parentId) return this.getFolder(id)!
      if (parentId !== null) {
        if (parentId === id) throw new ArtifactHostError('invalid_input', 'A folder cannot be moved into itself')
        if (!this.hasFolder(parentId)) throw new ArtifactHostError('not_found', 'Destination folder not found')
        const descendants = this.descendantFolderIds(id)
        if (descendants.includes(parentId))
          throw new ArtifactHostError('invalid_input', 'A folder cannot be moved into one of its subfolders')
        const targetDepth = this.folderDepth(parentId)
        const height = this.subtreeHeight(id)
        if (targetDepth + height > MAX_FOLDER_DEPTH)
          throw new ArtifactHostError('limit_reached', `Moving this folder exceeds ${MAX_FOLDER_DEPTH} levels`)
      }
      this.assertUniqueSibling(parentId, row.name as string, id)
      this.db.prepare('UPDATE folders SET parent_id = ?, updated_at = ? WHERE id = ?').run(parentId, now, id)
      return this.getFolder(id)!
    })
  }

  /**
   * Deletes `id` and every subfolder nested inside it while moving all contained artifacts safely up to `id`'s parent
   * (or root when top-level), never deleting artifacts or modifying `artifacts.updated_at`.
   */
  deleteFolder(id: string): DeleteFolderResult {
    return transaction(this.db, () => {
      const row = this.db.prepare('SELECT parent_id FROM folders WHERE id = ?').get(id) as Row | undefined
      if (!row) return { deleted: false, movedArtifacts: 0, deletedFolders: 0 }
      const parentId = (row.parent_id as string | null) ?? null
      const subtree = this.descendantFolderIds(id)
      const moved = this.db
        .prepare(`UPDATE artifacts SET folder_id = ? WHERE folder_id IN (${placeholders(subtree.length)})`)
        .run(parentId, ...subtree)
      this.db.prepare('DELETE FROM folders WHERE id = ?').run(id)
      return {
        deleted: true,
        movedArtifacts: Number(moved.changes),
        deletedFolders: subtree.length,
      }
    })
  }

  listTags(): TagRecord[] {
    return (
      this.db
        .prepare(
          `SELECT t.id, t.name, t.color, t.created_at, t.updated_at,
             (SELECT COUNT(*) FROM artifact_tags at WHERE at.tag_id = t.id) AS artifact_count
           FROM tags t
           ORDER BY LOWER(t.name), t.id`
        )
        .all() as Row[]
    ).map(toTag)
  }

  getTag(id: string): TagRecord | null {
    const row = this.db
      .prepare(
        `SELECT t.id, t.name, t.color, t.created_at, t.updated_at,
           (SELECT COUNT(*) FROM artifact_tags at WHERE at.tag_id = t.id) AS artifact_count
         FROM tags t
         WHERE t.id = ?`
      )
      .get(id) as Row | undefined
    return row ? toTag(row) : null
  }

  createTag(input: { id: string; name: string; color?: TagColor; now: number }): TagRecord {
    const name = normalizeTagName(input.name)
    const color = input.color ?? autoTagColor(name)
    return transaction(this.db, () => {
      const existing = this.db.prepare('SELECT id FROM tags WHERE LOWER(name) = LOWER(?)').get(name) as Row | undefined
      if (existing) throw new ArtifactHostError('already_exists', `A tag named "${name}" already exists`)
      const count = Number((this.db.prepare('SELECT COUNT(*) AS n FROM tags').get() as Row).n)
      if (count >= MAX_TAGS) throw new ArtifactHostError('limit_reached', `Tag limit reached (${MAX_TAGS})`)
      this.db
        .prepare('INSERT INTO tags (id, name, color, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
        .run(input.id, name, color, input.now, input.now)
      return this.getTag(input.id)!
    })
  }

  updateTag(id: string, patch: { name?: string; color?: TagColor }, now: number): TagRecord {
    return transaction(this.db, () => {
      const current = this.getTag(id)
      if (!current) throw new ArtifactHostError('not_found', 'Tag not found')
      const nextName = patch.name !== undefined ? normalizeTagName(patch.name) : current.name
      const nextColor = patch.color ?? current.color
      const conflict = this.db.prepare('SELECT id FROM tags WHERE LOWER(name) = LOWER(?)').get(nextName) as
        | Row
        | undefined
      if (conflict && conflict.id !== id)
        throw new ArtifactHostError('already_exists', `A tag named "${nextName}" already exists`)
      this.db
        .prepare('UPDATE tags SET name = ?, color = ?, updated_at = ? WHERE id = ?')
        .run(nextName, nextColor, now, id)
      return this.getTag(id)!
    })
  }

  deleteTag(id: string): boolean {
    return transaction(this.db, () => this.db.prepare('DELETE FROM tags WHERE id = ?').run(id).changes > 0)
  }

  /**
   * Resolves tag names case-insensitively and auto-creates missing ones. Must be called inside a transaction when
   * combined with artifact creation or tag assignment.
   */
  resolveOrCreateTagIds(rawNames: readonly string[], now: number): string[] {
    const unique: Array<{ lower: string; name: string }> = []
    const seen = new Set<string>()
    for (const raw of rawNames) {
      const name = normalizeTagName(raw)
      const lower = name.toLowerCase()
      if (seen.has(lower)) continue
      seen.add(lower)
      unique.push({ lower, name })
    }
    if (unique.length === 0) return []

    const existing = new Map<string, string>()
    for (const row of this.db.prepare('SELECT id, name FROM tags').all() as Row[]) {
      existing.set((row.name as string).toLowerCase(), row.id as string)
    }

    const toCreate = unique.filter((entry) => !existing.has(entry.lower))
    if (existing.size + toCreate.length > MAX_TAGS)
      throw new ArtifactHostError('limit_reached', `Tag limit reached (${MAX_TAGS})`)

    const insert = this.db.prepare('INSERT INTO tags (id, name, color, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
    for (const entry of toCreate) {
      const id = newArtifactId()
      insert.run(id, entry.name, autoTagColor(entry.name), now, now)
      existing.set(entry.lower, id)
    }
    return unique.map((entry) => existing.get(entry.lower)!)
  }

  /** Attaches resolved tag IDs to a newly created artifact inside the caller's transaction. */
  attachTagsInTransaction(artifactId: string, rawNames: readonly string[], now: number): string[] {
    const tagIds = this.resolveOrCreateTagIds(rawNames, now)
    if (tagIds.length > MAX_TAGS_PER_ARTIFACT)
      throw new ArtifactHostError('limit_reached', `An artifact can have at most ${MAX_TAGS_PER_ARTIFACT} tags`)
    const insert = this.db.prepare(
      'INSERT OR IGNORE INTO artifact_tags (artifact_id, tag_id, created_at) VALUES (?, ?, ?)'
    )
    for (const tagId of tagIds) insert.run(artifactId, tagId, now)
    return tagIds
  }

  setArtifactFolder(rawIds: readonly string[], folderId: string | null): OrganizeArtifactsResult {
    const ids = [...new Set(rawIds)]
    return transaction(this.db, () => {
      if (folderId !== null && !this.hasFolder(folderId))
        throw new ArtifactHostError('not_found', 'Folder not found')
      if (ids.length === 0) return { updated: [], missing: [] }
      const present = new Set(
        (
          this.db
            .prepare(`SELECT id FROM artifacts WHERE id IN (${placeholders(ids.length)})`)
            .all(...ids) as Row[]
        ).map((row) => row.id as string)
      )
      const updated: string[] = []
      const missing: string[] = []
      const stmt = this.db.prepare('UPDATE artifacts SET folder_id = ? WHERE id = ?')
      for (const id of ids) {
        if (present.has(id)) {
          stmt.run(folderId, id)
          updated.push(id)
        } else {
          missing.push(id)
        }
      }
      return { updated, missing }
    })
  }

  setArtifactTags(rawIds: readonly string[], change: SetArtifactTagsChange, now: number): SetArtifactTagsResult {
    const ids = [...new Set(rawIds)]
    const by = change.by ?? 'id'
    const hasSet = change.set !== undefined
    const hasAdd = change.add !== undefined && change.add.length > 0
    const hasRemove = change.remove !== undefined && change.remove.length > 0
    if (hasSet && (change.add !== undefined || change.remove !== undefined))
      throw new ArtifactHostError('invalid_input', 'Cannot combine "set" with "add" or "remove"')
    if (!hasSet && !hasAdd && !hasRemove)
      throw new ArtifactHostError('invalid_input', 'Provide at least one tag change')

    return transaction(this.db, () => {
      if (ids.length === 0) return { updated: [], missing: [], tags: [] }
      const present = new Set(
        (
          this.db
            .prepare(`SELECT id FROM artifacts WHERE id IN (${placeholders(ids.length)})`)
            .all(...ids) as Row[]
        ).map((row) => row.id as string)
      )
      const updated = ids.filter((id) => present.has(id))
      const missing = ids.filter((id) => !present.has(id))
      if (updated.length === 0) return { updated, missing, tags: [] }

      const resolveExistingIds = (tagIds: readonly string[]): string[] => {
        const unique = [...new Set(tagIds)]
        if (unique.length === 0) return []
        const found = new Set(
          (
            this.db
              .prepare(`SELECT id FROM tags WHERE id IN (${placeholders(unique.length)})`)
              .all(...unique) as Row[]
          ).map((row) => row.id as string)
        )
        for (const tagId of unique) {
          if (!found.has(tagId)) throw new ArtifactHostError('not_found', 'Tag not found')
        }
        return unique
      }

      const resolveNamesWithoutCreating = (rawNames: readonly string[]): string[] => {
        const lowers = new Set(rawNames.map((raw) => normalizeTagName(raw).toLowerCase()))
        if (lowers.size === 0) return []
        const result: string[] = []
        for (const row of this.db.prepare('SELECT id, name FROM tags').all() as Row[]) {
          if (lowers.has((row.name as string).toLowerCase())) result.push(row.id as string)
        }
        return result
      }

      const involvedIds = new Set<string>()
      const insertLink = this.db.prepare(
        'INSERT OR IGNORE INTO artifact_tags (artifact_id, tag_id, created_at) VALUES (?, ?, ?)'
      )
      const deleteLink = this.db.prepare('DELETE FROM artifact_tags WHERE artifact_id = ? AND tag_id = ?')
      const clearLinks = this.db.prepare('DELETE FROM artifact_tags WHERE artifact_id = ?')

      if (hasSet) {
        const targetIds =
          by === 'name' ? this.resolveOrCreateTagIds(change.set!, now) : resolveExistingIds(change.set!)
        if (targetIds.length > MAX_TAGS_PER_ARTIFACT)
          throw new ArtifactHostError('limit_reached', `An artifact can have at most ${MAX_TAGS_PER_ARTIFACT} tags`)
        for (const id of targetIds) involvedIds.add(id)
        for (const artifactId of updated) {
          clearLinks.run(artifactId)
          for (const tagId of targetIds) insertLink.run(artifactId, tagId, now)
        }
      } else {
        const removeIds = hasRemove
          ? by === 'name'
            ? resolveNamesWithoutCreating(change.remove!)
            : [...new Set(change.remove!)]
          : []
        const addIds = hasAdd
          ? by === 'name'
            ? this.resolveOrCreateTagIds(change.add!, now)
            : resolveExistingIds(change.add!)
          : []
        const removeSet = new Set(removeIds)
        for (const id of addIds) involvedIds.add(id)
        for (const id of removeIds) involvedIds.add(id)

        const currentLinks = this.loadTagsForArtifacts(updated)
        for (const artifactId of updated) {
          const next = new Set(currentLinks.get(artifactId) ?? [])
          for (const tagId of removeSet) next.delete(tagId)
          for (const tagId of addIds) next.add(tagId)
          if (next.size > MAX_TAGS_PER_ARTIFACT)
            throw new ArtifactHostError('limit_reached', `An artifact can have at most ${MAX_TAGS_PER_ARTIFACT} tags`)
          for (const tagId of removeSet) deleteLink.run(artifactId, tagId)
          for (const tagId of addIds) insertLink.run(artifactId, tagId, now)
        }
      }

      const tags =
        involvedIds.size === 0
          ? []
          : (
              this.db
                .prepare(
                  `SELECT t.id, t.name, t.color, t.created_at, t.updated_at,
                     (SELECT COUNT(*) FROM artifact_tags at WHERE at.tag_id = t.id) AS artifact_count
                   FROM tags t
                   WHERE t.id IN (${placeholders(involvedIds.size)})
                   ORDER BY LOWER(t.name), t.id`
                )
                .all(...(Array.from(involvedIds) as SQLInputValue[])) as Row[]
            ).map(toTag)

      return { updated, missing, tags }
    })
  }

  /** Batch-loads ordered tag IDs (sorted by tag name) for a list of artifacts without N+1 queries. */
  loadTagsForArtifacts(artifactIds: readonly string[]): Map<string, string[]> {
    const map = new Map<string, string[]>()
    if (artifactIds.length === 0) return map
    const rows = this.db
      .prepare(
        `SELECT at.artifact_id, at.tag_id
         FROM artifact_tags at
         JOIN tags t ON t.id = at.tag_id
         WHERE at.artifact_id IN (${placeholders(artifactIds.length)})
         ORDER BY LOWER(t.name), t.id`
      )
      .all(...artifactIds) as Row[]
    for (const row of rows) {
      const artifactId = row.artifact_id as string
      const list = map.get(artifactId) ?? []
      list.push(row.tag_id as string)
      map.set(artifactId, list)
    }
    return map
  }
}
