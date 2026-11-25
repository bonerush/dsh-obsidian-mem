import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { saveAntigravityConfig } from '../antigravity/config-store.mjs'
import {
  attachToSidecarApp,
  createPanelRuntime,
  startStandaloneServer,
} from '../antigravity/panel-host.mjs'
import { appendGraphActivity, updateConversationState } from '../antigravity/session-store.mjs'
import { bootstrapVault, resolveBinding } from '../lib/vault.js'

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const RUNTIME_URL = pathToFileURL(join(REPO, 'antigravity', 'react-runtime.js')).href

function initGitRepo(dir) {
  execFileSync('git', ['init', '-q'], { cwd: dir })
}

function createFakeDom() {
  class FakeNode {
    constructor(nodeType, tagName = null, namespaceURI = null) {
      this.nodeType = nodeType
      this.tagName = tagName
      this.namespaceURI = namespaceURI
      this.parentNode = null
      this.childNodes = []
      this.attributes = new Map()
      this.listeners = new Map()
      this.style = {}
      this.value = ''
      this.checked = false
      this.disabled = false
      this.textContent = ''
    }
    appendChild(child) {
      return this.insertBefore(child, null)
    }
    insertBefore(child, ref) {
      if (child.nodeType === 11) {
        for (const grand of [...child.childNodes]) {
          this.insertBefore(grand, ref)
        }
        return child
      }
      if (child.parentNode) child.parentNode.removeChild(child)
      child.parentNode = this
      const idx = ref ? this.childNodes.indexOf(ref) : -1
      if (idx >= 0) this.childNodes.splice(idx, 0, child)
      else this.childNodes.push(child)
      return child
    }
    removeChild(child) {
      const idx = this.childNodes.indexOf(child)
      if (idx >= 0) {
        this.childNodes.splice(idx, 1)
        child.parentNode = null
      }
      return child
    }
    setAttribute(k, v) {
      this.attributes.set(String(k), String(v))
    }
    removeAttribute(k) {
      this.attributes.delete(String(k))
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, new Set())
      this.listeners.get(type).add(fn)
    }
    removeEventListener(type, fn) {
      this.listeners.get(type)?.delete(fn)
    }
    dispatch(type, event = {}) {
      const evt = { type, target: this, currentTarget: this, preventDefault() {}, ...event }
      for (const fn of [...(this.listeners.get(type) ?? [])]) fn(evt)
    }
  }
  return {
    createElement: (tag) =>
      new FakeNode(1, String(tag).toLowerCase(), 'http://www.w3.org/1999/xhtml'),
    createElementNS: (ns, tag) => new FakeNode(1, String(tag), ns),
    createTextNode: (text) => {
      const node = new FakeNode(3, '#text')
      node.textContent = String(text)
      return node
    },
    createDocumentFragment: () => new FakeNode(11, '#fragment'),
    FakeNode,
  }
}

async function makePanelEnv() {
  const root = await fs.mkdtemp(join(tmpdir(), 'ag-panel-test-'))
  const home = join(root, 'home')
  const dshHome = join(home, '.dsh')
  const dataRoot = join(dshHome, 'data', 'obsidian-mem')
  const vaultRoot = join(root, 'vault')
  const projectDir = join(root, 'proj')
  await fs.mkdir(dshHome, { recursive: true })
  await fs.mkdir(vaultRoot, { recursive: true })
  await fs.mkdir(projectDir, { recursive: true })
  initGitRepo(projectDir)

  await saveAntigravityConfig({
    dataRoot,
    config: { vaultPath: vaultRoot, autoCurate: true, autoReview: true },
  })
  const binding = await resolveBinding({
    cwd: projectDir,
    vaultRoot,
    mode: 'local',
    dataRoot,
    home,
  })
  await bootstrapVault(binding, { dataRoot, home })

  return {
    root,
    home,
    dshHome,
    dataRoot,
    vaultRoot,
    projectDir,
    binding,
    cleanup: () => fs.rm(root, { recursive: true, force: true }),
  }
}

