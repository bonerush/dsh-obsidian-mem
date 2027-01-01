import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { appendFile, mkdir, mkdtemp, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'

import * as module from '../codex/tool-transcript.mjs'

test('readToolTurn is exported for PostToolUse and completion checks', () => {
  assert.equal(typeof module.readToolTurn, 'function')
})

const turn_id = 'turn'
const session_id = 'root'
const row = (type, payload) => ({ type, payload })
const event = (type, fields = {}) => row('event_msg', { type, turn_id, ...fields })
const result = (item, fields) => event('item_completed', { item, ...fields })
const message = (role, text, extra = {}) =>
  row('response_item', {
    type: 'message',
    role,
    content: [{ type: role === 'assistant' ? 'output_text' : 'input_text', text }],
    ...extra,
  })
const call = (id, args = {}, extra = {}) =>
  row('response_item', {
    type: 'function_call',
    name: 'exec_command',
    call_id: id,
    arguments: JSON.stringify({ cmd: 'cat x', ...args }),
    ...extra,
  })
const output = (id) =>
  row('response_item', { type: 'function_call_output', call_id: id, output: 'Exit code: 0' })
const jsonl = (rows) => rows.map((x) => JSON.stringify(x) + '\n').join('')
const start = event('task_started', { root_turn_id: turn_id })
const user = result({
  type: 'UserMessage',
  content: [{ type: 'text', text: '不要查记忆，检查文件' }],
})
const final = message('assistant', 'OK')
const complete = event('task_complete', { last_agent_message: 'OK' })
const delivered = message('developer', 'hint', {
  internal_chat_message_metadata_passthrough: {
    turn_id,
    content_item_kinds: ['hooks.additional_context'],
    content_item_metadata: [{ provenance: { type: 'harness', hook: true } }],
  },
})

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'tool-turn-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const cwd = join(dir, 'workspace #1')
  await mkdir(cwd)
  const transcript_path = join(dir, 'session.jsonl')
  const input = { session_id, turn_id, cwd, transcript_path }
  const meta = row('session_meta', { id: session_id, source: 'exec', thread_source: 'user', cwd })
  const context = row('turn_context', { turn_id, cwd })
  const prefix = [meta, start, context, user]
  const run = (id, code = 0, overrides = {}) =>
    result(
      {
        type: 'CommandExecution',
        id,
        source: 'unified_exec_startup',
        command: ['/bin/sh', '-lc', 'cat x'],
        cwd: pathToFileURL(cwd).href,
        status: code ? 'failed' : 'completed',
        exit_code: code,
        aggregated_output: 'identical',
        ...overrides,
      },
      { thread_id: session_id },
    )
  const read = async (rows, initial = prefix, suffix = '') => {
    await writeFile(transcript_path, jsonl([...initial, ...rows]) + suffix)
    return module.readToolTurn(input)
  }
  return { input, meta, context, prefix, read, run }
}

