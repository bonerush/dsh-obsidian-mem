// @ts-check
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { buildBrief } from '../lib/brief.js'
import { createQueueWorker } from '../lib/capture.js'
import { readCurationView } from '../lib/curation-view.js'
import { createDiagnostics, recordDiagnostic } from '../lib/debug.js'
import { openDiagnosticJournal } from '../lib/diagnostic-journal.js'
import { createGraphActivity } from '../lib/graph-activity.js'
import { registerGraphRoute } from '../lib/graph-route.js'
import { registerPanelRoute } from '../lib/panel-route.js'
import { expandHomePath, resolveDataRoot } from '../lib/paths.js'
import { queueRootFor } from '../lib/pending.js'
import { resolveReviewRoute } from '../lib/route-state.js'
import { resolveScope } from '../lib/search.js'
import { registerSettingsRoute } from '../lib/settings-route.js'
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

const require = createRequire(import.meta.url)
const HERE = dirname(fileURLToPath(import.meta.url))
const LIB_DIR = resolve(HERE, '..', 'lib')
const PANEL_HTML_PATH = join(HERE, 'panel-index.html')
const PANEL_CSS_PATH = resolve(HERE, '..', 'codex', 'panel.css')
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
const CLIENT_JS_PATH = join(LIB_DIR, 'client.js')
const PACKAGE_NAME = 'dsh-obsidian-mem'
const AUTO_REVIEW_COOLDOWN_MS = 5 * 60 * 1000
const WORKER_KICK_INTERVAL_MS = 10_000
const startQueueWorkerInstance = /** @type {(options: Record<string, any>) => any} */ (
  createQueueWorker
)

const warn = (message) =>
  process.stderr.write(`${new Date().toISOString()} obsidian-mem(panel): ${message}\n`)

function workspaceUriToPath(uri) {
  if (typeof uri !== 'string' || uri.trim() === '') return null
  if (uri.startsWith('file://')) {
    try {
      return resolve(fileURLToPath(uri))
    } catch {
      return null
    }
  }
  return resolve(uri)
}

function decorateServicesWithBrief(services, { dataRoot, config, home, diagnostics }) {
  return {
    ...services,
    async brief(args, signal, exec) {
      const result = await services.brief(args, signal, exec)
      if (result?.status === 'unbound') return result
      return result
    },
    async composeBriefForPanel(binding, index, options = {}) {
      const view = await readCurationView({ dataRoot, projectId: binding.projectId }).catch(
        () => null,
      )
      return buildBrief(binding, {
        index,
        config,
        curationView: view?.complete === true ? view : null,
        home,
        diagnostics,
        ...options,
      })
    },
  }
}

