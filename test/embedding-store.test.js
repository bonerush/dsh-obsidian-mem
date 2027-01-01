import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import test from 'node:test'

import {
  EmbeddingStoreError,
  embeddingStorePath,
  embeddingText,
  nextBatchSize,
  openEmbeddingStore,
} from '../lib/embedding-store.js'
import { createRetrievalProvider } from '../lib/retrieval-provider.js'

/**
 * Build one candidate note shaped like index.candidateNotes output. The store
 * embeds title + newline + body, so these fields are the real input.
 */
function note(path, hash, title, body) {
  return {
    path,
    hash,
    title,
    body,
    type: 'gotcha',
    status: 'active',
    updated: '2026-11-02',
    project: null,
  }
}

/** A fake provider.embed that records requests and returns deterministic vectors. */
function fakeEmbed(dimensions = 4) {
  const calls = []
  const embed = async ({ texts, kind }) => {
    calls.push({ texts: [...texts], kind })
    return {
      model: 'fake-model',
      dimensions,
      vectors: texts.map((text) => {
        // Deterministic but text-dependent: a changed text changes the vector.
        const seed = [...text].reduce((sum, char) => (sum + char.codePointAt(0)) % 97, 0)
        return Array.from({ length: dimensions }, (_, index) => (seed + index + 1) / 100)
      }),
    }
  }
  embed.calls = calls
  return embed
}

async function makeStore(t) {
  const dataRoot = await fs.mkdtemp(join(tmpdir(), 'embedding-store-test-'))
  t.after(() => fs.rm(dataRoot, { recursive: true, force: true }))
  const vaultRoot = join(dataRoot, 'vault')
  await fs.mkdir(vaultRoot, { recursive: true })
  const store = await openEmbeddingStore({
    dataRoot,
    vaultRoot,
    model: 'fake-model',
    dimensions: 4,
  })
  return { store, embed: fakeEmbed(), dataRoot, vaultRoot }
}

test('sync embeds every note once and writes a versioned file', async (t) => {
  const { store, embed } = await makeStore(t)
  const notes = [
    note('Projects/p/A.md', 'h1', '甲', '第一条正文'),
    note('Projects/p/B.md', 'h2', '乙', '第二条正文'),
    note('Projects/p/C.md', 'h3', '丙', '第三条正文'),
  ]
  const result = await store.sync(notes, embed)
  assert.deepEqual(result, { embedded: 3, reused: 0, pruned: 0, total: 3, batches: 1 })
  assert.equal(embed.calls.length, 1)
  assert.equal(embed.calls[0].kind, 'passage', 'note embeddings are passages, not queries')
  assert.equal(
    embed.calls[0].texts[0],
    '甲\n第一条正文',
    'title plus newline plus body, the offline convention',
  )

  const file = JSON.parse(await fs.readFile(store.path, 'utf8'))
  assert.equal(file.version, 1)
  assert.equal(file.model, 'fake-model')
  assert.equal(file.dimensions, 4)
  assert.equal(typeof file.vaultRootHash, 'string')
  assert.deepEqual(Object.keys(file.vectors).sort(), [
    'Projects/p/A.md',
    'Projects/p/B.md',
    'Projects/p/C.md',
  ])
  assert.equal(file.vectors['Projects/p/A.md'].length, 4)
  assert.equal(file.hashes['Projects/p/A.md'], 'h1')
})

test('a second sync embeds only the changed note and reuses the rest', async (t) => {
  const { store, embed } = await makeStore(t)
  const notes = [
    note('Projects/p/A.md', 'h1', '甲', '第一条正文'),
    note('Projects/p/B.md', 'h2', '乙', '第二条正文'),
  ]
  await store.sync(notes, embed)
  assert.equal(embed.calls.length, 1)

  const edited = [notes[0], note('Projects/p/B.md', 'h2-new', '乙', '第二条正文改过')]
  const result = await store.sync(edited, embed)
  assert.deepEqual(result, { embedded: 1, reused: 1, pruned: 0, total: 2, batches: 1 })
  assert.equal(embed.calls.length, 2)
  assert.deepEqual(embed.calls[1].texts, ['乙\n第二条正文改过'])

  const unchanged = await store.sync(edited, embed)
  assert.deepEqual(unchanged, { embedded: 0, reused: 2, pruned: 0, total: 2, batches: 0 })
  assert.equal(embed.calls.length, 2, 'an unchanged vault makes zero provider calls')
})

