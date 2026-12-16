const invalid =
  /invalid (?:tool|argument|input|parameter)|unknown tool|tool (?:not found|does not exist)|schema validation|malformed (?:json|tool)/i
export function sum(rows, key) {
  return rows.length && rows.every((r) => Number.isFinite(r[key])) ? rows.reduce((n, r) => n + r[key], 0) : null
}
export function totals(turns) {
  return Object.fromEntries(
    ['input', 'output', 'cacheRead', 'toolCalls', 'invalidToolCalls'].map((k) => [k, sum(turns, k)])
  )
}
export function desktopMetrics(messages, model, asked, harness, diag = []) {
  const parts = messages.flatMap((m) => m.parts)
  const tools = parts.filter((p) => p.type === 'tool')
  const calls = diag.filter((d) => d.kind === 'model-call-usage')
  const usage = calls.length
    ? calls
    : messages
        .filter((m) => m.usage)
        .map(({ usage: u }) => ({
          input: u.input,
          output: u.output,
          cacheRead: u.cachedInput,
        }))
  const terminal = messages.at(-1)
  const profile = diag.find((e) => e.kind === 'harness-behavior-profile' && !e.agent)
  return {
    model,
    harness: profile?.profile ?? harness,
    effectiveEffort: profile?.effort ?? null,
    diagCalls: calls.length,
    input: sum(usage, 'input'),
    output: sum(usage, 'output'),
    cacheRead: sum(usage, 'cacheRead'),
    toolCalls: tools.length,
    invalidToolCalls: tools.filter((t) => invalid.test(t.state.error)).length,
    pending: asked,
    asked: asked || tools.some((t) => /question|request_user_input/.test(t.toolName) || t.state.status === 'denied'),
    failed:
      Boolean(profile && profile.resolvedModel !== model) ||
      messages.some(
        (m) => m.error || m.errorCode || m.finishReason === 'error' || (m.model && m.model.modelId !== model)
      ),
    final: finalText(terminal?.parts ?? []),
  }
}

// Like the CLIs' last agent message: the text after the last tool call, not a preamble written before it.
function finalText(parts) {
  const texts = (list) => list.filter((p) => p.type === 'text').map((p) => p.text)
  const after = texts(parts.slice(parts.findLastIndex((p) => p.type === 'tool') + 1)).join('')
  return after || texts(parts).at(-1) || ''
}

const ANTIGRAVITY_QUESTIONS = new Set(['ask_question', 'ask_permission', 'ask_custom_permission'])

// Antigravity 1.5.32 print mode: {event:'init'|'step_update'|'result', [event]: {...}}.
function antigravityEvent(e, model, result, pending) {
  const body = e[e.event] ?? {}
  if (e.event === 'init' && body.model && body.model !== model) result.failed = true
  if (e.event === 'step_update' && body.step_type === 'tool') {
    const id = 'step:' + body.step_index
    if (ANTIGRAVITY_QUESTIONS.has(body.tool_name)) {
      result.asked = true
      if (body.state === 'DONE') pending.delete(id)
      else pending.add(id)
    }
    if (body.state === 'DONE') {
      result.toolCalls++
      if (invalid.test(JSON.stringify(body.tool_info?.error ?? body.error ?? ''))) result.invalidToolCalls++
    }
  }
  if (e.event !== 'result') return false
  if (body.status !== 'SUCCESS') result.failed = true
  if (typeof body.response === 'string') result.final = body.response
  const u = body.usage
  if (u) {
    // input_tokens excludes the cache reads reported beside it.
    result.input = u.input_tokens ?? null
    result.output = u.output_tokens ?? null
    result.cacheRead = u.cache_read_tokens ?? null
  }
  return true
}

export function cliMetrics(events, model) {
  const result = {
    model,
    toolCalls: 0,
    invalidToolCalls: 0,
    asked: false,
    pending: false,
    failed: false,
    final: '',
    input: null,
    output: null,
    cacheRead: null,
  }
  const pending = new Set()
  let complete = false
  let session
  for (const e of events) {
    session ??= e.thread_id ?? e.session_id ?? e.conversation_id ?? e[e.event]?.conversation_id
    if (e.event) {
      if (antigravityEvent(e, model, result, pending)) complete = true
      continue
    }
    if (e.type === 'system' && e.subtype === 'init' && e.model && e.model !== model) result.failed = true
    if (e.type === 'item.completed') {
      const i = e.item
      if (i.type === 'agent_message') result.final = i.text
      else if (
        [
          'command_execution',
          'file_change',
          'mcp_tool_call',
          'web_search',
          'collab_tool_call',
          'dynamic_tool_call',
        ].includes(i.type)
      )
        result.toolCalls++
      if (invalid.test(i.error?.message ?? i.error)) result.invalidToolCalls++
    }
    if (e.type === 'assistant' || e.type === 'user') {
      for (const block of e.message?.content ?? []) {
        if (block.type === 'tool_use') {
          result.toolCalls++
          if (block.name === 'AskUserQuestion') {
            result.asked = true
            pending.add(block.id)
          }
        }
        if (block.type === 'tool_result') pending.delete(block.tool_use_id)
        if (block.is_error && invalid.test(JSON.stringify(block.content))) result.invalidToolCalls++
        if (block.type === 'text' && e.type === 'assistant') result.final = block.text
      }
    }
    if (e.type === 'control_request' && e.request?.subtype === 'can_use_tool') {
      result.asked = true
      pending.add(e.request_id)
    }
    if (e.type === 'control_response') pending.delete(e.response?.request_id)
    if (e.type === 'turn.failed' || e.type === 'error' || e.is_error) result.failed = true
    if (e.type === 'turn.completed' || e.type === 'result') {
      complete = true
      result.asked ||= Boolean(e.permission_denials?.length)
      if (typeof e.result === 'string') result.final = e.result
      const u = e.usage
      if (u) {
        result.cacheRead = u.cached_input_tokens ?? u.cache_read_input_tokens ?? null
        result.input = u.input_tokens == null ? null : u.input_tokens - (u.cached_input_tokens ?? 0)
        result.output = u.output_tokens ?? null
      }
    }
  }
  result.pending = pending.size > 0
  result.failed ||= !complete && !result.pending
  return { result, session }
}

export function normalizeAnswer(raw) {
  let text = raw.trim()
  const outside = text.endsWith('.')
  if (outside) text = text.slice(0, -1).trimEnd()
  if (text.length >= 2 && ['"', "'", '`'].includes(text[0]) && text.at(-1) === text[0]) {
    text = text.slice(1, -1).trim()
  }
  return !outside && text.endsWith('.') ? text.slice(0, -1).trimEnd() : text
}