/**
 * Create a self-contained runtime bridging unmodified `lib/*-route.js`, `lib/client.js`,
 * `lib/memory-panel.js`, Antigravity session discovery, and the background distillation worker.
 *
 * @param {object} [options] - runtime configuration and test seams.
 * @param {string} [options.dshHome] - DSH home directory.
 * @param {string} [options.dataRoot] - private data root.
 * @param {string} [options.profile] - DSH profile name override.
 * @param {string} [options.home] - user home directory test seam.
 * @param {boolean} [options.startQueueWorker] - whether to start background queue processing.
 * @param {() => number} [options.now] - clock seam for routes/workers.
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

  let config = null
  let diagnostics = null
  let services = null
  let queueWorker = null
  let modelRoute = null
  let workerTimer = null
  let disposed = false
  let disposeRoutes = () => {}

  const curationInFlight = new Set()
  const autoReviewInFlight = new Set()
  const autoReviewStartedAt = new Map()

  async function syncActivityFromDisk(sessionId) {
    if (typeof sessionId !== 'string' || sessionId === '') return
    const after = syncedCursors.get(sessionId) ?? 0
    const disk = await readGraphActivitySince({ dataRoot, conversationId: sessionId, after }).catch(
      () => null,
    )
    if (disk === null || disk.events.length === 0) return
    syncedCursors.set(sessionId, disk.cursor)
    for (const evt of disk.events) {
      graphActivity.record(sessionId, [evt.path], evt.kind)
    }
  }

  async function ensureSession(sessionId, fallbackCwd = null) {
    if (typeof sessionId === 'string' && sessionId !== '') {
      const state = await readConversationState({ dataRoot, conversationId: sessionId }).catch(
        () => null,
      )
      const cwd = state?.cwd ?? state?.workspacePaths?.[0] ?? fallbackCwd
      if (typeof cwd === 'string' && cwd.trim() !== '') {
        const entry = { header: { id: sessionId, cwd: cwd.trim() } }
        sessionMap.set(sessionId, entry)
        return entry
      }
      const active = await readActiveSession({ dataRoot }).catch(() => null)
      if (active?.cwd) {
        const entry = { header: { id: sessionId, cwd: active.cwd } }
        sessionMap.set(sessionId, entry)
        return entry
      }
    }
    return null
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
      return {
        sessionId: syntheticId,
        cwd: workspacePath,
        workspacePaths: [workspacePath],
      }
    }
    return { sessionId: null, cwd: null, workspacePaths: [] }
  }

  async function mountLayer() {
    const loaded = await loadEffectiveConfig({ dshHome, dataRoot, profile: options.profile })
    if (!loaded.valid || loaded.config === null) {
      throw new Error(loaded.error ?? 'invalid obsidian-mem configuration')
    }
    const nextConfig = loaded.config

    // Tear down prior services and routes atomically before re-binding.
    disposeRoutes()
    if (workerTimer !== null) {
      clearInterval(workerTimer)
      workerTimer = null
    }
    await queueWorker?.stop?.().catch(() => {})
    queueWorker = null
    await services?.close?.().catch(() => {})

    config = nextConfig
    applyRetrievalCredentialEnv(config, { dshHome, home })
    let sink = null
    try {
      sink = openDiagnosticJournal({ dataRoot, config })
    } catch {
      // Optional journal.
    }
    diagnostics = createDiagnostics({ logger: { info: warn }, sink })
    modelRoute = buildDistillRoute(config, { dshHome, home })

    const maybeAutoReview = async (binding) => {
      if (disposed || config.autoReview === false) return
      if (autoReviewInFlight.has(binding.projectId)) return
      const nowMs = clock()
      const startedAt = autoReviewStartedAt.get(binding.projectId)
      if (typeof startedAt === 'number' && nowMs - startedAt < AUTO_REVIEW_COOLDOWN_MS) return
      const route = await resolveReviewRoute({
        config,
        dataRoot,
        projectId: binding.projectId,
      })
      if (route === null || disposed || autoReviewInFlight.has(binding.projectId)) return
      autoReviewInFlight.add(binding.projectId)
      autoReviewStartedAt.set(binding.projectId, nowMs)
      void services
        .autoReviewQueue(binding, { llm: modelRoute })
        .catch((error) =>
          recordDiagnostic(diagnostics, 'curation', {
            outcome: 'failed',
            code: typeof error?.code === 'string' ? error.code : undefined,
            projectId: binding.projectId,
          }),
        )
        .finally(() => autoReviewInFlight.delete(binding.projectId))
    }

    const curateNow = (binding, passOptions) => {
      if (disposed || curationInFlight.has(binding.projectId)) return
      curationInFlight.add(binding.projectId)
      void services
        .curateForBinding(binding, passOptions)
        .then(() => maybeAutoReview(binding))
        .catch((error) =>
          recordDiagnostic(diagnostics, 'curation', {
            outcome: 'failed',
            code: typeof error?.code === 'string' ? error.code : undefined,
            projectId: binding.projectId,
          }),
        )
        .finally(() => curationInFlight.delete(binding.projectId))
    }

    const curateChanged = (binding, paths, context) =>
      curateNow(binding, { changedPaths: paths, route: context?.route })

    const baseServices = createMemoryServices({
      config,
      dataRoot,
      home,
      diagnostics,
      kickQueueWorker: () => queueWorker?.kick(),
      onCurationHint: curateChanged,
      onAccess: (sessionId, paths, kind) => {
        graphActivity.record(sessionId, paths, kind)
        void appendGraphActivity({ dataRoot, conversationId: sessionId, paths, kind }).catch(
          () => {},
        )
      },
    })
    services = decorateServicesWithBrief(baseServices, { dataRoot, config, home, diagnostics })

    if (shouldRunWorker && config.enabled !== false && config.autoCapture !== false) {
      queueWorker = startQueueWorkerInstance({
        queueRoot: queueRootFor(dataRoot),
        dataRoot,
        config,
        ...(config.autoCurate !== false ? { onCurationCompleted: curateChanged } : {}),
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
      sessions: {
        get: (sessionId) => sessionMap.get(sessionId) ?? null,
      },
      webServer: {
        register({ path, handler }) {
          routes.set(path, handler)
          return () => routes.delete(path)
        },
      },
    }

    const resolveWebBinding = (cwd) =>
      resolveBinding({ cwd, vaultRoot: config.vaultPath, mode: 'show', home })

    const editor = createSettingsEditor({
      dshHome,
      dataRoot,
      profile: options.profile,
      packageName: PACKAGE_NAME,
      onSaved: async () => {
        await mountLayer()
      },
    })

    const disposeGraph = registerGraphRoute(webCtx, {
      activity: graphActivity,
      services,
      resolveBinding: resolveWebBinding,
    })
    const disposePanel = registerPanelRoute(webCtx, {
      services,
      resolveBinding: resolveWebBinding,
      scopeOf: resolveScope,
      now: clock,
    })
    const disposeSettings = registerSettingsRoute(webCtx, {
      editor: () => editor,
      dataRoot,
      packageName: PACKAGE_NAME,
      now: clock,
    })

    disposeRoutes = () => {
      disposeSettings()
      disposePanel()
      disposeGraph()
    }
  }

  await mountLayer()

  function readAsset(filePath) {
    return readFileSync(filePath, 'utf8')
  }

  async function dispatch(method, rawUrl, headers = {}, bodyText = '') {
    const parsedUrl = new URL(rawUrl, 'http://127.0.0.1')
    const pathname = parsedUrl.pathname

    if (pathname === '/' || pathname === '/index.html') {
      return {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' },
        body: readAsset(PANEL_HTML_PATH),
      }
    }
    if (pathname === '/react.js') {
      return {
        status: 200,
        headers: {
          'content-type': 'text/javascript; charset=utf-8',
          'cache-control': 'no-cache',
          'x-content-type-options': 'nosniff',
        },
        body: readAsset(REACT_UMD_PATH),
      }
    }
    if (pathname === '/react-dom.js') {
      return {
        status: 200,
        headers: {
          'content-type': 'text/javascript; charset=utf-8',
          'cache-control': 'no-cache',
          'x-content-type-options': 'nosniff',
        },
        body: readAsset(REACT_DOM_UMD_PATH),
      }
    }
    if (pathname === '/panel.css') {
      return {
        status: 200,
        headers: {
          'content-type': 'text/css; charset=utf-8',
          'cache-control': 'no-cache',
          'x-content-type-options': 'nosniff',
        },
        body: readAsset(PANEL_CSS_PATH),
      }
    }
    if (pathname === '/preload.js') {
      return {
        status: 200,
        headers: { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-cache' },
        body: '/* standalone preload noop */\n',
      }
    }
    if (pathname === '/obsidian-mem/client.js') {
      return {
        status: 200,
        headers: {
          'content-type': 'text/javascript; charset=utf-8',
          'cache-control': 'no-cache',
          'x-content-type-options': 'nosniff',
        },
        body: readAsset(CLIENT_JS_PATH),
      }
    }
    if (pathname === '/obsidian-mem/antigravity/session') {
      const conversationId =
        parsedUrl.searchParams.get('conversationId') ??
        parsedUrl.searchParams.get('sessionId') ??
        null
      const workspaceUri = parsedUrl.searchParams.get('workspaceUri') ?? null
      const info = await resolvePanelSession({ conversationId, workspaceUri })
      return {
        status: 200,
        headers: {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
        },
        body: JSON.stringify(info),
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

    // Ensure session + disk activity are warmed before synchronous route readers run.
    if (method.toUpperCase() === 'POST' && bodyText !== '') {
      try {
        const preview = JSON.parse(bodyText)
        if (typeof preview?.sessionId === 'string' && preview.sessionId !== '') {
          await ensureSession(preview.sessionId)
          if (pathname === '/obsidian-mem/graph') {
            await syncActivityFromDisk(preview.sessionId)
          }
        }
      } catch {
        // Malformed bodies pass straight to lib/* route guards for exact 400 errors.
      }
    }

    const requestHeaders = {
      host: '127.0.0.1',
      ...Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v])),
    }
    const request = {
      method: method.toUpperCase(),
      url: rawUrl,
      headers: requestHeaders,
      socket: { remoteAddress: '127.0.0.1' },
      async *[Symbol.asyncIterator]() {
        if (typeof bodyText === 'string' && bodyText.length > 0) {
          yield Buffer.from(bodyText, 'utf8')
        }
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
      for await (const chunk of req) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
      }
      const bodyText = Buffer.concat(chunks).toString('utf8')
      const reply = await dispatch(req.method ?? 'GET', req.url ?? '/', req.headers ?? {}, bodyText)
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
    getRoutePaths() {
      return [...routes.keys()]
    },
    async close() {
      disposed = true
      disposeRoutes()
      if (workerTimer !== null) {
        clearInterval(workerTimer)
        workerTimer = null
      }
      await queueWorker?.stop?.().catch(() => {})
      await services?.close?.().catch(() => {})
    },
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
  const wrapResponse = (reply) => {
    const headers = { ...(reply.headers ?? {}) }
    const contentType = headers['content-type'] ?? 'application/json; charset=utf-8'
    delete headers['content-type']
    if (ResponseClass !== null) {
      return new ResponseClass(reply.body, {
        status: reply.status,
        contentType,
        headers,
      })
    }
    return {
      status: reply.status,
      contentType,
      headers,
      body: reply.body,
    }
  }

  app.page('/', async () => {
    const reply = await runtime.dispatch('GET', '/')
    return reply.body
  })

  for (const staticPath of [
    '/react.js',
    '/react-dom.js',
    '/panel.css',
    '/obsidian-mem/client.js',
  ]) {
    app.api(
      staticPath,
      async () => {
        const reply = await runtime.dispatch('GET', staticPath)
        return wrapResponse(reply)
      },
      'GET',
    )
  }

  app.api(
    '/obsidian-mem/antigravity/session',
    async (data) => {
      const qs = new URLSearchParams()
      const conv = data?.conversationId ?? app.config?.conversationId
      if (typeof conv === 'string' && conv !== '') qs.set('conversationId', conv)
      if (typeof data?.workspaceUri === 'string' && data.workspaceUri !== '') {
        qs.set('workspaceUri', data.workspaceUri)
      }
      const reply = await runtime.dispatch(
        'GET',
        `/obsidian-mem/antigravity/session?${qs.toString()}`,
      )
      return wrapResponse(reply)
    },
    'GET',
  )

  for (const path of runtime.getRoutePaths()) {
    if (
      path === '/obsidian-mem/panel' ||
      path === '/obsidian-mem/graph' ||
      path === '/obsidian-mem/settings'
    ) {
      app.api(
        path,
        async (data) => {
          const reply = await runtime.dispatch(
            'POST',
            path,
            {
              'content-type': 'application/json',
              'x-obsidian-mem-panel': '1',
            },
            JSON.stringify(data ?? {}),
          )
          return wrapResponse(reply)
        },
        'POST',
      )
      if (path === '/obsidian-mem/settings') {
        app.api(
          path,
          async () => {
            const reply = await runtime.dispatch('GET', path)
            return wrapResponse(reply)
          },
          'GET',
        )
      }
      continue
    }

    app.api(
      path,
      async () => {
        const reply = await runtime.dispatch('GET', path)
        return wrapResponse(reply)
      },
      'GET',
    )
  }
}

/**
 * Start a standalone HTTP server hosting the Antigravity memory panel (used for
 * tests and browser verification outside SidecarApp).
 *
 * @param {object} runtime - runtime returned by {@link createPanelRuntime}.
 * @param {{host?: string, port?: number}} [options] - bind address and port (`0` for ephemeral).
 * @returns {Promise<{baseUrl: string, port: number, close: () => Promise<void>}>} running server handle.
 */
export async function startStandaloneServer(runtime, { host = '127.0.0.1', port = 0 } = {}) {
  const server = createServer((req, res) => {
    void runtime.handleHttp(req, res)
  })
  await new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen)
    server.listen(port, host, () => resolveListen(undefined))
  })
  const address = server.address()
  const actualPort = typeof address === 'object' && address !== null ? address.port : port
  return {
    port: actualPort,
    baseUrl: `http://${host}:${actualPort}`,
    close: () =>
      new Promise((resolveClose) => {
        server.close(() => resolveClose(undefined))
      }),
  }
}
