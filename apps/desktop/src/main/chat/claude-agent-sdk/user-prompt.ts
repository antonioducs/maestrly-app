import { randomUUID } from 'node:crypto'
import type { SDKMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import type { ActiveSteering, SteeringCallbacks } from '../active-steering'

export interface GatedClaudeUserPrompt {
  prompt: AsyncIterable<SDKUserMessage>
  release: () => void
  reject: (error: unknown) => void
}

/**
 * Streams human-authored content through the structured SDK input channel.
 * Unlike `prompt: string`, this cannot be interpreted as a Claude Code slash
 * command. The gate also lets the caller verify the initialized account before
 * the first byte of untrusted input reaches the runtime.
 */
export function gatedClaudeHumanPrompt(
  content: SDKUserMessage['message']['content']
): GatedClaudeUserPrompt {
  let release!: () => void
  let reject!: (error: unknown) => void
  const ready = new Promise<void>((resolve, rejectReady) => {
    release = resolve
    reject = rejectReady
  })
  // A test double or an initialization failure may close the query before the
  // SDK starts iterating the prompt. Keep the gate rejection observed.
  void ready.catch(() => undefined)
  return {
    prompt: (async function* () {
      await ready
      yield {
        type: 'user',
        message: { role: 'user', content },
        parent_tool_use_id: null,
        origin: { kind: 'human' },
      }
    })(),
    release,
    reject,
  }
}

export function gatedClaudeHumanText(text: string): GatedClaudeUserPrompt {
  return gatedClaudeHumanPrompt([{ type: 'text', text }])
}

export interface ClaudeInstruction {
  initialUuid: string
  uuid: string
  text: string
  consumed: boolean
}

type Receipt = Awaited<ReturnType<ActiveSteering['steer']>>
type Pull = (item: IteratorResult<SDKUserMessage>) => void

/**
 * One SDK reader per attempt. A pending send is still ours to withdraw until we resolve
 * the SDK's next() with it. Only the SDK's reply UUIDs prove subsequent consumption.
 */
export function createClaudeSteeringInput(
  initial: AsyncIterable<SDKUserMessage>,
  sent: Map<string, ClaudeInstruction>,
  options: SteeringCallbacks & {
    signal: AbortSignal
    canSend: () => boolean
    onSteeringDelivered?: (messageId: string) => void
    onSteeringObserved?: (messageId: string, source: 'live' | 'result') => void
  }
) {
  const initialUuid = randomUUID()
  const iterator = initial[Symbol.asyncIterator]()
  const pulls: Pull[] = []
  const pending = new Map<string, { text: string; settle: (receipt: Receipt) => void }>()
  const unconfirmed = new Map<string, string>()
  const done = { done: true, value: undefined } as const
  let initialState: 'waiting' | 'reading' | 'delivered' = 'waiting'
  let handedOff = 0
  let published = false
  let closed = false

  function close(): void {
    if (closed) return
    closed = true
    options.signal.removeEventListener('abort', close)
    for (const item of pending.values()) item.settle('target-unavailable')
    pending.clear()
    for (const pull of pulls.splice(0)) pull(done)
    if (published) options.onSteering?.(null)
  }

  function deliver(): void {
    while (initialState === 'delivered' && pulls.length && pending.size) {
      // Revalidate at handoff: the account or prompt hooks may have changed while waiting.
      try {
        if (!options.canSend() || closed) return close()
      } catch {
        return close()
      }
      const [id, item] = pending.entries().next().value!
      const uuid = randomUUID()
      pending.delete(id)
      sent.set(id, { initialUuid, uuid, text: item.text, consumed: false })
      unconfirmed.set(uuid, id)
      options.onSteeringDelivered?.(id)
      handedOff++
      pulls.shift()!({
        done: false,
        value: {
          type: 'user',
          uuid,
          message: { role: 'user', content: [{ type: 'text', text: item.text }] },
          parent_tool_use_id: null,
          origin: { kind: 'human' },
          client_composed: true,
          priority: 'next',
        },
      })
      item.settle('accepted')
    }
  }

  const port: ActiveSteering = {
    steer(text, id) {
      // An earlier receipt could have been lost, including on a previous account.
      if (sent.has(id) || pending.has(id)) return Promise.resolve('uncertain')
      if (
        closed ||
        !published ||
        typeof text !== 'string' ||
        text.length > 200_000 ||
        !text.trim() ||
        typeof id !== 'string' ||
        !/^[a-zA-Z0-9_-]{8,128}$/.test(id) ||
        // The SDK echoes at most 64 UUIDs including the initial prompt.
        handedOff + pending.size >= 63
      )
        return Promise.resolve('target-unavailable')
      return new Promise<Receipt>((resolve) => {
        // A stalled SDK reader must not strand the caller or pick this up after fallback.
        const timer = setTimeout(() => {
          pending.delete(id)
          resolve('target-unavailable')
        }, 5_000)
        timer.unref?.()
        pending.set(id, {
          text,
          settle(receipt) {
            clearTimeout(timer)
            resolve(receipt)
          },
        })
        deliver()
      })
    },
  }

  const prompt: AsyncIterableIterator<SDKUserMessage> = {
    [Symbol.asyncIterator]() {
      return this
    },
    next() {
      if (closed) return Promise.resolve(done)
      return new Promise((resolve, reject) => {
        // Include the first read in close() even while account validation is pending.
        pulls.push(resolve)
        if (initialState !== 'waiting') return deliver()
        initialState = 'reading'
        iterator.next().then(
          (item) => {
            if (closed || item.done) return close()
            pulls.shift()!({ done: false, value: { ...item.value, uuid: initialUuid } })
            initialState = 'delivered'
            deliver()
          },
          (error) => {
            reject(error)
            close()
          }
        )
      })
    },
    async return() {
      close()
      return done
    },
  }

  if (options.signal.aborted) close()
  else options.signal.addEventListener('abort', close, { once: true })

  return {
    prompt,
    initialUuid,
    open() {
      if (closed || published) return
      published = true
      options.onSteering?.(port)
    },
    close,
    observe(message: SDKMessage) {
      if (message.type === 'user' && !message.parent_tool_use_id) {
        const uuid = message.uuid
        if (uuid) {
          const id = unconfirmed.get(uuid)
          if (id) {
            sent.get(id)!.consumed = true
            unconfirmed.delete(uuid)
            options.onSteeringObserved?.(id, 'live')
          }
        }
        return
      }
      if (
        message.type !== 'result' &&
        !((message.type === 'assistant' || message.type === 'stream_event') && !message.parent_tool_use_id)
      )
        return
      const source = message.type === 'result' ? 'result' : 'live'
      for (const uuid of message.user_message_uuids ?? [message.user_message_uuid]) {
        if (!uuid) continue
        const id = unconfirmed.get(uuid)
        if (!id) continue
        sent.get(id)!.consumed = true
        unconfirmed.delete(uuid)
        options.onSteeringObserved?.(id, source)
      }
      // EOF allows the query to finish. A late send can still produce another result;
      // drain the output before deciding which messages Claude never picked up.
      if (message.type === 'result') close()
    },
    finish() {
      close()
      for (const id of unconfirmed.values()) options.onSteeringFailed?.(id)
      unconfirmed.clear()
    },
  }
}
