import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Check, ChevronDown, ChevronRight, CornerDownLeft, MessageCircleQuestion } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { useMaestroDecisions } from '@/lib/use-maestro-decisions'
import { useMaestroSwarm } from '@/lib/use-maestro-swarm'
import { cn } from '@/lib/utils'
import {
  maestroDecisionImpact,
  maestroDecisionQuestion,
  type ChatDecisionAnswer,
  type MaestroDecision,
  type MaestroDecisionAnswer,
  type MaestroDecisionAnswerResult,
} from '../../../shared/maestro-decisions'
import type { MaestroSwarmTask } from '../../../shared/maestro-swarm'

/** Names shown of what a decision holds back; the rest is counted. */
const BLOCKED_NAMES_MAX = 2

function useAnswerText(): (answer: MaestroDecisionAnswer) => string {
  const { t } = useTranslation('chat')
  return (answer) =>
    answer.kind === 'delegate'
      ? t('maestro.decision.youDecided')
      : answer.kind === 'option'
        ? answer.label
        : answer.text
}

/** Answered decisions as the conversation keeps them: one compact line each. */
export function DecisionAnswerLines({ answers }: { answers: readonly ChatDecisionAnswer[] }) {
  const { t } = useTranslation('chat')
  const answerText = useAnswerText()
  return (
    <ul aria-label={t('maestro.decision.answersLabel')} data-testid="maestro-decision-answers" className="space-y-1">
      {answers.map((entry) => (
        <li key={entry.decisionId} className="flex min-w-0 items-start gap-2 text-[13px] leading-5">
          <Check className="mt-[3px] size-3.5 shrink-0 text-emerald-300/80" aria-hidden="true" />
          <span className="min-w-0 break-words text-muted-foreground">
            {entry.question} <span className="whitespace-pre-wrap text-foreground">{answerText(entry.answer)}</span>
          </span>
        </li>
      ))}
    </ul>
  )
}

function Impact({ decision, tasks }: { decision: MaestroDecision; tasks: readonly MaestroSwarmTask[] }) {
  const { t } = useTranslation('chat')
  const { blocked, continuing } = maestroDecisionImpact(decision, tasks)
  const parts: string[] = []
  if (blocked.length) {
    const names = blocked.slice(0, BLOCKED_NAMES_MAX).map((task) => task.title)
    const more = blocked.length - names.length
    parts.push(
      t('maestro.decision.blocks', {
        tasks: more > 0 ? t('maestro.decision.andMore', { names: names.join(', '), count: more }) : names.join(', '),
      })
    )
  }
  if (continuing > 0) parts.push(t('maestro.decision.continuing', { count: continuing }))
  else if (!blocked.length) return null
  return <p className="mt-1 text-[12px] leading-[1.45] text-muted-foreground">{parts.join(' · ')}</p>
}

