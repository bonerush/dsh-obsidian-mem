// Offline paired measurement. Give paths to the official JSON, the reference
// checkout, and one or more other checkouts. No external models, no real vault.
// node scripts/bench-evidence.mjs locomo locomo10.json dev new.json ./before ./after
// node scripts/summarize-evidence.mjs new.json 0 1
// Use "all" outside LoCoMo. REALTALK takes a directory of Chat_*.json, AMA
// takes one JSONL file. The other datasets each use one JSON file. Input bytes
// must match the frozen hashes. Only supply trusted local checkout paths.
// Results record scores and neutral paths. The output file must not exist.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { benchmarkIdentity, isBenchmarkMain } from './bench-identity.mjs'

const clean = (s) => s.replace(/\s+/gu, ' ').trim()
const hash = (s) => createHash('sha256').update(s).digest('hex')
const sources = {
  realtalk: '8a50f484d46011bb422605c5ad87f7449647440668f35ca8a840fb509242c37d',
  ama: '45c36052e1520d87ad9de4114f71c9df42d4aac9cf158c0c353e800b653d65ff',
  locomo: '79fa87e90f04081343b8c8debecb80a9a6842b76a7aa537dc9fdf651ea698ff4',
  longmem: 'd6f21ea9d60a0d56f34a05b609c79c88a451d2ae03597821ea3d5a9678c3a442',
  cmrc: 'e9ff74231f05c230c6fa88b84441ee334d97234cbb610991cd94b82db00c7f1f',
}
const projectId = '550e8400-e29b-41d4-a716-446655440000'
const dir = 'Projects/episodes--550e8400/Docs'
const relative = (id) => dir + '/session_' + id + '.md'

// Construct content before looking up relevance. Verify each span against the
// exact whitespace-normalized text the user can see, including any title.
function note(num, turns) {
  const title = 'Session ' + num,
    path = relative(num)
  const parts = [],
    ranges = []
  let size = title.length + 1
  for (const { speaker, content, id } of turns) {
    const text = clean(content),
      prefix = speaker ? speaker + ': ' : ''
    if (!text) continue
    const start = size + prefix.length,
      end = start + text.length
    parts.push(prefix + text)
    ranges.push({ id, start, end })
    size = end + 1
  }
  const body = parts.join('\n'),
    text = title + ' ' + clean(body)
  const normalized = turns.map((t) => clean(t.content)).filter(Boolean)
  for (const [i, r] of ranges.entries()) assert.equal(text.slice(r.start, r.end), normalized[i])
  return { body, title, path, text, ranges }
}

export { note as episodeNote }

// The first three conversations are for development only. Numeric splits
// shard their questions, so shards can share conversation histories.
function* locomo(data, split) {
  for (const [c, sample] of data.entries()) {
    if (split === 'test' ? c < 3 : split !== 'all' && c >= 3) continue
    const docs = [],
      known = new Map()
    for (const [key, turns] of Object.entries(sample.conversation)) {
      if (!/^session_\d+$/u.test(key)) continue
      const d = note(
        key.slice(8),
        turns.map((t) => ({ speaker: t.speaker, content: t.text, id: t.dia_id })),
      )
      docs.push(d)
      for (const t of d.ranges) known.set(t.id, d.path)
    }
    const queries = []
    let excluded = 0
    for (const [i, q] of sample.qa.entries()) {
      const id = sample.sample_id + '-' + i
      if (
        q.category === 5 ||
        (/^\d$/u.test(split) && parseInt(hash(id).slice(0, 8), 16) % 4 !== Number(split))
      )
        continue
      const gold = new Set(q.evidence)
      if (!gold.size || [...gold].some((e) => !known.has(e))) {
        excluded++
        continue
      }
      queries.push({
        id,
        group: sample.sample_id,
        category: q.category,
        question: q.question,
        gold,
        paths: new Set([...gold].map((e) => known.get(e))),
      })
    }
    yield { docs, queries, excluded }
  }
}

