/**
 * MULTIMODAL MEDIA INTERPRETER — lends audio and video comprehension to models without native support.
 *
 * Reuses the user's configured interpreter (`chat.imageInterpreter`), describing audio or video attachments
 * once in a standalone tool-less call and caching the transcription/description directly on the persisted
 * part (`description`, `descriptionModel`), or in a bounded ephemeral cache for tool outputs (`read_media`,
 * external MCP audio).
 *
 * Capability gates per candidate:
 * - Video: Antigravity ACP 1.5.27+ (`promptCapabilities.audio` + `embeddedContext`) only.
 * - Audio: Antigravity ACP 1.5.27+, OR Codex app-server when the selected model's `inputModalities` include
 *   `'audio'` and the container is in `CODEX_AUDIO_MEDIA_TYPES`.
 * - Incapable candidates throw `ModelCandidateUnsuitable` so fallback chains advance without wasted calls.
 */

import { createHash } from 'node:crypto'
import type { ChatImageInterpreter, ChatMessage, ChatToolMedia, MessagePart } from '../../shared/chat'
import { getConversation } from '../store'
import { AntigravityMediaUnsupportedError } from './antigravity-subscription/errors'
import { runAntigravityIsolatedPrompt } from './antigravity-subscription/isolated-prompt'
import { getAntigravitySubscriptionManager } from './antigravity-subscription/manager'
import { resolveFileAudioBytesSync, resolveFileVideoBytesSync } from './attachment-artifacts'
import {
  getProvider,
  isAntigravitySubscriptionProvider,
  isCodexSubscriptionProvider,
  subscriptionAccountId,
} from './catalog'
import { getChatMessage, listActiveConversationContextMessages, updateChatMessageParts } from './chat-store'
import { getCodexSubscriptionManager } from './codex-subscription/manager'
import { codexModelSupportsAudio } from './codex-subscription/protocol'
import { getImageInterpreter, onImageInterpreterChanged } from './image-interpreter'
import { CODEX_AUDIO_MEDIA_TYPES, CODEX_VIDEO_MEDIA_TYPES } from './media-magic'
import { activeChatContext } from './message'
import { ModelCandidateUnsuitable, runHelperWithModelFallback } from './model-fallback/run-with-fallback'
import * as portableSummarizer from './portable-summarizer'
import { summarizeWithCodexRuntime, type IsolatedMediaInput, type IsolatedSummaryResult } from './portable-summarizer'
import { resolveAccountPoolProviderId } from './subscription-failover/account-pool'
import {
  EPHEMERAL_MEDIA_CACHE_TTL_MS,
  hasEphemeralToolMedia,
  MAX_EPHEMERAL_MEDIA_CACHE_ENTRIES,
  MAX_TOOL_MEDIA_PER_RESULT,
  onEphemeralImageConversationCleanup,
  onEphemeralToolMediaCacheEviction,
  resolveEphemeralToolMedia,
} from './tool-output'
import { recordModelCallUsage, type DiagnosticUsage } from './usage-diagnostics'

const MAX_MEDIA_PER_TURN = MAX_TOOL_MEDIA_PER_RESULT
export const DESCRIBE_MEDIA_TIMEOUT_MS = 180_000
const MAX_MEDIA_DESCRIBE_ATTEMPTS = 2

export interface MediaDescribeNeeds {
  readonly describeAudio: boolean
  readonly describeVideo: boolean
  /** When true, Codex-supported audio MIME types are handled natively; only non-Codex audio (e.g. FLAC) needs description. */
  readonly codexAudioOnly?: boolean
  /** Eligible attachments are read on demand, with interpreter fallback at the tool boundary. */
  readonly codexVideo?: boolean
}

export interface DescribeMediaArgs {
  conversationId: string
  cwd: string
  /** Message parts NOT YET persisted — mutated in place before insert. */
  pendingParts: MessagePart[]
  needs: MediaDescribeNeeds
  signal: AbortSignal
  pendingOnly?: boolean
}

export interface DescribeMediaResult {
  described: number
  historyChanged: boolean
}

interface EphemeralMediaDescription {
  text: string
  model?: string
}

interface CachedEphemeralMediaDescription extends EphemeralMediaDescription {
  mediaId: string
  lastAccessAt: number
  accessOrder: number
}

