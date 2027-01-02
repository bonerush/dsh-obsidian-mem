import assert from 'node:assert/strict'
import { ChildProcess, execFile } from 'node:child_process'
import {
  chmod,
  link,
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
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { promisify } from 'node:util'

import { resolveMemoryContext } from '../lib/context-identity.js'
import { runGit } from '../lib/git.js'
import { isUuidV4, POINTER_FILENAME } from '../lib/pointer.js'
import { readRegistry, sha256Hex } from '../lib/registry.js'
import { bootstrapVault, resolveBinding } from '../lib/vault.js'
import {
  assertPrivateFile,
  createDirectoryLink,
  HAS_POSIX_MODES,
  registerTreeCleanup,
  skipWithoutDirectorySymlink,
} from './platform-capabilities.js'

const execute = promisify(execFile)

async function locateInChild(options, cwd, request = {}) {
  const entry = new URL('../lib/context-identity.js', import.meta.url)
  const code = `import { resolveMemoryContext } from ${JSON.stringify(entry.href)}
    const result = await resolveMemoryContext(JSON.parse(process.argv[1]))
    process.stdout.write(JSON.stringify(result))`
  const { stdout } = await execute(
    process.execPath,
    ['--input-type=module', '-e', code, JSON.stringify({ ...options, cwd, ...request })],
    {
      cwd,
      env: {
        ...process.env,
        HOME: options.home,
        DSH_HOME: join(options.home, 'dsh'),
        CODEX_HOME: join(options.home, 'codex'),
      },
    },
  )
  return JSON.parse(stdout)
}

async function fixture(t) {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'context-identity-')))
  registerTreeCleanup(t, home)
  const path = (...parts) => join(home, ...parts)
  const options = { home, vaultRoot: path('vault'), dataRoot: path('private') }
  const locate = (dir, forWrite = false, overrides = {}) =>
    resolveMemoryContext({ ...options, cwd: path(dir), forWrite, ...overrides })
  const folder = async (dir) => {
    await mkdir(path(dir), { recursive: true })
    return path(dir)
  }
  const repo = async (dir) => {
    const root = await folder(dir)
    await runGit(root, ['init', '-q'])
    return root
  }
  const linked = async () => {
    const root = await repo('main')
    await runGit(root, [
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=test@example.invalid',
      '-c',
      'commit.gpgSign=false',
      'commit',
      '-qm',
      'fixture',
      '--allow-empty',
    ])
    await runGit(root, ['worktree', 'add', '-q', '--detach', path('linked')])
    await folder('main/apps/api')
    await folder('linked/apps/api')
  }
  const legacy = async (dir) => {
    const binding = await resolveBinding({ ...options, cwd: path(dir), mode: 'local' })
    assert.equal(binding.kind, 'bound')
    await bootstrapVault(binding, options)
    return binding
  }
  const mapFile = path('private/contexts', sha256Hex(options.vaultRoot), 'projects.json')
  return { path, options, locate, folder, repo, linked, legacy, mapFile }
}

test('opening a nested repository leaves the filesystem alone and never borrows a parent ID', async (t) => {
  const { locate, legacy, repo, path, options } = await fixture(t)
  await repo('hub/repo')
  const before = await readdir(path(), { recursive: true })
  assert.equal((await locate('hub/repo')).kind, 'new-project')
  assert.deepEqual(await readdir(path(), { recursive: true }), before)
  const owner = await legacy('hub')
  const previous = await readFile(owner.pointerPath)
  const child = await locate('hub/repo')
  assert.equal(child.kind, 'new-project')
  assert.equal(child.binding, null)
  assert.equal(child.atRoot, true)
  assert.deepEqual(child.ancestors, [])
  const saved = await locate('hub/repo', true)
  assert.equal(saved.kind, 'project')
  assert.ok(isUuidV4(saved.binding.projectId))
  assert.notEqual(saved.binding.projectId, owner.projectId)
  assert.equal(saved.binding.registered, true)
  assert.equal((await readRegistry(options.vaultRoot)).rows.length, 2)
  assert.deepEqual(await readFile(owner.pointerPath), previous)
  assert.deepEqual(await readdir(path('hub/repo')), ['.git'])
})

