import { strict as assert } from 'node:assert'
import { execFileSync } from 'node:child_process'
import { promises as fs } from 'node:fs'
import { mkdir, mkdtemp, readdir, readFile, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'

import { startPanel } from '../codex/panel.mjs'
import { callMemoryTool, openMemory } from '../codex/server.mjs'
import { buildContextBrief } from '../lib/context-brief.js'
import { readMemoryPolicy, updateMemoryPolicy } from '../lib/context-policy.js'
import { parseNote } from '../lib/frontmatter.js'

async function setup(t) {
  const root = await mkdtemp(join(tmpdir(), 'context-panel-'))
  const vaultRoot = join(root, 'vault')
  const env = {
    DSH_HOME: join(root, 'dsh'),
    CODEX_HOME: join(root, 'codex'),
    OBSIDIAN_MEM_VAULT: vaultRoot,
  }
  for (const [key, value] of Object.entries(env)) {
    const previous = process.env[key]
    process.env[key] = value
    t.after(() => {
      if (previous === undefined) delete process.env[key]
      else process.env[key] = previous
    })
  }
  await mkdir(vaultRoot)
  await mkdir(join(root, 'workspace/api'), { recursive: true })
  await mkdir(join(root, 'workspace/ui'))
  execFileSync('git', ['init', '-q', join(root, 'workspace')])
  const cwd = join(root, 'workspace/api')
  const p = await startPanel({ cwd })
  const origin = new URL(p.url).origin
  const open = await fetch(p.url, { redirect: 'manual' })
  const cookie = open.headers.get('set-cookie').split(';')[0]
  const request = async (path = '/codex/context', body, more = {}) => {
    const r = await fetch(origin + path, {
      method: body ? 'POST' : 'GET',
      headers: {
        cookie,
        'content-type': 'application/json',
        'x-obsidian-mem-panel': '1',
        ...more,
      },
      body: body && JSON.stringify(body),
    })
    return { status: r.status, ...(await r.json()) }
  }
  const clients = []
  const tool = (place) => {
    const m = openMemory({ cwd: join(root, 'workspace', place) })
    clients.push(m)
    return (name, args) => callMemoryTool(m, name, args)
  }
  t.after(async () => {
    await p.close()
    await Promise.all(clients.map((m) => m.services.close()))
    await rm(root, { recursive: true, force: true })
  })
  const api = tool('api'),
    ui = tool('ui')
  const options = { vaultRoot, dataRoot: clients[0].dataRoot }
  const set = (action, rest = {}) => updateMemoryPolicy({ ...options, action, ...rest })
  const panel = (action, args = {}) =>
    request('/obsidian-mem/panel', { sessionId: 'codex-panel', action, ...args })
  return { root, cwd, origin, options, set, api, ui, panel, request, tool }
}

test('an empty unified area stays read-only and its projection is internal to overview and health', async (t) => {
  const { set, panel, api, options } = await setup(t)
  assert.equal('area' in (await panel('overview')).value, false)
  await set('enable')
  const before = await readdir(options.vaultRoot, { recursive: true })
  const overview = await panel('overview')
  assert.equal(overview.status, 200)
  assert.deepEqual(overview.value.area, {
    ready: true,
    bounded: false,
    notes: [],
    tasks: [],
    constraints: [],
    preferences: [],
    hotChars: null,
    hotCapacity: null,
  })
  assert.deepEqual((await panel('health')).value.area, overview.value.area)
  const page = (await panel('overview', { workspace: true })).value
  assert.equal(page.workspace.section, 'workspace')
  assert.equal('area' in page || 'area' in page.workspace, false)
  assert.equal('area' in (await panel('search', { query: 'test' })).value, false)
  assert.equal('area' in (await api('mem_brief')), false)
  await assert.rejects(api('mem_brief', { panel: 'en' }), /panel/)
  assert.deepEqual(await readdir(options.vaultRoot, { recursive: true }), before)
})

test('an unavailable index reports no sample while keeping the bounded preference list', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'context-panel-cold-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const vaultRoot = join(root, 'vault')
  await mkdir(join(vaultRoot, '_meta'), { recursive: true })
  const preferences = Array.from({ length: 7 }, (_, i) => 'Preference ' + i)
  await writeFile(join(vaultRoot, '_meta/user.md'), preferences.map((v) => '- ' + v).join('\n'))
  const { area, summary } = await buildContextBrief({
    home: root,
    context: { kind: 'new-project', vaultRoot },
    policy: { excludedProjects: [] },
    index: { waitReady: async () => ({ ready: false, reason: 'index-not-ready' }) },
    args: { panel: 'en' },
  })
  assert.equal(area.ready, false)
  assert.deepEqual(area.notes, [])
  assert.equal(area.bounded, true)
  assert.deepEqual(area.preferences, preferences.slice(0, 6))
  assert.doesNotMatch(summary, /Preference 6/u)
})

