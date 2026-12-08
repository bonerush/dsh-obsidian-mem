// @ts-check
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  CLIENT_JS_PATH,
  PANEL_CSS_PATH,
  REACT_DOM_UMD_PATH,
  REACT_UMD_PATH,
  buildModuleLoaderScript,
  mountPanelRoutes,
  staticAssetResponse,
} from '../adapters/panel-shell.mjs'
import { createQueueWorker } from '../lib/capture.js'
import { createAutoCurationRunner } from '../lib/curation-runner.js'
import { createDiagnostics } from '../lib/debug.js'
import { openDiagnosticJournal } from '../lib/diagnostic-journal.js'
import { createGraphActivity } from '../lib/graph-activity.js'
import { expandHomePath, resolveDataRoot } from '../lib/paths.js'
import { queueRootFor } from '../lib/pending.js'
import { resolveScope } from '../lib/search.js'
import { createMemoryServices } from '../lib/tools.js'
import { resolveBinding } from '../lib/vault.js'

import { createSettingsEditor, loadEffectiveConfig, resolveDshHome } from './config-store.mjs'
import { applyRetrievalCredentialEnv, buildDistillRoute } from './credentials.mjs'
import {
  appendGraphActivity,
  findSessionCwd,
  readActiveSession,
  readConversationState,
  readGraphActivitySince,
  updateConversationState,
} from './session-store.mjs'

const HERE = fileURLToPath(new URL('.', import.meta.url))
const PANEL_HTML_PATH = join(HERE, 'panel-index.html')
const PACKAGE_NAME = 'dsh-obsidian-mem'
const WORKER_KICK_INTERVAL_MS = 10_000
const startQueueWorkerInstance = /** @type {(options: Record<string, any>) => any} */ (
  createQueueWorker
)

const STATIC_ASSETS = {
  '/react.js': [REACT_UMD_PATH, 'text/javascript'],
  '/react-dom.js': [REACT_DOM_UMD_PATH, 'text/javascript'],
  '/panel.css': [PANEL_CSS_PATH, 'text/css'],
  '/obsidian-mem/client.js': [CLIENT_JS_PATH, 'text/javascript'],
}

const warn = (message) =>
  process.stderr.write(`${new Date().toISOString()} obsidian-mem(panel): ${message}\n`)

function workspaceUriToPath(uri) {
  if (typeof uri !== 'string' || uri.trim() === '') return null
  if (!uri.startsWith('file://')) return resolve(uri)
  try {
    return resolve(fileURLToPath(uri))
  } catch {
    return null
  }
}

/**
 * Create a self-contained runtime bridging unmodified `lib/*-route.js`, `lib/client.js`,
 * `lib/memory-panel.js`, Antigravity session discovery, and the background distillation worker.
 *
 * @param {object} [options] - runtime configuration and test seams.
 * @returns {Promise<object>} live panel runtime handle.
 */
