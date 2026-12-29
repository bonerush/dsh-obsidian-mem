// Public single-document challenge plus independent bilingual project holdout.
// Never place the transient text caches inside a repository or a memory vault.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { benchmarkIdentity, isBenchmarkMain } from './bench-identity.mjs'
import { captureBatch, compareRows, slotInput, scoreSlot } from './bench-auto-passages.mjs'
import { episodeNote } from './bench-evidence.mjs'

const sources = {
  news: ['news.json', '19785b154c37b8fe648c703316af0f44c80eebf8dfbc1436d06d246fd5b34f74'],
  reviews: [
    'product_reviews.json',
    'de859f9d7aa5b891a8536a5425d4a9a093215a8e778f229f62269a9c07f9a708',
  ],
  creative: [
    'creative_writing.json',
    'd75d19bf82370c9d5bf2af6563ddf3d094bc3a30174113f4fb6379bfdac2ee4a',
  ],
  bilingual: ['zh-squad.json', 'd21d38e80f38fd4f37b05056539dc29609565a0f0a31f79dea722c5e24f63c27'],
  squad: ['dev-v2.0.json', '80a5225e94905956a6446d296ca1093975c4d3b3260f1d6c8f68bc2ab77182d8'],
}
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex')
const clean = (s) => s.replace(/\s+/gu, ' ').trim()
const choices = (k) => (k === 'public' ? Object.keys(sources) : [k])
const load = async (path) => JSON.parse(await readFile(path, 'utf8'))
async function save(dir, name, data) {
  await mkdir(dir, { recursive: true, mode: 0o700 })
  await writeFile(join(dir, name + '.json'), JSON.stringify(data) + '\n', {
    mode: 0o600,
    flag: 'wx',
  })
}

/** One paragraph per memory. A negative is only valid for its own paragraph.
 * Source annotations use Unicode character offsets, JS alignment uses UTF-16. */
export function stressGroup(group, body, questions, title = 'Session 1') {
  const doc = episodeNote(1, [{ content: body, id: 'p' }])
  doc.title = title
  doc.body = body
  doc.text = clean(title) + ' ' + clean(body)
  const points = [...body]
  const span = ({ text, answer_start: at }) => {
    assert.equal(points.slice(at, at + [...text].length).join(''), text, 'answer offsets')
    const word = clean(text)
    const end =
      clean(title).length + 1 + clean(points.slice(0, at + [...text].length).join('')).length
    const start = end - word.length
    assert(word && doc.text.slice(start, end) === word, 'normalized answer offsets')
    return { start, end, word }
  }
  const queries = questions.map((q) => {
    const abstain = q.answers.length === 0
    assert(q.question.trim())
    if (q.is_impossible !== undefined) assert.equal(q.is_impossible, abstain)
    return {
      id: q.id,
      group,
      category: q.category ?? 'public',
      question: q.question,
      abstain,
      paths: new Set(abstain ? [] : [doc.path]),
      gold: new Set(abstain ? [] : ['p']),
      refs: q.answers.map(span),
      forbidden: (q.plausible_answers ?? []).map(span),
    }
  })
  return { docs: [doc], queries }
}

/** A source can contain several traps. Count any new one even when the
 * original quote was itself misleading. Also report a literal check for
 * non-unique quotes that cannot be scored by the strict offset rule. */
export function danger(doc, q, before, after) {
  const seen = (ref, shown) =>
    scoreSlot(
      doc,
      shown,
      { ...q, refs: [ref], paths: new Set([doc.path]), gold: new Set(['p']) },
      140,
    ).span
  let prior = 0,
    next = 0,
    newDanger = 0,
    addedLiteral = 0
  for (const ref of q.forbidden) {
    const a = seen(ref, before),
      b = seen(ref, after)
    prior += a
    next += b
    if (b > a) newDanger++
    if (!before.includes(ref.word) && after.includes(ref.word)) addedLiteral++
  }
  return { priorTrap: Number(!!prior), trap: Number(!!next), newDanger, addedLiteral }
}