function* longmem(data) {
  for (const [i, q] of data.entries()) {
    // A source session id can recur. Keep both positions and use the source
    // ids only for session labels, independently of per-turn has_answer.
    const docs = q.haystack_sessions.map((s, j) =>
      note(
        j + 1,
        s.map((t, k) => ({ speaker: t.role, content: t.content, id: j + '-' + k })),
      ),
    )
    const gold = new Set(),
      paths = new Set(),
      abstain = q.question_id.endsWith('_abs')
    if (!abstain) {
      for (const [j, turns] of q.haystack_sessions.entries()) {
        if (q.answer_session_ids.includes(q.haystack_session_ids[j])) paths.add(docs[j].path)
        for (const [k, t] of turns.entries()) if (t.has_answer) gold.add(j + '-' + k)
      }
      assert(paths.size && gold.size)
    }
    yield {
      docs,
      queries: [
        {
          id: q.question_id,
          group: i,
          category: q.question_type,
          question: q.question,
          gold,
          paths,
          abstain,
        },
      ],
    }
  }
}

function* cmrc(data) {
  const docs = [],
    queries = []
  for (const { paragraphs } of data.data)
    for (const { context, qas } of paragraphs) {
      const d = note(docs.length + 1, [{ content: context, id: 'p' }])
      docs.push(d)
      for (const q of qas) {
        const refs = []
        for (const a of q.answers) {
          if (context.slice(a.answer_start, a.answer_start + a.text.length) !== a.text) continue
          const word = clean(a.text),
            end =
              d.title.length + 1 + clean(context.slice(0, a.answer_start + a.text.length)).length
          const start = end - word.length
          if (word && d.text.slice(start, end) === word) refs.push({ word, start, end })
        }
        assert(refs.length)
        queries.push({
          id: q.id,
          group: docs.length,
          category: 'zh',
          question: q.question,
          gold: new Set(['p']),
          paths: new Set([d.path]),
          refs,
        })
      }
    }
  yield { docs, queries }
}

function* realtalk(data) {
  const sessions = data.map((x, i) => ({
    sample_id: 'group-' + i,
    conversation: Object.fromEntries(
      Object.entries(x)
        .filter(([k]) => /^session_\d+$/u.test(k))
        .map(([k, turns]) => [
          k,
          turns.map((t) => ({ speaker: t.speaker, text: t.clean_text, dia_id: t.dia_id })),
        ]),
    ),
    qa: x.qa,
  }))
  yield* locomo(sessions, 'all')
}

function terms(text) {
  return new Set(text.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? [])
}

// No reference positions exist in the agent trajectories. Keep this overlap
// diagnostic separate from evidence labels and from actual task execution.
function* ama(data) {
  for (const [i, e] of data.entries()) {
    const docs = []
    for (const turn of e.trajectory) {
      const text = [turn.action, turn.observation].filter((s) => s?.trim()).join('\n')
      const chars = [...text]
      for (let offset = 0; offset < chars.length; offset += 160000) {
        const content = chars.slice(offset, offset + 160000).join('')
        if (content.trim()) docs.push(note(docs.length + 1, [{ content, id: turn.turn_idx }]))
      }
    }
    const corpus = terms(docs.map((d) => d.body).join(' '))
    const queries = e.qa_pairs.map((q) => {
      const blocked = terms(q.question)
      const target = [...terms(q.answer)].filter((t) => !blocked.has(t) && corpus.has(t))
      return { id: q.question_uuid, group: i, category: e.domain, question: q.question, target }
    })
    yield { docs, queries }
  }
}

function overlap(hits, target) {
  const quotes = hits.slice(0, 3).map((h) => [...clean(h.snippet ?? '')].slice(0, 120).join(''))
  const visible = terms(quotes.join(' '))
  const n = target.filter((w) => visible.has(w)).length
  return {
    termRecall: target.length ? n / target.length : 0,
    supported: Number(target.length > 0),
    anyTerm: Number(n > 0),
    shown: quotes.length,
    chars: quotes.reduce((a, q) => a + [...q].length, 0),
    paths: hits.slice(0, 3).map((h) => h.path.slice(dir.length + 1)),
  }
}

function locate(doc, snippet, cap) {
  const s = [...clean(snippet ?? '')].slice(0, cap).join('').replace(/^…|…$/gu, '').trim()
  if (!s) return null
  const start = doc.text.indexOf(s)
  if (start < 0 || start !== doc.text.lastIndexOf(s)) return null
  return { s, start, end: start + s.length }
}

/**
 * Score the first three snippets against their own normalized sources.
 * Clipping counts code points, while offsets and turn overlap use UTF-16 units.
 * Path recall, strict evidence coverage and CMRC literal matches stay distinct.
 */
