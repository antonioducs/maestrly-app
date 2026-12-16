import { parseJsonEventStream } from '@ai-sdk/provider-utils'
import { z } from 'zod'
import { isRecord } from './json-schema-utils'

export function isGeminiEndpoint(baseURL: string): boolean {
  try {
    return new URL(baseURL).origin === 'https://generativelanguage.googleapis.com'
  } catch {
    return false
  }
}

/**
 * The compatible adapter buffers arguments by index until function.name, then reads
 * extra_content exactly once. Hold only the names until the stream has delivered all
 * signatures. The SDK still assembles arguments, generates missing ids and handles usage.
 * A signature-only continuation also needs an empty function object to pass its schema.
 */
export function withGeminiSignatures(fetch: typeof globalThis.fetch): typeof globalThis.fetch {
  return async (input, init) => {
    const response = await fetch(input, init)
    if (!response.ok || !response.body || !response.headers.get('content-type')?.includes('text/event-stream')) {
      return response
    }
    const names = new Map<number, string>()
    const signatures = new Map<number, string>()
    const events = parseJsonEventStream({ stream: response.body, schema: z.unknown() })
    const encoder = new TextEncoder()
    const frame = (chunk: unknown) => encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`)
    const body = events.pipeThrough(
      new TransformStream({
        transform(event, controller) {
          // A parse error can contain the entire raw frame, including a signature.
          if (!event.success) throw new Error('Invalid Gemini stream event')
          const chunk = event.value
          const choice = isRecord(chunk) && Array.isArray(chunk.choices) ? chunk.choices[0] : null
          const delta = isRecord(choice) ? choice.delta : null
          if (isRecord(delta) && Array.isArray(delta.tool_calls)) {
            for (const call of delta.tool_calls) {
              if (!isRecord(call) || typeof call.index !== 'number') continue
              const google = isRecord(call.extra_content) ? call.extra_content.google : null
              if (isRecord(google) && typeof google.thought_signature === 'string') {
                if (google.thought_signature) signatures.set(call.index, google.thought_signature)
                call.function ??= {}
              }
              delete call.extra_content
              if (isRecord(call.function) && typeof call.function.name === 'string') {
                // Continuations sometimes repeat the name or leave it blank.
                if (call.function.name.trim() && !names.has(call.index)) names.set(call.index, call.function.name)
                delete call.function.name
              }
            }
          }
          controller.enqueue(frame(chunk))
        },
        flush(controller) {
          if (!names.size) return
          const tool_calls = Array.from(names, ([index, name]) => {
            const signature = signatures.get(index)
            return {
              index,
              function: { name },
              ...(signature ? { extra_content: { google: { thought_signature: signature } } } : {}),
            }
          })
          // The runner persists input-start order. Match the SDK's final call order even for interleaved deltas.
          tool_calls.sort((a, b) => a.index - b.index)
          controller.enqueue(frame({ choices: [{ index: 0, delta: { tool_calls } }] }))
        },
      })
    )
    return new Response(body, response)
  }
}
