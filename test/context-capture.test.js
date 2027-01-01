import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { promisify } from 'node:util'
import { Context } from '@deepseek-ai/cordis'

import { openMemory, saveSettings } from '../codex/runtime.mjs'
import { saveHooks } from '../codex/settings.mjs'
import { captureStop } from '../codex/stop.mjs'
import { createCapture, createQueueWorker, enqueueTurn, processQueue } from '../lib/capture.js'
import { resolveCaptureBinding } from '../lib/context-capture.js'
import { resolveMemoryContext } from '../lib/context-identity.js'
import { updateMemoryPolicy } from '../lib/context-policy.js'
import { distillCandidates } from '../lib/distill.js'
import { parseNote } from '../lib/frontmatter.js'
import { runGit } from '../lib/git.js'
import { registerHooks } from '../lib/hooks.js'
import { applyCandidate } from '../lib/memory.js'
import { resolveDataRoot } from '../lib/paths.js'
import { jobFileName, loadPending, markJob, readResultReceipts } from '../lib/pending.js'
import { readRegistry } from '../lib/registry.js'
import { bootstrapVault, resolveBinding } from '../lib/vault.js'
import { registerTreeCleanup } from './platform-capabilities.js'

const route = { provider: 'fixture', model: 'fixture' }

function turn(cwd, id = 'main') {
  const events = []
  const session = { header: { id, cwd }, events, requestContext: () => route }
  const append = (text, reply) => {
    const seq = events.length
    const data = { turn: seq + 1 }
    const end = { seq: seq + 2, type: 'turn/end', data: { ...data, reason: 'completed' } }
    events.push(
      { seq, type: 'turn/start', data },
      {
        seq: seq + 1,
        type: 'user/message',
        data: { source: { kind: 'user' }, content: [{ type: 'text', text }] },
      },
      end,
    )
    if (reply !== undefined) {
      events.splice(-1, 0, {
        seq: end.seq++,
        type: 'assistant/message',
        data: { ...data, message: { content: [{ type: 'text', text: reply }] } },
      })
    }
    return end
  }
  return { session, append }
}

function answer(seq, patch = {}) {
  return {
    items: [
      {
        type: 'decision',
        title: 'Publish after tests',
        body: 'Run the test suite before publishing.',
        status: 'accepted',
        assertion: 'stated',
        confidence: 0.95,
        tags: [],
        supersedesId: null,
        evidenceSeqs: [seq],
        ...patch,
      },
    ],
  }
}

function model(reply) {
  return {
    async *stream({ messages }) {
      const text = messages[0].content[0].text
      const seq = Number(/user \(seq (\d+)\)/u.exec(text)[1])
      yield { type: 'text-delta', text: JSON.stringify(await reply(seq, text)) }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
}

async function fixture(t) {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'mem-context-capture-')))
  const dir = async (name) => {
    const path = join(home, name)
    await mkdir(path, { recursive: true })
    return path
  }
  const vaultRoot = await dir('vault')
  const env = {
    HOME: home,
    USERPROFILE: home,
    DSH_HOME: await dir('dsh'),
    CODEX_HOME: await dir('codex'),
    OBSIDIAN_MEM_VAULT: vaultRoot,
  }
  const previous = Object.entries(env).map(([name]) => [name, process.env[name]])
  Object.assign(process.env, env)
  const cleanup = registerTreeCleanup(t, home)
  t.after(() => {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  })
  const dataRoot = resolveDataRoot()
  const scope = { home, vaultRoot, dataRoot }
  const config = { vaultPath: vaultRoot, enabled: true, autoCapture: true, captureIdleMs: 0 }
  const queueRoot = join(dataRoot, 'pending')
  const jobs = () => loadPending(queueRoot)
  const policy = (action, options) => updateMemoryPolicy({ ...scope, action, ...options })
  const context = (cwd, forWrite = false) => resolveMemoryContext({ ...scope, cwd, forWrite })
  const legacy = async (cwd) => {
    const binding = await resolveBinding({ ...scope, cwd, mode: 'local' })
    await bootstrapVault(binding, scope)
    return binding
  }
  const show = (cwd) => resolveBinding({ ...scope, cwd, mode: 'show' })
  const capture = (options = {}) =>
    createCapture({
      config: { ...config, captureIdleMs: 90000 },
      queueRoot,
      resolveBinding: show,
      resolveCaptureBinding: (cwd, details) =>
        resolveCaptureBinding({ ...scope, ...details, cwd, resolveBinding: show }),
      ...options,
    })
  const save = async (cwd, id, text = 'Run tests before publishing.') => {
    const { session, append } = turn(cwd, id)
    const app = capture()
    app.sessionEvent(session, append(text))
    await app.settle()
    return app.knownJobs().find((job) => job.sessionId === session.header.id)
  }
  const drain = (reply = (seq) => answer(seq), options) =>
    processQueue({
      ...scope,
      queueRoot,
      config,
      llm: model(reply),
      ...options,
    })
  return {
    ...scope,
    config,
    queueRoot,
    jobs,
    dir,
    policy,
    context,
    legacy,
    capture,
    save,
    drain,
    cleanup,
  }
}

test('existing pointers retain capture, history alone grants no new capture', async (t) => {
  const w = await fixture(t)
  const root = await w.dir('repo')
  await runGit(root, ['init', '-q'])
  const binding = await w.legacy(root)
  await w.policy('enable')
  await w.policy('enable-history', { confirmHistory: true })
  const job = await w.save(root, 'permitted')
  assert.equal(job?.projectId, binding.projectId)
  assert.equal(job.areaId, (await w.context(root)).areaId)
  const plain = await w.dir('plain')
  const repo = await w.dir('fresh')
  await runGit(repo, ['init', '-q'])
  await w.save(plain, 'plain')
  await w.save(repo, 'unregistered')
  assert.equal((await w.context(repo)).reservedProjectId, undefined)
  await w.context(repo, true)
  await w.save(repo, 'already-written')
  assert.deepEqual(
    (await w.jobs()).map((j) => j.sessionId),
    ['permitted'],
  )
  assert.equal(existsSync(join(repo, '.obsidian-mem')), false)
})

