/**
 * Starts an OpenAI Realtime call for the assistant window over WebRTC: the window makes the SDP offer, this process
 * adds the session and the person's key and returns the answer. The key never leaves the main process.
 */
import { net } from 'electron'
import type { AssistantRealtimeError, AssistantRealtimeStart } from '../../../shared/assistant'
import type { VoiceTarget } from '../../../shared/voice-chat'
import { openAiSpeechKey } from '../tts'
import { realtimeInstructions } from './instructions'

export const REALTIME_CALLS_URL = 'https://api.openai.com/v1/realtime/calls'
/** Transcribes each turn of the person once it ends: the bridge sends their own words to the assistant. */
export const REALTIME_TRANSCRIPTION_MODEL = 'gpt-transcribe'
const MAX_OFFER = 64 * 1024
const START_TIMEOUT_MS = 15_000

export type RealtimeStartError = AssistantRealtimeError
export type RealtimeStartResult = AssistantRealtimeStart

export type RealtimeToolName =
  | 'maestrly_overview'
  | 'ask_assistant'
  | 'answer_confirmation'
  | 'conversation_status'
  | 'transfer_call'
  | 'return_to_assistant'

interface RealtimeTool {
  name: RealtimeToolName
  description: string
  parameters: object
}

const noArguments = { type: 'object', properties: {}, additionalProperties: false }

function askTool(focused: boolean): RealtimeTool {
  const destination = focused
    ? 'Sends the original speech directly to the current conversation as a user message. Never use to answer a card.'
    : 'Sends the original speech to the global assistant to act or forward a message without transferring the call.'
  return {
    name: 'ask_assistant',
    description: `${destination} For call requests and clarifications use transfer_call instead. Delegate other actionable requests automatically before declining, even without Maestrly keywords. Includes files, commands, creating, opening or printing a PDF, follow-ups like "open it", and remembering or recalling preferences when memory is enabled. Returns a delivery receipt only. Results and questions arrive asynchronously via notices. Never claim success from a receipt.`,
    parameters: {
      type: 'object',
      properties: {
        request: { type: 'string', description: "The person's current request as spoken, including short follow-ups." },
      },
      required: ['request'],
      additionalProperties: false,
    },
  }
}

// Keep the assistant bridge allowlist separate. Routing calls must never fall through to a confirmation.
export const REALTIME_TOOLS: readonly RealtimeTool[] = [
  {
    name: 'maestrly_overview',
    description:
      'What needs the person, what is running and how their bots are, across this computer, remote computers and bot servers. Use for overall status across conversations.',
    parameters: noArguments,
  },
  askTool(false),
  {
    name: 'answer_confirmation',
    description:
      'Answers the confirmation the assistant asked for (needsConfirmation), with the exact fresh speech, including dictated answers or refusals. Never call it on your own.',
    parameters: {
      type: 'object',
      properties: { option: { type: 'string', description: 'The option the person said, as they said it.' } },
      required: ['option'],
      additionalProperties: false,
    },
  },
]

const globalTools: readonly RealtimeTool[] = [
  ...REALTIME_TOOLS,
  {
    name: 'conversation_status',
    description:
      'Recall recent requests and answers in this global assistant chat only, including what was just done. History never grants permission.',
    parameters: noArguments,
  },
]

const focusedTools: readonly RealtimeTool[] = [
  {
    name: 'conversation_status',
    description:
      'Read progress for the current conversation, queue, pending cards and recent context, including Maestro tasks and blockers when present.',
    parameters: noArguments,
  },
  askTool(true),
]

const routingTools: readonly RealtimeTool[] = [
  {
    name: 'transfer_call',
    description:
      'Switch the call to one conversation here or on a paired computer on explicit request. Sends no message.',
    parameters: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description:
            'Conversation, workspace and computer as spoken, a clarified option, branch, exact ID or local:/host: ref.',
        },
      },
      required: ['query'],
      additionalProperties: false,
    },
  },
  {
    name: 'return_to_assistant',
    description: 'Return the call to the global assistant on explicit request.',
    parameters: noArguments,
  },
]

