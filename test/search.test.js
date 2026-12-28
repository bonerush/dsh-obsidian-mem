// Task 9: the rebuildable search index and safe retrieval.
//
// Every case runs against a REAL throwaway vault (a byte-for-byte copy of
// `test/fixtures/search/corpus/`) and a REAL throwaway data root, so the index,
// its quarantine path and its file layout under test are the production ones.
// Nothing here reads or writes the user's real `~/.dsh`; the one case that
// exercises the production `resolveDataRoot()` derivation points `DSH_HOME` at a
// temporary directory first and restores it afterwards.
//
// The corpus is fixed and self-describing (`corpus.json` names the role of every
// file), so every case can assert exact SQLite filtering and explainable ranking.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { getEventListeners } from 'node:events'
import { existsSync } from 'node:fs'
import {
  cp,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  stat,
  utimes,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  INDEX_SCHEMA_VERSION,
  IndexError,
  MAX_NOTE_BYTES,
  MAX_QUERY_TOKENS,
  buildMatchQuery,
  indexFilePath,
  indexText,
  isIndexableRelativePath,
  openIndex,
  planQuery,
  SUPERSEDED_STATUSES,
  tokenSourceStatement,
} from '../lib/index-db.js'
import { FOCUS_LOOKUP } from '../lib/recall-focus.js'
import {
  TITLE_TWIN_OVERLAP,
  findTitleTwin,
  readNote,
  resolveScope,
  searchNotes,
  titleOverlap,
} from '../lib/search.js'
import { newTransactionId, runTransaction } from '../lib/vault.js'
import { createDirectoryLink, registerTreeCleanup } from './platform-capabilities.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const FIXTURES = join(HERE, 'fixtures', 'search')
const CORPUS_ROOT = join(FIXTURES, 'corpus')
const CORPUS = JSON.parse(await readFile(join(FIXTURES, 'corpus.json'), 'utf8'))

const ALPHA = CORPUS.projects.alpha.projectId
const BETA = CORPUS.projects.beta.projectId
const ALPHA_DIR = CORPUS.projects.alpha.dir
const N = CORPUS.notes
const Q = CORPUS.queries
const E = CORPUS.expected

/** `node:sqlite` is a hard requirement of the SQLite backend only; the scan backend must work without it. */
const HAS_SQLITE = await (async () => {
  try {
    const { DatabaseSync } = await import('node:sqlite')
    const db = new DatabaseSync(':memory:')
    db.exec('CREATE VIRTUAL TABLE probe USING fts5(x)')
    db.close()
    return true
  } catch {
    return false
  }
})()

const at = (vault, relative) => join(vault, ...relative.split('/'))
const sha256 = (value) => createHash('sha256').update(value).digest('hex')
const paths = (hits) => hits.map((hit) => hit.path)
const sorted = (hits) => paths(hits).slice().sort()

async function exists(path) {
  try {
    await stat(path)
    return true
  } catch (error) {
    if (error.code === 'ENOENT') return false
    throw error
  }
}

/**
 * A throwaway vault (the corpus, copied) plus a throwaway data root.
 *
 * `open` registers every index it hands out, so one `after` hook closes them all
 * before deleting the temporary tree.
 */
async function harness(t) {
  const root = await mkdtemp(join(tmpdir(), 'obsidian-mem-t9-'))
  const vault = join(root, 'vault')
  const dataRoot = join(root, 'data')
  await cp(CORPUS_ROOT, vault, { recursive: true })
  await mkdir(dataRoot, { recursive: true })
  const indexes = []
  // The tree is removed only after every index was closed: on Windows deleting a
  // directory that still holds an open SQLite handle fails with EBUSY.
  const onCleanup = registerTreeCleanup(t, root)
  onCleanup(async () => {
    for (const index of indexes) await index.close().catch(() => {})
  })
  const open = async (options = {}) => {
    const index = await openIndex({
      vaultRoot: vault,
      dataRoot,
      backend: 'sqlite',
      projectId: ALPHA,
      ...options,
    })
    indexes.push(index)
    return index
  }
  // An index a case opens itself is closed by the same disposer, so it can never
  // outlive the tree it holds a handle in.
  const track = (index) => {
    indexes.push(index)
    return index
  }
  return { root, vault, dataRoot, open, track }
}

/** Wait for the ready barrier and fail loudly with the returned status. */
async function ready(index, timeoutMs = 10_000) {
  const status = await index.waitReady(undefined, timeoutMs)
  assert.equal(status.ready, true, `index did not become ready: ${JSON.stringify(status)}`)
  return status
}

/** A second project used by the bound/paging regressions; its vault is built in-test. */
const PAGED_ID = '2b3c4d5e-6f70-4182-9a3b-4c5d6e7f8091'
const PAGED_DIR = `Projects/paged--${PAGED_ID.slice(0, 8)}`
/**
 * The path-order prefix of the paging vault. `Docs/sub/*` sorts before
 * `Docs/zzz-shallow.md`, while the *scan* inserts the shallow file first — so a
 * rowid/unordered read and a path-ordered read return different first rows.
 */
const PAGED_DEEP_FIRST = `${PAGED_DIR}/Docs/sub/aaa-deep.md`
const PAGED_DEEP_LAST = `${PAGED_DIR}/Docs/sub/ddd-deep.md`
const PAGED_SHALLOW = `${PAGED_DIR}/Docs/zzz-shallow.md`

/**
 * Build the paging vault: five active notes, `器` in the path-first and
 * path-fourth notes only, and an insertion order that differs from path order.
 */
async function pagedHarness(t, indexOptions = {}) {
  const root = await mkdtemp(join(tmpdir(), 'obsidian-mem-t9-paged-'))
  const vault = join(root, 'vault')
  const dataRoot = join(root, 'data')
  await mkdir(join(vault, PAGED_DIR, 'Docs', 'sub'), { recursive: true })
  const note = (title, body) => `---
type: "doc"
title: "${title}"
status: "active"
project: "${PAGED_ID}"
---
# ${title}

${body}
`
  await writeFile(at(vault, PAGED_SHALLOW), note('浅层', '浅层的普通说明。'))
  await writeFile(at(vault, PAGED_DEEP_FIRST), note('首个', '第一个深层的说明，含 器 字。'))
  await writeFile(
    at(vault, `${PAGED_DIR}/Docs/sub/bbb-deep.md`),
    note('第二', '第二个深层的说明。'),
  )
  await writeFile(
    at(vault, `${PAGED_DIR}/Docs/sub/ccc-deep.md`),
    note('第三', '第三个深层的说明。'),
  )
  await writeFile(at(vault, PAGED_DEEP_LAST), note('第四', '第四个深层的说明，亦含 器 字。'))
  const index = await openIndex({
    vaultRoot: vault,
    dataRoot,
    backend: 'sqlite',
    projectId: PAGED_ID,
    ...indexOptions,
  })
  // Index closed first, tree removed last (Windows: an open handle on the tree
  // makes the removal fail with EBUSY).
  const onCleanup = registerTreeCleanup(t, root)
  onCleanup(async () => index.close().catch(() => {}))
  return {
    root,
    vault,
    dataRoot,
    index,
    open: (options) =>
      openIndex({ vaultRoot: vault, dataRoot, backend: 'sqlite', projectId: PAGED_ID, ...options }),
  }
}

/** A third project whose match set is wider than the default candidate window. */
const WINDOW_ID = '3c4d5e6f-7081-4293-8a4b-5c6d7e8f9012'
const WINDOW_DIR = `Projects/win--${WINDOW_ID.slice(0, 8)}`
const WINDOW_EXACT = `${WINDOW_DIR}/Docs/n39.md`

/**
 * Build a vault with 40 in-scope notes containing `器`, where the path-last note
 * carries `器` as its exact title and therefore wins as soon as it is scored.
 */
async function windowHarness(t, indexOptions = {}) {
  const root = await mkdtemp(join(tmpdir(), 'obsidian-mem-t9-window-'))
  const vault = join(root, 'vault')
  const dataRoot = join(root, 'data')
  await mkdir(join(vault, WINDOW_DIR, 'Docs'), { recursive: true })
  for (let i = 0; i < 40; i += 1) {
    const name = `n${String(i).padStart(2, '0')}`
    const title = i === 39 ? '器' : name
    await writeFile(
      at(vault, `${WINDOW_DIR}/Docs/${name}.md`),
      `---\ntype: "doc"\ntitle: "${title}"\nstatus: "active"\nproject: "${WINDOW_ID}"\n---\n# ${title}\n\n第 ${name} 条，含 器 字。\n`,
    )
  }
  const open = (options = {}) =>
    openIndex({
      vaultRoot: vault,
      dataRoot,
      backend: 'sqlite',
      projectId: WINDOW_ID,
      ...indexOptions,
      ...options,
    })
  const index = await open()
  const onCleanup = registerTreeCleanup(t, root)
  onCleanup(async () => index.close().catch(() => {}))
  return { root, vault, dataRoot, index, open }
}

/** A fourth project whose path order differs between UTF-16 and code-point order. */
const WIDECHAR_ID = '4d5e6f70-8192-43a4-9b5c-6d7e8f901a23'
const WIDECHAR_DIR = `Projects/wide--${WIDECHAR_ID.slice(0, 8)}`
/**
 * Code-point (and therefore SQLite BINARY) first: U+FF01 sorts below U+1F3B5.
 * A UTF-16 comparison instead sees the surrogate 0xD83C, which sorts *below*
 * U+FF01, so it would take the other path first.
 */
const WIDECHAR_FIRST = `${WIDECHAR_DIR}/Docs/！.md`
/** UTF-16 first (surrogate 0xD83C < 0xFF01), which is the wrong prefix. */
const WIDECHAR_UTF16_FIRST = `${WIDECHAR_DIR}/Docs/🎵.md`

/**
 * Build a vault whose two notes order differently under UTF-16 code units and
 * under code points, so the bounded substring prefix reveals which comparison a
 * backend uses.
 */
async function widecharHarness(t, indexOptions = {}) {
  const root = await mkdtemp(join(tmpdir(), 'obsidian-mem-t9-wide-'))
  const vault = join(root, 'vault')
  const dataRoot = join(root, 'data')
  await mkdir(join(vault, WIDECHAR_DIR, 'Docs'), { recursive: true })
  const note = (title) =>
    `---\ntype: "doc"\ntitle: "${title}"\nstatus: "active"\nproject: "${WIDECHAR_ID}"\n---\n# ${title}\n\n正文含 器 字。\n`
  await writeFile(at(vault, WIDECHAR_FIRST), note('！'))
  await writeFile(at(vault, WIDECHAR_UTF16_FIRST), note('🎵'))
  const open = (options = {}) =>
    openIndex({
      vaultRoot: vault,
      dataRoot,
      backend: 'sqlite',
      projectId: WIDECHAR_ID,
      ...indexOptions,
      ...options,
    })
  const index = await open()
  const onCleanup = registerTreeCleanup(t, root)
  onCleanup(async () => index.close().catch(() => {}))
  return { root, vault, dataRoot, index, open }
}

/** The human-readable reasons a hit sorted where it did (spec §7 "可解释的排序信号"). */
function reasons(hit) {
  const s = hit.signals
  return [
    s.titleExact && 'title-exact',
    s.titleContains && 'title-contains',
    s.phraseContains && 'phrase',
    s.substringMatch && 'substring',
    s.tokenHits > 0 && `tokens:${s.tokenHits}`,
    s.history && 'history',
    s.typeWeight > 0 && `type:${s.typeWeight}`,
  ].filter(Boolean)
}

