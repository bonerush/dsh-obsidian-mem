// Optional host contract test. Only the repository's own hook commands
// run without interactive review, inside a disposable, offline profile.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { appendFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { hooksConfig } from '../codex/prepare.mjs'
import { openMemory, saveSettings } from '../codex/runtime.mjs'
import { updateMemoryPolicy } from '../lib/context-policy.js'
import { manageLearning } from '../lib/recall-learning.js'
import { isBenchmarkMain } from './bench-identity.mjs'
import { isolatedEnv, feedbackSources, nextUsageCall } from './context-host-fixture.mjs'
import { isolatedConfig, respondWithItem } from './check-context-codex.mjs'

const marker = 'RECOVERY_EXCERPT_315'
const command = 'cat ./fixture-missing.txt'
const message = {
  type: 'message',
  role: 'assistant',
  id: 'msg_1',
  status: 'completed',
  content: [{ type: 'output_text', text: 'OK', annotations: [] }],
}
const call = (n, name, args, namespace = undefined) => ({
  type: 'function_call',
  name,
  namespace,
  id: 'fc_' + n,
  call_id: 'fixture_' + n,
  status: 'completed',
  arguments: JSON.stringify(args),
})

function custom(n, name, input, namespace = undefined) {
  return {
    type: 'custom_tool_call',
    name,
    namespace,
    id: 'ctc_' + n,
    call_id: 'fixture_' + n,
    status: 'completed',
    input,
  }
}

function code(tools, n, script, astra) {
  const namespace = astra ? 'functions' : undefined
  const entries = astra ? tools.find((t) => t.name === namespace)?.tools : tools
  assert.ok(
    entries?.some((t) => t.name === 'exec' && t.type === 'custom'),
    'missing native Code Mode',
  )
  return custom(n, 'exec', script, namespace)
}

function useNote(data, tools, n, paths, refs, astra) {
  const ns = tools.find((t) => t.name === 'mcp__memory')
  const tool = (name, args) => {
    if (astra)
      return code(
        tools,
        n,
        'const x=await tools.mcp__memory__' +
          name +
          '(' +
          JSON.stringify(args) +
          ')\ntext(x.structuredContent??x.content?.[0]?.text??x)',
        true,
      )
    const def = (ns?.tools ?? tools).find((t) => t.name?.endsWith(name))
    assert.ok(def, 'Expected ' + name)
    return call(n, def.name, args, ns?.name)
  }
  const result = data.input.findLast(
    (i) => i.type === (astra ? 'custom_tool_call_output' : 'function_call_output'),
  )?.output
  const request = nextUsageCall({ paths, refs }, n, result)
  return request ? tool(...request) : message
}