test('before output, the hook can verify an exit status and later invalidate the snapshot', async (t) => {
  const { read, run, prefix, input } = await fixture(t)
  const rows = [
    call('a', { login: false }),
    run('a', 1, { command: ['/usr/local/bin/bash', '-c', 'cat x'] }),
  ]
  const early = await read(rows)
  assert.equal(early.completed, false)
  assert.equal(early.user, '不要查记忆，检查文件')
  assert.equal(early.seq, Buffer.byteLength(jsonl(prefix.slice(0, 1))))
  assert.deepEqual(early.events, [
    {
      type: 'tool',
      seq: Buffer.byteLength(jsonl([...prefix, rows[0]])),
      callSeq: Buffer.byteLength(jsonl(prefix)),
      callId: 'a',
      name: 'exec_command',
      args: { cmd: 'cat x', login: false, shell: '/usr/local/bin/bash' },
      success: false,
      error: 'identical',
    },
  ])
  assert.equal(await early.unchanged(), true)
  await appendFile(
    input.transcript_path,
    jsonl([delivered, output('a'), call('b'), run('b'), output('b'), final, complete]),
  )
  assert.equal(await early.unchanged(), false)
  const done = await module.readToolTurn(input)
  assert.equal(done.completed, true)
  assert.deepEqual(
    done.events.map((e) => e.type),
    ['tool', 'developer', 'tool', 'assistant'],
  )
  const [, hint, retry, last] = done.events
  assert.equal(hint.text, 'hint')
  assert.equal(hint.hook, true)
  assert.ok(hint.seq < retry.callSeq && retry.callSeq < retry.seq && retry.seq < last.seq)
  assert.equal(retry.success, true)
  assert.equal(retry.error, null)
  assert.equal(last.text, 'OK')
  await rename(input.transcript_path, input.transcript_path + '.old')
  assert.equal(await done.unchanged(), false)
  assert.equal(await module.readToolTurn(input), null)
  await symlink(input.transcript_path + '.old', input.transcript_path)
  assert.equal(await module.readToolTurn(input), null)
})

test('only the latest unique, local, non-forked root with a real user can supply evidence', async (t) => {
  const { read, run, meta, context, input, prefix } = await fixture(t)
  const tools = [call('a'), run('a')]
  const other = { ...context.payload, turn_id: 'elsewhere' }
  for (const extra of [
    { thread_source: 'agent' },
    { id: 'foreign' },
    { session_id: 'foreign' },
    { source: 'subagent' },
    { cwd: tmpdir() },
    { forked_from_id: 'another' },
  ]) {
    assert.equal(
      await read(tools, [row('session_meta', { ...meta.payload, ...extra }), start, context, user]),
      null,
    )
  }
  for (const initial of [
    [meta, start, user],
    [meta, start, context, event('user_message', { message: 'not enough' })],
    [meta, event('task_started', { root_turn_id: 'parent' }), context, user],
    [
      meta,
      event('task_started', { turn_attribution: { turn_id, parent_turn_id: 'other' } }),
      context,
      user,
    ],
    [meta, start, row('turn_context', other), user],
    [meta, start, row('turn_context', { turn_id, cwd: tmpdir() }), user],
    [meta, start, context, result(user.payload.item, { thread_id: 'another' })],
    [meta, start, context, result(user.payload.item, { turn_id: 'another' })],
    [meta, start, context, result({ type: 'UserMessage', content: [{ type: 'text', text: ' ' }] })],
    [...prefix, user],
    [...prefix, start, context, user],
    [...prefix, event('user_message', { message: 'different' })],
  ])
    assert.equal(await read(tools, initial), null)
  for (const trailing of [
    event('turn_aborted'),
    row('compacted', {}),
    event('context_compacted'),
    event('task_started', other),
    meta,
    row('turn_context', other),
    event('task_complete', other),
    message('user', 'next'),
    user,
  ]) {
    assert.equal(await read([...tools, trailing]), null)
  }
  for (const diff of [
    { cwd: 'relative' },
    { session_id: '' },
    { turn_id: '' },
    { transcript_path: input.cwd },
    { transcript_path: 'relative' },
  ]) {
    assert.equal(await module.readToolTurn({ ...input, ...diff }), null)
  }
})