// ---------------------------------------------------------------------------
// Step 1: the fixed corpus, its location contract and the ready barrier
// ---------------------------------------------------------------------------

test('the fixed corpus is complete and the index lives under the data root, never in the vault', async (t) => {
  const h = await harness(t)
  for (const relative of [...Object.values(N), ...Object.values(CORPUS.excluded)]) {
    assert.ok(await exists(at(h.vault, relative)), `corpus is missing ${relative}`)
  }

  const index = await h.open()
  await ready(index)
  const expected = join(h.dataRoot, 'index', `index-${sha256(await realpath(h.vault))}.db`)
  assert.equal(index.status().dbPath, expected)
  assert.equal(await indexFilePath(h.vault, h.dataRoot), expected)
  assert.equal(
    await exists(join(h.vault, 'index')),
    false,
    'the vault must not learn the index exists',
  )
  assert.ok(!(await readdir(h.vault)).includes('index'))
  // The vault is also untouched byte-wise: a scan never writes to it.
  assert.equal(
    await readFile(at(h.vault, N.user), 'utf8'),
    await readFile(at(CORPUS_ROOT, N.user), 'utf8'),
  )
})

test('the first scan yields in batches; a timed-out waitReady is an explicit not-ready, never an empty result', async (t) => {
  const h = await harness(t)
  let yields = 0
  const index = await h.open({
    yieldToEventLoop: async () => {
      yields += 1
      await delay(5)
    },
    batchSize: 3,
  })
  let ticks = 0
  const timer = setInterval(() => {
    ticks += 1
  }, 1)
  let early
  try {
    early = await index.waitReady(undefined, 1)
    await ready(index)
  } finally {
    clearInterval(timer)
  }
  assert.equal(early.ready, false, 'a 1ms timeout cannot have finished a batched first scan')
  assert.match(String(early.reason), /not-ready|scan/i)
  assert.equal(early.backend, 'sqlite')
  assert.ok(early.reason.length > 0, 'the not-ready status must say why')
  assert.ok(yields >= 2, `the first scan must yield in batches (yields=${yields})`)
  assert.ok(ticks > 0, 'the host event loop must have run while the first scan was in progress')
  assert.equal(index.status().ready, true)
})

test('production derives the index root from DSH_HOME and never from the vault', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'obsidian-mem-t9-home-'))
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  const vault = join(home, 'vault')
  await cp(CORPUS_ROOT, vault, { recursive: true })
  const index = await openIndex({ vaultRoot: vault, backend: 'sqlite', projectId: ALPHA })
  const onCleanup = registerTreeCleanup(t, home)
  onCleanup(async () => {
    await index.close().catch(() => {})
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
  })
  await ready(index)
  const expected = join(
    home,
    'data',
    'obsidian-mem',
    'index',
    `index-${sha256(await realpath(vault))}.db`,
  )
  assert.equal(index.status().dbPath, expected)
  assert.ok(existsSync(expected))
})

test('a data root inside the vault is refused', async (t) => {
  const h = await harness(t)
  await assert.rejects(
    () =>
      openIndex({
        vaultRoot: h.vault,
        dataRoot: join(h.vault, 'cache'),
        backend: 'sqlite',
        projectId: ALPHA,
      }),
    (error) => error instanceof IndexError && error.code === 'index-inside-vault',
  )
})

// ---------------------------------------------------------------------------
// Step 4: retrieval semantics on the fixed corpus
// ---------------------------------------------------------------------------

test('project scope returns the explainable first hits and excludes history by default', async (t) => {
  const h = await harness(t)
  const index = await h.open()
  await ready(index)

  const hits = await searchNotes(index, {
    query: Q.threeCharCjk,
    scope: 'project',
    projectId: ALPHA,
    limit: 8,
  })
  assert.equal(hits[0].projectId, ALPHA)
  assert.equal(hits[0].path, N.alphaExactTitle, 'the exact title match must win')
  assert.equal(
    hits.some((hit) => hit.status === 'superseded'),
    false,
  )
  assert.equal(
    hits.some((hit) => hit.status === 'archived'),
    false,
  )
  assert.equal(hits.length, E.projectScopeThreeChar.length)
  assert.deepEqual(sorted(hits), [...E.projectScopeThreeChar].sort())
  for (const [i, hit] of hits.entries()) {
    if (i > 0)
      assert.ok(hits[i - 1].score >= hit.score, 'hits must be ordered by non-increasing score')
    assert.ok(reasons(hit).length > 0, `hit ${hit.path} has no explanation`)
    // Attribution is the frontmatter id when it exists and the project directory
    // (which is the authoritative location) when the frontmatter does not parse.
    assert.ok(
      hit.projectId === ALPHA || hit.projectDirId8 === ALPHA.slice(0, 8),
      `hit ${hit.path} left the bound project`,
    )
    assert.match(hit.snippet, /调度/)
    assert.equal(typeof hit.signals.bm25, 'number')
  }
  assert.deepEqual(reasons(hits[0]).sort(), ['phrase', 'title-exact', 'tokens:2', 'type:2'])

  const history = await searchNotes(index, {
    query: Q.threeCharCjk,
    scope: 'project',
    projectId: ALPHA,
    includeHistory: true,
    limit: 20,
  })
  assert.deepEqual(sorted(history), [...E.projectScopeThreeCharWithHistory].sort())
  const superseded = history.find((hit) => hit.path === N.alphaDecisionSuperseded)
  assert.equal(superseded.status, 'superseded')
  assert.equal(superseded.signals.history, true)
})

test('duplicate titles stay distinct: scope decides which same-titled note is visible', async (t) => {
  const h = await harness(t)
  const index = await h.open()
  await ready(index)

  const project = await searchNotes(index, {
    query: CORPUS.duplicateTitle,
    scope: 'project',
    projectId: ALPHA,
    limit: 1,
  })
  assert.deepEqual(paths(project), [N.alphaDecision])
  assert.equal(project[0].title, CORPUS.duplicateTitle)
  assert.equal(project[0].id, 'dec-5d46ff43-1bf8-496d-8b9f-c11e89d4e2aa')
  assert.equal(project[0].signals.titleExact, true)
  const inProject = await searchNotes(index, {
    query: CORPUS.duplicateTitle,
    scope: 'project',
    projectId: ALPHA,
    limit: 20,
  })
  assert.equal(
    paths(inProject).includes(N.betaDecision),
    false,
    'a same-titled note in another project must stay invisible',
  )
  assert.equal(
    paths(inProject).includes(N.alphaDecisionSuperseded),
    false,
    'the superseded same-titled note is history',
  )
  assert.equal(inProject[0].path, N.alphaDecision)

  // The two same-titled notes outrank every note that merely shares a bigram,
  // so the top two of the cross-project scope are exactly the duplicates.
  const all = await searchNotes(index, { query: CORPUS.duplicateTitle, scope: 'all', limit: 2 })
  assert.deepEqual(sorted(all), [...E.allScopeDuplicateTitle].sort())
  assert.deepEqual(new Set(all.map((hit) => hit.projectId)), new Set([ALPHA, BETA]))
  assert.deepEqual(new Set(all.map((hit) => hit.title)), new Set([CORPUS.duplicateTitle]))
  assert.ok(all.every((hit) => hit.signals.titleExact === true))
})

test('the scope matrix isolates projects, global memory and the read-only user file', async (t) => {
  const h = await harness(t)
  const index = await h.open()
  await ready(index)

  // project: only the bound project, and a different projectId is refused outright
  const project = await searchNotes(index, {
    query: Q.threeCharCjk,
    scope: 'project',
    projectId: ALPHA,
    limit: 20,
  })
  assert.ok(project.length > 0)
  assert.ok(
    project.every((hit) => hit.path.startsWith(`${ALPHA_DIR}/`)),
    'project scope must not cross projects',
  )
  await assert.rejects(
    () => searchNotes(index, { query: Q.threeCharCjk, scope: 'project', projectId: BETA }),
    (error) => error instanceof IndexError && error.code === 'project-mismatch',
  )

  // global: Methods/ plus the read-only `_meta/user.md`, nothing else
  const method = await searchNotes(index, { query: Q.methodWord, scope: 'global', limit: 20 })
  assert.deepEqual(paths(method), E.globalScopeMethodWord)
  const user = await searchNotes(index, { query: Q.userWord, scope: 'global', limit: 20 })
  assert.deepEqual(paths(user), E.globalScopeUserWord)
  const globalAll = await searchNotes(index, { query: Q.threeCharCjk, scope: 'global', limit: 20 })
  assert.ok(
    globalAll.every((hit) => hit.path.startsWith('Methods/') || hit.path === '_meta/user.md'),
  )
  // a projectId carries no meaning in the global scope, so it is ignored rather than refused
  const ignored = await searchNotes(index, {
    query: Q.methodWord,
    scope: 'global',
    projectId: BETA,
    limit: 20,
  })
  assert.deepEqual(paths(ignored), E.globalScopeMethodWord)

  // all: crosses projects, still honours an explicit projectId filter
  const all = await searchNotes(index, { query: Q.threeCharCjk, scope: 'all', limit: 20 })
  const allPaths = sorted(all)
  assert.ok(allPaths.includes(N.alphaDecision))
  assert.ok(allPaths.includes(N.betaDecision))
  assert.ok(all[0].signals !== undefined)
  const beta = await searchNotes(index, {
    query: Q.threeCharCjk,
    scope: 'all',
    projectId: BETA,
    limit: 20,
  })
  assert.deepEqual(sorted(beta), [N.betaDecision, N.betaEnglish].sort())
  // ...and the cross-project corpus is reachable through `all` as well
  assert.deepEqual(
    paths(await searchNotes(index, { query: Q.methodWord, scope: 'all', limit: 20 })),
    [N.method],
  )
  assert.ok(
    paths(await searchNotes(index, { query: Q.userWord, scope: 'all', limit: 20 })).includes(
      N.user,
    ),
  )

  // shared `_meta/` plumbing is never retrievable, in any scope
  for (const [marker, path] of Object.entries(CORPUS.excludedMarkers)) {
    const hits = await searchNotes(index, { query: marker, scope: 'all', limit: 20 })
    assert.equal(
      paths(hits).includes(path),
      false,
      `${path} must not be indexed (marker ${marker})`,
    )
  }
  assert.deepEqual(await searchNotes(index, { query: '收据', scope: 'all' }), [])

  // an unbound context has no project scope at all
  const unbound = await h.open({ projectId: undefined })
  await ready(unbound)
  await assert.rejects(
    () => searchNotes(unbound, { query: Q.threeCharCjk, scope: 'project' }),
    (error) => error instanceof IndexError && error.code === 'project-unbound',
  )
  assert.ok((await searchNotes(unbound, { query: Q.methodWord, scope: 'global' })).length > 0)
})

