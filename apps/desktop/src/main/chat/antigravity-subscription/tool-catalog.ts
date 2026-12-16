import { createHash } from 'node:crypto'
import { asSchema } from '@ai-sdk/provider-utils'
import type { Tool, ToolSet } from 'ai'
import { ANTIGRAVITY_HOST_MCP_SERVER_NAME } from './permissions'

export interface HostToolSpec {
  name: string
  description: string
  inputSchema: Record<string, unknown>
}

export const ANTIGRAVITY_TOOL_SIGNATURE_VERSION = 3

/**
 * Bytes the tools Maestrly declares (its `tools/list`) may take. Antigravity 1.5.20 declares every tool of an MCP
 * server it gets through ACP and, past its 20,000-token budget for customizations, silently drops the largest ones:
 * the model then gets `unknown tool` for them. About 64 KB of these declarations fit that budget in a test; the
 * margin covers its tokenizer.
 */
export const ANTIGRAVITY_DECLARED_TOOLS_MAX_BYTES = 45_000

/** Host tool that returns the descriptions and schemas of the tools that are not declared. */
export const ANTIGRAVITY_TOOL_SCHEMAS_TOOL = 'get_tool_schemas'
/** Host tool that runs a tool that is not declared. */
export const ANTIGRAVITY_CALL_TOOL = 'call_tool'
/** The pagination hint calls this host tool directly, so it must stay declared. */
export const ANTIGRAVITY_CONTINUE_OUTPUT = 'continue_output'
/** Antigravity names the function of an MCP tool `mcp_<server>_<tool>`. */
export const ANTIGRAVITY_FUNCTION_PREFIX = `mcp_${ANTIGRAVITY_HOST_MCP_SERVER_NAME}_`
const DEFAULT_API_PREFIX = 'default_api:'
const LEGACY_PREFIX = `${ANTIGRAVITY_HOST_MCP_SERVER_NAME}_`
const TOOL_SCHEMAS_MAX_NAMES = 25
const SUMMARY_MAX_CHARS = 160
const fn = (name: string) => `${ANTIGRAVITY_FUNCTION_PREFIX}${name}`

const TOOL_SCHEMAS_SPEC: HostToolSpec = {
  name: ANTIGRAVITY_TOOL_SCHEMAS_TOOL,
  description: `Returns the full description and JSON Schema of tools listed in <maestrly_tools>, which are not declared as functions. Call it before running one of them with ${fn(ANTIGRAVITY_CALL_TOOL)} for the first time.`,
  inputSchema: {
    type: 'object',
    properties: {
      names: {
        type: 'array',
        items: { type: 'string' },
        minItems: 1,
        maxItems: TOOL_SCHEMAS_MAX_NAMES,
        description: 'Tool names as listed in <maestrly_tools>.',
      },
    },
    required: ['names'],
    additionalProperties: false,
  },
}

const CALL_TOOL_SPEC: HostToolSpec = {
  name: ANTIGRAVITY_CALL_TOOL,
  description: `Runs a tool listed in <maestrly_tools>, which is not declared as a function. Pass its name as listed and arguments that match the JSON Schema ${fn(ANTIGRAVITY_TOOL_SCHEMAS_TOOL)} returned for it.`,
  inputSchema: {
    type: 'object',
    properties: {
      name: { type: 'string', minLength: 1, description: 'Tool name as listed in <maestrly_tools>.' },
      arguments: {
        type: 'object',
        additionalProperties: true,
        description: 'Arguments of that tool, matching its JSON Schema exactly.',
      },
    },
    required: ['name'],
    additionalProperties: false,
  },
}

const byName = (left: HostToolSpec, right: HostToolSpec) => left.name.localeCompare(right.name)

/** MCP tool definitions for every executable tool in the set, sorted by name. */
export async function hostToolSpecs(tools: ToolSet): Promise<HostToolSpec[]> {
  const specs: HostToolSpec[] = []
  for (const [name, raw] of Object.entries(tools)) {
    const tool = raw as Tool
    if (!tool || typeof tool.execute !== 'function' || !tool.inputSchema) continue
    const jsonSchema = (await asSchema(tool.inputSchema).jsonSchema) as Record<string, unknown>
    specs.push({
      name,
      description:
        typeof tool.description === 'string' && tool.description ? tool.description : `Maestrly tool ${name}.`,
      inputSchema: jsonSchema && typeof jsonSchema === 'object' ? jsonSchema : { type: 'object' },
    })
  }
  return specs.sort(byName)
}

/**
 * Covers names, descriptions, schemas, and which tools are not declared: a session is reusable only if the model saw
 * exactly these tools.
 */
