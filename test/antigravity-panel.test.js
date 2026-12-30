import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'

import { saveAntigravityConfig } from '../antigravity/config-store.mjs'
import {
  attachToSidecarApp,
  createPanelRuntime,
  startStandaloneServer,
} from '../antigravity/panel-host.mjs'
import { appendGraphActivity, updateConversationState } from '../antigravity/session-store.mjs'
import { bootstrapVault, resolveBinding } from '../lib/vault.js'

function initGitRepo(dir) {
  execFileSync('git', ['init', '-q'], { cwd: dir })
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
    cleanup: () => fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }),
  }
}

test('panel-host standalone server serves React 18 DSH shell, client assets, panel/graph/settings routes, and SidecarApp bridge', async () => {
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
    let wrote
    try {
      wrote = await opened.write({
        type: 'decision',
        title: 'Panel host verification ADR',
        body: 'Verifies overview and graph APIs through panel-host.',
      })
    } finally {
      await opened.close()
    }
    await appendGraphActivity({
      dataRoot: env.dataRoot,
      conversationId: 'conv-panel-1',
      paths: [wrote.path],
      kind: 'write',
    })

    // 1. HTML + static JS/CSS bundles
    const htmlRes = await fetch(`${started.baseUrl}/`)
    assert.equal(htmlRes.status, 200)
    const html = await htmlRes.text()
    assert.match(html, /--dsw-alias-bg-base/)
    assert.match(html, /__ModuleLoader__/)
    assert.match(html, /onLocaleChange/)
    assert.match(html, /ReactDOM\.createRoot/)
    assert.match(html, /\/panel\.css/)
    assert.match(html, /\/react\.js/)
    assert.match(html, /\/react-dom\.js/)
    assert.match(html, /\/obsidian-mem\/client\.js/)
    assert.doesNotMatch(html, /react-runtime\.js/)
    // window.sidecar.fetch calls global fetch internally; calling it inside window.fetch causes recursion.
    assert.doesNotMatch(html, /window\.sidecar\.fetch\(/)

    const cssRes = await fetch(`${started.baseUrl}/panel.css`)
    assert.equal(cssRes.status, 200)
    assert.match(cssRes.headers.get('content-type') ?? '', /text\/css/)
    assert.match(await cssRes.text(), /#memory\s*>/)

    for (const assetPath of [
      '/react.js',
      '/react-dom.js',
      '/obsidian-mem/client.js',
      '/obsidian-mem/memory-panel.js',
      '/obsidian-mem/memory-surface.js',
      '/obsidian-mem/memory-charts.js',
      '/obsidian-mem/memory-explore.js',
      '/obsidian-mem/memory-heat.js',
      '/obsidian-mem/memory-style.js',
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
    assert.ok(registeredApis.has('GET /react.js'))
    assert.ok(registeredApis.has('GET /react-dom.js'))
    assert.ok(registeredApis.has('GET /panel.css'))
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
