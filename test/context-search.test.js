import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openIndex } from '../lib/index-db.js'
import { renderRegistryDocument } from '../lib/registry.js'
import { benchScopes } from '../scripts/bench-context-scope.mjs'

const a = 'adf31d22-2093-48c9-8b9b-c00fba1883f0'
const b = 'bd6525d1-fcad-4376-8200-d1671cd85119'
const owner = 'a0000003-ff7c-43db-ae7e-e07c9006a528'
const other = 'a0000004-ff7c-43db-ae7e-e07c9006a528'
const top = 'a0000005-ff7c-43db-ae7e-e07c9006a528'
const dir = (id) => 'Projects/demo--' + id.slice(0, 8)
async function setup(t, backend) {
  const home = await mkdtemp(join(tmpdir(), 'context-matrix-'))
  const vaultRoot = join(home, 'vault')
  const put = async (id, globalId, extra = '', body = 'restore customer migration journal') => {
    const stem = dir(globalId) + '/Pitfalls'
    await mkdir(join(vaultRoot, stem), { recursive: true })
    await writeFile(
      join(vaultRoot, stem, id + '.md'),
      [
        '---',
        'project: ' + globalId,
        'id: ' + id,
        'type: gotcha',
        'status: active',
        'title: ' + id,
        extra,
        '---',
        body,
        '',
      ].join('\n'),
    )
  }
  await mkdir(join(vaultRoot, '_meta'), { recursive: true })
  await writeFile(
    join(vaultRoot, '_meta/registry.md'),
    renderRegistryDocument(
      [a, b].map((projectId) => ({ projectId, dir: dir(projectId), displayName: 'demo' })),
    ),
  )
  await put('local', a, 'mem_area: ' + owner)
  await put('away', b)
  const index = await openIndex({
    vaultRoot,
    dataRoot: join(home, 'data'),
    home,
    projectId: a,
    backend,
  })
  t.after(async () => {
    await index.close()
    await rm(home, { force: true, recursive: true })
  })
  assert.ok((await index.waitReady(undefined, 8000)).ready)
  const context = {
    vaultRoot,
    kind: 'project',
    binding: { projectId: a, relativeDir: dir(a) },
    areaId: owner,
    ancestors: [top],
    atRoot: false,
  }
  const policy = { enabled: true, history: true, excludedProjects: [] }
  return { put, index, context, policy, args: { query: 'restore customer migration journal' } }
}