test('CJK is pre-tokenised on both sides: a two-character query matches because of our bigrams, not FTS5', async (t) => {
  const h = await harness(t)
  const index = await h.open()
  await ready(index)

  assert.deepEqual(indexText('调度器'), ['调度', '度器'])
  assert.deepEqual(indexText('Scheduler 调度'), ['scheduler', '调度'])

  // The measured P0 fact, re-confirmed here as the reason the index exists:
  // FTS5's unicode61 makes a whole CJK run one token, so a raw two-character
  // query returns nothing.
  if (HAS_SQLITE) {
    const { DatabaseSync } = await import('node:sqlite')
    const raw = new DatabaseSync(':memory:')
    raw.exec("CREATE VIRTUAL TABLE raw USING fts5(x, tokenize='unicode61')")
    raw.exec("INSERT INTO raw(x) VALUES('调度器改为可插拔后端')")
    const count = raw.prepare('SELECT count(*) AS c FROM raw WHERE raw MATCH ?').get('"调度"').c
    raw.close()
    assert.equal(
      count,
      0,
      'raw FTS5 finds no two-character CJK query; the index must not rely on it',
    )
  }

  const three = await searchNotes(index, {
    query: Q.threeCharCjk,
    scope: 'project',
    projectId: ALPHA,
    limit: 20,
  })
  const two = await searchNotes(index, {
    query: Q.twoCharCjk,
    scope: 'project',
    projectId: ALPHA,
    limit: 20,
  })
  assert.ok(three.length > 0)
  assert.ok(
    two.length > 0,
    'a two-character CJK query must work through the shared bigram tokenizer',
  )
  assert.ok(two.every((hit) => hit.signals.tokenHits > 0))

  // A single CJK character has no bigram, so it takes the bounded substring branch.
  const single = await searchNotes(index, {
    query: Q.singleCharCjk,
    scope: 'project',
    projectId: ALPHA,
    limit: 20,
  })
  assert.ok(single.length > 0, 'single CJK characters must still be findable')
  assert.ok(single.every((hit) => hit.signals.matchedBy === 'substring'))
  assert.ok(single.every((hit) => hit.snippet.includes(Q.singleCharCjk)))
})

test('dangerous FTS operator input is data, never syntax', async (t) => {
  const h = await harness(t)
  const index = await h.open()
  await ready(index)

  const dangerous = [
    '"',
    '*',
    '-',
    'NEAR',
    'NEAR/2',
    '"调度器" OR *',
    '-调度器',
    '调度*',
    'a NOT b',
    '^',
    '---',
    '(((',
    '))',
    '调度器 AND',
    '标题:',
    '"',
    '\\',
    "O'Brien",
    'wildcard* NEAR/3 -x',
  ]
  for (const query of dangerous) {
    const hits = await searchNotes(index, { query, scope: 'all', limit: 8 })
    assert.ok(Array.isArray(hits), `${query} must return an array`)
    for (const hit of hits) assert.ok(await exists(at(h.vault, hit.path)))
  }
  // A query with nothing FTS5 can index is "searched and found nothing", not an error.
  assert.deepEqual(await searchNotes(index, { query: '(((', scope: 'all' }), [])
  // the literal word inside a note is still findable
  const near = await searchNotes(index, { query: Q.dangerLiteral, scope: 'all', limit: 8 })
  assert.ok(paths(near).includes(N.alphaDangerousOperators))
  // a query far past the token cap is truncated, not rejected
  const flooded = await searchNotes(index, {
    query: new Array(200).fill('调度器').join(' '),
    scope: 'all',
    limit: 8,
  })
  assert.ok(Array.isArray(flooded))
})

test('a note with broken frontmatter is still plain-text searchable and keeps its project attribution', async (t) => {
  const h = await harness(t)
  const index = await h.open()
  await ready(index)

  const hits = await searchNotes(index, {
    query: Q.brokenWord,
    scope: 'project',
    projectId: ALPHA,
    limit: 8,
  })
  assert.deepEqual(paths(hits), [N.alphaBrokenFrontmatter])
  assert.equal(hits[0].title, null)
  assert.equal(hits[0].type, null)
  assert.equal(hits[0].status, null)
  assert.equal(hits[0].signals.frontmatterBroken, true)
  assert.equal(hits[0].projectDirId8, ALPHA.slice(0, 8))

  const note = await readNote(h.vault, N.alphaBrokenFrontmatter)
  assert.equal(note.frontmatter, null)
  assert.equal(note.parseError.code, 'invalid-yaml')
  assert.match(note.body, /断链笔记/, 'the whole file stays searchable as plain text')
  assert.equal(note.hash, sha256(await readFile(at(h.vault, N.alphaBrokenFrontmatter))))
})

test('a same-mtime, same-size external rewrite is never trusted from the cache', async (t) => {
  const h = await harness(t)
  const index = await h.open()
  await ready(index)
  const file = at(h.vault, N.alphaExternalRewrite)

  // Pin an integer mtime so the rewrite below can be restored exactly.
  await utimes(file, 1_700_000_000, 1_700_000_000)
  const before = await index.refresh()
  assert.equal(before.ok, true)
  const beforeStat = await stat(file, { bigint: true })

  const original = await readFile(file, 'utf8')
  const rewritten = original.replace(Q.rewriteBefore, Q.rewriteAfter)
  assert.notEqual(rewritten, original)
  assert.equal(
    Buffer.byteLength(rewritten),
    Buffer.byteLength(original),
    'the rewrite must keep the byte length identical',
  )
  await writeFile(file, rewritten)
  await utimes(file, 1_700_000_000, 1_700_000_000)
  const afterStat = await stat(file, { bigint: true })
  assert.equal(afterStat.size, beforeStat.size, 'size must be unchanged')
  assert.equal(afterStat.mtimeNs, beforeStat.mtimeNs, 'mtime must be unchanged')

  // The cheap mtime+size candidate filter legitimately misses it...
  const incremental = await index.refresh()
  assert.equal(incremental.updated, 0)
  assert.ok(incremental.unchanged >= 1)

  // ...so the stale cache body must never be returned for the old phrase...
  const stale = await searchNotes(index, {
    query: Q.rewriteBefore,
    scope: 'project',
    projectId: ALPHA,
    limit: 20,
  })
  assert.equal(
    paths(stale).includes(N.alphaExternalRewrite),
    false,
    'a cache hit whose source hash changed must be re-read, not trusted',
  )

  // ...and the read-triggered revalidation converges the index onto the new bytes.
  const fresh = await searchNotes(index, {
    query: Q.rewriteAfter,
    scope: 'project',
    projectId: ALPHA,
    limit: 20,
  })
  assert.deepEqual(paths(fresh), [N.alphaExternalRewrite])
  assert.match(fresh[0].snippet, /绿色办法/)
  assert.equal(fresh[0].hash, sha256(await readFile(file)))

  // A forced full verification also picks the change up for the next query.
  await utimes(file, 1_700_000_000, 1_700_000_000)
  const full = await index.refresh({ full: true })
  assert.equal(full.full, true)
})

test('a deleted source disappears from results and its cached body is never served', async (t) => {
  const h = await harness(t)
  const index = await h.open()
  await ready(index)
  assert.ok(
    paths(
      await searchNotes(index, { query: Q.deletedWord, scope: 'project', projectId: ALPHA }),
    ).includes(N.alphaDeleted),
  )

  // A hit whose source vanished is dropped by the read-before-trust step, so the
  // cached body is never served even before any refresh runs.
  await rm(at(h.vault, N.alphaDeleted))
  const hits = await searchNotes(index, {
    query: Q.deletedWord,
    scope: 'project',
    projectId: ALPHA,
    limit: 20,
  })
  assert.equal(paths(hits).includes(N.alphaDeleted), false)

  // A file deleted without an intervening hit is removed by the next scan.
  await rm(at(h.vault, N.alphaGotcha))
  const summary = await index.refresh()
  assert.equal(summary.ok, true)
  assert.equal(summary.removed, 1)
  assert.equal(
    paths(
      await searchNotes(index, { query: '死锁', scope: 'project', projectId: ALPHA, limit: 20 }),
    ).includes(N.alphaGotcha),
    false,
  )
})

test('readNote re-reads the source, refuses internal and oversized paths, and can slice a section', async (t) => {
  const h = await harness(t)
  const index = await h.open()
  await ready(index)

  const note = await readNote(h.vault, N.alphaLog, '20260922-155100-a1b2')
  assert.equal(note.path, N.alphaLog)
  assert.equal(note.title, '2026-09-22 会话日志')
  assert.equal(note.section, '20260922-155100-a1b2')
  assert.match(note.sectionBody, /排查调度器延迟问题/)
  assert.equal(note.hash, sha256(await readFile(at(h.vault, N.alphaLog))))
  await assert.rejects(
    () => readNote(h.vault, N.alphaLog, '不存在的章节'),
    (error) => error instanceof IndexError && error.code === 'section-not-found',
  )

  for (const internal of [
    CORPUS.excluded.receipts,
    CORPUS.excluded.registry,
    CORPUS.excluded.lint,
    CORPUS.excluded.history,
    CORPUS.excluded.obsidian,
    '.gitignore',
  ]) {
    await assert.rejects(
      () => readNote(h.vault, internal),
      (error) => error instanceof IndexError && error.code === 'internal-path',
      `${internal} must be refused`,
    )
  }
  await assert.rejects(
    () => readNote(h.vault, '../outside.md'),
    (error) => error.name === 'PathSafetyError',
  )

  // A directory link is the one link this host can create unprivileged; the jail
  // refuses a link anywhere on the path, so the refusal stays covered.
  const link = at(h.vault, `${ALPHA_DIR}/Docs/链接`)
  await createDirectoryLink(at(h.vault, N.user), link)
  await assert.rejects(
    () => readNote(h.vault, `${ALPHA_DIR}/Docs/链接/note.md`),
    (error) => error.name === 'PathSafetyError',
  )

  const huge = at(h.vault, `${ALPHA_DIR}/Docs/超大.md`)
  await writeFile(huge, `---\ntitle: "超大"\n---\n# 超大\n\n${'x'.repeat(MAX_NOTE_BYTES + 1)}\n`)
  await assert.rejects(
    () => readNote(h.vault, `${ALPHA_DIR}/Docs/超大.md`),
    (error) => error instanceof IndexError && error.code === 'note-too-large',
  )
  const summary = await index.refresh()
  assert.ok(summary.skippedLarge >= 1)
  assert.equal(
    paths(await searchNotes(index, { query: '超大', scope: 'project', projectId: ALPHA })).includes(
      `${ALPHA_DIR}/Docs/超大.md`,
    ),
    false,
  )
})

// ---------------------------------------------------------------------------
// Step 4: degradation, quarantine and the transaction invariant
// ---------------------------------------------------------------------------

test("backends 'auto' and 'sqlite' fail loudly without sqlite; 'scan' runs on SQLite for config compatibility", async (t) => {
  const h = await harness(t)
  const boom = () => {
    throw Object.assign(new Error('no such module: fts5'), { code: 'SQLITE_ERROR' })
  }

  for (const backend of ['auto', 'sqlite', 'scan']) {
    await assert.rejects(
      () => h.open({ backend, openDatabase: boom }),
      (error) =>
        error instanceof IndexError &&
        error.code === 'sqlite-unavailable' &&
        /fts5/.test(error.message),
    )
  }

  const compat = await h.open({ backend: 'scan' })
  await ready(compat)
  assert.equal(compat.status().backend, 'sqlite')
  assert.equal(compat.status().requestedBackend, 'scan')
  assert.equal(compat.status().degraded, false)
  assert.match(String(compat.status().dbPath), /\.db$/)
  const hits = await searchNotes(compat, {
    query: Q.threeCharCjk,
    scope: 'project',
    projectId: ALPHA,
    limit: 8,
  })
  assert.equal(hits[0].path, N.alphaExactTitle)
})

