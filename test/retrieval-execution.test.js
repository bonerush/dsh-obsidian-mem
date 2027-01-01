import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setImmediate as tick } from 'node:timers/promises'
import { openEmbeddingStore } from '../lib/embedding-store.js'
import { createHybridRecall } from '../lib/hybrid-recall.js'
import { openIndex } from '../lib/index-db.js'
import { createQueryCache } from '../lib/query-cache.js'
import * as search from '../lib/search.js'
import { createMemoryServices } from '../lib/services.js'
import { registerTreeCleanup } from './platform-capabilities.js'

const projectId = '5c2e9a11-8f34-4b6d-9c25-1a2b3c4d5e6f'
const relativeDir = 'Projects/demo--5c2e9a11'
const path = relativeDir + '/Docs/alpha.md'
const vector = new Float64Array([1, 0])
const config = {
  retrievalProvider: { enabled: true, model: 'fake', dimensions: 2 },
  retrievalEngine: 'hybrid',
  indexBackend: 'sqlite',
}

async function fixture(t) {
  const home = await mkdtemp(join(tmpdir(), 'query-execution-'))
  const vaultRoot = join(home, 'vault')
  const dataRoot = join(home, 'data')
  const clean = registerTreeCleanup(t, home)
  await mkdir(join(vaultRoot, relativeDir, 'Docs'), { recursive: true })
  const write = (body) =>
    writeFile(
      join(vaultRoot, path),
      [
        '---',
        'type: doc',
        'title: Alpha',
        'status: active',
        'project: ' + projectId,
        '---',
        body,
        '',
      ].join('\n'),
    )
  await write('Container deployment')
  const index = await openIndex({ home, vaultRoot, dataRoot, projectId, backend: 'sqlite' })
  clean(() => index.close())
  assert.equal((await index.waitReady(undefined, 10000)).ready, true)
  const queries = []
  const reads = []
  const source = {
    ...index,
    candidateNotes: (...args) => {
      reads.push(args)
      return index.candidateNotes(...args)
    },
  }
  const provider = {
    async embed(request) {
      if (request.kind === 'query') queries.push(request.texts)
      return { vectors: request.texts.map(() => [...vector]) }
    },
  }
  const hybrid = createHybridRecall({ config, vaultRoot, dataRoot, index: source, provider })
  clean(() => hybrid.close())
  await hybrid.warm()
  assert.equal(hybrid.status().warmError, null)
  reads.length = 0
  return {
    home,
    vaultRoot,
    dataRoot,
    clean,
    index: source,
    write,
    queries,
    reads,
    options: { query: 'orchestration', engine: 'hybrid', hybrid },
  }
}

test('the same encoded query is reused, never the results or source verification', async (t) => {
  const { index, options, queries, write, reads } = await fixture(t)
  const first = await search.searchNotes(index, options)
  const second = await search.searchNotes(index, options)
  assert.deepEqual(
    first.map((x) => x.path),
    [path],
  )
  assert.deepEqual(
    second.map((x) => x.path),
    first.map((x) => x.path),
  )
  assert.equal(queries.length, 1)
  assert.ok(reads.length >= 2 && reads.every(([, keysOnly]) => keysOnly))
  await write('Replaced content')
  assert.deepEqual(
    (await search.searchNotes(index, options)).map((x) => x.path),
    [],
  )
  assert.equal(queries.length, 1)
})

test('scope, automatic mode and actual encoded context partition reuse', async (t) => {
  const { index, options, queries } = await fixture(t)
  for (const over of [
    {},
    { scope: 'all' },
    { automaticRecall: true },
    { hybridContext: 'turn one' },
    { hybridContext: 'turn  one ' },
    { hybridContext: 'turn two' },
  ])
    await search.searchNotes(index, { ...options, ...over })
  assert.equal(queries.length, 5)
})

