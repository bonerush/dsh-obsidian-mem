import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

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

test('stale launcher options cannot select a second panel or relax its script policy', async (t) => {
  const { get, location } = await fixture(t, { html: '<main>atlas</main>', js: 'void 0' })
  assert.equal(location, '/')
  for (const path of ['/blood', '/blood.js']) {
    assert.equal((await get(path, { headers: {} })).status, 403)
    assert.equal((await get(path)).status, 404)
  }
  assert.doesNotMatch((await get('/')).headers.get('content-security-policy'), /wasm-unsafe-eval/u)
})

test('the offline sample uses the same graph, overview and filters as the V4 panel', async () => {
  const { demoPage } = await import('../experiments/blood-ui/open.mjs')
  const demo = demoPage()
  assert.match(demo, /default-src 'none'/u)
  assert.match(demo, /connect-src 'none'/u)
  assert.doesNotMatch(demo, /<script[^>]+src=|wasm-unsafe-eval|\/blood\.js/u)
  for (const part of [
    'obsidian-mem:graph',
    'area-spiral',
    'graph-control-section',
    'memory-heat.js',
    'graph-renderer.js',
    'Agent 主动记忆',
  ])
    assert.ok(demo.includes(part), part)
  assert.ok(demo.includes("getElementById('obsidian-mem-tab-graph')?.click()"))
  assert.equal(demo.includes(process.cwd()), false)
})
