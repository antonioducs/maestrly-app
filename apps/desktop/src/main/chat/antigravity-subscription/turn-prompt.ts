/**
 * Lifecycle controller for an Antigravity ACP turn's `session/prompt` RPC chain.
 *
 * Antigravity CLI 1.5.20+ caps inline MCP tool images at 10 KiB (`McpToolConfig.MaxOutputBytes = 10240`) and offloads
 * larger ones to disk paths the model cannot read while native tools are disabled. Larger tool images are therefore
 * delivered via Antigravity's native mid-turn steering: sending a concurrent `session/prompt` with the full-resolution
 * image blocks queues them for the next model invocation without cancelling the active tool call, consumes the
 * previous prompt's accumulated usage (`FinishSteer`), resolves the previous RPC with `end_turn`, and transfers turn
 * ownership to the new RPC. Live text instructions share this chain so only one handoff is ever pending.
 */
import { type AcpClient, AcpRpcError } from '../acp/client'
import {
  ACP_AUTH_REQUIRED_CODE,
  ACP_INVALID_PARAMS_CODE,
  ACP_RESOURCE_NOT_FOUND_CODE,
  type AcpContentBlock,
  type AcpPromptResult,
  type AcpPromptUsage,
} from '../acp/protocol'
import type { ActiveSteering, SteeringCallbacks } from '../active-steering'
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
  /** An ambiguous handoff makes the session unsafe to reuse. */
  tainted: boolean
}

