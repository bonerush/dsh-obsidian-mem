import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, rm, mkdir, readdir, readFile, rename, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { callMemoryTool, openMemory } from '../codex/server.mjs'
import { updateMemoryPolicy } from '../lib/context-policy.js'

async function workspace(t) {
  const home = await mkdtemp(join(tmpdir(), 'memory-tool-write-'))
  const dshHome = join(home, '.dsh'),
    vaultPath = join(home, 'vault'),
    root = join(home, 'lab')
  const clients = []
  await mkdir(vaultPath)
  for (const dir of ['mono/api', 'mono/ui', 'notes/thesis', 'notes/citations', 'mono/nested'])
    await mkdir(join(root, dir), { recursive: true })
  for (const dir of ['mono', 'mono/nested']) execFileSync('git', ['init', '-q', join(root, dir)])
  const open = (dir) => {
    const mem = openMemory({
      home,
      dshHome,
      vaultPath,
      cwd: join(root, dir),
      raw: { enabled: true, autoCurate: false, autoCapture: false },
    })
    clients.push(mem)
    return (name, args = {}) => callMemoryTool(mem, name, args)
  }
  t.after(async () => {
    for (const m of clients) await m.services.close()
    await rm(home, { recursive: true, force: true })
  })
  const user = open('mono')
  await updateMemoryPolicy({
    dataRoot: clients[0].dataRoot,
    vaultRoot: vaultPath,
    home,
    action: 'enable',
  })
  const set = (action, extra) =>
    updateMemoryPolicy({
      dataRoot: clients[0].dataRoot,
      vaultRoot: vaultPath,
      home,
      action,
      ...extra,
    })
  return { user, open, root, vaultPath, set, home, dataRoot: clients[0].dataRoot, clients }
}

const doc = {
  title: 'Paging cursor contract',
  type: 'doc',
  body: 'Use a unique row cursor.',
  idempotencyKey: 'same-work-item',
}

test('MCP creates no workspace markers and scopes writes to one Git repository and one area', async (t) => {
  const { user, open, root, vaultPath } = await workspace(t)
  const api = open('mono/api'),
    ui = open('mono/ui'),
    nested = open('mono/nested')
  await assert.rejects(() => api('mem_write', { ...doc, body: '' }))
  assert.deepEqual(await readdir(vaultPath), [])
  const first = await api('mem_write', doc)
  const second = await ui('mem_write', { ...doc, body: 'Use page numbers.' })
  assert.notEqual(first.id, second.id)
  assert.equal(first.path.split('/')[1], second.path.split('/')[1])
  const again = await api('mem_write', doc)
  assert.equal(again.id, first.id)
  assert.deepEqual(
    (await api('mem_search', { query: doc.title })).hits.map((h) => h.id),
    [first.id],
  )
  await assert.rejects(() => ui('mem_write', { ...doc, id: first.id, idempotencyKey: 'hijack' }))
  const other = await nested('mem_write', doc)
  assert.notEqual(other.path.split('/')[1], first.path.split('/')[1])
  const shared = await user('mem_write', {
    ...doc,
    idempotencyKey: 'shared',
    type: 'convention',
    memoryScope: 'project',
    title: 'Shared workspace policy',
  })
  assert.equal(
    (await api('mem_search', { query: 'Shared workspace policy' })).hits[0].id,
    shared.id,
  )
  assert.equal((await nested('mem_search', { query: 'Shared workspace policy' })).hits.length, 0)
  assert.equal((await readdir(join(vaultPath, 'Projects'))).length, 2)
  assert.deepEqual(
    (await readdir(root, { recursive: true })).filter((x) => x.endsWith('.obsidian-mem')),
    [],
  )
})

