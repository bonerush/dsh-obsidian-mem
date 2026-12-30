import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { copyFile, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { blood } from '../lib/blood.js'
import { TOOL_PARAMETERS, ADMIN_ACTION_PARAMETERS } from '../lib/tool-schema.js'

test('the shipped Blood module matches its source and requires no compiler at runtime', () => {
  const script = fileURLToPath(new URL('../scripts/build-blood.mjs', import.meta.url))
  execFileSync(process.execPath, [script, '--check'], { env: { PATH: '' } })
})

test('a missing, broken or incompatible engine gives an actionable installation error', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'memory-core-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, 'adapter.mjs')
  await copyFile(new URL('../lib/blood.js', import.meta.url), path)
  for (const [n, data] of [
    null,
    Buffer.from('invalid'),
    Buffer.from([0, 97, 115, 109, 1, 0, 0, 0]),
  ].entries()) {
    if (data) await writeFile(join(dir, 'blood.wasm'), data)
    await assert.rejects(
      () => import(pathToFileURL(path).href + '?revision=' + n),
      (error) => {
        assert.equal(error.code, 'memory-engine-unavailable')
        assert.match(error.message, /reinstall/iu)
        assert.match(error.message, /blood:build/u)
        assert.ok(!error.message.includes(dir))
        return true
      },
    )
  }
})

test('the Blood call plans exactly cover the public schemas and each maintenance action', () => {
  for (const [name, schema] of Object.entries(TOOL_PARAMETERS)) {
    const plan = blood('dispatch', { name, action: '', scoped: false, filtered: false })
    assert.equal(plan.service, name.slice(4))
    assert.deepEqual(
      plan.required,
      Object.keys(schema).filter((k) => schema[k].required),
    )
    if (name === 'mem_admin') continue
    assert.deepEqual(
      plan.optional,
      Object.keys(schema).filter((k) => !schema[k].required),
    )
  }
  assert.deepEqual(Object.keys(ADMIN_ACTION_PARAMETERS), TOOL_PARAMETERS.mem_admin.action.enum)
  for (const [action, keys] of Object.entries(ADMIN_ACTION_PARAMETERS)) {
    const plan = blood('dispatch', { name: 'mem_admin', action, scoped: false, filtered: false })
    assert.deepEqual([...plan.optional, ...plan.flags], keys)
  }
})

test('a failed or malformed calculation cannot contaminate subsequent tool calls', () => {
  assert.throws(() => blood('dispatch', {}), /Invalid Blood request/u)
  assert.throws(() => blood('unknown', {}), /Invalid Blood request/u)
  const call = { name: 'mem_search', action: '记忆'.repeat(100000), scoped: false, filtered: false }
  assert.equal(blood('dispatch', call).service, 'search')
  assert.equal(blood('dispatch', { ...call, name: 'mem_log', action: '' }).service, 'log')
})

test('Markdown crosses the Wasm boundary once on normal input and can retry a dense heading list', async (t) => {
  const frames = []
  const native = Object.getOwnPropertyDescriptor(WebAssembly.Instance.prototype, 'exports').get
  t.mock.getter(WebAssembly.Instance.prototype, 'exports', function () {
    const api = native.call(this)
    return {
      ...api,
      run_memory(...args) {
        const [name, n, ptr, len, , capacity] = args
        const op = Buffer.from(api.memory.buffer, name, n).toString('utf8')
        const data = Buffer.from(api.memory.buffer, ptr, len).toString('utf8')
        const result = api.run_memory(...args)
        frames.push({ op, data, capacity, result })
        return result
      },
    }
  })
  const { blood: invoke } = await import('../lib/blood.js?markdown-frame-test')
  const text = Array.from(
    { length: 20 },
    (_, i) =>
      '## 第 ' +
      i +
      ' 项\r\n\r\n' +
      'Text with quotes "x" and emoji 🎍. 暂时保持只读。\n'.repeat(10),
  ).join('\n')
  const parts = invoke('sections', text)
  assert.equal(parts.length, 20)
  assert.equal(parts[0].heading, '第 0 项')
  assert.equal(frames.length, 1)
  assert.equal(frames[0].op, 'sections_utf8')
  assert.equal(frames[0].data, text)
  assert(frames[0].capacity >= frames[0].result)
  for (const length of [65537, 262144, 262145]) {
    frames.length = 0
    const body = 'x'.repeat(length)
    assert.equal(invoke('sections', body)[0].text, body)
    assert.equal(frames[0].capacity, length + (length <= 262144 ? 65536 : 0))
  }
  frames.length = 0
  assert.equal(invoke('sections', '# x\n'.repeat(200)).length, 200)
  assert.equal(frames.length, 2)
  assert.equal(frames[1].capacity, frames[0].result)
  frames.length = 0
  const invalid = '## A\n\ud800'
  assert.equal(invoke('sections', invalid)[0].text, '## A\n\ufffd')
  assert.equal(frames[0].op, 'sections')
  assert.equal(frames[0].data, JSON.stringify(invalid))
  assert.equal(invoke('sections', '## B\nOK')[0].heading, 'B')
})

test('the packed Blood graph preserves directed order, identifier aliases and selection boundaries', async () => {
  const { graphOrder } = await import('../lib/blood.js')
  const keys = ['a', 'b', 'c', 'd']
  const links = [
    ['c', 'b'],
    ['c', 'a'],
    ['a', 'c'],
    ['b', 'b'],
    ['c', 'a'],
    ['d', 'x'],
  ].map(([source, target]) => ({ source, target }))
  assert.deepEqual(graphOrder(keys, links, 2), { nodes: [2, 0], edges: [1, 2] })
  assert.deepEqual(graphOrder(keys, links, null), { nodes: [2, 0, 1, 3], edges: [0, 1, 2] })
  assert.deepEqual(graphOrder(['b', 'b', 'c'], links.slice(0, 1), 9), {
    nodes: [0, 1, 2],
    edges: [0],
  })
  assert.deepEqual(graphOrder([], [], null), { nodes: [], edges: [] })
  assert.deepEqual(graphOrder(keys, links, 0), { nodes: [], edges: [] })
  assert.deepEqual(graphOrder(keys, [], null), { nodes: [0, 1, 2, 3], edges: [] })
  assert.throws(() => graphOrder(keys, links, -1), RangeError)
})
