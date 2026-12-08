// @ts-check
// Shared browser panel shell: static React/CSS/client asset resolution, shared
// HTTP route registration (`graph`, `panel`, `settings`), inline browser module
// bundling, and `__ModuleLoader__` bootstrap script generation.
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { registerGraphRoute } from '../lib/graph-route.js'
import { registerPanelRoute } from '../lib/panel-route.js'
import { resolveScope } from '../lib/search.js'
import { registerSettingsRoute } from '../lib/settings-route.js'

const require = createRequire(import.meta.url)
const HERE = dirname(fileURLToPath(import.meta.url))
/** Shipped `lib/` directory for browser-served UI modules. */
export const LIB_DIR = resolve(HERE, '..', 'lib')

/** Shared panel shell stylesheet path (never shipped in npm tarball). */
export const PANEL_CSS_PATH = join(HERE, 'panel.css')
/** Shared canonical DSH frontend bundle served by both Codex and Antigravity panels. */
export const CLIENT_JS_PATH = join(LIB_DIR, 'client.js')
/** Resolved path to React 18 production UMD bundle. */
export const REACT_UMD_PATH = join(
  dirname(require.resolve('react/package.json')),
  'umd',
  'react.production.min.js',
)
/** Resolved path to ReactDOM 18 production UMD bundle. */
export const REACT_DOM_UMD_PATH = join(
  dirname(require.resolve('react-dom/package.json')),
  'umd',
  'react-dom.production.min.js',
)

const BROWSER_ESM_MODULES = Object.freeze([
  'graph-palette.js',
  'graph-recall.js',
  'graph-settings.js',
  'graph-renderer.js',
  'memory-panel.js',
])

/** Read the shared panel stylesheet UTF-8 contents. */
export function readPanelCss() {
  return readFileSync(PANEL_CSS_PATH, 'utf8')
}

/**
 * Build a safe static asset response envelope for `adapters` HTTP servers.
 *
 * @param {string} filePath - absolute path on disk.
 * @param {string} contentType - base MIME type without charset.
 * @param {string} [cacheControl] - Cache-Control header value.
 * @returns {{status: number, headers: Record<string, string>, body: Buffer}} HTTP response descriptor.
 */
export function staticAssetResponse(filePath, contentType, cacheControl = 'no-store') {
  return {
    status: 200,
    headers: {
      'content-type': `${contentType}; charset=utf-8`,
      'cache-control': cacheControl,
      'x-content-type-options': 'nosniff',
    },
    body: readFileSync(filePath),
  }
}

/**
 * Mount the three shared DSH panel HTTP routes (`graph`, `panel`, `settings`)
 * on a host context and return one combined disposer.
 *
 * @param {object} webCtx - Cordis-shaped `{ sessions, webServer }` context.
 * @param {{
 *   services: object,
 *   resolveBinding: (dir: string) => Promise<any>,
 *   scopeOf?: typeof resolveScope,
 *   activity: { since: (sessionId: string, cursor: number) => any },
 *   now?: () => number,
 *   settings: { dataRoot: string, packageName: string, editor: () => object, now?: () => number },
 * }} options - shared route dependencies.
 * @returns {() => void} combined route disposer.
 */
export function mountPanelRoutes(
  webCtx,
  { services, resolveBinding, scopeOf = resolveScope, activity, now, settings },
) {
  const disposeGraph = registerGraphRoute(webCtx, { activity, services, resolveBinding })
  const disposePanel = registerPanelRoute(webCtx, {
    services,
    resolveBinding,
    scopeOf,
    ...(now === undefined ? {} : { now }),
  })
  const disposeSettings = registerSettingsRoute(webCtx, {
    editor: settings.editor,
    dataRoot: settings.dataRoot,
    packageName: settings.packageName,
    ...(settings.now !== undefined ? { now: settings.now } : now !== undefined ? { now } : {}),
  })
  return () => {
    disposeSettings()
    disposePanel()
    disposeGraph()
  }
}

/** Wrap a browser ESM module source to execute inside an inline module registry. */
export function wrapBrowserEsm(source) {
  const exportedNames = []
  const body = source
    .replace(
      /^import\s+\{([^}]+)\}\s+from\s+['"]([^'"]+)['"]\s*;?$/gmu,
      (_all, names, specifier) => `const {${names}} = __agImport(${JSON.stringify(specifier)})`,
    )
    .replace(
      /^export\s+(async\s+)?function\s+([A-Za-z_$][\w$]*)/gmu,
      (_all, asyncKw = '', name) => {
        exportedNames.push(name)
        return `${asyncKw}function ${name}`
      },
    )
    .replace(/^export\s+(const|let|var)\s+([A-Za-z_$][\w$]*)/gmu, (_all, kind, name) => {
      exportedNames.push(name)
      return `${kind} ${name}`
    })
  return `() => {\n${body}\nreturn { ${exportedNames.join(', ')} }\n}`
}

/** Build the inline module registry + graph worker script for standalone sandbox HTML. */
export function buildInlineAppModules() {
  const registrations = BROWSER_ESM_MODULES.map((name) => {
    const wrapped = wrapBrowserEsm(readFileSync(join(LIB_DIR, name), 'utf8'))
    return `window.__agRegisterModule('/obsidian-mem/${name}', ${wrapped});`
  })
  const graphWorker = readFileSync(join(LIB_DIR, 'graph-worker.js'), 'utf8')
  const clientJs = readFileSync(CLIENT_JS_PATH, 'utf8').replace(
    /import\((['"])(\/obsidian-mem\/[^'"]+)\1\)/gu,
    (_all, _quote, spec) => `Promise.resolve(__agImport(${JSON.stringify(spec)}))`,
  )
  return {
    inlineModules: [
      ...registrations,
      `window.__agGraphWorkerFactory = function(self, postMessage, setTimeout, clearTimeout) {\n${graphWorker}\n};`,
    ].join('\n'),
    clientJs,
  }
}

/**
 * Generate the browser `window.__ModuleLoader__` bootstrap snippet shared by
 * Codex, Antigravity Sidecar, and the Antigravity SEP-1865 MCP App HTML.
 *
 * @param {{ hostExpr: string }} options - expression resolving to `{ onLocaleChange?, onPanel?, onSettings?, onLoaded? }`.
 * @returns {string} executable browser JS block.
 */
export function buildModuleLoaderScript({ hostExpr }) {
  if (typeof hostExpr !== 'string' || !/^[a-zA-Z0-9_$.]+$/u.test(hostExpr))
    throw new RangeError(`invalid hostExpr for module loader: ${String(hostExpr)}`)
  return `;(() => {
  const loaderHost = ${hostExpr}
  window.__ModuleLoader__ = {
    load(mod) {
      if (!mod || typeof mod.factory !== 'function') return
      let panelView = null, settingsView = null
      const plugin = mod.factory((name) => (name === 'react' ? window.React : null), {
        onLocaleChange(next) { loaderHost?.onLocaleChange?.(next === 'en' ? 'en' : 'zh') },
      })
      plugin?.apply?.({
        effect(fn) { fn() },
        betterSidebar: {
          registerTab(tab) {
            panelView = tab?.component ?? null
            loaderHost?.onPanel?.(panelView)
            return () => {}
          },
        },
        inject(_deps, fn) {
          fn({
            slots: {
              inject(_slotName, inner) { inner() },
              register(_meta, factory) {
                settingsView = () => factory({ view: 'detail' })
                loaderHost?.onSettings?.(settingsView)
                return () => {}
              },
            },
          })
        },
      })
      loaderHost?.onLoaded?.({ panel: panelView, settings: settingsView })
    },
  }
})()`
}
