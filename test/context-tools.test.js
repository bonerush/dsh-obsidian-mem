import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, mkdir, readdir, writeFile, rm, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openMemory, callMemoryTool } from '../codex/server.mjs'
import { updateMemoryPolicy } from '../lib/context-policy.js'
import { renderRegistryDocument } from '../lib/registry.js'

const projectId = 'bd6525d1-fcad-4376-8200-d1671cd85119'
const dir = 'Projects/alpha--bd6525d1'
const file = dir + '/Pitfalls/case.md'
const query = 'sqlite virtual table tokenizer failure'
const note = [
  '---',
  'id: got-fcf53e17-7981-4181-997d-7c47fa30cbe1',
  'type: gotcha',
  'title: ' + query,
  'project: ' + projectId,
  'status: active',
  '---',
  'Probe sqlite virtual table tokenizer failure before deploy.',
].join('\n')

async function setup(t) {
  const home = await mkdtemp(join(tmpdir(), 'mem-context-integration-'))
  const dshHome = join(home, '.dsh'),
    vaultPath = join(home, 'vault'),
    cwd = join(home, 'research', 'subject')
  await mkdir(cwd, { recursive: true })
  await mkdir(join(vaultPath, dir, 'Pitfalls'), { recursive: true })
  await mkdir(join(vaultPath, '_meta'))
  await mkdir(join(vaultPath, 'Methods'))
  await writeFile(
    join(vaultPath, '_meta/registry.md'),
    renderRegistryDocument([{ projectId, dir, displayName: 'alpha' }]),
  )
  await writeFile(join(vaultPath, file), note)
  await writeFile(
    join(vaultPath, 'Methods/check.md'),
    '---\ntype: method\nproject: null\nstatus: active\ntitle: release rehearsal procedure\n---\nBefore release rehearse the checklist.',
  )
  const m = openMemory({
    home,
    dshHome,
    cwd,
    vaultPath,
    raw: { enabled: true, autoCapture: false, autoCurate: false },
  })
  t.after(async () => {
    await m.services.close()
    await rm(home, { recursive: true, force: true })
  })
  const set = (action, opts) =>
    updateMemoryPolicy({ vaultRoot: vaultPath, dataRoot: m.dataRoot, home, action, ...opts })
  const call = (name, args) => callMemoryTool(m, name, args)
  const search = (scope, q = query) =>
    call('mem_search', { query: q, ...(scope ? { scope } : {}) }).then((r) => r.hits)
  return { set, call, search, cwd, vaultPath, m }
}

test('an unbound tool session notices one vault decision, explicit scopes and revocation', async (t) => {
  const { set, search, cwd, vaultPath } = await setup(t)
  await assert.rejects(() => search(), { code: 'project-unbound' })
  await set('enable')
  assert.deepEqual(await search(), [])
  assert.equal((await search(undefined, 'release rehearsal procedure'))[0].path, 'Methods/check.md')
  assert.equal((await search('all'))[0].path, file)
  await set('enable-history', { confirmHistory: true })
  assert.equal((await search())[0].path, file)
  const [hit] = await search('context')
  assert.ok(hit.scoreSignals.includes('context:reference'))
  await assert.rejects(() => search('project'), { code: 'project-unbound' })
  assert.deepEqual(await search('global'), [])
  await set('disable-history')
  assert.deepEqual(await search(), [])
  assert.deepEqual(await readdir(cwd), [])
  assert.equal(await readFile(join(vaultPath, file), 'utf8'), note)
  await set('disable')
  await assert.rejects(() => search(), { code: 'project-unbound' })
})

test('excluded history is not returned through all, excerpts, full text or the project list', async (t) => {
  const { set, call, search } = await setup(t)
  await set('enable')
  await set('enable-history', { confirmHistory: true })
  assert.equal((await search('all'))[0].path, file)
  await set('exclude', { projectId })
  assert.deepEqual(await search('all'), [])
  for (const view of ['excerpt', 'full'])
    await assert.rejects(() => call('mem_read', { path: file, view }), {
      code: 'context-restricted',
    })
  const result = await call('mem_admin', { action: 'projects' })
  assert.equal(JSON.stringify(result).includes(projectId), false)
  await set('include', { projectId })
  assert.match((await call('mem_read', { path: file, view: 'excerpt' })).text, /tokenizer/)
})

test('a warm manual search discovers newly written and edited Obsidian terms without searching for the old words first', async (t) => {
  const { set, search, vaultPath } = await setup(t)
  await set('enable')
  await set('enable-history', { confirmHistory: true })
  assert.equal((await search())[0].path, file)
  const fresh = 'cobalt focus shutter issue'
  await writeFile(join(vaultPath, file), note.replaceAll(query, fresh))
  assert.equal((await search(undefined, fresh))[0]?.path, file)
  const added = dir + '/Pitfalls/new.md'
  await writeFile(
    join(vaultPath, added),
    note.replaceAll(query, 'purple tonal response').replace('fcf53e17', 'fcf53e18'),
  )
  assert.equal((await search(undefined, 'purple tonal response'))[0]?.path, added)
})

