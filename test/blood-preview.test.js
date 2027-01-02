import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { parse } from 'yaml'

const workflow = () =>
  parse(readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8'))
const tag = 'v4.2.0-blood.1'
const commit = 'a'.repeat(40)
const release = () => import('../scripts/blood-preview.mjs')

test('Blood recognizes only canonical V4 preview tags, never a stable or foreign ref', async () => {
  const { previewVersion } = await release()
  assert.equal(previewVersion(tag), '4.2.0-blood.1')
  assert.equal(previewVersion('v4.12.3-blood.10'), '4.12.3-blood.10')
  for (const value of [
    '4.2.0-blood.1',
    'v4.1.0',
    'v4.2.0-rc.1',
    'v4.2.0-blood',
    'v4.2.0-blood.0',
    'v4.02.0-blood.1',
    'v4.2.00-blood.1',
    'v4.2.0-blood.01',
    'v5.2.0-blood.1',
    'v4.2.0-blood.1+metadata',
    tag + '/extra',
    tag + '\n',
    'v4.99999999999999999.0-blood.1',
    'v4.2.0-blood.999999999999999999',
    'V4.2.0-Blood.1',
    null,
  ]) {
    assert.throws(() => previewVersion(value), /Blood tag/u, String(value))
  }
})

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'blood-tag-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const env = {
    ...process.env,
    HOME: root,
    USERPROFILE: root,
    GIT_CONFIG_GLOBAL: join(root, 'no-config'),
    GIT_CONFIG_NOSYSTEM: '1',
  }
  for (const k of [
    'GIT_DIR',
    'GIT_INDEX_FILE',
    'GIT_WORK_TREE',
    'GIT_COMMON_DIR',
    'GIT_OBJECT_DIRECTORY',
    'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  ])
    delete env[k]
  const git = (...args) => execFileSync('git', args, { cwd: root, env, encoding: 'utf8' }).trim()
  git('init', '-q', '-b', 'V4-blood')
  git('config', 'user.name', 'Fixture')
  git('config', 'user.email', 'fixture@example.invalid')
  const put = (file, data) =>
    writeFileSync(join(root, file), typeof data === 'string' ? data : JSON.stringify(data) + '\n')
  put('package.json', { name: 'dsh-obsidian-mem', version: '4.1.0' })
  git('add', '.')
  git('commit', '-qm', 'stable')
  const base = git('rev-parse', 'HEAD')
  git('update-ref', 'refs/remotes/origin/V4', base)
  git('update-ref', 'refs/remotes/origin/main', base)
  put(
    'CHANGELOG.md',
    '# Log\n\n## Unreleased\n\n### Added\n\n- Preview tests. [Evidence](docs/validation.md#results)\n\n## 4.1.0\n\n- Stable only.\n',
  )
  mkdirSync(join(root, 'lib'))
  put('lib/blood.wasm', 'sample')
  git('add', '.')
  git('commit', '-qm', 'preview')
  const tip = git('rev-parse', 'HEAD')
  git('update-ref', 'refs/remotes/origin/V4-blood', tip)
  return { root, git, tip, base, put }
}

test('a lightweight or annotated tag must resolve to the checked out remote preview tip', async (t) => {
  const { verifyPreviewRef } = await release()
  const { root, git, tip, base } = fixture(t)
  assert.throws(() => verifyPreviewRef(root, tag), /tag/iu)
  git('tag', tag, base)
  assert.throws(() => verifyPreviewRef(root, tag), /tag/iu)
  const second = 'v4.2.0-blood.2'
  git('tag', '-a', second, '-m', 'release candidate', tip)
  assert.equal(verifyPreviewRef(root, second).commit, tip)
  assert.equal(verifyPreviewRef(root, second).object, git('rev-parse', 'refs/tags/' + second))
  const third = 'v4.2.0-blood.3'
  git('tag', third, tip)
  assert.equal(verifyPreviewRef(root, third).object, tip)
  git('update-ref', 'refs/remotes/origin/V4-blood', base)
  assert.throws(() => verifyPreviewRef(root, second), /V4-blood/u)
  git('update-ref', 'refs/remotes/origin/V4-blood', tip)
  git('update-ref', 'refs/remotes/origin/main', tip)
  assert.throws(() => verifyPreviewRef(root, second), /stable/u)
})

test('a staged preview has one version across DSH, the MCP manifest, lock and Antigravity', async (t) => {
  const { stampPreview } = await release()
  const { root, put } = fixture(t)
  const version = '4.1.0'
  for (const name of ['README.md', 'README.zh.md'])
    put(
      name,
      '[说明](docs/guide/README.md) [local](CHANGELOG.md) [web](https://example.org/docs/a)',
    )
  put(
    'README.i18n.yaml',
    ['README.md', 'README.zh.md'].map((name) => name + ': ' + 'a'.repeat(40)).join('\n') + '\n',
  )
  mkdirSync(join(root, 'antigravity/plugin/sidecars/memory-panel'), { recursive: true })
  const manifests = [
    'package.json',
    'package-lock.json',
    'dsh.plugin.json',
    'antigravity/plugin/plugin.json',
    'antigravity/plugin/sidecars/memory-panel/package.json',
  ]
  for (const file of manifests.slice(2)) put(file, { version })
  put('package-lock.json', {
    version,
    packages: { '': { version }, 'node_modules/example': { version } },
  })
  assert.throws(() => stampPreview(root, 'v4.1.0', commit), /Blood tag/u)
  const notes = stampPreview(root, tag, commit)
  for (const f of manifests)
    assert.equal(JSON.parse(readFileSync(join(root, f))).version, tag.slice(1))
  const lock = JSON.parse(readFileSync(join(root, 'package-lock.json')))
  assert.equal(lock.packages[''].version, tag.slice(1))
  assert.equal(lock.packages['node_modules/example'].version, version)
  const base = 'https://github.com/bonerush/dsh-obsidian-mem/blob/' + commit + '/'
  for (const body of [notes, readFileSync(join(root, 'CHANGELOG.md'), 'utf8')])
    assert.ok(body.includes('[Evidence](' + base + 'docs/validation.md#results)'))
  const hashes = parse(readFileSync(join(root, 'README.i18n.yaml'), 'utf8'))
  for (const name of ['README.md', 'README.zh.md']) {
    const file = join(root, name)
    const text = readFileSync(file, 'utf8')
    assert.equal(
      text,
      '[说明](' +
        base +
        'docs/guide/README.md) [local](CHANGELOG.md) [web](https://example.org/docs/a)',
    )
    assert.equal(
      hashes[name],
      execFileSync('git', ['hash-object', '--no-filters', file], { encoding: 'utf8' }).trim(),
    )
  }
  assert.match(notes, /Preview tests\./u)
  assert.doesNotMatch(notes, /Stable only/u)
  assert.ok(notes.includes(tag) && notes.includes(commit))
  assert.match(notes, /pre-release|preview/iu)
})

test('only a new Blood tag can enter packaging after all CI checks, with a separate publisher', () => {
  const { jobs, permissions } = workflow()
  assert.deepEqual(permissions, { contents: 'read' })
  const pack = jobs['blood-package'],
    publish = jobs['blood-preview']
  assert.ok(pack && publish)
  assert.equal(pack.needs, 'check')
  for (const condition of [
    "github.event_name == 'push'",
    "github.ref_type == 'tag'",
    'github.event.created',
    '!github.event.deleted',
    '!github.event.forced',
    "startsWith(github.ref_name, 'v4.')",
    "contains(github.ref_name, '-blood.')",
  ])
    assert.ok(pack.if.includes(condition), condition)
  assert.equal(pack.permissions?.contents ?? permissions.contents, 'read')
  assert.equal(
    pack.steps.find((s) => s.uses?.startsWith('actions/checkout@')).with['fetch-depth'],
    0,
  )
  assert.ok(pack.steps.some((s) => s.run?.includes('node scripts/blood-preview.mjs')))
  assert.ok(pack.steps.some((s) => s.run?.includes('npm run blood:parity')))
  assert.equal(publish.needs, 'blood-package')
  assert.deepEqual(publish.permissions, { contents: 'write' })
  assert.ok(!publish.steps.some((s) => s.uses?.startsWith('actions/checkout@')))
  const code = publish.steps.map((s) => s.run).join('\n')
  for (const flag of [
    '--verify-tag',
    '--prerelease',
    '--latest=false',
    'V4-blood',
    'gh release create',
    'shasum -a 256 -c',
  ])
    assert.ok(code.includes(flag), flag)
  assert.doesNotMatch(
    JSON.stringify([pack, publish]),
    /MARKETPLACE_TOKEN|marketplace-entry|npm publish|git push|--clobber|release edit|release upload|workflow_dispatch/iu,
  )
  const stable = parse(
    readFileSync(new URL('../.github/workflows/release.yml', import.meta.url), 'utf8'),
  )
  assert.deepEqual(stable.on.push.branches, ['main'])
  assert.equal(stable.on.push.tags, undefined)
})

test(
  'publication rechecks branch and tag, rejects duplicate releases and never updates Latest',
  { skip: process.platform === 'win32' },
  (t) => {
    const job = workflow().jobs['blood-preview']
    const run = job.steps.find((s) => s.run?.includes('gh release create')).run
    const dir = mkdtempSync(join(tmpdir(), 'blood-publish-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const name = 'dsh-obsidian-mem-' + tag.slice(1)
    const object = 'b'.repeat(40)
    const files = [name + '.tgz', name + '-source.tar.gz']
    const sum = createHash('sha256').update('verified').digest('hex')
    for (const file of files) writeFileSync(join(dir, file), 'verified')
    writeFileSync(join(dir, 'SHA256SUMS'), files.map((f) => sum + '  ' + f + '\n').join(''))
    writeFileSync(join(dir, 'notes.md'), 'Blood preview')
    writeFileSync(join(dir, 'commit.txt'), commit + '\n')
    writeFileSync(join(dir, 'tag-object.txt'), object + '\n')
    const stub = join(dir, 'gh')
    writeFileSync(
      stub,
      `#!/bin/bash
case "$1 $2" in
 'api repos/owner/repo/git/ref/heads/V4-blood') echo "$BRANCH_SHA";;
 "api repos/owner/repo/git/ref/tags/$GITHUB_REF_NAME") echo "$TAG_OID";;
 'release view') exit "$NOT_FOUND";;
 'release create') printf '%s\\n' "$@" > invocation;;
 *) exit 94;;
esac
`,
      { mode: 0o755 },
    )
    const env = {
      PATH: dir + ':/usr/bin:/bin',
      HOME: dir,
      GITHUB_REPOSITORY: 'owner/repo',
      GITHUB_REF_NAME: tag,
      GITHUB_SHA: commit,
      BRANCH_SHA: commit,
      TAG_OID: object,
      NOT_FOUND: '1',
    }
    const call = (changes = {}) =>
      spawnSync('bash', ['-c', run], { cwd: dir, env: { ...env, ...changes }, encoding: 'utf8' })
    for (const changes of [
      { BRANCH_SHA: object },
      { TAG_OID: commit },
      { NOT_FOUND: '0' },
      { GITHUB_SHA: 'd'.repeat(40) },
      { GITHUB_REF_NAME: 'v4.2.0' },
    ]) {
      const response = call(changes)
      assert.notEqual(
        response.status,
        0,
        JSON.stringify({ changes, log: response.stdout, error: response.stderr }),
      )
      assert.ok(!existsSync(join(dir, 'invocation')))
    }
    writeFileSync(join(dir, files[1]), 'changed')
    assert.notEqual(call().status, 0)
    assert.ok(!existsSync(join(dir, 'invocation')))
    writeFileSync(join(dir, files[1]), 'verified')
    const result = call()
    assert.equal(result.status, 0, result.stderr)
    const args = readFileSync(join(dir, 'invocation'), 'utf8').split('\n')
    for (const a of [tag, '--verify-tag', '--latest=false', '--prerelease', ...files, 'SHA256SUMS'])
      assert.ok(args.includes(a), a)
  },
)
