/** Artifacts shared between the main process and the renderer: list views, sharing, and the bot server's state. */

export const MAX_ARTIFACT_NAME_CHARS = 60
export const MIN_ACCESS_CODE_CHARS = 6
export const MAX_ACCESS_CODE_CHARS = 64
export const MAX_LINK_EXPIRY_DAYS = 365
export const MAX_ARTIFACT_BATCH_DELETE = 1000
export const MAX_ARTIFACT_FOLDER_NAME_CHARS = 80
export const MAX_ARTIFACT_FOLDER_DEPTH = 10
export const MAX_ARTIFACT_TAG_NAME_CHARS = 40
export const MAX_ARTIFACT_TAGS_PER_ARTIFACT = 20

export const ARTIFACT_TAG_COLORS = ['slate', 'blue', 'emerald', 'amber', 'rose', 'violet', 'cyan', 'orange'] as const
export type ArtifactTagColor = (typeof ARTIFACT_TAG_COLORS)[number]

export interface ArtifactTagSummary {
  id: string
  name: string
  color: ArtifactTagColor
}

export interface ArtifactFolderView {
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
  /** The paired server this folder lives on; null when there is only one host. */
  server: { id: string; name: string } | null
}

export interface ArtifactTagView {
  id: string
  name: string
  color: ArtifactTagColor
  artifactCount: number
  createdAt: number
  updatedAt: number
  /** The paired server this tag lives on; null when there is only one host. */
  server: { id: string; name: string } | null
}

export interface ArtifactOrganizationView {
  folders: ArtifactFolderView[]
  tags: ArtifactTagView[]
}

export interface ArtifactDeleteFolderResult {
  deleted: boolean
  movedArtifacts: number
  deletedFolders: number
}

export interface ArtifactOrganizeResult {
  updated: string[]
  missing: string[]
}

export interface ArtifactSetTagsChange {
  set?: string[]
  add?: string[]
  remove?: string[]
  by?: 'id' | 'name'
}

export interface ArtifactSetTagsResult extends ArtifactOrganizeResult {
  tags: ArtifactTagView[]
}

export type ArtifactVisibility = 'private' | 'people' | 'link'
/** A page is the files of its versions; a whiteboard is one board that people and agents edit in place. */
export type ArtifactKind = 'page' | 'whiteboard'
/** Who may draw on a whiteboard besides the agent: its owner only, or the people it is shared with too. */
export type ArtifactBoardEditors = 'owner' | 'people'

export interface ArtifactListItem {
  id: string
  /** Absent from servers older than whiteboards, where everything is a page. */
  kind?: ArtifactKind
  title: string
  description: string
  currentVersion: number
  versionCount: number
  visibility: ArtifactVisibility
  createdAt: number
  updatedAt: number
  bot: { id: string; name: string | null } | null
  elsewhere: boolean
  /** The originating conversation; `exists` is false once it was deleted, with its last known title. */
  conversation: { id: string; title: string | null; exists: boolean } | null
  /** The project it was published in; null for standalone conversations. `name` is null once the project is gone. */
  project: { id: string; name: string | null } | null
  /** Space its versions and thumbnails take; content shared with other artifacts counts for each of them. */
  storageBytes: number
  /** The newest version with a preview image, or null while none was captured. */
  thumbnailVersion: number | null
  /** New devices, access requests, declined invitations, comments and responses the owner has not seen yet. */
  unseenEvents: number
  pendingRequests: number
  /** Comment threads that are neither resolved nor deleted. */
  openComments: number
  /** Folder holding this artifact, or null when at root (or on servers older than organization). */
  folderId: string | null
  /** Tags attached to this artifact, ordered alphabetically by name. */
  tags: ArtifactTagSummary[]
  /** The paired server it lives on, by this computer's id for it; null where artifacts have one host only. */
  server: { id: string; name: string } | null
}

export const MAX_ARTIFACT_COMMENT_CHARS = 4000

export type ArtifactCommentAuthorKind = 'owner' | 'agent' | 'invited' | 'approved' | 'guest'

export interface ArtifactTokenSuggestionChange {
  name: string
  from: string
  to: string
  theme?: string
}

export interface ArtifactTokenSuggestion {
  file: string
  changes: ArtifactTokenSuggestionChange[]
  appliedVersion: number | null
}

