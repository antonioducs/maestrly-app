/** Pure Drive-style folder navigation, tag filtering, and drag-and-drop rules. No React, so tested directly. */
import {
  type ArtifactFolderView,
  type ArtifactListItem,
  type ArtifactTagColor,
  type ArtifactTagView,
  MAX_ARTIFACT_FOLDER_DEPTH,
} from '../../../shared/artifacts'

export interface TagColorStyle {
  bg: string
  text: string
  border: string
  dot: string
}

/** Harmonious dark-mode palette classes for each of the 8 fixed artifact tag colors. */
export const TAG_COLOR_STYLES: Record<ArtifactTagColor, TagColorStyle> = {
  slate: {
    bg: 'bg-zinc-500/15',
    text: 'text-zinc-300',
    border: 'border-zinc-500/30',
    dot: 'bg-zinc-400',
  },
  blue: {
    bg: 'bg-blue-500/15',
    text: 'text-blue-300',
    border: 'border-blue-500/30',
    dot: 'bg-blue-400',
  },
  emerald: {
    bg: 'bg-emerald-500/15',
    text: 'text-emerald-300',
    border: 'border-emerald-500/30',
    dot: 'bg-emerald-400',
  },
  amber: {
    bg: 'bg-amber-500/15',
    text: 'text-amber-300',
    border: 'border-amber-500/30',
    dot: 'bg-amber-400',
  },
  rose: {
    bg: 'bg-rose-500/15',
    text: 'text-rose-300',
    border: 'border-rose-500/30',
    dot: 'bg-rose-400',
  },
  violet: {
    bg: 'bg-violet-500/15',
    text: 'text-violet-300',
    border: 'border-violet-500/30',
    dot: 'bg-violet-400',
  },
  cyan: {
    bg: 'bg-cyan-500/15',
    text: 'text-cyan-300',
    border: 'border-cyan-500/30',
    dot: 'bg-cyan-400',
  },
  orange: {
    bg: 'bg-orange-500/15',
    text: 'text-orange-300',
    border: 'border-orange-500/30',
    dot: 'bg-orange-400',
  },
}

/** Ordered ancestor trail from root to `currentFolderId`; empty at root or when the ID is missing. */
export function folderBreadcrumb(
  folders: readonly ArtifactFolderView[],
  currentFolderId: string | null
): ArtifactFolderView[] {
  if (!currentFolderId) return []
  const byId = new Map(folders.map((folder) => [folder.id, folder]))
  const trail: ArtifactFolderView[] = []
  const seen = new Set<string>()
  let cursor: string | null = currentFolderId
  while (cursor && !seen.has(cursor)) {
    seen.add(cursor)
    const folder = byId.get(cursor)
    if (!folder) return []
    trail.push(folder)
    cursor = folder.parentId
  }
  return trail.reverse()
}

/** Every folder ID in the subtree rooted at `folderId` (including `folderId` itself). */
export function folderDescendantIds(folders: readonly ArtifactFolderView[], folderId: string): Set<string> {
  const children = new Map<string, string[]>()
  for (const folder of folders) {
    if (!folder.parentId) continue
    const list = children.get(folder.parentId) ?? []
    list.push(folder.id)
    children.set(folder.parentId, list)
  }
  const result = new Set<string>([folderId])
  const queue = [folderId]
  while (queue.length) {
    const id = queue.shift()!
    for (const childId of children.get(id) ?? []) {
      if (!result.has(childId)) {
        result.add(childId)
        queue.push(childId)
      }
    }
  }
  return result
}

/** Finds the closest ancestor in `previousTrailIds` that still exists after a refresh, or null (root). */
export function nearestSurvivingFolderId(
  folders: readonly ArtifactFolderView[],
  previousTrailIds: readonly string[]
): string | null {
  const present = new Set(folders.map((folder) => folder.id))
  for (let index = previousTrailIds.length - 1; index >= 0; index--) {
    const candidate = previousTrailIds[index]!
    if (present.has(candidate)) return candidate
  }
  return null
}

/** Direct child folders of `currentFolderId`, sorted alphabetically by locale. */
export function visibleFolders(
  folders: readonly ArtifactFolderView[],
  currentFolderId: string | null,
  locale: string
): ArtifactFolderView[] {
  return folders
    .filter((folder) => folder.parentId === currentFolderId)
    .sort((a, b) => a.name.localeCompare(b.name, locale) || a.id.localeCompare(b.id))
}

