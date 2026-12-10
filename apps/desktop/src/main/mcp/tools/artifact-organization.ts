import { ARTIFACT_TAG_COLORS } from '@maestrly/artifact-host'
import { z } from 'zod'
import { getArtifactsService } from '../../artifacts'
import type { ArtifactsService } from '../../artifacts/service'
import { artifactToolFailure } from './artifacts'
import { err, type McpToolContext, ok } from './context'

/**
 * Organization tools for artifacts (pages and whiteboards): moving artifacts into nested folders, managing folder
 * trees, and managing colored tags. Every schema stays flat (no discriminated unions) for full runtime portability.
 */
export function registerArtifactOrganizationTools(
  ctx: McpToolContext,
  resolveService: () => ArtifactsService = getArtifactsService
): void {
  const { server, convId, t } = ctx
  const failure = artifactToolFailure(t)

  server.registerTool(
    'artifact_organize',
    {
      title: t('tools.artifact_organize.title'),
      description: t('tools.artifact_organize.description'),
      inputSchema: {
        id: z.string().optional().describe(t('tools.artifact_organize.params.id')),
        ids: z.array(z.string()).min(1).max(100).optional().describe(t('tools.artifact_organize.params.ids')),
        folderId: z.string().optional().describe(t('tools.artifact_organize.params.folderId')),
        folderPath: z.string().optional().describe(t('tools.artifact_organize.params.folderPath')),
        setTags: z.array(z.string()).optional().describe(t('tools.artifact_organize.params.setTags')),
        addTags: z.array(z.string()).optional().describe(t('tools.artifact_organize.params.addTags')),
        removeTags: z.array(z.string()).optional().describe(t('tools.artifact_organize.params.removeTags')),
      },
    },
    async ({ id, ids, folderId, folderPath, setTags, addTags, removeTags }) => {
      const targetIds = ids ?? (id ? [id] : [])
      if (targetIds.length === 0) return err(t('errors.artifacts.invalid_input', { message: 'Provide id or ids' }))
      try {
        const result = await resolveService().organizeForConversation(convId, {
          ids: targetIds,
          ...(folderId !== undefined ? { folderId: folderId.trim() === '' ? null : folderId } : {}),
          ...(folderPath !== undefined ? { folderPath: folderPath.trim() === '' ? null : folderPath } : {}),
          ...(setTags !== undefined ? { setTags } : {}),
          ...(addTags !== undefined ? { addTags } : {}),
          ...(removeTags !== undefined ? { removeTags } : {}),
        })
        return ok(
          JSON.stringify(
            {
              ok: true,
              updated: result.updated,
              ...(result.missing.length ? { missing: result.missing } : {}),
              ...(result.folder !== undefined ? { folder: result.folder } : {}),
              ...(result.tags.length
                ? { tags: result.tags.map((tag) => ({ id: tag.id, name: tag.name, color: tag.color })) }
                : {}),
            },
            null,
            2
          )
        )
      } catch (error) {
        return failure(error)
      }
    }
  )

  server.registerTool(
    'artifact_folder_manage',
    {
      title: t('tools.artifact_folder_manage.title'),
      description: t('tools.artifact_folder_manage.description'),
      inputSchema: {
        action: z.enum(['create', 'rename', 'move', 'delete']).describe(t('tools.artifact_folder_manage.params.action')),
        id: z.string().optional().describe(t('tools.artifact_folder_manage.params.id')),
        name: z.string().optional().describe(t('tools.artifact_folder_manage.params.name')),
        path: z.string().optional().describe(t('tools.artifact_folder_manage.params.path')),
        parentId: z.string().optional().describe(t('tools.artifact_folder_manage.params.parentId')),
        parentPath: z.string().optional().describe(t('tools.artifact_folder_manage.params.parentPath')),
      },
    },
    async ({ action, id, name, path, parentId, parentPath }) => {
      try {
        const result = await resolveService().manageFolderForConversation(convId, {
          action,
          ...(id !== undefined ? { id } : {}),
          ...(name !== undefined ? { name } : {}),
          ...(path !== undefined ? { path } : {}),
          ...(parentId !== undefined ? { parentId: parentId.trim() === '' ? null : parentId } : {}),
          ...(parentPath !== undefined ? { parentPath: parentPath.trim() === '' ? null : parentPath } : {}),
        })
        if (result.deleted) return ok(JSON.stringify({ ok: true, ...result.deleted }, null, 2))
        return ok(JSON.stringify({ ok: true, folder: result.folder }, null, 2))
      } catch (error) {
        return failure(error)
      }
    }
  )

  server.registerTool(
    'artifact_tag_manage',
    {
      title: t('tools.artifact_tag_manage.title'),
      description: t('tools.artifact_tag_manage.description'),
      inputSchema: {
        action: z.enum(['create', 'update', 'delete']).describe(t('tools.artifact_tag_manage.params.action')),
        id: z.string().optional().describe(t('tools.artifact_tag_manage.params.id')),
        name: z.string().optional().describe(t('tools.artifact_tag_manage.params.name')),
        newName: z.string().optional().describe(t('tools.artifact_tag_manage.params.newName')),
        color: z.enum(ARTIFACT_TAG_COLORS).optional().describe(t('tools.artifact_tag_manage.params.color')),
      },
    },
    async ({ action, id, name, newName, color }) => {
      try {
        const result = await resolveService().manageTagForConversation(convId, {
          action,
          ...(id !== undefined ? { id } : {}),
          ...(name !== undefined ? { name } : {}),
          ...(newName !== undefined ? { newName } : {}),
          ...(color !== undefined ? { color } : {}),
        })
        if (result.deleted !== undefined) return ok(JSON.stringify({ ok: true, deleted: result.deleted }))
        return ok(JSON.stringify({ ok: true, tag: result.tag }, null, 2))
      } catch (error) {
        return failure(error)
      }
    }
  )
}