test('a removed note is pruned from the store on the next sync', async (t) => {
  const { store, embed } = await makeStore(t)
  await store.sync(
    [note('Projects/p/A.md', 'h1', '甲', '一'), note('Projects/p/B.md', 'h2', '乙', '二')],
    embed,
  )
  const result = await store.sync([note('Projects/p/A.md', 'h1', '甲', '一')], embed)
  assert.deepEqual(result, { embedded: 0, reused: 1, pruned: 1, total: 1, batches: 0 })
  const file = JSON.parse(await fs.readFile(store.path, 'utf8'))
  assert.deepEqual(Object.keys(file.vectors), ['Projects/p/A.md'])
})

test('a corrupt file is rebuilt, never merged', async (t) => {
  const { store, embed } = await makeStore(t)
  await fs.mkdir(join(store.path, '..'), { recursive: true })
  await fs.writeFile(store.path, '{not json', 'utf8')
  const result = await store.sync([note('Projects/p/A.md', 'h1', '甲', '一')], embed)
  assert.deepEqual(result, { embedded: 1, reused: 0, pruned: 0, total: 1, batches: 1 })
  const file = JSON.parse(await fs.readFile(store.path, 'utf8'))
  assert.deepEqual(Object.keys(file.vectors), ['Projects/p/A.md'])
})

test('a finite but unusable vector rebuilds the note instead of trusting the file', async (t) => {
  const { store, embed } = await makeStore(t)
  await store.sync([note('Projects/p/A.md', 'h1', '甲', '一')], embed)
  const file = JSON.parse(await fs.readFile(store.path, 'utf8'))
  file.vectors['Projects/p/A.md'] = [1, 2]
  await fs.writeFile(store.path, JSON.stringify(file), 'utf8')
  const result = await store.sync([note('Projects/p/A.md', 'h1', '甲', '一')], embed)
  assert.deepEqual(result, { embedded: 1, reused: 0, pruned: 0, total: 1, batches: 1 })
})

test('a different model or dimension starts an empty store', async (t) => {
  const { dataRoot, vaultRoot, embed } = await makeStore(t)
  const first = await openEmbeddingStore({
    dataRoot,
    vaultRoot,
    model: 'fake-model',
    dimensions: 4,
  })
  await first.sync([note('Projects/p/A.md', 'h1', '甲', '一')], embed)

  const otherModel = await openEmbeddingStore({
    dataRoot,
    vaultRoot,
    model: 'other-model',
    dimensions: 4,
  })
  assert.notEqual(otherModel.path, first.path, 'the model tag names the file')
  const otherResult = await otherModel.sync([note('Projects/p/A.md', 'h1', '甲', '一')], embed)
  assert.deepEqual(otherResult, { embedded: 1, reused: 0, pruned: 0, total: 1, batches: 1 })

  const otherDimensions = await openEmbeddingStore({
    dataRoot,
    vaultRoot,
    model: 'fake-model',
    dimensions: 8,
  })
  assert.notEqual(otherDimensions.path, first.path, 'the dimension tag names the file')
})

test('a store file with a mismatched header is not trusted', async (t) => {
  const { store, embed, dataRoot, vaultRoot } = await makeStore(t)
  await store.sync([note('Projects/p/A.md', 'h1', '甲', '一')], embed)
  const file = JSON.parse(await fs.readFile(store.path, 'utf8'))
  file.dimensions = 99
  await fs.writeFile(store.path, JSON.stringify(file), 'utf8')
  const reopened = await openEmbeddingStore({
    dataRoot,
    vaultRoot,
    model: 'fake-model',
    dimensions: 4,
  })
  const result = await reopened.sync([note('Projects/p/A.md', 'h1', '甲', '一')], embed)
  assert.deepEqual(result, { embedded: 1, reused: 0, pruned: 0, total: 1, batches: 1 })
})