function DecisionCard({
  decision,
  tasks,
  stale,
  onAnswer,
}: {
  decision: MaestroDecision
  tasks: readonly MaestroSwarmTask[]
  /** The person answered an older wording of this decision. */
  stale: boolean
  onAnswer: (answer: MaestroDecisionAnswer) => Promise<MaestroDecisionAnswerResult>
}) {
  const { t } = useTranslation('chat')
  const { options } = maestroDecisionQuestion(decision)
  const [writing, setWriting] = useState(options.length === 0)
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  const inputRef = useRef<HTMLInputElement>(null)
  const described = options.some((option) => option.description)

  const send = async (answer: MaestroDecisionAnswer) => {
    if (busy) return
    setBusy(true)
    setFailed(false)
    try {
      const result = await onAnswer(answer)
      if (!result.ok && result.error !== 'stale') setFailed(true)
    } catch {
      setFailed(true)
    } finally {
      setBusy(false)
    }
  }
  const sendText = () => {
    if (text.trim()) void send({ kind: 'text', text: text.trim() })
  }

  return (
    <div
      data-testid="maestro-decision"
      data-decision-key={decision.key}
      className="rounded-xl border border-white/[0.1] bg-white/[0.03] px-3.5 py-3"
    >
      <p className="break-words text-[14px] font-medium leading-5 text-foreground">{decision.question}</p>
      {decision.reason && (
        <p className="mt-1 break-words text-[13px] leading-5 text-muted-foreground">{decision.reason}</p>
      )}
      <Impact decision={decision} tasks={tasks} />
      {(failed || stale) && (
        <p role="alert" className="mt-1.5 text-[12px] leading-[1.45] text-amber-200">
          {t(failed ? 'maestro.decision.failed' : 'maestro.decision.stale')}
        </p>
      )}
      {options.length > 0 && (
        <div className={cn('mt-2.5 flex gap-1.5', described ? 'flex-col' : 'flex-wrap')}>
          {options.map((option) => {
            const recommended = option.label === decision.recommended
            return (
              <Button
                key={option.label}
                variant={recommended && !described ? 'default' : 'outline'}
                size="sm"
                disabled={busy}
                data-testid="maestro-decision-option"
                onClick={() => void send({ kind: 'option', label: option.label })}
                className={cn(
                  'h-auto min-h-8 max-w-full whitespace-normal py-1.5 text-left text-[13px]',
                  described && 'w-full flex-col items-start justify-start gap-0.5',
                  described && recommended && 'border-primary/40 bg-white/[0.05]'
                )}
              >
                <span className="break-words">
                  {option.label}
                  {recommended && (
                    <span className={cn('font-normal', described ? 'text-muted-foreground' : 'opacity-70')}>
                      {' '}
                      {t('maestro.decision.recommended')}
                    </span>
                  )}
                </span>
                {option.description && (
                  <span className="break-words text-[12px] font-normal leading-[1.45] text-muted-foreground">
                    {option.description}
                  </span>
                )}
              </Button>
            )
          })}
        </div>
      )}
      {writing && (
        <div className="mt-2 flex items-center gap-1.5">
          <input
            ref={inputRef}
            value={text}
            disabled={busy}
            aria-label={t('maestro.decision.writeLabel')}
            placeholder={t('maestro.decision.writePlaceholder')}
            onChange={(event) => setText(event.target.value)}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing) return
              if (event.key === 'Enter') {
                event.preventDefault()
                sendText()
              } else if (event.key === 'Escape' && options.length > 0) {
                event.stopPropagation()
                setWriting(false)
              }
            }}
            className="h-8 min-w-0 flex-1 rounded-md border border-white/[0.1] bg-black/20 px-2.5 text-[13px] text-foreground outline-none placeholder:text-muted-foreground/70 focus-visible:border-white/[0.25]"
          />
          <Button
            variant="secondary"
            size="sm"
            disabled={busy || !text.trim()}
            onClick={sendText}
            aria-label={t('maestro.decision.send')}
            title={t('maestro.decision.send')}
          >
            <CornerDownLeft aria-hidden="true" />
          </Button>
        </div>
      )}
      <div className="-mx-1.5 mt-1.5 flex flex-wrap items-center gap-x-1">
        {!writing && (
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              setWriting(true)
              requestAnimationFrame(() => inputRef.current?.focus())
            }}
            className="rounded px-1.5 py-1 text-[12px] text-muted-foreground hover:bg-white/[0.05] hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:opacity-50"
          >
            {t('maestro.decision.write')}
          </button>
        )}
        <button
          type="button"
          disabled={busy}
          data-testid="maestro-decision-delegate"
          title={t('maestro.decision.delegateHint')}
          onClick={() => void send({ kind: 'delegate' })}
          className="rounded px-1.5 py-1 text-[12px] text-muted-foreground hover:bg-white/[0.05] hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:opacity-50"
        >
          {t('maestro.decision.delegate')}
        </button>
      </div>
    </div>
  )
}

export interface MaestroDecisionTrayViewProps {
  decisions: readonly MaestroDecision[]
  tasks: readonly MaestroSwarmTask[]
  /** A turn is running, so an answer goes in right after it; otherwise it waits for the person's next message. */
  running: boolean
  onAnswer: (decision: MaestroDecision, answer: MaestroDecisionAnswer) => Promise<MaestroDecisionAnswerResult>
}

