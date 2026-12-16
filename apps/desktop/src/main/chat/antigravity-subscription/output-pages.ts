import { randomUUID } from 'node:crypto'
import { encodedTextBytes } from '../tools/output-page'
import { ANTIGRAVITY_FUNCTION_PREFIX, ANTIGRAVITY_CONTINUE_OUTPUT, type HostToolSpec } from './tool-catalog'

// Exact host names only. In particular, never re-run a command or assume an external MCP tool's cursor semantics.
export const PAGEABLE_TOOLS = new Set([
  'read',
  'grep',
  'glob',
  'webfetch',
  'mcp_search',
  'inspect_subagent',
  'use_skill',
  'history_read',
  'history_search',
  'plan_read',
  'memory_read',
  'memory_list',
  'memory_search',
  'notes_list_pages',
  'notes_read_page',
  'project_notes_list_pages',
  'project_notes_read_page',
  'list_conversations',
  'read_conversation',
  'wait_conversation',
  'bot_read',
  'bot_routines_runs',
  'desktop_read_chat',
  'desktop_read_chat_history',
  'desktop_wait_events',
  'runner_logs',
  'artifact_comments',
  'artifact_responses',
  'browser_console_logs',
  'browser_network_logs',
  'terminal_read',
])

export const CONTINUE_OUTPUT: HostToolSpec = {
  name: ANTIGRAVITY_CONTINUE_OUTPUT,
  description:
    'Read the next part of a large tool result in this turn. Use its cursor before following any native next page.',
  inputSchema: {
    type: 'object',
    properties: { cursor: { type: 'string' } },
    required: ['cursor'],
    additionalProperties: false,
  },
}

export function withSearchOffset(spec: HostToolSpec): HostToolSpec {
  if (spec.name !== 'grep' && spec.name !== 'glob') return spec
  const schema = spec.inputSchema
  return {
    ...spec,
    inputSchema: {
      ...schema,
      properties: {
        ...(schema.properties as object),
        offset: {
          type: 'integer',
          minimum: 1,
          description: '1-based first result. Use the offset returned by the previous page.',
        },
      },
    },
  }
}

interface Snapshot {
  prefix: string
  body: string
  suffix: string
  closing: number
  bytes: number
}

// Each fragment of untrusted artifact data must retain its warning and enclosing tags.
function snapshot(name: string, text: string): Snapshot {
  const bytes = Buffer.byteLength(text)
  if (name === 'artifact_comments' || name === 'artifact_responses') {
    const tag = name.replace('_', '-')
    const start = text.indexOf('\n<' + tag + ' ')
    const end = text.indexOf('>\n', start)
    const suffix = `\n</${tag}>`
    const close = text.indexOf(suffix, end)
    if (start >= 0 && end > start && close > end) {
      // Keep the original closing tag and any PostToolUse context together at the end of the data.
      return { prefix: text.slice(0, end + 2), body: text.slice(end + 2), suffix, closing: close - end - 2, bytes }
    }
  }
  return { prefix: '', body: text, suffix: '', closing: 0, bytes }
}

const MAX_SNAPSHOT_BYTES = 32 * 1024 * 1024
const MAX_SNAPSHOTS = 32
const HINT_BYTES = 160

/**
 * Subdivide an already authorized result without re-running a fetch, moving history window or opaque cursor.
 * Owned by one active turn. The opaque id never names a file, a tool or a result in another turn.
 */
export class OutputPages {
  private readonly entries = new Map<string, Snapshot>()
  private bytes = 0

  constructor(readonly maxBytes: number) {}

  first(name: string, text: string): string {
    if (text.length <= this.maxBytes && encodedTextBytes(text) <= this.maxBytes) return text
    const entry = snapshot(name, text)
    if (entry.bytes > MAX_SNAPSHOT_BYTES)
      throw new Error('Result exceeds the 32 MiB page store. Request a smaller range.')
    while (this.entries.size >= MAX_SNAPSHOTS || this.bytes + entry.bytes > MAX_SNAPSHOT_BYTES) {
      const oldest = this.entries.keys().next().value!
      this.bytes -= this.entries.get(oldest)!.bytes
      this.entries.delete(oldest)
    }
    const id = randomUUID()
    this.entries.set(id, entry)
    this.bytes += entry.bytes
    return this.render(id, entry, 0)
  }

  next(cursor: unknown): string {
    const match = typeof cursor === 'string' && /^([a-f0-9-]{36}):(\d{1,12})$/.exec(cursor)
    if (!match) throw new Error('Invalid output cursor.')
    const entry = this.entries.get(match[1])
    const offset = Number(match[2])
    if (!entry || !offset || offset >= entry.body.length || /[\uDC00-\uDFFF]/.test(entry.body[offset])) {
      throw new Error('Invalid or expired output cursor. Request the original page again.')
    }
    return this.render(match[1], entry, offset)
  }

  private render(id: string, entry: Snapshot, offset: number): string {
    const { body, closing } = entry
    const wrapped = offset < closing
    const prefix = wrapped ? entry.prefix : ''
    const suffix = wrapped ? entry.suffix : ''
    const budget = this.maxBytes - encodedTextBytes(prefix + suffix)
    const rest = body.slice(offset, offset + this.maxBytes)
    if (offset + rest.length === body.length && encodedTextBytes(prefix + rest) <= this.maxBytes) return prefix + rest

    // Find a prefix that fits even after JSON escaping. Never bisect a surrogate pair.
    let lo = 0
    let hi = wrapped ? Math.min(rest.length, closing - offset) : rest.length
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2)
      if (encodedTextBytes(rest.slice(0, mid)) <= budget - HINT_BYTES) lo = mid
      else hi = mid - 1
    }
    if (/[\uD800-\uDBFF]/.test(rest[lo - 1])) lo--
    if (lo <= 0) throw new Error('The output header exceeds the page budget.')
    const newline = rest.lastIndexOf('\n', lo - 1)
    // A short heading (e.g. a path) followed by a huge line should not consume a page by itself.
    const closes = offset + lo === closing
    const splitLine =
      !closes && (newline < 0 || (newline < 256 && newline + 1 < lo && rest.indexOf('\n', newline + 1) < 0))
    const length = splitLine || closes ? lo : newline + 1
    const note = splitLine ? 'Line continues. ' : ''
    const cursor = `${id}:${offset + length + (closes ? suffix.length : 0)}`
    return (
      prefix +
      rest.slice(0, length) +
      suffix +
      `\n\n[${note}Continue with ${ANTIGRAVITY_FUNCTION_PREFIX}${CONTINUE_OUTPUT.name} cursor=${cursor}]`
    )
  }
}
