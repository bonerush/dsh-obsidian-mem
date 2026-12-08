#!/usr/bin/env node
// Prepare the local Codex marketplace: skill, MCP server, SessionStart/UserPromptSubmit/Stop hooks.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { listTools } from './server.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = resolve(HERE, '..')
const PLUGIN = join(HERE, 'marketplace', 'plugins', 'dsh-obsidian-mem')
const MCP_FILE = join(PLUGIN, '.mcp.json')
const HOOKS_FILE = join(PLUGIN, 'hooks', 'hooks.json')
const SKILL_FILE = join(PLUGIN, 'skills', 'obsidian-mem', 'SKILL.md')

const ENV_VARS = [
  'HOME',
  'USERPROFILE',
  'PATH',
  'DSH_HOME',
  'OBSIDIAN_MEM_VAULT',
  'OBSIDIAN_MEM_CWD',
  'OBSIDIAN_MEM_BIND_HINT',
  'OBSIDIAN_MEM_EMBED_API_KEY',
  'OBSIDIAN_MEM_DISTILL_API_KEY',
]

/** Build `.mcp.json` configuration for the Codex plugin. */
export function mcpConfig() {
  return {
    mcpServers: {
      'obsidian-mem': {
        command: 'node',
        args: [join(HERE, 'server.mjs')],
        cwd: REPO,
        env_vars: [...ENV_VARS],
        startup_timeout_sec: 20,
        tool_timeout_sec: 120,
      },
    },
  }
}

/** Build `hooks/hooks.json` configuration for the Codex plugin. */
export function hooksConfig() {
  const command = (file) => {
    const path = join(HERE, file)
    if (/^[\w.:/\\-]+$/u.test(path)) return `node ${path}`
    return process.platform === 'win32'
      ? `node "${path}"`
      : `node '${path.replaceAll("'", "'\\''")}'`
  }
  const hook = (file, timeout, statusMessage) => ({
    type: 'command',
    command: command(file),
    timeout,
    statusMessage,
  })
  return {
    hooks: {
      SessionStart: [
        {
          matcher: '*',
          hooks: [hook('session-start.mjs', 15, 'obsidian-mem: recalling project memory')],
        },
      ],
      UserPromptSubmit: [
        { hooks: [hook('prompt-submit.mjs', 15, 'obsidian-mem: finding relevant project notes')] },
      ],
      Stop: [{ hooks: [hook('stop.mjs', 10, 'obsidian-mem: capturing the finished turn')] }],
    },
  }
}

/** Check required files and MCP tool surface completeness. */
export function problems() {
  const found = []
  if (!existsSync(SKILL_FILE)) found.push(`missing skill: ${SKILL_FILE}`)
  for (const rel of ['server.mjs', 'session-start.mjs', 'prompt-submit.mjs', 'stop.mjs']) {
    if (!existsSync(join(HERE, rel))) found.push(`missing codex/${rel}`)
  }
  if (!existsSync(join(HERE, 'marketplace', '.agents', 'plugins', 'marketplace.json'))) {
    found.push('missing marketplace/.agents/plugins/marketplace.json')
  }
  const tools = listTools().map((t) => t.name)
  if (tools.length !== 6) found.push(`the MCP server exposes ${tools.length} tools, expected 6`)
  return found
}

/** Write or verify generated `.mcp.json` and `hooks/hooks.json`. */
export function main({
  check = false,
  log = (line) => process.stdout.write(`${line}\n`),
  fail = (line) => process.stderr.write(`${line}\n`),
} = {}) {
  const required = problems()
  if (required.length > 0) {
    for (const problem of required) fail(`prepare: ${problem}`)
    return 1
  }
  const generated = [
    { path: MCP_FILE, body: `${JSON.stringify(mcpConfig(), null, 2)}\n` },
    { path: HOOKS_FILE, body: `${JSON.stringify(hooksConfig(), null, 2)}\n` },
  ]
  if (check) {
    let stale = false
    for (const file of generated) {
      const current = existsSync(file.path) ? readFileSync(file.path, 'utf8') : null
      if (current === null || current !== file.body) {
        fail(
          `prepare --check: ${file.path} is ${current === null ? 'missing' : 'stale'}; run: node codex/prepare.mjs`,
        )
        stale = true
      }
    }
    if (stale) return 1
    log('prepare --check: ok (6 tools, skill, .mcp.json and 3 hooks)')
    return 0
  }
  for (const file of generated) {
    mkdirSync(dirname(file.path), { recursive: true })
    const current = existsSync(file.path) ? readFileSync(file.path, 'utf8') : null
    if (current !== file.body) writeFileSync(file.path, file.body)
    log(`${current === file.body ? 'unchanged' : 'wrote'} ${file.path}`)
  }
  log(`next: codex plugin marketplace add ${join(HERE, 'marketplace')}`)
  log('      codex plugin add dsh-obsidian-mem@dsh-obsidian-mem-local')
  return 0
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main({ check: process.argv.includes('--check') })
}
