/**
 * Lifecycle controller for an Antigravity ACP turn's `session/prompt` RPC chain.
 *
 * Antigravity CLI 1.5.20+ caps inline MCP tool images at 10 KiB (`McpToolConfig.MaxOutputBytes = 10240`) and offloads
 * larger ones to disk paths the model cannot read while native tools are disabled. Larger tool images are therefore
 * delivered via Antigravity's native mid-turn steering: sending a concurrent `session/prompt` with the full-resolution
 * image blocks queues them for the next model invocation without cancelling the active tool call, consumes the
 * previous prompt's accumulated usage (`FinishSteer`), resolves the previous RPC with `end_turn`, and transfers turn
 * ownership to the new RPC.
 */
import type { AcpClient } from '../acp/client'
import type { AcpContentBlock, AcpPromptResult, AcpPromptUsage } from '../acp/protocol'
import { assertAntigravityPromptFits } from './prompt-limit'
import { antigravityMediaResourceUri } from './session'

export interface AntigravitySteerImage {
  data: string
  mimeType: string
  name?: string
}

export interface AntigravitySteerAudio {
  data: string
  mimeType: string
  name?: string
}

export interface AntigravitySteerVideo {
  data: string
  mimeType: string
  name?: string
}

export interface AntigravityToolImagePayload {
  toolCallId: string
  toolName: string
  images: readonly AntigravitySteerImage[]
}

export interface AntigravityToolMediaPayload {
  toolCallId: string
  toolName: string
  images?: readonly AntigravitySteerImage[]
  audios?: readonly AntigravitySteerAudio[]
  videos?: readonly AntigravitySteerVideo[]
}

export type AntigravitySteerFallbackReason = 'aborted' | 'finished' | 'error' | 'timeout'

export interface AntigravityTurnPromptOutcome {
  /** Final prompt result (usage summed across superseded prompts), or null when cancel grace elapsed. */
  result: AcpPromptResult | null
  /** True when a steer timed out before superseding the active prompt, so the session must not be reused. */
  tainted: boolean
}

export interface CreateAntigravityTurnPromptArgs {
  client: Pick<AcpClient, 'request' | 'notify'>
  sessionId: string
  signal: AbortSignal
  /** How long a cancelled turn waits for `session/cancel` acknowledgment; 0 returns immediately on abort. */
  cancelGraceMs?: number
  /** Slow acknowledgment threshold. Allow two more intervals before falling back. */
  steerAckTimeoutMs?: number
  onSteerDelayed?: (elapsedMs: number) => void
  onSteerFallback?: (reason: AntigravitySteerFallbackReason, detail?: string) => void
}

export interface AntigravityTurnPromptController {
  run(initialPrompt: readonly AcpContentBlock[]): Promise<AntigravityTurnPromptOutcome>
  deliverToolImages(payload: AntigravityToolImagePayload): Promise<boolean>
  deliverToolMedia(payload: AntigravityToolMediaPayload): Promise<boolean>
}

interface PromptAttempt {
  readonly id: number
  readonly done: Promise<void>
  outcome?: { ok: true; result: AcpPromptResult } | { ok: false; error: unknown }
}

const DEFAULT_CANCEL_GRACE_MS = 5_000
export const DEFAULT_ANTIGRAVITY_STEER_ACK_TIMEOUT_MS = 10_000

function nonNegativeInt(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0
}

