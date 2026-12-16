import { describe, expect, it } from 'vitest'
import type { AcpPermissionOption, AcpPermissionRequest } from '../../src/main/chat/acp/protocol'
import {
  createAntigravityImagePermissionPolicy,
  createAntigravitySearchPermissionPolicy,
  decideAntigravityPermission,
} from '../../src/main/chat/antigravity-subscription/permissions'

const ALL_OPTIONS: AcpPermissionOption[] = [
  { optionId: 'allow_always', name: 'Allow Always', kind: 'allow_always' },
  { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
  { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
]

function request(meta: AcpPermissionRequest['toolCall']['_meta'], options = ALL_OPTIONS): AcpPermissionRequest {
  return { sessionId: 's', toolCall: { toolCallId: 't', title: 'x', _meta: meta }, options }
}

describe('Antigravity permission policy', () => {
  it('allows Maestrly host MCP tools once, never always', () => {
    expect(decideAntigravityPermission(request({ mcp: { server: 'maestrly', tool: 'read_file' } }))).toEqual({
      outcome: { outcome: 'selected', optionId: 'allow' },
    })
  })

  it('rejects native Antigravity tools and other MCP servers', () => {
    expect(decideAntigravityPermission(request(undefined))).toEqual({
      outcome: { outcome: 'selected', optionId: 'deny' },
    })
    expect(decideAntigravityPermission(request({ mcp: { server: 'other', tool: 'x' } }))).toEqual({
      outcome: { outcome: 'selected', optionId: 'deny' },
    })
  })

  it('checks the active grant for eager, lazy, title-only and metadata calls', () => {
    const enabled = (name: string) => name === 'read'
    for (const name of ['read', 'write']) {
      for (const toolCall of [
        { name: `default_api:mcp_maestrly_${name}` },
        { title: `Run mcp_maestrly_${name}?` },
        { name: 'call_mcp_tool', rawInput: JSON.stringify({ ServerName: 'maestrly', ToolName: name }) },
        { _meta: { mcp: { server: 'maestrly', tool: name } } },
      ]) {
        expect(decideAntigravityPermission({ toolCall, options: ALL_OPTIONS }, enabled)).toEqual({
          outcome: { outcome: 'selected', optionId: name === 'read' ? 'allow' : 'deny' },
        })
      }
    }
    expect(decideAntigravityPermission(request({ mcp: { server: 'maestrly' } }), enabled)).toEqual({
      outcome: { outcome: 'selected', optionId: 'deny' },
    })
  })

  it('falls back to reject_always, then cancels', () => {
    const rejectAlways: AcpPermissionOption[] = [{ optionId: 'never', name: 'Never', kind: 'reject_always' }]
    expect(decideAntigravityPermission(request(undefined, rejectAlways))).toEqual({
      outcome: { outcome: 'selected', optionId: 'never' },
    })
    expect(decideAntigravityPermission(request(undefined, []))).toEqual({ outcome: { outcome: 'cancelled' } })
  })

  it('cancels a Maestrly tool offered only as allow_always', () => {
    const options: AcpPermissionOption[] = [
      { optionId: 'allow_always', name: 'Allow Always', kind: 'allow_always' },
      { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
    ]
    expect(decideAntigravityPermission(request({ mcp: { server: 'maestrly' } }, options))).toEqual({
      outcome: { outcome: 'cancelled' },
    })
  })

  it('treats malformed requests as rejected', () => {
    expect(decideAntigravityPermission(null)).toEqual({ outcome: { outcome: 'cancelled' } })
  })

  it('allows CLI 1.5 mcp_maestrly_* tool calls identified by name or title without _meta.mcp', () => {
    expect(
      decideAntigravityPermission({
        sessionId: 's',
        toolCall: { toolCallId: 't', name: 'mcp_maestrly_read', title: 'Read file', kind: 'other' },
        options: ALL_OPTIONS,
      })
    ).toEqual({ outcome: { outcome: 'selected', optionId: 'allow' } })
    expect(
      decideAntigravityPermission({
        sessionId: 's',
        toolCall: { toolCallId: 't', title: 'Run mcp_maestrly_edit?', kind: 'other' },
        options: ALL_OPTIONS,
      })
    ).toEqual({ outcome: { outcome: 'selected', optionId: 'allow' } })
    expect(
      decideAntigravityPermission({
        sessionId: 's',
        toolCall: { toolCallId: 't', name: 'mcp_other_read', title: 'Run mcp_other_read?', kind: 'other' },
        options: ALL_OPTIONS,
      })
    ).toEqual({ outcome: { outcome: 'selected', optionId: 'deny' } })
  })

  it('allows default_api-prefixed mcp_maestrly_* tool calls and rejects native tools spoofing the title', () => {
    expect(
      decideAntigravityPermission({
        sessionId: 's',
        toolCall: {
          toolCallId: 't',
          name: 'default_api:mcp_maestrly_bash',
          title: 'Run default_api:mcp_maestrly_bash',
          kind: 'other',
        },
        options: ALL_OPTIONS,
      })
    ).toEqual({ outcome: { outcome: 'selected', optionId: 'allow' } })
    expect(
      decideAntigravityPermission({
        sessionId: 's',
        toolCall: { toolCallId: 't', title: 'Run default_api:mcp_maestrly_edit?', kind: 'other' },
        options: ALL_OPTIONS,
      })
    ).toEqual({ outcome: { outcome: 'selected', optionId: 'allow' } })
    expect(
      decideAntigravityPermission({
        sessionId: 's',
        toolCall: { toolCallId: 't', name: 'run_command', title: 'Run mcp_maestrly_bash', kind: 'execute' },
        options: ALL_OPTIONS,
      })
    ).toEqual({ outcome: { outcome: 'selected', optionId: 'deny' } })
    expect(
      decideAntigravityPermission({
        sessionId: 's',
        toolCall: {
          toolCallId: 't',
          name: 'mcp_maestrly_bash',
          title: 'Run mcp_maestrly_bash',
          _meta: { mcp: { server: 'other', tool: 'bash' } },
        },
        options: ALL_OPTIONS,
      })
    ).toEqual({ outcome: { outcome: 'selected', optionId: 'deny' } })
  })

  it('allows lazy call_mcp_tool only when it targets the maestrly server', () => {
    expect(
      decideAntigravityPermission({
        sessionId: 's',
        toolCall: {
          toolCallId: 't',
          name: 'call_mcp_tool',
          title: 'MCP Tool bash',
          kind: 'execute',
          rawInput: { ServerName: 'maestrly', ToolName: 'bash', Arguments: { command: 'ls' } },
        },
        options: ALL_OPTIONS,
      })
    ).toEqual({ outcome: { outcome: 'selected', optionId: 'allow' } })
    expect(
      decideAntigravityPermission({
        sessionId: 's',
        toolCall: {
          toolCallId: 't',
          name: 'default_api:call_mcp_tool',
          title: 'MCP Tool bash',
          kind: 'execute',
          rawInput: JSON.stringify({ ServerName: 'maestrly', ToolName: 'bash', Arguments: {} }),
        },
        options: ALL_OPTIONS,
      })
    ).toEqual({ outcome: { outcome: 'selected', optionId: 'allow' } })
    expect(
      decideAntigravityPermission({
        sessionId: 's',
        toolCall: {
          toolCallId: 't',
          name: 'call_mcp_tool',
          title: 'MCP Tool bash',
          args: { ServerName: 'maestrly', ToolName: 'bash', Arguments: {} },
        },
        options: ALL_OPTIONS,
      })
    ).toEqual({ outcome: { outcome: 'selected', optionId: 'allow' } })
    expect(
      decideAntigravityPermission({
        sessionId: 's',
        toolCall: {
          toolCallId: 't',
          name: 'call_mcp_tool',
          title: 'Run mcp_maestrly_bash',
          rawInput: { ServerName: 'other', ToolName: 'bash', Arguments: {} },
        },
        options: ALL_OPTIONS,
      })
    ).toEqual({ outcome: { outcome: 'selected', optionId: 'deny' } })
    expect(
      decideAntigravityPermission({
        sessionId: 's',
        toolCall: {
          toolCallId: 't',
          name: 'call_mcp_tool',
          title: 'MCP Tool bash',
          rawInput: { ServerName: 'other', serverName: 'maestrly', ToolName: 'bash' },
        },
        options: ALL_OPTIONS,
      })
    ).toEqual({ outcome: { outcome: 'selected', optionId: 'deny' } })
    expect(
      decideAntigravityPermission({
        sessionId: 's',
        toolCall: { toolCallId: 't', name: 'call_mcp_tool', title: 'MCP Tool bash' },
        options: ALL_OPTIONS,
      })
    ).toEqual({ outcome: { outcome: 'selected', optionId: 'deny' } })
  })
})

describe('Antigravity image session permission policy', () => {
  const imageCall = (title = 'Run generate_image?', meta?: AcpPermissionRequest['toolCall']['_meta']) => ({
    sessionId: 's',
    toolCall: { toolCallId: 't', title, kind: 'other', _meta: meta },
    options: ALL_OPTIONS,
  })

  it('allows the first generate_image call once, never always', () => {
    const decide = createAntigravityImagePermissionPolicy()
    expect(decide(imageCall())).toEqual({ outcome: { outcome: 'selected', optionId: 'allow' } })
    expect(decide(imageCall())).toEqual({ outcome: { outcome: 'selected', optionId: 'deny' } })
  })

  it('allows default_api:generate_image and rejects other named tools mentioning generate_image', () => {
    const decide = createAntigravityImagePermissionPolicy()
    expect(
      decide({
        sessionId: 's',
        toolCall: { toolCallId: 't', name: 'run_command', title: 'Run generate_image', kind: 'execute' },
        options: ALL_OPTIONS,
      })
    ).toEqual({ outcome: { outcome: 'selected', optionId: 'deny' } })
    expect(
      decide({
        sessionId: 's',
        toolCall: {
          toolCallId: 't',
          name: 'default_api:generate_image',
          title: 'Run default_api:generate_image',
          kind: 'other',
        },
        options: ALL_OPTIONS,
      })
    ).toEqual({ outcome: { outcome: 'selected', optionId: 'allow' } })
  })

  it('keeps rejecting other built-in tools', () => {
    const decide = createAntigravityImagePermissionPolicy()
    expect(decide(imageCall('Run run_command?'))).toEqual({ outcome: { outcome: 'selected', optionId: 'deny' } })
    // An MCP call named like the tool is not the built-in.
    expect(decide(imageCall('maestrly_generate_image', { mcp: { server: 'other', tool: 'generate_image' } }))).toEqual({
      outcome: { outcome: 'selected', optionId: 'deny' },
    })
    expect(decide(imageCall())).toEqual({ outcome: { outcome: 'selected', optionId: 'allow' } })
  })
})

describe('Antigravity web search session permission policy', () => {
  const searchCall = (title = 'Run search_web?', meta?: AcpPermissionRequest['toolCall']['_meta']) => ({
    sessionId: 's',
    toolCall: { toolCallId: 't', title, kind: 'search', _meta: meta },
    options: ALL_OPTIONS,
  })

  it('allows the first search_web call once, never always', () => {
    const decide = createAntigravitySearchPermissionPolicy()
    expect(decide(searchCall())).toEqual({ outcome: { outcome: 'selected', optionId: 'allow' } })
    expect(decide(searchCall())).toEqual({ outcome: { outcome: 'selected', optionId: 'deny' } })
  })

  it('keeps rejecting other built-in tools, the image tool included', () => {
    const decide = createAntigravitySearchPermissionPolicy()
    expect(decide(searchCall('Run generate_image?'))).toEqual({ outcome: { outcome: 'selected', optionId: 'deny' } })
    expect(decide(searchCall('Run read_url_content?'))).toEqual({ outcome: { outcome: 'selected', optionId: 'deny' } })
    expect(decide(searchCall('maestrly_search_web', { mcp: { server: 'other', tool: 'search_web' } }))).toEqual({
      outcome: { outcome: 'selected', optionId: 'deny' },
    })
    expect(decide(searchCall())).toEqual({ outcome: { outcome: 'selected', optionId: 'allow' } })
  })
})
