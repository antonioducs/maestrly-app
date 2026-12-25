import {
  PEER_PHONE_ENV_ID,
  type FleetChatAttentionKind,
  type FleetPushCategory,
  type FleetPushData,
  type FleetPushRegistration,
  type FleetPushRegistrationRequest,
} from '@maestrly/bot-fleet-protocol'
import { InstanceHttpError } from '../fleet/instance/http'

export type PeerPushMessage = { to: string; title: string; body: string; data: FleetPushData; badge?: number }
export type PeerPushOutcome = { ok: true } | { ok: false; unregistered: boolean }

export interface PeerPushSender {
  send(messages: PeerPushMessage[]): Promise<PeerPushOutcome[]>
}

export const EXPO_PUSH_URL = 'https://exp.host/--/api/v2/push/send'
const EXPO_BATCH = 100

type ExpoTicket = { status: 'ok'; id?: string } | { status: 'error'; message?: string; details?: { error?: string } }

/** Sends push notifications straight from this computer through Expo's push service (which delivers to APNs/FCM). */
export class ExpoPeerPushSender implements PeerPushSender {
  constructor(
    private readonly options: { accessToken?: string | null; url?: string; fetch?: typeof fetch; timeoutMs?: number } = {}
  ) {}

  async send(messages: PeerPushMessage[]): Promise<PeerPushOutcome[]> {
    const outcomes: PeerPushOutcome[] = []
    for (let start = 0; start < messages.length; start += EXPO_BATCH)
      outcomes.push(...(await this.batch(messages.slice(start, start + EXPO_BATCH))))
    return outcomes
  }

  private async batch(messages: PeerPushMessage[]): Promise<PeerPushOutcome[]> {
    const failed = (): PeerPushOutcome[] => messages.map(() => ({ ok: false, unregistered: false }))
    let response: Response
    try {
      response = await (this.options.fetch ?? fetch)(this.options.url ?? EXPO_PUSH_URL, {
        method: 'POST',
        headers: {
          accept: 'application/json',
          'content-type': 'application/json',
          ...(this.options.accessToken ? { authorization: `Bearer ${this.options.accessToken}` } : {}),
        },
        body: JSON.stringify(
          messages.map((message) => ({
            to: message.to,
            title: message.title,
            body: message.body,
            data: message.data,
            ...(message.badge === undefined ? {} : { badge: message.badge }),
            sound: 'default',
            priority: 'high',
            channelId: 'default',
          }))
        ),
        signal: AbortSignal.timeout(this.options.timeoutMs ?? 15_000),
      })
    } catch {
      return failed()
    }
    if (!response.ok) return failed()
    let tickets: ExpoTicket[]
    try {
      const body = (await response.json()) as { data?: unknown }
      tickets = Array.isArray(body.data) ? (body.data as ExpoTicket[]) : []
    } catch {
      return failed()
    }
    return messages.map((_, index) => {
      const ticket = tickets[index]
      if (ticket?.status === 'ok') return { ok: true }
      return { ok: false, unregistered: ticket?.status === 'error' && ticket.details?.error === 'DeviceNotRegistered' }
    })
  }
}

type Phrase = 'permission' | 'question' | 'plan' | 'finished' | 'routine' | 'chatFailed' | 'test'

/** Fixed phrases in the phone's language: message content never leaves this computer for push delivery. */
const PHRASES: Record<'en' | 'pt-BR', Record<Phrase, string>> = {
  en: {
    permission: 'Needs your approval',
    question: 'Has a question for you',
    plan: 'Has a plan for you',
    finished: 'Finished its turn',
    routine: 'Routine report ready',
    chatFailed: 'Stopped with an error',
    test: 'Notifications from {server} work.',
  },
  'pt-BR': {
    permission: 'Precisa da sua aprovação',
    question: 'Tem uma pergunta para você',
    plan: 'Tem um plano para você',
    finished: 'Terminou o turno',
    routine: 'Relatório da rotina pronto',
    chatFailed: 'Parou com um erro',
    test: 'As notificações de {server} funcionam.',
  },
}

const phrase = (locale: string, key: Phrase, computerName: string) =>
  (/^pt\b/i.test(locale) ? PHRASES['pt-BR'] : PHRASES.en)[key].replace('{server}', computerName)

const CHAT_PHRASES: Record<FleetChatAttentionKind, { category: FleetPushCategory; phrase: Phrase }> = {
  waiting: { category: 'waiting', phrase: 'permission' },
  question: { category: 'waiting', phrase: 'question' },
  plan: { category: 'waiting', phrase: 'plan' },
  finished: { category: 'replies', phrase: 'finished' },
  failed: { category: 'errors', phrase: 'chatFailed' },
}

