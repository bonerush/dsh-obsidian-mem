// The Codex (MCP) adapter: a real handshake, a real write, a real search.
//
// `codex/server.mjs` is the second entry point into `lib/` — the first being the
// DSH plugin — so this file pins the three things that would otherwise rot
// silently:
//
//   * the MCP tool surface IS the plugin's six tools. The names come from
//     `TOOL_NAMES` and the argument schemas are derived from `TOOL_PARAMETERS`,
//     so a seventh tool or a renamed argument cannot appear on one side only.
//   * the working directory comes from the client's `roots/list`, NOT from the
//     server's own cwd. Codex launches a plugin's MCP server with the *plugin*
//     directory as cwd, so a server that trusted `process.cwd()` would bind the
//     wrong project — or bind this repository's checkout.
//   * a failed tool call is an `isError` result, and the server keeps answering.
//
// Nothing here touches the real harness state: the child gets a throwaway
// `DSH_HOME`, vault, home directory and repository through its environment, and
// no test writes under `~/.codex` or into the user's vault.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { callMemoryTool, jsonSchemaFor, listTools, openMemory } from '../codex/server.mjs'
import { readDiagnosticJournal } from '../lib/diagnostic-journal.js'
import { mcpConfig, problems } from '../codex/prepare.mjs'
import { TOOL_NAMES, TOOL_PARAMETERS } from '../lib/tools.js'

import { registerTreeCleanup } from './platform-capabilities.js'

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const SERVER = join(REPO, 'codex', 'server.mjs')

test('the Codex adapter persists its content-free diagnostic decisions', async (t) => {
  const { home, dsh, vault, repo } = world()
  // node:test runs its hooks in registration order: a plain rmSync registered
  // here would delete the tree before the services opened on the next line are
  // closed, and Windows answers EBUSY on a still-open sqlite file. The
  // registrar runs the disposal first, then removes the tree.
  const onCleanup = registerTreeCleanup(t, home)
  const memory = openMemory({ home, dshHome: dsh, vaultPath: vault, cwd: repo })
  onCleanup(() => memory.services.close())
  memory.diagnostics.event('job', { outcome: 'failed', body: 'SENTINEL-CODEX-BODY' })
  const report = readDiagnosticJournal({ dataRoot: memory.dataRoot })
  assert.equal(
    report.events.some((event) => event.event === 'job'),
    true,
  )
  assert.equal(JSON.stringify(report).includes('SENTINEL-CODEX-BODY'), false)
})

test('mem_search returns the shared envelope, facts included, not a decorated array', async () => {
  const hits = [
    {
      path: 'Projects/demo/Conventions/x.md',
      title: 'x',
      type: 'convention',
      status: 'active',
      source: '',
      snippet: 'x',
      scoreSignals: [],
    },
  ]
  Object.defineProperty(hits, 'truncated', { value: true, enumerable: false })
  Object.defineProperty(hits, 'truncationReason', {
    value: 'candidate-window:24',
    enumerable: false,
  })
  const memory = { services: { search: async () => hits } }

  const envelope = await callMemoryTool(memory, 'mem_search', { query: 'x' })

  assert.deepEqual(envelope.hits, hits)
  assert.equal(Object.keys(envelope.hits).length, 1, 'the hits array carries no decorations')
  assert.equal(envelope.truncated, true)
  assert.equal(envelope.truncationReason, 'candidate-window:24')
})

/**
 * A throwaway world: home, data root, vault and a git repository to bind.
 *
 * @returns {{home: string, dsh: string, vault: string, repo: string}} absolute paths.
 */
function world() {
  const home = mkdtempSync(join(tmpdir(), 'codex-mcp-'))
  const vault = join(home, 'vault')
  const repo = join(home, 'demo-repo')
  mkdirSync(vault, { recursive: true })
  mkdirSync(repo, { recursive: true })
  execFileSync('git', ['init', '-q'], { cwd: repo })
  return { home, dsh: join(home, 'dsh'), vault, repo }
}