test('DSH snapshots cwd at turn end, isolates A/B/A turns, and never assigns old flushes a new target', async (t) => {
  const w = await fixture(t)
  const a = await w.dir('repo/api')
  const b = await w.dir('repo/web')
  await w.legacy(join(w.home, 'repo'))
  await w.policy('enable')
  const app = w.capture()
  const { session, append } = turn(a)
  for (const [cwd, message] of [
    [a, 'first-only'],
    [b, 'second-only'],
    [a, 'third-only'],
  ]) {
    session.header.cwd = cwd
    const event = append(message)
    app.sessionEvent(session, event)
    app.sessionEvent(session, event)
  }
  session.header.cwd = b
  await app.settle()
  const [left, right] = await Promise.all([w.context(a), w.context(b)])
  const jobs = (await w.jobs()).sort((x, y) => x.fromSeq - y.fromSeq)
  assert.deepEqual(
    jobs.map((job) => job.areaId),
    [left.areaId, right.areaId, left.areaId],
  )
  for (const job of jobs) {
    assert.equal(job.schema, 2)
    assert.equal(job.safeInput.match(/-only/g).length, 1)
    assert.ok(!jobFileName(job.jobId).endsWith('.json'), 'v1 workers only scan *.json')
    assert.equal(JSON.stringify(job).includes(w.home), false)
  }
  append('no historical target')
  await w.capture().flush(session)
  assert.equal((await w.jobs()).length, 3)
  const applied = []
  const result = await w.drain(undefined, {
    resolveBinding: () => {
      throw new Error('worker cwd must be ignored')
    },
    writeMemory: async (binding, job, item) =>
      applied.push([job.fromSeq, binding.areaId, item.idempotencyKey]),
  })
  assert.equal(result.completed, 3)
  assert.deepEqual(
    applied.sort(),
    jobs.map((job) => [job.fromSeq, job.areaId, job.areaId + ':main:' + job.toSeq + ':0']),
  )
})

test('new folders require a verified directory, redact path text, and write only the original Library area', async (t) => {
  const w = await fixture(t)
  const cwd = await w.dir('work/thesis')
  await w.policy('enable')
  await w.policy('enable-capture')
  for (const [id, path] of [
    ['home', w.home],
    ['uncertain', undefined],
    ['download', await w.dir('Downloads/other')],
    ['tmp', tmpdir()],
  ]) {
    await w.save(path, id)
  }
  assert.deepEqual(await w.jobs(), [])
  const job = await w.save(cwd, 'personal', 'Run tests in ' + cwd + ' before publishing.')
  assert.equal(job?.target?.kind, 'library')
  assert.equal(job.projectId, null)
  assert.equal(job.areaId, (await w.context(cwd)).areaId)
  assert.equal(JSON.stringify(job).includes(w.home), false)
  assert.deepEqual(await readdir(w.vaultRoot), [])
  const calls = []
  const result = await w.drain((seq, input) => {
    calls.push(input)
    return answer(seq, { confidence: 0.25 })
  })
  assert.equal(result.completed, 1, JSON.stringify(result))
  assert.equal(calls.length, 1)
  assert.equal(calls[0].includes(w.home), false)
  const folder = join(w.vaultRoot, 'Library', 'Inbox')
  const [file] = await readdir(folder)
  const data = parseNote(await readFile(join(folder, file))).data
  assert.equal(data.project, null)
  assert.equal(data.mem_area, job.areaId)
  assert.equal((await readResultReceipts(w.queueRoot, job)).length, 1)
  assert.equal((await readRegistry(w.vaultRoot)).rows.length, 0)
  assert.deepEqual(await w.jobs(), [])
})

test('revocation, a replaced directory and changed vault stop a queued turn before model egress', async (t) => {
  const w = await fixture(t)
  const cwd = await w.dir('paper')
  await w.policy('enable')
  await w.policy('enable-capture')
  const job = await w.save(cwd)
  assert.ok(job)
  const mutated = await markJob(
    job.jobId,
    {
      projectId: 'invalid',
      areaId: null,
      target: null,
      schema: 1,
    },
    { queueRoot: w.queueRoot },
  )
  assert.deepEqual(mutated.target, job.target)
  assert.equal(mutated.areaId, job.areaId)
  assert.equal(mutated.schema, 2)
  let calls = 0
  const check = async (options) => {
    const result = await w.drain(() => {
      calls += 1
      return { items: [] }
    }, options)
    assert.equal(calls, 0)
    assert.equal(result.deferred, 1)
    assert.equal(result.nextDueAt, null)
    assert.equal((await w.jobs())[0].attempts, 0)
  }
  await check({ config: { ...w.config, autoCapture: false } })
  await check({ config: { ...w.config, vaultPath: await w.dir('elsewhere') } })
  const old = join(w.home, 'old')
  await rename(cwd, old)
  await mkdir(cwd)
  await check()
  await rm(cwd, { recursive: true })
  await rename(old, cwd)
  await w.policy('disable-capture')
  await check()
})

test('the distiller accepts a v2 Library job only with its complete scoped identity', async (t) => {
  const w = await fixture(t)
  await w.policy('enable')
  await w.policy('enable-capture')
  const job = await w.save(await w.dir('paper'))
  assert.ok(job)
  const raw = JSON.stringify(answer(1))
  for (const patch of [
    { schema: 1 },
    { areaId: undefined },
    { areaId: 'not-a-uuid' },
    { projectId: undefined },
    { target: undefined },
    { target: { ...job.target, kind: 'project' } },
    { target: { ...job.target, source: 'git' } },
    { target: { ...job.target, atRoot: true } },
    { target: { ...job.target, locator: undefined } },
  ]) {
    assert.throws(() => distillCandidates(raw, { ...job, ...patch }), { code: 'job-invalid' })
  }
  assert.equal(distillCandidates(raw, job).items.length, 1)
  const foreign = JSON.stringify(answer(1, { supersedesId: 'Projects/demo--12345678/note.md' }))
  assert.equal(distillCandidates(foreign, job).refused[0].reason, 'foreign-target')
  const dry = await w.drain(undefined, { config: { ...w.config, distill: { dryRun: true } } })
  assert.equal(dry.completed, 1)
  assert.equal((await readResultReceipts(w.queueRoot, job))[0].result, 'dry-run')
  assert.deepEqual(await readdir(w.vaultRoot), [])
})

