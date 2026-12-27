import { existsSync, mkdtempSync, readdirSync, rmSync, symlinkSync, truncateSync, utimesSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { jsonSchema } from 'ai'
import { toolOutputImages, toolOutputText, type ToolOutput } from '../../src/shared/chat'
import { TOOL_IMAGE_CACHE_BUDGET_BYTES, TOOL_IMAGE_CACHE_TTL_MS } from '../../src/shared/memory-policy'

const testPaths = vi.hoisted(() => ({ userData: '' }))
const reclaimH = vi.hoisted(() => {
  const registered: Array<Record<string, unknown>> = []
  return {
    registered,
    registerReclaimable: vi.fn((resource: unknown) => {
      registered.push(resource as Record<string, unknown>)
    }),
    unregisterReclaimable: vi.fn(),
  }
})

vi.mock('electron', () => ({
  app: { getPath: () => testPaths.userData },
}))

vi.mock('../../src/main/performance/memory-reclaimer', () => ({
  registerReclaimable: reclaimH.registerReclaimable,
  unregisterReclaimable: reclaimH.unregisterReclaimable,
}))
import {
  chatToolOutputToAiSdkOutput,
  cleanupToolImages,
  clearEphemeralToolImages,
  codexContentItemsToChatToolOutput,
  copilotResultToChatToolOutput,
  disposeEphemeralToolImages,
  getEphemeralToolImage,
  getEphemeralToolImageCacheSnapshot,
  hasEphemeralToolImage,
  MAX_EPHEMERAL_IMAGE_BYTES,
  MAX_TOOL_IMAGES_PER_RESULT,
  mcpResultToChatToolOutput,
  mergeToolOutputImageDescriptions,
  modelOutputToChatToolOutput,
  releaseUnreferencedEphemeralToolImages,
  resolveEphemeralToolImage,
  sanitizeToolOutputForPersistence,
  stripToolOutputMetadata,
  toolOutputForPersistence,
  toolOutputToCodexContentItems,
  toolOutputToCursorResult,
  toolOutputToCopilotResult,
  toolOutputToMcpCallResult,
  viewedImageToolOutput,
} from '../../src/main/chat/tool-output'
import { toolImageFilePath, toolImageStoreDir } from '../../src/main/chat/tool-image-store'
import { adaptToolSetForModel, supportsChatToolImages } from '../../src/main/chat/tool-capabilities'

const IMAGE_DATA = 'aGVsbG8='
const IMAGE_URL = `data:image/png;base64,${IMAGE_DATA}`
const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 73, 72, 68, 82])

beforeEach(() => {
  testPaths.userData = mkdtempSync(path.join(os.tmpdir(), 'tool-image-cache-'))
})
afterEach(() => {
  clearEphemeralToolImages()
  if (testPaths.userData) rmSync(testPaths.userData, { recursive: true, force: true })
  testPaths.userData = ''
})

describe('image files a runtime showed its model (Codex view_image)', () => {
  let dir = ''
  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'viewed-image-'))
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  it('turns a real image file into an in-memory tool image named after the file', () => {
    const file = path.join(dir, 'calculator-crop.png')
    writeFileSync(file, PNG_BYTES)
    const output = viewedImageToolOutput(file)
    const [image] = toolOutputImages(output)
    expect(image).toMatchObject({ mediaType: 'image/png', byteSize: PNG_BYTES.length, name: 'calculator-crop.png' })
    expect(Buffer.from(getEphemeralToolImage(image)!.bytes)).toEqual(PNG_BYTES)
    expect(JSON.stringify(sanitizeToolOutputForPersistence(output))).not.toContain(PNG_BYTES.toString('base64'))
    expect(typeof output === 'object' && output.text).toContain(file)
  })

  it('shows only the path for anything that is not a readable image within the limit', () => {
    const text = path.join(dir, 'notes.png')
    writeFileSync(text, 'not an image, whatever the extension says')
    const huge = path.join(dir, 'huge.png')
    writeFileSync(huge, PNG_BYTES)
    // Sparse: the size check refuses it before reading any byte.
    truncateSync(huge, MAX_EPHEMERAL_IMAGE_BYTES + 1)
    for (const candidate of [text, huge, dir, path.join(dir, 'missing.png'), 'relative.png', undefined]) {
      const output = viewedImageToolOutput(candidate)
      expect(toolOutputImages(output)).toHaveLength(0)
      if (typeof candidate === 'string') expect(toolOutputText(output)).toContain(candidate)
    }
    expect(getEphemeralToolImageCacheSnapshot().entries).toBe(0)
  })
})

