import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { randomUUID } from 'node:crypto'
import {
  appendFileSync,
  readFileSync,
  realpathSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { callMemoryTool, openMemory } from '../codex/server.mjs'
import { updateMemoryPolicy } from '../lib/context-policy.js'
import { resolveDataRoot } from '../lib/paths.js'
import {
  createDirectoryLink,
  registerTreeCleanup,
  skipWithoutDirectorySymlink,
} from './platform-capabilities.js'

const server = fileURLToPath(new URL('../codex/server.mjs', import.meta.url))
const note = {
  type: 'decision',
  status: 'accepted',
  title: 'Atlas',
  body: 'PRIVATE_ATLAS_SENTINEL',
}
const proactiveNote = {
  ...note,
  title: 'Any releases need tests',
  body: 'Run the checks before releasing.',
  assertion: 'stated',
  idempotencyKey: 'agent:v1:scoped-veto',
}
const roots = (...paths) => ({ roots: paths.map((p) => ({ uri: pathToFileURL(p).href })) })

async function world(t, { seed = true, enabled = true } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'mcp-roots-'))
  const cleanup = registerTreeCleanup(t, home)
  const vault = join(home, 'vault')
  const dshHome = join(home, 'dsh')
  const hub = join(home, 'hub')
  const child = join(hub, 'child')
  const peer = join(home, 'peer')
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    DSH_HOME: dshHome,
    CODEX_HOME: join(home, 'codex'),
    OBSIDIAN_MEM_VAULT: vault,
  }
  delete env.OBSIDIAN_MEM_CWD
  mkdirSync(vault)
  for (const cwd of [hub, child, peer]) {
    mkdirSync(cwd)
    execFileSync('git', ['init', '-q'], { cwd, env })
  }
  let path
  if (seed) {
    const memory = openMemory({ cwd: child, vaultPath: vault, home, dshHome })
    try {
      path = (await callMemoryTool(memory, 'mem_write', note)).path
    } finally {
      await memory.services.close()
    }
  }
  const policy = { dataRoot: resolveDataRoot(dshHome), vaultRoot: vault, home }
  if (enabled) await updateMemoryPolicy({ ...policy, action: 'enable' })
  return { home, hub, child, peer, vault, path, env, cleanup, policy }
}

async function connect(
  f,
  { cwd = f.child, fixed, declared = true, afterRead, entry = server, clientInfo } = {},
) {
  const env = { ...f.env }
  if (fixed !== undefined) env.OBSIDIAN_MEM_CWD = fixed
  const command = afterRead
    ? [
        '--input-type=module',
        '-e',
        `
      import { serve, openMemory } from '${pathToFileURL(server).href}'
      import { updateMemoryPolicy } from '${new URL('../lib/context-policy.js', import.meta.url).href}'
      await serve({open(options) {
        const m=openMemory(options)
        m.flushActivity=async()=>{${afterRead}}
        return m
      }})
    `,
      ]
    : [entry]
  const child = spawn(process.execPath, command, {
    cwd,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
    timeout: 60000,
  })
  const closed = once(child, 'close')
  const close = async () => {
    if (!child.stdin.writableEnded) child.stdin.end()
    await closed
  }
  f.cleanup(close)
  let logs = ''
  child.stderr.on('data', (bytes) => {
    logs += bytes
  })
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  const send = (message) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n')
  const next = async () => {
    const line = await lines.next()
    assert.equal(line.done, false, logs)
    return JSON.parse(line.value)
  }
  let callId = 100
  const call = async (name, args = {}, meta) => {
    const id = ++callId
    send({ id, method: 'tools/call', params: { name, arguments: args, _meta: meta } })
    const answer = await next()
    assert.equal(answer.id, id, JSON.stringify(answer))
    return answer.result
  }
  const changed = () => send({ method: 'notifications/roots/list_changed' })
  const respond = async (result, refresh = false) => {
    if (refresh) changed()
    const ask = await next()
    assert.equal(ask.method, 'roots/list')
    if (result !== undefined) send({ id: ask.id, result })
    return ask.id
  }
  send({
    id: callId,
    method: 'initialize',
    params: { clientInfo, capabilities: declared ? { roots: { listChanged: true } } : {} },
  })
  assert.equal((await next()).id, callId)
  send({ method: 'notifications/initialized' })
  return { call, respond, changed, send, next, close }
}

function value(result) {
  assert.equal(result.isError, undefined, result.content[0].text)
  return JSON.parse(result.content[0].text)
}

