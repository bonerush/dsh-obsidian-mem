import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { validateConfig } from '../lib/config.js'
import { resolveDataRoot } from '../lib/paths.js'
import {
  ANTIGRAVITY_CONFIG_FILE,
  antigravityConfigPath,
  createSettingsEditor,
  loadEffectiveConfig,
  readDshPatchConfig,
  saveAntigravityConfig,
} from '../antigravity/config-store.mjs'

async function makeTempEnv() {
  const root = await fs.mkdtemp(join(tmpdir(), 'ag-config-test-'))
  const dshHome = join(root, 'dsh-home')
  const dataRoot = resolveDataRoot(dshHome)
  await fs.mkdir(dshHome, { recursive: true })
  return {
    root,
    dshHome,
    dataRoot,
    cleanup: () => fs.rm(root, { recursive: true, force: true }),
  }
}

test('defaults load cleanly when neither DSH nor Antigravity config exists', async () => {
  const env = await makeTempEnv()
  try {
    const loaded = await loadEffectiveConfig({
      dshHome: env.dshHome,
      dataRoot: env.dataRoot,
    })
    assert.equal(loaded.valid, true)
    assert.equal(loaded.error, null)
    assert.deepEqual(loaded.config, validateConfig(undefined))
    assert.equal(loaded.hasOverride, false)
    assert.equal(loaded.antigravityPath, join(env.dataRoot, ANTIGRAVITY_CONFIG_FILE))
  } finally {
    await env.cleanup()
  }
})

test('readDshPatchConfig inherits profile and home layers read-only without mutating DSH files', async () => {
  const env = await makeTempEnv()
  try {
    const profileDir = join(env.dshHome, 'profiles', 'desktop')
    await fs.mkdir(profileDir, { recursive: true })
    const profilePatch = [
      '# desktop profile',
      '- insert:',
      '    - id: obsidian-mem',
      '      name: dsh-obsidian-mem',
      '      config:',
      '        vaultPath: ~/Documents/custom-vault',
      '        briefBudgetChars: 4200',
      '        distill:',
      '          transport: http',
      '          endpoint: http://127.0.0.1:11434/v1',
      '          provider: local',
      '          model: qwen2.5:7b',
      '',
    ].join('\n')
    await fs.writeFile(join(profileDir, 'cordis.patch.yml'), profilePatch, 'utf8')
    const homePatch = [
      '- update:',
      '    id: obsidian-mem',
      '    config:',
      '      vaultPath: ~/Documents/home-vault',
      '      briefBudgetChars: 5100',
      '      distill:',
      '        transport: http',
      '        endpoint: http://127.0.0.1:11434/v1',
      '        provider: local',
      '        model: qwen2.5:14b',
      '',
    ].join('\n')
    await fs.writeFile(join(env.dshHome, 'cordis.patch.yml'), homePatch, 'utf8')

    const dsh = await readDshPatchConfig({ dshHome: env.dshHome })
    assert.equal(dsh.errors.length, 0)
    assert.equal(dsh.profile, 'desktop')
    assert.equal(dsh.config?.vaultPath, '~/Documents/home-vault')
    assert.equal(dsh.config?.briefBudgetChars, 5100)
    assert.equal(dsh.config?.distill?.model, 'qwen2.5:14b')

    const loaded = await loadEffectiveConfig({
      dshHome: env.dshHome,
      dataRoot: env.dataRoot,
    })
    assert.equal(loaded.valid, true)
    assert.equal(loaded.config?.vaultPath, '~/Documents/home-vault')
    assert.equal(loaded.config?.briefBudgetChars, 5100)
    assert.equal(loaded.config?.distill?.model, 'qwen2.5:14b')

    // DSH YAML files stayed byte-for-byte untouched
    assert.equal(await fs.readFile(join(profileDir, 'cordis.patch.yml'), 'utf8'), profilePatch)
    assert.equal(await fs.readFile(join(env.dshHome, 'cordis.patch.yml'), 'utf8'), homePatch)
  } finally {
    await env.cleanup()
  }
})

