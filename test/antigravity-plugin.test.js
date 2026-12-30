import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  ALLOWED_PLUGIN_KEYS,
  PLUGIN_SOURCE_DIR,
  hooksConfig,
  installPlugin,
  mcpConfig,
  prepareCheckout,
  problems,
} from '../antigravity/prepare.mjs'

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..')

test('plugin bundle manifest and schemas adhere strictly to Antigravity specs', async () => {
  const manifestPath = join(PLUGIN_SOURCE_DIR, 'plugin.json')
  const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'))
  assert.equal(manifest.name, 'obsidian-mem')
  const logo = await fs.readFile(join(PLUGIN_SOURCE_DIR, manifest.logo), 'utf8')
  assert.match(logo, /prefers-color-scheme:\s*dark/u)
  assert.match(logo, /#909090/u)
  assert.match(logo, /#a3a3a3/iu)
  for (const [, r, g, b] of logo.matchAll(/#([a-f0-9]{2})([a-f0-9]{2})([a-f0-9]{2})/giu))
    assert.ok(r === g && g === b)
  assert.doesNotMatch(logo, /<script|<image|href=|url\(/iu)
  for (const key of Object.keys(manifest)) {
    assert.ok(ALLOWED_PLUGIN_KEYS.has(key), `unexpected plugin.json key: ${key}`)
  }

  const sidecarPath = join(PLUGIN_SOURCE_DIR, 'sidecars', 'memory-panel', 'sidecar.json')
  const sidecar = JSON.parse(await fs.readFile(sidecarPath, 'utf8'))
  assert.equal(sidecar.has_web_ui, true)
  assert.equal(sidecar.ui_config?.views?.[0]?.entrypoint, 'SIDECAR_UI_ENTRYPOINT_AUX_PANE')

  const mcp = mcpConfig({ nodePath: '/custom/node' })
  assert.equal(mcp.mcpServers['obsidian-mem'].command, '/custom/node')
  assert.equal(mcp.mcpServers['obsidian-mem'].args[0], join(REPO, 'antigravity', 'server.mjs'))

  const hooks = hooksConfig({ nodePath: '/custom/node' })
  const group = hooks['obsidian-mem']
  assert.ok(Array.isArray(group.SessionStart))
  assert.ok(Array.isArray(group.PreInvocation))
  assert.ok(Array.isArray(group.Stop))
  assert.ok(Array.isArray(group.PostToolUse))
  assert.equal(group.PostToolUse[0].matcher, '*')
  assert.match(group.PreInvocation[0].command, /hooks\.mjs/)
})

test('prepareCheckout and installPlugin write runnable plugin bundles passing --check', async () => {
  const checkoutTargets = [
    join(PLUGIN_SOURCE_DIR, 'mcp_config.json'),
    join(PLUGIN_SOURCE_DIR, 'hooks.json'),
    join(PLUGIN_SOURCE_DIR, 'sidecars', 'memory-panel', 'main.mjs'),
    join(PLUGIN_SOURCE_DIR, 'skills', 'obsidian-mem', 'SKILL.md'),
    join(PLUGIN_SOURCE_DIR, 'skills', 'obsidian-mem', 'references', 'protocol.md'),
  ]
  const snapshots = await Promise.all(
    checkoutTargets.map(async (target) => {
      try {
        return { target, existed: true, bytes: await fs.readFile(target) }
      } catch (error) {
        if (error?.code === 'ENOENT') return { target, existed: false, bytes: null }
        throw error
      }
    }),
  )

  let tempRoot = null
  try {
    await prepareCheckout()
    assert.deepEqual(await problems(), [])

    const checkOut = execFileSync(
      process.execPath,
      [join(REPO, 'antigravity', 'prepare.mjs'), '--check'],
      {
        cwd: REPO,
        encoding: 'utf8',
      },
    )
    assert.match(checkOut, /ok/i)

    tempRoot = await fs.mkdtemp(join(tmpdir(), 'ag-install-test-'))
    const targetDir = join(tempRoot, 'plugins', 'obsidian-mem')
    await installPlugin({ targetDir })
    assert.deepEqual(await problems({ targetDir }), [])

    for (const rel of [
      'plugin.json',
      'README.md',
      'assets/logo.svg',
      'rules/AGENTS.md',
      'skills/obsidian-mem/SKILL.md',
      'mcp_config.json',
      'hooks.json',
      'sidecars/memory-panel/package.json',
      'sidecars/memory-panel/sidecar.json',
      'sidecars/memory-panel/main.mjs',
    ]) {
      assert.equal(existsSync(join(targetDir, rel)), true, `missing installed file ${rel}`)
    }

    const installedMain = await fs.readFile(
      join(targetDir, 'sidecars', 'memory-panel', 'main.mjs'),
      'utf8',
    )
    assert.match(installedMain, /panel-host\.mjs/)
    assert.match(installedMain, /sidecar_sdk/)

    const canonicalSkill = await fs.readFile(
      join(REPO, 'skills', 'obsidian-mem', 'SKILL.md'),
      'utf8',
    )
    const installedSkill = await fs.readFile(
      join(targetDir, 'skills', 'obsidian-mem', 'SKILL.md'),
      'utf8',
    )
    assert.equal(installedSkill, canonicalSkill)
    const reference = 'skills/obsidian-mem/references/protocol.md'
    const deployed = join(targetDir, reference)
    assert.deepEqual(await fs.readFile(deployed), await fs.readFile(join(REPO, reference)))
    await fs.writeFile(deployed, '# stale')
    assert.ok((await problems({ targetDir })).some((line) => line.includes('protocol.md')))
    await fs.rm(deployed)
    assert.ok((await problems({ targetDir })).some((line) => line.includes('protocol.md')))

    const installedRules = await fs.readFile(join(targetDir, 'rules', 'AGENTS.md'), 'utf8')
    assert.match(installedRules, /习惯：/)
    assert.match(installedRules, /ask the user whether to bind/i)
  } finally {
    if (tempRoot !== null) {
      await fs.rm(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    }
    for (const entry of snapshots) {
      if (entry.existed) {
        await fs.mkdir(dirname(entry.target), { recursive: true })
        await fs.writeFile(entry.target, entry.bytes)
      } else {
        await fs.rm(entry.target, { force: true, maxRetries: 10, retryDelay: 100 })
      }
    }
  }
})
