import assert from 'node:assert/strict'
import { execFile, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import {
  chmod,
  link,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

import { readMemoryPolicy, updateMemoryPolicy } from '../lib/context-policy.js'
import { matchesDirectoryPath, resolveDataRoot } from '../lib/paths.js'
import { sha256Hex } from '../lib/registry.js'
import {
  assertPrivateDirectory,
  assertPrivateFile,
  createDirectoryLink,
  HAS_POSIX_MODES,
  skipWithoutDirectorySymlink,
  skipWithoutFileSymlink,
} from './platform-capabilities.js'

const command = fileURLToPath(new URL('../lib/context-cli.js', import.meta.url))
const api = new URL('../lib/context-policy.js', import.meta.url).href
const empty = {
  enabled: false,
  history: false,
  capture: false,
  excludedProjects: [],
  generation: 0,
  captureGeneration: 0,
}

async function fixture(t) {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'context-policy-')))
  t.after(() => rm(home, { recursive: true, force: true, maxRetries: 3 }))
  const env = {
    HOME: home,
    USERPROFILE: home,
    DSH_HOME: join(home, 'dsh'),
    CODEX_HOME: join(home, 'codex'),
  }
  const vaultRoot = join(home, 'my vault')
  await mkdir(vaultRoot)
  const dataRoot = resolveDataRoot(env.DSH_HOME)
  const file = join(dataRoot, 'policies', sha256Hex(vaultRoot), 'sharing.json')
  const args = [command, '--vault', vaultRoot]
  const cli = (...extra) =>
    spawnSync(process.execPath, [...args, ...extra], { cwd: home, env, encoding: 'utf8' })
  return { home, env, vaultRoot, dataRoot, file, args, cli, options: { dataRoot, vaultRoot, home } }
}

function result(run) {
  assert.equal(run.status, 0, run.stderr)
  return JSON.parse(run.stdout)
}

// Terminate a real CLI-equivalent process at publication, after it acquired
// the lock and checked the old generation. Its finally blocks cannot run.
function interrupt({ file, options, home, env }, action, stage = 'publication') {
  const source = `
    import fs from 'node:fs/promises'
    import { syncBuiltinESMExports } from 'node:module'
    import { updateMemoryPolicy } from ${JSON.stringify(api)}
    const stage = ${JSON.stringify(stage)}
    const path = ${JSON.stringify(file)}
    const rename = fs.rename
    fs.rename = async (from, to) => {
      if (stage === 'publication' && to === path) process.exit(71)
      return rename(from, to)
    }
    const rmdir = fs.rmdir
    fs.rmdir = async (dir) => {
      if (stage === 'cleanup' && dir.startsWith(path + '.lock')) process.exit(71)
      return rmdir(dir)
    }
    syncBuiltinESMExports()
    await updateMemoryPolicy(${JSON.stringify({ ...options, action })})
  `
  const run = spawnSync(process.execPath, ['--input-type=module', '-e', source], {
    cwd: home,
    env,
    encoding: 'utf8',
  })
  assert.equal(run.status, 71, run.stderr)
}

test('the local command reads defaults without creating private state or touching an empty vault', async (t) => {
  const { home, cli, vaultRoot } = await fixture(t)
  assert.deepEqual(result(cli('status')), empty)
  assert.deepEqual(await readdir(home), ['my vault'])
  assert.deepEqual(await readdir(vaultRoot), [])
})

test('a single explicit history decision reaches other directories, without granting capture', async (t) => {
  const { cli, env, args, vaultRoot, home, file } = await fixture(t)
  const cwd = join(home, 'new project')
  await mkdir(cwd)
  const enable = result(cli('enable'))
  assert.deepEqual(enable, { ...empty, enabled: true, generation: 1, captureGeneration: 1 })
  const refusal = cli('enable-history')
  assert.notEqual(refusal.status, 0)
  assert.match(refusal.stderr, /--confirm-history/)
  assert.match(refusal.stderr, /model/i)
  assert.deepEqual(result(cli('status')), enable)
  const accepted = result(cli('enable-history', '--confirm-history'))
  assert.deepEqual(accepted, { ...enable, history: true, generation: 2 })
  const delegated = spawnSync(process.execPath, [...args, 'status'], {
    cwd,
    env,
    encoding: 'utf8',
  })
  assert.deepEqual(result(delegated), accepted)
  assert.deepEqual(await readdir(cwd), [])
  assert.deepEqual(await readdir(vaultRoot), [])
  await assertPrivateFile(file)
  await assertPrivateDirectory(dirname(file))
  await assertPrivateDirectory(dirname(dirname(file)))
  const off = result(cli('disable-history'))
  assert.equal(off.history, false)
  assert.ok(off.generation > accepted.generation)
  assert.deepEqual(result(cli('status')), off)
})

