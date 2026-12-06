// @ts-check
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { resolveDataRoot } from '../lib/paths.js'

import { resolveDshHome } from './config-store.mjs'
import { createPanelRuntime } from './panel-host.mjs'
import { listRecentSessions } from './session-store.mjs'

const require = createRequire(import.meta.url)
const HERE = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(HERE, '..')
const LIB_DIR = join(REPO_ROOT, 'lib')
const PANEL_CSS_PATH = join(REPO_ROOT, 'codex', 'panel.css')
const REACT_UMD_PATH = join(
  dirname(require.resolve('react/package.json')),
  'umd',
  'react.production.min.js',
)
const REACT_DOM_UMD_PATH = join(
  dirname(require.resolve('react-dom/package.json')),
  'umd',
  'react-dom.production.min.js',
)

/** SEP-1865 MCP App resource URI for the Obsidian Memory global sidebar & inline UI. */
export const PANEL_RESOURCE_URI = 'ui://obsidian-mem/panel.html'

/** MCP App tool names exposed alongside the six core DSH memory tools. */
export const UI_TOOL_NAMES = Object.freeze(['mem_panel', 'mem_app_rpc'])

const UI_TOOL_SET = new Set(UI_TOOL_NAMES)

let cachedPanelHtml = null

function wrapBrowserEsm(source) {
  const exportedNames = []
  const body = source
    .replace(
      /^import\s+\{([^}]+)\}\s+from\s+['"]([^'"]+)['"]\s*;?$/gmu,
      (_all, names, specifier) => `const {${names}} = __agImport(${JSON.stringify(specifier)})`,
    )
    .replace(/^export\s+async\s+function\s+([A-Za-z_$][\w$]*)/gmu, (_all, name) => {
      exportedNames.push(name)
      return `async function ${name}`
    })
    .replace(/^export\s+function\s+([A-Za-z_$][\w$]*)/gmu, (_all, name) => {
      exportedNames.push(name)
      return `function ${name}`
    })
    .replace(/^export\s+(const|let|var)\s+([A-Za-z_$][\w$]*)/gmu, (_all, kind, name) => {
      exportedNames.push(name)
      return `${kind} ${name}`
    })
  return `() => {\n${body}\nreturn { ${exportedNames.join(', ')} }\n}`
}

