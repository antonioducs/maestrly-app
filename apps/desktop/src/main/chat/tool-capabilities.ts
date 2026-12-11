import type { ChatBehavior } from '../../shared/conversation-experience'
import { capabilityBehaviorFor } from '../../shared/chat-mode'
import type { ToolSet } from 'ai'
import {
  chatToolOutputToAiSdkOutput,
  describeToolOutputImages,
  describeToolOutputMedia,
  modelOutputToChatToolOutput,
  type DescribeToolMedia,
} from './tool-output'
import { toolOutputImages, toolOutputMedia, type ChatToolImage, type ChatToolMedia } from '../../shared/chat'
import { CODEX_AUDIO_MEDIA_TYPES } from './media-magic'
import { createToolLoopGuard, hardenToolSetForModel, type ToolLoopGuard } from './tool-robustness'

/**
 * Capability decision shared by BYOK and the subscription runners.
 *
 * The default keeps the existing optimistic behavior for parent/BYOK requests whose catalog is incomplete. Child
 * runtimes should pass `unknownVision: 'unsupported'` and the interpreter readiness state so an unverified model
 * gets the interpreter-first policy only when that fallback is locally known to be available. `false` and
 * `undefined` both preserve raw images for unknown vision; an explicit `modelVision: false` remains text-only.
 */
export function supportsChatToolImages(args: {
  modelVision?: boolean
  runtimeImageUnsupported?: boolean
  unknownVision?: 'supported' | 'unsupported'
  /** True only after provider/auth readiness is established without a runtime refresh. */
  imageInterpreterConfigured?: boolean
}): boolean {
  if (args.runtimeImageUnsupported === true) return false
  if (args.modelVision !== undefined) return args.modelVision
  return args.unknownVision !== 'unsupported' || args.imageInterpreterConfigured !== true
}

/** A worker may receive image results in any mode, but image generation requires Agent capabilities. */
export function canExposeGeneratedImageTool(args: { mode: ChatBehavior; enabled: boolean }): boolean {
  return capabilityBehaviorFor(args.mode) === 'agent' && args.enabled
}

/**
 * Wraps a host ToolSet at the model boundary so a child model can have different vision/media capability than its parent.
 * Every runtime passes its tools through here, so it also applies the tool-call robustness layer, including a loop
 * guard for the run: the caller's, when it needs to read the guard's state, or a new one.
 */
export function adaptToolSetForModel(args: {
  tools: ToolSet
  supportsImages: boolean
  supportsAudio?: boolean
  supportsVideo?: boolean
  codexAudioOnly?: boolean
  describeImage?: (image: ChatToolImage) => Promise<{ text: string; model?: string } | null>
  describeMedia?: DescribeToolMedia
  loopGuard?: ToolLoopGuard
}): ToolSet {
  return hardenToolSetForModel(adaptToolMultimodal(args), { loopGuard: args.loopGuard ?? createToolLoopGuard() })
}

function mediaItemNeedsFallback(
  item: ChatToolMedia,
  opts: { supportsAudio?: boolean; supportsVideo?: boolean; codexAudioOnly?: boolean }
): boolean {
  if (item.kind === 'audio') {
    if (opts.supportsAudio !== true) return true
    if (opts.codexAudioOnly && !CODEX_AUDIO_MEDIA_TYPES.has(item.mediaType)) return true
    return false
  }
  return opts.supportsVideo !== true
}

function adaptToolMultimodal(args: {
  tools: ToolSet
  supportsImages: boolean
  supportsAudio?: boolean
  supportsVideo?: boolean
  codexAudioOnly?: boolean
  describeImage?: (image: ChatToolImage) => Promise<{ text: string; model?: string } | null>
  describeMedia?: DescribeToolMedia
}): ToolSet {
  const tools = args.tools
  if (args.supportsImages && args.supportsAudio === true && args.supportsVideo === true && !args.codexAudioOnly) {
    return tools
  }
  const adapted: ToolSet = { ...tools }
  for (const [name, rawTool] of Object.entries(tools)) {
    const execute = (rawTool as { execute?: unknown }).execute
    if (typeof execute !== 'function') continue
    const origToModelOutput = (rawTool as { toModelOutput?: unknown }).toModelOutput
    adapted[name] = {
      ...(rawTool as object),
      execute: async (input: unknown, options: unknown) => {
        const result = await (execute as (input: unknown, options: unknown) => unknown)(input, options)
        let normalized = modelOutputToChatToolOutput(result)
        if (typeof normalized === 'string') return result
        const images = toolOutputImages(normalized)
        const media = toolOutputMedia(normalized)
        const needsImageFallback = !args.supportsImages && images.length > 0
        const needsMediaFallback = media.some((item) => mediaItemNeedsFallback(item, args))
        if (!needsImageFallback && !needsMediaFallback) return result
        // Keep the canonical result (including opaque image/media handles) for the host fold. The model-facing
        // projection below is the only place where a non-multimodal runtime removes binary content.
        if (needsImageFallback) {
          normalized = await describeToolOutputImages(normalized, args.describeImage)
        }
        if (needsMediaFallback) {
          normalized = await describeToolOutputMedia(normalized, args.describeMedia, (item) =>
            mediaItemNeedsFallback(item, args)
          )
        }
        return normalized
      },
      toModelOutput: async (ctx: { toolCallId: string; input: unknown; output: unknown }) => {
        const normalized = modelOutputToChatToolOutput(ctx.output)
        const hasMedia = typeof normalized === 'object' && toolOutputMedia(normalized).length > 0
        if (args.supportsImages && !hasMedia && typeof origToModelOutput === 'function') {
          return (origToModelOutput as (c: typeof ctx) => unknown)(ctx)
        }
        return chatToolOutputToAiSdkOutput(normalized, { dropImages: !args.supportsImages })
      },
    } as unknown as (typeof adapted)[string]
  }
  return adapted
}