for (const backend of ['scan', 'sqlite']) {
  test('a contextual rejection happens before ranking and display (' + backend + ')', async (t) => {
    const { index } = await setup(t, backend)
    const hits = await index.search({
      query: 'migration journal',
      filters: { kind: 'all', contextGate: () => null },
    })
    assert.deepEqual(
      hits.map((h) => h.path),
      [],
    )
  })
  test(
    'freshly edited scope, history, explicit searches and exclusion (' + backend + ')',
    async (t) => {
      const s = await setup(t, backend)
      const { searchContext } = await import('../lib/context-search.js')
      const ids = async (over = {}) => (await searchContext({ ...s, ...over })).map((h) => h.id)
      assert.deepEqual(await ids(), ['local', 'away'])
      assert.deepEqual(await ids({ policy: { ...s.policy, history: false } }), ['local'])
      const hidden = { ...s.policy, excludedProjects: [b] }
      assert.deepEqual(await ids({ policy: hidden, args: { ...s.args, scope: 'all' } }), ['local'])
      await s.put('away', b, 'mem_share: private')
      assert.deepEqual(await ids(), ['local'])
      assert.deepEqual(await ids({ args: { ...s.args, scope: 'all' } }), ['local'])
      await s.put('local', a, 'mem_area: ' + other + '\nmem_scope: here\nmem_share: private')
      assert.deepEqual(await ids(), [])
      await s.put('local', a, 'mem_area: ' + top + '\nmem_scope: subtree')
      assert.deepEqual(await ids(), ['local'])
      await s.put('local', a, 'mem_area: ' + top + '\nmem_scope: here\nmem_share: private')
      assert.deepEqual(await ids(), [])
      await s.put('local', b)
      assert.deepEqual(await ids(), [])
      await assert.rejects(
        () => ids({ args: { ...s.args, scope: 'context', projectId: b } }),
        /projectId/,
      )
      await assert.rejects(() => ids({ args: { ...s.args, scope: 'project', projectId: b } }), {
        code: 'project-mismatch',
      })
    },
  )
  test('production scoped search cannot pass by always abstaining (' + backend + ')', async () => {
    const { searchContext } = await import('../lib/context-search.js')
    const { summary } = await benchScopes(backend, searchContext)
    for (const group of Object.values(summary)) {
      const p = group.production
      assert.equal(p.forbidden, 0)
      assert.equal(p.falsePositives, 0)
      assert.ok(p.hit1 > group.project.hit1)
      assert.ok(p.hit3 >= group.all.hit3 - 1)
    }
  })
  test(
    'the local author can still find a proposal but it cannot become a precedent (' + backend + ')',
    async (t) => {
      const s = await setup(t, backend)
      const { searchContext } = await import('../lib/context-search.js')
      for (const [id, p] of [
        ['proposal', a],
        ['foreign-proposal', b],
      ]) {
        const folder = join(s.context.vaultRoot, dir(p), 'Decisions')
        await mkdir(folder, { recursive: true })
        await writeFile(
          join(folder, id + '.md'),
          [
            '---',
            'id: ' + id,
            'project: ' + p,
            'status: proposed',
            'type: decision',
            'title: Atlas',
            '---',
            'Why Atlas?',
          ].join('\n'),
        )
      }
      await s.index.refresh({ full: true })
      const find = async (automaticRecall) =>
        (await searchContext({ ...s, args: { query: 'Atlas', automaticRecall } })).map((h) => h.id)
      assert.deepEqual(await find(false), ['proposal'])
      assert.deepEqual(await find(true), [])
    },
  )
  test(
    'two specific local terms survive the higher threshold on external experience (' +
      backend +
      ')',
    async (t) => {
      const s = await setup(t, backend)
      const { searchContext } = await import('../lib/context-search.js')
      const hits = await searchContext({
        ...s,
        args: { query: 'before a planned downtime how could we recover the migration journal' },
      })
      assert.deepEqual(
        hits.map((h) => h.id),
        ['local'],
      )
    },
  )
}

for (const backend of ['scan', 'sqlite']) {
  test(
    'unrelated areas cannot fill the lexical window or recent page (' + backend + ')',
    async (t) => {
      const s = await setup(t, backend)
      const { searchContext } = await import('../lib/context-search.js')
      for (let i = 0; i < 122; i++)
        await s.put(
          '000 restore customer migration journal ' + i,
          a,
          'mem_area: ' + other + '\nmem_scope: here\nmem_share: private',
        )
      await s.index.refresh()
      const hits = await searchContext({ ...s, args: { ...s.args, limit: 3 } })
      assert.deepEqual(
        hits.map((h) => h.id),
        ['local', 'away'],
      )
      assert.ok(hits.truncated)
      const rows = await s.index.recent({ scope: 'all', context: s.context, limit: 10 })
      assert.deepEqual(
        rows.map((h) => h.title),
        ['local'],
      )
    },
  )
}

test('the current subject wins tied scores before an individual result list is sliced', async (t) => {
  const { searchContext } = await import('../lib/context-search.js')
  const s = await setup(t, 'sqlite')
  const folder = join(s.context.vaultRoot, 'Library/Notes')
  await mkdir(folder, { recursive: true })
  const title = 'Shared temperature'
  for (const [i, area] of [top, top, top, top, owner].entries()) {
    const id = 'tie' + i
    await writeFile(
      join(folder, id + '.md'),
      [
        '---',
        'id: ' + id,
        'title: ' + title,
        'type: doc',
        'project: null',
        'status: active',
        'mem_area: ' + area,
        'mem_scope: subtree',
        '---',
        'Temperature control.',
      ].join('\n'),
    )
  }
  await s.index.refresh()
  for (const limit of [1, 8]) {
    const [first] = await searchContext({
      ...s,
      context: { ...s.context, binding: null, kind: 'personal' },
      args: { query: title, limit },
    })
    assert.equal(first.id, 'tie4')
  }
})

