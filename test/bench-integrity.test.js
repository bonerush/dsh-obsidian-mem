import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import {
  appendFile,
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  createDirectoryLink,
  skipWithoutDirectorySymlink,
  skipWithoutFileSymlink,
} from './platform-capabilities.js'

const official = 'd6f21ea9d60a0d56f34a05b609c79c88a451d2ae03597821ea3d5a9678c3a442'
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex')
const scripts = fileURLToPath(new URL('../scripts/', import.meta.url))
const input = JSON.stringify([
  {
    question_id: 'q',
    question_type: 'single',
    question: 'copper',
    haystack_session_ids: ['source'],
    answer_session_ids: ['source'],
    haystack_sessions: [[{ role: 'user', content: 'copper', has_answer: true }]],
  },
])

async function checkout(root, id, faults) {
  const arm = join(root, 'arm' + id)
  const lib = join(arm, 'lib')
  await mkdir(join(lib, 'nested'), { recursive: true })
  await writeFile(join(lib, 'nested', 'omitted.js'), 'ignored')
  await writeFile(join(lib, 'omitted.txt'), 'ignored')
  await writeFile(join(lib, 'a.js'), '// marker ' + id + '\n')
  await writeFile(join(lib, 'Z.js'), '// uppercase\r\n')
  await writeFile(
    join(lib, 'prompt-recall.js'),
    'export const promptRecall = () => ({ paths: [], chars: 0 })',
  )
  // If the runner hashes after the first search, the recorded source will be wrong.
  await writeFile(
    join(lib, 'search.js'),
    `
    import { appendFile } from 'node:fs/promises'
    export async function searchNotes() {
      await appendFile(new URL('./a.js', import.meta.url), '// changed during search\\n')
      return []
    }
  `,
  )
  await writeFile(
    join(lib, 'index-db.js'),
    `
    import { appendFileSync } from 'node:fs'
    const record = (stage) => {
      appendFileSync(new URL('../../events', import.meta.url), stage + '-${id}\\n')
      if (${JSON.stringify(faults)}.includes(stage)) throw new Error(stage + '-failure-${id}')
    }
    export const openIndex = () => ({
      async refresh() { record('refresh') },
      async close() { record('close') },
    })
  `,
  )
  return arm
}