function rewriteClientModule(source) {
  return source.replace(
    /import\((['"])(\/obsidian-mem\/[^'"]+)\1\)/gu,
    (_all, _quote, spec) => `Promise.resolve(__agImport(${JSON.stringify(spec)}))`,
  )
}

function mcpAppBootstrapScript() {
  return String.raw`;(() => {
  try {
    void window.localStorage?.length
  } catch {
    const store = new Map()
    const memStorage = {
      get length() {
        return store.size
      },
      key(index) {
        return [...store.keys()][index] ?? null
      },
      getItem(k) {
        const key = String(k)
        return store.has(key) ? store.get(key) : null
      },
      setItem(k, v) {
        store.set(String(k), String(v))
      },
      removeItem(k) {
        store.delete(String(k))
      },
      clear() {
        store.clear()
      },
    }
    try {
      Object.defineProperty(window, 'localStorage', {
        configurable: true,
        get: () => memStorage,
      })
    } catch {
      // Host disallows overriding localStorage; callers already guard access.
    }
  }

  let rpcId = 1
  const pendingRpc = new Map()
  const hostListeners = new Set()

  const hostState = {
    initialized: false,
    sessions: [],
    activeSession: { sessionId: null, cwd: null },
    initialView: null,
    initialQuery: '',
    hostContext: null,
  }

  function notifyHost() {
    for (const fn of hostListeners) fn()
  }

  function applyThemeFromHost(ctx) {
    if (!ctx || typeof ctx !== 'object') return
    if (ctx.theme === 'dark' || ctx.theme === 'light') {
      document.documentElement.style.colorScheme = ctx.theme
      if (ctx.theme === 'dark') document.body.setAttribute('data-ds-dark-theme', '1')
      else document.body.removeAttribute('data-ds-dark-theme')
    }
    const vars = ctx.styles?.variables
    if (vars && typeof vars === 'object') {
      for (const [key, val] of Object.entries(vars)) {
        if (typeof key === 'string' && key.startsWith('--') && typeof val === 'string') {
          document.documentElement.style.setProperty(key, val)
        }
      }
    }
  }

  try {
    const dark =
      typeof window.matchMedia === 'function'
        ? window.matchMedia('(prefers-color-scheme: dark)').matches
        : true
    document.documentElement.style.colorScheme = dark ? 'dark' : 'light'
    if (dark) document.body.setAttribute('data-ds-dark-theme', '1')
    window.matchMedia?.('(prefers-color-scheme: dark)')?.addEventListener?.('change', (ev) => {
      if (hostState.hostContext?.theme) return
      const isDark = Boolean(ev.matches)
      document.documentElement.style.colorScheme = isDark ? 'dark' : 'light'
      if (isDark) document.body.setAttribute('data-ds-dark-theme', '1')
      else document.body.removeAttribute('data-ds-dark-theme')
    })
  } catch {
    // Default CSS scheme remains active.
  }

  function postToHost(msg) {
    if (window.parent && window.parent !== window) {
      window.parent.postMessage(msg, '*')
    }
  }

  function sendRpcRequest(method, params, signal) {
    return new Promise((resolveReq, rejectReq) => {
      if (signal?.aborted) {
        rejectReq(new DOMException('Aborted', 'AbortError'))
        return
      }
      if (!window.parent || window.parent === window) {
        rejectReq(new Error('No MCP host parent window attached'))
        return
      }
      const id = rpcId
      rpcId += 1
      const timer = setTimeout(() => {
        if (pendingRpc.delete(id)) rejectReq(new Error('MCP App host request timed out'))
      }, 15000)
      const onAbort = () => {
        clearTimeout(timer)
        pendingRpc.delete(id)
        rejectReq(new DOMException('Aborted', 'AbortError'))
      }
      signal?.addEventListener?.('abort', onAbort, { once: true })
      pendingRpc.set(id, {
        resolve(value) {
          clearTimeout(timer)
          signal?.removeEventListener?.('abort', onAbort)
          resolveReq(value)
        },
        reject(error) {
          clearTimeout(timer)
          signal?.removeEventListener?.('abort', onAbort)
          rejectReq(error)
        },
      })
      postToHost({ jsonrpc: '2.0', id, method, params })
    })
  }

  function applyBootstrapPayload(data) {
    if (!data || typeof data !== 'object') return
    if (Array.isArray(data.sessions)) hostState.sessions = data.sessions
    if (data.activeSession && typeof data.activeSession === 'object') {
      if (!hostState.activeSession.sessionId && !hostState.activeSession.cwd) {
        hostState.activeSession = data.activeSession
      }
    }
    if (typeof data.initialView === 'string') hostState.initialView = data.initialView
    if (typeof data.initialQuery === 'string') hostState.initialQuery = data.initialQuery
    notifyHost()
  }

  window.addEventListener('message', (event) => {
    const msg = event?.data
    if (!msg || typeof msg !== 'object') return
    if (msg.id !== undefined && pendingRpc.has(msg.id)) {
      const entry = pendingRpc.get(msg.id)
      pendingRpc.delete(msg.id)
      if (msg.error) entry.reject(new Error(msg.error.message || 'MCP host RPC error'))
      else entry.resolve(msg.result)
      return
    }
    if (msg.method === 'ui/notifications/host-context-changed') {
      hostState.hostContext = { ...(hostState.hostContext || {}), ...(msg.params || {}) }
      applyThemeFromHost(hostState.hostContext)
      return
    }
    if (msg.method === 'ui/notifications/tool-input') {
      const args = msg.params?.arguments
      if (args && typeof args === 'object') {
        if (typeof args.view === 'string') hostState.initialView = args.view
        if (typeof args.query === 'string') hostState.initialQuery = args.query
        notifyHost()
      }
      return
    }
    if (msg.method === 'ui/notifications/tool-result') {
      const sc = msg.params?.structuredContent
      applyBootstrapPayload(sc)
    }
  })

  async function callAppRpc(action, payload, signal) {
    const res = await sendRpcRequest(
      'tools/call',
      {
        name: 'mem_app_rpc',
        arguments: {
          action,
          ...(hostState.activeSession?.sessionId ? { sessionId: hostState.activeSession.sessionId } : {}),
          ...(hostState.activeSession?.cwd ? { cwd: hostState.activeSession.cwd } : {}),
          payload: payload || {},
        },
      },
      signal,
    )
    if (res?.structuredContent !== undefined) return res.structuredContent
    const text = res?.content?.[0]?.text
    if (typeof text === 'string' && text.trim() !== '') return JSON.parse(text)
    return { ok: false, error: { code: 'unavailable', message: 'Empty RPC reply' } }
  }

  const nativeFetch = typeof window.fetch === 'function' ? window.fetch.bind(window) : null
  window.fetch = async (input, init = {}) => {
    const rawUrl = typeof input === 'string' ? input : input?.url ?? ''
    const cleanUrl = rawUrl.replace(/^https?:\/\/[^/]+/u, '').replace(/^\.\//u, '')
    const match = cleanUrl.match(/^\/?obsidian-mem\/(panel|graph|settings)$/)
    if (!match) {
      if (nativeFetch) return nativeFetch(input, init)
      throw new Error('Blocked external fetch inside MCP App sandbox: ' + rawUrl)
    }
    const action = match[1]
    const payload =
      typeof init?.body === 'string' && init.body.trim() !== ''
        ? JSON.parse(init.body)
        : init?.body && typeof init.body === 'object'
          ? init.body
          : {}
    const envelope = await callAppRpc(action, payload, init?.signal)
    if (envelope?.resolvedSession?.sessionId && !hostState.activeSession?.sessionId) {
      hostState.activeSession = {
        ...hostState.activeSession,
        sessionId: envelope.resolvedSession.sessionId,
        cwd: envelope.resolvedSession.cwd ?? hostState.activeSession?.cwd ?? null,
      }
      notifyHost()
    }
    const ok = envelope?.ok !== false
    const status = ok ? 200 : Number.isInteger(envelope?.error?.status) ? envelope.error.status : 400
    return new Response(JSON.stringify(envelope), {
      status,
      headers: { 'content-type': 'application/json' },
    })
  }

  const NativeWorker = window.Worker
  window.Worker = class InlineGraphWorker {
    constructor(url) {
      if (String(url) !== '/obsidian-mem/graph-worker.js' && typeof NativeWorker === 'function') {
        return new NativeWorker(url)
      }
      this.onmessage = null
      this.onerror = null
      this._terminated = false
      const timers = new Set()
      this._timers = timers
      const selfScope = {
        onmessage: null,
        postMessage: (msg) => {
          if (this._terminated) return
          queueMicrotask(() => {
            if (!this._terminated && typeof this.onmessage === 'function') {
              this.onmessage({ data: msg })
            }
          })
        },
      }
      this._self = selfScope
      const wSetTimeout = (cb, ms) => {
        if (this._terminated) return 0
        const id = setTimeout(() => {
          timers.delete(id)
          if (!this._terminated) cb()
        }, ms)
        timers.add(id)
        return id
      }
      const wClearTimeout = (id) => {
        timers.delete(id)
        clearTimeout(id)
      }
      try {
        window.__agGraphWorkerFactory(selfScope, selfScope.postMessage, wSetTimeout, wClearTimeout)
      } catch (err) {
        queueMicrotask(() => {
          if (typeof this.onerror === 'function') this.onerror(err)
        })
      }
    }
    postMessage(data) {
      if (this._terminated) return
      const fn = this._self?.onmessage
      if (typeof fn === 'function') {
        queueMicrotask(() => {
          if (!this._terminated) fn({ data })
        })
      }
    }
    terminate() {
      this._terminated = true
      for (const id of this._timers) clearTimeout(id)
      this._timers.clear()
      if (this._self) this._self.onmessage = null
    }
  }

  const moduleFactories = new Map()
  const moduleCache = new Map()
  window.__agRegisterModule = (spec, factory) => {
    moduleFactories.set(spec, factory)
  }
  window.__agImport = (spec) => {
    const key = spec.startsWith('./') ? '/obsidian-mem/' + spec.slice(2) : spec
    if (moduleCache.has(key)) return moduleCache.get(key)
    const factory = moduleFactories.get(key)
    if (typeof factory !== 'function') {
      throw new Error('Unknown bundled module: ' + spec)
    }
    const exportsObj = factory()
    moduleCache.set(key, exportsObj)
    return exportsObj
  }

  const LOCALE_KEY = 'dsh-obsidian-mem:locale'
  let mountedLocale = (() => {
    try {
      const v = localStorage.getItem(LOCALE_KEY)
      if (v === 'en' || v === 'zh') return v
      return 'en'
    } catch {
      return String(navigator?.language ?? '').toLowerCase().startsWith('zh') ? 'zh' : 'en'
    }
  })()
  let panelView = null
  let settingsView = null

  window.__ModuleLoader__ = {
    load(mod) {
      if (!mod || typeof mod.factory !== 'function') return
      const plugin = mod.factory((name) => (name === 'react' ? window.React : null), {
        onLocaleChange(next) {
          mountedLocale = next === 'en' ? 'en' : 'zh'
          notifyHost()
        },
      })
      plugin?.apply?.({
        effect(fn) {
          fn()
        },
        betterSidebar: {
          registerTab(tab) {
            panelView = tab?.component ?? null
            notifyHost()
            return () => {}
          },
        },
        inject(_deps, fn) {
          fn({
            slots: {
              inject(_slotName, inner) {
                inner()
              },
              register(_meta, factory) {
                settingsView = () => factory({ view: 'detail' })
                notifyHost()
                return () => {}
              },
            },
          })
        },
      })
    },
  }

  window.__agMcpBridge = {
    subscribe(fn) {
      hostListeners.add(fn)
      return () => hostListeners.delete(fn)
    },
    getState: () => ({
      ...hostState,
      panel: panelView,
      settings: settingsView,
      locale: mountedLocale,
    }),
    selectWorkspace(key) {
      const match = hostState.sessions.find(
        (item) => (item.sessionId || '') + '::' + (item.cwd || '') === key,
      )
      if (match) {
        hostState.activeSession = { sessionId: match.sessionId, cwd: match.cwd }
        notifyHost()
      }
    },
    async init() {
      try {
        const initRes = await sendRpcRequest('ui/initialize', {
          protocolVersion: '2026-01-26',
          appInfo: { name: 'obsidian-mem-panel', version: '3.0.0' },
          appCapabilities: {},
        })
        hostState.hostContext = initRes?.hostContext ?? null
        applyThemeFromHost(hostState.hostContext)
        postToHost({ jsonrpc: '2.0', method: 'ui/notifications/initialized', params: {} })
        const boot = await callAppRpc('bootstrap', {})
        applyBootstrapPayload(boot)
      } catch {
        // Standalone tests without parent host stay functional via default state.
      } finally {
        hostState.initialized = true
        notifyHost()
      }
    },
  }
})()`
}

function mcpAppMountScript() {
  return `;(() => {
  const React = window.React
  const ReactDOM = window.ReactDOM
  const h = React.createElement

  function sessionKeyOf(s) {
    return (s?.sessionId || '') + '::' + (s?.cwd || '')
  }

  function McpAppShell() {
    const [, setTick] = React.useState(0)
    const [showSettings, setShowSettings] = React.useState(false)
    const appliedHintRef = React.useRef('')

    React.useEffect(() => window.__agMcpBridge.subscribe(() => setTick((n) => n + 1)), [])
    React.useEffect(() => {
      void window.__agMcpBridge.init()
    }, [])

    const snap = window.__agMcpBridge.getState()
    const en = snap.locale === 'en'

    React.useEffect(() => {
      const hintKey = String(snap.initialView || '') + '|' + String(snap.initialQuery || '')
      if (!hintKey || hintKey === '|' || appliedHintRef.current === hintKey) return
      appliedHintRef.current = hintKey
      if (snap.initialView === 'settings') {
        setShowSettings(true)
        return
      }
      setShowSettings(false)
    }, [snap.initialView, snap.initialQuery])

    const activeKey = sessionKeyOf(snap.activeSession)

    return h(
      React.Fragment,
      null,
      h(
        'header',
        null,
        h(
          'button',
          {
            type: 'button',
            'aria-pressed': String(!showSettings),
            onClick: () => setShowSettings(false),
          },
          en ? 'Memory' : '记忆',
        ),
        h(
          'button',
          {
            type: 'button',
            'aria-pressed': String(showSettings),
            onClick: () => setShowSettings(true),
          },
          en ? 'Settings' : '设置',
        ),
        snap.sessions.length > 0
          ? h(
              'select',
              {
                className: 'ag-workspace-select',
                'aria-label': en ? 'Workspace' : '工作区',
                value: activeKey,
                onChange: (ev) => window.__agMcpBridge.selectWorkspace(ev.target.value),
              },
              snap.sessions.map((entry) => {
                const key = sessionKeyOf(entry)
                return h('option', { key, value: key }, entry.label || entry.cwd || entry.sessionId)
              }),
            )
          : null,
      ),
      h(
        'section',
        { className: 'memory-page', hidden: showSettings },
        snap.panel
          ? h(snap.panel, {
              key: activeKey || 'default',
              scope: { sessionId: snap.activeSession?.sessionId ?? null },
              visible: !showSettings,
            })
          : null,
      ),
      showSettings && snap.settings ? h('section', { className: 'settings-page' }, h(snap.settings)) : null,
    )
  }

  const mount = document.getElementById('memory')
  if (mount && typeof ReactDOM?.createRoot === 'function') {
    ReactDOM.createRoot(mount).render(h(McpAppShell))
  }
})()`
}

function buildMcpAppHtml() {
  const panelCss = readFileSync(PANEL_CSS_PATH, 'utf8')
  const reactJs = readFileSync(REACT_UMD_PATH, 'utf8')
  const reactDomJs = readFileSync(REACT_DOM_UMD_PATH, 'utf8')
  const graphPalette = wrapBrowserEsm(readFileSync(join(LIB_DIR, 'graph-palette.js'), 'utf8'))
  const graphRecall = wrapBrowserEsm(readFileSync(join(LIB_DIR, 'graph-recall.js'), 'utf8'))
  const graphSettings = wrapBrowserEsm(readFileSync(join(LIB_DIR, 'graph-settings.js'), 'utf8'))
  const graphRenderer = wrapBrowserEsm(readFileSync(join(LIB_DIR, 'graph-renderer.js'), 'utf8'))
  const memoryPanel = wrapBrowserEsm(readFileSync(join(LIB_DIR, 'memory-panel.js'), 'utf8'))
  const graphWorker = readFileSync(join(LIB_DIR, 'graph-worker.js'), 'utf8')
  const clientJs = rewriteClientModule(readFileSync(join(LIB_DIR, 'client.js'), 'utf8'))

  const inlineModules = [
    `window.__agRegisterModule('/obsidian-mem/graph-palette.js', ${graphPalette});`,
    `window.__agRegisterModule('/obsidian-mem/graph-recall.js', ${graphRecall});`,
    `window.__agRegisterModule('/obsidian-mem/graph-settings.js', ${graphSettings});`,
    `window.__agRegisterModule('/obsidian-mem/graph-renderer.js', ${graphRenderer});`,
    `window.__agRegisterModule('/obsidian-mem/memory-panel.js', ${memoryPanel});`,
    `window.__agGraphWorkerFactory = function(self, postMessage, setTimeout, clearTimeout) {\n${graphWorker}\n};`,
  ].join('\n')

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Obsidian Memory</title>
  <style>
${panelCss}
#memory > header { align-items: center; }
.ag-workspace-select {
  margin-left: auto;
  max-width: 170px;
  padding: 4px 8px;
  border-radius: 6px;
  border: 1px solid var(--dsw-alias-border-l1);
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-primary);
  font: var(--dsw-font-xxxs-11);
}
.settings-page select option {
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-primary);
}
  </style>
</head>
<body>
  <div id="memory"></div>
  <script>${reactJs}</script>
  <script>${reactDomJs}</script>
  <script>${mcpAppBootstrapScript()}</script>
  <script>${inlineModules}</script>
  <script>;(() => {\n${clientJs}\n})()</script>
  <script>${mcpAppMountScript()}</script>
</body>
</html>
`
}

/**
 * List Antigravity MCP App tools (`mem_panel` entrypoint + `mem_app_rpc` app-only backend bridge).
 *
 * @returns {Array<{name: string, title: string, description: string, inputSchema: object, _meta: object}>} MCP App tool definitions.
 */
export function listUiTools() {
  return [
    {
      name: 'mem_panel',
      title: 'Obsidian Memory',
      description:
        'Open or refresh the interactive Obsidian Memory UI (overview, knowledge graph, search, health curation queue, and settings). All parameters are optional.',
      inputSchema: {
        type: 'object',
        properties: {
          view: {
            type: 'string',
            enum: ['overview', 'graph', 'health', 'search', 'settings'],
            description: 'Optional initial tab to open.',
          },
          query: {
            type: 'string',
            description: 'Optional initial search query (switches to the search view).',
          },
        },
        additionalProperties: false,
      },
      _meta: {
        ui: { resourceUri: PANEL_RESOURCE_URI },
        'com.google.antigravity/ui': {
          entrypoints: [{ type: 'global', title: 'Obsidian Memory' }],
        },
      },
    },
    {
      name: 'mem_app_rpc',
      title: 'Obsidian Memory App RPC',
      description: 'Internal app-only JSON dispatcher for the Obsidian Memory MCP App UI.',
      inputSchema: {
        type: 'object',
        required: ['action'],
        properties: {
          action: {
            type: 'string',
            enum: ['bootstrap', 'panel', 'graph', 'settings', 'read_note'],
          },
          sessionId: { type: 'string' },
          cwd: { type: 'string' },
          payload: { type: 'object', additionalProperties: true },
        },
        additionalProperties: false,
      },
      _meta: {
        ui: { visibility: ['app'] },
      },
    },
  ]
}

/**
 * Return true when `name` is an internal or user-facing MCP App tool owned by this module.
 *
 * @param {string} name - tool name from `tools/call`.
 * @returns {boolean} true if handled by {@link createMcpAppController}.
 */
export function isUiTool(name) {
  return UI_TOOL_SET.has(name)
}

/**
 * Build and return the self-contained SEP-1865 MCP App HTML document served for
 * {@link PANEL_RESOURCE_URI}, embedding React 18 and verbatim DSH frontend modules.
 *
 * @returns {Promise<string>} HTML document string.
 */
export async function readPanelResourceHtml() {
  if (cachedPanelHtml === null) {
    cachedPanelHtml = buildMcpAppHtml()
  }
  return cachedPanelHtml
}

function jsonResponse(structuredContent, summaryText = null) {
  return {
    content: [
      {
        type: 'text',
        text: summaryText ?? JSON.stringify(structuredContent, null, 2),
      },
    ],
    structuredContent,
  }
}

function folderLabel(cwd) {
  if (typeof cwd !== 'string' || cwd.trim() === '') return 'workspace'
  const parts = resolve(cwd).split(/[\\/]/u).filter(Boolean)
  return parts[parts.length - 1] ?? cwd
}

/**
 * Create a lazy in-process bridge serving the Antigravity MCP App UI (`mem_panel` / `mem_app_rpc`)
 * over the exact same `panel-host.mjs` routes (`panel`, `graph`, `settings`) and `mem_read`.
 *
 * @param {object} options - host integration callbacks and paths.
 * @param {string} [options.home] - user home directory override.
 * @param {string} [options.dshHome] - `$DSH_HOME` directory override.
 * @param {string} [options.dataRoot] - private data root override.
 * @param {string} [options.profile] - DSH profile override.
 * @param {() => Promise<{cwd: string, conversationId: string|null}>} options.resolveContext - active workspace/session resolver.
 * @param {(opts: {cwd: string, conversationId?: string|null}) => Promise<object>} options.getMemoryHandle - pooled memory service opener.
 * @param {() => number} [options.now] - optional clock seam.
 * @returns {{callTool: (name: string, args?: object) => Promise<object>, close: () => Promise<void>}} controller instance.
 */
export function createMcpAppController(options) {
  const home = options.home ?? homedir()
  const dshHome = resolveDshHome(options.dshHome, home)
  const dataRoot = options.dataRoot ?? resolveDataRoot(dshHome)
  let runtimePromise = null

  async function getRuntime() {
    if (runtimePromise === null) {
      // Background capture worker runs inside the persistent Sidecar; keep false here to avoid duplicate queues.
      runtimePromise = createPanelRuntime({
        home,
        dshHome,
        dataRoot,
        profile: options.profile,
        startQueueWorker: false,
        now: options.now,
      })
    }
    return runtimePromise
  }

  async function resolveTargetSession({ sessionId = null, cwd = null } = {}) {
    const runtime = await getRuntime()
    const ctx = await options.resolveContext()
    const targetCwd =
      typeof cwd === 'string' && cwd.trim() !== '' ? resolve(cwd) : (ctx.cwd ?? null)
    const targetConversation =
      typeof sessionId === 'string' && sessionId.trim() !== ''
        ? sessionId.trim()
        : cwd
          ? null
          : (ctx.conversationId ?? null)

    const qs = new URLSearchParams()
    if (targetConversation) qs.set('conversationId', targetConversation)
    if (targetCwd) qs.set('workspaceUri', pathToFileURL(targetCwd).href)
    const reply = await runtime.dispatch(
      'GET',
      `/obsidian-mem/antigravity/session?${qs.toString()}`,
    )
    const info = JSON.parse(reply.body)
    return {
      sessionId: info.sessionId ?? targetConversation ?? null,
      cwd: info.cwd ?? targetCwd ?? null,
    }
  }

  async function buildBootstrap() {
    const [activeSession, recentSessions, ctx] = await Promise.all([
      resolveTargetSession(),
      listRecentSessions({ dataRoot, limit: 20 }).catch(() => []),
      options.resolveContext(),
    ])
    const sessions = []
    const seenCwd = new Set()
    const pushSession = (entry) => {
      if (!entry || !entry.sessionId) return
      const cwdKey = entry.cwd ? resolve(entry.cwd) : `id:${entry.sessionId}`
      if (seenCwd.has(cwdKey)) return
      seenCwd.add(cwdKey)
      sessions.push({
        sessionId: entry.sessionId,
        cwd: entry.cwd ?? null,
        label: folderLabel(entry.cwd ?? entry.sessionId),
        updatedAt: entry.updatedAt ?? 0,
      })
    }

    pushSession({
      sessionId: activeSession.sessionId,
      cwd: activeSession.cwd ?? ctx.cwd ?? null,
      updatedAt: Date.now(),
    })
    for (const row of recentSessions) {
      pushSession({
        sessionId: row.conversationId,
        cwd: row.cwd ?? row.workspacePaths?.[0] ?? null,
        updatedAt: row.updatedAt ?? 0,
      })
    }

    return {
      activeSession,
      sessions,
    }
  }

  async function dispatchPost(path, payload) {
    const runtime = await getRuntime()
    const reply = await runtime.dispatch(
      'POST',
      path,
      {
        'content-type': 'application/json',
        'x-obsidian-mem-panel': '1',
      },
      JSON.stringify(payload ?? {}),
    )
    return JSON.parse(reply.body)
  }

  return {
    async callTool(name, args = {}) {
      if (name === 'mem_panel') {
        const boot = await buildBootstrap()
        const initialQuery = typeof args?.query === 'string' ? args.query.trim() : ''
        const initialView = initialQuery !== '' ? 'search' : (args?.view ?? 'overview')
        const targetLabel = boot.activeSession?.cwd
          ? folderLabel(boot.activeSession.cwd)
          : 'Obsidian Memory'
        return jsonResponse(
          {
            initialView,
            initialQuery,
            ...boot,
          },
          `Opened Obsidian Memory (${targetLabel}, view=${initialView}).`,
        )
      }

      if (name === 'mem_app_rpc') {
        const action = args?.action
        if (action === 'bootstrap') {
          return jsonResponse(await buildBootstrap())
        }
        if (action === 'settings') {
          const envelope = await dispatchPost(
            '/obsidian-mem/settings',
            args?.payload ?? { action: 'read' },
          )
          return jsonResponse(envelope)
        }
        if (action === 'panel' || action === 'graph') {
          const target = await resolveTargetSession({
            sessionId: args?.sessionId,
            cwd: args?.cwd,
          })
          const payload = {
            ...(args?.payload ?? {}),
            ...(target.sessionId ? { sessionId: target.sessionId } : {}),
          }
          const routePath = action === 'panel' ? '/obsidian-mem/panel' : '/obsidian-mem/graph'
          const envelope = await dispatchPost(routePath, payload)
          return jsonResponse({ ...envelope, resolvedSession: target })
        }
        if (action === 'read_note') {
          const target = await resolveTargetSession({
            sessionId: args?.sessionId,
            cwd: args?.cwd,
          })
          if (!target.cwd) {
            return jsonResponse({ ok: false, error: { message: 'No active workspace directory.' } })
          }
          const notePath = args?.payload?.path
          if (typeof notePath !== 'string' || notePath.trim() === '') {
            return jsonResponse({ ok: false, error: { message: 'Note path is required.' } })
          }
          const opened = await options.getMemoryHandle({
            cwd: target.cwd,
            conversationId: target.sessionId,
          })
          const note = await opened.services.read({
            path: notePath.trim(),
            ...(args?.payload?.section ? { section: args.payload.section } : {}),
          })
          return jsonResponse({ ok: true, value: note })
        }
        throw new RangeError(`unsupported mem_app_rpc action: ${String(action)}`)
      }

      throw new RangeError(`unknown MCP App tool: ${String(name)}`)
    },

    async close() {
      if (runtimePromise === null) return
      const runtime = await runtimePromise.catch(() => null)
      runtimePromise = null
      await runtime?.close?.().catch(() => {})
    },
  }
}
