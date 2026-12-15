import { expect, it } from 'vitest'
import { selectMaestroResultBatch } from '../../src/main/chat/maestro-result-batch'
const record = (messageId: string, body = 'done') => ({
  messageId,
  body,
  taskKey: 'task' + messageId,
  fromConversationId: 'worker' + messageId,
  fromConversationName: 'Worker ' + messageId,
  resultStatus: 'success' as const,
})
it('counts headers and separators, leaves long single results intact and caps at 20', () => {
  const pair = [record('a'), record('b')]
  const both = selectMaestroResultBatch(pair, 20000)
  expect(both.items).toEqual(pair)
  expect(selectMaestroResultBatch(pair, both.body.length + both.manifest.length - 1).items).toEqual([pair[0]])
  expect(selectMaestroResultBatch(pair, both.body.length + both.manifest.length).items).toEqual(pair)
  const long = 'x'.repeat(20000)
  expect(selectMaestroResultBatch([record('long', long), ...pair], 50000).body).toBe(long)
  expect(
    selectMaestroResultBatch(
      Array.from({ length: 21 }, (_, i) => record(String(i))),
      20000
    ).items
  ).toHaveLength(20)
})
it('keeps status and authors distinct for identical bodies', () => {
  const { body, manifest } = selectMaestroResultBatch([record('a'), { ...record('b'), resultStatus: 'error' }], 20000)
  for (const value of ['workera', 'Worker b', 'taskb', 'success', 'error']) expect(manifest).toContain(value)
  expect(body).not.toContain('conversationId')
  expect(body.match(/done/g)).toHaveLength(2)
})

it('respects remaining model space using UTF-8 token estimates', () => {
  const pair = [record('a', '⚡'.repeat(100)), record('b', '⚡'.repeat(100))]
  expect(selectMaestroResultBatch(pair, 20000, 200).items).toEqual([pair[0]])
})
