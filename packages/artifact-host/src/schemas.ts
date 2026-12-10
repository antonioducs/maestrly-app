import {
  type Author,
  type BoardElement,
  type Conflict,
  ELEMENT_ID,
  type Outline,
  opsSchema,
  type Warning,
} from '@maestrly/whiteboard'
import { z } from 'zod'
import { ArtifactHostError } from './errors.js'
import { ARTIFACT_ID_PATTERN } from './ids.js'
import {
  MAX_ACCESS_CODE_CHARS,
  MAX_DESCRIPTION_CHARS,
  MAX_EDITS,
  MAX_EVENTS_PER_ARTIFACT,
  MAX_FILES_PER_VERSION,
  MAX_FOLDER_NAME_CHARS,
  MAX_NAME_CHARS,
  MAX_ORGANIZE_BATCH,
  MAX_PATH_CHARS,
  MAX_SUMMARY_CHARS,
  MAX_TAG_NAME_CHARS,
  MAX_TAGS,
  MAX_TAGS_PER_ARTIFACT,
  MAX_TITLE_CHARS,
  MIN_ACCESS_CODE_CHARS,
} from './limits.js'
import { ARTIFACT_TAG_COLORS } from './organization.js'
import type { CommentAnchor, CommentAuthorKind, ResponseData, TokenSuggestion } from './shell/contract.js'
import type { ArtifactKind, ArtifactRecord, VersionAuthor, Visibility } from './store/artifact-store.js'
import type { ResponseAuthorKind } from './store/response-store.js'
import type { ArtifactEventKind, BoardEditors, EventData, PrincipalKind } from './store/sharing-store.js'

export type BundleFile = { path: string; bytes: Uint8Array }

const MAX_CONVERSATION_TITLE_CHARS = 300
const MAX_REF_CHARS = 128

const bundleFile = z.object({
  path: z.string().min(1).max(MAX_PATH_CHARS),
  bytes: z.custom<Uint8Array>((value) => value instanceof Uint8Array, 'Expected file bytes'),
})
const textEdit = z.object({
  path: z.string().min(1).max(MAX_PATH_CHARS),
  oldText: z.string().min(1),
  newText: z.string(),
})
const artifactId = z.string().regex(ARTIFACT_ID_PATTERN, 'Invalid artifact ID')
const ref = z.string().min(1).max(MAX_REF_CHARS)
// Conversation titles are a display snapshot: long ones are shortened rather than rejected.
const conversationTitle = z
  .string()
  .nullable()
  .transform((value) => (value === null ? null : value.slice(0, MAX_CONVERSATION_TITLE_CHARS)))
const author = z.enum(['agent', 'owner'])

export const tagColorSchema = z.enum(ARTIFACT_TAG_COLORS)
const tagNameList = z.array(z.string().min(1).max(MAX_TAG_NAME_CHARS * 2)).max(MAX_TAGS_PER_ARTIFACT)

export const createFolderInput = z
  .object({
    name: z.string().min(1).max(MAX_FOLDER_NAME_CHARS * 2),
    parentId: artifactId.nullable().optional(),
  })
  .strict()

export const renameFolderName = z.string().min(1).max(MAX_FOLDER_NAME_CHARS * 2)

export const createTagInput = z
  .object({
    name: z.string().min(1).max(MAX_TAG_NAME_CHARS * 2),
    color: tagColorSchema.optional(),
  })
  .strict()

export const updateTagInput = z
  .object({
    name: z.string().min(1).max(MAX_TAG_NAME_CHARS * 2).optional(),
    color: tagColorSchema.optional(),
  })
  .strict()
  .refine((patch) => patch.name !== undefined || patch.color !== undefined, 'Provide a new name or color')

export const artifactIdListInput = z.array(artifactId).min(1).max(MAX_ORGANIZE_BATCH)

export const setArtifactTagsInput = z
  .object({
    set: z.array(z.string().min(1).max(MAX_TAG_NAME_CHARS * 2)).max(MAX_TAGS).optional(),
    add: z.array(z.string().min(1).max(MAX_TAG_NAME_CHARS * 2)).max(MAX_TAGS).optional(),
    remove: z.array(z.string().min(1).max(MAX_TAG_NAME_CHARS * 2)).max(MAX_TAGS).optional(),
    by: z.enum(['id', 'name']).optional(),
  })
  .strict()