describe('host-owned multimodal tool output', () => {
  it('projects images and structured errors to Cursor without exposing persisted image bytes', () => {
    const output = mcpResultToChatToolOutput({
      content: [
        { type: 'text', text: 'preview' },
        { type: 'image', data: IMAGE_DATA, mimeType: 'image/png' },
      ],
      structuredContent: { status: 'failed' },
      isError: true,
    })
    const result = toolOutputToCursorResult(output)
    expect(result.content).toContainEqual({ type: 'image', data: IMAGE_DATA, mimeType: 'image/png' })
    expect(result.isError).toBe(true)
    expect(result.structuredContent).toEqual({ status: 'failed' })
    expect(JSON.stringify(output)).not.toContain(IMAGE_DATA)
    clearEphemeralToolImages()
    expect(toolOutputToCursorResult(output).content.every((part) => part.type === 'text')).toBe(true)
  })

  it('keeps MCP images as opaque refs while projecting files to the AI SDK', () => {
    const output = mcpResultToChatToolOutput({
      content: [
        { type: 'text', text: 'screenshot returned' },
        { type: 'image', data: IMAGE_DATA, mimeType: 'image/png' },
      ],
      structuredContent: { image_data: IMAGE_URL, status: 'ok' },
    })

    expect(output.text).toContain('screenshot returned')
    expect(output.text).toContain('Structured content:')
    expect(toolOutputImages(output)).toHaveLength(1)
    expect(JSON.stringify(output)).not.toContain(IMAGE_DATA)
    expect(JSON.stringify(output)).not.toContain(IMAGE_URL)

    const projected = chatToolOutputToAiSdkOutput(output)
    expect(projected).toMatchObject({ type: 'content' })
    const file = (projected as { type: 'content'; value: unknown[] }).value.find(
      (part) => (part as { type?: string }).type === 'file'
    ) as { data: { type: string; data: string }; mediaType: string }
    expect(file).toMatchObject({ mediaType: 'image/png', data: { type: 'data', data: IMAGE_DATA } })
  })

  it('strips canonical metadata only from the provider-facing clone', () => {
    const canonical = mcpResultToChatToolOutput({
      content: [{ type: 'image', data: IMAGE_DATA, mimeType: 'image/png' }],
    })
    const projected = chatToolOutputToAiSdkOutput(canonical, { dropImages: true })
    const providerOutput = stripToolOutputMetadata(projected)

    expect(toolOutputImages(modelOutputToChatToolOutput(projected))).toHaveLength(1)
    expect(toolOutputImages(modelOutputToChatToolOutput(providerOutput))).toHaveLength(0)
    expect(JSON.stringify(providerOutput)).not.toContain(IMAGE_DATA)
    expect(toolOutputImages(canonical)).toHaveLength(1)
  })

  it('round-trips images through Codex inputImage without making bytes persistable', () => {
    const output = mcpResultToChatToolOutput({
      content: [{ type: 'image', data: IMAGE_DATA, mimeType: 'image/png' }],
    })
    const items = toolOutputToCodexContentItems(output)
    expect(items).toEqual([
      { type: 'inputText', text: '(image output)' },
      { type: 'inputImage', imageUrl: IMAGE_URL },
    ])

    const roundTrip = codexContentItemsToChatToolOutput(items)
    expect(toolOutputImages(roundTrip)).toHaveLength(1)
    expect(toolOutputImages(roundTrip)[0]?.id).toBe(toolOutputImages(output)[0]?.id)
    expect(JSON.stringify(roundTrip)).not.toContain(IMAGE_DATA)
  })

  it('projects cached images as text for a Codex model without vision', () => {
    const output = mcpResultToChatToolOutput({
      content: [{ type: 'image', data: IMAGE_DATA, mimeType: 'image/png' }],
    })
    const items = toolOutputToCodexContentItems(output, { dropImages: true })
    expect(items).toEqual([
      { type: 'inputText', text: '(image output)' },
      { type: 'inputText', text: '[image omitted: the selected model does not accept images]' },
    ])
    expect(JSON.stringify(items)).not.toContain(IMAGE_DATA)
    expect(toolOutputImages(output)).toHaveLength(1)
  })

  it('projects images to Copilot binaryResultsForLlm and back to refs', () => {
    const output = mcpResultToChatToolOutput({
      content: [{ type: 'image', data: IMAGE_DATA, mimeType: 'image/png' }],
    })
    const result = toolOutputToCopilotResult(output)
    expect(result).toMatchObject({
      textResultForLlm: '(image output)',
      binaryResultsForLlm: [{ data: IMAGE_DATA, mimeType: 'image/png', type: 'image' }],
    })

    const roundTrip = copilotResultToChatToolOutput(result)
    expect(toolOutputImages(roundTrip)).toHaveLength(1)
    expect(toolOutputImages(roundTrip)[0]?.id).toBe(toolOutputImages(output)[0]?.id)
    expect(JSON.stringify(roundTrip)).not.toContain(IMAGE_DATA)
  })

  it('deduplicates cache bytes while keeping metadata on each reference', () => {
    const output = mcpResultToChatToolOutput({
      content: [{ type: 'image', data: IMAGE_DATA, mimeType: 'image/png' }],
    })
    const echoed = copilotResultToChatToolOutput({
      textResultForLlm: 'Screenshot echoed by Copilot.',
      binaryResultsForLlm: [{ data: IMAGE_DATA, mimeType: 'image/png', type: 'image', description: 'A screenshot' }],
    })

    expect(toolOutputImages(echoed)[0]?.id).toBe(toolOutputImages(output)[0]?.id)
    expect(toolOutputImages(echoed)[0]).toMatchObject({ description: 'A screenshot' })
    expect(toolOutputImages(output)[0]).not.toHaveProperty('description')
  })

  it('converts native AI SDK file content back to the safe state contract', () => {
    const output = modelOutputToChatToolOutput({
      type: 'content',
      value: [
        { type: 'text', text: 'native result' },
        { type: 'file', data: { type: 'data', data: IMAGE_DATA }, mediaType: 'image/png' },
      ],
    })
    expect(output).toMatchObject({ text: 'native result', images: [{ mediaType: 'image/png' }] })
    expect(JSON.stringify(output)).not.toContain(IMAGE_DATA)
  })

  it('keeps legacy bridge wrappers with textual content textual', () => {
    expect(modelOutputToChatToolOutput({ content: 'wrapped result' })).toBe('wrapped result')
    expect(modelOutputToChatToolOutput({ output: 'wrapped output' })).toBe('wrapped output')
  })

  it('accepts the Anthropic image-source shape emitted by an MCP bridge', () => {
    const output = mcpResultToChatToolOutput({
      content: [{ type: 'image', source: { type: 'base64', data: IMAGE_DATA, media_type: 'image/png' } }],
    })
    expect(toolOutputImages(output)).toHaveLength(1)
    expect(toolOutputImages(output)[0]).toMatchObject({ mediaType: 'image/png' })
    expect(JSON.stringify(output)).not.toContain(IMAGE_DATA)
  })

  it('treats a null structuredContent (Codex serializes an absent one so) as absent', () => {
    const output = mcpResultToChatToolOutput({
      content: [{ type: 'text', text: 'Screen: 1280 × 800' }],
      structuredContent: null,
    })
    expect(output).toEqual({ text: 'Screen: 1280 × 800' })
  })

  it('bounds MCP image retention and records omitted image blocks in text', () => {
    const output = mcpResultToChatToolOutput({
      content: Array.from({ length: MAX_TOOL_IMAGES_PER_RESULT + 2 }, () => ({
        type: 'image',
        data: IMAGE_DATA,
        mimeType: 'image/png',
      })),
    })

    expect(toolOutputImages(output)).toHaveLength(MAX_TOOL_IMAGES_PER_RESULT)
    expect(output.text).toContain(`[2 tool images omitted`)
  })

  it('rejects an oversized tool image before placing it in the ephemeral cache', () => {
    const output = mcpResultToChatToolOutput({
      content: [{ type: 'image', data: new Uint8Array(MAX_EPHEMERAL_IMAGE_BYTES + 1), mimeType: 'image/png' }],
    })

    expect(toolOutputImages(output)).toHaveLength(0)
    expect(output.text).toContain('[1 tool image omitted')
  })

  it('removes binary-looking text and structured data at the SQL boundary', () => {
    const safe = sanitizeToolOutputForPersistence({
      text: `prefix ${IMAGE_URL} ${'A'.repeat(300)} suffix`,
      images: [{ id: 'tool-image:test', mediaType: 'image/png' }],
      structuredContent: { blob: IMAGE_DATA, ok: true },
    })
    expect(JSON.stringify(safe)).not.toContain(IMAGE_DATA)
    expect(JSON.stringify(safe)).not.toContain(IMAGE_URL)
    expect(safe).toMatchObject({ images: [{ id: 'tool-image:test', mediaType: 'image/png' }] })
  })

  it('does not persist arbitrary image ids as if they were host-owned handles', () => {
    const safe = sanitizeToolOutputForPersistence({
      text: 'image',
      images: [{ id: IMAGE_URL, mediaType: 'image/png' }],
    })
    expect(safe).toMatchObject({ images: [{ id: 'tool-image:unavailable' }] })
    expect(JSON.stringify(safe)).not.toContain(IMAGE_DATA)
  })

  it('sanitizes untyped ledger values too, including raw strings and nested binary-looking data', async () => {
    const raw = 'B'.repeat(300)
    expect(toolOutputForPersistence(raw)).toBe('[binary content omitted]')
    expect(toolOutputForPersistence({ payload: raw, note: 'kept' })).toMatchObject({
      payload: '[binary content omitted]',
      note: 'kept',
    })
  })

  it('returns MCP image blocks only as an in-memory provider projection', () => {
    const output = mcpResultToChatToolOutput({
      content: [{ type: 'image', data: IMAGE_DATA, mimeType: 'image/png' }],
    })
    const result = toolOutputToMcpCallResult(output)
    expect(result).toEqual({
      content: [
        { type: 'text', text: '(image output)' },
        { type: 'image', data: IMAGE_DATA, mimeType: 'image/png' },
      ],
    })
  })

  it('adapts a child toolset when the child model lacks vision', async () => {
    expect(supportsChatToolImages({ modelVision: undefined })).toBe(true)
    expect(
      supportsChatToolImages({
        modelVision: undefined,
        unknownVision: 'unsupported',
        imageInterpreterConfigured: false,
      })
    ).toBe(true)
    expect(
      supportsChatToolImages({ modelVision: undefined, unknownVision: 'unsupported', imageInterpreterConfigured: true })
    ).toBe(false)
    expect(supportsChatToolImages({ modelVision: true, unknownVision: 'unsupported' })).toBe(true)
    expect(supportsChatToolImages({ modelVision: false })).toBe(false)
    expect(supportsChatToolImages({ modelVision: false, imageInterpreterConfigured: true })).toBe(false)
    expect(supportsChatToolImages({ modelVision: true, runtimeImageUnsupported: true })).toBe(false)
    const output = mcpResultToChatToolOutput({
      content: [{ type: 'image', data: IMAGE_DATA, mimeType: 'image/png' }],
    })
    const makeTool = () => ({
      inputSchema: jsonSchema({ type: 'object', properties: {} }),
      execute: async () => chatToolOutputToAiSdkOutput(output),
    })
    const optimistic = adaptToolSetForModel({
      tools: { screenshot: makeTool() },
      supportsImages: supportsChatToolImages({
        modelVision: undefined,
        unknownVision: 'unsupported',
        imageInterpreterConfigured: false,
      }),
      describeImage: async () => {
        throw new Error('unknown vision without an interpreter must preserve raw image output')
      },
    })
    const optimisticResult = await (
      optimistic.screenshot as { execute: (input: unknown, options: unknown) => Promise<unknown> }
    ).execute({}, {})
    expect(JSON.stringify(optimisticResult)).toContain(IMAGE_DATA)

    const safeUnknown = adaptToolSetForModel({
      tools: { screenshot: makeTool() },
      supportsImages: supportsChatToolImages({
        modelVision: undefined,
        unknownVision: 'unsupported',
        imageInterpreterConfigured: true,
      }),
      describeImage: async () => ({ text: 'unknown model screenshot description', model: 'vision-test' }),
    })
    const safeUnknownResult = await (
      safeUnknown.screenshot as { execute: (input: unknown, options: unknown) => Promise<unknown> }
    ).execute({}, {})
    expect(safeUnknownResult).toMatchObject({
      images: [{ description: 'unknown model screenshot description', descriptionModel: 'vision-test' }],
    })
    expect(JSON.stringify(safeUnknownResult)).not.toContain(IMAGE_DATA)

    const adapted = adaptToolSetForModel({
      tools: {
        screenshot: {
          inputSchema: jsonSchema({ type: 'object', properties: {} }),
          execute: async () => chatToolOutputToAiSdkOutput(output),
        },
      },
      supportsImages: false,
      describeImage: async () => ({ text: 'a screenshot described by the interpreter', model: 'vision-test' }),
    })
    const result = await (
      adapted.screenshot as { execute: (input: unknown, options: unknown) => Promise<unknown> }
    ).execute({}, {})
    expect(result).toMatchObject({ images: [{ description: 'a screenshot described by the interpreter' }] })
    const projected = await (
      adapted.screenshot as unknown as {
        toModelOutput: (options: { toolCallId: string; input: unknown; output: unknown }) => Promise<unknown>
      }
    ).toModelOutput({ toolCallId: 'screenshot-1', input: {}, output: result })
    expect(JSON.stringify(projected)).toContain('a screenshot described by the interpreter')
    expect(JSON.stringify(projected)).not.toContain(IMAGE_DATA)
  })

  it('bounds interpreter calls for one tool result and marks omitted images', async () => {
    const images = Array.from(
      { length: MAX_TOOL_IMAGES_PER_RESULT + 2 },
      () =>
        toolOutputImages(
          mcpResultToChatToolOutput({ content: [{ type: 'image', data: IMAGE_DATA, mimeType: 'image/png' }] })
        )[0]!
    )
    const output = { text: 'many screenshots', images }
    let active = 0
    let maxConcurrency = 0
    const describeImage = vi.fn(async () => {
      active++
      maxConcurrency = Math.max(maxConcurrency, active)
      await Promise.resolve()
      active--
      return { text: 'described', model: 'vision-test' }
    })
    const adapted = adaptToolSetForModel({
      tools: {
        screenshots: {
          inputSchema: jsonSchema({ type: 'object', properties: {} }),
          execute: async () => chatToolOutputToAiSdkOutput(output),
        },
      },
      supportsImages: false,
      describeImage,
    })

    const result = await (
      adapted.screenshots as { execute: (input: unknown, options: unknown) => Promise<unknown> }
    ).execute({}, {})

    expect(describeImage).toHaveBeenCalledTimes(MAX_TOOL_IMAGES_PER_RESULT)
    expect(maxConcurrency).toBe(1)
    const projected = await (
      adapted.screenshots as unknown as {
        toModelOutput: (options: { toolCallId: string; input: unknown; output: unknown }) => Promise<unknown>
      }
    ).toModelOutput({ toolCallId: 'screenshots-1', input: {}, output: result })
    expect(JSON.stringify(projected)).toContain(`[2 tool images omitted`)
  })

  it('propagates an interpreter abort through adapted execute while null preserves canonical output', async () => {
    const output = mcpResultToChatToolOutput({
      content: [{ type: 'image', data: IMAGE_DATA, mimeType: 'image/png' }],
    })
    const makeTool = () => ({
      inputSchema: jsonSchema({ type: 'object', properties: {} }),
      execute: async () => chatToolOutputToAiSdkOutput(output),
    })
    const abortController = new AbortController()
    const abortReason = new Error('Stop')
    const describeImage = vi.fn(
      () =>
        new Promise<never>((_, reject) => {
          abortController.signal.addEventListener('abort', () => reject(abortController.signal.reason), { once: true })
        })
    )
    const aborted = adaptToolSetForModel({
      tools: { screenshot: makeTool() },
      supportsImages: false,
      describeImage,
    })

    const pending = (aborted.screenshot as { execute: (input: unknown, options: unknown) => Promise<unknown> }).execute(
      {},
      { abortSignal: abortController.signal }
    )
    await vi.waitFor(() => expect(describeImage).toHaveBeenCalledOnce())
    abortController.abort(abortReason)
    await expect(pending).rejects.toBe(abortReason)

    const bestEffort = adaptToolSetForModel({
      tools: { screenshot: makeTool() },
      supportsImages: false,
      describeImage: async () => null,
    })
    const preserved = await (
      bestEffort.screenshot as { execute: (input: unknown, options: unknown) => Promise<unknown> }
    ).execute({}, {})
    expect(preserved).toEqual(output)
  })
})

