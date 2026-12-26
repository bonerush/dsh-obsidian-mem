import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { openIndex } from '../lib/index-db.js'
import { searchNotes } from '../lib/search.js'
import { measureHistory, scoreHistory, summarize } from '../scripts/bench-session-retrieval.mjs'

const script = fileURLToPath(new URL('../scripts/bench-session-retrieval.mjs', import.meta.url))

async function scratch(t) {
  const root = await mkdtemp(join(tmpdir(), 'session-test-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  return root
}

function history() {
  return {
    question_id: 'q_absent',
    question: 'quartzcanary',
    answer: 'secret-answer',
    haystack_session_ids: ['source-a', 'answer-decoy', 'source-b'],
    answer_session_ids: ['source-a', 'source-b'],
    haystack_sessions: [
      [{ role: 'assistant', content: '   ink\t blue ', has_answer: true }],
      [{ role: 'user', content: '   ' }],
      [
        { role: 'user', content: '  quartzcanary\n  path  ', has_answer: true },
        { role: 'assistant', content: '' },
        { role: 'user', content: 'trail' },
      ],
    ],
  }
}

test('scores distinct session ids at each cutoff, including either copy of a repeated id', () => {
  const q = history()
  q.haystack_session_ids.push('source-b', 'other-1', 'other-2', 'other-3')
  q.haystack_sessions.push(q.haystack_sessions[2], [], [], [])
  q.answer_session_ids.push('source-b')
  const partial = scoreHistory(q, [1, 3, 2, 4, 5, 0])
  assert.deepEqual(partial.score, { any5: 1, all5: 0, any10: 1, all10: 1 })
  for (const b of [2, 3]) {
    assert.equal(scoreHistory(q, [0, b]).score.all5, 1)
    assert.equal(scoreHistory(q, [b], 'user').score.all5, 1)
  }
  assert.equal(scoreHistory(q, [1]).score.any10, 0)
  q.haystack_sessions[3] = [{ role: 'user', content: 'unmarked duplicate' }]
  assert.equal(scoreHistory(q, [3], 'user').score.any10, 0)
})

test('keeps misses and separates abstentions from missing user labels in the denominator', () => {
  const q = history()
  const miss = scoreHistory(q, [], 'user')
  const hit = scoreHistory(q, [2], 'user')
  const assistant = { ...q, answer_session_ids: ['source-a'] }
  const excluded = scoreHistory(assistant, [0], 'user')
  const abstain = scoreHistory({ ...assistant, question_id: 'q_abs' }, [0], 'user')
  assert.equal(scoreHistory(assistant, [0]).ignore, false)
  assert.equal(excluded.excluded, 'no-user-target')
  assert.equal(abstain.excluded, 'unanswerable')
  const summary = summarize(
    [miss, hit, excluded, abstain].map((row, i) => ({
      ...row,
      ms: i + 1,
      cpu: 2 * (i + 1),
    })),
  )
  assert.deepEqual(summary, {
    total: 4,
    n: 2,
    unanswerable: 1,
    noUserTarget: 1,
    any5: 0.5,
    all5: 0.5,
    any10: 0.5,
    all10: 0.5,
    wallP50Ms: 1,
    wallP95Ms: 2,
    cpuP50Ms: 2,
    cpuP95Ms: 4,
  })
})

test('rejects unresolved labels, misaligned sources and invalid returned positions', () => {
  const q = history()
  assert.throws(() => scoreHistory({ ...q, answer_session_ids: ['unknown'] }, []))
  assert.throws(() => scoreHistory({ ...q, haystack_session_ids: ['source-a'] }, []))
  for (const rank of [[1, 1], [-1], [3], [undefined]]) assert.throws(() => scoreHistory(q, rank))
})

test('rebuilds isolated SQLite histories with neutral Markdown, preserving empty source slots', async (t) => {
  const root = await scratch(t)
  const q = history()
  const homes = new Set()
  for (const mode of ['both', 'user']) {
    const engine = {
      async openIndex(options) {
        const { home, vaultRoot, dataRoot, backend } = options
        assert.equal(backend, 'sqlite')
        assert.equal(new Set([home, vaultRoot, dataRoot]).size, 3)
        homes.add(home)
        const dir = join(vaultRoot, 'Projects/episodes--550e8400/Docs')
        const names = ['session_1.md', 'session_2.md', 'session_3.md']
        assert.deepEqual((await readdir(dir)).sort(), names)
        const bodies =
          mode === 'both'
            ? ['assistant: ink blue', 'user: ', 'user: quartzcanary path\nassistant: \nuser: trail']
            : ['', '   ', '  quartzcanary\n  path   trail']
        for (const [i, name] of names.entries()) {
          assert.equal(
            await readFile(join(dir, name), 'utf8'),
            '---\nproject: 550e8400-e29b-41d4-a716-446655440000\ntype: doc\nstatus: active\ntitle: Session ' +
              (i + 1) +
              '\n---\n' +
              bodies[i] +
              '\n',
          )
        }
        return openIndex(options)
      },
      async searchNotes(db, args) {
        assert.equal(db.status().notes, 3)
        assert.deepEqual(args, {
          query: q.question,
          scope: 'project',
          engine: 'lexical',
          limit: 10,
        })
        return searchNotes(db, args)
      },
    }
    const row = await measureHistory(q, mode, engine, root)
    assert.equal(row.id, q.question_id)
    assert.deepEqual(row.rank, [2])
    assert.equal(row.hitScores.length, 1)
    assert.ok(Number.isFinite(row.hitScores[0]))
    assert.equal(row.score.all5, Number(mode === 'user'))
    assert.ok(row.ms >= 0 && row.cpu >= 0)
    const output = JSON.stringify(row)
    assert.doesNotMatch(output, /quartzcanary|secret-answer|source-|answer-decoy|\.md|trail/u)
    assert.ok(!output.includes(root))
    assert.deepEqual(await readdir(root), [])
  }
  assert.equal(homes.size, 2)
})

test('cleans the temporary root even when a checkout fails to close', async (t) => {
  const root = await scratch(t)
  const engine = {
    async openIndex(options) {
      const db = await openIndex(options)
      return {
        ...db,
        async close() {
          await db.close()
          throw new Error('close failed')
        },
      }
    },
    searchNotes,
  }
  await assert.rejects(measureHistory(history(), 'both', engine, root), /close failed/u)
  assert.deepEqual(await readdir(root), [])
})

test('CLI checks arguments, output and official digest before parsing or loading a checkout', async (t) => {
  const root = await scratch(t)
  const input = join(root, 'fixture.json')
  const output = join(root, 'output.json')
  await writeFile(input, 'deliberately invalid JSON')
  const reject = (pattern, ...args) => {
    const result = spawnSync(process.execPath, [script, input, output, ...args], {
      encoding: 'utf8',
    })
    assert.equal(result.status, 1)
    assert.match(result.stderr, pattern)
    assert.doesNotMatch(result.stderr, /SyntaxError|ERR_MODULE_NOT_FOUND/u)
  }
  reject(/Usage/u, root, 'unknown')
  reject(/Usage/u, root, 'both', 'extra')
  reject(/SHA-256/u, root)
  assert.deepEqual(await readdir(root), ['fixture.json'])
  await writeFile(output, 'preserve')
  reject(/already exists/u)
  assert.equal(await readFile(output, 'utf8'), 'preserve')
})
