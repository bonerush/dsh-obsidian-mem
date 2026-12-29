// Optional DSH host probe. The linked package and the profile exist only
// under the disposable DSH_HOME. No model credentials or user vault.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isBenchmarkMain } from './bench-identity.mjs'
import { locations, markers, modes, checkCase, runIsolatedHost } from './context-host-fixture.mjs'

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

function responder(records, query) {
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
      let name
      if (available.length) {
        assert.deepEqual(available, names)
        const n = records.length
        assert(n < 3)
        const value = n === 0 ? messages : messages.findLast((m) => m.role === 'tool')?.content
        assert.ok(value)
        records.push(markers(value))
        name = ['mem_brief', 'mem_search'][n]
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
      if (name) {
        emit({
          role: 'assistant',
          tool_calls: [
            {
              index: 0,
              id: 'sample_' + records.length,
              type: 'function',
              function: { name, arguments: JSON.stringify(name === 'mem_search' ? { query } : {}) },
            },
          ],
        })
      } else emit({ role: 'assistant', content: 'OK' })
      emit({}, name ? 'tool_calls' : 'stop')
      res.end('data: [DONE]\n\n')
    } catch {
      records.push('unexpected request')
      res.writeHead(400).end()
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

async function runCase(i, cwd, environment, query, phase) {
  const records = [],
    server = responder(records, query)
  const env = {
    ...environment,
    SYNTHETIC_TEST_TOKEN: 'dummy-local-only',
    OBSIDIAN_MEM_RECALL_MODE: modes[i],
  }
  try {
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const baseURL = 'http://127.0.0.1:' + server.address().port + '/v1'
    const patch = join(env.HOME, 'probe-' + i + (phase?.name ?? '') + '.yaml')
    await writeFile(patch, JSON.stringify(fixture(baseURL, env.OBSIDIAN_MEM_VAULT)), {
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
    assert.equal(code, 0, locations[i])
    return checkCase(i, records, phase)
  } finally {
    server.closeAllConnections()
    server.close()
  }
}

/** Run the installed DSH binary with a clean profile and an isolated linked checkout. */
export function verifyDsh() {
  return runIsolatedHost(({ env, work }) => {
    const version = cli(env, work, '--version')
    cli(env, work, '--profile', 'preview', '--from-default-profile', 'headless', '--dump-config')
    cli(env, work, 'plugin', '--profile', 'preview', 'add', 'link:' + checkout)
    return version
  }, runCase)
}
if (isBenchmarkMain(import.meta)) console.log(JSON.stringify(await verifyDsh(), null, 2))