describe('monotonic tool image description enrichment', () => {
  const image = (id: string) => ({ id, mediaType: 'image/png', byteSize: 10, name: 'shot.png' })
  const enriched = (): ToolOutput => ({
    text: 'Screenshot captured.',
    images: [
      {
        ...image('tool-image:same'),
        description: 'Terminal screenshot: ENOENT error on line 3.',
        descriptionModel: 'vision-model',
      },
    ],
  })

  it('copies only missing descriptions and preserves current output metadata', () => {
    const current: ToolOutput = {
      text: 'Screenshot AFTER retry: pipeline verde.',
      structuredContent: { status: 'ok', attempts: 2 },
      isError: true,
      images: [image('tool-image:same'), image('tool-image:second')],
    }
    const merged = mergeToolOutputImageDescriptions(current, enriched())
    expect(merged).not.toBe(current)
    expect(merged).toMatchObject({
      text: 'Screenshot AFTER retry: pipeline verde.',
      structuredContent: { status: 'ok', attempts: 2 },
      isError: true,
    })
    const images = toolOutputImages(merged)
    expect(images).toHaveLength(2)
    // Preserve current order and metadata; add only descriptions and their models.
    expect(images[0]).toEqual({
      id: 'tool-image:same',
      mediaType: 'image/png',
      byteSize: 10,
      name: 'shot.png',
      description: 'Terminal screenshot: ENOENT error on line 3.',
      descriptionModel: 'vision-model',
    })
    expect(images[1]).toEqual(image('tool-image:second'))
  })

  it('keeps current descriptions authoritative over snapshots', () => {
    const current: ToolOutput = {
      text: 'newer',
      images: [
        { ...image('tool-image:same'), description: 'description from a newer cycle', descriptionModel: 'other-model' },
      ],
    }
    expect(mergeToolOutputImageDescriptions(current, enriched())).toBe(current)
  })

  it('returns the same reference for missing IDs or images', () => {
    const differentId: ToolOutput = { text: 'x', images: [image('tool-image:other')] }
    expect(mergeToolOutputImageDescriptions(differentId, enriched())).toBe(differentId)
    expect(mergeToolOutputImageDescriptions('plain text', enriched())).toBe('plain text')
    const plain: ToolOutput = { text: 'x' }
    expect(mergeToolOutputImageDescriptions(plain, enriched())).toBe(plain)
    expect(mergeToolOutputImageDescriptions(undefined, enriched())).toBeUndefined()
    expect(mergeToolOutputImageDescriptions(differentId, 'plain text')).toBe(differentId)
  })
})

