#!/usr/bin/env node
// One explicit, client-side preflight. Never run from a hook or start a user turn.
import { realpath } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { basename, dirname, isAbsolute } from 'node:path'
import { pathToFileURL } from 'node:url'
import { isInside } from '../lib/paths.js'
import { chooseRecall } from '../lib/recall-policy.js'
import { hookSettings } from '../codex/settings.mjs'
import { hasProjectGuide, codexHome } from '../codex/project-guide.mjs'

const owners = ['dsh-obsidian-mem@dsh-obsidian-mem-local:', 'project-recall@project-recall-local:']
const active = (s) => s === 'trusted' || s === 'managed'

/** Distinguish a declaration from effective tool availability and a verified execution.
 * @param {{model?:string,guide?:boolean,guideSource?:string,skill?:boolean,tools:string[],hooks:object[],override?:string,approvalPolicy?:string}} facts
 */
export function describeRecall(facts) {
  const warnings = []
  const state = (event) => {
    const items = facts.hooks.filter(
      (h) => h.eventName === event && owners.some((id) => h.key?.startsWith(id)),
    )
    const states = items.map((h) =>
      h.enabled === false ? 'disabled' : h.isManaged ? 'managed' : h.trustStatus,
    )
    if (states.filter(active).length > 1) warnings.push('duplicate-hooks')
    return states.find(active) ?? states[0] ?? 'absent'
  }
  const startup = state('sessionStart'),
    prompt = state('userPromptSubmit'),
    postToolUse = state('postToolUse'),
    stop = state('stop')
  const tools = ['mem_read', 'mem_search'].every((k) => facts.tools.includes(k))
  const base = {
    host: 'codex',
    model: facts.model,
    override: facts.override,
    guide: facts.guide,
    skill: facts.skill,
  }
  const expected = chooseRecall(base)
  const withKnownCapabilities = chooseRecall({
    ...base,
    tools,
    startup: active(startup),
    prompt: active(prompt),
  })
  if (facts.guide && facts.guideSource === 'global') {
    expected.guidance = 'global'
    withKnownCapabilities.guidance = 'global'
  }
  if (!tools) warnings.push('reader-unavailable')
  if (!facts.guide) warnings.push('project-rule-unconfirmed')
  if ([startup, prompt, postToolUse, stop].some((s) => s === 'untrusted' || s === 'modified'))
    warnings.push('review-hooks')
  if (tools && facts.approvalPolicy === 'never') warnings.push('approval-unverified')
  if (facts.override && !['autonomous', 'assisted', 'automatic', 'auto'].includes(facts.override))
    warnings.push('invalid-override')
  if (!active(stop)) warnings.push('capture-hook-inactive')
  if (!active(postToolUse) || !active(prompt)) warnings.push('live-reminders-inactive')
  return {
    model: facts.model ?? null,
    tools,
    guide: Boolean(facts.guide),
    skill: Boolean(facts.skill),
    startup,
    prompt,
    postToolUse,
    stop,
    execution: 'unverified',
    expected,
    withKnownCapabilities,
    warnings: [...new Set(warnings)],
  }
}

async function probe(bin) {
  const child = spawn(bin, ['app-server', '--disable', 'memories', '--disable', 'apps'], {
    stdio: ['pipe', 'pipe', 'ignore'],
  })
  const lines = createInterface({ input: child.stdout })
  const it = lines[Symbol.asyncIterator]()
  const timer = setTimeout(() => child.kill(), 30000)
  let id = 0
  child.on('error', () => lines.close())
  child.stdin.on('error', () => lines.close())
  const send = (o) => child.stdin.write(JSON.stringify(o) + '\n')
  async function request(method, params) {
    send({ id: ++id, method, params })
    for (;;) {
      const { done, value } = await it.next()
      if (done) throw new Error('Codex did not complete ' + method)
      const r = JSON.parse(value)
      if (r.method) {
        if (r.id != null)
          send({ id: r.id, error: { code: -32601, message: 'Unavailable during inspection' } })
        continue
      }
      if (r.id !== id) continue
      if (r.error) throw new Error('Codex rejected ' + method)
      return r.result
    }
  }
  try {
    await request('initialize', {
      clientInfo: { name: 'obsidian-mem-status', version: '1' },
      capabilities: { experimentalApi: true },
    })
    send({ method: 'initialized', params: {} })
    const cwd = process.cwd()
    const thread = await request('thread/start', { cwd, ephemeral: true, sandbox: 'read-only' })
    const threadId = thread.thread.id
    const listing = await request('mcpServerStatus/list', { threadId, serverName: 'obsidian-mem' })
    const hooks = (await request('hooks/list', { threadId })).data.flatMap((g) => g.hooks)
    const skills = (await request('skills/list', { cwds: [cwd] })).data.flatMap((g) => g.skills)
    const tools = Object.keys(listing.data.find((x) => x.name === 'obsidian-mem')?.tools ?? {})
    const flags = await hookSettings()
    for (const hook of hooks)
      if (
        owners.some((id) => hook.key?.startsWith(id)) &&
        (!flags.enabled || flags[hook.eventName] === false)
      )
        hook.enabled = false
    const profile = await realpath(codexHome()).catch(() => codexHome())
    let guide = false
    let source = null
    for (const path of thread.instructionSources ?? []) {
      if (
        typeof path !== 'string' ||
        !isAbsolute(path) ||
        (!isInside(cwd, dirname(path)) && dirname(path) !== profile) ||
        !['AGENTS.md', 'AGENTS.override.md'].includes(basename(path))
      )
        continue
      // A selected file can still be clipped by the host. Only report that the file contains the rule.
      if (await hasProjectGuide(dirname(path), dirname(path))) {
        source = dirname(path) === profile ? 'global' : 'project'
        guide = true
        break
      }
    }
    return {
      guideSource: source,
      hookPreferences: flags,
      ...describeRecall({
        guideSource: source,
        model: thread.model,
        tools,
        hooks,
        guide,
        approvalPolicy: thread.approvalPolicy,
        skill: skills.some(
          (s) =>
            ['dsh-obsidian-mem:obsidian-mem', 'obsidian-mem'].includes(s.name) &&
            s.enabled !== false,
        ),
        override: process.env.OBSIDIAN_MEM_RECALL_MODE,
      }),
    }
  } finally {
    clearTimeout(timer)
    lines.close()
    child.stdin.end()
    child.kill()
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv[2] !== '--probe' || process.argv.length > 4) {
    console.error(
      'Usage: node scripts/check-codex-recall.mjs --probe [codex-binary]\nStarts an ephemeral Codex app-server thread and its configured MCP servers. No model turn or tool call.',
    )
    process.exitCode = 2
  } else
    try {
      console.log(JSON.stringify(await probe(process.argv[3] ?? 'codex'), null, 2))
    } catch (e) {
      console.error('Recall preflight unavailable. ' + e.message)
      process.exitCode = 1
    }
}