async function unbound(client, reason) {
  const brief = value(await client.call('mem_brief'))
  assert.equal(brief.status, 'unbound', JSON.stringify(brief))
  assert.equal(brief.reason, reason)
  assert.doesNotMatch(JSON.stringify(brief), /PRIVATE_ATLAS_SENTINEL|Projects\//u)
}

async function findsAtlas(client, path) {
  const result = value(await client.call('mem_search', { query: 'Atlas' }))
  assert.equal(result.hits[0]?.path, path, JSON.stringify(result))
}

test('legacy root order remains in effect until the vault policy changes', async (t) => {
  const f = await world(t, { enabled: false })
  const client = await connect(f)
  await client.respond(roots(f.child, f.hub))
  await findsAtlas(client, f.path)
  await updateMemoryPolicy({ ...f.policy, action: 'enable' })
  await unbound(client, 'ambiguous')
  await updateMemoryPolicy({ ...f.policy, action: 'disable' })
  await findsAtlas(client, f.path)
})

test('multi-root writes never auto-bind the first repository', async (t) => {
  const f = await world(t, { seed: false })
  const client = await connect(f)
  await client.respond(roots(f.hub, f.child))
  const result = await client.call('mem_write', note)
  assert.equal(result.isError, true, result.content[0].text)
  assert.deepEqual(readdirSync(f.vault), [])
  for (const root of [f.hub, f.child]) assert.equal(existsSync(join(root, '.obsidian-mem')), false)
})

test('an initializing host gets one fresh roots request before the first tool, with no tool replay', async (t) => {
  const f = await world(t)
  const client = await connect(f, { cwd: f.peer })
  const first = await client.respond(undefined)
  client.send({ id: first, error: { code: -32002, message: 'Server not initialized' } })
  client.send({
    id: 108,
    method: 'tools/call',
    params: { name: 'mem_search', arguments: { query: note.title } },
  })
  const retry = await client.next()
  assert.equal(retry.method, 'roots/list')
  assert.notEqual(retry.id, first)
  client.send({ id: first, result: roots(f.peer) })
  client.send({ id: retry.id, result: roots(f.child) })
  const res = await client.next()
  assert.equal(res.id, 108)
  assert.equal(value(res.result).hits[0].path, f.path)
  await findsAtlas(client, f.path)
})

test('a repeated handshake failure never falls back to the launch directory', async (t) => {
  const f = await world(t)
  const client = await connect(f)
  const error = { code: -32002, message: 'Not ready' }
  client.send({ id: await client.respond(undefined), error })
  client.send({ id: 108, method: 'tools/call', params: { name: 'mem_brief', arguments: {} } })
  const request = await client.next()
  assert.equal(request.method, 'roots/list')
  client.send({ id: request.id, error })
  const reply = await client.next()
  assert.equal(value(reply.result).reason, 'roots-unavailable')
  await client.respond(roots(f.child), true)
  await findsAtlas(client, f.path)
})

test('a policy change during the last activity flush prevents stale data leaving MCP', async (t) => {
  const f = await world(t)
  await updateMemoryPolicy({ ...f.policy, action: 'enable-history', confirmHistory: true })
  const client = await connect(f, {
    afterRead: "await updateMemoryPolicy({vaultRoot:m.config.vaultPath,action:'disable-history'})",
  })
  await client.respond(roots(f.peer))
  const returned = await client.call('mem_search', { query: 'Atlas', scope: 'all' })
  assert.doesNotMatch(JSON.stringify(returned), /PRIVATE_ATLAS_SENTINEL|Projects\//u)
  assert.equal(returned.isError, true)
  assert.match(returned.content[0].text, /changed|policy/i)
})

test('a root notification invalidates a tool waiting for the previous root reply', async (t) => {
  const f = await world(t, { seed: false })
  const client = await connect(f)
  const id = await client.respond()
  const pending = client.call('mem_write', note)
  client.changed()
  client.send({ id, result: roots(f.child) })
  const result = await pending
  assert.equal(result.isError, true, result.content[0].text)
  assert.match(result.content[0].text, /roots-changed/u)
  assert.deepEqual(readdirSync(f.vault), [])
  await client.respond(roots(f.child, f.peer))
  await unbound(client, 'ambiguous')
})

test('neither root order nor a previous selection grants access to a project', async (t) => {
  const f = await world(t)
  const client = await connect(f)
  await client.respond(roots(f.child))
  await findsAtlas(client, f.path)
  for (const set of [
    [f.hub, f.child],
    [f.child, f.hub],
    [f.peer, f.child],
  ]) {
    await client.respond(roots(...set), true)
    await unbound(client, 'ambiguous')
    for (const [name, args] of [
      ['mem_search', { query: 'Atlas', scope: 'all' }],
      ['mem_read', { path: f.path }],
      ['mem_write', { ...note, cwd: f.child, generation: 1 }],
      ['mem_log', { text: 'not a valid target' }],
      ['mem_admin', { action: 'bind', mode: 'local' }],
      ['mem_admin', { action: 'projects' }],
    ]) {
      const result = await client.call(name, args)
      assert.equal(result.isError, true, name)
      assert.match(result.content[0].text, /ambiguous/u)
      assert.doesNotMatch(result.content[0].text, /PRIVATE_ATLAS_SENTINEL|Projects\//u)
    }
  }
  await client.respond(roots(f.child), true)
  await findsAtlas(client, f.path)
})

test('empty, invalid and late roots cannot restore the previous project or the process cwd', async (t) => {
  const f = await world(t)
  const client = await connect(f)
  await client.respond(roots(f.child))
  await findsAtlas(client, f.path)
  const file = join(f.home, 'file')
  writeFileSync(file, '')
  for (const [result, reason] of [
    [roots(), 'roots-empty'],
    [{}, 'roots-invalid'],
    [{ roots: [{ uri: pathToFileURL(f.child).href + '\n' }] }, 'roots-invalid'],
    [{ roots: [{ uri: pathToFileURL(f.child).href + '?focus=other' }] }, 'roots-invalid'],
    [{ roots: [...roots(f.child).roots, { uri: 'https://example.org' }] }, 'roots-invalid'],
    [roots(f.child, file), 'roots-invalid'],
    [roots(join(f.home, 'missing')), 'roots-invalid'],
    [roots(f.vault), 'vault'],
  ]) {
    await client.respond(result, true)
    await unbound(client, reason)
    assert.equal((await client.call('mem_write', note)).isError, true)
  }
  const denied = await client.respond(undefined, true)
  client.send({ id: denied, error: { code: -32601, message: 'not available' } })
  await unbound(client, 'roots-unavailable')
  const id = await client.respond(undefined, true)
  await unbound(client, 'roots-timeout')
  client.send({ id, result: roots(f.child) })
  await unbound(client, 'roots-timeout')
})

test(
  'a missing root becoming a link is not fresh workspace evidence',
  { skip: skipWithoutDirectorySymlink() },
  async (t) => {
    const f = await world(t)
    const client = await connect(f)
    const missing = join(f.home, 'gone')
    await client.respond(roots(missing))
    await unbound(client, 'roots-invalid')
    await createDirectoryLink(f.child, missing)
    await unbound(client, 'roots-invalid')
    await client.respond(roots(missing), true)
    await findsAtlas(client, f.path)
  },
)

test('a replaced vault cannot turn an invalid policy into a legacy first-root write', async (t) => {
  const f = await world(t, { seed: false })
  const client = await connect(f)
  await client.respond(roots(f.hub, f.child))
  renameSync(f.vault, join(f.home, 'old-vault'))
  mkdirSync(f.vault)
  await unbound(client, 'policy-unavailable')
  assert.equal((await client.call('mem_write', note)).isError, true)
  assert.deepEqual(readdirSync(f.vault), [])
})

test('a directory replaced at the same path requires fresh host evidence', async (t) => {
  const f = await world(t)
  const client = await connect(f, { cwd: f.peer })
  await client.respond(roots(f.child))
  await findsAtlas(client, f.path)
  renameSync(f.child, join(f.home, 'moved'))
  mkdirSync(f.child)
  await unbound(client, 'roots-invalid')
  assert.equal((await client.call('mem_write', note)).isError, true)
  assert.deepEqual(readdirSync(f.child), [])
})

test(
  'duplicate roots and directory aliases resolve to a single workspace',
  { skip: skipWithoutDirectorySymlink() },
  async (t) => {
    const f = await world(t)
    const alias = join(f.home, '别名')
    await createDirectoryLink(f.child, alias)
    const client = await connect(f)
    await client.respond(roots(alias, f.child, f.child))
    await findsAtlas(client, f.path)
    renameSync(alias, join(f.home, 'old-alias'))
    await createDirectoryLink(f.peer, alias)
    await unbound(client, 'ambiguous')
  },
)

test('a fixed directory takes precedence, even when unavailable', async (t) => {
  const f = await world(t)
  const valid = await connect(f, { fixed: f.child, cwd: f.peer })
  valid.changed()
  await findsAtlas(valid, f.path)
  const gone = await connect(f, { fixed: join(f.home, 'absent') })
  await unbound(gone, 'cwd-missing')
  assert.equal((await gone.call('mem_read', { path: f.path })).isError, true)
})

test('a client without roots can use a real project, never the plugin or an unverified cwd', async (t) => {
  const f = await world(t)
  const valid = await connect(f, { declared: false })
  await findsAtlas(valid, f.path)
  const plugin = join(f.env.CODEX_HOME, 'plugins', 'cache', 'dsh-obsidian-mem')
  mkdirSync(plugin, { recursive: true })
  execFileSync('git', ['init', '-q'], { cwd: plugin, env: f.env })
  for (const cwd of [plugin, f.home]) {
    const client = await connect(f, { cwd, declared: false })
    await unbound(client, 'cwd-unverified')
    assert.equal((await client.call('mem_read', { path: f.path })).isError, true)
  }
})

test('a lossy URI cannot silently collapse two raw roots into one write target', async (t) => {
  const f = await world(t)
  const client = await connect(f)
  const uri = pathToFileURL(f.child).href
  for (const [i, invalid] of [
    uri.replace(/\/child$/u, '\\child'),
    uri.replace(/\/child$/u, '/missing/%2e./child'),
    uri + '/../child',
  ].entries()) {
    await client.respond({ roots: [{ uri }, { uri: invalid }] }, i > 0)
    await unbound(client, 'roots-invalid')
    assert.equal((await client.call('mem_write', note)).isError, true)
  }
})

test(
  'a missing fixed workspace stays unavailable until the host restarts',
  { skip: skipWithoutDirectorySymlink() },
  async (t) => {
    const f = await world(t)
    const fixed = join(f.home, 'missing-fixed')
    const client = await connect(f, { fixed })
    await unbound(client, 'cwd-missing')
    await createDirectoryLink(f.child, fixed)
    await unbound(client, 'cwd-missing')
    assert.equal((await client.call('mem_write', note)).isError, true)
    const restarted = await connect(f, { fixed })
    await findsAtlas(restarted, f.path)
  },
)

test(
  'an older vault alias works until the local policy store exists',
  { skip: skipWithoutDirectorySymlink() },
  async (t) => {
    const f = await world(t, { enabled: false })
    const alias = join(f.home, 'alias')
    await createDirectoryLink(f.vault, alias)
    f.env.OBSIDIAN_MEM_VAULT = alias
    const client = await connect(f)
    await client.respond(roots(f.child))
    await findsAtlas(client, f.path)
    await updateMemoryPolicy({ ...f.policy, action: 'enable' })
    await unbound(client, 'policy-unavailable')
  },
)

test('a running MCP client never silently downgrades after losing its settings store', async (t) => {
  const f = await world(t)
  const client = await connect(f)
  await client.respond(roots(f.child, f.peer))
  await unbound(client, 'ambiguous')
  renameSync(f.env.DSH_HOME, join(f.home, 'backup'))
  mkdirSync(f.env.DSH_HOME)
  await unbound(client, 'policy-unavailable')
})

test('an already committed write reports its outcome if the final read check changes', async (t) => {
  const f = await world(t)
  await updateMemoryPolicy({ ...f.policy, action: 'enable-history', confirmHistory: true })
  const client = await connect(f, {
    afterRead: "await updateMemoryPolicy({vaultRoot:m.config.vaultPath,action:'disable-history'})",
  })
  await client.respond(roots(f.child))
  const outcome = await client.call('mem_write', {
    type: 'gotcha',
    title: 'Private filename',
    body: 'PRIVATE_ATLAS_SENTINEL',
  })
  assert.equal(outcome.isError, true)
  assert.match(outcome.content[0].text, /committed.*do not retry/iu)
  assert.doesNotMatch(
    JSON.stringify(outcome),
    /PRIVATE_ATLAS_SENTINEL|Private filename|Projects\//u,
  )
  assert.equal(
    readdirSync(f.vault, { recursive: true }).filter((p) => p.endsWith('Private filename.md'))
      .length,
    1,
  )
})

test('Antigravity uses the same single workspace rule and never accepts a different app target', async (t) => {
  const f = await world(t)
  const client = await connect(f, {
    entry: fileURLToPath(new URL('../antigravity/server.mjs', import.meta.url)),
  })
  await client.respond(roots(f.child, f.peer))
  await unbound(client, 'ambiguous')
  const result = await client.call('mem_write', note)
  assert.equal(result.isError, true)
  await client.respond(roots(f.child), true)
  await findsAtlas(client, f.path)
  const read = await client.call('mem_app_rpc', { action: 'settings', payload: { action: 'read' } })
  assert.equal(read.structuredContent.ok, true)
  assert.equal(read.structuredContent.value.writable, false)
  assert.equal(read.structuredContent.value.reason, 'workspace-read-only')
  const edit = await client.call('mem_app_rpc', {
    action: 'settings',
    payload: { action: 'status' },
  })
  assert.equal(edit.isError, true)
  const chosen = await client.call('mem_app_rpc', {
    action: 'read_note',
    cwd: f.peer,
    payload: { path: f.path },
  })
  assert.equal(chosen.isError, true)
  assert.doesNotMatch(JSON.stringify(chosen), /PRIVATE_ATLAS_SENTINEL/u)
})

test('a successful legacy settings save can acknowledge its own change without weakening reads', async (t) => {
  const { workspaceDispatcher } = await import('../adapters/context-mcp.mjs')
  const f = await world(t, { seed: false, enabled: false })
  let revision = 0
  const dispatch = workspaceDispatcher({
    fixed: f.child,
    close: async () => {},
    settings: async () => ({ raw: String(revision), location: f.policy }),
    invoke: async () => {
      revision++
      return {
        raw: true,
        value: { structuredContent: { ok: true, value: { attempt: 'applied-one' } } },
      }
    },
  })
  const input = {
    name: 'mem_app_rpc',
    args: { action: 'settings', payload: { action: 'save' } },
    rootsSignal: new AbortController().signal,
    abortSignal: new AbortController().signal,
    awaitRootList: async () => null,
  }
  assert.equal((await dispatch(input)).value.structuredContent.value.attempt, 'applied-one')
  for (const action of ['read', 'status'])
    await assert.rejects(
      () => dispatch({ ...input, args: { action: 'settings', payload: { action } } }),
      { code: 'policy-changed' },
    )
  await assert.rejects(() => dispatch({ ...input, name: 'mem_read' }), { code: 'policy-changed' })
  await updateMemoryPolicy({ ...f.policy, action: 'enable' })
  await assert.rejects(() => dispatch(input), { code: 'policy-changed' })
})

const nativeClient = { name: 'codex-mcp-client', title: 'Codex', version: '0.177.4' }
function submit(
  f,
  cwd,
  session = randomUUID(),
  prompt = 'Check my previous task',
  turn = randomUUID(),
) {
  const input = {
    hook_event_name: 'UserPromptSubmit',
    cwd,
    session_id: session,
    turn_id: turn,
    prompt,
  }
  const raw = execFileSync(process.execPath, [join(server, '..', 'prompt-submit.mjs')], {
    cwd: f.home,
    env: { ...f.env, OBSIDIAN_MEM_RECALL_MODE: 'autonomous' },
    input: JSON.stringify(input),
    encoding: 'utf8',
  })
  assert.deepEqual(JSON.parse(raw), { continue: true })
  return {
    threadId: session,
    sessionId: session,
    'x-codex-turn-metadata': { session_id: session, thread_id: session, turn_id: turn },
  }
}

test('the actual Codex turn can verify a plain launch directory without roots or a new pointer', async (t) => {
  const f = await world(t, { seed: false })
  const work = join(f.home, 'lab', 'plain')
  mkdirSync(work, { recursive: true })
  const meta = submit(f, work)
  const client = await connect(f, { cwd: work, declared: false, clientInfo: nativeClient })
  const result = value(await client.call('mem_write', note, meta))
  assert.match(result.path, /^Library\/Notes\//u)
  assert.deepEqual(readdirSync(work), [])
  assert.equal(
    value(await client.call('mem_search', { query: note.title }, meta)).hits[0].id,
    result.id,
  )
  const dir = join(f.policy.dataRoot, 'codex-turns')
  const files = readdirSync(dir)
  assert.equal(files.length, 1)
  const witness = readFileSync(join(dir, files[0]), 'utf8')
  for (const part of [
    work,
    f.vault,
    'Check my previous task',
    meta.threadId,
    meta['x-codex-turn-metadata'].turn_id,
  ]) {
    assert.equal((witness + files[0]).includes(part), false)
  }
  const spoof = await client.call('mem_read', { _meta: meta, path: result.path })
  assert.equal(spoof.isError, true)
})

test('turn and session both match a host-selected root, regardless of its position', async (t) => {
  const f = await world(t)
  const client = await connect(f, { cwd: f.peer, clientInfo: nativeClient })
  await client.respond(roots(f.hub, f.child, f.peer))
  const one = submit(f, f.child)
  const get = async (meta) => value(await client.call('mem_brief', {}, meta))
  assert.match((await get(one)).text, /Atlas/)
  const peer = submit(f, f.peer)
  const { result } = value(await client.call('mem_admin', { action: 'bind', mode: 'show' }, peer))
  assert.equal(result.resolution.kind, 'new-project')
  assert.match((await get(one)).text, /Atlas/)
  const second = submit(f, f.peer, one.sessionId)
  assert.equal((await get(one)).reason, 'turn-mismatch')
  assert.equal((await get({ ...one, threadId: peer.threadId })).reason, 'turn-mismatch')
  assert.doesNotMatch(JSON.stringify(await get(second)), /Atlas/)
  await client.respond(roots(f.peer, f.child, f.hub), true)
  assert.doesNotMatch(JSON.stringify(await get(second)), /Atlas/)
  const mismatch = await connect(f, { fixed: f.child, clientInfo: nativeClient })
  assert.equal(value(await mismatch.call('mem_brief', {}, second)).reason, 'turn-mismatch')
  assert.equal((await mismatch.call('mem_write', note, second)).isError, true)
})

test('a turn witness cannot nominate an unrelated workspace or survive a directory replacement', async (t) => {
  const f = await world(t, { seed: false })
  const work = join(f.home, 'outline')
  mkdirSync(work)
  const meta = submit(f, work)
  const client = await connect(f, { cwd: f.child, clientInfo: nativeClient })
  await client.respond(roots(f.child))
  assert.equal(value(await client.call('mem_brief', {}, meta)).reason, 'turn-mismatch')
  const other = await connect(f, { cwd: work, declared: false, clientInfo: { name: 'other' } })
  assert.equal(value(await other.call('mem_brief', {}, meta)).reason, 'cwd-unverified')
  // Windows holds a process's working directory until it exits.
  await other.close()
  renameSync(work, work + '-old')
  mkdirSync(work)
  const replacement = await connect(f, { cwd: work, declared: false, clientInfo: nativeClient })
  assert.equal(value(await replacement.call('mem_brief', {}, meta)).reason, 'turn-mismatch')
  assert.equal((await replacement.call('mem_write', note, meta)).isError, true)
  assert.deepEqual(readdirSync(work), [])
})

test('legacy mode and an explicit no-recall turn leave no Codex workspace witness', async (t) => {
  const f = await world(t, { enabled: false, seed: false })
  submit(f, f.child)
  await updateMemoryPolicy({ ...f.policy, action: 'enable' })
  submit(f, f.child, randomUUID(), '不要查询记忆。')
  assert.equal(existsSync(join(f.policy.dataRoot, 'codex-turns')), false)
})

test('a child launch corroborated by the current turn can refine a containing host root', async (t) => {
  const f = await world(t)
  const parent = await connect(f, { cwd: f.child, clientInfo: nativeClient })
  const turn = submit(f, f.child)
  await parent.respond(roots(f.hub))
  assert.match(value(await parent.call('mem_brief', {}, turn)).text, /Atlas/)
  await parent.respond(roots(f.peer), true)
  assert.equal(value(await parent.call('mem_brief', {}, turn)).reason, 'turn-mismatch')
})

test('a later turn can verify the original plain workspace after an unverified early lookup', async (t) => {
  const f = await world(t, { seed: false })
  const cwd = join(f.home, 'non-git')
  mkdirSync(cwd)
  const client = await connect(f, { cwd, declared: false, clientInfo: nativeClient })
  await unbound(client, 'cwd-unverified')
  const turn = submit(f, cwd)
  assert.equal(
    value(await client.call('mem_admin', { action: 'bind' }, turn)).result.resolution.kind,
    'personal',
  )
})

test('launching inside the installed Codex cache cannot use a prompt as workspace proof', async (t) => {
  const f = await world(t, { seed: false })
  const cwd = join(f.env.CODEX_HOME, 'plugins', 'cache', 'package')
  mkdirSync(cwd, { recursive: true })
  const client = await connect(f, { cwd, declared: false, clientInfo: nativeClient })
  const turn = submit(f, cwd)
  assert.equal(value(await client.call('mem_brief', {}, turn)).reason, 'cwd-unverified')
})

test('a replacement prompt before tool delivery withholds the old area including a read receipt', async (t) => {
  const f = await world(t)
  const turn = submit(f, f.child)
  const client = await connect(f, {
    cwd: f.child,
    declared: false,
    clientInfo: nativeClient,
    afterRead:
      "const fs=await import('node:fs/promises');const dir=m.dataRoot+'/codex-turns/';await fs.writeFile(dir+(await fs.readdir(dir))[0],'{}')",
  })
  const result = await client.call('mem_read', { path: f.path }, turn)
  assert.equal(result.isError, true)
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_ATLAS_SENTINEL/u)
})

test('uncertain roots can be resolved by later turn evidence only if the directory set is unchanged', async (t) => {
  const f = await world(t)
  // Keep the same server and root evidence alive while replacing the child.
  const client = await connect(f, { cwd: f.hub, clientInfo: nativeClient })
  await client.respond(roots(f.hub, f.child))
  await unbound(client, 'ambiguous')
  const choice = submit(f, f.child)
  assert.match(value(await client.call('mem_brief', {}, choice)).text, /Atlas/)
  await unbound(client, 'ambiguous')
  renameSync(f.child, f.child + '-old')
  mkdirSync(f.child)
  const next = submit(f, f.child, choice.sessionId)
  assert.equal(value(await client.call('mem_brief', {}, next)).reason, 'roots-invalid')
  assert.equal((await client.call('mem_write', note, next)).isError, true)
})

// Codex Desktop sometimes resumes a turn without re-running a changed prompt
// hook. Its native turn context is independent of any arguments to mem_*.
function desktopId(time = Date.now()) {
  const hex = time.toString(16).padStart(12, '0')
  return hex.slice(0, 8) + '-' + hex.slice(8) + '-7' + randomUUID().slice(15)
}

function desktopSession(f, cwd, { session = desktopId(), segment, createdAt } = {}) {
  const start = new Date(
    createdAt ?? Number.parseInt((segment ?? session).replaceAll('-', '').slice(0, 12), 16),
  )
  const date = new Date(+start - start.getTimezoneOffset() * 60000).toISOString().slice(0, 19)
  const dir = join(f.env.CODEX_HOME, 'sessions', ...date.slice(0, 10).split('-'))
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const suffix = segment ? '_' + segment : ''
  const path = join(dir, 'rollout-' + date.replaceAll(':', '-') + '-' + session + suffix + '.jsonl')
  const records = []
  const append = (type, payload) => {
    records.push(
      JSON.stringify({
        timestamp: new Date().toISOString(),
        ordinal: records.length,
        type,
        payload,
      }),
    )
    writeFileSync(path, records.join('\n') + '\n', { mode: 0o600 })
  }
  append('session_meta', {
    id: session,
    source: 'vscode',
    originator: 'Codex Desktop',
    thread_source: 'user',
    cwd,
  })
  const next = (where = cwd, turn = desktopId()) => {
    const facts = { turn_id: turn, root_turn_id: turn }
    append('event_msg', { type: 'task_started', ...facts })
    append('turn_context', { ...facts, cwd: where, disabled_plugin_ids: [] })
    append('response_item', { type: 'message', content: [{ text: 'PRIVATE_PROMPT_SENTINEL' }] })
    return {
      threadId: session,
      sessionId: session,
      'x-codex-turn-metadata': { thread_id: session, session_id: session, turn_id: turn },
    }
  }
  return { session, next, append, path }
}

test('Desktop resume verifies the active segment even after a cached launch refusal', async (t) => {
  const f = await world(t, { seed: false })
  const cwd = join(f.home, 'plain')
  mkdirSync(cwd)
  const client = await connect(f, { cwd, declared: false, clientInfo: nativeClient })
  await unbound(client, 'cwd-unverified')
  const first = desktopSession(f, cwd, { session: desktopId(Date.now() - 10000) })
  const old = first.next()
  first.append('event_msg', { type: 'turn_aborted', turn_id: old['x-codex-turn-metadata'].turn_id })
  const live = desktopSession(f, cwd, { session: first.session, segment: desktopId() })
  const next = live.next()
  const search = (meta) => client.call('mem_search', { query: 'Atlas' }, meta)
  assert.deepEqual(value(await search(next)).hits, [])
  assert.equal(
    value(await client.call('mem_admin', { action: 'bind' }, next)).result.resolution.kind,
    'personal',
  )
  assert.equal((await search(old)).isError, true)
  assert.equal((await client.call('mem_write', note, next)).isError, true)
  assert.equal(
    (await client.call('mem_log', { text: 'Not verified for writes' }, next)).isError,
    true,
  )
  live.append('event_msg', {
    type: 'task_complete',
    turn_id: next['x-codex-turn-metadata'].turn_id,
  })
  assert.equal((await search(next)).isError, true)
  assert.deepEqual(readdirSync(cwd), [])
})

test('Desktop resume verifies an earlier hook digest across days only in the same workspace', async (t) => {
  const f = await world(t)
  const first = desktopSession(f, f.child, { session: desktopId(Date.now() - 3 * 86400000) })
  const old = submit(f, f.child, first.session)
  const turn = old['x-codex-turn-metadata'].turn_id
  first.next(f.child, turn)
  first.append('event_msg', { type: 'task_complete', turn_id: turn })
  const live = desktopSession(f, f.child, { session: first.session, segment: desktopId() })
  const meta = live.next()
  const client = await connect(f, { cwd: f.child, declared: false, clientInfo: nativeClient })
  const read = () => client.call('mem_read', { path: f.path }, meta)
  assert.match(value(await read()).body, /PRIVATE_ATLAS_SENTINEL/u)
  assert.equal((await client.call('mem_write', note, meta)).isError, true)
  const fixed = await connect(f, { fixed: f.child, clientInfo: nativeClient })
  assert.ok(value(await fixed.call('mem_write', { ...note, title: 'Verified exit' }, meta)).id)
  submit(f, f.peer, first.session)
  assert.equal((await read()).isError, true)
})

test('Desktop resume never falls back from a conflicting newer segment to an old open turn', async (t) => {
  const f = await world(t, { seed: false })
  const cwd = join(f.home, 'working')
  mkdirSync(cwd)
  const client = await connect(f, { cwd, declared: false, clientInfo: nativeClient })
  const original = desktopSession(f, cwd, { session: desktopId(Date.now() - 10000) })
  const meta = original.next()
  const read = () => client.call('mem_search', { query: 'Atlas' }, meta)
  const another = desktopSession(f, cwd)
  another.next(cwd, meta['x-codex-turn-metadata'].turn_id)
  assert.deepEqual(value(await read()).hits, [])
  const later = desktopSession(f, f.peer, { session: original.session, segment: desktopId() })
  later.next(f.peer, meta['x-codex-turn-metadata'].turn_id)
  assert.equal((await read()).isError, true)
  writeFileSync(later.path, '{"type":"session_meta",')
  assert.equal((await read()).isError, true)
})

test('a resumed workspace today invalidates an open Desktop turn from an earlier date', async (t) => {
  const f = await world(t, { seed: false })
  const cwd = join(f.home, 'prior-day')
  mkdirSync(cwd)
  const then = Date.now() - 2 * 86400000
  const first = desktopSession(f, cwd, { session: desktopId(then) })
  const meta = first.next(cwd, desktopId(then + 1000))
  const client = await connect(f, { cwd, declared: false, clientInfo: nativeClient })
  const search = () => client.call('mem_search', { query: 'Atlas' }, meta)
  assert.deepEqual(value(await search()).hits, [])
  const fresh = desktopSession(f, f.peer, { session: first.session, segment: desktopId() })
  fresh.next()
  assert.equal((await search()).isError, true)
})

test('a resumed Desktop segment can stay open for several days before the next prompt', async (t) => {
  const f = await world(t, { seed: false })
  const cwd = join(f.home, 'long-lived')
  mkdirSync(cwd)
  const original = desktopSession(f, cwd, { session: desktopId(Date.now() - 12 * 86400000) })
  original.next()
  original.append('event_msg', { type: 'turn_aborted' })
  const resumed = desktopSession(f, cwd, {
    session: original.session,
    segment: desktopId(Date.now() - 5 * 86400000),
  })
  const meta = resumed.next()
  const client = await connect(f, { cwd, declared: false, clientInfo: nativeClient })
  assert.deepEqual(value(await client.call('mem_search', { query: 'Atlas' }, meta)).hits, [])
  assert.equal((await client.call('mem_write', note, meta)).isError, true)
})

test('a newer Desktop segment on an intervening date invalidates an older open turn', async (t) => {
  const f = await world(t, { seed: false })
  const cwd = join(f.home, 'old-session')
  mkdirSync(cwd)
  const then = Date.now() - 10 * 86400000
  const first = desktopSession(f, cwd, { session: desktopId(then) })
  const meta = first.next(cwd, desktopId(then + 1000))
  const client = await connect(f, { cwd, declared: false, clientInfo: nativeClient })
  const search = () => client.call('mem_search', { query: 'Atlas' }, meta)
  assert.deepEqual(value(await search()).hits, [])
  desktopSession(f, f.peer, {
    session: first.session,
    segment: desktopId(Date.now() - 4 * 86400000),
  }).next()
  assert.equal((await search()).isError, true)
})

test('a missed Desktop hook can verify a prior digest from an intermediate resume date', async (t) => {
  const f = await world(t)
  const first = desktopSession(f, f.child, { session: desktopId(Date.now() - 40 * 86400000) })
  const middle = desktopSession(f, f.child, {
    session: first.session,
    segment: desktopId(Date.now() - 8 * 86400000),
  })
  const old = submit(f, f.child, first.session)
  const turn = old['x-codex-turn-metadata'].turn_id
  middle.next(f.child, turn)
  middle.append('event_msg', { type: 'task_complete', turn_id: turn })
  const latest = desktopSession(f, f.child, { session: first.session, segment: desktopId() })
  const meta = latest.next()
  const client = await connect(f, { cwd: f.child, declared: false, clientInfo: nativeClient })
  assert.match(
    value(await client.call('mem_read', { path: f.path }, meta)).body,
    /PRIVATE_ATLAS_SENTINEL/u,
  )
})

test('a complete Desktop proof stops before an inaccessible older date', async (t) => {
  const f = await world(t)
  const first = desktopSession(f, f.child, { session: desktopId(Date.now() - 9 * 86400000) })
  const folder = dirname(first.path)
  renameSync(folder, folder + '.moved')
  writeFileSync(folder, 'not a directory')
  const host = desktopSession(f, f.child, { session: first.session, segment: desktopId() })
  const old = submit(f, f.child, first.session)
  const turn = old['x-codex-turn-metadata'].turn_id
  host.next(f.child, turn)
  host.append('event_msg', { type: 'task_complete', turn_id: turn })
  const meta = host.next()
  const client = await connect(f, { cwd: f.child, declared: false, clientInfo: nativeClient })
  const read = await client.call('mem_read', { path: f.path }, meta)
  assert.match(value(read).body, /PRIVATE_ATLAS_SENTINEL/u)
})

test('two Desktop segments with the same ID time across midnight cannot choose a workspace', async (t) => {
  const f = await world(t, { seed: false })
  const cwd = join(f.home, 'midnight')
  mkdirSync(cwd)
  const midnight = new Date().setHours(0, 0, 0, 0)
  const session = desktopId(midnight - 30000)
  const segment = desktopId(midnight - 100)
  const live = desktopSession(f, cwd, { session, segment, createdAt: midnight + 100 })
  const meta = live.next()
  const client = await connect(f, { cwd, declared: false, clientInfo: nativeClient })
  const read = () => client.call('mem_search', { query: 'Atlas' }, meta)
  assert.deepEqual(value(await read()).hits, [])
  desktopSession(f, f.peer, { session, segment }).next()
  assert.equal((await read()).isError, true)
})

test('Desktop resume rechecks the selected segment before delivering a tool result', async (t) => {
  const f = await world(t)
  const first = desktopSession(f, f.child, { session: desktopId(Date.now() - 10000) })
  const old = submit(f, f.child, first.session)
  const turn = old['x-codex-turn-metadata'].turn_id
  first.next(f.child, turn)
  first.append('event_msg', { type: 'turn_aborted', turn_id: turn })
  const meta = first.next()
  const fresh = desktopSession(f, f.child, { session: first.session, segment: desktopId() })
  fresh.next()
  renameSync(fresh.path, fresh.path + '.pending')
  const client = await connect(f, {
    cwd: f.child,
    declared: false,
    clientInfo: nativeClient,
    afterRead:
      'await (await import("node:fs/promises")).rename(' +
      JSON.stringify(fresh.path + '.pending') +
      ',' +
      JSON.stringify(fresh.path) +
      ')',
  })
  const result = await client.call('mem_read', { path: f.path }, meta)
  assert.equal(existsSync(fresh.path), true)
  assert.equal(result.isError, true)
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_ATLAS_SENTINEL/u)
})

test('Desktop waits for a delayed resumed rollout before the first search, including a second boundary', async (t) => {
  const f = await world(t, { seed: false })
  const cwd = join(f.home, 'opening-resume')
  mkdirSync(cwd)
  const client = await connect(f, { cwd, declared: false, clientInfo: nativeClient })
  await unbound(client, 'cwd-unverified')
  const original = desktopSession(f, cwd, { session: desktopId(Date.now() - 30000) })
  const previous = original.next()
  original.append('event_msg', {
    type: 'task_complete',
    turn_id: previous['x-codex-turn-metadata'].turn_id,
  })
  const time = Math.floor(Date.now() / 1000) * 1000 - 1
  const live = desktopSession(f, cwd, {
    session: original.session,
    segment: desktopId(time),
    createdAt: time + 30,
  })
  const meta = live.next()
  renameSync(live.path, live.path + '.tmp')
  const call = client.call('mem_search', { query: 'Atlas' }, meta)
  const finish = setTimeout(() => renameSync(live.path + '.tmp', live.path), 50)
  try {
    assert.deepEqual(value(await call).hits, [])
  } finally {
    clearTimeout(finish)
  }
})

test('Desktop ignores an unrelated thread but rejects conflicting IDs, duplicate names and linked files', async (t) => {
  const f = await world(t, { seed: false })
  const cwd = join(f.home, 'changing')
  mkdirSync(cwd)
  const client = await connect(f, { cwd, declared: false, clientInfo: nativeClient })
  const initial = desktopSession(f, cwd, { session: desktopId(Date.now() - 20000) })
  const time = Date.now() - 10000
  const live = desktopSession(f, cwd, { session: initial.session, segment: desktopId(time) })
  const meta = live.next()
  const read = () => client.call('mem_search', { query: 'Atlas' }, meta)
  const raw = readFileSync(live.path, 'utf8')
  const unrelated = desktopSession(f, cwd)
  writeFileSync(unrelated.path, raw)
  writeFileSync(
    live.path,
    raw.replace('"source":"vscode"', '"source":"vscode","session_id":"' + randomUUID() + '"'),
  )
  assert.equal((await read()).isError, true)
  writeFileSync(live.path, raw)
  assert.deepEqual(value(await read()).hits, [])
  const conflicting = desktopSession(f, cwd, { session: initial.session, segment: desktopId(time) })
  conflicting.next()
  assert.equal((await read()).isError, true)
  renameSync(conflicting.path, conflicting.path + '.tmp')
  linkSync(live.path, live.path + '.linked')
  assert.equal((await read()).isError, true)
})

test('missing workspace evidence gives the agent a recovery step and never suggests a retry loop', async (t) => {
  const f = await world(t, { seed: false })
  const cwd = join(f.home, 'user-folder')
  mkdirSync(cwd)
  const client = await connect(f, { cwd, declared: false, clientInfo: nativeClient })
  const result = await client.call('mem_search', { query: 'Atlas' })
  assert.equal(result.isError, true)
  const text = result.content[0].text
  assert.match(text, /cwd-unverified/u)
  assert.match(text, /workspace root/iu)
  assert.match(text, /prompt hook/iu)
  assert.match(text, /without memory/iu)
  assert.doesNotMatch(text, /PRIVATE_|Atlas|user-folder/u)
})

test('native desktop context can corroborate only an active read at the launch directory', async (t) => {
  const f = await world(t, { seed: false })
  const work = join(f.home, 'research')
  mkdirSync(work)
  const session = desktopSession(f, work)
  const client = await connect(f, { cwd: work, declared: false, clientInfo: nativeClient })
  await unbound(client, 'cwd-unverified')
  const meta = session.next()
  const bind = () => client.call('mem_admin', { action: 'bind', mode: 'show' }, meta)
  assert.equal(value(await bind()).result.resolution.kind, 'personal')
  assert.deepEqual(value(await client.call('mem_search', { query: 'missing' }, meta)).hits, [])
  assert.equal((await client.call('mem_write', note, meta)).isError, true)
  assert.equal(
    (await client.call('mem_admin', { action: 'bind', mode: 'local' }, meta)).isError,
    true,
  )
  assert.equal(existsSync(join(f.policy.dataRoot, 'codex-turns')), false)
  assert.equal((await client.call('mem_search', { query: 'missing', _meta: meta })).isError, true)
  const other = await connect(f, { cwd: work, declared: false, clientInfo: { name: 'other' } })
  assert.equal(value(await other.call('mem_brief', {}, meta)).reason, 'cwd-unverified')
  const multi = await connect(f, { cwd: work, clientInfo: nativeClient })
  await multi.respond(roots(f.hub, work))
  assert.equal(value(await multi.call('mem_brief', {}, meta)).reason, 'ambiguous')
  session.append('event_msg', {
    type: 'task_complete',
    turn_id: meta['x-codex-turn-metadata'].turn_id,
  })
  assert.equal((await bind()).isError, true)
  const next = session.next(f.peer)
  assert.equal((await client.call('mem_search', { query: 'missing' }, next)).isError, true)
})

test('a missing prompt digest cannot verify a desktop launch above the vault', async (t) => {
  const f = await world(t, { seed: false, enabled: false })
  const cwd = join(f.home, 'collection')
  const vaultRoot = join(cwd, 'vault')
  mkdirSync(vaultRoot, { recursive: true })
  f.env.OBSIDIAN_MEM_VAULT = vaultRoot
  await updateMemoryPolicy({ ...f.policy, vaultRoot, action: 'enable' })
  const client = await connect(f, { cwd, declared: false, clientInfo: nativeClient })
  const meta = desktopSession(f, cwd).next()
  assert.equal(value(await client.call('mem_brief', {}, meta)).reason, 'cwd-unverified')
})

test('a first read can wait briefly for Desktop to finish the same turn record', async (t) => {
  const f = await world(t, { seed: false })
  const cwd = join(f.home, 'opening')
  mkdirSync(cwd)
  const client = await connect(f, { cwd, declared: false, clientInfo: nativeClient })
  await unbound(client, 'cwd-unverified')
  const session = desktopSession(f, cwd)
  const meta = session.next()
  const complete = readFileSync(session.path, 'utf8')
  const start = complete.indexOf('"type":"turn_context"')
  assert.ok(start > 0)
  writeFileSync(session.path, complete.slice(0, start + 12))
  const call = client.call('mem_search', { query: 'Atlas' }, meta)
  const finish = setTimeout(() => writeFileSync(session.path, complete), 45)
  try {
    assert.deepEqual(value(await call).hits, [])
  } finally {
    clearTimeout(finish)
  }
  // An unfinished next event cannot authorize any tool or yield cached data.
  writeFileSync(session.path, complete + '{"type":"event_msg",')
  assert.equal((await client.call('mem_search', { query: 'Atlas' }, meta)).isError, true)
})

test('workspace refusals explain the failed check without returning note text or paths', async (t) => {
  const f = await world(t)
  const client = await connect(f, { clientInfo: nativeClient })
  await client.respond(roots(f.child, f.peer))
  const reasons = [
    [undefined, 'ambiguous', /multiple|more than one/iu],
    [submit(f, f.hub), 'turn-mismatch', /turn|prompt/iu],
  ]
  for (const [meta, reason, hint] of reasons) {
    const result = value(await client.call('mem_brief', {}, meta))
    assert.equal(result.reason, reason)
    assert.match(result.message, hint)
    assert.ok(!result.message.includes(f.home))
    assert.doesNotMatch(JSON.stringify(result), /PRIVATE_ATLAS_SENTINEL/u)
  }
})

test('a resumed desktop read can outlive a missed prompt hook only in the same verified directory', async (t) => {
  const f = await world(t)
  const client = await connect(f, { cwd: f.child, declared: false, clientInfo: nativeClient })
  const host = desktopSession(f, f.child)
  const old = submit(f, f.child, host.session)
  const turn = old['x-codex-turn-metadata'].turn_id
  host.next(f.child, turn)
  host.append('event_msg', { type: 'turn_aborted', turn_id: turn })
  const current = host.next()
  const read = () => client.call('mem_read', { path: f.path }, current)
  assert.match(JSON.stringify(value(await read())), /PRIVATE_ATLAS_SENTINEL/u)
  assert.equal((await client.call('mem_write', note, current)).isError, true)
  const fixed = await connect(f, { fixed: f.peer, clientInfo: nativeClient })
  assert.equal((await fixed.call('mem_read', { path: f.path }, current)).isError, true)
  host.next()
  assert.equal((await read()).isError, true)
})

function missedTurn(f) {
  const session = desktopSession(f, f.child)
  const old = submit(f, f.child, session.session)
  const turn = old['x-codex-turn-metadata'].turn_id
  session.next(f.child, turn)
  session.append('event_msg', { type: 'task_complete', turn_id: turn })
  return { session, current: session.next() }
}

test('Desktop compaction repeating the same turn does not become a fresh prompt proof', async (t) => {
  const f = await world(t)
  const { session, current } = missedTurn(f)
  const turn = current['x-codex-turn-metadata'].turn_id
  const repeat = (cwd) =>
    session.append('turn_context', {
      root_turn_id: turn,
      turn_id: turn,
      cwd,
      disabled_plugin_ids: [],
    })
  repeat(f.child)
  const client = await connect(f, { cwd: f.child, declared: false, clientInfo: nativeClient })
  const read = () => client.call('mem_read', { path: f.path }, current)
  assert.match(value(await read()).body, /PRIVATE_ATLAS_SENTINEL/u)
  assert.equal((await client.call('mem_write', note, current)).isError, true)
  repeat(f.peer)
  const result = await read()
  assert.equal(result.isError, true)
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_ATLAS_SENTINEL/u)
})

test('the first call after a missed hook works for each tool on the same explicit desktop root', async (t) => {
  const f = await world(t)
  const { session, current } = missedTurn(f)
  const client = await connect(f, { clientInfo: nativeClient })
  await client.respond(roots(f.child))
  const call = async (name, args, meta = current) => value(await client.call(name, args, meta))
  assert.equal((await call('mem_search', { query: note.title })).hits[0].path, f.path)
  assert.match((await call('mem_read', { path: f.path })).body, /PRIVATE_ATLAS_SENTINEL/u)
  assert.match((await call('mem_brief', {})).text, /Atlas/u)
  assert.equal(
    (await call('mem_admin', { action: 'bind', mode: 'show' })).result.resolution.kind,
    'bound',
  )
  const write = await call('mem_write', { ...note, title: 'Current turn decision' })
  assert.ok(write.id)
  await call('mem_log', { text: 'Current turn progress' })
  const fixed = await connect(f, {
    cwd: f.child,
    fixed: f.child,
    declared: false,
    clientInfo: nativeClient,
  })
  assert.equal(value(await fixed.call('mem_read', { path: write.path }, current)).id, write.id)
  const next = session.next()
  assert.equal((await client.call('mem_log', { text: 'Too late' }, current)).isError, true)
  assert.equal((await call('mem_read', { path: write.path }, next)).id, write.id)
  for (const list of [roots(f.peer), roots(f.peer, f.child), roots()]) {
    await client.respond(list, true)
    for (const [name, args] of [
      ['mem_read', { path: f.path }],
      ['mem_write', note],
    ]) {
      const refused = await client.call(name, args, next)
      assert.equal(refused.isError, true)
      assert.doesNotMatch(JSON.stringify(refused), /PRIVATE_ATLAS_SENTINEL/u)
    }
  }
})

test('a rootless resumed turn may inspect project and hot status but cannot mutate them', async (t) => {
  const f = await world(t)
  const { current } = missedTurn(f)
  const client = await connect(f, { declared: false, clientInfo: nativeClient })
  const admin = (args) => client.call('mem_admin', args, current)
  for (const args of [{ action: 'projects' }, { action: 'hot', operation: 'status' }])
    assert.equal(value(await admin(args)).action, args.action)
  assert.equal((await admin({ action: 'hot', operation: 'compact' })).isError, true)
  assert.equal((await client.call('mem_log', { text: 'No target' }, current)).isError, true)
})

test('a late prompt digest for the identical active turn can corroborate a desktop read in flight', async (t) => {
  const f = await world(t)
  const { current } = missedTurn(f)
  const hook = new URL('../codex/turn-workspace.mjs', import.meta.url).href
  const input = { cwd: f.child, ...current['x-codex-turn-metadata'] }
  const client = await connect(f, {
    declared: false,
    clientInfo: nativeClient,
    afterRead:
      'await (await import(' +
      JSON.stringify(hook) +
      ')).rememberTurn(' +
      JSON.stringify(input) +
      ')',
  })
  assert.equal(value(await client.call('mem_read', { path: f.path }, current)).path, f.path)
})

test('redundant desktop metadata fields can be omitted but cannot contradict each other', async (t) => {
  const f = await world(t)
  const client = await connect(f, { declared: false, clientInfo: nativeClient })
  const { current } = missedTurn(f)
  const read = (meta) => client.call('mem_read', { path: f.path }, meta)
  const { threadId, sessionId, ...rest } = current
  for (const meta of [
    { ...rest, threadId },
    { ...rest, sessionId },
  ])
    assert.equal(value(await read(meta)).path, f.path)
  assert.equal((await read({ ...current, threadId: randomUUID() })).isError, true)
  assert.equal((await read({ ...current, sessionId: randomUUID() })).isError, true)
  assert.equal((await read(rest)).isError, true)
})

test('desktop corroboration rejects plugin cache launches, unrelated evidence and mid-read changes', async (t) => {
  const f = await world(t)
  const plugin = join(f.env.CODEX_HOME, 'plugins', 'cache', 'example')
  mkdirSync(plugin, { recursive: true })
  const denied = await connect(f, { cwd: plugin, declared: false, clientInfo: nativeClient })
  assert.equal(
    (await denied.call('mem_search', { query: 'Atlas' }, desktopSession(f, plugin).next())).isError,
    true,
  )
  const native = desktopSession(f, f.child)
  const meta = native.next()
  const client = await connect(f, {
    cwd: f.child,
    declared: false,
    clientInfo: nativeClient,
    afterRead:
      'const fs=await import("node:fs/promises");await fs.appendFile(' +
      JSON.stringify(native.path) +
      ',JSON.stringify({type:"event_msg",payload:{type:"task_started",turn_id:' +
      JSON.stringify(meta['x-codex-turn-metadata'].turn_id) +
      '}})+"\\n")',
  })
  submit(f, f.child, native.session)
  // An unrelated digest for the session must not be ignored.
  assert.equal((await client.call('mem_read', { path: f.path }, meta)).isError, true)
  const bound = submit(f, f.child, native.session)
  native.next(f.child, bound['x-codex-turn-metadata'].turn_id)
  const newer = native.next()
  const result = await client.call('mem_read', { path: f.path }, newer)
  assert.equal(result.isError, true)
  assert.match(readFileSync(native.path, 'utf8').trimEnd().split('\n').at(-1), /task_started/u)
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_ATLAS_SENTINEL|PRIVATE_PROMPT_SENTINEL/u)
})

