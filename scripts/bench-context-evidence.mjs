// Usage: node scripts/bench-context-evidence.mjs <corpus> <verified JSON> <new-output>
// Comparison with exactly the same notes, question order, source alignment and limits
// as the repository's evidence evaluator. The caller supplies a public corpus, no vault.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { searchContext } from '../lib/context-search.js'
import { resolveScope, searchNotes } from '../lib/search.js'
import { indexText } from '../lib/index-text.js'
import { CURRENT_REQUEST } from '../lib/recall-cues.js'
import { collect, datasets, episodeNote, summarize } from './bench-evidence.mjs'
import { benchmarkIdentity, isBenchmarkMain } from './bench-identity.mjs'

const snapshots = {
  'tim-world': ['tim', 'world', 'a6835de49ee3338436a2b0fc7f5fc4c32da164d39e3157c6f5fd4f6912bfb961'],
  'tim-pool': ['tim', 'pool', 'a6835de49ee3338436a2b0fc7f5fc4c32da164d39e3157c6f5fd4f6912bfb961'],
  'cmrc-dev': ['cmrc', 'all', 'e9ff74231f05c230c6fa88b84441ee334d97234cbb610991cd94b82db00c7f1f'],
  'cmrc-trial': ['cmrc', 'all', 'f3fae95b57da8e03afb2b57467dd221417060ef4d82db13bf22fc88589f3a6f3'],
  'locomo-en': [
    'locomo',
    'test',
    '79fa87e90f04081343b8c8debecb80a9a6842b76a7aa537dc9fdf651ea698ff4',
  ],
  'locomo-zh': [
    'locomo',
    'test',
    '3e3d9aa70c59c35b0254553314e15a0df4a340a2aea7d3781b95c7d1944c7f5d',
  ],
}
const sessionSha256 = '53a6545cfcdcf6c14fc191662decb6455cbe1ea0f8f79c39801d07ffb8f6ea34'

/** Compare within-world retrieval and an artificial single-pool stress test.
 * Gold windows, representations and item ledgers never select the corpus.
 * No-answer prompts measure delivery volume only, not answer correctness.
 */
export function* timBatches(sessions, questions, pool) {
  const batches = new Map(),
    known = new Map()
  const batchKey = (row) => (pool ? 'pool' : row.world_id)
  for (const session of sessions) {
    const key = batchKey(session)
    if (!batches.has(key)) batches.set(key, { docs: [], queries: [] })
    const batch = batches.get(key)
    const doc = episodeNote(
      batch.docs.length + 1,
      session.turns.map((t) => ({
        id: t.turn_id,
        speaker: t.speaker_id,
        content: t.text,
      })),
    )
    assert(!known.has(session.session_id))
    known.set(session.session_id, { doc, world: session.world_id })
    batch.docs.push(doc)
  }
  for (const q of questions) {
    const paths = new Set(),
      turns = new Set()
    for (const id of q.evidence_session_ids) {
      const { doc, world } = known.get(id)
      assert.equal(world, q.world_id)
      if (!q.unanswerable) paths.add(doc.path)
      for (const r of doc.ranges) turns.add(r.id)
    }
    const gold = new Set(q.unanswerable ? [] : q.evidence_turn_ids)
    assert(q.unanswerable || (paths.size && gold.size && [...gold].every((id) => turns.has(id))))
    batches.get(batchKey(q)).queries.push({
      id: q.question_id,
      group: q.world_id,
      category: q.question_type,
      question: q.prompt,
      paths,
      gold,
      abstain: q.unanswerable,
    })
  }
  for (const batch of batches.values()) if (batch.queries.length) yield batch
}
const sha = (b) => createHash('sha256').update(b).digest('hex')
const checkout = fileURLToPath(new URL('../', import.meta.url))
/** Offline-only ablations. Interpolate reciprocal rank and unique query
 * coverage, then optionally penalize overlap with the selected excerpts. */
export function rescore(hits, query, variant, limit) {
  const terms = new Set(indexText(query))
  const common = (a, b) => [...a].filter((t) => b.has(t)).length
  const remaining = hits.map((hit, i) => {
    const words = new Set(indexText(hit.snippet))
    return {
      hit,
      words,
      score: 0.35 / (i + 1) + (0.65 * common(terms, words)) / Math.max(1, terms.size),
    }
  })
  const selected = []
  while (remaining.length && selected.length < limit) {
    let best = -Infinity,
      idx = 0
    for (const [i, { score, words }] of remaining.entries()) {
      const overlap =
        variant === 'mmr'
          ? Math.max(
              0,
              ...selected.map((p) => {
                const count = common(words, p.words)
                return count / Math.max(1, p.words.size + words.size - count)
              }),
            )
          : 0
      const value = 0.7 * score - 0.3 * overlap
      if (value > best) {
        best = value
        idx = i
      }
    }
    selected.push(...remaining.splice(idx, 1))
  }
  return selected.map((x) => x.hit)
}