test('micro-React runtime handles hooks, keyed reconciliation, SVG namespace, refs, and normalized events', async () => {
  const prevDoc = globalThis.document
  const doc = createFakeDom()
  globalThis.document = doc
  try {
    const React = await import(`${RUNTIME_URL}?v=${Date.now()}`)
    const h = React.createElement
    const container = doc.createElement('div')
    const events = []
    let triggerUpdate = null

    function Counter({ id }) {
      const [count, setCount] = React.useState(0)
      const refObj = React.useRef(null)
      const doubled = React.useMemo(() => count * 2, [count])
      triggerUpdate = () => setCount((c) => c + 1)

      React.useLayoutEffect(() => {
        events.push(`layout-mount:${id}:${refObj.current?.tagName}`)
        return () => events.push(`layout-cleanup:${id}:${count}`)
      }, [id, count])

      React.useEffect(() => {
        events.push(`effect:${id}:${count}`)
        return () => events.push(`effect-cleanup:${id}`)
      }, [id])

      return h(
        'div',
        { ref: refObj, className: 'box' },
        h(
          'svg',
          {
            width: 24,
            height: 24,
            viewBox: '0 0 24 24',
            strokeWidth: 1.7,
            strokeLinecap: 'round',
            strokeLinejoin: 'round',
          },
          h('circle', { cx: 12, cy: 12, r: 4 }),
        ),
        h(
          'button',
          { type: 'button', role: 'tab', 'aria-selected': count > 0, tabIndex: count },
          `${id}:${count}:${doubled}`,
        ),
        h('span', null, `${id}:${count}:${doubled}`),
        h('input', {
          type: 'text',
          value: String(count),
          onChange: (e) => setCount(Number(e.target.value)),
        }),
        h(
          'select',
          { value: count > 0 ? 'b' : 'a' },
          h('option', { value: 'a' }, 'A'),
          h('option', { value: 'b' }, 'B'),
        ),
      )
    }

    React.render(h(Counter, { id: 'a' }), container)
    await new Promise((resolveTick) => setTimeout(resolveTick, 20))

    assert.equal(container.childNodes[0].attributes.get('class'), 'box')
    const svgEl = container.childNodes[0].childNodes[0]
    assert.equal(svgEl.namespaceURI, 'http://www.w3.org/2000/svg')
    assert.equal(svgEl.attributes.get('viewBox'), '0 0 24 24')
    assert.equal(svgEl.attributes.get('stroke-width'), '1.7')
    assert.equal(svgEl.attributes.get('stroke-linecap'), 'round')
    assert.equal(svgEl.attributes.get('stroke-linejoin'), 'round')
    assert.equal(svgEl.childNodes[0].namespaceURI, 'http://www.w3.org/2000/svg')
    const tabBtn = container.childNodes[0].childNodes[1]
    assert.equal(tabBtn.attributes.get('aria-selected'), 'false')
    const selectEl = container.childNodes[0].childNodes[4]
    assert.equal(selectEl.value, 'a')
    assert.ok(events.includes('layout-mount:a:div'))
    assert.ok(events.includes('effect:a:0'))

    triggerUpdate()
    await new Promise((resolveTick) => setTimeout(resolveTick, 20))
    assert.equal(container.childNodes[0].childNodes[2].childNodes[0].textContent, 'a:1:2')
    assert.equal(tabBtn.attributes.get('aria-selected'), 'true')
    assert.equal(selectEl.value, 'b')
    assert.ok(events.includes('layout-cleanup:a:0'))

    const inputEl = container.childNodes[0].childNodes[3]
    inputEl.value = '7'
    inputEl.dispatch('input')
    await new Promise((resolveTick) => setTimeout(resolveTick, 20))
    assert.equal(container.childNodes[0].childNodes[2].childNodes[0].textContent, 'a:7:14')

    React.render(null, container)
    await new Promise((resolveTick) => setTimeout(resolveTick, 20))
    assert.equal(container.childNodes.length, 0)
    assert.ok(events.includes('effect-cleanup:a'))
  } finally {
    globalThis.document = prevDoc
  }
})