test('plain folders have distinct stable areas and nearest-first ancestors without empty projects', async (t) => {
  const { locate, folder, path } = await fixture(t)
  await folder('notes/app/sub')
  await folder('notes/app-old')
  const plain = await locate('notes/app/sub')
  const saved = await locate('notes/app/sub', true)
  assert.equal(saved.kind, 'personal')
  assert.equal(saved.binding, null)
  assert.equal(saved.atRoot, false)
  assert.ok(isUuidV4(saved.areaId))
  assert.equal(saved.areaId, plain.areaId)
  assert.equal((await locate('notes/app/sub')).areaId, plain.areaId)
  assert.deepEqual(saved.ancestors, [
    (await locate('notes/app')).areaId,
    (await locate('notes')).areaId,
  ])
  assert.ok(!saved.ancestors.includes((await locate('notes/app-old')).areaId))
  await assert.rejects(stat(path('vault')), { code: 'ENOENT' })
  assert.deepEqual(await readdir(path('notes/app/sub')), [])
})

test('a registered non-Git parent remains the owner, with only its own area ancestry', async (t) => {
  const { folder, legacy, locate } = await fixture(t)
  await folder('hub/notes/sub')
  const owner = await legacy('hub/notes')
  const root = await locate('hub/notes')
  const sub = await locate('hub/notes/sub', true)
  assert.equal(root.binding.projectId, owner.projectId)
  assert.equal(sub.binding.projectId, owner.projectId)
  assert.deepEqual(sub.ancestors, [root.areaId])
  assert.notEqual(sub.areaId, root.areaId)
  assert.equal(root.atRoot, true)
  assert.equal(sub.atRoot, false)
})

test('worktrees share a pointerless project and relative directory, never a sibling task', async (t) => {
  const { linked, locate, folder, path, options } = await fixture(t)
  await linked()
  await folder('main/apps/web')
  const first = await locate('linked/apps/api', true)
  assert.equal(first.kind, 'project')
  const api = await locate('main/apps/api')
  const web = await locate('main/apps/web')
  const root = await locate('main')
  assert.equal(api.binding.projectId, first.binding.projectId)
  assert.equal(api.areaId, first.areaId)
  assert.notEqual(api.areaId, web.areaId)
  assert.ok(isUuidV4(root.areaId))
  assert.deepEqual(api.ancestors, [(await locate('main/apps')).areaId, root.areaId])
  assert.equal((await readRegistry(options.vaultRoot)).rows.length, 1)
  for (const dir of ['main', 'linked'])
    await assert.rejects(stat(path(dir, POINTER_FILENAME)), { code: 'ENOENT' })
})

test('capture reservation survives read-only restart and first write with no earlier skeleton or pointer', async (t) => {
  const { linked, path, locate, mapFile, options } = await fixture(t)
  await linked()
  const [main, other] = await Promise.all(
    ['main', 'linked'].map((dir) => locate(dir + '/apps/api', false, { reserve: true })),
  )
  assert.equal(main.kind, 'new-project')
  assert.equal(main.binding, null)
  assert.ok(isUuidV4(main.reservedProjectId))
  assert.equal(main.reservedProjectId, other.reservedProjectId)
  assert.equal(main.areaId, other.areaId)
  const before = await readFile(mapFile)
  const checked = await locateInChild(options, path('linked/apps/api'))
  assert.deepEqual(checked, other)
  assert.deepEqual(await readFile(mapFile), before)
  await assert.rejects(stat(path('vault')), { code: 'ENOENT' })
  for (const name of ['main', 'linked'])
    await assert.rejects(stat(path(name, POINTER_FILENAME)), { code: 'ENOENT' })
  const saved = await locateInChild(options, path('linked/apps/api'), {
    forWrite: true,
    expectedProjectId: main.reservedProjectId,
  })
  assert.equal(saved.binding.projectId, main.reservedProjectId)
  assert.equal(saved.areaId, main.areaId)
  assert.deepEqual(saved.ancestors, main.ancestors)
  assert.ok(saved.binding.registered)
})