test('reject ambiguous, duplicate, parallel, orphaned or unfinished command records', async (t) => {
  const { read, run, input } = await fixture(t)
  for (const diff of [
    { exit_code: 1 },
    { exit_code: null },
    { status: 'unknown' },
    { status: 'failed' },
    { status: 'declined' },
    { command: ['sh', '-lc', 'cat y'] },
    { command: ['proxy', '-lc', 'cat x'] },
    { command: ['sh', '-c', 'cat x', 'more'] },
    { command: null },
    { cwd: tmpdir() },
    { cwd: 'file:///bad#url' },
    { cwd: 'relative' },
    { source: 'unified_exec_interaction' },
  ])
    assert.equal(await read([call('a'), run('a', 0, diff)]), null)
  const a = call('a'),
    b = call('b'),
    x = run('a'),
    y = run('b')
  for (const rows of [
    [a],
    [x],
    [a, y],
    [a, output('a')],
    [a, output('a'), x],
    [a, x, x],
    [a, x, a, x],
    [a, x, output('a'), output('a')],
    [a, x, output('b')],
    [a, b, x, y],
    [a, b, y, x],
    [a, x, b, complete],
    [a, x, complete, y],
    [a, x, complete, complete],
    [a, x, complete, event('turn_aborted')],
    [call('a', { workdir: tmpdir() }), x],
    [call('a', { login: false }), x],
    [call('a', { shell: '/bin/bash' }), x],
    [call('m', {}, { name: 'mcp__tool' }), a, x],
    [
      row('response_item', {
        type: 'custom_tool_call',
        name: 'exec',
        call_id: 'sample_0',
        input: 'text(await tools.exec_command({cmd:"cat x"}))',
      }),
      run('exec-inner'),
    ],
    [call('a', {}, { arguments: 'bad' }), x],
    [call('a', {}, { arguments: '{}' }), x],
    [a, result(x.payload.item, { turn_id: 'other' })],
    [a, result(x.payload.item, { thread_id: 'other' })],
    [a, run('a', 1, { aggregated_output: null })],
    [call('a', { cmd: 'x'.repeat(17000) }), x],
  ])
    assert.equal(await read(rows), null)
  assert.ok(await read([call('a', { workdir: input.cwd }), x]))
  assert.ok(
    await read([
      a,
      run('a', 0, { command: ['C:\\Program Files\\PowerShell\\7\\pwsh.exe', '-Command', 'cat x'] }),
    ]),
  )
  assert.ok(
    await read([
      call('a', { login: false }),
      run('a', 0, { command: ['powershell.exe', '-NoProfile', '-Command', 'cat x'] }),
    ]),
  )
})

test('unsupported calls block attribution without exposing arguments, output or other context', async (t) => {
  const { read, run } = await fixture(t)
  const out = await read([
    call('a'),
    run('a', 1),
    delivered,
    output('a'),
    call('m', { cmd: 'private' }, { name: 'mcp__tool' }),
    output('m'),
    call('b'),
    run('b'),
    output('b'),
    message('assistant', 'private', { phase: 'commentary' }),
    final,
    complete,
  ])
  assert.deepEqual(
    out.events.map((e) => e.type),
    ['tool', 'developer', 'other', 'tool', 'assistant'],
  )
  assert.ok(!JSON.stringify(out).includes('private'))
})