interface InflightEphemeralMediaDescription {
  generation: number
  controller: AbortController
  timeoutSignal: AbortSignal
  consumers: number
  settled: boolean
  cancelledByConsumers: boolean
  promise: Promise<EphemeralMediaDescription | null>
}

let mediaInterpreterGeneration = 0
const describeFailures = new Map<string, number>()
const describedEphemeralMedia = new Map<string, CachedEphemeralMediaDescription>()
let describedEphemeralMediaAccessOrder = 0
const inflightByEphemeralMedia = new Map<string, InflightEphemeralMediaDescription>()
const inflightByConversation = new Map<string, Promise<DescribeMediaResult>>()
const deletedConversations = new Set<string>()
const MAX_DELETED_CONVERSATIONS = 10_000

export function resetMediaInterpreterCaches(): void {
  mediaInterpreterGeneration++
  describeFailures.clear()
  describedEphemeralMedia.clear()
  describedEphemeralMediaAccessOrder = 0
}

onImageInterpreterChanged(() => resetMediaInterpreterCaches())

onEphemeralToolMediaCacheEviction((mediaId) => {
  if (mediaId === null) {
    describedEphemeralMedia.clear()
    describedEphemeralMediaAccessOrder = 0
    return
  }
  for (const [key, entry] of describedEphemeralMedia) {
    if (entry.mediaId === mediaId) describedEphemeralMedia.delete(key)
  }
})

function keySegments(key: string): { first: string; conversationId: string } | null {
  const firstSeparator = key.indexOf('\0')
  if (firstSeparator === -1) return null
  const secondSeparator = key.indexOf('\0', firstSeparator + 1)
  if (secondSeparator === -1) return null
  return { first: key.slice(0, firstSeparator), conversationId: key.slice(firstSeparator + 1, secondSeparator) }
}

function removeMetadataForConversation(conversationId: string): void {
  for (const key of [...describedEphemeralMedia.keys()]) {
    if (keySegments(key)?.conversationId === conversationId) describedEphemeralMedia.delete(key)
  }
  for (const key of [...describeFailures.keys()]) {
    if (keySegments(key)?.conversationId === conversationId) describeFailures.delete(key)
  }
}

onEphemeralImageConversationCleanup((cleanup) => {
  if (cleanup.kind === 'deleted') {
    deletedConversations.add(cleanup.conversationId)
    if (deletedConversations.size > MAX_DELETED_CONVERSATIONS) deletedConversations.clear()
    removeMetadataForConversation(cleanup.conversationId)
    return
  }
  if (cleanup.kind === 'conversation') {
    removeMetadataForConversation(cleanup.conversationId)
    return
  }
  for (const key of [...describedEphemeralMedia.keys()]) {
    const seg = keySegments(key)
    if (seg?.conversationId === cleanup.conversationId && cleanup.removedIds.has(seg.first)) {
      describedEphemeralMedia.delete(key)
    }
  }
  for (const key of [...describeFailures.keys()]) {
    const seg = keySegments(key)
    if (seg?.conversationId === cleanup.conversationId && cleanup.removedIds.has(seg.first)) {
      describeFailures.delete(key)
    }
  }
})

function isDeletedConversationKey(key: string): boolean {
  const seg = keySegments(key)
  return seg !== null && deletedConversations.has(seg.conversationId)
}

function recordFailure(key: string): void {
  if (isDeletedConversationKey(key)) return
  describeFailures.set(key, (describeFailures.get(key) ?? 0) + 1)
}

function pruneDescribedEphemeralMedia(now = Date.now()): void {
  for (const [key, entry] of describedEphemeralMedia) {
    if (now - entry.lastAccessAt > EPHEMERAL_MEDIA_CACHE_TTL_MS) describedEphemeralMedia.delete(key)
  }
  while (describedEphemeralMedia.size > MAX_EPHEMERAL_MEDIA_CACHE_ENTRIES) {
    const oldest = [...describedEphemeralMedia.entries()].sort((a, b) => a[1].accessOrder - b[1].accessOrder)[0]
    if (!oldest) break
    describedEphemeralMedia.delete(oldest[0])
  }
}

