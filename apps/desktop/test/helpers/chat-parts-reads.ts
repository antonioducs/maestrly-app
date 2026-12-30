import type { SQLInputValue } from 'node:sqlite'
import { vi } from 'vitest'
import { getDb } from '../../src/main/store'

/** Track actual transcript rows returned to JS without counting metadata or anchor-only queries. */
export function trackChatPartsReads() {
  const db = getDb()
  const prepare = db.prepare.bind(db)
  const partsReadIds: string[] = []
  const prepareSpy = vi.spyOn(db, 'prepare').mockImplementation((sql) => {
    const statement = prepare(sql)
    if (!sql.includes('chat_messages')) return statement
    const get = statement.get.bind(statement)
    const all = statement.all.bind(statement)
    const record = (row: ReturnType<typeof get>) => {
      if (row && 'parts_json' in row && typeof row.id === 'string') partsReadIds.push(row.id)
    }
    statement.get = ((...params: SQLInputValue[]) => {
      const row = get(...params)
      record(row)
      return row
    }) as typeof statement.get
    statement.all = ((...params: SQLInputValue[]) => {
      const rows = all(...params)
      rows.forEach(record)
      return rows
    }) as typeof statement.all
    return statement
  })
  return { prepareSpy, partsReadIds }
}
