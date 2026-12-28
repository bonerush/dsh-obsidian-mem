import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { mcpConfig } from '../codex/prepare.mjs'

const generator = fileURLToPath(new URL('../scripts/prepare-codex-on-demand.mjs', import.meta.url))
function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'codex-ondemand-'))
  t.after(() => rmSync(home, { force: true, recursive: true }))
  const destination = join(home, 'Reading profile 空间')
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    CODEX_HOME: join(home, 'codex'),
    DSH_HOME: join(home, 'dsh'),
  }
  const run = (...args) =>
    spawnSync(process.execPath, [generator, ...args], { cwd: home, env, encoding: 'utf8' })
  return { home, env, destination, run }
}

test('the project is chosen by the host, never by the installed checkout location', () => {
  const server = mcpConfig().mcpServers['obsidian-mem']
  assert.ok(isAbsolute(server.args[0]))
  assert.ok(!Object.hasOwn(server, 'cwd'))
  assert.ok(server.env_vars.includes('OBSIDIAN_MEM_CWD'))
  assert.ok(!Object.hasOwn(server, 'enabled_tools'))
})

test('the on-demand marketplace exposes only the two manual reads and no automatic entry points', (t) => {
  const { home, destination, env, run } = fixture(t)
  const p = run(destination, '--no-stop')
  assert.equal(p.status, 0, p.stderr)
  assert.deepEqual(readdirSync(home), ['Reading profile 空间'])
  assert.ok(!existsSync(env.CODEX_HOME) && !existsSync(env.DSH_HOME))
  const manifest = JSON.parse(
    readFileSync(join(destination, '.agents/plugins/marketplace.json'), 'utf8'),
  )
  assert.equal(manifest.name, 'project-recall-local')
  assert.equal(manifest.plugins.length, 1)
  const [entry] = manifest.plugins
  assert.equal(entry.name, 'project-recall')
  assert.deepEqual(entry.source, { source: 'local', path: './plugins/project-recall' })
  const plugin = join(destination, entry.source.path)
  assert.deepEqual(readdirSync(plugin), ['.mcp.json'])
  const data = JSON.parse(readFileSync(join(plugin, '.mcp.json'), 'utf8'))
  const server = data.mcpServers['obsidian-mem']
  assert.deepEqual(server.enabled_tools, ['mem_search', 'mem_read'])
  assert.ok(!server.env_vars.includes('OBSIDIAN_MEM_DISTILL_API_KEY'))
  assert.ok(!Object.hasOwn(server, 'cwd'))
  assert.deepEqual(server.args, mcpConfig().mcpServers['obsidian-mem'].args)
})
test('a generation request neither overwrites an existing folder nor selects a default destination', (t) => {
  const { home, destination, run } = fixture(t)
  assert.notEqual(run().status, 0)
  assert.notEqual(run(destination, 'extra').status, 0)
  assert.deepEqual(readdirSync(home), [])
  const p = run(destination)
  assert.equal(p.status, 0, p.stderr)
  const path = join(destination, 'plugins/project-recall/.mcp.json')
  writeFileSync(path, 'preserve this file')
  assert.notEqual(run(destination).status, 0)
  assert.equal(readFileSync(path, 'utf8'), 'preserve this file')
})

test('the fixed reader keeps Stop independent of read hooks and only prints a guide', (t) => {
  const { destination, run, home } = fixture(t)
  const p = run(destination)
  assert.equal(p.status, 0, p.stderr)
  const hooks = JSON.parse(
    readFileSync(join(destination, 'plugins/project-recall/hooks/hooks.json'), 'utf8'),
  )
  assert.deepEqual(Object.keys(hooks.hooks), ['Stop'])
  assert.match(hooks.hooks.Stop[0].hooks[0].command, /stop[.]mjs/)
  assert.match(
    readFileSync(join(destination, 'AGENTS.example.md'), 'utf8'),
    /用户禁止.*mem_search.*mem_read/s,
  )
  assert.ok(!existsSync(join(home, 'AGENTS.md')))
  assert.ok(!existsSync(join(destination, 'AGENTS.md')))
})
