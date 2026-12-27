import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { Context } from '@deepseek-ai/cordis'
import toolsPlugin from '@deepseek-ai/dsh-tools'

import { callMemoryTool, listTools } from '../codex/server.mjs'
import { validateConfig } from '../lib/config.js'
import { readNoteProjection } from '../lib/read-projection.js'
import { executeMemoryTool } from '../lib/tool-registry.js'
import { createMemoryServices, registerTools } from '../lib/tools.js'
import { skipWithoutFileSymlink } from './platform-capabilities.js'

const path = 'quote.md'
const header = '---\ntitle: Sample transcript\ntype: doc\nstatus: active\n---\n'
const around = 'Mina: 📌 调度器 恢复 到 8.1？'
const raw = 'Mina:\t📌 调度器\r\n\r\n恢复   到 8.1？'
const request = { path, view: 'excerpt', around, maxLines: 5, maxChars: 512 }
const passage = ['Sam: before', raw, 'Mina: after'].join('\r\n')
const transcript = ['# Heading', ...Array(90).fill('Mina: earlier'), passage, 'Sam: later'].join(
  '\r\n',
)
const points = (text) => [...text].length
const hash = (source) => createHash('sha256').update(source).digest('hex')

async function fixture(t, body) {
  const root = await mkdtemp(join(tmpdir(), 'anchored-read-'))
  const [home, vaultRoot, dataRoot] = ['home', 'vault', 'data'].map((dir) => join(root, dir))
  await Promise.all([home, vaultRoot, dataRoot].map((dir) => mkdir(dir)))
  const file = join(vaultRoot, path)
  const replace = (text) => writeFile(file, header + text)
  await replace(body)
  const options = { home, dataRoot, cwd: home, config: validateConfig({ vaultPath: vaultRoot }) }
  const services = createMemoryServices(options)
  t.after(async () => {
    await services.close()
    await rm(root, { recursive: true, force: true, maxRetries: 4 })
  })
  const read = (args = request, signal) => readNoteProjection({ vaultRoot, home, args, signal })
  return { file, replace, read, vaultRoot, services, memory: { ...options, services } }
}

function checkBudget(value, limit) {
  assert.equal(value.maxChars, limit)
  assert.equal(value.chars, points(JSON.stringify(value)))
  assert.ok(value.chars <= limit)
}

test('around finds a complete raw turn off the first page and counts body lines', async (t) => {
  const { read } = await fixture(t, transcript)
  const first = await read({ path, view: 'excerpt', maxLines: 5 })
  assert.ok(!first.value.text.includes('调度器'))
  const { kind, value } = await read()
  assert.equal(kind, 'excerpt')
  assert.deepEqual(value, {
    view: 'excerpt',
    path,
    hash: hash(header + transcript),
    title: 'Sample transcript',
    type: 'doc',
    status: 'active',
    lineBase: 'body',
    section: null,
    fromLine: 92,
    toLine: 96,
    text: passage,
    truncated: true,
    maxChars: 512,
    nextHint: null,
    toc: [],
    chars: value.chars,
  })
  checkBudget(value, 512)
})

test('registered DSH, services and MCP read the same current bytes and return the same schema', async (t) => {
  const { file, read, memory, services } = await fixture(t, transcript)
  const ctx = new Context()
  ctx.provide('systemPrompt', { tools: () => () => {} })
  const fork = ctx.plugin(toolsPlugin)
  await fork
  const disposers = registerTools(ctx, services)
  t.after(async () => {
    for (const dispose of disposers) dispose()
    await fork.dispose()
  })
  const result = await ctx.tools.execute({
    callId: 'anchor',
    name: 'mem_read',
    arguments: request,
    signal: new AbortController().signal,
    agent: { session: { header: { id: 'anchor-test', cwd: memory.cwd } } },
  })
  assert.equal(result.isError, false, result.error?.message)
  const compiled = ctx.tools.schemas().find((tool) => tool.name === 'mem_read').parameters
  assert.equal(compiled.properties.around.type, 'string')
  assert.deepEqual(compiled.required, ['path'])
  assert.deepEqual(
    listTools().find((tool) => tool.name === 'mem_read').inputSchema.properties,
    compiled.properties,
  )
  const { value } = await read()
  assert.equal(value.text, passage)
  assert.deepEqual(result.value, value)
  assert.deepEqual(result.content, [{ type: 'text', text: JSON.stringify(value) }])
  assert.deepEqual(await services.read(request), value)
  assert.deepEqual(await executeMemoryTool(services, 'mem_read', request), value)
  assert.deepEqual(await callMemoryTool(memory, 'mem_read', request), value)
  assert.equal(await readFile(file, 'utf8'), header + transcript)
  const log = await services.admin({ action: 'diagnostics' })
  assert.ok(!JSON.stringify(log).includes('调度器'))
})

