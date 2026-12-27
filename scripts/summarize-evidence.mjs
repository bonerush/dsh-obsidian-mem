// Summarize paired arms without assuming questions from one source are independent.
// node scripts/summarize-evidence.mjs <results.json> [reference-index] [treatment-index]
// Zero-based arms default to 0 and 1. A positive delta favors the treatment.
// AMA uses term overlap only. CMRC uses annotated spans for paired comparisons
// and retains literal match rates in the two arm summaries.
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'

const [input, reference = '0', treatment = '1'] = process.argv.slice(2)
const { dataset, split, sha256, summary, rows } = JSON.parse(await readFile(input, 'utf8'))
const eligible = rows.filter((row) => !row.abstain)
const a = Number(reference),
  b = Number(treatment)
assert(a !== b && summary[a] && summary[b])
assert.equal(new Set(rows.map((r) => r.id)).size, rows.length)

function groups(items, key) {
  const ret = new Map()
  for (const r of items) {
    if (!ret.has(r[key])) ret.set(r[key], [])
    ret.get(r[key]).push(r)
  }
  return ret
}
const sum = (xs) => xs.reduce((total, x) => total + x, 0)
const mean = (xs) => sum(xs) / xs.length
const field = dataset === 'ama' ? 'termRecall' : 'span'
const armValue = (r, i, k) => r.arms[i][k][field]

// Paired bootstrap, resampling whole conversations (or document / episode
// groups). Keep question weighting within each draw. The result is descriptive
// for small and overlapping groups. A higher seed count cannot fix that.
function interval(rows, track) {
  const pairs = [...groups(rows, 'group').values()].map((g) => [
    sum(g.map((r) => armValue(r, b, track) - armValue(r, a, track))),
    g.length,
  ])
  let state = 20261226
  const random = () => {
    state ^= state << 13
    state ^= state >>> 17
    state ^= state << 5
    return (state >>> 0) / 4294967296
  }
  const diffs = []
  for (let r = 0; r < 10000; r++) {
    let delta = 0,
      n = 0
    for (let i = 0; i < pairs.length; i++) {
      const [d, m] = pairs[Math.floor(random() * pairs.length)]
      delta += d
      n += m
    }
    diffs.push(delta / n)
  }
  diffs.sort((x, y) => x - y)
  return [diffs[249], diffs[9749]]
}
function paired(rows, track) {
  const x = rows.map((r) => armValue(r, a, track)),
    y = rows.map((r) => armValue(r, b, track))
  return {
    n: rows.length,
    before: mean(x),
    after: mean(y),
    delta: mean(y) - mean(x),
    gains: x.filter((v, i) => y[i] > v).length,
    losses: x.filter((v, i) => y[i] < v).length,
  }
}
function report(track) {
  const base = summary[a],
    current = summary[b]
  const items = rows.filter((r) => r.arms[a][track].paths.join() !== r.arms[b][track].paths.join())
  const ret = {
    ...paired(eligible, track),
    interval95: interval(eligible, track),
    changedPathLists: items.length,
    p95Ratio: current[track + '_p95_ms'] / base[track + '_p95_ms'],
    byCategory: Object.fromEntries(
      [...groups(eligible, 'category')].map(([k, g]) => [k, paired(g, track)]),
    ),
  }
  const units = groups(eligible, 'group')
  if (units.size <= 12)
    ret.byGroup = Object.fromEntries([...units].map(([k, g]) => [k, paired(g, track)]))
  if (field === 'span') {
    const relevant = eligible.filter((r) => r.arms[a][track].path && r.arms[b][track].path)
    if (relevant.length) ret.conditional = paired(relevant, track)
    ret.fullyCoveredLosses = eligible.filter(
      (r) => r.arms[a][track].full && !r.arms[b][track].full,
    ).length
    ret.fullyCoveredGains = eligible.filter(
      (r) => !r.arms[a][track].full && r.arms[b][track].full,
    ).length
    ret.misses = [a, b].map((idx) => {
      const result = eligible.map((r) => r.arms[idx][track])
      return {
        silent: result.filter((v) => !v.shown).length,
        missingPath: result.filter((v) => v.shown && !v.path).length,
        missingSpan: result.filter((v) => v.path && !v.span).length,
        hits: result.filter((v) => v.span).length,
      }
    })
  }
  return ret
}
console.log(
  JSON.stringify(
    {
      dataset,
      split,
      sha256,
      field,
      before: summary[a],
      after: summary[b],
      manual: report('manual'),
      auto: report('auto'),
    },
    null,
    2,
  ),
)