export async function createPanelRuntime(options = {}) {
  const home = options.home ?? homedir()
  const dshHome = resolveDshHome(options.dshHome, home)
  const dataRoot = options.dataRoot ?? resolveDataRoot(dshHome)
  const clock = typeof options.now === 'function' ? options.now : Date.now
  const shouldRunWorker = options.startQueueWorker !== false

  const sessionMap = new Map()
  const routes = new Map()
  const graphActivity = createGraphActivity()
  const syncedCursors = new Map()
  const autoReviewStartedAt = new Map()

  let config = null
  let diagnostics = null
  let services = null
  let curationRunner = null
  let queueWorker = null
  let modelRoute = null
  let workerTimer = null
  let disposeRoutes = () => {}

  async function syncActivityFromDisk(sessionId) {
    if (typeof sessionId !== 'string' || sessionId === '') return
    const after = syncedCursors.get(sessionId) ?? 0
    const disk = await readGraphActivitySince({ dataRoot, conversationId: sessionId, after }).catch(
      () => null,
    )
    if (disk === null || disk.events.length === 0) return
    syncedCursors.set(sessionId, disk.cursor)
    for (const evt of disk.events) graphActivity.record(sessionId, [evt.path], evt.kind)
  }

  async function ensureSession(sessionId, fallbackCwd = null) {
    if (typeof sessionId !== 'string' || sessionId === '') return null
    const state = await readConversationState({ dataRoot, conversationId: sessionId }).catch(
      () => null,
    )
    const cwd = state?.cwd ?? state?.workspacePaths?.[0] ?? fallbackCwd
    const resolvedCwd =
      typeof cwd === 'string' && cwd.trim() !== ''
        ? cwd.trim()
        : (await readActiveSession({ dataRoot }).catch(() => null))?.cwd
    if (!resolvedCwd) return null
    const entry = { header: { id: sessionId, cwd: resolvedCwd } }
    sessionMap.set(sessionId, entry)
    return entry
  }

  async function resolvePanelSession({ conversationId = null, workspaceUri = null } = {}) {
    const workspacePath = workspaceUriToPath(workspaceUri)
    if (typeof conversationId === 'string' && conversationId.trim() !== '') {
      const id = conversationId.trim()
      const existingCwd = await findSessionCwd(dataRoot, id)
      const resolvedCwd = existingCwd ?? workspacePath
      if (resolvedCwd && existingCwd === null) {
        await updateConversationState({
          dataRoot,
          conversationId: id,
          cwd: resolvedCwd,
          workspacePaths: workspacePath ? [workspacePath] : undefined,
        }).catch(() => {})
      }
      await ensureSession(id, resolvedCwd)
      const state = await readConversationState({ dataRoot, conversationId: id }).catch(() => null)
      return {
        sessionId: id,
        cwd: state?.cwd ?? resolvedCwd ?? null,
        workspacePaths: state?.workspacePaths ?? (workspacePath ? [workspacePath] : []),
      }
    }
    const active = await readActiveSession({ dataRoot, workspacePath }).catch(() => null)
    if (active?.conversationId) {
      await ensureSession(active.conversationId, active.cwd ?? workspacePath)
      return {
        sessionId: active.conversationId,
        cwd: active.cwd ?? workspacePath ?? null,
        workspacePaths: active.workspacePaths ?? [],
      }
    }
    if (workspacePath !== null) {
      const syntheticId = `ag-ws-${expandHomePath(workspacePath, home)
        .replace(/[^a-zA-Z0-9_-]/gu, '_')
        .slice(-40)}`
      await ensureSession(syntheticId, workspacePath)
      return { sessionId: syntheticId, cwd: workspacePath, workspacePaths: [workspacePath] }
    }
    return { sessionId: null, cwd: null, workspacePaths: [] }
  }

  async function teardownLayer() {
    disposeRoutes()
    if (workerTimer !== null) {
      clearInterval(workerTimer)
      workerTimer = null
    }
    await curationRunner?.dispose?.()
    curationRunner = null
    await queueWorker?.stop?.().catch(() => {})
    queueWorker = null
    await services?.close?.().catch(() => {})
  }

  async function mountLayer() {
    const loaded = await loadEffectiveConfig({ dshHome, dataRoot, profile: options.profile })
    if (!loaded.valid || loaded.config === null)
      throw new Error(loaded.error ?? 'invalid obsidian-mem configuration')
    await teardownLayer()

    config = loaded.config
    applyRetrievalCredentialEnv(config, { dshHome, home })
    let sink = null
    try {
      sink = openDiagnosticJournal({ dataRoot, config })
    } catch {
      // Optional journal.
    }
    diagnostics = createDiagnostics({ logger: { info: warn }, sink })
    modelRoute = buildDistillRoute(config, { dshHome, home })
    curationRunner = createAutoCurationRunner({
      config,
      dataRoot,
      getServices: () => services,
      diagnostics,
      getLlm: () => modelRoute,
      now: clock,
      startedAt: autoReviewStartedAt,
    })
    services = createMemoryServices({
      config,
      dataRoot,
      home,
      diagnostics,
      kickQueueWorker: () => queueWorker?.kick(),
      onCurationHint: curationRunner.curateChanged,
      onAccess: (sessionId, paths, kind) => {
        graphActivity.record(sessionId, paths, kind)
        void appendGraphActivity({ dataRoot, conversationId: sessionId, paths, kind }).catch(
          () => {},
        )
      },
    })
    if (shouldRunWorker && config.enabled !== false && config.autoCapture !== false) {
      queueWorker = startQueueWorkerInstance({
        queueRoot: queueRootFor(dataRoot),
        dataRoot,
        config,
        ...(config.autoCurate !== false
          ? { onCurationCompleted: curationRunner.curateChanged }
          : {}),
        index: (binding) => services.indexForBinding(binding),
        home,
        now: clock,
        getLlm: () => modelRoute,
        warn,
        diagnostics,
      })
      queueWorker?.kick?.()
      workerTimer = setInterval(() => queueWorker?.kick?.(), WORKER_KICK_INTERVAL_MS)
      workerTimer.unref?.()
    }
    const webCtx = {
      sessions: { get: (sessionId) => sessionMap.get(sessionId) ?? null },
      webServer: {
        register({ path, handler }) {
          routes.set(path, handler)
          return () => routes.delete(path)
        },
      },
    }
    const editor = createSettingsEditor({
      dshHome,
      dataRoot,
      profile: options.profile,
      packageName: PACKAGE_NAME,
      onSaved: () => mountLayer(),
    })
    disposeRoutes = mountPanelRoutes(webCtx, {
      activity: graphActivity,
      services,
      resolveBinding: (cwd) =>
        resolveBinding({ cwd, vaultRoot: config.vaultPath, mode: 'show', home }),
      scopeOf: resolveScope,
      now: clock,
      settings: { editor: () => editor, dataRoot, packageName: PACKAGE_NAME, now: clock },
    })
  }

  await mountLayer()

  async function dispatch(method, rawUrl, headers = {}, bodyText = '') {
    const parsedUrl = new URL(rawUrl, 'http://127.0.0.1')
    const pathname = parsedUrl.pathname

    if (pathname === '/' || pathname === '/index.html') {
      return {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' },
        body: readFileSync(PANEL_HTML_PATH, 'utf8').replace(
          '/* __OBSIDIAN_MEM_MODULE_LOADER__ */',
          buildModuleLoaderScript({ hostExpr: 'window.__agMemoryBridge' }),
        ),
      }
    }
    const asset = STATIC_ASSETS[pathname]
    if (asset) return staticAssetResponse(asset[0], asset[1], 'no-cache')
    if (pathname === '/preload.js') {
      return {
        status: 200,
        headers: { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-cache' },
        body: '/* standalone preload noop */\n',
      }
    }
    if (pathname === '/obsidian-mem/antigravity/session') {
      const conversationId =
        parsedUrl.searchParams.get('conversationId') ??
        parsedUrl.searchParams.get('sessionId') ??
        null
      const workspaceUri = parsedUrl.searchParams.get('workspaceUri') ?? null
      return {
        status: 200,
        headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
        body: JSON.stringify(await resolvePanelSession({ conversationId, workspaceUri })),
      }
    }
    const handler = routes.get(pathname)
    if (handler === undefined) {
      return {
        status: 404,
        headers: { 'content-type': 'application/json; charset=utf-8' },
        body: JSON.stringify({ ok: false, error: { code: 'not-found', message: 'not found' } }),
      }
    }
    if (method.toUpperCase() === 'POST' && bodyText !== '') {
      try {
        const preview = JSON.parse(bodyText)
        if (typeof preview?.sessionId === 'string' && preview.sessionId !== '') {
          await ensureSession(preview.sessionId)
          if (pathname === '/obsidian-mem/graph') await syncActivityFromDisk(preview.sessionId)
        }
      } catch {
        // Malformed bodies pass straight to lib/* route guards for exact 400 errors.
      }
    }
    const request = {
      method: method.toUpperCase(),
      url: rawUrl,
      headers: {
        host: '127.0.0.1',
        ...Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v])),
      },
      socket: { remoteAddress: '127.0.0.1' },
      async *[Symbol.asyncIterator]() {
        if (typeof bodyText === 'string' && bodyText.length > 0) yield Buffer.from(bodyText, 'utf8')
      },
    }
    return new Promise((resolveReply) => {
      let status = 200
      let replyHeaders = {}
      const response = {
        writeHead(code, hdrs = {}) {
          status = code
          replyHeaders = Object.fromEntries(
            Object.entries(hdrs).map(([k, v]) => [k.toLowerCase(), v]),
          )
        },
        end(payload = '') {
          resolveReply({
            status,
            headers: replyHeaders,
            body: Buffer.isBuffer(payload) ? payload.toString('utf8') : String(payload),
          })
        },
      }
      Promise.resolve(handler(request, response)).catch((error) => {
        resolveReply({
          status: 500,
          headers: { 'content-type': 'application/json; charset=utf-8' },
          body: JSON.stringify({
            ok: false,
            error: { code: 'internal', message: error?.message ?? 'panel route failure' },
          }),
        })
      })
    })
  }

  return {
    dataRoot,
    dshHome,
    dispatch,
    async handleHttp(req, res) {
      const chunks = []
      for await (const chunk of req)
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
      const reply = await dispatch(
        req.method ?? 'GET',
        req.url ?? '/',
        req.headers ?? {},
        Buffer.concat(chunks).toString('utf8'),
      )
      res.writeHead(reply.status, reply.headers)
      res.end(reply.body)
    },
    async getServicesForSession(conversationId) {
      const state = await readConversationState({ dataRoot, conversationId })
      return createMemoryServices({
        config,
        dataRoot,
        cwd: state.cwd ?? process.cwd(),
        home,
        diagnostics,
      })
    },
    getRoutePaths: () => [...routes.keys()],
    close: teardownLayer,
  }
}

