import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'

import { validateConfig } from '../lib/config.js'
import { openEmbeddingStore } from '../lib/embedding-store.js'
import { createHybridRecall } from '../lib/hybrid-recall.js'
import { searchNotes } from '../lib/search.js'
import { createMemoryServices } from '../lib/services.js'
import { registerTreeCleanup } from './platform-capabilities.js'

const a = '43187239-fcb4-4add-8b06-b97ee43e1351'
const b = '550e8400-e29b-41d4-a716-446655440000'
const model = 'scope-test'
const weak = 'Golden flower arrangements'
const title = 'Amber Copper'
const notes = [
  [a, title, 'alpha'],
  [a, 'Saffron Journal', 'target'],
  [a, 'Former season', 'past', 'archived'],
  [b, 'Side plant', 'beta'],
  [a, 'Open question', 'uncertain', 'contested', 'decision'],
]
function pathOf(i) {
  const [id, , name] = notes[i]
  return `Projects/test--${id.slice(0, 8)}/Docs/${name}.md`
}
const other = { scope: 'all', projectId: b, query: notes[3][1] }

async function eventually(condition) {
  const end = Date.now() + 5000
  while (!(await condition())) {
    assert.ok(Date.now() < end, 'expected background work to finish')
    await delay(10)
  }
}

async function fixture(t, { bound = true, enabled = true, rerank = false } = {}) {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'scoped-warm-'))
  const cleanup = registerTreeCleanup(t, home)
  const vaultRoot = join(home, 'notes'),
    dataRoot = join(home, 'cache')
  const file = (i) => join(vaultRoot, pathOf(i))
  async function put(i, content) {
    const [id, title, key, status = 'active', type = 'doc'] = notes[i]
    await mkdir(dirname(file(i)), { recursive: true })
    await writeFile(
      file(i),
      `---\nproject: ${id}\nstatus: ${status}\ntype: ${type}\ntitle: ${title}\n---\nmarker-${content ?? key}\n`,
    )
  }
  await Promise.all(notes.map((_, i) => put(i)))
  const calls = []
  const control = {}
  const server = createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const packet = JSON.parse(Buffer.concat(chunks))
    calls.push(packet)
    if (packet.kind === 'passage') await control.gate
    if (control.fail) return res.writeHead(503).end()
    res.setHeader('content-type', 'application/json')
    const output = packet.candidates?.map(({ id }) => ({ id, score: 0.5 })) ?? {
      model,
      dimensions: 2,
      vectors: packet.texts.map((text) =>
        rerank || packet.kind === 'query' || text.includes('marker-target') ? [1, 0] : [0, 1],
      ),
    }
    res.end(JSON.stringify(output))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  cleanup(() => {
    server.closeAllConnections()
    server.close()
  })
  const config = validateConfig({
    vaultPath: vaultRoot,
    indexBackend: 'sqlite',
    retrievalEngine: 'hybrid',
    autoCurate: false,
    initGitOnCreate: false,
    retrievalProvider: {
      enabled,
      endpoint: 'http://127.0.0.1:' + server.address().port,
      model,
      dimensions: 2,
      timeoutMs: 3000,
      egress: 'loopback',
      rerank,
    },
  })
  const store = await openEmbeddingStore({ dataRoot, vaultRoot, model, dimensions: 2 })
  const cached = async (...ids) =>
    eventually(async () => {
      const snap = await store.snapshot()
      return snap.size === ids.length && ids.every((i) => snap.vectors.has(pathOf(i)))
    })
  const start = async () => {
    const services = createMemoryServices({
      config,
      home,
      dataRoot,
      cwd: home,
      binding: bound ? { kind: 'bound', projectId: a } : undefined,
    })
    cleanup(() => services.close())
    const index = await services.index()
    assert.equal((await index.waitReady(undefined, 10000)).ready, true)
    return {
      services,
      index,
      search: (args = {}, signal) =>
        services.search({ query: title, type: 'doc', ...args }, signal, {}),
    }
  }
  const passages = () =>
    calls
      .filter((c) => c.kind === 'passage')
      .flatMap((c) => c.texts.map((text) => text.match(/marker-(\w+)/u)?.[1]))
      .sort()
  return {
    ...(await start()),
    start,
    file,
    put,
    store,
    cached,
    calls,
    control,
    passages,
    config,
    vaultRoot,
  }
}

