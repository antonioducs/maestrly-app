import type { ChatModelMeta } from '../../../shared/chat'
import type { AcpConfigSelectOption, AcpPromptCapabilities, AcpSessionSetupResult } from '../acp/protocol'

export interface AntigravityPromptCapabilities {
  readonly image: boolean
  readonly audio: boolean
  readonly embeddedContext: boolean
}

export function parseAntigravityPromptCapabilities(
  caps: AcpPromptCapabilities | undefined
): AntigravityPromptCapabilities {
  return {
    image: caps?.image !== false,
    audio: caps?.audio === true,
    embeddedContext: caps?.embeddedContext === true,
  }
}

export function antigravitySupportsNativeAudio(caps: AntigravityPromptCapabilities | undefined): boolean {
  return caps?.audio === true
}

/** Antigravity 1.5.27+ advertises `audio: true` alongside `embeddedContext: true` when binary resource blobs work. */
export function antigravitySupportsNativeVideo(caps: AntigravityPromptCapabilities | undefined): boolean {
  return caps?.audio === true && caps?.embeddedContext === true
}

export function antigravitySupportsNativePdf(caps: AntigravityPromptCapabilities | undefined): boolean {
  return caps?.audio === true && caps?.embeddedContext === true
}

export type AntigravityEffort = 'low' | 'medium' | 'high' | 'xhigh'

/**
 * One Maestrly model backed by one or more ACP `model` options. Antigravity encodes the thinking level in the
 * option itself ("Gemini 3.1 Pro (High)" = `gemini-pro-agent`), so effort variants are grouped under a stable id.
 */
export interface AntigravityModelEntry {
  /** Stable Maestrly id, e.g. `gemini-3.1-pro`. */
  id: string
  displayName: string
  /** Effort -> ACP option value. Empty for options without an effort suffix. */
  efforts: Partial<Record<AntigravityEffort, string>>
  defaultEffort?: AntigravityEffort
}

const EFFORT_ORDER: readonly AntigravityEffort[] = ['low', 'medium', 'high', 'xhigh']
const EFFORT_SUFFIX = /^(.*\S)\s*\((XHigh|High|Medium|Low)\)$/i

export function parseAntigravityModelOptions(options: readonly AcpConfigSelectOption[]): AntigravityModelEntry[] {
  const entries: AntigravityModelEntry[] = []
  const byId = new Map<string, AntigravityModelEntry>()
  for (const option of options) {
    if (!option || typeof option.value !== 'string' || !option.value) continue
    const name = typeof option.name === 'string' && option.name.trim() ? option.name.trim() : option.value
    const match = EFFORT_SUFFIX.exec(name)
    if (!match) {
      if (byId.has(option.value)) continue
      const entry: AntigravityModelEntry = { id: option.value, displayName: name, efforts: {} }
      byId.set(entry.id, entry)
      entries.push(entry)
      continue
    }
    const displayName = match[1]
    const effort = match[2].toLowerCase() as AntigravityEffort
    const id = displayName.toLowerCase().replace(/\s+/g, '-')
    let entry = byId.get(id)
    if (!entry) {
      entry = { id, displayName, efforts: {} }
      byId.set(id, entry)
      entries.push(entry)
    }
    entry.efforts[effort] ??= option.value
  }
  for (const entry of entries) {
    const defaultEffort = (['high', 'medium', 'low', 'xhigh'] as const).find((effort) => entry.efforts[effort])
    if (defaultEffort) entry.defaultEffort = defaultEffort
  }
  return entries
}

/**
 * The model catalog of a `session/new` response. Since ACP server 1.4 the `model` option lists one value per family
 * ("Gemini 4 Argon") and the level moves to a `thought_level` option that describes only the selected family. The
 * superseded `models` field still lists every concrete variant ("Gemini 4 Argon (High)"), which the server keeps
 * accepting as a `model` value, so it is preferred and the `model` option remains the fallback for older servers.
 */
export function antigravityModelEntriesFromSession(session: AcpSessionSetupResult): AntigravityModelEntry[] {
  const concrete = (session.models?.availableModels ?? []).flatMap((model) =>
    model && typeof model.modelId === 'string' && model.modelId
      ? [{ value: model.modelId, name: typeof model.name === 'string' ? model.name : model.modelId }]
      : []
  )
  if (concrete.length) return parseAntigravityModelOptions(concrete)
  const option = session.configOptions?.find((candidate) => candidate.id === 'model')
  return parseAntigravityModelOptions(option?.options ?? [])
}

/** ACP option value for a model and requested effort; unsupported or absent efforts fall back to the default. */
export function resolveAntigravityModelValue(
  entries: readonly AntigravityModelEntry[],
  modelId: string,
  effort?: string
): string | null {
  const entry = entries.find((candidate) => candidate.id === modelId)
  if (!entry) return null
  if (!entry.defaultEffort) return entry.id
  const requested = EFFORT_ORDER.includes(effort as AntigravityEffort) ? (effort as AntigravityEffort) : undefined
  return (requested && entry.efforts[requested]) || entry.efforts[entry.defaultEffort] || null
}

/**
 * The cheapest chat model that can call a built-in tool, at its lowest thinking level. Helper sessions (image
 * generation, web search) only forward the request: the work is done by the tool whichever model calls it.
 */
export function pickAntigravityHelperModel(
  entries: readonly AntigravityModelEntry[]
): { modelId: string; effort: 'low' } | null {
  const chat = entries.filter((entry) => !/image/i.test(`${entry.id} ${entry.displayName}`))
  const isFlash = (entry: AntigravityModelEntry) => /flash/i.test(`${entry.id} ${entry.displayName}`)
  const isLite = (entry: AntigravityModelEntry) => /lite/i.test(`${entry.id} ${entry.displayName}`)
  const entry =
    chat.find((candidate) => isFlash(candidate) && !isLite(candidate)) ?? chat.find(isFlash) ?? chat[0] ?? entries[0]
  return entry ? { modelId: entry.id, effort: 'low' } : null
}

export function antigravityModelEfforts(entry: AntigravityModelEntry): AntigravityEffort[] {
  return EFFORT_ORDER.filter((effort) => entry.efforts[effort])
}

export function antigravityModelMeta(entry: AntigravityModelEntry): ChatModelMeta {
  const efforts = antigravityModelEfforts(entry)
  // User attachments and tool images are delivered directly (inline <= 10 KiB in MCP, mid-turn ACP steering above).
  return { chatCapable: true, vision: true, reasoning: efforts.length > 0, reasoningEfforts: efforts }
}
