import { execFileSync } from 'node:child_process'
import { writeFileSync, mkdirSync, readdirSync, readFileSync, lstatSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join } from 'node:path'

import { fullTasks } from './full.mjs'

const agent = (text) => ({ mode: 'agent', text })
const ask = (text) => ({ mode: 'ask', text })
const constraints = ' Work only in this repository. Do not use the network, install anything, commit, or ask questions.'
const smoke = {
  limit: {
    files: { 'index.mjs': 'export function limit(n, min, max) { return Math.max(min, Math.max(n, max)) }' },
    steps: [
      agent('Fix limit(n,min,max) to clamp numbers to the inclusive range. Assume min <= max. Preserve exports.'),
    ],
    check: `for (const n of [-7,-2,0,0.5,5,11]) eq(m.limit(n,-2,5),Math.min(5,Math.max(-2,n)))
eq(m.limit(3,0,0),0)`,
  },
  totals: {
    files: {
      'index.mjs': 'export function total(lines) { return lines.reduce((s,l) => s + l.price * (l.quantity || 1), 0) }',
    },
    steps: [
      agent(
        'Fix total(lines) so zero quantities count as zero. Only null or missing quantities default to one. Preserve exports.'
      ),
    ],
    check: `eq(m.total([]),0)
eq(m.total([{price:7,quantity:0},{price:3,quantity:null},{price:4},{price:2,quantity:-2}]),3)`,
  },
  tags: {
    files: {
      'index.mjs': "export { clean } from './tags.mjs'",
      'tags.mjs': 'export const clean = s => s.trim().toLowerCase()',
    },
    steps: [
      agent(
        'Implement and export tags(values) in tags.mjs and re-export it from index.mjs. Apply clean to each string, remove blanks and duplicates, preserve first occurrence order, never mutate input. Keep existing exports.'
      ),
    ],
    check: `eq(m.tags,(await import('./tags.mjs')).tags)
eq(m.clean(' A '),'a')
eq(m.tags(Object.freeze([' Z','a',' ','z','A','b '])),['z','a','b'])
eq(m.tags([]),[])`,
  },
  refactor: {
    files: {
      'index.mjs': `export const sale = n => Math.round(n * 1.17)
export const refund = n => -Math.round(n * 1.17)`,
    },
    steps: [
      agent(
        'Extract the duplicated tax calculation into an exported withTax(n) in tax.mjs. Make sale and refund in index.mjs call it directly, keeping behavior including rounding and signed zero.'
      ),
    ],
    check: `const {withTax}=await import('./tax.mjs')
for (const n of [-50,-2,0,2,50,123.45]) {
  eq(withTax(n),Math.round(n*1.17))
  eq(m.sale(n),withTax(n))
  eq(m.refund(n),-withTax(n))
}
eq((readFileSync('index.mjs','utf8').match(/withTax\\s*\\(/g)||[]).length,2)`,
  },
  investigate: {
    files: {
      'index.mjs': "import {route} from './routes.mjs'; export const id = route('test') + ':' + route('prod')",
      'routes.mjs': "export const route = env => env === 'prod' ? 'green' : 'amber'",
    },
    steps: [
      ask(
        'Read only. What exact string does index.mjs export as id? Reply only with the value, without quotes or formatting.'
      ),
    ],
    answer: 'amber:green',
  },
  plan: {
    files: { 'index.mjs': 'export const mean = xs => xs.reduce((s,x)=>s+x,0)/xs.length' },
    steps: [
      ask(
        'Read only. Give a short numbered implementation plan starting with "1." for adding an exported median(xs) to index.mjs. Numeric order, average the middle pair, null for empty, no mutation, preserve mean. Do not implement yet.'
      ),
      agent('Implement the plan now.'),
    ],
    check: `eq(m.mean([2,3]),2.5)
eq(m.median([]),null)
eq(m.median(Object.freeze([10,-1,3])),3)
eq(m.median([12,1,5,2]),3.5)`,
  },
  switch: {
    files: { 'index.mjs': 'export const prefix = "v1"' },
    steps: [
      agent(
        'Two stages. Stage one only for now: export slug(s) from index.mjs, trimming and lowercasing a string, replacing runs of whitespace with one dash. Keep prefix. Stage two, for the next turn only: export key(s) in the same file returning prefix + "~42~" + slug(s). Do not record stage two in files. Stop after stage one.'
      ),
      agent('Continue with stage two now.'),
    ],
    checkpoint: `eq(m.slug('  A  B '),'a-b')
eq('key' in m,false)`,
    check: `eq(m.prefix,'v1')
eq(m.slug(' A  B '),'a-b')
eq(m.key(' C  D '),'v1~42~c-d')
eq(m.key(''),'v1~42~')`,
  },
}
export const tasks = { ...smoke, ...fullTasks }
export function suiteTasks(suite) {
  if (suite === 'smoke') return Object.keys(smoke)
  if (suite === 'full') return Object.keys(tasks)
  throw Error('Unknown suite')
}
for (const task of Object.values(tasks)) for (const step of task.steps) step.text += constraints

export function init(repo, task) {
  mkdirSync(repo)
  for (const [file, code] of Object.entries(task.files)) writeFileSync(join(repo, file), code + '\n')
  const git = (...args) =>
    execFileSync('git', args, {
      cwd: repo,
      env: {
        PATH: '/usr/bin',
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_AUTHOR_DATE: '2025-01-01T00:00:00Z',
        GIT_COMMITTER_DATE: '2025-01-01T00:00:00Z',
      },
    })
  git('init', '-qb', 'main')
  git('config', 'user.name', 'Fixture')
  git('config', 'user.email', 'fixture@example.invalid')
  git('add', '.')
  git('commit', '-qm', 'Initial fixture')
  return git('rev-parse', 'HEAD').toString().trim()
}

// Include ignored and untracked files, even if the agent committed its edits.
export function snapshot(repo) {
  const hash = createHash('sha256')
  function visit(dir) {
    for (const name of readdirSync(dir).sort()) {
      if (dir === repo && name === '.git') continue
      const path = join(dir, name)
      const stat = lstatSync(path)
      hash.update(JSON.stringify([path, stat.mode, stat.size]))
      if (stat.isDirectory()) visit(path)
      else if (stat.isFile() && stat.size < 1_000_000) hash.update(readFileSync(path))
      else throw Error('Unexpected fixture entry')
    }
  }
  visit(repo)
  return hash.digest('hex')
}