test('panel-host standalone server serves HTML shell, client assets, panel/graph/settings routes, and SidecarApp bridge', async () => {
  const env = await makePanelEnv()
  const runtime = await createPanelRuntime({
    dshHome: env.dshHome,
    dataRoot: env.dataRoot,
    home: env.home,
    startQueueWorker: false,
  })
  const started = await startStandaloneServer(runtime, { port: 0 })
  try {
    await updateConversationState({
      dataRoot: env.dataRoot,
      conversationId: 'conv-panel-1',
      workspacePaths: [env.projectDir],
    })
    const opened = await runtime.getServicesForSession('conv-panel-1')
    const wrote = await opened.write({
      type: 'decision',
      title: 'Panel host verification ADR',
      body: 'Verifies overview and graph APIs through panel-host.',
    })
    await appendGraphActivity({
      dataRoot: env.dataRoot,
      conversationId: 'conv-panel-1',
      paths: [wrote.path],
      kind: 'write',
    })

    // 1. HTML + static JS bundles
    const htmlRes = await fetch(`${started.baseUrl}/`)
    assert.equal(htmlRes.status, 200)
    const html = await htmlRes.text()
    assert.match(html, /--dsw-alias-bg-base/)
    assert.match(html, /__ModuleLoader__/)
    assert.match(html, /\/obsidian-mem\/client\.js/)
    // window.sidecar.fetch calls global fetch internally; calling it inside window.fetch causes recursion.
    assert.doesNotMatch(html, /window\.sidecar\.fetch\(/)

    for (const assetPath of [
      '/react-runtime.js',
      '/obsidian-mem/client.js',
      '/obsidian-mem/memory-panel.js',
      '/obsidian-mem/graph-renderer.js',
      '/obsidian-mem/graph-worker.js',
    ]) {
      const assetRes = await fetch(`${started.baseUrl}${assetPath}`)
      assert.equal(assetRes.status, 200, assetPath)
      assert.match(assetRes.headers.get('content-type') ?? '', /javascript/)
    }

    // 2. Session discovery route
    const sessRes = await fetch(
      `${started.baseUrl}/obsidian-mem/antigravity/session?workspaceUri=${encodeURIComponent(pathToFileURL(env.projectDir).href)}`,
    )
    const sessJson = await sessRes.json()
    assert.equal(sessJson.sessionId, 'conv-panel-1')

    // 3. Overview + Graph + Graph Activity
    const panelRes = await fetch(`${started.baseUrl}/obsidian-mem/panel`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-obsidian-mem-panel': '1',
      },
      body: JSON.stringify({ sessionId: 'conv-panel-1', action: 'overview' }),
    })
    const panelJson = await panelRes.json()
    assert.equal(panelRes.status, 200)
    assert.equal(panelJson.ok, true)
    assert.equal(panelJson.value.project.state, 'bound')

    const graphSnap = await (
      await fetch(`${started.baseUrl}/obsidian-mem/graph`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId: 'conv-panel-1', action: 'snapshot' }),
      })
    ).json()
    assert.equal(graphSnap.ok, true)
    assert.ok(graphSnap.value.nodes.length >= 1)

    const graphAct = await (
      await fetch(`${started.baseUrl}/obsidian-mem/graph`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId: 'conv-panel-1', action: 'activity', cursor: 0 }),
      })
    ).json()
    assert.equal(graphAct.ok, true)
    assert.ok(graphAct.value.events.some((e) => e.path === wrote.path))

    // 4. Settings save writes only antigravity-config.json & reloads config
    const readSettings = await (
      await fetch(`${started.baseUrl}/obsidian-mem/settings`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-obsidian-mem-panel': '1',
        },
        body: JSON.stringify({ action: 'read' }),
      })
    ).json()
    assert.equal(readSettings.ok, true)
    assert.equal(readSettings.value.writable, true)

    const nextValues = { ...readSettings.value.values, briefBudgetChars: 3333 }
    const saveSettings = await (
      await fetch(`${started.baseUrl}/obsidian-mem/settings`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-obsidian-mem-panel': '1',
        },
        body: JSON.stringify({ action: 'save', values: nextValues }),
      })
    ).json()
    assert.equal(saveSettings.ok, true)
    assert.ok(saveSettings.value.attempt)

    let pollState = null
    for (let i = 0; i < 20; i += 1) {
      const statusRes = await (
        await fetch(`${started.baseUrl}/obsidian-mem/settings`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-obsidian-mem-panel': '1',
          },
          body: JSON.stringify({ action: 'status', attempt: saveSettings.value.attempt }),
        })
      ).json()
      pollState = statusRes.value?.state
      if (pollState === 'applied' || pollState === 'failed') break
      await new Promise((r) => setTimeout(r, 25))
    }
    assert.equal(pollState, 'applied')

    // 5. SidecarApp attach bridge handles sidecar_sdk (data) convention without req.headers
    const registeredPages = new Map()
    const registeredApis = new Map()
    const fakeSidecarApp = {
      config: { conversationId: 'conv-panel-1', projectId: 'ag-proj' },
      page: (p, fn) => registeredPages.set(p, fn),
      api: (p, fn, method = 'POST') => registeredApis.set(`${method.toUpperCase()} ${p}`, fn),
    }
    class FakeResponse {
      constructor(body, opts = {}) {
        this.body = body
        this.status = opts.status ?? 200
        this.contentType = opts.contentType ?? 'text/plain'
        this.headers = opts.headers ?? {}
      }
    }
    attachToSidecarApp(fakeSidecarApp, runtime, { ResponseClass: FakeResponse })
    assert.ok(registeredPages.has('/'))
    assert.ok(registeredApis.has('POST /obsidian-mem/panel'))
    assert.ok(registeredApis.has('POST /obsidian-mem/settings'))
    assert.ok(registeredApis.has('GET /obsidian-mem/memory-panel.js'))

    const sidecarPanelResp = await registeredApis.get('POST /obsidian-mem/panel')({
      sessionId: 'conv-panel-1',
      action: 'overview',
    })
    assert.equal(sidecarPanelResp.status, 200)
    const sidecarBody = JSON.parse(sidecarPanelResp.body)
    assert.equal(sidecarBody.ok, true)
    assert.equal(sidecarBody.value.project.state, 'bound')
  } finally {
    await started.close()
    await runtime.close()
    await env.cleanup()
  }
})
