// @ts-check
import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  CLIENT_JS_PATH,
  PANEL_CSS_PATH,
  REACT_DOM_UMD_PATH,
  REACT_UMD_PATH,
  buildModuleLoaderScript,
  isMainEntry,
  mountPanelRoutes,
} from '../adapters/panel-shell.mjs'
import { hookSettings, saveHooks } from './settings.mjs'
import { csrfJsonRefusal, payloadOf, reply, trusted } from '../lib/route-guard.js'
import { resolveScope } from '../lib/search.js'
import { openMemory, readSettings, runtimeSettings, saveSettings } from './runtime.mjs'
import { contextSettings } from './context-settings.mjs'
import { wakeWorker } from './worker.mjs'

const PANEL_BROWSER_PATH = fileURLToPath(new URL('./panel-browser.mjs', import.meta.url))
const ASSET_FILES = new Map([
  ['/obsidian-mem/client.js', CLIENT_JS_PATH],
  ['/codex-panel.css', PANEL_CSS_PATH],
  ['/react.js', REACT_UMD_PATH],
  ['/react-dom.js', REACT_DOM_UMD_PATH],
])
const PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Obsidian Memory</title><link rel="stylesheet" href="/codex-panel.css">
<script defer src="/react.js"></script><script defer src="/react-dom.js"></script>
<script defer src="/codex-panel.js"></script><script defer src="/obsidian-mem/client.js"></script></head>
<body><main id="memory"></main></body></html>`

const NO_STORE_HEADERS = (contentType) => ({
  'content-type': `${contentType}; charset=utf-8`,
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
})

/** @param {{ cwd?: string, port?: number, bloodView?: {html: string, js: string} }} [options] @returns {Promise<{ url: string, close: () => Promise<void> }>} */
export async function startPanel({
  cwd = process.env.OBSIDIAN_MEM_CWD ?? process.cwd(),
  port = 0,
  bloodView,
} = {}) {
  const sessionId = 'codex-panel'
  const makeRuntime = (raw) => openMemory({ cwd, raw })
  let memory = makeRuntime(undefined)
  let version = JSON.stringify(readSettings(memory.dataRoot))
  const { dataRoot } = memory
  const token = randomBytes(24).toString('base64url')
  const cookie = `obsidian_mem_${token.slice(0, 12)}=${token}`
  const registrations = new Map()
  const packageName = 'dsh-obsidian-mem'
  const active = new Map()
  const services = new Proxy(
    {},
    {
      get:
        (_t, method) =>
        (...args) =>
          memory.services[method](...args),
    },
  )
  mountPanelRoutes(
    {
      sessions: { get: (id) => (id === sessionId ? { header: { id, cwd } } : undefined) },
      webServer: {
        register({ path, handler }) {
          registrations.set(path, handler)
          return () => registrations.delete(path)
        },
      },
    },
    {
      services,
      resolveBinding: (dir) => memory.bindingFor(dir),
      scopeOf: resolveScope,
      activity: { since: (_id, cursor) => memory.activity.since(cursor) },
      settings: {
        dataRoot: join(dataRoot, 'codex'),
        packageName,
        editor: () => {
          const current = readSettings(dataRoot)
          const entry = {
            id: 'codex',
            options: { id: 'obsidian-mem', name: packageName, config: memory.config },
          }
          return {
            entries: () => [entry],
            edit: (_entry, change) => {
              if (JSON.stringify(readSettings(dataRoot)) !== JSON.stringify(current)) {
                throw new Error('Settings changed in another panel. Refresh and save again.')
              }
              const next = change(current)
              for (const [
                envKey,
                prop,
                fallback,
                label,
              ] of /** @type {Array<[string, string, unknown, string]>} */ ([
                ['OBSIDIAN_MEM_VAULT', 'vaultPath', '~/Documents/dsh-memory', 'Vault path'],
                ['OBSIDIAN_MEM_BIND_HINT', 'bindHint', true, 'Binding hint'],
              ])) {
                if (process.env[envKey] === undefined) continue
                if (next[prop] !== memory.config[prop])
                  throw new Error(`${label} is set by ${envKey}.`)
                next[prop] = current[prop] ?? fallback
              }
              saveSettings(dataRoot, next)
              if (next.distill.transport === 'http') wakeWorker(cwd)
            },
          }
        },
      },
    },
  )
  const server = createServer(
    { headersTimeout: 5000, requestTimeout: 10_000 },
    (request, response) => {
      void dispatch(request, response).catch(() => {
        if (!response.headersSent)
          reply(response, 503, {
            ok: false,
            error: { code: 'unavailable', message: 'Memory panel unavailable' },
          })
        else response.destroy()
      })
    },
  )
  async function dispatch(request, response) {
    const address = /** @type {import('node:net').AddressInfo} */ (server.address())
    if (request.headers.host !== `127.0.0.1:${address.port}` || !trusted(request))
      return reply(response, 403, { ok: false })
    response.setHeader(
      'content-security-policy',
      "default-src 'self'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'",
    )
    response.setHeader('referrer-policy', 'no-referrer')
    if (request.url === `/open/${token}` && request.method === 'GET') {
      response.writeHead(303, {
        location: bloodView ? '/blood' : '/',
        'set-cookie': `${cookie}; HttpOnly; SameSite=Strict; Path=/`,
        'cache-control': 'no-store',
      })
      return response.end()
    }
    if (!request.headers.cookie?.split(/;\s*/u).includes(cookie))
      return reply(response, 403, { ok: false })
    // The optional local launcher supplies the compiled view. Ordinary panel
    // sessions serve neither its assets nor a broader script policy.
    if (bloodView && request.method === 'GET') {
      if (request.url === '/blood') {
        response.setHeader(
          'content-security-policy',
          "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
        )
        response.writeHead(200, NO_STORE_HEADERS('text/html'))
        return response.end(bloodView.html)
      }
      if (request.url === '/blood.js') {
        response.writeHead(200, NO_STORE_HEADERS('text/javascript'))
        return response.end(bloodView.js)
      }
    }
    if (request.url === '/codex/context')
      return contextSettings(request, response, () =>
        runtimeSettings({ cwd, raw: readSettings(dataRoot) }),
      )
    if (request.url === '/codex/hooks') {
      if (request.method === 'GET') {
        const raw = readSettings(dataRoot)
        const captureReady =
          raw.enabled !== false &&
          raw.autoCapture !== false &&
          raw.distill?.transport === 'http' &&
          raw.distill.dryRun !== true
        return reply(response, 200, { ok: true, value: await hookSettings(dataRoot), captureReady })
      }
      if (request.method !== 'POST') return reply(response, 405, { ok: false })
      const blocked = csrfJsonRefusal(request, { header: 'x-obsidian-mem-panel', value: '1' })
      if (blocked) return reply(response, blocked.status, { ok: false })
      try {
        const value = await saveHooks(dataRoot, await payloadOf(request, 512))
        return reply(response, 200, { ok: true, value })
      } catch (error) {
        if (error instanceof SyntaxError || error instanceof RangeError)
          return reply(response, 400, { ok: false })
        throw error
      }
    }
    if (request.method === 'GET' && request.url === '/favicon.ico') {
      response.writeHead(204)
      return response.end()
    }
    if (request.method === 'GET' && request.url === '/codex-panel.js') {
      const body = `${readFileSync(PANEL_BROWSER_PATH, 'utf8')}\n${buildModuleLoaderScript({ hostExpr: 'window.__codexMemoryHost' })}\n`
      response.writeHead(200, NO_STORE_HEADERS('text/javascript'))
      return response.end(body)
    }
    if (request.method === 'GET' && (request.url === '/' || ASSET_FILES.has(request.url ?? ''))) {
      const url = request.url ?? '/'
      const type = url === '/' ? 'text/html' : url.endsWith('.css') ? 'text/css' : 'text/javascript'
      response.writeHead(200, NO_STORE_HEADERS(type))
      const assetPath = ASSET_FILES.get(url)
      return response.end(url === '/' || assetPath === undefined ? PAGE : readFileSync(assetPath))
    }
    const handler = registrations.get(request.url)
    if (handler === undefined) return reply(response, 404, { ok: false })
    const raw = readSettings(dataRoot)
    const nextVersion = JSON.stringify(raw)
    if (nextVersion !== version && !active.has(memory)) {
      const previous = memory
      memory = makeRuntime(raw)
      version = nextVersion
      void previous.services.close().catch(() => {})
    }
    const live = memory
    active.set(live, (active.get(live) ?? 0) + 1)
    try {
      await handler(request, response)
    } finally {
      const remaining = active.get(live) - 1
      if (remaining === 0) active.delete(live)
      else active.set(live, remaining)
    }
  }
  try {
    await new Promise((ok, fail) => {
      server.once('error', fail)
      server.listen(port, '127.0.0.1', () => ok(undefined))
    })
  } catch (error) {
    await memory.services.close()
    throw error
  }
  const addressInfo = /** @type {import('node:net').AddressInfo} */ (server.address())
  return {
    url: `http://127.0.0.1:${addressInfo.port}/open/${token}`,
    async close() {
      await new Promise((ok, fail) =>
        server.close((error) => (error ? fail(error) : ok(undefined))),
      )
      await memory.services.close()
    },
  }
}

if (isMainEntry(import.meta.url)) {
  const cwd = resolve(process.argv[2] ?? process.env.OBSIDIAN_MEM_CWD ?? process.cwd())
  const { url } = await startPanel({ cwd })
  process.stdout.write(url + '\n')
}