function getCachedEphemeralMedia(key: string): EphemeralMediaDescription | null {
  pruneDescribedEphemeralMedia()
  const entry = describedEphemeralMedia.get(key)
  if (!entry) return null
  entry.lastAccessAt = Date.now()
  entry.accessOrder = ++describedEphemeralMediaAccessOrder
  return { text: entry.text, ...(entry.model ? { model: entry.model } : {}) }
}

function cacheEphemeralMediaDescription(args: {
  key: string
  mediaId: string
  description: EphemeralMediaDescription
  generation: number
}): void {
  if (args.generation !== mediaInterpreterGeneration || isDeletedConversationKey(args.key)) return
  if (!hasEphemeralToolMedia(args.mediaId)) return
  pruneDescribedEphemeralMedia()
  const now = Date.now()
  if (!describedEphemeralMedia.has(args.key)) {
    while (describedEphemeralMedia.size >= MAX_EPHEMERAL_MEDIA_CACHE_ENTRIES) {
      const oldest = [...describedEphemeralMedia.entries()].sort((a, b) => a[1].accessOrder - b[1].accessOrder)[0]
      if (!oldest) break
      describedEphemeralMedia.delete(oldest[0])
    }
  }
  describedEphemeralMedia.set(args.key, {
    mediaId: args.mediaId,
    text: args.description.text,
    ...(args.description.model ? { model: args.description.model } : {}),
    lastAccessAt: now,
    accessOrder: ++describedEphemeralMediaAccessOrder,
  })
}

function interpreterIdentityFingerprint(interpreter: ChatImageInterpreter): string {
  const { providerId } = interpreter
  try {
    const accountId = subscriptionAccountId(resolveAccountPoolProviderId(providerId))
    if (isAntigravitySubscriptionProvider(providerId)) {
      const { fingerprint, epoch } = getAntigravitySubscriptionManager(accountId).getAccountIdentity()
      return fingerprint ? `agy:${fingerprint}:${epoch}` : ''
    }
    if (isCodexSubscriptionProvider(providerId)) {
      const status = getCodexSubscriptionManager(accountId).getStatusSnapshot()
      if (!status) return ''
      if (!status.authenticated) return 'codex:signed-out'
      const email = status.account?.type === 'chatgpt' ? status.account.email : null
      return email
        ? `codex:${createHash('sha256').update(email.trim().toLowerCase(), 'utf8').digest('hex')}`
        : 'codex:unknown'
    }
    return `other:${providerId}`
  } catch {
    return ''
  }
}

function mediaCacheKey(
  id: string,
  conversationId: string,
  cwd: string,
  interpreter: ChatImageInterpreter,
  identity: string,
  extra = ''
): string {
  return [
    id,
    conversationId,
    cwd,
    interpreter.providerId,
    interpreter.modelId,
    interpreter.effort ?? '',
    identity,
    ...(extra ? [extra] : []),
  ].join('\0')
}

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException('The operation was aborted.', 'AbortError')
}

const AUDIO_SYSTEM = [
  'You are an audio interpreter. Another AI assistant cannot hear audio and will only receive your text.',
  'Your transcription and description IS the audio for that assistant: it must be exhaustive, literal, timestamped, and free of speculation.',
].join(' ')

const VIDEO_SYSTEM = [
  'You are a video interpreter. Another AI assistant cannot watch video or hear audio and will only receive your text.',
  'Your chronological description IS the video for that assistant: it must be exhaustive, literal, timestamped, and free of speculation.',
].join(' ')

function audioUserPrompt(name: string): string {
  return [
    `Transcribe and describe the attached audio file (name: "${name}") for an AI assistant that cannot listen to it.`,
    '',
    'Rules:',
    '- Transcribe ALL spoken speech VERBATIM with timestamps (MM:SS), preserving exact terminology, code identifiers, numbers, URLs, and speaker changes.',
    '- Note vocal tone, emphasis, pauses, background sounds, UI alerts, or music when relevant.',
    '- State only what is audible. Do not speculate or add preamble/closing.',
    '- If the audio is silent or unintelligible, state that clearly.',
  ].join('\n')
}