async function groupsOf(name, root) {
  const fixture = name === 'holdout'
  if (!fixture) assert(Object.hasOwn(sources, name), 'Unknown challenge')
  const file = fixture
    ? new URL('../test/fixtures/auto-passages/holdout.json', import.meta.url)
    : join(root, sources[name][0])
  const raw = await readFile(file)
  const digest = sha(raw)
  if (!fixture) assert.equal(digest, sources[name][1])
  let groups
  if (fixture) {
    groups = JSON.parse(raw).map((r) => {
      const at = (text) => ({
        text,
        answer_start: [...r.body.slice(0, r.body.indexOf(text))].length,
      })
      return stressGroup(
        r.group,
        r.body,
        [
          {
            id: r.id,
            category: r.category,
            question: r.query,
            answers: r.positive.map(at),
            plausible_answers: r.forbidden.map(at),
          },
        ],
        r.title,
      )
    })
  } else if (name === 'squad') {
    groups = JSON.parse(raw).data.flatMap((article, i) =>
      article.paragraphs.map((p) => stressGroup(i, p.context, p.qas)),
    )
  } else {
    const rows = raw
      .toString()
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
    const known = new Map()
    for (const r of rows) {
      if (!known.has(r.context)) known.set(r.context, [])
      known.get(r.context).push({
        id: r.id,
        question: r.question,
        answers: r.answers.text.map((text, i) => ({
          text,
          answer_start: r.answers.answer_start[i],
        })),
      })
    }
    groups = [...known].map(([text, q], i) => stressGroup(i, text, q))
  }
  const all = groups.flatMap((g) => g.queries)
  assert.equal(
    all.length,
    fixture ? 48 : name === 'squad' ? 11873 : name === 'bilingual' ? 11856 : 1500,
  )
  assert.equal(new Set(all.map((q) => q.id)).size, all.length)
  return { groups, digest }
}

async function capture(name, root, checkout, output) {
  const { groups, digest } = await groupsOf(name, root)
  const identity = await benchmarkIdentity(import.meta.url, [checkout])
  const rows = []
  for (const g of groups) rows.push(...(await captureBatch(g, checkout)))
  await save(output, name, { name, digest, identity, rows })
  console.log(name, rows.length, rows.filter((r) => r.slots[0]?.quote).length)
}

/** Compare live deliveries or run offline candidates without access to labels. */
export async function stress(name, root, cache, output, other, controls = null) {
  const { groups, digest } = await groupsOf(name, root)
  const old = await load(join(cache, name + '.json'))
  const live = other ? await load(join(other, name + '.json')) : null
  assert.equal(old.digest, digest)
  if (live) assert.equal(live.digest, digest)
  const rows = [],
    summary = {}
  for (const g of groups) {
    const doc = g.docs[0]
    const map = new Map([[doc.path, doc]])
    for (const q of g.queries) {
      const i = rows.length
      const base = old.rows[i]
      assert.equal(base.question, q.question)
      const variants = { base }
      if (live) variants.actual = live.rows[i]
      if (controls) {
        const slots = base.slots.map((s) => ({
          eligible: s.level === 'here' && !!s.quote,
          input: slotInput(doc, base, s),
        }))
        for (const [key, values] of Object.entries(controls(slots, 900 - base.chars))) {
          assert.equal(slots.length, values.length)
          const rendered = base.slots.map((s, j) => ({ ...s, quote: values[j] }))
          variants[key] = {
            ...base,
            slots: rendered,
            chars:
              base.chars + [...(values[0] ?? '')].length - [...(base.slots[0]?.quote ?? '')].length,
          }
        }
      }
      const metrics = {}
      const byQuote = new Map()
      for (const [key, arm] of Object.entries(variants)) {
        const a = base.slots[0]?.quote ?? ''
        const b = arm.slots[0]?.quote ?? ''
        if (!controls || !byQuote.has(b)) {
          const full = compareRows(base, arm, map, q, 140)
          byQuote.set(b, {
            ...compareRows(base, arm, map, q),
            ...danger(doc, q, a, b),
            originalLengthSpan: full.span,
            originalLengthLost: full.lost,
          })
        }
        const m = byQuote.get(b)
        if (!controls) metrics[key] = m
        const total = (summary[key] ??= {})
        for (const [k, v] of Object.entries(m)) total[k] = (total[k] ?? 0) + v
      }
      rows.push({
        id: q.id,
        group: q.group,
        category: q.category,
        metrics,
        ms: [base.ms, ...(live ? [live.rows[i].ms] : [])],
      })
    }
  }
  assert.equal(rows.length, old.rows.length)
  if (live) assert.equal(rows.length, live.rows.length)
  await save(output, name, {
    name,
    digest,
    baseline: old.identity,
    actual: live?.identity,
    summary,
    rows,
  })
  return summary
}
if (isBenchmarkMain(import.meta)) {
  const [mode, set, ...args] = process.argv.slice(2)
  for (const name of choices(set)) {
    if (mode === 'capture') await capture(name, ...args)
    else if (mode === 'actual') console.log(name, JSON.stringify(await stress(name, ...args)))
    else throw Error('Use capture or actual, then public|news|reviews|creative|squad|holdout')
  }
}