test('current source replaces stale context, then rejects a quote lost or duplicated since lookup', async (t) => {
  const { replace, services } = await fixture(t, transcript)
  const old = await services.read(request)
  const current = 'changed context\n' + raw
  await replace(current)
  const fresh = await services.read(request)
  assert.notEqual(old.hash, fresh.hash)
  assert.equal(fresh.hash, hash(header + current))
  assert.equal(fresh.text, current)
  assert.equal(fresh.truncated, false)
  assert.deepEqual([fresh.fromLine, fresh.toLine], [1, 4])
  await replace(raw + '\n' + around)
  await assert.rejects(services.read(request), {
    name: 'RangeError',
    message: 'around is ambiguous',
  })
  await replace('the quote is gone')
  await assert.rejects(services.read(request), { name: 'RangeError', message: 'around not found' })
})

test('only a unique literal body match counts, including overlapping alternatives', async (t) => {
  const { read } = await fixture(t, 'aaaaaaaaa\nMina: soon!\nMina: soon!\nhello.+[abc]')
  for (const needle of ['aaaaaaaa', 'Mina: soon!'])
    await assert.rejects(read({ ...request, around: needle }), { message: 'around is ambiguous' })
  for (const needle of [
    'Sample transcript',
    'Hello.+[abc]',
    'hello.+[xyz]',
    'Mina: soon?',
    '…hello.+[abc]',
  ])
    await assert.rejects(read({ ...request, around: needle }), { message: 'around not found' })
  const { value } = await read({ ...request, around: '  hello.+[abc]  ', maxLines: 1 })
  assert.equal(value.text, 'hello.+[abc]')
  assert.deepEqual([value.fromLine, value.toLine], [4, 4])
})

test('line cap cannot cut a match, and default context spans forty body lines', async (t) => {
  const { read } = await fixture(t, 'up\n'.repeat(90) + raw + '\ndown'.repeat(90))
  await assert.rejects(read({ ...request, maxLines: 2 }), { message: 'around exceeds maxLines' })
  const narrow = await read({ ...request, maxLines: 3 })
  assert.equal(narrow.value.text, raw)
  const { value } = await read({ path, view: 'excerpt', around })
  assert.deepEqual([value.fromLine, value.toLine], [73, 112])
  assert.equal(value.text, 'up\n'.repeat(18) + raw + '\ndown'.repeat(19))
  checkBudget(value, 4000)
})

test('long single lines center the whole quote with escaped JSON and intact Unicode at both limits', async (t) => {
  const quote = '中文 "A" \\ 🌱 emoji'
  const body = '🚀'.repeat(60000) + quote + '🍃'.repeat(60000)
  const { read } = await fixture(t, body)
  for (const limit of [512, 24000]) {
    const { value } = await read({ ...request, around: quote, maxLines: 1, maxChars: limit })
    checkBudget(value, limit)
    assert.ok(value.chars >= limit - 1)
    assert.ok(value.text.isWellFormed() && body.includes(value.text) && value.text.includes(quote))
    const [left, right] = value.text.split(quote)
    assert.equal(points(left), points(right))
    assert.deepEqual(
      [value.fromLine, value.toLine, value.truncated, value.nextHint],
      [1, 1, true, null],
    )
  }
})