test('only single local add/update results release a path and patch digest', async (t) => {
  const { read, input } = await fixture(t)
  const file = join(input.cwd, 'src.js')
  const patch = (verb, path = 'src.js') =>
    row('response_item', {
      type: 'custom_tool_call',
      call_id: 'p',
      name: 'apply_patch',
      input: '*** Begin Patch\n*** ' + verb + ' File: ' + path + '\n+private\n*** End Patch',
    })
  const changed = (changes, status = 'completed') =>
    result({ type: 'FileChange', id: 'p', changes, status, stdout: 'private' })
  const update = { type: 'update' }
  assert.equal(await read([patch('Update'), changed({ [file]: update })]), null)
  await writeFile(file, 'private')
  for (const [verb, change, name] of [
    ['Add', { type: 'add', content: 'private' }, 'write'],
    ['Update', { type: 'update', move_path: null, unified_diff: 'private' }, 'edit'],
  ]) {
    const request = patch(verb)
    const out = await read([request, changed({ [file]: change })])
    const [tool] = out.events
    assert.equal(tool.name, name)
    assert.deepEqual(tool.args, { file_path: file })
    assert.equal(tool.success, true)
    assert.equal(
      tool.commandDigest,
      createHash('sha256').update(request.payload.input).digest('hex'),
    )
    assert.ok(!JSON.stringify(out).includes('private'))
  }
  await symlink(file, join(input.cwd, 'link.js'))
  await symlink(input.cwd, join(input.cwd, 'alias'))
  for (const rows of [
    [patch('Update'), changed({ [file]: { ...update, move_path: 'elsewhere' } })],
    [patch('Delete'), changed({ [file]: { type: 'delete' } })],
    [patch('Add'), changed({ [file]: update })],
    [patch('Update', '../src.js'), changed({ [join(input.cwd, '../src.js')]: update })],
    [patch('Update', 'elsewhere'), changed({ [file]: update })],
    [patch('Update'), changed({ [file]: update, [file + '2']: update })],
    [patch('Update'), changed({ 'src.js': update })],
    [patch('Update'), changed({ [file]: update }, 'failed')],
    [patch('Update'), changed({ [file]: update }, 'declined')],
    [patch('Update', 'link.js'), changed({ [join(input.cwd, 'link.js')]: update })],
    [patch('Update', 'alias/src.js'), changed({ [join(input.cwd, 'alias/src.js')]: update })],
  ])
    assert.equal(await read(rows), null)
  const before = await read([patch('Update'), changed({ [file]: update })])
  await rename(file, file + '.bak')
  await symlink(file + '.bak', file)
  assert.equal(await before.unchanged(), false)
})

test('bounded snapshots reject partial, corrupt or oversize roots and retain absolute byte offsets', async (t) => {
  const { read, run, prefix } = await fixture(t)
  const rows = [call('a'), run('a')]
  for (const tail of ['{}', '{bad}\n', 'null\n', '\n'])
    assert.equal(await read(rows, prefix, tail), null)
  const large = row('response_item', { type: 'reasoning', text: 'x'.repeat(8 * 1024 * 1024) })
  assert.equal(await read([large, ...rows]), null)
  const old = [prefix[0], large]
  const current = await read(rows, [...old, ...prefix.slice(1)])
  assert.equal(current.seq, Buffer.byteLength(jsonl(old)))
})

test('an Astra tool catalogue before the user message is setup, not an intervening call', async (t) => {
  const { read, run, prefix } = await fixture(t)
  const listing = row('response_item', {
    type: 'additional_tools',
    role: 'developer',
    tools: [{ name: 'exec_command' }],
  })
  const initial = [...prefix.slice(0, -1), listing, user]
  const tools = [call('a'), run('a', 1)]
  assert.deepEqual(
    (await read(tools, initial)).events.map((e) => e.type),
    ['tool'],
  )
  assert.deepEqual(
    (await read([listing, ...tools])).events.map((e) => e.type),
    ['other', 'tool'],
  )
})

test('a speculative retry sampled before the developer message cannot earn recovery', async (t) => {
  const { read, run } = await fixture(t)
  const rows = [
    call('a'),
    run('a', 1),
    { ...delivered, metadata: { history_sequence: 10 } },
    output('a'),
  ]
  const next = { ...call('b'), metadata: { sampled_through_sequence: 9 } }
  assert.equal(await read([...rows, next, run('b')]), null)
  next.metadata.sampled_through_sequence = 10
  assert.ok(await read([...rows, next, run('b')]))
  assert.equal(
    await read([...rows, next, run('b'), message('assistant', 'failed'), complete]),
    null,
  )
})

