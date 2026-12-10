import { ArtifactHostError, type BundleFile, MAX_INLINE_BYTES } from '@maestrly/artifact-host'
import { z } from 'zod'
import { getArtifactsService } from '../../artifacts'
import type { ArtifactChange, ArtifactsService } from '../../artifacts/service'
import { RepositoryScopeError } from '../../repository-scope'
import { err, type McpToolContext, ok } from './context'

/** Turns a failed artifact operation into what the agent is told, never leaking more than the error's own message. */
export function artifactToolFailure(t: McpToolContext['t']) {
  return (error: unknown) => {
    if (error instanceof RepositoryScopeError)
      return err(t('errors.artifacts.directoryRefused', { message: error.message }))
    if (!(error instanceof ArtifactHostError)) {
      console.error('[artifacts] tool failed:', error instanceof Error ? error.message : String(error))
      return err(t('errors.artifacts.internal'))
    }
    if (error.code === 'host_unavailable') {
      const reason = error.details?.reason
      // With several servers, the error names the one it is about.
      const server = typeof error.details?.server === 'string' ? error.details.server : ''
      if (reason === 'server_absent') return err(t('errors.artifacts.serverAbsent'))
      if (reason === 'server_unsupported')
        return err(
          server ? t('errors.artifacts.serverUnsupportedNamed', { server }) : t('errors.artifacts.serverUnsupported')
        )
      if (reason === 'server_unreachable')
        return err(
          server ? t('errors.artifacts.serverUnavailableNamed', { server }) : t('errors.artifacts.serverUnavailable')
        )
      if (reason === 'server_off')
        return err(server ? t('errors.artifacts.serverOffNamed', { server }) : t('errors.artifacts.serverOff'))
      if (reason === 'bot_off') return err(t('errors.artifacts.botOff'))
      if (reason === 'no_viewer') return err(t('errors.artifacts.noViewer'))
      if (reason === 'on_this_computer') return err(t('errors.artifacts.onThisComputer'))
      return err(t('errors.artifacts.hostUnavailable'))
    }
    // A whiteboard where a page was expected, or the reverse, and a server that has no whiteboards: no file is wrong.
    if (error.code === 'unsupported_type' && typeof error.details?.path !== 'string')
      return err(
        error.details?.reason === 'no_whiteboards'
          ? t('errors.artifacts.noWhiteboards')
          : t('errors.artifacts.wrongKind', { message: error.message })
      )
    return err(t(`errors.artifacts.${error.code}`, { ...error.details, message: error.message }))
  }
}

const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/
const encoder = new TextEncoder()

type InlineFile = { path: string; content: string; encoding?: 'utf8' | 'base64' }

/**
 * Artifacts: versioned web pages the agent publishes for the user. Agents create, update, read and open artifacts on
 * the server; sharing and deletion stay with the owner in the app.
 */
