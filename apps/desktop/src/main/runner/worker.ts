import {
  FLEET_RUNNER_LIMITS,
  FLEET_RUNNER_TRANSFER_LIMITS,
  type FleetRunnerAssignedSpec,
  type FleetRunnerCapabilities,
  type FleetRunnerError,
  type FleetRunnerJobEvent,
  type FleetRunnerJobLogPage,
  type FleetRunnerManifest,
  fleetRunnerErrorSchema,
} from '@maestrly/bot-fleet-protocol'
import { mkdir } from 'node:fs/promises'
import type { RunnerClearStorageInput } from '../../shared/runner'
import { isTransientApiError, RunnerApiError, type RunnerJobApi } from './api'
import { assembleJobFolder } from './assemble'
import { BlobCache } from './blob-cache'
import { isDiskFull, RunnerJobError } from './errors'
import type { RunnerExecutor, RunnerExecutorUsage } from './executor'
import { readLogPage } from './log-page'
import { RunnerLogPump, type RunnerLogPumpOptions, redactEnvValues } from './log-pump'
import { collectRunnerOutputs, packRunnerOutputs } from './outputs'
import { abortableSleep } from './sleep'
import { removeTree, type RunnerNamedCacheEntry, type RunnerStorage } from './storage'
import { type RunnerUploadOptions, uploadRunnerOutputs } from './upload'

/** What a job is doing now, for the settings list: fetching its inputs, running, sending outputs, or ending. */
export type RunnerJobPhase = 'preparing' | 'running' | 'uploading' | 'finishing'

/**
 * What a running job uses on this computer, as its executor last sampled it: CPU as a percentage of one logical CPU
 * (400 is four of them), the memory its processes hold now and the most they held, and how many processes it has.
 */
export interface RunnerJobUsage {
  cpuPercent: number
  memoryBytes: number
  peakMemoryBytes: number
  processes: number
  /** When it was sampled, in milliseconds since the epoch. */
  at: number
}

export interface RunnerJobView {
  serverId: string
  botId: string
  jobId: string
  /** The first line of the command. */
  command: string
  state: RunnerJobPhase
  /** When this computer took the job, in milliseconds since the epoch. */
  startedAt: number
  /** While its command runs, once sampled. */
  usage: RunnerJobUsage | null
}

/** How a job that ran on this computer ended, as this computer saw it. */
export type RunnerHistoryOutcome = 'succeeded' | 'failed' | 'cancelled'

/** A job that ended on this computer, kept with the end of its log for the settings list. */
export interface RunnerHistoryEntry {
  serverId: string
  botId: string
  jobId: string
  /** The first line of the command, with the job's variable values hidden. */
  command: string
  outcome: RunnerHistoryOutcome
  exitCode: number | null
  error: FleetRunnerError | null
  /** In milliseconds since the epoch. */
  startedAt: number
  endedAt: number
  /** The most memory its processes held, and the CPU time they used; null when never sampled. */
  peakMemoryBytes: number | null
  cpuSeconds: number | null
}

/** How many ended jobs a runner keeps, newest first. */
export const RUNNER_HISTORY_MAX = 20

export interface RunnerSettings {
  accepting: boolean
  /** Jobs at once. */
  slots: number
  /** Total bytes of input blobs and named caches kept across jobs, all bots together. */
  storageCapBytes: number
  /** Hours unused input blobs are kept before expiring; null keeps them until the cap evicts them. */
  blobRetentionHours: number | null
  /** Days unused named caches are kept before expiring; null keeps them until the cap evicts them. */
  cacheRetentionDays: number | null
  executor: 'native' | 'container'
}

export interface RunnerWorkerDeps {
  storage: RunnerStorage
  /** The executor the runner is configured for. */
  executors: () => RunnerExecutor
  settings: () => RunnerSettings
  capabilities: () => Promise<FleetRunnerCapabilities>
  /** The routes of a paired server, or null when this computer is not paired with it. */
  api: (serverId: string) => RunnerJobApi | null
  /** Keeps the computer awake until the returned function is called. */
  holdAwake?: () => () => void
  /** Removes Container cache volumes when one named cache or a scope's caches are evicted or cleared. */
  onCacheRemoved?: (scope: string, cacheName?: string) => Promise<void>
  now?: () => number
  /**
   * The interface refreshes: `jobs` when the jobs, the history or the storage changed, `usage` when only what a running
   * job uses did, which leaves the storage as it was.
   */
  onChange?: (what: 'jobs' | 'usage') => void
  /** Timings the tests shorten. */
  tuning?: {
    sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
    upload?: Partial<Omit<RunnerUploadOptions, 'signal'>>
    log?: Partial<Pick<RunnerLogPumpOptions, 'intervalMs' | 'sendBytes' | 'backoff'>>
    /** How long `start` waits for the gateways to hear about jobs a restart ended. */
    restartFinishWaitMs?: number
    /** How often expired blobs and named caches are swept in the background; 0 disables the timer. */
    sweepIntervalMs?: number
  }
}

type Outcome = { exitCode: number | null; error: FleetRunnerError | null }
type Step = 'transfer' | 'command' | 'outputs'

interface HeldJob {
  serverId: string
  botId: string
  jobId: string
  key: string
  scope: string
  spec: FleetRunnerAssignedSpec
  phase: RunnerJobPhase
  step: Step
  startedAt: number
  abort: AbortController
  /** What its command used at the last sample; shown while the command runs. */
  usage: RunnerJobUsage | null
  peakMemoryBytes: number | null
  cpuSeconds: number | null
  /** When usage was last sent to the gateway and last announced to the interface. */
  usageSentAt: number | null
  usageNotifiedAt: number | null
  /** The end of its log is in the history: that copy is read from now on, the job's folder is going away. */
  logKept: boolean
  /** Stopped on request: by the bot, the owner, or a link that went away. */
  cancelled: boolean
  /** The gateway no longer expects anything of the job: no result is sent for it. */
  forgotten: boolean
  /** The result is on its way: the gateway counts the slot free, and so does this computer. */
  ending: boolean
  exitCode: number | null
  release: (() => void) | null
  task: Promise<void>
}