test('SQLite honours filtering across the scope matrix and selects exact-title matches', async (t) => {
  const h = await harness(t)
  const sqlite = await h.open({ backend: 'sqlite' })
  await ready(sqlite)

  const matrix = [
    { query: Q.threeCharCjk, scope: 'project', projectId: ALPHA },
    { query: Q.threeCharCjk, scope: 'project', projectId: ALPHA, includeHistory: true },
    { query: Q.threeCharCjk, scope: 'all' },
    { query: Q.threeCharCjk, scope: 'all', projectId: BETA },
    { query: Q.threeCharCjk, scope: 'global' },
    { query: Q.twoCharCjk, scope: 'project', projectId: ALPHA },
    { query: Q.singleCharCjk, scope: 'project', projectId: ALPHA },
    { query: Q.latin, scope: 'all' },
    { query: Q.methodWord, scope: 'global' },
    { query: Q.userWord, scope: 'all' },
    { query: Q.threeCharCjk, scope: 'project', projectId: ALPHA, type: 'decision' },
    { query: Q.dangerLiteral, scope: 'all' },
    { query: '收据', scope: 'all' },
    { query: '(((', scope: 'all' },
  ]
  for (const options of matrix) {
    const hits = await searchNotes(sqlite, { limit: 50, ...options })
    assert.ok(Array.isArray(hits), `expected array for ${JSON.stringify(options)}`)
    if (options.type) {
      assert.ok(
        hits.every((hit) => hit.type === options.type),
        `type filter violated for ${JSON.stringify(options)}`,
      )
    }
  }

  const projectHits = await searchNotes(sqlite, {
    query: Q.threeCharCjk,
    scope: 'project',
    projectId: ALPHA,
    limit: 8,
  })
  assert.deepEqual(sorted(projectHits), [...E.projectScopeThreeChar].sort())
  assert.equal(projectHits[0].path, N.alphaExactTitle)

  const withHistory = await searchNotes(sqlite, {
    query: Q.threeCharCjk,
    scope: 'project',
    projectId: ALPHA,
    includeHistory: true,
    limit: 20,
  })
  assert.deepEqual(sorted(withHistory), [...E.projectScopeThreeCharWithHistory].sort())

  const singleChar = await searchNotes(sqlite, {
    query: Q.singleCharCjk,
    scope: 'project',
    projectId: ALPHA,
    limit: 50,
  })
  assert.ok(paths(singleChar).includes(N.alphaExactTitle))
})

test('a damaged index is quarantined and rebuilt, and pending work is never deleted', async (t) => {
  const h = await harness(t)
  await mkdir(join(h.dataRoot, 'pending'), { recursive: true })
  const marker = join(h.dataRoot, 'pending', 'queued-job.json')
  await writeFile(marker, '{"job":"distill","state":"queued"}\n')

  const first = await h.open()
  await ready(first)
  const dbPath = first.status().dbPath
  await first.close()
  await writeFile(dbPath, 'this is not a SQLite database, it is rubble'.repeat(4))

  const second = await h.open()
  await ready(second)
  assert.equal(second.status().quarantined.length, 1)
  assert.match(second.status().quarantined[0], /\.corrupt-/)
  assert.ok(existsSync(second.status().quarantined[0]))
  const hits = await searchNotes(second, {
    query: Q.threeCharCjk,
    scope: 'project',
    projectId: ALPHA,
    limit: 8,
  })
  assert.equal(hits[0].path, N.alphaExactTitle)
  assert.equal(await readFile(marker, 'utf8'), '{"job":"distill","state":"queued"}\n')

  // An unknown schema version is damage too: the index is a cache, so it is rebuilt.
  if (HAS_SQLITE) {
    await second.close()
    const { DatabaseSync } = await import('node:sqlite')
    const db = new DatabaseSync(second.status().dbPath)
    db.exec("UPDATE kv SET value = '0' WHERE key = 'schema_version'")
    db.close()
    const third = await h.open()
    await ready(third)
    assert.equal(third.status().quarantined.length, 1)
    assert.equal(
      (
        await searchNotes(third, {
          query: Q.threeCharCjk,
          scope: 'project',
          projectId: ALPHA,
          limit: 1,
        })
      ).length,
      1,
    )
  }
  const leftovers = await readdir(join(h.dataRoot, 'pending'))
  assert.deepEqual(leftovers, ['queued-job.json'])
})

test('an index failure is reported as stale and never fails the vault transaction', async (t) => {
  const h = await harness(t)
  await mkdir(join(h.dataRoot, 'pending'), { recursive: true })
  await writeFile(join(h.dataRoot, 'pending', 'keep.json'), '{}\n')

  const index = await h.open({
    io: {
      readdir: async () => {
        throw Object.assign(new Error('EACCES: injected'), { code: 'EACCES' })
      },
    },
  })
  const outcome = await index.waitReady(undefined, 5000)
  assert.equal(outcome.ready, false)
  assert.match(String(outcome.reason), /scan|EACCES/i)

  await assert.rejects(
    () => index.refresh(),
    (error) => error instanceof IndexError && error.code === 'scan-failed',
  )
  assert.equal(index.status().stale, true)
  assert.match(String(index.status().reason), /EACCES/)

  const relative = `${ALPHA_DIR}/Docs/写入成功.md`
  const contents = `---\ntitle: "写入成功"\nproject: "${ALPHA}"\n---\n# 写入成功\n\n即使索引更新失败，写入也必须成功。\n`
  const receipt = await runTransaction(
    {
      kind: 'bound',
      projectId: ALPHA,
      slug: 'alpha',
      displayName: 'alpha',
      vaultRoot: h.vault,
      relativeDir: ALPHA_DIR,
    },
    { txId: newTransactionId(), creates: [{ path: relative, contents }], receipt: null },
    { dataRoot: h.dataRoot, notifyIndex: () => index.refresh() },
  )
  assert.equal(await readFile(at(h.vault, relative), 'utf8'), contents)
  assert.equal(receipt.result.index, 'stale')
  assert.equal(index.status().stale, true)
  assert.equal(await readFile(join(h.dataRoot, 'pending', 'keep.json'), 'utf8'), '{}\n')

  // A later, healthy refresh clears the stale flag and indexes the new note.
  await index.close()
  // Tracked by the harness: closing it in a later `t.after` than the fixture's own
  // removal leaves an open SQLite handle inside a tree Windows cannot then delete.
  const healthy = h.track(
    await openIndex({
      vaultRoot: h.vault,
      dataRoot: h.dataRoot,
      backend: 'sqlite',
      projectId: ALPHA,
    }),
  )
  await ready(healthy)
  assert.equal(healthy.status().stale, false)
  assert.ok(
    paths(
      await searchNotes(healthy, { query: '即使索引更新失败', scope: 'project', projectId: ALPHA }),
    ).includes(relative),
  )
})

test('openIndex validates its inputs and a closed index refuses work', async (t) => {
  const h = await harness(t)
  await assert.rejects(() => openIndex({ backend: 'sqlite' }), RangeError)
  await assert.rejects(
    () => openIndex({ vaultRoot: h.vault, dataRoot: h.dataRoot, backend: 'nope' }),
    RangeError,
  )

  const index = await h.open()
  await ready(index)
  const hits = await searchNotes(index, {
    query: Q.threeCharCjk,
    scope: 'project',
    projectId: ALPHA,
  })
  assert.ok(hits.length > 0)
  assert.equal(hits.length <= 8, true, 'the default limit is 8')

  await assert.rejects(
    () => searchNotes(index, { query: '', scope: 'project', projectId: ALPHA }),
    RangeError,
  )
  await assert.rejects(() => searchNotes(index, { query: 'x', scope: 'nope' }), RangeError)
  await assert.rejects(() => searchNotes(index, { query: 'x', scope: 'all', limit: 0 }), RangeError)
  await assert.rejects(
    () => searchNotes(index, { query: 'x', scope: 'all', limit: 999 }),
    RangeError,
  )

  await index.close()
  await index.close() // idempotent
  await assert.rejects(
    () => index.refresh(),
    (error) => error instanceof IndexError && error.code === 'closed',
  )
  await assert.rejects(
    () => index.search({ query: 'x', filters: {} }),
    (error) => error instanceof IndexError && error.code === 'closed',
  )
  const closed = await index.waitReady(undefined, 10)
  assert.equal(closed.ready, false)
  assert.equal(closed.reason, 'closed')
})

test(
  'the schema keeps the six designed tables and populates tags, frontmatter and links',
  { skip: HAS_SQLITE ? false : 'node:sqlite is unavailable on this host' },
  async (t) => {
    const h = await harness(t)
    const index = await h.open()
    await ready(index)
    const { DatabaseSync } = await import('node:sqlite')
    const db = new DatabaseSync(index.status().dbPath)
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type IN ('table','view') ORDER BY name")
      .all()
      .map((row) => row.name)
    for (const table of ['notes', 'notes_fts', 'fm_kv', 'tags', 'links', 'kv']) {
      assert.ok(tables.includes(table), `missing table ${table}`)
    }
    const schemaVersion = db.prepare("SELECT value FROM kv WHERE key = 'schema_version'").get()
    assert.equal(schemaVersion.value, INDEX_SCHEMA_VERSION)
    assert.ok(db.prepare("SELECT value FROM kv WHERE key = 'last_scan'").get().value.length > 0)
    const note = db.prepare('SELECT id, hash FROM notes WHERE path = ?').get(N.alphaDecision)
    assert.equal(note.id, 'dec-5d46ff43-1bf8-496d-8b9f-c11e89d4e2aa')
    assert.equal(note.hash, sha256(await readFile(at(h.vault, N.alphaDecision))))
    assert.ok(db.prepare('SELECT count(*) AS c FROM tags WHERE note_id = ?').get(note.id).c >= 2)
    assert.equal(
      db.prepare("SELECT value FROM fm_kv WHERE note_id = ? AND key = 'status'").get(note.id).value,
      'accepted',
    )
    assert.ok(
      db.prepare('SELECT count(*) AS c FROM links').get().c >= 1,
      'wikilinks from the corpus hubs must be recorded',
    )
    db.close()
  },
)

async function addOwnerNotes(vault, count = 256) {
  await mkdir(vault, { recursive: true })
  for (let i = 0; i < count; i++) await writeFile(join(vault, `owner-${i}.md`), 'Body\n')
}

function watchSql(DatabaseSync, observe) {
  class ObservedDatabase extends DatabaseSync {
    exec(sql) {
      observe(sql)
      return super.exec(sql)
    }
    prepare(sql) {
      observe(sql)
      return super.prepare(sql)
    }
  }
  return (path) => new ObservedDatabase(path)
}

function assertNoOwnerIndexes(db) {
  assert.deepEqual(
    db.prepare("SELECT name FROM sqlite_schema WHERE name IN ('fm_kv_note', 'tags_note')").all(),
    [],
  )
  assert.equal(db.prepare('PRAGMA index_info(tags_tag)').get().name, 'tag')
}

function assertOwnerIndexes(db) {
  for (const table of ['fm_kv', 'tags']) {
    const plan = db.prepare(`EXPLAIN QUERY PLAN DELETE FROM ${table} WHERE note_id = ?`).all('n')
    assert.match(plan.map((row) => row.detail).join('\n'), /SEARCH .*USING .*INDEX .*note_id/iu)
  }
  assert.equal(db.prepare('PRAGMA index_info(tags_tag)').get().name, 'tag')
}

