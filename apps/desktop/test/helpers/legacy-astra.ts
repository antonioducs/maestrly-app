import { harnessCatalogSources } from '../../src/main/chat/harness/catalog'
import { createHarnessRegistry } from '../../src/main/chat/harness/registry'
import type { HarnessDefinition } from '../../src/main/chat/harness/types'

/** Reconstruct the previous policy for snapshot migration and legacy runner coverage only. */
export function legacyAstraRegistry() {
  const sources = harnessCatalogSources()
  const path = 'profiles/gpt-6-astra/config.json'
  const config: HarnessDefinition = JSON.parse(sources[path]!)
  for (const { providerKind, overrides } of config.bindings) {
    if (providerKind !== 'codex-subscription' && providerKind !== 'openai-responses') continue
    overrides.capabilities = { ...overrides.capabilities, compaction: true, experimentalContext: true }
    if (providerKind === 'codex-subscription') {
      overrides.runtime = { ...overrides.runtime, nativeCompactionFirst: true, experimentalContext: true }
    }
  }
  return createHarnessRegistry({ ...sources, [path]: JSON.stringify(config) })
}