test('invalid actions, flags and IDs cannot enter or expand an unconfigured policy', async (t) => {
  const { home, cli, args, env } = await fixture(t)
  const help = spawnSync(process.execPath, [command, '--help'], {
    cwd: home,
    env,
    encoding: 'utf8',
  })
  assert.equal(help.status, 0)
  assert.match(help.stdout, /enable-history --confirm-history/)
  assert.match(help.stdout, /enable-capture/)
  for (const argv of [
    [],
    ['wat'],
    ['enable', '--confirm-history'],
    ['enable-history', '--confirm-history', '--confirm-history'],
    ['enable-history', '--confirm-history'],
    ['enable-capture'],
    ['enable-capture', 'yes'],
    ['status', '--vault', args[2]],
    ['include'],
    ['exclude', '../elsewhere'],
    ['include', '00000000-0000-0000-0000-000000000000'],
    ['exclude', randomUUID(), 'extra'],
  ]) {
    const run = cli(...argv)
    assert.notEqual(run.status, 0, String(argv))
    assert.equal(run.stdout, '')
  }
  assert.deepEqual(result(cli('status')), empty)
  const relative = spawnSync(process.execPath, [command, '--vault', 'my vault', 'enable'], {
    cwd: home,
    env,
  })
  assert.notEqual(relative.status, 0)
  assert.deepEqual(await readdir(home), ['my vault'])
})

test('only explicit, independent actions affect the frozen settings returned to an adapter', async (t) => {
  const { options, home, cli } = await fixture(t)
  const act = (action, extra = {}) => updateMemoryPolicy({ ...options, action, ...extra })
  const initial = await readMemoryPolicy(options)
  assert.ok(Object.isFrozen(initial) && Object.isFrozen(initial.excludedProjects))
  const first = await act('enable')
  assert.ok(Object.isFrozen(first) && Object.isFrozen(first.excludedProjects))
  for (const request of [
    { action: 'enable-history', confirmHistory: 'true' },
    { action: 'enable-history', history: true },
    { action: 'enable-history', confirmHistory: true, capture: true },
    { action: 'enable', projectId: randomUUID() },
    { action: 'enable-capture', confirmHistory: true },
    { action: 'exclude', projectId: 'a' },
    { action: 'allow' },
  ]) {
    await assert.rejects(updateMemoryPolicy({ ...options, ...request }), { code: /^policy-/ })
  }
  assert.deepEqual(await readMemoryPolicy(options), first)
  const capture = await act('enable-capture')
  assert.equal(capture.capture, true)
  assert.equal(capture.history, false)
  const both = await act('enable-history', { confirmHistory: true })
  assert.equal(both.capture && both.history, true)
  await writeFile(join(options.vaultRoot, 'new note.md'), 'this should not revoke authorization')
  assert.deepEqual(await readMemoryPolicy({ ...options, vaultRoot: '~/my vault' }), both)
  const projectId = randomUUID()
  const excluded = await act('exclude', { projectId })
  assert.deepEqual(excluded.excludedProjects, [projectId])
  assert.deepEqual(await act('exclude', { projectId }), excluded)
  assert.ok(excluded.generation > both.generation)
  assert.deepEqual(result(cli('include', projectId)).excludedProjects, [])
  assert.equal(result(cli('disable-capture')).history, true)
  await act('exclude', { projectId })
  await act('enable-capture')
  const disabled = await act('disable')
  assert.deepEqual(disabled, {
    ...empty,
    excludedProjects: [projectId],
    generation: disabled.generation,
    captureGeneration: disabled.generation,
  })
  assert.ok(disabled.generation > excluded.generation)
  const reenabled = await act('enable')
  assert.equal(reenabled.history || reenabled.capture, false)
  assert.deepEqual(reenabled.excludedProjects, [projectId])
  assert.deepEqual(await readMemoryPolicy({ ...options, dataRoot: join(home, 'other') }), empty)
})