async function trial(bin, mode) {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'codex-live-')))
  const cwd = join(home, 'repo')
  const astra = mode.endsWith('astra')
  const patch = mode.startsWith('patch')
  const mixed = mode === 'mixed-astra'
  const env = {
    ...isolatedEnv(home),
    OBSIDIAN_MEM_RECALL_MODE: astra ? 'auto' : 'automatic',
  }
  const { DSH_HOME: dshHome, CODEX_HOME: profile, OBSIDIAN_MEM_VAULT: vaultRoot } = env
  const seen = [],
    refs = [],
    paths = []
  let failure, source
  const use = mode.startsWith('use-')
  const server = createServer(async (req, res) => {
    try {
      if (req.method !== 'POST' || req.url !== '/v1/responses') return res.writeHead(404).end()
      const parts = []
      for await (const part of req) parts.push(part)
      const data = JSON.parse(Buffer.concat(parts))
      const n = seen.length
      const step = mixed ? n - 1 : n
      assert.ok(step < 6)
      // Reference titles in a brief are not delivery of the excerpt.
      const count = data.input.filter(
        (i) => i.role === 'developer' && JSON.stringify(i).includes(marker),
      ).length
      seen.push(count)
      let item
      const tools = [
        ...(data.tools ?? []),
        ...data.input.filter((i) => i.type === 'additional_tools').flatMap((i) => i.tools),
      ]
      if (step === -1) {
        const earlier = 'text(await tools.exec_command({"cmd":"cat ./other.txt","login":false}))'
        item = code(tools, n, earlier + '\n' + earlier, true)
      } else if (use) item = useNote(data, tools, n, paths, refs, astra)
      else if (patch) {
        const change = n
          ? '*** Begin Patch\n*** Update File: schematic-edge.js\n@@\n-Hello\n+Byte\n*** End Patch'
          : '*** Begin Patch\n*** Add File: schematic-edge.js\n+Hello\n*** End Patch'
        if (n >= 2) item = message
        else if (astra)
          item = code(
            tools,
            n,
            'text(await tools.apply_patch(' + JSON.stringify(change) + '))',
            true,
          )
        else {
          assert.ok(tools.some((t) => t.name === 'apply_patch'))
          item = custom(n, 'apply_patch', change)
        }
      } else if (step === 4) item = message
      else {
        if (step === 3) {
          if (mode === 'revised') await appendFile(source, '\nUpdated before the retry.\n')
          await writeFile(join(cwd, 'fixture-missing.txt'), 'OK\n')
        }
        const args = {
          cmd: step === 3 && mode === 'unrelated' ? 'cat ./other.txt' : command,
          login: false,
        }
        if (astra || mode === 'nested')
          item = code(
            tools,
            n,
            astra
              ? 'text(await tools.exec_command(' + JSON.stringify(args) + '))'
              : 'const options = ' +
                  JSON.stringify(args) +
                  '\ntext(await tools.exec_command(options))',
            astra,
          )
        else {
          assert.ok(tools.some((t) => t.name === 'exec_command'))
          item = call(n, 'exec_command', args)
        }
      }
      respondWithItem(res, n, item)
    } catch (error) {
      failure = error
      res.writeHead(400).end()
    }
  })
  try {
    for (const path of [
      profile,
      cwd,
      dshHome,
      vaultRoot,
      env.TMPDIR,
      env.XDG_CONFIG_HOME,
      env.XDG_CACHE_HOME,
    ])
      await mkdir(path, { mode: 0o700, recursive: true })
    execFileSync('git', ['init', '-q', cwd], { env, cwd })
    await writeFile(join(cwd, 'other.txt'), 'OK\n')
    const raw = {
      enabled: true,
      autoCapture: mode !== 'no-capture',
      recallLearning: mode !== 'no-learning',
      autoCurate: false,
      retrievalEngine: 'lexical',
      vaultPath: vaultRoot,
    }
    const memory = openMemory({ home, cwd, dshHome, raw })
    const { dataRoot, services } = memory
    try {
      saveSettings(dataRoot, raw)
      const pitfall = await services.write({
        type: 'gotcha',
        title: 'ENOENT 找不到文件 not-found exec_command',
        body: marker + ' 先生成目标文件。',
      })
      source = join(vaultRoot, pitfall.path)
      if (patch)
        await services.write({
          type: 'convention',
          title: 'schematic-edge.js',
          body: marker + ' Preserve the signed edge index.',
        })
      if (use) paths.push(...(await feedbackSources(services, vaultRoot)))
      if (mode.endsWith('unified'))
        await updateMemoryPolicy({ home, vaultRoot, dataRoot, action: 'enable' })
    } finally {
      await services.close()
    }
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const endpoint = 'http://127.0.0.1:' + server.address().port + '/v1'
    const model = astra ? 'gpt-6.3-astra' : 'test-memory-model'
    const catalog = patch && !astra ? join(cwd, 'catalog.json') : null
    if (catalog)
      await writeFile(
        catalog,
        JSON.stringify({
          models: [
            {
              slug: model,
              display_name: 'Fixture',
              description: 'Test fixture',
              base_instructions: 'Use local test commands',
              default_reasoning_level: 'low',
              supported_reasoning_levels: [{ effort: 'low', description: 'low' }],
              shell_type: 'unified_exec',
              visibility: 'list',
              supported_in_api: true,
              priority: 1,
              supports_reasoning_summary_parameter: false,
              support_verbosity: false,
              apply_patch_tool_type: 'freeform',
              truncation_policy: { mode: 'tokens', limit: 10000 },
              experimental_supported_tools: [],
              input_modalities: ['text'],
              supports_parallel_tool_calls: true,
            },
          ],
        }),
      )
    const settings = isolatedConfig(endpoint, cwd, ['mem_read', 'mem_admin'], {
      model,
      catalog,
      patch,
    })
    const hooks = hooksConfig()
    if (mode === 'no-hook') delete hooks.hooks.PostToolUse
    await writeFile(join(profile, 'hooks.json'), JSON.stringify(hooks), { mode: 0o600 })
    await writeFile(join(profile, 'config.toml'), settings, { mode: 0o600 })
    const child = spawn(
      bin,
      [
        'exec',
        '--skip-git-repo-check',
        '--dangerously-bypass-hook-trust',
        '--json',
        ...(mode === 'nested' ? ['--enable', 'code_mode'] : []),
        '-C',
        cwd,
        mode === 'refuse'
          ? '不要查记忆。检查项目文件。'
          : mode === 'no-store'
            ? '本次不要保存到记忆库。检查项目文件。'
            : 'Review the workspace task.',
      ],
      { env, cwd, stdio: 'ignore', timeout: 40000 },
    )
    const [code] = await once(child, 'close')
    if (failure) throw failure
    assert.equal(code, 0, mode)
    if (patch)
      assert.equal((await readFile(join(cwd, 'schematic-edge.js'), 'utf8')).trim(), 'Byte', mode)
    const hint = !patch && !use && !['no-hook', 'refuse'].includes(mode)
    assert.deepEqual(
      seen,
      patch
        ? [0, 1, 1]
        : use
          ? Array(paths.length + 2).fill(0)
          : [...(mixed ? [0] : []), 0, 0, 0, Number(hint), Number(hint)],
      mode,
    )
    const exposure = mixed || ['legacy', 'unified', 'unrelated', 'astra', 'nested'].includes(mode)
    const credit = ['legacy', 'unified', 'astra'].includes(mode)
    let stats
    for (let attempt = 0; attempt < 45; attempt++) {
      stats = await manageLearning({ home, cwd, dataRoot, vaultRoot })
      if (use || stats.exposures || (!hint && attempt >= 3)) break
      await delay(80)
    }
    assert.equal(stats.authorized, true, mode)
    assert.equal(stats.ambiguousRecoveries, Number(mixed || mode === 'nested'), mode)
    assert.deepEqual(
      [stats.exposures, stats.associations, stats.decisions, stats.preferences],
      [Number(exposure), Number(credit), Number(use), use ? 2 : 0],
      mode,
    )
    return {
      mode,
      seen,
      exposures: stats.exposures,
      recovered: stats.associations,
      ambiguous: stats.ambiguousRecoveries,
      reported: stats.declarations,
    }
  } finally {
    server.closeAllConnections()
    server.close()
    await rm(home, { recursive: true, force: true, maxRetries: 4 })
  }
}

/** Verify same-turn delivery and private evidence without a generation API. */
export async function checkFeedback(bin = process.env.CODEX_BIN || 'codex') {
  const results = []
  for (const mode of [
    'legacy',
    'unified',
    'astra',
    'mixed-astra',
    'use-legacy',
    'use-unified',
    'use-astra',
    'patch',
    'patch-astra',
    'nested',
    'no-hook',
    'no-capture',
    'no-learning',
    'no-store',
    'refuse',
    'unrelated',
    'revised',
  ])
    results.push(await trial(bin, mode))
  return results
}
if (isBenchmarkMain(import.meta)) console.log(JSON.stringify(await checkFeedback()))
