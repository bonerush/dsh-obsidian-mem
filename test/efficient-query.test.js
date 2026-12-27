import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'

import { indexText, openIndex, planQuery } from '../lib/index-db.js'
import { queryHits } from '../lib/index-text.js'

async function fixture(t, title, body, alias = '') {
  const root = await mkdtemp(join(tmpdir(), 'query-terms-'))
  const [home, dataRoot, vaultRoot] = ['home', 'data', 'vault'].map((part) => join(root, part))
  await Promise.all([home, dataRoot, vaultRoot].map((dir) => mkdir(dir)))
  const put = (text) =>
    writeFile(
      join(vaultRoot, 'subject.md'),
      [
        '---',
        'title: ' + title,
        'retrieval: ' + JSON.stringify({ aliases: [alias] }),
        '---',
        text,
      ].join('\n'),
    )
  await put(body)
  const index = await openIndex({ home, dataRoot, vaultRoot, backend: 'sqlite' })
  t.after(async () => {
    await index.close()
    await rm(root, { recursive: true, force: true })
  })
  assert.equal((await index.waitReady()).ready, true)
  return { index, put }
}

test('scoring does not collect unrelated body terms in a set', async (t) => {
  const body = Array.from({ length: 1024 }, (_, i) => 'irrelevant' + i).join(' ')
  const { index } = await fixture(t, 'Anchor', body + ' target')
  const original = Set.prototype.add
  let unrelated = 0
  const add = t.mock.method(Set.prototype, 'add', function (item) {
    if (typeof item === 'string' && item.startsWith('irrelevant')) unrelated++
    return original.call(this, item)
  })
  const [hit] = await index.search({ query: 'anchor target missing' })
  add.mock.restore()
  assert.equal(hit.signals.tokenHits, 2)
  assert.equal(unrelated, 0)
})

test('exact query hits agree with indexing across fields, scripts and word boundaries', async (t) => {
  const title = 'Anchor 配'
  const alias = '别名 ROAD'
  const body =
    "置 Alpha-arm_disarmed armedness a\u0301 ΟΣ'Α 𐐀cap 设备𠀀CAT設定 İ " + 'İ'.repeat(65) + ' BETA'
  const { index } = await fixture(t, title, body, alias)
  const indexed = new Set([title, body, alias].flatMap(indexText))
  for (const query of [
    'ANCHOR alpha beta alpha arm armed road road',
    'anchor ος',
    'anchor οσ',
    'anchor 配置 设备𠀀 备𠀀 cat 設定 别名',
    'anchor a a\u0301 cap 𐐀cap ος οσ İ i ' + 'İ'.repeat(64),
    'anchor ' + 'ALPHA '.repeat(18) + 'missing',
    'Anchor 配',
  ]) {
    const [hit] = await index.search({ query })
    const plan = planQuery(query)
    assert.equal(
      hit.signals.tokenHits,
      plan.tokens.filter((token) => indexed.has(token)).length,
      query,
    )
    assert.equal(hit.signals.matchedBy, plan.branch)
  }
})

test('FTS tokens cannot invent verified hits, and repairs use the new note', async (t) => {
  const { index, put } = await fixture(t, 'Anchor', 'older disarmed')
  const db = new DatabaseSync(index.status().dbPath)
  try {
    db.exec("UPDATE notes_fts SET tokens='anchor older armed newer'")
  } finally {
    db.close()
  }
  const search = async () =>
    (
      await index.search({
        query: 'anchor older armed armed newer',
        filters: { automaticRecall: true },
      })
    )[0]
  const initial = await search()
  assert.equal(initial.signals.tokenHits, 2)
  await put('newer ARMED')
  const repaired = await search()
  assert.equal(repaired.signals.repaired, true)
  assert.equal(repaired.signals.tokenHits, 4)
  assert.equal(repaired.snippet, 'newer ARMED')
  const verified = await search()
  assert.equal(verified.signals.repaired, false)
  assert.equal(verified.signals.tokenHits, 4)
  assert.deepEqual(verified.signals.evidence, repaired.signals.evidence)
})

test('dense partial words trigger bounded probes without losing later exact hits', (t) => {
  const run = 'a'.repeat(8192)
  const fields = [run + ' 配', "置 ΟΣ'Α 设备𠀀 A\u0301 İ 𐐀cap", 'A']
  const tokens = [
    '',
    null,
    undefined,
    'a',
    'a',
    'aa',
    ...indexText('配置 ΟΣ 设备𠀀 a\u0301 İ cap 𐐀cap'),
  ]
  const indexed = new Set(fields.flatMap(indexText))
  const original = String.prototype.indexOf
  let probes = 0
  const spy = t.mock.method(String.prototype, 'indexOf', function (term, start) {
    if (this.startsWith(run) && (term === 'a' || term === 'aa')) probes++
    return original.call(this, term, start)
  })
  const hits = queryHits(tokens, ...fields)
  spy.mock.restore()
  assert.equal(hits, tokens.filter((token) => indexed.has(token)).length)
  assert.ok(probes <= 32, `unexpected number of partial-word probes: ${probes}`)
  assert.equal(queryHits(['', null, undefined, 'a', 'a'], run), 0)
})