function videoUserPrompt(name: string): string {
  return [
    `Describe the attached video file (name: "${name}") chronologically for an AI assistant that cannot watch or hear it.`,
    '',
    'Rules:',
    '- Provide a chronological timeline with timestamps (MM:SS) covering visual scenes, UI actions, cursor movements, clicks, transitions, and outcomes.',
    '- Transcribe ALL visible on-screen text VERBATIM (error messages, code, logs, terminal output, labels, URLs).',
    '- Transcribe ALL spoken audio VERBATIM synchronized with the timestamps, plus relevant sound effects or alerts.',
    '- State only what is visible and audible. Do not speculate or add preamble/closing.',
    '- If the video is blank, corrupted, or unintelligible, state that clearly.',
  ].join('\n')
}

function partNeedsDescription(
  part: MessagePart,
  needs: MediaDescribeNeeds
): part is Extract<MessagePart, { type: 'file' }> {
  if (part.type !== 'file' || part.description?.trim()) return false
  if (part.kind === 'video')
    return needs.describeVideo && !(needs.codexVideo && part.artifactId && CODEX_VIDEO_MEDIA_TYPES.has(part.mediaType))
  if (part.kind === 'audio') {
    if (needs.describeAudio) return true
    if (needs.codexAudioOnly && !CODEX_AUDIO_MEDIA_TYPES.has(part.mediaType)) return true
    return false
  }
  return false
}

export function hasMediaToDescribe(
  conversationId: string,
  pendingParts: readonly MessagePart[],
  needs: MediaDescribeNeeds
): boolean {
  if (!needs.describeAudio && !needs.describeVideo && !needs.codexAudioOnly) return false
  if (pendingParts.some((part) => partNeedsDescription(part, needs))) return true
  return activeChatContext(listActiveConversationContextMessages(conversationId)).messages.some((message) =>
    message.parts.some((part) => partNeedsDescription(part, needs))
  )
}

function extractAttemptUsage(value: unknown): DiagnosticUsage | undefined {
  try {
    return portableSummarizer.isolatedSummaryAttemptUsage?.(value)
  } catch {
    return undefined
  }
}

function mergeAttemptUsage(result: IsolatedSummaryResult, failed: DiagnosticUsage): IsolatedSummaryResult {
  try {
    const merge = portableSummarizer.mergeIsolatedSummaryUsage
    if (merge) return merge(result, failed)
  } catch {
    // Optional helper absent on minimal test doubles.
  }
  return {
    ...result,
    usage: {
      input: (result.usage?.input ?? 0) + failed.input,
      output: (result.usage?.output ?? 0) + failed.output,
      cacheRead: (result.usage?.cacheRead ?? 0) + failed.cacheRead,
      cacheCreate: (result.usage?.cacheCreate ?? 0) + failed.cacheCreate,
      totalInput: (result.usage?.totalInput ?? 0) + failed.totalInput,
    },
  }
}

