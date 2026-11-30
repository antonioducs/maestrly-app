import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  AntigravitySubscriptionManager,
  type AntigravityManagerOptions,
} from '../../src/main/chat/antigravity-subscription/manager'
import { buildAntigravityProcessEnv } from '../../src/main/chat/antigravity-subscription/paths'

export const FAKE_ACP_AGENT = fileURLToPath(new URL('../fixtures/fake-acp-agent.mjs', import.meta.url))

export interface FakeAntigravity {
  readonly userData: string
  readonly logFile: string
  /** Mutable per-test agent environment (`FAKE_ACP_SCENARIO`, `FAKE_ACP_PROJECT`, ...). */
  readonly env: Record<string, string>
  runtimeStarts: number
  manager(options?: Partial<AntigravityManagerOptions>): AntigravitySubscriptionManager
  log(): Array<Record<string, unknown>>
  requests(method: string): Array<Record<string, unknown>>
  /** The tools the last listing session declared through `tools/list` (the fake lists them on its first prompt). */
  declaredTools(): Array<{ name: string; description?: string; inputSchema?: Record<string, unknown> }>
  cleanup(): Promise<void>
}

/** Names `<maestrly_tools>` lists for `call_tool`: the tools a session does not declare. */
export function listedToolNames(systemPrompt: string): string[] {
  const block = /<maestrly_tools>\n([\s\S]*?)\n<\/maestrly_tools>/.exec(systemPrompt)?.[1] ?? ''
  return [...block.matchAll(/^- ([^:\s]+): /gm)].map((match) => match[1])
}

/** Managers backed by `test/fixtures/fake-acp-agent.mjs`, isolated in a temporary userData directory. */
export function createFakeAntigravity(): FakeAntigravity {
  const userData = mkdtempSync(path.join(tmpdir(), 'agy-fake-'))
  const logFile = path.join(userData, 'agent.log')
  const managers: AntigravitySubscriptionManager[] = []
  const fake: FakeAntigravity = {
    userData,
    logFile,
    env: {},
    runtimeStarts: 0,
    manager(options = {}) {
      const manager = new AntigravitySubscriptionManager({
        accountId: null,
        userDataPath: () => userData,
        resolveRuntime: async (resolveOptions) => {
          fake.runtimeStarts++
          const args = resolveOptions?.agent
            ? [FAKE_ACP_AGENT, 'acp', '--agent', resolveOptions.agent]
            : [FAKE_ACP_AGENT, 'acp']
          return { command: process.execPath, args, release() {} }
        },
        processEnv: (root) => ({ ...buildAntigravityProcessEnv(root), FAKE_ACP_LOG: logFile, ...fake.env }),
        ...options,
      })
      managers.push(manager)
      return manager
    },
    log() {
      if (!existsSync(logFile)) return []
      return readFileSync(logFile, 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as Record<string, unknown>)
    },
    requests(method) {
      return fake.log().filter((entry) => entry.method === method)
    },
    declaredTools() {
      const params = fake.requests('mcp/tools/list').at(-1)?.params as
        | { tools?: ReturnType<FakeAntigravity['declaredTools']> }
        | undefined
      return params?.tools ?? []
    },
    async cleanup() {
      await Promise.all(managers.map((manager) => manager.dispose()))
      rmSync(userData, { recursive: true, force: true })
    },
  }
  return fake
}
