import assert from 'node:assert/strict'
import { test } from 'node:test'
import { supplement, filterDelivery } from '../scripts/bench-context-neighbors.mjs'

const hits = [
  'Aster worked',
  'Glacial feedback',
  'Aster label compactness',
  'Aster label calligraphy',
  'Aster feedback',
].map((snippet, i) => ({
  path: 'node-' + i,
  snippet,
  status: 'active',
  signals: { tokenHits: i === 0 ? 3 : 2 },
}))
test('offline candidate neighbors reorder verified inputs, without replacing their excerpts', () => {
  const query = 'Aster label compactness'
  for (const method of ['idf', 'graph', 'shift']) {
    const out = supplement(hits, query, method)
    assert.equal(out.length, hits.length)
    assert.deepEqual(new Set(out), new Set(hits))
    assert.ok(out.every((h) => hits.includes(h)))
  }
  assert.equal(supplement(hits, query, 'idf')[0], hits[2])
  assert.notDeepEqual(supplement(hits, 'Aster', 'graph'), supplement(hits, 'Aster', 'shift'))
  assert.deepEqual(supplement([], query, 'graph'), [])
  assert.throws(() => supplement(hits, query, 'arbitrary'))
  assert.equal(hits[0].path, 'node-0')
})
test('the delivery diagnostic can only remove existing excerpts in their input order', () => {
  const query = 'Aster label compactness compactness'
  assert.deepEqual(filterDelivery(hits, query, 0), hits)
  assert.deepEqual(filterDelivery(hits, query, 0.35), [hits[2], hits[3]])
  assert.deepEqual(filterDelivery(hits, '', 0.2), [])
  assert.deepEqual(filterDelivery([{ snippet: '校对录音' }], '校对采访录音', 0.5), [])
})
