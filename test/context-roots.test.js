import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { randomUUID } from 'node:crypto'
import {
  readFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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
  return { call, respond, changed, send, close }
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