test('text is truncated to 1200 code points before it reaches the provider', async (t) => {
  const { store, embed } = await makeStore(t)
  await store.sync([note('Projects/p/A.md', 'h1', '', '字'.repeat(2000))], embed)
  const text = embed.calls[0].texts[0]
  assert.equal([...text].length, 1200)
})

test('the provider is called in batches of at most sixteen texts', async (t) => {
  const { store, embed } = await makeStore(t)
  const notes = Array.from({ length: 17 }, (_, index) =>
    note('Projects/p/' + index + '.md', 'h' + index, '标题' + index, '正文' + index),
  )
  const result = await store.sync(notes, embed)
  assert.deepEqual(result, { embedded: 17, reused: 0, pruned: 0, total: 17, batches: 2 })
  assert.deepEqual(
    embed.calls.map((call) => call.texts.length),
    [16, 1],
  )
})

test('a timed-out batch is bisected until each slice answers', async (t) => {
  const { store } = await makeStore(t)
  const notes = Array.from({ length: 4 }, (_, index) =>
    note('Projects/p/' + index + '.md', 'h' + index, '标题' + index, '正文' + index),
  )
  const base = fakeEmbed()
  const calls = []
  const embed = async (request) => {
    calls.push(request.texts.length)
    if (request.texts.length > 2) {
      const error = new Error('deadline')
      error.code = 'provider-timeout'
      throw error
    }
    return base(request)
  }
  const result = await store.sync(notes, embed)
  assert.deepEqual(result, { embedded: 4, reused: 0, pruned: 0, total: 4, batches: 2 })
  assert.deepEqual(calls, [4, 2, 2], 'the timeout costs one probe, then two halves answer')
  const snapshot = await store.snapshot()
  assert.equal(snapshot.size, 4, 'every note is stored even though the first batch timed out')
})

test('a timeout on a single text is reported, not retried forever', async (t) => {
  const { store } = await makeStore(t)
  const calls = []
  const failing = async (request) => {
    calls.push(request.texts.length)
    const error = new Error('deadline')
    error.code = 'provider-timeout'
    throw error
  }
  const notes = [
    note('Projects/p/A.md', 'h1', '甲', '一'),
    note('Projects/p/B.md', 'h2', '乙', '二'),
  ]
  await assert.rejects(
    store.sync(notes, failing),
    (error) => error instanceof EmbeddingStoreError && error.code === 'provider-timeout',
  )
  assert.deepEqual(calls, [2, 1], 'one probe, then the first single text fails')
  await assert.rejects(fs.readFile(store.path, 'utf8'))
})

test('a finished sync leaves no temporary files behind', async (t) => {
  const { store, embed } = await makeStore(t)
  await store.sync([note('Projects/p/A.md', 'h1', '甲', '一')], embed)
  const entries = await fs.readdir(join(store.path, '..'))
  assert.deepEqual(entries, [basename(store.path)])
})

test('a provider failure leaves the previous file intact and names the failure', async (t) => {
  const { store, embed } = await makeStore(t)
  await store.sync([note('Projects/p/A.md', 'h1', '甲', '一')], embed)
  const before = await fs.readFile(store.path, 'utf8')
  const failing = async () => {
    const error = new Error('provider-unreachable')
    error.code = 'provider-unreachable'
    throw error
  }
  await assert.rejects(
    store.sync([note('Projects/p/B.md', 'h2', '乙', '二')], failing),
    (error) => error instanceof EmbeddingStoreError && error.code === 'provider-unreachable',
  )
  assert.equal(await fs.readFile(store.path, 'utf8'), before)
})

