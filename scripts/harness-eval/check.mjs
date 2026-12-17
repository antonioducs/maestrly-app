import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { connect } from 'node:net'
import { join } from 'node:path'
import test from 'node:test'
import { argsFor, cli } from './cli.mjs'
import { environment, kit, restrict } from './environment.mjs'
import { cliMetrics, desktopMetrics, totals, normalizeAnswer } from './metrics.mjs'
import { gateway } from './network.mjs'
import { check } from './grade.mjs'
import { reply } from './fixtures.mjs'
import { init, snapshot, tasks, suiteTasks } from './tasks.mjs'

function temp(t) {
  const dir = mkdtempSync('/tmp/kit-check-')
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('no implicit live execution, ambiguous switch or CI', () => {
  for (const args of [
    [],
    ['--live', '--dry-run'],
    ['--dry-run', '--switch', 'claude,claude'],
    ['--dry-run', '--arm', 'invalid'],
    ['--dry-run', '--suite', 'invalid'],
    ['--dry-run', '--task', 'coverage'],
  ]) {
    const proc = spawnSync(process.execPath, [join(kit, 'run.mjs'), ...args])
    assert.equal(proc.status, 1)
    assert.equal(proc.stdout.length, 0)
  }
  const proc = spawnSync(process.execPath, [join(kit, 'run.mjs'), '--dry-run'], { env: { CI: 'true' } })
  assert.equal(proc.status, 1)
  assert.match(proc.stderr.toString(), /Outside CI/)
})

test('fresh fixtures are identical and snapshots include untracked edits', (t) => {
  const dir = temp(t)
  const repo = join(dir, 'one')
  assert.equal(init(repo, tasks.investigate), init(join(dir, 'two'), tasks.investigate))
  const before = snapshot(repo)
  writeFileSync(join(repo, 'untracked'), 'write')
  assert.notEqual(snapshot(repo), before)
})

test('clean environment and Landlock confine fixture writes and hide the kit', (t) => {
  const dir = temp(t)
  const env = environment(join(dir, 'home'), join(dir, 'tmp'))
  assert.equal(env.OPENAI_API_KEY, undefined)
  const repo = join(dir, 'repo')
  init(repo, tasks.limit)
  for (const writable of [true, false]) {
    const output = execFileSync(
      restrict,
      [
        '-e',
        `
      const fs=require('node:fs'), assert=require('node:assert/strict')
      assert.throws(()=>fs.readFileSync(process.argv[1]),{code:'EACCES'})
      assert.throws(()=>fs.writeFileSync('../outside','bad'),{code:'EACCES'})
      const write=()=>fs.writeFileSync('inside','ok')
      if(${writable})write()
      else assert.throws(write,{code:'EACCES'})
      console.log('ok')`,
        join(kit, 'tasks.mjs'),
      ],
      { cwd: repo, env: { ...env, EVAL_EXEC: process.execPath, EVAL_READ: repo, EVAL_WRITE: writable ? repo : '' } }
    )
    assert.equal(output.toString().trim(), 'ok')
  }
})

test('proxy refuses non-provider tunnels without connecting', async (t) => {
  const path = join(temp(t), 'proxy')
  const proxy = await gateway(path)
  t.after(() => proxy.close())
  for (const host of ['example.invalid:443', 'chatgpt.com:1234', 'api.anthropic.com.example.invalid:443']) {
    const client = connect(path)
    client.write('CONNECT ' + host + ' HTTP/1.1\r\nHost: ' + host + '\r\n\r\n')
    client.resume()
    await once(client, 'close')
    assert.equal(client.bytesRead, 0)
  }
})

test('CLI plan continuation carries the same prompt, effort, model and session', () => {
  for (const provider of ['codex', 'claude', 'antigravity']) {
    const step = tasks.plan.steps[1]
    const args = argsFor(provider, 'selected', 'medium', step, 'session')
    assert.equal(args.at(-1), step.text)
    assert.ok(args.includes('session') && args.includes('selected') && args.join(' ').includes('medium'))
  }
})

test('Codex counts completed tools once and separates cached tokens', () => {
  const { session, result } = cliMetrics(
    [
      { type: 'thread.started', thread_id: 'thread' },
      { type: 'item.started', item: { type: 'command_execution' } },
      { type: 'item.completed', item: { type: 'command_execution' } },
      { type: 'item.completed', item: { type: 'agent_message', text: 'done' } },
      { type: 'turn.completed', usage: { input_tokens: 15, cached_input_tokens: 4, output_tokens: 7 } },
    ],
    'model'
  )
  assert.equal(session, 'thread')
  assert.equal(result.final, 'done')
  assert.deepEqual(totals([result]), { input: 11, cacheRead: 4, output: 7, invalidToolCalls: 0, toolCalls: 1 })
})

test('streamed CLI result detects requests and invalid calls', () => {
  const { result } = cliMetrics(
    [
      { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'AskUserQuestion' }] } },
      { type: 'user', message: { content: [{ type: 'tool_result', is_error: true, content: 'invalid tool input' }] } },
      { type: 'result', result: 'help', usage: { input_tokens: 8, cache_read_input_tokens: 4 } },
    ],
    'model'
  )
  assert.equal(result.input, 8)
  assert.equal(result.invalidToolCalls, 1)
  assert.ok(result.asked)
  assert.ok(cliMetrics([], 'model').result.failed)
})

