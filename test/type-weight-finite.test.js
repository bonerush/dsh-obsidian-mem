import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { openIndex } from '../lib/index-db.js'
import { searchNotes } from '../lib/search.js'

const projectId = 'abcd1234'
const scopes = { project: 'Projects/demo--abcd1234', global: 'Methods' }
const cases = [
  ['third candidate', ['doc', 'doc', 'constructor', 'doc', 'doc', 'doc'], [2, 2, 0, 2, 2, 2]],
  ['tail', ['doc', 'doc', 'doc', 'doc', 'doc', '__proto__'], [2, 2, 2, 2, 2, 0]],
  [
    'repeated',
    ['doc', 'doc', 'constructor', 'constructor', 'toString', 'custom'],
    [2, 2, 0, 0, 0, 0],
  ],
  [
    'known and missing',
    [
      'decision',
      'convention',
      'gotcha',
      'method',
      'doc',
      'glossary',
      'hub',
      'session-log',
      'hot',
      null,
    ],
    [6, 5, 4, 4, 2, 2, 1, 1, 0, 0],
  ],
]

async function checkWeights(t, scope, automaticRecall, types, weights) {
  const directory = scopes[scope]
  const root = await mkdtemp(join(tmpdir(), 'type-weights-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const vaultRoot = join(root, 'vault')
  await mkdir(join(vaultRoot, directory), { recursive: true })
  for (const [i, type] of types.entries()) {
    const fields = ['---', 'title: Neutral']
    if (type !== null) fields.push(`type: ${type}`)
    if (i % 2) fields.push('status: custom')
    await writeFile(
      join(vaultRoot, directory, `${i}.md`),
      [...fields, '---', 'copper', ''].join('\n'),
    )
  }
  const index = await openIndex({
    vaultRoot,
    dataRoot: join(root, 'data'),
    backend: 'sqlite',
    projectId,
  })
  try {
    assert.equal((await index.waitReady()).ready, true)
    const hits = await searchNotes(index, {
      query: 'copper absent',
      limit: types.length,
      scope,
      automaticRecall,
      engine: 'lexical',
    })
    assert.equal(hits.length, types.length)
    for (const hit of hits) {
      assert.ok(Number.isFinite(hit.score), `score for ${hit.path}: ${hit.score}`)
      assert.ok(Number.isFinite(hit.signals.relevance))
      assert.equal(Object.hasOwn(hit.signals, 'evidence'), automaticRecall)
    }
    const byPath = new Map(hits.map((hit) => [hit.path, hit]))
    for (const [i, type] of types.entries()) {
      const hit = byPath.get(`${directory}/${i}.md`)
      assert.equal(hit.type, type)
      assert.equal(hit.status, i % 2 ? 'custom' : null)
      assert.equal(hit.signals.typeWeight, weights[i])
      assert.equal(hit.score, weights[i] + hit.signals.relevance)
    }
  } finally {
    await index.close()
  }
}

for (const [label, types, weights] of cases) {
  for (const scope of Object.keys(scopes)) {
    for (const automaticRecall of [false, true]) {
      const mode = automaticRecall ? 'automatic' : 'explicit'
      test(`finite ${scope} scores and type weights for ${label} (${mode})`, (t) =>
        checkWeights(t, scope, automaticRecall, types, weights))
    }
  }
}
