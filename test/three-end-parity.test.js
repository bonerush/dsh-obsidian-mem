// Three-end baseline parity contract and smoke suite across DSH, Codex, and Antigravity.
//
// Exercises the real shipped entrypoints on all three ends against isolated temp
// vaults and temp `DSH_HOME` trees without touching `~/.dsh` or any real vault.
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

import { Context } from '@deepseek-ai/cordis'
import toolsPlugin from '@deepseek-ai/dsh-tools'

import { saveAntigravityConfig } from '../antigravity/config-store.mjs'
import {
  createPanelRuntime as createAgPanelRuntime,
  startStandaloneServer as startAgPanelServer,
} from '../antigravity/panel-host.mjs'
import {
  callMemoryTool as callAgTool,
  listTools as listAgTools,
  openMemory as openAgMemory,
} from '../antigravity/server.mjs'
import { updateConversationState } from '../antigravity/session-store.mjs'
import { startPanel as startCodexPanel } from '../codex/panel.mjs'
import {
  openMemory as openCodexMemory,
  saveSettings as saveCodexSettings,
} from '../codex/runtime.mjs'
import { callMemoryTool as callCodexTool, listTools as listCodexTools } from '../codex/server.mjs'
import { validateConfig } from '../lib/config.js'
import { apply } from '../lib/index.js'
import { writeMemory } from '../lib/memory.js'
import { queueRootFor, readPendingJobs } from '../lib/pending.js'
import { TOOL_NAMES, TOOL_PARAMETERS, createMemoryServices, registerTools } from '../lib/tools.js'
import { bootstrapVault, resolveBinding } from '../lib/vault.js'
import { registerTreeCleanup } from './platform-capabilities.js'

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const CODEX_SESSION_START = join(REPO, 'codex', 'session-start.mjs')
const CODEX_PROMPT_SUBMIT = join(REPO, 'codex', 'prompt-submit.mjs')
const CODEX_STOP = join(REPO, 'codex', 'stop.mjs')
const CODEX_WORKER = join(REPO, 'codex', 'worker.mjs')
const AG_HOOKS = join(REPO, 'antigravity', 'hooks.mjs')
const AG_WORKER = join(REPO, 'antigravity', 'worker.mjs')

function cleanGitEnv() {
  const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' }
  for (const key of [
    'GIT_DIR',
    'GIT_WORK_TREE',
    'GIT_COMMON_DIR',
    'GIT_INDEX_FILE',
    'GIT_OBJECT_DIRECTORY',
  ]) {
    delete env[key]
  }
  return env
}

function initGitRepo(dir) {
  mkdirSync(dir, { recursive: true })
  execFileSync('git', ['init', '-q'], { cwd: dir, env: cleanGitEnv() })
}

function createParityWorld(t, prefix = 'three-end-parity-') {
  const root = mkdtempSync(join(tmpdir(), prefix))
  const onCleanup = registerTreeCleanup(t, root)
  const home = join(root, 'home')
  const dshHome = join(root, 'dsh')
  const dataRoot = join(dshHome, 'data', 'obsidian-mem')
  const vault = join(root, 'vault')
  const repo = join(root, 'repo')
  const unboundRepo = join(root, 'unbound-repo')

  mkdirSync(home, { recursive: true })
  mkdirSync(dshHome, { recursive: true })
  mkdirSync(vault, { recursive: true })
  initGitRepo(repo)
  initGitRepo(unboundRepo)

  const childEnv = {
    ...cleanGitEnv(),
    HOME: home,
    USERPROFILE: home,
    DSH_HOME: dshHome,
    OBSIDIAN_MEM_VAULT: vault,
  }
  delete childEnv.OBSIDIAN_MEM_CWD
  delete childEnv.DSH_PROFILE

  function patchProcessEnv(extra = {}) {
    const updates = {
      DSH_HOME: dshHome,
      OBSIDIAN_MEM_VAULT: vault,
      OBSIDIAN_MEM_CWD: undefined,
      DSH_PROFILE: undefined,
      ...extra,
    }
    const previous = new Map()
    for (const [key, val] of Object.entries(updates)) {
      previous.set(key, process.env[key])
      if (val === undefined) delete process.env[key]
      else process.env[key] = val
    }
    onCleanup(() => {
      for (const [key, prev] of previous.entries()) {
        if (prev === undefined) delete process.env[key]
        else process.env[key] = prev
      }
    })
  }

  return {
    root,
    home,
    dshHome,
    dataRoot,
    vault,
    repo,
    unboundRepo,
    onCleanup,
    childEnv,
    patchProcessEnv,
  }
}

async function mountDshFiber(ctx, onCleanup, row) {
  const fiber = ctx.plugin({ name: 'obsidian-mem-parity', apply: (inner) => apply(inner, row) })
  await fiber
  onCleanup(() => fiber.dispose())
  return fiber
}

function spawnNodeJson(script, stdinPayload, env, args = []) {
  const res = spawnSync(process.execPath, [script, ...args], {
    cwd: REPO,
    input: stdinPayload,
    encoding: 'utf8',
    env,
    timeout: 30_000,
  })
  assert.equal(
    res.status,
    0,
    `${script} exited ${res.status}: stderr=${res.stderr} stdout=${res.stdout}`,
  )
  const lines = res.stdout.split(/\r?\n/u).filter((line) => line.trim() !== '')
  return {
    status: res.status,
    stdout: res.stdout,
    stderr: res.stderr,
    lines,
    json: lines.length > 0 ? JSON.parse(lines.at(-1)) : null,
  }
}