export function mergeAcpPromptUsage(
  a: AcpPromptUsage | undefined,
  b: AcpPromptUsage | undefined
): AcpPromptUsage | undefined {
  if (!a) return b
  if (!b) return a
  const sum = (x: number | undefined, y: number | undefined): number | undefined => {
    const total = nonNegativeInt(x) + nonNegativeInt(y)
    return total > 0 ? total : undefined
  }
  const inputTokens = sum(a.inputTokens, b.inputTokens)
  const outputTokens = sum(a.outputTokens, b.outputTokens)
  const cachedReadTokens = sum(a.cachedReadTokens, b.cachedReadTokens)
  const cachedWriteTokens = sum(a.cachedWriteTokens, b.cachedWriteTokens)
  const thoughtTokens = sum(a.thoughtTokens, b.thoughtTokens)
  const totalTokens = sum(a.totalTokens, b.totalTokens)
  if (
    inputTokens === undefined &&
    outputTokens === undefined &&
    cachedReadTokens === undefined &&
    cachedWriteTokens === undefined &&
    thoughtTokens === undefined &&
    totalTokens === undefined
  ) {
    return undefined
  }
  return {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(cachedReadTokens !== undefined ? { cachedReadTokens } : {}),
    ...(cachedWriteTokens !== undefined ? { cachedWriteTokens } : {}),
    ...(thoughtTokens !== undefined ? { thoughtTokens } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
  }
}

function escapeXmlAttr(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
}

export function buildAntigravityToolMediaSteerPrompt(payload: AntigravityToolMediaPayload): AcpContentBlock[] {
  const images = payload.images ?? []
  const audios = payload.audios ?? []
  const videos = payload.videos ?? []
  if (audios.length === 0 && videos.length === 0) {
    return buildAntigravityToolImageSteerPrompt({
      toolCallId: payload.toolCallId,
      toolName: payload.toolName,
      images,
    })
  }
  const items: Array<{ label: string; name?: string }> = [
    ...images.map((image) => ({ label: 'image', name: image.name })),
    ...audios.map((audio) => ({ label: 'audio', name: audio.name })),
    ...videos.map((video) => ({ label: 'video', name: video.name })),
  ]
  const names = items
    .map((item, index) => (item.name?.trim() ? `${index + 1}. [${item.label}] ${item.name.trim()}` : null))
    .filter((entry): entry is string => entry !== null)
  const header =
    items.length === 1
      ? `Media returned by tool "${payload.toolName}" (call ${payload.toolCallId}). Inspect the attached ${items[0]!.label} directly before answering.`
      : `${items.length} media items returned by tool "${payload.toolName}" (call ${payload.toolCallId}) in order. Inspect the attached media directly before answering.`
  const lines = [
    `<maestrly_tool_media tool="${escapeXmlAttr(payload.toolName)}" toolCallId="${escapeXmlAttr(payload.toolCallId)}">`,
    header,
    ...(names.length ? [`Media:\n${names.join('\n')}`] : []),
    '</maestrly_tool_media>',
  ]
  return [
    { type: 'text', text: lines.join('\n') },
    ...images.map((image): AcpContentBlock => ({ type: 'image', mimeType: image.mimeType, data: image.data })),
    ...audios.map((audio): AcpContentBlock => ({ type: 'audio', mimeType: audio.mimeType, data: audio.data })),
    ...videos.map(
      (video): AcpContentBlock => ({
        type: 'resource',
        resource: {
          uri: antigravityMediaResourceUri(video.name, 'video.mp4'),
          mimeType: video.mimeType,
          blob: video.data,
        },
      })
    ),
  ]
}

export function buildAntigravityToolImageSteerPrompt(payload: AntigravityToolImagePayload): AcpContentBlock[] {
  const count = payload.images.length
  const names = payload.images
    .map((image, index) => (image.name?.trim() ? `${index + 1}. ${image.name.trim()}` : null))
    .filter((entry): entry is string => entry !== null)
  const header =
    count === 1
      ? `Full-resolution image returned by tool "${payload.toolName}" (call ${payload.toolCallId}). Inspect the attached image directly before answering.`
      : `${count} full-resolution images returned by tool "${payload.toolName}" (call ${payload.toolCallId}) in order. Inspect the attached images directly before answering.`
  const lines = [
    `<maestrly_tool_images tool="${escapeXmlAttr(payload.toolName)}" toolCallId="${escapeXmlAttr(payload.toolCallId)}">`,
    header,
    ...(names.length ? [`Images:\n${names.join('\n')}`] : []),
    '</maestrly_tool_images>',
  ]
  return [
    { type: 'text', text: lines.join('\n') },
    ...payload.images.map(
      (image): AcpContentBlock => ({
        type: 'image',
        mimeType: image.mimeType,
        data: image.data,
      })
    ),
  ]
}

function trackPrompt(id: number, promise: Promise<AcpPromptResult>): PromptAttempt {
  let resolveDone!: () => void
  const attempt: PromptAttempt = {
    id,
    done: new Promise<void>((resolve) => {
      resolveDone = resolve
    }),
  }
  void promise.then(
    (result) => {
      attempt.outcome = { ok: true, result }
      resolveDone()
    },
    (error) => {
      attempt.outcome = { ok: false, error }
      resolveDone()
    }
  )
  return attempt
}

export function createAntigravityTurnPrompt(args: CreateAntigravityTurnPromptArgs): AntigravityTurnPromptController {
  const cancelGraceMs = args.cancelGraceMs ?? DEFAULT_CANCEL_GRACE_MS
  const steerAckTimeoutMs = args.steerAckTimeoutMs ?? DEFAULT_ANTIGRAVITY_STEER_ACK_TIMEOUT_MS
  const steerDeadlineMs = 3 * steerAckTimeoutMs
  let nextId = 1
  let active: PromptAttempt | null = null
  let finished = false
  let tainted = false
  let accumulatedUsage: AcpPromptUsage | undefined
  let activeSteer: Promise<void> | null = null
  let wakeWaiter: (() => void) | null = null
  let steerChain: Promise<void> = Promise.resolve()

  const deliverOnce = async (payload: AntigravityToolMediaPayload): Promise<boolean> => {
    if (args.signal.aborted) {
      args.onSteerFallback?.('aborted')
      return false
    }
    const itemCount = (payload.images?.length ?? 0) + (payload.audios?.length ?? 0) + (payload.videos?.length ?? 0)
    if (tainted) return false
    if (finished || !active || itemCount === 0) {
      args.onSteerFallback?.('finished')
      return false
    }
    const blocks = buildAntigravityToolMediaSteerPrompt(payload)
    try {
      assertAntigravityPromptFits(blocks)
    } catch (error) {
      args.onSteerFallback?.('error', error instanceof Error ? error.message : String(error))
      return false
    }
    const prev = active
    let releaseSteer!: () => void
    activeSteer = new Promise<void>((resolve) => {
      releaseSteer = resolve
    })
    let ackTimer: ReturnType<typeof setTimeout> | null = null
    let slowTimer: ReturnType<typeof setTimeout> | null = null
    let onAbort: (() => void) | null = null
    try {
      const next = trackPrompt(
        nextId++,
        args.client.request<AcpPromptResult>('session/prompt', {
          sessionId: args.sessionId,
          prompt: blocks,
        })
      )
      const winner = await Promise.race([
        prev.done.then(() => 'prev' as const),
        next.done.then(() => 'next' as const),
        new Promise<'timeout'>((resolve) => {
          // A late end_turn can still transfer ownership. Keep both RPCs in the same
          // race through the grace period, without resending the media.
          if (args.onSteerDelayed) {
            slowTimer = setTimeout(() => args.onSteerDelayed?.(steerAckTimeoutMs), steerAckTimeoutMs)
            slowTimer.unref?.()
          }
          ackTimer = setTimeout(() => resolve('timeout'), steerDeadlineMs)
          ackTimer.unref?.()
        }),
        new Promise<'aborted'>((resolve) => {
          if (args.signal.aborted) {
            resolve('aborted')
            return
          }
          onAbort = () => resolve('aborted')
          args.signal.addEventListener('abort', onAbort, { once: true })
        }),
      ])
      if (winner === 'prev') {
        if (prev.outcome?.ok && prev.outcome.result.stopReason === 'end_turn') {
          accumulatedUsage = mergeAcpPromptUsage(accumulatedUsage, prev.outcome.result.usage)
          active = next
          wakeWaiter?.()
          return true
        }
        const detail = prev.outcome?.ok
          ? `stopReason=${prev.outcome.result.stopReason}`
          : prev.outcome?.error instanceof Error
            ? prev.outcome.error.message
            : 'previous prompt failed'
        args.onSteerFallback?.('error', detail)
        return false
      }
      if (winner === 'aborted') {
        args.onSteerFallback?.('aborted')
        return false
      }
      if (winner === 'timeout') {
        tainted = true
        args.onSteerFallback?.('timeout', `steer ack timed out after ${steerDeadlineMs}ms`)
        return false
      }
      // `next` settled before `prev` was superseded: if rejected, the server refused the steer and `prev` continues;
      // if it unexpectedly resolved, session ordering is uncertain so mark the session non-reusable.
      if (next.outcome?.ok) {
        tainted = true
        args.onSteerFallback?.('error', `steer resolved early (${next.outcome.result.stopReason})`)
        return false
      }
      const detail = next.outcome?.error instanceof Error ? next.outcome.error.message : String(next.outcome?.error)
      args.onSteerFallback?.('error', detail)
      return false
    } finally {
      if (ackTimer) clearTimeout(ackTimer)
      if (slowTimer) clearTimeout(slowTimer)
      if (onAbort) args.signal.removeEventListener('abort', onAbort)
      activeSteer = null
      releaseSteer()
    }
  }

  return {
    deliverToolImages(payload) {
      const run = steerChain.then(() => deliverOnce(payload))
      steerChain = run.then(
        () => undefined,
        () => undefined
      )
      return run
    },

    deliverToolMedia(payload) {
      const run = steerChain.then(() => deliverOnce(payload))
      steerChain = run.then(
        () => undefined,
        () => undefined
      )
      return run
    },

    async run(initialPrompt) {
      let cancelSent = false
      const sendCancel = () => {
        if (cancelSent) return
        cancelSent = true
        args.client.notify('session/cancel', { sessionId: args.sessionId })
      }
      let graceTimer: ReturnType<typeof setTimeout> | null = null
      let resolveGrace!: () => void
      const graceElapsed = new Promise<'grace'>((resolve) => {
        resolveGrace = () => resolve('grace')
      })
      const onAbort = () => {
        sendCancel()
        if (cancelGraceMs <= 0) {
          resolveGrace()
        } else if (!graceTimer) {
          graceTimer = setTimeout(resolveGrace, cancelGraceMs)
          graceTimer.unref?.()
        }
      }
      args.signal.addEventListener('abort', onAbort, { once: true })
      if (args.signal.aborted) onAbort()

      active = trackPrompt(
        nextId++,
        args.client.request<AcpPromptResult>('session/prompt', {
          sessionId: args.sessionId,
          prompt: [...initialPrompt],
        })
      )
      try {
        while (true) {
          const current: PromptAttempt | null = active
          if (!current) return { result: null, tainted }
          const replaced = new Promise<'replaced'>((resolve) => {
            wakeWaiter = () => resolve('replaced')
          })
          const winner = await Promise.race([current.done.then(() => 'done' as const), replaced, graceElapsed])
          wakeWaiter = null
          if (winner === 'grace') {
            return { result: null, tainted }
          }
          if (winner === 'replaced') {
            continue
          }
          // Wait for an in-flight steer that may have just superseded `current` in the same turn.
          if (activeSteer) await activeSteer
          if (active !== current) continue
          const outcome = current.outcome
          if (!outcome) return { result: null, tainted }
          if (!outcome.ok) throw outcome.error
          const usage = mergeAcpPromptUsage(accumulatedUsage, outcome.result.usage)
          return {
            result: {
              ...outcome.result,
              ...(usage ? { usage } : {}),
            },
            tainted,
          }
        }
      } finally {
        finished = true
        wakeWaiter = null
        args.signal.removeEventListener('abort', onAbort)
        if (graceTimer) clearTimeout(graceTimer)
      }
    },
  }
}