test('identifier agreement and subject-bearing words distinguish independent tasks', async (t) => {
  const s = await setup(t, 'sqlite')
  const { searchContext } = await import('../lib/context-search.js')
  await s.put('xml', a, 'mem_area: ' + owner, '发布 XML 清单导出时保留文件命名空间。')
  await s.put('csv', b, '', '发布 CSV 清单导出时需要换行转义。')
  await s.put('fonts', a, 'mem_area: ' + owner, '铅字样本下一步寄往北方。')
  await s.put('seals', a, 'mem_area: ' + owner, '石印档案下一步交给馆方。')
  await s.index.refresh()
  const ids = async (query) => (await searchContext({ ...s, args: { query } })).map((h) => h.id)
  assert.deepEqual(await ids('铅字样本下一步'), ['fonts'])
  assert.deepEqual(await ids('XML 清单导出'), ['xml'])
  assert.deepEqual(await ids('CSV 清单导出'), ['csv'])
  assert.deepEqual(await ids('XML 与 CSV 清单导出比较'), ['xml', 'csv'])
  assert.deepEqual(await ids('客户客户客户客户车辆维护'), [])
})
test('repeating a single term cannot qualify unrelated cross-project evidence', async (t) => {
  const s = await setup(t, 'sqlite')
  const { searchContext } = await import('../lib/context-search.js')
  const hits = await searchContext({
    ...s,
    args: { query: 'restore restore restore restore outboard engine' },
  })
  assert.deepEqual(
    hits.map((h) => h.id),
    [],
  )
})

test('automatic local evidence retains the established prompt scoring, external votes stay distinct', async (t) => {
  const s = await setup(t, 'sqlite')
  const { searchContext } = await import('../lib/context-search.js')
  const query = 'restore restore restore restore customer journal issue'
  const hits = await searchContext({ ...s, args: { query, automaticRecall: true } })
  assert.equal(hits.find((h) => h.id === 'local').signals.tokenHits, 6)
  assert.equal(hits.find((h) => h.id === 'away').signals.tokenHits, 3)
})

for (const backend of ['scan', 'sqlite']) {
  test(
    'one visible Chinese topic can recover a local manual result without opening history (' +
      backend +
      ')',
    async (t) => {
      const { searchContext } = await import('../lib/context-search.js')
      const s = await setup(t, backend)
      const target = '锚杆',
        first = '锚杆的形状是什么？',
        repeated = '什么是锚杆？'
      const put = async (body) => {
        await s.put('chapter', a, 'mem_area: ' + owner, body)
        await s.put('foreign', b, '', body)
        await s.index.refresh({ full: true })
      }
      const get = async (query) =>
        (await searchContext({ ...s, args: { query, limit: 3 } })).map((h) => h.id)
      await put(target + '采用平面相交。')
      assert.deepEqual(await get(first), ['chapter'])
      assert.deepEqual(await get(repeated), [])
      await put(target + '采用平面相交，' + target + '横截面稳定。')
      assert.deepEqual(await get(repeated), ['chapter'])
      const withoutLocal = { ...s, context: { ...s.context, kind: 'personal', binding: null } }
      for (const query of [first, repeated])
        assert.deepEqual(await searchContext({ ...withoutLocal, args: { query, limit: 3 } }), [])
      await put('什么环节，什么资料都得留证。')
      assert.deepEqual(await get('什么是珊瑚礁？'), [])
      await put('下一批设计稿还没排期。')
      assert.deepEqual(await get('下一步复核陶土样本的时间？'), [])
    },
  )
}

test('a named protocol outside the clipped quote still counts when comparing local sources', async (t) => {
  const s = await setup(t, 'sqlite')
  const { searchContext } = await import('../lib/context-search.js')
  await s.put(
    'first',
    a,
    'mem_area: ' + owner,
    'Calibration failure after steady acceleration. ' +
      'Separate mechanical note. '.repeat(12) +
      'Use the KLT transport.',
  )
  await s.put(
    'second',
    a,
    'mem_area: ' + owner,
    'Alternate calibration failure under KLT transport.',
  )
  await s.put(
    'third',
    a,
    'mem_area: ' + owner,
    'Alternate calibration failure under XKLT transport.',
  )
  await s.index.refresh()
  const ask = async (automaticRecall) =>
    searchContext({
      ...s,
      args: { query: 'calibration failure steady acceleration KLT', automaticRecall },
    })
  for (const automatic of [true, false]) {
    const hits = await ask(automatic)
    assert.ok(hits.some((h) => h.id === 'first' && !h.snippet.includes('KLT')))
    assert.ok(hits.some((h) => h.id === 'second'))
    assert.ok(!hits.some((h) => h.id === 'third'))
  }
})