test('plain folders share one library, without creating a project or merging two working states', async (t) => {
  const { open, root, vaultPath } = await workspace(t)
  const thesis = open('notes/thesis'),
    citations = open('notes/citations')
  const written = await thesis('mem_write', { ...doc, memoryShare: 'private' })
  assert.match(written.path, /^Library\/Notes\//)
  assert.equal((await thesis('mem_search', { query: doc.title })).hits[0].id, written.id)
  assert.equal((await citations('mem_search', { query: doc.title })).hits.length, 0)
  await assert.rejects(() => citations('mem_read', { path: written.path }), {
    code: 'context-restricted',
  })
  const body = await readFile(join(vaultPath, written.path), 'utf8')
  assert.ok(body.includes('mem_area:') && !body.includes(root))
  const parent = open('notes')
  const shared = await parent('mem_write', {
    ...doc,
    title: 'Research protocol',
    idempotencyKey: 'parent',
    memoryScope: 'subtree',
  })
  assert.equal((await thesis('mem_search', { query: 'Research protocol' })).hits[0].id, shared.id)
  const log = await citations('mem_log', { text: 'finished import', session: 'c1' })
  assert.ok(log.paths.some((p) => p.startsWith('Library/Daily/')))
  assert.deepEqual(await readdir(join(root, 'notes/thesis')), [])
  assert.equal((await readdir(vaultPath)).includes('Projects'), false)
})

test('administration shows the actual selection and never silently rebinds a mapped repo', async (t) => {
  const { open, root } = await workspace(t)
  const call = open('mono/api')
  const show = async () =>
    (await call('mem_admin', { action: 'bind', mode: 'show' })).result.resolution
  assert.equal((await show()).kind, 'new-project')
  await call('mem_write', doc)
  const identity = await show()
  assert.equal(identity.kind, 'bound')
  assert.equal(identity.hint, 'local-map')
  for (const mode of ['local', 'retain', 'fork']) {
    await assert.rejects(() => call('mem_admin', { action: 'bind', mode }), {
      code: 'context-admin',
    })
  }
  assert.equal((await show()).projectId, identity.projectId)
  assert.deepEqual(
    (await readdir(root, { recursive: true })).filter((x) => x.endsWith('.obsidian-mem')),
    [],
  )
  for (const action of ['jobs', 'lint', 'appraise', 'digest', 'curation', 'diagnostics']) {
    await assert.rejects(() => call('mem_admin', { action }), { code: 'context-admin' })
  }
})

test('scoped administration promotes only the current area and reads only its own heat', async (t) => {
  const { open } = await workspace(t)
  for (const [a, b] of [
    ['notes/thesis', 'notes/citations'],
    ['mono/api', 'mono/ui'],
  ]) {
    const first = open(a),
      second = open(b)
    const { path } = await first('mem_write', doc)
    await second('mem_write', { ...doc, title: 'Other document' })
    await assert.rejects(() => second('mem_admin', { action: 'promote', path }), {
      code: 'context-mismatch',
    })
    const result = await first('mem_admin', { action: 'promote', path })
    assert.match(result.result.path, /^Methods\//u)
    await first('mem_log', { section: 'hot', text: 'Review reproduction steps' })
    const one = await first('mem_admin', { action: 'hot', operation: 'status' })
    const two = await second('mem_admin', { action: 'hot', operation: 'status' })
    assert.ok(one.result.used > 0)
    assert.equal(two.result.missing, true)
    assert.equal((await first('mem_brief', { section: 'hot' })).lines.length, 1)
  }
})

const overview = async (call) => {
  const page = await call('mem_brief', { section: 'workspace' })
  assert.equal(page.section, 'workspace')
  assert.equal(page.nextOffset, page.total)
  return page.lines.join('\n')
}

test('an explicit workspace page shows verified children, regardless of opening order', async (t) => {
  const { open, user, set, root } = await workspace(t)
  const api = open('mono/api'),
    ui = open('mono/ui'),
    nested = open('mono/nested')
  assert.equal(await overview(user), '')
  await api('mem_log', { text: 'Finish paging contract', section: 'hot' })
  await api('mem_log', { text: 'Do not surface this rule', section: '强约束' })
  await ui('mem_write', { ...doc, title: 'Component work report' })
  await nested('mem_log', { text: 'Rebuild dataset', section: 'hot' })
  const first = await overview(user)
  assert.match(first, /api.+Finish paging contract/u)
  assert.match(first, /ui.+Component work report/u)
  assert.doesNotMatch(first, /Rebuild dataset|Do not surface|nested/u)
  assert.doesNotMatch(
    (await user('mem_brief')).text,
    /Finish paging|Component work|Rebuild dataset/u,
  )
  await set('enable-history', { confirmHistory: true })
  assert.match(await overview(user), /nested.+Rebuild dataset/u)
  const projectId = (await nested('mem_admin', { action: 'bind' })).result.resolution.projectId
  await set('exclude', { projectId })
  assert.equal(await overview(user), first)
  const hub = open('.')
  assert.match(await overview(hub), /mono\/api.+Finish paging contract/u)
  assert.equal((await hub('mem_brief', { section: 'workspace', limit: 1 })).hasMore, true)
  await set('disable-history')
  assert.equal(await overview(hub), '')
  assert.deepEqual(
    (await readdir(root, { recursive: true })).filter((p) => p.endsWith('.obsidian-mem')),
    [],
  )
})

test('a workspace never trusts a name, its own cache, a stale note or a private area', async (t) => {
  const { open, root, vaultPath, home, dataRoot } = await workspace(t)
  const thesis = open('notes/thesis'),
    sources = open('notes/citations')
  await thesis('mem_log', { text: 'Validate theorem', section: 'hot' })
  const note = await sources('mem_write', { ...doc, title: 'Draft sources' })
  const notes = open('notes')
  assert.match(await overview(notes), /thesis.+Validate theorem/u)
  assert.match(await overview(notes), /citations.+Draft sources/u)
  await sources('mem_write', {
    ...doc,
    id: note.id,
    idempotencyKey: 'hide',
    title: 'Draft sources',
    memoryShare: 'private',
  })
  assert.doesNotMatch(await overview(notes), /citations|Draft sources/u)
  assert.equal(await overview(open('..')), '')
  const path = join(root, 'notes', 'thesis')
  await rename(path, join(home, 'old-folder'))
  await mkdir(path)
  assert.equal(await overview(notes), '')
  const files = await readdir(join(dataRoot, 'workspaces'), { recursive: true })
  for (const entry of files.filter((p) => p.endsWith('.json'))) {
    const cache = join(dataRoot, 'workspaces', entry)
    const raw = await readFile(cache, 'utf8')
    assert.equal(raw.includes(home), false)
    assert.ok(!raw.includes('Validate theorem') && !raw.includes(vaultPath))
    await writeFile(cache, JSON.stringify({ ...JSON.parse(raw), parts: ['..', 'old-folder'] }))
  }
  assert.equal(await overview(notes), '')
})

test('promoted methods recheck the current original, including explicit access, and deduplicate the original', async (t) => {
  const { open, set } = await workspace(t)
  const a = open('mono/api'),
    b = open('notes/thesis')
  const query = 'Mosaic color profile drift'
  const content = { type: 'gotcha', title: query, body: 'Check color balance in a neutral room.' }
  const note = await a('mem_write', content)
  const method = (await a('mem_admin', { action: 'promote', path: note.path })).result
  const find = async (opts) => (await b('mem_search', { query, ...opts })).hits
  assert.equal((await find())[0].path, method.path)
  await set('enable-history', { confirmHistory: true })
  assert.equal((await find()).length, 1)
  await a('mem_write', { ...content, id: note.id, memoryShare: 'private' })
  for (const scope of ['context', 'all', 'global']) {
    assert.deepEqual(await find({ scope }), [])
  }
  for (const view of ['full', 'excerpt']) {
    await assert.rejects(() => b('mem_read', { path: method.path, view }), {
      code: 'context-restricted',
    })
  }
})

test('the current directory takes a true tie and section checks come after permissions', async (t) => {
  const { open } = await workspace(t)
  const here = open('notes/thesis'),
    parent = open('notes'),
    other = open('notes/citations')
  const common = { title: 'Local sensor readings', type: 'doc', body: 'Choose a clean baseline.' }
  const root = await parent('mem_write', { ...common, memoryScope: 'subtree' })
  const local = await here('mem_write', common)
  const [first, second] = (await here('mem_search', { query: common.title })).hits
  assert.equal(first.id, local.id)
  assert.equal(second.id, root.id)
  const privateDoc = await here('mem_write', {
    ...common,
    memoryShare: 'private',
    body: '## Phase one\nDo not disclose.',
  })
  for (const section of ['Phase one', 'Absent']) {
    await assert.rejects(() => other('mem_read', { path: privateDoc.path, section }), {
      code: 'context-restricted',
    })
  }
})

test('a former standalone child inside a new Git repository remains addressable without redirecting writes', async (t) => {
  const { open, root, vaultPath, set } = await workspace(t)
  await set('disable')
  const old = open('notes/thesis')
  const before = await old('mem_admin', { action: 'bind', mode: 'local' })
  const original = before.result.resolution.projectId
  const saved = await old('mem_write', { ...doc, title: 'Earlier seminar notes' })
  const file = join(root, 'notes/thesis/.obsidian-mem')
  const pointer = await readFile(file)
  execFileSync('git', ['init', '-q', join(root, 'notes')])
  await set('enable')
  const child = open('notes/thesis')
  const show = async () =>
    (await child('mem_admin', { action: 'bind', mode: 'show' })).result.resolution
  const beforeWrite = await show()
  assert.equal(beforeWrite.kind, 'new-project')
  assert.equal(beforeWrite.area, 'thesis')
  assert.equal(beforeWrite.previousProjectId, original)
  const hits = await child('mem_search', {
    query: 'Earlier seminar notes',
    scope: 'all',
    projectId: original,
  })
  assert.equal(hits.hits[0].path, saved.path)
  const after = await child('mem_write', { ...doc, title: 'New material' })
  const status = await show()
  assert.equal(status.source, 'local-map')
  assert.equal(status.previousProjectId, original)
  assert.notEqual(status.projectId, original)
  assert.notEqual(after.path.split('/')[1], saved.path.split('/')[1])
  assert.equal(status.historyEnabled, false)
  assert.equal(status.excluded, false)
  await set('exclude', { projectId: original })
  assert.equal((await show()).previousProjectId, undefined)
  assert.deepEqual(await readFile(file), pointer)
  assert.equal((await readdir(join(vaultPath, 'Projects'))).length, 2)
})

test('a hot line citing an excluded project leaves the brief and the parent overview', async (t) => {
  const { user, open, set } = await workspace(t)
  const here = open('mono/api'),
    other = open('mono/nested')
  const saved = await other('mem_write', doc)
  const projectId = (await other('mem_admin', { action: 'bind' })).result.resolution.projectId
  const secret = 'Special name for hidden ticket'
  await here('mem_log', { section: 'hot', text: secret + ' [[' + saved.path + ']]' })
  assert.match((await here('mem_brief')).text, /Special name/)
  assert.match(await overview(user), /Special name/)
  await set('exclude', { projectId })
  assert.doesNotMatch((await here('mem_brief')).text, /Special name|nested/)
  assert.equal((await here('mem_brief', { section: 'hot' })).total, 0)
  assert.doesNotMatch(await overview(user), /Special name|nested/)
})

test('a private note with a missing area cannot reappear as an unscoped legacy note', async (t) => {
  const { user, open, vaultPath } = await workspace(t)
  const here = open('mono/api')
  const saved = await here('mem_write', { ...doc, memoryShare: 'private' })
  const path = join(vaultPath, saved.path)
  const bytes = await readFile(path, 'utf8')
  await writeFile(path, bytes.replace(/^mem_area:.*\n/mu, ''))
  await assert.rejects(() => user('mem_read', { path: saved.path }), { code: 'context-restricted' })
  assert.deepEqual((await user('mem_search', { query: doc.title, scope: 'all' })).hits, [])
})

test('a rejected sessionless log cannot register a repository', async (t) => {
  const { root, home, vaultPath, clients } = await workspace(t)
  const m = openMemory({
    home,
    dshHome: join(home, '.dsh'),
    cwd: join(root, 'mono/api'),
    vaultPath,
    raw: { enabled: true, autoCapture: false, autoCurate: false },
  })
  clients.push(m)
  await assert.rejects(() => m.services.log({ text: 'missing session' }), /needs a session/)
  assert.deepEqual(await readdir(vaultPath), [])
})

test('a tool must stay in the physical directory that existed before its first settings lookup', async (t) => {
  const { open, root, vaultPath } = await workspace(t)
  const { renameSync, mkdirSync } = await import('node:fs')
  for (const dir of ['notes/thesis', 'mono/api']) {
    const path = join(root, dir),
      call = open(dir)
    const pending = call('mem_write', doc)
    renameSync(path, path + '-previous')
    mkdirSync(path)
    await assert.rejects(pending, { code: 'context-changed' })
    assert.deepEqual(await readdir(vaultPath), [])
  }
})
