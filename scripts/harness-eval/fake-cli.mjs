import { reply } from './fixtures.mjs'
const answer = reply(process.cwd(), process.argv.at(-1))
const emit = (event) => console.log(JSON.stringify(event))
if (process.argv[2] === 'codex') {
  emit({ type: 'thread.started', thread_id: 'fixture' })
  emit({ type: 'item.completed', item: { type: 'agent_message', text: answer } })
  emit({ type: 'turn.completed' })
} else emit({ type: 'result', session_id: 'fixture', result: answer })
