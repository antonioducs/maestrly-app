import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { playSound } = vi.hoisted(() => ({ playSound: vi.fn() }))
vi.mock('../../src/main/platform', () => ({ playSound, probeFreeTerminalShell: vi.fn() }))
vi.mock('../../src/main/hotkeys', () => ({
  setActiveShortcuts: vi.fn(),
  setActiveCloseShortcut: vi.fn(),
  setActiveDrawerShortcut: vi.fn(),
  setActiveOpenFolderShortcut: vi.fn(),
}))
vi.mock('../../src/main/i18n', () => ({
  setMainLocale: vi.fn(),
  tMain: () => (key: string) => key,
}))
vi.mock('../../src/main/floating-manager', () => ({ refreshFloatingTitles: vi.fn() }))
vi.mock('../../src/main/window-ipc', () => ({ broadcast: vi.fn(), sendToConversation: vi.fn() }))

import { closeDb, freshDb } from '../helpers/db'
import { makeConversation, makeWorkspace } from '../helpers/factories'
import { AgentRegistry } from '../../src/main/agent-registry'
import {
  clearMaestroWorkerTurn,
  currentMaestroWorkerTurn,
  hasActiveMaestroWorkerTurn,
  recordMaestroWorkerTurn,
} from '../../src/main/chat/maestro-worker-turn'
import { ConversationNotices } from '../../src/main/notifications/conversation-notices'
import { HostConversationAlerts } from '../../src/main/notifications/host-conversations'
import {
  MaestroWaitingAttentionTracker,
  shouldSuppressMaestroWorkerStatus,
} from '../../src/main/notifications/maestro-worker-alerts'
import { PeerAttentionHub } from '../../src/main/peer/attention'
import { PeerPushNotifier, type PeerPushMessage, type PeerPushStore } from '../../src/main/peer/push'
import { clearPlan, getPending, stagePlan } from '../../src/main/plan-broker'
import { createChatAttentionSync, type ChatAttentionStatusMeta } from '../../src/main/remote-host/server/chat-attention'
import { registerSettingsIpc } from '../../src/main/settings-ipc'
import {
  clearConversationAttention,
  getConversation,
  getConversationAttentionState,
  getMaestroWorkerAlerts,
  listConversationsForAttention,
  markConversationAttention,
  setMaestroWorkerAlerts,
  updateConversationStatus,
} from '../../src/main/store'
import { hostKey, type HostId } from '../../src/shared/host-key'
import type { FleetPushRegistration } from '@maestrly/bot-fleet-protocol'

const REMOTE_HOST = 'host-remote-1' as HostId