test('the unified panel exposes only verified local progress and inherited notes in either locale', async (t) => {
  const { set, panel, api, ui, options, tool } = await setup(t)
  await set('enable')
  const shared = await tool('')('mem_write', {
    type: 'convention',
    title: 'Pinned runtime',
    body: 'Keep the runtime version fixed.',
    memoryScope: 'subtree',
  })
  const local = await api('mem_write', {
    type: 'doc',
    title: 'Local design',
    body: 'Only the title should surface.',
    memoryShare: 'private',
  })
  await api('mem_log', { section: '强约束', text: 'Keep the API stable' })
  await api('mem_log', { section: '进行中', text: 'Check pagination' })
  await ui('mem_log', { section: '进行中', text: 'Sibling task' })
  await ui('mem_write', { type: 'doc', title: 'Sibling note', body: 'Other work' })
  await writeFile(join(options.vaultRoot, '_meta/user.md'), '- Concise output\n<!-- hidden -->\n')
  for (const [note, updated, mtime] of [
    [shared, '2025-02-29', 1700000000],
    [local, '2024-02-29T23:15:00-07:00', 1700000001],
  ]) {
    const path = join(options.vaultRoot, note.path)
    const text = await readFile(path, 'utf8')
    await writeFile(path, text.replace(/^updated:.*$/mu, 'updated: ' + JSON.stringify(updated)))
    await utimes(path, mtime, mtime)
  }
  const en = (await panel('overview', { locale: 'en' })).value
  assert.match(en.summary, /In progress\n• Check pagination/u)
  assert.equal(en.counts, null)
  assert.equal(en.health, null)
  assert.deepEqual(en.area, {
    ready: true,
    bounded: false,
    notes: [
      { title: 'Local design', type: 'doc', updated: '2024-02-29', level: 'here' },
      { title: 'Pinned runtime', type: 'convention', updated: null, level: 'ancestor' },
    ],
    tasks: ['Check pagination'],
    constraints: ['Keep the API stable'],
    preferences: ['Concise output'],
    hotChars: null,
    hotCapacity: null,
  })
  const zh = (await panel('health', { locale: 'zh' })).value
  assert.match(zh.summary, /正在处理\n• Check pagination/u)
  assert.deepEqual(zh.area, en.area)
  assert.doesNotMatch(JSON.stringify([en, zh]), /Sibling|Only the title|hidden|Projects\//u)
  const brief = await api('mem_brief')
  assert.match(brief.text, /Local design/u)
  assert.equal('area' in brief, false)
  const page = await api('mem_brief', { section: 'hot-active' })
  assert.deepEqual(page.lines, ['"Check pagination"'])
  // A same-size, same-mtime edit can leave the index's visibility hint stale.
  const path = join(options.vaultRoot, local.path)
  const text = await readFile(path, 'utf8')
  await writeFile(
    path,
    text.replace(/^mem_area: .*$/mu, 'mem_area: "f73404a1-8000-4f8f-8038-cf6e7127c363"'),
  )
  await utimes(path, 1700000001, 1700000001)
  const after = (await panel('overview')).value
  assert.deepEqual(after.area.notes, [en.area.notes[1]])
  assert.doesNotMatch(after.summary, /Local design/u)
})

for (const wide of [false, true]) {
  test(
    'a mixed sample of recent notes respects the ' + (wide ? 'UTF-8 envelope' : '100-note cap'),
    async (t) => {
      const { set, panel, api, options } = await setup(t)
      await set('enable')
      const seed = await api('mem_write', { type: 'doc', title: 'Earlier', body: 'Start' })
      // Exercise the warm refresh. Building the entire sample during the
      // first read can hit the cold index timeout on a busy machine.
      assert.equal((await panel('overview')).value.area.notes.length, 1)
      const path = join(options.vaultRoot, seed.path)
      const { project, mem_area } = parseNote(await readFile(path)).data
      await utimes(path, 1699999999, 1699999999)
      const prefix = wide ? '记'.repeat(150) : 'Entry'
      for (let i = 0; i < 101; i++) {
        const file = join(dirname(path), i + '.md')
        const type = i % 2 === 0 ? 'doc' : 'convention'
        await writeFile(
          file,
          [
            '---',
            'project: ' + project,
            'mem_area: ' + mem_area,
            'type: ' + type,
            'status: active',
            'title: ' + prefix + i,
            '---',
            'Text',
          ].join('\n'),
        )
        await utimes(file, 1700000000 + i, 1700000000 + i)
      }
      for (const [action, kb] of [
        ['overview', 20],
        ['health', 32],
      ]) {
        const { status, ...response } = await panel(action)
        assert.equal(status, 200)
        assert.ok(Buffer.byteLength(JSON.stringify(response)) <= kb * 1024)
        const { notes, bounded, ready } = response.value.area
        assert.equal(ready, true)
        assert.equal(bounded, true)
        if (wide) assert.ok(notes.length > 0 && notes.length < 100)
        else assert.equal(notes.length, 100)
        assert.deepEqual(
          notes.map((n) => n.title),
          notes.map((_, i) => prefix + (100 - i)),
        )
        assert.ok(notes.every((note) => note.updated === null))
      }
    },
  )
}

test('Codex settings confirm sharing once per vault and cannot switch arbitrary projects or replay a stale decision', async (t) => {
  const { request, origin, cwd, options, api } = await setup(t)
  const url = '/codex/context'
  const state = async () => (await request(url)).value
  assert.equal((await fetch(origin + url)).status, 403)
  const first = await state()
  assert.equal(first.enabled, false)
  const enable = { action: 'enable', revision: first.revision }
  for (const headers of [{ 'x-obsidian-mem-panel': '0' }, { origin: 'https://example.org' }])
    assert.equal((await request(url, enable, headers)).status, 403)
  assert.equal((await request(url, { ...enable, vaultRoot: cwd })).status, 400)
  const mode = (await request(url, enable)).value
  assert.equal(mode.source, 'git')
  assert.equal(mode.enabled, true)
  assert.equal(mode.history, false)
  assert.equal(mode.capture, false)
  assert.equal((await request(url, enable)).status, 409)
  const history = { action: 'enable-history', revision: mode.revision }
  assert.equal((await request(url, history)).status, 400)
  const on = (await request(url, { ...history, confirmHistory: true })).value
  assert.equal(on.history, true)
  assert.equal((await readMemoryPolicy(options)).capture, false)
  assert.deepEqual(await readdir(cwd), [])
  await api('mem_write', { type: 'doc', title: 'API', body: 'A local record' })
  const saved = await state()
  assert.equal(saved.source, 'local-map')
  assert.equal(saved.canExclude, true)
  const block = { action: 'exclude', revision: saved.revision }
  assert.equal((await request(url, { ...block, projectId: 'arbitrary' })).status, 400)
  const limited = (await request(url, block)).value
  assert.equal(limited.excluded, true)
  assert.equal(
    (await request(url, { action: 'disable-history', revision: limited.revision })).value.history,
    false,
  )
  assert.deepEqual(await readdir(cwd), [])
})

test('panel overview, search, graph, mutations and activity respect per-area privacy', async (t) => {
  const { set, api, ui, panel, request } = await setup(t)
  await set('enable')
  await api('mem_write', { type: 'doc', title: 'Public note', body: 'Public memory' })
  const hidden = await ui('mem_write', {
    type: 'doc',
    title: 'SIBLING_TITLE',
    body: 'fuchsia agenda SIBLING_PRIVATE',
    memoryShare: 'private',
  })
  const result = await panel('overview')
  assert.equal(result.status, 200)
  assert.equal(result.value.project.state, 'context')
  assert.match(result.value.summary, /Public note/)
  const english = await panel('overview', { locale: 'en' })
  assert.match(english.value.summary, /Recent notes\n• Public note/)
  assert.doesNotMatch(english.value.summary, /记忆范围|近期记录|<!--|Projects\//u)
  assert.match((await panel('overview', { locale: 'zh' })).value.summary, /近期记录\n• Public note/)
  const sessionId = 'codex-panel'
  const graph = async (args) => request('/obsidian-mem/graph', { sessionId, ...args })
  const full = await graph({ scope: 'all' })
  assert.equal(full.status, 200)
  assert.match(JSON.stringify(full), /Public note/)
  for (const response of [
    full,
    result,
    await panel('health'),
    await graph({ action: 'activity' }),
    await panel('search', { scope: 'all', query: 'fuchsia agenda' }),
  ]) {
    assert.equal(response.status, 200)
    assert.ok(!JSON.stringify(response).includes(hidden.path))
    assert.doesNotMatch(JSON.stringify(response), /SIBLING_/u)
  }
  assert.equal((await panel('search', { query: 'Public memory' })).value.hits.length, 1)
  assert.deepEqual(result.value.capabilities.mutations, [])
  assert.equal((await panel('preview', { mutation: 'compact-hot', args: {} })).status, 409)
})
test('a title lookup rejects the previous panel identity after a policy change or leaving unified mode', async (t) => {
  const { set, api, ui, panel } = await setup(t)
  await set('enable')
  await api('mem_write', { title: 'Shared heading', body: 'HereOnly', type: 'doc' })
  await ui('mem_write', { title: 'Shared heading', body: 'SiblingOnly', type: 'doc' })
  const overview = (await panel('overview')).value
  const args = { scope: 'project', contextKey: overview.project.key, query: 'Shared heading' }
  assert(args.contextKey)
  const valid = await panel('search', args)
  assert.equal(valid.status, 200)
  assert.equal(valid.value.hits.length, 1)
  assert.doesNotMatch(JSON.stringify(valid), /SiblingOnly/u)
  const stale = async (query) => {
    const r = await panel('search', query)
    assert.equal(r.status, 409)
    assert.equal(r.error.code, 'context-changed')
    assert.doesNotMatch(JSON.stringify(r), /HereOnly|SiblingOnly|Shared heading/u)
  }
  await stale({ ...args, contextKey: 'other' })
  await set('enable-history', { confirmHistory: true })
  await stale(args)
  const key = (await panel('overview')).value.project.key
  const all = await panel('search', { ...args, contextKey: key, scope: 'all' })
  assert.ok(all.value.hits.some((h) => h.scoreSignals.includes('context:explicit')))
  await set('disable')
  await stale({ ...args, contextKey: key })
  await stale({ ...args, contextKey: key, scope: 'all' })
})

test('unified status filtering precedes ranking limits on real local and all-visible searches', async (t) => {
  const { set, panel, api, options } = await setup(t)
  await set('enable')
  const seed = await api('mem_write', {
    type: 'doc',
    title: 'Other report',
    body: 'Storage retention rules for test archives',
  })
  assert.equal((await panel('overview')).value.area.notes.length, 1)
  const seedPath = join(options.vaultRoot, seed.path)
  const { project, mem_area } = parseNote(await readFile(seedPath)).data
  for (let i = 0; i < 29; i++) {
    await writeFile(
      join(dirname(seedPath), 'memo-' + i + '.md'),
      [
        '---',
        'project: ' + project,
        'mem_area: ' + mem_area,
        'type: decision',
        'status: ' + (i === 28 ? 'proposed' : 'accepted'),
        'title: Storage retention document ' + i,
        '---',
        'Storage retention ' + i,
      ].join('\n'),
    )
  }
  for (const scope of ['project', 'all']) {
    const find = async (status, limit = 25) => {
      const r = await panel('search', { scope, status, limit, query: 'Storage retention' })
      assert.equal(r.status, 200)
      return r.value
    }
    const active = await find('active')
    assert.equal(active.contextual, true)
    assert.deepEqual(
      active.hits.map((h) => h.path),
      [seed.path],
    )
    assert.equal(active.hasMore, false)
    assert.deepEqual(
      (await find('active', 50)).hits.map((h) => h.path),
      [seed.path],
    )
    const accepted = await find('accepted')
    assert.equal(accepted.hits.length, 25)
    assert.ok(accepted.hits.every((h) => h.status === 'accepted'))
    assert.equal(accepted.hasMore, true)
    assert.equal((await find('proposed')).hits.length, 1)
  }
})

test('unified graph restores only verified directory links and keeps direct note edges', async (t) => {
  const { set, api, ui, request, options } = await setup(t)
  await set('enable')
  const write = (tool, title, body = 'Local text', type = 'doc') =>
    tool('mem_write', { type, title, body })
  const first = await write(api, 'Paper')
  const second = await write(api, 'Review', '[[Paper]] and [[Outside]]')
  const third = await write(api, 'Caution', 'Read carefully', 'gotcha')
  const other = await write(ui, 'Hidden sibling')
  const graph = async () => {
    const response = await request('/obsidian-mem/graph', {
      sessionId: 'codex-panel',
      scope: 'all',
    })
    assert.equal(response.status, 200)
    assert.doesNotMatch(JSON.stringify(response), /Hidden sibling|Outside|INTERNAL|unresolved/u)
    const { nodes, edges, total } = response.value
    assert.equal(total, nodes.length)
    const paths = new Map(nodes.map((n) => [n.id, n.path]))
    assert.equal(paths.size, nodes.length)
    return edges.map(({ source, target }) => [paths.get(source), paths.get(target)])
  }
  const docs = dirname(first.path) + '/index.md'
  const pitfalls = dirname(third.path) + '/index.md'
  const root = dirname(dirname(first.path)) + '/index.md'
  const index = join(options.vaultRoot, docs)
  const text = (await readFile(index, 'utf8')).replace('title: "Docs"', 'title: "INTERNAL"')
  await writeFile(index, text + '\n[[Outside]]\n')
  const edges = await graph()
  assert.deepEqual(
    edges.sort(),
    [
      [root, docs],
      [root, pitfalls],
      [docs, first.path],
      [docs, second.path],
      [pitfalls, third.path],
      [second.path, first.path],
    ].sort(),
  )
  const notePath = join(options.vaultRoot, first.path)
  const sibling = parseNote(await readFile(join(options.vaultRoot, other.path))).data
  const note = await readFile(notePath, 'utf8')
  await writeFile(
    notePath,
    note.replace(/^mem_area: .*$/mu, 'mem_area: "' + sibling.mem_area + '"'),
  )
  assert.deepEqual(
    (await graph()).sort(),
    [
      [root, docs],
      [root, pitfalls],
      [docs, second.path],
      [pitfalls, third.path],
    ].sort(),
  )
  // A scoped index or a tampered generated block cannot stand in for the project directory.
  for (const unsafe of [
    text.replace('type: "hub"', 'type: "hub"\nmem_share: "private"'),
    text.replace('|Review]]', '|INTERNAL]]'),
  ]) {
    await writeFile(index, unsafe)
    assert.deepEqual(
      (await graph()).sort(),
      [
        [root, pitfalls],
        [pitfalls, third.path],
      ].sort(),
    )
  }
})

test('visible panels overlap small source checks in order and read a large note on its own', async (t) => {
  const { set, api, panel, request, options } = await setup(t)
  await set('enable')
  const paths = new Set()
  for (let i = 0; i < 6; i++) {
    const item = await api('mem_write', {
      type: 'doc',
      title: 'Page ' + i,
      body: 'Check [[Page 0]]',
    })
    paths.add(await fs.realpath(join(options.vaultRoot, item.path)))
  }
  const big = [...paths].at(-1)
  await fs.appendFile(big, '\n' + 'An independent sample note. '.repeat(2800))
  const overview = async () => (await panel('overview')).value.area
  const graph = async () =>
    (await request('/obsidian-mem/graph', { sessionId: 'codex-panel', action: 'snapshot' })).value
  const expected = [await overview(), await graph()]
  assert.equal(expected[0].notes.length, 6)
  const original = fs.readFile
  const active = new Set()
  const seen = new Set()
  let peak = 0,
    largeOverlap = false,
    first,
    release
  t.mock.method(fs, 'readFile', async (file, ...args) => {
    if (!paths.has(file)) return original(file, ...args)
    seen.add(file)
    active.add(file)
    peak = Math.max(peak, active.size)
    if (active.size > 1 && active.has(big)) largeOverlap = true
    try {
      if (file !== big && !first) {
        first = file
        // Hold the first small read until a second has completed. The
        // watchdog permits a serial implementation to fail without hanging.
        await new Promise((resolve) => {
          const timer = setTimeout(resolve, 2000)
          release = () => {
            clearTimeout(timer)
            resolve()
          }
        })
      }
      return await original(file, ...args)
    } finally {
      active.delete(file)
      if (file !== first && file !== big) release()
    }
  })
  for (const [i, action] of [overview, graph].entries()) {
    peak = 0
    first = null
    seen.clear()
    assert.deepEqual(await action(), expected[i])
    assert.deepEqual(seen, paths)
    assert.ok(peak >= 2 && peak <= 3, 'small reads in flight: ' + peak)
    assert.equal(largeOverlap, false, 'large note must be read separately')
  }
})
