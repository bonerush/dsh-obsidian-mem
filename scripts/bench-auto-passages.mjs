// Fixed-admission automatic excerpt experiment. Only supply trusted checkouts.
// The transient cache contains public quotes. Keep it outside the repository.
import assert from 'node:assert/strict'
import { readFile, writeFile, mkdir } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createHash } from 'node:crypto'
import { benchmarkIdentity, isBenchmarkMain } from './bench-identity.mjs'
import { verifiedBatches } from './bench-context-evidence.mjs'
import { collect, datasets, describe } from './bench-evidence.mjs'
import { windowsOf } from './bench-context-vectors.mjs'

const sources = {
  'locomo-en': 'locomo10.json',
  'locomo-zh': 'locomo10_zh.json',
  'cmrc-dev': 'cmrc2018_dev.json',
  'cmrc-trial': 'cmrc2018_trial.json',
  'tim-world': '.',
  'tim-pool': '.',
}
const sha = (data) => createHash('sha256').update(data).digest('hex')
const put = (path, value) =>
  writeFile(path, JSON.stringify(value) + '\n', { flag: 'wx', mode: 0o600 })
const load = async (path) => JSON.parse(await readFile(path, 'utf8'))

async function engine(checkout, onHits) {
  const mod = (name) => import(pathToFileURL(resolve(checkout, 'lib', name + '.js')).href)
  const { searchContext } = await mod('context-search')
  const { CURRENT_REQUEST, excerptOf } = await mod('recall-cues')

  const strategy = ({ db, projectId, dir, vaultRoot }) => {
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
      if (!args.automaticRecall) {
        onHits?.([], '')
        return []
      }
      const candidates = await searchContext({
        index: db,
        args: { ...args, scope: 'context', intent: args[CURRENT_REQUEST] },
        context,
        policy,
      })
      onHits?.(candidates, args.query)
      return candidates
    }
  }
  return { strategy, excerptOf }
}

/** Use the real automatic path with both indexes warm. Offset the AB/BA order
 * across batches using the cumulative row count. Persist no public passages in the timing output. */
export async function pairedTiming(batches, checkouts) {
  assert.equal(checkouts.length, 2)
  const engines = await Promise.all(checkouts.map((path) => engine(path)))
  const strategy = (ctx) => engines[ctx.i].strategy(ctx)
  const times = []
  for (const batch of batches) {
    const offset = times.length
    const rows = await collect(batch, checkouts, offset, strategy)
    for (const [i, { arms }] of rows.entries()) {
      assert.deepEqual(arms[0].auto.paths, arms[1].auto.paths)
      times.push({ first: (i + offset) % 2, ms: arms.map((a) => a.autoMs) })
    }
  }
  return times
}

/** Capture what promptRecall actually sent. The callback sees the selected display
 * lines after admission, truncation, deduplication and charging have finished. */
export async function captureBatch(batch, checkout) {
  const observations = []
  let candidates, query
  const { strategy, excerptOf } = await engine(checkout, (hits, term) => {
    candidates = hits
    query = term
  })
  const rows = await collect(batch, [checkout], 0, strategy, (result, hits) => {
    const slots = hits.map(({ path, snippet: quote }) => {
      const h = candidates.find((hit) => hit.path === path)
      assert(h)
      const capacity = [...excerptOf(h)].length
      const extent = [...quote].length
      assert(capacity <= 140)
      if (extent > capacity) {
        // A selector may finish a single local quote after admission. It cannot
        // borrow from a second slot, a warning or a navigation-only row.
        assert.equal(hits.length, 1)
        assert.equal(h.signals?.context, 'here')
        assert.equal(result.outcome, 'fired')
        assert(capacity > 0 && extent <= 120 && result.chars <= 900)
      }
      return { path, quote, capacity, level: h.signals?.context ?? null }
    })
    observations.push({ outcome: result.outcome, query, slots, chars: result.chars })
  })
  return observations.slice(observations.length - rows.length).map((o, i) => ({
    ...o,
    question: batch.queries[i].question,
    ms: rows[i].arms[0].autoMs,
  }))
}

/** Only these six inputs are available for selecting a passage. */
export function slotInput(doc, row, slot) {
  return {
    title: doc.title,
    body: doc.body,
    query: row.query,
    question: row.question,
    quote: slot.quote,
    capacity: slot.capacity,
  }
}

