import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

const file = new URL('./fixtures/auto-passages/holdout.json', import.meta.url)
const rows = JSON.parse(readFileSync(file, 'utf8'))
const categories = [
  'superseded',
  'sibling',
  'paraphrase',
  'feature',
  'repetition',
  'negation',
  'units',
  'correction',
  'date',
  'number',
  'ambiguous',
  'off-source',
]
const fields = ['body', 'category', 'forbidden', 'group', 'id', 'positive', 'query', 'title']

test('each holdout question has an independent, substantial source note', () => {
  assert.ok(Array.isArray(rows) && rows.length >= 48)
  for (const field of ['id', 'group', 'title', 'query', 'body']) {
    assert.equal(new Set(rows.map((row) => row[field])).size, rows.length, field)
  }
  for (const row of rows) {
    assert.deepEqual(Object.keys(row).sort(), fields)
    for (const field of ['id', 'title', 'query', 'body']) {
      assert.ok(typeof row[field] === 'string' && row[field].trim().length > 0, field)
    }
    assert.match(row.group, /^(zh|en)-(engineering|everyday)-\d+$/, row.id)
    const chinese = row.group.startsWith('zh-')
    for (const text of [row.query, row.body]) {
      assert.equal(/\p{Script=Han}/u.test(text), chinese, row.id)
    }
    assert.ok([...row.body].length >= (chinese ? 240 : 450), row.id)
    assert.ok(row.body.split(/\n\s*\n/).length >= 3, row.id)
  }
})

test('the holdout covers each trap in both languages and both domains', () => {
  for (const locale of ['zh', 'en']) {
    for (const domain of ['engineering', 'everyday']) {
      const subset = rows.filter((row) => row.group.startsWith(`${locale}-${domain}-`))
      assert.deepEqual(new Set(subset.map((row) => row.category)), new Set(categories))
      assert.ok(subset.some((row) => row.positive.length > 1))
    }
  }
})

test('evidence and distractors are compact, unambiguous, disjoint verbatim spans', () => {
  for (const { id, category, title, body, query, positive, forbidden } of rows) {
    assert.ok(Array.isArray(positive) && Array.isArray(forbidden), id)
    // An underspecified question has competing readings in the note. An
    // off-source question has no evidence about the requested subject at all.
    const unanswerable = category === 'ambiguous' || category === 'off-source'
    assert.equal(positive.length === 0, unanswerable, id)
    assert.ok(forbidden.length >= (unanswerable ? 2 : 1), id)
    const spans = [...positive, ...forbidden].map((anchor) => {
      assert.equal(typeof anchor, 'string', id)
      assert.ok([...anchor].length >= 3 && [...anchor].length <= 72, id)
      assert.ok(anchor === anchor.trim() && !/[\r\n]/.test(anchor), id)
      assert.ok(!title.includes(anchor) && !query.includes(anchor), id)
      const start = body.indexOf(anchor)
      assert.ok(start >= 0 && body.lastIndexOf(anchor) === start, id)
      return { start, end: start + anchor.length }
    })
    spans.sort((a, b) => a.start - b.start)
    for (let i = 1; i < spans.length; i++) {
      assert.ok(spans[i - 1].end <= spans[i].start, id)
    }
  }
})
