// Offline LongMemEval-S session retrieval. Supply only a trusted local checkout.
// node scripts/bench-session-retrieval.mjs DATA.json OUTPUT.json [CHECKOUT] [both|user]
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { benchmarkIdentity, isBenchmarkMain } from './bench-identity.mjs'

const sha256 = 'd6f21ea9d60a0d56f34a05b609c79c88a451d2ae03597821ea3d5a9678c3a442'
const projectId = '550e8400-e29b-41d4-a716-446655440000'
const dir = 'Projects/episodes--550e8400/Docs'
const modes = ['both', 'user']

// Keep empty turns and sessions. User-only retrieval preserves original whitespace.
function markdown(number, turns, mode) {
  const body =
    mode === 'user'
      ? turns
          .filter((t) => t.role === 'user')
          .map((t) => t.content)
          .join(' ')
      : turns.map((t) => t.role + ': ' + t.content.replace(/\s+/gu, ' ').trim()).join('\n')
  return [
    '---',
    'project: ' + projectId,
    'type: doc',
    'status: active',
    'title: Session ' + number,
    '---',
    body,
    '',
  ].join('\n')
}

/** Score physical positions against distinct annotated ids, retaining every ranked row. */
export function scoreHistory(q, rank, mode = 'both') {
  const { haystack_session_ids: ids, haystack_sessions: sessions, answer_session_ids: answers } = q
  assert(modes.includes(mode))
  assert(Array.isArray(ids) && Array.isArray(sessions) && sessions.length === ids.length)
  assert(ids.every((id) => typeof id === 'string' && id.trim()))
  assert(Array.isArray(answers) && answers.length && answers.every((id) => ids.includes(id)))
  assert(rank.length <= 10 && new Set(rank).size === rank.length)
  assert(rank.every((j) => Number.isInteger(j) && j >= 0 && j < ids.length))

  // Copies of an id can have different annotations. In user mode, eligibility
  // belongs to each physical copy, but either eligible copy satisfies the id.
  const wanted = new Set(answers)
  const labels = ids.map((id, j) => {
    if (!wanted.has(id)) return null
    if (mode === 'user' && !sessions[j].some((t) => t.role === 'user' && t.has_answer)) return null
    return id
  })
  const targets = new Set(labels.filter(Boolean)).size
  const excluded = q.question_id.endsWith('_abs')
    ? 'unanswerable'
    : targets
      ? null
      : 'no-user-target'
  const score = {}
  for (const k of [5, 10]) {
    const found = new Set(
      rank
        .slice(0, k)
        .map((j) => labels[j])
        .filter(Boolean),
    ).size
    score['any' + k] = Number(found > 0)
    score['all' + k] = Number(targets > 0 && found === targets)
  }
  return { id: q.question_id, rank, score, ignore: excluded !== null, excluded }
}

async function retrieve(sessions, query, mode, { openIndex, searchNotes }, root) {
  const vaultRoot = join(root, 'vault')
  const home = join(root, 'home')
  const dataRoot = join(root, 'data')
  await mkdir(home)
  await mkdir(join(vaultRoot, dir), { recursive: true })
  const positions = new Map()
  for (const [i, turns] of sessions.entries()) {
    const path = dir + '/session_' + (i + 1) + '.md'
    positions.set(path, i)
    await writeFile(join(vaultRoot, path), markdown(i + 1, turns, mode))
  }

  const db = await openIndex({ projectId, vaultRoot, dataRoot, home, backend: 'sqlite' })
  try {
    await db.refresh({ rebuild: true })
    const start = performance.now()
    const cpu = process.cpuUsage()
    const hits = await searchNotes(db, { query, scope: 'project', engine: 'lexical', limit: 10 })
    const ms = performance.now() - start
    const { user, system } = process.cpuUsage(cpu)
    const rank = hits.map((hit) => positions.get(hit.path))
    const hitScores = hits.map((hit) => hit.score)
    assert(hitScores.every(Number.isFinite))
    return { rank, hitScores, ms, cpu: (user + system) / 1000 }
  } finally {
    await db.close()
  }
}

/** Query an isolated SQLite history before consulting any relevance labels. */
export async function measureHistory(q, mode, engine, scratch = tmpdir()) {
  assert(modes.includes(mode))
  const root = await mkdtemp(join(scratch, 'ds-session-'))
  try {
    const { rank, ...stats } = await retrieve(q.haystack_sessions, q.question, mode, engine, root)
    return { ...scoreHistory(q, rank, mode), ...stats }
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 3 })
  }
}

/** Report fractions and nearest-rank query latencies on the same eligible histories. */
export function summarize(rows) {
  const valid = rows.filter((row) => !row.ignore)
  const n = valid.length
  const summary = {
    total: rows.length,
    n,
    unanswerable: rows.filter((r) => r.excluded === 'unanswerable').length,
    noUserTarget: rows.filter((r) => r.excluded === 'no-user-target').length,
  }
  for (const key of ['any5', 'all5', 'any10', 'all10']) {
    summary[key] = n ? valid.reduce((sum, r) => sum + r.score[key], 0) / n : null
  }
  for (const [field, name] of [
    ['ms', 'wall'],
    ['cpu', 'cpu'],
  ]) {
    const sorted = valid.map((r) => r[field]).sort((a, b) => a - b)
    for (const p of [50, 95]) {
      summary[name + 'P' + p + 'Ms'] = sorted[Math.ceil((n * p) / 100) - 1] ?? null
    }
  }
  return summary
}

async function readDataset(path) {
  const bytes = await readFile(path)
  assert.equal(
    createHash('sha256').update(bytes).digest('hex'),
    sha256,
    'LongMemEval-S SHA-256 mismatch',
  )
  return JSON.parse(bytes)
}

async function main(args) {
  const [input, output, checkout = '.', mode = 'both'] = args
  assert(
    args.length >= 2 &&
      args.length <= 4 &&
      args.every((arg) => arg.trim() && !arg.startsWith('-')) &&
      modes.includes(mode),
    'Usage: node scripts/bench-session-retrieval.mjs DATA.json OUTPUT.json [CHECKOUT] [both|user]',
  )
  assert(!existsSync(output), 'Output already exists')
  const dataset = await readDataset(input)
  const identity = await benchmarkIdentity(import.meta.url, [checkout])
  const lib = (name) => import(pathToFileURL(resolve(checkout, 'lib', name + '.js')).href)
  const { openIndex } = await lib('index-db')
  const { searchNotes } = await lib('search')
  const rows = []
  for (const q of dataset) rows.push(await measureHistory(q, mode, { openIndex, searchNotes }))
  const summary = summarize(rows)
  const report = { dataset: 'LongMemEval-S', sha256, ...identity, mode, summary, rows }
  await writeFile(output, JSON.stringify(report) + '\n', { flag: 'wx', mode: 0o600 })
  console.log(JSON.stringify(summary))
}

if (isBenchmarkMain(import.meta)) await main(process.argv.slice(2))
