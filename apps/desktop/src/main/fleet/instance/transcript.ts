import { randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import {
  FLEET_TOOL_OUTPUT_MAX,
  FLEET_TODO_LIMITS,
  FLEET_COMPACTION_SUMMARY_MAX,
  FLEET_REASONING_TEXT_MAX,
  compareFleetTranscriptItems,
  fleetTranscriptItemSchema,
  type FleetTranscriptItem,
  type FleetTranscriptPage,
  type FleetQuestion,
  type FleetImageRef,
  type FleetFileRef,
  type FleetTodo,
  type FleetTranscriptTask,
  FLEET_DELEGATION_LIMITS,
} from '@maestrly/bot-fleet-protocol'
import {
  chatQuestionsFromInput,
  chatTodosFromInput,
  type ChatMessage,
  type ChatQuestion,
  type MessagePart,
} from '../../../shared/chat'
import { expandGenUiPreviews, genUiPreviewsOf } from '../../../shared/genui-widget'
import { isRefusedMaestroQuestion } from '../../../shared/maestro-decisions'
import { interleaveConsumedSteering } from '../../../shared/steering-timeline'
import type { PermissionRequest } from '../../chat/permission'
import {
  appendSettledLog,
  promptForInput,
  readSettledLog,
  rewriteSettledLog,
  settledLog,
  type QueuedInput,
} from './queue'
import { imageId } from './images'
import { publishedFileRefs } from './attachment-files'
import { fleetImageMediaTypeSchema } from '@maestrly/bot-fleet-protocol'

const at = (time: number): string => new Date(time).toISOString()
const textOf = (value: unknown): string => (typeof value === 'string' ? value : (JSON.stringify(value) ?? ''))
const TOOL_OUTPUT_KEYS = new Set(['text', 'images', 'media', 'structuredContent', 'isError'])
/** A chat tool output envelope sends its text only: its images travel as refs, and their ids are internal. */
export const toolOutputTextOf = (value: unknown): string =>
  value !== null &&
  typeof value === 'object' &&
  typeof (value as { text?: unknown }).text === 'string' &&
  Object.keys(value).every((key) => TOOL_OUTPUT_KEYS.has(key))
    ? (value as { text: string }).text
    : textOf(value)
const short = (value: string, max: number): string => value.slice(0, max)
export function fleetQuestions(questions: ChatQuestion[]): FleetQuestion[] {
  return questions.map((question) => ({
    question: question.question,
    header: question.header || null,
    options: question.options.map((option) => ({ label: option.label, description: option.description ?? null })),
    multiSelect: !!question.multiSelect,
  }))
}
/** A todo_write list within the protocol limits: an item over them would drop the whole tool item from the page. */
function fleetTodos(input: unknown): FleetTodo[] {
  return chatTodosFromInput(input)
    .filter((todo) => todo.content)
    .slice(0, FLEET_TODO_LIMITS.itemsMax)
    .map((todo) => ({ content: short(todo.content, FLEET_TODO_LIMITS.contentMax), status: todo.status }))
}
export function toolTarget(input: unknown): string | null {
  if (!input || typeof input !== 'object') return null
  const value = input as Record<string, unknown>
  const url = value.url
  if (typeof url === 'string') {
    try {
      const parsed = new URL(url)
      return short(parsed.host + parsed.pathname, 80)
    } catch {
      return short(url, 80)
    }
  }
  for (const key of ['path', 'filePath', 'command', 'cmd'])
    if (typeof value[key] === 'string') return short(value[key], 80)
  if (typeof value.x === 'number' && typeof value.y === 'number') return `(${value.x}, ${value.y})`
  if (
    typeof value.fromX === 'number' &&
    typeof value.fromY === 'number' &&
    typeof value.toX === 'number' &&
    typeof value.toY === 'number'
  )
    return `(${value.fromX}, ${value.fromY}) → (${value.toX}, ${value.toY})`
  if (typeof value.keys === 'string') return short(value.keys, 80)
  // Routine tools: after the concrete targets above, so tools that also take a title keep showing those.
  if (typeof value.title === 'string') return short(value.title, 80)
  if (typeof value.text === 'string') return short(value.text, 40)
  return null
}
/** A permission preview is what the owner approves, so it travels whole up to a bound that says what it left out. */
const PERMISSION_PREVIEW_MAX = 8_000
function permissionPreviewTarget(preview: string): string {
  if (preview.length <= PERMISSION_PREVIEW_MAX) return preview
  return `${preview.slice(0, PERMISSION_PREVIEW_MAX)}\n… (${preview.length - PERMISSION_PREVIEW_MAX} more characters)`
}
export function permissionTool(
  request: Pick<PermissionRequest, 'action' | 'resources' | 'toolName' | 'toolCallId' | 'preview'>,
  messages: ChatMessage[]
): { name: string; target: string | null } | null {
  const name = request.toolName || (request.action === 'bash' ? 'bash' : null)
  if (!name) return null
  if (request.preview) return { name, target: permissionPreviewTarget(request.preview) }
  const call = request.toolCallId
    ? messages
        .flatMap((message) => message.parts)
        .find((part) => part.type === 'tool' && part.toolCallId === request.toolCallId)
    : undefined
  const target = call?.type === 'tool' ? toolTarget(call.input) : null
  const resource = request.resources.find((value) => value && value !== '*' && value !== name)
  return { name, target: target ?? (resource ? toolTarget({ command: resource }) : null) }
}
function peerOutput(output: unknown): { delivered?: boolean; name?: string; thread?: string } {
  if (typeof output === 'string') {
    try {
      return peerOutput(JSON.parse(output))
    } catch {
      return {}
    }
  }
  if (!output || typeof output !== 'object') return {}
  const value = output as Record<string, unknown>
  if (typeof value.delivered === 'boolean')
    return {
      delivered: value.delivered,
      name: typeof value.name === 'string' ? value.name : undefined,
      // The thread it went to (`peer-conversations`), which goes on in a conversation of its own.
      thread: typeof value.thread === 'string' && /^[A-Za-z0-9-]{1,80}$/.test(value.thread) ? value.thread : undefined,
    }
  if (typeof value.text === 'string') return peerOutput(value.text)
  return {}
}
const sharesImages = (input: unknown): boolean =>
  input !== null && typeof input === 'object' && (input as { share?: unknown }).share === true
/** A task's title: the first line of the prompt the bot gave it. */
function taskTitle(input: unknown): string | null {
  const prompt = (input as { prompt?: unknown } | null)?.prompt
  if (typeof prompt !== 'string') return null
  const line = prompt.split('\n').find((entry) => entry.trim())
  return line ? short(line.trim(), 80) : null
}
/** What the owner sees of a `task` call: the agent, the prompt, the model that runs it and what it does now. */
function fleetTask(part: Extract<MessagePart, { type: 'tool' }>): FleetTranscriptTask | undefined {
  const input = part.input as { agent?: unknown; prompt?: unknown } | null
  if (!input || typeof input.prompt !== 'string') return undefined
  const sub = 'sub' in part.state ? part.state.sub : undefined
  const effective = sub?.profile?.effective
  const phase = sub?.phase
  return {
    agent: typeof input.agent === 'string' ? short(input.agent, 80) : '',
    prompt: short(input.prompt, FLEET_DELEGATION_LIMITS.taskPromptMax),
    model: effective ? short(effective.modelId, 200) : null,
    ...(sub?.profile?.delegation ? { delegation: sub.profile.delegation } : {}),
    activity: part.state.status === 'running' && phase && phase !== 'model-started' ? short(phase, 200) : null,
  }
}
function toolItem(
  message: ChatMessage,
  part: Extract<MessagePart, { type: 'tool' }>,
  index: number,
  images: FleetImageRef[]
): FleetTranscriptItem {
  const status = part.state.status
  // Only a streaming message updates its tools: one still open after the message ended will never finish here
  // (an app restart, a background process whose end never arrived).
  const leftOpen =
    (!!message.finishReason || !!message.error) &&
    (status === 'running' || status === 'pending' || status === 'awaiting-permission')
  const interrupted =
    leftOpen ||
    (message.finishReason === 'aborted' && status !== 'completed') ||
    (status === 'error' && part.state.error === 'Aborted')
  const output =
    status === 'error'
      ? part.state.error
      : status === 'denied'
        ? part.state.reason
        : status === 'completed' || status === 'running'
          ? toolOutputTextOf(part.state.output ?? '')
          : ''
  let routineTitle: string | null = null
  if (part.toolName.startsWith('bot_routines_') && output) {
    try {
      const result: unknown = JSON.parse(output)
      if (result && typeof result === 'object' && 'title' in result && typeof result.title === 'string')
        routineTitle = short(result.title, 80)
    } catch {}
  }
  const files = status === 'completed' ? publishedFileRefs(part.toolName, output ?? '') : undefined
  return {
    kind: 'tool',
    id: `${message.id}:${index}`,
    at: at(message.createdAt),
    name: part.toolName,
    target: part.toolName === 'task' ? taskTitle(part.input) : (toolTarget(part.input) ?? routineTitle),
    state: interrupted
      ? 'interrupted'
      : status === 'completed'
        ? 'done'
        : status === 'error' || status === 'denied'
          ? 'error'
          : 'running',
    output: output ? short(output, FLEET_TOOL_OUTPUT_MAX) : null,
    images,
    // The owner sees a tool's images in the conversation only when the bot asked to share them (`share: true`).
    ...(images.length ? { shared: sharesImages(part.input) } : {}),
    ...(files ? { files } : {}),
    ...(part.toolName === 'todo_write' ? { todos: fleetTodos(part.input) } : {}),
    ...taskField(part),
  }
}
function taskField(part: Extract<MessagePart, { type: 'tool' }>): { task?: FleetTranscriptTask } {
  if (part.toolName !== 'task') return {}
  const task = fleetTask(part)
  return task ? { task } : {}
}
function ownerImageRefs(message: ChatMessage): FleetImageRef[] {
  return message.parts
    .filter(
      (entry): entry is Extract<MessagePart, { type: 'file' }> =>
        entry.type === 'file' &&
        entry.kind === 'image' &&
        !!entry.artifactId &&
        fleetImageMediaTypeSchema.safeParse(entry.mediaType).success
    )
    .slice(0, 8)
    .map((entry) => ({
      id: imageId('a', message.id, entry.id),
      mediaType: entry.mediaType as FleetImageRef['mediaType'],
      byteSize: entry.byteSize ?? null,
      name: entry.name,
    }))
}
function ownerFileRefs(message: ChatMessage): FleetFileRef[] {
  return message.parts
    .flatMap((entry): FleetFileRef[] => {
      // Hidden parts (memory recall, referenced context) are for the model, not attachments of the owner.
      if (entry.type !== 'file' || entry.hidden) return []
      if (entry.kind === 'pdf' && entry.artifactId && entry.byteSize !== undefined)
        return [
          {
            id: imageId('a', message.id, entry.id),
            name: entry.name,
            mediaType: 'application/pdf',
            byteSize: entry.byteSize,
          },
        ]
      if ((entry.kind === 'audio' || entry.kind === 'video') && entry.artifactId && entry.byteSize !== undefined)
        return [
          {
            id: imageId('a', message.id, entry.id),
            name: entry.name,
            mediaType: entry.mediaType,
            byteSize: entry.byteSize,
          },
        ]
      if (entry.kind === 'text')
        return [
          {
            id: imageId('a', message.id, entry.id),
            name: entry.name,
            mediaType: 'text/plain',
            byteSize: Buffer.byteLength(entry.data ?? '', 'utf8'),
          },
        ]
      return []
    })
    .slice(0, 8)
}
/** The queued inputs a projection links native user messages to. */
export interface TranscriptInputs {
  /** The input whose native user message this is. */
  forMessage(messageId: string): QueuedInput | undefined
  /** Started inputs whose native message is not known yet, in queue order: matched by text and time. */
  unmapped: QueuedInput[]
}
export function transcriptInputs(inputs: QueuedInput[]): TranscriptInputs {
  const byMessage = new Map(inputs.filter((item) => item.nativeMessageId).map((item) => [item.nativeMessageId, item]))
  return {
    forMessage: (messageId) => byMessage.get(messageId),
    unmapped: inputs.filter((item) => item.started && !item.nativeMessageId),
  }
}
/** A transcript item and the chat message it comes from. */
export interface ProjectedItem {
  messageId: string
  item: FleetTranscriptItem
}
export function projectChatMessages(
  messages: ChatMessage[],
  inputs: QueuedInput[] | TranscriptInputs = [],
  toolImages: (part: Extract<MessagePart, { type: 'tool' }>) => FleetImageRef[] = () => []
): FleetTranscriptItem[] {
  return projectMessages(messages, Array.isArray(inputs) ? transcriptInputs(inputs) : inputs, toolImages).map(
    (entry) => entry.item
  )
}
/**
 * The transcript items of chat messages, each with its message. Any run of messages projects the same items as it
 * does within the whole conversation: an item depends on its own message, and on the queue for a user message.
 */
export function projectMessages(
  messages: ChatMessage[],
  inputs: TranscriptInputs,
  toolImages: (part: Extract<MessagePart, { type: 'tool' }>) => FleetImageRef[] = () => []
): ProjectedItem[] {
  const claimed = new Set<string>()
  const projected: ProjectedItem[] = []
  const visible = messages.filter((message) => !message.internal)
  const entries = interleaveConsumedSteering(visible)
  const hasSplit = entries.some((entry) => entry.kind === 'assistant-slice')
  let previousTime = -Infinity
  let minSubsequentTime = -Infinity
  for (const entry of entries) {
    const message = entry.message
    const parts = entry.kind === 'assistant-slice' ? entry.parts : message.parts
    const partOffset = entry.kind === 'assistant-slice' ? entry.partOffset : 0
    const isTail = entry.kind === 'assistant-slice' ? entry.isTail : true
    const needsSplitBump =
      hasSplit && ((entry.kind === 'assistant-slice' && entry.sliceIndex > 0) || message.steering?.status === 'consumed')
    const entryTime = needsSplitBump
      ? Math.max(message.createdAt, previousTime + 1, minSubsequentTime)
      : Math.max(message.createdAt, minSubsequentTime)
    previousTime = Math.max(previousTime, entryTime)
    if (entry.kind === 'assistant-slice' && entry.sliceIndex > 0) {
      minSubsequentTime = Math.max(minSubsequentTime, entryTime + 1)
    }
    const timedMessage = entryTime === message.createdAt ? message : { ...message, createdAt: entryTime }
    const items: FleetTranscriptItem[] = []
    const nativeText = parts
      .filter((part) => part.type === 'text')
      .map((part) => part.text)
      .join('')
    const linked =
      message.role === 'user'
        ? (inputs.forMessage(message.id) ??
          inputs.unmapped.find(
            (item) =>
              !claimed.has(item.id) &&
              message.createdAt >= Date.parse(item.at) - 1_000 &&
              nativeText === promptForInput(item.input)
          ))
        : undefined
    if (linked) claimed.add(linked.id)
    // An answer shows an interface it previewed by naming the preview: readers get the block with its HTML.
    const previews = message.role === 'assistant' ? genUiPreviewsOf(message.parts) : null
    for (const [offset, part] of parts.entries()) {
      const index = partOffset + offset
      const id = linked && index === 0 ? linked.itemId : `${message.id}:${index}`
      const time = at(entryTime)
      if (part.type === 'reasoning') {
        // Readers that did not ask for reasoning never get these items (`transcript-reasoning`).
        if (message.role === 'assistant' && part.text.trim())
          items.push({
            kind: 'reasoning',
            id,
            at: time,
            text: short(part.text, FLEET_REASONING_TEXT_MAX),
            truncated: part.text.length > FLEET_REASONING_TEXT_MAX,
            streaming: isTail && !message.finishReason && !message.error,
          })
        continue
      }
      if (part.type === 'compaction') {
        const runtime = part.strategy?.endsWith('-native') === true
        items.push({
          kind: 'compaction',
          id: `${message.id}:${index}`,
          at: time,
          origin: runtime ? 'runtime' : (part.origin ?? 'immediate'),
          summary: runtime ? null : part.text.slice(0, FLEET_COMPACTION_SUMMARY_MAX),
          truncated: !runtime && part.text.length > FLEET_COMPACTION_SUMMARY_MAX,
        })
      } else if (part.type === 'text') {
        if (message.role === 'user') {
          if (!part.text && !linked && !ownerImageRefs(message).length && !ownerFileRefs(message).length) continue
          items.push({
            kind: 'user',
            id,
            at: time,
            text: linked?.input.text ?? part.text,
            source: linked?.input.source ?? 'owner',
            routine: linked?.input.routine,
            peer: linked?.input.peer,
            queued: false,
            memories: (message.memoryContext?.sources ?? [])
              .filter((source) => source.kind === 'local')
              .slice(0, 10)
              .map((source) => ({ id: source.id, title: source.title })),
            images: ownerImageRefs(message),
            files: ownerFileRefs(message),
          })
        } else if (message.role === 'assistant') {
          items.push({
            kind: 'assistant',
            id,
            at: time,
            text: previews ? expandGenUiPreviews(part.text, previews) : part.text,
            streaming: isTail && !message.finishReason && !message.error,
          })
        }
      } else if (part.type === 'tool' && message.role === 'assistant') {
        if (part.toolName === 'ask_question') {
          const questions = chatQuestionsFromInput(part.input)
          // A call rejected for malformed input, or refused while a swarm runs, asked nothing: no card for it.
          if (questions.length > 0 && !isRefusedMaestroQuestion(part))
            items.push({
              kind: 'question',
              id,
              at: time,
              toolCallId: part.toolCallId,
              questions: fleetQuestions(questions),
              state:
                part.state.status === 'completed'
                  ? 'answered'
                  : part.state.status === 'denied'
                    ? 'dismissed'
                    : 'pending',
              answers: null,
            })
        } else if (part.toolName === 'request_owner_help') {
          // The help store supplies this item with its own stable id and resolution state.
        } else if (part.toolName === 'bot_peers_send') {
          const input = part.input as { to?: string; text?: string; name?: string }
          const result = peerOutput(part.state.status === 'completed' ? part.state.output : undefined)
          if (input?.to && input?.text)
            items.push({
              kind: 'peer_out',
              id,
              at: time,
              to: { botId: input.to, name: result.name ?? input.name ?? input.to },
              text: input.text,
              delivered: result.delivered === true,
              ...(result.thread ? { thread: { id: result.thread } } : {}),
            })
        } else items.push(toolItem(timedMessage, part, index, toolImages(part)))
      } else if (
        part.type === 'generated-image' &&
        message.role === 'assistant' &&
        fleetImageMediaTypeSchema.safeParse(part.mediaType).success
      ) {
        const previous = [...items]
          .reverse()
          .find((entry) => entry.kind === 'tool' && entry.id.startsWith(message.id + ':'))
        if (previous?.kind === 'tool' && previous.images.length < 8) {
          previous.images.push({
            id: imageId('g', message.id, part.id),
            mediaType: part.mediaType as FleetImageRef['mediaType'],
            byteSize: part.byteSize ?? null,
            name: part.name,
          })
          // A generated image is meant for the owner, whatever the tool before it did.
          previous.shared = true
        }
      }
    }
    if (message.role === 'user' && !parts.some((part) => part.type === 'text')) {
      const images = ownerImageRefs(message)
      const files = ownerFileRefs(message)
      if (images.length || files.length)
        items.push({
          kind: 'user',
          id: linked?.itemId ?? `${message.id}:0`,
          at: at(entryTime),
          text: linked?.input.text ?? '',
          source: linked?.input.source ?? 'owner',
          routine: linked?.input.routine,
          peer: linked?.input.peer,
          queued: false,
          memories: (message.memoryContext?.sources ?? [])
            .filter((source) => source.kind === 'local')
            .slice(0, 10)
            .map((source) => ({ id: source.id, title: source.title })),
          images,
          files,
        })
    }
    for (const item of items) projected.push({ messageId: message.id, item })
  }
  return projected.filter((entry) => fleetTranscriptItemSchema.safeParse(entry.item).success)
}
export function transcriptPage(items: FleetTranscriptItem[], before?: string | null, limit = 200): FleetTranscriptPage {
  const sorted = [...items].sort(compareFleetTranscriptItems)
  const boundary = before ? sorted.findIndex((item) => item.id === before) : sorted.length
  const end = boundary < 0 ? sorted.length : boundary
  const start = Math.max(0, end - Math.max(1, Math.min(500, limit)))
  return { items: sorted.slice(start, end), before: start ? sorted[start].id : null }
}

/** An interaction that was answered or resolved, or a system note: its item does not change any more. */
const settledExtra = (item: FleetTranscriptItem) => !('state' in item) || item.state !== 'pending'

/**
 * The transcript items a bot's conversation does not hold: system notes and interactions. Those that settled live in
 * the settled log, so that the file each change rewrites holds only the pending ones, however many a bot recorded.
 */
export class InstanceTranscriptExtras {
  /** Settled items, in the order they first settled: the settled log. */
  private settled: FleetTranscriptItem[] = []
  /** Pending items: the file. */
  private pending: FleetTranscriptItem[] = []
  /** The tool calls of the native questions an interaction item stands for, rebuilt after a change. */
  private questions: Set<string> | null = null
  private writeTail: Promise<void> = Promise.resolve()
  constructor(
    private readonly file: string,
    private readonly onUpsert: (item: FleetTranscriptItem) => void
  ) {}
  async load(): Promise<void> {
    const settled = await readSettledLog(settledLog(this.file), (value) => fleetTranscriptItemSchema.parse(value))
    let items: FleetTranscriptItem[] = []
    try {
      const data: unknown = JSON.parse(await fs.readFile(this.file, 'utf8'))
      if (!Array.isArray(data)) throw new Error('Invalid instance transcript extras')
      items = data.map((item) => fleetTranscriptItemSchema.parse(item))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    // The file is rewritten after the log: an item in both is as the file has it.
    for (const item of items) settled.delete(item.id)
    this.settled = [...settled.values()]
    this.pending = items
    this.questions = null
    // A file from before the log still holds settled items: they move now, or with the next change.
    const done = items.filter(settledExtra)
    if (done.length) {
      this.pending = items.filter((item) => !settledExtra(item))
      this.settled.push(...done)
      await this.write(done, true).catch(() => undefined)
    }
  }
  list(): FleetTranscriptItem[] {
    return [...this.settled, ...this.pending]
  }
  /** Native questions an interaction item stands for: the interaction item is the one shown. */
  questionToolCallIds(): ReadonlySet<string> {
    this.questions ??= new Set(this.list().flatMap((item) => (item.kind === 'question' ? [item.toolCallId] : [])))
    return this.questions
  }
  /** Resolves once every write started so far has finished. */
  async idle(): Promise<void> {
    await this.writeTail
  }
  /** Logs settled items, then rewrites the file of pending ones when it changed. */
  private write(logged: FleetTranscriptItem[], rewrite: boolean): Promise<void> {
    const contents = rewrite ? JSON.stringify(this.pending) : null
    const write = this.writeTail.then(async () => {
      await appendSettledLog(settledLog(this.file), logged)
      if (contents !== null) await this.writePending(contents)
    })
    this.writeTail = write.catch(() => undefined)
    return write
  }
  private async writePending(contents: string): Promise<void> {
    await fs.mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 })
    const temporary = this.file + '.' + randomUUID() + '.tmp'
    try {
      await fs.writeFile(temporary, contents, { mode: 0o600 })
      await fs.rename(temporary, this.file)
    } finally {
      await fs.rm(temporary, { force: true }).catch(() => undefined)
    }
  }
  /**
   * Removes the items from `time` on, and those that stand in a removed message's place: a conversation cut there for an
   * edit no longer holds what came after the cut, so its notes and interactions leave too. A question takes the id and
   * time of its tool call's message, which may be stamped before the cut. The log and the file are written again without
   * them; returns how many left.
   */
  async pruneFrom(time: number, removedMessageIds: ReadonlySet<string> = new Set()): Promise<number> {
    const keep = (item: FleetTranscriptItem) =>
      Date.parse(item.at) < time && !removedMessageIds.has(item.id.slice(0, item.id.lastIndexOf(':')))
    const settled = this.settled.filter(keep)
    const pending = this.pending.filter(keep)
    const removed = this.settled.length - settled.length + (this.pending.length - pending.length)
    if (!removed) return 0
    this.settled = settled
    this.pending = pending
    this.questions = null
    const contents = JSON.stringify(pending)
    const write = this.writeTail.then(async () => {
      await rewriteSettledLog(settledLog(this.file), settled)
      await this.writePending(contents)
    })
    this.writeTail = write.catch(() => undefined)
    await write
    return removed
  }
  async upsert(item: FleetTranscriptItem): Promise<void> {
    const valid = fleetTranscriptItemSchema.parse(item)
    const wasPending = this.pending.findIndex((existing) => existing.id === valid.id)
    const wasSettled = this.settled.findIndex((existing) => existing.id === valid.id)
    const done = settledExtra(valid)
    if (done) {
      if (wasSettled < 0) this.settled.push(valid)
      else this.settled[wasSettled] = valid
      if (wasPending >= 0) this.pending.splice(wasPending, 1)
    } else {
      if (wasSettled >= 0) this.settled.splice(wasSettled, 1)
      if (wasPending < 0) this.pending.push(valid)
      else this.pending[wasPending] = valid
    }
    this.questions = null
    await this.write(done ? [valid] : [], !done || wasPending >= 0)
    this.onUpsert(valid)
  }
}
