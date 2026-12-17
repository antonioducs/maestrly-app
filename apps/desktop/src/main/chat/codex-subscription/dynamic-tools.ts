export interface DynamicToolFunctionSpec {
  type: 'function'
  name: string
  description: string
  inputSchema: unknown
  deferLoading?: boolean
}

export interface DynamicToolNamespaceSpec {
  type: 'namespace'
  name: string
  description: string
  tools: DynamicToolFunctionSpec[]
}

export type DynamicToolRegistrationSpec = DynamicToolFunctionSpec | DynamicToolNamespaceSpec

const DEFERRED_NAMESPACE_BASE = 'maestrly_deferred'
const DEFERRED_NAMESPACE_DESCRIPTION = 'Maestrly MCP and app tools discovered on demand.'

function namespaceName(base: string, specs: readonly DynamicToolFunctionSpec[]): string {
  const functionNames = new Set(specs.map((spec) => spec.name))
  if (!functionNames.has(base)) return base
  let suffix = 2
  while (functionNames.has(`${base}_${suffix}`)) suffix += 1
  return `${base}_${suffix}`
}

/**
 * The Codex app-server accepts deferLoading only on functions nested under a namespace. Runtime dispatch remains
 * flat because item/tool/call sends the child function name separately from its namespace.
 */
export function dynamicToolRegistrations(
  specs: readonly DynamicToolFunctionSpec[],
  root = false
): DynamicToolRegistrationSpec[] {
  const eager = specs.filter((spec) => spec.deferLoading !== true)
  const deferred = specs.filter((spec) => spec.deferLoading === true)
  // Flat host names are alphabetized into the CLI's native functions by Code Mode. A separate
  // namespace keeps the native declarations first, including when host schemas must stay eager.
  const loaded: DynamicToolRegistrationSpec[] =
    root && eager.length
      ? [
          {
            type: 'namespace',
            name: namespaceName('maestrly_host', specs),
            description: 'Maestrly host tools. Only use capabilities enabled for this turn.',
            tools: eager,
          },
        ]
      : eager
  if (!deferred.length) return loaded
  return [
    ...loaded,
    {
      type: 'namespace',
      name: namespaceName(DEFERRED_NAMESPACE_BASE, specs),
      description: DEFERRED_NAMESPACE_DESCRIPTION,
      tools: deferred,
    },
  ]
}