test('a missing or mismatched expected project cannot reserve or bootstrap a different target', async (t) => {
  const { path, repo, folder, locate, mapFile } = await fixture(t)
  await repo('one')
  await repo('two')
  await folder('plain')
  const wrong = { expectedProjectId: '57508cb6-bcd6-4951-9c73-08bde6e6cffc' }
  for (const dir of ['one', 'plain']) {
    assert.equal((await locate(dir, true, wrong)).kind, 'blocked')
    assert.equal((await locate(dir, false, { ...wrong, reserve: true })).kind, 'blocked')
  }
  await assert.rejects(stat(path('private')), { code: 'ENOENT' })
  const first = await locate('one', false, { reserve: true })
  const previous = await readFile(mapFile)
  assert.equal((await locate('one', true, wrong)).reason, 'context-changed')
  const expected = { expectedProjectId: first.reservedProjectId }
  assert.equal((await locate('two', true, expected)).kind, 'blocked')
  assert.deepEqual(await readFile(mapFile), previous)
  await assert.rejects(stat(path('vault')), { code: 'ENOENT' })
  await rename(mapFile, path('lost'))
  assert.equal((await locate('one', true, expected)).kind, 'blocked')
  await assert.rejects(stat(mapFile), { code: 'ENOENT' })
  await assert.rejects(stat(path('vault')), { code: 'ENOENT' })
})

test('existing project and personal capture lookups do not allocate new reservations', async (t) => {
  const { path, folder, repo, legacy, locate, mapFile } = await fixture(t)
  await folder('plain')
  await repo('old')
  const previous = await legacy('old')
  assert.equal((await locate('plain', false, { reserve: true })).kind, 'personal')
  const current = await locate('old', false, { reserve: true })
  assert.equal(current.binding.projectId, previous.projectId)
  assert.equal(
    (await locate('old', true, { expectedProjectId: '57508cb6-bcd6-4951-9c73-08bde6e6cffc' })).kind,
    'blocked',
  )
  await assert.rejects(stat(mapFile), { code: 'ENOENT' })
  assert.deepEqual(await readdir(path('plain')), [])
})

test('reuse a verified sibling pointer without copying it, block disagreement and corruption', async (t) => {
  const { linked, legacy, locate, path } = await fixture(t)
  await linked()
  const original = await legacy('main')
  const sibling = await locate('linked/apps/api', true)
  assert.equal(sibling.binding.projectId, original.projectId)
  assert.equal(sibling.binding.repoRoot, path('linked'))
  assert.equal(sibling.areaId, (await locate('main/apps/api')).areaId)
  const other = path('linked', POINTER_FILENAME)
  await assert.rejects(stat(other), { code: 'ENOENT' })
  const pointer = JSON.parse(await readFile(original.pointerPath, 'utf8'))
  await writeFile(
    other,
    JSON.stringify({ ...pointer, projectId: '937ead94-a136-468d-b13d-11043b4b4a91' }),
  )
  for (const root of ['linked', 'main']) assert.equal((await locate(root, true)).kind, 'blocked')
  await writeFile(other, '{')
  assert.equal((await locate('main')).kind, 'blocked')
  assert.equal((await locate('linked', true)).reason, 'pointer-corrupt')
})

test('a conflicting pointer or missing registered directory cannot replace a private mapping', async (t) => {
  const { locate, repo, folder, legacy, path } = await fixture(t)
  await repo('repo')
  const original = await locate('repo', true)
  await folder('other')
  const other = await legacy('other')
  const target = path('repo', POINTER_FILENAME)
  await writeFile(target, await readFile(other.pointerPath))
  for (const write of [false, true]) {
    const blocked = await locate('repo', write)
    assert.equal(blocked.kind, 'blocked')
    assert.equal(blocked.binding, null)
  }
  await rm(target)
  assert.equal((await locate('repo')).binding.projectId, original.binding.projectId)
  await rename(original.binding.projectDir, path('moved'))
  assert.equal((await locate('repo', true)).reason, 'registry-directory-missing')
  await assert.rejects(stat(original.binding.projectDir), { code: 'ENOENT' })
})

test('recreating a same-name repository or switching vaults grants no access to the earlier project', async (t) => {
  const { repo, path, locate } = await fixture(t)
  await repo('repo')
  const original = await locate('repo', true)
  assert.equal((await locate('repo', false, { vaultRoot: path('other') })).kind, 'new-project')
  await rename(path('repo'), path('renamed'))
  await repo('repo')
  assert.equal((await locate('repo')).kind, 'new-project')
  assert.notEqual((await locate('repo', true)).binding.projectId, original.binding.projectId)
})