test('a fresh small cache allocates neither owner index', async (t) => {
  const h = await harness(t)
  const index = await h.open()
  await ready(index)
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(index.status().dbPath)
  try {
    assertNoOwnerIndexes(db)
  } finally {
    db.close()
  }
})

test('concurrent fresh imports build owner indexes before writing the first of 256 notes', async (t) => {
  const h = await harness(t)
  const vaultRoot = join(h.root, 'plain')
  await addOwnerNotes(join(vaultRoot, ALPHA_DIR, 'Docs'))
  const { DatabaseSync } = await import('node:sqlite')
  const actions = []
  const openDatabase = watchSql(DatabaseSync, (sql) => {
    if (/DELETE FROM fm_kv WHERE key/iu.test(sql)) actions.push('project')
    if (/CREATE INDEX IF NOT EXISTS tags_note/iu.test(sql)) actions.push('index')
    if (/INSERT INTO notes \(/iu.test(sql)) actions.push('note')
  })
  const open = () => h.open({ vaultRoot, openDatabase })
  const indexes = await Promise.all([open(), open()])
  for (const index of indexes) {
    assert.equal((await ready(index, 60_000)).notes, 256)
    assert.deepEqual(index.status().quarantined, [])
  }
  assert.equal(actions.filter((a) => a === 'project').length, 1)
  assert.ok(actions.includes('index') && actions.indexOf('index') < actions.indexOf('note'))
  assert.equal((await indexes[0].recent()).length, 8)
  assert.equal((await indexes[0].listSources()).length, 200)
  assert.equal((await indexes[0].listSources({ limit: 201 })).length, 201)
  await assert.rejects(() => indexes[0].listSources({ limit: 202 }), RangeError)
  const db = new DatabaseSync(indexes[0].status().dbPath)
  try {
    assertOwnerIndexes(db)
    assert.equal(db.prepare('SELECT count(*) AS n FROM notes_fts').get().n, 256)
  } finally {
    db.close()
  }
})

test('a competing writer can finish the migration between the growth check and the lock', async (t) => {
  const h = await harness(t)
  const vaultRoot = join(h.root, 'racing')
  await addOwnerNotes(vaultRoot, 1)
  const { DatabaseSync } = await import('node:sqlite')
  let compete
  const openDatabase = watchSql(DatabaseSync, (sql) => {
    if (compete && /^BEGIN IMMEDIATE/iu.test(sql)) {
      compete()
      compete = null
    }
  })
  const index = await h.open({ vaultRoot, openDatabase })
  await ready(index)
  const db = new DatabaseSync(index.status().dbPath)
  try {
    compete = () => {
      db.exec(`BEGIN IMMEDIATE;
        CREATE INDEX fm_kv_note ON fm_kv(note_id);
        CREATE INDEX tags_note ON tags(note_id);
        INSERT INTO fm_kv VALUES ('owner-0.md', 'extra', 'after upgrade');
        COMMIT;`)
    }
    await addOwnerNotes(vaultRoot)
    await index.refresh()
    assert.equal(compete, null)
    assert.equal(
      db.prepare("SELECT value FROM fm_kv WHERE key='extra'").get().value,
      'after upgrade',
    )
    assertOwnerIndexes(db)
  } finally {
    db.close()
  }
})

test('a small legacy cache waits for 256 files and recovers from a refused growth migration', async (t) => {
  const h = await harness(t)
  const vaultRoot = join(h.root, 'growing')
  await addOwnerNotes(vaultRoot, 255)
  const first = await h.open({ vaultRoot })
  assert.equal((await ready(first, 60_000)).notes, 255)
  await first.close()
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(first.status().dbPath)
  let writes = 0
  const openDatabase = watchSql(DatabaseSync, (sql) => {
    if (/^BEGIN IMMEDIATE/iu.test(sql)) writes++
  })
  try {
    assertNoOwnerIndexes(db)
    const addExtra = () => db.exec("INSERT INTO fm_kv VALUES ('owner-0.md', 'old', 'extra')")
    const extra = () => db.prepare("SELECT value FROM fm_kv WHERE key = 'old'").get()?.value
    addExtra()
    db.exec(`CREATE TRIGGER refuse_growth AFTER DELETE ON fm_kv
      BEGIN SELECT RAISE(FAIL, 'growth refused'); END;`)
    const index = await h.open({ vaultRoot, openDatabase })
    await ready(index, 60_000)
    assert.equal(extra(), 'extra')
    assertNoOwnerIndexes(db)

    const path = join(vaultRoot, 'next.md')
    const source = '---\ntags: [first, second, first]\ncustom: kept\n---\nGrowing\n'
    await writeFile(path, source)
    await assert.rejects(() => index.refresh(), /growth refused/u)
    assert.equal(index.status().stale, true)
    assert.equal((await index.waitReady()).ready, false)
    await assert.rejects(() => index.tagFrequencies(), { code: 'index-not-ready' })
    assert.equal(extra(), 'extra')
    assertNoOwnerIndexes(db)
    db.exec('DROP TRIGGER refuse_growth')
    assert.equal((await index.refresh()).added, 1)
    assert.equal((await ready(index)).notes, 256)
    assert.equal(index.status().stale, false)
    assert.equal(extra(), undefined)
    assertOwnerIndexes(db)
    assert.deepEqual((await index.tagFrequencies({ scope: 'all' })).items, [
      { tag: 'first', n: 2 },
      { tag: 'second', n: 1 },
    ])
    assert.equal(await readFile(path, 'utf8'), source)
    addExtra()
    writes = 0
    await index.refresh()
    assert.equal(writes, 0, 'an unchanged plain cache needs no migration transaction')
    for (const name of ['tags_note', 'fm_kv_note']) {
      db.exec(`DROP INDEX ${name}`)
      await index.refresh()
      assert.equal(extra(), 'extra', 'repairing one missing index must not re-project')
      assertOwnerIndexes(db)
    }
    await rm(path)
    await index.refresh()
    await index.close()
    const reopened = await h.open({ vaultRoot })
    assert.equal((await ready(reopened, 60_000)).notes, 255)
    assert.equal(extra(), 'extra')
    assertOwnerIndexes(db)
  } finally {
    db.close()
  }
})

test('a failed growth migration blocks new focus lookups during source verification', async (t) => {
  const h = await harness(t)
  const vaultRoot = join(h.root, 'focus')
  await addOwnerNotes(vaultRoot, 253)
  const note = (title, text) => `---\ntype: doc\nproject: ${ALPHA}\ntitle: ${title}\n---\n${text}\n`
  await writeFile(join(vaultRoot, '0.md'), note('Apple', 'content'))
  await writeFile(join(vaultRoot, '1.md'), note('Pear', 'body'))
  const paused = Promise.withResolvers()
  const resume = Promise.withResolvers()
  let heldPath
  let held = 0
  const index = await h.open({
    vaultRoot,
    io: {
      async readFile(path) {
        if (path === heldPath) {
          if (++held === 2) paused.resolve()
          await resume.promise
        }
        return readFile(path)
      },
    },
  })
  assert.equal((await ready(index, 60_000)).notes, 255)
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(index.status().dbPath)
  try {
    db.exec(`INSERT INTO fm_kv VALUES ('0.md', 'extra', 'legacy');
      CREATE TRIGGER refuse_focus_growth AFTER DELETE ON fm_kv
      BEGIN SELECT RAISE(FAIL, 'growth refused'); END;`)
    const ref = { path: '0.md', key: sha256(JSON.stringify(['0.md', ALPHA, '', 'doc', 'Apple'])) }
    const options = { query: 'body', automaticRecall: true }
    const filters = {
      ...resolveScope({ boundProjectId: ALPHA }),
      automaticRecall: true,
      focused: true,
    }
    const lookup = () => searchNotes(index, { ...options, [FOCUS_LOOKUP]: ref })
    const direct = () => index.focusCandidates(ref, filters, 8)

    // Both lexical searches were admitted. Only one needs a second query after verification.
    heldPath = join(index.status().vaultRoot, '1.md')
    const focused = lookup()
    const plain = searchNotes(index, options)
    await Promise.race([paused.promise, focused, plain])
    assert.equal(held, 2)
    await writeFile(join(vaultRoot, '2.md'), 'New note')
    await assert.rejects(() => index.refresh(), /growth refused/u)
    assert.equal(index.status().ready, false)
    await assert.rejects(() => index.tagFrequencies(), { code: 'index-not-ready' })
    resume.resolve()
    const results = await Promise.allSettled([focused, direct()])
    assert.deepEqual(paths(await plain), ['1.md'])
    assert.deepEqual(
      results.map((r) => (r.status === 'fulfilled' ? paths(r.value) : r.reason.code)),
      ['index-not-ready', 'index-not-ready'],
    )
    assert.equal(ref.valid, undefined)
    db.exec('DROP TRIGGER refuse_focus_growth')
    await index.refresh()
    assert.equal((await ready(index)).notes, 256)
    assert.deepEqual(paths(await direct()), ['0.md'])
    assert.deepEqual(paths(await lookup()), ['0.md', '1.md'])
    assert.equal(ref.valid, true)
  } finally {
    resume.resolve()
    db.close()
  }
})

test('empty tags skip the join only after validation and honor later edits and project scope', async (t) => {
  const h = await harness(t)
  const vaultRoot = join(h.root, 'untagged')
  await mkdir(vaultRoot)
  await writeFile(join(vaultRoot, 'a.md'), `---\nid: a\nproject: ${ALPHA}\n---\nA`)
  await writeFile(join(vaultRoot, 'b.md'), `---\nid: b\nproject: ${BETA}\n---\nB`)
  const { DatabaseSync } = await import('node:sqlite')
  const reads = []
  const openDatabase = watchSql(DatabaseSync, (sql) => {
    if (/SELECT .*FROM tags\b/isu.test(sql)) reads.push(sql)
  })
  const index = await h.open({ vaultRoot, openDatabase })
  const unbound = await h.open({ vaultRoot, openDatabase, projectId: null })
  await ready(index)
  await ready(unbound)
  reads.length = 0
  await assert.rejects(() => unbound.tagFrequencies(), { code: 'project-unbound' })
  await assert.rejects(() => index.tagFrequencies({ limit: 0 }), RangeError)
  await assert.rejects(() => index.tagFrequencies({ scope: 'invalid' }), RangeError)
  assert.deepEqual(reads, [])
  const empty = { items: [], total: 0, distinct: 0 }
  assert.deepEqual(await index.tagFrequencies(), empty)
  assert.deepEqual(await unbound.tagFrequencies({ scope: 'all' }), empty)
  assert.equal(
    reads.some((sql) => /\bJOIN\b/iu.test(sql)),
    false,
  )
  const db = new DatabaseSync(index.status().dbPath)
  try {
    db.exec("INSERT INTO tags VALUES ('b', 'other'), ('b', 'other')")
    assert.deepEqual(await index.tagFrequencies(), empty)
    assert.deepEqual(await index.tagFrequencies({ scope: 'all' }), {
      items: [{ tag: 'other', n: 2 }],
      total: 2,
      distinct: 1,
    })
    assert.ok(reads.some((sql) => /\bJOIN\b/iu.test(sql)))
    db.exec('DELETE FROM tags')
    reads.length = 0
    assert.deepEqual(await index.tagFrequencies({ scope: 'all' }), empty)
    assert.equal(
      reads.some((sql) => /\bJOIN\b/iu.test(sql)),
      false,
    )
  } finally {
    db.close()
  }
})

test('the scalar cache keeps created and status without narrowing source reads or repeated tags', async (t) => {
  const h = await harness(t)
  const path = `${ALPHA_DIR}/Docs/metadata.md`
  const source = `---
title: Metadata
project: "${ALPHA}"
custom: preserved
created: 2026-12-01
status: active
tags: [repeated, second, repeated]
---
ownerfixture
`
  await writeFile(at(h.vault, path), source)
  const index = await h.open()
  await ready(index)
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(index.status().dbPath)
  try {
    // Without an explicit ID the path owns the rows.
    const rows = () =>
      db
        .prepare('SELECT key, value FROM fm_kv WHERE note_id = ? ORDER BY key')
        .all(path)
        .map(({ key, value }) => [key, value])
    assert.deepEqual(rows(), [
      ['created', '2026-12-01'],
      ['status', 'active'],
    ])
    assert.equal((await readNote(h.vault, path)).frontmatter.custom, 'preserved')
    assert.equal(await readFile(at(h.vault, path), 'utf8'), source)
    assert.deepEqual((await index.candidateNotes()).find((n) => n.path === path).tags, [
      'repeated',
      'second',
      'repeated',
    ])
    assert.equal((await index.tagFrequencies()).items.find((i) => i.tag === 'repeated').n, 2)
    const [hit] = await index.search({ query: 'ownerfixture' })
    assert.equal(hit.path, path)
    assert.equal(hit.hash, sha256(source))
    const changed = source
      .replace('2026-12-01', '42')
      .replace('active', 'false')
      .replace('[repeated, second, repeated]', '[replacement]')
    await writeFile(at(h.vault, path), changed)
    await index.refresh({ full: true })
    assert.deepEqual(rows(), [
      ['created', '42'],
      ['status', 'false'],
    ])
    assert.deepEqual((await index.candidateNotes()).find((n) => n.path === path).tags, [
      'replacement',
    ])
    await rm(at(h.vault, path))
    await index.refresh()
    assert.deepEqual(rows(), [])
    assert.equal(db.prepare('SELECT 1 FROM tags WHERE note_id = ?').get(path), undefined)
  } finally {
    db.close()
  }
})

test('legacy cache cleanup rolls back on refusal and runs only once on a successful upgrade', async (t) => {
  const h = await harness(t)
  await addOwnerNotes(h.vault)
  const first = await h.open()
  await ready(first)
  const before = await first.search({ query: Q.threeCharCjk })
  const frequencies = await first.tagFrequencies()
  const original = await readFile(at(h.vault, N.alphaDecision))
  const { dbPath } = first.status()
  await first.close()
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(dbPath)
  try {
    // Recreate the previous schema and a scalar written by the previous writer.
    const id = db.prepare('SELECT id FROM notes WHERE path = ?').get(N.alphaDecision).id
    const addExtra = () => db.prepare("INSERT INTO fm_kv VALUES (?, 'trust', 'agent')").run(id)
    const rows = () => db.prepare('SELECT * FROM fm_kv ORDER BY rowid').all()
    db.exec('DROP INDEX IF EXISTS fm_kv_note; DROP INDEX IF EXISTS tags_note')
    addExtra()
    const legacy = rows()
    // FAIL after a deletion leaves partial work until the transaction rolls back.
    db.exec(`CREATE TRIGGER reject_cleanup AFTER DELETE ON fm_kv
      BEGIN SELECT RAISE(FAIL, 'refused cleanup'); END;`)
    await assert.rejects(() => h.open(), /refused cleanup/u)
    assert.deepEqual(rows(), legacy)
    assert.equal(
      db.prepare("SELECT 1 FROM sqlite_schema WHERE name IN ('fm_kv_note', 'tags_note')").get(),
      undefined,
    )
    db.exec('DROP TRIGGER reject_cleanup')
    const upgraded = await h.open()
    await ready(upgraded)
    assert.deepEqual(upgraded.status().quarantined, [])
    // Read before EXPLAIN so this second connection sees the committed schema change.
    assert.deepEqual(
      rows(),
      legacy.filter(({ key }) => key === 'created' || key === 'status'),
    )
    assertOwnerIndexes(db)
    assert.deepEqual(await upgraded.search({ query: Q.threeCharCjk }), before)
    assert.deepEqual(await upgraded.tagFrequencies(), frequencies)
    await upgraded.close()

    // A downgraded writer can add more scalar rows. Do not sweep them on every open.
    addExtra()
    const withExtra = rows()
    const reopened = await h.open()
    await ready(reopened)
    assert.deepEqual(rows(), withExtra)
    assert.equal(db.prepare("SELECT value FROM kv WHERE key = 'schema_version'").get().value, '2')
    assert.deepEqual(await readFile(at(h.vault, N.alphaDecision)), original)
    const changed = original.toString().replace('accepted', 'superseded')
    await writeFile(at(h.vault, N.alphaDecision), changed)
    await reopened.refresh({ full: true })
    assert.deepEqual(
      rows()
        .filter((row) => row.note_id === id)
        .map((row) => [row.key, row.value])
        .sort(),
      [
        ['created', '2026-09-10'],
        ['status', 'superseded'],
      ],
    )
    assert.equal(
      (await reopened.statusesForPaths([N.alphaDecision])).get(N.alphaDecision),
      'superseded',
    )
    assert.equal(await readFile(at(h.vault, N.alphaDecision), 'utf8'), changed)
  } finally {
    db.close()
  }
})

test('a failed migration must not re-probe and unlink a verified cache after automatic rollback', async (t) => {
  const h = await harness(t)
  await addOwnerNotes(h.vault)
  const first = await h.open()
  await ready(first)
  const { dbPath } = first.status()
  await first.close()
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(dbPath)
  try {
    // Hold the WAL open. ROLLBACK ends the transaction before the error reaches JS,
    // as can happen for an I/O failure or full disk.
    db.exec(`DROP INDEX fm_kv_note;
      DROP INDEX tags_note;
      INSERT INTO fm_kv VALUES ('old-note', 'custom', 'original');
      CREATE TRIGGER rollback_cleanup AFTER DELETE ON fm_kv
      BEGIN SELECT RAISE(ROLLBACK, 'migration interrupted'); END;`)
    const files = () => readdir(dirname(dbPath)).then((names) => names.sort())
    const before = await files()
    let opens = 0
    const openDatabase = (path) => {
      if (++opens > 2) {
        throw Object.assign(new Error('disk I/O error'), { code: 'ERR_SQLITE_ERROR', errcode: 10 })
      }
      return new DatabaseSync(path)
    }
    await assert.rejects(() => h.open({ openDatabase }), /migration interrupted/u)
    assert.deepEqual(await files(), before)
    assert.equal(opens, 2, 'only the entry probe and the migration may open the database')
    assert.equal(db.prepare("SELECT value FROM fm_kv WHERE key='custom'").get().value, 'original')
    db.exec('DROP TRIGGER rollback_cleanup')
  } finally {
    db.close()
  }
  const retry = await h.open()
  await ready(retry)
  assert.deepEqual(retry.status().quarantined, [])
})

test('a failed fresh initialization still cleans up an unusable partial database', async (t) => {
  const h = await harness(t)
  const { DatabaseSync } = await import('node:sqlite')
  const dbPath = await indexFilePath(h.vault, h.dataRoot)
  const openDatabase = (path) => {
    const db = new DatabaseSync(path)
    db.exec('CREATE TABLE IF NOT EXISTS notes (path TEXT PRIMARY KEY)')
    return db
  }
  await assert.rejects(() => h.open({ openDatabase }), /no such column: project/u)
  assert.equal(existsSync(dbPath), false)
})

test('a failed link refresh rolls back the reset and lets the next refresh resolve links', async (t) => {
  const h = await harness(t)
  const index = await h.open()
  await ready(index)
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(index.status().dbPath)
  try {
    const resolved = () =>
      db.prepare('SELECT * FROM links WHERE resolved_id IS NOT NULL ORDER BY rowid').all()
    const before = resolved()
    assert.ok(before.length > 0)
    db.exec(`CREATE TRIGGER fail_resolution AFTER UPDATE ON links WHEN NEW.resolved_id IS NOT NULL
      BEGIN SELECT RAISE(FAIL, 'resolution error'); END;`)
    await assert.rejects(() => index.refresh(), /resolution error/u)
    assert.deepEqual(resolved(), before)
    db.exec('DROP TRIGGER fail_resolution')
    await index.refresh()
    assert.deepEqual(resolved(), before)
    assert.equal(index.status().stale, false)
  } finally {
    db.close()
  }
})

test('the query builder quotes and caps every token, and the path rule is a pure predicate', async () => {
  assert.equal(buildMatchQuery([]), null)
  assert.equal(buildMatchQuery(['调度', 'NEAR']), '"调度" OR "NEAR"')
  assert.equal(
    buildMatchQuery(['a"b']),
    '"a""b"',
    'a quote in a token is escaped, never left as FTS syntax',
  )
  const flooded = planQuery(new Array(50).fill('调度器').join(' '))
  assert.equal(flooded.tokens.length, MAX_QUERY_TOKENS)
  assert.equal(flooded.branch, 'tokens')
  assert.equal(planQuery('器').branch, 'substring')
  assert.equal(planQuery('器').tokens.length, 0)
  assert.equal(planQuery('*').branch, 'substring')
  assert.equal(planQuery('scheduler').branch, 'tokens')
  assert.deepEqual(planQuery('调度器').tokens, ['调度', '度器'])

  assert.equal(isIndexableRelativePath('_meta/user.md'), true)
  assert.equal(
    isIndexableRelativePath('Inbox/待定条目.md'),
    true,
    'the inbox is searchable, only `pending/` is not',
  )
  assert.equal(isIndexableRelativePath('Projects/alpha--1c392abb/Inbox/待定条目.md'), true)
  for (const bad of [
    '_meta/log.md',
    '_meta/registry.md',
    '_meta/Lint Report 2026-09-23.md',
    '_meta/.history/x.md',
    '.obsidian/workspace.json',
    '.gitignore',
    'pending/x.md',
    'Projects/a--1c392abb/pending/x.md',
    'Projects/a--1c392abb/Docs/x.txt',
    'Projects/a--1c392abb/Docs/.hidden.md',
    '../x.md',
    '/abs/x.md',
  ]) {
    assert.equal(isIndexableRelativePath(bad), false, `${bad} must not be indexable`)
  }
})

test('a vault that does not exist yet is empty and ready, not broken', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'obsidian-mem-t9-absent-'))
  const dataRoot = join(root, 'data')
  const index = await openIndex({
    vaultRoot: join(root, 'vault-not-yet'),
    dataRoot,
    backend: 'sqlite',
    projectId: ALPHA,
  })
  const onCleanup = registerTreeCleanup(t, root)
  onCleanup(async () => index.close().catch(() => {}))
  const readiness = await index.waitReady(undefined, 10_000)
  assert.equal(readiness.ready, true)
  assert.equal(index.status().notes, 0)
  assert.deepEqual(
    await searchNotes(index, { query: '调度器', scope: 'project', projectId: ALPHA }),
    [],
  )
})