describe('raw tool-image cache reads and reclamation', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    reclaimH.registered.length = 0
    reclaimH.unregisterReclaimable.mockClear()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('projects base64 only at the provider boundary', () => {
    const output = mcpResultToChatToolOutput({
      content: [{ type: 'image', data: IMAGE_DATA, mimeType: 'image/png' }],
    })
    const image = toolOutputImages(output)[0]!

    const raw = getEphemeralToolImage(image)
    expect(raw).not.toBeNull()
    expect(raw).not.toHaveProperty('data')
    expect(raw!.bytes).toEqual(new Uint8Array(Buffer.from(IMAGE_DATA, 'base64')))
    expect(raw!.byteSize).toBe(5)
    expect(hasEphemeralToolImage(image)).toBe(true)
    expect(hasEphemeralToolImage({ id: 'tool-image:nonexistent' })).toBe(false)

    // Provider adapters must explicitly project base64.
    const projected = resolveEphemeralToolImage(image)
    expect(projected?.data).toBe(IMAGE_DATA)
  })

  it('registers reclaimable cache resources only while entries exist and reports zero RAM bytes', () => {
    expect(reclaimH.registered).toHaveLength(0)
    const output = mcpResultToChatToolOutput({ content: [{ type: 'image', data: IMAGE_DATA, mimeType: 'image/png' }] })
    const image = toolOutputImages(output)[0]!
    expect(reclaimH.registered).toHaveLength(1)
    const resource = reclaimH.registered[0]!
    expect(resource).toMatchObject({
      key: 'tool-image-cache',
      kind: 'cache',
      coldTtlMs: TOOL_IMAGE_CACHE_TTL_MS,
      priority: 10,
    })
    expect((resource.estimatedBytes as () => number)()).toBe(0)
    expect((resource.protection as () => { protected: boolean; reasons: string[] })()).toEqual({
      protected: false,
      reasons: [],
    })
    const filePath = toolImageFilePath(image.id)!
    expect(existsSync(filePath)).toBe(true)

    clearEphemeralToolImages()
    expect(existsSync(filePath)).toBe(false)
    expect(reclaimH.unregisterReclaimable).toHaveBeenCalledWith('tool-image-cache')
  })

  it('retains cached images on disk for 24 hours and evicts expired entries without reads', () => {
    expect(TOOL_IMAGE_CACHE_TTL_MS).toBe(24 * 60 * 60_000)
    expect(TOOL_IMAGE_CACHE_BUDGET_BYTES).toBe(256 * 1024 * 1024)
    const output = mcpResultToChatToolOutput({ content: [{ type: 'image', data: IMAGE_DATA, mimeType: 'image/png' }] })
    const image = toolOutputImages(output)[0]!
    const filePath = toolImageFilePath(image.id)!
    const resource = reclaimH.registered[0]!
    expect(getEphemeralToolImageCacheSnapshot()).toEqual({ entries: 1, bytes: 5 })
    expect(existsSync(filePath)).toBe(true)

    vi.advanceTimersByTime(TOOL_IMAGE_CACHE_TTL_MS - 1_000)
    ;(resource.evict as (mode?: string) => void)()
    expect(getEphemeralToolImageCacheSnapshot()).toEqual({ entries: 1, bytes: 5 })
    expect(existsSync(filePath)).toBe(true)

    vi.advanceTimersByTime(1_001)
    ;(resource.evict as (mode?: string) => void)()
    expect(getEphemeralToolImageCacheSnapshot()).toEqual({ entries: 0, bytes: 0 })
    expect(existsSync(filePath)).toBe(false)
  })

  it('keeps unexpired disk-backed images across hard RAM pressure', () => {
    const chunk = Buffer.alloc(512 * 1024)
    for (let i = 0; i < 40; i++) {
      chunk.fill(i & 0xff)
      mcpResultToChatToolOutput({
        content: [{ type: 'image', data: chunk.toString('base64'), mimeType: 'image/png' }],
      })
    }
    const before = getEphemeralToolImageCacheSnapshot()
    expect(before.entries).toBe(40)

    ;(reclaimH.registered[0]!.evict as (mode?: string) => void)('hard')
    expect(getEphemeralToolImageCacheSnapshot()).toEqual(before)
  })

  it('survives app restart within 24 hours and expires on cold lookup after 24 hours', () => {
    const output = mcpResultToChatToolOutput({ content: [{ type: 'image', data: IMAGE_DATA, mimeType: 'image/png' }] })
    const image = toolOutputImages(output)[0]!
    const filePath = toolImageFilePath(image.id)!
    expect(existsSync(filePath)).toBe(true)

    // Simulate process restart: drop in-memory index while preserving disk files.
    disposeEphemeralToolImages()
    expect(getEphemeralToolImageCacheSnapshot()).toEqual({ entries: 0, bytes: 0 })

    expect(hasEphemeralToolImage(image)).toBe(true)
    const recovered = getEphemeralToolImage(image)
    expect(recovered).not.toBeNull()
    expect(recovered!.bytes).toEqual(new Uint8Array(Buffer.from(IMAGE_DATA, 'base64')))
    expect(recovered!.mediaType).toBe('image/png')

    // After 24h without access, a cold lookup after restart expires and deletes the disk file.
    disposeEphemeralToolImages()
    vi.advanceTimersByTime(TOOL_IMAGE_CACHE_TTL_MS + 5_000)
    expect(hasEphemeralToolImage(image)).toBe(false)
    expect(getEphemeralToolImage(image)).toBeNull()
    expect(existsSync(filePath)).toBe(false)
  })

  it('deletes unreferenced disk files even after restart and refuses symlinks', () => {
    const output = mcpResultToChatToolOutput({ content: [{ type: 'image', data: IMAGE_DATA, mimeType: 'image/png' }] })
    const image = toolOutputImages(output)[0]!
    const filePath = toolImageFilePath(image.id)!
    disposeEphemeralToolImages()

    releaseUnreferencedEphemeralToolImages([image.id], new Set())
    expect(existsSync(filePath)).toBe(false)
    expect(getEphemeralToolImage(image)).toBeNull()

    const outside = path.join(testPaths.userData, 'secret.txt')
    writeFileSync(outside, 'secret')
    symlinkSync(outside, filePath)
    expect(hasEphemeralToolImage(image)).toBe(false)
    expect(getEphemeralToolImage(image)).toBeNull()
    expect(existsSync(outside)).toBe(true)
  })

  it('cleanupToolImages prunes expired files and stale temps while leaving recent and foreign files untouched', async () => {
    vi.useRealTimers()
    const freshOut = mcpResultToChatToolOutput({ content: [{ type: 'image', data: 'ZnJlc2g=', mimeType: 'image/png' }] })
    const staleOut = mcpResultToChatToolOutput({ content: [{ type: 'image', data: 'c3RhbGU=', mimeType: 'image/png' }] })
    const freshImage = toolOutputImages(freshOut)[0]!
    const staleImage = toolOutputImages(staleOut)[0]!
    const freshPath = toolImageFilePath(freshImage.id)!
    const stalePath = toolImageFilePath(staleImage.id)!
    const dir = toolImageStoreDir()

    const now = Date.now()
    const expiredSec = (now - TOOL_IMAGE_CACHE_TTL_MS - 10_000) / 1000
    const staleTemp = path.join(dir, '.img_orphan.0123456789abcdef.tmp')
    const foreignFile = path.join(dir, 'keep.txt')
    writeFileSync(staleTemp, 'partial')
    writeFileSync(foreignFile, 'foreign')
    utimesSync(stalePath, expiredSec, expiredSec)
    utimesSync(staleTemp, (now - 2 * 60 * 60 * 1000) / 1000, (now - 2 * 60 * 60 * 1000) / 1000)

    // Simulate restart before startup cleanup runs.
    disposeEphemeralToolImages()
    await cleanupToolImages(now)

    expect(existsSync(freshPath)).toBe(true)
    expect(existsSync(stalePath)).toBe(false)
    expect(existsSync(staleTemp)).toBe(false)
    expect(existsSync(foreignFile)).toBe(true)
    expect(readdirSync(dir).sort()).toEqual([path.basename(freshPath), 'keep.txt'].sort())
  })
})
