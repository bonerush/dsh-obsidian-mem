import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { measure, timBatches } from '../scripts/bench-context-evidence.mjs'

test('a timed comparison requires a known, byte-identical corpus', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'mem-screen-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const source = join(dir, 'fake.json')
  await writeFile(source, '{}')
  await assert.rejects(measure('cmrc-dev', source, join(dir, 'result')), /pinned/)
  await assert.rejects(measure('unknown', source, join(dir, 'result')), /Use /)
  assert.deepEqual(await readdir(dir), ['fake.json'])
})

test('TIM uses only native turns, without answers, labels, item lines or world names in the index', () => {
  const sessions = ['A', 'B'].map((world_id) => ({
    world_id,
    session_id: world_id,
    turns: [
      {
        turn_id: world_id + '0',
        speaker_id: 'contact',
        text: 'initial statement',
        tags: ['hidden'],
      },
    ],
  }))
  const questions = sessions.map(({ world_id }, i) => ({
    world_id,
    question_id: i,
    question_type: 'event',
    prompt: 'initial?',
    expected_answer: 'label',
    evidence_session_ids: [world_id],
    evidence_turn_ids: [world_id + '0'],
    typed_serving_lines: ['hidden'],
    unanswerable: i === 1,
  }))
  const batches = [...timBatches(sessions, questions, false)]
  assert.equal(batches.length, 2)
  const [a, b] = batches
  assert.deepEqual(
    a.docs.map((d) => d.body),
    ['contact: initial statement'],
  )
  assert.equal(a.queries[0].gold.has('A0'), true)
  assert.equal(b.queries[0].abstain, true)
  assert.equal(b.queries[0].gold.size, 0)
  const [pooled] = timBatches(sessions, questions, true)
  assert.equal(pooled.docs.length, 2)
  assert.equal(pooled.queries[0].paths.has(pooled.docs[1].path), false)
  assert.throws(() => [
    ...timBatches(sessions, [{ ...questions[0], evidence_session_ids: ['B'] }], true),
  ])
})

test('coverage fusion and MMR use only candidate snippets and preserve the result limit', async () => {
  const { rescore } = await import('../scripts/bench-context-evidence.mjs')
  const input = ['orbit sensor drift', 'orbit sensor drift', 'calibration ambient'].map(
    (snippet, i) => ({ path: 'n' + i, snippet }),
  )
  assert.deepEqual(
    rescore(input, 'orbit sensor drift calibration', 'mmr', 2).map((h) => h.path),
    ['n0', 'n2'],
  )
  const covered = rescore(
    [{ path: 's', snippet: 'orbit' }, ...input],
    'orbit sensor drift calibration',
    'coverage',
    3,
  )
  assert.equal(covered[0].path, 'n0')
  assert.equal(covered.length, 3)
  assert.deepEqual(
    input.map((h) => h.path),
    ['n0', 'n1', 'n2'],
  )
})

test('vector replay fuses by document and selects a quote from the better source rank', async () => {
  const { fuseCandidates, windowsOf } = await import('../scripts/bench-context-vectors.mjs')
  const a = { path: 'a', snippet: 'lexical A' },
    b = { path: 'b', snippet: 'lexical B' }
  const dense = [
    { path: 'b', snippet: 'dense B' },
    { path: 'c', snippet: 'dense C' },
  ]
  const r = fuseCandidates([a, b], dense, 3)
  assert.deepEqual(
    r.map((h) => h.path),
    ['b', 'a', 'c'],
  )
  assert.equal(r[0].snippet, 'dense B')
  const body = '第一句' + '🙂'.repeat(117) + '第二句'
  const windows = windowsOf(body)
  assert.ok(windows.every((w) => body.includes(w) && [...w].length <= 118 && w.isWellFormed()))
  assert.equal(windows.at(-1).endsWith('第二句'), true)
})

test('the quote ablation holds fused path order constant, even for a duplicate source', async () => {
  const { fuseCandidates } = await import('../scripts/bench-context-vectors.mjs')
  const top = { path: 'a', snippet: 'first lexical' }
  const wordHits = [top, { ...top, snippet: 'repeated' }, { path: 'b', snippet: 'lexical' }]
  const semanticHits = [
    { path: 'b', snippet: 'semantic' },
    { path: 'a', snippet: 'second semantic' },
    { path: 'c', snippet: 'only semantic' },
  ]
  const merged = fuseCandidates(wordHits, semanticHits, 3)
  const dense = fuseCandidates(wordHits, semanticHits, 3, 'dense')
  const lexical = fuseCandidates(wordHits, semanticHits, 3, 'lexical')
  for (const source of [dense, lexical])
    assert.deepEqual(
      source.map((h) => h.path),
      merged.map((h) => h.path),
    )
  assert.equal(lexical.find((h) => h.path === 'b').snippet, 'lexical')
  assert.equal(lexical.find((h) => h.path === 'a').snippet, 'first lexical')
  assert.equal(lexical.find((h) => h.path === 'c').snippet, 'only semantic')
  assert.equal(dense.find((h) => h.path === 'a').snippet, 'second semantic')
  assert.throws(() => fuseCandidates([], [], 1, 'other'), RangeError)
})