/** Use exactly the same evidence definition for one slot as for the whole list. */
export function scoreSlot(doc, quote, q, cap = 120) {
  return describe([{ path: doc.path, snippet: quote }], new Map([[doc.path, doc]]), q, cap)
}

/** Compare each slot by position. Refuse to measure a change in file ordering. */
export function paired(before, after) {
  assert.deepEqual(
    after.map((s) => s.path),
    before.map((s) => s.path),
    'Selected files differ',
  )
  let gained = 0,
    lost = 0,
    changed = 0
  for (const [i, a] of after.entries()) {
    const b = before[i]
    if (a.quote !== b.quote) changed++
    if (a.span > b.span) gained++
    if (a.span < b.span) lost++
  }
  return { gained, lost, changed }
}

async function corpus(name, root) {
  const dev = name.startsWith('dev-')
  const traps = name.startsWith('adversarial-')
  const key = name.replace(/^(?:dev|adversarial)-/u, 'locomo-')
  assert(Object.hasOwn(sources, key))
  const path = join(root, sources[key])
  const { batches, ...meta } = await verifiedBatches(key, path)
  const input = traps
    ? dialogueNegatives(await load(path))
    : dev
      ? datasets.locomo(await load(path), 'dev')
      : batches
  const groups = [...input].map((b) => ({
    ...b,
    queries: b.queries.filter((q) => q.question.trim()),
  }))
  return { groups, meta: { ...meta, split: traps ? 'adversarial-all' : dev ? 'dev' : meta.split } }
}

/** Evaluate misleading speaker swaps separately from genuine evidence.
 * Reuse the same public histories. The misleading answer and turn markers
 * are neither gold evidence nor inputs to the selector. */
export function dialogueNegatives(data) {
  return data.map((sample) => {
    const [{ docs }] = datasets.locomo([{ ...sample, qa: [] }], 'all')
    const queries = sample.qa.flatMap(({ question, category }, i) =>
      category === 5
        ? [
            {
              id: sample.sample_id + '-' + i,
              group: sample.sample_id,
              category,
              question,
              abstain: true,
              gold: new Set(),
              paths: new Set(),
            },
          ]
        : [],
    )
    return { docs, queries }
  })
}

const namesOf = (split) => {
  if (split === 'adversarial') return ['adversarial-en', 'adversarial-zh']
  if (split === 'dev') return ['dev-en', 'dev-zh']
  if (split === 'test') return Object.keys(sources)
  assert(
    ['dev-en', 'dev-zh', 'adversarial-en', 'adversarial-zh', ...Object.keys(sources)].includes(
      split,
    ),
  )
  return [split]
}

// One copy of each public window per run. Each query can only see windows in
// already admitted notes, plus its own original excerpt for a fair comparison.
function modelInput(groups, observations) {
  const windows = [],
    rows = [],
    ids = new Map()
  const intern = (text) => {
    if (!ids.has(text)) {
      ids.set(text, windows.length)
      windows.push(text)
    }
    return ids.get(text)
  }
  for (const [i, group] of groups.entries()) {
    const byPath = new Map()
    const docs = new Map(group.docs.map((d) => [d.path, d]))
    for (const row of observations[i]) {
      const slots = row.slots.map(({ path, quote, level }) => {
        if (level !== 'here' || !quote) return []
        if (!byPath.has(path)) byPath.set(path, windowsOf(docs.get(path).body).map(intern))
        return [intern(quote.replace(/^…|…$/gu, '').trim()), ...byPath.get(path)]
      })
      rows.push({ question: row.question, slots })
    }
  }
  return { windows, rows }
}

async function capture(split, root, checkout, dir) {
  const identity = await benchmarkIdentity(import.meta.url, [checkout])
  await mkdir(dir, { recursive: true, mode: 0o700 })
  for (const name of namesOf(split)) {
    const { groups, meta } = await corpus(name, root)
    const observations = []
    for (const b of groups) observations.push(await captureBatch(b, checkout))
    const input = modelInput(groups, observations)
    const fingerprint = sha(JSON.stringify(input))
    await put(join(dir, name + '.json'), { identity, meta, observations, fingerprint })
    await put(join(dir, name + '.input.json'), input)
    const slots = observations.flat(2).flatMap((r) => r.slots)
    console.log({
      name,
      rows: input.rows.length,
      slots: slots.length,
      windows: input.windows.length,
      short: slots.filter((s) => s.quote.length < 120).length,
    })
  }
}

