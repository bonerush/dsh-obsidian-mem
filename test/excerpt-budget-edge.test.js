import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { alignExcerpt } from '../lib/index-text.js'
import { promptRecall } from '../lib/prompt-recall.js'
import { searchNotes } from '../lib/search.js'
import { createMemoryServices } from '../lib/services.js'
import { safeExcerpt } from '../lib/user-source.js'

const projectId = '550e8400-e29b-41d4-a716-446655440000'
const query = 'amber delta copper radar orchard cobalt'
const path = 'Projects/demo--550e8400/Docs/Atlas.md'
const count = (value) => [...value].length

async function fixture(t, body) {
  const root = await mkdtemp(join(tmpdir(), 'excerpt-budget-'))
  const [home, dataRoot, vaultPath] = ['home', 'data', 'vault'].map((name) => join(root, name))
  let services
  t.after(async () => {
    try {
      await services?.close()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
  await mkdir(home)
  await mkdir(join(vaultPath, 'Projects/demo--550e8400/Docs'), { recursive: true })
  await writeFile(
    join(vaultPath, path),
    [
      '---',
      'type: doc',
      'title: Atlas',
      'project: ' + projectId,
      'status: active',
      '---',
      body,
      '',
    ].join('\n'),
  )
  services = createMemoryServices({
    cwd: root,
    home,
    dataRoot,
    binding: { kind: 'bound', projectId },
    config: { vaultPath, indexBackend: 'sqlite', retrievalEngine: 'lexical' },
  })
  const index = await services.index()
  await index.refresh({ rebuild: true })
  return {
    direct: (args) => searchNotes(index, { ...args, engine: 'lexical' }),
    projected: services.search,
  }
}

for (const route of ['direct', 'projected']) {
  for (const padding of [0, 150]) {
    test(
      route + ' keeps the single ellipsis budget after lowercase expansion (' + padding + ')',
      async (t) => {
        const body =
          'radar copper delta cobalt orchard ' + '.'.repeat(padding) + 'İ'.repeat(400) + ' amber'
        const search = (await fixture(t, body))[route]
        const [hit] = await search({ query, limit: 1 })
        const [raw] = await search({ query, limit: 1, automaticRecall: true })
        assert.equal(raw.snippet, '…')
        // Serialization strips the private alternate, leaving the original line and all markers.
        const original = await promptRecall({
          prompt: query,
          search: () => [JSON.parse(JSON.stringify(raw))],
        })
        assert.deepEqual(original.paths, [path])
        assert.ok(original.text.endsWith('\n  > ' + raw.snippet))
        const maxChars = count(original.text)
        const tight = await promptRecall({ prompt: query, search, maxChars })
        assert.deepEqual(tight.paths, [path])
        assert.deepEqual(
          [count(hit.snippet), tight.chars, count(tight.text)],
          [1, maxChars, maxChars],
        )
        assert.equal(hit.snippet, raw.snippet)
        assert.equal(tight.text, original.text)
        assert.equal(
          (await promptRecall({ prompt: query, search, maxChars: maxChars - 1 })).outcome,
          'budget',
        )
      },
    )
  }

  test(route + ' still selects an ordinary denser passage', async (t) => {
    const body =
      'amber ' + 'filler '.repeat(40) + 'radar copper delta cobalt orchard 🌱' + '.'.repeat(160)
    const search = (await fixture(t, body))[route]
    const [hit] = await search({ query })
    const [raw] = await search({ query, automaticRecall: true })
    assert.doesNotMatch(raw.snippet, /radar copper delta/)
    assert.match(hit.snippet, /radar copper delta/)
    assert.ok(count(hit.snippet) <= Math.min(count(raw.snippet), 120))
    const result = await promptRecall({ prompt: query, search })
    assert.ok(result.text.endsWith('\n  > ' + hit.snippet))
  })
}

const score = (s) => (s.includes('aa bb') ? 2 : 0)
for (const fallback of ['', '…', '🌱']) {
  test('no wider alternative for ' + JSON.stringify(fallback), () => {
    const candidate = 'aa bb extra'
    assert.equal(safeExcerpt({}, candidate, candidate, fallback, score, alignExcerpt), fallback)
  })
}

test('a short right trim includes the ellipsis and counts astral characters once', () => {
  const text = 'prefix 🌱aa bb'
  assert.equal(safeExcerpt({}, text, text, '🌱'.repeat(7), score, alignExcerpt), '…🌱aa bb')
})

test('alignment cannot add a code point beyond the original or 120', () => {
  for (const n of [5, 120, 140]) {
    const fallback = '🌱'.repeat(n)
    const oversized = 'aa bb' + '🌱'.repeat(Math.min(n, 120) - 4)
    assert.equal(
      safeExcerpt({}, 'aa bb', 'aa bb', fallback, score, () => oversized),
      fallback,
    )
  }
})