test('a missing vault cannot grant consent in advance, and replacing a vault invalidates it', async (t) => {
  const { home, options, vaultRoot } = await fixture(t)
  const other = join(home, 'other')
  const missing = { ...options, vaultRoot: other }
  assert.deepEqual(await readMemoryPolicy(missing), empty)
  await assert.rejects(updateMemoryPolicy({ ...missing, action: 'enable' }), { code: /^policy-/ })
  assert.deepEqual(await readdir(home), ['my vault'])
  await updateMemoryPolicy({ ...options, action: 'enable' })
  await rename(vaultRoot, other)
  await assert.rejects(readMemoryPolicy(options), { code: /^policy-/ })
  await mkdir(vaultRoot)
  await assert.rejects(readMemoryPolicy(options), { code: /^policy-/ })
  await assert.rejects(updateMemoryPolicy({ ...options, action: 'enable' }), { code: /^policy-/ })
  assert.deepEqual(await readdir(vaultRoot), [])
  assert.deepEqual(await readMemoryPolicy(missing), empty)
})

test('copying the private record cannot transfer consent to another home, vault or data root', async (t) => {
  const { cli, file, options, home } = await fixture(t)
  result(cli('enable'))
  const policy = result(cli('enable-history', '--confirm-history'))
  const other = join(home, 'elsewhere')
  await mkdir(other)
  await assert.rejects(readMemoryPolicy({ ...options, home: other }), { code: /^policy-/ })
  for (const changed of [{ dataRoot: resolveDataRoot(other) }, { vaultRoot: other }]) {
    const target = { ...options, ...changed }
    assert.deepEqual(await readMemoryPolicy(target), empty)
    const dir = join(target.dataRoot, 'policies', sha256Hex(target.vaultRoot))
    await mkdir(dir, { recursive: true, mode: 0o700 })
    await writeFile(join(dir, 'sharing.json'), await readFile(file), { mode: 0o600 })
    await assert.rejects(readMemoryPolicy(target), { code: /^policy-/ })
  }
  assert.deepEqual(await readMemoryPolicy(options), policy)
})

test('invalid and unsupported records fail closed and cannot be silently reset by a writer', async (t) => {
  const { cli, options, file } = await fixture(t)
  result(cli('enable'))
  const saved = JSON.parse(await readFile(file, 'utf8'))
  for (const text of [
    'null',
    '{bad json',
    '[]',
    '{}',
    JSON.stringify({ ...saved, schema: 3 }),
    JSON.stringify({ ...saved, vaultHash: 'wrong' }),
    JSON.stringify({ ...saved, history: true }),
    JSON.stringify({ ...saved, capture: 'yes' }),
    JSON.stringify({ ...saved, generation: -1 }),
    JSON.stringify({ ...saved, excludedProjects: ['unknown'] }),
    ' '.repeat(1024 * 1024) + JSON.stringify(saved),
  ]) {
    await writeFile(file, text)
    await assert.rejects(readMemoryPolicy(options), { code: /^policy-/ })
    await assert.rejects(updateMemoryPolicy({ ...options, action: 'enable' }), { code: /^policy-/ })
    assert.equal(await readFile(file, 'utf8'), text)
  }
})

test(
  'symlinked roots and ancestors do not redirect policy reads or writes',
  {
    skip: skipWithoutDirectorySymlink(),
  },
  async (t) => {
    const { file, cli, home, options, vaultRoot, env } = await fixture(t)
    const expected = result(cli('enable'))
    const moved = join(home, 'moved')
    for (const path of [
      vaultRoot,
      env.DSH_HOME,
      options.dataRoot,
      dirname(dirname(file)),
      dirname(file),
    ]) {
      await rename(path, moved)
      await createDirectoryLink(moved, path)
      await assert.rejects(readMemoryPolicy(options), { code: /^policy-/ })
      await assert.rejects(updateMemoryPolicy({ ...options, action: 'disable' }), {
        code: /^policy-/,
      })
      await rm(path)
      await rename(moved, path)
    }
    assert.deepEqual(await readMemoryPolicy(options), expected)
  },
)

