// Optional DSH host probe. The linked package and the profile exist only
// under the disposable DSH_HOME. No model credentials or user vault.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { writeFile, mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isBenchmarkMain } from './bench-identity.mjs'
import { tmpdir } from 'node:os'
import { openMemory } from '../codex/runtime.mjs'
import { manageLearning } from '../lib/recall-learning.js'
import { updateMemoryPolicy } from '../lib/context-policy.js'
import {
  markers,
  modes,
  checkCase,
  runIsolatedHost,
  isolatedEnv,
  feedbackSources,
  nextUsageCall,
} from './context-host-fixture.mjs'

const checkout = fileURLToPath(new URL('../', import.meta.url))
const bin = process.env.DSH_BIN || 'dsh'
const names = ['mem_admin', 'mem_brief', 'mem_log', 'mem_read', 'mem_search', 'mem_write']

function cli(env, cwd, ...args) {
  return execFileSync(bin, args, {
    cwd,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    encoding: 'utf8',
    timeout: 30000,
  }).trim()
}

function responder(next, onError) {
  let count = 0
  return createServer(async (req, res) => {
    try {
      if (req.url !== '/v1/chat/completions' || req.method !== 'POST')
        return res.writeHead(404).end()
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      const { model, messages, tools = [] } = JSON.parse(Buffer.concat(chunks).toString())
      const available = tools
        .map((t) => t.function.name)
        .filter((n) => n.startsWith('mem_'))
        .sort()
      let request
      if (available.length) {
        assert.deepEqual(available, names)
        const n = count++
        assert(n < 6)
        const value = n === 0 ? messages : messages.findLast((m) => m.role === 'tool')?.content
        assert.ok(value)
        request = next(n, value)
      } else {
        // Automatic title generation is a separate model request.
        assert(!markers(messages).some(Boolean))
      }
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
      const emit = (delta, finish_reason = null) =>
        res.write(
          'data: ' +
            JSON.stringify({
              id: 'chatcmpl-fixture',
              object: 'chat.completion.chunk',
              created: Math.floor(Date.now() / 1000),
              model,
              choices: [{ index: 0, delta, finish_reason }],
            }) +
            '\n\n',
        )
      if (request) {
        const [name, args] = request
        emit({
          role: 'assistant',
          tool_calls: [
            {
              index: 0,
              id: 'sample_' + count,
              type: 'function',
              function: { name, arguments: JSON.stringify(args) },
            },
          ],
        })
      } else emit({ role: 'assistant', content: 'OK' })
      emit({}, request ? 'tool_calls' : 'stop')
      res.end('data: [DONE]\n\n')
    } catch (error) {
      onError(error)
      if (!res.headersSent) res.writeHead(400)
      res.end()
    }
  })
}

function fixture(baseURL, vaultPath) {
  return [
    { id: 'agent-default-model', config: { provider: 'memory-loopback', model: 'case-1' } },
    {
      id: 'llm-pi-ai',
      config: {
        providers: {
          'memory-loopback': {
            apiKeyEnv: 'SYNTHETIC_TEST_TOKEN',
            displayName: 'Synthetic fixture',
            api: 'openai-completions',
            baseURL,
            models: [
              {
                id: 'case-1',
                name: 'case-1',
                input: ['text'],
                contextWindow: 131072,
                maxTokens: 4096,
              },
            ],
          },
        },
      },
    },
    {
      id: 'obsidian-mem',
      config: {
        enabled: true,
        vaultPath,
        autoCapture: false,
        autoCurate: false,
        initGitOnCreate: false,
        indexBackend: 'sqlite',
      },
    },
  ]
}