/**
 * Start the server and speak newline-delimited JSON-RPC to it.
 *
 * @param {object} env - the child's environment (always relative to a fresh `world()`).
 * @returns {Promise<{request: Function, notify: Function, respond: Function, close: Function, logs: string[]}>} a client.
 */
async function connect(env) {
  const child = spawn(process.execPath, [SERVER], { env, stdio: ['pipe', 'pipe', 'pipe'] })
  const logs = []
  child.stderr.on('data', (chunk) => logs.push(String(chunk)))
  let buffer = ''
  let nextId = 1
  const waiting = new Map()
  child.stdout.on('data', (chunk) => {
    buffer += chunk
    for (let index = buffer.indexOf('\n'); index !== -1; index = buffer.indexOf('\n')) {
      const line = buffer.slice(0, index)
      buffer = buffer.slice(index + 1)
      if (line.trim() === '') continue
      const message = JSON.parse(line)
      const settle = waiting.get(message.id)
      if (settle !== undefined) {
        waiting.delete(message.id)
        settle(message)
      }
    }
  })
  const send = (message) => child.stdin.write(`${JSON.stringify(message)}\n`)
  const answer = (id, result) => send({ jsonrpc: '2.0', id, result })
  const request = (method, params) =>
    new Promise((settle, fail) => {
      const id = nextId
      nextId += 1
      waiting.set(id, settle)
      send({ jsonrpc: '2.0', id, method, params })
      setTimeout(() => {
        if (waiting.delete(id)) fail(new Error(`no answer to ${method} within 20s`))
      }, 20000).unref()
    })
  const close = () =>
    new Promise((settle) => {
      child.on('close', settle)
      child.stdin.end()
      setTimeout(() => {
        child.kill('SIGKILL')
        settle()
      }, 5000).unref()
    })
  return {
    request,
    notify: (method, params) => send({ jsonrpc: '2.0', method, params }),
    respond: answer,
    close,
    logs,
  }
}

test("the MCP surface is the plugin's six tools, with schemas derived from TOOL_PARAMETERS", () => {
  const tools = listTools()
  assert.deepEqual(
    tools.map((tool) => tool.name),
    [...TOOL_NAMES],
  )
  for (const tool of tools) {
    assert.equal(tool.inputSchema.type, 'object')
    assert.equal(tool.inputSchema.additionalProperties, false)
    assert.ok(tool.description.length > 40, `${tool.name} needs a real description`)
    // Every declared argument is present, and nothing else is.
    assert.deepEqual(
      Object.keys(tool.inputSchema.properties).sort(),
      Object.keys(TOOL_PARAMETERS[tool.name]).sort(),
    )
  }
  // The required list is the author-facing `required: true` set, nothing more.
  for (const tool of tools) {
    const required = Object.entries(TOOL_PARAMETERS[tool.name])
      .filter(([, spec]) => spec.required === true)
      .map(([key]) => key)
    assert.deepEqual(tool.inputSchema.required, required, `${tool.name} required list`)
  }
})

test('the two hosts expose the same six tools and the same curation schema', () => {
  // Codex is the second entry point into `lib/`, so a surface change has to land on
  // both sides or on neither. The names come from `TOOL_NAMES` and the enums are
  // generated from `TOOL_PARAMETERS`, which is why this can compare them at all.
  const byName = new Map(listTools().map((tool) => [tool.name, tool.inputSchema]))
  assert.deepEqual(
    [...byName.keys()],
    ['mem_search', 'mem_read', 'mem_write', 'mem_log', 'mem_brief', 'mem_admin'],
  )
  const admin = byName.get('mem_admin')
  assert.equal(admin.required.includes('action'), true)
  assert.deepEqual(admin.properties.action.enum, TOOL_PARAMETERS.mem_admin.action.enum)
  assert.equal(admin.properties.action.enum.includes('curation'), true)
  // No approval route on either host's schema.
  for (const name of ['apply', 'approve', 'reject']) {
    assert.equal(admin.properties.action.enum.includes(name), false)
  }
  // `operation` is the shared closed set, in the same declaration order DSH's
  // compiled schema uses: curation narrows to status/scan, hot to status/compact,
  // and digest to read/refresh.
  assert.deepEqual(admin.properties.operation.enum, [
    'status',
    'scan',
    'compact',
    'read',
    'refresh',
  ])
  assert.equal(admin.properties.operation.default, 'status')
  // The description has to name what the model can ask for, or the action is
  // unreachable in practice however valid its schema is.
  assert.match(listTools().find((tool) => tool.name === 'mem_admin').description, /curation/)
})