export interface PeerPushStore {
  setPushRegistration(deviceId: string, registration: FleetPushRegistration): boolean
  getPushRegistration(deviceId: string): FleetPushRegistration | null
  deletePushRegistration(deviceId: string): boolean
  activePushRegistrations(): { deviceId: string; registration: FleetPushRegistration }[]
}

export interface PeerPushNotifierDeps {
  store: PeerPushStore
  sender: PeerPushSender
  computerName: () => string
  attentionCount?: () => number
  now?: () => number
  log?: (message: string) => void
  windowMs?: number
}

/**
 * Push notifications sent straight from a paired computer to its phones: approvals, questions, plans, finished turns,
 * routine reports, and failures. Deduplicates bursts within a short window and drops unregistered tokens.
 */
export class PeerPushNotifier {
  private readonly recent = new Map<string, number>()
  private readonly now: () => number

  constructor(private readonly deps: PeerPushNotifierDeps) {
    this.now = deps.now ?? Date.now
  }

  get(deviceId: string): FleetPushRegistration | null {
    return this.deps.store.getPushRegistration(deviceId)
  }

  register(deviceId: string, request: FleetPushRegistrationRequest): FleetPushRegistration {
    const registration: FleetPushRegistration = { ...request, updatedAt: new Date(this.now()).toISOString() }
    if (!this.deps.store.setPushRegistration(deviceId, registration))
      throw new InstanceHttpError(500, 'INTERNAL', 'Could not save push registration.')
    return registration
  }

  unregister(deviceId: string): void {
    this.deps.store.deletePushRegistration(deviceId)
  }

  async chat(
    conversationId: string,
    name: string,
    kind: FleetChatAttentionKind,
    options: { routine?: boolean } = {}
  ): Promise<void> {
    const mapped =
      options.routine && kind === 'finished'
        ? { category: 'routines' as const, phrase: 'routine' as const }
        : CHAT_PHRASES[kind]
    await this.send(conversationId, name, mapped.category, mapped.phrase, `${kind}:${conversationId}`)
  }

  async test(deviceId: string): Promise<void> {
    const registration = this.deps.store.getPushRegistration(deviceId)
    if (!registration)
      throw new InstanceHttpError(404, 'NOT_FOUND', 'This phone has not registered for notifications.')
    const badge = this.badgeFor(registration)
    const [outcome] = await this.deps.sender.send([
      {
        to: registration.token,
        title: 'Maestrly',
        body: phrase(registration.locale, 'test', this.deps.computerName()),
        data: { v: 1, device: deviceId, kind: 'test', id: null, category: null },
        ...(badge === undefined ? {} : { badge }),
      },
    ])
    if (outcome?.ok) return
    if (!outcome || outcome.unregistered) this.deps.store.deletePushRegistration(deviceId)
    throw new InstanceHttpError(503, 'INSTANCE_UNAVAILABLE', 'The push service did not take the notification.')
  }

  private badgeFor(registration: FleetPushRegistration): number | undefined {
    if (registration.badgeOthers === undefined) return undefined
    return (this.deps.attentionCount?.() ?? 0) + registration.badgeOthers
  }

  private async send(
    conversationId: string,
    name: string,
    category: FleetPushCategory,
    key: Phrase,
    event: string
  ): Promise<void> {
    const now = this.now()
    const window = this.deps.windowMs ?? 20_000
    for (const [seen, at] of this.recent) if (now - at > window) this.recent.delete(seen)

    const recipients = this.deps.store.activePushRegistrations().filter(({ deviceId, registration }) => {
      if (!registration.preferences[category]) return false
      const seen = `${deviceId}\0${conversationId}\0${key}\0${event}`
      if (this.recent.has(seen)) return false
      this.recent.set(seen, now)
      return true
    })
    if (!recipients.length) return

    const messages: PeerPushMessage[] = recipients.map(({ deviceId, registration }) => {
      const badge = this.badgeFor(registration)
      return {
        to: registration.token,
        title: name.slice(0, 100) || 'Maestrly',
        body: phrase(registration.locale, key, this.deps.computerName()),
        data: {
          v: 1 as const,
          device: deviceId,
          kind: 'chat' as const,
          id: conversationId,
          category,
          env: PEER_PHONE_ENV_ID,
        },
        ...(badge === undefined ? {} : { badge }),
      }
    })
    let outcomes: PeerPushOutcome[]
    try {
      outcomes = await this.deps.sender.send(messages)
    } catch {
      this.deps.log?.('Push notifications could not be sent')
      return
    }
    outcomes.forEach((outcome, index) => {
      if (!outcome.ok && outcome.unregistered) this.deps.store.deletePushRegistration(recipients[index].deviceId)
    })
  }
}
