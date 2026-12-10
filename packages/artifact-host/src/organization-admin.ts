import { ArtifactHostError } from './errors.js'
import { isArtifactId, newArtifactId } from './ids.js'
import {
  artifactIdListInput,
  type CreateFolderInput,
  createFolderInput,
  type CreateTagInput,
  createTagInput,
  parseInput,
  renameFolderName,
  type SetArtifactTagsInput,
  setArtifactTagsInput,
  type UpdateTagInput,
  updateTagInput,
} from './schemas.js'
import type {
  DeleteFolderResult,
  FolderRecord,
  OrganizationStore,
  OrganizeArtifactsResult,
  SetArtifactTagsResult,
  TagRecord,
} from './store/organization-store.js'

/** Owner and agent organization controls: nested folders, colored tags, and artifact assignments. */
export interface OrganizationAdmin {
  listFolders(): Promise<FolderRecord[]>
  createFolder(input: CreateFolderInput): Promise<FolderRecord>
  renameFolder(id: string, name: string): Promise<FolderRecord>
  moveFolder(id: string, parentId: string | null): Promise<FolderRecord>
  deleteFolder(id: string): Promise<DeleteFolderResult>
  listTags(): Promise<TagRecord[]>
  createTag(input: CreateTagInput): Promise<TagRecord>
  updateTag(id: string, patch: UpdateTagInput): Promise<TagRecord>
  deleteTag(id: string): Promise<boolean>
  setArtifactFolder(ids: string[], folderId: string | null): Promise<OrganizeArtifactsResult>
  setArtifactTags(ids: string[], change: SetArtifactTagsInput): Promise<SetArtifactTagsResult>
}

const requireRecordId = (value: unknown, label: string): string => {
  if (typeof value !== 'string' || !isArtifactId(value))
    throw new ArtifactHostError('invalid_input', `Invalid ${label} ID`)
  return value
}

const optionalFolderId = (value: unknown): string | null => {
  if (value === null) return null
  return requireRecordId(value, 'folder')
}

export function createOrganizationAdmin(deps: {
  organization: OrganizationStore
  clock: () => number
  exclusive: <T>(fn: () => Promise<T>) => Promise<T>
  onChange?: (id: string) => void
}): OrganizationAdmin {
  const { organization, clock, exclusive } = deps

  return {
    async listFolders() {
      return organization.listFolders()
    },

    async createFolder(raw) {
      const input = parseInput(createFolderInput, raw)
      return exclusive(async () => {
        const folder = organization.createFolder({
          id: newArtifactId(),
          name: input.name,
          parentId: input.parentId ?? null,
          now: clock(),
        })
        deps.onChange?.(folder.id)
        return folder
      })
    },

    async renameFolder(rawId, rawName) {
      const id = requireRecordId(rawId, 'folder')
      const name = parseInput(renameFolderName, rawName)
      return exclusive(async () => {
        const folder = organization.renameFolder(id, name, clock())
        deps.onChange?.(folder.id)
        return folder
      })
    },

    async moveFolder(rawId, rawParentId) {
      const id = requireRecordId(rawId, 'folder')
      const parentId = optionalFolderId(rawParentId)
      return exclusive(async () => {
        const folder = organization.moveFolder(id, parentId, clock())
        deps.onChange?.(folder.id)
        return folder
      })
    },

    async deleteFolder(rawId) {
      const id = requireRecordId(rawId, 'folder')
      return exclusive(async () => {
        const result = organization.deleteFolder(id)
        if (result.deleted) deps.onChange?.(id)
        return result
      })
    },

    async listTags() {
      return organization.listTags()
    },

    async createTag(raw) {
      const input = parseInput(createTagInput, raw)
      return exclusive(async () => {
        const tag = organization.createTag({
          id: newArtifactId(),
          name: input.name,
          color: input.color,
          now: clock(),
        })
        deps.onChange?.(tag.id)
        return tag
      })
    },

    async updateTag(rawId, rawPatch) {
      const id = requireRecordId(rawId, 'tag')
      const patch = parseInput(updateTagInput, rawPatch)
      return exclusive(async () => {
        const tag = organization.updateTag(id, patch, clock())
        deps.onChange?.(tag.id)
        return tag
      })
    },

    async deleteTag(rawId) {
      const id = requireRecordId(rawId, 'tag')
      return exclusive(async () => {
        const deleted = organization.deleteTag(id)
        if (deleted) deps.onChange?.(id)
        return deleted
      })
    },

    async setArtifactFolder(rawIds, rawFolderId) {
      const ids = parseInput(artifactIdListInput, rawIds)
      const folderId = optionalFolderId(rawFolderId)
      return exclusive(async () => {
        const result = organization.setArtifactFolder(ids, folderId)
        if (result.updated.length > 0) deps.onChange?.(result.updated[0]!)
        return result
      })
    },

    async setArtifactTags(rawIds, rawChange) {
      const ids = parseInput(artifactIdListInput, rawIds)
      const change = parseInput(setArtifactTagsInput, rawChange)
      return exclusive(async () => {
        const result = organization.setArtifactTags(ids, change, clock())
        if (result.updated.length > 0) deps.onChange?.(result.updated[0]!)
        return result
      })
    },
  }
}
