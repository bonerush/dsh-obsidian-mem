import assert from 'node:assert/strict'
import { test } from 'node:test'
import { measureScope } from '../scripts/bench-context-scope.mjs'

test('the scope experiment measures missed, forbidden and unsupported results independently', () => {
  const rows = [
    { gold: ['a', 'b'], forbidden: ['c'], actual: ['c', 'a'] },
    { gold: ['d'], forbidden: ['e'], actual: ['d'] },
    { gold: [], forbidden: ['f'], actual: ['x'] },
    { gold: [], forbidden: ['g'], actual: [] },
  ]
  assert.deepEqual(measureScope(rows), {
    answerable: 2,
    hit1: 1,
    hit3: 2,
    mrr: 0.75,
    recall3: 0.75,
    negatives: 2,
    falsePositives: 1,
    forbidden: 1,
    wrongResults: 2,
  })
})

test('the transfer probe separates delivered prompts from full searches and retains all negatives', async () => {
  const { benchScopes } = await import('../scripts/bench-context-scope.mjs')
  const { searchContext } = await import('../lib/context-search.js')
  const result = await benchScopes('sqlite', searchContext, 'transfer')
  assert.match(result.transferSha256, /^[0-9a-f]{64}$/u)
  for (const key of ['all', 'project', 'production', 'automatic']) {
    const r = result.summary.transfer[key]
    assert.equal(r.answerable, 34)
    assert.equal(r.negatives, 26)
    assert.equal(r.failures.length, r.answerable - r.hit3 + r.falsePositives)
    assert.equal(r.retrieved.length, 60)
  }
  assert.ok(result.summary.transfer.automatic.maxChars <= 900)
  assert.equal(result.summary.transfer.automatic.forbidden, 0)
  assert.equal(result.summary.transfer.production.forbidden, 0)
})

test('the field recheck switches both notes and questions, without changing the metric', async () => {
  const { benchScopes } = await import('../scripts/bench-context-scope.mjs')
  const { searchContext } = await import('../lib/context-search.js')
  const result = await benchScopes('scan', searchContext, 'field')
  assert.deepEqual(Object.keys(result.summary), ['field'])
  for (const k of ['production', 'automatic']) {
    const s = result.summary.field[k]
    assert.equal(s.retrieved.length, s.answerable + s.negatives)
    assert.equal(s.forbidden, 0)
  }
})