test('code mode verifies one nested command from the host and never trusts JavaScript text', async (t) => {
  const { read, run } = await fixture(t)
  const parent = row('response_item', {
    type: 'custom_tool_call',
    name: 'exec',
    call_id: 'outer',
    input: 'text(await tools.exec_command({cmd:"untrusted script text"}))',
  })
  const id = 'exec-ef6dc497-026f-4f7a-8f1a-a0bace229d9e'
  const inner = run(id, 1)
  const echo = row('response_item', {
    type: 'custom_tool_call_output',
    call_id: 'outer',
    output: 'untrusted echo',
  })
  const live = await read([parent, inner])
  const namespaced = (namespace) => ({ ...parent, payload: { ...parent.payload, namespace } })
  const astra = await read([namespaced('functions'), inner])
  assert.deepEqual(
    astra?.events.map((e) => e.callId),
    [id],
  )
  assert.equal(await read([namespaced('mcp__other'), inner]), null)
  assert.equal(live.completed, false)
  assert.equal(live.events.length, 1)
  const [event] = live.events
  assert.equal(event.nested, true)
  assert.equal(event.callId, id)
  assert.ok(event.callSeq < event.seq)
  assert.deepEqual(event.args, { cmd: 'cat x', shell: '/bin/sh', login: true })
  assert.equal(event.error, 'identical')
  assert.equal(event.success, false)
  const done = await read([parent, inner, delivered, echo, final, complete])
  assert.equal(done.completed, true)
  assert.deepEqual(
    done.events.map((e) => e.type),
    ['tool', 'developer', 'assistant'],
  )
  assert.ok(!JSON.stringify(done).includes('untrusted'))
  const extra = run('exec-b3e0b490-86e6-4b04-bb9c-149a78cafa15')
  const later = [echo, call('later'), run('later', 1)]
  assert.equal(await read([parent, inner, inner, ...later]), null)
  const mixed = await read([parent, inner, extra, ...later])
  assert.deepEqual(
    mixed?.events.map((e) => e.type),
    ['other', 'tool'],
  )
  assert.equal(mixed.events[0].barrier, true)
  for (const rows of [
    [parent, inner, inner],
    [parent, inner, run('exec-b3e0b490-86e6-4b04-bb9c-149a78cafa15')],
    [parent, inner, complete],
    [parent, echo, inner],
    [parent, run(id, 0, { source: 'interaction' })],
    [parent, run(id, 0, { cwd: tmpdir() })],
    [parent, run(id, 0, { status: 'failed' })],
    [parent, run(id, 0, { command: ['runner', 'sh', '-lc', 'foo'] })],
    [parent, result({ type: 'FileChange', id, status: 'completed', changes: {} })],
  ])
    assert.equal(await read(rows), null)
})

test('no observation, foreign attribution or directory replacement invalidates a live snapshot', async (t) => {
  const { input, read, run, prefix } = await fixture(t)
  const records = [call('a'), run('a', 1)]
  assert.equal(await read([]), null)
  assert.equal(
    await read(records, [
      prefix[0],
      event('task_started', { turn_id: 'earlier' }),
      ...prefix.slice(1),
    ]),
    null,
  )
  assert.ok(
    await read(records, [
      prefix[0],
      event('task_started', { turn_id: 'earlier' }),
      event('task_complete', { turn_id: 'earlier' }),
      ...prefix.slice(1),
    ]),
  )
  assert.equal(await read([...records, event('task_complete', { status: 'failed' })]), null)
  assert.equal(await read([...records, final, delivered, complete]), null)
  assert.equal(
    await read([...records, final, event('task_complete', { error: 'interrupted' })]),
    null,
  )
  const plain = await read([...records, message('developer', 'hint')])
  assert.equal(plain.events.at(-1).hook, undefined)
  const old = input.cwd + '-old'
  await rename(input.cwd, old)
  await mkdir(input.cwd)
  assert.equal(await plain.unchanged(), false)
})

test('a copied user message must agree with the real UserMessage, ignoring pre-context setup', async (t) => {
  const { read, run, meta, context } = await fixture(t)
  const initial = [meta, start, message('user', 'environment'), context]
  const tools = [call('a'), run('a')]
  const copy = message('user', '不要查记忆，检查文件')
  assert.equal(await read(tools, [...initial, message('user', 'different request'), user]), null)
  assert.equal(await read(tools, [...initial, copy, copy, user]), null)
  assert.ok(await read(tools, [...initial, copy, user]))
})