test('an unregistered pointer or an MCP-shaped binding cannot authorize capture', async (t) => {
  const w = await fixture(t)
  const cwd = await w.dir('orphan')
  await resolveBinding({ ...w, cwd, mode: 'local' })
  await w.policy('enable')
  await w.policy('enable-capture')
  assert.equal(await w.save(cwd, 'orphan'), undefined)
  const { session, append } = turn(cwd, 'manual')
  const context = await w.context(cwd)
  const binding = { ...context.binding, areaId: context.areaId }
  assert.equal(
    await enqueueTurn({
      session,
      event: append('Do not capture.'),
      binding,
      queueRoot: w.queueRoot,
      config: w.config,
    }),
    null,
  )
  assert.deepEqual(await w.jobs(), [])
  assert.deepEqual(await readdir(w.vaultRoot), [])
})

test('capture freezes the session and model route at notification time', async (t) => {
  const w = await fixture(t)
  await w.policy('enable')
  await w.policy('enable-capture')
  const { session, append } = turn(await w.dir('paper'), 'original')
  const app = w.capture()
  app.sessionEvent(session, append('The original request.'))
  session.header.id = 'another'
  session.events[1].data.content[0].text = 'MUTATED_PRIVATE_TEXT'
  session.requestContext = () => ({ provider: 'other', model: 'other' })
  await app.settle()
  const [job] = await w.jobs()
  assert.equal(job.sessionId, 'original')
  assert.deepEqual(job.route, route)
  assert.ok(job.safeInput.includes('The original request.'))
  assert.ok(!job.safeInput.includes('MUTATED_PRIVATE_TEXT'))
})

test('missing starts and delegated turns cannot leak the preceding scope into a new job', async (t) => {
  const w = await fixture(t)
  await w.policy('enable')
  await w.policy('enable-capture')
  const { session, append } = turn(await w.dir('api'))
  append('Private first request.')
  session.header.cwd = await w.dir('web')
  const end = { seq: 3, type: 'turn/end', data: { turn: 2, reason: 'completed' } }
  session.events.push(end)
  const app = w.capture()
  app.sessionEvent(session, end)
  await app.settle()
  assert.deepEqual(await w.jobs(), [])
  session.header.delegationDepth = 1
  app.sessionEvent(session, append('Delegated request.'))
  await app.settle()
  assert.deepEqual(await w.jobs(), [])
})

test('a v2 crash after applying replays the receipt without re-distilling, then removes its private locator', async (t) => {
  const w = await fixture(t)
  await w.policy('enable')
  await w.policy('enable-capture')
  const cwd = await w.dir('paper')
  const job = await w.save(cwd)
  const locator = join(
    w.dataRoot,
    'contexts',
    job.target.vaultHash,
    'captures',
    job.target.locator + '.json',
  )
  if (process.getuid) assert.equal((await stat(locator)).mode & 0o777, 0o600)
  const warnings = []
  let calls = 0
  const respond = (seq) => {
    calls += 1
    return answer(seq, { supersedesId: 'dec-e8bd483b-752b-42e4-aa24-4882cbed2c16' })
  }
  const result = await w.drain(respond, {
    retryBackoffMs: 0,
    warn: (message) => warnings.push(message),
    afterApply() {
      throw new Error('Simulated interruption at ' + cwd)
    },
  })
  assert.equal(result.results[0].reason, 'Error')
  const key = (await w.jobs())[0].output.items[0].idempotencyKey
  assert.equal(key, job.areaId + ':main:2:0')
  assert.ok(!JSON.stringify(await w.jobs()).includes(w.home))
  assert.ok(!JSON.stringify(warnings).includes(w.home))
  assert.equal((await w.drain(respond)).completed, 1)
  assert.equal(calls, 1)
  assert.equal((await readdir(join(w.vaultRoot, 'Library', 'Inbox'))).length, 1)
  const [receipt] = await readResultReceipts(w.queueRoot, job)
  assert.equal(receipt.items[0].idempotencyKey, key)
  assert.equal(existsSync(locator), false)
})

test('a v2 permission change between planning and transaction lock blocks the write', async (t) => {
  const w = await fixture(t)
  await w.policy('enable')
  await w.policy('enable-capture')
  await w.save(await w.dir('paper'))
  const result = await w.drain(undefined, {
    writeMemory: async (...args) => {
      await w.policy('disable')
      return applyCandidate(...args)
    },
  })
  assert.equal(result.deferred, 1)
  assert.equal((await w.jobs())[0].attempts, 0)
  assert.equal(existsSync(join(w.vaultRoot, 'Library')), false)
})

test('a missing, redirected or non-private locator prevents egress and does not start a retry loop', async (t) => {
  const w = await fixture(t)
  await w.policy('enable')
  await w.policy('enable-capture')
  const cwd = await w.dir('paper')
  const job = await w.save(cwd)
  const folder = join(w.dataRoot, 'contexts', job.target.vaultHash, 'captures')
  const path = join(folder, job.target.locator + '.json')
  const record = JSON.parse(await readFile(path, 'utf8'))
  const replies = []
  const check = async (options) => {
    const r = await w.drain((seq) => {
      replies.push(seq)
      return answer(seq)
    }, options)
    assert.equal(r.deferred, 1)
    assert.equal(r.nextDueAt, null)
    assert.equal((await w.jobs())[0].attempts, 0)
    assert.deepEqual(replies, [])
  }
  if (process.getuid) {
    await chmod(folder, 0o755)
    await check()
    await chmod(folder, 0o700)
  }
  await writeFile(path, JSON.stringify({ ...record, cwd: await w.dir('other') }))
  await check()
  await rm(path)
  await check({ debounceMs: 90000 })
})

