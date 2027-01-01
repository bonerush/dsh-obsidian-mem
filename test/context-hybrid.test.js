import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { promises as fs } from 'node:fs'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'

import { validateConfig } from '../lib/config.js'
import { updateMemoryPolicy } from '../lib/context-policy.js'
import { searchContext } from '../lib/context-search.js'
import { openEmbeddingStore } from '../lib/embedding-store.js'
import { indexFilePath, openIndex, readNote } from '../lib/index-db.js'
import { promptRecall } from '../lib/prompt-recall.js'
import { useful } from '../lib/recall-evidence.js'
import { createScopedRetrieval } from '../lib/scoped-retrieval.js'
import { LOCAL_LOOKUP } from '../lib/search.js'
import { createMemoryServices } from '../lib/services.js'

const query = '如何重建坏掉的搜索加速表'
const answer = '本地快速查找的数据损坏后，可从原始笔记重新生成。'
const vector = (score) => [score, Math.sqrt(1 - score * score)]

async function setup(t) {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'scoped-provider-')))
  const dataRoot = join(home, 'data')
  const vaultRoot = join(home, 'vault')
  const exec = (dir) => ({ agent: { session: { header: { cwd: join(home, dir) } } } })
  for (const dir of ['vault', 'a/api', 'a/ui', 'b', 'notes/essay', 'notes/other'])
    await mkdir(join(home, dir), { recursive: true })
  for (const dir of ['a', 'b']) execFileSync('git', ['init', '-q', join(home, dir)])
  const calls = []
  const mock = {
    score: (text) => (text.includes(answer) ? 0.8 : 0),
    status: () => 200,
  }
  const server = createServer(async (req, res) => {
    let bytes = ''
    for await (const chunk of req) bytes += chunk
    const input = JSON.parse(bytes)
    calls.push({ ...input, path: req.url })
    const status = await mock.status(input)
    const vectors = input.texts?.map((s) => vector(input.kind === 'query' ? 1 : mock.score(s)))
    res.writeHead(status).end(JSON.stringify({ vectors, model: input.model, dimensions: 2 }))
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const provider = {
    enabled: true,
    egress: 'loopback',
    endpoint: 'http://127.0.0.1:' + server.address().port,
    model: 'isolated',
    dimensions: 2,
    rerank: true,
    timeoutMs: 3000,
  }
  const config = validateConfig({
    vaultPath: vaultRoot,
    initGitOnCreate: false,
    retrievalProvider: provider,
    contextSemantic: true,
  })
  const services = createMemoryServices({ config, dataRoot, home })
  t.after(async () => {
    await services.close()
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
    await rm(home, { recursive: true, force: true })
  })
  const store = await openEmbeddingStore({ dataRoot, vaultRoot, ...provider })
  const set = (action, extra) => updateMemoryPolicy({ home, dataRoot, vaultRoot, action, ...extra })
  await set('enable')
  const put = (dir, title, options = {}) =>
    services.write({ type: 'gotcha', title, body: answer, ...options }, undefined, exec(dir))
  const read = ({ path }) => readNote(vaultRoot, path, null, { home })
  const edit = async ({ path }, from, to) => {
    const file = join(vaultRoot, path)
    const before = await readFile(file, 'utf8')
    const after = before.replace(from, to)
    assert.notEqual(after, before)
    await writeFile(file, after)
  }
  const search = (args = {}, dir = 'a/api', signal) =>
    services.search({ query, ...args }, signal, exec(dir))
  const requests = (kind) => calls.filter((c) => c.kind === kind).flatMap((c) => c.texts)
  return {
    put,
    read,
    edit,
    search,
    set,
    config,
    store,
    calls,
    requests,
    mock,
    services,
    vaultRoot,
    home,
    dataRoot,
    exec,
  }
}

test('a semantic-only private hit in this area survives blending and retains its source stamp', async (t) => {
  const w = await setup(t)
  const here = await w.put('a/api', 'Maintenance', { memoryShare: 'private' })
  await w.put('a/ui', 'Sibling secret', { memoryShare: 'private' })
  await w.put('b', 'Unrelated project')
  const hits = await w.search()
  assert.equal(hits[0]?.id, here.id)
  assert.ok(hits[0].scoreSignals.includes('source-verified'))
  assert.ok(hits[0].scoreSignals.includes('context:here'))
  assert.ok(hits[0].scoreSignals.includes('matched-by:dense'))
  assert.equal(w.requests('passage').length, 1)
  assert.match(w.requests('passage')[0], /Maintenance/u)
  assert.deepEqual(w.requests('query'), [query])
  assert.equal((await w.search())[0].id, here.id)
  assert.equal(w.calls.length, 2)
  assert.equal((await w.search({ automaticRecall: true }))[0].evidence.digest.length, 64)
  assert.equal(useful((await w.search({ automaticRecall: true }))[0], 6), false)
  assert.equal(w.requests('query').length, 2)
  assert.equal(
    w.calls.some((c) => c.path !== '/embed'),
    false,
  )
})

test('one shared phrase in a scoped note cannot supply a missing detail for weak recall', async (t) => {
  const w = await setup(t)
  const note = await w.put('a/api', '日程', { body: '温室试验下一步调整灯架。' })
  w.mock.score = () => 0.64
  const prompt = '温室试验的样本编号是什么？'
  const recall = (prompt) =>
    promptRecall({ prompt, search: w.services.search, exec: w.exec('a/api') })
  const result = await recall(prompt)
  assert.equal(result.hits, 1)
  assert.equal(result.outcome, 'below-floor')
  assert.equal(result.text, null)
  assert.deepEqual(w.requests('query'), [prompt])
  assert.equal((await w.search({ query: prompt }))[0].id, note.id)
  assert.equal((await recall('温室试验的进度如何？')).outcome, 'near-miss')
  assert.equal((await recall('温室试验的灯架规格是什么？')).outcome, 'near-miss')
  assert.equal((await recall('研究棚内照明的计划？')).outcome, 'near-miss')
  w.config.contextSemantic = false
  assert.equal((await recall(prompt)).outcome, 'below-floor')
  assert.match((await recall('温室试验')).text, /调整灯架/u)
})

test('the personal lane admits an inherited note but excludes siblings, private ancestors and other owners', async (t) => {
  const w = await setup(t)
  const inherited = await w.put('notes', 'Parent file', { memoryScope: 'subtree' })
  await w.put('notes', 'Private parent', { memoryScope: 'subtree', memoryShare: 'private' })
  await w.put('notes/other', 'Neighbour', { memoryShare: 'private' })
  await w.put('b', 'Other owner')
  const hits = await w.search({}, 'notes/essay')
  assert.deepEqual(
    hits.map((h) => h.id),
    [inherited.id],
  )
  assert.ok(hits[0].scoreSignals.includes('context:ancestor'))
  assert.equal(w.requests('passage').length, 1)
  assert.match(w.requests('passage')[0], /Parent file/u)
})

test('no provider for disabled, remote, explicit all/global, internal lookup or empty and excluded areas', async (t) => {
  const w = await setup(t)
  const here = await w.put('a/api', 'Maintenance')
  const config = w.config
  const provider = config.retrievalProvider
  for (const overrides of [
    { contextSemantic: false },
    { retrievalProvider: { ...provider, egress: 'remote' } },
    { retrievalProvider: { ...provider, enabled: false } },
    { retrievalEngine: 'lexical' },
  ]) {
    const saved = { ...config }
    Object.assign(config, overrides)
    assert.deepEqual(
      await w.search({ hybrid: true, contextSemantic: true, selectionKey: 'forged' }),
      [],
    )
    assert.deepEqual(await w.search({}, 'a/ui'), [])
    Object.assign(config, saved)
  }
  for (const args of [{ scope: 'all' }, { scope: 'global' }, { [LOCAL_LOOKUP]: true }])
    assert.deepEqual(await w.search(args), [])
  assert.deepEqual(await w.search({}, 'a/ui'), [])
  assert.deepEqual(await w.search({}, 'notes/essay'), [])
  await w.set('exclude', { projectId: (await w.read(here)).projectId })
  assert.equal((await w.search({ query: 'Maintenance' }))[0]?.id, here.id)
  assert.deepEqual(await w.search(), [])
  await w.set('disable')
  assert.deepEqual(await w.search({ scope: 'context' }), [])
  assert.equal(w.calls.length, 0)
})

test('warm vectors remain versioned and scoped across project, private sibling, area and policy changes', async (t) => {
  const w = await setup(t)
  const local = await w.put('a/api', 'Local file')
  const foreign = await w.put('b', 'Foreign file')
  const sibling = await w.put('a/ui', 'Private file', { memoryShare: 'private' })
  const parent = await w.put('a', 'Parent file', { memoryScope: 'subtree', body: 'Spare copy' })
  const other = await w.read(foreign)
  const hidden = await w.read(sibling)
  // Unavailable material has the highest cosine. These are preexisting cache entries.
  await w.store.sync([other, hidden], async ({ texts }) => ({ vectors: texts.map(() => [1, 0]) }))
  assert.equal((await w.search({ limit: 1 }))[0].id, local.id)
  assert.equal(w.requests('passage').length, 2)
  assert.doesNotMatch(w.requests('passage').join(' '), /Foreign file|Private file/u)
  assert.equal((await w.search({}, 'a/ui'))[0].id, sibling.id)
  assert.equal((await w.search({ scope: 'project' }))[0].id, local.id)
  await w.set('enable-history', { confirmHistory: true })
  assert.equal((await w.search())[0].id, local.id)
  assert.equal(w.requests('query').length, 4)
  assert.equal(w.requests('passage').length, 2)
  const snap = await w.store.snapshot()
  for (const path of [other.path, hidden.path, parent.path, local.path])
    assert.ok(snap.hashes.has(path))
  await w.edit(local, answer, 'The schedule changed.')
  assert.deepEqual(await w.search(), [])
  assert.equal(w.requests('passage').length, 3)
  assert.equal((await w.store.snapshot()).hashes.get(local.path), (await w.read(local)).hash)
})

test('exact titles and phrases stay lexical, weak scores and near ties cannot manufacture an answer', async (t) => {
  const w = await setup(t)
  const n = await w.put('notes', 'Recovery manual', { body: 'Repair the old directory first.' })
  for (const q of ['Recovery manual', 'old directory'])
    assert.equal((await w.search({ query: q }, 'notes'))[0].id, n.id)
  assert.equal(w.calls.length, 0)
  w.mock.score = () => 0.54
  assert.deepEqual(await w.search({}, 'notes'), [])
  await w.edit(n, 'first.', 'first, then validate.')
  await w.put('notes', 'Fallback copy')
  w.mock.score = (s) => (s.includes('Fallback') ? 0.795 : 0.8)
  assert.deepEqual(await w.search({ limit: 1 }, 'notes'), [])
  assert.deepEqual(await w.search({ limit: 1, scope: 'context' }, 'notes'), [])
  assert.equal(w.requests('query').length, 1)
})

test('a proposed local decision can be found manually, never warmed by automatic recall', async (t) => {
  const w = await setup(t)
  const n = await w.put('notes', 'Draft choice', { type: 'decision', status: 'proposed' })
  assert.deepEqual(await w.search({ automaticRecall: true }, 'notes'), [])
  assert.equal(w.calls.length, 0)
  assert.equal((await w.search({}, 'notes'))[0].id, n.id)
  assert.deepEqual(await w.search({ automaticRecall: true }, 'notes'), [])
  assert.equal(w.requests('query').length, 1)
})

test('delayed results recheck Markdown and promoted origins even on provider failure', async (t) => {
  const w = await setup(t)
  const here = await w.put('a/api', 'Local file')
  const other = await w.put('b', 'External file', { body: 'Private source pending.' })
  const path = join(w.vaultRoot, 'Methods/from-source.md')
  await writeFile(
    path,
    [
      '---',
      'id: method-one',
      'type: method',
      'status: active',
      'title: Shared repair',
      '---',
      query,
      '- 来源：[[' + other.path.slice(0, -3) + '|source]]',
    ].join('\n'),
  )
  assert.equal((await w.search({ query, scope: 'global' }))[0].id, 'method-one')
  w.mock.status = async ({ kind }) => {
    if (kind === 'query') {
      await w.edit(other, 'mem_share: "auto"', 'mem_share: "private"')
      await w.edit(here, answer, 'Edited while encoding.')
      return 503
    }
    return 200
  }
  assert.deepEqual(await w.search(), [])
  assert.equal(w.requests('query').length, 1)
  assert.doesNotMatch(w.requests('passage').join(' '), /Shared repair|External file/u)
})

test('cancellation, policy revocation and a live workspace switch reject delayed results', async (t) => {
  const w = await setup(t)
  const here = await w.put('notes', 'A personal note')
  const exec = w.exec('notes')
  const cancel = new AbortController()
  const run = (signal) => w.services.search({ query }, signal, exec)
  w.mock.status = ({ kind }) => {
    if (kind === 'query') cancel.abort()
    return 200
  }
  await assert.rejects(run(cancel.signal), { code: 'aborted' })
  w.mock.status = async () => {
    await w.set('enable-history', { confirmHistory: true })
    return 200
  }
  await assert.rejects(run(), { code: 'context-changed' })
  w.mock.status = () => {
    exec.agent.session.header.cwd = w.exec('notes/other').agent.session.header.cwd
    return 200
  }
  await assert.rejects(run(), { code: 'context-changed' })
  w.mock.status = () => 200
  assert.deepEqual(await run(), [])
  assert.equal((await w.search({}, 'notes'))[0].id, here.id)
  assert.equal(w.requests('query').length, 4)
})

test('timeout splitting rechecks every passage and policy before retry', async (t) => {
  const w = await setup(t)
  const first = await w.put('notes', 'First choice')
  await w.put('notes', 'Second choice', { body: 'Another choice' })
  w.mock.status = async ({ kind, texts }) => {
    if (kind === 'passage' && texts.length > 1) {
      await w.edit(first, answer, 'Replacement text')
      return 504
    }
    return 200
  }
  assert.deepEqual(await w.search({}, 'notes'), [])
  assert.equal(w.requests('passage').filter((s) => s.includes('First choice')).length, 1)
  assert.equal(w.requests('passage').filter((s) => s.includes('Second choice')).length, 2)
  await w.put('notes', 'Additional file')
  w.mock.status = async () => {
    await w.set('disable')
    return 504
  }
  const before = w.calls.length
  await assert.rejects(w.search({}, 'notes'), { code: 'context-changed' })
  assert.equal(w.calls.length, before + 1)
})

test('duplicate note IDs cannot mix a private sibling tag into an authorized passage', async (t) => {
  const w = await setup(t)
  const own = await w.put('a/api', 'Shown note', { body: '## Start\nFirst\n## End\n' + answer })
  const hidden = await w.put('a/ui', 'Hidden note', { memoryShare: 'private' })
  await w.edit(hidden, hidden.id, own.id)
  await w.edit(hidden, '\n---\n', '\nretrieval: {"aliases":["HIDDEN_ALIAS"]}\n---\n')
  await w.edit(hidden, /tags: .*/u, 'tags: ["HIDDEN_TAG"]')
  assert.ok((await w.read(hidden)).tags.includes('HIDDEN_TAG'))
  await w.edit(own, /tags: .*/u, 'tags: ["SHOWN_TAG"]')
  await w.edit(own, '\n---\n', '\nretrieval: {"aliases":["SHOWN_ALIAS"]}\n---\n')
  assert.equal((await w.search())[0].path, own.path)
  assert.equal((await w.search({ scope: 'project' }))[0].path, own.path)
  const bytes = w.requests('passage').join(' ')
  assert.match(bytes, /SHOWN_ALIAS/u)
  assert.match(bytes, /SHOWN_TAG/u)
  assert.doesNotMatch(bytes, /HIDDEN_TAG|HIDDEN_ALIAS|Hidden note/u)
})

test('cold queries fill one bounded batch with whole documents, then reuse sections on disk', async (t) => {
  const w = await setup(t)
  const base = await w.put('notes', 'Sectioned', {
    body: '## A\nFirst section.\n## B\nSecond section.',
  })
  const { text } = await w.read(base)
  for (let i = 0; i < 20; i++) {
    await writeFile(
      join(w.vaultRoot, 'Library/Notes/copy' + i + '.md'),
      text.replace(base.id, 'copy-' + i).replace('Sectioned', 'Other ' + i),
    )
  }
  const original = await w.read(base)
  const disk = await w.store.sync([original], async ({ texts }) => ({
    vectors: texts.map((s) => vector(s.startsWith('[Sectioned > B') ? 1 : 0)),
  }))
  assert.equal(disk.embedded, 1)
  assert.deepEqual(await w.search({}, 'notes'), [])
  assert.equal(w.requests('query').length, 0)
  assert.ok(w.requests('passage').length <= 16)
  assert.ok(w.requests('passage').length > 0)
  assert.equal(w.calls.filter((c) => c.kind === 'passage').length, 1)
  assert.doesNotMatch(w.requests('passage').join('\n'), /Sectioned/u)
  const snap = await w.store.snapshot()
  assert.equal(snap.vectors.size, snap.sectionVectors.size)
  assert.ok(snap.vectors.size < 21)
  assert.deepEqual(await w.search({}, 'notes'), [])
  const hits = await w.search({}, 'notes')
  assert.equal(hits[0]?.id, base.id)
  assert.match(hits[0].snippet, /Second section/u)
  assert.doesNotMatch(hits[0].snippet, /First section/u)
  assert.doesNotMatch(w.requests('passage').join(' '), /Sectioned/u)
})

test('cancelling slow cold work cannot hold up an unrelated automatic lookup or cache a late result', async (t) => {
  const w = await setup(t)
  const first = await w.put('notes/essay', 'First file')
  const next = await w.put('notes/other', 'Next file')
  await w.store.sync([await w.read(next)], async () => ({ vectors: [[1, 0]] }))
  const arrived = Promise.withResolvers(),
    release = Promise.withResolvers()
  w.mock.status = async ({ kind }) => {
    if (kind === 'passage') {
      arrived.resolve()
      await release.promise
    }
    return 200
  }
  const controller = new AbortController()
  const slow = w.search({}, 'notes/essay', controller.signal)
  await arrived.promise
  try {
    const output = await w.search(
      { automaticRecall: true },
      'notes/other',
      AbortSignal.timeout(1200),
    )
    assert.equal(output[0]?.id, next.id)
    assert.equal(useful(output[0], 6), true)
  } finally {
    controller.abort()
    release.resolve()
    await assert.rejects(slow, { code: 'aborted' })
  }
  assert.equal((await w.store.snapshot()).hashes.has(first.path), false)
})

test('a stale passage response is discarded and a delayed query cannot return an edited note', async (t) => {
  const w = await setup(t)
  const first = await w.put('notes', 'Late edit')
  w.mock.status = async ({ kind }) => {
    if (kind === 'passage') await w.edit(first, answer, 'Replaced while warming.')
    return 200
  }
  assert.deepEqual(await w.search({}, 'notes'), [])
  assert.equal((await w.store.snapshot()).hashes.has(first.path), false)
  assert.deepEqual(w.requests('query'), [])
  await w.edit(first, 'Replaced while warming.', answer)
  w.mock.status = async ({ kind }) => {
    if (kind === 'query') await w.edit(first, answer, 'Replaced while querying.')
    return 200
  }
  assert.deepEqual(await w.search({}, 'notes'), [])
  assert.equal(w.requests('query').length, 1)
})

test('verified lexical fallback keeps local focus while excluded links and references stay out of the provider', async (t) => {
  const w = await setup(t)
  const other = await w.put('b', 'Foreign file', { body: query })
  const here = await w.put('a/api', 'Local file', {
    body: answer + '\nMaintenance steps\nRepair procedure',
  })
  await w.set('enable-history', { confirmHistory: true })
  w.mock.score = () => 0.556
  const initial = await w.search()
  assert.deepEqual(
    initial.map((h) => h.id),
    [other.id, here.id],
  )
  assert.ok(initial[0].scoreSignals.includes('context:reference'))
  assert.doesNotMatch(w.requests('passage').join(' '), /Foreign file/u)
  await w.set('exclude', { projectId: (await w.read(other)).projectId })
  w.mock.status = () => 503
  const prompt = 'Maintenance procedure'
  assert.equal((await w.search({ query: prompt }))[0]?.id, here.id)
  assert.equal(w.requests('query').at(-1), prompt)
  await w.edit(here, '\n---\n', '\ncustom: "[[' + other.path + ']]"\n---\n')
  const before = w.calls.length
  assert.deepEqual(await w.search(), [])
  assert.equal(w.calls.length, before)
})

test('an unqualified semantic score cannot promote a weaker single-token result to the lexical lead', async (t) => {
  const w = await setup(t)
  await w.put('a/api', '模型', { type: 'convention', body: '单独下载。' })
  await w.put('a/api', '版本依赖', { type: 'doc', body: '根工具链始终使用已确认的运行时版本。' })
  const args = { query: '模型版本变更' }
  assert.deepEqual(await w.search({ ...args, [LOCAL_LOOKUP]: true }), [])
  w.mock.score = (s) => (s.includes('版本依赖') ? 0.459 : 0)
  assert.deepEqual(await w.search(args), [])
  assert.equal(w.requests('query').length, 1)
})

test('provider opt-out drops a late query and prevents reuse after re-enabling', async (t) => {
  const w = await setup(t)
  const n = await w.put('notes', 'Live settings')
  w.mock.status = ({ kind }) => {
    if (kind === 'query') w.config.retrievalProvider.enabled = false
    return 200
  }
  await assert.rejects(w.search({}, 'notes'), { code: 'context-changed' })
  w.config.retrievalProvider.enabled = true
  w.mock.status = () => 200
  assert.equal((await w.search({}, 'notes'))[0]?.id, n.id)
  assert.deepEqual(w.requests('query'), [query, query])
  w.config.contextSemantic = false
  assert.deepEqual(await w.search({}, 'notes'), [])
  assert.deepEqual(await w.search({}, 'notes/other'), [])
  assert.equal(w.requests('query').length, 2)
})

test('the projected aliases, tags and joined provider texts are checked before cold and warm use', async (t) => {
  const w = await setup(t)
  const target = await w.put('b', 'Excluded file')
  await w.set('exclude', { projectId: (await w.read(target)).projectId })
  const slash = target.path.replaceAll('/', '\\u002f')
  const alias = await w.put('notes', 'Alias')
  await w.edit(alias, '\n---\n', '\nretrieval: \'{"aliases":["[[' + slash + ']]"]}\'\n---\n')
  const tag = await w.put('notes', 'Tag', { body: '## First\nIntro\n## Second\n' + answer })
  await w.edit(tag, /tags: .*/u, 'tags: ["Bearer\\u0020ABCDEFGH"]')
  const composed = await w.put('notes', 'Bearer', { body: 'ok' })
  await w.edit(composed, '\n---\n', '\nretrieval: {"aliases":["ABCDEFGH"]}\n---\n')
  const notes = await Promise.all([alias, tag, composed].map(w.read))
  assert.ok(notes[1].tags.includes('Bearer ABCDEFGH'))
  assert.equal(JSON.parse(notes[0].frontmatter.retrieval).aliases[0], '[[' + target.path + ']]')
  await w.search({}, 'notes')
  assert.equal(w.calls.length, 0)
  await w.store.sync(notes, async ({ texts }) => ({ vectors: texts.map(() => [1, 0]) }))
  assert.deepEqual(await w.search({ automaticRecall: true }, 'notes'), [])
  assert.equal(w.calls.length, 0)
})

test('assembled query credentials and exclusions cause no provider dispatch', async (t) => {
  const w = await setup(t)
  const other = await w.put('b', 'Excluded file')
  await w.set('exclude', { projectId: (await w.read(other)).projectId })
  await w.put('notes', 'Allowed')
  for (const args of [
    { query: 'Bearer', context: 'ABCDEFGH' },
    { context: other.path },
    { query: other.path },
  ]) {
    await w.search(args, 'notes')
    assert.equal(w.calls.length, 0)
  }
})

test('repeated byte-identical evidence does not occupy more than one warm or confidence slot', async (t) => {
  const w = await setup(t)
  const note = await w.put('notes', 'Equal copies')
  const { text } = await w.read(note)
  for (let i = 0; i < 20; i++)
    await writeFile(join(w.vaultRoot, 'Library/Notes/duplicate' + i + '.md'), text)
  const hit = await w.search({}, 'notes')
  assert.deepEqual(
    hit.map((h) => h.id),
    [note.id],
  )
  assert.equal(w.requests('passage').length, 1)
  assert.equal((await w.search({ automaticRecall: true }, 'notes')).length, 1)
  assert.equal(w.requests('passage').length, 1)
})

test('an unreadable vector cache falls back to verified lexical evidence only', async (t) => {
  const w = await setup(t)
  const here = await w.put('notes', 'Allowed', { body: 'Maintenance steps\nRepair procedure' })
  await w.put('notes/other', 'Hidden', { body: 'Maintenance procedure', memoryShare: 'private' })
  await mkdir(w.store.path, { recursive: true })
  const hits = await w.search({ query: 'Maintenance procedure' }, 'notes')
  assert.deepEqual(
    hits.map((h) => h.id),
    [here.id],
  )
  assert.ok(hits[0].scoreSignals.includes('source-verified'))
  assert.equal(w.calls.length, 0)
})

for (const automaticRecall of [false, true]) {
  test(
    'incomplete coverage cannot certify a semantic margin, automatic ' + automaticRecall,
    async (t) => {
      const w = await setup(t)
      const n = await w.put('notes', 'Sample')
      await w.put('notes/other', 'Private peer', { memoryShare: 'private' })
      const { text } = await w.read(n)
      for (let i = 0; i < 16; i++)
        await writeFile(
          join(w.vaultRoot, 'Library/Notes/add' + i + '.md'),
          text.replace(n.id, 'other-' + i).replace('Sample', 'Different ' + i),
        )
      let i = 0
      w.mock.score = () => [0.8, ...Array(15).fill(0), 0.799][i++]
      const first = await w.search({ automaticRecall }, 'notes')
      assert.equal(w.requests('passage').length, 16)
      assert.deepEqual(first, [])
      const final = await w.search({ automaticRecall }, 'notes')
      assert.equal(w.requests('passage').length, 17)
      if (automaticRecall) assert.equal(final.length, 2)
      else assert.deepEqual(final, [])
    },
  )
}

test('a timeout retry rechecks earlier responses after the final half returns', async (t) => {
  const w = await setup(t)
  const a = await w.put('notes', 'A')
  const b = await w.put('notes', 'B')
  let left
  w.mock.status = async ({ kind, texts }) => {
    if (kind === 'passage') {
      if (texts.length === 2) return 504
      if (!left) left = texts[0].startsWith('A\n') ? a : b
      else await w.edit(left, answer, 'Modified while right response was pending.')
    }
    return 200
  }
  await w.search({}, 'notes')
  const snap = await w.store.snapshot()
  assert.equal(snap.hashes.has(left.path), false)
  assert.equal(snap.hashes.size, 1)
})

test('explicit project retains a lexical ancestor when hybrid evidence overlaps it', async (t) => {
  const w = await setup(t)
  const inherited = await w.put('a', 'Inherited', {
    memoryScope: 'subtree',
    body: answer + '\nMaintenance steps\nRepair procedure',
  })
  const hits = await w.search({ scope: 'project', query: 'Maintenance procedure' })
  assert.equal(hits[0]?.id, inherited.id)
  assert.ok(hits[0].scoreSignals.includes('context:explicit'))
  assert.equal(w.requests('query').length, 1)
})

test('an incomplete warm preserves local lexical results without a semantic boost', async (t) => {
  const w = await setup(t)
  const local = await w.put('notes', 'Lexical', { body: 'Maintenance steps\nRepair procedure' })
  const n = await w.put('notes', 'Sample')
  const { text } = await w.read(n)
  for (let i = 0; i < 16; i++)
    await writeFile(
      join(w.vaultRoot, 'Library/Notes/other' + i + '.md'),
      text.replace(n.id, 'other-' + i),
    )
  const hits = await w.search({ query: 'Maintenance procedure' }, 'notes')
  assert.deepEqual(
    hits.map((h) => h.id),
    [local.id],
  )
  assert.equal(w.requests('query').length, 0)
})

for (const automaticRecall of [false, true]) {
  test(
    'a runner-up edited during encoding cannot widen the semantic margin, automatic ' +
      automaticRecall,
    async (t) => {
      const w = await setup(t)
      await w.put('notes', 'Winner')
      const runner = await w.put('notes', 'Runner')
      const local = await w.put('notes', 'Local', { body: 'Maintenance steps\nRepair procedure' })
      const args = { automaticRecall, query: 'Maintenance procedure' }
      w.mock.score = (s) => (s.startsWith('Winner\n') ? 0.8 : s.startsWith('Runner\n') ? 0.799 : 0)
      w.mock.status = async ({ kind }) => {
        if (kind === 'query') await w.edit(runner, answer, answer + '\nAdded during encoding.')
        return 200
      }
      const first = await w.search(args, 'notes')
      assert.equal(w.requests('query').length, 1)
      assert.deepEqual(
        first.map((h) => h.id),
        [local.id],
      )
      assert.ok(first[0].scoreSignals.includes('source-verified'))
      assert.ok(!first[0].scoreSignals.some((s) => s.startsWith('semantic-score:')))
      w.mock.status = () => 200
      const next = await w.search(args, 'notes')
      if (!automaticRecall)
        assert.deepEqual(
          next.map((h) => h.id),
          [local.id],
        )
      assert.equal((await w.store.snapshot()).hashes.get(runner.path), (await w.read(runner)).hash)
    },
  )
}

for (const scope of ['context', 'project']) {
  test(
    'a covered ' +
      scope +
      ' request checks local bytes once per ordinary candidate and skips private siblings',
    async (t) => {
      const w = await setup(t)
      const local = await w.put('a/api', 'Visible', { memoryShare: 'private' })
      const sibling = await w.put('a/ui', 'Hidden', { memoryShare: 'private' })
      const n = await w.put('a/api', 'Neutral', { body: 'Ordinary file.' })
      const { text } = await w.read(n)
      const paths = []
      for (let i = 0; i < 30; i++) {
        const file = join(w.vaultRoot, n.path, '..', 'neutral-' + i + '.md')
        await writeFile(file, text.replace(n.id, 'neutral-' + i))
        paths.push(file)
      }
      await w.search({ scope })
      assert.equal((await w.search({ scope }))[0]?.id, local.id)
      const read = t.mock.method(fs, 'readFile')
      assert.equal((await w.search({ scope }))[0]?.id, local.id)
      const files = read.mock.calls.map((call) => call.arguments[0])
      assert.ok(!files.includes(join(w.vaultRoot, sibling.path)))
      const ordinary = files.filter((file) => paths.includes(file))
      assert.equal(new Set(ordinary).size, paths.length)
      assert.equal(ordinary.length, paths.length, 'cached query needs no pre-dispatch probe')
      assert.equal(w.requests('query').length, 1)
    },
  )
}

test('a busy embedding lock leaves same-scope lexical evidence and its owner intact', async (t) => {
  const w = await setup(t)
  const n = await w.put('notes', 'Allowed', { body: 'Maintenance steps\nRepair procedure' })
  await mkdir(join(w.store.path, '..'), { recursive: true })
  const lock = w.store.path + '.lock'
  await writeFile(lock, 'busy')
  const hits = await w.search({ query: 'Maintenance procedure' }, 'notes')
  assert.equal(hits[0]?.id, n.id)
  assert.ok(hits[0].scoreSignals.includes('source-verified'))
  assert.equal(await readFile(lock, 'utf8'), 'busy')
  assert.equal((await w.store.snapshot()).size, 0)
  assert.equal(w.requests('query').length, 0)
})

test('previously safe projected fields lose eligibility after a new project exclusion', async (t) => {
  const w = await setup(t)
  const target = await w.put('b', 'Previously permitted')
  const own = await w.put('a/api', 'Local note')
  const slash = target.path.replaceAll('/', '\\u002f')
  await w.edit(own, '\n---\n', '\nretrieval: \'{"aliases":["[[' + slash + ']]"]}\'\n---\n')
  assert.equal((await w.search())[0]?.id, own.id)
  assert.equal((await w.search())[0]?.id, own.id)
  const before = w.calls.length
  await w.set('exclude', { projectId: (await w.read(target)).projectId })
  assert.deepEqual(await w.search(), [])
  assert.equal(w.calls.length, before)
})

for (const tie of [false, true]) {
  test(
    'temporary sibling ID reuse cannot hide a ' +
      (tie ? 'runner-up' : 'winner') +
      ' after the collision ends',
    async (t) => {
      const w = await setup(t)
      const options = { memoryShare: 'private' }
      const winner = await w.put('notes', 'Winner', options)
      const target = tie ? await w.put('notes', 'Runner', options) : winner
      const other = await w.put('notes/other', 'Sibling', options)
      w.mock.score = (s) => (s.startsWith('Winner\n') ? 0.8 : 0.799)
      const check = async () =>
        assert.deepEqual(
          (await w.search({}, 'notes')).map((h) => h.id),
          tie ? [] : [winner.id],
        )
      await check()
      await w.edit(other, other.id, target.id)
      await check()
      await w.edit(other, target.id, other.id)
      await check()
      await check()
      assert.doesNotMatch(w.requests('passage').join(' '), /Sibling/u)
    },
  )
}

test('legacy ID-owned hints are rebuilt from live bytes on reopening an existing context index', async (t) => {
  const w = await setup(t)
  const local = await w.put('notes', 'Winner', { memoryShare: 'private' })
  const sibling = await w.put('notes/other', 'Sibling', { memoryShare: 'private' })
  assert.equal((await w.search({}, 'notes'))[0]?.id, local.id)
  const { config, dataRoot, home, vaultRoot } = w
  const hiddenArea = (await w.read(sibling)).frontmatter.mem_area
  const dbPath = await indexFilePath(vaultRoot, dataRoot, { home })
  await w.services.close()
  const db = new DatabaseSync(dbPath)
  try {
    db.exec('DROP TABLE IF EXISTS note_areas')
    assert.equal(
      db
        .prepare("UPDATE fm_kv SET value=? WHERE note_id=? AND key='mem_area'")
        .run(hiddenArea, local.id).changes,
      1,
    )
  } finally {
    db.close()
  }
  const reopened = createMemoryServices({ config, dataRoot, home })
  try {
    const search = () => reopened.search({ query }, undefined, w.exec('notes'))
    assert.equal((await search())[0]?.id, local.id)
    const reads = t.mock.method(fs, 'readFile')
    assert.equal((await search())[0]?.id, local.id)
    assert.ok(!reads.mock.calls.some((c) => c.arguments[0] === join(vaultRoot, sibling.path)))
  } finally {
    await reopened.close()
  }
})

test('a scoped weak hint keeps its original margin when fusion hides the runner-up', async (t) => {
  const w = await setup(t)
  const winner = await w.put('a/api', 'Winner')
  const runner = await w.put('a/api', 'Runner')
  for (let i = 0; i < 7; i++)
    await w.put('a/api', 'Distractor ' + i, { body: 'Foxtrot other elephant frog.' })
  w.mock.score = (s) => (s.startsWith('Winner\n') ? 0.8 : s.startsWith('Runner\n') ? 0.799 : 0.4)
  const prompt = 'foxtrot elephant frog telescope'
  const recall = () => promptRecall({ prompt, search: w.services.search, exec: w.exec('a/api') })
  const tied = await recall()
  assert.equal(tied.hits, 8)
  assert.equal(tied.outcome, 'below-floor')
  const { vaultRoot, home, dataRoot } = w
  const selection = await w.services.selectionFor(join(home, 'a/api'))
  const index = await openIndex({ vaultRoot, home, dataRoot, contextScan: true })
  const scoped = createScopedRetrieval(w)
  try {
    const hybrid = scoped.forSelection(index, selection)
    for (const limit of [9, 8]) {
      const raw = (args) =>
        searchContext({ ...selection, index, hybrid, args: { ...args, scope: 'context', limit } })
      const projected = (args) => w.search({ ...args, limit })
      for (const search of [raw, projected]) {
        const result = await promptRecall({ prompt, search })
        assert.equal(result.hits, limit)
        assert.equal(result.outcome, 'below-floor')
      }
    }
  } finally {
    await scoped.close()
    await index.close()
  }
  await w.edit(runner, 'Runner', 'Distant')
  const clear = await recall()
  assert.equal(clear.outcome, 'near-miss')
  assert.deepEqual(clear.paths, [winner.path])
})

test('a scoped runner-up cannot become a weak hint after the winning source is removed', async (t) => {
  const w = await setup(t)
  const winner = await w.put('a/api', 'Winner')
  const runner = await w.put('a/api', 'Runner')
  w.mock.score = (s) => (s.startsWith('Winner\n') ? 0.8 : 0.73)
  const hits = await w.search({ automaticRecall: true })
  assert.deepEqual(
    hits.map((h) => h.id),
    [winner.id, runner.id],
  )
  const recall = (list) => promptRecall({ prompt: query, search: async () => list })
  assert.deepEqual((await recall(hits)).paths, [winner.path])
  assert.equal((await recall(hits.slice(1))).outcome, 'below-floor')
})

test('ordinary warm and unified reuse never join tags by a colliding note ID', async (t) => {
  const w = await setup(t)
  const own = await w.put('a/api', 'Shown note', { body: '## Start\nFirst\n## End\n' + answer })
  const hidden = await w.put('b', 'Hidden note', { memoryShare: 'private' })
  await w.edit(own, /tags: .*/u, 'tags: ["SHOWN_TAG"]')
  await w.edit(own, '\n---\n', '\nretrieval: {"aliases":["SHOWN_ALIAS"]}\n---\n')
  await w.edit(hidden, hidden.id, own.id)
  await w.edit(hidden, /tags: .*/u, 'tags: ["HIDDEN_TAG"]')
  await w.edit(hidden, '\n---\n', '\nretrieval: {"aliases":["HIDDEN_ALIAS"]}\n---\n')
  w.mock.score = (s) => (s.includes('HIDDEN_TAG') ? 0.8 : 0)
  await w.set('disable')
  await w.search({ scope: 'all', projectId: (await w.read(own)).projectId, type: 'gotcha' })
  await w.services.close({ waitForLocalWarm: true })
  const passages = w.requests('passage')
  assert.match(passages.join(' '), /SHOWN_ALIAS/u)
  assert.doesNotMatch(passages.join(' '), /HIDDEN_TAG|HIDDEN_ALIAS|Hidden note/u)
  assert.match(passages.join(' '), /SHOWN_TAG/u)
  await w.set('enable')
  await w.set('exclude', { projectId: (await w.read(hidden)).projectId })
  const { config, home, dataRoot } = w
  const reopened = createMemoryServices({ config, home, dataRoot })
  try {
    assert.deepEqual(await reopened.search({ query }, undefined, w.exec('a/api')), [])
    assert.deepEqual(w.requests('passage'), passages)
  } finally {
    await reopened.close()
  }
})

test('unified reopening must repair old section scores before using a same-hash ordinary cache', async (t) => {
  const w = await setup(t)
  const own = await w.put('a/api', 'Shown note', { body: '## Start\nFirst\n## End\n' + answer })
  await w.edit(own, /tags: .*/u, 'tags: ["SHOWN_TAG"]')
  await w.set('disable')
  w.mock.score = () => 0
  await w.search({ scope: 'all', projectId: (await w.read(own)).projectId, type: 'gotcha' })
  await w.services.close({ waitForLocalWarm: true })
  const old = JSON.parse(await readFile(w.store.path, 'utf8'))
  const [{ sectionId, heading, fromLine, toLine }] = old.sectionVectors[own.path]
  old.sectionVectors[own.path] = [{ sectionId, heading, fromLine, toLine, vector: vector(0.8) }]
  await writeFile(w.store.path, JSON.stringify(old))
  w.calls.length = 0
  await w.set('enable')
  const { config, home, dataRoot } = w
  const reopened = createMemoryServices({ config, home, dataRoot })
  const search = () => reopened.search({ query }, undefined, w.exec('a/api'))
  try {
    w.mock.status = ({ kind }) => (kind === 'passage' ? 503 : 200)
    assert.deepEqual(await search(), [])
    assert.deepEqual(w.requests('query'), [])
    w.mock.status = () => 200
    assert.deepEqual(await search(), [])
    assert.deepEqual(await search(), [])
    assert.equal(w.requests('passage').length, 2)
    assert.ok(w.requests('passage').every((s) => s.includes('SHOWN_TAG')))
    assert.deepEqual(w.requests('query'), [query])
  } finally {
    await reopened.close()
  }
})