for (const [name, options, args, code] of [
  ['mismatch', {}, { projectId: b }, 'project-mismatch'],
  ['unbound', { bound: false }, {}, 'project-unbound'],
  ['blank', {}, { query: ' ' }, 'RangeError'],
  ['limit', {}, { limit: 51 }, 'RangeError'],
  ['invalid scope', {}, { scope: 'invalid' }, 'RangeError'],
  ['cancelled', {}, {}, 'aborted'],
  ['disabled', { enabled: false }, {}],
  ['empty global', {}, { scope: 'global' }],
])
  test('no provider requests or cache writes on ' + name, async (t) => {
    const { search, calls, store, services, index } = await fixture(t, options)
    const candidates = t.mock.method(index, 'candidateNotes')
    const request = search(args, name === 'cancelled' ? AbortSignal.abort() : undefined)
    if (code) await assert.rejects(request, (e) => (e.code ?? e.name) === code)
    else await request
    await delay(40)
    await services.close()
    assert.deepEqual(calls, [])
    if (code) assert.equal(candidates.mock.callCount(), 0)
    await assert.rejects(readFile(store.path), { code: 'ENOENT' })
  })

test('a denied request cannot widen the next warm, and the first weak lookup uses it', async (t) => {
  const { search, cached, passages, calls } = await fixture(t)
  await assert.rejects(search({ projectId: b }), { code: 'project-mismatch' })
  assert.deepEqual(
    (await search()).map((h) => h.path),
    [pathOf(0)],
  )
  await eventually(() => passages().length > 0)
  assert.deepEqual(passages(), ['alpha', 'target'])
  await cached(0, 1)
  assert.equal((await search({ query: weak }))[0].path, pathOf(1))
  assert.deepEqual(
    calls.map((c) => c.kind),
    ['passage', 'query'],
  )
})

test('automatic exclusions, history, explicit whole refresh and deletion are independent', async (t) => {
  const { search, index, config, vaultRoot, store, cached, passages, file } = await fixture(t)
  await search({ type: null, automaticRecall: true, includeHistory: true })
  await eventually(() => passages().length > 0)
  assert.deepEqual(passages(), ['alpha', 'target'])
  await cached(0, 1)
  await search({ includeHistory: true })
  await cached(0, 1, 2)
  const runtime = createHybridRecall({ config, vaultRoot, index, store })
  await runtime.warm()
  assert.deepEqual(passages(), ['alpha', 'beta', 'past', 'target', 'uncertain'])
  await rm(file(0))
  await index.refresh({ full: true })
  await runtime.warm()
  assert.equal((await store.snapshot()).vectors.has(pathOf(0)), false)
  assert.deepEqual(runtime.status(), { warming: false, warmError: null })
})

test('a foreign cache cannot mask a cold request, and a restart refreshes only changed local rows', async (t) => {
  const { services, search, cached, start, put, passages, calls, store } = await fixture(t)
  await search(other)
  await eventually(() => passages().length > 0)
  assert.deepEqual(passages(), ['beta'])
  await cached(3)
  assert.deepEqual(await search({ query: weak }), [])
  await cached(0, 1, 3)
  assert.equal(
    calls.some((c) => c.kind === 'query'),
    false,
  )
  await services.close()
  await put(1, 'targetNew')
  const next = await start()
  await next.search()
  await eventually(() => passages().includes('targetNew'))
  await next.services.close()
  assert.deepEqual(passages(), ['alpha', 'beta', 'target', 'targetNew'])
  assert.equal((await store.snapshot()).size, 3)
})

test('queued scopes warm once apiece while a cancelled waiter sends nothing', async (t) => {
  const { search, control, passages, cached } = await fixture(t)
  const gate = Promise.withResolvers()
  control.gate = gate.promise
  try {
    assert.equal((await search())[0].path, pathOf(0))
    await eventually(() => passages().length > 0)
    const ctl = new AbortController()
    await search({ includeHistory: true }, ctl.signal)
    ctl.abort()
    await search(other)
    await search()
    assert.deepEqual(passages(), ['alpha', 'target'])
  } finally {
    gate.resolve()
  }
  await cached(0, 1, 3)
  assert.deepEqual(passages(), ['alpha', 'beta', 'target'])
})

