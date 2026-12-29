// @ts-check
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

import {
  REACT_DOM_UMD_PATH,
  REACT_UMD_PATH,
  buildInlineAppModules,
  buildModuleLoaderScript,
  readPanelCss,
} from '../adapters/panel-shell.mjs'
import { resolveDataRoot } from '../lib/paths.js'
import { executeMemoryTool } from '../lib/tool-registry.js'

import { resolveDshHome } from './config-store.mjs'
import { createPanelRuntime } from './panel-host.mjs'
import { listRecentSessions } from './session-store.mjs'

export const PANEL_RESOURCE_URI = 'ui://obsidian-mem/panel.html'
export const UI_TOOL_NAMES = Object.freeze(['mem_panel', 'mem_app_rpc'])
const UI_TOOL_SET = new Set(UI_TOOL_NAMES)

let cachedPanelHtml = null

function mcpAppBootstrapScript() {
  return String.raw`;(() => {
  try { void window.localStorage?.length } catch {
    const store = new Map()
    const memStorage = {
      get length() { return store.size },
      key: (i) => [...store.keys()][i] ?? null,
      getItem: (k) => store.get(String(k)) ?? null,
      setItem: (k, v) => store.set(String(k), String(v)),
      removeItem: (k) => store.delete(String(k)),
      clear: () => store.clear(),
    }
    try { Object.defineProperty(window, 'localStorage', { configurable: true, get: () => memStorage }) } catch {}
  }
  let rpcId = 1
  const pendingRpc = new Map(), hostListeners = new Set()
  const hostState = { initialized: false, sessions: [], activeSession: { sessionId: null, cwd: null }, initialView: null, initialQuery: '', hostContext: null }
  const notifyHost = () => { for (const fn of hostListeners) fn() }
  const setScheme = (dark) => {
    document.documentElement.style.colorScheme = dark ? 'dark' : 'light'
    if (dark) document.body.setAttribute('data-ds-dark-theme', '1')
    else document.body.removeAttribute('data-ds-dark-theme')
  }
  const applyThemeFromHost = (ctx) => {
    if (!ctx || typeof ctx !== 'object') return
    if (ctx.theme === 'dark' || ctx.theme === 'light') setScheme(ctx.theme === 'dark')
    for (const [k, v] of Object.entries(ctx.styles?.variables ?? {})) {
      if (k.startsWith('--') && typeof v === 'string') document.documentElement.style.setProperty(k, v)
    }
  }
  try {
    const mm = typeof window.matchMedia === 'function' ? window.matchMedia('(prefers-color-scheme: dark)') : null
    setScheme(mm ? mm.matches : true)
    mm?.addEventListener?.('change', (ev) => { if (!hostState.hostContext?.theme) setScheme(Boolean(ev.matches)) })
  } catch {}
  const postToHost = (msg) => { if (window.parent && window.parent !== window) window.parent.postMessage(msg, '*') }
  const sendRpcRequest = (method, params, signal) => new Promise((resolveReq, rejectReq) => {
    if (signal?.aborted) return rejectReq(new DOMException('Aborted', 'AbortError'))
    if (!window.parent || window.parent === window) return rejectReq(new Error('No MCP host parent window attached'))
    const id = rpcId++
    const timer = setTimeout(() => { if (pendingRpc.delete(id)) rejectReq(new Error('MCP App host request timed out')) }, 15000)
    const done = (fn) => (val) => { clearTimeout(timer); signal?.removeEventListener?.('abort', onAbort); fn(val) }
    const onAbort = () => { pendingRpc.delete(id); done(rejectReq)(new DOMException('Aborted', 'AbortError')) }
    signal?.addEventListener?.('abort', onAbort, { once: true })
    pendingRpc.set(id, { resolve: done(resolveReq), reject: done(rejectReq) })
    postToHost({ jsonrpc: '2.0', id, method, params })
  })
  const applyBootstrapPayload = (data) => {
    if (!data || typeof data !== 'object') return
    if (Array.isArray(data.sessions)) hostState.sessions = data.sessions
    if (data.activeSession && typeof data.activeSession === 'object' && !hostState.activeSession.sessionId && !hostState.activeSession.cwd) hostState.activeSession = data.activeSession
    if (typeof data.initialView === 'string') hostState.initialView = data.initialView
    if (typeof data.initialQuery === 'string') hostState.initialQuery = data.initialQuery
    notifyHost()
  }
  window.addEventListener('message', (event) => {
    const msg = event?.data
    if (!msg || typeof msg !== 'object') return
    if (msg.id !== undefined && pendingRpc.has(msg.id)) {
      const entry = pendingRpc.get(msg.id); pendingRpc.delete(msg.id)
      return msg.error ? entry.reject(new Error(msg.error.message || 'MCP host RPC error')) : entry.resolve(msg.result)
    }
    if (msg.method === 'ui/notifications/host-context-changed') {
      hostState.hostContext = { ...(hostState.hostContext || {}), ...(msg.params || {}) }
      return applyThemeFromHost(hostState.hostContext)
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
    if (msg.method === 'ui/notifications/tool-result') applyBootstrapPayload(msg.params?.structuredContent)
  })
  async function callAppRpc(action, payload, signal) {
    const res = await sendRpcRequest('tools/call', {
      name: 'mem_app_rpc',
      arguments: {
        action,
        ...(hostState.activeSession?.sessionId ? { sessionId: hostState.activeSession.sessionId } : {}),
        ...(hostState.activeSession?.cwd ? { cwd: hostState.activeSession.cwd } : {}),
        payload: payload || {},
      },
    }, signal)
    if (res?.structuredContent !== undefined) return res.structuredContent
    const text = res?.content?.[0]?.text
    return typeof text === 'string' && text.trim() !== '' ? JSON.parse(text) : { ok: false, error: { code: 'unavailable', message: 'Empty RPC reply' } }
  }
  const nativeFetch = typeof window.fetch === 'function' ? window.fetch.bind(window) : null
  window.fetch = async (input, init = {}) => {
    const rawUrl = typeof input === 'string' ? input : input?.url ?? ''
    const match = rawUrl.replace(/^https?:\/\/[^/]+/u, '').replace(/^\.\//u, '').match(/^\/?obsidian-mem\/(panel|graph|settings)$/)
    if (!match) {
      if (nativeFetch) return nativeFetch(input, init)
      throw new Error('Blocked external fetch inside MCP App sandbox: ' + rawUrl)
    }
    const payload = typeof init?.body === 'string' && init.body.trim() !== '' ? JSON.parse(init.body) : init?.body && typeof init.body === 'object' ? init.body : {}
    const envelope = await callAppRpc(match[1], payload, init?.signal)
    if (envelope?.resolvedSession?.sessionId && !hostState.activeSession?.sessionId) {
      hostState.activeSession = { ...hostState.activeSession, sessionId: envelope.resolvedSession.sessionId, cwd: envelope.resolvedSession.cwd ?? hostState.activeSession?.cwd ?? null }
      notifyHost()
    }
    return new Response(JSON.stringify(envelope), {
      status: envelope?.ok !== false ? 200 : Number.isInteger(envelope?.error?.status) ? envelope.error.status : 400,
      headers: { 'content-type': 'application/json' },
    })
  }
  const NativeWorker = window.Worker
  window.Worker = class InlineGraphWorker {
    constructor(url) {
      if (String(url) !== '/obsidian-mem/graph-worker.js' && typeof NativeWorker === 'function') return new NativeWorker(url)
      this.onmessage = this.onerror = null
      this._terminated = false
      const timers = this._timers = new Set()
      const selfScope = this._self = {
        onmessage: null,
        postMessage: (msg) => { if (!this._terminated) queueMicrotask(() => { if (!this._terminated && typeof this.onmessage === 'function') this.onmessage({ data: msg }) }) },
      }
      const wSetTimeout = (cb, ms) => {
        if (this._terminated) return 0
        const id = setTimeout(() => { timers.delete(id); if (!this._terminated) cb() }, ms)
        timers.add(id); return id
      }
      try { window.__agGraphWorkerFactory(selfScope, selfScope.postMessage, wSetTimeout, (id) => { timers.delete(id); clearTimeout(id) }) }
      catch (err) { queueMicrotask(() => { if (typeof this.onerror === 'function') this.onerror(err) }) }
    }
    postMessage(data) {
      const fn = this._self?.onmessage
      if (!this._terminated && typeof fn === 'function') queueMicrotask(() => { if (!this._terminated) fn({ data }) })
    }
    terminate() {
      this._terminated = true
      for (const id of this._timers) clearTimeout(id)
      this._timers.clear()
      if (this._self) this._self.onmessage = null
    }
  }
  const moduleFactories = new Map(), moduleCache = new Map()
  window.__agRegisterModule = (spec, factory) => moduleFactories.set(spec, factory)
  window.__agImport = (spec) => {
    const key = spec.startsWith('./') ? '/obsidian-mem/' + spec.slice(2) : spec
    if (moduleCache.has(key)) return moduleCache.get(key)
    const factory = moduleFactories.get(key)
    if (typeof factory !== 'function') throw new Error('Unknown bundled module: ' + spec)
    const exportsObj = factory(); moduleCache.set(key, exportsObj); return exportsObj
  }
  const LOCALE_KEY = 'dsh-obsidian-mem:locale'
  let mountedLocale = (() => {
    try { const v = localStorage.getItem(LOCALE_KEY); return v === 'en' || v === 'zh' ? v : 'en' }
    catch { return String(navigator?.language ?? '').toLowerCase().startsWith('zh') ? 'zh' : 'en' }
  })()
  let panelView = null, settingsView = null
  window.__agMcpBridge = {
    subscribe: (fn) => { hostListeners.add(fn); return () => hostListeners.delete(fn) },
    getState: () => ({ ...hostState, panel: panelView, settings: settingsView, locale: mountedLocale }),
    onLocaleChange: (next) => { mountedLocale = next === 'en' ? 'en' : 'zh'; notifyHost() },
    onPanel: (view) => { panelView = view; notifyHost() },
    onSettings: (view) => { settingsView = view; notifyHost() },
    selectWorkspace(key) {
      const match = hostState.sessions.find((item) => (item.sessionId || '') + '::' + (item.cwd || '') === key)
      if (match) { hostState.activeSession = { sessionId: match.sessionId, cwd: match.cwd }; notifyHost() }
    },
    async init() {
      try {
        const initRes = await sendRpcRequest('ui/initialize', { protocolVersion: '2026-01-26', appInfo: { name: 'obsidian-mem-panel', version: '3.0.0' }, appCapabilities: {} })
        hostState.hostContext = initRes?.hostContext ?? null
        applyThemeFromHost(hostState.hostContext)
        postToHost({ jsonrpc: '2.0', method: 'ui/notifications/initialized', params: {} })
        applyBootstrapPayload(await callAppRpc('bootstrap', {}))
      } catch {} finally { hostState.initialized = true; notifyHost() }
    },
  }
})()`
}