test('snapshot exposes vectors by path and reloads after an external write', async (t) => {
  const { store, embed } = await makeStore(t)
  await store.sync([note('Projects/p/A.md', 'h1', '甲', '一')], embed)
  const snapshot = await store.snapshot()
  const vector = snapshot.vectors.get('Projects/p/A.md')
  assert.equal(vector.length, 4)
  assert.equal(snapshot.size, 1)

  await store.sync(
    [note('Projects/p/A.md', 'h1', '甲', '一'), note('Projects/p/B.md', 'h2', '乙', '二')],
    embed,
  )
  const refreshed = await store.snapshot()
  assert.equal(refreshed.size, 2)
})

test('nextBatchSize scales with wall time and stays within the provider bound', () => {
  // Slow requests scale the next batch toward the 2800 ms target: 16 * 2800 / 4500.
  assert.equal(nextBatchSize(16, 4500), 9)
  assert.equal(nextBatchSize(16, 10000), 4, 'the floor is four, not one')
  // Fast requests grow by one text; a fast full batch cannot grow further.
  assert.equal(nextBatchSize(8, 600), 9)
  assert.equal(nextBatchSize(16, 600), 16)
  // Between fast and slow the size is left alone, and unknown timing keeps it.
  assert.equal(nextBatchSize(16, 2800), 16)
  assert.equal(nextBatchSize(16, 0), 16)
  assert.equal(nextBatchSize(16, Number.NaN), 16)
  // Out-of-range input is clamped to the provider's window.
  assert.equal(nextBatchSize(3, 2800), 4)
  assert.equal(nextBatchSize(99, 500), 16)
})

test('the adaptive sizer shrinks after a slow batch and grows back after fast ones', async (t) => {
  const { store } = await makeStore(t)
  // A fake clock makes the sizing rule deterministic: the first batch is slow
  // (4 s for sixteen texts) and everything after it is fast.
  let clock = 0
  const calls = []
  const embed = async ({ texts }) => {
    calls.push(texts.length)
    clock += texts.length >= 16 ? 4000 : 1000
    return { model: 'fake-model', dimensions: 4, vectors: texts.map(() => [1, 2, 3, 4]) }
  }
  const notes = Array.from({ length: 34 }, (_, index) =>
    note('Projects/p/N' + index + '.md', 'h' + index, '题', '文' + index),
  )
  const result = await store.sync(notes, embed, { now: () => clock })
  // 16 slow -> next 11; 11 fast -> next 12; 7 left.
  assert.deepEqual(calls, [16, 11, 7])
  assert.equal(result.embedded, 34)
  assert.equal(result.batches, 3)
})

test('an explicit batchSize keeps the slices fixed and skips the adaptive sizer', async (t) => {
  const { store } = await makeStore(t)
  let clock = 0
  const calls = []
  const embed = async ({ texts }) => {
    calls.push(texts.length)
    clock += 4000
    return { model: 'fake-model', dimensions: 4, vectors: texts.map(() => [1, 2, 3, 4]) }
  }
  const notes = Array.from({ length: 20 }, (_, index) =>
    note('Projects/p/N' + index + '.md', 'h' + index, '题', '文' + index),
  )
  await store.sync(notes, embed, { batchSize: 8, now: () => clock })
  assert.deepEqual(calls, [8, 8, 4])
})

test('a timed-out request shrinks the next top-level batch, then permits growth', async (t) => {
  const { store } = await makeStore(t)
  // A fake clock: the timed-out request costs 5 s, every success costs 500 ms
  // (fast enough to grow the batch by one text).
  let clock = 0
  const calls = []
  const embed = async ({ texts }) => {
    calls.push(texts.length)
    if (texts.length >= 16) {
      clock += 5000
      const error = new Error('provider-timeout')
      error.code = 'provider-timeout'
      throw error
    }
    clock += 500
    return { model: 'fake-model', dimensions: 4, vectors: texts.map(() => [1, 2, 3, 4]) }
  }
  const notes = Array.from({ length: 44 }, (_, index) =>
    note('Projects/p/N' + index + '.md', 'h' + index, '题', '文' + index),
  )
  const result = await store.sync(notes, embed, { now: () => clock })
  // The sixteen-text request times out, its two eight-text halves succeed, and
  // the shrink applies to the next top-level batch; fast batches then grow by one.
  assert.deepEqual(calls, [16, 8, 8, 8, 9, 10, 1])
  assert.equal(result.embedded, 44)
  assert.equal(result.batches, 6)
})

