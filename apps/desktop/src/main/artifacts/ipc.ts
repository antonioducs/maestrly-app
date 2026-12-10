import { promises as fsp } from 'node:fs'
import { fleetArtifactSettingsPatchSchema } from '@maestrly/bot-fleet-protocol'
import { isArtifactId } from '@maestrly/artifact-host'
import { z } from 'zod'
import {
  ARTIFACT_TAG_COLORS,
  type ArtifactResponsesExportResult,
  MAX_ACCESS_CODE_CHARS,
  MAX_ARTIFACT_BATCH_DELETE,
  MAX_ARTIFACT_COMMENT_CHARS,
  MAX_ARTIFACT_FOLDER_NAME_CHARS,
  MAX_ARTIFACT_NAME_CHARS,
  MAX_ARTIFACT_TAG_NAME_CHARS,
  MIN_ACCESS_CODE_CHARS,
} from '../../shared/artifacts'
import { type FleetServerId, parseFleetServerId } from '../../shared/fleet-servers'
import type { IpcMainInvokeEvent } from 'electron'
import type { IpcRegistrar } from '../ipc-registrar'
import { fileStem, responsesToCsv, responsesToJson } from './responses-export'
import type { ArtifactsService } from './service'

const artifactId = z.string().refine(isArtifactId, 'Invalid artifact ID')
const version = z.number().int().min(1).optional()
const conversationId = z.string().min(1).max(128)
/** People, devices and access requests use the host's random IDs, which look like artifact IDs. */
const recordId = z.string().refine(isArtifactId, 'Invalid ID')
const personName = z
  .string()
  .trim()
  .min(1)
  .max(MAX_ARTIFACT_NAME_CHARS)
  .regex(/^\P{Cc}*$/u, 'Use a single line of text')
const sharingPatch = z
  .object({
    visibility: z.enum(['private', 'people', 'link']).optional(),
    linkExpiresAt: z.number().int().positive().nullable().optional(),
    accessCode: z.string().min(MIN_ACCESS_CODE_CHARS).max(MAX_ACCESS_CODE_CHARS).nullable().optional(),
    commentsEnabled: z.boolean().optional(),
    responsesEnabled: z.boolean().optional(),
    versionsVisible: z.boolean().optional(),
    boardEditors: z.enum(['owner', 'people']).optional(),
  })
  .strict()
const requestDecision = z.object({ approve: z.boolean(), name: personName.optional() }).strict()
const commentBody = z.string().trim().min(1).max(MAX_ARTIFACT_COMMENT_CHARS)
/** A required non-empty batch of artifact IDs. */
const requiredIdList = z.array(artifactId).min(1).max(MAX_ARTIFACT_BATCH_DELETE)
/** Some artifacts, or all of them when absent. */
const idList = requiredIdList.optional()
/** A paired server, or the one conversations of this computer publish to when absent. */
const optionalServer = (value: unknown): FleetServerId | undefined =>
  value === undefined || value === null ? undefined : parseFleetServerId(value)

const exportFormat = z.enum(['csv', 'json'])
const folderName = z
  .string()
  .trim()
  .min(1)
  .max(MAX_ARTIFACT_FOLDER_NAME_CHARS)
  .regex(/^\P{Cc}*$/u, 'Use a single line of text')
  .refine((value) => !value.includes('/'), 'Folder name cannot contain "/"')
const tagName = z
  .string()
  .trim()
  .min(1)
  .max(MAX_ARTIFACT_TAG_NAME_CHARS)
  .regex(/^\P{Cc}*$/u, 'Use a single line of text')
const tagColor = z.enum(ARTIFACT_TAG_COLORS)
const folderCreateInput = z
  .object({
    name: folderName,
    parentId: recordId.nullable().optional(),
    serverId: z
      .unknown()
      .optional()
      .transform((value) => optionalServer(value)),
  })
  .strict()
const tagCreateInput = z
  .object({
    name: tagName,
    color: tagColor.optional(),
    serverId: z
      .unknown()
      .optional()
      .transform((value) => optionalServer(value)),
  })
  .strict()
const tagUpdateInput = z
  .object({
    name: tagName.optional(),
    color: tagColor.optional(),
  })
  .strict()
  .refine((patch) => patch.name !== undefined || patch.color !== undefined, 'Provide a new name or color')
const tagToken = z.string().trim().min(1).max(MAX_ARTIFACT_TAG_NAME_CHARS)
const setTagsInput = z
  .object({
    set: z.array(tagToken).max(200).optional(),
    add: z.array(tagToken).max(200).optional(),
    remove: z.array(tagToken).max(200).optional(),
    by: z.enum(['id', 'name']).optional(),
  })
  .strict()
  .refine(
    (change) => !(change.set !== undefined && (change.add !== undefined || change.remove !== undefined)),
    'Cannot combine set with add/remove'
  )
  .refine(
    (change) =>
      change.set !== undefined || (change.add?.length ?? 0) > 0 || (change.remove?.length ?? 0) > 0,
    'Provide at least one tag change'
  )

