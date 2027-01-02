// Optional Codex CLI integration probe. Run only with a vetted checkout and
// CLI. All hook commands come from this checkout. No installation,
// model credentials, persistent user settings or real workspaces are used.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { hooksConfig, mcpConfig } from '../codex/prepare.mjs'
import { isBenchmarkMain } from './bench-identity.mjs'
import { markers, modes, checkCase, runIsolatedHost } from './context-host-fixture.mjs'

/** Local-only provider and an explicit allowlist for scripted MCP calls. */
export function isolatedConfig(
  url,
  workspace,
  tools = ['mem_brief', 'mem_search'],
  { model = 'test-memory-model', catalog = null, patch = false } = {},
) {
  const mcp = mcpConfig().mcpServers['obsidian-mem']
  return [
    'model = ' + JSON.stringify(model),
    ...(catalog ? ['model_catalog_json = ' + JSON.stringify(catalog)] : []),
    'model_provider = "local_stub"',
    'approval_policy = "never"',
    patch ? 'sandbox_mode = "workspace-write"' : 'sandbox_mode = "read-only"',
    'check_for_update_on_startup = false',
    '[analytics]',
    'enabled = false',
    '[model_providers.local_stub]',
    'name = "Local test fixture"',
    'base_url = ' + JSON.stringify(url),
    'wire_api = "responses"',
    'request_max_retries = 0',
    'stream_max_retries = 0',
    'requires_openai_auth = false',
    '[mcp_servers.memory]',
    'command = ' + JSON.stringify(mcp.command),
    'args = ' + JSON.stringify(mcp.args),
    'env_vars = ' + JSON.stringify(mcp.env_vars),
    'required = true',
    'enabled_tools = ' + JSON.stringify(tools),
    ...tools.flatMap((name) => [
      '[mcp_servers.memory.tools.' + name + ']',
      'approval_mode = "approve"',
    ]),
    '[projects.' + JSON.stringify(workspace) + ']',
    'trust_level = "trusted"',
  ].join('\n')
}

/** Return one deterministic item using the real Responses streaming shape. */
export function respondWithItem(res, n, item) {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
  const send = (type, detail) =>
    res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...detail }) + '\n\n')
  const id = 'resp_' + (n + 1)
  send('response.created', {
    response: { id, object: 'response', status: 'in_progress', output: [] },
  })
  send('response.output_item.done', { output_index: 0, item })
  send('response.completed', {
    response: {
      id,
      object: 'response',
      status: 'completed',
      output: [item],
      usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
    },
  })
  res.end('data: [DONE]\n\n')
}

// A deterministic Responses endpoint emits exactly two read calls and a
// final message. Only success flags leave the temporary harness.
function responder(results, query) {
  return createServer(async (req, res) => {
    try {
      if (req.method !== 'POST' || req.url !== '/v1/responses') return res.writeHead(404).end()
      const parts = []
      for await (const part of req) parts.push(part)
      const data = JSON.parse(Buffer.concat(parts).toString())
      const n = results.length
      assert(n < 3)
      const ns = data.tools.find((t) => t.name === 'mcp__memory')
      const tools = ns?.tools ?? data.tools
      const name = ['mem_brief', 'mem_search'][n]
      const tool = tools.find((t) => t.name?.endsWith(name))
      if (name) assert(tool, 'Expected memory tools')
      const value =
        n === 0 ? data.input : data.input.findLast((x) => x.type === 'function_call_output')?.output
      assert(value)
      results.push(markers(value))
      const item = name
        ? {
            type: 'function_call',
            call_id: 'call_' + n,
            id: 'fc_' + n,
            status: 'completed',
            namespace: ns?.name,
            name: tool.name,
            arguments: JSON.stringify(n === 0 ? {} : { query }),
          }
        : {
            type: 'message',
            role: 'assistant',
            id: 'msg_1',
            status: 'completed',
            content: [{ type: 'output_text', text: 'OK', annotations: [] }],
          }
      respondWithItem(res, n, item)
    } catch {
      res.writeHead(400).end()
    }
  })
}

async function runCase(i, cwd, env, query, phase) {
  const responses = []
  const server = responder(responses, query)
  try {
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const url = 'http://127.0.0.1:' + server.address().port + '/v1'
    await writeFile(join(env.CODEX_HOME, 'config.toml'), isolatedConfig(url, cwd), { mode: 0o600 })
    const child = spawn(
      'codex',
      [
        'exec',
        '--ephemeral',
        '--skip-git-repo-check',
        '--dangerously-bypass-hook-trust',
        '--json',
        '-C',
        cwd,
        'Inspect current progress.',
      ],
      {
        env: { ...env, OBSIDIAN_MEM_RECALL_MODE: modes[i] },
        cwd,
        stdio: 'ignore',
        timeout: 40000,
      },
    )
    const [code] = await once(child, 'close')
    assert.equal(code, 0, 'The isolated CLI exited before completing the scripted turn')
    return checkCase(i, responses, phase)
  } finally {
    server.closeAllConnections()
    server.close()
  }
}

/** Verify real command invocation, hook delivery and MCP directory selection,
 * independently of the behavior of any particular language model. */
export async function verifyCodex() {
  return runIsolatedHost(async ({ home, env }) => {
    const version = execFileSync('codex', ['--version'], {
      env,
      cwd: home,
      encoding: 'utf8',
    }).trim()
    await writeFile(join(env.CODEX_HOME, 'hooks.json'), JSON.stringify(hooksConfig()), {
      mode: 0o600,
      flag: 'wx',
    })
    return version
  }, runCase)
}
if (isBenchmarkMain(import.meta)) console.log(JSON.stringify(await verifyCodex(), null, 2))