function strategy({ db, ordinary, projectId, dir, vaultRoot }, variant) {
  if (variant === 'legacy') return ordinary
  if (variant === 'sparse-rrf')
    return (args) =>
      args.automaticRecall ? ordinary(args) : searchNotes(db, { ...args, engine: 'sparse' })
  if (variant !== 'context')
    return async (args) => {
      if (args.automaticRecall) return ordinary(args)
      const rerank = variant === 'coverage' || variant === 'mmr'
      const hits = await db.search({
        query: args.query,
        limit: rerank ? 12 : args.limit,
        focusBody: true,
        filters: { ...resolveScope({ boundProjectId: projectId }), contextEvidence: true },
      })
      return rerank ? rescore(hits, args.query, variant, args.limit) : hits
    }
  const context = {
    vaultRoot,
    kind: 'project',
    atRoot: true,
    areaId: projectId,
    ancestors: [],
    binding: { projectId, relativeDir: dir.split('/').slice(0, 2).join('/') },
  }
  const policy = { enabled: true, history: false, excludedProjects: [] }
  return (args) =>
    searchContext({
      index: db,
      args: { ...args, scope: 'context', intent: args[CURRENT_REQUEST] },
      context,
      policy,
    })
}

/** Only the frozen public data files can enter an offline experiment. */
export async function verifiedBatches(name, path) {
  if (!Object.hasOwn(snapshots, name) || !path)
    throw new Error(
      'Use cmrc-dev, cmrc-trial, locomo-en, locomo-zh, tim-world or tim-pool, verified data and a new output file',
    )
  const [dataset, split, sha256] = snapshots[name]
  const raw = await readFile(dataset === 'tim' ? join(path, 'questions.jsonl') : path)
  assert.equal(sha(raw), sha256, 'Use the pinned source file')
  let batches
  if (dataset === 'tim') {
    const dialogue = await readFile(join(path, 'sessions.jsonl'))
    assert.equal(sha(dialogue), sessionSha256, 'Use the pinned session file')
    const lines = (bytes) =>
      bytes
        .toString()
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line))
    batches = timBatches(lines(dialogue), lines(raw), split === 'pool')
  } else batches = datasets[dataset](JSON.parse(raw), split)
  return { batches, dataset, split, sha256, ...(dataset === 'tim' ? { sessionSha256 } : {}) }
}

/** Replay only pinned public inputs. Results never contain the source dialogue. */
export async function measure(name, path, output, flag) {
  if (flag !== undefined && flag !== '--variants') throw new RangeError('Optional flag: --variants')
  const arms = flag
    ? ['legacy', 'manual-evidence', 'sparse-rrf', 'coverage', 'mmr']
    : ['legacy', 'manual-evidence', 'context']
  if (!output) throw new Error('Use a new output path')
  const { dataset, split, sha256, batches } = await verifiedBatches(name, path)
  const engines = arms.map(() => checkout)
  const identity = await benchmarkIdentity(import.meta.url, engines)
  const runnerSha256 = sha(await readFile(new URL('./bench-evidence.mjs', import.meta.url)))
  const rows = [],
    blank = []
  let excluded = 0
  for (const batch of batches) {
    // Two CMRC trial rows lack a question. Track them instead of inventing a query.
    for (const q of batch.queries) if (!q.question?.trim()) blank.push(q.id)
    const queries = batch.queries.filter((q) => q.question?.trim())
    rows.push(
      ...(await collect({ ...batch, queries }, engines, rows.length, (opts) =>
        strategy(opts, arms[opts.i]),
      )),
    )
    excluded += batch.excluded ?? 0
  }
  assert.equal(blank.length, name === 'cmrc-trial' ? 2 : 0)
  const summary = summarize(rows, engines, excluded + blank.length)
  const report = {
    name,
    dataset,
    split,
    arms,
    sha256,
    ...(dataset === 'tim' ? { sessionSha256 } : {}),
    ...identity,
    runnerSha256,
    blank,
    summary,
    rows,
  }
  await writeFile(output, JSON.stringify(report) + '\n', { flag: 'wx' })
  return summary
}

if (isBenchmarkMain(import.meta))
  console.log(JSON.stringify(await measure(...process.argv.slice(2))))