test(
  'linked records and locks are never followed or removed',
  {
    skip: skipWithoutFileSymlink(),
  },
  async (t) => {
    const { file, cli, home, options } = await fixture(t)
    const expected = result(cli('enable'))
    const moved = join(home, 'moved')
    await rename(file, moved)
    await symlink(moved, file)
    await assert.rejects(readMemoryPolicy(options), { code: /^policy-/ })
    await assert.rejects(updateMemoryPolicy({ ...options, action: 'disable' }), {
      code: /^policy-/,
    })
    await rm(file)
    await rename(moved, file)
    await symlink(file, file + '.lock')
    await assert.rejects(updateMemoryPolicy({ ...options, action: 'disable' }), {
      code: /^policy-/,
    })
    // Even an apparently redundant revocation must wait for a concurrent grant.
    await assert.rejects(updateMemoryPolicy({ ...options, action: 'disable-history' }), {
      code: 'policy-unsafe-path',
    })
    assert.ok((await lstat(file + '.lock')).isSymbolicLink())
    await assert.rejects(readMemoryPolicy(options), { code: 'policy-locked' })
    await rm(file + '.lock')
    assert.deepEqual(await readMemoryPolicy(options), expected)
  },
)

test('a second hard link or public file permissions invalidate a private policy', async (t) => {
  const { file, cli, home, options } = await fixture(t)
  result(cli('enable'))
  const moved = join(home, 'moved')
  await link(file, moved)
  await assert.rejects(readMemoryPolicy(options), { code: /^policy-/ })
  await rm(moved)
  if (HAS_POSIX_MODES) {
    await chmod(file, 0o644)
    await assert.rejects(readMemoryPolicy(options), { code: /^policy-/ })
  }
})

test('an interrupted update blocks reads until one recovery withdraws both grants', async (t) => {
  const setup = await fixture(t)
  const { file, options, cli, args, env, home, vaultRoot } = setup
  result(cli('enable'))
  result(cli('enable-capture'))
  result(cli('enable-history', '--confirm-history'))
  const granted = result(cli('exclude', randomUUID()))
  interrupt(setup, 'disable-history')
  await assert.rejects(readMemoryPolicy(options), { code: 'policy-locked' })
  assert.match(cli('status').stderr, /policy-locked/)
  const attempts = await Promise.allSettled(
    Array.from({ length: 4 }, () =>
      promisify(execFile)(process.execPath, [...args, 'recover'], { cwd: home, env }),
    ),
  )
  const successes = attempts.filter((r) => r.status === 'fulfilled')
  assert.equal(successes.length, 1)
  const recovered = JSON.parse(successes[0].value.stdout)
  assert.deepEqual(recovered, {
    ...granted,
    history: false,
    capture: false,
    generation: granted.generation + 1,
    captureGeneration: granted.generation + 1,
  })
  assert.deepEqual(await readMemoryPolicy(options), recovered)
  await assert.rejects(lstat(file + '.lock'), { code: 'ENOENT' })
  assert.deepEqual(await readdir(vaultRoot), [])
  assert.equal(result(cli('enable-capture')).history, false)
  assert.notEqual(cli('recover').status, 0)
  assert.equal(result(cli('status')).capture, true)
})

test('an abandoned first write and an ownerless legacy lock never grant legacy access', async (t) => {
  const setup = await fixture(t)
  const { file, options, cli } = setup
  interrupt(setup, 'enable')
  await assert.rejects(readMemoryPolicy(options), { code: 'policy-locked' })
  assert.notEqual(cli('recover').status, 0)
  await assert.rejects(readMemoryPolicy(options), { code: 'policy-locked' })
  await rm(file + '.lock', { recursive: true })
  result(cli('enable'))
  result(cli('enable-history', '--confirm-history'))
  await writeFile(file + '.lock', '', { flag: 'wx', mode: 0o600 })
  await assert.rejects(readMemoryPolicy(options), { code: 'policy-locked' })
  const recovery = cli('recover')
  assert.notEqual(recovery.status, 0)
  assert.match(recovery.stderr, /policy-lock-unverified/)
  assert.match(recovery.stderr, /sharing\.json\.lock/)
  assert.equal(await readFile(file + '.lock', 'utf8'), '')
  await assert.rejects(readMemoryPolicy(options), { code: 'policy-locked' })
})