interface PersistedJob {
  serverId: string
  botId: string
  jobId: string
  key: string
  startedAt: number
  /** The first line of the command, for the history entry a restart makes of it. */
  command?: string
}

const RESTART_MESSAGE = 'The Maestrly app on the runner computer restarted while the job was running.'
const RESTART_FINISH_WAIT_MS = 10_000
const MESSAGE_MAX = 900
/** How much of a job's log its history entry keeps. */
const HISTORY_LOG_BYTES = 1024 * 1024
/** How often the interface hears of a job's new usage, at most. */
const USAGE_CHANGE_MS = 2_000
/** How often expired blobs and named caches are swept in the background. */
const STORAGE_SWEEP_INTERVAL_MS = 30 * 60_000
const HOUR_MS = 3_600_000
const DAY_MS = 86_400_000
const cacheKey = (scope: string, name: string): string => `${scope}\0${name}`
const idOf = (serverId: string, jobId: string): string => `${serverId}\n${jobId}`
const clip = (text: string): string => (text.length > MESSAGE_MAX ? `${text.slice(0, MESSAGE_MAX)}…` : text)

function parseHistory(value: unknown): RunnerHistoryEntry[] {
  const entries = (value as { entries?: unknown } | null)?.entries
  if (!Array.isArray(entries)) return []
  const number = (item: unknown): item is number => typeof item === 'number' && Number.isFinite(item)
  const optional = (item: unknown): item is number | null => item === null || number(item)
  return entries
    .flatMap((item): RunnerHistoryEntry[] => {
      const error =
        item?.error === null ? { success: true as const, data: null } : fleetRunnerErrorSchema.safeParse(item?.error)
      const valid =
        typeof item?.serverId === 'string' &&
        typeof item.botId === 'string' &&
        typeof item.jobId === 'string' &&
        typeof item.command === 'string' &&
        (item.outcome === 'succeeded' || item.outcome === 'failed' || item.outcome === 'cancelled') &&
        (item.exitCode === null || Number.isInteger(item.exitCode)) &&
        error.success &&
        number(item.startedAt) &&
        number(item.endedAt) &&
        optional(item.peakMemoryBytes) &&
        optional(item.cpuSeconds)
      if (!valid) return []
      return [
        {
          serverId: item.serverId,
          botId: item.botId,
          jobId: item.jobId,
          command: item.command,
          outcome: item.outcome,
          exitCode: item.exitCode,
          error: error.data,
          startedAt: item.startedAt,
          endedAt: item.endedAt,
          peakMemoryBytes: item.peakMemoryBytes,
          cpuSeconds: item.cpuSeconds,
        },
      ]
    })
    .slice(0, RUNNER_HISTORY_MAX)
}

function parsePersisted(value: unknown): PersistedJob[] {
  const jobs = (value as { jobs?: unknown } | null)?.jobs
  if (!Array.isArray(jobs)) return []
  return jobs.filter(
    (job): job is PersistedJob =>
      typeof job?.serverId === 'string' &&
      typeof job.botId === 'string' &&
      typeof job.jobId === 'string' &&
      typeof job.key === 'string'
  )
}

/**
 * Takes the bots' jobs of every paired gateway and runs them: it reports whether this computer takes jobs, accepts the
 * jobs the gateway sends while it has a free slot, fetches each job's inputs through the blob cache, runs the command
 * with the configured executor, sends the outputs and the log back, and ends the job with its result. The jobs it holds
 * are written to disk so that, after a restart, the gateways hear that those jobs ended with `runner_restarted`.
 */
export class RunnerWorker {
  private readonly held = new Map<string, HeldJob>()
  private readonly connections = new Set<string>()
  /** Blobs each preparing job needs, which eviction leaves alone. */
  private readonly pins = new Map<string, Set<string>>()
  private readonly reports = new Map<string, Promise<void>>()
  private readonly dirtyReports = new Set<string>()
  private readonly reportFailures = new Map<string, number>()
  private readonly retryingReports = new Set<string>()
  private readonly shutdown = new AbortController()
  private stateWrites: Promise<void> = Promise.resolve()
  /** The jobs that ended here, newest first; changes go through `historyWrites`, one at a time. */
  private ended: RunnerHistoryEntry[] = []
  private historyWrites: Promise<void> = Promise.resolve()
  /** Evictions and manual clears run one at a time so concurrent sweeps and clears never race. */
  private storageOps: Promise<unknown> = Promise.resolve()
  private sweepTimer: NodeJS.Timeout | null = null
  private stopped = false

  constructor(private readonly deps: RunnerWorkerDeps) {}

  private now(): number {
    return (this.deps.now ?? Date.now)()
  }
  private sleep(ms: number, signal?: AbortSignal): Promise<void> {
    const wait = this.deps.tuning?.sleep ?? abortableSleep
    return wait(ms, signal ? AbortSignal.any([signal, this.shutdown.signal]) : this.shutdown.signal)
  }
  private changed(what: 'jobs' | 'usage' = 'jobs'): void {
    try {
      this.deps.onChange?.(what)
    } catch {
      // A failing interface does not stop the jobs.
    }
  }

