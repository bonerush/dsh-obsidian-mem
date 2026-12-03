import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { registerGraphRoute } from '../lib/graph-route.js'
import { registerPanelRoute } from '../lib/panel-route.js'
import { reply, trusted } from '../lib/route-guard.js'
import { resolveScope } from '../lib/search.js'
import { registerSettingsRoute } from '../lib/settings-route.js'
import { openMemory, readSettings, saveSettings } from './runtime.mjs'
import { wakeWorker } from './worker.mjs'

const require = createRequire(import.meta.url)
const assetFiles = new Map([
  ['/obsidian-mem/client.js', fileURLToPath(new URL('../lib/client.js', import.meta.url))],
  ['/codex-panel.js', fileURLToPath(new URL('./panel-browser.mjs', import.meta.url))],
  ['/codex-panel.css', fileURLToPath(new URL('./panel.css', import.meta.url))],
  [
    '/react.js',
    join(dirname(require.resolve('react/package.json')), 'umd/react.production.min.js'),
  ],
  [
    '/react-dom.js',
    join(dirname(require.resolve('react-dom/package.json')), 'umd/react-dom.production.min.js'),
  ],
])
const page = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Obsidian Memory</title><link rel="stylesheet" href="/codex-panel.css">
<script defer src="/react.js"></script><script defer src="/react-dom.js"></script>
<script defer src="/codex-panel.js"></script><script defer src="/obsidian-mem/client.js"></script></head>
<body><main id="memory"></main></body></html>`

export async function startPanel({
  cwd = process.env.OBSIDIAN_MEM_CWD ?? process.cwd(),
  port = 0,
} = {}) {
  const sessionId = 'codex-panel'
  const makeRuntime = (raw) => openMemory({ cwd, raw })
  let memory = makeRuntime()
  let version = JSON.stringify(readSettings(memory.dataRoot))
  const { dataRoot } = memory
  const token = randomBytes(24).toString('base64url')
  const cookie = `obsidian_mem_${token.slice(0, 12)}=${token}`
  const registrations = new Map()
  const context = {
    sessions: { get: (id) => (id === sessionId ? { header: { id, cwd } } : undefined) },
    webServer: {
      register({ path, handler }) {
        registrations.set(path, handler)
        return () => registrations.delete(path)
      },
    },
  }
  const packageName = 'dsh-obsidian-mem'
  const active = new Map()
  const services = new Proxy(
    {},
    {
      get:
        (_target, method) =>
        (...args) =>
          memory.services[method](...args),
    },
  )
  registerPanelRoute(context, {
    services,
    resolveBinding: (dir) => memory.bindingFor(dir),
    scopeOf: resolveScope,
  })
  registerGraphRoute(context, {
    services,
    resolveBinding: (dir) => memory.bindingFor(dir),
    activity: { since: (_id, cursor) => memory.activity.since(cursor) },
  })
  registerSettingsRoute(context, {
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
          if (JSON.stringify(readSettings(dataRoot)) !== JSON.stringify(current))
            throw new Error('Settings changed in another panel. Refresh and save again.')
          const next = change(current)
          if (process.env.OBSIDIAN_MEM_VAULT !== undefined) {
            if (next.vaultPath !== memory.config.vaultPath)
              throw new Error('Vault path is set by OBSIDIAN_MEM_VAULT.')
            next.vaultPath = current.vaultPath ?? '~/Documents/dsh-memory'
          }
          if (process.env.OBSIDIAN_MEM_BIND_HINT !== undefined) {
            if (next.bindHint !== memory.config.bindHint)
              throw new Error('Binding hint is set by OBSIDIAN_MEM_BIND_HINT.')
            next.bindHint = current.bindHint ?? true
          }
          saveSettings(dataRoot, next)
          if (next.distill.transport === 'http') wakeWorker(cwd)
        },
      }
    },
  })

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
    const host = `127.0.0.1:${server.address().port}`
    if (request.headers.host !== host || !trusted(request))
      return reply(response, 403, { ok: false })
    response.setHeader(
      'content-security-policy',
      "default-src 'self'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'",
    )
    response.setHeader('referrer-policy', 'no-referrer')
    if (request.url === `/open/${token}` && request.method === 'GET') {
      response.writeHead(303, {
        location: '/',
        'set-cookie': `${cookie}; HttpOnly; SameSite=Strict; Path=/`,
        'cache-control': 'no-store',
      })
      return response.end()
    }
    if (!request.headers.cookie?.split(/;\s*/u).includes(cookie))
      return reply(response, 403, { ok: false })
    if (request.method === 'GET' && request.url === '/favicon.ico') {
      response.writeHead(204)
      return response.end()
    }
    if (request.method === 'GET' && (request.url === '/' || assetFiles.has(request.url))) {
      const url = request.url
      const contentType =
        url === '/' ? 'text/html' : url.endsWith('.css') ? 'text/css' : 'text/javascript'
      response.writeHead(200, {
        'content-type': contentType + '; charset=utf-8',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      })
      return response.end(url === '/' ? page : readFileSync(assetFiles.get(url)))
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
      server.listen(port, '127.0.0.1', ok)
    })
  } catch (error) {
    await memory.services.close()
    throw error
  }
  const address = `http://127.0.0.1:${server.address().port}`
  return {
    url: `${address}/open/${token}`,
    async close() {
      await new Promise((ok, fail) => server.close((error) => (error ? fail(error) : ok())))
      await memory.services.close()
    },
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const cwd = resolve(process.argv[2] ?? process.env.OBSIDIAN_MEM_CWD ?? process.cwd())
  const { url } = await startPanel({ cwd })
  process.stdout.write(url + '\n')
}
