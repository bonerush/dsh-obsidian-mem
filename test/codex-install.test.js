import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mcpConfig } from '../codex/prepare.mjs'
import { promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { RECALL_GUIDE } from '../codex/project-guide.mjs'
import { runHook as start } from '../codex/session-start.mjs'
import { runHook as submit } from '../codex/prompt-submit.mjs'
import { captureStop } from '../codex/stop.mjs'
import { startPanel } from '../codex/panel.mjs'
import { resolveDataRoot } from '../lib/paths.js'

async function setup(t) {
  const root = await fs.mkdtemp(join(tmpdir(), 'guide-install-'))
  const home = join(root, 'codex home'),
    cwd = join(root, 'repo')
  await fs.mkdir(home)
  await fs.mkdir(cwd)
  for (const [key, value] of Object.entries({
    CODEX_HOME: home,
    DSH_HOME: join(root, 'dsh'),
    OBSIDIAN_MEM_VAULT: join(root, 'vault'),
  })) {
    const old = process.env[key]
    process.env[key] = value
    t.after(() => {
      if (old === undefined) delete process.env[key]
      else process.env[key] = old
    })
  }
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 4 }))
  return {
    root,
    home,
    cwd,
    file: join(home, 'AGENTS.md'),
    switches: join(resolveDataRoot(), 'codex', 'hooks.json'),
  }
}
const installer = () => import('../codex/install.mjs')
test('successful install and refresh preserve a private global file, newlines and unrelated instructions', async (t) => {
  const { home, file, cwd } = await setup(t)
  const { syncGuide, install } = await installer()
  const old = '\uFEFF# 私人指令\r\n\r\nDo not change this.'
  await fs.writeFile(file, old, { mode: 0o600 })
  const bad = async () => {
    throw Error('install failed')
  }
  await assert.rejects(install({ run: bad }), /install failed/)
  assert.equal(await fs.readFile(file, 'utf8'), old)
  await syncGuide(home)
  const written = await fs.readFile(file, 'utf8')
  assert.ok(written.startsWith(old))
  assert.equal(written.split(RECALL_GUIDE).length, 2)
  assert.doesNotMatch(written, /(?<!\r)\n/u)
  const before = await fs.stat(file)
  await syncGuide(home)
  assert.equal((await fs.stat(file)).mtimeMs, before.mtimeMs)
  if (process.platform !== 'win32') assert.equal(before.mode & 0o777, 0o600)
  await assert.rejects(fs.stat(join(cwd, 'AGENTS.md')), { code: 'ENOENT' })
  await syncGuide(home, true)
  assert.equal(await fs.readFile(file, 'utf8'), old)
})
test('install creates a missing guide and never takes ownership of a manually written rule', async (t) => {
  const { home, file } = await setup(t)
  const { syncGuide } = await installer()
  await syncGuide(home)
  const text = await fs.readFile(file, 'utf8')
  assert.ok(text.includes(RECALL_GUIDE))
  await syncGuide(home)
  assert.equal(await fs.readFile(file, 'utf8'), text)
  const manual = '# custom\n' + RECALL_GUIDE + '\n'
  await fs.writeFile(file, manual)
  await syncGuide(home)
  await syncGuide(home, true)
  assert.equal(await fs.readFile(file, 'utf8'), manual)
})
test('an edited managed section and an unsafe target survive updates and removal', async (t) => {
  const { root, home, file } = await setup(t)
  const { syncGuide } = await installer()
  await syncGuide(home)
  const edited = (await fs.readFile(file, 'utf8')).replace(RECALL_GUIDE, 'User-owned changes')
  for (const content of [edited, edited + edited, Buffer.from([0xff, 0xfe, 0x55])]) {
    await fs.writeFile(file, content)
    for (const remove of [false, true]) await assert.rejects(syncGuide(home, remove))
    assert.deepEqual(await fs.readFile(file), Buffer.from(content))
  }
  await fs.unlink(file)
  const other = join(root, 'external')
  await fs.writeFile(other, 'untouched')
  await fs.link(other, file)
  await assert.rejects(syncGuide(home))
  await fs.unlink(file)
  if (process.platform !== 'win32') {
    await fs.symlink(other, file)
    await assert.rejects(syncGuide(home))
  }
  assert.equal(await fs.readFile(other, 'utf8'), 'untouched')
})
test('a selected global guide suppresses the Astra fallback unless an override shadows it', async (t) => {
  const { home, file, cwd } = await setup(t)
  const io = {
    out: { write() {} },
    open: () => ({
      config: { enabled: true, autoCurate: false, briefBudgetChars: 1200 },
      bindingFor: async () => ({ kind: 'bound', repoRoot: cwd }),
      services: {},
    }),
  }
  const run = () =>
    start(
      JSON.stringify({
        cwd,
        hook_event_name: 'SessionStart',
        source: 'startup',
        model: 'gpt-6.3-astra',
      }),
      io,
    )
  await fs.writeFile(file, RECALL_GUIDE + '\n')
  assert.deepEqual(await run(), { continue: true })
  await fs.writeFile(join(home, 'AGENTS.override.md'), 'different policy')
  assert.equal((await run()).hookSpecificOutput.additionalContext, RECALL_GUIDE)
})
test('the panel saves hook choices separately, protects writes and each disabled entry exits early', async (t) => {
  const { cwd, switches } = await setup(t)
  const p = await startPanel({ cwd })
  try {
    const url = new URL(p.url)
    const open = await fetch(url, { redirect: 'manual' })
    const cookie = open.headers.get('set-cookie').split(';')[0]
    const api = url.origin + '/codex/hooks'
    const request = (body, headers = {}) =>
      fetch(api, {
        method: body ? 'POST' : 'GET',
        headers: {
          cookie,
          'x-obsidian-mem-panel': '1',
          'content-type': 'application/json',
          ...headers,
        },
        body: body && JSON.stringify(body),
      })
    const on = {
      enabled: true,
      sessionStart: true,
      userPromptSubmit: true,
      postToolUse: true,
      stop: true,
    }
    const off = {
      enabled: true,
      sessionStart: false,
      userPromptSubmit: false,
      postToolUse: false,
      stop: false,
    }
    assert.equal((await fetch(api)).status, 403)
    assert.deepEqual((await (await request()).json()).value, on)
    assert.equal((await request(off, { 'x-obsidian-mem-panel': '0' })).status, 403)
    assert.equal((await request(off, { origin: 'https://example.test' })).status, 403)
    for (const bad of [{ ...on, other: true }, { stop: false }, { ...on, sessionStart: 1 }]) {
      assert.equal((await request(bad)).status, 400)
    }
    assert.equal((await request(off)).status, 200)
    assert.deepEqual(JSON.parse(await fs.readFile(switches, 'utf8')), off)
    const out = { write() {} }
    let opened = 0
    const io = {
      out,
      open() {
        opened++
        throw Error('disabled hook opened runtime')
      },
    }
    const a = {
      cwd,
      source: 'startup',
      session_id: 'id',
      prompt: 'What was the project decision on export?',
    }
    const run = async () => {
      await start(JSON.stringify({ ...a, hook_event_name: 'SessionStart' }), io)
      await submit(JSON.stringify({ ...a, hook_event_name: 'UserPromptSubmit' }), io)
    }
    await run()
    assert.equal(opened, 0)
    const conf = join(resolveDataRoot(), 'codex', 'settings.json')
    await fs.writeFile(conf, 'invalid sentinel')
    const payload = {
      ...a,
      hook_event_name: 'Stop',
      turn_id: 't',
      transcript_path: join(cwd, 'session'),
      last_assistant_message: 'ok',
    }
    assert.equal(await captureStop(payload), null)
    const paused = { ...on, enabled: false }
    assert.deepEqual((await (await request(paused)).json()).value, paused)
    await run()
    assert.equal(opened, 0)
    assert.equal(await captureStop(payload), null)
    assert.equal((await request({ ...off, stop: true })).status, 200)
    await assert.rejects(captureStop(payload), SyntaxError)
    await run()
    assert.equal(opened, 0)
    assert.equal((await request(on)).status, 200)
    assert.equal(await fs.readFile(conf, 'utf8'), 'invalid sentinel')
    await fs.writeFile(switches, 'null')
    assert.equal(await captureStop(payload), null)
    await fs.writeFile(switches, 'invalid')
    await run()
    assert.equal(opened, 0)
    assert.equal(await captureStop(payload), null)
  } finally {
    await p.close()
  }
})

