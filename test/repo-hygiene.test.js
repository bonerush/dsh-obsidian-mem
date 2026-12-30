// Repository conventions that no other tool checks: the type ratchet's two
// lists, the bilingual README hash record, and the documentation's commands.
//
// The ratchet (Task 4) works by `checkJs: false` plus a `// @ts-check` marker per
// file, and that combination has exactly one hole: a marked file that is neither
// listed in `tsconfig.json`'s `files` nor imported by a listed file is never
// loaded into the program, so its marker does nothing and reports nothing. The
// two lists have to be the same set, and both halves are asserted here.
//
// The shebang assertion exists because of a measured trap: `codex/server.mjs` and
// `scripts/verify-pack.mjs` start with one, and a marker written above it is a hard
// `TS18026` (plus `TS1005`) rather than a harmless comment.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import YAML from 'yaml'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const MARKER = '// @ts-check'
/** The bilingual documentation pair; both sides carry equal authority. */
const README_PAIR = ['README.md', 'README.zh.md']
/**
 * Documents whose `npm run` references have to be real scripts.
 *
 * `AGENTS.md` is a local maintenance document — the repository ignores it (see
 * `/.gitignore`) — so a clone that has none is not a failure: the check runs over
 * whichever of these documents this checkout actually carries.
 */
const DOCUMENTS = ['AGENTS.md', 'README.md', 'README.zh.md']
/**
 * Directories that participate in the type ratchet.
 *
 * `client/` is listed although nothing in it carries a marker today: the hole this
 * test closes — a marker on a file that is neither in `tsconfig.json` nor
 * imported by a listed file — is exactly what a new marker there would fall
 * into. `client/graph-worker.js` itself stays unmarked because it runs against
 * worker globals and the program's `types` is `["node"]` alone.
 */
const SCANNED_DIRECTORIES = ['lib', 'adapters', 'scripts', 'codex', 'client', 'antigravity']

test('the suite cannot inherit a developer’s vault or workspace overrides', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'mem-runner-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await mkdir(join(dir, 'scripts'))
  await mkdir(join(dir, 'test'))
  const runner = join(dir, 'scripts', 'run-tests.mjs')
  await copyFile(join(ROOT, 'scripts', 'run-tests.mjs'), runner)
  const overrides = {
    OBSIDIAN_MEM_VAULT: join(dir, 'outside-vault'),
    OBSIDIAN_MEM_CWD: join(dir, 'outside-project'),
    OBSIDIAN_MEM_BIND_HINT: '0',
    OBSIDIAN_MEM_RECALL_MODE: 'autonomous',
    OBSIDIAN_MEM_HOOK_DEBUG: '1',
  }
  // Run only a recorder inside the real wrapper. A nested test process inherits
  // NODE_TEST_CONTEXT and may silently skip the probe if that marker is present.
  const env = { ...process.env, ...overrides }
  delete env.NODE_TEST_CONTEXT
  await writeFile(
    join(dir, 'test', 'probe.test.js'),
    `require('node:fs').writeFileSync('overrides.json', JSON.stringify(
      ${JSON.stringify(Object.keys(overrides))}.filter(key => key in process.env)
    ))`,
  )
  execFileSync(process.execPath, [runner], { cwd: dir, env })
  assert.deepEqual(JSON.parse(await readFile(join(dir, 'overrides.json'), 'utf8')), [])
})

/** The `files` list from `tsconfig.json`, as repository-relative POSIX paths. */
function configuredFiles() {
  const { files } = JSON.parse(readFileSync(join(ROOT, 'tsconfig.json'), 'utf8'))
  return [...files].sort()
}

/** Every source file under the scanned directories that carries the marker. */
function markedFiles() {
  const marked = []
  for (const directory of SCANNED_DIRECTORIES) {
    for (const name of readdirSync(join(ROOT, directory)).sort()) {
      if (!name.endsWith('.js') && !name.endsWith('.mjs')) continue
      const path = `${directory}/${name}`
      if (readFileSync(join(ROOT, path), 'utf8').includes(MARKER)) marked.push(path)
    }
  }
  return marked.sort()
}

/**
 * Git's blob hash for one byte sequence: sha1 over `blob <byte length>\0` plus it.
 *
 * Byte length, not `String.length`: these files are Chinese and English, so a
 * character count is a different number and would produce a hash that never
 * matches `git hash-object`. Computed with `node:crypto` rather than by shelling
 * out to git, so the check gives the same answer in CI and in a bare checkout.
 *
 * @param {Buffer} bytes - the blob contents.
 * @returns {string} the lowercase hex blob hash.
 */
function blobHash(bytes) {
  return createHash('sha1')
    .update(Buffer.concat([Buffer.from(`blob ${bytes.length}\0`, 'utf8'), bytes]))
    .digest('hex')
}