const size = (s) => [...s].length
const widths = (slots) => slots.reduce((n, s) => n + size(s.quote), 0)
const unique = (quote) => quote.replace(/^…|…$/gu, '').trim()

/** Check admission and charge first, then score individual and combined support. */
export function compareRows(before, after, docs, q, cap = 120) {
  assert.equal(after.outcome, before.outcome)
  assert.equal(after.question, before.question)
  assert.equal(after.query, before.query)
  assert(after.chars <= 900 && after.slots.length <= 3)
  assert.equal(after.chars, before.chars + widths(after.slots) - widths(before.slots))
  const hitList = (row) => row.slots.map((s) => ({ path: s.path, snippet: s.quote }))
  const slots = (row) =>
    row.slots.map((s) => ({ ...scoreSlot(docs.get(s.path), s.quote, q, cap), ...s }))
  const src = slots(before),
    dst = slots(after)
  const { gained, lost, changed } = paired(src, dst)
  const a = describe(hitList(before), docs, q, cap)
  const b = describe(hitList(after), docs, q, cap)
  const yes = Number
  let ambiguousOriginal = 0,
    dropped = 0,
    unsupported = 0,
    changesOffPath = 0,
    overLine = 0
  for (const [i, s] of dst.entries()) {
    const old = src[i]
    assert.equal(s.capacity, old.capacity)
    assert.equal(s.level, old.level)
    assert(size(s.quote) <= 140)
    if (s.quote === old.quote) continue
    assert(old.quote && s.quote && s.level === 'here' && after.outcome === 'fired')
    assert.equal(s.unaligned, 0, 'Modified quote must be unique')
    // Test the text that was actually visible, not a shorter scoring window.
    // Adding a unique suffix to an ambiguous origin cannot establish provenance.
    if (scoreSlot(docs.get(old.path), old.quote, q, 140).unaligned) ambiguousOriginal++
    if (!unique(s.quote).includes(unique(old.quote))) dropped++
    if (!s.span) unsupported++
    if (!q.paths.has(s.path)) changesOffPath++
    if (size(s.quote) > s.capacity) overLine++
  }
  return {
    n: yes(!q.abstain),
    abstain: yes(!!q.abstain),
    trigger: yes(!!after.slots.length),
    noAnswerTrigger: yes(!!q.abstain && !!after.slots.length),
    noAnswerChanged: yes(!!q.abstain && changed > 0),
    path: b.path,
    offPath: b.offPath,
    span: b.span,
    span1: b.span1,
    full: b.full,
    slots: b.shown,
    correctSlots: dst.filter((s) => s.span).length,
    unaligned: b.unaligned,
    gained: yes(b.span > a.span),
    lost: yes(b.span < a.span),
    gained1: yes(b.span1 > a.span1),
    lost1: yes(b.span1 < a.span1),
    fullLost: yes(b.full < a.full),
    fullGained: yes(b.full > a.full),
    coverageLost: yes(b.coverage < a.coverage),
    gainedSlot: gained,
    lostSlot: lost,
    changed,
    ambiguousOriginal,
    dropped,
    unsupported,
    changesOffPath,
    overLine,
    chars: after.chars,
  }
}

const outputOf = (row, choices) => {
  const slots = row.slots.map((s, i) => ({ ...s, quote: choices[i] }))
  return { ...row, slots, chars: row.chars + widths(slots) - widths(row.slots) }
}

const sum = (rows) => {
  const total = {}
  for (const row of rows) for (const [k, v] of Object.entries(row)) total[k] = (total[k] ?? 0) + v
  return total
}

function summarize(rows, keys) {
  return Object.fromEntries(keys.map((k) => [k, sum(rows.map((row) => row.metrics[k]))]))
}