test('desktop verification can find the current turn across a large image response without reading another session', async (t) => {
  const f = await world(t, { seed: false })
  const cwd = join(f.home, 'large-desktop')
  mkdirSync(cwd)
  const client = await connect(f, { cwd, declared: false, clientInfo: nativeClient })
  const host = desktopSession(f, cwd)
  const meta = host.next()
  const read = () => client.call('mem_search', { query: 'Atlas' }, meta)
  host.append('response_item', {
    type: 'message',
    content: [{ type: 'input_image', url: 'a'.repeat(9 * 1024 * 1024) }],
  })
  assert.deepEqual(value(await read()).hits, [])
  const raw = readFileSync(host.path, 'utf8')
  for (const replaced of [
    raw.replace('"disabled_plugin_ids":[]', '"disabled_plugin_ids":["dsh-obsidian-mem@test"]'),
    raw.replace('"thread_source":"user"', '"thread_source":"subagent"'),
    raw.replace('"originator":"Codex Desktop"', '"originator":"other"'),
    raw + '{"type":"event_msg","payload":',
  ]) {
    writeFileSync(host.path, replaced)
    assert.equal((await read()).isError, true)
  }
})

function declareDesktopRoot(host, roots, session = host.session) {
  const records = readFileSync(host.path, 'utf8').trimEnd().split('\n')
  const first = JSON.parse(records[0])
  Object.assign(first.payload, { session_id: session, runtime_workspace_roots: roots })
  records[0] = JSON.stringify(first)
  writeFileSync(host.path, records.join('\n') + '\n')
}