/**
 * The blob hashes one worktree file can legitimately have.
 *
 * A file's bytes on disk are not always the bytes git stored. With
 * `core.autocrlf=true` — measured on this Windows host — git converts CRLF to LF
 * when it adds a file and records the LF blob, while `readFileSync` hands back the
 * CRLF checkout. `README.i18n.yaml` records what `git hash-object` printed, which
 * in that case is the LF hash.
 *
 * Both candidates are computed from the file's real bytes: verbatim (the only
 * possible answer where no clean filter applies) and with CRLF turned into LF (the
 * filter `core.autocrlf=true` applies). The recorded hash must match one of them,
 * so a genuine content edit still fails — it changes both. Matching against
 * whatever the file happens to hash to would be the relaxation this avoids.
 *
 * @param {string} path - absolute path of the file.
 * @returns {{stored: string, checkedOut: string}} the raw-bytes hash and the CRLF-clean hash.
 */
function gitBlobHashes(path) {
  const checkedOut = readFileSync(path)
  // The clean filter turns CRLF into LF and leaves a lone CR alone, so this is the
  // text conversion and not a broader whitespace-normalizing pass.
  const stored = Buffer.from(checkedOut.toString('utf8').replaceAll('\r\n', '\n'), 'utf8')
  return { stored: blobHash(stored), checkedOut: blobHash(checkedOut) }
}

test('the marked files and tsconfig.json files are the same set', () => {
  const configured = configuredFiles()
  const marked = markedFiles()
  assert.deepEqual(
    configured,
    marked,
    'a marked file outside tsconfig.files is never loaded, and a listed file without a marker reports nothing',
  )
})

test('every shebang is on the first line, so a marker cannot precede one', () => {
  for (const path of markedFiles()) {
    const lines = readFileSync(join(ROOT, path), 'utf8').split('\n')
    const shebangAt = lines.findIndex((line) => line.startsWith('#!'))
    assert.ok(
      shebangAt <= 0,
      `${path}: a shebang at line ${shebangAt + 1} means something was written above it — TypeScript rejects that with TS18026`,
    )
  }
})

test('README.i18n.yaml records the current blob hash of both READMEs', () => {
  const record = YAML.parse(readFileSync(join(ROOT, 'README.i18n.yaml'), 'utf8'))
  for (const name of README_PAIR) {
    const hashes = gitBlobHashes(join(ROOT, name))
    // Either hash is a correct answer for an unedited README: `checkedOut` is what
    // the worktree bytes hash to, `stored` is what git records under autocrlf. A
    // changed README matches neither, which is what this assertion is for.
    assert.ok(
      record[name] === hashes.checkedOut || record[name] === hashes.stored,
      `${name} changed without re-recording its hash (worktree ${hashes.checkedOut}, ` +
        `git-stored ${hashes.stored}, recorded ${JSON.stringify(record[name])}); ` +
        `run git hash-object ${name} and update README.i18n.yaml`,
    )
  }
})

/**
 * The four documents that must each carry the curation switch and its approval route.
 *
 * The bilingual pair carries equal authority and both portable skill editions are
 * loaded by a real agent, so a switch documented on one side only is a language (or
 * a harness) reading a different plugin. `autoCurate` is the field a reader has to
 * find before turning automation off, and `dsh-obsidian-mem-review` is the only
 * route that can approve a parked proposal — a document that omits the second one
 * leaves "how do I approve this?" with no answer that is not a model call.
 * `bindHint` joined them with the unbound-session notice: the one injection whose
 * reader is the user rather than the project, so a document that describes the
 * notice without naming how to stop it leaves the question the notice raises with
 * no answer.
 */
const CURATION_DOCUMENTS = [
  'README.md',
  'README.zh.md',
  'skills/obsidian-mem/SKILL.md',
  'codex/marketplace/plugins/dsh-obsidian-mem/skills/obsidian-mem/SKILL.md',
  'antigravity/plugin/skills/obsidian-mem/SKILL.md',
]

test('both README sides and both skill editions name the curation switch and its approval route', () => {
  const missing = []
  for (const document of CURATION_DOCUMENTS) {
    const text = readFileSync(join(ROOT, document), 'utf8')
    for (const needle of ['autoCurate', 'dsh-obsidian-mem-review', 'bindHint']) {
      if (!text.includes(needle)) missing.push(`${document} does not name ${needle}`)
    }
  }
  assert.deepEqual(
    missing,
    [],
    'a switch documented on one side only is how one language goes stale',
  )
})

test('every npm run command named in the documentation exists', () => {
  const scripts = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).scripts
  const missing = []
  for (const document of DOCUMENTS) {
    if (!existsSync(join(ROOT, document))) continue
    const text = readFileSync(join(ROOT, document), 'utf8')
    for (const match of text.matchAll(/npm run ([a-zA-Z0-9:_-]+)/g)) {
      if (scripts[match[1]] === undefined) missing.push(`${document} names npm run ${match[1]}`)
    }
  }
  assert.deepEqual(
    missing,
    [],
    'a documented command that does not exist is worse than no documentation',
  )
})
