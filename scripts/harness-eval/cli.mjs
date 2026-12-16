import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { join } from 'node:path'
import { restrict, executables, kit } from './environment.mjs'
import { cliMetrics } from './metrics.mjs'

export function argsFor(provider, model, effort, { text, mode }, session) {
  const readOnly = mode === 'ask'
  // Nested bubblewrap cannot mount in the VM. Landlock enforces Ask vs Agent below.
  if (provider === 'codex')
    return [
      'exec',
      '--sandbox',
      'danger-full-access',
      '--model',
      model,
      '-c',
      'model_reasoning_effort="' + effort + '"',
      '--json',
      ...(session ? ['resume', session] : []),
      text,
    ]
  const common = ['--model', model, '--effort', effort, '--output-format', 'stream-json']
  if (provider === 'claude')
    return [
      ...common,
      '--verbose',
      '--permission-mode',
      readOnly ? 'plan' : 'acceptEdits',
      ...(session ? ['--resume', session] : []),
      '-p',
      text,
    ]
  return [
    ...common,
    '--mode',
    readOnly ? 'plan' : 'accept-edits',
    ...(session ? ['--conversation', session] : []),
    '-p',
    text,
  ]
}
export function cli(job, env) {
  let session
  let started = false
  return {
    async turn(provider, step) {
      if (started && !session) throw Error('Missing CLI session id')
      started = true
      const model = job.models[provider]
      const exe = job.dry ? process.execPath : executables(job.runtime)[provider]
      const runtime = provider === 'codex' ? job.runtime : exe
      const args = argsFor(provider, model, job.effort, step, session)
      if (job.dry) args.unshift(join(kit, 'fake-cli.mjs'), provider)
      const execution = promisify(execFile)(restrict, args, {
        cwd: job.repo,
        maxBuffer: 8_000_000,
        env: {
          ...env,
          EVAL_EXEC: exe,
          EVAL_WRITE: [env.HOME, env.TMPDIR, ...(step.mode === 'ask' ? [] : [job.repo])].join(':'),
          EVAL_READ: [job.repo, job.dry ? kit : runtime].join(':'),
        },
      })
      execution.child.stdin.end()
      const { stdout, code } = await execution.catch((e) => {
        if (e.stdout) return e
        throw Error(provider + ' process failed (' + e.code + ')')
      })
      const events = stdout
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line))
      const parsed = cliMetrics(events, model)
      if (code) parsed.result.failed = true
      session = parsed.session
      return parsed.result
    },
  }
}