test('jsonSchemaFor mirrors the author-facing DSL', () => {
  const schema = jsonSchemaFor({
    text: { type: 'string', required: true, description: 'one line' },
    mode: { type: 'string', enum: ['a', 'b'], default: 'a' },
    tags: { type: 'array', items: { type: 'string' } },
    flag: { type: 'boolean', default: false },
  })
  assert.deepEqual(schema.required, ['text'])
  assert.deepEqual(schema.properties.mode, { type: 'string', enum: ['a', 'b'], default: 'a' })
  assert.deepEqual(schema.properties.tags, { type: 'array', items: { type: 'string' } })
  assert.deepEqual(schema.properties.flag, { type: 'boolean', default: false })
  // Absent input is an empty, closed object rather than `undefined`.
  assert.deepEqual(jsonSchemaFor(undefined), {
    type: 'object',
    properties: {},
    required: [],
    additionalProperties: false,
  })
})

test(
  'a handshake, a write and a search round-trip against a throwaway vault',
  { timeout: 60000 },
  async (t) => {
    const { home, dsh, vault, repo } = world()
    const client = await connect({
      ...process.env,
      HOME: home,
      DSH_HOME: dsh,
      OBSIDIAN_MEM_VAULT: vault,
      OBSIDIAN_MEM_CWD: repo,
    })
    t.after(async () => {
      await client.close()
    })

    const init = await client.request('initialize', {
      protocolVersion: '2025-06-18',
      clientInfo: { name: 'test', version: '0' },
    })
    assert.equal(init.result.protocolVersion, '2025-06-18')
    assert.deepEqual(init.result.capabilities, { tools: {} })
    assert.equal(init.result.serverInfo.name, 'dsh-obsidian-mem')
    assert.equal(
      init.result.serverInfo.version,
      JSON.parse(readFileSync(join(REPO, 'package.json'), 'utf8')).version,
    )
    client.notify('notifications/initialized')

    const tools = await client.request('tools/list', {})
    assert.deepEqual(
      tools.result.tools.map((tool) => tool.name),
      [...TOOL_NAMES],
    )

    const written = await client.request('tools/call', {
      name: 'mem_write',
      arguments: {
        type: 'convention',
        title: 'Codex 侧也能写入',
        body: '通过 MCP 适配层写入的一条约定。',
      },
    })
    const receipt = JSON.parse(written.result.content[0].text)
    assert.equal(written.result.isError, undefined)
    assert.match(receipt.path, /^Projects\/demo-repo--[0-9a-f]{8}\/Conventions\//)

    const found = await client.request('tools/call', {
      name: 'mem_search',
      arguments: { query: '适配层', limit: 5 },
    })
    const search = JSON.parse(found.result.content[0].text)
    assert.equal(search.hits.length, 1)
    assert.equal(search.hits[0].path, receipt.path)
    // The truncation facts must survive the MCP boundary too: a bare array would
    // let a window-cut answer read as a complete one.
    assert.equal(search.truncated, false)
    assert.equal(search.truncationReason, null)

    // The vault tree the DSH plugin expects, written by the Codex side: the same
    // ASCII protocol directories, plus the plugin's own root .gitignore.
    assert.deepEqual(readdirSync(vault).sort(), ['.gitignore', 'Methods', 'Projects', '_meta'])
    assert.match(readFileSync(join(repo, '.obsidian-mem'), 'utf8'), /"slug": "demo-repo"/)
  },
)

test(
  "the client's roots decide the project, not the server's own cwd",
  { timeout: 60000 },
  async (t) => {
    const { home, dsh, vault, repo } = world()
    // No OBSIDIAN_MEM_CWD: only `roots/list` can name the project directory.
    const env = { ...process.env, HOME: home, DSH_HOME: dsh, OBSIDIAN_MEM_VAULT: vault }
    delete env.OBSIDIAN_MEM_CWD
    const client = await connect(env)
    t.after(async () => {
      await client.close()
    })

    const init = await client.request('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: { roots: { listChanged: false } },
      clientInfo: { name: 'test', version: '0' },
    })
    assert.equal(init.result.protocolVersion, '2025-06-18')
    client.respond(1, { roots: [{ uri: `file://${repo}`, name: 'demo-repo' }] })
    client.notify('notifications/initialized')

    const written = await client.request('tools/call', {
      name: 'mem_write',
      arguments: {
        type: 'decision',
        title: '工作目录来自 roots',
        body: '客户端给的 roots 决定绑定哪个项目。',
      },
    })
    const receipt = JSON.parse(written.result.content[0].text)
    assert.match(receipt.path, /^Projects\/demo-repo--[0-9a-f]{8}\/Decisions\//)
    // The server was launched with the plugin directory as cwd. If it had trusted
    // that, a project for this checkout would exist in the vault; roots won instead,
    // and the throwaway repository is the only project bound.
    assert.deepEqual(
      readdirSync(join(vault, 'Projects')).map((name) => name.replace(/--.*$/, '')),
      ['demo-repo'],
    )
    assert.equal(
      existsSync(join(vault, 'Projects', readdirSync(join(vault, 'Projects'))[0], 'Decisions')),
      true,
    )
  },
)

test(
  'an unknown tool is an error result, and the server keeps answering',
  { timeout: 60000 },
  async (t) => {
    const { home, dsh, vault, repo } = world()
    const client = await connect({
      ...process.env,
      HOME: home,
      DSH_HOME: dsh,
      OBSIDIAN_MEM_VAULT: vault,
      OBSIDIAN_MEM_CWD: repo,
    })
    t.after(async () => {
      await client.close()
    })
    await client.request('initialize', {
      protocolVersion: '2025-06-18',
      clientInfo: { name: 'test', version: '0' },
    })

    const bad = await client.request('tools/call', { name: 'mem_nope', arguments: {} })
    assert.equal(bad.result.isError, true)
    assert.match(bad.result.content[0].text, /exposes mem_search/)

    const unknown = await client.request('resources/list', {})
    assert.equal(unknown.error.code, -32601)

    const ping = await client.request('ping', {})
    assert.deepEqual(ping.result, {})

    const still = await client.request('tools/call', { name: 'mem_brief', arguments: {} })
    assert.equal(still.result.isError, undefined)
    // The unbound answer names the refusal it actually got: this repository has no
    // pointer, which is not the same answer as "the recorded directory is gone".
    const answer = JSON.parse(still.result.content[0].text)
    assert.equal(answer.status, 'unbound')
    assert.equal(answer.reason, 'no-pointer')
    assert.match(answer.message, /no \.obsidian-mem pointer yet/)
  },
)

test('Codex refuses an incomplete or altered skill before generating configuration', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-skill-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const files = ['SKILL.md', 'references/protocol.md']
  mkdirSync(join(dir, 'references'))
  for (const file of files) {
    const path = join(dir, file)
    const bytes = readFileSync(join(REPO, 'skills', 'obsidian-mem', file))
    assert.ok(problems(dir).some((s) => s.includes(path)))
    writeFileSync(path, '')
    assert.ok(problems(dir).some((s) => s.includes(path)))
    writeFileSync(path, Buffer.concat([bytes, Buffer.from('x')]))
    assert.ok(problems(dir).some((s) => s.includes(path)))
    writeFileSync(path, bytes)
  }
  assert.deepEqual(problems(dir), [])
})