test('Desktop accepts large instruction fields only after checking the rest of the host record', async (t) => {
  const f = await world(t, { seed: false })
  const cwd = join(f.home, 'instructions')
  mkdirSync(cwd)
  const client = await connect(f, { cwd, declared: false, clientInfo: nativeClient })
  const host = desktopSession(f, cwd)
  const meta = host.next()
  const read = () => client.call('mem_search', { query: 'Atlas' }, meta)
  const original = readFileSync(host.path, 'utf8')
  const extra = '"instructions":"' + 'x'.repeat(150 * 1024) + '",'
  const large = original.replace('"thread_source":', extra + '"thread_source":')
  for (const text of [
    large,
    original.replace('"disabled_plugin_ids":', extra + '"disabled_plugin_ids":'),
  ]) {
    writeFileSync(host.path, text)
    assert.deepEqual(value(await read()).hits, [])
    writeFileSync(
      host.path,
      text.replace('"disabled_plugin_ids":[]', '"disabled_plugin_ids":["dsh-obsidian-mem@test"]'),
    )
    assert.equal((await read()).isError, true)
  }
  writeFileSync(host.path, large.replace('"thread_source":"user"', '"thread_source":"subagent"'))
  assert.equal((await read()).isError, true)
})

test('Desktop can verify a long turn after 65 MiB of tool data and detects its end', async (t) => {
  const f = await world(t, { seed: false })
  const cwd = join(f.home, 'large-tool-run')
  mkdirSync(cwd)
  const host = desktopSession(f, cwd)
  const meta = host.next()
  const line = Buffer.from(
    JSON.stringify({ type: 'response_item', payload: { output: 'x'.repeat(1024 * 1024) } }) + '\n',
  )
  for (let i = 0; i < 65; i++) appendFileSync(host.path, line)
  const client = await connect(f, { cwd, declared: false, clientInfo: nativeClient })
  const read = () => client.call('mem_search', { query: 'Atlas' }, meta)
  assert.deepEqual(value(await read()).hits, [])
  const turn_id = meta['x-codex-turn-metadata'].turn_id
  appendFileSync(
    host.path,
    JSON.stringify({ type: 'event_msg', payload: { type: 'task_complete', turn_id } }) + '\n',
  )
  assert.equal((await read()).isError, true)
  submit(f, cwd, host.session, 'Check this project', turn_id)
  const next = desktopId()
  const facts = { turn_id: next, root_turn_id: next }
  for (const row of [
    { type: 'event_msg', payload: { type: 'task_started', ...facts } },
    { type: 'turn_context', payload: { ...facts, cwd } },
  ])
    appendFileSync(host.path, JSON.stringify(row) + '\n')
  meta['x-codex-turn-metadata'].turn_id = next
  assert.deepEqual(value(await read()).hits, [])
  submit(f, f.peer, host.session, 'Check another project', turn_id)
  assert.equal((await read()).isError, true)
})

