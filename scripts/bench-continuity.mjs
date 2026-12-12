// Frozen multi-turn test with real notes, a fresh tracker per turn and a
// separate SQLite index per session. Can run against an older checkout.
// node scripts/bench-continuity.mjs [checkout] [fixture] [--without-focus]
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const [checkout = '.', file, mode] = process.argv.slice(2)
assert.ok(!mode || mode === '--without-focus')
const raw = await readFile(
  file ?? new URL('../test/fixtures/focus-sessions.json', import.meta.url),
  'utf8',
)
const fixture = createHash('sha256').update(raw.replaceAll('\r\n', '\n')).digest('hex')
const { notes, sessions } = JSON.parse(raw)
const lib = (name) => import(pathToFileURL(resolve(checkout, 'lib', name + '.js')).href)
const { openIndex } = await lib('index-db')
const { searchNotes } = await lib('search')
const { promptRecall } = await lib('prompt-recall')
const { hydrateRecallTracker, serializeRecallTracker } = await lib('recall-state')
const projectId = 'faceface-2468-4ace-8000-0123456789ab'
const dir = 'Projects/example--faceface/Docs'
const root = await mkdtemp(join(tmpdir(), 'mem-continuity-'))
const results = [],
  summary = {}
const clean = (text) => text.replace(/\s+/gu, ' ').trim()
try {
  for (const [i, session] of sessions.entries()) {
    const dataRoot = join(root, '' + i),
      home = join(dataRoot, 'home'),
      vaultRoot = join(dataRoot, 'notes')
    await mkdir(join(vaultRoot, dir), { recursive: true })
    await mkdir(home)
    const docs = new Map()
    async function save(n) {
      assert.match(n.id, /^[a-z0-9_-]+$/iu)
      const path = dir + '/' + n.id + '.md'
      docs.set(n.id, { ...n, path })
      await writeFile(
        join(vaultRoot, path),
        [
          '---',
          'id: ' + n.id,
          'project: ' + projectId,
          'type: doc',
          'status: ' + n.status,
          'title: ' + JSON.stringify(n.title),
          '---',
          n.body,
        ].join('\n'),
      )
    }
    for (const n of notes) await save(n)
    assert.equal(docs.size, notes.length)
    const index = await openIndex({ projectId, vaultRoot, dataRoot, home, backend: 'sqlite' })
    try {
      await index.refresh({ rebuild: true })
      let previous = null,
        history = null
      const seen = new Set()
      for (const [offset, step] of session.turns.entries()) {
        const { prompt, expected, kind, update } = step
        if (update) {
          assert.ok(docs.has(update.id))
          await save({ ...docs.get(update.id), ...update })
        }
        const seenPaths = new Set(seen)
        if (history) hydrateRecallTracker(seenPaths, history)
        let searches = 0
        const start = performance.now()
        const result = await promptRecall({
          prompt,
          seenPaths,
          context: previous,
          search: (args) => {
            searches++
            return searchNotes(index, { ...args, engine: 'lexical', hybridContext: args.context })
          },
        })
        const ms = +(performance.now() - start).toFixed(2)
        assert.ok(searches <= 1 && result.chars <= 900 && result.paths.length <= 3)
        for (const path of seenPaths) seen.add(path)
        history = JSON.parse(JSON.stringify(serializeRecallTracker(seenPaths)))
        if (mode === '--without-focus') delete history.focus
        previous = prompt
        const doc = docs.get(expected)
        assert.ok(expected === null || doc)
        const matching =
          doc &&
          result.paths.length === 1 &&
          result.paths[0] === doc.path &&
          result.text?.includes('\n  > ')
        const current = Boolean(matching && clean(result.text).includes(clean(doc.body)))
        const correct = expected === null ? !result.injected : current
        const wrong = result.paths.some((p) => p !== doc?.path)
        const group = (summary[kind] ??= { total: 0, correct: 0, wrong: 0, shown: 0 })
        group.total++
        group.correct += Number(correct)
        group.wrong += Number(wrong)
        group.shown += Number(result.injected > 0)
        results.push({
          session: i + 1,
          turn: offset + 1,
          kind,
          correct,
          current,
          wrong,
          shown: result.injected,
          chars: result.chars,
          outcome: result.outcome,
          ms,
        })
      }
    } finally {
      await index.close()
    }
  }
  console.log(JSON.stringify({ fixture, mode: mode ?? 'normal', summary, results }, null, 2))
} finally {
  await rm(root, { recursive: true, force: true, maxRetries: 4 })
}
