import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { openIndex } from '../lib/index-db.js'
import { searchNotes } from '../lib/search.js'

test('all candidates are verified but only the retained notes incur both display scans', async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'late-excerpt-')))
  const [home, dataRoot, vaultRoot] = ['home', 'data', 'vault'].map((name) => join(root, name))
  const dir = join(vaultRoot, 'Projects', 'demo--550e8400', 'Docs')
  await Promise.all([mkdir(home), mkdir(dataRoot), mkdir(dir, { recursive: true })])
  const projectId = '550e8400-e29b-41d4-a716-446655440000'
  const paths = []
  const fields = new Map()
  const snippets = new Map()
  for (let i = 0; i < 32; i++) {
    const title = 'Field guide ' + i
    const body = 'preface '.repeat(12) + 'amber radar copper delta cobalt orchard ' + i
    const path = join(dir, i + '.md')
    const frontmatter = [
      '---',
      'project: ' + projectId,
      'title: ' + title,
      'type: doc',
      'status: active',
      'review_after: 2023-01-01',
      '---',
    ]
    await writeFile(path, [...frontmatter, body].join('\n'))
    paths.push(path)
    fields.set(title + '\n' + body + '\n', title)
    snippets.set(title + ' ' + body, title)
  }
  const reads = []
  const io = {
    readFile: (file, ...args) => {
      reads.push(file)
      return readFile(file, ...args)
    },
  }
  const index = await openIndex({ home, dataRoot, vaultRoot, projectId, backend: 'sqlite', io })
  t.after(async () => {
    await index.close()
    await rm(root, { recursive: true, force: true })
  })
  assert.equal((await index.waitReady()).ready, true)
  reads.length = 0

  // Observe the two whole-source inputs separately. Ranking still inspects the body alone.
  const lower = String.prototype.toLowerCase
  const scored = []
  const quoted = []
  const spy = t.mock.method(String.prototype, 'toLowerCase', function () {
    if (fields.has(this)) scored.push(fields.get(this))
    if (snippets.has(this)) quoted.push(snippets.get(this))
    return lower.call(this)
  })
  const hits = await searchNotes(index, {
    query: 'missing amber delta copper radar orchard cobalt',
    automaticRecall: true,
    limit: 8,
  })
  spy.mock.restore()
  assert.equal(hits.length, 8)
  assert.equal(hits.candidatesScored, 32)
  assert.deepEqual(reads.sort(), paths.sort())
  for (const hit of hits) {
    assert.equal(hit.signals.evidence.reviewAfter, '2023-01-01')
    assert.equal(hit.signals.tokenHits, 6)
    assert.match(hit.snippet, /amber/)
  }
  const expected = hits.map((hit) => hit.title).sort()
  assert.deepEqual(quoted.sort(), expected)
  assert.deepEqual(scored.sort(), expected)
})