export type CreateFolderInput = z.input<typeof createFolderInput>
export type CreateTagInput = z.input<typeof createTagInput>
export type UpdateTagInput = z.input<typeof updateTagInput>
export type SetArtifactTagsInput = z.input<typeof setArtifactTagsInput>

export const createArtifactInput = z.object({
  title: z.string().trim().min(1).max(MAX_TITLE_CHARS),
  description: z.string().trim().max(MAX_DESCRIPTION_CHARS).default(''),
  owner: z.object({ kind: z.enum(['local', 'device', 'bot']), id: ref }),
  origin: z.object({
    workspaceId: ref.nullable(),
    conversationId: ref.nullable(),
    conversationTitle,
  }),
  entry: z.string().min(1).max(MAX_PATH_CHARS).default('index.html'),
  summary: z.string().trim().max(MAX_SUMMARY_CHARS).default(''),
  createdBy: author.default('agent'),
  files: z.array(bundleFile).min(1).max(MAX_FILES_PER_VERSION),
  folderId: artifactId.nullable().optional(),
  tags: tagNameList.optional(),
})

export const updateArtifactInput = z.object({
  id: artifactId,
  baseVersion: z.number().int().min(1),
  summary: z.string().trim().max(MAX_SUMMARY_CHARS).default(''),
  createdBy: author.default('agent'),
  entry: z.string().min(1).max(MAX_PATH_CHARS).optional(),
  conversationTitle: conversationTitle.optional(),
  change: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('edits'), edits: z.array(textEdit).min(1).max(MAX_EDITS) }),
    z
      .object({
        kind: z.literal('files'),
        files: z.array(bundleFile).max(MAX_FILES_PER_VERSION),
        delete: z.array(z.string().min(1).max(MAX_PATH_CHARS)).max(MAX_FILES_PER_VERSION).default([]),
      })
      .refine((change) => change.files.length > 0 || change.delete.length > 0, 'Add, replace or delete a file'),
    z.object({ kind: z.literal('replace'), files: z.array(bundleFile).min(1).max(MAX_FILES_PER_VERSION) }),
  ]),
})

/** A whiteboard the agent starts, with the ops that draw it first. */
export const createBoardInput = z.object({
  title: z.string().trim().min(1).max(MAX_TITLE_CHARS),
  description: z.string().trim().max(MAX_DESCRIPTION_CHARS).default(''),
  owner: z.object({ kind: z.enum(['local', 'device', 'bot']), id: ref }),
  origin: z.object({
    workspaceId: ref.nullable(),
    conversationId: ref.nullable(),
    conversationTitle,
  }),
  ops: opsSchema.optional(),
  folderId: artifactId.nullable().optional(),
  tags: tagNameList.optional(),
})

export const applyBoardInput = z.object({
  id: artifactId,
  baseRevision: z.number().int().min(0),
  ops: opsSchema,
})

export const readBoardOptions = z
  .object({
    since: z.number().int().min(0).optional(),
    section: z.string().regex(ELEMENT_ID).optional(),
  })
  .strict()

export type CreateBoardInput = z.input<typeof createBoardInput>
export type ApplyBoardInput = z.input<typeof applyBoardInput>
export type ReadBoardOptions = z.input<typeof readBoardOptions>

/** A whiteboard as the agent reads it: an outline of what is on it, and what looks wrong. */
export interface BoardRead {
  id: string
  title: string
  revision: number
  editors: BoardEditors
  outline: Outline
  warnings: Warning[]
}

export interface BoardApply {
  revision: number
  applied: number[]
  conflicts: Conflict[]
  created: string[]
  warnings: Warning[]
}

export interface BoardCreated {
  detail: ArtifactDetail
  revision: number
  created: string[]
  warnings: Warning[]
}

export const artifactListFilter = z
  .object({
    ownerKind: z.enum(['local', 'device', 'bot']).optional(),
    ownerId: ref.optional(),
    workspaceId: ref.optional(),
    conversationId: ref.optional(),
    folderId: artifactId.nullable().optional(),
    includeSubfolders: z.boolean().optional(),
    tagIds: z.array(artifactId).max(MAX_TAGS).optional(),
  })
  .strict()

export type CreateArtifactInput = z.input<typeof createArtifactInput>
export type UpdateArtifactInput = z.input<typeof updateArtifactInput>
export type ArtifactListFilter = z.input<typeof artifactListFilter>