test('the marketplace plugin is complete, and its generated .mcp.json matches the generator', () => {
  // A plugin missing its skill or its MCP declaration installs into Codex and does
  // nothing, which is worse than not installing: `prepare.mjs` refuses to run and
  // this case refuses to pass.
  assert.deepEqual(problems(), [], 'the plugin must be installable end to end')
  const plugin = join(REPO, 'codex', 'marketplace', 'plugins', 'dsh-obsidian-mem')
  assert.equal(
    existsSync(join(plugin, 'skills', 'obsidian-mem', 'SKILL.md')),
    true,
    'the plugin must ship the skill',
  )
  const protocol = 'skills/obsidian-mem/references/protocol.md'
  assert.deepEqual(readFileSync(join(plugin, protocol)), readFileSync(join(REPO, protocol)))
  const marketplace = JSON.parse(
    readFileSync(
      join(REPO, 'codex', 'marketplace', '.agents', 'plugins', 'marketplace.json'),
      'utf8',
    ),
  )
  assert.equal(marketplace.name, 'dsh-obsidian-mem-local')
  assert.deepEqual(
    marketplace.plugins.map((entry) => entry.name),
    ['dsh-obsidian-mem'],
  )
  assert.equal(marketplace.plugins[0].source.path, './plugins/dsh-obsidian-mem')

  const generated = join(plugin, '.mcp.json')
  if (existsSync(generated)) {
    assert.deepEqual(
      JSON.parse(readFileSync(generated, 'utf8')),
      mcpConfig(),
      'run: node codex/prepare.mjs',
    )
  } else {
    // Not generated yet on a fresh clone: the file is machine-specific and ignored
    // by git, so its absence is a step to run, not a failure.
    // `join()` uses the host separator, so this must accept both: on Windows the
    // generated arg is `C:\...\codex\server.mjs`. The asserted fact is unchanged —
    // the MCP server points at this checkout's codex/server.mjs.
    assert.match(mcpConfig().mcpServers['obsidian-mem'].args[0], /[\\/]codex[\\/]server\.mjs$/)
  }
})

