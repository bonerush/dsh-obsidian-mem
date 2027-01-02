// Build the two downloadable archives from the exact preview commit. This
// command never pushes refs, publishes releases or edits the source checkout.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { isBenchmarkMain } from './bench-identity.mjs'
import { parseChangelog } from './changelog-order.mjs'
import {
  listArchive,
  npmCommand,
  parsePackReport,
  verifyTarballEntries,
} from './verify-tarball.mjs'

/** Validate a canonical SemVer tag before using it as a ref or filename. */
export function previewVersion(tag) {
  const match =
    typeof tag === 'string' && /^v4\.(0|[1-9]\d*)\.(0|[1-9]\d*)-blood\.([1-9]\d*)$/u.exec(tag)
  if (!match || !match.slice(1).every((n) => Number.isSafeInteger(Number(n)))) {
    throw new Error('Expected a Blood tag such as v4.2.0-blood.1')
  }
  return tag.slice(1)
}

function git(root, ...args) {
  return execFileSync('git', ['--no-replace-objects', ...args], {
    cwd: root,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim()
}

/** Keep both ids. An annotated tag object can change without changing its commit. */
export function verifyPreviewRef(root, tag) {
  previewVersion(tag)
  const oid = (ref) => git(root, 'rev-parse', '--verify', ref)
  const commit = oid('HEAD^{commit}')
  const ref = 'refs/tags/' + tag
  const object = oid(ref)
  if (oid(ref + '^{commit}') !== commit)
    throw new Error('Blood tag does not match the checked out commit')
  if (oid('refs/remotes/origin/V4-blood^{commit}') !== commit)
    throw new Error('Tag the current origin/V4-blood tip')
  for (const name of ['V4', 'main']) {
    if (git(root, 'merge-base', commit, 'refs/remotes/origin/' + name) === commit)
      throw new Error('Refusing a Blood release from stable history')
  }
  return { commit, object }
}

/** Give the temporary export one consistent version and cumulative preview notes. */
export function stampPreview(root, tag, commit) {
  const version = previewVersion(tag)
  const read = (file) => readFileSync(join(root, file), 'utf8')
  // Release pages and the two downloads have no docs/ tree. Keep references
  // tied to their evidence even after the preview branch advances.
  const prefix = 'https://github.com/bonerush/dsh-obsidian-mem/blob/' + commit + '/'
  const pair = ['README.md', 'README.zh.md']
  for (const name of [...pair, 'CHANGELOG.md']) {
    const linked = read(name).replace(
      /\]\((?=(?:docs\/|(?:codex|antigravity)\/README\.md))/gu,
      '](' + prefix,
    )
    writeFileSync(join(root, name), linked)
  }
  const hashes = git(root, 'hash-object', '--no-filters', ...pair).split(/\r?\n/u)
  const record = read('README.i18n.yaml').replace(
    /^(README(?:\.zh)?\.md): [0-9a-f]{40}$/gmu,
    (_, name) => name + ': ' + hashes[pair.indexOf(name)],
  )
  writeFileSync(join(root, 'README.i18n.yaml'), record)
  const body = parseChangelog(read('CHANGELOG.md'))?.unreleased.join('\n').trim()
  if (!body) throw new Error('The Blood preview needs notes under ## Unreleased')
  const files = [
    'package.json',
    'package-lock.json',
    'dsh.plugin.json',
    'antigravity/plugin/plugin.json',
    'antigravity/plugin/sidecars/memory-panel/package.json',
  ]
  const manifests = files.map((file) => JSON.parse(read(file)))
  const base = manifests[0].version
  const entry = manifests[1].packages['']
  if (!/^4\.\d+\.\d+$/u.test(base) || [...manifests, entry].some((m) => m.version !== base))
    throw new Error('Preview source versions disagree or are outside V4')
  entry.version = version
  for (const [i, m] of manifests.entries()) {
    m.version = version
    writeFileSync(join(root, files[i]), JSON.stringify(m, null, 2) + '\n')
  }
  return (
    [
      '# Blood preview ' + tag,
      'Opt-in preview built from ' +
        commit +
        '. The stable release and marketplace stay on their own channel.',
      'Use the .tgz for DSH or the versioned -source.tar.gz for Codex and Antigravity. The preview has the same plugin ID as stable. Install only one at a time.',
      'Blood 并行预览版。DSH 使用 .tgz，Codex 和 Antigravity 使用带版本号的 -source.tar.gz。插件 ID 与正式版相同，请勿同时安装。',
      '## Cumulative changes from ' + base,
      body,
    ].join('\n\n') + '\n'
  )
}

function build(root, tag, destination) {
  const version = previewVersion(tag)
  const { commit, object } = verifyPreviewRef(root, tag)
  const name = 'dsh-obsidian-mem-' + version
  const dir = mkdtempSync(join(tmpdir(), 'obsidian-blood-preview-'))
  try {
    // Archive committed inputs only. Even tracked development state such as a
    // root vault pointer must stay out of the adapter source download.
    const src = join(dir, name)
    mkdirSync(src)
    const archive = join(dir, 'inputs.tar')
    const paths = [
      'package.json',
      'package-lock.json',
      'dsh.plugin.json',
      'cordis.patch.yml',
      'README.md',
      'README.zh.md',
      'README.i18n.yaml',
      'CHANGELOG.md',
      'LICENSE',
      'adapters',
      'antigravity',
      'assets',
      'blood',
      'client',
      'codex',
      'experiments',
      'lib',
      'scripts',
      'skills',
      'test',
      'tools',
      'tsconfig.json',
      'eslint.config.mjs',
      '.gitignore',
      '.prettierignore',
      '.prettierrc.json',
      '.gitattributes',
      '.github',
      '.githooks',
      'WORKFLOW.md',
    ]
    git(root, 'archive', '--format=tar', '--output=' + archive, commit, '--', ...paths)
    execFileSync('tar', ['-xf', archive, '-C', src])
    const notes = stampPreview(src, tag, commit)
    mkdirSync(destination)
    const npm = npmCommand()
    const packed = parsePackReport(
      execFileSync(
        npm.command,
        [...npm.args, 'pack', '--ignore-scripts', '--json', '--pack-destination', destination],
        { cwd: src, encoding: 'utf8' },
      ),
    )
    if (packed.filename !== name + '.tgz')
      throw new Error('Unexpected Blood package name or version')
    const file = join(destination, packed.filename)
    const contents = listArchive(file)
    if (contents.status !== 0) throw new Error(contents.error)
    const modules = readdirSync(join(src, 'lib'))
      .filter((f) => f.endsWith('.js'))
      .map((f) => 'lib/' + f)
    const errors = verifyTarballEntries(contents.entries, modules)
    if (errors.length) throw new Error(errors.join('\n'))
    for (const entry of ['package.json', 'dsh.plugin.json', 'lib/blood.wasm']) {
      const bytes = execFileSync('tar', ['-xOf', file, 'package/' + entry], {
        maxBuffer: 16 * 1024 * 1024,
      })
      if (!bytes.equals(readFileSync(join(src, entry))))
        throw new Error('Packed bytes differ for ' + entry)
    }
    const source = name + '-source.tar.gz'
    const sourceArchive = join(destination, source)
    // macOS bsdtar can emit a second AppleDouble entry per file. Require a
    // one-to-one match with tracked inputs on every platform.
    execFileSync('tar', ['-czf', sourceArchive, '-C', dir, name], {
      env: { ...process.env, COPYFILE_DISABLE: '1' },
    })
    const expected = new Set(
      git(root, 'ls-tree', '-r', '-z', '--name-only', commit, '--', ...paths)
        .split('\0')
        .filter(Boolean)
        .map((path) => name + '/' + path),
    )
    const listing = listArchive(sourceArchive)
    if (listing.status !== 0) throw new Error(listing.error)
    for (const path of listing.entries) {
      if (!path.endsWith('/') && !expected.delete(path))
        throw new Error('Unexpected file in source archive: ' + path)
    }
    if (expected.size)
      throw new Error('Incomplete source archive: ' + expected.values().next().value)
    const sums = [packed.filename, source]
      .map(
        (f) =>
          createHash('sha256')
            .update(readFileSync(join(destination, f)))
            .digest('hex') +
          '  ' +
          f +
          '\n',
      )
      .join('')
    writeFileSync(join(destination, 'SHA256SUMS'), sums)
    writeFileSync(join(destination, 'notes.md'), notes)
    writeFileSync(join(destination, 'commit.txt'), commit + '\n')
    writeFileSync(join(destination, 'tag-object.txt'), object + '\n')
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
  }
}

if (isBenchmarkMain(import.meta)) {
  if (process.argv.length !== 4)
    throw new Error('Usage: node scripts/blood-preview.mjs <tag> <new-directory>')
  build(process.cwd(), process.argv[2], resolve(process.argv[3]))
}