test('the installer checks the actual installed declaration, supports opt out and refreshes only a recognized old block', async (t) => {
  const { home, file, root } = await setup(t)
  const { install, syncGuide } = await installer()
  const path = join(root, 'cache')
  await fs.mkdir(path)
  const server = join(path, '.mcp.json')
  const run = async (args) =>
    args[1] === 'marketplace'
      ? { marketplaceName: 'dsh-obsidian-mem-local' }
      : { pluginId: args[2], installedPath: path }
  await fs.writeFile(server, '{}')
  await assert.rejects(install({ run }), /MCP declaration/)
  await fs.writeFile(server, JSON.stringify(mcpConfig()))
  await install({ run, guide: false })
  await assert.rejects(fs.stat(file), { code: 'ENOENT' })
  assert.equal(await install({ run }), 'created')
  const now = await fs.readFile(file, 'utf8')
  const hash = (text) => createHash('sha256').update(text).digest('hex').slice(0, 16)
  const old = now.replace(hash(RECALL_GUIDE), hash('previous')).replace(RECALL_GUIDE, 'previous')
  await fs.writeFile(file, '# Before\n' + old + '# After\n')
  assert.equal(await install({ run }), 'updated')
  assert.equal(await fs.readFile(file, 'utf8'), '# Before\n' + now + '# After\n')
  await syncGuide(home, true)
  assert.equal(await fs.readFile(file, 'utf8'), '# Before\n# After\n')
})

test('global guide never overwrites a competing edit or an active setup lock', async (t) => {
  const { home, file } = await setup(t)
  const { syncGuide } = await installer()
  await fs.writeFile(file, 'untouched')
  await fs.writeFile(file + '.obsidian-mem.lock', 'owner')
  await assert.rejects(syncGuide(home), { code: 'EEXIST' })
  await fs.unlink(file + '.obsidian-mem.lock')
  const original = fs.open
  let opens = 0
  t.mock.method(fs, 'open', async (path, ...args) => {
    if (path === file && ++opens === 2) await fs.writeFile(file, 'new owner')
    return original(path, ...args)
  })
  await assert.rejects(syncGuide(home))
  assert.equal(await fs.readFile(file, 'utf8'), 'new owner')
  assert.deepEqual(await fs.readdir(home), ['AGENTS.md'])
})