test('saveAntigravityConfig writes atomic 0600 JSON and overrides DSH config without editing DSH YAML', async () => {
  const env = await makeTempEnv()
  try {
    const profileDir = join(env.dshHome, 'profiles', 'web')
    await fs.mkdir(profileDir, { recursive: true })
    const initialYaml = [
      '- id: obsidian-mem',
      '  name: "@deepseek-ai/dsh-obsidian-mem:obsidian-mem"',
      '  config:',
      '    vaultPath: ~/Documents/dsh-vault',
      '    recallBudgetChars: 900',
      '',
    ].join('\n')
    await fs.writeFile(join(profileDir, 'cordis.patch.yml'), initialYaml, 'utf8')

    const nextConfig = validateConfig({
      vaultPath: '~/Documents/ag-vault',
      recallBudgetChars: 1200,
    })
    const saved = await saveAntigravityConfig({
      dataRoot: env.dataRoot,
      config: nextConfig,
    })
    assert.equal(saved.path, antigravityConfigPath(env.dataRoot))
    const stat = await fs.lstat(saved.path)
    assert.equal(stat.mode & 0o777, 0o600)

    const reloaded = await loadEffectiveConfig({
      dshHome: env.dshHome,
      dataRoot: env.dataRoot,
    })
    assert.equal(reloaded.valid, true)
    assert.equal(reloaded.hasOverride, true)
    assert.equal(reloaded.config?.vaultPath, '~/Documents/ag-vault')
    assert.equal(reloaded.config?.recallBudgetChars, 1200)
    assert.equal(await fs.readFile(join(profileDir, 'cordis.patch.yml'), 'utf8'), initialYaml)
  } finally {
    await env.cleanup()
  }
})

test('saveAntigravityConfig refuses unknown keys and symlinks', async () => {
  const env = await makeTempEnv()
  try {
    await assert.rejects(
      saveAntigravityConfig({
        dataRoot: env.dataRoot,
        config: { bogusFlag: true },
      }),
      /unknown/i,
    )

    await fs.mkdir(env.dataRoot, { recursive: true })
    const outside = join(env.root, 'outside.json')
    await fs.writeFile(outside, '{}', 'utf8')
    await fs.symlink(outside, antigravityConfigPath(env.dataRoot))

    const loaded = await loadEffectiveConfig({
      dshHome: env.dshHome,
      dataRoot: env.dataRoot,
    })
    assert.equal(loaded.valid, false)
    assert.match(loaded.error ?? '', /symlink/i)

    await assert.rejects(
      saveAntigravityConfig({
        dataRoot: env.dataRoot,
        config: { vaultPath: '~/Documents/safe' },
      }),
      /symlink/i,
    )
  } finally {
    await env.cleanup()
  }
})

test('createSettingsEditor integrates with lib/settings-route shape and calls onSaved', async () => {
  const env = await makeTempEnv()
  try {
    const savedEvents = []
    const editor = createSettingsEditor({
      dshHome: env.dshHome,
      dataRoot: env.dataRoot,
      packageName: 'dsh-obsidian-mem',
      onSaved: async (next) => {
        savedEvents.push(next.briefBudgetChars)
      },
    })

    const entries = editor.entries()
    assert.equal(entries.length, 1)
    assert.equal(entries[0].options.name, 'dsh-obsidian-mem')

    const rows = editor.configuration()
    assert.equal(rows.length, 1)
    assert.equal(rows[0].entry, entries[0])

    const updated = validateConfig({ briefBudgetChars: 3500 })
    await editor.edit(entries[0], () => updated)

    assert.deepEqual(savedEvents, [3500])
    const refreshedEntries = editor.entries()
    assert.equal(refreshedEntries[0].options.config.briefBudgetChars, 3500)
    const reloaded = await loadEffectiveConfig({
      dshHome: env.dshHome,
      dataRoot: env.dataRoot,
    })
    assert.equal(reloaded.config?.briefBudgetChars, 3500)
  } finally {
    await env.cleanup()
  }
})