async function fixture(t, runner, failures) {
  const root = await mkdtemp(join(tmpdir(), 'bench-integrity-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const scratch = join(root, 'scratch')
  await mkdir(scratch)
  await writeFile(join(root, 'package.json'), '{"type":"module"}')
  const source = join(scripts, runner)
  const cli = join(root, 'scripts')
  await mkdir(cli)
  const script = join(cli, runner)
  const helper = join(scripts, 'bench-identity.mjs')
  if (existsSync(helper)) await copyFile(helper, join(cli, 'bench-identity.mjs'))
  // Re-pin only a throwaway runner. The original CLI must still reject these bytes.
  const original = await readFile(source, 'utf8')
  assert.ok(original.includes(official))
  await writeFile(script, original.replace(official, sha(input)))
  const data = join(root, 'input.json')
  await writeFile(data, input)
  const arms = await Promise.all(failures.map((faults, i) => checkout(root, i, faults)))
  const run = (file = script) => {
    const output = join(root, 'report.json')
    const args =
      runner === 'bench-evidence.mjs'
        ? ['longmem', data, 'all', output, ...arms]
        : [data, output, ...arms]
    const result = spawnSync(process.execPath, [file, ...args], {
      env: { ...process.env, TMPDIR: scratch, TEMP: scratch, TMP: scratch },
      encoding: 'utf8',
    })
    return { ...result, output }
  }
  return { run, source, script, arms, scratch, events: join(root, 'events') }
}

for (const [faults, messages] of [
  [[[], ['refresh']], ['refresh-failure-1']],
  [
    [['close'], [], ['close']],
    ['close-failure-0', 'close-failure-2'],
  ],
  [
    [['close'], ['refresh', 'close']],
    ['refresh-failure-1', 'close-failure-0', 'close-failure-1'],
  ],
]) {
  test('evidence cleans every opened arm and reports ' + messages.join(', '), async (t) => {
    const { run, scratch, events } = await fixture(t, 'bench-evidence.mjs', faults)
    const { status, stderr, output } = run()
    assert.equal(status, 1)
    assert.equal(existsSync(output), false)
    const calls = (await readFile(events, 'utf8')).trim().split('\n')
    const expected = ['refresh', 'close'].flatMap((event) => faults.map((_, i) => event + '-' + i))
    assert.deepEqual(calls, expected)
    assert.deepEqual(await readdir(scratch), [])
    for (const message of messages) assert.ok(stderr.includes(message), stderr)
  })
}

async function expectedDigest(arm) {
  const names = ['Z.js', 'a.js', 'index-db.js', 'prompt-recall.js', 'search.js']
  const lines = await Promise.all(
    names.map(async (name) => name + ' ' + sha(await readFile(join(arm, 'lib', name))) + '\n'),
  )
  return sha(lines.join(''))
}

const runners = ['bench-evidence.mjs', 'bench-session-retrieval.mjs']
for (const runner of runners) {
  for (const [kind, skip] of [
    ['parent', skipWithoutDirectorySymlink()],
    ['file', skipWithoutFileSymlink()],
  ]) {
    test(runner + ' writes a report through a linked ' + kind, { skip }, async (t) => {
      const { run, script } = await fixture(t, runner, [[]])
      const alias = join(dirname(script), '..', 'linked')
      const entry = kind === 'parent' ? join(alias, runner) : alias + '.mjs'
      if (kind === 'parent') await createDirectoryLink(dirname(script), alias)
      else await symlink(script, entry, 'file')
      const { status, stderr, output } = run(entry)
      assert.equal(status, 0, stderr)
      const report = JSON.parse(await readFile(output, 'utf8'))
      assert.deepEqual(
        report.rows.map((row) => row.id),
        ['q'],
      )
      assert.equal(report.evaluatorSha256, sha(await readFile(script)))
    })
  }

  test(runner + ' identifies the evaluator and ordered sources before any query', async (t) => {
    const faults = runner === 'bench-evidence.mjs' ? [[], []] : [[]]
    const { source, script, run, arms, scratch, events } = await fixture(t, runner, faults)
    const rejected = run(source)
    assert.equal(rejected.status, 1)
    assert.match(rejected.stderr, /ERR_ASSERTION/u)
    assert.equal(existsSync(events), false)
    assert.equal(existsSync(rejected.output), false)
    const measure = async () => {
      const expected = await Promise.all(arms.map(expectedDigest))
      const { status, stderr, output } = run()
      assert.equal(status, 0, stderr)
      const report = JSON.parse(await readFile(output, 'utf8'))
      await rm(output)
      assert.equal(report.sha256, sha(input))
      assert.equal(report.node, process.version)
      assert.equal(report.evaluatorSha256, sha(await readFile(script)))
      assert.deepEqual(report.armLibSha256, expected)
      assert.equal(report.rows.length, 1)
      assert.deepEqual(await readdir(scratch), [])
      return report
    }
    const first = await measure()
    await appendFile(script, '\n// evaluator revision\n')
    const next = await measure()
    assert.notEqual(next.evaluatorSha256, first.evaluatorSha256)
    assert.notDeepEqual(next.armLibSha256, first.armLibSha256)
  })
}

test('importing both runners from stdin or eval never starts a CLI based on argv', () => {
  const paths = runners.map((name) => join(scripts, name))
  const input = paths.map((path) => 'import ' + JSON.stringify(pathToFileURL(path).href)).join('\n')
  for (const args of [
    ['-'],
    ['-e', input],
    ['-e', input, 'virtual.mjs'],
    ...paths.map((path) => ['-e', input, path]),
    ...paths.map((path) => ['--eval=' + input, path]),
  ]) {
    const result = spawnSync(process.execPath, ['--input-type=module', ...args], {
      input,
      encoding: 'utf8',
    })
    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.stdout, '')
  }
})