export function describe(hits, docs, q, cap = 120) {
  if (q.target) return overlap(hits, q.target)
  const seen = new Set()
  let first = 0,
    found = 0,
    chars = 0,
    offPath = 0,
    literal = 0,
    unaligned = 0
  const paths = []
  for (const [i, h] of hits.slice(0, 3).entries()) {
    const doc = docs.get(h.path)
    assert(doc)
    paths.push(h.path.slice(dir.length + 1))
    const relevant = q.paths.has(h.path)
    if (relevant && !first) first = i + 1
    if (!relevant) offPath++
    // The length diagnostic uses raw excerpt size. Alignment normalizes first.
    chars += Math.min(cap, [...(h.snippet ?? '')].length)
    const loc = locate(doc, h.snippet, cap)
    if (
      q.refs &&
      relevant &&
      q.refs.some((a) => [...clean(h.snippet ?? '')].slice(0, cap).join('').includes(a.word))
    )
      literal = 1
    if (!loc) {
      if (h.snippet) unaligned++
      continue
    }
    if (!relevant) continue
    if (q.refs) {
      if (q.refs.some((a) => loc.start <= a.start && loc.end >= a.end)) seen.add('p')
    } else {
      for (const { id, start, end } of doc.ranges)
        if (
          q.gold.has(id) &&
          Math.min(end, loc.end) - Math.max(start, loc.start) >=
            Math.min(32, Math.ceil((end - start) / 2))
        )
          seen.add(id)
    }
    if (!found && seen.size) found = i + 1
  }
  return {
    path: Number(!!first),
    path1: Number(first === 1),
    span: Number(!!found),
    span1: Number(found === 1),
    coverage: q.gold.size ? seen.size / q.gold.size : 0,
    full: Number(!!q.gold.size && seen.size === q.gold.size),
    mrr: first ? 1 / first : 0,
    shown: paths.length,
    offPath,
    chars,
    unaligned,
    ...(q.refs ? { literal } : {}),
    paths,
  }
}

async function openEngine(checkout, root, i, vaultRoot, strategy, observe) {
  const lib = (name) => import(pathToFileURL(resolve(checkout, 'lib', name + '.js')).href)
  const { openIndex } = await lib('index-db')
  const { searchNotes } = await lib('search')
  const { promptRecall } = await lib('prompt-recall')
  const home = join(root, 'home' + i),
    dataRoot = join(root, 'data' + i)
  await mkdir(home)
  const db = await openIndex({ vaultRoot, dataRoot, home, projectId, backend: 'sqlite' })
  const ordinary = (args) =>
    searchNotes(db, { ...args, engine: 'lexical', hybridContext: args.context })
  const search = strategy ? strategy({ db, i, ordinary, projectId, dir, vaultRoot }) : ordinary
  return {
    refresh: () => db.refresh({ rebuild: true }),
    async query(q, docs) {
      const start = performance.now()
      const hits = await search({ query: q.question, scope: 'project', limit: 3 })
      const mid = performance.now()
      const result = await promptRecall({ prompt: q.question, search, seenPaths: new Set() })
      const end = performance.now()
      assert(result.paths.length <= 3 && result.chars <= 900)
      const parts = (result.text ?? '').split('\n- ').slice(1)
      assert.equal(parts.length, result.paths.length)
      const autoHits = result.paths.map((path, i) => ({
        path,
        snippet: parts[i].split('\n  > ')[1] ?? '',
      }))
      observe?.(result, autoHits)
      return {
        manual: describe(hits, docs, q),
        auto: describe(autoHits, docs, q),
        ms: mid - start,
        autoMs: end - mid,
        injectedChars: result.chars,
      }
    },
    close: () => db.close(),
  }
}

