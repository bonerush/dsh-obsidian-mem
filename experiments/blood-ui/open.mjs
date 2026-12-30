import { readFileSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { resolve } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { isMainEntry } from '../../adapters/panel-shell.mjs'
import { startPanel } from '../../codex/panel.mjs'

/** Only this launcher opens the separate compiled asset. */
export function readView() {
  const data = readFileSync(new URL('./view.bundle.gz', import.meta.url))
  const stamp = JSON.parse(readFileSync(new URL('./build.json', import.meta.url), 'utf8'))
  if (stamp.archive !== createHash('sha256').update(data).digest('hex')) {
    throw new Error(
      'The optional Blood view does not match its build. Restore the bundle or rebuild it from the experiment directory.',
    )
  }
  return JSON.parse(gunzipSync(data, { maxOutputLength: 8 * 1024 * 1024 }).toString('utf8'))
}

/** Embed the illustrative data locally with no permission to connect to the host. */
export function demoPage() {
  const { html, js } = readView()
  const policy =
    "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline' 'wasm-unsafe-eval'; img-src data:; base-uri 'none'; form-action 'none'"
  return html
    .replace(
      '<head>',
      () => '<head><meta http-equiv="Content-Security-Policy" content="' + policy + '">',
    )
    .replace('<body>', '<body data-demo>')
    .replace(
      '<script defer src="/blood.js"></script>',
      () => '<script>' + js.replace(/<\/script/giu, '<\\/script') + '</script>',
    )
}

if (isMainEntry(import.meta.url)) {
  const [arg, dest] = process.argv.slice(2)
  if (arg === '--demo') {
    if (!dest) throw new Error('Supply a path to a new HTML file.')
    writeFileSync(resolve(dest), demoPage(), { flag: 'wx' })
  } else {
    const cwd = resolve(arg ?? process.env.OBSIDIAN_MEM_CWD ?? process.cwd())
    const { url } = await startPanel({ cwd, bloodView: readView() })
    process.stdout.write(url + '\n')
  }
}