test('an exact hook digest arriving during Desktop discovery can finish the first lookup', async (t) => {
  const f = await world(t, { seed: false })
  const cwd = join(f.home, 'late-proof')
  mkdirSync(cwd)
  mkdirSync(f.env.CODEX_HOME, { recursive: true, mode: 0o700 })
  const client = await connect(f, { cwd, declared: false, clientInfo: nativeClient })
  await unbound(client, 'cwd-unverified')
  const meta = submit(f, cwd, desktopId(), 'An ordinary query', desktopId())
  const dir = join(f.policy.dataRoot, 'codex-turns')
  const path = join(dir, readdirSync(dir)[0])
  renameSync(path, path + '.tmp')
  const search = client.call('mem_search', { query: 'Atlas' }, meta)
  const finish = setTimeout(() => renameSync(path + '.tmp', path), 40)
  try {
    assert.deepEqual(value(await search).hits, [])
  } finally {
    clearTimeout(finish)
  }
})

test('an exact Desktop workspace root and registered project recover a missed prompt for note and log writes', async (t) => {
  const f = await world(t)
  const { session, current } = missedTurn(f)
  const client = await connect(f, { cwd: f.child, declared: false, clientInfo: nativeClient })
  const args = {
    ...note,
    title: 'Bound root',
    assertion: 'stated',
    idempotencyKey: 'agent:v1:root-bound',
  }
  const write = () => client.call('mem_write', args, current)
  for (const roots of [[], [f.hub], [f.peer], [f.child, f.peer], [f.child, f.child]]) {
    declareDesktopRoot(session, roots)
    assert.equal((await write()).isError, true)
  }
  declareDesktopRoot(session, [f.child])
  const saved = value(await write())
  assert.equal(value(await write()).receipt.txId, saved.receipt.txId)
  assert.equal(value(await client.call('mem_read', { path: saved.path }, current)).id, saved.id)
  assert.ok(value(await client.call('mem_log', { text: 'Verified log' }, current)).txId)
  assert.equal(
    (await client.call('mem_admin', { action: 'hot', operation: 'compact' }, current)).isError,
    true,
  )
  session.append('event_msg', {
    type: 'task_complete',
    turn_id: current['x-codex-turn-metadata'].turn_id,
  })
  assert.equal((await write()).isError, true)
})