test('a replacement or deletion after indexing does not authorize the old body', async (t) => {
  const { search, put, file, passages, cached } = await fixture(t)
  await put(1, 'replacement')
  await rm(file(2))
  await search({ includeHistory: true })
  await eventually(() => passages().length > 0)
  assert.deepEqual(passages(), ['alpha'])
  await cached(0)
})

test('reranking cannot forward a withdrawn body from a previously warm cache', async (t) => {
  const { search, put, config, vaultRoot, index, store, calls } = await fixture(t, { rerank: true })
  await createHybridRecall({ config, vaultRoot, index, store }).warm()
  await search({ query: weak })
  assert.ok(
    calls.some((packet) => packet.candidates?.length === 2),
    JSON.stringify(calls),
  )
  await put(1, 'replacement')
  calls.length = 0
  const hits = await search({ query: weak })
  assert.ok(!hits.some((h) => h.path === pathOf(1)))
  assert.doesNotMatch(JSON.stringify(calls), /marker-target/u)
})

test('a failed passage request is diagnosed, then retried by the next admitted search', async (t) => {
  const { search, services, cached, control } = await fixture(t)
  control.fail = true
  await search()
  await eventually(async () =>
    (await services.admin({ action: 'diagnostics' })).result.events.some(
      (e) => e.outcome === 'embedding-warm-failed',
    ),
  )
  control.fail = false
  await search()
  await cached(0, 1)
})

test('sparse exact alias breaks a fused tie without changing lexical or sparse ranks', async (t) => {
  const { index, put, file } = await fixture(t)
  await put(0, 'alpha')
  await writeFile(
    file(1),
    (await readFile(file(1), 'utf8')).replace('type: doc', 'type: doc\naliases: [Copper]') +
      'Copper Copper Copper',
  )
  await index.refresh({ full: true })
  const hits = await searchNotes(index, { query: 'Copper', engine: 'sparse' })
  assert.deepEqual(
    hits.map((h) => [h.path, h.signals.lexicalRank, h.signals.sparseRank]),
    [
      [pathOf(1), 2, 1],
      [pathOf(0), 1, 2],
    ],
  )
})

test('a failed readiness check cannot dispatch a background refresh', async (t) => {
  const { search, services, index, calls } = await fixture(t)
  t.mock.method(index, 'waitReady', async () => ({ ready: false, reason: 'scanning' }))
  await assert.rejects(search(), { code: 'index-not-ready' })
  await services.close()
  assert.deepEqual(calls, [])
})

test('a short-lived hook can finish a local warm for the next process', async (t) => {
  const { services, search, store, start, passages } = await fixture(t)
  assert.deepEqual(await search({ query: weak }), [])
  await services.close({ waitForLocalWarm: true })
  assert.equal((await store.snapshot()).size, 2)
  assert.deepEqual(passages(), ['alpha', 'target'])
  const next = await start()
  assert.equal((await next.search({ query: weak }))[0].path, pathOf(1))
  assert.deepEqual(passages(), ['alpha', 'target'])
})

test('shutdown aborts in-flight work and prevents dispatch of the queued scope', async (t) => {
  const { search, services, control, passages, store } = await fixture(t)
  const gate = Promise.withResolvers()
  control.gate = gate.promise
  try {
    await search()
    await eventually(() => passages().length > 0)
    await search(other)
    await services.close()
  } finally {
    gate.resolve()
  }
  assert.deepEqual(passages(), ['alpha', 'target'])
  assert.equal((await store.snapshot()).size, 0)
})

test('a partial inventory preserves other entries until a complete scan confirms deletion', async (t) => {
  const { index, store, config, vaultRoot, file } = await fixture(t)
  const runtime = createHybridRecall({ index, store, config, vaultRoot })
  await runtime.warm()
  await rm(file(3))
  await index.refresh({ full: true })
  const partial = t.mock.method(index, 'embeddingInventory', () => null)
  await runtime.warm()
  assert.ok((await store.snapshot()).vectors.has(pathOf(3)))
  partial.mock.restore()
  await runtime.warm()
  assert.ok(!(await store.snapshot()).vectors.has(pathOf(3)))
})

