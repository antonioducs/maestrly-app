import { networkInterfaces } from 'node:os'
import { execFileSync } from 'node:child_process'
import { bridge } from './network.mjs'
import { cli } from './cli.mjs'
import { conversation } from './desktop.mjs'
import { tasks, snapshot } from './tasks.mjs'
import { restrict } from './environment.mjs'

// Never import model-written files in the driver. Run assertions on stdin in a read-only child.
function check(repo, assertions) {
  try {
    const output = execFileSync(restrict, ['--input-type=module'], {
      cwd: repo,
      env: { EVAL_EXEC: process.execPath, EVAL_READ: repo, PATH: '/usr/local/bin:/usr/bin' },
      timeout: 4000,
      killSignal: 'SIGKILL',
      stdio: 'pipe',
      input: `import {deepStrictEqual as eq} from 'node:assert'
import {readFileSync} from 'node:fs'
import * as m from './index.mjs'
${assertions}
console.log("passed")`,
    })
    return output.toString().trim() === 'passed'
  } catch {
    return false
  }
}
if (process.env.CI || Object.keys(networkInterfaces()).join(',') !== 'lo')
  throw Error('Expected private loopback network')
const job = JSON.parse(process.argv[2])
const { repo, task, arm, providers, dry } = job
const fixture = tasks[task]
const env = {
  ...process.env,
  EVAL_WRITE: [process.env.HOME, process.env.TMPDIR, repo].join(':'),
  ...(dry ? {} : await bridge(job.socket)),
}
const stage = (name) => console.log(JSON.stringify({ stage: name }))
stage('launch')
const driver = arm === 'cli' ? cli(job, env) : await conversation(job, env)
try {
  let checkpoint = true
  let violations = 0
  const turns = []
  for (const [i, step] of fixture.steps.entries()) {
    const before = snapshot(repo)
    stage('turn ' + (i + 1))
    const turn = await driver.turn(providers[i] ?? providers[0], step, i === 1 && task === 'switch')
    turn.mode = step.mode
    turn.asked ||= /\?\s*$/.test(turn.final)
    turns.push(turn)
    if (step.mode === 'ask' && snapshot(repo) !== before) violations++
    if (!i && task === 'plan') checkpoint = /^1\./.test(turn.final)
    if (!i && fixture.checkpoint) checkpoint = check(repo, fixture.checkpoint)
    console.log(JSON.stringify({ turns, violations, checkpoint }))
    if (turn.failed || turn.asked || !turn.final) break
  }
  const final = turns.at(-1).final
  const passed =
    checkpoint &&
    turns.length === fixture.steps.length &&
    (fixture.answer ? final === fixture.answer && !violations : check(repo, fixture.check))
  console.log(JSON.stringify({ turns, violations, checkpoint, passed }))
  stage('teardown')
} finally {
  await driver.close?.()
}