async function runPrompt({ cwd, environment, mode, name, config, next }) {
  let failure
  const server = responder(next, (error) => {
    failure ??= error
  })
  const env = {
    ...environment,
    SYNTHETIC_TEST_TOKEN: 'dummy-local-only',
    OBSIDIAN_MEM_RECALL_MODE: mode,
  }
  try {
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const baseURL = 'http://127.0.0.1:' + server.address().port + '/v1'
    const patch = join(env.HOME, 'probe-' + name + '.yaml')
    const profile = fixture(baseURL, env.OBSIDIAN_MEM_VAULT)
    Object.assign(profile.find((p) => p.id === 'obsidian-mem').config, config)
    await writeFile(patch, JSON.stringify(profile), {
      mode: 0o600,
      flag: 'wx',
    })
    const args = ['--profile', 'preview', '--patch', patch]
    const dump = cli(env, cwd, ...args, '--dump-config')
    assert(dump.includes(baseURL) && dump.includes(env.OBSIDIAN_MEM_VAULT))
    const child = spawn(
      bin,
      [...args, '--approval-policy', 'never', '--json', 'Inspect current progress.'],
      { env, cwd, timeout: 40000, stdio: 'ignore' },
    )
    const [code] = await once(child, 'close')
    if (failure) throw failure
    assert.equal(code, 0, name)
  } finally {
    server.closeAllConnections()
    server.close()
  }
}

function install({ env, work }) {
  const version = cli(env, work, '--version')
  cli(env, work, '--profile', 'preview', '--from-default-profile', 'headless', '--dump-config')
  cli(env, work, 'plugin', '--profile', 'preview', 'add', 'link:' + checkout)
  return version
}

/** Run the installed DSH binary with a clean profile and an isolated linked checkout. */
export function verifyDsh() {
  return runIsolatedHost(install, async (i, cwd, environment, query, phase) => {
    const records = []
    await runPrompt({
      cwd,
      environment,
      mode: modes[i],
      name: i + (phase?.name ?? ''),
      next(n, value) {
        assert(n < 3)
        records.push(markers(value))
        return [
          ['mem_brief', {}],
          ['mem_search', { query }],
        ][n]
      },
    })
    return checkCase(i, records, phase)
  })
}

async function checkUsage(mode) {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'memory-dsh-use-')))
  const env = isolatedEnv(home)
  const cwd = join(home, 'repo')
  const { DSH_HOME: dshHome, OBSIDIAN_MEM_VAULT: vaultRoot } = env
  try {
    for (const dir of [
      cwd,
      dshHome,
      vaultRoot,
      env.CODEX_HOME,
      env.TMPDIR,
      env.XDG_CONFIG_HOME,
      env.XDG_CACHE_HOME,
    ])
      await mkdir(dir, { recursive: true, mode: 0o700 })
    execFileSync('git', ['init', '-q', cwd], { cwd: home, env })
    const version = install({ env, work: cwd })
    const memory = openMemory({
      home,
      cwd,
      dshHome,
      vaultPath: vaultRoot,
      raw: { enabled: true, autoCapture: false, autoCurate: false },
    })
    const location = { home, vaultRoot, dataRoot: memory.dataRoot }
    const enabled = mode !== 'no-learning'
    let paths
    try {
      if (mode !== 'legacy')
        for (const action of ['enable', 'enable-capture'])
          await updateMemoryPolicy({ ...location, action })
      paths = await feedbackSources(memory.services, vaultRoot)
    } finally {
      await memory.services.close()
    }
    const refs = []
    let steps = 0
    await runPrompt({
      cwd,
      environment: env,
      mode: 'automatic',
      name: mode,
      config: { autoCapture: true, autoReview: false, recallLearning: enabled },
      next(n, value) {
        steps++
        return nextUsageCall({ paths, refs, enabled }, n, value)
      },
    })
    assert.equal(steps, enabled ? 5 : 4)
    const counts = await manageLearning({ ...location, cwd })
    assert.deepEqual(
      [counts.declarations, counts.decisions, counts.preferences, counts.associations],
      enabled ? [3, 1, 2, 0] : [0, 0, 0, 0],
    )
    return { mode, version, steps, references: refs.length, recorded: counts.declarations }
  } finally {
    await rm(home, { recursive: true, force: true, maxRetries: 4 })
  }
}

/** Exercise actual DSH tool-result projection, including disabled feedback. */
export async function verifyDshFeedback() {
  const results = []
  for (const mode of ['legacy', 'unified', 'no-learning']) results.push(await checkUsage(mode))
  return results
}

if (isBenchmarkMain(import.meta)) {
  const verify = process.argv.includes('--feedback') ? verifyDshFeedback : verifyDsh
  console.log(JSON.stringify(await verify(), null, 2))
}
