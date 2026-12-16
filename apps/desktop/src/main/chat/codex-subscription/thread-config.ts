import type { CodexAppServerClient } from './client'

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
