import { randomUUID } from 'node:crypto'
import { tFor } from '../../shared/i18n'
import type { SupportedLocale } from '../../shared/locale'
import type { PendingAnswer, PendingTarget } from '../../shared/assistant-pending'
import { isPendingReply, optionNumber, REPLY_GUARD_MS, type PendingPrompt } from '../../shared/voice-chat'
import { safeForVoice } from './pending-data'
import { applyPending, readPending, type PendingList } from './pending-access'

const normalize = (s: string) =>
  s
    .trim()
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[.!]+$/, '')
    .replace(/\s+/g, ' ')
    .trim()
const yes = /^(yes|confirm|sim|confirmo|confirmar)$/
const no = /^(no|nao)$/
const start = /^(start|iniciar|(?:sim,? )?pode iniciar|go ahead and start)$/
const cancel = /^(cancel|cancelar|nao iniciar|don't start|do not start|nao|no)$/

function choice(s: string, options: string[], locale: SupportedLocale, explicit = false): number | null {
  // A bare number cannot authorize an action, even if it is also a label.
  if (explicit && !/^(option|opcao) /.test(s) && optionNumber(s, locale) >= 0) return null
  const labels = options.map(normalize)
  const indices = new Set<number>()
  const n = optionNumber(s, locale, explicit)
  if (n >= 0 && n < labels.length) indices.add(n)
  labels.forEach((label, i) => {
    if (s === label) indices.add(i)
  })
  if (no.test(s))
    labels.forEach((label, i) => {
      if (cancel.test(label)) indices.add(i)
    })
  if (labels.length === 2 && cancel.test(labels[1])) {
    if (
      (start.test(s) && /^(start|iniciar)$/.test(labels[0])) ||
      (yes.test(s) && /^(yes|sim|start|iniciar|send|mandar|enviar|confirm|confirmar)$/.test(labels[0]))
    )
      indices.add(0)
  }
  return indices.size === 1 ? [...indices][0] : null
}

const key = (p: PendingTarget) => JSON.stringify([p.ref, p.itemId, p.revision])
const EXPIRES = 120_000
type Step = 'pick' | 'field' | 'permission' | 'plan' | 'revision' | 'help' | 'check' | 'page'
type Result = { status: 'answered' | 'waiting' | 'cancelled' | 'error'; text: string }

/** One live prompt per voice session. The model never supplies the target, the decision or dictated text. */
export class VoicePending {
  private readonly t
  private readonly seen = new Set<string>()
  private items: PendingTarget[] = []
  private selected?: PendingTarget
  private step: Step = 'pick'
  private answers: string[][] = []
  private proposed?: PendingAnswer
  private expires = 0
  private recent?: { until: number; options: string[] }
  private busy = false
  private closed = false
  private generation = 0
  private pages: string[] = []
  private lastPage?: { step: Step; options: string[] }
  prompt?: PendingPrompt

  constructor(
    private readonly locale: SupportedLocale,
    private readonly apply = applyPending,
    private readonly read = readPending
  ) {
    const translate = tFor(locale, 'main')
    this.t = (key: string, vars?: Record<string, unknown>) => translate('assistant.pending' + key, vars)
  }

  close() {
    this.closed = true
    this.clear()
  }

  get active() {
    return !this.closed && (this.busy || (!!this.prompt && Date.now() < this.expires))
  }

  // Only the tap-mode renderer needs this association to cancel a recording when its card disappears.
  get localQuestion() {
    const p = this.selected
    if (p?.detail.kind === 'question' && p.ref === 'local:' + p.conversationId)
      return { conversationId: p.conversationId, toolCallId: p.itemId.slice('question:'.length) }
    return undefined
  }

  private replyOptions() {
    const detail = this.selected?.detail
    if (this.step === 'field' && detail?.kind === 'question')
      return detail.fields[this.answers.length]?.options.map((o) => o.label) ?? []
    return this.prompt?.options ?? []
  }

  /** A model may misroute an answer as ask_assistant. Do not turn it into a new instruction. */
  couldBeReply(text: string) {
    if (this.prompt && Date.now() < this.expires + REPLY_GUARD_MS) {
      const options = this.replyOptions()
      if (this.step === 'help' || this.step === 'revision' || (this.step === 'field' && !options.length)) return true
      if (isPendingReply(text, options) || isPendingReply(text, this.prompt.options)) return true
    }
    return !!this.recent && (this.busy || Date.now() < this.recent.until) && isPendingReply(text, this.recent.options)
  }

  private clear(options = this.replyOptions()) {
    if (this.prompt) this.recent = { until: Math.min(Date.now(), this.expires) + REPLY_GUARD_MS, options }
    this.generation++
    this.selected = undefined
    this.prompt = undefined
    this.answers = []
    this.proposed = undefined
    this.pages = []
    this.lastPage = undefined
  }

  private context(p: PendingTarget) {
    return [p.place || this.t('Local'), p.workspace, p.name].filter(Boolean).join(' / ')
  }

  async refresh(explicit = false): Promise<string | undefined> {
    if (this.closed || this.busy) return
    const generation = this.generation
    const list = await this.read()
    if (generation !== this.generation || this.closed || this.busy) return
    return this.offer(list, explicit)
  }

  offer({ items, unavailable }: PendingList, explicit = false): string | undefined {
    if (this.closed || this.busy) return
    if (this.prompt && !explicit) {
      const active = this.selected ? [this.selected] : this.items
      if (Date.now() < this.expires && active.every((p) => items.some((i) => key(i) === key(p)))) return
      for (const p of active) this.seen.add(key(p))
      this.clear()
      const offline = unavailable.filter((place) => active.some((p) => p.place === place))
      return [this.t('Stale'), ...offline.map((place) => this.t('Unavailable', { place }))].join(' ')
    }
    this.clear()
    if (explicit) this.seen.clear()
    const warnings = explicit ? unavailable.map((place) => this.t('Unavailable', { place })) : []
    this.items = items.filter((p) => {
      if (this.seen.has(key(p))) return false
      if (p.detail.kind !== 'protected') return true
      this.seen.add(key(p))
      warnings.push(this.context(p) + '. ' + this.t('Card'))
      return false
    })
    if (this.items.length === 1) this.select(this.items[0])
    else if (this.items.length) {
      this.ask(
        'pick',
        this.t('Pick'),
        this.items.map((p) => {
          const d = p.detail
          const label =
            d.kind === 'question'
              ? d.fields[0].question
              : d.kind === 'help'
                ? d.reason
                : d.kind === 'protected'
                  ? ''
                  : d.title
          return this.context(p) + ' — ' + label.slice(0, 100)
        })
      )
    } else if (explicit && !warnings.length) return this.t('Empty')
    return warnings.join(' ') || undefined
  }

  private ask(step: Step, question: string, options: string[] = []) {
    this.generation++
    const text = this.selected ? this.context(this.selected) + '. ' + question : question
    const full = [text, ...options.map((o, i) => i + 1 + '. ' + o)].join(' ')
    if (full.length > 1250) {
      const paginateOptions = full.length - text.length > 250
      this.pages = (paginateOptions ? full : text).match(/[\s\S]{1,1000}/gu) ?? []
      this.lastPage = { step, options: paginateOptions ? [] : options }
      return this.page()
    }
    this.publish(step, text, options)
  }

  private page() {
    const text = this.pages.shift()!
    if (this.pages.length) this.publish('page', text + ' ' + this.t('Continue'), [this.t('Next')])
    else this.publish(this.lastPage!.step, text, this.lastPage!.options)
  }

  private publish(step: Step, question: string, options: string[]) {
    this.step = step
    this.expires = Date.now() + EXPIRES
    this.prompt = { id: randomUUID(), question, options }
  }

  private select(p: PendingTarget) {
    this.selected = p
    this.answers = []
    this.proposed = undefined
    const d = p.detail
    switch (d.kind) {
      case 'permission':
        this.ask('permission', [this.t('Permission'), d.tool, d.title, d.preview].filter(Boolean).join('. '), [
          this.t('Allow'),
          this.t('Deny'),
        ])
        break
      case 'plan':
        this.ask('plan', [this.t('Plan', { version: d.version }), d.title, d.plan].join('. '), [
          this.t('Approve'),
          this.t('Revise'),
          this.t('Discard'),
        ])
        break
      case 'help':
        this.ask('help', d.reason + '. ' + this.t('Help'))
        break
      case 'question':
        this.field()
    }
  }

  private field() {
    const d = this.selected!.detail
    if (d.kind !== 'question') return
    const index = this.answers.length
    const f = d.fields[index]
    const hint = d.confirmation
      ? this.t('Exact')
      : f.multiSelect
        ? this.t('Multiple')
        : f.options.length
          ? this.t('Choose')
          : this.t('Dictate')
    const title = d.fields.length > 1 ? this.t('Field', { index: index + 1, count: d.fields.length }) : ''
    this.ask(
      'field',
      [title, f.header, f.question, hint].filter(Boolean).join(' '),
      f.options.map((o) => (o.description ? o.label + ' — ' + o.description : o.label))
    )
  }

  private check(answer: PendingAnswer, preview: string) {
    this.proposed = answer
    this.ask('check', preview + '. ' + this.t('Check'), [this.t('Confirm'), this.t('Restart')])
  }

  private parse(text: string): PendingAnswer | undefined {
    const s = normalize(text)
    if (
      !s ||
      !safeForVoice(text) ||
      /[?…]|\.\.\.|\[(?:inaudible|unclear|incompreensível)\]/i.test(text) ||
      /^(maybe|talvez|acho que|not sure|nao sei|sim nao|nao sim|yes no|no yes)\b/.test(s)
    )
      return
    if (this.step === 'pick') {
      const target = this.items[optionNumber(s, this.locale)]
      if (target) this.select(target)
      return
    }
    if (this.step === 'page') {
      if (s === normalize(this.t('Next')) || /^(continue|continuar)$/.test(s)) this.page()
      return
    }
    const p = this.selected!
    const i = this.step === 'field' ? null : choice(s, this.prompt!.options, this.locale, true)
    switch (this.step) {
      case 'permission':
        if (i === 1 || no.test(s) || /^(deny|negar|recusar)$/.test(s)) return { kind: 'permission', decision: 'deny' }
        if (i === 0 || /^(approve once|aprovar uma vez|permito uma vez)$/.test(s))
          return { kind: 'permission', decision: 'allow' }
        break
      case 'plan':
        if (i === 1) this.ask('revision', this.t('Feedback'))
        if (i === 0 || i === 2)
          this.check({ kind: 'plan', action: i === 0 ? 'approve' : 'discard' }, this.prompt!.options[i])
        break
      case 'check':
        if (yes.test(s) || i === 0) return this.proposed
        if (no.test(s) || i === 1) this.select(p)
        break
      case 'help':
        if (text.length <= 1000) this.check({ kind: 'help', note: /^(done|pronto)$/.test(s) ? null : text }, text)
        break
      case 'revision':
        this.check({ kind: 'revision', feedback: text }, text)
        break
      case 'field': {
        if (p.detail.kind !== 'question') break
        if (/^(dismiss question|dispensar pergunta)$/.test(s)) return { kind: 'dismiss' }
        const { fields, confirmation } = p.detail
        const f = fields[this.answers.length]
        const labels = f.options.map((o) => o.label)
        const dictated = text.replace(/^(my answer is|minha resposta [ée])\s+/i, '').trim()
        const free = !labels.length || dictated !== text
        if (free && p.detail.confirmation) break
        const parts = f.multiSelect ? s.split(/\s+(?:e|and)\s+|,\s*/) : [s]
        const values = free
          ? [dictated]
          : parts.map((part) => {
              const index = choice(part, labels, this.locale, !!confirmation)
              return index === null ? '' : labels[index]
            })
        if (!values.every(Boolean) || new Set(values).size !== values.length) break
        this.answers.push(values)
        if (this.answers.length < fields.length) this.field()
        else {
          const answer: PendingAnswer = { kind: 'question', answers: this.answers }
          if (!free && !f.multiSelect && fields.length === 1) return answer
          this.check(answer, fields.map((field, j) => field.question + ' ' + this.answers[j].join(', ')).join('. '))
        }
      }
    }
  }

  /** The second interpretation may veto a choice. It can never supply a missing transcript. */
  agrees(transcript: string, proposed: unknown) {
    if (!this.prompt || typeof proposed !== 'string') return false
    const said = normalize(transcript)
    const suggested = normalize(proposed)
    if (said === suggested) return true
    if (this.step !== 'field' && this.step !== 'permission' && this.step !== 'plan' && this.step !== 'check')
      return false
    const detail = this.selected?.detail
    const options = this.replyOptions()
    const explicit = this.step !== 'field' || detail?.kind !== 'question' || !!detail.confirmation
    const index = choice(said, options, this.locale, explicit)
    return index !== null && choice(suggested, options, this.locale, explicit) === index
  }

  async answer(id: string, transcript: string): Promise<Result> {
    const error: Result = { status: 'error', text: this.t('Stale') }
    if (this.busy || this.closed || !this.prompt || this.prompt.id !== id) return error
    if (Date.now() >= this.expires) {
      for (const item of this.items) this.seen.add(key(item))
      this.clear()
      return error
    }
    const text = transcript.trim()
    const target = this.selected
    if (/^(later|leave pending|depois|deixar pendente)$/.test(normalize(text))) {
      for (const p of target ? [target] : this.items) this.seen.add(key(p))
      this.clear()
      return { status: 'cancelled', text: this.t('Later') }
    }
    const options = this.replyOptions()
    const answer = this.parse(text)
    if (!answer || !target) {
      if (this.prompt?.id === id) {
        this.prompt = { ...this.prompt, id: randomUUID() }
        return { status: 'waiting', text: this.t('Retry') }
      }
      return { status: 'waiting', text: '' }
    }
    this.seen.add(key(target))
    this.busy = true
    this.clear([...options, text])
    try {
      const delivery = await this.apply(target, answer, () => !this.closed && Date.now() < this.expires)
      const context = this.context(target) + '. '
      if (typeof delivery === 'object') return { status: 'answered', text: context + this.t('Started', delivery) }
      if (delivery === 'declined') return { status: 'answered', text: context + this.t('Declined') }
      if (delivery === 'unconfirmed') return { status: 'answered', text: context + this.t('Unconfirmed') }
      const message =
        answer.kind === 'permission'
          ? answer.decision === 'allow'
            ? 'Allowed'
            : 'Denied'
          : answer.kind === 'plan' || answer.kind === 'revision'
            ? 'Decision'
            : 'Accepted'
      return delivery === 'accepted'
        ? { status: 'answered', text: context + this.t(message) }
        : delivery === 'unknown'
          ? { status: 'error', text: this.t('Unknown') }
          : error
    } finally {
      this.busy = false
      if (this.recent) this.recent.until = Date.now() + REPLY_GUARD_MS
    }
  }
}
