import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, readFile, rename, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { registerTreeCleanup } from './platform-capabilities.js'
import { feedbackScores, feedbackStatus, updateFeedback } from '../lib/recall-feedback.js'
import { sha256Hex } from '../lib/routing.js'
import { blood } from '../lib/blood.js'

test('Wasm exposes 30-day half-life, decay before credit and hard expiry', () => {
  const scoreAt = (days, credit = false, strength = 1) =>
    blood('recovery_strength', { days, strength, credit })
  assert.equal(scoreAt(0), 1)
  assert.equal(scoreAt(30), 0.5)
  assert.equal(scoreAt(180), 0)
  assert.equal(scoreAt(30, true), 1.5)
  assert.equal(scoreAt(0, true, 3), 3)
  assert.equal(scoreAt(0, false, 0), 0)
  assert.ok(Math.abs(scoreAt(15) - Math.SQRT1_2) < 1e-12)
})

const day = 86400000

async function store(t) {
  const root = await mkdtemp(join(tmpdir(), 'feedback-'))
  registerTreeCleanup(t, root)
  const owner = sha256Hex('synthetic owner')
  const scope = { root, owner, generation: 1, path: join(root, 'recall-learning', owner + '.json') }
  const key = (n) => sha256Hex('test version ' + n)
  const reset = await updateFeedback(
    scope,
    { exposure: true, at: 0 },
    () => {},
    () => 0,
  )
  const add = (n, session, days = 0) =>
    updateFeedback(
      scope,
      { reset, session: sha256Hex(session), version: key(n) },
      () => {},
      () => days * day,
    )
  const status = (days) => feedbackStatus(scope, days * day)
  const scoreAt = async (days) => (await feedbackScores(scope, day * days)).get(key(1)) ?? 0
  return { scope, add, status, scoreAt, reset }
}

test('session replays never refresh the clock, including across expiry and contention', async (t) => {
  const { add, scoreAt, status } = await store(t)
  await add(1, 'one')
  await add(1, 'one', 15)
  assert.equal(await scoreAt(0), 1)
  assert.equal(await scoreAt(30), 0.5)
  await add(1, 'two', 30)
  assert.equal(await scoreAt(30), 1.5)
  await Promise.all(['two', 'three', 'four', 'three'].map((id) => add(1, id, 30)))
  assert.equal(await scoreAt(30), 3)
  assert.equal((await status(30)).associations, 4)
  assert.equal(await scoreAt(210), 0)
  await add(1, 'one', 210)
  assert.equal(await scoreAt(210), 0)
  await add(1, 'five', 210)
  assert.equal(await scoreAt(210), 1)
})

test('the version window and replay filter remain bounded, even at saturation', async (t) => {
  const { scope, add, scoreAt, status } = await store(t)
  for (let n = 1; n <= 257; n++) await add(n, 'same session')
  const counts = await status(0)
  assert.equal(counts.versions, 256)
  assert.equal(await scoreAt(0), 0)
  await add(1, 'same session')
  assert.deepEqual(await status(0), counts)
  const info = await stat(scope.path)
  assert.ok(info.size < 65536)
  if (process.getuid) assert.equal(info.mode & 0o777, 0o600)
  const { checksum, ...record } = JSON.parse(await readFile(scope.path, 'utf8'))
  assert.equal(checksum, sha256Hex(JSON.stringify(record)))
  record.seen = Buffer.alloc(8192, 255).toString('base64')
  await writeFile(
    scope.path,
    JSON.stringify({ ...record, checksum: sha256Hex(JSON.stringify(record)) }),
  )
  await add(1, 'new session')
  assert.deepEqual(await status(0), counts)
  scope.generation++
  assert.equal((await status(0)).versions, 0)
})

test('an exposure snapshot disappearing before rename cannot be restored by recovery', async (t) => {
  const { scope, status, reset } = await store(t)
  let calls = 0
  const update = updateFeedback(
    scope,
    { reset, version: sha256Hex('version'), session: sha256Hex('one') },
    async () => {
      if (++calls === 2) await rename(scope.path, join(scope.root, 'gone'))
    },
    Date.now,
  )
  await assert.rejects(update)
  assert.equal((await status(0)).associations, 0)
})