function createVmDomAndReact({ search = '', locale = 'en', fetchImpl } = {}) {
  const vmTimers = new Set()
  const effectCleanups = []
  const mountNode = makeNode('main')

  function makeNode(tagName) {
    const attrs = new Map()
    return {
      tagName: tagName.toUpperCase(),
      attrs,
      lang: locale,
      className: '',
      children: [],
      style: {
        props: new Map(),
        colorScheme: '',
        setProperty(k, v) {
          this.props.set(k, v)
        },
        getPropertyValue(k) {
          return this.props.get(k) ?? ''
        },
      },
      setAttribute(k, v) {
        attrs.set(k, String(v))
      },
      getAttribute(k) {
        return attrs.get(k) ?? null
      },
      removeAttribute(k) {
        attrs.delete(k)
      },
      addEventListener() {},
      removeEventListener() {},
    }
  }

  const doc = {
    documentElement: makeNode('html'),
    body: makeNode('body'),
    getElementById: (id) => (id === 'memory' ? mountNode : null),
  }

  const Fragment = Symbol('Fragment')
  const componentInstances = new Map()
  let activeInstance = null

  function renderVNode(vnode) {
    if (vnode === null || vnode === undefined || typeof vnode === 'boolean') return null
    if (typeof vnode === 'string' || typeof vnode === 'number') return String(vnode)
    if (Array.isArray(vnode)) return vnode.map(renderVNode)
    if (typeof vnode.type === 'symbol') return renderVNode(vnode.props?.children)
    if (typeof vnode.type === 'function') {
      let inst = componentInstances.get(vnode.type)
      if (!inst) {
        inst = { states: [], effectsRan: new Set(), cursor: 0, vnode }
        componentInstances.set(vnode.type, inst)
      }
      inst.vnode = vnode
      inst.cursor = 0
      const prev = activeInstance
      activeInstance = inst
      let out
      try {
        out = vnode.type(vnode.props ?? {})
      } finally {
        activeInstance = prev
      }
      return { component: vnode.type, rendered: renderVNode(out) }
    }
    return {
      tag: vnode.type,
      props: vnode.props ?? {},
      children: renderVNode(vnode.props?.children),
    }
  }

  let rootVNode = null
  let lastTree = null
  const React = {
    Fragment,
    createElement(type, props, ...children) {
      return {
        type,
        props: { ...(props ?? {}), children: children.length <= 1 ? children[0] : children },
      }
    },
    useState(init) {
      const inst = activeInstance
      const idx = inst.cursor
      inst.cursor += 1
      if (inst.states.length <= idx) {
        inst.states[idx] = typeof init === 'function' ? init() : init
      }
      const setState = (next) => {
        inst.states[idx] = typeof next === 'function' ? next(inst.states[idx]) : next
        if (rootVNode !== null) lastTree = renderVNode(rootVNode)
      }
      return [inst.states[idx], setState]
    },
    useRef(initial) {
      // Keep one mutable cell across renders. DOM focus itself requires a real browser.
      return React.useState(() => ({ current: initial }))[0]
    },
    useEffect(fn, deps) {
      const inst = activeInstance
      const idx = inst.cursor
      inst.cursor += 1
      const key = `${idx}:${Array.isArray(deps) ? JSON.stringify(deps) : 'always'}`
      if (!inst.effectsRan.has(key)) {
        inst.effectsRan.add(key)
        const cleanup = fn()
        if (typeof cleanup === 'function') effectCleanups.push(cleanup)
      }
    },
  }

  const ReactDOM = {
    createRoot(container) {
      assert.equal(container, mountNode)
      return {
        render(vnode) {
          rootVNode = vnode
          lastTree = renderVNode(vnode)
        },
      }
    },
  }

  const listeners = new Map()
  const storage = new Map([['dsh-obsidian-mem:locale', locale]])
  const sandbox = {
    window: null,
    document: doc,
    React,
    ReactDOM,
    fetch: fetchImpl ?? (async () => ({ ok: true, json: async () => ({}) })),
    navigator: { language: locale === 'zh' ? 'zh-CN' : 'en-US', languages: [locale] },
    localStorage: {
      getItem: (k) => (storage.has(String(k)) ? storage.get(String(k)) : null),
      setItem: (k, v) => storage.set(String(k), String(v)),
    },
    location: { search },
    Headers: globalThis.Headers,
    URLSearchParams: globalThis.URLSearchParams,
    getComputedStyle: (el) => el.style,
    matchMedia: () => ({ matches: true, addEventListener() {} }),
    addEventListener(type, fn) {
      const set = listeners.get(type) ?? new Set()
      set.add(fn)
      listeners.set(type, set)
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn)
    },
    queueMicrotask,
    setTimeout(fn, ms) {
      const h = setTimeout(() => {
        vmTimers.delete(h)
        fn()
      }, ms)
      h.unref?.()
      vmTimers.add(h)
      return h
    },
    clearTimeout(h) {
      vmTimers.delete(h)
      clearTimeout(h)
    },
    setInterval(fn, ms) {
      const h = setInterval(fn, ms)
      h.unref?.()
      vmTimers.add(h)
      return h
    },
    clearInterval(h) {
      vmTimers.delete(h)
      clearInterval(h)
    },
    Map,
    Set,
    Promise,
    Object,
    Array,
    String,
    Number,
    Boolean,
    JSON,
    console,
  }
  sandbox.window = sandbox
  sandbox.globalThis = sandbox
  sandbox.self = sandbox

  return {
    sandbox,
    doc,
    mountNode,
    getTree: () => lastTree,
    cleanup() {
      for (const fn of effectCleanups.splice(0)) {
        try {
          fn()
        } catch {
          // Best-effort cleanup of VM effects.
        }
      }
      for (const h of vmTimers) {
        clearTimeout(h)
        clearInterval(h)
      }
      vmTimers.clear()
    },
  }
}

function collectNodes(node, out = []) {
  if (node === null || node === undefined) return out
  if (Array.isArray(node)) {
    for (const item of node) collectNodes(item, out)
    return out
  }
  if (typeof node === 'object') {
    out.push(node)
    if (node.rendered !== undefined) collectNodes(node.rendered, out)
    if (node.children !== undefined) collectNodes(node.children, out)
  }
  return out
}

// ---------------------------------------------------------------------------
// (a) Tool surface & vault invariants across DSH, Codex, and Antigravity
// ---------------------------------------------------------------------------

