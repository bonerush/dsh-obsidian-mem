#!/usr/bin/env node
// @ts-check

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { RECALL_GUIDE } from './project-guide.mjs'
import { listTools } from './server.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = resolve(HERE, '..')
const PLUGIN = join(HERE, 'marketplace', 'plugins', 'dsh-obsidian-mem')
const MCP_FILE = join(PLUGIN, '.mcp.json')
const HOOKS_FILE = join(PLUGIN, 'hooks', 'hooks.json')
const SKILL = join('skills', 'obsidian-mem')
const ENV_VARS = [
  'HOME',
  'CODEX_HOME',
  'USERPROFILE',
  'PATH',
  'DSH_HOME',
  'OBSIDIAN_MEM_VAULT',
  'OBSIDIAN_MEM_CWD',
  'OBSIDIAN_MEM_BIND_HINT',
  'OBSIDIAN_MEM_EMBED_API_KEY',
  'OBSIDIAN_MEM_DISTILL_API_KEY',
]

export function mcpConfig() {
  return {
    mcpServers: {
      'obsidian-mem': {
        command: 'node',
        args: [join(HERE, 'server.mjs')],
        env_vars: [...ENV_VARS],
        startup_timeout_sec: 20,
        tool_timeout_sec: 120,
      },
    },
  }
}

export function hooksConfig() {
  const command = (file) => {
    const path = join(HERE, file)
    if (/^[\w.:/\\-]+$/u.test(path)) return `node ${path}`
    return process.platform === 'win32'
      ? `node "${path}"`
      : `node '${path.replaceAll("'", "'\\''")}'`
  }
  const hook = (file, timeout, statusMessage) => [
    { type: 'command', command: command(file), timeout, statusMessage },
  ]
  return {
    hooks: {
      SessionStart: [
        {
          matcher: '*',
          hooks: hook('session-start.mjs', 15, 'obsidian-mem: recalling project memory'),
        },
      ],
      UserPromptSubmit: [
        { hooks: hook('prompt-submit.mjs', 15, 'obsidian-mem: finding relevant project notes') },
      ],
      PostToolUse: [
        {
          matcher: '^(Bash|apply_patch)$',
          hooks: [{ type: 'command', command: command('post-tool-use.mjs'), timeout: 3 }],
        },
      ],
      Stop: [{ hooks: hook('stop.mjs', 10, 'obsidian-mem: capturing the finished turn') }],
    },
  }
}

export function problems(skillDir = join(PLUGIN, SKILL)) {
  const found = []
  for (const file of ['SKILL.md', 'references/protocol.md']) {
    const path = join(skillDir, file)
    const source = join(REPO, SKILL, file)
    if (!existsSync(source)) found.push('missing skill: ' + source)
    else if (!existsSync(path)) found.push('missing skill: ' + path)
    else if (!readFileSync(source).equals(readFileSync(path))) found.push('stale skill: ' + path)
  }
  for (const rel of [
    'server.mjs',
    'session-start.mjs',
    'prompt-submit.mjs',
    'post-tool-use.mjs',
    'stop.mjs',
  ]) {
    if (!existsSync(join(HERE, rel))) found.push(`missing codex/${rel}`)
  }
  if (!existsSync(join(HERE, 'marketplace', '.agents', 'plugins', 'marketplace.json'))) {
    found.push('missing marketplace/.agents/plugins/marketplace.json')
  }
  const tools = listTools().map((t) => t.name)
  if (tools.length !== 6) found.push(`the MCP server exposes ${tools.length} tools, expected 6`)
  return found
}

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
    log('prepare --check: ok (6 tools, skill, .mcp.json and 4 hooks)')
    return 0
  }
  for (const file of generated) {
    mkdirSync(dirname(file.path), { recursive: true })
    const current = existsSync(file.path) ? readFileSync(file.path, 'utf8') : null
    if (current !== file.body) writeFileSync(file.path, file.body)
    log(`${current === file.body ? 'unchanged' : 'wrote'} ${file.path}`)
  }
  log(
    'Install or refresh with global AGENTS.md guidance: node codex/install.mjs (opt out: --no-guide)',
  )
  return 0
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.includes('--guide')) process.stdout.write(RECALL_GUIDE + '\n')
  else process.exitCode = main({ check: process.argv.includes('--check') })
}