  /**
   * Loads what the last run left: its jobs ended with the app, so each is finished with `runner_restarted` (a gateway
   * that cannot be reached finds out when this computer reports), goes into the history with what is left of its log,
   * and every job folder is deleted.
   */
  async start(): Promise<void> {
    const { storage } = this.deps
    const left = parsePersisted(await storage.readState().catch(() => null))
    await this.loadHistory()
    for (const job of left) await this.addHistory(this.restartEntry(job), this.logOf(job.key))
    await BlobCache.sweepTemporary(storage.blobsRoot())
    await storage.removeAllJobs()
    await storage.writeState({ jobs: [] })
    await this.sweepStorage({ notify: false }).catch(() => undefined)
    const sweepInterval = this.deps.tuning?.sweepIntervalMs ?? STORAGE_SWEEP_INTERVAL_MS
    if (sweepInterval > 0 && !this.stopped) {
      this.sweepTimer = setInterval(() => {
        if (!this.stopped) void this.sweepStorage().catch(() => undefined)
      }, sweepInterval)
      this.sweepTimer.unref?.()
    }
    const finished = left.map((job) =>
      Promise.resolve()
        .then(() =>
          this.deps.api(job.serverId)?.finish(job.jobId, {
            exitCode: null,
            error: { code: 'runner_restarted', message: RESTART_MESSAGE },
          })
        )
        .catch(() => undefined)
    )
    let timer: NodeJS.Timeout | undefined
    await Promise.race([
      Promise.all(finished),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, this.deps.tuning?.restartFinishWaitMs ?? RESTART_FINISH_WAIT_MS)
        timer.unref?.()
      }),
    ])
    clearTimeout(timer)
    this.changed()
  }

  /** A gateway's event stream opened or reopened: tells it what this computer is and which of its jobs it holds. */
  async connected(serverId: string): Promise<void> {
    if (this.stopped) return
    this.connections.add(serverId)
    await this.report(serverId)
  }

  /** The settings changed: every connected gateway hears the new state. */
  async refresh(): Promise<void> {
    await Promise.all([...this.connections].map((serverId) => this.report(serverId)))
  }

  disconnected(serverId: string): void {
    this.connections.delete(serverId)
  }

  private report(serverId: string): Promise<void> {
    const running = this.reports.get(serverId)
    if (running) {
      this.dirtyReports.add(serverId)
      return running
    }
    const run = (async () => {
      await Promise.resolve()
      try {
        do {
          this.dirtyReports.delete(serverId)
          await this.reportOnce(serverId)
        } while (this.dirtyReports.has(serverId) && !this.stopped)
      } catch {
        // A report that could not even be made is tried again like one the gateway did not get.
        this.retryReport(serverId)
      } finally {
        this.reports.delete(serverId)
      }
    })()
    this.reports.set(serverId, run)
    return run
  }

  private async reportOnce(serverId: string): Promise<void> {
    const api = this.deps.api(serverId)
    if (!api || !this.connections.has(serverId)) return
    let capabilities: FleetRunnerCapabilities | null = null
    try {
      capabilities = await this.deps.capabilities()
    } catch {
      // A computer that cannot tell what it is takes no jobs.
    }
    const jobs = [...this.held.values()]
      .filter((job) => job.serverId === serverId && !job.forgotten)
      .map((job) => job.jobId)
      .slice(0, FLEET_RUNNER_LIMITS.slotsMax * 4)
    try {
      const { stop } = await api.report({
        accepting: this.deps.settings().accepting && capabilities !== null,
        capabilities,
        jobs,
      })
      this.reportFailures.delete(serverId)
      for (const jobId of stop) {
        const job = this.held.get(idOf(serverId, jobId))
        if (job) this.stopJob(job, true)
      }
    } catch {
      this.retryReport(serverId)
    }
  }

  /** A report the gateway did not get leaves this computer invisible to it: try again, with growing pauses. */
  private retryReport(serverId: string): void {
    if (this.stopped || this.retryingReports.has(serverId)) return
    const failures = this.reportFailures.get(serverId) ?? 0
    this.reportFailures.set(serverId, failures + 1)
    this.retryingReports.add(serverId)
    this.sleep(Math.min(60_000, 1_000 * 2 ** failures)).then(
      () => {
        this.retryingReports.delete(serverId)
        if (this.connections.has(serverId) && !this.stopped) void this.report(serverId)
      },
      () => this.retryingReports.delete(serverId)
    )
  }

  private reportAll(): void {
    for (const serverId of this.connections) void this.report(serverId)
  }

  /** A job from a gateway. It is taken only when this computer accepts jobs, has a free slot, and is in time. */
  handleJob(serverId: string, event: FleetRunnerJobEvent): void {
    if (this.stopped || this.held.has(idOf(serverId, event.jobId))) return
    const settings = this.deps.settings()
    if (!settings.accepting || this.busySlots() >= settings.slots) return
    const acceptBy = Date.parse(event.acceptBy)
    if (!(acceptBy > this.now())) return
    const api = this.deps.api(serverId)
    if (!api) return
    const job: HeldJob = {
      serverId,
      botId: event.botId,
      jobId: event.jobId,
      key: this.deps.storage.jobKey(serverId, event.jobId),
      scope: this.deps.storage.scope(serverId, event.botId),
      spec: event.spec,
      phase: 'preparing',
      step: 'transfer',
      startedAt: this.now(),
      abort: new AbortController(),
      usage: null,
      peakMemoryBytes: null,
      cpuSeconds: null,
      usageSentAt: null,
      usageNotifiedAt: null,
      logKept: false,
      cancelled: false,
      forgotten: false,
      ending: false,
      exitCode: null,
      release: null,
      task: Promise.resolve(),
    }
    this.held.set(idOf(serverId, event.jobId), job)
    job.task = this.run(job, api, acceptBy).catch(() => undefined)
    this.changed()
  }

  /** Jobs that take a slot: not those whose result is on its way, nor those the gateway let go of. */
  private busySlots(): number {
    return [...this.held.values()].filter((job) => !job.ending && !job.forgotten).length
  }

  /** A gateway asks to stop a job. */
  handleCancel(serverId: string, jobId: string): void {
    const job = this.held.get(idOf(serverId, jobId))
    if (job) this.stopJob(job, false)
  }

  /** The owner stops a job from the settings. */
  cancel(serverId: string, jobId: string): void {
    this.handleCancel(serverId, jobId)
  }

  private stopJob(job: HeldJob, forget: boolean): void {
    job.cancelled = true
    job.forgotten ||= forget
    job.abort.abort()
  }

  /** The jobs this computer holds, for the settings list. */
  jobs(): RunnerJobView[] {
    return [...this.held.values()].map((job) => ({
      serverId: job.serverId,
      botId: job.botId,
      jobId: job.jobId,
      command: this.commandLine(job),
      state: job.phase,
      startedAt: job.startedAt,
      usage: job.phase === 'running' && job.usage ? { ...job.usage } : null,
    }))
  }

  /** The jobs that ended on this computer, newest first: at most `RUNNER_HISTORY_MAX`. */
  history(): RunnerHistoryEntry[] {
    return this.ended.map((entry) => ({ ...entry, error: entry.error && { ...entry.error } }))
  }

  /**
   * A piece of the log of a job this computer holds (as it grows) or ran lately (the end of it, as kept; see
   * `readLogPage`); null for a job it does not know.
   */
  async log(
    serverId: string,
    jobId: string,
    offset: number | null,
    limit?: number
  ): Promise<FleetRunnerJobLogPage | null> {
    const { storage } = this.deps
    const job = this.held.get(idOf(serverId, jobId))
    // A job enters the history after the end of its log is kept, but before `logKept` is set: from then on, that copy.
    const ended = this.ended.some((entry) => entry.serverId === serverId && entry.jobId === jobId)
    if (job && !job.logKept && !ended) return readLogPage(storage.logFile(job.key), offset, limit)
    const key = this.keyOf(serverId, jobId)
    if (!key || !ended) return null
    return readLogPage(storage.historyLog(key), offset, limit)
  }

  /** The storage name of a job, or null for an id that is not one. */
  private keyOf(serverId: string, jobId: string): string | null {
    try {
      return this.deps.storage.jobKey(serverId, jobId)
    } catch {
      return null
    }
  }

  /** A job's live log file; null when its key is not a storage name. */
  private logOf(key: string): string | null {
    try {
      return this.deps.storage.logFile(key)
    } catch {
      return null
    }
  }

  private commandLine(job: HeldJob): string {
    const line = job.spec.command.split(/\r?\n/).find((candidate) => candidate.trim()) ?? ''
    return redactEnvValues(line.trim().slice(0, 200), job.spec.env)
  }

  private runStorageOp<T>(action: () => Promise<T>): Promise<T> {
    const next = this.storageOps.then(action, action)
    this.storageOps = next.catch(() => undefined)
    return next
  }

  private activeCacheKeys(): Set<string> {
    const active = new Set<string>()
    for (const job of this.held.values())
      for (const cache of job.spec.caches) active.add(cacheKey(job.scope, cache.name))
    return active
  }

  /**
   * Enforces TTL expiration and the unified total storage cap across blobs and named caches, leaving blobs pinned by
   * preparing jobs and caches mounted by running jobs untouched. Returns total bytes freed.
   */
  async sweepStorage(options: { capBytes?: number; notify?: boolean } = {}): Promise<number> {
    return this.runStorageOp(async () => {
      const { storage } = this.deps
      const settings = this.deps.settings()
      const cap = options.capBytes ?? settings.storageCapBytes
      const blobTtlMs = settings.blobRetentionHours === null ? null : settings.blobRetentionHours * HOUR_MS
      const cacheTtlMs = settings.cacheRetentionDays === null ? null : settings.cacheRetentionDays * DAY_MS
      const nowMs = this.now()
      const pinned = this.pinned()
      const activeCaches = this.activeCacheKeys()
      const blobs = new BlobCache(storage.blobsRoot(), '_')
      let freed = 0

      if (blobTtlMs !== null) freed += await blobs.pruneExpired(blobTtlMs, pinned, nowMs)

      const allCaches = await storage.listNamedCaches()
      const remainingCaches: RunnerNamedCacheEntry[] = []
      for (const entry of allCaches) {
        if (cacheTtlMs !== null && nowMs - entry.lastUsedAt >= cacheTtlMs && !activeCaches.has(cacheKey(entry.scope, entry.name))) {
          await storage.clearCache(entry.scope, entry.name)
          await this.deps.onCacheRemoved?.(entry.scope, entry.name).catch(() => undefined)
          freed += entry.bytes
        } else {
          remainingCaches.push(entry)
        }
      }

      let cacheBytes = remainingCaches.reduce((sum, entry) => sum + entry.bytes, 0)
      let blobBytes = await blobs.bytes()

      if (blobBytes + cacheBytes > cap) {
        // Drop any single inactive cache that exceeds the total cap by itself first so one runaway cache never wipes
        // healthy caches of other bots.
        const fittingCaches: RunnerNamedCacheEntry[] = []
        for (const entry of remainingCaches) {
          if (entry.bytes > cap && !activeCaches.has(cacheKey(entry.scope, entry.name))) {
            await storage.clearCache(entry.scope, entry.name)
            await this.deps.onCacheRemoved?.(entry.scope, entry.name).catch(() => undefined)
            cacheBytes -= entry.bytes
            freed += entry.bytes
          } else {
            fittingCaches.push(entry)
          }
        }

        // Next evict unpinned input blobs (LRU) before dropping reusable named caches.
        if (blobBytes + cacheBytes > cap && blobBytes > 0) {
          const targetBlobs = Math.max(0, cap - cacheBytes)
          const freedBlobs = await blobs.evict(targetBlobs, pinned)
          blobBytes -= freedBlobs
          freed += freedBlobs
        }

        // Finally evict inactive named caches (oldest lastUsedAt first) until total storage fits within the cap.
        if (blobBytes + cacheBytes > cap) {
          fittingCaches.sort(
            (a, b) => a.lastUsedAt - b.lastUsedAt || a.scope.localeCompare(b.scope) || a.name.localeCompare(b.name)
          )
          for (const entry of fittingCaches) {
            if (blobBytes + cacheBytes <= cap) break
            if (activeCaches.has(cacheKey(entry.scope, entry.name))) continue
            await storage.clearCache(entry.scope, entry.name)
            await this.deps.onCacheRemoved?.(entry.scope, entry.name).catch(() => undefined)
            cacheBytes -= entry.bytes
            freed += entry.bytes
          }
        }
      }

      if (freed > 0 && options.notify !== false) this.changed()
      return freed
    })
  }

  /** Deletes the named caches of one bot's scope, or of every scope; a scope with a job running is left alone. */
  async clearCaches(scope?: string): Promise<void> {
    await this.clearStorage({ kind: 'caches', ...(scope !== undefined ? { scope } : {}) })
  }

  /** Deletes the chosen portion of local runner storage, sparing active jobs' caches and pinned blobs. */
  async clearStorage(target: RunnerClearStorageInput): Promise<void> {
    await this.runStorageOp(async () => {
      const { storage } = this.deps
      const busy = new Set([...this.held.values()].map((job) => job.scope))
      const activeCaches = this.activeCacheKeys()
      const blobs = new BlobCache(storage.blobsRoot(), '_')

      switch (target.kind) {
        case 'cache':
          if (!activeCaches.has(cacheKey(target.scope, target.name))) {
            await storage.clearCache(target.scope, target.name)
            await this.deps.onCacheRemoved?.(target.scope, target.name).catch(() => undefined)
          }
          break
        case 'caches': {
          const scopes = target.scope === undefined ? await storage.scopes() : [target.scope]
          for (const candidate of scopes) {
            if (busy.has(candidate)) continue
            await storage.clearCaches(candidate)
            await this.deps.onCacheRemoved?.(candidate).catch(() => undefined)
          }
          break
        }
        case 'blobs':
          await blobs.clearBlobs(this.pinned(), target.scope)
          break
        case 'scope':
          if (!busy.has(target.scope)) {
            await storage.clearScope(target.scope)
            await this.deps.onCacheRemoved?.(target.scope).catch(() => undefined)
          }
          break
        case 'all': {
          await blobs.clearBlobs(this.pinned())
          const scopes = await storage.scopes()
          for (const candidate of scopes) {
            if (busy.has(candidate)) continue
            await storage.clearScope(candidate)
            await this.deps.onCacheRemoved?.(candidate).catch(() => undefined)
          }
          break
        }
      }
      this.changed()
    })
  }

  /** A bot's link was removed: its jobs stop, and this computer forgets its blobs, caches and the history of its jobs. */
  async removeBot(serverId: string, botId: string): Promise<void> {
    const jobs = [...this.held.values()].filter((job) => job.serverId === serverId && job.botId === botId)
    for (const job of jobs) this.stopJob(job, true)
    await Promise.allSettled(jobs.map((job) => job.task))
    await this.dropHistory(serverId, botId)
    await this.deps.storage.clearScope(this.deps.storage.scope(serverId, botId))
    this.changed()
  }

  /**
   * Stops every job and waits for their commands to end. The jobs stay written to disk: the next `start` reports them
   * as ended by a restart.
   */
  async stop(): Promise<void> {
    this.stopped = true
    if (this.sweepTimer) clearInterval(this.sweepTimer)
    this.sweepTimer = null
    this.shutdown.abort()
    const jobs = [...this.held.values()]
    for (const job of jobs) job.abort.abort()
    await Promise.allSettled(jobs.map((job) => job.task))
    await this.storageOps.catch(() => undefined)
    await this.stateWrites
    await this.historyWrites
  }

  private persist(): Promise<void> {
    const write = async () => {
      const jobs: PersistedJob[] = [...this.held.values()].map((job) => ({
        serverId: job.serverId,
        botId: job.botId,
        jobId: job.jobId,
        key: job.key,
        startedAt: job.startedAt,
        command: this.commandLine(job),
      }))
      await this.deps.storage.writeState({ jobs })
    }
    // A state that cannot be written costs the report after a restart, not the job.
    this.stateWrites = this.stateWrites.then(write).catch(() => undefined)
    return this.stateWrites
  }

  /** Runs one job from accepting it to ending it. Never rejects. */
  private async run(job: HeldJob, api: RunnerJobApi, acceptBy: number): Promise<void> {
    try {
      job.release = this.deps.holdAwake?.() ?? null
    } catch {
      job.release = null
    }
    let outcome: Outcome | null = null
    let accepted = false
    try {
      await this.persist()
      accepted = await this.accept(job, api, acceptBy)
      if (accepted) {
        this.changed()
        this.reportAll()
        outcome = await this.execute(job, api)
      }
    } catch (error) {
      outcome = this.failureOf(job, error)
    }
    // An app that is quitting leaves the job on disk, to be reported by the next start.
    if (!this.stopped) {
      if (accepted && outcome) {
        const endedAt = this.now()
        if (!job.forgotten) await this.finish(job, api, outcome)
        // The log is kept before the folder that holds it goes. A job that was never accepted never ran here.
        await this.keep(job, outcome, endedAt)
      }
      await this.deps.storage.removeJob(job.key).catch(() => undefined)
      this.held.delete(idOf(job.serverId, job.jobId))
      await this.sweepStorage({ notify: false }).catch(() => undefined)
      await this.persist()
      this.changed()
      this.reportAll()
    }
    try {
      job.release?.()
    } catch {
      // Nothing more to release.
    }
  }

  /** Whether the gateway took this computer's word that it runs the job. */
  private async accept(job: HeldJob, api: RunnerJobApi, acceptBy: number): Promise<boolean> {
    try {
      await this.retry(() => api.accept(job.jobId), acceptBy - this.now(), 500)
      return true
    } catch {
      // Not accepted in time, or the gateway gave the job back: it is not ours.
      return false
    }
  }

  /** Calls `action` again after a failure of the network or the gateway, for at most `limitMs`. */
  private async retry<T>(action: () => Promise<T>, limitMs: number, baseMs: number, signal?: AbortSignal): Promise<T> {
    const started = this.now()
    for (let attempt = 0; ; attempt++) {
      try {
        return await action()
      } catch (error) {
        if (!isTransientApiError(error) || this.stopped || this.now() - started >= limitMs) throw error
        await this.sleep(Math.min(30_000, baseMs * 2 ** attempt), signal)
      }
    }
  }

  private async execute(job: HeldJob, api: RunnerJobApi): Promise<Outcome> {
    const { storage } = this.deps
    await mkdir(storage.jobDir(job.key), { recursive: true })
    const pump = new RunnerLogPump({
      api,
      jobId: job.jobId,
      file: storage.logFile(job.key),
      env: job.spec.env,
      sleep: this.deps.tuning?.sleep,
      ...this.deps.tuning?.log,
    })
    let outcome: Outcome
    try {
      outcome = await this.process(job, api, pump)
    } catch (error) {
      outcome = this.failureOf(job, error)
      if (outcome.error && !job.cancelled) pump.write(Buffer.from(`\n[runner] ${outcome.error.message}\n`))
    }
    if (!this.stopped) await pump.flush().catch(() => false)
    await pump.close()
    return outcome
  }

  private async process(job: HeldJob, api: RunnerJobApi, pump: RunnerLogPump): Promise<Outcome> {
    const { storage } = this.deps
    const { spec } = job
    const { signal } = job.abort
    const workDir = storage.workDir(job.key)
    const aborted = () => {
      signal.throwIfAborted()
    }

    const manifest = await this.retry(
      () => api.manifest(job.jobId, signal),
      FLEET_RUNNER_LIMITS.lostGraceMs,
      1_000,
      signal
    )
    if (manifest.jobId !== job.jobId)
      throw new RunnerJobError('transfer_failed', 'The job manifest is for another job.')
    await this.fetchInputs(job, api, manifest, workDir)
    aborted()

    job.step = 'command'
    job.phase = 'running'
    this.changed()
    const cacheNames = spec.caches.map((cache) => cache.name)
    if (cacheNames.length) await storage.touchCaches(job.scope, cacheNames, this.now()).catch(() => undefined)
    let result: Awaited<ReturnType<RunnerExecutor['run']>>
    try {
      result = await this.deps.executors().run({
        jobId: job.jobId,
        serverId: job.serverId,
        botId: job.botId,
        scope: job.scope,
        folder: spec.folder,
        workDir,
        command: spec.command,
        env: spec.env,
        caches: spec.caches.map((cache) => ({
          name: cache.name,
          path: cache.path,
          dir: storage.cacheDir(job.scope, cache.name),
        })),
        image: spec.image,
        timeoutMs: spec.timeoutMinutes * 60_000,
        onOutput: (chunk) => pump.write(chunk),
        onUsage: (usage) => this.recordUsage(job, api, usage),
        signal,
      })
    } finally {
      if (cacheNames.length) await storage.touchCaches(job.scope, cacheNames, this.now()).catch(() => undefined)
    }
    job.exitCode = result.exitCode
    if (job.cancelled || result.cancelled) return { exitCode: null, error: null }
    if (result.error) return { exitCode: null, error: result.error }

    job.step = 'outputs'
    job.phase = 'uploading'
    this.changed()
    await this.retry(() => api.progress(job.jobId), FLEET_RUNNER_LIMITS.lostGraceMs, 1_000, signal)
    const ended = this.endedBy(job, result.exitCode, result.timedOut)
    if (result.timedOut) pump.write(Buffer.from(`\n[runner] ${ended.error?.message}\n`))
    // The log goes into the archive whole, so what was held back in case it completed a secret is released first.
    await pump.flush().catch(() => false)
    const entries = await collectRunnerOutputs(workDir, spec.outputs, manifest)
    let packed: Awaited<ReturnType<typeof packRunnerOutputs>>
    try {
      packed = await packRunnerOutputs(workDir, entries, storage.outputsFile(job.key), {
        extras: [{ name: `.maestrly/runner-jobs/${job.jobId}.log`, file: storage.logFile(job.key) }],
        signal,
      })
    } catch (error) {
      // The log still returns, through the log route; the outputs do not.
      if (error instanceof RunnerJobError && error.code === 'outputs_too_large')
        return { exitCode: result.exitCode, error: { code: error.code, message: error.message } }
      throw error
    }
    await uploadRunnerOutputs(api, job.jobId, storage.outputsFile(job.key), packed, {
      signal,
      ...this.deps.tuning?.upload,
      sleep: this.deps.tuning?.upload?.sleep ?? ((ms, abort) => this.sleep(ms, abort)),
    })
    return ended
  }

  private endedBy(job: HeldJob, exitCode: number | null, timedOut: boolean): Outcome {
    if (timedOut)
      return {
        exitCode,
        error: { code: 'timeout', message: `The command was stopped after ${job.spec.timeoutMinutes} minutes.` },
      }
    if (exitCode === null)
      return { exitCode, error: { code: 'exit_code', message: 'The command was ended by a signal.' } }
    return { exitCode, error: null }
  }

  /** Brings the job's inputs to its work folder: the blobs the cache lacks, then the folder built from the cache. */
  private async fetchInputs(
    job: HeldJob,
    api: RunnerJobApi,
    manifest: FleetRunnerManifest,
    workDir: string
  ): Promise<void> {
    const { storage } = this.deps
    const { signal } = job.abort
    const sizes = new Map<string, number>()
    for (const entry of manifest.entries) {
      if (entry.kind !== 'file') continue
      if (sizes.get(entry.sha256) !== undefined && sizes.get(entry.sha256) !== entry.size)
        throw new RunnerJobError('transfer_failed', 'The job manifest gives one file two sizes.')
      sizes.set(entry.sha256, entry.size)
    }
    const cache = new BlobCache(storage.blobsRoot(), job.scope)
    this.pins.set(job.key, new Set(sizes.keys()))
    try {
      await storage.remember(job.serverId, job.botId)
      for (const batch of this.batches(cache.missing(sizes.keys()), sizes))
        await this.fetchBatch(job, api, cache, batch, sizes)
      await cache.touch(sizes.keys())
      await this.sweepStorage({ notify: false })
      signal.throwIfAborted()
      await removeTree(workDir)
      await assembleJobFolder(manifest, cache, workDir)
    } finally {
      this.pins.delete(job.key)
    }
  }

  private pinned(): Set<string> {
    return new Set([...this.pins.values()].flatMap((digests) => [...digests]))
  }

  /** The digests split into requests of bounded count and size; a blob larger than the bound goes alone. */
  private batches(digests: readonly string[], sizes: ReadonlyMap<string, number>): string[][] {
    const batches: string[][] = []
    let current: string[] = []
    let bytes = 0
    for (const digest of digests) {
      const size = sizes.get(digest) ?? 0
      if (
        current.length &&
        (current.length >= FLEET_RUNNER_TRANSFER_LIMITS.blobBatchDigestsMax ||
          bytes + size > FLEET_RUNNER_TRANSFER_LIMITS.blobBatchBytesMax)
      ) {
        batches.push(current)
        current = []
        bytes = 0
      }
      current.push(digest)
      bytes += size
    }
    if (current.length) batches.push(current)
    return batches
  }

  /**
   * Asks for a batch of blobs, again for those that did not arrive whole. A request the gateway or the network failed
   * is repeated while they stay unavailable; asks that bring nothing new are limited to the allowed attempts.
   */
  private async fetchBatch(
    job: HeldJob,
    api: RunnerJobApi,
    cache: BlobCache,
    batch: string[],
    sizes: ReadonlyMap<string, number>
  ): Promise<void> {
    const { signal } = job.abort
    let remaining = batch
    let fruitless = 0
    let freed = false
    let lastError = ''
    while (remaining.length) {
      if (fruitless >= FLEET_RUNNER_TRANSFER_LIMITS.blobBatchAttempts)
        throw new RunnerJobError(
          'transfer_failed',
          lastError || `${remaining.length} files of the job did not arrive intact after ${fruitless} attempts.`
        )
      const asked = remaining.length
      try {
        const stream = await this.retry(
          () => api.blobs(job.jobId, remaining, signal),
          FLEET_RUNNER_LIMITS.lostGraceMs,
          1_000,
          signal
        )
        await cache.ingest(stream, new Map(remaining.map((digest) => [digest, sizes.get(digest) ?? 0])), signal)
      } catch (error) {
        signal.throwIfAborted()
        if (isDiskFull(error)) {
          if (freed) throw new RunnerJobError('runner_disk_full', 'This computer is out of disk space.')
          // Everything the other jobs do not need (both blobs and inactive caches) goes before the job is given up.
          freed = true
          await this.sweepStorage({ capBytes: 0, notify: false })
          continue
        }
        if (error instanceof RunnerApiError)
          throw new RunnerJobError('transfer_failed', `The job's files were refused: ${error.message}`)
        lastError = `The job's files could not be fetched: ${(error as Error).message}`
      }
      remaining = cache.missing(remaining)
      if (remaining.length < asked) fruitless = 0
      else {
        fruitless++
        await this.sleep(Math.min(10_000, 1_000 * fruitless), signal)
      }
    }
  }

  /** Sends the job's result, trying again while the gateway does not answer. */
  private async finish(job: HeldJob, api: RunnerJobApi, outcome: Outcome): Promise<void> {
    // The gateway frees the slot when it gets the result and may send the next job before the answer comes back.
    job.ending = true
    job.phase = 'finishing'
    this.changed()
    const error = this.sentError(job, outcome)
    try {
      await this.retry(
        () => api.finish(job.jobId, { exitCode: outcome.exitCode, error }),
        FLEET_RUNNER_LIMITS.lostGraceMs,
        1_000
      )
    } catch {
      // The gateway already ended the job, or it will count it lost after its grace period.
    }
  }

  /** The error as the gateway gets it: clipped, with no value of the job's env in its message. */
  private sentError(job: HeldJob, outcome: Outcome): FleetRunnerError | null {
    return (
      outcome.error && {
        code: outcome.error.code,
        message: clip(redactEnvValues(outcome.error.message, job.spec.env)),
      }
    )
  }

  /**
   * What the executor sampled of the running command: kept for the settings list (which hears of it at most every two
   * seconds) and sent to the gateway at most every `usageIntervalMs`. Sending is best effort: a sample the gateway does
   * not take is not repeated, and nothing about it delays or fails the job.
   */
  private recordUsage(job: HeldJob, api: RunnerJobApi, sample: RunnerExecutorUsage): void {
    if (job.step !== 'command') return
    const at = this.now()
    const count = (value: number): number => (Number.isFinite(value) ? Math.max(0, value) : 0)
    const memoryBytes = Math.round(count(sample.memoryBytes))
    job.peakMemoryBytes = Math.max(job.peakMemoryBytes ?? 0, memoryBytes)
    job.cpuSeconds = count(sample.cpuSeconds)
    const usage: RunnerJobUsage = {
      cpuPercent: Math.min(409_600, Math.round(count(sample.cpuPercent) * 10) / 10),
      memoryBytes,
      peakMemoryBytes: job.peakMemoryBytes,
      processes: Math.round(count(sample.processes)),
      at,
    }
    job.usage = usage
    // A clock that was set back counts as time passed.
    const due = (last: number | null, everyMs: number): boolean => last === null || at < last || at - last >= everyMs
    if (due(job.usageNotifiedAt, USAGE_CHANGE_MS)) {
      job.usageNotifiedAt = at
      this.changed('usage')
    }
    if (job.forgotten || !due(job.usageSentAt, FLEET_RUNNER_LIMITS.usageIntervalMs)) return
    job.usageSentAt = at
    const body = {
      cpuPercent: usage.cpuPercent,
      memoryBytes: usage.memoryBytes,
      peakMemoryBytes: usage.peakMemoryBytes,
      processes: usage.processes,
    }
    void Promise.resolve()
      .then(() => api.usage(job.jobId, body, job.abort.signal))
      .catch(() => undefined)
  }

  /** Adds a job that ended to the history, with the end of its log. */
  private async keep(job: HeldJob, outcome: Outcome, endedAt: number): Promise<void> {
    const error = this.sentError(job, outcome)
    const entry: RunnerHistoryEntry = {
      serverId: job.serverId,
      botId: job.botId,
      jobId: job.jobId,
      command: this.commandLine(job),
      outcome: !error && outcome.exitCode === 0 ? 'succeeded' : job.cancelled && !error ? 'cancelled' : 'failed',
      exitCode: outcome.exitCode,
      error,
      startedAt: job.startedAt,
      endedAt,
      peakMemoryBytes: job.peakMemoryBytes,
      cpuSeconds: job.cpuSeconds,
    }
    await this.addHistory(entry, this.deps.storage.logFile(job.key))
    job.logKept = true
  }

  /** The history entry of a job that a restart ended. */
  private restartEntry(job: PersistedJob): RunnerHistoryEntry {
    return {
      serverId: job.serverId,
      botId: job.botId,
      jobId: job.jobId,
      command: typeof job.command === 'string' ? job.command : '',
      outcome: 'failed',
      exitCode: null,
      error: { code: 'runner_restarted', message: RESTART_MESSAGE },
      startedAt: Number.isFinite(job.startedAt) ? job.startedAt : this.now(),
      endedAt: this.now(),
      peakMemoryBytes: null,
      cpuSeconds: null,
    }
  }

  private async loadHistory(): Promise<void> {
    const { storage } = this.deps
    this.ended = parseHistory(await storage.readHistory().catch(() => null))
    const keys = this.ended.flatMap((entry) => this.keyOf(entry.serverId, entry.jobId) ?? [])
    await storage.pruneHistoryLogs(new Set(keys)).catch(() => undefined)
  }

  /** Runs one change of the history after the ones before it: they share a file and the logs beside it. */
  private changeHistory(change: () => Promise<void>): Promise<void> {
    this.historyWrites = this.historyWrites.then(change).catch(() => undefined)
    return this.historyWrites
  }

  private async writeHistory(): Promise<void> {
    await this.deps.storage.writeHistory({ entries: this.ended })
    this.changed()
  }

  /**
   * Puts an entry first in the history, keeping the end of the log at `logFile` for it; entries past the limit are
   * dropped with their logs.
   */
  private addHistory(entry: RunnerHistoryEntry, logFile: string | null): Promise<void> {
    return this.changeHistory(async () => {
      const key = this.keyOf(entry.serverId, entry.jobId)
      if (!key) return
      // A failing copy costs the entry its log, not its place.
      if (logFile) await this.deps.storage.keepLog(logFile, key, HISTORY_LOG_BYTES).catch(() => false)
      const entries = [
        entry,
        ...this.ended.filter((item) => item.serverId !== entry.serverId || item.jobId !== entry.jobId),
      ]
      const dropped = entries.splice(RUNNER_HISTORY_MAX)
      this.ended = entries
      await Promise.all(dropped.map((item) => this.dropLog(item)))
      await this.writeHistory()
    })
  }

  /** Forgets the history of one bot's jobs and their logs. */
  private dropHistory(serverId: string, botId: string): Promise<void> {
    return this.changeHistory(async () => {
      const own = (entry: RunnerHistoryEntry) => entry.serverId === serverId && entry.botId === botId
      const dropped = this.ended.filter(own)
      if (!dropped.length) return
      this.ended = this.ended.filter((entry) => !own(entry))
      await Promise.all(dropped.map((item) => this.dropLog(item)))
      await this.writeHistory()
    })
  }

  private async dropLog(entry: RunnerHistoryEntry): Promise<void> {
    const key = this.keyOf(entry.serverId, entry.jobId)
    if (key) await this.deps.storage.removeHistoryLog(key).catch(() => undefined)
  }

  /** How a failure ends a job: a stop is not a failure, and nothing in the message may be a value of the job's env. */
  private failureOf(job: HeldJob, error: unknown): Outcome {
    if (job.cancelled) return { exitCode: null, error: null }
    const fail = (code: FleetRunnerError['code'], message: string): Outcome => ({
      exitCode: job.exitCode,
      error: { code, message: clip(redactEnvValues(message, job.spec.env)) },
    })
    if (error instanceof RunnerJobError) return fail(error.code, error.message)
    if (isDiskFull(error)) return fail('runner_disk_full', 'This computer is out of disk space.')
    const detail = error instanceof Error ? error.message : String(error)
    if (error instanceof RunnerApiError) return fail('transfer_failed', `The gateway refused a request: ${detail}`)
    if (job.step === 'command') return fail('executor_unavailable', `The command could not run: ${detail}`)
    const what =
      job.step === 'transfer' ? "The job's files could not be prepared" : "The job's outputs could not be sent"
    return fail('transfer_failed', `${what}: ${detail.replaceAll(this.deps.storage.root, '<runner folder>')}`)
  }
}
