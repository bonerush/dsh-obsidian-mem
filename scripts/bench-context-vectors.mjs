// Manual-only ranking experiment over pinned public data. Never reads a user vault.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { resolveScope } from '../lib/search.js'
import { verifiedBatches } from './bench-context-evidence.mjs'
import { collect, summarize } from './bench-evidence.mjs'
import { benchmarkIdentity, isBenchmarkMain } from './bench-identity.mjs'

const checkout = fileURLToPath(new URL('../', import.meta.url))
const helper = fileURLToPath(new URL('./bench-context-encoder.py', import.meta.url))

/** Exact body windows, 80 code points apart with room for two ellipses. */
export function windowsOf(text) {
  const chars = [...text.replace(/\s+/gu, ' ').trim()]
  const windows = []
  for (let i = 0; i < chars.length; i += 80) {
    const pos = Math.min(i, Math.max(0, chars.length - 118))
    windows.push(
      chars
        .slice(pos, pos + 118)
        .join('')
        .trim(),
    )
    if (pos + 118 >= chars.length) break
  }
  return windows
}

/** Fixed k=60 reciprocal rank fusion. A document gets only one vote per list. */
export function fuseCandidates(lexical, dense, limit, excerpt = 'rank') {
  if (!['rank', 'lexical', 'dense'].includes(excerpt)) throw new RangeError('Unknown quote source')
  const entries = new Map()
  for (const [source, hits] of Object.entries({ lexical, dense })) {
    const seen = new Set()
    hits.slice(0, 12).forEach((hit, i) => {
      if (seen.has(hit.path)) return
      seen.add(hit.path)
      const item = entries.get(hit.path) ?? { hit, best: i, score: 0 }
      if (source === excerpt || (excerpt === 'rank' && i < item.best)) {
        item.best = i
        item.hit = hit
      }
      item.score += 1 / (61 + i)
      entries.set(hit.path, item)
    })
  }
  return [...entries.values()]
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((x) => x.hit)
}

function inputOf(batch) {
  const windows = [],
    owners = []
  for (const [i, doc] of batch.docs.entries()) {
    for (const window of windowsOf(doc.body)) {
      windows.push(window)
      owners.push(i)
    }
  }
  return { windows, owners, queries: batch.queries.map((q) => q.question) }
}

function experiment(batch, input, ranks, arm) {
  const results = new Map(
    input.queries.map((q, i) => [
      q,
      ranks[i].map((pos) => ({
        path: batch.docs[input.owners[pos]].path,
        snippet: input.windows[pos],
      })),
    ]),
  )
  return ({ db, i, ordinary, projectId }) =>
    async (args) => {
      if (args.automaticRecall) return ordinary(args)
      const dense = results.get(args.query)
      assert(dense)
      if (arm[i] === 'dense') return dense.slice(0, args.limit)
      const hits = await db.search({
        query: args.query,
        limit: 12,
        focusBody: true,
        filters: { ...resolveScope({ boundProjectId: projectId }), contextEvidence: true },
      })
      if (arm[i] === 'manual-evidence') return hits.slice(0, args.limit)
      return fuseCandidates(hits, dense, args.limit, arm[i].split('-')[1])
    }
}

/** Inference uses a separate, optional offline Python environment. No model
 * client is installed in the plugin. The JSON contains only aggregate times,
 * question identifiers, neutral result paths and evidence flags. */
export async function compare(name, source, output, modelDir, python, flag) {
  if (flag !== undefined && flag !== '--quotes') throw new RangeError('Optional flag: --quotes')
  if (!output || !modelDir || !python)
    throw new Error('Provide corpus, data file, new output, model directory and Python executable')
  const { batches, ...meta } = await verifiedBatches(name, source)
  const samples = [...batches].map((b) => ({
    ...b,
    queries: b.queries.filter((q) => q.question.trim()),
  }))
  const inputs = samples.map(inputOf)
  const dir = await mkdtemp(join(tmpdir(), 'mem-vector-probe-'))
  const input = join(dir, 'input.json'),
    result = join(dir, 'ranks.json')
  const arms = ['manual-evidence', 'dense', 'rrf']
  if (flag) arms.push('rrf-lexical', 'rrf-dense')
  const engines = arms.map(() => checkout),
    rows = []
  const identity = await benchmarkIdentity(import.meta.url, engines)
  try {
    await writeFile(input, JSON.stringify(inputs), { mode: 0o600, flag: 'wx' })
    await promisify(execFile)(python, ['-I', '-B', helper, modelDir, input, result], {
      env: {
        ...process.env,
        HF_HUB_OFFLINE: '1',
        TOKENIZERS_PARALLELISM: 'false',
        OPENBLAS_NUM_THREADS: '1',
        VECLIB_MAXIMUM_THREADS: '1',
      },
    })
    const { ranks, ...inference } = JSON.parse(await readFile(result, 'utf8'))
    assert.equal(ranks.length, samples.length)
    for (const [k, batch] of samples.entries()) {
      const scorer = experiment(batch, inputs[k], ranks[k], arms)
      rows.push(...(await collect(batch, engines, rows.length, scorer)))
    }
    if (flag) {
      for (const { arms: outputs } of rows) {
        for (const i of [3, 4]) assert.deepEqual(outputs[i].manual.paths, outputs[2].manual.paths)
      }
    }
    const summary = summarize(
      rows,
      engines,
      samples.reduce((n, b) => n + (b.excluded ?? 0), 0) + (name === 'cmrc-trial' ? 2 : 0),
    )
    const encoderSha256 = createHash('sha256')
      .update(await readFile(helper))
      .digest('hex')
    const windows = inputs.reduce((n, b) => n + b.windows.length, 0)
    await writeFile(
      output,
      JSON.stringify({
        name,
        ...meta,
        arms,
        ...identity,
        encoderSha256,
        inference,
        windows,
        note: 'Manual ranking only. All automatic arms repeat the lexical control. Per-query timings exclude offline vector preparation.',
        summary,
        rows,
      }) + '\n',
      { flag: 'wx' },
    )
    return { name, inference, windows, summary }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

if (isBenchmarkMain(import.meta))
  console.log(JSON.stringify(await compare(...process.argv.slice(2))))