function makePushStore(): PeerPushStore {
  const regs = new Map<string, FleetPushRegistration>([
    [
      'phone-1',
      {
        provider: 'expo',
        platform: 'ios',
        token: 'ExponentPushToken[phone-1]',
        locale: 'en',
        preferences: { waiting: true, replies: true, routines: true, errors: true },
        badgeOthers: 0,
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
    ],
  ])
  return {
    setPushRegistration: (id, reg) => {
      regs.set(id, reg)
      return true
    },
    getPushRegistration: (id) => regs.get(id) ?? null,
    deletePushRegistration: (id) => regs.delete(id),
    activePushRegistrations: () => [...regs.entries()].map(([deviceId, registration]) => ({ deviceId, registration })),
  }
}

describe('Maestro worker alerts suppression', () => {
  beforeEach(() => {
    playSound.mockClear()
    freshDb()
  })

  afterEach(() => {
    closeDb()
  })

  it('defaults maestroWorkerAlerts to false in the store and persists toggles via Settings IPC', async () => {
    expect(getMaestroWorkerAlerts()).toBe(false)

    const handlers = new Map<string, (...args: unknown[]) => unknown>()
    const listeners = new Map<string, (...args: unknown[]) => void>()
    registerSettingsIpc(
      {
        handle: (channel: string, fn: (...args: unknown[]) => unknown) => {
          handlers.set(channel, fn)
        },
        mhandle: (channel: string, fn: (...args: unknown[]) => unknown) => {
          handlers.set(channel, fn)
        },
        on: (channel: string, fn: (...args: unknown[]) => void) => {
          listeners.set(channel, fn)
        },
        mon: (channel: string, fn: (...args: unknown[]) => void) => {
          listeners.set(channel, fn)
        },
      } as never,
      {
        applySoundSettings: vi.fn(),
        isPreventSleepEnabled: () => true,
        setPreventSleepEnabled: vi.fn(),
      }
    )

    expect(handlers.get('chat:maestro-worker-alerts-get')?.()).toBe(false)
    listeners.get('chat:maestro-worker-alerts-set')?.({}, true)
    expect(getMaestroWorkerAlerts()).toBe(true)
    expect(handlers.get('chat:maestro-worker-alerts-get')?.()).toBe(true)
    listeners.get('chat:maestro-worker-alerts-set')?.({}, false)
    expect(getMaestroWorkerAlerts()).toBe(false)
  })

  it('suppresses completion/error/working/idle only for quiet Maestro turns while keeping permission prompts alerting', () => {
    expect(shouldSuppressMaestroWorkerStatus('ready', true, false)).toBe(true)
    expect(shouldSuppressMaestroWorkerStatus('error', true, false)).toBe(true)
    expect(shouldSuppressMaestroWorkerStatus('working', true, false)).toBe(true)
    expect(shouldSuppressMaestroWorkerStatus('idle', true, false)).toBe(true)
    expect(shouldSuppressMaestroWorkerStatus('waiting', true, false)).toBe(false)
    expect(shouldSuppressMaestroWorkerStatus('asking', true, false)).toBe(false)

    // Enabled setting or non-Maestro (manual) turns are never suppressed.
    expect(shouldSuppressMaestroWorkerStatus('ready', true, true)).toBe(false)
    expect(shouldSuppressMaestroWorkerStatus('error', true, true)).toBe(false)
    expect(shouldSuppressMaestroWorkerStatus('ready', false, false)).toBe(false)
    expect(shouldSuppressMaestroWorkerStatus('error', false, false)).toBe(false)
  })

  it('tracks active Maestro worker turns even after abort until cleared', () => {
    const token = {}
    const controller = new AbortController()
    recordMaestroWorkerTurn({
      token,
      conversationId: 'worker-1',
      orchestratorConversationId: 'orch-1',
      signal: controller.signal,
    })
    expect(currentMaestroWorkerTurn('worker-1')).not.toBeNull()
    expect(hasActiveMaestroWorkerTurn('worker-1')).toBe(true)

    controller.abort()
    expect(currentMaestroWorkerTurn('worker-1')).toBeNull()
    expect(hasActiveMaestroWorkerTurn('worker-1')).toBe(true)

    clearMaestroWorkerTurn('worker-1', token)
    expect(hasActiveMaestroWorkerTurn('worker-1')).toBe(false)
  })

  it('clears transient Maestro waiting attention marks only when leaving waiting under quiet mode', () => {
    const tracker = new MaestroWaitingAttentionTracker()

    // Non-Maestro waiting never registers transient clearing.
    tracker.recordPromptMark('manual-1', 'waiting', false, false)
    expect(tracker.consumeClear('manual-1', 'working', true)).toBe(false)

    // Quiet Maestro waiting registers and clears once when resuming work.
    tracker.recordPromptMark('worker-1', 'waiting', true, false)
    expect(tracker.consumeClear('worker-1', 'waiting', false)).toBe(false)
    expect(tracker.consumeClear('worker-1', 'working', true)).toBe(true)
    expect(tracker.consumeClear('worker-1', 'ready', true)).toBe(false)

    // If the user turns alerts ON mid-waiting, resuming does not suppress clearing of a normal mark.
    tracker.recordPromptMark('worker-2', 'waiting', true, false)
    expect(tracker.consumeClear('worker-2', 'working', false)).toBe(false)
  })

  it('silences sounds and desktop/remote notices for quiet Maestro turns while still alerting on waiting', () => {
    vi.useFakeTimers()
    try {
      const registry = new AgentRegistry()
      const shown: Array<{ key: string; body: string }> = []
      const dismissed: string[] = []
      const localNotices = new ConversationNotices({
        notices: {
          show: (notice) => shown.push({ key: notice.key, body: notice.body }),
          dismiss: (key) => dismissed.push(key),
        },
        sees: () => false,
        label: (id) => ({ name: `Conv ${id}` }),
        open: vi.fn(),
      })
      const remoteSounds: Array<[string, string]> = []
      const remoteAlerts = new HostConversationAlerts({
        notices: localNotices,
        play: (key, event) => remoteSounds.push([key, event]),
      })

      const emitQuiet = (id: string, status: 'working' | 'ready' | 'error' | 'waiting' | 'idle', maestro: boolean) => {
        const suppressAttention = shouldSuppressMaestroWorkerStatus(status, maestro, false)
        const opts = {
          ...(maestro ? { maestroWorker: true } : {}),
          ...(suppressAttention ? { suppressAttention: true } : {}),
        }
        if (status === 'working') registry.markWorking(id, opts)
        else if (status === 'ready') registry.markReady(id, suppressAttention, opts)
        else if (status === 'error') registry.markError(id, suppressAttention, opts)
        else if (status === 'waiting') registry.markWaiting(id, opts)
        else registry.markIdle(id, opts)
      }

      registry.on('status', ({ agentId, status, alert, suppressAttention }) => {
        localNotices.status(agentId, status, alert && !suppressAttention)
        remoteAlerts.event(REMOTE_HOST, 'agent:status', [{ agentId, status, alert: suppressAttention ? false : alert }])
      })

      // Quiet Maestro turn finishes and fails without sound or desktop/remote notifications.
      emitQuiet('w1', 'working', true)
      emitQuiet('w1', 'ready', true)
      emitQuiet('w1', 'working', true)
      emitQuiet('w1', 'error', true)
      expect(playSound).not.toHaveBeenCalled()
      expect(shown).toEqual([])
      expect(remoteSounds).toEqual([])

      // Permission prompt during a Maestro turn DOES alert locally and remotely.
      emitQuiet('w1', 'working', true)
      emitQuiet('w1', 'waiting', true)
      expect(playSound).toHaveBeenCalledTimes(1)
      expect(shown.map((n) => n.body)).toEqual(['notices.permission', 'notices.permission'])
      expect(remoteSounds).toEqual([[hostKey(REMOTE_HOST, 'w1'), 'permission']])

      // Resolving permission and finishing the Maestro turn produces no extra alerts.
      emitQuiet('w1', 'working', true)
      emitQuiet('w1', 'ready', true)
      expect(playSound).toHaveBeenCalledTimes(1)
      expect(shown).toHaveLength(2)
      expect(remoteSounds).toHaveLength(1)

      // Advance past sound dedupe window before manual turn.
      vi.advanceTimersByTime(3_000)

      // Manual turn in the same worker conversation alerts normally, then Maestro takes over and quiets again.
      emitQuiet('w1', 'working', false)
      emitQuiet('w1', 'ready', false)
      expect(playSound).toHaveBeenCalledTimes(2)
      expect(shown).toHaveLength(4)
      expect(remoteSounds).toHaveLength(2)

      vi.advanceTimersByTime(3_000)
      emitQuiet('w1', 'working', true)
      emitQuiet('w1', 'ready', true)
      expect(playSound).toHaveBeenCalledTimes(2)
      expect(shown).toHaveLength(4)
      expect(remoteSounds).toHaveLength(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('suppresses mobile push, badge, and attention entries for quiet Maestro turns, alerts on permission and clears once approved, and alerts on manual turns', async () => {
    const ws = makeWorkspace()
    const worker = makeConversation(ws.id, { name: 'Worker API' })
    const registry = new AgentRegistry()
    const permissions = new EventEmitter()
    const questions = new EventEmitter()
    const changes = new EventEmitter()
    const seen = new EventEmitter()
    const tracker = new MaestroWaitingAttentionTracker()
    const pushes: PeerPushMessage[] = []

    const hasUserPendingPlan = (id: string): boolean => {
      const plan = getPending(id)
      return plan !== null && !plan.managedByMaestro
    }

    // Mirror main/index.ts broadcastStatus ordering: update DB & attention mark before attention sync observes.
    registry.on(
      'status',
      (payload: { agentId: string; status: string; maestroWorker?: boolean; suppressAttention?: boolean }) => {
        const suppressAttention = payload.suppressAttention === true
        let clearMaestroWaiting = false
        if (
          !suppressAttention &&
          (payload.status === 'ready' ||
            payload.status === 'error' ||
            payload.status === 'asking' ||
            payload.status === 'waiting')
        ) {
          const marked = markConversationAttention(payload.agentId)
          if (marked) {
            tracker.recordPromptMark(
              payload.agentId,
              payload.status,
              payload.maestroWorker === true,
              getMaestroWorkerAlerts()
            )
          }
        } else {
          clearMaestroWaiting = tracker.consumeClear(payload.agentId, payload.status, suppressAttention)
        }
        updateConversationStatus(payload.agentId, payload.status as never)
        if (clearMaestroWaiting) {
          if (clearConversationAttention(payload.agentId)) changes.emit('change', payload.agentId)
          seen.emit('seen', payload.agentId)
        }
      }
    )

    let clock = 1_000
    const nextNow = () => (clock += 100)
    const pushNotifier = new PeerPushNotifier({
      store: makePushStore(),
      sender: {
        send: async (messages) => {
          pushes.push(...messages)
          return messages.map(() => ({ ok: true }))
        },
      },
      computerName: () => 'Dev Mac',
      attentionCount: () => hub.count(),
      now: nextNow,
      windowMs: 0,
    })

    const hub = new PeerAttentionHub({
      source: {
        permissions,
        questions,
        watchStatuses: (listener) => {
          const onStatus = ({
            agentId,
            status,
            suppressAttention,
          }: {
            agentId: string
            status: string
            suppressAttention?: boolean
          }) => listener(agentId, status, suppressAttention ? { suppressAttention: true } : undefined)
          registry.on('status', onStatus)
          return () => registry.off('status', onStatus)
        },
        conversation: (id) => getConversation(id),
        listConversationsForAttention,
        conversationState: (id) => {
          const state = getConversationAttentionState(id)
          if (!state) return null
          return {
            status: state.status,
            marked: state.marked,
            hasPendingPlan: hasUserPendingPlan(id),
            eligible: !state.archived && !state.routine,
            routine: !state.archived && state.routine,
          }
        },
        hasPendingPlan: hasUserPendingPlan,
        routineRun: () => null,
        watchChanges: (listener) => {
          changes.on('change', listener)
          return () => changes.off('change', listener)
        },
        watchSeen: (listener) => {
          seen.on('seen', listener)
          return () => seen.off('seen', listener)
        },
        clearMark: clearConversationAttention,
        emitAttention: (id, attention) => {
          if (!attention) changes.emit('change', id)
        },
      },
      onNotify: ({ conversationId, name, kind, routine }) => {
        void pushNotifier.chat(conversationId, name, kind, { routine })
      },
    })
    hub.start()

    const emitTurnStatus = (status: 'working' | 'ready' | 'error' | 'waiting' | 'idle', maestroWorker: boolean) => {
      const suppressAttention = shouldSuppressMaestroWorkerStatus(status, maestroWorker, getMaestroWorkerAlerts())
      const opts = {
        ...(maestroWorker ? { maestroWorker: true } : {}),
        ...(suppressAttention ? { suppressAttention: true } : {}),
      }
      if (status === 'working') registry.markWorking(worker.id, opts)
      else if (status === 'ready') registry.markReady(worker.id, suppressAttention, opts)
      else if (status === 'error') registry.markError(worker.id, suppressAttention, opts)
      else if (status === 'waiting') registry.markWaiting(worker.id, opts)
      else registry.markIdle(worker.id, opts)
    }

    try {
      // 1. Quiet Maestro turn completes (even with a Maestro-managed plan) -> no push, badge = 0, no attention mark.
      emitTurnStatus('working', true)
      stagePlan({
        agentId: worker.id,
        cwd: worker.cwd,
        plan: '# Plan',
        managedByMaestro: { orchestratorConversationId: 'orch-1' },
      })
      emitTurnStatus('ready', true)
      await Promise.resolve()
      expect(pushes).toHaveLength(0)
      expect(hub.count()).toBe(0)
      expect(getConversationAttentionState(worker.id)?.marked).toBe(false)
      clearPlan(worker.id)

      // 2. Quiet Maestro turn fails -> still no push, badge = 0.
      emitTurnStatus('working', true)
      emitTurnStatus('error', true)
      await Promise.resolve()
      expect(pushes).toHaveLength(0)
      expect(hub.count()).toBe(0)

      // 3. Quiet Maestro turn pauses for permission -> alerts (push + badge = 1), then clears when approved and finishes quietly.
      emitTurnStatus('working', true)
      emitTurnStatus('waiting', true)
      permissions.emit('asked', { conversationId: worker.id, id: 'perm-1' })
      await Promise.resolve()
      expect(pushes).toHaveLength(1)
      expect(pushes[0]?.body).toBe('Needs your approval')
      expect(pushes[0]?.badge).toBe(1)
      expect(hub.count()).toBe(1)
      expect(getConversationAttentionState(worker.id)?.marked).toBe(true)

      emitTurnStatus('working', true)
      expect(hub.count()).toBe(0)
      expect(getConversationAttentionState(worker.id)?.marked).toBe(false)

      emitTurnStatus('ready', true)
      await Promise.resolve()
      expect(pushes).toHaveLength(1)
      expect(hub.count()).toBe(0)

      // 4. User sends a manual turn in the same worker conversation -> alerts on completion!
      emitTurnStatus('working', false)
      emitTurnStatus('ready', false)
      await Promise.resolve()
      expect(pushes).toHaveLength(2)
      expect(pushes[1]?.body).toBe('Finished its turn')
      expect(pushes[1]?.badge).toBe(1)
      expect(hub.count()).toBe(1)

      // User sees the manual reply, then orchestrator resumes operating the worker -> quiet again!
      hub.seen(hub.snapshot().entries.map((entry) => entry.key))
      expect(hub.count()).toBe(0)

      emitTurnStatus('working', true)
      emitTurnStatus('ready', true)
      await Promise.resolve()
      expect(pushes).toHaveLength(2)
      expect(hub.count()).toBe(0)

      // 5. Turning maestroWorkerAlerts ON re-enables Maestro worker alerts immediately.
      setMaestroWorkerAlerts(true)
      emitTurnStatus('working', true)
      emitTurnStatus('ready', true)
      await Promise.resolve()
      expect(pushes).toHaveLength(3)
      expect(pushes[2]?.body).toBe('Finished its turn')
      expect(hub.count()).toBe(1)
    } finally {
      clearPlan(worker.id)
      hub.stop()
    }
  })

  it('suppresses chat attention sync on workspaces hosts for quiet Maestro turns while keeping permission events', () => {
    const permissions = new EventEmitter()
    const questions = new EventEmitter()
    const statuses = new EventEmitter()
    const published: Array<{ conversationId: string; kind: string }> = []
    const cleared: string[] = []
    const state = { status: 'idle', marked: false }

    const sync = createChatAttentionSync({
      permissions,
      questions,
      watchStatuses: (listener) => {
        const onStatus = (id: string, status: string, meta?: ChatAttentionStatusMeta) => listener(id, status, meta)
        statuses.on('status', onStatus)
        return () => statuses.off('status', onStatus)
      },
      conversation: (id) => ({ name: `Worker ${id}` }),
      hasPendingPlan: () => false,
      conversationState: () => ({ ...state, hasPendingPlan: false, eligible: true }),
      publish: ({ conversationId, kind }) => published.push({ conversationId, kind }),
      publishCleared: (conversationId) => cleared.push(conversationId),
    })

    try {
      state.status = 'working'
      statuses.emit('status', 'w1', 'working', { suppressAttention: true })
      state.status = 'ready'
      statuses.emit('status', 'w1', 'ready', { suppressAttention: true })
      state.status = 'working'
      statuses.emit('status', 'w1', 'working', { suppressAttention: true })
      state.status = 'error'
      statuses.emit('status', 'w1', 'error', { suppressAttention: true })
      expect(published).toEqual([])

      // Permission prompt still publishes and clears when work resumes.
      state.status = 'waiting'
      state.marked = true
      permissions.emit('asked', { conversationId: 'w1' })
      expect(published).toEqual([{ conversationId: 'w1', kind: 'waiting' }])

      state.status = 'working'
      state.marked = false
      statuses.emit('status', 'w1', 'working', { suppressAttention: true })
      expect(cleared).toEqual(['w1'])

      // Manual turn publishes finished.
      state.status = 'ready'
      state.marked = true
      statuses.emit('status', 'w1', 'ready')
      expect(published).toEqual([
        { conversationId: 'w1', kind: 'waiting' },
        { conversationId: 'w1', kind: 'finished' },
      ])
    } finally {
      sync.stop()
    }
  })
})
