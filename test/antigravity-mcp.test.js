import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import vm from 'node:vm'

import { saveAntigravityConfig } from '../antigravity/config-store.mjs'
import { readGraphActivitySince, updateConversationState } from '../antigravity/session-store.mjs'
import {
  callMemoryTool,
  createMemoryPool,
  jsonSchemaFor,
  listTools,
  openMemory,
} from '../antigravity/server.mjs'
import { TOOL_NAMES, TOOL_PARAMETERS } from '../lib/tools.js'

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const SERVER = join(REPO, 'antigravity', 'server.mjs')

function initGitRepo(dir) {
  execFileSync('git', ['init', '-q'], { cwd: dir })
}

async function makeTempMcpEnv() {
  const root = await fs.mkdtemp(join(tmpdir(), 'ag-mcp-test-'))
  const home = join(root, 'home')
  const dshHome = join(home, '.dsh')
  const vaultRoot = join(root, 'vault')
  const projA = join(root, 'proj-a')
  const projB = join(root, 'proj-b')
  await fs.mkdir(dshHome, { recursive: true })
  await fs.mkdir(vaultRoot, { recursive: true })
  await fs.mkdir(projA, { recursive: true })
  await fs.mkdir(projB, { recursive: true })
  initGitRepo(projA)
  initGitRepo(projB)
  return {
    root,
    home,
    dshHome,
    dataRoot: join(dshHome, 'data', 'obsidian-mem'),
    vaultRoot,
    projA,
    projB,
    cleanup: () => fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }),
  }
}

test('listTools mirrors TOOL_NAMES and TOOL_PARAMETERS in order', () => {
  const tools = listTools()
  assert.deepEqual(
    tools.map((t) => t.name),
    TOOL_NAMES,
  )
  for (const tool of tools) {
    assert.deepEqual(tool.inputSchema, jsonSchemaFor(TOOL_PARAMETERS[tool.name]))
  }
})

test('openMemory inherits DSH cordis.patch.yml config and records graph activity on tool calls', async () => {
  const env = await makeTempMcpEnv()
  try {
    const profileDir = join(env.dshHome, 'profiles', 'desktop')
    await fs.mkdir(profileDir, { recursive: true })
    await fs.writeFile(
      join(profileDir, 'cordis.patch.yml'),
      `- insert:\n    - id: obsidian-mem\n      name: dsh-obsidian-mem\n      config:\n        vaultPath: ${env.vaultRoot}\n`,
      'utf8',
    )

    const opened = await openMemory({
      cwd: env.projA,
      dshHome: env.dshHome,
      home: env.home,
      conversationId: 'conv-mcp-1',
    })
    assert.equal(opened.config.vaultPath, env.vaultRoot)

    const wrote = await callMemoryTool(
      opened,
      'mem_write',
      {
        type: 'decision',
        title: 'Antigravity MCP uses shared DSH vault',
        body: 'Verified via openMemory test.',
      },
      { conversationId: 'conv-mcp-1' },
    )
    assert.ok(wrote.id)

    const activity = await readGraphActivitySince({
      dataRoot: opened.dataRoot,
      conversationId: 'conv-mcp-1',
      after: 0,
    })
    assert.ok(activity.events.some((event) => event.kind === 'write' && event.path === wrote.path))

    await opened.services.close()
  } finally {
    await env.cleanup()
  }
})

test('createMemoryPool hot-reloads when antigravity-config.json changes', async () => {
  const env = await makeTempMcpEnv()
  try {
    await saveAntigravityConfig({
      dataRoot: env.dataRoot,
      config: { vaultPath: env.vaultRoot, briefBudgetChars: 2400 },
    })
    const pool = createMemoryPool({
      dshHome: env.dshHome,
      home: env.home,
    })
    const first = await pool.acquire({ cwd: env.projA })
    assert.equal(first.config.briefBudgetChars, 2400)

    await saveAntigravityConfig({
      dataRoot: env.dataRoot,
      config: { vaultPath: env.vaultRoot, briefBudgetChars: 3600 },
    })
    const second = await pool.acquire({ cwd: env.projA })
    assert.equal(second.config.briefBudgetChars, 3600)
    assert.notEqual(first, second)

    await pool.close()
  } finally {
    await env.cleanup()
  }
})