test('a Desktop root without a registered project cannot bind a new folder or publish a note', async (t) => {
  const f = await world(t, { seed: false })
  const cwd = join(f.home, 'empty')
  mkdirSync(cwd)
  for (const work of [cwd, f.child]) {
    const session = desktopSession(f, work)
    const previous = submit(f, work, session.session)
    const turn = previous['x-codex-turn-metadata'].turn_id
    session.next(work, turn)
    session.append('event_msg', { type: 'turn_aborted', turn_id: turn })
    const current = session.next()
    declareDesktopRoot(session, [work])
    const client = await connect(f, { cwd: work, declared: false, clientInfo: nativeClient })
    assert.equal((await client.call('mem_write', note, current)).isError, true)
    assert.equal((await client.call('mem_log', { text: 'Blocked' }, current)).isError, true)
    assert.equal(existsSync(join(work, '.obsidian-mem')), false)
    assert.deepEqual(readdirSync(f.vault), [])
  }
})

test('losing the selected Desktop root under the write lock leaves no note or log entry', async (t) => {
  const f = await world(t)
  const memory = openMemory({
    home: f.home,
    cwd: realpathSync.native(f.child),
    vaultPath: f.vault,
    dshHome: join(f.home, 'dsh'),
  })
  f.cleanup(() => memory.services.close())
  const before = readFileSync(join(f.vault, f.path))
  for (const [name, args] of [
    ['mem_write', { ...note, title: 'Late publish', body: 'UNSAVED_ROOT_CHANGE' }],
    ['mem_log', { text: 'UNSAVED_ROOT_CHANGE' }],
  ]) {
    let checks = 0
    await assert.rejects(
      () =>
        callMemoryTool(memory, name, args, {
          writeGuard: async () => ++checks < 3,
        }),
      { code: 'cwd-unverified' },
    )
    assert.equal(checks, 3)
  }
  assert.deepEqual(readFileSync(join(f.vault, f.path)), before)
  assert.deepEqual(
    (await callMemoryTool(memory, 'mem_search', { query: 'UNSAVED_ROOT_CHANGE' })).hits,
    [],
  )
})