/** A comment as the owner sees it in the app. A reply carries its thread's ID and version. */
export interface ArtifactCommentView {
  id: string
  version: number
  parentId: string | null
  /** Guests are unverified: nobody confirmed the name they typed. */
  author: { kind: ArtifactCommentAuthorKind; name: string; verified: boolean }
  body: string
  /** What the thread is about: a passage of the page, a spot on it, or the whole page. */
  place: 'passage' | 'spot' | 'page'
  /** The passage the thread is about, when it is anchored to one. */
  quote: string | null
  /** Token edits suggested on this thread, or null when it is a plain comment. */
  suggestion: ArtifactTokenSuggestion | null
  status: 'open' | 'resolved'
  createdAt: number
}

/** The response a person sent from an artifact page: one per person, replaced when they send again. */
export interface ArtifactResponseView {
  id: string
  /** The version it was last sent from. */
  version: number
  /** Guests are unverified: nobody confirmed the name they typed. */
  author: { kind: 'owner' | 'invited' | 'approved' | 'guest'; name: string; verified: boolean }
  /** Whatever the page sent: a JSON object written by the person, untrusted. */
  data: Record<string, unknown>
  createdAt: number
  updatedAt: number
}

export type ArtifactResponsesExportResult = { ok: true; path: string } | { ok: false; canceled: true }

export type ArtifactPersonKind = 'invited' | 'approved' | 'guest'

/** One browser a person joined with; the label is coarse ("Safari/iPhone"). */
export interface ArtifactDeviceView {
  id: string
  label: string
  createdAt: number
  lastSeenAt: number
}

export interface ArtifactPersonView {
  id: string
  kind: ArtifactPersonKind
  name: string
  createdAt: number
  inviteExpiresAt: number | null
  /** Whether the personal link can be shown again; otherwise it can only be reset. */
  linkAvailable: boolean
  devices: ArtifactDeviceView[]
}

export interface ArtifactAccessRequestView {
  id: string
  name: string
  message: string
  createdAt: number
}

export interface ArtifactSharingView {
  visibility: ArtifactVisibility
  linkExpiresAt: number | null
  hasAccessCode: boolean
  commentsEnabled: boolean
  /** Whether the page may save the responses of the people who open it. */
  responsesEnabled: boolean
  /** Whether people the artifact is shared with may browse earlier versions and their comments; absent on older servers. */
  versionsVisible?: boolean
  /** Whiteboards only, on servers that have them. */
  boardEditors?: ArtifactBoardEditors
  people: ArtifactPersonView[]
  requests: ArtifactAccessRequestView[]
  /** The configured public address, or null when links only work on this computer. */
  publicBase: string | null
  defaultLinkExpiryDays: number | null
  localBase: string
}

export interface ArtifactSharingPatch {
  visibility?: ArtifactVisibility
  linkExpiresAt?: number | null
  /** A new access code, or null to remove it. */
  accessCode?: string | null
  commentsEnabled?: boolean
  responsesEnabled?: boolean
  versionsVisible?: boolean
  boardEditors?: ArtifactBoardEditors
}

export type ArtifactEventKind =
  | 'device_added'
  | 'access_requested'
  | 'invite_declined'
  | 'comment_added'
  | 'response_submitted'

export interface ArtifactEventView {
  id: string
  artifactId: string
  kind: ArtifactEventKind
  data: Record<string, string | number>
  createdAt: number
  seen: boolean
}

/** Something that just happened on a shared artifact. */
export interface ArtifactActivity {
  artifactId: string
  kind: ArtifactEventKind
}

/** A version's preview image, ready for an `<img>`. It may show an earlier version than the one asked for. */
export interface ArtifactThumbnailView {
  version: number
  dataUrl: string
}

export interface ArtifactRemoveResult {
  removed: boolean
  /** Storage released; less than the artifact's size when other artifacts share its content. */
  freedBytes: number
}

export interface ArtifactRemoveManyResult {
  /** IDs removed from their servers during this batch. */
  deleted: string[]
  /** IDs that could not be removed, with the reason. */
  failed: Array<{ id: string; message: string }>
  /** Storage released across every server touched by this batch. */
  freedBytes: number
}

export interface ArtifactVersionView {
  number: number
  summary: string
  createdAt: number
  fileCount: number
  totalBytes: number
}

export interface ArtifactDetailView extends ArtifactListItem {
  versions: ArtifactVersionView[]
}

