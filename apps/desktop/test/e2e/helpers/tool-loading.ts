// BYOK requests declare optional app tools only in the get_tool_schemas index until the model loads them
// for the turn. Synthetic models load a tool first, then repeat the same call on the next request.
const LOADER = 'get_tool_schemas'

export function isToolLoadResult(content: string): boolean {
  return content.includes('Loaded for this turn:')
}

export function toolLoadCall(
  tools: ReadonlyArray<{ function: { name: string } }> | undefined,
  name: string
): { name: string; args: { names: string[] } } | null {
  const declared = tools ?? []
  if (declared.some((entry) => entry.function.name === name)) return null
  return declared.some((entry) => entry.function.name === LOADER) ? { name: LOADER, args: { names: [name] } } : null
}