test('a model response containing a local path cannot be retained in the v2 queue or a warning', async (t) => {
  const w = await fixture(t)
  const cwd = await w.dir('private')
  await w.policy('enable')
  await w.policy('enable-capture')
  await w.save(cwd)
  const warnings = []
  const result = await w.drain((seq) => answer(seq, { body: 'Found at ' + cwd }), {
    warn: (line) => warnings.push(line),
  })
  assert.equal(result.completed, 0)
  assert.equal(JSON.stringify(await w.jobs()).includes(w.home), false)
  assert.equal(JSON.stringify(warnings).includes(w.home), false)
  assert.deepEqual(await readdir(w.vaultRoot), [])
})

test('revoking capture during a model call blocks application without consuming attempts', async (t) => {
  const w = await fixture(t)
  await w.policy('enable')
  await w.policy('enable-capture')
  const job = await w.save(await w.dir('work'))
  assert.ok(job)
  const result = await w.drain(async (seq) => {
    await w.policy('disable-capture')
    return answer(seq)
  })
  assert.equal(result.deferred, 1)
  assert.equal((await w.jobs())[0].attempts, 0)
  assert.deepEqual(await readdir(w.vaultRoot), [])
})

test('a new Git target remains a private reservation until the first non-empty live write', async (t) => {
  const w = await fixture(t)
  const cwd = await w.dir('suite')
  await runGit(cwd, ['init', '-q'])
  await w.policy('enable')
  await w.policy('enable-capture')
  const first = await w.save(cwd, 'empty')
  assert.ok(first)
  assert.equal((await w.drain(() => ({ items: [] }))).completed, 1)
  const second = await w.save(cwd, 'dry')
  assert.equal(
    (
      await w.drain(undefined, {
        config: { ...w.config, distill: { dryRun: true } },
      })
    ).completed,
    1,
  )
  assert.deepEqual(await readdir(w.vaultRoot), [])
  const live = await w.save(cwd, 'live')
  assert.equal(live.projectId, first.projectId)
  assert.equal(live.areaId, second.areaId)
  const result = await w.drain()
  assert.equal(result.completed, 1, JSON.stringify(result))
  const current = await w.context(cwd)
  assert.equal(current.binding.projectId, first.projectId)
  assert.equal(current.areaId, first.areaId)
  const receipt = (await readResultReceipts(w.queueRoot, live)).find((r) => r.jobId === live.jobId)
  assert.equal(receipt.items[0].idempotencyKey, 'live:2:0')
  assert.deepEqual(await readdir(cwd), ['.git'])
})

test('a pre-upgrade job still resolves by its own registered UUID', async (t) => {
  const w = await fixture(t)
  const binding = await w.legacy(await w.dir('before'))
  const { session, append } = turn(binding.repoRoot, 'before')
  const job = await enqueueTurn({
    session,
    binding,
    event: append('Run all tests.'),
    queueRoot: w.queueRoot,
    config: w.config,
  })
  assert.equal(job.schema, 1)
  await w.policy('enable')
  await w.legacy(await w.dir('after'))
  const result = await w.drain()
  assert.equal(result.completed, 1, JSON.stringify(result))
  const [receipt] = await readResultReceipts(w.queueRoot, binding.projectId)
  assert.ok(receipt.items[0].path.startsWith(binding.relativeDir + '/'))
})

test('strict exclusion defers a legacy job without erasing it or contacting the model', async (t) => {
  const w = await fixture(t)
  const cwd = await w.dir('old')
  const binding = await w.legacy(cwd)
  await w.save(cwd)
  await w.policy('enable')
  await w.policy('exclude', { projectId: binding.projectId })
  let calls = 0
  const result = await w.drain((seq) => {
    calls += 1
    return answer(seq)
  })
  assert.equal(calls, 0)
  assert.equal(result.deferred, 1)
  assert.equal((await w.jobs())[0].attempts, 0)
  await w.policy('include', { projectId: binding.projectId })
  assert.equal((await w.drain()).completed, 1)
})

async function skippedTurn(t) {
  const w = await fixture(t)
  const a = await w.dir('a')
  const b = await w.dir('b')
  await w.legacy(a)
  const excluded = await w.legacy(b)
  const { session, append } = turn(a)
  const capture = w.capture()
  capture.sessionEvent(session, append('PUBLIC_FIRST'))
  await capture.settle()
  await w.policy('enable')
  await w.policy('exclude', { projectId: excluded.projectId })
  session.header.cwd = b
  capture.sessionEvent(session, append('PRIVATE_EXCLUDED'))
  await capture.settle()
  assert.equal((await w.jobs()).length, 1)
  await w.policy('disable')
  session.header.cwd = a
  return { w, capture, session, append }
}

test('legacy coalescing cannot bridge an excluded completed turn after switching policy', async (t) => {
  const { w, capture, session, append } = await skippedTurn(t)
  capture.sessionEvent(session, append('PUBLIC_LAST'))
  await capture.settle()
  const jobs = (await w.jobs()).sort((a, b) => a.fromSeq - b.fromSeq)
  assert.ok(!JSON.stringify(jobs).includes('PRIVATE_EXCLUDED'))
  assert.deepEqual(
    jobs.map(({ fromSeq, toSeq }) => [fromSeq, toSeq]),
    [
      [0, 2],
      [6, 8],
    ],
  )
  assert.ok(jobs[0].safeInput.includes('PUBLIC_FIRST'))
  assert.ok(jobs[1].safeInput.includes('PUBLIC_LAST'))
})

test('a restarted legacy flush cannot attribute an excluded historical turn to its current project', async (t) => {
  const { w, session } = await skippedTurn(t)
  const before = await w.jobs()
  await w.capture().flush(session)
  assert.deepEqual(await w.jobs(), before)
})