test('three-end tool surface and vault invariants match across DSH, Codex, and Antigravity', async (t) => {
  // 1. Exact 6 mem_* schema parity across all three ends.
  const schemaWorld = createParityWorld(t, 'parity-schema-')
  const dshCtx = new Context()
  dshCtx.provide('systemPrompt', { tools: () => () => {} })
  const toolsFork = dshCtx.plugin(toolsPlugin)
  await toolsFork
  schemaWorld.onCleanup(() => toolsFork.dispose())

  const stubServices = Object.fromEntries(
    ['search', 'read', 'write', 'log', 'brief', 'admin'].map((k) => [k, async () => ({})]),
  )
  stubServices.close = async () => {}
  registerTools(dshCtx, stubServices)

  const dshSchemas = dshCtx.tools.schemas()
  const codexSchemas = listCodexTools()
  const agSchemas = listAgTools()

  assert.deepEqual(
    dshSchemas.map((s) => s.name),
    [...TOOL_NAMES],
  )
  assert.deepEqual(
    codexSchemas.map((s) => s.name),
    [...TOOL_NAMES],
  )
  assert.deepEqual(
    agSchemas.map((s) => s.name),
    [...TOOL_NAMES],
  )

  for (let i = 0; i < TOOL_NAMES.length; i += 1) {
    const name = TOOL_NAMES[i]
    const expectedProps = Object.keys(TOOL_PARAMETERS[name])
    const expectedReq = Object.entries(TOOL_PARAMETERS[name])
      .filter(([, spec]) => spec.required === true)
      .map(([key]) => key)

    assert.deepEqual(Object.keys(dshSchemas[i].parameters.properties), expectedProps)
    assert.deepEqual(Object.keys(codexSchemas[i].inputSchema.properties), expectedProps)
    assert.deepEqual(Object.keys(agSchemas[i].inputSchema.properties), expectedProps)
    assert.deepEqual(dshSchemas[i].parameters.required ?? [], expectedReq)
    assert.deepEqual(codexSchemas[i].inputSchema.required, expectedReq)
    assert.deepEqual(agSchemas[i].inputSchema.required, expectedReq)
  }

  for (const prop of ['view', 'fromLine', 'maxLines', 'maxChars']) {
    assert.ok(prop in dshSchemas[1].parameters.properties, `dsh mem_read missing ${prop}`)
    assert.ok(prop in codexSchemas[1].inputSchema.properties, `codex mem_read missing ${prop}`)
    assert.ok(prop in agSchemas[1].inputSchema.properties, `ag mem_read missing ${prop}`)
  }

  const baseSkill = readFileSync(join(REPO, 'skills', 'obsidian-mem', 'SKILL.md'), 'utf8')
  const codexSkill = readFileSync(
    join(
      REPO,
      'codex',
      'marketplace',
      'plugins',
      'dsh-obsidian-mem',
      'skills',
      'obsidian-mem',
      'SKILL.md',
    ),
    'utf8',
  )
  const agSkill = readFileSync(
    join(REPO, 'antigravity', 'plugin', 'skills', 'obsidian-mem', 'SKILL.md'),
    'utf8',
  )
  assert.equal(codexSkill, baseSkill, 'Codex SKILL.md must stay byte-identical to root SKILL.md')
  assert.equal(agSkill, baseSkill, 'Antigravity SKILL.md must stay byte-identical to root SKILL.md')
  assert.match(baseSkill, /view="excerpt"/)
  const path = 'skills/obsidian-mem/references/protocol.md'
  const protocol = readFileSync(join(REPO, path))
  for (const parent of [
    join(REPO, 'codex', 'marketplace', 'plugins', 'dsh-obsidian-mem'),
    join(REPO, 'antigravity', 'plugin'),
  ])
    assert.deepEqual(readFileSync(join(parent, path)), protocol)
  assert.ok(baseSkill.includes('](references/protocol.md)'))
  const guide = baseSkill.replace(/\s+/gu, ' ')
  assert.match(guide, /Before [^.]*failure recovery[^.]*read[^.]*full protocol/u)
  assert.match(guide, /never delete any vault file or directory/iu)
  assert.match(guide, /never move or rename a user directory/iu)
  assert.match(guide, /stop if a generated block no longer matches its recorded hash/iu)
  assert.ok(
    Buffer.byteLength(baseSkill) < protocol.length / 4,
    'normal reads should only need the entry point',
  )

  const dshUnknown = await dshCtx.tools.execute({
    callId: 'parity-unknown-arg',
    name: 'mem_search',
    arguments: { query: 'x', bogusExtraKey: 1 },
    signal: new AbortController().signal,
    agent: { session: { header: { id: 'parity-schema', cwd: schemaWorld.repo } } },
  })
  assert.equal(dshUnknown.isError, true)
  assert.match(dshUnknown.error.message, /bogusExtraKey/)

  // 2. Roundtrip + refusal invariants against isolated temp worlds for all 3 ends.
  async function assertEndInvariants(endName, buildDriver) {
    const world = createParityWorld(t, `parity-${endName}-`)
    const call = await buildDriver(world)

    // Unbound directory must refuse read/brief/search without auto-binding.
    const unboundBrief = await call('mem_brief', {}, world.unboundRepo)
    assert.equal(unboundBrief.ok, true, `${endName} unbound brief should answer unbound status`)
    assert.equal(unboundBrief.value.status, 'unbound')
    assert.equal(unboundBrief.value.reason, 'no-pointer')
    assert.equal(existsSync(join(world.unboundRepo, '.obsidian-mem')), false)

    const unboundSearch = await call('mem_search', { query: 'anything' }, world.unboundRepo)
    assert.equal(unboundSearch.ok, false, `${endName} unbound project search must refuse`)
    assert.match(unboundSearch.error, /bound project/)
    assert.equal(existsSync(join(world.unboundRepo, '.obsidian-mem')), false)

    const unboundRead = await call(
      'mem_read',
      { path: 'Projects/missing/Docs/x.md' },
      world.unboundRepo,
    )
    assert.equal(unboundRead.ok, false, `${endName} missing note read must refuse`)
    assert.equal(existsSync(join(world.unboundRepo, '.obsidian-mem')), false)

    // Write -> Read -> Search (envelope facts) -> Log -> Brief -> Admin roundtrip.
    const written = await call(
      'mem_write',
      {
        type: 'decision',
        title: `Parity ADR ${endName}`,
        body: `Three-end parity contract decision body for ${endName}.`,
      },
      world.repo,
    )
    assert.equal(written.ok, true, `${endName} mem_write failed: ${written.error}`)
    assert.ok(written.value.id)
    assert.match(written.value.path, /^Projects\/repo--[0-9a-f]{8}\/Decisions\//)
    assert.equal(existsSync(join(world.repo, '.obsidian-mem')), true)

    const readRes = await call('mem_read', { path: written.value.path }, world.repo)
    assert.equal(readRes.ok, true, `${endName} mem_read failed: ${readRes.error}`)
    assert.equal(readRes.value.id, written.value.id)
    assert.equal(readRes.value.path, written.value.path)
    assert.match(readRes.value.body, new RegExp(`decision body for ${endName}`))
    assert.equal(readRes.value.frontmatter.trust, 'agent')
    assert.equal(readRes.value.frontmatter.harness, 'dsh')

    const excerptRes = await call(
      'mem_read',
      { path: written.value.path, view: 'excerpt', fromLine: 1, maxLines: 5, maxChars: 600 },
      world.repo,
    )
    assert.equal(
      excerptRes.ok,
      true,
      `${endName} mem_read(view="excerpt") failed: ${excerptRes.error}`,
    )
    assert.equal(excerptRes.value.view, 'excerpt')
    assert.equal(excerptRes.value.path, written.value.path)
    assert.ok(typeof excerptRes.value.chars === 'number' && excerptRes.value.chars <= 600)
    assert.equal(Array.isArray(excerptRes.value.toc), true)

    const invalidFullRes = await call(
      'mem_read',
      { path: written.value.path, view: 'full', fromLine: 1 },
      world.repo,
    )
    assert.equal(invalidFullRes.ok, false, `${endName} view="full" with fromLine must reject`)

    const searchRes = await call(
      'mem_search',
      { query: `Parity ADR ${endName}`, limit: 5 },
      world.repo,
    )
    assert.equal(searchRes.ok, true, `${endName} mem_search failed: ${searchRes.error}`)
    assert.equal(Array.isArray(searchRes.value.hits), true)
    assert.equal(typeof searchRes.value.truncated, 'boolean')
    assert.equal('truncationReason' in searchRes.value, true)
    assert.equal(typeof searchRes.value.candidateWindow, 'number')
    assert.equal(typeof searchRes.value.rowsExamined, 'number')
    assert.equal(typeof searchRes.value.candidatesScored, 'number')
    assert.equal(
      searchRes.value.hits.some((hit) => hit.path === written.value.path),
      true,
      `${endName} search must return the written note`,
    )

    const logRes = await call(
      'mem_log',
      { text: `Parity log entry for ${endName}`, session: `parity-${endName}` },
      world.repo,
    )
    assert.equal(logRes.ok, true, `${endName} mem_log failed: ${logRes.error}`)
    assert.ok(logRes.value.txId)
    assert.ok(Array.isArray(logRes.value.paths) && logRes.value.paths.length >= 1)

    const briefRes = await call('mem_brief', {}, world.repo)
    assert.equal(briefRes.ok, true, `${endName} mem_brief failed: ${briefRes.error}`)
    assert.notEqual(briefRes.value.status, 'unbound')
    assert.match(briefRes.value.text, /<!-- obsidian-mem:brief /)
    assert.match(briefRes.value.text, new RegExp(`Parity ADR ${endName}`))

    const projectsRes = await call('mem_admin', { action: 'projects' }, world.repo)
    assert.equal(projectsRes.ok, true, `${endName} projects failed: ${projectsRes.error}`)
    assert.equal(projectsRes.value.action, 'projects')
    assert.ok(projectsRes.value.result.projects.length >= 1)

    const curationRes = await call(
      'mem_admin',
      { action: 'curation', operation: 'status' },
      world.repo,
    )
    assert.equal(curationRes.ok, true, `${endName} curation status failed: ${curationRes.error}`)
    assert.equal(curationRes.value.action, 'curation')
    assert.equal(curationRes.value.result.status, 'listed')
    assert.equal(curationRes.value.result.operation, 'status')
    assert.equal(curationRes.value.result.examined, 0)

    // Strict unknown-argument and per-action mem_admin validation/defaults parity across all 3 ends.
    const unknownSearchArg = await call(
      'mem_search',
      { query: 'parity', bogusExtraKey: 1 },
      world.repo,
    )
    assert.equal(unknownSearchArg.ok, false, `${endName} must reject unknown mem_search keys`)
    assert.match(unknownSearchArg.error, /does not accept "bogusExtraKey"/)

    const badAdminParam = await call('mem_admin', { action: 'projects', retry: true }, world.repo)
    assert.equal(badAdminParam.ok, false, `${endName} must reject irrelevant mem_admin keys`)
    assert.match(badAdminParam.error, /does not accept "retry"/)

    const defaultBindShow = await call('mem_admin', { action: 'bind' }, world.unboundRepo)
    assert.equal(
      defaultBindShow.ok,
      true,
      `${endName} mem_admin(action="bind") must default mode="show": ${defaultBindShow.error}`,
    )
    assert.equal(defaultBindShow.value.action, 'bind')
    assert.equal(defaultBindShow.value.result.status, 'shown')
    assert.equal(existsSync(join(world.unboundRepo, '.obsidian-mem')), false)

    // Refusal on trust: owner notes (both update by id and supersede).
    const pointer = JSON.parse(readFileSync(join(world.repo, '.obsidian-mem'), 'utf8'))
    const ownedId = `doc-${randomUUID()}`
    const ownedPath = join(
      world.vault,
      'Projects',
      `${pointer.slug}--${pointer.projectId.slice(0, 8)}`,
      'Docs',
      'HumanOwned.md',
    )
    const ownedContent = `---\nid: "${ownedId}"\ntype: "doc"\ntitle: "Human Owned"\ntrust: "owner"\n---\nHuman-authored body.\n`
    writeFileSync(ownedPath, ownedContent, 'utf8')

    const tamperUpdate = await call(
      'mem_write',
      { id: ownedId, type: 'doc', title: 'Human Owned', body: 'tamper' },
      world.repo,
    )
    assert.equal(tamperUpdate.ok, false, `${endName} must refuse updating trust: owner`)
    assert.match(tamperUpdate.error, /human-owned|trust:owner/i)

    const tamperSupersede = await call(
      'mem_write',
      { type: 'doc', title: 'Supersede Owner', body: 'tamper', supersedes: ownedId },
      world.repo,
    )
    assert.equal(tamperSupersede.ok, false, `${endName} must refuse superseding trust: owner`)
    assert.match(tamperSupersede.error, /human-owned|trust:owner/i)
    assert.equal(readFileSync(ownedPath, 'utf8'), ownedContent)

    // _meta/user.md is readable via mem_read and cannot be modified via mem_write.
    const userFile = join(world.vault, '_meta', 'user.md')
    const userBefore = readFileSync(userFile, 'utf8')

    const readUser = await call('mem_read', { path: '_meta/user.md' }, world.repo)
    assert.equal(readUser.ok, true, `${endName} mem_read(_meta/user.md) should be readable`)
    assert.equal(readUser.value.path, '_meta/user.md')

    const readUserExcerpt = await call(
      'mem_read',
      { path: '_meta/user.md', view: 'excerpt' },
      world.repo,
    )
    assert.equal(
      readUserExcerpt.ok,
      true,
      `${endName} mem_read(_meta/user.md, view="excerpt") failed: ${readUserExcerpt.error}`,
    )
    assert.equal(readUserExcerpt.value.view, 'excerpt')
    assert.equal(readUserExcerpt.value.path, '_meta/user.md')
    assert.equal('title' in readUserExcerpt.value && readUserExcerpt.value.title === null, false)
    assert.equal('type' in readUserExcerpt.value && readUserExcerpt.value.type === null, false)
    assert.equal('status' in readUserExcerpt.value && readUserExcerpt.value.status === null, false)

    const readInternal = await call('mem_read', { path: '_meta/registry.md' }, world.repo)
    assert.equal(readInternal.ok, false, `${endName} must refuse reading _meta/registry.md`)
    assert.match(readInternal.error, /internal vault plumbing/i)

    const writeBadType = await call(
      'mem_write',
      { type: 'user', title: 'User Override', body: 'tamper' },
      world.repo,
    )
    assert.equal(writeBadType.ok, false, `${endName} must refuse type=user write`)

    const writeUserById = await call(
      'mem_write',
      { id: '_meta/user.md', type: 'doc', title: 'User', body: 'tamper' },
      world.repo,
    )
    assert.equal(writeUserById.ok, false, `${endName} must refuse id=_meta/user.md write`)
    assert.equal(readFileSync(userFile, 'utf8'), userBefore)
  }

  await assertEndInvariants('dsh', async (world) => {
    const ctx = new Context()
    ctx.provide('systemPrompt', { tools: () => () => {} })
    const fork = ctx.plugin(toolsPlugin)
    await fork
    world.onCleanup(() => fork.dispose())

    const services = createMemoryServices({
      config: validateConfig({ vaultPath: world.vault, autoCurate: false }),
      dataRoot: world.dataRoot,
      cwd: world.repo,
      home: world.home,
    })
    const disposers = registerTools(ctx, services)
    world.onCleanup(async () => {
      for (const dispose of disposers) dispose()
      await services.close()
    })

    let seq = 0
    return async (name, args, cwd) => {
      seq += 1
      const res = await ctx.tools.execute({
        callId: `dsh-${seq}`,
        name,
        arguments: args,
        signal: new AbortController().signal,
        agent: { session: { header: { id: 'dsh-parity-sess', cwd } } },
      })
      return res.isError
        ? { ok: false, error: res.error?.message ?? 'tool error' }
        : { ok: true, value: res.value }
    }
  })

  await assertEndInvariants('codex', async (world) => {
    const handles = new Map()
    const getHandle = (cwd) => {
      if (!handles.has(cwd)) {
        const mem = openCodexMemory({
          cwd,
          dshHome: world.dshHome,
          vaultPath: world.vault,
          home: world.home,
        })
        handles.set(cwd, mem)
        world.onCleanup(() => mem.services.close())
      }
      return handles.get(cwd)
    }

    return async (name, args, cwd) => {
      try {
        const value = await callCodexTool(getHandle(cwd), name, args)
        return { ok: true, value }
      } catch (error) {
        return { ok: false, error: error?.message ?? String(error) }
      }
    }
  })

  await assertEndInvariants('antigravity', async (world) => {
    const handles = new Map()
    const getHandle = async (cwd) => {
      if (!handles.has(cwd)) {
        const mem = await openAgMemory({
          cwd,
          dshHome: world.dshHome,
          dataRoot: world.dataRoot,
          vaultPath: world.vault,
          home: world.home,
          conversationId: 'ag-parity-sess',
        })
        handles.set(cwd, mem)
        world.onCleanup(() => mem.services.close())
      }
      return handles.get(cwd)
    }

    return async (name, args, cwd) => {
      try {
        const mem = await getHandle(cwd)
        const value = await callAgTool(mem, name, args, { conversationId: 'ag-parity-sess' })
        return { ok: true, value }
      } catch (error) {
        return { ok: false, error: error?.message ?? String(error) }
      }
    }
  })
})

// ---------------------------------------------------------------------------
// (b) Session & Hook lifecycle across DSH, Codex, and Antigravity
// ---------------------------------------------------------------------------

test('session and hook lifecycle works end-to-end across DSH, Codex, and Antigravity', async (t) => {
  // 1. DSH lifecycle via lib/index.js:apply() + lib/hooks.js.
  {
    const world = createParityWorld(t, 'parity-dsh-hooks-')
    world.patchProcessEnv()
    const binding = await resolveBinding({
      cwd: world.repo,
      vaultRoot: world.vault,
      mode: 'local',
      dataRoot: world.dataRoot,
      home: world.home,
    })
    await bootstrapVault(binding, { dataRoot: world.dataRoot, home: world.home })
    await writeMemory(
      binding,
      {
        type: 'decision',
        title: 'DSH Hook Parity Decision',
        body: 'Session start and pre-step inject brief once per session.',
      },
      { dataRoot: world.dataRoot, home: world.home },
    )

    const ctx = new Context()
    const sections = []
    ctx.provide('systemPrompt', {
      tools: () => () => {},
      section: (section) => {
        sections.push(section)
        return () => {}
      },
    })
    const toolsFork = ctx.plugin(toolsPlugin)
    await toolsFork
    world.onCleanup(() => toolsFork.dispose())

    await mountDshFiber(ctx, world.onCleanup, {
      enabled: true,
      vaultPath: world.vault,
      autoCurate: false,
      autoCapture: false,
    })
    assert.ok(sections.some((s) => s.name === 'plugin:dsh-obsidian-mem'))

    const agent = { session: { header: { id: 'dsh-hook-sess', cwd: world.repo } } }
    ctx.emit('agent/session-start', { agent, source: 'startup' })

    const first = await ctx.waterfall(
      'agent/pre-step',
      {
        agent,
        messages: [
          {
            id: 'u1',
            role: 'user',
            content: [{ type: 'text', text: 'Check DSH Hook Parity Decision' }],
          },
        ],
        turn: 1,
        step: 1,
        signal: new AbortController().signal,
      },
      async () => ({ kind: 'enter', messages: [] }),
    )
    assert.equal(first.kind, 'enter')
    const recallMsg = first.messages.find((m) => m?.source?.form === 'recall')
    assert.ok(recallMsg, 'DSH pre-step must inject initial recall brief')
    assert.match(recallMsg.content[0].text, /<!-- obsidian-mem:brief /)
    assert.match(recallMsg.content[0].text, /DSH Hook Parity Decision/)

    const second = await ctx.waterfall(
      'agent/pre-step',
      {
        agent,
        messages: [],
        turn: 1,
        step: 2,
        signal: new AbortController().signal,
      },
      async () => ({ kind: 'enter', messages: [] }),
    )
    assert.equal(
      second.messages.some((m) => m?.source?.form === 'recall'),
      false,
      'DSH second pre-step must not repeat full brief',
    )
  }

  // 2. Codex hooks as real Node child processes.
  {
    const world = createParityWorld(t, 'parity-codex-hooks-')
    const binding = await resolveBinding({
      cwd: world.repo,
      vaultRoot: world.vault,
      mode: 'local',
      dataRoot: world.dataRoot,
      home: world.home,
    })
    await bootstrapVault(binding, { dataRoot: world.dataRoot, home: world.home })
    await writeMemory(
      binding,
      {
        type: 'gotcha',
        title: 'SQLite WAL checkpoint codex parity',
        body: 'Always configure busy_timeout before WAL writes on codex parity.',
      },
      { dataRoot: world.dataRoot, home: world.home },
    )

    const startRes = spawnNodeJson(
      CODEX_SESSION_START,
      JSON.stringify({
        session_id: 'codex-hook-parity-1',
        transcript_path: null,
        cwd: world.repo,
        hook_event_name: 'SessionStart',
        source: 'startup',
      }),
      world.childEnv,
    )
    assert.equal(startRes.lines.length, 1)
    assert.equal(startRes.json.hookSpecificOutput?.hookEventName, 'SessionStart')
    assert.match(
      startRes.json.hookSpecificOutput?.additionalContext ?? '',
      /<!-- obsidian-mem:brief /,
    )
    assert.match(
      startRes.json.hookSpecificOutput?.additionalContext ?? '',
      /SQLite WAL checkpoint codex parity/,
    )

    const promptRes = spawnNodeJson(
      CODEX_PROMPT_SUBMIT,
      JSON.stringify({
        session_id: 'codex-hook-parity-1',
        cwd: world.repo,
        hook_event_name: 'UserPromptSubmit',
        prompt: 'Fix SQLite WAL checkpoint codex parity busy_timeout',
      }),
      world.childEnv,
    )
    assert.equal(promptRes.lines.length, 1)
    assert.equal(promptRes.json.hookSpecificOutput?.hookEventName, 'UserPromptSubmit')
    assert.match(
      promptRes.json.hookSpecificOutput?.additionalContext ?? '',
      /SQLite WAL checkpoint codex parity/,
    )

    const promptRes2 = spawnNodeJson(
      CODEX_PROMPT_SUBMIT,
      JSON.stringify({
        session_id: 'codex-hook-parity-1',
        cwd: world.repo,
        hook_event_name: 'UserPromptSubmit',
        prompt: 'Fix SQLite WAL checkpoint codex parity busy_timeout',
      }),
      world.childEnv,
    )
    assert.equal(
      /SQLite WAL checkpoint codex parity/.test(
        promptRes2.json.hookSpecificOutput?.additionalContext ?? '',
      ),
      false,
      'Codex consecutive UserPromptSubmit turn must suppress recently injected note',
    )

    const stopRes = spawnNodeJson(
      CODEX_STOP,
      JSON.stringify({
        hook_event_name: 'Stop',
        cwd: world.repo,
        session_id: 'codex-hook-parity-1',
        turn_id: 'turn-1',
        transcript_path: join(world.root, 'missing-rollout.jsonl'),
        last_assistant_message: 'Completed turn.',
      }),
      world.childEnv,
    )
    assert.equal(stopRes.lines.length, 1)
    assert.deepEqual(stopRes.json, {})
  }

  // 3. Antigravity hooks.mjs spawned as real Node child processes on SessionStart, PreInvocation, Stop.
  {
    const world = createParityWorld(t, 'parity-ag-hooks-')
    await saveAntigravityConfig({
      dataRoot: world.dataRoot,
      config: { vaultPath: world.vault, autoCurate: false, autoCapture: true },
    })
    const binding = await resolveBinding({
      cwd: world.repo,
      vaultRoot: world.vault,
      mode: 'local',
      dataRoot: world.dataRoot,
      home: world.home,
    })
    await bootstrapVault(binding, { dataRoot: world.dataRoot, home: world.home })
    await writeMemory(
      binding,
      {
        type: 'gotcha',
        title: 'SQLite WAL checkpoint antigravity parity',
        body: 'Always configure busy_timeout before WAL writes on antigravity parity.',
      },
      { dataRoot: world.dataRoot, home: world.home },
    )

    const transcriptPath = join(world.root, 'ag-transcript.jsonl')
    writeFileSync(
      transcriptPath,
      [
        JSON.stringify({
          step_index: 0,
          source: 'USER_EXPLICIT',
          type: 'USER_INPUT',
          status: 'DONE',
          content: '<USER_REQUEST>\nFix SQLite WAL checkpoint antigravity parity\n</USER_REQUEST>',
        }),
        JSON.stringify({
          step_index: 1,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          content: 'Configured busy_timeout before WAL writes.',
        }),
      ].join('\n') + '\n',
      'utf8',
    )

    const agStart = spawnNodeJson(
      AG_HOOKS,
      JSON.stringify({
        hookEventName: 'SessionStart',
        conversationId: 'ag-hook-parity-1',
        workspacePaths: [world.repo],
        cwd: world.repo,
        transcriptPath,
        modelName: 'gemini-parity',
      }),
      world.childEnv,
    )
    assert.ok(Array.isArray(agStart.json?.injectSteps))
    const startText = agStart.json.injectSteps
      .map((step) => step.systemMessage?.systemMessage ?? '')
      .join('\n')
    assert.match(startText, /<!-- obsidian-mem:brief /)
    assert.match(startText, /SQLite WAL checkpoint antigravity parity/)

    const agPre = spawnNodeJson(
      AG_HOOKS,
      JSON.stringify({
        hookEventName: 'PreInvocation',
        conversationId: 'ag-hook-parity-1',
        workspacePaths: [world.repo],
        cwd: world.repo,
        transcriptPath,
        lastUserInput:
          'Fix SQLite WAL checkpoint antigravity parity busy_timeout before WAL writes',
        invocationNum: 1,
      }),
      world.childEnv,
    )
    assert.ok(Array.isArray(agPre.json?.injectSteps))
    const preText = agPre.json.injectSteps
      .map((step) => step.systemMessage?.systemMessage ?? '')
      .join('\n')
    assert.match(preText, /SQLite WAL checkpoint antigravity parity/)

    const agPre2 = spawnNodeJson(
      AG_HOOKS,
      JSON.stringify({
        hookEventName: 'PreInvocation',
        conversationId: 'ag-hook-parity-1',
        workspacePaths: [world.repo],
        cwd: world.repo,
        transcriptPath,
        lastUserInput:
          'Fix SQLite WAL checkpoint antigravity parity busy_timeout before WAL writes',
        invocationNum: 2,
      }),
      world.childEnv,
    )
    const preText2 = (agPre2.json?.injectSteps ?? [])
      .map((step) => step.systemMessage?.systemMessage ?? '')
      .join('\n')
    assert.equal(
      /SQLite WAL checkpoint antigravity parity/.test(preText2),
      false,
      'Antigravity consecutive PreInvocation turn must suppress recently injected note',
    )

    const agStop = spawnNodeJson(
      AG_HOOKS,
      JSON.stringify({
        hookEventName: 'Stop',
        conversationId: 'ag-hook-parity-1',
        workspacePaths: [world.repo],
        cwd: world.repo,
        transcriptPath,
        terminationReason: 'NO_TOOL_CALL',
        modelName: 'gemini-parity',
      }),
      world.childEnv,
    )
    assert.deepEqual(agStop.json, {})

    const pending = await readPendingJobs(queueRootFor(world.dataRoot))
    assert.equal(pending.jobs.length, 1)
    assert.match(pending.jobs[0].safeInput, /SQLite WAL checkpoint antigravity parity/)
  }
})

// ---------------------------------------------------------------------------
// (c) Detached worker CLI subprocess smoke
// ---------------------------------------------------------------------------

test('codex and antigravity worker CLIs exit 0 on empty queues without touching ~/.dsh', async (t) => {
  // 1. Codex worker CLI
  {
    const world = createParityWorld(t, 'parity-codex-worker-')
    const binding = await resolveBinding({
      cwd: world.repo,
      vaultRoot: world.vault,
      mode: 'local',
      dataRoot: world.dataRoot,
      home: world.home,
    })
    await bootstrapVault(binding, { dataRoot: world.dataRoot, home: world.home })
    saveCodexSettings(world.dataRoot, {
      vaultPath: world.vault,
      distill: {
        provider: 'fixture',
        model: 'fixture',
        transport: 'http',
        endpoint: 'http://127.0.0.1:1',
      },
    })

    const run = spawnNodeJson(CODEX_WORKER, '', world.childEnv, [world.repo])
    assert.equal(run.status, 0)
    assert.equal(existsSync(join(world.home, '.dsh')), false)
  }

  // 2. Antigravity worker CLI
  {
    const world = createParityWorld(t, 'parity-ag-worker-')
    const binding = await resolveBinding({
      cwd: world.repo,
      vaultRoot: world.vault,
      mode: 'local',
      dataRoot: world.dataRoot,
      home: world.home,
    })
    await bootstrapVault(binding, { dataRoot: world.dataRoot, home: world.home })
    await saveAntigravityConfig({
      dataRoot: world.dataRoot,
      config: {
        vaultPath: world.vault,
        autoCapture: true,
        distill: {
          provider: 'fixture',
          model: 'fixture',
          transport: 'http',
          endpoint: 'http://127.0.0.1:1',
        },
      },
    })

    const run = spawnNodeJson(AG_WORKER, '', world.childEnv, [
      '--dsh-home',
      world.dshHome,
      '--data-root',
      world.dataRoot,
      '--home',
      world.home,
    ])
    assert.equal(run.status, 0)
    assert.equal(existsSync(join(world.home, '.dsh')), false)
  }
})

// ---------------------------------------------------------------------------
// (d) Three-end Web Panel & Browser JS shell execution smoke
// ---------------------------------------------------------------------------

test('three-end web panel routes and browser JS shells execute cleanly', async (t) => {
  // 1. DSH lib/index.js:apply() webServer routes
  {
    const world = createParityWorld(t, 'parity-dsh-web-')
    world.patchProcessEnv()
    const binding = await resolveBinding({
      cwd: world.repo,
      vaultRoot: world.vault,
      mode: 'local',
      dataRoot: world.dataRoot,
      home: world.home,
    })
    await bootstrapVault(binding, { dataRoot: world.dataRoot, home: world.home })
    await writeMemory(
      binding,
      { type: 'doc', title: 'DSH Panel Parity Doc', body: 'Mounted via webServer.' },
      { dataRoot: world.dataRoot, home: world.home },
    )

    const ctx = new Context()
    ctx.provide('systemPrompt', { tools: () => () => {} })
    const toolsFork = ctx.plugin(toolsPlugin)
    await toolsFork
    world.onCleanup(() => toolsFork.dispose())

    const routes = new Map()
    const session = { header: { id: 'dsh-web-parity', cwd: world.repo } }
    ctx.provide('webServer', {
      register: (route) => {
        routes.set(route.path, route)
        return () => routes.delete(route.path)
      },
    })
    ctx.provide('sessions', { get: (id) => (id === session.header.id ? session : undefined) })

    await mountDshFiber(ctx, world.onCleanup, {
      enabled: true,
      vaultPath: world.vault,
      autoCurate: false,
      autoCapture: false,
    })

    for (let tick = 0; tick < 50 && !routes.has('/obsidian-mem/settings'); tick += 1) {
      await new Promise((resolveTick) => setTimeout(resolveTick, 10))
    }
    for (const expected of [
      '/obsidian-mem/panel',
      '/obsidian-mem/graph',
      '/obsidian-mem/settings',
      '/obsidian-mem/memory-panel.js',
      '/obsidian-mem/memory-surface.js',
      '/obsidian-mem/memory-style.js',
      '/obsidian-mem/graph-worker.js',
    ]) {
      assert.ok(routes.has(expected), `DSH apply() missing route ${expected}`)
    }

    const server = createServer((req, res) => {
      const route = routes.get(req.url)
      if (route) return route.handler(req, res)
      res.writeHead(404)
      res.end()
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    world.onCleanup(() => new Promise((ok) => server.close(ok)))
    const baseUrl = `http://127.0.0.1:${server.address().port}`

    for (const assetPath of [
      '/obsidian-mem/memory-panel.js',
      '/obsidian-mem/memory-surface.js',
      '/obsidian-mem/memory-style.js',
      '/obsidian-mem/graph-worker.js',
    ]) {
      const res = await fetch(`${baseUrl}${assetPath}`)
      assert.equal(res.status, 200, assetPath)
      assert.ok((await res.text()).length > 100, assetPath)
    }

    const panelRes = await fetch(`${baseUrl}/obsidian-mem/panel`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-obsidian-mem-panel': '1' },
      body: JSON.stringify({ sessionId: session.header.id, action: 'overview' }),
    })
    assert.equal(panelRes.status, 200)
    const panelJson = await panelRes.json()
    assert.equal(panelJson.ok, true)
    assert.equal(panelJson.value.project.state, 'bound')

    const graphRes = await fetch(`${baseUrl}/obsidian-mem/graph`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: session.header.id, action: 'snapshot' }),
    })
    assert.equal(graphRes.status, 200)
    const graphJson = await graphRes.json()
    assert.equal(graphJson.ok, true)
    assert.ok(graphJson.value.nodes.length >= 1)

    const settingsRes = await fetch(`${baseUrl}/obsidian-mem/settings`)
    assert.equal(settingsRes.status, 200)
    const settingsJson = await settingsRes.json()
    assert.equal(settingsJson.ok, true)
  }

  // 2. Codex panel.mjs routes + codex/panel-browser.mjs VM execution
  {
    const world = createParityWorld(t, 'parity-codex-panel-')
    world.patchProcessEnv()
    const binding = await resolveBinding({
      cwd: world.repo,
      vaultRoot: world.vault,
      mode: 'local',
      dataRoot: world.dataRoot,
      home: world.home,
    })
    await bootstrapVault(binding, { dataRoot: world.dataRoot, home: world.home })

    const panel = await startCodexPanel({ cwd: world.repo })
    world.onCleanup(() => panel.close())
    const origin = new URL(panel.url).origin
    const open = await fetch(panel.url, { redirect: 'manual' })
    assert.equal(open.status, 303)
    const cookie = open.headers.get('set-cookie').split(';')[0]

    const fetched = {}
    for (const path of [
      '/',
      '/codex-panel.js',
      '/codex-panel.css',
      '/obsidian-mem/client.js',
      '/obsidian-mem/memory-panel.js',
      '/obsidian-mem/memory-surface.js',
      '/obsidian-mem/memory-style.js',
    ]) {
      const res = await fetch(`${origin}${path}`, { headers: { cookie } })
      assert.equal(res.status, 200, path)
      const text = await res.text()
      assert.ok(text.length > 50, `${path} must return non-empty body`)
      fetched[path] = text
    }

    const vmEnv = createVmDomAndReact({ locale: 'en' })
    try {
      const vmCtx = vm.createContext(vmEnv.sandbox)
      vm.runInContext(fetched['/codex-panel.js'], vmCtx)
      assert.equal(typeof vmEnv.sandbox.window.__ModuleLoader__?.load, 'function')

      let triggerLocale
      let panelRendered = 0
      let settingsRendered = 0
      vmEnv.sandbox.window.__ModuleLoader__.load({
        factory: (_require, opts) => {
          triggerLocale = opts.onLocaleChange
          return {
            apply(appCtx) {
              appCtx.effect(() => {})
              appCtx.betterSidebar.registerTab({
                component: () => {
                  panelRendered += 1
                  return { type: 'div', props: { children: 'panel' } }
                },
              })
              appCtx.inject(['slots'], ({ slots }) => {
                slots.inject('detail', () => {
                  slots.register('seat', () => {
                    settingsRendered += 1
                    return { type: 'div', props: { children: 'settings' } }
                  })
                })
              })
            },
          }
        },
      })

      assert.equal(panelRendered, 1)
      assert.equal(vmEnv.doc.documentElement.lang, 'en')
      const buttons = collectNodes(vmEnv.getTree()).filter((n) => n.tag === 'button')
      assert.equal(buttons[0].children, 'Memory')
      assert.equal(buttons[1].children, 'Settings')

      triggerLocale('zh')
      assert.equal(vmEnv.doc.documentElement.lang, 'zh')
      const zhButtons = collectNodes(vmEnv.getTree()).filter((n) => n.tag === 'button')
      assert.equal(zhButtons[0].children, '记忆')
      assert.equal(zhButtons[1].children, '设置')

      zhButtons[1].props.onClick()
      assert.equal(settingsRendered, 1)
    } finally {
      vmEnv.cleanup()
    }
  }

  // 3. Antigravity panel-host.mjs routes, validation, and panel-index.html inline scripts in VM
  {
    const world = createParityWorld(t, 'parity-ag-panel-')
    await saveAntigravityConfig({
      dataRoot: world.dataRoot,
      config: { vaultPath: world.vault, autoCurate: false },
    })
    const binding = await resolveBinding({
      cwd: world.repo,
      vaultRoot: world.vault,
      mode: 'local',
      dataRoot: world.dataRoot,
      home: world.home,
    })
    await bootstrapVault(binding, { dataRoot: world.dataRoot, home: world.home })
    await updateConversationState({
      dataRoot: world.dataRoot,
      conversationId: 'ag-panel-parity',
      workspacePaths: [world.repo],
    })

    const runtime = await createAgPanelRuntime({
      dshHome: world.dshHome,
      dataRoot: world.dataRoot,
      home: world.home,
      startQueueWorker: false,
    })
    const started = await startAgPanelServer(runtime, { port: 0 })
    world.onCleanup(async () => {
      await started.close()
      await runtime.close()
    })

    const htmlRes = await fetch(`${started.baseUrl}/`)
    assert.equal(htmlRes.status, 200)
    const html = await htmlRes.text()
    assert.match(html, /__agMemoryBridge/)
    assert.match(html, /ReactDOM\.createRoot/)

    for (const assetPath of [
      '/panel.css',
      '/react.js',
      '/react-dom.js',
      '/preload.js',
      '/obsidian-mem/client.js',
      '/obsidian-mem/memory-panel.js',
      '/obsidian-mem/memory-surface.js',
      '/obsidian-mem/memory-style.js',
      '/obsidian-mem/graph-worker.js',
    ]) {
      const res = await fetch(`${started.baseUrl}${assetPath}`)
      assert.equal(res.status, 200, assetPath)
      assert.ok((await res.text()).length > 10, assetPath)
    }

    const sessionRes = await fetch(
      `${started.baseUrl}/obsidian-mem/antigravity/session?conversationId=ag-panel-parity`,
    )
    assert.equal(sessionRes.status, 200)
    assert.equal((await sessionRes.json()).sessionId, 'ag-panel-parity')

    // Validation checks on panel-host routes (+ 404 verification for absent open-note route).
    const badPanelBody = await fetch(`${started.baseUrl}/obsidian-mem/panel`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{invalid-json',
    })
    assert.equal(badPanelBody.status, 400)

    const forbiddenSettings = await fetch(`${started.baseUrl}/obsidian-mem/settings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'read' }),
    })
    assert.equal(forbiddenSettings.status, 403)

    const openNoteProbe = await fetch(`${started.baseUrl}/obsidian-mem/antigravity/open-note`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-obsidian-mem-panel': '1' },
      body: JSON.stringify({ path: 'Projects/x.md' }),
    })
    assert.equal(openNoteProbe.status, 404)
    assert.equal((await openNoteProbe.json()).error.code, 'not-found')

    // Extract and execute the two inline <script> blocks from antigravity/panel-index.html.
    const inlineScripts = [...html.matchAll(/<script(?:\s+type="module")?>([\s\S]*?)<\/script>/gu)]
      .map((m) => m[1])
      .filter((body) => body.trim() !== '')
    assert.equal(inlineScripts.length, 2)

    const fetchCalls = []
    const vmEnv = createVmDomAndReact({
      search: '?token=parity-tok&conversationId=ag-panel-parity',
      locale: 'en',
      fetchImpl: async (url, init = {}) => {
        fetchCalls.push({ url, init })
        return {
          ok: true,
          json: async () => ({ sessionId: 'ag-panel-parity', cwd: world.repo }),
        }
      },
    })
    try {
      const vmCtx = vm.createContext(vmEnv.sandbox)
      for (const scriptBody of inlineScripts) {
        vm.runInContext(scriptBody, vmCtx)
      }

      assert.equal(typeof vmEnv.sandbox.window.__agMemoryBridge?.getViews, 'function')
      assert.equal(typeof vmEnv.sandbox.window.__ModuleLoader__?.load, 'function')
      assert.equal(vmEnv.doc.documentElement.style.colorScheme, 'dark')

      // Verify window.fetch wrapper adds sidecar + panel headers and normalizes relative path.
      await vmEnv.sandbox.window.fetch('obsidian-mem/panel', { method: 'POST', body: '{}' })
      const postCall = fetchCalls.find((c) => c.url === '/obsidian-mem/panel')
      assert.ok(postCall, 'window.fetch must normalize obsidian-mem/ to /obsidian-mem/')
      assert.equal(postCall.init.headers.get('x-obsidian-mem-panel'), '1')
      assert.equal(postCall.init.headers.get('x-sidecar-token'), 'parity-tok')
      assert.equal(postCall.init.headers.get('content-type'), 'application/json')

      // Verify __ModuleLoader__ mounts panel & settings views into __agMemoryBridge.
      let agLocaleSetter
      vmEnv.sandbox.window.__ModuleLoader__.load({
        factory: (_require, opts) => {
          agLocaleSetter = opts.onLocaleChange
          return {
            apply(appCtx) {
              appCtx.effect(() => {})
              appCtx.betterSidebar.registerTab({
                component: () => ({ type: 'div', props: { children: 'ag-panel' } }),
              })
              appCtx.inject(['slots'], ({ slots }) => {
                slots.inject('detail', () => {
                  slots.register('seat', () => ({
                    type: 'div',
                    props: { children: 'ag-settings' },
                  }))
                })
              })
            },
          }
        },
      })

      const views = vmEnv.sandbox.window.__agMemoryBridge.getViews()
      assert.equal(typeof views.panel, 'function')
      assert.equal(typeof views.settings, 'function')
      agLocaleSetter('zh')
      assert.equal(vmEnv.sandbox.window.__agMemoryBridge.getLocale(), 'zh')

      // Flush pending async fetchSessionInfo microtasks cleanly inside VM lifecycle.
      await new Promise((resolveFlush) => setTimeout(resolveFlush, 0))
    } finally {
      vmEnv.cleanup()
    }
  }
})