test('repeat strong hits check identities without reading candidate bodies again', async (t) => {
  const { index, store, config, vaultRoot, passages } = await fixture(t)
  const runtime = createHybridRecall({ index, store, config, vaultRoot })
  const strong = async () => {
    await searchNotes(index, { engine: 'hybrid', query: title, type: 'doc', hybrid: runtime })
    await eventually(() => !runtime.status().warming)
  }
  await strong()
  const calls = t.mock.method(index, 'candidateNotes')
  await strong()
  assert.deepEqual(passages(), ['alpha', 'target'])
  assert.equal(calls.mock.callCount(), 1)
  assert.ok((await calls.mock.calls[0].result).every((row) => !Object.hasOwn(row, 'body')))
})

test('a fresh weak lookup prunes confirmed deletions even when all remaining rows are ready', async (t) => {
  const { services, search, cached, start, file, store } = await fixture(t)
  await search()
  await cached(0, 1)
  await services.close()
  await rm(file(0))
  const next = await start()
  assert.equal((await next.search({ query: weak }))[0].path, pathOf(1))
  await eventually(async () => !(await store.snapshot()).vectors.has(pathOf(0)))
})

test('a populated real index cannot authorize an unscoped direct rank call', async (t) => {
  const { index, store, config, vaultRoot, calls } = await fixture(t, { rerank: true })
  const runtime = createHybridRecall({ index, store, config, vaultRoot })
  await runtime.warm()
  calls.length = 0
  for (const filters of [{}, { kind: 'unknown' }]) {
    const hits = await runtime.rank({ filters, query: weak, lexicalTop: [], limit: 3 })
    assert.equal(hits.length, 0)
    assert.equal(calls.length, 0)
  }
})

test('invalid direct hybrid requests cannot schedule an otherwise authorized scope', async (t) => {
  const { index, config, store, vaultRoot, calls } = await fixture(t)
  const runtime = createHybridRecall({ index, config, store, vaultRoot })
  const all = {
    query: weak,
    limit: 3,
    lexicalTop: [],
    filters: { kind: 'all', excludeStatuses: [], type: null },
  }
  for (const invalid of [
    { query: ' ' },
    { query: 42 },
    { limit: 0 },
    { limit: 51 },
    { limit: 1.5 },
    { denseQuery: ' ' },
  ]) {
    await assert.rejects(runtime.rank({ ...all, ...invalid }), RangeError)
    assert.equal(runtime.status().warming, false)
  }
  for (const projectId of [a, b]) {
    const filters = { kind: 'project', projectId, projectId8: b.slice(0, 8), excludeStatuses: [] }
    const hits = await runtime.rank({ ...all, filters })
    assert.equal(hits.length, 0)
    assert.equal(runtime.status().warming, false)
  }
  assert.deepEqual(calls, [])
  assert.equal((await store.snapshot()).size, 0)
})

test('a weak lookup after switching back prunes deletions while retaining the other project', async (t) => {
  const { search, index, cached, file, passages } = await fixture(t)
  await search()
  await cached(0, 1)
  await search(other)
  await cached(0, 1, 3)
  await rm(file(0))
  await index.refresh({ full: true })
  assert.equal((await search({ query: weak }))[0].path, pathOf(1))
  await cached(1, 3)
  assert.deepEqual(passages(), ['alpha', 'beta', 'target'])
})

test('an unbound real index refuses direct project ranking but accepts all and global', async (t) => {
  const { index, store, config, vaultRoot, calls, passages } = await fixture(t, { bound: false })
  const runtime = createHybridRecall({ index, store, config, vaultRoot })
  const rank = (filters) => runtime.rank({ query: weak, limit: 3, lexicalTop: [], filters })
  const project = { kind: 'project', projectId: a, projectId8: a.slice(0, 8), excludeStatuses: [] }
  assert.equal(index.boundProjectId, null)
  assert.equal((await rank(project)).hybridFallback, 'scope-unavailable')
  assert.equal(runtime.status().warming, false)
  assert.deepEqual(calls, [])
  assert.equal(
    (await rank({ kind: 'global', excludeStatuses: [] })).hybridFallback,
    'store-warming',
  )
  assert.deepEqual(calls, [])
  const all = { kind: 'all', excludeStatuses: [] }
  await rank(all)
  await eventually(() => !runtime.status().warming)
  assert.deepEqual(passages(), ['alpha', 'beta', 'past', 'target', 'uncertain'])
  calls.length = 0
  assert.equal((await rank(project)).hybridFallback, 'scope-unavailable')
  assert.deepEqual(calls, [])
  assert.equal((await rank(all))[0].path, pathOf(1))
})

