import { tool, type ToolSet } from 'ai'
import { z } from 'zod'
import { deferredLoadingToolNames } from './tool-policy'

export const APP_TOOL_SCHEMAS = 'get_tool_schemas'
export const appSchemaRequest = z.strictObject({ names: z.array(z.string().min(1)).min(1).max(25) })

/** Only names from the filtered, executable surface belong in the index. Keep it stable across steps. */
export function appToolIndex(tools: ToolSet, deferred: Iterable<string>): string {
  return [...deferred]
    .sort()
    .map((name) => {
      const description = tools[name].description
      const flat = typeof description === 'string' ? description.replace(/\s+/g, ' ').trim() : ''
      const summary = /^(.+?[.!?])(?:\s|$)/.exec(flat)?.[1] ?? flat
      const brief = summary.length > 80 ? summary.slice(0, 79).replace(/\s+\S*$/, '') + '…' : summary
      return `${name}: ${brief || name.replaceAll('_', ' ')}`
    })
    .join('\n')
}

/**
 * One instance per BYOK turn, outside the retry/continuation loop. AI SDK 7 filters both declarations
 * and execution against each step's activeTools snapshot. A parallel call cannot use a just-loaded tool.
 * Append new declarations after the stable prefix and start fresh on the next turn.
 */
export function createStepTools(tools: ToolSet, nativeSearch: boolean) {
  const deferred = nativeSearch ? new Set<string>() : deferredLoadingToolNames(tools)
  if (!deferred.size) return { tools, prepareStep: undefined, notLoaded: undefined }

  const active = new Set(Object.keys(tools).filter((name) => !deferred.has(name)))
  active.add(APP_TOOL_SCHEMAS)
  const loader = tool({
    description:
      'Load app tool schemas by exact name. Call the tools directly starting on the NEXT step. ' +
      'Loaded tools stay available until the end of this turn.\n' +
      appToolIndex(tools, deferred),
    metadata: { readOnly: true, parallelSafe: true },
    inputSchema: appSchemaRequest,
    execute: async ({ names }) => {
      if (names.some((name) => !deferred.has(name))) throw new Error('Request only names in the app tool index.')
      for (const name of names) active.add(name)
      return `Loaded for this turn: ${names.join(', ')}.`
    },
  })
  return {
    tools: { ...tools, [APP_TOOL_SCHEMAS]: loader },
    prepareStep: () => {
      const activeTools = [...active]
      return { activeTools, toolOrder: activeTools }
    },
    // A direct call to an indexed tool must point at the loader, not report the tool as nonexistent.
    notLoaded: (name: string): string | undefined =>
      deferred.has(name) && !active.has(name)
        ? `The tool ${JSON.stringify(name)} is in the app tool index but not loaded yet, so the call was not executed. ` +
          `Call ${APP_TOOL_SCHEMAS} with {"names":[${JSON.stringify(name)}]}, then call it on the next step.`
        : undefined,
  }
}
