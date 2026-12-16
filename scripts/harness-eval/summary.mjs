import { readFileSync } from 'node:fs'
import { sum } from './metrics.mjs'

const rows = readFileSync(process.argv[2], 'utf8')
  .trim()
  .split('\n')
  .map((line) => JSON.parse(line))
const groups = Object.groupBy(rows, (r) => [r.dry ? 'dry' : 'live', r.suite, r.arm, r.model, r.effort].join(' '))
console.table(
  Object.entries(groups).map(([group, runs]) => {
    const total = (k) => sum(runs, k) ?? '-'
    return {
      group,
      n: runs.length,
      pass: runs.filter((r) => r.passed).length,
      solo: runs.filter((r) => r.completed).length,
      asked: runs.filter((r) => r.asked).length,
      endedWithQuestion: runs.filter((r) => r.endedWithQuestion).length,
      errors: runs.filter((r) => r.error).length,
      edits: total('violations'),
      turns: total('turns'),
      tools: total('toolCalls'),
      invalid: total('invalidToolCalls'),
      in: total('input'),
      out: total('output'),
      cache: total('cacheRead'),
      seconds: Math.round(total('ms') / 1000),
    }
  })
)