export interface CreateAntigravityTurnPromptArgs extends Pick<SteeringCallbacks, 'onSteering'> {
  canSteerText?: () => boolean
  onTextAccepted?: (text: string, messageId: string) => void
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
  /** Usage already reported before a final RPC failed or cancellation grace expired. */
  readonly supersededUsage: AcpPromptUsage | undefined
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

type SteerReceipt = Awaited<ReturnType<ActiveSteering['steer']>>
type Steer = { media: AntigravityToolMediaPayload } | { text: string; messageId: string }

// A transport error or generic internal failure may come after delivery. Only a pre-dispatch refusal permits retry.
function refusedSteer(error: unknown): boolean {
  return (
    error instanceof AcpRpcError &&
    (error.code === ACP_INVALID_PARAMS_CODE ||
      error.code === ACP_AUTH_REQUIRED_CODE ||
      error.code === ACP_RESOURCE_NOT_FOUND_CODE ||
      error.code === -32601 ||
      (error.code === -32603 && error.message === 'Mid-turn steering is not supported'))
  )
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

  const receipts = new Map<string, { text: string; receipt: Promise<SteerReceipt> }>()
  let published = false
  const withdraw = () => {
    if (!published) return
    published = false
    args.onSteering?.(null)
  }

  // Release any outstanding RPC listeners on exit, including a lost steer receipt. Only session/cancel stops work.
  const pending = new AbortController()
  const sendPrompt = (prompt: readonly AcpContentBlock[]) =>
    trackPrompt(
      nextId++,
      args.client.request<AcpPromptResult>(
        'session/prompt',
        { sessionId: args.sessionId, prompt },
        { signal: pending.signal }
      )
    )

  const deliverOnce = async (steer: Steer): Promise<SteerReceipt> => {
    const media = 'media' in steer ? steer.media : undefined
    const fallback = media ? args.onSteerFallback : undefined
    if (args.signal.aborted) {
      fallback?.('aborted')
      return 'target-unavailable'
    }
    if (tainted) return 'target-unavailable'
    // A queued steer must never use a natural completion as its handoff acknowledgment.
    if (
      finished ||
      !active ||
      active.outcome ||
      (media && !media.images?.length && !media.audios?.length && !media.videos?.length)
    ) {
      fallback?.('finished')
      return 'target-unavailable'
    }
    if (!media && (!published || args.canSteerText?.() === false)) {
      withdraw()
      return 'target-unavailable'
    }
    const blocks: AcpContentBlock[] =
      'media' in steer ? buildAntigravityToolMediaSteerPrompt(steer.media) : [{ type: 'text', text: steer.text }]
    try {
      assertAntigravityPromptFits(blocks)
    } catch (error) {
      fallback?.('error', error instanceof Error ? error.message : String(error))
      return 'target-unavailable'
    }
    const uncertain = (): SteerReceipt => {
      tainted = true
      withdraw()
      return 'uncertain'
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
      const next = sendPrompt(blocks)
      const winner = await Promise.race([
        prev.done.then(() => 'prev' as const),
        next.done.then(() => 'next' as const),
        new Promise<'timeout'>((resolve) => {
          // A late end_turn can still transfer ownership. Keep both RPCs in the same
          // race through the grace period, without resending the prompt.
          if (media && args.onSteerDelayed) {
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
      if (winner === 'aborted') {
        fallback?.('aborted')
        return uncertain()
      }
      if (winner === 'timeout') {
        fallback?.('timeout', `steer ack timed out after ${steerDeadlineMs}ms`)
        return uncertain()
      }
      if (next.outcome?.ok === false) {
        const error = next.outcome.error
        fallback?.('error', error instanceof Error ? error.message : String(error))
        if (media || refusedSteer(error)) return 'target-unavailable'
        return uncertain()
      }
      if (winner === 'next') {
        fallback?.('error', `steer resolved early (${next.outcome?.result?.stopReason})`)
        return uncertain()
      }
      if (prev.outcome?.ok && prev.outcome.result?.stopReason === 'end_turn') {
        accumulatedUsage = mergeAcpPromptUsage(accumulatedUsage, prev.outcome.result.usage)
        active = next
        wakeWaiter?.()
        if ('text' in steer) args.onTextAccepted?.(steer.text, steer.messageId)
        return 'accepted'
      }
      const detail = prev.outcome?.ok
        ? `stopReason=${prev.outcome.result?.stopReason}`
        : prev.outcome?.error instanceof Error
          ? prev.outcome.error.message
          : 'previous prompt failed'
      fallback?.('error', detail)
      return uncertain()
    } catch (error) {
      if (media) throw error
      return uncertain()
    } finally {
      if (ackTimer) clearTimeout(ackTimer)
      if (slowTimer) clearTimeout(slowTimer)
      if (onAbort) args.signal.removeEventListener('abort', onAbort)
      activeSteer = null
      releaseSteer()
    }
  }

  const enqueue = (steer: Steer) => {
    const run = steerChain.then(() => deliverOnce(steer))
    steerChain = run.then(
      () => undefined,
      () => undefined
    )
    return run
  }
  const deliverToolMedia = async (media: AntigravityToolMediaPayload) => (await enqueue({ media })) === 'accepted'
  const port: ActiveSteering = {
    steer(text, messageId) {
      const existing = receipts.get(messageId)
      // Never apply a receipt to different text or let an id collision trigger an automatic resend.
      if (existing) return existing.text === text ? existing.receipt : Promise.resolve('uncertain')
      if (
        !published ||
        typeof messageId !== 'string' ||
        !messageId.trim() ||
        typeof text !== 'string' ||
        !text.trim()
      ) {
        return Promise.resolve('target-unavailable')
      }
      const receipt = enqueue({ text, messageId })
      receipts.set(messageId, { text, receipt })
      return receipt
    },
  }

  return {
    get supersededUsage() {
      return accumulatedUsage
    },
    deliverToolImages: deliverToolMedia,
    deliverToolMedia,

    async run(initialPrompt) {
      if (args.signal.aborted) return { result: null, tainted }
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
        withdraw()
        sendCancel()
        if (cancelGraceMs <= 0) {
          resolveGrace()
        } else if (!graceTimer) {
          graceTimer = setTimeout(resolveGrace, cancelGraceMs)
          graceTimer.unref?.()
        }
      }
      args.signal.addEventListener('abort', onAbort, { once: true })
      try {
        active = sendPrompt(initialPrompt)
        if (args.onSteering && !args.signal.aborted && args.canSteerText?.() !== false) {
          published = true
          args.onSteering(port)
        }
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
        pending.abort()
        withdraw()
      }
    },
  }
}
