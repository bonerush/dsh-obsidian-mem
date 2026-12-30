import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { gunzipSync } from 'node:zlib'

import { startPanel } from '../codex/panel.mjs'

async function fixture(t, bloodView) {
  const home = await mkdtemp(join(tmpdir(), 'mem-panel-blood-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const cwd = join(home, 'workspace')
  await mkdir(cwd)
  for (const key of ['DSH_HOME', 'CODEX_HOME', 'OBSIDIAN_MEM_VAULT']) {
    const previous = process.env[key]
    process.env[key] = join(home, key.toLowerCase())
    t.after(() => {
      if (previous === undefined) delete process.env[key]
      else process.env[key] = previous
    })
  }
  const server = await startPanel({ cwd, bloodView })
  t.after(() => server.close())
  const init = await fetch(server.url, { redirect: 'manual' })
  assert.equal(init.status, 303)
  const origin = new URL(server.url).origin
  const cookie = init.headers.get('set-cookie').split(';')[0]
  const get = (path, options = {}) => fetch(origin + path, { headers: { cookie }, ...options })
  return { get, location: init.headers.get('location') }
}

test('ordinary sessions keep the original panel and expose no experimental assets', async (t) => {
  const { get, location } = await fixture(t)
  assert.equal(location, '/')
  const page = await get('/')
  assert.match(await page.text(), /codex-panel\.js/u)
  assert.doesNotMatch(page.headers.get('content-security-policy'), /wasm-unsafe-eval/u)
  for (const path of ['/blood', '/blood.js']) assert.equal((await get(path)).status, 404)
})

test('the optional Blood view uses the same authenticated panel session and a separate CSP', async (t) => {
  const { get, location } = await fixture(t, { html: '<main>atlas</main>', js: 'void 0' })
  assert.equal(location, '/blood')
  for (const path of ['/blood', '/blood.js']) {
    assert.equal((await get(path, { headers: {} })).status, 403)
    assert.equal((await get(path, { method: 'POST' })).status, 404)
    assert.equal((await get(path + '?debug')).status, 404)
    const response = await get(path)
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('cache-control'), 'no-store')
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff')
    assert.equal(await response.text(), path === '/blood' ? '<main>atlas</main>' : 'void 0')
  }
  const csp = (await get('/blood')).headers.get('content-security-policy')
  assert.match(csp, /script-src 'self' 'wasm-unsafe-eval'/u)
  assert.match(csp, /frame-ancestors 'none'/u)
  assert.doesNotMatch(csp, /script-src[^;]*'unsafe-(?:inline|eval)'/u)
  const original = await get('/')
  assert.match(await original.text(), /codex-panel\.js/u)
  assert.doesNotMatch(original.headers.get('content-security-policy'), /wasm-unsafe-eval/u)
})

test('offline demo contains the compiled controls, has no network access and uses only sample data', async () => {
  const { demoPage, readView } = await import('../experiments/blood-ui/open.mjs')
  const demo = demoPage()
  const { html, js } = readView()
  assert.match(html, /<script defer src="\/blood\.js"><\/script>/u)
  assert.doesNotMatch(html, /data-demo\s*>/u)
  assert.match(demo, /<body data-demo>/u)
  assert.match(demo, /default-src 'none'/u)
  assert.doesNotMatch(demo, /<script[^>]+src=/u)
  const compressed = js.match(/["'](H4sI[0-9a-zA-Z+/=]{50000,})["']/u)?.[1]
  assert.ok(compressed, 'Load the compressed official controls without an extra network fetch')
  const bytes = gunzipSync(Buffer.from(compressed, 'base64'))
  const wasm = new WebAssembly.Module(bytes)
  assert.deepEqual(WebAssembly.Module.imports(wasm), [])
  const api = new WebAssembly.Instance(wasm).exports
  api.__wasm_call_ctors?.()
  const handle = api.open_surface(234, 190, 1, 0)
  assert.equal(api.read_surface_flags(handle), 3)
  assert.equal(api.close_surface(handle), 1)
  assert.ok(js.includes('Anomaly') && js.includes('Lucide'))
})

test('the graph only links visible nodes and filters without mixing up titles or directions', async () => {
  const { makeGraph, visibleGraph, neighbours } = await import('../experiments/blood-ui/notes.mjs')
  const graph = makeGraph({
    nodes: [
      { id: 'a', title: '同名', path: 'a.md', type: 'decision' },
      { id: 'b', title: '同名', path: 'b.md', type: 'doc' },
      { id: 'c', title: 'Cedar', path: 'c.md', type: 'doc', tags: ['编译'] },
      { id: 'a', title: 'duplicate', path: 'ignored.md', type: 'doc' },
    ],
    edges: [
      { source: 'a', target: 'b' },
      { source: 'b', target: 'a' },
      { source: 'a', target: 'b' },
      { source: 'a', target: 'none' },
      { source: 'c', target: 'c' },
    ],
  })
  assert.deepEqual(
    graph.nodes.map((x) => x.id),
    ['a', 'b', 'c'],
  )
  assert.equal(graph.edges.length, 1)
  assert.deepEqual(
    neighbours(graph, 'a').map((n) => n.id),
    ['b'],
  )
  assert.deepEqual(
    visibleGraph(graph, { query: 'cedAR' }).nodes.map((n) => n.id),
    ['c'],
  )
  assert.deepEqual(
    visibleGraph(graph, { query: '编译' }).nodes.map((n) => n.id),
    ['c'],
  )
  assert.equal(visibleGraph(graph, { kind: 'doc' }).edges.length, 0)
  assert.deepEqual(
    visibleGraph(graph, { focus: true, selected: 'a' }).nodes.map((n) => n.id),
    ['a', 'b'],
  )
  assert.equal(visibleGraph(graph, { query: 'absent', focus: true, selected: 'a' }).nodes.length, 0)
})

test('the viewer can render an empty project and uses a disjoint sample set', async () => {
  const { makeGraph, visibleGraph } = await import('../experiments/blood-ui/notes.mjs')
  const { sample } = await import('../experiments/blood-ui/demo.mjs')
  assert.equal(visibleGraph(makeGraph({ nodes: [], edges: [] }), {}).nodes.length, 0)
  const zh = makeGraph(sample(false)),
    en = makeGraph(sample(true))
  assert.deepEqual(
    zh.nodes.map((x) => x.id),
    en.nodes.map((x) => x.id),
  )
  assert.equal(zh.edges.length, en.edges.length)
  assert(zh.edges.length > zh.nodes.length)
  assert(zh.nodes.every((n) => n.snippet && n.path && n.title))
})

test('the optional browser bundle matches the checked-in sources and locked controls', async () => {
  const { viewReceipt } = await import('../experiments/blood-ui/receipt.mjs')
  const { readFile } = await import('node:fs/promises')
  const path = new URL('../experiments/blood-ui/', import.meta.url)
  const bytes = await readFile(new URL('view.bundle.gz', path))
  assert.deepEqual(
    viewReceipt(bytes),
    JSON.parse(await readFile(new URL('build.json', path), 'utf8')),
  )
})
