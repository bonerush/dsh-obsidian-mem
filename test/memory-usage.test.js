import assert from 'node:assert/strict'
import { test } from 'node:test'
import { appendFile, mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

import { updateMemoryPolicy } from '../lib/context-policy.js'
import { manageLearning } from '../lib/recall-learning.js'
import { executeMemoryTool } from '../lib/tool-registry.js'
import { callMemoryTool } from '../codex/server.mjs'
import { makeCurationWorld } from './curation-world.js'

async function fixture(t, unified = false) {
  const world = await makeCurationWorld(t, {
    config: {
      enabled: true,
      autoCapture: true,
      recallLearning: true,
      distill: { learnHabits: true },
    },
  })
  const { services, repo: cwd, home, dataRoot, vault: vaultRoot } = world
  const location = { cwd, home, dataRoot, vaultRoot }
  const exec = (id = 'test-agent', dir = cwd) => ({
    agent: { session: { header: { id, cwd: dir } } },
  })
  const call = (name, args, execution = exec()) =>
    executeMemoryTool(services, name, args, execution)
  const write = (changes = {}) =>
    call('mem_write', {
      type: 'decision',
      title: 'Deployments',
      body: 'Ship only after tests pass.',
      assertion: 'stated',
      status: 'accepted',
      ...changes,
    })
  const { path } = await write()
  if (unified) await updateMemoryPolicy({ home, dataRoot, vaultRoot, action: 'enable' })
  const read = (args = {}, execution) => call('mem_read', { path, ...args }, execution)
  const report = (used, execution) => call('mem_admin', { action: 'feedback', used }, execution)
  const inspect = (clear = false) => manageLearning({ ...location, clear })
  return { ...world, location, path, exec, call, write, read, report, inspect }
}

const feedback = (recorded) => ({ action: 'feedback', result: { recorded } })

const profile = '_meta/user.md'
for (const unified of [false, true]) {
  test(`only exact, visible profile bullets can be reported locally (unified=${unified})`, async (t) => {
    const { vault, read, report, inspect, config, dataRoot } = await fixture(t, unified)
    const path = join(vault, profile)
    assert.equal((await read({ path: profile })).useRefs, undefined)
    const text = [
      '# User preferences',
      '## Output',
      '- Explain the tradeoff first.',
      '<!-- - Example in a comment -->',
      '~~~md',
      '- Fictional preference.',
      '~~~',
      '- [[Unbalanced',
      '## Tools',
      '* Prefer the project runner.',
      'Free form text',
      '<!--',
      '- Example in a block comment',
      '-->',
      '',
    ].join('\n')
    await writeFile(path, text)
    const full = await read({ path: profile })
    assert.equal(full.useRef, undefined)
    assert.deepEqual(
      full.useRefs?.map((item) => item.line),
      [3, 10],
    )
    const page = await read({ path: profile, view: 'excerpt', fromLine: 10, maxLines: 1 })
    assert.deepEqual(
      page.useRefs?.map((item) => item.line),
      [10],
    )
    assert.ok(page.chars <= page.maxChars)
    assert.equal(page.chars, Array.from(JSON.stringify(page)).length)
    assert.equal((await inspect()).preferences, 0)
    assert.deepEqual(await report([page.useRefs[0].useRef, full.useRefs[1].useRef]), feedback(1))
    assert.deepEqual(await report([full.useRefs[0].useRef]), feedback(1))
    assert.equal((await inspect()).preferences, 2)
    assert.equal((await inspect()).versions, 0, 'profile rows do not evict rankable notes')
    assert.equal(await readFile(path, 'utf8'), text)
    const root = join(dataRoot, 'recall-learning')
    const log = await readFile(
      join(
        root,
        (await readdir(root)).find((f) => f.endsWith('.json')),
      ),
      'utf8',
    )
    assert.doesNotMatch(log, /tradeoff|runner|user\.md|useRef/u)
    const before = await read({ path: profile })
    await appendFile(path, '- New preference.\n')
    assert.deepEqual(await report([before.useRefs[0].useRef]), feedback(0))
    const fresh = await read({ path: profile })
    config.distill.learnHabits = false
    assert.deepEqual(await report([fresh.useRefs[0].useRef]), feedback(0))
    assert.equal((await read({ path: profile })).useRefs, undefined)
  })
}

test('a clipped or hidden profile line never receives a reference and a page issues at most eight', async (t) => {
  const { vault, read } = await fixture(t)
  const path = join(vault, profile)
  await writeFile(
    path,
    ['- ' + 'long '.repeat(600), ...Array.from({ length: 10 }, (_, i) => '- Preference ' + i)].join(
      '\n',
    ),
  )
  const excerpt = await read({ path: profile, view: 'excerpt', maxChars: 512 })
  assert.equal(excerpt.truncated, true)
  assert.equal(excerpt.useRefs, undefined)
  assert.equal((await read({ path: profile })).useRefs?.length, 8)
  const paged = await read({ path: profile, view: 'excerpt', fromLine: 10 })
  assert.deepEqual(
    paged.useRefs?.map((item) => item.line),
    [10, 11],
  )
  await writeFile(path, '---\nstatus: superseded\n---\n- Obsolete.\n')
  assert.equal((await read({ path: profile })).useRefs, undefined)
})

for (const unified of [false, true]) {
  test(`only explicit use in the reading session counts once (unified=${unified})`, async (t) => {
    const { read, report, inspect, exec } = await fixture(t, unified)
    const note = await read()
    assert.ok(note.useRef)
    const excerpt = await read({ view: 'excerpt' })
    assert.ok(excerpt.useRef)
    assert.notEqual(excerpt.useRef, note.useRef)
    assert.equal(excerpt.chars, [...JSON.stringify(excerpt)].length)
    assert.ok(excerpt.chars <= excerpt.maxChars)
    assert.equal((await inspect()).declarations, 0)
    assert.deepEqual(await report([note.useRef], exec('another')), feedback(0))
    assert.deepEqual(await report([note.useRef, note.useRef, excerpt.useRef]), feedback(1))
    assert.deepEqual(await report([note.useRef]), feedback(0))
    assert.deepEqual(await report([(await read()).useRef]), feedback(0))
    const counts = await inspect()
    assert.equal(counts.associations, 0)
    assert.equal(counts.declarations, 1)
    assert.equal(counts.decisions, 1)
  })
}

test('feedback rejects an invalid batch before recording and cannot supply identity or approval', async (t) => {
  const { read, report, call } = await fixture(t)
  const { useRef } = await read()
  for (const used of [
    undefined,
    [],
    [useRef, 1],
    ['wrong'],
    [useRef, 'x'.repeat(1000)],
    Array(9).fill(useRef),
  ]) {
    await assert.rejects(report(used), /used/)
  }
  for (const key of ['path', 'hash', 'sessionId', 'cwd', 'reason', 'operation', 'proposalId']) {
    await assert.rejects(
      call('mem_admin', { action: 'feedback', used: [useRef], [key]: 'spoof' }),
      /does not accept/,
    )
  }
  assert.deepEqual(await report(['z'.repeat(22)]), feedback(0))
  assert.deepEqual(await report([useRef]), feedback(1))
})

test('missing session, default MCP fallback and disabled capture leave reads intact and create no learning file', async (t) => {
  const { services, repo, config, dataRoot, path, read, exec } = await fixture(t)
  for (const execution of [{}, exec(''), exec('codex:mcp'), exec('test-agent', null)]) {
    assert.equal((await read({}, execution)).useRef, undefined)
  }
  const memory = { services, cwd: repo }
  assert.equal((await callMemoryTool(memory, 'mem_read', { path })).useRef, undefined)
  await assert.rejects(
    callMemoryTool(memory, 'mem_read', { path, sessionId: 'forged' }),
    /does not accept/,
  )
  const pooled = { ...memory, conversationId: 'last-session' }
  assert.equal((await callMemoryTool(pooled, 'mem_read', { path })).useRef, undefined)
  const explicit = await callMemoryTool(
    pooled,
    'mem_read',
    { path },
    { conversationId: 'live-session' },
  )
  assert.ok(explicit.useRef)
  config.autoCapture = false
  assert.equal((await read()).useRef, undefined)
  await assert.rejects(readdir(join(dataRoot, 'recall-learning')), { code: 'ENOENT' })
})

test('receipts cannot cross directories, content versions, clear or policy revocation', async (t) => {
  const { read, report, inspect, location, path, exec, repo, home, dataRoot, vault } =
    await fixture(t, true)
  const nested = join(repo, 'sub')
  await mkdir(nested)
  const note = await read()
  assert.ok(note.useRef)
  assert.deepEqual(await report([note.useRef], exec(undefined, nested)), feedback(0))
  await appendFile(join(location.vaultRoot, path), '\nNew requirements.\n')
  assert.deepEqual(await report([note.useRef]), feedback(0))
  const beforeClear = await read()
  assert.ok(beforeClear.useRef)
  assert.equal((await inspect(true)).cleared, true)
  assert.deepEqual(await report([beforeClear.useRef]), feedback(0))
  const beforeExclusion = await read()
  assert.ok(beforeExclusion.useRef)
  await updateMemoryPolicy({
    home,
    dataRoot,
    vaultRoot: vault,
    action: 'exclude',
    projectId: note.projectId,
  })
  assert.deepEqual(await report([beforeExclusion.useRef]), feedback(0))
  assert.equal((await read()).useRef, undefined)
})

test('a full excerpt retains its original text and JSON budget without a receipt', async (t) => {
  const { read, write } = await fixture(t)
  const { path } = await write({ body: 'Some text. '.repeat(300) })
  const args = { path, view: 'excerpt', maxChars: 512 }
  const plain = await read(args, {})
  assert.ok(plain.text)
  assert.deepEqual(await read(args), plain)
  assert.ok(plain.chars <= plain.maxChars)
})

test('stated preferences require habit learning and an active version', async (t) => {
  const { read, write, report, inspect, config } = await fixture(t)
  const preference = {
    type: 'convention',
    title: '习惯：简短回答',
    body: '用户明确要求回答简洁。',
    status: 'active',
  }
  for (const change of [{ assertion: 'inferred' }, { status: 'provisional' }]) {
    const { path } = await write({ ...preference, ...change })
    assert.equal((await read({ path })).useRef, undefined)
  }
  const { path } = await write(preference)
  const note = await read({ path })
  assert.ok(note.useRef)
  config.distill.learnHabits = false
  assert.deepEqual(await report([note.useRef]), feedback(0))
  assert.equal((await read({ path })).useRef, undefined)
  config.distill.learnHabits = true
  const convention = await write({
    type: 'convention',
    title: 'Repository testing policy',
    status: 'active',
  })
  const refs = [(await read({ path })).useRef, (await read({ path: convention.path })).useRef]
  assert.deepEqual(await report(refs), feedback(2))
  const counts = await inspect()
  assert.equal(counts.preferences, 1)
  assert.equal(counts.conventions, 1)
  assert.equal(counts.declarations, 2)
})

test('reporting rechecks host authority and a receipt is single-use even on concurrent calls', async (t) => {
  const { read, report, inspect, exec } = await fixture(t)
  for (const writeGuard of [
    async () => false,
    async () => {
      throw new Error('lost host')
    },
  ]) {
    assert.equal((await read({}, { ...exec(), writeGuard })).useRef, undefined)
  }
  const revoked = await read()
  let checks = 0
  const writeGuard = async () => ++checks === 1
  assert.deepEqual(await report([revoked.useRef], { ...exec(), writeGuard }), feedback(0))
  assert.ok(checks > 1)
  assert.equal((await inspect()).declarations, 0)
  const note = await read()
  const results = await Promise.all([report([note.useRef]), report([note.useRef])])
  assert.deepEqual(results.map(({ result }) => result.recorded).sort(), [0, 1])
})

test('the pending map expires receipts, evicts old reads and dies with the service', async () => {
  const { createUsageReceipts } = await import('../lib/usage-receipts.js')
  let now = 0
  const store = createUsageReceipts({
    config: { enabled: true, autoCapture: true, recallLearning: true },
    clock: () => new Date(now),
    prepareUsage: async () => ({ record: async (live) => live() }),
  })
  const session = { sessionId: 'agent', cwd: tmpdir(), key: 'owner', live: async () => true }
  const read = async () =>
    (await store.issue({ body: 'Version A', type: 'decision' }, session, null, async () => null))
      .useRef
  const report = async (ref) => (await store.report([ref], session)).recorded
  const expired = await read()
  now += 15 * 60_000
  assert.equal(await report(expired), 0)
  const first = await read()
  const second = await read()
  for (let i = 0; i < 127; i++) await read()
  assert.equal(await report(first), 0)
  assert.equal(await report(second), 1)
  const pending = await read()
  store.close()
  assert.equal(await report(pending), 0)
  assert.equal(await read(), undefined)
})

test('replacing a workspace at the same path cannot revive its pending receipts', async (t) => {
  const { rename } = await import('node:fs/promises')
  const { repo, read, report } = await fixture(t)
  const { useRef } = await read()
  assert.ok(useRef)
  const old = repo + '-old'
  await rename(repo, old)
  await mkdir(repo)
  for (const name of ['.git', '.obsidian-mem']) await rename(join(old, name), join(repo, name))
  assert.deepEqual(await report([useRef]), feedback(0))
})

test('a DSH opt-out invalidates pending and in-flight receipts beyond a later grant', async (t) => {
  const { read, report, exec, inspect } = await fixture(t)
  const { setUsageAllowed } = await import('../lib/usage-receipts.js')
  const execution = exec()
  const { session } = execution.agent
  const before = await read({}, execution)
  assert.ok(before.useRef)
  setUsageAllowed(session, false)
  assert.equal((await read({}, execution)).useRef, undefined)
  assert.deepEqual(await report([before.useRef], execution), feedback(0))
  setUsageAllowed(session, true)
  assert.deepEqual(await report([before.useRef], execution), feedback(0))
  assert.deepEqual(await report([before.useRef], exec()), feedback(0))
  const pending = await read({}, execution)
  assert.ok(pending.useRef)
  const writeGuard = async () => {
    setUsageAllowed(session, false)
    setUsageAllowed(session, true)
    return true
  }
  assert.deepEqual(await report([pending.useRef], { ...execution, writeGuard }), feedback(0))
  assert.equal((await inspect()).declarations, 0)
  const fresh = await read({}, execution)
  setUsageAllowed(session, true)
  assert.deepEqual(await report([fresh.useRef], execution), feedback(1))
})

test('a valid MCP read cannot authorize a refused turn or a different grant', async (t) => {
  const { repo, read, report, inspect } = await fixture(t)
  const usage = (epoch, allowed) => ({
    usage: { id: 'codex:real-id', cwd: repo, epoch, current: async () => allowed },
  })
  const { useRef } = await read({}, usage('original', true))
  assert.ok(useRef)
  assert.deepEqual(await report([useRef], usage('next', true)), feedback(0))
  assert.deepEqual(await report([useRef], usage('original', false)), feedback(0))
  assert.equal((await inspect()).declarations, 0)
})

test('an opt-out keeps direct search and read usable without recording graph activity', async (t) => {
  const { config, repo: cwd, dataRoot, home, path, exec, releaseBeforeCleanup } = await fixture(t)
  const { createMemoryServices } = await import('../lib/services.js')
  const { setUsageAllowed } = await import('../lib/usage-receipts.js')
  const activity = []
  const services = createMemoryServices({
    config,
    cwd,
    dataRoot,
    home,
    onAccess: (_id, _paths, kind) => activity.push(kind),
  })
  releaseBeforeCleanup(() => services.close())
  const execution = exec()
  const check = async (ctx) => {
    assert.ok((await services.search({ query: 'Deployments' }, undefined, ctx)).length)
    assert.ok((await services.read({ path }, undefined, ctx)).body)
  }
  setUsageAllowed(execution.agent.session, false)
  await check(execution)
  await check({ ...exec(), storageGuard: async () => false })
  assert.deepEqual(activity, [])
  setUsageAllowed(execution.agent.session, true)
  await check(execution)
  assert.deepEqual(activity, ['search', 'read'])
})

for (const unified of [false, true]) {
  test(`a DSH storage refusal also fences a pending proactive save (unified=${unified})`, async (t) => {
    const { call, exec } = await fixture(t, unified)
    const { setUsageAllowed } = await import('../lib/usage-receipts.js')
    const execution = exec()
    const { session } = execution.agent
    const fact = {
      type: 'decision',
      title: 'Test policy',
      body: 'Run all checks.',
      assertion: 'stated',
    }
    const save = (env) =>
      call('mem_write', { ...fact, idempotencyKey: 'agent:v1:test-policy' }, env)
    const skipped = (e) => e.code === 'agent-memory-skipped'
    setUsageAllowed(session, false)
    await assert.rejects(save(execution), skipped)
    assert.ok((await call('mem_write', { ...fact, title: 'User requested' }, execution)).id)
    setUsageAllowed(session, true)
    let checks = 0
    await assert.rejects(save({ ...execution, storageGuard: async () => ++checks < 2 }), skipped)
    assert.ok(checks >= 2)
    assert.ok((await save(execution)).id)
  })
}
