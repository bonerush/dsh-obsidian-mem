import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { datasets, describe, summarize } from '../scripts/bench-evidence.mjs'

const script = (name) => fileURLToPath(new URL('../scripts/' + name + '.mjs', import.meta.url))

function episode(sessions, evidence) {
  const conversation = {}
  for (const [j, texts] of sessions.entries()) {
    conversation['session_' + (j + 1)] = texts.map((text, k) => ({ text, dia_id: j + '-' + k }))
  }
  const qa = [{ evidence, question: 'Where?', category: 1 }]
  return [...datasets.locomo([{ sample_id: 'fixture', conversation, qa }], 'dev')][0]
}

function score({ docs, queries }, ...hits) {
  return describe(
    hits.map(([index, snippet]) => ({ path: docs[index].path, snippet })),
    new Map(docs.map((doc) => [doc.path, doc])),
    queries[0],
  )
}

test('runner rejects unrecognized input bytes before importing a checkout or writing results', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'evidence-input-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const input = join(root, 'synthetic.json')
  await writeFile(input, '[]')
  const result = spawnSync(
    process.execPath,
    [script('bench-evidence'), 'locomo', input, 'dev', join(root, 'results.json'), root],
    { encoding: 'utf8' },
  )
  assert.equal(result.status, 1)
  assert.match(result.stderr, /ERR_ASSERTION/u)
  assert.match(result.stderr, /79fa87e90f04081343b8c8debecb80a9a6842b76a7aa537dc9fdf651ea698ff4/u)
  assert.deepEqual(await readdir(root), ['synthetic.json'])
})

test('LoCoMo holds out conversations after the third and excludes unresolved evidence', () => {
  const conversation = { session_1: [{ text: 'here', dia_id: 'a' }] }
  const qa = [
    { category: 1, evidence: ['a'] },
    { category: 5, evidence: ['a'] },
    { category: 2, evidence: [] },
    { category: 3, evidence: ['a', 'missing'] },
  ]
  const data = [1, 2, 3, 4].map((sample_id) => ({ sample_id, conversation, qa }))
  const dev = [...datasets.locomo(data, 'dev')]
  assert.deepEqual(
    dev.flatMap((b) => b.queries.map((q) => q.group)),
    [1, 2, 3],
  )
  const [heldOut] = datasets.locomo(data, 'test')
  assert.equal(heldOut.queries[0].group, 4)
  assert.equal(heldOut.excluded, 2)
})

test('aligns an excerpt across title, speaker and normalized body, ignoring edge ellipses', () => {
  const sample = {
    session_1: [{ speaker: 'M', clean_text: ' A   tall\n tree. ', dia_id: '1' }],
    qa: [{ category: 1, question: 'What?', evidence: ['1'] }],
  }
  const [batch] = datasets.realtalk([sample])
  const hit = score(batch, [0, ' … Session 1\n M:  A tall tree. … '])
  assert.equal(hit.span1, 1)
  assert.equal(hit.unaligned, 0)
  assert.equal(hit.full, 1)
})

test('requires a unique quote from a gold source, even when other notes contain the same text', () => {
  const batch = episode([['left maple', 'right maple'], ['left maple']], ['0-0'])
  const ambiguous = score(batch, [0, 'maple'])
  assert.equal(ambiguous.path, 1)
  assert.equal(ambiguous.unaligned, 1)
  assert.equal(ambiguous.span, 0)
  const wrong = score(batch, [1, 'left maple'])
  assert.equal(wrong.offPath, 1)
  assert.equal(wrong.unaligned, 0)
  assert.equal(wrong.span, 0)
  assert.equal(score(batch, [0, 'left maple']).span, 1)
})

test('requires half a turn rounded up in UTF-16 units, capped at 32', () => {
  for (const [body, minimum] of [
    ['abcdefg🦊', 5],
    ['abcdefghi'.repeat(10), 32],
  ]) {
    const batch = episode([[body]], ['0-0'])
    const hit = (n) => score(batch, [0, 'Session 1 ' + body.slice(0, n)])
    assert.equal(hit(minimum - 1).span, 0)
    assert.equal(hit(minimum).span, 1)
  }
})

test('clips to 120 normalized code points without splitting a final astral character', () => {
  for (const length of [118, 119]) {
    const prefix = 'x'.repeat(length)
    const batch = episode([[prefix, '🦊']], ['0-1'])
    const result = score(batch, [0, prefix + ' \n  🦊'])
    assert.equal(result.span, Number(length === 118))
    assert.equal(result.chars, 120)
    assert.equal(result.unaligned, 0)
  }
})