test('a later legacy turn cannot reproject changed text from an earlier authorized snapshot', async (t) => {
  const w = await fixture(t)
  const cwd = await w.dir('old')
  await w.legacy(cwd)
  const capture = w.capture()
  const { session, append } = turn(cwd)
  capture.sessionEvent(session, append('ORIGINAL_TEXT'))
  await capture.settle()
  session.events[1].data.content[0].text = 'REUSED_TEXT'
  capture.sessionEvent(session, append('NEXT_TEXT'))
  await capture.settle()
  const jobs = JSON.stringify(await w.jobs())
  assert.ok(!jobs.includes('REUSED_TEXT'))
  assert.ok(jobs.includes('ORIGINAL_TEXT') && jobs.includes('NEXT_TEXT'))
})

test('an omitted legacy message never re-enters the queue or model when a later answer is shorter', async (t) => {
  const w = await fixture(t)
  const cwd = await w.dir('old')
  await w.legacy(cwd)
  const capture = w.capture()
  const { session, append } = turn(cwd)
  capture.sessionEvent(session, append('original'.repeat(42), 'a'.repeat(23800)))
  await capture.settle()
  const [first] = await w.jobs()
  assert.equal(first.truncated, true)
  assert.deepEqual(first.omitted?.seqs, [1])
  session.events[1].data.content[0].text = 'PRIVATE_B'.repeat(36)
  capture.sessionEvent(session, append('second', 'ok'))
  await capture.settle()
  const jobs = (await w.jobs()).sort((a, b) => a.fromSeq - b.fromSeq)
  const requests = []
  const result = await w.drain(undefined, {
    llm: {
      async *stream({ messages }) {
        requests.push(messages[0].content[0].text)
        yield { type: 'text-delta', text: '{"items":[]}' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    },
  })
  assert.deepEqual(
    {
      queued: jobs.some((job) => job.safeInput.includes('PRIVATE_B')),
      sent: requests.some((text) => text.includes('PRIVATE_B')),
    },
    { queued: false, sent: false },
  )
  assert.equal(result.completed, 2)
  assert.equal(requests.length, 2)
  assert.deepEqual(jobs[0], first)
  assert.deepEqual(
    jobs.map(({ fromSeq, toSeq }) => [fromSeq, toSeq]),
    [
      [0, 3],
      [4, 7],
    ],
  )
})

test('a clipped legacy message without a whole omitted event also stays separate', async (t) => {
  const w = await fixture(t)
  const cwd = await w.dir('old')
  await w.legacy(cwd)
  const capture = w.capture()
  const { session, append } = turn(cwd)
  capture.sessionEvent(session, append('x'.repeat(26000)))
  await capture.settle()
  const [first] = await w.jobs()
  assert.equal(first.truncated, true)
  assert.equal(first.omitted, null)
  capture.sessionEvent(session, append('second'))
  await capture.settle()
  assert.equal((await w.jobs()).length, 2)
})

test('a legacy write rechecks exclusion inside the transaction and preserves the validated item', async (t) => {
  const w = await fixture(t)
  const cwd = await w.dir('old')
  const binding = await w.legacy(cwd)
  await w.save(cwd)
  await w.policy('enable')
  const directory = join(w.vaultRoot, binding.relativeDir, 'Decisions')
  const before = await readdir(directory)
  const result = await w.drain(undefined, {
    writeMemory: async (...args) => {
      await w.policy('exclude', { projectId: binding.projectId })
      return applyCandidate(...args)
    },
  })
  assert.deepEqual(await readdir(directory), before)
  assert.equal(result.deferred, 1)
  const [remaining] = await w.jobs()
  assert.equal(remaining.attempts, 0)
  assert.equal(remaining.output.state, 'validated')
  await w.policy('include', { projectId: binding.projectId })
  assert.equal(
    (
      await w.drain(() => {
        throw new Error('must replay')
      })
    ).completed,
    1,
  )
})

test('legacy multi-item application checks permission again before dispatching the second write', async (t) => {
  const w = await fixture(t)
  const cwd = await w.dir('old')
  const binding = await w.legacy(cwd)
  await w.save(cwd)
  await w.policy('enable')
  const writes = []
  const result = await w.drain(
    (seq) => ({
      items: [...answer(seq).items, ...answer(seq, { title: 'Check the archive' }).items],
    }),
    {
      writeMemory: async (...args) => {
        writes.push(args[2].title)
        const saved = await applyCandidate(...args)
        await w.policy('exclude', { projectId: binding.projectId })
        return saved
      },
    },
  )
  assert.deepEqual(writes, ['Publish after tests'])
  assert.equal(result.deferred, 1)
  const [pending] = await w.jobs()
  assert.equal(pending.appliedItems.length, 1)
  assert.equal(pending.attempts, 0)
})

test('an interrupted legacy job cannot be overwritten by adjacent work after a policy deferral', async (t) => {
  const w = await fixture(t)
  const cwd = await w.dir('old')
  const binding = await w.legacy(cwd)
  const capture = w.capture()
  const { session, append } = turn(cwd)
  capture.sessionEvent(session, append('First accepted request.'))
  await capture.settle()
  const first = await w.drain(undefined, {
    afterApply() {
      throw new Error('interrupted')
    },
    retryBackoffMs: 0,
  })
  assert.equal(first.results[0].reason, 'Error')
  await w.policy('enable')
  await w.policy('exclude', { projectId: binding.projectId })
  assert.equal((await w.drain()).deferred, 1)
  const [deferred] = await w.jobs()
  assert.equal(deferred.output.state, 'validated')
  assert.equal(deferred.attempts, 1)
  await w.policy('include', { projectId: binding.projectId })
  await w.policy('disable')
  capture.sessionEvent(session, append('Second accepted request.'))
  await capture.settle()
  const queued = await w.jobs()
  assert.equal(queued.length, 2)
  assert.deepEqual(
    queued.find((item) => item.jobId === deferred.jobId),
    deferred,
  )
  const requests = []
  const retry = await w.drain((seq, text) => {
    requests.push(text)
    return answer(seq, { title: 'Second item' })
  })
  assert.equal(retry.completed, 2)
  assert.equal(requests.length, 1)
  assert.ok(!requests[0].includes('First accepted request.'))
  const directory = join(w.vaultRoot, binding.relativeDir, 'Decisions')
  const records = await Promise.all(
    (await readdir(directory)).map(
      async (name) => parseNote(await readFile(join(directory, name))).data,
    ),
  )
  const decisions = records.filter((item) => item?.type === 'decision')
  assert.deepEqual(decisions.map((item) => item.title).sort(), [
    'Publish after tests',
    'Second item',
  ])
})

test('stopping the worker during an asynchronous permission check starts no model stream', async (t) => {
  const w = await fixture(t)
  const cwd = await w.dir('work')
  await w.policy('enable')
  await w.policy('enable-capture')
  await w.save(cwd)
  const calls = []
  const worker = createQueueWorker({
    config: w.config,
    queueRoot: w.queueRoot,
    dataRoot: w.dataRoot,
    home: w.home,
    getLlm: () =>
      model((seq) => {
        calls.push(seq)
        return answer(seq)
      }),
    async captureAllowed() {
      await Promise.resolve()
      worker.stop()
      return true
    },
  })
  const pass = await worker.pass()
  assert.deepEqual(calls, [])
  assert.equal(pass.results[0].reason, 'unloaded')
  assert.equal((await w.jobs())[0].attempts, 0)
})

test('a failed queue publication removes its private locator without deleting any other job', async (t) => {
  const w = await fixture(t)
  await w.policy('enable')
  await w.policy('enable-capture')
  const cwd = await w.dir('manual')
  const existing = await w.save(cwd, 'kept')
  const { session, append } = turn(cwd, 'interrupted')
  const binding = await resolveCaptureBinding({ ...w, cwd })
  await assert.rejects(
    enqueueTurn({
      session,
      event: append('Run tests.'),
      binding,
      queueRoot: w.queueRoot,
      config: w.config,
      beforeRename() {
        throw new Error('publish interrupted')
      },
    }),
    /publish interrupted/u,
  )
  const folder = join(w.dataRoot, 'contexts', existing.target.vaultHash, 'captures')
  assert.deepEqual(await readdir(folder), [existing.target.locator + '.json'])
  assert.deepEqual(await w.jobs(), [existing])
})

test('the Cordis session/event hook uses the capture grant independently of the tool binding', async (t) => {
  const w = await fixture(t)
  const cwd = await w.dir('personal')
  const other = await w.legacy(await w.dir('tool-project'))
  await w.policy('enable')
  await w.policy('enable-capture')
  const ctx = new Context()
  let ready
  const enqueued = new Promise((resolve) => {
    ready = resolve
  })
  const dispose = registerHooks(ctx, {
    queueRoot: w.queueRoot,
    home: w.home,
    dataRoot: w.dataRoot,
    config: { ...w.config, injectBrief: false },
    resolveBinding: async () => other,
    resolveCaptureBinding: (directory, details) =>
      resolveCaptureBinding({ ...w, ...details, cwd: directory }),
    worker: {
      start() {},
      stop() {},
      kick() {
        ready()
      },
    },
  })
  const timer = setTimeout(() => ready(), 3000)
  try {
    const { session, append } = turn(cwd, 'cordis')
    ctx.emit('session/event', session, append('Commit after validation.'))
    await enqueued
    await ctx.parallel('session/flush', session)
    const [job] = await w.jobs()
    assert.equal(job?.projectId, null)
    assert.equal(job.areaId, (await w.context(cwd)).areaId)
    assert.equal((await w.drain()).completed, 1)
  } finally {
    clearTimeout(timer)
    for (const stop of dispose) await stop()
  }
})

test('an unregistered legacy target lets the detached worker exit until an external wake-up', async (t) => {
  const w = await fixture(t)
  const cwd = await w.dir('pending')
  const binding = await resolveBinding({ ...w, cwd, mode: 'local' })
  const requests = []
  const server = createServer((req, res) => {
    requests.push(req.url)
    res.end()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  w.cleanup(() => new Promise((resolve) => server.close(resolve)))
  saveSettings(w.dataRoot, {
    autoCurate: false,
    captureIdleMs: 1000,
    distill: { ...route, transport: 'http', endpoint: 'http://127.0.0.1:' + server.address().port },
  })
  const memory = openMemory({ cwd })
  w.cleanup(() => memory.services.close())
  const { session, append } = turn(cwd)
  const queueRoot = memory.queueRoot
  await enqueueTurn({
    session,
    event: append('Unavailable project.'),
    binding,
    queueRoot,
    config: memory.config,
  })
  await promisify(execFile)(process.execPath, ['codex/worker.mjs', cwd], { timeout: 6000 })
  assert.deepEqual(requests, [])
  const [pending] = await loadPending(queueRoot)
  assert.equal(pending.deferredReason, 'no-binding')
  assert.equal(pending.attempts, 0)
  await bootstrapVault(binding, w)
  const retry = await w.drain(undefined, { queueRoot })
  assert.equal(retry.completed, 1)
})

test('Codex Stop and a fresh HTTP worker process ignore the wake-up directory', async (t) => {
  const w = await fixture(t)
  const cwd = await w.dir('research/survey')
  const elsewhere = await w.dir('research/other')
  await w.policy('enable')
  const memory = openMemory({ cwd })
  w.cleanup(() => memory.services.close())
  const requests = []
  const settings = { enabled: true, stop: true, sessionStart: true, userPromptSubmit: true }
  let pause = false
  const reply = async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    requests.push(body)
    if (pause) await saveHooks(w.dataRoot, { ...settings, stop: false })
    const data = JSON.stringify({
      choices: [{ index: 0, delta: { content: '{"items":[]}' }, finish_reason: 'stop' }],
    })
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.end('data: ' + data + '\n\ndata: [DONE]\n\n')
  }
  const server = createServer(reply)
  const alternate = createServer(reply)
  alternate.listen(0, '127.0.0.1')
  await once(alternate, 'listening')
  w.cleanup(() => new Promise((resolve) => alternate.close(resolve)))
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  w.cleanup(() => new Promise((resolve) => server.close(resolve)))
  const configure = (host) =>
    saveSettings(w.dataRoot, {
      autoCurate: false,
      captureIdleMs: 1000,
      distill: { ...route, transport: 'http', endpoint: 'http://127.0.0.1:' + host.address().port },
    })
  configure(server)
  const input = {
    hook_event_name: 'Stop',
    session_id: 'session',
    turn_id: 'turn',
    cwd,
    transcript_path: join(w.home, 'rollout.jsonl'),
    last_assistant_message: 'Run tests first.',
  }
  const rows = [
    { type: 'session_meta', payload: { id: 'session', source: 'cli', cwd } },
    { type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn' } },
    { type: 'turn_context', payload: { turn_id: 'turn', cwd } },
    { type: 'event_msg', payload: { type: 'user_message', message: 'Test the release.' } },
  ]
  await writeFile(input.transcript_path, rows.map((r) => JSON.stringify(r)).join('\n') + '\n')
  const noLaunch = { launch() {} }
  assert.equal(await captureStop(input, noLaunch), null)
  await w.policy('enable-capture')
  await writeFile(
    input.transcript_path,
    rows
      .map((r) => JSON.stringify(r))
      .join('\n')
      .replace('Test the release.', 'Do not store this turn.') + '\n',
  )
  let launched = false
  assert.equal(
    await captureStop(input, {
      launch() {
        launched = true
      },
    }),
    null,
  )
  assert.equal(launched, false, 'a refused turn does not wake the HTTP worker')
  await writeFile(input.transcript_path, rows.map((r) => JSON.stringify(r)).join('\n') + '\n')
  const job = await captureStop(input, noLaunch)
  assert.equal(job?.areaId, (await w.context(cwd)).areaId)
  assert.equal(await captureStop(input, noLaunch), null)
  configure(alternate)
  await promisify(execFile)(process.execPath, ['codex/worker.mjs', elsewhere], { timeout: 15000 })
  assert.equal(requests.length, 0, 'changing only the endpoint must not redirect pending turns')
  const [deferred] = await loadPending(memory.queueRoot)
  assert.equal(deferred.attempts, 0)
  assert.equal(deferred.deferredReason, 'capture-route-changed')
  configure(server)
  await promisify(execFile)(process.execPath, ['codex/worker.mjs', elsewhere], { timeout: 15000 })
  assert.equal(requests.length, 1)
  assert.ok(!requests[0].includes(w.home))
  assert.deepEqual(await loadPending(memory.queueRoot), [])
  const [receipt] = await readResultReceipts(memory.queueRoot, job)
  assert.equal(receipt.areaId, job.areaId)

  // A worker drains many jobs in one pass. An opt-out during the first
  // response must prevent the second request, even with no idle wait.
  for (const id of ['sibling-1', 'sibling-2']) {
    rows[0].payload.id = id
    await writeFile(input.transcript_path, rows.map((r) => JSON.stringify(r)).join('\n') + '\n')
    const next = await captureStop({ ...input, session_id: id }, noLaunch)
    await markJob(
      next.jobId,
      { retriedAt: new Date().toISOString() },
      { queueRoot: memory.queueRoot },
    )
  }
  pause = true
  await promisify(execFile)(process.execPath, ['codex/worker.mjs', elsewhere], { timeout: 15000 })
  assert.equal(requests.length, 2)
  const remaining = await loadPending(memory.queueRoot)
  assert.equal(remaining.length, 2)
  assert.ok(remaining.every((entry) => entry.attempts === 0 && !entry.output))
  pause = false
  await saveHooks(w.dataRoot, settings)
  await promisify(execFile)(process.execPath, ['codex/worker.mjs', elsewhere], { timeout: 15000 })
  assert.equal(requests.length, 4)
  assert.deepEqual(await loadPending(memory.queueRoot), [])
})

test('a turn keeps the directory identity observed at turn/end even during queue recovery', async (t) => {
  const w = await fixture(t)
  const cwd = await w.dir('before')
  const other = await w.dir('other')
  await w.legacy(other)
  await w.policy('enable')
  const { renameSync } = await import('node:fs')
  const { session, append } = turn(cwd)
  const app = w.capture()
  app.sessionEvent(session, append('Previous directory only.'))
  renameSync(cwd, cwd + '-previous')
  renameSync(other, cwd)
  await app.settle()
  assert.equal((await w.jobs()).length, 0)
})

test('legacy recovery sends only its original evidence and never curates a scoped child', async (t) => {
  const w = await fixture(t),
    root = await w.dir('old')
  const binding = await w.legacy(root)
  const job = await w.save(root, 'legacy-one')
  assert.equal(job.schema, 1)
  await w.policy('enable')
  const sub = await w.dir('old/child')
  const { bindingForContext } = await import('../lib/context-write.js')
  const { writeMemory } = await import('../lib/memory.js')
  const current = bindingForContext(await w.context(sub, true))
  const secret = await writeMemory(
    current,
    {
      type: 'convention',
      title: '习惯：私密习惯测试',
      body: 'PRIVATE_CHILD_SENTINEL',
      memoryShare: 'private',
    },
    w,
  )
  const { openIndex } = await import('../lib/index-db.js')
  const idx = await openIndex({ ...w, projectId: binding.projectId, backend: 'sqlite' })
  await idx.waitReady()
  w.cleanup(() => idx.close())
  let text = '',
    callbacks = 0,
    saved
  const res = await w.drain(
    (seq, prompt) => {
      text = prompt
      return answer(seq, { supersedesId: secret.id })
    },
    {
      index: async () => idx,
      writeMemory: async (b, _, item, opts) => {
        saved = { b, item, opts }
        return { path: binding.relativeDir + '/sample.md' }
      },
      onCurationCompleted: () => callbacks++,
    },
  )
  assert.equal(res.completed, 1, JSON.stringify(res))
  assert.doesNotMatch(text, /PRIVATE_CHILD/u)
  assert.match(text, /Run tests before publishing/u)
  assert.equal(callbacks, 0)
  assert.equal(saved.b.projectId, binding.projectId)
  assert.equal(saved.item.inbox, true)
  assert.equal(saved.item.supersedesId, null)
  assert.equal(saved.opts.findDuplicate, null)
  assert.equal(saved.opts.propose, null)
  const { loadHabitContext } = await import('../lib/habit-store.js')
  assert.equal(await loadHabitContext(binding, idx, w), '')
})

test('a policy change while a pre-upgrade job loads advisory context pauses before the model', async (t) => {
  const w = await fixture(t),
    root = await w.dir('old')
  await w.legacy(root)
  await w.save(root, 'pending-before-upgrade')
  let calls = 0
  const result = await w.drain(
    (seq) => {
      calls++
      return answer(seq)
    },
    {
      index: async () => {
        await w.policy('enable')
        return null
      },
    },
  )
  assert.equal(calls, 0)
  assert.equal(result.deferred, 1)
  assert.equal((await w.jobs())[0].attempts, 0)
  assert.equal((await w.drain()).completed, 1)
})

test('project-wide curation is held while unified mode is on, including pre-existing habit jobs', async (t) => {
  const w = await fixture(t),
    root = await w.dir('old')
  const binding = await w.legacy(root)
  const { createMemoryServices } = await import('../lib/services.js')
  const { writeMemory } = await import('../lib/memory.js')
  const { enqueueHabitCuration } = await import('../lib/habit-curation.js')
  const note = await writeMemory(
    binding,
    {
      type: 'convention',
      title: 'Formatting',
      assertion: 'stated',
      body: 'Adopt a consistent document heading style.',
    },
    w,
  )
  const queued = await enqueueHabitCuration(binding, [note.path], { ...w, route })
  assert.equal(queued.origin, 'habit-curation')
  await w.policy('enable')
  let calls = 0
  const result = await w.drain(() => {
    calls++
    return { items: [] }
  })
  assert.equal(result.deferred, 1)
  assert.equal(calls, 0)
  assert.equal((await w.jobs())[0].attempts, 0)
  const services = createMemoryServices({ ...w, cwd: root })
  w.cleanup(() => services.close())
  assert.equal(await services.curateForBinding(binding, { force: true }), 'unbound')
  assert.equal((await services.autoReviewQueue(binding)).reason, 'unified-mode')
})

test('Codex Stop cannot resume on a new directory object while reading the transcript', async (t) => {
  const w = await fixture(t),
    cwd = await w.dir('docs')
  await w.policy('enable')
  await w.policy('enable-capture')
  saveSettings(w.dataRoot, {
    autoCurate: false,
    distill: { ...route, transport: 'http', endpoint: 'http://127.0.0.1:1' },
  })
  const input = {
    hook_event_name: 'Stop',
    session_id: 'swapped',
    turn_id: 'turn',
    cwd,
    transcript_path: join(w.home, 'changes.jsonl'),
    last_assistant_message: 'Ready.',
  }
  const rows = [
    { type: 'session_meta', payload: { id: input.session_id, source: 'cli', cwd } },
    { type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn' } },
    { type: 'turn_context', payload: { turn_id: 'turn', cwd } },
    { type: 'event_msg', payload: { type: 'user_message', message: 'Use verified context.' } },
  ]
  await writeFile(input.transcript_path, rows.map((r) => JSON.stringify(r)).join('\n') + '\n')
  const { renameSync, mkdirSync } = await import('node:fs')
  const result = captureStop(input, { launch() {} })
  renameSync(cwd, cwd + '-old')
  mkdirSync(cwd)
  assert.equal((await result)?.schema, undefined)
})

test('changing history alone does not strand previously authorized jobs or expand their input', async (t) => {
  const w = await fixture(t)
  await w.policy('enable')
  await w.policy('enable-capture')
  const cwd = await w.dir('research')
  const job = await w.save(cwd, 'history-change', 'Archive the test results.')
  await w.policy('enable-history', { confirmHistory: true })
  let calls = 0
  const done = await w.drain(async (seq, prompt) => {
    assert.match(prompt, /Archive the test results/u)
    assert.doesNotMatch(prompt, /existing habits/u)
    calls++
    await w.policy('disable-history')
    return answer(seq)
  })
  assert.equal(done.completed, 1)
  assert.equal(calls, 1)
  assert.deepEqual(await w.jobs(), [])
  assert.equal((await readResultReceipts(w.queueRoot, job))[0].areaId, job.areaId)
})
test('reopening a capture grant does not resume an older withdrawn turn', async (t) => {
  const w = await fixture(t)
  await w.policy('enable')
  await w.policy('enable-capture')
  const cwd = await w.dir('research')
  const job = await w.save(cwd, 'before-withdrawal')
  await w.policy('disable-capture')
  await w.policy('enable-capture')
  const fresh = await w.save(cwd, 'after-confirmation')
  const seen = []
  const res = await w.drain((seq, prompt) => {
    seen.push(prompt)
    return answer(seq)
  })
  assert.equal(res.deferred, 1)
  assert.equal(res.completed, 1)
  assert.equal(seen.length, 1)
  assert.match(seen[0], /after-confirmation/u)
  assert.doesNotMatch(seen[0], /before-withdrawal/u)
  assert.notEqual(job.target.generation, fresh.target.generation)
  assert.equal((await w.jobs())[0].jobId, job.jobId)
})

test('a directory moved during a model call defers the job without spending its last attempt', async (t) => {
  const w = await fixture(t)
  const cwd = await w.dir('original')
  await w.policy('enable')
  await w.policy('enable-capture')
  const job = await w.save(cwd)
  assert.ok(job)
  const result = await w.drain(
    async (seq) => {
      await rename(cwd, cwd + '-moved')
      return answer(seq)
    },
    { config: { ...w.config, distill: { maxRetries: 1 } } },
  )
  const [pending] = await w.jobs()
  assert.equal(result.deferred, 1, JSON.stringify(result))
  assert.equal(result.nextDueAt, null)
  assert.equal(pending.deferredReason, 'capture-target-changed')
  assert.equal(pending.attempts, 0)
  assert.equal(pending.output, null)
  assert.deepEqual(await readdir(w.vaultRoot), [])
})