test('cross-project recommendations reject stale and contradictory source metadata', async (t) => {
  const { set, search, vaultPath } = await setup(t)
  await set('enable')
  await set('enable-history', { confirmHistory: true })
  assert.equal((await search())[0].path, file)
  for (const field of [
    'superseded_by: got-31995842-ef14-4917-9857-2ff410275c07',
    'confidence: 1.5',
    'review_after: not-a-date',
    'review_after: 2027-02-30',
    'assertion: maybe',
  ]) {
    await writeFile(
      join(vaultPath, file),
      note.replace('status: active', 'status: active\n' + field),
    )
    assert.deepEqual(await search(), [], field)
  }
  await writeFile(join(vaultPath, file), note.replace(/^id: .+\n/mu, ''))
  assert.deepEqual(await search(), [])
  const folder = join(vaultPath, dir, 'Decisions')
  await mkdir(folder)
  await writeFile(join(folder, 'bad.md'), note)
  assert.deepEqual(await search(), [])
})

test('a full metadata projection cannot disclose excluded source names', async (t) => {
  const { set, call, vaultPath } = await setup(t)
  await set('enable')
  await set('exclude', { projectId })
  const path = 'Methods/check.md'
  const full = join(vaultPath, path)
  await writeFile(
    full,
    (await readFile(full, 'utf8')).replace(
      'project: null',
      'project: null\norigin: "[[' + file + ']]"',
    ),
  )
  await assert.rejects(() => call('mem_read', { path }), { code: 'context-restricted' })
})

test('automatic lookups follow fresh Obsidian edits and additions in a warm service', async (t) => {
  const { set, m, vaultPath } = await setup(t)
  await set('enable')
  await set('enable-history', { confirmHistory: true })
  const lookup = async (q) =>
    (await m.services.search({ query: q, automaticRecall: true })).map((h) => h.path)
  assert.deepEqual(await lookup(query), [file])
  const fresh = 'violet ceramic painting'
  await writeFile(join(vaultPath, file), note.replaceAll(query, fresh))
  assert.deepEqual(await lookup(fresh), [file])
  const added = dir + '/Pitfalls/new.md'
  await writeFile(
    join(vaultPath, added),
    note.replaceAll(query, 'sanctuary melody dataset').replace('fcf53e17', 'fcf53e18'),
  )
  assert.deepEqual(await lookup('sanctuary melody dataset'), [added])
})
test('masked origin metadata is honored by every retrieval mode before ranking', async (t) => {
  const { set, search, m, vaultPath } = await setup(t)
  await set('enable')
  await set('exclude', { projectId })
  const source = join(vaultPath, 'Methods/check.md')
  await writeFile(
    source,
    (await readFile(source, 'utf8')).replace(
      'project: null',
      'project: null\norigin: "[[' + file + ']]"',
    ),
  )
  const q = 'release rehearsal procedure'
  for (const scope of ['context', 'global', 'all']) assert.deepEqual(await search(scope, q), [])
  assert.deepEqual(await m.services.search({ query: q, automaticRecall: true }), [])
})

test('local preference groups survive opening a personal area and stay subject to exclusions', async (t) => {
  const { set, call, vaultPath } = await setup(t)
  await set('enable')
  const path = join(vaultPath, '_meta/user.md')
  const body =
    '## Writing style\n- Reply in short Chinese paragraphs\n<!-- - Do not include samples -->\n'
  await writeFile(path, body)
  const brief = await call('mem_brief', {})
  assert.match(brief.text, /Reply in short Chinese paragraphs/u)
  assert.doesNotMatch(brief.text, /include samples/u)
  const get = () => call('mem_brief', { section: 'preferences' })
  assert.equal((await get()).total, 2)
  await set('exclude', { projectId })
  await writeFile(path, body + '\n- Do not surface [[' + file + ']]\n')
  assert.equal((await get()).total, 0)
})

test('MCP descriptions explain the omission default and never prescribe routine binding', async () => {
  const { listTools } = await import('../codex/server.mjs')
  const tools = new Map(listTools().map((t) => [t.name, t.description]))
  assert.match(tools.get('mem_search'), /omit scope/iu)
  assert.match(tools.get('mem_brief'), /workspace/u)
  assert.match(tools.get('mem_admin'), /unified/iu)
  assert.match(tools.get('mem_write'), /pointer/iu)
})
