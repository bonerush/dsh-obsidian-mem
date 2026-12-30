// Explicit developer build only. No installation, registry or network work at startup.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, writeFileSync, rmSync, copyFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { viewReceipt } from './receipt.mjs'

const src = import.meta.dirname
const controls = join(src, 'controls')
const stage = mkdtempSync(join(tmpdir(), 'blood-graph-build-'))
const read = (f) => readFileSync(f, 'utf8')
const sha = (data) => createHash('sha256').update(data).digest('hex')
const command = (name, ...args) =>
  execFileSync(name, args, { cwd: controls, encoding: 'utf8' }).trim()
function source(pkg) {
  const info = command('blood', '--frozen', 'pkg', 'info', pkg)
  const path = /^\s*cached: (.+)$/mu.exec(info)?.[1]
  assert(
    path && info.includes('tag=v0.0.27') && info.includes('rev=635fdfc3b31d'),
    'Expected Blood UI v0.0.27. Run blood pkg fetch in controls.',
  )
  return path
}
function change(code, a, b) {
  assert.equal(code.split(a).length, 2, 'Unexpected host file for ' + a)
  return code.replace(a, () => b)
}
function build() {
  const linker = { ...process.env }
  if (!linker.BLOOD_WASM_LD) {
    try {
      command('wasm-ld', '--version')
    } catch {
      const host = /^host: (.+)$/mu.exec(command('rustc', '-vV'))[1]
      linker.BLOOD_WASM_LD = join(
        command('rustc', '--print', 'sysroot'),
        'lib/rustlib',
        host,
        'bin/gcc-ld',
        process.platform === 'win32' ? 'wasm-ld.exe' : 'wasm-ld',
      )
    }
  }
  const dest = join(stage, 'surface.wasm')
  execFileSync(
    'blood',
    [
      '--frozen',
      'build',
      'preview',
      '--target',
      'wasm32-unknown-unknown',
      '--emit',
      'cdylib',
      '--opt',
      's',
      '-o',
      dest,
    ],
    { cwd: controls, env: linker, stdio: 'inherit' },
  )
  const bytes = readFileSync(dest)
  const module = new WebAssembly.Module(bytes)
  assert.deepEqual(WebAssembly.Module.imports(module), [])
  assert(WebAssembly.Module.exports(module).some((x) => x.name === 'read_surface_flags'))
  const web = join(source('ui.web'), 'js')
  const shader = read(join(source('ui'), 'linux/shaders.wgsl.inc'))
  for (const name of ['abi.js', 'editor.js', 'trap.js'])
    copyFileSync(join(web, name), join(stage, name))
  // The browser host normally fetches two files. Embed both so opening a saved
  // demo never needs a server and the live page never requests code externally.
  const render = read(join(web, 'render.js'))
  const loader = render.slice(
    render.indexOf('export const load ='),
    render.indexOf('\n}', render.indexOf('export const load =')) + 2,
  )
  const embedded =
    'export const load = async path => {\n' +
    'if(path==="ui.wgsl") return new Response(' +
    JSON.stringify(shader) +
    ')\n' +
    'if(path!=="surface.wasm")throw Error("Unknown surface asset")\n' +
    'const encoded="' +
    gzipSync(bytes, { level: 9 }).toString('base64') +
    '"\n' +
    'const data=Uint8Array.fromBase64?Uint8Array.fromBase64(encoded):Uint8Array.from(atob(encoded),ch=>ch.charCodeAt(0))\n' +
    'return new Response(new Response(data).body.pipeThrough(new DecompressionStream("gzip")))\n}'
  writeFileSync(
    join(stage, 'render.js'),
    change(change(render, loader, embedded), "new URL('ui.wgsl', import.meta.url)", "'ui.wgsl'"),
  )
  let win = read(join(web, 'window.js'))
  win = change(
    win,
    'e.open_surface(width, height, reduced ? 1 : 0)',
    "e.open_surface(width, height, reduced ? 1 : 0, document.documentElement.lang === 'en' ? 1 : 0)",
  )
  win = change(
    win,
    '    get dead() { return dead },',
    '    graphFlags() { return callExport(() => e.read_surface_flags(handle)) },\n    get dead() { return dead },',
  )
  writeFileSync(join(stage, 'window.js'), win)
  const host = read(join(web, 'host.js'))
  const index = host.indexOf(
    "if (typeof document !== 'undefined' && document.getElementById('surface'))",
  )
  assert(index > 0)
  writeFileSync(
    join(stage, 'host.js'),
    change(
      host.slice(0, index),
      '      sync(frame, type === ev.down)',
      '      sync(frame, type === ev.down)\n      opts.onView?.(ui.graphFlags(),kind)',
    ),
  )
  for (const f of ['client.mjs', 'graph.mjs', 'notes.mjs', 'demo.mjs', 'icons.json'])
    copyFileSync(join(src, f), join(stage, f))
  const bundle = join(stage, 'entry.js')
  execFileSync(
    'bun',
    ['build', 'client.mjs', '--target=browser', '--format=iife', '--minify', '--outfile', bundle],
    { cwd: stage, stdio: 'inherit' },
  )
  const license = ['../../lib/blood.LICENSE', 'LUCIDE.LICENSE']
    .map((f) => read(join(src, f)))
    .join('\n')
  assert(!license.includes('*/'))
  const js = '/*!\n' + license + '\n*/\n' + read(bundle)
  const html = change(read(join(src, 'index.html')), '/*STYLE*/', read(join(src, 'style.css')))
  const output = gzipSync(JSON.stringify({ html, js }), { level: 9 })
  const digest = sha(output)
  if (process.argv.includes('--check')) {
    assert.equal(sha(readFileSync(join(src, 'view.bundle.gz'))), digest, 'Rebuild the graph view')
    assert.deepEqual(viewReceipt(output), JSON.parse(read(join(src, 'build.json'))))
  } else {
    writeFileSync(join(src, 'view.bundle.gz'), output)
    writeFileSync(join(src, 'build.json'), JSON.stringify(viewReceipt(output), null, 2) + '\n')
  }
  console.log({
    wasm: bytes.length,
    js: Buffer.byteLength(js),
    archive: output.length,
    sha256: digest,
  })
}
try {
  build()
} finally {
  rmSync(stage, { recursive: true, force: true })
}