export type ArtifactSummary = ArtifactRecord

export interface ArtifactVersionInfo {
  number: number
  entry: string
  summary: string
  createdBy: VersionAuthor
  fileCount: number
  totalBytes: number
  createdAt: number
}

export interface ArtifactDetail extends ArtifactSummary {
  versions: ArtifactVersionInfo[]
}

export interface ArtifactFileInfo {
  path: string
  bytes: number
  contentType: string
  text: boolean
}

export interface ThumbnailImage {
  /** The version the image shows, which may be older than the one asked for. */
  version: number
  contentType: string
  bytes: Uint8Array
}

/** A person's name as shown to others: one line, without control characters. */
export const personName = z
  .string()
  .trim()
  .min(1)
  .max(MAX_NAME_CHARS)
  .regex(/^\P{Cc}*$/u, 'Use a single line of text')

export const sharingPatch = z
  .object({
    visibility: z.enum(['private', 'people', 'link']).optional(),
    linkExpiresAt: z.number().int().nullable().optional(),
    accessCode: z.string().min(MIN_ACCESS_CODE_CHARS).max(MAX_ACCESS_CODE_CHARS).nullable().optional(),
    commentsEnabled: z.boolean().optional(),
    responsesEnabled: z.boolean().optional(),
    versionsVisible: z.boolean().optional(),
    /** Whiteboards only: whether the people it is shared with may draw on it, or only its owner. */
    boardEditors: z.enum(['owner', 'people']).optional(),
  })
  .strict()

export const inviteInput = z.object({ name: personName, expiresAt: z.number().int().nullable().optional() }).strict()
export const requestDecision = z.object({ approve: z.boolean(), name: personName.optional() }).strict()
export const eventsFilter = z
  .object({
    artifactId: artifactId.optional(),
    unseenOnly: z.boolean().optional(),
    limit: z.number().int().min(1).max(MAX_EVENTS_PER_ARTIFACT).optional(),
  })
  .strict()

export type SharingPatch = z.input<typeof sharingPatch>

/** One browser a person joined with; the label is coarse ("Safari/iPhone"), never a raw user agent. */
export interface DeviceView {
  id: string
  label: string
  createdAt: number
  lastSeenAt: number
}

export interface PersonView {
  id: string
  kind: PrincipalKind
  name: string
  createdAt: number
  inviteExpiresAt: number | null
  devices: DeviceView[]
}

export interface AccessRequestView {
  id: string
  name: string
  message: string
  createdAt: number
}

/** Who can open an artifact, as the owner sees it. It never carries tokens, digests or the access code. */
export interface SharingView {
  visibility: Visibility
  linkExpiresAt: number | null
  hasAccessCode: boolean
  commentsEnabled: boolean
  /** Whether the page may save the responses of the people who open it. */
  responsesEnabled: boolean
  /** Whether people the artifact is shared with may browse earlier versions and their comments. */
  versionsVisible: boolean
  /** Whiteboards only: who may draw on it besides the agent. */
  boardEditors?: BoardEditors
  people: PersonView[]
  requests: AccessRequestView[]
}

export interface ArtifactEventView {
  id: string
  artifactId: string
  kind: ArtifactEventKind
  data: EventData
  createdAt: number
  seen: boolean
}

export interface HostStatusInfo {
  artifactCount: number
  storageBytes: number
  quotaBytes: number
}

/**
 * An artifact as it moves to another host: its content, history, comments and responses, but nobody it was shared
 * with. File bytes travel separately (`putBlobs`) and are referenced by SHA-256. Deleted comments are left behind.
 */