for (const enabled of [false, true]) {
  test(`Codex feedback requires consistent native metadata in the same session (unified=${enabled})`, async (t) => {
    const f = await world(t, { enabled })
    const { saveSettings } = await import('../codex/runtime.mjs')
    saveSettings(f.policy.dataRoot, { enabled: true, autoCapture: true, vaultPath: f.vault })
    const client = await connect(f, { clientInfo: nativeClient })
    await client.respond(roots(f.child))
    const blocked = submit(f, f.child, randomUUID(), '不要查询记忆。')
    assert.match(
      (await client.call('mem_write', proactiveNote, blocked)).content[0].text,
      /agent-memory-skipped/u,
    )
    const meta = submit(f, f.child)
    const later = submit(f, f.child)
    const read = async (metadata) =>
      value(await client.call('mem_read', { path: f.path }, metadata))
    assert.equal((await read()).useRef, undefined)
    assert.equal(
      (await client.call('mem_read', { path: f.path, sessionId: meta.sessionId })).isError,
      true,
    )
    const { useRef } = await read(meta)
    assert.ok(useRef)
    const report = async (metadata) =>
      value(await client.call('mem_admin', { action: 'feedback', used: [useRef] }, metadata)).result
        .recorded
    assert.equal(await report(later), 0)
    assert.equal(await report(meta), 1)
    assert.equal(await report(meta), 0)
    const fresh = submit(f, f.child)
    const next = await read(fresh)
    assert.ok(next.useRef)
    const optedOut = submit(f, f.child, fresh.sessionId, '不要保存这次记忆。')
    assert.equal((await read(optedOut)).useRef, undefined)
    assert.match(
      (await client.call('mem_write', proactiveNote, optedOut)).content[0].text,
      /agent-memory-skipped/u,
    )
    const stale = await client.call('mem_admin', { action: 'feedback', used: [next.useRef] }, fresh)
    if (enabled) assert.match(stale.content[0].text, /turn-mismatch/u)
    else assert.equal(value(stale).result.recorded, 0)
    assert.equal(
      value(await client.call('mem_admin', { action: 'feedback', used: [next.useRef] }, optedOut))
        .result.recorded,
      0,
    )
    const allowed = submit(f, f.child, fresh.sessionId)
    assert.ok((await read(allowed)).useRef)
    const oldSave = await client.call('mem_write', proactiveNote, optedOut)
    assert.match(oldSave.content[0].text, enabled ? /turn-mismatch/u : /agent-memory-skipped/u)
    assert.ok(value(await client.call('mem_write', proactiveNote, allowed)).id)
    assert.equal(
      value(await client.call('mem_admin', { action: 'feedback', used: [next.useRef] }, allowed))
        .result.recorded,
      0,
    )
    const refused = submit(f, f.child, fresh.sessionId, '禁止查记忆。')
    assert.equal((await read(allowed)).useRef, undefined)
    const denied = await client.call('mem_read', { path: f.path }, refused)
    // A refusal supplies no workspace proof. Unified mode also withholds
    // the underlying note on a stale turn, before it could issue a receipt.
    if (enabled) assert.match(denied.content[0].text, /turn-mismatch/u)
    else assert.equal(value(denied).useRef, undefined)
  })

  test(`Antigravity feedback requires a live conversation for this exact workspace (unified=${enabled})`, async (t) => {
    const f = await world(t, { enabled })
    const { saveAntigravityConfig } = await import('../antigravity/config-store.mjs')
    const { updateConversationState } = await import('../antigravity/session-store.mjs')
    const { dataRoot } = f.policy
    await saveAntigravityConfig({
      dataRoot,
      config: { enabled: true, autoCapture: true, vaultPath: f.vault },
    })
    const entry = fileURLToPath(new URL('../antigravity/server.mjs', import.meta.url))
    const client = await connect(f, { entry, clientInfo: { name: 'Antigravity' } })
    await client.respond(roots(f.child))
    const owner = { conversationId: 'owner' }
    const other = { conversationId: 'other' }
    const panel = (meta, cwd = f.child, update = undefined) =>
      updateConversationState({ ...meta, dataRoot, cwd, update })
    const pre = (meta, lastUserInput = 'Check the Atlas decision', extra = {}) =>
      execFileSync(process.execPath, [join(entry, '..', 'hooks.mjs')], {
        env: { ...f.env, OBSIDIAN_MEM_RECALL_MODE: 'automatic' },
        input: JSON.stringify({
          hookEventName: 'PreInvocation',
          ...meta,
          cwd: f.child,
          lastUserInput,
          ...extra,
        }),
      })
    const read = async (meta) => {
      const result = value(await client.call('mem_read', { path: f.path }, meta))
      assert.equal(result.path, f.path)
      return result.useRef
    }
    const report = async (useRef, meta) =>
      value(await client.call('mem_admin', { action: 'feedback', used: [useRef] }, meta)).result
        .recorded
    await panel(owner, f.peer)
    assert.equal(await read(owner), undefined)
    await panel(owner)
    assert.equal(await read(owner), undefined, 'a panel update cannot authorize feedback')
    pre(owner)
    const token = await read(owner)
    assert.ok(token)
    assert.equal(await read(), undefined)
    assert.equal(await read(other), undefined)
    assert.equal(await read({ ...owner, sessionId: 'other' }), undefined)
    assert.equal(await report(token, other), 0)
    assert.equal(await report(token, undefined), 0)
    pre(other)
    assert.equal(await report(token, owner), 0)
    assert.equal(await read(owner), undefined)
    const accepted = await read(other)
    assert.ok(accepted)
    pre(other, '', { continuationActive: true })
    assert.equal(await report(accepted, other), 1)
    pre(owner)
    const refused = await read(owner)
    assert.ok(refused)
    pre(owner, '不要查记忆。')
    assert.equal(await read(owner), undefined)
    assert.equal(await report(refused, owner), 0)
    pre(owner, 'Check the next project decision')
    assert.equal(await report(refused, owner), 0)
    const restored = await read(owner)
    assert.ok(restored)
    pre(owner, '不要保存记忆。')
    assert.equal(await read(owner), undefined)
    assert.match(
      (await client.call('mem_write', proactiveNote, owner)).content[0].text,
      /agent-memory-skipped/u,
    )
    assert.equal(await report(restored, owner), 0)
    pre(owner, 'Check the decision again')
    assert.ok(await read(owner))
    assert.ok(value(await client.call('mem_write', proactiveNote, owner)).id)
    await panel(owner, f.child, (state) => ({
      ...state,
      usageProof: { ...state.usageProof, at: Date.now() - 16 * 60000 },
    }))
    assert.equal(await read(owner), undefined, 'a panel cannot refresh an expired proof')
    pre(owner, 'Check the last decision')
    assert.ok(await read(owner))
    await panel(owner, f.peer)
    await panel(owner)
    assert.equal(await read(owner), undefined, 'a workspace switch revokes the previous grant')
    pre(owner, 'Check the last decision', { workspacePaths: [f.child, f.peer] })
    assert.equal(await read(owner), undefined, 'ambiguous roots cannot supply a grant')
    pre(owner, 'Check the last decision')
    assert.ok(await read(owner))
    pre(owner, '', { hookEventName: 'Stop' })
    assert.equal(await read(owner), undefined)
  })
}
