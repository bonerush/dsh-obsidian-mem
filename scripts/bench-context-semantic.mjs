// Optional loopback study. These small synthetic controls measure retrieval, not task success.
import assert from 'node:assert/strict'
import { readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { validateConfig } from '../lib/config.js'
import { searchContext } from '../lib/context-search.js'
import { readNote } from '../lib/index-db.js'
import { chunkNoteSections } from '../lib/markdown-sections.js'
import { promptRecall } from '../lib/prompt-recall.js'
import { serializeRecallTracker } from '../lib/recall-state.js'
import { createScopedRetrieval } from '../lib/scoped-retrieval.js'
import { benchScopes, measureScope } from './bench-context-scope.mjs'
import { checkLocalModel, timings, withCorpus, withProvider } from './bench-feedback-fixtures.mjs'

/** Development, two holdouts, then three exploratory language controls. */
export async function feedbackPairs() {
  const url = new URL('../test/fixtures/context-scope/feedback.json', import.meta.url)
  const groups = JSON.parse(await readFile(url, 'utf8'))
  assert.deepEqual(Object.keys(groups), [
    'span-fixture',
    'holdout-a',
    'holdout-b',
    'cross-lang',
    'cross-extra',
    'english',
  ])
  for (const rows of Object.values(groups)) {
    assert.equal(rows.length, 12)
    assert.equal(new Set(rows.map(([title]) => title)).size, 12)
    assert.ok(
      rows.every(
        (row) =>
          row.length === 4 &&
          row.every((text) => typeof text === 'string' && text.trim()) &&
          row[2] !== row[3],
      ),
    )
  }
  return groups
}

/** Read per-path hint flags so a navigation-only result cannot count as a quoted answer. */
export async function evaluate(queries, corpus, memory, audit, automatic = false) {
  const start = audit.provider.requests
  const samples = [],
    answers = []
  const grades = { excerpt: 0, hint: 0, targetExcerpt: 0, targetHint: 0, nearMiss: 0, chars: 0 }
  const search = corpus.search(memory)
  for (const [id, query] of queries) {
    const gold = id === null ? [] : [id]
    const began = performance.now()
    let paths
    if (automatic) {
      const seenPaths = new Set()
      const answer = await promptRecall({ prompt: query, seenPaths, search })
      paths = answer.paths
      assert.ok(answer.chars <= 900 && paths.length <= 3 && answer.outcome !== 'aborted')
      const { entries } = serializeRecallTracker(seenPaths)
      grades.chars += answer.chars
      if (answer.outcome === 'near-miss') grades.nearMiss++
      for (const path of paths) {
        const entry = entries.find((e) => e[0] === path)
        assert.ok(entry)
        const hint = entry[7] === true
        grades[hint ? 'hint' : 'excerpt']++
        if (gold.includes(corpus.labels.get(path))) grades[hint ? 'targetHint' : 'targetExcerpt']++
      }
    } else paths = (await corpus.read(memory, query)).map((h) => h.path)
    samples.push(performance.now() - began)
    answers.push({ gold, actual: paths.map((path) => corpus.labels.get(path)), forbidden: [] })
  }
  const { hit1, hit3, falsePositives, wrongResults } = measureScope(answers)
  return {
    ...timings(samples),
    hit1,
    hit3,
    falsePositives,
    wrongResults,
    ...(automatic ? grades : {}),
    requests: audit.provider.requests - start,
  }
}

async function paired(root, rows, audit) {
  return withCorpus(root, rows, audit, async (corpus) => {
    const report = {}
    for (const key of ['lexical', 'semantic']) {
      const run = (field, automatic) =>
        evaluate(
          rows.map((row, i) => [field === 3 ? null : i, row[field]]),
          corpus,
          corpus[key],
          audit,
          automatic,
        )
      const start = performance.now()
      const cold = await corpus.read(corpus[key], rows[0][2])
      const coldMs = +(performance.now() - start).toFixed(3)
      report[key] = {
        coldMs,
        coldHits: cold.length,
        exact: await run(0),
        paraphrase: await run(2),
        negative: await run(3),
        autoParaphrase: await run(2, true),
        autoNegative: await run(3, true),
      }
      if (key === 'lexical') assert.equal(audit.provider.requests, 0)
    }
    return report
  })
}

// Build an independent allowlist from the synthetic Markdown. benchScopes has no
// ancestors and no shared, cross-project or sibling passages eligible for embedding.
async function inventory(vaultRoot, home) {
  const docs = []
  for (const name of await readdir(vaultRoot, { recursive: true })) {
    const path = name.replaceAll('\\', '/')
    if (!/^(?:Projects|Library)\/.*\.md$/u.test(path)) continue
    const note = await readNote(vaultRoot, path, null, { home })
    docs.push({
      project: note.projectId,
      area: note.frontmatter.mem_area,
      chunks: chunkNoteSections(note),
    })
  }
  return docs
}

async function fixed(root, set, audit) {
  let scoped, docs
  const search = async (input) => {
    const { index, context, policy, args } = input
    if (context.binding)
      context.binding = { ...context.binding, registered: true, hubVerified: true }
    if (!scoped) {
      const config = validateConfig({
        vaultPath: context.vaultRoot,
        contextSemantic: true,
        retrievalEngine: 'hybrid',
        retrievalProvider: audit.retrievalProvider,
      })
      scoped = createScopedRetrieval({ config, home: root, dataRoot: join(root, 'data') })
      docs = await inventory(context.vaultRoot, root)
    }
    const project = context.binding?.projectId
    const { allowed } = audit
    allowed.query = new Set([args.denseQuery ?? args.query])
    allowed.passage.clear()
    for (const doc of docs) {
      if (project ? doc.project !== project : doc.project || !doc.area) continue
      if (doc.area && doc.area !== context.areaId) continue
      for (const { text } of doc.chunks) allowed.passage.add(text)
    }
    const hybrid = scoped.forSelection(index, {
      policy: { ...policy, generation: Number(policy.history) },
      context,
      check: async () => context,
      key: [context.vaultRoot, context.kind, context.areaId, policy.history].join('\0'),
    })
    assert.equal(!!hybrid, context.kind === 'project' || context.kind === 'personal')
    return searchContext({ ...input, hybrid })
  }
  const report = {}
  try {
    for (const [arm, run] of [
      ['lexical', searchContext],
      ['semantic', search],
    ]) {
      const { summary } = await benchScopes('sqlite', run, set)
      const splits = set === 'base' ? ['dev', 'check'] : [set]
      for (const split of splits) {
        const out = (report[split] ??= {})
        out[arm] = {}
        for (const name of set === 'base' ? ['production'] : ['production', 'automatic']) {
          const {
            answerable,
            negatives,
            hit1,
            hit3,
            falsePositives,
            wrongResults,
            forbidden,
            p50,
            p95,
          } = summary[split][name]
          assert.equal(answerable, set === 'base' ? 17 : 34)
          assert.equal(negatives, set === 'base' ? 13 : 26)
          assert.equal(forbidden, 0)
          out[arm][name === 'production' ? 'manual' : 'automatic'] = {
            n: answerable + negatives,
            answerable,
            negatives,
            hit1,
            hit3,
            falsePositives,
            wrongResults,
            forbidden,
            p50,
            p95,
          }
        }
      }
    }
    return report
  } finally {
    await scoped?.close()
  }
}

/** Fixed SQLite sets use a simulated selection. Paired samples use the actual resolver. */
export async function localComparison(root) {
  assert.ok(
    process.env.HOME === root &&
      process.env.DSH_HOME === join(root, 'dsh') &&
      process.env.CODEX_HOME === join(root, 'codex'),
  )
  await checkLocalModel()
  const fixedScopes = { backend: 'sqlite', policy: 'fixed synthetic selection' }
  for (const set of ['base', 'transfer', 'field']) {
    fixedScopes[set] = await withProvider(true, (audit) => fixed(join(root, set), set, audit))
  }
  const pairs = {}
  for (const [key, rows] of Object.entries(await feedbackPairs())) {
    pairs[key] = await withProvider(true, (audit) => paired(join(root, key), rows, audit))
  }
  return { fixedScopes, pairs }
}