/** Compare only data that matches the original capture and the same gold source. */
export async function evaluate(name, root, dir, other, variants = null, models = []) {
  const { groups, meta } = await corpus(name, root)
  const cached = await load(join(dir, name + '.json'))
  assert.deepEqual(cached.meta, meta)
  const proposal = other ? await load(join(other, name + '.json')) : null
  if (proposal) assert.deepEqual(proposal.meta, meta)
  const baseline = cached.observations
  const input = modelInput(groups, baseline)
  assert.equal(sha(JSON.stringify(input)), cached.fingerprint)
  const scores = {},
    inference = {}
  for (const nameOfModel of models) {
    const encoded = await load(join(dir, name + '.' + nameOfModel + '.json'))
    const { scores: ranking, fingerprint, ...facts } = encoded
    assert.equal(fingerprint, cached.fingerprint)
    assert.equal(ranking.length, input.rows.length)
    scores[nameOfModel] = ranking
    inference[nameOfModel] = facts
  }
  const rows = []
  for (const [g, group] of groups.entries()) {
    const docs = new Map(group.docs.map((doc) => [doc.path, doc]))
    assert.equal(group.queries.length, baseline[g].length)
    if (proposal) assert.equal(proposal.observations[g].length, baseline[g].length)
    for (const [i, q] of group.queries.entries()) {
      const row = baseline[g][i]
      const idx = rows.length
      assert.equal(row.question, q.question)
      const candidates = { base: row }
      if (proposal) candidates.actual = proposal.observations[g][i]
      if (variants) {
        const slots = row.slots.map((s, j) => {
          const ids = input.rows[idx].slots[j]
          const dense = Object.fromEntries(models.map((m) => [m, scores[m][idx][j]]))
          return {
            input: slotInput(docs.get(s.path), row, s),
            eligible: ids.length > 0,
            windows: ids.map((k) => input.windows[k]),
            dense,
          }
        })
        for (const [k, choices] of Object.entries(variants(slots, 900 - row.chars))) {
          assert.equal(choices.length, row.slots.length)
          candidates[k] = outputOf(row, choices)
        }
      }
      const metrics = {}
      for (const [k, r] of Object.entries(candidates)) {
        metrics[k] =
          variants && k !== 'base' && r.slots.every((s, i) => s.quote === row.slots[i].quote)
            ? metrics.base
            : compareRows(row, r, docs, q)
        if (!variants || Object.hasOwn(candidates, 'actual'))
          metrics[k + '140'] = compareRows(row, r, docs, q, 140)
      }
      rows.push({
        id: q.id,
        group: q.group,
        category: q.category,
        metrics,
        ms: [row.ms, ...(proposal ? [candidates.actual.ms] : [])],
      })
    }
  }
  const keys = Object.keys(rows[0].metrics)
  return {
    name,
    meta,
    baseline: cached.identity,
    actual: proposal?.identity,
    fingerprint: cached.fingerprint,
    inference,
    summary: summarize(rows, keys),
    rows,
  }
}

async function measure(split, root, dir, dest, other, mode) {
  await mkdir(dest, { recursive: true, mode: 0o700 })
  const controls = mode ? await import('./bench-auto-controls.mjs') : null
  for (const name of namesOf(split)) {
    const output = await evaluate(
      name,
      root,
      dir,
      other,
      controls?.[mode],
      mode === 'semantic' ? controls.models : [],
    )
    await put(join(dest, name + '.json'), output)
    for (const [k, s] of Object.entries(output.summary))
      if (!k.endsWith('140')) {
        console.log(
          name,
          k,
          s.span,
          s.span1,
          s.full,
          '+/-',
          s.gained,
          s.lost,
          'slots',
          s.gainedSlot,
          s.lostSlot,
          'edited',
          s.changed,
          'negative',
          s.noAnswerChanged,
        )
      }
  }
}

async function main(op, ...args) {
  if (op === 'time') {
    const [root, base, head, dest] = args
    const timing = {}
    for (const name of ['locomo-en', 'locomo-zh', 'cmrc-trial']) {
      const { groups } = await corpus(name, root)
      timing[name] = await pairedTiming(groups, [base, head])
      console.log(name, timing[name].length)
    }
    return put(dest, timing)
  }
  if (op === 'actual') return measure(...args)
  if (op === 'trial') {
    const [mode, split, root, dir, dest] = args
    assert(['semantic', 'local'].includes(mode))
    return measure(split, root, dir, dest, null, mode)
  }
  if (op === 'capture') return capture(...args)
  throw new Error('Use capture dev|test <data> <checkout> <cache>')
}

if (isBenchmarkMain(import.meta)) await main(...process.argv.slice(2))
