import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { validateConfig } from '../lib/config.js'
import { curationSource } from '../lib/capture.js'
import { createAutoCurationRunner } from '../lib/curation-runner.js'
import { runPendingJob } from '../lib/distill.js'
import { runToolFreeStream } from '../lib/llm-stream.js'
import { queueRootFor, readPendingJobs } from '../lib/pending.js'
import { rememberSessionRoute, resolveReviewRoute } from '../lib/route-state.js'
import { createMemoryServices } from '../lib/services.js'
import { makeCurationWorld } from './curation-world.js'

const active = { provider: 'conversation', model: 'current' }
const previous = { provider: 'old-provider', model: 'older' }
const manual = { provider: 'custom', model: 'chosen' }

function host(resolveModelInfo) {
  const calls = []
  return {
    calls,
    resolveModelInfo,
    async *stream(options) {
      calls.push(options)
      yield { type: 'text-delta', text: '{"items":[]}' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
}

function run(llm, distill = {}, job = {}, signal) {
  return runPendingJob(
    {
      jobId: 'job-a',
      sessionId: 'session',
      projectId: 'project',
      safeInput: 'test',
      allowedEvents: [],
      toSeq: 2,
      route: active,
      ...job,
    },
    { llm, config: { distill }, persistOutput: async () => {}, signal },
  )
}

const supported = (provider, id) => ({
  provider,
  id,
  reasoning: { efforts: [{ id: 'high' }, { id: 'low' }] },
})

test('distillation and habit curation request low only for the exact session model', async () => {
  const lookups = []
  const llm = host(async (provider, id, signal) => {
    lookups.push({ provider, model: id, signal })
    return supported(provider, id)
  })
  for (const origin of [undefined, 'habit-curation']) {
    await run(llm, {}, { origin })
    const call = llm.calls.at(-1)
    assert.equal(call.reasoningEffort, 'low')
    assert.equal(call.provider, active.provider)
    assert.equal(call.model, active.model)
    assert.deepEqual(lookups.at(-1), { ...active, signal: call.signal })
    assert.equal(lookups.at(-1).signal, call.signal)
  }
  assert.equal(lookups.length, 2)
})

test('a configured pair wins and the adapter resolver is queried on that route', async () => {
  const llm = host()
  llm.resolveModel = supported
  await run(llm, manual)
  const [call] = llm.calls
  assert.equal(call.provider, manual.provider)
  assert.equal(call.model, manual.model)
  assert.equal(call.reasoningEffort, 'low')
})

test('unknown, mismatched or unsupported models keep the original request shape', async () => {
  for (const resolve of [
    undefined,
    () => null,
    () => Promise.reject(new Error('no metadata')),
    () => supported('other', active.model),
    () => supported(active.provider, 'other'),
    (provider, id) => ({ provider, id, reasoning: { efforts: [{ id: 'high' }] } }),
  ]) {
    const llm = host(resolve)
    await run(llm)
    assert.equal(llm.calls.length, 1)
    assert.equal(Object.hasOwn(llm.calls[0], 'reasoningEffort'), false)
  }
})

test('the default is auto, and explicit efforts or inherit bypass model discovery', async () => {
  assert.equal(validateConfig({}).distill.reasoningEffort, 'auto')
  assert.throws(() => validateConfig({ distill: { reasoningEffort: 'guess' } }))
  let lookups = 0
  const llm = host(() => ++lookups)
  for (const reasoningEffort of ['inherit', 'low', 'medium', 'high']) {
    await run(llm, validateConfig({ distill: { reasoningEffort } }).distill)
    const call = llm.calls.at(-1)
    if (reasoningEffort === 'inherit') assert.equal(Object.hasOwn(call, 'reasoningEffort'), false)
    else assert.equal(call.reasoningEffort, reasoningEffort)
  }
  assert.equal(lookups, 0)
})

test('lookup shares the request deadline and cannot cause dispatch after timeout or cancellation', async (t) => {
  const keepAlive = setTimeout(() => {}, 2000)
  t.after(() => clearTimeout(keepAlive))
  const llm = host(() => new Promise(() => {}))
  await assert.rejects(run(llm, { timeoutMs: 30 }), { code: 'timeout' })
  const controller = new AbortController()
  const pending = run(llm, {}, {}, controller.signal)
  controller.abort()
  await assert.rejects(pending, { code: 'aborted' })
  assert.equal(llm.calls.length, 0)
})

test('curation passes the active route to habits and review, ahead of remembered project routes', async (t) => {
  const dataRoot = await mkdtemp(join(tmpdir(), 'session-routes-'))
  t.after(() => rm(dataRoot, { recursive: true, force: true }))
  const binding = { projectId: 'project' }
  const base = { dataRoot, ...binding }
  await rememberSessionRoute({ ...base, route: previous })
  assert.deepEqual(await resolveReviewRoute({ ...base, route: active }), {
    ...active,
    source: 'session',
  })
  assert.deepEqual(
    await resolveReviewRoute({ ...base, route: active, config: { distill: manual } }),
    { ...manual, source: 'config' },
  )
  assert.deepEqual(await resolveReviewRoute(base), { ...previous, source: 'remembered' })
  assert.equal(await resolveReviewRoute({ ...base, projectId: 'other' }), null)
  const passes = []
  const runner = createAutoCurationRunner({
    dataRoot,
    config: {},
    awaitReview: true,
    services: {
      curateForBinding: (_, options) => passes.push(options.route),
      autoReviewQueue: (_, options) => passes.push(options.route),
    },
  })
  await runner.curateDue(binding, { route: active })
  assert.deepEqual(passes, [active, active])
})

test('a missing model on an active session cannot select a remembered provider', async (t) => {
  const made = await makeCurationWorld(t)
  const base = { dataRoot: made.dataRoot, projectId: 'project' }
  await rememberSessionRoute({ ...base, route: previous })
  for (const requestContext of [
    () => ({ provider: 'incomplete' }),
    () => {
      throw new Error('unavailable')
    },
    undefined,
  ]) {
    const session = { header: { id: 'session', cwd: made.repo }, requestContext }
    const source = curationSource(() => session, made.config)
    assert.equal(await resolveReviewRoute({ ...base, route: source.route }), null)
    assert.deepEqual(
      await resolveReviewRoute({ ...base, route: source.route, config: { distill: manual } }),
      { ...manual, source: 'config' },
    )
  }
  const fresh = curationSource(() => null, made.config)
  assert.deepEqual(await resolveReviewRoute({ ...base, route: fresh.route }), {
    ...previous,
    source: 'remembered',
  })
})

test('native write and scan each snapshot their own model before asynchronous project work', async (t) => {
  const made = await makeCurationWorld(t)
  const hints = []
  const services = createMemoryServices({
    config: made.config,
    dataRoot: made.dataRoot,
    home: made.home,
    cwd: made.repo,
    onCurationHint: (_project, _paths, context) => hints.push(context.route),
    kickQueueWorker() {},
  })
  made.releaseBeforeCleanup(() => services.close())
  let current = active
  const session = {
    header: { cwd: made.repo, id: 'session' },
    requestContext: () => ({ ...current, extra: 'ignored' }),
  }
  const exec = { agent: { session } }
  const write = services.write(
    {
      type: 'convention',
      title: '学习方式',
      body: '每次都先阅读测试再讨论修改方案。',
      assertion: 'stated',
      status: 'active',
    },
    undefined,
    exec,
  )
  current = previous
  await write
  assert.deepEqual(hints, [active])
  const scan = services.admin({ action: 'curation', operation: 'scan' }, undefined, exec)
  current = active
  await scan
  const { jobs } = await readPendingJobs(queueRootFor(made.dataRoot))
  assert.equal(jobs.length, 1)
  assert.equal(jobs[0].origin, 'habit-curation')
  assert.deepEqual(jobs[0].route, previous)
})

test('direct model names keep spaces and invalid overrides never redirect', async () => {
  const named = { provider: 'private', model: 'Local Custom Model' }
  const config = validateConfig({ distill: named })
  assert.deepEqual(await resolveReviewRoute({ config, route: active }), {
    ...named,
    source: 'config',
  })
  assert.deepEqual(await resolveReviewRoute({ route: named }), { ...named, source: 'session' })
  for (const distill of [
    { provider: 'private', model: ' ' },
    { provider: 'x', model: 'bad\nname' },
    { provider: 'private' },
  ]) {
    assert.throws(() => validateConfig({ distill }), /distill.route/)
    assert.equal(await resolveReviewRoute({ config: { distill }, route: active }), null)
    const llm = host()
    assert.equal((await run(llm, distill)).reason, 'no-route')
    assert.equal(llm.calls.length, 0)
  }
})

test('dispatch guard shares timeout and cancellation even when it never settles', async (t) => {
  const llm = host(supported)
  const timeout = new Promise((resolve) => {
    const timer = setTimeout(resolve, 1000)
    t.after(() => clearTimeout(timer))
  })
  for (const code of ['timeout', 'aborted']) {
    const controller = new AbortController()
    const pending = runToolFreeStream({
      llm,
      route: active,
      signal: controller.signal,
      timeoutMs: 50,
      beforeDispatch: () => {
        if (code === 'aborted') controller.abort()
        return new Promise(() => {})
      },
    })
    await assert.rejects(Promise.race([pending, timeout]), { code })
    assert.equal(llm.calls.length, 0)
  }
})

test('a switched host releases an unused pointer created during legacy first-write binding', async (t) => {
  const made = await makeCurationWorld(t)
  const pointer = join(made.repo, '.obsidian-mem')
  const header = {
    id: 'one',
    get cwd() {
      return existsSync(pointer) ? made.root : made.repo
    },
  }
  const exec = { agent: { session: { header, requestContext: () => active } } }
  await assert.rejects(
    made.services.write({ type: 'doc', title: 'first', body: 'test' }, undefined, exec),
    { code: 'context-changed' },
  )
  assert.equal(existsSync(pointer), false)
})

for (const action of ['write', 'scan']) {
  test('legacy ' + action + ' rejects a session switch before handing off the model', async (t) => {
    const a = await makeCurationWorld(t)
    const b = await makeCurationWorld(t)
    const hints = []
    const services = createMemoryServices({
      config: a.config,
      dataRoot: a.dataRoot,
      home: a.home,
      cwd: a.repo,
      onCurationHint: (binding, _, context) => hints.push([binding.repoRoot, context.route]),
      kickQueueWorker() {},
    })
    a.releaseBeforeCleanup(() => services.close())
    const session = { header: { cwd: a.repo, id: 'one' }, requestContext: () => active }
    const exec = { agent: { session } }
    const item = {
      type: 'convention',
      title: 'Test policy',
      body: 'Always run tests.',
      assertion: 'stated',
      status: 'active',
    }
    for (const cwd of [b.repo, a.repo]) {
      session.header.cwd = cwd
      await a.services.write(item, undefined, exec)
    }
    for (const change of [{ cwd: b.repo }, { id: 'two' }]) {
      session.header = { cwd: a.repo, id: 'one' }
      const pending =
        action === 'write'
          ? services.write({ ...item, title: 'do not publish' }, undefined, exec)
          : services.admin({ action: 'curation', operation: 'scan' }, undefined, exec)
      Object.assign(session.header, change)
      await assert.rejects(pending, { code: 'context-changed' })
    }
    assert.deepEqual(hints, [])
    assert.equal((await readPendingJobs(queueRootFor(a.dataRoot))).jobs.length, 0)
  })
}