function mcpAppMountScript() {
  return `;(() => {
  const React = window.React, ReactDOM = window.ReactDOM, h = React.createElement
  const sessionKeyOf = (s) => (s?.sessionId || '') + '::' + (s?.cwd || '')
  function McpAppShell() {
    const [, setTick] = React.useState(0)
    const [showSettings, setShowSettings] = React.useState(false)
    const appliedHintRef = React.useRef('')
    React.useEffect(() => window.__agMcpBridge.subscribe(() => setTick((n) => n + 1)), [])
    React.useEffect(() => { void window.__agMcpBridge.init() }, [])
    const snap = window.__agMcpBridge.getState(), en = snap.locale === 'en'
    React.useEffect(() => {
      const hintKey = String(snap.initialView || '') + '|' + String(snap.initialQuery || '')
      if (!hintKey || hintKey === '|' || appliedHintRef.current === hintKey) return
      appliedHintRef.current = hintKey
      setShowSettings(snap.initialView === 'settings')
    }, [snap.initialView, snap.initialQuery])
    const activeKey = sessionKeyOf(snap.activeSession)
    const navBtn = (pressed, onClick, label) => h('button', { type: 'button', 'aria-pressed': String(pressed), onClick }, label)
    return h(React.Fragment, null,
      h('header', null,
        navBtn(!showSettings, () => setShowSettings(false), en ? 'Memory' : '记忆'),
        navBtn(showSettings, () => setShowSettings(true), en ? 'Settings' : '设置'),
        snap.sessions.length > 0 ? h('select', {
          className: 'ag-workspace-select',
          'aria-label': en ? 'Workspace' : '工作区',
          value: activeKey,
          onChange: (ev) => window.__agMcpBridge.selectWorkspace(ev.target.value),
        }, snap.sessions.map((entry) => {
          const key = sessionKeyOf(entry)
          return h('option', { key, value: key }, entry.label || entry.cwd || entry.sessionId)
        })) : null,
      ),
      h('section', { className: 'memory-page', hidden: showSettings },
        snap.panel ? h(snap.panel, { key: activeKey || 'default', scope: { sessionId: snap.activeSession?.sessionId ?? null }, visible: !showSettings }) : null),
      showSettings && snap.settings ? h('section', { className: 'settings-page' }, h(snap.settings)) : null,
    )
  }
  const mount = document.getElementById('memory')
  if (mount && typeof ReactDOM?.createRoot === 'function') ReactDOM.createRoot(mount).render(h(McpAppShell))
})()`
}