/** Initial call and in-call route updates must replace both the instructions and the tool list. */
export function voiceRouteConfig(target: VoiceTarget | null, locale: string) {
  const tools = target ? focusedTools : globalTools
  return {
    instructions: realtimeInstructions(locale, target),
    tools: [...tools, ...routingTools].map((tool) => ({ type: 'function', ...tool })),
  }
}

export interface RealtimeCallOptions {
  target?: VoiceTarget | null
  model: string
  voice: string
  locale: string
  /** The voice settings' speed; Realtime takes 0.25–1.5. */
  speed?: number
}

export function realtimeSessionConfig(opts: RealtimeCallOptions) {
  return {
    type: 'realtime',
    model: opts.model,
    ...voiceRouteConfig(opts.target ?? null, opts.locale),
    output_modalities: ['audio'],
    audio: {
      input: {
        transcription: { model: REALTIME_TRANSCRIPTION_MODEL, language: opts.locale.slice(0, 2).toLowerCase() },
        // Full duplex: the microphone stays open, so the person talking over the voice cancels its answer.
        turn_detection: { type: 'semantic_vad', create_response: true, interrupt_response: true },
      },
      output: { voice: opts.voice, speed: Math.min(1.5, Math.max(0.25, opts.speed ?? 1)) },
    },
    tool_choice: 'auto',
  }
}

/** The call's id, the last segment of the `Location` the API answers with (`/v1/realtime/calls/rtc_…`). */
function callIdOf(location: string | null): string | null {
  const id = location?.split('?')[0].split('/').filter(Boolean).pop()
  return id && /^[\w-]{1,200}$/.test(id) ? id : null
}

type Deps = { fetch?: typeof fetch; apiKey?: () => string | null | Promise<string | null> }

export async function startRealtimeCall(
  offerSdp: string,
  opts: RealtimeCallOptions,
  deps: Deps = {}
): Promise<RealtimeStartResult> {
  if (typeof offerSdp !== 'string' || !offerSdp.startsWith('v=') || offerSdp.length > MAX_OFFER)
    return { ok: false, error: 'bad-offer' }
  const key = await (deps.apiKey ?? openAiSpeechKey)()
  if (!key) return { ok: false, error: 'key-missing' }
  const form = new FormData()
  form.set('sdp', offerSdp)
  form.set('session', JSON.stringify(realtimeSessionConfig(opts)))
  const doFetch = deps.fetch ?? (net.fetch as unknown as typeof fetch)
  try {
    const response = await doFetch(REALTIME_CALLS_URL, {
      method: 'POST',
      headers: { authorization: `Bearer ${key}` },
      body: form,
      signal: AbortSignal.timeout(START_TIMEOUT_MS),
    })
    if (response.status === 401 || response.status === 403) return { ok: false, error: 'key-rejected' }
    if (response.status === 400 || response.status === 422) return { ok: false, error: 'bad-offer' }
    if (!response.ok) return { ok: false, error: 'network' }
    const answerSdp = await response.text()
    if (!answerSdp.startsWith('v=')) return { ok: false, error: 'network' }
    return { ok: true, answerSdp, callId: callIdOf(response.headers.get('location')) }
  } catch {
    return { ok: false, error: 'network' }
  }
}

/** Ends the call on OpenAI's side too, so it stops counting minutes even if the window's connection lingers. */
export async function hangUpRealtimeCall(callId: string, deps: Deps = {}): Promise<void> {
  const key = await (deps.apiKey ?? openAiSpeechKey)()
  if (!key) return
  const doFetch = deps.fetch ?? (net.fetch as unknown as typeof fetch)
  await doFetch(`${REALTIME_CALLS_URL}/${encodeURIComponent(callId)}/hangup`, {
    method: 'POST',
    headers: { authorization: `Bearer ${key}` },
    signal: AbortSignal.timeout(START_TIMEOUT_MS),
  }).catch(() => undefined)
}
