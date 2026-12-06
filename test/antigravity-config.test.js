import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { promises as fs } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { validateConfig } from '../lib/config.js'
import { enqueueTurn } from '../lib/capture.js'
import { resolveDataRoot } from '../lib/paths.js'
import { queueRootFor, readPendingJobs } from '../lib/pending.js'
import { bootstrapVault, resolveBinding } from '../lib/vault.js'
import {
  ANTIGRAVITY_CONFIG_FILE,
  antigravityConfigPath,
  createSettingsEditor,
  loadEffectiveConfig,
  readDshPatchConfig,
  saveAntigravityConfig,
} from '../antigravity/config-store.mjs'
import {
  applyRetrievalCredentialEnv,
  buildDistillRoute,
  resolveModelEnvironment,
} from '../antigravity/credentials.mjs'
import { drainAntigravityQueue, wakeQueueWorker } from '../antigravity/worker.mjs'
import { assertPrivateFile, skipWithoutFileSymlink } from './platform-capabilities.js'

async function makeTempEnv() {
  const root = await fs.mkdtemp(join(tmpdir(), 'ag-config-test-'))
  const dshHome = join(root, 'dsh-home')
  const dataRoot = resolveDataRoot(dshHome)
  await fs.mkdir(dshHome, { recursive: true })
  return {
    root,
    dshHome,
    dataRoot,
    cleanup: () => fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }),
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
    await assertPrivateFile(saved.path, 0o600)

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

test('saveAntigravityConfig refuses unknown keys', async () => {
  const env = await makeTempEnv()
  try {
    await assert.rejects(
      saveAntigravityConfig({
        dataRoot: env.dataRoot,
        config: { bogusFlag: true },
      }),
      /unknown/i,
    )
  } finally {
    await env.cleanup()
  }
})