test('concurrent refreshes are serialized and leave a consistent store', async (t) => {
  const h = await harness(t)
  const index = await h.open({ backend: 'sqlite' })
  await ready(index)
  const before = index.status().notes
  assert.ok(before > 0)
  const [first, second] = await Promise.all([index.refresh(), index.refresh()])
  assert.equal(first.ok, true)
  assert.equal(second.ok, true)
  // An unchanged vault gains nothing and loses nothing, however the passes overlapped.
  assert.equal(index.status().notes, before)
  assert.equal(first.added + second.added, 0)
  assert.equal(first.removed + second.removed, 0)
  assert.equal(first.updated + second.updated, 0)
})

test('the SQLite index keeps working cleanly after the vault changes', async (t) => {
  const h = await harness(t)
  const index = await h.open({ backend: 'sqlite' })
  await ready(index)
  assert.equal(index.status().notes > 0, true)

  await rm(at(h.vault, N.alphaDeleted))
  const relative = `${ALPHA_DIR}/Docs/新增.md`
  await writeFile(
    at(h.vault, relative),
    `---\ntitle: "新增"\nproject: "${ALPHA}"\n---\n# 新增\n\n新的调度器备注。\n`,
  )
  const summary = await index.refresh()
  assert.equal(summary.added, 1)
  assert.equal(summary.removed, 1)
  const hits = await searchNotes(index, {
    query: '新的调度',
    scope: 'project',
    projectId: ALPHA,
    limit: 20,
  })
  assert.ok(paths(hits).includes(relative))
  assert.match(String(index.status().dbPath), /\.db$/)
})

