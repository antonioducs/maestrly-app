import type { AcpContentBlock, AcpPromptResult, AcpPromptUsage } from '../acp/protocol'
import { isAcpMessageChunk } from '../acp/protocol'
import type { IsolatedSummaryResult } from '../portable-summarizer'
import type { NormalizedAiUsage } from '../subagent-runner'
import {
  AntigravityMediaUnsupportedError,
  AntigravityModelUnavailableError,
  antigravityExecutionErrorChunk,
  createAntigravityApiFailureHold,
  isAntigravityHarnessLost,
} from './errors'
import {
  antigravitySessionMeta,
  type AntigravityAccountIdentity,
  type AntigravityConnection,
  type AntigravitySubscriptionManager,
} from './manager'
import {
  antigravitySupportsNativeAudio,
  antigravitySupportsNativeVideo,
  resolveAntigravityModelValue,
} from './models'
import { assertAntigravityPromptFits } from './prompt-limit'
import { antigravityMediaResourceUri } from './session'

export interface AntigravityIsolatedPromptArgs {
  manager: AntigravitySubscriptionManager
  accountIdentity: AntigravityAccountIdentity
  modelId: string
  reasoningEffort?: string
  system: string
  prompt: string
  images?: readonly { data: string; mimeType: string }[]
  audios?: readonly { data: string; mimeType: string; name?: string }[]
  videos?: readonly { data: string; mimeType: string; name?: string }[]
  signal: AbortSignal
}

function abortError(signal: AbortSignal): unknown {
  return signal.reason ?? Object.assign(new Error('The operation was aborted.'), { name: 'AbortError' })
}

function normalizePromptUsage(usage: AcpPromptUsage | undefined): NormalizedAiUsage | undefined {
  if (!usage) return undefined
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0)
  const input = num(usage.inputTokens)
  const output = num(usage.outputTokens)
  const cacheRead = num(usage.cachedReadTokens)
  const cacheCreate = num(usage.cachedWriteTokens)
  if (!input && !output && !cacheRead && !cacheCreate) return undefined
  return { input, output, cacheRead, cacheCreate, totalInput: input + cacheRead + cacheCreate }
}

/**
 * One tool-less prompt in a throwaway ACP session (summaries, one-shot text, image descriptions). No MCP server is
 * attached and every built-in tool stays disabled; the session is closed and deleted afterwards.
 */
export async function runAntigravityIsolatedPrompt(
  args: AntigravityIsolatedPromptArgs
): Promise<{ text: string; usage?: NormalizedAiUsage }> {
  if (args.signal.aborted) throw abortError(args.signal)
  const prompt: AcpContentBlock[] = [
    { type: 'text', text: args.prompt },
    ...(args.images ?? []).map((image) => ({ type: 'image' as const, mimeType: image.mimeType, data: image.data })),
    ...(args.audios ?? []).map((audio) => ({ type: 'audio' as const, mimeType: audio.mimeType, data: audio.data })),
    ...(args.videos ?? []).map((video) => ({
      type: 'resource' as const,
      resource: {
        uri: antigravityMediaResourceUri(video.name, 'video.mp4'),
        mimeType: video.mimeType,
        blob: video.data,
      },
    })),
  ]
  assertAntigravityPromptFits(prompt)
  args.manager.assertAccountIdentity(args.accountIdentity)
  const modelValue = resolveAntigravityModelValue(await args.manager.listModels(), args.modelId, args.reasoningEffort)
  if (!modelValue) throw new AntigravityModelUnavailableError(args.modelId)
  try {
    return await runIsolatedPromptOnce(args, prompt, modelValue)
  } catch (error) {
    // The prompt has no tools, so repeating it in a fresh session has no side effects.
    if (args.signal.aborted || !isAntigravityHarnessLost(error)) throw error
    return runIsolatedPromptOnce(args, prompt, modelValue)
  }
}

async function runIsolatedPromptOnce(
  args: AntigravityIsolatedPromptArgs,
  prompt: AcpContentBlock[],
  modelValue: string
): Promise<{ text: string; usage?: NormalizedAiUsage }> {
  const release = args.manager.retain()
  let connection: AntigravityConnection | undefined
  let sessionId: string | undefined
  let unsubscribe: (() => void) | undefined
  try {
    connection = await args.manager.connection(args.signal)
    if ((args.audios?.length ?? 0) > 0 && !antigravitySupportsNativeAudio(connection.promptCapabilities)) {
      throw new AntigravityMediaUnsupportedError('audio')
    }
    if ((args.videos?.length ?? 0) > 0 && !antigravitySupportsNativeVideo(connection.promptCapabilities)) {
      throw new AntigravityMediaUnsupportedError('video')
    }
    const { client } = connection
    const created = await connection.newSession(
      { cwd: args.manager.workDir, mcpServers: [], _meta: antigravitySessionMeta(args.system) },
      { signal: args.signal }
    )
    if (!created.sessionId) throw new Error('Google Antigravity did not create a session.')
    const id = created.sessionId
    sessionId = id
    await client.request(
      'session/set_config_option',
      { sessionId: id, configId: 'model', value: modelValue },
      { signal: args.signal }
    )
    let text = ''
    let failure = null as Error | null
    const apiFailure = createAntigravityApiFailureHold<string>()
    unsubscribe = connection.subscribe(id, (update) => {
      if (update.sessionUpdate !== 'agent_message_chunk' || !isAcpMessageChunk(update)) return
      const content = update.content as { type?: string; text?: unknown }
      if (content.type !== 'text' || typeof content.text !== 'string') return
      failure ??= antigravityExecutionErrorChunk(content.text)
      if (failure) return
      text += apiFailure.release() ?? ''
      if (!apiFailure.hold(content.text, content.text)) text += content.text
    })
    const cancel = () => client.notify('session/cancel', { sessionId: id })
    args.signal.addEventListener('abort', cancel, { once: true })
    let result: AcpPromptResult
    try {
      result = await client.request<AcpPromptResult>(
        'session/prompt',
        { sessionId: id, prompt },
        { signal: args.signal }
      )
    } finally {
      args.signal.removeEventListener('abort', cancel)
    }
    if (result.stopReason === 'cancelled') throw abortError(args.signal)
    if (result.stopReason === 'refusal') throw new Error('Google declined to answer this request.')
    failure ??= apiFailure.settle()
    if (failure) throw failure
    args.manager.assertAccountIdentity(args.accountIdentity)
    const usage = normalizePromptUsage(result.usage)
    return { text: text.trim(), ...(usage ? { usage } : {}) }
  } catch (error) {
    throw args.manager.translateError(error)
  } finally {
    unsubscribe?.()
    if (sessionId) void args.manager.deleteSession(sessionId)
    connection?.release()
    release()
  }
}

/** Portable summarizer entry point. */
export async function summarizeWithAntigravityRuntime(
  args: AntigravityIsolatedPromptArgs
): Promise<IsolatedSummaryResult> {
  const result = await runAntigravityIsolatedPrompt(args)
  return { text: result.text, ...(result.usage ? { usage: result.usage } : {}) }
}
