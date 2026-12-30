/* global window, document */
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import {
  buildInlineAppModules,
  buildModuleLoaderScript,
  isMainEntry,
  readPanelCss,
  REACT_DOM_UMD_PATH,
  REACT_UMD_PATH,
} from '../../adapters/panel-shell.mjs'
import { startPanel } from '../../codex/panel.mjs'
import { sample } from './demo.mjs'

// This function runs in a separate, offline document. It has no session
// cookie, vault path, access to existing local preferences or writable API.
function offlineHost(fixtures) {
  const factories = new Map()
  const modules = new Map()
  const settings = new Map([['dsh-obsidian-mem:locale', 'zh']])
  Object.defineProperty(window, 'localStorage', {
    value: {
      getItem: (key) => settings.get(key) ?? null,
      setItem: (key, value) => settings.set(key, value),
      removeItem: (key) => settings.delete(key),
    },
  })
  window.__agRegisterModule = (path, factory) => factories.set(path, factory)
  window.__agImport = (spec) => {
    const path = spec.replace(/^[.][/]/u, '/obsidian-mem/')
    if (!modules.has(path)) modules.set(path, factories.get(path)())
    return modules.get(path)
  }
  const NativeWorker = window.Worker
  window.Worker = class {
    constructor() {
      const js = '(' + window.__agGraphWorkerFactory + ')(self,postMessage,setTimeout,clearTimeout)'
      const url = URL.createObjectURL(new Blob([js], { type: 'text/javascript' }))
      try {
        return new NativeWorker(url)
      } finally {
        URL.revokeObjectURL(url)
      }
    }
  }
  window.__demoHost = {
    onLocaleChange(locale) {
      document.documentElement.lang = locale
      // Only the example has translated filenames. Reload its snapshot
      // after the shell commits the locale instead of mixing two languages.
      queueMicrotask(() =>
        document.querySelector('.mem-panel[data-stage=graph] .mem-refresh')?.click(),
      )
    },
    onLoaded({ panel }) {
      // The example opens the graph. Live sessions keep the host's overview.
      const root = window.ReactDOM.createRoot(document.getElementById('memory'))
      window.ReactDOM.flushSync(() =>
        root.render(
          window.React.createElement(panel, { scope: { sessionId: 'demo' }, visible: true }),
        ),
      )
      document.getElementById('obsidian-mem-tab-graph')?.click()
    },
  }
  window.fetch = async (_url, { body }) => {
    const req = JSON.parse(body)
    const en = settings.get('dsh-obsidian-mem:locale') === 'en'
    const { nodes, edges } = en ? fixtures.en : fixtures.zh
    const project = {
      name: en ? 'Offline sample' : '离线示例',
      key: 'demo',
      state: 'context',
      source: 'git',
      history: false,
    }
    const notes = nodes.map(({ title, type }, i) => {
      const date = new Date()
      date.setDate(date.getDate() - ((i * 17) % 99))
      const updated = new Date(+date - date.getTimezoneOffset() * 60000).toISOString().slice(0, 10)
      return { title, type, updated, level: i % 6 ? 'here' : 'ancestor' }
    })
    let value
    if (req.action === 'snapshot') value = { nodes, edges, context: true, total: nodes.length }
    if (req.action === 'activity') value = { events: [], cursor: 0 }
    if (req.action === 'overview' || req.action === 'health') {
      value = req.workspace
        ? { project, workspace: { lines: [], offset: 0, total: 0, hasMore: false } }
        : {
            project,
            area: {
              notes,
              ready: true,
              bounded: false,
              tasks: [],
              constraints: [],
              preferences: [],
            },
          }
    }
    if (req.action === 'search') {
      const query = req.query.toLowerCase()
      const hits = nodes.filter(
        (n) =>
          (!req.type || req.type === n.type) &&
          (!req.status || req.status === n.status) &&
          [n.title, n.snippet, n.path, ...n.tags].some((s) => s.toLowerCase().includes(query)),
      )
      value = {
        ...req,
        contextual: true,
        contextKey: project.key,
        hits: hits.slice(0, req.limit).map((note) => ({
          ...note,
          scoreSignals: ['context:' + notes[nodes.indexOf(note)].level],
        })),
        hasMore: hits.length > req.limit,
        tookMs: 0,
      }
    }
    return Response.json({ ok: value !== undefined, value })
  }
}

/** Export the real panel in a read-only page with fixed, bilingual example notes. */
export function demoPage() {
  const { inlineModules, clientJs } = buildInlineAppModules()
  const script = (source) => '<script>' + source.replace(/<\/script/giu, '<\\/script') + '</script>'
  const fixtures = { en: sample(true), zh: sample(false) }
  const react = [REACT_UMD_PATH, REACT_DOM_UMD_PATH].map((file) =>
    script(
      '/*\n' +
        readFileSync(resolve(dirname(file), '../LICENSE'), 'utf8') +
        '\n*/\n' +
        readFileSync(file, 'utf8'),
    ),
  )
  const licenses = ['../../LICENSE', '../../lib/graph-worker.LICENSE'].map((name) =>
    readFileSync(new URL(name, import.meta.url), 'utf8'),
  )
  return [
    '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; worker-src blob:; connect-src 'none'; img-src data:; base-uri 'none'; form-action 'none'">`,
    '<title>Obsidian Memory · V4 · 离线示例</title>',
    '<style>' + readPanelCss() + '</style></head><body><main id="memory"></main>',
    ...react,
    script('(' + offlineHost + ')(' + JSON.stringify(fixtures) + ')'),
    script('/*\n' + licenses.join('\n') + '\n*/\n' + inlineModules),
    script(buildModuleLoaderScript({ hostExpr: 'window.__demoHost' })),
    script(clientJs),
    '</body></html>',
  ].join('\n')
}

if (isMainEntry(import.meta.url)) {
  const [arg, dest] = process.argv.slice(2)
  if (arg === '--demo') {
    if (!dest) throw new Error('Supply a path to a new HTML file.')
    writeFileSync(resolve(dest), demoPage(), { flag: 'wx' })
  } else {
    const cwd = resolve(arg ?? process.env.OBSIDIAN_MEM_CWD ?? process.cwd())
    const { url } = await startPanel({ cwd })
    process.stdout.write(url + '\n')
  }
}