// ---------------------------------------------------------------------------
// Review fixes: an honest substring bound and a full-window composite score
// ---------------------------------------------------------------------------

test('the substring branch pages in path order and reports its bound instead of a silent empty result', async (t) => {
  const h = await pagedHarness(t, { scanBranchMaxRows: 1, scanBranchPageSize: 1 })
  await ready(h.index)

  // Only the path-smallest row may be examined; it is the deep file, not the
  // shallow one the scan inserted first (whose rowid is lower).
  const hits = await searchNotes(h.index, {
    query: Q.singleCharCjk,
    scope: 'project',
    projectId: PAGED_ID,
    limit: 50,
  })
  assert.deepEqual(paths(hits), [PAGED_DEEP_FIRST])
  assert.equal(hits.truncated, true, 'a bound that cut the scan must be visible on the result')
  assert.match(String(hits.truncationReason), /substring-scan-bound/)
  assert.equal(hits.rowsExamined, 1)
  assert.equal(h.index.status().lastSearch.truncated, true)
  assert.equal(h.index.status().lastSearch.truncationReason, hits.truncationReason)

  // A bound that hides every match is still distinguishable from "found nothing":
  // the match sits beyond the bound, so the list is empty *and* flagged.
  const blind = await searchNotes(h.index, {
    query: '亦',
    scope: 'project',
    projectId: PAGED_ID,
    limit: 50,
  })
  assert.deepEqual(blind, [])
  assert.equal(
    blind.truncated,
    true,
    'an empty list is never silently empty while the bound is the reason',
  )
  assert.match(String(blind.truncationReason), /substring-scan-bound/)
})

test('paging crosses pages in path order and a bound past the vault is not flagged', async (t) => {
  const bounded = await pagedHarness(t, { scanBranchMaxRows: 4, scanBranchPageSize: 2 })
  await ready(bounded.index)
  // Two pages of two rows cover the path prefix; the path-fifth shallow note is
  // outside it, so `ddd` is the last match and the flag must be set.
  const page1 = await searchNotes(bounded.index, {
    query: Q.singleCharCjk,
    scope: 'project',
    projectId: PAGED_ID,
    limit: 50,
  })
  assert.deepEqual(paths(page1), [PAGED_DEEP_FIRST, PAGED_DEEP_LAST].sort())
  assert.equal(page1.truncated, true)
  assert.equal(page1.rowsExamined, 4)

  // A bound beyond the vault exhausts the source, and that must not be reported as truncation.
  const whole = await pagedHarness(t, { scanBranchMaxRows: 10, scanBranchPageSize: 2 })
  await ready(whole.index)
  const all = await searchNotes(whole.index, {
    query: Q.singleCharCjk,
    scope: 'project',
    projectId: PAGED_ID,
    limit: 50,
  })
  assert.deepEqual(paths(all), [PAGED_DEEP_FIRST, PAGED_DEEP_LAST].sort())
  assert.equal(all.truncated, false, 'an exhausted scan is complete, not truncated')
  assert.equal(all.truncationReason, null)
  assert.equal(all.rowsExamined, 5)

  const tokens = await searchNotes(whole.index, {
    query: '第二',
    scope: 'project',
    projectId: PAGED_ID,
    limit: 50,
  })
  assert.equal(tokens.truncated, false)
  assert.ok(tokens.length > 0)
  assert.equal(tokens.candidatesScored, tokens.length)
})

test('a wide bound on the real corpus is not flagged as truncated', async (t) => {
  const h = await harness(t)
  const index = await h.open()
  await ready(index)
  const hits = await searchNotes(index, { query: Q.singleCharCjk, scope: 'all', limit: 50 })
  assert.ok(hits.length > 0)
  assert.equal(hits.truncated, false)
  assert.equal(hits.truncationReason, null)
})

test('the composite score promotes a title match that bm25 ranks below the limit', async (t) => {
  const h = await harness(t)
  const exact = `${ALPHA_DIR}/Docs/zebra-exact.md`
  for (let i = 0; i < 12; i += 1) {
    const name = `zebra-filler-${String(i).padStart(2, '0')}.md`
    await writeFile(
      at(h.vault, `${ALPHA_DIR}/Docs/${name}`),
      `---\ntype: "doc"\ntitle: "filler ${i}"\nstatus: "active"\nproject: "${ALPHA}"\n---\n# filler ${i}\n\n${'zebra '.repeat(60)}\n`,
    )
  }
  await writeFile(
    at(h.vault, exact),
    `---\ntype: "doc"\ntitle: "zebra"\nstatus: "active"\nproject: "${ALPHA}"\n---\n# zebra\n\nzebra\n`,
  )
  const index = await h.open()
  await ready(index)

  // Precondition: bm25 alone puts the exact title below the requested limit.
  assert.equal(HAS_SQLITE, true)
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(index.status().dbPath)
  const match = buildMatchQuery(planQuery('zebra').tokens)
  const ranked = db
    .prepare(
      `
    SELECT n.path FROM notes_fts JOIN notes n ON n.rowid = notes_fts.rowid
    WHERE notes_fts MATCH ? ORDER BY bm25(notes_fts, 10.0, 1.0, 4.0) ASC LIMIT 3
  `,
    )
    .all(match)
    .map((row) => row.path)
  db.close()
  assert.equal(
    ranked.includes(exact),
    false,
    'the corpus must really rank the title match below the limit',
  )

  const hits = await searchNotes(index, {
    query: 'zebra',
    scope: 'project',
    projectId: ALPHA,
    limit: 3,
  })
  assert.equal(hits.length, 3)
  assert.equal(
    hits[0].path,
    exact,
    'the composite score must promote the title match over raw bm25',
  )
  assert.equal(hits[0].signals.titleExact, true)
  assert.ok(hits.every((hit) => hit.path !== exact || hit === hits[0]))
})

test('an aborted signal cancels the search instead of being accepted and ignored', async (t) => {
  const h = await harness(t)
  const index = await h.open()
  await ready(index)
  await assert.rejects(
    () =>
      searchNotes(index, {
        query: Q.threeCharCjk,
        scope: 'project',
        projectId: ALPHA,
        signal: AbortSignal.abort(),
      }),
    (error) => error instanceof IndexError && error.code === 'aborted',
  )
})

test('a ready barrier removes its abort listener when the timeout wins', async (t) => {
  const h = await harness(t)
  const slow = await h.open({
    batchSize: 1,
    yieldToEventLoop: async () => {
      await delay(5)
    },
  })
  const controller = new AbortController()
  const outcome = await slow.waitReady(controller.signal, 1)
  assert.equal(outcome.ready, false)
  assert.equal(
    getEventListeners(controller.signal, 'abort').length,
    0,
    'the timeout path must not leak its abort listener',
  )
  await ready(slow)
  controller.abort()
  await assert.rejects(
    () =>
      searchNotes(slow, {
        query: Q.threeCharCjk,
        scope: 'project',
        projectId: ALPHA,
        signal: controller.signal,
      }),
    (error) => error instanceof IndexError && error.code === 'aborted',
  )
})

test('a substring window that withholds matches reports truncation, never a false "complete"', async (t) => {
  const h = await windowHarness(t)
  await ready(h.index)

  // limit 8 => window 32, while 40 in-scope notes match: the source itself must
  // cap its emission and say so, instead of handing over 40 and letting the
  // caller score 32 under a "complete" flag.
  const narrow = await searchNotes(h.index, {
    query: Q.singleCharCjk,
    scope: 'project',
    projectId: WINDOW_ID,
    limit: 8,
  })
  assert.equal(
    narrow.truncated,
    true,
    'sqlite must not claim an exhaustive scan while the window withheld matches',
  )
  assert.match(
    String(narrow.truncationReason),
    /candidate-window/,
    'sqlite must name the window as the cause',
  )
  assert.equal(narrow.candidateWindow, 32)
  assert.equal(narrow.candidatesScored, 32)
  assert.equal(paths(narrow).includes(WINDOW_EXACT), false)
  assert.equal(h.index.status().lastSearch.truncated, true)

  // With a window that covers the whole vault the exact title is scored — and
  // wins, which is what makes the truncation flag above meaningful rather than
  // cosmetic.
  const wide = await searchNotes(h.index, {
    query: Q.singleCharCjk,
    scope: 'project',
    projectId: WINDOW_ID,
    limit: 50,
  })
  assert.equal(wide.truncated, false, 'sqlite must report completeness when every match was scored')
  assert.equal(wide.truncationReason, null)
  assert.equal(
    wide[0].path,
    WINDOW_EXACT,
    'sqlite must return the exact-title match once it is inside the window',
  )
  assert.equal(wide.length, 40)
})

test('SQLite takes the code-point path prefix when a later path holds a non-BMP character', async (t) => {
  const h = await widecharHarness(t, { scanBranchMaxRows: 1, scanBranchPageSize: 1 })
  await ready(h.index)

  // SQLite orders TEXT by UTF-8 bytes (code-point order); a UTF-16 comparison
  // would pick the surrogate-pair path first and silently examine a different row.
  const hits = await searchNotes(h.index, {
    query: Q.singleCharCjk,
    scope: 'project',
    projectId: WIDECHAR_ID,
    limit: 50,
  })
  assert.deepEqual(paths(hits), [WIDECHAR_FIRST], 'sqlite must examine the code-point-first path')
  assert.equal(paths(hits).includes(WIDECHAR_UTF16_FIRST), false)
  assert.equal(hits.truncated, true)
  assert.equal(hits.rowsExamined, 1)
})