test('a refused worktree releases both Git processes before returning', async (t) => {
  const { folder, path, locate } = await fixture(t)
  await folder('broken')
  await writeFile(path('broken/.git'), 'gitdir: missing')
  let started = 0
  let closed = 0
  const spawn = ChildProcess.prototype.spawn
  t.mock.method(ChildProcess.prototype, 'spawn', function (options) {
    const result = spawn.call(this, options)
    if (this.spawnargs.includes('worktree') || this.spawnargs.includes('--git-common-dir')) {
      started++
      this.once('close', () => {
        closed++
      })
    }
    return result
  })
  const refused = await locate('broken', true)
  assert.equal(refused.kind, 'blocked')
  assert.equal(started, 2)
  assert.equal(closed, started)
  await rename(path('broken'), path('released'))
})

test('no personal fallback for missing, unsafe or malformed locations', async (t) => {
  const { folder, path, locate } = await fixture(t)
  await folder('vault/Projects')
  await folder('broken')
  await writeFile(path('broken/.git'), 'gitdir: missing')
  await writeFile(path('file'), 'x')
  await folder('notes')
  await writeFile(path('notes', POINTER_FILENAME), '{"schema":2}')
  for (const dir of ['missing', 'file', 'vault/Projects', 'broken', 'notes']) {
    const refusal = await locate(dir, true)
    assert.equal(refusal.kind, 'blocked', dir)
    assert.equal(refusal.binding, null)
    assert.ok(refusal.reason)
  }
  assert.equal((await locate('missing')).reason, 'cwd-missing')
  assert.equal((await locate('notes')).reason, 'pointer-unsupported-schema')
  assert.deepEqual(await readdir(path('vault')), ['Projects'])
})

test('two processes reserving the first write converge on one UUID and one project skeleton', async (t) => {
  const { options, path, repo, locate } = await fixture(t)
  const cwd = await repo('repo')
  const child = () => locateInChild(options, cwd, { forWrite: true })
  const results = await Promise.all([child(), child()])
  const current = await locate('repo')
  for (const result of results) {
    assert.equal(result.kind, 'project', result.reason)
    assert.equal(result.binding.projectId, current.binding.projectId)
  }
  assert.equal((await readRegistry(options.vaultRoot)).rows.length, 1)
  assert.equal((await readdir(path('vault/Projects'))).length, 1)
  assert.deepEqual(await readdir(cwd), ['.git'])
})

test('an interrupted bootstrap reuses the reserved UUID and never recreates a removed registry row', async (t) => {
  const { mapFile, folder, path, repo, locate } = await fixture(t)
  await repo('repo')
  await folder('vault')
  await writeFile(path('vault/Methods'), 'occupied')
  assert.equal((await locate('repo', true)).kind, 'blocked')
  const reserved = JSON.parse(await readFile(mapFile, 'utf8'))
  const [pending] = Object.values(reserved.projects)
  assert.ok(isUuidV4(pending.pointer.projectId))
  assert.equal((await locate('repo')).binding, null)
  await rename(path('vault/Methods'), path('old-file'))
  const first = await locate('repo', true)
  assert.equal(first.binding.projectId, pending.pointer.projectId)
  await rename(path('vault/_meta/registry.md'), path('before'))
  assert.equal((await locate('repo', true)).reason, 'registry-row-missing')
  await assert.rejects(stat(path('vault/_meta/registry.md')), { code: 'ENOENT' })
})

test('a readable but damaged private map cannot allocate a second identity', async (t) => {
  const { mapFile, repo, locate, options } = await fixture(t)
  await repo('repo')
  await locate('repo', true)
  const map = JSON.parse(await readFile(mapFile, 'utf8'))
  map.key = '0'.repeat(64)
  for (const damaged of [JSON.stringify(map), 'null', '{"schema": 2}', '{']) {
    await writeFile(mapFile, damaged)
    assert.equal((await locate('repo', true)).kind, 'blocked')
    assert.equal(await readFile(mapFile, 'utf8'), damaged)
    assert.equal((await readRegistry(options.vaultRoot)).rows.length, 1)
  }
})

