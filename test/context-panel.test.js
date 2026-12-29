import { strict as assert } from 'node:assert'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { startPanel } from '../codex/panel.mjs'
import { callMemoryTool, openMemory } from '../codex/server.mjs'
import { readMemoryPolicy, updateMemoryPolicy } from '../lib/context-policy.js'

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
  return { root, cwd, origin, options, set, api, ui, panel, request }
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
