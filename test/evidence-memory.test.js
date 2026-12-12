import assert from 'node:assert/strict'
import { mkdir, writeFile, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { openEmbeddingStore } from '../lib/embedding-store.js'
import { createHybridRecall } from '../lib/hybrid-recall.js'
import { promptRecall } from '../lib/prompt-recall.js'
import { serializeRecallTracker, hydrateRecallTracker } from '../lib/recall-state.js'
import { resolveBinding, bootstrapVault } from '../lib/vault.js'
import { makeCurationWorld } from './curation-world.js'

const path = 'Projects/p--11223344/Docs/terms.md'
const lead = {
  path,
  title: 'Map settings',
  hash: 'a',
  sectionId: 'map',
  snippet: 'confirmed here',
  scoreSignals: ['semantic-score:0.76', 'hybrid-rank:1'],
}
const exact = { ...lead, scoreSignals: ['title-exact'] }
const recall = (seenPaths, hit) =>
  promptRecall({ prompt: 'Map settings', seenPaths, search: async () => [hit] })

for (const roundtrip of [false, true])
  test(
    'a pointer can turn into an excerpt once, including across restart=' + roundtrip,
    async () => {
      let seen = new Set()
      assert.equal((await recall(seen, lead)).outcome, 'near-miss')
      if (roundtrip) {
        const snapshot = JSON.parse(JSON.stringify(serializeRecallTracker(seen)))
        seen = new Set([path])
        hydrateRecallTracker(seen, snapshot)
      }
      assert.equal((await recall(seen, lead)).outcome, 'all-seen')
      const upgraded = await recall(seen, exact)
      assert.equal(upgraded.outcome, 'fired')
      assert.match(upgraded.text, /confirmed here/)
      assert.equal((await recall(seen, lead)).outcome, 'all-seen')
      assert.equal((await recall(seen, exact)).outcome, 'all-seen')
      assert.equal(serializeRecallTracker(seen).entries[0][3], 1)
    },
  )
test('consecutive hint to exact can upgrade immediately and old rows keep their cooldown', async () => {
  const seen = new Set()
  await recall(seen, lead)
  assert.equal((await recall(seen, exact)).outcome, 'fired')
  const other = new Set([path])
  hydrateRecallTracker(other, { turn: 2, entries: [[path, 2, 0.8, 1, 'a', 'map', null]] })
  assert.equal((await recall(other, exact)).outcome, 'all-seen')
})
test('weak hints abstain on reranker disagreement and on flat unsupported scores', async () => {
  const other = { ...lead, path: path.replace('terms', 'words') }
  for (const [a, b] of [
    [
      [0.75, 0.05],
      [0.42, 0.88],
    ],
    [
      [0.75, 0.15],
      [null, 0.96],
    ],
    [
      [0.75, null],
      [null, 0.96],
    ],
    [
      [0.76, null],
      [0.755, null],
    ],
  ]) {
    const hits = [lead, other].map((h, i) => ({
      ...h,
      scoreSignals: undefined,
      signals: { semanticScore: [a, b][i][0], rerankScore: [a, b][i][1], tokenHits: 0 },
    }))
    assert.equal(
      (await promptRecall({ prompt: 'some other question', search: async () => hits })).outcome,
      'below-floor',
    )
  }
})
test('an embedded title is a cue only at word boundaries, not in incidental substrings', async () => {
  for (const [title, prompt, yes] of [
    ['Atlas rollback', 'Please run Atlas rollback safely', true],
    ['Atlas rollback', 'Subatlas rollback safely', false],
    ['月桂缓存策略', '请检查月桂缓存策略吧', true],
    ['WAL', 'TLS renewal', false],
    ['Plan 1', 'Choose Plan 10', false],
    ['Map settings', 'Map changes to settings', false],
  ]) {
    const hit = { path, title, snippet: 'fact', scoreSignals: ['token-hits:2', 'source-verified'] }
    assert.equal(
      (await promptRecall({ prompt, search: async () => [hit] })).outcome,
      yes ? 'fired' : 'below-floor',
      prompt,
    )
  }
})
test('unverified metadata, cold logs and inbox entries stay out of automatic recall', async () => {
  for (const h of [
    { ...exact, scoreSignals: ['title-exact', 'frontmatter-broken'] },
    { ...exact, path: path.replace('/Docs/', '/Daily/') },
    { ...exact, path: path.replace('/Docs/', '/Inbox/') },
  ]) {
    assert.equal((await recall(new Set(), h)).text, null)
  }
})
async function setup(t, backend = 'sqlite') {
  const w = await makeCurationWorld(t, {
    config: { indexBackend: backend, retrievalEngine: 'lexical' },
  })
  const opts = { home: w.home, dataRoot: w.dataRoot }
  const b = await resolveBinding({ cwd: w.repo, vaultRoot: w.vault, mode: 'local', ...opts })
  await bootstrapVault(b, opts)
  const folder = join(w.vault, b.relativeDir, 'Docs')
  await mkdir(folder, { recursive: true })
  const add = async (name, title, body, meta = 'status: active') =>
    writeFile(
      join(folder, name + '.md'),
      [
        '---',
        'type: doc',
        'project: ' + b.projectId,
        'session: ' + name,
        'title: ' + title,
        meta,
        '---',
        body,
      ].join('\n'),
    )
  const ask = (prompt, seenPaths) => promptRecall({ prompt, search: w.services.search, seenPaths })
  return { w, b, folder, add, ask }
}
for (const backend of ['scan', 'sqlite']) {
  test(
    backend + ': excluded rows cannot starve the automatic window but remain searchable',
    async (t) => {
      const { w, add, ask } = await setup(t, backend)
      for (let i = 0; i < 10; i++)
        await add(
          'shadow' + i,
          'Export format',
          'pending',
          'status: ' + (i % 2 ? 'provisional' : 'contested'),
        )
      await add('active', 'Export format limits', 'size is 220')
      const r = await ask('Export format')
      assert.match(r.text ?? '', /size is 220/)
      assert.equal(r.injected, 1)
      assert.ok(
        (await w.services.search({ query: 'Export format' })).some(
          (h) => h.status === 'provisional',
        ),
      )
    },
  )
  test(backend + ': generated navigation pages do not consume automatic slots', async (t) => {
    const { w, folder, add, ask } = await setup(t, backend)
    for (let i = 0; i < 10; i++) {
      await mkdir(join(folder, 'sub' + i), { recursive: true })
      await add('sub' + i + '/index', 'Amber routing', 'navigation only')
    }
    await add('route', 'Amber routing guide', 'send to queue 4')
    const explicit = await w.services.search({ query: 'Amber routing', limit: 8 })
    assert.ok(explicit.some((h) => h.path.endsWith('/index.md')))
    const result = await ask('Amber routing')
    assert.match(result.text ?? '', /send to queue 4/)
    assert.equal(result.hits, 1)
  })
  test(
    backend + ': three cross-session copies spend one slot and distinct limits survive',
    async (t) => {
      const { w, add, ask } = await setup(t, backend)
      for (let i = 0; i < 3; i++) await add('copy' + i, 'Export format', 'Use JSONL')
      await add('extra', 'Export format limits', 'size is 220')
      const r = await ask('Export format')
      assert.equal(r.injected, 2)
      assert.equal(r.text.match(/Use JSONL/g).length, 1)
      assert.match(r.text, /size is 220/)
      assert.equal((await w.services.search({ query: 'Export format' })).length, 4)
    },
  )
}
test('same-title variants with identical visible prefixes must be flagged, not merged', async (t) => {
  const { add, ask } = await setup(t)
  for (const n of [10, 100])
    await add('variant' + n, 'Parallel jobs', 'shared prefix '.repeat(30) + 'max ' + n)
  const r = await ask('Parallel jobs')
  assert.match(r.text, /同名/)
  assert.match(r.text, /variant10\.md/)
  assert.match(r.text, /variant100\.md/)
  assert.doesNotMatch(r.text, /shared prefix/)
})
test('an overdue review is signalled before using the claim, without touching the file', async (t) => {
  const { folder, add, ask } = await setup(t)
  await add(
    'review',
    'Runbook revision',
    'still useful',
    'status: active\nreview_after: 2001-02-03',
  )
  const p = join(folder, 'review.md')
  const bytes = await readFile(p)
  const r = await ask('Runbook revision')
  assert.match(r.text, /待复查/)
  assert.match(r.text, /2001-02-03/)
  assert.deepEqual(await readFile(p), bytes)
})
test('semantic recall refuses outdated vectors before and after the index sees a changed file', async (t) => {
  const { w, b, folder, add } = await setup(t)
  await add('entry', 'Orchid policy', 'old claim')
  const p = b.relativeDir + '/Docs/entry.md'
  const { readNote } = await import('../lib/index-db.js')
  let row = await readNote(w.vault, p, null)
  const store = await openEmbeddingStore({
    dataRoot: w.dataRoot,
    vaultRoot: w.vault,
    model: 'fake',
    dimensions: 2,
  })
  const provider = { embed: async ({ texts }) => ({ vectors: texts.map(() => [1, 0]) }) }
  const runtime = createHybridRecall({
    vaultRoot: w.vault,
    provider,
    index: { candidateNotes: async () => [row] },
    store,
  })
  const run = () =>
    runtime.rank({
      query: 'unrelated',
      filters: {
        kind: 'project',
        projectId: b.projectId,
        projectId8: b.projectId.slice(0, 8),
        excludeStatuses: ['archived'],
      },
      lexicalTop: [],
      limit: 3,
    })
  await runtime.warm()
  assert.equal((await run())[0].path, p)
  const current = await readFile(join(folder, 'entry.md'), 'utf8')
  await writeFile(join(folder, 'entry.md'), current.replace('old claim', 'other topic'))
  assert.equal((await run()).length, 0, 'disk changed before the SQLite snapshot')
  row = await readNote(w.vault, p, null)
  assert.equal((await run()).length, 0, 'SQLite advanced past the saved vector')
  await runtime.warm()
  assert.equal((await run())[0].snippet, 'other topic')
})

test('a weaker verified variant still prevents one-sided injection', async () => {
  const hits = [6, 2].map((n) => ({
    path: path.replace('terms', 'terms' + n),
    type: 'doc',
    title: 'Rate limits',
    snippet: 'Allowed ' + n,
    signals: { verifiedSource: true, tokenHits: n, evidence: { digest: 'different' + n } },
  }))
  const result = await promptRecall({
    prompt: 'Check maximum allowed rate for project exports',
    search: async () => hits,
  })
  assert.match(result.text, /同名/)
  assert.doesNotMatch(result.text, /Allowed/)
})
test('an absent vault never turns an unverified dense row into an automatic excerpt', async () => {
  const runtime = createHybridRecall({
    index: {
      candidateNotes: async () => [{ path, title: 'Unavailable', body: 'unreadable', hash: 'a' }],
    },
    store: { snapshot: () => ({ vectors: new Map([[path, [1, 0]]]), size: 1 }) },
    provider: { embed: async () => ({ vectors: [[1, 0]] }) },
  })
  const r = await promptRecall({
    prompt: 'no such file',
    search: (args) => runtime.rank({ ...args, filters: { automaticRecall: true }, lexicalTop: [] }),
  })
  assert.equal(r.text, null)
})
test('a verified title remains visible while its stale embedding is excluded', async () => {
  const alt = path.replace('terms', 'distractor')
  const rows = [
    { path, hash: 'new' },
    { path: alt, hash: 'valid' },
  ]
  const runtime = createHybridRecall({
    index: { candidateNotes: async () => rows },
    store: {
      snapshot: () => ({
        vectors: new Map([
          [path, [1, 0]],
          [alt, [1, 0]],
        ]),
        hashes: new Map([
          [path, 'old'],
          [alt, 'valid'],
        ]),
        size: 2,
      }),
    },
    provider: { embed: async () => ({ vectors: [[1, 0]] }) },
  })
  const lexicalTop = [
    {
      path,
      hash: 'new',
      snippet: 'newly changed title',
      signals: { titleContains: true, verifiedSource: true },
    },
  ]
  const [first] = await runtime.rank({ query: 'changed title', limit: 1, lexicalTop, filters: {} })
  assert.equal(first.path, path)
  assert.equal(first.signals.semanticScore, null)
})

test('hybrid search never attributes an old lexical cue to the new body', async () => {
  const runtime = createHybridRecall({
    index: { candidateNotes: async () => [{ path, hash: 'new', body: 'new value' }] },
    store: {
      snapshot: () => ({
        vectors: new Map([[path, [1, 0]]]),
        hashes: new Map([[path, 'new']]),
        size: 1,
      }),
    },
    provider: { embed: async () => ({ vectors: [[1, 0]] }) },
  })
  const hits = await runtime.rank({
    query: 'old value',
    limit: 1,
    lexicalTop: [
      {
        path,
        hash: 'old',
        snippet: 'old value',
        signals: { phraseContains: true, verifiedSource: true },
      },
    ],
    filters: { automaticRecall: true },
  })
  assert.equal(hits.length, 0)
})

test('a follow-up prioritizes the relevant part of a long verified source', async (t) => {
  const { w, add, ask } = await setup(t)
  const context = 'Review Orchid export'
  await add(
    'guide',
    'Orchid export',
    'How the export job runs weekly. ' +
      'The files are stored locally. '.repeat(12) +
      '\nRetry failures use a 45-second delay before sending a new request.',
  )
  const seenPaths = new Set()
  const first = await ask(context, seenPaths)
  assert.doesNotMatch(first.text, /45-second/)
  const r = await promptRecall({
    prompt: 'How does it delay retries after failures?',
    context,
    seenPaths,
    search: w.services.search,
  })
  assert.match(r.text, /45-second delay/)
  assert.doesNotMatch(r.text, /runs weekly/)
  assert.ok(r.chars <= 900)
})