test('a colliding graph owner cannot import an out-of-scope edge or tag even after the ID changes', async (t) => {
  const { file, index, put } = await fixture(t)
  const filters = { kind: 'project', projectId: a, projectId8: a.slice(0, 8), type: 'doc' }
  const localTarget = pathOf(1)
  const foreign = await readFile(file(3), 'utf8')
  // An explicit foreign ID can also collide with a local path fallback.
  await writeFile(
    file(3),
    foreign.replace('type: doc', 'type: doc\nid: ' + pathOf(0) + '\ntags: [foreign]') +
      '[[' +
      localTarget +
      ']]',
  )
  await index.refresh({ full: true })
  const check = async () => {
    const graph = await index.graphSnapshot(filters)
    assert.ok(graph.nodes.some((n) => n.path === pathOf(0)))
    assert.ok(graph.nodes.some((n) => n.path === localTarget))
    assert.deepEqual(graph.links, [])
    assert.deepEqual(graph.tags, [])
  }
  await check()
  await put(3, 'no collision now')
  await index.refresh({ full: true })
  await check()
})

test('opening an old index clears stale graph owners once without changing Markdown', async (t) => {
  const { index, services, start, file } = await fixture(t)
  const dbPath = index.status().dbPath
  const contents = () => Promise.all(notes.map((_, i) => readFile(file(i), 'utf8')))
  const before = await contents()
  await services.close()
  const { DatabaseSync } = await import('node:sqlite')
  const old = new DatabaseSync(dbPath)
  try {
    old.exec("UPDATE kv SET value='5' WHERE key='link_parser_version'")
    old.prepare('INSERT INTO tags VALUES (?,?)').run(pathOf(0), 'stale-owner')
    old.prepare('INSERT INTO links VALUES (?,?,?)').run(pathOf(0), pathOf(1), pathOf(1))
  } finally {
    old.close()
  }
  const repaired = await start()
  const graph = await repaired.index.graphSnapshot()
  assert.deepEqual(graph.tags, [])
  assert.deepEqual(graph.links, [])
  await repaired.services.close()
  const verified = new DatabaseSync(dbPath)
  try {
    verified.exec(
      "CREATE TRIGGER detect_reparse BEFORE UPDATE OF hash ON notes BEGIN SELECT RAISE(FAIL,'unexpected reparse'); END",
    )
  } finally {
    verified.close()
  }
  const reopened = await start()
  assert.deepEqual((await reopened.index.graphSnapshot()).tags, [])
  assert.deepEqual(await contents(), before)
})

test('ordinary rerank sends only the selected Markdown for a cross-project ID collision', async (t) => {
  const { file, index, search, calls, cached } = await fixture(t, { rerank: true })
  for (const [i, label] of [
    [0, 'OWN'],
    [3, 'OTHER'],
  ]) {
    const content = (await readFile(file(i), 'utf8')).replace(
      'type: doc',
      'type: doc\nid: common\nretrieval: {"aliases":["' +
        label +
        '_ALIAS"]}\ntags: [' +
        label +
        '_TAG]',
    )
    await writeFile(file(i), content)
  }
  await index.refresh({ full: true })
  await search()
  await cached(0, 1)
  await search({ query: weak })
  const candidates = calls.find((c) => c.candidates)?.candidates
  assert.equal(candidates?.length, 2)
  assert.match(candidates.find((c) => c.id === pathOf(0)).text, /OWN_ALIAS/u)
  assert.doesNotMatch(JSON.stringify(calls), /OTHER_ALIAS|OTHER_TAG|marker-beta|Side plant/u)
})