test('a visible title plus an independent body detail can support a short, relevant suggestion', async (t) => {
  const s = await setup(t, 'sqlite')
  const { searchContext } = await import('../lib/context-search.js')
  const { promptRecall } = await import('../lib/prompt-recall.js')
  const { CURRENT_REQUEST } = await import('../lib/recall-cues.js')
  await s.put('pump pressure sensor', b, '', 'Check the diaphragm. Then zero the transducer.')
  await s.put('pump pressure switches', b, '', 'No extra information.')
  await s.put(
    'BakerDB WAL format',
    b,
    '',
    'Use the build matching the supported checkpoint family.',
  )
  await s.index.refresh()
  const search = (args) =>
    searchContext({ ...s, args: { ...args, scope: 'context', intent: args[CURRENT_REQUEST] } })
  const recall = (prompt) => promptRecall({ prompt, search })
  const q = 'Did we ever have to zero a pressure sensor after installation?'
  const entry = 'pump pressure sensor'
  const hit = (await search({ query: q })).find((h) => h.id === entry)
  assert.ok(hit)
  assert.equal(hit.signals.titleEvidence, true)
  const answer = await recall(q)
  assert.equal(answer.paths.length, 1)
  assert.match(answer.text, /diaphragm/)
  assert.match(answer.text, /跨项目参考/)
  const ids = await recall('What can go wrong with BakerDB and its WAL?')
  assert.match(ids.text, /checkpoint family/)
  for (const prompt of [
    'What is the pressure range of the switches?',
    'Who invented the pressure sensor?',
    'Where is the manual for BakerDB?',
    'Our current project policy on BakerDB and WAL?',
  ]) {
    assert.deepEqual((await recall(prompt)).paths, [], prompt)
  }
  s.policy.history = false
  assert.deepEqual((await recall(q)).paths, [])
})
test('a name elsewhere in a long local source cannot suppress a better quoted result', async (t) => {
  const s = await setup(t, 'sqlite')
  const { searchContext } = await import('../lib/context-search.js')
  const intro = 'Screen brightness testing needed different ambient profiles.'
  await s.put(
    'hidden acronym',
    a,
    'mem_area: ' + owner,
    intro + ' ' + 'Secondary notes. '.repeat(20) + ' TV',
  )
  await s.put('ordinary', a, 'mem_area: ' + owner, intro + ' This included indoor testing.')
  await s.index.refresh()
  const hits = await searchContext({
    ...s,
    args: {
      query: 'What ambient profiles changed during screen brightness testing for TV?',
      automaticRecall: true,
    },
  })
  assert.ok(hits.some((h) => h.id === 'ordinary'))
})
test('an absent named format is not inferred from one or two weak local words', async (t) => {
  const s = await setup(t, 'sqlite')
  const { searchContext } = await import('../lib/context-search.js')
  await s.put('转换方式', a, 'mem_area: ' + owner, '导出 XML 格式前保留前缀。')
  await s.put('HTTP 容错', a, 'mem_area: ' + owner, 'HTTP 使用不同的请求号。')
  await s.index.refresh()
  for (const query of ['导出 YAML 需要包括哪些标记？', 'HTTP 使用 QUIC 的时候端口号是什么？']) {
    assert.deepEqual(await searchContext({ ...s, args: { query } }), [], query)
  }
})

test('internal local lookup omits inherited and cross-project sources from context', async (t) => {
  const { searchContext } = await import('../lib/context-search.js')
  const { LOCAL_LOOKUP } = await import('../lib/search.js')
  const s = await setup(t, 'sqlite')
  await s.put(
    'inherited',
    a,
    'mem_area: ' + top + '\nmem_scope: subtree',
    'restore customer migration journal on parent',
  )
  await s.index.refresh()
  const ordinary = await searchContext(s)
  assert.ok(ordinary.some((h) => h.id === 'inherited'))
  assert.ok(ordinary.some((h) => h.id === 'away'))
  const local = await searchContext({ ...s, args: { ...s.args, [LOCAL_LOOKUP]: true } })
  assert.deepEqual(
    local.map((h) => h.id),
    ['local'],
  )
})