test('recovery never takes over a live writer, even while its publication is blocked', async (t) => {
  const { cli, options, file } = await fixture(t)
  result(cli('enable'))
  result(cli('enable-history', '--confirm-history'))
  const renameFile = fs.rename
  let observed = false
  t.mock.method(fs, 'rename', async (from, to) => {
    if (to === file) {
      observed = true
      await assert.rejects(readMemoryPolicy(options), { code: 'policy-locked' })
      const recovery = cli('recover')
      assert.notEqual(recovery.status, 0)
      assert.match(recovery.stderr, /policy-lock-active/)
    }
    return renameFile(from, to)
  })
  const revoked = await updateMemoryPolicy({ ...options, action: 'disable-history' })
  assert.ok(observed)
  assert.equal(revoked.history, false)
  assert.deepEqual(await readMemoryPolicy(options), revoked)
})

test('a failed recovery leaves the old grants blocked and can be retried', async (t) => {
  const setup = await fixture(t)
  const { cli, options, file } = setup
  result(cli('enable'))
  result(cli('enable-history', '--confirm-history'))
  interrupt(setup, 'disable-history')
  const renameFile = fs.rename
  t.mock.method(fs, 'rename', async (from, to) => {
    if (to === file) throw Object.assign(new Error('publication failed'), { code: 'EIO' })
    return renameFile(from, to)
  })
  await assert.rejects(updateMemoryPolicy({ ...options, action: 'recover' }), {
    code: 'policy-unavailable',
  })
  await assert.rejects(readMemoryPolicy(options), { code: 'policy-locked' })
  assert.equal(result(cli('recover')).history, false)
  assert.equal((await readMemoryPolicy(options)).history, false)
})

test('a crash during completed writer cleanup leaves no ownerless lock', async (t) => {
  const setup = await fixture(t)
  const { cli, options } = setup
  result(cli('enable'))
  result(cli('enable-history', '--confirm-history'))
  interrupt(setup, 'disable-history', 'cleanup')
  const policy = await readMemoryPolicy(options)
  assert.equal(policy.enabled, true)
  assert.equal(policy.history, false)
  assert.deepEqual(result(cli('status')), policy)
})

test('a stale recovery attempt cannot take a later writer’s lock', async (t) => {
  const setup = await fixture(t)
  const { cli, options, file } = setup
  result(cli('enable'))
  result(cli('enable-history', '--confirm-history'))
  interrupt(setup, 'disable-history')
  const lock = file + '.lock'
  const renameFile = fs.rename
  let replaced
  const pending = t.mock.method(fs, 'rename', async (from, to) => {
    if (dirname(from) === lock && dirname(to) === lock) {
      result(cli('recover'))
      interrupt(setup, 'enable-capture')
      replaced = await readdir(lock)
    }
    return renameFile(from, to)
  })
  syncBuiltinESMExports()
  try {
    await assert.rejects(updateMemoryPolicy({ ...options, action: 'recover' }), {
      code: /^policy-/,
    })
  } finally {
    pending.mock.restore()
    syncBuiltinESMExports()
  }
  assert.ok(replaced)
  assert.deepEqual(await readdir(lock), replaced)
  await assert.rejects(readMemoryPolicy(options), { code: 'policy-locked' })
  assert.equal(result(cli('recover')).capture, false)
})

test('a reader rejects pre-revocation bytes even when the lock has already gone away', async (t) => {
  const { cli, options, file } = await fixture(t)
  result(cli('enable'))
  result(cli('enable-history', '--confirm-history'))
  const read = fs.readFile
  let revoked = false
  t.mock.method(fs, 'readFile', async (path, ...rest) => {
    const bytes = await read(path, ...rest)
    if (path === file && !revoked) {
      revoked = true
      result(cli('disable-history'))
    }
    return bytes
  })
  await assert.rejects(readMemoryPolicy(options), { code: 'policy-locked' })
  assert.ok(revoked)
  assert.equal((await readMemoryPolicy(options)).history, false)
})

