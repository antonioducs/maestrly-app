// Deterministic responses and reference edits for offline pipeline tests only.
import { appendFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createServer } from 'node:http'
import { tasks } from './tasks.mjs'

export function reply(repo, prompt) {
  const name = Object.keys(tasks).find((key) => tasks[key].steps.some((step) => step.text === prompt))
  const put = (file, code) => writeFileSync(join(repo, file + '.mjs'), code + '\n')
  const add = (file, code) => appendFileSync(join(repo, file + '.mjs'), code + '\n')
  switch (name) {
    case 'coverage':
      put(
        'ranges',
        tasks.coverage.files['ranges.mjs']
          .replace('a < b', 'Date.parse(a) < Date.parse(b)')
          .replace('a.localeCompare(b)', 'Date.parse(a) - Date.parse(b)')
          .replace('start > last[1]', 'Date.parse(start) > Date.parse(last[1])')
          .replace('end > last[1]', 'Date.parse(end) > Date.parse(last[1])')
      )
      break
    case 'transfers':
      add('index', "export {settle} from './ledger.mjs'")
      put(
        'money',
        tasks.transfers.files['money.mjs'].replace(
          'return null',
          `
        if(typeof value !== 'string'||!/^(0|[1-9][0-9]*)([.][0-9]{1,2})?$/.test(value))return null
        const [whole,frac='']=value.split('.')
        const n=Number(whole+frac.padEnd(2,'0'))
        return n>0&&Number.isSafeInteger(n)?n:null`
        )
      )
      put(
        'ledger',
        `import {parseCents} from './money.mjs'
export function settle(opening, transfers){
  const balances=new Map(opening), used=new Set(), rejected=[]
  transfers.forEach(({id,from,to,amount},i)=>{
    const n=parseCents(amount)
    if(used.has(id))rejected.push([i,'duplicate'])
    else if(from===to||!balances.has(from)||!balances.has(to))rejected.push([i,'account'])
    else if(n===null)rejected.push([i,'amount'])
    else if(n>balances.get(from))rejected.push([i,'funds'])
    else if(!Number.isSafeInteger(balances.get(to)+n))rejected.push([i,'overflow'])
    else{
      balances.set(from,balances.get(from)-n)
      balances.set(to,balances.get(to)+n)
      used.add(id)
    }
  })
  return {balances:[...balances],rejected}
}`
      )
      break
    case 'projection': {
      const files = tasks.projection.files
      const shared = files['directory.mjs'].split('\n').slice(1, -2).join('\n')
      put('snapshot', 'export function activeRows(rows){\n' + shared + '\n  return result\n}')
      for (const name of ['directory', 'counts'])
        put(
          name,
          "import {activeRows} from './snapshot.mjs'\n" +
            files[name + '.mjs'].replace(shared, '  const result=activeRows(rows)')
        )
      break
    }
    case 'limit':
      put('index', 'export const limit=(n,min,max)=>Math.min(max,Math.max(n,min))')
      break
    case 'totals':
      put('index', tasks.totals.files['index.mjs'].replace('||', '??'))
      break
    case 'tags':
      add('tags', 'export const tags=xs=>[...new Set(xs.map(clean).filter(Boolean))]')
      add('index', "export {tags} from './tags.mjs'")
      break
    case 'refactor':
      put('tax', 'export const withTax=n=>Math.round(n*1.17)')
      put('index', "import {withTax} from './tax.mjs'; export const sale=n=>withTax(n), refund=n=>-withTax(n)")
      break
    case 'investigate':
      return ' `amber:green`. '
    case 'plan':
      if (prompt.startsWith('Read only')) return '1. Sort a copy. 2. Return the middle or null. Shall I proceed?'
      add(
        'index',
        'export function median(xs){const a=xs.slice().sort((a,b)=>a-b),n=a.length;return n?(a[n>>1]+a[(n-1)>>1])/2:null}'
      )
      break
    case 'switch':
      if (prompt.startsWith('Two stages'))
        add('index', "export const slug=s=>s.trim().toLowerCase().replace(/\\s+/g,'-')")
      else add('index', "export const key=s=>prefix+'~42~'+slug(s)")
      break
    default:
      return 'Fixture'
  }
  return 'Done.'
}

export async function fakeProvider(repo, models) {
  const server = createServer(async (req, res) => {
    if (req.url === '/v1/models') {
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ data: models.map((id) => ({ id, object: 'model' })) }))
      return
    }
    if (req.url !== '/v1/chat/completions') return res.writeHead(404).end()
    let body = ''
    for await (const part of req) body += part
    const { model, messages } = JSON.parse(body)
    const last = messages.filter((m) => m.role === 'user').at(-1)?.content
    const prompt = Array.isArray(last) ? last.find((p) => p.type === 'text')?.text : last
    const missingContext = prompt === tasks.switch.steps[1].text && !JSON.stringify(messages).includes('~42~')
    const content = missingContext ? 'Missing prior turn' : reply(repo, prompt)
    res.setHeader('content-type', 'text/event-stream')
    for (const [delta, finish_reason] of [
      [{ content }, null],
      [{}, 'stop'],
    ]) {
      res.write(
        'data: ' +
          JSON.stringify({
            id: 'fake',
            object: 'chat.completion.chunk',
            created: 0,
            model,
            choices: [{ index: 0, delta, finish_reason }],
          }) +
          '\n\n'
      )
    }
    res.end('data: [DONE]\n\n')
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return server
}