export interface ArtifactExport {
  id: string
  /** Absent in exports from hosts older than whiteboards, which only had pages. */
  kind?: ArtifactKind
  /** A whiteboard's board, deleted elements included; its versions carry no files. */
  board?: { revision: number; elements: { element: BoardElement; rev: number; by: Author }[] }
  title: string
  description: string
  workspaceId: string | null
  conversationId: string | null
  conversationTitle: string | null
  commentsEnabled: boolean
  responsesEnabled: boolean
  createdAt: number
  updatedAt: number
  /** Oldest first, numbered from 1. */
  versions: {
    number: number
    entry: string
    summary: string
    createdBy: VersionAuthor
    createdAt: number
    files: { path: string; sha256: string; bytes: number; contentType: string }[]
  }[]
  thumbnails: { version: number; sha256: string; contentType: string; bytes: number; createdAt: number }[]
  /** In the order they were written, so a thread always comes before its replies. */
  comments: {
    id: string
    version: number
    parentId: string | null
    authorKind: CommentAuthorKind
    authorName: string
    body: string
    anchor: CommentAnchor | null
    /** Absent in exports from hosts older than token suggestions. */
    suggestion?: TokenSuggestion | null
    status: 'open' | 'resolved'
    createdAt: number
  }[]
  /** In the order they were first sent. Who sent them is kept as a name, like the authors of comments. */
  responses: {
    id: string
    version: number
    authorKind: ResponseAuthorKind
    authorName: string
    data: ResponseData
    createdAt: number
    updatedAt: number
  }[]
}

/** JSON with object keys in a fixed order, so equal anchors compare equal however they were built. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  if (value && typeof value === 'object')
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`)
      .join(',')}}`
  return JSON.stringify(value) ?? 'null'
}

/** What `sameContent` compares: an export, or a manifest whose sizes and types were not derived from its files yet. */
export interface ArtifactContent
  extends Omit<ArtifactExport, 'versions' | 'thumbnails' | 'updatedAt' | 'responses' | 'responsesEnabled' | 'board'> {
  versions: (Omit<ArtifactExport['versions'][number], 'files'> & { files: { path: string; sha256: string }[] })[]
  thumbnails: { version: number; sha256: string }[]
  /** Absent in exports from hosts older than responses. */
  responses?: ArtifactExport['responses']
  /** Absent in exports from hosts older than responses. */
  responsesEnabled?: boolean
  /** In a manifest, elements are not validated yet. */
  board?: { revision: number; elements: { element: unknown; rev: number; by: Author }[] }
}

/**
 * Whether two exports hold the same artifact: the same kind, content, history, board, comments and responses. Sizes and types are
 * derived from the files, and `updatedAt` from the history, so neither is compared. A host older than responses
 * exports none and keeps them on: a copy there of an artifact with responses, or with them off, is not the same.
 */
export function sameContent(a: ArtifactContent, b: ArtifactContent): boolean {
  const key = (value: ArtifactContent) =>
    canonical([
      value.id,
      value.title,
      value.description,
      value.workspaceId,
      value.conversationId,
      value.conversationTitle,
      value.commentsEnabled,
      value.createdAt,
      [...value.versions]
        .sort((x, y) => x.number - y.number)
        .map((version) => [
          version.number,
          version.entry,
          version.summary,
          version.createdBy,
          version.createdAt,
          version.files.map((file) => [file.path, file.sha256]).sort(([x], [y]) => (x! < y! ? -1 : x! > y! ? 1 : 0)),
        ]),
      [...value.thumbnails]
        .sort((x, y) => x.version - y.version)
        .map((thumbnail) => [thumbnail.version, thumbnail.sha256]),
      value.comments.map((comment) => [
        comment.id,
        comment.version,
        comment.parentId,
        comment.authorKind,
        comment.authorName,
        comment.body,
        comment.anchor,
        comment.suggestion ?? null,
        comment.status,
        comment.createdAt,
      ]),
      value.kind ?? 'page',
      value.board
        ? [
            value.board.revision,
            value.board.elements
              .map((stored) => [stored.rev, stored.by, stored.element] as const)
              .sort(([, , x], [, , y]) => {
                const [a, b] = [canonical(x), canonical(y)]
                return a < b ? -1 : a > b ? 1 : 0
              }),
          ]
        : null,
      value.responsesEnabled ?? true,
      (value.responses ?? []).map((response) => [
        response.id,
        response.version,
        response.authorKind,
        response.authorName,
        response.data,
        response.createdAt,
        response.updatedAt,
      ]),
    ])
  return key(a) === key(b)
}

/** Parses untrusted input, turning the first validation issue into an `invalid_input` error. */
export function parseInput<T extends z.ZodType>(schema: T, value: unknown): z.output<T> {
  const result = schema.safeParse(value)
  if (result.success) return result.data
  const issue = result.error.issues[0]
  const where = issue?.path.length ? `${issue.path.join('.')}: ` : ''
  throw new ArtifactHostError('invalid_input', `${where}${issue?.message ?? 'Invalid input'}`)
}