test('titleOverlap measures how much two titles share', () => {
  // The two pairs a reader finds by inspecting this repository's own vault: a
  // distilled pitfall duplicating an agent-written one, and a distilled ADR
  // restating another. Both must clear the twin threshold; unrelated same-type
  // titles must not.
  const pitfall = titleOverlap(
    '提示召回按简报剩余额度计费，首轮必然饿死',
    '召回额度按简报剩余计费，首轮必然饿死',
  )
  assert.ok(pitfall >= TITLE_TWIN_OVERLAP, `the duplicated pitfall scores ${pitfall}`)
  const adr = titleOverlap(
    'ADR-35-召回投递：自带索引摘录加独立逐轮上限',
    'ADR-36-ADR-35：召回投递改为自带索引摘录',
  )
  assert.ok(adr > 0.5, `a reworded ADR still scores ${adr}`)
  assert.ok(titleOverlap('调度器后端选型', '重试策略的退避上限') < 0.3)
  assert.equal(titleOverlap('', '调度器后端选型'), 0, 'an empty title shares nothing')
})

test('findTitleTwin stays inside the bound project and the same type', async (t) => {
  const h = await harness(t)
  const index = await h.open()
  await ready(index)
  // The corpus deliberately carries one title in two projects, which is exactly
  // the case a cross-project match would get wrong.
  const twin = await findTitleTwin(index, { title: Q.threeCharCjk + '后端选型', type: 'decision' })
  assert.equal(twin.path, N.alphaDecision, "the twin is this project's note, not beta's")
  assert.notEqual(twin.path, N.betaDecision)
  assert.equal(await findTitleTwin(index, { title: '调度器后端选型', type: 'gotcha' }), null)
  assert.equal(await findTitleTwin(index, { title: '重试策略的退避上限', type: 'decision' }), null)
})

test('candidateNotes enumerates exactly the notes a scoped search can return', async (t) => {
  const h = await harness(t)
  const index = await h.open()
  await ready(index)
  const project = {
    kind: 'project',
    projectId: ALPHA,
    projectId8: String(ALPHA).slice(0, 8),
    excludeStatuses: [...SUPERSEDED_STATUSES],
    type: null,
  }
  const rows = await index.candidateNotes(project)
  const paths = new Set(rows.map((row) => row.path))
  assert.ok(paths.has(N.alphaExactTitle), 'the current note is a candidate')
  assert.ok(paths.has(N.alphaGotcha))
  assert.ok(!paths.has(N.alphaDecisionSuperseded), 'history is excluded by default')
  assert.ok(!paths.has(N.alphaArchived))
  assert.ok(!paths.has(N.betaDecision), 'another project never leaks in')
  assert.ok(!paths.has(N.method), 'global scope is not project scope')
  const row = rows.find((candidate) => candidate.path === N.alphaExactTitle)
  assert.equal(typeof row.hash, 'string')
  assert.equal(typeof row.title, 'string')
  assert.ok(row.body.length > 0, 'the body travels with the row: the store embeds title plus body')

  const withHistory = await index.candidateNotes({ ...project, excludeStatuses: [] })
  const history = new Set(withHistory.map((candidate) => candidate.path))
  assert.ok(history.has(N.alphaDecisionSuperseded))
  assert.ok(history.has(N.alphaArchived))

  const decisions = await index.candidateNotes({
    ...project,
    excludeStatuses: [],
    type: 'decision',
  })
  assert.ok(decisions.length > 0)
  assert.ok(decisions.every((candidate) => candidate.type === 'decision'))
  assert.ok(decisions.some((candidate) => candidate.path === N.alphaDecision))

  const all = await index.candidateNotes({ kind: 'all', excludeStatuses: [] })
  const allPaths = new Set(all.map((candidate) => candidate.path))
  assert.ok(allPaths.has(N.alphaExactTitle))
  assert.ok(allPaths.has(N.betaDecision))
  assert.ok(allPaths.has(N.method))
})

test('source verification overlaps reads without changing the candidate window', async (t) => {
  // The window is 32 candidates for limit 8, and each candidate is stat-ed and
  // hashed. Sequential verification makes that 32 serial round trips; the
  // search may overlap them, bounded, without changing which candidates are
  // verified or what the hits are.
  let current = 0
  let peak = 0
  const inflight = async (...args) => {
    current += 1
    peak = Math.max(peak, current)
    try {
      return await readFile(...args)
    } finally {
      current -= 1
    }
  }
  const h = await windowHarness(t, {
    io: { readdir, stat, readFile: inflight },
  })
  await ready(h.index)
  current = 0
  peak = 0

  const hits = await searchNotes(h.index, {
    query: Q.singleCharCjk,
    scope: 'project',
    projectId: WINDOW_ID,
    limit: 8,
  })
  assert.equal(hits.candidateWindow, 32)
  assert.equal(hits.candidatesScored, 32)
  assert.equal(hits.length, 8)
  assert.equal(paths(hits).includes(WINDOW_EXACT), false)
  assert.ok(peak > 1, `verification stayed sequential (peak in-flight ${peak})`)
  assert.ok(peak <= 16, `verification exceeded its concurrency bound (peak ${peak})`)
})

test(
  'the token branch lets the FTS match drive the plan, not MULTI-INDEX OR',
  { skip: HAS_SQLITE ? false : 'node:sqlite is unavailable on this host' },
  async (t) => {
    // The scope predicate is OR-shaped, and SQLite answers it from the
    // `notes_project` index when the filter columns are bare. That plan prints
    // `VIRTUAL TABLE INDEX 0:=M3`: it scans the whole FTS table and computes
    // bm25 for every row instead of ranking only the matches. The wrong plan is
    // invisible in the results - only in latency (202.5 ms vs 1.5 ms per query
    // on this repository's 1,361-note vault, measured 2026-11-03) - so this
    // case pins the plan itself.
    const h = await harness(t)
    const index = await h.open()
    await ready(index)
    const statement = tokenSourceStatement(
      resolveScope({ scope: 'project', boundProjectId: ALPHA }),
    )
    const match = buildMatchQuery(planQuery(Q.threeCharCjk).tokens)
    assert.notEqual(match, null)

    const { DatabaseSync } = await import('node:sqlite')
    const db = new DatabaseSync(index.status().dbPath)
    try {
      const plan = db
        .prepare('EXPLAIN QUERY PLAN ' + statement.sql)
        .all(match, ...statement.params, 33)
        .map((row) => row.detail)
        .join(' | ')
      assert.equal(
        plan.includes('MULTI-INDEX OR'),
        false,
        'the planner must not route the scope filter through MULTI-INDEX OR: ' + plan,
      )
      assert.equal(
        plan.includes('VIRTUAL TABLE INDEX 0:=M3'),
        false,
        'the FTS match must constrain the scan, not the other way around: ' + plan,
      )
      assert.ok(plan.includes('notes_fts VIRTUAL TABLE INDEX'), plan)
    } finally {
      db.close()
    }

    // The plan is fixed, not the results: the same search still answers.
    const hits = await searchNotes(index, {
      query: Q.threeCharCjk,
      scope: 'project',
      projectId: ALPHA,
    })
    assert.ok(hits.length > 0)
  },
)

test('a retrieval: frontmatter block is indexed as a query surface, not as note content', async (t) => {
  const h = await harness(t)
  const relative = `${ALPHA_DIR}/Docs/向量检索接入.md`
  await mkdir(dirname(join(h.vault, relative)), { recursive: true })
  await writeFile(
    join(h.vault, relative),
    [
      '---',
      'id: "doc-0f3e5c7a-1111-4222-8333-444455556666"',
      'type: "doc"',
      'title: "向量检索接入"',
      'status: "active"',
      `project: "${ALPHA}"`,
      'retrieval:',
      '  questions:',
      '    - "怎么把词面索引和向量索引融合"',
      '  keys_zh: ["混合召回", "词面索引"]',
      '  keys_en: ["hybrid retrieval fusion"]',
      '---',
      '# 向量检索接入',
      '',
      '正文只讲接入方式，不出现那组关键词。',
      '',
    ].join('\n'),
  )
  const index = await h.open()
  await ready(index)
  const hits = await searchNotes(index, {
    query: '词面索引 融合',
    scope: 'project',
    projectId: ALPHA,
  })
  const hit = hits.find((candidate) => candidate.path === relative)
  assert.ok(
    hit,
    `the retrieval keys must make the note findable: ${JSON.stringify(hits.map((h) => h.path))}`,
  )
  assert.ok(hit.signals.tokenHits >= 1, 'the key tokens must have matched')
  // The keys are not content: the snippet is built from the body and never quotes them.
  assert.equal(hit.snippet.includes('词面索引'), false)
  assert.equal(hit.snippet.includes('hybrid retrieval'), false)
  // The internal read still returns the block; only the tool view hides it.
  const note = await readNote(h.vault, relative)
  assert.equal(note.frontmatter.retrieval.keys_zh[0], '混合召回')
})

test('a busy SQLite probe must not quarantine, delete or rebuild a live index', async (t) => {
  const h = await harness(t)
  const first = await h.open()
  await ready(first)
  const dbPath = first.status().dbPath
  await first.close()
  const before = sha256(await readFile(dbPath))
  for (const errcode of [5, 6, 517]) {
    await assert.rejects(
      () =>
        h.open({
          openDatabase: () => {
            throw Object.assign(new Error('database is locked'), {
              code: 'ERR_SQLITE_ERROR',
              errcode,
            })
          },
        }),
      (error) => error.code === 'sqlite-unavailable',
    )
    assert.equal(sha256(await readFile(dbPath)), before)
    assert.deepEqual(
      (await readdir(dirname(dbPath))).filter((name) => name.includes('.corrupt-')),
      [],
    )
  }
})
test('overlapping cold scans keep a single FTS row for each note', async (t) => {
  const h = await harness(t)
  const indexes = await Promise.all([h.open(), h.open(), h.open()])
  await Promise.all(indexes.map((i) => ready(i)))
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(indexes[0].status().dbPath)
  try {
    assert.equal(
      db.prepare('SELECT count(*) AS n FROM notes').get().n,
      db.prepare('SELECT count(*) AS n FROM notes_fts').get().n,
    )
    assert.equal(
      db
        .prepare(
          'SELECT count(*) AS n FROM notes LEFT JOIN notes_fts f ON notes.rowid=f.rowid WHERE f.rowid IS NULL',
        )
        .get().n,
      0,
    )
    for (const i of indexes) assert.equal(i.status().quarantined.length, 0)
  } finally {
    db.close()
  }
})
test('a failed derived write rolls back both the note hash and its FTS update', async (t) => {
  const h = await harness(t)
  const index = await h.open()
  await ready(index)
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(index.status().dbPath)
  try {
    const read = () =>
      db
        .prepare(
          'SELECT n.hash,f.body FROM notes n JOIN notes_fts f ON n.rowid=f.rowid WHERE n.path=?',
        )
        .get(N.alphaGotcha)
    const old = read()
    assert.ok(old)
    db.exec(
      "CREATE TRIGGER reject_test_fm BEFORE INSERT ON fm_kv BEGIN SELECT RAISE(ABORT,'test failure'); END;",
    )
    await writeFile(
      at(h.vault, N.alphaGotcha),
      '---\ntitle: Revised heading\nproject: ' +
        ALPHA +
        '\nstatus: active\n---\nChanged for test.\n',
    )
    await assert.rejects(() => index.refresh({ full: true }), /test failure/u)
    assert.deepEqual(read(), old)
    db.exec('DROP TRIGGER reject_test_fm')
    await index.refresh({ full: true })
    assert.match(read().body, /Changed for test/u)
  } finally {
    db.close()
  }
})
