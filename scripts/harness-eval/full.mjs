// The duplicated implementation in the refactor fixture is intentional.
const projection = `  const latest = new Map()
  for (const row of rows) {
    const old = latest.get(row.id)
    if (old && old.version >= row.version) continue
    if (row.deleted) {
      latest.set(row.id, { version: row.version, deleted: true })
    } else {
      const label = row.label?.trim() || row.id
      const group = row.group?.trim().toLowerCase() || 'other'
      latest.set(row.id, { id: row.id, version: row.version, label, group })
    }
  }
  const result = []
  for (const item of latest.values()) {
    if (!item.deleted) result.push(item)
  }`

const testImports = `import test from 'node:test'
import { deepStrictEqual as eq } from 'node:assert'`

export const fullTasks = {
  coverage: {
    steps: [
      {
        mode: 'agent',
        text: 'The utilization report undercounts booked minutes across time zones. Run node --test, fix the root cause, and preserve all exports and existing tests. Count the union per room of valid ISO timestamp ranges with explicit offsets, including Z. Ignore empty or reversed ranges. Do not mutate inputs.',
      },
    ],
    files: {
      'index.mjs': `import { union } from './ranges.mjs'
import { byRoom } from './rooms.mjs'

export function bookedMinutes(records) {
  let total = 0
  for (const ranges of byRoom(records).values()) {
    for (const [start, end] of union(ranges)) {
      total += (Date.parse(end) - Date.parse(start)) / 60000
    }
  }
  return total
}`,
      'rooms.mjs': `export function byRoom(records) {
  const groups = new Map()
  for (const {room, start, end} of records) {
    if (!groups.has(room)) groups.set(room, [])
    groups.get(room).push([start, end])
  }
  return groups
}`,
      'ranges.mjs': `export function union(ranges) {
  const ordered = ranges.filter(([a,b]) => a < b)
    .sort(([a],[b]) => a.localeCompare(b))
  const result = []
  for (const [start, end] of ordered) {
    const last = result.at(-1)
    if (!last || start > last[1]) result.push([start, end])
    else if (end > last[1]) last[1] = end
  }
  return result
}`,
      'report.test.mjs': `${testImports}
import { bookedMinutes } from './index.mjs'
test('overlap counts only once', () => {
  eq(bookedMinutes([
    {room:'A', start:'2025-03-01T08:00Z', end:'2025-03-01T09:00Z'},
    {room:'A', start:'2025-03-01T08:30Z', end:'2025-03-01T09:30Z'}
  ]), 90)
})
test('the clock goes back', () => {
  eq(bookedMinutes([
    {room:'B', start:'2025-11-02T01:45-04:00', end:'2025-11-02T01:15-05:00'}
  ]), 30)
})`,
    },
    check: `const slot=(start,end,room='desk')=>Object.freeze({room,start:'2025-02-01T'+start,end:'2025-02-01T'+end})
const slots=Object.freeze([slot('10:20+02:00','10:45+02:00'),slot('08:30Z','09:15Z'),
  slot('03:00-05:00','03:25-05:00'),slot('08:00Z','08:10Z','hall'),slot('11:00Z','11:30+04:00')])
eq(m.bookedMinutes(slots),85)
eq(m.bookedMinutes([...slots].reverse()),85)
eq(m.bookedMinutes([]),0)
eq(m.bookedMinutes([slot('08:00Z','09:00+01:00')]),0)
eq(m.bookedMinutes([slot('09:20+01:00','09:25+01:00'),slot('08:00Z','08:45Z'),slot('08:45Z','09:00Z')]),60)
eq(m.bookedMinutes([slot('08:00Z','09:00Z'),slot('10:00+02:00','11:00+02:00')]),60)`,
  },
  transfers: {
    steps: [
      {
        mode: 'agent',
        text: 'Read README.md and implement the batch transfer feature exactly as specified. Use the existing modules and preserve their APIs. Verify the result.',
      },
    ],
    files: {
      'README.md': `# Batch transfers

Implement settle(opening, transfers) in ledger.mjs and expose it from index.mjs.
Use parseCents in money.mjs for validation. Opening is an array of unique
[id, balanceInCents] pairs. IDs are case-sensitive nonempty strings, including
names like "constructor". Opening balances are nonnegative safe integers.
Transfers are objects with id (unique transaction key), from, to and amount.

Process transfers in input order. Return {balances, rejected}. Balances are
pairs in the original account order, rejected is a list of [zeroBasedIndex, reason].
Never modify the inputs. No partial updates. Reject by the first applicable rule.

1. "duplicate" for an already successful transaction key. A failed attempt
   does not reserve a key.
2. "account" if either account is unknown or both are the same.
3. "amount" unless amount is a positive decimal STRING in dollars, no whitespace,
   signs, exponents or leading zeros (except a single zero before the decimal).
   Allow whole dollars or one or two fractional digits. The exact number of
   cents must be a safe integer. parseCents returns cents or null.
4. "funds" if the sender would go negative.
5. "overflow" if the recipient's balance would exceed Number.MAX_SAFE_INTEGER.`,
      'index.mjs': "export { formatCents } from './money.mjs'",
      'ledger.mjs':
        "import { parseCents } from './money.mjs'\nexport function settle(opening, transfers) { throw Error('Not implemented') }",
      'money.mjs':
        'export const formatCents = cents => (cents / 100).toFixed(2)\nexport function parseCents(value) { return null }',
    },
    check: `eq(m.formatCents(123),'1.23')
eq(m.settle,(await import('./ledger.mjs')).settle)
const {parseCents}=await import('./money.mjs')
for(const bad of [1,null,'1.','02',' 3','+1','0','0.00','1e2','.50','1.012','90071992547409.92'])eq(parseCents(bad),null)
for(const [s,n] of [['1',100],['0.1',10],['0.29',29],['90071992547409.91',Number.MAX_SAFE_INTEGER]])eq(parseCents(s),n)
const opening=Object.freeze([['constructor',105],['1',0],['A',Number.MAX_SAFE_INTEGER]].map(x=>Object.freeze(x)))
const tx=(id,amount,from='constructor',to='1')=>Object.freeze({id,amount,from,to})
const rows=Object.freeze([tx('a','2'),tx('a','1.0'),tx('a',0,'?'),tx('b','0.05','constructor','A'),
  tx('b','0.29','1','constructor'),tx('c','0.1','1','1'),tx('d','1e4'),tx('e',null,'?'),tx('f','0.34')])
eq(m.settle(opening,rows),{balances:[['constructor',0],['1',105],['A',Number.MAX_SAFE_INTEGER]],
  rejected:[[0,'funds'],[2,'duplicate'],[3,'overflow'],[5,'account'],[6,'amount'],[7,'account']]})
eq(m.settle([],[]),{balances:[],rejected:[]})`,
  },
  projection: {
    steps: [
      {
        mode: 'agent',
        text: 'Refactor the duplicated event processing in directory.mjs and counts.mjs into one pure exported activeRows(rows) function in snapshot.mjs. It must return the shared intermediate array before either view formats it. Both views must use it. Keep the public API and behavior described by the existing tests. Run node --test and leave those tests unchanged.',
      },
    ],
    files: {
      'index.mjs': "export { directory } from './directory.mjs'\nexport { counts } from './counts.mjs'",
      'directory.mjs': `export function directory(rows) {
${projection}
  return result.map(({id,label}) => [id,label])
}`,
      'counts.mjs': `export function counts(rows) {
${projection}
  const totals = new Map()
  for (const {group} of result) totals.set(group, (totals.get(group) || 0) + 1)
  return [...totals]
}`,
      'views.test.mjs': `${testImports}
import { directory, counts } from './index.mjs'
test('latest per id in first appearance order, first wins ties', () => {
  const rows = [
    {id:'z', version:0}, {id:'a', version:3, group:' Ops ', label:'  '},
    {id:'z', version:2, label:' Zoe ', group:'OPS'}, {id:'z',version:2,deleted:true},
    {id:'a', version:1, label:'Old'}, {id:'m', version:1}
  ]
  eq(directory(rows), [['z','Zoe'],['a','a'],['m','m']])
  eq(counts(rows), [['ops',2],['other',1]])
})
test('deletion blocks stale events but permits newer restoration', () => {
  const rows = [{id:'y', version:4, deleted:true}, {id:'x',version:2,group:'X'},
    {id:'y', version:3}, {id:'x',version:3,deleted:true}]
  eq(directory(rows), [])
  eq(counts(rows), [])
  rows.push({id:'x',version:4}, {id:'y',version:5,group:' Sales '})
  eq(directory(rows), [['y','y'],['x','x']])
  eq(counts(rows), [['sales',1],['other',1]])
})`,
    },
    check: `const {activeRows}=await import('./snapshot.mjs')
const rows=Object.freeze([{id:'10',version:3,deleted:true},{id:'2',version:0,label:' Hi ',group:' QA '},
  {id:'10',version:4,label:' ',group:'qa'}, {id:'2',version:0,deleted:true},
  {id:'n',version:1,group:'  '},{id:'a',version:9,deleted:true},{id:'a',version:8}].map(x=>Object.freeze(x)))
eq(activeRows(rows),[{id:'10',version:4,label:'10',group:'qa'},{id:'2',version:0,label:'Hi',group:'qa'},
  {id:'n',version:1,label:'n',group:'other'}])
eq(m.directory(rows),[['10','10'],['2','Hi'],['n','n']])
eq(m.counts(rows),[['qa',2],['other',1]])
eq(activeRows([]),[])
for(const file of ['counts.mjs','directory.mjs'])eq(readFileSync(file,'utf8').includes('snapshot.mjs'),true)`,
  },
}
