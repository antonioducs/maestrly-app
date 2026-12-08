import { tool } from 'ai'
import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import {
  ANTIGRAVITY_CALL_TOOL,
  ANTIGRAVITY_DECLARED_TOOLS_MAX_BYTES,
  ANTIGRAVITY_TOOL_SCHEMAS_TOOL,
  antigravityDeclaredSchema,
  antigravityToolSchemasText,
  antigravityToolSignature,
  type HostToolSpec,
  hostToolSpecs,
  planAntigravityToolCatalog,
  renderAntigravityToolCatalog,
  resolveAntigravityToolName,
} from '../../src/main/chat/antigravity-subscription/tool-catalog'

const echo = tool({
  description: 'Echo text back.',
  inputSchema: z.object({ text: z.string() }),
  execute: async ({ text }) => text,
})
const add = tool({
  description: 'Add two numbers.',
  inputSchema: z.object({ a: z.number(), b: z.number() }),
  execute: async ({ a, b }) => String(a + b),
})

describe('Antigravity tool catalog', () => {
  it('lists executable tools sorted by name with their JSON schemas', async () => {
    const specs = await hostToolSpecs({ zeta: echo, add, notExecutable: { description: 'x' } as never })
    expect(specs.map((spec) => spec.name)).toEqual(['add', 'zeta'])
    expect(specs[1]).toMatchObject({
      name: 'zeta',
      description: 'Echo text back.',
      inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
    })
  })

  it('changes the signature when a schema changes, not only a name', async () => {
    const base = antigravityToolSignature(await hostToolSpecs({ echo }))
    const same = antigravityToolSignature(await hostToolSpecs({ echo }))
    const widened = antigravityToolSignature(
      await hostToolSpecs({
        echo: tool({
          description: 'Echo text back.',
          inputSchema: z.object({ text: z.string(), loud: z.boolean().optional() }),
          execute: async ({ text }) => text,
        }),
      })
    )
    expect(same).toBe(base)
    expect(widened).not.toBe(base)
  })

  it('names the declared functions and lists no tool while every tool is declared', async () => {
    const catalog = renderAntigravityToolCatalog(await hostToolSpecs({ echo }))
    expect(catalog.startsWith('<maestrly_tools>\n')).toBe(true)
    expect(catalog.endsWith('\n</maestrly_tools>')).toBe(true)
    expect(catalog).toContain('named mcp_maestrly_<tool>')
    expect(catalog).toContain('Built-in Antigravity tools are disabled')
    // Antigravity declares the tool with its description and schema; the catalog does not repeat them.
    expect(catalog).not.toContain('echo')
    expect(catalog).not.toContain('"properties"')
  })
})

describe('Antigravity declared schemas', () => {
  it('drops patterns Go regexp rejects and keeps the portable ones', () => {
    const schema = {
      type: 'object',
      properties: {
        repo: { type: 'string', pattern: '^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\\/(?!\\.\\.?$)[A-Za-z0-9._-]{1,100}$' },
        id: { type: 'string', pattern: '^[A-Za-z0-9_-]{1,64}$' },
        time: { type: 'string', pattern: '^(?:[01]\\d|2[0-3]):[0-5]\\d$' },
        behind: { type: 'string', pattern: '(?<!x)y' },
        twice: { type: 'string', pattern: '(a)\\1' },
        named: { type: 'string', pattern: '(?<word>\\w+)' },
        code: { type: 'string', pattern: '^\\u00e9$' },
        nested: {
          type: 'array',
          items: { anyOf: [{ type: 'string', pattern: '^(?=a)' }, { type: 'number' }] },
        },
        map: {
          type: 'object',
          patternProperties: { '^x-': { type: 'string', pattern: '(?!a)' }, '^(?!y)': { type: 'string' } },
        },
        // A property named "pattern" is a schema, not a regex.
        pattern: { type: 'string', description: 'Glob to match.' },
      },
    }
    expect(antigravityDeclaredSchema(schema)).toEqual({
      type: 'object',
      properties: {
        repo: { type: 'string' },
        id: { type: 'string', pattern: '^[A-Za-z0-9_-]{1,64}$' },
        time: { type: 'string', pattern: '^(?:[01]\\d|2[0-3]):[0-5]\\d$' },
        behind: { type: 'string' },
        twice: { type: 'string' },
        named: { type: 'string' },
        code: { type: 'string' },
        nested: { type: 'array', items: { anyOf: [{ type: 'string' }, { type: 'number' }] } },
        map: { type: 'object', patternProperties: { '^x-': { type: 'string' } } },
        pattern: { type: 'string', description: 'Glob to match.' },
      },
    })
  })
})

