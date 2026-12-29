// Isolated upgrade and rollback drill against the real 3.6.0 sources.
// Requires git's local history, tar and this checkout's locked dependencies.
// No network, branch write, host configuration, real vault or model involved.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtemp, mkdir, readFile, readdir, realpath, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { isBenchmarkMain } from './bench-identity.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))
const base = '5b81176e5c75017a7fa21987384a26f47ef99d23'
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex')

async function hashes(directory, include = () => true) {
  const rows = {}
  for (const file of (await readdir(directory, { recursive: true, withFileTypes: true })).filter(
    (f) => f.isFile(),
  )) {
    const path = join(file.parentPath, file.name)
    if (include(path)) rows[path.slice(directory.length + 1)] = digest(await readFile(path))
  }
  return rows
}

/** Create two real 3.6.0 pointers and preserve all bytes through adoption. */
export async function drill() {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'mem-adoption-')))
  const old = join(home, 'old'),
    dshHome = join(home, 'dsh'),
    vaultPath = join(home, 'vault')
  const workspace = join(home, 'workspace'),
    repo = join(workspace, 'plugin'),
    fresh = join(workspace, 'next')
  const personal = join(home, 'research')
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    DSH_HOME: dshHome,
    CODEX_HOME: join(home, 'codex'),
    OBSIDIAN_MEM_VAULT: vaultPath,
  }
  for (const key of [
    'GIT_DIR',
    'GIT_COMMON_DIR',
    'GIT_WORK_TREE',
    'OBSIDIAN_MEM_CWD',
    'OBSIDIAN_MEM_BIND_HINT',
  ])
    delete env[key]
  const sessions = []
  const close = async () => {
    while (sessions.length) await sessions.pop().services.close()
  }
  try {
    for (const dir of [old, vaultPath, repo, fresh, personal]) await mkdir(dir, { recursive: true })
    const archive = execFileSync(
      'git',
      ['archive', base, 'lib', 'adapters', 'codex', 'package.json'],
      { cwd: root, env, maxBuffer: 32 * 1024 * 1024 },
    )
    execFileSync('tar', ['-xf', '-', '-C', old], { input: archive, env })
    await symlink(
      resolve(root, 'node_modules'),
      join(old, 'node_modules'),
      process.platform === 'win32' ? 'junction' : 'dir',
    )
    for (const cwd of [repo, fresh]) execFileSync('git', ['init', '-q'], { cwd, env })
    const previous = await import(pathToFileURL(join(old, 'codex/server.mjs')).href)
    const current = await import('../codex/server.mjs')
    const connect = (module, cwd) => {
      const memory = module.openMemory({
        home,
        dshHome,
        vaultPath,
        cwd,
        raw: { enabled: true, autoCapture: false, autoCurate: false },
      })
      sessions.push(memory)
      return (name, args = {}) => module.callMemoryTool(memory, name, args)
    }
    const change = (...args) =>
      JSON.parse(
        execFileSync(
          process.execPath,
          [join(root, 'lib/context-cli.js'), '--vault', vaultPath, ...args],
          { cwd: home, env, encoding: 'utf8' },
        ),
      )
    const before = connect(previous, workspace),
      child = connect(previous, repo)
    const bind = async (call) =>
      (await call('mem_admin', { action: 'bind', mode: 'local' })).result.resolution.projectId
    const parentId = await bind(before),
      childId = await bind(child)
    assert.ok(parentId && childId && childId !== parentId)
    const request = {
      type: 'gotcha',
      title: 'Cobalt export checkpoint',
      body: 'Verify every batch against the journal.',
      idempotencyKey: 'pre-upgrade',
    }
    const saved = await child('mem_write', request)
    await before('mem_log', { section: 'hot', text: 'Coordinate release checklist' })
    await child('mem_log', { section: 'hot', text: 'Verify plugin export' })
    const dataRoot = sessions[0].dataRoot
    await close()
    const fingerprint = async () => ({
      vault: await hashes(vaultPath),
      markers: await hashes(workspace, (p) => p.endsWith('.obsidian-mem')),
      durable: await hashes(dataRoot, (p) => /[\\/](?:receipts|pending)[\\/]/u.test(p)),
    })
    const frozen = await fingerprint()
    assert.equal(Object.keys(frozen.markers).length, 2)
    assert.ok(Object.keys(frozen.durable).length)
    const absent = connect(current, fresh)
    const search = async (call, options = {}) =>
      (await call('mem_search', { query: request.title, ...options })).hits
    await assert.rejects(search(absent), { code: 'project-unbound' })
    change('enable')
    assert.deepEqual(await search(absent), [])
    assert.equal((await search(absent, { scope: 'all' }))[0].id, saved.id)
    const grant = change('enable-history', '--confirm-history')
    assert.equal(grant.capture, false)
    assert.equal((await search(absent))[0].id, saved.id)
    await close()
    const next = connect(current, personal)
    assert.equal((await search(next))[0].path, saved.path)
    const upgraded = connect(current, repo),
      hub = connect(current, workspace)
    const show = async (call) => (await call('mem_admin', { action: 'bind' })).result.resolution
    assert.equal((await show(upgraded)).projectId, childId)
    assert.equal((await show(hub)).projectId, parentId)
    const a = (await upgraded('mem_brief')).text
    const b = (await hub('mem_brief')).text
    assert.match(a, /Verify plugin export/u)
    assert.match(b, /Coordinate release checklist/u)
    assert.doesNotMatch(b, /Verify plugin export/u)
    const overview = await hub('mem_brief', { section: 'workspace' })
    assert.match(overview.lines.join('\n'), /Verify plugin export/u)
    assert.deepEqual(await fingerprint(), frozen)
    const retried = await upgraded('mem_write', request)
    assert.equal(retried.id, saved.id)
    assert.equal(retried.receipt.txId, saved.receipt.txId)
    const privateNote = await next('mem_write', {
      type: 'doc',
      title: 'Pilot private fixture',
      body: 'synthetic witness',
      memoryShare: 'private',
    })
    await assert.rejects(upgraded('mem_read', { path: privateNote.path }), {
      code: 'context-restricted',
    })
    change('disable-history')
    assert.deepEqual(await search(next), [])
    change('disable')
    await close()
    const rollback = connect(previous, repo)
    assert.equal((await search(rollback))[0].id, saved.id)
    const oldRead = await rollback('mem_read', { path: privateNote.path })
    assert.match(oldRead.body, /synthetic witness/u)
    const post = await rollback('mem_write', {
      ...request,
      title: 'Legacy after clean rollback',
      idempotencyKey: 'after',
    })
    assert.ok(post.id && post.id !== saved.id)
    assert.deepEqual(await hashes(workspace, (p) => p.endsWith('.obsidian-mem')), frozen.markers)
    assert.deepEqual(await readdir(personal), [])
    return {
      base,
      version: JSON.parse(await readFile(join(old, 'package.json'), 'utf8')).version,
      unchangedFiles: Object.fromEntries(
        Object.entries(frozen).map(([k, v]) => [k, Object.keys(v).length]),
      ),
      distinctIds: 2,
      workspaceItems: overview.total,
      preexistingRetry: 'same note and transaction',
      revoke: 'no reference',
      oldRelease: 'read and write after clean rollback',
      oldDirectReadOfPrivateNote: true,
    }
  } finally {
    await close()
    await rm(home, { recursive: true, force: true, maxRetries: 3 })
  }
}

if (isBenchmarkMain(import.meta)) console.log(JSON.stringify(await drill(), null, 2))