test('a reservation cannot take over unrelated files that appeared before recovery', async (t) => {
  const { mapFile, repo, path, folder, locate } = await fixture(t)
  await repo('pending')
  await folder('vault')
  await writeFile(path('vault/Methods'), 'occupied')
  assert.equal((await locate('pending', true)).kind, 'blocked')
  const [entry] = Object.values(JSON.parse(await readFile(mapFile, 'utf8')).projects)
  await rename(path('vault/Methods'), path('old-file'))
  const target = await folder(join('vault', entry.relativeDir, 'Docs'))
  await writeFile(join(target, 'foreign.md'), 'unrelated')
  assert.equal((await locate('pending', true)).kind, 'blocked')
  assert.deepEqual(await readdir(target), ['foreign.md'])
  await assert.rejects(stat(path('vault/_meta/registry.md')), { code: 'ENOENT' })
})

test('personal identity tracks real directory objects and ends at home or a new Git boundary', async (t) => {
  const { repo, folder, locate, path } = await fixture(t)
  await folder('papers/论文')
  const original = await locate('papers/论文', true)
  assert.equal(
    (await locate('papers/论文', false, { dataRoot: path('private') + '/' })).areaId,
    original.areaId,
  )
  assert.deepEqual(original.ancestors, [(await locate('papers')).areaId])
  await rename(path('papers/论文'), path('old'))
  await folder('papers/论文')
  assert.notEqual((await locate('papers/论文')).areaId, original.areaId)
  await repo('papers/论文')
  const versioned = await locate('papers/论文')
  assert.equal(versioned.kind, 'new-project')
  assert.deepEqual(versioned.ancestors, [])
})

test('private state directories and non-directory vault roots cannot become personal contexts', async (t) => {
  const { folder, path, locate } = await fixture(t)
  await folder('private/contexts')
  await folder('notes')
  assert.equal((await locate('private/contexts', true)).kind, 'blocked')
  await writeFile(path('vault'), 'occupied')
  assert.equal((await locate('notes')).kind, 'blocked')
})

test('a changed origin blocks an existing mapping, but credentials and queries never affect or enter it', async (t) => {
  const { mapFile, repo, locate, options } = await fixture(t)
  const root = await repo('repo')
  await runGit(root, [
    'remote',
    'add',
    'origin',
    'https://alice:secret@example.invalid/org/repo.git?token=other',
  ])
  const original = await locate('repo', true)
  await assertPrivateFile(mapFile)
  const bytes = await readFile(mapFile, 'utf8')
  assert.ok(!bytes.includes(options.home))
  assert.doesNotMatch(bytes, /example\.invalid|secret|token|alice/)
  await runGit(root, ['remote', 'set-url', 'origin', 'https://example.invalid/org/repo'])
  assert.equal((await locate('repo')).binding.projectId, original.binding.projectId)
  await runGit(root, ['remote', 'set-url', 'origin', 'https://example.invalid/other/repo'])
  assert.equal((await locate('repo', true)).kind, 'blocked')
  assert.equal(await readFile(mapFile, 'utf8'), bytes)
})

test('a submodule belongs to itself and a copied gitdir file is never proof of that same identity', async (t) => {
  const { repo, folder, locate, path, linked, legacy } = await fixture(t)
  await linked()
  const parent = await repo('outer')
  const owner = await legacy('outer')
  await runGit(parent, [
    '-c',
    'protocol.file.allow=always',
    'submodule',
    'add',
    '-q',
    path('main'),
    'sub',
  ])
  const sub = await locate('outer/sub', true)
  assert.equal(sub.kind, 'project', sub.reason)
  assert.notEqual(sub.binding.projectId, owner.projectId)
  await folder('forged')
  await writeFile(path('forged/.git'), await readFile(path('linked/.git')))
  assert.equal((await locate('forged', true)).kind, 'blocked')
})

test('the project hub cannot claim another registered UUID', async (t) => {
  const { repo, locate } = await fixture(t)
  await repo('project-a')
  await repo('project-b')
  const first = await locate('project-a', true)
  const second = await locate('project-b', true)
  const target = join(first.binding.projectDir, 'index.md')
  const wrong = await readFile(join(second.binding.projectDir, 'index.md'))
  await writeFile(target, wrong)
  assert.equal((await locate('project-a', true)).kind, 'blocked')
  assert.deepEqual(await readFile(target), wrong)
})