test('a failed sync checkpoints the vectors it already embedded, and resume skips them', async (t) => {
  const { store } = await makeStore(t)
  let calls = 0
  const flaky = async ({ texts }) => {
    calls += 1
    if (calls > 2) {
      const error = new Error('provider-unreachable')
      error.code = 'provider-unreachable'
      throw error
    }
    return { model: 'fake-model', dimensions: 4, vectors: texts.map(() => [0.1, 0.2, 0.3, 0.4]) }
  }
  const notes = Array.from({ length: 35 }, (_, index) =>
    note('Projects/p/N' + index + '.md', 'h' + index, '题', '文' + index),
  )
  await assert.rejects(
    store.sync(notes, flaky, { batchSize: 16, checkpointBatches: 2 }),
    (error) => error instanceof EmbeddingStoreError && error.code === 'provider-unreachable',
  )
  const checkpoint = JSON.parse(await fs.readFile(store.path, 'utf8'))
  assert.equal(Object.keys(checkpoint.vectors).length, 32, 'two batches were checkpointed')
  assert.equal(Object.keys(checkpoint.hashes).length, 32)

  const healthy = fakeEmbed()
  const result = await store.sync(notes, healthy, { batchSize: 16 })
  assert.deepEqual(result, { embedded: 3, reused: 32, pruned: 0, total: 35, batches: 1 })
  assert.equal(healthy.calls[0].texts.length, 3, 'only the missing three are re-embedded')
})

test('an interrupted sync saves progress even before the first checkpoint', async (t) => {
  const { store } = await makeStore(t)
  let calls = 0
  const flaky = async ({ texts }) => {
    calls += 1
    if (calls > 1) {
      const error = new Error('provider-unreachable')
      error.code = 'provider-unreachable'
      throw error
    }
    return { model: 'fake-model', dimensions: 4, vectors: texts.map(() => [0.1, 0.2, 0.3, 0.4]) }
  }
  const notes = Array.from({ length: 20 }, (_, index) =>
    note('Projects/p/N' + index + '.md', 'h' + index, '题', '文' + index),
  )
  await assert.rejects(
    store.sync(notes, flaky, { batchSize: 8, checkpointBatches: 8 }),
    (error) => error instanceof EmbeddingStoreError,
  )
  const saved = JSON.parse(await fs.readFile(store.path, 'utf8'))
  assert.equal(Object.keys(saved.vectors).length, 8, 'the catch path saved one batch')
  const result = await store.sync(notes, fakeEmbed(), { batchSize: 8 })
  assert.deepEqual(result, { embedded: 12, reused: 8, pruned: 0, total: 20, batches: 2 })
})

test('embeddingStorePath is deterministic and vault-scoped', async (t) => {
  const dataRoot = await fs.mkdtemp(join(tmpdir(), 'embedding-store-path-'))
  t.after(() => fs.rm(dataRoot, { recursive: true, force: true }))
  const vaultA = join(dataRoot, 'vault-a')
  const vaultB = join(dataRoot, 'vault-b')
  await fs.mkdir(vaultA)
  await fs.mkdir(vaultB)
  const options = { dataRoot, model: 'm', dimensions: 384 }
  const pathA = embeddingStorePath({ ...options, vaultRoot: vaultA })
  const pathAgain = embeddingStorePath({ ...options, vaultRoot: vaultA })
  const pathB = embeddingStorePath({ ...options, vaultRoot: vaultB })
  assert.equal(pathA, pathAgain)
  assert.notEqual(pathA, pathB)
  assert.match(pathA, /embeddings-[0-9a-f]{16}-[0-9a-f]{16}-384\.json$/)
})

test('embeddingText puts the retrieval surface between title and body', () => {
  assert.equal(embeddingText({ title: '标题', body: '正文' }), '标题\n正文')
  const keyed = embeddingText({
    title: '标题',
    body: '正文',
    retrieval: '如何召回\n混合检索',
  })
  assert.equal(keyed, '标题\n如何召回\n混合检索\n正文')
  assert.ok(keyed.indexOf('如何召回') < keyed.indexOf('正文'))
})