export function MaestroDecisionTrayView({ decisions, tasks, running, onAnswer }: MaestroDecisionTrayViewProps) {
  const { t } = useTranslation('chat')
  const answerText = useAnswerText()
  const [collapsed, setCollapsed] = useState(false)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [staleId, setStaleId] = useState<string | null>(null)
  const open = decisions.filter((decision) => decision.state === 'open')
  const answered = decisions.filter((decision) => decision.state === 'answered' && decision.answer)
  const shown = open.find((decision) => decision.id === selectedId) ?? open[0]

  // A new question brings the tray back: collapsing hides the ones already seen, not those still to come.
  const openCount = open.length
  const lastCount = useRef(openCount)
  useEffect(() => {
    if (openCount > lastCount.current) setCollapsed(false)
    lastCount.current = openCount
  }, [openCount])

  if (!open.length && !answered.length) return null
  return (
    <section data-testid="maestro-decision-tray" aria-label={t('maestro.decision.title')} className="w-full px-3 pb-2">
      <div className="mx-auto max-w-3xl">
        {open.length > 0 && (
          <button
            type="button"
            aria-expanded={!collapsed}
            onClick={() => setCollapsed((value) => !value)}
            className="mb-1 flex items-center gap-1.5 rounded px-1 py-1 text-[12px] font-medium text-amber-200 hover:text-amber-100 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
          >
            <MessageCircleQuestion className="size-3.5" aria-hidden="true" />
            {t('maestro.decision.title')}
            <span className="tabular-nums opacity-80">{open.length}</span>
            {collapsed ? (
              <ChevronRight className="size-3.5 opacity-70" aria-hidden="true" />
            ) : (
              <ChevronDown className="size-3.5 opacity-70" aria-hidden="true" />
            )}
          </button>
        )}
        <div className="max-h-[min(24rem,38vh)] space-y-1.5 overflow-y-auto">
          {!collapsed &&
            open.map((decision) =>
              decision === shown ? (
                // A new wording is another question: what was being written for the old one does not carry over.
                <DecisionCard
                  key={`${decision.id}:${decision.revision}`}
                  decision={decision}
                  tasks={tasks}
                  stale={staleId === decision.id}
                  onAnswer={async (answer) => {
                    const result = await onAnswer(decision, answer)
                    setStaleId(!result.ok && result.error === 'stale' ? decision.id : null)
                    return result
                  }}
                />
              ) : (
                <button
                  key={decision.id}
                  type="button"
                  data-testid="maestro-decision-row"
                  onClick={() => setSelectedId(decision.id)}
                  className="flex w-full items-center gap-2 rounded-xl border border-white/[0.07] bg-white/[0.02] px-3.5 py-2 text-left text-[13px] text-foreground/90 hover:bg-white/[0.05] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                >
                  <span className="min-w-0 flex-1 truncate">{decision.question}</span>
                  <ChevronRight className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                </button>
              )
            )}
          {answered.map((decision) => (
            <div
              key={decision.id}
              data-testid="maestro-decision-answered"
              className="flex min-w-0 items-center gap-2 px-1 py-0.5 text-[12px] text-muted-foreground"
            >
              <Check className="size-3.5 shrink-0 text-emerald-300/80" aria-hidden="true" />
              <span className="min-w-0 flex-1 truncate">
                {decision.question} <span className="text-foreground">{answerText(decision.answer!)}</span>
              </span>
              <span className="shrink-0">
                {t(running ? 'maestro.decision.nextUp' : 'maestro.decision.withNextMessage')}
              </span>
            </div>
          ))}
        </div>
      </div>
    </section>
  )
}

/** What a Maestro conversation waits for from the person, pinned above the composer until it is settled. */
export function MaestroDecisionTray({ conversationId, running }: { conversationId: string; running: boolean }) {
  const { decisions, answer } = useMaestroDecisions(conversationId)
  const tasks = useMaestroSwarm(conversationId)
  return <MaestroDecisionTrayView decisions={decisions} tasks={tasks} running={running} onAnswer={answer} />
}
