// Isolated end-to-end service costs with synthetic Markdown. No network or live plugin.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, mkdir, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openMemory, callMemoryTool } from '../codex/server.mjs'
import { updateMemoryPolicy } from '../lib/context-policy.js'
import { isBenchmarkMain } from './bench-identity.mjs'

const quantile = (xs, p) =>
  Number([...xs].sort((a, b) => a - b)[Math.ceil(xs.length * p) - 1].toFixed(2))
const stats = (xs) => ({ n: xs.length, p50: quantile(xs, 0.5), p95: quantile(xs, 0.95) })
const query = 'vermilion fluorite checkpoint'
const generated = (i) =>
  '---\nid: method-' +
  i +
  '\ntype: method\nstatus: active\nproject: null\ntitle: Reference ' +
  i +
  '\n---\n' +
  'neutral control group ' +
  i +
  ' 这是一份合成笔记，用来测量检索成本。'.repeat(6) +
  '\n'

/** Retain one MCP runtime across all calls in each round. */
export async function runScale(count, n = 24) {
  assert(Number.isSafeInteger(count) && count >= 1 && count <= 10000)
  assert(Number.isSafeInteger(n) && n >= 2 && n <= 100)
  const home = await realpath(await mkdtemp(join(tmpdir(), 'mem-scale-')))
  const dshHome = join(home, 'dsh'),
    vaultPath = join(home, 'vault'),
    cwd = join(home, 'workspace', 'api')
  const options = {
    home,
    dshHome,
    vaultPath,
    cwd,
    raw: { enabled: true, autoCapture: false, autoCurate: false, indexBackend: 'sqlite' },
  }
  const folder = join(vaultPath, 'Methods')
  let m
  try {
    await mkdir(folder, { recursive: true })
    await mkdir(cwd, { recursive: true })
    execFileSync('git', ['init', '-q'], {
      cwd,
      env: { ...process.env, HOME: home, GIT_CONFIG_NOSYSTEM: '1' },
    })
    m = openMemory(options)
    const policy = { home, dataRoot: m.dataRoot, vaultRoot: vaultPath }
    await updateMemoryPolicy({ ...policy, action: 'enable' })
    await updateMemoryPolicy({ ...policy, action: 'enable-history', confirmHistory: true })
    const note = await callMemoryTool(m, 'mem_write', {
      type: 'doc',
      title: query,
      body: 'Check the next revision.',
    })
    for (let i = 0; i < count; i += 48) {
      const batch = Array.from({ length: Math.min(48, count - i) }, (_, j) => j + i)
      await Promise.all(
        batch.map((k) => writeFile(join(folder, k + '.md'), generated(k), { flag: 'wx' })),
      )
    }
    const manual = async () =>
      assert.equal((await callMemoryTool(m, 'mem_search', { query })).hits[0].path, note.path)
    const automatic = async () =>
      assert.equal((await m.services.search({ query, automaticRecall: true }))[0].path, note.path)
    const selection = async () =>
      assert.equal((await m.services.selectionFor(cwd)).context.kind, 'project')
    const samples = { manual: [], automatic: [], selection: [] }
    const time = async (f) => {
      const t = performance.now()
      await f()
      return performance.now() - t
    }
    const coldMs = await time(manual)
    for (let i = 0; i < n; i++) {
      const actions = Object.entries({ manual, automatic, selection })
      for (let j = 0; j < actions.length; j++) {
        const [name, f] = actions[(i + j) % actions.length]
        samples[name].push(await time(f))
      }
    }
    const update = 'hydraulic pallet alignment'
    const t = performance.now()
    await writeFile(join(folder, '0.md'), generated(0).replace('Reference 0', update))
    const result = await m.services.search({ query: update, automaticRecall: true })
    const updateMs = performance.now() - t
    assert.equal(result[0]?.path, 'Methods/0.md')
    await m.services.close()
    const reopenMs = await time(async () => {
      m = openMemory(options)
      await manual()
    })
    const changes = (await readdir(cwd)).filter((p) => p !== '.git')
    assert.deepEqual(changes, [])
    return {
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      count,
      coldMs: +coldMs.toFixed(2),
      updateMs: +updateMs.toFixed(2),
      reopenMs: +reopenMs.toFixed(2),
      ...Object.fromEntries(Object.entries(samples).map(([k, v]) => [k, stats(v)])),
    }
  } finally {
    await m?.services.close()
    await rm(home, { recursive: true, force: true, maxRetries: 3 })
  }
}

if (isBenchmarkMain(import.meta)) {
  const sizes = process.argv.slice(2).map(Number)
  for (const size of sizes.length ? sizes : [250, 2500, 5000])
    console.log(JSON.stringify(await runScale(size)))
}