test('stdio MCP server switches workspace dynamically across roots/list_changed and handles errors cleanly', async () => {
  const env = await makeTempMcpEnv()
  try {
    await saveAntigravityConfig({
      dataRoot: env.dataRoot,
      config: { vaultPath: env.vaultRoot },
    })
    await updateConversationState({
      dataRoot: env.dataRoot,
      conversationId: 'conv-live-a',
      workspacePaths: [env.projA],
    })

    const child = spawn(process.execPath, [SERVER], {
      cwd: REPO,
      env: {
        ...process.env,
        HOME: env.home,
        USERPROFILE: env.home,
        DSH_HOME: env.dshHome,
        OBSIDIAN_MEM_VAULT: env.vaultRoot,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    delete child.spawnargs
    const lines = createInterface({ input: child.stdout })
    try {
      const iterator = lines[Symbol.asyncIterator]()
      const send = (msg) => child.stdin.write(`${JSON.stringify(msg)}\n`)
      const nextMsg = async () => {
        const { value, done } = await iterator.next()
        if (done) throw new Error('server closed unexpectedly')
        return JSON.parse(value)
      }

      // 1. initialize with roots capability
      send({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-06-18', capabilities: { roots: { listChanged: true } } },
      })
      const initReply = await nextMsg()
      assert.equal(initReply.id, 1)
      assert.equal(initReply.result.serverInfo.name, 'dsh-obsidian-mem')

      // Server immediately asks roots/list
      const rootsReq1 = await nextMsg()
      assert.equal(rootsReq1.method, 'roots/list')
      send({
        jsonrpc: '2.0',
        id: rootsReq1.id,
        result: { roots: [{ uri: pathToFileURL(env.projA).href }] },
      })
      send({ jsonrpc: '2.0', method: 'notifications/initialized' })

      // 2. Write note into workspace A
      send({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'mem_write',
          arguments: {
            type: 'gotcha',
            title: 'Workspace A pitfall marker',
            body: 'Specific to proj-a only.',
          },
        },
      })
      const writeARes = await nextMsg()
      assert.equal(writeARes.id, 2)
      assert.notEqual(
        writeARes.result.isError,
        true,
        writeARes.result.content?.[0]?.text ?? 'unexpected isError',
      )
      const parsedA = JSON.parse(writeARes.result.content[0].text)
      assert.ok(parsedA.path.includes('proj-a'))

      // 3. Switch active root to workspace B
      await updateConversationState({
        dataRoot: env.dataRoot,
        conversationId: 'conv-live-b',
        workspacePaths: [env.projB],
      })
      send({ jsonrpc: '2.0', method: 'notifications/roots/list_changed' })
      const rootsReq2 = await nextMsg()
      assert.equal(rootsReq2.method, 'roots/list')
      send({
        jsonrpc: '2.0',
        id: rootsReq2.id,
        result: { roots: [{ uri: pathToFileURL(env.projB).href }] },
      })

      send({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'mem_write',
          arguments: {
            type: 'gotcha',
            title: 'Workspace B pitfall marker',
            body: 'Specific to proj-b only.',
          },
        },
      })
      const writeBRes = await nextMsg()
      assert.equal(writeBRes.id, 3)
      assert.notEqual(
        writeBRes.result.isError,
        true,
        writeBRes.result.content?.[0]?.text ?? 'unexpected isError',
      )
      const parsedB = JSON.parse(writeBRes.result.content[0].text)
      assert.ok(parsedB.path.includes('proj-b'))

      // 4. Searching in workspace B sees B's note, not A's (project scope isolation)
      send({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: {
          name: 'mem_search',
          arguments: { query: 'Workspace pitfall marker', scope: 'project' },
        },
      })
      const searchRes = await nextMsg()
      const envelope = JSON.parse(searchRes.result.content[0].text)
      assert.equal(
        envelope.hits.some((hit) => hit.title.includes('Workspace B')),
        true,
      )
      assert.equal(
        envelope.hits.some((hit) => hit.title.includes('Workspace A')),
        false,
      )

      // 5. Unknown tool returns isError without killing server
      send({
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: { name: 'mem_bogus', arguments: {} },
      })
      const errRes = await nextMsg()
      assert.equal(errRes.result.isError, true)

      // 6. MCP App metadata, UI resource & in-process RPC bridge for Antigravity left sidebar
      send({ jsonrpc: '2.0', id: 6, method: 'tools/list' })
      const toolsListRes = await nextMsg()
      const panelTool = toolsListRes.result.tools.find((item) => item.name === 'mem_panel')
      const rpcTool = toolsListRes.result.tools.find((item) => item.name === 'mem_app_rpc')
      assert.ok(panelTool)
      assert.equal(panelTool._meta?.ui?.resourceUri, 'ui://obsidian-mem/panel.html')
      assert.ok(
        panelTool._meta?.['com.google.antigravity/ui']?.entrypoints?.some(
          (entry) => entry.type === 'global',
        ),
      )
      assert.deepEqual(rpcTool?._meta?.ui?.visibility, ['app'])

      send({ jsonrpc: '2.0', id: 7, method: 'resources/list' })
      const resList = await nextMsg()
      assert.equal(resList.result.resources[0].uri, 'ui://obsidian-mem/panel.html')
      assert.equal(resList.result.resources[0].mimeType, 'text/html;profile=mcp-app')

      send({
        jsonrpc: '2.0',
        id: 8,
        method: 'resources/read',
        params: { uri: 'ui://obsidian-mem/panel.html' },
      })
      const resRead = await nextMsg()
      const appHtml = resRead.result.contents[0].text
      assert.match(appHtml, /ui\/initialize/)
      assert.match(appHtml, /ag-workspace-select/)
      assert.match(appHtml, /ReactDOM\.createRoot/)
      assert.match(appHtml, /window\.__agGraphWorkerFactory/)
      assert.doesNotMatch(appHtml, /<script[^>]+src=/i)

      // Execute the embedded SEP-1865 React 18 bundle + Worker in an isolated VM context
      const scripts = [...appHtml.matchAll(/<script>([\s\S]*?)<\/script>/gu)].map((m) => m[1])
      assert.equal(scripts.length, 6)
      const noop = () => {}
      let fakeDoc
      const makeNode = (tag, nodeType = 1) => ({
        nodeType,
        tagName: tag,
        namespaceURI: 'http://www.w3.org/1999/xhtml',
        get ownerDocument() {
          return fakeDoc
        },
        style: {
          setProperty(key, value) {
            this[key] = value
          },
        },
        childNodes: [],
        firstChild: null,
        lastChild: null,
        nextSibling: null,
        parentNode: null,
        textContent: '',
        appendChild(child) {
          child.parentNode = this
          this.childNodes.push(child)
          if (!this.firstChild) this.firstChild = child
          this.lastChild = child
          return child
        },
        insertBefore: noop,
        removeChild: noop,
        setAttribute: noop,
        removeAttribute: noop,
        addEventListener: noop,
        removeEventListener: noop,
        contains: () => false,
      })
      const rootNode = makeNode('div', 1)
      fakeDoc = {
        documentElement: { style: { setProperty: noop } },
        body: { setAttribute: noop, removeAttribute: noop },
        head: makeNode('head', 1),
        activeElement: null,
        getElementById: (id) => (id === 'memory' ? rootNode : null),
        querySelector: () => null,
        createElement: (t) => makeNode(t, 1),
        createElementNS: (_ns, t) => makeNode(t, 1),
        createTextNode: (t) => ({ nodeType: 3, textContent: String(t), ownerDocument: fakeDoc }),
        createDocumentFragment: () => makeNode('#fragment', 11),
        addEventListener: noop,
        removeEventListener: noop,
      }
      const vmTimers = []
      const sandbox = {
        window: null,
        parent: { postMessage: noop },
        HTMLIFrameElement: function () {},
        document: fakeDoc,
        navigator: { language: 'en-US', languages: ['en-US'] },
        localStorage: { getItem: () => null, setItem: noop, length: 0 },
        location: { href: 'about:blank', search: '' },
        Response: globalThis.Response,
        Headers: globalThis.Headers,
        DOMException: globalThis.DOMException,
        Float32Array: globalThis.Float32Array,
        addEventListener: noop,
        matchMedia: () => ({ matches: true, addEventListener: noop }),
        queueMicrotask,
        setTimeout: (fn, ms) => {
          const handle = setTimeout(fn, ms)
          vmTimers.push(handle)
          return handle
        },
        clearTimeout,
        setInterval: (fn, ms) => {
          const handle = setInterval(fn, ms)
          vmTimers.push(handle)
          return handle
        },
        clearInterval,
        console,
        URLSearchParams,
        Map,
        Set,
        Promise,
        Object,
        Array,
        JSON,
        Math,
        Date,
        RegExp,
        Error,
        TypeError,
        RangeError,
        String,
        Number,
        Boolean,
      }
      sandbox.window = sandbox
      sandbox.globalThis = sandbox
      sandbox.self = sandbox
      const vmCtx = vm.createContext(sandbox)
      try {
        for (const body of scripts) vm.runInContext(body, vmCtx)
        const bridgeState = sandbox.__agMcpBridge.getState()
        assert.equal(typeof bridgeState.panel, 'function')
        assert.equal(typeof bridgeState.settings, 'function')
        // The embedded host resolves the same offline modules as the HTTP shell.
        const charts = sandbox.__agImport('./memory-charts.js')
        assert.equal(charts.calendarModel([]).total, 0)
        const { createAreaView } = sandbox.__agImport('./memory-surface.js')
        assert.equal(typeof createAreaView({ React: sandbox.React, locale: 'zh' }), 'function')
        const { flowModel } = sandbox.__agImport('./memory-explore.js')
        assert.equal(
          flowModel(
            [{ type: 'doc', level: 'here' }],
            () => '',
            () => '',
          ).paths[0].id,
          'here/doc',
        )
        assert.equal(typeof sandbox.__agImport('./memory-heat.js').mountHeatNumbers, 'function')
        const worker = new sandbox.Worker('/obsidian-mem/graph-worker.js')
        let workerErr = null
        worker.onerror = (err) => {
          workerErr = err
        }
        const workerTick = await new Promise((resolveTick) => {
          const bail = setTimeout(() => resolveTick(null), 500)
          worker.onmessage = (evt) => {
            clearTimeout(bail)
            resolveTick(evt.data)
          }
          worker.postMessage({
            nodes: { a: [0, 0], b: [10, 10] },
            links: [['a', 'b']],
            alpha: 1,
            run: true,
          })
        })
        worker.terminate()
        assert.equal(workerErr, null)
        assert.ok(Array.isArray(workerTick?.id) && workerTick.id.length === 2)
      } finally {
        for (const handle of vmTimers) {
          clearTimeout(handle)
          clearInterval(handle)
        }
      }

      send({
        jsonrpc: '2.0',
        id: 9,
        method: 'tools/call',
        params: { name: 'mem_panel', arguments: {} },
      })
      const panelCallRes = await nextMsg()
      assert.equal(panelCallRes.result.structuredContent.initialView, 'overview')
      assert.ok(panelCallRes.result.structuredContent.activeSession.sessionId)

      send({
        jsonrpc: '2.0',
        id: 10,
        method: 'tools/call',
        params: {
          name: 'mem_app_rpc',
          arguments: { action: 'panel', payload: { action: 'overview' } },
        },
      })
      const appOverviewRes = await nextMsg()
      assert.equal(appOverviewRes.result.structuredContent.ok, true)
      assert.equal(appOverviewRes.result.structuredContent.value.project.state, 'bound')

      send({
        jsonrpc: '2.0',
        id: 11,
        method: 'tools/call',
        params: {
          name: 'mem_app_rpc',
          arguments: { action: 'graph', payload: { action: 'snapshot', scope: 'all' } },
        },
      })
      const appGraphRes = await nextMsg()
      assert.equal(appGraphRes.result.structuredContent.ok, true)
      assert.ok(appGraphRes.result.structuredContent.value.nodes.length >= 1)

      send({
        jsonrpc: '2.0',
        id: 12,
        method: 'tools/call',
        params: {
          name: 'mem_app_rpc',
          arguments: { action: 'settings', payload: { action: 'read' } },
        },
      })
      const appSettingsRes = await nextMsg()
      assert.equal(appSettingsRes.result.structuredContent.ok, true)
      assert.equal(appSettingsRes.result.structuredContent.value.writable, true)

      send({
        jsonrpc: '2.0',
        id: 13,
        method: 'tools/call',
        params: {
          name: 'mem_app_rpc',
          arguments: { action: 'read_note', payload: { path: parsedB.path } },
        },
      })
      const appNoteRes = await nextMsg()
      assert.equal(appNoteRes.result.structuredContent.ok, true)
      assert.match(appNoteRes.result.structuredContent.value.body, /Specific to proj-b/)

      child.stdin.end()
    } finally {
      lines.close()
      if (child.exitCode === null) child.kill('SIGKILL')
      await new Promise((resolveExit) => child.once('exit', resolveExit))
    }

    // 7. openMemory wires kickQueueWorker into mem_admin(action="jobs", retry=true)
    let kicked = 0
    const openedRetry = await openMemory({
      cwd: env.projB,
      dshHome: env.dshHome,
      home: env.home,
      kickQueueWorker: () => {
        kicked += 1
      },
    })
    try {
      const retryQueueDir = join(env.dataRoot, 'pending')
      await fs.mkdir(retryQueueDir, { recursive: true })
      await fs.writeFile(
        join(retryQueueDir, 'job-retry-test-1.json'),
        JSON.stringify({
          schema: 1,
          jobId: 'job-retry-test-1',
          sessionId: 'sess-retry-1',
          projectId: 'not-used-here',
          fromSeq: 1,
          toSeq: 4,
          state: 'failed',
          attempts: 3,
          safeInput: 'test',
          allowedEvents: [],
          route: {},
        }),
        'utf8',
      )
      const retried = await callMemoryTool(openedRetry, 'mem_admin', {
        action: 'jobs',
        retry: true,
        jobId: 'job-retry-test-1',
      })
      assert.equal(retried.result.status, 'retried')
      assert.equal(kicked, 1)
    } finally {
      await openedRetry.services.close()
    }
  } finally {
    await env.cleanup()
  }
})
