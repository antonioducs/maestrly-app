import { codexApplicationContext } from '../../src/main/chat/codex-subscription/protocol'
import { dynamicToolRegistrations } from '../../src/main/chat/codex-subscription/dynamic-tools'
import { describe, expect, it } from 'vitest'
import { dynamicToolSignature, type DynamicToolSpec } from '../../src/main/chat/codex-subscription/runner'

function spec(name: string, description = 'desc', inputSchema: unknown = { type: 'object' }): DynamicToolSpec {
  return { type: 'function', name, description, inputSchema }
}

/**
 * The signature determines server-side Codex thread reuse (bindingCanResume). Only the tool list
 * should affect it: description/inputSchema metadata changes on MCP reconnection, and unnecessary
 * retirement forces an expensive full transcript reseed (Atlassian MCP incident, July 2026).
 */
describe('dynamicToolSignature (Codex binding stability)', () => {
  it('is stable when tools are reordered', () => {
    const a = dynamicToolSignature([spec('bash'), spec('read'), spec('atlassian_search')])
    const b = dynamicToolSignature([spec('atlassian_search'), spec('bash'), spec('read')])
    expect(a).toBe(b)
  })

  it('ignores cosmetic description/inputSchema changes so MCP reconnection does not invalidate the thread', () => {
    const before = dynamicToolSignature([spec('atlassian_search', 'Search Confluence', { type: 'object' })])
    const after = dynamicToolSignature([
      spec('atlassian_search', 'Search Confluence v2 (new wording)', {
        type: 'object',
        properties: { query: { type: 'string' } },
      }),
    ])
    expect(before).toBe(after)
  })

  it('changes when the tool list changes because thread/resume does not re-register dynamicTools', () => {
    const base = dynamicToolSignature([spec('bash'), spec('read')])
    expect(dynamicToolSignature([spec('bash')])).not.toBe(base)
    expect(dynamicToolSignature([spec('bash'), spec('read'), spec('write')])).not.toBe(base)
    expect(dynamicToolSignature([spec('bash'), spec('grep')])).not.toBe(base)
  })
})

describe('Codex root declarations', () => {
  it('keeps host tools out of the native alphabetical list while preserving loaded schemas', () => {
    const loaded = [
      'history_read',
      'history_search',
      'plan_read',
      'preview_interface',
      'memory_read',
      'memory_search',
      'memory_upsert',
    ]
    const deferred = ['browser_click', 'create_workspace', 'start_conversations']
    const registrations = dynamicToolRegistrations(
      [...loaded.map((name) => spec(name)), ...deferred.map((name) => ({ ...spec(name), deferLoading: true }))],
      true
    )
    expect(registrations).toEqual([
      expect.objectContaining({ type: 'namespace', name: 'maestrly_host', tools: loaded.map((name) => spec(name)) }),
      expect.objectContaining({
        type: 'namespace',
        name: 'maestrly_deferred',
        tools: deferred.map((name) => ({ ...spec(name), deferLoading: true })),
      }),
    ])
    expect(dynamicToolRegistrations([spec('maestrly_host'), spec('maestrly_host_2')], true)[0].name).toBe(
      'maestrly_host_3'
    )
  })

  it('splits long catalogs at UTF-8 boundaries without changing unrelated keys', () => {
    const skills = 'a'.repeat(3998) + '🚀'.repeat(1020) + '\nlast skill'
    const sections = codexApplicationContext({ maestrly_mode: 'Ask', maestrly_skills: skills })
    expect(
      Object.values(sections)
        .map((entry) => entry.value)
        .join('')
    ).toBe('Ask' + skills)
    for (const entry of Object.values(sections)) expect(Buffer.byteLength(entry.value)).toBeLessThanOrEqual(4000)
    expect({ ...sections, maestrly_mode: { kind: 'application', value: 'Agent' } }).toEqual(
      codexApplicationContext({ maestrly_mode: 'Agent', maestrly_skills: skills })
    )
  })
})