test('the embedding text still stops at the 1200-code-point cap', () => {
  const text = embeddingText({ title: 't', body: '记'.repeat(2000) })
  assert.equal([...text].length, 1200)
})

test('HTTP 504 splits a passage batch, preserves order and reuses the result', async (t) => {
  const { store } = await makeStore(t)
  const calls = []
  const notes = Array.from({ length: 16 }, (_, i) =>
    note('Projects/p/' + i + '.md', 'h' + i, 'title' + i, 'body' + i),
  )
  const config = {
    enabled: true,
    endpoint: 'http://127.0.0.1:8790',
    model: 'fake-model',
    dimensions: 4,
    timeoutMs: 5000,
  }
  const base = fakeEmbed()
  const provider = createRetrievalProvider(config, {
    transport: async ({ body }) => {
      const arg = JSON.parse(body)
      calls.push(arg.texts.length)
      if (arg.texts.length > 4) return { status: 504, body: 'upstream timeout' }
      return { status: 200, body: JSON.stringify(await base(arg)) }
    },
  })
  await store.sync(notes, (req) => provider.embed(req))
  assert.deepEqual(calls, [16, 8, 4, 4, 8, 4, 4])
  const result = await store.snapshot()
  const expected = await fakeEmbed()({ texts: notes.map(embeddingText), kind: 'passage' })
  for (const [i, n] of notes.entries())
    assert.deepEqual([...result.vectors.get(n.path)], expected.vectors[i])
  assert.equal((await store.sync(notes, (req) => provider.embed(req))).reused, 16)
  assert.equal(calls.length, 7)
})
test('HTTP 504 for one passage and non-timeout responses do not loop', async (t) => {
  const { store } = await makeStore(t)
  for (const [status, n, code] of [
    [504, 1, 'provider-timeout'],
    [500, 4, 'provider-response'],
    [429, 4, 'provider-response'],
  ]) {
    let count = 0
    const provider = createRetrievalProvider(
      {
        enabled: true,
        endpoint: 'http://127.0.0.1:8790',
        model: 'fake-model',
        dimensions: 4,
        timeoutMs: 5000,
      },
      {
        transport: async () => {
          count++
          return { status, body: 'error' }
        },
      },
    )
    const notes = Array.from({ length: n }, (_, i) =>
      note('Projects/p/' + i + '.md', 'h' + i, 'title' + i, 'body' + i),
    )
    await assert.rejects(
      store.sync(notes, (req) => provider.embed(req)),
      { code },
    )
    assert.equal(count, 1)
  }
})

async function writers(t) {
  const { store, embed, dataRoot, vaultRoot } = await makeStore(t)
  const open = () => openEmbeddingStore({ dataRoot, vaultRoot, model: 'fake-model', dimensions: 4 })
  const row = (path, hash) => note(path, hash, hash, '## One\nFirst\n## Two\nSecond ' + hash)
  const delayed = async (notes, work, options = { inventory: null }) => {
    const arrived = Promise.withResolvers()
    const release = Promise.withResolvers()
    const slow = store.sync(
      notes,
      async (request) => {
        arrived.resolve()
        await release.promise
        return embed(request)
      },
      options,
    )
    await arrived.promise
    try {
      await work()
    } finally {
      release.resolve()
    }
    return slow
  }
  return { store, other: await open(), open, embed, row, delayed }
}

test('independent writers merge scoped changes and sections after a delayed response', async (t) => {
  const { other, open, embed, row, delayed } = await writers(t)
  const a = row('A.md', 'a'),
    b = row('B.md', 'b')
  await delayed([a], () => other.sync([b], embed, { inventory: null }))
  const snap = await (await open()).snapshot()
  assert.equal(snap.size, 2)
  for (const n of [a, b]) {
    assert.equal(snap.hashes.get(n.path), n.hash)
    assert.equal(snap.sectionVectors.get(n.path)[0].heading, 'Two')
  }
})