test(
  'saveAntigravityConfig and loadEffectiveConfig refuse symlinks',
  { skip: skipWithoutFileSymlink() },
  async () => {
    const env = await makeTempEnv()
    try {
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
  },
)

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

test('readDshPatchConfig ignores unrelated !!js YAML tags without emitting warnings', async () => {
  const env = await makeTempEnv()
  const warnings = []
  const onWarning = (w) => warnings.push(w)
  process.on('warning', onWarning)
  try {
    const profileDir = join(env.dshHome, 'profiles', 'desktop')
    await fs.mkdir(profileDir, { recursive: true })
    await fs.writeFile(
      join(profileDir, 'cordis.patch.yml'),
      [
        '- insert:',
        '    - id: better-sidebar',
        '      config:',
        '        shell: !!js >',
        '          function noop() {}',
        '    - id: obsidian-mem',
        '      config:',
        '        vaultPath: ~/Documents/tag-safe-vault',
      ].join('\n'),
      'utf8',
    )
    const dsh = await readDshPatchConfig({ dshHome: env.dshHome })
    assert.equal(dsh.errors.length, 0)
    assert.equal(dsh.config?.vaultPath, '~/Documents/tag-safe-vault')
    await new Promise((r) => setTimeout(r, 20))
    assert.equal(
      warnings.some((w) => w.name === 'YAMLWarning'),
      false,
    )
  } finally {
    process.off('warning', onWarning)
    await env.cleanup()
  }
})

test('credentials and worker drain queued jobs using $DSH_HOME/.credentials.yaml without leaking secrets', async () => {
  const env = await makeTempEnv()
  const repoDir = join(env.root, 'repo')
  const vaultRoot = join(env.root, 'vault')
  await fs.mkdir(repoDir, { recursive: true })
  await fs.mkdir(vaultRoot, { recursive: true })
  execFileSync('git', ['init', '-q'], { cwd: repoDir })

  let seenAuth = null
  const mockLlm = createServer((req, res) => {
    seenAuth = req.headers.authorization ?? null
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    const payload = JSON.stringify({
      items: [
        {
          type: 'decision',
          title: 'Use DSH credential store in Antigravity worker',
          body: 'Confirmed HTTP distill route reads .credentials.yaml cleanly.',
          tags: ['antigravity'],
          confidence: 0.9,
          assertion: 'stated',
          status: 'accepted',
          supersedesId: null,
          evidenceSeqs: [2],
        },
      ],
    })
    res.write(
      `data: ${JSON.stringify({ choices: [{ delta: { content: payload }, finish_reason: 'stop' }] })}\n\n`,
    )
    res.write('data: [DONE]\n\n')
    res.end()
  })

  await new Promise((resolveListen) => mockLlm.listen(0, '127.0.0.1', resolveListen))
  const port = mockLlm.address().port

  try {
    await fs.writeFile(
      join(env.dshHome, '.credentials.yaml'),
      'refs:\n  TEST_DISTILL_KEY: "secret-from-dsh-creds"\n  TEST_EMBED_KEY: "secret-embed-key"\n',
      'utf8',
    )
    const config = validateConfig({
      vaultPath: vaultRoot,
      autoCapture: true,
      autoCurate: false,
      distill: {
        transport: 'http',
        endpoint: `http://127.0.0.1:${port}/v1`,
        egress: 'loopback',
        apiStyle: 'openai-chat',
        apiKeyEnv: 'TEST_DISTILL_KEY',
        model: 'test-model',
        provider: 'test-provider',
      },
      retrievalProvider: {
        enabled: true,
        egress: 'loopback',
        endpoint: 'http://127.0.0.1:8790',
        apiStyle: 'embed',
        apiKeyEnv: 'TEST_EMBED_KEY',
        model: 'test-embed',
        dimensions: 1024,
      },
    })
    await saveAntigravityConfig({ dataRoot: env.dataRoot, config })

    const resolvedEnv = resolveModelEnvironment(config, {
      dshHome: env.dshHome,
      home: env.root,
      env: {},
    })
    assert.equal(resolvedEnv.TEST_DISTILL_KEY, 'secret-from-dsh-creds')
    assert.equal(resolvedEnv.TEST_EMBED_KEY, 'secret-embed-key')
    assert.match(resolvedEnv.NO_PROXY, /127\.0\.0\.1/)

    const targetEnv = {}
    applyRetrievalCredentialEnv(config, {
      dshHome: env.dshHome,
      home: env.root,
      targetEnv,
    })
    assert.equal(targetEnv.TEST_EMBED_KEY, 'secret-embed-key')

    const route = buildDistillRoute(config, { dshHome: env.dshHome, home: env.root, env: {} })
    assert.ok(route)

    const binding = await resolveBinding({
      cwd: repoDir,
      vaultRoot,
      mode: 'local',
      dataRoot: env.dataRoot,
      home: env.root,
    })
    await bootstrapVault(binding, { dataRoot: env.dataRoot, home: env.root })

    await enqueueTurn({
      session: {
        header: { id: 'sess-worker-1', cwd: repoDir },
        events: [
          { seq: 1, type: 'turn/start', data: { turn: 1 } },
          {
            seq: 2,
            type: 'user/message',
            data: {
              turn: 1,
              source: { kind: 'user' },
              content: [{ type: 'text', text: 'Document the credential decision cleanly.' }],
            },
          },
          {
            seq: 3,
            type: 'assistant/message',
            data: {
              turn: 1,
              message: {
                role: 'assistant',
                content: [{ type: 'text', text: 'Resolved via .credentials.yaml cleanly.' }],
              },
            },
          },
          { seq: 4, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
        ],
      },
      event: { seq: 4, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
      binding,
      queueRoot: queueRootFor(env.dataRoot),
      config,
    })

    const drained = await drainAntigravityQueue({
      dshHome: env.dshHome,
      dataRoot: env.dataRoot,
      home: env.root,
      env: {},
      debounceMs: 0,
      maxPasses: 2,
    })
    assert.equal(drained.ran, true)
    assert.equal(drained.completed, 1)
    assert.equal(seenAuth, 'Bearer secret-from-dsh-creds')

    const after = await readPendingJobs(queueRootFor(env.dataRoot))
    assert.equal(after.jobs.length, 0)

    let spawnedArgs = null
    const woke = wakeQueueWorker({
      dshHome: env.dshHome,
      dataRoot: env.dataRoot,
      home: env.root,
      config,
      env: {},
      spawnImpl: (_cmd, args, opts) => {
        spawnedArgs = { args, opts }
        return { unref() {} }
      },
    })
    assert.equal(woke, true)
    assert.equal(spawnedArgs.opts.detached, true)
    assert.equal(spawnedArgs.opts.env.TEST_DISTILL_KEY, 'secret-from-dsh-creds')
  } finally {
    await new Promise((resolveClose) => mockLlm.close(resolveClose))
    await env.cleanup()
  }
})