async function describeMediaOn(
  interpreter: ChatImageInterpreter,
  kind: 'audio' | 'video',
  media: IsolatedMediaInput,
  conversationId: string,
  cwd: string,
  signal: AbortSignal
): Promise<string> {
  const { providerId, modelId, effort } = interpreter
  const accountId = subscriptionAccountId(resolveAccountPoolProviderId(providerId))
  const system = kind === 'audio' ? AUDIO_SYSTEM : VIDEO_SYSTEM
  const prompt = kind === 'audio' ? audioUserPrompt(media.name) : videoUserPrompt(media.name)

  if (isAntigravitySubscriptionProvider(providerId)) {
    const manager = getAntigravitySubscriptionManager(accountId)
    const identity = manager.getAccountIdentity()
    if (!identity.fingerprint) throw new Error('Media interpreter provider is not authenticated.')
    try {
      const result = await runAntigravityIsolatedPrompt({
        manager,
        accountIdentity: identity,
        modelId,
        system,
        prompt,
        signal,
        ...(effort ? { reasoningEffort: effort } : {}),
        ...(kind === 'audio'
          ? { audios: [{ data: media.base64, mimeType: media.mediaType, name: media.name }] }
          : { videos: [{ data: media.base64, mimeType: media.mediaType, name: media.name }] }),
      })
      return result.text
    } catch (error) {
      if (error instanceof AntigravityMediaUnsupportedError) {
        throw new ModelCandidateUnsuitable(error.message)
      }
      throw error
    }
  }

  if (isCodexSubscriptionProvider(providerId)) {
    if (kind !== 'audio') {
      throw new ModelCandidateUnsuitable('Codex does not support native video interpretation.')
    }
    if (!CODEX_AUDIO_MEDIA_TYPES.has(media.mediaType)) {
      throw new ModelCandidateUnsuitable(`Codex does not support ${media.mediaType} audio inputs.`)
    }
    const manager = getCodexSubscriptionManager(accountId)
    const models = await manager.listModels().catch(() => [])
    const targetModel = models.find((m) => m.id === modelId || m.model === modelId)
    if (!codexModelSupportsAudio(targetModel)) {
      throw new ModelCandidateUnsuitable(`Codex model "${modelId}" does not advertise audio input capability.`)
    }
    const { runCodexEphemeralWithFailover } = await import('./subscription-failover')
    const result = await runCodexEphemeralWithFailover({
      logicalProviderId: providerId,
      modelId,
      ...(effort ? { reasoningEffort: effort } : {}),
      signal,
      scope: 'helper',
      conversationId,
      extractAttemptUsage,
      mergeAttemptUsage,
      onAttemptUsage: ({ target, attempt, usage }) => {
        if (!usage) return
        recordModelCallUsage({
          runtime: 'codex-subscription',
          providerId: target.providerId,
          modelId: target.runtimeModelId,
          usage,
          conversationId,
          agent: 'media-interpreter',
          attempt,
        })
      },
      operation: async (target, operationSignal) =>
        summarizeWithCodexRuntime({
          conversationScope: getConversation(conversationId)?.scope,
          client: target.client,
          cwd,
          modelId: target.runtimeModelId,
          system,
          prompt,
          signal: operationSignal,
          audios: [media],
          conversationId,
          accountId: target.accountId !== undefined ? target.accountId : (accountId ?? null),
          ...(target.reasoningEffort ? { effort: target.reasoningEffort } : effort ? { effort } : {}),
          ...(target.serviceTier !== undefined ? { serviceTier: target.serviceTier } : {}),
        }),
    })
    return result.text
  }

  throw new ModelCandidateUnsuitable(`Provider "${providerId}" does not support native ${kind} interpretation.`)
}

function describeMedia(
  interpreter: ChatImageInterpreter,
  kind: 'audio' | 'video',
  media: IsolatedMediaInput,
  conversationId: string,
  cwd: string,
  signal: AbortSignal
): Promise<string> {
  return runHelperWithModelFallback({
    selection: interpreter,
    agent: 'media-interpreter',
    conversationId,
    signal,
    run: async (selection) =>
      describeMediaOn(
        {
          providerId: selection.providerId,
          modelId: selection.modelId,
          ...(selection.effort ? { effort: selection.effort } : {}),
        },
        kind,
        media,
        conversationId,
        cwd,
        signal
      ),
  })
}

function decodeAttachmentPart(
  part: Extract<MessagePart, { type: 'file' }>,
  conversationId: string
): { kind: 'audio' | 'video'; media: IsolatedMediaInput } | null {
  if (part.kind === 'audio') {
    const resolved = resolveFileAudioBytesSync(conversationId, part)
    if (!resolved) return null
    const base64 = Buffer.from(resolved.bytes).toString('base64')
    return {
      kind: 'audio',
      media: {
        name: part.name,
        mediaType: resolved.mediaType,
        base64,
        dataUrl: `data:${resolved.mediaType};base64,${base64}`,
      },
    }
  }
  if (part.kind === 'video') {
    const resolved = resolveFileVideoBytesSync(conversationId, part)
    if (!resolved) return null
    const base64 = Buffer.from(resolved.bytes).toString('base64')
    return {
      kind: 'video',
      media: {
        name: part.name,
        mediaType: resolved.mediaType,
        base64,
        dataUrl: `data:${resolved.mediaType};base64,${base64}`,
      },
    }
  }
  return null
}

function releaseEphemeralConsumer(flight: InflightEphemeralMediaDescription): void {
  flight.consumers--
  if (flight.consumers > 0 || flight.settled || flight.controller.signal.aborted) return
  flight.cancelledByConsumers = true
  flight.controller.abort(new DOMException('No media interpreter consumers remain.', 'AbortError'))
}

