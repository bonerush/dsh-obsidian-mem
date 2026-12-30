import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { withPrivateLock } from '../lib/delivery-state.js'

async function fixture(t) {
  const root = await fs.mkdtemp(join(tmpdir(), 'private-lock-'))
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 4 }))
  return { root, path: join(root, 'session.json') }
}

function denyOpen(t, target, failures, code = 'EPERM') {
  const open = fs.open
  const denied = Object.assign(new Error('simulated lock open failure'), { code })
  let attempts = 0
  t.mock.method(fs, 'open', async (path, ...args) => {
    if (path === target.path + '.lock') {
      assert.equal(args[0], 'wx')
      if (++attempts <= failures) throw denied
    }
    return open(path, ...args)
  })
  return { denied, attempts: () => attempts }
}

test('a transient Windows EPERM on exclusive lock open runs the critical section once', async (t) => {
  const target = await fixture(t)
  const { attempts } = denyOpen(t, target, 1)
  let calls = 0
  const value = await withPrivateLock(
    target,
    async () => {
      calls++
      assert.ok((await fs.stat(target.path + '.lock')).isFile())
      return 'done'
    },
    { platform: 'win32' },
  )
  assert.equal(value, 'done')
  assert.equal(calls, 1)
  assert.equal(attempts(), 2)
  await assert.rejects(fs.stat(target.path + '.lock'), { code: 'ENOENT' })
})

for (const [platform, code, timeoutMs, expected] of [
  ['win32', 'EPERM', 2000, 4],
  ['win32', 'EPERM', 0, 1],
  ['win32', 'EACCES', 2000, 1],
  ['linux', 'EPERM', 2000, 1],
]) {
  test(`lock open preserves ${code} on ${platform} with ${timeoutMs} ms budget`, async (t) => {
    const target = await fixture(t)
    const { denied, attempts } = denyOpen(t, target, Infinity, code)
    const work = t.mock.fn(async () => {})
    await assert.rejects(
      withPrivateLock(target, work, { platform, timeoutMs }),
      (e) => e === denied,
    )
    assert.equal(attempts(), expected)
    assert.equal(work.mock.callCount(), 0)
  })
}

test('a vanished lock cannot authorize removing its replacement', async (t) => {
  const target = await fixture(t)
  const path = target.path + '.lock'
  await fs.writeFile(path, 'old')
  const lstat = fs.lstat
  let replaced = false
  t.mock.method(fs, 'lstat', async (file, ...args) => {
    if (file === path && !replaced) {
      replaced = true
      await fs.unlink(file)
      // Simulate a third owner acquiring the path as the missing result returns.
      await fs.writeFile(file, 'new', { flag: 'wx' })
      throw Object.assign(new Error('vanished'), { code: 'ENOENT' })
    }
    return lstat(file, ...args)
  })
  const work = t.mock.fn(async () => {})
  await assert.rejects(withPrivateLock(target, work, { timeoutMs: 0 }), {
    code: 'state-lock-timeout',
  })
  assert.equal(replaced, true)
  assert.equal(work.mock.callCount(), 0)
  assert.equal(await fs.readFile(path, 'utf8'), 'new')
})
