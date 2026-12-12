// Compare paired conversations using the same offline lexical index and real
// tracker serialization. Only synthetic notes are written, always under tmpdir.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const [checkout = '.', backend = 'sqlite', fixture] = process.argv.slice(2)
assert.ok(['scan', 'sqlite'].includes(backend))
const raw = await readFile(
  fixture ?? new URL('../test/fixtures/context-pairs.json', import.meta.url),
)
const fingerprint = createHash('sha256')
  .update(raw.toString().replaceAll('\r\n', '\n'))
  .digest('hex')
const { notes, pairs } = JSON.parse(raw)
const lib = (name) => import(pathToFileURL(resolve(checkout, 'lib', name + '.js')).href)
const { openIndex } = await lib('index-db')
const { searchNotes } = await lib('search')
const { promptRecall } = await lib('prompt-recall')
const { serializeRecallTracker, hydrateRecallTracker } = await lib('recall-state')
const projectId = 'c0ffee00-2468-4ace-8000-0123456789ab'
const dir = 'Projects/example--c0ffee00/Docs'
const root = await mkdtemp(join(tmpdir(), 'mem-context-'))
const vaultRoot = join(root, 'vault'),
  dataRoot = join(root, 'data'),
  home = join(root, 'home')
const files = new Map()
let index
try {
  await mkdir(join(vaultRoot, dir), { recursive: true })
  await mkdir(home)
  for (const n of notes) {
    assert.match(n.id, /^[a-z0-9_-]+$/iu)
    assert.ok(!files.has(n.id))
    const path = dir + '/' + n.id + '.md'
    files.set(n.id, path)
    await writeFile(
      join(vaultRoot, path),
      [
        '---',
        'type: doc',
        'status: ' + n.status,
        'project: ' + projectId,
        'title: ' + JSON.stringify(n.title),
        '---',
        n.body,
      ].join('\n'),
    )
  }
  index = await openIndex({ vaultRoot, dataRoot, home, projectId, backend })
  await index.refresh({ rebuild: true })
  const results = [],
    summary = {}
  const search = (args) =>
    searchNotes(index, { ...args, engine: 'lexical', hybridContext: args.context })
  for (const { kind, previous, prompt, expected } of pairs) {
    const first = new Set()
    const before = await promptRecall({ prompt: previous, seenPaths: first, search })
    const seenPaths = new Set(first)
    hydrateRecallTracker(seenPaths, JSON.parse(JSON.stringify(serializeRecallTracker(first))))
    let carried = false
    const r = await promptRecall({
      prompt,
      context: previous,
      seenPaths,
      search: (args) => {
        carried = Boolean(args.context)
        return search(args)
      },
    })
    assert.ok(r.chars <= 900 && r.paths.length <= 3)
    const origin = notes.filter((n) => previous.toLowerCase().includes(n.title.toLowerCase()))
    const started =
      origin.length === 1 &&
      before.paths.length === 1 &&
      before.paths[0] === files.get(origin[0].id) &&
      before.text?.includes('\n  > ')
    assert.ok(expected === null || files.has(expected))
    const correct =
      expected === null
        ? !r.injected
        : r.paths.length === 1 && r.paths[0] === files.get(expected) && r.text?.includes('\n  > ')
    const group = (summary[kind] ??= {
      total: 0,
      started: 0,
      carried: 0,
      correct: 0,
      wrongPaths: 0,
      triggered: 0,
    })
    group.total++
    if (started) group.started++
    if (carried) group.carried++
    if (correct) group.correct++
    group.wrongPaths += r.paths.filter((p) => files.get(expected) !== p).length
    if (r.injected) group.triggered++
    results.push({
      kind,
      started,
      carried,
      correct,
      outcome: r.outcome,
      paths: r.paths,
      chars: r.chars,
    })
  }
  console.log(
    JSON.stringify(
      { fingerprint, requestedBackend: backend, backend: index.status().backend, summary, results },
      null,
      2,
    ),
  )
} finally {
  await index?.close()
  await rm(root, { recursive: true, force: true, maxRetries: 4 })
}
