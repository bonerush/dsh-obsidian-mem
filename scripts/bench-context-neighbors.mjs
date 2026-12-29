// Offline, within-project contrast over the same twelve visible candidates.
// The manual and automatic columns are separate experiments, paired by row
// solely to reuse the existing public-data harness and bootstrap summaries.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { searchContext } from '../lib/context-search.js'
import { personalizedPageRank } from '../lib/graph-ppr.js'
import { indexText } from '../lib/index-text.js'
import { CURRENT_REQUEST } from '../lib/recall-cues.js'
import { verifiedBatches } from './bench-context-evidence.mjs'
import { collect, summarize } from './bench-evidence.mjs'
import { benchmarkIdentity, isBenchmarkMain } from './bench-identity.mjs'

const arms = ['context', 'idf', 'graph', 'shift']
const automaticFloors = [0, 0.2, 0.35, 0.5]
const terms = (text) => new Set(indexText(text))

/** Remove results below a fixed fraction of distinct requested terms. */
export function filterDelivery(hits, request, floor) {
  if (!floor) return hits
  const wanted = [...terms(request)]
  return hits.filter((h) => {
    const visible = terms(h.snippet)
    return wanted.length > 0 && wanted.filter((t) => visible.has(t)).length / wanted.length >= floor
  })
}

/** Rerank only verified results. The shifted graph preserves group sizes but
 * assigns each excerpt's tags to a different path before propagation. */
export function supplement(hits, query, method) {
  if (!arms.includes(method)) throw new RangeError('Unknown reranking method')
  if (method === 'context' || hits.length < 2) return hits
  const words = hits.map((h) => terms(h.snippet)),
    wanted = terms(query)
  const freq = new Map()
  for (const list of words) for (const t of list) freq.set(t, (freq.get(t) ?? 0) + 1)
  let scores
  if (method === 'idf') {
    const weights = [...wanted].map((t) => [
      t,
      Math.log((hits.length + 1) / ((freq.get(t) ?? 0) + 0.5)),
    ])
    const sum = weights.reduce((a, entry) => a + entry[1], 0) || 1
    scores = words.map(
      (w, i) =>
        0.35 / (i + 1) +
        (0.65 * weights.reduce((a, [t, weight]) => (w.has(t) ? a + weight : a), 0)) / sum,
    )
  } else {
    const tags = [],
      nodes = hits.map(({ path, status }) => ({ nodeId: path, path, status }))
    for (const [i, list] of words.entries()) {
      const noteId = hits[method === 'graph' ? i : (i + 1) % hits.length].path
      for (const t of list) {
        if (t.length >= 2 && !wanted.has(t) && freq.get(t) >= 2 && freq.get(t) <= 4)
          tags.push({ noteId, tag: t })
      }
    }
    const ranked = personalizedPageRank({ snapshot: { nodes, tags }, lexicalTop: hits })
    const peak = ranked[0]?.score ?? 1
    const propagated = new Map(ranked.map((h) => [h.path, h.score / peak]))
    scores = hits.map((h, i) => 0.7 / (i + 1) + 0.3 * (propagated.get(h.path) ?? 0))
  }
  return hits
    .map((hit, i) => ({ hit, score: scores[i] }))
    .sort((a, b) => b.score - a.score)
    .map((r) => r.hit)
}

function strategy({ db, i, projectId, dir, vaultRoot }) {
  const context = {
    vaultRoot,
    kind: 'project',
    atRoot: true,
    areaId: projectId,
    ancestors: [],
    binding: { projectId, relativeDir: dir.split('/').slice(0, 2).join('/') },
  }
  const policy = { enabled: true, history: false, excludedProjects: [] }
  return async (args) => {
    const intent = args[CURRENT_REQUEST] ?? args.denseQuery ?? args.query
    const hits = await searchContext({
      index: db,
      context,
      policy,
      args: {
        ...args,
        scope: 'context',
        intent,
        limit: args.automaticRecall ? args.limit : 12,
      },
    })
    return args.automaticRecall
      ? filterDelivery(hits, intent, automaticFloors[i])
      : supplement(hits, args.query, arms[i]).slice(0, args.limit)
  }
}

/** Accept only pinned public inputs. Save per-query scores, never dialogue. */
export async function compareNeighbors(name, source, output) {
  assert(output, 'Use a new report path')
  const { batches, ...metadata } = await verifiedBatches(name, source)
  const engines = arms.map(() => fileURLToPath(new URL('../', import.meta.url)))
  const identity = await benchmarkIdentity(import.meta.url, engines)
  const rows = []
  let excluded = 0
  for (const batch of batches) {
    const queries = batch.queries.filter((q) => q.question?.trim())
    excluded += (batch.excluded ?? 0) + batch.queries.length - queries.length
    rows.push(...(await collect({ ...batch, queries }, engines, rows.length, strategy)))
  }
  const summary = summarize(rows, engines, excluded)
  const runnerSha256 = createHash('sha256')
    .update(await readFile(new URL('./bench-evidence.mjs', import.meta.url)))
    .digest('hex')
  await writeFile(
    output,
    JSON.stringify({
      name,
      ...metadata,
      arms,
      automaticFloors,
      ...identity,
      runnerSha256,
      summary,
      rows,
    }) + '\n',
    { flag: 'wx' },
  )
  return summary
}
if (isBenchmarkMain(import.meta))
  console.log(JSON.stringify(await compareNeighbors(...process.argv.slice(2))))