test('one aborted consumer leaves a concurrent query usable, last abort discards work', async (t) => {
  const pending = []
  const hybrid = createHybridRecall({
    config,
    index: { candidateNotes: async () => [{ path, hash: 'a' }] },
    provider: {
      embed({ signal }) {
        const request = Promise.withResolvers()
        pending.push({ ...request, signal })
        return request.promise
      },
    },
    store: { snapshot: () => ({ vectors: new Map([[path, vector]]) }) },
  })
  t.after(() => hybrid.close())
  const run = (signal, query = 'shared') =>
    hybrid.rank({ query, filters: {}, signal, lexicalTop: [], limit: 1 })
  const a = new AbortController()
  const first = run(a.signal)
  const second = run()
  await tick()
  assert.equal(pending.length, 1)
  a.abort()
  await assert.rejects(first, { code: 'provider-aborted' })
  assert.equal(pending[0].signal.aborted, false)
  pending[0].resolve({ vectors: [vector] })
  assert.equal((await second).length, 1)
  const b = new AbortController()
  const isolated = run(b.signal, 'retry')
  await tick()
  b.abort()
  await assert.rejects(isolated, { code: 'provider-aborted' })
  assert.equal(pending[1].signal.aborted, true)
  pending[1].resolve({ vectors: [vector] })
  const retry = run(undefined, 'retry')
  await tick()
  assert.equal(pending.length, 3)
  pending[2].reject(new Error('offline'))
  assert.equal((await retry).hybridFallback, 'provider-error')
  const next = run(undefined, 'retry')
  await tick()
  assert.equal(pending.length, 4)
  await hybrid.close()
  await assert.rejects(next, { code: 'provider-aborted' })
  assert.equal(pending[3].signal.aborted, true)
})

test('LOCAL_LOOKUP forces the bound project and bypasses the configured hybrid provider', async (t) => {
  const { home, vaultRoot, dataRoot, clean } = await fixture(t)
  assert.equal(typeof search.LOCAL_LOOKUP, 'symbol')
  const services = createMemoryServices({
    home,
    cwd: home,
    dataRoot,
    config: { ...config, vaultPath: vaultRoot },
    binding: { kind: 'bound', projectId, relativeDir },
  })
  clean(() => services.close())
  const hits = await services.search({
    query: 'deployment',
    scope: 'global',
    [search.LOCAL_LOOKUP]: true,
  })
  assert.deepEqual(
    hits.map((h) => h.path),
    [path],
  )
  assert.equal(hits.retrievalEngine, undefined)
})

test('only 32 live encodings survive and the same scope expires at 60 seconds', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 })
  let count = 0
  const hybrid = createHybridRecall({
    config,
    index: { candidateNotes: async () => [{ path, hash: 'a' }] },
    provider: {
      async embed() {
        count++
        return { vectors: [vector] }
      },
    },
    store: { snapshot: () => ({ vectors: new Map([[path, vector]]) }) },
  })
  t.after(() => hybrid.close())
  const run = (query, selectionKey = 'area1-generation1') =>
    hybrid.rank({ query, filters: { selectionKey }, lexicalTop: [], limit: 1 })
  for (let i = 0; i < 33; i++) await run(String(i))
  await run('32')
  assert.equal(count, 33)
  await run('0')
  assert.equal(count, 34)
  await run('0', 'area1-generation2')
  assert.equal(count, 35)
  t.mock.timers.tick(59999)
  await run('0')
  assert.equal(count, 35)
  t.mock.timers.tick(1)
  await run('0')
  assert.equal(count, 36)
})

test('partial warm loads only uncached paths and retains the other vector', async (t) => {
  const { index, options, reads, vaultRoot } = await fixture(t)
  const missing = relativeDir + '/Docs/second.md'
  await writeFile(
    join(vaultRoot, missing),
    [
      '---',
      'title: Second',
      'type: doc',
      'project: ' + projectId,
      'status: active',
      '---',
      'Container guidance',
      '',
    ].join('\n'),
  )
  await index.refresh({ full: true })
  await search.searchNotes(index, options)
  await settled(options.hybrid)
  assert.deepEqual(
    reads.filter(([, keysOnly]) => !keysOnly).map(([, , paths]) => paths),
    [[missing]],
  )
  assert.deepEqual((await search.searchNotes(index, options)).map((h) => h.path).sort(), [
    path,
    missing,
  ])
})