test('MCP curation returns the same bounded pending selection as the shared service', async (t) => {
  const { saveCurationProposal, MAX_LIST_LIMIT } = await import('../lib/curation-proposals.js')
  const { home, dsh, vault, repo } = world()
  const client = await connect({
    ...process.env,
    HOME: home,
    DSH_HOME: dsh,
    OBSIDIAN_MEM_VAULT: vault,
    OBSIDIAN_MEM_CWD: repo,
  })
  t.after(async () => {
    try {
      await client.close()
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })
  const invoke = async (name, arguments_) => {
    const answer = await client.request('tools/call', { name, arguments: arguments_ })
    assert.equal(answer.result.isError, undefined, answer.result.content[0]?.text)
    return JSON.parse(answer.result.content[0].text)
  }
  await invoke('mem_write', { type: 'doc', title: 'seed', body: 'source' })
  const empty = await invoke('mem_admin', { action: 'curation', operation: 'status' })
  assert.deepEqual(empty.result.proposals.items, [])
  const dataRoot = join(dsh, 'data', 'obsidian-mem')
  const common = {
    dataRoot,
    projectId: empty.result.projectId,
    kind: 'near-duplicate',
    sources: [],
  }
  const executable = await saveCurationProposal({
    ...common,
    itemKey: 'exec',
    operation: {
      kind: 'create-separate',
      item: { title: 'candidate', body: 'SENTINEL-MCP-CANDIDATE' },
    },
  })
  const finding = await saveCurationProposal({
    ...common,
    itemKey: 'scan-finding',
    reviewOnly: true,
    reason: 'review this title pair',
  })
  for (const operation of ['status', 'scan']) {
    const answer = await invoke('mem_admin', { action: 'curation', operation })
    assert.equal(
      answer.result.proposals.items.find((row) => row.proposalId === executable.proposalId)
        .reviewOnly,
      false,
    )
    assert.deepEqual(
      answer.result.proposals.items.find((row) => row.proposalId === finding.proposalId),
      {
        proposalId: finding.proposalId,
        kind: finding.kind,
        reason: finding.reason,
        reviewOnly: true,
      },
    )
    assert.equal(JSON.stringify(answer).includes('SENTINEL-MCP-CANDIDATE'), false)
    assert.equal(JSON.stringify(answer).includes(home), false)
  }
  for (let index = 0; index < MAX_LIST_LIMIT; index += 1)
    await saveCurationProposal({ ...common, itemKey: `limit-${index}`, reviewOnly: true })
  const bounded = await invoke('mem_admin', { action: 'curation', operation: 'status' })
  assert.equal(bounded.result.proposals.items.length, MAX_LIST_LIMIT)
  assert.equal(bounded.result.proposals.pending, MAX_LIST_LIMIT + 2)
  assert.equal(bounded.result.proposals.truncated, true)
})

test('Codex shows the same memory brain in its composer and plugin list in both themes', () => {
  const plugin = join(REPO, 'codex', 'marketplace', 'plugins', 'dsh-obsidian-mem')
  const manifest = JSON.parse(readFileSync(join(plugin, '.codex-plugin/plugin.json'), 'utf8'))
  assert.equal(manifest.name, 'dsh-obsidian-mem')
  const ui = manifest.interface
  assert.equal(ui.composerIcon, ui.logo)
  assert.equal(ui.composerIconDark, ui.logoDark)
  const shapes = [ui.logo, ui.logoDark].map((ref) => {
    assert.match(ref, /^\.\/assets\/brain(?:-dark)?\.svg$/u)
    const svg = readFileSync(join(plugin, ref), 'utf8')
    assert.match(svg, ref === ui.logo ? /fill="#909090"/u : /fill="#a3a3a3"/iu)
    if (ref === ui.logo) assert.match(svg, /prefers-color-scheme:\s*dark[\s\S]*#a3a3a3/iu)
    assert.match(svg, /viewBox="0 0 24 24"/u)
    assert.doesNotMatch(svg, /<script|<image|href=|url\(/iu)
    return svg.match(/<path d="([^"]+)"/u)[1]
  })
  assert.notEqual(ui.logo, ui.logoDark)
  assert.equal(shapes[0], shapes[1])
  assert.match(shapes[0], /^M14\.8974 2\.29998C/u)
  assert.match(readFileSync(join(plugin, 'assets/Brain.LICENSE'), 'utf8'), /Copyright 2025 OpenAI/u)
})

test('icon-aware MCP clients receive the local brain variants once at initialization', async (t) => {
  const { home, dsh, vault, repo } = world()
  const cleanup = registerTreeCleanup(t, home)
  const client = await connect({
    ...process.env,
    HOME: home,
    DSH_HOME: dsh,
    OBSIDIAN_MEM_VAULT: vault,
    OBSIDIAN_MEM_CWD: repo,
  })
  cleanup(() => client.close())
  const init = await client.request('initialize', {
    protocolVersion: '2025-11-25',
    clientInfo: { name: 'local-icon-host', version: '1' },
  })
  const { icons } = init.result.serverInfo
  assert.deepEqual(
    icons?.map((i) => i.theme),
    ['light', 'dark'],
  )
  for (const icon of icons) {
    assert.equal(icon.mimeType, 'image/svg+xml')
    assert.match(icon.src, /^data:image\/svg\+xml;base64,/u)
    const source = Buffer.from(icon.src.split(',')[1], 'base64').toString()
    assert.match(source, icon.theme === 'light' ? /fill="#909090"/u : /fill="#a3a3a3"/iu)
  }
  const listing = await client.request('tools/list', {})
  assert.doesNotMatch(JSON.stringify(listing), /data:image/u)
})