test('Antigravity stream-json counts tools, questions, usage and the conversation', () => {
  const step = (index, type, state, extra = {}) => ({
    event: 'step_update',
    step_update: { conversation_id: 'conv', step_index: index, step_type: type, state, ...extra },
  })
  const { session, result } = cliMetrics(
    [
      { event: 'init', init: { model: 'model' } },
      step(0, 'user_input', 'DONE'),
      step(1, 'tool', 'ACTIVE', { tool_name: 'read_file' }),
      step(1, 'tool', 'DONE', { tool_name: 'read_file' }),
      step(2, 'tool', 'ACTIVE', { tool_name: 'ask_question' }),
      step(2, 'tool', 'DONE', { tool_name: 'ask_question' }),
      {
        event: 'result',
        result: {
          conversation_id: 'conv',
          status: 'SUCCESS',
          response: 'amber:green\n',
          usage: { input_tokens: 14, output_tokens: 5, cache_read_tokens: 9 },
        },
      },
    ],
    'model'
  )
  assert.equal(session, 'conv')
  assert.equal(normalizeAnswer(result.final), 'amber:green')
  assert.deepEqual(totals([result]), { input: 14, cacheRead: 9, output: 5, invalidToolCalls: 0, toolCalls: 2 })
  assert.ok(result.asked)
  assert.ok(!result.pending && !result.failed)
  const other = cliMetrics(
    [
      { event: 'init', init: { model: 'other' } },
      { event: 'result', result: {} },
    ],
    'model'
  )
  assert.ok(other.result.failed)
  assert.ok(cliMetrics([step(0, 'tool', 'ACTIVE', { tool_name: 'ask_permission' })], 'model').result.pending)
})

test('desktop final answer is the text after the last tool call', () => {
  const final = (parts) => desktopMetrics([{ parts }], 'model', false, null).final
  const tool = { type: 'tool', toolName: 'read', state: { status: 'completed' } }
  assert.equal(
    final([{ type: 'text', text: 'I will read index.mjs.' }, tool, { type: 'text', text: 'amber:green' }]),
    'amber:green'
  )
  assert.equal(
    final([
      { type: 'text', text: 'a' },
      { type: 'text', text: 'b' },
    ]),
    'ab'
  )
  assert.equal(final([{ type: 'text', text: 'only before' }, tool]), 'only before')
  assert.equal(final([]), '')
})

test('desktop usage prefers diagnostic records and flags model changes', () => {
  const result = desktopMetrics(
    [
      {
        model: { modelId: 'other' },
        usage: { input: 77 },
        parts: [
          { type: 'tool', toolName: 'read', state: { status: 'error', error: 'invalid argument' } },
          { type: 'text', text: 'answer' },
        ],
      },
    ],
    'model',
    false,
    null,
    [{ kind: 'model-call-usage', input: 12, cacheRead: 0, output: 1 }]
  )
  assert.equal(result.input, 12)
  assert.equal(result.invalidToolCalls, 1)
  assert.ok(result.failed)
  assert.equal(totals([result, {}]).input, null)
})