test('independent writers preserve the newer version against a late conflicting response', async (t) => {
  const { store, other, open, embed, row, delayed } = await writers(t)
  await store.sync([row('A.md', 'base')], embed)
  let prior
  await delayed([row('A.md', 'stale'), row('B.md', 'parallel')], async () => {
    await other.sync([row('A.md', 'latest')], embed, { inventory: null })
    prior = await other.snapshot()
  })
  const snap = await (await open()).snapshot()
  assert.equal(snap.hashes.get('A.md'), 'latest')
  assert.equal(snap.hashes.get('B.md'), 'parallel')
  assert.deepEqual(snap.sectionVectors.get('A.md'), prior.sectionVectors.get('A.md'))
})

test('independent writers serialize simultaneous first saves without losing a scope', async (t) => {
  const { store, other, open, embed, row } = await writers(t)
  const ready = Promise.withResolvers()
  let started = 0
  const simultaneous = async (request) => {
    if (++started === 2) ready.resolve()
    await ready.promise
    return embed(request)
  }
  await Promise.all(
    [store, other].map((writer, i) =>
      writer.sync([row(i + '.md', 'v' + i)], simultaneous, { inventory: null }),
    ),
  )
  const snap = await (await open()).snapshot()
  assert.equal(snap.size, 2)
  assert.equal(snap.sectionVectors.size, 2)
})

test('independent writers prune only unchanged inventory entries at checkpoints', async (t) => {
  const { store, other, open, embed, row, delayed } = await writers(t)
  await store.sync([row('A.md', 'a'), row('D.md', 'gone')], embed)
  const b = row('B.md', 'b')
  await delayed(
    [b],
    () => other.sync([row('A.md', 'revised'), row('C.md', 'c')], embed, { inventory: null }),
    { inventory: new Map([[b.path, b.hash]]), checkpointBatches: 1, batchSize: 1 },
  )
  const snap = await (await open()).snapshot()
  assert.deepEqual(Object.fromEntries(snap.hashes), { 'A.md': 'revised', 'B.md': 'b', 'C.md': 'c' })
  assert.equal(snap.sectionVectors.size, 3)
})

test('uncertified v1 sections are invisible until repaired path by path, even across checkpoints', async (t) => {
  const { store, other, open, embed, row } = await writers(t)
  const a = row('A.md', 'a')
  const b = row('B.md', 'b')
  const single = note('S.md', 's', 'single', 'only one passage')
  await store.sync([a, b, single], embed)
  const legacy = JSON.parse(await fs.readFile(store.path, 'utf8'))
  for (const n of [a, b]) {
    const [{ sectionId, heading, fromLine, toLine }] = legacy.sectionVectors[n.path]
    legacy.sectionVectors[n.path] = [{ sectionId, heading, fromLine, toLine, vector: [1, 0, 0, 0] }]
  }
  await fs.writeFile(store.path, JSON.stringify(legacy))
  assert.equal((await other.snapshot()).sectionVectors.size, 0)
  assert.deepEqual(await other.uncovered([a, b, single], null), [a.path, b.path])
  const repair = fakeEmbed()
  await other.sync([a], repair, { inventory: null })
  const restarted = await open()
  assert.deepEqual(await restarted.uncovered([a, b, single], null), [b.path])
  assert.deepEqual([...(await restarted.snapshot()).sectionVectors.keys()], [a.path])
  await assert.rejects(
    restarted.sync(
      [b],
      async () => {
        throw Error('offline')
      },
      { inventory: null },
    ),
  )
  assert.deepEqual(await other.uncovered([a, b, single], null), [b.path])
  await restarted.sync([a, b, single], repair)
  assert.deepEqual(
    repair.calls.map((c) => c.texts.length),
    [1, 1],
  )
  assert.ok(repair.calls.every((c) => c.texts[0].startsWith('[')))
  const snap = await (await open()).snapshot()
  assert.equal(snap.sectionVectors.size, 2)
  for (const n of [a, b, single])
    assert.deepEqual([...snap.vectors.get(n.path)], legacy.vectors[n.path])
})