/**
 * Mount a panel runtime onto Antigravity's `SidecarApp`, adapting `sidecar_sdk`'s
 * `(data)` API contract cleanly to `lib/*-route.js`.
 *
 * @param {object} app - `SidecarApp` instance from `sidecar_sdk`.
 * @param {object} runtime - runtime returned by {@link createPanelRuntime}.
 * @param {{ResponseClass?: any}} [options] - `Response` constructor from `sidecar_sdk`.
 * @returns {void}
 */
export function attachToSidecarApp(app, runtime, { ResponseClass = null } = {}) {
  const wrap = (reply) => {
    const headers = { ...(reply.headers ?? {}) }
    const contentType = headers['content-type'] ?? 'application/json; charset=utf-8'
    delete headers['content-type']
    return ResponseClass !== null
      ? new ResponseClass(reply.body, { status: reply.status, contentType, headers })
      : { status: reply.status, contentType, headers, body: reply.body }
  }
  const addGet = (path) =>
    app.api(path, async () => wrap(await runtime.dispatch('GET', path)), 'GET')
  const addPost = (path) =>
    app.api(
      path,
      async (data) =>
        wrap(
          await runtime.dispatch(
            'POST',
            path,
            { 'content-type': 'application/json', 'x-obsidian-mem-panel': '1' },
            JSON.stringify(data ?? {}),
          ),
        ),
      'POST',
    )

  app.page('/', async () => (await runtime.dispatch('GET', '/')).body)
  for (const p of Object.keys(STATIC_ASSETS)) addGet(p)
  app.api(
    '/obsidian-mem/antigravity/session',
    async (data) => {
      const qs = new URLSearchParams()
      const conv = data?.conversationId ?? app.config?.conversationId
      if (typeof conv === 'string' && conv !== '') qs.set('conversationId', conv)
      if (typeof data?.workspaceUri === 'string' && data.workspaceUri !== '')
        qs.set('workspaceUri', data.workspaceUri)
      return wrap(
        await runtime.dispatch('GET', `/obsidian-mem/antigravity/session?${qs.toString()}`),
      )
    },
    'GET',
  )
  const postPaths = new Set([
    '/obsidian-mem/panel',
    '/obsidian-mem/graph',
    '/obsidian-mem/settings',
  ])
  for (const path of runtime.getRoutePaths()) {
    if (postPaths.has(path)) {
      addPost(path)
      if (path === '/obsidian-mem/settings') addGet(path)
    } else addGet(path)
  }
}

/**
 * Start a standalone HTTP server hosting the Antigravity memory panel.
 *
 * @param {object} runtime - runtime returned by {@link createPanelRuntime}.
 * @param {{host?: string, port?: number}} [options] - bind address and port (`0` for ephemeral).
 * @returns {Promise<{baseUrl: string, port: number, close: () => Promise<void>}>} running server handle.
 */
export async function startStandaloneServer(runtime, { host = '127.0.0.1', port = 0 } = {}) {
  const server = createServer((req, res) => void runtime.handleHttp(req, res))
  await new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen)
    server.listen(port, host, () => resolveListen(undefined))
  })
  const address = server.address()
  const actualPort = typeof address === 'object' && address !== null ? address.port : port
  return {
    port: actualPort,
    baseUrl: `http://${host}:${actualPort}`,
    close: () => new Promise((resolveClose) => server.close(() => resolveClose(undefined))),
  }
}