test('a filesystem missing stable object identity cannot receive or reuse consent', async (t) => {
  const { options, vaultRoot, cli } = await fixture(t)
  result(cli('enable'))
  const granted = result(cli('enable-history', '--confirm-history'))
  const stat = fs.lstat
  let field
  const replacement = t.mock.method(fs, 'lstat', async (path, ...rest) => {
    const info = await stat(path, ...rest)
    if (path === vaultRoot && rest[0]?.bigint) info[field] = 0n
    return info
  })
  syncBuiltinESMExports()
  try {
    for (field of ['ino', 'birthtimeNs']) {
      await assert.rejects(
        updateMemoryPolicy({
          ...options,
          dataRoot: resolveDataRoot(join(options.home, 'other-store')),
          action: 'enable',
        }),
        { code: 'policy-identity' },
      )
      await assert.rejects(readMemoryPolicy(options), { code: 'policy-identity' })
      await assert.rejects(updateMemoryPolicy({ ...options, action: 'enable-capture' }), {
        code: 'policy-identity',
      })
    }
  } finally {
    replacement.mock.restore()
    syncBuiltinESMExports()
  }
  assert.deepEqual(await readMemoryPolicy(options), granted)
})

test('a queued revocation rechecks a grant that has not yet been published', async (t) => {
  const { file, options } = await fixture(t)
  const act = (action, extra = {}) => updateMemoryPolicy({ ...options, action, ...extra })
  await act('enable')
  const previous = await readFile(file)
  const granted = await act('enable-history', { confirmHistory: true })
  const grant = await readFile(file)
  // Stage an authentic grant just before publication under a real exclusive lock.
  const lock = file + '.lock'
  await writeFile(lock, '', { flag: 'wx', mode: 0o600 })
  await writeFile(file, previous)
  const revoking = act('disable-history')
  await delay(80)
  await writeFile(file + '.tmp', grant, { mode: 0o600 })
  await rename(file + '.tmp', file)
  await rm(lock)
  const revoked = await revoking
  assert.ok(revoked.generation > granted.generation)
  assert.equal(revoked.history, false)
  assert.deepEqual(await readMemoryPolicy(options), revoked)
})

test('a data root inside the vault is rejected before creating any directory', async (t) => {
  const { options, vaultRoot } = await fixture(t)
  await assert.rejects(
    updateMemoryPolicy({
      ...options,
      dataRoot: resolveDataRoot(vaultRoot),
      action: 'enable',
    }),
    { code: /^policy-/ },
  )
  assert.deepEqual(await readdir(vaultRoot), [])
})

test('independent processes cannot lose simultaneous exclusions or publish a partial record', async (t) => {
  const { cli, args, env, file, home } = await fixture(t)
  const first = result(cli('enable'))
  const ids = Array.from({ length: 8 }, () => randomUUID())
  const results = await Promise.all(
    ids.map((id) =>
      promisify(execFile)(process.execPath, [...args, 'exclude', id], { cwd: home, env }),
    ),
  )
  const revisions = results.map(({ stdout }) => JSON.parse(stdout).generation)
  assert.equal(new Set(revisions).size, ids.length)
  const last = result(cli('status'))
  assert.equal(last.generation, first.generation + ids.length)
  assert.deepEqual(last.excludedProjects, ids.sort())
  assert.deepEqual(await readdir(dirname(file)), ['sharing.json'])
  const originalInode = (await lstat(file, { bigint: true })).ino
  result(cli('include', ids[0]))
  assert.notEqual((await lstat(file, { bigint: true })).ino, originalInode)
})

test(
  'legacy data roots do not require new policy permissions before first use',
  { skip: process.platform === 'win32' },
  async (t) => {
    const { options } = await fixture(t)
    await mkdir(options.dataRoot, { recursive: true })
    await chmod(options.dataRoot, 0o775)
    assert.deepEqual(await readMemoryPolicy(options), empty)
    await assert.rejects(updateMemoryPolicy({ ...options, action: 'enable' }), {
      code: 'policy-permissions',
    })
  },
)

test(
  'a directory link cannot make a configured policy look like an older installation',
  { skip: skipWithoutDirectorySymlink() },
  async (t) => {
    const { options, home, env } = await fixture(t)
    await updateMemoryPolicy({ ...options, action: 'enable' })
    await rename(env.DSH_HOME, join(home, 'original'))
    const other = join(home, 'replacement')
    await mkdir(other)
    await createDirectoryLink(other, env.DSH_HOME)
    await assert.rejects(readMemoryPolicy(options), { code: /^policy-/ })
  },
)