test('registration without a matching project hub permits legacy reads only', async (t) => {
  const { repo, legacy, locate, path } = await fixture(t)
  await repo('old')
  await repo('new')
  const old = await legacy('old')
  const recent = (await locate('new', true)).binding
  for (const [dir, binding] of [
    ['old', old],
    ['new', recent],
  ]) {
    await rename(binding.projectDir, path(dir + '-original'))
    await mkdir(binding.projectDir)
    const index = join(binding.projectDir, 'index.md')
    const other = join(binding.projectDir, 'foreign.md')
    await writeFile(other, 'unrelated')
    assert.equal((await locate(dir)).binding.projectId, binding.projectId)
    for (const hub of [null, '# user heading', '---\ntitle: no owner\n---\n']) {
      if (hub) await writeFile(index, hub)
      const blocked = await locate(dir, true)
      assert.equal(blocked.kind, 'blocked')
      assert.equal(blocked.binding, null)
      assert.equal(await readFile(other, 'utf8'), 'unrelated')
    }
  }
})

for (const versioned of [false, true]) {
  test(`interrupted legacy bootstrap resumes only for the original ${versioned ? 'Git' : 'plain'} directory and pointer`, async (t) => {
    const { path, repo, folder, locate, options } = await fixture(t)
    const make = versioned ? repo : folder
    const cwd = await make('original')
    const binding = await resolveBinding({ ...options, cwd, mode: 'local' })
    const bytes = await readFile(binding.pointerPath)
    await folder('vault/.gitignore')
    const first = await locate('original', true)
    assert.equal(first.kind, 'blocked')
    assert.ok((await stat(binding.projectDir)).isDirectory())
    await rename(path('vault/.gitignore'), path('obstacle'))
    await make('copy')
    await writeFile(path('copy', POINTER_FILENAME), bytes)
    assert.equal((await locate('copy', true)).kind, 'blocked')
    await writeFile(
      binding.pointerPath,
      JSON.stringify({ ...JSON.parse(bytes), displayName: 'edited' }),
    )
    assert.equal((await locate('original', true)).kind, 'blocked')
    await writeFile(binding.pointerPath, bytes)
    const resumed = await locate('original', true)
    assert.equal(resumed.kind, 'project', resumed.reason)
    assert.equal(resumed.binding.projectId, binding.projectId)
    assert.deepEqual(await readFile(binding.pointerPath), bytes)
    assert.equal((await readRegistry(options.vaultRoot)).rows.length, 1)
    await rename(path('vault/_meta/registry.md'), path('removed'))
    assert.equal((await locate('original')).binding.projectId, binding.projectId)
    assert.equal((await locate('original', true)).kind, 'blocked')
    await assert.rejects(stat(path('vault/_meta/registry.md')), { code: 'ENOENT' })
  })
}

test('a hard link to the private map prevents both reuse and replacement', async (t) => {
  const { repo, mapFile, locate, path } = await fixture(t)
  await repo('repo')
  const original = await locate('repo', true)
  const alias = path('other-link')
  await link(mapFile, alias)
  for (const write of [false, true]) assert.equal((await locate('repo', write)).kind, 'blocked')
  assert.equal((await stat(mapFile)).nlink, 2)
  await rm(alias)
  assert.equal((await locate('repo')).binding.projectId, original.binding.projectId)
})

test(
  'a private map and its directory chain require safe modes',
  { skip: !HAS_POSIX_MODES },
  async (t) => {
    const { repo, mapFile, locate, options } = await fixture(t)
    await repo('repo')
    const original = await locate('repo', true)
    for (const [target, mode] of [
      [mapFile, 0o640],
      [dirname(mapFile), 0o750],
      [dirname(dirname(mapFile)), 0o755],
      [options.dataRoot, 0o770],
    ]) {
      const before = (await stat(target)).mode & 0o777
      await chmod(target, mode)
      for (const write of [false, true]) assert.equal((await locate('repo', write)).kind, 'blocked')
      assert.equal((await stat(target)).mode & 0o777, mode)
      await chmod(target, before)
    }
    await chmod(options.dataRoot, 0o755)
    assert.equal((await locate('repo')).binding.projectId, original.binding.projectId)
  },
)