export function registerArtifactTools(
  ctx: McpToolContext,
  resolveService: () => ArtifactsService = getArtifactsService,
  options: { open?: boolean } = {}
): void {
  const { server, convId, t } = ctx

  const inlineFile = z.object({
    path: z.string().describe(t('tools.artifact_create.params.filePath')),
    content: z.string().describe(t('tools.artifact_create.params.fileContent')),
    encoding: z.enum(['utf8', 'base64']).optional().describe(t('tools.artifact_create.params.fileEncoding')),
  })

  function decode(files: readonly InlineFile[]): { files: BundleFile[] } | { error: string } {
    const decoded: BundleFile[] = []
    let total = 0
    for (const file of files) {
      let bytes: Uint8Array
      if (file.encoding === 'base64') {
        if (file.content.length % 4 !== 0 || !BASE64.test(file.content))
          return { error: t('errors.artifacts.invalidEncoding', { path: file.path }) }
        bytes = new Uint8Array(Buffer.from(file.content, 'base64'))
      } else {
        bytes = encoder.encode(file.content)
      }
      total += bytes.byteLength
      if (total > MAX_INLINE_BYTES) return { error: t('errors.artifacts.inlineTooLarge') }
      decoded.push({ path: file.path, bytes })
    }
    return { files: decoded }
  }

  const failure = artifactToolFailure(t)

  const published = (result: {
    detail: { id: string; title: string; currentVersion: number }
    skipped: string[]
    folder?: { id: string; path: string } | null
    tags?: string[]
  }) =>
    ok(
      JSON.stringify({
        ok: true,
        artifact: {
          id: result.detail.id,
          title: result.detail.title,
          version: result.detail.currentVersion,
          ...(result.folder ? { folder: result.folder } : {}),
          ...(result.tags && result.tags.length ? { tags: result.tags } : {}),
        },
        skipped: result.skipped,
        note: t('returns.artifacts.note'),
      })
    )

  server.registerTool(
    'artifact_create',
    {
      title: t('tools.artifact_create.title'),
      description: t('tools.artifact_create.description'),
      inputSchema: {
        title: z.string().describe(t('tools.artifact_create.params.title')),
        description: z.string().optional().describe(t('tools.artifact_create.params.description')),
        files: z.array(inlineFile).optional().describe(t('tools.artifact_create.params.files')),
        directory: z.string().optional().describe(t('tools.artifact_create.params.directory')),
        entry: z.string().optional().describe(t('tools.artifact_create.params.entry')),
        folderId: z.string().optional().describe(t('tools.artifact_create.params.folderId')),
        folderPath: z.string().optional().describe(t('tools.artifact_create.params.folderPath')),
        tags: z.array(z.string()).optional().describe(t('tools.artifact_create.params.tags')),
      },
    },
    async ({ title, description, files, directory, entry, folderId, folderPath, tags }) => {
      if ((files === undefined) === (directory === undefined)) return err(t('errors.artifacts.inputConflict'))
      const org = {
        ...(folderId !== undefined ? { folderId } : {}),
        ...(folderPath !== undefined ? { folderPath } : {}),
        ...(tags !== undefined ? { tags } : {}),
      }
      try {
        if (files) {
          const decoded = decode(files)
          if ('error' in decoded) return err(decoded.error)
          return published(
            await resolveService().create(convId, { title, description, entry, files: decoded.files, ...org })
          )
        }
        return published(await resolveService().create(convId, { title, description, entry, directory, ...org }))
      } catch (error) {
        return failure(error)
      }
    }
  )

  server.registerTool(
    'artifact_update',
    {
      title: t('tools.artifact_update.title'),
      description: t('tools.artifact_update.description'),
      inputSchema: {
        id: z.string().describe(t('tools.artifact_update.params.id')),
        baseVersion: z.number().int().describe(t('tools.artifact_update.params.baseVersion')),
        summary: z.string().optional().describe(t('tools.artifact_update.params.summary')),
        edits: z
          .array(
            z.object({
              path: z.string(),
              oldText: z.string().describe(t('tools.artifact_update.params.oldText')),
              newText: z.string(),
            })
          )
          .optional()
          .describe(t('tools.artifact_update.params.edits')),
        files: z.array(inlineFile).optional().describe(t('tools.artifact_update.params.files')),
        delete: z.array(z.string()).optional().describe(t('tools.artifact_update.params.delete')),
        directory: z.string().optional().describe(t('tools.artifact_update.params.directory')),
        entry: z.string().optional().describe(t('tools.artifact_update.params.entry')),
      },
    },
    async ({ id, baseVersion, summary, edits, files, delete: remove, directory, entry }) => {
      const modes = [edits !== undefined, files !== undefined || remove !== undefined, directory !== undefined]
      if (modes.filter(Boolean).length !== 1) return err(t('errors.artifacts.inputConflict'))
      let change: ArtifactChange
      if (edits) change = { kind: 'edits', edits }
      else if (directory !== undefined) change = { kind: 'directory', directory }
      else {
        const decoded = decode(files ?? [])
        if ('error' in decoded) return err(decoded.error)
        change = { kind: 'files', files: decoded.files, delete: remove ?? [] }
      }
      try {
        return published(await resolveService().update(convId, { id, baseVersion, summary, entry, change }))
      } catch (error) {
        return failure(error)
      }
    }
  )

  server.registerTool(
    'artifact_get',
    {
      title: t('tools.artifact_get.title'),
      description: t('tools.artifact_get.description'),
      inputSchema: {
        id: z.string().describe(t('tools.artifact_get.params.id')),
        version: z.number().int().optional().describe(t('tools.artifact_get.params.version')),
        path: z.string().optional().describe(t('tools.artifact_get.params.path')),
      },
    },
    async ({ id, version, path }) => {
      try {
        const service = resolveService()
        const enriched = await service.getEnrichedForConversation(convId, id)
        const { detail } = enriched
        const number = version ?? detail.currentVersion
        if (path !== undefined) {
          const file = await service.readTextForConversation(convId, id, number, path)
          return ok(JSON.stringify({ path, version: number, truncated: file.truncated, content: file.text }))
        }
        const files = await service.listFilesForConversation(convId, id, number)
        return ok(
          JSON.stringify(
            {
              id: detail.id,
              title: detail.title,
              description: detail.description,
              currentVersion: detail.currentVersion,
              version: number,
              ...(enriched.organizationSupported ? { folder: enriched.folder, tags: enriched.tags } : {}),
              versions: detail.versions.map((v) => ({ number: v.number, summary: v.summary, createdAt: v.createdAt })),
              files: files.map((file) => ({ path: file.path, bytes: file.bytes, text: file.text })),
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
    'artifact_list',
    {
      title: t('tools.artifact_list.title'),
      description: t('tools.artifact_list.description'),
      inputSchema: {
        scope: z.enum(['all', 'project', 'conversation']).optional().describe(t('tools.artifact_list.params.scope')),
        folderId: z.string().optional().describe(t('tools.artifact_list.params.folderId')),
        folderPath: z.string().optional().describe(t('tools.artifact_list.params.folderPath')),
        unfiled: z.boolean().optional().describe(t('tools.artifact_list.params.unfiled')),
        recursive: z.boolean().optional().describe(t('tools.artifact_list.params.recursive')),
        tags: z.array(z.string()).optional().describe(t('tools.artifact_list.params.tags')),
      },
    },
    async ({ scope, folderId, folderPath, unfiled, recursive, tags }) => {
      try {
        const result = await resolveService().listEnrichedForConversation(convId, {
          scope: scope ?? 'all',
          ...(folderId !== undefined ? { folderId } : {}),
          ...(folderPath !== undefined ? { folderPath } : {}),
          ...(unfiled !== undefined ? { unfiled } : {}),
          ...(recursive !== undefined ? { recursive } : {}),
          ...(tags !== undefined ? { tags } : {}),
        })
        return ok(
          JSON.stringify(
            {
              ...(result.organizationSupported
                ? {
                    folders: result.folders.map((folder) => ({
                      id: folder.id,
                      name: folder.name,
                      parentId: folder.parentId,
                      path: folder.path,
                      artifactCount: folder.totalArtifactCount,
                    })),
                    tags: result.tags.map((tag) => ({
                      id: tag.id,
                      name: tag.name,
                      color: tag.color,
                      artifactCount: tag.artifactCount,
                    })),
                  }
                : {}),
              artifacts: result.artifacts.map((artifact) => ({
                id: artifact.id,
                kind: artifact.kind ?? 'page',
                title: artifact.title,
                currentVersion: artifact.currentVersion,
                ...(result.organizationSupported
                  ? {
                      folderId: artifact.folderId ?? null,
                      folderPath: artifact.folderPath,
                      tags: artifact.tagNames,
                    }
                  : {}),
                workspaceId: artifact.workspaceId,
                conversationId: artifact.conversationId,
                updatedAt: artifact.updatedAt,
              })),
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

  if (options.open === false) return
  server.registerTool(
    'artifact_open',
    {
      title: t('tools.artifact_open.title'),
      description: t('tools.artifact_open.description'),
      inputSchema: {
        id: z.string().describe(t('tools.artifact_open.params.id')),
        version: z.number().int().optional().describe(t('tools.artifact_open.params.version')),
      },
    },
    async ({ id, version }) => {
      try {
        const service = resolveService()
        const detail = await service.openInConversation(convId, id, version, {
          activate: true,
        })
        return ok(
          t(service.opensOnViewer ? 'returns.artifacts.openRequested' : 'returns.artifacts.opened', {
            title: detail.title,
            version: version ?? detail.currentVersion,
          })
        )
      } catch (error) {
        return failure(error)
      }
    }
  )
}