function waitForEphemeralDescription(
  flight: InflightEphemeralMediaDescription,
  signal: AbortSignal
): Promise<EphemeralMediaDescription | null> {
  flight.consumers++
  return new Promise((resolve, reject) => {
    let released = false
    const release = (): void => {
      if (released) return
      released = true
      signal.removeEventListener('abort', onAbort)
      releaseEphemeralConsumer(flight)
    }
    const onAbort = (): void => {
      release()
      reject(abortReason(signal))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    if (signal.aborted) {
      onAbort()
      return
    }
    flight.promise.then(
      (result) => {
        release()
        resolve(result)
      },
      (error: unknown) => {
        release()
        reject(error)
      }
    )
  })
}

function startEphemeralMediaDescription(args: {
  key: string
  mediaId: string
  kind: 'audio' | 'video'
  interpreter: ChatImageInterpreter
  media: IsolatedMediaInput
  conversationId: string
  cwd: string
  identity: string
}): InflightEphemeralMediaDescription {
  const existing = inflightByEphemeralMedia.get(args.key)
  if (
    existing &&
    existing.generation === mediaInterpreterGeneration &&
    !existing.settled &&
    !existing.controller.signal.aborted
  ) {
    return existing
  }
  if (existing && inflightByEphemeralMedia.get(args.key) === existing) inflightByEphemeralMedia.delete(args.key)
  const controller = new AbortController()
  const timeoutSignal = AbortSignal.timeout(DESCRIBE_MEDIA_TIMEOUT_MS)
  const signal = AbortSignal.any([controller.signal, timeoutSignal])
  const generation = mediaInterpreterGeneration
  const flight: InflightEphemeralMediaDescription = {
    generation,
    controller,
    timeoutSignal,
    consumers: 0,
    settled: false,
    cancelledByConsumers: false,
    promise: Promise.resolve(null),
  }
  inflightByEphemeralMedia.set(args.key, flight)
  flight.promise = (async () => {
    try {
      const text = (
        await describeMedia(args.interpreter, args.kind, args.media, args.conversationId, args.cwd, signal)
      ).trim()
      signal.throwIfAborted()
      if (!text) {
        if (args.identity && generation === mediaInterpreterGeneration) recordFailure(args.key)
        return null
      }
      if (args.identity && generation === mediaInterpreterGeneration) describeFailures.delete(args.key)
      const description: EphemeralMediaDescription = {
        text,
        model: `${getProvider(args.interpreter.providerId)?.name ?? args.interpreter.providerId}/${args.interpreter.modelId}`,
      }
      if (args.identity && generation === mediaInterpreterGeneration) {
        cacheEphemeralMediaDescription({ key: args.key, mediaId: args.mediaId, description, generation })
      }
      return description
    } catch {
      if (flight.cancelledByConsumers && !flight.timeoutSignal.aborted) return null
      if (args.identity && generation === mediaInterpreterGeneration) recordFailure(args.key)
      return null
    } finally {
      flight.settled = true
      if (inflightByEphemeralMedia.get(args.key) === flight) inflightByEphemeralMedia.delete(args.key)
    }
  })()
  return flight
}

export async function describeEphemeralToolMedia(args: {
  media: ChatToolMedia
  conversationId: string
  cwd: string
  signal: AbortSignal
}): Promise<{ text: string; model?: string } | null> {
  args.signal.throwIfAborted()
  const interpreter = getImageInterpreter()
  if (!interpreter) return null
  const resolved = resolveEphemeralToolMedia(args.media)
  if (!resolved) return null
  const name = args.media.name ?? `tool-output-${args.media.kind}`
  const identity = interpreterIdentityFingerprint(interpreter)
  const nameDigest = createHash('sha256').update(name, 'utf8').digest('hex').slice(0, 16)
  const key = mediaCacheKey(args.media.id, args.conversationId, args.cwd, interpreter, identity, nameDigest)
  const cached = identity ? getCachedEphemeralMedia(key) : null
  if (cached) return cached
  if (identity && (describeFailures.get(key) ?? 0) >= MAX_MEDIA_DESCRIBE_ATTEMPTS) return null
  const media: IsolatedMediaInput = {
    name,
    mediaType: resolved.mediaType,
    base64: resolved.data,
    dataUrl: `data:${resolved.mediaType};base64,${resolved.data}`,
  }
  const flight = startEphemeralMediaDescription({
    key,
    mediaId: args.media.id,
    kind: args.media.kind,
    interpreter,
    media,
    conversationId: args.conversationId,
    cwd: args.cwd,
    identity,
  })
  return waitForEphemeralDescription(flight, args.signal)
}

export async function describeConversationMedia(args: DescribeMediaArgs): Promise<DescribeMediaResult> {
  const previous = inflightByConversation.get(args.conversationId)
  if (previous) await previous.catch(() => undefined)
  const run = describeConversationMediaInner(args)
  inflightByConversation.set(args.conversationId, run)
  try {
    return await run
  } finally {
    if (inflightByConversation.get(args.conversationId) === run) inflightByConversation.delete(args.conversationId)
  }
}

async function describeConversationMediaInner(args: DescribeMediaArgs): Promise<DescribeMediaResult> {
  const interpreter = getImageInterpreter()
  if (!interpreter) return { described: 0, historyChanged: false }
  const identity = interpreterIdentityFingerprint(interpreter)

  const targets: { part: Extract<MessagePart, { type: 'file' }>; message?: ChatMessage }[] = []
  for (const part of args.pendingParts) {
    if (partNeedsDescription(part, args.needs)) targets.push({ part })
  }
  if (!args.pendingOnly) {
    const active = activeChatContext(listActiveConversationContextMessages(args.conversationId)).messages
    for (let i = active.length - 1; i >= 0; i--) {
      for (const part of active[i]!.parts) {
        if (partNeedsDescription(part, args.needs)) targets.push({ part, message: active[i] })
      }
    }
  }
  if (targets.length === 0) return { described: 0, historyChanged: false }

  const label = `${getProvider(interpreter.providerId)?.name ?? interpreter.providerId}/${interpreter.modelId}`
  let described = 0
  const touched = new Map<string, ChatMessage>()

  for (const target of targets.slice(0, MAX_MEDIA_PER_TURN)) {
    if (args.signal.aborted) break
    const key = mediaCacheKey(target.part.id, args.conversationId, args.cwd, interpreter, identity)
    if (identity && (describeFailures.get(key) ?? 0) >= MAX_MEDIA_DESCRIBE_ATTEMPTS) continue
    const decoded = decodeAttachmentPart(target.part, args.conversationId)
    if (!decoded) continue
    const timeout = AbortSignal.timeout(DESCRIBE_MEDIA_TIMEOUT_MS)
    const signal = AbortSignal.any([args.signal, timeout])
    let text = ''
    try {
      text = (
        await describeMedia(interpreter, decoded.kind, decoded.media, args.conversationId, args.cwd, signal)
      ).trim()
    } catch {
      if (args.signal.aborted) break
      if (identity) recordFailure(key)
      continue
    }
    if (!text) {
      if (identity) recordFailure(key)
      continue
    }
    if (identity) describeFailures.delete(key)
    target.part.description = text
    target.part.descriptionModel = label
    described++
    if (target.message) touched.set(target.message.id, target.message)
  }

  for (const message of touched.values()) {
    const current = getChatMessage(args.conversationId, message.id)
    if (!current) continue
    const describedById = new Map(
      message.parts
        .filter((part): part is Extract<MessagePart, { type: 'file' }> => part.type === 'file')
        .map((part) => [part.id, part])
    )
    let changed = false
    const parts = current.parts.map((part) => {
      if (part.type !== 'file' || (part.kind !== 'audio' && part.kind !== 'video')) return part
      const entry = describedById.get(part.id)
      if (entry?.kind !== part.kind || part.artifactId !== entry.artifactId) return part
      if (!entry.description?.trim() || part.description?.trim()) return part
      changed = true
      return { ...part, description: entry.description, descriptionModel: entry.descriptionModel }
    })
    if (changed) updateChatMessageParts(args.conversationId, message.id, parts)
  }
  return { described, historyChanged: touched.size > 0 }
}
