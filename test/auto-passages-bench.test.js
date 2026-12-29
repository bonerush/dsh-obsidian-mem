import test from 'node:test'
import assert from 'node:assert/strict'
import { episodeNote, describe } from '../scripts/bench-evidence.mjs'
import { captureBatch, paired, scoreSlot, slotInput } from '../scripts/bench-auto-passages.mjs'

const note = episodeNote(1, [
  { id: 'old', content: 'Initial design draft. '.repeat(9) },
  {
    id: 'pin',
    content: 'Canary wallet checkout requires a second service attestation for recovery.',
  },
])
const prompt = 'What attestation does canary wallet checkout require for recovery?'
const question = {
  id: 'one',
  group: 'one',
  category: 'test',
  paths: new Set([note.path]),
  gold: new Set(['pin']),
  question: prompt,
}

test('the baseline is the emitted automatic quote. Scorers cannot pass labels, identifiers or paths to a selector', async () => {
  const [row] = await captureBatch({ docs: [note], queries: [question] }, process.cwd())
  assert.equal(row.slots.length, 1)
  const [slot] = row.slots
  assert.equal(row.outcome, 'fired')
  assert.ok(slot.quote.includes('attestation'))
  assert.ok(slot.capacity >= [...slot.quote].length && slot.capacity <= 140)
  assert.equal(slot.level, 'here')
  const input = slotInput(note, row, slot)
  assert.deepEqual(Object.keys(input).sort(), [
    'body',
    'capacity',
    'query',
    'question',
    'quote',
    'title',
  ])
  assert.equal(input.question, prompt)
  assert.equal(input.body, note.body)
  assert.equal(scoreSlot(note, slot.quote, question).span, 1)
})

test('even a correct replacement elsewhere in the same note cannot cancel out a lost quote', () => {
  const after = ['w', 'z', 'x', 'y'].map((path, i) => ({
    path,
    span: Number(i === 1),
    full: Number(i === 2),
    quote: String(i),
  }))
  const before = after.map((s, i) => ({
    ...s,
    span: Number(i === 2),
    quote: i > 2 ? s.quote : '0',
  }))
  const result = paired(before, after)
  assert.equal(result.lost, 1)
  assert.equal(result.gained, 1)
  assert.equal(result.changed, 2)
  assert.throws(() => paired(before, after.slice(0, 3)))
  assert.throws(() => paired(before, after.toReversed()))
})
test('120-point scoring stays fixed and a second reading includes the end of the actual quote', () => {
  const d = episodeNote(1, [{ id: 'p', content: '🚀'.repeat(119) + 'Final' }])
  const q = {
    ...question,
    gold: new Set(['p']),
    refs: [{ word: 'Final', start: d.text.length - 5, end: d.text.length }],
  }
  const slots = [{ path: d.path, snippet: d.body }]
  assert.equal(describe(slots, new Map([[d.path, d]]), q).span, 0)
  assert.equal(scoreSlot(d, d.body, q, 120).span, 0)
  assert.equal(scoreSlot(d, d.body, q, 140).span, 1)
})

test('paired replay separates automatic outcomes, document slots, delivered length, and per-question regressions', async () => {
  const { compareRows } = await import('../scripts/bench-auto-passages.mjs')
  const prev = {
    query: 'a',
    question: prompt,
    outcome: 'fired',
    chars: 200,
    slots: [
      {
        path: note.path,
        capacity: 100,
        level: 'here',
        quote: 'Canary wallet checkout requires a second service attestation for recovery.',
      },
    ],
  }
  const next = {
    ...prev,
    chars: 154,
    slots: [{ ...prev.slots[0], quote: 'Initial design draft. Canary' }],
  }
  const docMap = new Map([[note.path, note]])
  const delta = compareRows(prev, next, docMap, question)
  assert.equal(delta.lost, 1)
  assert.equal(delta.lostSlot, 1)
  assert.equal(delta.fullLost, 1)
  assert.equal(delta.changesOffPath, 0)
  // Two different irrelevant sources share the same zero path score.
  // Swapping them must still fail before a report can be used.
  const other = { ...note, path: 'other.md' }
  const swapped = { ...next, slots: [{ ...next.slots[0], path: other.path }] }
  assert.throws(
    () =>
      compareRows(prev, swapped, new Map([...docMap, [other.path, other]]), {
        ...question,
        paths: new Set(),
      }),
    /Selected files differ/u,
  )
  assert.equal(delta.chars, 154)
  assert.throws(() => compareRows(prev, { ...next, outcome: 'near-miss' }, docMap, question))
  assert.throws(() => compareRows(prev, { ...next, chars: 901 }, docMap, question))
})

