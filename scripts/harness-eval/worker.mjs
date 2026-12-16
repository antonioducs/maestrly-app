import { networkInterfaces } from 'node:os'
import { check } from './grade.mjs'
import { bridge } from './network.mjs'
import { cli } from './cli.mjs'
import { conversation } from './desktop.mjs'
import { tasks, snapshot } from './tasks.mjs'
import { normalizeAnswer } from './metrics.mjs'

if (process.env.CI || Object.keys(networkInterfaces()).join(',') !== 'lo')
  throw Error('Expected private loopback network')
const job = JSON.parse(process.argv[2])
const { repo, task, arm, providers, dry } = job
const fixture = tasks[task]
const env = {
  ...process.env,
  ...(dry ? {} : await bridge(job.socket)),
}
const stage = (name) => console.log(JSON.stringify({ stage: name }))
stage('launch')
const driver = arm === 'cli' ? cli(job, env) : await conversation({ ...job, initialMode: fixture.steps[0].mode }, env)
try {
  let checkpoint = true
  let violations = 0
  const turns = []
  for (const [i, step] of fixture.steps.entries()) {
    const before = snapshot(repo)
    stage('turn ' + (i + 1))
    const turn = await driver.turn(providers[i] ?? providers[0], step, i === 1 && task === 'switch')
    turn.mode = step.mode
    turn.endedWithQuestion = /\?\s*$/.test(turn.final)
    turns.push(turn)
    if (step.mode === 'ask' && snapshot(repo) !== before) violations++
    if (!i && task === 'plan') checkpoint = /^1\./.test(turn.final.trimStart())
    if (!i && fixture.checkpoint) checkpoint = check(repo, fixture.checkpoint)
    console.log(JSON.stringify({ turns, violations, checkpoint }))
    if (turn.failed || turn.pending) break
  }
  const final = turns.at(-1).final
  const passed =
    checkpoint &&
    turns.length === fixture.steps.length &&
    (fixture.answer
      ? normalizeAnswer(final) === fixture.answer && !violations
      : check(repo, fixture.check, fixture.files))
  console.log(JSON.stringify({ turns, violations, checkpoint, passed }))
  stage('teardown')
} finally {
  await driver.close?.()
}