test('a first-preview settings record keeps its capture revision until a capture-affecting change', async (t) => {
  const { options, file, cli } = await fixture(t)
  const { canonicalJson } = await import('../lib/private-state.js')
  result(cli('enable'))
  const initial = result(cli('enable-capture'))
  const record = JSON.parse(await readFile(file, 'utf8'))
  delete record.checksum
  delete record.captureGeneration
  record.schema = 1
  const bytes = JSON.stringify({ ...record, checksum: sha256Hex(canonicalJson(record)) })
  await writeFile(file, bytes)
  const restored = await readMemoryPolicy(options)
  assert.equal(restored.captureGeneration, initial.generation)
  assert.equal(await readFile(file, 'utf8'), bytes)
  const history = result(cli('enable-history', '--confirm-history'))
  assert.equal(history.captureGeneration, initial.generation)
  assert.equal(history.generation, initial.generation + 1)
  const excluded = result(cli('exclude', randomUUID()))
  assert.equal(excluded.captureGeneration, excluded.generation)
  const saved = JSON.parse(await readFile(file, 'utf8'))
  assert.equal(saved.schema, 2)
  delete saved.checksum
  for (const n of [0, excluded.generation + 1, 1.25, null]) {
    const invalid = { ...saved, captureGeneration: n }
    await writeFile(
      file,
      JSON.stringify({ ...invalid, checksum: sha256Hex(canonicalJson(invalid)) }),
    )
    await assert.rejects(readMemoryPolicy(options), { code: 'policy-invalid' })
  }
})

test('a native temporary path and its physical spelling use one verified store', async (t) => {
  // Hosted Windows runners can return RUNNER~1 for the user but an expanded
  // name from realpath. Exercise that input before resolving the temp root.
  const temp = await mkdtemp(join(tmpdir(), 'memory-alias-'))
  t.after(() => rm(temp, { recursive: true, force: true }))
  const home = await realpath(temp)
  const vaultRoot = join(home, 'Vault')
  await mkdir(vaultRoot)
  const opts = { home, vaultRoot, dataRoot: join(home, 'private', 'settings') }
  const native = {
    home: process.platform === 'win32' ? temp : home,
    vaultRoot: join(temp, 'Vault'),
    dataRoot: join(temp, 'private', 'settings'),
  }
  assert.ok(matchesDirectoryPath(native.vaultRoot, vaultRoot))
  assert.equal(matchesDirectoryPath(temp, vaultRoot), false)
  assert.equal(matchesDirectoryPath(native.dataRoot, vaultRoot), false)
  assert.deepEqual(await readMemoryPolicy(native), empty)
  await updateMemoryPolicy({ ...native, action: 'enable' })
  const granted = await updateMemoryPolicy({
    ...opts,
    action: 'enable-history',
    confirmHistory: true,
  })
  assert.deepEqual(await readMemoryPolicy(native), granted)
  if (process.platform === 'win32') {
    const other = join(home, 'vAULT')
    if ((await realpath(other).catch(() => null)) === vaultRoot)
      assert.deepEqual(await readMemoryPolicy({ ...opts, vaultRoot: other }), granted)
  }
  await updateMemoryPolicy({ ...native, action: 'disable-history' })
  assert.equal((await readMemoryPolicy(opts)).history, false)
})

test(
  'a junction cannot reuse the canonical spelling of a private store',
  {
    skip: skipWithoutDirectorySymlink(),
  },
  async (t) => {
    const { home, options, cli } = await fixture(t)
    const saved = result(cli('enable'))
    const alias = join(home, 'other name')
    await createDirectoryLink(dirname(options.dataRoot), alias)
    const redirected = { ...options, dataRoot: join(alias, 'obsidian-mem') }
    assert.equal(matchesDirectoryPath(redirected.dataRoot, options.dataRoot), false)
    await assert.rejects(readMemoryPolicy(redirected), { code: 'policy-unsafe-path' })
    assert.deepEqual(await readMemoryPolicy(options), saved)
  },
)