export function antigravityToolSignature(specs: readonly HostToolSpec[], summarized: Iterable<string> = []): string {
  return createHash('sha256')
    .update(JSON.stringify({ version: ANTIGRAVITY_TOOL_SIGNATURE_VERSION, specs, summarized: [...summarized].sort() }))
    .digest('hex')
}

/**
 * Regex syntax that ECMAScript (JSON Schema) and Go's RE2 read alike: literals, classes, anchors, quantifiers,
 * non-capturing groups and common escapes. Lookaround, backreferences, named groups and other escapes fall outside.
 */
const PORTABLE_PATTERN = /^(?:[^\\(]|\\[dDwWsS.\-/\\[\]{}()*+?|^$ntrf]|\((?!\?)|\(\?:)*$/

/**
 * The schema as Antigravity may receive it. The runtime compiles every declared schema with Go's regexp, and a single
 * pattern it rejects fails the whole session ("building toolbox: ... advertises an invalid parameter schema"), so
 * declared schemas keep only portable patterns. Maestrly still validates every call against the full schema.
 */
export function antigravityDeclaredSchema(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(antigravityDeclaredSchema)
  if (!value || typeof value !== 'object') return value
  const entries: Array<[string, unknown]> = []
  for (const [key, item] of Object.entries(value)) {
    if (key === 'pattern' && typeof item === 'string') {
      if (PORTABLE_PATTERN.test(item)) entries.push([key, item])
    } else if (key === 'patternProperties' && item && typeof item === 'object' && !Array.isArray(item)) {
      const kept = Object.entries(item).filter(([pattern]) => PORTABLE_PATTERN.test(pattern))
      entries.push([
        key,
        Object.fromEntries(kept.map(([pattern, schema]) => [pattern, antigravityDeclaredSchema(schema)])),
      ])
    } else {
      entries.push([key, antigravityDeclaredSchema(item)])
    }
  }
  return Object.fromEntries(entries)
}

function declaredSpec(spec: HostToolSpec): HostToolSpec {
  return { ...spec, inputSchema: antigravityDeclaredSchema(spec.inputSchema) as Record<string, unknown> }
}

function summarize(description: string): string {
  const flat = description.replace(/\s+/g, ' ').trim()
  const sentence = /^(.+?[.!?])(?:\s|$)/.exec(flat)?.[1] ?? flat
  return sentence.length <= SUMMARY_MAX_CHARS ? sentence : `${sentence.slice(0, SUMMARY_MAX_CHARS - 1).trimEnd()}…`
}

/**
 * The `<maestrly_tools>` block of a session's system prompt. Antigravity declares the other tools to the model with
 * their descriptions and schemas, so the block lists only the `summarized` ones, which are not declared: one line
 * each, with how to look them up and run them.
 */
export function renderAntigravityToolCatalog(
  specs: readonly HostToolSpec[],
  summarized: ReadonlySet<string> = new Set()
): string {
  const brief = specs.filter((spec) => summarized.has(spec.name))
  const lines = [
    '<maestrly_tools>',
    `Your tools are the functions of MCP server "${ANTIGRAVITY_HOST_MCP_SERVER_NAME}", named ${fn('<tool>')}, plus the tools listed below. Built-in Antigravity tools are disabled and any other tool is unavailable.`,
    ...(brief.length
      ? [
          `The tools below are not declared as functions, to keep every request small, so calling ${fn('<tool>')} fails for them. Before using one for the first time, call ${fn(ANTIGRAVITY_TOOL_SCHEMAS_TOOL)} with its name (several names per call are fine). Then run it with ${fn(ANTIGRAVITY_CALL_TOOL)}, passing its name as listed and arguments that match the returned schema exactly.`,
          ...brief.map((spec) => `- ${spec.name}: ${summarize(spec.description)}`),
        ]
      : []),
    '</maestrly_tools>',
  ]
  return lines.join('\n')
}

export interface AntigravityToolCatalogPlan {
  /** Every tool the host runs: the given ones, plus `get_tool_schemas` and `call_tool` when some tool is summarized. */
  specs: HostToolSpec[]
  /** What `tools/list` declares to Antigravity: every tool that is not summarized, with a schema it can compile. */
  declared: HostToolSpec[]
  /** Tools that are not declared: the catalog lists them by name and summary, and `call_tool` runs them. */
  summarized: ReadonlySet<string>
  catalog: string
}

/**
 * Declares tools within `maxBytes` so that Antigravity never drops one on its own. The `deferred` tools are never
 * declared. While the rest does not fit, whole tiers stop being declared in order (external MCP tools before app
 * tools, for example), then the remaining tools, largest first. Tools that are not declared stay usable through
 * `get_tool_schemas` and `call_tool`. The plan depends only on the specs, so the same tools always produce the same
 * catalog and signature.
 */
export function planAntigravityToolCatalog(
  specs: readonly HostToolSpec[],
  tiers: readonly (readonly string[])[] = [],
  maxBytes = ANTIGRAVITY_DECLARED_TOOLS_MAX_BYTES,
  deferred: readonly string[] = []
): AntigravityToolCatalogPlan {
  const sorted = [...specs].sort(byName)
  const present = new Set(sorted.map((spec) => spec.name))
  // A tool of the toolset already owns one of the host's names: nothing can be summarized, so everything is declared.
  if (present.has(TOOL_SCHEMAS_SPEC.name) || present.has(CALL_TOOL_SPEC.name)) {
    return {
      specs: sorted,
      declared: sorted.map(declaredSpec),
      summarized: new Set(),
      catalog: renderAntigravityToolCatalog(sorted),
    }
  }
  const served = [...sorted, TOOL_SCHEMAS_SPEC, CALL_TOOL_SPEC].sort(byName)
  const declarations = new Map(served.map((spec) => [spec.name, declaredSpec(spec)]))
  const sizes = new Map(
    [...declarations].map(([name, spec]) => [name, Buffer.byteLength(JSON.stringify(spec), 'utf8')])
  )
  const canSummarize = (name: string) => name !== ANTIGRAVITY_CONTINUE_OUTPUT && present.has(name)
  const summarized = new Set(deferred.filter(canSummarize))
  // The exact size of `JSON.stringify(declared)`: the entries, their commas and the brackets.
  const declaredBytes = () => {
    const names = (summarized.size ? served : sorted).filter((spec) => !summarized.has(spec.name))
    return names.reduce((total, spec) => total + (sizes.get(spec.name) ?? 0), 2 + Math.max(0, names.length - 1))
  }
  const fits = () => declaredBytes() <= maxBytes
  for (const tier of tiers) {
    if (fits()) break
    for (const name of tier) if (canSummarize(name)) summarized.add(name)
  }
  if (!fits()) {
    const remaining = sorted
      .filter((spec) => canSummarize(spec.name) && !summarized.has(spec.name))
      .sort((left, right) => (sizes.get(right.name) ?? 0) - (sizes.get(left.name) ?? 0) || byName(left, right))
    for (const spec of remaining) {
      summarized.add(spec.name)
      if (fits()) break
    }
  }
  if (!summarized.size) {
    return {
      specs: sorted,
      declared: sorted.map((spec) => declarations.get(spec.name)!),
      summarized,
      catalog: renderAntigravityToolCatalog(sorted),
    }
  }
  return {
    specs: served,
    declared: served.filter((spec) => !summarized.has(spec.name)).map((spec) => declarations.get(spec.name)!),
    summarized,
    catalog: renderAntigravityToolCatalog(served, summarized),
  }
}

/** The tool a name given by the model refers to: as listed, or with the function or legacy server prefix. */
export function resolveAntigravityToolName(specs: readonly HostToolSpec[], name: string): HostToolSpec | undefined {
  const trimmed = name.trim()
  const normalized = trimmed.startsWith(DEFAULT_API_PREFIX) ? trimmed.slice(DEFAULT_API_PREFIX.length) : trimmed
  const index = new Map(specs.map((spec) => [spec.name, spec]))
  const exact = index.get(normalized)
  if (exact) return exact
  for (const prefix of [ANTIGRAVITY_FUNCTION_PREFIX, LEGACY_PREFIX]) {
    const spec = normalized.startsWith(prefix) ? index.get(normalized.slice(prefix.length)) : undefined
    if (spec) return spec
  }
  return undefined
}

/** Answer of `get_tool_schemas`: the full entry of each requested tool. */
export function antigravityToolSchemasText(specs: readonly HostToolSpec[], input: unknown): string {
  const raw = (input as { names?: unknown } | null)?.names
  const requested = (Array.isArray(raw) ? raw : [])
    .filter((name): name is string => typeof name === 'string' && Boolean(name.trim()))
    .slice(0, TOOL_SCHEMAS_MAX_NAMES)
  if (!requested.length) return `Pass the tool names in "names" (at most ${TOOL_SCHEMAS_MAX_NAMES}).`
  const entries: string[] = []
  const unknown: string[] = []
  for (const name of requested) {
    const spec = resolveAntigravityToolName(specs, name)
    if (!spec) {
      unknown.push(name.trim())
      continue
    }
    entries.push(
      `- ${spec.name}: ${spec.description.replace(/\s+/g, ' ').trim()}\n  arguments: ${JSON.stringify(spec.inputSchema)}`
    )
  }
  if (unknown.length) entries.push(`Unknown tools: ${unknown.join(', ')}. Use the names listed in <maestrly_tools>.`)
  return entries.join('\n')
}