test('no-answer stress measures newly exposed plausible distractors even if a different distractor was present before', async () => {
  const { stressGroup, danger } = await import('../scripts/bench-auto-stress.mjs')
  const body = '🔍 Trial A included two short checks.   Trial B required eleven extra steps.'
  const start = (word) => [...body.slice(0, body.indexOf(word))].length
  const refs = ['two', 'eleven'].map((text) => ({ text, answer_start: start(text) }))
  const group = stressGroup('example', body, [
    {
      id: 't',
      question: 'How many trials did the team complete?',
      answers: [],
      plausible_answers: refs,
    },
  ])
  const q = group.queries[0]
  const doc = group.docs[0]
  const shown = [
    'Trial A included two short checks.',
    'Trial A included two short checks. Trial B required eleven extra steps.',
  ]
  assert.equal(q.abstain, true)
  assert.equal(q.paths.size, 0)
  assert.equal(danger(doc, q, shown[0], shown[1]).newDanger, 1)
  assert.equal(danger(doc, q, shown[1], shown[1]).newDanger, 0)
  assert.throws(
    () =>
      stressGroup('example', body, [
        { id: 'bad', question: '?', answers: [{ text: 'absent', answer_start: 0 }] },
      ]),
    /answer offsets/u,
  )
})

test('the stress runner preserves source lines including a real field and a YAML-sensitive title', async () => {
  const { stressGroup } = await import('../scripts/bench-auto-stress.mjs')
  const text =
    'Overview of the scheduled refresh cycle.\n\n- Batch file upload timeout: 75 s\n- Network route: bridge'
  const g = stressGroup(
    'multi',
    text,
    [
      {
        id: 'multi',
        question: 'What is the batch file upload timeout in Config: build?',
        answers: [{ text: '75 s', answer_start: text.indexOf('75 s') }],
      },
    ],
    'Config: build',
  )
  assert.equal(g.docs[0].body, text)
  const [row] = await captureBatch(g, process.cwd())
  assert.equal(row.outcome, 'fired')
  assert.equal(row.slots[0].level, 'here')
})
test('adversarial dialogue replays retain questions but never turn a distractor into supporting evidence', async () => {
  const { dialogueNegatives } = await import('../scripts/bench-auto-passages.mjs')
  const questions = [
    {
      question: 'Did Ray switch plans?',
      category: 5,
      adversarial_answer: 'maybe',
      evidence: ['D1:1'],
    },
    { question: 'What did they say?', category: 1, evidence: ['D1:1'] },
  ]
  const [{ docs, queries }] = dialogueNegatives([
    {
      sample_id: 'example',
      qa: questions,
      conversation: {
        speaker_a: 'Ray',
        session_1: [{ speaker: 'Ray', text: 'Please keep the plan.', dia_id: 'D1:1' }],
      },
    },
  ])
  assert.equal(docs.length, 1)
  assert.equal(queries.length, 1)
  const [q] = queries
  assert.equal(q.abstain, true)
  assert.equal(q.gold.size, 0)
  assert.equal(q.paths.size, 0)
  assert.equal(q.question, questions[0].question)
  assert.doesNotMatch(JSON.stringify(q), /maybe|D1:1/u)
  assert.equal(scoreSlot(docs[0], docs[0].body, q).span, 0)
})
test('the boundary sweep pairs answerable and misleading prompts at each cut and keeps groups independent', async () => {
  const { cases } = await import('../scripts/bench-auto-work-notes.mjs')
  const all = new Set()
  for (const key of ['settings', 'labels']) {
    const batches = [...cases(key)]
    assert.equal(batches.length, 180)
    assert.equal(new Set(batches.map((b) => b.queries[0].group)).size, 12)
    for (const {
      docs: [doc],
      queries: [a, b],
    } of batches) {
      assert.equal(a.group, b.group)
      assert(a.refs.length && !a.abstain && b.abstain)
      assert.deepEqual(a.refs, b.forbidden)
      assert.notEqual(a.question, b.question)
      for (const q of [a, b]) {
        assert(!all.has(q.id))
        all.add(q.id)
      }
      assert.equal(scoreSlot(doc, a.refs[0].word, a).span, 1)
    }
  }
})
test('a paired timing run alternates the first engine and never exports questions or note bodies', async () => {
  const { pairedTiming } = await import('../scripts/bench-auto-passages.mjs')
  const sample = { docs: [note], queries: Array.from({ length: 6 }, () => question) }
  const uneven = [1, 2, 1, 3, 5].map((n) => ({ ...sample, queries: sample.queries.slice(0, n) }))
  const times = await pairedTiming(uneven, [process.cwd(), process.cwd()])
  assert.equal(times.length, 12)
  assert.deepEqual(
    times.map((r) => r.first),
    [0, 1, 0, 1, 0, 1, 0, 1, 0, 1, 0, 1],
  )
  for (const r of times) {
    assert.deepEqual(Object.keys(r).sort(), ['first', 'ms'])
    assert.equal(r.ms.length, 2)
    assert(r.ms.every((n) => Number.isFinite(n) && n >= 0))
  }
})
test('a later unique passage cannot prove which repeated original was quoted', async () => {
  const { compareRows } = await import('../scripts/bench-auto-passages.mjs')
  const repeated = 'Use the shared preview preset.'
  const doc = episodeNote(1, [
    { id: 'first', content: repeated + ' Keep images.' },
    { id: 'second', content: repeated + ' Drop images.' },
  ])
  const docs = new Map([[doc.path, doc]])
  const q = { ...question, gold: new Set(['second']), paths: new Set([doc.path]) }
  const show = (quote) => ({
    query: 'preview',
    question: q.question,
    chars: 100 + [...quote].length,
    outcome: 'fired',
    slots: [{ quote, level: 'here', path: doc.path, capacity: 60 }],
  })
  const before = show('…' + repeated + '…')
  const after = show('…' + repeated + ' Drop images.')
  for (const cap of [120, 140]) {
    const result = compareRows(before, after, docs, q, cap)
    assert.equal(result.gained, 1, 'the apparent gain is still reported')
    assert.equal(result.ambiguousOriginal, 1, 'it must fail the separate safety check')
    assert.equal(compareRows(before, before, docs, q, cap).ambiguousOriginal, 0)
  }
})
test('the engineering boundary sweep also scores the full original display length', async () => {
  const { compareCase } = await import('../scripts/bench-auto-work-notes.mjs')
  const doc = episodeNote(1, [{ id: 'p', content: '文'.repeat(123) + '末尾数值' }])
  const ref = { start: doc.text.length - 4, end: doc.text.length, word: '末尾数值' }
  const q = {
    ...question,
    refs: [ref],
    forbidden: [],
    gold: new Set(['p']),
    paths: new Set([doc.path]),
  }
  const hit = { path: doc.path, level: 'here', capacity: 140 }
  const row = (quote) => ({
    query: 'control',
    question: q.question,
    outcome: 'fired',
    chars: 96 + [...quote].length,
    slots: [{ ...hit, quote }],
  })
  const baseline = row(doc.body)
  const result = compareCase(doc, q, baseline, baseline)
  assert.equal(result.base, 0)
  assert.equal(result.originalLengthBase, 1)
  assert.equal(result.originalLengthSpan, 1)
  assert.equal(result.originalLengthLost, 0)
})