export interface SaveFileOptions {
  defaultPath: string
  filters: { name: string; extensions: string[] }[]
}

/** Where the owner chose to save a file, asked in the window that sent the request; null when they canceled. */
export type ChooseSaveFile = (sender: IpcMainInvokeEvent['sender'], options: SaveFileOptions) => Promise<string | null>

async function chooseWithDialog(
  sender: IpcMainInvokeEvent['sender'],
  options: SaveFileOptions
): Promise<string | null> {
  const { BrowserWindow, dialog } = await import('electron')
  const window = BrowserWindow.fromWebContents(sender)
  if (!window) throw new Error('No window to save from')
  const result = await dialog.showSaveDialog(window, options)
  return result.canceled || !result.filePath ? null : result.filePath
}

/** Owner actions from the renderer. Every channel is guarded and validates its input before the service sees it. */
export function registerArtifactsIpc(
  reg: IpcRegistrar,
  deps: { service: () => ArtifactsService; chooseSaveFile?: ChooseSaveFile; now?: () => number }
): void {
  const service = deps.service
  const chooseSaveFile = deps.chooseSaveFile ?? chooseWithDialog
  const now = deps.now ?? Date.now
  reg.mhandle('artifacts:list', async () => service().listAll())
  reg.mhandle('artifacts:detail', async (_e, id: unknown) => service().detail(artifactId.parse(id)))
  reg.mhandle('artifacts:delete', async (_e, id: unknown) => service().remove(artifactId.parse(id)))
  reg.mhandle('artifacts:delete-many', async (_e, ids: unknown) => service().removeMany(requiredIdList.parse(ids)))
  reg.mhandle('artifacts:thumbnail', async (_e, id: unknown, number: unknown) =>
    service().thumbnail(artifactId.parse(id), version.parse(number))
  )
  reg.mhandle('artifacts:open-external', async (_e, id: unknown, number: unknown) => {
    await service().openExternal(artifactId.parse(id), version.parse(number))
  })
  reg.mhandle('artifacts:open-in-conversation', async (_e, convId: unknown, id: unknown, number: unknown) => {
    await service().openInConversation(conversationId.parse(convId), artifactId.parse(id), version.parse(number), {
      activate: true,
    })
  })
  reg.mhandle('artifacts:server-status', async (_e, serverId: unknown) =>
    service().serverStatus(optionalServer(serverId))
  )
  reg.mhandle('artifacts:server-host-get', async (_e, serverId: unknown) =>
    service().serverHost(optionalServer(serverId))
  )
  reg.mhandle('artifacts:server-host-set', async (_e, patch: unknown, serverId: unknown) =>
    service().setServerHost(fleetArtifactSettingsPatchSchema.parse(patch), optionalServer(serverId))
  )
  reg.mhandle('artifacts:servers', async () => service().servers())
  reg.mhandle('artifacts:publish-server-set', async (_e, serverId: unknown) =>
    service().setPublishing(parseFleetServerId(serverId))
  )

  // Artifacts an earlier version left on this computer: they move to the bot server or are deleted.
  reg.mhandle('artifacts:legacy-list', async () => service().legacyList())
  reg.mhandle('artifacts:legacy-state', async () => service().legacyState())
  reg.mhandle('artifacts:legacy-move', async (_e, ids: unknown) => service().legacyMove(idList.parse(ids)))
  reg.mhandle('artifacts:legacy-stop', async () => service().legacyStop())
  reg.mhandle('artifacts:legacy-delete', async (_e, ids: unknown) => {
    await service().legacyDelete(idList.parse(ids))
  })

  // Sharing: the owner's controls. There is no agent tool for any of these.
  reg.mhandle('artifacts:sharing-get', async (_e, id: unknown) => service().sharing(artifactId.parse(id)))
  reg.mhandle('artifacts:sharing-set', async (_e, id: unknown, patch: unknown) =>
    service().setSharing(artifactId.parse(id), sharingPatch.parse(patch))
  )
  reg.mhandle('artifacts:invite-create', async (_e, id: unknown, name: unknown) =>
    service().createInvite(artifactId.parse(id), personName.parse(name))
  )
  reg.mhandle('artifacts:invite-link', async (_e, id: unknown, principalId: unknown) =>
    service().inviteLink(artifactId.parse(id), recordId.parse(principalId))
  )
  reg.mhandle('artifacts:invite-reset', async (_e, id: unknown, principalId: unknown) =>
    service().resetInvite(artifactId.parse(id), recordId.parse(principalId))
  )
  reg.mhandle('artifacts:person-revoke', async (_e, id: unknown, principalId: unknown) => {
    await service().revokePerson(artifactId.parse(id), recordId.parse(principalId))
  })
  reg.mhandle('artifacts:device-revoke', async (_e, id: unknown, sessionId: unknown) => {
    await service().revokeDevice(artifactId.parse(id), recordId.parse(sessionId))
  })
  reg.mhandle('artifacts:sessions-revoke', async (_e, id: unknown) => {
    await service().revokeAllSessions(artifactId.parse(id))
  })
  reg.mhandle('artifacts:request-decide', async (_e, id: unknown, requestId: unknown, decision: unknown) => {
    await service().decideRequest(artifactId.parse(id), recordId.parse(requestId), requestDecision.parse(decision))
  })
  reg.mhandle('artifacts:events', async (_e, id: unknown) => service().events(artifactId.optional().parse(id)))
  reg.mhandle('artifacts:events-seen', async (_e, id: unknown) => {
    await service().markSeen(artifactId.optional().parse(id))
  })
  reg.mhandle('artifacts:unseen-count', async () => service().unseenCount())

  // Comments: the owner reads and answers them in the app.
  reg.mhandle('artifacts:comments', async (_e, id: unknown) => service().comments(artifactId.parse(id)))
  reg.mhandle('artifacts:comment-add', async (_e, id: unknown, commentId: unknown, body: unknown) =>
    service().replyComment(artifactId.parse(id), recordId.parse(commentId), commentBody.parse(body))
  )
  reg.mhandle('artifacts:comment-resolve', async (_e, id: unknown, commentId: unknown, resolved: unknown) => {
    await service().resolveComment(artifactId.parse(id), recordId.parse(commentId), z.boolean().parse(resolved))
  })
  reg.mhandle('artifacts:comment-delete', async (_e, id: unknown, commentId: unknown) => {
    await service().deleteComment(artifactId.parse(id), recordId.parse(commentId))
  })

  // Responses: what people sent from a page. The owner reads, deletes and exports them in the app.
  reg.mhandle('artifacts:responses', async (_e, id: unknown) => service().responses(artifactId.parse(id)))
  reg.mhandle('artifacts:response-delete', async (_e, id: unknown, responseId: unknown) => {
    await service().deleteResponse(artifactId.parse(id), recordId.parse(responseId))
  })
  reg.mhandle(
    'artifacts:responses-export',
    async (event, id: unknown, format: unknown): Promise<ArtifactResponsesExportResult> => {
      const artifact = artifactId.parse(id)
      const kind = exportFormat.parse(format)
      const title = (await service().detail(artifact))?.title ?? ''
      const target = await chooseSaveFile(event.sender, {
        defaultPath: `${fileStem(title)}-responses.${kind}`,
        filters: [{ name: kind.toUpperCase(), extensions: [kind] }],
      })
      if (!target) return { ok: false, canceled: true }
      const responses = await service().responses(artifact)
      const text =
        kind === 'csv' ? responsesToCsv(responses) : responsesToJson({ id: artifact, title }, responses, now())
      await fsp.writeFile(target, text, { encoding: 'utf8', mode: 0o600 })
      return { ok: true, path: target }
    }
  )

  // Organization: nested folders and colored tags shared across desktops, bots, and remote workspaces.
  reg.mhandle('artifacts:organization', async () => service().organization())
  reg.mhandle('artifacts:folder-create', async (_e, input: unknown) =>
    service().createFolder(folderCreateInput.parse(input))
  )
  reg.mhandle('artifacts:folder-rename', async (_e, id: unknown, name: unknown) =>
    service().renameFolder(recordId.parse(id), folderName.parse(name))
  )
  reg.mhandle('artifacts:folder-move', async (_e, id: unknown, parentId: unknown) =>
    service().moveFolder(recordId.parse(id), recordId.nullable().parse(parentId))
  )
  reg.mhandle('artifacts:folder-delete', async (_e, id: unknown) => service().deleteFolder(recordId.parse(id)))
  reg.mhandle('artifacts:tag-create', async (_e, input: unknown) => service().createTag(tagCreateInput.parse(input)))
  reg.mhandle('artifacts:tag-update', async (_e, id: unknown, patch: unknown) =>
    service().updateTag(recordId.parse(id), tagUpdateInput.parse(patch))
  )
  reg.mhandle('artifacts:tag-delete', async (_e, id: unknown) => service().deleteTag(recordId.parse(id)))
  reg.mhandle('artifacts:set-folder', async (_e, ids: unknown, folderId: unknown) =>
    service().setArtifactsFolder(requiredIdList.parse(ids), recordId.nullable().parse(folderId))
  )
  reg.mhandle('artifacts:set-tags', async (_e, ids: unknown, change: unknown) =>
    service().setArtifactsTags(requiredIdList.parse(ids), setTagsInput.parse(change))
  )
}