async function settled(hybrid) {
  const deadline = Date.now() + 5000
  while (hybrid.status().warming && Date.now() < deadline) await tick()
  assert.equal(hybrid.status().warming, false)
  assert.equal(hybrid.status().warmError, null)
}

for (const query of ['orchestration', 'Alpha']) {
  test(
    'first scoped ' +
      query +
      ' search upgrades v1 sections once, including single-section coverage',
    async (t) => {
      const { index, options, reads, vaultRoot, dataRoot, write } = await fixture(t)
      const single = relativeDir + '/Docs/single.md'
      const other = query === 'Alpha' ? 'Methods/away.md' : null
      await write('## Start\nContainer deployment\n## Details\nSecondary marker')
      await writeFile(
        join(vaultRoot, single),
        ['---', 'type: doc', 'title: Single', 'project: ' + projectId, '---', 'One paragraph'].join(
          '\n',
        ),
      )
      if (other) {
        await mkdir(join(vaultRoot, 'Methods'))
        await writeFile(join(vaultRoot, other), '## Away\nOut of scope\n## Tail\nForbidden marker')
      }
      await index.refresh({ full: true })
      await options.hybrid.warm()
      await options.hybrid.close()
      const open = () => openEmbeddingStore({ vaultRoot, dataRoot, model: 'fake', dimensions: 2 })
      const disk = await open()
      const legacy = JSON.parse(await readFile(disk.path, 'utf8'))
      assert.ok(legacy.sectionVectors[path].length > 0)
      if (other) assert.ok(legacy.vectors[other])
      else assert.equal(Object.keys(legacy.vectors).length, 2)
      delete legacy.sectionVectors
      await writeFile(disk.path, JSON.stringify(legacy))

      const passages = []
      const provider = {
        async embed({ texts, kind }) {
          if (kind === 'passage') passages.push(...texts)
          return { vectors: texts.map(() => [0, 1]) }
        },
      }
      for (let attempt = 0; attempt < 2; attempt++) {
        reads.length = 0
        const store = await open()
        const hybrid = createHybridRecall({ config, vaultRoot, index, store, provider })
        try {
          await search.searchNotes(index, { query, hybrid, engine: 'hybrid' })
          await settled(hybrid)
          const snapshot = await store.snapshot()
          assert.equal(snapshot.sectionVectors.get(path)?.length, 1)
          assert.deepEqual([...snapshot.vectors.get(path)], legacy.vectors[path])
          assert.equal(snapshot.sectionVectors.has(single), false)
          if (other) {
            assert.deepEqual([...snapshot.vectors.get(other)], legacy.vectors[other])
            assert.equal(snapshot.sectionVectors.has(other), false)
          }
          assert.deepEqual(
            reads.filter(([, keys]) => !keys).map(([, , paths]) => paths.sort()),
            attempt === 0 ? [[path, single]] : [],
          )
          assert.equal(passages.length, 1)
          assert.match(passages[0], /Secondary marker/u)
        } finally {
          await hybrid.close()
        }
      }
    },
  )
}

test('only settled live encodings can skip dispatch checks, even when a waiter detaches', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 10 })
  const sent = Promise.withResolvers()
  let calls = 0
  const cache = createQueryCache(
    {
      embed() {
        calls++
        return sent.promise
      },
    },
    2,
  )
  const filters = { selectionKey: 'area-version-1' }
  const peek = (over = {}) => cache.peek('query', projectId, { ...filters, ...over })
  const run = (signal) => cache.get('query', projectId, filters, signal)
  const controller = new AbortController()
  const first = run(controller.signal),
    second = run(new AbortController().signal)
  assert.equal(peek(), undefined)
  controller.abort()
  await assert.rejects(first, { code: 'provider-aborted' })
  assert.equal(peek(), undefined)
  sent.resolve({ vectors: [vector] })
  await second
  assert.equal(calls, 1)
  assert.equal(peek(), vector)
  assert.equal(peek({ selectionKey: 'area-version-2' }), undefined)
  assert.equal(peek({ automaticRecall: true }), undefined)
  t.mock.timers.tick(60_000)
  assert.equal(peek(), undefined)
})