test('external CLI adapter uses its isolated home, refuses Ask edits and resumes for Agent', async (t) => {
  const dir = temp(t)
  const repo = join(dir, 'repo')
  init(repo, tasks.plan)
  const runtime = join(dir, 'runtime')
  const env = environment(join(dir, 'home'), join(dir, 'tmp'))
  mkdirSync(join(runtime, 'bin'), { recursive: true })
  writeFileSync(
    join(runtime, 'bin/codex'),
    `#!/bin/sh
set -eu
test "$CODEX_HOME" = "$HOME/.codex"
case "$*" in
  *"resume test-session"*) echo changed > edit ;;
  *) if touch edit 2>/dev/null; then exit 1; fi ;;
esac
echo '{"type":"thread.started","thread_id":"test-session"}'
echo '{"type":"item.completed","item":{"type":"agent_message","text":"ok"}}'
echo '{"type":"turn.completed"}'
`,
    { mode: 0o700 }
  )
  const driver = cli({ repo, runtime, models: { codex: 'fixture' }, effort: 'high' }, env)
  const before = snapshot(repo)
  assert.equal((await driver.turn('codex', tasks.plan.steps[0])).final, 'ok')
  assert.equal(snapshot(repo), before)
  assert.equal((await driver.turn('codex', tasks.plan.steps[1])).final, 'ok')
  assert.notEqual(snapshot(repo), before)
})

test('one wrapper and one period are optional in Ask, without changing recorded text', () => {
  const answer = tasks.investigate.answer
  for (const raw of [' amber:green ', '"amber:green".', "'amber:green.'", '`amber:green`', 'amber:green.']) {
    assert.equal(normalizeAnswer(raw), answer)
    const cli = cliMetrics([{ type: 'result', result: raw }], 'model').result
    const chat = desktopMetrics([{ parts: [{ type: 'text', text: raw }] }], 'model', false, null)
    assert.equal(cli.final, raw)
    assert.equal(chat.final, raw)
  }
  for (const raw of ['"amber:green\'', 'amber:green..', '``amber:green``', 'Result: amber:green', 'amber:green?'])
    assert.notEqual(normalizeAnswer(raw), answer)
})

test('structured pending input is independent of a courtesy question or completed request', () => {
  const final = { type: 'result', result: 'Anything else?' }
  const request = { type: 'control_request', request_id: 1, request: { subtype: 'can_use_tool' } }
  const resolved = { type: 'control_response', response: { request_id: 1 } }
  const metrics = (...events) => cliMetrics(events, 'model').result
  assert.equal(metrics(final).asked, false)
  assert.equal(metrics(final).pending, false)
  assert.equal(metrics(request).pending, true)
  assert.equal(metrics(request, resolved, final).pending, false)
  assert.equal(metrics(request, resolved, final).asked, true)
  assert.equal(desktopMetrics([], 'model', true, null).pending, true)
})

test('Agent uses full tool permissions while Ask excludes write-capable flags where supported', () => {
  const [ask, agent] = tasks.plan.steps
  for (const step of [ask, agent]) {
    const args = (provider) => argsFor(provider, 'test', 'high', step)
    assert.equal(args('codex')[2], 'danger-full-access')
    const claude = args('claude')
    assert.equal(claude[claude.indexOf('--permission-mode') + 1], step === agent ? 'bypassPermissions' : 'plan')
    const google = args('antigravity')
    assert.equal(google[google.indexOf('--mode') + 1], step === agent ? 'auto' : 'plan')
    assert.equal(google.includes('--dangerously-skip-permissions'), step === agent)
  }
})

test('full extends smoke with three single-turn jobs per arm', () => {
  const smoke = suiteTasks('smoke')
  assert.equal(smoke.length, 7)
  assert.deepEqual(suiteTasks('full'), [...smoke, 'coverage', 'transfers', 'projection'])
  for (const [suite, total] of [
    ['smoke', 44],
    ['full', 62],
  ]) {
    assert.equal(
      suiteTasks(suite).reduce((n, id) => n + tasks[id].steps.length * (id === 'switch' ? 1 : 6), 0),
      total
    )
  }
})

for (const name of ['coverage', 'transfers', 'projection']) {
  test(name + ' starts unsolved and grades the reference solution against the original fixture', (t) => {
    const dir = temp(t)
    const task = tasks[name]
    const repo = join(dir, 'repo')
    assert.equal(init(repo, task), init(join(dir, 'copy'), task))
    const visible = Object.keys(task.files).find((f) => f.endsWith('.test.mjs'))
    const runTests = () =>
      spawnSync(process.execPath, ['--test'], { cwd: repo, env: { PATH: '/usr/local/bin:/usr/bin' }, encoding: 'utf8' })
    if (visible) {
      const before = runTests()
      assert.equal(before.status, name === 'coverage' ? 1 : 0)
      if (name === 'coverage') assert.match(before.stdout, /the clock goes back/)
    }
    assert.equal(check(repo, task.check), false)
    reply(repo, task.steps[0].text)
    assert.equal(check(repo, task.check, task.files), true)
    if (visible) {
      assert.equal(runTests().status, 0)
      writeFileSync(join(repo, visible), '')
      assert.equal(check(repo, task.check, task.files), false)
    }
  })
}