test('tracks first relevant path, visible turns and full coverage separately within three hits', () => {
  const batch = episode([['first'], ['second', 'unrelated'], ['other']], ['0-0', '1-0'])
  const partial = score(batch, [2, 'other'], [0, 'first'], [1, 'unrelated'], [1, 'second'])
  assert.equal(partial.path1, 0)
  assert.equal(partial.mrr, 0.5)
  assert.equal(partial.span, 1)
  assert.equal(partial.coverage, 0.5)
  assert.equal(partial.full, 0)
  assert.deepEqual(partial.paths, ['session_3.md', 'session_1.md', 'session_2.md'])
  assert.equal(score(batch, [0, 'first'], [1, 'second']).full, 1)
})

test('counts automatic firings on LongMemEval negatives outside the positive denominator', () => {
  const sample = {
    haystack_sessions: [
      [{ role: 'user', content: 'blue', has_answer: true }],
      [{ role: 'user', content: 'green' }],
    ],
    haystack_session_ids: ['a', 'a'],
    answer_session_ids: ['a'],
  }
  const batches = datasets.longmem(
    ['q', 'q_abs'].map((question_id) => ({ ...sample, question_id })),
  )
  const rows = [...batches].map((batch) => {
    const { abstain } = batch.queries[0]
    const result = score(batch, [0, 'blue'])
    assert.equal(result.full, Number(!abstain))
    const repeated = score(batch, [1, 'green'])
    assert.equal(repeated.path, Number(!abstain))
    assert.equal(repeated.span, 0)
    return { abstain, arms: [{ manual: result, auto: result, ms: 1, autoMs: 2 }] }
  })
  const [report] = summarize(rows, ['reference'], 0)
  assert.equal(report.n, 1)
  assert.equal(report.negative, 1)
  assert.equal(report.negativeFires, 1)
  assert.equal(report.auto_span, 1)
})

test('distinguishes CMRC literal matches from the annotated occurrence in the correct paragraph', () => {
  const context = '早春  桃花开。\n又见桃花。'
  const answers = [{ text: '桃花', answer_start: context.lastIndexOf('桃花') }]
  const paragraphs = [
    { context, qas: [{ answers }] },
    { context, qas: [] },
  ]
  const [batch] = datasets.cmrc({ data: [{ paragraphs }] })
  const other = score(batch, [0, '早春 桃花开'])
  assert.equal(other.literal, 1)
  assert.equal(other.span, 0)
  assert.equal(score(batch, [0, '又见桃花']).span, 1)
  assert.equal(score(batch, [1, '又见桃花']).literal, 0)
})

test('AMA overlap excludes query terms, duplicates and words absent from the trajectory', () => {
  const trajectory = [{ action: 'Pin YELLOW', observation: 'blue' }]
  const qa_pairs = [{ question: 'Pin?', answer: 'pin yellow YELLOW blue pink' }]
  const [batch] = datasets.ama([{ trajectory, qa_pairs }])
  const result = score(batch, [0, 'yellow'])
  assert.equal(result.termRecall, 0.5)
  assert.equal(result.supported, 1)
  assert.equal(Object.hasOwn(result, 'span'), false)
})

test('paired CLI resamples whole groups reproducibly and computes treatment minus reference', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'paired-evidence-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const input = join(root, 'synthetic.json')
  const arm = (span) => {
    const result = { paths: ['a'], path: 1, span, shown: 1, full: span }
    return { manual: result, auto: result }
  }
  // Group a contains two gains and one loss, group b one gain and one excluded row.
  // Drawing intact groups bounds the interval below by 1/3, unlike sampling questions.
  const rows = [1, 1, -1, 1, -1].map((change, id) => ({
    id,
    group: id < 3 ? 'a' : 'b',
    category: 1,
    abstain: id === 4,
    arms: change > 0 ? [arm(0), arm(1)] : [arm(1), arm(0)],
  }))
  const summary = [1, 2].map((ms) => ({ manual_p95_ms: ms, auto_p95_ms: ms }))
  await writeFile(input, JSON.stringify({ dataset: 'locomo', summary, rows }))
  const run = (...args) =>
    JSON.parse(
      execFileSync(process.execPath, [script('summarize-evidence'), input, ...args], {
        encoding: 'utf8',
      }),
    )
  const report = run()
  assert.deepEqual(report, run())
  assert.equal(report.manual.gains, 3)
  assert.equal(report.manual.losses, 1)
  assert.equal(report.manual.n, 4)
  assert.equal(report.manual.p95Ratio, 2)
  assert.equal(report.manual.delta, 0.5)
  assert.deepEqual(report.manual.interval95, [1 / 3, 1])
  assert.equal(run('1', '0').auto.delta, -0.5)
})