test('a private map copied into another local store cannot transfer its identity', async (t) => {
  const { repo, path, mapFile, locate, options } = await fixture(t)
  await repo('repo')
  await locate('repo', true)
  const other = path('other')
  const destination = join(other, 'contexts', sha256Hex(options.vaultRoot), 'projects.json')
  await mkdir(dirname(destination), { recursive: true, mode: 0o700 })
  await writeFile(destination, await readFile(mapFile), { mode: 0o600 })
  for (const override of [{ dataRoot: other }, { home: other }]) {
    assert.equal((await locate('repo', true, override)).kind, 'blocked')
  }
})

test('an existing pointer bootstraps an empty vault once while a detached matching hub stays read-only', async (t) => {
  const { folder, options, locate, path } = await fixture(t)
  const cwd = await folder('notes')
  const legacy = await resolveBinding({ ...options, cwd, mode: 'local' })
  const previous = await readFile(legacy.pointerPath)
  assert.equal((await locate('notes')).binding.projectId, legacy.projectId)
  await assert.rejects(stat(path('vault')), { code: 'ENOENT' })
  const first = await locate('notes', true)
  assert.equal(first.binding.projectId, legacy.projectId)
  await rename(path('vault/_meta/registry.md'), path('archived'))
  assert.equal((await locate('notes')).binding.projectId, legacy.projectId)
  assert.equal((await locate('notes', true)).kind, 'blocked')
  await assert.rejects(stat(path('vault/_meta/registry.md')), { code: 'ENOENT' })
  assert.deepEqual(await readFile(legacy.pointerPath), previous)
})

test('storage embedded in the working tree or vault is rejected before any write', async (t) => {
  const { repo, locate, path } = await fixture(t)
  const root = await repo('repo')
  for (const override of [
    { dataRoot: path('repo/state') },
    { dataRoot: path('vault/state') },
    { vaultRoot: path('repo/vault') },
  ]) {
    assert.equal((await locate('repo', true, override)).kind, 'blocked')
  }
  assert.deepEqual(await readdir(root), ['.git'])
  await assert.rejects(stat(path('vault')), { code: 'ENOENT' })
})

test('the private state and vault cannot write into another checkout of the same repository', async (t) => {
  const { linked, locate, path } = await fixture(t)
  await linked()
  for (const override of [
    { dataRoot: path('main/private') },
    { vaultRoot: path('main/vault') },
    { vaultRoot: path('main') },
  ]) {
    assert.equal((await locate('linked', true, override)).kind, 'blocked')
  }
  await assert.rejects(stat(path('main/private')), { code: 'ENOENT' })
  await assert.rejects(stat(path('main/vault')), { code: 'ENOENT' })
})

test('an invalid registry blocks a new repository before local reservation', async (t) => {
  const { folder, path, repo, locate } = await fixture(t)
  await repo('repo')
  await folder('vault/_meta')
  await writeFile(path('vault/_meta/registry.md'), '<!-- obsidian-mem:registry begin -->')
  for (const write of [false, true]) {
    const context = await locate('repo', write)
    assert.equal(context.kind, 'blocked')
    assert.equal(context.reason, 'registry-invalid')
  }
  await assert.rejects(stat(path('private')), { code: 'ENOENT' })
})

test('concurrent writes to existing and new repositories do not cross or lose mappings', async (t) => {
  const { repo, locate, options } = await fixture(t)
  for (const name of ['first', 'second', 'third']) await repo(name)
  const original = await locate('first', true)
  const results = await Promise.all(
    ['first', 'second', 'third', 'second'].map((name) => locate(name, true)),
  )
  for (const result of results) assert.equal(result.kind, 'project', result.reason)
  assert.equal(results[0].binding.projectId, original.binding.projectId)
  assert.equal(results[1].binding.projectId, results[3].binding.projectId)
  const ids = new Set(results.map((r) => r.binding.projectId))
  assert.equal(ids.size, 3)
  assert.deepEqual(new Set((await readRegistry(options.vaultRoot)).byId.keys()), ids)
  for (const [i, name] of ['first', 'second', 'third'].entries())
    assert.equal((await locate(name)).binding.projectId, results[i].binding.projectId)
})

