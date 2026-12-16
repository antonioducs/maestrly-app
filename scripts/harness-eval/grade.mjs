import { execFileSync } from 'node:child_process'
import { restrict } from './environment.mjs'

// Never import model-written files in the driver. Run assertions on stdin in a read-only child.
export function check(repo, assertions, files = {}) {
  try {
    const options = {
      cwd: repo,
      env: { EVAL_EXEC: process.execPath, EVAL_READ: repo, PATH: '/usr/local/bin:/usr/bin' },
      timeout: 4000,
      killSignal: 'SIGKILL',
      stdio: 'pipe',
    }
    const tests = Object.keys(files).filter((name) => name.endsWith('.test.mjs'))
    if (tests.length) {
      execFileSync(restrict, ['--test', ...tests], options)
    }
    const output = execFileSync(restrict, ['--input-type=module'], {
      ...options,
      input: `import {deepStrictEqual as eq} from 'node:assert'
import {readFileSync} from 'node:fs'
import * as m from './index.mjs'
for (const [name,original] of ${JSON.stringify(tests.map((name) => [name, files[name] + '\n']))}) eq(readFileSync(name,'utf8'), original)
${assertions}
console.log("passed")`,
    })
    return output.toString().trim() === 'passed'
  } catch {
    return false
  }
}
