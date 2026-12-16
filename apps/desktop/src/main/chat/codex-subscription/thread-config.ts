import type { ChatPermMode } from '../../../shared/chat'
import type { CodexAppServerClient } from './client'

// Code Mode embeds shell and web schemas in functions.exec. Keep the declaration independent
// of behavior mode. Ask and Plan lose the execution environment at turn/start instead.
export function nativeToolConfig(permission: ChatPermMode, blockNativeTools: boolean, webEnabled: boolean) {
  return {
    // UnlessTrusted safelists some commands. Only Full may use the native shell.
    ...(blockNativeTools || permission !== 'full' ? { 'features.shell_tool': false } : {}),
    // Native search never prompts. The host broker approves search automatically for Auto/Full.
    ...(blockNativeTools || !webEnabled || permission === 'ask' ? { web_search: 'disabled' } : {}),
  }
}

// On Responses Lite, this lets the runtime publish just the changed exec entries on permission
// switches. Probe once per app-server, including failover targets. Older servers lack this feature.
const incrementalExec = new WeakMap<CodexAppServerClient, Promise<boolean>>()

export function supportsIncrementalExecTools(client: CodexAppServerClient): Promise<boolean> {
  const previous = incrementalExec.get(client)
  if (previous) return previous
  const probe = probeIncrementalExecTools(client).catch(() => false)
  incrementalExec.set(client, probe)
  return probe
}

async function probeIncrementalExecTools(client: CodexAppServerClient): Promise<boolean> {
  const signal = AbortSignal.timeout(2000)
  let cursor: string | null = null
  do {
    const page: { data: { name: string; stage: string }[]; nextCursor: string | null } = await client.request(
      'experimentalFeature/list',
      { limit: 500, cursor },
      { signal }
    )
    const feature = page.data.find((entry) => entry.name === 'incremental_exec_tools')
    if (feature) return ['underDevelopment', 'beta', 'stable'].includes(feature.stage)
    cursor = page.nextCursor
  } while (cursor && !signal.aborted)
  return false
}

// A warm thread/resume ignores shell_tool and web_search overrides on both 0.155.1 and
// 0.178.0. Drop just the in-memory instance when either changes, then resume the same
// rollout. A new client owns a fresh process, so no persisted flag is needed.
function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object'
}

const loaded = new WeakMap<CodexAppServerClient, Map<string, string>>()

export function rememberNativeTools(client: CodexAppServerClient, threadId: string, settings: string): void {
  let threads = loaded.get(client)
  if (!threads) {
    threads = new Map()
    loaded.set(client, threads)
    client.onNotification(({ method, params }) => {
      if (method === 'thread/deleted' && record(params) && typeof params.threadId === 'string')
        threads?.delete(params.threadId)
    })
  }
  threads.set(threadId, settings)
}

export async function unsubscribeIfNativeToolsChanged(
  client: CodexAppServerClient,
  threadId: string,
  settings: string,
  signal: AbortSignal
): Promise<void> {
  const previous = loaded.get(client)?.get(threadId)
  if (previous === undefined || previous === settings) return
  // Acknowledgement releases this client's subscription. The server actually unloads
  // during the following resume RPC, so waiting here for notLoaded would deadlock.
  const { status } = await client.request<{ status: string }>(
    'thread/unsubscribe',
    { threadId },
    { signal, timeoutMs: 5000 }
  )
  if (!['notLoaded', 'notSubscribed', 'unsubscribed'].includes(status)) {
    throw new Error('Codex could not release the previous tool configuration')
  }
}
