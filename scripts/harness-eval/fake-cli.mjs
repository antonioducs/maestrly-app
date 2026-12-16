import assert from 'node:assert/strict'
import { writeFileSync, unlinkSync } from 'node:fs'
import { reply } from './fixtures.mjs'
import { tasks } from './tasks.mjs'
const [, , provider, ...args] = process.argv
const prompt = args.at(-1)
const { mode } = Object.values(tasks)
  .flatMap((t) => t.steps)
  .find((s) => s.text === prompt)
const ask = mode === 'ask'
const [flag, value] = {
  codex: ['--sandbox', 'danger-full-access'],
  claude: ['--permission-mode', ask ? 'plan' : 'bypassPermissions'],
  antigravity: ['--mode', ask ? 'plan' : 'auto'],
}[provider]
assert.ok(args.includes(flag))
assert.equal(args[args.indexOf(flag) + 1], value)
assert.equal(args.includes('--dangerously-skip-permissions'), provider === 'antigravity' && !ask)
const probe = () => writeFileSync('.permission-check', 'probe', { flag: 'wx' })
if (ask) assert.throws(probe, { code: 'EACCES' })
else {
  probe()
  unlinkSync('.permission-check')
}
const answer = reply(process.cwd(), prompt)
const emit = (event) => console.log(JSON.stringify(event))
if (provider === 'codex') {
  emit({ type: 'thread.started', thread_id: 'fixture' })
  emit({ type: 'item.completed', item: { type: 'agent_message', text: answer } })
  emit({ type: 'turn.completed' })
} else emit({ type: 'result', session_id: 'fixture', result: answer })