/** Pre-order flattened tree of folders with 0-based indentation depth, for folder picker dialogs. */
export function folderTreeOptions(
  folders: readonly ArtifactFolderView[],
  locale: string
): Array<{ folder: ArtifactFolderView; depth: number }> {
  const byParent = new Map<string | null, ArtifactFolderView[]>()
  for (const folder of folders) {
    const list = byParent.get(folder.parentId) ?? []
    list.push(folder)
    byParent.set(folder.parentId, list)
  }
  for (const list of byParent.values()) list.sort((a, b) => a.name.localeCompare(b.name, locale))
  const out: Array<{ folder: ArtifactFolderView; depth: number }> = []
  const seen = new Set<string>()
  const walk = (parentId: string | null, depth: number) => {
    for (const folder of byParent.get(parentId) ?? []) {
      if (seen.has(folder.id)) continue
      seen.add(folder.id)
      out.push({ folder, depth })
      walk(folder.id, depth + 1)
    }
  }
  walk(null, 0)
  return out
}

/** True when no search query, tag filter, project filter, or activity filter is active (Drive browsing mode). */
export function isBrowsingMode(options: {
  query: string
  selectedTags: readonly string[]
  project: string
  newsOnly?: boolean
}): boolean {
  return (
    options.query.trim() === '' &&
    options.selectedTags.length === 0 &&
    options.project === 'all' &&
    !options.newsOnly
  )
}

/** Height of the subtree rooted at `folderId` (a leaf folder has height 1). */
function folderSubtreeHeight(folders: readonly ArtifactFolderView[], folderId: string): number {
  const children = new Map<string, string[]>()
  for (const folder of folders) {
    if (!folder.parentId) continue
    const list = children.get(folder.parentId) ?? []
    list.push(folder.id)
    children.set(folder.parentId, list)
  }
  const seen = new Set<string>()
  const height = (id: string): number => {
    if (seen.has(id)) return 0
    seen.add(id)
    let best = 0
    for (const child of children.get(id) ?? []) best = Math.max(best, height(child))
    return best + 1
  }
  return height(folderId)
}

/** True when moving `draggedFolderId` into `targetFolderId` (null = root) is valid and changes its parent. */
export function canDropFolder(
  folders: readonly ArtifactFolderView[],
  draggedFolderId: string,
  targetFolderId: string | null
): boolean {
  const dragged = folders.find((folder) => folder.id === draggedFolderId)
  if (!dragged) return false
  if (dragged.parentId === targetFolderId) return false
  if (targetFolderId === null) return true
  if (draggedFolderId === targetFolderId) return false
  const target = folders.find((folder) => folder.id === targetFolderId)
  if (!target) return false
  if ((dragged.server?.id ?? null) !== (target.server?.id ?? null)) return false
  if (folderDescendantIds(folders, draggedFolderId).has(targetFolderId)) return false
  return target.depth + folderSubtreeHeight(folders, draggedFolderId) <= MAX_ARTIFACT_FOLDER_DEPTH
}

/** True when moving `artifactIds` into `targetFolderId` (null = root) is same-server and moves at least one item. */
export function canDropArtifacts(
  items: readonly ArtifactListItem[],
  folders: readonly ArtifactFolderView[],
  artifactIds: readonly string[],
  targetFolderId: string | null
): boolean {
  if (artifactIds.length === 0) return false
  const byId = new Map(items.map((entry) => [entry.id, entry]))
  const targets = artifactIds.flatMap((id) => {
    const entry = byId.get(id)
    return entry ? [entry] : []
  })
  if (targets.length === 0) return false
  if (targetFolderId !== null) {
    const dest = folders.find((folder) => folder.id === targetFolderId)
    if (!dest) return false
    const destServer = dest.server?.id ?? null
    if (targets.some((entry) => (entry.server?.id ?? null) !== destServer)) return false
  }
  return targets.some((entry) => entry.folderId !== targetFolderId)
}

/** Drops tag filters whose tag no longer exists anywhere on the server(s). */
export function pruneSelectedTags(
  selectedTags: readonly string[],
  availableTags: readonly ArtifactTagView[]
): string[] {
  if (selectedTags.length === 0) return []
  const present = new Set(availableTags.map((tag) => tag.name.toLowerCase()))
  return selectedTags.filter((name) => present.has(name.toLowerCase()))
}

/** Tri-state tag membership across a batch of selected artifacts (`all`, `some`, or `none`). */
export function batchTagStates(items: readonly ArtifactListItem[], tagId: string): 'all' | 'some' | 'none' {
  if (items.length === 0) return 'none'
  let count = 0
  for (const item of items) {
    if (item.tags.some((tag) => tag.id === tagId)) count++
  }
  if (count === 0) return 'none'
  return count === items.length ? 'all' : 'some'
}
