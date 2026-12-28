#!/usr/bin/env node
// Generate a separate local marketplace. Never install it or touch a Codex profile.
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { RECALL_GUIDE } from '../codex/project-guide.mjs'
import { hooksConfig, mcpConfig } from '../codex/prepare.mjs'

const [directory, ...extra] = process.argv.slice(2)
if (
  !directory?.trim() ||
  directory.startsWith('-') ||
  extra.length > 1 ||
  (extra.length === 1 && extra[0] !== '--no-stop')
) {
  console.error('Usage: node scripts/prepare-codex-on-demand.mjs NEW_DIRECTORY [--no-stop]')
  process.exitCode = 2
} else {
  const root = resolve(directory)
  const server = mcpConfig().mcpServers['obsidian-mem']
  const plugin = {
    name: 'project-recall',
    source: { source: 'local', path: './plugins/project-recall' },
    policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' },
    category: 'Memory',
  }
  const marketplace = {
    name: 'project-recall-local',
    interface: { displayName: 'Project recall on demand' },
    plugins: [plugin],
  }
  const entry = {
    ...server,
    env_vars: server.env_vars.filter((k) => k !== 'OBSIDIAN_MEM_DISTILL_API_KEY'),
    enabled_tools: ['mem_search', 'mem_read'],
  }
  const write = (file, value) => {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, JSON.stringify(value, null, 2) + '\n', { flag: 'wx' })
  }
  // A pre-existing directory could contain a stale hook or a path outside this package.
  mkdirSync(root)
  write(join(root, plugin.source.path, '.mcp.json'), { mcpServers: { 'obsidian-mem': entry } })
  if (!extra.length) {
    write(join(root, plugin.source.path, 'hooks/hooks.json'), {
      hooks: { Stop: hooksConfig().hooks.Stop },
    })
  }
  writeFileSync(join(root, 'AGENTS.example.md'), RECALL_GUIDE + '\n', { flag: 'wx' })
  write(join(root, '.agents', 'plugins', 'marketplace.json'), marketplace)
  console.log(root)
}
