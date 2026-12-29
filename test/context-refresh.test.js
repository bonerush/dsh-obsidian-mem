import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, realpath, readFile, writeFile, rename, rm, utimes } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { openIndex } from '../lib/index-db.js'
import { createDirectoryLink, skipWithoutDirectorySymlink } from './platform-capabilities.js'

async function vault(t) {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'refresh-area-')))
  const vaultRoot = join(home, 'v'),
    dataRoot = join(home, 'data')
  const group = join(vaultRoot, 'Methods')
  await mkdir(group, { recursive: true })
  let reads = 0,
    index
  const time = new Date(1690000000000)
  const put = async (k, body) => {
    const file = join(group, k + '.md')
    await writeFile(
      file,
      '---\ntype: method\nstatus: active\ntitle: Record ' + k + '\n---\n' + body,
    )
    await utimes(file, time, time)
  }
  for (let i = 0; i < 40; i++) await put(i, 'cobalt pallet')
  const open = async (contextScan = true) => {
    await index?.close()
    reads = 0
    index = await openIndex({
      vaultRoot,
      dataRoot,
      home,
      contextScan,
      io: {
        async readFile(...args) {
          reads++
          return readFile(...args)
        },
      },
    })
    assert.equal((await index.waitReady(undefined, 8000)).ready, true)
    return index
  }
  t.after(async () => {
    await index?.close()
    await rm(home, { recursive: true, force: true })
  })
  return { open, put, group, home, reads: () => reads }
}

test('separate context readers reuse verified stamps but re-read edited sources, additions and full rebuilds', async (t) => {
  const { open, put, group, reads } = await vault(t)
  await open()
  assert.equal(reads(), 40)
  const second = await open()
  assert.equal(reads(), 0)
  await put(3, 'violet ballot')
  await put(40, 'teal mailbox')
  await rm(join(group, '2.md'))
  const report = await second.refresh()
  assert.deepEqual([report.added, report.updated, report.removed, report.unchanged], [1, 1, 1, 38])
  assert.equal(reads(), 2)
  assert.equal((await second.search({ query: 'violet' }))[0]?.path, 'Methods/3.md')
  assert.equal((await second.search({ query: 'teal' }))[0]?.path, 'Methods/40.md')
  const before = reads()
  await second.refresh({ full: true })
  assert.equal(reads() - before, 40)
  await open(false)
  assert.equal(reads(), 40)
})

test('an unreadable or malformed freshness hint cannot make a missing result permanent', async (t) => {
  const { open, reads } = await vault(t)
  const first = await open()
  const db = new DatabaseSync(first.status().dbPath)
  try {
    db.prepare("INSERT OR REPLACE INTO kv VALUES ('verified_context_v1',?)").run('{invalid')
  } finally {
    db.close()
  }
  await open()
  assert.equal(reads(), 40)
  await open()
  assert.equal(reads(), 0)
})

test(
  'a parent replaced by a link never supplies notes from outside the vault',
  { skip: skipWithoutDirectorySymlink() },
  async (t) => {
    const { open, group, home } = await vault(t)
    const index = await open()
    const moved = join(home, 'elsewhere')
    await rename(group, moved)
    await createDirectoryLink(moved, group)
    await index.refresh()
    assert.equal((await index.search({ query: 'cobalt' })).length, 0)
  },
)