/** A synthetic tool whose description and schema take roughly `bytes`. */
function bulky(name: string, bytes = 2_000): HostToolSpec {
  return {
    name,
    description: `Runs ${name} on the synthetic server. ${'More detail about it. '.repeat(Math.ceil(bytes / 44))}`,
    inputSchema: {
      type: 'object',
      properties: { input: { type: 'string', description: 'x'.repeat(Math.ceil(bytes / 2)) } },
    },
  }
}

const core = [bulky('read', 500), bulky('write', 500)]
const app = Array.from({ length: 10 }, (_, index) => bulky(`app_${index}`))
const mcp = Array.from({ length: 30 }, (_, index) => bulky(`mcp_${index}`))
const tiers = [mcp.map((spec) => spec.name), app.map((spec) => spec.name)]
const declaredBytes = (declared: readonly HostToolSpec[]) => Buffer.byteLength(JSON.stringify(declared), 'utf8')
const names = (specs: readonly HostToolSpec[]) => specs.map((spec) => spec.name)

describe('Antigravity tool declarations budget', () => {
  it('declares every tool and adds no host tool while they fit', () => {
    const plan = planAntigravityToolCatalog([...core, ...app], tiers, 100_000)
    expect(plan.summarized.size).toBe(0)
    expect(names(plan.specs)).toEqual(names(plan.declared))
    expect(names(plan.declared)).not.toContain(ANTIGRAVITY_TOOL_SCHEMAS_TOOL)
    expect(names(plan.declared)).not.toContain(ANTIGRAVITY_CALL_TOOL)
    expect(plan.catalog).toBe(renderAntigravityToolCatalog([...core, ...app]))
  })

  it('stops declaring the first tier and serves it through get_tool_schemas and call_tool', () => {
    const plan = planAntigravityToolCatalog([...core, ...app, ...mcp], tiers, 40_000)
    expect([...plan.summarized].sort()).toEqual(tiers[0].slice().sort())
    expect(declaredBytes(plan.declared)).toBeLessThanOrEqual(40_000)
    expect(names(plan.declared)).toEqual(
      [...names(core), ...names(app), ANTIGRAVITY_CALL_TOOL, ANTIGRAVITY_TOOL_SCHEMAS_TOOL].sort()
    )
    // The host still runs every tool.
    expect(names(plan.specs)).toEqual(expect.arrayContaining([...names(mcp), ANTIGRAVITY_CALL_TOOL]))
    expect(plan.catalog).toContain('- mcp_0: Runs mcp_0 on the synthetic server.\n')
    expect(plan.catalog).not.toContain('More detail')
    expect(plan.catalog).not.toContain('- app_0:')
    expect(plan.catalog).toContain('call mcp_maestrly_get_tool_schemas with its name')
    expect(plan.catalog).toContain('run it with mcp_maestrly_call_tool')
  })

  it('moves to the next tier only when the first is not enough', () => {
    const plan = planAntigravityToolCatalog([...core, ...app, ...mcp], tiers, 8_000)
    expect(plan.summarized.size).toBe(mcp.length + app.length)
    expect(names(plan.declared)).toEqual(['call_tool', 'get_tool_schemas', 'read', 'write'])
  })

  it('stops declaring the largest remaining tools once the tiers are not enough, so nothing exceeds the budget', () => {
    const big = bulky('big_core', 6_000)
    const plan = planAntigravityToolCatalog([...core, big, ...app], [names(app)], 5_000)
    expect(plan.summarized).toEqual(new Set([...names(app), 'big_core']))
    expect(names(plan.declared)).toEqual(['call_tool', 'get_tool_schemas', 'read', 'write'])
    expect(declaredBytes(plan.declared)).toBeLessThanOrEqual(5_000)
  })

  it('never declares the deferred tools, even when every tool would fit', () => {
    const deferredNames = names(app)
    const plan = planAntigravityToolCatalog([...core, ...app], tiers, 100_000, deferredNames)
    expect([...plan.summarized].sort()).toEqual(deferredNames.slice().sort())
    expect(names(plan.declared)).toEqual(['call_tool', 'get_tool_schemas', 'read', 'write'])
    for (const name of deferredNames) expect(plan.catalog).toContain(`- ${name}: `)
  })

  it('still gives up the tiers once the deferred tools are not enough', () => {
    const plan = planAntigravityToolCatalog([...core, ...app, ...mcp], tiers, 40_000, names(app))
    expect(plan.summarized.size).toBe(mcp.length + app.length)
    expect(declaredBytes(plan.declared)).toBeLessThanOrEqual(40_000)
  })

  it('ignores deferred names it does not serve', () => {
    const plan = planAntigravityToolCatalog(core, [], 100_000, ['gone'])
    expect(plan.summarized.size).toBe(0)
    expect(plan.catalog).toBe(renderAntigravityToolCatalog(core))
  })

  it('declares everything when a tool already owns a host tool name', () => {
    const owned = { ...bulky(ANTIGRAVITY_CALL_TOOL, 100) }
    const plan = planAntigravityToolCatalog([...core, owned, ...app], tiers, 1_000, names(app))
    expect(plan.summarized.size).toBe(0)
    expect(names(plan.declared)).toEqual(names(plan.specs))
  })

  it('declares portable schemas and keeps the full ones for lookups', () => {
    const repo: HostToolSpec = {
      name: 'clone',
      description: 'Clone a repository.',
      inputSchema: { type: 'object', properties: { repo: { type: 'string', pattern: '^(?!\\.)\\w+$' } } },
    }
    const declared = planAntigravityToolCatalog([...core, repo]).declared.find((spec) => spec.name === 'clone')
    expect(declared?.inputSchema).toEqual({ type: 'object', properties: { repo: { type: 'string' } } })
    const deferred = planAntigravityToolCatalog([...core, repo], [], undefined, ['clone'])
    expect(antigravityToolSchemasText(deferred.specs, { names: ['clone'] })).toContain('"pattern":"^(?!\\\\.)\\\\w+$"')
  })

  it('fits the declarations to the default budget', () => {
    const many = Array.from({ length: 60 }, (_, index) => bulky(`tool_${index}`, 3_000))
    const plan = planAntigravityToolCatalog(many)
    expect(declaredBytes(plan.declared)).toBeLessThanOrEqual(ANTIGRAVITY_DECLARED_TOOLS_MAX_BYTES)
    expect(plan.summarized.size).toBeGreaterThan(0)
  })

  it('shortens long single-sentence descriptions in the summary', () => {
    const long: HostToolSpec = { name: 'mcp_long', description: 'word '.repeat(200), inputSchema: { type: 'object' } }
    const plan = planAntigravityToolCatalog([...core, long, ...mcp], [['mcp_long', ...tiers[0]]], 1_000)
    const line = plan.catalog.split('\n').find((entry) => entry.startsWith('- mcp_long: '))
    expect(line?.endsWith('…')).toBe(true)
    expect(line!.length).toBeLessThan(200)
  })

  it('changes the signature when the summarized tools change', () => {
    const specs = [...core, ...mcp]
    expect(antigravityToolSignature(specs)).not.toBe(antigravityToolSignature(specs, ['mcp_0']))
    expect(antigravityToolSignature(specs, ['mcp_1', 'mcp_0'])).toBe(
      antigravityToolSignature(specs, ['mcp_0', 'mcp_1'])
    )
  })

  it('resolves names as listed or with the function or legacy prefix', () => {
    const specs = [...core, ...mcp]
    expect(resolveAntigravityToolName(specs, 'mcp_3')?.name).toBe('mcp_3')
    expect(resolveAntigravityToolName(specs, ' mcp_maestrly_mcp_3 ')?.name).toBe('mcp_3')
    expect(resolveAntigravityToolName(specs, 'default_api:mcp_maestrly_mcp_3')?.name).toBe('mcp_3')
    expect(resolveAntigravityToolName(specs, 'default_api:read')?.name).toBe('read')
    expect(resolveAntigravityToolName(specs, 'maestrly_read')?.name).toBe('read')
    expect(resolveAntigravityToolName(specs, 'nope')).toBeUndefined()
  })

  it('returns full entries for known tools and names unknown ones', () => {
    const text = antigravityToolSchemasText([...core, ...mcp], { names: ['mcp_maestrly_mcp_3', 'read', 'nope'] })
    expect(text).toContain('- mcp_3: Runs mcp_3 on the synthetic server. More detail')
    expect(text).toMatch(/- read: .+\n {2}arguments: \{"type":"object",/)
    expect(text).toContain('Unknown tools: nope.')
    expect(antigravityToolSchemasText(core, {})).toMatch(/Pass the tool names/)
  })
})