function buildMcpAppHtml() {
  const { inlineModules, clientJs } = buildInlineAppModules()
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Obsidian Memory</title>
  <style>
${readPanelCss()}
#memory > header { align-items: center; }
.ag-workspace-select { margin-left: auto; max-width: 170px; padding: 4px 8px; border-radius: 6px; border: 1px solid var(--dsw-alias-border-l1); background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary); font: var(--dsw-font-xxxs-11); }
.settings-page select option { background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary); }
  </style>
</head>
<body>
  <div id="memory"></div>
  <script>${readFileSync(REACT_UMD_PATH, 'utf8')}</script>
  <script>${readFileSync(REACT_DOM_UMD_PATH, 'utf8')}</script>
  <script>${mcpAppBootstrapScript()}\n${buildModuleLoaderScript({ hostExpr: 'window.__agMcpBridge' })}</script>
  <script>${inlineModules}</script>
  <script>;(() => {\n${clientJs}\n})()</script>
  <script>${mcpAppMountScript()}</script>
</body>
</html>
`
}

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
      _meta: { ui: { visibility: ['app'] } },
    },
  ]
}

export function isUiTool(name) {
  return UI_TOOL_SET.has(name)
}

export async function readPanelResourceHtml() {
  return (cachedPanelHtml ??= buildMcpAppHtml())
}

const jsonResponse = (structuredContent, summaryText = null) => ({
  content: [{ type: 'text', text: summaryText ?? JSON.stringify(structuredContent, null, 2) }],
  structuredContent,
})

function folderLabel(cwd) {
  if (typeof cwd !== 'string' || cwd.trim() === '') return 'workspace'
  return resolve(cwd).split(/[\\/]/u).filter(Boolean).pop() ?? cwd
}

/** @param {object} options @returns {{callTool: (name: string, args?: object) => Promise<object>, close: () => Promise<void>}} */
export function createMcpAppController(options) {
  const home = options.home ?? homedir()
  const dshHome = resolveDshHome(options.dshHome, home)
  const dataRoot = options.dataRoot ?? resolveDataRoot(dshHome)
  let runtimePromise = null
  const getRuntime = () =>
    (runtimePromise ??= createPanelRuntime({
      home,
      dshHome,
      dataRoot,
      profile: options.profile,
      startQueueWorker: false,
      workspace: options.workspace,
      now: options.now,
    }))
  async function resolveTargetSession({ sessionId = null, cwd = null } = {}) {
    const runtime = await getRuntime()
    const ctx = options.workspace ?? (await options.resolveContext())
    if (
      options.workspace &&
      ((cwd != null && cwd !== ctx.cwd) || (sessionId != null && sessionId !== 'ag-current'))
    )
      throw new RangeError('The panel is limited to the current workspace')
    const targetCwd =
      typeof cwd === 'string' && cwd.trim() !== '' ? resolve(cwd) : (ctx.cwd ?? null)
    const targetConv =
      typeof sessionId === 'string' && sessionId.trim() !== ''
        ? sessionId.trim()
        : cwd
          ? null
          : (ctx.conversationId ?? null)
    const qs = new URLSearchParams()
    if (targetConv) qs.set('conversationId', targetConv)
    if (targetCwd) qs.set('workspaceUri', pathToFileURL(targetCwd).href)
    const info = JSON.parse(
      (await runtime.dispatch('GET', `/obsidian-mem/antigravity/session?${qs.toString()}`)).body,
    )
    return { sessionId: info.sessionId ?? targetConv ?? null, cwd: info.cwd ?? targetCwd ?? null }
  }
  async function buildBootstrap() {
    if (options.workspace) {
      const activeSession = await resolveTargetSession()
      return {
        activeSession,
        sessions: [
          { ...activeSession, label: folderLabel(activeSession.cwd), updatedAt: Date.now() },
        ],
      }
    }
    const [activeSession, recentSessions, ctx] = await Promise.all([
      resolveTargetSession(),
      listRecentSessions({ dataRoot, limit: 20 }).catch(() => []),
      options.resolveContext(),
    ])
    const sessions = []
    const seenCwd = new Set()
    const pushSession = (entry) => {
      if (!entry?.sessionId) return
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
    return { activeSession, sessions }
  }
  async function dispatchPost(path, payload) {
    const runtime = await getRuntime()
    const reply = await runtime.dispatch(
      'POST',
      path,
      { 'content-type': 'application/json', 'x-obsidian-mem-panel': '1' },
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
          { initialView, initialQuery, ...boot },
          `Opened Obsidian Memory (${targetLabel}, view=${initialView}).`,
        )
      }
      if (name === 'mem_app_rpc') {
        const action = args?.action
        if (action === 'bootstrap') return jsonResponse(await buildBootstrap())
        if (options.workspace && action === 'settings' && args?.payload?.action !== 'read')
          throw new RangeError('Use a local settings panel to change configuration')
        if (action === 'settings') {
          const result = await dispatchPost(
            '/obsidian-mem/settings',
            args?.payload ?? { action: 'read' },
          )
          if (options.workspace && result?.ok && result.value?.writable)
            return jsonResponse({
              ...result,
              value: { ...result.value, writable: false, reason: 'workspace-read-only' },
            })
          return jsonResponse(result)
        }
        if (action === 'panel' || action === 'graph') {
          const target = await resolveTargetSession({ sessionId: args?.sessionId, cwd: args?.cwd })
          const envelope = await dispatchPost(
            action === 'panel' ? '/obsidian-mem/panel' : '/obsidian-mem/graph',
            {
              ...(args?.payload ?? {}),
              ...(target.sessionId ? { sessionId: target.sessionId } : {}),
            },
          )
          return jsonResponse({ ...envelope, resolvedSession: target })
        }
        if (action === 'read_note') {
          const target = await resolveTargetSession({ sessionId: args?.sessionId, cwd: args?.cwd })
          if (!target.cwd)
            return jsonResponse({ ok: false, error: { message: 'No active workspace directory.' } })
          const notePath = args?.payload?.path
          if (typeof notePath !== 'string' || notePath.trim() === '')
            return jsonResponse({ ok: false, error: { message: 'Note path is required.' } })
          const opened = await options.getMemoryHandle({
            cwd: target.cwd,
            conversationId: target.sessionId,
          })
          const note = await executeMemoryTool(opened.services, 'mem_read', {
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