/** Pair strategies on the same input without exposing labels or model answers to the search. */
export async function collect(batch, checkouts, offset, strategy = null, observe = null) {
  const root = await mkdtemp(join(tmpdir(), 'mem-evidence-'))
  const vaultRoot = join(root, 'notes'),
    engines = [],
    failures = [],
    rows = []
  try {
    await mkdir(join(vaultRoot, dir), { recursive: true })
    const docs = new Map()
    for (const d of batch.docs) {
      docs.set(d.path, d)
      await writeFile(
        join(vaultRoot, d.path),
        [
          '---',
          'project: ' + projectId,
          'type: doc',
          'status: active',
          'title: ' + (/^[a-z0-9 ]+$/iu.test(d.title) ? d.title : JSON.stringify(d.title)),
          '---',
          d.body,
          '',
        ].join('\n'),
      )
    }
    assert.equal(docs.size, batch.docs.length)
    for (const [i, checkout] of checkouts.entries()) {
      const engine = await openEngine(checkout, root, i, vaultRoot, strategy, observe)
      engines.push(engine)
      await engine.refresh()
    }
    // Small batches, including one-query LongMemEval histories, have no warmup.
    if (batch.queries.length > 4)
      for (const engine of engines) {
        for (const q of batch.queries.slice(0, 3)) await engine.query(q, docs)
      }
    for (const [i, q] of batch.queries.entries()) {
      const arms = []
      for (let j = 0; j < engines.length; j++) {
        const k = (offset + i + j) % engines.length
        arms[k] = await engines[k].query(q, docs)
      }
      rows.push({
        id: q.id,
        group: q.group,
        category: q.category,
        abstain: q.abstain ?? false,
        arms,
      })
    }
  } catch (error) {
    failures.push(error)
  } finally {
    // One failing checkout must not strand another handle or obscure the original error.
    for (const engine of engines) {
      try {
        await engine.close()
      } catch (error) {
        failures.push(error)
      }
    }
    try {
      await rm(root, { recursive: true, force: true, maxRetries: 4 })
    } catch (error) {
      failures.push(error)
    }
  }
  if (failures.length === 1) throw failures[0]
  if (failures.length) throw new AggregateError(failures, 'Evidence benchmark failed')
  return rows
}

/** Offline source adapters shared by the runner and synthetic fixtures. */
export const datasets = { locomo, cmrc, longmem, realtalk, ama }

async function input(dataset, file) {
  if (dataset === 'realtalk') {
    const files = (await readdir(file)).filter((k) => /^Chat_[^/]+\.json$/u.test(k)).sort()
    const buffers = await Promise.all(files.map((f) => readFile(join(file, f))))
    assert.equal(hash(Buffer.concat(buffers)), sources.realtalk)
    return buffers.map((s) => JSON.parse(s))
  }
  const raw = await readFile(file)
  assert.equal(hash(raw), sources[dataset])
  return dataset === 'ama'
    ? raw
        .toString()
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line))
    : JSON.parse(raw)
}

/** Aggregate each arm on answerable questions and count negative firings separately. */
export function summarize(rows, checkouts, excluded) {
  const tested = rows.filter((r) => !r.abstain)
  return checkouts.map((_, i) => {
    const s = {
      n: tested.length,
      excluded,
      negative: rows.length - tested.length,
      negativeFires: rows.filter((r) => r.abstain && r.arms[i].auto.shown > 0).length,
    }
    for (const [track, lat] of [
      ['manual', 'ms'],
      ['auto', 'autoMs'],
    ]) {
      const ms = tested.map((r) => r.arms[i][lat]).sort((a, b) => a - b)
      for (const key of Object.keys(tested[0].arms[i][track])) {
        if (key === 'paths') continue
        s[track + '_' + key] =
          tested.reduce((sum, r) => sum + r.arms[i][track][key], 0) / tested.length
      }
      for (const p of [50, 95])
        s[track + '_p' + p + '_ms'] = ms[Math.ceil((ms.length * p) / 100) - 1]
      s[track + '_changedLists'] = rows.filter(
        (r) => r.arms[0][track].paths.join() !== r.arms[i][track].paths.join(),
      ).length
    }
    return s
  })
}

async function main() {
  const [dataset, file, split, output, ...checkouts] = process.argv.slice(2)
  assert(
    Object.hasOwn(sources, dataset) && checkouts.length && output,
    'node scripts/bench-evidence.mjs <locomo|cmrc|longmem|realtalk|ama> <json> <dev|test|all|0..3> <new-results.json> <checkout> [other-checkout ...]',
  )
  assert(
    dataset === 'locomo'
      ? ['dev', 'test', 'all', '0', '1', '2', '3'].includes(split)
      : split === 'all',
  )
  const sha256 = sources[dataset]
  const batches = datasets[dataset](await input(dataset, file), split)
  const identity = await benchmarkIdentity(import.meta.url, checkouts)
  let excluded = 0
  const rows = []
  for (const batch of batches) {
    rows.push(...(await collect(batch, checkouts, rows.length)))
    excluded += batch.excluded ?? 0
  }
  const summary = summarize(rows, checkouts, excluded)
  const report = { dataset, split, sha256, ...identity, summary, rows }
  await writeFile(output, JSON.stringify(report) + '\n', { flag: 'wx' })
  console.log(JSON.stringify(summary))
}

if (isBenchmarkMain(import.meta)) await main()