test('the exact JSON cap fits, one point less refuses instead of clipping the raw quote', async (t) => {
  const body = 'zero' + '\t'.repeat(160) + 'epsilon'
  const { read, replace } = await fixture(t, body)
  const args = { ...request, around: 'zero epsilon', maxChars: 999 }
  const { value } = await read(args)
  assert.equal(value.text, body)
  assert.ok(value.chars > 512 && value.chars < 999)
  const exact = await read({ ...args, maxChars: value.chars })
  checkBudget(exact.value, value.chars)
  assert.equal(exact.value.text, body)
  await assert.rejects(read({ ...args, maxChars: value.chars - 1 }), { code: 'budget-too-small' })
  await replace('zero' + ' '.repeat(100000) + 'epsilon')
  await assert.rejects(read(args), { code: 'budget-too-small' })
})

test('raw and folded anchor limits count code points, including astral characters', async (t) => {
  const short = '🚀'.repeat(8)
  const long = '🍃'.repeat(160)
  const { read } = await fixture(t, short + '\n' + long)
  const first = await read({ ...request, maxLines: 1, around: ' '.repeat(504) + short })
  const second = await read({ ...request, maxLines: 1, around: long })
  assert.equal(first.value.text, short)
  assert.equal(second.value.text, long)
  checkBudget(second.value, 512)
})

test('invalid modes, conflicting selectors and malformed anchors fail before note path access', async (t) => {
  const { read } = await fixture(t, transcript)
  const missing = { path: 'missing.md', view: 'excerpt', around }
  for (const extra of [
    { view: undefined },
    { view: 'full' },
    { view: 'wrong' },
    { view: null },
    { section: 'Heading' },
    { section: null },
    { fromLine: 1 },
    { fromLine: null },
    { maxLines: 0 },
    { maxLines: 201 },
    { maxChars: 511 },
    { maxChars: 24001 },
    ...[
      null,
      8,
      [],
      {},
      '',
      '   ',
      '🚀'.repeat(7),
      'x'.repeat(161),
      ' '.repeat(505) + '12345678',
      '12345678\ud800',
    ].map((needle) => ({ around: needle })),
  ])
    await assert.rejects(read({ ...missing, ...extra }), RangeError)
})

test('aborted reads and path traversal still fail through the dispatcher', async (t) => {
  const { read, services } = await fixture(t, transcript)
  const signal = AbortSignal.abort()
  await assert.rejects(executeMemoryTool(services, 'mem_read', request, { signal }), {
    name: 'AbortError',
  })
  await assert.rejects(read(request, signal), { name: 'AbortError' })
  await assert.rejects(services.read({ ...request, path: '../escape.md' }), /path traversal/)
})

test('around inherits readNote symlink refusal', { skip: skipWithoutFileSymlink() }, async (t) => {
  const { vaultRoot, file, services } = await fixture(t, transcript)
  await symlink(file, join(vaultRoot, 'alias.md'))
  await assert.rejects(services.read({ ...request, path: 'alias.md' }), { code: 'unsafe-path' })
})

for (const { code, source, quote } of [
  {
    code: 'duplicate-key',
    source: Buffer.from('---\ntitle: HeaderOnlyQuote\ntitle: Other\n---\nordinary body'),
    quote: 'HeaderOnlyQuote',
  },
  {
    code: 'invalid-utf8',
    source: Buffer.concat([Buffer.from('damaged '), Buffer.from([0xff]), Buffer.from(' bytes')]),
    quote: 'damaged \ufffd bytes',
  },
]) {
  test('around rejects ' + code + ' recovery text while legacy reads preserve it', async (t) => {
    const { file, read, services } = await fixture(t, '')
    await writeFile(file, source)
    const { note } = await read({ path })
    assert.equal(note.parseError.code, code)
    assert.equal(note.body, source.toString('utf8'))
    assert.ok(note.body.includes(quote))
    const legacy = await services.read({ path, view: 'excerpt' })
    assert.equal(legacy.text, note.body)
    await assert.rejects(services.read({ ...request, around: quote }), {
      name: 'RangeError',
      message: 'around requires a readable note body',
    })
  })
}

test('around accepts ordinary Markdown without frontmatter', async (t) => {
  const { file, services } = await fixture(t, '')
  const source = '# Transcript\n' + raw
  await writeFile(file, source)
  const value = await services.read(request)
  assert.equal(value.text, source)
  assert.equal(value.hash, hash(source))
  assert.deepEqual([value.fromLine, value.toLine], [1, 4])
  checkBudget(value, 512)
})
