import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { hostApi, useHostApi } from '@/lib/hosts/host-context'
import type { HostApi } from '../../preload'
import { type HostId, LOCAL_HOST_ID } from '../../shared/host-key'
import type {
  MaestroDecision,
  MaestroDecisionAnswer,
  MaestroDecisionAnswerResult,
} from '../../shared/maestro-decisions'

const EMPTY: MaestroDecision[] = []

/** Decisions pinned in one Maestro conversation, oldest first, kept current. */
export function useMaestroDecisions(conversationId: string | null): {
  decisions: MaestroDecision[]
  answer: (decision: MaestroDecision, answer: MaestroDecisionAnswer) => Promise<MaestroDecisionAnswerResult>
} {
  const api = useHostApi()
  const [state, setState] = useState<{ api: HostApi; conversationId: string; decisions: MaestroDecision[] } | null>(
    null
  )
  const refreshRef = useRef<() => void>(() => undefined)

  useEffect(() => {
    if (!conversationId) return setState(null)
    let cancelled = false
    let seq = 0
    const refresh = () => {
      const request = ++seq
      void api
        .chatMaestroDecisions(conversationId)
        .then((decisions) => {
          if (!cancelled && request === seq) setState({ api, conversationId, decisions })
        })
        .catch(() => undefined)
    }
    refreshRef.current = refresh
    refresh()
    const off = api.onMaestroDecisionsChanged((payload) => {
      if (payload.conversationId === conversationId) refresh()
    })
    return () => {
      cancelled = true
      refreshRef.current = () => undefined
      off()
    }
  }, [api, conversationId])

  const answer = useCallback(
    async (decision: MaestroDecision, value: MaestroDecisionAnswer) => {
      const result = await api.chatMaestroDecisionAnswer({
        conversationId: decision.conversationId,
        decisionId: decision.id,
        revision: decision.revision,
        answer: value,
      })
      // A refusal means this list is behind: what changed or closed the decision came from elsewhere.
      if (!result.ok) refreshRef.current()
      return result
    },
    [api]
  )

  const current = state && state.api === api && state.conversationId === conversationId ? state.decisions : EMPTY
  return { decisions: current, answer }
}

/** Conversations of a host with a decision that waits for the person. */
export function useOpenMaestroDecisionIds(hostId: HostId = LOCAL_HOST_ID): ReadonlySet<string> {
  const api = hostApi(hostId)
  const [ids, setIds] = useState<ReadonlySet<string>>(() => new Set())

  useEffect(() => {
    let cancelled = false
    /** Changes heard while the first listing was on its way win over it. */
    const heard = new Map<string, boolean>()
    const apply = (current: ReadonlySet<string>, id: string, open: boolean) => {
      if (current.has(id) === open) return current
      const next = new Set(current)
      if (open) next.add(id)
      else next.delete(id)
      return next
    }
    const off = api.onMaestroDecisionsChanged(({ conversationId, open }) => {
      heard.set(conversationId, open)
      setIds((current) => apply(current, conversationId, open))
    })
    void api
      .chatMaestroOpenDecisions()
      .then((listed) => {
        if (cancelled) return
        let next: ReadonlySet<string> = new Set(listed)
        for (const [id, open] of heard) next = apply(next, id, open)
        setIds(next)
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
      off()
    }
  }, [api])

  const key = [...ids].sort().join('\n')
  return useMemo(() => ids, [key])
}
