import { parseArgs } from 'node:util'
import { join } from 'node:path'
import { mkdtempSync, rmSync, appendFileSync, readFileSync, realpathSync } from 'node:fs'
import { execFileSync, spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { once } from 'node:events'
import { tasks, init, suiteTasks } from './tasks.mjs'
import { totals } from './metrics.mjs'
import { gateway } from './network.mjs'
import { environment, base, root, kit, directory, installedRuntimes, materializedCodex } from './environment.mjs'

process.umask(0o077)
const { values: v } = parseArgs({
  options: {
    'dry-run': { type: 'boolean' },
    suite: { type: 'string', default: 'smoke' },
    live: { type: 'boolean' },
    task: { type: 'string' },
    arm: { type: 'string' },
    provider: { type: 'string' },
    effort: { type: 'string', default: 'high' },
    timeout: { type: 'string', default: '300' },
    switch: { type: 'string', default: 'codex,claude' },
    // Shows worker stderr in live runs to diagnose setup failures. It may include runtime logs.
    verbose: { type: 'boolean' },
  },
})
const dry = Boolean(v['dry-run'])
if (dry === Boolean(v.live) || process.env.CI) throw Error('Outside CI, specify exactly one of --dry-run or --live')
const models = { codex: 'gpt-6.3-astra', claude: 'claude-opus-5-5', antigravity: 'gemini-4-neon' }
const providers = Object.keys(models)
const pair = v.switch.split(',')
const timeout = Number(v.timeout) * 1000
if (
  !Number.isInteger(timeout) ||
  timeout < 1000 ||
  timeout > 3600000 ||
  !['low', 'medium', 'high'].includes(v.effort) ||
  pair.length !== 2 ||
  pair[0] === pair[1] ||
  pair.some((p) => !providers.includes(p))
)
  throw Error('Bad timeout, switch or effort')
const jobs = []
for (const provider of providers) {
  for (const arm of ['maestrly', 'cli']) {
    for (const task of suiteTasks(v.suite)) {
      if ((v.task && task !== v.task) || (v.arm && v.arm !== arm) || (v.provider && provider !== v.provider)) continue
      const switching = task === 'switch'
      if (switching && (arm === 'cli' || provider !== pair[0])) continue
      jobs.push({ task, arm, providers: switching ? pair : [provider], effort: v.effort, dry, models })
    }
  }
}
if (!jobs.length) throw Error('No matching evaluation jobs')
// The isolated Maestrly installs the latest compatible runtimes; the CLI arm and the unpackaged desktop's Codex
// (materializedCodex) must run those same binaries.
function runtimeVersions() {
  if (dry) return null
  const installed = installedRuntimes()
  const expected = { codex: installed.codex.version, antigravity: installed.antigravity.version }
  let synced = null
  try {
    synced = JSON.parse(readFileSync(join(base, 'runtime', 'versions.json'), 'utf8'))
  } catch {}
  let linked = null
  try {
    linked = realpathSync(materializedCodex)
  } catch {}
  if (JSON.stringify(synced) !== JSON.stringify(expected) || linked !== realpathSync(installed.codex.dir))
    throw Error(
      'CLI runtime ' +
        JSON.stringify(synced) +
        ' or the desktop Codex link differs from Maestrly ' +
        JSON.stringify(expected) +
        ': run node sync-runtime.mjs'
    )
  return expected
}
runtimeVersions()
const revision = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim()
const output = join(directory(join(base, 'results')), (dry ? 'dry' : 'live') + '-' + Date.now() + '.jsonl')
console.log(output)
let interrupted = false
let worker
for (const signal of ['SIGINT', 'SIGTERM'])
  process.on(signal, () => {
    interrupted = true
    worker?.kill('SIGKILL')
  })
for (const job of jobs) {
  const work = mkdtempSync('/tmp/harness-eval-')
  const repo = join(work, 'repo')
  const home = dry ? join(work, 'home') : join(base, job.arm === 'cli' ? job.providers[0] : 'maestrly')
  const socket = join(work, 'gateway')
  const start = Date.now()
  const runtimes = runtimeVersions()
  const denied = new Set()
  const server = dry ? null : await gateway(socket, (host) => denied.add(host))
  try {
    const fixture = init(repo, tasks[job.task])
    const env = environment(home, join(work, 'tmp'))
    const cmd = [
      'timeout',
      '--signal=KILL',
      String(timeout / 1000),
      process.execPath,
      join(kit, 'worker.mjs'),
      // HOME changes inside the namespace. Resolve the shared read-only runtime before spawning.
      JSON.stringify({ ...job, repo, socket, runtime: join(base, 'runtime') }),
    ]
    if (job.arm === 'maestrly') cmd.unshift('xvfb-run', '-a')
    worker = spawn(
      'unshare',
      [
        '--map-current-user',
        '--keep-caps',
        '--net',
        '--pid',
        '--fork',
        '--kill-child',
        'sh',
        '-ec',
        'ip link set lo up; status=0; setpriv --ambient-caps=-all --inh-caps=-all "$@" || status=$?; sleep 0.2; exit $status',
        'worker',
        ...cmd,
      ],
      {
        env,
        cwd: work,
        stdio: ['ignore', 'pipe', dry || v.verbose ? 'inherit' : 'pipe'],
      }
    )
    let result = {}
    let stage = 'sandbox'
    const done = once(worker, 'close')
    worker.stderr?.resume()
    let error = null
    const timer = setTimeout(() => {
      error = 'timeout'
      worker.kill('SIGKILL')
    }, timeout + 5000)
    for await (const line of createInterface({ input: worker.stdout })) {
      if (line.startsWith('{')) {
        const update = JSON.parse(line)
        if (update.stage) stage = update.stage
        else result = update
      }
    }
    const [code] = await done
    clearTimeout(timer)
    const { turns = [], passed = false, violations = null, checkpoint = null } = result
    if (code === 137) error = 'timeout'
    if (code !== 0 || result.passed == null) error ??= interrupted ? 'interrupted' : 'failed at ' + stage
    if (turns.some((t) => t.failed)) error ??= 'provider failed'
    const final = turns.at(-1)?.final ?? ''
    const completed = Boolean(
      !error && final.trim() && turns.length === tasks[job.task].steps.length && !turns.some((t) => t.asked)
    )
    const row = {
      revision,
      suite: v.suite,
      fixture,
      dry,
      task: job.task,
      arm: job.arm,
      model: job.providers.map((p) => models[p]).join(' -> '),
      effort: job.effort,
      runtimes,
      passed,
      completed,
      violations,
      checkpoint,
      turns: turns.length,
      asked: turns.some((t) => t.asked),
      endedWithQuestion: turns.some((t) => t.endedWithQuestion),
      ...totals(turns),
      ms: Date.now() - start,
      final,
      details: turns,
      error,
    }
    appendFileSync(output, JSON.stringify(row) + '\n')
    const ok = passed && completed && !violations
    console.log(row.arm, row.model, row.task, ok ? 'PASS' : 'FAIL', row.ms + 'ms', error ?? '')
    if (v.verbose && denied.size) console.log('  gateway refused:', [...denied].join(', '))
    if (!ok) process.exitCode = 1
  } finally {
    server?.close()
    rmSync(work, { recursive: true, force: true, maxRetries: 3 })
  }
  if (interrupted) break
}