/** The tools whose result the chat shows as an artifact card: what the agent published or changed. */
export const ARTIFACT_CARD_TOOLS: readonly string[] = [
  'artifact_create',
  'artifact_update',
  'whiteboard_create',
  'whiteboard_edit',
]

/** What the chat card needs from the result of one of `ARTIFACT_CARD_TOOLS`. */
export interface ArtifactToolResult {
  id: string
  title: string
  version: number
}

const ARTIFACT_ID = /^[A-Za-z0-9_-]{22}$/
const MAX_CARD_TITLE_CHARS = 200

export function parseArtifactToolResult(text: string): ArtifactToolResult | null {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return null
  }
  const result = value as { ok?: unknown; artifact?: { id?: unknown; title?: unknown; version?: unknown } } | null
  const artifact = result?.ok === true ? result.artifact : undefined
  if (!artifact || typeof artifact.id !== 'string' || !ARTIFACT_ID.test(artifact.id)) return null
  if (typeof artifact.title !== 'string') return null
  if (typeof artifact.version !== 'number' || !Number.isInteger(artifact.version) || artifact.version < 1) return null
  return { id: artifact.id, title: artifact.title.slice(0, MAX_CARD_TITLE_CHARS), version: artifact.version }
}

/**
 * Sent by a workspaces host to the computers showing one of its conversations when an agent opens an artifact there:
 * the host's browser cannot reach the viewer, so the computer opens it with its own connection to the server.
 */
export const ARTIFACT_OPEN_REQUEST_CHANNEL = 'chat:artifact-open'

export interface ArtifactOpenRequest {
  /** The conversation's id on the host. */
  conversationId: string
  artifactId: string
  version: number
}

export function parseArtifactOpenRequest(value: unknown): ArtifactOpenRequest | null {
  const request = value as Partial<Record<keyof ArtifactOpenRequest, unknown>> | null
  if (!request || typeof request !== 'object') return null
  const { conversationId, artifactId, version } = request
  if (typeof conversationId !== 'string' || !conversationId) return null
  if (typeof artifactId !== 'string' || !ARTIFACT_ID.test(artifactId)) return null
  if (typeof version !== 'number' || !Number.isInteger(version) || version < 1) return null
  return { conversationId, artifactId, version }
}

/** The paired bot server's artifact host, where every artifact lives. */
export type ArtifactServerStatus =
  | { state: 'absent' }
  | { state: 'unsupported' }
  | { state: 'unreachable' }
  | {
      state: 'off'
      /** Whether the server accepts artifacts moved from this computer. */
      canMove: boolean
    }
  | {
      state: 'ready'
      canOpen: boolean
      /** Whether the server accepts artifacts moved from this computer. */
      canMove: boolean
      /** Whether the server supports nested folders and colored tags (`artifacts-organization`). */
      canOrganize?: boolean
      artifactCount: number
      storageBytes: number
      quotaBytes: number
      problem: string | null
    }

/** A paired bot server as artifacts see it: whether conversations of this computer publish there, and its host. */
export interface ArtifactServerView {
  serverId: string
  name: string
  installed: boolean
  publishing: boolean
  status: ArtifactServerStatus
}

/** An artifact an earlier version published on this computer; it no longer opens until it moves to the server. */
export interface LegacyArtifactView {
  id: string
  title: string
  versionCount: number
  commentCount: number
  storageBytes: number
  /** Shared with anyone: it becomes private when it moves, because its links change. */
  shared: boolean
}

export type LegacyMoveStep = 'upload' | 'verify' | 'remove'

/** Why a move stopped; with `quota_exceeded`, how much space it needs and how much the server has left. */
export interface LegacyMoveError {
  code: string
  reason?: string
  neededBytes?: number
  freeBytes?: number
}

/** Moving the artifacts on this computer to the bot server, one at a time, in the main process. */
export interface LegacyMoveState {
  phase: 'idle' | 'running' | 'done' | 'failed'
  /** What this move covers, as listed when it started. */
  items: LegacyArtifactView[]
  /** IDs already on the server and gone from this computer. */
  moved: string[]
  /** The artifact being moved, and how far along: `progress` goes from 0 to 1 within each step. */
  current: { id: string; step: LegacyMoveStep; progress: number } | null
  /** Stop after the artifact being moved. */
  stopping: boolean
  error: LegacyMoveError | null
}