test(
  'real paths define focus, vault aliases and linked private-state directories fail closed',
  { skip: skipWithoutDirectorySymlink() },
  async (t) => {
    const { repo, folder, path, locate } = await fixture(t)
    const root = await repo('repo')
    await createDirectoryLink(root, path('alias'))
    assert.equal((await locate('alias')).areaId, (await locate('repo')).areaId)
    const vault = await folder('vault')
    await createDirectoryLink(vault, path('vault-link'))
    assert.equal((await locate('vault-link', true)).reason, 'vault')
    await folder('private')
    await createDirectoryLink(vault, path('private/contexts'))
    assert.equal((await locate('repo', true)).kind, 'blocked')
    assert.deepEqual(await readdir(vault), [])
  },
)

test('a first write cannot acquire a different Git directory between inspection and enrollment', async (t) => {
  const { locate, repo, path, options } = await fixture(t)
  const cwd = await repo('studio')
  const initial = await locate('studio')
  await rename(cwd, path('moved'))
  await repo('studio')
  const replaced = await locate('studio', true, { expectedContext: initial })
  assert.equal(replaced.reason, 'context-changed')
  await assert.rejects(stat(options.vaultRoot), { code: 'ENOENT' })
  await assert.rejects(stat(options.dataRoot), { code: 'ENOENT' })
})

test('an intervening pointer cannot redirect a first write, but concurrent local enrollment can finish', async (t) => {
  const { locate, repo, path, legacy } = await fixture(t)
  await repo('first')
  await repo('second')
  await repo('third')
  const old = await locate('first')
  const pointer = await legacy('second')
  await writeFile(path('first', POINTER_FILENAME), await readFile(pointer.pointerPath))
  const redirected = await locate('first', true, { expectedContext: old })
  assert.equal(redirected.reason, 'context-changed')
  const origin = await locate('third')
  const peer = await locate('third', true)
  const next = await locate('third', true, { expectedContext: origin })
  assert.equal(next.binding.projectId, peer.binding.projectId)
})

test('a recreated subject within the same repository must reestablish a write selection', async (t) => {
  const { locate, repo, path, folder } = await fixture(t)
  await repo('book')
  const area = await folder('book/chapter')
  const initial = await locate('book/chapter', true)
  await rename(area, path('book/aside'))
  await folder('book/chapter')
  const replaced = await locate('book/chapter', true, { expectedContext: initial })
  assert.equal(replaced.reason, 'context-changed')
  assert.equal((await locate('book/chapter')).areaId, initial.areaId)
})

test('several linked worktrees overlap bounded Git checks and still refuse a late conflict', async (t) => {
  const { linked, locate, path, legacy } = await fixture(t)
  await linked()
  const original = await legacy('main')
  for (let i = 1; i <= 5; i++)
    await runGit(path('main'), ['worktree', 'add', '-q', '--detach', path('sibling ' + i)])
  const { default: processes } = await import('node:child_process')
  const { syncBuiltinESMExports } = await import('node:module')
  const native = processes.execFile
  const seen = new Set()
  let active = 0
  let peak = 0
  // Only count the Git commands against siblings. Keep the real Git output,
  // the real worktrees and the original filesystem checks.
  const recorder = t.mock.method(
    processes,
    'execFile',
    function (command, args, options, callback) {
      if (command !== 'git' || !args.includes('--git-common-dir') || options.cwd === path('main'))
        return native(command, args, options, callback)
      active++
      peak = Math.max(peak, active)
      seen.add(options.cwd)
      return native(command, args, options, (...results) => {
        active--
        callback(...results)
      })
    },
  )
  syncBuiltinESMExports()
  try {
    assert.equal((await locate('main')).binding.projectId, original.projectId)
    assert.equal(active, 0)
    assert.equal(seen.size, 6)
    assert(
      peak >= 2 && peak <= 3,
      'expected two or three simultaneous sibling probes, observed ' + peak,
    )
  } finally {
    recorder.mock.restore()
    syncBuiltinESMExports()
  }
  const file = path('sibling 5', POINTER_FILENAME)
  const p = JSON.parse(await readFile(original.pointerPath, 'utf8'))
  await writeFile(file, JSON.stringify({ ...p, projectId: '937ead94-a136-468d-b13d-11043b4b4a91' }))
  for (const writing of [false, true]) {
    const result = await locate('main', writing)
    assert.equal(result.kind, 'blocked')
    assert.equal(result.reason, 'sibling-disagreement')
  }
  await rm(file)
  assert.equal((await locate('main')).binding.projectId, original.projectId)
})
